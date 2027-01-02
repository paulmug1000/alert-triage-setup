/**
 * ============================================================================
 * RETAINER ALERT — MOVE / ATTACH POSSIBLE MATCH INVOICE SERVICE
 * ============================================================================
 * Provides preview & apply handlers for the `retainer_invoice` alert card's
 * "Move invoice to retainer" / "Attach invoice to retainer" workflow.
 *
 * Strictly server-only (`typeof window !== "undefined"` throws).
 * Zero `sheetsClient` / `googleapis` imports.
 * ============================================================================
 */

import {
  canonicalizeInvoiceStatus,
  formatVariableRetainerTag,
  isPlaceholderExpense,
  isPlaceholderInvoice,
  parseVariableRetainerTag,
  resolveFixedRetainerPeriodTargetRevenue,
  sanitizeSpreadsheetTerms,
  stripSheetTextEscape,
} from "../utils/helpers.js";
import { getCurrencySymbol, parseMoney } from "../utils/formatMoney.js";
import { parseInvoiceDateToYmd } from "../utils/portalInvoicesHelpers.js";
import { getSupabaseAdmin } from "./supabaseClient.js";
import { resolveSupabaseSheetContext } from "./masterEngineService.js";
import { resolveAuthorizedApiTenant, isReadOnlySession } from "./userPermissions.js";
import { loadTenantKeyInfo } from "./tenantKeyInfoService.js";
import { unwrapSheetId } from "./sheetTokenService.js";
import { preloadClientRelationalJobsBundle } from "./relationalJobsService.js";
import { invalidatePmaClientCache } from "./cacheService.js";
import { withDeferredClientCommit } from "./deferredCommitAndRecalcCoordinator.js";
import { commitDirectRelationalProjectionToEngine_ } from "./masterEngineRecomputeService.js";
import { relinkCommissionsForJobTransition } from "./commissionsService.js";
import { getToleranceValues, normalizeAccountingInvoiceDbRow, reconcileInvoiceRechargedFromLines, resolveCanonicalInvoiceMatch } from "./sharedHelpers.js";
import {
  moveInvoiceToJobDirect,
  deleteJobDirect,
} from "./relationalWorkspaceCatalogService.js";
import { reconcileAndPersistJobSlotsDirect_ } from "./relationalWorkspaceJobsCoreService.js";
import { syncFixedRetainerPeriodsAndSeriesDirect_ } from "./relationalRetainersShared.js";
import { updateFixedRetainerPeriodRevenueDirect } from "./relationalVariableRetainersService.js";
import { syncJobBridgeLayoutAfterDirectWrite } from "./phase8BridgeRepackAndCutoverService.js";
import {
  captureConfirmedJobBookingsBeforeSafe,
  reconcileConfirmedJobBookingsAfterSafe,
} from "./utils/jobSlotMoveMetaHelpers.js";
import { getNonZeroLineItems_ } from "./invoiceMatchingHelpers.js";
import {
  applyMovedInvoiceSlotMetadataDirect,
  buildJobInvoiceLineIdsDbPatch,
  checkInvoiceLineAllocationsSchemaStatus,
} from "./invoiceLineAllocationsSchemaStatus.js";
import { logPmaActivity } from "./pmaLogger.js";
import { loadClientCustomerPaymentStats, lookupCustomerPaymentStat } from "./customerPaymentStatsService.js";
import {
  normalizePaymentDateYmd,
  resolveExpectedPaymentDateMode,
  resolveInvoicePaymentDates,
} from "../utils/invoicePaymentDateEngine.js";
import { clearOriginalSendDateOnSlot } from "./utils/retainerMatchingAndOriginalDateHelpers.js";
import { formatGasDate } from "./utils/sheetValueUtils.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/retainerMoveInvoiceService.js must never run in browser code."
  );
}

const MONTHS_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const EPOCH_1899_MS = new Date(1899, 11, 30).getTime();

function round2_(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function normalizeRefKey_(v) {
  return stripSheetTextEscape(String(v || ""))
    .trim()
    .replace(/^#/, "")
    .replace(/\s+/g, "")
    .toLowerCase();
}

function parseDateAny_(raw) {
  if (!raw && raw !== 0) return null;
  if (raw instanceof Date) return Number.isNaN(raw.getTime()) ? null : raw;
  if (typeof raw === "number" && raw > 20000 && raw < 100000) {
    return new Date(EPOCH_1899_MS + Math.round(raw * 86400000));
  }
  const s = String(raw).trim();
  if (!s) return null;
  if (/^\d{5}(\.\d+)?$/.test(s)) {
    const ser = parseFloat(s);
    if (ser > 20000 && ser < 100000) return new Date(EPOCH_1899_MS + Math.round(ser * 86400000));
  }
  const dmy = /^(\d{1,2})-([A-Za-z]{3})-(\d{2,4})$/.exec(s);
  if (dmy) {
    const mo = MONTHS_SHORT.findIndex((m) => m.toLowerCase() === dmy[2].toLowerCase());
    if (mo >= 0) {
      let yr = parseInt(dmy[3], 10);
      if (yr < 100) yr += yr >= 70 ? 1900 : 2000;
      const d = new Date(yr, mo, parseInt(dmy[1], 10));
      if (!Number.isNaN(d.getTime())) return d;
    }
  }
  const ymd = parseInvoiceDateToYmd(s);
  if (ymd) {
    const [y, m, d] = ymd.split("-").map(Number);
    const parsed = new Date(y, m - 1, d);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}

function fmtShortDate_(d) {
  if (!(d instanceof Date) || Number.isNaN(d.getTime())) return "";
  return formatGasDate(d, "Europe/London", "d-MMM-yy");
}

function ymFromDate_(d) {
  if (!(d instanceof Date) || Number.isNaN(d.getTime())) return "";
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

function formatPeriodLabel_(ymStr) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(ymStr || "").trim());
  if (!m) return "";
  const mo = parseInt(m[2], 10) - 1;
  return mo >= 0 && mo <= 11 ? `${MONTHS_SHORT[mo]} ${m[1]}` : "";
}

function addMonthsToYm_(ymStr, delta) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(ymStr || "").trim());
  if (!m) return "";
  const tot = parseInt(m[1], 10) * 12 + (parseInt(m[2], 10) - 1) + (Number(delta) || 0);
  const yr = Math.floor(tot / 12);
  const mo = ((tot % 12) + 12) % 12;
  return `${yr}-${String(mo + 1).padStart(2, "0")}`;
}

function parseValidRow_(v) {
  const n = parseInt(String(v ?? ""), 10);
  return Number.isInteger(n) && n >= 2 ? n : null;
}

function isJobVariableRetainer_(job) {
  const raw = String(job?.uneven_split ?? job?.raw_scalars?.["30"] ?? "").trim();
  return raw.startsWith("[VarRetainer]") ? parseVariableRetainerTag(raw) : null;
}

function isJobRetainer_(job) {
  if (!job) return false;
  if (isJobVariableRetainer_(job)) return true;
  return String(job.job_type || "").toLowerCase().includes("retainer") || Boolean(job.retainer_series_id);
}

