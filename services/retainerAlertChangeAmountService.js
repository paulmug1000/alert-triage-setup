// @ts-check
/**
 * ============================================================================
 * RETAINER ALERT — UNIFIED "CHANGE RETAINER AMOUNT" SERVICE (Option A)
 * ============================================================================
 * Handles preview & apply for the `retainer_invoice` alert card's
 * "Change retainer amount" workflow using unified retainers (no job splits):
 *   - First month (`whole_retainer`): updates job, series, baseline rate tier,
 *     periods, and future auto `PLACE-INV` placeholders in place (never splits).
 *   - Month 2+ (`rate_tier`): adds/updates an effective-dated rate tier via
 *     `saveRetainerRateTier` so the retainer stays one continuous job.
 *   - Legacy unconsolidated `[VarRetainer]` (`variable_series`): moves/attaches
 *     the invoice onto the month row and updates `baseRevenue` forward.
 *   - Safe invoice relocation via `applyRetainerMoveInvoiceDirect`: only deletes
 *     a source job when it is a standalone single-invoice non-retainer with no
 *     other invoices or expenses.
 *
 * Strictly server-only (`AGENTS.md` Rules 11, 13, 15, 17).
 * Zero `sheetsClient` / `googleapis` imports.
 * ============================================================================
 */

import {
  isPlaceholderExpense,
  isPlaceholderInvoice,
  parseVariableRetainerTag,
  sanitizeSpreadsheetTerms,
  stripSheetTextEscape,
} from "../utils/helpers.js";
import { getCurrencySymbol, parseMoney } from "../utils/formatMoney.js";
import { parseJobDateToYmdParts } from "../utils/jobRecognitionScheduleEngine.js";
import {
  formatYmShortLabel,
  normalizeRateTiers,
  resolveEffectiveTierForYm,
  VALID_BILLING_INTERVALS,
  ymCompare,
} from "../utils/retainerLifecycleEngine.js";
import { parseInvoiceDateToYmd } from "../utils/portalInvoicesHelpers.js";
import { getSupabaseAdmin } from "./supabaseClient.js";
import { resolveSupabaseSheetContext } from "./masterEngineService.js";
import { isReadOnlySession, resolveAuthorizedApiTenant } from "./userPermissions.js";
import { loadTenantKeyInfo } from "./tenantKeyInfoService.js";
import { unwrapSheetId } from "./sheetTokenService.js";
import { preloadClientRelationalJobsBundle } from "./relationalJobsService.js";
import { invalidatePmaClientCache } from "./cacheService.js";
import { commitDirectRelationalProjectionToEngine_ } from "./masterEngineRecomputeService.js";
import { syncJobBridgeLayoutAfterDirectWrite } from "./phase8BridgeRepackAndCutoverService.js";
import { resolveClientReconciledThroughYm } from "./jobRecognitionScheduleService.js";
import {
  checkRetainerLifecycleSchemaStatus,
  extractFallbackSeriesRateTiers,
} from "./retainerLifecycleSchemaStatus.js";
import { reconcileInvoiceRechargedFromLines } from "./sharedHelpers.js";
import { saveRetainerRateTier } from "./unifiedRetainerService.js";
import { updateVariableRetainerBaseDirect } from "./relationalVariableRetainersService.js";
import { retDetectIntervalMonths, retDetectInvoiceTimingOffset_, retParseSheetDate } from "./retainersCore.js";
import {
  applyRetainerMoveInvoiceDirect,
  findSourceJobAndInvoice_,
  findTargetRetainerJob_,
  lookupAccountingInvoice_,
  normalizeHomeInvoiceAmounts_,
  resolveTargetPeriod_,
} from "./retainerMoveInvoiceService.js";
import { formatGasDate } from "./utils/sheetValueUtils.js";
import { logPmaActivity } from "./pmaLogger.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/retainerAlertChangeAmountService.js must never run in browser code."
  );
}

const YM_RE = /^\d{4}-\d{2}$/;
const MONTHS_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const EPOCH_1899_MS = new Date(1899, 11, 30).getTime();

function round2_(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function canUnlockClosedMonths_(sessionUser) {
  return Boolean(
    sessionUser &&
      !sessionUser.isReadOnly &&
      (sessionUser.isAdmin || sessionUser.role === "Admin" || sessionUser.role === "ClientManager")
  );
}

function parseDateAny_(raw) {
  if (!raw && raw !== 0) return null;
  if (raw instanceof Date) return Number.isNaN(raw.getTime()) ? null : raw;
  if (typeof raw === "number" && raw > 20000 && raw < 100000) {
    return new Date(EPOCH_1899_MS + Math.round(raw * 86400000));
  }
  const ymd = parseInvoiceDateToYmd(raw);
  if (ymd) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
    if (m) return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  }
  const fallback = retParseSheetDate(raw);
  return fallback && !Number.isNaN(fallback.getTime()) ? fallback : null;
}

function fmtShortDate_(d) {
  if (!(d instanceof Date) || Number.isNaN(d.getTime())) return "";
  return formatGasDate(d);
}

