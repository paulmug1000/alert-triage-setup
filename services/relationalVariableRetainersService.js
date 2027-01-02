// Split module from services/relationalRetainersService.js — verbatim extraction (no logic changes).

import { getSupabaseAdmin, fetchAllPagedRows } from "./supabaseClient.js";
import { normalizeEditableClientName } from "../utils/noClientNameHelpers.js";
import { colLetterToNum, extractSheetIdFromUrl } from "./sheetUtils.js";
import { sanitizeFormulaInput } from "./userPermissions.js";
import { commitDirectRelationalProjectionToEngine_ } from "./masterEngineService.js";
import { withDeferredClientCommit } from "./deferredCommitAndRecalcCoordinator.js";
import { buildCanonicalJobTabHeaderRow } from "./relationalJobsService.js";
import { repackClientBridgeLayoutMap, splitEntityFormulasAndNotes, syncJobBridgeLayoutAfterDirectWrite, syncManyJobBridgeLayoutsAfterDirectWrite } from "./phase8BridgeLayoutService.js";
import { getToleranceValues } from "./sharedHelpers.js";
import { getExternalSheetLinksMapForClient, getJobExternalSheetLinks } from "./externalSheetLinksService.js";
import { formulaRefsExternalOrCustomTab_, isOverridableJobCostingDefaultFormula_, buildFormulaOverrideWarningResponse } from "./formulaOverrideHelper.js";
import { relinkNotesForJobChange } from "./pulseNotesService.js";
import { buildJobNoteKey, buildJobNoteLabel } from "../utils/pulseNotesKeys.js";
import { allocateSheetRowsAtomic, isClientSheetBridgeOff, isDirectRelationalWriteEnabled, mergePreservedJobExtraFields_, resolveDirectWriteContext_, resolveJobAndSlotDirect_, resolveSlotFkMapsDirect_ } from "./relationalWorkspaceService.js";
import { isJobCostingColJLikelihoodFormula, isJobCostingStyle, getJobCostingRowFormulasLetterMap, isNoEndDateSentinel, NO_END_DATE_SHEET_VALUE, isPlaceholderInvoice, isPlaceholderExpense, stripSheetTextEscape, canonicalizeInvoiceStatus, canonicalizeExpenseStatus, parseVariableRetainerTag, formatVariableRetainerTag, formatVarRetainerMonthJobName, parseSheetDate, evaluateVariableRetainerConversionEligibility, hasActiveCrmIntegration, isCrmDrivenTab, ALLOWED_JOB_ADDED_SOURCES, buildJobAddedMeta, resolveDirectCostPlaceholderVat, normalizePeriodDirectCostOverridesMap, normalizePeriodRevenueOverridesMap, resolveFixedRetainerPeriodTargetDirectCosts, resolveFixedRetainerPeriodTargetRevenue, checkFixedRetainerInPlaceRevenueAlignment } from "../utils/helpers.js";
import { PROTOTYPE_KEYS, buildVarSeriesKey_, deleteJobsAndChildrenDirect_, isPureRelationalCtx_, loadConfirmedRetainerContextDirect_, loadRetainerEntityTabMeta_, normText_, parseNonNegDays_, parseValidRowNum_, parseYmKeyFromDateObj_, projectSingleConfirmedRetainerGrid_, rebalanceVariableRetainerAutoPlaceholderExpense_, repackConfirmedAndSyncBridgeSafely_, safeDateCell_, safeMoneyCell_, syncPureRetainerJobSemanticFormulasDirect_, toDateRawScalar_ } from "./relationalRetainersShared.js";
import { changeRetainerMonthlyAmountDirect } from "./relationalRetainersService.js";
import {
  buildJobInvoiceLineIdsDbPatch,
  checkInvoiceLineAllocationsSchemaStatus,
  extractJobInvoiceLineIds,
} from "./invoiceLineAllocationsSchemaStatus.js";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/relationalVariableRetainersService.js must never run in browser code.");
}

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
    invoice_send_day: Math.max(1, Math.min(31, parseInt(String(sendDay), 10) || 28)),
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
    fetchAllPagedRows((from, to) =>
      supabase
        .from("pulse_job_invoices")
        .select("*")
        .eq("client_id", sbCtx.clientId)
        .in("job_id", jobIds)
        .order("row_offset", { ascending: true })
        .order("slot_index", { ascending: true })
        .order("id", { ascending: true })
        .range(from, to)
    ),
    fetchAllPagedRows((from, to) =>
      supabase
        .from("pulse_job_expenses")
        .select("*")
        .eq("client_id", sbCtx.clientId)
        .in("job_id", jobIds)
        .order("row_offset", { ascending: true })
        .order("slot_index", { ascending: true })
        .order("id", { ascending: true })
        .range(from, to)
    ),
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
  const bridgeOffCreate = isClientSheetBridgeOff(sbCtx);
  const allocatedRows = bridgeOffCreate
    ? null
    : await allocateSheetRowsAtomic(sbCtx, "confirmed", monthEntries.length + overflowCount, 2, 500000);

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
    const rowNum = bridgeOffCreate ? null : allocatedRows[allocCursor];
    allocCursor += 1 + monthOverflow;
    createdRowNums.push(rowNum ?? idx + 2);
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
      const jcMap = getJobCostingRowFormulasLetterMap("Confirmed", rowNum ?? 2, { hasExplicitContractorCosts: rowDc > 0 });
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
          accounting_line_ids: extractJobInvoiceLineIds(inv),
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

  const orderedInsertedJobs = bridgeOffCreate ? (insertedJobs || []) : null;
  const jobIdByRow = new Map(
    (insertedJobs || []).map((j, i) => [bridgeOffCreate ? createdRowNums[i] : Number(j.sheet_row_num), j.id])
  );
  const allInvInserts = [];
  const allExpInserts = [];
  const createLineAllocStatus = await checkInvoiceLineAllocationsSchemaStatus({ supabase }).catch(() => ({
    lineAllocationsReady: false,
  }));
  for (let idx = 0; idx < createdRowNums.length; idx++) {
    const jId = bridgeOffCreate ? orderedInsertedJobs?.[idx]?.id : jobIdByRow.get(createdRowNums[idx]);
    if (!jId) continue;
    for (const inv of invRowsPlan[idx]) {
      const invLineIds = extractJobInvoiceLineIds(inv);
      const { accounting_line_ids: _ignoredLineIds, ...invBase } = /** @type {any} */ (inv);
      const lineIdPatch =
        invLineIds.length > 0
          ? buildJobInvoiceLineIdsDbPatch(
              { accounting_line_ids: invLineIds, field_notes: invBase.field_notes },
              { typedReady: Boolean(createLineAllocStatus?.lineAllocationsReady), existingFieldNotes: invBase.field_notes }
            )
          : {};
      allInvInserts.push({ ...invBase, ...lineIdPatch, job_id: jId, client_id: sbCtx.clientId, client_name: sbCtx.clientName });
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
  const firstVarJobId = (bridgeOffCreate ? orderedInsertedJobs?.[0]?.id : jobIdByRow.get(createdRowNums[0])) || null;
  if (firstVarJobId) {
    const { initializeConfirmedJobBookingsBaseline } = await import("./bookingAdjustmentsService.js");
    await initializeConfirmedJobBookingsBaseline({
      supabase,
      sbCtx,
      jobId: firstVarJobId,
      tenantKeyInfo: tabMetaRes?.isPureEntity ? (tabMetaRes.tenantKeyInfo || {}) : {},
    }).catch((bErr) => console.warn("[relationalVariableRetainersService] var retainer baseline init warning:", bErr?.message || bErr));
  }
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
    targetActualIdx,
    targetActualRowNum: createdRowNums[targetActualIdx] || createdRowNums[0],
    targetActualJobId: (bridgeOffCreate ? orderedInsertedJobs?.[targetActualIdx]?.id : jobIdByRow.get(createdRowNums[targetActualIdx])) || null,
    createdRowNums,
    createdJobIds: bridgeOffCreate ? (orderedInsertedJobs || []).map((j) => j.id) : Array.from(jobIdByRow.values()),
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
  sessionUser = null,
  bookingOptions = null,
}) {
  if (!clientSheetId || (!jobUuid && !retainerSeriesId && (!client || !seriesName)) || baseRevenue === undefined) {
    return { handled: false };
  }
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "jobs")) return { handled: false };
  if (masterSheetId && !sbCtx.masterSheetId) sbCtx.masterSheetId = masterSheetId;
  return await withDeferredClientCommit(sbCtx, async () => {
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
  const beforeVarBaseSnap = targetSeries.retainerSeriesId
    ? await (await import("./bookingAdjustmentsService.js")).captureVariableRetainerSeriesSnapshot(supabase, sbCtx.clientId, targetSeries.retainerSeriesId).catch(() => null)
    : null;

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
  const slotUpdates = [];
  const slotInserts = [];
  const jobPatchTasks = [];
  const rebalanceTasks = [];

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
            slotUpdates.push({
              id: slot1.id,
              patch: {
                amount: newBaseRev,
                send_date: sendDateStr,
                raw_cells: [newBaseRev, slot1.invoice_ref || "", sendDateStr, slot1.days_to_pay ?? defaultDaysToPay, slot1.status || "", slot1.of_which_recharged || "", slot1.cost_month || ""],
              },
            });
          } else {
            slotInserts.push({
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

    jobPatchTasks.push({ jobId: m.job.id, jobUpdates });
    if (jobUpdates.direct_costs !== undefined) {
      rebalanceTasks.push({
        job: { ...m.job, ...jobUpdates },
        monthStart: m.mStart,
        targetDC: jobUpdates.direct_costs,
        existingExps: m.expenses || [],
      });
    }
  }

  for (let i = 0; i < slotInserts.length; i += 200) {
    const { error: iSlotErr } = await supabase.from("pulse_job_invoices").insert(slotInserts.slice(i, i + 200));
    if (iSlotErr) throw new Error(`Failed inserting variable retainer base invoice: ${iSlotErr.message}`);
  }
  for (let i = 0; i < slotUpdates.length; i += 25) {
    await Promise.all(
      slotUpdates.slice(i, i + 25).map(async (u) => {
        const { error: uSlotErr } = await supabase
          .from("pulse_job_invoices")
          .update(u.patch)
          .eq("id", u.id)
          .eq("client_id", sbCtx.clientId);
        if (uSlotErr) throw new Error(`Failed updating variable retainer base invoice: ${uSlotErr.message}`);
      })
    );
  }
  for (let i = 0; i < jobPatchTasks.length; i += 25) {
    await Promise.all(
      jobPatchTasks.slice(i, i + 25).map(async (j) => {
        const { error: jobUpdErr } = await supabase
          .from("pulse_jobs")
          .update(j.jobUpdates)
          .eq("id", j.jobId)
          .eq("client_id", sbCtx.clientId);
        if (jobUpdErr) throw new Error(`Failed updating variable retainer month ${j.jobId}: ${jobUpdErr.message}`);
      })
    );
  }
  for (let i = 0; i < rebalanceTasks.length; i += 10) {
    await Promise.all(
      rebalanceTasks.slice(i, i + 10).map((t) =>
        rebalanceVariableRetainerAutoPlaceholderExpense_(supabase, sbCtx, {
          job: t.job,
          monthStart: t.monthStart,
          targetDC: t.targetDC,
          existingExps: t.existingExps,
          expDay,
          defaultDaysToPay,
          vatClean: targetSeries.vat || "Yes",
          defaultDirectCostVat: tolerance?.defaultDirectCostVat,
        })
      )
    );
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
      const bridgeOffGrow = isClientSheetBridgeOff(sbCtx);
      const allocatedGrowRows = bridgeOffGrow ? null : await allocateSheetRowsAtomic(sbCtx, "confirmed", toGrow, 2, 500000);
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
        const rNum = bridgeOffGrow ? null : allocatedGrowRows[k - 1];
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
          const jcMap = getJobCostingRowFormulasLetterMap("Confirmed", rNum ?? 2, { hasExplicitContractorCosts: newBaseDC > 0 });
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
  if (beforeVarBaseSnap) {
    await (await import("./bookingAdjustmentsService.js")).reconcileVariableRetainerSeriesAfterMutation({
      supabase, sbCtx, beforeSeriesSnapshot: beforeVarBaseSnap, sessionUser, sourceOrigin: "portal", bookingOptions,
    }).catch(() => {});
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
  });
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
  sessionUser = null,
  bookingOptions = null,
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

  const effSeriesIdForBooking = retainerSeriesId || job.retainer_series_id || null;
  let beforeSeriesSnap = null;
  if (effSeriesIdForBooking) {
    try {
      const baMod = await import("./bookingAdjustmentsService.js");
      if (typeof baMod.captureVariableRetainerSeriesSnapshot === "function") {
        beforeSeriesSnap = await baMod.captureVariableRetainerSeriesSnapshot(supabase, sbCtx.clientId, effSeriesIdForBooking).catch(() => null);
      }
    } catch { }
  }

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
  if (beforeSeriesSnap && effSeriesIdForBooking) {
    try {
      const baMod = await import("./bookingAdjustmentsService.js");
      if (typeof baMod.reconcileVariableRetainerSeriesAfterMutation === "function") {
        await baMod.reconcileVariableRetainerSeriesAfterMutation({
          supabase,
          sbCtx,
          beforeSeriesSnapshot: beforeSeriesSnap,
          sessionUser,
          sourceOrigin: "portal",
          bookingOptions,
        }).catch(() => null);
      }
    } catch { }
  }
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
  sessionUser = null,
  bookingOptions = null,
}) {
  if (!clientSheetId || !job) return { handled: false };
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "jobs")) return { handled: false };
  if (masterSheetId && !sbCtx.masterSheetId) sbCtx.masterSheetId = masterSheetId;
  return await withDeferredClientCommit(sbCtx, async () => {
  const retMod = await import("./retainers.js");
  const newClient = normalizeEditableClientName(job.client);
  const newSeriesName = String(job.jobName || "").replace(/[\r\n\t]+/g, " ").replace(/\|/g, "-").trim();
  const allowBlank = Boolean(job.retainerSeriesId || job.jobUuid || (!normalizeEditableClientName(job.originalClient) && (job.originalJobName || job.sheetRow || job.varSeriesMonths?.some((m) => m?.jobUuid || m?.sheetRow))));
  if ((!newClient && !allowBlank) || !newSeriesName) {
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
  const beforeVarSaveSnap = targetSeries.retainerSeriesId
    ? await (await import("./bookingAdjustmentsService.js")).captureVariableRetainerSeriesSnapshot(supabase, sbCtx.clientId, targetSeries.retainerSeriesId).catch(() => null)
    : null;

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
  const saveLineAllocStatusVar = await checkInvoiceLineAllocationsSchemaStatus({ supabase }).catch(() => ({
    lineAllocationsReady: false,
  }));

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
        const sameRefMatchedInv = Boolean(
          !isPh &&
            refLow &&
            matchedInv &&
            !matchedInv.is_placeholder &&
            String(matchedInv.invoice_ref || "").trim().toLowerCase() === refLow
        );
        const preservedLineIdsVar = sameRefMatchedInv ? extractJobInvoiceLineIds(matchedInv) : [];
        const lineAllocStatusVar = saveLineAllocStatusVar;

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
          ...(sameRefMatchedInv && matchedInv?.field_notes && typeof matchedInv.field_notes === "object" && matchedInv.field_notes._paymentTiming !== undefined
            ? { field_notes: { _paymentTiming: JSON.parse(JSON.stringify(matchedInv.field_notes._paymentTiming)) } }
            : {}),
        };
        const sp = splitEntityFormulasAndNotes({ entityType: "job_invoice", record: rec, tabName: "Confirmed" });
        const lineIdPatchVar = buildJobInvoiceLineIdsDbPatch(
          { accounting_line_ids: preservedLineIdsVar, field_notes: sp.fieldNotes },
          { typedReady: Boolean(lineAllocStatusVar?.lineAllocationsReady), existingFieldNotes: sp.fieldNotes }
        );
        const fullPayload = { ...rec, field_formulas: sp.fieldFormulas, field_notes: sp.fieldNotes, ...lineIdPatchVar };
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
          ...(Array.isArray(item.accountingLineIds)
            ? { accounting_line_ids: item.accountingLineIds }
            : (matchedExp && !isPh && Array.isArray(matchedExp.accounting_line_ids)
                ? { accounting_line_ids: matchedExp.accounting_line_ids }
                : {})),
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
        if (matchedExp?.field_notes && typeof matchedExp.field_notes === "object") {
          const nextFn = sp.fieldNotes && typeof sp.fieldNotes === "object" ? { ...sp.fieldNotes } : {};
          if (matchedExp.field_notes._paymentTiming && !nextFn._paymentTiming) {
            nextFn._paymentTiming = matchedExp.field_notes._paymentTiming;
          }
          if (matchedExp.field_notes._lineAllocations && !nextFn._lineAllocations) {
            nextFn._lineAllocations = matchedExp.field_notes._lineAllocations;
          }
          sp.fieldNotes = nextFn;
        }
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
      const bridgeOffGrow = isClientSheetBridgeOff(sbCtx);
      const allocatedGrowRows = bridgeOffGrow ? null : await allocateSheetRowsAtomic(sbCtx, "confirmed", toGrow, 2, 500000);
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
        const rNum = bridgeOffGrow ? null : allocatedGrowRows[k - 1];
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
          const jcMap = getJobCostingRowFormulasLetterMap("Confirmed", rNum ?? 2, { hasExplicitContractorCosts: newBaseDC > 0 });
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
  if (beforeVarSaveSnap) {
    await (await import("./bookingAdjustmentsService.js")).reconcileVariableRetainerSeriesAfterMutation({
      supabase, sbCtx, beforeSeriesSnapshot: beforeVarSaveSnap, sessionUser, sourceOrigin: "portal", bookingOptions,
    }).catch(() => {});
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
  });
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
      accounting_line_ids: extractJobInvoiceLineIds(inv),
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
        accounting_line_ids: [],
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
      const pipeAllocStatus = await checkInvoiceLineAllocationsSchemaStatus({ supabase }).catch(() => ({
        lineAllocationsReady: false,
      }));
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
        const lineIdPatchPipe = buildJobInvoiceLineIdsDbPatch(
          { accounting_line_ids: extractJobInvoiceLineIds(inv), field_notes: spInv.fieldNotes },
          { typedReady: Boolean(pipeAllocStatus?.lineAllocationsReady), existingFieldNotes: spInv.fieldNotes }
        );
        return { ...rec, field_formulas: spInv.fieldFormulas, field_notes: spInv.fieldNotes, ...lineIdPatchPipe };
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
  const baModConv = await import("./bookingAdjustmentsService.js");
  const beforeConvBookingSnap = await baModConv.captureJobBookingSnapshot(supabase, sbCtx.clientId, job.id, { preloadedJob: job }).catch(() => null);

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
    skipCommit: true,
  });

  if (!varRes.success) {
    return {
      handled: true,
      statusCode: 400,
      success: false,
      error: varRes.error || "Failed to convert job to variable retainer",
    };
  }

  // Migrate pulse_notes BEFORE deleting old job; roll back created series/jobs on failure
  const firstCreatedJobId = varRes.createdJobIds?.[0] || null;
  const targetActualJobId = varRes.targetActualJobId || firstCreatedJobId;
  const newFirstJobName = varRes.createdRowsForUi?.[0]?.jobName || finalJobNameRaw;
  const targetActualUiRow =
    (Number.isInteger(varRes.targetActualIdx) && varRes.createdRowsForUi?.[varRes.targetActualIdx]) ||
    (varRes.targetActualRowNum != null ? (varRes.createdRowsForUi || []).find((r) => r.rowNum === varRes.targetActualRowNum) : null) ||
    varRes.createdRowsForUi?.[0];
  const targetActualJobName = targetActualUiRow?.jobName || newFirstJobName;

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

  try {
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
      const { error: baMigErr } = await supabase
        .from("pulse_booking_adjustments")
        .update({ job_id: firstCreatedJobId })
        .eq("client_id", sbCtx.clientId)
        .eq("job_id", job.id);
      if (baMigErr && baMigErr.code !== "42P01" && baMigErr.code !== "PGRST205") {
        throw new Error(`Failed migrating booking adjustments: ${baMigErr.message}`);
      }
      if (beforeConvBookingSnap) {
        const { checkBookingAdjustmentsSchemaStatus, buildJobBookingsMetaDbPatch } = await import("./bookingAdjustmentsSchemaStatus.js");
        const baStatus = await checkBookingAdjustmentsSchemaStatus({ supabase }).catch(() => ({ jobColsReady: false }));
        const { data: firstVarRow } = await supabase.from("pulse_jobs").select("extra_fields").eq("client_id", sbCtx.clientId).eq("id", firstCreatedJobId).maybeSingle();
        const carryPatch = buildJobBookingsMetaDbPatch(
          {
            excludeFromBookings: Boolean(beforeConvBookingSnap.excludeFromBookings || job.exclude_from_bookings),
            excludeFromBookingsReason: String(job.exclude_from_bookings_reason || ""),
            ...(beforeConvBookingSnap.hasBaseline
              ? {
                  baselineRevenue: beforeConvBookingSnap.baselineRevenue,
                  baselineIncome: beforeConvBookingSnap.baselineIncome,
                  baselineMonths: beforeConvBookingSnap.baselineMonths,
                }
              : {}),
          },
          { jobColsReady: baStatus.jobColsReady, existingExtraFields: firstVarRow?.extra_fields || null }
        );
        const { error: carryErr } = await supabase.from("pulse_jobs").update(carryPatch).eq("client_id", sbCtx.clientId).eq("id", firstCreatedJobId);
        if (carryErr) throw new Error(`Failed carrying bookings metadata: ${carryErr.message}`);
      }
      const { relinkCommissionsForJobTransition } = await import("./commissionsService.js");
      await relinkCommissionsForJobTransition({
        supabase,
        clientId: sbCtx.clientId,
        fromJobId: job.id,
        fromRetainerSeriesId: job.retainer_series_id || null,
        toJobId: firstCreatedJobId,
        toRetainerSeriesId: varRes.seriesId || null,
        toTabType: "confirmed",
        clearRetainerSeriesIfAbsent: true,
      });
    }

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
          .eq("client_id", sbCtx.clientId)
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
    }).catch((err) => {
      console.warn("[relationalVariableRetainersService] relinkNotesForJobChange warning:", err?.message || err);
    });

    if (targetActualJobId && firstCreatedJobId && targetActualJobId !== firstCreatedJobId) {
      await relinkNotesForJobChange({
        clientName: sbCtx.clientName,
        oldJobKey: targetActualJobKey,
        newJobKey: targetActualJobKey,
        newJobLabel: buildJobNoteLabel({ client: finalClient, jobName: targetActualJobName, projectCode: finalProjectCode }),
        invoices: elig.realInvoices,
        directExpenses: elig.realExpenses,
      }).catch((err) => {
        console.warn("[relationalVariableRetainersService] relinkNotesForJobChange warning:", err?.message || err);
      });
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
    if (firstCreatedJobId) {
      const { repointJobTransitionForeignKeys } = await import("./utils/jobTransitionFkHelpers.js");
      await repointJobTransitionForeignKeys({ supabase, clientId: sbCtx.clientId, fromJobId: job.id, toJobId: firstCreatedJobId });
    }
    const { error: delOldJobErr } = await supabase.from("pulse_jobs").delete().eq("client_id", sbCtx.clientId).eq("id", job.id);
    if (delOldJobErr) throw new Error(`Failed deleting old job after conversion: ${delOldJobErr.message}`);
  } catch (convErr) {
    if (Array.isArray(varRes.createdJobIds) && varRes.createdJobIds.length > 0) {
      const { error: rbJobErr } = await supabase.from("pulse_jobs").delete().eq("client_id", sbCtx.clientId).in("id", varRes.createdJobIds);
      if (rbJobErr) console.warn("[relationalVariableRetainersService] Rollback jobs warning:", rbJobErr.message);
    }
    if (varRes.seriesId) {
      const { error: rbSerErr } = await supabase.from("pulse_retainer_series").delete().eq("client_id", sbCtx.clientId).eq("id", varRes.seriesId);
      if (rbSerErr) console.warn("[relationalVariableRetainersService] Rollback series warning:", rbSerErr.message);
    }
    throw convErr;
  }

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

  if (beforeConvBookingSnap && firstCreatedJobId) {
    await baModConv.reconcileJobBookingAfterMutation({
      supabase,
      sbCtx,
      beforeSnapshot: beforeConvBookingSnap,
      afterJobId: firstCreatedJobId,
      sourceOrigin: "portal",
      skipCacheAndDirty: true,
    }).catch(() => null);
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
  newPeriodDirectCosts = undefined,
  resetToBase = false,
  isSysAdmin = false,
  userEmail = "",
  sessionUser = null,
  bookingOptions = null,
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
  return await withDeferredClientCommit(sbCtx, async () => {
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

  const prevJobExtraSnap = job.extra_fields && typeof job.extra_fields === "object" ? JSON.parse(JSON.stringify(job.extra_fields)) : {};
  const prevJobCustomSnap = job.custom_formulas && typeof job.custom_formulas === "object" ? JSON.parse(JSON.stringify(job.custom_formulas)) : {};
  const prevPeriodSnap = matchedPeriodRow ? { direct_costs: matchedPeriodRow.direct_costs, metadata: matchedPeriodRow.metadata } : null;
  const baseMonthlyDc = Number(job.is_job_costing ? (job.jc_contractor_costs ?? job.direct_costs) : job.direct_costs) || 0;
  let updatedPeriods = periodRows.map((p) => {
    if (!matchedPeriodRow || p.id !== matchedPeriodRow.id) return p;
    const nextMeta = { ...(p.metadata && typeof p.metadata === "object" ? p.metadata : {}) };
    if (resetToBase) delete nextMeta.directCostOverridden; else nextMeta.directCostOverridden = true;
    return { ...p, direct_costs: resetToBase ? baseMonthlyDc : parsedAmt, metadata: nextMeta };
  });
  let dcFormulaRes = null;
  const { resolveAndStripRetainerPeriodFormulas_ } = await import("./relationalRetainersShared.js");
  dcFormulaRes = await resolveAndStripRetainerPeriodFormulas_({ supabase, sbCtx, job, periodRows, updatedPeriods, matchedPeriodRow, periodMetadata: updatedPeriods.find((p) => p.id === matchedPeriodRow?.id)?.metadata, invoices: jobInvs, expenses: jobExps, seriesRecord, nextExtra, resolvedRowOffset, resolvedPeriodYm, cols: ["10", "16", "33"] });
  if (dcFormulaRes?.changed) updatedPeriods = updatedPeriods.map((p) => (matchedPeriodRow && p.id === matchedPeriodRow.id ? { ...p, metadata: dcFormulaRes.nextPeriodMeta } : p));
  const finalJobExtra = dcFormulaRes?.changed ? dcFormulaRes.nextJobExtra : nextExtra;
  const { captureJobBookingSnapshot, reconcileJobBookingAfterMutation } = await import("./bookingAdjustmentsService.js");
  const beforePeriodBookingSnap = await captureJobBookingSnapshot(supabase, sbCtx.clientId, job.id, { preloadedJob: job, preloadedPeriods: periodRows, preloadedSeries: seriesRecord }).catch(() => null);
  const { error: updJobErr } = await supabase
    .from("pulse_jobs")
    .update({ extra_fields: finalJobExtra, ...(dcFormulaRes?.changed ? { custom_formulas: dcFormulaRes.nextJobCustomFormulas } : {}) })
    .eq("id", job.id)
    .eq("client_id", sbCtx.clientId);
  if (updJobErr) throw new Error(`Failed updating retainer period override on job: ${updJobErr.message}`);

  if (matchedPeriodRow) {
    const updPeriod = updatedPeriods.find((p) => p.id === matchedPeriodRow.id);
    const { error: updPerErr } = await supabase
      .from("pulse_retainer_periods")
      .update({
        direct_costs: updPeriod.direct_costs,
        metadata: updPeriod.metadata,
        ...(Object.prototype.hasOwnProperty.call(matchedPeriodRow, "is_manual_override")
          ? { is_manual_override: resetToBase ? Boolean(updPeriod.metadata?.revenueOverridden) : true }
          : {}),
      })
      .eq("id", matchedPeriodRow.id)
      .eq("client_id", sbCtx.clientId);
    if (updPerErr) {
      const { error: rbErr } = await supabase.from("pulse_jobs").update({ extra_fields: prevJobExtraSnap, ...(dcFormulaRes?.changed ? { custom_formulas: prevJobCustomSnap } : {}) }).eq("id", job.id).eq("client_id", sbCtx.clientId);
      if (rbErr) console.warn("[relationalVariableRetainersService] Rollback job extra warning:", rbErr.message);
      throw new Error(`Failed updating retainer period direct cost: ${updPerErr.message}`);
    }
  }

  const updatedJob = { ...job, extra_fields: finalJobExtra, ...(dcFormulaRes?.changed ? { custom_formulas: dcFormulaRes.nextJobCustomFormulas } : {}) };

  // Determine effective period target for response & rebalancing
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

  try {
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
  } catch (expSyncErr) {
    const { error: rbJobErr } = await supabase.from("pulse_jobs").update({ extra_fields: prevJobExtraSnap, ...(dcFormulaRes?.changed ? { custom_formulas: prevJobCustomSnap } : {}) }).eq("id", job.id).eq("client_id", sbCtx.clientId);
    if (rbJobErr) console.warn("[relationalVariableRetainersService] Rollback job extra warning:", rbJobErr.message);
    if (matchedPeriodRow && prevPeriodSnap) {
      const { error: rbPerErr } = await supabase.from("pulse_retainer_periods").update(prevPeriodSnap).eq("id", matchedPeriodRow.id).eq("client_id", sbCtx.clientId);
      if (rbPerErr) console.warn("[relationalVariableRetainersService] Rollback period warning:", rbPerErr.message);
    }
    throw expSyncErr;
  }

  await syncJobBridgeLayoutAfterDirectWrite(supabase, sbCtx, {
    tabName: "Confirmed",
    jobId: job.id,
    repackSlots: false,
  });
  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Confirmed"], {
    deferComparisonRecompute: true,
    editedJobId: job.id,
  });
  if (beforePeriodBookingSnap) {
    const bRes = await reconcileJobBookingAfterMutation({
      supabase,
      sbCtx,
      beforeSnapshot: beforePeriodBookingSnap,
      afterJobId: job.id,
      sessionUser: sessionUser || (userEmail ? { email: userEmail, isAdmin: isSysAdmin } : null),
      sourceOrigin: "portal",
      bookingOptions,
      editContext: { kind: "override" },
    }).catch(() => null);
    if (bRes?.mode === "record_adjustment" || bRes?.mode === "update_baseline") {
      const { recalculateClientPureRelational } = await import("./calcEngine/pureRelationalCalcEngine.js");
      await recalculateClientPureRelational({
        clientId: sbCtx.clientId,
        clientName: sbCtx.clientName,
        persist: true,
        dirtyDomains: ["confirmed"],
      }).catch(() => {});
    }
  }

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
  });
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
  newPeriodRevenue = undefined,
  resetToBase = false,
  allowPlacedPeriod = false,
  isSysAdmin = false,
  userEmail = "",
  sessionUser = null,
  bookingOptions = null,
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
  return await withDeferredClientCommit(sbCtx, async () => {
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

  const isUnifiedAnchorRetainer = periodRows.some((p) => p?.metadata?.unifiedPeriodAnchor === true);

  if (resetToBase && isUnifiedAnchorRetainer && resolvedPeriodYm) {
    const { setRetainerPeriodOverride } = await import("./unifiedRetainerService.js");
    await setRetainerPeriodOverride({
      sessionUser: sessionUser || { email: userEmail || "system", role: "Admin", isAdmin: true },
      clientId: sbCtx.clientId,
      clientSheetId: sbCtx.clientSheetId || cleanSheetId,
      clientName: sbCtx.clientName,
      jobId: job.id,
      retainerSeriesId: job.retainer_series_id || "",
      periodYm: resolvedPeriodYm,
      resetToTier: true,
      unlockClosedMonths: true,
      bookingOptions,
    });
    return {
      handled: true,
      success: true,
      mode: "unified_reset",
      jobUuid: job.id,
      retainerPeriodId: matchedPeriodRow?.id || null,
      periodIndex: resolvedPeriodIndex,
      rowOffset: resolvedRowOffset,
      periodYm: resolvedPeriodYm,
      isOverridden: false,
    };
  }

  // If overriding to a non-aligned amount (e.g. £0.00 pause or <50% / >=150%), carve out this period cleanly
  // Never shatter unified lifecycle retainers (single-row multi-tier schedules handle arbitrary per-period overrides in place).
  if (!resetToBase && !alignment.aligned && !isUnifiedAnchorRetainer) {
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
      newMonthlyAmount: Math.round((parsedAmt / Math.max(1, intervalMonths)) * 100) / 100,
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

  const prevJobExtraRevSnap = job.extra_fields && typeof job.extra_fields === "object" ? JSON.parse(JSON.stringify(job.extra_fields)) : {};
  const prevJobCustomRevSnap = job.custom_formulas && typeof job.custom_formulas === "object" ? JSON.parse(JSON.stringify(job.custom_formulas)) : {};
  const prevPeriodRevSnap = matchedPeriodRow?.id ? { revenue: matchedPeriodRow.revenue, metadata: matchedPeriodRow.metadata } : null;
  let nextMeta = matchedPeriodRow?.metadata && typeof matchedPeriodRow.metadata === "object" ? { ...matchedPeriodRow.metadata } : {};
  if (resetToBase) delete nextMeta.revenueOverridden; else nextMeta.revenueOverridden = true;
  const { resolveAndStripRetainerPeriodFormulas_ } = await import("./relationalRetainersShared.js");
  const revFormulaRes = await resolveAndStripRetainerPeriodFormulas_({ supabase, sbCtx, job, periodRows, updatedPeriods: periodRows.map((p) => (matchedPeriodRow && p.id === matchedPeriodRow.id ? { ...p, revenue: resetToBase ? basePeriodRevenue : parsedAmt, metadata: nextMeta } : p)), matchedPeriodRow, periodMetadata: nextMeta, invoices: jobInvs, seriesRecord, nextExtra, resolvedRowOffset, resolvedPeriodYm, cols: ["32"] });
  if (revFormulaRes?.changed) nextMeta = revFormulaRes.nextPeriodMeta;
  const finalJobExtraRev = revFormulaRes?.changed ? revFormulaRes.nextJobExtra : nextExtra;
  const { captureJobBookingSnapshot, reconcileJobBookingAfterMutation } = await import("./bookingAdjustmentsService.js");
  const beforePeriodBookingSnap = await captureJobBookingSnapshot(supabase, sbCtx.clientId, job.id, { preloadedJob: job, preloadedPeriods: periodRows, preloadedSeries: seriesRecord }).catch(() => null);
  const { error: updJobErr } = await supabase
    .from("pulse_jobs")
    .update({ extra_fields: finalJobExtraRev, ...(revFormulaRes?.changed ? { custom_formulas: revFormulaRes.nextJobCustomFormulas } : {}) })
    .eq("id", job.id)
    .eq("client_id", sbCtx.clientId);
  if (updJobErr) throw new Error(`Failed updating retainer period revenue override on job: ${updJobErr.message}`);

  if (matchedPeriodRow?.id) {
    const { error: updPeriodErr } = await supabase
      .from("pulse_retainer_periods")
      .update({
        revenue: resetToBase ? basePeriodRevenue : parsedAmt,
        metadata: nextMeta,
        ...(Object.prototype.hasOwnProperty.call(matchedPeriodRow, "is_manual_override")
          ? { is_manual_override: resetToBase ? Boolean(nextMeta.directCostOverridden) : true }
          : {}),
      })
      .eq("id", matchedPeriodRow.id)
      .eq("client_id", sbCtx.clientId);
    if (updPeriodErr) {
      const { error: rbErr } = await supabase.from("pulse_jobs").update({ extra_fields: prevJobExtraRevSnap, ...(revFormulaRes?.changed ? { custom_formulas: prevJobCustomRevSnap } : {}) }).eq("id", job.id).eq("client_id", sbCtx.clientId);
      if (rbErr) console.warn("[relationalVariableRetainersService] Rollback job extra warning:", rbErr.message);
      throw new Error(`Failed updating retainer period revenue: ${updPeriodErr.message}`);
    }
  }

  const { buildCompatRawCellsForInvoice, buildRetainerPeriodPlaceholderInvoice } = await import(
    "./domain/jobItemsDomainService.js"
  );
  try {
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
        });
        const { error: insInvErr } = await supabase.from("pulse_job_invoices").insert(created);
        if (insInvErr) throw new Error(`Failed inserting retainer period placeholder invoice: ${insInvErr.message}`);
      }
    }
  } catch (invRevErr) {
    const { error: rbJobErr } = await supabase.from("pulse_jobs").update({ extra_fields: prevJobExtraRevSnap, ...(revFormulaRes?.changed ? { custom_formulas: prevJobCustomRevSnap } : {}) }).eq("id", job.id).eq("client_id", sbCtx.clientId);
    if (rbJobErr) console.warn("[relationalVariableRetainersService] Rollback job extra warning:", rbJobErr.message);
    if (matchedPeriodRow?.id && prevPeriodRevSnap) {
      const { error: rbPerErr } = await supabase.from("pulse_retainer_periods").update(prevPeriodRevSnap).eq("id", matchedPeriodRow.id).eq("client_id", sbCtx.clientId);
      if (rbPerErr) console.warn("[relationalVariableRetainersService] Rollback period warning:", rbPerErr.message);
    }
    throw invRevErr;
  }

  await syncJobBridgeLayoutAfterDirectWrite(supabase, sbCtx, {
    tabName: "Confirmed",
    jobId: job.id,
    repackSlots: false,
  });
  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Confirmed"], {
    deferComparisonRecompute: true,
    editedJobId: job.id,
  });
  if (beforePeriodBookingSnap) {
    const bRes = await reconcileJobBookingAfterMutation({
      supabase,
      sbCtx,
      beforeSnapshot: beforePeriodBookingSnap,
      afterJobId: job.id,
      sessionUser: sessionUser || (userEmail ? { email: userEmail, isAdmin: isSysAdmin } : null),
      sourceOrigin: "portal",
      bookingOptions,
      editContext: { kind: "override" },
    }).catch(() => null);
    if (bRes?.mode === "record_adjustment" || bRes?.mode === "update_baseline") {
      const { recalculateClientPureRelational } = await import("./calcEngine/pureRelationalCalcEngine.js");
      await recalculateClientPureRelational({
        clientId: sbCtx.clientId,
        clientName: sbCtx.clientName,
        persist: true,
        dirtyDomains: ["confirmed"],
      }).catch(() => {});
    }
  }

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
  });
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
