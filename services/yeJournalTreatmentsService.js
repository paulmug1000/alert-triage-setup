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
import { getSupabaseAdmin } from "./supabaseClient.js";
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
import { invalidateClientNativeMasterCompCache, computeAndPersistNativeMasterComparisons } from "./nativeMasterComparisonService.js";
import { recalculateClientPureRelational } from "./calcEngine/pureRelationalCalcEngine.js";
import { scheduleOutboundSheetBridgeSync } from "./clientSheetBridgeService.js";
import {
  buildDepreciationFyList,
  formatFyRangeLabel,
  normalizeDepreciationTreatmentConfig,
  parseFyStartMonth1,
  patchPlCompSeedWithDepreciationConfig,
  resolveMonthlyDepreciationForYm,
  addMonthsToYm,
} from "../utils/depreciationTreatmentHelpers.js";
import {
  YE_JOURNAL_ACTIVE_BUCKETS,
  YE_JOURNAL_VALID_TREATMENTS,
  buildCanonicalYeJournalLineKey,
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

/**
 * Classifies a manual journal account name into its Pulse P&L bucket using
 * `tenant_key_info` mappings. Accounts handled outside P&L-synced Outgoings
 * (Revenue, Staff, Corp Tax, Contractors, Pass-through, Ignore) return `"other"`.
 */
export function classifyJournalAccountBucket(accountName, tenantKeyInfo = null) {
  const norm = normalizeYeAccountKey(accountName);
  if (!norm) return "other";

  const accMap =
    tenantKeyInfo?.accounting_category_mappings && typeof tenantKeyInfo.accounting_category_mappings === "object"
      ? tenantKeyInfo.accounting_category_mappings
      : {};

  const depSet = buildNormSet_(accMap.depreciation);
  if (depSet.has(norm) || norm.includes("depreciation")) return "depreciation";

  const otherSet = new Set([
    ...buildNormSet_(accMap.revenue),
    ...buildNormSet_(accMap.cosStaffCosts),
    ...buildNormSet_(accMap.nonCosStaffCosts),
    ...buildNormSet_(accMap.corporationTax),
    ...buildNormSet_(accMap.ignore),
    ...buildNormSet_(tenantKeyInfo?.contractor_categories),
    ...buildNormSet_(tenantKeyInfo?.passthrough_categories),
  ]);
  if (otherSet.has(norm)) return "other";

  if (buildNormSet_(accMap.otherCostOfSale).has(norm)) return "cos";
  if (buildNormSet_(accMap.nonOperatingIncome).has(norm)) return "non_op_income";
  if (buildNormSet_(accMap.nonOperatingExpenses).has(norm)) return "non_op_expense";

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
  const cfg = (await loadTenantConnectorConfig(ctx, { supabase: sb }).catch(() => ({}))) || {};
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

/**
 * Sync-time discovery & auto-hold for Month 12 (`fy_end`) and Month 1 (`fy_start_reverse`)
 * manual journals.
 *
 * Rules:
 *   - Explicit existing treatment rows are preserved (amount/narration refreshed if changed).
 *   - Brand-new boundary manual journal lines NOT previously present in
 *     `existingOutgoingPeriodTxns` (and in an active P&L-synced bucket) are
 *     auto-held as `treatment = "pending"` and backed out of Pulse Outgoings.
 *   - Pre-existing legacy boundary manual journals already in
 *     `existingOutgoingPeriodTxns` before any decision record exists are NOT
 *     auto-mutated during background crons (they remain surfaced as `"unreviewed"` in PMA).
 */
export async function reconcileBoundaryJournalsDuringOutgoingsSync({
  ctx,
  expenseRows = [],
  existingOutgoingPeriodTxns = [],
  existingTreatments = [],
  tenantKeyInfo = null,
  isQbBreakdown = false,
  dryRun = false,
} = {}) {
  const fyStartMonth1 = parseFyStartMonth1(tenantKeyInfo?.fy_start_date);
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

  const effectiveTreatments = [];
  const seenKeys = new Set();
  const toPersist = [];
  const occCounter = new Map();

  for (const row of Array.isArray(expenseRows) ? expenseRows : []) {
    if (!Array.isArray(row)) continue;
    const jMeta = row._journalMeta && typeof row._journalMeta === "object" ? row._journalMeta : null;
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

    const rawFx = parseFloat(row[11]);
    const fxRate = isQbBreakdown && Number.isFinite(rawFx) && rawFx > 0 ? rawFx : 1;
    const signedNet = round2_((parseFloat(row[2]) || 0) * fxRate);
    const vatAmt = round2_((parseFloat(row[3]) || 0) * fxRate);
    const plBucket = classifyJournalAccountBucket(cleanAccName, tenantKeyInfo);
    const txnDate = jMeta?.txnDate || `${periodYm}-${String(invDate.getDate()).padStart(2, "0")}`;
    const docNumber = String(jMeta?.docNumber || refStr.replace(/^Manual Journal\s*[-–]?\s*/i, "").trim() || journalId).slice(0, 120);
    const narration = String(jMeta?.narration || row[1] || "").trim().slice(0, 400);
    const lineDesc = String(jMeta?.lineDescription || row[1] || "").trim().slice(0, 400);
    const isAdjusting = Boolean(jMeta?.isAdjusting);

    const existing = existingByKey.get(mapKey);
    if (existing) {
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

    // Legacy check: if Outgoings already contains a manual journal line for (periodYm, normAcc),
    // leave it untouched during background sync (it still appears as "unreviewed" in PMA UI).
    const wasAlreadySynced = preExistingJournalPairs.has(`${periodYm}|${normAcc}`);
    if (wasAlreadySynced || !YE_JOURNAL_ACTIVE_BUCKETS.has(plBucket)) {
      continue;
    }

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

  // Keep any persisted treatments for periods not present in this expenseRows slice
  for (const [k, existing] of existingByKey.entries()) {
    if (!seenKeys.has(k)) {
      effectiveTreatments.push(existing);
    }
  }

  if (!dryRun && toPersist.length > 0 && ctx?.clientId) {
    await upsertClientYeJournalTreatments(ctx, toPersist).catch((err) => {
      console.warn(`[yeJournalTreatments] Failed persisting auto-held lines (${ctx?.clientName || ""}):`, err?.message || err);
    });
  }

  return {
    effectiveTreatments,
    newlyHeldCount: toPersist.filter((r) => r.treatment === "pending" && !existingByKey.has(`${r.period_ym}|${r.line_key}`)).length,
    persistedCount: toPersist.length,
  };
}

/**
 * Returns boundary months (`YYYY-MM`) covering Month 12 and Month 1 across
 * the client's FY calendar (plus FY0 Month 12), capped to current month + 1.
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
  // Include FY0 Month 12 (month immediately prior to FY1 start)
  const fy0EndYm = addMonthsToYm(fyList[0].fyStartYm, -1);
  if (fy0EndYm && fy0EndYm <= cutoffYm) candidates.add(fy0EndYm);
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

  const [tki, connCfg] = await Promise.all([
    loadTenantKeyInfo(ctx.clientId, { supabase: sb }).catch(() => null),
    loadTenantConnectorConfig(ctx, { supabase: sb }).catch(() => ({})),
  ]);

  const fyStartDateRaw = tki?.fy_start_date || "";
  const fyStartMonth1 = parseFyStartMonth1(fyStartDateRaw);
  const fyList = buildDepreciationFyList(fyStartDateRaw, { fyCount: tki?.fy_count || 3 });
  const depreciationTreatment = normalizeDepreciationTreatmentConfig(
    connCfg?.depreciation_treatment,
    { plCompSeedColsAtoE: connCfg?.pl_comp_meta?.seedColsAtoE }
  );
  const boundaryPeriods = computeClientBoundaryMonths(fyStartDateRaw, { fyCount: tki?.fy_count || 3 });
  const targetYms = boundaryPeriods.map((p) => p.periodYm);

  const existingTreatments = await loadClientYeJournalTreatments(ctx, { supabase: sb, connectorConfig: connCfg });
  const existingByYmKey = new Map();
  for (const t of existingTreatments) {
    existingByYmKey.set(`${t.period_ym}|${t.line_key}`, t);
  }

  // Also read stored period transactions for boundary months (fallback & legacy discovery)
  let storedBoundaryTxns = [];
  if (targetYms.length > 0) {
    try {
      const { data, error } = await sb
        .from("pulse_outgoing_period_transactions")
        .select("period_ym, txn_date, category, supplier_desc, reference, net_amount, vat_amount")
        .eq("client_id", ctx.clientId)
        .in("period_ym", targetYms)
        .limit(1000);
      if (!error && Array.isArray(data)) storedBoundaryTxns = data;
    } catch {
      // Non-fatal
    }
  }

  // Build journal groups keyed by `periodYm|journalId`
  const journalsMap = new Map();
  const warnings = [];
  let scannedLive = false;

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
        for (const jnl of liveRes.journals) {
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
            const plBucket = ln.isPlAccount === false
              ? "other"
              : classifyJournalAccountBucket(ln.accountName, tki);
            addJournalLine_(jnl, {
              lineKey,
              accountName: ln.accountName,
              normalizedAccount: normAcc,
              lineDescription: ln.lineDescription || jnl.narration || "",
              plBucket,
              signedNetAmount: round2_(ln.signedNetAmount),
              vatAmount: round2_(ln.vatAmount),
              postingType: ln.postingType || "",
              treatment: saved ? saved.treatment : (YE_JOURNAL_ACTIVE_BUCKETS.has(plBucket) ? "apply" : "apply"),
              uiStatus: saved
                ? saved.treatment
                : (YE_JOURNAL_ACTIVE_BUCKETS.has(plBucket) ? "unreviewed" : "non_operating_info"),
              noteText: saved?.note_text || "",
              decidedBy: saved?.decided_by || "",
              decidedAt: saved?.decided_at || null,
              hasDecisionRecord: Boolean(saved),
              isActionable: YE_JOURNAL_ACTIVE_BUCKETS.has(plBucket),
              fyStartYm: bInfo.fyStartYm,
            });
          }
        }
      }
    } catch (err) {
      warnings.push(`Could not refresh live journals: ${err?.message || err}`);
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
        plBucket: saved.pl_bucket,
        signedNetAmount: round2_(saved.signed_net_amount),
        vatAmount: round2_(saved.vat_amount),
        treatment: saved.treatment,
        uiStatus: saved.treatment,
        noteText: saved.note_text || "",
        decidedBy: saved.decided_by || "",
        decidedAt: saved.decided_at || null,
        hasDecisionRecord: true,
        isActionable: YE_JOURNAL_ACTIVE_BUCKETS.has(saved.pl_bucket),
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
      const plBucket = classifyJournalAccountBucket(tx.category, tki);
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
          uiStatus: YE_JOURNAL_ACTIVE_BUCKETS.has(plBucket) ? "unreviewed" : "non_operating_info",
          noteText: "",
          decidedBy: "",
          decidedAt: null,
          hasDecisionRecord: false,
          isActionable: YE_JOURNAL_ACTIVE_BUCKETS.has(plBucket),
          fyStartYm: bInfo.fyStartYm,
        }
      );
    }
  }

  const journals = Array.from(journalsMap.values()).sort((a, b) => {
    const ymCmp = b.periodYm.localeCompare(a.periodYm);
    if (ymCmp !== 0) return ymCmp;
    return String(a.docNumber || "").localeCompare(String(b.docNumber || ""));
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
  { skipFinalRecalc = false, userEmail = "", supabase = null } = {}
) {
  const sb = supabase || getSupabaseAdmin();
  if (!sb || !ctx?.clientId) {
    throw new Error("Valid client context is required.");
  }

  const [tki, connCfg] = await Promise.all([
    loadTenantKeyInfo(ctx.clientId, { supabase: sb, bypassCache: true }),
    loadTenantConnectorConfig(ctx, { supabase: sb }).catch(() => ({})),
  ]);
  const prevSeed = Array.isArray(connCfg?.pl_comp_meta?.seedColsAtoE)
    ? connCfg.pl_comp_meta.seedColsAtoE
    : [];
  const prevDepConfig = normalizeDepreciationTreatmentConfig(connCfg?.depreciation_treatment, {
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

  // Update the Depreciation row in `pulse_outgoing_items` across all 36 FY months
  const fyStartMonth1 = parseFyStartMonth1(tki?.fy_start_date);
  const cal = computeFyCalendar(tki?.fy_start_date, { fyCount: Math.max(3, Number(tki?.fy_count) || 3) });
  const months36 = Array.isArray(cal?.months) ? cal.months.slice(0, 36) : [];

  let updatedOutgoingRow = false;
  if (months36.length > 0) {
    const { data: expItems } = await sb
      .from("pulse_outgoing_items")
      .select("id, name, section, sheet_row_num, monthly_amounts, monthly_ym_amounts, raw_scalars")
      .eq("client_id", ctx.clientId)
      .eq("section", "expense")
      .limit(250);

    let depRow = (expItems || []).find((r) => /depreciation/i.test(String(r?.name || "")))
      || (expItems || []).find((r) => Number(r?.sheet_row_num) === 224)
      || null;

    const anyFixedPositive =
      (nextDepConfig.defaultMode === "fixed_per_month" && nextDepConfig.defaultMonthlyAmount > 0) ||
      Object.values(nextDepConfig.byFyStartYm || {}).some(
        (ov) => ov?.mode === "fixed_per_month" && ov?.monthlyAmount > 0
      );

    if (!depRow && anyFixedPositive) {
      const initYm = Object.create(null);
      const initCol = Object.create(null);
      for (const m of months36) {
        const eff = resolveMonthlyDepreciationForYm(nextDepConfig, m.ym, fyStartMonth1);
        const colIdx = MONTHLY_36_BAND_COLS[m.index];
        if (eff.mode === "fixed_per_month") {
          initYm[m.ym] = eff.monthlyAmount;
          if (colIdx !== undefined) initCol[String(colIdx)] = eff.monthlyAmount;
        }
      }
      const { error: insErr } = await sb.from("pulse_outgoing_items").insert({
        client_id: ctx.clientId,
        client_name: ctx.clientName || tki?.client_name || "",
        section: "expense",
        sheet_row_num: 224,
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
      for (const m of months36) {
        const prevEff = resolveMonthlyDepreciationForYm(prevDepConfig, m.ym, fyStartMonth1);
        const nextEff = resolveMonthlyDepreciationForYm(nextDepConfig, m.ym, fyStartMonth1);
        const colIdx = MONTHLY_36_BAND_COLS[m.index];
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

  if (!skipFinalRecalc) {
    const { syncExpenseTransactionBreakdownDirect } = await import("./nativeOutgoingsSyncService.js");
    await syncExpenseTransactionBreakdownDirect(ctx, { skipBankAutoRecon: true }).catch((e) => {
      console.warn(`[yeJournalTreatments] Post-depreciation breakdown sync warning (${ctx.clientName}):`, e?.message || e);
    });
    await recalculateClientPureRelational({
      clientId: ctx.clientId,
      clientName: ctx.clientName || "",
      persist: true,
    }).catch((e) => {
      console.warn(`[yeJournalTreatments] Post-depreciation recalc warning (${ctx.clientName}):`, e?.message || e);
    });
    await computeAndPersistNativeMasterComparisons(ctx, { domains: ["dir", "pl"] }).catch(() => {});
    await invalidateClientActivityCache(ctx.clientName).catch(() => {});
    if (String(ctx?.sheetBridgeMode || "").trim().toLowerCase() !== "off") {
      scheduleOutboundSheetBridgeSync(ctx.clientName, ["Outgoings"]);
    }
  }

  return {
    success: true,
    depreciationTreatment: nextDepConfig,
    updatedOutgoingRow,
  };
}

/**
 * Applies user-selected per-line treatments for Month 12 / Month 1 manual journals
 * (and optional inline depreciation FY update), resyncs Outgoings, recomputes
 * financials, and resolves any cleared `ye_journal_review` alerts.
 */
export async function applyYeJournalDecisionsAndResyncClient(
  ctx,
  { decisions = [], depreciationTreatment = null, userEmail = "", supabase = null } = {}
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
  await syncExpenseTransactionBreakdownDirect(ctx, { skipBankAutoRecon: true });

  await recalculateClientPureRelational({
    clientId: ctx.clientId,
    clientName: ctx.clientName || "",
    persist: true,
  }).catch((e) => {
    console.warn(`[yeJournalTreatments] Post-decision recalc warning (${ctx.clientName}):`, e?.message || e);
  });

  await computeAndPersistNativeMasterComparisons(ctx, { domains: ["dir", "pl"] }).catch(() => {});
  await invalidateClientActivityCache(ctx.clientName).catch(() => {});
  if (String(ctx?.sheetBridgeMode || "").trim().toLowerCase() !== "off") {
    scheduleOutboundSheetBridgeSync(ctx.clientName, ["Outgoings"]);
  }

  // Mark any cleared `ye_journal_review` alert as ACTIONED in alert_memory
  if (touchedYms.size > 0) {
    try {
      const latest = await loadClientYeJournalTreatments(ctx, { supabase: sb });
      for (const pYm of touchedYms) {
        const stillPending = latest.some((r) => r.period_ym === pYm && r.treatment === "pending");
        if (stillPending) continue;
        const alertKey = `ye_journal_review|${ctx.clientName}|${pYm}`;
        const hash = createHash("sha256").update(alertKey).digest("hex").substring(0, 16);
        await sb
          .from("alert_memory")
          .update({
            status: "ACTIONED",
            ignore_reason: `Reviewed year-end journal lines for ${pYm} (${userEmail || "PMA"})`,
            last_rechecked: nowIso,
          })
          .eq("fingerprint_hash", hash)
          .eq("client_name", ctx.clientName);
      }
    } catch {
      // Non-fatal alert cleanup
    }
  }

  return {
    success: true,
    savedCount,
    depreciationTreatment: depRes?.depreciationTreatment || null,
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
  const [tki, connCfg] = await Promise.all([
    loadTenantKeyInfo(ctx.clientId, { supabase: sb }).catch(() => null),
    loadTenantConnectorConfig(ctx, { supabase: sb }).catch(() => ({})),
  ]);
  const depTreatment = normalizeDepreciationTreatmentConfig(connCfg?.depreciation_treatment, {
    plCompSeedColsAtoE: connCfg?.pl_comp_meta?.seedColsAtoE,
  });
  const fyList = buildDepreciationFyList(tki?.fy_start_date, { fyCount: tki?.fy_count || 3 });
  const treatments = await loadClientYeJournalTreatments(ctx, { supabase: sb, connectorConfig: connCfg });
  const pendingCount = treatments.filter((t) => t.treatment === "pending").length;

  let unreviewedCount = 0;
  try {
    const boundaryPeriods = computeClientBoundaryMonths(tki?.fy_start_date, { fyCount: tki?.fy_count || 3 });
    const targetYms = boundaryPeriods.map((p) => p.periodYm);
    if (targetYms.length > 0) {
      const { data: txRows } = await sb
        .from("pulse_outgoing_period_transactions")
        .select("period_ym, category, reference")
        .eq("client_id", ctx.clientId)
        .in("period_ym", targetYms)
        .limit(500);
      const decidedPairs = new Set(treatments.map((t) => `${t.period_ym}|${t.normalized_account}`));
      const seenUnrev = new Set();
      for (const tx of txRows || []) {
        const ref = String(tx?.reference || "").trim().toLowerCase();
        if (!ref.startsWith("manual journal")) continue;
        const normAcc = normalizeYeAccountKey(tx?.category || "");
        if (!normAcc) continue;
        const bucket = classifyJournalAccountBucket(tx?.category, tki);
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