function formatFullMonthYear_(ym) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(ym || "").trim());
  if (!m) return "";
  const idx = Number(m[2]) - 1;
  return `${MONTHS_SHORT[idx] || ""} ${m[1]}`.trim();
}

function isRealInvoiceRow_(inv) {
  if (!inv) return false;
  const ref = String(inv.invoice_ref || "").trim();
  const st = String(inv.status || "").trim();
  return Boolean(!inv.is_placeholder && ref && !isPlaceholderInvoice(ref, st));
}

function isAutoPlaceInv_(inv) {
  if (!inv) return false;
  const ref = String(inv.invoice_ref || "").trim();
  return /^PLACE-INV/i.test(ref);
}

function parseYmParts_(ym) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(ym || "").trim());
  if (!m) return null;
  return { year: Number(m[1]), month0: Number(m[2]) - 1 };
}

async function loadRawSeriesAndTiers_(supabase, clientId, targetJob, bundle = null) {
  const seriesId = targetJob?.retainer_series_id || null;
  let seriesRow = (seriesId && bundle?.relLookup?.seriesById?.get(seriesId)) || null;
  const status = await checkRetainerLifecycleSchemaStatus({ supabase }).catch(() => ({
    schemaReady: false,
    rateTiersTableReady: false,
    periodColsReady: false,
  }));

  if (!seriesRow && seriesId) {
    const { data } = await supabase
      .from("pulse_retainer_series")
      .select("*")
      .eq("client_id", clientId)
      .eq("id", seriesId)
      .maybeSingle();
    seriesRow = data || null;
  }

  let rawTiers = [];
  if (seriesId && status.rateTiersTableReady) {
    const { data, error } = await supabase
      .from("pulse_retainer_rate_tiers")
      .select("*")
      .eq("client_id", clientId)
      .eq("retainer_series_id", seriesId)
      .order("effective_from_ym", { ascending: true });
    if (!error && Array.isArray(data)) rawTiers = data;
  } else if (seriesRow) {
    rawTiers = extractFallbackSeriesRateTiers(seriesRow);
  }
  return { status, seriesRow, rawTiers };
}

function detectLegacyVariableRetainer_(targetJob, seriesRow, periods, bundle) {
  const hasTag = Boolean(parseVariableRetainerTag(targetJob?.uneven_split));
  const seriesIsVar = String(seriesRow?.series_type || "").toLowerCase() === "variable";
  if (!hasTag && !seriesIsVar) return false;
  const confirmed = bundle?.jobsByTab?.Confirmed || [];
  const sibCount = targetJob?.retainer_series_id
    ? confirmed.filter((j) => j.retainer_series_id === targetJob.retainer_series_id).length
    : 1;
  return Boolean(sibCount > 1 || (Array.isArray(periods) ? periods.length === 0 : true));
}

function inferInvoiceSendDay_(effectiveTier, rawTiers, jobInvs, seriesRow) {
  if (rawTiers.length > 0 && effectiveTier?.invoiceSendDay >= 1 && effectiveTier.invoiceSendDay <= 31) {
    return effectiveTier.invoiceSendDay;
  }
  const dayCounts = new Map();
  for (const inv of jobInvs || []) {
    if (Number(inv?.row_offset) < 1 && !isAutoPlaceInv_(inv)) continue;
    const d = parseDateAny_(inv?.send_date);
    if (!d) continue;
    const day = d.getDate();
    dayCounts.set(day, (dayCounts.get(day) || 0) + 1);
  }
  let bestDay = 0;
  let bestCount = 0;
  for (const [day, count] of dayCounts.entries()) {
    if (count > bestCount) {
      bestDay = day;
      bestCount = count;
    }
  }
  if (bestDay >= 1 && bestDay <= 31) return bestDay;
  const serDay = Math.trunc(Number(seriesRow?.invoice_send_day) || 28);
  return Math.max(1, Math.min(31, serDay));
}

function snapshotPlaceholderSendDates_(jobInvs, periods) {
  const byPeriodYm = new Map();
  const byRowOffset = new Map();
  const ymByPeriodId = new Map();
  for (const p of periods || []) {
    if (p?.id && p?.period_ym) ymByPeriodId.set(p.id, String(p.period_ym).trim());
  }
  for (const inv of jobInvs || []) {
    if (!isAutoPlaceInv_(inv)) continue;
    const sendDate = String(inv?.send_date || "").trim();
    if (!sendDate) continue;
    const ym = (inv.retainer_period_id && ymByPeriodId.get(inv.retainer_period_id)) || "";
    if (ym && !byPeriodYm.has(ym)) byPeriodYm.set(ym, sendDate);
    const off = Number(inv.row_offset);
    if (Number.isInteger(off) && off >= 0 && !byRowOffset.has(off)) byRowOffset.set(off, sendDate);
  }
  return { byPeriodYm, byRowOffset };
}