export function findTargetRetainerJob_(bundle, { jobUuid, retainerPeriodId, retainerSeriesId, parentRowNum, client, jobName }) {
  const confirmed = bundle?.jobsByTab?.Confirmed || [];
  if (jobUuid) {
    const j = bundle?.relLookup?.jobsByUuid?.get(jobUuid) || confirmed.find((x) => x.id === jobUuid);
    if (j) return j;
  }
  if (retainerPeriodId && bundle?.retainerPeriodsByJobId) {
    for (const [jId, pList] of bundle.retainerPeriodsByJobId.entries()) {
      if ((pList || []).some((p) => p.id === retainerPeriodId)) {
        const j = bundle?.relLookup?.jobsByUuid?.get(jId) || confirmed.find((x) => x.id === jId);
        if (j) return j;
      }
    }
  }
  if (retainerSeriesId) {
    const j = confirmed.find((x) => x.retainer_series_id === retainerSeriesId);
    if (j) return j;
  }
  const pRow = parseValidRow_(parentRowNum);
  if (pRow) {
    const j = bundle?.relLookup?.jobsByTabAndRow?.get(`confirmed:${pRow}`) || confirmed.find((x) => Number(x.sheet_row_num) === pRow);
    if (j) return j;
  }
  const cLow = String(client || "").trim().toLowerCase();
  const jLow = String(jobName || "").trim().toLowerCase();
  if (jLow) {
    return (
      confirmed.find(
        (x) =>
          String(x.job_name || "").trim().toLowerCase() === jLow &&
          (!cLow || String(x.customer_name || "").trim().toLowerCase() === cLow)
      ) || null
    );
  }
  return null;
}

export function resolveTargetPeriod_({
  targetJob,
  bundle,
  retainerPeriodId = null,
  expectedByDate = "",
  possibleMatchSentDate = "",
  lastInvoiceDate = "",
  targetRowOffsetOverride = null,
  targetPeriodYmOverride = "",
}) {
  const varTag = isJobVariableRetainer_(targetJob);
  if (varTag) {
    const ym =
      String(targetPeriodYmOverride || targetJob.retainer_period_ym || "").trim() ||
      ymFromDate_(parseDateAny_(targetJob.start_date));
    return {
      isVariableRetainer: true,
      varTag,
      rowOffset: 0,
      periodIndex: 0,
      periodYm: ym,
      periodLabel: formatPeriodLabel_(ym) || targetJob.job_name || "This period",
      retainerPeriodId: null,
      expectedPeriodAmount: round2_(parseMoney(targetJob.revenue)),
      ongoingMonthlyRevenue: round2_(varTag.baseRev > 0 ? varTag.baseRev : parseMoney(targetJob.revenue)),
    };
  }

  const periods = [...(bundle?.retainerPeriodsByJobId?.get(targetJob.id) || [])].sort(
    (a, b) => (Number(a.period_index) || 0) - (Number(b.period_index) || 0)
  );
  const jobInvs = bundle?.invoicesByJobId?.get(targetJob.id) || [];
  const baseMonthlyRevenue = round2_(parseMoney(targetJob.revenue));
  const startDate = parseDateAny_(targetJob.start_date);
  const startYm = ymFromDate_(startDate);

  const periodHasRealInv = (p, off) =>
    jobInvs.some((inv) => {
      const samePeriod = (p?.id && inv.retainer_period_id === p.id) || Number(inv.row_offset) === off;
      return samePeriod && inv.invoice_ref && !isPlaceholderInvoice(inv.invoice_ref, inv.status);
    });

  let chosenPeriod = null;
  let chosenOff = null;

  if (Number.isInteger(targetRowOffsetOverride) && targetRowOffsetOverride >= 1) {
    chosenOff = targetRowOffsetOverride;
    chosenPeriod =
      periods.find((p) => Number(p?.metadata?.sourceRowOffset) === chosenOff) ||
      periods.find((p) => Number(p.period_index) === chosenOff - 1) ||
      null;
  }
  if (!chosenPeriod && retainerPeriodId) {
    const p = periods.find((x) => x.id === retainerPeriodId);
    if (p) {
      chosenPeriod = p;
      chosenOff = Number(p?.metadata?.sourceRowOffset) || Number(p.period_index) + 1;
    }
  }

  const matchSentYm = ymFromDate_(parseDateAny_(possibleMatchSentDate));
  const expectedYm = ymFromDate_(parseDateAny_(expectedByDate));
  const lastSentDate = parseDateAny_(lastInvoiceDate);

  if (!chosenPeriod && !chosenOff) {
    // 1. Prefer uninvoiced period matching expectedByDate or possibleMatchSentDate month
    for (const candidateYm of [matchSentYm, expectedYm].filter(Boolean)) {
      const p = periods.find((x) => {
        const off = Number(x?.metadata?.sourceRowOffset) || Number(x.period_index) + 1;
        return String(x.period_ym || "").trim() === candidateYm && !periodHasRealInv(x, off);
      });
      if (p) {
        chosenPeriod = p;
        chosenOff = Number(p?.metadata?.sourceRowOffset) || Number(p.period_index) + 1;
        break;
      }
    }
  }

  if (!chosenPeriod && !chosenOff) {
    // 2. Earliest uninvoiced child period after lastInvoiceDate (or earliest uninvoiced period)
    for (const p of periods) {
      const off = Number(p?.metadata?.sourceRowOffset) || Number(p.period_index) + 1;
      if (periodHasRealInv(p, off)) continue;
      const pSlot0 = jobInvs.find((i) => ((p?.id && i.retainer_period_id === p.id) || Number(i.row_offset) === off) && Number(i.slot_index) === 0);
      const pDate = parseDateAny_(pSlot0?.send_date || (p.period_ym ? `${p.period_ym}-15` : ""));
      if (!lastSentDate || !pDate || pDate.getTime() > lastSentDate.getTime()) {
        chosenPeriod = p;
        chosenOff = off;
        break;
      }
    }
  }

  if (!chosenOff) {
    const maxOff = Math.max(
      Number(targetJob.sheet_child_row_count) || 0,
      ...periods.map((p) => Number(p?.metadata?.sourceRowOffset) || Number(p.period_index) + 1),
      ...jobInvs.map((i) => Number(i.row_offset) || 0)
    );
    chosenOff = Math.max(1, maxOff + 1);
  }

  const periodIndex = chosenPeriod ? Number(chosenPeriod.period_index) : chosenOff - 1;
  const periodYm =
    String(targetPeriodYmOverride || chosenPeriod?.period_ym || "").trim() ||
    (startYm ? addMonthsToYm_(startYm, periodIndex) : "") ||
    matchSentYm ||
    expectedYm;
  const revTarget = resolveFixedRetainerPeriodTargetRevenue({
    baseMonthlyRevenue,
    rowInterval: 1,
    period: chosenPeriod,
    jobExtraFields: targetJob.extra_fields,
    periodIndex,
    rowOffset: chosenOff,
    periodYm,
  });

  return {
    isVariableRetainer: false,
    varTag: null,
    rowOffset: chosenOff,
    periodIndex,
    periodYm,
    periodLabel: formatPeriodLabel_(periodYm) || `Period ${chosenOff}`,
    retainerPeriodId: chosenPeriod?.id || null,
    expectedPeriodAmount: round2_(revTarget.targetRevenue),
    ongoingMonthlyRevenue: baseMonthlyRevenue,
  };
}

