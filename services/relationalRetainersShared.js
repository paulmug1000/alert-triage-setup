// Split module from services/relationalRetainersService.js — verbatim extraction (no logic changes).

import { waitUntil } from "@vercel/functions";
import { getSupabaseAdmin, fetchAllPagedRows } from "./supabaseClient.js";
import { parseDateToExcelSerial } from "./calcEngine/jobVectors.js";
import { commitDirectRelationalProjectionToEngine_, resolveStage2WriteMode_ } from "./masterEngineService.js";
import { registerDeferredPostFlushCallback } from "./deferredCommitAndRecalcCoordinator.js";
import { loadTenantKeyInfo } from "./tenantKeyInfoService.js";
import { buildEvaluatedPureJobUpdatePayloads_, syncAndEvaluatePureJobFormulas_ } from "./relationalJobWriteEngine.js";
import { projectPhase8ModelToTabGrid, buildCanonicalJobTabHeaderRow } from "./relationalJobsService.js";
import { extractFixedRetainerPeriodsForJob, repackClientBridgeLayoutMap } from "./phase8BridgeLayoutService.js";
import { checkRetainerLifecycleSchemaStatus } from "./retainerLifecycleSchemaStatus.js";
import { getLiveClientTabGrid_, isDirectRelationalWriteEnabled, resolveDirectWriteContext_, resolveJobAndSlotDirect_ } from "./relationalWorkspaceService.js";
import { isJobCostingStyle, isNoEndDateSentinel, parseVariableRetainerTag, parseSheetDate, toSheetDateFormat, resolveDirectCostPlaceholderVat } from "../utils/helpers.js";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/relationalRetainersShared.js must never run in browser code.");
}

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

  if (isScopedPush) {
    const launchScopedPush_ = async (commTabs) => {
      const bridgePushTabs = [
        ...new Set([
          ...(Array.isArray(tabNames) ? tabNames : []),
          ...(Array.isArray(commTabs) ? commTabs : []),
        ]),
      ];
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
    };
    const registered =
      Boolean(engineRes?.coalescedToOuterCommit) &&
      registerDeferredPostFlushCallback(sbCtx, (flushRes) => {
        launchScopedPush_(flushRes?.commSyncOutboundTabs);
      });
    if (!registered) {
      await launchScopedPush_(engineRes?.commSyncOutboundTabs);
    }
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
        const { error: upAutoExpErr } = await supabase
          .from("pulse_job_expenses")
          .update({ amount: gap, raw_cells: nextRaw })
          .eq("id", primary.id)
          .eq("client_id", sbCtx.clientId);
        if (upAutoExpErr) throw new Error(`Failed updating auto placeholder expense (${primary.id}): ${upAutoExpErr.message}`);
      }
      if (autoExps.length > 1) {
        const extraIds = autoExps.slice(1).map((e) => e.id).filter(Boolean);
        if (extraIds.length > 0) {
          const { error: delExtraErr } = await supabase.from("pulse_job_expenses").delete().in("id", extraIds).eq("client_id", sbCtx.clientId);
          if (delExtraErr) throw new Error(`Failed deleting duplicate auto placeholder expenses: ${delExtraErr.message}`);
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
      const { error: insAutoExpErr } = await supabase.from("pulse_job_expenses").insert({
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
      if (insAutoExpErr) throw new Error(`Failed inserting auto placeholder expense for job ${job.id}: ${insAutoExpErr.message}`);
    }
  } else if (autoExps.length > 0) {
    const autoIds = autoExps.map((e) => e.id).filter(Boolean);
    if (autoIds.length > 0) {
      const { error: delAutoExpErr } = await supabase.from("pulse_job_expenses").delete().in("id", autoIds).eq("client_id", sbCtx.clientId);
      if (delAutoExpErr) throw new Error(`Failed deleting obsolete auto placeholder expenses: ${delAutoExpErr.message}`);
    }
  }
}

export async function tidyUpRetainersDirect({
  clientSheetId = undefined,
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
    billingIntervalMonths = null,
    invoiceSendDay = null,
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
    billing_interval_months: Math.max(1, parseInt(String(billingIntervalMonths ?? 1), 10) || 1),
    invoice_send_day: Math.max(1, Math.min(31, parseInt(String(invoiceSendDay ?? 28), 10) || 28)),
    start_date: effStart,
    end_date: effEnd,
    no_end_date: Boolean(job.no_end_date || isNoEndDateSentinel(effEnd)),
    metadata: { source: "fixed_retainer_row", sheetRowNum: parseValidRowNum_(job.sheet_row_num) || 0 },
  };

  if (seriesId) {
    const { data: existingSeries, error: exSerErr } = await supabase
      .from("pulse_retainer_series")
      .select("id, series_type, billing_interval_months, invoice_send_day, metadata")
      .eq("id", seriesId)
      .eq("client_id", sbCtx.clientId)
      .maybeSingle();
    if (exSerErr) throw new Error(`Failed loading fixed retainer series: ${exSerErr.message}`);
    if (existingSeries?.id) {
      const preservedInterval =
        billingIntervalMonths === null || billingIntervalMonths === undefined
          ? Math.max(1, Number(existingSeries.billing_interval_months) || 1)
          : seriesPayload.billing_interval_months;
      const preservedSendDay =
        invoiceSendDay === null || invoiceSendDay === undefined
          ? Math.max(1, Math.min(31, Number(existingSeries.invoice_send_day) || 28))
          : seriesPayload.invoice_send_day;
      const mergedMeta = {
        ...(existingSeries.metadata && typeof existingSeries.metadata === "object" ? existingSeries.metadata : {}),
        ...seriesPayload.metadata,
      };
      seriesPayload.billing_interval_months = preservedInterval;
      seriesPayload.invoice_send_day = preservedSendDay;
      seriesPayload.metadata = mergedMeta;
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
  const lcStatus = await checkRetainerLifecycleSchemaStatus({ supabase });
  const periodSelectCols = lcStatus.periodColsReady
    ? "id, period_index, period_ym, start_date, end_date, customer_name, job_name, project_code, revenue, direct_costs, vat_applicable, job_type, product_line, rate_tier_id, period_status, is_manual_override, billing_group_key, metadata"
    : "id, period_index, period_ym, start_date, end_date, customer_name, job_name, project_code, revenue, direct_costs, vat_applicable, job_type, product_line, metadata";
  const { data: existingPeriodRows, error: exPerErr } = await supabase
    .from("pulse_retainer_periods")
    .select(periodSelectCols)
    .eq("client_id", sbCtx.clientId)
    .eq("job_id", job.id)
    .order("period_index", { ascending: true });
  if (exPerErr) throw new Error(`Failed loading existing retainer periods: ${exPerErr.message}`);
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

    await Promise.all([
      ...invUpdates.map(async (u) => {
        const { error: linkInvErr } = await supabase
          .from("pulse_job_invoices")
          .update({ retainer_period_id: u.targetPeriodId })
          .eq("id", u.id)
          .eq("client_id", sbCtx.clientId);
        if (linkInvErr) throw new Error(`Failed linking retainer period to slot: ${linkInvErr.message}`);
      }),
      ...expUpdates.map(async (u) => {
        const { error: linkExpErr } = await supabase
          .from("pulse_job_expenses")
          .update({ retainer_period_id: u.targetPeriodId })
          .eq("id", u.id)
          .eq("client_id", sbCtx.clientId);
        if (linkExpErr) throw new Error(`Failed linking retainer period to slot: ${linkExpErr.message}`);
      }),
    ]);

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
    fetchAllPagedRows((from, to) =>
      supabase.from("pulse_job_invoices").select("*").eq("client_id", sbCtx.clientId).in("job_id", cleanIds).order("id", { ascending: true }).range(from, to)
    ),
    fetchAllPagedRows((from, to) =>
      supabase.from("pulse_job_expenses").select("*").eq("client_id", sbCtx.clientId).in("job_id", cleanIds).order("id", { ascending: true }).range(from, to)
    ),
    fetchAllPagedRows((from, to) =>
      supabase.from("pulse_retainer_periods").select("*").eq("client_id", sbCtx.clientId).in("job_id", cleanIds).order("id", { ascending: true }).range(from, to)
    ),
  ]);
  if (jobsRes.error) throw new Error(`Failed loading retainer jobs for semantic sync: ${jobsRes.error.message}`);
  if (invRes.error) throw new Error(`Failed loading retainer invoices for semantic sync: ${invRes.error.message}`);
  if (expRes.error) throw new Error(`Failed loading retainer expenses for semantic sync: ${expRes.error.message}`);
  if (perRes.error) throw new Error(`Failed loading retainer periods for semantic sync: ${perRes.error.message}`);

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

/**
 * Checks whether a confirmed retainer period has clearable formulas on `cols`,
 * computes the exact Google Sheet bridge row offset (accounting for
 * `[UnifiedRetainer]` multi-chunk expansion), strips those formulas from
 * `sheetCellFormulas` and `custom_formulas`, and records one-shot bridge
 * override tokens in `extra_fields._formulaOverrides`.
 */
async function resolveAndStripRetainerPeriodFormulas_({
  supabase,
  sbCtx,
  job,
  periodRows = [],
  updatedPeriods = [],
  matchedPeriodRow = null,
  periodMetadata = null,
  invoices = [],
  expenses = null,
  seriesRecord = null,
  nextExtra = {},
  resolvedRowOffset = 0,
  resolvedPeriodYm = "",
  cols = [],
}) {
  const { hasClearableRetainerPeriodFormula, stripRetainerPeriodFieldFormulasAndBuildOverrides } =
    await import("./formulaOverrideHelper.js");
  if (
    !hasClearableRetainerPeriodFormula({
      periodMetadata: matchedPeriodRow?.metadata,
      jobCustomFormulas: job?.custom_formulas,
      rowOffset: resolvedRowOffset,
      cols,
    })
  ) {
    return null;
  }
  const [{ computeRetainerPeriodBridgeRowOffset }, { loadTenantKeyInfo }, tiersRes, expRes] =
    await Promise.all([
      import("./sheetBridge/unifiedRetainerBridgeCodec.js"),
      import("./tenantKeyInfoService.js"),
      job?.retainer_series_id
        ? Promise.resolve(
            supabase
              .from("pulse_retainer_rate_tiers")
              .select("*")
              .eq("client_id", sbCtx.clientId)
              .eq("retainer_series_id", job.retainer_series_id)
          ).catch(() => ({ data: [] }))
        : Promise.resolve({ data: [] }),
      Array.isArray(expenses)
        ? Promise.resolve({ data: expenses })
        : Promise.resolve(
            supabase
              .from("pulse_job_expenses")
              .select("*")
              .eq("client_id", sbCtx.clientId)
              .eq("job_id", job.id)
              .order("row_offset", { ascending: true })
              .order("slot_index", { ascending: true })
          ).catch(() => ({ data: [] })),
    ]);
  const tki = await loadTenantKeyInfo(sbCtx.clientId, { supabase, includeConnectorState: false }).catch(
    () => null
  );
  const bridgeRowOffset = computeRetainerPeriodBridgeRowOffset({
    job: { ...job, extra_fields: nextExtra },
    periods: updatedPeriods.length > 0 ? updatedPeriods : periodRows,
    preEditPeriods: periodRows,
    invoices,
    expenses: Array.isArray(expenses) ? expenses : expRes?.data || [],
    seriesRecord,
    rateTiers: tiersRes?.data || [],
    tenantKeyInfo: tki,
    targetPeriodId: matchedPeriodRow?.id,
    targetPeriodYm: resolvedPeriodYm,
    fallbackRowOffset: resolvedRowOffset,
  });
  return stripRetainerPeriodFieldFormulasAndBuildOverrides({
    periodMetadata: periodMetadata ?? matchedPeriodRow?.metadata,
    jobCustomFormulas: job?.custom_formulas,
    jobExtraFields: nextExtra,
    rowOffset: resolvedRowOffset,
    bridgeRowOffset,
    cols,
  });
}

export { PROTOTYPE_KEYS, buildVarSeriesKey_, deleteJobsAndChildrenDirect_, isPureRelationalCtx_, loadConfirmedRetainerContextDirect_, loadRetainerEntityTabMeta_, nonFormulaStr_, normText_, parseNonNegDays_, parseValidRowNum_, parseYmKeyFromDateObj_, projectSingleConfirmedRetainerGrid_, rebalanceVariableRetainerAutoPlaceholderExpense_, repackConfirmedAndSyncBridgeSafely_, resolveAndStripRetainerPeriodFormulas_, safeDateCell_, safeMoneyCell_, syncPureRetainerJobSemanticFormulasDirect_, toDateRawScalar_ };