async function restoreShiftedPlaceholderSendDates_(
  supabase,
  clientId,
  jobId,
  snapshot,
  { minYm = "" } = {}
) {
  if (!snapshot || (snapshot.byPeriodYm.size === 0 && snapshot.byRowOffset.size === 0)) return;
  const [{ data: freshPeriods }, { data: freshInvs }] = await Promise.all([
    supabase
      .from("pulse_retainer_periods")
      .select("id, period_ym")
      .eq("client_id", clientId)
      .eq("job_id", jobId),
    supabase
      .from("pulse_job_invoices")
      .select("id, retainer_period_id, row_offset, invoice_ref, send_date, raw_cells")
      .eq("client_id", clientId)
      .eq("job_id", jobId)
      .eq("is_placeholder", true),
  ]);
  const ymByPid = new Map((freshPeriods || []).map((p) => [p.id, String(p.period_ym || "").trim()]));
  const updates = [];
  for (const inv of freshInvs || []) {
    if (!isAutoPlaceInv_(inv)) continue;
    const ym = (inv.retainer_period_id && ymByPid.get(inv.retainer_period_id)) || "";
    if (minYm && ym && ymCompare(ym, minYm) < 0) continue;
    const prevSend =
      (ym && snapshot.byPeriodYm.get(ym)) ||
      snapshot.byRowOffset.get(Number(inv.row_offset)) ||
      "";
    if (!prevSend || prevSend === String(inv.send_date || "").trim()) continue;
    const nextRaw = Array.isArray(inv.raw_cells) ? [...inv.raw_cells] : [];
    if (nextRaw.length > 2) nextRaw[2] = prevSend;
    updates.push(
      supabase
        .from("pulse_job_invoices")
        .update({
          send_date: prevSend,
          ...(nextRaw.length > 2 ? { raw_cells: nextRaw } : {}),
        })
        .eq("client_id", clientId)
        .eq("id", inv.id)
        .then(({ error }) => {
          if (error) console.warn(`[retainerAlertChangeAmount] Failed restoring placeholder send_date (${inv.id}):`, error.message);
        })
    );
  }
  if (updates.length > 0) await Promise.all(updates);
}

/**
 * Computes an accurate preview for Option A unified "Change retainer amount".
 */