export async function lookupAccountingInvoice_(supabase, clientId, invoiceNo, accountingInvoiceId = null) {
  const selectCols =
    "id, external_id, invoice_number, contact_name, issue_date, due_date, fully_paid_date, status, invoice_type, sub_total, tax_total, total, amount_paid, amount_due, recharged_amount, line_items, record_kind, currency_code, currency_rate, raw_row, credit_note_meta";
  if (accountingInvoiceId && /^[0-9a-f-]{36}$/i.test(String(accountingInvoiceId).trim())) {
    const { data: byId } = await supabase
      .from("accounting_invoices")
      .select(selectCols)
      .eq("client_id", clientId)
      .eq("id", String(accountingInvoiceId).trim())
      .maybeSingle();
    if (byId?.id) return byId;
  }
  const cleanNo = stripSheetTextEscape(String(invoiceNo || "")).trim().replace(/^#/, "");
  if (!cleanNo) return null;
  const { data: exactRows } = await supabase
    .from("accounting_invoices")
    .select(selectCols)
    .eq("client_id", clientId)
    .eq("record_kind", "invoice")
    .eq("invoice_number", cleanNo)
    .order("id", { ascending: true })
    .limit(5);
  if (Array.isArray(exactRows) && exactRows.length > 0) return exactRows[0];
  const escapedPattern = cleanNo.replace(/[\\%_,"()]/g, "");
  if (!escapedPattern) return null;
  const { data: rows, error } = await supabase
    .from("accounting_invoices")
    .select(selectCols)
    .eq("client_id", clientId)
    .eq("record_kind", "invoice")
    .ilike("invoice_number", `%${escapedPattern}%`)
    .order("id", { ascending: true })
    .limit(50);
  if (error || !Array.isArray(rows) || rows.length === 0) return null;
  const normQ = normalizeRefKey_(cleanNo);
  const direct = rows.find((r) => normalizeRefKey_(r.invoice_number) === normQ);
  if (direct) return direct;
  const matched = resolveCanonicalInvoiceMatch(cleanNo, rows);
  return matched || null;
}

export function normalizeHomeInvoiceAmounts_(acctInv, tenantKeyInfo) {
  if (!acctInv) return null;
  const accountingTool = String(
    tenantKeyInfo?.accounting_tool || tenantKeyInfo?.key_info_extra?.accountingTool || ""
  ).trim();
  const baseCurrency = String(tenantKeyInfo?.primary_currency || "GBP").trim().toUpperCase() || "GBP";
  return normalizeAccountingInvoiceDbRow(acctInv, { accountingTool, baseCurrency });
}

async function loadTargetedJobsBundleForMove_(supabase, sbCtx, { jobUuid = null, sourceJobUuid = null, acctInvId = null, invoiceNo = "", sourceConfirmedRow = null } = {}) {
  if (!jobUuid || !/^[0-9a-f-]{36}$/i.test(String(jobUuid).trim())) return null;
  const targetId = String(jobUuid).trim();
  const jobIds = new Set([targetId]);
  if (sourceJobUuid && /^[0-9a-f-]{36}$/i.test(String(sourceJobUuid).trim())) {
    jobIds.add(String(sourceJobUuid).trim());
  }
  const cleanNo = stripSheetTextEscape(String(invoiceNo || "")).trim().replace(/^#/, "");
  const invMatchClauses = [];
  if (acctInvId && /^[0-9a-f-]{36}$/i.test(String(acctInvId).trim())) {
    invMatchClauses.push(`accounting_invoice_id.eq.${String(acctInvId).trim()}`);
  }
  if (cleanNo) {
    const escapedNo = cleanNo.replace(/[\\%_,"()]/g, "");
    if (escapedNo) invMatchClauses.push(`invoice_ref.eq.${escapedNo}`);
  }
  const extraLookupPromises = [];
  if (invMatchClauses.length > 0 && jobIds.size < 2) {
    extraLookupPromises.push(
      supabase
        .from("pulse_job_invoices")
        .select("job_id")
        .eq("client_id", sbCtx.clientId)
        .or(invMatchClauses.join(","))
        .limit(10)
    );
  }
  const parsedSrcRow = parseValidRow_(sourceConfirmedRow);
  if (parsedSrcRow && jobIds.size < 2) {
    extraLookupPromises.push(
      supabase
        .from("pulse_jobs")
        .select("id")
        .eq("client_id", sbCtx.clientId)
        .eq("tab_type", "confirmed")
        .eq("sheet_row_num", parsedSrcRow)
        .limit(2)
    );
  }
  if (extraLookupPromises.length > 0) {
    const extraRes = await Promise.all(extraLookupPromises);
    for (const r of extraRes) {
      for (const row of r?.data || []) {
        const jid = row?.job_id || row?.id;
        if (jid && /^[0-9a-f-]{36}$/i.test(String(jid))) jobIds.add(String(jid));
      }
    }
  }
  const idList = [...jobIds];
  const [{ data: jobs, error: jErr }, { data: invs }, { data: exps }, { data: periods }] = await Promise.all([
    supabase.from("pulse_jobs").select("*").eq("client_id", sbCtx.clientId).in("id", idList).limit(10),
    supabase.from("pulse_job_invoices").select("*").eq("client_id", sbCtx.clientId).in("job_id", idList).limit(500),
    supabase.from("pulse_job_expenses").select("*").eq("client_id", sbCtx.clientId).in("job_id", idList).limit(500),
    supabase.from("pulse_retainer_periods").select("*").eq("client_id", sbCtx.clientId).in("job_id", idList).limit(500),
  ]);
  if (jErr || !Array.isArray(jobs) || !jobs.some((j) => j.id === targetId)) return null;
  const jobsByUuid = new Map();
  const jobsByTabAndRow = new Map();
  const invoicesByJobId = new Map();
  const expensesByJobId = new Map();
  const retainerPeriodsByJobId = new Map();
  for (const j of jobs) {
    jobsByUuid.set(j.id, j);
    if (j.sheet_row_num) jobsByTabAndRow.set(`confirmed:${j.sheet_row_num}`, j);
  }
  for (const inv of invs || []) {
    if (!invoicesByJobId.has(inv.job_id)) invoicesByJobId.set(inv.job_id, []);
    invoicesByJobId.get(inv.job_id).push(inv);
  }
  for (const exp of exps || []) {
    if (!expensesByJobId.has(exp.job_id)) expensesByJobId.set(exp.job_id, []);
    expensesByJobId.get(exp.job_id).push(exp);
  }
  for (const p of periods || []) {
    if (!retainerPeriodsByJobId.has(p.job_id)) retainerPeriodsByJobId.set(p.job_id, []);
    retainerPeriodsByJobId.get(p.job_id).push(p);
  }
  return {
    jobsByTab: { Confirmed: jobs, Pipeline: [] },
    relLookup: { jobsByUuid, jobsByTabAndRow },
    invoicesByJobId,
    expensesByJobId,
    retainerPeriodsByJobId,
  };
}

export function findSourceJobAndInvoice_(bundle, targetJobId, { acctInvId = null, invoiceNo = "", possibleMatchConfirmedRow = null, sourceJobUuid = null, sourceInvoiceUuid = null } = {}) {
  const confirmed = bundle?.jobsByTab?.Confirmed || [];
  const normRef = normalizeRefKey_(invoiceNo);

  const inspectJob = (job) => {
    if (!job || job.id === targetJobId) return null;
    const invs = bundle?.invoicesByJobId?.get(job.id) || [];
    const matchedInv =
      (sourceInvoiceUuid ? invs.find((i) => i.id === sourceInvoiceUuid) : null) ||
      (acctInvId ? invs.find((i) => i.accounting_invoice_id === acctInvId) : null) ||
      (normRef ? invs.find((i) => !isPlaceholderInvoice(i.invoice_ref, i.status) && normalizeRefKey_(i.invoice_ref) === normRef) : null);
    if (!matchedInv) return null;
    const otherRealInvoicesCount = invs.filter(
      (i) => i.id !== matchedInv.id && i.invoice_ref && !isPlaceholderInvoice(i.invoice_ref, i.status)
    ).length;
    const exps = bundle?.expensesByJobId?.get(job.id) || [];
    const realExpensesCount = exps.filter(
      (e) => !e.is_placeholder && !isPlaceholderExpense(e.external_app_id, e.description, e.status)
    ).length;
    const sourceIsRetainer = isJobRetainer_(job);
    const willDeleteSourceJob = Boolean(!sourceIsRetainer && otherRealInvoicesCount === 0 && realExpensesCount === 0);
    return {
      sourceJob: job,
      sourceInv: matchedInv,
      otherRealInvoicesCount,
      realExpensesCount,
      sourceIsRetainer,
      willDeleteSourceJob,
    };
  };

  if (sourceJobUuid) {
    const sj = bundle?.relLookup?.jobsByUuid?.get(sourceJobUuid) || confirmed.find((j) => j.id === sourceJobUuid);
    const hit = inspectJob(sj);
    if (hit) return hit;
  }
  const parsedRow = parseValidRow_(possibleMatchConfirmedRow);
  if (parsedRow) {
    const sj = bundle?.relLookup?.jobsByTabAndRow?.get(`confirmed:${parsedRow}`) || confirmed.find((j) => Number(j.sheet_row_num) === parsedRow);
    const hit = inspectJob(sj);
    if (hit) return hit;
  }
  for (const job of confirmed) {
    const hit = inspectJob(job);
    if (hit) return hit;
  }
  return null;
}

export async function computeRetainerMoveInvoicePreviewDirect({
  clientId = "",
  clientSheetId = "",
  clientName = "",
  client = "",
  jobName = "",
  parentRowNum = null,
  jobUuid = null,
  retainerSeriesId = null,
  retainerPeriodId = null,
  expectedByDate = "",
  lastInvoiceDate = "",
  possibleMatchSentDate = "",
  possibleMatchAmount = 0,
  possibleMatchInvoiceNo = "",
  possibleMatchVatAmount = 0,
  possibleMatchStatus = "",
  possibleMatchConfirmedRow = null,
  possibleMatchJobUuid = null,
  sourceJobUuid = null,
} = {}) {
  const cleanSheetId = unwrapSheetId(clientSheetId) || "";
  const sbCtx = await resolveSupabaseSheetContext({
    clientId: clientId || undefined,
    spreadsheetId: cleanSheetId || undefined,
    clientName: clientName || undefined,
  });
  if (!sbCtx?.clientId) {
    return { handled: true, success: false, statusCode: 404, error: "Could not find client configuration in Pulse." };
  }

  const supabase = getSupabaseAdmin();
  const bundle = await preloadClientRelationalJobsBundle(sbCtx, { includeConfirmed: true, includePipeline: false });
  if (!bundle) {
    return { handled: true, success: false, statusCode: 500, error: "Could not load confirmed jobs." };
  }

  const targetJob = findTargetRetainerJob_(bundle, {
    jobUuid,
    retainerPeriodId,
    retainerSeriesId,
    parentRowNum,
    client,
    jobName,
  });
  if (!targetJob) {
    return { handled: true, success: false, statusCode: 404, error: "Could not find this retainer job." };
  }

  const tenantKeyInfo = sbCtx?.tenantKeyInfo || (await loadTenantKeyInfo(sbCtx.clientId).catch(() => ({})));
  const currencySymbol = getCurrencySymbol(tenantKeyInfo?.currency_symbol || "");
  const acctInv = await lookupAccountingInvoice_(supabase, sbCtx.clientId, possibleMatchInvoiceNo);
  const normAcct = normalizeHomeInvoiceAmounts_(acctInv, tenantKeyInfo);
  const canonicalRef = stripSheetTextEscape(String(acctInv?.invoice_number || possibleMatchInvoiceNo || "")).trim();
  const invoiceAmount = round2_(
    normAcct ? normAcct.subTotalGbp : parseMoney(possibleMatchAmount)
  );
  const lineItems = normAcct
    ? normAcct.lineItems
        .map((l) => ({ ...l, amount: l.amountGbp }))
        .filter((l) => Math.abs(l.amount) > 0.005)
    : [];
  const invTypeUpper = String(acctInv?.invoice_type || "").toUpperCase();
  const isCnAcct = Boolean(normAcct?.isCreditNote) || invTypeUpper === "ACCRECCREDIT" || invTypeUpper === "CREDITMEMO" || invoiceAmount < -0.004;
  const rechargedAmount = reconcileInvoiceRechargedFromLines(
    normAcct ? normAcct.rechargedAmountGbp : 0,
    lineItems,
    { isCreditNote: isCnAcct }
  );
  const invoiceNetFee = round2_(isCnAcct ? (invoiceAmount - rechargedAmount) : Math.max(0, invoiceAmount - rechargedAmount));
  const rawSentDate = acctInv?.issue_date || possibleMatchSentDate;
  const invoiceSentDate = fmtShortDate_(parseDateAny_(rawSentDate)) || String(possibleMatchSentDate || "");
  const invoiceStatus = canonicalizeInvoiceStatus(acctInv?.status || possibleMatchStatus || "Sent") || "Sent";

  const targetPeriod = resolveTargetPeriod_({
    targetJob,
    bundle,
    retainerPeriodId,
    expectedByDate,
    possibleMatchSentDate: invoiceSentDate,
    lastInvoiceDate,
  });

  const srcHit = findSourceJobAndInvoice_(bundle, targetJob.id, {
    acctInvId: acctInv?.id || null,
    invoiceNo: canonicalRef,
    possibleMatchConfirmedRow,
    sourceJobUuid: sourceJobUuid || possibleMatchJobUuid || null,
  });

  const difference = round2_(invoiceNetFee - targetPeriod.expectedPeriodAmount);
  const amountDiffers = Math.abs(difference) > 0.01;

  return {
    handled: true,
    success: true,
    targetJobUuid: targetJob.id,
    targetJobName: targetJob.job_name || jobName,
    targetRowOffset: targetPeriod.rowOffset,
    targetPeriodIndex: targetPeriod.periodIndex,
    targetPeriodYm: targetPeriod.periodYm,
    periodLabel: targetPeriod.periodLabel,
    retainerPeriodId: targetPeriod.retainerPeriodId,
    isVariableRetainer: targetPeriod.isVariableRetainer,
    expectedPeriodAmount: targetPeriod.expectedPeriodAmount,
    ongoingMonthlyRevenue: targetPeriod.ongoingMonthlyRevenue,
    invoiceNo: canonicalRef,
    accountingInvoiceId: acctInv?.id || null,
    invoiceAmount,
    rechargedAmount,
    invoiceNetFee,
    vatAmount: round2_(normAcct ? normAcct.taxTotalGbp : parseMoney(possibleMatchVatAmount)),
    currencySymbol,
    invoiceSentDate,
    invoiceStatus,
    lineItems,
    difference,
    amountDiffers,
    defaultOverridePeriodRevenue: amountDiffers,
    sourceJobInfo: srcHit
      ? {
          jobUuid: srcHit.sourceJob.id,
          invoiceUuid: srcHit.sourceInv.id,
          confirmedRow: parseValidRow_(srcHit.sourceJob.sheet_row_num) || parseValidRow_(possibleMatchConfirmedRow),
          slotNum: (Number(srcHit.sourceInv.slot_index) || 0) + 1,
          client: String(srcHit.sourceJob.customer_name || "").trim(),
          jobName: String(srcHit.sourceJob.job_name || "").trim(),
          otherRealInvoicesCount: srcHit.otherRealInvoicesCount,
          realExpensesCount: srcHit.realExpensesCount,
          sourceIsRetainer: srcHit.sourceIsRetainer,
          willDeleteSourceJob: srcHit.willDeleteSourceJob,
        }
      : null,
  };
}

export async function applyRetainerMoveInvoiceDirect({
  clientId = "",
  clientSheetId = "",
  masterSheetId = "",
  clientName = "",
  client = "",
  jobName = "",
  parentRowNum = null,
  jobUuid = null,
  retainerSeriesId = null,
  retainerPeriodId = null,
  targetRowOffset = null,
  targetPeriodIndex = null,
  targetPeriodYm = "",
  isVariableRetainer = false,
  invoiceNo = "",
  accountingInvoiceId = null,
  invoiceAmount = 0,
  invoiceSentDate = "",
  invoiceStatus = "Sent",
  overridePeriodRevenue = true,
  possibleMatchJobUuid = null,
  sourceJobUuid = null,
  sourceInvoiceUuid = null,
  sourceConfirmedRow = null,
  sourceSlotNum = null,
  isSysAdmin = false,
  sessionUser = null,
} = {}) {
  const cleanSheetId = unwrapSheetId(clientSheetId) || "";
  const sbCtx = await resolveSupabaseSheetContext({
    clientId: clientId || undefined,
    spreadsheetId: cleanSheetId || undefined,
    clientName: clientName || undefined,
  });
  if (!sbCtx?.clientId) {
    return { handled: true, success: false, statusCode: 404, error: "Could not find client configuration in Pulse." };
  }
  if (masterSheetId && !sbCtx.masterSheetId) sbCtx.masterSheetId = unwrapSheetId(masterSheetId) || masterSheetId;

  const supabase = getSupabaseAdmin();
  const tenantKeyInfo = sbCtx?.tenantKeyInfo || (await loadTenantKeyInfo(sbCtx.clientId).catch(() => ({})));
  const currencySymbol = getCurrencySymbol(tenantKeyInfo?.currency_symbol || "");
  const acctInv = await lookupAccountingInvoice_(supabase, sbCtx.clientId, invoiceNo, accountingInvoiceId);
  const normAcct = normalizeHomeInvoiceAmounts_(acctInv, tenantKeyInfo);
  const canonicalRef = stripSheetTextEscape(String(acctInv?.invoice_number || invoiceNo || "")).trim();
  if (!canonicalRef) {
    return { handled: true, success: false, statusCode: 400, error: "Missing invoice reference." };
  }

  const effSourceJobUuid = sourceJobUuid || possibleMatchJobUuid || null;
  const targetedBundle = await loadTargetedJobsBundleForMove_(supabase, sbCtx, {
    jobUuid,
    sourceJobUuid: effSourceJobUuid,
    acctInvId: acctInv?.id || null,
    invoiceNo: canonicalRef,
    sourceConfirmedRow,
  });
  const bundle =
    targetedBundle ||
    (await preloadClientRelationalJobsBundle(sbCtx, { includeConfirmed: true, includePipeline: false }));
  if (!bundle) {
    return { handled: true, success: false, statusCode: 500, error: "Could not load confirmed jobs." };
  }

  const targetJob = findTargetRetainerJob_(bundle, {
    jobUuid,
    retainerPeriodId,
    retainerSeriesId,
    parentRowNum,
    client,
    jobName,
  });
  if (!targetJob) {
    return { handled: true, success: false, statusCode: 404, error: "Could not find this retainer job." };
  }

  const effAmount = round2_(
    normAcct ? normAcct.subTotalGbp : parseMoney(invoiceAmount)
  );
  const rawEffLines = acctInv ? getNonZeroLineItems_(acctInv.line_items) : [];
  const normLinesHome = normAcct ? normAcct.lineItems.map((l) => ({ ...l, amount: l.amountGbp })) : [];
  const effNonZeroLines = normLinesHome.length > 0 ? normLinesHome.filter((l) => Math.abs(l.amount) > 0.005) : rawEffLines;
  const effTypeUpper = String(acctInv?.invoice_type || "").toUpperCase();
  const effIsCn = Boolean(normAcct?.isCreditNote) || effTypeUpper === "ACCRECCREDIT" || effTypeUpper === "CREDITMEMO" || effAmount < -0.004;
  const effRecharged = reconcileInvoiceRechargedFromLines(
    normAcct ? normAcct.rechargedAmountGbp : 0,
    effNonZeroLines,
    { isCreditNote: effIsCn }
  );
  const effNetFee = round2_(effIsCn ? (effAmount - effRecharged) : Math.max(0, effAmount - effRecharged));
  const effSentObj = parseDateAny_(acctInv?.issue_date || invoiceSentDate);
  const effSentStr = fmtShortDate_(effSentObj) || String(invoiceSentDate || "");
  const effStatus = canonicalizeInvoiceStatus(acctInv?.status || invoiceStatus || "Sent") || "Sent";
  const allLineIds = rawEffLines.map((l) => l.lineId).filter(Boolean);

  const parsedOffset = targetRowOffset !== null && targetRowOffset !== undefined && targetRowOffset !== "" ? parseInt(String(targetRowOffset), 10) : null;
  const targetPeriod = resolveTargetPeriod_({
    targetJob,
    bundle,
    retainerPeriodId,
    possibleMatchSentDate: effSentStr,
    targetRowOffsetOverride: Number.isInteger(parsedOffset) ? parsedOffset : null,
    targetPeriodYmOverride: targetPeriodYm,
  });
  const effIsVar = Boolean(isVariableRetainer || targetPeriod.isVariableRetainer);
  const effRowOffset = effIsVar ? 0 : Math.max(1, targetPeriod.rowOffset);
  const effPeriodIndex = effIsVar ? 0 : targetPeriod.periodIndex;
  const effPeriodYm = targetPeriod.periodYm;

  const srcHit = findSourceJobAndInvoice_(bundle, targetJob.id, {
    acctInvId: acctInv?.id || null,
    invoiceNo: canonicalRef,
    possibleMatchConfirmedRow: sourceConfirmedRow,
    sourceJobUuid: effSourceJobUuid,
    sourceInvoiceUuid,
  });

  const tolerances = await getToleranceValues(null, sbCtx.masterSheetId || sbCtx.clientSheetId || "", {
    clientName: sbCtx.clientName,
    clientId: sbCtx.clientId,
  }).catch(() => null);
  const defaultDaysToPay = Number.isFinite(parseInt(String(tolerances?.defaultDaysToPay ?? ""), 10))
    ? Math.max(0, parseInt(String(tolerances.defaultDaysToPay), 10))
    : 30;
  const customerStats = await loadClientCustomerPaymentStats(supabase, { clientId: sbCtx.clientId }).catch(() => null);
  const nowDate = new Date();
  const todayYmd = `${nowDate.getFullYear()}-${String(nowDate.getMonth() + 1).padStart(2, "0")}-${String(nowDate.getDate()).padStart(2, "0")}`;
  const timing = resolveInvoicePaymentDates({
    status: effStatus,
    isCreditNote: effIsCn,
    sendDateYmd: normalizePaymentDateYmd(effSentObj || acctInv?.issue_date),
    acctDueDateYmd: acctInv?.due_date || "",
    acctPaidDateYmd: acctInv?.fully_paid_date || "",
    defaultDaysToPay,
    expectedPaymentDateMode: resolveExpectedPaymentDateMode(tenantKeyInfo || {}),
    customerStat: customerStats ? lookupCustomerPaymentStat(customerStats, targetJob.customer_name || "") : null,
    todayYmd,
    rollPastDueToFuture: true,
    existingDaysToPay: srcHit?.sourceInv?.days_to_pay ?? defaultDaysToPay,
  });
  const effDaysToPay = Number.isFinite(timing.effectiveDaysToPay) ? timing.effectiveDaysToPay : defaultDaysToPay;

  const amountDiffers = Math.abs(effNetFee - targetPeriod.expectedPeriodAmount) > 0.01;
  let deletedSourceJob = false;
  let periodRevenueUpdated = false;
  let effectiveDestJobId = targetJob.id;

  const applyPeriodRevenueOverrideIfNeeded_ = async () => {
    if (!Boolean(overridePeriodRevenue) || !amountDiffers) return;
    if (effIsVar) {
      const varTag = isJobVariableRetainer_(targetJob);
      const nextTag = formatVariableRetainerTag({
        ...(varTag || {}),
        seriesName: varTag?.seriesName || targetJob.job_name || "",
        baseRev: varTag?.baseRev > 0 ? varTag.baseRev : targetPeriod.ongoingMonthlyRevenue,
        baseDC: varTag?.baseDC ?? parseMoney(targetJob.direct_costs),
        overrideRev: true,
      });
      const nextRawScalars = targetJob.raw_scalars && typeof targetJob.raw_scalars === "object" ? { ...targetJob.raw_scalars } : {};
      nextRawScalars["30"] = nextTag;
      nextRawScalars["32"] = effNetFee;
      const nextCustomFormulas = targetJob.custom_formulas && typeof targetJob.custom_formulas === "object" ? { ...targetJob.custom_formulas } : {};
      if (!/^=/.test(String(effNetFee))) delete nextCustomFormulas["32"];
      const { error: varJobUpdErr } = await supabase
        .from("pulse_jobs")
        .update({
          revenue: effNetFee,
          uneven_split: nextTag,
          raw_scalars: nextRawScalars,
          custom_formulas: nextCustomFormulas,
        })
        .eq("id", targetJob.id)
        .eq("client_id", sbCtx.clientId);
      if (varJobUpdErr) {
        throw new Error(`Failed updating variable retainer month revenue: ${varJobUpdErr.message}`);
      }
      periodRevenueUpdated = true;
    } else {
      const ovRes = await updateFixedRetainerPeriodRevenueDirect({
        clientId: sbCtx.clientId,
        clientSheetId: sbCtx.clientSheetId || cleanSheetId,
        masterSheetId: sbCtx.masterSheetId || "",
        clientName: sbCtx.clientName,
        tabName: "Confirmed",
        jobUuid: targetJob.id,
        retainerPeriodId: targetPeriod.retainerPeriodId,
        periodIndex: effPeriodIndex,
        rowOffset: effRowOffset,
        periodYm: effPeriodYm,
        newPeriodRevenue: effNetFee,
        resetToBase: false,
        allowPlacedPeriod: true,
        isSysAdmin,
        userEmail: sessionUser?.email || "",
      });
      if (ovRes?.newJobUuid) effectiveDestJobId = ovRes.newJobUuid;
      periodRevenueUpdated = Boolean(ovRes?.success);
    }
  };

  const commitOutcome = await withDeferredClientCommit(sbCtx, async () => {
    const beforeTargetBook = await captureConfirmedJobBookingsBeforeSafe({
      supabase,
      clientId: sbCtx.clientId,
      job: targetJob,
      tabName: "Confirmed",
    });

    if (srcHit && !srcHit.willDeleteSourceJob) {
      // Keep source job intact; relocate only this invoice via moveInvoiceToJobDirect (UUID + rowOffset safe for overflow retainers)
      const targetBaseRow = parseValidRow_(targetJob.sheet_row_num);
      const moveRes = await moveInvoiceToJobDirect({
        clientSheetId: sbCtx.clientSheetId || cleanSheetId,
        clientName: sbCtx.clientName,
        masterSheetId: sbCtx.masterSheetId || "",
        tabName: "Confirmed",
        sourceRowNum: parseValidRow_(srcHit.sourceJob.sheet_row_num) || parseValidRow_(sourceConfirmedRow),
        sourceSlotNum: (Number(srcHit.sourceInv.slot_index) || 0) + 1 || (parseInt(String(sourceSlotNum || 1), 10) || 1),
        sourceJobClient: srcHit.sourceJob.customer_name || "",
        sourceJobName: srcHit.sourceJob.job_name || "",
        targetJobClient: targetJob.customer_name || "",
        targetJobName: targetJob.job_name || "",
        targetRowNum: targetBaseRow !== null ? targetBaseRow + effRowOffset : null,
        targetRowOffset: effRowOffset,
        targetSlotNum: 1,
        createNewRow: false,
        invoice: {
          amount: effAmount,
          invoiceNo: canonicalRef,
          ref: canonicalRef,
          sentDate: effSentStr,
          daysToPay: effDaysToPay,
          status: effStatus,
          ofWhichRechgd: effRecharged,
          accountingInvoiceId: acctInv?.id || srcHit.sourceInv.accounting_invoice_id || null,
        },
        sourceJobUuid: srcHit.sourceJob.id,
        sourceInvoiceUuid: srcHit.sourceInv.id,
        targetJobUuid: targetJob.id,
      });
      if (!moveRes?.handled || moveRes.success === false) {
        return {
          handled: true,
          success: false,
          statusCode: moveRes?.statusCode || 400,
          error: moveRes?.error || "Failed moving invoice onto retainer.",
        };
      }
      // Clear original_send_date on relocated invoice slot
      const { data: tgtInvsAfter } = await supabase
        .from("pulse_job_invoices")
        .select("*")
        .eq("client_id", sbCtx.clientId)
        .eq("job_id", targetJob.id);
      const relocatedInv = (tgtInvsAfter || []).find(
        (i) =>
          (srcHit.sourceInv?.id && i.id === srcHit.sourceInv.id) ||
          (acctInv?.id && i.accounting_invoice_id === acctInv.id) ||
          normalizeRefKey_(i.invoice_ref) === normalizeRefKey_(canonicalRef)
      );
      if (relocatedInv?.id) {
        const nextRelocFn = relocatedInv.field_notes && typeof relocatedInv.field_notes === "object"
          ? { ...relocatedInv.field_notes }
          : {};
        clearOriginalSendDateOnSlot({ field_notes: nextRelocFn });
        const { error: relocUpdErr } = await supabase
          .from("pulse_job_invoices")
          .update({ original_send_date: "", field_notes: nextRelocFn })
          .eq("client_id", sbCtx.clientId)
          .eq("id", relocatedInv.id);
        if (relocUpdErr) {
          console.warn("[retainerMoveInvoiceService] Failed clearing original_send_date on relocated slot:", relocUpdErr.message);
        }
      }
      if (!effIsVar) {
        const [{ data: freshTgtJob }, { data: freshTgtExps }] = await Promise.all([
          supabase.from("pulse_jobs").select("*").eq("client_id", sbCtx.clientId).eq("id", targetJob.id).maybeSingle(),
          supabase.from("pulse_job_expenses").select("*").eq("client_id", sbCtx.clientId).eq("job_id", targetJob.id),
        ]);
        await syncFixedRetainerPeriodsAndSeriesDirect_(supabase, sbCtx, {
          tabName: "Confirmed",
          job: freshTgtJob || targetJob,
          invoices: tgtInvsAfter || [],
          expenses: freshTgtExps || [],
        });
      }
      await applyPeriodRevenueOverrideIfNeeded_();
      await syncJobBridgeLayoutAfterDirectWrite(supabase, sbCtx, {
        tabName: "Confirmed",
        jobId: targetJob.id,
        repackSlots: false,
      });
      await reconcileConfirmedJobBookingsAfterSafe({
        supabase,
        sbCtx,
        jobId: targetJob.id,
        captured: beforeTargetBook,
        sessionUser,
        sourceOrigin: "pma",
        skipCacheAndDirty: true,
      });
    } else {
      // Unattached OR single-invoice standalone source job that will be removed cleanly
      const extraChildRows = effIsVar
        ? 0
        : Math.max(0, effRowOffset - Math.max(0, Number(targetJob.sheet_child_row_count) || 0));
      let targetSlotIdx = 0;
      const reconcRes = await reconcileAndPersistJobSlotsDirect_({
        sbCtx,
        supabase,
        tabName: "Confirmed",
        job: targetJob,
        normalizeKind: null,
        extraChildRows,
        repackSlots: false,
        skipBridgeSync: true,
        skipCommit: true,
        mutateProjectedGridFn: async ({ writeCell, existingInvs }) => {
          const vRowIdx0 = 1 + effRowOffset;
          const invSlotBases = [41, 48, 55];
          for (let s = 0; s < invSlotBases.length; s++) {
            const occ = (existingInvs || []).find(
              (i) => Number(i.row_offset) === effRowOffset && Number(i.slot_index) === s
            );
            if (
              !occ ||
              occ.is_placeholder ||
              isPlaceholderInvoice(occ.invoice_ref, occ.status) ||
              !String(occ.invoice_ref || "").trim()
            ) {
              targetSlotIdx = s;
              break;
            }
          }
          const baseCol = invSlotBases[targetSlotIdx];
          writeCell(vRowIdx0, baseCol, effAmount);
          writeCell(vRowIdx0, baseCol + 1, canonicalRef);
          if (effSentStr) writeCell(vRowIdx0, baseCol + 2, effSentStr);
          writeCell(vRowIdx0, baseCol + 3, effDaysToPay);
          writeCell(vRowIdx0, baseCol + 4, effStatus);
          if (Math.abs(effRecharged) > 0.005) {
            writeCell(vRowIdx0, baseCol + 5, effRecharged);
          } else {
            writeCell(vRowIdx0, baseCol + 5, "");
            writeCell(vRowIdx0, baseCol + 6, "");
          }
          return {};
        },
      });
      if (!reconcRes?.handled) {
        return { handled: true, success: false, statusCode: 500, error: "Could not update retainer billing slot." };
      }

      const placedInv = (reconcRes.persistedInvs || []).find(
        (i) => Number(i.row_offset) === effRowOffset && Number(i.slot_index) === targetSlotIdx
      );
      if (placedInv?.id) {
        const srcInv = srcHit?.sourceInv || null;
        const mergedCellNotes = {
          ...(srcInv?.cell_notes && typeof srcInv.cell_notes === "object" ? srcInv.cell_notes : {}),
          ...(placedInv.cell_notes && typeof placedInv.cell_notes === "object" ? placedInv.cell_notes : {}),
        };
        const nextFn = placedInv.field_notes && typeof placedInv.field_notes === "object" ? { ...placedInv.field_notes } : {};
        clearOriginalSendDateOnSlot({ field_notes: nextFn });
        const lineAllocStatus = await checkInvoiceLineAllocationsSchemaStatus({ supabase }).catch(() => ({
          lineAllocationsReady: false,
        }));
        const linePatch =
          allLineIds.length > 0
            ? buildJobInvoiceLineIdsDbPatch(
                { accounting_line_ids: allLineIds, field_notes: nextFn },
                { typedReady: Boolean(lineAllocStatus?.lineAllocationsReady), existingFieldNotes: nextFn }
              )
            : {};
        const invUpdate = {
          is_placeholder: false,
          original_send_date: "",
          ...(acctInv?.id ? { accounting_invoice_id: acctInv.id } : {}),
          ...(srcInv?.cost_month ? { cost_month: srcInv.cost_month } : {}),
          ...(Object.keys(mergedCellNotes).length > 0 ? { cell_notes: mergedCellNotes } : {}),
          ...(srcInv?.override_payment_date !== undefined ? { override_payment_date: srcInv.override_payment_date } : {}),
          ...(srcInv?.override_note !== undefined ? { override_note: srcInv.override_note } : {}),
          ...(srcInv?.override_status !== undefined ? { override_status: srcInv.override_status } : {}),
          ...(srcInv?.override_set_by !== undefined ? { override_set_by: srcInv.override_set_by } : {}),
          ...(srcInv?.override_set_at !== undefined ? { override_set_at: srcInv.override_set_at } : {}),
          field_notes: linePatch.field_notes || nextFn,
          ...(linePatch.accounting_line_ids ? { accounting_line_ids: linePatch.accounting_line_ids } : {}),
        };
        const { error: invUpdErr } = await supabase
          .from("pulse_job_invoices")
          .update(invUpdate)
          .eq("id", placedInv.id)
          .eq("client_id", sbCtx.clientId);
        if (invUpdErr) {
          throw new Error(`Failed updating moved retainer invoice metadata: ${invUpdErr.message}`);
        }
        if (allLineIds.length > 0) {
          await applyMovedInvoiceSlotMetadataDirect(supabase, sbCtx.clientId, targetJob.id, [
            { rowOffset: effRowOffset, slotIndex: targetSlotIdx, invoiceRef: canonicalRef, accountingLineIds: allLineIds },
          ]).catch(() => {});
        }
        // Repoint child invoice FKs (0074 payment tranches & 0050 commission instalments) before source deletion
        if (srcInv?.id && srcInv.id !== placedInv.id) {
          for (const fkTable of ["pulse_payment_tranches", "pulse_job_commission_instalments"]) {
            const { error: fkErr } = await supabase
              .from(fkTable)
              .update({ job_invoice_id: placedInv.id })
              .eq("client_id", sbCtx.clientId)
              .eq("job_invoice_id", srcInv.id);
            if (fkErr && fkErr.code !== "42P01" && fkErr.code !== "PGRST205") {
              console.warn(`[retainerMoveInvoiceService] ${fkTable}.job_invoice_id repoint warning:`, fkErr.message);
            }
          }
        }
      }

      if (!effIsVar) {
        await syncFixedRetainerPeriodsAndSeriesDirect_(supabase, sbCtx, {
          tabName: "Confirmed",
          job: reconcRes.job,
          invoices: reconcRes.persistedInvs,
          expenses: reconcRes.persistedExps,
        });
      }
      await applyPeriodRevenueOverrideIfNeeded_();
      await syncJobBridgeLayoutAfterDirectWrite(supabase, sbCtx, {
        tabName: "Confirmed",
        jobId: targetJob.id,
        repackSlots: false,
      });
      await reconcileConfirmedJobBookingsAfterSafe({
        supabase,
        sbCtx,
        jobId: targetJob.id,
        captured: beforeTargetBook,
        sessionUser,
        sourceOrigin: "pma",
        skipCacheAndDirty: true,
      });

      if (srcHit && srcHit.willDeleteSourceJob) {
        for (const [tbl, col] of [
          ["crm_deals_raw", "matched_job_id"],
          ["pulse_crm_overrides", "job_id"],
          ["pulse_notes", "job_id"],
          ["pulse_alerts", "job_id"],
          ["pulse_alerts", "secondary_job_id"],
        ]) {
          const { error: rpErr } = await supabase
            .from(tbl)
            .update({ [col]: effectiveDestJobId })
            .eq("client_id", sbCtx.clientId)
            .eq(col, srcHit.sourceJob.id);
          if (rpErr && !["42P01", "42703", "PGRST205", "PGRST204"].includes(String(rpErr.code || ""))) {
            console.warn(`[retainerMoveInvoiceService] ${tbl}.${col} repoint warning:`, rpErr.message);
          }
        }
        await relinkCommissionsForJobTransition({
          supabase,
          clientId: sbCtx.clientId,
          fromJobId: srcHit.sourceJob.id,
          fromRetainerSeriesId: srcHit.sourceJob.retainer_series_id || null,
          toJobId: effectiveDestJobId,
          toRetainerSeriesId: targetJob.retainer_series_id || null,
          toTabType: "confirmed",
          clearRetainerSeriesIfAbsent: true,
        }).catch(() => {});
        const delRes = await deleteJobDirect({
          clientSheetId: sbCtx.clientSheetId || cleanSheetId,
          clientName: sbCtx.clientName,
          targetTab: "Confirmed",
          jobUuid: srcHit.sourceJob.id,
          rowNum: parseValidRow_(srcHit.sourceJob.sheet_row_num),
          sessionUser,
          sourceOrigin: "pma",
        });
        deletedSourceJob = Boolean(delRes?.success);
      }
    }

    await commitDirectRelationalProjectionToEngine_(sbCtx, ["Confirmed"], {
      deferComparisonRecompute: true,
      onlyCrossJobFormulas: true,
      editedJobId: targetJob.id,
    });
    return { handled: true, success: true };
  });

  if (commitOutcome && commitOutcome.success === false) {
    return commitOutcome;
  }

  await invalidatePmaClientCache(sbCtx.clientSheetId || sbCtx.clientId, sbCtx.masterSheetId, [
    "retainers",
    "jobs",
    "invoices",
    "outgoings",
    "cash",
    "views",
    "dashboard",
  ]).catch(() => {});

  return {
    handled: true,
    success: true,
    clientName: sbCtx.clientName,
    targetJobUuid: targetJob.id,
    periodLabel: targetPeriod.periodLabel,
    periodYm: effPeriodYm,
    invoiceNo: canonicalRef,
    invoiceAmount: effAmount,
    currencySymbol,
    deletedSourceJob,
    periodRevenueUpdated,
  };
}

export async function handleComputeRetainerMoveInvoicePreview(req, res) {
  const sessionUser = req._liveSessionUser || req.sessionUser || null;
  const isAdminUser = Boolean(!sessionUser?.isReadOnly && (sessionUser?.isAdmin || sessionUser?.role === "Admin"));
  try {
    const body = req.body || {};
    const auth = await resolveAuthorizedApiTenant(sessionUser, {
      clientId: body.clientId,
      clientName: body.clientName,
      clientSheetId: body.clientSheetId,
      masterSheetId: body.masterSheetId,
      sheets: req._sheets || null,
    });
    if (!auth?.authorized) {
      return res.status(auth?.status || 403).json({
        success: false,
        error: isAdminUser ? (auth?.error || "Forbidden") : sanitizeSpreadsheetTerms(auth?.error || "Forbidden"),
      });
    }
    const result = await computeRetainerMoveInvoicePreviewDirect({
      ...body,
      clientId: auth.clientId || body.clientId,
      clientName: auth.clientName || body.clientName,
      clientSheetId: auth.clientSheetId || body.clientSheetId,
    });
    if (!result?.success) {
      const errMsg = result?.error || "Could not compute move preview.";
      return res.status(result?.statusCode || 400).json({
        success: false,
        error: isAdminUser ? errMsg : sanitizeSpreadsheetTerms(errMsg),
      });
    }
    const { handled: _h, statusCode: _s, ...payload } = result;
    return res.status(200).json(payload);
  } catch (err) {
    const raw = err?.message || "Failed computing move preview.";
    return res.status(500).json({
      success: false,
      error: isAdminUser ? raw : sanitizeSpreadsheetTerms(raw),
    });
  }
}

export async function handleApplyRetainerMoveInvoice(req, res, sheets, sessionUser) {
  if (!sessionUser || isReadOnlySession(sessionUser)) {
    return res.status(403).json({ success: false, error: "Read-only session." });
  }
  const isAdminUser = Boolean(!sessionUser?.isReadOnly && (sessionUser?.isAdmin || sessionUser?.role === "Admin"));
  try {
    const body = req.body || {};
    const auth = await resolveAuthorizedApiTenant(sessionUser, {
      clientId: body.clientId,
      clientName: body.clientName,
      clientSheetId: body.clientSheetId,
      masterSheetId: body.masterSheetId,
      sheets,
    });
    if (!auth?.authorized) {
      return res.status(auth?.status || 403).json({
        success: false,
        error: isAdminUser ? (auth?.error || "Forbidden") : sanitizeSpreadsheetTerms(auth?.error || "Forbidden"),
      });
    }
    const result = await applyRetainerMoveInvoiceDirect({
      ...body,
      clientId: auth.clientId || body.clientId,
      clientName: auth.clientName || body.clientName,
      clientSheetId: auth.clientSheetId || body.clientSheetId,
      masterSheetId: auth.masterSheetId || body.masterSheetId,
      isSysAdmin: isAdminUser,
      sessionUser,
    });
    if (!result?.success) {
      const errMsg = result?.error || "Failed moving invoice to retainer.";
      return res.status(result?.statusCode || 400).json({
        success: false,
        error: isAdminUser ? errMsg : sanitizeSpreadsheetTerms(errMsg),
      });
    }
    const sym = result.currencySymbol || "£";
    await logPmaActivity(sheets, {
      automationCommanderSheetId: body?.automationCommanderSheetId,
      clientName: result.clientName || body?.clientName || "",
      category: "RETAINERS",
      action: result.deletedSourceJob ? "Invoice moved to retainer" : "Invoice attached to retainer",
      summary: `${result.deletedSourceJob ? "Moved" : "Attached"} #${result.invoiceNo} (${sym}${Number(result.invoiceAmount || 0).toFixed(2)}) onto ${body?.jobName || "retainer"} (${result.periodLabel || result.periodYm || ""})`,
      details: {
        invoiceNo: result.invoiceNo,
        deletedSourceJob: result.deletedSourceJob,
        periodRevenueUpdated: result.periodRevenueUpdated,
        periodYm: result.periodYm,
      },
      user: sessionUser?.email || "",
    }).catch(() => {});
    const { handled: _h, statusCode: _s, ...payload } = result;
    return res.status(200).json(payload);
  } catch (err) {
    const raw = err?.message || "Failed moving invoice to retainer.";
    return res.status(500).json({
      success: false,
      error: isAdminUser ? raw : sanitizeSpreadsheetTerms(raw),
    });
  }
}
