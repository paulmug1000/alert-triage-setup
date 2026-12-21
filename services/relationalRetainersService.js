/**
 * ============================================================================
 * RELATIONAL RETAINERS DIRECT SQL SERVICE (Stage 8C-2b)
 * ============================================================================
 * Executes zero-Sheets PostgreSQL mutations for Fixed-Schedule and Variable
 * Retainers when `clients.jobs_write_mode === 'relational_direct'` and Phase 8
 * / Phase 2 relational read+write modes are active.
 *
 * Maintains 100% verbatim Parity & Invariants across:
 *   - `pulse_retainer_series` (`series_type = 'fixed' | 'variable'`)
 *   - `pulse_retainer_periods` (Fixed Retainer child periods `period_index = 0..N-1`)
 *   - `pulse_jobs` (`raw_scalars`, `extra_fields`, `custom_formulas`, `jc_*`, `AE` tag)
 *   - `pulse_job_invoices` / `pulse_job_expenses` (`retainer_period_id` + accounting FKs)
 *   - `pulse_sheet_bridge_layout_map` & virtual grid engine projection
 *
 * Security / Circular-Import Guardrail:
 *   NEVER add top-level static imports from `./workspaces.js`, `./retainers.js`,
 *   `./proactiveChecks.js`, or `./accountingCatalogService.js`. Use lazy
 *   `await import(...)` inside async functions.
 * ============================================================================
 */

import { waitUntil } from "@vercel/functions";
import { getSupabaseAdmin, fetchAllPagedRows } from "./supabaseClient.js";
import { colLetterToNum, extractSheetIdFromUrl } from "./sheetUtils.js";
import { parseDateToExcelSerial } from "./calcEngine/jobVectors.js";
import { sanitizeFormulaInput } from "./userPermissions.js";
import { normalizeCellForStorage } from "./utils/sheetValueUtils.js";
import { commitDirectRelationalProjectionToEngine_, resolveStage2WriteMode_ } from "./masterEngineService.js";
import { loadTenantKeyInfo } from "./tenantKeyInfoService.js";
import {
  buildTypedJobReadRecordsFromBundle,
  buildCompatRowArrayFromTypedRecords,
} from "./relationalJobReadService.js";
import {
  buildEvaluatedPureJobUpdatePayloads_,
  syncAndEvaluatePureJobFormulas_,
} from "./relationalJobWriteEngine.js";
import {
  preloadClientRelationalJobsBundle,
  buildRelationalFormattedTabRowsFromBundle,
  projectPhase8ModelToTabGrid,
  parseTabGridToRelationalModel,
  buildCanonicalJobTabHeaderRow,
  buildPhase8PlacedJobsList_,
} from "./relationalJobsService.js";
import {
  extractFixedRetainerPeriodsForJob,
  repackClientBridgeLayoutMap,
  rewriteSheetFormulaForRowAndSlotShift,
  splitEntityFormulasAndNotes,
  syncJobBridgeLayoutAfterDirectWrite,
  syncManyJobBridgeLayoutsAfterDirectWrite,
} from "./phase8BridgeLayoutService.js";
import { getToleranceValues } from "./sharedHelpers.js";
import { getExternalSheetLinksMapForClient, getJobExternalSheetLinks } from "./externalSheetLinksService.js";
import {
  formulaRefsExternalOrCustomTab_,
  isOverridableJobCostingDefaultFormula_,
  buildFormulaOverrideWarningResponse,
} from "./formulaOverrideHelper.js";
import { relinkNotesForJobChange } from "./pulseNotesService.js";
import { buildJobNoteKey, buildJobNoteLabel } from "../utils/pulseNotesKeys.js";
import {
  allocateSheetRowsAtomic,
  applyA1BatchToVirtualGrid_,
  applyNormalizedCellWrite_,
  getLiveClientTabGrid_,
  isDirectRelationalWriteEnabled,
  mergePreservedJobExtraFields_,
  reconcileAndPersistJobSlotsDirect_,
  remapNormResForResponse_,
  resolveDirectWriteContext_,
  resolveJobAndSlotDirect_,
  resolveSlotFkMapsDirect_,
  writeVirtualGridCell_,
} from "./relationalWorkspaceService.js";
import {
  isJobCostingColJLikelihoodFormula,
  isJobCostingStyle,
  getJobCostingRowFormulasLetterMap,
  isNoEndDateSentinel,
  NO_END_DATE_SHEET_VALUE,
  isPlaceholderInvoice,
  isPlaceholderExpense,
  stripSheetTextEscape,
  canonicalizeInvoiceStatus,
  canonicalizeExpenseStatus,
  parseVariableRetainerTag,
  formatVariableRetainerTag,
  formatVarRetainerMonthJobName,
  computeInclusiveRetainerMonths,
  isFixedScheduleRetainer,
  parseSheetDate,
  toSheetDateFormat,
  evaluateVariableRetainerConversionEligibility,
  hasActiveCrmIntegration,
  isCrmDrivenTab,
  ALLOWED_JOB_ADDED_SOURCES,
  buildJobAddedMeta,
  resolveDirectCostPlaceholderVat,
  normalizePeriodDirectCostOverridesMap,
  normalizePeriodRevenueOverridesMap,
  resolveFixedRetainerPeriodTargetDirectCosts,
  resolveFixedRetainerPeriodTargetRevenue,
  checkFixedRetainerInPlaceRevenueAlignment,
} from "../utils/helpers.js";

const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function normText_(v) {
  return String(v ?? "").trim().toLowerCase();
}

function toDateRawScalar_(val) {
  if (val === null || val === undefined || val === "") return "";
  if (typeof val === "number" && Number.isFinite(val)) return val;
  const ser = parseDateToExcelSerial(val);
  return ser !== null && Number.isFinite(ser) ? ser : val;
}

function buildFixedSeriesKey_(rowNum, customerName, jobName, jobId = null) {
  const validRow = parseValidRowNum_(rowNum);
  const rowTag = validRow !== null ? `r${validRow}` : `id_${String(jobId || "0")}`;
  return `fr::${rowTag}::${normText_(customerName)}::${normText_(jobName)}`;
}

function buildVarSeriesKey_(customerName, seriesName) {
  return `vr::${normText_(customerName)}::${normText_(seriesName)}`;
}

function parseYmKeyFromDateObj_(d) {
  if (!(d instanceof Date) || Number.isNaN(d.getTime())) return "";
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

function isPureRelationalCtx_(sbCtx) {
  return Boolean(
    sbCtx &&
    (sbCtx.phase8Mode === "pure_relational" || sbCtx.phase9CalcMode === "pure_relational" || sbCtx.gridStorageRetired)
  );
}

async function repackConfirmedAndSyncBridgeSafely_(
  sbCtx,
  tabNames = ["Confirmed"],
  {
    uniformShiftAfterRow = null,
    extraStructuralOps = null,
    bridgeSyncMode = "incremental",
    deferComparisonRecompute = true,
  } = {}
) {
  const isLiveBridge = sbCtx?.sheetBridgeMode === "live";
  const isScopedPush = Boolean(isLiveBridge && sbCtx?.clientName && bridgeSyncMode === "scoped_push");
  const targetCtx = isScopedPush ? { ...sbCtx, _suppressBridgeOutbound: true } : sbCtx;

  const repackOpts = {
    tabNames,
    recompute: false,
    forceForOffBridge: true,
  };
  if (uniformShiftAfterRow) {
    repackOpts.uniformShiftAfterRow = uniformShiftAfterRow;
  }
  if (isLiveBridge) {
    repackOpts.autoRecordInsertOps = !isScopedPush && !uniformShiftAfterRow;
  }
  const runRepack_ = () =>
    repackClientBridgeLayoutMap(targetCtx, { ...repackOpts, forceForOffBridge: true });

  if (isLiveBridge && sbCtx?.clientName && !isScopedPush) {
    const { withClientSheetBridgeLock, recordBridgeStructuralRequests } = await import("./clientSheetBridgeService.js");
    await withClientSheetBridgeLock(sbCtx.clientName, async () => {
      await runRepack_();
      if (Array.isArray(extraStructuralOps) && extraStructuralOps.length > 0) {
        const metaBySheetId = new Map();
        const requests = [];
        for (const op of extraStructuralOps) {
          if (!op?.req) continue;
          requests.push(op.req);
          if (op.sheetId !== undefined && op.sheetId !== null && op.tabName) {
            metaBySheetId.set(op.sheetId, { tab_name: op.tabName });
          }
        }
        if (requests.length > 0) {
          await recordBridgeStructuralRequests(sbCtx.clientName, requests, metaBySheetId);
        }
      }
    });
  } else {
    await runRepack_();
  }

  const engineRes = await commitDirectRelationalProjectionToEngine_(targetCtx, tabNames, { deferComparisonRecompute });
  const bridgePushTabs = [
    ...new Set([
      ...(Array.isArray(tabNames) ? tabNames : []),
      ...(Array.isArray(engineRes?.commSyncOutboundTabs) ? engineRes.commSyncOutboundTabs : []),
    ]),
  ];

  if (isScopedPush) {
    const { pushSupabaseClientToSheet } = await import("./clientSheetBridgeService.js");
    const bgPush = pushSupabaseClientToSheet(sbCtx.clientName, {
      tabNames: bridgePushTabs,
      waitForLockMs: 15000,
    }).catch((err) => {
      console.warn(`[relationalRetainers] Live sheet bridge sync warning (${sbCtx.clientName}):`, err?.message);
    });
    try {
      if (typeof waitUntil === "function") waitUntil(bgPush);
    } catch { }
  }
}

async function rebalanceVariableRetainerAutoPlaceholderExpense_(
  supabase,
  sbCtx,
  { job, monthStart, targetDC, existingExps = [], expDay = 28, defaultDaysToPay = 30, vatClean = "Yes", defaultDirectCostVat = undefined }
) {
  const isAutoPlaceholderExp = (e) => {
    const extId = String(e?.external_app_id || "").trim();
    const desc = String(e?.description || "").trim();
    return Boolean(e?.is_placeholder && (/^PLACE-EXP/i.test(extId) || /^Placeholder - Direct cost$/i.test(desc)));
  };
  const autoExps = [];
  let nonAutoTotal = 0;
  for (const e of existingExps || []) {
    if (isAutoPlaceholderExp(e)) autoExps.push(e);
    else nonAutoTotal += parseFloat(e?.amount) || 0;
  }
  nonAutoTotal = Math.round(nonAutoTotal * 100) / 100;
  const gap = Math.max(0, Math.round((Number(targetDC || 0) - nonAutoTotal) * 100) / 100);

  if (gap > 0.01) {
    if (autoExps.length > 0) {
      const primary = autoExps[0];
      if (Math.abs((parseFloat(primary.amount) || 0) - gap) > 0.005) {
        const nextRaw = Array.isArray(primary.raw_cells) ? [...primary.raw_cells] : [];
        while (nextRaw.length < 7) nextRaw.push("");
        nextRaw[1] = gap;
        await supabase
          .from("pulse_job_expenses")
          .update({ amount: gap, raw_cells: nextRaw })
          .eq("id", primary.id)
          .eq("client_id", sbCtx.clientId);
      }
      if (autoExps.length > 1) {
        const extraIds = autoExps.slice(1).map((e) => e.id).filter(Boolean);
        if (extraIds.length > 0) {
          await supabase.from("pulse_job_expenses").delete().in("id", extraIds).eq("client_id", sbCtx.clientId);
        }
      }
    } else {
      const mDate = monthStart instanceof Date && !Number.isNaN(monthStart.getTime()) ? monthStart : parseSheetDate(job?.start_date) || new Date();
      const yr = mDate.getFullYear();
      const mo = mDate.getMonth();
      const maxDim = new Date(yr, mo + 1, 0).getDate();
      const expDateStr = toSheetDateFormat(new Date(yr, mo, Math.min(expDay || 28, maxDim)));
      const mShort = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][mo];
      const yShort = String(yr).slice(-2);
      const phId = `PLACE-EXP-${mShort}-${yShort}-${Math.floor(1000 + Math.random() * 9000)}`;
      const occ = new Set((existingExps || []).map((e) => `${Number(e.row_offset) || 0}:${Number(e.slot_index) || 0}`));
      let rOff = 0;
      let sIdx = 0;
      outer: for (rOff = 0; rOff <= (Number(job?.sheet_child_row_count) || 0) + 1; rOff++) {
        for (sIdx = 0; sIdx < 3; sIdx++) {
          if (!occ.has(`${rOff}:${sIdx}`)) break outer;
        }
      }
      const resolvedAutoExpVat = resolveDirectCostPlaceholderVat({
        defaultDirectCostVat,
        jobVat: vatClean || job?.vat_applicable || "Yes",
      });
      await supabase.from("pulse_job_expenses").insert({
        job_id: job.id,
        client_id: sbCtx.clientId,
        client_name: sbCtx.clientName,
        row_offset: rOff,
        slot_index: sIdx,
        slot_order: (existingExps || []).length,
        description: "Placeholder - Direct cost",
        amount: gap,
        vat_applicable: resolvedAutoExpVat,
        received_date: expDateStr,
        days_to_pay: defaultDaysToPay,
        status: "",
        external_app_id: phId,
        is_placeholder: true,
        raw_cells: ["Placeholder - Direct cost", gap, resolvedAutoExpVat, expDateStr, defaultDaysToPay, "", phId],
        custom_formulas: {},
        field_formulas: {},
        cell_notes: {},
        field_notes: {},
      });
    }
  } else if (autoExps.length > 0) {
    const autoIds = autoExps.map((e) => e.id).filter(Boolean);
    if (autoIds.length > 0) {
      await supabase.from("pulse_job_expenses").delete().in("id", autoIds).eq("client_id", sbCtx.clientId);
    }
  }
}

export async function tidyUpRetainersDirect({
  clientSheetId,
  clientName = "",
  masterSheetId = "",
} = {}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "jobs")) return { handled: false };
  if (masterSheetId && !sbCtx.masterSheetId) sbCtx.masterSheetId = masterSheetId;

  const supabase = getSupabaseAdmin();
  const { data: jobs, error: jErr } = await fetchAllPagedRows(() =>
    supabase
      .from("pulse_jobs")
      .select("id, sort_order, sheet_row_num, customer_name, job_name, job_type, uneven_split, retainer_series_id, start_date, end_date, no_end_date")
      .eq("client_id", sbCtx.clientId)
      .eq("tab_type", "confirmed")
      .order("sort_order", { ascending: true })
      .order("sheet_row_num", { ascending: true, nullsFirst: false })
      .order("id", { ascending: true })
  );
  if (jErr) throw new Error(`Failed loading Confirmed jobs for retainer tidy: ${jErr.message}`);

  const list = jobs || [];
  const varSeriesGroups = new Map();
  const varSeenKey = new Set();
  for (const j of list) {
    const tag = parseVariableRetainerTag(j.uneven_split);
    const sKey = tag ? `vr:${String(j.retainer_series_id || tag.seriesName).toLowerCase()}` : null;
    if (sKey) {
      if (!varSeriesGroups.has(sKey)) varSeriesGroups.set(sKey, []);
      varSeriesGroups.get(sKey).push(j);
    }
  }
  for (const arr of varSeriesGroups.values()) {
    arr.sort((a, b) => {
      const da = parseSheetDate(a.start_date)?.getTime() ?? 0;
      const db = parseSheetDate(b.start_date)?.getTime() ?? 0;
      if (da !== db) return da - db;
      return (Number(a.sort_order) || 0) - (Number(b.sort_order) || 0);
    });
  }

  const ordered = [];
  for (const j of list) {
    const tag = parseVariableRetainerTag(j.uneven_split);
    const sKey = tag ? `vr:${String(j.retainer_series_id || tag.seriesName).toLowerCase()}` : null;
    if (sKey) {
      if (!varSeenKey.has(sKey)) {
        varSeenKey.add(sKey);
        ordered.push(...(varSeriesGroups.get(sKey) || [j]));
      }
    } else {
      ordered.push(j);
    }
  }

  let updatedCount = 0;
  const updates = [];
  ordered.forEach((j, idx) => {
    const nextSort = (idx + 1) * 100;
    if (Number(j.sort_order) !== nextSort) {
      updates.push({ id: j.id, sort_order: nextSort });
    }
  });
  if (updates.length > 0) {
    const uRes = await Promise.all(
      updates.map((u) =>
        supabase
          .from("pulse_jobs")
          .update({ sort_order: u.sort_order })
          .eq("id", u.id)
          .eq("client_id", sbCtx.clientId)
      )
    );
    for (const r of uRes) {
      if (r?.error) throw new Error(`Failed updating retainer sort order: ${r.error.message}`);
    }
    updatedCount = updates.length;
  }

  if (sbCtx.sheetBridgeMode === "off") {
    await commitDirectRelationalProjectionToEngine_(sbCtx, ["Confirmed"], { deferComparisonRecompute: true });
    return {
      handled: true,
      success: true,
      skippedBridgeOff: true,
      updatedCount,
      clientName: sbCtx.clientName,
      masterSheetId: sbCtx.masterSheetId,
      message: "Retainers tidied cleanly in pure relational mode.",
    };
  }

  if (sbCtx.sheetBridgeMode === "live") {
    await repackConfirmedAndSyncBridgeSafely_(sbCtx, ["Confirmed"], {
      bridgeSyncMode: "scoped_push",
      deferComparisonRecompute: true,
    });
  } else {
    await repackClientBridgeLayoutMap(sbCtx, { tabNames: ["Confirmed"], recompute: false, forceForOffBridge: true });
    await commitDirectRelationalProjectionToEngine_(sbCtx, ["Confirmed"], { deferComparisonRecompute: true });
  }

  return {
    handled: true,
    success: true,
    skippedBridgeOff: false,
    updatedCount,
    clientName: sbCtx.clientName,
    masterSheetId: sbCtx.masterSheetId,
    message: "Successfully tidied up retainers",
  };
}

function parseNonNegDays_(rawVal, fallback = 30) {
  if (rawVal === undefined || rawVal === null || String(rawVal).trim() === "") return fallback;
  const n = parseInt(String(rawVal).replace(/[^\d.-]/g, ""), 10);
  return !Number.isNaN(n) && n >= 0 && n <= 365 ? n : fallback;
}

function parseValidRowNum_(val) {
  if (val === null || val === undefined || val === "") return null;
  const n = Number(val);
  return Number.isInteger(n) && n >= 2 ? n : null;
}

function nonFormulaStr_(val) {
  const s = String(val ?? "").trim();
  return s && !s.startsWith("=") ? s : "";
}

function safeMoneyCell_(retMod, row, colIdx, jcColIdx = null, isJobCosting = false) {
  const primary = row?.[colIdx];
  const sPrimary = String(primary ?? "").trim();
  const primaryIsFormula = sPrimary.startsWith("=");
  const primaryNum = !primaryIsFormula && sPrimary ? retMod.retParseMoney(primary) : 0;
  if (!primaryIsFormula && sPrimary && primaryNum !== 0) return primaryNum;
  if (isJobCosting && jcColIdx !== null) {
    const fb = row?.[jcColIdx];
    const sFb = String(fb ?? "").trim();
    if (sFb && !sFb.startsWith("=")) return retMod.retParseMoney(fb);
  }
  return primaryNum;
}

function safeDateCell_(retMod, row, colIdx, jcColIdx = null, isJobCosting = false) {
  const raw = isJobCosting && jcColIdx !== null
    ? (nonFormulaStr_(row?.[jcColIdx]) || nonFormulaStr_(row?.[colIdx]))
    : (nonFormulaStr_(row?.[colIdx]) || (jcColIdx !== null ? nonFormulaStr_(row?.[jcColIdx]) : ""));
  return raw ? retMod.retParseSheetDate(raw) : null;
}

function isJobCostingKeyInfoStyle_(val) {
  const s = String(val || "").trim().toLowerCase();
  return s === "jobcosting" || s === "job costing" || s === "yes";
}

async function deleteJobsAndChildrenDirect_(supabase, sbCtx, tabName, jobIds) {
  const ids = Array.isArray(jobIds) ? jobIds.filter(Boolean) : [];
  if (ids.length === 0) return;
  const effTab = tabName === "Pipeline" ? "Pipeline" : "Confirmed";
  const childDelResults = await Promise.all([
    supabase
      .from("pulse_sheet_bridge_layout_map")
      .delete()
      .eq("client_id", sbCtx.clientId)
      .eq("tab_name", effTab)
      .in("entity_id", ids),
    supabase
      .from("pulse_sheet_bridge_layout_map")
      .delete()
      .eq("client_id", sbCtx.clientId)
      .eq("tab_name", effTab)
      .in("parent_entity_id", ids),
    supabase
      .from("pulse_retainer_periods")
      .delete()
      .eq("client_id", sbCtx.clientId)
      .in("job_id", ids),
    supabase
      .from("pulse_job_invoices")
      .delete()
      .eq("client_id", sbCtx.clientId)
      .in("job_id", ids),
    supabase
      .from("pulse_job_expenses")
      .delete()
      .eq("client_id", sbCtx.clientId)
      .in("job_id", ids),
    supabase
      .from("pulse_notes")
      .delete()
      .eq("client_id", sbCtx.clientId)
      .in("job_id", ids),
  ]);
  for (const res of childDelResults) {
    if (res?.error) throw new Error(`Failed deleting job child records: ${res.error.message}`);
  }
  const { error: delJobErr } = await supabase
    .from("pulse_jobs")
    .delete()
    .eq("client_id", sbCtx.clientId)
    .in("id", ids);
  if (delJobErr) throw new Error(`Failed deleting jobs: ${delJobErr.message}`);
}

/**
 * Syncs `pulse_retainer_series` + `pulse_retainer_periods` + `retainer_period_id` links
 * for a Confirmed/Pipeline Fixed-Schedule Retainer job and returns updated IDs.
 */
export async function syncFixedRetainerPeriodsAndSeriesDirect_(
  supabase,
  sbCtx,
  {
    tabName = "Confirmed",
    job,
    invoices = null,
    expenses = null,
    billingIntervalMonths = 1,
    invoiceSendDay = 28,
  }
) {
  if (!job?.id) return { seriesId: null, periods: [] };
  const tabType = tabName === "Pipeline" ? "pipeline" : "confirmed";

  let invList = Array.isArray(invoices) ? invoices : null;
  let expList = Array.isArray(expenses) ? expenses : null;
  if (!invList || !expList) {
    const [invRes, expRes] = await Promise.all([
      invList
        ? Promise.resolve({ data: invList })
        : supabase
          .from("pulse_job_invoices")
          .select("*")
          .eq("client_id", sbCtx.clientId)
          .eq("job_id", job.id)
          .order("row_offset", { ascending: true })
          .order("slot_index", { ascending: true }),
      expList
        ? Promise.resolve({ data: expList })
        : supabase
          .from("pulse_job_expenses")
          .select("*")
          .eq("client_id", sbCtx.clientId)
          .eq("job_id", job.id)
          .order("row_offset", { ascending: true })
          .order("slot_index", { ascending: true }),
    ]);
    if (invRes.error) throw new Error(`Failed loading fixed retainer invoices: ${invRes.error.message}`);
    if (expRes.error) throw new Error(`Failed loading fixed retainer expenses: ${expRes.error.message}`);
    invList = invRes.data || [];
    expList = expRes.data || [];
  }

  // Upsert or update Fixed pulse_retainer_series
  const seriesKey = buildFixedSeriesKey_(job.sheet_row_num, job.customer_name, job.job_name, job.id);
  let seriesId = job.retainer_series_id || null;
  const effStart = String((job.is_job_costing ? (job.jc_start_date || job.start_date) : job.start_date) || "").trim();
  const effEnd = String((job.is_job_costing ? (job.jc_end_date || job.end_date) : job.end_date) || "").trim();
  const effRev = job.is_job_costing ? (Number(job.jc_job_revenue ?? job.revenue) || 0) : (Number(job.revenue) || 0);
  const effDc = job.is_job_costing ? (Number(job.jc_contractor_costs ?? job.direct_costs) || 0) : (Number(job.direct_costs) || 0);
  const seriesPayload = {
    client_id: sbCtx.clientId,
    client_name: sbCtx.clientName,
    tab_type: tabType,
    series_type: "fixed",
    series_key: seriesKey,
    customer_name: String(job.customer_name || "").trim(),
    series_name: String(job.job_name || "").trim(),
    project_code: String(job.project_code || "").trim(),
    lead_source: String(job.lead_source || "").trim(),
    product_line: String(job.product_line || "").trim(),
    vat_applicable: String(job.vat_applicable || "Yes").trim() || "Yes",
    base_revenue: effRev,
    base_direct_costs: effDc,
    billing_interval_months: Math.max(1, parseInt(billingIntervalMonths, 10) || 1),
    invoice_send_day: Math.max(1, Math.min(31, parseInt(invoiceSendDay, 10) || 28)),
    start_date: effStart,
    end_date: effEnd,
    no_end_date: Boolean(job.no_end_date || isNoEndDateSentinel(effEnd)),
    metadata: { source: "fixed_retainer_row", sheetRowNum: parseValidRowNum_(job.sheet_row_num) || 0 },
  };

  if (seriesId) {
    const { data: existingSeries, error: exSerErr } = await supabase
      .from("pulse_retainer_series")
      .select("id, series_type")
      .eq("id", seriesId)
      .eq("client_id", sbCtx.clientId)
      .maybeSingle();
    if (exSerErr) throw new Error(`Failed loading fixed retainer series: ${exSerErr.message}`);
    if (existingSeries?.id) {
      const { error: updSerErr } = await supabase
        .from("pulse_retainer_series")
        .update(seriesPayload)
        .eq("id", existingSeries.id)
        .eq("client_id", sbCtx.clientId);
      if (updSerErr) throw new Error(`Failed updating fixed retainer series: ${updSerErr.message}`);
    } else {
      seriesId = null;
    }
  }

  if (!seriesId) {
    const { data: upsertedSeries, error: serErr } = await supabase
      .from("pulse_retainer_series")
      .upsert(seriesPayload, { onConflict: "client_id,tab_type,series_key" })
      .select("id")
      .single();
    if (serErr) throw new Error(`Failed upserting fixed retainer series: ${serErr.message}`);
    seriesId = upsertedSeries.id;
  }

  // Mirror child row labels into pulse_jobs.extra_fields so both legacy & Phase 8 readers match
  const { data: existingPeriodRows } = await supabase
    .from("pulse_retainer_periods")
    .select("id, period_index, customer_name, job_name, project_code, revenue, direct_costs, vat_applicable, job_type, product_line, metadata")
    .eq("client_id", sbCtx.clientId)
    .eq("job_id", job.id)
    .order("period_index", { ascending: true });
  const maxOffset = Math.max(
    Number(job.sheet_child_row_count) || 0,
    ...invList.map((i) => Number(i.row_offset) || 0),
    ...expList.map((e) => Number(e.row_offset) || 0)
  );
  const nextExtra = job.extra_fields && typeof job.extra_fields === "object" ? { ...job.extra_fields } : {};
  for (const ep of existingPeriodRows || []) {
    const metaOff = Number(ep?.metadata?.sourceRowOffset);
    const off = Number.isInteger(metaOff) && metaOff >= 1 ? metaOff : (Number(ep.period_index) || 0) + 1;
    if (off < 1 || off > maxOffset) continue;
    const cc = ep.metadata?.childCols && typeof ep.metadata.childCols === "object" ? ep.metadata.childCols : {};
    const fillMissingExtra = (cKey, val) => {
      const ek = `${off}:${cKey}`;
      if (!Object.prototype.hasOwnProperty.call(nextExtra, ek) && val !== undefined && val !== null && val !== "") {
        nextExtra[ek] = val;
      }
    };
    fillMissingExtra("0", cc["0"] ?? ep.customer_name);
    fillMissingExtra("1", cc["1"] ?? ep.job_name);
    fillMissingExtra("2", cc["2"] ?? ep.project_code);
    fillMissingExtra("34", cc["34"] ?? ep.vat_applicable);
    fillMissingExtra("35", cc["35"] ?? ep.job_type);
    fillMissingExtra("36", cc["36"] ?? ep.product_line);
    for (const [cKey, val] of Object.entries(cc)) {
      if (PROTOTYPE_KEYS.has(cKey)) continue;
      fillMissingExtra(cKey, val);
    }
  }
  for (const k of Object.keys(nextExtra)) {
    if (k.startsWith("_") || PROTOTYPE_KEYS.has(k)) continue;
    const colon = k.indexOf(":");
    if (colon > 0) {
      const off = parseInt(k.slice(0, colon), 10);
      if (Number.isInteger(off) && off > maxOffset) delete nextExtra[k];
    }
  }
  const jobWithSeries = {
    ...job,
    retainer_series_id: seriesId,
    sheet_child_row_count: maxOffset,
    extra_fields: nextExtra,
  };

  const { error: jobLinkErr } = await supabase
    .from("pulse_jobs")
    .update({
      retainer_series_id: seriesId,
      sheet_child_row_count: maxOffset,
      extra_fields: nextExtra,
    })
    .eq("id", job.id)
    .eq("client_id", sbCtx.clientId);
  if (jobLinkErr) throw new Error(`Failed updating job series link: ${jobLinkErr.message}`);

  const seriesById = new Map([[seriesId, { id: seriesId, ...seriesPayload }]]);
  const extracted = extractFixedRetainerPeriodsForJob({
    job: jobWithSeries,
    seriesById,
    invoicesForJob: invList,
    expensesForJob: expList,
    existingPeriods: existingPeriodRows || [],
  });

  const desiredPeriods = extracted.periods || [];
  if (desiredPeriods.length > 0) {
    const { data: upsertedPeriods, error: perErr } = await supabase
      .from("pulse_retainer_periods")
      .upsert(desiredPeriods, { onConflict: "job_id,period_index" })
      .select("id, period_index");
    if (perErr) throw new Error(`Failed upserting retainer periods: ${perErr.message}`);

    const periodIdByIdx = new Map((upsertedPeriods || []).map((p) => [Number(p.period_index), p.id]));
    const { error: delPerErr } = await supabase
      .from("pulse_retainer_periods")
      .delete()
      .eq("client_id", sbCtx.clientId)
      .eq("job_id", job.id)
      .gte("period_index", desiredPeriods.length);
    if (delPerErr) throw new Error(`Failed pruning stale retainer periods: ${delPerErr.message}`);

    // Link retainer_period_id on child invoices & expenses (preserving multi-row overflow links)
    const invPeriodIdxMap = new Map((extracted.invoicePeriodLinks || []).map((l) => [l.invoiceId, l.periodIndex]));
    const expPeriodIdxMap = new Map((extracted.expensePeriodLinks || []).map((l) => [l.expenseId, l.periodIndex]));
    const invUpdates = invList
      .filter((i) => Number(i.row_offset) > 0)
      .map((i) => {
        const mappedPIdx =
          i.id && invPeriodIdxMap.has(i.id)
            ? invPeriodIdxMap.get(i.id)
            : Number(i.row_offset) - 1;
        return {
          id: i.id,
          targetPeriodId: periodIdByIdx.get(mappedPIdx) || i.retainer_period_id || null,
          curPeriodId: i.retainer_period_id || null,
        };
      })
      .filter((x) => x.targetPeriodId !== x.curPeriodId);

    const expUpdates = expList
      .filter((e) => Number(e.row_offset) > 0)
      .map((e) => {
        const mappedPIdx =
          e.id && expPeriodIdxMap.has(e.id)
            ? expPeriodIdxMap.get(e.id)
            : Number(e.row_offset) - 1;
        return {
          id: e.id,
          targetPeriodId: periodIdByIdx.get(mappedPIdx) || e.retainer_period_id || null,
          curPeriodId: e.retainer_period_id || null,
        };
      })
      .filter((x) => x.targetPeriodId !== x.curPeriodId);

    const linkResults = await Promise.all([
      ...invUpdates.map((u) =>
        supabase
          .from("pulse_job_invoices")
          .update({ retainer_period_id: u.targetPeriodId })
          .eq("id", u.id)
          .eq("client_id", sbCtx.clientId)
      ),
      ...expUpdates.map((u) =>
        supabase
          .from("pulse_job_expenses")
          .update({ retainer_period_id: u.targetPeriodId })
          .eq("id", u.id)
          .eq("client_id", sbCtx.clientId)
      ),
    ]);
    for (const lr of linkResults) {
      if (lr?.error) throw new Error(`Failed linking retainer period to slot: ${lr.error.message}`);
    }

    return { seriesId, periods: upsertedPeriods || [] };
  }

  const { error: clrPerErr } = await supabase
    .from("pulse_retainer_periods")
    .delete()
    .eq("client_id", sbCtx.clientId)
    .eq("job_id", job.id);
  if (clrPerErr) throw new Error(`Failed clearing retainer periods: ${clrPerErr.message}`);

  return { seriesId, periods: [] };
}

async function loadRetainerEntityTabMeta_(
  supabase,
  sbCtx,
  tabName = "Confirmed",
  { isJcHint = false, loadKi = false } = {}
) {
  const stage2Mode = resolveStage2WriteMode_(sbCtx);
  if (stage2Mode === "pure_entity") {
    const tki = await loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => ({}));
    const isJobCosting = Boolean(
      isJcHint || isJobCostingKeyInfoStyle_(tki?.job_costing_style) || sbCtx?.metadata?.jobCosting
    );
    const headerRow = buildCanonicalJobTabHeaderRow(tabName, { isJobCosting });
    return { isPureEntity: true, headerRow, isJobCosting, tenantKeyInfo: tki || {}, kiRows: [] };
  }
  const [{ data: bp }, kiGridRes, kiStyleRes] = await Promise.all([
    getLiveClientTabGrid_(sbCtx, tabName),
    loadKi ? getLiveClientTabGrid_(sbCtx, "KeyInfo").catch(() => ({ data: null })) : Promise.resolve({ data: null }),
    supabase
      .from("tenant_key_info")
      .select("job_costing_style")
      .eq("client_id", sbCtx.clientId)
      .maybeSingle()
      .then((r) => r)
      .catch(() => ({ data: null })),
  ]);
  let headerRow = Array.isArray(bp?.values_grid?.[0]) ? bp.values_grid[0] : [];
  const isJobCosting = Boolean(
    isJcHint ||
      isJobCostingKeyInfoStyle_(kiStyleRes?.data?.job_costing_style) ||
      sbCtx?.metadata?.jobCosting ||
      isJobCostingStyle({ headers: headerRow })
  );
  if (headerRow.length === 0 && isPureRelationalCtx_(sbCtx)) {
    headerRow = buildCanonicalJobTabHeaderRow(tabName, { isJobCosting });
  }
  return {
    isPureEntity: false,
    headerRow,
    isJobCosting,
    tenantKeyInfo: kiStyleRes?.data || {},
    kiRows: kiGridRes?.data?.values_grid || [],
  };
}

async function syncPureRetainerJobSemanticFormulasDirect_(
  supabase,
  sbCtx,
  { tabName = "Confirmed", jobIds = [], tenantKeyInfo = null } = {}
) {
  if (resolveStage2WriteMode_(sbCtx) !== "pure_entity") return;
  const cleanIds = [...new Set((jobIds || []).filter(Boolean))];
  if (cleanIds.length === 0) return;

  const tki = tenantKeyInfo || (await loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => ({})));
  const [jobsRes, invRes, expRes, perRes] = await Promise.all([
    supabase.from("pulse_jobs").select("*").eq("client_id", sbCtx.clientId).in("id", cleanIds),
    supabase.from("pulse_job_invoices").select("*").eq("client_id", sbCtx.clientId).in("job_id", cleanIds),
    supabase.from("pulse_job_expenses").select("*").eq("client_id", sbCtx.clientId).in("job_id", cleanIds),
    supabase.from("pulse_retainer_periods").select("*").eq("client_id", sbCtx.clientId).in("job_id", cleanIds),
  ]);
  if (jobsRes.error) throw new Error(`Failed loading retainer jobs for semantic sync: ${jobsRes.error.message}`);

  const invByJob = new Map();
  for (const i of invRes.data || []) {
    if (!invByJob.has(i.job_id)) invByJob.set(i.job_id, []);
    invByJob.get(i.job_id).push(i);
  }
  const expByJob = new Map();
  for (const e of expRes.data || []) {
    if (!expByJob.has(e.job_id)) expByJob.set(e.job_id, []);
    expByJob.get(e.job_id).push(e);
  }
  const perByJob = new Map();
  for (const p of perRes.data || []) {
    if (!perByJob.has(p.job_id)) perByJob.set(p.job_id, []);
    perByJob.get(p.job_id).push(p);
  }

  const updates = [];
  for (const job of jobsRes.data || []) {
    const jobInvs = invByJob.get(job.id) || [];
    const jobExps = expByJob.get(job.id) || [];
    const evalOut = syncAndEvaluatePureJobFormulas_({
      tabName,
      job,
      invoices: jobInvs,
      expenses: jobExps,
      retainerPeriods: perByJob.get(job.id) || [],
      tenantKeyInfo: tki,
      realParentRow1: parseValidRowNum_(job.sheet_row_num) ?? 2,
    });
    const { jobPatch, invoicePatches, expensePatches } = buildEvaluatedPureJobUpdatePayloads_(job, jobInvs, jobExps, evalOut);
    if (jobPatch && evalOut?.job?.id) {
      updates.push(
        supabase
          .from("pulse_jobs")
          .update(jobPatch)
          .eq("id", evalOut.job.id)
          .eq("client_id", sbCtx.clientId)
      );
    }
    for (const invUpd of invoicePatches) {
      updates.push(
        supabase
          .from("pulse_job_invoices")
          .update(invUpd.patch)
          .eq("id", invUpd.id)
          .eq("client_id", sbCtx.clientId)
      );
    }
    for (const expUpd of expensePatches) {
      updates.push(
        supabase
          .from("pulse_job_expenses")
          .update(expUpd.patch)
          .eq("id", expUpd.id)
          .eq("client_id", sbCtx.clientId)
      );
    }
  }
  if (updates.length > 0) {
    const results = await Promise.all(updates);
    for (const r of results) {
      if (r?.error) throw new Error(`Failed persisting pure retainer semantic formulas: ${r.error.message}`);
    }
  }
}

/**
 * Resolves a Fixed Retainer job + child rows + invoices + expenses in Supabase.
 */
async function loadConfirmedRetainerContextDirect_(
  supabase,
  sbCtx,
  { jobUuid = null, retainerSeriesId = null, retainerPeriodId = null, parentRowNum = null, client = "", jobName = "" }
) {
  let job = null;
  if (jobUuid) {
    const resolved = await resolveJobAndSlotDirect_({
      sbCtx,
      supabase,
      tabName: "Confirmed",
      jobUuid,
      allowFallbackByNames: false,
    });
    if (resolved?.job?.id && resolved.job.tab_type === "confirmed") job = resolved.job;
  }

  if (!job && retainerPeriodId) {
    const { data: perRow, error: perLookupErr } = await supabase
      .from("pulse_retainer_periods")
      .select("job_id")
      .eq("id", retainerPeriodId)
      .eq("client_id", sbCtx.clientId)
      .maybeSingle();
    if (perLookupErr) throw new Error(`Failed loading retainer period ${retainerPeriodId}: ${perLookupErr.message}`);
    if (perRow?.job_id) {
      const { data: perJob, error: pjErr } = await supabase
        .from("pulse_jobs")
        .select("*")
        .eq("id", perRow.job_id)
        .eq("client_id", sbCtx.clientId)
        .eq("tab_type", "confirmed")
        .maybeSingle();
      if (pjErr) throw new Error(`Failed loading retainer job for period ${retainerPeriodId}: ${pjErr.message}`);
      if (perJob?.id) job = perJob;
    }
  }

  if (!job && retainerSeriesId) {
    const { data: serJobs, error: serErr } = await supabase
      .from("pulse_jobs")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("tab_type", "confirmed")
      .eq("retainer_series_id", retainerSeriesId)
      .order("sheet_row_num", { ascending: true })
      .limit(1);
    if (serErr) throw new Error(`Failed loading retainer series ${retainerSeriesId}: ${serErr.message}`);
    if (serJobs?.[0]?.id) job = serJobs[0];
  }

  const parsedParentRow = parseInt(parentRowNum, 10);
  const nc = normText_(client);
  const nj = normText_(jobName);
  if (!job && !Number.isNaN(parsedParentRow) && parsedParentRow >= 2) {
    const { data: candidates, error: candErr } = await supabase
      .from("pulse_jobs")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("tab_type", "confirmed")
      .lte("sheet_row_num", parsedParentRow)
      .order("sheet_row_num", { ascending: false })
      .limit(1);
    if (candErr) throw new Error(`Failed loading Confirmed job at row ${parsedParentRow}: ${candErr.message}`);
    const cand = candidates?.[0];
    if (
      cand &&
      parsedParentRow <= Number(cand.sheet_row_num) + Math.max(0, Number(cand.sheet_child_row_count) || 0) &&
      (!nc || normText_(cand.customer_name) === nc) &&
      (!nj || normText_(cand.job_name) === nj)
    ) {
      job = cand;
    }
  }

  if (!job && (client || jobName)) {
    const { data: allConf, error: allConfErr } = await fetchAllPagedRows(() =>
      supabase
        .from("pulse_jobs")
        .select("*")
        .eq("client_id", sbCtx.clientId)
        .eq("tab_type", "confirmed")
        .order("sheet_row_num", { ascending: true })
        .order("id", { ascending: true })
    );
    if (allConfErr) throw new Error(`Failed searching Confirmed retainers: ${allConfErr.message}`);
    const matches = (allConf || []).filter((j) => (!nc || normText_(j.customer_name) === nc) && (!nj || normText_(j.job_name) === nj));
    if (matches.length > 0) {
      if (!Number.isNaN(parsedParentRow)) {
        matches.sort((a, b) => Math.abs((Number(a.sheet_row_num) || 0) - parsedParentRow) - Math.abs((Number(b.sheet_row_num) || 0) - parsedParentRow));
      }
      job = matches[0];
    }
  }

  if (!job?.id) return null;

  const [invRes, expRes, perRes, headerMeta, layoutRes] = await Promise.all([
    supabase
      .from("pulse_job_invoices")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("job_id", job.id)
      .order("row_offset", { ascending: true })
      .order("slot_index", { ascending: true }),
    supabase
      .from("pulse_job_expenses")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("job_id", job.id)
      .order("row_offset", { ascending: true })
      .order("slot_index", { ascending: true }),
    supabase
      .from("pulse_retainer_periods")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("job_id", job.id)
      .order("period_index", { ascending: true }),
    resolveStage2WriteMode_(sbCtx) === "pure_entity"
      ? loadRetainerEntityTabMeta_(supabase, sbCtx, "Confirmed", { isJcHint: Boolean(job.is_job_costing) })
      : getLiveClientTabGrid_(sbCtx, "Confirmed"),
    (async () => {
      const rows = [];
      for (let from = 0; ; from += 1000) {
        const { data, error } = await supabase
          .from("pulse_sheet_bridge_layout_map")
          .select("*")
          .eq("client_id", sbCtx.clientId)
          .eq("tab_name", "Confirmed")
          .or(`entity_id.eq.${job.id},parent_entity_id.eq.${job.id}`)
          .order("id", { ascending: true })
          .range(from, from + 999);
        if (error) return { data: [], error };
        if (!data || data.length === 0) break;
        rows.push(...data);
        if (data.length < 1000) break;
      }
      return { data: rows, error: null };
    })(),
  ]);

  if (invRes.error) throw new Error(`Failed loading retainer invoices for ${job.id}: ${invRes.error.message}`);
  if (expRes.error) throw new Error(`Failed loading retainer expenses for ${job.id}: ${expRes.error.message}`);
  if (perRes.error) throw new Error(`Failed loading retainer periods for ${job.id}: ${perRes.error.message}`);

  const invoices = invRes.data || [];
  const expenses = expRes.data || [];
  const periods = perRes.data || [];
  const bridgeLayoutRows = layoutRes?.data || [];
  let headerRow = headerMeta?.isPureEntity
    ? headerMeta.headerRow
    : Array.isArray(headerMeta?.data?.values_grid?.[0])
      ? headerMeta.data.values_grid[0]
      : [];
  const isJobCosting = headerMeta?.isPureEntity
    ? Boolean(job.is_job_costing || headerMeta.isJobCosting)
    : Boolean(job.is_job_costing) || isJobCostingStyle({ headers: headerRow });
  if (headerRow.length === 0 && isPureRelationalCtx_(sbCtx)) {
    headerRow = buildCanonicalJobTabHeaderRow("Confirmed", { isJobCosting });
  }

  return { job, invoices, expenses, periods, headerRow, isJobCosting, bridgeLayoutRows };
}

/**
 * Builds the in-memory 2D projected rows `[headerRow, parentRow, ...childRows]`
 * for a single Confirmed job starting at real `job.sheet_row_num` or virtual `2`.
 */
function projectSingleConfirmedRetainerGrid_(ctx, baseRowNum = null) {
  const { job, invoices, expenses, periods, headerRow, bridgeLayoutRows = [] } = ctx;
  const targetStartRow = Number.isInteger(baseRowNum) ? baseRowNum : (parseValidRowNum_(job.sheet_row_num) ?? 2);
  const isolatedJob = { ...job, sheet_row_num: targetStartRow };
  const shiftedLayoutMap = new Map();
  if (Array.isArray(bridgeLayoutRows) && bridgeLayoutRows.length > 0) {
    const jobPin = bridgeLayoutRows.find((r) => r.entity_type === "job" && r.entity_id === job.id);
    const oldBase = parseValidRowNum_(jobPin?.sheet_row_num) ?? parseValidRowNum_(job.sheet_row_num) ?? targetStartRow;
    const rowShift = targetStartRow - oldBase;
    for (const r of bridgeLayoutRows) {
      const curRow = parseValidRowNum_(r.sheet_row_num);
      const nextRow = curRow !== null ? curRow + rowShift : null;
      if (nextRow !== null && nextRow >= 2) {
        shiftedLayoutMap.set(`${r.entity_type}:${r.entity_id}`, { ...r, sheet_row_num: nextRow });
      }
    }
  }
  const projected = projectPhase8ModelToTabGrid({
    tabName: "Confirmed",
    jobs: [isolatedJob],
    invoicesByJobId: new Map([[job.id, invoices]]),
    expensesByJobId: new Map([[job.id, expenses]]),
    retainerPeriodsByJobId: new Map([[job.id, periods]]),
    bridgeLayoutByEntityKey: shiftedLayoutMap,
    baseValuesGrid: [headerRow],
    baseFormulasGrid: [headerRow],
    baseNotesGrid: {},
  });

  const parentIdx0 = targetStartRow - 1;
  const maxOffset = Math.max(
    0,
    Number(job.sheet_child_row_count) || 0,
    periods.length,
    ...invoices.map((i) => Number(i.row_offset) || 0),
    ...expenses.map((e) => Number(e.row_offset) || 0)
  );
  for (let off = 0; off <= maxOffset; off++) {
    const r0 = parentIdx0 + off;
    while (projected.valuesGrid.length <= r0) projected.valuesGrid.push([]);
    while (projected.formulasGrid.length <= r0) projected.formulasGrid.push([]);
    while (projected.valuesGrid[r0].length < 108) projected.valuesGrid[r0].push("");
    while (projected.formulasGrid[r0].length < 108) projected.formulasGrid[r0].push("");
  }

  const parentRow = projected.valuesGrid[parentIdx0] || [];
  const childRows = [];
  for (let off = 1; off <= maxOffset; off++) {
    childRows.push({
      rowNum: targetStartRow + off,
      rowOffset: off,
      row: projected.valuesGrid[parentIdx0 + off] || [],
    });
  }

  return {
    parentRowNum: targetStartRow,
    parentRow,
    childRows,
    valuesGrid: projected.valuesGrid,
    formulasGrid: projected.formulasGrid,
    notesGrid: projected.notesGrid,
  };
}

// ============================================================================
// FIXED RETAINER DIRECT WRITERS (100% VERBATIM SERVICES/RETAINERS.JS PARITY)
// ============================================================================

export async function renameRetainerJobDirect({
  clientSheetId,
  clientName = "",
  oldClient = "",
  oldJobName = "",
  newJobName = "",
  parentRowNum = null,
  jobUuid = null,
  retainerSeriesId = null,
  retainerPeriodId = null,
}) {
  if (!newJobName) return { handled: false };
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "jobs")) return { handled: false };

  const supabase = getSupabaseAdmin();
  const retMod = await import("./retainers.js");

  // Locate target job via UUID, seriesId, periodId, rowNum, or names
  const ctx = await loadConfirmedRetainerContextDirect_(supabase, sbCtx, {
    jobUuid,
    retainerSeriesId,
    retainerPeriodId,
    parentRowNum,
    client: oldClient,
    jobName: oldJobName,
  });
  if (!ctx?.job?.id) return { handled: false };

  const { job } = ctx;
  const varTagRaw = job.uneven_split || job.raw_scalars?.["30"] || "";
  const vrMeta = parseVariableRetainerTag(varTagRaw);

  if (vrMeta) {
    // Variable Retainer Rename: update series + EVERY sibling month job across Confirmed (fixes legacy window bug)
    const targetClientLower = normText_(job.customer_name || oldClient);
    const targetSeriesLower = normText_(vrMeta.seriesName);
    const cleanNewSeries = String(newJobName).replace(/[\r\n\t]+/g, " ").replace(/\|/g, "-").trim();

    let siblingJobs = [];
    if (job.retainer_series_id) {
      const { data, error: sibErr } = await supabase
        .from("pulse_jobs")
        .select("*")
        .eq("client_id", sbCtx.clientId)
        .eq("tab_type", "confirmed")
        .eq("retainer_series_id", job.retainer_series_id)
        .order("sheet_row_num", { ascending: true });
      if (sibErr) throw new Error(`Failed loading sibling variable retainer jobs: ${sibErr.message}`);
      siblingJobs = data || [];
    }
    if (siblingJobs.length === 0) {
      const { data: allConf, error: allSibErr } = await fetchAllPagedRows(() =>
        supabase
          .from("pulse_jobs")
          .select("*")
          .eq("client_id", sbCtx.clientId)
          .eq("tab_type", "confirmed")
          .order("sheet_row_num", { ascending: true })
          .order("id", { ascending: true })
      );
      if (allSibErr) throw new Error(`Failed searching variable retainer siblings: ${allSibErr.message}`);
      siblingJobs = (allConf || []).filter((j) => {
        if (normText_(j.customer_name) !== targetClientLower) return false;
        const m = parseVariableRetainerTag(j.uneven_split || j.raw_scalars?.["30"]);
        return m && normText_(m.seriesName) === targetSeriesLower;
      });
    }

    const sibIds = siblingJobs.map((s) => s.id).filter(Boolean);
    const [sibInvsRes, sibExpsRes] = sibIds.length > 0
      ? await Promise.all([
          supabase.from("pulse_job_invoices").select("*").eq("client_id", sbCtx.clientId).in("job_id", sibIds),
          supabase.from("pulse_job_expenses").select("*").eq("client_id", sbCtx.clientId).in("job_id", sibIds),
        ])
      : [{ data: [] }, { data: [] }];
    const sibInvsByJob = new Map();
    for (const inv of sibInvsRes.data || []) {
      if (!sibInvsByJob.has(inv.job_id)) sibInvsByJob.set(inv.job_id, []);
      sibInvsByJob.get(inv.job_id).push(inv);
    }
    const sibExpsByJob = new Map();
    for (const exp of sibExpsRes.data || []) {
      if (!sibExpsByJob.has(exp.job_id)) sibExpsByJob.set(exp.job_id, []);
      sibExpsByJob.get(exp.job_id).push(exp);
    }

    let writesCount = 0;
    const varRenameTasks = [];
    const varSeriesId = siblingJobs.find((sj) => sj.retainer_series_id)?.retainer_series_id || null;
    if (varSeriesId) {
      const firstSeriesJob = siblingJobs.find((sj) => sj.retainer_series_id === varSeriesId) || job;
      const { error: serUpdErr } = await supabase
        .from("pulse_retainer_series")
        .update({
          series_name: cleanNewSeries,
          series_key: buildVarSeriesKey_(firstSeriesJob.customer_name, cleanNewSeries),
        })
        .eq("id", varSeriesId)
        .eq("client_id", sbCtx.clientId);
      if (serUpdErr) {
        if (serUpdErr.code === "23505" || /duplicate key/i.test(serUpdErr.message || "")) {
          return {
            handled: true,
            statusCode: 409,
            success: false,
            error: "A retainer with that client and series name already exists.",
          };
        }
        throw new Error(`Failed updating variable retainer series name: ${serUpdErr.message}`);
      }
    }

    for (const sj of siblingJobs) {
      const rMeta = parseVariableRetainerTag(sj.uneven_split || sj.raw_scalars?.["30"]) || vrMeta;
      const startRaw = sj.is_job_costing ? (sj.jc_start_date || sj.start_date) : sj.start_date;
      const mStart = retMod.retParseSheetDate(startRaw);
      const newMonthJobName = sanitizeFormulaInput(
        mStart ? formatVarRetainerMonthJobName(cleanNewSeries, mStart) : cleanNewSeries
      );
      const updatedTag = formatVariableRetainerTag({ ...rMeta, seriesName: cleanNewSeries });

      const nextScalars = { ...(sj.raw_scalars || {}), "1": newMonthJobName, "30": updatedTag };
      const nextFormulas = { ...(sj.custom_formulas || {}) };
      delete nextFormulas["0:1"];
      delete nextFormulas["fg:0:1"];
      delete nextFormulas["0:30"];
      delete nextFormulas["fg:0:30"];

      const nextExtra = sj.extra_fields && typeof sj.extra_fields === "object" ? { ...sj.extra_fields } : {};
      const maxChild = Math.max(0, Number(sj.sheet_child_row_count) || 0);
      for (let off = 1; off <= maxChild; off++) {
        nextExtra[`${off}:1`] = newMonthJobName;
        writesCount++;
      }

      const sp = splitEntityFormulasAndNotes({
        entityType: "job",
        record: { ...sj, job_name: newMonthJobName, uneven_split: updatedTag, raw_scalars: nextScalars, custom_formulas: nextFormulas },
        tabName: "Confirmed",
      });

      writesCount += 2;
      const oldSjKey = buildJobNoteKey({
        client: sj.customer_name || oldClient,
        jobName: sj.job_name || "",
        projectCode: sj.project_code || "",
        rowNumber: sj.sheet_row_num,
      });
      const newSjKey = buildJobNoteKey({
        client: sj.customer_name || oldClient,
        jobName: newMonthJobName,
        projectCode: sj.project_code || "",
        rowNumber: sj.sheet_row_num,
      });

      varRenameTasks.push(async () => {
        const { error: uErr } = await supabase
          .from("pulse_jobs")
          .update({
            job_name: newMonthJobName,
            uneven_split: updatedTag,
            raw_scalars: nextScalars,
            custom_formulas: nextFormulas,
            field_formulas: sp.fieldFormulas,
            field_notes: sp.fieldNotes,
            extra_fields: nextExtra,
          })
          .eq("id", sj.id)
          .eq("client_id", sbCtx.clientId);
        if (uErr) throw new Error(`Failed renaming variable retainer month ${sj.id}: ${uErr.message}`);

        if (oldSjKey !== newSjKey) {
          await relinkNotesForJobChange({
            clientName: sbCtx.clientName,
            oldJobKey: oldSjKey,
            newJobKey: newSjKey,
            newJobLabel: buildJobNoteLabel({
              client: sj.customer_name || oldClient,
              jobName: newMonthJobName,
              projectCode: sj.project_code || "",
            }),
            invoices: (sibInvsByJob.get(sj.id) || []).map((i) => ({ amount: i.amount, ref: i.invoice_ref, sendDate: i.send_date })),
            directExpenses: (sibExpsByJob.get(sj.id) || []).map((e) => ({ desc: e.description, amount: e.amount, recDate: e.received_date, appId: e.external_app_id })),
          }).catch(() => { });
        }
      });
    }

    for (let i = 0; i < varRenameTasks.length; i += 8) {
      await Promise.all(varRenameTasks.slice(i, i + 8).map((fn) => fn()));
    }
    await syncManyJobBridgeLayoutsAfterDirectWrite(supabase, sbCtx, {
      tabName: "Confirmed",
      jobIds: siblingJobs.map((sj) => sj.id),
      repackSlots: false,
    });

    await commitDirectRelationalProjectionToEngine_(sbCtx, ["Confirmed"], { deferComparisonRecompute: true });
    return {
      handled: true,
      success: true,
      rowsUpdated: writesCount,
      isVariableRetainer: true,
      clientName: sbCtx.clientName,
      masterSheetId: sbCtx.masterSheetId,
      resolvedClient: job.customer_name || oldClient,
      resolvedOldJobName: vrMeta.seriesName || oldJobName,
    };
  }

  // Fixed Retainer Rename
  const cleanJobName = sanitizeFormulaInput(String(newJobName));
  const nextScalars = { ...(job.raw_scalars || {}), "1": cleanJobName };
  const nextFormulas = { ...(job.custom_formulas || {}) };
  delete nextFormulas["0:1"];
  delete nextFormulas["fg:0:1"];

  const maxChild = Math.max(0, Number(job.sheet_child_row_count) || 0, ctx.periods.length);
  const nextExtra = job.extra_fields && typeof job.extra_fields === "object" ? { ...job.extra_fields } : {};
  for (let off = 1; off <= maxChild; off++) {
    nextExtra[`${off}:1`] = cleanJobName;
  }

  const sp = splitEntityFormulasAndNotes({
    entityType: "job",
    record: { ...job, job_name: cleanJobName, raw_scalars: nextScalars, custom_formulas: nextFormulas },
    tabName: "Confirmed",
  });

  const { data: updatedJob, error: updErr } = await supabase
    .from("pulse_jobs")
    .update({
      job_name: cleanJobName,
      raw_scalars: nextScalars,
      custom_formulas: nextFormulas,
      field_formulas: sp.fieldFormulas,
      field_notes: sp.fieldNotes,
      extra_fields: nextExtra,
    })
    .eq("id", job.id)
    .eq("client_id", sbCtx.clientId)
    .select("*")
    .single();
  if (updErr) throw new Error(`Failed renaming retainer job: ${updErr.message}`);

  const oldFixedKey = buildJobNoteKey({
    client: job.customer_name || oldClient,
    jobName: job.job_name || oldJobName,
    projectCode: job.project_code || "",
    rowNumber: job.sheet_row_num,
  });
  const newFixedKey = buildJobNoteKey({
    client: job.customer_name || oldClient,
    jobName: cleanJobName,
    projectCode: job.project_code || "",
    rowNumber: job.sheet_row_num,
  });
  if (oldFixedKey !== newFixedKey) {
    await relinkNotesForJobChange({
      clientName: sbCtx.clientName,
      oldJobKey: oldFixedKey,
      newJobKey: newFixedKey,
      newJobLabel: buildJobNoteLabel({
        client: job.customer_name || oldClient,
        jobName: cleanJobName,
        projectCode: job.project_code || "",
      }),
      invoices: (ctx.invoices || []).map((i) => ({ amount: i.amount, ref: i.invoice_ref, sendDate: i.send_date })),
      directExpenses: (ctx.expenses || []).map((e) => ({ desc: e.description, amount: e.amount, recDate: e.received_date, appId: e.external_app_id })),
    }).catch(() => { });
  }

  await syncFixedRetainerPeriodsAndSeriesDirect_(supabase, sbCtx, {
    tabName: "Confirmed",
    job: updatedJob,
    invoices: ctx.invoices,
    expenses: ctx.expenses,
  });
  await syncJobBridgeLayoutAfterDirectWrite(supabase, sbCtx, { tabName: "Confirmed", jobId: job.id, repackSlots: false });
  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Confirmed"], { deferComparisonRecompute: true });

  return {
    handled: true,
    success: true,
    rowsUpdated: 1 + maxChild,
    isVariableRetainer: false,
    clientName: sbCtx.clientName,
    masterSheetId: sbCtx.masterSheetId,
    resolvedClient: job.customer_name || oldClient,
    resolvedOldJobName: job.job_name || oldJobName,
  };
}

export async function changeRetainerEndDateDirect({
  clientSheetId,
  masterSheetId = "",
  client = "",
  jobName = "",
  parentRowNum = null,
  newEndDate: rawNewEndDate,
  noEndDate = false,
  clientName = "",
  preloadedTolerances = null,
  previousEndDate = null,
  isAdmin = true,
  jobUuid = null,
  retainerSeriesId = null,
  retainerPeriodId = null,
  dryRun = false,
}) {
  const newEndDate = noEndDate || isNoEndDateSentinel(rawNewEndDate) ? NO_END_DATE_SHEET_VALUE : rawNewEndDate;
  if (!clientSheetId || !newEndDate) return { handled: false };

  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "jobs")) return { handled: false };
  if (masterSheetId && !sbCtx.masterSheetId) sbCtx.masterSheetId = masterSheetId;

  const supabase = getSupabaseAdmin();
  const retMod = await import("./retainers.js");

  const ctx = await loadConfirmedRetainerContextDirect_(supabase, sbCtx, {
    jobUuid,
    retainerSeriesId,
    retainerPeriodId,
    parentRowNum,
    client,
    jobName,
  });
  if (!ctx?.job?.id) return { handled: false };

  const { job, headerRow, isJobCosting } = ctx;
  const proj = projectSingleConfirmedRetainerGrid_(ctx, 2);
  const parentRow = proj.parentRow;
  const childRows = proj.childRows;
  const validRealParent = parseValidRowNum_(job.sheet_row_num);
  const rowDelta = validRealParent !== null ? validRealParent - 2 : 0;

  const startDate = safeDateCell_(retMod, parentRow, 37, 5, isJobCosting);
  const hasPrevEnd = previousEndDate !== undefined && previousEndDate !== null && String(previousEndDate).trim() !== "";
  const oldEndDate = hasPrevEnd
    ? retMod.retParseSheetDate(previousEndDate)
    : safeDateCell_(retMod, parentRow, 38, 6, isJobCosting);
  const newEnd = retMod.retParseSheetDate(newEndDate);
  if (!newEnd) {
    return { handled: true, success: false, error: "Invalid new end date" };
  }
  if (startDate && !isNoEndDateSentinel(newEndDate) && newEnd < startDate) {
    return { handled: true, success: false, error: "End date cannot be earlier than start date." };
  }

  const formattedNewEndDate = isNoEndDateSentinel(newEndDate) ? NO_END_DATE_SHEET_VALUE : retMod.retFmtDate(newEnd);
  const revenue = safeMoneyCell_(retMod, parentRow, 32, 8, isJobCosting);
  const vat = String(parentRow[34] || "").trim();
  const effClient = String(parentRow[0] || client || "").trim();
  const effJobName = String(parentRow[1] || jobName || "").trim();

  const tolerance =
    preloadedTolerances ||
    (await getToleranceValues(null, sbCtx.masterSheetId || clientSheetId, {
      clientName: sbCtx.clientName,
      clientId: sbCtx.clientId,
    }).catch(() => ({
      retainerDurationMode: "Raw date rounding",
      retainerInvoiceDay: 28,
      defaultDaysToPay: 30,
    })));

  const childDates = childRows.map((cr) => retMod.retParseSheetDate(cr.row[43])).filter(Boolean);
  const childAmounts = childRows
    .map((cr) => Math.max(0, retMod.retParseMoney(cr.row[41]) - retMod.retParseMoney(cr.row[46])))
    .filter((a) => a > 0);
  const intervalMonthsForOffset = retMod.retDetectIntervalMonths(childDates, parentRow[35], {
    monthlyFee: revenue,
    childAmounts,
  });
  const invoiceTimingOffset = retMod.retDetectInvoiceTimingOffset_(childDates, startDate, intervalMonthsForOffset);
  const timingMonthAdjust = invoiceTimingOffset === "before" ? 1 : invoiceTimingOffset === "after" ? -1 : 0;

  const isNewFiniteEnd = !isNoEndDateSentinel(newEndDate) && newEnd.getFullYear() < 2035;
  const durationMonths =
    isNewFiniteEnd && startDate ? computeInclusiveRetainerMonths(startDate, newEnd, tolerance?.retainerDurationMode) : 1;
  const effectiveEndVal = isNewFiniteEnd
    ? startDate
      ? startDate.getFullYear() * 12 + startDate.getMonth() + durationMonths - 1
      : newEnd.getFullYear() * 12 + newEnd.getMonth()
    : 2050 * 12 + 11;
  const hasChildBeyondNewEnd =
    isNewFiniteEnd &&
    childDates.some((d) => d.getFullYear() * 12 + d.getMonth() + timingMonthAdjust > effectiveEndVal);
  const isGrowing = !hasChildBeyondNewEnd && (!oldEndDate || newEnd > oldEndDate);

  const endDateColIdx = 38;

  if (!isGrowing) {
    const newEndVal = effectiveEndVal;
    let anchorIdx = -1;
    let anchorPeriodMonthVal = null;
    for (let k = 0; k < childRows.length; k++) {
      const d = retMod.retParseSheetDate(childRows[k].row[43]);
      const ref = String(childRows[k].row[42] ?? "").trim();
      if (d && ref && !isPlaceholderInvoice(ref)) {
        anchorIdx = k;
        anchorPeriodMonthVal = d.getFullYear() * 12 + d.getMonth() + timingMonthAdjust;
        break;
      }
    }
    if (anchorIdx === -1 && !startDate) {
      for (let k = 0; k < childRows.length; k++) {
        const d = retMod.retParseSheetDate(childRows[k].row[43]);
        if (d) {
          anchorIdx = k;
          anchorPeriodMonthVal = d.getFullYear() * 12 + d.getMonth() + timingMonthAdjust;
          break;
        }
      }
    }

    const toTrim = [];
    for (let c = childRows.length - 1; c >= 0; c--) {
      const cr = childRows[c];
      const invDate = retMod.retParseSheetDate(cr.row[43]);
      let rowMonthVal = invDate ? invDate.getFullYear() * 12 + invDate.getMonth() + timingMonthAdjust : null;
      if (rowMonthVal === null && !retMod.retRowHasRealData(cr.row)) {
        if (anchorIdx !== -1 && anchorPeriodMonthVal !== null) {
          rowMonthVal = anchorPeriodMonthVal + (c - anchorIdx) * intervalMonthsForOffset;
        } else if (startDate) {
          rowMonthVal = startDate.getFullYear() * 12 + startDate.getMonth() + c * intervalMonthsForOffset;
        }
      }
      if (rowMonthVal !== null && rowMonthVal > newEndVal) {
        toTrim.push(cr);
      } else {
        break;
      }
    }

    const blockedRow = toTrim.find((cr) => retMod.retRowHasRealData(cr.row));
    if (blockedRow) {
      const realBlockedRowNum = blockedRow.rowNum + rowDelta;
      return {
        handled: true,
        success: false,
        blocked: true,
        blockedReason: "real_data_after_end",
        ...(isAdmin ? { blockedRowNum: realBlockedRowNum } : {}),
        error: isAdmin
          ? `Cannot shorten this retainer - row ${realBlockedRowNum} already has a real invoice or expense recorded.`
          : "Cannot shorten this retainer because a billing period after that end date already has an invoice or expense recorded.",
      };
    }
    if (dryRun) return { handled: true, success: true, validated: true };

    const reconcRes = await reconcileAndPersistJobSlotsDirect_({
      sbCtx,
      supabase,
      tabName: "Confirmed",
      job,
      normalizeKind: null,
      repackSlots: false,
      skipBridgeSync: true,
      skipCommit: true,
      mutateProjectedGridFn: async ({ valuesGrid, formulasGrid, writeCell }) => {
        writeCell(1, endDateColIdx, formattedNewEndDate);
        for (const cr of toTrim) {
          const r0 = cr.rowNum - 1;
          for (let c = 0; c < Math.max(valuesGrid[r0]?.length || 0, 108); c++) {
            writeCell(r0, c, "");
          }
        }
        return {};
      },
    });
    if (!reconcRes?.handled) return { handled: false };

    const existingDcOverrides = normalizePeriodDirectCostOverridesMap(reconcRes.job?.extra_fields?._periodDirectCostOverrides);
    const existingRevOverrides = normalizePeriodRevenueOverridesMap(reconcRes.job?.extra_fields?._periodRevenueOverrides);
    let endTrimmedJob = reconcRes.job;
    if (Object.keys(existingDcOverrides).length > 0 || Object.keys(existingRevOverrides).length > 0) {
      const keptCount = Math.max(0, childRows.length - toTrim.length);
      const nextExtra = { ...(reconcRes.job.extra_fields || {}) };
      if (Object.keys(existingDcOverrides).length > 0) {
        const nextDcOverrides = {};
        for (const [k, entry] of Object.entries(existingDcOverrides)) {
          const pIdx = parseInt(k, 10);
          if (Number.isInteger(pIdx) && pIdx >= 0 && pIdx < keptCount) nextDcOverrides[k] = entry;
        }
        if (Object.keys(nextDcOverrides).length > 0) nextExtra._periodDirectCostOverrides = nextDcOverrides;
        else delete nextExtra._periodDirectCostOverrides;
      }
      if (Object.keys(existingRevOverrides).length > 0) {
        const nextRevOverrides = {};
        for (const [k, entry] of Object.entries(existingRevOverrides)) {
          const pIdx = parseInt(k, 10);
          if (Number.isInteger(pIdx) && pIdx >= 0 && pIdx < keptCount) nextRevOverrides[k] = entry;
        }
        if (Object.keys(nextRevOverrides).length > 0) nextExtra._periodRevenueOverrides = nextRevOverrides;
        else delete nextExtra._periodRevenueOverrides;
      }
      await supabase
        .from("pulse_jobs")
        .update({ extra_fields: nextExtra })
        .eq("id", job.id)
        .eq("client_id", sbCtx.clientId);
      endTrimmedJob = { ...reconcRes.job, extra_fields: nextExtra };
    }

    await syncFixedRetainerPeriodsAndSeriesDirect_(supabase, sbCtx, {
      tabName: "Confirmed",
      job: endTrimmedJob,
      invoices: reconcRes.persistedInvs,
      expenses: reconcRes.persistedExps,
      billingIntervalMonths: intervalMonthsForOffset,
    });
    await syncJobBridgeLayoutAfterDirectWrite(supabase, sbCtx, { tabName: "Confirmed", jobId: job.id, repackSlots: false });
    await commitDirectRelationalProjectionToEngine_(sbCtx, ["Confirmed"], { deferComparisonRecompute: true });

    const trimmedRowNums = toTrim.map((c) => c.rowNum + rowDelta).sort((a, b) => a - b);
    return {
      handled: true,
      success: true,
      trimmed: toTrim.length,
      grown: 0,
      trimmedRowNums,
      addedChildRows: [],
      clientName: sbCtx.clientName,
      masterSheetId: sbCtx.masterSheetId,
      resolvedClient: effClient,
      resolvedJobName: effJobName,
      formattedNewEndDate,
      parentRowNum: parseValidRowNum_(reconcRes.job.sheet_row_num),
    };
  }

  // Growing
  if (dryRun) return { handled: true, success: true, validated: true };
  const now = new Date();
  const currentMonthVal = now.getFullYear() * 12 + now.getMonth();
  const pastCount = childDates.filter((d) => d.getFullYear() * 12 + d.getMonth() + timingMonthAdjust <= currentMonthVal).length;
  const maxFuturePeriods = Math.ceil(18 / intervalMonthsForOffset);
  const targetCount = pastCount + maxFuturePeriods;

  const lastChildDate = childDates.length > 0 ? childDates[childDates.length - 1] : null;
  const lastChildVal = lastChildDate
    ? lastChildDate.getFullYear() * 12 + lastChildDate.getMonth() + timingMonthAdjust
    : null;
  const alreadyCoversEnd = lastChildVal !== null && lastChildVal >= effectiveEndVal;

  let rowsNeeded = Math.max(0, targetCount - childRows.length);
  if (isNewFiniteEnd && startDate) {
    const maxTotalRows = Math.max(1, Math.ceil(durationMonths / intervalMonthsForOffset));
    const maxByRowCount = Math.max(0, maxTotalRows - childRows.length);
    const coveredMonths = childRows.reduce((acc, cr) => {
      const net = Math.max(0, retMod.retParseMoney(cr.row[41]) - retMod.retParseMoney(cr.row[46]));
      return acc + (net > 0 && revenue > 0 ? Math.max(1, Math.round(net / revenue)) : intervalMonthsForOffset);
    }, 0);
    const maxByCovered = Math.ceil(Math.max(0, durationMonths - coveredMonths) / intervalMonthsForOffset);
    rowsNeeded = Math.min(rowsNeeded, maxByRowCount, maxByCovered);
  }

  const targetSendDay = parseInt(tolerance?.retainerInvoiceDay, 10) > 0 ? parseInt(tolerance.retainerInvoiceDay, 10) : 28;
  const sendDay = childDates.length > 0 ? childDates[childDates.length - 1].getDate() : targetSendDay;
  let lastDate;
  if (childDates.length > 0) {
    lastDate = childDates[childDates.length - 1];
  } else {
    const baseStart = startDate || newEnd;
    const prevMonth = new Date(baseStart.getFullYear(), baseStart.getMonth() - intervalMonthsForOffset, 1);
    const maxDayPrev = new Date(prevMonth.getFullYear(), prevMonth.getMonth() + 1, 0).getDate();
    lastDate = new Date(prevMonth.getFullYear(), prevMonth.getMonth(), Math.min(sendDay, maxDayPrev));
  }

  const newRowDates = [];
  if (!((childRows.length >= targetCount && alreadyCoversEnd) || rowsNeeded <= 0)) {
    for (let k = 0; k < rowsNeeded; k++) {
      const monthOffset = (k + 1) * intervalMonthsForOffset;
      const targetMonthFirst = new Date(lastDate.getFullYear(), lastDate.getMonth() + monthOffset, 1);
      const testVal = targetMonthFirst.getFullYear() * 12 + targetMonthFirst.getMonth();
      if (testVal + timingMonthAdjust > effectiveEndVal) break;
      const maxDaysInMonth = new Date(targetMonthFirst.getFullYear(), targetMonthFirst.getMonth() + 1, 0).getDate();
      newRowDates.push(new Date(targetMonthFirst.getFullYear(), targetMonthFirst.getMonth(), Math.min(sendDay, maxDaysInMonth)));
    }
  }

  const perInvoiceAmount = Math.round(revenue * intervalMonthsForOffset * 100) / 100;
  const defaultDaysToPay = parseNonNegDays_(tolerance?.defaultDaysToPay, 30);

  const reconcRes = await reconcileAndPersistJobSlotsDirect_({
    sbCtx,
    supabase,
    tabName: "Confirmed",
    job,
    normalizeKind: null,
    extraChildRows: newRowDates.length,
    repackSlots: false,
    skipBridgeSync: true,
    skipCommit: true,
    mutateProjectedGridFn: async ({ group, valuesGrid, formulasGrid, writeCell }) => {
      writeCell(1, endDateColIdx, formattedNewEndDate);
      if (isJobCosting) {
        const amF = String(formulasGrid[1]?.[38] ?? "").trim();
        if (amF.startsWith("=")) valuesGrid[1][38] = formattedNewEndDate;
        else writeCell(1, 38, formattedNewEndDate);
      }

      const baseNewVRow = 3 + childRows.length;
      const newChildInfos = [];
      for (let k = 0; k < newRowDates.length; k++) {
        const vRowNum = baseNewVRow + k;
        const r0 = vRowNum - 1;
        const sentStr = retMod.retFmtDate(newRowDates[k]);
        writeCell(r0, 0, sanitizeFormulaInput(effClient));
        writeCell(r0, 1, sanitizeFormulaInput(effJobName));
        writeCell(r0, 34, sanitizeFormulaInput(vat));
        writeCell(r0, 41, perInvoiceAmount);
        writeCell(r0, 43, sentStr);
        writeCell(r0, 44, defaultDaysToPay);
        newChildInfos.push({ vRowNum, sentStr });
      }
      return { newChildInfos, groupAllRows: group.allRowNums.length };
    },
  });
  if (!reconcRes?.handled) return { handled: false };

  await syncFixedRetainerPeriodsAndSeriesDirect_(supabase, sbCtx, {
    tabName: "Confirmed",
    job: reconcRes.job,
    invoices: reconcRes.persistedInvs,
    expenses: reconcRes.persistedExps,
    billingIntervalMonths: intervalMonthsForOffset,
    invoiceSendDay: sendDay,
  });
  await syncJobBridgeLayoutAfterDirectWrite(supabase, sbCtx, { tabName: "Confirmed", jobId: job.id, repackSlots: false });

  // Re-fetch sheet_row_num in case collision triggered repackClientBridgeLayoutMap
  const { data: postRepackJob, error: postRepackErr } = await supabase
    .from("pulse_jobs")
    .select("sheet_row_num")
    .eq("id", job.id)
    .eq("client_id", sbCtx.clientId)
    .maybeSingle();
  if (postRepackErr) throw new Error(`Failed loading post-repack retainer job ${job.id}: ${postRepackErr.message}`);
  const postParentRow = parseValidRowNum_(postRepackJob?.sheet_row_num ?? reconcRes.job.sheet_row_num);
  const postDelta = postParentRow !== null ? postParentRow - 2 : 0;

  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Confirmed"], { deferComparisonRecompute: true });

  const addedChildRows = (reconcRes.mutRes?.newChildInfos || []).map((ci) =>
    retMod.buildRetainerUiChildRow_({
      rowNum: ci.vRowNum + postDelta,
      client: effClient,
      jobName: effJobName,
      vat,
      isJobCosting,
      amount: perInvoiceAmount,
      sentDate: ci.sentStr,
      daysToPay: defaultDaysToPay,
    })
  );

  return {
    handled: true,
    success: true,
    trimmed: 0,
    grown: newRowDates.length,
    trimmedRowNums: [],
    addedChildRows,
    clientName: sbCtx.clientName,
    masterSheetId: sbCtx.masterSheetId,
    resolvedClient: effClient,
    resolvedJobName: effJobName,
    formattedNewEndDate,
    parentRowNum: postParentRow,
  };
}

export async function changeRetainerStartDateDirect({
  clientSheetId,
  masterSheetId = "",
  client = "",
  jobName = "",
  parentRowNum = null,
  newStartDate,
  newEndDate = undefined,
  noEndDate = undefined,
  newMonthlyAmount = undefined,
  invoiceSendDay = undefined,
  clientName = "",
  preloadedTolerances = null,
  isAdmin = true,
  jobUuid = null,
  retainerSeriesId = null,
  retainerPeriodId = null,
  dryRun = false,
}) {
  if (!clientSheetId || !newStartDate) return { handled: false };

  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "jobs")) return { handled: false };
  if (masterSheetId && !sbCtx.masterSheetId) sbCtx.masterSheetId = masterSheetId;

  const supabase = getSupabaseAdmin();
  const retMod = await import("./retainers.js");

  const ctx = await loadConfirmedRetainerContextDirect_(supabase, sbCtx, {
    jobUuid,
    retainerSeriesId,
    retainerPeriodId,
    parentRowNum,
    client,
    jobName,
  });
  if (!ctx?.job?.id) return { handled: false };

  const { job, isJobCosting } = ctx;
  const proj = projectSingleConfirmedRetainerGrid_(ctx, 2);
  const parentRow = proj.parentRow;
  const childRows = proj.childRows;
  const validRealParent = parseValidRowNum_(job.sheet_row_num);
  const rowDelta = validRealParent !== null ? validRealParent - 2 : 0;

  const newStart = retMod.retParseSheetDate(newStartDate);
  if (!newStart) return { handled: true, success: false, error: "Invalid new start date" };
  const formattedNewStart = retMod.retFmtDate(newStart);

  const oldStartDate = safeDateCell_(retMod, parentRow, 37, 5, isJobCosting);
  const currentEndDateStr = isJobCosting
    ? (nonFormulaStr_(parentRow[6]) || nonFormulaStr_(parentRow[38]))
    : nonFormulaStr_(parentRow[38]);
  const currentEndDate = currentEndDateStr ? retMod.retParseSheetDate(currentEndDateStr) : null;

  const effectiveNoEndDate =
    noEndDate === true || isNoEndDateSentinel(newEndDate)
      ? true
      : newEndDate !== undefined
        ? false
        : !currentEndDate || isNoEndDateSentinel(currentEndDateStr) || currentEndDate.getFullYear() >= 2035;

  const parsedNewEnd = !effectiveNoEndDate && newEndDate !== undefined ? retMod.retParseSheetDate(newEndDate) : null;
  const finalEnd = effectiveNoEndDate ? new Date(2050, 11, 31) : parsedNewEnd || currentEndDate;
  if (!effectiveNoEndDate && finalEnd && newStart > finalEnd) {
    return { handled: true, success: false, error: "Start date cannot be after end date." };
  }
  const formattedFinalEnd = effectiveNoEndDate
    ? NO_END_DATE_SHEET_VALUE
    : finalEnd
      ? retMod.retFmtDate(finalEnd)
      : "";

  const effClient = String(parentRow[0] || client || "").trim();
  const effJobName = String(parentRow[1] || jobName || "").trim();
  const hasExplicitAmount = newMonthlyAmount !== undefined && newMonthlyAmount !== null && newMonthlyAmount !== "";
  const revenue = hasExplicitAmount
    ? parseFloat(newMonthlyAmount) || 0
    : safeMoneyCell_(retMod, parentRow, 32, 8, isJobCosting);
  const vat = String(parentRow[34] || "").trim();

  const tolerance =
    preloadedTolerances ||
    (await getToleranceValues(null, sbCtx.masterSheetId || clientSheetId, {
      clientName: sbCtx.clientName,
      clientId: sbCtx.clientId,
    }).catch(() => ({
      retainerDurationMode: "Raw date rounding",
      retainerInvoiceDay: 28,
      defaultDaysToPay: 30,
    })));
  const defaultDaysToPay = parseNonNegDays_(tolerance?.defaultDaysToPay, 30);
  const b51TargetDay = parseInt(tolerance?.retainerInvoiceDay, 10) > 0 ? parseInt(tolerance.retainerInvoiceDay, 10) : 28;

  const childDates = childRows.map((cr) => retMod.retParseSheetDate(cr.row[43])).filter(Boolean);
  const allChildAmounts = childRows
    .map((cr) => Math.max(0, retMod.retParseMoney(cr.row[41]) - retMod.retParseMoney(cr.row[46])))
    .filter((a) => a > 0);
  const realChildRows = childRows.filter((cr) => retMod.retRowHasRealData(cr.row));
  const realChildDates = realChildRows
    .map((cr) => retMod.RET_INV_SLOTS.map((s) => retMod.retParseSheetDate(cr.row[s.sent])).find(Boolean))
    .filter(Boolean);
  const realChildAmounts = realChildRows
    .map((cr) => Math.max(0, retMod.retParseMoney(cr.row[41]) - retMod.retParseMoney(cr.row[46])))
    .filter((a) => a > 0);
  const intervalMonths =
    retMod.retDetectIntervalMonths(realChildDates.length > 0 ? realChildDates : childDates, parentRow[35], {
      monthlyFee: revenue,
      childAmounts: realChildAmounts.length > 0 ? realChildAmounts : allChildAmounts,
    }) || 1;

  const explicitSendDay = invoiceSendDay ? parseInt(invoiceSendDay, 10) : NaN;
  const firstChildMatchedStartDay = Boolean(oldStartDate && childDates.length > 0 && childDates[0].getDate() === oldStartDate.getDate());
  const defaultSendDay =
    !Number.isNaN(explicitSendDay) && explicitSendDay >= 1 && explicitSendDay <= 31
      ? explicitSendDay
      : realChildDates.length > 0
        ? realChildDates[realChildDates.length - 1].getDate()
        : !firstChildMatchedStartDay && childDates.length > 0
          ? childDates[childDates.length - 1].getDate()
          : b51TargetDay;

  const perInvoiceAmount = Math.round(revenue * intervalMonths * 100) / 100;
  const timingSampleDates = childDates.length > 0 ? childDates : realChildDates;
  const invoiceTimingOffset = retMod.retDetectInvoiceTimingOffset_(
    timingSampleDates,
    oldStartDate || newStart,
    intervalMonths
  );
  const invToPeriodAdjust = invoiceTimingOffset === "before" ? 1 : invoiceTimingOffset === "after" ? -1 : 0;
  const periodToInvAdjust = -invToPeriodAdjust;

  const startYm = newStart.getFullYear() * 12 + newStart.getMonth();
  const hasFiniteEnd = !effectiveNoEndDate && finalEnd && finalEnd.getFullYear() < 2035;
  const durationMonths = hasFiniteEnd ? computeInclusiveRetainerMonths(newStart, finalEnd, tolerance?.retainerDurationMode) : null;
  const endMonthVal = hasFiniteEnd ? startYm + durationMonths - 1 : 2050 * 12 + 11;

  const now = new Date();
  const currentMonthVal = now.getFullYear() * 12 + now.getMonth();
  const firstTargetYm = startYm;

  const periodMonths = [];
  for (let ym = firstTargetYm; ym <= endMonthVal; ym += intervalMonths) {
    periodMonths.push(ym);
    if (periodMonths.length > 240) break;
  }
  const pastCount = periodMonths.filter((ym) => ym <= currentMonthVal).length;
  const targetPeriodCount = Math.min(periodMonths.length, pastCount + Math.ceil(18 / intervalMonths));
  const cappedPeriodMonths = periodMonths.slice(0, targetPeriodCount);

  const makeInvDateForPeriodYm = (ym) => {
    const invTotal = ym + periodToInvAdjust;
    const targetYear = Math.floor(invTotal / 12);
    const targetMonth = ((invTotal % 12) + 12) % 12;
    const maxDays = new Date(targetYear, targetMonth + 1, 0).getDate();
    return new Date(targetYear, targetMonth, Math.min(defaultSendDay, maxDays));
  };

  const newRowDates = cappedPeriodMonths.map(makeInvDateForPeriodYm);
  const startDateColIdx = 37;
  const endDateColIdx = 38;
  const revColIdx = 32;
  const shouldWriteEndCol = newEndDate !== undefined || noEndDate !== undefined || !currentEndDate;

  if (realChildRows.length > 0) {
    const expSentIndices = [78, 85, 92];
    const annotatedChildren = childRows.map((cr) => {
      const hasReal = retMod.retRowHasRealData(cr.row);
      const invSent = retMod.RET_INV_SLOTS.map((s) => retMod.retParseSheetDate(cr.row[s.sent])).find(Boolean);
      const expSent = expSentIndices.map((idx) => retMod.retParseSheetDate(cr.row[idx])).find(Boolean);
      const rowDate = invSent || expSent || null;
      const rawYm = rowDate ? rowDate.getFullYear() * 12 + rowDate.getMonth() + invToPeriodAdjust : null;
      return { ...cr, _hasReal: hasReal, _rawYm: rawYm, _effYm: null };
    });

    const hasDirectFirstYm = annotatedChildren.some((cr) => cr._hasReal && cr._rawYm === firstTargetYm);
    for (const cr of annotatedChildren) {
      if (!cr._hasReal) continue;
      const effYm = cr._rawYm === firstTargetYm - 1 && !hasDirectFirstYm ? firstTargetYm : cr._rawYm;
      if (effYm !== null && effYm < firstTargetYm) {
        return {
          handled: true,
          success: false,
          blocked: true,
          blockedReason: "real_data_before_start",
          ...(isAdmin ? { blockedRowNum: cr.rowNum + rowDelta } : {}),
          error: isAdmin
            ? `Cannot change start date - row ${cr.rowNum + rowDelta} already has a real invoice or expense recorded before ${formattedNewStart}.`
            : `Cannot move start date to ${formattedNewStart} because an earlier billing period already has an invoice or expense recorded.`,
        };
      }
      if (hasFiniteEnd && effYm !== null && effYm > endMonthVal) {
        return {
          handled: true,
          success: false,
          blocked: true,
          blockedReason: "real_data_after_end",
          ...(isAdmin ? { blockedRowNum: cr.rowNum + rowDelta } : {}),
          error: isAdmin
            ? `Cannot shorten this retainer - row ${cr.rowNum + rowDelta} already has a real invoice or expense recorded.`
            : "Cannot shorten this retainer because a billing period after that end date already has an invoice or expense recorded.",
        };
      }
      cr._effYm = effYm;
    }
    if (dryRun) return { handled: true, success: true, validated: true };

    const coveredSet = new Set(annotatedChildren.filter((cr) => cr._hasReal && cr._effYm !== null).map((cr) => cr._effYm));
    for (const cr of annotatedChildren) {
      if (cr._hasReal && cr._effYm === null) {
        const fallbackYm = cappedPeriodMonths.find((ym) => !coveredSet.has(ym));
        if (fallbackYm !== undefined) {
          cr._effYm = fallbackYm;
          coveredSet.add(fallbackYm);
        }
      }
    }

    const firstRealIdx = annotatedChildren.findIndex((cr) => cr._hasReal);
    const lastRealIdx = annotatedChildren.map((cr) => cr._hasReal).lastIndexOf(true);
    const realYms = [...coveredSet].sort((a, b) => a - b);
    const minRealYm = realYms.length > 0 ? realYms[0] : firstTargetYm;
    const maxRealYm = realYms.length > 0 ? realYms[realYms.length - 1] : firstTargetYm;

    const uncoveredPeriods = cappedPeriodMonths.filter((ym) => !coveredSet.has(ym));
    const leadingPeriods = uncoveredPeriods.filter((ym) => ym < minRealYm);
    const middlePeriodsRaw = uncoveredPeriods.filter((ym) => ym >= minRealYm && ym <= maxRealYm);
    const trailingPeriodsRaw = uncoveredPeriods.filter((ym) => ym > maxRealYm);

    const leadingPlaceholders = annotatedChildren.slice(0, firstRealIdx);
    const middlePlaceholders = annotatedChildren.slice(firstRealIdx, lastRealIdx + 1).filter((cr) => !cr._hasReal);
    const trailingPlaceholders = annotatedChildren.slice(lastRealIdx + 1);

    const middlePeriods = middlePeriodsRaw.slice(0, middlePlaceholders.length);
    const trailingPeriods = [...middlePeriodsRaw.slice(middlePeriods.length), ...trailingPeriodsRaw];

    const L_want = leadingPeriods.length;
    const L_have = leadingPlaceholders.length;
    const T_want = trailingPeriods.length;
    const T_have = trailingPlaceholders.length;
    const rowShiftAfterLeading = L_want - L_have;
    const shiftedExistingRows = L_want !== L_have;

    const trimmedRowNums = [];
    let grownCount = 0;
    let trimmedCount = 0;

    if (L_want < L_have) {
      trimmedCount += L_have - L_want;
      for (const lp of leadingPlaceholders.slice(0, L_have - L_want)) trimmedRowNums.push(lp.rowNum + rowDelta);
    } else if (L_want > L_have) {
      grownCount += L_want - L_have;
    }
    if (T_want < T_have) {
      trimmedCount += T_have - T_want;
      for (const tp of trailingPlaceholders.slice(T_want)) trimmedRowNums.push(tp.rowNum + rowDelta);
    } else if (T_want > T_have) {
      grownCount += T_want - T_have;
    }

    const reconcRes = await reconcileAndPersistJobSlotsDirect_({
      sbCtx,
      supabase,
      tabName: "Confirmed",
      job,
      normalizeKind: null,
      repackSlots: false,
      skipBridgeSync: true,
      skipCommit: true,
      mutateProjectedGridFn: async ({ valuesGrid, formulasGrid, notesGrid, headerRow, writeCell }) => {
        const snapshotNotesForR0_ = (r0) => {
          const out = {};
          const prefix = `${r0}:`;
          for (const [k, v] of Object.entries(notesGrid || {})) {
            if (k.startsWith(prefix)) out[k.slice(prefix.length)] = v;
          }
          return out;
        };

        // Snapshot kept leading placeholders (slice from tail, trimming oldest leading rows)
        const L_keep = Math.min(L_have, L_want);
        const keptLeadingOld = leadingPlaceholders.slice(Math.max(0, L_have - L_keep)).map((lp) => {
          const oldR0 = lp.rowNum - 1;
          return {
            oldR0,
            oldVRow: [...(valuesGrid[oldR0] || [])],
            oldFRow: [...(formulasGrid[oldR0] || [])],
            oldNotes: snapshotNotesForR0_(oldR0),
          };
        });

        // Snapshot the middle block (firstRealIdx .. lastRealIdx) verbatim with values, formulas, and notes!
        const preservedMiddle = [];
        for (let idx = firstRealIdx; idx <= lastRealIdx; idx++) {
          const oldR0 = annotatedChildren[idx].rowNum - 1;
          const oldVRow = [...(valuesGrid[oldR0] || [])];
          const oldFRow = [...(formulasGrid[oldR0] || [])];
          preservedMiddle.push({
            isReal: annotatedChildren[idx]._hasReal,
            oldR0,
            oldVRow,
            oldFRow,
            oldNotes: snapshotNotesForR0_(oldR0),
          });
        }

        // Snapshot kept trailing placeholders before rewriting rows
        const T_keep = Math.min(T_have, T_want);
        const keptTrailingOld = trailingPlaceholders.slice(0, T_keep).map((tp) => {
          const oldR0 = tp.rowNum - 1;
          return {
            oldR0,
            oldVRow: [...(valuesGrid[oldR0] || [])],
            oldFRow: [...(formulasGrid[oldR0] || [])],
            oldNotes: snapshotNotesForR0_(oldR0),
          };
        });

        const makeFreshPlaceholderRow = (ym) => {
          const v = new Array(Math.max(headerRow.length, 108)).fill("");
          const f = new Array(Math.max(headerRow.length, 108)).fill("");
          const sentStr = retMod.retFmtDate(makeInvDateForPeriodYm(ym));
          v[0] = f[0] = sanitizeFormulaInput(effClient);
          v[1] = f[1] = sanitizeFormulaInput(effJobName);
          v[34] = f[34] = sanitizeFormulaInput(vat);
          v[41] = f[41] = perInvoiceAmount;
          v[43] = f[43] = sentStr;
          v[44] = f[44] = defaultDaysToPay;
          return { v, f, sentStr };
        };

        const finalChildEntries = [];
        const updatedChildSlots = [];
        const newChildVInfos = [];
        const rowOffsetRelocations = [];

        // 1. Leading section (L_want): kept leading rows first, then newly grown leading rows (matching legacy 2356-2364)
        for (let k = 0; k < L_want; k++) {
          const sentStr = retMod.retFmtDate(makeInvDateForPeriodYm(leadingPeriods[k]));
          const vRowNum = 2 + 1 + finalChildEntries.length;
          if (k < keptLeadingOld.length) {
            const kl = keptLeadingOld[k];
            const v = [...kl.oldVRow];
            const f = [...kl.oldFRow];
            const fromOffset = kl.oldR0 - 1;
            const toOffset = vRowNum - 2;
            if (fromOffset !== toOffset) {
              rowOffsetRelocations.push({ fromOffset, toOffset });
              const oldR1 = (validRealParent ?? 2) + fromOffset;
              const newR1 = (validRealParent ?? 2) + toOffset;
              for (let fc = 0; fc < f.length; fc++) {
                if (typeof f[fc] === "string" && f[fc].trim().startsWith("=")) {
                  f[fc] = rewriteSheetFormulaForRowAndSlotShift(f[fc], { oldRow1: oldR1, newRow1: newR1 });
                }
              }
            }
            v[43] = f[43] = sentStr;
            const slotUpd = { rowNum: vRowNum, slotNum: 1, sentDate: sentStr };
            if (!String(f[41] ?? "").trim().startsWith("=") && (hasExplicitAmount || !String(v[41] ?? "").trim())) {
              const effAmt = Math.round((perInvoiceAmount + retMod.retParseMoney(v[46])) * 100) / 100;
              v[41] = f[41] = effAmt;
              slotUpd.amount = String(effAmt);
            }
            finalChildEntries.push({ v, f, notes: kl.oldNotes, vRowNum });
            updatedChildSlots.push(slotUpd);
          } else {
            const fresh = makeFreshPlaceholderRow(leadingPeriods[k]);
            finalChildEntries.push({ v: fresh.v, f: fresh.f, notes: {}, vRowNum });
            newChildVInfos.push({ vRowNum, sentStr: fresh.sentStr });
          }
        }

        // 2. Middle section (real rows untouched + middle placeholders date-updated)
        let mIdx = 0;
        for (const item of preservedMiddle) {
          const v = [...item.oldVRow];
          const f = [...item.oldFRow];
          const vRowNum = 2 + 1 + finalChildEntries.length;
          const fromOffset = item.oldR0 - 1;
          const toOffset = vRowNum - 2;
          if (fromOffset !== toOffset) {
            rowOffsetRelocations.push({ fromOffset, toOffset });
            const oldR1 = (validRealParent ?? 2) + fromOffset;
            const newR1 = (validRealParent ?? 2) + toOffset;
            for (let fc = 0; fc < f.length; fc++) {
              if (typeof f[fc] === "string" && f[fc].trim().startsWith("=")) {
                f[fc] = rewriteSheetFormulaForRowAndSlotShift(f[fc], { oldRow1: oldR1, newRow1: newR1 });
              }
            }
          }
          if (!item.isReal && mIdx < middlePeriods.length) {
            const sentStr = retMod.retFmtDate(makeInvDateForPeriodYm(middlePeriods[mIdx++]));
            v[43] = f[43] = sentStr;
            const slotUpd = { rowNum: vRowNum, slotNum: 1, sentDate: sentStr };
            if (!String(f[41] ?? "").trim().startsWith("=") && (hasExplicitAmount || !String(v[41] ?? "").trim())) {
              const effAmt = Math.round((perInvoiceAmount + retMod.retParseMoney(v[46])) * 100) / 100;
              v[41] = f[41] = effAmt;
              slotUpd.amount = String(effAmt);
            }
            updatedChildSlots.push(slotUpd);
          }
          finalChildEntries.push({ v, f, notes: item.oldNotes, vRowNum });
        }

        // 3. Trailing section (T_want)
        for (let k = 0; k < T_want; k++) {
          const sentStr = retMod.retFmtDate(makeInvDateForPeriodYm(trailingPeriods[k]));
          const vRowNum = 2 + 1 + finalChildEntries.length;
          if (k < T_keep) {
            const kt = keptTrailingOld[k];
            const v = [...kt.oldVRow];
            const f = [...kt.oldFRow];
            const fromOffset = kt.oldR0 - 1;
            const toOffset = vRowNum - 2;
            if (fromOffset !== toOffset) {
              rowOffsetRelocations.push({ fromOffset, toOffset });
              const oldR1 = (validRealParent ?? 2) + fromOffset;
              const newR1 = (validRealParent ?? 2) + toOffset;
              for (let fc = 0; fc < f.length; fc++) {
                if (typeof f[fc] === "string" && f[fc].trim().startsWith("=")) {
                  f[fc] = rewriteSheetFormulaForRowAndSlotShift(f[fc], { oldRow1: oldR1, newRow1: newR1 });
                }
              }
            }
            v[43] = f[43] = sentStr;
            const slotUpd = { rowNum: vRowNum, slotNum: 1, sentDate: sentStr };
            if (!String(f[41] ?? "").trim().startsWith("=") && (hasExplicitAmount || !String(v[41] ?? "").trim())) {
              const effAmt = Math.round((perInvoiceAmount + retMod.retParseMoney(v[46])) * 100) / 100;
              v[41] = f[41] = effAmt;
              slotUpd.amount = String(effAmt);
            }
            finalChildEntries.push({ v, f, notes: kt.oldNotes, vRowNum });
            updatedChildSlots.push(slotUpd);
          } else {
            const fresh = makeFreshPlaceholderRow(trailingPeriods[k]);
            finalChildEntries.push({ v: fresh.v, f: fresh.f, notes: {}, vRowNum });
            newChildVInfos.push({ vRowNum, sentStr: fresh.sentStr });
          }
        }

        // Wipe old child area and notes on r0 >= 2, then install finalChildEntries cleanly
        for (const k of Object.keys(notesGrid)) {
          const r0 = parseInt(k.split(":")[0], 10);
          if (r0 >= 2) delete notesGrid[k];
        }
        valuesGrid.length = 2;
        formulasGrid.length = 2;
        for (const entry of finalChildEntries) {
          const r0 = entry.vRowNum - 1;
          while (valuesGrid.length <= r0) valuesGrid.push([]);
          while (formulasGrid.length <= r0) formulasGrid.push([]);
          valuesGrid[r0] = entry.v;
          formulasGrid[r0] = entry.f;
          for (const [colStr, noteVal] of Object.entries(entry.notes)) {
            notesGrid[`${r0}:${colStr}`] = noteVal;
          }
        }

        // Write parent columns
        writeCell(1, startDateColIdx, formattedNewStart);
        if (shouldWriteEndCol) {
          writeCell(1, endDateColIdx, formattedFinalEnd);
        }
        if (hasExplicitAmount) {
          writeCell(1, revColIdx, revenue);
        }

        return { updatedChildSlots, newChildVInfos, rowShiftAfterLeading, rowOffsetRelocations };
      },
    });
    if (!reconcRes?.handled) return { handled: false };

    const existingStartDcOverrides = normalizePeriodDirectCostOverridesMap(reconcRes.job?.extra_fields?._periodDirectCostOverrides);
    const existingStartRevOverrides = normalizePeriodRevenueOverridesMap(reconcRes.job?.extra_fields?._periodRevenueOverrides);
    let startShiftedJob = reconcRes.job;
    if (Object.keys(existingStartDcOverrides).length > 0 || Object.keys(existingStartRevOverrides).length > 0) {
      const relocs = Array.isArray(reconcRes.mutRes?.rowOffsetRelocations) ? reconcRes.mutRes.rowOffsetRelocations : [];
      const toOffByFromOff = new Map(relocs.map((r) => [Number(r.fromOffset), Number(r.toOffset)]));
      const sortedChildInvs = (reconcRes.persistedInvs || [])
        .filter((i) => Number(i.row_offset) >= 1 && Number(i.slot_index) === 0)
        .sort((a, b) => Number(a.row_offset) - Number(b.row_offset));
      const remapOverrideMap_ = (existingMap) => {
        const ovByYm = new Map();
        for (const entry of Object.values(existingMap)) {
          if (entry.ym && /^\d{4}-\d{2}$/.test(entry.ym)) ovByYm.set(entry.ym, entry);
        }
        const nextMap = {};
        for (const ci of sortedChildInvs) {
          const d = retMod.retParseSheetDate(ci.send_date);
          const ym = d && !Number.isNaN(d.getTime()) ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}` : "";
          const off = Number(ci.row_offset);
          if (ym && ovByYm.has(ym)) {
            nextMap[String(off - 1)] = { amount: ovByYm.get(ym).amount, ym, rowOffset: off };
          }
        }
        if (Object.keys(nextMap).length === 0 && toOffByFromOff.size > 0) {
          for (const [k, entry] of Object.entries(existingMap)) {
            const oldOff = parseInt(k, 10) + 1;
            const newOff = toOffByFromOff.has(oldOff) ? toOffByFromOff.get(oldOff) : oldOff;
            if (newOff >= 1) nextMap[String(newOff - 1)] = { ...entry, rowOffset: newOff };
          }
        }
        return nextMap;
      };
      const nextExtra = { ...(reconcRes.job.extra_fields || {}) };
      if (Object.keys(existingStartDcOverrides).length > 0) {
        const nextDcOverrides = remapOverrideMap_(existingStartDcOverrides);
        if (Object.keys(nextDcOverrides).length > 0) nextExtra._periodDirectCostOverrides = nextDcOverrides;
        else delete nextExtra._periodDirectCostOverrides;
      }
      if (Object.keys(existingStartRevOverrides).length > 0) {
        const nextRevOverrides = remapOverrideMap_(existingStartRevOverrides);
        if (Object.keys(nextRevOverrides).length > 0) nextExtra._periodRevenueOverrides = nextRevOverrides;
        else delete nextExtra._periodRevenueOverrides;
      }
      await supabase
        .from("pulse_jobs")
        .update({ extra_fields: nextExtra })
        .eq("id", job.id)
        .eq("client_id", sbCtx.clientId);
      startShiftedJob = { ...reconcRes.job, extra_fields: nextExtra };
    }

    await syncFixedRetainerPeriodsAndSeriesDirect_(supabase, sbCtx, {
      tabName: "Confirmed",
      job: startShiftedJob,
      invoices: reconcRes.persistedInvs,
      expenses: reconcRes.persistedExps,
      billingIntervalMonths: intervalMonths,
      invoiceSendDay: defaultSendDay,
    });
    await syncJobBridgeLayoutAfterDirectWrite(supabase, sbCtx, { tabName: "Confirmed", jobId: job.id, repackSlots: false });

    const { data: postJob, error: postJobErr } = await supabase
      .from("pulse_jobs")
      .select("sheet_row_num")
      .eq("id", job.id)
      .eq("client_id", sbCtx.clientId)
      .maybeSingle();
    if (postJobErr) throw new Error(`Failed loading post-shift retainer job ${job.id}: ${postJobErr.message}`);
    const postParent = parseValidRowNum_(postJob?.sheet_row_num ?? reconcRes.job.sheet_row_num);
    const postDelta = postParent !== null ? postParent - 2 : 0;

    await commitDirectRelationalProjectionToEngine_(sbCtx, ["Confirmed"], { deferComparisonRecompute: true });

    return {
      handled: true,
      success: true,
      trimmed: trimmedCount,
      grown: grownCount,
      trimmedRowNums,
      addedChildRows: (reconcRes.mutRes?.newChildVInfos || []).map((ci) =>
        retMod.buildRetainerUiChildRow_({
          rowNum: ci.vRowNum + postDelta,
          client: effClient,
          jobName: effJobName,
          vat,
          isJobCosting,
          amount: perInvoiceAmount,
          sentDate: ci.sentStr,
          daysToPay: defaultDaysToPay,
        })
      ),
      updatedChildSlots: (reconcRes.mutRes?.updatedChildSlots || []).map((u) => ({
        ...u,
        rowNum: u.rowNum + postDelta,
      })),
      shiftedExistingRows,
      clientName: sbCtx.clientName,
      masterSheetId: sbCtx.masterSheetId,
      resolvedClient: effClient,
      resolvedJobName: effJobName,
      formattedNewStart,
      formattedFinalEnd,
      hasExplicitAmount,
      revenue,
      parentRowNum: postParent,
    };
  }

  // Branches 2, 3, 4: All-placeholder start date rewrite
  const targetCount = newRowDates.length;
  const currentCount = childRows.length;
  if (targetCount < currentCount) {
    const blocked = childRows.slice(targetCount).find((cr) => retMod.retRowHasRealData(cr.row));
    if (blocked) {
      return {
        handled: true,
        success: false,
        blocked: true,
        blockedReason: "real_data_after_end",
        ...(isAdmin ? { blockedRowNum: blocked.rowNum + rowDelta } : {}),
        error: isAdmin
          ? `Cannot shorten this retainer - row ${blocked.rowNum + rowDelta} already has a real invoice or expense recorded.`
          : "Cannot shorten this retainer because a billing period after that end date already has an invoice or expense recorded.",
      };
    }
  }
  if (dryRun) return { handled: true, success: true, validated: true };

  const reconcRes = await reconcileAndPersistJobSlotsDirect_({
    sbCtx,
    supabase,
    tabName: "Confirmed",
    job,
    normalizeKind: null,
    extraChildRows: Math.max(0, targetCount - currentCount),
    repackSlots: false,
    skipBridgeSync: true,
    skipCommit: true,
    mutateProjectedGridFn: async ({ valuesGrid, formulasGrid, writeCell }) => {
      writeCell(1, startDateColIdx, formattedNewStart);
      if (shouldWriteEndCol) {
        writeCell(1, endDateColIdx, formattedFinalEnd);
      }
      if (hasExplicitAmount) {
        writeCell(1, revColIdx, revenue);
      }

      const updatedChildSlots = [];
      const newChildVInfos = [];
      for (let i = 0; i < targetCount; i++) {
        const vRowNum = 3 + i;
        const r0 = vRowNum - 1;
        const sentStr = retMod.retFmtDate(newRowDates[i]);
        if (i < currentCount) {
          writeCell(r0, 43, sentStr);
          writeCell(r0, 41, perInvoiceAmount);
          updatedChildSlots.push({
            rowNum: vRowNum,
            slotNum: 1,
            amount: String(perInvoiceAmount),
            sentDate: sentStr,
          });
        } else {
          writeCell(r0, 0, sanitizeFormulaInput(effClient));
          writeCell(r0, 1, sanitizeFormulaInput(effJobName));
          writeCell(r0, 34, sanitizeFormulaInput(vat));
          writeCell(r0, 41, perInvoiceAmount);
          writeCell(r0, 43, sentStr);
          writeCell(r0, 44, defaultDaysToPay);
          newChildVInfos.push({ vRowNum, sentStr });
        }
      }

      for (let i = targetCount; i < currentCount; i++) {
        const r0 = 2 + i;
        for (let c = 0; c < Math.max(valuesGrid[r0]?.length || 0, 108); c++) {
          writeCell(r0, c, "");
        }
      }
      return { updatedChildSlots, newChildVInfos };
    },
  });
  if (!reconcRes?.handled) return { handled: false };

  await syncFixedRetainerPeriodsAndSeriesDirect_(supabase, sbCtx, {
    tabName: "Confirmed",
    job: reconcRes.job,
    invoices: reconcRes.persistedInvs,
    expenses: reconcRes.persistedExps,
    billingIntervalMonths: intervalMonths,
    invoiceSendDay: defaultSendDay,
  });
  await syncJobBridgeLayoutAfterDirectWrite(supabase, sbCtx, { tabName: "Confirmed", jobId: job.id, repackSlots: false });

  const { data: postJob, error: postJobErr } = await supabase
    .from("pulse_jobs")
    .select("sheet_row_num")
    .eq("id", job.id)
    .eq("client_id", sbCtx.clientId)
    .maybeSingle();
  if (postJobErr) throw new Error(`Failed loading post-rewrite retainer job ${job.id}: ${postJobErr.message}`);
  const postParent = parseValidRowNum_(postJob?.sheet_row_num ?? reconcRes.job.sheet_row_num);
  const postDelta = postParent !== null ? postParent - 2 : 0;

  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Confirmed"], { deferComparisonRecompute: true });

  const trimmedRowNums = targetCount < currentCount
    ? childRows.slice(targetCount).map((c) => c.rowNum + rowDelta)
    : [];

  return {
    handled: true,
    success: true,
    trimmed: Math.max(0, currentCount - targetCount),
    grown: Math.max(0, targetCount - currentCount),
    trimmedRowNums,
    addedChildRows: (reconcRes.mutRes?.newChildVInfos || []).map((ci) =>
      retMod.buildRetainerUiChildRow_({
        rowNum: ci.vRowNum + postDelta,
        client: effClient,
        jobName: effJobName,
        vat,
        isJobCosting,
        amount: perInvoiceAmount,
        sentDate: ci.sentStr,
        daysToPay: defaultDaysToPay,
      })
    ),
    updatedChildSlots: (reconcRes.mutRes?.updatedChildSlots || []).map((u) => ({
      ...u,
      rowNum: u.rowNum + postDelta,
    })),
    shiftedExistingRows: false,
    clientName: sbCtx.clientName,
    masterSheetId: sbCtx.masterSheetId,
    resolvedClient: effClient,
    resolvedJobName: effJobName,
    formattedNewStart,
    formattedFinalEnd,
    hasExplicitAmount,
    revenue,
    parentRowNum: postParent,
  };
}

export async function changeRetainerSendDatesDirect({
  clientSheetId,
  masterSheetId = "",
  client = "",
  clientName = "",
  jobName = "",
  parentRowNum = null,
  newSendDay,
  applyTo = "placeholders",
  expectedByDate = null,
  jobUuid = null,
  retainerSeriesId = null,
  retainerPeriodId = null,
}) {
  if (!clientSheetId || newSendDay === undefined || newSendDay === null || newSendDay === "") {
    return { handled: false };
  }
  const parsedDay = newSendDay === "end" ? "end" : parseInt(newSendDay, 10);
  if (parsedDay !== "end" && (Number.isNaN(parsedDay) || parsedDay < 1 || parsedDay > 31)) {
    return { handled: true, success: false, statusCode: 400, error: "Invalid send day (must be 1-31 or 'end')" };
  }

  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "jobs")) return { handled: false };
  if (masterSheetId && !sbCtx.masterSheetId) sbCtx.masterSheetId = masterSheetId;

  const supabase = getSupabaseAdmin();
  const retMod = await import("./retainers.js");

  const ctx = await loadConfirmedRetainerContextDirect_(supabase, sbCtx, {
    jobUuid,
    retainerSeriesId,
    retainerPeriodId,
    parentRowNum,
    client,
    jobName,
  });
  if (!ctx?.job?.id) return { handled: false };

  const { job, isJobCosting } = ctx;
  const proj = projectSingleConfirmedRetainerGrid_(ctx, 2);
  const parentRow = proj.parentRow;
  const childRows = proj.childRows;
  const validRealParent = parseValidRowNum_(job.sheet_row_num);
  const rowDelta = validRealParent !== null ? validRealParent - 2 : 0;

  const startDate = safeDateCell_(retMod, parentRow, 37, 5, isJobCosting);
  const childDates = childRows.map((cr) => retMod.retParseSheetDate(cr.row[43])).filter(Boolean);
  const parentInvDate = retMod.retParseSheetDate(parentRow[43]);
  const allInvoiceDates = (parentInvDate ? [parentInvDate] : []).concat(childDates);
  const rowsToProcess = childRows.length > 0 ? childRows : [{ rowNum: 2, rowOffset: 0, row: parentRow }];
  const childAmounts = rowsToProcess
    .map((cr) => Math.max(0, retMod.retParseMoney(cr.row[41]) - retMod.retParseMoney(cr.row[46])))
    .filter((a) => a > 0);
  const monthlyFee = safeMoneyCell_(retMod, parentRow, 32, 8, isJobCosting);
  const intervalMonths = retMod.retDetectIntervalMonths(allInvoiceDates, parentRow[35], { monthlyFee, childAmounts }) || 1;
  const invoiceTimingOffset = retMod.retDetectInvoiceTimingOffset_(allInvoiceDates, startDate, intervalMonths);
  const timingMonthAdjust = invoiceTimingOffset === "before" ? 1 : invoiceTimingOffset === "after" ? -1 : 0;

  let anchorChildIdx = -1;
  let anchorMonthVal = null;
  for (let k = 0; k < childRows.length; k++) {
    const d = retMod.retParseSheetDate(childRows[k].row[43]);
    const ref = String(childRows[k].row[42] ?? "").trim();
    const st = String(childRows[k].row[45] ?? "").trim();
    const stLow = st.toLowerCase();
    if (d && ((ref && !isPlaceholderInvoice(ref, st)) || stLow.includes("sent") || stLow.includes("paid"))) {
      anchorChildIdx = k;
      anchorMonthVal = d.getFullYear() * 12 + d.getMonth();
      break;
    }
  }
  if (anchorChildIdx === -1 && startDate && childRows.length > 0) {
    anchorChildIdx = 0;
    anchorMonthVal = startDate.getFullYear() * 12 + startDate.getMonth() - timingMonthAdjust;
  }

  const slotUpdates = [];
  const updatedSlotsMeta = [];

  const reconcRes = await reconcileAndPersistJobSlotsDirect_({
    sbCtx,
    supabase,
    tabName: "Confirmed",
    job,
    normalizeKind: null,
    repackSlots: false,
    skipBridgeSync: true,
    skipCommit: true,
    mutateProjectedGridFn: async ({ writeCell }) => {
      for (let i = 0; i < rowsToProcess.length; i++) {
        const cr = rowsToProcess[i];
        const rNum = cr.rowNum;
        const ref1 = String(cr.row[42] ?? "").trim();
        const st1 = String(cr.row[45] ?? "").trim();
        const st1Low = st1.toLowerCase();
        const isPlaceholder = (!ref1 || isPlaceholderInvoice(ref1, st1)) && !st1Low.includes("sent") && !st1Low.includes("paid");
        if (applyTo === "placeholders" && !isPlaceholder) {
          continue;
        }

        const existingDate = retMod.retParseSheetDate(cr.row[43]);

        let baseYear, baseMonth0;
        if (anchorChildIdx !== -1 && anchorMonthVal !== null && childRows.length > 0) {
          const schedMonthVal = anchorMonthVal + (i - anchorChildIdx) * intervalMonths;
          baseYear = Math.floor(schedMonthVal / 12);
          baseMonth0 = ((schedMonthVal % 12) + 12) % 12;
        } else if (existingDate) {
          baseYear = existingDate.getFullYear();
          baseMonth0 = existingDate.getMonth();
        } else if (startDate) {
          const mVal = startDate.getFullYear() * 12 + startDate.getMonth() + i * intervalMonths;
          baseYear = Math.floor(mVal / 12);
          baseMonth0 = ((mVal % 12) + 12) % 12;
        } else {
          continue;
        }

        const maxDays = new Date(baseYear, baseMonth0 + 1, 0).getDate();
        const targetDay = parsedDay === "end" ? maxDays : Math.min(parsedDay, maxDays);
        const newDate = new Date(baseYear, baseMonth0, targetDay);
        const formattedDate = retMod.retFmtDate(newDate);

        writeCell(rNum - 1, 43, formattedDate);
        slotUpdates.push({ rowNum: rNum + rowDelta, slotNum: 1, sentDate: formattedDate });
        updatedSlotsMeta.push({
          rowNum: rNum + rowDelta,
          prevDate: existingDate,
          newDate,
          formattedDate,
          isPlaceholder,
        });
      }
      return {};
    },
  });
  if (!reconcRes?.handled) return { handled: false };

  await syncFixedRetainerPeriodsAndSeriesDirect_(supabase, sbCtx, {
    tabName: "Confirmed",
    job: reconcRes.job,
    invoices: reconcRes.persistedInvs,
    expenses: reconcRes.persistedExps,
    billingIntervalMonths: intervalMonths,
    invoiceSendDay: parsedDay === "end" ? 31 : parsedDay,
  });
  await syncJobBridgeLayoutAfterDirectWrite(supabase, sbCtx, { tabName: "Confirmed", jobId: job.id, repackSlots: false });
  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Confirmed"], { deferComparisonRecompute: true });

  const { movedIntoFuture, updatedExpectedDate } = retMod.evaluateRetainerSendDatesMovedIntoFuture(
    updatedSlotsMeta,
    expectedByDate,
    new Date()
  );

  return {
    handled: true,
    success: true,
    updatedCount: slotUpdates.length,
    slotUpdates,
    movedIntoFuture,
    updatedExpectedDate,
    clientName: sbCtx.clientName,
    masterSheetId: sbCtx.masterSheetId,
    resolvedClient: parentRow[0] || client,
    resolvedJobName: parentRow[1] || jobName,
  };
}

export async function changeRetainerMonthlyAmountDirect({
  clientSheetId,
  masterSheetId = "",
  client = "",
  clientName = "",
  jobName = "",
  parentRowNum = null,
  changeMonth,
  changeYear,
  newMonthlyAmount,
  changeWholeRetainer = false,
  singleMonthOnly = false,
  sourceInvoiceRef = null,
  sourceInvoiceSentDate = null,
  sourceInvoiceDaysToPay = null,
  sourceInvoiceStatus = null,
  sourceConfirmedRow = null,
  jobUuid = null,
  retainerSeriesId = null,
  retainerPeriodId = null,
  allowPlacedTargetPeriod = false,
  isAdmin = false,
}) {
  if (!clientSheetId || newMonthlyAmount === undefined || newMonthlyAmount === null || newMonthlyAmount === "") {
    return { handled: false };
  }
  const parsedAmount = parseFloat(newMonthlyAmount);
  if (Number.isNaN(parsedAmount) || parsedAmount < 0) {
    return { handled: true, success: false, statusCode: 400, error: "Monthly amount must be a valid non-negative number." };
  }
  if (!singleMonthOnly && parsedAmount <= 0) {
    return { handled: true, success: false, statusCode: 400, error: "Monthly amount must be greater than zero." };
  }

  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "jobs")) return { handled: false };
  if (masterSheetId && !sbCtx.masterSheetId) sbCtx.masterSheetId = masterSheetId;

  const supabase = getSupabaseAdmin();
  const retMod = await import("./retainers.js");

  const ctx = await loadConfirmedRetainerContextDirect_(supabase, sbCtx, {
    jobUuid,
    retainerSeriesId,
    retainerPeriodId,
    parentRowNum,
    client,
    jobName,
  });
  if (!ctx?.job?.id) return { handled: false };

  const { job, headerRow, isJobCosting } = ctx;
  const proj = projectSingleConfirmedRetainerGrid_(ctx, 2);
  const parentRow = proj.parentRow;
  const childRows = proj.childRows;
  const validRealParent = parseValidRowNum_(job.sheet_row_num);
  const realParent = validRealParent ?? 2;
  const rowDelta = validRealParent !== null ? validRealParent - 2 : 0;

  const effClient = String(parentRow[0] || client || "").trim();
  const effJobName = String(parentRow[1] || jobName || "").trim();
  const revColIdx = 32;

  const startDate = safeDateCell_(retMod, parentRow, 37, 5, isJobCosting);
  const oldEndDate = safeDateCell_(retMod, parentRow, 38, 6, isJobCosting);
  const childDates = childRows.map((cr) => retMod.retParseSheetDate(cr.row[43])).filter(Boolean);
  const parentInvDate = retMod.retParseSheetDate(parentRow[43]);
  const allInvoiceDates = (parentInvDate ? [parentInvDate] : []).concat(childDates);
  const currentMonthlyRev = safeMoneyCell_(retMod, parentRow, 32, 8, isJobCosting);
  const childAmounts = childRows
    .map((cr) => Math.max(0, retMod.retParseMoney(cr.row[41]) - retMod.retParseMoney(cr.row[46])))
    .filter((a) => a > 0);
  const intervalMonths =
    retMod.retDetectIntervalMonths(allInvoiceDates, parentRow[35], { monthlyFee: currentMonthlyRev, childAmounts }) || 1;
  const invoiceTimingOffset = retMod.retDetectInvoiceTimingOffset_(allInvoiceDates, startDate, intervalMonths);
  const timingMonthAdjust = invoiceTimingOffset === "before" ? 1 : invoiceTimingOffset === "after" ? -1 : 0;

  const startMonthVal = startDate ? startDate.getFullYear() * 12 + startDate.getMonth() : null;
  const changeMonthVal =
    changeYear !== undefined && changeMonth !== undefined
      ? Number(changeYear) * 12 + Number(changeMonth)
      : null;

  const isWholeRetainerUpdate =
    Boolean(changeWholeRetainer) || (changeMonthVal !== null && startMonthVal !== null && changeMonthVal <= startMonthVal);

  // Mode A: Whole retainer update
  if (isWholeRetainerUpdate) {
    const allRowsForCheck = [{ rowNum: 2, row: parentRow }, ...childRows];
    const blockedRow = allowPlacedTargetPeriod
      ? childRows.find((cr) => {
          if (cr.rowOffset < 2) return false;
          const refStr = String(cr.row?.[42] ?? "").trim();
          const stStr = String(cr.row?.[45] ?? "").trim();
          return Boolean(refStr && !isPlaceholderInvoice(refStr, stStr));
        })
      : allRowsForCheck.find((r) => retMod.retRowHasRealData(r.row));
    if (blockedRow) {
      return {
        handled: true,
        success: false,
        statusCode: 400,
        error: isAdmin
          ? `Cannot change the whole retainer monthly amount because row ${blockedRow.rowNum + rowDelta} already has a real invoice or expense recorded. Please select a future month to split.`
          : "Cannot change the whole retainer monthly amount because a billing period already has a real invoice or expense recorded. Please select a future month to split.",
      };
    }

    const perInvoiceAmount = parsedAmount * intervalMonths;
    const reconcRes = await reconcileAndPersistJobSlotsDirect_({
      sbCtx,
      supabase,
      tabName: "Confirmed",
      job,
      normalizeKind: null,
      repackSlots: false,
      skipBridgeSync: true,
      skipCommit: true,
      mutateProjectedGridFn: async ({ valuesGrid, formulasGrid, writeCell }) => {
        writeCell(1, revColIdx, parsedAmount);
        for (const cr of childRows) {
          const refStr = String(cr.row?.[42] ?? "").trim();
          const stStr = String(cr.row?.[45] ?? "").trim();
          const isRealInv = Boolean(refStr && !isPlaceholderInvoice(refStr, stStr));
          if (allowPlacedTargetPeriod && isRealInv) continue;
          const existingRech = retMod.retParseMoney(cr.row[46]);
          const grossAmt = Math.round((perInvoiceAmount + existingRech) * 100) / 100;
          writeCell(cr.rowNum - 1, 41, grossAmt);
        }
        return {};
      },
    });
    if (!reconcRes?.handled) return { handled: false };

    if (
      allowPlacedTargetPeriod &&
      reconcRes.job?.extra_fields &&
      typeof reconcRes.job.extra_fields === "object" &&
      reconcRes.job.extra_fields._periodRevenueOverrides
    ) {
      const nextExtra = { ...reconcRes.job.extra_fields };
      delete nextExtra._periodRevenueOverrides;
      await supabase
        .from("pulse_jobs")
        .update({ extra_fields: nextExtra })
        .eq("id", job.id)
        .eq("client_id", sbCtx.clientId);
      reconcRes.job = { ...reconcRes.job, extra_fields: nextExtra };
    }

    await syncFixedRetainerPeriodsAndSeriesDirect_(supabase, sbCtx, {
      tabName: "Confirmed",
      job: reconcRes.job,
      invoices: reconcRes.persistedInvs,
      expenses: reconcRes.persistedExps,
      billingIntervalMonths: intervalMonths,
    });
    await syncJobBridgeLayoutAfterDirectWrite(supabase, sbCtx, { tabName: "Confirmed", jobId: job.id, repackSlots: false });
    await commitDirectRelationalProjectionToEngine_(sbCtx, ["Confirmed"], { deferComparisonRecompute: true });

    return {
      handled: true,
      success: true,
      updatedInPlace: true,
      rowsUpdated: childRows.length + 1,
      clientName: sbCtx.clientName,
      masterSheetId: sbCtx.masterSheetId,
    };
  }

  // Mode B: Mid-retainer split at matchedRow
  let anchorChildIdx = -1;
  let anchorPeriodMonthVal = null;
  for (let k = 0; k < childRows.length; k++) {
    const d = retMod.retParseSheetDate(childRows[k].row[43]);
    const ref = String(childRows[k].row[42] ?? "").trim();
    if (d && ref && !isPlaceholderInvoice(ref)) {
      anchorChildIdx = k;
      anchorPeriodMonthVal = d.getFullYear() * 12 + d.getMonth() + timingMonthAdjust;
      break;
    }
  }
  if (anchorChildIdx === -1 && startDate && childRows.length > 0) {
    anchorChildIdx = 0;
    anchorPeriodMonthVal = startDate.getFullYear() * 12 + startDate.getMonth() + timingMonthAdjust;
  }

  const allRowsForMatch = [{ rowNum: 2, rowOffset: 0, row: parentRow, isParent: true }, ...childRows];
  const datedRows = allRowsForMatch
    .map((r, idx) => {
      const rawDate = retMod.retParseSheetDate(r.row[43]);
      let rowMonthVal = rawDate ? rawDate.getFullYear() * 12 + rawDate.getMonth() + timingMonthAdjust : null;
      if (idx > 0 && anchorChildIdx !== -1 && anchorPeriodMonthVal !== null) {
        const childK = idx - 1;
        rowMonthVal = anchorPeriodMonthVal + (childK - anchorChildIdx) * intervalMonths;
      }
      return { ...r, invDate: rawDate, rowMonthVal };
    })
    .filter((r) => r.rowMonthVal !== null || r.invDate);

  let matchedRow = null;
  let matchedRowPeriodStartVal = null;
  for (let i = datedRows.length - 1; i >= 0; i--) {
    const rmv =
      datedRows[i].rowMonthVal !== null
        ? datedRows[i].rowMonthVal
        : datedRows[i].invDate.getFullYear() * 12 + datedRows[i].invDate.getMonth() + timingMonthAdjust;
    if (rmv <= changeMonthVal) {
      matchedRow = datedRows[i];
      matchedRowPeriodStartVal = rmv;
      break;
    }
  }

  if (!matchedRow) {
    return {
      handled: true,
      success: false,
      statusCode: 400,
      error: isAdmin ? "Could not find a row covering that month" : "Could not find a billing period covering that month.",
    };
  }
  if (matchedRow.isParent || matchedRow.rowOffset === 0) {
    return {
      handled: true,
      success: false,
      statusCode: 400,
      error: isAdmin ? "Change month falls within parent row" : "Change month falls within the initial period.",
    };
  }
  const matchedRowPeriodEndVal = matchedRowPeriodStartVal + intervalMonths - 1;
  if (changeMonthVal > matchedRowPeriodEndVal) {
    return {
      handled: true,
      success: false,
      statusCode: 200,
      blocked: true,
      error: isAdmin
        ? "Requested month doesn't have an invoice row yet."
        : "Requested month doesn't have a scheduled invoice yet.",
    };
  }
  if (intervalMonths > 1 && changeMonthVal !== matchedRowPeriodStartVal) {
    return { handled: true, success: false, statusCode: 200, blocked: true, error: "Change falls in the middle of an invoicing period." };
  }

  const splitOffset = matchedRow.rowOffset; // >= 1
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const changeMonthLabel = `${months[changeMonth]} ${changeYear}`;
  const baseJobName = effJobName.replace(/\s*\(\w{3} \d{4}-?\)\s*$/, "").trim();
  const hasBeforePeriod = splitOffset > 1;
  const hasAfterPeriod = splitOffset < childRows.length;
  const nextPeriodStartVal = matchedRowPeriodStartVal + intervalMonths;
  const nextPeriodYear = Math.floor(nextPeriodStartVal / 12);
  const nextPeriodMonth = ((nextPeriodStartVal % 12) + 12) % 12;

  if (singleMonthOnly) {
    const targetInvRef = String(matchedRow.row[42] ?? "").trim();
    const targetInvSt = String(matchedRow.row[45] ?? "").trim().toLowerCase();
    if (
      !allowPlacedTargetPeriod &&
      ((targetInvRef && !isPlaceholderInvoice(targetInvRef, targetInvSt)) ||
        targetInvSt.includes("sent") ||
        targetInvSt.includes("paid"))
    ) {
      return {
        handled: true,
        success: false,
        statusCode: 400,
        error: "This billing period already has a real invoice recorded. Update the invoice in your accounting software instead.",
      };
    }

    // Single-period retainer: update in place (allows £0.00 pause)
    if (!hasBeforePeriod && !hasAfterPeriod) {
      return await changeRetainerMonthlyAmountDirect({
        clientSheetId,
        masterSheetId,
        client,
        clientName,
        jobName,
        parentRowNum,
        changeMonth,
        changeYear,
        newMonthlyAmount: parsedAmount,
        changeWholeRetainer: true,
        singleMonthOnly: true,
        allowPlacedTargetPeriod,
        jobUuid: job.id,
        retainerSeriesId: job.retainer_series_id || null,
        isAdmin,
      });
    }

    // First period of multi-period retainer: peel Periods 2..N off at base fee, then update Period 1 in place
    if (!hasBeforePeriod && hasAfterPeriod) {
      const tailRes = await changeRetainerMonthlyAmountDirect({
        clientSheetId,
        masterSheetId,
        client,
        clientName,
        jobName,
        parentRowNum,
        changeMonth: nextPeriodMonth,
        changeYear: nextPeriodYear,
        newMonthlyAmount: currentMonthlyRev,
        changeWholeRetainer: false,
        singleMonthOnly: false,
        allowPlacedTargetPeriod,
        jobUuid: job.id,
        retainerSeriesId: job.retainer_series_id || null,
        isAdmin,
      });
      if (!tailRes?.success) return tailRes;
      const headRes = await changeRetainerMonthlyAmountDirect({
        clientSheetId,
        masterSheetId,
        client,
        clientName,
        jobName,
        parentRowNum: null,
        changeMonth,
        changeYear,
        newMonthlyAmount: parsedAmount,
        changeWholeRetainer: true,
        singleMonthOnly: true,
        allowPlacedTargetPeriod,
        jobUuid: job.id,
        retainerSeriesId: job.retainer_series_id || null,
        isAdmin,
      });
      return {
        ...(headRes || tailRes),
        mode: "single_month_split",
        singleMonthOnly: true,
      };
    }
  }

  const newJobName = singleMonthOnly
    ? `${baseJobName} (${changeMonthLabel})`
    : `${baseJobName} (${changeMonthLabel}-)`;

  const oldJobNewEndDate = new Date(changeYear, changeMonth, 0);
  const newJobStartDate = new Date(changeYear, changeMonth, 1);
  const oldJobEndFormatted = retMod.retFmtDate(oldJobNewEndDate);
  const newJobStartFormatted = retMod.retFmtDate(newJobStartDate);
  const newJobEndFormatted = oldEndDate ? retMod.retFmtDate(oldEndDate) : sanitizeFormulaInput(nonFormulaStr_(parentRow[38]));
  const dirCostVal = safeMoneyCell_(retMod, parentRow, 33, 10, isJobCosting);
  const newPerInvoiceAmount = parsedAmount * intervalMonths;

  const newParentRowNum = validRealParent !== null ? validRealParent + splitOffset : null;
  const relabelCount = childRows.length - (splitOffset - 1);

  // Capture any standalone Confirmed source job BEFORE inserting newJob or shifting rows!
  let sourceJobToDelete = null;
  const parsedSourceConfirmedRow = sourceConfirmedRow ? parseInt(sourceConfirmedRow, 10) : null;
  if (parsedSourceConfirmedRow && !Number.isNaN(parsedSourceConfirmedRow) && parsedSourceConfirmedRow >= 2) {
    let { data: srcJobRow, error: srcLookupErr } = await supabase
      .from("pulse_jobs")
      .select("id, retainer_series_id")
      .eq("client_id", sbCtx.clientId)
      .eq("tab_type", "confirmed")
      .eq("sheet_row_num", parsedSourceConfirmedRow)
      .neq("id", job.id)
      .maybeSingle();
    if (srcLookupErr) throw new Error(`Failed looking up source confirmed job: ${srcLookupErr.message}`);
    if (!srcJobRow?.id) {
      const placedBundle = await preloadClientRelationalJobsBundle(sbCtx, { includeConfirmed: true, includePipeline: false });
      const placedList = buildPhase8PlacedJobsList_({
        jobs: placedBundle?.jobsByTab?.Confirmed || [],
        invoicesByJobId: placedBundle?.invoicesByJobId,
        expensesByJobId: placedBundle?.expensesByJobId,
        retainerPeriodsByJobId: placedBundle?.retainerPeriodsByJobId,
        seriesById: placedBundle?.relLookup?.seriesById,
        bridgeLayoutByEntityKey: placedBundle?.bridgeLayoutByTab?.Confirmed || null,
        tabName: "Confirmed",
      }) || [];
      const placedMatch = placedList.find(
        (p) => p?.job?.id && p.job.id !== job.id && Number(p.baseRow) === parsedSourceConfirmedRow
      );
      if (placedMatch?.job?.id) srcJobRow = { id: placedMatch.job.id, retainer_series_id: placedMatch.job.retainer_series_id || null };
    }
    if (srcJobRow?.id) sourceJobToDelete = srcJobRow;
  }

  // Build old job & new job via virtual grid projection + parseTabGridToRelationalModel
  const parsedSourceInvSent = sourceInvoiceSentDate ? retMod.retParseSheetDate(sourceInvoiceSentDate) : null;
  const invFkMapRes = await resolveSlotFkMapsDirect_(supabase, sbCtx.clientId, {
    invoiceRefs: sourceInvoiceRef ? [stripSheetTextEscape(sourceInvoiceRef)] : [],
  });
  const sourceAccInvId = sourceInvoiceRef
    ? (invFkMapRes.invFkByRef.get(stripSheetTextEscape(sourceInvoiceRef).toLowerCase()) || null)
    : null;

  // 1. Build NEW retainer job from child rows >= splitOffset, preserving notesGrid entries!
  const splitVGrid = [headerRow];
  const splitFGrid = [headerRow];
  const splitNotesGrid = {};
  for (const [nk, nv] of Object.entries(proj.notesGrid || {})) {
    if (nk.startsWith("1:")) {
      splitNotesGrid[nk] = nv;
    }
  }
  for (let c = 0; c < 5; c++) {
    const val = c === 1 ? newJobName : (parentRow[c] !== undefined ? parentRow[c] : "");
    writeVirtualGridCell_(splitVGrid, splitFGrid, "Confirmed", 1, c, sanitizeFormulaInput(String(val)));
  }
  if (isJobCosting) {
    writeVirtualGridCell_(splitVGrid, splitFGrid, "Confirmed", 1, 32, parsedAmount);
    writeVirtualGridCell_(splitVGrid, splitFGrid, "Confirmed", 1, 34, sanitizeFormulaInput(String(parentRow[34] ?? "")));
    writeVirtualGridCell_(splitVGrid, splitFGrid, "Confirmed", 1, 35, sanitizeFormulaInput(String(parentRow[35] ?? "Retainer")));
    writeVirtualGridCell_(splitVGrid, splitFGrid, "Confirmed", 1, 36, sanitizeFormulaInput(String(parentRow[36] ?? "")));
    writeVirtualGridCell_(splitVGrid, splitFGrid, "Confirmed", 1, 37, newJobStartFormatted);
    writeVirtualGridCell_(splitVGrid, splitFGrid, "Confirmed", 1, 38, newJobEndFormatted);
    if (dirCostVal > 0) writeVirtualGridCell_(splitVGrid, splitFGrid, "Confirmed", 1, 10, dirCostVal);
    const jcFormulas = getJobCostingRowFormulasLetterMap("Confirmed", newParentRowNum ?? 2, { hasExplicitContractorCosts: dirCostVal > 0 });
    for (const [fCol, fStr] of Object.entries(jcFormulas)) {
      writeVirtualGridCell_(splitVGrid, splitFGrid, "Confirmed", 1, colLetterToNum(fCol) - 1, fStr);
    }
  } else {
    writeVirtualGridCell_(splitVGrid, splitFGrid, "Confirmed", 1, 32, parsedAmount);
    writeVirtualGridCell_(splitVGrid, splitFGrid, "Confirmed", 1, 33, dirCostVal);
    writeVirtualGridCell_(splitVGrid, splitFGrid, "Confirmed", 1, 34, sanitizeFormulaInput(String(parentRow[34] ?? "")));
    writeVirtualGridCell_(splitVGrid, splitFGrid, "Confirmed", 1, 35, sanitizeFormulaInput(String(parentRow[35] ?? "Retainer")));
    writeVirtualGridCell_(splitVGrid, splitFGrid, "Confirmed", 1, 36, sanitizeFormulaInput(String(parentRow[36] ?? "")));
    writeVirtualGridCell_(splitVGrid, splitFGrid, "Confirmed", 1, 37, newJobStartFormatted);
    writeVirtualGridCell_(splitVGrid, splitFGrid, "Confirmed", 1, 38, newJobEndFormatted);
  }

  // Copy child rows `splitOffset..end` to offsets `1..k` on splitVGrid + relocate notesGrid
  const movedOffsets = childRows.filter((cr) => cr.rowOffset >= splitOffset).map((cr) => cr.rowOffset);
  for (let k = 0; k < movedOffsets.length; k++) {
    const srcOff = movedOffsets[k];
    const srcR0 = 1 + srcOff;
    const dstR0 = 2 + k;
    const srcV = [...(proj.valuesGrid[srcR0] || [])];
    const srcF = [...(proj.formulasGrid[srcR0] || [])];
    while (splitVGrid.length <= dstR0) splitVGrid.push([]);
    while (splitFGrid.length <= dstR0) splitFGrid.push([]);
    splitVGrid[dstR0] = srcV;
    splitFGrid[dstR0] = srcF;
    const srcPrefix = `${srcR0}:`;
    for (const [nk, nv] of Object.entries(proj.notesGrid || {})) {
      if (nk.startsWith(srcPrefix)) {
        splitNotesGrid[`${dstR0}:${nk.slice(srcPrefix.length)}`] = nv;
      }
    }
    writeVirtualGridCell_(splitVGrid, splitFGrid, "Confirmed", dstR0, 0, sanitizeFormulaInput(effClient));
    writeVirtualGridCell_(splitVGrid, splitFGrid, "Confirmed", dstR0, 1, sanitizeFormulaInput(newJobName));
    writeVirtualGridCell_(splitVGrid, splitFGrid, "Confirmed", dstR0, 34, sanitizeFormulaInput(String(parentRow[34] ?? "")));
    const srcApFormula = String(srcF[41] ?? "").trim().startsWith("=");
    const srcRef1 = String(srcV[42] ?? "").trim();
    const srcSt1 = String(srcV[45] ?? "").trim();
    const srcSt1Low = srcSt1.toLowerCase();
    const srcIsRealInv = (!isPlaceholderInvoice(srcRef1, srcSt1) && srcRef1) || srcSt1Low.includes("sent") || srcSt1Low.includes("paid");
    if (!srcApFormula && !srcIsRealInv) {
      const existingRech = retMod.retParseMoney(srcV[46]);
      writeVirtualGridCell_(splitVGrid, splitFGrid, "Confirmed", dstR0, 41, Math.round((newPerInvoiceAmount + existingRech) * 100) / 100);
    }

    if (k === 0 && (sourceInvoiceRef || sourceInvoiceSentDate)) {
      const validDays = parseNonNegDays_(sourceInvoiceDaysToPay, 30);
      let adoptedAmt = null;
      let adoptedRech = null;
      let adoptedCm = null;
      if (sourceJobToDelete?.id && sourceInvoiceRef) {
        const { data: adoptedInv } = await supabase
          .from("pulse_job_invoices")
          .select("amount, of_which_recharged, cost_month")
          .eq("client_id", sbCtx.clientId)
          .eq("job_id", sourceJobToDelete.id)
          .eq("invoice_ref", stripSheetTextEscape(sourceInvoiceRef))
          .limit(1)
          .maybeSingle();
        if (adoptedInv) {
          adoptedAmt = adoptedInv.amount;
          adoptedRech = adoptedInv.of_which_recharged;
          adoptedCm = adoptedInv.cost_month;
        }
      }
      if (adoptedAmt !== null && adoptedAmt !== undefined && !srcApFormula) {
        writeVirtualGridCell_(splitVGrid, splitFGrid, "Confirmed", dstR0, 41, Number(adoptedAmt) || 0);
      }
      if (adoptedRech !== null && adoptedRech !== undefined && Number(adoptedRech) > 0) {
        writeVirtualGridCell_(splitVGrid, splitFGrid, "Confirmed", dstR0, 46, Number(adoptedRech));
        if (adoptedCm) writeVirtualGridCell_(splitVGrid, splitFGrid, "Confirmed", dstR0, 47, sanitizeFormulaInput(String(adoptedCm)));
      }
      if (sourceInvoiceRef) {
        writeVirtualGridCell_(splitVGrid, splitFGrid, "Confirmed", dstR0, 42, stripSheetTextEscape(sourceInvoiceRef));
      }
      writeVirtualGridCell_(splitVGrid, splitFGrid, "Confirmed", dstR0, 44, validDays);
      if (sourceInvoiceStatus) {
        writeVirtualGridCell_(splitVGrid, splitFGrid, "Confirmed", dstR0, 45, sanitizeFormulaInput(canonicalizeInvoiceStatus(sourceInvoiceStatus)));
      }
      if (parsedSourceInvSent && !Number.isNaN(parsedSourceInvSent.getTime())) {
        writeVirtualGridCell_(splitVGrid, splitFGrid, "Confirmed", dstR0, 43, retMod.retFmtDate(parsedSourceInvSent));
      }
    }
  }

  const parsedNewJobModel = parseTabGridToRelationalModel({
    clientId: sbCtx.clientId,
    clientName: sbCtx.clientName,
    tabName: "Confirmed",
    valuesGrid: splitVGrid,
    formulasGrid: splitFGrid,
    notesGrid: splitNotesGrid,
  });
  const parsedNewJob = parsedNewJobModel?.jobs?.[0];
  if (!parsedNewJob) throw new Error("Failed building split retainer new parent job.");

  const newJobSplit = splitEntityFormulasAndNotes({
    entityType: "job",
    record: parsedNewJob,
    tabName: "Confirmed",
  });

  const splitSourceDcOverrides = normalizePeriodDirectCostOverridesMap(job.extra_fields?._periodDirectCostOverrides);
  const splitSourceRevOverrides = normalizePeriodRevenueOverridesMap(job.extra_fields?._periodRevenueOverrides);
  const newJobDcOverrides = {};
  const oldJobDcOverrides = {};
  for (const [k, entry] of Object.entries(splitSourceDcOverrides)) {
    const pIdx = parseInt(k, 10);
    if (!Number.isInteger(pIdx) || pIdx < 0) continue;
    if (pIdx < splitOffset - 1) {
      oldJobDcOverrides[String(pIdx)] = entry;
    } else {
      const shiftedIdx = pIdx - (splitOffset - 1);
      newJobDcOverrides[String(shiftedIdx)] = { ...entry, rowOffset: shiftedIdx + 1 };
    }
  }
  const newJobRevOverrides = {};
  const oldJobRevOverrides = {};
  for (const [k, entry] of Object.entries(splitSourceRevOverrides)) {
    const pIdx = parseInt(k, 10);
    if (!Number.isInteger(pIdx) || pIdx < 0) continue;
    if (pIdx < splitOffset - 1) {
      oldJobRevOverrides[String(pIdx)] = entry;
    } else {
      const shiftedIdx = pIdx - (splitOffset - 1);
      newJobRevOverrides[String(shiftedIdx)] = { ...entry, rowOffset: shiftedIdx + 1 };
    }
  }
  const newJobExtraFields = {
    ...(parsedNewJob.extra_fields || {}),
    ...(Object.keys(newJobDcOverrides).length > 0 ? { _periodDirectCostOverrides: newJobDcOverrides } : {}),
    ...(Object.keys(newJobRevOverrides).length > 0 ? { _periodRevenueOverrides: newJobRevOverrides } : {}),
  };

  const { data: insertedNewJob, error: insNewErr } = await supabase
    .from("pulse_jobs")
    .insert({
      client_id: sbCtx.clientId,
      client_name: sbCtx.clientName,
      tab_type: "confirmed",
      retainer_series_id: null,
      retainer_period_ym: parsedNewJob.retainer_period_ym || parseYmKeyFromDateObj_(newJobStartDate),
      sort_order: newParentRowNum ?? ((Number(job.sort_order) || 0) + 1),
      sheet_row_num: newParentRowNum,
      sheet_child_row_count: movedOffsets.length,
      customer_name: parsedNewJob.customer_name || effClient,
      job_name: newJobName,
      project_code: parsedNewJob.project_code || "",
      lead_owner: "",
      date_confirmed: parsedNewJob.date_confirmed || "",
      lead_source: parsedNewJob.lead_source || "",
      uneven_split: "",
      revenue: parsedAmount,
      direct_costs: dirCostVal,
      recharged_expenses: parsedNewJob.recharged_expenses ?? 0,
      vat_applicable: parsedNewJob.vat_applicable || String(parentRow[34] || "Yes"),
      job_type: parsedNewJob.job_type || "Retainer",
      product_line: parsedNewJob.product_line || "",
      start_date: newJobStartFormatted,
      end_date: newJobEndFormatted,
      no_end_date: Boolean(isNoEndDateSentinel(newJobEndFormatted)),
      likelihood_pct: parsedNewJob.likelihood_pct ?? null,
      copied_to_confirmed: "",
      is_job_costing: isJobCosting,
      jc_start_date: "",
      jc_end_date: "",
      jc_job_revenue: null,
      jc_contractor_costs: isJobCosting && dirCostVal > 0 ? dirCostVal : null,
      raw_scalars: parsedNewJob.raw_scalars || {},
      custom_formulas: parsedNewJob.custom_formulas || {},
      field_formulas: newJobSplit.fieldFormulas,
      extra_fields: newJobExtraFields,
      cell_notes: parsedNewJob.cell_notes || {},
      field_notes: newJobSplit.fieldNotes,
    })
    .select("*")
    .single();
  if (insNewErr) throw new Error(`Failed inserting split retainer parent job: ${insNewErr.message}`);

  // Move child invoices & expenses for row_offset >= splitOffset to insertedNewJob with re-indexed offsets 1..k,
  // preserving existing IDs / FKs, and applying newJob child 1 amounts/sourceInvoiceRef updates!
  const oldInvsStaying = ctx.invoices.filter((i) => Number(i.row_offset) < splitOffset);
  const oldExpsStaying = ctx.expenses.filter((e) => Number(e.row_offset) < splitOffset);
  const invsMoved = ctx.invoices.filter((i) => Number(i.row_offset) >= splitOffset);
  const expsMoved = ctx.expenses.filter((e) => Number(e.row_offset) >= splitOffset);

  const parsedNewInvs = parsedNewJob.invoices || [];
  const parsedNewExps = parsedNewJob.expenses || [];
  const insertedNewInvs = [];
  const insertedNewExps = [];

  const invUpdateTasks = [];
  const invInsertRows = [];
  for (const pInv of parsedNewInvs) {
    const oldOrigOffset = movedOffsets[pInv.row_offset - 1];
    const existingOldInv = invsMoved.find(
      (o) => Number(o.row_offset) === oldOrigOffset && Number(o.slot_index) === Number(pInv.slot_index)
    );
    const mergedInvNotes = { ...(existingOldInv?.cell_notes || {}), ...(pInv.cell_notes || {}) };
    const sp = splitEntityFormulasAndNotes({
      entityType: "job_invoice",
      record: { ...pInv, cell_notes: mergedInvNotes },
      tabName: "Confirmed",
    });
    const isAdoptingFirst = pInv.row_offset === 1 && pInv.slot_index === 0 && Boolean(sourceInvoiceRef);
    const fkId = isAdoptingFirst ? sourceAccInvId : (existingOldInv?.accounting_invoice_id || null);

    if (existingOldInv) {
      invUpdateTasks.push(() =>
        supabase
          .from("pulse_job_invoices")
          .update({
            job_id: insertedNewJob.id,
            retainer_period_id: null,
            accounting_invoice_id: fkId,
            row_offset: pInv.row_offset,
            slot_index: pInv.slot_index,
            slot_order: pInv.slot_order ?? 0,
            amount: pInv.amount ?? 0,
            of_which_recharged: pInv.of_which_recharged ?? 0,
            invoice_ref: pInv.invoice_ref || "",
            send_date: pInv.send_date || "",
            days_to_pay: pInv.days_to_pay ?? 30,
            status: pInv.status || "",
            cost_month: pInv.cost_month || "",
            is_placeholder: Boolean(pInv.is_placeholder),
            raw_cells: pInv.raw_cells || [],
            custom_formulas: pInv.custom_formulas || {},
            field_formulas: sp.fieldFormulas,
            cell_notes: mergedInvNotes,
            field_notes: sp.fieldNotes,
          })
          .eq("id", existingOldInv.id)
          .eq("client_id", sbCtx.clientId)
          .select("*")
          .single()
      );
    } else {
      invInsertRows.push({
        job_id: insertedNewJob.id,
        client_id: sbCtx.clientId,
        client_name: sbCtx.clientName,
        retainer_period_id: null,
        accounting_invoice_id: fkId,
        row_offset: pInv.row_offset,
        slot_index: pInv.slot_index,
        slot_order: pInv.slot_order ?? 0,
        amount: pInv.amount ?? 0,
        of_which_recharged: pInv.of_which_recharged ?? 0,
        invoice_ref: pInv.invoice_ref || "",
        send_date: pInv.send_date || "",
        days_to_pay: pInv.days_to_pay ?? 30,
        status: pInv.status || "",
        cost_month: pInv.cost_month || "",
        is_placeholder: Boolean(pInv.is_placeholder),
        raw_cells: pInv.raw_cells || [],
        custom_formulas: pInv.custom_formulas || {},
        field_formulas: sp.fieldFormulas,
        cell_notes: mergedInvNotes,
        field_notes: sp.fieldNotes,
      });
    }
  }

  for (let i = 0; i < invUpdateTasks.length; i += 20) {
    const resList = await Promise.all(invUpdateTasks.slice(i, i + 20).map((fn) => fn()));
    for (const r of resList) {
      if (r?.error) throw new Error(`Failed moving split invoice to new retainer: ${r.error.message}`);
      if (r?.data) insertedNewInvs.push(r.data);
    }
  }
  for (let i = 0; i < invInsertRows.length; i += 100) {
    const { data: iInvs, error: iErr } = await supabase
      .from("pulse_job_invoices")
      .insert(invInsertRows.slice(i, i + 100))
      .select("*");
    if (iErr) throw new Error(`Failed inserting split invoice on new retainer: ${iErr.message}`);
    if (Array.isArray(iInvs)) insertedNewInvs.push(...iInvs);
  }

  const expUpdateTasks = [];
  const expInsertRows = [];
  for (const pExp of parsedNewExps) {
    const oldOrigOffset = movedOffsets[pExp.row_offset - 1];
    const existingOldExp = expsMoved.find(
      (o) => Number(o.row_offset) === oldOrigOffset && Number(o.slot_index) === Number(pExp.slot_index)
    );
    const mergedExpNotes = { ...(existingOldExp?.cell_notes || {}), ...(pExp.cell_notes || {}) };
    const sp = splitEntityFormulasAndNotes({
      entityType: "job_expense",
      record: { ...pExp, cell_notes: mergedExpNotes },
      tabName: "Confirmed",
    });
    if (existingOldExp) {
      expUpdateTasks.push(() =>
        supabase
          .from("pulse_job_expenses")
          .update({
            job_id: insertedNewJob.id,
            retainer_period_id: null,
            accounting_direct_cost_id: existingOldExp.accounting_direct_cost_id || null,
            row_offset: pExp.row_offset,
            slot_index: pExp.slot_index,
            slot_order: pExp.slot_order ?? 0,
            description: pExp.description || "",
            amount: pExp.amount ?? 0,
            vat_applicable: pExp.vat_applicable || "",
            received_date: pExp.received_date || "",
            days_to_pay: pExp.days_to_pay ?? 30,
            status: pExp.status || "",
            external_app_id: pExp.external_app_id || "",
            is_placeholder: Boolean(pExp.is_placeholder),
            raw_cells: pExp.raw_cells || [],
            custom_formulas: pExp.custom_formulas || {},
            field_formulas: sp.fieldFormulas,
            cell_notes: mergedExpNotes,
            field_notes: sp.fieldNotes,
          })
          .eq("id", existingOldExp.id)
          .eq("client_id", sbCtx.clientId)
          .select("*")
          .single()
      );
    } else {
      expInsertRows.push({
        job_id: insertedNewJob.id,
        client_id: sbCtx.clientId,
        client_name: sbCtx.clientName,
        retainer_period_id: null,
        accounting_direct_cost_id: null,
        row_offset: pExp.row_offset,
        slot_index: pExp.slot_index,
        slot_order: pExp.slot_order ?? 0,
        description: pExp.description || "",
        amount: pExp.amount ?? 0,
        vat_applicable: pExp.vat_applicable || "",
        received_date: pExp.received_date || "",
        days_to_pay: pExp.days_to_pay ?? 30,
        status: pExp.status || "",
        external_app_id: pExp.external_app_id || "",
        is_placeholder: Boolean(pExp.is_placeholder),
        raw_cells: pExp.raw_cells || [],
        custom_formulas: pExp.custom_formulas || {},
        field_formulas: sp.fieldFormulas,
        cell_notes: mergedExpNotes,
        field_notes: sp.fieldNotes,
      });
    }
  }

  for (let i = 0; i < expUpdateTasks.length; i += 20) {
    const resList = await Promise.all(expUpdateTasks.slice(i, i + 20).map((fn) => fn()));
    for (const r of resList) {
      if (r?.error) throw new Error(`Failed moving split expense to new retainer: ${r.error.message}`);
      if (r?.data) insertedNewExps.push(r.data);
    }
  }
  for (let i = 0; i < expInsertRows.length; i += 100) {
    const { data: iExps, error: iExpErr } = await supabase
      .from("pulse_job_expenses")
      .insert(expInsertRows.slice(i, i + 100))
      .select("*");
    if (iExpErr) throw new Error(`Failed inserting split expense on new retainer: ${iExpErr.message}`);
    if (Array.isArray(iExps)) insertedNewExps.push(...iExps);
  }

  // Delete moved periods from oldJob, shrink oldJob child_row_count & update end_date
  const { error: delPerSplitErr } = await supabase
    .from("pulse_retainer_periods")
    .delete()
    .eq("client_id", sbCtx.clientId)
    .eq("job_id", job.id)
    .gte("period_index", splitOffset - 1);
  if (delPerSplitErr) throw new Error(`Failed deleting moved retainer periods: ${delPerSplitErr.message}`);

  const { data: oldSplitNotes } = await supabase
    .from("pulse_notes")
    .select("id, entity_type, entity_key, parent_entity_key, context_meta")
    .eq("client_id", sbCtx.clientId)
    .eq("job_id", job.id)
    .in("entity_type", ["invoice", "job_expense"])
    .is("deleted_at", null)
    .limit(1000);
  if (Array.isArray(oldSplitNotes) && oldSplitNotes.length > 0) {
    const oldSplitJobKey = buildJobNoteKey({
      tabName: "Confirmed",
      client: effClient,
      jobName: job.job_name || "",
      projectCode: job.project_code || "",
    });
    const newSplitJobKey = buildJobNoteKey({
      tabName: "Confirmed",
      client: effClient,
      jobName: newJobName,
      projectCode: job.project_code || "",
    });
    const movedInvRefs = new Set((insertedNewInvs || []).map((i) => String(i?.invoice_ref || "").trim().toLowerCase()).filter(Boolean));
    const movedInvDates = new Set((insertedNewInvs || []).map((i) => String(i?.send_date || "").trim()).filter(Boolean));
    const movedExpIds = new Set((insertedNewExps || []).map((e) => String(e?.external_app_id || "").trim().toLowerCase()).filter(Boolean));
    const movedExpDates = new Set((insertedNewExps || []).map((e) => String(e?.received_date || "").trim()).filter(Boolean));
    const matchedNotes = oldSplitNotes.filter((n) => {
      const meta = n?.context_meta && typeof n.context_meta === "object" ? n.context_meta : {};
      if (n.entity_type === "invoice") {
        const refL = String(meta.ref || "").trim().toLowerCase();
        const dt = String(meta.sendDate || "").trim();
        return (refL && movedInvRefs.has(refL)) || (dt && movedInvDates.has(dt)) || Number(meta.slotNum) >= splitOffset;
      }
      if (n.entity_type === "job_expense") {
        const appIdL = String(meta.appId || "").trim().toLowerCase();
        const dt = String(meta.recDate || meta.sendDate || "").trim();
        return (appIdL && movedExpIds.has(appIdL)) || (dt && movedExpDates.has(dt)) || Number(meta.slotNum) >= splitOffset;
      }
      return false;
    });
    if (matchedNotes.length > 0) {
      await Promise.all(
        matchedNotes.map((n) => {
          let nextKey = String(n.entity_key || "");
          if (nextKey.startsWith(`invoice:job:${oldSplitJobKey}:slot:`)) {
            nextKey = nextKey.replace(`invoice:job:${oldSplitJobKey}:slot:`, `invoice:job:${newSplitJobKey}:slot:`);
          } else if (nextKey.startsWith(`job_expense:job:${oldSplitJobKey}:slot:`)) {
            nextKey = nextKey.replace(`job_expense:job:${oldSplitJobKey}:slot:`, `job_expense:job:${newSplitJobKey}:slot:`);
          }
          return supabase
            .from("pulse_notes")
            .update({
              job_id: insertedNewJob.id,
              parent_entity_key: newSplitJobKey,
              entity_key: nextKey,
            })
            .eq("id", n.id)
            .eq("client_id", sbCtx.clientId);
        })
      );
    }
  }

  const endDateColIdx = 38;
  const oldExtra = job.extra_fields && typeof job.extra_fields === "object" ? { ...job.extra_fields } : {};
  for (const k of Object.keys(oldExtra)) {
    if (k.startsWith("_") || PROTOTYPE_KEYS.has(k)) continue;
    const colIdx = k.indexOf(":");
    if (colIdx > 0 && parseInt(k.slice(0, colIdx), 10) >= splitOffset) delete oldExtra[k];
  }
  if (Object.keys(oldJobDcOverrides).length > 0) oldExtra._periodDirectCostOverrides = oldJobDcOverrides;
  else delete oldExtra._periodDirectCostOverrides;
  if (Object.keys(oldJobRevOverrides).length > 0) oldExtra._periodRevenueOverrides = oldJobRevOverrides;
  else delete oldExtra._periodRevenueOverrides;
  const prunedOldNotes = job.cell_notes && typeof job.cell_notes === "object" ? { ...job.cell_notes } : {};
  for (const k of Object.keys(prunedOldNotes)) {
    if (PROTOTYPE_KEYS.has(k)) {
      delete prunedOldNotes[k];
      continue;
    }
    const colonIdx = k.indexOf(":");
    if (colonIdx > 0) {
      const off = parseInt(k.slice(0, colonIdx), 10);
      if (!Number.isNaN(off) && off >= splitOffset) delete prunedOldNotes[k];
    }
  }
  const oldScalars = { ...(job.raw_scalars || {}) };
  const oldFormulas = { ...(job.custom_formulas || {}) };
  for (const k of Object.keys(oldFormulas)) {
    if (PROTOTYPE_KEYS.has(k)) {
      delete oldFormulas[k];
      continue;
    }
    const m = /^(?:fg:)?(\d+):/.exec(k);
    if (m && parseInt(m[1], 10) >= splitOffset) delete oldFormulas[k];
  }
  delete oldFormulas[`0:${endDateColIdx}`];
  delete oldFormulas[`fg:0:${endDateColIdx}`];
  delete oldFormulas["0:38"];
  delete oldFormulas["fg:0:38"];
  applyNormalizedCellWrite_(oldScalars, oldFormulas, String(endDateColIdx), "Confirmed", realParent - 1, endDateColIdx, oldJobEndFormatted);
  oldScalars["38"] = oldJobEndFormatted;

  const oldSp = splitEntityFormulasAndNotes({
    entityType: "job",
    record: {
      ...job,
      end_date: oldJobEndFormatted,
      no_end_date: false,
      raw_scalars: oldScalars,
      custom_formulas: oldFormulas,
      cell_notes: prunedOldNotes,
    },
    tabName: "Confirmed",
  });

  const { data: updatedOldJob, error: oldUpdErr } = await supabase
    .from("pulse_jobs")
    .update({
      end_date: oldJobEndFormatted,
      no_end_date: false,
      sheet_child_row_count: Math.max(0, splitOffset - 1),
      raw_scalars: oldScalars,
      custom_formulas: oldFormulas,
      field_formulas: oldSp.fieldFormulas,
      cell_notes: prunedOldNotes,
      field_notes: oldSp.fieldNotes,
      extra_fields: oldExtra,
    })
    .eq("id", job.id)
    .eq("client_id", sbCtx.clientId)
    .select("*")
    .single();
  if (oldUpdErr) throw new Error(`Failed updating old retainer after split: ${oldUpdErr.message}`);

  const [, newSeriesSync] = await Promise.all([
    syncFixedRetainerPeriodsAndSeriesDirect_(supabase, sbCtx, {
      tabName: "Confirmed",
      job: updatedOldJob,
      invoices: oldInvsStaying,
      expenses: oldExpsStaying,
      billingIntervalMonths: intervalMonths,
    }),
    syncFixedRetainerPeriodsAndSeriesDirect_(supabase, sbCtx, {
      tabName: "Confirmed",
      job: insertedNewJob,
      invoices: insertedNewInvs,
      expenses: insertedNewExps,
      billingIntervalMonths: intervalMonths,
    }),
  ]);
  const newSplitSeriesId = newSeriesSync?.seriesId || insertedNewJob?.retainer_series_id || null;

  {
    const { relinkCommissionsForJobTransition, propagateCommissionsForRetainerSplit } = await import("./commissionsService.js");
    // If clearing a source standalone Confirmed job whose invoice was adopted onto child 1 of newJob, relink any commissions first
    if (sourceJobToDelete?.id) {
      await relinkCommissionsForJobTransition({
        supabase,
        clientId: sbCtx.clientId,
        fromJobId: sourceJobToDelete.id,
        fromRetainerSeriesId: sourceJobToDelete.retainer_series_id || null,
        toJobId: insertedNewJob.id,
        toRetainerSeriesId: newSplitSeriesId,
        toTabType: "confirmed",
        clearRetainerSeriesIfAbsent: true,
      }).catch(() => { });
    }
    await propagateCommissionsForRetainerSplit({
      supabase,
      clientId: sbCtx.clientId,
      clientName: sbCtx.clientName || "",
      fromJobId: job.id,
      fromRetainerSeriesId: job.retainer_series_id || null,
      toJobId: insertedNewJob.id,
      toRetainerSeriesId: newSplitSeriesId,
      preSplitElapsedMonths: splitOffset * Math.max(1, Number(intervalMonths) || 1),
      isSingleExtraMonthSplit: false,
    }).catch(() => { });
  }

  // If clearing a source standalone Confirmed job whose invoice was adopted onto child 1 of newJob:
  if (sourceJobToDelete?.id) {
    await deleteJobsAndChildrenDirect_(supabase, sbCtx, "Confirmed", [sourceJobToDelete.id]);
    if (sourceJobToDelete.retainer_series_id) {
      const { count } = await supabase
        .from("pulse_jobs")
        .select("id", { count: "exact", head: true })
        .eq("client_id", sbCtx.clientId)
        .eq("retainer_series_id", sourceJobToDelete.retainer_series_id);
      if ((count || 0) === 0) {
        await supabase
          .from("pulse_retainer_series")
          .delete()
          .eq("client_id", sbCtx.clientId)
          .eq("id", sourceJobToDelete.retainer_series_id);
      }
    }
  }

  // Repack Confirmed layout map cleanly so oldJob + insertedNewJob + following jobs have zero collisions/formulas drift
  await syncPureRetainerJobSemanticFormulasDirect_(supabase, sbCtx, {
    tabName: "Confirmed",
    jobIds: [job.id, insertedNewJob.id],
  });
  const canSurgicalSplitInsert =
    validRealParent !== null && newParentRowNum !== null && Number.isInteger(newParentRowNum) && newParentRowNum >= 3;
  const splitExtraStructOps =
    canSurgicalSplitInsert && sbCtx?.sheetBridgeMode === "live"
      ? [
          {
            tabName: "Confirmed",
            sheetId: 1,
            req: {
              insertDimension: {
                range: {
                  sheetId: 1,
                  dimension: "ROWS",
                  startIndex: newParentRowNum - 1,
                  endIndex: newParentRowNum,
                },
                inheritFromBefore: true,
              },
            },
          },
          {
            tabName: "Confirmed",
            sheetId: 1,
            req: {
              deleteDimensionGroup: {
                range: {
                  sheetId: 1,
                  dimension: "ROWS",
                  startIndex: newParentRowNum - 1,
                  endIndex: newParentRowNum,
                },
              },
            },
          },
          {
            tabName: "Confirmed",
            sheetId: 1,
            req: {
              updateDimensionProperties: {
                range: {
                  sheetId: 1,
                  dimension: "ROWS",
                  startIndex: newParentRowNum - 1,
                  endIndex: newParentRowNum,
                },
                properties: { hiddenByUser: false },
                fields: "hiddenByUser",
              },
            },
          },
        ]
      : null;
  await repackConfirmedAndSyncBridgeSafely_(sbCtx, ["Confirmed"], {
    ...(canSurgicalSplitInsert
      ? { uniformShiftAfterRow: { startRow1: newParentRowNum, delta: 1, excludeJobIds: [insertedNewJob.id] } }
      : {}),
    ...(splitExtraStructOps ? { extraStructuralOps: splitExtraStructOps } : {}),
    bridgeSyncMode: "incremental",
    deferComparisonRecompute: true,
  });

  const { data: finalNewJobRow, error: finalNewErr } = await supabase
    .from("pulse_jobs")
    .select("sheet_row_num")
    .eq("id", insertedNewJob.id)
    .eq("client_id", sbCtx.clientId)
    .maybeSingle();
  if (finalNewErr) throw new Error(`Failed loading split retainer job row: ${finalNewErr.message}`);

  if (singleMonthOnly && hasBeforePeriod && hasAfterPeriod && insertedNewJob?.id) {
    const tailSplitRes = await changeRetainerMonthlyAmountDirect({
      clientSheetId,
      masterSheetId,
      client,
      clientName,
      jobName: newJobName,
      parentRowNum: null,
      changeMonth: nextPeriodMonth,
      changeYear: nextPeriodYear,
      newMonthlyAmount: currentMonthlyRev,
      changeWholeRetainer: false,
      singleMonthOnly: false,
      allowPlacedTargetPeriod,
      jobUuid: insertedNewJob.id,
      retainerSeriesId: insertedNewJob.retainer_series_id || null,
      isAdmin,
    });
    if (!tailSplitRes?.success) return tailSplitRes;
  }

  return {
    handled: true,
    success: true,
    newParentRowNum: parseValidRowNum_(finalNewJobRow?.sheet_row_num ?? newParentRowNum),
    newJobName,
    relabelledRows: relabelCount,
    clientName: sbCtx.clientName,
    masterSheetId: sbCtx.masterSheetId,
  };
}

export async function provisionRetainerChildRowsDirect({
  clientSheetId,
  masterSheetId = "",
  clientName = "",
  jobUuid = null,
  parentRowNum = null,
  client = "",
  jobName = "",
  monthlyRevenue = 0,
  vat = "Yes",
  startDate = "",
  endDate = "",
  invoiceFrequency = "monthly",
  invoiceIntervalMonths = null,
  invoiceSendDay = undefined,
  defaultDaysToPay: overrideDaysToPay = undefined,
  initialInvoices = [],
  initialExpenses = [],
  preserveParentPlaceholderExpenses = false,
  skipCommit = false,
}) {
  if (!clientSheetId) return { handled: false };
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "jobs")) return { handled: false };
  if (masterSheetId && !sbCtx.masterSheetId) sbCtx.masterSheetId = masterSheetId;

  const supabase = getSupabaseAdmin();
  const retMod = await import("./retainers.js");

  const ctx = await loadConfirmedRetainerContextDirect_(supabase, sbCtx, {
    jobUuid,
    parentRowNum,
    client,
    jobName,
  });
  if (!ctx?.job?.id) return { handled: false };

  const { job } = ctx;
  const proj = projectSingleConfirmedRetainerGrid_(ctx, 2);
  const pRow = proj.parentRow;

  const nonFormulaStr_ = (v) => {
    const s = String(v ?? "").trim();
    return s && !s.startsWith("=") ? s : "";
  };

  const effectiveClient = String(pRow[0] || client || job.customer_name || "").trim();
  const effectiveJobName = String(pRow[1] || jobName || job.job_name || "").trim();
  const effectiveMonthlyRev =
    parseFloat(monthlyRevenue) ||
    retMod.retParseMoney(pRow[32]) ||
    Number(job.revenue) ||
    Number(job.jc_job_revenue) ||
    retMod.retParseMoney(pRow[8]) ||
    0;
  const effectiveVat = String(pRow[34] || vat || job.vat_applicable || "Yes").trim() || "Yes";

  let effectiveStartDate = ctx.isJobCosting
    ? nonFormulaStr_(pRow[5]) || nonFormulaStr_(pRow[37]) || nonFormulaStr_(startDate) || nonFormulaStr_(job.jc_start_date) || nonFormulaStr_(job.start_date)
    : nonFormulaStr_(pRow[37]) || nonFormulaStr_(startDate) || nonFormulaStr_(job.start_date);
  let wroteFallbackStart = false;
  if (!retMod.retParseSheetDate(effectiveStartDate)) {
    const fallbackStart = retMod.retParseSheetDate(pRow[3] || job.date_confirmed) || new Date();
    effectiveStartDate = retMod.retFmtDate(fallbackStart);
    wroteFallbackStart = true;
  }

  let effectiveEndDate = ctx.isJobCosting
    ? (job.no_end_date ? NO_END_DATE_SHEET_VALUE : (nonFormulaStr_(pRow[6]) || nonFormulaStr_(pRow[38]) || nonFormulaStr_(endDate) || nonFormulaStr_(job.jc_end_date) || nonFormulaStr_(job.end_date)))
    : (job.no_end_date ? NO_END_DATE_SHEET_VALUE : (nonFormulaStr_(pRow[38]) || nonFormulaStr_(endDate) || nonFormulaStr_(job.end_date)));
  let wroteFallbackEnd = false;
  if (!effectiveEndDate || (!isNoEndDateSentinel(effectiveEndDate) && !retMod.retParseSheetDate(effectiveEndDate))) {
    effectiveEndDate = NO_END_DATE_SHEET_VALUE;
    wroteFallbackEnd = true;
  }

  // Extract real vs placeholder invoices/expenses on parent + existing child rows
  const invsFromParentAndChildren = [];
  const expsFromParentAndChildren = [];
  const allRowsVirtual = [{ rowNum: 2, rowOffset: 0, row: pRow }, ...proj.childRows];

  for (const rItem of allRowsVirtual) {
    for (const base of [41, 48, 55]) {
      const amt = retMod.retParseMoney(rItem.row[base]);
      const ref = String(rItem.row[base + 1] ?? "").trim();
      const sent = String(rItem.row[base + 2] ?? "").trim();
      const days = String(rItem.row[base + 3] ?? "").trim();
      const st = String(rItem.row[base + 4] ?? "").trim();
      const rech = retMod.retParseMoney(rItem.row[base + 5]);
      const cm = String(rItem.row[base + 6] ?? "").trim();
      if (amt !== 0 || ref || sent) {
        if (!isPlaceholderInvoice(ref, st)) {
          invsFromParentAndChildren.push({
            amount: amt,
            invoiceNo: ref,
            ref,
            sentDate: sent,
            daysToPay: days !== "" ? days : 30,
            status: st,
            ofWhichRechgd: rech || "",
            costMonth: cm,
          });
        }
      }
    }
    for (const base of [75, 82, 89]) {
      const desc = String(rItem.row[base] ?? "").trim();
      const amt = retMod.retParseMoney(rItem.row[base + 1]);
      const eVat = String(rItem.row[base + 2] ?? "").trim();
      const dt = String(rItem.row[base + 3] ?? "").trim();
      const dp = String(rItem.row[base + 4] ?? "").trim();
      const st = String(rItem.row[base + 5] ?? "").trim();
      const id = String(rItem.row[base + 6] ?? "").trim();
      if ((desc || amt !== 0 || id) && (!isPlaceholderExpense(id, desc, st) || rItem.rowOffset > 0 || preserveParentPlaceholderExpenses)) {
        expsFromParentAndChildren.push({ desc, amount: amt, vat: eVat, recDate: dt, daysToPay: dp !== "" ? dp : 30, status: st, appId: id });
      }
    }
  }

  const combinedInitialInvoices = [
    ...(Array.isArray(initialInvoices) ? initialInvoices : []),
    ...invsFromParentAndChildren,
  ];
  const seenExpKeys = new Set();
  const combinedInitialExpenses = [];
  for (const exp of [
    ...(Array.isArray(initialExpenses) ? initialExpenses : []),
    ...expsFromParentAndChildren,
  ]) {
    const eId = String(exp?.appId || exp?.transactionId || "").trim().toLowerCase();
    const eDesc = String(exp?.desc || exp?.description || "").trim().toLowerCase();
    const eAmt = retMod.retParseMoney(exp?.amount);
    const eDtObj = retMod.retParseSheetDate(exp?.recDate || exp?.date);
    const eDt = eDtObj ? retMod.retFmtDate(eDtObj) : String(exp?.recDate || exp?.date || "").trim();
    const dedupKey = eId ? `id:${eId}` : `raw:${eDesc}|${eAmt}|${eDt}|${String(exp?.status || "").trim().toLowerCase()}`;
    if (seenExpKeys.has(dedupKey)) continue;
    seenExpKeys.add(dedupKey);
    combinedInitialExpenses.push(exp);
  }

  const tolerances = await getToleranceValues(null, sbCtx.masterSheetId || clientSheetId, {
    clientName: sbCtx.clientName,
    clientId: sbCtx.clientId,
  }).catch(() => null);
  const b51TargetDay = parseInt(tolerances?.retainerInvoiceDay, 10) > 0 ? parseInt(tolerances.retainerInvoiceDay, 10) : 28;
  const baseDefaultDaysToPay = parseNonNegDays_(tolerances?.defaultDaysToPay, 30);
  const defaultDaysToPay =
    overrideDaysToPay !== undefined && overrideDaysToPay !== null && overrideDaysToPay !== ""
      ? parseNonNegDays_(overrideDaysToPay, baseDefaultDaysToPay)
      : baseDefaultDaysToPay;
  const effectiveFreq = invoiceIntervalMonths
    ? invoiceIntervalMonths === 3
      ? "quarterly"
      : invoiceIntervalMonths === 6
        ? "semi-annual"
        : invoiceIntervalMonths === 12
          ? "annual"
          : "monthly"
    : invoiceFrequency;

  const plan = retMod.buildRetainerChildRowsWritePlan({
    parentRowNum: 2,
    client: effectiveClient,
    jobName: effectiveJobName,
    monthlyRevenue: effectiveMonthlyRev,
    vat: effectiveVat,
    startDate: effectiveStartDate,
    endDate: effectiveEndDate,
    invoiceFrequency: effectiveFreq,
    invoiceSendDay,
    b51TargetDay,
    defaultDaysToPay,
    retainerDurationMode: tolerances?.retainerDurationMode || "Raw date rounding",
    initialInvoices: combinedInitialInvoices,
    confirmedTabTitle: "Confirmed",
  });

  if (!plan || plan.rowsToCreate <= 0) {
    if (!skipCommit) {
      await syncJobBridgeLayoutAfterDirectWrite(supabase, sbCtx, { tabName: "Confirmed", jobId: job.id, repackSlots: false });
      await commitDirectRelationalProjectionToEngine_(sbCtx, ["Confirmed"], { deferComparisonRecompute: true });
    }
    const validParentRow =
      job.sheet_row_num !== null && job.sheet_row_num !== undefined && Number.isInteger(Number(job.sheet_row_num)) && Number(job.sheet_row_num) >= 2
        ? Number(job.sheet_row_num)
        : null;
    return {
      handled: true,
      success: true,
      parentRowNum: validParentRow,
      childRowCount: 0,
      clientName: sbCtx.clientName,
      masterSheetId: sbCtx.masterSheetId,
    };
  }

  const extraNeeded = Math.max(0, plan.rowsToCreate - proj.childRows.length);

  const reconcRes = await reconcileAndPersistJobSlotsDirect_({
    sbCtx,
    supabase,
    tabName: "Confirmed",
    job,
    normalizeKind: null,
    extraChildRows: extraNeeded,
    repackSlots: false,
    skipBridgeSync: true,
    skipCommit: true,
    mutateProjectedGridFn: async ({ valuesGrid, formulasGrid, writeCell }) => {
      // Clear invoices & expenses on parent row (offset 0) since multi-row fixed retainers hold slots on children only
      for (const base of [41, 48, 55]) {
        for (let k = 0; k < 7; k++) writeCell(1, base + k, "");
      }
      for (const base of [75, 82, 89]) {
        for (let k = 0; k < 7; k++) writeCell(1, base + k, "");
      }

      if (wroteFallbackStart) writeCell(1, 37, effectiveStartDate);
      if (wroteFallbackEnd) writeCell(1, 38, effectiveEndDate);

      // Clear all previous child slots (including excess rows when switching Monthly -> Quarterly),
      // then apply plan.writeData mapped onto virtual rows 3..2+plan.rowsToCreate
      const maxChildToClear = Math.max(plan.rowsToCreate, proj.childRows.length);
      for (let off = 1; off <= maxChildToClear; off++) {
        const r0 = 1 + off;
        if (valuesGrid[r0]) {
          for (const base of [41, 48, 55, 75, 82, 89]) {
            for (let k = 0; k < 7; k++) writeCell(r0, base + k, "");
          }
        }
      }
      if (valuesGrid.length > 2 + plan.rowsToCreate) {
        valuesGrid.length = 2 + plan.rowsToCreate;
        formulasGrid.length = 2 + plan.rowsToCreate;
      }
      applyA1BatchToVirtualGrid_(valuesGrid, formulasGrid, plan.writeData, "Confirmed");

      // Place expenses onto child rows using 4-tier YM priority
      const expSlotOccupancy = new Map();
      const childYms = (plan.childRowsForUi || []).map((cr, idx) => {
        const d = retMod.retParseSheetDate(cr.invoiceSlots?.[0]?.sentDate);
        return {
          vRowNum: 3 + idx,
          ymVal: d ? d.getFullYear() * 12 + d.getMonth() : null,
        };
      });
      for (const exp of combinedInitialExpenses) {
        const ed = retMod.retParseSheetDate(exp.recDate || exp.date);
        const expYmVal = ed ? ed.getFullYear() * 12 + ed.getMonth() : null;
        let chosenRow = null;
        if (expYmVal !== null) {
          chosenRow = childYms.find((c) => c.ymVal === expYmVal && (expSlotOccupancy.get(c.vRowNum) || 0) < 3) || null;
          if (!chosenRow) {
            const avail = childYms.filter((c) => c.ymVal !== null && (expSlotOccupancy.get(c.vRowNum) || 0) < 3);
            if (avail.length > 0) {
              avail.sort((a, b) => Math.abs(a.ymVal - expYmVal) - Math.abs(b.ymVal - expYmVal));
              chosenRow = avail[0];
            }
          }
        }
        if (!chosenRow) chosenRow = childYms.find((c) => (expSlotOccupancy.get(c.vRowNum) || 0) < 3) || childYms[0];
        if (!chosenRow) continue;

        const curUsed = expSlotOccupancy.get(chosenRow.vRowNum) || 0;
        expSlotOccupancy.set(chosenRow.vRowNum, curUsed + 1);
        const eBase = curUsed === 0 ? 75 : curUsed === 1 ? 82 : 89;
        const r0 = chosenRow.vRowNum - 1;
        const parsedRecDt = retMod.retParseSheetDate(exp.recDate || exp.date);
        const rawDays = exp.days ?? exp.daysToPay;
        const parsedDays = parseInt(String(rawDays ?? "").replace(/[^\d-]/g, ""), 10);
        writeCell(r0, eBase, sanitizeFormulaInput(exp.desc || exp.description || ""));
        writeCell(r0, eBase + 1, retMod.retParseMoney(exp.amount));
        writeCell(r0, eBase + 2, sanitizeFormulaInput(exp.vat || effectiveVat));
        writeCell(r0, eBase + 3, parsedRecDt ? retMod.retFmtDate(parsedRecDt) : (exp.recDate || exp.date || ""));
        writeCell(r0, eBase + 4, !Number.isNaN(parsedDays) && parsedDays >= 0 && parsedDays <= 365 ? parsedDays : defaultDaysToPay);
        writeCell(r0, eBase + 5, sanitizeFormulaInput(canonicalizeExpenseStatus(exp.status || "")));
        writeCell(r0, eBase + 6, sanitizeFormulaInput(exp.appId || exp.transactionId || ""));
      }
      return {};
    },
  });
  if (!reconcRes?.handled) return { handled: false };

  await syncFixedRetainerPeriodsAndSeriesDirect_(supabase, sbCtx, {
    tabName: "Confirmed",
    job: reconcRes.job,
    invoices: reconcRes.persistedInvs,
    expenses: reconcRes.persistedExps,
    billingIntervalMonths: retMod.retDetectIntervalMonths([], effectiveFreq, { monthlyFee: effectiveMonthlyRev }) || 1,
    invoiceSendDay: invoiceSendDay || b51TargetDay,
  });
  await syncJobBridgeLayoutAfterDirectWrite(supabase, sbCtx, { tabName: "Confirmed", jobId: job.id, repackSlots: false });

  const { data: postJob, error: postJobErr } = await supabase
    .from("pulse_jobs")
    .select("sheet_row_num")
    .eq("id", job.id)
    .eq("client_id", sbCtx.clientId)
    .maybeSingle();
  if (postJobErr) throw new Error(`Failed loading provisioned retainer job ${job.id}: ${postJobErr.message}`);
  const postParentRow = parseValidRowNum_(postJob?.sheet_row_num ?? reconcRes.job.sheet_row_num);

  if (!skipCommit) {
    await commitDirectRelationalProjectionToEngine_(sbCtx, ["Confirmed"], { deferComparisonRecompute: true });
  }

  return {
    handled: true,
    success: true,
    parentRowNum: postParentRow,
    childRowCount: plan.rowsToCreate,
    clientName: sbCtx.clientName,
    masterSheetId: sbCtx.masterSheetId,
  };
}

export async function createFixedRetainerJobDirect({
  clientSheetId,
  masterSheetId = "",
  clientName = "",
  client = "",
  jobName = "",
  projectCode = "",
  leadSource = "",
  productLine = "",
  unevenSplit = "",
  dateConfirmed = null,
  monthlyRevenue = 0,
  monthlyDirectCosts = 0,
  rechargedExpenses = 0,
  vat = "No",
  startDate = "",
  endDate = "",
  noEndDate = false,
  invoiceFrequency = "monthly",
  invoiceSendDay = undefined,
  defaultDaysToPay: overrideDaysToPay = undefined,
  initialInvoices = [],
  initialExpenses = [],
  useJobCostingCols = false,
  fixedVariable = undefined,
  contractorCosts = undefined,
  externalCosts = undefined,
  propSuccFeePct = undefined,
  propSuccFeeRec = undefined,
  invNo = undefined,
  addedSource = "manual",
  skipCommit = false,
  deferComparisonRecompute = true,
}) {
  if (!clientSheetId || !client || !jobName) return { handled: false };
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "jobs")) return { handled: false };
  if (masterSheetId && !sbCtx.masterSheetId) sbCtx.masterSheetId = masterSheetId;

  const supabase = getSupabaseAdmin();
  const retMod = await import("./retainers.js");

  const startD = retMod.retParseSheetDate(startDate);
  if (!startD) return { handled: true, success: false, statusCode: 400, error: "Invalid start date" };

  const hasFiniteEnd = endDate && !noEndDate && !isNoEndDateSentinel(endDate);
  let formattedEnd = NO_END_DATE_SHEET_VALUE;
  let endYearInt = 2050;
  if (hasFiniteEnd) {
    const endD = retMod.retParseSheetDate(endDate);
    if (!endD) return { handled: true, success: false, statusCode: 400, error: "Invalid end date" };
    if (endD < startD) return { handled: true, success: false, statusCode: 400, error: "End date cannot be earlier than start date." };
    formattedEnd = retMod.retFmtDate(endD);
    endYearInt = endD.getFullYear();
  }

  const rawSplitInput = sanitizeFormulaInput(unevenSplit || "");
  const needsSplitGuard = Boolean(rawSplitInput && String(rawSplitInput).trim().toLowerCase().startsWith("[split]"));

  const [tabMetaRes, tolerances] = await Promise.all([
    loadRetainerEntityTabMeta_(supabase, sbCtx, "Confirmed", { isJcHint: Boolean(useJobCostingCols), loadKi: needsSplitGuard }),
    getToleranceValues(null, sbCtx.masterSheetId || clientSheetId, {
      clientName: sbCtx.clientName,
      clientId: sbCtx.clientId,
    }).catch(() => null),
  ]);
  if (needsSplitGuard) {
    const d16Val = tabMetaRes.isPureEntity
      ? String(tabMetaRes.tenantKeyInfo?.uneven_split ?? "").trim().toLowerCase()
      : String(tabMetaRes.kiRows?.[15]?.[3] ?? "").trim().toLowerCase();
    if (d16Val !== "yes") {
      return {
        handled: true,
        success: false,
        statusCode: 400,
        error: "Uneven revenue splits are not enabled for this client.",
      };
    }
  }

  let headerRow = tabMetaRes.headerRow || [];
  const isJcHint = Boolean(
    useJobCostingCols ||
    tabMetaRes.isJobCosting ||
    sbCtx?.metadata?.jobCosting
  );
  if (headerRow.length === 0 && isPureRelationalCtx_(sbCtx)) {
    headerRow = buildCanonicalJobTabHeaderRow("Confirmed", { isJobCosting: isJcHint });
  }
  if (headerRow.length === 0) return { handled: false };

  const isJobCosting = Boolean((useJobCostingCols || isJcHint) && isJobCostingStyle({ headers: headerRow }));
  const b51TargetDay = parseInt(tolerances?.retainerInvoiceDay, 10) > 0 ? parseInt(tolerances.retainerInvoiceDay, 10) : 28;
  const baseDefaultDaysToPay = parseNonNegDays_(tolerances?.defaultDaysToPay, 30);
  const defaultDaysToPay =
    overrideDaysToPay !== undefined && overrideDaysToPay !== null && overrideDaysToPay !== ""
      ? parseNonNegDays_(overrideDaysToPay, baseDefaultDaysToPay)
      : baseDefaultDaysToPay;
  const revNum = parseFloat(monthlyRevenue) || 0;
  const dcNum = parseFloat(monthlyDirectCosts) || 0;
  const rechNum = Math.round((parseFloat(rechargedExpenses) || 0) * 100) / 100;

  const plan = retMod.buildRetainerChildRowsWritePlan({
    parentRowNum: 2,
    client,
    jobName,
    monthlyRevenue: revNum,
    vat,
    startDate: retMod.retFmtDate(startD),
    endDate: formattedEnd,
    invoiceFrequency,
    invoiceSendDay,
    b51TargetDay,
    defaultDaysToPay,
    retainerDurationMode: tolerances?.retainerDurationMode || "Raw date rounding",
    initialInvoices,
    confirmedTabTitle: "Confirmed",
  });

  const rowsToCreate = plan?.rowsToCreate || 0;
  const allocatedRows = await allocateSheetRowsAtomic(sbCtx, "confirmed", 1 + rowsToCreate, 2, 500000);
  const newParentRowNum = allocatedRows[0];

  const todayFormatted = toSheetDateFormat(dateConfirmed || new Date());
  const startFormatted = retMod.retFmtDate(startD);

  // Project parent & child rows via parseTabGridToRelationalModel for exact fidelity
  const vGrid = [headerRow];
  const fGrid = [headerRow];
  const wOpts = { preserveFormulaEscape: true };
  writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 0, sanitizeFormulaInput(client), wOpts);
  writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 1, sanitizeFormulaInput(jobName), wOpts);
  if (projectCode) writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 2, sanitizeFormulaInput(projectCode), wOpts);
  writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 3, todayFormatted, wOpts);
  if (leadSource) writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 4, sanitizeFormulaInput(leadSource), wOpts);
  if (rechNum > 0) writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 17, rechNum, wOpts);
  if (rawSplitInput) writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 30, rawSplitInput, wOpts);
  writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 34, sanitizeFormulaInput(vat || "No"), wOpts);
  writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 35, "Retainer", wOpts);
  if (productLine) writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 36, sanitizeFormulaInput(productLine), wOpts);

  let jcFixedVar = "";
  let jcContractor = null;
  let jcExt = null;
  let jcPct = null;
  let jcRec = "";
  let jcInvNo = "";

  if (isJobCosting) {
    writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 32, revNum, wOpts);
    writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 37, startFormatted, wOpts);
    writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 38, formattedEnd, wOpts);
    const hasExplicitContractor =
      (contractorCosts !== undefined && String(contractorCosts).trim() !== "") ||
      (contractorCosts === undefined && dcNum > 0);
    if (hasExplicitContractor) {
      jcContractor = contractorCosts !== undefined ? (parseFloat(contractorCosts) || 0) : dcNum;
      writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 10, jcContractor, wOpts);
    }
    if (externalCosts !== undefined && String(externalCosts).trim() !== "") {
      jcExt = parseFloat(externalCosts) || 0;
      writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 16, jcExt, wOpts);
    }
    const jcFormulas = getJobCostingRowFormulasLetterMap("Confirmed", newParentRowNum, { hasExplicitContractorCosts: hasExplicitContractor });
    for (const [fCol, fStr] of Object.entries(jcFormulas)) {
      writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, colLetterToNum(fCol) - 1, fStr, wOpts);
    }
    vGrid[1][33] = dcNum;
  } else {
    writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 32, revNum, wOpts);
    writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 33, dcNum, wOpts);
    writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 37, startFormatted, wOpts);
    writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 38, formattedEnd, wOpts);
  }

  if (plan?.writeData?.length > 0) {
    applyA1BatchToVirtualGrid_(vGrid, fGrid, plan.writeData, "Confirmed", wOpts);
  }

  // Also map initialExpenses if any (4-tier YM match across created child rows)
  if (Array.isArray(initialExpenses) && initialExpenses.length > 0 && rowsToCreate > 0) {
    const childYms = (plan.childRowsForUi || []).map((cr, idx) => {
      const d = retMod.retParseSheetDate(cr.invoiceSlots?.[0]?.sentDate);
      return { vRowNum: 3 + idx, ymVal: d ? d.getFullYear() * 12 + d.getMonth() : null };
    });
    const occ = new Map();
    for (const exp of initialExpenses) {
      const ed = retMod.retParseSheetDate(exp.recDate || exp.date);
      const eYm = ed ? ed.getFullYear() * 12 + ed.getMonth() : null;
      let target = null;
      if (eYm !== null) {
        target = childYms.find((c) => c.ymVal === eYm && (occ.get(c.vRowNum) || 0) < 3) || null;
        if (!target) {
          const avail = childYms.filter((c) => c.ymVal !== null && (occ.get(c.vRowNum) || 0) < 3);
          if (avail.length > 0) {
            avail.sort((a, b) => Math.abs(a.ymVal - eYm) - Math.abs(b.ymVal - eYm));
            target = avail[0];
          }
        }
      }
      if (!target) target = childYms.find((c) => (occ.get(c.vRowNum) || 0) < 3) || childYms[0];
      if (!target) continue;
      const used = occ.get(target.vRowNum) || 0;
      occ.set(target.vRowNum, used + 1);
      const eBase = used === 0 ? 75 : used === 1 ? 82 : 89;
      const r0 = target.vRowNum - 1;
      const rawDays = exp.days ?? exp.daysToPay;
      const parsedDays = parseInt(String(rawDays ?? "").replace(/[^\d-]/g, ""), 10);
      const finalExpDays = !Number.isNaN(parsedDays) && parsedDays >= 0 && parsedDays <= 365 ? parsedDays : defaultDaysToPay;
      writeVirtualGridCell_(vGrid, fGrid, "Confirmed", r0, eBase, sanitizeFormulaInput(exp.desc || exp.description || ""), wOpts);
      writeVirtualGridCell_(vGrid, fGrid, "Confirmed", r0, eBase + 1, parseFloat(exp.amount) || 0, wOpts);
      writeVirtualGridCell_(vGrid, fGrid, "Confirmed", r0, eBase + 2, sanitizeFormulaInput(exp.vat || vat || "No"), wOpts);
      writeVirtualGridCell_(vGrid, fGrid, "Confirmed", r0, eBase + 3, toSheetDateFormat(exp.recDate || exp.date), wOpts);
      writeVirtualGridCell_(vGrid, fGrid, "Confirmed", r0, eBase + 4, finalExpDays, wOpts);
      writeVirtualGridCell_(vGrid, fGrid, "Confirmed", r0, eBase + 5, sanitizeFormulaInput(canonicalizeExpenseStatus(exp.status || "")), wOpts);
      writeVirtualGridCell_(vGrid, fGrid, "Confirmed", r0, eBase + 6, sanitizeFormulaInput(exp.appId || exp.transactionId || ""), wOpts);
    }
  }

  const parsed = parseTabGridToRelationalModel({
    clientId: sbCtx.clientId,
    clientName: sbCtx.clientName,
    tabName: "Confirmed",
    valuesGrid: vGrid,
    formulasGrid: fGrid,
    notesGrid: {},
  });
  const pj = parsed?.jobs?.[0];
  if (!pj) throw new Error("Failed parsing new fixed retainer job model.");

  const safeFixedAddedSource = ALLOWED_JOB_ADDED_SOURCES.has(String(addedSource || "").trim().toLowerCase())
    ? String(addedSource).trim().toLowerCase()
    : "manual";
  const fixedAddedMeta = buildJobAddedMeta(safeFixedAddedSource);

  const jobSplit = splitEntityFormulasAndNotes({ entityType: "job", record: pj, tabName: "Confirmed" });
  const { data: insertedJob, error: insJobErr } = await supabase
    .from("pulse_jobs")
    .insert({
      client_id: sbCtx.clientId,
      client_name: sbCtx.clientName,
      tab_type: "confirmed",
      retainer_series_id: null,
      retainer_period_ym: parseYmKeyFromDateObj_(startD),
      sort_order: newParentRowNum,
      sheet_row_num: newParentRowNum,
      sheet_child_row_count: rowsToCreate,
      customer_name: pj.customer_name || sanitizeFormulaInput(String(client).trim()),
      job_name: pj.job_name || sanitizeFormulaInput(String(jobName).trim()),
      project_code: pj.project_code || (projectCode ? sanitizeFormulaInput(String(projectCode).trim()) : ""),
      lead_owner: "",
      date_confirmed: pj.date_confirmed || todayFormatted,
      lead_source: pj.lead_source || (leadSource ? sanitizeFormulaInput(String(leadSource).trim()) : ""),
      uneven_split: String(rawSplitInput || pj.uneven_split || "").trim(),
      revenue: revNum,
      direct_costs: dcNum,
      recharged_expenses: rechNum,
      vat_applicable: pj.vat_applicable || sanitizeFormulaInput(vat || "No"),
      job_type: "Retainer",
      product_line: pj.product_line || (productLine ? sanitizeFormulaInput(String(productLine).trim()) : ""),
      start_date: startFormatted,
      end_date: formattedEnd,
      no_end_date: !hasFiniteEnd || endYearInt >= 2035 || isNoEndDateSentinel(formattedEnd),
      likelihood_pct: pj.likelihood_pct ?? null,
      copied_to_confirmed: "",
      is_job_costing: isJobCosting,
      jc_start_date: "",
      jc_end_date: "",
      jc_fixed_variable: "",
      jc_job_revenue: null,
      jc_contractor_costs: jcContractor,
      jc_external_costs: jcExt,
      jc_prop_succ_fee_pct: null,
      jc_prop_succ_fee_rec: "",
      jc_inv_no: "",
      raw_scalars: pj.raw_scalars || {},
      custom_formulas: pj.custom_formulas || {},
      field_formulas: jobSplit.fieldFormulas,
      extra_fields: { ...(pj.extra_fields || {}), _addedMeta: fixedAddedMeta },
      cell_notes: {},
      field_notes: jobSplit.fieldNotes,
    })
    .select("*")
    .single();
  if (insJobErr) throw new Error(`Failed inserting fixed retainer job: ${insJobErr.message}`);

  const { invFkByRef, expFkByExtId } = await resolveSlotFkMapsDirect_(supabase, sbCtx.clientId, {
    invoiceRefs: (pj.invoices || []).filter((i) => !i.is_placeholder && i.invoice_ref).map((i) => i.invoice_ref),
    expenseIds: (pj.expenses || []).filter((e) => !e.is_placeholder && e.external_app_id).map((e) => e.external_app_id),
  });

  const invPayloads = (pj.invoices || []).map((inv, idx) => {
    const sp = splitEntityFormulasAndNotes({ entityType: "job_invoice", record: inv, tabName: "Confirmed" });
    const rl = String(inv.invoice_ref || "").trim().toLowerCase();
    return {
      job_id: insertedJob.id,
      client_id: sbCtx.clientId,
      client_name: sbCtx.clientName,
      accounting_invoice_id: !inv.is_placeholder && rl ? (invFkByRef.get(rl) || null) : null,
      row_offset: inv.row_offset,
      slot_index: inv.slot_index,
      slot_order: inv.slot_order ?? idx,
      amount: inv.amount ?? 0,
      of_which_recharged: inv.of_which_recharged ?? 0,
      invoice_ref: inv.invoice_ref || "",
      send_date: inv.send_date || "",
      days_to_pay: inv.days_to_pay ?? defaultDaysToPay,
      status: inv.status || "",
      cost_month: inv.cost_month || "",
      description: "",
      is_placeholder: Boolean(inv.is_placeholder),
      raw_cells: inv.raw_cells || [],
      custom_formulas: inv.custom_formulas || {},
      field_formulas: sp.fieldFormulas,
      cell_notes: {},
      field_notes: sp.fieldNotes,
    };
  });
  let persistedInvs = [];
  if (invPayloads.length > 0) {
    const { data, error } = await supabase.from("pulse_job_invoices").insert(invPayloads).select("*");
    if (error) throw new Error(`Failed inserting fixed retainer invoices: ${error.message}`);
    persistedInvs = data || [];
  }

  const expPayloads = (pj.expenses || []).map((exp, idx) => {
    const sp = splitEntityFormulasAndNotes({ entityType: "job_expense", record: exp, tabName: "Confirmed" });
    const el = String(exp.external_app_id || "").trim().toLowerCase();
    return {
      job_id: insertedJob.id,
      client_id: sbCtx.clientId,
      client_name: sbCtx.clientName,
      accounting_direct_cost_id: !exp.is_placeholder && el ? (expFkByExtId.get(el) || null) : null,
      row_offset: exp.row_offset,
      slot_index: exp.slot_index,
      slot_order: exp.slot_order ?? idx,
      description: exp.description || "",
      amount: exp.amount ?? 0,
      vat_applicable: exp.vat_applicable || "",
      received_date: exp.received_date || "",
      days_to_pay: exp.days_to_pay ?? defaultDaysToPay,
      status: exp.status || "",
      external_app_id: exp.external_app_id || "",
      is_placeholder: Boolean(exp.is_placeholder),
      raw_cells: exp.raw_cells || [],
      custom_formulas: exp.custom_formulas || {},
      field_formulas: sp.fieldFormulas,
      cell_notes: {},
      field_notes: sp.fieldNotes,
    };
  });
  let persistedExps = [];
  if (expPayloads.length > 0) {
    const { data, error } = await supabase.from("pulse_job_expenses").insert(expPayloads).select("*");
    if (error) throw new Error(`Failed inserting fixed retainer expenses: ${error.message}`);
    persistedExps = data || [];
  }

  const intervalMonths =
    retMod.retDetectIntervalMonths([], invoiceFrequency, { monthlyFee: revNum }) || 1;
  await syncFixedRetainerPeriodsAndSeriesDirect_(supabase, sbCtx, {
    tabName: "Confirmed",
    job: insertedJob,
    invoices: persistedInvs,
    expenses: persistedExps,
    billingIntervalMonths: intervalMonths,
    invoiceSendDay: invoiceSendDay || b51TargetDay,
  });
  await syncPureRetainerJobSemanticFormulasDirect_(supabase, sbCtx, {
    tabName: "Confirmed",
    jobIds: [insertedJob.id],
    tenantKeyInfo: tabMetaRes.isPureEntity ? tabMetaRes.tenantKeyInfo : null,
  });
  await syncJobBridgeLayoutAfterDirectWrite(supabase, sbCtx, { tabName: "Confirmed", jobId: insertedJob.id, repackSlots: false });
  if (!skipCommit) {
    await commitDirectRelationalProjectionToEngine_(sbCtx, ["Confirmed"], { deferComparisonRecompute });
  }

  // Re-map childRowsForUi real row numbers cleanly relative to final newParentRowNum
  const childRowsForUi = (plan?.childRowsForUi || []).map((cr, idx) => ({
    ...cr,
    rowNum: newParentRowNum + 1 + idx,
  }));

  return {
    handled: true,
    success: true,
    parentRowNum: newParentRowNum,
    jobUuid: insertedJob.id,
    childRowCount: rowsToCreate,
    backgroundProvisioning: false,
    childRowsForUi,
    clientName: sbCtx.clientName,
    masterSheetId: sbCtx.masterSheetId,
  };
}

export async function computeRetainerAlertResolutionDirect({
  clientSheetId = "",
  clientName = "",
  client = "",
  jobName = "",
  parentRowNum = null,
  resolutionType,
  lastInvoiceDate = "",
  possibleMatchSentDate = "",
  possibleMatchAmount = 0,
  possibleMatchInvoiceNo = "",
  possibleMatchConfirmedRow = null,
  jobUuid = null,
  retainerSeriesId = null,
  retainerPeriodId = null,
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "jobs")) return { handled: false };

  const retMod = await import("./retainers.js");

  const bundle = await preloadClientRelationalJobsBundle(sbCtx, { includeConfirmed: true, includePipeline: true });
  if (!bundle) return { handled: false };
  const rows = resolveStage2WriteMode_(sbCtx) === "pure_entity"
    ? buildCompatRowArrayFromTypedRecords(buildTypedJobReadRecordsFromBundle(bundle, "Confirmed"))
    : (buildRelationalFormattedTabRowsFromBundle(bundle, "Confirmed")?.rows || []);
  if (rows.length === 0) return { handled: false };

  const findPlacedRowForJobId_ = (jId) => {
    if (!jId || !bundle.relLookup?.jobsByTabAndRow) return null;
    for (const [k, j] of bundle.relLookup.jobsByTabAndRow.entries()) {
      if (k.startsWith("confirmed:") && j?.id === jId) {
        const rn = parseInt(k.slice("confirmed:".length), 10);
        if (Number.isInteger(rn) && rn >= 2) return rn;
      }
    }
    return null;
  };

  let effectiveParentRow = parentRowNum ? parseInt(parentRowNum, 10) : null;
  let matchedRelJob = null;
  if (jobUuid) {
    matchedRelJob = bundle.relLookup?.jobsByUuid?.get(jobUuid) || (bundle.jobsByTab?.Confirmed || []).find((j) => j.id === jobUuid) || null;
  } else if (retainerPeriodId && bundle.retainerPeriodsByJobId) {
    for (const [jId, pList] of bundle.retainerPeriodsByJobId.entries()) {
      if ((pList || []).some((p) => p.id === retainerPeriodId)) {
        matchedRelJob = bundle.relLookup?.jobsByUuid?.get(jId) || (bundle.jobsByTab?.Confirmed || []).find((j) => j.id === jId) || null;
        break;
      }
    }
  } else if (!effectiveParentRow && retainerSeriesId) {
    matchedRelJob = (bundle.jobsByTab?.Confirmed || []).find((j) => j.retainer_series_id === retainerSeriesId) || null;
  }
  if (matchedRelJob?.id) {
    effectiveParentRow = findPlacedRowForJobId_(matchedRelJob.id) || parseValidRowNum_(matchedRelJob.sheet_row_num) || effectiveParentRow;
  }

  const matched = retMod.resolveRetainerParentRow_(
    rows,
    effectiveParentRow,
    client || matchedRelJob?.customer_name || "",
    jobName || matchedRelJob?.job_name || ""
  );
  if (!matched) {
    return { handled: true, success: false, statusCode: 400, error: "Could not find this retainer on Confirmed tab." };
  }

  const resolvedParentRowNum = matched.rowNum;
  const parentRow = matched.row;
  if (!matchedRelJob) {
    matchedRelJob = bundle.relLookup?.jobsByTabAndRow?.get(`confirmed:${resolvedParentRowNum}`) || null;
  }
  const isJobCosting = Boolean(matchedRelJob?.is_job_costing) || isJobCostingStyle({ headers: rows[0] || [] });
  const effectiveClient = String(parentRow[0] || client || "").trim();
  const effectiveJobName = String(parentRow[1] || jobName || "").trim();
  const revenue = safeMoneyCell_(retMod, parentRow, 32, 8, isJobCosting);
  const startDate = safeDateCell_(retMod, parentRow, 37, 5, isJobCosting);

  const childRows = [];
  let cj = resolvedParentRowNum;
  while (cj < rows.length) {
    const next = rows[cj];
    if (!next) break;
    if (
      String(next[0] || "").trim() === effectiveClient &&
      String(next[1] || "").trim() === effectiveJobName &&
      !String(next[32] ?? "").trim() &&
      !String(next[17] ?? "").trim() &&
      !String(next[37] ?? "").trim()
    ) {
      childRows.push({ rowNum: cj + 1, row: next });
      cj++;
    } else break;
  }

  const parentInvDate = retMod.retParseSheetDate(parentRow[43]);
  const childDates = childRows.map((cr) => retMod.retParseSheetDate(cr.row[43])).filter(Boolean);
  const allInvoiceDates = (parentInvDate ? [parentInvDate] : []).concat(childDates);
  const childAmounts = childRows
    .map((cr) => Math.max(0, retMod.retParseMoney(cr.row[41]) - retMod.retParseMoney(cr.row[46])))
    .filter((a) => a > 0);
  const intervalMonths = retMod.retDetectIntervalMonths(allInvoiceDates, parentRow[35], { monthlyFee: revenue, childAmounts }) || 1;
  const invoiceTimingOffset = retMod.retDetectInvoiceTimingOffset_(allInvoiceDates, startDate, intervalMonths);
  const timingMonthAdjust = invoiceTimingOffset === "before" ? 1 : invoiceTimingOffset === "after" ? -1 : 0;

  let sheetLastSent = null;
  for (const rItem of [{ row: parentRow }, ...childRows]) {
    for (const sc of retMod.RET_INV_SLOTS) {
      const ref = String(rItem.row[sc.ref] ?? "").trim();
      const st = String(rItem.row[sc.status] ?? "").trim().toLowerCase();
      if (ref && !isPlaceholderInvoice(ref) && (st.includes("sent") || st.includes("paid"))) {
        const d = retMod.retParseSheetDate(rItem.row[sc.sent]);
        if (d && (!sheetLastSent || d > sheetLastSent)) sheetLastSent = d;
      }
    }
  }
  const effectiveLastSent = sheetLastSent || retMod.retParseSheetDate(lastInvoiceDate);
  const shortMonthNames = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

  if (resolutionType === "end") {
    if (!effectiveLastSent) {
      return { handled: true, success: false, statusCode: 400, error: "Could not determine the last invoice date for this retainer." };
    }
    const lastInvPeriodStartVal = effectiveLastSent.getFullYear() * 12 + effectiveLastSent.getMonth() + timingMonthAdjust;
    const periodEndMonthVal = lastInvPeriodStartVal + intervalMonths - 1;
    const pEndYear = Math.floor(periodEndMonthVal / 12);
    const pEndMonth0 = ((periodEndMonthVal % 12) + 12) % 12;
    const computedEnd = new Date(pEndYear, pEndMonth0 + 1, 0);
    const pStartYear = Math.floor(lastInvPeriodStartVal / 12);
    const pStartMonth0 = ((lastInvPeriodStartVal % 12) + 12) % 12;

    return {
      handled: true,
      success: true,
      resolutionType: "end",
      computedEndDate: retMod.retFmtDate(computedEnd),
      computedEndDateLabel: `${computedEnd.getDate()}-${shortMonthNames[pEndMonth0]}-${pEndYear}`,
      coveredPeriodLabel:
        intervalMonths > 1
          ? `${shortMonthNames[pStartMonth0]} ${pStartYear} to ${shortMonthNames[pEndMonth0]} ${pEndYear}`
          : `${shortMonthNames[pEndMonth0]} ${pEndYear}`,
      lastInvoiceSentDate: retMod.retFmtDate(effectiveLastSent),
    };
  }

  if (resolutionType === "changeAmount") {
    const matchSent = retMod.retParseSheetDate(possibleMatchSentDate);
    if (!matchSent) {
      return { handled: true, success: false, statusCode: 400, error: "Could not parse the detected invoice sent date." };
    }
    const newPerInvoice = parseFloat(possibleMatchAmount);
    if (Number.isNaN(newPerInvoice) || newPerInvoice <= 0) {
      return { handled: true, success: false, statusCode: 400, error: "Invalid matched invoice amount." };
    }
    const changePeriodMonthVal = matchSent.getFullYear() * 12 + matchSent.getMonth() + timingMonthAdjust;
    const changeYear = Math.floor(changePeriodMonthVal / 12);
    const changeMonth = ((changePeriodMonthVal % 12) + 12) % 12;
    const newMonthlyAmount = Math.round((newPerInvoice / intervalMonths) * 100) / 100;

    let sourceRowInfo = null;
    if (possibleMatchConfirmedRow) {
      const srcRowNum = parseInt(possibleMatchConfirmedRow, 10);
      const srcRow = srcRowNum > 0 && rows[srcRowNum - 1] ? rows[srcRowNum - 1] : null;
      if (srcRow) {
        const slotDefs = [
          { amt: 41, ref: 42, sent: 43, days: 44, status: 45 },
          { amt: 48, ref: 49, sent: 50, days: 51, status: 52 },
          { amt: 55, ref: 56, sent: 57, days: 58, status: 59 },
        ];
        const matchedSlot = slotDefs.find(
          (s) => stripSheetTextEscape(srcRow[s.ref] || "") === stripSheetTextEscape(possibleMatchInvoiceNo || "")
        );
        if (matchedSlot) {
          let srcChildCount = 0;
          let sc = srcRowNum;
          while (sc < rows.length) {
            const n = rows[sc];
            if (
              n &&
              String(n[0] || "").trim() === String(srcRow[0] || "").trim() &&
              String(n[1] || "").trim() === String(srcRow[1] || "").trim() &&
              !String(n[32] ?? "").trim() &&
              !String(n[37] ?? "").trim()
            ) {
              srcChildCount++;
              sc++;
            } else break;
          }
          sourceRowInfo = {
            confirmedRow: srcRowNum,
            client: String(srcRow[0] || "").trim(),
            jobName: String(srcRow[1] || "").trim(),
            ref: stripSheetTextEscape(srcRow[matchedSlot.ref] || ""),
            sentDate: String(srcRow[matchedSlot.sent] || "").trim(),
            daysToPay: String(srcRow[matchedSlot.days] ?? "").trim(),
            status: String(srcRow[matchedSlot.status] || "").trim(),
            totalRowsToClear: 1 + srcChildCount,
          };
        }
      }
    }

    return {
      handled: true,
      success: true,
      resolutionType: "changeAmount",
      changeMonth,
      changeYear,
      changeMonthLabel: `${shortMonthNames[changeMonth]} ${changeYear}`,
      newMonthlyAmount,
      newPerInvoiceAmount: newPerInvoice,
      intervalMonths,
      sourceInvoiceRef: stripSheetTextEscape(possibleMatchInvoiceNo || ""),
      sourceInvoiceSentDate: possibleMatchSentDate || "",
      sourceRowInfo,
    };
  }

  return { handled: true, success: false, statusCode: 400, error: "Invalid resolutionType" };
}

export async function computeRetainerSplitInvoicePreviewDirect({
  clientSheetId = "",
  clientName = "",
  client = "",
  jobName = "",
  parentRowNum = null,
  lastInvoiceDate = "",
  possibleMatchSentDate = "",
  possibleMatchAmount = 0,
  possibleMatchInvoiceNo = "",
  possibleMatchVatAmount = 0,
  possibleMatchStatus = "",
  possibleMatchConfirmedRow = null,
  jobUuid = null,
  retainerSeriesId = null,
  retainerPeriodId = null,
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "jobs")) return { handled: false };

  const retMod = await import("./retainers.js");
  const bundle = await preloadClientRelationalJobsBundle(sbCtx, { includeConfirmed: true, includePipeline: true });
  if (!bundle) return { handled: false };
  const rows = resolveStage2WriteMode_(sbCtx) === "pure_entity"
    ? buildCompatRowArrayFromTypedRecords(buildTypedJobReadRecordsFromBundle(bundle, "Confirmed"))
    : (buildRelationalFormattedTabRowsFromBundle(bundle, "Confirmed")?.rows || []);
  if (rows.length === 0) return { handled: false };

  const findPlacedRowForJobId_ = (jId) => {
    if (!jId || !bundle.relLookup?.jobsByTabAndRow) return null;
    for (const [k, j] of bundle.relLookup.jobsByTabAndRow.entries()) {
      if (k.startsWith("confirmed:") && j?.id === jId) {
        const rn = parseInt(k.slice("confirmed:".length), 10);
        if (Number.isInteger(rn) && rn >= 2) return rn;
      }
    }
    return null;
  };

  let effectiveParentRow = parentRowNum ? parseInt(parentRowNum, 10) : null;
  let matchedRelJob = null;
  if (jobUuid) {
    matchedRelJob = bundle.relLookup?.jobsByUuid?.get(jobUuid) || (bundle.jobsByTab?.Confirmed || []).find((j) => j.id === jobUuid) || null;
  } else if (retainerPeriodId && bundle.retainerPeriodsByJobId) {
    for (const [jId, pList] of bundle.retainerPeriodsByJobId.entries()) {
      if ((pList || []).some((p) => p.id === retainerPeriodId)) {
        matchedRelJob = bundle.relLookup?.jobsByUuid?.get(jId) || (bundle.jobsByTab?.Confirmed || []).find((j) => j.id === jId) || null;
        break;
      }
    }
  } else if (!effectiveParentRow && retainerSeriesId) {
    matchedRelJob = (bundle.jobsByTab?.Confirmed || []).find((j) => j.retainer_series_id === retainerSeriesId) || null;
  }
  if (matchedRelJob?.id) {
    effectiveParentRow = findPlacedRowForJobId_(matchedRelJob.id) || parseValidRowNum_(matchedRelJob.sheet_row_num) || effectiveParentRow;
  }

  const matched = retMod.resolveRetainerParentRow_(
    rows,
    effectiveParentRow,
    client || matchedRelJob?.customer_name || "",
    jobName || matchedRelJob?.job_name || ""
  );
  if (!matched) {
    return { handled: true, success: false, statusCode: 400, error: "Could not find this retainer on Confirmed tab." };
  }

  const resolvedParentRowNum = matched.rowNum;
  const parentRow = matched.row;
  if (!matchedRelJob) {
    matchedRelJob = bundle.relLookup?.jobsByTabAndRow?.get(`confirmed:${resolvedParentRowNum}`) || null;
  }
  const isJobCosting = Boolean(matchedRelJob?.is_job_costing) || isJobCostingStyle({ headers: rows[0] || [] });
  const effectiveClient = String(parentRow[0] || client || "").trim();
  const effectiveJobName = String(parentRow[1] || jobName || "").trim();
  const monthlyRevenue = safeMoneyCell_(retMod, parentRow, 32, 8, isJobCosting);

  const childRows = [];
  let cj = resolvedParentRowNum;
  while (cj < rows.length) {
    const next = rows[cj];
    if (!next) break;
    if (
      String(next[0] || "").trim() === effectiveClient &&
      String(next[1] || "").trim() === effectiveJobName &&
      !String(next[32] ?? "").trim() &&
      !String(next[17] ?? "").trim() &&
      !String(next[37] ?? "").trim()
    ) {
      childRows.push({ rowNum: cj + 1, row: next });
      cj++;
    } else break;
  }

  let sheetLastSent = null;
  for (const rItem of [{ row: parentRow }, ...childRows]) {
    for (const sc of retMod.RET_INV_SLOTS) {
      const ref = String(rItem.row[sc.ref] ?? "").trim();
      const st = String(rItem.row[sc.status] ?? "").trim().toLowerCase();
      if (ref && !isPlaceholderInvoice(ref) && (st.includes("sent") || st.includes("paid"))) {
        const d = retMod.retParseSheetDate(rItem.row[sc.sent]);
        if (d && (!sheetLastSent || d > sheetLastSent)) sheetLastSent = d;
      }
    }
  }
  const effectiveLastSent = sheetLastSent || retMod.retParseSheetDate(lastInvoiceDate);
  const altSent = retMod.retParseSheetDate(possibleMatchSentDate);
  const altAmt = parseFloat(possibleMatchAmount);
  if (!effectiveLastSent || !altSent || Number.isNaN(altAmt)) {
    return { handled: true, success: false, statusCode: 400, error: "Could not parse the invoice dates or amount." };
  }

  const missingRow = childRows
    .map((cr) => ({ ...cr, invDate: retMod.retParseSheetDate(cr.row[43]) }))
    .filter((cr) => cr.invDate && cr.invDate.getTime() > effectiveLastSent.getTime())
    .sort((a, b) => a.invDate.getTime() - b.invDate.getTime())[0];
  if (!missingRow) {
    return { handled: true, success: false, statusCode: 400, error: "Could not find the expected missing retainer child row after the last invoice date." };
  }

  const standardMonthlyAmount = monthlyRevenue;
  const difference = Math.round((altAmt - standardMonthlyAmount) * 100) / 100;
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const missingDate = missingRow.invDate;
  const missingYear = missingDate ? missingDate.getFullYear() : altSent.getFullYear();
  const missingMonth = missingDate ? missingDate.getMonth() : altSent.getMonth();
  const extraJobName = `${months[altSent.getMonth()]} ${String(altSent.getFullYear()).slice(-2)} retainer extra revenue`;

  let existingJobInfo = null;
  if (possibleMatchConfirmedRow) {
    const srcRowNum = parseInt(possibleMatchConfirmedRow, 10);
    const srcRow = srcRowNum > 0 && rows[srcRowNum - 1] ? rows[srcRowNum - 1] : null;
    if (srcRow) {
      const rawRev = String(srcRow[32] || "").trim();
      const revDisplay = rawRev && !rawRev.startsWith("=") ? rawRev : String(srcRow[8] || "").trim();
      existingJobInfo = {
        confirmedRow: srcRowNum,
        client: String(srcRow[0] || "").trim(),
        jobName: String(srcRow[1] || "").trim(),
        currentRevenue: revDisplay,
      };
    }
  }

  return {
    handled: true,
    success: true,
    missingRowNum: missingRow.rowNum,
    missingRowPeriodLabel: `${months[missingMonth]} ${missingYear}`,
    standardMonthlyAmount,
    altAmount: altAmt,
    altSentDate: possibleMatchSentDate,
    altInvoiceNo: stripSheetTextEscape(possibleMatchInvoiceNo || ""),
    altStatus: possibleMatchStatus || "",
    vatAmount: parseFloat(possibleMatchVatAmount) || 0,
    difference,
    extraJobName,
    extraJobMonth: altSent.getMonth(),
    extraJobYear: altSent.getFullYear(),
    existingJobInfo,
    currentParentRecharged: retMod.retParseMoney(parentRow[17]),
    defaultCostMonth: `${months[altSent.getMonth()]}-${String(altSent.getFullYear()).slice(-2)}`,
  };
}

export async function applyRetainerSplitInvoiceDirect({
  clientSheetId,
  masterSheetId = "",
  client = "",
  clientName = "",
  jobName = "",
  parentRowNum = null,
  missingRowNum = null,
  standardMonthlyAmount = 0,
  altAmount = 0,
  altSentDate = "",
  altInvoiceNo = "",
  altStatus = "",
  vatAmount = 0,
  difference,
  extraJobName = "",
  extraJobMonth,
  extraJobYear,
  existingConfirmedRow = null,
  splitMode = "extra_revenue",
  costMonth = "",
  jobUuid = null,
  retainerSeriesId = null,
  retainerPeriodId = null,
}) {
  const parsedMissingRow = missingRowNum !== null && missingRowNum !== undefined && missingRowNum !== "" ? parseInt(missingRowNum, 10) : null;
  if (!clientSheetId || difference === undefined) {
    return { handled: false };
  }
  if (parsedMissingRow !== null && (Number.isNaN(parsedMissingRow) || parsedMissingRow < 2 || parsedMissingRow > 1000000)) {
    return { handled: true, success: false, statusCode: 400, error: "Invalid missingRowNum parameter." };
  }
  if (!jobUuid && !retainerSeriesId && !retainerPeriodId && (!jobName || !parentRowNum || !parsedMissingRow)) {
    return { handled: false };
  }
  const parsedExistingRow = existingConfirmedRow ? parseInt(existingConfirmedRow, 10) : null;
  if (existingConfirmedRow && (Number.isNaN(parsedExistingRow) || parsedExistingRow < 2 || parsedExistingRow > 1000000)) {
    return { handled: true, success: false, statusCode: 400, error: "Invalid existingConfirmedRow" };
  }

  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "jobs")) return { handled: false };
  if (masterSheetId && !sbCtx.masterSheetId) sbCtx.masterSheetId = masterSheetId;

  const supabase = getSupabaseAdmin();
  const retMod = await import("./retainers.js");

  const ctx = await loadConfirmedRetainerContextDirect_(supabase, sbCtx, {
    jobUuid,
    retainerSeriesId,
    retainerPeriodId,
    parentRowNum,
    client,
    jobName,
  });
  if (!ctx?.job?.id) return { handled: false };

  const { job } = ctx;
  const validRealParent = parseValidRowNum_(job.sheet_row_num);
  const effParentRow = validRealParent ?? parseValidRowNum_(parentRowNum) ?? 2;

  let targetOffset = null;
  if (parsedMissingRow !== null) {
    if (parsedMissingRow <= effParentRow) {
      return { handled: true, success: false, statusCode: 400, error: "Missing row must be below the parent row." };
    }
    targetOffset = parsedMissingRow - effParentRow;
  } else if (retainerPeriodId) {
    const matchedPeriod = (ctx.periods || []).find((p) => p.id === retainerPeriodId);
    if (matchedPeriod) {
      targetOffset = Number(matchedPeriod.period_index) + 1;
    }
  }
  if (!targetOffset || targetOffset < 1) {
    return { handled: false };
  }

  const tolerances = await getToleranceValues(null, sbCtx.masterSheetId || clientSheetId, {
    clientName: sbCtx.clientName,
    clientId: sbCtx.clientId,
  }).catch(() => null);
  const defaultDaysToPay = parseNonNegDays_(tolerances?.defaultDaysToPay, 30);

  const effClient = String(job.customer_name || client || "").trim();
  const parsedAltSentDate = retMod.retParseSheetDate(altSentDate);
  const diffNum = Math.round((parseFloat(difference) || 0) * 100) / 100;
  const standardMonthlyNum = parseFloat(standardMonthlyAmount) || 0;
  const cleanRef = stripSheetTextEscape(altInvoiceNo || "");
  const cleanStatus = sanitizeFormulaInput(canonicalizeInvoiceStatus(altStatus || "") || altStatus || "");
  const formattedSent = parsedAltSentDate ? retMod.retFmtDate(parsedAltSentDate) : null;

  // Mode 1: Recharged expense
  if (splitMode === "recharged_expense" && diffNum > 0) {
    const fullInvoiceAmt = Math.round((parseFloat(altAmount) || standardMonthlyNum + diffNum) * 100) / 100;
    const cleanCostMonth = String(costMonth || "").trim();

    const reconcRes = await reconcileAndPersistJobSlotsDirect_({
      sbCtx,
      supabase,
      tabName: "Confirmed",
      job,
      normalizeKind: null,
      extraChildRows: Math.max(0, targetOffset - Math.max(0, Number(job.sheet_child_row_count) || 0)),
      repackSlots: false,
      skipBridgeSync: true,
      skipCommit: true,
      mutateProjectedGridFn: async ({ valuesGrid, writeCell }) => {
        const vRowIdx0 = 1 + targetOffset;
        const curParentRech = retMod.retParseMoney(valuesGrid[1]?.[17]);
        const updatedParentRech = Math.round((curParentRech + diffNum) * 100) / 100;
        writeCell(1, 17, updatedParentRech);
        writeCell(vRowIdx0, 41, fullInvoiceAmt);
        writeCell(vRowIdx0, 42, cleanRef);
        if (formattedSent) writeCell(vRowIdx0, 43, formattedSent);
        writeCell(vRowIdx0, 44, defaultDaysToPay);
        writeCell(vRowIdx0, 45, cleanStatus);
        writeCell(vRowIdx0, 46, diffNum);
        if (cleanCostMonth) writeCell(vRowIdx0, 47, sanitizeFormulaInput(cleanCostMonth));
        return {};
      },
    });
    if (!reconcRes?.handled) return { handled: false };

    await syncFixedRetainerPeriodsAndSeriesDirect_(supabase, sbCtx, {
      tabName: "Confirmed",
      job: reconcRes.job,
      invoices: reconcRes.persistedInvs,
      expenses: reconcRes.persistedExps,
    });
    await syncJobBridgeLayoutAfterDirectWrite(supabase, sbCtx, { tabName: "Confirmed", jobId: job.id, repackSlots: false });
    await commitDirectRelationalProjectionToEngine_(sbCtx, ["Confirmed"], { deferComparisonRecompute: true });

    return {
      handled: true,
      success: true,
      mode: "recharged_expense",
      parentRowNum: validRealParent,
      missingRowNum: validRealParent !== null ? validRealParent + targetOffset : parsedMissingRow,
      clientName: sbCtx.clientName,
      masterSheetId: sbCtx.masterSheetId,
      effClient,
      effJobName: job.job_name || jobName,
    };
  }

  // Mode 2 & Mode 3: Extra Revenue (record monthly fee on missing child row + update/create standalone Retainer row)
  let preResolvedExJob = null;
  if (parsedExistingRow) {
    const { data: exJobByRow, error: exJobErr } = await supabase
      .from("pulse_jobs")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("tab_type", "confirmed")
      .eq("sheet_row_num", parsedExistingRow)
      .maybeSingle();
    if (exJobErr) throw new Error(`Failed loading existing extra revenue job: ${exJobErr.message}`);
    preResolvedExJob = exJobByRow || null;
    if (!preResolvedExJob?.id) {
      const placedBundle = await preloadClientRelationalJobsBundle(sbCtx, { includeConfirmed: true, includePipeline: false });
      const placedList = buildPhase8PlacedJobsList_({
        jobs: placedBundle?.jobsByTab?.Confirmed || [],
        invoicesByJobId: placedBundle?.invoicesByJobId,
        expensesByJobId: placedBundle?.expensesByJobId,
        retainerPeriodsByJobId: placedBundle?.retainerPeriodsByJobId,
        seriesById: placedBundle?.relLookup?.seriesById,
        bridgeLayoutByEntityKey: placedBundle?.bridgeLayoutByTab?.Confirmed || null,
        tabName: "Confirmed",
      }) || [];
      const placedMatch = placedList.find(
        (p) => p?.job?.id && p.job.id !== job.id && Number(p.baseRow) === parsedExistingRow
      );
      if (placedMatch?.job?.id) preResolvedExJob = placedMatch.job;
    }
  }

  const reconcMissingRes = await reconcileAndPersistJobSlotsDirect_({
    sbCtx,
    supabase,
    tabName: "Confirmed",
    job,
    normalizeKind: null,
    extraChildRows: Math.max(0, targetOffset - Math.max(0, Number(job.sheet_child_row_count) || 0)),
    repackSlots: false,
    skipBridgeSync: true,
    skipCommit: true,
    mutateProjectedGridFn: async ({ writeCell }) => {
      const vRowIdx0 = 1 + targetOffset;
      writeCell(vRowIdx0, 41, standardMonthlyNum);
      writeCell(vRowIdx0, 42, cleanRef);
      if (formattedSent) writeCell(vRowIdx0, 43, formattedSent);
      writeCell(vRowIdx0, 44, defaultDaysToPay);
      writeCell(vRowIdx0, 45, cleanStatus);
      return {};
    },
  });
  if (!reconcMissingRes?.handled) return { handled: false };
  await syncFixedRetainerPeriodsAndSeriesDirect_(supabase, sbCtx, {
    tabName: "Confirmed",
    job: reconcMissingRes.job,
    invoices: reconcMissingRes.persistedInvs,
    expenses: reconcMissingRes.persistedExps,
  });
  await syncJobBridgeLayoutAfterDirectWrite(supabase, sbCtx, { tabName: "Confirmed", jobId: job.id, repackSlots: false });

  if (parsedExistingRow) {
    let exJob = preResolvedExJob;
    if (exJob?.id) {
      const { data: freshEx } = await supabase
        .from("pulse_jobs")
        .select("*")
        .eq("id", exJob.id)
        .eq("client_id", sbCtx.clientId)
        .maybeSingle();
      if (freshEx?.id) exJob = freshEx;
    }
    if (exJob?.id) {
      const exIsJc = Boolean(exJob.is_job_costing) || ctx.isJobCosting;
      const reconcExRes = await reconcileAndPersistJobSlotsDirect_({
        sbCtx,
        supabase,
        tabName: "Confirmed",
        job: exJob,
        normalizeKind: null,
        repackSlots: false,
        skipBridgeSync: true,
        skipCommit: true,
        mutateProjectedGridFn: async ({ valuesGrid, formulasGrid, writeCell }) => {
          writeCell(1, 1, sanitizeFormulaInput(extraJobName));
          writeCell(1, 3, sanitizeFormulaInput(job.date_confirmed || ""));
          writeCell(1, 4, sanitizeFormulaInput(job.lead_source || ""));
          if (exIsJc) {
            writeCell(1, 8, diffNum);
            const agF = String(formulasGrid[1]?.[32] ?? "").trim();
            if (agF.startsWith("=")) valuesGrid[1][32] = diffNum;
            else writeCell(1, 32, diffNum);
          } else {
            writeCell(1, 32, diffNum);
          }
          writeCell(1, 35, "Retainer");
          writeCell(1, 36, sanitizeFormulaInput(job.product_line || ""));
          writeCell(1, 41, diffNum);
          return {};
        },
      });
      if (!reconcExRes?.handled) return { handled: false };
      if ((Number(reconcExRes.job?.sheet_child_row_count) || 0) > 0) {
        await syncFixedRetainerPeriodsAndSeriesDirect_(supabase, sbCtx, {
          tabName: "Confirmed",
          job: reconcExRes.job,
          invoices: reconcExRes.persistedInvs,
          expenses: reconcExRes.persistedExps,
        });
      }
      await syncJobBridgeLayoutAfterDirectWrite(supabase, sbCtx, { tabName: "Confirmed", jobId: exJob.id, repackSlots: false });
      const { propagateCommissionsForRetainerSplit } = await import("./commissionsService.js");
      await propagateCommissionsForRetainerSplit({
        supabase,
        clientId: sbCtx.clientId,
        clientName: sbCtx.clientName || "",
        fromJobId: job.id,
        fromRetainerSeriesId: job.retainer_series_id || null,
        toJobId: exJob.id,
        toRetainerSeriesId: exJob.retainer_series_id || null,
        preSplitElapsedMonths: Math.max(0, targetOffset - 1),
        isSingleExtraMonthSplit: true,
      }).catch(() => { });
    }
    await commitDirectRelationalProjectionToEngine_(sbCtx, ["Confirmed"], { deferComparisonRecompute: true });
    return {
      handled: true,
      success: true,
      mode: "converted",
      extraJobRow: parsedExistingRow,
      clientName: sbCtx.clientName,
      masterSheetId: sbCtx.masterSheetId,
      effClient,
      effJobName: job.job_name || jobName,
    };
  }

  // Mode 3: Create standalone 1-row Retainer job for extra revenue
  const monthStart = new Date(extraJobYear, extraJobMonth, 1);
  const monthEnd = new Date(extraJobYear, extraJobMonth + 1, 0);
  const monthStartStr = retMod.retFmtDate(monthStart);
  const monthEndStr = retMod.retFmtDate(monthEnd);
  const vatYesNo = (parseFloat(vatAmount) || 0) > 0 ? "Yes" : "No";
  const allocatedRows = await allocateSheetRowsAtomic(sbCtx, "confirmed", 1, 2, 500000);
  const newRowNum = allocatedRows[0];

  const vGrid = [ctx.headerRow];
  const fGrid = [ctx.headerRow];
  writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 0, sanitizeFormulaInput(effClient));
  writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 1, sanitizeFormulaInput(extraJobName));
  writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 3, sanitizeFormulaInput(job.date_confirmed || ""));
  writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 4, sanitizeFormulaInput(job.lead_source || ""));
  writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 34, vatYesNo);
  writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 35, "Retainer");
  writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 36, sanitizeFormulaInput(job.product_line || ""));
  if (ctx.isJobCosting) {
    writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 32, diffNum);
    writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 37, monthStartStr);
    writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 38, monthEndStr);
    const jcMap = getJobCostingRowFormulasLetterMap("Confirmed", newRowNum, { hasExplicitContractorCosts: false });
    for (const [fCol, fStr] of Object.entries(jcMap)) {
      writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, colLetterToNum(fCol) - 1, fStr);
    }
  } else {
    writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 32, diffNum);
    writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 37, monthStartStr);
    writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 38, monthEndStr);
  }
  writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 41, diffNum);
  writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 42, cleanRef);
  if (formattedSent) writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 43, formattedSent);
  writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 44, defaultDaysToPay);
  writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 45, cleanStatus);

  const parsedStandalone = parseTabGridToRelationalModel({
    clientId: sbCtx.clientId,
    clientName: sbCtx.clientName,
    tabName: "Confirmed",
    valuesGrid: vGrid,
    formulasGrid: fGrid,
    notesGrid: {},
  });
  const pj = parsedStandalone?.jobs?.[0];
  if (!pj) throw new Error("Failed parsing extra retainer split job.");

  const jobSplit = splitEntityFormulasAndNotes({ entityType: "job", record: pj, tabName: "Confirmed" });
  const { data: insertedExtraJob, error: insExErr } = await supabase
    .from("pulse_jobs")
    .insert({
      client_id: sbCtx.clientId,
      client_name: sbCtx.clientName,
      tab_type: "confirmed",
      retainer_series_id: null,
      retainer_period_ym: parseYmKeyFromDateObj_(monthStart),
      sort_order: newRowNum,
      sheet_row_num: newRowNum,
      sheet_child_row_count: 0,
      customer_name: effClient,
      job_name: extraJobName,
      project_code: "",
      lead_owner: "",
      date_confirmed: pj.date_confirmed || "",
      lead_source: pj.lead_source || "",
      uneven_split: "",
      revenue: diffNum,
      direct_costs: 0,
      recharged_expenses: 0,
      vat_applicable: vatYesNo,
      job_type: "Retainer",
      product_line: pj.product_line || "",
      start_date: monthStartStr,
      end_date: monthEndStr,
      no_end_date: false,
      likelihood_pct: pj.likelihood_pct ?? null,
      copied_to_confirmed: "",
      is_job_costing: ctx.isJobCosting,
      ...(ctx.isJobCosting
        ? {
            jc_start_date: "",
            jc_end_date: "",
            jc_job_revenue: null,
            jc_contractor_costs: null,
          }
        : {}),
      raw_scalars: pj.raw_scalars || {},
      custom_formulas: pj.custom_formulas || {},
      field_formulas: jobSplit.fieldFormulas,
      extra_fields: {},
      cell_notes: {},
      field_notes: jobSplit.fieldNotes,
    })
    .select("*")
    .single();
  if (insExErr) throw new Error(`Failed inserting extra retainer job: ${insExErr.message}`);

  const { invFkByRef } = await resolveSlotFkMapsDirect_(supabase, sbCtx.clientId, {
    invoiceRefs: !isPlaceholderInvoice(cleanRef, cleanStatus) && cleanRef ? [cleanRef] : [],
  });
  const pInv = (pj.invoices || [])[0];
  if (pInv) {
    const sp = splitEntityFormulasAndNotes({ entityType: "job_invoice", record: pInv, tabName: "Confirmed" });
    const { error: insExInvErr } = await supabase.from("pulse_job_invoices").insert({
      job_id: insertedExtraJob.id,
      client_id: sbCtx.clientId,
      client_name: sbCtx.clientName,
      accounting_invoice_id: !pInv.is_placeholder && cleanRef ? (invFkByRef.get(cleanRef.toLowerCase()) || null) : null,
      row_offset: 0,
      slot_index: 0,
      slot_order: 0,
      amount: diffNum,
      of_which_recharged: 0,
      invoice_ref: cleanRef,
      send_date: formattedSent || "",
      days_to_pay: defaultDaysToPay,
      status: cleanStatus,
      cost_month: "",
      description: "",
      is_placeholder: Boolean(pInv.is_placeholder),
      raw_cells: pInv.raw_cells || [],
      custom_formulas: {},
      field_formulas: sp.fieldFormulas,
      cell_notes: {},
      field_notes: sp.fieldNotes,
    });
    if (insExInvErr) throw new Error(`Failed inserting extra retainer split invoice: ${insExInvErr.message}`);
  }

  await syncPureRetainerJobSemanticFormulasDirect_(supabase, sbCtx, {
    tabName: "Confirmed",
    jobIds: [insertedExtraJob.id],
  });
  await syncJobBridgeLayoutAfterDirectWrite(supabase, sbCtx, { tabName: "Confirmed", jobId: insertedExtraJob.id, repackSlots: false });
  {
    const { propagateCommissionsForRetainerSplit } = await import("./commissionsService.js");
    await propagateCommissionsForRetainerSplit({
      supabase,
      clientId: sbCtx.clientId,
      clientName: sbCtx.clientName || "",
      fromJobId: job.id,
      fromRetainerSeriesId: job.retainer_series_id || null,
      toJobId: insertedExtraJob.id,
      toRetainerSeriesId: insertedExtraJob.retainer_series_id || null,
      preSplitElapsedMonths: Math.max(0, targetOffset - 1),
      isSingleExtraMonthSplit: true,
    }).catch(() => { });
  }
  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Confirmed"], { deferComparisonRecompute: true });

  return {
    handled: true,
    success: true,
    mode: "created",
    extraJobRow: newRowNum,
    clientName: sbCtx.clientName,
    masterSheetId: sbCtx.masterSheetId,
    effClient,
    effJobName: job.job_name || jobName,
  };
}

// ============================================================================
// VARIABLE RETAINER DIRECT WRITERS (100% VERBATIM SERVICES/RETAINERS.JS PARITY)
// ============================================================================

async function syncVariableRetainerSeriesRecordDirect_(
  supabase,
  sbCtx,
  {
    existingSeriesId = null,
    oldSeriesKey = null,
    customerName,
    seriesName,
    projectCode = "",
    leadSource = "",
    productLine = "",
    vat = "Yes",
    baseRev = 0,
    baseDC = 0,
    sendDay = 28,
    startDate = "",
    endDate = "",
    noEndDate = false,
    monthJobIds = [],
  }
) {
  const newSeriesKey = buildVarSeriesKey_(customerName, seriesName);
  const payload = {
    client_id: sbCtx.clientId,
    client_name: sbCtx.clientName,
    tab_type: "confirmed",
    series_type: "variable",
    series_key: newSeriesKey,
    customer_name: String(customerName || "").trim(),
    series_name: String(seriesName || "").trim(),
    project_code: String(projectCode || "").trim(),
    lead_source: String(leadSource || "").trim(),
    product_line: String(productLine || "").trim(),
    vat_applicable: String(vat || "Yes").trim() || "Yes",
    base_revenue: Number(baseRev) || 0,
    base_direct_costs: Number(baseDC) || 0,
    billing_interval_months: 1,
    invoice_send_day: Math.max(1, Math.min(31, parseInt(sendDay, 10) || 28)),
    start_date: String(startDate || "").trim(),
    end_date: String(endDate || "").trim(),
    no_end_date: Boolean(noEndDate || isNoEndDateSentinel(endDate)),
    metadata: { source: "variable_retainer_series" },
  };

  let seriesId = existingSeriesId || null;
  if (!seriesId && oldSeriesKey) {
    const { data: oldSer } = await supabase
      .from("pulse_retainer_series")
      .select("id")
      .eq("client_id", sbCtx.clientId)
      .eq("tab_type", "confirmed")
      .eq("series_key", oldSeriesKey)
      .maybeSingle();
    if (oldSer?.id) seriesId = oldSer.id;
  }

  if (seriesId) {
    const { error: updErr } = await supabase
      .from("pulse_retainer_series")
      .update(payload)
      .eq("id", seriesId)
      .eq("client_id", sbCtx.clientId);
    if (updErr) {
      // Fall back to upsert if target series_key belongs to another row
      seriesId = null;
    }
  }

  if (!seriesId) {
    const { data: upSer, error: upErr } = await supabase
      .from("pulse_retainer_series")
      .upsert(payload, { onConflict: "client_id,tab_type,series_key" })
      .select("id")
      .single();
    if (upErr) throw new Error(`Failed upserting variable retainer series: ${upErr.message}`);
    seriesId = upSer.id;
  }

  if (Array.isArray(monthJobIds) && monthJobIds.length > 0 && seriesId) {
    const { error: linkErr } = await supabase
      .from("pulse_jobs")
      .update({ retainer_series_id: seriesId })
      .eq("client_id", sbCtx.clientId)
      .in("id", monthJobIds);
    if (linkErr) throw new Error(`Failed linking variable retainer series to months: ${linkErr.message}`);
  }

  return seriesId;
}

async function loadVariableRetainerSeriesDirect_(
  supabase,
  sbCtx,
  { jobUuid = null, retainerSeriesId = null, client = "", seriesName = "" }
) {
  const [allConf, headerRes] = await Promise.all([
    (async () => {
      const rows = [];
      for (let from = 0; ; from += 1000) {
        const { data, error } = await supabase
          .from("pulse_jobs")
          .select("*")
          .eq("client_id", sbCtx.clientId)
          .eq("tab_type", "confirmed")
          .order("id", { ascending: true })
          .range(from, from + 999);
        if (error) throw new Error(`Failed loading variable retainer jobs: ${error.message}`);
        if (!Array.isArray(data) || data.length === 0) break;
        rows.push(...data);
        if (data.length < 1000) break;
      }
      return rows;
    })(),
    loadRetainerEntityTabMeta_(supabase, sbCtx, "Confirmed"),
  ]);

  const confJobs = allConf || [];
  let headerRow = headerRes?.headerRow || [];

  let anchorJob = null;
  if (jobUuid) {
    anchorJob = confJobs.find((j) => j.id === jobUuid) || null;
  }
  if (!anchorJob && retainerSeriesId) {
    anchorJob = confJobs.find((j) => j.retainer_series_id === retainerSeriesId) || null;
  }

  let resolvedClientLower = normText_(client);
  let resolvedSeriesLower = normText_(seriesName);
  if (anchorJob) {
    const aMeta = parseVariableRetainerTag(anchorJob.uneven_split || anchorJob.raw_scalars?.["30"]);
    if (aMeta) {
      resolvedClientLower = normText_(anchorJob.customer_name);
      resolvedSeriesLower = normText_(aMeta.seriesName);
    }
  }

  let seriesJobs = [];
  if (resolvedClientLower && resolvedSeriesLower) {
    seriesJobs = confJobs.filter((j) => {
      const m = parseVariableRetainerTag(j.uneven_split || j.raw_scalars?.["30"]);
      return (
        m &&
        normText_(j.customer_name) === resolvedClientLower &&
        normText_(m.seriesName) === resolvedSeriesLower
      );
    });
  }
  if (seriesJobs.length === 0 && retainerSeriesId) {
    seriesJobs = confJobs.filter((j) => {
      const m = parseVariableRetainerTag(j.uneven_split || j.raw_scalars?.["30"]);
      return Boolean(m) && j.retainer_series_id === retainerSeriesId;
    });
  }

  if (seriesJobs.length === 0) return null;

  const isJobCosting =
    seriesJobs.some((j) => Boolean(j?.is_job_costing)) ||
    Boolean(headerRes?.isJobCosting) ||
    isJobCostingStyle({ headers: headerRow });
  if (headerRes?.isPureEntity && !headerRes.isJobCosting && isJobCosting) {
    headerRow = buildCanonicalJobTabHeaderRow("Confirmed", { isJobCosting: true });
  } else if (headerRow.length === 0 && isPureRelationalCtx_(sbCtx)) {
    headerRow = buildCanonicalJobTabHeaderRow("Confirmed", { isJobCosting });
  }

  const jobIds = seriesJobs.map((j) => j.id);
  const [invRes, expRes] = await Promise.all([
    supabase
      .from("pulse_job_invoices")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .in("job_id", jobIds)
      .order("row_offset", { ascending: true })
      .order("slot_index", { ascending: true }),
    supabase
      .from("pulse_job_expenses")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .in("job_id", jobIds)
      .order("row_offset", { ascending: true })
      .order("slot_index", { ascending: true }),
  ]);
  if (invRes.error) throw new Error(`Failed loading variable retainer invoices: ${invRes.error.message}`);
  if (expRes.error) throw new Error(`Failed loading variable retainer expenses: ${expRes.error.message}`);

  const invByJobId = new Map();
  for (const i of invRes.data || []) {
    if (!invByJobId.has(i.job_id)) invByJobId.set(i.job_id, []);
    invByJobId.get(i.job_id).push(i);
  }
  const expByJobId = new Map();
  for (const e of expRes.data || []) {
    if (!expByJobId.has(e.job_id)) expByJobId.set(e.job_id, []);
    expByJobId.get(e.job_id).push(e);
  }

  const retMod = await import("./retainers.js");
  const months = seriesJobs
    .map((j) => {
      const invoices = invByJobId.get(j.id) || [];
      const expenses = expByJobId.get(j.id) || [];
      const physicalRowNum = parseValidRowNum_(j.sheet_row_num);
      const safeJobRow = physicalRowNum ?? 2;
      const proj = projectSingleConfirmedRetainerGrid_(
        { job: j, invoices, expenses, periods: [], headerRow, isJobCosting },
        safeJobRow
      );
      const vrMeta = parseVariableRetainerTag(j.uneven_split || j.raw_scalars?.["30"] || proj.parentRow[30]);
      const startDateObj = safeDateCell_(retMod, proj.parentRow, 37, 5, isJobCosting);
      const overflowRows = proj.childRows.map((cr, oIdx) => ({
        rowNum: cr.rowNum,
        rowOffset: cr.rowOffset,
        row: cr.row,
        formRow: proj.formulasGrid?.[safeJobRow - 1 + cr.rowOffset] || [],
        oIdx,
      }));
      return {
        job: j,
        invoices,
        expenses,
        physicalRowNum,
        rowNum: safeJobRow,
        row: proj.parentRow,
        formRow: proj.formulasGrid?.[safeJobRow - 1] || [],
        vrMeta,
        startDate: startDateObj,
        overflowRows,
      };
    })
    .filter((m) => Boolean(m.vrMeta))
    .sort((a, b) => {
      const ta = a.startDate ? a.startDate.getTime() : 0;
      const tb = b.startDate ? b.startDate.getTime() : 0;
      return ta - tb || a.rowNum - b.rowNum;
    });

  if (months.length === 0) return null;

  const firstM = months[0];
  const lastM = months[months.length - 1];
  const metaLast = lastM.vrMeta || firstM.vrMeta;
  return {
    headerRow,
    isJobCosting,
    client: String(firstM.job.customer_name || "").trim(),
    seriesName: metaLast.seriesName,
    projectCode: String(firstM.job.project_code || "").trim(),
    leadSource: String(firstM.job.lead_source || "").trim(),
    productLine: String(firstM.job.product_line || "").trim(),
    vat: String(firstM.job.vat_applicable || "Yes").trim() || "Yes",
    sendDay: metaLast.sendDay || 28,
    endDateStr: metaLast.endDate,
    endDateObj: retMod.retParseSheetDate(metaLast.endDate),
    noEndDate: Boolean(metaLast.noEndDate || isNoEndDateSentinel(metaLast.endDate)),
    startDateObj: firstM.startDate,
    retainerSeriesId: firstM.job.retainer_series_id || months.find((m) => m.job.retainer_series_id)?.job?.retainer_series_id || null,
    months,
  };
}

export async function createVariableRetainerSeriesDirect(params = {}) {
  const {
    clientSheetId,
    masterSheetId,
    clientName = "",
    client = "",
    jobName = "",
    projectCode = "",
    leadSource = "",
    productLine = "",
    baseRevenue = 0,
    baseDirectCosts = 0,
    vat = "Yes",
    startDate,
    endDate,
    noEndDate = false,
    invoiceSendDay = null,
    initialInvoices = [],
    initialExpenses = [],
    setDateConf = true,
    initialActualsMonthYm = null,
    dateConfirmedOverride = "",
    initialRechargedExpenses = 0,
    preserveJobCellNotes = null,
    preservedExtraFields = null,
    useJobCostingCols = false,
    addedSource = "manual",
    skipCommit = false,
    deferComparisonRecompute = true,
  } = params;

  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "jobs")) return { handled: false };
  if (masterSheetId && !sbCtx.masterSheetId) sbCtx.masterSheetId = masterSheetId;

  const supabase = getSupabaseAdmin();
  const retMod = await import("./retainers.js");

  const start = retMod.retParseSheetDate(startDate);
  const hasExplicitEnd = Boolean(endDate && !noEndDate && !isNoEndDateSentinel(endDate));
  const end = hasExplicitEnd ? retMod.retParseSheetDate(endDate) : new Date(2050, 11, 31);
  if (!client || !jobName || !start || (hasExplicitEnd && !end) || end < start) {
    return { handled: true, success: false, error: "Invalid variable retainer parameters or date range" };
  }

  const formattedEnd = retMod.retFmtDate(end);
  const revNum = Math.round((parseFloat(String(baseRevenue ?? 0).replace(/[£$€,\s]/g, "")) || 0) * 100) / 100;
  const dcNum = Math.round((parseFloat(String(baseDirectCosts ?? 0).replace(/[£$€,\s]/g, "")) || 0) * 100) / 100;
  if (revNum <= 0) {
    return { handled: true, success: false, error: "Base monthly revenue must be greater than zero" };
  }

  const [tolerance, tabMetaRes] = await Promise.all([
    getToleranceValues(null, sbCtx.masterSheetId || clientSheetId, {
      clientName: sbCtx.clientName,
      clientId: sbCtx.clientId,
    }).catch(() => ({
      retainerInvoiceDay: 28,
      retainerExpenseDay: 28,
      defaultDaysToPay: 30,
    })),
    loadRetainerEntityTabMeta_(supabase, sbCtx, "Confirmed", { isJcHint: Boolean(useJobCostingCols) }),
  ]);

  let headerRow = tabMetaRes?.headerRow || [];
  const isJcKeyInfo = Boolean(useJobCostingCols || tabMetaRes?.isJobCosting || sbCtx?.metadata?.jobCosting);
  if (headerRow.length === 0 && isPureRelationalCtx_(sbCtx)) {
    headerRow = buildCanonicalJobTabHeaderRow("Confirmed", { isJobCosting: isJcKeyInfo });
  }
  if (headerRow.length === 0) {
    return { handled: true, success: false, error: "Confirmed tab not found" };
  }
  const isJobCosting = isJcKeyInfo || isJobCostingStyle({ headers: headerRow });

  const b51Day = parseInt(tolerance?.retainerInvoiceDay, 10) > 0 ? parseInt(tolerance.retainerInvoiceDay, 10) : 28;
  const parsedDay = parseInt(invoiceSendDay, 10);
  const sendDay = !isNaN(parsedDay) && parsedDay >= 1 && parsedDay <= 31 ? parsedDay : b51Day;
  const defaultDaysToPay = parseNonNegDays_(tolerance?.defaultDaysToPay, 30);
  const expDay = parseInt(tolerance?.retainerExpenseDay, 10) > 0 ? parseInt(tolerance.retainerExpenseDay, 10) : 28;

  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const currentMonthVal = today.getFullYear() * 12 + today.getMonth();
  const endMonthVal = end.getFullYear() * 12 + end.getMonth();
  const startMonthVal = start.getFullYear() * 12 + start.getMonth();

  let actualMonthVal = null;
  if (initialActualsMonthYm && /^\d{4}-\d{2}$/.test(String(initialActualsMonthYm).trim())) {
    const [ay, am] = String(initialActualsMonthYm).trim().split("-").map(Number);
    if (ay >= 1900 && am >= 1 && am <= 12) {
      actualMonthVal = ay * 12 + (am - 1);
    }
  }
  if (actualMonthVal !== null && hasExplicitEnd && actualMonthVal > endMonthVal) {
    return {
      handled: true,
      success: false,
      error: "End date cannot be earlier than the month with existing assigned invoices or expenses.",
    };
  }

  let pastCount = 0;
  for (let mVal = startMonthVal; mVal <= Math.min(currentMonthVal, endMonthVal); mVal++) {
    pastCount++;
  }
  let targetCount = pastCount + 18;
  if (actualMonthVal !== null && actualMonthVal > startMonthVal + targetCount - 1 && actualMonthVal <= endMonthVal) {
    targetCount = Math.max(targetCount, Math.min(60, actualMonthVal - startMonthVal + 1));
  }
  const monthEntries = [];
  for (let idx = 0; idx < targetCount; idx++) {
    const mVal = startMonthVal + idx;
    if (mVal > endMonthVal) break;
    const yr = Math.floor(mVal / 12);
    const mo = ((mVal % 12) + 12) % 12;
    monthEntries.push({
      mStart: new Date(yr, mo, 1),
      mEnd: new Date(yr, mo + 1, 0),
    });
  }

  if (monthEntries.length === 0) {
    return { handled: true, success: false, error: "No months generated in variable retainer date range" };
  }

  let targetActualIdx = 0;
  if (actualMonthVal !== null) {
    const foundIdx = monthEntries.findIndex(
      (me) => me.mStart.getFullYear() * 12 + me.mStart.getMonth() === actualMonthVal
    );
    targetActualIdx = foundIdx >= 0 ? foundIdx : 0;
  }

  const cleanSeries = String(jobName || "").replace(/[\r\n\t]+/g, " ").replace(/\|/g, "-").trim();
  const aeTag = formatVariableRetainerTag({
    seriesName: cleanSeries,
    baseRev: revNum,
    baseDC: dcNum,
    endDate: formattedEnd,
    noEndDate: Boolean(noEndDate || isNoEndDateSentinel(formattedEnd)),
    sendDay,
  });
  const todayStr = retMod.retFmtDate(today);
  const effectiveDateConf = sanitizeFormulaInput(
    dateConfirmedOverride && String(dateConfirmedOverride).trim()
      ? String(dateConfirmedOverride).trim()
      : (setDateConf ? todayStr : "")
  );
  const safeVarAddedSource = ALLOWED_JOB_ADDED_SOURCES.has(String(addedSource || "").trim().toLowerCase())
    ? String(addedSource).trim().toLowerCase()
    : "manual";
  const varAddedMeta = buildJobAddedMeta(safeVarAddedSource);
  const vatClean = sanitizeFormulaInput(vat || "Yes");
  const clientSafe = sanitizeFormulaInput(client);
  const projCodeSafe = projectCode ? sanitizeFormulaInput(projectCode) : "";
  const leadSrcSafe = leadSource ? sanitizeFormulaInput(leadSource) : "";
  const prodLineSafe = productLine ? sanitizeFormulaInput(productLine) : "";

  // Pre-resolve accounting FK maps across initial invoices/expenses if provided (keep all items, capped at 150)
  const initInvs = Array.isArray(initialInvoices) ? initialInvoices.slice(0, 150) : [];
  const initExps = Array.isArray(initialExpenses) ? initialExpenses.slice(0, 150) : [];

  let targetRowRev = revNum;
  let targetOverrideRev = false;
  if (initInvs.length > 0) {
    const realFee = initInvs.reduce((acc, inv) => {
      const ref = String(inv.ref || inv.invoiceNo || "").trim();
      const st = String(inv.status || "").trim().toLowerCase();
      if ((ref && !isPlaceholderInvoice(ref, st)) || st.includes("sent") || st.includes("paid")) {
        const amt = parseFloat(String(inv.amount || "0").replace(/[£$€,\s]/g, "")) || 0;
        const rech = parseFloat(String(inv.ofWhichRechgd || "0").replace(/[£$€,\s]/g, "")) || 0;
        return acc + Math.max(0, amt - rech);
      }
      return acc;
    }, 0);
    if (realFee > 0) {
      targetRowRev = Math.round(realFee * 100) / 100;
      targetOverrideRev = Math.abs(targetRowRev - revNum) > 0.005;
    }
  }

  let targetRowDc = dcNum;
  let targetOverrideDc = false;
  const targetExpWriteList = [...initExps];
  if (initExps.length > 0) {
    const realBillsTotal =
      Math.round(
        initExps.reduce((acc, exp) => {
          const id = String(exp.appId || exp.transactionId || "").trim();
          const desc = String(exp.desc || exp.description || "").trim();
          const st = String(exp.status || "").trim().toLowerCase();
          const amt = parseFloat(String(exp.amount || "0").replace(/[£$€,\s]/g, "")) || 0;
          if (
            amt > 0 &&
            ((id && !isPlaceholderExpense(id, desc, st)) || st === "paid" || st === "received" || st.includes("part-paid"))
          ) {
            return acc + amt;
          }
          return acc;
        }, 0) * 100
      ) / 100;
    targetRowDc = realBillsTotal > dcNum + 0.01 ? realBillsTotal : dcNum;
    targetOverrideDc = Math.abs(targetRowDc - dcNum) > 0.005;
    if (targetRowDc - realBillsTotal > 0.05) {
      const tmStart = monthEntries[targetActualIdx].mStart;
      const tmEnd = monthEntries[targetActualIdx].mEnd;
      const mShort = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][tmStart.getMonth()];
      const yShort = String(tmStart.getFullYear()).slice(-2);
      const rand4 = Math.floor(1000 + Math.random() * 9000);
      const expD = retMod.retFmtDate(new Date(tmStart.getFullYear(), tmStart.getMonth(), Math.min(expDay, tmEnd.getDate())));
      targetExpWriteList.push({
        desc: "Placeholder - Direct cost",
        description: "Placeholder - Direct cost",
        amount: Math.round((targetRowDc - realBillsTotal) * 100) / 100,
        vat: resolveDirectCostPlaceholderVat({
          defaultDirectCostVat: tolerance?.defaultDirectCostVat,
          jobVat: vatClean,
        }),
        recDate: expD,
        date: expD,
        days: defaultDaysToPay,
        daysToPay: defaultDaysToPay,
        status: "",
        appId: `PLACE-EXP-${mShort}-${yShort}-${rand4}`,
        transactionId: `PLACE-EXP-${mShort}-${yShort}-${rand4}`,
      });
    }
  }

  const overflowCount = Math.max(
    0,
    Math.ceil(initInvs.length / 3) - 1,
    Math.ceil(targetExpWriteList.length / 3) - 1
  );
  const allocatedRows = await allocateSheetRowsAtomic(sbCtx, "confirmed", monthEntries.length + overflowCount, 2, 500000);

  const seriesId = await syncVariableRetainerSeriesRecordDirect_(supabase, sbCtx, {
    customerName: clientSafe,
    seriesName: cleanSeries,
    projectCode: projCodeSafe,
    leadSource: leadSrcSafe,
    productLine: prodLineSafe,
    vat: vatClean,
    baseRev: revNum,
    baseDC: dcNum,
    sendDay,
    startDate: retMod.retFmtDate(monthEntries[0].mStart),
    endDate: formattedEnd,
    noEndDate: Boolean(noEndDate || isNoEndDateSentinel(formattedEnd)),
  });

  const { invFkByRef, expFkByExtId } = await resolveSlotFkMapsDirect_(supabase, sbCtx.clientId, {
    invoiceRefs: initInvs.map((inv) => stripSheetTextEscape(inv.ref || inv.invoiceNo || "")).filter(Boolean),
    expenseIds: targetExpWriteList.map((exp) => sanitizeFormulaInput(exp.appId || exp.transactionId || "")).filter(Boolean),
  });

  const rechValNum = Math.max(0, Math.round((parseFloat(String(initialRechargedExpenses ?? 0).replace(/[£$€,\s]/g, "")) || 0) * 100) / 100);
  const createdRowNums = [];
  const createdRowsForUi = [];
  const jobsToInsert = [];
  const invRowsPlan = []; // indexed by month idx
  const expRowsPlan = [];
  let allocCursor = 0;

  for (let idx = 0; idx < monthEntries.length; idx++) {
    const isTargetActualMonth = idx === targetActualIdx;
    const monthOverflow = isTargetActualMonth ? overflowCount : 0;
    const rowNum = allocatedRows[allocCursor];
    allocCursor += 1 + monthOverflow;
    createdRowNums.push(rowNum);
    const { mStart, mEnd } = monthEntries[idx];
    const mJobName = formatVarRetainerMonthJobName(cleanSeries, mStart);
    const mStartStr = retMod.retFmtDate(mStart);
    const mEndStr = retMod.retFmtDate(mEnd);
    const maxDim = mEnd.getDate();
    const invDateStr = retMod.retFmtDate(new Date(mStart.getFullYear(), mStart.getMonth(), Math.min(sendDay, maxDim)));
    const expDateStr = retMod.retFmtDate(new Date(mStart.getFullYear(), mStart.getMonth(), Math.min(expDay, maxDim)));

    const rowRev = isTargetActualMonth ? targetRowRev : revNum;
    const rowDc = isTargetActualMonth ? targetRowDc : dcNum;
    const invWriteList = isTargetActualMonth && initInvs.length > 0 ? initInvs : [];
    const rowRech = isTargetActualMonth && rechValNum > 0 ? rechValNum : 0;
    const rowAeTag =
      isTargetActualMonth && (targetOverrideRev || targetOverrideDc)
        ? formatVariableRetainerTag({
            seriesName: cleanSeries,
            baseRev: revNum,
            baseDC: dcNum,
            endDate: formattedEnd,
            noEndDate: Boolean(noEndDate || isNoEndDateSentinel(formattedEnd)),
            sendDay,
            overrideRev: targetOverrideRev,
            overrideDc: targetOverrideDc,
          })
        : aeTag;

    const rawScalars = {
      "0": clientSafe,
      "1": sanitizeFormulaInput(mJobName),
      ...(projCodeSafe ? { "2": projCodeSafe } : {}),
      ...(effectiveDateConf ? { "3": toDateRawScalar_(effectiveDateConf) } : {}),
      ...(leadSrcSafe ? { "4": leadSrcSafe } : {}),
      ...(rowRech > 0 ? { "17": rowRech } : {}),
      "30": rowAeTag,
      "34": vatClean,
      "35": "Retainer",
      ...(prodLineSafe ? { "36": prodLineSafe } : {}),
    };
    const customFormulas = {};
    if (isJobCosting) {
      rawScalars["32"] = rowRev;
      rawScalars["37"] = toDateRawScalar_(mStartStr);
      rawScalars["38"] = toDateRawScalar_(mEndStr);
      if (rowDc > 0) rawScalars["10"] = rowDc;
      const jcMap = getJobCostingRowFormulasLetterMap("Confirmed", rowNum, { hasExplicitContractorCosts: rowDc > 0 });
      for (const [fCol, fStr] of Object.entries(jcMap)) {
        const colIdx0 = colLetterToNum(fCol) - 1;
        if (colIdx0 >= 0) customFormulas[`0:${colIdx0}`] = fStr;
      }
    } else {
      rawScalars["32"] = rowRev;
      rawScalars["33"] = rowDc;
      rawScalars["37"] = toDateRawScalar_(mStartStr);
      rawScalars["38"] = toDateRawScalar_(mEndStr);
    }

    const extraFields = {};
    if (idx === 0) {
      extraFields._addedMeta = varAddedMeta;
    }
    for (let off = 1; off <= monthOverflow; off++) {
      extraFields[`${off}:0`] = clientSafe;
      extraFields[`${off}:1`] = sanitizeFormulaInput(mJobName);
      extraFields[`${off}:34`] = vatClean;
    }

    const baseJobRecord = {
      client_id: sbCtx.clientId,
      client_name: sbCtx.clientName,
      tab_type: "confirmed",
      sheet_row_num: rowNum,
      sheet_child_row_count: monthOverflow,
      customer_name: clientSafe,
      job_name: sanitizeFormulaInput(mJobName),
      project_code: projCodeSafe,
      date_confirmed: effectiveDateConf,
      lead_source: leadSrcSafe,
      revenue: rowRev,
      direct_costs: rowDc,
      ...(rowRech > 0 ? { recharged_expenses: rowRech } : {}),
      vat_applicable: vatClean,
      job_type: "Retainer",
      product_line: prodLineSafe,
      start_date: mStartStr,
      end_date: mEndStr,
      no_end_date: false,
      likelihood_pct: null,
      copied_to_confirmed: "",
      uneven_split: rowAeTag,
      retainer_series_id: seriesId,
      retainer_period_ym: parseYmKeyFromDateObj_(mStart),
      is_job_costing: isJobCosting,
      ...(isJobCosting
        ? {
          jc_start_date: "",
          jc_end_date: "",
          jc_job_revenue: null,
          jc_contractor_costs: rowDc > 0 ? rowDc : null,
        }
        : {}),
      raw_scalars: rawScalars,
      custom_formulas: customFormulas,
      extra_fields: idx === 0 && preservedExtraFields ? mergePreservedJobExtraFields_(preservedExtraFields, extraFields) : extraFields,
      cell_notes: idx === 0 && preserveJobCellNotes && typeof preserveJobCellNotes === "object" ? { ...preserveJobCellNotes } : {},
    };
    const jobSplit = splitEntityFormulasAndNotes({ entityType: "job", record: baseJobRecord, tabName: "Confirmed" });
    jobsToInsert.push({
      ...baseJobRecord,
      field_formulas: jobSplit.fieldFormulas,
      field_notes: jobSplit.fieldNotes,
    });

    const rowInvoiceSlotsUi = [];
    const mInvs = [];
    if (invWriteList.length > 0) {
      invWriteList.forEach((inv, sIdx) => {
        const sNum = sIdx + 1;
        const amt = parseFloat(String(inv.amount || "0").replace(/[£$€,\s]/g, "")) || 0;
        const ref = stripSheetTextEscape(inv.ref || inv.invoiceNo || "");
        const sDate = sanitizeFormulaInput(String(inv.sentDate || inv.sendDate || invDateStr));
        const dPay = parseNonNegDays_(inv.daysToPay ?? inv.days, defaultDaysToPay);
        const st = sanitizeFormulaInput(canonicalizeInvoiceStatus(inv.status || "") || "");
        const rech = parseFloat(String(inv.ofWhichRechgd || "0").replace(/[£$€,\s]/g, "")) || 0;
        const cm = rech > 0 ? sanitizeFormulaInput(String(inv.costMonth || "").trim()) : "";
        const isPh = isPlaceholderInvoice(ref, st);
        const rec = {
          accounting_invoice_id: inv.accounting_invoice_id || (!isPh && ref ? (invFkByRef.get(ref.toLowerCase()) || null) : null),
          row_offset: Math.floor(sIdx / 3),
          slot_index: sIdx % 3,
          slot_order: sIdx,
          amount: amt,
          of_which_recharged: rech,
          invoice_ref: ref,
          send_date: sDate,
          days_to_pay: dPay,
          status: st,
          cost_month: cm,
          description: "",
          is_placeholder: isPh,
          raw_cells: [amt, sanitizeFormulaInput(ref), sDate, dPay, st, rech > 0 ? rech : "", cm],
          custom_formulas: {},
          field_formulas: {},
          cell_notes: inv.cell_notes && typeof inv.cell_notes === "object" ? { ...inv.cell_notes } : {},
          field_notes: inv.field_notes && typeof inv.field_notes === "object" ? { ...inv.field_notes } : {},
        };
        mInvs.push(rec);
        rowInvoiceSlotsUi.push({
          slotNum: sNum,
          amount: String(amt),
          ref,
          sentDate: sDate,
          daysToPay: String(dPay),
          status: st,
          highlighted: false,
          note: "",
        });
      });
    } else {
      mInvs.push({
        accounting_invoice_id: null,
        row_offset: 0,
        slot_index: 0,
        slot_order: 0,
        amount: rowRev,
        of_which_recharged: 0,
        invoice_ref: "",
        send_date: invDateStr,
        days_to_pay: defaultDaysToPay,
        status: "",
        cost_month: "",
        description: "",
        is_placeholder: true,
        raw_cells: [rowRev, "", invDateStr, defaultDaysToPay, "", "", ""],
        custom_formulas: {},
        field_formulas: {},
        cell_notes: {},
        field_notes: {},
      });
      rowInvoiceSlotsUi.push({
        slotNum: 1,
        amount: String(rowRev),
        ref: "",
        sentDate: invDateStr,
        daysToPay: String(defaultDaysToPay),
        status: "",
        highlighted: false,
        note: "",
      });
    }
    while (rowInvoiceSlotsUi.length < 3) {
      rowInvoiceSlotsUi.push({
        slotNum: rowInvoiceSlotsUi.length + 1,
        amount: "",
        ref: "",
        sentDate: "",
        daysToPay: "",
        status: "",
        highlighted: false,
        note: "",
      });
    }
    invRowsPlan.push(mInvs);

    const rowExpenseSlotsUi = [];
    const mExps = [];
    if (isTargetActualMonth && targetExpWriteList.length > 0) {
      targetExpWriteList.forEach((exp, sIdx) => {
        const sNum = sIdx + 1;
        const amt = parseFloat(String(exp.amount || "0").replace(/[£$€,\s]/g, "")) || 0;
        const desc = sanitizeFormulaInput(exp.desc || exp.description || "");
        const eVat = sanitizeFormulaInput(exp.vat || vatClean);
        const eDate = sanitizeFormulaInput(String(exp.recDate || exp.date || expDateStr));
        const eDays = parseNonNegDays_(exp.days ?? exp.daysToPay, defaultDaysToPay);
        const eSt = sanitizeFormulaInput(canonicalizeExpenseStatus(exp.status || "") || "");
        const eId = sanitizeFormulaInput(exp.appId || exp.transactionId || "");
        const isPh = isPlaceholderExpense(eId, desc, eSt);
        mExps.push({
          accounting_direct_cost_id: exp.accounting_direct_cost_id || (!isPh && eId ? (expFkByExtId.get(eId.toLowerCase()) || null) : null),
          row_offset: Math.floor(sIdx / 3),
          slot_index: sIdx % 3,
          slot_order: sIdx,
          description: desc,
          amount: amt,
          vat_applicable: eVat,
          received_date: eDate,
          days_to_pay: eDays,
          status: eSt,
          external_app_id: eId,
          is_placeholder: isPh,
          raw_cells: [desc, amt, eVat, eDate, eDays, eSt, eId],
          custom_formulas: {},
          field_formulas: {},
          cell_notes: exp.cell_notes && typeof exp.cell_notes === "object" ? { ...exp.cell_notes } : {},
          field_notes: exp.field_notes && typeof exp.field_notes === "object" ? { ...exp.field_notes } : {},
        });
        rowExpenseSlotsUi.push({
          slotNum: sNum,
          description: desc,
          amount: String(amt),
          vat: eVat,
          date: eDate,
          daysToPay: String(eDays),
          status: eSt,
          transactionId: eId,
          highlighted: false,
          note: "",
        });
      });
    } else if (rowDc > 0) {
      const mShort = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][mStart.getMonth()];
      const yShort = String(mStart.getFullYear()).slice(-2);
      const rand4 = Math.floor(1000 + Math.random() * 9000);
      const phId = `PLACE-EXP-${mShort}-${yShort}-${rand4}`;
      const defaultExpVat = resolveDirectCostPlaceholderVat({
        defaultDirectCostVat: tolerance?.defaultDirectCostVat,
        jobVat: vatClean,
      });
      mExps.push({
        accounting_direct_cost_id: null,
        row_offset: 0,
        slot_index: 0,
        slot_order: 0,
        description: "Placeholder - Direct cost",
        amount: rowDc,
        vat_applicable: defaultExpVat,
        received_date: expDateStr,
        days_to_pay: defaultDaysToPay,
        status: "",
        external_app_id: phId,
        is_placeholder: true,
        raw_cells: ["Placeholder - Direct cost", rowDc, defaultExpVat, expDateStr, defaultDaysToPay, "", phId],
        custom_formulas: {},
        field_formulas: {},
        cell_notes: {},
        field_notes: {},
      });
      rowExpenseSlotsUi.push({
        slotNum: 1,
        description: "Placeholder - Direct cost",
        amount: String(rowDc),
        vat: defaultExpVat,
        date: expDateStr,
        daysToPay: String(defaultDaysToPay),
        status: "",
        transactionId: phId,
        highlighted: false,
        note: "",
      });
    }
    while (rowExpenseSlotsUi.length < 3) {
      rowExpenseSlotsUi.push({
        slotNum: rowExpenseSlotsUi.length + 1,
        description: "",
        amount: "",
        vat: "",
        date: "",
        daysToPay: "",
        status: "",
        transactionId: "",
        highlighted: false,
        note: "",
      });
    }
    expRowsPlan.push(mExps);

    createdRowsForUi.push({
      rowNum,
      isParent: true,
      tabName: "Confirmed",
      isJobCosting,
      note: "",
      client: String(client),
      jobName: mJobName,
      projectCode: String(projectCode || ""),
      dateConf: effectiveDateConf,
      leadSrc: String(leadSource || ""),
      unevenSplit: rowAeTag,
      revenue: `£${rowRev.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
      directCosts: `£${rowDc.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
      vat: String(vat || "Yes"),
      projectRetainer: "Retainer",
      prodLine: String(productLine || ""),
      startDate: mStartStr,
      endDate: mEndStr,
      likelihood: "100%",
      copiedToConf: null,
      invoiceSlots: rowInvoiceSlotsUi,
      expenseSlots: rowExpenseSlotsUi,
    });
  }

  const { data: insertedJobs, error: insJobsErr } = await supabase
    .from("pulse_jobs")
    .insert(jobsToInsert)
    .select("id, sheet_row_num")
    .order("sheet_row_num", { ascending: true });
  if (insJobsErr) throw new Error(`Failed inserting variable retainer jobs: ${insJobsErr.message}`);

  const jobIdByRow = new Map((insertedJobs || []).map((j) => [Number(j.sheet_row_num), j.id]));
  const allInvInserts = [];
  const allExpInserts = [];
  for (let idx = 0; idx < createdRowNums.length; idx++) {
    const jId = jobIdByRow.get(createdRowNums[idx]);
    if (!jId) continue;
    for (const inv of invRowsPlan[idx]) {
      allInvInserts.push({ ...inv, job_id: jId, client_id: sbCtx.clientId, client_name: sbCtx.clientName });
    }
    for (const exp of expRowsPlan[idx]) {
      allExpInserts.push({ ...exp, job_id: jId, client_id: sbCtx.clientId, client_name: sbCtx.clientName });
    }
  }
  const [insInvRes, insExpRes] = await Promise.all([
    allInvInserts.length > 0 ? supabase.from("pulse_job_invoices").insert(allInvInserts) : Promise.resolve({ error: null }),
    allExpInserts.length > 0 ? supabase.from("pulse_job_expenses").insert(allExpInserts) : Promise.resolve({ error: null }),
  ]);
  if (insInvRes?.error) throw new Error(`Failed inserting variable retainer invoices: ${insInvRes.error.message}`);
  if (insExpRes?.error) throw new Error(`Failed inserting variable retainer expenses: ${insExpRes.error.message}`);

  await syncPureRetainerJobSemanticFormulasDirect_(supabase, sbCtx, {
    tabName: "Confirmed",
    jobIds: [...jobIdByRow.values()],
    tenantKeyInfo: tabMetaRes?.isPureEntity ? tabMetaRes.tenantKeyInfo : null,
  });
  await syncManyJobBridgeLayoutsAfterDirectWrite(supabase, sbCtx, {
    tabName: "Confirmed",
    jobIds: [...jobIdByRow.values()],
    repackSlots: false,
  });
  if (!skipCommit) {
    await commitDirectRelationalProjectionToEngine_(sbCtx, ["Confirmed"], { deferComparisonRecompute });
  }

  return {
    handled: true,
    success: true,
    isVariableRetainer: true,
    seriesName: cleanSeries,
    seriesId,
    firstRowNum: createdRowNums[0],
    lastRowNum: createdRowNums[createdRowNums.length - 1],
    targetActualRowNum: createdRowNums[targetActualIdx] || createdRowNums[0],
    targetActualJobId: jobIdByRow.get(createdRowNums[targetActualIdx]) || null,
    createdRowNums,
    createdJobIds: Array.from(jobIdByRow.values()),
    monthCount: createdRowNums.length,
    createdRowsForUi,
    formattedEnd,
    clientName: sbCtx.clientName,
    masterSheetId: sbCtx.masterSheetId,
  };
}

export async function updateVariableRetainerBaseDirect({
  clientSheetId,
  masterSheetId = "",
  client = "",
  clientName = "",
  seriesName = "",
  effectiveMonth,
  effectiveYear,
  baseRevenue,
  baseDirectCosts,
  sendDay: rawSendDay,
  endDate: rawEndDate,
  noEndDate = false,
  jobUuid = null,
  retainerSeriesId = null,
  isAdmin = false,
}) {
  if (!clientSheetId || (!jobUuid && !retainerSeriesId && (!client || !seriesName)) || baseRevenue === undefined) {
    return { handled: false };
  }
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "jobs")) return { handled: false };
  if (masterSheetId && !sbCtx.masterSheetId) sbCtx.masterSheetId = masterSheetId;

  const newBaseRev = Math.round((parseFloat(String(baseRevenue ?? 0).replace(/[£$€,\s]/g, "")) || 0) * 100) / 100;
  const newBaseDC = Math.round((parseFloat(String(baseDirectCosts ?? 0).replace(/[£$€,\s]/g, "")) || 0) * 100) / 100;
  if (newBaseRev <= 0 || newBaseDC < 0) {
    return {
      handled: true,
      statusCode: 400,
      success: false,
      error: "Base revenue must be greater than zero and direct costs cannot be negative.",
    };
  }

  const supabase = getSupabaseAdmin();
  const retMod = await import("./retainers.js");

  const [targetSeries, tolerance] = await Promise.all([
    loadVariableRetainerSeriesDirect_(supabase, sbCtx, { jobUuid, retainerSeriesId, client, seriesName }),
    getToleranceValues(null, sbCtx.masterSheetId || clientSheetId, {
      clientName: sbCtx.clientName,
      clientId: sbCtx.clientId,
    }).catch(() => ({
      retainerInvoiceDay: 28,
      retainerExpenseDay: 28,
      defaultDaysToPay: 30,
    })),
  ]);

  if (!targetSeries || targetSeries.months.length === 0) {
    return { handled: true, statusCode: 404, success: false, error: "Variable retainer series not found." };
  }

  const isJobCosting = targetSeries.isJobCosting;
  const parsedEnd =
    noEndDate || isNoEndDateSentinel(rawEndDate)
      ? new Date(2050, 11, 31)
      : rawEndDate
        ? retMod.retParseSheetDate(rawEndDate)
        : targetSeries.endDateObj;
  if (!parsedEnd) {
    return { handled: true, statusCode: 400, success: false, error: "Invalid end date" };
  }

  const formattedEnd = retMod.retFmtDate(parsedEnd);
  const isNoEnd = Boolean(noEndDate || isNoEndDateSentinel(formattedEnd) || parsedEnd.getFullYear() >= 2050);
  const firstMonthStart =
    targetSeries.startDateObj ||
    targetSeries.months[0]?.startDate ||
    safeDateCell_(retMod, targetSeries.months[0]?.row, 37, 5, isJobCosting);
  if (!isNoEnd && firstMonthStart && parsedEnd.getTime() < firstMonthStart.getTime()) {
    return { handled: true, statusCode: 400, success: false, error: "End date cannot be earlier than start date." };
  }
  const newEndMonthVal = parsedEnd.getFullYear() * 12 + parsedEnd.getMonth();

  const parsedSendDay = parseInt(rawSendDay, 10);
  const newSendDay =
    !isNaN(parsedSendDay) && parsedSendDay >= 1 && parsedSendDay <= 31
      ? parsedSendDay
      : targetSeries.sendDay || 28;
  const defaultDaysToPay = parseNonNegDays_(tolerance?.defaultDaysToPay, 30);
  const expDay = parseInt(tolerance?.retainerExpenseDay, 10) > 0 ? parseInt(tolerance.retainerExpenseDay, 10) : 28;

  const effMonthVal =
    effectiveYear !== undefined && effectiveMonth !== undefined && effectiveYear !== "" && effectiveMonth !== ""
      ? parseInt(effectiveYear, 10) * 12 + parseInt(effectiveMonth, 10)
      : null;

  const rowsToTrim = [];
  const keptMonths = [];
  for (const m of targetSeries.months) {
    const mStart = m.startDate || safeDateCell_(retMod, m.row, 37, 5, isJobCosting);
    if (!mStart) continue;
    const mMonthVal = mStart.getFullYear() * 12 + mStart.getMonth();
    if (mMonthVal > newEndMonthVal) rowsToTrim.push(m);
    else keptMonths.push({ ...m, mStart, mMonthVal });
  }

  // Validate trimming verbatim
  for (const m of rowsToTrim) {
    const checkRows = [{ rowNum: m.rowNum, row: m.row }, ...m.overflowRows];
    const blocked = checkRows.find((cr) => retMod.retRowHasRealData(cr.row));
    if (blocked) {
      return {
        handled: true,
        statusCode: 400,
        success: false,
        blocked: true,
        error: isAdmin
          ? `Cannot shorten this variable retainer - row ${blocked.rowNum} already has a real invoice or expense recorded.`
          : "Cannot shorten this variable retainer because a billing period after that end date already has an invoice or expense recorded.",
      };
    }
  }

  let updatedCount = 0;
  for (const m of keptMonths) {
    const isEffective = effMonthVal === null || m.mMonthVal >= effMonthVal;
    const fRow = m.formRow || [];
    const newTag = formatVariableRetainerTag({
      seriesName: targetSeries.seriesName,
      baseRev: isEffective ? newBaseRev : m.vrMeta?.baseRev ?? newBaseRev,
      baseDC: isEffective ? newBaseDC : m.vrMeta?.baseDC ?? newBaseDC,
      endDate: formattedEnd,
      noEndDate: isNoEnd,
      sendDay: newSendDay,
      overrideRev: Boolean(m.vrMeta?.overrideRev),
      overrideDc: Boolean(m.vrMeta?.overrideDc),
    });

    const jobUpdates = {
      uneven_split: newTag,
      raw_scalars: { ...(m.job.raw_scalars || {}), "30": newTag },
    };

    if (isEffective) {
      updatedCount++;
      const hasRealInv = [42, 49, 56].some((idx) => {
        const r = String(m.row[idx] ?? "").trim();
        const st = String(m.row[idx + 3] ?? "").trim().toLowerCase();
        return (r && !isPlaceholderInvoice(r, st)) || st.includes("sent") || st.includes("paid");
      });
      const revFormula = String(fRow[32] ?? "").trim();
      const dcFormula = String(fRow[isJobCosting ? 10 : 33] ?? "").trim();
      const apFormula = String(fRow[41] ?? "").trim();

      if (!hasRealInv && !m.vrMeta?.overrideRev && !revFormula.startsWith("=")) {
        jobUpdates.revenue = newBaseRev;
        jobUpdates.raw_scalars["32"] = newBaseRev;

        const s1Ref = String(m.row[42] ?? "").trim();
        if ((!s1Ref || isPlaceholderInvoice(s1Ref)) && !apFormula.startsWith("=")) {
          const maxDim = new Date(m.mStart.getFullYear(), m.mStart.getMonth() + 1, 0).getDate();
          const sendDateStr = retMod.retFmtDate(
            new Date(m.mStart.getFullYear(), m.mStart.getMonth(), Math.min(newSendDay, maxDim))
          );
          const slot1 = (m.invoices || []).find((inv) => Number(inv.row_offset) === 0 && Number(inv.slot_index) === 0);
          if (slot1?.id) {
            const { error: uSlotErr } = await supabase
              .from("pulse_job_invoices")
              .update({
                amount: newBaseRev,
                send_date: sendDateStr,
                raw_cells: [newBaseRev, slot1.invoice_ref || "", sendDateStr, slot1.days_to_pay ?? defaultDaysToPay, slot1.status || "", slot1.of_which_recharged || "", slot1.cost_month || ""],
              })
              .eq("id", slot1.id)
              .eq("client_id", sbCtx.clientId);
            if (uSlotErr) throw new Error(`Failed updating variable retainer base invoice: ${uSlotErr.message}`);
          } else {
            const { error: iSlotErr } = await supabase.from("pulse_job_invoices").insert({
              job_id: m.job.id,
              client_id: sbCtx.clientId,
              client_name: sbCtx.clientName,
              row_offset: 0,
              slot_index: 0,
              slot_order: 0,
              amount: newBaseRev,
              of_which_recharged: 0,
              invoice_ref: "",
              send_date: sendDateStr,
              days_to_pay: defaultDaysToPay,
              status: "",
              cost_month: "",
              description: "",
              is_placeholder: true,
              raw_cells: [newBaseRev, "", sendDateStr, defaultDaysToPay, "", "", ""],
              custom_formulas: {},
              field_formulas: {},
              cell_notes: {},
              field_notes: {},
            });
            if (iSlotErr) throw new Error(`Failed inserting variable retainer base invoice: ${iSlotErr.message}`);
          }
        }
      }

      // Check real bills on this month (parent + overflow) before modifying AH/K
      let realBillsTotal = 0;
      const monthGroupRows = [m.row, ...m.overflowRows.map((o) => o.row)];
      for (const rArr of monthGroupRows) {
        for (const b of [75, 82, 89]) {
          const desc = String(rArr[b] ?? "").trim();
          const amt = retMod.retParseMoney(rArr[b + 1]);
          const st = String(rArr[b + 5] ?? "").trim().toLowerCase();
          const id = String(rArr[b + 6] ?? "").trim();
          if (amt > 0 && (!isPlaceholderExpense(id, desc, st) || st === "paid" || st === "received")) {
            realBillsTotal += amt;
          }
        }
      }
      if (!m.vrMeta?.overrideDc && !dcFormula.startsWith("=") && realBillsTotal <= newBaseDC + 0.01) {
        const dcColKey = isJobCosting ? "10" : "33";
        jobUpdates.direct_costs = newBaseDC;
        if (isJobCosting) {
          jobUpdates.jc_contractor_costs = newBaseDC > 0 ? newBaseDC : null;
          if (newBaseDC > 0) jobUpdates.raw_scalars[dcColKey] = newBaseDC;
          else delete jobUpdates.raw_scalars[dcColKey];
        } else {
          jobUpdates.raw_scalars[dcColKey] = newBaseDC;
        }
      }
    }

    const spJob = splitEntityFormulasAndNotes({
      entityType: "job",
      record: { ...m.job, ...jobUpdates },
      tabName: "Confirmed",
    });
    jobUpdates.field_formulas = spJob.fieldFormulas;
    jobUpdates.field_notes = spJob.fieldNotes;

    const { error: jobUpdErr } = await supabase
      .from("pulse_jobs")
      .update(jobUpdates)
      .eq("id", m.job.id)
      .eq("client_id", sbCtx.clientId);
    if (jobUpdErr) throw new Error(`Failed updating variable retainer month ${m.job.id}: ${jobUpdErr.message}`);
    if (jobUpdates.direct_costs !== undefined) {
      await rebalanceVariableRetainerAutoPlaceholderExpense_(supabase, sbCtx, {
        job: { ...m.job, ...jobUpdates },
        monthStart: m.mStart,
        targetDC: jobUpdates.direct_costs,
        existingExps: m.expenses || [],
        expDay,
        defaultDaysToPay,
        vatClean: targetSeries.vat || "Yes",
        defaultDirectCostVat: tolerance?.defaultDirectCostVat,
      });
    }
  }

  // Delete trimmed tail months (including child invoices, expenses, periods, notes, bridge map)
  let clearRowCount = 0;
  if (rowsToTrim.length > 0) {
    const trimIds = rowsToTrim.map((m) => m.job.id);
    for (const m of rowsToTrim) clearRowCount += 1 + m.overflowRows.length;
    await deleteJobsAndChildrenDirect_(supabase, sbCtx, "Confirmed", trimIds);
  }

  // Grow future runway if newEndMonthVal > last kept month
  const lastKept = keptMonths[keptMonths.length - 1];
  const lastKeptDate = lastKept ? lastKept.mStart : null;
  let grownCount = 0;
  const grownJobIds = [];
  if (lastKeptDate) {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const maxFutureMonthVal = today.getFullYear() * 12 + today.getMonth() + 18;
    const targetLastVal = Math.min(newEndMonthVal, maxFutureMonthVal);
    const lastKeptVal = lastKeptDate.getFullYear() * 12 + lastKeptDate.getMonth();

    if (targetLastVal > lastKeptVal) {
      const toGrow = targetLastVal - lastKeptVal;
      const allocatedGrowRows = await allocateSheetRowsAtomic(sbCtx, "confirmed", toGrow, 2, 500000);
      const aeTagNew = formatVariableRetainerTag({
        seriesName: targetSeries.seriesName,
        baseRev: newBaseRev,
        baseDC: newBaseDC,
        endDate: formattedEnd,
        noEndDate: isNoEnd,
        sendDay: newSendDay,
      });
      const vatClean = sanitizeFormulaInput(targetSeries.vat || "Yes");
      const clientSafe = sanitizeFormulaInput(targetSeries.client);
      const projCodeSafe = sanitizeFormulaInput(targetSeries.projectCode || "");
      const leadSrcSafe = sanitizeFormulaInput(targetSeries.leadSource || "");
      const prodLineSafe = sanitizeFormulaInput(targetSeries.productLine || "");

      for (let k = 1; k <= toGrow; k++) {
        const mVal = lastKeptVal + k;
        const yr = Math.floor(mVal / 12);
        const mo = ((mVal % 12) + 12) % 12;
        const mStart = new Date(yr, mo, 1);
        const mEnd = new Date(yr, mo + 1, 0);
        const rNum = allocatedGrowRows[k - 1];
        const mJobName = formatVarRetainerMonthJobName(targetSeries.seriesName, mStart);
        const mStartStr = retMod.retFmtDate(mStart);
        const mEndStr = retMod.retFmtDate(mEnd);
        const maxDim = mEnd.getDate();
        const invDateStr = retMod.retFmtDate(new Date(yr, mo, Math.min(newSendDay, maxDim)));
        const expDateStr = retMod.retFmtDate(new Date(yr, mo, Math.min(expDay, maxDim)));
        grownCount++;

        const rawScalars = {
          "0": clientSafe,
          "1": sanitizeFormulaInput(mJobName),
          ...(projCodeSafe ? { "2": projCodeSafe } : {}),
          ...(leadSrcSafe ? { "4": leadSrcSafe } : {}),
          "30": aeTagNew,
          "34": vatClean,
          "35": "Retainer",
          ...(prodLineSafe ? { "36": prodLineSafe } : {}),
        };
        const customFormulas = {};
        if (isJobCosting) {
          rawScalars["32"] = newBaseRev;
          rawScalars["37"] = toDateRawScalar_(mStartStr);
          rawScalars["38"] = toDateRawScalar_(mEndStr);
          if (newBaseDC > 0) rawScalars["10"] = newBaseDC;
          const jcMap = getJobCostingRowFormulasLetterMap("Confirmed", rNum, { hasExplicitContractorCosts: newBaseDC > 0 });
          for (const [fCol, fStr] of Object.entries(jcMap)) {
            const cIdx = colLetterToNum(fCol) - 1;
            if (cIdx >= 0) customFormulas[`0:${cIdx}`] = fStr;
          }
        } else {
          rawScalars["32"] = newBaseRev;
          rawScalars["33"] = newBaseDC;
          rawScalars["37"] = toDateRawScalar_(mStartStr);
          rawScalars["38"] = toDateRawScalar_(mEndStr);
        }
        const jobBase = {
          client_id: sbCtx.clientId,
          client_name: sbCtx.clientName,
          tab_type: "confirmed",
          sheet_row_num: rNum,
          sheet_child_row_count: 0,
          customer_name: clientSafe,
          job_name: sanitizeFormulaInput(mJobName),
          project_code: projCodeSafe,
          date_confirmed: "",
          lead_source: leadSrcSafe,
          revenue: newBaseRev,
          direct_costs: newBaseDC,
          vat_applicable: vatClean,
          job_type: "Retainer",
          product_line: prodLineSafe,
          start_date: mStartStr,
          end_date: mEndStr,
          no_end_date: false,
          likelihood_pct: null,
          copied_to_confirmed: "",
          uneven_split: aeTagNew,
          retainer_series_id: targetSeries.retainerSeriesId,
          retainer_period_ym: parseYmKeyFromDateObj_(mStart),
          is_job_costing: isJobCosting,
          ...(isJobCosting ? { jc_start_date: "", jc_end_date: "", jc_job_revenue: null, jc_contractor_costs: newBaseDC > 0 ? newBaseDC : null } : {}),
          raw_scalars: rawScalars,
          custom_formulas: customFormulas,
          extra_fields: {},
          cell_notes: {},
        };
        const splitJ = splitEntityFormulasAndNotes({ entityType: "job", record: jobBase, tabName: "Confirmed" });
        const { data: insertedJ, error: insJErr } = await supabase
          .from("pulse_jobs")
          .insert({ ...jobBase, field_formulas: splitJ.fieldFormulas, field_notes: splitJ.fieldNotes })
          .select("id")
          .single();
        if (insJErr) throw new Error(`Failed growing variable retainer month: ${insJErr.message}`);
        grownJobIds.push(insertedJ.id);

        const { error: growInvErr } = await supabase.from("pulse_job_invoices").insert({
          job_id: insertedJ.id,
          client_id: sbCtx.clientId,
          client_name: sbCtx.clientName,
          row_offset: 0,
          slot_index: 0,
          slot_order: 0,
          amount: newBaseRev,
          of_which_recharged: 0,
          invoice_ref: "",
          send_date: invDateStr,
          days_to_pay: defaultDaysToPay,
          status: "",
          cost_month: "",
          description: "",
          is_placeholder: true,
          raw_cells: [newBaseRev, "", invDateStr, defaultDaysToPay, "", "", ""],
          custom_formulas: {},
          field_formulas: {},
          cell_notes: {},
          field_notes: {},
        });
        if (growInvErr) throw new Error(`Failed inserting grown variable retainer invoice: ${growInvErr.message}`);
        if (newBaseDC > 0) {
          const mShort = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][mo];
          const yShort = String(yr).slice(-2);
          const rand4 = Math.floor(1000 + Math.random() * 9000);
          const phId = `PLACE-EXP-${mShort}-${yShort}-${rand4}`;
          const { error: growExpErr } = await supabase.from("pulse_job_expenses").insert({
            job_id: insertedJ.id,
            client_id: sbCtx.clientId,
            client_name: sbCtx.clientName,
            row_offset: 0,
            slot_index: 0,
            slot_order: 0,
            description: "Placeholder - Direct cost",
            amount: newBaseDC,
            vat_applicable: resolveDirectCostPlaceholderVat({
              defaultDirectCostVat: tolerance?.defaultDirectCostVat,
              jobVat: vatClean,
            }),
            received_date: expDateStr,
            days_to_pay: defaultDaysToPay,
            status: "",
            external_app_id: phId,
            is_placeholder: true,
            raw_cells: [
              "Placeholder - Direct cost",
              newBaseDC,
              resolveDirectCostPlaceholderVat({
                defaultDirectCostVat: tolerance?.defaultDirectCostVat,
                jobVat: vatClean,
              }),
              expDateStr,
              defaultDaysToPay,
              "",
              phId,
            ],
            custom_formulas: {},
            field_formulas: {},
            cell_notes: {},
            field_notes: {},
          });
          if (growExpErr) throw new Error(`Failed inserting grown variable retainer expense: ${growExpErr.message}`);
        }
      }
    }
  }

  await syncVariableRetainerSeriesRecordDirect_(supabase, sbCtx, {
    existingSeriesId: targetSeries.retainerSeriesId,
    customerName: targetSeries.client,
    seriesName: targetSeries.seriesName,
    projectCode: targetSeries.projectCode,
    leadSource: targetSeries.leadSource,
    productLine: targetSeries.productLine,
    vat: targetSeries.vat,
    baseRev: newBaseRev,
    baseDC: newBaseDC,
    sendDay: newSendDay,
    startDate: firstMonthStart ? retMod.retFmtDate(firstMonthStart) : "",
    endDate: formattedEnd,
    noEndDate: isNoEnd,
    monthJobIds: [...keptMonths.map((m) => m.job.id), ...grownJobIds],
  });

  await syncPureRetainerJobSemanticFormulasDirect_(supabase, sbCtx, {
    tabName: "Confirmed",
    jobIds: [...keptMonths.map((m) => m.job.id), ...grownJobIds],
  });
  if ((clearRowCount > 0 || grownJobIds.length > 0) && sbCtx.sheetBridgeMode !== "live") {
    await repackClientBridgeLayoutMap(sbCtx, { tabNames: ["Confirmed"], recompute: false, forceForOffBridge: true });
    await commitDirectRelationalProjectionToEngine_(sbCtx, ["Confirmed"], { deferComparisonRecompute: true });
  } else {
    await syncManyJobBridgeLayoutsAfterDirectWrite(supabase, sbCtx, {
      tabName: "Confirmed",
      jobIds: [...keptMonths.map((m) => m.job.id), ...grownJobIds],
      repackSlots: false,
    });
    await commitDirectRelationalProjectionToEngine_(sbCtx, ["Confirmed"], { deferComparisonRecompute: true });
  }

  return {
    handled: true,
    success: true,
    updatedCount,
    trimmedCount: clearRowCount,
    grownCount,
    clientName: sbCtx.clientName,
    masterSheetId: sbCtx.masterSheetId,
  };
}

export async function updateVariableRetainerMonthDirect({
  clientSheetId,
  masterSheetId = "",
  clientName = "",
  rowNum = null,
  revenue,
  directCosts,
  resetToBase = false,
  jobUuid = null,
  retainerSeriesId = null,
  retainerPeriodId = null,
  confirmFormulaOverride = false,
  isSysAdmin = false,
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "jobs")) return { handled: false };
  if (masterSheetId && !sbCtx.masterSheetId) sbCtx.masterSheetId = masterSheetId;

  const supabase = getSupabaseAdmin();
  const resolved = await resolveJobAndSlotDirect_({
    sbCtx,
    supabase,
    tabName: "Confirmed",
    jobUuid: jobUuid || null,
    retainerPeriodId: retainerPeriodId || null,
    rowNum: parseInt(rowNum, 10) || null,
    allowFallbackByNames: false,
  });

  let job = resolved?.job || null;
  if (!job && retainerSeriesId) {
    const { data: serJobs } = await supabase
      .from("pulse_jobs")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("tab_type", "confirmed")
      .eq("retainer_series_id", retainerSeriesId)
      .order("sheet_row_num", { ascending: true })
      .limit(1);
    if (serJobs?.[0]?.id) job = serJobs[0];
  }
  if (!job?.id) return { handled: false };

  const [invRes, expRes, tabMetaRes, tolerance] = await Promise.all([
    supabase
      .from("pulse_job_invoices")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("job_id", job.id)
      .order("row_offset", { ascending: true })
      .order("slot_index", { ascending: true }),
    supabase
      .from("pulse_job_expenses")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("job_id", job.id)
      .order("row_offset", { ascending: true })
      .order("slot_index", { ascending: true }),
    loadRetainerEntityTabMeta_(supabase, sbCtx, "Confirmed", { isJcHint: Boolean(job.is_job_costing) }),
    getToleranceValues(null, sbCtx.masterSheetId || clientSheetId, {
      clientName: sbCtx.clientName,
      clientId: sbCtx.clientId,
    }).catch(() => ({ defaultDaysToPay: 30 })),
  ]);
  if (invRes.error) throw new Error(`Failed loading variable retainer month invoices: ${invRes.error.message}`);
  if (expRes.error) throw new Error(`Failed loading variable retainer month expenses: ${expRes.error.message}`);

  let headerRow = tabMetaRes?.headerRow || [];
  const isJobCosting =
    Boolean(job.is_job_costing) ||
    Boolean(tabMetaRes?.isJobCosting) ||
    isJobCostingStyle({ headers: headerRow });
  if (headerRow.length === 0 && isPureRelationalCtx_(sbCtx)) {
    headerRow = buildCanonicalJobTabHeaderRow("Confirmed", { isJobCosting });
  }
  const defaultDaysToPay = parseNonNegDays_(tolerance?.defaultDaysToPay, 30);
  const invoices = invRes.data || [];
  const expenses = expRes.data || [];
  const safeJobRow = parseValidRowNum_(job.sheet_row_num) ?? 2;
  const proj = projectSingleConfirmedRetainerGrid_(
    { job, invoices, expenses, periods: [], headerRow, isJobCosting },
    safeJobRow
  );
  const row = proj.parentRow;
  const fRow = proj.formulasGrid?.[safeJobRow - 1] || [];

  const vrMeta = parseVariableRetainerTag(row[30]);
  if (!vrMeta || !String(row[35] || "").toLowerCase().includes("retainer")) {
    return {
      handled: true,
      statusCode: 400,
      success: false,
      error: "Selected item is not a variable retainer month.",
    };
  }

  const extLinksForRow = await getJobExternalSheetLinks({
    clientId: sbCtx.clientId,
    jobUuid: job.id,
    tabName: "Confirmed",
    rowNum: job.sheet_row_num,
  }).catch(() => null);

  const retMod = await import("./retainers.js");
  const curRevNum = Math.round(safeMoneyCell_(retMod, row, 32, 8, isJobCosting) * 100) / 100;
  const curDCNum = Math.round(safeMoneyCell_(retMod, row, 33, 10, isJobCosting) * 100) / 100;
  const hasExplicitRev = revenue !== undefined && revenue !== null && String(revenue).trim() !== "";
  const hasExplicitDc = directCosts !== undefined && directCosts !== null && String(directCosts).trim() !== "";
  const targetRev = extLinksForRow?.revenue
    ? curRevNum
    : resetToBase
      ? vrMeta.baseRev
      : hasExplicitRev
        ? Math.round((parseFloat(String(revenue).replace(/[£$€,\s]/g, "")) || 0) * 100) / 100
        : curRevNum;
  const targetDC = extLinksForRow?.directCosts
    ? curDCNum
    : resetToBase
      ? vrMeta.baseDC
      : hasExplicitDc
        ? Math.round((parseFloat(String(directCosts).replace(/[£$€,\s]/g, "")) || 0) * 100) / 100
        : curDCNum;

  if (targetRev < 0 || targetDC < 0) {
    return { handled: true, statusCode: 400, success: false, error: "Revenue and direct costs cannot be negative." };
  }

  const revColIdx0 = 32;
  const dcColIdx0 = isJobCosting ? 10 : 33;
  const revFormula = String(fRow[revColIdx0] ?? job.custom_formulas?.[`0:${revColIdx0}`] ?? "").trim();
  const dcFormula = String(fRow[dcColIdx0] ?? job.custom_formulas?.[`0:${dcColIdx0}`] ?? "").trim();
  const revHasFormula = revFormula.startsWith("=");
  const dcHasFormula = dcFormula.startsWith("=");
  const dcIsDefaultJcFormula = isOverridableJobCostingDefaultFormula_("Confirmed", dcColIdx0, dcFormula, isJobCosting);

  const revChanged = !extLinksForRow?.revenue && Math.abs(targetRev - curRevNum) > 0.005;
  const dcChanged = !extLinksForRow?.directCosts && Math.abs(targetDC - curDCNum) > 0.005;

  const formulaConflicts = [];
  if (revChanged && revHasFormula) {
    formulaConflicts.push({
      fieldName: "Revenue",
      colLetter: "AG",
      rowNum: safeJobRow,
      formula: revFormula,
      isExternalOrCustomTab: formulaRefsExternalOrCustomTab_(revFormula),
    });
  }
  if (dcChanged && dcHasFormula && !dcIsDefaultJcFormula) {
    formulaConflicts.push({
      fieldName: "Direct costs",
      colLetter: isJobCosting ? "K" : "AH",
      rowNum: safeJobRow,
      formula: dcFormula,
      isExternalOrCustomTab: formulaRefsExternalOrCustomTab_(dcFormula),
    });
  }
  if (formulaConflicts.length > 0 && !confirmFormulaOverride) {
    return buildFormulaOverrideWarningResponse({
      conflicts: formulaConflicts,
      isSysAdmin: Boolean(isSysAdmin),
    });
  }

  const newOverrideRev = extLinksForRow?.revenue
    ? Boolean(vrMeta.overrideRev)
    : resetToBase
      ? false
      : hasExplicitRev
        ? Math.abs(targetRev - vrMeta.baseRev) > 0.005
        : Boolean(vrMeta.overrideRev);
  const newOverrideDc = extLinksForRow?.directCosts
    ? Boolean(vrMeta.overrideDc)
    : resetToBase
      ? false
      : hasExplicitDc
        ? Math.abs(targetDC - vrMeta.baseDC) > 0.005
        : Boolean(vrMeta.overrideDc);

  const newTag = formatVariableRetainerTag({
    ...vrMeta,
    overrideRev: newOverrideRev,
    overrideDc: newOverrideDc,
  });

  const nextScalars = { ...(job.raw_scalars || {}), "30": newTag };
  const nextCustomFormulas = { ...(job.custom_formulas || {}) };
  const nextExtra = job.extra_fields && typeof job.extra_fields === "object" ? { ...job.extra_fields } : {};
  const nextOverrides =
    nextExtra._formulaOverrides && typeof nextExtra._formulaOverrides === "object"
      ? { ...nextExtra._formulaOverrides }
      : {};
  let formulaOverridden = false;
  const nowIso = new Date().toISOString();

  const nextJobPatch = { uneven_split: newTag, raw_scalars: nextScalars };

  const shouldOverrideRevFormula = Boolean(revHasFormula && revChanged && confirmFormulaOverride);
  if (!extLinksForRow?.revenue && (!revHasFormula || shouldOverrideRevFormula)) {
    nextJobPatch.revenue = targetRev;
    nextScalars[String(revColIdx0)] = String(targetRev);
    if (shouldOverrideRevFormula) {
      delete nextCustomFormulas[`0:${revColIdx0}`];
      delete nextCustomFormulas[`fg:0:${revColIdx0}`];
      nextOverrides[`0:${revColIdx0}`] = { formula: revFormula, overriddenAt: nowIso };
      formulaOverridden = true;
    }
  }

  const shouldOverrideDcFormula = Boolean(dcHasFormula && dcChanged && confirmFormulaOverride && !dcIsDefaultJcFormula);
  if (!extLinksForRow?.directCosts && (!dcHasFormula || shouldOverrideDcFormula)) {
    nextJobPatch.direct_costs = targetDC;
    if (isJobCosting) {
      nextJobPatch.jc_contractor_costs = targetDC > 0 ? targetDC : null;
      if (targetDC > 0) nextScalars["10"] = String(targetDC);
      else delete nextScalars["10"];
    } else {
      nextScalars["33"] = String(targetDC);
    }
    if (shouldOverrideDcFormula) {
      delete nextCustomFormulas[`0:${dcColIdx0}`];
      delete nextCustomFormulas[`fg:0:${dcColIdx0}`];
      nextOverrides[`0:${dcColIdx0}`] = { formula: dcFormula, overriddenAt: nowIso };
      formulaOverridden = true;
    }
  }

  if (formulaOverridden) {
    nextExtra._formulaOverrides = nextOverrides;
    nextJobPatch.custom_formulas = nextCustomFormulas;
    nextJobPatch.extra_fields = nextExtra;
  }

  const spMonth = splitEntityFormulasAndNotes({
    entityType: "job",
    record: { ...job, ...nextJobPatch },
    tabName: "Confirmed",
  });
  nextJobPatch.field_formulas = spMonth.fieldFormulas;
  nextJobPatch.field_notes = spMonth.fieldNotes;

  const { error: updMonthErr } = await supabase
    .from("pulse_jobs")
    .update(nextJobPatch)
    .eq("id", job.id)
    .eq("client_id", sbCtx.clientId);
  if (updMonthErr) throw new Error(`Failed updating variable retainer month: ${updMonthErr.message}`);

  const s1Ref = String(row[42] ?? "").trim();
  const s1Status = String(row[45] ?? "").trim().toLowerCase();
  const apFormula = String(fRow[41] ?? "").trim();
  if (
    (!s1Ref || isPlaceholderInvoice(s1Ref, s1Status)) &&
    !s1Status.includes("sent") &&
    !s1Status.includes("paid") &&
    !apFormula.startsWith("=")
  ) {
    const slot1 = invoices.find((inv) => Number(inv.row_offset) === 0 && Number(inv.slot_index) === 0);
    if (slot1?.id) {
      const { error: uInvErr } = await supabase
        .from("pulse_job_invoices")
        .update({
          amount: targetRev,
          raw_cells: [targetRev, slot1.invoice_ref || "", slot1.send_date || "", slot1.days_to_pay ?? defaultDaysToPay, slot1.status || "", slot1.of_which_recharged || "", slot1.cost_month || ""],
        })
        .eq("id", slot1.id)
        .eq("client_id", sbCtx.clientId);
      if (uInvErr) throw new Error(`Failed updating variable retainer month invoice: ${uInvErr.message}`);
    } else {
      const { error: iInvErr } = await supabase.from("pulse_job_invoices").insert({
        job_id: job.id,
        client_id: sbCtx.clientId,
        client_name: sbCtx.clientName,
        row_offset: 0,
        slot_index: 0,
        slot_order: 0,
        amount: targetRev,
        of_which_recharged: 0,
        invoice_ref: "",
        send_date: "",
        days_to_pay: defaultDaysToPay,
        status: "",
        cost_month: "",
        description: "",
        is_placeholder: true,
        raw_cells: [targetRev, "", "", defaultDaysToPay, "", "", ""],
        custom_formulas: {},
        field_formulas: {},
        cell_notes: {},
        field_notes: {},
      });
      if (iInvErr) throw new Error(`Failed inserting variable retainer month invoice: ${iInvErr.message}`);
    }
  }

  await rebalanceVariableRetainerAutoPlaceholderExpense_(supabase, sbCtx, {
    job: { ...job, ...nextJobPatch },
    monthStart: parseSheetDate(row[37] || job.start_date),
    targetDC: nextJobPatch.direct_costs ?? targetDC,
    existingExps: expenses,
    expDay: parseInt(tolerance?.retainerExpenseDay, 10) > 0 ? Math.min(28, parseInt(tolerance.retainerExpenseDay, 10)) : 28,
    defaultDaysToPay,
    vatClean: String(row[34] || job.vat_applicable || "Yes"),
    defaultDirectCostVat: tolerance?.defaultDirectCostVat,
  });

  await syncPureRetainerJobSemanticFormulasDirect_(supabase, sbCtx, {
    tabName: "Confirmed",
    jobIds: [job.id],
  });
  await syncJobBridgeLayoutAfterDirectWrite(supabase, sbCtx, { tabName: "Confirmed", jobId: job.id, repackSlots: false });
  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Confirmed"], { deferComparisonRecompute: true });

  return {
    handled: true,
    success: true,
    rowNum: parseValidRowNum_(job.sheet_row_num),
    revenue: targetRev,
    directCosts: targetDC,
    overrideRev: newOverrideRev,
    overrideDc: newOverrideDc,
    clientName: sbCtx.clientName,
    masterSheetId: sbCtx.masterSheetId,
  };
}

export async function saveVariableRetainerSeriesDirect({
  clientSheetId,
  masterSheetId = "",
  clientName = "",
  job = null,
}) {
  if (!clientSheetId || !job) return { handled: false };
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "jobs")) return { handled: false };
  if (masterSheetId && !sbCtx.masterSheetId) sbCtx.masterSheetId = masterSheetId;

  const retMod = await import("./retainers.js");
  const newClient = String(job.client || "").trim();
  const newSeriesName = String(job.jobName || "").replace(/[\r\n\t]+/g, " ").replace(/\|/g, "-").trim();
  if (!newClient || !newSeriesName) {
    return { handled: true, statusCode: 400, success: false, error: "Client name and job name are required." };
  }

  const newBaseRev = Math.round(retMod.retParseMoney(job.revenue) * 100) / 100;
  const newBaseDC = Math.round(retMod.retParseMoney(job.directCosts) * 100) / 100;
  if (!(newBaseRev > 0) || newBaseDC < 0) {
    return {
      handled: true,
      statusCode: 400,
      success: false,
      error: "Base monthly revenue must be greater than zero and direct costs cannot be negative.",
    };
  }

  const supabase = getSupabaseAdmin();
  const searchClient = String(job.originalClient || newClient).trim();
  const searchSeries = String(job.originalSeriesName || newSeriesName).trim();

  const [targetSeries, tolerance, extLinksSeriesMap] = await Promise.all([
    loadVariableRetainerSeriesDirect_(supabase, sbCtx, {
      jobUuid: job.jobUuid || null,
      retainerSeriesId: job.retainerSeriesId || null,
      client: searchClient,
      seriesName: searchSeries,
    }),
    getToleranceValues(null, sbCtx.masterSheetId || clientSheetId, {
      clientName: sbCtx.clientName,
      clientId: sbCtx.clientId,
    }).catch(() => ({
      defaultDaysToPay: 30,
      retainerExpenseDay: 28,
    })),
    getExternalSheetLinksMapForClient(sbCtx.clientId).catch(() => ({ byTabRow: {}, byJobId: {} })),
  ]);

  if (!targetSeries || targetSeries.months.length === 0) {
    return { handled: true, statusCode: 404, success: false, error: "Variable retainer series not found." };
  }

  const isJobCosting = targetSeries.isJobCosting;
  const isNoEnd = Boolean(job.noEndDate || isNoEndDateSentinel(job.endDate));
  const parsedEnd = isNoEnd ? new Date(2050, 11, 31) : retMod.retParseSheetDate(job.endDate);
  if (!parsedEnd) {
    return { handled: true, statusCode: 400, success: false, error: "Invalid end date" };
  }
  const firstMonthStart =
    targetSeries.startDateObj ||
    targetSeries.months[0]?.startDate ||
    safeDateCell_(retMod, targetSeries.months[0]?.row, 37, 5, isJobCosting);
  if (!isNoEnd && firstMonthStart && parsedEnd.getTime() < firstMonthStart.getTime()) {
    return { handled: true, statusCode: 400, success: false, error: "End date cannot be earlier than start date." };
  }
  const formattedEnd = retMod.retFmtDate(parsedEnd);
  const newEndMonthVal = parsedEnd.getFullYear() * 12 + parsedEnd.getMonth();

  const parsedSendDay = parseInt(job.sendDay, 10);
  const newSendDay =
    !isNaN(parsedSendDay) && parsedSendDay >= 1 && parsedSendDay <= 31
      ? Math.min(31, parsedSendDay)
      : targetSeries.sendDay || 28;
  const defaultDaysToPay = parseNonNegDays_(tolerance?.defaultDaysToPay, 30);
  const expDay = parseInt(tolerance?.retainerExpenseDay, 10) > 0 ? Math.min(28, parseInt(tolerance.retainerExpenseDay, 10)) : 28;

  let effMonthVal = null;
  if (job.effectiveMonth && /^\d{4}-\d{2}$/.test(String(job.effectiveMonth).trim())) {
    const [ey, em] = String(job.effectiveMonth).trim().split("-").map(Number);
    effMonthVal = ey * 12 + (em - 1);
  }

  const rowsToTrim = [];
  const keptMonthsRaw = [];
  for (const m of targetSeries.months) {
    const mStart = m.startDate || safeDateCell_(retMod, m.row, 37, 5, isJobCosting);
    if (!mStart) continue;
    const mMonthVal = mStart.getFullYear() * 12 + mStart.getMonth();
    if (mMonthVal > newEndMonthVal) rowsToTrim.push(m);
    else keptMonthsRaw.push({ ...m, mStart, mMonthVal });
  }

  for (const m of rowsToTrim) {
    const checkRows = [{ rowNum: m.rowNum, row: m.row }, ...m.overflowRows];
    const blocked = checkRows.find((cr) => retMod.retRowHasRealData(cr.row));
    if (blocked) {
      return {
        handled: true,
        statusCode: 400,
        success: false,
        blocked: true,
        error: `Cannot shorten this variable retainer - month ending ${retMod.retFmtDate(m.startDate || new Date())} already has a real invoice or expense recorded.`,
      };
    }
  }

  const parseYmKey_ = (raw) => {
    const m = /^(\d{4})-(\d{2})$/.exec(String(raw || "").trim());
    return m ? Number(m[1]) * 12 + (Number(m[2]) - 1) : null;
  };
  const rowCountByPhysical = new Map();
  for (const m of keptMonthsRaw) {
    if (Number.isInteger(m.physicalRowNum) && m.physicalRowNum >= 2) {
      rowCountByPhysical.set(m.physicalRowNum, (rowCountByPhysical.get(m.physicalRowNum) || 0) + 1);
    }
  }
  const monthById = new Map();
  const monthByRow = new Map();
  const monthByYm = new Map();
  for (const m of keptMonthsRaw) {
    if (m.job?.id) monthById.set(m.job.id, m);
    if (Number.isInteger(m.physicalRowNum) && m.physicalRowNum >= 2 && rowCountByPhysical.get(m.physicalRowNum) === 1) {
      monthByRow.set(m.physicalRowNum, m);
    }
    monthByYm.set(m.mMonthVal, m);
  }
  const nowDt = new Date();
  const curYm = nowDt.getFullYear() * 12 + nowDt.getMonth();
  const fallbackMonth = monthByYm.get(curYm) || keptMonthsRaw[0];

  const resolveVarTargetMonth_ = (item, dtStr) => {
    const jId = item?.jobUuid || item?.monthJobUuid || "";
    let targetM = jId ? monthById.get(jId) || null : null;
    if (!targetM) {
      const ymVal = parseYmKey_(item?.monthKey || item?.periodYm || item?.ym);
      if (ymVal !== null) targetM = monthByYm.get(ymVal) || null;
    }
    if (!targetM && item?.monthRowNumber) {
      targetM = monthByRow.get(Number(item.monthRowNumber)) || null;
    }
    if (!targetM && dtStr) {
      const pd = retMod.retParseSheetDate(dtStr);
      if (pd) targetM = monthByYm.get(pd.getFullYear() * 12 + pd.getMonth()) || null;
    }
    return targetM || fallbackMonth || null;
  };

  const incomingInvsByJobId = new Map();
  for (const inv of Array.isArray(job.invoices) ? job.invoices : []) {
    const amtNum = Math.round(retMod.retParseMoney(inv.amount) * 100) / 100;
    const refStr = String(inv.ref || "").trim();
    const dtStr = String(inv.sendDate || "").trim();
    const rechNum = Math.round(retMod.retParseMoney(inv.ofWhichRechgd) * 100) / 100;
    if (!refStr && amtNum === 0 && !dtStr && rechNum === 0) continue;

    const targetM = resolveVarTargetMonth_(inv, dtStr);
    if (!targetM) continue;
    const tKey = targetM.job.id;
    if (!incomingInvsByJobId.has(tKey)) incomingInvsByJobId.set(tKey, []);
    incomingInvsByJobId.get(tKey).push({
      amount: amtNum,
      ref: refStr,
      sendDate: dtStr ? retMod.retFmtDate(retMod.retParseSheetDate(dtStr)) || dtStr : "",
      days: String(parseNonNegDays_(inv.days, defaultDaysToPay)),
      status: canonicalizeInvoiceStatus(String(inv.status || "").trim()),
      ofWhichRechgd: rechNum,
      costMonth: String(inv.costMonth || "").trim(),
    });
  }

  const incomingExpsByJobId = new Map();
  for (const exp of Array.isArray(job.directExpenses) ? job.directExpenses : []) {
    const amtNum = Math.round(retMod.retParseMoney(exp.amount) * 100) / 100;
    const descStr = String(exp.desc || "").trim();
    const dtStr = String(exp.recDate || "").trim();
    const appIdStr = String(exp.appId || "").trim();
    if (!descStr && amtNum === 0 && !dtStr && !appIdStr) continue;

    const targetM = resolveVarTargetMonth_(exp, dtStr);
    if (!targetM) continue;
    const tKey = targetM.job.id;
    if (!incomingExpsByJobId.has(tKey)) incomingExpsByJobId.set(tKey, []);
    incomingExpsByJobId.get(tKey).push({
      desc: descStr,
      amount: amtNum,
      vat: String(exp.vat || "Yes").trim() || "Yes",
      recDate: dtStr ? retMod.retFmtDate(retMod.retParseSheetDate(dtStr)) || dtStr : "",
      days: String(parseNonNegDays_(exp.days, defaultDaysToPay)),
      status: canonicalizeExpenseStatus(String(exp.status || "").trim()),
      appId: appIdStr,
    });
  }

  const readExistingInvsForMonth_ = (m) => {
    const out = [];
    for (const rArr of [m.row, ...m.overflowRows.map((o) => o.row)]) {
      for (const base of [41, 48, 55]) {
        const amt = Math.round(retMod.retParseMoney(rArr[base]) * 100) / 100;
        const ref = String(rArr[base + 1] ?? "").trim();
        const sd = rArr[base + 2] ? retMod.retFmtDate(retMod.retParseSheetDate(rArr[base + 2])) || String(rArr[base + 2]).trim() : "";
        const days = String(rArr[base + 3] ?? "").trim();
        const st = canonicalizeInvoiceStatus(String(rArr[base + 4] ?? "").trim());
        const rech = Math.round(retMod.retParseMoney(rArr[base + 5]) * 100) / 100;
        const cm = String(rArr[base + 6] ?? "").trim();
        if (ref || amt !== 0 || sd || rech !== 0) {
          out.push({ amount: amt, ref, sendDate: sd, days, status: st, ofWhichRechgd: rech, costMonth: cm });
        }
      }
    }
    return out;
  };

  const readExistingExpsForMonth_ = (m) => {
    const out = [];
    for (const rArr of [m.row, ...m.overflowRows.map((o) => o.row)]) {
      for (const base of [75, 82, 89]) {
        const desc = String(rArr[base] ?? "").trim();
        const amt = Math.round(retMod.retParseMoney(rArr[base + 1]) * 100) / 100;
        const vatV = String(rArr[base + 2] ?? "").trim();
        const rd = rArr[base + 3] ? retMod.retFmtDate(retMod.retParseSheetDate(rArr[base + 3])) || String(rArr[base + 3]).trim() : "";
        const days = String(rArr[base + 4] ?? "").trim();
        const st = canonicalizeExpenseStatus(String(rArr[base + 5] ?? "").trim());
        const appId = String(rArr[base + 6] ?? "").trim();
        if (desc || amt !== 0 || rd || appId) {
          out.push({ desc, amount: amt, vat: vatV, recDate: rd, days, status: st, appId });
        }
      }
    }
    return out;
  };

  const invListChanged_ = (a, b) => {
    if (a.length !== b.length) return true;
    for (let idx = 0; idx < a.length; idx++) {
      if (
        Math.abs((a[idx].amount || 0) - (b[idx].amount || 0)) > 0.01 ||
        a[idx].ref !== b[idx].ref ||
        a[idx].sendDate !== b[idx].sendDate ||
        parseNonNegDays_(a[idx].days, defaultDaysToPay) !== parseNonNegDays_(b[idx].days, defaultDaysToPay) ||
        a[idx].status !== b[idx].status ||
        Math.abs((a[idx].ofWhichRechgd || 0) - (b[idx].ofWhichRechgd || 0)) > 0.01 ||
        a[idx].costMonth !== b[idx].costMonth
      ) {
        return true;
      }
    }
    return false;
  };

  const expListChanged_ = (a, b) => {
    if (a.length !== b.length) return true;
    for (let idx = 0; idx < a.length; idx++) {
      if (
        a[idx].desc !== b[idx].desc ||
        Math.abs((a[idx].amount || 0) - (b[idx].amount || 0)) > 0.01 ||
        String(a[idx].vat || "Yes") !== String(b[idx].vat || "Yes") ||
        a[idx].recDate !== b[idx].recDate ||
        parseNonNegDays_(a[idx].days, defaultDaysToPay) !== parseNonNegDays_(b[idx].days, defaultDaysToPay) ||
        a[idx].status !== b[idx].status ||
        a[idx].appId !== b[idx].appId
      ) {
        return true;
      }
    }
    return false;
  };

  const forecastEditByJobId = new Map();
  const forecastEditByYm = new Map();
  const forecastEditByRow = new Map();
  for (const vf of Array.isArray(job.varMonthForecasts) ? job.varMonthForecasts : []) {
    const vfJobId = vf?.jobUuid || vf?.id || "";
    if (vfJobId) forecastEditByJobId.set(vfJobId, vf);
    const vfYm = parseYmKey_(vf?.monthKey || vf?.periodYm || vf?.ym);
    if (vfYm !== null) forecastEditByYm.set(vfYm, vf);
    const rn = parseInt(vf?.rowNumber, 10);
    if (rn >= 2 && monthByRow.has(rn)) forecastEditByRow.set(rn, vf);
  }

  const cleanProjectCode = sanitizeFormulaInput(String(job.projectCode ?? "").trim());
  const cleanLeadSrc = sanitizeFormulaInput(String(job.leadSource ?? "").trim());
  const cleanVat = sanitizeFormulaInput(String(job.vat || "Yes").trim() || "Yes");
  const cleanProdLine = sanitizeFormulaInput(String(job.productLine ?? "").trim());
  const parsedDateConf = job.dateConfirmed ? retMod.retParseSheetDate(job.dateConfirmed) : null;
  const formattedDateConf = parsedDateConf ? retMod.retFmtDate(parsedDateConf) : "";
  const hasAnyExistingDateConf = keptMonthsRaw.some((km) => String(km.row[3] ?? "").trim() !== "");
  const safeClientCell = sanitizeFormulaInput(newClient);

  let childCountChanged = false;
  const allMonthInvs = [];
  const allMonthExps = [];
  const monthPlans = keptMonthsRaw.map((m) => {
    const nextInvs = incomingInvsByJobId.get(m.job.id) || [];
    const curInvs = readExistingInvsForMonth_(m);
    const nextExps = incomingExpsByJobId.get(m.job.id) || [];
    const curExps = readExistingExpsForMonth_(m);
    const invsChanged = invListChanged_(curInvs, nextInvs);
    const expsChanged = expListChanged_(curExps, nextExps);
    const effInvs = invsChanged ? nextInvs : curInvs;
    const effExps = expsChanged ? nextExps : curExps;
    for (const i of effInvs) allMonthInvs.push(i.ref);
    for (const e of effExps) allMonthExps.push(e.appId);
    return { m, nextInvs, nextExps, invsChanged, expsChanged, curInvs, curExps };
  });

  const { invFkByRef, expFkByExtId } = await resolveSlotFkMapsDirect_(supabase, sbCtx.clientId, {
    invoiceRefs: allMonthInvs.map((r) => stripSheetTextEscape(r)).filter(Boolean),
    expenseIds: allMonthExps.filter(Boolean),
  });

  for (let idx = 0; idx < monthPlans.length; idx++) {
    const plan = monthPlans[idx];
    const { m, nextInvs, nextExps, invsChanged, expsChanged, curInvs, curExps } = plan;
    const rowExtLinks =
      extLinksSeriesMap?.byJobId?.[m.job.id] ||
      (Number.isInteger(m.physicalRowNum) && m.physicalRowNum >= 2
        ? extLinksSeriesMap?.byTabRow?.[`Confirmed:${m.physicalRowNum}`]
        : null) ||
      null;
    const fRow = m.formRow || [];
    const mJobName = formatVarRetainerMonthJobName(newSeriesName, m.mStart);
    const safeJobCell = sanitizeFormulaInput(mJobName);
    const hadDateConf = String(m.row[3] ?? "").trim() !== "";
    const isEffectiveBase = effMonthVal === null || m.mMonthVal >= effMonthVal;

    const effInvs = invsChanged ? nextInvs : curInvs;
    const realInvs = effInvs.filter((inv) => {
      const r = String(inv.ref || "").trim();
      const st = String(inv.status || "").trim().toLowerCase();
      return (r && !isPlaceholderInvoice(r, st)) || st.includes("sent") || st.includes("paid");
    });
    const realInvFeeTotal =
      Math.round(realInvs.reduce((s, inv) => s + Math.max(0, (inv.amount || 0) - (inv.ofWhichRechgd || 0)), 0) * 100) /
      100;

    const effExps = expsChanged ? nextExps : curExps;
    const realBillsTotal =
      Math.round(
        effExps
          .filter((exp) => {
            const st = String(exp.status || "").trim().toLowerCase();
            return (
              (exp.amount || 0) > 0 &&
              (!isPlaceholderExpense(exp.appId, exp.desc, st) || st === "paid" || st === "received")
            );
          })
          .reduce((s, exp) => s + (exp.amount || 0), 0) * 100
      ) / 100;

    const curRev = Math.round(safeMoneyCell_(retMod, m.row, 32, 8, isJobCosting) * 100) / 100;
    const curDC = Math.round(safeMoneyCell_(retMod, m.row, 33, 10, isJobCosting) * 100) / 100;
    const curRech = Math.round(retMod.retParseMoney(m.row[17]) * 100) / 100;
    const curJcContractor = isJobCosting ? Math.round(retMod.retParseMoney(m.row[10]) * 100) / 100 : curDC;
    const curJcExternal = isJobCosting ? Math.round(retMod.retParseMoney(m.row[16]) * 100) / 100 : 0;
    const vf =
      forecastEditByJobId.get(m.job.id) ||
      forecastEditByYm.get(m.mMonthVal) ||
      (Number.isInteger(m.physicalRowNum) && m.physicalRowNum >= 2 ? forecastEditByRow.get(m.physicalRowNum) : null) ||
      null;

    let targetRev = curRev;
    let targetDC = curDC;
    let targetRech = curRech;
    let targetJcContractor = curJcContractor;
    let targetJcExternal = curJcExternal;
    const hasJcSplitEdit = Boolean(
      isJobCosting && vf && (vf.contractorCosts !== undefined || vf.externalCosts !== undefined)
    );
    let nextOverrideRev = Boolean(m.vrMeta?.overrideRev);
    let nextOverrideDc = Boolean(m.vrMeta?.overrideDc);

    if (vf?.resetToBase) {
      targetRev = newBaseRev;
      targetDC = newBaseDC;
      targetRech = 0;
      targetJcContractor = newBaseDC;
      targetJcExternal = 0;
      nextOverrideRev = false;
      nextOverrideDc = false;
    } else {
      const uiRev = vf ? Math.round(retMod.retParseMoney(vf.revenue) * 100) / 100 : curRev;
      const uiOrigRev = vf ? Math.round(retMod.retParseMoney(vf.origRevenue) * 100) / 100 : curRev;
      const uiDc = vf ? Math.round(retMod.retParseMoney(vf.directCosts) * 100) / 100 : curDC;
      const uiOrigDc = vf ? Math.round(retMod.retParseMoney(vf.origDirectCosts) * 100) / 100 : curDC;

      if (vf && Math.abs(uiRev - uiOrigRev) > 0.01) {
        targetRev = uiRev;
        nextOverrideRev = Math.abs(uiRev - newBaseRev) > 0.005;
      } else if (isEffectiveBase && realInvs.length === 0 && !nextOverrideRev) {
        targetRev = newBaseRev;
      }

      if (hasJcSplitEdit) {
        targetJcContractor = vf.contractorCosts !== undefined
          ? Math.max(0, Math.round(retMod.retParseMoney(vf.contractorCosts) * 100) / 100)
          : curJcContractor;
        targetJcExternal = vf.externalCosts !== undefined
          ? Math.max(0, Math.round(retMod.retParseMoney(vf.externalCosts) * 100) / 100)
          : curJcExternal;
        const splitTotalDc = Math.round((targetJcContractor + targetJcExternal) * 100) / 100;
        if (Math.abs(splitTotalDc - uiOrigDc) > 0.01 || Math.abs(targetJcContractor - curJcContractor) > 0.01 || Math.abs(targetJcExternal - curJcExternal) > 0.01) {
          targetDC = splitTotalDc;
          nextOverrideDc = Math.abs(targetDC - newBaseDC) > 0.005;
        }
      } else if (vf && Math.abs(uiDc - uiOrigDc) > 0.01) {
        targetDC = uiDc;
        nextOverrideDc = Math.abs(uiDc - newBaseDC) > 0.005;
      } else if (isEffectiveBase && !nextOverrideDc && realBillsTotal <= newBaseDC + 0.01) {
        targetDC = newBaseDC;
      }

      if (vf && vf.rechargedExpenses !== undefined) {
        targetRech = Math.max(0, Math.round(retMod.retParseMoney(vf.rechargedExpenses) * 100) / 100);
      }
    }

    if (invsChanged && realInvs.length > 0 && realInvFeeTotal > 0 && !vf?.resetToBase) {
      targetRev = realInvFeeTotal;
    }
    if (realBillsTotal > targetDC + 0.01) {
      targetDC = realBillsTotal;
      if (isJobCosting) {
        targetJcContractor = Math.max(0, Math.round((targetDC - targetJcExternal) * 100) / 100);
      }
    }

    const revFormula = String(fRow[32] ?? "").trim();
    const dcFormula = String(fRow[isJobCosting ? 10 : 33] ?? "").trim();
    const rechFormula = String(fRow[17] ?? "").trim();
    const apFormula = String(fRow[41] ?? "").trim();

    if (rowExtLinks?.revenue) {
      targetRev = curRev;
      nextOverrideRev = Boolean(m.vrMeta?.overrideRev);
    }
    if (rowExtLinks?.directCosts) {
      targetDC = curDC;
      targetJcContractor = curJcContractor;
      targetJcExternal = curJcExternal;
      nextOverrideDc = Boolean(m.vrMeta?.overrideDc);
    }
    if (rowExtLinks?.rechargedExpenses || rechFormula.startsWith("=")) {
      targetRech = curRech;
    }

    const monthBaseRevTag = isEffectiveBase ? newBaseRev : m.vrMeta?.baseRev ?? newBaseRev;
    const monthBaseDcTag = isEffectiveBase ? newBaseDC : m.vrMeta?.baseDC ?? newBaseDC;
    const newTag = formatVariableRetainerTag({
      seriesName: newSeriesName,
      baseRev: monthBaseRevTag,
      baseDC: monthBaseDcTag,
      endDate: formattedEnd,
      noEndDate: isNoEnd,
      sendDay: newSendDay,
      overrideRev: nextOverrideRev,
      overrideDc: nextOverrideDc,
    });

    const rowsNeededForInvs = invsChanged ? Math.max(1, Math.ceil(nextInvs.length / 3)) : 1;
    const rowsNeededForExps = expsChanged ? Math.max(1, Math.ceil(nextExps.length / 3)) : 1;
    const totalRowsNeeded = Math.max(1 + m.overflowRows.length, rowsNeededForInvs, rowsNeededForExps);
    const maxOffset = totalRowsNeeded - 1;
    if (maxOffset !== m.overflowRows.length) childCountChanged = true;

    const nextScalars = {
      ...(m.job.raw_scalars || {}),
      "0": safeClientCell,
      "1": safeJobCell,
      "2": cleanProjectCode,
      "4": cleanLeadSrc,
      "30": newTag,
      "34": cleanVat,
      "35": "Retainer",
      "36": cleanProdLine,
    };
    const nextJobPatch = {
      customer_name: safeClientCell,
      job_name: safeJobCell,
      project_code: cleanProjectCode,
      lead_source: cleanLeadSrc,
      vat_applicable: cleanVat,
      job_type: "Retainer",
      product_line: cleanProdLine,
      uneven_split: newTag,
      sheet_child_row_count: maxOffset,
      raw_scalars: nextScalars,
    };

    if (hadDateConf || (!hasAnyExistingDateConf && idx === 0 && formattedDateConf)) {
      nextJobPatch.date_confirmed = formattedDateConf;
      nextScalars["3"] = formattedDateConf;
    }

    if (!rowExtLinks?.revenue && !revFormula.startsWith("=") && Math.abs(targetRev - curRev) > 0.01) {
      nextJobPatch.revenue = targetRev;
      nextScalars["32"] = String(targetRev);
    }
    if (!rowExtLinks?.rechargedExpenses && !rechFormula.startsWith("=") && Math.abs(targetRech - curRech) > 0.01) {
      nextJobPatch.recharged_expenses = targetRech;
      if (targetRech > 0) nextScalars["17"] = String(targetRech);
      else delete nextScalars["17"];
    }
    const jcSplitChanged =
      isJobCosting &&
      (Math.abs(targetJcContractor - curJcContractor) > 0.01 || Math.abs(targetJcExternal - curJcExternal) > 0.01);
    if (!rowExtLinks?.directCosts && !dcFormula.startsWith("=") && (Math.abs(targetDC - curDC) > 0.01 || jcSplitChanged)) {
      nextJobPatch.direct_costs = targetDC;
      if (isJobCosting) {
        const effK = hasJcSplitEdit || vf?.resetToBase || targetJcExternal > 0 ? targetJcContractor : targetDC;
        nextJobPatch.jc_contractor_costs = effK > 0 ? effK : null;
        if (effK > 0) nextScalars["10"] = String(effK);
        else delete nextScalars["10"];
        nextJobPatch.jc_external_costs = targetJcExternal > 0 ? targetJcExternal : null;
        if (targetJcExternal > 0) nextScalars["16"] = String(targetJcExternal);
        else delete nextScalars["16"];
        nextScalars["33"] = String(targetDC);
      } else {
        nextScalars["33"] = String(targetDC);
      }
    }

    const nextExtra = m.job.extra_fields && typeof m.job.extra_fields === "object" ? { ...m.job.extra_fields } : {};
    for (const k of Object.keys(nextExtra)) {
      if (k.startsWith("_") || PROTOTYPE_KEYS.has(k)) continue;
      const colon = k.indexOf(":");
      if (colon > 0) {
        const off = parseInt(k.slice(0, colon), 10);
        if (Number.isInteger(off) && off > maxOffset) delete nextExtra[k];
      }
    }
    for (let off = 1; off <= maxOffset; off++) {
      nextExtra[`${off}:0`] = safeClientCell;
      nextExtra[`${off}:1`] = safeJobCell;
      nextExtra[`${off}:34`] = cleanVat;
    }
    nextJobPatch.extra_fields = nextExtra;

    const spJobSave = splitEntityFormulasAndNotes({
      entityType: "job",
      record: { ...m.job, ...nextJobPatch },
      tabName: "Confirmed",
    });
    nextJobPatch.field_formulas = spJobSave.fieldFormulas;
    nextJobPatch.field_notes = spJobSave.fieldNotes;

    const { data: savedJobRow, error: saveJErr } = await supabase
      .from("pulse_jobs")
      .update(nextJobPatch)
      .eq("id", m.job.id)
      .eq("client_id", sbCtx.clientId)
      .select("*")
      .single();
    if (saveJErr) throw new Error(`Failed saving variable retainer month: ${saveJErr.message}`);

    const existingInvs = m.invoices || [];
    const existingExps = m.expenses || [];
    const usedInvIds = new Set();
    const invUpdates = [];
    const invInserts = [];

    if (invsChanged) {
      for (let slotIdx = 0; slotIdx < nextInvs.length; slotIdx++) {
        const item = nextInvs[slotIdx];
        const rowOff = Math.floor(slotIdx / 3);
        const slotIdxInRow = slotIdx % 3;
        const refFormatted = stripSheetTextEscape(item.ref);
        const isPh = isPlaceholderInvoice(refFormatted, item.status);
        const refLow = refFormatted.toLowerCase();

        let matchedInv = null;
        if (!isPh && refLow) {
          matchedInv = existingInvs.find(
            (e) => !usedInvIds.has(e.id) && !e.is_placeholder && String(e.invoice_ref || "").trim().toLowerCase() === refLow
          ) || null;
        }
        if (!matchedInv) {
          matchedInv = existingInvs.find(
            (e) => !usedInvIds.has(e.id) && Number(e.row_offset) === rowOff && Number(e.slot_index) === slotIdxInRow
          ) || null;
        }
        if (matchedInv) usedInvIds.add(matchedInv.id);

        const firstCellFormula = slotIdx === 0 ? String(fRow[41] ?? "").trim() : "";
        const isFormulaAmt = firstCellFormula.startsWith("=");
        const daysNum = parseNonNegDays_(item.days, defaultDaysToPay);
        const preservedNotes = matchedInv?.cell_notes && typeof matchedInv.cell_notes === "object" ? { ...matchedInv.cell_notes } : {};
        const preservedFormulas =
          isFormulaAmt && matchedInv?.custom_formulas
            ? { ...matchedInv.custom_formulas }
            : (matchedInv?.custom_formulas && typeof matchedInv.custom_formulas === "object" ? { ...matchedInv.custom_formulas } : {});
        if (!isFormulaAmt && matchedInv && Math.abs((Number(item.amount) || 0) - (Number(matchedInv.amount) || 0)) > 0.005) {
          delete preservedFormulas["0"];
          delete preservedFormulas["fg:0"];
        }
        const resolvedAccInvId = !isPh && refLow
          ? (invFkByRef.get(refLow) ?? (matchedInv && String(matchedInv.invoice_ref || "").trim().toLowerCase() === refLow ? matchedInv.accounting_invoice_id : null) ?? null)
          : null;

        const rec = {
          accounting_invoice_id: resolvedAccInvId,
          row_offset: rowOff,
          slot_index: slotIdxInRow,
          slot_order: slotIdx,
          amount: item.amount,
          of_which_recharged: item.ofWhichRechgd > 0 ? item.ofWhichRechgd : 0,
          invoice_ref: refFormatted,
          send_date: sanitizeFormulaInput(item.sendDate),
          days_to_pay: daysNum,
          status: sanitizeFormulaInput(item.status),
          cost_month: sanitizeFormulaInput(item.costMonth),
          description: matchedInv?.description || "",
          is_placeholder: isPh,
          raw_cells: [
            isFormulaAmt ? firstCellFormula : item.amount,
            sanitizeFormulaInput(refFormatted),
            sanitizeFormulaInput(item.sendDate),
            daysNum,
            sanitizeFormulaInput(item.status),
            item.ofWhichRechgd > 0 ? item.ofWhichRechgd : "",
            sanitizeFormulaInput(item.costMonth),
          ],
          custom_formulas: preservedFormulas,
          cell_notes: preservedNotes,
        };
        const sp = splitEntityFormulasAndNotes({ entityType: "job_invoice", record: rec, tabName: "Confirmed" });
        const fullPayload = { ...rec, field_formulas: sp.fieldFormulas, field_notes: sp.fieldNotes };
        if (matchedInv) invUpdates.push({ id: matchedInv.id, payload: fullPayload });
        else invInserts.push({ ...fullPayload, job_id: savedJobRow.id, client_id: sbCtx.clientId, client_name: sbCtx.clientName });
      }
      const invIdsToDelete = existingInvs.filter((e) => !usedInvIds.has(e.id)).map((e) => e.id);
      if (invIdsToDelete.length > 0) {
        const { error: delInvErr } = await supabase
          .from("pulse_job_invoices")
          .delete()
          .eq("client_id", sbCtx.clientId)
          .in("id", invIdsToDelete);
        if (delInvErr) throw new Error(`Failed pruning variable retainer month invoices: ${delInvErr.message}`);
      }
      if (invUpdates.length > 0) {
        const uRes = await Promise.all(
          invUpdates.map(({ id, payload }) =>
            supabase.from("pulse_job_invoices").update(payload).eq("id", id).eq("client_id", sbCtx.clientId)
          )
        );
        for (const r of uRes) {
          if (r?.error) throw new Error(`Failed updating variable retainer month invoice: ${r.error.message}`);
        }
      }
      if (invInserts.length > 0) {
        const { error: insInvErr } = await supabase.from("pulse_job_invoices").insert(invInserts);
        if (insInvErr) throw new Error(`Failed inserting variable retainer month invoices: ${insInvErr.message}`);
      }
    } else if (realInvs.length === 0 && !apFormula.startsWith("=")) {
      const s1Ref = String(m.row[42] ?? "").trim();
      const s1Status = String(m.row[45] ?? "").trim().toLowerCase();
      if ((!s1Ref || isPlaceholderInvoice(s1Ref, s1Status)) && !s1Status.includes("sent") && !s1Status.includes("paid")) {
        const totalBillableMonth = Math.round((targetRev + targetRech) * 100) / 100;
        const maxDim = new Date(m.mStart.getFullYear(), m.mStart.getMonth() + 1, 0).getDate();
        const sendDateStr = retMod.retFmtDate(new Date(m.mStart.getFullYear(), m.mStart.getMonth(), Math.min(newSendDay, maxDim)));
        const slot1 = existingInvs.find((i) => Number(i.row_offset) === 0 && Number(i.slot_index) === 0);
        const rechCell = targetRech > 0 ? targetRech : "";
        if (slot1?.id) {
          const { error: uSlot1Err } = await supabase
            .from("pulse_job_invoices")
            .update({
              amount: totalBillableMonth,
              of_which_recharged: targetRech > 0 ? targetRech : 0,
              send_date: sendDateStr,
              raw_cells: [totalBillableMonth, slot1.invoice_ref || "", sendDateStr, slot1.days_to_pay ?? defaultDaysToPay, slot1.status || "", rechCell, slot1.cost_month || ""],
            })
            .eq("id", slot1.id)
            .eq("client_id", sbCtx.clientId);
          if (uSlot1Err) throw new Error(`Failed updating variable retainer slot 1 invoice: ${uSlot1Err.message}`);
        } else {
          const { error: iSlot1Err } = await supabase.from("pulse_job_invoices").insert({
            job_id: m.job.id,
            client_id: sbCtx.clientId,
            client_name: sbCtx.clientName,
            row_offset: 0,
            slot_index: 0,
            slot_order: 0,
            amount: totalBillableMonth,
            of_which_recharged: targetRech > 0 ? targetRech : 0,
            invoice_ref: "",
            send_date: sendDateStr,
            days_to_pay: defaultDaysToPay,
            status: "",
            cost_month: "",
            description: "",
            is_placeholder: true,
            raw_cells: [totalBillableMonth, "", sendDateStr, defaultDaysToPay, "", rechCell, ""],
            custom_formulas: {},
            field_formulas: {},
            cell_notes: {},
            field_notes: {},
          });
          if (iSlot1Err) throw new Error(`Failed inserting variable retainer slot 1 invoice: ${iSlot1Err.message}`);
        }
      }
    }

    if (expsChanged) {
      const usedExpIds = new Set();
      const expUpdates = [];
      const expInserts = [];
      for (let slotIdx = 0; slotIdx < nextExps.length; slotIdx++) {
        const item = nextExps[slotIdx];
        const rowOff = Math.floor(slotIdx / 3);
        const slotIdxInRow = slotIdx % 3;
        const cleanAppId = sanitizeFormulaInput(item.appId);
        const isPh = isPlaceholderExpense(cleanAppId, item.desc, item.status);
        const extLow = cleanAppId.toLowerCase();

        let matchedExp = null;
        if (!isPh && extLow) {
          matchedExp = existingExps.find(
            (e) => !usedExpIds.has(e.id) && !e.is_placeholder && String(e.external_app_id || "").trim().toLowerCase() === extLow
          ) || null;
        }
        if (!matchedExp) {
          matchedExp = existingExps.find(
            (e) => !usedExpIds.has(e.id) && Number(e.row_offset) === rowOff && Number(e.slot_index) === slotIdxInRow
          ) || null;
        }
        if (matchedExp) usedExpIds.add(matchedExp.id);

        const daysNum = parseNonNegDays_(item.days, defaultDaysToPay);
        const preservedNotes = matchedExp?.cell_notes && typeof matchedExp.cell_notes === "object" ? { ...matchedExp.cell_notes } : {};
        const preservedFormulas = matchedExp?.custom_formulas && typeof matchedExp.custom_formulas === "object" ? { ...matchedExp.custom_formulas } : {};
        const resolvedAccDcId = !isPh && extLow
          ? (expFkByExtId.get(extLow) ?? (matchedExp && String(matchedExp.external_app_id || "").trim().toLowerCase() === extLow ? matchedExp.accounting_direct_cost_id : null) ?? null)
          : null;

        const rec = {
          accounting_direct_cost_id: resolvedAccDcId,
          row_offset: rowOff,
          slot_index: slotIdxInRow,
          slot_order: slotIdx,
          description: sanitizeFormulaInput(item.desc),
          amount: item.amount,
          vat_applicable: sanitizeFormulaInput(item.vat || "Yes"),
          received_date: sanitizeFormulaInput(item.recDate),
          days_to_pay: daysNum,
          status: sanitizeFormulaInput(item.status),
          external_app_id: cleanAppId,
          is_placeholder: isPh,
          raw_cells: [
            sanitizeFormulaInput(item.desc),
            item.amount,
            sanitizeFormulaInput(item.vat || "Yes"),
            sanitizeFormulaInput(item.recDate),
            daysNum,
            sanitizeFormulaInput(item.status),
            cleanAppId,
          ],
          custom_formulas: preservedFormulas,
          cell_notes: preservedNotes,
        };
        const sp = splitEntityFormulasAndNotes({ entityType: "job_expense", record: rec, tabName: "Confirmed" });
        const fullPayload = { ...rec, field_formulas: sp.fieldFormulas, field_notes: sp.fieldNotes };
        if (matchedExp) expUpdates.push({ id: matchedExp.id, payload: fullPayload });
        else expInserts.push({ ...fullPayload, job_id: savedJobRow.id, client_id: sbCtx.clientId, client_name: sbCtx.clientName });
      }
      const expIdsToDelete = existingExps.filter((e) => !usedExpIds.has(e.id)).map((e) => e.id);
      if (expIdsToDelete.length > 0) {
        const { error: delExpErr } = await supabase
          .from("pulse_job_expenses")
          .delete()
          .eq("client_id", sbCtx.clientId)
          .in("id", expIdsToDelete);
        if (delExpErr) throw new Error(`Failed pruning variable retainer month expenses: ${delExpErr.message}`);
      }
      if (expUpdates.length > 0) {
        const uRes = await Promise.all(
          expUpdates.map(({ id, payload }) =>
            supabase.from("pulse_job_expenses").update(payload).eq("id", id).eq("client_id", sbCtx.clientId)
          )
        );
        for (const r of uRes) {
          if (r?.error) throw new Error(`Failed updating variable retainer month expense: ${r.error.message}`);
        }
      }
      if (expInserts.length > 0) {
        const { error: insExpErr } = await supabase.from("pulse_job_expenses").insert(expInserts);
        if (insExpErr) throw new Error(`Failed inserting variable retainer month expenses: ${insExpErr.message}`);
      }
    } else if (nextJobPatch.direct_costs !== undefined) {
      await rebalanceVariableRetainerAutoPlaceholderExpense_(supabase, sbCtx, {
        job: savedJobRow,
        monthStart: m.mStart,
        targetDC: savedJobRow.direct_costs ?? targetDC,
        existingExps,
        expDay,
        defaultDaysToPay,
        vatClean: cleanVat,
        defaultDirectCostVat: tolerance?.defaultDirectCostVat,
      });
    }

    const oldMKey = buildJobNoteKey({
      client: m.job.customer_name || "",
      jobName: m.job.job_name || "",
      projectCode: m.job.project_code || "",
      rowNumber: m.job.sheet_row_num,
    });
    const newMKey = buildJobNoteKey({
      client: safeClientCell,
      jobName: safeJobCell,
      projectCode: cleanProjectCode,
      rowNumber: m.job.sheet_row_num,
    });
    if (oldMKey !== newMKey || invsChanged || expsChanged) {
      const relinkInvs = (invsChanged ? nextInvs : curInvs).map((i) => ({ amount: i.amount, ref: i.ref, sendDate: i.sendDate }));
      const relinkExps = (expsChanged ? nextExps : curExps).map((e) => ({ desc: e.desc, amount: e.amount, recDate: e.recDate, appId: e.appId }));
      await relinkNotesForJobChange({
        clientName: sbCtx.clientName,
        oldJobKey: oldMKey,
        newJobKey: newMKey,
        newJobLabel: buildJobNoteLabel({ client: safeClientCell, jobName: safeJobCell, projectCode: cleanProjectCode }),
        invoices: relinkInvs,
        directExpenses: relinkExps,
      }).catch(() => { });
    }
  }

  // Delete trimmed tail months cleanly (including child invoices, expenses, periods, notes, bridge map)
  if (rowsToTrim.length > 0) {
    await deleteJobsAndChildrenDirect_(supabase, sbCtx, "Confirmed", rowsToTrim.map((m) => m.job.id));
  }

  // Grow future runway if extended up to min(endDate, currentMonth + 18)
  const grownJobIds = [];
  const lastKept = monthPlans[monthPlans.length - 1];
  if (lastKept) {
    const maxFutureMonthVal = nowDt.getFullYear() * 12 + nowDt.getMonth() + 18;
    const targetLastVal = Math.min(newEndMonthVal, maxFutureMonthVal);
    const lastKeptVal = lastKept.m.mMonthVal;
    if (targetLastVal > lastKeptVal) {
      const toGrow = targetLastVal - lastKeptVal;
      const allocatedGrowRows = await allocateSheetRowsAtomic(sbCtx, "confirmed", toGrow, 2, 500000);
      const aeTagNew = formatVariableRetainerTag({
        seriesName: newSeriesName,
        baseRev: newBaseRev,
        baseDC: newBaseDC,
        endDate: formattedEnd,
        noEndDate: isNoEnd,
        sendDay: newSendDay,
      });

      for (let k = 1; k <= toGrow; k++) {
        const mVal = lastKeptVal + k;
        const yr = Math.floor(mVal / 12);
        const mo = ((mVal % 12) + 12) % 12;
        const mStart = new Date(yr, mo, 1);
        const mEnd = new Date(yr, mo + 1, 0);
        const rNum = allocatedGrowRows[k - 1];
        const mJobName = formatVarRetainerMonthJobName(newSeriesName, mStart);
        const mStartStr = retMod.retFmtDate(mStart);
        const mEndStr = retMod.retFmtDate(mEnd);
        const maxDim = mEnd.getDate();
        const invDateStr = retMod.retFmtDate(new Date(yr, mo, Math.min(newSendDay, maxDim)));
        const expDateStr = retMod.retFmtDate(new Date(yr, mo, Math.min(expDay, maxDim)));

        const rawScalars = {
          "0": safeClientCell,
          "1": sanitizeFormulaInput(mJobName),
          "2": cleanProjectCode,
          "4": cleanLeadSrc,
          "30": aeTagNew,
          "34": cleanVat,
          "35": "Retainer",
          "36": cleanProdLine,
        };
        const customFormulas = {};
        if (isJobCosting) {
          rawScalars["32"] = newBaseRev;
          rawScalars["37"] = toDateRawScalar_(mStartStr);
          rawScalars["38"] = toDateRawScalar_(mEndStr);
          if (newBaseDC > 0) rawScalars["10"] = newBaseDC;
          const jcMap = getJobCostingRowFormulasLetterMap("Confirmed", rNum, { hasExplicitContractorCosts: newBaseDC > 0 });
          for (const [fCol, fStr] of Object.entries(jcMap)) {
            const cIdx = colLetterToNum(fCol) - 1;
            if (cIdx >= 0) customFormulas[`0:${cIdx}`] = fStr;
          }
        } else {
          rawScalars["32"] = newBaseRev;
          rawScalars["33"] = newBaseDC;
          rawScalars["37"] = toDateRawScalar_(mStartStr);
          rawScalars["38"] = toDateRawScalar_(mEndStr);
        }
        const jobBase = {
          client_id: sbCtx.clientId,
          client_name: sbCtx.clientName,
          tab_type: "confirmed",
          sheet_row_num: rNum,
          sheet_child_row_count: 0,
          customer_name: safeClientCell,
          job_name: sanitizeFormulaInput(mJobName),
          project_code: cleanProjectCode,
          date_confirmed: "",
          lead_source: cleanLeadSrc,
          revenue: newBaseRev,
          direct_costs: newBaseDC,
          vat_applicable: cleanVat,
          job_type: "Retainer",
          product_line: cleanProdLine,
          start_date: mStartStr,
          end_date: mEndStr,
          no_end_date: false,
          likelihood_pct: null,
          copied_to_confirmed: "",
          uneven_split: aeTagNew,
          retainer_series_id: targetSeries.retainerSeriesId,
          retainer_period_ym: parseYmKeyFromDateObj_(mStart),
          is_job_costing: isJobCosting,
          ...(isJobCosting ? { jc_start_date: "", jc_end_date: "", jc_job_revenue: null, jc_contractor_costs: newBaseDC > 0 ? newBaseDC : null } : {}),
          raw_scalars: rawScalars,
          custom_formulas: customFormulas,
          extra_fields: {},
          cell_notes: {},
        };
        const splitJ = splitEntityFormulasAndNotes({ entityType: "job", record: jobBase, tabName: "Confirmed" });
        const { data: insertedJ, error: insJErr } = await supabase
          .from("pulse_jobs")
          .insert({ ...jobBase, field_formulas: splitJ.fieldFormulas, field_notes: splitJ.fieldNotes })
          .select("id")
          .single();
        if (insJErr) throw new Error(`Failed growing variable retainer month: ${insJErr.message}`);
        grownJobIds.push(insertedJ.id);

        const { error: growInvErr } = await supabase.from("pulse_job_invoices").insert({
          job_id: insertedJ.id,
          client_id: sbCtx.clientId,
          client_name: sbCtx.clientName,
          row_offset: 0,
          slot_index: 0,
          slot_order: 0,
          amount: newBaseRev,
          of_which_recharged: 0,
          invoice_ref: "",
          send_date: invDateStr,
          days_to_pay: defaultDaysToPay,
          status: "",
          cost_month: "",
          description: "",
          is_placeholder: true,
          raw_cells: [newBaseRev, "", invDateStr, defaultDaysToPay, "", "", ""],
          custom_formulas: {},
          field_formulas: {},
          cell_notes: {},
          field_notes: {},
        });
        if (growInvErr) throw new Error(`Failed inserting grown variable retainer invoice: ${growInvErr.message}`);
        if (newBaseDC > 0) {
          const mShort = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][mo];
          const rand4 = Math.floor(1000 + Math.random() * 9000);
          const phId = `PLACE-EXP-${mShort}-${String(yr).slice(-2)}-${rand4}`;
          const { error: growExpErr } = await supabase.from("pulse_job_expenses").insert({
            job_id: insertedJ.id,
            client_id: sbCtx.clientId,
            client_name: sbCtx.clientName,
            row_offset: 0,
            slot_index: 0,
            slot_order: 0,
            description: "Placeholder - Direct cost",
            amount: newBaseDC,
            vat_applicable: resolveDirectCostPlaceholderVat({
              defaultDirectCostVat: tolerance?.defaultDirectCostVat,
              jobVat: cleanVat,
            }),
            received_date: expDateStr,
            days_to_pay: defaultDaysToPay,
            status: "",
            external_app_id: phId,
            is_placeholder: true,
            raw_cells: [
              "Placeholder - Direct cost",
              newBaseDC,
              resolveDirectCostPlaceholderVat({
                defaultDirectCostVat: tolerance?.defaultDirectCostVat,
                jobVat: cleanVat,
              }),
              expDateStr,
              defaultDaysToPay,
              "",
              phId,
            ],
            custom_formulas: {},
            field_formulas: {},
            cell_notes: {},
            field_notes: {},
          });
          if (growExpErr) throw new Error(`Failed inserting grown variable retainer expense: ${growExpErr.message}`);
        }
      }
    }
  }

  await syncVariableRetainerSeriesRecordDirect_(supabase, sbCtx, {
    existingSeriesId: targetSeries.retainerSeriesId,
    oldSeriesKey: buildVarSeriesKey_(searchClient, searchSeries),
    customerName: safeClientCell,
    seriesName: newSeriesName,
    projectCode: cleanProjectCode,
    leadSource: cleanLeadSrc,
    productLine: cleanProdLine,
    vat: cleanVat,
    baseRev: newBaseRev,
    baseDC: newBaseDC,
    sendDay: newSendDay,
    startDate: firstMonthStart ? retMod.retFmtDate(firstMonthStart) : "",
    endDate: formattedEnd,
    noEndDate: isNoEnd,
    monthJobIds: [...monthPlans.map((p) => p.m.job.id), ...grownJobIds],
  });

  await syncPureRetainerJobSemanticFormulasDirect_(supabase, sbCtx, {
    tabName: "Confirmed",
    jobIds: [...monthPlans.map((p) => p.m.job.id), ...grownJobIds],
  });
  if (childCountChanged) {
    await repackConfirmedAndSyncBridgeSafely_(sbCtx, ["Confirmed"], {
      bridgeSyncMode: "incremental",
      deferComparisonRecompute: true,
    });
  } else if ((rowsToTrim.length > 0 || grownJobIds.length > 0) && sbCtx.sheetBridgeMode !== "live") {
    await repackClientBridgeLayoutMap(sbCtx, { tabNames: ["Confirmed"], recompute: false, forceForOffBridge: true });
    await commitDirectRelationalProjectionToEngine_(sbCtx, ["Confirmed"], { deferComparisonRecompute: true });
  } else {
    await syncManyJobBridgeLayoutsAfterDirectWrite(supabase, sbCtx, {
      tabName: "Confirmed",
      jobIds: [...monthPlans.map((p) => p.m.job.id), ...grownJobIds],
      repackSlots: false,
    });
    await commitDirectRelationalProjectionToEngine_(sbCtx, ["Confirmed"], { deferComparisonRecompute: true });
  }

  return {
    handled: true,
    success: true,
    sheetName: "Confirmed",
    childRowNumbers: [],
    clientName: sbCtx.clientName,
    masterSheetId: sbCtx.masterSheetId,
    seriesName: newSeriesName,
    newClient,
    newBaseRev,
    newBaseDC,
  };
}

const CONVERT_UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function convertJobToVariableRetainerDirect(params = {}) {
  const {
    clientSheetId,
    masterSheetId = "",
    clientName = "",
    tabName = "Confirmed",
    rowNum = null,
    jobUuid = null,
    client = "",
    jobName = "",
    expectedClient = "",
    expectedJobName = "",
    expectedProjectCode = "",
    projectCode = undefined,
    leadSource = undefined,
    productLine = undefined,
    vat = undefined,
    baseRevenue = undefined,
    baseDirectCosts = undefined,
    startDate = undefined,
    endDate = undefined,
    noEndDate = false,
    invoiceSendDay = null,
    dateConfirmed = "",
    likelihood = undefined,
    isAdmin = true,
  } = params;

  const { unwrapSheetId } = await import("./sheetTokenService.js");
  const rawSheet = extractSheetIdFromUrl(clientSheetId) || clientSheetId;
  const sheetIdClean = unwrapSheetId(rawSheet) || rawSheet;
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: sheetIdClean, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "jobs")) return { handled: false };
  if (masterSheetId && !sbCtx.masterSheetId) {
    const rawMaster = extractSheetIdFromUrl(masterSheetId) || masterSheetId;
    sbCtx.masterSheetId = unwrapSheetId(rawMaster) || rawMaster;
  }

  const supabase = getSupabaseAdmin();
  const retMod = await import("./retainers.js");

  const effectiveTab = String(tabName || "").trim().toLowerCase() === "pipeline" ? "Pipeline" : "Confirmed";
  const tabType = effectiveTab.toLowerCase();
  const parsedRow = parseInt(rowNum, 10);

  const cleanCodeExpectedRaw = normText_(expectedProjectCode);
  const cleanCodeExpected = ["-", "n/a", "none"].includes(cleanCodeExpectedRaw) ? "" : cleanCodeExpectedRaw;
  const matchesExpected_ = (candidate) => {
    if (!candidate?.id) return false;
    if (expectedJobName && candidate.job_name && normText_(expectedJobName) !== normText_(candidate.job_name)) return false;
    if (expectedClient && candidate.customer_name && normText_(expectedClient) !== normText_(candidate.customer_name)) return false;
    if (cleanCodeExpected && candidate.project_code && cleanCodeExpected !== normText_(candidate.project_code)) return false;
    return true;
  };

  let job = null;
  let rowMismatchCandidate = null;
  const hasExplicitUuid = Boolean(jobUuid && CONVERT_UUID_REGEX.test(String(jobUuid)));
  if (hasExplicitUuid) {
    const { data, error } = await supabase
      .from("pulse_jobs")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("id", jobUuid)
      .maybeSingle();
    if (error) throw new Error(`Failed loading job ${jobUuid}: ${error.message}`);
    if (data?.id && String(data.tab_type || "").toLowerCase() === tabType) {
      job = data;
    }
  } else if (!Number.isNaN(parsedRow) && parsedRow >= 2) {
    const { data, error } = await supabase
      .from("pulse_jobs")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("tab_type", tabType)
      .eq("sheet_row_num", parsedRow)
      .maybeSingle();
    if (error) throw new Error(`Failed loading ${effectiveTab} row ${parsedRow}: ${error.message}`);
    if (data?.id && !matchesExpected_(data)) {
      rowMismatchCandidate = data;
    } else {
      job = data;
    }
  }

  if (!job?.id && !hasExplicitUuid && (cleanCodeExpected || expectedJobName || expectedClient)) {
    const tabJobs = [];
    for (let from = 0; ; from += 1000) {
      const { data, error: tabErr } = await supabase
        .from("pulse_jobs")
        .select("*")
        .eq("client_id", sbCtx.clientId)
        .eq("tab_type", tabType)
        .order("id", { ascending: true })
        .range(from, from + 999);
      if (tabErr) throw new Error(`Failed searching ${effectiveTab} jobs: ${tabErr.message}`);
      if (Array.isArray(data) && data.length > 0) tabJobs.push(...data);
      if (!Array.isArray(data) || data.length < 1000) break;
    }
    if (cleanCodeExpected) {
      job = tabJobs.find((j) => normText_(j.project_code) === cleanCodeExpected) || null;
    }
    if (!job && (expectedJobName || expectedClient)) {
      const nc = normText_(expectedClient);
      const nj = normText_(expectedJobName);
      job =
        tabJobs.find((j) => (!nc || normText_(j.customer_name) === nc) && (!nj || normText_(j.job_name) === nj)) ||
        null;
    }
  }

  if (!job?.id && rowMismatchCandidate?.id) {
    return {
      handled: true,
      statusCode: 409,
      success: false,
      error: "Job data has changed since it was opened. Please refresh and try again.",
    };
  }
  if (!job?.id) {
    return { handled: true, statusCode: 404, success: false, error: "Job not found." };
  }

  const [invRes, expRes, linkedDealRes, tabMetaRes, tolerance] = await Promise.all([
    supabase
      .from("pulse_job_invoices")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("job_id", job.id)
      .order("row_offset", { ascending: true })
      .order("slot_index", { ascending: true }),
    supabase
      .from("pulse_job_expenses")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("job_id", job.id)
      .order("row_offset", { ascending: true })
      .order("slot_index", { ascending: true }),
    supabase
      .from("crm_deals_raw")
      .select("id")
      .eq("client_id", sbCtx.clientId)
      .eq("matched_job_id", job.id)
      .limit(1)
      .maybeSingle(),
    loadRetainerEntityTabMeta_(supabase, sbCtx, effectiveTab, { isJcHint: Boolean(job.is_job_costing), loadKi: true }),
    getToleranceValues(null, sbCtx.masterSheetId || sheetIdClean, {
      clientName: sbCtx.clientName,
      clientId: sbCtx.clientId,
    }).catch(() => ({
      retainerInvoiceDay: 28,
      retainerExpenseDay: 28,
      defaultDaysToPay: 30,
    })),
  ]);
  if (invRes.error) throw new Error(`Failed loading job invoices: ${invRes.error.message}`);
  if (expRes.error) throw new Error(`Failed loading job expenses: ${expRes.error.message}`);
  if (linkedDealRes?.error) throw new Error(`Failed checking CRM deal link: ${linkedDealRes.error.message}`);

  const invRows = invRes.data || [];
  const expRows = expRes.data || [];
  let headerRow = tabMetaRes?.headerRow || [];
  const isJobCosting =
    Boolean(job.is_job_costing) ||
    Boolean(tabMetaRes?.isJobCosting) ||
    isJobCostingStyle({ headers: headerRow });
  if (headerRow.length === 0 && isPureRelationalCtx_(sbCtx)) {
    headerRow = buildCanonicalJobTabHeaderRow(effectiveTab, { isJobCosting });
  }

  const kiRows = tabMetaRes?.kiRows || [];
  const crmTool = (tabMetaRes?.isPureEntity
    ? String(tabMetaRes.tenantKeyInfo?.crm_tool ?? sbCtx?.metadata?.crmTool ?? "None")
    : String(kiRows[7]?.[16] ?? sbCtx?.metadata?.crmTool ?? "None")
  ).trim() || "None";
  const crmDrives = (tabMetaRes?.isPureEntity
    ? String(tabMetaRes.tenantKeyInfo?.crm_drives ?? sbCtx?.metadata?.crmDrives ?? "NA")
    : String(kiRows[8]?.[16] ?? sbCtx?.metadata?.crmDrives ?? "NA")
  ).trim() || "NA";
  const hasCrmCode = Boolean(String(job.project_code || "").trim());
  const isCrmBlocked = Boolean(
    job.extra_fields?._externalLinks?.crmDealId ||
    linkedDealRes?.data?.id ||
    (hasCrmCode && hasActiveCrmIntegration(crmTool) && isCrmDrivenTab(tabType, crmDrives))
  );
  const hasExternalSheetLinks = Boolean(
    job.extra_fields?._externalLinks?.revenue || job.extra_fields?._externalLinks?.directCosts
  );
  const existingVarTag = parseVariableRetainerTag(job.uneven_split || job.raw_scalars?.["30"]);

  const elig = evaluateVariableRetainerConversionEligibility({
    isVariableRetainer: Boolean(existingVarTag),
    isVariableRetainerSeries: false,
    isPipeline: tabType === "pipeline",
    isReadOnly: false,
    isCrmDeal: isCrmBlocked,
    copiedToConf: job.copied_to_confirmed,
    hasExternalSheetLinks,
    invoices: invRows,
    expenses: expRows,
    isAdmin,
  });

  if (!elig.eligible) {
    return {
      handled: true,
      statusCode: 400,
      success: false,
      error: elig.reason,
      code: elig.code,
    };
  }

  const finalClientRaw = String(client || job.customer_name || "").trim();
  const finalJobNameRaw = String(jobName || job.job_name || "").replace(/[\r\n\t]+/g, " ").replace(/\|/g, "-").trim();
  if (!finalClientRaw || !finalJobNameRaw) {
    return { handled: true, statusCode: 400, success: false, error: "Client name and job name are required." };
  }
  const finalClient = sanitizeFormulaInput(finalClientRaw);
  const finalJobName = sanitizeFormulaInput(finalJobNameRaw);
  const finalProjectCode = sanitizeFormulaInput(
    String(projectCode !== undefined ? projectCode : (job.project_code || "")).trim()
  );
  const finalLeadSource = sanitizeFormulaInput(
    String(leadSource !== undefined ? leadSource : (job.lead_source || "")).trim()
  );
  const finalProductLine = sanitizeFormulaInput(
    String(productLine !== undefined ? productLine : (job.product_line || "")).trim()
  );
  const finalVat = sanitizeFormulaInput(
    String(vat !== undefined ? vat : (job.vat_applicable || "Yes")).trim() || "Yes"
  );

  const rawBaseRev =
    baseRevenue !== undefined && baseRevenue !== null && String(baseRevenue).trim() !== ""
      ? baseRevenue
      : (isJobCosting ? (job.jc_job_revenue ?? job.revenue) : job.revenue);
  const rawBaseDC =
    baseDirectCosts !== undefined && baseDirectCosts !== null && String(baseDirectCosts).trim() !== ""
      ? baseDirectCosts
      : (isJobCosting ? (job.jc_contractor_costs ?? job.direct_costs) : job.direct_costs);
  const finalBaseRev = Math.round((parseFloat(String(rawBaseRev ?? 0).replace(/[£$€,\s]/g, "")) || 0) * 100) / 100;
  const finalBaseDC = Math.round((parseFloat(String(rawBaseDC ?? 0).replace(/[£$€,\s]/g, "")) || 0) * 100) / 100;
  if (!(finalBaseRev > 0) || finalBaseDC < 0) {
    return {
      handled: true,
      statusCode: 400,
      success: false,
      error: "Base monthly revenue must be greater than zero and direct costs cannot be negative.",
    };
  }

  const rawStart =
    startDate !== undefined && startDate !== null && String(startDate).trim() !== ""
      ? startDate
      : (isJobCosting ? (job.jc_start_date || job.start_date) : job.start_date);
  const parsedStart = retMod.retParseSheetDate(rawStart);
  if (!parsedStart) {
    return { handled: true, statusCode: 400, success: false, error: "Please enter a valid start date." };
  }

  const rawEndInput =
    endDate !== undefined && endDate !== null && String(endDate).trim() !== ""
      ? endDate
      : (isJobCosting ? (job.jc_end_date || job.end_date) : job.end_date);
  const finalNoEndDate = Boolean(
    noEndDate || (endDate === undefined && job.no_end_date) || isNoEndDateSentinel(rawEndInput)
  );
  const parsedEnd = finalNoEndDate ? new Date(2050, 11, 31) : retMod.retParseSheetDate(rawEndInput);
  if (!parsedEnd || parsedEnd.getTime() < parsedStart.getTime()) {
    return {
      handled: true,
      statusCode: 400,
      success: false,
      error: "End date must be on or after the start date.",
    };
  }
  const formattedStart = retMod.retFmtDate(parsedStart);
  const formattedEnd = finalNoEndDate ? NO_END_DATE_SHEET_VALUE : retMod.retFmtDate(parsedEnd);

  const b51Day = parseInt(tolerance?.retainerInvoiceDay, 10) > 0 ? parseInt(tolerance.retainerInvoiceDay, 10) : 28;
  const parsedDay = parseInt(invoiceSendDay, 10);
  const finalSendDay = !isNaN(parsedDay) && parsedDay >= 1 && parsedDay <= 31 ? parsedDay : b51Day;
  const defaultDaysToPay = parseNonNegDays_(tolerance?.defaultDaysToPay, 30);
  const expDay = parseInt(tolerance?.retainerExpenseDay, 10) > 0 ? parseInt(tolerance.retainerExpenseDay, 10) : 28;

  const oldJobKey = buildJobNoteKey({
    tabName: effectiveTab,
    client: job.customer_name || "",
    jobName: job.job_name || "",
    projectCode: job.project_code || "",
  });

  // ── PIPELINE BRANCH: update in-place with [VarRetainer] tag ──
  if (tabType === "pipeline") {
    const aeTag = formatVariableRetainerTag({
      seriesName: finalJobNameRaw,
      baseRev: finalBaseRev,
      baseDC: finalBaseDC,
      endDate: formattedEnd,
      noEndDate: finalNoEndDate,
      sendDay: finalSendDay,
    });

    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const currentMonthStart = new Date(today.getFullYear(), today.getMonth(), 1);
    const propInvDate = parsedStart < currentMonthStart ? new Date(today.getFullYear(), today.getMonth(), 5) : parsedStart;
    const propInvDateStr = retMod.retFmtDate(propInvDate);
    const propExpDateStr = retMod.retFmtDate(
      new Date(parsedStart.getFullYear(), parsedStart.getMonth(), Math.min(expDay, new Date(parsedStart.getFullYear(), parsedStart.getMonth() + 1, 0).getDate()))
    );

    const nextInvs = elig.realInvoices.map((inv) => ({
      accounting_invoice_id: inv.accounting_invoice_id || null,
      amount: inv.amount,
      of_which_recharged: inv.ofWhichRechgd || 0,
      invoice_ref: stripSheetTextEscape(inv.ref || ""),
      send_date: sanitizeFormulaInput(inv.sendDate || propInvDateStr),
      days_to_pay: parseNonNegDays_(inv.days, defaultDaysToPay),
      status: sanitizeFormulaInput(canonicalizeInvoiceStatus(inv.status || "") || ""),
      cost_month: sanitizeFormulaInput(inv.costMonth || ""),
      description: "",
      is_placeholder: false,
      cell_notes: inv.cell_notes && typeof inv.cell_notes === "object" ? { ...inv.cell_notes } : {},
      field_notes: inv.field_notes && typeof inv.field_notes === "object" ? { ...inv.field_notes } : {},
    }));
    if (nextInvs.length === 0 && finalBaseRev > 0.01) {
      const rand4 = Math.floor(1000 + Math.random() * 9000);
      const phInvRef = `PLACE-INV-VAR-${rand4}`;
      nextInvs.push({
        accounting_invoice_id: null,
        amount: finalBaseRev,
        of_which_recharged: 0,
        invoice_ref: phInvRef,
        send_date: propInvDateStr,
        days_to_pay: defaultDaysToPay,
        status: "",
        cost_month: "",
        description: "",
        is_placeholder: true,
        cell_notes: {},
        field_notes: {},
      });
    }

    const nextExps = elig.realExpenses.map((exp) => ({
      accounting_direct_cost_id: exp.accounting_direct_cost_id || null,
      description: sanitizeFormulaInput(exp.desc || exp.description || ""),
      amount: exp.amount,
      vat_applicable: sanitizeFormulaInput(exp.vat || finalVat),
      received_date: sanitizeFormulaInput(exp.recDate || propExpDateStr),
      days_to_pay: parseNonNegDays_(exp.days, defaultDaysToPay),
      status: sanitizeFormulaInput(canonicalizeExpenseStatus(exp.status || "") || ""),
      external_app_id: sanitizeFormulaInput(exp.appId || exp.transactionId || ""),
      is_placeholder: false,
      cell_notes: exp.cell_notes && typeof exp.cell_notes === "object" ? { ...exp.cell_notes } : {},
      field_notes: exp.field_notes && typeof exp.field_notes === "object" ? { ...exp.field_notes } : {},
    }));
    const realBillsTotal = Math.round(nextExps.reduce((s, e) => s + (Number(e.amount) || 0), 0) * 100) / 100;
    if (finalBaseDC - realBillsTotal > 0.05) {
      const mShort = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][parsedStart.getMonth()];
      const yShort = String(parsedStart.getFullYear()).slice(-2);
      const rand4 = Math.floor(1000 + Math.random() * 9000);
      const phExpId = `PLACE-EXP-${mShort}-${yShort}-${rand4}`;
      nextExps.push({
        accounting_direct_cost_id: null,
        description: "Placeholder - Direct cost",
        amount: Math.round((finalBaseDC - realBillsTotal) * 100) / 100,
        vat_applicable: resolveDirectCostPlaceholderVat({
          defaultDirectCostVat: tolerance?.defaultDirectCostVat,
          jobVat: finalVat,
        }),
        received_date: propExpDateStr,
        days_to_pay: defaultDaysToPay,
        status: "",
        external_app_id: phExpId,
        is_placeholder: true,
        cell_notes: {},
        field_notes: {},
      });
    }

    const maxOffset = Math.max(0, Math.ceil(nextInvs.length / 3) - 1, Math.ceil(nextExps.length / 3) - 1);
    const prevChildCount = Math.max(0, Number(job.sheet_child_row_count) || 0);
    const parsedPRowNum = Number(job.sheet_row_num);
    const pRowNum = Number.isInteger(parsedPRowNum) && parsedPRowNum >= 6 ? parsedPRowNum : 6;

    const anIsColJFormula = isJobCosting && isJobCostingColJLikelihoodFormula(job.custom_formulas?.["0:39"]);
    const hasCustomAnFormula = isJobCosting && !anIsColJFormula && String(job.custom_formulas?.["0:39"] || "").trim().startsWith("=");
    const effLikelihood =
      likelihood !== undefined && likelihood !== null && String(likelihood).trim() !== ""
        ? likelihood
        : (anIsColJFormula ? (job.jc_likelihood_input ?? job.likelihood_pct) : (job.likelihood_pct ?? job.jc_likelihood_input));
    const hasLikVal = effLikelihood !== null && effLikelihood !== undefined && String(effLikelihood).trim() !== "";
    let likNum = null;
    if (hasLikVal) {
      let parsedLik = parseFloat(String(effLikelihood).replace(/[%,\s]/g, ""));
      if (!isNaN(parsedLik)) {
        if (parsedLik > 1) parsedLik = parsedLik / 100;
        likNum = Math.max(0, Math.min(1, parsedLik));
      }
    }

    const nextScalars = {
      ...(job.raw_scalars || {}),
      "0": finalClient,
      "1": finalJobName,
      "2": finalProjectCode,
      "4": finalLeadSource,
      "30": aeTag,
      "34": finalVat,
      "35": "Retainer",
      "36": finalProductLine,
    };
    const nextFormulas = { ...(job.custom_formulas || {}) };
    const nextExtra = {};
    if (job.extra_fields && typeof job.extra_fields === "object") {
      for (const [k, v] of Object.entries(job.extra_fields)) {
        if (!/^\d+:/.test(k)) nextExtra[k] = v;
      }
    }
    for (let off = 1; off <= maxOffset; off++) {
      nextExtra[`${off}:0`] = finalClient;
      nextExtra[`${off}:1`] = finalJobName;
      nextExtra[`${off}:34`] = finalVat;
    }

    const patch = {
      customer_name: finalClient,
      job_name: finalJobName,
      project_code: finalProjectCode,
      lead_source: finalLeadSource,
      product_line: finalProductLine,
      vat_applicable: finalVat,
      job_type: "Retainer",
      revenue: finalBaseRev,
      direct_costs: finalBaseDC,
      start_date: formattedStart,
      end_date: formattedEnd,
      no_end_date: finalNoEndDate,
      uneven_split: aeTag,
      sheet_child_row_count: maxOffset,
      extra_fields: nextExtra,
    };

    if (isJobCosting) {
      nextScalars["32"] = String(finalBaseRev);
      nextScalars["37"] = formattedStart;
      nextScalars["38"] = formattedEnd;
      nextScalars["10"] = finalBaseDC > 0 ? String(finalBaseDC) : "";
      nextScalars["39"] = likNum;
      patch.jc_start_date = "";
      patch.jc_end_date = "";
      patch.jc_job_revenue = null;
      patch.jc_likelihood_input = null;
      patch.jc_contractor_costs = finalBaseDC > 0 ? finalBaseDC : null;
      patch.likelihood_pct = likNum;
      const jcMap = getJobCostingRowFormulasLetterMap("Pipeline", pRowNum, { hasExplicitContractorCosts: finalBaseDC > 0 });
      for (const [fCol, fStr] of Object.entries(jcMap)) {
        const cIdx = colLetterToNum(fCol) - 1;
        if (cIdx >= 0) nextFormulas[`0:${cIdx}`] = fStr;
      }
      if (!hasCustomAnFormula) {
        delete nextFormulas["0:39"];
        delete nextFormulas["fg:0:39"];
      }
    } else {
      nextScalars["32"] = String(finalBaseRev);
      nextScalars["33"] = String(finalBaseDC);
      nextScalars["37"] = formattedStart;
      nextScalars["38"] = formattedEnd;
      nextScalars["39"] = likNum;
      patch.likelihood_pct = likNum;
    }

    patch.raw_scalars = nextScalars;
    patch.custom_formulas = nextFormulas;
    const sp = splitEntityFormulasAndNotes({ entityType: "job", record: { ...job, ...patch }, tabName: "Pipeline" });
    patch.field_formulas = sp.fieldFormulas;
    patch.field_notes = sp.fieldNotes;

    const { error: updPipeErr } = await supabase
      .from("pulse_jobs")
      .update(patch)
      .eq("id", job.id)
      .eq("client_id", sbCtx.clientId);
    if (updPipeErr) throw new Error(`Failed converting pipeline job to variable retainer: ${updPipeErr.message}`);

    const pipeDelRes = await Promise.all([
      supabase.from("pulse_job_invoices").delete().eq("client_id", sbCtx.clientId).eq("job_id", job.id),
      supabase.from("pulse_job_expenses").delete().eq("client_id", sbCtx.clientId).eq("job_id", job.id),
    ]);
    for (const dr of pipeDelRes) {
      if (dr?.error) throw new Error(`Failed clearing pipeline slots during conversion: ${dr.error.message}`);
    }

    if (nextInvs.length > 0) {
      const invInserts = nextInvs.map((inv, idx) => {
        const rec = {
          ...inv,
          job_id: job.id,
          client_id: sbCtx.clientId,
          client_name: sbCtx.clientName,
          row_offset: Math.floor(idx / 3),
          slot_index: idx % 3,
          slot_order: idx,
          raw_cells: [
            inv.amount,
            inv.invoice_ref,
            inv.send_date,
            inv.days_to_pay,
            inv.status,
            inv.of_which_recharged > 0 ? inv.of_which_recharged : "",
            inv.cost_month || "",
          ],
          custom_formulas: {},
        };
        const spInv = splitEntityFormulasAndNotes({ entityType: "job_invoice", record: rec, tabName: "Pipeline" });
        return { ...rec, field_formulas: spInv.fieldFormulas, field_notes: spInv.fieldNotes };
      });
      const { error: pipeInvInsErr } = await supabase.from("pulse_job_invoices").insert(invInserts);
      if (pipeInvInsErr) throw new Error(`Failed inserting converted pipeline invoices: ${pipeInvInsErr.message}`);
    }

    if (nextExps.length > 0) {
      const expInserts = nextExps.map((exp, idx) => {
        const rec = {
          ...exp,
          job_id: job.id,
          client_id: sbCtx.clientId,
          client_name: sbCtx.clientName,
          row_offset: Math.floor(idx / 3),
          slot_index: idx % 3,
          slot_order: idx,
          raw_cells: [
            exp.description,
            exp.amount,
            exp.vat_applicable,
            exp.received_date,
            exp.days_to_pay,
            exp.status,
            exp.external_app_id,
          ],
          custom_formulas: {},
        };
        const spExp = splitEntityFormulasAndNotes({ entityType: "job_expense", record: rec, tabName: "Pipeline" });
        return { ...rec, field_formulas: spExp.fieldFormulas, field_notes: spExp.fieldNotes };
      });
      const { error: pipeExpInsErr } = await supabase.from("pulse_job_expenses").insert(expInserts);
      if (pipeExpInsErr) throw new Error(`Failed inserting converted pipeline expenses: ${pipeExpInsErr.message}`);
    }

    await syncPureRetainerJobSemanticFormulasDirect_(supabase, sbCtx, {
      tabName: "Pipeline",
      jobIds: [job.id],
      tenantKeyInfo: tabMetaRes?.isPureEntity ? tabMetaRes.tenantKeyInfo : null,
    });
    if (maxOffset !== prevChildCount) {
      await repackConfirmedAndSyncBridgeSafely_(sbCtx, ["Pipeline"], {
        bridgeSyncMode: "incremental",
        deferComparisonRecompute: true,
      });
    } else {
      await syncJobBridgeLayoutAfterDirectWrite(supabase, sbCtx, { tabName: "Pipeline", jobId: job.id, repackSlots: false });
      await commitDirectRelationalProjectionToEngine_(sbCtx, ["Pipeline"], { deferComparisonRecompute: true });
    }

    const newJobKey = buildJobNoteKey({
      tabName: "Pipeline",
      client: finalClient,
      jobName: finalJobName,
      projectCode: finalProjectCode,
    });
    if (oldJobKey !== newJobKey) {
      await relinkNotesForJobChange({
        clientName: sbCtx.clientName,
        oldJobKey,
        newJobKey,
        newJobLabel: buildJobNoteLabel({ client: finalClient, jobName: finalJobName, projectCode: finalProjectCode }),
        invoices: nextInvs.map((i) => ({ amount: i.amount, ref: i.invoice_ref, sendDate: i.send_date })),
        directExpenses: nextExps.map((e) => ({ desc: e.description, amount: e.amount, recDate: e.received_date, appId: e.external_app_id })),
      }).catch(() => { });
    }

    return {
      handled: true,
      success: true,
      tabName: "Pipeline",
      rowNumber: pRowNum,
      jobUuid: job.id,
      isVariableRetainer: true,
      seriesName: finalJobNameRaw,
      preservedInvoiceCount: elig.realInvoiceCount,
      preservedExpenseCount: elig.realExpenseCount,
      preservedMonthLabel: elig.actualMonthLabel,
      clientName: sbCtx.clientName,
      masterSheetId: sbCtx.masterSheetId,
    };
  }

  // ── CONFIRMED BRANCH: create monthly variable retainer series & remove old job ──
  const existingSeries = await loadVariableRetainerSeriesDirect_(supabase, sbCtx, {
    client: finalClient,
    seriesName: finalJobNameRaw,
  });
  if (existingSeries && existingSeries.months.length > 0) {
    return {
      handled: true,
      statusCode: 400,
      success: false,
      error: `A variable-rate retainer named "${finalJobNameRaw}" for ${finalClientRaw} already exists. Please use a different job name before converting.`,
    };
  }

  const parsedDateConf = dateConfirmed ? retMod.retParseSheetDate(dateConfirmed) : retMod.retParseSheetDate(job.date_confirmed);
  const effectiveDateConf = parsedDateConf ? retMod.retFmtDate(parsedDateConf) : "";
  const totalRech =
    Math.round(elig.realInvoices.reduce((s, inv) => s + Math.max(0, Number(inv.ofWhichRechgd) || 0), 0) * 100) / 100;

  const varRes = await createVariableRetainerSeriesDirect({
    clientSheetId: sheetIdClean,
    masterSheetId: sbCtx.masterSheetId || "",
    clientName: sbCtx.clientName,
    client: finalClientRaw,
    jobName: finalJobNameRaw,
    projectCode: finalProjectCode,
    leadSource: finalLeadSource,
    productLine: finalProductLine,
    baseRevenue: finalBaseRev,
    baseDirectCosts: finalBaseDC,
    vat: finalVat,
    startDate: formattedStart,
    endDate: formattedEnd,
    noEndDate: finalNoEndDate,
    invoiceSendDay: finalSendDay,
    initialInvoices: elig.realInvoices,
    initialExpenses: elig.realExpenses,
    setDateConf: true,
    initialActualsMonthYm: elig.actualMonthYm,
    dateConfirmedOverride: effectiveDateConf,
    initialRechargedExpenses: totalRech,
    preserveJobCellNotes: job.cell_notes,
    preservedExtraFields: job.extra_fields,
  });

  if (!varRes.success) {
    return {
      handled: true,
      statusCode: 400,
      success: false,
      error: varRes.error || "Failed to convert job to variable retainer",
    };
  }

  // Migrate pulse_notes BEFORE deleting old job
  const firstCreatedJobId = varRes.createdJobIds?.[0] || null;
  const targetActualJobId = varRes.targetActualJobId || firstCreatedJobId;
  const newFirstJobName = varRes.createdRowsForUi?.[0]?.jobName || finalJobNameRaw;
  const targetActualUiRow = (varRes.createdRowsForUi || []).find((r) => r.rowNum === varRes.targetActualRowNum) || varRes.createdRowsForUi?.[0];
  const targetActualJobName = targetActualUiRow?.jobName || newFirstJobName;

  if (targetActualJobId) {
    const { error: nChildErr } = await supabase
      .from("pulse_notes")
      .update({ job_id: targetActualJobId })
      .eq("client_id", sbCtx.clientId)
      .eq("job_id", job.id)
      .in("entity_type", ["invoice", "job_expense"]);
    if (nChildErr) throw new Error(`Failed migrating child notes during variable retainer conversion: ${nChildErr.message}`);
  }
  if (firstCreatedJobId) {
    const { error: nJobErr } = await supabase
      .from("pulse_notes")
      .update({ job_id: firstCreatedJobId })
      .eq("client_id", sbCtx.clientId)
      .eq("job_id", job.id);
    if (nJobErr) throw new Error(`Failed migrating job notes during variable retainer conversion: ${nJobErr.message}`);
    const { relinkCommissionsForJobTransition } = await import("./commissionsService.js");
    await relinkCommissionsForJobTransition({
      supabase,
      clientId: sbCtx.clientId,
      fromJobId: job.id,
      fromRetainerSeriesId: job.retainer_series_id || null,
      toJobId: firstCreatedJobId,
      toRetainerSeriesId: varRes.retainerSeriesId || null,
      toTabType: "confirmed",
      clearRetainerSeriesIfAbsent: true,
    }).catch(() => { });
  }

  const newJobKey = buildJobNoteKey({
    tabName: "Confirmed",
    client: finalClient,
    jobName: newFirstJobName,
    projectCode: finalProjectCode,
  });
  const targetActualJobKey = buildJobNoteKey({
    tabName: "Confirmed",
    client: finalClient,
    jobName: targetActualJobName,
    projectCode: finalProjectCode,
  });

  if (targetActualJobId && firstCreatedJobId && targetActualJobId !== firstCreatedJobId && targetActualJobKey !== oldJobKey) {
    // Re-key child invoice/expense notes directly to Month M key BEFORE Month 0 relinkNotesForJobChange runs
    const { data: childNotes } = await supabase
      .from("pulse_notes")
      .select("id, entity_key, parent_entity_key")
      .eq("client_id", sbCtx.clientId)
      .eq("job_id", targetActualJobId)
      .in("entity_type", ["invoice", "job_expense"])
      .is("deleted_at", null);
    for (const cn of childNotes || []) {
      let nextKey = cn.entity_key;
      if (String(nextKey).startsWith(`invoice:job:${oldJobKey}:slot:`)) {
        nextKey = nextKey.replace(`invoice:job:${oldJobKey}:slot:`, `invoice:job:${targetActualJobKey}:slot:`);
      } else if (String(nextKey).startsWith(`job_expense:job:${oldJobKey}:slot:`)) {
        nextKey = nextKey.replace(`job_expense:job:${oldJobKey}:slot:`, `job_expense:job:${targetActualJobKey}:slot:`);
      }
      const { error: cnErr } = await supabase
        .from("pulse_notes")
        .update({ parent_entity_key: targetActualJobKey, entity_key: nextKey })
        .eq("id", cn.id);
      if (cnErr) throw new Error(`Failed relinking child note ${cn.id}: ${cnErr.message}`);
    }
  }

  await relinkNotesForJobChange({
    clientName: sbCtx.clientName,
    oldJobKey,
    newJobKey,
    newJobLabel: buildJobNoteLabel({ client: finalClient, jobName: newFirstJobName, projectCode: finalProjectCode }),
    invoices: targetActualJobId === firstCreatedJobId ? elig.realInvoices : [],
    directExpenses: targetActualJobId === firstCreatedJobId ? elig.realExpenses : [],
  }).catch(() => { });

  if (targetActualJobId && firstCreatedJobId && targetActualJobId !== firstCreatedJobId) {
    await relinkNotesForJobChange({
      clientName: sbCtx.clientName,
      oldJobKey: targetActualJobKey,
      newJobKey: targetActualJobKey,
      newJobLabel: buildJobNoteLabel({ client: finalClient, jobName: targetActualJobName, projectCode: finalProjectCode }),
      invoices: elig.realInvoices,
      directExpenses: elig.realExpenses,
    }).catch(() => { });
  }

  // Delete old job & related bridge/period/slot rows
  const confDelResults = await Promise.all([
    supabase.from("pulse_sheet_bridge_layout_map").delete().eq("client_id", sbCtx.clientId).eq("tab_name", "Confirmed").eq("entity_id", job.id),
    supabase.from("pulse_sheet_bridge_layout_map").delete().eq("client_id", sbCtx.clientId).eq("tab_name", "Confirmed").eq("parent_entity_id", job.id),
    supabase.from("pulse_retainer_periods").delete().eq("client_id", sbCtx.clientId).eq("job_id", job.id),
    supabase.from("pulse_job_invoices").delete().eq("client_id", sbCtx.clientId).eq("job_id", job.id),
    supabase.from("pulse_job_expenses").delete().eq("client_id", sbCtx.clientId).eq("job_id", job.id),
  ]);
  for (const cdr of confDelResults) {
    if (cdr?.error) throw new Error(`Failed deleting old job children after conversion: ${cdr.error.message}`);
  }
  const { error: delOldJobErr } = await supabase.from("pulse_jobs").delete().eq("client_id", sbCtx.clientId).eq("id", job.id);
  if (delOldJobErr) throw new Error(`Failed deleting old job after conversion: ${delOldJobErr.message}`);

  if (job.retainer_series_id) {
    const { count } = await supabase
      .from("pulse_jobs")
      .select("id", { count: "exact", head: true })
      .eq("client_id", sbCtx.clientId)
      .eq("retainer_series_id", job.retainer_series_id);
    if ((count || 0) === 0) {
      const { error: delSerErr } = await supabase
        .from("pulse_retainer_series")
        .delete()
        .eq("client_id", sbCtx.clientId)
        .eq("id", job.retainer_series_id);
      if (delSerErr) throw new Error(`Failed deleting orphan retainer series: ${delSerErr.message}`);
    }
  }

  if (sbCtx.sheetBridgeMode === "live") {
    await syncManyJobBridgeLayoutsAfterDirectWrite(supabase, sbCtx, {
      tabName: "Confirmed",
      jobIds: varRes.createdJobIds || [],
      repackSlots: false,
    });
    await commitDirectRelationalProjectionToEngine_(sbCtx, ["Confirmed"], { deferComparisonRecompute: true });
  } else {
    await repackClientBridgeLayoutMap(sbCtx, { tabNames: ["Confirmed"], recompute: false, forceForOffBridge: true });
    await commitDirectRelationalProjectionToEngine_(sbCtx, ["Confirmed"], { deferComparisonRecompute: true });
  }

  return {
    handled: true,
    success: true,
    tabName: "Confirmed",
    isVariableRetainer: true,
    seriesName: varRes.seriesName,
    seriesId: varRes.seriesId,
    firstRowNum: varRes.firstRowNum,
    rowNumber: varRes.firstRowNum,
    jobUuid: firstCreatedJobId,
    createdRowNums: varRes.createdRowNums,
    monthCount: varRes.monthCount,
    preservedInvoiceCount: elig.realInvoiceCount,
    preservedExpenseCount: elig.realExpenseCount,
    preservedMonthLabel: elig.actualMonthLabel,
    clientName: sbCtx.clientName,
    masterSheetId: sbCtx.masterSheetId,
  };
}

/**
 * Sets or resets a per-period direct cost budget override on a Confirmed fixed-schedule
 * retainer billing period (`pulse_retainer_periods` + `pulse_jobs.extra_fields._periodDirectCostOverrides`)
 * and immediately rebalances auto-placeholder direct costs for that period.
 * Never writes child-row col `33` (`AH`) to paired Google Sheets.
 */
export async function updateFixedRetainerPeriodDirectCostDirect({
  clientId = null,
  clientSheetId = "",
  masterSheetId = "",
  clientName = "",
  tabName = "Confirmed",
  jobUuid = null,
  retainerSeriesId = null,
  retainerPeriodId = null,
  periodIndex = null,
  rowOffset = null,
  rowNum = null,
  periodYm = "",
  newPeriodDirectCosts,
  resetToBase = false,
  isSysAdmin = false,
  userEmail = "",
} = {}) {
  const { unwrapSheetId } = await import("./sheetTokenService.js");
  const rawSheet = extractSheetIdFromUrl(clientSheetId) || clientSheetId || "";
  const cleanSheetId = unwrapSheetId(rawSheet) || rawSheet;
  const rawMaster = extractSheetIdFromUrl(masterSheetId) || masterSheetId || "";
  const cleanMasterId = unwrapSheetId(rawMaster) || rawMaster;

  const sbCtx = await resolveDirectWriteContext_({
    clientId: clientId || null,
    spreadsheetId: cleanSheetId || cleanMasterId,
    clientName,
  });
  if (!sbCtx?.clientId) {
    return { handled: false, success: false, statusCode: 404, error: "Client workspace not found." };
  }
  if (cleanMasterId && !sbCtx.masterSheetId) sbCtx.masterSheetId = cleanMasterId;

  const supabase = getSupabaseAdmin();
  if (!supabase) {
    return { handled: false, success: false, statusCode: 500, error: "Database unavailable." };
  }

  let parsedAmt = 0;
  if (!resetToBase) {
    const num =
      typeof newPeriodDirectCosts === "number"
        ? newPeriodDirectCosts
        : parseFloat(String(newPeriodDirectCosts ?? "").replace(/[£$€,\s]/g, ""));
    if (!Number.isFinite(num) || num < 0 || num > 1e9) {
      return {
        handled: true,
        success: false,
        statusCode: 400,
        error: "Direct cost budget must be a valid non-negative amount.",
      };
    }
    parsedAmt = Math.round(num * 100) / 100;
  }

  const effectiveTab = String(tabName || "Confirmed").trim().toLowerCase() === "pipeline" ? "Pipeline" : "Confirmed";
  if (effectiveTab !== "Confirmed") {
    return {
      handled: true,
      success: false,
      statusCode: 400,
      error: "Per-period direct cost overrides are only supported on confirmed retainers.",
    };
  }

  const ctx = await loadConfirmedRetainerContextDirect_(supabase, sbCtx, {
    jobUuid,
    retainerSeriesId,
    retainerPeriodId,
    parentRowNum: rowNum,
  });
  if (!ctx?.job?.id) {
    return {
      handled: true,
      success: false,
      statusCode: 404,
      error: "Could not locate the confirmed retainer job.",
    };
  }

  const job = ctx.job;
  const unevenTag = String(job.uneven_split || "").trim().toLowerCase();
  const jtLower = String(job.job_type || "").trim().toLowerCase();
  if (!jtLower.includes("retainer") || unevenTag.startsWith("[varret")) {
    return {
      handled: true,
      success: false,
      statusCode: 400,
      error: "Per-period direct cost overrides apply only to fixed-schedule retainers.",
    };
  }

  const [periodsRes, invRes, expRes, serRes, tolerances] = await Promise.all([
    supabase
      .from("pulse_retainer_periods")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("job_id", job.id)
      .order("period_index", { ascending: true }),
    supabase
      .from("pulse_job_invoices")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("job_id", job.id)
      .order("row_offset", { ascending: true })
      .order("slot_index", { ascending: true }),
    supabase
      .from("pulse_job_expenses")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("job_id", job.id)
      .order("row_offset", { ascending: true })
      .order("slot_index", { ascending: true }),
    job.retainer_series_id
      ? supabase
          .from("pulse_retainer_series")
          .select("*")
          .eq("client_id", sbCtx.clientId)
          .eq("id", job.retainer_series_id)
          .maybeSingle()
      : Promise.resolve({ data: null, error: null }),
    getToleranceValues(null, sbCtx.masterSheetId || cleanMasterId || cleanSheetId, {
      clientName: sbCtx.clientName,
      clientId: sbCtx.clientId,
    }).catch(() => ({
      retainerExpenseDay: 28,
      defaultDaysToPay: 30,
    })),
  ]);

  if (periodsRes.error) throw new Error(`Failed loading retainer periods: ${periodsRes.error.message}`);
  if (invRes.error) throw new Error(`Failed loading retainer invoices: ${invRes.error.message}`);
  if (expRes.error) throw new Error(`Failed loading retainer expenses: ${expRes.error.message}`);

  const periodRows = periodsRes.data || [];
  const jobInvs = invRes.data || [];
  const jobExps = expRes.data || [];
  const seriesRecord = serRes?.data || null;

  const cleanReqYm = /^\d{4}-\d{2}$/.test(String(periodYm || "").trim()) ? String(periodYm).trim() : "";
  let matchedPeriodRow = null;
  let resolvedPeriodIndex = null;
  let resolvedRowOffset = null;

  if (retainerPeriodId) {
    matchedPeriodRow = periodRows.find((p) => p.id === retainerPeriodId) || null;
  }
  if (!matchedPeriodRow && periodIndex !== null && periodIndex !== undefined && periodIndex !== "" && Number.isInteger(Number(periodIndex)) && Number(periodIndex) >= 0) {
    matchedPeriodRow = periodRows.find((p) => Number(p.period_index) === Number(periodIndex)) || null;
    if (!matchedPeriodRow) {
      resolvedPeriodIndex = Number(periodIndex);
      resolvedRowOffset = resolvedPeriodIndex + 1;
    }
  }
  if (!matchedPeriodRow && rowOffset !== null && rowOffset !== undefined && rowOffset !== "" && Number.isInteger(Number(rowOffset))) {
    const rOff = Number(rowOffset);
    if (rOff >= 1) {
      matchedPeriodRow =
        periodRows.find((p) => Number(p.metadata?.sourceRowOffset) === rOff || Number(p.period_index) === rOff - 1) || null;
      if (!matchedPeriodRow) {
        resolvedRowOffset = rOff;
        resolvedPeriodIndex = rOff - 1;
      }
    } else if (rOff === 0) {
      resolvedRowOffset = 0;
      resolvedPeriodIndex = 0;
    }
  }
  if (!matchedPeriodRow && resolvedPeriodIndex === null && rowNum !== null && rowNum !== undefined && rowNum !== "") {
    const rNumInt = parseInt(rowNum, 10);
    const parentRowNum = parseValidRowNum_(job.sheet_row_num);
    if (Number.isInteger(rNumInt) && parentRowNum !== null) {
      const diff = rNumInt - parentRowNum;
      if (diff >= 1) {
        matchedPeriodRow =
          periodRows.find((p) => Number(p.metadata?.sourceRowOffset) === diff || Number(p.period_index) === diff - 1) || null;
        if (!matchedPeriodRow) {
          resolvedRowOffset = diff;
          resolvedPeriodIndex = diff - 1;
        }
      } else if (diff === 0 && periodRows.length === 0) {
        resolvedRowOffset = 0;
        resolvedPeriodIndex = 0;
      }
    }
  }
  if (!matchedPeriodRow && resolvedPeriodIndex === null && cleanReqYm) {
    matchedPeriodRow = periodRows.find((p) => String(p.period_ym || "").trim() === cleanReqYm) || null;
  }

  if (matchedPeriodRow) {
    resolvedPeriodIndex = Number(matchedPeriodRow.period_index);
    const metaOff = Number(matchedPeriodRow.metadata?.sourceRowOffset);
    resolvedRowOffset = Number.isInteger(metaOff) && metaOff >= 1 ? metaOff : resolvedPeriodIndex + 1;
  }

  if (resolvedPeriodIndex === null || !Number.isInteger(resolvedPeriodIndex) || resolvedPeriodIndex < 0) {
    return {
      handled: true,
      success: false,
      statusCode: 400,
      error: "Could not resolve the target billing period for this retainer.",
    };
  }

  const resolvedPeriodYm =
    cleanReqYm ||
    (/^\d{4}-\d{2}$/.test(String(matchedPeriodRow?.period_ym || "").trim())
      ? String(matchedPeriodRow.period_ym).trim()
      : "");

  const nextExtra = job.extra_fields && typeof job.extra_fields === "object" ? { ...job.extra_fields } : {};
  const nextOverrides = normalizePeriodDirectCostOverridesMap(nextExtra._periodDirectCostOverrides);
  if (resetToBase) {
    delete nextOverrides[String(resolvedPeriodIndex)];
  } else {
    nextOverrides[String(resolvedPeriodIndex)] = {
      amount: parsedAmt,
      ym: resolvedPeriodYm,
      rowOffset: resolvedRowOffset,
    };
  }
  if (Object.keys(nextOverrides).length > 0) {
    nextExtra._periodDirectCostOverrides = nextOverrides;
  } else {
    delete nextExtra._periodDirectCostOverrides;
  }

  const { error: updJobErr } = await supabase
    .from("pulse_jobs")
    .update({ extra_fields: nextExtra })
    .eq("id", job.id)
    .eq("client_id", sbCtx.clientId);
  if (updJobErr) throw new Error(`Failed updating retainer period override on job: ${updJobErr.message}`);

  const updatedPeriods = periodRows.map((p) => {
    if (!matchedPeriodRow || p.id !== matchedPeriodRow.id) return p;
    const nextMeta = { ...(p.metadata && typeof p.metadata === "object" ? p.metadata : {}) };
    if (resetToBase) {
      delete nextMeta.directCostOverridden;
    } else {
      nextMeta.directCostOverridden = true;
    }
    return {
      ...p,
      direct_costs: resetToBase ? 0 : parsedAmt,
      metadata: nextMeta,
    };
  });

  if (matchedPeriodRow) {
    const updPeriod = updatedPeriods.find((p) => p.id === matchedPeriodRow.id);
    const { error: updPerErr } = await supabase
      .from("pulse_retainer_periods")
      .update({
        direct_costs: updPeriod.direct_costs,
        metadata: updPeriod.metadata,
      })
      .eq("id", matchedPeriodRow.id)
      .eq("client_id", sbCtx.clientId);
    if (updPerErr) throw new Error(`Failed updating retainer period direct cost: ${updPerErr.message}`);
  }

  const updatedJob = { ...job, extra_fields: nextExtra };

  // Determine effective period target for response & rebalancing
  const baseMonthlyDc = Number(job.is_job_costing ? (job.jc_contractor_costs ?? job.direct_costs) : job.direct_costs) || 0;
  const targetInv = jobInvs.find((i) => Number(i.row_offset) === resolvedRowOffset && Number(i.slot_index) === 0) || null;
  const targetPeriodSummary = resolveFixedRetainerPeriodTargetDirectCosts({
    baseMonthlyDirectCosts: baseMonthlyDc,
    rowInterval: 1,
    hasActivePeriodInvoice: resolvedRowOffset === 0 ? true : Boolean(targetInv && Number(targetInv.amount) > 0),
    period: matchedPeriodRow ? updatedPeriods.find((p) => p.id === matchedPeriodRow.id) : null,
    jobExtraFields: nextExtra,
    periodIndex: resolvedPeriodIndex,
    rowOffset: resolvedRowOffset,
    periodYm: resolvedPeriodYm,
  });

  const { runRebalanceAndNormalizeJobItems } = await import("./domain/jobItemsDomainService.js");
  const rebRes = runRebalanceAndNormalizeJobItems({
    tabName: "Confirmed",
    job: updatedJob,
    retainerPeriods: updatedPeriods,
    seriesRecord,
    invoices: jobInvs,
    expenses: jobExps,
    tolerances,
    normalizeKind: "expense",
    clientId: sbCtx.clientId,
    clientName: sbCtx.clientName,
  });

  const nextExps = rebRes?.expenses || jobExps;
  const existingIds = new Set(jobExps.map((e) => e.id).filter(Boolean));
  const nextIds = new Set(nextExps.map((e) => e.id).filter(Boolean));
  const prevById = new Map(jobExps.filter((e) => e?.id).map((e) => [e.id, e]));
  const toDelete = jobExps.filter((e) => e?.id && !nextIds.has(e.id)).map((e) => e.id);
  const toUpsert = nextExps.filter((e) => {
    if (!e?.id || !existingIds.has(e.id)) return false;
    const prev = prevById.get(e.id);
    return (
      Number(prev?.amount) !== Number(e.amount) ||
      Number(prev?.row_offset) !== Number(e.row_offset) ||
      Number(prev?.slot_index) !== Number(e.slot_index) ||
      String(prev?.vat_applicable || "") !== String(e.vat_applicable || "") ||
      String(prev?.received_date || "") !== String(e.received_date || "") ||
      String(prev?.description || "") !== String(e.description || "")
    );
  });
  const toInsert = nextExps.filter((e) => !e?.id || !existingIds.has(e.id));

  if (toUpsert.length > 0) {
    const { error: uErr } = await supabase.from("pulse_job_expenses").upsert(toUpsert, { onConflict: "id" });
    if (uErr) throw new Error(`Failed updating rebalanced retainer expenses: ${uErr.message}`);
  }
  if (toInsert.length > 0) {
    const { error: iErr } = await supabase.from("pulse_job_expenses").insert(toInsert);
    if (iErr) throw new Error(`Failed inserting rebalanced retainer expenses: ${iErr.message}`);
  }
  if (toDelete.length > 0) {
    const { error: dErr } = await supabase
      .from("pulse_job_expenses")
      .delete()
      .eq("client_id", sbCtx.clientId)
      .in("id", toDelete);
    if (dErr) throw new Error(`Failed deleting removed retainer expenses: ${dErr.message}`);
  }

  await syncJobBridgeLayoutAfterDirectWrite(supabase, sbCtx, {
    tabName: "Confirmed",
    jobId: job.id,
    repackSlots: false,
  });
  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Confirmed"], {
    deferComparisonRecompute: true,
  });

  const [{ invalidatePmaClientCache }, { invalidateClientActivityCache }] = await Promise.all([
    import("./cacheService.js"),
    import("./activityService.js"),
  ]);
  await Promise.all([
    invalidatePmaClientCache(
      sbCtx.clientSheetId || cleanSheetId || null,
      sbCtx.masterSheetId || cleanMasterId || null,
      ["retainers", "jobs", "invoices", "outgoings", "cash", "views", "dashboard"]
    ).catch(() => {}),
    invalidateClientActivityCache(sbCtx.clientName || clientName).catch(() => {}),
  ]);

  return {
    handled: true,
    success: true,
    clientName: sbCtx.clientName,
    masterSheetId: sbCtx.masterSheetId,
    jobUuid: job.id,
    retainerPeriodId: matchedPeriodRow?.id || null,
    periodIndex: resolvedPeriodIndex,
    rowOffset: resolvedRowOffset,
    periodYm: resolvedPeriodYm,
    periodDirectCosts: targetPeriodSummary.targetDirectCosts,
    isOverridden: !resetToBase,
    baseMonthlyDirectCosts: baseMonthlyDc,
    updatedBy: userEmail || "",
  };
}

/**
 * Updates (or resets) the expected pre-billing retainer fee (revenue) for a single
 * billing period on a Confirmed fixed-schedule retainer.
 * - When `resetToBase` is true or all periods stay aligned with physical Google Sheet
 *   `ConfCalcs` / `jobVectors.js` half-away-from-zero cumulative month rounding, persists
 *   in place on `pulse_jobs.extra_fields._periodRevenueOverrides`, `pulse_retainer_periods`,
 *   and the period's unbilled primary invoice row.
 * - Otherwise (e.g. £0.00 pause or <50% / >=150% swing), automatically carves that single
 *   period into its own confirmed retainer segment via `changeRetainerMonthlyAmountDirect`
 *   (`singleMonthOnly: true`) so both relational vectors and Google Sheets remain exact.
 */
export async function updateFixedRetainerPeriodRevenueDirect({
  clientId = null,
  clientSheetId = "",
  masterSheetId = "",
  clientName = "",
  tabName = "Confirmed",
  jobUuid = null,
  retainerSeriesId = null,
  retainerPeriodId = null,
  periodIndex = null,
  rowOffset = null,
  rowNum = null,
  periodYm = "",
  newPeriodRevenue,
  resetToBase = false,
  allowPlacedPeriod = false,
  isSysAdmin = false,
  userEmail = "",
} = {}) {
  const { unwrapSheetId } = await import("./sheetTokenService.js");
  const rawSheet = extractSheetIdFromUrl(clientSheetId) || clientSheetId || "";
  const cleanSheetId = unwrapSheetId(rawSheet) || rawSheet;
  const rawMaster = extractSheetIdFromUrl(masterSheetId) || masterSheetId || "";
  const cleanMasterId = unwrapSheetId(rawMaster) || rawMaster;

  const sbCtx = await resolveDirectWriteContext_({
    clientId: clientId || null,
    spreadsheetId: cleanSheetId || cleanMasterId,
    clientName,
  });
  if (!sbCtx?.clientId) {
    return { handled: false, success: false, statusCode: 404, error: "Client workspace not found." };
  }
  if (cleanMasterId && !sbCtx.masterSheetId) sbCtx.masterSheetId = cleanMasterId;

  const supabase = getSupabaseAdmin();
  if (!supabase) {
    return { handled: false, success: false, statusCode: 500, error: "Database unavailable." };
  }

  let parsedAmt = 0;
  if (!resetToBase) {
    const num =
      typeof newPeriodRevenue === "number"
        ? newPeriodRevenue
        : parseFloat(String(newPeriodRevenue ?? "").replace(/[£$€,\s]/g, ""));
    if (!Number.isFinite(num) || num < 0 || num > 1e9) {
      return {
        handled: true,
        success: false,
        statusCode: 400,
        error: "Retainer fee must be a valid non-negative amount.",
      };
    }
    parsedAmt = Math.round(num * 100) / 100;
  }

  const effectiveTab = String(tabName || "Confirmed").trim().toLowerCase() === "pipeline" ? "Pipeline" : "Confirmed";
  if (effectiveTab !== "Confirmed") {
    return {
      handled: true,
      success: false,
      statusCode: 400,
      error: "Per-period retainer fee overrides are only supported on confirmed retainers.",
    };
  }

  const ctx = await loadConfirmedRetainerContextDirect_(supabase, sbCtx, {
    jobUuid,
    retainerSeriesId,
    retainerPeriodId,
    parentRowNum: rowNum,
  });
  if (!ctx?.job?.id) {
    return {
      handled: true,
      success: false,
      statusCode: 404,
      error: "Could not locate the confirmed retainer job.",
    };
  }

  const job = ctx.job;
  const unevenTag = String(job.uneven_split || "").trim().toLowerCase();
  const jtLower = String(job.job_type || "").trim().toLowerCase();
  if (!jtLower.includes("retainer") || unevenTag.startsWith("[varret")) {
    return {
      handled: true,
      success: false,
      statusCode: 400,
      error: "Per-period retainer fee overrides apply only to fixed-schedule retainers.",
    };
  }

  const [periodsRes, invRes, serRes, tolerances, retMod] = await Promise.all([
    supabase
      .from("pulse_retainer_periods")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("job_id", job.id)
      .order("period_index", { ascending: true }),
    supabase
      .from("pulse_job_invoices")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("job_id", job.id)
      .order("row_offset", { ascending: true })
      .order("slot_index", { ascending: true }),
    job.retainer_series_id
      ? supabase
          .from("pulse_retainer_series")
          .select("*")
          .eq("client_id", sbCtx.clientId)
          .eq("id", job.retainer_series_id)
          .maybeSingle()
      : Promise.resolve({ data: null, error: null }),
    getToleranceValues(null, sbCtx.masterSheetId || cleanMasterId || cleanSheetId, {
      clientName: sbCtx.clientName,
      clientId: sbCtx.clientId,
    }).catch(() => ({
      retainerInvoiceDay: 28,
      defaultDaysToPay: 30,
    })),
    import("./retainers.js"),
  ]);

  if (periodsRes.error) throw new Error(`Failed loading retainer periods: ${periodsRes.error.message}`);
  if (invRes.error) throw new Error(`Failed loading retainer invoices: ${invRes.error.message}`);

  const periodRows = periodsRes.data || [];
  const jobInvs = invRes.data || [];
  const seriesRecord = serRes?.data || null;

  const cleanReqYm = /^\d{4}-\d{2}$/.test(String(periodYm || "").trim()) ? String(periodYm).trim() : "";
  let matchedPeriodRow = null;
  let resolvedPeriodIndex = null;
  let resolvedRowOffset = null;

  if (retainerPeriodId) {
    matchedPeriodRow = periodRows.find((p) => p.id === retainerPeriodId) || null;
  }
  if (!matchedPeriodRow && periodIndex !== null && periodIndex !== undefined && periodIndex !== "" && Number.isInteger(Number(periodIndex)) && Number(periodIndex) >= 0) {
    matchedPeriodRow = periodRows.find((p) => Number(p.period_index) === Number(periodIndex)) || null;
    if (!matchedPeriodRow) {
      resolvedPeriodIndex = Number(periodIndex);
      resolvedRowOffset = resolvedPeriodIndex + 1;
    }
  }
  if (!matchedPeriodRow && rowOffset !== null && rowOffset !== undefined && rowOffset !== "" && Number.isInteger(Number(rowOffset))) {
    const rOff = Number(rowOffset);
    if (rOff >= 1) {
      matchedPeriodRow =
        periodRows.find((p) => Number(p.metadata?.sourceRowOffset) === rOff || Number(p.period_index) === rOff - 1) || null;
      if (!matchedPeriodRow) {
        resolvedRowOffset = rOff;
        resolvedPeriodIndex = rOff - 1;
      }
    }
  }
  if (!matchedPeriodRow && resolvedPeriodIndex === null && rowNum !== null && rowNum !== undefined && rowNum !== "") {
    const rNumInt = parseInt(rowNum, 10);
    const parentRowNum = parseValidRowNum_(job.sheet_row_num);
    if (Number.isInteger(rNumInt) && parentRowNum !== null) {
      const diff = rNumInt - parentRowNum;
      if (diff >= 1) {
        matchedPeriodRow =
          periodRows.find((p) => Number(p.metadata?.sourceRowOffset) === diff || Number(p.period_index) === diff - 1) || null;
        if (!matchedPeriodRow) {
          resolvedRowOffset = diff;
          resolvedPeriodIndex = diff - 1;
        }
      }
    }
  }
  if (!matchedPeriodRow && resolvedPeriodIndex === null && cleanReqYm) {
    matchedPeriodRow = periodRows.find((p) => String(p.period_ym || "").trim() === cleanReqYm) || null;
  }

  if (matchedPeriodRow) {
    resolvedPeriodIndex = Number(matchedPeriodRow.period_index);
    const metaOff = Number(matchedPeriodRow.metadata?.sourceRowOffset);
    resolvedRowOffset = Number.isInteger(metaOff) && metaOff >= 1 ? metaOff : resolvedPeriodIndex + 1;
  }
  if (resolvedPeriodIndex === null || resolvedRowOffset === null) {
    return {
      handled: true,
      success: false,
      statusCode: 404,
      error: "Could not locate the requested billing period on this retainer.",
    };
  }

  const periodInvs = jobInvs.filter(
    (inv) =>
      (matchedPeriodRow?.id && inv.retainer_period_id === matchedPeriodRow.id) ||
      Number(inv.row_offset) === resolvedRowOffset
  );
  const hasRealInvOnPeriod = periodInvs.some((inv) => {
    const ref = String(inv?.invoice_ref || "").trim();
    const st = String(inv?.status || "").trim().toLowerCase();
    return (ref && !isPlaceholderInvoice(ref, st)) || st.includes("sent") || st.includes("paid");
  });
  if (hasRealInvOnPeriod && !allowPlacedPeriod) {
    return {
      handled: true,
      success: false,
      statusCode: 400,
      error: "This billing period already has a real invoice recorded. Update the invoice in your accounting software instead.",
    };
  }

  const baseMonthlyRev = Number(job.revenue) || Number(seriesRecord?.base_monthly_revenue) || 0;
  const childDates = periodRows
    .map((p) => jobInvs.find((i) => i.retainer_period_id === p.id || Number(i.row_offset) === (Number(p.metadata?.sourceRowOffset) || Number(p.period_index) + 1)))
    .map((i) => retMod.retParseSheetDate(i?.send_date))
    .filter(Boolean);
  const intervalMonths = Math.max(
    1,
    Number(seriesRecord?.billing_interval_months) ||
      retMod.retDetectIntervalMonths(childDates, job.job_type || "Retainer") ||
      1
  );
  const basePeriodRevenue = Math.round(baseMonthlyRev * intervalMonths * 100) / 100;

  let resolvedPeriodYm =
    cleanReqYm ||
    (matchedPeriodRow?.period_ym && /^\d{4}-\d{2}$/.test(String(matchedPeriodRow.period_ym).trim())
      ? String(matchedPeriodRow.period_ym).trim()
      : "");
  if (!resolvedPeriodYm) {
    const pSlot0 = periodInvs.find((i) => Number(i.slot_index) === 0) || periodInvs[0] || null;
    const pDate = pSlot0 ? retMod.retParseSheetDate(pSlot0.send_date) : null;
    if (pDate && !Number.isNaN(pDate.getTime())) {
      resolvedPeriodYm = `${pDate.getFullYear()}-${String(pDate.getMonth() + 1).padStart(2, "0")}`;
    } else if (job.start_date) {
      const sD = retMod.retParseSheetDate(job.start_date);
      if (sD && !Number.isNaN(sD.getTime())) {
        const ymVal = sD.getFullYear() * 12 + sD.getMonth() + resolvedPeriodIndex * intervalMonths;
        resolvedPeriodYm = `${Math.floor(ymVal / 12)}-${String((ymVal % 12) + 1).padStart(2, "0")}`;
      }
    }
  }

  // Build candidate period entries for Google Sheet ConfCalcs rounding alignment check
  const candidateEntries = [];
  const allIndices = new Set(periodRows.map((p) => Number(p.period_index)));
  allIndices.add(resolvedPeriodIndex);
  const sortedIndices = [...allIndices].sort((a, b) => a - b);
  for (const pIdx of sortedIndices) {
    const pRow = periodRows.find((p) => Number(p.period_index) === pIdx) || null;
    const pMetaOff = Number(pRow?.metadata?.sourceRowOffset);
    const pOff = Number.isInteger(pMetaOff) && pMetaOff >= 1 ? pMetaOff : pIdx + 1;
    const pSlot0 = jobInvs.find(
      (i) => ((pRow?.id && i.retainer_period_id === pRow.id) || Number(i.row_offset) === pOff) && Number(i.slot_index) === 0
    ) || null;
    let netFee;
    if (pIdx === resolvedPeriodIndex) {
      netFee = resetToBase ? basePeriodRevenue : parsedAmt;
    } else if (pSlot0) {
      netFee = Math.max(0, (Number(pSlot0.amount) || 0) - (Number(pSlot0.of_which_recharged) || 0));
    } else {
      const existingTarget = resolveFixedRetainerPeriodTargetRevenue({
        baseMonthlyRevenue: baseMonthlyRev,
        rowInterval: intervalMonths,
        period: pRow,
        jobExtraFields: job.extra_fields,
        periodIndex: pIdx,
        rowOffset: pOff,
        periodYm: pRow?.period_ym || "",
      });
      netFee = existingTarget.targetRevenue;
    }
    candidateEntries.push({ netFee, rowInterval: intervalMonths });
  }

  const alignment = checkFixedRetainerInPlaceRevenueAlignment({
    baseMonthlyRevenue: baseMonthlyRev,
    periodEntries: candidateEntries,
  });

  // If overriding to a non-aligned amount (e.g. £0.00 pause or <50% / >=150%), carve out this period cleanly
  if (!resetToBase && !alignment.aligned) {
    const ymMatch = /^(\d{4})-(\d{2})$/.exec(resolvedPeriodYm);
    if (!ymMatch) {
      return {
        handled: true,
        success: false,
        statusCode: 400,
        error: "Could not determine the calendar month for this billing period.",
      };
    }
    const splitRes = await changeRetainerMonthlyAmountDirect({
      clientSheetId: sbCtx.clientSheetId || cleanSheetId,
      masterSheetId: sbCtx.masterSheetId || cleanMasterId,
      client: job.customer_name || "",
      clientName: sbCtx.clientName || clientName,
      jobName: job.job_name || "",
      parentRowNum: parseValidRowNum_(job.sheet_row_num),
      changeYear: parseInt(ymMatch[1], 10),
      changeMonth: parseInt(ymMatch[2], 10) - 1,
      newMonthlyAmount: parsedAmt,
      changeWholeRetainer: false,
      singleMonthOnly: true,
      allowPlacedTargetPeriod: Boolean(allowPlacedPeriod),
      jobUuid: job.id,
      retainerSeriesId: job.retainer_series_id || null,
      retainerPeriodId: matchedPeriodRow?.id || null,
      isAdmin: isSysAdmin,
    });
    if (!splitRes?.success) return splitRes;
    return {
      ...splitRes,
      handled: true,
      success: true,
      mode: "single_month_split",
      clientName: sbCtx.clientName,
      masterSheetId: sbCtx.masterSheetId,
      jobUuid: job.id,
      retainerPeriodId: matchedPeriodRow?.id || null,
      periodIndex: resolvedPeriodIndex,
      rowOffset: resolvedRowOffset,
      periodYm: resolvedPeriodYm,
      periodRevenue: parsedAmt,
      basePeriodRevenue,
      isOverridden: true,
      updatedBy: userEmail || "",
    };
  }

  // In-place update (aligned override or resetToBase)
  const effectiveTargetRev = resetToBase ? basePeriodRevenue : parsedAmt;
  const nextExtra = job.extra_fields && typeof job.extra_fields === "object" ? { ...job.extra_fields } : {};
  const nextOverrides = normalizePeriodRevenueOverridesMap(nextExtra._periodRevenueOverrides);
  if (resetToBase) {
    delete nextOverrides[String(resolvedPeriodIndex)];
  } else {
    nextOverrides[String(resolvedPeriodIndex)] = {
      amount: parsedAmt,
      ym: resolvedPeriodYm,
      rowOffset: resolvedRowOffset,
    };
  }
  if (Object.keys(nextOverrides).length > 0) {
    nextExtra._periodRevenueOverrides = nextOverrides;
  } else {
    delete nextExtra._periodRevenueOverrides;
  }

  const { error: updJobErr } = await supabase
    .from("pulse_jobs")
    .update({ extra_fields: nextExtra })
    .eq("id", job.id)
    .eq("client_id", sbCtx.clientId);
  if (updJobErr) throw new Error(`Failed updating retainer period revenue override on job: ${updJobErr.message}`);

  if (matchedPeriodRow?.id) {
    const nextMeta = matchedPeriodRow.metadata && typeof matchedPeriodRow.metadata === "object"
      ? { ...matchedPeriodRow.metadata }
      : {};
    if (resetToBase) delete nextMeta.revenueOverridden;
    else nextMeta.revenueOverridden = true;
    const { error: updPeriodErr } = await supabase
      .from("pulse_retainer_periods")
      .update({
        revenue: resetToBase ? 0 : parsedAmt,
        metadata: nextMeta,
      })
      .eq("id", matchedPeriodRow.id)
      .eq("client_id", sbCtx.clientId);
    if (updPeriodErr) throw new Error(`Failed updating retainer period revenue: ${updPeriodErr.message}`);
  }

  const { buildCompatRawCellsForInvoice, buildRetainerPeriodPlaceholderInvoice } = await import(
    "./domain/jobItemsDomainService.js"
  );
  if (hasRealInvOnPeriod) {
    let realFeeTotal = 0;
    const leftoverPlaceholders = [];
    for (const inv of periodInvs) {
      const ref = String(inv?.invoice_ref || "").trim();
      const st = String(inv?.status || "").trim().toLowerCase();
      const isPlaceholder = isPlaceholderInvoice(ref, st) && !/sent|paid|overdue/i.test(st);
      if (isPlaceholder) {
        leftoverPlaceholders.push(inv);
      } else {
        realFeeTotal += (Number(inv.amount) || 0) - (Number(inv.of_which_recharged) || 0);
      }
    }
    realFeeTotal = Math.round(realFeeTotal * 100) / 100;
    if (realFeeTotal >= effectiveTargetRev - 0.01 && leftoverPlaceholders.length > 0) {
      const delIds = leftoverPlaceholders.map((p) => p.id).filter(Boolean);
      if (delIds.length > 0) {
        const { error: delInvErr } = await supabase
          .from("pulse_job_invoices")
          .delete()
          .eq("client_id", sbCtx.clientId)
          .in("id", delIds);
        if (delInvErr) throw new Error(`Failed clearing leftover retainer placeholder invoices: ${delInvErr.message}`);
      }
    }
  } else {
    const existingPrimaryInv = periodInvs.find((i) => Number(i.slot_index) === 0) || null;
    if (existingPrimaryInv) {
      const existingRech = Number(existingPrimaryInv.of_which_recharged) || 0;
      const nextAmt = Math.round((effectiveTargetRev + existingRech) * 100) / 100;
      const updatedInv = { ...existingPrimaryInv, amount: nextAmt };
      updatedInv.raw_cells = buildCompatRawCellsForInvoice(updatedInv, true);
      const { error: updInvErr } = await supabase
        .from("pulse_job_invoices")
        .update({ amount: nextAmt, raw_cells: updatedInv.raw_cells })
        .eq("id", existingPrimaryInv.id)
        .eq("client_id", sbCtx.clientId);
      if (updInvErr) throw new Error(`Failed updating retainer period invoice amount: ${updInvErr.message}`);
    } else {
      const parsedDefDays = parseInt(String(tolerances?.defaultDaysToPay ?? "").replace(/[^\d.-]/g, ""), 10);
      const defDays = !Number.isNaN(parsedDefDays) && parsedDefDays >= 0 && parsedDefDays <= 365 ? parsedDefDays : 30;
      const sendDay = Math.min(28, Math.max(1, parseInt(tolerances?.retainerInvoiceDay, 10) || 28));
      let sendDateStr = "";
      const ymM = /^(\d{4})-(\d{2})$/.exec(resolvedPeriodYm);
      if (ymM) {
        const y = parseInt(ymM[1], 10);
        const m0 = parseInt(ymM[2], 10) - 1;
        const maxD = new Date(y, m0 + 1, 0).getDate();
        sendDateStr = retMod.retFmtDate(new Date(y, m0, Math.min(sendDay, maxD)));
      }
      const created = buildRetainerPeriodPlaceholderInvoice({
        clientId: sbCtx.clientId,
        clientName: sbCtx.clientName,
        job,
        period: matchedPeriodRow,
        previousSendDate: sendDateStr,
        defaultDaysToPay: defDays,
        slotOrder: resolvedPeriodIndex,
        amount: effectiveTargetRev,
        invoiceRef: "",
      });
      const { error: insInvErr } = await supabase.from("pulse_job_invoices").insert(created);
      if (insInvErr) throw new Error(`Failed inserting retainer period placeholder invoice: ${insInvErr.message}`);
    }
  }

  await syncJobBridgeLayoutAfterDirectWrite(supabase, sbCtx, {
    tabName: "Confirmed",
    jobId: job.id,
    repackSlots: false,
  });
  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Confirmed"], {
    deferComparisonRecompute: true,
  });

  const [{ invalidatePmaClientCache }, { invalidateClientActivityCache }] = await Promise.all([
    import("./cacheService.js"),
    import("./activityService.js"),
  ]);
  await Promise.all([
    invalidatePmaClientCache(
      sbCtx.clientSheetId || cleanSheetId || null,
      sbCtx.masterSheetId || cleanMasterId || null,
      ["retainers", "jobs", "invoices", "cash", "views", "dashboard"]
    ).catch(() => {}),
    invalidateClientActivityCache(sbCtx.clientName || clientName).catch(() => {}),
  ]);

  return {
    handled: true,
    success: true,
    mode: "in_place",
    clientName: sbCtx.clientName,
    masterSheetId: sbCtx.masterSheetId,
    jobUuid: job.id,
    retainerPeriodId: matchedPeriodRow?.id || null,
    periodIndex: resolvedPeriodIndex,
    rowOffset: resolvedRowOffset,
    periodYm: resolvedPeriodYm,
    periodRevenue: effectiveTargetRev,
    basePeriodRevenue,
    isOverridden: !resetToBase,
    updatedBy: userEmail || "",
  };
}

/**
 * Coordinates post-placement period-level updates on Confirmed fixed-schedule retainers:
 *  - direct cost budget cap/increase for a single billing period (removes/rebalances PLACE-EXP)
 *  - ongoing monthly fee update from a placed billing period onward
 */
export async function applyFixedRetainerPlacementFollowUpDirect({
  clientId = null,
  clientSheetId = "",
  masterSheetId = "",
  clientName = "",
  jobUuid = null,
  retainerSeriesId = null,
  retainerPeriodId = null,
  periodIndex = null,
  rowOffset = null,
  rowNum = null,
  periodYm = "",
  updatePeriodDirectCost = false,
  newPeriodDirectCosts = undefined,
  retainerFeeMode = "",
  newPeriodRevenue = undefined,
  newRetainerMonthlyFee = undefined,
  isSysAdmin = false,
  userEmail = "",
} = {}) {
  if (updatePeriodDirectCost && newPeriodDirectCosts !== undefined && newPeriodDirectCosts !== null) {
    return await updateFixedRetainerPeriodDirectCostDirect({
      clientId,
      clientSheetId,
      masterSheetId,
      clientName,
      tabName: "Confirmed",
      jobUuid,
      retainerSeriesId,
      retainerPeriodId,
      periodIndex,
      rowOffset,
      rowNum,
      periodYm,
      newPeriodDirectCosts,
      isSysAdmin,
      userEmail,
    });
  }

  const parsedPeriodRev = Number(newPeriodRevenue);
  if (
    retainerFeeMode === "this_month_only" &&
    newPeriodRevenue !== undefined &&
    newPeriodRevenue !== null &&
    Number.isFinite(parsedPeriodRev) &&
    parsedPeriodRev >= 0
  ) {
    return await updateFixedRetainerPeriodRevenueDirect({
      clientId,
      clientSheetId,
      masterSheetId,
      clientName,
      tabName: "Confirmed",
      jobUuid,
      retainerSeriesId,
      retainerPeriodId,
      periodIndex,
      rowOffset,
      rowNum,
      periodYm,
      newPeriodRevenue: parsedPeriodRev,
      resetToBase: false,
      allowPlacedPeriod: true,
      isSysAdmin,
      userEmail,
    });
  }

  const parsedNewFee = Number(newRetainerMonthlyFee);
  if (
    retainerFeeMode === "from_month_onward" &&
    Number.isFinite(parsedNewFee) &&
    parsedNewFee > 0
  ) {
    const ymMatch = String(periodYm || "").trim().match(/^(\d{4})-(\d{2})$/);
    if (!ymMatch) {
      return {
        handled: true,
        success: false,
        statusCode: 400,
        error: "Could not resolve the target billing month for the retainer fee update.",
      };
    }
    const changeYear = Number(ymMatch[1]);
    const changeMonth = Number(ymMatch[2]) - 1;
    return await changeRetainerMonthlyAmountDirect({
      clientSheetId,
      masterSheetId,
      clientName,
      jobUuid,
      retainerSeriesId,
      retainerPeriodId,
      changeMonth,
      changeYear,
      newMonthlyAmount: parsedNewFee,
      changeWholeRetainer: false,
      singleMonthOnly: false,
      allowPlacedTargetPeriod: true,
      isAdmin: isSysAdmin,
    });
  }

  return { handled: false };
}
