/**
 * ============================================================================
 * PULSE: YEAR-END & REVERSING MANUAL JOURNAL TREATMENTS + DEPRECIATION SERVICE
 * (`services/yeJournalTreatmentsService.js`)
 * ============================================================================
 * Handles:
 *   1. Dual-mode persistence of per-line Month 12 (`fy_end`) and Month 1
 *      (`fy_start_reverse`) manual journal treatments (`pulse_ye_journal_treatments`
 *      with pre-`0059` fallback to `tenant_key_info.connector_state.ye_journal_treatments`).
 *   2. Sync-time detection & auto-hold of newly arriving boundary manual journals
 *      (without retroactively mutating pre-existing legacy synced journals).
 *   3. Interactive overview (`getClientYeJournalsOverview`), per-line treatment
 *      save & resync (`applyYeJournalDecisionsAndResyncClient`), and per-FY
 *      depreciation treatment persistence (`saveAndApplyClientDepreciationTreatment`).
 *
 * Strictly server-only (`AGENTS.md` Rules 13, 15).
 * ============================================================================
 */

import { createHash } from "node:crypto";
import { getSupabaseAdmin, fetchAllPagedRows } from "./supabaseClient.js";
import {
  checkYeJournalTreatmentsSchemaStatus,
  isMissingYeJournalTreatmentsSchemaError,
} from "./yeJournalTreatmentsSchemaStatus.js";
import {
  loadTenantKeyInfo,
  invalidateTenantKeyInfoCache,
  computeFyCalendar,
  MONTHLY_36_BAND_COLS,
} from "./tenantKeyInfoService.js";
import { loadTenantConnectorConfig } from "./stage6SchemaStatus.js";
import { saveConnectorConfigPatch } from "./nativeConnectorUtils.js";
import { fetchTargetedBoundaryManualJournals } from "./nativeAccountingPullService.js";
import { invalidateClientActivityCache } from "./activityService.js";
import { invalidatePmaClientCache } from "./cacheService.js";
import { invalidateClientNativeMasterCompCache, computeAndPersistNativeMasterComparisons } from "./nativeMasterComparisonService.js";
import { markClientRelationalInputsDirty, recalculateClientPureRelational } from "./calcEngine/pureRelationalCalcEngine.js";
import { scheduleOutboundSheetBridgeSync } from "./clientSheetBridgeService.js";
import {
  buildDepreciationFyList,
  computeDepreciationConfigAfterSwitchingFyToAsIs,
  formatFyRangeLabel,
  normalizeDepreciationTreatmentConfig,
  parseFyStartMonth1,
  parseFyStartYm,
  patchPlCompSeedWithDepreciationConfig,
  resolveMonthlyDepreciationForYm,
  addMonthsToYm,
} from "../utils/depreciationTreatmentHelpers.js";
import {
  YE_JOURNAL_ACTIVE_BUCKETS,
  YE_JOURNAL_VALID_TREATMENTS,
  annotateYeJournalsWithRecommendations,
  buildCanonicalYeJournalLineKey,
  buildPlActualsByAccountAndYm,
  classifyFyBoundaryMonth,
  normalizeYeAccountKey,
} from "../utils/yeJournalHelpers.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/yeJournalTreatmentsService.js must never run in browser code."
  );
}

const YM_RE = /^\d{4}-\d{2}$/;
const PAGE_SIZE = 1000;

const TREATMENT_SELECT_COLS =
  "id, client_id, client_name, period_ym, fy_start_ym, period_role, journal_id, line_key, doc_number, txn_date, narration, line_description, account_name, normalized_account, pl_bucket, signed_net_amount, vat_amount, is_adjusting, treatment, note_text, decided_by, decided_at, updated_at";