export async function computeRetainerAlertChangeAmountPreviewDirect({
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
  possibleMatchParentRow = null,
  possibleMatchJobUuid = null,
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

  const supabase = getSupabaseAdmin();
  const [bundle, tenantKeyInfo, reconciledThroughYm] = await Promise.all([
    preloadClientRelationalJobsBundle(sbCtx, { includeConfirmed: true, includePipeline: false }),
    sbCtx?.tenantKeyInfo ? Promise.resolve(sbCtx.tenantKeyInfo) : loadTenantKeyInfo(sbCtx.clientId).catch(() => ({})),
    resolveClientReconciledThroughYm(supabase, sbCtx.clientId).catch(() => ""),
  ]);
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

  const currencySymbol = getCurrencySymbol(tenantKeyInfo?.currency_symbol || "");
  const acctInv = await lookupAccountingInvoice_(supabase, sbCtx.clientId, possibleMatchInvoiceNo);
  const normAcct = normalizeHomeInvoiceAmounts_(acctInv, tenantKeyInfo);
  const canonicalRef = stripSheetTextEscape(String(acctInv?.invoice_number || possibleMatchInvoiceNo || "")).trim();
  const invoiceAmount = round2_(normAcct ? normAcct.subTotalGbp : parseMoney(possibleMatchAmount));
  const lineItems = normAcct
    ? normAcct.lineItems.map((l) => ({ ...l, amount: l.amountGbp })).filter((l) => Math.abs(l.amount) > 0.005)
    : [];
  const invTypeUpper = String(acctInv?.invoice_type || "").toUpperCase();
  const isCnAcct =
    Boolean(normAcct?.isCreditNote) || invTypeUpper === "ACCRECCREDIT" || invTypeUpper === "CREDITMEMO" || invoiceAmount < -0.004;
  const rechargedAmount = reconcileInvoiceRechargedFromLines(
    normAcct ? normAcct.rechargedAmountGbp : 0,
    lineItems,
    { isCreditNote: isCnAcct }
  );
  const invoiceNetFee = round2_(isCnAcct ? invoiceAmount - rechargedAmount : Math.max(0, invoiceAmount - rechargedAmount));
  if (!Number.isFinite(invoiceNetFee) || invoiceNetFee <= 0) {
    return { handled: true, success: false, statusCode: 400, error: "Matched invoice fee amount must be greater than zero." };
  }

  const rawSentDate = acctInv?.issue_date || possibleMatchSentDate;
  const sentDateObj = parseDateAny_(rawSentDate);
  const invoiceSentDate = fmtShortDate_(sentDateObj) || String(possibleMatchSentDate || "");
  const invoiceStatus = String(acctInv?.status || possibleMatchStatus || "Sent").trim() || "Sent";

  const targetPeriod = resolveTargetPeriod_({
    targetJob,
    bundle,
    retainerPeriodId,
    expectedByDate,
    possibleMatchSentDate: invoiceSentDate,
    lastInvoiceDate,
  });

  const periods = [...(bundle.retainerPeriodsByJobId?.get(targetJob.id) || [])].sort(
    (a, b) => (Number(a.period_index) || 0) - (Number(b.period_index) || 0)
  );
  const jobInvs = bundle.invoicesByJobId?.get(targetJob.id) || [];
  const jobExps = bundle.expensesByJobId?.get(targetJob.id) || [];
  const { seriesRow, rawTiers } = await loadRawSeriesAndTiers_(supabase, sbCtx.clientId, targetJob, bundle);
  const isLegacyVar = detectLegacyVariableRetainer_(targetJob, seriesRow, periods, bundle);

  const startDateObj = parseDateAny_(targetJob.start_date);
  const startYm = parseJobDateToYmdParts(targetJob.start_date)?.ym || "";
  const childDates = jobInvs
    .filter((i) => Number(i.row_offset) >= 1)
    .map((i) => parseDateAny_(i.send_date))
    .filter(Boolean);
  const parentInvDate = parseDateAny_(jobInvs.find((i) => Number(i.row_offset) === 0)?.send_date);
  const allInvDates = (parentInvDate ? [parentInvDate] : []).concat(childDates);
  const currentMonthlyRev = round2_(parseMoney(targetJob.revenue));
  const childAmounts = jobInvs
    .filter((i) => Number(i.row_offset) >= 1)
    .map((i) => Math.max(0, parseMoney(i.amount) - parseMoney(i.of_which_recharged)))
    .filter((a) => a > 0);
  const normalizedTiers = normalizeRateTiers(rawTiers, seriesRow, targetJob);

  let changeYm = YM_RE.test(String(targetPeriod.periodYm || "").trim()) ? String(targetPeriod.periodYm).trim() : "";
  if (!changeYm && sentDateObj) {
    const detInt = retDetectIntervalMonths(allInvDates, targetJob.job_type, { monthlyFee: currentMonthlyRev, childAmounts }) || 1;
    const timing = retDetectInvoiceTimingOffset_(allInvDates, startDateObj, detInt);
    const adj = timing === "before" ? 1 : timing === "after" ? -1 : 0;
    const total = sentDateObj.getFullYear() * 12 + sentDateObj.getMonth() + adj;
    changeYm = `${Math.floor(total / 12)}-${String(((total % 12) + 12) % 12 + 1).padStart(2, "0")}`;
  }
  if (startYm && changeYm && ymCompare(changeYm, startYm) < 0) {
    changeYm = startYm;
  }
  const ymParts = parseYmParts_(changeYm);
  if (!ymParts) {
    return { handled: true, success: false, statusCode: 400, error: "Could not determine the effective month for this change." };
  }

  const effectiveTier = resolveEffectiveTierForYm(normalizedTiers, changeYm) || normalizedTiers[0] || null;
  const detectedInt =
    rawTiers.length > 0 && effectiveTier?.billingIntervalMonths
      ? effectiveTier.billingIntervalMonths
      : retDetectIntervalMonths(allInvDates, targetJob.job_type, { monthlyFee: currentMonthlyRev, childAmounts }) ||
        Number(seriesRow?.billing_interval_months) ||
        1;
  const intervalMonths = VALID_BILLING_INTERVALS.has(Number(detectedInt)) ? Number(detectedInt) : 1;

  const previousMonthlyAmount = round2_(
    rawTiers.length > 0 && effectiveTier ? effectiveTier.monthlyRevenue : currentMonthlyRev
  );
  const newMonthlyAmount = round2_(invoiceNetFee / intervalMonths);
  if (!Number.isFinite(newMonthlyAmount) || newMonthlyAmount <= 0) {
    return { handled: true, success: false, statusCode: 400, error: "Calculated monthly amount must be greater than zero." };
  }

  const isAtStart = (!startYm || ymCompare(changeYm, startYm) <= 0) && Number(targetPeriod.periodIndex || 0) === 0;
  const hasOtherRealInv = jobInvs.some((inv) => {
    const sameTarget =
      (targetPeriod.retainerPeriodId && inv.retainer_period_id === targetPeriod.retainerPeriodId) ||
      Number(inv.row_offset) === Number(targetPeriod.rowOffset);
    if (sameTarget) return false;
    return isRealInvoiceRow_(inv);
  });
  const hasAnyRealExp = jobExps.some(
    (exp) => !exp.is_placeholder && !isPlaceholderExpense(exp.external_app_id, exp.description, exp.status)
  );
  const hasMultipleTiers = rawTiers.length > 1;

  const updateMode = isLegacyVar
    ? "variable_series"
    : isAtStart && !hasOtherRealInv && !hasAnyRealExp && !hasMultipleTiers
      ? "whole_retainer"
      : "rate_tier";

  const srcHit = findSourceJobAndInvoice_(bundle, targetJob.id, {
    acctInvId: acctInv?.id || null,
    invoiceNo: canonicalRef,
    possibleMatchConfirmedRow: possibleMatchParentRow || possibleMatchConfirmedRow,
    sourceJobUuid: possibleMatchJobUuid || null,
  });

  const isClosedMonth = Boolean(reconciledThroughYm && ymCompare(changeYm, reconciledThroughYm) <= 0);
  const allowUnlock = canUnlockClosedMonths_(sessionUser);
  const srcRowRaw = Number(srcHit?.sourceJob?.sheet_row_num);
  const fallbackRowRaw = Number(possibleMatchParentRow || possibleMatchConfirmedRow);
  const sourceRowNum =
    Number.isInteger(srcRowRaw) && srcRowRaw >= 2
      ? srcRowRaw
      : Number.isInteger(fallbackRowRaw) && fallbackRowRaw >= 2
        ? fallbackRowRaw
        : null;

  return {
    handled: true,
    success: true,
    resolutionType: "changeAmount",
    updateMode,
    targetJobUuid: targetJob.id,
    targetJobName: targetJob.job_name || jobName,
    retainerSeriesId: targetJob.retainer_series_id || null,
    retainerPeriodId: targetPeriod.retainerPeriodId,
    targetRowOffset: targetPeriod.rowOffset,
    targetPeriodIndex: targetPeriod.periodIndex,
    targetPeriodYm: targetPeriod.periodYm || changeYm,
    periodLabel: targetPeriod.periodLabel || formatFullMonthYear_(changeYm),
    isVariableRetainer: isLegacyVar,
    changeYm,
    changeMonth: ymParts.month0,
    changeYear: ymParts.year,
    changeMonthLabel: formatFullMonthYear_(changeYm),
    previousMonthlyAmount,
    newMonthlyAmount,
    newPerInvoiceAmount: invoiceNetFee,
    invoiceAmount,
    rechargedAmount,
    intervalMonths,
    currencySymbol,
    sourceInvoiceRef: canonicalRef,
    accountingInvoiceId: acctInv?.id || null,
    sourceInvoiceSentDate: invoiceSentDate,
    sourceInvoiceStatus: invoiceStatus,
    isClosedMonth,
    reconciledThroughYm: reconciledThroughYm || "",
    reconciledThroughLabel: reconciledThroughYm ? formatYmShortLabel(reconciledThroughYm) : "",
    canUnlockClosedMonths: allowUnlock,
    sourceJobInfo: srcHit
      ? {
          jobUuid: srcHit.sourceJob.id,
          invoiceUuid: srcHit.sourceInv.id,
          confirmedRow: sourceRowNum,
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

/**
 * Applies Option A unified "Change retainer amount":
 * moves/attaches the matched invoice safely, then updates the retainer's rate
 * in place (`whole_retainer`), adds/updates an effective-dated tier (`rate_tier`),
 * or updates a legacy `[VarRetainer]` base (`variable_series`).
 */
export async function applyRetainerAlertChangeAmountDirect({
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
  updateMode = "rate_tier",
  changeYm = "",
  changeMonth = null,
  changeYear = null,
  newMonthlyAmount = 0,
  intervalMonths = 1,
  targetRowOffset = null,
  targetPeriodIndex = null,
  targetPeriodYm = "",
  isVariableRetainer = false,
  sourceInvoiceRef = "",
  accountingInvoiceId = null,
  sourceInvoiceAmount = 0,
  sourceInvoiceSentDate = "",
  sourceInvoiceStatus = "Sent",
  sourceJobUuid = null,
  sourceInvoiceUuid = null,
  sourceConfirmedRow = null,
  sourceSlotNum = null,
  unlockClosedMonths = false,
  isSysAdmin = false,
  sessionUser = null,
} = {}) {
  const parsedMonthly = round2_(parseMoney(newMonthlyAmount));
  if (!Number.isFinite(parsedMonthly) || parsedMonthly <= 0) {
    return { handled: true, success: false, statusCode: 400, error: "New monthly amount must be greater than zero." };
  }
  const cleanYm = YM_RE.test(String(changeYm || "").trim())
    ? String(changeYm).trim()
    : changeYear !== null && changeMonth !== null
      ? `${Number(changeYear)}-${String(Number(changeMonth) + 1).padStart(2, "0")}`
      : "";
  const ymParts = parseYmParts_(cleanYm);
  if (!ymParts) {
    return { handled: true, success: false, statusCode: 400, error: "Invalid effective month for retainer rate change." };
  }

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
  const [bundle, tenantKeyInfo, reconciledThroughYm] = await Promise.all([
    preloadClientRelationalJobsBundle(sbCtx, { includeConfirmed: true, includePipeline: false }),
    sbCtx?.tenantKeyInfo ? Promise.resolve(sbCtx.tenantKeyInfo) : loadTenantKeyInfo(sbCtx.clientId).catch(() => ({})),
    resolveClientReconciledThroughYm(supabase, sbCtx.clientId).catch(() => ""),
  ]);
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

  const isClosedMonth = Boolean(reconciledThroughYm && ymCompare(cleanYm, reconciledThroughYm) <= 0);
  const allowUnlock = canUnlockClosedMonths_(sessionUser);
  if (isClosedMonth && !allowUnlock) {
    return {
      handled: true,
      success: false,
      statusCode: 403,
      error: `Month ${formatYmShortLabel(cleanYm)} is closed (reconciled through ${formatYmShortLabel(reconciledThroughYm)}). A client manager or administrator is required to update this rate.`,
    };
  }
  if (isClosedMonth && !unlockClosedMonths) {
    return {
      handled: true,
      success: false,
      statusCode: 400,
      error: `Month ${formatYmShortLabel(cleanYm)} is closed (reconciled through ${formatYmShortLabel(reconciledThroughYm)}). Please confirm unlocking closed months to apply this change.`,
    };
  }

  const currencySymbol = getCurrencySymbol(tenantKeyInfo?.currency_symbol || "");
  const periods = [...(bundle.retainerPeriodsByJobId?.get(targetJob.id) || [])].sort(
    (a, b) => (Number(a.period_index) || 0) - (Number(b.period_index) || 0)
  );
  const jobInvs = bundle.invoicesByJobId?.get(targetJob.id) || [];
  const { seriesRow, rawTiers } = await loadRawSeriesAndTiers_(supabase, sbCtx.clientId, targetJob, bundle);
  const isLegacyVar =
    updateMode === "variable_series" || Boolean(isVariableRetainer) || detectLegacyVariableRetainer_(targetJob, seriesRow, periods, bundle);
  const effMode = isLegacyVar ? "variable_series" : updateMode === "whole_retainer" ? "whole_retainer" : "rate_tier";

  const normalizedTiers = normalizeRateTiers(rawTiers, seriesRow, targetJob);
  const effectiveTier = resolveEffectiveTierForYm(normalizedTiers, cleanYm) || normalizedTiers[0] || null;
  const effInterval = VALID_BILLING_INTERVALS.has(Number(intervalMonths))
    ? Number(intervalMonths)
    : effectiveTier?.billingIntervalMonths || 1;
  const existingSendDay = inferInvoiceSendDay_(effectiveTier, rawTiers, jobInvs, seriesRow);
  const existingBillingTiming = effectiveTier?.billingTiming || "upfront";
  const existingDirectCosts = round2_(
    rawTiers.length > 0 && effectiveTier ? effectiveTier.monthlyDirectCosts : parseMoney(targetJob.direct_costs)
  );
  const existingProductLine = String(effectiveTier?.productLine || seriesRow?.product_line || targetJob.product_line || "").trim();
  const placeholderSnapshot = snapshotPlaceholderSendDates_(jobInvs, periods);
  const startYm = parseJobDateToYmdParts(targetJob.start_date)?.ym || cleanYm;
  const cleanInvRef = stripSheetTextEscape(String(sourceInvoiceRef || "")).trim();

  // Step A: Move/attach matched invoice safely (source job is deleted ONLY if standalone non-retainer)
  let moveRes = null;
  if (cleanInvRef) {
    moveRes = await applyRetainerMoveInvoiceDirect({
      clientId: sbCtx.clientId,
      clientSheetId: sbCtx.clientSheetId || cleanSheetId,
      masterSheetId: sbCtx.masterSheetId || "",
      clientName: sbCtx.clientName,
      client: targetJob.customer_name || client,
      jobName: targetJob.job_name || jobName,
      parentRowNum,
      jobUuid: targetJob.id,
      retainerSeriesId: targetJob.retainer_series_id || null,
      retainerPeriodId: retainerPeriodId || null,
      targetRowOffset,
      targetPeriodIndex,
      targetPeriodYm: targetPeriodYm || cleanYm,
      isVariableRetainer: isLegacyVar,
      invoiceNo: cleanInvRef,
      accountingInvoiceId: accountingInvoiceId || null,
      invoiceAmount: sourceInvoiceAmount,
      invoiceSentDate: sourceInvoiceSentDate,
      invoiceStatus: sourceInvoiceStatus,
      overridePeriodRevenue: isLegacyVar,
      sourceJobUuid,
      sourceInvoiceUuid,
      sourceConfirmedRow,
      sourceSlotNum,
      isSysAdmin,
      sessionUser,
    });
    if (!moveRes?.success) {
      return {
        handled: true,
        success: false,
        statusCode: moveRes?.statusCode || 400,
        error: moveRes?.error || "Failed moving invoice onto retainer.",
      };
    }
  }

  // Step B: Apply retainer rate change without splitting
  if (effMode === "variable_series") {
    const varRes = await updateVariableRetainerBaseDirect({
      clientSheetId: sbCtx.clientSheetId || cleanSheetId,
      masterSheetId: sbCtx.masterSheetId || "",
      client: targetJob.customer_name || client,
      clientName: sbCtx.clientName,
      seriesName: parseVariableRetainerTag(targetJob.uneven_split)?.seriesName || targetJob.job_name || jobName,
      effectiveMonth: ymParts.month0,
      effectiveYear: ymParts.year,
      baseRevenue: parsedMonthly,
      baseDirectCosts: existingDirectCosts,
      sendDay: existingSendDay,
      endDate: targetJob.end_date || "",
      noEndDate: Boolean(targetJob.no_end_date),
      jobUuid: targetJob.id,
      retainerSeriesId: targetJob.retainer_series_id || null,
      isAdmin: isSysAdmin,
      sessionUser,
    });
    if (!varRes?.handled || varRes.success === false) {
      return {
        handled: true,
        success: false,
        statusCode: varRes?.statusCode || 400,
        error: varRes?.error || "Failed updating variable retainer ongoing rate.",
      };
    }
  } else {
    const effFromYm =
      effMode === "whole_retainer"
        ? (rawTiers.length === 1 && rawTiers[0]?.effective_from_ym ? String(rawTiers[0].effective_from_ym).trim() : startYm)
        : cleanYm;
    const matchedTierId =
      effMode === "whole_retainer"
        ? (rawTiers.length === 1 ? rawTiers[0]?.id || null : null)
        : (rawTiers.find((t) => String(t?.effective_from_ym || "").trim() === cleanYm)?.id || null);

    // Clear stale revenueOverridden flags on affected unbilled periods (never touch external sheet links)
    if (effMode === "whole_retainer") {
      const targetPeriodsToReset = periods.filter(
        (p) => p?.id && !p?.metadata?._externalLinks?.revenue?.spreadsheetId && p?.metadata?.revenueOverridden
      );
      if (targetPeriodsToReset.length > 0) {
        await Promise.all(
          targetPeriodsToReset.map(async (p) => {
            const nextMeta = { ...(p.metadata || {}) };
            delete nextMeta.revenueOverridden;
            const { error: resetErr } = await supabase
              .from("pulse_retainer_periods")
              .update({ metadata: nextMeta })
              .eq("client_id", sbCtx.clientId)
              .eq("id", p.id);
            if (resetErr) {
              throw new Error(`Failed clearing stale retainer period override (${p.id}): ${resetErr.message}`);
            }
          })
        );
      }
    }

    await saveRetainerRateTier({
      sessionUser: sessionUser || { email: "system", role: "Admin", isAdmin: true },
      clientId: sbCtx.clientId,
      clientSheetId: sbCtx.clientSheetId || cleanSheetId,
      clientName: sbCtx.clientName,
      jobId: targetJob.id,
      retainerSeriesId: targetJob.retainer_series_id || "",
      tierId: matchedTierId,
      effectiveFromYm: effFromYm,
      monthlyRevenue: parsedMonthly,
      monthlyDirectCosts: existingDirectCosts,
      billingIntervalMonths: effInterval,
      billingTiming: existingBillingTiming,
      invoiceSendDay: existingSendDay,
      tierStatus: "active",
      productLine: existingProductLine,
      changeReason:
        effMode === "whole_retainer"
          ? (cleanInvRef ? `Initial rate updated from invoice #${cleanInvRef}` : "Initial retainer rate updated")
          : (cleanInvRef ? `Rate updated from invoice #${cleanInvRef}` : "Rate updated from retainer alert"),
      unlockClosedMonths: Boolean(isClosedMonth && allowUnlock),
    });

    await restoreShiftedPlaceholderSendDates_(
      supabase,
      sbCtx.clientId,
      targetJob.id,
      placeholderSnapshot,
      { minYm: effMode === "whole_retainer" ? "" : cleanYm }
    );

    if (effMode === "whole_retainer") {
      const { data: freshJob } = await supabase
        .from("pulse_jobs")
        .select("id, retainer_series_id, raw_scalars, custom_formulas, field_formulas, extra_fields, jc_job_revenue")
        .eq("client_id", sbCtx.clientId)
        .eq("id", targetJob.id)
        .maybeSingle();
      if (freshJob?.id) {
        const nextScalars = freshJob.raw_scalars && typeof freshJob.raw_scalars === "object" ? { ...freshJob.raw_scalars } : {};
        nextScalars["32"] = parsedMonthly;
        const nextFormulas = freshJob.custom_formulas && typeof freshJob.custom_formulas === "object" ? { ...freshJob.custom_formulas } : {};
        delete nextFormulas["0:32"];
        delete nextFormulas["fg:0:32"];
        delete nextFormulas["32"];
        const nextFieldFormulas = freshJob.field_formulas && typeof freshJob.field_formulas === "object" ? { ...freshJob.field_formulas } : {};
        delete nextFieldFormulas.revenue;
        const nextExtra = freshJob.extra_fields && typeof freshJob.extra_fields === "object" ? { ...freshJob.extra_fields } : {};
        delete nextExtra._periodRevenueOverrides;
        const hasJcRev = freshJob.jc_job_revenue !== null && freshJob.jc_job_revenue !== undefined;
        const { error: updJobErr } = await supabase
          .from("pulse_jobs")
          .update({
            revenue: parsedMonthly,
            ...(hasJcRev ? { jc_job_revenue: parsedMonthly } : {}),
            raw_scalars: nextScalars,
            custom_formulas: nextFormulas,
            field_formulas: nextFieldFormulas,
            extra_fields: nextExtra,
          })
          .eq("client_id", sbCtx.clientId)
          .eq("id", freshJob.id);
        if (updJobErr) throw new Error(`Failed updating retainer monthly revenue: ${updJobErr.message}`);

        if (freshJob.retainer_series_id) {
          const { error: updSerErr } = await supabase
            .from("pulse_retainer_series")
            .update({ base_revenue: parsedMonthly })
            .eq("client_id", sbCtx.clientId)
            .eq("id", freshJob.retainer_series_id);
          if (updSerErr) throw new Error(`Failed updating retainer series base revenue: ${updSerErr.message}`);
        }
      }
    }

    await syncJobBridgeLayoutAfterDirectWrite(supabase, sbCtx, {
      tabName: "Confirmed",
      jobId: targetJob.id,
      repackSlots: false,
    });
    await commitDirectRelationalProjectionToEngine_(sbCtx, ["Confirmed"], {
      deferComparisonRecompute: true,
      onlyCrossJobFormulas: true,
      editedJobId: targetJob.id,
    });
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
    updateMode: effMode,
    updatedInPlace: true,
    targetJobUuid: targetJob.id,
    changeYm: cleanYm,
    changeMonthLabel: formatFullMonthYear_(cleanYm),
    newMonthlyAmount: parsedMonthly,
    movedInvoiceNo: moveRes?.invoiceNo || "",
    deletedSourceJob: Boolean(moveRes?.deletedSourceJob),
    currencySymbol,
  };
}

export async function handleComputeRetainerAlertChangeAmountPreview(req, res) {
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
        error: isAdminUser ? auth?.error || "Forbidden" : sanitizeSpreadsheetTerms(auth?.error || "Forbidden"),
      });
    }
    const result = await computeRetainerAlertChangeAmountPreviewDirect({
      ...body,
      clientId: auth.clientId || body.clientId,
      clientName: auth.clientName || body.clientName,
      clientSheetId: auth.clientSheetId || body.clientSheetId,
      sessionUser,
    });
    if (!result?.success) {
      const errMsg = result?.error || "Could not compute retainer amount change preview.";
      return res.status(result?.statusCode || 400).json({
        success: false,
        error: isAdminUser ? errMsg : sanitizeSpreadsheetTerms(errMsg),
      });
    }
    const { handled: _h, statusCode: _s, ...payload } = result;
    return res.status(200).json(payload);
  } catch (err) {
    const raw = err?.message || "Failed computing retainer amount change preview.";
    return res.status(500).json({
      success: false,
      error: isAdminUser ? raw : sanitizeSpreadsheetTerms(raw),
    });
  }
}

