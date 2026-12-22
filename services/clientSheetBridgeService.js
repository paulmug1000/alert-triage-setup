/**
 * ============================================================================
 * PULSE CLIENT SHEET BIDIRECTIONAL BRIDGE SERVICE (Phase 1)
 * ============================================================================
 * Enables Supabase-primary execution (`client_mode = 'supabase'`) while keeping
 * an editable Google Client Sheet bidirectionally synchronized with:
 * - Zero synchronous Google Sheets latency on PMA / Triage / Sync saves
 * - 3-way cell & note merge against a per-revision baseline (human Sheet wins conflicts)
 * - Strict formula-cell & formula-column protection on outbound writes
 * - Echo-free Google Drive `version` tracking (no GAS trigger changes needed)
 * - Full `dry_run` preview mode & instant rollback to `sheet` mode
 * ============================================================================
 */

import { waitUntil } from "@vercel/functions";
import { getSupabaseAdmin, isSupabaseConfigured, fetchAllPagedRows } from "./supabaseClient.js";
import { getGlobalExecutionControls } from "./globalExecutionControlsService.js";
import {
  withRetry,
  getSheetGid,
  sanitizeFormulaInput,
  getPrimaryRawGoogleClients,
} from "./sheetsClient.js";
import {
  resolveSupabaseSheetContext,
  invalidateMasterEngineCache,
  invalidateSheetContextCache,
  recomputeClientFormulasForBridge,
  flushPendingClientRecomputes,
  isVirtualSupabaseSheetId,
  colIdx0ToLetter,
  getTabWriteRevision_,
  getLastClientEditTimestamp,
  markClientRecentDirectEdit,
} from "./masterEngineService.js";
import { isCashCellEditable } from "./cashEditService.js";
import { redisClient, ensureRedisConnected } from "./redisClient.js";
import { invalidatePmaClientCache } from "./cacheService.js";
import {
  preloadClientRelationalJobsBundle,
  verifyRelationalJobsParity,
  isJobTabRowOccupied,
  parseNotesByRowCol_,
} from "./relationalJobsService.js";
import { verifyRelationalInputsParity } from "./relationalInputsService.js";
import { isActiveClientRow, isJobCostingStyle, mapWithConcurrency, toSheetDateFormat } from "../utils/helpers.js";
import { BRIDGE_RELATIONAL_SYNC_TABLES } from "./relationalDomainTables.js";
import {
  formulaRefsExternalOrCustomTab_,
  isOverridableJobCostingDefaultFormula_,
  NON_JOB_FORMULA_OVERRIDE_TABS,
} from "./formulaOverrideHelper.js";
import { isCanonicalCashBlueprintFormula } from "./calcEngine/statementsCalc.js";
import { colIdxForMonth36 } from "./calcEngine/outgoingsCalc.js";
import { computePipelineBridge3SlotAdjustedGrids } from "./calcEngine/pureRelationalCalcEngine.js";
import {
  isEmployeeCommissionExpenseLabel,
  isEmployeeCommissionOutgoingRow,
} from "../utils/outgoingFyVisibilityHelpers.js";
import { isBudgetSalaryTemplateFormula } from "../utils/budgetCalcHelper.js";
import {
  analyzeRetainerInvoiceMixedLines_,
  buildAccountingInvoiceLineItemsIndex_,
  lookupAccountingInvoiceLineItems_,
} from "./proactiveEntityChecks.js";
import { parseSheetDate, isPlaceholderInvoice, computeInclusiveRetainerMonths, isNoEndDateSentinel } from "../utils/helpers.js";
import { markMasterComparisonsFresh } from "./masterSyncEngine.js";
import {
  projectRelationalTabsForBridge,
  projectRelationalTabForBridge,
  compareBridgeProjectedEditableCells,
} from "./sheetBridge/sheetBridgeProjector.js";
import { commitInboundBridgeMergesDirect } from "./sheetBridge/sheetBridgeInboundCommitter.js";
import {
  buildOutboundSlotFormattingRequests,
  buildJobRowGroupSyncRequests,
  buildCanonicalInsertedRowFormulaRequests_,
  extractCanonicalJobTabFormulaTemplates_,
} from "./sheetBridge/sheetBridgeFormattingSync.js";
import {
  parseOutgoingsHeaderMonthDate_,
  repairCrossMonthPlaceholderNote_,
} from "./nativeExpenseAutomatorService.js";
import { parseBtbConversationsCell, DEFAULT_BTB_CONVERSATIONS_CELL } from "../utils/btbTasksHelpers.js";

function resolveDeliveredTargetCoord_(ctx) {
  const rawCell = ctx?.metadata?.btb_conversations_cell || DEFAULT_BTB_CONVERSATIONS_CELL;
  const parsed = parseBtbConversationsCell(rawCell);
  if (!parsed.ok) return { row0: 80, col0: 3 };
  if (parsed.tabName !== "Delivered") return null;
  return { row0: parsed.row0, col0: parsed.col0 };
}

export { BRIDGE_RELATIONAL_SYNC_TABLES };

export const VALID_BRIDGE_CODEC_MODES = new Set(["legacy_virtual", "shadow", "direct_sql"]);

export function resolveBridgeCodecMode_(_ctx) {
  return "direct_sql";
}

const BRIDGE_INV_SLOTS = [
  { slotIndex: 0, amountCol: 41, refCol: 42, sendCol: 43, daysCol: 44, statusCol: 45, rechCol: 46 },
  { slotIndex: 1, amountCol: 48, refCol: 49, sendCol: 50, daysCol: 51, statusCol: 52, rechCol: 53 },
  { slotIndex: 2, amountCol: 55, refCol: 56, sendCol: 57, daysCol: 58, statusCol: 59, rechCol: 60 },
];

function parseBridgeMoney_(v) {
  if (typeof v === "number") return Number.isFinite(v) ? v : 0;
  const s = String(v ?? "").replace(/[£$€,\s]/g, "").trim();
  if (!s) return 0;
  const n = parseFloat(s);
  return Number.isFinite(n) ? n : 0;
}

function getBridgeSlotForCol_(col0) {
  return BRIDGE_INV_SLOTS.find((s) => col0 >= s.amountCol && col0 <= s.rechCol + 1) || null;
}

/**
 * Pure helper inspecting inbound Google Sheet edits on the `Confirmed` tab
 * for fixed-schedule retainer child rows (`rowOffset >= 1`).
 */
export function inspectInboundRetainerInvoiceEdits_({
  confirmedMergeResult = null,
  confirmedJobs = [],
  invoicesByJobId = new Map(),
  retainerSeriesById = new Map(),
  accountingInvoices = [],
  bridgeLayoutByRow = new Map(),
  openMissingInvRefs = new Set(),
} = {}) {
  const changes = confirmedMergeResult?.merge?.inboundCellChanges;
  if (!Array.isArray(changes) || changes.length === 0) return [];

  const lineItemsIndex = buildAccountingInvoiceLineItemsIndex_({ accountingInvoices });
  const invsByRow = new Map();
  const jobByRow = new Map();

  for (const job of confirmedJobs || []) {
    const jt = String(job?.job_type || "").toLowerCase();
    const isFixedRet = jt.includes("retainer") && !/\bvariable\b/i.test(jt);
    if (!isFixedRet) continue;
    const baseRow = Number(job.sheet_row_num || 0);
    const childCount = Math.max(0, Number(job.sheet_child_row_count || 0));
    const jobInvs = invoicesByJobId instanceof Map ? (invoicesByJobId.get(job.id) || []) : [];
    for (const inv of jobInvs) {
      const off = Number(inv.row_offset || 0);
      if (off < 1) continue;
      const r1 = baseRow >= 2 ? baseRow + off : 0;
      if (r1 >= 2) {
        if (!invsByRow.has(r1)) invsByRow.set(r1, []);
        invsByRow.get(r1).push(inv);
        jobByRow.set(r1, { job, rowOffset: off });
      }
    }
    if (baseRow >= 2 && childCount >= 1) {
      for (let off = 1; off <= childCount; off++) {
        const r1 = baseRow + off;
        if (!jobByRow.has(r1)) jobByRow.set(r1, { job, rowOffset: off });
      }
    }
  }

  for (const [r1, meta] of (bridgeLayoutByRow instanceof Map ? bridgeLayoutByRow.entries() : [])) {
    if (!jobByRow.has(r1) && meta?.job && Number(meta.rowOffset) >= 1) {
      jobByRow.set(r1, { job: meta.job, rowOffset: Number(meta.rowOffset) });
    }
  }

  const sheetValues = Array.isArray(confirmedMergeResult?.merge?.mergedValues)
    ? confirmedMergeResult.merge.mergedValues
    : (Array.isArray(confirmedMergeResult?.sheetTab?.values) ? confirmedMergeResult.sheetTab.values : []);

  const missingRefsLower = new Set(
    Array.from(openMissingInvRefs || []).map((r) => String(r || "").trim().toLowerCase()).filter(Boolean)
  );

  const findings = [];
  const seenKeys = new Set();

  const grouped = new Map();
  for (const chg of changes) {
    const slot = getBridgeSlotForCol_(Number(chg?.col0));
    if (!slot) continue;
    const r1 = Number(chg.row0) + 1;
    const owner = jobByRow.get(r1);
    if (!owner) continue;
    const gKey = `${r1}|${slot.slotIndex}`;
    if (!grouped.has(gKey)) grouped.set(gKey, { r1, row0: Number(chg.row0), slot, owner, changes: [] });
    grouped.get(gKey).changes.push(chg);
  }

  for (const g of grouped.values()) {
    const { r1, row0, slot, owner, changes: slotChanges } = g;
    const { job, rowOffset } = owner;
    const rowVals = Array.isArray(sheetValues[row0]) ? sheetValues[row0] : [];
    const existingInvs = invsByRow.get(r1) || [];
    const prevInv = existingInvs.find((i) => Number(i.slot_index) === slot.slotIndex) || null;

    const amtChg = slotChanges.find((c) => Number(c.col0) === slot.amountCol) || null;
    const refChg = slotChanges.find((c) => Number(c.col0) === slot.refCol) || null;
    const sendChg = slotChanges.find((c) => Number(c.col0) === slot.sendCol) || null;

    const newAmountRaw = amtChg ? amtChg.to : (rowVals[slot.amountCol] ?? prevInv?.amount ?? "");
    const newRechRaw = rowVals[slot.rechCol] ?? prevInv?.of_which_recharged ?? 0;
    const newAmount = Math.round((parseBridgeMoney_(newAmountRaw) - parseBridgeMoney_(newRechRaw)) * 100) / 100;
    const newRef = String((refChg ? refChg.to : (rowVals[slot.refCol] ?? prevInv?.invoice_ref ?? "")) || "").trim();
    const oldRef = String((refChg ? refChg.from : (prevInv?.invoice_ref ?? "")) || "").trim();
    const feeBudget = Math.round(parseBridgeMoney_(job.revenue) * 100) / 100;
    const series = job.retainer_series_id && retainerSeriesById instanceof Map
      ? retainerSeriesById.get(job.retainer_series_id)
      : null;
    const seriesInterval = Math.max(1, Number(series?.billing_interval_months || 1));

    const startDate = job.start_date ? parseSheetDate(job.start_date) : null;
    const endDate = job.end_date && !isNoEndDateSentinel(job.end_date) && !job.no_end_date ? parseSheetDate(job.end_date) : null;
    const contractMonths =
      startDate && endDate && endDate.getFullYear() < 2035
        ? Math.max(1, computeInclusiveRetainerMonths(startDate, endDate))
        : null;

    const rawLineItems = lookupAccountingInvoiceLineItems_(
      { invoiceRef: newRef, accountingInvoiceId: prevInv?.accounting_invoice_id || null },
      job.customer_name,
      lineItemsIndex
    );
    const mixedAnalysis = rawLineItems && feeBudget > 0 ? analyzeRetainerInvoiceMixedLines_(rawLineItems, feeBudget) : null;

    let editKind = "";
    let oldVal = "";
    let newVal = "";
    let message = "";

    const isNewRealRef = Boolean(newRef && !isPlaceholderInvoice(newRef, rowVals[slot.statusCol] || prevInv?.status || ""));
    const causesOverflow =
      contractMonths !== null &&
      feeBudget > 0 &&
      Math.max(1, Math.round(newAmount / feeBudget)) > 1 &&
      Math.max(1, Math.round(newAmount / feeBudget)) + Math.max(0, Number(job.sheet_child_row_count || 1) - 1) > contractMonths;

    if (
      (amtChg || refChg) &&
      feeBudget > 0 &&
      newAmount > feeBudget + 1.0 &&
      (mixedAnalysis?.isMixedRetainerInvoice || seriesInterval <= 1 || causesOverflow)
    ) {
      editKind = "mixed_or_overbilled_invoice";
      oldVal = String(amtChg?.from ?? prevInv?.amount ?? "");
      newVal = String(newAmountRaw ?? "");
      const pCode = job.project_code ? ` [${job.project_code}]` : "";
      message = mixedAnalysis?.isMixedRetainerInvoice
        ? `${job.customer_name} | ${job.job_name}${pCode}: invoice ${newRef || "(blank)"} (£${newAmount.toFixed(2)}) was edited directly in the Google Sheet on a retainer billing row and contains mixed lines (£${mixedAnalysis.retainerTotal.toFixed(2)} retainer + £${mixedAnalysis.extraTotal.toFixed(2)} extra).`
        : `${job.customer_name} | ${job.job_name}${pCode}: invoice ${newRef || "(blank)"} (£${newAmount.toFixed(2)}) was edited directly in the Google Sheet on a retainer billing row, exceeding the expected monthly fee (£${feeBudget.toFixed(2)}).`;
    } else if (refChg && isNewRealRef && missingRefsLower.has(newRef.toLowerCase()) && feeBudget > 0 && newAmount > feeBudget + 1.0) {
      editKind = "unmatched_invoice_attached";
      oldVal = oldRef;
      newVal = newRef;
      const pCode = job.project_code ? ` [${job.project_code}]` : "";
      message = `${job.customer_name} | ${job.job_name}${pCode}: unmatched invoice ${newRef} (£${newAmount.toFixed(2)}) was entered directly in the Google Sheet on a retainer billing row above the monthly fee (£${feeBudget.toFixed(2)}).`;
    } else if (refChg && oldRef && newRef && oldRef.toLowerCase() !== newRef.toLowerCase() && isNewRealRef) {
      editKind = "invoice_overwritten_or_shifted";
      oldVal = oldRef;
      newVal = newRef;
      const pCode = job.project_code ? ` [${job.project_code}]` : "";
      message = `${job.customer_name} | ${job.job_name}${pCode}: retainer billing row invoice reference was changed directly in the Google Sheet from ${oldRef} to ${newRef}.`;
    } else if (sendChg) {
      const oldDt = parseSheetDate(sendChg.from);
      const newDt = parseSheetDate(sendChg.to);
      if (oldDt && newDt && Math.abs(Math.round((newDt.getTime() - oldDt.getTime()) / 86400000)) >= 25) {
        const diffDays = Math.round((newDt.getTime() - oldDt.getTime()) / 86400000);
        editKind = "invoice_overwritten_or_shifted";
        oldVal = String(sendChg.from || "");
        newVal = String(sendChg.to || "");
        const pCode = job.project_code ? ` [${job.project_code}]` : "";
        message = `${job.customer_name} | ${job.job_name}${pCode}: invoice ${newRef || "(blank)"} send date was shifted by ${diffDays} days directly in the Google Sheet (${oldVal} to ${newVal}).`;
      }
    }

    if (!editKind) continue;
    const dedupeKey = `${job.id}|${newRef.toLowerCase()}|${rowOffset}`;
    if (seenKeys.has(dedupeKey)) continue;
    seenKeys.add(dedupeKey);

    findings.push({
      jobId: job.id,
      customerName: job.customer_name || "",
      jobName: job.job_name || "",
      projectCode: job.project_code || "",
      rowOffset,
      sheetRow: r1,
      invRef: newRef,
      oldVal,
      newVal,
      editKind,
      feeBudget,
      newAmount,
      mixedRetainerSplit: mixedAnalysis?.isMixedRetainerInvoice ? mixedAnalysis : null,
      message,
    });
  }

  return findings;
}

async function recordAndAlertInboundRetainerInvoiceEdits_(supabase, ctx, mergeResults = []) {
  if (!supabase || !ctx?.clientId) return 0;
  const confMr = (mergeResults || []).find((mr) => mr?.tabName === "Confirmed");
  const changes = confMr?.merge?.inboundCellChanges;
  if (!Array.isArray(changes) || changes.length === 0) return 0;

  const hasInvSlotChange = changes.some((c) => Boolean(getBridgeSlotForCol_(Number(c?.col0))));
  if (!hasInvSlotChange) return 0;

  const [jobsRes, invsRes, serRes, layoutRes, acctRes] = await Promise.all([
    fetchAllPagedRows(() =>
      supabase
        .from("pulse_jobs")
        .select("id, sheet_row_num, sheet_child_row_count, customer_name, job_name, project_code, revenue, job_type, start_date, end_date, retainer_series_id")
        .eq("client_id", ctx.clientId)
        .eq("tab_type", "confirmed")
        .order("id", { ascending: true })
    ),
    fetchAllPagedRows(() =>
      supabase
        .from("pulse_job_invoices")
        .select("id, job_id, accounting_invoice_id, row_offset, slot_index, amount, invoice_ref, send_date, days_to_pay, status, of_which_recharged")
        .eq("client_id", ctx.clientId)
        .order("id", { ascending: true })
    ),
    supabase
      .from("pulse_retainer_series")
      .select("id, billing_interval_months")
      .eq("client_id", ctx.clientId),
    fetchAllPagedRows(() =>
      supabase
        .from("pulse_sheet_bridge_layout_map")
        .select("entity_type, entity_id, sheet_row_num, row_offset")
        .eq("client_id", ctx.clientId)
        .eq("tab_name", "Confirmed")
        .eq("entity_type", "job")
        .order("id", { ascending: true })
    ),
    fetchAllPagedRows(() =>
      supabase
        .from("accounting_invoices")
        .select("id, contact_name, invoice_number, line_items")
        .eq("client_id", ctx.clientId)
        .eq("record_kind", "invoice")
        .order("id", { ascending: true })
    ),
  ]);

  const confirmedJobs = jobsRes?.data || [];
  const jobById = new Map(confirmedJobs.map((j) => [j.id, j]));
  const invoicesByJobId = new Map();
  for (const inv of invsRes?.data || []) {
    if (!invoicesByJobId.has(inv.job_id)) invoicesByJobId.set(inv.job_id, []);
    invoicesByJobId.get(inv.job_id).push(inv);
  }
  const retainerSeriesById = new Map((serRes?.data || []).map((s) => [s.id, s]));
  const bridgeLayoutByRow = new Map();
  for (const lm of layoutRes?.data || []) {
    const j = jobById.get(lm.entity_id);
    if (j && Number(lm.sheet_row_num) >= 2) {
      bridgeLayoutByRow.set(Number(lm.sheet_row_num), { job: j, rowOffset: Number(lm.row_offset || 0) });
    }
  }

  const findings = inspectInboundRetainerInvoiceEdits_({
    confirmedMergeResult: confMr,
    confirmedJobs,
    invoicesByJobId,
    retainerSeriesById,
    accountingInvoices: acctRes?.data || [],
    bridgeLayoutByRow,
  });
  if (findings.length === 0) return 0;

  const nowIso = new Date().toISOString();
  const safeSan = (s) => String(s || "").replace(/[|\r\n]+/g, " ").trim();
  const logEntries = findings.map((f) => ({
    loggedAt: nowIso,
    timestampDisplay: nowIso.slice(0, 16).replace("T", " "),
    category: "Sheet Bridge",
    summary: "Direct sheet edit on retainer invoice",
    details: `[Sheet Bridge Retainer Guard] job=${f.jobId}|inv=${safeSan(f.invRef)}|off=${f.rowOffset}|kind=${f.editKind}|client=${safeSan(f.customerName)}|name=${safeSan(f.jobName)}|code=${safeSan(f.projectCode)}|msg=${safeSan(f.message)}`,
  }));

  const { insertAutomationLogEntries } = await import("./nativeSyncOrchestratorService.js");
  await insertAutomationLogEntries(ctx, logEntries, { source: "sheet_bridge" }).catch(() => { });

  const { checkPulseAlertsSchemaStatus } = await import("./relationalAlertsService.js");
  const schema = await checkPulseAlertsSchemaStatus(supabase).catch(() => ({ alertsTableReady: false }));
  if (schema?.alertsTableReady) {
    const { deriveAlertSubjectAndCondition } = await import("./relationalAlertsIdentityService.js");
    const upsertRows = findings.map((f) => {
      const alertObj = {
        alertType: "sheet_bridge_retainer_edit",
        alertKey: `sheet_bridge_retainer_edit|${ctx.clientName}|${f.jobId}|${f.invRef}|off:${f.rowOffset}`,
        legacyAlertKey: `sheet_bridge_retainer_edit|${ctx.clientName}|${f.jobId}|${f.invRef}|off:${f.rowOffset}`,
        jobUuid: f.jobId,
        jobType: "Retainer",
        isRetainer: true,
        isFixedRetainerPeriod: true,
        confirmedRow: f.sheetRow,
        rowOffset: f.rowOffset,
        jobName: f.jobName,
        endClientName: f.customerName,
        projectCode: f.projectCode,
        invoiceRef: f.invRef,
        primaryInvoiceRef: f.invRef,
        revenue: f.feeBudget.toFixed(2),
        totalInvoiced: f.newAmount.toFixed(2),
        editKind: f.editKind,
        ...(f.mixedRetainerSplit ? { mixedRetainerSplit: f.mixedRetainerSplit } : {}),
        heading: "Direct sheet edit on retainer invoice",
        detail: f.message,
        metadata: {
          jobUuid: f.jobId,
          jobClient: f.customerName,
          endClientName: f.customerName,
          jobName: f.jobName,
          projectCode: f.projectCode,
          confirmedRow: f.sheetRow,
          rowOffset: f.rowOffset,
          invoiceRef: f.invRef,
          primaryInvoiceRef: f.invRef,
          revenue: f.feeBudget.toFixed(2),
          totalInvoiced: f.newAmount.toFixed(2),
          editKind: f.editKind,
          ...(f.mixedRetainerSplit ? { mixedRetainerSplit: f.mixedRetainerSplit } : {}),
          jobType: "Retainer",
          isRetainer: true,
          isFixedRetainerPeriod: true,
        },
      };
      const derived = deriveAlertSubjectAndCondition(alertObj, {
        clientId: ctx.clientId,
        clientName: ctx.clientName,
      });
      return {
        client_id: derived.clientId,
        client_name: derived.clientName,
        category: derived.category,
        alert_type: derived.alertType,
        subject_key: derived.subjectKey,
        condition_hash: derived.conditionHash,
        legacy_fingerprint_hash: derived.legacyFingerprintHash || "",
        legacy_alert_key: derived.legacyAlertKey || "",
        status: "active",
        alert_summary: f.message.slice(0, 1000),
        job_id: f.jobId || null,
        payload: { ...alertObj, detectedAt: nowIso },
        history: [{ at: nowIso, event: "created", status: "active", source: "sheet_bridge_retainer_guard" }],
        first_seen_at: nowIso,
        last_seen_at: nowIso,
        last_rechecked_at: nowIso,
      };
    });
    const { error: upErr } = await supabase
      .from("pulse_alerts")
      .upsert(upsertRows, { onConflict: "client_id,alert_type,subject_key" });
    if (upErr) {
      console.warn(`[clientSheetBridge] pulse_alerts upsert skipped for ${ctx.clientName}:`, upErr.message);
    }
  }
  return findings.length;
}

async function loadBridgeProjectedTabRecord_(
  ctx,
  tabName,
  _rawSheets,
  {
    includeNotes = true,
    valuesOnly = false,
    preloadedDirectBatch = null,
    fallbackDeliveredD81 = undefined,
    keyInfoBaselineGrid = null,
  } = {}
) {
  if (preloadedDirectBatch && preloadedDirectBatch[tabName]) {
    return preloadedDirectBatch[tabName];
  }
  return await projectRelationalTabForBridge(ctx, tabName, {
    includeNotes,
    valuesOnly,
    fallbackDeliveredD81,
    keyInfoBaselineGrid,
  });
}

export const BRIDGE_BIDIRECTIONAL_TABS = [
  "Confirmed",
  "Pipeline",
  "Outgoings",
  "Salaries",
  "NBtoFind",
  "Performance",
];
export const BRIDGE_OUTBOUND_ONLY_TABS = ["KeyInfo", "Delivered", "Budget", "Cash"];
export const BRIDGE_ALL_SYNCED_TABS = [...BRIDGE_BIDIRECTIONAL_TABS, ...BRIDGE_OUTBOUND_ONLY_TABS];
export const BRIDGE_NOTE_TABS = new Set([
  "Confirmed",
  "Pipeline",
  "Outgoings",
  "Cash",
  "Salaries",
  "NBtoFind",
  "Budget",
]);

/**
 * Returns the latest `updated_at` timestamp (epoch ms) across blueprints and
 * (when relational/native modes are active) all 20 relational tables backing
 * `BRIDGE_ALL_SYNCED_TABS`. Fails open (returns `NaN`) on unexpected DB error
 * so cron catch-up outbound syncs never falsely skip when DB state is uncertain.
 */
export async function getLatestBridgeSourceUpdatedAtMs_(supabase, ctx) {
  if (!supabase || !ctx?.clientId) return NaN;

  const queries = [];
  for (const tableName of BRIDGE_RELATIONAL_SYNC_TABLES) {
    queries.push(
      Promise.resolve(
        supabase
          .from(tableName)
          .select("updated_at")
          .eq("client_id", ctx.clientId)
          .order("updated_at", { ascending: false })
          .limit(1)
      )
    );
  }

  let results;
  try {
    results = await Promise.all(queries);
  } catch {
    return NaN;
  }

  let latestMs = NaN;
  for (const res of results) {
    if (res?.error) {
      if (isMissingRelationErr_(res.error)) continue;
      return NaN;
    }
    const tsRaw = res?.data?.[0]?.updated_at;
    if (!tsRaw) continue;
    const ms = Date.parse(tsRaw);
    if (Number.isFinite(ms) && (!Number.isFinite(latestMs) || ms > latestMs)) {
      latestMs = ms;
    }
  }
  return latestMs;
}

const BRIDGE_BIDIRECTIONAL_TAB_SET = new Set(BRIDGE_BIDIRECTIONAL_TABS);
const BRIDGE_OUTBOUND_ONLY_SET = new Set(BRIDGE_OUTBOUND_ONLY_TABS);
const CASH_FORMULA_CORE_EDITABLE_ROWS_ = new Set([4, 6, 8, 12, 14, 16, 19, 21, 45, 54, 61, 63]);
const BASELINE_TAB_NAME = "SheetBridgeBaseline";
const OUTBOUND_DEBOUNCE_MS = 1200;
const READ_CHECK_THROTTLE_MS = 15000;
const RECENT_LOG_LIMIT = 15;
const TEXT_ONLY_SLOT_COLS = new Set([
  0, 1, 2, 4, 7, 27, 30, 34, 35, 36,
  42, 45, 49, 52, 56, 59,
  75, 77, 80, 81, 82, 84, 87, 88, 89, 91, 94, 95,
]); // Confirmed/Pipeline text-only columns (excl. cost_month AV/BC/BJ & checkbox DD)
const OUTGOINGS_TEXT_ONLY_COLS = new Set([0, 1, 2, 3]);
const SALARIES_TEXT_ONLY_COLS = new Set([0, 1]);

function isOutgoingsDeliveryPctRow0_(row0) {
  return (
    Number.isInteger(row0) &&
    ((row0 >= 12 && row0 <= 109) ||
      row0 === 117 ||
      row0 === 118 ||
      (row0 >= 125 && row0 <= 223) ||
      (row0 >= 261 && row0 <= 270) ||
      (row0 >= 281 && row0 <= 290))
  );
}

export function isBridgeTextOnlyCell_(tabName, row0, col0) {
  if (tabName === "OutgNotes") return true;
  if (tabName === "Confirmed" || tabName === "Pipeline") {
    return row0 >= 1 && TEXT_ONLY_SLOT_COLS.has(col0);
  }
  if (tabName === "Outgoings") {
    if (row0 === 111 && col0 === 0) return false;
    return (row0 >= 1 && OUTGOINGS_TEXT_ONLY_COLS.has(col0)) || row0 === 299;
  }
  if (tabName === "Salaries") {
    return row0 >= 3 && SALARIES_TEXT_ONLY_COLS.has(col0);
  }
  if (tabName === "Budget") {
    return row0 >= 1 && (col0 === 0 || col0 === 20 || col0 === 35);
  }
  return false;
}
const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
export const AUTHORIZED_ROW_REORDER_TABS = new Set(["Budget", "Outgoings"]);
const AUTHORIZED_ROW_REORDER_DEFAULT_TTL_MS = 30 * 60 * 1000;
const AUTHORIZED_ROW_REORDER_MAX_TTL_MS = 2 * 60 * 60 * 1000;
const STRUCT_OPS_BASELINE_KEY = "__pending_structural_ops";
const EXECUTED_STRUCT_IDS_BASELINE_KEY = "__executed_struct_op_ids";
const EXECUTED_STRUCT_IDS_LIMIT = 200;
const _clientNameByBridgeKey = new Map();
let _baselinesTableCache = { checkedAt: 0, ready: null };
const _clearedLegacyBaselineClients = new Set();

function isMissingRelationErr_(err) {
  const msg = String(err?.message || err || "");
  const code = String(err?.code || "");
  return (
    code === "42P01" ||
    code === "PGRST205" ||
    /does not exist|schema cache|could not find the table/i.test(msg)
  );
}

export function resetSheetBridgeBaselinesTableCache() {
  _baselinesTableCache = { checkedAt: 0, ready: null };
}

async function withSupabaseBaselineRetry_(fn, label = "baseline query", { retries = 3, baseDelayMs = 400 } = {}) {
  let lastErr = null;
  const maxAttempts = Math.max(1, Number(retries) || 1);
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      const res = await fn();
      const err = res?.error;
      if (!err) return res;
      if (isMissingRelationErr_(err) || /column .* does not exist/i.test(String(err.message || ""))) {
        return res;
      }
      lastErr = err;
    } catch (caught) {
      lastErr = caught;
    }
    if (attempt < maxAttempts - 1 && baseDelayMs > 0) {
      await new Promise((r) => setTimeout(r, baseDelayMs * Math.pow(2, attempt)));
    }
  }
  const msg = lastErr?.message || String(lastErr || "Unknown database error");
  throw new Error(`${label} failed after ${maxAttempts} attempt(s): ${msg}`);
}

async function isSheetBridgeBaselinesTableReady_(supabase, retryOpts = {}) {
  if (!supabase) return false;
  const now = Date.now();
  const ttl = _baselinesTableCache.ready ? 300000 : 30000;
  if (_baselinesTableCache.ready !== null && now - _baselinesTableCache.checkedAt < ttl) {
    return _baselinesTableCache.ready;
  }
  const { error } = await withSupabaseBaselineRetry_(
    () => supabase.from("pulse_sheet_bridge_baselines").select("client_id").limit(1),
    "pulse_sheet_bridge_baselines readiness check",
    retryOpts
  );
  if (!error) {
    _baselinesTableCache = { checkedAt: now, ready: true };
    return true;
  }
  if (isMissingRelationErr_(error)) {
    _baselinesTableCache = { checkedAt: now, ready: false };
    return false;
  }
  throw new Error(`pulse_sheet_bridge_baselines readiness check failed: ${error.message}`);
}

export const CURRENT_NOTE_BOUNDS_VERSION = 6;

function isNewlyAddedNoteCoordForMigration_(tabName, r0, c0, fromVer = 1) {
  const v = Number(fromVer || 1);
  if (v < 2) {
    if (tabName === "Outgoings" && r0 >= 112) return true;
    if (tabName === "Salaries" && c0 <= 8) return true;
    if (tabName === "NBtoFind" && r0 >= 2 && c0 >= 6 && c0 <= 47) return true;
    if (tabName === "Budget" && r0 <= 249 && c0 <= 47) return true;
  }
  if (v < 3) {
    if (tabName === "Confirmed" && (c0 === 0 || r0 >= 1000)) return true;
    if (tabName === "Pipeline" && (c0 === 0 || r0 >= 600)) return true;
    if (tabName === "Salaries" && c0 >= 9 && c0 <= 60) return true;
    if (tabName === "NBtoFind" && (r0 < 2 || c0 < 6 || (c0 >= 48 && c0 <= 49))) return true;
    if (tabName === "Budget" && (r0 === 250 || (c0 >= 48 && c0 <= 49))) return true;
  }
  if (v < 4) {
    if (tabName === "Outgoings" && ((r0 >= 261 && r0 <= 270) || (r0 >= 281 && r0 <= 290))) return true;
  }
  if (v < 5) {
    if (tabName === "Salaries" && c0 >= 61 && c0 <= 263) return true;
  }
  if (v < 6) {
    if (tabName === "Outgoings" && r0 >= 12 && r0 <= 109 && c0 === 0) return true;
  }
  return false;
}

export function isCoordWithinFetchedNoteBounds_(tabName, r0, c0, fetchedNoteBounds = null) {
  const custom = fetchedNoteBounds && typeof fetchedNoteBounds === "object" ? fetchedNoteBounds[tabName] : null;
  if (custom) {
    const inRow = r0 >= Number(custom.startRow0 ?? 0) && r0 <= Number(custom.endRow0 ?? 100000);
    if (!inRow) return false;
    if (Array.isArray(custom.cols)) {
      return custom.cols.some(([sc, ec]) => c0 >= Number(sc) && c0 <= Number(ec));
    }
    return c0 >= Number(custom.startCol0 ?? 0) && c0 <= Number(custom.endCol0 ?? 1000);
  }
  if (tabName === "Outgoings") {
    return r0 >= 12 && r0 <= 290 && (c0 === 0 || (c0 >= 6 && c0 <= 47));
  }
  if (tabName === "Confirmed") {
    return r0 >= 1 && r0 <= 24999 && (c0 === 0 || (c0 >= 41 && c0 <= 95));
  }
  if (tabName === "Pipeline") {
    return r0 >= 1 && r0 <= 9999 && (c0 === 0 || (c0 >= 41 && c0 <= 95));
  }
  if (tabName === "Cash") {
    return r0 >= 0 && r0 <= 75 && c0 >= 1 && c0 <= 36;
  }
  if (tabName === "Salaries") {
    return r0 >= 3 && r0 <= 59 && c0 >= 0 && c0 <= 263;
  }
  if (tabName === "NBtoFind") {
    return r0 >= 0 && r0 <= 29 && c0 >= 0 && c0 <= 49;
  }
  if (tabName === "Budget") {
    return r0 >= 0 && r0 <= 250 && c0 >= 0 && c0 <= 76;
  }
  return true;
}

export async function loadExternallyLinkedCellsByTab_(supabase, clientId) {
  const empty = { Confirmed: new Set(), Pipeline: new Set() };
  if (!supabase || !clientId) return empty;
  try {
    const layoutRowByJobId = new Map();
    const PAGE_SIZE = 1000;
    const rawLinked = [];
    for (let from = 0; ; from += PAGE_SIZE) {
      const { data, error } = await supabase
        .from("pulse_jobs")
        .select("id, tab_type, sheet_row_num, extra_fields")
        .eq("client_id", clientId)
        .not("extra_fields->_externalLinks", "is", null)
        .order("id", { ascending: true })
        .range(from, from + PAGE_SIZE - 1);
      if (error || !Array.isArray(data)) {
        if (from === 0) return empty;
        break;
      }
      rawLinked.push(...data);
      if (data.length < PAGE_SIZE) break;
    }

    const nullRowJobIds = rawLinked
      .filter((r) => !(Number.isInteger(Number(r.sheet_row_num)) && Number(r.sheet_row_num) >= 2) && r.id)
      .map((r) => r.id);
    if (nullRowJobIds.length > 0) {
      for (let i = 0; i < nullRowJobIds.length; i += 200) {
        const { data: lmRows } = await supabase
          .from("pulse_sheet_bridge_layout_map")
          .select("entity_id, sheet_row_num")
          .eq("client_id", clientId)
          .eq("entity_type", "job")
          .in("entity_id", nullRowJobIds.slice(i, i + 200));
        for (const lm of lmRows || []) {
          if (lm?.entity_id && Number.isInteger(Number(lm.sheet_row_num)) && Number(lm.sheet_row_num) >= 2) {
            layoutRowByJobId.set(lm.entity_id, Number(lm.sheet_row_num));
          }
        }
      }
    }

    for (const row of rawLinked) {
      const links = row?.extra_fields?._externalLinks;
      if (!links || typeof links !== "object") continue;
      const rawRow = row.sheet_row_num ?? layoutRowByJobId.get(row.id) ?? null;
      const r1 = rawRow !== null && rawRow !== undefined && rawRow !== "" ? Number(rawRow) : NaN;
      if (!Number.isInteger(r1) || r1 < 2) continue;
      const tab = String(row.tab_type || "").toLowerCase() === "pipeline" ? "Pipeline" : "Confirmed";
      const r0 = r1 - 1;
      if (links.revenue?.spreadsheetId) empty[tab].add(`${r0}:32`);
      if (links.directCosts?.spreadsheetId) empty[tab].add(`${r0}:33`);
    }
    return empty;
  } catch {
    return empty;
  }
}

export async function loadFormulaOverridesByTab_(supabase, clientId) {
  const empty = { Confirmed: new Map(), Pipeline: new Map() };
  for (const t of NON_JOB_FORMULA_OVERRIDE_TABS) empty[t] = new Map();
  if (!supabase || !clientId) return empty;
  try {
    const layoutRowByJobId = new Map();
    const PAGE_SIZE = 1000;
    const rawOverridden = [];
    const clientMetaPromise = Promise.resolve(
      supabase
        .from("clients")
        .select("metadata")
        .eq("id", clientId)
        .maybeSingle()
    ).catch(() => ({ data: null, error: null }));

    for (let from = 0; ; from += PAGE_SIZE) {
      const { data, error } = await supabase
        .from("pulse_jobs")
        .select("id, tab_type, sheet_row_num, extra_fields")
        .eq("client_id", clientId)
        .not("extra_fields->_formulaOverrides", "is", null)
        .order("id", { ascending: true })
        .range(from, from + PAGE_SIZE - 1);
      if (error || !Array.isArray(data)) {
        if (from === 0) break;
        break;
      }
      rawOverridden.push(...data);
      if (data.length < PAGE_SIZE) break;
    }

    const clientMetaRes = await clientMetaPromise;
    const nonJobByTab = clientMetaRes?.data?.metadata?.bridge_formula_overrides;
    if (nonJobByTab && typeof nonJobByTab === "object" && !Array.isArray(nonJobByTab)) {
      for (const tabName of NON_JOB_FORMULA_OVERRIDE_TABS) {
        const tabMap = nonJobByTab[tabName];
        if (!tabMap || typeof tabMap !== "object" || Array.isArray(tabMap)) continue;
        for (const [k, entry] of Object.entries(tabMap)) {
          if (PROTOTYPE_KEYS.has(k)) continue;
          if (!parseNoteKey_(k)) continue;
          empty[tabName].set(k, {
            source: "client_metadata",
            tabName,
            key: k,
            formula: String(entry?.formula || "").trim(),
            localOnly: Boolean(entry?.localOnly),
          });
        }
      }
    }

    const nullRowJobIds = rawOverridden
      .filter((r) => !(Number.isInteger(Number(r.sheet_row_num)) && Number(r.sheet_row_num) >= 2) && r.id)
      .map((r) => r.id);
    if (nullRowJobIds.length > 0) {
      for (let i = 0; i < nullRowJobIds.length; i += 200) {
        const { data: lmRows } = await supabase
          .from("pulse_sheet_bridge_layout_map")
          .select("entity_id, sheet_row_num")
          .eq("client_id", clientId)
          .eq("entity_type", "job")
          .in("entity_id", nullRowJobIds.slice(i, i + 200));
        for (const lm of lmRows || []) {
          if (lm?.entity_id && Number.isInteger(Number(lm.sheet_row_num)) && Number(lm.sheet_row_num) >= 2) {
            layoutRowByJobId.set(lm.entity_id, Number(lm.sheet_row_num));
          }
        }
      }
    }

    for (const row of rawOverridden) {
      const overrides = row?.extra_fields?._formulaOverrides;
      if (!overrides || typeof overrides !== "object" || Array.isArray(overrides)) continue;
      const rawRow = row.sheet_row_num ?? layoutRowByJobId.get(row.id) ?? null;
      const r1 = rawRow !== null && rawRow !== undefined && rawRow !== "" ? Number(rawRow) : NaN;
      if (!Number.isInteger(r1) || r1 < 2) continue;
      const tab = String(row.tab_type || "").toLowerCase() === "pipeline" ? "Pipeline" : "Confirmed";
      const baseR0 = r1 - 1;
      for (const [k, entry] of Object.entries(overrides)) {
        if (PROTOTYPE_KEYS.has(k)) continue;
        const parsed = parseNoteKey_(k);
        if (!parsed) continue;
        const r0 = baseR0 + parsed.r0;
        const c0 = parsed.c0;
        empty[tab].set(`${r0}:${c0}`, {
          jobId: row.id,
          key: k,
          formula: String(entry?.formula || "").trim(),
        });
      }
    }
    return empty;
  } catch {
    return empty;
  }
}

async function clearConsumedFormulaOverrides_(supabase, clientId, consumedEntries = []) {
  if (!supabase || !clientId || !Array.isArray(consumedEntries) || consumedEntries.length === 0) return;
  const keysByJobId = new Map();
  const nonJobKeysByTab = new Map();
  for (const item of consumedEntries) {
    if (!item?.key || PROTOTYPE_KEYS.has(item.key)) continue;
    if (item.source === "client_metadata" && NON_JOB_FORMULA_OVERRIDE_TABS.has(item.tabName)) {
      if (!nonJobKeysByTab.has(item.tabName)) nonJobKeysByTab.set(item.tabName, new Set());
      nonJobKeysByTab.get(item.tabName).add(item.key);
      continue;
    }
    if (!item.jobId) continue;
    if (!keysByJobId.has(item.jobId)) keysByJobId.set(item.jobId, new Set());
    keysByJobId.get(item.jobId).add(item.key);
  }
  const jobIds = [...keysByJobId.keys()];

  try {
    if (nonJobKeysByTab.size > 0) {
      const { data: clRow, error: clErr } = await supabase
        .from("clients")
        .select("metadata")
        .eq("id", clientId)
        .maybeSingle();
      if (!clErr && clRow?.metadata && typeof clRow.metadata === "object" && !Array.isArray(clRow.metadata)) {
        const curByTab = clRow.metadata.bridge_formula_overrides;
        if (curByTab && typeof curByTab === "object" && !Array.isArray(curByTab)) {
          const nextByTab = { ...curByTab };
          let metaChanged = false;
          for (const [tabName, keysToDel] of nonJobKeysByTab.entries()) {
            const tabMap = nextByTab[tabName];
            if (!tabMap || typeof tabMap !== "object" || Array.isArray(tabMap)) continue;
            const nextTabMap = { ...tabMap };
            let tabChanged = false;
            for (const k of keysToDel) {
              if (Object.prototype.hasOwnProperty.call(nextTabMap, k)) {
                delete nextTabMap[k];
                tabChanged = true;
              }
            }
            if (tabChanged) {
              metaChanged = true;
              if (Object.keys(nextTabMap).length > 0) nextByTab[tabName] = nextTabMap;
              else delete nextByTab[tabName];
            }
          }
          if (metaChanged) {
            const nextMeta = { ...clRow.metadata };
            if (Object.keys(nextByTab).length > 0) nextMeta.bridge_formula_overrides = nextByTab;
            else delete nextMeta.bridge_formula_overrides;
            await supabase
              .from("clients")
              .update({ metadata: nextMeta })
              .eq("id", clientId);
          }
        }
      }
    }

    for (let i = 0; i < jobIds.length; i += 100) {
      const chunk = jobIds.slice(i, i + 100);
      const { data: rows, error } = await supabase
        .from("pulse_jobs")
        .select("id, extra_fields")
        .eq("client_id", clientId)
        .in("id", chunk)
        .limit(chunk.length);
      if (error || !Array.isArray(rows)) continue;

      for (const row of rows) {
        const keysToDel = keysByJobId.get(row.id);
        if (!keysToDel || !row.extra_fields || typeof row.extra_fields !== "object") continue;
        const curOverrides = row.extra_fields._formulaOverrides;
        if (!curOverrides || typeof curOverrides !== "object" || Array.isArray(curOverrides)) continue;
        const nextOverrides = { ...curOverrides };
        let changed = false;
        for (const k of keysToDel) {
          if (Object.prototype.hasOwnProperty.call(nextOverrides, k)) {
            delete nextOverrides[k];
            changed = true;
          }
        }
        if (!changed) continue;
        const nextExtra = { ...row.extra_fields };
        if (Object.keys(nextOverrides).length > 0) {
          nextExtra._formulaOverrides = nextOverrides;
        } else {
          delete nextExtra._formulaOverrides;
        }
        await supabase
          .from("pulse_jobs")
          .update({ extra_fields: nextExtra })
          .eq("id", row.id)
          .eq("client_id", clientId);
      }
    }
  } catch (err) {
    console.warn(`[clientSheetBridge] Failed clearing consumed formula overrides:`, err?.message || err);
  }
}

/**
 * Records a scoped, time-bounded one-time outbound row-reorder permit in
 * `clients.metadata.bridge_authorized_row_reorders[tabName]` so intentional
 * PMA row reorders (e.g. Budget Other Expenses drag-and-drop) can project
 * to Google Sheets without tripping `detectOutboundRowShiftHazard_`.
 */
export async function recordAuthorizedBridgeRowReorder(
  supabase,
  clientId,
  {
    tabName,
    minRow0,
    maxRow0,
    reason = "authorized_reorder",
    ttlMs = AUTHORIZED_ROW_REORDER_DEFAULT_TTL_MS,
  } = {}
) {
  if (
    !supabase ||
    !clientId ||
    !AUTHORIZED_ROW_REORDER_TABS.has(tabName) ||
    PROTOTYPE_KEYS.has(tabName) ||
    !Number.isInteger(minRow0) ||
    !Number.isInteger(maxRow0) ||
    minRow0 < 0 ||
    maxRow0 < minRow0
  ) {
    return { ok: false };
  }

  const { data: clRow, error: readErr } = await supabase
    .from("clients")
    .select("metadata")
    .eq("id", clientId)
    .maybeSingle();
  if (readErr) {
    throw new Error(`Failed loading client metadata for row-reorder permit: ${readErr.message}`);
  }

  const curMeta =
    clRow?.metadata && typeof clRow.metadata === "object" && !Array.isArray(clRow.metadata)
      ? clRow.metadata
      : {};
  const curReorders =
    curMeta.bridge_authorized_row_reorders &&
    typeof curMeta.bridge_authorized_row_reorders === "object" &&
    !Array.isArray(curMeta.bridge_authorized_row_reorders)
      ? curMeta.bridge_authorized_row_reorders
      : {};

  let nowMs = Date.now();
  const prev = !PROTOTYPE_KEYS.has(tabName) ? curReorders[tabName] : null;
  const prevAuthMs = prev?.authorizedAt ? Date.parse(prev.authorizedAt) : NaN;
  if (Number.isFinite(prevAuthMs) && nowMs <= prevAuthMs) {
    nowMs = prevAuthMs + 1;
  }

  const prevExpiresMs = prev?.expiresAt ? Date.parse(prev.expiresAt) : NaN;
  const hasNonExpiredPrev =
    prev &&
    typeof prev === "object" &&
    Number.isInteger(prev.minRow0) &&
    Number.isInteger(prev.maxRow0) &&
    prev.minRow0 >= 0 &&
    prev.maxRow0 >= prev.minRow0 &&
    Number.isFinite(prevExpiresMs) &&
    prevExpiresMs > nowMs;

  const numTtl = Number(ttlMs);
  const boundedTtlMs = Number.isFinite(numTtl) && numTtl > 0
    ? Math.min(numTtl, AUTHORIZED_ROW_REORDER_MAX_TTL_MS)
    : AUTHORIZED_ROW_REORDER_DEFAULT_TTL_MS;

  const permit = {
    tabName,
    minRow0: hasNonExpiredPrev ? Math.min(prev.minRow0, minRow0) : minRow0,
    maxRow0: hasNonExpiredPrev ? Math.max(prev.maxRow0, maxRow0) : maxRow0,
    authorizedAt: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + boundedTtlMs).toISOString(),
    reason: String(reason || "authorized_reorder").slice(0, 120),
  };

  const nextReorders = { ...curReorders, [tabName]: permit };
  const nextMeta = { ...curMeta, bridge_authorized_row_reorders: nextReorders };
  const { error: updErr } = await supabase
    .from("clients")
    .update({ metadata: nextMeta })
    .eq("id", clientId);
  if (updErr) {
    throw new Error(`Failed persisting row-reorder permit: ${updErr.message}`);
  }

  return { ok: true, permit };
}

export async function loadAuthorizedRowReordersByTab_(supabase, clientId, nowMs = Date.now()) {
  const activeByTab = {};
  const expiredTabs = [];
  if (!supabase || !clientId) return { activeByTab, expiredTabs };

  try {
    const { data: clRow, error } = await supabase
      .from("clients")
      .select("metadata")
      .eq("id", clientId)
      .maybeSingle();
    if (error || !clRow?.metadata || typeof clRow.metadata !== "object") {
      return { activeByTab, expiredTabs };
    }
    const rawMap = clRow.metadata.bridge_authorized_row_reorders;
    if (!rawMap || typeof rawMap !== "object" || Array.isArray(rawMap)) {
      return { activeByTab, expiredTabs };
    }
    for (const [tabName, entry] of Object.entries(rawMap)) {
      if (PROTOTYPE_KEYS.has(tabName) || !AUTHORIZED_ROW_REORDER_TABS.has(tabName)) continue;
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        expiredTabs.push(tabName);
        continue;
      }
      const minR = Number(entry.minRow0);
      const maxR = Number(entry.maxRow0);
      const expMs = Date.parse(String(entry.expiresAt || ""));
      if (!Number.isInteger(minR) || !Number.isInteger(maxR) || minR < 0 || maxR < minR || !Number.isFinite(expMs) || expMs <= nowMs) {
        expiredTabs.push(tabName);
        continue;
      }
      activeByTab[tabName] = {
        tabName,
        minRow0: minR,
        maxRow0: maxR,
        authorizedAt: String(entry.authorizedAt || ""),
        expiresAt: String(entry.expiresAt || ""),
        reason: String(entry.reason || "authorized_reorder"),
      };
    }
    return { activeByTab, expiredTabs };
  } catch {
    return { activeByTab, expiredTabs };
  }
}

export async function clearConsumedAuthorizedRowReorders_(supabase, clientId, consumedEntries = []) {
  if (!supabase || !clientId || !Array.isArray(consumedEntries) || consumedEntries.length === 0) return;
  try {
    const { data: clRow, error: readErr } = await supabase
      .from("clients")
      .select("metadata")
      .eq("id", clientId)
      .maybeSingle();
    if (readErr || !clRow?.metadata || typeof clRow.metadata !== "object" || Array.isArray(clRow.metadata)) {
      return;
    }
    const curReorders = clRow.metadata.bridge_authorized_row_reorders;
    if (!curReorders || typeof curReorders !== "object" || Array.isArray(curReorders)) return;

    const nextReorders = { ...curReorders };
    let changed = false;
    const nowMs = Date.now();
    for (const entry of consumedEntries) {
      const tabName = entry?.tabName;
      if (!tabName || PROTOTYPE_KEYS.has(tabName) || !AUTHORIZED_ROW_REORDER_TABS.has(tabName)) continue;
      if (!Object.prototype.hasOwnProperty.call(nextReorders, tabName)) continue;
      const cur = nextReorders[tabName];
      const curExpMs = Date.parse(String(cur?.expiresAt || ""));
      const isExpired = !Number.isFinite(curExpMs) || curExpMs <= nowMs;
      const matchesAuth = !entry.expiredOnly && entry.authorizedAt && cur?.authorizedAt === entry.authorizedAt;
      if (matchesAuth || isExpired) {
        delete nextReorders[tabName];
        changed = true;
      }
    }

    if (!changed) return;
    const nextMeta = { ...clRow.metadata };
    if (Object.keys(nextReorders).length > 0) {
      nextMeta.bridge_authorized_row_reorders = nextReorders;
    } else {
      delete nextMeta.bridge_authorized_row_reorders;
    }
    await supabase
      .from("clients")
      .update({ metadata: nextMeta })
      .eq("id", clientId);
  } catch (err) {
    console.warn(`[clientSheetBridge] Failed clearing consumed row-reorder permits:`, err?.message || err);
  }
}

const NOTE_FETCH_RANGES = {
  Outgoings: { range: "Outgoings!G13:AV291", startRow0: 12, endRow0: 290, cols: [[0, 0], [6, 47]] },
  Confirmed: { range: "Confirmed!AP2:CR1000", startRow0: 1, endRow0: 999, cols: [[0, 0], [41, 95]] },
  Pipeline: { range: "Pipeline!AP2:CR600", startRow0: 1, endRow0: 599, cols: [[0, 0], [41, 95]] },
  Cash: { range: "Cash!B1:AK76", startRow0: 0, endRow0: 75, startCol0: 1, endCol0: 36 },
  Salaries: { range: "Salaries!A4:JD60", startRow0: 3, endRow0: 59, startCol0: 0, endCol0: 263 },
  NBtoFind: { range: "NBtoFind!A1:AX30", startRow0: 0, endRow0: 29, startCol0: 0, endCol0: 49 },
  Budget: { range: "Budget!A1:BY251", startRow0: 0, endRow0: 250, startCol0: 0, endCol0: 76 },
};

const _lastReadCheckByClient = new Map();
const _inFlightBridgeByClient = new Map();
const _pendingOutboundByClient = new Map();
const _pendingStructuralOpsByClient = new Map();
const _suppressOutboundByClient = new Set();
const STRUCT_OPS_REDIS_PREFIX = "pulse:sheet_bridge_struct_ops:";
const STRUCT_OPS_TTL_SECONDS = 86400;
const STRUCT_OPS_MAX_QUEUE = 500;

function normalizeKey_(name) {
  return String(name || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "_");
}

function createSafeMap_() {
  return Object.create(null);
}

function parseNoteKey_(key) {
  if (!key || typeof key !== "string" || key.startsWith("__") || PROTOTYPE_KEYS.has(key)) {
    return null;
  }
  const colonIdx = key.indexOf(":");
  if (colonIdx <= 0) return null;
  const r0 = parseInt(key.slice(0, colonIdx), 10);
  const c0 = parseInt(key.slice(colonIdx + 1), 10);
  if (!Number.isFinite(r0) || !Number.isFinite(c0) || r0 < 0 || c0 < 0) return null;
  return { r0, c0 };
}

function trimRowTrailing_(row) {
  if (!Array.isArray(row)) return [];
  let end = row.length;
  while (end > 0) {
    const v = row[end - 1];
    if (v !== undefined && v !== null && v !== "") break;
    end--;
  }
  return row.slice(0, end);
}

function cloneSafeNotes_(notesObj) {
  const out = createSafeMap_();
  if (!notesObj || typeof notesObj !== "object") return out;
  for (const [k, v] of Object.entries(notesObj)) {
    const parsed = parseNoteKey_(k);
    if (!parsed) continue;
    const str = String(v ?? "");
    if (str) out[k] = str;
  }
  return out;
}

function clone2DGrid_(grid) {
  if (!Array.isArray(grid)) return [];
  return grid.map((r) => (Array.isArray(r) ? [...r] : []));
}

function compactBaselineTab_(valuesGrid, notesGrid) {
  const vals = Array.isArray(valuesGrid) ? valuesGrid : [];
  let lastNonEmptyRow = 0;
  const trimmedRows = new Array(vals.length);
  for (let r = 0; r < vals.length; r++) {
    const tr = trimRowTrailing_(vals[r]);
    trimmedRows[r] = tr;
    if (tr.length > 0) lastNonEmptyRow = r + 1;
  }
  return {
    values: trimmedRows.slice(0, lastNonEmptyRow),
    notes: cloneSafeNotes_(notesGrid),
  };
}

function normalizeSheetDateForCompare_(s) {
  const m = String(s || "")
    .trim()
    .match(/^0?(\d{1,2})-([A-Za-z]{3})-(\d{2,4})$/);
  if (!m) return null;
  const yrNum = parseInt(m[3], 10);
  const fullYr = m[3].length === 2 ? (yrNum >= 70 ? 1900 + yrNum : 2000 + yrNum) : yrNum;
  return `${parseInt(m[1], 10)}-${m[2].toLowerCase()}-${String(fullYr).padStart(4, "0")}`;
}

function parseComparableNumber_(val) {
  if (typeof val === "number") return Number.isFinite(val) ? val : null;
  if (typeof val !== "string") return null;
  const s = val.trim();
  if (!s || s.startsWith("'")) return null;
  // Never coerce leading-zero codes (e.g. "0008", "0123") as plain numbers
  if (/^[-+]?0\d+$/.test(s)) return null;
  if (/^[-+]?\d+(?:\.\d+)?%$/.test(s)) {
    const n = Number(s.slice(0, -1));
    return Number.isFinite(n) ? (n === 0 ? 0 : n / 100) : null;
  }
  if (!/^[-+]?[£$€]?\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?$/.test(s)) return null;
  const cleaned = s.replace(/[£$€,\s]/g, "");
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

const BRIDGE_MONTHS_SHORT_EN = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

export function isSheetDateSerialCoercionOfText(sheetVal, expectedText) {
  if (typeof sheetVal !== "number" || !Number.isInteger(sheetVal) || sheetVal < 1 || sheetVal > 2958465) {
    return false;
  }
  if (typeof expectedText !== "string") return false;
  const trimmed = expectedText.trim();
  if (!trimmed || /^\d+$/.test(trimmed)) return false;
  const epoch = Date.UTC(1899, 11, 30);
  const d = new Date(epoch + sheetVal * 86400000);
  if (Number.isNaN(d.getTime())) return false;
  const y = d.getUTCFullYear();
  const yy = String(y).slice(-2);
  const m = d.getUTCMonth() + 1;
  const mm = String(m).padStart(2, "0");
  const day = d.getUTCDate();
  const dd = String(day).padStart(2, "0");
  const mShort = BRIDGE_MONTHS_SHORT_EN[m - 1];
  const low = trimmed.toLowerCase();
  const candidates = new Set([
    `${y}-${m}`, `${y}-${mm}`, `${y}/${m}`, `${y}/${mm}`,
    `${m}-${y}`, `${mm}-${y}`, `${m}/${y}`, `${mm}/${y}`,
    `${day}-${m}`, `${dd}-${mm}`, `${day}/${m}`, `${dd}/${mm}`,
    `${m}-${day}`, `${mm}-${dd}`, `${m}/${day}`, `${mm}/${dd}`,
    `${y}-${m}-${day}`, `${y}-${mm}-${dd}`, `${y}/${m}/${day}`, `${y}/${mm}/${dd}`,
    `${day}-${m}-${y}`, `${dd}-${mm}-${y}`, `${day}/${m}/${y}`, `${dd}/${mm}/${y}`,
    `${day}-${m}-${yy}`, `${dd}-${mm}-${yy}`, `${day}/${m}/${yy}`, `${dd}/${mm}/${yy}`,
    `${m}-${day}-${y}`, `${mm}-${dd}-${y}`, `${m}/${day}/${y}`, `${mm}/${dd}/${y}`,
    `${mShort}-${yy}`, `${mShort} ${yy}`, `${mShort}-${y}`, `${mShort} ${y}`,
    `${day}-${mShort}`, `${dd}-${mShort}`, `${day} ${mShort}`, `${dd} ${mShort}`,
    `${mShort}-${day}`, `${mShort}-${dd}`, `${day}-${mShort}-${yy}`, `${dd}-${mShort}-${yy}`,
    `${day}-${mShort}-${y}`, `${dd}-${mShort}-${y}`,
  ]);
  return candidates.has(low);
}

export function isSheetCoercionOfExpectedText(sheetVal, expectedText) {
  if (typeof expectedText !== "string") return false;
  const trimmed = expectedText.trim();
  if (!trimmed) return false;
  if (isSheetDateSerialCoercionOfText(sheetVal, trimmed)) return true;
  if (typeof sheetVal === "number" && Number.isFinite(sheetVal)) {
    const asNum = Number(trimmed.replace(/%$/, ""));
    if (Number.isFinite(asNum)) {
      if (trimmed.endsWith("%") && Math.abs(asNum / 100 - sheetVal) < 1e-9) return true;
      if (/^[-+]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[-+]?\d+)?$/i.test(trimmed) && Math.abs(Number(trimmed) - sheetVal) < 1e-9) {
        return true;
      }
    }
  }
  if (typeof sheetVal === "boolean") {
    const up = trimmed.toUpperCase();
    if ((sheetVal === true && up === "TRUE") || (sheetVal === false && up === "FALSE")) return true;
  }
  return false;
}

export function areBridgeCellsEquivalent(a, b, { strictText = false } = {}) {
  const normA = a === null || a === undefined ? "" : a;
  const normB = b === null || b === undefined ? "" : b;
  if (normA === normB) return true;
  if (normA === "" && normB === "") return true;
  if (strictText) {
    return String(normA) === String(normB);
  }

  const numA = parseComparableNumber_(normA);
  const numB = parseComparableNumber_(normB);
  if (numA !== null && numB !== null) {
    return Math.abs(numA - numB) < 1e-6;
  }

  // Serial Excel/Sheets date number vs formatted d-mmm-yy string
  if (typeof normA === "number" && normA >= 25000 && normA <= 80000 && typeof normB === "string") {
    const dStr = normalizeSheetDateForCompare_(toSheetDateFormat(normA));
    const bStr = normalizeSheetDateForCompare_(normB);
    if (dStr && bStr && dStr === bStr) return true;
  }
  if (typeof normB === "number" && normB >= 25000 && normB <= 80000 && typeof normA === "string") {
    const dStr = normalizeSheetDateForCompare_(toSheetDateFormat(normB));
    const aStr = normalizeSheetDateForCompare_(normA);
    if (dStr && aStr && dStr === aStr) return true;
  }
  if (typeof normA === "string" && typeof normB === "string") {
    const aDate = normalizeSheetDateForCompare_(normA);
    const bDate = normalizeSheetDateForCompare_(normB);
    if (aDate && bDate) return aDate === bDate;
  }

  return String(normA) === String(normB);
}

/**
 * Checks whether a cell coordinate is an editable user-input / Pulse-writable position
 * (independent of whether the Google Sheet currently holds a custom formula there).
 */
export function isCellInEditableBridgePosition(tabName, row0, col0, options = {}) {
  if (!Number.isInteger(row0) || !Number.isInteger(col0) || row0 < 0 || col0 < 0) {
    return false;
  }

  if ((BRIDGE_BIDIRECTIONAL_TAB_SET.has(tabName) || tabName === "Budget" || tabName === "Cash") && row0 <= 0) {
    return false;
  }

  if (tabName === "Confirmed" || tabName === "Pipeline") {
    const revStart = tabName === "Confirmed" ? 62 : 60;
    if ((col0 >= revStart && col0 <= 74) || (col0 >= 96 && col0 <= 106) || col0 === 40) {
      return false;
    }
    const isJc = Boolean(
      options.isJobCosting !== undefined
        ? options.isJobCosting
        : options.headerRow
          ? isJobCostingStyle({ headers: options.headerRow })
          : false
    );
    if (isJc) {
      const isAllowedJcMidCol =
        col0 === 10 || col0 === 16 || (tabName === "Confirmed" && col0 === 17);
      if (((col0 >= 5 && col0 <= 29) && !isAllowedJcMidCol) || col0 === 31 || col0 === 33) {
        return false;
      }
    } else {
      if ((col0 >= 5 && col0 <= 29 && !(tabName === "Confirmed" && col0 === 17)) || col0 === 31) {
        return false;
      }
    }
    return true;
  }

  if (tabName === "Outgoings") {
    // Master-pushed actual transaction JSON (Row 300 -> idx 299) and VAT actuals (Rows 304–305 -> idx 303..304)
    if (row0 === 299 || row0 === 303 || row0 === 304) {
      return col0 >= 0 && col0 <= 60;
    }
    // Never write Making up CoS formula row (111 -> idx 110), summary/total formula rows (115-116, 120-123, 233-237), or Recharged expenses system rows (225-226)
    if (
      row0 === 110 ||
      row0 === 114 ||
      row0 === 115 ||
      (row0 >= 119 && row0 <= 122) ||
      row0 === 224 ||
      row0 === 225 ||
      (row0 >= 232 && row0 <= 236)
    ) {
      return false;
    }
    const isAllowedRow =
      (row0 >= 12 && row0 <= 109) ||
      row0 === 111 ||
      row0 === 117 ||
      row0 === 118 ||
      (row0 >= 125 && row0 <= 223) ||
      row0 === 237 ||
      (row0 >= 261 && row0 <= 270) ||
      (row0 >= 281 && row0 <= 290);
    const isAllowedCol =
      (col0 >= 0 && col0 <= 5) ||
      (col0 >= 6 && col0 <= 17) ||
      (col0 >= 21 && col0 <= 32) ||
      (col0 >= 36 && col0 <= 47);
    return isAllowedRow && isAllowedCol;
  }

  if (tabName === "Cash") {
    return isCashCellEditable(row0 + 1, col0);
  }

  if (tabName === "KeyInfo") {
    if (row0 < 0 || row0 > 149 || col0 < 0 || col0 > 51) return false;
    if (row0 === 0 && col0 >= 1 && col0 <= 6) return false; // Preserve B1 client name & C1:G1 sheet pointers
    return true;
  }

  if (tabName === "OutgNotes") {
    // Only sync A1:AV111; never touch parser formula columns CH:HG
    return row0 >= 0 && row0 <= 110 && col0 >= 0 && col0 <= 47;
  }

  if (tabName === "Salaries") {
    // Only employee metadata (A4:I53 -> cols 0..8) and monthly actual payroll overrides (L4:JD53 -> cols 11..263) are editable.
    // Never touch summary formula rows (55..77), Forecast spill block (154..208, A154=={A4:I53}), or Effective spill block (304..362, A304=={A4:I53}, I360=={I73:JC75}).
    return row0 >= 3 && row0 <= 52 && ((col0 >= 0 && col0 <= 8) || (col0 >= 11 && col0 <= 263));
  }

  const isThreeYearMonthCol =
    (col0 >= 6 && col0 <= 17) || (col0 >= 21 && col0 <= 32) || (col0 >= 36 && col0 <= 47);

  if (tabName === "NBtoFind") {
    if (col0 === 0 && (row0 === 8 || row0 === 11 || row0 === 20)) return true;
    return isThreeYearMonthCol && (row0 === 2 || row0 === 4 || row0 === 9 || row0 === 24);
  }

  if (tabName === "Budget") {
    if (row0 === 56 || row0 === 124 || row0 === 147) {
      return col0 === 20 || col0 === 35 || (col0 >= 67 && col0 <= 76);
    }
    if ((row0 >= 4 && row0 <= 8) || (row0 >= 12 && row0 <= 16) || (row0 >= 20 && row0 <= 24)) {
      return isThreeYearMonthCol;
    }
    if (row0 >= 57 && row0 <= 111) {
      return (
        (col0 >= 0 && col0 <= 4) ||
        col0 === 20 ||
        col0 === 35 ||
        (col0 >= 67 && col0 <= 70) ||
        (col0 >= 72 && col0 <= 75) ||
        isThreeYearMonthCol
      );
    }
    if (row0 >= 117 && row0 <= 119) {
      return col0 === 0 || col0 === 4 || isThreeYearMonthCol;
    }
    if (row0 >= 125 && row0 <= 140) {
      return col0 === 0 || col0 === 4 || col0 === 20 || col0 === 35 || col0 === 70 || col0 === 75 || isThreeYearMonthCol;
    }
    if (row0 === 141 || row0 === 142) {
      return col0 === 1 || col0 === 67 || col0 === 70 || col0 === 72 || col0 === 75 || isThreeYearMonthCol;
    }
    if (row0 >= 148 && row0 <= 250) {
      return col0 === 0 || col0 === 4 || col0 === 20 || col0 === 35 || col0 === 70 || col0 === 75 || isThreeYearMonthCol;
    }
    return false;
  }

  if (tabName === "Delivered") {
    if (options.deliveredTargetCoord === null) return false;
    const target = options.deliveredTargetCoord || { row0: 80, col0: 3 };
    return row0 === target.row0 && col0 === target.col0;
  }

  if (tabName === "Performance") {
    // Row 2 (row0 === 1): Actual / Forecast status across FY1..FY3 month columns (G2:R2, V2:AG2, AK2:AV2)
    if (row0 === 1) return isThreeYearMonthCol;
    // Manual adjustment rows (8, 9, 16, 17, 24, 25, 32, 42): label col A + monthly cols
    const isManualPerfRow =
      row0 === 7 || row0 === 8 || row0 === 15 || row0 === 16 ||
      row0 === 23 || row0 === 24 || row0 === 31 || row0 === 41;
    if (isManualPerfRow) return col0 === 0 || isThreeYearMonthCol;
    // Rows 55 & 72 (row0 === 54, 71): Corporation tax rates per FY (G55/V55/AK55, G72/V72/AK72)
    if ((row0 === 54 || row0 === 71) && (col0 === 6 || col0 === 21 || col0 === 36)) {
      return true;
    }
    return false;
  }

  return false;
}

const INVOICE_SEND_DATE_COLS_CONF_PIPE = new Set([43, 50, 57]); // AR, AY, BF (Inv 1/2/3 send_date)

export function isOverridableInvoiceEomonthDateFormula_(tabName, col0, formulaStr) {
  if (tabName !== "Confirmed" && tabName !== "Pipeline") return false;
  if (!INVOICE_SEND_DATE_COLS_CONF_PIPE.has(col0)) return false;
  if (typeof formulaStr !== "string") return false;
  const trimmed = formulaStr.trim();
  return trimmed.startsWith("=") && /\bEOMONTH\s*\(/i.test(trimmed);
}

/**
 * Hard cell-level and tab-level safety boundary ensuring outbound bridge writes
 * NEVER overwrite live Google Sheet formulas or calculated columns/rows.
 */
export function isCellAllowedForOutboundBridgeWrite(
  tabName,
  row0,
  col0,
  sheetFormulaCell,
  nextFormulaOrVal,
  options = {}
) {
  const isSheetFormula = typeof sheetFormulaCell === "string" && sheetFormulaCell.trim().startsWith("=");
  const isNextFormula = typeof nextFormulaOrVal === "string" && nextFormulaOrVal.trim().startsWith("=");
  const isMissingBudgetColFFormulaHeal =
    tabName === "Budget" &&
    row0 >= 57 &&
    row0 <= 111 &&
    (col0 === 5 || col0 === 71 || col0 === 76) &&
    !isSheetFormula &&
    isNextFormula;
  const isPerFyBudgetSummaryFormulaHeal =
    tabName === "Budget" &&
    isNextFormula &&
    (row0 === 112 || row0 === 113 || row0 === 141 || row0 === 143 || row0 === 144 || row0 === 251 || row0 === 252) &&
    ((col0 >= 21 && col0 <= 32) || (col0 >= 36 && col0 <= 47));
  const isBudgetEaRowOutbound =
    Boolean(options.allowBudgetEaRowWrite) &&
    tabName === "Budget" &&
    row0 === 114 &&
    ((col0 >= 6 && col0 <= 17) || (col0 >= 21 && col0 <= 32) || (col0 >= 36 && col0 <= 47));
  if (
    !isCellInEditableBridgePosition(tabName, row0, col0, options) &&
    !isMissingBudgetColFFormulaHeal &&
    !isPerFyBudgetSummaryFormulaHeal &&
    !isBudgetEaRowOutbound
  ) {
    return false;
  }
  if (isSheetFormula && !isNextFormula && !options.allowOverrideEditableFormula) {
    const isJc = Boolean(
      options.isJobCosting !== undefined
        ? options.isJobCosting
        : options.headerRow
          ? isJobCostingStyle({ headers: options.headerRow })
          : false
    );
    if (
      !isOverridableJobCostingDefaultFormula_(tabName, col0, sheetFormulaCell, isJc) &&
      !isOverridableInvoiceEomonthDateFormula_(tabName, col0, sheetFormulaCell)
    ) {
      return false;
    }
  }

  return true;
}

function formatOutgoingsDeliveryPctForSheet_(val) {
  if (typeof val === "number") {
    if (!Number.isFinite(val) || val < 0 || val > 1) return null;
    return val === 0 ? "0%" : `${Number((val * 100).toPrecision(12))}%`;
  }
  if (typeof val === "string") {
    const s = val.trim();
    if (!s) return null;
    if (/^\d+(?:\.\d+)?%$/.test(s)) return s;
    if (/^\d+(?:\.\d+)?$/.test(s)) {
      const n = Number(s);
      if (Number.isFinite(n) && n >= 0 && n <= 1) {
        return n === 0 ? "0%" : `${Number((n * 100).toPrecision(12))}%`;
      }
    }
  }
  return null;
}

export function expandTwoDigitYearDateForUserEntered_(val) {
  if (typeof val !== "string") return val;
  const trimmed = val.trim();
  const m = trimmed.match(/^(0?\d{1,2})-(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-(\d{2})$/i);
  if (!m) return val;
  const day = parseInt(m[1], 10);
  const monthIdx = BRIDGE_MONTHS_SHORT_EN.indexOf(m[2].toLowerCase());
  if (monthIdx < 0 || day < 1 || day > 31) return val;
  const yy = parseInt(m[3], 10);
  const yyyy = yy >= 70 ? 1900 + yy : 2000 + yy;
  const check = new Date(Date.UTC(yyyy, monthIdx, day));
  if (
    check.getUTCFullYear() !== yyyy ||
    check.getUTCMonth() !== monthIdx ||
    check.getUTCDate() !== day
  ) {
    return val;
  }
  return `${day}-${m[2]}-${yyyy}`;
}

function formatBridgeCellValueForSheet_(tabName, col0, val, { isFormula = false, row0 = 1 } = {}) {
  if (val === undefined || val === null) return "";
  if (isFormula && typeof val === "string" && val.trim().startsWith("=")) {
    return val;
  }
  if (isBridgeTextOnlyCell_(tabName, row0, col0)) {
    const s = String(val);
    if (s === "" || (tabName !== "OutgNotes" && !s.trim())) return "";
    // Always prefix one leading apostrophe so Google Sheets USER_ENTERED strips it
    // and stores the exact literal string (never coerced as date/number/boolean/formula).
    return `'${s}`;
  }
  if (tabName === "Outgoings" && col0 === 4 && isOutgoingsDeliveryPctRow0_(row0)) {
    const pctFormatted = formatOutgoingsDeliveryPctForSheet_(val);
    if (pctFormatted !== null) return pctFormatted;
  }
  if (typeof val === "number" || typeof val === "boolean") {
    return val;
  }
  return expandTwoDigitYearDateForUserEntered_(sanitizeFormulaInput(String(val)));
}

/**
 * Groups dirty cells on the same row and adjacent columns into contiguous
 * Google Sheets A1 batchUpdate ranges so recalculations stay minimal.
 */
export function coalesceRowChangesToBatchRanges(tabName, cellChanges = []) {
  if (!Array.isArray(cellChanges) || cellChanges.length === 0) return [];
  const byRow = new Map();
  for (const ch of cellChanges) {
    if (!ch || !Number.isInteger(ch.row0) || !Number.isInteger(ch.col0)) continue;
    if (!byRow.has(ch.row0)) byRow.set(ch.row0, []);
    byRow.get(ch.row0).push(ch);
  }

  const rowNums = [...byRow.keys()].sort((a, b) => a - b);
  const ranges = [];
  for (const r0 of rowNums) {
    const rowChanges = byRow.get(r0).sort((a, b) => a.col0 - b.col0);
    let idx = 0;
    while (idx < rowChanges.length) {
      let endIdx = idx;
      while (
        endIdx + 1 < rowChanges.length &&
        rowChanges[endIdx + 1].col0 === rowChanges[endIdx].col0 + 1
      ) {
        endIdx++;
      }
      const startCol0 = rowChanges[idx].col0;
      const endCol0 = rowChanges[endIdx].col0;
      const rowValues = [];
      for (let p = idx; p <= endIdx; p++) {
        rowValues.push(
          formatBridgeCellValueForSheet_(tabName, rowChanges[p].col0, rowChanges[p].to, {
            isFormula: Boolean(rowChanges[p].isFormula),
            row0: rowChanges[p].row0,
          })
        );
      }
      const r1 = r0 + 1;
      const range =
        startCol0 === endCol0
          ? `${tabName}!${colIdx0ToLetter(startCol0)}${r1}`
          : `${tabName}!${colIdx0ToLetter(startCol0)}${r1}:${colIdx0ToLetter(endCol0)}${r1}`;
      ranges.push({ range, values: [rowValues] });
      idx = endIdx + 1;
    }
  }
  return ranges;
}

const HARMLESS_SLOT_INV_AMT_COLS = new Set([41, 48, 55]);
const HARMLESS_SLOT_EXP_AMT_COLS = new Set([76, 83, 90]);

/**
 * Returns true when an editable slot amount cell on the Sheet carries only a blank-evaluating
 * formula (such as stray `=AG46` on an empty or child row) while both Supabase and baseline
 * are blank and all companion cells in that slot are empty.
 */
export function isHarmlessEmptySlotFormulaDrift_({
  tabName,
  r,
  c,
  baseVal,
  sheetVal,
  sheetForm,
  supaVal,
  supaForm,
  sRow = [],
  sfRow = [],
  eqOpts,
}) {
  if ((tabName !== "Confirmed" && tabName !== "Pipeline") || r < 1) return false;
  const isInvAmtCol = HARMLESS_SLOT_INV_AMT_COLS.has(c);
  const isExpAmtCol = HARMLESS_SLOT_EXP_AMT_COLS.has(c);
  if (!isInvAmtCol && !isExpAmtCol) return false;

  const isSheetFormula = typeof sheetForm === "string" && sheetForm.trim().startsWith("=");
  const isSupaFormula = typeof supaForm === "string" && supaForm.trim().startsWith("=");
  if (!isSheetFormula || isSupaFormula) return false;

  const baseBlank = areBridgeCellsEquivalent(baseVal, "", eqOpts);
  const supaBlank = areBridgeCellsEquivalent(supaVal, "", eqOpts);
  const sheetBlank =
    areBridgeCellsEquivalent(sheetVal, "", eqOpts) ||
    (sheetVal === 0 && baseBlank && supaBlank);
  if (!baseBlank || !supaBlank || !sheetBlank) return false;

  if (isInvAmtCol) {
    const colCount = tabName === "Confirmed" ? 7 : 5;
    for (let rel = 1; rel < colCount; rel++) {
      const f = sfRow[c + rel];
      if (typeof f === "string" && f.trim().startsWith("=")) return false;
      const v = sRow[c + rel];
      const str = String(v ?? "").trim();
      if (!str) continue;
      if (rel === 3 && Number(str) === 30) continue;
      if (rel === 5 && Number(str.replace(/[£$€,\s]/g, "")) === 0) continue;
      return false;
    }
  } else {
    const baseCol = c - 1;
    for (let rel = 0; rel < 7; rel++) {
      if (rel === 1) continue;
      const f = sfRow[baseCol + rel];
      if (typeof f === "string" && f.trim().startsWith("=")) return false;
      const v = sRow[baseCol + rel];
      const str = String(v ?? "").trim();
      if (!str) continue;
      if (rel === 2 && /^(yes|no)$/i.test(str)) continue;
      if (rel === 4 && Number(str) === 30) continue;
      return false;
    }
  }

  const isRowUnoccupied =
    !String(sRow[0] ?? "").trim() &&
    !String(sRow[1] ?? "").trim() &&
    !String(sRow[2] ?? "").trim() &&
    !String(sRow[32] ?? "").trim() &&
    !String(sRow[33] ?? "").trim() &&
    !(typeof sfRow[32] === "string" && sfRow[32].trim().startsWith("=")) &&
    !(typeof sfRow[33] === "string" && sfRow[33].trim().startsWith("="));
  if (isRowUnoccupied) return true;

  const selfScalarMatch = String(sheetForm).trim().match(/^=\$?(AG|AH)\$?(\d+)$/i);
  if (selfScalarMatch && Number(selfScalarMatch[2]) === r + 1) {
    const targetCol = selfScalarMatch[1].toUpperCase() === "AG" ? 32 : 33;
    const targetValBlank = !String(sRow[targetCol] ?? "").trim();
    const targetFormulaBlank = !(typeof sfRow[targetCol] === "string" && sfRow[targetCol].trim().startsWith("="));
    if (targetValBlank && targetFormulaBlank) return true;
  }

  return false;
}

/**
 * Computes a 3-way cell & note merge between Google Sheet (human edits),
 * Supabase virtual grids (PMA/Triage/Sync edits), and the last-synced baseline.
 * On same-cell conflicts where both changed differently, human Sheet wins.
 */
export function computeThreeWayTabMerge({
  tabName,
  baselineValues = [],
  baselineNotes = {},
  sheetValues = [],
  sheetFormulas = [],
  sheetNotes = {},
  supaValues = [],
  supaFormulas = [],
  supaNotes = {},
  applyOutboundToBaseline = true,
  allowInbound = true,
  forceHealSheetDrift = false,
  supportsNotesOverride = null,
  fetchedNoteBounds = null,
  maxRowBound = null,
  baselineNoteBoundsVersion = CURRENT_NOTE_BOUNDS_VERSION,
  externallyLinkedCells = null,
  formulaOverrideCells = null,
  directRelationalProjection = false,
  sheetUnchanged = false,
  authorizedRowReorder = null,
  deliveredTargetCoord = undefined,
}) {
  const isOutboundOnly = !allowInbound || BRIDGE_OUTBOUND_ONLY_SET.has(tabName);
  const effectiveForceHeal =
    Boolean(forceHealSheetDrift) && !allowInbound && !BRIDGE_OUTBOUND_ONLY_SET.has(tabName);
  const supportsNotes =
    supportsNotesOverride !== null && supportsNotesOverride !== undefined
      ? Boolean(supportsNotesOverride) && BRIDGE_NOTE_TABS.has(tabName)
      : BRIDGE_NOTE_TABS.has(tabName);

  const headerRow =
    (Array.isArray(sheetFormulas?.[0]) && sheetFormulas[0].length > 0 ? sheetFormulas[0] : null) ||
    (Array.isArray(sheetValues?.[0]) && sheetValues[0].length > 0 ? sheetValues[0] : null) ||
    supaValues?.[0] ||
    [];
  const isJobCosting =
    tabName === "Confirmed" || tabName === "Pipeline"
      ? isJobCostingStyle({ headers: headerRow })
      : false;

  const maxRows = Math.max(baselineValues.length, sheetValues.length, supaValues.length);
  // Never scan past maxRowBound when Google Sheets only fetched a bounded prefix (`Confirmed`/`Pipeline`),
  // otherwise unfetched rows (`sheetValues[r] === undefined`) ping-pong between Supabase and Sheets.
  const scanRows = Number.isInteger(maxRowBound) && maxRowBound > 0 ? Math.min(maxRows, maxRowBound) : maxRows;
  const mergedValues = clone2DGrid_(supaValues);
  const mergedFormulas = clone2DGrid_(supaFormulas?.length ? supaFormulas : supaValues);
  while (mergedValues.length < scanRows) mergedValues.push([]);
  while (mergedFormulas.length < scanRows) mergedFormulas.push([]);

  const nextBaselineValues = [];
  const inboundCellChanges = [];
  const outboundCellChanges = [];
  const conflicts = [];
  const consumedFormulaOverrides = [];
  let formulaCellsProtectedCount = 0;

  const isJobsTab = tabName === "Confirmed" || tabName === "Pipeline";
  const isBudgetPerFyGrid =
    tabName === "Budget" &&
    (Boolean(supaValues?.[56]?.[20]) || Boolean(supaValues?.[56]?.[67]));
  const baseNotesByRow = directRelationalProjection && isJobsTab ? parseNotesByRowCol_(baselineNotes) : null;
  const sheetNotesByRow = directRelationalProjection && isJobsTab ? parseNotesByRowCol_(sheetNotes) : null;
  const supaNotesByRow = directRelationalProjection && isJobsTab ? parseNotesByRowCol_(supaNotes) : null;

  for (let r = 0; r < scanRows; r++) {
    const bRow = Array.isArray(baselineValues[r]) ? baselineValues[r] : [];
    const sRow = Array.isArray(sheetValues[r]) ? sheetValues[r] : [];
    const sfRow = Array.isArray(sheetFormulas[r]) ? sheetFormulas[r] : [];
    const uRow = Array.isArray(supaValues[r]) ? supaValues[r] : [];
    const ufRow = Array.isArray(supaFormulas[r]) ? supaFormulas[r] : [];
    const maxCols = Math.max(bRow.length, sRow.length, sfRow.length, uRow.length, ufRow.length);

    if (!mergedValues[r]) mergedValues[r] = [];
    if (!mergedFormulas[r]) mergedFormulas[r] = [];
    const nextBaseRow = new Array(maxCols).fill("");
    const isBaseRowOccupied =
      directRelationalProjection && isJobsTab && r >= 1
        ? isJobTabRowOccupied(tabName, r, bRow, [], baseNotesByRow?.get(r), { isJobCosting })
        : false;
    const isSheetRowOccupied =
      directRelationalProjection && isJobsTab && r >= 1
        ? isJobTabRowOccupied(tabName, r, sRow, sfRow, sheetNotesByRow?.get(r), { isJobCosting })
        : false;
    const isSupaRowOccupied =
      directRelationalProjection && isJobsTab && r >= 1
        ? isJobTabRowOccupied(tabName, r, uRow, ufRow, supaNotesByRow?.get(r), { isJobCosting })
        : false;
    const isDirectUnoccupiedSpacerRow =
      directRelationalProjection &&
      isJobsTab &&
      r >= 1 &&
      !isBaseRowOccupied &&
      !isSheetRowOccupied &&
      !isSupaRowOccupied;
    const isUnoccupiedTailTemplateRow =
      (tabName === "Confirmed" || tabName === "Pipeline") &&
      r >= 298 &&
      !sRow[0] &&
      !sRow[1] &&
      !sRow[2] &&
      !uRow[0] &&
      !uRow[1] &&
      !uRow[2];

    for (let c = 0; c < maxCols; c++) {
      const baseVal = bRow[c] ?? "";
      const sheetVal = sRow[c] ?? "";
      const sheetForm = sfRow[c] ?? "";
      const supaVal = uRow[c] ?? "";
      let supaForm = ufRow[c] ?? "";

      const isSheetFormula = typeof sheetForm === "string" && sheetForm.trim().startsWith("=");
      if (isDirectUnoccupiedSpacerRow) {
        mergedValues[r][c] = sheetVal;
        mergedFormulas[r][c] = isSheetFormula ? sheetForm : sheetVal;
        nextBaseRow[c] = baseVal;
        continue;
      }
      const isSupaFormula = typeof supaForm === "string" && supaForm.trim().startsWith("=");
      const isBudgetMonthColC =
        (c >= 6 && c <= 17) || (c >= 21 && c <= 32) || (c >= 36 && c <= 47);
      const isBudgetEaSalarySummaryFormulaRewrite =
        tabName === "Budget" &&
        isSheetFormula &&
        (r === 112 || r === 113) &&
        isBudgetMonthColC &&
        ((Number(supaValues?.[114]?.[c]) || 0) > 0.0001 || /115\b/.test(sheetForm));
      if (isBudgetEaSalarySummaryFormulaRewrite) {
        const colL = colIdx0ToLetter(c);
        const delColL = isBudgetPerFyGrid ? (c >= 36 ? "BX" : c >= 21 ? "BS" : "E") : "E";
        const targetSumExpr =
          r === 112
            ? `SUMPRODUCT(${colL}58:${colL}112,$${delColL}58:$${delColL}112)`
            : `SUMPRODUCT(${colL}58:${colL}112,1-$${delColL}58:$${delColL}112)`;
        const rewrittenEaSummaryFormula = `=${targetSumExpr}-IF(SUM(${colL}58:${colL}112)=0,0,${colL}115*(${targetSumExpr}/SUM(${colL}58:${colL}112)))`;
        if (rewrittenEaSummaryFormula !== sheetForm) {
          outboundCellChanges.push({
            tabName,
            row0: r,
            col0: c,
            cellA1: `${colL}${r + 1}`,
            from: sheetForm,
            to: rewrittenEaSummaryFormula,
            isFormula: true,
          });
          mergedFormulas[r][c] = rewrittenEaSummaryFormula;
          nextBaseRow[c] = supaVal !== "" ? supaVal : sheetVal;
          continue;
        } else {
          mergedFormulas[r][c] = sheetForm;
          nextBaseRow[c] = sheetVal;
          continue;
        }
      }
      const isPerFySummaryFormulaRewrite =
        isBudgetPerFyGrid &&
        isSheetFormula &&
        (r === 112 || r === 113 || r === 141 || r === 143 || r === 144 || r === 251 || r === 252) &&
        ((c >= 21 && c <= 32) || (c >= 36 && c <= 47));
      if (isPerFySummaryFormulaRewrite) {
        const targetDelColL = c >= 36 ? "BX" : "BS";
        let rewrittenSumFormula = sheetForm.replace(
          /(?<![A-Z0-9_!])(\$?)E(\$?(?:58|112|126|141|143|149|251)\b)/gi,
          (_, d1, rowPart) => `${d1}${targetDelColL}${rowPart}`
        );
        if (r === 141) {
          const targetPctColL = c >= 36 ? "BU" : "BP";
          rewrittenSumFormula = rewrittenSumFormula.replace(
            /(?<![A-Z0-9_!])(\$?)B(\$?142\b)/gi,
            (_, d1, rowPart) => `${d1}${targetPctColL}${rowPart}`
          );
        }
        if (rewrittenSumFormula !== sheetForm) {
          outboundCellChanges.push({
            tabName,
            row0: r,
            col0: c,
            cellA1: `${colIdx0ToLetter(c)}${r + 1}`,
            from: sheetForm,
            to: rewrittenSumFormula,
            isFormula: true,
          });
          mergedFormulas[r][c] = rewrittenSumFormula;
          nextBaseRow[c] = supaVal !== "" ? supaVal : sheetVal;
          continue;
        } else {
          // Sheet formula is already rewritten to the FY-specific column; keep it even if supaForm holds legacy $E/$B$142.
          mergedFormulas[r][c] = sheetForm;
          nextBaseRow[c] = sheetVal;
          continue;
        }
      }
      const isPerFySalaryTemplateFormulaRewrite =
        isBudgetPerFyGrid &&
        isSheetFormula &&
        r >= 57 &&
        r <= 111 &&
        ((c >= 21 && c <= 32) || (c >= 36 && c <= 47)) &&
        isBudgetSalaryTemplateFormula(sheetForm);
      if (isPerFySalaryTemplateFormulaRewrite) {
        const rn = r + 1;
        const colMap = c >= 36
          ? { B: "BU", C: "BV", D: "BW", F: "BY" }
          : { B: "BP", C: "BQ", D: "BR", F: "BT" };
        const rewrittenSalFormula = sheetForm.replace(
          new RegExp(`(?<![A-Z0-9_!])(\\$?)([BCDF])(\\$?${rn})\\b`, "gi"),
          (_, d1, colL, rowPart) => `${d1}${colMap[colL.toUpperCase()]}${rowPart}`
        );
        if (rewrittenSalFormula !== sheetForm) {
          const targetSalFormula =
            isSupaFormula && isBudgetSalaryTemplateFormula(supaForm)
              ? supaForm
              : rewrittenSalFormula;
          outboundCellChanges.push({
            tabName,
            row0: r,
            col0: c,
            cellA1: `${colIdx0ToLetter(c)}${rn}`,
            from: sheetForm,
            to: targetSalFormula,
            isFormula: true,
          });
          mergedFormulas[r][c] = targetSalFormula;
          nextBaseRow[c] = supaVal !== "" ? supaVal : sheetVal;
          continue;
        }
      }
      const isEditablePos = isCellInEditableBridgePosition(tabName, r, c, {
        isJobCosting,
        headerRow,
        deliveredTargetCoord,
      });
      const isMissingBudgetColFHealCandidate =
        tabName === "Budget" &&
        r >= 57 &&
        r <= 111 &&
        (c === 5 || c === 71 || c === 76) &&
        !isSheetFormula &&
        isSupaFormula;
      const isBudgetEaRowWriteCandidate =
        directRelationalProjection &&
        tabName === "Budget" &&
        r === 114 &&
        (c === 0 || isBudgetMonthColC) &&
        !isSheetFormula &&
        (supaVal !== "" || (sheetVal !== "" && baseVal !== ""));
      if (directRelationalProjection && !isEditablePos && !isMissingBudgetColFHealCandidate && !isBudgetEaRowWriteCandidate) {
        const isSheetFormNonEditable = typeof sheetForm === "string" && sheetForm.trim().startsWith("=");
        const isSheetErrNonEditable = typeof sheetVal === "string" && sheetVal.trim().startsWith("#");
        if (isJobsTab && (!isSheetFormNonEditable || isSheetErrNonEditable)) {
          mergedValues[r][c] = supaVal;
          mergedFormulas[r][c] = isSupaFormula ? supaForm : supaVal;
          nextBaseRow[c] = baseVal;
          continue;
        }
        const isCanonicalCashNonEditable =
          tabName === "Cash" &&
          isSheetFormNonEditable &&
          isCanonicalCashBlueprintFormula(sheetForm, r + 1);
        mergedValues[r][c] = sheetVal;
        mergedFormulas[r][c] = isSheetFormNonEditable ? sheetForm : sheetVal;
        nextBaseRow[c] = isCanonicalCashNonEditable && !isSheetErrNonEditable ? sheetVal : baseVal;
        continue;
      }
      const isExternallyLinkedCell = Boolean(
        externallyLinkedCells &&
        (tabName === "Confirmed" || tabName === "Pipeline") &&
        (c === 32 || c === 33) &&
        externallyLinkedCells.has(`${r}:${c}`)
      );
      const formulaOverrideEntry =
        formulaOverrideCells &&
          (tabName === "Confirmed" || tabName === "Pipeline" || NON_JOB_FORMULA_OVERRIDE_TABS.has(tabName))
          ? (formulaOverrideCells instanceof Map
            ? formulaOverrideCells.get(`${r}:${c}`)
            : (formulaOverrideCells.has(`${r}:${c}`) ? { formula: "" } : null))
          : null;
      const isSystemFormulaCell = isSheetFormula && !isEditablePos;
      const isExternalSheetFormula = isSheetFormula && formulaRefsExternalOrCustomTab_(sheetForm);
      const isAuthorizedFormulaOverride = Boolean(
        formulaOverrideEntry &&
        isEditablePos &&
        isSheetFormula &&
        !isSupaFormula &&
        !(formulaOverrideEntry.localOnly && isExternalSheetFormula) &&
        (!formulaOverrideEntry.formula ||
          String(sheetForm || "").trim() === String(formulaOverrideEntry.formula).trim())
      );
      const budgetSalNameColForEmpty = isBudgetPerFyGrid ? (c >= 36 ? 35 : c >= 21 ? 20 : 0) : 0;
      const isPreservedClearedBudgetSalaryTemplateFormula =
        directRelationalProjection &&
        tabName === "Budget" &&
        r >= 57 &&
        r <= 111 &&
        c >= 6 &&
        isSheetFormula &&
        !isSupaFormula &&
        !isAuthorizedFormulaOverride &&
        String(supaVal ?? "").trim() === "" &&
        !String(uRow[budgetSalNameColForEmpty] ?? "").trim() &&
        isBudgetSalaryTemplateFormula(sheetForm) &&
        /\$?(?:F|BT|BY)\d+/i.test(sheetForm);
      if (isPreservedClearedBudgetSalaryTemplateFormula) {
        mergedValues[r][c] = "";
        mergedFormulas[r][c] = sheetForm;
        nextBaseRow[c] = "";
        continue;
      }
      const isPreservedClearedJobCostingColKTemplateFormula =
        directRelationalProjection &&
        isJobsTab &&
        isJobCosting &&
        r >= 1 &&
        c === 10 &&
        isSheetFormula &&
        !isSupaFormula &&
        !isAuthorizedFormulaOverride &&
        isOverridableJobCostingDefaultFormula_(tabName, c, sheetForm, true) &&
        (sheetVal === 0 || sheetVal === "0" || String(sheetVal ?? "").trim() === "") &&
        !isSheetRowOccupied &&
        (!isSupaRowOccupied ||
          (isBaseRowOccupied &&
            areBridgeCellsEquivalent(uRow[0], bRow[0], { strictText: true }) &&
            areBridgeCellsEquivalent(uRow[1], bRow[1], { strictText: true })));
      if (isPreservedClearedJobCostingColKTemplateFormula) {
        mergedValues[r][c] = "";
        mergedFormulas[r][c] = sheetForm;
        nextBaseRow[c] = sheetVal;
        continue;
      }
      const isAuthorizedReorderEditableFormulaCell = Boolean(
        authorizedRowReorder &&
        isEditablePos &&
        isSheetFormula &&
        !isExternalSheetFormula &&
        (!isSupaFormula || String(supaForm || "").trim() !== String(sheetForm || "").trim()) &&
        r >= Number(authorizedRowReorder.minRow0) &&
        r <= Number(authorizedRowReorder.maxRow0) &&
        (!authorizedRowReorder.expiresAt || Date.parse(authorizedRowReorder.expiresAt) > Date.now())
      );
      if (
        formulaOverrideEntry &&
        (formulaOverrideEntry.jobId || formulaOverrideEntry.source === "client_metadata") &&
        (!isSheetFormula ||
          (formulaOverrideEntry.formula &&
            String(sheetForm || "").trim() !== String(formulaOverrideEntry.formula).trim()))
      ) {
        consumedFormulaOverrides.push(
          formulaOverrideEntry.jobId
            ? {
              jobId: formulaOverrideEntry.jobId,
              key: formulaOverrideEntry.key,
              tabName,
              row0: r,
              col0: c,
              reason: "stale",
            }
            : {
              source: "client_metadata",
              key: formulaOverrideEntry.key,
              tabName,
              row0: r,
              col0: c,
              reason: "stale",
            }
        );
      }
      const isSheetErrorVal = typeof sheetVal === "string" && sheetVal.trim().startsWith("#");
      const isSupaErrorVal = typeof supaVal === "string" && supaVal.trim().startsWith("#");
      const hasExplicitCashStaticOverride = Boolean(
        tabName === "Cash" &&
        supaNotes?.__cashStaticOverrideCells &&
        supaNotes.__cashStaticOverrideCells[`${r}:${c}`]
      );
      const isUnoverriddenCashCoreFormulaRow = Boolean(
        directRelationalProjection &&
        tabName === "Cash" &&
        CASH_FORMULA_CORE_EDITABLE_ROWS_.has(r + 1) &&
        !isSupaFormula &&
        !hasExplicitCashStaticOverride
      );
      const isCanonicalCashTemplateFormula =
        tabName === "Cash" &&
        isSheetFormula &&
        isCanonicalCashBlueprintFormula(sheetForm, r + 1) &&
        (!isSupaFormula || isCanonicalCashBlueprintFormula(supaForm, r + 1)) &&
        !hasExplicitCashStaticOverride;

      const isTextOnlyCell = isBridgeTextOnlyCell_(tabName, r, c);
      const eqOpts = isTextOnlyCell ? { strictText: true } : undefined;
      const isPureFormulaRecalcDrift =
        !isExternallyLinkedCell &&
        isSheetFormula &&
        String(sheetForm) === String(supaForm || "") &&
        (isSystemFormulaCell ||
          (!isExternalSheetFormula &&
            (areBridgeCellsEquivalent(sheetVal, supaVal, eqOpts) || (isSheetErrorVal && isSupaErrorVal))));

      const sheetFormulaUnmodified =
        areBridgeCellsEquivalent(sheetVal, baseVal, eqOpts) ||
        Boolean(sheetUnchanged && isSheetFormula && !isExternalSheetFormula);

      const didSupaEditFormula =
        isEditablePos &&
        isSupaFormula &&
        String(supaForm).trim() !== String(sheetForm || "").trim() &&
        (!areBridgeCellsEquivalent(supaVal, baseVal, eqOpts) ||
          !areBridgeCellsEquivalent(supaVal, sheetVal, eqOpts)) &&
        sheetFormulaUnmodified;

      const didSupaOverrideDefaultFormula =
        isEditablePos &&
        !isSupaFormula &&
        isOverridableJobCostingDefaultFormula_(tabName, c, sheetForm, isJobCosting) &&
        !areBridgeCellsEquivalent(supaVal, baseVal, eqOpts) &&
        areBridgeCellsEquivalent(sheetVal, baseVal, eqOpts);

      const isEomonthInvoiceDateReplacement =
        isEditablePos &&
        isSheetFormula &&
        !isSupaFormula &&
        !isExternalSheetFormula &&
        isOverridableInvoiceEomonthDateFormula_(tabName, c, sheetForm) &&
        String(supaVal ?? "").trim() !== "";

      const didSupaOverrideEditableFormula =
        isEditablePos &&
        isSheetFormula &&
        !isSupaFormula &&
        !isCanonicalCashTemplateFormula &&
        (isExternallyLinkedCell ||
          isAuthorizedFormulaOverride ||
          isAuthorizedReorderEditableFormulaCell ||
          isEomonthInvoiceDateReplacement ||
          (!isExternalSheetFormula &&
            !areBridgeCellsEquivalent(supaVal, baseVal, eqOpts) &&
            areBridgeCellsEquivalent(sheetVal, baseVal, eqOpts)));

      const isIdenticalFormulaNoOp = Boolean(
        isSheetFormula &&
        isSupaFormula &&
        !isExternalSheetFormula &&
        String(sheetForm || "").trim() === String(supaForm || "").trim()
      );

      const isIdenticalLocalFormulaRecalc =
        isEditablePos &&
        isSheetFormula &&
        isSupaFormula &&
        !isExternalSheetFormula &&
        String(sheetForm) === String(supaForm || "") &&
        areBridgeCellsEquivalent(sheetVal, baseVal, eqOpts);

      const isHarmlessTailFormulaDrift =
        isUnoccupiedTailTemplateRow &&
        areBridgeCellsEquivalent(sheetVal, supaVal, eqOpts) &&
        areBridgeCellsEquivalent(sheetVal, baseVal, eqOpts);

      const isHarmlessJobCostingTailDefault =
        isUnoccupiedTailTemplateRow &&
        isJobCosting &&
        (c === 10 || c === 16 || c === 17) &&
        !uRow[32] &&
        !uRow[33] &&
        !uRow[41] &&
        sheetVal === "" &&
        baseVal === "";

      const isHarmlessEmptySlotFormulaDrift = isHarmlessEmptySlotFormulaDrift_({
        tabName,
        r,
        c,
        baseVal,
        sheetVal,
        sheetForm,
        supaVal,
        supaForm,
        sRow,
        sfRow,
        eqOpts,
      });

      const budgetSalNameCol = isBudgetPerFyGrid ? (c >= 36 ? 35 : c >= 21 ? 20 : 0) : 0;
      const isHarmlessBudgetSalaryTemplateFormula =
        directRelationalProjection &&
        tabName === "Budget" &&
        r >= 57 &&
        r <= 111 &&
        c >= 6 &&
        !String(uRow[budgetSalNameCol] ?? "").trim() &&
        !String(sRow[budgetSalNameCol] ?? "").trim() &&
        isSheetFormula &&
        String(sheetVal ?? "").trim() === "" &&
        String(supaVal ?? "").trim() === "" &&
        areBridgeCellsEquivalent(sheetVal, baseVal, eqOpts);

      const isBrokenJcContractorDependency =
        tabName === "Confirmed" &&
        isJobCosting &&
        c === 10 &&
        isSheetFormula &&
        isOverridableJobCostingDefaultFormula_(tabName, c, sheetForm, true) &&
        !(typeof sfRow[12] === "string" && sfRow[12].trim().startsWith("=")) &&
        (sheetVal === 0 || sheetVal === "0" || sheetVal === "") &&
        (parseComparableNumber_(supaVal) ?? 0) > 0;

      const editableSheetFormulaNeedsPull =
        !isOutboundOnly &&
        isEditablePos &&
        isSheetFormula &&
        !isCanonicalCashTemplateFormula &&
        !isSheetErrorVal &&
        !isBrokenJcContractorDependency &&
        !didSupaEditFormula &&
        !didSupaOverrideDefaultFormula &&
        !didSupaOverrideEditableFormula &&
        !isIdenticalLocalFormulaRecalc &&
        !isHarmlessTailFormulaDrift &&
        !isHarmlessEmptySlotFormulaDrift &&
        !isHarmlessBudgetSalaryTemplateFormula &&
        (!areBridgeCellsEquivalent(sheetVal, supaVal, eqOpts) || String(sheetForm) !== String(supaForm || ""));

      const isBudgetSalaryRuleFormulaHeal =
        tabName === "Budget" &&
        r >= 57 &&
        r <= 111 &&
        c >= 6 &&
        !isSheetFormula &&
        isSupaFormula &&
        isBudgetSalaryTemplateFormula(supaForm) &&
        !/\$?(?:F|BT|BY)\d+/i.test(supaForm) &&
        typeof supaVal === "number" &&
        Number.isFinite(supaVal) &&
        areBridgeCellsEquivalent(supaVal, sheetVal, eqOpts) &&
        areBridgeCellsEquivalent(sheetVal, baseVal, eqOpts);

      const editableSheetClearedFormula =
        !isOutboundOnly &&
        isEditablePos &&
        !isSheetFormula &&
        isSupaFormula &&
        !isBudgetSalaryRuleFormulaHeal &&
        !didSupaEditFormula &&
        !isHarmlessTailFormulaDrift &&
        !isHarmlessEmptySlotFormulaDrift &&
        areBridgeCellsEquivalent(sheetVal, baseVal, eqOpts);

      const isCoercedSheetArtifact =
        isTextOnlyCell &&
        (isSheetCoercionOfExpectedText(sheetVal, baseVal) || isSheetCoercionOfExpectedText(sheetVal, supaVal));

      const isSheetTextCurrencyArtifact =
        !isTextOnlyCell &&
        !isSheetFormula &&
        !isSupaFormula &&
        typeof sheetVal === "string" &&
        /^[+-]?\s*[£$€]/.test(sheetVal.trim()) &&
        typeof supaVal === "number" &&
        Number.isFinite(supaVal) &&
        areBridgeCellsEquivalent(supaVal, sheetVal, eqOpts);

      const inChanged =
        !isCoercedSheetArtifact &&
        !isSheetTextCurrencyArtifact &&
        !isExternallyLinkedCell &&
        !isAuthorizedFormulaOverride &&
        !isAuthorizedReorderEditableFormulaCell &&
        !isEomonthInvoiceDateReplacement &&
        !isBrokenJcContractorDependency &&
        !didSupaEditFormula &&
        !isOutboundOnly &&
        isEditablePos &&
        (editableSheetFormulaNeedsPull ||
          editableSheetClearedFormula ||
          (!isPureFormulaRecalcDrift &&
            !isCanonicalCashTemplateFormula &&
            !sheetFormulaUnmodified));

      const unpulledHumanSheetEdit =
        !isCoercedSheetArtifact &&
        !isSheetTextCurrencyArtifact &&
        !isExternallyLinkedCell &&
        !isAuthorizedFormulaOverride &&
        !isAuthorizedReorderEditableFormulaCell &&
        !isEomonthInvoiceDateReplacement &&
        !didSupaEditFormula &&
        !allowInbound &&
        !BRIDGE_OUTBOUND_ONLY_SET.has(tabName) &&
        isEditablePos &&
        !isCanonicalCashTemplateFormula &&
        !sheetFormulaUnmodified &&
        areBridgeCellsEquivalent(supaVal, baseVal, eqOpts);

      const extNeedsSheetUpdate = Boolean(
        isExternallyLinkedCell &&
        !isSupaFormula &&
        (isSheetFormula || !areBridgeCellsEquivalent(supaVal, sheetVal, eqOpts))
      );

      const isOutboundBudgetDriftHeal =
        (tabName === "Budget" &&
          (isEditablePos || isBudgetEaRowWriteCandidate) &&
          !isPureFormulaRecalcDrift &&
          !isIdenticalFormulaNoOp &&
          !isHarmlessBudgetSalaryTemplateFormula &&
          !areBridgeCellsEquivalent(supaVal, sheetVal, eqOpts) &&
          (!isSheetFormula || isSupaFormula || isAuthorizedFormulaOverride)) ||
        (tabName === "Cash" &&
          isEditablePos &&
          !isUnoverriddenCashCoreFormulaRow &&
          !isCanonicalCashTemplateFormula &&
          !isPureFormulaRecalcDrift &&
          !isIdenticalFormulaNoOp &&
          !areBridgeCellsEquivalent(supaVal, sheetVal, eqOpts) &&
          (!isSheetFormula || isSupaFormula));

      const outChanged =
        isCoercedSheetArtifact ||
        isSheetTextCurrencyArtifact ||
        extNeedsSheetUpdate ||
        isBudgetSalaryRuleFormulaHeal ||
        isOutboundBudgetDriftHeal ||
        isMissingBudgetColFHealCandidate ||
        isAuthorizedFormulaOverride ||
        isAuthorizedReorderEditableFormulaCell ||
        isEomonthInvoiceDateReplacement ||
        (!isUnoverriddenCashCoreFormulaRow &&
          !isPureFormulaRecalcDrift &&
          !isIdenticalFormulaNoOp &&
          !unpulledHumanSheetEdit &&
          !isHarmlessJobCostingTailDefault &&
          !(
            isEditablePos &&
            isSheetFormula &&
            !didSupaEditFormula &&
            !didSupaOverrideDefaultFormula &&
            !didSupaOverrideEditableFormula
          ) &&
          (!areBridgeCellsEquivalent(supaVal, baseVal, eqOpts) ||
            isOutboundBudgetDriftHeal ||
            (effectiveForceHeal && !areBridgeCellsEquivalent(supaVal, sheetVal, eqOpts))));

      if (inChanged && outChanged) {
        if (areBridgeCellsEquivalent(sheetVal, supaVal, eqOpts)) {
          nextBaseRow[c] = sheetVal;
          continue;
        }
        // Conflict on the exact same cell -> human Google Sheet edit wins
        conflicts.push({
          tabName,
          cellA1: `${colIdx0ToLetter(c)}${r + 1}`,
          row0: r,
          col0: c,
          sheetVal,
          supaVal,
        });
        mergedValues[r][c] = sheetVal;
        mergedFormulas[r][c] =
          isSheetFormula && !isOverridableInvoiceEomonthDateFormula_(tabName, c, sheetForm)
            ? sheetForm
            : sheetVal;
        nextBaseRow[c] = sheetVal;
        inboundCellChanges.push({
          tabName,
          row0: r,
          col0: c,
          cellA1: `${colIdx0ToLetter(c)}${r + 1}`,
          from: supaVal,
          to: sheetVal,
          conflictWinner: "sheet",
        });
      } else if (inChanged) {
        mergedValues[r][c] = sheetVal;
        mergedFormulas[r][c] =
          isSheetFormula && !isOverridableInvoiceEomonthDateFormula_(tabName, c, sheetForm)
            ? sheetForm
            : sheetVal;
        nextBaseRow[c] = sheetVal;
        inboundCellChanges.push({
          tabName,
          row0: r,
          col0: c,
          cellA1: `${colIdx0ToLetter(c)}${r + 1}`,
          from:
            editableSheetFormulaNeedsPull && !areBridgeCellsEquivalent(supaVal, sheetVal, eqOpts)
              ? supaVal
              : baseVal,
          to: sheetVal,
        });
      } else if (outChanged) {
        const nextCandidate =
          typeof supaForm === "string" && supaForm.trim().startsWith("=") ? supaForm : supaVal;
        const allowed = isCellAllowedForOutboundBridgeWrite(tabName, r, c, sheetForm, nextCandidate, {
          isJobCosting,
          headerRow,
          deliveredTargetCoord,
          allowBudgetEaRowWrite: isBudgetEaRowWriteCandidate,
          allowOverrideEditableFormula:
            didSupaOverrideEditableFormula ||
            isExternallyLinkedCell ||
            isAuthorizedFormulaOverride ||
            isAuthorizedReorderEditableFormulaCell,
        });
        if (!allowed) {
          if (isSheetFormula) {
            formulaCellsProtectedCount++;
            mergedFormulas[r][c] = sheetForm;
          }
          // Keep Google Sheet formula cell intact in baseline
          nextBaseRow[c] = baseVal;
        } else {
          const isAllowedFormula =
            typeof supaForm === "string" && supaForm.trim().startsWith("=");
          outboundCellChanges.push({
            tabName,
            row0: r,
            col0: c,
            cellA1: `${colIdx0ToLetter(c)}${r + 1}`,
            from: sheetVal,
            to: isAllowedFormula ? supaForm : supaVal,
            isFormula: isAllowedFormula,
          });
          if (
            isAuthorizedFormulaOverride &&
            (formulaOverrideEntry?.jobId || formulaOverrideEntry?.source === "client_metadata")
          ) {
            consumedFormulaOverrides.push(
              formulaOverrideEntry.jobId
                ? {
                  jobId: formulaOverrideEntry.jobId,
                  key: formulaOverrideEntry.key,
                  tabName,
                  row0: r,
                  col0: c,
                  reason: "pushed",
                }
                : {
                  source: "client_metadata",
                  key: formulaOverrideEntry.key,
                  tabName,
                  row0: r,
                  col0: c,
                  reason: "pushed",
                }
            );
          }
          nextBaseRow[c] = applyOutboundToBaseline ? supaVal : baseVal;
        }
      } else {
        if (isCanonicalCashTemplateFormula || isPureFormulaRecalcDrift || isIdenticalFormulaNoOp) {
          if (isSheetFormula) mergedFormulas[r][c] = sheetForm;
          if (!isSheetErrorVal) {
            nextBaseRow[c] = sheetVal;
          } else {
            nextBaseRow[c] = baseVal;
          }
        } else {
          nextBaseRow[c] = baseVal;
        }
      }
    }

    const trimmedBase = trimRowTrailing_(nextBaseRow);
    nextBaselineValues.push(trimmedBase);
  }

  // 3-way Note diffing for note-bearing tabs
  const safeBaseNotes = supportsNotes ? cloneSafeNotes_(baselineNotes) : createSafeMap_();
  const safeSheetNotes = supportsNotes ? cloneSafeNotes_(sheetNotes) : createSafeMap_();
  const safeSupaNotes = supportsNotes ? cloneSafeNotes_(supaNotes) : createSafeMap_();
  const mergedNotes = cloneSafeNotes_(supaNotes);
  const nextBaselineNotes = supportsNotes ? createSafeMap_() : cloneSafeNotes_(baselineNotes);
  const inboundNoteChanges = [];
  const outboundNoteChanges = [];

  if (supportsNotes) {
    const allNoteKeys = new Set([
      ...Object.keys(safeBaseNotes),
      ...Object.keys(safeSheetNotes),
      ...Object.keys(safeSupaNotes),
    ]);
    for (const k of allNoteKeys) {
      const coords = parseNoteKey_(k);
      if (!coords) continue;
      // Preserve untouched notes outside fetched Sheet ranges (e.g. Confirmed/Pipeline cols A:AO)
      if (!isCoordWithinFetchedNoteBounds_(tabName, coords.r0, coords.c0, fetchedNoteBounds)) {
        if (safeSupaNotes[k]) nextBaselineNotes[k] = safeSupaNotes[k];
        continue;
      }
      if (
        directRelationalProjection &&
        !isCellInEditableBridgePosition(tabName, coords.r0, coords.c0, { isJobCosting, headerRow, deliveredTargetCoord })
      ) {
        if (safeBaseNotes[k]) nextBaselineNotes[k] = safeBaseNotes[k];
        continue;
      }
      // One-time note-bounds migration (v1 -> v2 -> v3): treat previously un-fetched note ranges as blank baseline so existing PMA notes push outbound without false deletions, while preserving genuine deletions when baseline already matches sheet
      const rawBaseNote = safeBaseNotes[k] || "";
      const sN = safeSheetNotes[k] || "";
      const uN = safeSupaNotes[k] || "";
      const isMigCoord =
        baselineNoteBoundsVersion < CURRENT_NOTE_BOUNDS_VERSION &&
        isNewlyAddedNoteCoordForMigration_(tabName, coords.r0, coords.c0, baselineNoteBoundsVersion);
      const bN =
        isMigCoord && (rawBaseNote === "" || (sN === "" && uN !== ""))
          ? ""
          : rawBaseNote;
      const unpulledNoteEdit =
        !allowInbound && !BRIDGE_OUTBOUND_ONLY_SET.has(tabName) && sN !== bN && uN === bN;
      const inNoteChanged = !isOutboundOnly && sN !== bN;
      const outNoteChanged =
        !unpulledNoteEdit &&
        (effectiveForceHeal || tabName === "Budget" || tabName === "Cash" ? uN !== bN || uN !== sN : uN !== bN);
      const cellA1 = `${colIdx0ToLetter(coords.c0)}${coords.r0 + 1}`;

      if (inNoteChanged && outNoteChanged) {
        if (sN === uN) {
          if (sN) nextBaselineNotes[k] = sN;
        } else {
          conflicts.push({ tabName, cellA1, row0: coords.r0, col0: coords.c0, isNote: true, sheetVal: sN, supaVal: uN });
          if (sN) mergedNotes[k] = sN;
          else delete mergedNotes[k];
          if (sN) nextBaselineNotes[k] = sN;
          inboundNoteChanges.push({ tabName, row0: coords.r0, col0: coords.c0, cellA1, from: uN, to: sN, conflictWinner: "sheet" });
        }
      } else if (inNoteChanged) {
        if (sN) mergedNotes[k] = sN;
        else delete mergedNotes[k];
        if (sN) nextBaselineNotes[k] = sN;
        inboundNoteChanges.push({ tabName, row0: coords.r0, col0: coords.c0, cellA1, from: bN, to: sN });
      } else if (outNoteChanged) {
        if (uN === sN) {
          const keptNote = applyOutboundToBaseline ? uN : bN;
          if (keptNote) nextBaselineNotes[k] = keptNote;
        } else {
          outboundNoteChanges.push({ tabName, row0: coords.r0, col0: coords.c0, cellA1, from: sN, to: uN });
          const keptNote = applyOutboundToBaseline ? uN : bN;
          if (keptNote) nextBaselineNotes[k] = keptNote;
        }
      } else if (bN) {
        nextBaselineNotes[k] = bN;
      }
    }
  }

  // Copy non-coordinate metadata keys from supaNotes (if any) back safely without touching __proto__
  if (supaNotes && typeof supaNotes === "object") {
    for (const [k, v] of Object.entries(supaNotes)) {
      if (k.startsWith("__") && !PROTOTYPE_KEYS.has(k) && k !== "__formulas_grid" && k !== "__compact_meta") {
        mergedNotes[k] = v;
      }
    }
  }

  return {
    tabName,
    mergedValues,
    mergedFormulas,
    mergedNotes,
    nextBaselineValues,
    nextBaselineNotes,
    inboundCellChanges,
    outboundCellChanges,
    inboundNoteChanges,
    outboundNoteChanges,
    conflicts,
    formulaCellsProtectedCount,
    consumedFormulaOverrides,
  };
}

const OUTGOINGS_MONTHLY_COL_SET_BRIDGE_ = new Set([
  ...Array.from({ length: 12 }, (_, i) => 6 + i),
  ...Array.from({ length: 12 }, (_, i) => 21 + i),
  ...Array.from({ length: 12 }, (_, i) => 36 + i),
]);

/**
 * Normalizes inbound `Outgoings` contractor / Making-up-CoS notes when a month-stamped
 * placeholder (`PLACE-EXP-Nov-26-...`, `UNRECON-GAP-Nov-26-...`, etc.) was copied from another
 * month column in Google Sheets, regenerating the ID and `Rec date` / `Pay date` for the
 * target column and contractor `Curr`/`Next` timing, and queueing the repaired note back to Sheets.
 */
export function normalizeInboundOutgoingsCopiedPlaceholders_(
  merge,
  {
    supaValues = [],
    sheetValues = [],
    wantsOutbound = false,
    effectiveMode = "live",
    nowDate = new Date(),
    randomFn = Math.random,
  } = {}
) {
  const inboundNotes = Array.isArray(merge?.inboundNoteChanges) ? merge.inboundNoteChanges : [];
  if (inboundNotes.length === 0) return { repairedCount: 0, repaired: [] };

  const repaired = [];
  for (const nChg of inboundNotes) {
    if (!nChg || !Number.isInteger(nChg.row0) || !Number.isInteger(nChg.col0)) continue;
    const { row0, col0 } = nChg;
    if (row0 < 12 || row0 > 110) continue;
    if (!OUTGOINGS_MONTHLY_COL_SET_BRIDGE_.has(col0)) continue;
    if (!nChg.to || typeof nChg.to !== "string" || !nChg.to.includes("{App ID:")) continue;

    const rawHeaderVal =
      merge.mergedValues?.[0]?.[col0] ?? supaValues?.[0]?.[col0] ?? sheetValues?.[0]?.[col0];
    const headerDate = parseOutgoingsHeaderMonthDate_(rawHeaderVal);
    if (!headerDate) continue;

    const rowVals = merge.mergedValues?.[row0] || supaValues?.[row0] || sheetValues?.[row0] || [];
    const contractorName = String(rowVals[0] ?? "").trim();
    const recTiming = String(rowVals[2] ?? "").trim() || "Curr";
    const payTiming = String(rowVals[3] ?? "").trim() || "Curr";

    const res = repairCrossMonthPlaceholderNote_(nChg.to, {
      headerDate,
      recTiming,
      payTiming,
      contractorName,
      nowDate,
      randomFn,
    });
    if (!res.changed) continue;

    const originalSheetNote = nChg.to;
    const coordKey = `${row0}:${col0}`;
    nChg.to = res.note;
    if (merge.mergedNotes && typeof merge.mergedNotes === "object") {
      merge.mergedNotes[coordKey] = res.note;
    }

    if (wantsOutbound && effectiveMode === "live") {
      if (!Array.isArray(merge.outboundNoteChanges)) merge.outboundNoteChanges = [];
      const existingOutIdx = merge.outboundNoteChanges.findIndex(
        (o) => o && o.row0 === row0 && o.col0 === col0
      );
      const outEntry = {
        tabName: "Outgoings",
        row0,
        col0,
        cellA1: nChg.cellA1,
        from: originalSheetNote,
        to: res.note,
      };
      if (existingOutIdx >= 0) merge.outboundNoteChanges[existingOutIdx] = outEntry;
      else merge.outboundNoteChanges.push(outEntry);

      if (merge.nextBaselineNotes && typeof merge.nextBaselineNotes === "object") {
        merge.nextBaselineNotes[coordKey] = res.note;
      }
    } else if (merge.nextBaselineNotes && typeof merge.nextBaselineNotes === "object") {
      merge.nextBaselineNotes[coordKey] = originalSheetNote;
    }

    repaired.push({
      row0,
      col0,
      cellA1: nChg.cellA1,
      contractorName,
      repairedIds: res.repairedIds,
    });
  }

  return { repairedCount: repaired.length, repaired };
}

const DATE_COL_INDICES_CONF_PIPE = new Set([3, 37, 38, 43, 50, 57, 76, 83, 90]);
const MONEY_COL_INDICES_CONF_PIPE = new Set([17, 32, 33, 41, 48, 55, 75, 82, 89]);
const SHORT_HEADER_MAP = [
  [/^revenue\b/i, "Revenue"],
  [/^direct costs\b/i, "Direct costs"],
  [/\bsent date\b|\bsend date\b/i, "Sent date"],
  [/\bstart date\b/i, "Start date"],
  [/\bend date\b/i, "End date"],
  [/likelihood/i, "Likelihood"],
  [/date added/i, "Date added"],
  [/crm id|deal id/i, "CRM ID"],
];

function getColumnFieldLabel_(tabName, col0, supaValues = [], sheetValues = [], isNote = false) {
  let hdr = "";
  const candidateRows =
    tabName === "Outgoings"
      ? [11, 0]
      : tabName === "Cash"
        ? [2, 0]
        : [0];
  for (const rIdx of candidateRows) {
    const raw = supaValues?.[rIdx]?.[col0] ?? sheetValues?.[rIdx]?.[col0] ?? "";
    if (raw !== "" && raw !== null && raw !== undefined) {
      hdr = raw;
      break;
    }
  }

  let label = "";
  if (typeof hdr === "number" && hdr >= 30000 && hdr <= 75000) {
    const d = toSheetDateFormat(hdr);
    const m = String(d || "").match(/^\d{1,2}-([A-Za-z]{3}-\d{2})$/);
    label = m ? m[1] : String(d || `Col ${colIdx0ToLetter(col0)}`);
  } else {
    const clean = String(hdr || "").replace(/\s+/g, " ").trim();
    if (clean) {
      const matched = SHORT_HEADER_MAP.find(([rx]) => rx.test(clean));
      label = matched ? matched[1] : clean.length > 26 ? `${clean.slice(0, 24).trimEnd()}…` : clean;
    } else {
      label = `Col ${colIdx0ToLetter(col0)}`;
    }
  }
  return isNote ? `${label} (note)` : label;
}

function getRowContextLabel_(tabName, row0, supaValues = [], sheetValues = []) {
  const sRow = Array.isArray(supaValues?.[row0]) ? supaValues[row0] : [];
  const gRow = Array.isArray(sheetValues?.[row0]) ? sheetValues[row0] : [];
  if (tabName === "Confirmed" || tabName === "Pipeline") {
    const client = String(sRow[0] || gRow[0] || "").trim();
    const job = String(sRow[1] || gRow[1] || "").trim();
    if (client && job) return `Row ${row0 + 1} (${client} — ${job})`;
    if (client || job) return `Row ${row0 + 1} (${client || job})`;
    return `Row ${row0 + 1}`;
  }
  if (
    tabName === "Outgoings" ||
    tabName === "Salaries" ||
    tabName === "Budget" ||
    tabName === "NBtoFind"
  ) {
    for (let c = 0; c <= 4; c++) {
      const v = String(sRow[c] || gRow[c] || "").trim();
      if (v && Number.isNaN(Number(v))) {
        return `Row ${row0 + 1} (${v.length > 34 ? `${v.slice(0, 32)}…` : v})`;
      }
    }
    return `Row ${row0 + 1}`;
  }
  if (tabName === "Cash") {
    const lbl = String(sRow[1] || gRow[1] || sRow[0] || gRow[0] || "").trim();
    return lbl ? `Row ${row0 + 1} (${lbl})` : `Row ${row0 + 1}`;
  }
  if (tabName === "KeyInfo") {
    const lbl = String(sRow[0] || gRow[0] || "").trim();
    return lbl ? `Row ${row0 + 1} (${lbl})` : `Row ${row0 + 1}`;
  }
  if (tabName === "Performance") {
    if (row0 === 1) return "Row 2 (Month status)";
    for (let c = 0; c <= 4; c++) {
      const v = String(sRow[c] || gRow[c] || "").trim();
      if (v && Number.isNaN(Number(v))) {
        return `Row ${row0 + 1} (${v.length > 34 ? `${v.slice(0, 32)}…` : v})`;
      }
    }
    return `Row ${row0 + 1}`;
  }
  return `Row ${row0 + 1}`;
}

function formatHumanDiffVal_(val, { tabName, col0, row0 = null, fieldLabel = "", isNote = false } = {}) {
  if (val === "" || val === null || val === undefined) return "blank";

  const isConfPipe = tabName === "Confirmed" || tabName === "Pipeline";
  if (
    (isConfPipe && col0 === 39) ||
    /likelihood/i.test(fieldLabel) ||
    (tabName === "Outgoings" && col0 === 4 && isOutgoingsDeliveryPctRow0_(row0))
  ) {
    const num = typeof val === "number" ? val : Number(val);
    if (Number.isFinite(num) && num >= 0 && num <= 1) {
      return `${Math.round(num * 100)}%`;
    }
  }

  if ((isConfPipe && DATE_COL_INDICES_CONF_PIPE.has(col0)) || /date/i.test(fieldLabel)) {
    if (typeof val === "number" && val >= 25000 && val <= 80000) {
      return toSheetDateFormat(val);
    }
  }

  const isMoneyCol =
    (isConfPipe && MONEY_COL_INDICES_CONF_PIPE.has(col0)) ||
    ((tabName === "Outgoings" ||
      tabName === "Budget" ||
      tabName === "Salaries" ||
      tabName === "NBtoFind") &&
      col0 >= 6) ||
    (tabName === "Cash" && col0 >= 2);
  if (!isNote && isMoneyCol && typeof val === "number" && Number.isFinite(val)) {
    const sign = val < 0 ? "-" : "";
    const abs = Math.abs(val);
    return `${sign}£${abs.toLocaleString("en-GB", {
      minimumFractionDigits: Number.isInteger(abs) ? 0 : 2,
      maximumFractionDigits: 2,
    })}`;
  }

  const s = String(val).replace(/\s+/g, " ").trim();
  if (!s) return "blank";
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(s)) {
    return `${s.slice(0, 8)}…`;
  }
  if (s.length > 36) {
    return `${s.slice(0, 34).trimEnd()}…`;
  }
  return s;
}

/**
 * Formats raw cell/note bridge diffs into grouped, human-readable per-row
 * summaries (translating column letters, Excel serial dates, likelihoods, and GBP amounts).
 */
export function buildHumanReadableBridgeRows(diffs = [], tabGridsMap = {}, directionLabel = "Supabase → Sheet", maxRows = 10) {
  if (!Array.isArray(diffs) || diffs.length === 0) {
    return { totalRowsChanged: 0, items: [] };
  }

  const rowGroups = new Map();
  for (const d of diffs) {
    if (!d || !d.tabName || !Number.isInteger(d.row0) || !Number.isInteger(d.col0)) continue;
    const gKey = `${d.tabName}::${d.row0}`;
    if (!rowGroups.has(gKey)) {
      rowGroups.set(gKey, { tabName: d.tabName, row0: d.row0, diffs: [] });
    }
    rowGroups.get(gKey).diffs.push(d);
  }

  const items = [];
  for (const group of rowGroups.values()) {
    if (items.length >= maxRows) break;
    const grids = tabGridsMap?.[group.tabName] || {};
    const supaValues = grids.supaValues || [];
    const sheetValues = grids.sheetValues || [];
    const rowLabel = getRowContextLabel_(group.tabName, group.row0, supaValues, sheetValues);

    const enriched = group.diffs.map((d) => {
      const isNote = d.isNote !== undefined ? Boolean(d.isNote) : d.from === undefined && d.to === undefined ? false : false;
      const fieldLabel = getColumnFieldLabel_(group.tabName, d.col0, supaValues, sheetValues, isNote);
      const isCrmId = (group.tabName === "Confirmed" || group.tabName === "Pipeline") && d.col0 === 2;
      return {
        d,
        fieldLabel,
        isNote,
        isCrmId,
      };
    });

    enriched.sort((a, b) => {
      if (a.isCrmId !== b.isCrmId) return a.isCrmId ? 1 : -1;
      return a.d.col0 - b.d.col0;
    });

    const shown = enriched.slice(0, 5).map(({ d, fieldLabel, isNote }) => {
      const fromStr = formatHumanDiffVal_(d.from, { tabName: group.tabName, col0: d.col0, row0: d.row0, fieldLabel, isNote });
      const toStr = formatHumanDiffVal_(d.to, { tabName: group.tabName, col0: d.col0, row0: d.row0, fieldLabel, isNote });
      return `${fieldLabel}: ${fromStr} → ${toStr}`;
    });

    items.push({
      directionLabel,
      tab: group.tabName,
      rowLabel,
      changesText: shown.join(", "),
      moreCount: Math.max(0, enriched.length - 5),
    });
  }

  return {
    totalRowsChanged: rowGroups.size,
    items,
  };
}

/**
 * Mirrors Outgoings outbound note updates into OutgNotes!A1:AV111 with the exact
 * formula escaping used in client-GAS-scripts/Code.gs (line 575), leaving parser
 * columns OutgNotes!CH:HG completely untouched.
 */
export function buildOutboundOutgoingsCategoryFormattingRequests({
  sheetId,
  outboundCellChanges = [],
  headerRowNums = null,
  maxRowCount = null,
} = {}) {
  if (!Number.isInteger(sheetId) || !Array.isArray(outboundCellChanges) || outboundCellChanges.length === 0) {
    return [];
  }
  const touchedRows0 = new Set();
  for (const ch of outboundCellChanges) {
    if (!ch || ch.col0 !== 0 || !Number.isInteger(ch.row0)) continue;
    if (ch.row0 < 12 || ch.row0 > 109) continue;
    if (Number.isInteger(maxRowCount) && ch.row0 >= maxRowCount) continue;
    touchedRows0.add(ch.row0);
  }
  if (touchedRows0.size === 0) return [];
  const headerSet = headerRowNums instanceof Set ? headerRowNums : new Set();
  const requests = [];
  for (const row0 of [...touchedRows0].sort((a, b) => a - b)) {
    requests.push({
      repeatCell: {
        range: {
          sheetId,
          startRowIndex: row0,
          endRowIndex: row0 + 1,
          startColumnIndex: 0,
          endColumnIndex: 1,
        },
        cell: {
          userEnteredFormat: {
            textFormat: {
              bold: headerSet.has(row0 + 1),
            },
          },
        },
        fields: "userEnteredFormat.textFormat.bold",
      },
    });
  }
  return requests;
}

/**
 * Builds coalesced `repeatCell` PERCENT (`0%`) formatting requests for `Outgoings` Col E
 * delivery % rows written outbound or detected with non-PERCENT numeric formatting on the sheet.
 */
export function buildOutboundOutgoingsDeliveryPctFormattingRequests({
  sheetId,
  outboundCellChanges = [],
  existingPercentRowNums = null,
  nonPercentRowNumsToHeal = null,
  maxRowCount = null,
} = {}) {
  if (!Number.isInteger(sheetId)) return [];
  const existingPctSet = existingPercentRowNums instanceof Set ? existingPercentRowNums : null;
  const rows0ToFormat = new Set();
  const clearedOrNonPctRows0 = new Set();

  for (const ch of outboundCellChanges || []) {
    if (!ch || ch.col0 !== 4 || !Number.isInteger(ch.row0) || !isOutgoingsDeliveryPctRow0_(ch.row0)) continue;
    if (Number.isInteger(maxRowCount) && ch.row0 >= maxRowCount) continue;
    const to = ch.to;
    const isFormula = Boolean(ch.isFormula) || (typeof to === "string" && to.trim().startsWith("="));
    const isNumeric = typeof to === "number" && Number.isFinite(to) && to >= 0 && to <= 1;
    const trimmed = typeof to === "string" ? to.trim() : "";
    const isPctOrNumStr =
      typeof to === "string" &&
      trimmed !== "" &&
      (/^\d+(?:\.\d+)?%$/.test(trimmed) ||
        (/^\d+(?:\.\d+)?$/.test(trimmed) && Number(trimmed) >= 0 && Number(trimmed) <= 1));
    if (!isFormula && !isNumeric && !isPctOrNumStr) {
      clearedOrNonPctRows0.add(ch.row0);
      continue;
    }
    if (existingPctSet && existingPctSet.has(ch.row0 + 1)) continue;
    rows0ToFormat.add(ch.row0);
  }

  for (const row1 of nonPercentRowNumsToHeal || []) {
    const r0 = Number(row1) - 1;
    if (!isOutgoingsDeliveryPctRow0_(r0)) continue;
    if (Number.isInteger(maxRowCount) && r0 >= maxRowCount) continue;
    if (clearedOrNonPctRows0.has(r0)) continue;
    if (existingPctSet && existingPctSet.has(r0 + 1)) continue;
    rows0ToFormat.add(r0);
  }

  if (rows0ToFormat.size === 0) return [];
  const sortedRows0 = [...rows0ToFormat].sort((a, b) => a - b);
  const requests = [];
  let runStart = sortedRows0[0];
  let runEnd = sortedRows0[0] + 1;
  for (let i = 1; i <= sortedRows0.length; i++) {
    const r0 = sortedRows0[i];
    if (r0 === runEnd) {
      runEnd++;
      continue;
    }
    requests.push({
      repeatCell: {
        range: {
          sheetId,
          startRowIndex: runStart,
          endRowIndex: runEnd,
          startColumnIndex: 4,
          endColumnIndex: 5,
        },
        cell: {
          userEnteredFormat: {
            numberFormat: { type: "PERCENT", pattern: "0%" },
          },
        },
        fields: "userEnteredFormat.numberFormat",
      },
    });
    if (i < sortedRows0.length) {
      runStart = r0;
      runEnd = r0 + 1;
    }
  }
  return requests;
}

export function buildOutgNotesMirrorUpdates(outboundOutgoingsNoteChanges = [], currentOutgNotesValues = []) {
  const cellChanges = [];
  for (const ch of outboundOutgoingsNoteChanges) {
    if (!ch || !Number.isInteger(ch.row0) || !Number.isInteger(ch.col0)) continue;
    if (ch.row0 < 0 || ch.row0 > 110 || ch.col0 < 0 || ch.col0 > 47) continue;
    const rawNote = String(ch.to ?? "");
    const curVal = String(currentOutgNotesValues?.[ch.row0]?.[ch.col0] ?? "");
    if (rawNote !== curVal) {
      cellChanges.push({
        tabName: "OutgNotes",
        row0: ch.row0,
        col0: ch.col0,
        cellA1: `${colIdx0ToLetter(ch.col0)}${ch.row0 + 1}`,
        from: curVal,
        to: rawNote,
        isFormula: false,
      });
    }
  }
  return coalesceRowChangesToBatchRanges("OutgNotes", cellChanges);
}

/**
 * Builds idempotent Google Sheet formula updates for `Outgoings!R6:R7`
 * (`Total salary cost - delivery` / `non-delivery`) so bridged Client Sheets
 * subtract any net employer cost carried on `Employee commissions*` rows inside
 * `Outgoings` `R125:R226` (already included in `Other expenses` `R227`/`R228`).
 *
 * Returns only the 12-month contiguous FY bands (`G6:R7`, `V6:AG7`, `AK6:AV7`)
 * where at least one of the 24 cells differs from `currentOutgoingsFormulas`.
 */
export function buildOutboundEmployeeCommissionSalaryRowFormulaRanges(currentOutgoingsFormulas = []) {
  const bands = [
    { startM: 0, range: "'Outgoings'!G6:R7" },
    { startM: 12, range: "'Outgoings'!V6:AG7" },
    { startM: 24, range: "'Outgoings'!AK6:AV7" },
  ];
  const curR6 = Array.isArray(currentOutgoingsFormulas?.[5]) ? currentOutgoingsFormulas[5] : [];
  const curR7 = Array.isArray(currentOutgoingsFormulas?.[6]) ? currentOutgoingsFormulas[6] : [];
  const updates = [];

  for (const band of bands) {
    const nextR6 = [];
    const nextR7 = [];
    let bandDiffers = false;

    for (let offset = 0; offset < 12; offset++) {
      const m = band.startM + offset;
      const outColIdx = colIdxForMonth36(m);
      const outCol = colIdx0ToLetter(outColIdx);
      const salCol = colIdx0ToLetter(11 + m * 7);
      const empMatchExpr = `IF(REGEXMATCH(""&$A$125:$A$226,"(?i)^Employee commissions(\\s*\\((non-delivery|delivery)\\))?$"),1,0)`;
      const f6 =
        `=IF(KeyInfo!$B$16="No",` +
        `Salaries!$${salCol}$60-N(${outCol}238)-SUMPRODUCT((${outCol}$125:${outCol}$226)*${empMatchExpr}),` +
        `Salaries!$${salCol}$62-N(${outCol}238)*IFERROR(Salaries!$${salCol}$62/(Salaries!$${salCol}$62+Salaries!$${salCol}$63),1)-SUMPRODUCT((${outCol}$125:${outCol}$226)*($E$125:$E$226)*${empMatchExpr}))`;
      const f7 =
        `=IF(KeyInfo!$B$16="No","",` +
        `Salaries!$${salCol}$63-N(${outCol}238)*(1-IFERROR(Salaries!$${salCol}$62/(Salaries!$${salCol}$62+Salaries!$${salCol}$63),1))-SUMPRODUCT((${outCol}$125:${outCol}$226)*(1-$E$125:$E$226)*${empMatchExpr}))`;

      nextR6.push(f6);
      nextR7.push(f7);
      if (String(curR6[outColIdx] || "").trim() !== f6 || String(curR7[outColIdx] || "").trim() !== f7) {
        bandDiffers = true;
      }
    }

    if (bandDiffers) {
      updates.push({
        range: band.range,
        values: [nextR6, nextR7],
      });
    }
  }

  return updates;
}

function buildUpdateCellsNoteRequests_(gid, noteChanges = []) {
  if (gid === null || gid === undefined || !Array.isArray(noteChanges) || noteChanges.length === 0) {
    return [];
  }
  const byRow = new Map();
  for (const n of noteChanges) {
    if (!n || !Number.isInteger(n.row0) || !Number.isInteger(n.col0)) continue;
    if (!byRow.has(n.row0)) byRow.set(n.row0, []);
    byRow.get(n.row0).push(n);
  }
  const requests = [];
  const sortedRows = [...byRow.keys()].sort((a, b) => a - b);
  for (const r0 of sortedRows) {
    const rowItems = byRow.get(r0).sort((a, b) => a.col0 - b.col0);
    let runStartCol = null;
    let runEndCol = null;
    let runNotes = [];
    const flushRun = () => {
      if (runStartCol === null) return;
      requests.push({
        updateCells: {
          range: {
            sheetId: gid,
            startRowIndex: r0,
            endRowIndex: r0 + 1,
            startColumnIndex: runStartCol,
            endColumnIndex: runEndCol,
          },
          rows: [{ values: runNotes.map((txt) => ({ note: txt })) }],
          fields: "note",
        },
      });
      runStartCol = null;
      runEndCol = null;
      runNotes = [];
    };
    for (const item of rowItems) {
      const txt = String(item.to ?? "");
      if (runStartCol === null) {
        runStartCol = item.col0;
        runEndCol = item.col0 + 1;
        runNotes = [txt];
      } else if (item.col0 === runEndCol) {
        runEndCol = item.col0 + 1;
        runNotes.push(txt);
      } else {
        flushRun();
        runStartCol = item.col0;
        runEndCol = item.col0 + 1;
        runNotes = [txt];
      }
    }
    flushRun();
  }
  return requests;
}

async function fetchDriveVersionMeta_(rawDrive, spreadsheetId) {
  const resp = await withRetry(() =>
    rawDrive.files.get({
      fileId: spreadsheetId,
      fields: "version,modifiedTime,lastModifyingUser(emailAddress,displayName)",
      supportsAllDrives: true,
    })
  );
  const d = resp?.data || {};
  return {
    version: d.version !== undefined && d.version !== null ? String(d.version) : "",
    modifiedTime: String(d.modifiedTime || ""),
    lastModifyingEmail: String(d.lastModifyingUser?.emailAddress || "").trim().toLowerCase(),
    lastModifyingName: String(d.lastModifyingUser?.displayName || "").trim(),
  };
}

export async function loadBaselineRecord_(supabase, ctx, retryOpts = {}) {
  if (!supabase || !ctx?.clientName) return { driveVersion: "", updatedAt: null, tabs: createSafeMap_() };

  let baselinePayload = null;
  let updatedAt = null;
  const dedicatedReady = ctx.clientId ? await isSheetBridgeBaselinesTableReady_(supabase, retryOpts) : false;

  if (ctx.clientId && dedicatedReady) {
    const { data: dedData, error: dedErr } = await withSupabaseBaselineRetry_(
      () =>
        supabase
          .from("pulse_sheet_bridge_baselines")
          .select("drive_version, note_bounds_version, tabs, updated_at")
          .eq("client_id", ctx.clientId)
          .maybeSingle(),
      `pulse_sheet_bridge_baselines read (${ctx.clientName})`,
      retryOpts
    );
    if (!dedErr && dedData && typeof dedData.tabs === "object" && dedData.tabs !== null) {
      baselinePayload = {
        driveVersion: dedData.drive_version || "",
        noteBoundsVersion: dedData.note_bounds_version || CURRENT_NOTE_BOUNDS_VERSION,
        tabs: dedData.tabs,
        updatedAt: dedData.updated_at || null,
      };
      updatedAt = dedData.updated_at || null;
    } else if (dedErr) {
      if (!isMissingRelationErr_(dedErr)) {
        throw new Error(`pulse_sheet_bridge_baselines read failed (${ctx.clientName}): ${dedErr.message}`);
      }
      _baselinesTableCache = { checkedAt: Date.now(), ready: false };
    }
  }

  const ng = baselinePayload && typeof baselinePayload === "object" ? baselinePayload : {};
  const topNoteBoundsVer = Number(ng.noteBoundsVersion || 1);
  const tabsOut = createSafeMap_();
  if (ng.tabs && typeof ng.tabs === "object") {
    for (const [k, v] of Object.entries(ng.tabs)) {
      if (PROTOTYPE_KEYS.has(k) || k.startsWith("__") || !v || typeof v !== "object") continue;
      tabsOut[k] = {
        values: Array.isArray(v.values) ? v.values : [],
        notes: cloneSafeNotes_(v.notes),
        noteBoundsVersion: Number(v.noteBoundsVersion || topNoteBoundsVer),
      };
    }
  }
  const pendingStructuralOps = Array.isArray(ng.tabs?.[STRUCT_OPS_BASELINE_KEY])
    ? ng.tabs[STRUCT_OPS_BASELINE_KEY]
    : [];
  const executedStructOpIds = Array.isArray(ng.tabs?.[EXECUTED_STRUCT_IDS_BASELINE_KEY])
    ? ng.tabs[EXECUTED_STRUCT_IDS_BASELINE_KEY]
    : [];
  return {
    driveVersion: String(ng.driveVersion || ""),
    updatedAt: ng.updatedAt || updatedAt || null,
    noteBoundsVersion: topNoteBoundsVer,
    tabs: tabsOut,
    pendingStructuralOps,
    executedStructOpIds,
  };
}

export async function saveBaselineRecord_(
  supabase,
  ctx,
  {
    driveVersion = "",
    tabs = {},
    noteBoundsVersion = CURRENT_NOTE_BOUNDS_VERSION,
    pendingStructuralOps = undefined,
    executedStructOpIds = undefined,
  },
  retryOpts = {}
) {
  if (!supabase || !ctx?.clientName) return;
  const compactedTabs = createSafeMap_();
  for (const [tName, tObj] of Object.entries(tabs || {})) {
    if (PROTOTYPE_KEYS.has(tName) || tName.startsWith("__") || !tObj) continue;
    const compacted = compactBaselineTab_(tObj.values || [], tObj.notes || {});
    compacted.noteBoundsVersion = Number(tObj.noteBoundsVersion || noteBoundsVersion || CURRENT_NOTE_BOUNDS_VERSION);
    compactedTabs[tName] = compacted;
  }

  const nowIso = new Date().toISOString();
  const cleanDriveVer = String(driveVersion || "");
  const cleanBoundsVer = Number(noteBoundsVersion || CURRENT_NOTE_BOUNDS_VERSION);

  if (ctx.clientId && (await isSheetBridgeBaselinesTableReady_(supabase, retryOpts))) {
    let finalPendingOps = pendingStructuralOps;
    let finalExecutedIds = executedStructOpIds;
    if (finalPendingOps === undefined || finalExecutedIds === undefined) {
      let existingRow = null;
      try {
        const res = await supabase
          .from("pulse_sheet_bridge_baselines")
          .select("tabs")
          .eq("client_id", ctx.clientId)
          .maybeSingle();
        existingRow = res?.data || null;
      } catch {
        existingRow = null;
      }
      const existingTabs = existingRow?.tabs && typeof existingRow.tabs === "object" ? existingRow.tabs : {};
      if (finalPendingOps === undefined && Array.isArray(existingTabs[STRUCT_OPS_BASELINE_KEY])) {
        finalPendingOps = existingTabs[STRUCT_OPS_BASELINE_KEY];
      }
      if (finalExecutedIds === undefined && Array.isArray(existingTabs[EXECUTED_STRUCT_IDS_BASELINE_KEY])) {
        finalExecutedIds = existingTabs[EXECUTED_STRUCT_IDS_BASELINE_KEY];
      }
    }
    if (Array.isArray(finalPendingOps) && finalPendingOps.length > 0) {
      compactedTabs[STRUCT_OPS_BASELINE_KEY] = finalPendingOps.slice(-STRUCT_OPS_MAX_QUEUE);
    }
    if (Array.isArray(finalExecutedIds) && finalExecutedIds.length > 0) {
      compactedTabs[EXECUTED_STRUCT_IDS_BASELINE_KEY] = finalExecutedIds.slice(-EXECUTED_STRUCT_IDS_LIMIT);
    }

    const { error: dedErr } = await withSupabaseBaselineRetry_(
      () =>
        supabase
          .from("pulse_sheet_bridge_baselines")
          .upsert(
            {
              client_id: ctx.clientId,
              client_name: ctx.clientName,
              drive_version: cleanDriveVer,
              note_bounds_version: cleanBoundsVer,
              tabs: compactedTabs,
              updated_at: nowIso,
            },
            { onConflict: "client_id" }
          ),
      `pulse_sheet_bridge_baselines upsert (${ctx.clientName})`,
      retryOpts
    );
    if (!dedErr) {
      return;
    }
    if (!isMissingRelationErr_(dedErr)) {
      throw new Error(`pulse_sheet_bridge_baselines upsert failed: ${dedErr.message}`);
    }
    _baselinesTableCache = { checkedAt: Date.now(), ready: false };
  }

  throw new Error(`pulse_sheet_bridge_baselines table is unavailable for "${ctx.clientName}".`);
}

/**
 * Bounds arbitrary diff field values (`from` / `to`) stored inside `sheet_bridge_state.recentLogs`
 * so wide cells (e.g. JSON blobs or long formula strings) never bloat `clients.metadata`.
 */
export function truncateBridgeLogValue_(val, maxLen = 160) {
  if (val === null || val === undefined || typeof val === "number" || typeof val === "boolean") {
    return val;
  }
  const str = typeof val === "string" ? val : JSON.stringify(val);
  if (typeof str !== "string") return val;
  if (str.length <= maxLen) return str;
  const keep = Math.max(20, maxLen - 20);
  return `${str.slice(0, keep)}… [${str.length} chars]`;
}

/**
 * Sanitizes both new and historical `sheet_bridge_state.recentLogs` entries so oversized
 * `sampleDiffs` / `readableRows` strings self-heal automatically on the next bridge write.
 */
export function sanitizeBridgeLogEntry_(entry) {
  if (!entry || typeof entry !== "object") return entry;
  const next = { ...entry };
  if (Array.isArray(entry.sampleDiffs)) {
    next.sampleDiffs = entry.sampleDiffs.slice(0, 20).map((d) => {
      if (!d || typeof d !== "object") return d;
      return {
        ...d,
        from: truncateBridgeLogValue_(d.from, 160),
        to: truncateBridgeLogValue_(d.to, 160),
      };
    });
  }
  if (Array.isArray(entry.readableRows)) {
    next.readableRows = entry.readableRows.slice(0, 12).map((row) => {
      if (!row || typeof row !== "object") return row;
      return {
        ...row,
        ...(row.rowLabel !== undefined ? { rowLabel: truncateBridgeLogValue_(row.rowLabel, 160) } : {}),
        ...(row.changesText !== undefined ? { changesText: truncateBridgeLogValue_(row.changesText, 240) } : {}),
      };
    });
  }
  return next;
}

export async function updateClientBridgeState_(supabase, clientName, patchState = {}, newLogEntry = null, overrideMode = undefined) {
  if (!supabase || !clientName) return null;
  const { data: curRow } = await supabase
    .from("clients")
    .select("id, metadata")
    .eq("client_name", clientName)
    .maybeSingle();
  if (!curRow) return null;

  const curMeta = curRow.metadata && typeof curRow.metadata === "object" ? { ...curRow.metadata } : {};
  const curState =
    curMeta.sheet_bridge_state && typeof curMeta.sheet_bridge_state === "object"
      ? { ...curMeta.sheet_bridge_state }
      : {};

  const existingLogs = (Array.isArray(curState.recentLogs) ? curState.recentLogs : [])
    .slice(0, RECENT_LOG_LIMIT)
    .map((entry) => sanitizeBridgeLogEntry_(entry));
  let nextLogs = existingLogs;
  if (newLogEntry) {
    nextLogs = [sanitizeBridgeLogEntry_(newLogEntry), ...existingLogs].slice(0, RECENT_LOG_LIMIT);
  }

  const nextState = {
    ...curState,
    ...patchState,
    recentLogs: nextLogs,
  };
  const nextMeta = {
    ...curMeta,
    sheet_bridge_state: nextState,
  };
  if (overrideMode !== undefined) {
    nextMeta.sheet_bridge_mode = overrideMode;
  }

  await supabase
    .from("clients")
    .update({ metadata: nextMeta, updated_at: new Date().toISOString() })
    .eq("id", curRow.id);

  invalidateSheetContextCache();
  return nextMeta;
}

export function findLastActiveJobRowCount_(grid = []) {
  if (!Array.isArray(grid) || grid.length === 0) return 0;
  for (let i = grid.length - 1; i >= 0; i--) {
    const r = grid[i];
    if (!r) continue;
    // Skip bottom summary/totals row (around row 1000 or row 5002 where A/B/C job metadata are empty)
    if (i >= 350 && !r[0] && !r[1] && !r[2]) continue;
    if (r[0] || r[1] || r[2] || r[17] || r[32] || r[33] || r[41] || r[42] || r[48] || r[55] || r[75] || r[82] || r[89]) {
      return i + 1;
    }
  }
  return 0;
}

export async function fetchRealSheetTabsAndNotes_(
  rawSheets,
  spreadsheetId,
  tabNames,
  { minRowHorizonByTab = {} } = {}
) {
  const uniqueTabs = [...new Set(tabNames)].filter(Boolean);
  const probeConfigs = [];
  if (uniqueTabs.includes("Confirmed")) {
    probeConfigs.push(
      { tab: "Confirmed", kind: "main", range: "Confirmed!A1:C25000" },
      { tab: "Confirmed", kind: "slot", range: "Confirmed!AP1:AQ25000" },
      { tab: "Confirmed", kind: "slot", range: "Confirmed!BX1:BY25000" }
    );
  }
  if (uniqueTabs.includes("Pipeline")) {
    probeConfigs.push(
      { tab: "Pipeline", kind: "main", range: "Pipeline!A1:C10000" },
      { tab: "Pipeline", kind: "slot", range: "Pipeline!AP1:AQ10000" }
    );
  }

  const [metaResp, probeResp] = await Promise.all([
    withRetry(() =>
      rawSheets.spreadsheets.get({
        spreadsheetId,
        fields: "sheets(properties(sheetId,title,gridProperties(rowCount,columnCount)))",
      })
    ),
    probeConfigs.length > 0
      ? withRetry(() =>
        rawSheets.spreadsheets.values.batchGet({
          spreadsheetId,
          ranges: probeConfigs.map((p) => p.range),
          valueRenderOption: "UNFORMATTED_VALUE",
        })
      ).catch(() => null)
      : Promise.resolve(null),
  ]);

  const sheetPropsByTitle = createSafeMap_();
  for (const s of metaResp?.data?.sheets || []) {
    const title = s?.properties?.title;
    if (title && !PROTOTYPE_KEYS.has(title)) {
      sheetPropsByTitle[title] = {
        sheetId: s.properties.sheetId,
        rowCount: Number(s.properties?.gridProperties?.rowCount || 1000),
        columnCount: Number(s.properties?.gridProperties?.columnCount || 120),
      };
    }
  }

  const probedLastByTab = createSafeMap_();
  if (probeResp?.data?.valueRanges) {
    const mainRowsByTab = createSafeMap_();
    probeConfigs.forEach((cfg, idx) => {
      if (cfg.kind === "main") {
        mainRowsByTab[cfg.tab] = probeResp.data.valueRanges[idx]?.values || [];
      }
    });
    probeConfigs.forEach((cfg, idx) => {
      const vals = probeResp.data.valueRanges[idx]?.values || [];
      const mainVals = mainRowsByTab[cfg.tab] || [];
      for (let i = vals.length - 1; i >= 0; i--) {
        const r = vals[i];
        if (!r || (!r[0] && !r[1] && !r[2])) continue;
        const mRow = mainVals[i] || [];
        if (i >= 350 && !mRow[0] && !mRow[1] && !mRow[2]) continue;
        probedLastByTab[cfg.tab] = Math.max(probedLastByTab[cfg.tab] || 0, i + 1);
        break;
      }
    });
  }

  const existingTabs = uniqueTabs.filter((t) => Boolean(sheetPropsByTitle[t]));
  const resultByTab = createSafeMap_();
  const boundedLimitByTab = createSafeMap_();
  const fetchRangeByTab = createSafeMap_();

  for (const tName of existingTabs) {
    if (tName === "Confirmed" || tName === "Pipeline") {
      const sheetRowCount = sheetPropsByTitle[tName].rowCount;
      const defaultFloor = tName === "Confirmed" ? 340 : 150;
      const boundedMaxRow = Math.min(
        sheetRowCount,
        Math.max(probedLastByTab[tName] || 0, Number(minRowHorizonByTab?.[tName] || 0), defaultFloor) + 30
      );
      boundedLimitByTab[tName] = boundedMaxRow;
      fetchRangeByTab[tName] = `'${tName}'!A1:DF${boundedMaxRow}`;
    } else {
      boundedLimitByTab[tName] = null;
      fetchRangeByTab[tName] = `'${tName}'`;
    }
  }

  const chunkSize = 8;
  const batches = [];
  for (let i = 0; i < existingTabs.length; i += chunkSize) {
    batches.push(existingTabs.slice(i, i + chunkSize));
  }

  const noteTabsPresent = existingTabs.filter((t) => Boolean(NOTE_FETCH_RANGES[t]));
  const fetchedNoteBoundsByTab = createSafeMap_();
  const noteRangesToFetch = [];
  for (const t of noteTabsPresent) {
    const rowCap = Number(sheetPropsByTitle[t]?.rowCount || 0) || 10000;
    if (t === "Confirmed") {
      const endRow1 = Math.min(Math.max(boundedLimitByTab.Confirmed || 1005, Number(minRowHorizonByTab?.Confirmed || 0) + 30), rowCap);
      fetchedNoteBoundsByTab.Confirmed = {
        startRow0: 1,
        endRow0: endRow1 - 1,
        cols: [[0, 0], [41, 95]],
      };
      noteRangesToFetch.push(`'Confirmed'!A2:A${endRow1}`, `'Confirmed'!AP2:CR${endRow1}`);
    } else if (t === "Pipeline") {
      const endRow1 = Math.min(Math.max(boundedLimitByTab.Pipeline || 605, Number(minRowHorizonByTab?.Pipeline || 0) + 30), rowCap);
      fetchedNoteBoundsByTab.Pipeline = {
        startRow0: 1,
        endRow0: endRow1 - 1,
        cols: [[0, 0], [41, 95]],
      };
      noteRangesToFetch.push(`'Pipeline'!A2:A${endRow1}`, `'Pipeline'!AP2:CR${endRow1}`);
    } else if (t === "Outgoings") {
      const endRow1 = Math.min(291, rowCap);
      const colARowEnd = Math.min(110, rowCap);
      fetchedNoteBoundsByTab.Outgoings = { startRow0: 12, endRow0: endRow1 - 1, cols: [[0, 0], [6, 47]] };
      if (colARowEnd >= 13) noteRangesToFetch.push(`'Outgoings'!A13:A${colARowEnd}`);
      if (endRow1 >= 13) noteRangesToFetch.push(`'Outgoings'!E13:E${endRow1}`);
      noteRangesToFetch.push(`'Outgoings'!G13:AV${endRow1}`);
    } else if (t === "Cash") {
      const endRow1 = Math.min(76, rowCap);
      fetchedNoteBoundsByTab.Cash = { startRow0: 0, endRow0: endRow1 - 1, startCol0: 1, endCol0: 36 };
      noteRangesToFetch.push(`'Cash'!B1:AK${endRow1}`);
    } else if (t === "Salaries") {
      const endRow1 = Math.min(60, rowCap);
      const colCap = Number(sheetPropsByTitle[t]?.columnCount || 0) || 264;
      const endCol0 = Math.max(0, Math.min(263, colCap - 1));
      const endColLetter = colIdx0ToLetter(endCol0);
      fetchedNoteBoundsByTab.Salaries = { startRow0: 3, endRow0: endRow1 - 1, startCol0: 0, endCol0 };
      noteRangesToFetch.push(`'Salaries'!A4:${endColLetter}${endRow1}`);
    } else if (t === "NBtoFind") {
      const endRow1 = Math.min(30, rowCap);
      fetchedNoteBoundsByTab.NBtoFind = { startRow0: 0, endRow0: endRow1 - 1, startCol0: 0, endCol0: 49 };
      noteRangesToFetch.push(`'NBtoFind'!A1:AX${endRow1}`);
    } else if (t === "Budget") {
      const endRow1 = Math.min(251, rowCap);
      const colCap = Number(sheetPropsByTitle[t]?.columnCount || 0) || 50;
      const endCol0 = Math.max(49, Math.min(76, colCap - 1));
      const endColLetter = colIdx0ToLetter(endCol0);
      fetchedNoteBoundsByTab.Budget = { startRow0: 0, endRow0: endRow1 - 1, startCol0: 0, endCol0 };
      noteRangesToFetch.push(`'Budget'!A1:${endColLetter}${endRow1}`);
    } else {
      noteRangesToFetch.push(NOTE_FETCH_RANGES[t].range);
    }
  }

  let notesFetchFailed = false;
  const [batchPairResults, noteResp] = await Promise.all([
    Promise.all(
      batches.map(async (batch) => {
        const ranges = batch.map((t) => fetchRangeByTab[t]);
        const [valResp, formResp] = await Promise.all([
          withRetry(() =>
            rawSheets.spreadsheets.values.batchGet({
              spreadsheetId,
              ranges,
              valueRenderOption: "UNFORMATTED_VALUE",
            })
          ),
          withRetry(() =>
            rawSheets.spreadsheets.values.batchGet({
              spreadsheetId,
              ranges,
              valueRenderOption: "FORMULA",
            })
          ),
        ]);
        return { batch, valResp, formResp };
      })
    ),
    noteRangesToFetch.length > 0
      ? withRetry(() =>
        rawSheets.spreadsheets.get({
          spreadsheetId,
          ranges: noteRangesToFetch,
          fields: "sheets(properties.title,data(startRow,startColumn,rowData.values(note,userEnteredFormat.textFormat.bold,userEnteredFormat.numberFormat.type,effectiveFormat.numberFormat.type)))",
        })
      ).catch((noteErr) => {
        notesFetchFailed = true;
        console.warn("[clientSheetBridge] Note batch read warning:", noteErr.message);
        return null;
      })
      : Promise.resolve(null),
  ]);

  for (const { batch, valResp, formResp } of batchPairResults) {
    for (let j = 0; j < batch.length; j++) {
      const tName = batch[j];
      resultByTab[tName] = {
        sheetId: sheetPropsByTitle[tName].sheetId,
        rowCount: sheetPropsByTitle[tName].rowCount,
        scannedRowLimit: boundedLimitByTab[tName],
        values: valResp?.data?.valueRanges?.[j]?.values || [],
        formulas: formResp?.data?.valueRanges?.[j]?.values || [],
        notes: createSafeMap_(),
      };
    }
  }

  for (const sheetObj of noteResp?.data?.sheets || []) {
    const tName = sheetObj?.properties?.title;
    const cfg = NOTE_FETCH_RANGES[tName];
    if (!tName || !cfg || !resultByTab[tName]) continue;
    const notesOut = resultByTab[tName].notes || createSafeMap_();
    const outgBoldRows = tName === "Outgoings" && !notesFetchFailed ? new Set() : null;
    const outgColEPercentRows = tName === "Outgoings" && !notesFetchFailed ? new Set() : null;
    const outgColENonPercentNumericRows = tName === "Outgoings" && !notesFetchFailed ? new Set() : null;
    let sawOutgColEFormatMetadata = false;
    for (const gridData of sheetObj?.data || []) {
      const sR = Number(gridData?.startRow ?? cfg.startRow0 ?? 0);
      const sC = Number(gridData?.startColumn ?? cfg.startCol0 ?? 0);
      (gridData?.rowData || []).forEach((rowObj, rOff) => {
        (rowObj?.values || []).forEach((cellObj, cOff) => {
          if (cellObj?.note) {
            notesOut[`${sR + rOff}:${sC + cOff}`] = String(cellObj.note);
          }
          if (outgBoldRows && sC + cOff === 0 && cellObj?.userEnteredFormat?.textFormat?.bold === true) {
            const row1 = sR + rOff + 1;
            if (row1 >= 13 && row1 <= 110) outgBoldRows.add(row1);
          }
          if (outgColEPercentRows && sC + cOff === 4) {
            const r0 = sR + rOff;
            const row1 = r0 + 1;
            const fmtType =
              cellObj?.effectiveFormat?.numberFormat?.type ||
              cellObj?.userEnteredFormat?.numberFormat?.type ||
              "";
            if (fmtType) sawOutgColEFormatMetadata = true;
            if (fmtType === "PERCENT") {
              outgColEPercentRows.add(row1);
            } else if (isOutgoingsDeliveryPctRow0_(r0)) {
              const rawVal = resultByTab.Outgoings?.values?.[r0]?.[4];
              if (typeof rawVal === "number" && Number.isFinite(rawVal) && rawVal >= 0 && rawVal <= 1) {
                outgColENonPercentNumericRows.add(row1);
              }
            }
          }
        });
      });
    }
    resultByTab[tName].notes = notesOut;
    if (outgBoldRows) resultByTab[tName].colABoldRows = outgBoldRows;
    if (sawOutgColEFormatMetadata) {
      resultByTab[tName].colEPercentRows = outgColEPercentRows;
      resultByTab[tName].colENonPercentNumericRows = outgColENonPercentNumericRows;
    }
  }

  return { sheetPropsByTitle, resultByTab, fetchedNoteBoundsByTab, notesFetchFailed };
}

/**
 * Seeds `SheetBridgeBaseline` right after `seedClientSheetToSupabase` so the
 * bridge always has an exact initial baseline matching the Google Sheet.
 */
export async function seedSheetBridgeBaselineFromSheetSeed(ctx, gridsByTab = {}) {
  try {
    if (!ctx?.clientName || !ctx?.clientSheetId || isVirtualSupabaseSheetId(ctx.clientSheetId)) return null;
    const supabase = getSupabaseAdmin();
    if (!supabase) return null;
    const { rawDrive } = getPrimaryRawGoogleClients();
    let driveVersion = "";
    let modifiedTime = "";
    if (rawDrive) {
      const meta = await fetchDriveVersionMeta_(rawDrive, ctx.clientSheetId).catch(() => null);
      if (meta) {
        driveVersion = meta.version;
        modifiedTime = meta.modifiedTime;
      }
    }
    const baselineTabs = createSafeMap_();
    for (const tName of BRIDGE_ALL_SYNCED_TABS) {
      const g = gridsByTab?.[tName];
      if (!g) continue;
      baselineTabs[tName] = {
        values: g.values || [],
        notes: g.notes || {},
        noteBoundsVersion: CURRENT_NOTE_BOUNDS_VERSION,
      };
    }
    await saveBaselineRecord_(supabase, ctx, {
      driveVersion,
      tabs: baselineTabs,
      noteBoundsVersion: CURRENT_NOTE_BOUNDS_VERSION,
    });
    await updateClientBridgeState_(supabase, ctx.clientName, {
      lastSyncedDriveVersion: driveVersion,
      lastSyncedModifiedTime: modifiedTime,
      lastSuccessAt: new Date().toISOString(),
      lastError: "",
      lastSummary: `Baseline seeded (${Object.keys(baselineTabs).length} tabs${driveVersion ? `, Drive v${driveVersion}` : ""})`,
    });
    return { driveVersion, tabsCount: Object.keys(baselineTabs).length };
  } catch (err) {
    console.warn(`[clientSheetBridge] Baseline seed warning (${ctx?.clientName}):`, err.message);
    return null;
  }
}

async function mutateDurableStructuralOpsInBaseline_(clientName, mutatorFn, { throwOnError = false } = {}) {
  const cleanName = String(clientName || "").trim();
  if (!cleanName || typeof mutatorFn !== "function") return null;
  const supabase = getSupabaseAdmin();
  if (!supabase) {
    if (throwOnError) throw new Error(`Supabase unavailable while persisting bridge structural ops for ${cleanName}`);
    return null;
  }
  try {
    const ctx = await resolveSupabaseSheetContext({ clientName: cleanName }).catch((err) => {
      if (throwOnError) throw err;
      return null;
    });
    if (!ctx?.clientId) {
      if (throwOnError) throw new Error(`Client context unavailable while persisting bridge structural ops for ${cleanName}`);
      return null;
    }
    if (!(await isSheetBridgeBaselinesTableReady_(supabase))) return null;

    const { data: curRow, error: readErr } = await withSupabaseBaselineRetry_(() =>
      supabase
        .from("pulse_sheet_bridge_baselines")
        .select("drive_version, note_bounds_version, tabs")
        .eq("client_id", ctx.clientId)
        .maybeSingle()
    );
    if (readErr && !isMissingRelationErr_(readErr)) {
      console.warn(`[clientSheetBridge] Durable struct ops read warning (${cleanName}):`, readErr.message);
      if (throwOnError) throw new Error(`Durable struct ops read failed (${cleanName}): ${readErr.message}`);
      return null;
    }

    const curTabs = curRow?.tabs && typeof curRow.tabs === "object" ? { ...curRow.tabs } : {};
    const curPending = Array.isArray(curTabs[STRUCT_OPS_BASELINE_KEY]) ? curTabs[STRUCT_OPS_BASELINE_KEY] : [];
    const curExecuted = Array.isArray(curTabs[EXECUTED_STRUCT_IDS_BASELINE_KEY])
      ? curTabs[EXECUTED_STRUCT_IDS_BASELINE_KEY]
      : [];

    const mutated = await mutatorFn({ pendingOps: curPending, executedIds: curExecuted });
    if (!mutated) return null;

    const nextPending = Array.isArray(mutated.pendingOps)
      ? mutated.pendingOps.slice(-STRUCT_OPS_MAX_QUEUE)
      : curPending;
    const nextExecuted = Array.isArray(mutated.executedIds)
      ? mutated.executedIds.slice(-EXECUTED_STRUCT_IDS_LIMIT)
      : curExecuted;

    if (nextPending.length > 0) curTabs[STRUCT_OPS_BASELINE_KEY] = nextPending;
    else delete curTabs[STRUCT_OPS_BASELINE_KEY];

    if (nextExecuted.length > 0) curTabs[EXECUTED_STRUCT_IDS_BASELINE_KEY] = nextExecuted;
    else delete curTabs[EXECUTED_STRUCT_IDS_BASELINE_KEY];

    const { error: upErr } = await withSupabaseBaselineRetry_(() =>
      supabase
        .from("pulse_sheet_bridge_baselines")
        .upsert(
          {
            client_id: ctx.clientId,
            client_name: ctx.clientName,
            drive_version: String(curRow?.drive_version || ""),
            note_bounds_version: Number(curRow?.note_bounds_version || CURRENT_NOTE_BOUNDS_VERSION),
            tabs: curTabs,
            updated_at: new Date().toISOString(),
          },
          { onConflict: "client_id" }
        )
    );
    if (upErr) {
      console.warn(`[clientSheetBridge] Durable struct ops write warning (${cleanName}):`, upErr.message);
      if (throwOnError) throw new Error(`Durable struct ops write failed (${cleanName}): ${upErr.message}`);
      return null;
    }
    return { pendingOps: nextPending, executedIds: nextExecuted };
  } catch (err) {
    console.warn(`[clientSheetBridge] Durable struct ops sync warning (${cleanName}):`, err?.message || err);
    if (throwOnError) throw err;
    return null;
  }
}

function resolveBridgeSheetMeta_(metaBySheetId, srcSheetId) {
  if (!metaBySheetId || srcSheetId === null || srcSheetId === undefined) return null;
  if (metaBySheetId instanceof Map) {
    return metaBySheetId.get(srcSheetId) ?? metaBySheetId.get(String(srcSheetId)) ?? null;
  }
  if (typeof metaBySheetId === "object") {
    const direct = metaBySheetId[srcSheetId] ?? metaBySheetId[String(srcSheetId)];
    if (direct && typeof direct === "object" && direct.tab_name) return direct;
    if (typeof direct === "string") return { tab_name: direct };
    // Support plain { [tabName]: numericGid } map passed by callers
    for (const [k, v] of Object.entries(metaBySheetId)) {
      if (PROTOTYPE_KEYS.has(k)) continue;
      if (v === srcSheetId || String(v) === String(srcSheetId)) {
        return { tab_name: k };
      }
      if (v && typeof v === "object" && (v.sheetId === srcSheetId || v.sheet_id === srcSheetId) && v.tab_name) {
        return v;
      }
    }
  }
  return null;
}

/**
 * Records structural row/group batchUpdate requests executed on virtual client tabs
 * in process memory, Redis, and durable Supabase baseline storage so cross-instance
 * bridge flushes replay them reliably and never double-apply.
 */
export async function recordBridgeStructuralRequests(clientName, requests = [], metaBySheetId = new Map()) {
  const key = normalizeKey_(clientName);
  if (!key || _suppressOutboundByClient.has(key) || !Array.isArray(requests) || requests.length === 0) {
    return;
  }
  _clientNameByBridgeKey.set(key, String(clientName || "").trim());
  const structuralOps = [];
  for (const req of requests) {
    if (!req || typeof req !== "object") continue;
    let srcSheetId = null;
    if (req.moveDimension?.source?.dimension === "ROWS") srcSheetId = req.moveDimension.source.sheetId;
    else if (req.insertDimension?.range?.dimension === "ROWS") srcSheetId = req.insertDimension.range.sheetId;
    else if (req.deleteDimension?.range?.dimension === "ROWS") srcSheetId = req.deleteDimension.range.sheetId;
    else if (req.addDimensionGroup?.range?.dimension === "ROWS") srcSheetId = req.addDimensionGroup.range.sheetId;
    else if (req.deleteDimensionGroup?.range?.dimension === "ROWS") srcSheetId = req.deleteDimensionGroup.range.sheetId;
    else if (req.updateDimensionGroup?.dimensionGroup?.range?.dimension === "ROWS") {
      srcSheetId = req.updateDimensionGroup.dimensionGroup.range.sheetId;
    } else if (req.updateDimensionProperties?.range?.dimension === "ROWS") {
      srcSheetId = req.updateDimensionProperties.range.sheetId;
    } else if (req.repeatCell?.range) {
      srcSheetId = req.repeatCell.range.sheetId ?? "__CASH_FALLBACK__";
    }
    if (srcSheetId === null) continue;
    const meta = srcSheetId === "__CASH_FALLBACK__" ? null : resolveBridgeSheetMeta_(metaBySheetId, srcSheetId);
    const tabName =
      meta?.tab_name ||
      (req.repeatCell?.range && (srcSheetId === "__CASH_FALLBACK__" || srcSheetId === 0) ? "Cash" : null);
    if (
      !tabName ||
      (!BRIDGE_BIDIRECTIONAL_TAB_SET.has(tabName) &&
        !BRIDGE_OUTBOUND_ONLY_SET.has(tabName) &&
        tabName !== "OutgNotes" &&
        tabName !== "Cash")
    ) {
      continue;
    }
    structuralOps.push({
      opId: `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`,
      tabName,
      req: structuredClone(req),
    });
  }
  if (structuralOps.length > 0) {
    const memOps = structuralOps.map((op) => ({ ...op, persistedToRedis: false }));
    const prev = _pendingStructuralOpsByClient.get(key) || [];
    const merged = [...prev, ...memOps].slice(-STRUCT_OPS_MAX_QUEUE);
    _pendingStructuralOpsByClient.set(key, merged);
    if (!redisClient?.isOpen) {
      await ensureRedisConnected(500).catch(() => { });
    }
    if (redisClient?.isOpen) {
      try {
        let redisPrev = [];
        const raw = await redisClient.get(`${STRUCT_OPS_REDIS_PREFIX}${key}`).catch(() => null);
        if (raw) {
          const parsed = JSON.parse(raw);
          if (Array.isArray(parsed)) redisPrev = parsed;
        }
        const seenIds = new Set(redisPrev.map((op) => op?.opId).filter(Boolean));
        const combined = [...redisPrev, ...structuralOps.filter((op) => !seenIds.has(op.opId))].slice(
          -STRUCT_OPS_MAX_QUEUE
        );
        await redisClient.set(`${STRUCT_OPS_REDIS_PREFIX}${key}`, JSON.stringify(combined), {
          EX: STRUCT_OPS_TTL_SECONDS,
        });
        for (const op of memOps) op.persistedToRedis = true;
      } catch { }
    }
    await mutateDurableStructuralOpsInBaseline_(
      clientName,
      ({ pendingOps, executedIds }) => {
        const execSet = new Set(executedIds || []);
        const seenDbIds = new Set((pendingOps || []).map((op) => op?.opId).filter(Boolean));
        const toAdd = structuralOps.filter((op) => op?.opId && !seenDbIds.has(op.opId) && !execSet.has(op.opId));
        if (toAdd.length === 0) return null;
        return {
          pendingOps: [...(pendingOps || []), ...toAdd],
          executedIds,
        };
      },
      { throwOnError: true }
    );
  }
}

export async function loadPendingStructuralOps_(key, { clientName = null, baseline = null } = {}) {
  let mem = _pendingStructuralOpsByClient.get(key) || [];
  let redisOps = [];
  let redisReadOk = false;
  if (redisClient?.isOpen) {
    try {
      const raw = await redisClient.get(`${STRUCT_OPS_REDIS_PREFIX}${key}`);
      redisReadOk = true;
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) redisOps = parsed;
      }
    } catch { }
  }
  if (redisReadOk) {
    const redisIds = new Set(redisOps.map((op) => op?.opId).filter(Boolean));
    mem = mem.filter((op) => !op?.persistedToRedis || (op?.opId && redisIds.has(op.opId)));
    if (mem.length > 0) _pendingStructuralOpsByClient.set(key, mem);
    else _pendingStructuralOpsByClient.delete(key);
  }

  let dbOps = [];
  let executedIds = [];
  if (baseline && (Array.isArray(baseline.pendingStructuralOps) || Array.isArray(baseline.executedStructOpIds))) {
    dbOps = Array.isArray(baseline.pendingStructuralOps) ? baseline.pendingStructuralOps : [];
    executedIds = Array.isArray(baseline.executedStructOpIds) ? baseline.executedStructOpIds : [];
  } else {
    const resolvedName = clientName || _clientNameByBridgeKey.get(key) || null;
    if (resolvedName) {
      const supabase = getSupabaseAdmin();
      const ctx = supabase ? await resolveSupabaseSheetContext({ clientName: resolvedName }).catch(() => null) : null;
      if (ctx) {
        const loaded = await loadBaselineRecord_(supabase, ctx).catch(() => null);
        if (loaded) {
          dbOps = loaded.pendingStructuralOps || [];
          executedIds = loaded.executedStructOpIds || [];
        }
      }
    }
  }

  const executedSet = new Set(executedIds.filter(Boolean));
  const seen = new Set();
  const combined = [];
  for (const op of [...dbOps, ...redisOps, ...mem]) {
    if (!op || !op.req) continue;
    if (op.opId) {
      if (executedSet.has(op.opId)) continue;
      if (seen.has(op.opId)) continue;
      seen.add(op.opId);
    }
    combined.push(op);
  }
  return combined.slice(-STRUCT_OPS_MAX_QUEUE);
}

export async function clearPendingStructuralOpsById_(key, idsToRemove = null, { clientName = null } = {}) {
  const resolvedName = clientName || _clientNameByBridgeKey.get(key) || null;
  if (!idsToRemove) {
    _pendingStructuralOpsByClient.delete(key);
    if (redisClient?.isOpen) {
      await redisClient.del(`${STRUCT_OPS_REDIS_PREFIX}${key}`).catch(() => { });
    }
    if (resolvedName) {
      await mutateDurableStructuralOpsInBaseline_(resolvedName, ({ pendingOps, executedIds }) => {
        const nextExec = [...(executedIds || [])];
        for (const op of pendingOps || []) {
          if (op?.opId && !nextExec.includes(op.opId)) nextExec.push(op.opId);
        }
        return { pendingOps: [], executedIds: nextExec };
      });
    }
    return;
  }
  const removeSet = idsToRemove instanceof Set ? idsToRemove : new Set(idsToRemove);
  const filterFn = (list) => (Array.isArray(list) ? list.filter((op) => op?.opId && !removeSet.has(op.opId)) : []);
  const nextMem = filterFn(_pendingStructuralOpsByClient.get(key));
  if (nextMem.length > 0) _pendingStructuralOpsByClient.set(key, nextMem);
  else _pendingStructuralOpsByClient.delete(key);

  if (redisClient?.isOpen) {
    try {
      const raw = await redisClient.get(`${STRUCT_OPS_REDIS_PREFIX}${key}`).catch(() => null);
      if (raw) {
        const parsed = JSON.parse(raw);
        const nextRedis = filterFn(parsed);
        if (nextRedis.length > 0) {
          await redisClient
            .set(`${STRUCT_OPS_REDIS_PREFIX}${key}`, JSON.stringify(nextRedis), { EX: STRUCT_OPS_TTL_SECONDS })
            .catch(() => { });
        } else {
          await redisClient.del(`${STRUCT_OPS_REDIS_PREFIX}${key}`).catch(() => { });
        }
      }
    } catch { }
  }

  if (resolvedName) {
    await mutateDurableStructuralOpsInBaseline_(resolvedName, ({ pendingOps, executedIds }) => {
      const nextExec = [...(executedIds || [])];
      const execSet = new Set(nextExec);
      for (const id of removeSet) {
        if (id && !execSet.has(id)) {
          nextExec.push(id);
          execSet.add(id);
        }
      }
      return {
        pendingOps: filterFn(pendingOps),
        executedIds: nextExec,
      };
    });
  }
}

export function reconcileCosmeticGroupRequestsAgainstLiveGroups(requests = [], liveRowGroupsBySheetId = new Map()) {
  const simBySheet = new Map();
  const mergeIntervals = (arr) => {
    const sorted = [...arr]
      .filter((g) => Number.isInteger(g.startIndex) && Number.isInteger(g.endIndex) && g.endIndex > g.startIndex)
      .sort((a, b) => a.startIndex - b.startIndex || a.endIndex - b.endIndex);
    const out = [];
    for (const g of sorted) {
      const prev = out[out.length - 1];
      if (prev && g.startIndex <= prev.endIndex) {
        prev.endIndex = Math.max(prev.endIndex, g.endIndex);
        prev.collapsed = Boolean(prev.collapsed && g.collapsed);
      } else {
        out.push({ startIndex: g.startIndex, endIndex: g.endIndex, collapsed: Boolean(g.collapsed) });
      }
    }
    return out;
  };
  const getSim = (sheetId) => {
    if (!simBySheet.has(sheetId)) {
      const raw = liveRowGroupsBySheetId.get(sheetId) || [];
      const depth1 = raw
        .filter((g) => (g.depth ?? 1) === 1 && g.range?.dimension !== "COLUMNS")
        .map((g) => ({
          startIndex: Number(g.range?.startIndex ?? 0),
          endIndex: Number(g.range?.endIndex ?? 0),
          collapsed: Boolean(g.collapsed),
        }));
      simBySheet.set(sheetId, mergeIntervals(depth1));
    }
    return simBySheet.get(sheetId);
  };

  const out = [];
  for (const req of requests || []) {
    if (!req || typeof req !== "object") continue;
    if (req.updateDimensionProperties) {
      out.push(req);
      continue;
    }
    if (req.deleteDimensionGroup?.range?.dimension === "ROWS") {
      const sId = req.deleteDimensionGroup.range.sheetId;
      const s = Number(req.deleteDimensionGroup.range.startIndex ?? 0);
      const e = Number(req.deleteDimensionGroup.range.endIndex ?? s);
      if (e <= s) continue;
      const sim = getSim(sId);
      const overlapping = sim.filter((g) => g.startIndex < e && g.endIndex > s);
      if (overlapping.length === 0) continue;
      const nextSim = sim.filter((g) => !(g.startIndex < e && g.endIndex > s));
      const remainders = [];
      for (const g of overlapping) {
        out.push({
          deleteDimensionGroup: {
            range: { sheetId: sId, dimension: "ROWS", startIndex: g.startIndex, endIndex: g.endIndex },
          },
        });
        if (g.startIndex < s) remainders.push({ startIndex: g.startIndex, endIndex: s, collapsed: g.collapsed });
        if (g.endIndex > e) remainders.push({ startIndex: e, endIndex: g.endIndex, collapsed: g.collapsed });
      }
      for (const rem of remainders) {
        out.push({
          addDimensionGroup: {
            range: { sheetId: sId, dimension: "ROWS", startIndex: rem.startIndex, endIndex: rem.endIndex },
          },
        });
        if (rem.collapsed) {
          out.push({
            updateDimensionGroup: {
              dimensionGroup: {
                range: { sheetId: sId, dimension: "ROWS", startIndex: rem.startIndex, endIndex: rem.endIndex },
                depth: 1,
                collapsed: true,
              },
              fields: "collapsed",
            },
          });
        }
        nextSim.push(rem);
      }
      simBySheet.set(sId, mergeIntervals(nextSim));
    } else if (req.addDimensionGroup?.range?.dimension === "ROWS") {
      const sId = req.addDimensionGroup.range.sheetId;
      const s = Number(req.addDimensionGroup.range.startIndex ?? 0);
      const e = Number(req.addDimensionGroup.range.endIndex ?? s);
      if (e <= s) continue;
      const sim = getSim(sId);
      let gaps = [{ startIndex: s, endIndex: e }];
      for (const g of sim) {
        const nextGaps = [];
        for (const gap of gaps) {
          if (g.endIndex <= gap.startIndex || g.startIndex >= gap.endIndex) {
            nextGaps.push(gap);
          } else {
            if (gap.startIndex < g.startIndex) nextGaps.push({ startIndex: gap.startIndex, endIndex: g.startIndex });
            if (g.endIndex < gap.endIndex) nextGaps.push({ startIndex: g.endIndex, endIndex: gap.endIndex });
          }
        }
        gaps = nextGaps;
      }
      for (const gap of gaps) {
        if (gap.endIndex > gap.startIndex) {
          out.push({
            addDimensionGroup: {
              range: { sheetId: sId, dimension: "ROWS", startIndex: gap.startIndex, endIndex: gap.endIndex },
            },
          });
          sim.push({ startIndex: gap.startIndex, endIndex: gap.endIndex, collapsed: false });
        }
      }
      simBySheet.set(sId, mergeIntervals(sim));
    } else if (req.updateDimensionGroup?.dimensionGroup?.range?.dimension === "ROWS") {
      const dg = req.updateDimensionGroup.dimensionGroup;
      const sId = dg.range.sheetId;
      const s = Number(dg.range.startIndex ?? 0);
      const e = Number(dg.range.endIndex ?? s);
      const sim = getSim(sId);
      const matched =
        sim.find((g) => g.startIndex <= s && g.endIndex >= e) || sim.find((g) => g.startIndex < e && g.endIndex > s);
      if (!matched) continue;
      const collapsed = Boolean(dg.collapsed);
      matched.collapsed = collapsed;
      out.push({
        updateDimensionGroup: {
          dimensionGroup: {
            range: {
              sheetId: sId,
              dimension: "ROWS",
              startIndex: matched.startIndex,
              endIndex: matched.endIndex,
            },
            depth: 1,
            collapsed,
          },
          fields: req.updateDimensionGroup.fields || "collapsed",
        },
      });
    }
  }
  return out;
}

function rewriteStructuralRequestSheetId_(req, realGid) {
  const cloned = structuredClone(req);
  if (cloned.moveDimension?.source) cloned.moveDimension.source.sheetId = realGid;
  if (cloned.insertDimension?.range) cloned.insertDimension.range.sheetId = realGid;
  if (cloned.deleteDimension?.range) cloned.deleteDimension.range.sheetId = realGid;
  if (cloned.addDimensionGroup?.range) cloned.addDimensionGroup.range.sheetId = realGid;
  if (cloned.deleteDimensionGroup?.range) cloned.deleteDimensionGroup.range.sheetId = realGid;
  if (cloned.updateDimensionGroup?.dimensionGroup?.range) {
    cloned.updateDimensionGroup.dimensionGroup.range.sheetId = realGid;
  }
  if (cloned.updateDimensionProperties?.range) cloned.updateDimensionProperties.range.sheetId = realGid;
  return cloned;
}

async function acquireRedisBridgeLock_(normKey, ttlSecs = 90, { failClosed = false } = {}) {
  if (!redisClient?.isOpen) {
    await ensureRedisConnected(500).catch(() => { });
  }
  if (!redisClient?.isOpen) return failClosed ? null : "no-redis";
  try {
    const token = `${Date.now()}:${Math.random().toString(36).slice(2)}`;
    const res = await redisClient.set(`pulse:sheet_bridge_lock:${normKey}`, token, {
      NX: true,
      EX: ttlSecs,
    });
    return res === "OK" ? token : null;
  } catch {
    return failClosed ? null : "no-redis";
  }
}

async function releaseRedisBridgeLock_(normKey, token) {
  if (!redisClient?.isOpen || !token || token === "no-redis") return;
  const lockKey = `pulse:sheet_bridge_lock:${normKey}`;
  try {
    const cur = await redisClient.get(lockKey);
    if (cur === token) {
      await redisClient.del(lockKey);
    }
  } catch { }
}

/**
 * Acquires the per-tenant Redis bridge lock (`pulse:sheet_bridge_lock:<key>`)
 * around atomic relational + structural-op persistence so a concurrent
 * `checkAndSyncClientSheetBridge` Lambda cannot observe shifted `pulse_jobs`
 * before `__pending_structural_ops` has been persisted to `pulse_sheet_bridge_baselines`.
 */
export async function withClientSheetBridgeLock(clientName, fn, { ttlSecs = 45, maxWaitMs = 5000 } = {}) {
  const key = normalizeKey_(clientName);
  if (!key) return await fn();
  const deadline = Date.now() + Math.max(0, Number(maxWaitMs) || 0);
  let token = null;
  while (true) {
    token = await acquireRedisBridgeLock_(key, ttlSecs, { failClosed: false });
    if (token) break;
    if (Date.now() >= deadline) break;
    await new Promise((r) => setTimeout(r, 150));
  }
  try {
    return await fn();
  } finally {
    await releaseRedisBridgeLock_(key, token);
  }
}

/**
 * Throttled read-time check: if `sheet_bridge_mode === 'live'`, runs a ~60 ms Drive
 * `version` check (at most once per 10s per tenant) and pulls any human sheet edits
 * into Supabase before returning data to PMA / Portal / Proactive checks.
 */
export async function ensureClientSheetBridgeFreshOnRead(
  ctx,
  { throttleMs = READ_CHECK_THROTTLE_MS, background = false, force = false } = {}
) {
  if (
    !ctx ||
    ctx.clientMode !== "supabase" ||
    ctx.sheetBridgeMode !== "live" ||
    !ctx.clientSheetId ||
    isVirtualSupabaseSheetId(ctx.clientSheetId)
  ) {
    return null;
  }
  const key = normalizeKey_(ctx.clientName);
  if (
    !key ||
    _suppressOutboundByClient.has(key) ||
    _inFlightBridgeByClient.has(key) ||
    _pendingOutboundByClient.has(key)
  ) {
    return null;
  }

  const now = Date.now();
  if (!force) {
    const lastEditMs = getLastClientEditTimestamp(ctx.clientName);
    if (lastEditMs && now - lastEditMs < 10000) {
      return null;
    }
    if (now - (_lastReadCheckByClient.get(key) || 0) < throttleMs) {
      return null;
    }
    if (!redisClient?.isOpen) {
      await ensureRedisConnected(250).catch(() => { });
    }
    if (redisClient?.isOpen) {
      const rawEditTs = await redisClient.get(`pulse:client_last_edit:${key}`).catch(() => null);
      const redisEditMs = Number(rawEditTs) || 0;
      if (redisEditMs > 0 && now - redisEditMs < 12000) {
        return null;
      }
    }
  }
  _lastReadCheckByClient.set(key, now);

  const runCheckPromise = (async () => {
    if (!force && redisClient?.isOpen) {
      try {
        const ok = await redisClient.set(`pulse:sheet_bridge_read_check:${key}`, String(now), {
          NX: true,
          EX: Math.max(3, Math.ceil(throttleMs / 1000)),
        });
        if (ok !== "OK") return null;
      } catch { }
    }

    try {
      return await checkAndSyncClientSheetBridge(ctx.clientName, { direction: "inbound_check" }).catch((err) => {
        console.warn(`[clientSheetBridge] Read freshness check warning (${ctx.clientName}):`, err.message);
        return null;
      });
    } finally {
      _lastReadCheckByClient.set(key, Date.now());
    }
  })();

  if (background && !force) {
    try {
      waitUntil(runCheckPromise);
    } catch { }
    return null;
  }

  return await runCheckPromise;
}

/**
 * Selects which Google Sheet tabs need fetching for a bridge pass so outbound-only tabs
 * (e.g. `Delivered`) are always loaded whenever `wantsOutbound` is enabled.
 */
export function selectBridgeTabsToLoad({
  canScopeToDirtyTabsOnly,
  scopedDirtyTabs = [],
  canPullInbound,
  wantsOutbound,
}) {
  if (canScopeToDirtyTabsOnly) {
    return [...scopedDirtyTabs, ...(scopedDirtyTabs.includes("Outgoings") ? ["OutgNotes"] : [])];
  }
  if (canPullInbound && !wantsOutbound) {
    return [...BRIDGE_BIDIRECTIONAL_TABS, "KeyInfo", "OutgNotes"];
  }
  return [...BRIDGE_ALL_SYNCED_TABS, "OutgNotes"];
}

/**
 * Splits processed tabs into cleanly synced vs. dirtied mid-flight without treating
 * unmerged/absent tabs (`mergedRevByTab[t] === undefined`) as mid-flight edits.
 */
export function resolvePostMergeDirtyTabSyncState({
  tabsToProcess = [],
  seqChangedMidFlight = false,
  mergedRevByTab = {},
  redisDirtyTabs = [],
  getCurrentRev,
}) {
  if (seqChangedMidFlight) {
    return {
      cleanSyncedTabs: [],
      dirtiedMidFlightTabs: [
        ...new Set([...tabsToProcess, ...(Array.isArray(redisDirtyTabs) ? redisDirtyTabs : [])]),
      ],
    };
  }
  const cleanSyncedTabs = [];
  const dirtiedMidFlightTabs = [];
  for (const t of tabsToProcess) {
    if (!Object.prototype.hasOwnProperty.call(mergedRevByTab, t)) {
      // Absent tabs (not on this Sheet or no virtual grid) have nothing left to flush.
      cleanSyncedTabs.push(t);
      continue;
    }
    if (getCurrentRev(t) === mergedRevByTab[t]) {
      cleanSyncedTabs.push(t);
    } else {
      dirtiedMidFlightTabs.push(t);
    }
  }
  return { cleanSyncedTabs, dirtiedMidFlightTabs };
}

const DIRTY_KEY_TTL_SECONDS = 3600;
const RERUN_KEY_TTL_SECONDS = 120;

/**
 * Records dirty bridge tabs in Redis with a bounded TTL so stranded keys never lose expiration.
 */
function markBridgeDirtyTabsInRedis_(key, tabs, { bumpSeq = false, markRerun = false } = {}) {
  if (!redisClient?.isOpen || !key) return;
  const list = Array.isArray(tabs) ? [...new Set(tabs)].filter(Boolean) : [];
  if (list.length > 0) {
    redisClient
      .sAdd(`pulse:sheet_bridge_dirty:${key}`, list)
      .then(() => redisClient.expire(`pulse:sheet_bridge_dirty:${key}`, DIRTY_KEY_TTL_SECONDS))
      .catch(() => { });
  }
  if (bumpSeq) {
    redisClient
      .incr(`pulse:sheet_bridge_seq:${key}`)
      .then(() => redisClient.expire(`pulse:sheet_bridge_seq:${key}`, DIRTY_KEY_TTL_SECONDS))
      .catch(() => { });
  }
  if (markRerun) {
    redisClient
      .set(`pulse:sheet_bridge_rerun:${key}`, "1", { EX: RERUN_KEY_TTL_SECONDS })
      .catch(() => { });
  }
}

export function normalizeBridgeDirtyTabs(dirtyTabs = []) {
  return [
    ...new Set(
      (Array.isArray(dirtyTabs) ? dirtyTabs : [])
        .map((t) => (t === "OutgNotes" ? "Outgoings" : t))
        .filter((t) => BRIDGE_BIDIRECTIONAL_TAB_SET.has(t) || BRIDGE_OUTBOUND_ONLY_SET.has(t))
    ),
  ];
}

/**
 * Schedules a 3-second debounced outbound bridge flush using Vercel `waitUntil`
 * so rapid edits (e.g. multiple triage placements) coalesce into one minimal
 * Google Sheets batchUpdate without blocking interactive HTTP responses.
 */
export function scheduleOutboundSheetBridgeSync(clientName, dirtyTabs = []) {
  const cleanName = String(clientName || "").trim();
  const key = normalizeKey_(cleanName);
  if (!key || _suppressOutboundByClient.has(key)) return null;

  const relevantTabs = normalizeBridgeDirtyTabs(dirtyTabs);
  if (relevantTabs.length === 0) return null;

  markBridgeDirtyTabsInRedis_(key, relevantTabs, { bumpSeq: true });
  markClientRecentDirectEdit(cleanName).catch(() => {});

  let entry = _pendingOutboundByClient.get(key);
  if (!entry) {
    let resolveFlush;
    const promise = new Promise((resolve) => {
      resolveFlush = resolve;
    });
    entry = {
      clientName: cleanName,
      dirtyTabs: new Set(relevantTabs),
      timer: null,
      promise,
      resolveFlush,
    };
    _pendingOutboundByClient.set(key, entry);
    try {
      waitUntil(promise);
    } catch { }
  } else {
    for (const t of relevantTabs) entry.dirtyTabs.add(t);
    if (entry.timer) clearTimeout(entry.timer);
  }

  entry.timer = setTimeout(async () => {
    const current = _pendingOutboundByClient.get(key);
    if (current) _pendingOutboundByClient.delete(key);
    try {
      await checkAndSyncClientSheetBridge(cleanName, {
        direction: "both",
        dirtyTabsHint: current ? [...current.dirtyTabs] : relevantTabs,
      });
    } catch (err) {
      console.warn(`[clientSheetBridge] Debounced flush warning (${cleanName}):`, err.message);
    } finally {
      if (current?.resolveFlush) current.resolveFlush();
    }
  }, OUTBOUND_DEBOUNCE_MS);

  return entry.promise;
}

export async function waitForPendingOutboundSheetBridge(clientName) {
  const key = normalizeKey_(clientName);
  if (!key) return;
  const pending = _pendingOutboundByClient.get(key);
  if (pending?.promise) {
    await pending.promise.catch(() => { });
  }
  const inFlight = _inFlightBridgeByClient.get(key);
  if (inFlight) {
    await inFlight.catch(() => { });
  }
}

export function applyCoreRowShiftOpsToTabBaseline_(baseTab, opsForTab = []) {
  const nextVals = Array.isArray(baseTab?.values)
    ? baseTab.values.map((r) => (Array.isArray(r) ? [...r] : []))
    : [];
  let nextNotes = cloneSafeNotes_(baseTab?.notes);

  const remapNotes = (mapRowFn) => {
    const out = createSafeMap_();
    for (const [k, v] of Object.entries(nextNotes || {})) {
      if (k === "__hidden_rows" || k === "__row_groups") {
        out[k] = v;
        continue;
      }
      const m = k.match(/^(\d+):(\d+)$/);
      if (!m) {
        out[k] = v;
        continue;
      }
      const oldR0 = Number(m[1]);
      const newR0 = mapRowFn(oldR0);
      if (newR0 === null || newR0 === undefined || newR0 < 0) continue;
      out[`${newR0}:${m[2]}`] = v;
    }
    nextNotes = out;
  };

  for (const item of opsForTab || []) {
    const req = item?.req || item;
    if (!req) continue;
    if (req.insertDimension?.range?.dimension === "ROWS") {
      const rng = req.insertDimension.range;
      const s = Math.max(0, Number(rng.startIndex ?? 0));
      const e = Math.max(s, Number(rng.endIndex ?? s + 1));
      const count = e - s;
      if (count <= 0) continue;
      while (nextVals.length < s) nextVals.push([]);
      const blanks = Array.from({ length: count }, () => []);
      nextVals.splice(s, 0, ...blanks);
      remapNotes((oldR0) => (oldR0 >= s ? oldR0 + count : oldR0));
    } else if (req.deleteDimension?.range?.dimension === "ROWS") {
      const rng = req.deleteDimension.range;
      const s = Math.max(0, Number(rng.startIndex ?? 0));
      const e = Math.max(s, Number(rng.endIndex ?? s + 1));
      const count = e - s;
      if (count <= 0 || s >= nextVals.length) continue;
      nextVals.splice(s, count);
      remapNotes((oldR0) => {
        if (oldR0 >= s && oldR0 < s + count) return -1;
        if (oldR0 >= s + count) return oldR0 - count;
        return oldR0;
      });
    } else if (req.moveDimension?.source?.dimension === "ROWS") {
      const src = req.moveDimension.source;
      const s = Math.max(0, Number(src.startIndex ?? 0));
      const e = Math.max(s, Number(src.endIndex ?? s + 1));
      const count = e - s;
      const d = Math.max(0, Number(req.moveDimension.destinationIndex ?? 0));
      const minLen = Math.max(s + count, d);
      if (count <= 0 || d === s || minLen > 50000) continue;
      while (nextVals.length < minLen) nextVals.push([]);
      const movedV = nextVals.splice(s, count);
      const insertAt = d <= s ? d : Math.max(0, d - count);
      nextVals.splice(insertAt, 0, ...movedV);
      remapNotes((oldR0) => {
        if (oldR0 >= s && oldR0 < s + count) return insertAt + (oldR0 - s);
        if (s < insertAt && oldR0 >= s + count && oldR0 < insertAt + count) return oldR0 - count;
        if (insertAt < s && oldR0 >= insertAt && oldR0 < s) return oldR0 + count;
        return oldR0;
      });
    }
  }

  return {
    ...(baseTab || {}),
    values: nextVals,
    notes: nextNotes,
  };
}

const SHIFT_GUARDED_TABS = new Set(["Confirmed", "Pipeline", "Outgoings", "Salaries", "Budget", "NBtoFind", "Cash"]);

function normShiftCell_(v) {
  return String(v ?? "").trim().toLowerCase().replace(/\s+/g, " ");
}

function buildTabShiftKeyResolver_(tabName) {
  const outgoingsSkipRows0 = new Set([110, 114, 115, 119, 120, 121, 122, 224, 225, 237]);
  const extractParentKeys = (grid) => {
    const keys = [];
    let lastParentKey = "";
    for (let r0 = 0; r0 < (grid?.length || 0); r0++) {
      const row = grid[r0];
      if (!Array.isArray(row) || r0 < 1) {
        keys.push("");
        continue;
      }
      const c = normShiftCell_(row[0]);
      const j = normShiftCell_(row[1]);
      if (c || j) {
        lastParentKey = `${c}|${j}`;
        keys.push(lastParentKey);
      } else {
        const slotFingerprint = [42, 49, 56, 81, 88, 95]
          .map((ci) => normShiftCell_(row[ci]))
          .filter(Boolean)
          .join(",");
        keys.push(lastParentKey && slotFingerprint ? `child:${lastParentKey}|${slotFingerprint}` : "");
      }
    }
    return keys;
  };

  if (tabName === "Confirmed" || tabName === "Pipeline") {
    return { minRow0: 1, keyCols: new Set([0, 1]), extractAll: extractParentKeys };
  }
  if (tabName === "Outgoings") {
    return {
      minRow0: 12,
      keyCols: new Set([0, 1]),
      extractAll: (grid) =>
        (grid || []).map((row, r0) => {
          if (!Array.isArray(row) || outgoingsSkipRows0.has(r0)) return "";
          const isMainBand = r0 >= 12 && r0 <= 225;
          const isNonOpIncBand = r0 >= 261 && r0 <= 270;
          const isNonOpExpBand = r0 >= 281 && r0 <= 290;
          if (!isMainBand && !isNonOpIncBand && !isNonOpExpBand) return "";
          const c = normShiftCell_(row[0]);
          const t = normShiftCell_(row[1]);
          if (!c) return "";
          const sec = r0 < 110 ? "c" : r0 <= 122 ? "d" : r0 <= 225 ? "e" : r0 <= 270 ? "ni" : "ne";
          return t ? `${sec}:${c}|${t}` : `${sec}:${c}`;
        }),
    };
  }
  if (tabName === "Salaries") {
    return {
      minRow0: 3,
      keyCols: new Set([0, 1]),
      extractAll: (grid) =>
        (grid || []).map((row, r0) => {
          if (!Array.isArray(row) || r0 < 3 || r0 > 52) return "";
          const n = normShiftCell_(row[0]);
          const role = normShiftCell_(row[1]);
          if (!n && !role) return "";
          return `${n}|${role}`;
        }),
    };
  }
  if (tabName === "Budget") {
    return {
      minRow0: 58,
      keyCols: new Set([0, 1]),
      extractAll: (grid) =>
        (grid || []).map((row, r0) => {
          if (!Array.isArray(row) || r0 < 58 || r0 > 250) return "";
          const c = normShiftCell_(row[0]);
          const t = normShiftCell_(row[1]);
          if (!c || c.startsWith("total") || c.startsWith("---")) return "";
          return `${c}|${t}`;
        }),
    };
  }
  if (tabName === "NBtoFind") {
    return {
      minRow0: 0,
      keyCols: new Set([0]),
      extractAll: (grid) =>
        (grid || []).map((row, r0) => {
          if (!Array.isArray(row) || r0 < 0 || r0 > 29) return "";
          return normShiftCell_(row[0]);
        }),
    };
  }
  if (tabName === "Cash") {
    return {
      minRow0: 0,
      keyCols: new Set([0]),
      extractAll: (grid) =>
        (grid || []).map((row, r0) => {
          if (!Array.isArray(row) || r0 < 0 || r0 > 75) return "";
          const label = normShiftCell_(row[0]);
          if (!label) return "";
          return `${r0 >= 39 ? "t2:" : "t1:"}${label}`;
        }),
    };
  }
  return null;
}

const JOB_ROW_ANCHOR_COLS_ = [2, 42, 49, 56, 81, 88, 95]; // Col C (projectCode), Invoice refs (AQ/AX/BE), Expense tx IDs (CD/CK/CR)
const JOB_HIGH_SIGNAL_IDENTITY_COLS_ = [3, 4, 17, 32, 33, 36, 37, 38]; // dateConf, leadSrc, rechargedExpenses, revenue, directCosts, prodLine, startDate, endDate
const PLACEHOLDER_ANCHOR_PREFIXES_ = ["place-", "manual-", "placeholder", "auto", "unrecon-gap", "est-"];
const TRIVIAL_SHIFT_VALUES_ = new Set([
  "", "0", "0.0", "0.00", "£0", "£0.00", "$0", "$0.00", "€0", "€0.00",
  "0%", "-", "n/a", "none", "yes", "no", "true", "false",
]);

function extractJobRowAnchorIds_(row) {
  const anchors = new Set();
  if (!Array.isArray(row)) return anchors;
  for (const colIdx of JOB_ROW_ANCHOR_COLS_) {
    const norm = normShiftCell_(row[colIdx]);
    if (!norm || norm === "-" || norm === "n/a" || norm === "none") continue;
    const isPlaceholder =
      colIdx !== 2 &&
      PLACEHOLDER_ANCHOR_PREFIXES_.some((prefix) => norm.startsWith(prefix));
    if (isPlaceholder) continue;
    anchors.add(`${colIdx}:${norm}`);
  }
  return anchors;
}

function extractOutgoingsRowNoteAppIds_(notesMap) {
  const byRow = new Map();
  if (!notesMap || typeof notesMap !== "object") return byRow;
  for (const [k, noteText] of Object.entries(notesMap)) {
    const parsed = parseNoteKey_(k);
    if (!parsed || typeof noteText !== "string" || !noteText) continue;
    const matches = [...noteText.matchAll(/\{App ID:\s*([^}]+?)\s*\}/gi)];
    if (matches.length === 0) continue;
    for (const m of matches) {
      const idNorm = normShiftCell_(m[1]);
      if (!idNorm || PLACEHOLDER_ANCHOR_PREFIXES_.some((p) => idNorm.startsWith(p))) continue;
      if (!byRow.has(parsed.r0)) byRow.set(parsed.r0, new Set());
      byRow.get(parsed.r0).add(idNorm);
    }
  }
  return byRow;
}

function rowsShareHighSignalPayload_(tabName, resolver, supaRow, sheetRow) {
  if (!Array.isArray(supaRow) || !Array.isArray(sheetRow)) return false;
  if (tabName === "Confirmed" || tabName === "Pipeline") {
    const cSupa = normShiftCell_(supaRow[0]);
    const cSheet = normShiftCell_(sheetRow[0]);
    const jSupa = normShiftCell_(supaRow[1]);
    const jSheet = normShiftCell_(sheetRow[1]);
    const sharesOneKeyCol =
      (Boolean(cSupa) && cSupa === cSheet) || (Boolean(jSupa) && jSupa === jSheet);
    if (!sharesOneKeyCol) return false;
    let comparable = 0;
    let matched = 0;
    for (const colIdx of JOB_HIGH_SIGNAL_IDENTITY_COLS_) {
      const a = normShiftCell_(supaRow[colIdx]);
      const b = normShiftCell_(sheetRow[colIdx]);
      if (!a || !b || TRIVIAL_SHIFT_VALUES_.has(a) || TRIVIAL_SHIFT_VALUES_.has(b)) continue;
      comparable++;
      if (a === b) matched++;
    }
    return comparable >= 2 && matched >= 2 && matched >= Math.ceil(comparable * 0.5);
  }

  const minNonKeyCol = resolver?.keyCols?.has(1) ? 2 : 1;
  const maxCols = Math.max(supaRow.length, sheetRow.length);
  let comparable = 0;
  let matched = 0;
  for (let c0 = minNonKeyCol; c0 < maxCols; c0++) {
    const a = normShiftCell_(supaRow[c0]);
    const b = normShiftCell_(sheetRow[c0]);
    if (!a || !b || TRIVIAL_SHIFT_VALUES_.has(a) || TRIVIAL_SHIFT_VALUES_.has(b)) continue;
    comparable++;
    if (a === b) matched++;
  }
  return comparable >= 2 && matched >= 2 && matched >= Math.ceil(comparable * 0.5);
}

function setsShareAny_(a, b) {
  if (!a || !b || a.size === 0 || b.size === 0) return false;
  for (const val of a) {
    if (b.has(val)) return true;
  }
  return false;
}

export function detectOutboundRowShiftHazard_(
  tabName,
  {
    outboundCellChanges = [],
    formulaCellsProtectedCount = 0,
    supaValues = [],
    sheetValues = [],
    supaNotes = null,
    sheetNotes = null,
    executedPreDiffCoreCount = 0,
    authorizedRowReorder = null,
  } = {}
) {
  const resolver = SHIFT_GUARDED_TABS.has(tabName) ? buildTabShiftKeyResolver_(tabName) : null;
  if (!resolver) {
    return {
      tripped: false,
      authorizedReorderUsed: false,
      reason: "",
      dominantOffset: null,
      shiftedMatchCount: 0,
      affectedRowCount: 0,
      formulaCellsProtectedCount: Number(formulaCellsProtectedCount || 0),
    };
  }
  const affectedRows = new Set();
  let keyColOverwrites = 0;
  for (const ch of outboundCellChanges || []) {
    if (!ch || !Number.isInteger(ch.row0) || ch.row0 < resolver.minRow0) continue;
    affectedRows.add(ch.row0);
    if (resolver.keyCols.has(ch.col0)) keyColOverwrites++;
  }

  const supaKeys = resolver.extractAll(supaValues);
  const sheetKeys = resolver.extractAll(sheetValues);
  const isJobTab = tabName === "Confirmed" || tabName === "Pipeline";
  const isOutgoingsTab = tabName === "Outgoings";
  const isSectionPrefixedTab = tabName === "Outgoings" || tabName === "Cash";
  const supaAnchors = isJobTab ? supaValues.map((row) => extractJobRowAnchorIds_(row)) : null;
  const sheetAnchors = isJobTab ? sheetValues.map((row) => extractJobRowAnchorIds_(row)) : null;
  const supaOutgNoteIds = isOutgoingsTab ? extractOutgoingsRowNoteAppIds_(supaNotes) : null;
  const sheetOutgNoteIds = isOutgoingsTab ? extractOutgoingsRowNoteAppIds_(sheetNotes) : null;

  const sheetRowsByKey = new Map();
  for (let r0 = resolver.minRow0; r0 < sheetKeys.length; r0++) {
    const k = sheetKeys[r0];
    if (!k) continue;
    if (!sheetRowsByKey.has(k)) sheetRowsByKey.set(k, []);
    sheetRowsByKey.get(k).push(r0);
  }

  // Claim exact same-row matches 1-to-1 first so identical sibling rows do not look shifted
  const usedSheetRows = new Set();
  for (let r0 = resolver.minRow0; r0 < supaKeys.length; r0++) {
    const sKey = supaKeys[r0];
    const hKey = sheetKeys[r0];
    if (sKey && sKey === hKey) {
      usedSheetRows.add(r0);
      continue;
    }
    if (!sKey || !hKey) continue;
    // Same-row in-place edit sharing an immutable project/invoice/expense or Outgoings App ID anchor
    if (
      (isJobTab && setsShareAny_(supaAnchors[r0], sheetAnchors[r0])) ||
      (isOutgoingsTab && setsShareAny_(supaOutgNoteIds.get(r0), sheetOutgNoteIds.get(r0)))
    ) {
      usedSheetRows.add(r0);
      continue;
    }
    // Same-row rename fallback when the new key does not already exist elsewhere on the sheet
    // and the row preserves high-signal non-key payload columns at the exact same row index.
    if (!sheetRowsByKey.has(sKey)) {
      if (isSectionPrefixedTab) {
        const sPrefix = sKey.slice(0, sKey.indexOf(":") + 1);
        const hPrefix = hKey.slice(0, hKey.indexOf(":") + 1);
        if (sPrefix && sPrefix !== hPrefix) continue;
      }
      if (rowsShareHighSignalPayload_(tabName, resolver, supaValues[r0], sheetValues[r0])) {
        usedSheetRows.add(r0);
      }
    }
  }

  const offsetCounts = new Map();
  const shiftedRowPairs = [];
  for (const r0 of affectedRows) {
    const supaKey = supaKeys[r0] || "";
    if (!supaKey) continue;
    if (sheetKeys[r0] === supaKey) continue;
    const candidates = (sheetRowsByKey.get(supaKey) || []).filter((candR0) => {
      if (usedSheetRows.has(candR0)) return false;
      if (
        isJobTab &&
        supaAnchors[r0]?.size > 0 &&
        sheetAnchors[candR0]?.size > 0 &&
        !setsShareAny_(supaAnchors[r0], sheetAnchors[candR0])
      ) {
        return false;
      }
      if (
        isOutgoingsTab &&
        supaOutgNoteIds.get(r0)?.size > 0 &&
        sheetOutgNoteIds.get(candR0)?.size > 0 &&
        !setsShareAny_(supaOutgNoteIds.get(r0), sheetOutgNoteIds.get(candR0))
      ) {
        return false;
      }
      return true;
    });
    if (candidates.length === 0) continue;
    let bestTarget = candidates[0];
    let bestDist = Math.abs(bestTarget - r0);
    for (let i = 1; i < candidates.length; i++) {
      const dist = Math.abs(candidates[i] - r0);
      if (dist < bestDist) {
        bestDist = dist;
        bestTarget = candidates[i];
      }
    }
    usedSheetRows.add(bestTarget);
    const offset = bestTarget - r0;
    offsetCounts.set(offset, (offsetCounts.get(offset) || 0) + 1);
    shiftedRowPairs.push({ fromR0: r0, toR0: bestTarget });
  }

  let dominantOffset = null;
  let shiftedMatchCount = 0;
  for (const [d, cnt] of offsetCounts.entries()) {
    if (cnt > shiftedMatchCount) {
      shiftedMatchCount = cnt;
      dominantOffset = d;
    }
  }

  const protCount = Number(formulaCellsProtectedCount || 0);
  const tripA = affectedRows.size >= 5 && protCount >= 2 && shiftedMatchCount >= 3;
  const tripB = executedPreDiffCoreCount === 0 && keyColOverwrites >= 8 && shiftedMatchCount >= 5;
  const tripSmallShift =
    shiftedMatchCount >= 1 &&
    (executedPreDiffCoreCount === 0
      ? keyColOverwrites >= 1 || protCount >= 1 || shiftedMatchCount >= 2
      : protCount >= 1 && affectedRows.size >= 2);
  const rawTripped = tripA || tripB || tripSmallShift;
  const permitValid = Boolean(
    authorizedRowReorder &&
    Number.isInteger(authorizedRowReorder.minRow0) &&
    Number.isInteger(authorizedRowReorder.maxRow0) &&
    authorizedRowReorder.minRow0 >= 0 &&
    authorizedRowReorder.maxRow0 >= authorizedRowReorder.minRow0 &&
    (!authorizedRowReorder.expiresAt || Date.parse(authorizedRowReorder.expiresAt) > Date.now())
  );
  const authorizedReorderUsed = Boolean(
    rawTripped &&
    permitValid &&
    protCount === 0 &&
    shiftedRowPairs.length > 0 &&
    shiftedRowPairs.every(
      ({ fromR0, toR0 }) =>
        fromR0 >= authorizedRowReorder.minRow0 &&
        fromR0 <= authorizedRowReorder.maxRow0 &&
        toR0 >= authorizedRowReorder.minRow0 &&
        toR0 <= authorizedRowReorder.maxRow0
    )
  );
  const tripped = rawTripped && !authorizedReorderUsed;
  const reason = tripped
    ? `Row-shift circuit breaker tripped on ${tabName}: ${affectedRows.size} affected row(s), ${protCount} protected formula cell(s), ${shiftedMatchCount} row(s) shifted by offset ${dominantOffset > 0 ? `+${dominantOffset}` : dominantOffset} (preDiffShifts=${executedPreDiffCoreCount}).`
    : "";

  return {
    tripped,
    authorizedReorderUsed,
    reason,
    dominantOffset,
    shiftedMatchCount,
    affectedRowCount: affectedRows.size,
    formulaCellsProtectedCount: protCount,
  };
}

/**
 * Main bidirectional synchronization routine for a single client.
 * - `direction`: `"inbound_check"` | `"inbound"` | `"outbound"` | `"both"`
 */
export async function checkAndSyncClientSheetBridge(
  clientName,
  { direction = "both", force = false, allowDryRunApplyInbound = false, dirtyTabsHint = null, _rerunDepth = 0 } = {}
) {
  if (!isSupabaseConfigured()) throw new Error("Supabase is not configured.");
  const ctx = await resolveSupabaseSheetContext({ clientName });
  if (!ctx) throw new Error(`Client "${clientName}" not found.`);
  if (ctx.clientMode !== "supabase") {
    return { skipped: true, reason: `Client portal mode is "${ctx.clientMode}", expected "supabase".` };
  }
  if (!ctx.clientSheetId || isVirtualSupabaseSheetId(ctx.clientSheetId)) {
    return { skipped: true, reason: "No Google Client Sheet linked for this tenant." };
  }

  const mode = String(ctx.sheetBridgeMode || "off").toLowerCase();
  if (mode === "off" && !force) {
    return { skipped: true, reason: "Sheet bridge mode is off." };
  }
  const effectiveMode = mode === "live" ? "live" : "dry_run";
  const key = normalizeKey_(ctx.clientName);

  const wantsOutboundOuter = direction === "outbound" || direction === "both";

  if (_inFlightBridgeByClient.has(key)) {
    const callerArrivedAt = Date.now();
    const existingInFlight = _inFlightBridgeByClient.get(key);
    if (
      wantsOutboundOuter &&
      effectiveMode === "live" &&
      _rerunDepth === 0 &&
      (existingInFlight?._startedAt || 0) <= callerArrivedAt
    ) {
      if (redisClient?.isOpen) {
        const dirtyToPreserve =
          Array.isArray(dirtyTabsHint) && dirtyTabsHint.length > 0
            ? dirtyTabsHint.filter((t) => BRIDGE_ALL_SYNCED_TABS.includes(t))
            : BRIDGE_ALL_SYNCED_TABS;
        markBridgeDirtyTabsInRedis_(key, dirtyToPreserve, { bumpSeq: true, markRerun: true });
      }
      await existingInFlight.catch(() => {});
      const nextInFlight = _inFlightBridgeByClient.get(key);
      if (nextInFlight && (nextInFlight._startedAt || 0) >= callerArrivedAt) {
        return await nextInFlight;
      }
      return await checkAndSyncClientSheetBridge(ctx.clientName, {
        direction,
        force,
        allowDryRunApplyInbound,
        dirtyTabsHint,
        _rerunDepth: 1,
      });
    }
    return await existingInFlight;
  }

  const runPromise = (async () => {
    const requireRedisLock = effectiveMode === "live" && wantsOutboundOuter;
    const lockToken = await acquireRedisBridgeLock_(key, 90, { failClosed: requireRedisLock });
    if (!lockToken && !force) {
      if (requireRedisLock && !redisClient?.isOpen) {
        return {
          skipped: true,
          lockUnavailable: true,
          reason: "Bridge lock unavailable (Redis offline) — failing closed to prevent concurrent sheet corruption.",
        };
      }
      // If an outbound edit arrived while another serverless instance holds the lock, preserve dirty markers
      // and signal the lock-holder to run a follow-up outbound flush once the lock releases.
      if (wantsOutboundOuter && effectiveMode === "live" && redisClient?.isOpen) {
        const dirtyToPreserve =
          Array.isArray(dirtyTabsHint) && dirtyTabsHint.length > 0
            ? dirtyTabsHint.filter((t) => BRIDGE_ALL_SYNCED_TABS.includes(t))
            : BRIDGE_ALL_SYNCED_TABS;
        markBridgeDirtyTabsInRedis_(key, dirtyToPreserve, { bumpSeq: true, markRerun: true });
      }
      return { skipped: true, reason: "Another bridge sync is already in progress." };
    }

    let startSeq = null;
    if (redisClient?.isOpen) {
      try {
        startSeq = await redisClient.get(`pulse:sheet_bridge_seq:${key}`);
      } catch { }
    }

    const supabase = getSupabaseAdmin();
    try {
      const { rawDrive, rawSheets, serviceAccountEmails } = getPrimaryRawGoogleClients();
      if (!rawDrive || !rawSheets) {
        throw new Error("Primary Google Service Account Drive/Sheets clients unavailable.");
      }

      const [clientRowRes, baseline, driveMeta, tkiCommRes] = await Promise.all([
        supabase
          .from("clients")
          .select("metadata")
          .eq("client_name", ctx.clientName)
          .maybeSingle(),
        loadBaselineRecord_(supabase, ctx),
        fetchDriveVersionMeta_(rawDrive, ctx.clientSheetId),
        ctx.clientId
          ? supabase
              .from("tenant_key_info")
              .select("key_info_extra")
              .eq("client_id", ctx.clientId)
              .maybeSingle()
          : Promise.resolve({ data: null }),
      ]);
      const bridgeCommissionsEnabled = Boolean(tkiCommRes?.data?.key_info_extra?.commissions?.enabled);

      const curMeta = clientRowRes?.data?.metadata || {};
      const curState = curMeta.sheet_bridge_state || {};
      const lastSyncedVersion = String(baseline.driveVersion || curState.lastSyncedDriveVersion || "");
      const lastPulseWrittenVersion = String(curState.lastPulseWrittenVersion || "");

      const lastOutboundMs = curState.lastOutboundAt ? new Date(curState.lastOutboundAt).getTime() : 0;
      const isRecentSaWrite =
        Boolean(driveMeta.lastModifyingEmail && serviceAccountEmails.includes(driveMeta.lastModifyingEmail)) &&
        Date.now() - lastOutboundMs < 20000;

      const driveVersionChanged = Boolean(
        driveMeta.version &&
        driveMeta.version !== lastSyncedVersion &&
        driveMeta.version !== lastPulseWrittenVersion &&
        !isRecentSaWrite
      );
      const initialSheetUnchanged = Boolean(
        !driveVersionChanged &&
        driveMeta.version &&
        (String(driveMeta.version) === lastSyncedVersion ||
          (lastPulseWrittenVersion && String(driveMeta.version) === lastPulseWrittenVersion))
      );

      const hasUnmigratedNoteTabs = BRIDGE_BIDIRECTIONAL_TABS.some(
        (t) =>
          BRIDGE_NOTE_TABS.has(t) &&
          Number(baseline.tabs?.[t]?.noteBoundsVersion || baseline.noteBoundsVersion || 1) <
          CURRENT_NOTE_BOUNDS_VERSION
      );
      const wantsInbound =
        direction === "inbound" ||
        direction === "inbound_check" ||
        direction === "both";
      const wantsOutbound = direction === "outbound" || direction === "both";
      const forceInboundFetch = direction === "inbound" || force;
      const canPullInbound = Boolean(
        wantsInbound && (driveVersionChanged || forceInboundFetch || (direction !== "inbound_check" && hasUnmigratedNoteTabs))
      );

      // Fast-path exit on pure inbound read check (~60ms Drive metadata check only!)
      if (direction === "inbound_check" && !driveVersionChanged && !force) {
        return {
          success: true,
          mode: effectiveMode,
          checked: true,
          driveVersion: driveMeta.version,
          inboundChanged: false,
          outboundChanged: false,
        };
      }

      let redisDirtyTabs = [];
      if (redisClient?.isOpen) {
        try {
          redisDirtyTabs = await redisClient.sMembers(`pulse:sheet_bridge_dirty:${key}`);
        } catch { }
      }

      _clientNameByBridgeKey.set(key, ctx.clientName);
      const queuedStructOps = await loadPendingStructuralOps_(key, { clientName: ctx.clientName, baseline });
      const isCoreRowShift_ = (req) =>
        Boolean(
          req?.moveDimension?.source?.dimension === "ROWS" ||
          req?.insertDimension?.range?.dimension === "ROWS" ||
          req?.deleteDimension?.range?.dimension === "ROWS"
        );
      const coreRowShiftOps = queuedStructOps.filter((op) => isCoreRowShift_(op.req));
      const cosmeticGroupOps = queuedStructOps.filter((op) => !isCoreRowShift_(op.req));
      let executedPreDiffCoreCount = 0;

      // Phase 1 FIRST (before reading Google Sheet or computing diffs):
      // Execute queued structural row shifts on the live Google Sheet AND mirror them onto baseline
      // so computeThreeWayTabMerge compares identical post-shift row coordinates.
      if (wantsOutbound && effectiveMode === "live" && coreRowShiftOps.length > 0) {
        const preShiftMeta = await withRetry(() =>
          rawSheets.spreadsheets.get({
            spreadsheetId: ctx.clientSheetId,
            fields: "sheets(properties(sheetId,title,gridProperties))",
          })
        );
        const preShiftPropsByTitle = createSafeMap_();
        const preRowCountByTab = createSafeMap_();
        for (const sh of preShiftMeta?.data?.sheets || []) {
          const tName = sh.properties?.title;
          if (!tName || PROTOTYPE_KEYS.has(tName)) continue;
          const sId = sh.properties?.sheetId;
          const rCount = Math.max(1, Number(sh.properties?.gridProperties?.rowCount || 0));
          preShiftPropsByTitle[tName] = { sheetId: sId, rowCount: rCount };
          preRowCountByTab[tName] = rCount;
        }
        const preDiffCoreBatch = [];
        const executedPreDiffIds = new Set();
        const opsByTabForBaseline = createSafeMap_();
        const jobTabTemplateCache = createSafeMap_();
        const getPreShiftJobTabTemplates_ = async (tabName) => {
          if (tabName !== "Confirmed" && tabName !== "Pipeline") return null;
          if (jobTabTemplateCache[tabName]) return jobTabTemplateCache[tabName];
          const tRes = await withRetry(() =>
            rawSheets.spreadsheets.values.get({
              spreadsheetId: ctx.clientSheetId,
              range: `${tabName}!A1:DC25`,
              valueRenderOption: "FORMULA",
            })
          ).catch(() => null);
          const tForms = tRes?.data?.values || [];
          const info = {
            isJobCosting: isJobCostingStyle({ headers: tForms[0] || [] }),
            ...extractCanonicalJobTabFormulaTemplates_(tForms),
          };
          jobTabTemplateCache[tabName] = info;
          return info;
        };

        for (const op of coreRowShiftOps) {
          let realGid = preShiftPropsByTitle[op.tabName]?.sheetId;
          if (realGid === null || realGid === undefined) {
            realGid = await getSheetGid(rawSheets, ctx.clientSheetId, op.tabName).catch(() => null);
          }
          if (realGid === null || realGid === undefined) continue;
          if (op.opId) executedPreDiffIds.add(op.opId);
          executedPreDiffCoreCount++;
          if (op.tabName) {
            if (!opsByTabForBaseline[op.tabName]) opsByTabForBaseline[op.tabName] = [];
            opsByTabForBaseline[op.tabName].push(op);
          }

          const rewritten = rewriteStructuralRequestSheetId_(op.req, realGid);
          const delRange = op.req?.deleteDimension?.range;
          const insRange = op.req?.insertDimension?.range;
          const mov = op.req?.moveDimension;
          if (mov?.source?.dimension === "ROWS" && op.tabName) {
            const neededMax = Math.max(Number(mov.source.endIndex || 0), Number(mov.destinationIndex || 0));
            const curRows = preRowCountByTab[op.tabName] || 0;
            if (curRows > 0 && neededMax > curRows) {
              preDiffCoreBatch.push({
                insertDimension: {
                  range: {
                    sheetId: realGid,
                    dimension: "ROWS",
                    startIndex: curRows,
                    endIndex: neededMax + 15,
                  },
                  inheritFromBefore: true,
                },
              });
              if (op.tabName === "Confirmed" || op.tabName === "Pipeline") {
                const tmpl = await getPreShiftJobTabTemplates_(op.tabName);
                preDiffCoreBatch.push(
                  ...buildCanonicalInsertedRowFormulaRequests_({
                    tabName: op.tabName,
                    sheetId: realGid,
                    startIndex: curRows,
                    endIndex: neededMax + 15,
                    isJobCosting: Boolean(tmpl?.isJobCosting),
                    commissionsEnabled: bridgeCommissionsEnabled,
                    canonicalBwTemplate: tmpl?.canonicalBwTemplate || null,
                    canonicalDcTemplate: tmpl?.canonicalDcTemplate || null,
                  })
                );
              }
              preRowCountByTab[op.tabName] = neededMax + 15;
            }
            if (Number(mov.destinationIndex || 0) > Number(mov.source.endIndex || 0)) {
              preDiffCoreBatch.push({
                updateDimensionProperties: {
                  range: {
                    sheetId: realGid,
                    dimension: "ROWS",
                    startIndex: Number(mov.source.startIndex || 0),
                    endIndex: Number(mov.source.endIndex || 0),
                  },
                  properties: { hiddenByUser: false },
                  fields: "hiddenByUser",
                },
              });
            }
          }
          preDiffCoreBatch.push(rewritten);
          if (insRange?.dimension === "ROWS" && (op.tabName === "Confirmed" || op.tabName === "Pipeline")) {
            const tmpl = await getPreShiftJobTabTemplates_(op.tabName);
            preDiffCoreBatch.push(
              ...buildCanonicalInsertedRowFormulaRequests_({
                tabName: op.tabName,
                sheetId: realGid,
                startIndex: Number(insRange.startIndex || 0),
                endIndex: Number(insRange.endIndex || 0),
                isJobCosting: Boolean(tmpl?.isJobCosting),
                commissionsEnabled: bridgeCommissionsEnabled,
                canonicalBwTemplate: tmpl?.canonicalBwTemplate || null,
                canonicalDcTemplate: tmpl?.canonicalDcTemplate || null,
              })
            );
          }
          if (op.tabName) {
            if (delRange?.dimension === "ROWS") {
              preRowCountByTab[op.tabName] = Math.max(
                1,
                (preRowCountByTab[op.tabName] || 1) -
                Math.max(0, Number(delRange.endIndex) - Number(delRange.startIndex))
              );
            } else if (insRange?.dimension === "ROWS") {
              preRowCountByTab[op.tabName] =
                (preRowCountByTab[op.tabName] || 0) +
                Math.max(0, Number(insRange.endIndex) - Number(insRange.startIndex));
            }
          }
        }

        if (preDiffCoreBatch.length > 0) {
          await withRetry(() =>
            rawSheets.spreadsheets.batchUpdate({
              spreadsheetId: ctx.clientSheetId,
              requestBody: { requests: preDiffCoreBatch },
            })
          );
          if (executedPreDiffIds.size > 0) {
            await clearPendingStructuralOpsById_(key, executedPreDiffIds, { clientName: ctx.clientName });
            baseline.pendingStructuralOps = (baseline.pendingStructuralOps || []).filter(
              (op) => op?.opId && !executedPreDiffIds.has(op.opId)
            );
            baseline.executedStructOpIds = [
              ...new Set([...(baseline.executedStructOpIds || []), ...executedPreDiffIds]),
            ];
          }
          for (const [tName, tOps] of Object.entries(opsByTabForBaseline)) {
            if (PROTOTYPE_KEYS.has(tName)) continue;
            baseline.tabs[tName] = applyCoreRowShiftOpsToTabBaseline_(
              baseline.tabs?.[tName] || { values: [], notes: createSafeMap_(), noteBoundsVersion: baseline.noteBoundsVersion || 1 },
              tOps
            );
          }
          const postShiftDriveMeta = await fetchDriveVersionMeta_(rawDrive, ctx.clientSheetId).catch(() => null);
          if (postShiftDriveMeta?.version) {
            driveMeta.version = postShiftDriveMeta.version;
            driveMeta.modifiedTime = postShiftDriveMeta.modifiedTime || driveMeta.modifiedTime;
          }
          await saveBaselineRecord_(supabase, ctx, {
            driveVersion: driveMeta.version || baseline.driveVersion,
            tabs: baseline.tabs,
            noteBoundsVersion: baseline.noteBoundsVersion || 1,
          });
        }
      }

      const canSkipIdleRealSheetFetch =
        !canPullInbound &&
        !force &&
        !dirtyTabsHint &&
        redisClient?.isOpen &&
        redisDirtyTabs.length === 0 &&
        queuedStructOps.length === 0 &&
        !hasUnmigratedNoteTabs &&
        Boolean(baseline.driveVersion) &&
        String(baseline.driveVersion) === String(driveMeta.version || "") &&
        BRIDGE_ALL_SYNCED_TABS.every((t) => Array.isArray(baseline.tabs?.[t]?.values) && baseline.tabs[t].values.length > 0);

      if (canSkipIdleRealSheetFetch && ctx.clientId && baseline.updatedAt) {
        try {
          const latestSourceMs = await getLatestBridgeSourceUpdatedAtMs_(supabase, ctx);
          const baseMs = Date.parse(baseline.updatedAt);
          if (Number.isFinite(latestSourceMs) && Number.isFinite(baseMs) && latestSourceMs <= baseMs - 2000) {
            return {
              success: true,
              mode: effectiveMode,
              checked: true,
              skippedIdle: true,
              driveVersion: driveMeta.version,
              inboundChanged: false,
              outboundChanged: false,
            };
          }
        } catch {
          // Fall through to full check on DB error
        }
      }

      const needRealSheetFetch = canPullInbound || wantsOutbound;

      const structDirtyTabs = queuedStructOps.map((op) => op.tabName).filter(Boolean);
      const scopedDirtyTabs = [
        ...new Set([
          ...(Array.isArray(dirtyTabsHint) ? dirtyTabsHint : []),
          ...redisDirtyTabs,
          ...structDirtyTabs,
        ]),
      ].filter((t) => BRIDGE_ALL_SYNCED_TABS.includes(t));

      const canScopeToDirtyTabsOnly =
        wantsOutbound &&
        !force &&
        !canPullInbound &&
        scopedDirtyTabs.length > 0;

      const codecMode = resolveBridgeCodecMode_(ctx);
      const isDirectSqlCodec = codecMode === "direct_sql";
      let sheetBundle = null;
      const preloadedSupaByTab = createSafeMap_();
      const preloadedRevByTab = createSafeMap_();
      let preloadedDirectBatch = null;
      if (needRealSheetFetch) {
        const tabsToLoad = selectBridgeTabsToLoad({
          canScopeToDirtyTabsOnly,
          scopedDirtyTabs,
          canPullInbound,
          wantsOutbound,
        });
        const jobLoadPromise = Promise.all(
          ["Confirmed", "Pipeline"].map(async (tName) => {
            if (!tabsToLoad.includes(tName)) return null;
            preloadedRevByTab[tName] = getTabWriteRevision_(ctx.clientName, "client", tName);
            return [tName, null];
          })
        );
        const deliveredTargetCoord = resolveDeliveredTargetCoord_(ctx);
        const fallbackDeliveredVal = deliveredTargetCoord
          ? baseline.tabs?.Delivered?.values?.[deliveredTargetCoord.row0]?.[deliveredTargetCoord.col0]
          : undefined;
        if (isDirectSqlCodec || codecMode === "shadow") {
          preloadedDirectBatch = await projectRelationalTabsForBridge(
            ctx,
            tabsToLoad.filter((t) => BRIDGE_ALL_SYNCED_TABS.includes(t) || t === "OutgNotes"),
            {
              includeNotes: true,
              fallbackDeliveredD81: fallbackDeliveredVal,
              keyInfoBaselineGrid: baseline.tabs?.KeyInfo?.values || null,
            }
          ).catch((projErr) => {
            if (isDirectSqlCodec) throw projErr;
            return null;
          });
        }
        const loadedJobPairs = await jobLoadPromise;
        const minRowHorizonByTab = createSafeMap_();
        for (const pair of loadedJobPairs) {
          if (!pair) continue;
          const [tName, legacyJobRec] = pair;
          const supaRec = isDirectSqlCodec ? preloadedDirectBatch?.[tName] || null : legacyJobRec;
          if (supaRec) {
            preloadedSupaByTab[tName] = supaRec;
            if (codecMode === "shadow" && legacyJobRec && preloadedDirectBatch?.[tName]) {
              const sDiffs = compareBridgeProjectedEditableCells(tName, legacyJobRec, preloadedDirectBatch[tName], {
                isEditableCellFn: isCellInEditableBridgePosition,
                areEquivalentFn: areBridgeCellsEquivalent,
                isTextOnlyCellFn: isBridgeTextOnlyCell_,
                isWithinNoteBoundsFn: isCoordWithinFetchedNoteBounds_,
                noteTabs: BRIDGE_NOTE_TABS,
                colToLetterFn: colIdx0ToLetter,
              });
              if (sDiffs.length > 0) {
                console.warn(
                  `[bridge-codec-shadow] ${ctx.clientName} ${tName} diffCount=${sDiffs.length}`,
                  JSON.stringify(sDiffs.slice(0, 5))
                );
              }
            }
          }
          const supaLast = findLastActiveJobRowCount_(supaRec?.values_grid || []);
          const baseLast = findLastActiveJobRowCount_(baseline.tabs?.[tName]?.values || []);
          minRowHorizonByTab[tName] = Math.max(supaLast, baseLast);
        }
        sheetBundle = await fetchRealSheetTabsAndNotes_(rawSheets, ctx.clientSheetId, tabsToLoad, {
          minRowHorizonByTab,
        });
      }

      const mergeResults = [];
      const tabGridsMap = createSafeMap_();
      const inboundAppliedTabs = [];
      const allInboundDiffs = [];
      const allOutboundDiffs = [];
      const allConflicts = [];
      let totalFormulaProtected = 0;
      const outboundValueRanges = [];
      const outboundNoteRequests = [];
      let outboundOutgoingsNoteChanges = [];
      let inboundOutgoingsNoteChanges = [];
      const nextBaselineTabs = { ...baseline.tabs };
      const maxTargetRowByTab = createSafeMap_();
      const maxTargetColByTab = createSafeMap_();
      const mergedRevByTab = createSafeMap_();

      const tabsToProcess = canScopeToDirtyTabsOnly
        ? scopedDirtyTabs
        : wantsOutbound
          ? BRIDGE_ALL_SYNCED_TABS
          : BRIDGE_BIDIRECTIONAL_TABS;

      const hasJobsTabInPass = tabsToProcess.includes("Confirmed") || tabsToProcess.includes("Pipeline");
      const [extLinksByTab, formulaOverridesByTab, { activeByTab: activeReordersByTab, expiredTabs: expiredReorderTabs }] = await Promise.all([
        hasJobsTabInPass
          ? loadExternallyLinkedCellsByTab_(supabase, ctx.clientId)
          : Promise.resolve({ Confirmed: new Set(), Pipeline: new Set() }),
        loadFormulaOverridesByTab_(supabase, ctx.clientId),
        loadAuthorizedRowReordersByTab_(supabase, ctx.clientId),
      ]);
      const allConsumedFormulaOverrides = [];
      const consumedAuthorizedRowReorders = (expiredReorderTabs || []).map((t) => ({
        tabName: t,
        expiredOnly: true,
      }));

      let bootstrappedBaselineTab = false;

      for (const tabName of tabsToProcess) {
        const sheetTab = sheetBundle?.resultByTab?.[tabName];
        if (!sheetTab) continue;

        const curRev = getTabWriteRevision_(ctx.clientName, "client", tabName);
        const hasFreshPreload = Boolean(preloadedSupaByTab[tabName]) && preloadedRevByTab[tabName] === curRev;
        const deliveredTargetCoordForLoop = resolveDeliveredTargetCoord_(ctx);
        const supaRec = hasFreshPreload
          ? preloadedSupaByTab[tabName]
          : await loadBridgeProjectedTabRecord_(ctx, tabName, rawSheets, {
              includeNotes: true,
              preloadedDirectBatch,
              fallbackDeliveredD81: deliveredTargetCoordForLoop
                ? baseline.tabs?.Delivered?.values?.[deliveredTargetCoordForLoop.row0]?.[deliveredTargetCoordForLoop.col0]
                : undefined,
              keyInfoBaselineGrid: baseline.tabs?.KeyInfo?.values || null,
            }).catch(() => null);
        if (!supaRec) continue;
        mergedRevByTab[tabName] = hasFreshPreload
          ? curRev
          : getTabWriteRevision_(ctx.clientName, "client", tabName);

        tabGridsMap[tabName] = {
          supaValues: supaRec.values_grid || [],
          sheetValues: sheetTab.values || [],
        };

        const hasExistingBaselineTab = Boolean(
          baseline.tabs &&
          Object.prototype.hasOwnProperty.call(baseline.tabs, tabName) &&
          Array.isArray(baseline.tabs[tabName]?.values)
        );
        if (!hasExistingBaselineTab) {
          bootstrappedBaselineTab = true;
        }
        const baseTab = hasExistingBaselineTab
          ? baseline.tabs[tabName]
          : {
            values: sheetTab.values || [],
            notes: cloneSafeNotes_(sheetTab.notes),
            noteBoundsVersion: CURRENT_NOTE_BOUNDS_VERSION,
          };
        const tabNoteBoundsVer = Number(baseTab.noteBoundsVersion || baseline.noteBoundsVersion || 1);
        const merge = computeThreeWayTabMerge({
          tabName,
          baselineValues: baseTab.values,
          baselineNotes: baseTab.notes,
          sheetValues: sheetTab.values,
          sheetFormulas: sheetTab.formulas,
          sheetNotes: sheetTab.notes,
          supaValues: supaRec.values_grid || [],
          supaFormulas: supaRec.formulas_grid || supaRec.values_grid || [],
          supaNotes: supaRec.notes_grid || {},
          applyOutboundToBaseline: Boolean(wantsOutbound && effectiveMode === "live"),
          allowInbound: hasExistingBaselineTab ? canPullInbound : false,
          supportsNotesOverride: sheetBundle?.notesFetchFailed ? false : null,
          fetchedNoteBounds: sheetBundle?.fetchedNoteBoundsByTab || null,
          maxRowBound: sheetTab.scannedRowLimit || null,
          baselineNoteBoundsVersion: tabNoteBoundsVer,
          externallyLinkedCells: extLinksByTab[tabName]?.size ? extLinksByTab[tabName] : null,
          formulaOverrideCells: formulaOverridesByTab[tabName]?.size ? formulaOverridesByTab[tabName] : null,
          directRelationalProjection: isDirectSqlCodec,
          sheetUnchanged: Boolean(hasExistingBaselineTab && initialSheetUnchanged),
          authorizedRowReorder: activeReordersByTab?.[tabName] || null,
          deliveredTargetCoord: resolveDeliveredTargetCoord_(ctx),
        });
        if (tabName === "Outgoings" && Array.isArray(merge.inboundNoteChanges) && merge.inboundNoteChanges.length > 0) {
          normalizeInboundOutgoingsCopiedPlaceholders_(merge, {
            supaValues: supaRec.values_grid || [],
            sheetValues: sheetTab.values || [],
            wantsOutbound,
            effectiveMode,
          });
        }
        mergeResults.push({ tabName, merge, supaRec, sheetTab });
        if (Array.isArray(merge.consumedFormulaOverrides) && merge.consumedFormulaOverrides.length > 0) {
          allConsumedFormulaOverrides.push(...merge.consumedFormulaOverrides);
        }

        if (merge.inboundCellChanges.length > 0 || merge.inboundNoteChanges.length > 0) {
          allInboundDiffs.push(
            ...merge.inboundCellChanges,
            ...merge.inboundNoteChanges.map((n) => ({ ...n, isNote: true }))
          );
          inboundAppliedTabs.push(tabName);
          if (tabName === "Outgoings" && merge.inboundNoteChanges.length > 0) {
            inboundOutgoingsNoteChanges = merge.inboundNoteChanges;
          }
        }
        if (merge.outboundCellChanges.length > 0 || merge.outboundNoteChanges.length > 0) {
          allOutboundDiffs.push(
            ...merge.outboundCellChanges,
            ...merge.outboundNoteChanges.map((n) => ({ ...n, isNote: true }))
          );
        }
        if (merge.conflicts.length > 0) {
          allConflicts.push(...merge.conflicts);
        }
        totalFormulaProtected += merge.formulaCellsProtectedCount;

        if (wantsOutbound && merge.outboundCellChanges.length > 0) {
          for (const ch of merge.outboundCellChanges) {
            const curMax = maxTargetRowByTab[tabName] || 0;
            if (ch.row0 + 1 > curMax) maxTargetRowByTab[tabName] = ch.row0 + 1;
            const curMaxC = maxTargetColByTab[tabName] || 0;
            if (ch.col0 + 1 > curMaxC) maxTargetColByTab[tabName] = ch.col0 + 1;
          }
          outboundValueRanges.push(...coalesceRowChangesToBatchRanges(tabName, merge.outboundCellChanges));
        }
        if (wantsOutbound && merge.outboundNoteChanges.length > 0) {
          for (const n of merge.outboundNoteChanges) {
            const curMax = maxTargetRowByTab[tabName] || 0;
            if (n.row0 + 1 > curMax) maxTargetRowByTab[tabName] = n.row0 + 1;
            const curMaxC = maxTargetColByTab[tabName] || 0;
            if (n.col0 + 1 > curMaxC) maxTargetColByTab[tabName] = n.col0 + 1;
          }
          outboundNoteRequests.push(...buildUpdateCellsNoteRequests_(sheetTab.sheetId, merge.outboundNoteChanges));
          if (tabName === "Outgoings") {
            outboundOutgoingsNoteChanges = merge.outboundNoteChanges;
          }
        }

        const tabUpgradedNotes =
          BRIDGE_NOTE_TABS.has(tabName) &&
          !sheetBundle?.notesFetchFailed &&
          (canPullInbound || (wantsOutbound && effectiveMode === "live"));
        nextBaselineTabs[tabName] = {
          values: merge.nextBaselineValues,
          notes: merge.nextBaselineNotes,
          noteBoundsVersion: tabUpgradedNotes
            ? CURRENT_NOTE_BOUNDS_VERSION
            : Number(baseTab.noteBoundsVersion || baseline.noteBoundsVersion || 1),
        };
      }

      const shouldApplyInboundNow =
        inboundAppliedTabs.length > 0 &&
        wantsInbound &&
        (effectiveMode === "live" || allowDryRunApplyInbound);

      // Mirror Outgoings notes (outbound, applied inbound, and any blank/drifted OutgNotes!G13:AV111 cells) into OutgNotes on Google Sheet
      const combinedOutgNoteChangesForSheet = [
        ...outboundOutgoingsNoteChanges,
        ...(shouldApplyInboundNow ? inboundOutgoingsNoteChanges : []),
      ];
      if (wantsOutbound && sheetBundle?.resultByTab?.OutgNotes) {
        const outgMirrorByCoord = new Map();
        for (const ch of combinedOutgNoteChangesForSheet) {
          if (!ch || !Number.isInteger(ch.row0) || !Number.isInteger(ch.col0)) continue;
          outgMirrorByCoord.set(`${ch.row0}:${ch.col0}`, ch);
        }
        const outgMr = mergeResults.find((mr) => mr.tabName === "Outgoings");
        if (outgMr?.merge?.mergedNotes) {
          const authOutNotes = outgMr.merge.mergedNotes;
          const curOutgNotesVals = sheetBundle.resultByTab.OutgNotes.values || [];
          const outgNoteMirrorCols = [0];
          for (let c0 = 6; c0 <= 47; c0++) outgNoteMirrorCols.push(c0);
          for (let r0 = 12; r0 <= 110; r0++) {
            for (const c0 of outgNoteMirrorCols) {
              const coordKey = `${r0}:${c0}`;
              if (outgMirrorByCoord.has(coordKey)) continue;
              const expectedNote = String(authOutNotes[coordKey] || "");
              const sheetOnVal = String(curOutgNotesVals?.[r0]?.[c0] || "");
              if (expectedNote !== sheetOnVal) {
                outgMirrorByCoord.set(coordKey, { row0: r0, col0: c0, to: expectedNote });
              }
            }
          }
        }
        if (outgMirrorByCoord.size > 0) {
          const outgNotesRanges = buildOutgNotesMirrorUpdates(
            [...outgMirrorByCoord.values()],
            sheetBundle.resultByTab.OutgNotes.values || []
          );
          outboundValueRanges.push(...outgNotesRanges);
        }
      }
      if (wantsOutbound && sheetBundle?.resultByTab?.Outgoings) {
        const outgMr = mergeResults.find((mr) => mr.tabName === "Outgoings");
        const hasEmpCommExpense =
          Boolean(preloadedDirectBatch?.inputsBundle?.outgoingItems?.some((it) => isEmployeeCommissionOutgoingRow(it))) ||
          Boolean(
            outgMr &&
              (outgMr.supaRec?.values_grid || [])
                .slice(125, 224)
                .some((r) => isEmployeeCommissionExpenseLabel(r?.[0]))
          );
        if (hasEmpCommExpense) {
          const salaryFormulaRanges = buildOutboundEmployeeCommissionSalaryRowFormulaRanges(
            sheetBundle.resultByTab.Outgoings.formulas || []
          );
          outboundValueRanges.push(...salaryFormulaRanges);
        }
      }

      let finalDriveVersion = driveMeta.version;
      let finalModifiedTime = driveMeta.modifiedTime;
      const hasOutgoingsDeliveryPctFormatHeal = Boolean(
        wantsOutbound &&
          mergeResults.some(
            (mr) =>
              mr.tabName === "Outgoings" &&
              mr.sheetTab?.colENonPercentNumericRows?.size > 0 &&
              buildOutboundOutgoingsDeliveryPctFormattingRequests({
                sheetId: mr.sheetTab?.sheetId ?? 0,
                outboundCellChanges: mr.merge.outboundCellChanges,
                existingPercentRowNums: mr.sheetTab?.colEPercentRows || null,
                nonPercentRowNumsToHeal: mr.sheetTab?.colENonPercentNumericRows || null,
                maxRowCount: mr.sheetTab?.rowCount || null,
              }).length > 0
          )
      );
      let appliedOutgoingsDeliveryPctFormatHeal = false;
      const effectiveStructuralCount = executedPreDiffCoreCount + cosmeticGroupOps.length;
      const hasOutboundWork =
        outboundValueRanges.length > 0 ||
        outboundNoteRequests.length > 0 ||
        effectiveStructuralCount > 0 ||
        hasOutgoingsDeliveryPctFormatHeal;

      // Pre-write row-shift circuit breaker MUST run BEFORE inbound Supabase writes commit
      if (wantsOutbound && effectiveMode === "live" && hasOutboundWork) {
        for (const mr of mergeResults) {
          const tabPermit = activeReordersByTab?.[mr.tabName] || null;
          const hazard = detectOutboundRowShiftHazard_(mr.tabName, {
            outboundCellChanges: mr.merge.outboundCellChanges,
            formulaCellsProtectedCount: mr.merge.formulaCellsProtectedCount,
            supaValues: mr.supaRec?.values_grid || [],
            sheetValues: mr.sheetTab?.values || [],
            supaNotes: mr.supaRec?.notes_grid || null,
            sheetNotes: mr.sheetTab?.notes || null,
            executedPreDiffCoreCount,
            authorizedRowReorder: tabPermit,
          });
          if (hazard.tripped) {
            import("./systemHealthWatchdog.js")
              .then(({ recordCircuitBreakerTripTelemetry }) =>
                recordCircuitBreakerTripTelemetry({
                  clientName: ctx?.clientName || clientName,
                  subsystem: "sheet_bridge",
                  tabName: mr.tabName,
                  reason: hazard.reason,
                })
              )
              .catch(() => { });
            throw new Error(hazard.reason);
          }
          if (tabPermit && (hazard.authorizedReorderUsed || (mr.merge.outboundCellChanges?.length || 0) > 0)) {
            consumedAuthorizedRowReorders.push({
              tabName: mr.tabName,
              authorizedAt: tabPermit.authorizedAt,
            });
          }
        }
      }

      let commSyncOutboundTabsFromInbound = [];
      if (shouldApplyInboundNow) {
        _suppressOutboundByClient.add(key);
        try {
          const commitRes = await commitInboundBridgeMergesDirect({
            ctx,
            mergeResults,
            inboundAppliedTabs,
            sheetNotesFetchFailed: Boolean(sheetBundle?.notesFetchFailed),
            areBridgeCellsEquivalent,
            isBridgeTextOnlyCell: isBridgeTextOnlyCell_,
            isCellInEditableBridgePosition,
          });
          if (inboundAppliedTabs.includes("Confirmed")) {
            try {
              const sbGuard = getSupabaseAdmin();
              await recordAndAlertInboundRetainerInvoiceEdits_(sbGuard, ctx, mergeResults);
            } catch (guardErr) {
              console.warn(`[clientSheetBridge] Retainer edit guard skipped for ${ctx.clientName}:`, guardErr?.message || guardErr);
            }
          }
          if (Array.isArray(commitRes?.commSyncOutboundTabs)) {
            commSyncOutboundTabsFromInbound = commitRes.commSyncOutboundTabs;
          }
          if (commitRes?.masterCompRefreshed && ctx.masterComputeMode === "native") {
            markMasterComparisonsFresh(ctx.clientName);
          }
          invalidateMasterEngineCache(ctx.clientName, "client");

          await invalidatePmaClientCache(ctx.clientSheetId, ctx.masterSheetId).catch(() => { });
          try {
            const { invalidatePrecomputedMemoryCache } = await import("./triageEngine.js");
            invalidatePrecomputedMemoryCache();
          } catch { }
        } finally {
          _suppressOutboundByClient.delete(key);
        }
        if (effectiveMode === "live" && commSyncOutboundTabsFromInbound.length > 0) {
          scheduleOutboundSheetBridgeSync(ctx.clientName, commSyncOutboundTabsFromInbound);
        }
      }

      if (wantsOutbound && effectiveMode === "live" && hasOutboundWork) {
        const resolveRealGid_ = async (tabName) => {
          const cached = sheetBundle?.sheetPropsByTitle?.[tabName]?.sheetId;
          if (cached !== null && cached !== undefined) return cached;
          return await getSheetGid(rawSheets, ctx.clientSheetId, tabName).catch(() => null);
        };

        const effectiveRowCountByTab = createSafeMap_();
        for (const [tName, props] of Object.entries(sheetBundle?.sheetPropsByTitle || {})) {
          if (PROTOTYPE_KEYS.has(tName)) continue;
          effectiveRowCountByTab[tName] = Math.max(1, Number(props.rowCount || 0));
        }

        // Expand sheet height / width if Supabase grew beyond live Google Sheet rowCount/columnCount during post-shift writes
        const postShiftExpandBatch = [];
        for (const [tName, props] of Object.entries(sheetBundle?.sheetPropsByTitle || {})) {
          if (PROTOTYPE_KEYS.has(tName)) continue;
          const postRows = effectiveRowCountByTab[tName] || Math.max(1, Number(props.rowCount || 0));
          const reqMaxRow = maxTargetRowByTab[tName] || 0;
          if (reqMaxRow > postRows) {
            postShiftExpandBatch.push({
              insertDimension: {
                range: {
                  sheetId: props.sheetId,
                  dimension: "ROWS",
                  startIndex: postRows,
                  endIndex: reqMaxRow + 15,
                },
                inheritFromBefore: true,
              },
            });
            if (tName === "Confirmed" || tName === "Pipeline") {
              const tForms = sheetBundle?.resultByTab?.[tName]?.formulas || [];
              const tmpl = extractCanonicalJobTabFormulaTemplates_(tForms);
              postShiftExpandBatch.push(
                ...buildCanonicalInsertedRowFormulaRequests_({
                  tabName: tName,
                  sheetId: props.sheetId,
                  startIndex: postRows,
                  endIndex: reqMaxRow + 15,
                  isJobCosting: isJobCostingStyle({ headers: tForms[0] || sheetBundle?.resultByTab?.[tName]?.values?.[0] || [] }),
                  commissionsEnabled: bridgeCommissionsEnabled,
                  canonicalBwTemplate: tmpl.canonicalBwTemplate,
                  canonicalDcTemplate: tmpl.canonicalDcTemplate,
                })
              );
            }
            effectiveRowCountByTab[tName] = reqMaxRow + 15;
          }
          const curCols = Math.max(1, Number(props.columnCount || 0));
          const reqMaxCol = maxTargetColByTab[tName] || 0;
          if (reqMaxCol > curCols) {
            const targetCols = tName === "Budget" ? Math.max(77, reqMaxCol) : reqMaxCol;
            postShiftExpandBatch.push({
              appendDimension: {
                sheetId: props.sheetId,
                dimension: "COLUMNS",
                length: targetCols - curCols,
              },
            });
            if (tName === "Budget") {
              for (const colIdx0 of [20, 35]) {
                postShiftExpandBatch.push({
                  updateDimensionProperties: {
                    range: {
                      sheetId: props.sheetId,
                      dimension: "COLUMNS",
                      startIndex: colIdx0,
                      endIndex: colIdx0 + 1,
                    },
                    properties: { pixelSize: 180 },
                    fields: "pixelSize",
                  },
                });
              }
            }
          }
        }
        if (postShiftExpandBatch.length > 0) {
          await withRetry(() =>
            rawSheets.spreadsheets.batchUpdate({
              spreadsheetId: ctx.clientSheetId,
              requestBody: { requests: postShiftExpandBatch },
            })
          );
        }

        // Filter out any trailing blank clear ranges/notes beyond post-delete sheet bounds
        const safeOutboundValueRanges = outboundValueRanges.filter((vr) => {
          const m = String(vr?.range || "").match(/^([^!]+)![A-Z]+(\d+)/);
          if (!m) return true;
          const maxR = effectiveRowCountByTab[m[1]];
          if (!maxR || Number(m[2]) <= maxR) return true;
          const hasNonEmpty = (vr.values?.[0] || []).some((v) => v !== "" && v !== null && v !== undefined);
          return hasNonEmpty;
        });
        const safeOutboundNoteRequests = outboundNoteRequests.filter((nr) => {
          const rng = nr?.updateCells?.range;
          if (!rng) return true;
          const tEntry = Object.entries(sheetBundle?.sheetPropsByTitle || {}).find(([, p]) => p.sheetId === rng.sheetId);
          if (!tEntry) return true;
          const maxR = effectiveRowCountByTab[tEntry[0]];
          return !maxR || Number(rng.endRowIndex || 0) <= maxR;
        });

        // Phase 2: Write minimal coalesced cell-diff values & notes FIRST so data always persists
        if (safeOutboundValueRanges.length > 0) {
          for (let i = 0; i < safeOutboundValueRanges.length; i += 200) {
            const valChunk = safeOutboundValueRanges.slice(i, i + 200);
            await withRetry(() =>
              rawSheets.spreadsheets.values.batchUpdate({
                spreadsheetId: ctx.clientSheetId,
                requestBody: {
                  valueInputOption: "USER_ENTERED",
                  data: valChunk,
                },
              })
            );
          }
        }

        if (allConsumedFormulaOverrides.length > 0) {
          await clearConsumedFormulaOverrides_(supabase, ctx.clientId, allConsumedFormulaOverrides);
        }
        if (consumedAuthorizedRowReorders.length > 0) {
          await clearConsumedAuthorizedRowReorders_(supabase, ctx.clientId, consumedAuthorizedRowReorders);
        }

        if (safeOutboundNoteRequests.length > 0) {
          for (let i = 0; i < safeOutboundNoteRequests.length; i += 50) {
            const noteChunk = safeOutboundNoteRequests.slice(i, i + 50);
            await withRetry(() =>
              rawSheets.spreadsheets.batchUpdate({
                spreadsheetId: ctx.clientSheetId,
                requestBody: { requests: noteChunk },
              })
            );
          }
        }

        // Phase 2B: Sync slot repeatCell formatting (bold+underline for PLACE-INV/PLACE-EXP, dates, currency, TEXT)
        try {
          const slotFormatRequests = [];
          let hasOutgoingsDelPctReqs = false;
          for (const mr of mergeResults) {
            const hasOutgoingsHeal =
              mr.tabName === "Outgoings" && (mr.sheetTab?.colENonPercentNumericRows?.size || 0) > 0;
            if (!mr.merge.outboundCellChanges?.length && !hasOutgoingsHeal) continue;
            const realGid = mr.sheetTab?.sheetId ?? (await resolveRealGid_(mr.tabName));
            if (!Number.isInteger(realGid)) continue;
            if (mr.tabName === "Confirmed" || mr.tabName === "Pipeline") {
              slotFormatRequests.push(
                ...buildOutboundSlotFormattingRequests({
                  tabName: mr.tabName,
                  sheetId: realGid,
                  outboundCellChanges: mr.merge.outboundCellChanges,
                  supaValues: mr.supaRec?.values_grid || [],
                  maxRowCount: effectiveRowCountByTab[mr.tabName] || null,
                })
              );
            } else if (mr.tabName === "Outgoings") {
              slotFormatRequests.push(
                ...buildOutboundOutgoingsCategoryFormattingRequests({
                  sheetId: realGid,
                  outboundCellChanges: mr.merge.outboundCellChanges,
                  headerRowNums: mr.supaRec?.outgoingsHeaderRowNums || null,
                  maxRowCount: effectiveRowCountByTab[mr.tabName] || null,
                })
              );
              const delPctReqs = buildOutboundOutgoingsDeliveryPctFormattingRequests({
                sheetId: realGid,
                outboundCellChanges: mr.merge.outboundCellChanges,
                existingPercentRowNums: mr.sheetTab?.colEPercentRows || null,
                nonPercentRowNumsToHeal: mr.sheetTab?.colENonPercentNumericRows || null,
                maxRowCount: effectiveRowCountByTab[mr.tabName] || null,
              });
              if (delPctReqs.length > 0) {
                hasOutgoingsDelPctReqs = true;
                slotFormatRequests.push(...delPctReqs);
              }
            }
          }
          for (let i = 0; i < slotFormatRequests.length; i += 100) {
            const fmtChunk = slotFormatRequests.slice(i, i + 100);
            await withRetry(() =>
              rawSheets.spreadsheets.batchUpdate({
                spreadsheetId: ctx.clientSheetId,
                requestBody: { requests: fmtChunk },
              })
            );
          }
          if (hasOutgoingsDeliveryPctFormatHeal && hasOutgoingsDelPctReqs) {
            appliedOutgoingsDeliveryPctFormatHeal = true;
          }
        } catch (fmtErr) {
          console.warn(
            `[clientSheetBridge] Non-fatal slot formatting sync warning (${ctx.clientName}):`,
            fmtErr.message
          );
        }

        // Phase 3: Reconcile queued + automatic multi-row job row-groups / unhide requests against live rowGroups (non-fatal)
        const touchedJobMergeResults = mergeResults.filter(
          (mr) => (mr.tabName === "Confirmed" || mr.tabName === "Pipeline") && mr.merge.outboundCellChanges?.length > 0
        );
        if (cosmeticGroupOps.length > 0 || touchedJobMergeResults.length > 0) {
          const executedCosIds = new Set(cosmeticGroupOps.map((op) => op.opId).filter(Boolean));
          try {
            const rewrittenCosReqs = [];
            for (const op of cosmeticGroupOps) {
              const realGid = await resolveRealGid_(op.tabName);
              if (realGid !== null && realGid !== undefined) {
                rewrittenCosReqs.push(rewriteStructuralRequestSheetId_(op.req, realGid));
              }
            }
            if (rewrittenCosReqs.length > 0 || touchedJobMergeResults.length > 0) {
              const liveMeta = await withRetry(() =>
                rawSheets.spreadsheets.get({
                  spreadsheetId: ctx.clientSheetId,
                  fields: "sheets(properties.sheetId,properties.title,rowGroups)",
                })
              );
              const liveGroupsMap = new Map();
              for (const sh of liveMeta?.data?.sheets || []) {
                const sId = sh.properties?.sheetId;
                if (sId !== undefined && sId !== null) {
                  liveGroupsMap.set(sId, sh.rowGroups || []);
                }
              }

              const autoGroupReqs = [];
              if (touchedJobMergeResults.length > 0 && ctx.clientId) {
                const hasConf = touchedJobMergeResults.some((mr) => mr.tabName === "Confirmed");
                const hasPipe = touchedJobMergeResults.some((mr) => mr.tabName === "Pipeline");
                const jBundle = await preloadClientRelationalJobsBundle(ctx, {
                  includeConfirmed: hasConf,
                  includePipeline: hasPipe,
                }).catch(() => null);
                if (jBundle) {
                  for (const mr of touchedJobMergeResults) {
                    const realGid = mr.sheetTab?.sheetId ?? (await resolveRealGid_(mr.tabName));
                    if (!Number.isInteger(realGid)) continue;
                    const touchedRows0 = new Set(mr.merge.outboundCellChanges.map((ch) => ch.row0));
                    autoGroupReqs.push(
                      ...buildJobRowGroupSyncRequests({
                        tabName: mr.tabName,
                        sheetId: realGid,
                        jobs: mr.tabName === "Pipeline" ? jBundle.jobsByTab?.Pipeline || [] : jBundle.jobsByTab?.Confirmed || [],
                        bridgeLayoutByEntityKey: jBundle.bridgeLayoutByTab?.[mr.tabName] || null,
                        supaValues: mr.supaRec?.values_grid || [],
                        liveRowGroups: liveGroupsMap.get(realGid) || [],
                        touchedRows0,
                        maxRowCount: effectiveRowCountByTab[mr.tabName] || null,
                      })
                    );
                  }
                }
              }

              const reconciledCosBatch = reconcileCosmeticGroupRequestsAgainstLiveGroups(
                [...rewrittenCosReqs, ...autoGroupReqs],
                liveGroupsMap
              );
              if (reconciledCosBatch.length > 0) {
                await withRetry(() =>
                  rawSheets.spreadsheets.batchUpdate({
                    spreadsheetId: ctx.clientSheetId,
                    requestBody: { requests: reconciledCosBatch },
                  })
                );
              }
            }
          } catch (cosErr) {
            console.warn(
              `[clientSheetBridge] Non-fatal cosmetic row-group sync warning (${ctx.clientName}):`,
              cosErr.message
            );
          } finally {
            if (executedCosIds.size > 0) {
              await clearPendingStructuralOpsById_(key, executedCosIds, { clientName: ctx.clientName });
              baseline.pendingStructuralOps = (baseline.pendingStructuralOps || []).filter(
                (op) => op?.opId && !executedCosIds.has(op.opId)
              );
              baseline.executedStructOpIds = [
                ...new Set([...(baseline.executedStructOpIds || []), ...executedCosIds]),
              ];
            }
          }
        }

        await maybeHealStaleCashRecalcAfterOutboundPush_({
          rawSheets,
          spreadsheetId: ctx.clientSheetId,
          clientName: ctx.clientName,
          cashSheetId: sheetBundle?.sheetPropsByTitle?.Cash?.sheetId ?? null,
          outboundValueRanges: safeOutboundValueRanges,
          outboundNoteRequests: safeOutboundNoteRequests,
          allOutboundDiffs,
          touchedTabNames: tabsToProcess,
        });

        const postMeta = await fetchDriveVersionMeta_(rawDrive, ctx.clientSheetId).catch(() => null);
        if (postMeta?.version) {
          finalDriveVersion = postMeta.version;
          finalModifiedTime = postMeta.modifiedTime;
        }
      } else if (wantsOutbound && effectiveMode === "live") {
        const staleOverrides = allConsumedFormulaOverrides.filter((o) => o.reason === "stale");
        if (staleOverrides.length > 0) {
          await clearConsumedFormulaOverrides_(supabase, ctx.clientId, staleOverrides);
        }
        for (const mr of mergeResults) {
          const tabPermit = activeReordersByTab?.[mr.tabName];
          if (tabPermit) {
            consumedAuthorizedRowReorders.push({
              tabName: mr.tabName,
              authorizedAt: tabPermit.authorizedAt,
            });
          }
        }
        if (consumedAuthorizedRowReorders.length > 0) {
          await clearConsumedAuthorizedRowReorders_(supabase, ctx.clientId, consumedAuthorizedRowReorders);
        }
      }

      let endSeq = startSeq;
      let rerunRequested = false;
      if (redisClient?.isOpen && wantsOutbound && effectiveMode === "live") {
        try {
          const [seqVal, rerunVal] = await Promise.all([
            redisClient.get(`pulse:sheet_bridge_seq:${key}`),
            redisClient.get(`pulse:sheet_bridge_rerun:${key}`),
          ]);
          endSeq = seqVal ?? startSeq;
          rerunRequested = rerunVal === "1";
          if (rerunRequested) {
            await redisClient.del(`pulse:sheet_bridge_rerun:${key}`);
          }
        } catch { }
      }
      const seqChangedMidFlight = Boolean(endSeq !== startSeq);
      const { cleanSyncedTabs, dirtiedMidFlightTabs } = resolvePostMergeDirtyTabSyncState({
        tabsToProcess,
        seqChangedMidFlight,
        mergedRevByTab,
        redisDirtyTabs,
        getCurrentRev: (t) => getTabWriteRevision_(ctx.clientName, "client", t),
      });

      if (redisClient?.isOpen && wantsOutbound && (effectiveMode === "live" || !hasOutboundWork) && cleanSyncedTabs.length > 0 && !rerunRequested) {
        redisClient.sRem(`pulse:sheet_bridge_dirty:${key}`, cleanSyncedTabs).catch(() => { });
      }

      const tabsMigratedNotesThisPass =
        !sheetBundle?.notesFetchFailed &&
        tabsToProcess.some(
          (t) =>
            BRIDGE_NOTE_TABS.has(t) &&
            Number(baseline.tabs?.[t]?.noteBoundsVersion || baseline.noteBoundsVersion || 1) <
            CURRENT_NOTE_BOUNDS_VERSION &&
            Number(nextBaselineTabs[t]?.noteBoundsVersion || 1) >= CURRENT_NOTE_BOUNDS_VERSION
        );

      // Persist updated baseline whenever inbound applied in live/manual mode, outbound committed in live mode, note bounds migrated, baseline tab was bootstrapped, or baseline was missing
      const shouldSaveBaseline =
        !baseline.driveVersion ||
        shouldApplyInboundNow ||
        (wantsOutbound && effectiveMode === "live" && hasOutboundWork) ||
        (effectiveMode === "live" && (driveVersionChanged || tabsMigratedNotesThisPass || bootstrappedBaselineTab));

      if (shouldSaveBaseline) {
        const minBidirectionalNoteVer = Math.min(
          ...BRIDGE_BIDIRECTIONAL_TABS.filter((t) => BRIDGE_NOTE_TABS.has(t)).map((t) =>
            Number(nextBaselineTabs?.[t]?.noteBoundsVersion || baseline.noteBoundsVersion || 1)
          )
        );
        const nextNoteBoundsVer = Number.isFinite(minBidirectionalNoteVer)
          ? minBidirectionalNoteVer
          : CURRENT_NOTE_BOUNDS_VERSION;
        // In dry_run when inbound wasn't forced, avoid overwriting baseline with un-applied outbound changes
        if (effectiveMode === "dry_run" && !allowDryRunApplyInbound) {
          await saveBaselineRecord_(supabase, ctx, {
            driveVersion: baseline.driveVersion || finalDriveVersion,
            tabs: baseline.tabs,
            noteBoundsVersion: baseline.noteBoundsVersion || 1,
          });
        } else {
          await saveBaselineRecord_(supabase, ctx, {
            driveVersion: finalDriveVersion,
            tabs: nextBaselineTabs,
            noteBoundsVersion: nextNoteBoundsVer,
          });
        }
      }

      const sampleDiffs = [
        ...allInboundDiffs.slice(0, 10).map((d) => ({
          direction: "in",
          tab: d.tabName,
          cell: d.cellA1,
          from: truncateBridgeLogValue_(d.from, 160),
          to: truncateBridgeLogValue_(d.to, 160),
        })),
        ...allOutboundDiffs.slice(0, 15).map((d) => ({
          direction: "out",
          tab: d.tabName,
          cell: d.cellA1,
          from: truncateBridgeLogValue_(d.from, 160),
          to: truncateBridgeLogValue_(d.to, 160),
        })),
      ].slice(0, 20);

      const inReadable = buildHumanReadableBridgeRows(allInboundDiffs, tabGridsMap, "Sheet → Supabase", 10);
      const outReadable = buildHumanReadableBridgeRows(allOutboundDiffs, tabGridsMap, "Supabase → Sheet", 10);
      const outboundTabsChanged = [...new Set(allOutboundDiffs.map((d) => d.tabName).filter(Boolean))];
      const readableRows = [...inReadable.items, ...outReadable.items].slice(0, 12);

      const summaryParts = [];
      if (allInboundDiffs.length > 0) {
        summaryParts.push(
          `${shouldApplyInboundNow ? "Pulled" : "Would pull"} ${allInboundDiffs.length} field(s) across ${inReadable.totalRowsChanged} row(s) (${inboundAppliedTabs.join(", ")})`
        );
      }
      if (allOutboundDiffs.length > 0 || effectiveStructuralCount > 0) {
        summaryParts.push(
          `${effectiveMode === "live" && wantsOutbound ? "Pushed" : "Would push"} ${allOutboundDiffs.length} field(s) across ${outReadable.totalRowsChanged} row(s)${outboundTabsChanged.length > 0 ? ` (${outboundTabsChanged.join(", ")})` : ""
          }${effectiveStructuralCount > 0 ? ` + ${effectiveStructuralCount} row layout change(s)` : ""}`
        );
      }
      if (allConflicts.length > 0) {
        summaryParts.push(`${allConflicts.length} same-cell conflict(s) (Sheet kept)`);
      }
      if (appliedOutgoingsDeliveryPctFormatHeal) {
        summaryParts.push("Restored percentage formatting on Outgoings delivery % column");
      } else if (effectiveMode === "dry_run" && hasOutgoingsDeliveryPctFormatHeal) {
        summaryParts.push("Would restore percentage formatting on Outgoings delivery % column");
      }
      if (summaryParts.length === 0) {
        summaryParts.push(`In sync — no differences found (Drive v${finalDriveVersion || "?"})`);
      }

      const nowIso = new Date().toISOString();
      const summaryText = summaryParts.join("; ");
      const shouldLog =
        force ||
        allInboundDiffs.length > 0 ||
        allOutboundDiffs.length > 0 ||
        allConflicts.length > 0 ||
        effectiveStructuralCount > 0 ||
        appliedOutgoingsDeliveryPctFormatHeal;

      const logEntry = shouldLog
        ? {
          timestamp: nowIso,
          mode: effectiveMode,
          direction,
          driveVersion: finalDriveVersion,
          inboundCount: allInboundDiffs.length,
          outboundCount: allOutboundDiffs.length,
          rangeCount: outboundValueRanges.length,
          structuralCount: effectiveStructuralCount,
          conflictCount: allConflicts.length,
          formulaProtectedCount: totalFormulaProtected,
          summary: summaryText,
          readableRows,
          sampleDiffs,
        }
        : null;

      const statePatch = {
        lastSyncedDriveVersion: shouldSaveBaseline ? finalDriveVersion : (baseline.driveVersion || finalDriveVersion),
        lastSyncedModifiedTime: finalModifiedTime || driveMeta.modifiedTime,
        lastSuccessAt: nowIso,
        lastError: "",
        lastSummary: summaryText,
        ...(shouldApplyInboundNow ? { lastInboundAt: nowIso } : {}),
        ...(wantsOutbound && effectiveMode === "live" ? { lastOutboundCheckedAt: nowIso } : {}),
        ...(wantsOutbound && effectiveMode === "live" && hasOutboundWork
          ? { lastOutboundAt: nowIso, lastPulseWrittenVersion: finalDriveVersion }
          : {}),
        ...(effectiveMode === "dry_run" ? { lastDryRunAt: nowIso } : {}),
      };
      await updateClientBridgeState_(supabase, ctx.clientName, statePatch, logEntry);

      let followUpSync = null;
      if (wantsOutbound && effectiveMode === "live" && (dirtiedMidFlightTabs.length > 0 || rerunRequested)) {
        const nextTabs = dirtiedMidFlightTabs.length > 0 ? dirtiedMidFlightTabs : tabsToProcess;
        markBridgeDirtyTabsInRedis_(key, nextTabs);
        followUpSync = { dirtyTabs: nextTabs };
      } else if (
        direction === "inbound_check" &&
        effectiveMode === "live" &&
        (allOutboundDiffs.length > 0 ||
          effectiveStructuralCount > 0 ||
          (shouldApplyInboundNow && inboundOutgoingsNoteChanges.length > 0))
      ) {
        const extraMirrorTabs =
          shouldApplyInboundNow && inboundOutgoingsNoteChanges.length > 0 ? ["Outgoings", "OutgNotes"] : [];
        const specificStranded = [...new Set([...outboundTabsChanged, ...structDirtyTabs, ...extraMirrorTabs])];
        const strandedTabs = specificStranded.length > 0 ? specificStranded : BRIDGE_ALL_SYNCED_TABS;
        markBridgeDirtyTabsInRedis_(key, strandedTabs);
        followUpSync = { dirtyTabs: strandedTabs };
      }

      return {
        success: true,
        mode: effectiveMode,
        direction,
        driveVersion: finalDriveVersion,
        inboundChanged: allInboundDiffs.length > 0,
        inboundCount: allInboundDiffs.length,
        outboundChanged: allOutboundDiffs.length > 0 || effectiveStructuralCount > 0,
        outboundCount: allOutboundDiffs.length,
        outboundRangesCount: outboundValueRanges.length,
        structuralCount: effectiveStructuralCount,
        conflictCount: allConflicts.length,
        formulaCellsProtectedCount: totalFormulaProtected,
        summary: summaryText,
        readableRows,
        sampleDiffs,
        ...(followUpSync ? { _followUpSync: followUpSync } : {}),
      };
    } catch (err) {
      await updateClientBridgeState_(
        supabase,
        ctx.clientName,
        { lastError: err.message },
        {
          timestamp: new Date().toISOString(),
          mode: effectiveMode,
          direction,
          summary: `Bridge error: ${err.message}`,
          error: true,
        }
      ).catch(() => { });
      throw err;
    } finally {
      if (lockToken && lockToken !== "no-redis") await releaseRedisBridgeLock_(key, lockToken);
    }
  })();

  runPromise._startedAt = Date.now();
  _inFlightBridgeByClient.set(key, runPromise);
  let res;
  try {
    res = await runPromise;
  } finally {
    if (_inFlightBridgeByClient.get(key) === runPromise) {
      _inFlightBridgeByClient.delete(key);
    }
  }
  if (res?._followUpSync && _rerunDepth < 2) {
    const nextTabs = res._followUpSync.dirtyTabs;
    delete res._followUpSync;
    await checkAndSyncClientSheetBridge(ctx.clientName, {
      direction: "both",
      dirtyTabsHint: nextTabs,
      _rerunDepth: _rerunDepth + 1,
    }).catch((err) => {
      console.warn(`[clientSheetBridge] Follow-up sync warning (${ctx.clientName}):`, err?.message);
    });
  }
  return res;
}

/**
 * Admin toggle for a tenant's `sheet_bridge_mode` (`"off"` | `"dry_run"` | `"live"`).
 * Automatically initializes `SheetBridgeBaseline` when enabling if one does not exist yet.
 */
export async function setClientSheetBridgeMode(sheets, clientName, targetMode) {
  const cleanMode = String(targetMode || "off").trim().toLowerCase();
  if (!["off", "dry_run", "live"].includes(cleanMode)) {
    throw new Error(`Invalid sheet_bridge_mode "${targetMode}". Expected "off", "dry_run", or "live".`);
  }
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase is not configured.");

  const { data: clientRow, error } = await supabase
    .from("clients")
    .select("id, client_name, client_sheet_id, metadata")
    .eq("client_name", clientName)
    .maybeSingle();
  if (error || !clientRow) throw new Error(`Client "${clientName}" not found.`);

  const phase9Mode = "pure_relational";

  if (cleanMode !== "off") {
    if (!clientRow.client_sheet_id || isVirtualSupabaseSheetId(clientRow.client_sheet_id)) {
      throw new Error(`"${clientName}" has no Google Client Sheet linked for bidirectional syncing.`);
    }
    const { count: tkiCount } = await supabase
      .from("tenant_key_info")
      .select("client_id", { count: "exact", head: true })
      .eq("client_id", clientRow.id);
    const effectiveClientTabCount = tkiCount || 0;
    if (!effectiveClientTabCount) {
      throw new Error(`Run "Push sheet data to Supabase" (Step 4) for "${clientName}" before enabling the Google Sheet bridge.`);
    }

    const ctx =
      (await resolveSupabaseSheetContext({ clientName: clientRow.client_name }).catch(() => null)) || {
        clientId: clientRow.id,
        clientName: clientRow.client_name,
        clientSheetId: clientRow.client_sheet_id,
        clientMode: "supabase",
        gridStorageRetired: true,
        clientComputeMode: "native",
        phase9CalcMode: phase9Mode,
        bridgeCodecMode: "direct_sql",
      };
    const prevBridgeMode = String(clientRow.metadata?.sheet_bridge_mode || "off").trim().toLowerCase();
    const existingBase = await loadBaselineRecord_(supabase, ctx);
    if (prevBridgeMode === "off" || !existingBase.driveVersion || Object.keys(existingBase.tabs || {}).length === 0) {
      const { rawDrive } = getPrimaryRawGoogleClients();
      let driveVersion = "";
      let modifiedTime = "";
      if (rawDrive) {
        const meta = await fetchDriveVersionMeta_(rawDrive, clientRow.client_sheet_id).catch(() => null);
        if (meta) {
          driveVersion = meta.version;
          modifiedTime = meta.modifiedTime;
        }
      }
      const tabs = createSafeMap_();
      const directBatch = await projectRelationalTabsForBridge(ctx, BRIDGE_ALL_SYNCED_TABS, {
        includeNotes: true,
      }).catch(() => ({}));
      for (const tName of BRIDGE_ALL_SYNCED_TABS) {
        const rec = directBatch?.[tName];
        if (rec) {
          tabs[tName] = { values: rec.values_grid || [], notes: rec.notes_grid || {}, noteBoundsVersion: 1 };
        }
      }
      // Leave driveVersion empty and noteBoundsVersion=1 so the first bridge run pulls any pre-existing sheet edits instead of masking them
      await saveBaselineRecord_(supabase, ctx, { driveVersion: "", tabs, noteBoundsVersion: 1 });
      await updateClientBridgeState_(
        supabase,
        clientRow.client_name,
        {
          lastSyncedDriveVersion: "",
          lastSyncedModifiedTime: modifiedTime,
          lastSummary: `Bridge enabled (${cleanMode}); baseline captured (current Drive v${driveVersion || "?"})`,
          lastError: "",
        },
        {
          timestamp: new Date().toISOString(),
          mode: cleanMode,
          direction: "mode_change",
          driveVersion,
          summary: `Switched bridge mode to "${cleanMode}" (Drive v${driveVersion || "?"})`,
        },
        cleanMode
      );
      return { clientName: clientRow.client_name, sheetBridgeMode: cleanMode, driveVersion };
    }
  }

  await updateClientBridgeState_(
    supabase,
    clientRow.client_name,
    {
      lastSummary: cleanMode === "off" ? "Sheet bridge turned off" : `Switched bridge mode to "${cleanMode}"`,
      lastError: "",
    },
    {
      timestamp: new Date().toISOString(),
      mode: cleanMode,
      direction: "mode_change",
      summary: `Switched bridge mode to "${cleanMode}"`,
    },
    cleanMode
  );
  return { clientName: clientRow.client_name, sheetBridgeMode: cleanMode };
}

/**
 * Admin toggle for a tenant's `bridge_codec_mode` (`'legacy_virtual' | 'shadow' | 'direct_sql'`).
 * Degrades cleanly to `clients.metadata.bridge_codec_mode` when Migration 0032 has not yet been applied.
 */
export async function setClientBridgeCodecMode(clientName, targetCodecMode) {
  const cleanMode = String(targetCodecMode || "legacy_virtual").trim().toLowerCase();
  if (!VALID_BRIDGE_CODEC_MODES.has(cleanMode)) {
    throw new Error(
      `Invalid bridge_codec_mode "${targetCodecMode}". Expected "legacy_virtual", "shadow", or "direct_sql".`
    );
  }
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase is not configured.");

  const { data: clientRow, error } = await supabase
    .from("clients")
    .select("id, client_name, metadata")
    .eq("client_name", clientName)
    .maybeSingle();
  if (error || !clientRow) throw new Error(`Client "${clientName}" not found.`);

  const nextMeta = {
    ...(clientRow.metadata && typeof clientRow.metadata === "object" ? clientRow.metadata : {}),
    bridge_codec_mode: cleanMode,
  };

  const { error: upErr } = await supabase
    .from("clients")
    .update({ metadata: nextMeta })
    .eq("id", clientRow.id);
  if (upErr) throw new Error(`Failed updating bridge_codec_mode for "${clientRow.client_name}": ${upErr.message}`);

  invalidateSheetContextCache();
  invalidateMasterEngineCache(clientRow.client_name, "client");

  return { clientName: clientRow.client_name, bridgeCodecMode: cleanMode };
}

/**
 * Runs a sequential sweep across all live `supabase` clients with
 * `sheet_bridge_mode` set to `'dry_run'` or `'live'`.
 */
export async function runScheduledSheetBridgeSweep() {
  if (!isSupabaseConfigured()) return { checked: 0, synced: 0 };
  const supabase = getSupabaseAdmin();
  if (!supabase) return { checked: 0, synced: 0 };

  const execControls = await getGlobalExecutionControls({ bypassCache: true });
  if (!execControls.automationsEnabled) {
    console.log("runScheduledSheetBridgeSweep: Skipping because global Automations toggle is off.");
    return { checked: 0, synced: 0, skippedByGlobalControl: true };
  }

  const { data: clients, error } = await supabase
    .from("clients")
    .select("client_name, status, client_sheet_id, metadata");
  if (error || !Array.isArray(clients) || clients.length === 0) {
    return { checked: 0, synced: 0 };
  }

  const activeBridgeClients = clients.filter((c) => {
    if (!isActiveClientRow(c)) return false;
    const mode = String(c.metadata?.sheet_bridge_mode || "off").toLowerCase();
    return (
      (mode === "dry_run" || mode === "live") &&
      c.client_sheet_id &&
      !isVirtualSupabaseSheetId(c.client_sheet_id)
    );
  });

  if (activeBridgeClients.length === 0) {
    return { checked: 0, synced: 0 };
  }

  const errors = [];
  const outcomes = await mapWithConcurrency(activeBridgeClients, 3, async (c) => {
    try {
      const res = await checkAndSyncClientSheetBridge(c.client_name, { direction: "both" });
      return Boolean(res?.inboundChanged || res?.outboundChanged);
    } catch (err) {
      errors.push({ clientName: c.client_name, error: err.message });
      await updateClientBridgeState_(supabase, c.client_name, {
        lastError: String(err?.message || err).slice(0, 300),
      }).catch(() => {});
      return false;
    }
  });
  const synced = outcomes.filter(Boolean).length;

  let quietRepackResult = null;
  try {
    quietRepackResult = await repackIdleBridgedClientSheetsIfDue();
  } catch (err) {
    errors.push({ clientName: "bridge_repack", error: err.message });
  }

  return {
    checked: activeBridgeClients.length,
    synced,
    quietRepacked: quietRepackResult?.repacked || 0,
    errors,
  };
}

/**
 * Checks `pulse_sheet_bridge_layout_map` for bridged clients with
 * `needs_repack = true` whose Google Sheet has been quiet for at least
 * `quietWindowMs` (default 10 minutes), re-syncs their packed Google Sheet
 * layout safely, and clears `needs_repack`.
 */
export async function repackIdleBridgedClientSheetsIfDue({
  quietWindowMs = 10 * 60 * 1000,
  dryRun = false,
} = {}) {
  if (!isSupabaseConfigured()) return { checked: 0, repacked: 0, results: [] };
  const supabase = getSupabaseAdmin();
  if (!supabase) return { checked: 0, repacked: 0, results: [] };

  const dirtyRows = [];
  const PAGE_SIZE = 1000;
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await supabase
      .from("pulse_sheet_bridge_layout_map")
      .select("client_id, client_name, last_human_edit_at")
      .eq("needs_repack", true)
      .order("id", { ascending: true })
      .range(from, from + PAGE_SIZE - 1);
    if (error) {
      if (isMissingRelationErr_(error) || /column .* does not exist/i.test(String(error.message || ""))) {
        return { checked: 0, repacked: 0, results: [], skippedPreMigration: true };
      }
      throw new Error(`Quiet-window repack query failed: ${error.message}`);
    }
    if (Array.isArray(data) && data.length > 0) dirtyRows.push(...data);
    if (!Array.isArray(data) || data.length < PAGE_SIZE) break;
  }
  if (dirtyRows.length === 0) {
    return { checked: 0, repacked: 0, results: [] };
  }

  const latestEditByClient = new Map();
  for (const r of dirtyRows) {
    if (!r.client_name) continue;
    const prev = latestEditByClient.get(r.client_name);
    const ts = r.last_human_edit_at ? Date.parse(r.last_human_edit_at) : 0;
    if (!prev || ts > prev.ts) {
      latestEditByClient.set(r.client_name, { clientId: r.client_id, ts: Number.isFinite(ts) ? ts : 0 });
    }
  }

  const now = Date.now();
  const dueClients = [...latestEditByClient.entries()]
    .filter(([, info]) => !info.ts || now - info.ts >= quietWindowMs)
    .map(([name, info]) => ({ clientName: name, clientId: info.clientId }));

  const results = [];
  for (const target of dueClients) {
    if (dryRun) {
      results.push({ clientName: target.clientName, due: true, repacked: false });
      continue;
    }
    try {
      const targetCtx = await resolveSupabaseSheetContext({ clientName: target.clientName });
      if (!targetCtx?.clientId) {
        results.push({ clientName: target.clientName, repacked: false, error: "Client context unavailable for repack; preserving needs_repack." });
        continue;
      }
      const isLiveBridged =
        String(targetCtx.sheetBridgeMode || "").trim().toLowerCase() === "live" &&
        Boolean(targetCtx.clientSheetId) &&
        !isVirtualSupabaseSheetId(targetCtx.clientSheetId);
      if (!isLiveBridged) {
        await supabase
          .from("pulse_sheet_bridge_layout_map")
          .update({ needs_repack: false })
          .eq("client_id", targetCtx.clientId)
          .eq("needs_repack", true);
        results.push({ clientName: target.clientName, repacked: false, clearedStaleRepack: true });
        continue;
      }

      const bridgeKey = normalizeKey_(targetCtx.clientName);
      const lockOk = await acquireRedisBridgeLock_(bridgeKey, 90, { failClosed: true });
      if (!lockOk) {
        results.push({ clientName: target.clientName, repacked: false, skippedLocked: true });
        continue;
      }
      try {
        const { repackClientBridgeLayoutMap } = await import("./phase8BridgeLayoutService.js");
        const repackRes = await repackClientBridgeLayoutMap(
          { ...targetCtx, _suppressBridgeOutbound: true },
          {
            tabNames: ["Confirmed", "Pipeline"],
            recompute: true,
          }
        );
        if (repackRes && repackRes.success === false) {
          results.push({ clientName: target.clientName, repacked: false, error: "Repack returned success=false; preserving needs_repack." });
          continue;
        }
      } finally {
        await releaseRedisBridgeLock_(bridgeKey, lockOk);
      }
      await pushSupabaseClientToSheet(target.clientName);
      await supabase
        .from("pulse_sheet_bridge_layout_map")
        .update({ needs_repack: false })
        .eq("client_id", target.clientId)
        .eq("needs_repack", true);
      results.push({ clientName: target.clientName, repacked: true });
    } catch (err) {
      results.push({ clientName: target.clientName, repacked: false, error: err.message });
    }
  }

  return {
    checked: latestEditByClient.size,
    repacked: results.filter((r) => r.repacked).length,
    results,
  };
}

/**
 * Overwrites editable cells & notes on the live Google Client Sheet to match
 * Supabase virtual client grids while preserving 100% of Google Sheet formulas,
 * and re-anchors `SheetBridgeBaseline` at the resulting Drive version.
 */
export async function pushSupabaseClientToSheet(clientName, options = {}) {
  if (!isSupabaseConfigured()) throw new Error("Supabase is not configured.");
  const targetClientName =
    typeof clientName === "string"
      ? clientName.trim()
      : String(clientName?.clientName || "").trim();
  const ctx = await resolveSupabaseSheetContext({
    clientName: targetClientName,
    ...(clientName && typeof clientName === "object" && clientName.clientId ? { clientId: clientName.clientId } : {}),
  });
  if (!ctx) throw new Error(`Client "${targetClientName || String(clientName || "")}" not found.`);
  if (!ctx.clientSheetId || isVirtualSupabaseSheetId(ctx.clientSheetId)) {
    throw new Error(`Client "${ctx.clientName}" has no Google Client Sheet linked.`);
  }

  const requestedTabs = Array.isArray(options?.tabNames)
    ? [...new Set(options.tabNames.filter((t) => BRIDGE_ALL_SYNCED_TABS.includes(t)))]
    : [];
  const isScopedPush = requestedTabs.length > 0 && requestedTabs.length < BRIDGE_ALL_SYNCED_TABS.length;
  const tabsToSync = isScopedPush ? requestedTabs : BRIDGE_ALL_SYNCED_TABS;
  const tabsToFetchFromSheet = isScopedPush
    ? [...tabsToSync, ...(tabsToSync.includes("Outgoings") ? ["OutgNotes"] : [])]
    : [...BRIDGE_ALL_SYNCED_TABS, "OutgNotes"];

  await flushPendingClientRecomputes(null, ctx.clientName).catch(() => { });

  const key = normalizeKey_(ctx.clientName);
  const supabase = getSupabaseAdmin();
  const waitMs = Math.max(0, Number(options?.waitForLockMs) || 0);
  const lockDeadline = Date.now() + waitMs;
  let lockOk = await acquireRedisBridgeLock_(key, 60, { failClosed: true });
  while (!lockOk && Date.now() < lockDeadline) {
    if (!redisClient?.isOpen) break;
    await new Promise((r) => setTimeout(r, 250));
    lockOk = await acquireRedisBridgeLock_(key, 60, { failClosed: true });
  }
  if (!lockOk) {
    throw new Error(`Another sheet bridge operation is currently running for "${ctx.clientName}". Please retry in a moment.`);
  }

  try {
    const { rawDrive, rawSheets } = getPrimaryRawGoogleClients();
    if (!rawDrive || !rawSheets) {
      throw new Error("Primary Google Service Account Drive/Sheets clients unavailable.");
    }

    const existingPushBase = await loadBaselineRecord_(supabase, ctx).catch(() => null);
    let pushCommissionsEnabled = false;
    if (ctx?.clientId) {
      const { data: pushTkiRow } = await supabase
        .from("tenant_key_info")
        .select("key_info_extra")
        .eq("client_id", ctx.clientId)
        .maybeSingle();
      pushCommissionsEnabled = Boolean(pushTkiRow?.key_info_extra?.commissions?.enabled);
    }
    const deliveredTargetCoordForPush = resolveDeliveredTargetCoord_(ctx);
    const directBatch = await projectRelationalTabsForBridge(ctx, tabsToSync, {
      includeNotes: true,
      fallbackDeliveredD81: deliveredTargetCoordForPush
        ? existingPushBase?.tabs?.Delivered?.values?.[deliveredTargetCoordForPush.row0]?.[deliveredTargetCoordForPush.col0]
        : undefined,
      keyInfoBaselineGrid: existingPushBase?.tabs?.KeyInfo?.values || null,
    });

    const [confirmedRec, pipelineRec] = [
      directBatch?.Confirmed || null,
      directBatch?.Pipeline || null,
    ];
    if (tabsToSync.includes("Confirmed")) {
      if (!confirmedRec || !Array.isArray(confirmedRec.values_grid) || confirmedRec.values_grid.length === 0) {
        throw new Error(`"${ctx.clientName}" has no Client Sheet data in Supabase yet. Run "Push sheet data to Supabase" first.`);
      }
    } else if (isScopedPush) {
      const hasAnyTabData = tabsToSync.some(
        (t) => Array.isArray(directBatch?.[t]?.values_grid) && directBatch[t].values_grid.length > 0
      );
      if (!hasAnyTabData) {
        throw new Error(`"${ctx.clientName}" has no Client Sheet data in Supabase yet. Run "Push sheet data to Supabase" first.`);
      }
    }

    const sheetBundle = await fetchRealSheetTabsAndNotes_(
      rawSheets,
      ctx.clientSheetId,
      tabsToFetchFromSheet,
      {
        minRowHorizonByTab: {
          ...(tabsToSync.includes("Confirmed")
            ? { Confirmed: findLastActiveJobRowCount_(confirmedRec?.values_grid || []) }
            : {}),
          ...(tabsToSync.includes("Pipeline")
            ? { Pipeline: findLastActiveJobRowCount_(pipelineRec?.values_grid || []) }
            : {}),
        },
      }
    );

    const allOutboundDiffs = [];
    const tabGridsMap = createSafeMap_();
    const outboundValueRanges = [];
    const outboundNoteRequests = [];
    const maxTargetRowByTab = createSafeMap_();
    const maxTargetColByTab = createSafeMap_();
    const nextBaselineTabs = createSafeMap_();
    if (isScopedPush && existingPushBase?.tabs && typeof existingPushBase.tabs === "object") {
      for (const [k, v] of Object.entries(existingPushBase.tabs)) {
        if (PROTOTYPE_KEYS.has(k) || k.startsWith("__")) continue;
        nextBaselineTabs[k] = v;
      }
    }
    const pushJobMergeResults = [];
    let totalFormulaProtected = 0;
    let tabsSyncedCount = 0;
    const [extLinksByTab, formulaOverridesByTab] = await Promise.all([
      loadExternallyLinkedCellsByTab_(supabase, ctx.clientId),
      loadFormulaOverridesByTab_(supabase, ctx.clientId),
    ]);
    const allConsumedFormulaOverrides = [];

    for (const tabName of tabsToSync) {
      const sheetTab = sheetBundle?.resultByTab?.[tabName];
      if (!sheetTab) continue;

      const supaRec =
        tabName === "Confirmed"
          ? confirmedRec
          : tabName === "Pipeline"
            ? pipelineRec
            : directBatch?.[tabName] || null;
      if (!supaRec || !Array.isArray(supaRec.values_grid) || supaRec.values_grid.length === 0) {
        continue;
      }

      tabsSyncedCount++;
      tabGridsMap[tabName] = {
        supaValues: supaRec.values_grid || [],
        sheetValues: sheetTab.values || [],
      };

      // Baseline = live Sheet so computeThreeWayTabMerge emits every allowed Supabase -> Sheet diff (including clears)
      const merge = computeThreeWayTabMerge({
        tabName,
        baselineValues: sheetTab.values,
        baselineNotes: sheetTab.notes,
        sheetValues: sheetTab.values,
        sheetFormulas: sheetTab.formulas,
        sheetNotes: sheetTab.notes,
        supaValues: supaRec.values_grid || [],
        supaFormulas: supaRec.formulas_grid || supaRec.values_grid || [],
        supaNotes: supaRec.notes_grid || {},
        applyOutboundToBaseline: true,
        supportsNotesOverride: sheetBundle?.notesFetchFailed ? false : null,
        fetchedNoteBounds: sheetBundle?.fetchedNoteBoundsByTab || null,
        maxRowBound: sheetTab.scannedRowLimit || null,
        externallyLinkedCells: extLinksByTab[tabName]?.size ? extLinksByTab[tabName] : null,
        formulaOverrideCells: formulaOverridesByTab[tabName]?.size ? formulaOverridesByTab[tabName] : null,
        directRelationalProjection: true,
        deliveredTargetCoord: deliveredTargetCoordForPush,
      });
      if (tabName === "Confirmed" || tabName === "Pipeline" || tabName === "Outgoings") {
        pushJobMergeResults.push({ tabName, merge, supaRec, sheetTab });
      }
      if (Array.isArray(merge.consumedFormulaOverrides) && merge.consumedFormulaOverrides.length > 0) {
        allConsumedFormulaOverrides.push(...merge.consumedFormulaOverrides);
      }

      totalFormulaProtected += merge.formulaCellsProtectedCount;
      if (merge.outboundCellChanges.length > 0) {
        allOutboundDiffs.push(...merge.outboundCellChanges);
        for (const ch of merge.outboundCellChanges) {
          const curMax = maxTargetRowByTab[tabName] || 0;
          if (ch.row0 + 1 > curMax) maxTargetRowByTab[tabName] = ch.row0 + 1;
          const curMaxC = maxTargetColByTab[tabName] || 0;
          if (ch.col0 + 1 > curMaxC) maxTargetColByTab[tabName] = ch.col0 + 1;
        }
        outboundValueRanges.push(...coalesceRowChangesToBatchRanges(tabName, merge.outboundCellChanges));
      }
      if (merge.outboundNoteChanges.length > 0) {
        allOutboundDiffs.push(...merge.outboundNoteChanges.map((n) => ({ ...n, isNote: true })));
        for (const n of merge.outboundNoteChanges) {
          const curMax = maxTargetRowByTab[tabName] || 0;
          if (n.row0 + 1 > curMax) maxTargetRowByTab[tabName] = n.row0 + 1;
          const curMaxC = maxTargetColByTab[tabName] || 0;
          if (n.col0 + 1 > curMaxC) maxTargetColByTab[tabName] = n.col0 + 1;
        }
        outboundNoteRequests.push(...buildUpdateCellsNoteRequests_(sheetTab.sheetId, merge.outboundNoteChanges));
      }

      if (tabName === "Outgoings" && sheetBundle?.resultByTab?.OutgNotes) {
        const supaOutNotes = cloneSafeNotes_(supaRec.notes_grid);
        const fullOutgMirrorChanges = [];
        const outgMirrorCols = [0];
        for (let c0 = 6; c0 <= 47; c0++) outgMirrorCols.push(c0);
        for (let r0 = 12; r0 <= 110; r0++) {
          for (const c0 of outgMirrorCols) {
            fullOutgMirrorChanges.push({
              row0: r0,
              col0: c0,
              to: supaOutNotes[`${r0}:${c0}`] || "",
            });
          }
        }
        const outgNotesRanges = buildOutgNotesMirrorUpdates(
          fullOutgMirrorChanges,
          sheetBundle.resultByTab.OutgNotes.values || []
        );
        outboundValueRanges.push(...outgNotesRanges);
      }

      nextBaselineTabs[tabName] = {
        values: merge.nextBaselineValues,
        notes: merge.nextBaselineNotes,
        noteBoundsVersion: sheetBundle?.notesFetchFailed ? 1 : CURRENT_NOTE_BOUNDS_VERSION,
      };
    }

    if (redisClient?.isOpen) {
      if (isScopedPush) {
        redisClient.sRem(`pulse:sheet_bridge_dirty:${key}`, tabsToSync).catch(() => { });
      } else {
        redisClient.del(`pulse:sheet_bridge_dirty:${key}`).catch(() => { });
      }
    }

    // Expand grid rows / columns where Supabase grew beyond the Google Sheet dimensions
    const structuralBatch = [];
    for (const [tName, props] of Object.entries(sheetBundle?.sheetPropsByTitle || {})) {
      if (PROTOTYPE_KEYS.has(tName)) continue;
      const reqMaxRow = maxTargetRowByTab[tName] || 0;
      if (props && reqMaxRow > props.rowCount) {
        structuralBatch.push({
          insertDimension: {
            range: {
              sheetId: props.sheetId,
              dimension: "ROWS",
              startIndex: props.rowCount,
              endIndex: reqMaxRow + 15,
            },
            inheritFromBefore: true,
          },
        });
        if (tName === "Confirmed" || tName === "Pipeline") {
          const tForms = sheetBundle?.resultByTab?.[tName]?.formulas || [];
          const tmpl = extractCanonicalJobTabFormulaTemplates_(tForms);
          structuralBatch.push(
            ...buildCanonicalInsertedRowFormulaRequests_({
              tabName: tName,
              sheetId: props.sheetId,
              startIndex: props.rowCount,
              endIndex: reqMaxRow + 15,
              isJobCosting: isJobCostingStyle({ headers: tForms[0] || sheetBundle?.resultByTab?.[tName]?.values?.[0] || [] }),
              commissionsEnabled: pushCommissionsEnabled,
              canonicalBwTemplate: tmpl.canonicalBwTemplate,
              canonicalDcTemplate: tmpl.canonicalDcTemplate,
            })
          );
        }
      }
      const reqMaxCol = maxTargetColByTab[tName] || 0;
      if (props && reqMaxCol > props.columnCount) {
        const targetCols = tName === "Budget" ? Math.max(77, reqMaxCol) : reqMaxCol;
        structuralBatch.push({
          appendDimension: {
            sheetId: props.sheetId,
            dimension: "COLUMNS",
            length: targetCols - props.columnCount,
          },
        });
        if (tName === "Budget") {
          for (const colIdx0 of [20, 35]) {
            structuralBatch.push({
              updateDimensionProperties: {
                range: {
                  sheetId: props.sheetId,
                  dimension: "COLUMNS",
                  startIndex: colIdx0,
                  endIndex: colIdx0 + 1,
                },
                properties: { pixelSize: 180 },
                fields: "pixelSize",
              },
            });
          }
        }
      }
    }
    if (structuralBatch.length > 0) {
      await withRetry(() =>
        rawSheets.spreadsheets.batchUpdate({
          spreadsheetId: ctx.clientSheetId,
          requestBody: { requests: structuralBatch },
        })
      );
    }

    for (let i = 0; i < outboundValueRanges.length; i += 250) {
      const chunk = outboundValueRanges.slice(i, i + 250);
      await withRetry(() =>
        rawSheets.spreadsheets.values.batchUpdate({
          spreadsheetId: ctx.clientSheetId,
          requestBody: {
            valueInputOption: "USER_ENTERED",
            data: chunk,
          },
        })
      );
    }

    if (allConsumedFormulaOverrides.length > 0) {
      await clearConsumedFormulaOverrides_(supabase, ctx.clientId, allConsumedFormulaOverrides);
    }

    for (let i = 0; i < outboundNoteRequests.length; i += 400) {
      const chunk = outboundNoteRequests.slice(i, i + 400);
      await withRetry(() =>
        rawSheets.spreadsheets.batchUpdate({
          spreadsheetId: ctx.clientSheetId,
          requestBody: { requests: chunk },
        })
      );
    }

    let appliedPushOutgoingsDelHeal = false;
    if (pushJobMergeResults.length > 0) {
      try {
        const pushFmtReqs = [];
        let hasPushOutgoingsDelHealReqs = false;
        for (const mr of pushJobMergeResults) {
          const sId = mr.sheetTab?.sheetId;
          const hasOutgoingsHeal =
            mr.tabName === "Outgoings" && (mr.sheetTab?.colENonPercentNumericRows?.size || 0) > 0;
          if (!Number.isInteger(sId) || (!mr.merge.outboundCellChanges?.length && !hasOutgoingsHeal)) continue;
          if (mr.tabName === "Confirmed" || mr.tabName === "Pipeline") {
            pushFmtReqs.push(
              ...buildOutboundSlotFormattingRequests({
                tabName: mr.tabName,
                sheetId: sId,
                outboundCellChanges: mr.merge.outboundCellChanges,
                supaValues: mr.supaRec?.values_grid || [],
              })
            );
          } else if (mr.tabName === "Outgoings") {
            pushFmtReqs.push(
              ...buildOutboundOutgoingsCategoryFormattingRequests({
                sheetId: sId,
                outboundCellChanges: mr.merge.outboundCellChanges,
                headerRowNums: mr.supaRec?.outgoingsHeaderRowNums || null,
              })
            );
            const delPctReqs = buildOutboundOutgoingsDeliveryPctFormattingRequests({
              sheetId: sId,
              outboundCellChanges: mr.merge.outboundCellChanges,
              existingPercentRowNums: mr.sheetTab?.colEPercentRows || null,
              nonPercentRowNumsToHeal: mr.sheetTab?.colENonPercentNumericRows || null,
              maxRowCount: mr.sheetTab?.rowCount || null,
            });
            if (delPctReqs.length > 0) {
              if (hasOutgoingsHeal) hasPushOutgoingsDelHealReqs = true;
              pushFmtReqs.push(...delPctReqs);
            }
          }
        }
        for (let i = 0; i < pushFmtReqs.length; i += 100) {
          const fmtChunk = pushFmtReqs.slice(i, i + 100);
          await withRetry(() =>
            rawSheets.spreadsheets.batchUpdate({
              spreadsheetId: ctx.clientSheetId,
              requestBody: { requests: fmtChunk },
            })
          );
        }
        if (hasPushOutgoingsDelHealReqs) {
          appliedPushOutgoingsDelHeal = true;
        }

        const hasPushJobTabs = pushJobMergeResults.some((mr) => mr.tabName === "Confirmed" || mr.tabName === "Pipeline");
        if (hasPushJobTabs) {
          const [liveMeta, jBundle] = await Promise.all([
            withRetry(() =>
              rawSheets.spreadsheets.get({
                spreadsheetId: ctx.clientSheetId,
                fields: "sheets(properties.sheetId,properties.title,rowGroups)",
              })
            ),
            preloadClientRelationalJobsBundle(ctx, {
              includeConfirmed: pushJobMergeResults.some((mr) => mr.tabName === "Confirmed"),
              includePipeline: pushJobMergeResults.some((mr) => mr.tabName === "Pipeline"),
            }).catch(() => null),
          ]);
          const liveGroupsMap = new Map();
          for (const sh of liveMeta?.data?.sheets || []) {
            const sId = sh.properties?.sheetId;
            if (sId !== undefined && sId !== null) {
              liveGroupsMap.set(sId, sh.rowGroups || []);
            }
          }
          if (jBundle) {
            const fullGroupReqs = [];
            for (const mr of pushJobMergeResults) {
              if (mr.tabName !== "Confirmed" && mr.tabName !== "Pipeline") continue;
              const sId = mr.sheetTab?.sheetId;
              if (!Number.isInteger(sId)) continue;
              fullGroupReqs.push(
                ...buildJobRowGroupSyncRequests({
                  tabName: mr.tabName,
                  sheetId: sId,
                  jobs: mr.tabName === "Pipeline" ? jBundle.jobsByTab?.Pipeline || [] : jBundle.jobsByTab?.Confirmed || [],
                  bridgeLayoutByEntityKey: jBundle.bridgeLayoutByTab?.[mr.tabName] || null,
                  supaValues: mr.supaRec?.values_grid || [],
                  liveRowGroups: liveGroupsMap.get(sId) || [],
                  fullSweep: true,
                })
              );
            }
            const reconciledFullGroups = reconcileCosmeticGroupRequestsAgainstLiveGroups(fullGroupReqs, liveGroupsMap);
            if (reconciledFullGroups.length > 0) {
              await withRetry(() =>
                rawSheets.spreadsheets.batchUpdate({
                  spreadsheetId: ctx.clientSheetId,
                  requestBody: { requests: reconciledFullGroups },
                })
              );
            }
          }
        }
      } catch (pushCosErr) {
        console.warn(`[clientSheetBridge] Non-fatal full-push formatting/row-group warning (${ctx.clientName}):`, pushCosErr.message);
      }
    }

    if (isScopedPush) {
      const pendingAll = await loadPendingStructuralOps_(key, { clientName: ctx.clientName, baseline: existingPushBase });
      const scopedTabSet = new Set(tabsToSync);
      const scopedOpIds = new Set(
        pendingAll.filter((op) => op?.opId && scopedTabSet.has(op.tabName)).map((op) => op.opId)
      );
      if (scopedOpIds.size > 0) {
        await clearPendingStructuralOpsById_(key, scopedOpIds, { clientName: ctx.clientName });
      }
    } else {
      await clearPendingStructuralOpsById_(key, null, { clientName: ctx.clientName });
    }

    const outboundTabsChanged = [...new Set(allOutboundDiffs.map((d) => d.tabName).filter(Boolean))];

    await maybeHealStaleCashRecalcAfterOutboundPush_({
      rawSheets,
      spreadsheetId: ctx.clientSheetId,
      clientName: ctx.clientName,
      cashSheetId: sheetBundle?.sheetPropsByTitle?.Cash?.sheetId ?? null,
      outboundValueRanges,
      outboundNoteRequests,
      allOutboundDiffs,
      touchedTabNames: outboundTabsChanged,
    });

    const finalDriveMeta = await fetchDriveVersionMeta_(rawDrive, ctx.clientSheetId).catch(() => ({
      version: "",
      modifiedTime: "",
    }));

    await saveBaselineRecord_(supabase, ctx, {
      driveVersion: finalDriveMeta.version,
      tabs: nextBaselineTabs,
      noteBoundsVersion: sheetBundle?.notesFetchFailed ? 1 : CURRENT_NOTE_BOUNDS_VERSION,
    });

    const nowIso = new Date().toISOString();
    const outReadable = buildHumanReadableBridgeRows(allOutboundDiffs, tabGridsMap, "Supabase → Sheet", 10);
    const readableRows = outReadable.items.slice(0, 12);
    const summaryText =
      outboundValueRanges.length > 0 || outboundNoteRequests.length > 0
        ? `Pushed Supabase data to Google Sheet: ${allOutboundDiffs.length} field(s) across ${outReadable.totalRowsChanged} row(s) (${outboundTabsChanged.join(", ")}) (Drive v${finalDriveMeta.version || "?"})`
        : appliedPushOutgoingsDelHeal
          ? `Restored percentage formatting on Google Sheet (Outgoings) (Drive v${finalDriveMeta.version || "?"})`
          : `Google Sheet already matches Supabase across ${tabsSyncedCount} tab(s) (Drive v${finalDriveMeta.version || "?"})`;

    const sampleDiffs = allOutboundDiffs.slice(0, 20).map((d) => ({
      direction: "out",
      tab: d.tabName,
      cell: d.cellA1,
      from: truncateBridgeLogValue_(d.from, 160),
      to: truncateBridgeLogValue_(d.to, 160),
    }));

    await updateClientBridgeState_(
      supabase,
      ctx.clientName,
      {
        lastSyncedDriveVersion: finalDriveMeta.version,
        lastSyncedModifiedTime: finalDriveMeta.modifiedTime,
        lastPulseWrittenVersion: finalDriveMeta.version,
        lastOutboundAt: nowIso,
        lastSuccessAt: nowIso,
        lastError: "",
        lastSummary: summaryText,
      },
      {
        timestamp: nowIso,
        mode: ctx.sheetBridgeMode || "off",
        direction: isScopedPush ? "scoped_push_to_sheet" : "full_push_to_sheet",
        driveVersion: finalDriveMeta.version,
        inboundCount: 0,
        outboundCount: allOutboundDiffs.length,
        rangeCount: outboundValueRanges.length,
        structuralCount: structuralBatch.length,
        conflictCount: 0,
        formulaProtectedCount: totalFormulaProtected,
        summary: summaryText,
        readableRows,
        sampleDiffs,
      }
    );

    return {
      success: true,
      clientName: ctx.clientName,
      clientSheetId: ctx.clientSheetId,
      masterSheetId: ctx.masterSheetId,
      tabsSyncedCount,
      updatedCellsCount: allOutboundDiffs.length,
      updatedRangesCount: outboundValueRanges.length,
      updatedNotesCount: outboundNoteRequests.length,
      formulaCellsProtectedCount: totalFormulaProtected,
      driveVersion: finalDriveMeta.version,
      summary: summaryText,
      readableRows,
    };
  } catch (err) {
    await updateClientBridgeState_(
      supabase,
      ctx.clientName,
      { lastError: err.message },
      {
        timestamp: new Date().toISOString(),
        mode: ctx.sheetBridgeMode || "off",
        direction: isScopedPush ? "scoped_push_to_sheet" : "full_push_to_sheet",
        summary: `Full push error: ${err.message}`,
        error: true,
      }
    ).catch(() => { });
    throw err;
  } finally {
    if (lockOk) await releaseRedisBridgeLock_(key, lockOk);
  }
}

export const forceOverwriteSheetFromSupabase = pushSupabaseClientToSheet;

function formatParityMonthHeader_(rawHdr, col0) {
  const numHdr = typeof rawHdr === "number"
    ? rawHdr
    : (/^\d{5}(?:\.\d+)?$/.test(String(rawHdr ?? "").trim()) ? Number(rawHdr) : NaN);
  if (Number.isFinite(numHdr) && numHdr >= 35000 && numHdr <= 70000) {
    const dt = new Date(Math.round((numHdr - 25569) * 86400 * 1000));
    if (!Number.isNaN(dt.getTime())) {
      const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
      return `${months[dt.getUTCMonth()]}-${String(dt.getUTCFullYear()).slice(-2)}`;
    }
  }
  const s = String(rawHdr ?? "").replace(/\s+/g, " ").trim();
  if (s) return s.length > 18 ? `${s.slice(0, 16).trimEnd()}…` : s;
  return `Col ${colIdx0ToLetter(col0)}`;
}

function extractParityRowLabel_(sRow = [], gRow = [], r0 = 0) {
  for (const colIdx of [0, 1]) {
    const raw = sRow[colIdx] !== undefined && sRow[colIdx] !== "" ? sRow[colIdx] : gRow[colIdx];
    const clean = String(raw ?? "").replace(/\s+/g, " ").trim();
    if (clean && parseComparableNumber_(clean) === null) {
      return clean.length > 34 ? `${clean.slice(0, 32).trimEnd()}…` : clean;
    }
  }
  return `Row ${r0 + 1}`;
}

const SPREADSHEET_ERROR_TOKEN_RE = /^#(REF!|VALUE!|NAME\?|ERROR!|N\/A|NUM!|DIV\/0!)/i;

function compareHeadlineTabGrid_(
  tabName,
  sheetVals = [],
  supaVals = [],
  { maxRows = 45, minColIdx = 2, maxCols = 20, headerRowIdx = 3, minDataRowIdx = 4, tolerance = 1.0 } = {}
) {
  const mismatches = [];
  const limitRows = Math.min(maxRows, Math.max(sheetVals.length, supaVals.length));
  const hdrRowSupa = Array.isArray(supaVals[headerRowIdx]) ? supaVals[headerRowIdx] : [];
  const hdrRowSheet = Array.isArray(sheetVals[headerRowIdx]) ? sheetVals[headerRowIdx] : [];

  for (let r = minDataRowIdx; r < limitRows; r++) {
    const gR = Array.isArray(sheetVals[r]) ? sheetVals[r] : [];
    const sR = Array.isArray(supaVals[r]) ? supaVals[r] : [];
    const rowLabel = extractParityRowLabel_(sR, gR, r);

    for (let c = minColIdx; c < maxCols; c++) {
      const gV = gR[c] ?? "";
      const sV = sR[c] ?? "";
      const strG = String(gV).trim();
      const strS = String(sV).trim();

      if (SPREADSHEET_ERROR_TOKEN_RE.test(strG) || SPREADSHEET_ERROR_TOKEN_RE.test(strS)) {
        mismatches.push({
          tab: tabName,
          cell: `${colIdx0ToLetter(c)}${r + 1}`,
          rowLabel,
          colLabel: formatParityMonthHeader_(hdrRowSupa[c] ?? hdrRowSheet[c], c),
          sheetValue: strG || "—",
          supabaseValue: strS || "—",
        });
        continue;
      }

      if ((gV === "" && sV === 0) || (gV === 0 && sV === "") || (gV === "" && sV === "")) {
        continue;
      }

      const nG = parseComparableNumber_(gV);
      const nS = parseComparableNumber_(sV);
      if (nG !== null && nS !== null) {
        if (Math.abs(nG - nS) <= tolerance) continue;
        mismatches.push({
          tab: tabName,
          cell: `${colIdx0ToLetter(c)}${r + 1}`,
          rowLabel,
          colLabel: formatParityMonthHeader_(hdrRowSupa[c] ?? hdrRowSheet[c], c),
          sheetValue: Math.round(nG * 100) / 100,
          supabaseValue: Math.round(nS * 100) / 100,
        });
        continue;
      }

      if (strG === strS) continue;

      if (
        tabName === "Cash" &&
        (r === 22 || r === 64) &&
        (strG === "" || strG === "VAT") &&
        (strS === "" || strS === "VAT")
      ) {
        continue;
      }

      mismatches.push({
        tab: tabName,
        cell: `${colIdx0ToLetter(c)}${r + 1}`,
        rowLabel,
        colLabel: formatParityMonthHeader_(hdrRowSupa[c] ?? hdrRowSheet[c], c),
        sheetValue: nG !== null ? Math.round(nG * 100) / 100 : strG,
        supabaseValue: nS !== null ? Math.round(nS * 100) / 100 : strS,
      });
    }
  }
  return mismatches;
}

function scanPureSupabaseHeadlineTabs_(dashVals = [], year0Vals = [], cashVals = []) {
  const dashDiffs = [];
  const cashDiffs = [];

  const scanErrorTokens = (tabName, grid, maxR, minC, maxC, hdrRowIdx, out) => {
    const hdrRow = Array.isArray(grid[hdrRowIdx]) ? grid[hdrRowIdx] : [];
    for (let r = 0; r < Math.min(maxR, grid.length); r++) {
      const row = Array.isArray(grid[r]) ? grid[r] : [];
      const rowLabel = extractParityRowLabel_(row, [], r);
      for (let c = minC; c < maxC; c++) {
        const s = String(row[c] ?? "").trim();
        if (SPREADSHEET_ERROR_TOKEN_RE.test(s)) {
          out.push({
            tab: tabName,
            cell: `${colIdx0ToLetter(c)}${r + 1}`,
            rowLabel,
            colLabel: formatParityMonthHeader_(hdrRow[c], c),
            sheetValue: "No formula error",
            supabaseValue: s,
          });
        }
      }
    }
  };

  scanErrorTokens("Dashboard", dashVals, 34, 6, 50, 0, dashDiffs);
  scanErrorTokens("Year0Data", year0Vals, 34, 6, 20, 0, dashDiffs);
  scanErrorTokens("Cash", cashVals, 76, 1, 37, 0, cashDiffs);

  // Verify internal P&L identity equations on Dashboard
  const findDashRow = (regex) => {
    for (let r = 2; r < Math.min(34, dashVals.length); r++) {
      const lbl = String(dashVals[r]?.[0] ?? "").trim();
      if (regex.test(lbl)) return r;
    }
    return -1;
  };
  const rConf = findDashRow(/^confirmed\s+(revenue|income)/i);
  const rPipe = findDashRow(/^pipeline\s+(revenue|income)/i);
  const rNb = findDashRow(/^new business.*(revenue|income)/i);
  const rTotRev = findDashRow(/^total\s+(revenue|income)/i);
  const rTotCos = findDashRow(/^total\s+costs\s+of\s+sale/i);
  const rGp = findDashRow(/^gross\s+profit$/i);
  const rTotOh = findDashRow(/^total\s+overheads$/i);
  const rOp = findDashRow(/^operating\s+profit$/i);

  const dashHdr = Array.isArray(dashVals[0]) ? dashVals[0] : [];
  for (let c = 6; c < 50; c++) {
    if (c === 18 || c === 20 || c === 33 || c === 35 || c === 48) continue;
    const nTotRev = rTotRev >= 0 ? parseComparableNumber_(dashVals[rTotRev]?.[c]) : null;
    if (nTotRev === null) continue;
    const colLabel = formatParityMonthHeader_(dashHdr[c], c);
    if (rConf >= 0 && rPipe >= 0 && rNb >= 0) {
      const sumRev =
        (parseComparableNumber_(dashVals[rConf]?.[c]) || 0) +
        (parseComparableNumber_(dashVals[rPipe]?.[c]) || 0) +
        (parseComparableNumber_(dashVals[rNb]?.[c]) || 0);
      if (Math.abs(nTotRev - sumRev) > 1.0) {
        dashDiffs.push({
          tab: "Dashboard",
          cell: `${colIdx0ToLetter(c)}${rTotRev + 1}`,
          rowLabel: extractParityRowLabel_(dashVals[rTotRev], [], rTotRev),
          colLabel,
          sheetValue: Math.round(sumRev * 100) / 100,
          supabaseValue: Math.round(nTotRev * 100) / 100,
        });
      }
    }
    const nGp = rGp >= 0 ? parseComparableNumber_(dashVals[rGp]?.[c]) : null;
    const nCos = rTotCos >= 0 ? parseComparableNumber_(dashVals[rTotCos]?.[c]) : null;
    if (nGp !== null && nCos !== null && Math.abs(nGp - (nTotRev - nCos)) > 1.0) {
      dashDiffs.push({
        tab: "Dashboard",
        cell: `${colIdx0ToLetter(c)}${rGp + 1}`,
        rowLabel: extractParityRowLabel_(dashVals[rGp], [], rGp),
        colLabel,
        sheetValue: Math.round((nTotRev - nCos) * 100) / 100,
        supabaseValue: Math.round(nGp * 100) / 100,
      });
    }
    const nOp = rOp >= 0 ? parseComparableNumber_(dashVals[rOp]?.[c]) : null;
    const nOh = rTotOh >= 0 ? parseComparableNumber_(dashVals[rTotOh]?.[c]) : null;
    if (nOp !== null && nGp !== null && nOh !== null && Math.abs(nOp - (nGp - nOh)) > 1.0) {
      dashDiffs.push({
        tab: "Dashboard",
        cell: `${colIdx0ToLetter(c)}${rOp + 1}`,
        rowLabel: extractParityRowLabel_(dashVals[rOp], [], rOp),
        colLabel,
        sheetValue: Math.round((nGp - nOh) * 100) / 100,
        supabaseValue: Math.round(nOp * 100) / 100,
      });
    }
  }

  // Verify Cash Closing balance === Opening balance + Net cash movement for each section
  const findCashRowsByLabel = (regex) => {
    const out = [];
    for (let r = 0; r < Math.min(76, cashVals.length); r++) {
      const lbl = String(cashVals[r]?.[0] ?? "").trim();
      if (regex.test(lbl)) out.push(r);
    }
    return out;
  };
  const openRows = findCashRowsByLabel(/^opening\s+balance/i);
  const netRows = findCashRowsByLabel(/^net\s+cash\s+movement/i);
  const closeRows = findCashRowsByLabel(/^closing\s+balance/i);
  const cashHdr = Array.isArray(cashVals[0]) ? cashVals[0] : [];
  const sectionCount = Math.min(openRows.length, netRows.length, closeRows.length);
  for (let s = 0; s < sectionCount; s++) {
    const rOpen = openRows[s];
    const rNet = netRows[s];
    const rClose = closeRows[s];
    for (let c = 1; c < 37; c++) {
      const nOpen = parseComparableNumber_(cashVals[rOpen]?.[c]);
      const nNet = parseComparableNumber_(cashVals[rNet]?.[c]);
      const nClose = parseComparableNumber_(cashVals[rClose]?.[c]);
      if (nOpen === null || nNet === null || nClose === null) continue;
      if (Math.abs(nClose - (nOpen + nNet)) > 1.0) {
        cashDiffs.push({
          tab: "Cash",
          cell: `${colIdx0ToLetter(c)}${rClose + 1}`,
          rowLabel: extractParityRowLabel_(cashVals[rClose], [], rClose),
          colLabel: formatParityMonthHeader_(cashHdr[c], c),
          sheetValue: Math.round((nOpen + nNet) * 100) / 100,
          supabaseValue: Math.round(nClose * 100) / 100,
        });
      }
    }
  }

  return { dashDiffs, cashDiffs };
}

function parseBridgeTimestampMs_(val) {
  if (!val) return NaN;
  const ms = Date.parse(String(val));
  return Number.isFinite(ms) ? ms : NaN;
}

/**
 * Detects whether a bridged client is currently mid-sync or has recent Supabase
 * changes waiting for the 10-minute outbound bridge push, so transient read-before-push
 * lags are not treated as true parity drifts.
 */
export function computeSheetBridgePendingSync_({
  nowMs = Date.now(),
  bridgeState = null,
  latestSourceMs = 0,
  scheduleRow = null,
} = {}) {
  const lastError = String(bridgeState?.lastError || "").trim();
  if (lastError) return false;

  const lastOutboundMs = parseBridgeTimestampMs_(bridgeState?.lastOutboundAt);
  const lastOutboundCheckedMs = parseBridgeTimestampMs_(bridgeState?.lastOutboundCheckedAt);
  const effectiveOutboundMs =
    Math.max(
      Number.isFinite(lastOutboundMs) ? lastOutboundMs : 0,
      Number.isFinite(lastOutboundCheckedMs) ? lastOutboundCheckedMs : 0
    ) || NaN;
  const inFlightMs = parseBridgeTimestampMs_(scheduleRow?.flags?.in_flight_since);
  const inFlightActive =
    Number.isFinite(inFlightMs) && nowMs - inFlightMs >= 0 && nowMs - inFlightMs <= 10 * 60_000;

  const latestSyncMs = Math.max(
    parseBridgeTimestampMs_(scheduleRow?.last_inv_run) || 0,
    parseBridgeTimestampMs_(scheduleRow?.last_crm_run) || 0,
    parseBridgeTimestampMs_(scheduleRow?.last_exp_run) || 0
  );
  const recentSyncPendingBridge =
    latestSyncMs > 0 &&
    nowMs - latestSyncMs >= 0 &&
    nowMs - latestSyncMs <= 3 * 60_000 &&
    (!Number.isFinite(effectiveOutboundMs) || effectiveOutboundMs < latestSyncMs);

  const sourceNewerThanOutbound =
    Number.isFinite(latestSourceMs) &&
    latestSourceMs > 0 &&
    nowMs - latestSourceMs <= 25 * 60_000 &&
    (!Number.isFinite(effectiveOutboundMs) || latestSourceMs > effectiveOutboundMs + 10_000);

  return Boolean(inFlightActive || recentSyncPendingBridge || sourceNewerThanOutbound);
}

const CASH_IMPACTING_RECALC_TABS = new Set(["Outgoings", "Confirmed", "Pipeline", "Salaries", "Budget", "Cash", "NBtoFind"]);

/**
 * Detects internally inconsistent `Cash` opening balance formulas (`row 4 = prev col row 34` and
 * `row 45 = prev col row 76` whenever `prev col row 36` Actual closing balance is blank) caused
 * when Google Sheets iterative recalculation stalls after large/rapid bridge pushes.
 */
export function detectStaleCashWaterfallCells_(cashValuesGrid = []) {
  const stale = [];
  if (!Array.isArray(cashValuesGrid) || cashValuesGrid.length < 45) return stale;
  for (let col = 2; col <= 36; col++) {
    const prev36 = cashValuesGrid[35]?.[col - 1];
    const hasActualOverride =
      prev36 !== undefined && prev36 !== null && String(prev36).trim() !== "";
    if (hasActualOverride) continue;

    const prev34 = cashValuesGrid[33]?.[col - 1];
    const cur4 = cashValuesGrid[3]?.[col];
    if (typeof prev34 === "number" && Number.isFinite(prev34) && typeof cur4 === "number" && Number.isFinite(cur4)) {
      if (Math.abs(cur4 - prev34) > 0.05) {
        stale.push({
          row0: 3,
          col0: col,
          cellA1: `${colIdx0ToLetter(col)}4`,
          prevCellA1: `${colIdx0ToLetter(col - 1)}34`,
          expected: prev34,
          actual: cur4,
          diff: +(prev34 - cur4).toFixed(2),
        });
      }
    }

    const prev76 = cashValuesGrid[75]?.[col - 1];
    const cur45 = cashValuesGrid[44]?.[col];
    if (typeof prev76 === "number" && Number.isFinite(prev76) && typeof cur45 === "number" && Number.isFinite(cur45)) {
      if (Math.abs(cur45 - prev76) > 0.05) {
        stale.push({
          row0: 44,
          col0: col,
          cellA1: `${colIdx0ToLetter(col)}45`,
          prevCellA1: `${colIdx0ToLetter(col - 1)}76`,
          expected: prev76,
          actual: cur45,
          diff: +(prev76 - cur45).toFixed(2),
        });
      }
    }
  }
  return stale;
}

/**
 * Forces Google Sheets to flush and recalculate stalled formulas on the `Cash` tab without
 * altering any formula text or overwriting any formula with static values.
 */
export async function nudgeCashTabFormulaRecalc_({
  rawSheets,
  spreadsheetId,
  cashSheetId = null,
  loggerPrefix = "[SheetBridge]",
} = {}) {
  if (!rawSheets || !spreadsheetId) {
    return { nudged: false, formulasChanged: 0 };
  }
  let targetSheetId = Number.isInteger(cashSheetId) ? cashSheetId : null;
  if (targetSheetId === null) {
    const meta = await withRetry(() =>
      rawSheets.spreadsheets.get({
        spreadsheetId,
        fields: "sheets(properties(sheetId,title))",
      })
    );
    const cashSheet = (meta?.data?.sheets || []).find(
      (s) => String(s?.properties?.title || "").trim() === "Cash"
    );
    targetSheetId = Number.isInteger(cashSheet?.properties?.sheetId)
      ? cashSheet.properties.sheetId
      : null;
  }
  if (targetSheetId === null) {
    return { nudged: false, formulasChanged: 0 };
  }

  const resp = await withRetry(() =>
    rawSheets.spreadsheets.batchUpdate({
      spreadsheetId,
      requestBody: {
        requests: [
          {
            findReplace: {
              find: "^=",
              replacement: "=",
              searchByRegex: true,
              includeFormulas: true,
              sheetId: targetSheetId,
            },
          },
        ],
      },
    })
  );
  const formulasChanged = Number(resp?.data?.replies?.[0]?.findReplace?.occurrencesChanged || 0);
  console.log(`${loggerPrefix} Nudged Cash tab formula recalculation (${formulasChanged} formula(s) touched).`);
  return { nudged: true, formulasChanged };
}

async function maybeHealStaleCashRecalcAfterOutboundPush_({
  rawSheets,
  spreadsheetId,
  clientName = "",
  cashSheetId = null,
  outboundValueRanges = [],
  outboundNoteRequests = [],
  allOutboundDiffs = [],
  touchedTabNames = [],
} = {}) {
  try {
    const wroteValuesOrNotes = outboundValueRanges.length > 0 || outboundNoteRequests.length > 0;
    if (!wroteValuesOrNotes || !rawSheets || !spreadsheetId) return { checked: false, healed: false };

    const touchedCashImpacting = (touchedTabNames || []).some((t) => CASH_IMPACTING_RECALC_TABS.has(t));
    const wroteOutgNotes = outboundValueRanges.some((vr) => String(vr?.range || "").startsWith("OutgNotes!"));
    const touchedNbToFind = (touchedTabNames || []).includes("NBtoFind");
    if (!touchedCashImpacting || (allOutboundDiffs.length < 10 && !wroteOutgNotes && !touchedNbToFind)) {
      return { checked: false, healed: false };
    }

    await new Promise((resolve) => setTimeout(resolve, 600));
    const cashResp = await withRetry(() =>
      rawSheets.spreadsheets.values.get({
        spreadsheetId,
        range: "Cash!A1:AK76",
        valueRenderOption: "UNFORMATTED_VALUE",
      })
    );
    const staleCells = detectStaleCashWaterfallCells_(cashResp?.data?.values || []);
    if (staleCells.length === 0) {
      return { checked: true, healed: false, staleCount: 0 };
    }

    const first = staleCells[0];
    console.warn(
      `[SheetBridge:${clientName || spreadsheetId}] Detected ${staleCells.length} stale Cash opening balance cell(s) after outbound push (${first.cellA1}: diff ${first.diff}); nudging Cash formula recalculation.`
    );
    await nudgeCashTabFormulaRecalc_({
      rawSheets,
      spreadsheetId,
      cashSheetId,
      loggerPrefix: `[SheetBridge:${clientName || spreadsheetId}]`,
    });
    await new Promise((resolve) => setTimeout(resolve, 1500));
    return { checked: true, healed: true, staleCount: staleCells.length };
  } catch (err) {
    console.warn(
      `[SheetBridge:${clientName || spreadsheetId}] Non-fatal post-push Cash recalc check warning:`,
      err?.message || err
    );
    return { checked: false, healed: false, error: err?.message || String(err) };
  }
}

/**
 * Verifies live Google Sheet `Dashboard`, `Year0Data`, and `Cash` parity against Supabase
 * across active bridged clients (and internal consistency for pure-Supabase clients when requested).
 */
export async function verifyBridgedClientsParity({
  clientName = null,
  includePureSupabase = false,
  settleOnMismatch = false,
  healStaleSheetRecalc = false,
  skipRelationalSummary = false,
} = {}) {
  if (!isSupabaseConfigured()) throw new Error("Supabase is not configured.");
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase admin client unavailable.");

  const { rawDrive, rawSheets } = getPrimaryRawGoogleClients();
  if (!rawDrive || !rawSheets) {
    throw new Error("Primary Google Service Account Drive/Sheets clients unavailable.");
  }

  let query = supabase
    .from("clients")
    .select("id, client_name, status, client_sheet_id, master_sheet_id, metadata")
    .order("client_name", { ascending: true });

  if (clientName) {
    query = query.eq("client_name", String(clientName).trim());
  }

  const { data: rows, error } = await query;
  if (error) throw new Error(`Could not query clients: ${error.message}`);

  const targets = (rows || []).filter((c) => {
    const effStatus = String(c?.metadata?.statusOverride || c?.status || "live").trim().toLowerCase();
    if (!c.client_name || ["inactive", "archived", "suspended"].includes(effStatus)) return false;
    const bMode = String(c.metadata?.sheet_bridge_mode || "off").toLowerCase();
    const hasRealSheet = Boolean(c.client_sheet_id && !isVirtualSupabaseSheetId(c.client_sheet_id));
    if ((bMode === "live" || bMode === "dry_run") && hasRealSheet) return true;
    return Boolean(includePureSupabase);
  });

  const results = [];
  for (let i = 0; i < targets.length; i += 3) {
    const batch = targets.slice(i, i + 3);
    const batchRes = await Promise.all(
      batch.map(async (c) => {
        const bridgeMode = String(c.metadata?.sheet_bridge_mode || "off").toLowerCase();
        const st = c.metadata?.sheet_bridge_state || {};
        const lastSynced = String(st.lastSyncedDriveVersion || "");
        const lastPulse = String(st.lastPulseWrittenVersion || "");
        const recentConflictCount = Number(st.recentLogs?.[0]?.conflictCount || 0);
        const hasRealSheet = Boolean(c.client_sheet_id && !isVirtualSupabaseSheetId(c.client_sheet_id));
        const isBridgedTarget = (bridgeMode === "live" || bridgeMode === "dry_run") && hasRealSheet;
        const ctx =
          (await resolveSupabaseSheetContext({ clientName: c.client_name }).catch(() => null)) || {
            clientId: c.id,
            clientName: c.client_name,
            clientSheetId: c.client_sheet_id,
            masterSheetId: c.master_sheet_id,
            clientMode: "supabase",
            masterMode: "supabase",
            clientComputeMode: "native",
            masterComputeMode: "native",
            bridgeCodecMode: "direct_sql",
          };

        const loadParityHeadlines_ = async () => {
          const batch = await projectRelationalTabsForBridge(ctx, ["Dashboard", "Year0Data", "Cash"], {
            valuesOnly: true,
          }).catch(() => ({}));
          return [batch?.Dashboard || null, batch?.Year0Data || null, batch?.Cash || null];
        };

        try {
          if (!isBridgedTarget) {
            const [[supaDash, supaYear0, supaCash], relParity, relInputsParity] = await Promise.all([
              loadParityHeadlines_(),
              !skipRelationalSummary
                ? verifyRelationalJobsParity({ clientName: c.client_name, source: "db" }).catch(() => null)
                : Promise.resolve(null),
              !skipRelationalSummary
                ? verifyRelationalInputsParity({ clientName: c.client_name, source: "db" }).catch(() => null)
                : Promise.resolve(null),
            ]);

            const { dashDiffs, cashDiffs } = scanPureSupabaseHeadlineTabs_(
              supaDash?.values_grid || [],
              supaYear0?.values_grid || [],
              supaCash?.values_grid || []
            );

            const jobRec = relParity?.results?.[0];
            if (jobRec && (jobRec.error || !jobRec.matched)) {
              dashDiffs.push({
                tab: "Relational jobs",
                cell: "pulse_jobs",
                rowLabel: "Relational job parity",
                colLabel: "DB",
                sheetValue: "0 mismatches",
                supabaseValue: jobRec.error ? String(jobRec.error) : `${jobRec.totalMismatchCount || 1} diff(s)`,
              });
            }

            const inRec = relInputsParity?.results?.[0];
            if (inRec && (inRec.error || !inRec.matched)) {
              dashDiffs.push({
                tab: "Relational inputs",
                cell: "pulse_inputs",
                rowLabel: "Relational inputs parity",
                colLabel: "DB",
                sheetValue: "0 mismatches",
                supabaseValue: inRec.error ? String(inRec.error) : `${inRec.totalMismatchCount || 1} diff(s)`,
              });
            }

            const totalMismatchCount = dashDiffs.length + cashDiffs.length;
            return {
              clientName: c.client_name,
              bridgeMode: "pure_supabase",
              driveVersion: "",
              lastSyncedDriveVersion: "",
              driveInSync: true,
              bridgePendingSync: false,
              matched: !st.lastError && totalMismatchCount === 0,
              lastError: String(st.lastError || ""),
              lastSummary: String(st.lastSummary || ""),
              recentConflictCount: 0,
              dashboardMismatchCount: dashDiffs.length,
              cashMismatchCount: cashDiffs.length,
              totalMismatchCount,
              sampleMismatches: [...dashDiffs.slice(0, 6), ...cashDiffs.slice(0, 6)].slice(0, 10),
              error: null,
            };
          }

          const fetchLivePair = async () => {
            const [driveMeta, sheetResp, headlineTabs] = await Promise.all([
              fetchDriveVersionMeta_(rawDrive, c.client_sheet_id).catch(() => null),
              withRetry(() =>
                rawSheets.spreadsheets.values.batchGet({
                  spreadsheetId: c.client_sheet_id,
                  ranges: ["Dashboard!A1:AX34", "Cash!A1:AK76"],
                  valueRenderOption: "UNFORMATTED_VALUE",
                })
              ),
              loadParityHeadlines_(),
            ]);
            const [supaDash, , supaCash] = headlineTabs;

            const gDashVals = sheetResp?.data?.valueRanges?.[0]?.values || [];
            const gCashVals = sheetResp?.data?.valueRanges?.[1]?.values || [];
            const sDashVals = supaDash?.values_grid || [];
            const sCashVals = supaCash?.values_grid || [];

            const mainDashDiffs = compareHeadlineTabGrid_("Dashboard", gDashVals, sDashVals, {
              maxRows: 34,
              minColIdx: 6,
              maxCols: 50,
              headerRowIdx: 0,
              minDataRowIdx: 3,
              tolerance: 0.5,
            });
            let cashDiffs = compareHeadlineTabGrid_("Cash", gCashVals, sCashVals, {
              maxRows: 76,
              minColIdx: 1,
              maxCols: 37,
              headerRowIdx: 0,
              minDataRowIdx: 3,
              tolerance: 0.5,
            });
            let pipelineBridgeOverflowJobsCount = 0;
            let pipelineOverflowAdjustedCellsCount = 0;
            if (mainDashDiffs.length === 0 && cashDiffs.length > 0 && ctx?.clientId) {
              const overflowAdj = await computePipelineBridge3SlotAdjustedGrids({
                clientId: ctx.clientId,
                supaCashGrid: sCashVals,
              }).catch(() => null);
              if (overflowAdj?.applied && Array.isArray(overflowAdj.cashValuesGrid)) {
                pipelineBridgeOverflowJobsCount = overflowAdj.overflowJobsCount;
                pipelineOverflowAdjustedCellsCount = overflowAdj.adjustedCellsCount;
                cashDiffs = compareHeadlineTabGrid_("Cash", gCashVals, overflowAdj.cashValuesGrid, {
                  maxRows: 76,
                  minColIdx: 1,
                  maxCols: 37,
                  headerRowIdx: 0,
                  minDataRowIdx: 3,
                  tolerance: 0.5,
                });
              }
            }

            return {
              driveMeta,
              gCashVals,
              dashDiffs: mainDashDiffs,
              cashDiffs,
              pipelineBridgeOverflowJobsCount,
              pipelineOverflowAdjustedCellsCount,
            };
          };

          let pair = await fetchLivePair();
          if (settleOnMismatch && (pair.dashDiffs.length + pair.cashDiffs.length) > 0) {
            if (healStaleSheetRecalc && pair.cashDiffs.length > 0) {
              const staleCashCells = detectStaleCashWaterfallCells_(pair.gCashVals);
              if (staleCashCells.length > 0) {
                const first = staleCashCells[0];
                console.warn(
                  `[verifyBridgedClientsParity:${c.client_name}] Detected ${staleCashCells.length} stale Cash opening balance cell(s) (${first.cellA1}: diff ${first.diff}); nudging Cash formula recalculation.`
                );
                await nudgeCashTabFormulaRecalc_({
                  rawSheets,
                  spreadsheetId: c.client_sheet_id,
                  loggerPrefix: `[verifyBridgedClientsParity:${c.client_name}]`,
                }).catch((healErr) => {
                  console.warn(
                    `[verifyBridgedClientsParity:${c.client_name}] Non-fatal Cash recalc nudge error:`,
                    healErr?.message || healErr
                  );
                });
                await new Promise((resolve) => setTimeout(resolve, 1500));
              } else {
                await new Promise((resolve) => setTimeout(resolve, 2500));
              }
            } else {
              await new Promise((resolve) => setTimeout(resolve, 2500));
            }
            invalidateMasterEngineCache(c.client_name, "client", ["Dashboard", "Year0Data", "Cash"]);
            pair = await fetchLivePair();
          }

          const { driveMeta, dashDiffs, cashDiffs } = pair;
          const liveVer = String(driveMeta?.version || "");
          const driveInSync = Boolean(!liveVer || liveVer === lastSynced || liveVer === lastPulse);
          const totalMismatchCount = dashDiffs.length + cashDiffs.length;

          let bridgePendingSync = false;
          if (totalMismatchCount > 0) {
            const [latestSourceMs, schedRes, freshClientRes] = await Promise.all([
              getLatestBridgeSourceUpdatedAtMs_(supabase, ctx).catch(() => 0),
              Promise.resolve(
                supabase
                  .from("sync_schedules")
                  .select("flags, last_inv_run, last_crm_run, last_exp_run")
                  .eq("client_name", c.client_name)
                  .maybeSingle()
              ).catch(() => ({ data: null })),
              Promise.resolve(
                supabase
                  .from("clients")
                  .select("metadata")
                  .eq("id", c.id)
                  .maybeSingle()
              ).catch(() => ({ data: null })),
            ]);
            const freshBridgeState = freshClientRes?.data?.metadata?.sheet_bridge_state || st;
            bridgePendingSync = computeSheetBridgePendingSync_({
              nowMs: Date.now(),
              bridgeState: freshBridgeState,
              latestSourceMs,
              scheduleRow: schedRes?.data || null,
            });
          }

          return {
            clientName: c.client_name,
            bridgeMode,
            driveVersion: liveVer,
            lastSyncedDriveVersion: lastSynced,
            driveInSync,
            bridgePendingSync,
            matched: !st.lastError && totalMismatchCount === 0,
            lastError: String(st.lastError || ""),
            lastSummary: String(st.lastSummary || ""),
            recentConflictCount,
            dashboardMismatchCount: dashDiffs.length,
            cashMismatchCount: cashDiffs.length,
            totalMismatchCount,
            sampleMismatches: [...dashDiffs.slice(0, 6), ...cashDiffs.slice(0, 6)].slice(0, 10),
            ...(pair.pipelineBridgeOverflowJobsCount > 0
              ? {
                  pipelineBridgeOverflowJobsCount: pair.pipelineBridgeOverflowJobsCount,
                  pipelineOverflowAdjustedCellsCount: pair.pipelineOverflowAdjustedCellsCount,
                }
              : {}),
            error: null,
          };
        } catch (clientErr) {
          return {
            clientName: c.client_name,
            bridgeMode,
            driveVersion: "",
            lastSyncedDriveVersion: lastSynced,
            driveInSync: false,
            bridgePendingSync: false,
            matched: false,
            lastError: String(st.lastError || ""),
            lastSummary: String(st.lastSummary || ""),
            recentConflictCount,
            dashboardMismatchCount: 0,
            cashMismatchCount: 0,
            totalMismatchCount: 0,
            sampleMismatches: [],
            error: clientErr.message || "Parity check failed.",
          };
        }
      })
    );
    results.push(...batchRes);
  }

  const errorClientsCount = results.filter((r) => Boolean(r.error || r.lastError)).length;
  const mismatchClientsCount = results.filter((r) => !r.error && r.totalMismatchCount > 0).length;
  const matchedClientsCount = results.filter((r) => !r.error && !r.lastError && r.totalMismatchCount === 0).length;

  return {
    success: true,
    checkedAt: new Date().toISOString(),
    clientsChecked: results.length,
    matchedClientsCount,
    mismatchClientsCount,
    errorClientsCount,
    results,
  };
}