function round2_(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function parseDateSafeLocal_(raw) {
  if (!raw) return null;
  if (raw instanceof Date) return Number.isNaN(raw.getTime()) ? null : raw;
  const s = String(raw).trim();
  if (!s) return null;
  const isoMatch = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (isoMatch) {
    const dt = new Date(
      parseInt(isoMatch[1], 10),
      parseInt(isoMatch[2], 10) - 1,
      parseInt(isoMatch[3], 10)
    );
    return Number.isNaN(dt.getTime()) ? null : dt;
  }
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}

function monthKeyFromDateLocal_(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

function buildNormSet_(arr) {
  const set = new Set();
  for (const raw of Array.isArray(arr) ? arr : []) {
    const clean = normalizeYeAccountKey(raw);
    if (clean) set.add(clean);
  }
  return set;
}

const BALANCE_SHEET_CONTROL_RE = /\b(accumulated\s+depreciation|brought\s+forward|additions\s+at\s+cost|depreciation\s+charge\s+for\s+year|charge\s+for\s+year|vat\s+control|vat\s+suspense|paye\s+control|paye\/nic|net\s+pay\s+control|wages\s+and\s+salaries\s+control|payroll\s+liabilit|corporation\s+tax\s+payable|director'?s?\s+(?:current|loan)\s+account|retained\s+earnings|share\s+capital|cash\s+on\s+hand)\b/i;
const BALANCE_SHEET_EXACT_RE = /^(creditors|debtors|prepayments|accruals|trade\s+creditors|trade\s+debtors|accounts\s+payable|accounts\s+receivable|other\s+loans)$/i;
const HARD_FIXED_ASSET_DEP_RE = /\b(accumulated\s+depreciation|charge\s+for\s+year)\b/i;

function splitAccountSegments_(accountName) {
  const fullNorm = normalizeYeAccountKey(accountName);
  if (!fullNorm) return [];
  const parts = fullNorm.split(":").map((s) => normalizeYeAccountKey(s)).filter(Boolean);
  return [...new Set([fullNorm, ...parts])];
}

/**
 * Builds a normalized set of known P&L / Outgoings account names for a client
 * so Balance Sheet / non-P&L journal lines are excluded from `overheads` fallback.
 */
export function buildKnownPlAccountNamesSet({
  plLines = [],
  outgoingItems = [],
  plFromAppGrid = null,
  outgoingsValues = null,
  tenantKeyInfo = null,
} = {}) {
  const set = new Set();
  const addName = (raw) => {
    const clean = String(raw || "").trim();
    if (!clean) return;
    for (const seg of splitAccountSegments_(clean)) set.add(seg);
  };

  for (const r of Array.isArray(plLines) ? plLines : []) {
    if (!r || typeof r !== "object") continue;
    const rk = String(r.row_kind || "account").trim().toLowerCase();
    if (rk === "section" || rk === "total" || rk === "blank") continue;
    addName(r.account_name);
  }
  if (Array.isArray(plFromAppGrid)) {
    for (let i = 1; i < plFromAppGrid.length; i++) {
      addName(plFromAppGrid[i]?.[0]);
    }
  }
  for (const it of Array.isArray(outgoingItems) ? outgoingItems : []) {
    addName(it?.name);
  }
  if (Array.isArray(outgoingsValues)) {
    for (let i = 1; i < outgoingsValues.length; i++) {
      const label = String(outgoingsValues[i]?.[0] || "").trim();
      if (!label || /^(other expenses|total |transactions breakdown|recharged expenses)/i.test(label)) continue;
      addName(label);
    }
  }

  const accMap =
    tenantKeyInfo?.accounting_category_mappings && typeof tenantKeyInfo.accounting_category_mappings === "object"
      ? tenantKeyInfo.accounting_category_mappings
      : {};
  for (const bucket of ["depreciation", "otherCostOfSale", "nonOperatingIncome", "nonOperatingExpenses"]) {
    for (const raw of Array.isArray(accMap[bucket]) ? accMap[bucket] : []) {
      addName(raw);
    }
  }
  return set;
}

/**
 * Classifies a manual journal account name into its Pulse P&L bucket using
 * `tenant_key_info` mappings, Balance Sheet / Payroll control guards, and
 * optional live/known P&L account flags. Accounts handled outside P&L-synced
 * Outgoings (Revenue, Staff, Corp Tax, Contractors, Pass-through, Ignore,
 * Balance Sheet control accounts) return `"other"`.
 */
export function classifyJournalAccountBucket(
  accountName,
  tenantKeyInfo = null,
  { isPlAccount = null, isPlExpenseAccount = null, knownPlAccountNames = null } = {}
) {
  const fullNorm = normalizeYeAccountKey(accountName);
  if (!fullNorm) return "other";
  if (isPlAccount === false) return "other";

  const segments = splitAccountSegments_(accountName);

  const accMap =
    tenantKeyInfo?.accounting_category_mappings && typeof tenantKeyInfo.accounting_category_mappings === "object"
      ? tenantKeyInfo.accounting_category_mappings
      : {};

  const otherSet = new Set([
    ...buildNormSet_(accMap.revenue),
    ...buildNormSet_(accMap.cosStaffCosts),
    ...buildNormSet_(accMap.nonCosStaffCosts),
    ...buildNormSet_(accMap.corporationTax),
    ...buildNormSet_(accMap.ignore),
    ...buildNormSet_(tenantKeyInfo?.contractor_categories),
    ...buildNormSet_(tenantKeyInfo?.passthrough_categories),
  ]);
  if (segments.some((s) => otherSet.has(s))) return "other";

  const depSet = buildNormSet_(accMap.depreciation);
  if (segments.some((s) => depSet.has(s))) return "depreciation";

  const cosSet = buildNormSet_(accMap.otherCostOfSale);
  if (segments.some((s) => cosSet.has(s))) return "cos";

  const nonOpIncSet = buildNormSet_(accMap.nonOperatingIncome);
  if (segments.some((s) => nonOpIncSet.has(s))) return "non_op_income";

  const nonOpExpSet = buildNormSet_(accMap.nonOperatingExpenses);
  if (segments.some((s) => nonOpExpSet.has(s))) return "non_op_expense";

  // Structural Balance Sheet & Payroll Control exclusion guard
  const matchesBs =
    BALANCE_SHEET_CONTROL_RE.test(String(accountName || "")) ||
    BALANCE_SHEET_EXACT_RE.test(fullNorm);
  if (matchesBs) {
    const explicitlyInKnownPl =
      knownPlAccountNames instanceof Set &&
      knownPlAccountNames.size > 0 &&
      segments.some((s) => knownPlAccountNames.has(s));
    if (!explicitlyInKnownPl || HARD_FIXED_ASSET_DEP_RE.test(String(accountName || ""))) {
      return "other";
    }
  }

  if (isPlExpenseAccount === false) return "other";

  if (
    knownPlAccountNames instanceof Set &&
    knownPlAccountNames.size > 0 &&
    isPlAccount !== true &&
    isPlExpenseAccount !== true
  ) {
    if (!segments.some((s) => knownPlAccountNames.has(s))) {
      return "other";
    }
  }

  if (/\bdepreciation\b/i.test(String(accountName || ""))) return "depreciation";

  return "overheads";
}

function normalizeTreatmentRow_(raw, { clientId = "", clientName = "" } = {}) {
  const periodYm = String(raw?.period_ym || "").trim();
  const journalId = String(raw?.journal_id || "").trim() || "legacy";
  const accountName = String(raw?.account_name || "").trim();
  const normalizedAccount = normalizeYeAccountKey(raw?.normalized_account || accountName);
  const lineKey = String(raw?.line_key || "").trim() || buildCanonicalYeJournalLineKey({
    journalId,
    normalizedAccount,
    occurrenceIndex: 0,
  });
  const treatmentRaw = String(raw?.treatment || "pending").trim().toLowerCase();
  const treatment = YE_JOURNAL_VALID_TREATMENTS.has(treatmentRaw) ? treatmentRaw : "pending";
  const bucketRaw = String(raw?.pl_bucket || "overheads").trim().toLowerCase();
  const plBucket = ["overheads", "cos", "depreciation", "non_op_income", "non_op_expense", "other"].includes(bucketRaw)
    ? bucketRaw
    : "overheads";
  const roleRaw = String(raw?.period_role || "fy_end").trim().toLowerCase();
  const periodRole = roleRaw === "fy_start_reverse" ? "fy_start_reverse" : "fy_end";

  return {
    ...(raw?.id ? { id: String(raw.id) } : {}),
    client_id: String(raw?.client_id || clientId || ""),
    client_name: String(raw?.client_name || clientName || ""),
    period_ym: periodYm,
    fy_start_ym: String(raw?.fy_start_ym || "").trim(),
    period_role: periodRole,
    journal_id: journalId,
    line_key: lineKey,
    doc_number: String(raw?.doc_number || "").trim().slice(0, 120),
    txn_date: String(raw?.txn_date || "").trim().slice(0, 40),
    narration: String(raw?.narration || "").trim().slice(0, 400),
    line_description: String(raw?.line_description || "").trim().slice(0, 400),
    account_name: accountName.slice(0, 200),
    normalized_account: normalizedAccount.slice(0, 200),
    pl_bucket: plBucket,
    signed_net_amount: round2_(raw?.signed_net_amount),
    vat_amount: round2_(raw?.vat_amount),
    is_adjusting: Boolean(raw?.is_adjusting),
    treatment,
    note_text: String(raw?.note_text || "").trim().slice(0, 500),
    decided_by: String(raw?.decided_by || "").trim().slice(0, 160),
    decided_at: raw?.decided_at || null,
    updated_at: raw?.updated_at || null,
  };
}

/**
 * Loads all persisted year-end / reversing journal treatments for a client.
 * Pre-`0059` safe: falls back to `tenant_key_info.connector_state.ye_journal_treatments`.
 */
export async function loadClientYeJournalTreatments(
  ctx,
  { supabase = null, connectorConfig = null } = {}
) {
  const clientId = String(ctx?.clientId || "").trim();
  if (!clientId) return [];
  const sb = supabase || getSupabaseAdmin();
  if (!sb) return [];

  const status = await checkYeJournalTreatmentsSchemaStatus(sb);
  if (status.schemaReady) {
    try {
      const out = [];
      for (let from = 0; ; from += PAGE_SIZE) {
        const { data, error } = await sb
          .from("pulse_ye_journal_treatments")
          .select(TREATMENT_SELECT_COLS)
          .eq("client_id", clientId)
          .order("period_ym", { ascending: false })
          .order("line_key", { ascending: true })
          .range(from, from + PAGE_SIZE - 1);
        if (error) {
          if (isMissingYeJournalTreatmentsSchemaError(error)) break;
          throw new Error(`pulse_ye_journal_treatments query failed: ${error.message}`);
        }
        if (!Array.isArray(data) || data.length === 0) break;
        for (const r of data) out.push(normalizeTreatmentRow_(r, { clientId, clientName: ctx?.clientName || "" }));
        if (data.length < PAGE_SIZE) break;
      }
      if (out.length > 0) return out;
    } catch (err) {
      console.warn(`[yeJournalTreatments] Table read fallback for ${ctx?.clientName || clientId}:`, err?.message || err);
    }
  }

  const cfg = connectorConfig || (await loadTenantConnectorConfig(ctx, { supabase: sb }).catch(() => null));
  const fallbackArr = Array.isArray(cfg?.ye_journal_treatments) ? cfg.ye_journal_treatments : [];
  return fallbackArr
    .filter((r) => r && typeof r === "object" && YM_RE.test(String(r.period_ym || "").trim()))
    .map((r) => normalizeTreatmentRow_(r, { clientId, clientName: ctx?.clientName || "" }));
}

/**
 * Upserts year-end / reversing journal treatments for a client.
 * Pre-`0059` safe: writes to `connector_state.ye_journal_treatments` when DDL has not run yet.
 */
export async function upsertClientYeJournalTreatments(
  ctx,
  rows = [],
  { supabase = null } = {}
) {
  const clientId = String(ctx?.clientId || "").trim();
  const clientName = String(ctx?.clientName || "").trim();
  const validRows = (Array.isArray(rows) ? rows : [])
    .filter((r) => r && typeof r === "object" && YM_RE.test(String(r.period_ym || "").trim()))
    .map((r) => normalizeTreatmentRow_(r, { clientId, clientName }));

  if (!clientId || validRows.length === 0) return { persisted: 0, mode: "none" };
  const sb = supabase || getSupabaseAdmin();
  if (!sb) return { persisted: 0, mode: "none" };

  const status = await checkYeJournalTreatmentsSchemaStatus(sb);
  const nowIso = new Date().toISOString();

  if (status.schemaReady) {
    const dbPayloads = validRows.map((r) => ({
      client_id: clientId,
      client_name: clientName || r.client_name,
      period_ym: r.period_ym,
      fy_start_ym: r.fy_start_ym,
      period_role: r.period_role,
      journal_id: r.journal_id,
      line_key: r.line_key,
      doc_number: r.doc_number,
      txn_date: r.txn_date,
      narration: r.narration,
      line_description: r.line_description,
      account_name: r.account_name,
      normalized_account: r.normalized_account,
      pl_bucket: r.pl_bucket,
      signed_net_amount: r.signed_net_amount,
      vat_amount: r.vat_amount,
      is_adjusting: r.is_adjusting,
      treatment: r.treatment,
      note_text: r.note_text,
      decided_by: r.decided_by,
      decided_at: r.decided_at || (r.treatment !== "pending" ? nowIso : null),
    }));

    const { error } = await sb
      .from("pulse_ye_journal_treatments")
      .upsert(dbPayloads, { onConflict: "client_id,period_ym,line_key" });
    if (!error) {
      return { persisted: dbPayloads.length, mode: "table" };
    }
    if (!isMissingYeJournalTreatmentsSchemaError(error)) {
      throw new Error(`pulse_ye_journal_treatments upsert failed: ${error.message}`);
    }
  }

  // Fallback pre-0059: merge into connector_state.ye_journal_treatments
  const cfg = /** @type {Record<string, any>} */ ((await loadTenantConnectorConfig(ctx, { supabase: sb })) || {});
  const existing = Array.isArray(cfg.ye_journal_treatments) ? cfg.ye_journal_treatments : [];
  const merged = new Map();
  for (const ex of existing) {
    const norm = normalizeTreatmentRow_(ex, { clientId, clientName });
    if (norm.period_ym && norm.line_key) {
      merged.set(`${norm.period_ym}|${norm.line_key}`, norm);
    }
  }
  for (const r of validRows) {
    merged.set(`${r.period_ym}|${r.line_key}`, {
      ...r,
      decided_at: r.decided_at || (r.treatment !== "pending" ? nowIso : null),
      updated_at: nowIso,
    });
  }
  const compactList = Array.from(merged.values()).map(({ id: _unused, ...rest }) => rest);
  await saveConnectorConfigPatch(ctx, { ye_journal_treatments: compactList });
  return { persisted: validRows.length, mode: "connector_state" };
}

async function invalidateClientExpensesAndFinancialCaches_(ctx) {
  if (!ctx) return;
  invalidateTenantKeyInfoCache(ctx.clientName, ctx.clientId);
  invalidateClientNativeMasterCompCache(ctx.clientName);
  await Promise.all([
    invalidatePmaClientCache(
      ctx.clientSheetId || ctx.clientId,
      ctx.masterSheetId || null,
      ["outgoings", "expenses", "views", "cash", "nbtofind", "performance", "dashboard"]
    ).catch(() => {}),
    invalidateClientActivityCache(ctx.clientName).catch(() => {}),
  ]);
}

/**
 * Pure classifier determining whether a cached alert row or snapshot relates
 * to actioned year-end / reversing journal periods and should be auto-acknowledged.
 */
export function shouldAutoAcknowledgeYeRelatedAlert(
  alertRowOrSnapshot,
  {
    clientName = "",
    actionedBoundaryYms = new Set(),
    actionedAccountsByYm = null,
    originAlertKey = "",
    openedFromAlert = false,
    allModalLinesActioned = false,
  } = {}
) {
  if (!alertRowOrSnapshot || typeof alertRowOrSnapshot !== "object") return false;
  let snap = {};
  if (typeof alertRowOrSnapshot.data_snapshot === "string" && alertRowOrSnapshot.data_snapshot.trim()) {
    try {
      snap = JSON.parse(alertRowOrSnapshot.data_snapshot) || {};
    } catch {
      snap = {};
    }
  } else if (alertRowOrSnapshot.data_snapshot && typeof alertRowOrSnapshot.data_snapshot === "object") {
    snap = alertRowOrSnapshot.data_snapshot;
  } else {
    snap = alertRowOrSnapshot;
  }

  const rowClient = String(alertRowOrSnapshot.client_name || snap.clientName || "").trim();
  if (!clientName || !rowClient || rowClient.toLowerCase() !== String(clientName).trim().toLowerCase()) {
    return false;
  }

  const alertType = String(alertRowOrSnapshot.alert_type || snap.alertType || "").trim();
  const alertKey = String(snap.alertKey || alertRowOrSnapshot.alertKey || "").trim();
  const ymSet = actionedBoundaryYms instanceof Set
    ? actionedBoundaryYms
    : new Set(Array.isArray(actionedBoundaryYms) ? actionedBoundaryYms : []);

  // Case 1: `ye_journal_review` always resolves once all pending lines for that period are cleared
  if (alertType === "ye_journal_review") {
    const pYm = String(snap?.metadata?.periodYm || alertKey.split("|")[2] || "").trim();
    return Boolean(pYm && ymSet.has(pYm));
  }

  // Case 2: sibling `retroactive_outgoings_update` / originating alert requires alert-modal completion
  if (!openedFromAlert || !allModalLinesActioned) return false;
  if (originAlertKey && alertKey && alertKey === originAlertKey) return true;

  if (alertType === "retroactive_outgoings_update") {
    const headerText = String(snap?.heading || snap?.title || alertRowOrSnapshot.alert_summary || alertKey || "");
    const ymMatch = headerText.match(/\b(\d{4}-\d{2})\b/);
    const ym = ymMatch ? ymMatch[1] : "";
    if (!ym || !ymSet.has(ym)) return false;

    const detailText = String(snap?.detail || snap?.metadata?.details || alertRowOrSnapshot.alert_summary || "");
    if (/\b(manual\s+journal|journal\s*\/?\s*adjustment|ye\s+adjustment|year[- ]end|depreciation)\b/i.test(detailText)) {
      return true;
    }

    const bulletMatches = [...detailText.matchAll(/^[ \t]*[•*-]\s+([^:\n]+):/gm)];
    if (bulletMatches.length > 0 && actionedAccountsByYm instanceof Map && actionedAccountsByYm.has(ym)) {
      const ymAccounts = actionedAccountsByYm.get(ym);
      if (ymAccounts instanceof Set && ymAccounts.size > 0) {
        const allBulletsActioned = bulletMatches.every((m) => ymAccounts.has(normalizeYeAccountKey(m[1])));
        if (allBulletsActioned) return true;
      }
    }
  }

  return false;
}

async function loadActiveClientProactiveRowsForYe_(sb, ctx, alertTypes = [], { status = "cached", limit = 200, fingerprintHash = "" } = {}) {
  const clientName = String(ctx?.clientName || "").trim();
  if (!sb || !clientName) return [];
  const { getClientAlertsExecMode, mapPulseAlertRowToCompatMemoryRow } = await import("./relationalAlertsService.js");
  const mode = getClientAlertsExecMode(ctx);
  if ((mode === "relational_read" || mode === "relational_only") && ctx?.clientId) {
    const { data, error } = await fetchAllPagedRows(() => {
      let q = sb
        .from("pulse_alerts")
        .select(
          "id, client_id, client_name, category, alert_type, subject_key, condition_hash, legacy_fingerprint_hash, status, alert_summary, ignore_reason, previous_ignore_reason, previous_ack_info, review_after_date, snoozed_until, task_note, further_notes, beyond_legacy_grid_cap, auto_resolved_reason, was_accepted, permanently_ignored_in_inbox, payload, first_seen_at, last_seen_at, last_rechecked_at, actioned_at, actioned_by_email, actioned_by_name, action_kind, action_taken"
        )
        .eq("client_id", ctx.clientId);
      if (alertTypes.length > 0) q = q.in("alert_type", alertTypes);
      if (status === "cached") q = q.eq("status", "active");
      if (fingerprintHash) q = q.eq("legacy_fingerprint_hash", fingerprintHash);
      return q.order("id", { ascending: true }).limit(limit);
    });
    if (!error && Array.isArray(data)) {
      return data.slice(0, limit).map((row) => {
        const compat = mapPulseAlertRowToCompatMemoryRow(row, { includeJson: true });
        return {
          id: compat.id,
          fingerprint_hash: compat.fingerprintHash,
          alert_type: compat.alertType,
          client_name: compat.clientName,
          alert_summary: compat.alertSummary,
          status: compat.status,
          data_snapshot: compat.dataSnapshot,
        };
      });
    }
  }
  const { data } = await fetchAllPagedRows(() => {
    let lq = sb
      .from("alert_memory")
      .select("id, fingerprint_hash, alert_type, client_name, alert_summary, status, data_snapshot")
      .eq("client_name", clientName);
    if (status) lq = lq.eq("status", status);
    if (alertTypes.length > 0) lq = lq.in("alert_type", alertTypes);
    if (fingerprintHash) lq = lq.eq("fingerprint_hash", fingerprintHash);
    return lq.order("id", { ascending: true }).limit(limit);
  });
  return Array.isArray(data) ? data.slice(0, limit) : [];
}

async function autoAcknowledgeRelatedYeAlertsInMemory_(
  ctx,
  {
    actionedBoundaryYms = new Set(),
    actionedAccountsByYm = null,
    originAlertKey = "",
    openedFromAlert = false,
    allModalLinesActioned = false,
    sessionId = "",
    sessionUser = null,
    supabase = null,
  } = {}
) {
  const clientName = String(ctx?.clientName || "").trim();
  if (!clientName) return [];
  const sb = supabase || getSupabaseAdmin();
  const matched = new Map();

  if (sb) {
    try {
      const rows = await loadActiveClientProactiveRowsForYe_(
        sb,
        ctx,
        ["ye_journal_review", "retroactive_outgoings_update", "fixed_depreciation_actuals_detected"],
        { status: "cached", limit: 200 }
      );

      for (const row of Array.isArray(rows) ? rows : []) {
        if (
          !shouldAutoAcknowledgeYeRelatedAlert(row, {
            clientName,
            actionedBoundaryYms,
            actionedAccountsByYm,
            originAlertKey,
            openedFromAlert,
            allModalLinesActioned,
          })
        ) {
          continue;
        }
        let snap = {};
        try {
          snap = typeof row.data_snapshot === "string" ? JSON.parse(row.data_snapshot) : (row.data_snapshot || {});
        } catch {
          snap = {};
        }
        const aKey = String(snap?.alertKey || "").trim();
        const aType = String(row.alert_type || snap?.alertType || "").trim();
        if (aKey) {
          matched.set(aKey, { alertKey: aKey, alertType: aType || aKey.split("|")[0] || "ye_journal_review" });
        }
      }
    } catch (err) {
      console.warn(`[yeJournalTreatments] Non-fatal alert lookup warning (${clientName}):`, err?.message || err);
    }
  }

  if (openedFromAlert && allModalLinesActioned && originAlertKey && !matched.has(originAlertKey)) {
    matched.set(originAlertKey, {
      alertKey: originAlertKey,
      alertType: originAlertKey.split("|")[0] || "ye_journal_review",
    });
  }

  if (matched.size === 0) return [];

  const resolvedKeys = [];
  try {
    const { resolveSingleProactiveAlertInMemoryAndCache } = await import("./alertState.js");
    for (const item of matched.values()) {
      await resolveSingleProactiveAlertInMemoryAndCache({
        sheets: null,
        acId: undefined,
        clientName,
        alertType: item.alertType,
        alertKey: item.alertKey,
        resolution: "Auto-acknowledged after actioning year-end journal lines",
        sessionId,
        sessionUser,
        isSystemAuthorized: true,
      });
      resolvedKeys.push(item.alertKey);
    }
  } catch (err) {
    console.warn(`[yeJournalTreatments] Non-fatal auto-ack warning (${clientName}):`, err?.message || err);
  }
  return [...new Set(resolvedKeys)];
}

/**
 * Immediately resolves active cached `ye_journal_review` alerts for any boundary
 * period where self-healing purged bogus `pending` rows down to zero. Never
 * creates new rows when no matching cached alert exists.
 */
async function resolveClearedCachedYeReviewAlerts_(
  ctx,
  candidatePeriodYms = [],
  remainingValidTreatments = [],
  { supabase = null } = {}
) {
  const clientName = String(ctx?.clientName || "").trim();
  const sb = supabase || getSupabaseAdmin();
  if (!clientName || !sb) return [];

  const remainingPendingYms = new Set(
    (Array.isArray(remainingValidTreatments) ? remainingValidTreatments : [])
      .filter((r) => r && String(r.treatment || "").toLowerCase() === "pending")
      .map((r) => String(r.period_ym || "").trim())
      .filter((ym) => YM_RE.test(ym))
  );
  const clearedYms = [...new Set(
    (Array.isArray(candidatePeriodYms) ? candidatePeriodYms : [])
      .map((ym) => String(ym || "").trim())
      .filter((ym) => YM_RE.test(ym) && !remainingPendingYms.has(ym))
  )];
  if (clearedYms.length === 0) return [];
  const clearedYmSet = new Set(clearedYms);

  const resolvedKeys = [];
  try {
    const cachedRows = await loadActiveClientProactiveRowsForYe_(
      sb,
      ctx,
      ["ye_journal_review"],
      { status: "cached", limit: 20 }
    );
    if (!Array.isArray(cachedRows) || cachedRows.length === 0) return [];

    const ymsToResolve = new Set();
    for (const row of cachedRows) {
      let snap = null;
      try {
        snap = typeof row?.data_snapshot === "string"
          ? JSON.parse(row.data_snapshot)
          : row?.data_snapshot;
      } catch {
        snap = null;
      }
      const metaYm = String(snap?.metadata?.periodYm || "").trim();
      const keyParts = String(snap?.alertKey || "").split("|");
      const keyYm = keyParts.length >= 3 ? keyParts[2].trim() : "";
      const matchedYm = clearedYmSet.has(metaYm)
        ? metaYm
        : (clearedYmSet.has(keyYm) ? keyYm : "");
      if (matchedYm) ymsToResolve.add(matchedYm);
    }
    if (ymsToResolve.size === 0) return [];

    const { resolveSingleProactiveAlertInMemoryAndCache } = await import("./alertState.js");
    for (const ym of ymsToResolve) {
      const alertKey = `ye_journal_review|${clientName}|${ym}`;
      await resolveSingleProactiveAlertInMemoryAndCache({
        sheets: null,
        acId: undefined,
        clientName,
        alertType: "ye_journal_review",
        alertKey,
        resolution: "Auto-resolved after clearing non-operating journal lines",
        isSystemAuthorized: true,
      });
      resolvedKeys.push(alertKey);
    }
  } catch (err) {
    console.warn(`[yeJournalTreatments] Non-fatal cached YE alert resolve warning (${clientName}):`, err?.message || err);
  }
  return resolvedKeys;
}

/**
 * Removes untouched bogus `pending` treatment records (Balance Sheet / non-P&L /
 * pre-FY1 / already-synced lines) without ever touching user-decided rows.
 */
async function deleteBogusPendingYeTreatments_(ctx, bogusRows = [], { supabase = null } = {}) {
  const clientId = String(ctx?.clientId || "").trim();
  const safeRows = (Array.isArray(bogusRows) ? bogusRows : []).filter(
    (r) => r && r.treatment === "pending" && !r.decided_by && !r.decided_at
  );
  if (!clientId || safeRows.length === 0) return { deleted: 0 };

  const sb = supabase || getSupabaseAdmin();
  if (!sb) return { deleted: 0 };

  let deleted = 0;
  const status = await checkYeJournalTreatmentsSchemaStatus(sb);
  if (status.schemaReady) {
    const ids = safeRows.map((r) => r.id).filter(Boolean);
    if (ids.length > 0) {
      const { error } = await sb
        .from("pulse_ye_journal_treatments")
        .delete()
        .eq("client_id", clientId)
        .eq("treatment", "pending")
        .in("id", ids);
      if (!error) deleted += ids.length;
    }
    const withoutIds = safeRows.filter((r) => !r.id && r.period_ym && r.line_key);
    for (const r of withoutIds) {
      const { error } = await sb
        .from("pulse_ye_journal_treatments")
        .delete()
        .eq("client_id", clientId)
        .eq("treatment", "pending")
        .eq("period_ym", r.period_ym)
        .eq("line_key", r.line_key);
      if (!error) deleted++;
    }
  }

  // Also clean pre-0059 fallback array if present
  try {
    const cfg = /** @type {Record<string, any>} */ ((await loadTenantConnectorConfig(ctx, { supabase: sb }).catch(() => ({}))) || {});
    if (Array.isArray(cfg.ye_journal_treatments) && cfg.ye_journal_treatments.length > 0) {
      const bogusKeys = new Set(safeRows.map((r) => `${r.period_ym}|${r.line_key}`));
      const kept = cfg.ye_journal_treatments.filter((item) => {
        if (!item) return false;
        const isUntouchedPending = item.treatment === "pending" && !item.decided_by && !item.decided_at;
        return !(isUntouchedPending && bogusKeys.has(`${item.period_ym}|${item.line_key}`));
      });
      if (kept.length !== cfg.ye_journal_treatments.length) {
        await saveConnectorConfigPatch(ctx, { ye_journal_treatments: kept });
      }
    }
  } catch {
    // Non-fatal fallback cleanup
  }

  return { deleted };
}

/**
 * Sync-time discovery & auto-hold for Month 12 (`fy_end`) and Month 1 (`fy_start_reverse`)
 * manual journals.
 *
 * Rules:
 *   - Explicit existing treatment rows are preserved (amount/narration refreshed if changed).
 *   - Untouched bogus `pending` rows (Balance Sheet / non-P&L / pre-FY1 / already-synced)
 *     are automatically purged and excluded from `effectiveTreatments`.
 *   - Brand-new boundary manual journal lines NOT previously present in
 *     `existingOutgoingPeriodTxns` or `storedFingerprints` (and in an active P&L-synced bucket)
 *     are auto-held as `treatment = "pending"` and backed out of Pulse Outgoings.
 *   - Pre-existing legacy boundary manual journals already synced before any decision record
 *     exists are NOT auto-mutated during background crons (they remain surfaced as `"unreviewed"` in PMA).
 */
export async function reconcileBoundaryJournalsDuringOutgoingsSync({
  ctx = undefined,
  expenseRows = [],
  existingOutgoingPeriodTxns = [],
  existingTreatments = [],
  tenantKeyInfo = null,
  knownPlAccountNames = null,
  storedFingerprints = null,
  isQbBreakdown = false,
  dryRun = false,
  supabase = null,
} = {}) {
  const fyStartMonth1 = parseFyStartMonth1(tenantKeyInfo?.fy_start_date);
  const fy1StartYm = parseFyStartYm(tenantKeyInfo?.fy_start_date);
  const existingByKey = new Map();
  for (const t of Array.isArray(existingTreatments) ? existingTreatments : []) {
    if (t?.period_ym && t?.line_key) {
      existingByKey.set(`${t.period_ym}|${t.line_key}`, normalizeTreatmentRow_(t, { clientId: ctx?.clientId || "", clientName: ctx?.clientName || "" }));
    }
  }

  // Index pre-existing manual journal entries already synced into Outgoings period txns
  const preExistingJournalPairs = new Set();
  for (const tx of Array.isArray(existingOutgoingPeriodTxns) ? existingOutgoingPeriodTxns : []) {
    const ym = String(tx?.period_ym || "").trim();
    const ref = String(tx?.reference || "").trim().toLowerCase();
    const desc = String(tx?.supplier_desc || "").trim().toLowerCase();
    if (!ym || (!ref.startsWith("manual journal") && !desc.includes("journal"))) continue;
    const catNorm = normalizeYeAccountKey(tx?.category || "");
    if (catNorm) preExistingJournalPairs.add(`${ym}|${catNorm}`);
  }

  // Index already-synced category buckets from PL_TXN_FINGERPRINTS so closed historical months
  // outside `pulse_outgoing_period_transactions` are never falsely auto-held on re-sync.
  const alreadySyncedPairsFromFingerprints = new Set();
  if (storedFingerprints && typeof storedFingerprints === "object" && Object.keys(storedFingerprints).length > 0) {
    const freshBucketsByYm = new Map();
    for (const row of Array.isArray(expenseRows) ? expenseRows : []) {
      if (!Array.isArray(row)) continue;
      const invDate = parseDateSafeLocal_(row[0]);
      if (!invDate) continue;
      const mKey = monthKeyFromDateLocal_(invDate);
      const rawAccount = String(row[6] || "").trim();
      const normCat = normalizeYeAccountKey(rawAccount.replace(/^\d+\s*[-–]\s*/, ""));
      if (!normCat) continue;
      const rawFx = parseFloat(row[11]);
      const fxRate = isQbBreakdown && Number.isFinite(rawFx) && rawFx > 0 ? rawFx : 1;
      const net = (parseFloat(row[2]) || 0) * fxRate;
      if (!freshBucketsByYm.has(mKey)) freshBucketsByYm.set(mKey, new Map());
      const mMap = freshBucketsByYm.get(mKey);
      const cur = mMap.get(normCat) || { count: 0, netSum: 0 };
      cur.count++;
      cur.netSum = round2_(cur.netSum + net);
      mMap.set(normCat, cur);
    }
    for (const [mKey, mMap] of freshBucketsByYm.entries()) {
      const catSig = String(storedFingerprints[mKey]?.catSig || "");
      if (!catSig) continue;
      const tokens = new Set(catSig.split("|").filter(Boolean));
      for (const [normCat, b] of mMap.entries()) {
        if (tokens.has(`${normCat}:${b.count}:${b.netSum.toFixed(2)}`)) {
          alreadySyncedPairsFromFingerprints.add(`${mKey}|${normCat}`);
        }
      }
    }
  }

  const effectiveTreatments = [];
  const seenKeys = new Set();
  const toPersist = [];
  const bogusPendingToPurge = [];
  const occCounter = new Map();

  for (const row of Array.isArray(expenseRows) ? expenseRows : []) {
    if (!Array.isArray(row)) continue;
    const jMeta = /** @type {any} */ (row)._journalMeta && typeof /** @type {any} */ (row)._journalMeta === "object" ? /** @type {any} */ (row)._journalMeta : null;
    const refStr = String(row[5] || "").trim();
    const isManualJournal = Boolean(jMeta?.isManualJournal || refStr.toLowerCase().startsWith("manual journal"));
    if (!isManualJournal) continue;

    const invDate = parseDateSafeLocal_(row[0]);
    if (!invDate) continue;
    const periodYm = monthKeyFromDateLocal_(invDate);
    const boundary = classifyFyBoundaryMonth(periodYm, fyStartMonth1);
    if (!boundary.isBoundary) continue;

    const rawAccount = String(row[6] || "").trim();
    const cleanAccName = rawAccount.replace(/^\d+\s*[-–]\s*/, "").trim();
    const normAcc = normalizeYeAccountKey(cleanAccName);
    if (!normAcc) continue;

    const journalId = String(jMeta?.journalId || refStr || row[8] || "jnl").trim().replace(/-\d+$/, "") || "jnl";
    const occKey = `${periodYm}|${journalId}|${normAcc}`;
    const occIdx = occCounter.get(occKey) || 0;
    occCounter.set(occKey, occIdx + 1);

    const lineKey = buildCanonicalYeJournalLineKey({
      journalId,
      normalizedAccount: normAcc,
      occurrenceIndex: occIdx,
    });
    const mapKey = `${periodYm}|${lineKey}`;
    seenKeys.add(mapKey);

    const isBeforeFy1 = Boolean(fy1StartYm && periodYm < fy1StartYm);
    const plBucket = classifyJournalAccountBucket(cleanAccName, tenantKeyInfo, {
      isPlExpenseAccount: typeof jMeta?.isPlExpenseAccount === "boolean" ? jMeta.isPlExpenseAccount : null,
      knownPlAccountNames,
    });
    const wasAlreadySynced =
      preExistingJournalPairs.has(`${periodYm}|${normAcc}`) ||
      alreadySyncedPairsFromFingerprints.has(`${periodYm}|${normAcc}`);

    const existing = existingByKey.get(mapKey);
    if (existing) {
      const isUntouchedPending = existing.treatment === "pending" && !existing.decided_by && !existing.decided_at;
      if (isUntouchedPending && (!YE_JOURNAL_ACTIVE_BUCKETS.has(plBucket) || isBeforeFy1 || wasAlreadySynced)) {
        bogusPendingToPurge.push(existing);
        continue;
      }

      const rawFx = parseFloat(row[11]);
      const fxRate = isQbBreakdown && Number.isFinite(rawFx) && rawFx > 0 ? rawFx : 1;
      const signedNet = round2_((parseFloat(row[2]) || 0) * fxRate);
      const vatAmt = round2_((parseFloat(row[3]) || 0) * fxRate);
      const txnDate = jMeta?.txnDate || `${periodYm}-${String(invDate.getDate()).padStart(2, "0")}`;
      const docNumber = String(jMeta?.docNumber || refStr.replace(/^Manual Journal\s*[-–]?\s*/i, "").trim() || journalId).slice(0, 120);
      const narration = String(jMeta?.narration || row[1] || "").trim().slice(0, 400);
      const lineDesc = String(jMeta?.lineDescription || row[1] || "").trim().slice(0, 400);
      const isAdjusting = Boolean(jMeta?.isAdjusting);

      const updated = {
        ...existing,
        doc_number: docNumber || existing.doc_number,
        txn_date: txnDate || existing.txn_date,
        narration: narration || existing.narration,
        line_description: lineDesc || existing.line_description,
        account_name: cleanAccName || existing.account_name,
        pl_bucket: plBucket,
        signed_net_amount: signedNet,
        vat_amount: vatAmt,
        is_adjusting: isAdjusting || existing.is_adjusting,
      };
      effectiveTreatments.push(updated);
      const changed =
        Math.abs(existing.signed_net_amount - updated.signed_net_amount) >= 0.01 ||
        existing.pl_bucket !== updated.pl_bucket ||
        existing.doc_number !== updated.doc_number ||
        existing.narration !== updated.narration;
      if (changed) toPersist.push(updated);
      continue;
    }

    if (isBeforeFy1 || wasAlreadySynced || !YE_JOURNAL_ACTIVE_BUCKETS.has(plBucket)) {
      continue;
    }

    const rawFx = parseFloat(row[11]);
    const fxRate = isQbBreakdown && Number.isFinite(rawFx) && rawFx > 0 ? rawFx : 1;
    const signedNet = round2_((parseFloat(row[2]) || 0) * fxRate);
    const vatAmt = round2_((parseFloat(row[3]) || 0) * fxRate);
    const txnDate = jMeta?.txnDate || `${periodYm}-${String(invDate.getDate()).padStart(2, "0")}`;
    const docNumber = String(jMeta?.docNumber || refStr.replace(/^Manual Journal\s*[-–]?\s*/i, "").trim() || journalId).slice(0, 120);
    const narration = String(jMeta?.narration || row[1] || "").trim().slice(0, 400);
    const lineDesc = String(jMeta?.lineDescription || row[1] || "").trim().slice(0, 400);
    const isAdjusting = Boolean(jMeta?.isAdjusting);

    // Newly arriving Month 12 or Month 1 manual journal line -> auto-hold as `pending`
    const heldRecord = normalizeTreatmentRow_(
      {
        client_id: ctx?.clientId || "",
        client_name: ctx?.clientName || "",
        period_ym: periodYm,
        fy_start_ym: boundary.fyStartYm,
        period_role: boundary.periodRole,
        journal_id: journalId,
        line_key: lineKey,
        doc_number: docNumber,
        txn_date: txnDate,
        narration,
        line_description: lineDesc,
        account_name: cleanAccName,
        normalized_account: normAcc,
        pl_bucket: plBucket,
        signed_net_amount: signedNet,
        vat_amount: vatAmt,
        is_adjusting: isAdjusting,
        treatment: "pending",
      },
      { clientId: ctx?.clientId || "", clientName: ctx?.clientName || "" }
    );
    effectiveTreatments.push(heldRecord);
    toPersist.push(heldRecord);
  }

  // Keep any persisted treatments for periods not present in this expenseRows slice,
  // purging any untouched bogus pending rows (Balance Sheet / pre-FY1).
  for (const [k, existing] of existingByKey.entries()) {
    if (seenKeys.has(k)) continue;
    if (existing.treatment === "pending" && !existing.decided_by && !existing.decided_at) {
      const reBucket = classifyJournalAccountBucket(existing.account_name, tenantKeyInfo, {
        knownPlAccountNames,
      });
      if (!YE_JOURNAL_ACTIVE_BUCKETS.has(reBucket) || (fy1StartYm && existing.period_ym < fy1StartYm)) {
        bogusPendingToPurge.push(existing);
        continue;
      }
    }
    effectiveTreatments.push(existing);
  }

  if (!dryRun && bogusPendingToPurge.length > 0 && ctx?.clientId) {
    await deleteBogusPendingYeTreatments_(ctx, bogusPendingToPurge, { supabase }).catch((err) => {
      console.warn(`[yeJournalTreatments] Failed purging bogus pending lines (${ctx?.clientName || ""}):`, err?.message || err);
    });
    await resolveClearedCachedYeReviewAlerts_(
      ctx,
      bogusPendingToPurge.map((r) => r.period_ym),
      effectiveTreatments,
      { supabase }
    ).catch(() => {});
  }

  if (!dryRun && toPersist.length > 0 && ctx?.clientId) {
    await upsertClientYeJournalTreatments(ctx, toPersist, { supabase }).catch((err) => {
      console.warn(`[yeJournalTreatments] Failed persisting auto-held lines (${ctx?.clientName || ""}):`, err?.message || err);
    });
  }

  return {
    effectiveTreatments,
    newlyHeldCount: toPersist.filter((r) => r.treatment === "pending" && !existingByKey.has(`${r.period_ym}|${r.line_key}`)).length,
    persistedCount: toPersist.length,
    purgedCount: bogusPendingToPurge.length,
  };
}

/**
 * Returns boundary months (`YYYY-MM`) covering Month 12 and Month 1 across
 * the client's Pulse Outgoings FY calendar (`>= FY1 start`), capped to current month + 1.
 */
export function computeClientBoundaryMonths(fyStartDateRaw, { fyCount = 3, nowDate = new Date() } = {}) {
  const fyList = buildDepreciationFyList(fyStartDateRaw, { fyCount });
  if (fyList.length === 0) return [];
  const fyStartMonth1 = parseFyStartMonth1(fyStartDateRaw);
  const cutoffYm = addMonthsToYm(
    `${nowDate.getFullYear()}-${String(nowDate.getMonth() + 1).padStart(2, "0")}`,
    1
  );

  const candidates = new Set();
  for (const fy of fyList) {
    if (fy.fyStartYm <= cutoffYm) candidates.add(fy.fyStartYm);
    if (fy.fyEndYm <= cutoffYm) candidates.add(fy.fyEndYm);
  }
  return [...candidates].sort().slice(-12).map((ym) => {
    const info = classifyFyBoundaryMonth(ym, fyStartMonth1);
    return {
      periodYm: ym,
      periodRole: info.periodRole || "fy_end",
      fyStartYm: info.fyStartYm,
      fyRangeLabel: formatFyRangeLabel(info.fyStartYm),
    };
  });
}

/**
 * Builds the full Year-end journals & Depreciation overview payload for PMA UI.
 */
export async function getClientYeJournalsOverview(
  ctx,
  { scanLive = false, supabase = null, fetchImpl = null, sleepImpl = null } = {}
) {
  const sb = supabase || getSupabaseAdmin();
  if (!sb || !ctx?.clientId) {
    throw new Error("Valid client context is required.");
  }

  const [tki, connCfg, plLinesRes, outItemsRes] = await Promise.all([
    loadTenantKeyInfo(ctx.clientId, { supabase: sb }).catch(() => null),
    loadTenantConnectorConfig(ctx, { supabase: sb }).catch(() => /** @type {Record<string, any>} */ ({})),
    fetchAllPagedRows(() =>
      sb
        .from("accounting_pl_lines")
        .select("source_tab, account_name, row_kind, monthly_amounts, raw_row")
        .eq("client_id", ctx.clientId)
        .order("id", { ascending: true })
    )
      .then((r) => (r.error ? { data: [] } : r))
      .catch(() => ({ data: [] })),
    fetchAllPagedRows(() =>
      sb
        .from("pulse_outgoing_items")
        .select("name")
        .eq("client_id", ctx.clientId)
        .order("id", { ascending: true })
    )
      .then((r) => (r.error ? { data: [] } : r))
      .catch(() => ({ data: [] })),
  ]);

  const fyStartDateRaw = tki?.fy_start_date || "";
  const fy1StartYm = parseFyStartYm(fyStartDateRaw);
  const fyStartMonth1 = parseFyStartMonth1(fyStartDateRaw);
  const fyList = buildDepreciationFyList(fyStartDateRaw, { fyCount: tki?.fy_count || 3 });
  const depreciationTreatment = normalizeDepreciationTreatmentConfig(
    /** @type {Record<string, any>} */ (connCfg)?.depreciation_treatment,
    { plCompSeedColsAtoE: /** @type {Record<string, any>} */ (connCfg)?.pl_comp_meta?.seedColsAtoE }
  );
  const boundaryPeriods = computeClientBoundaryMonths(fyStartDateRaw, { fyCount: tki?.fy_count || 3 });
  const targetYms = boundaryPeriods.map((p) => p.periodYm);
  const knownPlAccountNames = buildKnownPlAccountNamesSet({
    plLines: plLinesRes?.data || [],
    outgoingItems: outItemsRes?.data || [],
    tenantKeyInfo: tki,
  });

  let existingTreatments = await loadClientYeJournalTreatments(ctx, { supabase: sb, connectorConfig: connCfg });
  const existingByYmKey = new Map();
  for (const t of existingTreatments) {
    existingByYmKey.set(`${t.period_ym}|${t.line_key}`, t);
  }

  // Read manual journal period transactions across all months (used both for recurring-pattern analysis and boundary fallback)
  let allManualJournalPeriodTxns = [];
  let storedBoundaryTxns = [];
  const targetYmSet = new Set(targetYms);
  try {
    const { data, error } = await fetchAllPagedRows(() =>
      sb
        .from("pulse_outgoing_period_transactions")
        .select("period_ym, txn_date, category, supplier_desc, reference, net_amount, vat_amount")
        .eq("client_id", ctx.clientId)
        .ilike("reference", "Manual Journal%")
        .order("id", { ascending: true })
    );
    if (!error && Array.isArray(data)) {
      allManualJournalPeriodTxns = data;
      storedBoundaryTxns = data.filter((tx) => targetYmSet.has(String(tx?.period_ym || "").trim()));
    }
  } catch {
    // Non-fatal
  }

  // Build journal groups keyed by `periodYm|journalId`
  const journalsMap = new Map();
  const warnings = [];
  let scannedLive = false;
  let liveJournalsList = [];
  const liveIsPlByYmLineKey = new Map();

  const addJournalLine_ = (header, lineObj) => {
    const pYm = header.periodYm;
    const jKey = `${pYm}|${header.journalId}`;
    if (!journalsMap.has(jKey)) {
      const bInfo = classifyFyBoundaryMonth(pYm, fyStartMonth1);
      journalsMap.set(jKey, {
        periodYm: pYm,
        fyStartYm: bInfo.fyStartYm,
        fyRangeLabel: formatFyRangeLabel(bInfo.fyStartYm),
        periodRole: bInfo.periodRole || "fy_end",
        journalId: header.journalId,
        docNumber: header.docNumber || header.journalId,
        txnDate: header.txnDate || "",
        narration: header.narration || "",
        isAdjusting: Boolean(header.isAdjusting),
        tool: header.tool || String(tki?.accounting_tool || "").toLowerCase(),
        lines: [],
      });
    }
    journalsMap.get(jKey).lines.push(lineObj);
  };

  if (scanLive && targetYms.length > 0) {
    try {
      const liveRes = await fetchTargetedBoundaryManualJournals(ctx, { targetYms, fetchImpl, sleepImpl });
      if (liveRes?.warning) warnings.push(liveRes.warning);
      if (liveRes?.success && Array.isArray(liveRes.journals) && liveRes.journals.length > 0) {
        scannedLive = true;
        liveJournalsList = liveRes.journals;
        for (const jnl of liveRes.journals) {
          const occCounter = new Map();
          for (const ln of jnl.lines || []) {
            const normAcc = normalizeYeAccountKey(ln.accountName);
            if (!normAcc) continue;
            const occIdx = occCounter.get(normAcc) || 0;
            occCounter.set(normAcc, occIdx + 1);
            const lineKey = buildCanonicalYeJournalLineKey({
              journalId: jnl.journalId,
              normalizedAccount: normAcc,
              occurrenceIndex: occIdx,
            });
            if (typeof ln.isPlAccount === "boolean") {
              liveIsPlByYmLineKey.set(`${jnl.periodYm}|${lineKey}`, ln.isPlAccount);
            }
          }
        }
      }
    } catch (err) {
      warnings.push(`Could not refresh live journals: ${err?.message || err}`);
    }
  }

  // Self-heal untouched bogus `pending` rows (Balance Sheet / non-P&L / pre-FY1)
  const bogusRows = [];
  const cleanExisting = [];
  for (const t of existingTreatments) {
    const isUntouchedPending = t.treatment === "pending" && !t.decided_by && !t.decided_at;
    if (isUntouchedPending) {
      const lk = `${t.period_ym}|${t.line_key}`;
      const liveIsPl = liveIsPlByYmLineKey.has(lk) ? liveIsPlByYmLineKey.get(lk) : null;
      const reBucket = classifyJournalAccountBucket(t.account_name, tki, {
        isPlAccount: liveIsPl,
        knownPlAccountNames,
      });
      if ((fy1StartYm && t.period_ym < fy1StartYm) || liveIsPl === false || !YE_JOURNAL_ACTIVE_BUCKETS.has(reBucket)) {
        bogusRows.push(t);
        existingByYmKey.delete(lk);
        continue;
      }
    }
    cleanExisting.push(t);
  }
  existingTreatments = cleanExisting;

  if (bogusRows.length > 0) {
    await deleteBogusPendingYeTreatments_(ctx, bogusRows, { supabase: sb }).catch(() => {});
    await resolveClearedCachedYeReviewAlerts_(
      ctx,
      bogusRows.map((r) => r.period_ym),
      cleanExisting,
      { supabase: sb }
    ).catch(() => {});
    const hadActiveImpact = bogusRows.some((t) => YE_JOURNAL_ACTIVE_BUCKETS.has(t.pl_bucket));
    if (hadActiveImpact) {
      try {
        const { syncExpenseTransactionBreakdownDirect } = await import("./nativeOutgoingsSyncService.js");
        await syncExpenseTransactionBreakdownDirect(ctx, { skipBankAutoRecon: true, suppressOutgoingsUpdateAutoLog: true }).catch(() => {});
        await markClientRelationalInputsDirty(ctx.clientId).catch(() => {});
        await recalculateClientPureRelational({
          clientId: ctx.clientId,
          clientName: ctx.clientName || "",
          persist: true,
          dirtyDomains: ["outgoings"],
        }).catch(() => {});
        await invalidateClientExpensesAndFinancialCaches_(ctx);
      } catch {
        // Non-fatal self-heal resync
      }
    }
  }

  if (scannedLive && liveJournalsList.length > 0) {
    for (const jnl of liveJournalsList) {
      const occCounter = new Map();
      const bInfo = classifyFyBoundaryMonth(jnl.periodYm, fyStartMonth1);
      for (const ln of jnl.lines || []) {
        const normAcc = normalizeYeAccountKey(ln.accountName);
        if (!normAcc) continue;
        const occIdx = occCounter.get(normAcc) || 0;
        occCounter.set(normAcc, occIdx + 1);
        const lineKey = buildCanonicalYeJournalLineKey({
          journalId: jnl.journalId,
          normalizedAccount: normAcc,
          occurrenceIndex: occIdx,
        });
        const saved = existingByYmKey.get(`${jnl.periodYm}|${lineKey}`);
        const plBucket = classifyJournalAccountBucket(ln.accountName, tki, {
          isPlAccount: typeof ln.isPlAccount === "boolean" ? ln.isPlAccount : null,
          knownPlAccountNames,
        });
        const isActionable = YE_JOURNAL_ACTIVE_BUCKETS.has(plBucket);
        addJournalLine_(jnl, {
          lineKey,
          accountName: ln.accountName,
          normalizedAccount: normAcc,
          lineDescription: ln.lineDescription || jnl.narration || "",
          plBucket,
          signedNetAmount: round2_(ln.signedNetAmount),
          vatAmount: round2_(ln.vatAmount),
          postingType: ln.postingType || "",
          treatment: isActionable && saved ? saved.treatment : "apply",
          uiStatus: isActionable
            ? (saved ? saved.treatment : "unreviewed")
            : "non_operating_info",
          noteText: saved?.note_text || "",
          decidedBy: saved?.decided_by || "",
          decidedAt: saved?.decided_at || null,
          hasDecisionRecord: Boolean(saved),
          isActionable,
          fyStartYm: bInfo.fyStartYm,
        });
      }
    }
  }

  // Merge any persisted treatment records not already included from live scan
  const includedLineKeys = new Set();
  for (const j of journalsMap.values()) {
    for (const ln of j.lines) includedLineKeys.add(`${j.periodYm}|${ln.lineKey}`);
  }
  for (const saved of existingTreatments) {
    const lk = `${saved.period_ym}|${saved.line_key}`;
    if (includedLineKeys.has(lk)) continue;
    includedLineKeys.add(lk);
    const reBucket = classifyJournalAccountBucket(saved.account_name, tki, {
      isPlAccount: liveIsPlByYmLineKey.has(lk) ? liveIsPlByYmLineKey.get(lk) : null,
      knownPlAccountNames,
    });
    const isActionable = YE_JOURNAL_ACTIVE_BUCKETS.has(reBucket);
    addJournalLine_(
      {
        periodYm: saved.period_ym,
        journalId: saved.journal_id,
        docNumber: saved.doc_number,
        txnDate: saved.txn_date,
        narration: saved.narration,
        isAdjusting: saved.is_adjusting,
        tool: String(tki?.accounting_tool || "").toLowerCase(),
      },
      {
        lineKey: saved.line_key,
        accountName: saved.account_name,
        normalizedAccount: saved.normalized_account,
        lineDescription: saved.line_description,
        plBucket: reBucket,
        signedNetAmount: round2_(saved.signed_net_amount),
        vatAmount: round2_(saved.vat_amount),
        treatment: isActionable ? saved.treatment : "apply",
        uiStatus: isActionable ? saved.treatment : "non_operating_info",
        noteText: saved.note_text || "",
        decidedBy: saved.decided_by || "",
        decidedAt: saved.decided_at || null,
        hasDecisionRecord: true,
        isActionable,
        fyStartYm: saved.fy_start_ym,
      }
    );
  }

  // Fallback: when not scanned live (or live returned 0), surface legacy manual journal rows from pulse_outgoing_period_transactions
  if (!scannedLive && storedBoundaryTxns.length > 0) {
    const occCounter = new Map();
    for (const tx of storedBoundaryTxns) {
      const refStr = String(tx?.reference || "").trim();
      if (!refStr.toLowerCase().startsWith("manual journal")) continue;
      const pYm = String(tx?.period_ym || "").trim();
      const normAcc = normalizeYeAccountKey(tx?.category || "");
      if (!pYm || !normAcc) continue;
      // Avoid duplicating if a saved record already exists for same (periodYm, normAcc)
      const alreadyHasSaved = existingTreatments.some(
        (s) => s.period_ym === pYm && s.normalized_account === normAcc
      );
      if (alreadyHasSaved) continue;
      const docPart = refStr.replace(/^Manual Journal\s*[-–]?\s*/i, "").trim() || "Manual journal";
      const jId = docPart;
      const occKey = `${pYm}|${jId}|${normAcc}`;
      const occIdx = occCounter.get(occKey) || 0;
      occCounter.set(occKey, occIdx + 1);
      const lineKey = buildCanonicalYeJournalLineKey({ journalId: jId, normalizedAccount: normAcc, occurrenceIndex: occIdx });
      const bInfo = classifyFyBoundaryMonth(pYm, fyStartMonth1);
      const plBucket = classifyJournalAccountBucket(tx.category, tki, { knownPlAccountNames });
      const isActionable = YE_JOURNAL_ACTIVE_BUCKETS.has(plBucket);
      addJournalLine_(
        {
          periodYm: pYm,
          journalId: jId,
          docNumber: docPart,
          txnDate: String(tx.txn_date || ""),
          narration: String(tx.supplier_desc || "Manual journal"),
          isAdjusting: false,
          tool: String(tki?.accounting_tool || "").toLowerCase(),
        },
        {
          lineKey,
          accountName: String(tx.category || ""),
          normalizedAccount: normAcc,
          lineDescription: String(tx.supplier_desc || ""),
          plBucket,
          signedNetAmount: round2_(tx.net_amount),
          vatAmount: round2_(tx.vat_amount),
          treatment: "apply",
          uiStatus: isActionable ? "unreviewed" : "non_operating_info",
          noteText: "",
          decidedBy: "",
          decidedAt: null,
          hasDecisionRecord: false,
          isActionable,
          fyStartYm: bInfo.fyStartYm,
        }
      );
    }
  }

  const rawJournals = Array.from(journalsMap.values())
    .filter((j) => (!fy1StartYm || j.periodYm >= fy1StartYm) && j.lines.some((ln) => ln.isActionable))
    .sort((a, b) => {
      const ymCmp = b.periodYm.localeCompare(a.periodYm);
      if (ymCmp !== 0) return ymCmp;
      return String(a.docNumber || "").localeCompare(String(b.docNumber || ""));
    });

  const { byAccount: plActualsByAccount, observedYms: plObservedYms } = buildPlActualsByAccountAndYm({
    plLines: plLinesRes?.data || [],
    plHeaders: connCfg?.pl_headers || [],
    year0PlHeaders: connCfg?.year0_pl_headers || [],
  });
  const journals = annotateYeJournalsWithRecommendations(rawJournals, {
    manualJournalPeriodTxns: allManualJournalPeriodTxns,
    plActualsByAccount,
    plObservedYms,
    existingTreatments,
    fyStartMonth1,
  });

  let pendingLineCount = 0;
  let unreviewedLineCount = 0;
  for (const j of journals) {
    for (const ln of j.lines) {
      if (!ln.isActionable) continue;
      if (ln.uiStatus === "pending") pendingLineCount++;
      else if (ln.uiStatus === "unreviewed") unreviewedLineCount++;
    }
  }

  const schemaStatus = await checkYeJournalTreatmentsSchemaStatus(sb);

  return {
    success: true,
    clientId: ctx.clientId,
    clientName: ctx.clientName || tki?.client_name || "",
    accountingTool: tki?.accounting_tool || "None",
    fyStartDate: fyStartDateRaw,
    fyStartMonth1,
    fyList,
    boundaryPeriods,
    depreciationTreatment,
    journals,
    pendingLineCount,
    unreviewedLineCount,
    scannedLive,
    schemaReady: schemaStatus.schemaReady,
    warning: warnings.join(" ").trim(),
  };
}

/**
 * Persists depreciation treatment (default + per-FY overrides), updates
 * `pl_comp_meta.seedColsAtoE` for legacy parity, updates the Depreciation row
 * across `pulse_outgoing_items`, and optionally resyncs Outgoings + financials.
 */
export async function saveAndApplyClientDepreciationTreatment(
  ctx,
  rawDepConfig,
  {
    skipFinalRecalc = false,
    userEmail = "",
    openedFromAlert = false,
    originAlertKey = "",
    sessionId = "",
    sessionUser = null,
    supabase = null,
  } = {}
) {
  const sb = supabase || getSupabaseAdmin();
  if (!sb || !ctx?.clientId) {
    throw new Error("Valid client context is required.");
  }

  const [tki, connCfg] = await Promise.all([
    loadTenantKeyInfo(ctx.clientId, { supabase: sb, bypassCache: true }),
    loadTenantConnectorConfig(ctx, { supabase: sb }).catch(() => /** @type {Record<string, any>} */ ({})),
  ]);
  const prevSeed = Array.isArray(connCfg?.pl_comp_meta?.seedColsAtoE)
    ? connCfg.pl_comp_meta.seedColsAtoE
    : [];
  const prevDepConfig = normalizeDepreciationTreatmentConfig(/** @type {Record<string, any>} */ (connCfg)?.depreciation_treatment, {
    plCompSeedColsAtoE: prevSeed,
  });
  const nextDepConfig = normalizeDepreciationTreatmentConfig(rawDepConfig, {
    plCompSeedColsAtoE: prevSeed,
  });
  const nextSeed = patchPlCompSeedWithDepreciationConfig(prevSeed, nextDepConfig);

  await saveConnectorConfigPatch(ctx, {
    depreciation_treatment: nextDepConfig,
    pl_comp_meta: { ...(connCfg?.pl_comp_meta || {}), seedColsAtoE: nextSeed },
  });

  // Update the Depreciation row in `pulse_outgoing_items` across all horizon FY months
  const fyStartMonth1 = parseFyStartMonth1(tki?.fy_start_date);
  const cal = computeFyCalendar(tki?.fy_start_date, { fyCount: Math.max(3, Number(tki?.fy_count) || 3) });
  const horizonMonths = Array.isArray(cal?.months) ? cal.months : [];

  let updatedOutgoingRow = false;
  if (horizonMonths.length > 0) {
    const { data: expItems, error: expErr } = await fetchAllPagedRows(() =>
      sb
        .from("pulse_outgoing_items")
        .select("id, name, section, sheet_row_num, monthly_amounts, monthly_ym_amounts, raw_scalars")
        .eq("client_id", ctx.clientId)
        .eq("section", "expense")
        .order("id", { ascending: true })
    );
    if (expErr) throw new Error(`Failed loading expense rows: ${expErr.message}`);

    const depRow = (expItems || []).find((r) => /depreciation/i.test(String(r?.name || ""))) || null;

    const anyFixedPositive =
      (nextDepConfig.defaultMode === "fixed_per_month" && nextDepConfig.defaultMonthlyAmount > 0) ||
      Object.values(nextDepConfig.byFyStartYm || {}).some(
        (ov) => ov?.mode === "fixed_per_month" && ov?.monthlyAmount > 0
      );

    if (!depRow && anyFixedPositive) {
      const { data: allOutRows } = await fetchAllPagedRows(() =>
        sb
          .from("pulse_outgoing_items")
          .select("sheet_row_num")
          .eq("client_id", ctx.clientId)
          .order("id", { ascending: true })
      );
      const occupiedRows = new Set(
        (allOutRows || [])
          .map((r) => Number(r?.sheet_row_num))
          .filter((n) => Number.isInteger(n))
      );
      let depSheetRowNum = null;
      for (let rn = 224; rn >= 126; rn--) {
        if (!occupiedRows.has(rn)) {
          depSheetRowNum = rn;
          break;
        }
      }
      const initYm = Object.create(null);
      const initCol = Object.create(null);
      for (const m of horizonMonths) {
        const eff = resolveMonthlyDepreciationForYm(nextDepConfig, m.ym, fyStartMonth1);
        const colIdx = m.index < 36 ? MONTHLY_36_BAND_COLS[m.index] : undefined;
        if (eff.mode === "fixed_per_month") {
          initYm[m.ym] = eff.monthlyAmount;
          if (colIdx !== undefined) initCol[String(colIdx)] = eff.monthlyAmount;
        }
      }
      const { error: insErr } = await sb.from("pulse_outgoing_items").insert({
        client_id: ctx.clientId,
        client_name: ctx.clientName || tki?.client_name || "",
        section: "expense",
        sheet_row_num: depSheetRowNum,
        name: "Depreciation expense",
        vat_applicable: "No",
        invoice_timing: "Curr",
        payment_timing: "Curr",
        delivery_pct: 0,
        monthly_amounts: { ...initCol },
        monthly_ym_amounts: { ...initYm },
        raw_scalars: {
          0: "Depreciation expense",
          1: "No",
          2: "Curr",
          3: "Curr",
          4: 0,
          _depreciationUpdatedBy: userEmail || "PMA",
        },
      });
      if (!insErr) updatedOutgoingRow = true;
    } else if (depRow) {
      const nextYm = { ...(depRow.monthly_ym_amounts && typeof depRow.monthly_ym_amounts === "object" ? depRow.monthly_ym_amounts : {}) };
      const nextCol = { ...(depRow.monthly_amounts && typeof depRow.monthly_amounts === "object" ? depRow.monthly_amounts : {}) };
      const nextScalars = { ...(depRow.raw_scalars && typeof depRow.raw_scalars === "object" ? depRow.raw_scalars : {}) };
      let rowDirty = false;
      for (const m of horizonMonths) {
        const prevEff = resolveMonthlyDepreciationForYm(prevDepConfig, m.ym, fyStartMonth1);
        const nextEff = resolveMonthlyDepreciationForYm(nextDepConfig, m.ym, fyStartMonth1);
        const colIdx = m.index < 36 ? MONTHLY_36_BAND_COLS[m.index] : undefined;
        if (nextEff.mode === "fixed_per_month") {
          if (Math.abs((Number(nextYm[m.ym]) || 0) - nextEff.monthlyAmount) >= 0.005 || nextYm[m.ym] === undefined) {
            nextYm[m.ym] = nextEff.monthlyAmount;
            if (colIdx !== undefined) nextCol[String(colIdx)] = nextEff.monthlyAmount;
            rowDirty = true;
          }
        } else if (prevEff.mode === "fixed_per_month" && nextEff.mode === "as_is") {
          // Clear previously fixed values when switched back to `as_is` (sync will repopulate finalised months from P&L)
          if (Math.abs(Number(nextYm[m.ym]) || 0) >= 0.005) {
            nextYm[m.ym] = 0;
            if (colIdx !== undefined) nextCol[String(colIdx)] = 0;
            rowDirty = true;
          }
        }
      }
      if (rowDirty) {
        nextScalars._depreciationUpdatedBy = userEmail || "PMA";
        const { error: updErr } = await sb
          .from("pulse_outgoing_items")
          .update({
            monthly_amounts: nextCol,
            monthly_ym_amounts: nextYm,
            raw_scalars: nextScalars,
          })
          .eq("id", depRow.id);
        if (!updErr) updatedOutgoingRow = true;
      }
    }
  }

  invalidateTenantKeyInfoCache(ctx.clientName, ctx.clientId);
  invalidateClientNativeMasterCompCache(ctx.clientName);

  let autoAcknowledgedAlertKeys = [];
  if (!skipFinalRecalc) {
    const { syncExpenseTransactionBreakdownDirect } = await import("./nativeOutgoingsSyncService.js");
    await syncExpenseTransactionBreakdownDirect(ctx, {
      skipBankAutoRecon: true,
      suppressOutgoingsUpdateAutoLog: true,
    }).catch((e) => {
      console.warn(`[yeJournalTreatments] Post-depreciation breakdown sync warning (${ctx.clientName}):`, e?.message || e);
    });
    await markClientRelationalInputsDirty(ctx.clientId).catch(() => {});
    await recalculateClientPureRelational({
      clientId: ctx.clientId,
      clientName: ctx.clientName || "",
      persist: true,
      dirtyDomains: ["outgoings"],
    }).catch((e) => {
      console.warn(`[yeJournalTreatments] Post-depreciation recalc warning (${ctx.clientName}):`, e?.message || e);
    });
    await computeAndPersistNativeMasterComparisons(ctx, { domains: ["dir", "pl"] }).catch(() => {});
    await invalidateClientExpensesAndFinancialCaches_(ctx);
    if (String(ctx?.sheetBridgeMode || "").trim().toLowerCase() !== "off") {
      scheduleOutboundSheetBridgeSync(ctx.clientName, ["Outgoings"]);
    }
    const clearedDepKeys = await resolveClearedDepreciationAlertsForClient_(ctx, nextDepConfig, tki, {
      appendIfMissing: false,
      supabase: sb,
    });
    autoAcknowledgedAlertKeys = [...clearedDepKeys];

    if (openedFromAlert && originAlertKey) {
      try {
        const { resolveSingleProactiveAlertInMemoryAndCache } = await import("./alertState.js");
        await resolveSingleProactiveAlertInMemoryAndCache({
          sheets: null,
          acId: undefined,
          clientName: ctx.clientName,
          alertType: originAlertKey.split("|")[0] || "fixed_depreciation_actuals_detected",
          alertKey: originAlertKey,
          resolution: "Updated depreciation treatment in PMA",
          sessionId,
          sessionUser,
          isSystemAuthorized: true,
        });
        if (!autoAcknowledgedAlertKeys.includes(originAlertKey)) {
          autoAcknowledgedAlertKeys.push(originAlertKey);
        }
      } catch (err) {
        console.warn(`[yeJournalTreatments] Non-fatal origin alert resolution warning (${ctx.clientName}):`, err?.message || err);
      }
    }
  }

  return {
    success: true,
    depreciationTreatment: nextDepConfig,
    updatedOutgoingRow,
    autoAcknowledgedAlertKeys,
  };
}

/**
 * Resolves any `fixed_depreciation_actuals_detected` alert whose financial year
 * is now switched to `as_is`. When `appendIfMissing` is `false` (generic save),
 * only resolves alerts that already exist in `alert_memory` so setup saves never
 * create spurious history rows.
 */
async function resolveClearedDepreciationAlertsForClient_(
  ctx,
  nextDepConfig,
  tki,
  { appendIfMissing = false, targetFyStartYm = "", supabase = null } = {}
) {
  const clientName = String(ctx?.clientName || "").trim();
  if (!clientName) return [];
  const resolvedKeys = [];
  try {
    const sb = supabase || getSupabaseAdmin();
    const fyStartMonth1 = parseFyStartMonth1(tki?.fy_start_date);
    const fyList = buildDepreciationFyList(tki?.fy_start_date, {
      fyCount: Math.max(4, Number(tki?.fy_count) || 3),
    });
    const candidateYms = new Set();
    for (const fy of fyList) {
      if (fy?.fyStartYm) candidateYms.add(fy.fyStartYm);
    }
    for (const k of Object.keys(nextDepConfig?.byFyStartYm || {})) {
      if (YM_RE.test(k)) candidateYms.add(k);
    }
    if (targetFyStartYm && YM_RE.test(targetFyStartYm)) {
      candidateYms.add(targetFyStartYm);
    }
    if (candidateYms.size === 0) return [];

    const toResolve = [];
    for (const fyYm of candidateYms) {
      const eff = resolveMonthlyDepreciationForYm(nextDepConfig, fyYm, fyStartMonth1);
      if (eff.mode !== "as_is") continue;
      const alertKey = `fixed_depreciation_actuals_detected|${clientName}|${fyYm}`;
      const hash = createHash("sha256").update(alertKey).digest("hex").substring(0, 16);
      toResolve.push({ fyYm, alertKey, hash });
    }
    if (toResolve.length === 0) return [];

    const { resolveSingleProactiveAlertInMemoryAndCache } = await import("./alertState.js");
    for (const item of toResolve) {
      let shouldResolve = appendIfMissing && (!targetFyStartYm || item.fyYm === targetFyStartYm);
      if (!shouldResolve && sb) {
        const existingRows = await loadActiveClientProactiveRowsForYe_(
          sb,
          ctx,
          ["fixed_depreciation_actuals_detected"],
          { status: "", limit: 1, fingerprintHash: item.hash }
        );
        if (Array.isArray(existingRows) && existingRows.length > 0) {
          shouldResolve = true;
        }
      }
      if (!shouldResolve) continue;
      await resolveSingleProactiveAlertInMemoryAndCache({
        sheets: null,
        acId: undefined,
        clientName,
        alertType: "fixed_depreciation_actuals_detected",
        alertKey: item.alertKey,
        resolution: "Switched depreciation treatment to actual accounting P&L (as-is)",
        isSystemAuthorized: true,
      });
      resolvedKeys.push(item.alertKey);
    }
  } catch (err) {
    console.warn(`[yeJournalTreatments] Non-fatal depreciation alert resolution warning (${clientName}):`, err?.message || err);
  }
  return resolvedKeys;
}

/**
 * Switches a client's depreciation treatment for `fyStartYm` (and optionally
 * future financial years) to `as_is`, preserving any earlier `fixed_per_month`
 * financial years verbatim, resyncs Outgoings, and resolves the corresponding
 * `fixed_depreciation_actuals_detected` alert.
 */
export async function switchClientFyDepreciationToAsIs(
  ctx,
  { fyStartYm = "", includeFutureFys = true, userEmail = "", supabase = null } = {}
) {
  const sb = supabase || getSupabaseAdmin();
  if (!sb || !ctx?.clientId) {
    throw new Error("Valid client context is required.");
  }

  const [tki, connCfg] = await Promise.all([
    loadTenantKeyInfo(ctx.clientId, { supabase: sb, bypassCache: true }),
    loadTenantConnectorConfig(ctx, { supabase: sb }).catch(() => /** @type {Record<string, any>} */ ({})),
  ]);
  const prevDepConfig = normalizeDepreciationTreatmentConfig(/** @type {Record<string, any>} */ (connCfg)?.depreciation_treatment, {
    plCompSeedColsAtoE: /** @type {Record<string, any>} */ (connCfg)?.pl_comp_meta?.seedColsAtoE,
  });
  const fyList = buildDepreciationFyList(tki?.fy_start_date, {
    fyCount: Math.max(4, Number(tki?.fy_count) || 3),
  });
  const nextDepConfig = computeDepreciationConfigAfterSwitchingFyToAsIs(
    prevDepConfig,
    fyStartYm,
    { fyList, includeFutureFys }
  );

  const res = await saveAndApplyClientDepreciationTreatment(ctx, nextDepConfig, {
    userEmail,
    supabase: sb,
  });
  await resolveClearedDepreciationAlertsForClient_(ctx, nextDepConfig, tki, {
    appendIfMissing: true,
    targetFyStartYm: fyStartYm,
    supabase: sb,
  });
  return res;
}

/**
 * Applies user-selected per-line treatments for Month 12 / Month 1 manual journals
 * (and optional inline depreciation FY update), resyncs Outgoings, recomputes
 * financials, and resolves any cleared `ye_journal_review` alerts.
 */
export async function applyYeJournalDecisionsAndResyncClient(
  ctx,
  {
    decisions = [],
    depreciationTreatment = null,
    userEmail = "",
    openedFromAlert = false,
    originAlertKey = "",
    sessionId = "",
    sessionUser = null,
    supabase = null,
  } = {}
) {
  const sb = supabase || getSupabaseAdmin();
  if (!sb || !ctx?.clientId) {
    throw new Error("Valid client context is required.");
  }
  const safeDecisions = Array.isArray(decisions) ? decisions.slice(0, 200) : [];
  if (safeDecisions.length === 0 && !depreciationTreatment) {
    return { success: true, savedCount: 0 };
  }

  const tki = await loadTenantKeyInfo(ctx.clientId, { supabase: sb }).catch(() => null);
  const fyStartMonth1 = parseFyStartMonth1(tki?.fy_start_date);
  const nowIso = new Date().toISOString();

  let savedCount = 0;
  const touchedYms = new Set();

  if (safeDecisions.length > 0) {
    const rowsToUpsert = [];
    for (const dec of safeDecisions) {
      if (!dec || typeof dec !== "object") continue;
      const periodYm = String(dec.periodYm || dec.period_ym || "").trim();
      if (!YM_RE.test(periodYm)) continue;
      const treatment = String(dec.treatment || "").trim().toLowerCase();
      if (!YE_JOURNAL_VALID_TREATMENTS.has(treatment)) continue;
      const accountName = String(dec.accountName || dec.account_name || "").trim();
      const normAcc = normalizeYeAccountKey(dec.normalizedAccount || dec.normalized_account || accountName);
      if (!normAcc) continue;
      const boundary = classifyFyBoundaryMonth(periodYm, fyStartMonth1);
      const fyStartYm = YM_RE.test(String(dec.fyStartYm || dec.fy_start_ym || "").trim())
        ? String(dec.fyStartYm || dec.fy_start_ym).trim()
        : boundary.fyStartYm;
      const periodRole = dec.periodRole === "fy_start_reverse" || boundary.periodRole === "fy_start_reverse"
        ? "fy_start_reverse"
        : "fy_end";
      const plBucket = classifyJournalAccountBucket(accountName, tki);
      if (!YE_JOURNAL_ACTIVE_BUCKETS.has(plBucket)) continue;

      rowsToUpsert.push({
        client_id: ctx.clientId,
        client_name: ctx.clientName || tki?.client_name || "",
        period_ym: periodYm,
        fy_start_ym: fyStartYm,
        period_role: periodRole,
        journal_id: String(dec.journalId || dec.journal_id || "jnl").trim(),
        line_key: String(dec.lineKey || dec.line_key || "").trim() || buildCanonicalYeJournalLineKey({
          journalId: dec.journalId || dec.journal_id || "jnl",
          normalizedAccount: normAcc,
          occurrenceIndex: 0,
        }),
        doc_number: String(dec.docNumber || dec.doc_number || "").trim(),
        txn_date: String(dec.txnDate || dec.txn_date || "").trim(),
        narration: String(dec.narration || "").trim(),
        line_description: String(dec.lineDescription || dec.line_description || "").trim(),
        account_name: accountName,
        normalized_account: normAcc,
        pl_bucket: plBucket,
        signed_net_amount: round2_(dec.signedNetAmount ?? dec.signed_net_amount),
        vat_amount: round2_(dec.vatAmount ?? dec.vat_amount),
        is_adjusting: Boolean(dec.isAdjusting ?? dec.is_adjusting),
        treatment,
        note_text: String(dec.noteText || dec.note_text || "").trim(),
        decided_by: String(userEmail || "").trim(),
        decided_at: treatment !== "pending" ? nowIso : null,
      });
      touchedYms.add(periodYm);
    }

    if (rowsToUpsert.length > 0) {
      const resUp = await upsertClientYeJournalTreatments(ctx, rowsToUpsert, { supabase: sb });
      savedCount = resUp.persisted;
    }
  }

  let depRes = null;
  if (depreciationTreatment && typeof depreciationTreatment === "object") {
    depRes = await saveAndApplyClientDepreciationTreatment(ctx, depreciationTreatment, {
      skipFinalRecalc: true,
      userEmail,
      supabase: sb,
    });
  }

  // Resync Outgoings breakdown (applies backouts, 1/12 spreads, and depreciation treatment)
  const { syncExpenseTransactionBreakdownDirect } = await import("./nativeOutgoingsSyncService.js");
  await syncExpenseTransactionBreakdownDirect(ctx, {
    skipBankAutoRecon: true,
    suppressOutgoingsUpdateAutoLog: true,
  });

  await markClientRelationalInputsDirty(ctx.clientId).catch(() => {});
  await recalculateClientPureRelational({
    clientId: ctx.clientId,
    clientName: ctx.clientName || "",
    persist: true,
    dirtyDomains: ["outgoings"],
  }).catch((e) => {
    console.warn(`[yeJournalTreatments] Post-decision recalc warning (${ctx.clientName}):`, e?.message || e);
  });

  await computeAndPersistNativeMasterComparisons(ctx, { domains: ["dir", "pl"] }).catch(() => {});
  await invalidateClientExpensesAndFinancialCaches_(ctx);
  if (String(ctx?.sheetBridgeMode || "").trim().toLowerCase() !== "off") {
    scheduleOutboundSheetBridgeSync(ctx.clientName, ["Outgoings"]);
  }

  // Auto-acknowledge cleared `ye_journal_review` and related boundary-month journal alerts
  let autoAcknowledgedAlertKeys = [];
  if (touchedYms.size > 0 || (openedFromAlert && originAlertKey)) {
    try {
      const [latest, plLinesRes, outItemsRes] = await Promise.all([
        loadClientYeJournalTreatments(ctx, { supabase: sb }),
        fetchAllPagedRows(() =>
          sb
            .from("accounting_pl_lines")
            .select("account_name, row_kind")
            .eq("client_id", ctx.clientId)
            .order("id", { ascending: true })
        )
          .then((r) => (r.error ? { data: [] } : r))
          .catch(() => ({ data: [] })),
        fetchAllPagedRows(() =>
          sb
            .from("pulse_outgoing_items")
            .select("name")
            .eq("client_id", ctx.clientId)
            .order("id", { ascending: true })
        )
          .then((r) => (r.error ? { data: [] } : r))
          .catch(() => ({ data: [] })),
      ]);
      const fy1StartYm = parseFyStartYm(tki?.fy_start_date);
      const knownPlAccountNames = buildKnownPlAccountNamesSet({
        plLines: plLinesRes?.data || [],
        outgoingItems: outItemsRes?.data || [],
        tenantKeyInfo: tki,
      });
      const validLatest = latest.filter((r) => {
        if (fy1StartYm && r.period_ym < fy1StartYm) return false;
        const reBucket = classifyJournalAccountBucket(r.account_name, tki, { knownPlAccountNames });
        return YE_JOURNAL_ACTIVE_BUCKETS.has(reBucket);
      });
      const remainingPending = validLatest.filter((r) => r.treatment === "pending");
      const clearedBoundaryYms = new Set(
        [...touchedYms].filter((pYm) => !remainingPending.some((r) => r.period_ym === pYm))
      );
      const allModalLinesActioned =
        remainingPending.length === 0 &&
        safeDecisions.every((d) => d?.treatment && String(d.treatment).toLowerCase() !== "pending");

      if (openedFromAlert && remainingPending.length === 0) {
        const boundaryPeriods = computeClientBoundaryMonths(tki?.fy_start_date, {
          fyCount: tki?.fy_count || 3,
        });
        for (const bp of boundaryPeriods) {
          if (bp?.periodYm && !remainingPending.some((r) => r.period_ym === bp.periodYm)) {
            clearedBoundaryYms.add(bp.periodYm);
          }
        }
      }

      const actionedAccountsByYm = new Map();
      for (const r of validLatest) {
        if (r.treatment === "pending") continue;
        if (!actionedAccountsByYm.has(r.period_ym)) {
          actionedAccountsByYm.set(r.period_ym, new Set());
        }
        actionedAccountsByYm.get(r.period_ym).add(r.normalized_account);
      }

      autoAcknowledgedAlertKeys = await autoAcknowledgeRelatedYeAlertsInMemory_(ctx, {
        actionedBoundaryYms: clearedBoundaryYms,
        actionedAccountsByYm,
        originAlertKey,
        openedFromAlert,
        allModalLinesActioned,
        sessionId,
        sessionUser,
        supabase: sb,
      });
    } catch {
      // Non-fatal alert cleanup
    }
  }

  return {
    success: true,
    savedCount,
    depreciationTreatment: depRes?.depreciationTreatment || null,
    autoAcknowledgedAlertKeys,
  };
}

/**
 * Computes fast pending/unreviewed counts and current depreciation config summary
 * for PMA Expenses badge/banner display.
 */
export async function getClientYeJournalBadgeSummary(ctx, { supabase = null } = {}) {
  const sb = supabase || getSupabaseAdmin();
  if (!sb || !ctx?.clientId) {
    return { pendingCount: 0, unreviewedCount: 0, depreciationTreatment: null, fyList: [] };
  }
  const [tki, connCfg, plLinesRes, outItemsRes] = await Promise.all([
    loadTenantKeyInfo(ctx.clientId, { supabase: sb }).catch(() => null),
    loadTenantConnectorConfig(ctx, { supabase: sb }).catch(() => /** @type {Record<string, any>} */ ({})),
    fetchAllPagedRows(() =>
      sb
        .from("accounting_pl_lines")
        .select("account_name, row_kind")
        .eq("client_id", ctx.clientId)
        .order("id", { ascending: true })
    )
      .then((r) => (r.error ? { data: [] } : r))
      .catch(() => ({ data: [] })),
    fetchAllPagedRows(() =>
      sb
        .from("pulse_outgoing_items")
        .select("name")
        .eq("client_id", ctx.clientId)
        .order("id", { ascending: true })
    )
      .then((r) => (r.error ? { data: [] } : r))
      .catch(() => ({ data: [] })),
  ]);
  const fy1StartYm = parseFyStartYm(tki?.fy_start_date);
  const knownPlAccountNames = buildKnownPlAccountNamesSet({
    plLines: plLinesRes?.data || [],
    outgoingItems: outItemsRes?.data || [],
    tenantKeyInfo: tki,
  });
  const depTreatment = normalizeDepreciationTreatmentConfig(/** @type {Record<string, any>} */ (connCfg)?.depreciation_treatment, {
    plCompSeedColsAtoE: /** @type {Record<string, any>} */ (connCfg)?.pl_comp_meta?.seedColsAtoE,
  });
  const fyList = buildDepreciationFyList(tki?.fy_start_date, { fyCount: tki?.fy_count || 3 });
  const treatments = await loadClientYeJournalTreatments(ctx, { supabase: sb, connectorConfig: connCfg });
  const validTreatments = treatments.filter((t) => {
    if (fy1StartYm && t.period_ym < fy1StartYm) return false;
    const reBucket = classifyJournalAccountBucket(t.account_name, tki, { knownPlAccountNames });
    return YE_JOURNAL_ACTIVE_BUCKETS.has(reBucket);
  });
  const pendingCount = validTreatments.filter((t) => t.treatment === "pending").length;

  let unreviewedCount = 0;
  try {
    const boundaryPeriods = computeClientBoundaryMonths(tki?.fy_start_date, { fyCount: tki?.fy_count || 3 });
    const targetYms = boundaryPeriods.map((p) => p.periodYm);
    if (targetYms.length > 0) {
      const { data: txRows } = await fetchAllPagedRows(() =>
        sb
          .from("pulse_outgoing_period_transactions")
          .select("period_ym, category, reference")
          .eq("client_id", ctx.clientId)
          .in("period_ym", targetYms)
          .order("id", { ascending: true })
      );
      const decidedPairs = new Set(validTreatments.map((t) => `${t.period_ym}|${t.normalized_account}`));
      const seenUnrev = new Set();
      for (const tx of txRows || []) {
        const ref = String(tx?.reference || "").trim().toLowerCase();
        if (!ref.startsWith("manual journal")) continue;
        const normAcc = normalizeYeAccountKey(tx?.category || "");
        if (!normAcc) continue;
        const bucket = classifyJournalAccountBucket(tx?.category, tki, { knownPlAccountNames });
        if (!YE_JOURNAL_ACTIVE_BUCKETS.has(bucket)) continue;
        const pair = `${tx.period_ym}|${normAcc}`;
        if (!decidedPairs.has(pair) && !seenUnrev.has(pair)) {
          seenUnrev.add(pair);
          unreviewedCount++;
        }
      }
    }
  } catch {
    // Non-fatal
  }

  return {
    pendingCount,
    unreviewedCount,
    depreciationTreatment: depTreatment,
    fyList,
  };
}