export async function handleApplyRetainerAlertChangeAmount(req, res, sheets, sessionUser) {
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
        error: isAdminUser ? auth?.error || "Forbidden" : sanitizeSpreadsheetTerms(auth?.error || "Forbidden"),
      });
    }
    const result = await applyRetainerAlertChangeAmountDirect({
      ...body,
      clientId: auth.clientId || body.clientId,
      clientName: auth.clientName || body.clientName,
      clientSheetId: auth.clientSheetId || body.clientSheetId,
      masterSheetId: auth.masterSheetId || body.masterSheetId,
      isSysAdmin: isAdminUser,
      sessionUser,
    });
    if (!result?.success) {
      const errMsg = result?.error || "Failed updating retainer amount.";
      return res.status(result?.statusCode || 400).json({
        success: false,
        error: isAdminUser ? errMsg : sanitizeSpreadsheetTerms(errMsg),
      });
    }
    const sym = result.currencySymbol || "£";
    await logPmaActivity(sheets, {
      automationCommanderSheetId: body?.automationCommanderSheetId,
      clientName: result.clientName || body?.clientName || "",
      category: "RETAINER",
      action:
        result.updateMode === "whole_retainer"
          ? "Retainer amount updated in place"
          : "Retainer rate tier updated",
      summary: `Updated ${body?.jobName || "retainer"} to ${sym}${Number(result.newMonthlyAmount || 0).toFixed(2)}/month from ${result.changeMonthLabel || result.changeYm}${result.movedInvoiceNo ? ` (moved #${result.movedInvoiceNo})` : ""}`,
      details: {
        updateMode: result.updateMode,
        changeYm: result.changeYm,
        newMonthlyAmount: result.newMonthlyAmount,
        movedInvoiceNo: result.movedInvoiceNo,
        deletedSourceJob: result.deletedSourceJob,
      },
      user: sessionUser?.email || "",
    }).catch(() => {});
    const { handled: _h, statusCode: _s, ...payload } = result;
    return res.status(200).json(payload);
  } catch (err) {
    const raw = err?.message || "Failed updating retainer amount.";
    return res.status(500).json({
      success: false,
      error: isAdminUser ? raw : sanitizeSpreadsheetTerms(raw),
    });
  }
}
