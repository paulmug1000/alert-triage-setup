import { createHash } from "crypto";
import { isPlaceholderInvoice, isDraftInvoice, classifyRevenueMismatchInvoiceSlot, isPlaceholderExpense, isDraftExpense, toSheetDateFormat, toInputDateFormat, isVariableRetainerRow, isFixedScheduleRetainer, parseVariableRetainerTag, computeInclusiveRetainerMonths, sanitizeSpreadsheetTerms, isNoEndDateSentinel, resolveFixedRetainerPeriodTargetDirectCosts, resolveFixedRetainerPeriodTargetRevenue, DEFAULT_POST_MONTH_END_ALERT_DAYS, parsePostMonthEndAlertDays } from "../utils/helpers.js";
import { serialToDate, formatCellForDisplay } from "./utils/sheetValueUtils.js";
import { withRetry, colIndexToLetter, applySheetFontFormat, getSheetGid, sanitizeFormulaInput } from "./sheetsClient.js";
import { formatTextForSheetUserEntered } from "../utils/helpers.js";
import { getAllClients } from "./workspaces.js";
import { redisClient, scanRedisKeys } from "./redisClient.js";
import { ensureAlertMemoryTab, queryAlertMemoryTargeted, updateAlertMemoryRowsBatch, appendAlertMemoryRow, updateHandledAlertHashesBatch, invalidateAlertMemoryCache } from "./alertMemory.js";
import { applyAlertRemovalToTriageData, PRECOMPUTED_KEY, scheduleWaitUntil_, writePrecomputedCache, TRIAGE_SESSION_TTL_SECONDS, writeTriageSessionWithCappedTtl_, resolveSingleProactiveAlertInMemoryAndCache } from "./alertState.js";
import { invalidatePrecomputedMemoryCache } from "./triageEngine.js";
import { invalidatePmaClientCache } from "./cacheService.js";
import { logPmaActivity } from "./pmaLogger.js";
import { getSupabaseAdmin, fetchAllPagedRows, isSupabaseConfigured, isSupabaseControlPlaneActive } from "./supabaseClient.js";
import { loadTenantConnectorConfig } from "./stage6SchemaStatus.js";
import { checkPhase12Stage2SchemaStatus, extractCreditNoteMetaFromInvoiceRow } from "./phase12SchemaStatus.js";
import { checkCommissionsSchemaStatus } from "./commissionsSchemaStatus.js";
import { checkCashAdjustmentsSchemaStatus } from "./cashAdjustmentsSchemaStatus.js";
import { resolveComposableCategoryMeta, SENSITIVE_TARGET_ROW_KEYS } from "./cashAdjustmentsCompiler.js";
import { buildClientWeeklyCashflow } from "./weeklyCashflowEngine.js";
import { formatPulseDateDmy, formatPulseMonthYm, resolveOperatingCashAccounts } from "../utils/cashflowHorizonAndBasisHelper.js";
import {
  detectConsistentActualDepreciationUnderFixedMode,
  normalizeDepreciationTreatmentConfig,
  formatYmShortLabel,
  parseFyStartYm,
} from "../utils/depreciationTreatmentHelpers.js";
import { classifyRetroactiveOutgoingsYeJournalLink } from "../utils/yeJournalHelpers.js";
import { computeFixedRetainerPeriodRecognitionSnapshot_ } from "../utils/proactiveFinancialImpact.js";
import {
  extractDirectCostSupplierPayees,
  normalizeClientCommissionsConfig,
  normalizePayeeAliasKey,
  round2,
  toNum,
} from "./commissionsScheduleEngine.js";
import {
  resolveSupabaseSheetContext,
  recomputeMasterFormulasForTabs,
  flushImmediateAndScheduleBackgroundClientRecomputes,
} from "./masterEngineService.js";
import {
  findForecastOnlyEmployeesInMonth_,
  applySalaryForecastResolution_,
  parseHeaderMonthMeta_,
  colIdxToLetter,
} from "./salariesService.js";
import { getEomPayrollRunTargetMonthsForClient_ } from "./eomTools.js";
import { syncExpenseBreakdownToClientSheetNative } from "./masterSyncEngine.js";
import { loadRelationalDiscrepancies } from "./relationalComparisonEngine.js";
import { loadClientCrmOverrides, wasStageDealFoundAtOverride_ } from "./crmOverridesService.js";
import { CRM_OVERRIDE_FIELD_LABELS, normalizeOverrideProjectCode } from "../utils/crmSyncPermissions.js";
import {
  detectPLSectionForAccount,
  matchJournalTransactionsForCategory_,
  withClientPlClassifyWriteLock,
  acquireCoalescedPlOutgoingsSyncSlot,
  releaseCoalescedPlOutgoingsSyncSlot,
  consumeCoalescedPlOutgoingsSyncRerun,
  recordReleasedQuarantineCategory,
} from "./plQuarantineService.js";
export { detectPLSectionForAccount };
import {
  isDirectRelationalWriteEnabled,
  provisionPlCategoryInOutgoingsDirect,
  updatePartPaidDateDirect,
} from "./relationalWorkspaceService.js";
import { updateJobFieldsDirect, removePlaceholderInvoicesFromJobDirect } from "./relationalWorkspaceJobsCoreService.js";
import {
  findPossibleRetainerInvoiceFromEntities_,
  checkRetainerInvoicesFromEntities_,
  checkCRMWipeFromEntities_,
  checkCrmSyncBlockedFromEntities_,
  checkCrmIllegalDataCorrectionsFromEntities_,
  checkRevenueMismatchFromEntities_,
  checkDirectCostsMismatchFromEntities_,
  checkPipelineConfirmedOverlapFromEntities_,
  checkRetainerShrinkBlockedFromEntities_,
  checkUninvoicedNewJobsFromEntities_,
  checkUninvoicedRevenueFromEntities_,
  checkDeletedInvoicesFromEntities_,
  checkJobStructureErrorsFromEntities_,
  checkDeletedExpensesFromEntities_,
  checkUnreceivedExpensesFromEntities_,
  checkAutoLogErrorsFromEntities_,
  checkRetroactiveOutgoingsChangesFromEntities_,
  checkAutoLogInfiniteLoopsFromEntities_,
  checkStaleUnreconGapExpensesFromEntities_,
  checkQuarantinedPLCategoriesFromEntities_,
  checkPartPaidBalancesFromEntities_,
  checkSalaryForecastInActualMonthFromEntities_,
  FX_RETAINER_TOLERANCE_PCT,
  resolveProactiveBaseCurrency_,
  buildAccountingInvoiceCurrencyIndex_,
  hasForeignCurrencyRetainerInvoice_,
  isFutureOrUnstartedDraftRetainerPeriod_,
  isCreditNoteInvoiceSlot_,
  buildCreditNoteAllocationIndex_,
  resolveEffectiveFixedRetainerChildBuckets_,
  buildAccountingInvoiceLineItemsIndex_,
  resolveFixedRetainerChildSchedule_,
  checkRetainerScheduleAnomaliesFromEntities_,
  checkSheetBridgeRetainerEditsFromEntities_,
  checkDuplicateConfirmedJobsFromEntities_,
} from "./proactiveEntityChecks.js";

function extractSheetRowInvoiceSlotsForFx_(row) {
  if (!Array.isArray(row)) return [];
  const defs = [
    { amt: 41, ref: 42, send: 43, st: 45, rech: 46 },
    { amt: 48, ref: 49, send: 50, st: 52, rech: 53 },
    { amt: 55, ref: 56, send: 57, st: 59, rech: 60 },
  ];
  return defs.map((s, slotIndex) => ({
    slotIndex,
    amountRaw: row[s.amt],
    amountNum: parseMoney_(row[s.amt]),
    rechargedRaw: row[s.rech],
    rechargedNum: parseMoney_(row[s.rech]),
    invoiceRef: String(row[s.ref] ?? "").trim(),
    sendDateRaw: row[s.send],
    status: String(row[s.st] ?? "").trim(),
  }));
}

function sumSheetSlotListBreakdown_(invoices = []) {
  let total = 0, rechargedTotal = 0, actualTotal = 0, actualRechargedTotal = 0;
  let manualPlaceholderCount = 0, manualPlaceholderTotal = 0, manualPlaceholderRecharged = 0;
  let autoPlaceholderCount = 0, autoPlaceholderTotal = 0, autoPlaceholderRecharged = 0;
  for (const inv of invoices) {
    const amt = Number(inv?.amountNum ?? parseMoney_(inv?.amountRaw));
    const rech = Number(inv?.rechargedNum ?? parseMoney_(inv?.rechargedRaw));
    total += amt;
    rechargedTotal += rech;
    if (Math.abs(amt) > 0.004 || Math.abs(rech) > 0.004) {
      const cls = classifyRevenueMismatchInvoiceSlot(inv?.invoiceRef, inv?.status);
      if (cls.isManualPlaceholder) {
        manualPlaceholderCount++;
        manualPlaceholderTotal += amt;
        manualPlaceholderRecharged += rech;
      } else if (cls.isAutoPlaceholder) {
        autoPlaceholderCount++;
        autoPlaceholderTotal += amt;
        autoPlaceholderRecharged += rech;
      } else {
        actualTotal += amt;
        actualRechargedTotal += rech;
      }
    }
  }
  const r2 = (n) => Math.round(n * 100) / 100;
  total = r2(total);
  rechargedTotal = r2(rechargedTotal);
  actualTotal = r2(actualTotal);
  actualRechargedTotal = r2(actualRechargedTotal);
  manualPlaceholderTotal = r2(manualPlaceholderTotal);
  manualPlaceholderRecharged = r2(manualPlaceholderRecharged);
  autoPlaceholderTotal = r2(autoPlaceholderTotal);
  autoPlaceholderRecharged = r2(autoPlaceholderRecharged);
  return {
    total, rechargedTotal, feeTotal: r2(total - rechargedTotal),
    actualTotal, actualRechargedTotal, actualFeeTotal: r2(actualTotal - actualRechargedTotal),
    manualPlaceholderCount, manualPlaceholderTotal, manualPlaceholderRecharged,
    manualPlaceholderFeeTotal: r2(manualPlaceholderTotal - manualPlaceholderRecharged),
    autoPlaceholderCount, autoPlaceholderTotal, autoPlaceholderRecharged,
  };
}

function sumSheetSlotListRealAmounts_(invoices = []) {
  let total = 0, rechargedTotal = 0, draftCount = 0, draftTotal = 0, draftRechargedTotal = 0;
  for (const inv of invoices) {
    const ref = String(inv?.invoiceRef || "").trim();
    if (!ref || isPlaceholderInvoice(ref)) continue;
    const raw = inv?.amountRaw;
    if (raw === "" || raw === null || raw === undefined) continue;
    const amt = Number(inv?.amountNum ?? parseMoney_(raw));
    const rechAmt = Number(inv?.rechargedNum ?? parseMoney_(inv?.rechargedRaw));
    const status = String(inv?.status || "").trim().toLowerCase();
    const isDraftOrUnsent = !status || status.includes("draft") || status.includes("unsent");
    const isRealSentOrPaid = !isDraftOrUnsent && (status === "sent" || /\bsent\b/.test(status) || status.includes("paid") || status.includes("overdue"));
    if (isRealSentOrPaid) {
      total += amt;
      rechargedTotal += rechAmt;
    } else {
      draftCount++;
      draftTotal += amt;
      draftRechargedTotal += rechAmt;
    }
  }
  total = Math.round(total * 100) / 100;
  rechargedTotal = Math.round(rechargedTotal * 100) / 100;
  const netFeeTotal = Math.max(0, Math.round((total - rechargedTotal) * 100) / 100);
  draftTotal = Math.round(draftTotal * 100) / 100;
  draftRechargedTotal = Math.round(draftRechargedTotal * 100) / 100;
  return { total, rechargedTotal, netFeeTotal, draftCount, draftTotal, draftRechargedTotal };
}

function detectSheetSlotListPeriodMultiplier_(invoices = [], monthlyRevenue = 0) {
  if (!monthlyRevenue || monthlyRevenue <= 0) return 1;
  let totalInvAmt = 0;
  let positiveInvAmt = 0;
  for (const inv of invoices) {
    const raw = inv?.amountRaw;
    if (raw !== "" && raw !== null && raw !== undefined) {
      const amtNum = Number(inv?.amountNum ?? parseMoney_(raw));
      const rechNum = Number(inv?.rechargedNum ?? parseMoney_(inv?.rechargedRaw));
      const feePart = amtNum - rechNum;
      totalInvAmt += amtNum < -0.004 ? feePart : Math.max(0, feePart);
      if (feePart > 0) positiveInvAmt += feePart;
    }
  }
  const effectiveAmt = totalInvAmt > 0.005 ? totalInvAmt : positiveInvAmt;
  if (effectiveAmt <= 0.005) return 1;
  return Math.max(1, Math.round(effectiveAmt / monthlyRevenue));
}

function extractSheetRowExpensesForRec_(row) {
  if (!Array.isArray(row)) return [];
  const defs = [
    { amt: 76, st: 79, ref: 81 },
    { amt: 83, st: 86, ref: 88 },
    { amt: 90, st: 93, ref: 95 },
  ];
  return defs.map((s, slotIndex) => ({
    slotIndex,
    amountRaw: row[s.amt],
    amountNum: parseMoney_(row[s.amt]),
    status: String(row[s.st] ?? "").trim(),
    external_app_id: String(row[s.ref] ?? "").trim(),
  }));
}

export function formatAccountingToolName_(rawTool) {
  const s = String(rawTool || "").trim();
  if (!s || /^none$/i.test(s) || /^n\/a$/i.test(s)) return "your accounting system";
  if (/xero/i.test(s)) return "Xero";
  if (/quickbooks|qbo/i.test(s)) return "QuickBooks";
  if (/freeagent/i.test(s)) return "FreeAgent";
  return s;
}

/**
 * Deduplicates proactive job alerts for the same job (`stableJobKey`):
 * 1. `uninvoiced_revenue` takes precedence over `uninvoiced_new_job`.
 * 2. `uninvoiced_revenue` takes precedence over `revenue_mismatch` when the
 *    `revenue_mismatch` represents an under-invoiced shortfall (not over-invoiced
 *    and not a recharged-only split discrepancy).
 */
export function deduplicateProactiveJobAlerts_(alerts = []) {
  const completedRevenueKeys = new Set(
    (alerts || [])
      .filter((a) => a && a.alertType === "uninvoiced_revenue" && a.stableJobKey)
      .map((a) => `${String(a.clientName || "").trim().toLowerCase()}:::${a.stableJobKey}`)
  );
  if (completedRevenueKeys.size === 0) return alerts || [];
  return (alerts || []).filter((a) => {
    if (!a || !a.stableJobKey) return true;
    const key = `${String(a.clientName || "").trim().toLowerCase()}:::${a.stableJobKey}`;
    if (!completedRevenueKeys.has(key)) return true;
    if (a.alertType === "uninvoiced_new_job") return false;
    if (a.alertType === "revenue_mismatch") {
      if (a.rechargedOnlyMismatch) return true;
      const totalInv = parseFloat(String(a.totalInvoiced ?? "0").replace(/[£$€,\s]/g, ""));
      const budget = parseFloat(String(a.billableBudget ?? a.revenue ?? "0").replace(/[£$€,\s]/g, ""));
      if (Number.isFinite(totalInv) && Number.isFinite(budget) && budget > 0 && totalInv < budget - 0.01) {
        return false;
      }
    }
    return true;
  });
}

export function parseConfirmedDate_(val) {
  if (!val) return null;
  if (val instanceof Date) return isNaN(val.getTime()) ? null : val;

  if (typeof val === "number" && Number.isFinite(val)) {
    const utc = new Date(Math.round((val - 25569) * 86400 * 1000));
    return new Date(utc.getUTCFullYear(), utc.getUTCMonth(), utc.getUTCDate());
  }

  const s = String(val).trim();
  if (/^\d{5}(?:\.\d+)?$/.test(s)) {
    const num = parseFloat(s);
    if (num > 20000 && num < 90000) {
      const utc = new Date(Math.round((num - 25569) * 86400 * 1000));
      return new Date(utc.getUTCFullYear(), utc.getUTCMonth(), utc.getUTCDate());
    }
  }
  const months = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };
  const m = s.match(/^(\d{1,2})-([A-Za-z]{3})-(\d{2,4})$/);
  if (m) {
    const yr = m[3].length === 2 ? 2000 + parseInt(m[3], 10) : parseInt(m[3], 10);
    return new Date(yr, months[m[2]], parseInt(m[1], 10));
  }
  const d = new Date(s);
  return isNaN(d.getTime()) ? null : d;
}

export function parseMoney_(val) {
  if (val === "" || val === null || val === undefined) return 0;
  if (typeof val === "number") return Number.isFinite(val) ? val : 0;
  const n = parseFloat(String(val).replace(/[£$€,\s]/g, ""));
  return Number.isFinite(n) ? n : 0;
}

function hasNonZeroMoney_(val) {
  if (val === undefined || val === null || val === "") return false;
  if (typeof val === "number") return Number.isFinite(val) && Math.abs(val) > 0.001;
  const s = String(val).trim();
  if (!s) return false;
  const n = parseFloat(s.replace(/[£$€,\s]/g, ""));
  return Number.isFinite(n) && Math.abs(n) > 0.001;
}

export function detectPeriodMultiplier_(childRow, monthlyRevenue) {
  if (!monthlyRevenue || monthlyRevenue <= 0) return 1;
  let totalInvAmt = 0;
  let positiveInvAmt = 0;
  const slotPairs = [[41, 46], [48, 53], [55, 60]];
  for (let s = 0; s < slotPairs.length; s++) {
    const [amtIdx, rechIdx] = slotPairs[s];
    const raw = childRow[amtIdx];
    if (raw !== "" && raw !== null && raw !== undefined) {
      const grossAmt = parseMoney_(raw);
      const rechAmt = parseMoney_(childRow[rechIdx]);
      const feePart = grossAmt - rechAmt;
      totalInvAmt += grossAmt < -0.004 ? feePart : Math.max(0, feePart);
      if (feePart > 0) positiveInvAmt += feePart;
    }
  }
  const effectiveAmt = totalInvAmt > 0.005 ? totalInvAmt : positiveInvAmt;
  if (effectiveAmt <= 0.005) return 1;
  return Math.max(1, Math.round(effectiveAmt / monthlyRevenue));
}

export function sumInvSlotBreakdown_(row) {
  let total = 0;
  let rechargedTotal = 0;
  let actualTotal = 0;
  let actualRechargedTotal = 0;
  let manualPlaceholderCount = 0;
  let manualPlaceholderTotal = 0;
  let manualPlaceholderRecharged = 0;
  let autoPlaceholderCount = 0;
  let autoPlaceholderTotal = 0;
  let autoPlaceholderRecharged = 0;
  const slots = [
    { amtIdx: 41, refIdx: 42, statusIdx: 45, rechIdx: 46 },
    { amtIdx: 48, refIdx: 49, statusIdx: 52, rechIdx: 53 },
    { amtIdx: 55, refIdx: 56, statusIdx: 59, rechIdx: 60 },
  ];
  for (let s = 0; s < slots.length; s++) {
    const { amtIdx, refIdx, statusIdx, rechIdx } = slots[s];
    const amt = parseMoney_(row?.[amtIdx]);
    const rech = parseMoney_(row?.[rechIdx]);
    total += amt;
    rechargedTotal += rech;
    if (Math.abs(amt) > 0.004 || Math.abs(rech) > 0.004) {
      const cls = classifyRevenueMismatchInvoiceSlot(row?.[refIdx], row?.[statusIdx]);
      if (cls.isManualPlaceholder) {
        manualPlaceholderCount++;
        manualPlaceholderTotal += amt;
        manualPlaceholderRecharged += rech;
      } else if (cls.isAutoPlaceholder) {
        autoPlaceholderCount++;
        autoPlaceholderTotal += amt;
        autoPlaceholderRecharged += rech;
      } else {
        actualTotal += amt;
        actualRechargedTotal += rech;
      }
    }
  }
  const r2 = (n) => Math.round(n * 100) / 100;
  total = r2(total);
  rechargedTotal = r2(rechargedTotal);
  const feeTotal = r2(total - rechargedTotal);
  actualTotal = r2(actualTotal);
  actualRechargedTotal = r2(actualRechargedTotal);
  const actualFeeTotal = r2(actualTotal - actualRechargedTotal);
  manualPlaceholderTotal = r2(manualPlaceholderTotal);
  manualPlaceholderRecharged = r2(manualPlaceholderRecharged);
  const manualPlaceholderFeeTotal = r2(manualPlaceholderTotal - manualPlaceholderRecharged);
  autoPlaceholderTotal = r2(autoPlaceholderTotal);
  autoPlaceholderRecharged = r2(autoPlaceholderRecharged);
  return {
    total,
    rechargedTotal,
    feeTotal,
    actualTotal,
    actualRechargedTotal,
    actualFeeTotal,
    manualPlaceholderCount,
    manualPlaceholderTotal,
    manualPlaceholderRecharged,
    manualPlaceholderFeeTotal,
    autoPlaceholderCount,
    autoPlaceholderTotal,
    autoPlaceholderRecharged,
  };
}

export function sumInvSlotAmounts_(row) {
  return sumInvSlotBreakdown_(row).total;
}

export function sumRealInvSlotAmounts_(row) {
  let total = 0, rechargedTotal = 0, draftCount = 0, draftTotal = 0, draftRechargedTotal = 0;
  const slots = [
    { amtIdx: 41, refIdx: 42, statusIdx: 45, rechIdx: 46 },
    { amtIdx: 48, refIdx: 49, statusIdx: 52, rechIdx: 53 },
    { amtIdx: 55, refIdx: 56, statusIdx: 59, rechIdx: 60 },
  ];
  for (let s = 0; s < slots.length; s++) {
    const ref = String(row[slots[s].refIdx] || "").trim();
    if (!ref || isPlaceholderInvoice(ref)) continue;
    const raw = row[slots[s].amtIdx];
    if (raw === "" || raw === null || raw === undefined) continue;
    const amt = parseMoney_(raw);
    const rechAmt = parseMoney_(row[slots[s].rechIdx]);
    const status = String(row[slots[s].statusIdx] || "").trim().toLowerCase();
    const isDraftOrUnsent = !status || status.includes("draft") || status.includes("unsent");
    const isRealSentOrPaid = !isDraftOrUnsent && (status === "sent" || /\bsent\b/.test(status) || status.includes("paid") || status.includes("overdue"));
    if (isRealSentOrPaid) {
      total += amt;
      rechargedTotal += rechAmt;
    } else {
      draftCount++;
      draftTotal += amt;
      draftRechargedTotal += rechAmt;
    }
  }
  total = Math.round(total * 100) / 100;
  rechargedTotal = Math.round(rechargedTotal * 100) / 100;
  const netFeeTotal = Math.max(0, Math.round((total - rechargedTotal) * 100) / 100);
  draftTotal = Math.round(draftTotal * 100) / 100;
  draftRechargedTotal = Math.round(draftRechargedTotal * 100) / 100;
  return { total, rechargedTotal, netFeeTotal, draftCount, draftTotal, draftRechargedTotal };
}

export function sumExpSlotAmounts_(row) {
  let total = 0;
  const slotAmtIdxs = [76, 83, 90];
  for (let s = 0; s < slotAmtIdxs.length; s++) {
    const raw = row[slotAmtIdxs[s]];
    if (raw === "" || raw === null || raw === undefined) continue;
    total += parseFloat(String(raw).replace(/[£$€,\s]/g, "")) || 0;
  }
  return total;
}

export function collectJobRows_(data, parentIdx) {
  const rows = [];
  const parentClient = String(data[parentIdx][0] || "").trim().toLowerCase();
  const parentJob = String(data[parentIdx][1] || "").trim().toLowerCase();
  rows.push({ row: data[parentIdx], sheetRow: parentIdx + 1, isParent: true });
  for (let ri = parentIdx + 1; ri < data.length; ri++) {
    const r = data[ri];
    const rc = String(r[0] || "").trim().toLowerCase();
    const rj = String(r[1] || "").trim().toLowerCase();
    if (!rc || !rj) break;
    if (rc !== parentClient || rj !== parentJob) break;
    if (hasNonZeroMoney_(r[17]) || hasNonZeroMoney_(r[32]) || r[37] || r[38]) break;
    rows.push({ row: r, sheetRow: ri + 1, isParent: false });
  }
  return rows;
}

export function buildStableJobKey_(clientNameRow, jobName, projectCode, startVal, endVal) {
  const base = String(clientNameRow || "").trim().toLowerCase() + "|" + String(jobName || "").trim().toLowerCase();
  const code = String(projectCode || "").trim();
  if (code) return base + "|code:" + code.toLowerCase();
  const fmtPart = (v) => {
    if (!v) return "";
    const d = v instanceof Date ? v : parseConfirmedDate_(v);
    if (!d) return String(v).trim().toLowerCase();
    return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
  };
  return base + "|dates:" + fmtPart(startVal) + ":" + fmtPart(endVal);
}

export function collectSentInvoices_(row, sentInvoices) {
  const slots = [{ statusIdx: 45, sentIdx: 43 }, { statusIdx: 52, sentIdx: 50 }, { statusIdx: 59, sentIdx: 57 }];
  for (let s = 0; s < slots.length; s++) {
    const status = String(row[slots[s].statusIdx] || "").trim().toLowerCase();
    const isReal = status === "sent" || status === "paid" || status.includes("paid") || status.includes("sent");
    if (!isReal) continue;
    const sentVal = row[slots[s].sentIdx];
    if (!sentVal) continue;
    const sentDate = parseConfirmedDate_(sentVal);
    if (sentDate) sentInvoices.push(sentDate);
  }
}

export function inferFrequency_(sortedDates) {
  if (sortedDates.length < 2) return 30;
  const gaps = [];
  for (let i = 1; i < sortedDates.length; i++) {
    gaps.push(Math.round((sortedDates[i].getTime() - sortedDates[i - 1].getTime()) / 86400000));
  }
  gaps.sort((a, b) => a - b);
  const median = gaps[Math.floor(gaps.length / 2)];
  const standards = [30, 60, 90, 180, 365];
  let closest = standards[0];
  let minDiff = Math.abs(median - standards[0]);
  for (let j = 1; j < standards.length; j++) {
    const diff = Math.abs(median - standards[j]);
    if (diff < minDiff) { minDiff = diff; closest = standards[j]; }
  }
  return closest;
}

export async function findPossibleRetainerInvoice_(masterSheetId, clientSheetId, endClientName, expectedDate, sharedData, sheets, currentRetainerParentIdx = -1) {
  if (sharedData?.relationalBundle && Array.isArray(sharedData.relationalBundle.confirmedJobs)) {
    return findPossibleRetainerInvoiceFromEntities_(endClientName, expectedDate, sharedData.relationalBundle, null);
  }
  try {
    let invData = [];
    if (Array.isArray(sharedData?.relationalBundle?.invCompCandidateRows)) {
      invData = sharedData.relationalBundle.invCompCandidateRows;
    } else {
      try {
        const resp = await sheets.spreadsheets.values.get({ spreadsheetId: masterSheetId, range: "InvComp!A6:K5000" });
        invData = resp.data.values || [];
      } catch (e) { return null; }
    }

    let confData = sharedData?.confirmedData;
    if (!confData) {
      try {
        const confResp = await sheets.spreadsheets.values.get({ spreadsheetId: clientSheetId, range: "Confirmed!A1:BJ5000" });
        confData = confResp.data.values || [];
      } catch (e) { confData = []; }
    }

    // Collect invoice refs already attached to the current retainer job so we do not propose them as unattached/changed matches
    const sameJobRefs = new Set();
    if (currentRetainerParentIdx >= 1 && confData && confData[currentRetainerParentIdx]) {
      const pRow = confData[currentRetainerParentIdx];
      const pClient = String(pRow[0] || "").trim();
      const pJob = String(pRow[1] || "").trim();
      const refCols = [42, 49, 56];
      for (let jr = currentRetainerParentIdx; jr < confData.length; jr++) {
        const jrow = confData[jr] || [];
        if (jr > currentRetainerParentIdx) {
          if (String(jrow[0] || "").trim() !== pClient || String(jrow[1] || "").trim() !== pJob) break;
          if (jrow[32] || jrow[37] || jrow[38]) break;
        }
        for (const rc of refCols) {
          const ref = String(jrow[rc] || "").trim();
          if (ref && !isPlaceholderInvoice(ref)) sameJobRefs.add(ref.toUpperCase());
        }
      }
    }

    const windowMs = 7 * 24 * 60 * 60 * 1000;
    const expectedTime = expectedDate.getTime();
    const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const fmtDate = (d) => `${d.getDate()}-${months[d.getMonth()]}-${String(d.getFullYear()).slice(-2)}`;

    const candidates = [];
    for (let r = 0; r < invData.length; r++) {
      const row = invData[r];
      const invClient = String(row[0] || "").trim();
      if (invClient.toLowerCase() !== endClientName.toLowerCase()) continue;

      const sentVal = row[6];
      if (!sentVal) continue;
      const sentDate = parseConfirmedDate_(sentVal);
      if (!sentDate || isNaN(sentDate.getTime())) continue;
      if (Math.abs(sentDate.getTime() - expectedTime) > windowMs) continue;

      const invoiceNo = String(row[5] || "").trim();
      if (invoiceNo && sameJobRefs.has(invoiceNo.toUpperCase())) continue;
      const invoiceAmt = parseFloat(String(row[2] || "0").replace(/[£$€,\s]/g, "")) || 0;
      const totalExclVAT = parseFloat(String(row[3] || "0").replace(/[£$€,\s]/g, "")) || 0;
      const vatAmount = parseFloat(String(row[4] || "0").replace(/[£$€,\s]/g, "")) || 0;
      const status = String(row[9] || "").trim();
      candidates.push({ invoiceNo, amount: totalExclVAT > 0 ? totalExclVAT : invoiceAmt, sentDate, vatAmount, status });
    }
    if (candidates.length === 0) return null;

    candidates.sort((a, b) => {
      const aReal = (String(a.status || "").toLowerCase() === "sent" || String(a.status || "").toLowerCase() === "paid");
      const bReal = (String(b.status || "").toLowerCase() === "sent" || String(b.status || "").toLowerCase() === "paid");
      if (aReal !== bReal) return aReal ? -1 : 1;
      return Math.abs(a.sentDate.getTime() - expectedTime) - Math.abs(b.sentDate.getTime() - expectedTime);
    });
    const best = candidates[0];

    const result = {
      invoiceNo: best.invoiceNo, amount: best.amount, sentDate: fmtDate(best.sentDate),
      vatAmount: best.vatAmount || 0, status: best.status || "", confidence: "medium", attachedToRow: null,
    };

    if (confData && confData.length > 0) {
      const refCols = [42, 49, 56];
      let attachedRow = null, attachedJobStart = null, attachedJobEnd = null, attachedJobInvCount = 0;

      for (let cr = 1; cr < confData.length; cr++) {
        const crow = confData[cr];
        for (let rc = 0; rc < refCols.length; rc++) {
          const ref = String(crow[refCols[rc]] || "").trim();
          if (ref && best.invoiceNo && ref === best.invoiceNo) {
            attachedRow = cr + 1;
            let parentIdx = cr;
            while (parentIdx > 0 && !(confData[parentIdx][32] && confData[parentIdx][37] && confData[parentIdx][38])) parentIdx--;
            const parentRow = confData[parentIdx];
            attachedJobStart = parentRow[37];
            attachedJobEnd = parentRow[38];
            attachedJobInvCount = 0;
            for (let jr = parentIdx; jr < confData.length; jr++) {
              const jrow = confData[jr];
              if (jr > parentIdx && String(jrow[0] || "").trim() !== String(parentRow[0] || "").trim()) break;
              if (jr > parentIdx && String(jrow[1] || "").trim() !== String(parentRow[1] || "").trim()) break;
              for (let jc = 0; jc < refCols.length; jc++) {
                if (String(jrow[refCols[jc]] || "").trim()) attachedJobInvCount++;
              }
            }
            break;
          }
        }
        if (attachedRow) break;
      }

      if (!attachedRow) {
        result.confidence = "high";
      } else {
        result.attachedToRow = attachedRow;
        if (attachedJobInvCount === 1 && attachedJobStart && attachedJobEnd) {
          const jStart = parseConfirmedDate_(attachedJobStart);
          const jEnd = parseConfirmedDate_(attachedJobEnd);
          if (jStart && jEnd) {
            const sendMonth = best.sentDate.getMonth(), sendYear = best.sentDate.getFullYear();
            const lastDayOfMonth = new Date(sendYear, sendMonth + 1, 0).getDate();
            if (jStart.getDate() === 1 && jStart.getMonth() === sendMonth && jStart.getFullYear() === sendYear &&
              jEnd.getDate() === lastDayOfMonth && jEnd.getMonth() === sendMonth && jEnd.getFullYear() === sendYear) {
              result.confidence = "high";
            }
          }
        }
      }
    }
    return result;
  } catch (e) {
    return null;
  }
}

export async function checkRetainerInvoices_(clientName, clientSheetId, masterSheetId, sharedData, sheets) {
  if (sharedData?.relationalBundle && Array.isArray(sharedData.relationalBundle.confirmedJobs)) {
    return checkRetainerInvoicesFromEntities_(clientName, sharedData);
  }
  const alerts = [];
  try {
    const data = sharedData?.confirmedData || [];
    if (data.length < 2) return alerts;
    const today = new Date(); today.setHours(0, 0, 0, 0);
    const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const fmtDate = (d) => `${d.getDate()}-${months[d.getMonth()]}-${String(d.getFullYear()).slice(-2)}`;

    const varRetainerGroups = Object.create(null);

    for (let r = 1; r < data.length; r++) {
      const row = data[r];
      const jobType = String(row[35] || "").toLowerCase();
      if (!jobType.includes("retainer")) continue;

      const revenue = row[32];
      const startVal = row[37];
      const endVal = row[38];
      if (!revenue || !startVal || !endVal) continue;

      const clientNameRow = String(row[0] || "").trim();
      const jobName = String(row[1] || "").trim();
      if (!jobName) continue;

      const vrMeta = parseVariableRetainerTag(row[30]);
      if (vrMeta) {
        const sKey = (vrMeta.seriesName || jobName).toLowerCase();
        const cKey = clientNameRow.toLowerCase();
        if (cKey !== "__proto__" && sKey !== "__proto__") {
          const gKey = `${cKey}|||${sKey}`;
          if (!Object.prototype.hasOwnProperty.call(varRetainerGroups, gKey)) {
            varRetainerGroups[gKey] = [];
          }
          varRetainerGroups[gKey].push({ r, row, clientNameRow, jobName, vrMeta, revenue, startVal, endVal });
        }
        continue;
      }

      const endDate = parseConfirmedDate_(endVal);
      if (!endDate) continue;
      const startDate = parseConfirmedDate_(startVal);

      const sentInvoices = [];
      collectSentInvoices_(row, sentInvoices);

      const childRows = [];
      for (let cr = r + 1; cr < data.length; cr++) {
        const childRow = data[cr];
        const childClient = String(childRow[0] || "").trim();
        const childJob = String(childRow[1] || "").trim();
        if ((hasNonZeroMoney_(childRow[17]) || hasNonZeroMoney_(childRow[32]) || childRow[37] || childRow[38]) && (childClient !== clientNameRow || childJob !== jobName)) break;
        if (childClient !== clientNameRow || childJob !== jobName) break;
        if (hasNonZeroMoney_(childRow[17]) || hasNonZeroMoney_(childRow[32]) || childRow[37] || childRow[38]) break;
        collectSentInvoices_(childRow, sentInvoices);
        childRows.push({ crIndex: cr, sheetRow: cr + 1, row: childRow });
      }

      const retainerDurationMode = sharedData?.retainerDurationMode || "Raw date rounding";
      const contractMonths = startDate ? computeInclusiveRetainerMonths(startDate, endDate, retainerDurationMode) : 1;
      const monthlyRevenue = parseFloat(String(revenue || "0").replace(/[£$€,\s]/g, "")) || 0;
      const totalContractValue = monthlyRevenue * contractMonths;

      let totalInvoiced = sumRealInvSlotAmounts_(row).netFeeTotal;
      for (let cj = 0; cj < childRows.length; cj++) {
        totalInvoiced += sumRealInvSlotAmounts_(childRows[cj].row).netFeeTotal;
      }

      if (childRows.length === 0 && totalContractValue > 0 && totalInvoiced >= totalContractValue - 0.01) continue;

      // Determine schedule interval and untouched future anchor so child rows whose Send Date was rolled
      // forward to the 28th of a subsequent month by updateStaleUnsentInvoices still retain their true scheduled month
      const currentMonthVal = today.getFullYear() * 12 + today.getMonth();
      const parsedChildDates = childRows.map(cr => parseConfirmedDate_(cr.row[43]));
      const validChildDates = parsedChildDates.filter(Boolean);
      const childNetAmts = childRows.map(cr => sumInvSlotAmounts_(cr.row)).filter(a => a > 0);
      let intervalMonths = 1;
      if (jobType.includes("quarter")) {
        intervalMonths = 3;
      } else if (jobType.includes("semi-annual") || jobType.includes("semiannual") || jobType.includes("half")) {
        intervalMonths = 6;
      } else if (jobType.includes("annual") || jobType.includes("year")) {
        intervalMonths = 12;
      } else if (jobType.includes("bi-month") || jobType.includes("bimonth")) {
        intervalMonths = 2;
      } else {
        const matchedMult = (monthlyRevenue > 0 && childNetAmts.length > 0)
          ? [2, 3, 6, 12].find(m => childNetAmts.every(a => Math.abs((a / monthlyRevenue) - m) <= 0.15))
          : 0;
        if (matchedMult && (validChildDates.length < 2 || matchedMult >= 3)) {
          intervalMonths = matchedMult;
        } else if (validChildDates.length >= 2) {
          const sortedDates = [...validChildDates].sort((a, b) => a.getTime() - b.getTime());
          const cDiffs = [];
          for (let di = 0; di < sortedDates.length - 1; di++) {
            const cDiff = (sortedDates[di + 1].getFullYear() * 12 + sortedDates[di + 1].getMonth()) - (sortedDates[di].getFullYear() * 12 + sortedDates[di].getMonth());
            if (cDiff > 0) cDiffs.push(cDiff);
          }
          if (cDiffs.length > 0) {
            const counts = {};
            let maxC = 0;
            for (const v of cDiffs) {
              counts[v] = (counts[v] || 0) + 1;
              if (counts[v] > maxC) { maxC = counts[v]; intervalMonths = v; }
            }
          }
        }
      }
      const expectedPeriodAmount = Math.round(monthlyRevenue * intervalMonths * 100) / 100;

      let anchorChildIdx = -1;
      let anchorMonthVal = null;
      for (let m = childRows.length - 1; m >= 0; m--) {
        const d = parsedChildDates[m];
        if (!d) continue;
        const mVal = d.getFullYear() * 12 + d.getMonth();
        if (mVal > currentMonthVal) {
          anchorChildIdx = m;
          anchorMonthVal = mVal;
          break;
        }
      }
      if (anchorChildIdx === -1) {
        for (let m = 0; m < childRows.length; m++) {
          const d = parsedChildDates[m];
          const ref1 = String(childRows[m].row[42] || "").trim();
          if (d && ref1 && !isPlaceholderInvoice(ref1)) {
            anchorChildIdx = m;
            anchorMonthVal = d.getFullYear() * 12 + d.getMonth();
            break;
          }
        }
      }

      // Check all child rows in sequence for any overdue uninvoiced row (even if later rows already have Sent/Paid invoices)
      let hasUnsentScheduled = false;
      let unsentSendDate = null;
      for (let k = 0; k < childRows.length; k++) {
        const cr2 = childRows[k].row;
        const slots2 = [{ sentIdx: 43, refIdx: 42 }, { sentIdx: 50, refIdx: 49 }, { sentIdx: 57, refIdx: 56 }];
        let rowHasRealInv = false;
        for (let s2 = 0; s2 < slots2.length; s2++) {
          const rVal = String(cr2[slots2[s2].refIdx] || "").trim();
          if (rVal && !isPlaceholderInvoice(rVal)) {
            rowHasRealInv = true;
            break;
          }
        }
        if (rowHasRealInv) continue;

        for (let s2 = 0; s2 < slots2.length; s2++) {
          const sentVal2 = cr2[slots2[s2].sentIdx];
          const refVal2 = String(cr2[slots2[s2].refIdx] || "").trim();
          if (!sentVal2 || (refVal2 && !isPlaceholderInvoice(refVal2))) continue;
          const rawSentDate2 = parseConfirmedDate_(sentVal2);
          if (!rawSentDate2) continue;

          let effectiveSendDate2 = rawSentDate2;
          if (s2 === 0) {
            let schedMonthVal = null;
            if (anchorChildIdx !== -1 && anchorMonthVal !== null) {
              schedMonthVal = anchorMonthVal - (anchorChildIdx - k) * intervalMonths;
            } else if (startDate) {
              schedMonthVal = startDate.getFullYear() * 12 + startDate.getMonth() + k * intervalMonths;
            }
            const rawMonthVal = rawSentDate2.getFullYear() * 12 + rawSentDate2.getMonth();
            if (schedMonthVal !== null && rawMonthVal > schedMonthVal) {
              const schedYear = Math.floor(schedMonthVal / 12);
              const schedMonth0 = ((schedMonthVal % 12) + 12) % 12;
              const maxDay = new Date(schedYear, schedMonth0 + 1, 0).getDate();
              effectiveSendDate2 = new Date(schedYear, schedMonth0, Math.min(28, maxDay));
            }
          }

          if (effectiveSendDate2 < today) {
            hasUnsentScheduled = true;
            unsentSendDate = effectiveSendDate2;
            break;
          }
        }
        if (hasUnsentScheduled) break;
      }

      if (hasUnsentScheduled) {
        sentInvoices.sort((a, b) => a.getTime() - b.getTime());
        const lastRealSent = sentInvoices.length > 0 ? sentInvoices[sentInvoices.length - 1] : null;
        const possibleMatch1 = await findPossibleRetainerInvoice_(masterSheetId, clientSheetId, clientNameRow, unsentSendDate, sharedData, sheets, r);
        let detail1 = `${clientNameRow} - ${jobName}: invoice was scheduled for ${fmtDate(unsentSendDate)} but has no reference number - it may not have been sent yet.`;
        let possibleMatchCase1 = "";
        if (possibleMatch1) {
          const match1Status = String(possibleMatch1.status || "").toLowerCase();
          const match1IsReal = (match1Status === "sent" || match1Status === "paid");
          if (match1IsReal) {
            const match1Differs = Math.abs(possibleMatch1.amount - expectedPeriodAmount) > 0.01;
            possibleMatchCase1 = match1Differs ? "changed" : "matches";
            if (match1Differs) {
              detail1 += `\nPossible match: invoice ${possibleMatch1.invoiceNo} for £${possibleMatch1.amount.toFixed(2)} was sent to ${clientNameRow} on ${possibleMatch1.sentDate} (confidence: ${possibleMatch1.confidence})${possibleMatch1.attachedToRow ? " - already attached to a confirmed job in Pulse" : " - not yet attached to any confirmed job"}. This may mean the retainer value has changed.`;
            } else {
              detail1 += `\nInvoice ${possibleMatch1.invoiceNo} for £${possibleMatch1.amount.toFixed(2)} was sent to ${clientNameRow} on ${possibleMatch1.sentDate}, matching the expected retainer amount${possibleMatch1.attachedToRow ? " - already attached to a confirmed job in Pulse." : ", but not yet attached to this confirmed job."}`;
            }
          } else {
            possibleMatchCase1 = "draft";
            detail1 += `\nNote: invoice ${possibleMatch1.invoiceNo} for £${possibleMatch1.amount.toFixed(2)}${possibleMatch1.attachedToRow ? " already exists on a confirmed job in Pulse" : " already exists"} but is still marked "${possibleMatch1.status || "unsent"}" - it likely just needs sending.`;
          }
        }
        const expectedDateStr1 = unsentSendDate ? fmtDate(unsentSendDate) : "";
        alerts.push({
          alertType: "retainer_invoice",
          alertKey: `retainer_invoice|${clientName}|${clientNameRow}|${jobName}|${expectedDateStr1}`,
          legacyAlertKey: `retainer_invoice|${clientName}|${clientNameRow}|${jobName}`,
          heading: "Retainer invoice not sent",
          detail: detail1, jobName, endClientName: clientNameRow, confirmedRow: r + 1,
          stableJobKey: `${clientNameRow}|${jobName}`, revenue: String(revenue || ""),
          startDate: startDate ? fmtDate(startDate) : "",
          endDate: fmtDate(endDate),
          lastInvoiceDate: lastRealSent ? fmtDate(lastRealSent) : "",
          expectedByDate: fmtDate(unsentSendDate),
          possibleMatchInvoiceNo: possibleMatch1?.invoiceNo || "", possibleMatchAmount: String(possibleMatch1?.amount || ""),
          possibleMatchSentDate: possibleMatch1?.sentDate || "", possibleMatchVatAmount: String(possibleMatch1?.vatAmount || 0),
          possibleMatchStatus: possibleMatch1?.status || "", possibleMatchConfidence: possibleMatch1?.confidence || "",
          possibleMatchConfirmedRow: possibleMatch1?.attachedToRow ? String(possibleMatch1.attachedToRow) : "",
          possibleMatchCase: possibleMatchCase1,
        });
        continue;
      }

      if (sentInvoices.length === 0) continue;

      sentInvoices.sort((a, b) => a.getTime() - b.getTime());
      const lastInvoice = sentInvoices[sentInvoices.length - 1];
      const allJobRows = [row, ...childRows.map(cr => cr.row)];

      let frequencyDays = 30;
      if (sentInvoices.length >= 2) {
        frequencyDays = inferFrequency_(sentInvoices);
      } else if (monthlyRevenue > 0) {
        let firstInvAmt = 0;
        for (let fj = 0; fj < allJobRows.length; fj++) {
          const fjReal = sumRealInvSlotAmounts_(allJobRows[fj]).netFeeTotal;
          if (fjReal > 0) { firstInvAmt = fjReal; break; }
        }
        if (firstInvAmt > 0) {
          const ratio = Math.round(firstInvAmt / monthlyRevenue);
          if (ratio >= 2) {
            const standards = [30, 60, 90, 180, 365];
            const targetDays = ratio * 30;
            let closest2 = standards[0], minDiff2 = Math.abs(targetDays - standards[0]);
            for (let si = 1; si < standards.length; si++) {
              const diff2 = Math.abs(targetDays - standards[si]);
              if (diff2 < minDiff2) { minDiff2 = diff2; closest2 = standards[si]; }
            }
            frequencyDays = closest2;
          }
        }
      }

      const expectedBy = new Date(lastInvoice.getTime() + (frequencyDays + 5) * 24 * 60 * 60 * 1000);
      expectedBy.setHours(0, 0, 0, 0);
      const nextPeriodStart = new Date(lastInvoice.getTime() + frequencyDays * 24 * 60 * 60 * 1000);

      // Account for 1-month arrears retainers where the final invoice is expected up to 1 interval after endDate
      const isArrearsSchedule = Boolean(
        startDate &&
        validChildDates.length > 0 &&
        validChildDates[0].getTime() > new Date(startDate.getFullYear(), startDate.getMonth() + intervalMonths, 0, 23, 59, 59).getTime()
      );
      const effectiveEndForSchedule = isArrearsSchedule
        ? new Date(endDate.getFullYear(), endDate.getMonth() + intervalMonths + 1, 0, 23, 59, 59)
        : endDate;

      const contractFullyInvoiced =
        totalContractValue > 0 && totalInvoiced >= totalContractValue - 0.01;
      const expectedTotalPeriods =
        startDate && intervalMonths > 0 ? Math.max(1, Math.ceil(contractMonths / intervalMonths)) : 0;
      const sentInvoiceRowCount = allJobRows.filter((jr) => sumRealInvSlotAmounts_(jr).netFeeTotal > 0).length;
      const allExpectedPeriodsSent =
        expectedTotalPeriods > 0 && sentInvoiceRowCount >= expectedTotalPeriods;

      if (
        today > expectedBy &&
        effectiveEndForSchedule > nextPeriodStart &&
        !contractFullyInvoiced &&
        !allExpectedPeriodsSent
      ) {
        const possibleMatch2 = await findPossibleRetainerInvoice_(masterSheetId, clientSheetId, clientNameRow, expectedBy, sharedData, sheets, r);
        let detail2 = `${clientNameRow} - ${jobName}, last invoice sent ${fmtDate(lastInvoice)}, next one had been expected by ${fmtDate(expectedBy)}. Check whether retainer has ended.`;
        let possibleMatchCase = "";
        if (possibleMatch2) {
          const match2Status = String(possibleMatch2.status || "").toLowerCase();
          const match2IsReal = (match2Status === "sent" || match2Status === "paid");
          if (match2IsReal) {
            const match2Differs = Math.abs(possibleMatch2.amount - expectedPeriodAmount) > 0.01;
            possibleMatchCase = match2Differs ? "changed" : "matches";
            if (match2Differs) {
              detail2 += `\nPossible match: invoice ${possibleMatch2.invoiceNo} for £${possibleMatch2.amount.toFixed(2)} was sent to ${clientNameRow} on ${possibleMatch2.sentDate} (confidence: ${possibleMatch2.confidence})${possibleMatch2.attachedToRow ? " - already attached to a confirmed job in Pulse" : " - not yet attached to any confirmed job"}. This may mean the retainer value has changed.`;
            } else {
              detail2 += `\nInvoice ${possibleMatch2.invoiceNo} for £${possibleMatch2.amount.toFixed(2)} was sent to ${clientNameRow} on ${possibleMatch2.sentDate}, matching the expected retainer amount${possibleMatch2.attachedToRow ? " - already attached to a confirmed job in Pulse." : ", but not yet attached to this confirmed job."}`;
            }
          } else {
            possibleMatchCase = "draft";
            detail2 += `\nNote: invoice ${possibleMatch2.invoiceNo} for £${possibleMatch2.amount.toFixed(2)}${possibleMatch2.attachedToRow ? " already exists on a confirmed job in Pulse" : " already exists"} but is still marked "${possibleMatch2.status || "unsent"}" - it likely just needs sending.`;
          }
        }
        const expectedDateStr2 = expectedBy ? fmtDate(expectedBy) : "";
        alerts.push({
          alertType: "retainer_invoice",
          alertKey: `retainer_invoice|${clientName}|${clientNameRow}|${jobName}|${expectedDateStr2}`,
          legacyAlertKey: `retainer_invoice|${clientName}|${clientNameRow}|${jobName}`,
          heading: "Retainer job expected invoice not sent",
          detail: detail2, jobName, endClientName: clientNameRow, confirmedRow: r + 1,
          stableJobKey: `${clientNameRow}|${jobName}`, revenue: String(revenue || ""),
          startDate: startDate ? fmtDate(startDate) : "",
          endDate: fmtDate(endDate), frequencyDays, lastInvoiceDate: fmtDate(lastInvoice), expectedByDate: fmtDate(expectedBy),
          possibleMatchInvoiceNo: possibleMatch2?.invoiceNo || "", possibleMatchAmount: String(possibleMatch2?.amount || ""),
          possibleMatchSentDate: possibleMatch2?.sentDate || "", possibleMatchVatAmount: String(possibleMatch2?.vatAmount || 0),
          possibleMatchStatus: possibleMatch2?.status || "", possibleMatchConfidence: possibleMatch2?.confidence || "",
          possibleMatchConfirmedRow: possibleMatch2?.attachedToRow ? String(possibleMatch2.attachedToRow) : "",
          possibleMatchCase,
        });
      }
    }

    // Check variable retainer monthly rows for overdue uninvoiced past months
    for (const groupItems of Object.values(varRetainerGroups)) {
      for (const item of groupItems) {
        const { r, row, clientNameRow, jobName, vrMeta, revenue, startVal, endVal } = item;
        const jobRows = collectJobRows_(data, r);
        let realInvCount = 0;
        for (let jr = 0; jr < jobRows.length; jr++) {
          const jRow = jobRows[jr].row;
          const slots2 = [{ refIdx: 42 }, { refIdx: 49 }, { refIdx: 56 }];
          for (const s2 of slots2) {
            const refVal = String(jRow[s2.refIdx] || "").trim();
            if (refVal && !isPlaceholderInvoice(refVal)) realInvCount++;
          }
        }
        if (realInvCount > 0) continue;

        const mStart = parseConfirmedDate_(startVal);
        const mEnd = parseConfirmedDate_(endVal);
        if (!mStart || !mEnd) continue;

        let expectedSendDate = parseConfirmedDate_(row[43]);
        if (!expectedSendDate) {
          const day = Math.min(vrMeta.sendDay || 28, new Date(mStart.getFullYear(), mStart.getMonth() + 1, 0).getDate());
          expectedSendDate = new Date(mStart.getFullYear(), mStart.getMonth(), day);
        }
        if (expectedSendDate >= today) continue;

        const monthlyRevenue = parseFloat(String(revenue || "0").replace(/[£$€,\s]/g, "")) || 0;
        const possibleMatch = await findPossibleRetainerInvoice_(masterSheetId, clientSheetId, clientNameRow, expectedSendDate, sharedData, sheets, r);
        let detail = `${clientNameRow} - ${jobName}: invoice was scheduled for ${fmtDate(expectedSendDate)} but has no reference number - it may not have been sent yet.`;
        let possibleMatchCase = "";
        if (possibleMatch) {
          const mStatus = String(possibleMatch.status || "").toLowerCase();
          const mIsReal = (mStatus === "sent" || mStatus === "paid");
          if (mIsReal) {
            const mDiffers = Math.abs(possibleMatch.amount - monthlyRevenue) > 0.01;
            possibleMatchCase = mDiffers ? "changed" : "matches";
            detail += mDiffers
              ? `\nPossible match: invoice ${possibleMatch.invoiceNo} for £${possibleMatch.amount.toFixed(2)} was sent to ${clientNameRow} on ${possibleMatch.sentDate} (confidence: ${possibleMatch.confidence})${possibleMatch.attachedToRow ? " - already attached to a confirmed job in Pulse" : " - not yet attached to any confirmed job"}.`
              : `\nInvoice ${possibleMatch.invoiceNo} for £${possibleMatch.amount.toFixed(2)} was sent to ${clientNameRow} on ${possibleMatch.sentDate}, matching the expected amount${possibleMatch.attachedToRow ? " - already attached to a confirmed job in Pulse." : ", but not yet attached to this confirmed job."}`;
          } else {
            possibleMatchCase = "draft";
            detail += `\nNote: invoice ${possibleMatch.invoiceNo} for £${possibleMatch.amount.toFixed(2)}${possibleMatch.attachedToRow ? " already exists on a confirmed job in Pulse" : " already exists"} but is still marked "${possibleMatch.status || "unsent"}" - it likely just needs sending.`;
          }
        }
        const expectedDateStr = fmtDate(expectedSendDate);
        alerts.push({
          alertType: "retainer_invoice",
          alertKey: `retainer_invoice|${clientName}|${clientNameRow}|${jobName}|${expectedDateStr}`,
          legacyAlertKey: `retainer_invoice|${clientName}|${clientNameRow}|${jobName}`,
          heading: "Retainer invoice not sent",
          detail,
          jobName,
          endClientName: clientNameRow,
          confirmedRow: r + 1,
          stableJobKey: `${clientNameRow}|${jobName}`,
          revenue: String(revenue || ""),
          startDate: fmtDate(mStart),
          endDate: fmtDate(mEnd),
          expectedByDate: expectedDateStr,
          isVariableRetainer: true,
          possibleMatchInvoiceNo: possibleMatch?.invoiceNo || "",
          possibleMatchAmount: String(possibleMatch?.amount || ""),
          possibleMatchSentDate: possibleMatch?.sentDate || "",
          possibleMatchVatAmount: String(possibleMatch?.vatAmount || 0),
          possibleMatchStatus: possibleMatch?.status || "",
          possibleMatchConfidence: possibleMatch?.confidence || "",
          possibleMatchConfirmedRow: possibleMatch?.attachedToRow ? String(possibleMatch.attachedToRow) : "",
          possibleMatchCase,
        });
      }
    }
  } catch (e) { }
  return alerts;
}


export async function checkCRMWipe_(clientName, masterSheetId, sharedData) {
  if (sharedData?.relationalBundle && Array.isArray(sharedData.relationalBundle.automationLogEntries)) {
    return checkCRMWipeFromEntities_(clientName, sharedData);
  }
  const alerts = [];
  try {
    const data = sharedData?.autoLogData || [];
    const WARNING_TEXT = "WARNING: CRM wiped data blank!";
    for (let r = 0; r < data.length; r++) {
      const row = data[r];
      const timestamp = row[0];
      const details = String(row[3] || "");
      if (!details.includes(WARNING_TEXT)) continue;

      const tsStr = timestamp instanceof Date ? timestamp.toISOString() : String(timestamp || "");
      const sequenceType = String(row[1] || "");
      const summary = String(row[2] || "");
      const jobMatch = details.match(/Job[:\s]+([^\n,]+)/i);
      const jobInfo = jobMatch ? jobMatch[1].trim() : "";

      alerts.push({
        alertType: "crm_wipe", alertKey: `crm_wipe|${clientName}|${tsStr}`,
        heading: "CRM data wipe warning",
        detail: `AutoLog entry at ${tsStr} contains: "${WARNING_TEXT}". Review CRM data for ${clientName}.`,
        timestamp: tsStr, sequenceType, summary, jobInfo, detailsSnippet: details.slice(0, 300),
      });
    }
  } catch (e) { }
  return alerts;
}


export async function checkCrmSyncBlocked_(clientName, masterSheetId, sharedData) {
  if (sharedData?.relationalBundle && Array.isArray(sharedData.relationalBundle.automationLogEntries)) {
    return checkCrmSyncBlockedFromEntities_(clientName, sharedData);
  }
  const alerts = [];
  try {
    let block = null;

    // 0. Native Phase 6C script_properties JSONB check (when provided in sharedData)
    const rawDirectProp = sharedData?.scriptProperties?.CRM_SYNC_SWING_BLOCK_JSON;
    if (rawDirectProp) {
      try {
        const parsed = typeof rawDirectProp === "string" ? JSON.parse(rawDirectProp) : rawDirectProp;
        if (parsed && typeof parsed === "object") block = parsed;
      } catch (_) { }
    }

    // 1. Primary source: GasScriptProps (authoritative for Supabase masters)
    if (!block) {
      const gasScriptProps = Array.isArray(sharedData?.gasScriptProps) ? sharedData.gasScriptProps : [];
      for (let i = 0; i < gasScriptProps.length; i++) {
        const row = gasScriptProps[i];
        if (!Array.isArray(row)) continue;
        if (String(row[0] || "").trim() === "CRM_SYNC_SWING_BLOCK_JSON") {
          const rawVal = String(row[1] || "").trim();
          if (rawVal) {
            try {
              const parsed = JSON.parse(rawVal);
              if (parsed && typeof parsed === "object") block = parsed;
            } catch (_) { }
          }
          break;
        }
      }
    }

    // 2. Fallback source: latest CRM AutoLog entry (for legacy Google Sheet masters)
    if (!block) {
      const autoLogRows = Array.isArray(sharedData?.autoLogData) ? sharedData.autoLogData : [];
      for (let i = 0; i < autoLogRows.length; i++) {
        const row = autoLogRows[i];
        if (!Array.isArray(row)) continue;
        const cat = String(row[1] || "").trim().toUpperCase();
        if (cat !== "CRM") continue;
        const details = String(row[3] || "");
        const marker = "[CRM Sync Guard] Sync paused:";
        const markerIdx = details.indexOf(marker);
        if (markerIdx !== -1) {
          const snippet = details.slice(markerIdx + marker.length, markerIdx + marker.length + 320);
          const m = snippet.match(/^\s*([^:\n]{1,60}?)\s+returned\s+(\d+)\s+jobs\s+vs\s+(\d+)\s+currently synced\s+\(([+\-]?\d+)\s+jobs,\s*([+\-]?\d+(?:\.\d+)?)%;\s*threshold\s+[^0-9]{0,4}(\d+(?:\.\d+)?)%\)/i);
          if (m) {
            const tsRaw = row[0];
            const blockedAt = tsRaw instanceof Date ? tsRaw.toISOString() : String(tsRaw || "");
            block = {
              crmTool: String(m[1] || "CRM").trim(),
              incomingCount: Number(m[2]),
              existingCount: Number(m[3]),
              delta: Number(m[4]),
              pctChange: Number(m[5]),
              thresholdPct: Number(m[6]) || 25,
              blockedAt,
            };
          }
        }
        // Only inspect the most recent CRM AutoLog entry so an older resolved pause cannot re-trigger
        break;
      }
    }

    if (!block) return alerts;
    const existingCount = Number(block.existingCount);
    const incomingCount = Number(block.incomingCount);
    if (!Number.isFinite(existingCount) || !Number.isFinite(incomingCount)) return alerts;

    const crmTool = String(block.crmTool || "CRM").trim() || "CRM";
    const delta = incomingCount - existingCount;
    const pctChange = Number.isFinite(Number(block.pctChange))
      ? Number(block.pctChange)
      : Math.round((delta / Math.max(1, existingCount)) * 1000) / 10;
    const thresholdPct = Number(block.thresholdPct) || 25;
    const direction = delta < 0 ? "decrease" : "increase";
    const blockedAt = String(block.blockedAt || "");
    const sign = delta >= 0 ? "+" : "";

    alerts.push({
      alertType: "crm_sync_blocked",
      alertKey: `crm_sync_blocked|${clientName}|${crmTool}|${existingCount}|${incomingCount}`,
      heading: "CRM sync paused — large change in job count",
      detail: `${crmTool} sync was paused because the number of jobs changed from ${existingCount} to ${incomingCount} (${sign}${delta} jobs, ${sign}${pctChange}%), exceeding the ±${thresholdPct}% safety limit.`,
      crmTool,
      existingCount,
      incomingCount,
      delta,
      pctChange,
      thresholdPct,
      direction,
      blockedAt,
    });
  } catch (e) { }
  return alerts;
}

export async function checkCrmIllegalDataCorrections_(clientName, masterSheetId, sharedData) {
  if (sharedData?.relationalBundle && sharedData.relationalBundle.masterMeta) {
    return checkCrmIllegalDataCorrectionsFromEntities_(clientName, sharedData);
  }
  const alerts = [];
  try {
    const PROP_KEY = "CRM_ILLEGAL_DATA_CORRECTIONS_JSON";
    let items = null;

    const rawDirect = sharedData?.scriptProperties?.[PROP_KEY];
    if (rawDirect) {
      try {
        const parsed = typeof rawDirect === "string" ? JSON.parse(rawDirect) : rawDirect;
        if (Array.isArray(parsed)) items = parsed;
      } catch { }
    }

    if (!items) {
      const gasScriptProps = Array.isArray(sharedData?.gasScriptProps) ? sharedData.gasScriptProps : [];
      for (let i = 0; i < gasScriptProps.length; i++) {
        const row = gasScriptProps[i];
        if (!Array.isArray(row)) continue;
        if (String(row[0] || "").trim() === PROP_KEY) {
          const rawVal = String(row[1] || "").trim();
          if (rawVal) {
            try {
              const parsed = JSON.parse(rawVal);
              if (Array.isArray(parsed)) items = parsed;
            } catch { }
          }
          break;
        }
      }
    }

    if (!Array.isArray(items) || items.length === 0) return alerts;

    const crmModeLower = String(sharedData?.crmMode || "").trim().toLowerCase();
    const MONTHS_SHORT_RAW = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const formatRawDateCell_ = (val) => {
      if (val === null || val === undefined || val === "") return "";
      const s = String(val).trim().replace(/^'+/, "");
      if (/^\d{5}(\.\d+)?$/.test(s)) {
        const num = Math.floor(Number(s));
        if (num === 55153) return "No end date";
        if (num >= 20000 && num <= 65000) {
          const dt = new Date((num - 25569) * 86400000);
          return `${dt.getUTCDate()}-${MONTHS_SHORT_RAW[dt.getUTCMonth()]}-${String(dt.getUTCFullYear()).slice(-2)}`;
        }
      }
      return String(val).trim();
    };

    for (const entry of items) {
      if (!entry || typeof entry !== "object" || !entry.projectCode || !entry.rawFingerprint) continue;
      const endClientName = String(entry.clientName || "").trim();
      const jobName = String(entry.jobName || "").trim();
      const projectCode = String(entry.projectCode || "").trim();
      const crmTool = String(entry.crmTool || "CRM").trim() || "CRM";
      const stage = entry.stage === "Confirmed" ? "Confirmed" : "Pipeline";
      const status = entry.status === "paused_closed_month" ? "paused_closed_month" : "auto_corrected";
      if (crmModeLower === "pipeline" && status === "paused_closed_month" && entry.existingValues) {
        continue;
      }
      const confidence = entry.confidence === "low" ? "low" : "high";
      const issues = Array.isArray(entry.issues) ? entry.issues : [];
      const jobLabel = [endClientName, jobName].filter(Boolean).join(" | ") || projectCode;
      const rawValuesSrc = entry.rawValues || {};
      const formattedRawValues = {
        ...rawValuesSrc,
        startDate: formatRawDateCell_(rawValuesSrc.startDate),
        endDate: formatRawDateCell_(rawValuesSrc.endDate),
      };

      const heading = status === "paused_closed_month"
        ? `Confirmed date change paused (${entry.closedMonthLabel || "closed month"}) — ${jobLabel}`
        : confidence === "low"
          ? `CRM job details auto-corrected (low confidence) — ${jobLabel}`
          : `CRM job details auto-corrected — ${jobLabel}`;

      const detail = String(entry.reason || "").trim() ||
        `${crmTool} supplied invalid details for ${jobLabel} [${projectCode}].`;

      alerts.push({
        alertType: "crm_data_auto_corrected",
        alertKey: `crm_data_auto_corrected|${clientName}|${projectCode}|${entry.rawFingerprint}`,
        heading,
        detail,
        clientName,
        endClientName,
        jobName,
        projectCode,
        crmTool,
        stage,
        status,
        confidence,
        issues,
        rawValues: formattedRawValues,
        appliedValues: entry.appliedValues || {},
        existingValues: entry.existingValues || null,
        proposedValues: entry.proposedValues || null,
        closedMonthLabel: entry.closedMonthLabel || null,
        firstOpenMonthIso: entry.firstOpenMonthIso || null,
        firstOpenMonthLabel: entry.firstOpenMonthLabel || null,
        isRetainer: Boolean(entry.isRetainer),
        alternatives: Array.isArray(entry.alternatives) ? entry.alternatives : [],
        rawFingerprint: entry.rawFingerprint,
        detectedAt: entry.detectedAt || null,
        metadata: {
          clientName,
          endClientName,
          jobName,
          projectCode,
          crmTool,
          stage,
          status,
          confidence,
          issues,
          reason: detail,
          rawValues: formattedRawValues,
          appliedValues: entry.appliedValues || {},
          existingValues: entry.existingValues || null,
          proposedValues: entry.proposedValues || null,
          closedMonthLabel: entry.closedMonthLabel || null,
          firstOpenMonthIso: entry.firstOpenMonthIso || null,
          firstOpenMonthLabel: entry.firstOpenMonthLabel || null,
          isRetainer: Boolean(entry.isRetainer),
          alternatives: Array.isArray(entry.alternatives) ? entry.alternatives : [],
          rawFingerprint: entry.rawFingerprint,
          detectedAt: entry.detectedAt || null,
        },
      });
    }
  } catch (e) { }
  return alerts;
}

export async function checkCrmOverrides_(clientName, masterSheetId, { clientId = null, crmTool = "", nowDate = new Date() } = {}) {
  const out = { conflict: [], superseded: [], stale: [] };
  try {
    let effClientId = clientId;
    if (!effClientId && (clientName || masterSheetId)) {
      const sbCtx = await resolveSupabaseSheetContext({
        ...(clientName ? { clientName } : {}),
        ...(masterSheetId ? { spreadsheetId: masterSheetId } : {}),
      }).catch(() => null);
      effClientId = sbCtx?.clientId || null;
    }
    if (!effClientId) return out;

    const overridesMap = await loadClientCrmOverrides(effClientId);
    if (!(overridesMap instanceof Map) || overridesMap.size === 0) return out;

    const nowMs = nowDate instanceof Date && !Number.isNaN(nowDate.getTime()) ? nowDate.getTime() : Date.now();
    const MS_PER_DAY = 86400000;

    for (const [codeKey, row] of overridesMap.entries()) {
      if (!row) continue;
      const projectCode = String(row.project_code || codeKey || "").trim();
      const codeNorm = normalizeOverrideProjectCode(projectCode);
      const endClientName = String(row.end_client_name || "").trim();
      const jobName = String(row.job_name || "").trim();
      const jobLabel = [endClientName, jobName].filter(Boolean).join(" — ") || projectCode;
      const toolLabel = String(row.crm_tool || crmTool || "CRM").trim() || "CRM";

      const conflict = row.conflict_state && typeof row.conflict_state === "object" ? row.conflict_state : null;
      if (conflict?.kind) {
        let heading = `CRM override conflict — ${jobLabel}`;
        let detail = "";
        let metadataConflict = conflict;
        if (conflict.kind === "crm_marked_lost") {
          heading = `${toolLabel} status conflict — ${jobLabel}`;
          detail = `${toolLabel} updated this deal's status to "${conflict.crmStatus || "Lost/Excluded"}", but it was manually forced to Confirmed in Pulse.`;
        } else if (conflict.kind === "crm_removed" || conflict.kind === "crm_not_found") {
          const wasNeverMatched =
            conflict.kind === "crm_not_found" ||
            conflict.wasPresentAtOverride === false ||
            (conflict.wasPresentAtOverride === undefined &&
              row.stage_override &&
              !wasStageDealFoundAtOverride_(row.stage_override));
          if (wasNeverMatched) {
            heading = `No matching ${toolLabel} deal — ${jobLabel}`;
            detail = `No matching deal found in active ${toolLabel} data, but this job was manually forced to Confirmed in Pulse.`;
            metadataConflict = { ...conflict, wasPresentAtOverride: false };
          } else {
            heading = `${toolLabel} deal missing — ${jobLabel}`;
            detail = `This deal no longer appears in active ${toolLabel} data, but was manually forced to Confirmed in Pulse.`;
          }
        } else if (conflict.kind === "delete_blocked_actuals") {
          heading = `Confirmed job protected from deletion — ${jobLabel}`;
          detail = `${toolLabel} no longer includes this confirmed job, but Pulse kept it because it has linked accounting invoices or expenses.`;
        }
        out.conflict.push({
          alertType: "crm_override_conflict",
          alertKey: `crm_override_conflict|${clientName}|${codeNorm}|${conflict.kind}`,
          heading,
          detail,
          clientName,
          endClientName,
          jobName,
          projectCode,
          crmTool: toolLabel,
          metadata: {
            clientName,
            endClientName,
            jobName,
            projectCode,
            crmTool: toolLabel,
            tabName: "Confirmed",
            conflict: metadataConflict,
            forcedBy: conflict.forcedBy || row.stage_override?.forcedBy || "",
            note: conflict.note || row.stage_override?.note || "",
          },
        });
      }

      const supersededEvents = Array.isArray(row.superseded_events) ? row.superseded_events : [];
      for (const ev of supersededEvents) {
        if (!ev || !ev.id) continue;
        const fieldLabel = ev.fieldLabel || CRM_OVERRIDE_FIELD_LABELS[ev.fieldKey] || ev.fieldKey || "Field";
        const tabName = String(ev.tabName || "").toLowerCase() === "pipeline" ? "Pipeline" : "Confirmed";
        out.superseded.push({
          alertType: "crm_override_superseded",
          alertKey: `crm_override_superseded|${clientName}|${codeNorm}|${ev.id}`,
          heading: `${toolLabel} updated ${fieldLabel.toLowerCase()} — ${jobLabel}`,
          detail: `${toolLabel} changed ${fieldLabel} from "${ev.crmBaselineValue ?? ""}" to "${ev.newCrmValue ?? ""}", replacing the manual override ("${ev.forcedValue ?? ""}").`,
          clientName,
          endClientName,
          jobName,
          projectCode,
          crmTool: toolLabel,
          metadata: {
            clientName,
            endClientName,
            jobName,
            projectCode,
            crmTool: toolLabel,
            tabName,
            event: ev,
            forcedBy: ev.forcedBy || "",
            note: ev.note || "",
          },
        });
      }

      const fieldOverrides = row.field_overrides && typeof row.field_overrides === "object" ? row.field_overrides : {};
      const staleFields = [];
      for (const [fKey, ov] of Object.entries(fieldOverrides)) {
        if (!ov || typeof ov !== "object") continue;
        const graceMs = Date.parse(ov.graceEndsAt || "");
        if (Number.isFinite(graceMs) && graceMs <= nowMs) {
          const daysPast = Math.max(1, Math.floor((nowMs - graceMs) / MS_PER_DAY));
          staleFields.push({
            fieldKey: fKey,
            fieldLabel: CRM_OVERRIDE_FIELD_LABELS[fKey] || fKey,
            tabName: ov.tabName || "Confirmed",
            forcedValue: ov.forcedValue ?? "",
            crmBaselineValue: ov.crmBaselineValue ?? "",
            forcedBy: ov.forcedBy || "",
            forcedAt: ov.forcedAt || "",
            graceEndsAt: ov.graceEndsAt || "",
            daysOverdue: daysPast,
            note: ov.note || "",
          });
        }
      }

      let staleStage = null;
      const stageOv = row.stage_override && typeof row.stage_override === "object" ? row.stage_override : null;
      if (stageOv?.forcedStage) {
        const graceMs = Date.parse(stageOv.graceEndsAt || "");
        if (Number.isFinite(graceMs) && graceMs <= nowMs) {
          staleStage = {
            forcedStage: stageOv.forcedStage,
            crmBaselineStatus: stageOv.crmBaselineStatus || "",
            forcedBy: stageOv.forcedBy || "",
            forcedAt: stageOv.forcedAt || "",
            graceEndsAt: stageOv.graceEndsAt || "",
            daysOverdue: Math.max(1, Math.floor((nowMs - graceMs) / MS_PER_DAY)),
            note: stageOv.note || "",
          };
        }
      }

      if (staleFields.length > 0 || staleStage) {
        const summaryParts = [];
        if (staleStage) {
          summaryParts.push(`stage forced to ${staleStage.forcedStage === "confirmed" ? "Confirmed" : "Pipeline"}`);
        }
        if (staleFields.length > 0) {
          summaryParts.push(staleFields.map((sf) => sf.fieldLabel).join(", "));
        }
        const primaryTab = staleStage
          ? (staleStage.forcedStage === "confirmed" ? "Confirmed" : "Pipeline")
          : (staleFields[0]?.tabName || "Confirmed");
        out.stale.push({
          alertType: "crm_override_stale",
          alertKey: `crm_override_stale|${clientName}|${codeNorm}`,
          heading: `Manual CRM override overdue — ${jobLabel}`,
          detail: `${toolLabel} has not caught up after 14 days (${summaryParts.join("; ")}).`,
          clientName,
          endClientName,
          jobName,
          projectCode,
          crmTool: toolLabel,
          metadata: {
            clientName,
            endClientName,
            jobName,
            projectCode,
            crmTool: toolLabel,
            tabName: primaryTab,
            staleFields,
            staleStage,
            forcedBy: staleStage?.forcedBy || staleFields[0]?.forcedBy || "",
            note: staleStage?.note || staleFields[0]?.note || "",
          },
        });
      }
    }
  } catch (err) {
    console.warn(`[checkCrmOverrides_] Warning for ${clientName}:`, err?.message || err);
  }
  return out;
}


export async function checkRevenueMismatch_(clientName, clientSheetId, sharedData) {
  if (sharedData?.relationalBundle && Array.isArray(sharedData.relationalBundle.confirmedJobs)) {
    return checkRevenueMismatchFromEntities_(clientName, sharedData);
  }
  const alerts = [];
  try {
    const data = sharedData?.confirmedData || [];
    if (data.length < 2) return alerts;
    const today = sharedData?.now instanceof Date ? new Date(sharedData.now) : new Date(); today.setHours(0, 0, 0, 0);
    const fxIndex = buildAccountingInvoiceCurrencyIndex_(sharedData);
    const cnAllocIndex = buildCreditNoteAllocationIndex_(sharedData);
    const baseCurrency = resolveProactiveBaseCurrency_(sharedData);
    const TOLERANCE = 1.00;
    const hasVal = (v) => v !== "" && v !== null && v !== undefined && String(v).trim() !== "";

    let r = 1;
    while (r < data.length) {
      const row = data[r];
      const revenue = row[32];
      const rechargedRaw = row[17];
      const jobType = String(row[35] || "").toLowerCase();
      const startVal = row[37];
      const endVal = row[38];

      if ((!hasVal(revenue) && !hasVal(rechargedRaw)) || !startVal || !endVal) { r++; continue; }

      const feeBudget = Math.round(parseMoney_(revenue) * 100) / 100;
      const rechargedBudget = Math.round(parseMoney_(rechargedRaw) * 100) / 100;
      const billableBudget = Math.round((feeBudget + rechargedBudget) * 100) / 100;

      if (billableBudget <= 0) {
        const jobRows0 = collectJobRows_(data, r);
        let totalInvoiced0 = 0;
        let rechargedInvoiced0 = 0;
        let actualTotalInvoiced0 = 0;
        let actualRechargedInvoiced0 = 0;
        let manualPlaceholderCount0 = 0;
        let manualPlaceholderTotal0 = 0;
        let manualPlaceholderRecharged0 = 0;
        let autoPlaceholderCount0 = 0;
        let autoPlaceholderTotal0 = 0;
        for (let jr0 = 0; jr0 < jobRows0.length; jr0++) {
          const bd0 = sumInvSlotBreakdown_(jobRows0[jr0].row);
          totalInvoiced0 += bd0.total;
          rechargedInvoiced0 += bd0.rechargedTotal;
          actualTotalInvoiced0 += bd0.actualTotal;
          actualRechargedInvoiced0 += bd0.actualRechargedTotal;
          manualPlaceholderCount0 += bd0.manualPlaceholderCount;
          manualPlaceholderTotal0 += bd0.manualPlaceholderTotal;
          manualPlaceholderRecharged0 += bd0.manualPlaceholderRecharged;
          autoPlaceholderCount0 += bd0.autoPlaceholderCount;
          autoPlaceholderTotal0 += bd0.autoPlaceholderTotal;
        }
        totalInvoiced0 = Math.round(totalInvoiced0 * 100) / 100;
        rechargedInvoiced0 = Math.round(rechargedInvoiced0 * 100) / 100;
        const feeInvoiced0 = Math.round((totalInvoiced0 - rechargedInvoiced0) * 100) / 100;
        actualTotalInvoiced0 = Math.round(actualTotalInvoiced0 * 100) / 100;
        actualRechargedInvoiced0 = Math.round(actualRechargedInvoiced0 * 100) / 100;
        const actualFeeInvoiced0 = Math.round((actualTotalInvoiced0 - actualRechargedInvoiced0) * 100) / 100;
        manualPlaceholderTotal0 = Math.round(manualPlaceholderTotal0 * 100) / 100;
        manualPlaceholderRecharged0 = Math.round(manualPlaceholderRecharged0 * 100) / 100;
        const manualPlaceholderFee0 = Math.round((manualPlaceholderTotal0 - manualPlaceholderRecharged0) * 100) / 100;
        autoPlaceholderTotal0 = Math.round(autoPlaceholderTotal0 * 100) / 100;
        if (totalInvoiced0 > 0) {
          const jobClient0 = String(row[0] || "").trim();
          const jobName0 = String(row[1] || "").trim();
          const projectCode0 = String(row[2] || "").trim();
          const stableKey0 = buildStableJobKey_(jobClient0, jobName0, projectCode0, startVal, endVal);
          const matchedRelJob0 =
            sharedData?.confirmedJobsByRow instanceof Map ? sharedData.confirmedJobsByRow.get(r + 1) : null;
          const jobUuid0 = matchedRelJob0?.id || null;
          const isRet0 = jobType.includes("retainer");
          const isVarRet0 = isVariableRetainerRow(row);
          const jobTypeLabel0 = isRet0 ? "Retainer" : "Project";
          alerts.push({
            alertType: "revenue_mismatch",
            alertKey: `revenue_mismatch|${clientName}|${jobClient0}|${jobName0}${projectCode0 ? `|${projectCode0}` : ""}|rev:0.00|inv:${totalInvoiced0.toFixed(2)}`,
            legacyAlertKey: `revenue_mismatch|${clientName}|${jobClient0}|${jobName0}${projectCode0 ? `|${projectCode0}` : ""}`,
            stableJobKey: stableKey0,
            ...(jobUuid0 ? { jobUuid: jobUuid0 } : {}),
            rechargedOnlyMismatch: false,
            heading: "Revenue / total invoiced mismatch",
            detail: `${jobClient0} | ${jobName0}${projectCode0 ? ` [${projectCode0}]` : ""}: revenue = £0.00 but total invoiced (incl. placeholders) = £${totalInvoiced0.toFixed(2)} - job revenue appears to be missing or not yet set.`,
            jobName: jobName0, endClientName: jobClient0, projectCode: projectCode0, confirmedRow: r + 1,
            jobType: jobTypeLabel0, isRetainer: isRet0, ...(isVarRet0 ? { isVariableRetainer: true } : {}),
            recognitionSource: "job_budget", recognisedRevenue: "0.00",
            endDate: endVal ? toSheetDateFormat(endVal) : "",
            revenue: "0.00", feeRevenue: "0.00", rechargedExpenses: "0.00", billableBudget: "0.00",
            totalInvoiced: totalInvoiced0.toFixed(2), feeInvoiced: feeInvoiced0.toFixed(2), rechargedInvoiced: rechargedInvoiced0.toFixed(2),
            manualPlaceholderCount: manualPlaceholderCount0,
            manualPlaceholderTotal: manualPlaceholderTotal0.toFixed(2),
            manualPlaceholderFee: manualPlaceholderFee0.toFixed(2),
            manualPlaceholderRecharged: manualPlaceholderRecharged0.toFixed(2),
            autoPlaceholderCount: autoPlaceholderCount0,
            autoPlaceholderTotal: autoPlaceholderTotal0.toFixed(2),
            actualTotalInvoiced: actualTotalInvoiced0.toFixed(2),
            actualFeeInvoiced: actualFeeInvoiced0.toFixed(2),
            actualRechargedInvoiced: actualRechargedInvoiced0.toFixed(2),
            diff: totalInvoiced0.toFixed(2), rechargedDiff: rechargedInvoiced0.toFixed(2),
            metadata: {
              jobClient: jobClient0, endClientName: jobClient0, jobName: jobName0, projectCode: projectCode0, confirmedRow: r + 1,
              ...(jobUuid0 ? { jobUuid: jobUuid0 } : {}),
              jobType: jobTypeLabel0, isRetainer: isRet0, ...(isVarRet0 ? { isVariableRetainer: true } : {}),
              recognitionSource: "job_budget", recognisedRevenue: "0.00",
            },
          });
        }
        r += jobRows0.length;
        continue;
      }

      const startDate = parseConfirmedDate_(startVal);
      if (startDate && startDate > today) { r += collectJobRows_(data, r).length; continue; }

      const jobClient = String(row[0] || "").trim();
      const jobName = String(row[1] || "").trim();
      const projectCode = String(row[2] || "").trim();
      if (!jobName) { r++; continue; }

      const isRetainer = jobType.includes("retainer");
      const isFixedRetainer = isFixedScheduleRetainer(row);
      const jobRows = collectJobRows_(data, r);

      let mismatch = false, detail = "", mismatchTotalInvoiced = 0, mismatchFeeInvoiced = 0, mismatchRechargedInvoiced = 0;
      let mismatchActualTotalInvoiced = 0, mismatchActualFeeInvoiced = 0, mismatchActualRechargedInvoiced = 0;
      let mismatchManualPhCount = 0, mismatchManualPhTotal = 0, mismatchManualPhFee = 0, mismatchManualPhRecharged = 0;
      let mismatchAutoPhCount = 0, mismatchAutoPhTotal = 0;
      let billableDiff = 0, rechargedDiff = 0;

      if (!isFixedRetainer) {
        let totalInvoiced = 0;
        let rechargedInvoiced = 0;
        let actualTotalInvoiced = 0;
        let actualRechargedInvoiced = 0;
        let manualPlaceholderCount = 0;
        let manualPlaceholderTotal = 0;
        let manualPlaceholderRecharged = 0;
        let autoPlaceholderCount = 0;
        let autoPlaceholderTotal = 0;
        for (let jr = 0; jr < jobRows.length; jr++) {
          const bd = sumInvSlotBreakdown_(jobRows[jr].row);
          totalInvoiced += bd.total;
          rechargedInvoiced += bd.rechargedTotal;
          actualTotalInvoiced += bd.actualTotal;
          actualRechargedInvoiced += bd.actualRechargedTotal;
          manualPlaceholderCount += bd.manualPlaceholderCount;
          manualPlaceholderTotal += bd.manualPlaceholderTotal;
          manualPlaceholderRecharged += bd.manualPlaceholderRecharged;
          autoPlaceholderCount += bd.autoPlaceholderCount;
          autoPlaceholderTotal += bd.autoPlaceholderTotal;
        }
        totalInvoiced = Math.round(totalInvoiced * 100) / 100;
        rechargedInvoiced = Math.round(rechargedInvoiced * 100) / 100;
        const feeInvoiced = Math.round((totalInvoiced - rechargedInvoiced) * 100) / 100;
        actualTotalInvoiced = Math.round(actualTotalInvoiced * 100) / 100;
        actualRechargedInvoiced = Math.round(actualRechargedInvoiced * 100) / 100;
        const actualFeeInvoiced = Math.round((actualTotalInvoiced - actualRechargedInvoiced) * 100) / 100;
        manualPlaceholderTotal = Math.round(manualPlaceholderTotal * 100) / 100;
        manualPlaceholderRecharged = Math.round(manualPlaceholderRecharged * 100) / 100;
        const manualPlaceholderFee = Math.round((manualPlaceholderTotal - manualPlaceholderRecharged) * 100) / 100;
        autoPlaceholderTotal = Math.round(autoPlaceholderTotal * 100) / 100;
        if (totalInvoiced === 0) { r += jobRows.length; continue; }

        billableDiff = Math.round((totalInvoiced - billableBudget) * 100) / 100;
        rechargedDiff = Math.round((rechargedInvoiced - rechargedBudget) * 100) / 100;
        const allSheetSlots = isRetainer ? jobRows.flatMap((jr) => extractSheetRowInvoiceSlotsForFx_(jr.row)) : [];
        const isFxRetainer = isRetainer && hasForeignCurrencyRetainerInvoice_(allSheetSlots, jobClient, fxIndex, baseCurrency);
        const billableTol = isFxRetainer
          ? Math.max(TOLERANCE, Math.round(billableBudget * FX_RETAINER_TOLERANCE_PCT * 100) / 100)
          : TOLERANCE;
        if (Math.abs(billableDiff) > billableTol || Math.abs(rechargedDiff) > TOLERANCE) {
          mismatch = true;
          mismatchTotalInvoiced = totalInvoiced;
          mismatchFeeInvoiced = feeInvoiced;
          mismatchRechargedInvoiced = rechargedInvoiced;
          mismatchActualTotalInvoiced = actualTotalInvoiced;
          mismatchActualFeeInvoiced = actualFeeInvoiced;
          mismatchActualRechargedInvoiced = actualRechargedInvoiced;
          mismatchManualPhCount = manualPlaceholderCount;
          mismatchManualPhTotal = manualPlaceholderTotal;
          mismatchManualPhFee = manualPlaceholderFee;
          mismatchManualPhRecharged = manualPlaceholderRecharged;
          mismatchAutoPhCount = autoPlaceholderCount;
          mismatchAutoPhTotal = autoPlaceholderTotal;
          if (Math.abs(billableDiff) > billableTol) {
            const budgetDesc = rechargedBudget > 0
              ? `billable budget = £${billableBudget.toFixed(2)} (£${feeBudget.toFixed(2)} fee + £${rechargedBudget.toFixed(2)} recharged)`
              : `revenue = £${billableBudget.toFixed(2)}`;
            const invDesc = (rechargedInvoiced > 0 || rechargedBudget > 0)
              ? `total invoiced (incl. placeholders) = £${totalInvoiced.toFixed(2)} (£${feeInvoiced.toFixed(2)} fee + £${rechargedInvoiced.toFixed(2)} recharged)`
              : `total invoiced (incl. placeholders) = £${totalInvoiced.toFixed(2)}`;
            detail = `${jobClient} | ${jobName}${projectCode ? ` [${projectCode}]` : ""}: ${budgetDesc}, ${invDesc} - difference of £${Math.abs(billableDiff).toFixed(2)}`;
          } else {
            detail = `${jobClient} | ${jobName}${projectCode ? ` [${projectCode}]` : ""}: total invoiced (£${totalInvoiced.toFixed(2)}) matches billable budget (£${billableBudget.toFixed(2)}), but invoiced recharged expenses (£${rechargedInvoiced.toFixed(2)}) do not match job recharged expenses (£${rechargedBudget.toFixed(2)}) - difference of £${Math.abs(rechargedDiff).toFixed(2)}`;
          }
        }
      }
      // Fixed retainers: check job-level recharged mismatches and period-level over-billing.
      if (isFixedRetainer) {
        let allTotalInv = 0, allRechInv = 0, allActualTotal = 0, allActualRech = 0;
        let allManCnt = 0, allManTotal = 0, allManFee = 0, allManRech = 0, allAutoCnt = 0, allAutoTotal = 0;
        for (let jr = 0; jr < jobRows.length; jr++) {
          const bdJ = sumInvSlotBreakdown_(jobRows[jr].row);
          allTotalInv += bdJ.total;
          allRechInv += bdJ.rechargedTotal;
          allActualTotal += bdJ.actualTotal;
          allActualRech += bdJ.actualRechargedTotal;
          allManCnt += bdJ.manualPlaceholderCount;
          allManTotal += bdJ.manualPlaceholderTotal;
          allManFee += bdJ.manualPlaceholderFeeTotal;
          allManRech += bdJ.manualPlaceholderRecharged;
          allAutoCnt += bdJ.autoPlaceholderCount;
          allAutoTotal += bdJ.autoPlaceholderTotal;
        }
        allTotalInv = Math.round(allTotalInv * 100) / 100;
        allRechInv = Math.round(allRechInv * 100) / 100;
        const allFeeInv = Math.round((allTotalInv - allRechInv) * 100) / 100;
        const rechDiffRet = Math.round((allRechInv - rechargedBudget) * 100) / 100;
        const stableKeyRet = buildStableJobKey_(jobClient, jobName, projectCode, startVal, endVal);
        const matchedRelJobRet = sharedData?.confirmedJobsByRow instanceof Map ? sharedData.confirmedJobsByRow.get(r + 1) : null;
        if ((rechargedBudget > 0.01 || allRechInv > 0.01) && Math.abs(rechDiffRet) > TOLERANCE) {
          alerts.push({
            alertType: "revenue_mismatch",
            alertKey: `revenue_mismatch|${clientName}|${jobClient}|${jobName}${projectCode ? `|${projectCode}` : ""}|rech:${rechargedBudget.toFixed(2)}|rechInv:${allRechInv.toFixed(2)}`,
            legacyAlertKey: `revenue_mismatch|${clientName}|${jobClient}|${jobName}${projectCode ? `|${projectCode}` : ""}`,
            stableJobKey: stableKeyRet,
            ...(matchedRelJobRet?.id ? { jobUuid: matchedRelJobRet.id } : {}),
            rechargedOnlyMismatch: true,
            heading: "Revenue / recharged expenses mismatch",
            detail: `${jobClient} | ${jobName}${projectCode ? ` [${projectCode}]` : ""}: invoiced recharged expenses (£${allRechInv.toFixed(2)}) do not match job recharged expenses (£${rechargedBudget.toFixed(2)}) - difference of £${Math.abs(rechDiffRet).toFixed(2)}`,
            jobName, endClientName: jobClient, projectCode, confirmedRow: r + 1,
            jobType: "Retainer", isRetainer: true, recognitionSource: "job_budget", recognisedRevenue: feeBudget.toFixed(2),
            endDate: endVal ? toSheetDateFormat(endVal) : "",
            revenue: billableBudget.toFixed(2), feeRevenue: feeBudget.toFixed(2), rechargedExpenses: rechargedBudget.toFixed(2), billableBudget: billableBudget.toFixed(2),
            totalInvoiced: allTotalInv.toFixed(2), feeInvoiced: allFeeInv.toFixed(2), rechargedInvoiced: allRechInv.toFixed(2),
            manualPlaceholderCount: allManCnt, manualPlaceholderTotal: (Math.round(allManTotal * 100) / 100).toFixed(2),
            manualPlaceholderFee: (Math.round(allManFee * 100) / 100).toFixed(2), manualPlaceholderRecharged: (Math.round(allManRech * 100) / 100).toFixed(2),
            autoPlaceholderCount: allAutoCnt, autoPlaceholderTotal: (Math.round(allAutoTotal * 100) / 100).toFixed(2),
            actualTotalInvoiced: (Math.round(allActualTotal * 100) / 100).toFixed(2),
            actualFeeInvoiced: (Math.round((allActualTotal - allActualRech) * 100) / 100).toFixed(2),
            actualRechargedInvoiced: (Math.round(allActualRech * 100) / 100).toFixed(2),
            diff: Math.abs(rechDiffRet).toFixed(2), rechargedDiff: Math.abs(rechDiffRet).toFixed(2),
            metadata: {
              jobClient, endClientName: jobClient, jobName, projectCode, confirmedRow: r + 1,
              ...(matchedRelJobRet?.id ? { jobUuid: matchedRelJobRet.id } : {}),
              jobType: "Retainer", isRetainer: true, recognitionSource: "job_budget", recognisedRevenue: feeBudget.toFixed(2),
            },
          });
        }

        const childRows = jobRows.filter((jr) => !jr.isParent);
        if (startDate && childRows.length > 0) {
          const endIsNoEndRet = !endVal || isNoEndDateSentinel(endVal);
          const jobEndDateRet = !endIsNoEndRet ? parseConfirmedDate_(endVal) : null;
          const jobEndFiniteRet = Boolean(jobEndDateRet && jobEndDateRet.getFullYear() < 2035);
          const effectiveBuckets = resolveEffectiveFixedRetainerChildBuckets_(
            childRows.map((cr, idx) => ({
              rowOffset: idx + 1,
              sheetRow: cr.sheetRow,
              row: cr.row,
              invoices: extractSheetRowInvoiceSlotsForFx_(cr.row),
            })),
            jobClient,
            cnAllocIndex
          );
          const lineItemsIndex = buildAccountingInvoiceLineItemsIndex_(sharedData);
          const scheduleLegacy = resolveFixedRetainerChildSchedule_({
            effectiveBuckets,
            feeBudget,
            startDate,
            endDate: jobEndDateRet,
            jobEndFinite: jobEndFiniteRet,
            seriesInterval: 1,
            retainerDurMode: sharedData?.retainerDurationMode || "Raw date rounding",
            customerName: jobClient,
            lineItemsIndex,
            periodRevenueOverridesByRow: sharedData?.periodRevenueOverridesByRow || null,
          });
          for (const entryLeg of scheduleLegacy.entries) {
            const {
              ci,
              cb: cr,
              expectedMult: mult,
              periodStartDate,
              endMonthDate,
              periodYm,
              periodLabel,
              mixedLines,
              primaryInv,
            } = entryLeg;
            if (jobEndFiniteRet && periodStartDate > jobEndDateRet) continue;
            const ovRev = sharedData?.periodRevenueOverridesByRow?.[cr.sheetRow];
            const expectedAmt = typeof ovRev === "number" && Number.isFinite(ovRev) && ovRev >= 0 ? ovRev : feeBudget * mult;
            const cbBd = sumSheetSlotListBreakdown_(cr.invoices);
            const periodSlots = cr.invoices;
            if (isFutureOrUnstartedDraftRetainerPeriod_(periodStartDate, periodSlots, today)) continue;
            const isFxPeriod = hasForeignCurrencyRetainerInvoice_(periodSlots, jobClient, fxIndex, baseCurrency);
            const periodTolerance = isFxPeriod
              ? Math.max(TOLERANCE, Math.round(expectedAmt * FX_RETAINER_TOLERANCE_PCT * 100) / 100)
              : TOLERANCE;
            if (cbBd.feeTotal - expectedAmt > periodTolerance && cbBd.actualFeeTotal > 0.005) {
              const recSnap = computeFixedRetainerPeriodRecognitionSnapshot_({
                periodInvoices: periodSlots,
                periodExpenses: extractSheetRowExpensesForRec_(cr.row),
                baseMonthlyRevenue: feeBudget,
                baseMonthlyDirectCosts: parseMoney_(row[33]),
                rowInterval: mult,
              });
              const overDiff = Math.round((cbBd.feeTotal - expectedAmt) * 100) / 100;
              const periodStableKey = `${stableKeyRet}|period:${periodYm}`;
              const endStr = `${endMonthDate.getDate()}-${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][endMonthDate.getMonth()]}-${String(endMonthDate.getFullYear()).slice(-2)}`;
              const isMixed = Boolean(mixedLines?.isMixedRetainerInvoice);
              const heading = isMixed
                ? "Retainer invoice includes extra ad-hoc items"
                : "Retainer period revenue / invoiced mismatch";
              const detailSuffix = isMixed
                ? ` (invoice ${primaryInv?.invoiceRef || ""} splits into £${mixedLines.retainerTotal.toFixed(2)} retainer + £${mixedLines.extraTotal.toFixed(2)} extra ad-hoc items)`
                : (scheduleLegacy.scheduleOverflow ? ` — billing schedule overflows contract by ${scheduleLegacy.overflowMonths} month${scheduleLegacy.overflowMonths === 1 ? "" : "s"}` : "");
              alerts.push({
                alertType: "revenue_mismatch",
                alertKey: `revenue_mismatch|${clientName}|${jobClient}|${jobName}${projectCode ? `|${projectCode}` : ""}|period:${periodYm}|rev:${expectedAmt.toFixed(2)}|inv:${cbBd.feeTotal.toFixed(2)}`,
                legacyAlertKey: `revenue_mismatch|${clientName}|${jobClient}|${jobName}${projectCode ? `|${projectCode}` : ""}|period:${periodYm}`,
                stableJobKey: periodStableKey,
                ...(matchedRelJobRet?.id ? { jobUuid: matchedRelJobRet.id } : {}),
                jobType: "Retainer", isRetainer: true, isFixedRetainerPeriod: true, ...recSnap, periodIndex: ci, rowOffset: ci + 1, periodYm, periodLabel,
                ...(isMixed ? { mixedRetainerSplit: mixedLines } : {}),
                primaryInvoiceRef: primaryInv?.invoiceRef || "",
                scheduleOverflow: scheduleLegacy.scheduleOverflow,
                overflowMonths: scheduleLegacy.overflowMonths,
                shiftedPeriodsCount: scheduleLegacy.shiftedPeriodsCount,
                contractMonths: scheduleLegacy.contractMonths,
                totalRecognizedMonths: scheduleLegacy.totalRecognizedMonths,
                rechargedOnlyMismatch: false,
                heading,
                detail: `${jobClient} | ${jobName}${projectCode ? ` [${projectCode}]` : ""} (${periodLabel}): expected period fee = £${expectedAmt.toFixed(2)}, invoiced fee = £${cbBd.feeTotal.toFixed(2)} - over-billed by £${overDiff.toFixed(2)}${detailSuffix}`,
                jobName, endClientName: jobClient, projectCode, confirmedRow: cr.sheetRow, endDate: endStr,
                revenue: expectedAmt.toFixed(2), feeRevenue: expectedAmt.toFixed(2), rechargedExpenses: "0.00", billableBudget: expectedAmt.toFixed(2),
                totalInvoiced: cbBd.feeTotal.toFixed(2), feeInvoiced: cbBd.feeTotal.toFixed(2), rechargedInvoiced: "0.00",
                manualPlaceholderCount: cbBd.manualPlaceholderCount, manualPlaceholderTotal: cbBd.manualPlaceholderTotal.toFixed(2),
                manualPlaceholderFee: cbBd.manualPlaceholderFeeTotal.toFixed(2), manualPlaceholderRecharged: cbBd.manualPlaceholderRecharged.toFixed(2),
                autoPlaceholderCount: cbBd.autoPlaceholderCount, autoPlaceholderTotal: cbBd.autoPlaceholderTotal.toFixed(2),
                actualTotalInvoiced: cbBd.actualFeeTotal.toFixed(2), actualFeeInvoiced: cbBd.actualFeeTotal.toFixed(2), actualRechargedInvoiced: "0.00",
                diff: overDiff.toFixed(2), rechargedDiff: "0.00",
                metadata: {
                  jobClient, endClientName: jobClient, jobName, projectCode, confirmedRow: cr.sheetRow,
                  ...(matchedRelJobRet?.id ? { jobUuid: matchedRelJobRet.id } : {}),
                  jobType: "Retainer", isRetainer: true, isFixedRetainerPeriod: true, ...recSnap, periodIndex: ci, rowOffset: ci + 1, periodYm, periodLabel,
                  ...(isMixed ? { mixedRetainerSplit: mixedLines } : {}),
                  primaryInvoiceRef: primaryInv?.invoiceRef || "",
                  scheduleOverflow: scheduleLegacy.scheduleOverflow,
                  overflowMonths: scheduleLegacy.overflowMonths,
                  shiftedPeriodsCount: scheduleLegacy.shiftedPeriodsCount,
                  contractMonths: scheduleLegacy.contractMonths,
                  totalRecognizedMonths: scheduleLegacy.totalRecognizedMonths,
                  endDate: endStr, revenue: expectedAmt.toFixed(2), feeRevenue: expectedAmt.toFixed(2), billableBudget: expectedAmt.toFixed(2),
                  totalInvoiced: cbBd.feeTotal.toFixed(2), feeInvoiced: cbBd.feeTotal.toFixed(2), diff: overDiff.toFixed(2), stableJobKey: periodStableKey,
                },
              });
            }
          }
        }
        r += jobRows.length;
        continue;
      }

      if (mismatch) {
        const baseAlertKey = `revenue_mismatch|${clientName}|${jobClient}|${jobName}${projectCode ? `|${projectCode}` : ""}|rev:${billableBudget.toFixed(2)}|inv:${mismatchTotalInvoiced.toFixed(2)}`;
        const allSheetSlotsM = isRetainer ? jobRows.flatMap((jr) => extractSheetRowInvoiceSlotsForFx_(jr.row)) : [];
        const isFxRetM = isRetainer && hasForeignCurrencyRetainerInvoice_(allSheetSlotsM, jobClient, fxIndex, baseCurrency);
        const effBillableTol = isFxRetM
          ? Math.max(TOLERANCE, Math.round(billableBudget * FX_RETAINER_TOLERANCE_PCT * 100) / 100)
          : TOLERANCE;
        const isRechOnly = Math.abs(billableDiff) <= effBillableTol && Math.abs(rechargedDiff) > TOLERANCE;
        const alertKey = isRechOnly
          ? `${baseAlertKey}|rech:${rechargedBudget.toFixed(2)}|rechInv:${mismatchRechargedInvoiced.toFixed(2)}`
          : baseAlertKey;
        const reportedDiff = Math.abs(billableDiff) > effBillableTol ? Math.abs(billableDiff) : Math.abs(rechargedDiff);
        const stableKey = buildStableJobKey_(jobClient, jobName, projectCode, startVal, endVal);
        const matchedRelJob =
          sharedData?.confirmedJobsByRow instanceof Map ? sharedData.confirmedJobsByRow.get(r + 1) : null;
        const jobUuid = matchedRelJob?.id || null;
        const isVarRetM = isVariableRetainerRow(row);
        const jobTypeLabelM = isRetainer ? "Retainer" : "Project";
        alerts.push({
          alertType: "revenue_mismatch",
          alertKey,
          legacyAlertKey: `revenue_mismatch|${clientName}|${jobClient}|${jobName}${projectCode ? `|${projectCode}` : ""}`,
          stableJobKey: stableKey,
          ...(jobUuid ? { jobUuid } : {}),
          rechargedOnlyMismatch: isRechOnly,
          heading: "Revenue / total invoiced mismatch", detail, jobName, endClientName: jobClient, projectCode, confirmedRow: r + 1,
          jobType: jobTypeLabelM, isRetainer, ...(isVarRetM ? { isVariableRetainer: true } : {}),
          recognitionSource: "job_budget", recognisedRevenue: feeBudget.toFixed(2),
          endDate: endVal ? toSheetDateFormat(endVal) : "",
          revenue: billableBudget.toFixed(2),
          feeRevenue: feeBudget.toFixed(2),
          rechargedExpenses: rechargedBudget.toFixed(2),
          billableBudget: billableBudget.toFixed(2),
          totalInvoiced: mismatchTotalInvoiced.toFixed(2),
          feeInvoiced: mismatchFeeInvoiced.toFixed(2),
          rechargedInvoiced: mismatchRechargedInvoiced.toFixed(2),
          manualPlaceholderCount: mismatchManualPhCount,
          manualPlaceholderTotal: mismatchManualPhTotal.toFixed(2),
          manualPlaceholderFee: mismatchManualPhFee.toFixed(2),
          manualPlaceholderRecharged: mismatchManualPhRecharged.toFixed(2),
          autoPlaceholderCount: mismatchAutoPhCount,
          autoPlaceholderTotal: mismatchAutoPhTotal.toFixed(2),
          actualTotalInvoiced: mismatchActualTotalInvoiced.toFixed(2),
          actualFeeInvoiced: mismatchActualFeeInvoiced.toFixed(2),
          actualRechargedInvoiced: mismatchActualRechargedInvoiced.toFixed(2),
          diff: reportedDiff.toFixed(2),
          rechargedDiff: Math.abs(rechargedDiff).toFixed(2),
          metadata: {
            jobClient, endClientName: jobClient, jobName, projectCode, confirmedRow: r + 1,
            ...(jobUuid ? { jobUuid } : {}),
            jobType: jobTypeLabelM, isRetainer, ...(isVarRetM ? { isVariableRetainer: true } : {}),
            recognitionSource: "job_budget", recognisedRevenue: feeBudget.toFixed(2),
          },
        });
      }
      r += jobRows.length;
    }
  } catch (e) { }
  return alerts;
}


export async function checkDirectCostsMismatch_(clientName, clientSheetId, sharedData) {
  if (sharedData?.relationalBundle && Array.isArray(sharedData.relationalBundle.confirmedJobs)) {
    return checkDirectCostsMismatchFromEntities_(clientName, sharedData);
  }
  const alerts = [];
  const tabName = "Confirmed";
  const startRow = 2;
  try {
    const rawConf = sharedData?.confirmedDataWide || sharedData?.confirmedData || [];
    const data = rawConf.length > 0 ? rawConf.slice(startRow - 1) : [];
    if (data.length === 0) return alerts;

    const today = new Date(); today.setHours(0, 0, 0, 0);
    const TOLERANCE = 1.00;
    let r = 0;
    while (r < data.length) {
      const row = data[r];
      const revenue = row[32];
      const directCosts = row[33];
      const jobType = String(row[35] || "").toLowerCase();
      const startVal = row[37];
      const endVal = row[38];

      if (!revenue || !startVal || !endVal) { r++; continue; }

      const directCostsAmt = parseFloat(String(directCosts || "0").replace(/[£$€,\s]/g, "")) || 0;
      if (directCostsAmt <= 0) {
        const skipRows = collectJobRows_(data, r);
        r += skipRows.length;
        continue;
      }

      const startDate = parseConfirmedDate_(startVal);
      if (startDate && startDate > today) { r++; continue; }

      const revenueAmt = parseFloat(String(revenue).replace(/[£$€,\s]/g, "")) || 0;
      const jobClient = String(row[0] || "").trim();
      const jobName = String(row[1] || "").trim();
      const projectCode = String(row[2] || "").trim();
      if (!jobName) { r++; continue; }

      const isRetainer = jobType.includes("retainer");
      const isFixedRetainer = isFixedScheduleRetainer(row);
      const jobRows = collectJobRows_(data, r);
      const sheetRow = startRow + r;

      let mismatch = false, detail = "", mismatchExpTotal = 0;

      if (!isFixedRetainer) {
        let totalExpenses = 0;
        for (let jr = 0; jr < jobRows.length; jr++) totalExpenses += sumExpSlotAmounts_(jobRows[jr].row);
        if (totalExpenses === 0) { r += jobRows.length; continue; }

        const diff = Math.abs(totalExpenses - directCostsAmt);
        if (diff > TOLERANCE) {
          mismatch = true;
          mismatchExpTotal = totalExpenses;
          detail = `${jobClient} | ${jobName}${projectCode ? ` [${projectCode}]` : ""} [${tabName} jobs]: direct cost budget = £${directCostsAmt.toFixed(2)}, total expenses (incl. placeholders) = £${totalExpenses.toFixed(2)} - difference of £${diff.toFixed(2)}`;
        }
      } else {
        const childRows = jobRows.filter(jr => !jr.isParent);
        if (childRows.length === 0) {
          const parentExp = sumExpSlotAmounts_(row);
          if (parentExp === 0) { r += jobRows.length; continue; }
          const diffA = Math.abs(parentExp - directCostsAmt);
          if (diffA > TOLERANCE) {
            mismatch = true;
            mismatchExpTotal = parentExp;
            detail = `${jobClient} | ${jobName} [retainer] [${tabName} jobs]: direct cost budget = £${directCostsAmt.toFixed(2)}, total expenses = £${parentExp.toFixed(2)} - difference of £${diffA.toFixed(2)}`;
          }
        } else {
          for (let ci = 0; ci < childRows.length; ci++) {
            const cr = childRows[ci];
            const childExp = sumExpSlotAmounts_(cr.row);
            if (childExp === 0) continue;
            const mult = detectPeriodMultiplier_(cr.row, revenueAmt);
            const childSheetRow = cr.sheetRow + startRow - 1;
            const ovAmt = sharedData?.periodDirectCostOverridesByRow?.[childSheetRow];
            const expectedForRow =
              typeof ovAmt === "number" && Number.isFinite(ovAmt) && ovAmt >= 0
                ? ovAmt
                : directCostsAmt * mult;
            const diffC = Math.abs(childExp - expectedForRow);
            if (diffC > TOLERANCE) {
              const recSnap = computeFixedRetainerPeriodRecognitionSnapshot_({
                periodInvoices: extractSheetRowInvoiceSlotsForFx_(cr.row),
                periodExpenses: extractSheetRowExpensesForRec_(cr.row),
                baseMonthlyRevenue: revenueAmt,
                baseMonthlyDirectCosts: directCostsAmt,
                rowInterval: mult,
              });
              const txId = String(cr.row[81] || "").trim();
              const expDate = String(cr.row[78] || "").trim();
              const suffix = txId || expDate || `child-${ci}`;

              alerts.push({
                alertType: "direct_costs_mismatch",
                alertKey: `direct_costs_mismatch|${clientName}|${jobClient}|${jobName}|${tabName}|${suffix}${projectCode ? `|${projectCode}` : ""}|exp:${childExp.toFixed(2)}|expected:${expectedForRow.toFixed(2)}`,
                legacyAlertKey: `direct_costs_mismatch|${clientName}|${jobClient}|${jobName}|${tabName}|${suffix}${projectCode ? `|${projectCode}` : ""}`,
                heading: "Direct costs / total expenses mismatch",
                detail: `${jobClient} | ${jobName}${projectCode ? ` [${projectCode}]` : ""} [retainer] [${tabName} jobs]: £${childExp.toFixed(2)} expenses, expected £${expectedForRow.toFixed(2)} (${mult}× monthly budget of £${directCostsAmt.toFixed(2)}) - diff £${diffC.toFixed(2)}`,
                jobName, endClientName: jobClient, projectCode, confirmedRow: childSheetRow,
                jobType: "Retainer", isRetainer: true, isFixedRetainerPeriod: true, ...recSnap, tab: tabName,
                endDate: endVal ? toSheetDateFormat(endVal) : "",
                childExp: childExp.toFixed(2), expectedForRow: expectedForRow.toFixed(2), directCosts: directCostsAmt.toFixed(2),
              });
            }
          }
        }
      }

      if (mismatch) {
        const isVarRetDc = isVariableRetainerRow(row);
        const jobTypeLabelDc = isRetainer ? "Retainer" : "Project";
        alerts.push({
          alertType: "direct_costs_mismatch",
          alertKey: `direct_costs_mismatch|${clientName}|${jobClient}|${jobName}|${tabName}${projectCode ? `|${projectCode}` : ""}|budget:${directCostsAmt.toFixed(2)}|exp:${mismatchExpTotal.toFixed(2)}`,
          legacyAlertKey: `direct_costs_mismatch|${clientName}|${jobClient}|${jobName}|${tabName}${projectCode ? `|${projectCode}` : ""}`,
          heading: "Direct costs / total expenses mismatch", detail, jobName, endClientName: jobClient, projectCode, confirmedRow: sheetRow,
          jobType: jobTypeLabelDc, isRetainer, ...(isVarRetDc ? { isVariableRetainer: true } : {}),
          recognitionSource: "job_budget", recognisedDirectCosts: directCostsAmt.toFixed(2), tab: tabName,
          endDate: endVal ? toSheetDateFormat(endVal) : "",
          directCosts: directCostsAmt.toFixed(2), totalExpenses: mismatchExpTotal.toFixed(2), diff: Math.abs(mismatchExpTotal - directCostsAmt).toFixed(2),
        });
      }
      r += jobRows.length;
    }
  } catch (e) { }
  return alerts;
}


export async function checkPipelineConfirmedOverlap_(clientName, clientSheetId, sharedData) {
  if (sharedData?.relationalBundle && Array.isArray(sharedData.relationalBundle.confirmedJobs)) {
    return checkPipelineConfirmedOverlapFromEntities_(clientName, sharedData);
  }
  const alerts = [];
  try {
    const confData = sharedData?.confirmedData || [];
    const pipeData = sharedData?.pipelineData || [];
    if (confData.length < 2 || pipeData.length < 2) return alerts;

    const pipeByCode = {}, pipeByJob = {};
    for (let p = 1; p < pipeData.length; p++) {
      const pr = pipeData[p];
      const pClient = String(pr[0] || "").trim();
      const pJob = String(pr[1] || "").trim();
      const pCode = String(pr[2] || "").trim();
      const pLikelihood = String(pr[39] ?? "").trim();
      const pCopied = String(pr[107] || "").trim();
      if (!pClient && !pJob && !pCode) continue;

      const pipeInfo = { sheetRow: p + 1, likelihood: pLikelihood, copiedToConf: pCopied, jobName: pJob, clientName: pClient, projectCode: pCode };
      if (pCode) pipeByCode[pCode.toLowerCase()] = pipeInfo;
      if (pClient && pJob) pipeByJob[`${pClient.toLowerCase()}|||${pJob.toLowerCase()}`] = pipeInfo;
    }

    for (let r = 1; r < confData.length; r++) {
      const row = confData[r];
      const confClient = String(row[0] || "").trim();
      const confJob = String(row[1] || "").trim();
      const confCode = String(row[2] || "").trim();
      const confRevenue = row[32];
      const confStart = row[37];
      const confJobType = String(row[35] || "").trim();

      if (!confRevenue || !confStart || !confJob) continue;

      let pipeMatch = null;
      if (confCode) pipeMatch = pipeByCode[confCode.toLowerCase()] || null;
      if (!pipeMatch && confClient && confJob) pipeMatch = pipeByJob[`${confClient.toLowerCase()}|||${confJob.toLowerCase()}`] || null;

      if (!pipeMatch) continue;

      const matchLikelihood = String(pipeMatch.likelihood ?? "").trim();
      const pLikeNum = matchLikelihood !== "" ? Number(matchLikelihood.replace(/%/g, "")) : NaN;
      const likelihoodIs0 =
        matchLikelihood === "0%" || matchLikelihood === "0" || (Number.isFinite(pLikeNum) && pLikeNum === 0);
      const copiedIsYes = (pipeMatch.copiedToConf.toLowerCase() === "yes");
      if (likelihoodIs0 || copiedIsYes) continue;

      const confRevenueAmt = parseFloat(String(confRevenue).replace(/[£$€,\s]/g, "")) || 0;
      const detail = `Job found in both confirmed and pipeline jobs, but the pipeline entry is not closed out.\nConfirmed jobs: client: ${confClient}, job: ${confJob}${confCode ? `, project code: ${confCode}` : ""}${confJobType ? `, type: ${confJobType}` : ""}${confRevenueAmt > 0 ? `, revenue: £${confRevenueAmt.toFixed(2)}` : ""}.\nPipeline jobs: likelihood: ${pipeMatch.likelihood || "(blank)"}, "Copied to confirmed?": ${pipeMatch.copiedToConf || "(blank)"}.\nExpected fix: set Pipeline likelihood to 0% OR mark "Copied to confirmed?" as Yes.`;

      alerts.push({
        alertType: "pipeline_confirmed_overlap",
        alertKey: `pipeline_confirmed_overlap|${clientName}|${confClient}|${confCode || confJob}|cRow:${r + 1}|pRow:${pipeMatch.sheetRow}|pLike:${pipeMatch.likelihood || ""}|pCopied:${pipeMatch.copiedToConf || ""}`,
        legacyAlertKey: `pipeline_confirmed_overlap|${clientName}|${confClient}|${confCode || confJob}`,
        heading: "Job in both Pipeline and Confirmed - Pipeline not closed out", detail, jobName: confJob, endClientName: confClient,
        projectCode: confCode, confirmedRow: r + 1, pipelineRow: pipeMatch.sheetRow, likelihood: pipeMatch.likelihood, copiedToConf: pipeMatch.copiedToConf, jobType: confJobType,
      });
    }
  } catch (e) { }
  return alerts;
}


export async function checkRetainerScheduleAnomalies_(clientName, masterSheetId, sharedData) {
  if (sharedData?.relationalBundle) {
    return checkRetainerScheduleAnomaliesFromEntities_(clientName, sharedData);
  }
  return [];
}

export async function checkSheetBridgeRetainerEdits_(clientName, masterSheetId, sharedData) {
  if (sharedData?.relationalBundle && Array.isArray(sharedData.relationalBundle.automationLogEntries)) {
    return checkSheetBridgeRetainerEditsFromEntities_(clientName, sharedData);
  }
  return [];
}

export async function checkDuplicateConfirmedJobs_(clientName, masterSheetId, sharedData) {
  if (sharedData?.relationalBundle) {
    return checkDuplicateConfirmedJobsFromEntities_(clientName, sharedData);
  }
  return [];
}

export async function checkRetainerShrinkBlocked_(clientName, masterSheetId, sharedData) {
  if (sharedData?.relationalBundle && Array.isArray(sharedData.relationalBundle.automationLogEntries)) {
    return checkRetainerShrinkBlockedFromEntities_(clientName, sharedData);
  }
  const alerts = [];
  try {
    const data = sharedData?.autoLogData || [];
    const WARNING_FRAGMENT = "unable to trim excess child row";
    const seenRowNums = {};

    for (let r = 0; r < data.length; r++) {
      const row = data[r];
      const details = String(row[3] || "");
      if (!details.includes(WARNING_FRAGMENT)) continue;

      const rowMatch = details.match(/excess child row\s+(\d+)\s+for/i);
      const childRowNum = rowMatch ? parseInt(rowMatch[1], 10) : null;
      if (!childRowNum || seenRowNums[childRowNum]) continue;
      seenRowNums[childRowNum] = true;

      const jobMatch = details.match(/excess child row\s+\d+\s+for\s+([^.]+?)\s+due to actuals/i);
      const clientJobStr = jobMatch ? jobMatch[1].trim() : "";
      let endClientStr = "", jobName = "";
      if (clientJobStr.includes(" | ")) {
        endClientStr = clientJobStr.slice(0, clientJobStr.indexOf(" | ")).trim();
        jobName = clientJobStr.slice(clientJobStr.indexOf(" | ") + 3).trim();
      } else { jobName = clientJobStr; }

      const timestamp = row[0];
      const tsStr = timestamp instanceof Date ? timestamp.toISOString() : String(timestamp || "");

      alerts.push({
        alertType: "retainer_shrink_blocked",
        alertKey: `retainer_shrink_blocked|${clientName}|${endClientStr || "unknown"}|${jobName || clientJobStr}|row${childRowNum}${tsStr ? `|${tsStr}` : ""}`,
        legacyAlertKey: `retainer_shrink_blocked|${clientName}|${endClientStr || "unknown"}|${jobName || clientJobStr}|row${childRowNum}`,
        heading: "Retainer billing entry blocked from trimming - manual review needed",
        detail: `Retainer contract shrunk but the system was unable to automatically trim a scheduled retainer billing entry because it contains actuals (expenses or invoices already recorded).\nJob: ${clientJobStr || clientName}.\nThis entry falls outside the new contract period and cannot be removed automatically.\nAction required: manually review this entry in confirmed jobs and decide whether to keep, adjust, or remove it.\nFirst detected: ${tsStr ? tsStr.slice(0, 10) : "(unknown date)"}.`,
        jobName, endClientName: endClientStr, childRowNum, clientJobStr, timestamp: tsStr, confirmedRow: childRowNum,
      });
    }
  } catch (e) { }
  return alerts;
}


export async function checkUninvoicedNewJobs_(clientName, clientSheetId, sharedData) {
  if (sharedData?.relationalBundle && Array.isArray(sharedData.relationalBundle.confirmedJobs)) {
    return checkUninvoicedNewJobsFromEntities_(clientName, sharedData);
  }
  const alerts = [];
  try {
    const data = sharedData?.confirmedDataWide || sharedData?.confirmedData || [];
    if (data.length < 2) return alerts;
    const today = new Date(); today.setHours(0, 0, 0, 0);
    const oneMonthAgo = new Date(today);
    oneMonthAgo.setMonth(oneMonthAgo.getMonth() - 1);
    const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const fmtDate = (d) => `${d.getDate()}-${months[d.getMonth()]}-${String(d.getFullYear()).slice(-2)}`;

    let r = 1;
    while (r < data.length) {
      const row = data[r];
      const revenue = row[32], rechargedRaw = row[17], startVal = row[37], endVal = row[38];

      if ((!revenue && !rechargedRaw) || !startVal) { r++; continue; }

      const revenueAmt = parseFloat(String(revenue || "").replace(/[£$€,\s]/g, "")) || 0;
      const rechargedAmt = parseFloat(String(rechargedRaw || "").replace(/[£$€,\s]/g, "")) || 0;
      const billableAmt = Math.round((revenueAmt + rechargedAmt) * 100) / 100;
      if (billableAmt <= 0) { r += collectJobRows_(data, r).length; continue; }

      const startDate = parseConfirmedDate_(startVal);
      if (!startDate || startDate > oneMonthAgo) { r += collectJobRows_(data, r).length; continue; }

      // Completed jobs with uninvoiced revenue are handled with higher precedence by checkUninvoicedRevenue_
      // Variable retainers are checked per-month by checkRetainerInvoices_
      const jobType = String(row[35] || "").toLowerCase();
      const isRetainer = jobType.includes("retainer");
      if (isVariableRetainerRow(row)) {
        r += collectJobRows_(data, r).length;
        continue;
      }
      const endDate = endVal ? parseConfirmedDate_(endVal) : null;
      const TWO_WEEKS_MS = 14 * 24 * 60 * 60 * 1000;
      const isCompletedPastGrace = !isRetainer && endDate && (today.getTime() - endDate.getTime()) > TWO_WEEKS_MS;
      if (isCompletedPastGrace) {
        r += collectJobRows_(data, r).length;
        continue;
      }

      const jobClient = String(row[0] || "").trim();
      const jobName = String(row[1] || "").trim();
      const projectCode = String(row[2] || "").trim();
      if (!jobName) { r++; continue; }

      const jobRows = collectJobRows_(data, r);
      let hasRealInvoice = false;

      for (let jr = 0; jr < jobRows.length; jr++) {
        const jRow = jobRows[jr].row;
        const slots = [{ ref: 42, amt: 41, rech: 46 }, { ref: 49, amt: 48, rech: 53 }, { ref: 56, amt: 55, rech: 60 }];
        for (const s of slots) {
          const ref = String(jRow[s.ref] || "").trim();
          const amtNum = parseMoney_(jRow[s.amt]);
          const rechNum = parseMoney_(jRow[s.rech]);
          if (ref && !isPlaceholderInvoice(ref) && (amtNum > 0 || rechNum > 0)) {
            hasRealInvoice = true;
            break;
          }
        }
        if (hasRealInvoice) break;
      }

      if (!hasRealInvoice) {
        const isRetainerJob = isRetainer || jobRows.length > 1;
        // If this is a retainer whose first child row is scheduled in arrears (e.g. 1 month after startDate)
        // and that first scheduled invoice date (+ 5 days grace) has not yet passed, do not prematurely flag uninvoiced_new_job
        if (isRetainerJob && jobRows.length > 1) {
          const firstChildDate = parseConfirmedDate_(jobRows[1].row?.[43]);
          if (firstChildDate && today.getTime() <= (firstChildDate.getTime() + 5 * 86400000)) {
            const secondChildDate = jobRows.length > 2 ? parseConfirmedDate_(jobRows[2].row?.[43]) : null;
            const notRolledPastSecond = !secondChildDate || firstChildDate.getTime() < secondChildDate.getTime();
            if (notRolledPastSecond) {
              r += jobRows.length;
              continue;
            }
          }
        }
        const resolvedJobType = isRetainerJob ? "Retainer" : "Project";
        const stableKey = buildStableJobKey_(jobClient, jobName, projectCode, startVal, endVal);
        const formattedEndDate = endDate ? fmtDate(endDate) : (endVal ? String(endVal).trim() : "");
        alerts.push({
          alertType: "uninvoiced_new_job",
          alertKey: `uninvoiced_new_job|${clientName}|${jobClient || ""}|${stableKey}|rev:${billableAmt.toFixed(2)}`,
          legacyAlertKey: `uninvoiced_new_job|${clientName}|${jobClient || ""}|${stableKey}`,
          stableJobKey: stableKey,
          heading: "Job started over a month ago with no invoices sent",
          detail: `${jobClient} | ${jobName}${projectCode ? ` [${projectCode}]` : ""}: job started ${fmtDate(startDate)}${formattedEndDate ? `, ends ${formattedEndDate}` : ""} (over a month ago)${rechargedAmt > 0 ? ` with £${billableAmt.toFixed(2)} billable (£${revenueAmt.toFixed(2)} fee + £${rechargedAmt.toFixed(2)} recharged)` : ""} but no real invoices have been recorded yet.`,
          jobName, endClientName: jobClient, projectCode, confirmedRow: r + 1, revenue: billableAmt.toFixed(2), feeRevenue: revenueAmt.toFixed(2), rechargedExpenses: rechargedAmt.toFixed(2), billableBudget: billableAmt.toFixed(2), startDate: fmtDate(startDate), endDate: formattedEndDate,
          jobType: resolvedJobType, isRetainer: isRetainerJob,
          metadata: { jobClient, jobName, endClientName: jobClient, projectCode, confirmedRow: r + 1, revenue: billableAmt.toFixed(2), feeRevenue: revenueAmt.toFixed(2), rechargedExpenses: rechargedAmt.toFixed(2), billableBudget: billableAmt.toFixed(2), startDate: fmtDate(startDate), endDate: formattedEndDate, stableJobKey: stableKey, jobType: resolvedJobType, isRetainer: isRetainerJob },
        });
      }
      r += jobRows.length;
    }
  } catch (e) { }
  return alerts;
}


export async function checkUninvoicedRevenue_(clientName, clientSheetId, sharedData) {
  if (sharedData?.relationalBundle && Array.isArray(sharedData.relationalBundle.confirmedJobs)) {
    return checkUninvoicedRevenueFromEntities_(clientName, sharedData);
  }
  const alerts = [];
  try {
    const data = sharedData?.confirmedData || [];
    if (data.length < 2) return alerts;
    const today = sharedData?.now instanceof Date ? new Date(sharedData.now) : new Date(); today.setHours(0, 0, 0, 0);
    const graceDays = parsePostMonthEndAlertDays(sharedData?.postMonthEndAlertDays, DEFAULT_POST_MONTH_END_ALERT_DAYS);
    const postMonthEndMs = graceDays * 24 * 60 * 60 * 1000;
    const TWO_WEEKS_MS = 14 * 24 * 60 * 60 * 1000;
    const SIXTY_DAYS_MS = 60 * 24 * 60 * 60 * 1000;
    const fxIndex = buildAccountingInvoiceCurrencyIndex_(sharedData);
    const cnAllocIndex = buildCreditNoteAllocationIndex_(sharedData);
    const baseCurrency = resolveProactiveBaseCurrency_(sharedData);
    const TOLERANCE = 1.00;
    const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const fmtDate = (d) => `${d.getDate()}-${months[d.getMonth()]}-${String(d.getFullYear()).slice(-2)}`;
    const invSlotDefs = [{ amt: 41, ref: 42, send: 43, st: 45 }, { amt: 48, ref: 49, send: 50, st: 52 }, { amt: 55, ref: 56, send: 57, st: 59 }];
    const r2 = (n) => Math.round(n * 100) / 100;

    let r = 1;
    while (r < data.length) {
      const row = data[r];
      const revenue = row[32];
      const rechargedRaw = row[17];
      const jobType = String(row[35] || "").toLowerCase();
      const startVal = row[37];
      const endVal = row[38];

      if ((!revenue && !rechargedRaw) || !startVal) { r++; continue; }

      const jobClient = String(row[0] || "").trim();
      const jobName = String(row[1] || "").trim();
      const projectCode = String(row[2] || "").trim();
      if (!jobName) { r++; continue; }

      const revenueAmt = parseFloat(String(revenue || "").replace(/[£$€,\s]/g, "")) || 0;
      const rechargedAmt = parseFloat(String(rechargedRaw || "").replace(/[£$€,\s]/g, "")) || 0;
      const billableAmt = r2(revenueAmt + rechargedAmt);
      const jobRows = collectJobRows_(data, r);
      const isRetainer = jobType.includes("retainer");
      const isFixedRet = isFixedScheduleRetainer(row);
      const isVarRet = isVariableRetainerRow(row);
      const stableKey = buildStableJobKey_(jobClient, jobName, projectCode, startVal, endVal);
      const matchedRelJob = sharedData?.confirmedJobsByRow instanceof Map ? sharedData.confirmedJobsByRow.get(r + 1) : null;
      const jobUuid = matchedRelJob?.id || null;

      if (isFixedRet) {
        const startDate = parseConfirmedDate_(startVal);
        const endIsNoEnd = !endVal || isNoEndDateSentinel(endVal);
        const jobEndDate = !endIsNoEnd ? parseConfirmedDate_(endVal) : null;
        const jobEndFinite = Boolean(jobEndDate && jobEndDate.getFullYear() < 2035);
        const childRows = jobRows.filter((jr) => !jr.isParent);

        if (childRows.length === 0) {
          if (jobEndFinite && (today.getTime() - jobEndDate.getTime()) > postMonthEndMs) {
            const hasNonPh = invSlotDefs.some((s) => {
              const ref = String(row[s.ref] || "").trim();
              return ref && !isPlaceholderInvoice(ref, row[s.st]);
            });
            if (hasNonPh && revenueAmt > 0.005) {
              const slotRes = sumRealInvSlotAmounts_(row);
              const realFee = Math.max(0, r2(slotRes.total - slotRes.rechargedTotal));
              const uninvFee = r2(revenueAmt - realFee);
              const isFxPeriod = hasForeignCurrencyRetainerInvoice_(extractSheetRowInvoiceSlotsForFx_(row), jobClient, fxIndex, baseCurrency);
              const periodTolerance = isFxPeriod ? Math.max(TOLERANCE, r2(revenueAmt * FX_RETAINER_TOLERANCE_PCT)) : TOLERANCE;
              if (uninvFee > periodTolerance) {
                const draftNote = slotRes.draftCount > 0 ? ` Note: ${slotRes.draftCount} invoice(s) totalling £${slotRes.draftTotal.toFixed(2)} are still Draft (not yet sent).` : "";
                const endStr = fmtDate(jobEndDate);
                alerts.push({
                  alertType: "uninvoiced_revenue",
                  alertKey: `uninvoiced_revenue|${clientName}|${jobClient || ""}|${stableKey}|uninv:${uninvFee.toFixed(2)}|rev:${revenueAmt.toFixed(2)}|drafts:${slotRes.draftCount}`,
                  legacyAlertKey: `uninvoiced_revenue|${clientName}|${jobClient || ""}|${stableKey}`,
                  stableJobKey: stableKey, ...(jobUuid ? { jobUuid } : {}), jobType: "Retainer", isRetainer: true,
                  recognitionSource: "job_budget", recognisedRevenue: revenueAmt.toFixed(2),
                  heading: "Completed retainer has uninvoiced revenue",
                  detail: `${jobClient} | ${jobName}${projectCode ? ` [${projectCode}]` : ""}: retainer ended ${endStr}, expected fee = £${revenueAmt.toFixed(2)}, real sent/paid invoiced = £${realFee.toFixed(2)} - £${uninvFee.toFixed(2)} uninvoiced.${draftNote}`,
                  jobName, endClientName: jobClient, projectCode, confirmedRow: r + 1,
                  revenue: revenueAmt.toFixed(2), feeRevenue: revenueAmt.toFixed(2), rechargedExpenses: "0.00", billableBudget: revenueAmt.toFixed(2),
                  totalInvoiced: realFee.toFixed(2), feeInvoiced: realFee.toFixed(2), rechargedInvoiced: "0.00",
                  uninvoicedFee: uninvFee.toFixed(2), uninvoicedRecharged: "0.00", endDate: endStr, uninvoicedAmount: uninvFee.toFixed(2),
                  draftCount: String(slotRes.draftCount), draftTotal: slotRes.draftTotal.toFixed(2),
                  metadata: {
                    jobClient, jobName, endClientName: jobClient, projectCode, confirmedRow: r + 1, ...(jobUuid ? { jobUuid } : {}), jobType: "Retainer", isRetainer: true,
                    recognitionSource: "job_budget", recognisedRevenue: revenueAmt.toFixed(2),
                    revenue: revenueAmt.toFixed(2), feeRevenue: revenueAmt.toFixed(2), rechargedExpenses: "0.00", billableBudget: revenueAmt.toFixed(2),
                    totalInvoiced: realFee.toFixed(2), feeInvoiced: realFee.toFixed(2), rechargedInvoiced: "0.00",
                    uninvoicedFee: uninvFee.toFixed(2), uninvoicedRecharged: "0.00", endDate: endStr, uninvoicedAmount: uninvFee.toFixed(2),
                    draftCount: String(slotRes.draftCount), draftTotal: slotRes.draftTotal.toFixed(2), stableJobKey: stableKey,
                  },
                });
              }
            }
          }
          r += jobRows.length;
          continue;
        }

        if (startDate) {
          const effectiveBuckets = resolveEffectiveFixedRetainerChildBuckets_(
            childRows.map((cr, idx) => ({
              rowOffset: idx + 1,
              sheetRow: cr.sheetRow,
              row: cr.row,
              invoices: extractSheetRowInvoiceSlotsForFx_(cr.row),
            })),
            jobClient,
            cnAllocIndex
          );
          let lastScheduledIdx = -1;
          for (let idx = 0; idx < effectiveBuckets.length; idx++) {
            if (!effectiveBuckets[idx].isCreditNoteOnlyOriginal) lastScheduledIdx = idx;
          }
          const baseStartYmVal = startDate.getFullYear() * 12 + startDate.getMonth();
          let cumulativePrevMonths = 0;
          for (let ci = 0; ci < effectiveBuckets.length; ci++) {
            const cr = effectiveBuckets[ci];
            if (cr.isCreditNoteOnlyOriginal) continue;
            const mult = detectSheetSlotListPeriodMultiplier_(cr.invoices, revenueAmt);
            const schedStartYmVal = baseStartYmVal + cumulativePrevMonths;
            cumulativePrevMonths += mult;
            const startYr = Math.floor(schedStartYmVal / 12);
            const startMo0 = ((schedStartYmVal % 12) + 12) % 12;
            const endYmVal = schedStartYmVal + mult - 1;
            const endYr = Math.floor(endYmVal / 12);
            const endMo0 = ((endYmVal % 12) + 12) % 12;
            const periodStartDate = new Date(startYr, startMo0, 1);
            periodStartDate.setHours(0, 0, 0, 0);
            if (jobEndFinite && periodStartDate > jobEndDate) continue;
            const monthEndDate = new Date(endYr, endMo0 + 1, 0);
            monthEndDate.setHours(0, 0, 0, 0);
            const periodEndDate = (ci === lastScheduledIdx && jobEndFinite && jobEndDate > monthEndDate) ? jobEndDate : monthEndDate;
            if ((today.getTime() - periodEndDate.getTime()) <= postMonthEndMs) continue;

            const hasNonPh = cr.invoices.some((inv) => {
              const ref = String(inv?.invoiceRef || "").trim();
              return ref && !isPlaceholderInvoice(ref, inv?.status);
            });
            if (!hasNonPh) continue;

            const periodYm = `${startYr}-${String(startMo0 + 1).padStart(2, "0")}`;
            const periodLabel = mult > 1 ? `${months[startMo0]} ${startYr}–${months[endMo0]} ${endYr}` : `${months[startMo0]} ${startYr}`;
            const ovRev = sharedData?.periodRevenueOverridesByRow?.[cr.sheetRow];
            const expectedAmt = typeof ovRev === "number" && Number.isFinite(ovRev) && ovRev >= 0 ? ovRev : r2(revenueAmt * mult);
            if (expectedAmt <= 0.005) continue;

            const slotRes = sumSheetSlotListRealAmounts_(cr.invoices);
            const realFee = Math.max(0, r2(slotRes.total - slotRes.rechargedTotal));
            const uninvFee = r2(expectedAmt - realFee);
            const isFxPeriod = hasForeignCurrencyRetainerInvoice_(cr.invoices, jobClient, fxIndex, baseCurrency);
            const periodTolerance = isFxPeriod ? Math.max(TOLERANCE, r2(expectedAmt * FX_RETAINER_TOLERANCE_PCT)) : TOLERANCE;
            if (uninvFee > periodTolerance) {
              const recSnap = computeFixedRetainerPeriodRecognitionSnapshot_({
                periodInvoices: cr.invoices,
                periodExpenses: extractSheetRowExpensesForRec_(cr.row),
                baseMonthlyRevenue: revenueAmt,
                baseMonthlyDirectCosts: parseMoney_(row[33]),
                rowInterval: mult,
              });
              const draftNote = slotRes.draftCount > 0 ? ` Note: ${slotRes.draftCount} invoice(s) totalling £${slotRes.draftTotal.toFixed(2)} have a reference but are still Draft (not yet sent) - these are not counted as invoiced.` : "";
              const endStr = fmtDate(periodEndDate);
              const periodStableKey = `${stableKey}|period:${periodYm}`;
              alerts.push({
                alertType: "uninvoiced_revenue",
                alertKey: `uninvoiced_revenue|${clientName}|${jobClient || ""}|${periodStableKey}|uninv:${uninvFee.toFixed(2)}|rev:${expectedAmt.toFixed(2)}|drafts:${slotRes.draftCount}`,
                legacyAlertKey: `uninvoiced_revenue|${clientName}|${jobClient || ""}|${periodStableKey}`,
                stableJobKey: periodStableKey, ...(jobUuid ? { jobUuid } : {}),
                jobType: "Retainer", isRetainer: true, isFixedRetainerPeriod: true, ...recSnap, periodIndex: ci, rowOffset: ci + 1, periodYm, periodLabel,
                baseMonthlyRevenue: revenueAmt.toFixed(2),
                heading: "Completed retainer period has uninvoiced revenue",
                detail: `${jobClient} | ${jobName}${projectCode ? ` [${projectCode}]` : ""} (${periodLabel}): period ended ${endStr}, expected fee = £${expectedAmt.toFixed(2)}, real sent/paid invoiced (excl. placeholders and drafts) = £${realFee.toFixed(2)} - £${uninvFee.toFixed(2)} uninvoiced.${draftNote}`,
                jobName, endClientName: jobClient, projectCode, confirmedRow: cr.sheetRow,
                revenue: expectedAmt.toFixed(2), feeRevenue: expectedAmt.toFixed(2), rechargedExpenses: "0.00", billableBudget: expectedAmt.toFixed(2),
                totalInvoiced: realFee.toFixed(2), feeInvoiced: realFee.toFixed(2), rechargedInvoiced: "0.00",
                uninvoicedFee: uninvFee.toFixed(2), uninvoicedRecharged: "0.00", endDate: endStr, uninvoicedAmount: uninvFee.toFixed(2),
                draftCount: String(slotRes.draftCount), draftTotal: slotRes.draftTotal.toFixed(2),
                metadata: {
                  jobClient, jobName, endClientName: jobClient, projectCode, confirmedRow: cr.sheetRow, ...(jobUuid ? { jobUuid } : {}),
                  jobType: "Retainer", isRetainer: true, isFixedRetainerPeriod: true, ...recSnap, periodIndex: ci, rowOffset: ci + 1, periodYm, periodLabel,
                  baseMonthlyRevenue: revenueAmt.toFixed(2),
                  revenue: expectedAmt.toFixed(2), feeRevenue: expectedAmt.toFixed(2), rechargedExpenses: "0.00", billableBudget: expectedAmt.toFixed(2),
                  totalInvoiced: realFee.toFixed(2), feeInvoiced: realFee.toFixed(2), rechargedInvoiced: "0.00",
                  uninvoicedFee: uninvFee.toFixed(2), uninvoicedRecharged: "0.00", endDate: endStr, uninvoicedAmount: uninvFee.toFixed(2),
                  draftCount: String(slotRes.draftCount), draftTotal: slotRes.draftTotal.toFixed(2), stableJobKey: periodStableKey,
                },
              });
            }
          }
        }
        r += jobRows.length;
        continue;
      }

      if (isVarRet) {
        const endDate = endVal ? parseConfirmedDate_(endVal) : null;
        if (endDate && (today.getTime() - endDate.getTime()) > postMonthEndMs) {
          let hasNonPh = false;
          let totalRealInvoiced = 0, totalRealRecharged = 0, draftCount = 0, draftTotal = 0;
          for (let jr = 0; jr < jobRows.length; jr++) {
            const jRow = jobRows[jr].row;
            if (invSlotDefs.some((s) => { const ref = String(jRow[s.ref] || "").trim(); return ref && !isPlaceholderInvoice(ref, jRow[s.st]); })) {
              hasNonPh = true;
            }
            const sr = sumRealInvSlotAmounts_(jRow);
            totalRealInvoiced += sr.total; totalRealRecharged += sr.rechargedTotal; draftCount += sr.draftCount; draftTotal += sr.draftTotal;
          }
          totalRealInvoiced = r2(totalRealInvoiced); totalRealRecharged = r2(totalRealRecharged);
          const totalRealFee = Math.max(0, r2(totalRealInvoiced - totalRealRecharged));
          const uninvoiced = r2(billableAmt - totalRealInvoiced);
          const allSheetSlotsV = jobRows.flatMap((jr) => extractSheetRowInvoiceSlotsForFx_(jr.row));
          const isFxRetV = hasForeignCurrencyRetainerInvoice_(allSheetSlotsV, jobClient, fxIndex, baseCurrency);
          const retTolerance = isFxRetV ? Math.max(TOLERANCE, r2(billableAmt * FX_RETAINER_TOLERANCE_PCT)) : TOLERANCE;
          if (hasNonPh && uninvoiced > retTolerance) {
            const uninvoicedFee = Math.max(0, r2(revenueAmt - totalRealFee));
            const uninvoicedRecharged = Math.max(0, r2(rechargedAmt - totalRealRecharged));
            const draftNote = draftCount > 0 ? ` Note: ${draftCount} invoice(s) totalling £${draftTotal.toFixed(2)} have a reference but are still Draft (not yet sent) - these are not counted as invoiced.` : "";
            const billableBreakdown = rechargedAmt > 0 ? `billable = £${billableAmt.toFixed(2)} (£${revenueAmt.toFixed(2)} fee + £${rechargedAmt.toFixed(2)} recharged)` : `revenue = £${revenueAmt.toFixed(2)}`;
            const endStr = fmtDate(endDate);
            alerts.push({
              alertType: "uninvoiced_revenue",
              alertKey: `uninvoiced_revenue|${clientName}|${jobClient || ""}|${stableKey}|uninv:${uninvoiced.toFixed(2)}|rev:${billableAmt.toFixed(2)}|drafts:${draftCount}`,
              legacyAlertKey: `uninvoiced_revenue|${clientName}|${jobClient || ""}|${stableKey}`,
              stableJobKey: stableKey, ...(jobUuid ? { jobUuid } : {}), jobType: "Retainer", isRetainer: true, isVariableRetainer: true,
              recognitionSource: "job_budget", recognisedRevenue: revenueAmt.toFixed(2),
              heading: "Completed retainer month has uninvoiced revenue",
              detail: `${jobClient} | ${jobName}${projectCode ? ` [${projectCode}]` : ""}: month ended ${endStr}, ${billableBreakdown}, real sent/paid invoiced (excl. placeholders and drafts) = £${totalRealInvoiced.toFixed(2)} - £${uninvoiced.toFixed(2)} uninvoiced.${draftNote}`,
              jobName, endClientName: jobClient, projectCode, confirmedRow: r + 1,
              revenue: billableAmt.toFixed(2), feeRevenue: revenueAmt.toFixed(2), rechargedExpenses: rechargedAmt.toFixed(2), billableBudget: billableAmt.toFixed(2),
              totalInvoiced: totalRealInvoiced.toFixed(2), feeInvoiced: totalRealFee.toFixed(2), rechargedInvoiced: totalRealRecharged.toFixed(2),
              uninvoicedFee: uninvoicedFee.toFixed(2), uninvoicedRecharged: uninvoicedRecharged.toFixed(2),
              endDate: endStr, uninvoicedAmount: uninvoiced.toFixed(2), draftCount: String(draftCount), draftTotal: draftTotal.toFixed(2),
              metadata: {
                jobClient, jobName, endClientName: jobClient, projectCode, confirmedRow: r + 1, ...(jobUuid ? { jobUuid } : {}), jobType: "Retainer", isRetainer: true, isVariableRetainer: true,
                recognitionSource: "job_budget", recognisedRevenue: revenueAmt.toFixed(2),
                revenue: billableAmt.toFixed(2), feeRevenue: revenueAmt.toFixed(2), rechargedExpenses: rechargedAmt.toFixed(2), billableBudget: billableAmt.toFixed(2),
                totalInvoiced: totalRealInvoiced.toFixed(2), feeInvoiced: totalRealFee.toFixed(2), rechargedInvoiced: totalRealRecharged.toFixed(2),
                uninvoicedFee: uninvoicedFee.toFixed(2), uninvoicedRecharged: uninvoicedRecharged.toFixed(2),
                endDate: endStr, uninvoicedAmount: uninvoiced.toFixed(2), draftCount: String(draftCount), draftTotal: draftTotal.toFixed(2), stableJobKey: stableKey,
              },
            });
          }
        }
        r += jobRows.length;
        continue;
      }

      if (isRetainer) { r += jobRows.length; continue; }

      const endIsNoEnd = !endVal || isNoEndDateSentinel(endVal);
      const endDate = !endIsNoEnd ? parseConfirmedDate_(endVal) : null;
      const endDateFinite = Boolean(endDate && endDate.getFullYear() < 2035);
      const startDate = parseConfirmedDate_(startVal);

      let totalRealInvoiced = 0, totalRealRecharged = 0, draftCount = 0, draftTotal = 0;
      for (let jr = 0; jr < jobRows.length; jr++) {
        const slotResult = sumRealInvSlotAmounts_(jobRows[jr].row);
        totalRealInvoiced += slotResult.total;
        totalRealRecharged += slotResult.rechargedTotal;
        draftCount += slotResult.draftCount;
        draftTotal += slotResult.draftTotal;
      }
      totalRealInvoiced = r2(totalRealInvoiced);
      totalRealRecharged = r2(totalRealRecharged);
      const totalRealFee = Math.max(0, r2(totalRealInvoiced - totalRealRecharged));
      const uninvoiced = r2(billableAmt - totalRealInvoiced);
      const uninvoicedFee = Math.max(0, r2(revenueAmt - totalRealFee));
      const uninvoicedRecharged = Math.max(0, r2(rechargedAmt - totalRealRecharged));

      let triggerKind = "";
      const displayEndDate = endDateFinite ? fmtDate(endDate) : "No end date";
      if (endDateFinite && (today.getTime() - endDate.getTime()) > TWO_WEEKS_MS) {
        triggerKind = "completed";
      } else if (!endDateFinite) {
        if (!startDate) { r += jobRows.length; continue; }
        let latestAnchor = startDate;
        for (let jr = 0; jr < jobRows.length; jr++) {
          for (const s of invSlotDefs) {
            const sd = parseConfirmedDate_(jobRows[jr].row[s.send]);
            if (sd && sd > latestAnchor) latestAnchor = sd;
          }
        }
        if (totalRealInvoiced > 0.005 && (today.getTime() - latestAnchor.getTime()) > SIXTY_DAYS_MS) {
          triggerKind = "open_ended";
        } else {
          r += jobRows.length; continue;
        }
      } else {
        let overdueMilestoneAmt = 0;
        for (let jr = 0; jr < jobRows.length; jr++) {
          const jRow = jobRows[jr].row;
          for (const s of invSlotDefs) {
            const ref = String(jRow[s.ref] || "").trim();
            const st = String(jRow[s.st] || "").trim();
            if (/^PLACE-INV/i.test(ref)) continue;
            const isExplicitDraft = isDraftInvoice(ref, st) && Boolean(ref) && !isPlaceholderInvoice(ref, st);
            const cls = classifyRevenueMismatchInvoiceSlot(ref, st);
            const isExplicitManual = cls.isManualPlaceholder && (Boolean(ref) || Boolean(st));
            if (!isExplicitDraft && !isExplicitManual) continue;
            const sd = parseConfirmedDate_(jRow[s.send]);
            const amt = parseMoney_(jRow[s.amt]);
            if (sd && (today.getTime() - sd.getTime()) > TWO_WEEKS_MS && amt > 0.005) {
              overdueMilestoneAmt = r2(overdueMilestoneAmt + amt);
            }
          }
        }
        if (overdueMilestoneAmt > TOLERANCE) {
          triggerKind = "overdue_milestone";
        } else {
          r += jobRows.length; continue;
        }
      }

      if (uninvoiced > TOLERANCE) {
        const draftNote = draftCount > 0 ? ` Note: ${draftCount} invoice(s) totalling £${draftTotal.toFixed(2)} have a reference but are still Draft (not yet sent) - these are not counted as invoiced.` : "";
        const billableBreakdown = rechargedAmt > 0 ? `billable = £${billableAmt.toFixed(2)} (£${revenueAmt.toFixed(2)} fee + £${rechargedAmt.toFixed(2)} recharged)` : `revenue = £${revenueAmt.toFixed(2)}`;
        const heading = triggerKind === "open_ended"
          ? "Open-ended job has uninvoiced revenue"
          : triggerKind === "overdue_milestone"
            ? "Ongoing job has overdue unbilled milestone"
            : "Completed job has uninvoiced revenue";
        const statusPhrase = triggerKind === "open_ended"
          ? "open-ended job has had no invoicing activity for over 60 days"
          : triggerKind === "overdue_milestone"
            ? `milestone invoice date is over 14 days overdue (job ends ${displayEndDate})`
            : `job ended ${displayEndDate}`;
        alerts.push({
          alertType: "uninvoiced_revenue",
          alertKey: `uninvoiced_revenue|${clientName}|${jobClient || ""}|${stableKey}|uninv:${uninvoiced.toFixed(2)}|rev:${billableAmt.toFixed(2)}|drafts:${draftCount}`,
          legacyAlertKey: `uninvoiced_revenue|${clientName}|${jobClient || ""}|${stableKey}`,
          stableJobKey: stableKey,
          jobType: "Project",
          isRetainer: false,
          recognitionSource: "job_budget",
          recognisedRevenue: revenueAmt.toFixed(2),
          ...(triggerKind === "open_ended" ? { isOpenEndedProject: true } : {}),
          ...(triggerKind === "overdue_milestone" ? { isOverdueProjectMilestone: true } : {}),
          heading,
          detail: `${jobClient} | ${jobName}${projectCode ? ` [${projectCode}]` : ""}: ${statusPhrase}, ${billableBreakdown}, real sent/paid invoiced (excl. placeholders and drafts) = £${totalRealInvoiced.toFixed(2)} - £${uninvoiced.toFixed(2)} uninvoiced.${draftNote}`,
          jobName, endClientName: jobClient, projectCode, confirmedRow: r + 1,
          ...(jobUuid ? { jobUuid } : {}),
          revenue: billableAmt.toFixed(2), feeRevenue: revenueAmt.toFixed(2), rechargedExpenses: rechargedAmt.toFixed(2), billableBudget: billableAmt.toFixed(2),
          totalInvoiced: String(totalRealInvoiced.toFixed(2)), feeInvoiced: String(totalRealFee.toFixed(2)), rechargedInvoiced: String(totalRealRecharged.toFixed(2)),
          uninvoicedFee: String(uninvoicedFee.toFixed(2)), uninvoicedRecharged: String(uninvoicedRecharged.toFixed(2)),
          endDate: displayEndDate, uninvoicedAmount: String(uninvoiced.toFixed(2)), draftCount: String(draftCount), draftTotal: String(draftTotal.toFixed(2)),
          metadata: {
            jobClient, jobName, endClientName: jobClient, projectCode, confirmedRow: r + 1,
            ...(jobUuid ? { jobUuid } : {}),
            jobType: "Project",
            isRetainer: false,
            recognitionSource: "job_budget",
            recognisedRevenue: revenueAmt.toFixed(2),
            ...(triggerKind === "open_ended" ? { isOpenEndedProject: true } : {}),
            ...(triggerKind === "overdue_milestone" ? { isOverdueProjectMilestone: true } : {}),
            revenue: billableAmt.toFixed(2), feeRevenue: revenueAmt.toFixed(2), rechargedExpenses: rechargedAmt.toFixed(2), billableBudget: billableAmt.toFixed(2),
            totalInvoiced: String(totalRealInvoiced.toFixed(2)), feeInvoiced: String(totalRealFee.toFixed(2)), rechargedInvoiced: String(totalRealRecharged.toFixed(2)),
            uninvoicedFee: String(uninvoicedFee.toFixed(2)), uninvoicedRecharged: String(uninvoicedRecharged.toFixed(2)),
            endDate: displayEndDate, uninvoicedAmount: String(uninvoiced.toFixed(2)), draftCount: String(draftCount), draftTotal: String(draftTotal.toFixed(2)), stableJobKey: stableKey
          },
        });
      }
      r += jobRows.length;
    }
  } catch (e) { }
  return alerts;
}


function formatAccountingInvRefForMatch_(rawN, f1Format) {
  const nText = String(rawN ?? "").trim();
  if (!nText) return "";
  const fmt = String(f1Format || "Full").trim().toLowerCase();
  if (fmt === "full") return nText;
  if (fmt === "strippre") return nText.replace(/^[^-]+-/, "");
  if (fmt === "right4") {
    const m = nText.match(/(\d+)/);
    return m ? m[1].slice(-4) : "";
  }
  if (fmt === "right5") return nText.slice(-5);
  const m = nText.match(/(\d+)/);
  return m ? m[1].slice(-3) : "";
}

function addActiveInvRefToSet_(set, val) {
  const s = String(val ?? "").replace(/^'/, "").trim().toLowerCase();
  if (!s) return;
  set.add(s);
  const noHash = s.replace(/^#/, "");
  if (noHash) set.add(noHash);
}

/**
 * Filters out deleted-invoice candidates whose reference still exists as an active
 * (non-deleted, non-voided) invoice in `accounting_invoices` (for example when
 * Pulse send_date falls inside the comparison window while accounting issue_date
 * is older than the comparison cutoff).
 */
export function filterDeletedInvoiceCandidatesAgainstActiveRefs_(candidateRefs = [], activeAccountingInvRefs = null) {
  if (!Array.isArray(candidateRefs) || candidateRefs.length === 0) return [];
  if (!(activeAccountingInvRefs instanceof Set) || activeAccountingInvRefs.size === 0) {
    return candidateRefs;
  }
  return candidateRefs.filter((ref) => {
    const low = String(ref || "").replace(/^'/, "").trim().toLowerCase();
    if (!low) return false;
    return !activeAccountingInvRefs.has(low) && !activeAccountingInvRefs.has(low.replace(/^#/, ""));
  });
}

async function loadActiveAccountingInvRefsFromDb_(sbCtx) {
  try {
    const supabase = getSupabaseAdmin();
    if (!supabase || !sbCtx?.clientId) return null;

    let cfg = null;
    try {
      cfg = await loadTenantConnectorConfig(sbCtx, { supabase, throwOnError: true });
    } catch (cfgErr) {
      console.warn(`[checkDeletedInvoices_] Failed loading inv_app_list_meta (${sbCtx.clientName}):`, cfgErr.message);
      return null;
    }

    const f1Format = String(cfg?.inv_app_list_meta?.headerRows?.[0]?.[5] || "Full").trim();
    const refs = new Set();
    const PAGE_SIZE = 1000;
    for (let from = 0; ; from += PAGE_SIZE) {
      const { data, error } = await supabase
        .from("accounting_invoices")
        .select("id, invoice_number, status")
        .eq("client_id", sbCtx.clientId)
        .eq("record_kind", "invoice")
        .order("id", { ascending: true })
        .range(from, from + PAGE_SIZE - 1);
      if (error) {
        console.warn(`[checkDeletedInvoices_] Failed loading accounting_invoices (${sbCtx.clientName}):`, error.message);
        return null;
      }
      const rows = Array.isArray(data) ? data : [];
      for (const row of rows) {
        const st = String(row?.status || "").trim().toLowerCase();
        if (st === "deleted" || st === "voided") continue;
        addActiveInvRefToSet_(refs, row?.invoice_number);
        addActiveInvRefToSet_(refs, formatAccountingInvRefForMatch_(row?.invoice_number, f1Format));
      }
      if (rows.length < PAGE_SIZE) break;
    }
    return refs;
  } catch (err) {
    console.warn(`[checkDeletedInvoices_] Unexpected DB fallback error (${sbCtx?.clientName}):`, err?.message);
    return null;
  }
}

export async function checkDeletedInvoices_(clientName, clientSheetId, masterSheetId, sharedData, sheets) {
  if (sharedData?.relationalBundle && Array.isArray(sharedData.relationalBundle.confirmedJobs)) {
    return checkDeletedInvoicesFromEntities_(
      clientName,
      clientSheetId,
      masterSheetId,
      sharedData,
      filterDeletedInvoiceCandidatesAgainstActiveRefs_,
      loadActiveAccountingInvRefsFromDb_
    );
  }
  const alerts = [];
  try {
    let candidateRefs = [];
    const sbCtx = await resolveSupabaseSheetContext({ spreadsheetId: clientSheetId || masterSheetId }).catch(() => null);
    if (sbCtx?.clientId && sbCtx.masterMode === "supabase" && sbCtx.comparisonExecMode === "relational") {
      try {
        const disc = await loadRelationalDiscrepancies(sbCtx, { domain: "inv", side: "pulse_vs_app", onlyFlagged: true });
        for (const dRow of disc?.rows || []) {
          const ref = String(dRow.pulse_snapshot?.invNo || dRow.entity_key || "").trim();
          if (!ref || isPlaceholderInvoice(ref) || !dRow.discrepancy_flags?.missing) continue;
          candidateRefs.push(ref);
        }
      } catch (relErr) {
        console.warn(`[checkDeletedInvoices_] Phase 7A failure (${clientName}):`, relErr?.message);
        sharedData?._failedProactiveTypes?.add?.("deleted_invoice");
        candidateRefs = [];
      }
    }
    if (candidateRefs.length === 0 && sbCtx?.comparisonExecMode !== "relational") {
      let rightData = [];
      try {
        const invCompResp = await sheets.spreadsheets.values.get({ spreadsheetId: masterSheetId, range: "InvComp!AT6:BS5000" });
        rightData = invCompResp.data.values || [];
      } catch (e) { return alerts; }

      for (let r = 0; r < rightData.length; r++) {
        const ref = String(rightData[r][5] || "").trim();
        const missingFlag = String(rightData[r][21] || "").trim();
        if (!ref || isPlaceholderInvoice(ref) || missingFlag !== "1") continue;
        candidateRefs.push(ref);
      }
    }
    if (candidateRefs.length === 0) return alerts;

    let activeRefs = sharedData?.activeAccountingInvRefs instanceof Set ? sharedData.activeAccountingInvRefs : null;
    if (!activeRefs && sbCtx?.clientId && sbCtx.masterMode === "supabase") {
      activeRefs = await loadActiveAccountingInvRefsFromDb_(sbCtx);
    }
    if (activeRefs instanceof Set && activeRefs.size > 0) {
      candidateRefs = filterDeletedInvoiceCandidatesAgainstActiveRefs_(candidateRefs, activeRefs);
      if (candidateRefs.length === 0) return alerts;
    }

    let confData = sharedData?.confirmedData;
    if (!confData && sheets) {
      try {
        const confResp = await sheets.spreadsheets.values.get({ spreadsheetId: clientSheetId, range: "Confirmed!A1:BJ5000" });
        confData = confResp.data.values || [];
      } catch (e) { return alerts; }
    }
    confData = confData || [];

    const slotDefs = [{ ref: 42, amt: 41, sent: 43 }, { ref: 49, amt: 48, sent: 50 }, { ref: 56, amt: 55, sent: 57 }];
    const now = new Date();
    const bufferMs = 2 * 24 * 60 * 60 * 1000;
    const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

    // Fallback index over relational invoices (covers slots >= 4 & unpositioned jobs without 3-slot cap)
    let relInvByRef = null;
    if (sharedData?.invoicesByJobId instanceof Map && sharedData?.confirmedJobsByRow instanceof Map) {
      relInvByRef = new Map();
      const jobById = new Map();
      for (const j of sharedData.confirmedJobsByRow.values()) {
        if (j?.id) jobById.set(j.id, j);
      }
      for (const [jId, invs] of sharedData.invoicesByJobId.entries()) {
        const j = jobById.get(jId);
        if (!j) continue;
        for (const inv of invs || []) {
          const refStr = String(inv?.invoice_ref || inv?.raw_cells?.[1] || "").trim();
          if (!refStr || relInvByRef.has(refStr)) continue;
          const hasSlotIdx = inv?.slot_index !== null && inv?.slot_index !== undefined && inv?.slot_index !== "" && Number.isInteger(Number(inv.slot_index));
          const rowOff = Number(inv?.row_offset) || 0;
          const hasRowNum = j?.sheet_row_num !== null && j?.sheet_row_num !== undefined && j?.sheet_row_num !== "" && Number.isInteger(Number(j.sheet_row_num));
          relInvByRef.set(refStr, {
            rowNum: hasRowNum ? Number(j.sheet_row_num) + rowOff : null,
            foundClientName: String(j.customer_name || j.raw_scalars?.["0"] || "").trim(),
            jobName: String(j.job_name || j.raw_scalars?.["1"] || "").trim(),
            projectCode: String(j.project_code || j.raw_scalars?.["2"] || "").trim(),
            amount: inv?.amount ?? inv?.raw_cells?.[0] ?? 0,
            sentDate: inv?.send_date ?? inv?.raw_cells?.[2] ?? "",
            slotNum: hasSlotIdx ? Number(inv.slot_index) + 1 : 1,
            jobType: String(j.job_type || "").toLowerCase().includes("retainer") ? "Retainer" : "Project",
            isRetainer: String(j.job_type || "").toLowerCase().includes("retainer"),
            isVariableRetainer: Boolean(parseVariableRetainerTag(j.uneven_split || "")),
            isFixedRetainerPeriod: Boolean(String(j.job_type || "").toLowerCase().includes("retainer") && !parseVariableRetainerTag(j.uneven_split || "") && rowOff > 0),
          });
        }
      }
    }

    for (let c = 0; c < candidateRefs.length; c++) {
      const candidateRef = candidateRefs[c];
      let found = null;
      for (let cr = 1; cr < confData.length && !found; cr++) {
        const crow = confData[cr];
        for (let s = 0; s < slotDefs.length; s++) {
          if (String(crow[slotDefs[s].ref] || "").trim() === candidateRef) {
            let parentIdx = cr;
            while (parentIdx > 1 && !hasNonZeroMoney_(confData[parentIdx]?.[32]) && !confData[parentIdx]?.[37]) parentIdx--;
            const pRow = confData[parentIdx] || crow;
            const pIsRet = String(pRow[35] || "").toLowerCase().includes("retainer");
            const pIsVarRet = isVariableRetainerRow(pRow);
            const pIsFixedRet = isFixedScheduleRetainer(pRow);
            found = {
              rowNum: cr + 1,
              foundClientName: String(crow[0] || "").trim(),
              jobName: String(crow[1] || "").trim(),
              projectCode: String(crow[2] || "").trim(),
              amount: crow[slotDefs[s].amt],
              sentDate: crow[slotDefs[s].sent],
              slotNum: s + 1,
              jobType: pIsRet ? "Retainer" : "Project",
              isRetainer: pIsRet,
              isVariableRetainer: pIsVarRet,
              isFixedRetainerPeriod: Boolean(pIsFixedRet && cr > parentIdx),
            };
            break;
          }
        }
      }
      if (!found && relInvByRef) {
        found = relInvByRef.get(candidateRef) || null;
      }
      if (!found) continue;

      const sentDateObj = parseConfirmedDate_(found.sentDate);
      const sentDateValid = sentDateObj !== null;
      if (sentDateValid && (now.getTime() - sentDateObj.getTime() < bufferMs)) continue;

      const amountNum = parseFloat(String(found.amount || "0").replace(/[£$€,\s]/g, "")) || 0;
      const sentDateStr = sentDateValid ? `${String(sentDateObj.getDate()).padStart(2, '0')}-${months[sentDateObj.getMonth()]}-${String(sentDateObj.getFullYear()).slice(-2)}` : String(found.sentDate || "(unknown)");
      const isCreditNote = amountNum < -0.005 || /^(?:CN|CR)(?:[-_\s#]|\d)/i.test(String(candidateRef || "").trim());
      const docTitle = isCreditNote ? "Credit note" : "Invoice";
      const amtFmt = Math.abs(amountNum) > 0.005
        ? `${amountNum < 0 ? "-" : ""}£${Math.abs(amountNum).toFixed(2)}`
        : "";
      const amtStr = Math.abs(amountNum) > 0.005 ? String(amountNum.toFixed(2)) : "";

      const toolLabel = formatAccountingToolName_(sharedData?.accountingTool);
      alerts.push({
        alertType: "deleted_invoice", alertKey: `deleted_invoice|${clientName}|${candidateRef}`,
        heading: isCreditNote
          ? "Credit note reference no longer found in accounting system"
          : "Invoice reference no longer found in accounting system",
        detail: `${docTitle} ${candidateRef} (${found.foundClientName}${found.jobName ? ` - ${found.jobName}` : ""}), ${isCreditNote ? "issued" : "sent"} ${sentDateStr}${amtFmt ? `, ${amtFmt}` : ""}, appears in Pulse confirmed jobs but no longer appears in the accounting system. It may have been deleted or voided - check ${toolLabel} directly.`,
        jobName: found.jobName, endClientName: found.foundClientName, projectCode: found.projectCode, confirmedRow: found.rowNum || "", stableJobKey: candidateRef,
        slotNum: found.slotNum, invoiceRef: candidateRef, amount: amtStr, sentDate: sentDateStr, accountingTool: toolLabel,
        jobType: found.jobType, isRetainer: found.isRetainer,
        ...(found.isVariableRetainer ? { isVariableRetainer: true } : {}),
        ...(found.isFixedRetainerPeriod ? { isFixedRetainerPeriod: true } : {}),
        ...(isCreditNote ? { isCreditNote: true } : {}),
        metadata: {
          jobName: found.jobName, endClientName: found.foundClientName, projectCode: found.projectCode, confirmedRow: found.rowNum || "",
          stableJobKey: candidateRef, slotNum: found.slotNum, invoiceRef: candidateRef, amount: amtStr, sentDate: sentDateStr, accountingTool: toolLabel,
          jobType: found.jobType, isRetainer: found.isRetainer,
          ...(found.isVariableRetainer ? { isVariableRetainer: true } : {}),
          ...(found.isFixedRetainerPeriod ? { isFixedRetainerPeriod: true } : {}),
          ...(isCreditNote ? { isCreditNote: true } : {}),
          clientName
        }
      });
    }
  } catch (e) { }
  return alerts;
}


export async function checkJobStructureErrors_(clientName, clientSheetId, sharedData) {
  if (sharedData?.relationalBundle && Array.isArray(sharedData.relationalBundle.confirmedJobs)) {
    return checkJobStructureErrorsFromEntities_(clientName, sharedData);
  }
  const alerts = [];
  try {
    const data = sharedData?.confirmedDataWide || sharedData?.confirmedData || [];
    if (data.length < 2) return alerts;

    const phase8Meta = sharedData?._phase8Meta || null;
    const enforceSheetSlotLayout =
      !phase8Meta ||
      phase8Meta.clientMode === "sheet" ||
      phase8Meta.sheetBridgeMode === "live";

    const invAmtIdx = [41, 48, 55], expAmtIdx = [76, 83, 90];
    const hasVal = (v) => v !== "" && v !== null && v !== undefined && String(v).trim() !== "";
    const hasInvSlotData = (row, sIdx) => {
      const base = sIdx === 0 ? 41 : sIdx === 1 ? 48 : 55;
      return hasVal(row[base]) || hasVal(row[base + 1]) || hasVal(row[base + 5]);
    };
    const hasExpSlotData = (row, sIdx) => {
      const base = sIdx === 0 ? 75 : sIdx === 1 ? 82 : 89;
      return hasVal(row[base]) || hasVal(row[base + 1]) || hasVal(row[base + 6]);
    };
    const fmtDate = (d) => {
      const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
      return `${d.getDate()}-${months[d.getMonth()]}-${String(d.getFullYear()).slice(-2)}`;
    };

    let r = 1;
    while (r < data.length) {
      const row = data[r];
      const jobClient = String(row[0] || "").trim();
      const jobNameV = String(row[1] || "").trim();
      const projectCode = String(row[2] || "").trim();
      const revenue = row[32], rechargedRaw = row[17], jobType = String(row[35] || "").toLowerCase(), startVal = row[37], endVal = row[38];

      if (!jobClient || !jobNameV || (!hasVal(revenue) && !hasVal(rechargedRaw)) || !hasVal(startVal) || !hasVal(endVal)) { r++; continue; }

      const isRetainer = jobType.includes("retainer");
      const isVarRetainer = isVariableRetainerRow(row);
      const isFixedRetainer = isFixedScheduleRetainer(row);
      const relJob = sharedData?.confirmedJobsByRow?.get(r + 1) || null;
      const periodCount =
        relJob?.id && sharedData?.retainerPeriodsByJobId
          ? (sharedData.retainerPeriodsByJobId.get(relJob.id)?.length || 0)
          : 0;
      const jobRows = collectJobRows_(data, r);
      const hasChildren = jobRows.length > 1;
      const problems = [];
      let hasAutoFixableLayoutIssue = false;
      let hasDomainIssue = false;
      let hasSheetLayoutIssue = false;

      const parsedStart = parseConfirmedDate_(startVal);
      const parsedEnd = parseConfirmedDate_(endVal);

      let isSingleMonth = false;

      if (parsedStart && parsedEnd) {
        if (parsedEnd.getTime() < parsedStart.getTime()) {
          console.log(`\n🚨 FOUND DATE ERROR: ${jobClient} | ${jobNameV}`);
          console.log(`  - startVal: ${startVal} -> parsed: ${parsedStart}`);
          console.log(`  - endVal:   ${endVal} -> parsed: ${parsedEnd}`);
          problems.push(`Job end date (${fmtDate(parsedEnd)}) is before start date (${fmtDate(parsedStart)})`);
          hasDomainIssue = true;
        } else {
          const monthsDiff = computeInclusiveRetainerMonths(parsedStart, parsedEnd, sharedData?.retainerDurationMode || "Raw date rounding");
          isSingleMonth = (monthsDiff === 1);
        }
      } else {
        console.log(`\n⚠️ FAILED TO PARSE DATES: ${jobClient} | ${jobNameV}`);
        console.log(`  - startVal: "${startVal}" -> parsed: ${parsedStart}`);
        console.log(`  - endVal:   "${endVal}" -> parsed: ${parsedEnd}`);
      }

      if (isFixedRetainer && !hasChildren && periodCount === 0 && !isSingleMonth) {
        problems.push(`Retainer job has no scheduled billing entries (single-entry retainers are not allowed)`);
        hasDomainIssue = true;
      }

      if (enforceSheetSlotLayout) {
        for (let jr = 0; jr < jobRows.length; jr++) {
          const jRow = jobRows[jr].row;

          if (isFixedRetainer && (hasVal(jRow[invAmtIdx[1]]) || hasVal(jRow[invAmtIdx[2]]))) {
            const s1Ref = String(jRow[42] || "").trim();
            const s2Ref = String(jRow[49] || "").trim();
            const s3Ref = String(jRow[56] || "").trim();
            const s1Stat = String(jRow[45] || "").toLowerCase();
            const s2Stat = String(jRow[52] || "").toLowerCase();
            const s3Stat = String(jRow[59] || "").toLowerCase();

            const parseAmtNum_ = (v) => {
              if (typeof v === "number") return Number.isFinite(v) ? v : 0;
              const n = parseFloat(String(v ?? "").replace(/[£$€,\s]/g, ""));
              return Number.isFinite(n) ? n : 0;
            };
            const isSlotCreditNote_ = (amtVal, refVal) =>
              parseAmtNum_(amtVal) < -0.004 || /^(?:CN|CR)(?:[-_\s#]|\d)/i.test(String(refVal || "").trim());
            const s2Occ = hasVal(jRow[invAmtIdx[1]]);
            const s3Occ = hasVal(jRow[invAmtIdx[2]]);
            const isExtraSlotsCreditNotesOnly =
              (s2Occ || s3Occ) &&
              (!s2Occ || isSlotCreditNote_(jRow[invAmtIdx[1]], s2Ref)) &&
              (!s3Occ || isSlotCreditNote_(jRow[invAmtIdx[2]], s3Ref));

            const isPartPayment = s1Stat.includes("part") || s2Stat.includes("part") || s3Stat.includes("part") ||
              (s2Ref && s1Ref && (s2Ref === s1Ref || s2Ref.startsWith(s1Ref) || s1Ref.startsWith(s2Ref))) ||
              (s3Ref && s1Ref && (s3Ref === s1Ref || s3Ref.startsWith(s1Ref) || s1Ref.startsWith(s3Ref)));

            if (!isPartPayment && !isExtraSlotsCreditNotesOnly) {
              problems.push(`Retainer has multiple invoices in the same period (only one invoice per period is allowed unless tracking part-payment installments)`);
              hasSheetLayoutIssue = true;
            }
          }
          if (isFixedRetainer && hasChildren && jobRows[jr].isParent) {
            if (hasInvSlotData(jRow, 0) || hasInvSlotData(jRow, 1) || hasInvSlotData(jRow, 2)) {
              problems.push(`Retainer has scheduled billing entries but the parent job also holds an invoice`);
              hasSheetLayoutIssue = true;
            }
            if (hasExpSlotData(jRow, 0) || hasExpSlotData(jRow, 1) || hasExpSlotData(jRow, 2)) {
              problems.push(`Retainer has scheduled billing entries but the parent job also holds a direct cost / expense`);
              hasSheetLayoutIssue = true;
            }
          }
          if (hasInvSlotData(jRow, 1) && !hasInvSlotData(jRow, 0)) {
            problems.push(`Invoice entry has a gap before a populated invoice`);
            hasAutoFixableLayoutIssue = true;
            hasSheetLayoutIssue = true;
          }
          if (hasInvSlotData(jRow, 2) && (!hasInvSlotData(jRow, 0) || !hasInvSlotData(jRow, 1))) {
            problems.push(`Invoice entry has a gap before a populated invoice`);
            hasAutoFixableLayoutIssue = true;
            hasSheetLayoutIssue = true;
          }
          if (hasExpSlotData(jRow, 1) && !hasExpSlotData(jRow, 0)) {
            problems.push(`Expense entry has a gap before a populated expense`);
            hasAutoFixableLayoutIssue = true;
            hasSheetLayoutIssue = true;
          }
          if (hasExpSlotData(jRow, 2) && (!hasExpSlotData(jRow, 0) || !hasExpSlotData(jRow, 1))) {
            problems.push(`Expense entry has a gap before a populated expense`);
            hasAutoFixableLayoutIssue = true;
            hasSheetLayoutIssue = true;
          }
        }

        if (!isFixedRetainer) {
          let firstEmptyInv = null;
          let firstAutoInv = null;
          let reportedInvGap = false;
          let reportedInvOrder = false;

          let firstEmptyExp = null;
          let firstAutoExp = null;
          let reportedExpGap = false;
          let reportedExpOrder = false;

          for (let jr = 0; jr < jobRows.length; jr++) {
            const jRow = jobRows[jr].row;

            for (let sIdx = 0; sIdx < 3; sIdx++) {
              const invBase = sIdx === 0 ? 41 : sIdx === 1 ? 48 : 55;
              const invOccupied = hasInvSlotData(jRow, sIdx);
              const invRef = String(jRow[invBase + 1] || "").trim();
              const isAutoInv = invRef !== "" && /^(PLACE|MANUAL-INV|UNRECON-GAP)/i.test(invRef);
              const isRealInv = invRef !== "" && !isAutoInv && !isPlaceholderInvoice(invRef, jRow[invBase + 4]);

              if (!invOccupied) {
                if (!firstEmptyInv) firstEmptyInv = { jr };
              } else {
                if (firstEmptyInv && firstEmptyInv.jr !== jr && !reportedInvGap) {
                  problems.push(`Empty invoice entry ahead of populated invoice`);
                  reportedInvGap = true;
                  hasAutoFixableLayoutIssue = true;
                  hasSheetLayoutIssue = true;
                }
                if (isAutoInv && !firstAutoInv) {
                  firstAutoInv = { jr };
                } else if (isRealInv && firstAutoInv && !reportedInvOrder) {
                  problems.push(`Real invoice placed after an automatic placeholder`);
                  reportedInvOrder = true;
                  hasAutoFixableLayoutIssue = true;
                  hasSheetLayoutIssue = true;
                }
              }

              const expBase = sIdx === 0 ? 75 : sIdx === 1 ? 82 : 89;
              const expOccupied = hasExpSlotData(jRow, sIdx);
              const expDesc = String(jRow[expBase] || "").trim();
              const expSt = String(jRow[expBase + 5] || "").trim().toLowerCase();
              const expId = String(jRow[expBase + 6] || "").trim();
              const isPaidExp = ["paid", "complete", "part-paid (paid)"].includes(expSt);
              const isAutoExp = !isPaidExp && (/^(PLACE-EXP|PLACE-GAP|MANUAL-ENTRY|MANUAL-GAP|UNRECON-GAP)/i.test(expId) || (!expId && /^placeholder/i.test(expDesc)));
              const isRealExp = Boolean((expId && !isAutoExp && !isPlaceholderExpense(expId, expDesc, expSt)) || isPaidExp);

              if (!expOccupied) {
                if (!firstEmptyExp) firstEmptyExp = { jr };
              } else {
                if (firstEmptyExp && firstEmptyExp.jr !== jr && !reportedExpGap) {
                  problems.push(`Empty expense entry ahead of populated expense`);
                  reportedExpGap = true;
                  hasAutoFixableLayoutIssue = true;
                  hasSheetLayoutIssue = true;
                }
                if (isAutoExp && !firstAutoExp) {
                  firstAutoExp = { jr };
                } else if (isRealExp && firstAutoExp && !reportedExpOrder) {
                  problems.push(`Real expense placed after an automatic placeholder`);
                  reportedExpOrder = true;
                  hasAutoFixableLayoutIssue = true;
                  hasSheetLayoutIssue = true;
                }
              }
            }
          }
        }
      }

      if (problems.length > 0) {
        const problemFootprint = Buffer.from(problems.join("; ")).toString("base64");
        const typeLabel = isVarRetainer ? "Variable Retainer" : (isRetainer ? "Retainer" : "Project");
        const scope = hasSheetLayoutIssue ? (hasDomainIssue ? "mixed" : "sheet") : "domain";
        const sheetBridgeMode = phase8Meta?.sheetBridgeMode || null;
        const heading =
          !hasSheetLayoutIssue && hasDomainIssue
            ? "Job dates or retainer schedule need review"
            : "Job structure doesn't match expected invoice/expense layout";

        alerts.push({
          alertType: "job_structure_error",
          alertKey: `job_structure_error|${clientName}|${jobClient}|${jobNameV}${projectCode ? `|${projectCode}` : ""}|${problemFootprint}`,
          heading,
          detail: `${jobClient} | ${jobNameV}${projectCode ? ` [${projectCode}]` : ""} (${typeLabel}): ${problems.join("; ")}`,
          jobName: jobNameV,
          endClientName: jobClient,
          projectCode,
          confirmedRow: r + 1,
          ...(relJob?.id ? { jobUuid: relJob.id } : {}),
          isRetainer: isFixedRetainer,
          isVariableRetainer: isVarRetainer,
          canAutoTidy: hasAutoFixableLayoutIssue,
          scope,
          sheetBridgeMode,
          metadata: {
            jobName: jobNameV,
            endClientName: jobClient,
            projectCode,
            confirmedRow: r + 1,
            ...(relJob?.id ? { jobUuid: relJob.id } : {}),
            isRetainer: isFixedRetainer,
            isVariableRetainer: isVarRetainer,
            clientName,
            canAutoTidy: hasAutoFixableLayoutIssue,
            scope,
            sheetBridgeMode,
          },
        });
      }
      r += jobRows.length;
    }
  } catch (e) { }
  return alerts;
}


export async function checkDeletedExpenses_(clientName, clientSheetId, masterSheetId, sharedData, sheets) {
  if (sharedData?.relationalBundle && Array.isArray(sharedData.relationalBundle.confirmedJobs)) {
    return checkDeletedExpensesFromEntities_(clientName, clientSheetId, masterSheetId, sharedData);
  }
  const alerts = [];
  try {
    let candidateExpenses = [];
    const sbCtx = await resolveSupabaseSheetContext({ spreadsheetId: clientSheetId || masterSheetId }).catch(() => null);
    if (sbCtx?.clientId && sbCtx.masterMode === "supabase" && sbCtx.comparisonExecMode === "relational") {
      try {
        const disc = await loadRelationalDiscrepancies(sbCtx, { domain: "dir", side: "pulse_vs_app", onlyFlagged: true });
        for (const dRow of disc?.rows || []) {
          if (!dRow.discrepancy_flags?.missing) continue;
          const p = dRow.pulse_snapshot || {};
          const appId = String(p.appId || dRow.entity_key || "").trim();
          if (!appId || isPlaceholderExpense(appId)) continue;
          const row0 = 5 + (Number(dRow.row_index) || 0);
          candidateExpenses.push({
            appId,
            recDateRaw: formatCellForDisplay("master", "DirComp", row0, 116, p.recDate ?? ""),
            jobClientD: String(p.client || "").trim(),
            jobNameD: String(p.job || "").trim(),
            description: String(p.desc || "").trim(),
            grossAmount: parseFloat(String(p.gross || "0").replace(/[£$€,\s]/g, "")) || 0,
          });
        }
      } catch (relErr) {
        console.warn(`[checkDeletedExpenses_] Phase 7A failure (${clientName}):`, relErr?.message);
        sharedData?._failedProactiveTypes?.add?.("deleted_expense");
        candidateExpenses = [];
      }
    }
    if (sbCtx?.comparisonExecMode !== "relational") {
      let wideData = [];
      try {
        const dirCompResp = await sheets.spreadsheets.values.get({ spreadsheetId: masterSheetId, range: "DirComp!DG6:FQ5000" });
        wideData = dirCompResp.data.values || [];
      } catch (e) { return alerts; }
      for (let r = 0; r < wideData.length; r++) {
        const row = wideData[r];
        const appId = String(row[9] || "").trim();
        const missingFlag = String(row[55] || "").trim();
        if (!appId || isPlaceholderExpense(appId) || missingFlag !== "1") continue;
        candidateExpenses.push({
          appId,
          recDateRaw: row[6],
          jobClientD: String(row[0] || "").trim(),
          jobNameD: String(row[1] || "").trim(),
          description: String(row[2] || "").trim(),
          grossAmount: parseFloat(String(row[3] || "0").replace(/[£$€,\s]/g, "")) || 0,
        });
      }
    }

    const now = new Date();
    const bufferMs = 2 * 24 * 60 * 60 * 1000;
    const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    let confData = sharedData?.confirmedDataWide || sharedData?.confirmedData || null;

    const expSlotDefs = [{ ref: 81, amt: 76 }, { ref: 88, amt: 83 }, { ref: 95, amt: 90 }];

    // Fallback index over relational expenses (covers slots >= 4 & unpositioned jobs)
    let relExpByAppId = null;
    if (sharedData?.expensesByJobId instanceof Map && sharedData?.confirmedJobsByRow instanceof Map) {
      relExpByAppId = new Map();
      const jobRowById = new Map();
      const jobById = new Map();
      for (const j of sharedData.confirmedJobsByRow.values()) {
        if (j?.id) jobById.set(j.id, j);
        if (j?.id && j.sheet_row_num !== null && j.sheet_row_num !== undefined && j.sheet_row_num !== "" && Number.isInteger(Number(j.sheet_row_num))) {
          jobRowById.set(j.id, Number(j.sheet_row_num));
        }
      }
      for (const [jId, exps] of sharedData.expensesByJobId.entries()) {
        const baseR = jobRowById.get(jId);
        const jobRec = jobById.get(jId) || null;
        const jobTypeStr = String(jobRec?.job_type || "").toLowerCase();
        const isRet = jobTypeStr.includes("retainer");
        const isVarRet = Boolean(parseVariableRetainerTag(jobRec?.uneven_split || ""));
        for (const exp of exps || []) {
          const eid = String(exp?.external_app_id || exp?.raw_cells?.[6] || "").trim();
          if (!eid || relExpByAppId.has(eid)) continue;
          const hasSlotIdx = exp?.slot_index !== null && exp?.slot_index !== undefined && exp?.slot_index !== "" && Number.isInteger(Number(exp.slot_index));
          const rowOff = Number(exp?.row_offset) || 0;
          relExpByAppId.set(eid, {
            foundRow: Number.isInteger(baseR) ? baseR + rowOff : null,
            foundSlot: hasSlotIdx ? Number(exp.slot_index) + 1 : 1,
            jobType: isRet ? "Retainer" : "Project",
            isRetainer: isRet,
            isVariableRetainer: isVarRet,
            isFixedRetainerPeriod: Boolean(isRet && !isVarRet && rowOff > 0),
          });
        }
      }
    }

    for (const item of candidateExpenses) {
      const { appId, recDateRaw, jobClientD, jobNameD, description, grossAmount } = item;

      const recDateObj = recDateRaw instanceof Date ? recDateRaw : new Date(recDateRaw);
      const recDateValid = !isNaN(recDateObj.getTime());
      if (recDateValid && (now.getTime() - recDateObj.getTime() < bufferMs)) continue;

      const recDateStr = recDateValid ? `${String(recDateObj.getDate()).padStart(2, '0')}-${months[recDateObj.getMonth()]}-${String(recDateObj.getFullYear()).slice(-2)}` : String(recDateRaw || "(unknown)");

      let foundRow = null, foundSlot = null, foundMeta = null;
      if (confData === null) {
        if (sheets) {
          try {
            const confResp = await sheets.spreadsheets.values.get({ spreadsheetId: clientSheetId, range: "Confirmed!A1:CR5000" });
            confData = confResp.data.values || [];
          } catch (e) { confData = []; }
        } else {
          confData = [];
        }
      }
      for (let cr = 1; cr < confData.length && !foundRow; cr++) {
        const crow = confData[cr];
        for (let s = 0; s < expSlotDefs.length; s++) {
          if (String(crow[expSlotDefs[s].ref] || "").trim() === appId) {
            let parentIdx = cr;
            while (parentIdx > 1 && !hasNonZeroMoney_(confData[parentIdx]?.[32]) && !confData[parentIdx]?.[37]) parentIdx--;
            const pRow = confData[parentIdx] || crow;
            const pIsRet = String(pRow[35] || "").toLowerCase().includes("retainer");
            foundRow = cr + 1; foundSlot = s + 1;
            foundMeta = {
              jobType: pIsRet ? "Retainer" : "Project",
              isRetainer: pIsRet,
              isVariableRetainer: isVariableRetainerRow(pRow),
              isFixedRetainerPeriod: Boolean(isFixedScheduleRetainer(pRow) && cr > parentIdx),
            };
            break;
          }
        }
      }
      if (!foundRow && relExpByAppId?.has(appId)) {
        const relMatch = relExpByAppId.get(appId);
        foundRow = relMatch.foundRow;
        foundSlot = relMatch.foundSlot;
        foundMeta = relMatch;
      }

      const isOutgoings = !foundRow && jobClientD.toLowerCase() === "outgoings";
      const toolLabelExp = formatAccountingToolName_(sharedData?.accountingTool);
      alerts.push({
        alertType: "deleted_expense", alertKey: `deleted_expense|${clientName}|${appId}`,
        heading: "Expense reference no longer found in accounting system",
        detail: `Expense ${appId} (${jobClientD}${jobNameD ? ` - ${jobNameD}` : ""})${description ? `, ${description}` : ""}, received ${recDateStr}${grossAmount > 0 ? `, £${grossAmount.toFixed(2)}` : ""}${foundRow ? " in Pulse" : ""} but no longer appears in the accounting system. It may have been deleted or voided - check ${toolLabelExp} directly.`,
        jobName: jobNameD, endClientName: jobClientD, confirmedRow: foundRow || "", slotNum: foundSlot || null,
        stableJobKey: appId, description, amount: grossAmount || "", recDate: recDateStr, isOutgoings, accountingTool: toolLabelExp,
        ...(foundMeta ? { jobType: foundMeta.jobType, isRetainer: foundMeta.isRetainer, ...(foundMeta.isVariableRetainer ? { isVariableRetainer: true } : {}), ...(foundMeta.isFixedRetainerPeriod ? { isFixedRetainerPeriod: true } : {}) } : {}),
        metadata: {
          expRef: appId,
          confirmedRow: foundRow || null,
          slotNum: foundSlot || null,
          endClientName: jobClientD,
          jobName: jobNameD,
          description,
          amount: grossAmount || "",
          recDate: recDateStr,
          isOutgoings,
          accountingTool: toolLabelExp,
          ...(foundMeta ? { jobType: foundMeta.jobType, isRetainer: foundMeta.isRetainer, ...(foundMeta.isVariableRetainer ? { isVariableRetainer: true } : {}), ...(foundMeta.isFixedRetainerPeriod ? { isFixedRetainerPeriod: true } : {}) } : {}),
        },
      });
    }
  } catch (e) { }
  return alerts;
}


export async function checkUnreceivedExpenses_(clientName, clientSheetId, sharedData) {
  if (sharedData?.relationalBundle && Array.isArray(sharedData.relationalBundle.confirmedJobs)) {
    return checkUnreceivedExpensesFromEntities_(clientName, sharedData);
  }
  const alerts = [];
  try {
    const data = sharedData?.confirmedDataWide || sharedData?.confirmedData || [];
    if (data.length < 2) return alerts;
    const today = sharedData?.now instanceof Date ? new Date(sharedData.now) : new Date(); today.setHours(0, 0, 0, 0);
    const graceDays = parsePostMonthEndAlertDays(sharedData?.postMonthEndAlertDays, DEFAULT_POST_MONTH_END_ALERT_DAYS);
    const FIVE_DAYS_MS = graceDays * 24 * 60 * 60 * 1000;
    const TWO_WEEKS_MS = 14 * 24 * 60 * 60 * 1000;
    const SIXTY_DAYS_MS = 60 * 24 * 60 * 60 * 1000;
    const TOLERANCE = 1.00;
    const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const fmtDate = (d) => `${d.getDate()}-${months[d.getMonth()]}-${String(d.getFullYear()).slice(-2)}`;
    const expSlots = [
      { desc: 75, amt: 76, rec: 77, st: 79, ref: 81 },
      { desc: 82, amt: 83, rec: 84, st: 86, ref: 88 },
      { desc: 89, amt: 90, rec: 91, st: 93, ref: 95 },
    ];

    let r = 1;
    while (r < data.length) {
      const row = data[r];
      const revenue = row[32], directCosts = row[33], jobType = String(row[35] || "").toLowerCase(), startVal = row[37], endVal = row[38];

      if (!revenue || !startVal) { r++; continue; }

      const directCostsAmt = parseFloat(String(directCosts || "0").replace(/[£$€,\s]/g, "")) || 0;
      if (directCostsAmt <= 0) { r += collectJobRows_(data, r).length; continue; }

      const jobClient = String(row[0] || "").trim(), jobName = String(row[1] || "").trim(), projectCode = String(row[2] || "").trim();
      if (!jobName) { r++; continue; }

      const jobRows = collectJobRows_(data, r);
      if (isFixedScheduleRetainer(row)) {
        const startDate = parseConfirmedDate_(startVal);
        const endIsNoEnd = isNoEndDateSentinel(endVal);
        const jobEndDate = !endIsNoEnd ? parseConfirmedDate_(endVal) : null;
        const jobEndFinite = Boolean(jobEndDate && jobEndDate.getFullYear() < 2035);
        const revenueAmt = parseFloat(String(revenue || "0").replace(/[£$€,\s]/g, "")) || 0;
        const childRows = jobRows.filter((jr) => !jr.isParent);
        const stableKey = buildStableJobKey_(jobClient, jobName, projectCode, startVal, endVal);

        if (childRows.length === 0) {
          if (jobEndFinite && (today.getTime() - jobEndDate.getTime()) > FIVE_DAYS_MS) {
            let totalRealReceived = 0, placeholderCount = 0, placeholderTotal = 0;
            for (let s = 0; s < expSlots.length; s++) {
              const amtRaw = row[expSlots[s].amt];
              if (amtRaw === "" || amtRaw === null || amtRaw === undefined) continue;
              const amtNum = parseFloat(String(amtRaw).replace(/[£$€,\s]/g, "")) || 0;
              if (amtNum === 0) continue;
              const refVal = String(row[expSlots[s].ref] || "").trim();
              if (isPlaceholderExpense(refVal, row[expSlots[s].desc], row[expSlots[s].st])) { placeholderCount++; placeholderTotal += amtNum; }
              else { totalRealReceived += amtNum; }
            }
            const unreceived = Math.round((directCostsAmt - totalRealReceived) * 100) / 100;
            if (unreceived > TOLERANCE) {
              const placeholderNote = placeholderCount > 0 ? ` Note: ${placeholderCount} expense(s) totalling £${placeholderTotal.toFixed(2)} are placeholders - these are not counted as received.` : "";
              alerts.push({
                alertType: "unreceived_expenses",
                alertKey: `unreceived_expenses|${clientName}|${jobClient || ""}|${stableKey}|unrec:${unreceived.toFixed(2)}|budget:${directCostsAmt.toFixed(2)}|ph:${placeholderCount}`,
                legacyAlertKey: `unreceived_expenses|${clientName}|${jobClient || ""}|${stableKey}`,
                stableJobKey: stableKey,
                jobType: "Retainer",
                isRetainer: true,
                recognitionSource: "job_budget",
                recognisedDirectCosts: directCostsAmt.toFixed(2),
                heading: "Completed retainer has unreceived expenses",
                detail: `${jobClient} | ${jobName}${projectCode ? ` [${projectCode}]` : ""}: job ended ${fmtDate(jobEndDate)}, direct cost budget = £${directCostsAmt.toFixed(2)}, real received expenses (excl. estimates/gaps) = £${totalRealReceived.toFixed(2)} - £${unreceived.toFixed(2)} unreceived.${placeholderNote}`,
                jobName, endClientName: jobClient, projectCode, confirmedRow: r + 1, directCosts: directCostsAmt.toFixed(2), baseMonthlyDirectCosts: directCostsAmt.toFixed(2), endDate: fmtDate(jobEndDate), unreceivedAmount: String(unreceived.toFixed(2)), placeholderCount: String(placeholderCount), placeholderTotal: String(placeholderTotal.toFixed(2)),
                metadata: { jobClient, jobName, endClientName: jobClient, projectCode, confirmedRow: r + 1, jobType: "Retainer", isRetainer: true, recognitionSource: "job_budget", recognisedDirectCosts: directCostsAmt.toFixed(2), directCosts: directCostsAmt.toFixed(2), baseMonthlyDirectCosts: directCostsAmt.toFixed(2), endDate: fmtDate(jobEndDate), unreceivedAmount: String(unreceived.toFixed(2)), placeholderCount: String(placeholderCount), placeholderTotal: String(placeholderTotal.toFixed(2)), stableJobKey: stableKey },
              });
            }
          }
          r += jobRows.length;
          continue;
        }

        if (startDate) {
          const baseStartYmVal = startDate.getFullYear() * 12 + startDate.getMonth();
          let cumulativePrevMonths = 0;
          for (let ci = 0; ci < childRows.length; ci++) {
            const cr = childRows[ci];
            const mult = detectPeriodMultiplier_(cr.row, revenueAmt);
            const schedStartYmVal = baseStartYmVal + cumulativePrevMonths;
            cumulativePrevMonths += mult;
            const startYr = Math.floor(schedStartYmVal / 12);
            const startMo0 = ((schedStartYmVal % 12) + 12) % 12;
            const endYmVal = schedStartYmVal + mult - 1;
            const endYr = Math.floor(endYmVal / 12);
            const endMo0 = ((endYmVal % 12) + 12) % 12;
            const monthEndDate = new Date(endYr, endMo0 + 1, 0);
            monthEndDate.setHours(0, 0, 0, 0);
            const periodEndDate = (ci === childRows.length - 1 && jobEndFinite && jobEndDate > monthEndDate) ? jobEndDate : monthEndDate;
            if ((today.getTime() - periodEndDate.getTime()) <= FIVE_DAYS_MS) continue;

            const periodYm = `${startYr}-${String(startMo0 + 1).padStart(2, "0")}`;
            const periodLabel = mult > 1 ? `${months[startMo0]} ${startYr}–${months[endMo0]} ${endYr}` : `${months[startMo0]} ${startYr}`;
            const childSheetRow = cr.sheetRow;
            const ovAmt = sharedData?.periodDirectCostOverridesByRow?.[childSheetRow];
            const expectedAmt = typeof ovAmt === "number" && Number.isFinite(ovAmt) && ovAmt >= 0 ? ovAmt : directCostsAmt * mult;
            if (expectedAmt <= 0) continue;

            let totalRealReceived = 0, placeholderCount = 0, placeholderTotal = 0;
            for (let s = 0; s < expSlots.length; s++) {
              const amtRaw = cr.row[expSlots[s].amt];
              if (amtRaw === "" || amtRaw === null || amtRaw === undefined) continue;
              const amtNum = parseFloat(String(amtRaw).replace(/[£$€,\s]/g, "")) || 0;
              if (amtNum === 0) continue;
              const refVal = String(cr.row[expSlots[s].ref] || "").trim();
              if (isPlaceholderExpense(refVal, cr.row[expSlots[s].desc], cr.row[expSlots[s].st])) { placeholderCount++; placeholderTotal += amtNum; }
              else { totalRealReceived += amtNum; }
            }
            const unreceived = Math.round((expectedAmt - totalRealReceived) * 100) / 100;
            if (unreceived > TOLERANCE) {
              const recSnap = computeFixedRetainerPeriodRecognitionSnapshot_({
                periodInvoices: extractSheetRowInvoiceSlotsForFx_(cr.row),
                periodExpenses: extractSheetRowExpensesForRec_(cr.row),
                baseMonthlyRevenue: revenueAmt,
                baseMonthlyDirectCosts: directCostsAmt,
                rowInterval: mult,
              });
              const placeholderNote = placeholderCount > 0 ? ` Note: ${placeholderCount} expense(s) totalling £${placeholderTotal.toFixed(2)} are placeholders - these are not counted as received.` : "";
              const periodStableKey = `${stableKey}|period:${periodYm}`;
              alerts.push({
                alertType: "unreceived_expenses",
                alertKey: `unreceived_expenses|${clientName}|${jobClient || ""}|${periodStableKey}|unrec:${unreceived.toFixed(2)}|budget:${expectedAmt.toFixed(2)}|ph:${placeholderCount}`,
                legacyAlertKey: `unreceived_expenses|${clientName}|${jobClient || ""}|${periodStableKey}`,
                stableJobKey: periodStableKey,
                jobType: "Retainer", isRetainer: true, isFixedRetainerPeriod: true, ...recSnap, periodIndex: ci, rowOffset: ci + 1, periodYm, periodLabel,
                baseMonthlyDirectCosts: directCostsAmt.toFixed(2),
                heading: "Completed retainer period has unreceived expenses",
                detail: `${jobClient} | ${jobName}${projectCode ? ` [${projectCode}]` : ""} (${periodLabel}): period ended ${fmtDate(periodEndDate)}, direct cost budget = £${expectedAmt.toFixed(2)}, real received expenses (excl. estimates/gaps) = £${totalRealReceived.toFixed(2)} - £${unreceived.toFixed(2)} unreceived.${placeholderNote}`,
                jobName, endClientName: jobClient, projectCode, confirmedRow: childSheetRow, directCosts: expectedAmt.toFixed(2), endDate: fmtDate(periodEndDate), unreceivedAmount: String(unreceived.toFixed(2)), placeholderCount: String(placeholderCount), placeholderTotal: String(placeholderTotal.toFixed(2)),
                metadata: { jobClient, jobName, endClientName: jobClient, projectCode, confirmedRow: childSheetRow, jobType: "Retainer", isRetainer: true, isFixedRetainerPeriod: true, ...recSnap, periodIndex: ci, rowOffset: ci + 1, periodYm, periodLabel, baseMonthlyDirectCosts: directCostsAmt.toFixed(2), directCosts: expectedAmt.toFixed(2), endDate: fmtDate(periodEndDate), unreceivedAmount: String(unreceived.toFixed(2)), placeholderCount: String(placeholderCount), placeholderTotal: String(placeholderTotal.toFixed(2)), stableJobKey: periodStableKey },
              });
            }
          }
        }
        r += jobRows.length;
        continue;
      }

      const isVarRet = isVariableRetainerRow(row);
      const endIsNoEnd = !endVal || isNoEndDateSentinel(endVal);
      const endDate = !endIsNoEnd ? parseConfirmedDate_(endVal) : null;
      const endDateFinite = Boolean(endDate && endDate.getFullYear() < 2035);
      const startDate = parseConfirmedDate_(startVal);

      let expTriggerKind = "";
      const displayEndDate = endDateFinite ? fmtDate(endDate) : "No end date";
      if (isVarRet) {
        if (!endDateFinite || (today.getTime() - endDate.getTime()) <= FIVE_DAYS_MS) { r += jobRows.length; continue; }
        expTriggerKind = "var_retainer";
      } else if (endDateFinite && (today.getTime() - endDate.getTime()) > TWO_WEEKS_MS) {
        expTriggerKind = "completed";
      } else if (!endDateFinite) {
        if (!startDate) { r += jobRows.length; continue; }
        let latestAnchor = startDate;
        for (let jr = 0; jr < jobRows.length; jr++) {
          for (let s = 0; s < expSlots.length; s++) {
            const rd = parseConfirmedDate_(jobRows[jr].row[expSlots[s].rec]);
            if (rd && rd > latestAnchor) latestAnchor = rd;
          }
        }
        if ((today.getTime() - latestAnchor.getTime()) > SIXTY_DAYS_MS) {
          expTriggerKind = "open_ended";
        } else {
          r += jobRows.length; continue;
        }
      } else {
        let overdueMilestoneAmt = 0;
        for (let jr = 0; jr < jobRows.length; jr++) {
          const jRow = jobRows[jr].row;
          for (let s = 0; s < expSlots.length; s++) {
            const amtRaw = jRow[expSlots[s].amt];
            if (amtRaw === "" || amtRaw === null || amtRaw === undefined) continue;
            const amtNum = parseFloat(String(amtRaw).replace(/[£$€,\s]/g, "")) || 0;
            if (amtNum <= 0.005) continue;
            const idStr = String(jRow[expSlots[s].ref] || "").trim();
            const descStr = String(jRow[expSlots[s].desc] || "").trim();
            const stStr = String(jRow[expSlots[s].st] || "").trim();
            if (/^PLACE-EXP/i.test(idStr)) continue;
            if (!idStr && !descStr && !stStr) continue;
            if (!isPlaceholderExpense(idStr, descStr, stStr) && !isDraftExpense(idStr, stStr)) continue;
            const rd = parseConfirmedDate_(jRow[expSlots[s].rec]);
            if (rd && (today.getTime() - rd.getTime()) > TWO_WEEKS_MS) overdueMilestoneAmt += amtNum;
          }
        }
        if (overdueMilestoneAmt > TOLERANCE) {
          expTriggerKind = "overdue_milestone";
        } else {
          r += jobRows.length; continue;
        }
      }

      let totalRealReceived = 0, placeholderCount = 0, placeholderTotal = 0;

      for (let jr = 0; jr < jobRows.length; jr++) {
        const jRow = jobRows[jr].row;
        for (let s = 0; s < expSlots.length; s++) {
          const amtRaw = jRow[expSlots[s].amt];
          if (amtRaw === "" || amtRaw === null || amtRaw === undefined) continue;
          const amtNum = parseFloat(String(amtRaw).replace(/[£$€,\s]/g, "")) || 0;
          if (amtNum === 0) continue;
          const refVal = String(jRow[expSlots[s].ref] || "").trim();
          if (isPlaceholderExpense(refVal, jRow[expSlots[s].desc], jRow[expSlots[s].st])) {
            placeholderCount++; placeholderTotal += amtNum;
          } else { totalRealReceived += amtNum; }
        }
      }

      const unreceived = Math.round((directCostsAmt - totalRealReceived) * 100) / 100;
      if (unreceived > TOLERANCE) {
        const placeholderNote = placeholderCount > 0 ? ` Note: ${placeholderCount} expense(s) totalling £${placeholderTotal.toFixed(2)} are placeholders - these are not counted as received.` : "";
        const stableKey = buildStableJobKey_(jobClient, jobName, projectCode, startVal, endVal);
        const heading = expTriggerKind === "var_retainer"
          ? "Completed retainer month has unreceived expenses"
          : expTriggerKind === "open_ended"
            ? "Open-ended job has unreceived expenses"
            : expTriggerKind === "overdue_milestone"
              ? "Ongoing job has overdue expected direct cost"
              : "Completed job has unreceived expenses";
        const statusPhrase = expTriggerKind === "var_retainer"
          ? `month ended ${displayEndDate}`
          : expTriggerKind === "open_ended"
            ? "open-ended job has had no direct cost activity for over 60 days"
            : expTriggerKind === "overdue_milestone"
              ? `expected direct cost date is over 14 days overdue (job ends ${displayEndDate})`
              : `job ended ${displayEndDate}`;
        alerts.push({
          alertType: "unreceived_expenses",
          alertKey: `unreceived_expenses|${clientName}|${jobClient || ""}|${stableKey}|unrec:${unreceived.toFixed(2)}|budget:${directCostsAmt.toFixed(2)}|ph:${placeholderCount}`,
          legacyAlertKey: `unreceived_expenses|${clientName}|${jobClient || ""}|${stableKey}`,
          stableJobKey: stableKey,
          jobType: isVarRet ? "Retainer" : "Project",
          isRetainer: isVarRet,
          recognitionSource: "job_budget",
          recognisedDirectCosts: directCostsAmt.toFixed(2),
          ...(isVarRet ? { isVariableRetainer: true } : {}),
          ...(expTriggerKind === "open_ended" ? { isOpenEndedProject: true } : {}),
          ...(expTriggerKind === "overdue_milestone" ? { isOverdueProjectMilestone: true } : {}),
          heading,
          detail: `${jobClient} | ${jobName}${projectCode ? ` [${projectCode}]` : ""}: ${statusPhrase}, direct cost budget = £${directCostsAmt.toFixed(2)}, real received expenses (excl. estimates/gaps) = £${totalRealReceived.toFixed(2)} - £${unreceived.toFixed(2)} unreceived.${placeholderNote}`,
          jobName, endClientName: jobClient, projectCode, confirmedRow: r + 1, directCosts: directCostsAmt.toFixed(2), endDate: displayEndDate, unreceivedAmount: String(unreceived.toFixed(2)), placeholderCount: String(placeholderCount), placeholderTotal: String(placeholderTotal.toFixed(2)),
          metadata: {
            jobClient, jobName, endClientName: jobClient, projectCode, confirmedRow: r + 1,
            jobType: isVarRet ? "Retainer" : "Project",
            isRetainer: isVarRet,
            recognitionSource: "job_budget",
            recognisedDirectCosts: directCostsAmt.toFixed(2),
            ...(isVarRet ? { isVariableRetainer: true } : {}),
            ...(expTriggerKind === "open_ended" ? { isOpenEndedProject: true } : {}),
            ...(expTriggerKind === "overdue_milestone" ? { isOverdueProjectMilestone: true } : {}),
            directCosts: directCostsAmt.toFixed(2), endDate: displayEndDate, unreceivedAmount: String(unreceived.toFixed(2)), placeholderCount: String(placeholderCount), placeholderTotal: String(placeholderTotal.toFixed(2)), stableJobKey: stableKey
          },
        });
      }
      r += jobRows.length;
    }
  } catch (e) { }
  return alerts;
}


function cleanAutoLogVal_(v) {
  if (!v) return "";
  let s = String(v).trim();
  if ((s.startsWith("'") && s.endsWith("'")) || (s.startsWith('"') && s.endsWith('"'))) {
    s = s.slice(1, -1).trim();
  }
  return s;
}

function normalizeAutoLogFieldName_(rawField) {
  const f = rawField.toLowerCase().trim();
  if (f.includes("day") || f.includes("extend")) return "invoice_days_to_pay";
  if (f.includes("paid date") || f.includes("fully paid")) return "invoice_paid_date";
  if (f.includes("client") || f.includes("customer")) return "client_name";
  if (f.includes("copied status") || f.includes("copied to conf")) return "copied_status";
  if (f.includes("revenue") || f.includes("amount")) return "amount";
  if (f.includes("status")) return "status";
  if (f.includes("date moved") || f.includes("sent date") || f.includes("invoice date")) return "invoice_date";
  return f.replace(/[^a-z0-9_]/g, "_");
}

function extractEntityFromAutoLogLine_(line) {
  const invMatch = line.match(/(?:Inv(?:oice)?\s*(?:#|no\.?)?\s*[:#]?\s*([A-Za-z0-9\-_]+))/i);
  let invNo = "";
  if (invMatch) {
    const candidate = invMatch[1].replace(/^#/, "").trim();
    if (candidate.toLowerCase() !== "s" && candidate.toLowerCase() !== "summary" && /\d/.test(candidate)) {
      invNo = candidate;
    }
  }

  const rowMatch = line.match(/Row\s*(\d+)/i);
  const rowNo = rowMatch ? rowMatch[1].trim() : "";

  let jobName = "";
  let endClientName = "";
  const clientJobMatch = line.match(/(?:Row\s*\d+,\s*|\(\s*)([^|\n]+)\s*\|\s*((?:[^,\n\-:\(\)]+|\([^,\n\-:\(\)]*\))+)/);
  if (clientJobMatch) {
    endClientName = clientJobMatch[1].trim();
    jobName = clientJobMatch[2].trim();
  }

  const slotMatch = line.match(/Slot\s*(\d+)/i);
  const slotNo = slotMatch ? slotMatch[1].trim() : "";

  return { invNo, rowNo, endClientName, jobName, slotNo };
}

function parseAutoLogLineTransitions_(line) {
  if (!line || !line.includes("->")) return [];
  const results = [];
  const matchedSpans = [];
  const seen = new Set();

  const recordMatch = (rawField, rawFrom, rawTo, span) => {
    const field = rawField.trim();
    const fromVal = cleanAutoLogVal_(rawFrom);
    const toVal = cleanAutoLogVal_(rawTo);
    if (field.length > 35 || !fromVal || !toVal || fromVal.toLowerCase() === toVal.toLowerCase()) {
      return;
    }
    const dedupKey = `${normalizeAutoLogFieldName_(field)}|${fromVal.toLowerCase()}|${toVal.toLowerCase()}`;
    if (seen.has(dedupKey)) return;
    seen.add(dedupKey);
    results.push({ rawField: field, fromVal, toVal });
    if (span) matchedSpans.push(span);
  };

  // Pass 1: colon-separated field with single-quoted values (supports colons/apostrophes inside quotes and parens/symbols in field names)
  const pQuoted = /(?:[-–•,\n:]|^)\s*([A-Za-z0-9\s()%#&/_]+?)\s*:\s*'((?:[^'\r\n]|'(?!\s*(?:->|[,;\r\n]|$)))+)'\s*->\s*'((?:[^'\r\n]|'(?!\s*(?:->|[,;\r\n]|$)))+)'(?=\s*(?:[\r\n,;]|$))/g;
  let m;
  while ((m = pQuoted.exec(line)) !== null) {
    recordMatch(m[1], m[2], m[3], [m.index, m.index + m[0].length]);
  }

  // Pass 2: colon-separated field with unquoted fallback values
  const pUnquoted = /(?:[-–•,\n:]|^)\s*([A-Za-z0-9\s()%#&/_]+?)\s*:\s*([^':\r\n]+?)\s*->\s*([^':\r\n;]+?)(?=\s*(?:[\r\n,;]|$))/g;
  while ((m = pUnquoted.exec(line)) !== null) {
    const start = m.index;
    const end = m.index + m[0].length;
    if (matchedSpans.some(([qs, qe]) => start < qe && end > qs)) continue;
    recordMatch(m[1], m[2], m[3], [start, end]);
  }

  // Pass 3: colonless legacy patterns ("Extended days", "Date moved")
  const p2 = /(?:[-–•,:\n]|^)\s*(Extended days|Date moved)\s+('?[^':\r\n]+?'?)\s*->\s*('?[^':\r\n;]+?'?)(?=\s*(?:[\r\n,;]|$))/gi;
  while ((m = p2.exec(line)) !== null) {
    const start = m.index;
    const end = m.index + m[0].length;
    if (matchedSpans.some(([qs, qe]) => start < qe && end > qs)) continue;
    recordMatch(m[1], m[2], m[3], [start, end]);
  }

  return results;
}

export async function checkAutoLogErrors_(clientName, masterSheetId, sharedData) {
  if (sharedData?.relationalBundle && Array.isArray(sharedData.relationalBundle.automationLogEntries)) {
    return checkAutoLogErrorsFromEntities_(clientName, sharedData);
  }
  const alerts = [];
  try {
    const rawData = sharedData?.autoLogData || [];
    const data = rawData.slice(0, 100);
    const gasLocks = sharedData?.gasLocks || null;
    if (!data.length && !gasLocks) return alerts;

    const errorRegex = /error:\s*([^\n\r]+)/i;
    const errorsBySignature = new Map();

    const normalizeSignature = (text) =>
      String(text || "")
        .replace(/\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}:\d{2}[^\s]*/g, "")
        .replace(/;\s*started at\s+\d{1,2}:\d{2}/gi, "")
        .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "")
        .replace(/\s+/g, " ")
        .trim()
        .toLowerCase()
        .slice(0, 80);

    for (let r = 0; r < data.length; r++) {
      const row = data[r];
      const timestamp = row[0];
      const category = String(row[1] || "").trim();
      const summary = String(row[2] || "").trim();
      const details = String(row[3] || "").trim();

      if (details.includes("[CRM Sync Guard]") || summary.toLowerCase().includes("crm sync paused")) {
        continue;
      }

      // Extract error text, prioritizing the richer/more descriptive message
      const detailsMatch = details.match(errorRegex);
      const summaryMatch = summary.match(errorRegex);

      let rawErrorText = "";
      if (detailsMatch && detailsMatch[1]?.trim()) {
        const detailsErr = detailsMatch[1].trim();
        const summaryErr = summaryMatch ? summaryMatch[1]?.trim() : "";
        if (!summaryErr || detailsErr.length >= summaryErr.length) {
          rawErrorText = detailsErr;
        } else {
          rawErrorText = summaryErr;
        }
      } else if (summaryMatch && summaryMatch[1]?.trim()) {
        const summaryErr = summaryMatch[1].trim();
        if (details && !details.toLowerCase().includes(summaryErr.toLowerCase())) {
          rawErrorText = `${summaryErr} - ${details}`;
        } else if (details && details.length > summaryErr.length) {
          rawErrorText = details;
        } else {
          rawErrorText = summaryErr;
        }
      } else {
        const combinedText = `${summary}\n${details}`;
        const match = combinedText.match(errorRegex);
        if (match && match[1]?.trim()) {
          rawErrorText = match[1].trim();
        }
      }

      rawErrorText = rawErrorText.replace(/[\r\n]+/g, " ").trim();
      if (!rawErrorText) continue;

      const cleanSignature = normalizeSignature(rawErrorText);
      const tsStr = timestamp instanceof Date ? timestamp.toISOString() : String(timestamp || "");
      const detailsText = (details || rawErrorText).slice(0, 500);

      if (!errorsBySignature.has(cleanSignature)) {
        errorsBySignature.set(cleanSignature, {
          latestTs: tsStr,
          count: 1,
          category,
          summary,
          errorText: rawErrorText,
          detailsSnippet: detailsText,
        });
      } else {
        const item = errorsBySignature.get(cleanSignature);
        item.count += 1;
      }
    }

    // Also include any stale/timed-out GAS lock detected in DataChgAlert!B4:I4 before AutoLog self-heal completes
    if (gasLocks && typeof gasLocks === "object") {
      for (const lockKey of ["invoice", "expense", "crm"]) {
        const staleTimeout = gasLocks[lockKey]?.staleTimeout;
        if (!staleTimeout || !staleTimeout.errorText) continue;
        const cleanSig = normalizeSignature(staleTimeout.errorText);
        if (!errorsBySignature.has(cleanSig)) {
          errorsBySignature.set(cleanSig, {
            latestTs: staleTimeout.startedAt || new Date().toISOString(),
            count: 1,
            category: staleTimeout.category || lockKey.toUpperCase(),
            summary: staleTimeout.summary || "Error: Sequence Timeout",
            errorText: staleTimeout.errorText,
            detailsSnippet: `Error: ${staleTimeout.errorText}`,
          });
        }
      }
    }

    for (const [signature, info] of errorsBySignature.entries()) {
      const countNote = info.count > 1 ? ` (occurred ${info.count} times in last 100 logs)` : "";
      alerts.push({
        alertType: "autolog_error",
        alertKey: `autolog_error|${clientName}|${signature}`,
        legacyAlertKey: `autolog_error|${clientName}|${signature}`,
        heading: `Automation error${info.category ? ` in ${info.category}` : ""}`,
        detail: `Error in AutoLog: "${info.errorText}"${countNote}. Latest: ${info.latestTs || "recently"}.`,
        clientName,
        timestamp: info.latestTs,
        category: info.category,
        summary: info.summary,
        errorSnippet: info.errorText,
        occurrenceCount: String(info.count),
        detailsSnippet: info.detailsSnippet,
        rawSnippet: info.detailsSnippet,
      });
    }
  } catch (e) {
    console.error(`Error in checkAutoLogErrors_ for ${clientName}:`, e.message);
  }
  return alerts;
}


export async function checkRetroactiveOutgoingsChanges_(clientName, masterSheetId, sharedData) {
  if (sharedData?.relationalBundle && Array.isArray(sharedData.relationalBundle.automationLogEntries)) {
    return checkRetroactiveOutgoingsChangesFromEntities_(clientName, sharedData);
  }
  const alerts = [];
  try {
    const rawData = sharedData?.autoLogData || [];
    const data = rawData.slice(0, 100);
    if (!data.length) return alerts;

    const fyStartDateRaw =
      sharedData?.relationalBundle?.tenantKeyInfo?.fy_start_date ||
      sharedData?.keyInfo?.fy_start_date ||
      "";
    const seenSummaries = new Set();
    for (let r = 0; r < data.length; r++) {
      const row = data[r];
      const timestamp = row[0];
      const category = String(row[1] || "").trim();
      const summary = String(row[2] || "").trim();
      const details = String(row[3] || "").trim();

      if (details.includes("[CRM Sync Guard]") || summary.toLowerCase().includes("crm sync paused")) {
        continue;
      }

      // Detect P&L Outgoings updates from automated sequence or bank transaction fallbacks
      const isOutgoingsUpdate = summary.toLowerCase().startsWith("p&l outgoings updated:");
      const isBankTxnFallback = summary.toLowerCase().includes("bank transaction added from unreconciled") ||
        summary.toLowerCase().includes("bank transaction added from unrecon");

      if (isOutgoingsUpdate || isBankTxnFallback) {
        const dedupeKey = summary.toLowerCase();
        if (seenSummaries.has(dedupeKey)) continue;
        seenSummaries.add(dedupeKey);

        const tsStr = timestamp instanceof Date ? timestamp.toISOString() : String(timestamp || "");
        const alertKey = `retroactive_outgoings_update|${clientName}|${summary}`;
        const yeLink = classifyRetroactiveOutgoingsYeJournalLink({ summary, details, fyStartDateRaw });

        alerts.push({
          alertType: "retroactive_outgoings_update",
          alertKey,
          legacyAlertKey: alertKey,
          severity: "info",
          category: "Expenses",
          heading: summary,
          title: summary,
          detail: details,
          clientName,
          timestamp: tsStr,
          metadata: {
            summary,
            details,
            timestamp: tsStr,
            ...(yeLink.isYeJournalDriven
              ? {
                  yeJournalOrigin: yeLink.yeJournalOrigin,
                  yeJournalLabel: yeLink.yeJournalLabel,
                  yeJournalPeriodYm: yeLink.yeJournalPeriodYm,
                }
              : {}),
          }
        });
      }
    }
  } catch (e) {
    console.error(`Error in checkRetroactiveOutgoingsChanges_ for ${clientName}:`, e.message);
  }
  return alerts;
}


export function parseAutoLogTimestampMs_(ts) {
  if (!ts) return null;
  if (ts instanceof Date) {
    const t = ts.getTime();
    return Number.isNaN(t) ? null : t;
  }
  if (typeof ts === "number" && Number.isFinite(ts) && ts > 20000 && ts < 90000) {
    const dt = serialToDate(ts);
    return dt && !Number.isNaN(dt.getTime()) ? dt.getTime() : null;
  }
  const str = String(ts).trim();
  if (!str) return null;
  if (/^\d{5}(?:\.\d+)?$/.test(str)) {
    const num = parseFloat(str);
    if (Number.isFinite(num) && num > 20000 && num < 90000) {
      const dt = serialToDate(num);
      return dt && !Number.isNaN(dt.getTime()) ? dt.getTime() : null;
    }
  }
  const months = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
  const mSheet = str.match(/^(\d{1,2})-([A-Za-z]{3})-(\d{2,4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/);
  if (mSheet) {
    const mon = months[mSheet[2].toLowerCase()];
    if (mon !== undefined) {
      const yr = mSheet[3].length === 2 ? 2000 + parseInt(mSheet[3], 10) : parseInt(mSheet[3], 10);
      const dd = parseInt(mSheet[1], 10);
      const hh = mSheet[4] ? parseInt(mSheet[4], 10) : 0;
      const mm = mSheet[5] ? parseInt(mSheet[5], 10) : 0;
      const ss = mSheet[6] ? parseInt(mSheet[6], 10) : 0;
      return Date.UTC(yr, mon, dd, hh, mm, ss);
    }
  }
  const mUk = str.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})(?:[,\s]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/);
  if (mUk) {
    const yr = mUk[3].length === 2 ? 2000 + parseInt(mUk[3], 10) : parseInt(mUk[3], 10);
    const mon = parseInt(mUk[2], 10) - 1;
    const dd = parseInt(mUk[1], 10);
    const hh = mUk[4] ? parseInt(mUk[4], 10) : 0;
    const mm = mUk[5] ? parseInt(mUk[5], 10) : 0;
    const ss = mUk[6] ? parseInt(mUk[6], 10) : 0;
    return Date.UTC(yr, mon, dd, hh, mm, ss);
  }
  const parsed = Date.parse(str);
  return Number.isNaN(parsed) ? null : parsed;
}

export function isAutoLogTimestampNewer_(newTs, oldTs) {
  if (!newTs || !oldTs) return false;
  const newStr = String(newTs).trim();
  const oldStr = String(oldTs).trim();
  if (!newStr || !oldStr || newStr === oldStr) return false;
  const newMs = parseAutoLogTimestampMs_(newTs);
  const oldMs = parseAutoLogTimestampMs_(oldTs);
  if (newMs !== null && oldMs !== null) {
    return newMs > oldMs;
  }
  return newStr !== oldStr;
}

function formatAutoLogTimestamp_(ts) {
  if (!ts) return "";
  if (ts instanceof Date && !Number.isNaN(ts.getTime())) {
    const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const dd = String(ts.getDate()).padStart(2, "0");
    const mmm = months[ts.getMonth()];
    const yy = String(ts.getFullYear()).slice(-2);
    const hh = String(ts.getHours()).padStart(2, "0");
    const mm = String(ts.getMinutes()).padStart(2, "0");
    return `${dd}-${mmm}-${yy} ${hh}:${mm}`;
  }
  const str = String(ts).trim();
  const num = typeof ts === "number" ? ts : (/^\d{5}(?:\.\d+)?$/.test(str) ? parseFloat(str) : NaN);
  if (Number.isFinite(num) && num > 20000 && num < 90000) {
    const dt = serialToDate(num);
    if (dt && !Number.isNaN(dt.getTime())) {
      return formatAutoLogTimestamp_(dt);
    }
  }
  return str;
}

export async function checkAutoLogInfiniteLoops_(clientName, masterSheetId, sharedData) {
  if (sharedData?.relationalBundle && Array.isArray(sharedData.relationalBundle.automationLogEntries)) {
    return checkAutoLogInfiniteLoopsFromEntities_(clientName, sharedData);
  }
  const alerts = [];
  try {
    const rawData = sharedData?.autoLogData || [];
    const data = rawData.slice(0, 100);
    if (!data.length) return alerts;

    const chronologicalRows = [...data].reverse();
    const transitionHistory = new Map();

    for (let r = 0; r < chronologicalRows.length; r++) {
      const row = chronologicalRows[r];
      const timestamp = row[0];
      const category = String(row[1] || "").trim();
      const details = String(row[3] || "");
      const lines = details.split(/\r?\n/);
      const tsStr = formatAutoLogTimestamp_(timestamp);

      let currentContext = { invNo: "", rowNo: "", endClientName: "", jobName: "", slotNo: "" };

      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) continue;

        const lineEntity = extractEntityFromAutoLogLine_(line);
        const isNewRow = Boolean(lineEntity.rowNo && lineEntity.rowNo !== currentContext.rowNo);
        const hasOwnEntityWithoutInv = Boolean(
          !lineEntity.invNo && (lineEntity.rowNo || lineEntity.endClientName || lineEntity.jobName)
        );
        if (isNewRow) {
          currentContext = { invNo: "", rowNo: "", endClientName: "", jobName: "", slotNo: "" };
        } else if (hasOwnEntityWithoutInv) {
          currentContext.invNo = "";
          currentContext.slotNo = "";
        }

        if (lineEntity.invNo) currentContext.invNo = lineEntity.invNo;
        if (lineEntity.rowNo) currentContext.rowNo = lineEntity.rowNo;
        if (lineEntity.endClientName) currentContext.endClientName = lineEntity.endClientName;
        if (lineEntity.jobName) currentContext.jobName = lineEntity.jobName;
        if (lineEntity.slotNo) currentContext.slotNo = lineEntity.slotNo;

        const transitions = parseAutoLogLineTransitions_(line);
        if (!transitions.length) continue;

        for (const t of transitions) {
          const invNo = lineEntity.invNo || currentContext.invNo;
          const rowNo = lineEntity.rowNo || currentContext.rowNo;
          const endClientName = lineEntity.endClientName || currentContext.endClientName;
          const jobName = lineEntity.jobName || currentContext.jobName;

          const entityKey = rowNo ? `row_${rowNo}`
            : (invNo ? `inv_${invNo}`
              : (jobName ? `job_${jobName.toLowerCase()}` : "unknown"));

          if (entityKey === "unknown") continue;

          const displayEntity = invNo
            ? `Invoice #${invNo}${rowNo ? ` (Row ${rowNo})` : ""}`
            : (rowNo
              ? `Row ${rowNo}${jobName ? ` (${jobName})` : ""}`
              : (jobName || "Job"));

          const normalizedField = normalizeAutoLogFieldName_(t.rawField);
          const key = `${entityKey}|${normalizedField}`;

          if (!transitionHistory.has(key)) transitionHistory.set(key, []);
          transitionHistory.get(key).push({
            runIndex: r,
            tsStr,
            category,
            line,
            rawField: t.rawField,
            fromVal: t.fromVal,
            toVal: t.toVal,
            displayEntity,
            endClientName: endClientName || "",
            jobName: jobName || "",
            rowNo: rowNo || "",
            invNo: invNo || "",
          });
        }
      }
    }

    // Evaluate full oscillations / flip-flops for each entity & field
    for (const [key, history] of transitionHistory.entries()) {
      if (history.length < 2) continue;

      // Pair from newest to oldest so the latest oscillation is anchored to the most recent
      // reversal and does not flip-flop when older transitions age out of the 100-row slice.
      const completedOscillations = [];
      let i = history.length - 1;
      while (i >= 0) {
        const tEnd = history[i];
        let revIdx = -1;
        for (let j = i - 1; j >= 0; j--) {
          const tPrev = history[j];
          if (
            tPrev.fromVal.toLowerCase() === tEnd.toVal.toLowerCase() &&
            tPrev.toVal.toLowerCase() === tEnd.fromVal.toLowerCase()
          ) {
            revIdx = j;
            break;
          }
        }

        if (revIdx !== -1) {
          const tStart = history[revIdx];
          completedOscillations.push({
            tStart,
            tEnd,
            intraRun: tStart.runIndex === tEnd.runIndex,
          });
          // Advance past the opening transition to ensure distinct cycles
          i = revIdx - 1;
        } else {
          i--;
        }
      }
      completedOscillations.reverse();

      // Require at least TWO full oscillations / flip-flops
      if (completedOscillations.length < 2) continue;

      const [entityKey, normalizedField] = key.split("|");
      const latestOsc = completedOscillations[completedOscillations.length - 1];
      const t1 = latestOsc.tStart;
      const t2 = latestOsc.tEnd;
      const allIntraRun = completedOscillations.every(o => o.intraRun);
      const conflictType = allIntraRun ? "intra_run" : "inter_run";

      let suggestion = "";
      if (normalizedField === "invoice_days_to_pay" || normalizedField === "invoice_paid_date") {
        suggestion = "Likely caused by invoice having a pay date recorded without a 'Paid' status, causing payment terms to fight with the overdue date extender.";
      } else if (normalizedField === "client_name") {
        const isMultiInvoiceSlotConflict = completedOscillations.some(
          (o) =>
            o.tStart.category === "INVOICES" &&
            o.tEnd.category === "INVOICES" &&
            o.tStart.invNo &&
            o.tEnd.invNo &&
            o.tStart.invNo !== o.tEnd.invNo
        );
        suggestion = isMultiInvoiceSlotConflict
          ? "Likely caused by multiple linked invoices on the same job referencing different customer names in accounting software (Xero)."
          : "Likely caused by a naming mismatch between accounting software (Xero) and CRM.";
      } else if (normalizedField === "copied_status") {
        suggestion = "Likely caused by Pipeline source data reverting copied status.";
      }

      const transition1 = allIntraRun
        ? `${t1.rawField}: ${t1.fromVal} -> ${t1.toVal}`
        : `At ${t1.tsStr}: ${t1.rawField} '${t1.fromVal}' -> '${t1.toVal}'`;
      const transition2 = allIntraRun
        ? `${t2.rawField}: ${t2.fromVal} -> ${t2.toVal}`
        : `At ${t2.tsStr}: ${t2.rawField} '${t2.fromVal}' -> '${t2.toVal}'`;

      const hint = suggestion ? ` Possible cause: ${suggestion}` : "";
      const countNote = `${completedOscillations.length} full oscillations detected across recent runs`;

      alerts.push({
        alertType: "infinite_loop",
        alertKey: `infinite_loop|${clientName}|${key}`,
        legacyAlertKey: `infinite_loop|${clientName}|${key}`,
        heading: `Automation conflict: ${t2.displayEntity}`,
        detail: `The automation is fighting itself on ${t2.displayEntity} (${t2.rawField}). ${transition1} was reversed by ${transition2} (${countNote}).${hint}`,
        clientName,
        timestamp: t2.tsStr,
        jobName: t2.jobName || t1.jobName,
        endClientName: t2.endClientName || t1.endClientName,
        confirmedRow: t2.rowNo || t1.rowNo,
        invoiceNo: t2.invNo || t1.invNo,
        fieldName: t2.rawField,
        conflictType,
        transition1,
        transition2,
        suggestion,
        occurrenceCount: String(completedOscillations.length),
      });
    }
  } catch (e) {
    console.error(`Error in checkAutoLogInfiniteLoops_ for ${clientName}:`, e.message);
  }
  return alerts;
}


export async function checkStaleUnreconGapExpenses_(clientName, clientSheetId, sharedData, sheets) {
  if (sharedData?.relationalBundle && Array.isArray(sharedData.relationalBundle.outgoingItems)) {
    return checkStaleUnreconGapExpensesFromEntities_(clientName, sharedData);
  }
  const alerts = [];
  try {
    const today = sharedData?.now instanceof Date ? new Date(sharedData.now) : new Date();
    today.setHours(0, 0, 0, 0);
    const graceDays = parsePostMonthEndAlertDays(sharedData?.postMonthEndAlertDays, DEFAULT_POST_MONTH_END_ALERT_DAYS);
    const postMonthEndMs = graceDays * 24 * 60 * 60 * 1000;
    const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const fmtDate = (d) => `${d.getDate()}-${months[d.getMonth()]}-${String(d.getFullYear()).slice(-2)}`;

    // 1. Check Outgoings tab
    let outgoingsData = sharedData?.outgoingsData || null;
    if (!outgoingsData && clientSheetId && sheets) {
      try {
        const resp = await withRetry(() => sheets.spreadsheets.get({
          spreadsheetId: clientSheetId,
          ranges: ["Outgoings!A1:AZ350"],
          fields: "sheets(data(rowData(values(formattedValue,note))))"
        }));
        outgoingsData = resp.data?.sheets?.[0]?.data?.[0]?.rowData || [];
        if (sharedData) sharedData.outgoingsData = outgoingsData;
      } catch (e) {
        // Outgoings tab may not exist or error reading
      }
    }

    if (outgoingsData && outgoingsData.length >= 2) {
      const headerRow = outgoingsData[0]?.values || [];
      const colHeaders = headerRow.map(c => String(c?.formattedValue || "").trim());
      const mMap = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };

      for (let rIdx = 1; rIdx < outgoingsData.length; rIdx++) {
        const rowCells = outgoingsData[rIdx]?.values || [];
        const contractor = String(rowCells[0]?.formattedValue || "").trim();
        if (!contractor) continue;
        const contrLower = contractor.toLowerCase();
        if (contrLower === "contractors" || contrLower.startsWith("total") || contrLower.startsWith("=")) continue;
        const isContractorRow = rIdx + 1 >= 13 && rIdx + 1 <= 110;

        for (let cIdx = 1; cIdx < rowCells.length; cIdx++) {
          const cell = rowCells[cIdx];
          const note = String(cell?.note || "");
          if (!note) continue;
          const rawCellStr = String(cell?.formattedValue ?? "").trim();
          const cellBudgetNum = parseMoney_(rawCellStr);
          if (rawCellStr !== "" && Math.abs(cellBudgetNum) < 0.01) continue;

          const blocks = note.split(/(?=\{App ID:)/i).map(b => b.trim()).filter(Boolean);
          let realReceivedTotal = 0;
          for (const blk of blocks) {
            const bId = blk.match(/\{App ID:\s*([^}]+)\}/i)?.[1]?.trim() || "";
            const bDesc = blk.match(/\{Description:\s*([^}]*)\}/i)?.[1]?.trim() || "";
            const bSt = blk.match(/\{Status:\s*([^}]*)\}/i)?.[1]?.trim().toLowerCase() || "";
            const bAmt = parseMoney_(blk.match(/\{Amt:\s*([^}]+)\}/i)?.[1] || "");
            if (["void", "deleted", "cancelled"].includes(bSt)) continue;
            if (!isPlaceholderExpense(bId, bDesc, bSt) && bAmt > 0.005) realReceivedTotal += bAmt;
          }
          realReceivedTotal = Math.round(realReceivedTotal * 100) / 100;

          const monthHeader = colHeaders[cIdx] || "";
          let monthYm = "";
          let monthEndDate = null;
          const hm = monthHeader.match(/^(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*[\s'-]*(\d{2,4})$/i);
          if (hm) {
            const mo0 = mMap[hm[1].toLowerCase().slice(0, 3)];
            const yr = hm[2].length === 2 ? 2000 + parseInt(hm[2], 10) : parseInt(hm[2], 10);
            if (mo0 !== undefined) {
              monthYm = `${yr}-${String(mo0 + 1).padStart(2, "0")}`;
              monthEndDate = new Date(yr, mo0 + 1, 0);
              monthEndDate.setHours(0, 0, 0, 0);
            }
          }

          for (const block of blocks) {
            const appId = block.match(/\{App ID:\s*([^}]+)\}/i)?.[1]?.trim() || "";
            const upperRef = (appId || block).toUpperCase();
            const isGapBlock =
              upperRef.includes("UNRECON-GAP") ||
              upperRef.includes("PLACE-GAP") ||
              upperRef.includes("MANUAL-GAP");
            const isContractorPlaceholderBlock =
              !isGapBlock &&
              isContractorRow &&
              !upperRef.includes("PLACE-COMM") &&
              (upperRef.includes("PLACE-EXP") || upperRef.includes("MANUAL-EXP") || upperRef.includes("MANUAL-ENTRY"));
            if (!isGapBlock && !isContractorPlaceholderBlock) continue;

            const amtStr = block.match(/\{Amt:\s*([^}]+)\}/i)?.[1] || "";
            const amount = parseFloat(amtStr.replace(/[£$€,\s]/g, "")) || 0;
            const status = block.match(/\{Status:\s*([^}]*)\}/i)?.[1]?.trim().toLowerCase() || "";
            const recDateRaw = block.match(/\{Rec date:\s*([^}]*)\}/i)?.[1]?.trim() || "";
            const payDateRaw = block.match(/\{Pay date:\s*([^}]*)\}/i)?.[1]?.trim() || "";
            const desc = block.match(/\{Description:\s*([^}]*)\}/i)?.[1]?.trim() || "";

            if (["paid", "complete", "received", "part-paid (paid)", "void", "deleted", "cancelled"].includes(status)) continue;
            if (amount < 0.01) continue;

            const recDate = parseConfirmedDate_(recDateRaw) || parseConfirmedDate_(monthHeader) || monthEndDate;
            const dueAnchor = monthEndDate && recDate ? (recDate > monthEndDate ? recDate : monthEndDate) : (recDate || monthEndDate);
            if (!dueAnchor) continue;

            const diffMs = today.getTime() - dueAnchor.getTime();
            if (diffMs > postMonthEndMs) {
              const daysOverdue = Math.floor(diffMs / (24 * 60 * 60 * 1000));
              const weeksAgo = Math.floor(daysOverdue / 7);
              const recDateFormatted = fmtDate(recDate || dueAnchor);
              const colLetter = colIndexToLetter(cIdx + 1);
              const cellCoord = `${colLetter}${rIdx + 1}`;
              const prefix = isGapBlock ? "UNRECON-GAP" : "PLACE-EXP";
              const safeAppId = (appId && appId !== "UNRECON-GAP") ? appId : `${prefix}-${monthHeader}-${contractor.replace(/[^a-zA-Z0-9]/g, "")}-${cellCoord}`;
              const overdueDesc = daysOverdue < 14 ? `${daysOverdue} days overdue` : `${weeksAgo} weeks ago - overdue`;
              const heading = isGapBlock ? "Overdue contractor balance" : "Unreceived contractor placeholder";
              const detail = isGapBlock
                ? `${contractor} (${monthHeader || "Outgoings"}): balance [${appId || "Gap"}] of £${amount.toFixed(2)} has expected date ${recDateFormatted} (${overdueDesc}).`
                : `${contractor} (${monthHeader || "Contractors"}): placeholder [${appId || "Placeholder"}] of £${amount.toFixed(2)} has expected date ${recDateFormatted} (${overdueDesc}).`;
              const cellBudgetTotal = cellBudgetNum > 0.005 ? cellBudgetNum : Math.round((realReceivedTotal + amount) * 100) / 100;

              alerts.push({
                alertType: "stale_unrecon_gap",
                alertKey: `stale_unrecon_gap|${clientName}|${safeAppId}|${recDateFormatted}`,
                legacyAlertKey: `stale_unrecon_gap|${clientName}|${safeAppId}`,
                heading,
                detail,
                contractor,
                jobName: contractor,
                endClientName: contractor,
                month: monthHeader,
                cellCoord,
                appId,
                amount: amount.toFixed(2),
                recDate: recDateFormatted,
                daysOverdue: String(daysOverdue),
                weeksAgo: String(weeksAgo),
                isGapBlock,
                realReceivedTotal: realReceivedTotal.toFixed(2),
                cellBudgetTotal: cellBudgetTotal.toFixed(2),
                sourceTab: "Outgoings",
                rowNum: rIdx + 1,
                periodYm: monthYm,
                stableJobKey: safeAppId,
                metadata: {
                  sourceTab: "Outgoings",
                  contractor,
                  jobName: contractor,
                  endClientName: contractor,
                  month: monthHeader,
                  cellCoord,
                  appId,
                  amount: amount.toFixed(2),
                  recDate: recDateFormatted,
                  payDate: payDateRaw,
                  daysOverdue: String(daysOverdue),
                  weeksAgo: String(weeksAgo),
                  isGapBlock,
                  realReceivedTotal: realReceivedTotal.toFixed(2),
                  cellBudgetTotal: cellBudgetTotal.toFixed(2),
                  description: desc || (isGapBlock ? "Manual/Unaccounted balance (Gap)" : "Unreceived placeholder entry"),
                  rowNum: rIdx + 1,
                  periodYm: monthYm,
                  stableJobKey: safeAppId,
                }
              });
            }
          }
        }
      }
    }
  } catch (e) {
    console.error(`Error in checkStaleUnreconGapExpenses_ for ${clientName}:`, e.message);
  }
  return alerts;
}


// detectPLSectionForAccount moved to ./plQuarantineService.js and re-exported above.

export async function checkQuarantinedPLCategories_(clientName, masterSheetId, sharedData, sheets) {
  if (sharedData?.relationalBundle && Array.isArray(sharedData.relationalBundle.quarantinedPlCategories)) {
    return checkQuarantinedPLCategoriesFromEntities_(clientName, masterSheetId, sharedData);
  }
  const alerts = [];
  try {
    let plFromAppRows = [];
    let rows = [];
    const relBundle = sharedData?.relationalBundle;
    if (relBundle && Array.isArray(relBundle.plCompQuarantineRows)) {
      rows = relBundle.plCompQuarantineRows;
      plFromAppRows = Array.isArray(relBundle.plFromAppColA) ? relBundle.plFromAppColA : [];
    } else {
      if (!masterSheetId || !sheets) return alerts;

      let compResp = null;
      try {
        compResp = await withRetry(() =>
          sheets.spreadsheets.values.batchGet({
            spreadsheetId: masterSheetId,
            ranges: [
              "PLComp!B180:B229",
              "PLFromApp!A1:A350"
            ]
          })
        );
        plFromAppRows = compResp.data.valueRanges?.[1]?.values || [];
      } catch (_) {
        // Fallback to PLComp alone if PLFromApp is not found on master sheet
        compResp = await withRetry(() =>
          sheets.spreadsheets.values.get({
            spreadsheetId: masterSheetId,
            range: "PLComp!B180:B229"
          })
        );
      }

      rows = compResp.data.valueRanges ? (compResp.data.valueRanges[0]?.values || []) : (compResp.data.values || []);
    }
    const quarantinedCats = [];
    rows.forEach((r, idx) => {
      const val = String(r[0] || "").trim();
      const lower = val.toLowerCase();
      const isInvalid = !val || val.startsWith("#") || lower.includes("#n/a") ||
        lower.includes("#ref!") || lower.includes("#value!") ||
        lower.includes("#name?") || lower.includes("#error!") ||
        lower === "extra ignore";
      if (!isInvalid) {
        quarantinedCats.push({ name: val, rowNum: 180 + idx });
      }
    });

    if (quarantinedCats.length === 0) return alerts;

    // Check AutoLog for recent quarantine timestamp/details if available
    const autoLogData = sharedData?.autoLogData || [];
    const logDetailsMap = new Map();
    for (let i = 0; i < Math.min(autoLogData.length, 100); i++) {
      const logSummary = String(autoLogData[i]?.[2] || "").trim();
      const match = logSummary.match(/New P&L Category Quarantined:\s*"([^"]+)"/i);
      if (match) {
        const catName = match[1].trim();
        const ts = autoLogData[i]?.[0];
        const tsStr = ts instanceof Date ? ts.toISOString() : String(ts || "");
        if (!logDetailsMap.has(catName.toLowerCase())) {
          logDetailsMap.set(catName.toLowerCase(), {
            timestamp: tsStr,
            details: String(autoLogData[i]?.[3] || "").trim()
          });
        }
      }
    }

    for (const q of quarantinedCats) {
      const catName = q.name;
      const cleanCat = String(catName || "").replace(/^\d+\s*[-–]\s*/, "").toLowerCase().trim();
      const isOtherExpenses = /^other\s+expenses?$/i.test(cleanCat);
      const logInfo = logDetailsMap.get(catName.toLowerCase());
      const tsStr = logInfo?.timestamp || new Date().toISOString();
      const alertKey = `unmapped_pl_category|${clientName}|${catName}`;
      const sectionInfo = detectPLSectionForAccount(plFromAppRows, catName);
      const suggestedChoice = isOtherExpenses
        ? "non_delivery_expense"
        : (sectionInfo?.suggestedClassification || "delivery_expense");

      alerts.push({
        alertType: "unmapped_pl_category",
        alertKey,
        legacyAlertKey: `unmapped_pl_category|${clientName}|${catName}`,
        severity: "actionable",
        category: "Expenses",
        heading: `Unmapped P&L category: "${catName}"`,
        title: `Unmapped P&L category: "${catName}"`,
        categoryName: catName,
        cleanName: catName,
        quarantineRow: q.rowNum,
        plSection: sectionInfo?.rawSection || null,
        plSectionType: sectionInfo?.sectionType || null,
        suggestedClassification: suggestedChoice,
        detail: `The nominal account "${catName}" was detected in the P&L report${sectionInfo?.sectionType ? ` under ${sectionInfo.sectionType}` : ""} but has not yet been classified. It has been temporarily quarantined to protect expenses from unverified accounts. Please choose how this account should be classified.`,
        clientName,
        timestamp: tsStr,
        metadata: {
          clientName,
          categoryName: catName,
          cleanName: catName,
          quarantineRow: q.rowNum,
          masterSheetId,
          timestamp: tsStr,
          logDetails: logInfo?.details || "",
          plSection: sectionInfo?.rawSection || null,
          plSectionType: sectionInfo?.sectionType || null,
          suggestedClassification: suggestedChoice
        }
      });
    }
  } catch (e) {
    console.error(`Error in checkQuarantinedPLCategories_ for ${clientName}:`, e.message);
    sharedData?._failedProactiveTypes?.add?.("unmapped_pl_category");
  }
  return alerts;
}


/**
 * Pushes historical and forecast P&L amounts for a category directly from Master Sheet (PLFromApp / PLComp)
 * to the newly created row on Outgoings (Columns G onwards).
 */
/**
 * Parses P&L / Outgoings header strings like "Jul 26", "July 2026", or ISO dates into "YYYY-MM".
 */
function parsePLHeaderToMonthKey_(str) {
  if (str === null || str === undefined || str === "") return null;
  if (typeof str === "number" && Number.isFinite(str) && str > 20000 && str < 80000) {
    const dt = new Date(Date.UTC(1899, 11, 30) + Math.round(str) * 86400000);
    if (!Number.isNaN(dt.getTime()) && dt.getUTCFullYear() > 2010) {
      return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}`;
    }
  }
  const s = String(str).trim();
  if (/^\d{5}(?:\.\d+)?$/.test(s)) {
    const serial = Number(s);
    if (serial > 20000 && serial < 80000) {
      const dt = new Date(Date.UTC(1899, 11, 30) + Math.round(serial) * 86400000);
      if (!Number.isNaN(dt.getTime()) && dt.getUTCFullYear() > 2010) {
        return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}`;
      }
    }
  }
  const m = s.match(/^([A-Za-z]{3})[\s\-_]*(\d{2})$/);
  if (m) {
    const monthNames = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
    const mIdx = monthNames.indexOf(m[1].toLowerCase());
    if (mIdx !== -1) {
      const yr = 2000 + parseInt(m[2], 10);
      return `${yr}-${String(mIdx + 1).padStart(2, '0')}`;
    }
  }
  const mLong = s.match(/^([A-Za-z]+)[\s\-_]*(\d{2,4})$/);
  if (mLong) {
    const monthNamesLong = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
    const mIdx = monthNamesLong.indexOf(mLong[1].toLowerCase());
    if (mIdx !== -1) {
      let yr = parseInt(mLong[2], 10);
      if (yr < 100) yr += 2000;
      return `${yr}-${String(mIdx + 1).padStart(2, '0')}`;
    }
  }
  const d = new Date(s);
  if (!isNaN(d.getTime()) && d.getFullYear() > 2010) {
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  }
  return null;
}

/**
 * Converts a 1-indexed column number to an A1 notation column letter.
 */
function colIndexToA1_(colIdx) {
  let temp = colIdx;
  let letter = "";
  while (temp > 0) {
    const rem = (temp - 1) % 26;
    letter = String.fromCharCode(65 + rem) + letter;
    temp = Math.floor((temp - 1) / 26);
  }
  return letter;
}

/**
 * Computes monthly P&L columns (G onwards) and currency formatting targets for an Outgoings row.
 */
export function computeOutgoingsPLRowValues_(categoryName, targetSheetRow, plAppRows, plCompRows, outHeaders, templateRow) {
  const normClean = categoryName.replace(/^\d+\s*[-–]\s*/, "").trim().toLowerCase();
  if (!outHeaders || outHeaders.length <= 6) return null;

  const monthlyAmounts = new Map(); // 'YYYY-MM' -> number

  if (Array.isArray(plAppRows) && plAppRows.length > 0) {
    const plAppHeaders = plAppRows[0] || [];
    const plAppCatRow = normClean
      ? plAppRows.slice(1).find(r => {
          const name = String(r?.[0] || "").replace(/^\d+\s*[-–]\s*/, "").trim().toLowerCase();
          return Boolean(name) && name === normClean;
        })
      : null;

    if (plAppCatRow) {
      for (let c = 1; c < plAppHeaders.length; c++) {
        const mKey = parsePLHeaderToMonthKey_(plAppHeaders[c]);
        if (mKey) {
          const val = parseFloat(String(plAppCatRow[c] || "0").replace(/[£$€,\s]/g, "")) || 0;
          monthlyAmounts.set(mKey, val);
        }
      }
    }
  }

  if (Array.isArray(plCompRows) && plCompRows.length > 0) {
    const plCompHeaders = plCompRows[0] || [];
    const plCompCatRow = normClean
      ? plCompRows.slice(1).find(r => {
          const bVal = String(r?.[1] || "").replace(/^\d+\s*[-–]\s*/, "").trim().toLowerCase();
          const eVal = String(r?.[4] || "").replace(/^\d+\s*[-–]\s*/, "").trim().toLowerCase();
          return (Boolean(bVal) && bVal === normClean) || (Boolean(eVal) && eVal === normClean);
        })
      : null;

    if (plCompCatRow) {
      // Pass 1: Standard PLFromApp columns (F..K => indices 5..10)
      for (let c = 5; c <= Math.min(10, plCompHeaders.length - 1); c++) {
        const hStr = plCompHeaders[c];
        if (!hStr) continue;
        const mKey = parsePLHeaderToMonthKey_(hStr);
        if (mKey) {
          const val = parseFloat(String(plCompCatRow[c] || "0").replace(/[£$€,\s]/g, "")) || 0;
          if (val !== 0 || !monthlyAmounts.has(mKey)) {
            monthlyAmounts.set(mKey, val);
          }
        }
      }
      // Pass 2: Combined PLComp columns with PLAdds (T..Y => indices 19..24),
      // skipping M..R (12..17) which only contain PLAdds adjustments.
      for (let c = 19; c <= Math.min(24, plCompHeaders.length - 1); c++) {
        const hStr = plCompHeaders[c];
        if (!hStr) continue;
        const rawCell = plCompCatRow[c];
        if (rawCell === "" || rawCell === null || rawCell === undefined) continue;
        const mKey = parsePLHeaderToMonthKey_(hStr);
        if (mKey) {
          const val = parseFloat(String(rawCell).replace(/[£$€,\s]/g, "")) || 0;
          if (val !== 0 || !monthlyAmounts.has(mKey)) {
            monthlyAmounts.set(mKey, val);
          }
        }
      }
    }
  }

  const maxCols = Math.max(outHeaders.length, templateRow.length, 50);
  const rowValues = [];
  const decimalColIndices = [];

  for (let c = 6; c < maxCols; c++) {
    const tmplVal = templateRow[c] !== undefined ? String(templateRow[c]).trim() : "";
    const headerStr = outHeaders[c] !== undefined ? String(outHeaders[c]).trim() : "";

    // A. If template row has a formula (e.g. "=SUM(G126:S126)"), adapt and preserve it
    if (tmplVal.startsWith("=")) {
      const adaptedFormula = tmplVal.replace(/(?<=[A-Za-z])126(?!\d)/g, String(targetSheetRow));
      rowValues.push(adaptedFormula);
      continue;
    }

    // B. If column header is empty/spacer or not a month, keep it completely blank ("")
    const mKey = parsePLHeaderToMonthKey_(headerStr);
    if (!mKey) {
      rowValues.push("");
      continue;
    }

    // C. Valid month column: if an amount exists from P&L, write it; otherwise keep blank ("")
    const amount = monthlyAmounts.get(mKey);
    if (amount !== undefined && amount !== 0) {
      rowValues.push(amount);
      if (Math.abs(amount % 1) > 0.001) {
        decimalColIndices.push(c);
      }
    } else {
      rowValues.push("");
    }
  }

  return {
    rowValues,
    decimalColIndices,
    endColLetter: colIndexToA1_(6 + rowValues.length),
  };
}

/**
 * Applies Arial 9pt font and optional currency decimal formatting to an Outgoings row.
 */
async function applyOutgoingsRowFormatting_(sheets, clientSheetId, targetSheetRow, decimalColIndices = []) {
  try {
    const outSheetId = await getSheetGid(sheets, clientSheetId, "Outgoings");
    const requests = [
      {
        repeatCell: {
          range: {
            sheetId: outSheetId,
            startRowIndex: targetSheetRow - 1,
            endRowIndex: targetSheetRow,
            startColumnIndex: 0,
            endColumnIndex: 50
          },
          cell: {
            userEnteredFormat: {
              textFormat: {
                fontFamily: "Arial",
                fontSize: 9
              }
            }
          },
          fields: "userEnteredFormat.textFormat.fontFamily,userEnteredFormat.textFormat.fontSize"
        }
      },
      ...decimalColIndices.map(colIdx => ({
        repeatCell: {
          range: {
            sheetId: outSheetId,
            startRowIndex: targetSheetRow - 1,
            endRowIndex: targetSheetRow,
            startColumnIndex: colIdx,
            endColumnIndex: colIdx + 1
          },
          cell: {
            userEnteredFormat: {
              numberFormat: {
                type: "CURRENCY",
                pattern: "\"£\"#,##0.00"
              }
            }
          },
          fields: "userEnteredFormat.numberFormat"
        }
      }))
    ];

    await withRetry(() => sheets.spreadsheets.batchUpdate({
      spreadsheetId: clientSheetId,
      requestBody: { requests }
    }));
  } catch (fmtErr) {
    console.warn("[P&L Amount Push] Could not apply row formatting:", fmtErr.message);
  }
}

export async function pushCategoryPLAmountsToOutgoings_(sheets, masterSheetId, clientSheetId, categoryName, targetSheetRow, options = {}) {
  if (!masterSheetId || !clientSheetId || !categoryName || !targetSheetRow) return false;
  if (Number(targetSheetRow) === 225 || Number(targetSheetRow) === 226 || Number(targetSheetRow) === 238) return false;
  const normClean = categoryName.replace(/^\d+\s*[-–]\s*/, "").trim().toLowerCase();
  if (normClean === "recharged expenses (forecast)" || normClean === "recharged expenses recovery") return false;

  const [plAppRes, plCompRes, outHRes, tmplRes] = await Promise.all([
    withRetry(() => sheets.spreadsheets.values.get({
      spreadsheetId: masterSheetId,
      range: "PLFromApp!A1:AZ100"
    })).catch((e) => {
      console.warn("[P&L Amount Push] Could not read PLFromApp:", e.message);
      return null;
    }),
    withRetry(() => sheets.spreadsheets.values.get({
      spreadsheetId: masterSheetId,
      range: "PLComp!A1:AZ200"
    })).catch((e) => {
      console.warn("[P&L Amount Push] Could not read PLComp:", e.message);
      return null;
    }),
    withRetry(() => sheets.spreadsheets.values.get({
      spreadsheetId: clientSheetId,
      range: "Outgoings!1:1"
    })),
    withRetry(() => sheets.spreadsheets.values.get({
      spreadsheetId: clientSheetId,
      range: "Outgoings!126:126",
      valueRenderOption: "FORMULA"
    }))
  ]);

  const computed = computeOutgoingsPLRowValues_(
    categoryName,
    targetSheetRow,
    plAppRes?.data?.values || [],
    plCompRes?.data?.values || [],
    outHRes.data.values?.[0] || [],
    tmplRes.data.values?.[0] || []
  );
  if (!computed) return false;

  const { rowValues, decimalColIndices, endColLetter } = computed;
  const startColLetter = "G";

  await withRetry(() => sheets.spreadsheets.values.update({
    spreadsheetId: clientSheetId,
    range: `Outgoings!${startColLetter}${targetSheetRow}:${endColLetter}${targetSheetRow}`,
    valueInputOption: "USER_ENTERED",
    requestBody: { values: [rowValues] },
    _deferBackgroundRecompute: true,
  }));

  if (Array.isArray(options?.deferredFormattingTasks)) {
    options.deferredFormattingTasks.push(() =>
      applyOutgoingsRowFormatting_(sheets, clientSheetId, targetSheetRow, decimalColIndices)
    );
  } else {
    await applyOutgoingsRowFormatting_(sheets, clientSheetId, targetSheetRow, decimalColIndices);
  }

  const nonZeroCount = rowValues.filter(v => typeof v === "number" && v !== 0).length;
  console.log(`[P&L Amount Push] Successfully populated row ${targetSheetRow} (${nonZeroCount} actual months, formulas preserved, spacers blank) into Outgoings!${startColLetter}${targetSheetRow}:${endColLetter}${targetSheetRow} for "${categoryName}".`);
  return true;
}

export async function ensureCategoryInOutgoings_(sheets, clientSheetId, categoryName, isDeliveryExpense = false, masterSheetId = null, options = {}) {
  if (!clientSheetId || !categoryName) return null;
  const directProv = await provisionPlCategoryInOutgoingsDirect({
    clientSheetId,
    clientName: options?.clientName || "",
    categoryName,
    isDeliveryExpense,
    masterSheetId,
    options,
  });
  if (directProv?.handled) {
    return directProv.result;
  }
  const cleanName = categoryName.replace(/^\d+\s*[-–]\s*/, "").trim();
  const normClean = cleanName.toLowerCase();
  if (normClean === "recharged expenses (forecast)" || normClean === "recharged expenses recovery") return null;

  const MIN_CATEGORY_ROW = 126;
  const MAX_CATEGORY_ROW = 223; // Fixed: Last usable row of the Other expenses section is Row 223
  const prefetched = options?.prefetched || null;
  const deferredFormattingTasks = Array.isArray(options?.deferredFormattingTasks) ? options.deferredFormattingTasks : null;

  let rows = prefetched?.outRows || null;
  let outHeaders = prefetched?.outHeaders || null;
  let templateRow = prefetched?.templateRow || null;
  let jnlsRows = prefetched?.jnlsRows ?? null;
  let plAppRows = prefetched?.plAppRows ?? null;
  let plCompRows = prefetched?.plCompRows ?? null;

  // Read Client Outgoings and Master inputs in one parallel wave when not already prefetched
  if (!rows || (masterSheetId && (!outHeaders || !templateRow || jnlsRows === null || plAppRows === null || plCompRows === null))) {
    const [clientBatchRes, clientTmplRes, masterBatchRes] = await Promise.all([
      (!rows || (masterSheetId && !outHeaders))
        ? withRetry(() => sheets.spreadsheets.values.batchGet({
          spreadsheetId: clientSheetId,
          ranges: masterSheetId
            ? [`Outgoings!A124:A${MAX_CATEGORY_ROW + 2}`, "Outgoings!1:1"]
            : [`Outgoings!A124:A${MAX_CATEGORY_ROW + 2}`],
        }))
        : Promise.resolve(null),
      masterSheetId && !templateRow
        ? withRetry(() => sheets.spreadsheets.values.get({
          spreadsheetId: clientSheetId,
          range: "Outgoings!126:126",
          valueRenderOption: "FORMULA",
        })).catch(() => null)
        : Promise.resolve(null),
      masterSheetId && (jnlsRows === null || plAppRows === null || plCompRows === null)
        ? withRetry(() => sheets.spreadsheets.values.batchGet({
          spreadsheetId: masterSheetId,
          ranges: ["JnlsFromApp!A2:G500", "PLFromApp!A1:AZ100", "PLComp!A1:AZ200"],
        })).catch((err) => {
          console.warn(`[Outgoings Provision] Batch master read warning: ${err.message}`);
          return null;
        })
        : Promise.resolve(null),
    ]);

    if (clientBatchRes?.data?.valueRanges) {
      if (!rows) rows = clientBatchRes.data.valueRanges[0]?.values || [];
      if (masterSheetId && !outHeaders) outHeaders = clientBatchRes.data.valueRanges[1]?.values?.[0] || [];
    }
    if (clientTmplRes && !templateRow) {
      templateRow = clientTmplRes.data?.values?.[0] || [];
    }
    if (masterBatchRes?.data?.valueRanges) {
      if (jnlsRows === null) jnlsRows = masterBatchRes.data.valueRanges[0]?.values || [];
      if (plAppRows === null) plAppRows = masterBatchRes.data.valueRanges[1]?.values || [];
      if (plCompRows === null) plCompRows = masterBatchRes.data.valueRanges[2]?.values || [];
    }
  }

  rows = rows || [];
  const existingCats = new Set();
  const populatedCategoryRows = [];

  // Gather existing populated categories strictly within rows 126 up to 223
  for (let r = MIN_CATEGORY_ROW; r <= MAX_CATEGORY_ROW; r++) {
    const raw = String(rows[r - 124]?.[0] || "").trim();
    const lower = raw.toLowerCase();

    if (
      raw &&
      !raw.startsWith("#") &&
      !lower.includes("#n/a") &&
      !lower.startsWith("total") &&
      !lower.startsWith("---") &&
      !lower.startsWith("===") &&
      lower !== "other expenses" &&
      lower !== "recharged expenses (forecast)" &&
      lower !== "recharged expenses recovery"
    ) {
      const norm = raw.replace(/^\d+\s*[-–]\s*/, "").toLowerCase().trim();
      existingCats.add(norm);
      populatedCategoryRows.push(r);
    }
  }

  // If already exists on Outgoings, nothing to do
  if (existingCats.has(normClean)) {
    console.log(`[Outgoings Provision] Category "${cleanName}" already exists on Outgoings tab.`);
    return { alreadyExisted: true };
  }

  // Target row: strictly the first blank row UNDERNEATH ALL EXISTING CATEGORIES.
  // We take Math.max of all populated category rows across the entire expense section (both overheads and direct expenses).
  // This guarantees we never place it into row 125 or any intermediate gap within "Other expenses".
  const maxUsedCategoryRow = populatedCategoryRows.length > 0 ? Math.max(...populatedCategoryRows) : (MIN_CATEGORY_ROW - 1);
  const targetSheetRow = maxUsedCategoryRow + 1;

  if (targetSheetRow > MAX_CATEGORY_ROW) {
    console.warn(`[Outgoings Provision] Cannot insert "${cleanName}": row ${targetSheetRow} exceeds maximum usable category row ${MAX_CATEGORY_ROW}.`);
    return null;
  }

  // Determine VAT setting:
  // Default to "Yes". If actual transactions exist in JnlsFromApp for this category, base on them:
  // - If any matching transaction has VAT > 0, set "Yes".
  // - If matching transactions exist and all have VAT == 0, set "No".
  // - If no matching transactions exist, default to "Yes".
  let vatSetting = "Yes";
  if (masterSheetId && Array.isArray(jnlsRows)) {
    try {
      const matchingTxns = matchJournalTransactionsForCategory_(
        jnlsRows,
        normClean,
        (r) => r?.[6],
        (r) => r?.[1]
      );

      if (matchingTxns.length > 0) {
        const hasVat = matchingTxns.some(r => {
          const v = parseFloat(String(r[3] || "0").replace(/[£$€,\s]/g, "")) || 0;
          return Math.abs(v) > 0.001;
        });
        vatSetting = hasVat ? "Yes" : "No";
        console.log(`[Outgoings Provision] Determined VAT setting "${vatSetting}" from ${matchingTxns.length} matching transaction(s) in JnlsFromApp for "${cleanName}".`);
      } else {
        console.log(`[Outgoings Provision] No transactions in JnlsFromApp for "${cleanName}". Defaulting VAT to "Yes".`);
      }
    } catch (jnlErr) {
      console.warn(`[Outgoings Provision] Error checking JnlsFromApp for VAT: ${jnlErr.message}. Defaulting VAT to "Yes".`);
    }
  }

  const defaults = [
    vatSetting,
    "Curr",
    "Curr",
    isDeliveryExpense ? "100%" : "0%",
    "100%"
  ];
  const metaCells = [formatTextForSheetUserEntered(String(cleanName || "")), ...defaults];

  let computedPL = null;
  if (masterSheetId && Array.isArray(outHeaders) && Array.isArray(templateRow)) {
    try {
      computedPL = computeOutgoingsPLRowValues_(
        cleanName,
        targetSheetRow,
        plAppRows || [],
        plCompRows || [],
        outHeaders,
        templateRow
      );
    } catch (plErr) {
      console.warn(`[Outgoings Provision] Could not compute P&L amounts for "${cleanName}":`, plErr.message);
      computedPL = null;
    }
  }

  // Write Columns A:F + G onwards in ONE atomic values.update so Client Sheet / Supabase only persists and recomputes once
  if (computedPL) {
    const combinedRow = [...metaCells, ...computedPL.rowValues];
    await withRetry(() => sheets.spreadsheets.values.update({
      spreadsheetId: clientSheetId,
      range: `Outgoings!A${targetSheetRow}:${computedPL.endColLetter}${targetSheetRow}`,
      valueInputOption: "USER_ENTERED",
      requestBody: { values: [combinedRow] },
      _deferBackgroundRecompute: true,
    }));

    const nonZeroCount = computedPL.rowValues.filter(v => typeof v === "number" && v !== 0).length;
    console.log(`[P&L Amount Push] Successfully populated row ${targetSheetRow} (${nonZeroCount} actual months, formulas preserved, spacers blank) into Outgoings!A${targetSheetRow}:${computedPL.endColLetter}${targetSheetRow} for "${cleanName}".`);

    const fmtTask = () => applyOutgoingsRowFormatting_(sheets, clientSheetId, targetSheetRow, computedPL.decimalColIndices);
    if (deferredFormattingTasks) {
      deferredFormattingTasks.push(fmtTask);
    } else {
      await fmtTask();
    }
  } else {
    await withRetry(() => sheets.spreadsheets.values.update({
      spreadsheetId: clientSheetId,
      range: `Outgoings!A${targetSheetRow}:F${targetSheetRow}`,
      valueInputOption: "USER_ENTERED",
      requestBody: { values: [metaCells] },
      _deferBackgroundRecompute: true,
    }));

    const fmtTask = () => applySheetFontFormat(sheets, clientSheetId, "Outgoings", targetSheetRow - 1, targetSheetRow, 0, 50, "Arial", 9);
    if (deferredFormattingTasks) {
      deferredFormattingTasks.push(fmtTask);
    } else {
      await fmtTask();
    }
  }

  console.log(`[Outgoings Provision] Successfully inserted "${cleanName}" into Outgoings!Row ${targetSheetRow} (${isDeliveryExpense ? "CoS" : "Overhead"}, VAT: ${vatSetting}).`);
  return { targetSheetRow, cleanName, vatSetting };
}

const _inFlightOutgoingsClassifySync = new Map();
const _queuedOutgoingsClassifySync = new Set();

async function runCoalescedOutgoingsBreakdownSync_(clientName) {
  const clientKey = String(clientName || "").trim().toLowerCase();
  if (!clientKey) return;
  if (_inFlightOutgoingsClassifySync.has(clientKey)) {
    _queuedOutgoingsClassifySync.add(clientKey);
    return;
  }
  const slot = await acquireCoalescedPlOutgoingsSyncSlot(clientName);
  if (!slot.acquired) {
    return;
  }
  const runPromise = (async () => {
    try {
      do {
        _queuedOutgoingsClassifySync.delete(clientKey);
        try {
          await syncExpenseBreakdownToClientSheetNative(null, clientName);
        } catch (err) {
          console.warn("⚠️ Native ExpenseBreakdown sync error:", err?.message || err);
        }
        try {
          await flushImmediateAndScheduleBackgroundClientRecomputes(null, clientName);
        } catch (_) { }
      } while (
        _queuedOutgoingsClassifySync.delete(clientKey) ||
        (slot.distributed && (await consumeCoalescedPlOutgoingsSyncRerun(clientName)))
      );
    } finally {
      if (slot.distributed) {
        await releaseCoalescedPlOutgoingsSyncSlot(clientName, slot.token);
      }
    }
  })();
  _inFlightOutgoingsClassifySync.set(clientKey, runPromise);
  try {
    await runPromise;
  } finally {
    if (_inFlightOutgoingsClassifySync.get(clientKey) === runPromise) {
      _inFlightOutgoingsClassifySync.delete(clientKey);
    }
  }
}

export async function handleClassifyPLCategory(sheets, {
  clientName,
  categoryName,
  classification,
  automationCommanderSheetId,
  masterSheetId,
  clientSheetId,
  userEmail,
  isAdmin = false,
  sessionId,
  alertKey: providedAlertKey,
  fingerprintHash: providedFp
}) {
  if (!clientName || !categoryName || !classification) {
    throw new Error("Missing clientName, categoryName, or classification");
  }
  const tStart = Date.now();
  const timings = {};

  // Sanitize category name if a formatted heading was passed
  let cleanCategory = String(categoryName || "").trim();
  const headingMatch = cleanCategory.match(/Unmapped P&L (?:category|Account):\s*["“]?([^"”]+)["”]?/i);
  if (headingMatch) {
    cleanCategory = headingMatch[1].trim();
  }
  cleanCategory = cleanCategory.replace(/^["“]+|["”]+$/g, "").trim();
  categoryName = cleanCategory;

  if (categoryName.startsWith("#") || categoryName.toLowerCase().includes("#n/a")) {
    throw new Error(`Cannot classify invalid error value as category: "${categoryName}"`);
  }

  // 1. Resolve masterSheetId and clientSheetId (Supabase context first to avoid Sheets calls in pure_relational)
  const supaCtx = await resolveSupabaseSheetContext({
    clientName,
    spreadsheetId: masterSheetId || clientSheetId || "",
  }).catch(() => null);
  let targetMasterSheetId = masterSheetId || supaCtx?.masterSheetId || "";
  let targetClientSheetId = clientSheetId || supaCtx?.clientSheetId || "";
  if ((!targetMasterSheetId || (!targetClientSheetId && supaCtx?.masterMode !== "supabase")) && sheets) {
    const clientsData = await getAllClients(sheets, { isAdmin: true }, false, automationCommanderSheetId);
    const clientObj = clientsData?.clientsObj?.[clientName];
    if (!targetMasterSheetId) targetMasterSheetId = clientObj?.masterSheetId;
    if (!targetClientSheetId) targetClientSheetId = clientObj?.clientSheetId;
  }
  if (!targetMasterSheetId && supaCtx?.masterMode === "supabase" && supaCtx?.clientId) {
    targetMasterSheetId = `rel:${supaCtx.clientId}`;
  }
  if (!targetMasterSheetId) {
    throw new Error(`Could not find Master Sheet ID for client "${clientName}"`);
  }
  masterSheetId = targetMasterSheetId;

  if (!targetClientSheetId && supaCtx?.masterMode !== "supabase" && sheets) {
    try {
      const x28Res = await withRetry(() => sheets.spreadsheets.values.get({
        spreadsheetId: masterSheetId,
        range: "KeyInfo!X28"
      }));
      targetClientSheetId = String(x28Res.data.values?.[0]?.[0] || "").trim();
    } catch (e) { }
  }

  const cleanName = categoryName.replace(/^\d+\s*[-–]\s*/, "").trim();

  const CLASSIFICATION_LABELS = {
    delivery_expense: "Delivery expense",
    non_delivery_expense: "Non-delivery expense",
    revenue: "Revenue",
    cos_staff: "CoS staff cost",
    non_cos_staff: "Non-CoS staff cost",
    contractor: "Track as a Contractor",
    corporation_tax: "Corporation tax",
    depreciation: "Depreciation",
    non_operating_income: "Non-operating income",
    non_operating_expense: "Non-operating expense",
    ignore: "Ignore entirely"
  };

  const classificationLabel = CLASSIFICATION_LABELS[classification] || classification;

  const throwProtectedKeyInfoError_ = (err) => {
    const isProtected = err && typeof err.message === "string" && (
      err.message.includes("protected cell or object") ||
      err.message.includes("protected range") ||
      err.message.includes("PERMISSION_DENIED")
    );
    if (!isProtected) throw err;
    if (!isAdmin) {
      throw new Error("Unable to apply category mapping because configuration permissions are restricted for this workspace. Please contact your system administrator.");
    }
    const primarySa = process.env.SERVICE_ACCOUNT_EMAIL || "alert-triage-backend@automation-commander.iam.gserviceaccount.com";
    throw new Error(`Master sheet configuration is protected: KeyInfo restricts editing. Please ensure '${primarySa}' has editor access to the KeyInfo sheet protection on the Master Sheet for '${clientName}' (or run 'Sync Protection Editors' in Bulk Updater).`);
  };

  const SECTION_MAPPING = {
    revenue: { label: "Revenue", fallbackStart: 2, fallbackEnd: 17 },
    cos_staff: { label: "CoS staff costs", fallbackStart: 19, fallbackEnd: 28 },
    non_cos_staff: { label: "Non-CoS staff costs", fallbackStart: 35, fallbackEnd: 43 },
    corporation_tax: { label: "Corporation tax", fallbackStart: 50, fallbackEnd: 52 },
    depreciation: { label: "Depreciation", fallbackStart: 54, fallbackEnd: 56 },
    delivery_expense: { label: "Other costs of sale", fallbackStart: 59, fallbackEnd: 78 },
    non_operating_income: { label: "Non-operating income", fallbackStart: 81, fallbackEnd: 93 },
    non_operating_expense: { label: "Non-operating expenses", fallbackStart: 101, fallbackEnd: 110 },
    ignore: { label: "Ignore", fallbackStart: 128, fallbackEnd: 180 }
  };

  const needsOutgoingsProvision = Boolean(
    (targetClientSheetId || (supaCtx?.clientMode === "supabase" && isDirectRelationalWriteEnabled(supaCtx, "inputs"))) &&
      (classification === "non_delivery_expense" || classification === "delivery_expense")
  );
  const needsContractorKeyInfo = classification === "contractor";
  const needsSectionKeyInfo = !needsContractorKeyInfo && classification !== "non_delivery_expense";

  if (needsSectionKeyInfo && !SECTION_MAPPING[classification]) {
    throw new Error(`Unknown classification: "${classification}"`);
  }

  const alertKey = providedAlertKey || `unmapped_pl_category|${clientName}|${categoryName}`;
  const legacyAlertKey = `unmapped_pl_category|${clientName}|${cleanName}`;
  const fp = providedFp || createHash("sha256").update(alertKey).digest("hex").substring(0, 16);
  const legacyFp = createHash("sha256").update(legacyAlertKey).digest("hex").substring(0, 16);

  const acId = (!automationCommanderSheetId || automationCommanderSheetId === "default")
    ? (process.env.AUTOMATION_COMMANDER_SHEET_ID || "12B2zv_2GVqFvjCECIPTF-CMzSwTAD3dZU-R5INy0X9M")
    : automationCommanderSheetId;

  // Stage 1: Direct relational Master path when masterMode === "supabase" (zero Sheets calls)
  if (supaCtx && supaCtx.masterMode === "supabase" && supaCtx.clientId && isSupabaseConfigured()) {
    const supabase = getSupabaseAdmin();
    if (supabase) {
      const SECTION_TO_ACC_MAP = {
        revenue: { key: "revenue", maxSlots: 500, label: "Revenue" },
        cos_staff: { key: "cosStaffCosts", maxSlots: 500, label: "CoS staff costs" },
        non_cos_staff: { key: "nonCosStaffCosts", maxSlots: 500, label: "Non-CoS staff costs" },
        corporation_tax: { key: "corporationTax", maxSlots: 500, label: "Corporation tax" },
        depreciation: { key: "depreciation", maxSlots: 500, label: "Depreciation" },
        delivery_expense: { key: "otherCostOfSale", maxSlots: 500, label: "Other costs of sale" },
        non_operating_income: { key: "nonOperatingIncome", maxSlots: 500, label: "Non-operating income" },
        non_operating_expense: { key: "nonOperatingExpenses", maxSlots: 500, label: "Non-operating expenses" },
        ignore: { key: "ignore", maxSlots: 500, label: "Ignore" },
      };

      const tPrefetchStart = Date.now();
      const [
        { loadTenantKeyInfo, upsertTenantKeyInfo },
        { preloadClientRelationalMasterBundle, buildBaseRawMasterTabsFromBundle },
        { saveConnectorConfigPatch },
        { invalidateClientNativeMasterCompCache, computeAndPersistNativeMasterComparisons, loadPersistedOrEvaluateMasterComparisonTab },
        { insertAutomationLogEntries },
      ] = await Promise.all([
        import("./tenantKeyInfoService.js"),
        import("./relationalMasterService.js"),
        import("./nativeConnectorUtils.js"),
        import("./nativeMasterComparisonService.js"),
        import("./nativeSyncOrchestratorService.js"),
      ]);

      const [
        plPrefetch,
        supabaseActive,
        prefetchedMemoryRows,
        callerSessionRaw,
      ] = await Promise.all([
        needsOutgoingsProvision
          ? Promise.all([
            preloadClientRelationalMasterBundle(supaCtx, { source: "db", tabs: ["PLFromApp"] })
              .then((mb) => buildBaseRawMasterTabsFromBundle(mb, ["PLFromApp"])?.PLFromApp || [])
              .catch(() => []),
            loadPersistedOrEvaluateMasterComparisonTab(supaCtx, "PLComp").catch(() => []),
          ])
          : Promise.resolve([null, null]),
        isSupabaseControlPlaneActive(),
        acId
          ? queryAlertMemoryTargeted(null, acId, {
            hashes: [fp, legacyFp],
            clientName,
            alertType: "unmapped_pl_category",
          }).catch((amErr) => {
            console.warn("Could not query AlertMemory row for classified category:", amErr.message);
            return [];
          })
          : Promise.resolve([]),
        sessionId && redisClient?.isOpen
          ? redisClient.get(`triage_alerts:${sessionId}`).catch(() => null)
          : Promise.resolve(null),
      ]);
      timings.prefetchMs = Date.now() - tPrefetchStart;

      const [plAppRows, plCompRows] = plPrefetch;
      const outgoingsPrefetchedRel = needsOutgoingsProvision
        ? { plAppRows: plAppRows || [], plCompRows: plCompRows || [] }
        : null;

      const tWriteStart = Date.now();
      let provisionResult = null;
      await withClientPlClassifyWriteLock(supaCtx.clientName || clientName, async () => {
        const [tki, syncCfgLoaded] = await Promise.all([
          loadTenantKeyInfo(supaCtx.clientId, { supabase, bypassCache: true }),
          loadTenantConnectorConfig(supaCtx, { supabase, throwOnError: true }),
        ]);

        const syncCfg = syncCfgLoaded || {};
        const tkiPatch = {};
        if (needsContractorKeyInfo) {
          const coaList = (
            Array.isArray(tki?.chart_of_accounts) && tki.chart_of_accounts.length > 0
              ? tki.chart_of_accounts
              : Array.isArray(syncCfg.accounting_coa_categories)
                ? syncCfg.accounting_coa_categories
                : []
          ).map((v) => String(v || "").trim()).filter(Boolean);

          let contractorEntry = coaList.find((item) => {
            const itemClean = item.replace(/^\d+\s*[-–]\s*/, "").trim().toLowerCase();
            return itemClean === cleanName.toLowerCase() || item.toLowerCase() === categoryName.toLowerCase();
          });
          if (!contractorEntry) {
            contractorEntry = coaList.find((item) => item.toLowerCase().includes(cleanName.toLowerCase())) || categoryName;
          }

          const existingContractors = Array.isArray(tki?.contractor_categories) ? [...tki.contractor_categories] : [];
          const alreadyInContractors = existingContractors.some(
            (v) => String(v || "").trim().toLowerCase() === String(contractorEntry || "").trim().toLowerCase()
          );
          if (!alreadyInContractors) {
            const emptyIdx = existingContractors.findIndex((v) => !String(v || "").trim());
            if (emptyIdx !== -1 && emptyIdx < 500) {
              existingContractors[emptyIdx] = contractorEntry;
            } else if (existingContractors.length < 500) {
              existingContractors.push(contractorEntry);
            } else {
              throw new Error("Maximum contractor category mappings limit (500) reached.");
            }
            tkiPatch.contractor_categories = existingContractors;
          }
        } else if (needsSectionKeyInfo) {
          const secCfg = SECTION_TO_ACC_MAP[classification];
          const existingAccMap =
            tki?.accounting_category_mappings && typeof tki.accounting_category_mappings === "object"
              ? { ...tki.accounting_category_mappings }
              : {};
          const secList = Array.isArray(existingAccMap[secCfg.key]) ? [...existingAccMap[secCfg.key]] : [];
          const alreadyInSection = secList.some(
            (v) => String(v || "").trim().toLowerCase() === cleanName.toLowerCase()
          );
          if (!alreadyInSection) {
            const emptyIdx = secList.findIndex((v) => !String(v || "").trim());
            if (emptyIdx !== -1 && emptyIdx < secCfg.maxSlots) {
              secList[emptyIdx] = cleanName;
            } else if (secList.length < secCfg.maxSlots) {
              secList.push(cleanName);
            } else {
              throw new Error(`No available slots in KeyInfo section "${secCfg.label}".`);
            }
            existingAccMap[secCfg.key] = secList;
            tkiPatch.accounting_category_mappings = existingAccMap;
          }
        }

        const existingPlCats = Array.isArray(tki?.pl_categories) ? [...tki.pl_categories] : [];
        const alreadyInPlCats = existingPlCats.some(
          (v) => String(v || "").trim().toLowerCase() === cleanName.toLowerCase()
        );
        if (!alreadyInPlCats && cleanName) {
          existingPlCats.push(cleanName);
          tkiPatch.pl_categories = existingPlCats;
        }

        // Remove classified category from PLComp quarantine (`pl_comp_meta.seedColsAtoE` rows 180..229 + overflow `quarantinedCategories`)
        const prevMeta = syncCfg?.pl_comp_meta && typeof syncCfg.pl_comp_meta === "object" ? syncCfg.pl_comp_meta : {};
        const nextSeed = Array.isArray(prevMeta.seedColsAtoE)
          ? prevMeta.seedColsAtoE.map((r) => (Array.isArray(r) ? [...r] : []))
          : [];
        let seedCleared = false;
        for (let r0 = 179; r0 < Math.min(nextSeed.length, 229); r0++) {
          const val = String(nextSeed[r0]?.[1] || "").trim();
          const valClean = val.replace(/^\d+\s*[-–]\s*/, "").trim().toLowerCase();
          if (val && (valClean === cleanName.toLowerCase() || val.toLowerCase() === categoryName.toLowerCase())) {
            nextSeed[r0][1] = "";
            seedCleared = true;
          }
        }
        const prevOverflowQ = Array.isArray(prevMeta.quarantinedCategories) ? prevMeta.quarantinedCategories : [];
        const nextOverflowQ = prevOverflowQ.filter((entry) => {
          const val = String(entry || "").trim();
          const valClean = val.replace(/^\d+\s*[-–]\s*/, "").trim().toLowerCase();
          return val && valClean !== cleanName.toLowerCase() && val.toLowerCase() !== categoryName.toLowerCase();
        });
        const overflowCleared = nextOverflowQ.length !== prevOverflowQ.length;
        const cfgPatch = {};
        if (seedCleared || overflowCleared) {
          cfgPatch.pl_comp_meta = {
            ...prevMeta,
            seedColsAtoE: nextSeed,
            quarantinedCategories: nextOverflowQ,
          };
        }
        await Promise.all([
          Object.keys(tkiPatch).length > 0 ? upsertTenantKeyInfo(supaCtx, tkiPatch, { supabase }) : Promise.resolve(),
          Object.keys(cfgPatch).length > 0 ? saveConnectorConfigPatch(supaCtx, cfgPatch) : Promise.resolve(),
        ]);

        if (needsOutgoingsProvision) {
          provisionResult = await ensureCategoryInOutgoings_(
            null,
            targetClientSheetId || supaCtx.clientSheetId || `rel:${supaCtx.clientId}`,
            cleanName,
            classification === "delivery_expense",
            masterSheetId,
            { clientName: supaCtx.clientName, prefetched: outgoingsPrefetchedRel, skipComparisonRecompute: true }
          );
        }

        invalidateClientNativeMasterCompCache(supaCtx.clientName);
        await computeAndPersistNativeMasterComparisons(supaCtx, { domains: ["pl"], source: "db" }).catch(() => { });
      });

      const memoryRows = Array.isArray(prefetchedMemoryRows) ? prefetchedMemoryRows : [];
      const matchingRows = memoryRows.filter((r) =>
        r.alertType === "unmapped_pl_category" &&
        r.clientName === clientName &&
        (r.fingerprintHash === fp ||
          r.fingerprintHash === legacyFp ||
          r.alertSummary.toLowerCase().includes(cleanName.toLowerCase()) ||
          r.alertSummary.toLowerCase().includes(categoryName.toLowerCase()))
      );
      const targetIds = [alertKey, legacyAlertKey, fp, legacyFp].filter(Boolean);
      for (const mr of matchingRows) {
        if (mr.fingerprintHash) targetIds.push(mr.fingerprintHash);
        if (mr.rowIndex != null) targetIds.push(String(mr.rowIndex));
      }

      const nowStr = new Date().toLocaleString("en-GB", { timeZone: "Europe/London" });
      await Promise.all([
        (acId && supabaseActive)
          ? (async () => {
            try {
              const alreadyCoveredHashes = new Set();
              if (matchingRows.length > 0) {
                const nowIso = new Date().toISOString();
                for (const mr of matchingRows) {
                  if (mr.fingerprintHash) alreadyCoveredHashes.add(mr.fingerprintHash);
                }
                await updateAlertMemoryRowsBatch(
                  null,
                  acId,
                  matchingRows.map((row) => ({
                    rowIndex: row.rowIndex,
                    updates: { ...row, status: "accepted", lastRechecked: nowIso },
                  }))
                );
              } else {
                alreadyCoveredHashes.add(fp);
                await appendAlertMemoryRow(null, acId, {
                  fingerprintHash: fp,
                  alertType: "unmapped_pl_category",
                  clientName,
                  alertSummary: `Unmapped P&L category: "${cleanName}"`,
                  cachedOptionsJSON: "",
                  status: "accepted",
                  category: "proactive",
                  dataSnapshot: JSON.stringify({
                    alertType: "unmapped_pl_category",
                    alertKey,
                    legacyAlertKey,
                    clientName,
                    categoryName: cleanName,
                    cleanName,
                    status: "accepted",
                  }),
                });
              }
              const missingHandledByHash = {};
              if (fp && !alreadyCoveredHashes.has(fp)) missingHandledByHash[fp] = "accepted";
              if (legacyFp && legacyFp !== fp && !alreadyCoveredHashes.has(legacyFp)) missingHandledByHash[legacyFp] = "accepted";
              if (Object.keys(missingHandledByHash).length > 0) {
                await updateHandledAlertHashesBatch(acId, missingHandledByHash);
              }
            } catch (amErr) {
              console.warn("Could not update AlertMemory row for classified category:", amErr.message);
            }
          })()
          : Promise.resolve(),
        (sessionId && redisClient?.isOpen && callerSessionRaw)
          ? (async () => {
            try {
              const parsed = JSON.parse(callerSessionRaw);
              const { removedCount } = applyAlertRemovalToTriageData(parsed, targetIds);
              if (removedCount > 0) {
                await redisClient.set(`triage_alerts:${sessionId}`, JSON.stringify(parsed), { EX: TRIAGE_SESSION_TTL_SECONDS });
              }
            } catch (sErr) {
              console.warn("Could not prune classified category from session:", sErr.message);
            }
          })()
          : Promise.resolve(),
        insertAutomationLogEntries(supaCtx, [[
          nowStr,
          "EXPENSES",
          `P&L Category Classified: "${cleanName}" -> ${classificationLabel}`,
          `User ${userEmail || "admin"} classified quarantined category "${categoryName}" as ${classificationLabel}. Updated settings and cleared from quarantine.`,
        ]], { source: "triage" }).catch((logErr) => {
          console.warn("⚠️ Could not write classification to pulse_automation_logs:", logErr.message);
        }),
      ]);

      timings.writeMs = Date.now() - tWriteStart;
      invalidatePrecomputedMemoryCache();

      if (needsOutgoingsProvision && provisionResult) {
        await recordReleasedQuarantineCategory(supaCtx.clientName || clientName, {
          categoryName: cleanName,
          prePopulatedBaselineZero: !provisionResult.alreadyExisted,
        }).catch(() => {});
      }

      const runRelBackground = async (yieldBeforeStart = false) => {
        if (yieldBeforeStart) {
          await new Promise((r) => setTimeout(r, 75));
        }

        await logPmaActivity(null, {
          clientName: supaCtx.clientName || clientName,
          category: "EXPENSES",
          action: "CLASSIFY_PL_CATEGORY",
          summary: `Classified P&L category "${cleanName}" as ${classificationLabel}`,
          details: `User ${userEmail || "admin"} classified "${categoryName}" as ${classificationLabel}.`,
          user: userEmail || "admin",
        }).catch(() => { });

        if (redisClient?.isOpen) {
          try {
            const preRaw = await redisClient.get(PRECOMPUTED_KEY);
            if (preRaw) {
              const pre = JSON.parse(preRaw);
              const { removedCount } = applyAlertRemovalToTriageData(pre, targetIds);
              if (removedCount > 0) await writePrecomputedCache(pre);
            }
          } catch (_) { }
          try {
            const allSessionKeys = await scanRedisKeys("triage_alerts:*");
            const otherKeys = allSessionKeys.filter((sk) => sk && sk !== `triage_alerts:${sessionId}`).slice(0, 50);
            for (let i = 0; i < otherKeys.length; i += 10) {
              await Promise.all(
                otherKeys.slice(i, i + 10).map(async (sk) => {
                  try {
                    const sData = await redisClient.get(sk);
                    if (sData) {
                      const parsed = JSON.parse(sData);
                      const { removedCount } = applyAlertRemovalToTriageData(parsed, targetIds);
                      if (removedCount > 0) {
                        await writeTriageSessionWithCappedTtl_(sk, JSON.stringify(parsed), {
                          preserveRemaining: true,
                        });
                      }
                    }
                  } catch (_) { }
                })
              );
            }
          } catch (_) { }
        }

        await runCoalescedOutgoingsBreakdownSync_(supaCtx.clientName || clientName);
        await invalidatePmaClientCache(
          supaCtx?.clientSheetId || null,
          supaCtx?.masterSheetId || masterSheetId || null,
          ["outgoings", "budget", "expenses", "cash", "views", "dashboard"]
        ).catch(() => { });
      };

      timings.beforeBgMs = Date.now() - tStart;
      try {
        const { waitUntil } = await import("@vercel/functions");
        if (typeof waitUntil === "function") {
          waitUntil(runRelBackground(true));
        } else {
          await runRelBackground(false);
        }
      } catch (_) {
        await runRelBackground(false);
      }

      const tInvStart = Date.now();
      await Promise.all([
        invalidatePmaClientCache(
          supaCtx?.clientSheetId || null,
          supaCtx?.masterSheetId || masterSheetId || null,
          ["outgoings", "expenses", "cash", "views"]
        ).catch(() => { }),
        import("./clientSettingsService.js")
          .then(({ invalidateClientSettingsOnlyCache }) =>
            invalidateClientSettingsOnlyCache(supaCtx.clientName || clientName, { includeCrmPreview: false })
          )
          .catch(() => { }),
      ]);
      timings.invMs = Date.now() - tInvStart;

      console.log(
        `[classify_pl_category timing] client="${clientName}" cat="${cleanName}" relational=true preMs=${timings.prefetchMs} writeMs=${timings.writeMs} invMs=${timings.invMs} beforeBgMs=${timings.beforeBgMs} totalMs=${Date.now() - tStart}`
      );

      return {
        success: true,
        handledRelational: true,
        message: `Successfully classified "${cleanName}" as ${classificationLabel} and triggered Outgoings sync.`,
      };
    }
  }

  // Stage 1 (Legacy Google Sheets path): Single parallel prefetch across Master Sheet, Client Sheet, AlertMemory, and caller Redis session
  const tPrefetchStart = Date.now();
  const masterRanges = ["PLComp!B180:B229"];
  if (needsContractorKeyInfo) {
    masterRanges.push("KeyInfo!AW2:AW161", "KeyInfo!AT4:AT22");
  } else if (needsSectionKeyInfo) {
    masterRanges.push("KeyInfo!AZ1:BA185");
  }
  if (needsOutgoingsProvision) {
    masterRanges.push("JnlsFromApp!A2:G500", "PLFromApp!A1:AZ100", "PLComp!A1:AZ200");
  }

  const directOutgoingsReady = needsOutgoingsProvision && isDirectRelationalWriteEnabled(supaCtx, "inputs");

  const [
    masterBatchRes,
    clientBatchRes,
    clientTmplRes,
    supabaseActive,
    prefetchedMemoryRows,
    callerSessionRaw,
  ] = await Promise.all([
    withRetry(() => sheets.spreadsheets.values.batchGet({
      spreadsheetId: masterSheetId,
      ranges: masterRanges,
    })),
    needsOutgoingsProvision && !directOutgoingsReady && targetClientSheetId
      ? withRetry(() => sheets.spreadsheets.values.batchGet({
        spreadsheetId: targetClientSheetId,
        ranges: ["Outgoings!A124:A225", "Outgoings!1:1"],
      }))
      : Promise.resolve(null),
    needsOutgoingsProvision && !directOutgoingsReady && targetClientSheetId
      ? withRetry(() => sheets.spreadsheets.values.get({
        spreadsheetId: targetClientSheetId,
        range: "Outgoings!126:126",
        valueRenderOption: "FORMULA",
      })).catch(() => null)
      : Promise.resolve(null),
    acId && sheets ? isSupabaseControlPlaneActive() : Promise.resolve(false),
    acId && sheets
      ? queryAlertMemoryTargeted(sheets, acId, {
        hashes: [fp, legacyFp],
        clientName,
        alertType: "unmapped_pl_category",
      }).catch((amErr) => {
        console.warn("Could not query AlertMemory row for classified category:", amErr.message);
        return [];
      })
      : Promise.resolve([]),
    sessionId && redisClient?.isOpen
      ? redisClient.get(`triage_alerts:${sessionId}`).catch(() => null)
      : Promise.resolve(null),
  ]);
  timings.prefetchMs = Date.now() - tPrefetchStart;

  const masterValueRanges = masterBatchRes?.data?.valueRanges || [];
  let mrIdx = 0;
  const plCompQuarantineRows = masterValueRanges[mrIdx++]?.values || [];
  const awRawRows = needsContractorKeyInfo ? (masterValueRanges[mrIdx++]?.values || []) : [];
  const atRows = needsContractorKeyInfo ? (masterValueRanges[mrIdx++]?.values || []) : [];
  const azBaRows = needsSectionKeyInfo ? (masterValueRanges[mrIdx++]?.values || []) : [];
  const jnlsRows = needsOutgoingsProvision ? (masterValueRanges[mrIdx++]?.values || []) : null;
  const plAppRows = needsOutgoingsProvision ? (masterValueRanges[mrIdx++]?.values || []) : null;
  const plCompRows = needsOutgoingsProvision ? (masterValueRanges[mrIdx++]?.values || []) : null;

  const clientValueRanges = clientBatchRes?.data?.valueRanges || [];
  const outgoingsPrefetched = needsOutgoingsProvision
    ? {
      ...(clientBatchRes ? {
        outRows: clientValueRanges[0]?.values || [],
        outHeaders: clientValueRanges[1]?.values?.[0] || [],
        templateRow: clientTmplRes?.data?.values?.[0] || [],
      } : {}),
      jnlsRows,
      plAppRows,
      plCompRows,
    }
    : null;

  const mutatedMasterTabs = new Set();
  const deferredFormattingTasks = [];

  // Validate slots synchronously before firing any parallel writes
  let keyInfoUpdatePromise = null;
  if (needsContractorKeyInfo) {
    const awRows = awRawRows.map(r => String(r[0] || "").trim()).filter(Boolean);
    let contractorEntry = awRows.find(item => {
      const itemClean = item.replace(/^\d+\s*[-–]\s*/, "").trim().toLowerCase();
      return itemClean === cleanName.toLowerCase() || item.toLowerCase() === categoryName.toLowerCase();
    });
    if (!contractorEntry) {
      contractorEntry = awRows.find(item => item.toLowerCase().includes(cleanName.toLowerCase())) || categoryName;
    }

    let targetAtRow = -1;
    for (let i = 0; i < 19; i++) {
      const val = String(atRows[i]?.[0] || "").trim();
      if (!val) {
        targetAtRow = 4 + i;
        break;
      }
    }
    if (targetAtRow === -1) {
      throw new Error("No empty slots available in KeyInfo!AT4:AT22 for Contractors.");
    }

    mutatedMasterTabs.add("KeyInfo");
    keyInfoUpdatePromise = withRetry(() => sheets.spreadsheets.values.update({
      spreadsheetId: masterSheetId,
      range: `KeyInfo!AT${targetAtRow}`,
      valueInputOption: "USER_ENTERED",
      requestBody: { values: [[formatTextForSheetUserEntered(String(contractorEntry || ""))]] },
      _skipMasterFormulaRecompute: true,
    })).catch((writeErr) => throwProtectedKeyInfoError_(writeErr));
  } else if (needsSectionKeyInfo) {
    const targetConfig = SECTION_MAPPING[classification];
    let sectionStartRow = -1;
    let sectionEndRow = 185;

    for (let i = 0; i < azBaRows.length; i++) {
      const azVal = String(azBaRows[i]?.[0] || "").trim().toLowerCase();
      if (azVal === targetConfig.label.toLowerCase()) {
        sectionStartRow = i + 1; // 1-indexed
        for (let j = i + 1; j < azBaRows.length; j++) {
          const nextAz = String(azBaRows[j]?.[0] || "").trim();
          if (nextAz) {
            sectionEndRow = j; // 1-indexed
            break;
          }
        }
        break;
      }
    }

    if (sectionStartRow === -1) {
      sectionStartRow = targetConfig.fallbackStart;
      sectionEndRow = targetConfig.fallbackEnd;
    }

    let targetBaRow = -1;
    for (let r = sectionStartRow; r <= sectionEndRow; r++) {
      const baVal = String(azBaRows[r - 1]?.[1] || "").trim();
      if (!baVal) {
        targetBaRow = r;
        break;
      }
    }

    if (targetBaRow === -1) {
      throw new Error(`No available slots in KeyInfo section "${targetConfig.label}".`);
    }

    mutatedMasterTabs.add("KeyInfo");
    keyInfoUpdatePromise = withRetry(() => sheets.spreadsheets.values.update({
      spreadsheetId: masterSheetId,
      range: `KeyInfo!BA${targetBaRow}`,
      valueInputOption: "USER_ENTERED",
      requestBody: { values: [[formatTextForSheetUserEntered(String(cleanName || ""))]] },
      _skipMasterFormulaRecompute: true,
    })).catch((writeErr) => throwProtectedKeyInfoError_(writeErr));
  }

  // Prepare PLComp quarantine clear
  const plCompClearData = [];
  for (let i = 0; i < plCompQuarantineRows.length; i++) {
    const val = String(plCompQuarantineRows[i]?.[0] || "").trim();
    const valClean = val.replace(/^\d+\s*[-–]\s*/, "").trim().toLowerCase();
    if (valClean === cleanName.toLowerCase() || val.toLowerCase() === categoryName.toLowerCase()) {
      const clearRow = 180 + i;
      plCompClearData.push({
        range: `PLComp!B${clearRow}`,
        values: [[""]],
      });
    }
  }
  if (plCompClearData.length > 0) {
    mutatedMasterTabs.add("PLComp");
  }
  const plCompClearPromise = plCompClearData.length > 0
    ? withRetry(() => sheets.spreadsheets.values.batchUpdate({
      spreadsheetId: masterSheetId,
      requestBody: {
        valueInputOption: "USER_ENTERED",
        data: plCompClearData,
      },
      _skipMasterFormulaRecompute: true,
    }))
    : Promise.resolve();

  // Prepare Outgoings provisioning write
  const outgoingsPromise = needsOutgoingsProvision
    ? ensureCategoryInOutgoings_(
      sheets,
      targetClientSheetId,
      cleanName,
      classification === "delivery_expense",
      masterSheetId,
      { clientName, prefetched: outgoingsPrefetched, deferredFormattingTasks }
    )
    : Promise.resolve();

  // Prepare AlertMemory + handled hashes update
  const memoryRows = Array.isArray(prefetchedMemoryRows) ? prefetchedMemoryRows : [];
  const matchingRows = memoryRows.filter(r =>
    r.alertType === "unmapped_pl_category" &&
    r.clientName === clientName &&
    (r.fingerprintHash === fp ||
      r.fingerprintHash === legacyFp ||
      r.alertSummary.toLowerCase().includes(cleanName.toLowerCase()) ||
      r.alertSummary.toLowerCase().includes(categoryName.toLowerCase()))
  );

  const targetIds = [alertKey, legacyAlertKey, fp, legacyFp].filter(Boolean);
  for (const mr of matchingRows) {
    if (mr.fingerprintHash) targetIds.push(mr.fingerprintHash);
    if (mr.rowIndex != null) targetIds.push(String(mr.rowIndex));
  }

  const alertMemoryWritePromise = (acId && sheets)
    ? (async () => {
      try {
        await ensureAlertMemoryTab(sheets, acId);
        const alreadyCoveredHashes = new Set();
        if (matchingRows.length > 0) {
          const nowIso = new Date().toISOString();
          for (const mr of matchingRows) {
            if (mr.fingerprintHash) alreadyCoveredHashes.add(mr.fingerprintHash);
          }
          await updateAlertMemoryRowsBatch(
            sheets,
            acId,
            matchingRows.map(row => ({
              rowIndex: row.rowIndex,
              updates: {
                ...row,
                status: "accepted",
                lastRechecked: nowIso,
              },
            }))
          );
        } else {
          alreadyCoveredHashes.add(fp);
          await appendAlertMemoryRow(sheets, acId, {
            fingerprintHash: fp,
            alertType: "unmapped_pl_category",
            clientName,
            alertSummary: `Unmapped P&L category: "${cleanName}"`,
            cachedOptionsJSON: "",
            status: "accepted",
            category: "proactive",
            dataSnapshot: JSON.stringify({
              alertType: "unmapped_pl_category",
              alertKey,
              legacyAlertKey,
              clientName,
              categoryName: cleanName,
              cleanName,
              status: "accepted"
            })
          });
        }

        // Only make a separate handled-hashes call for hashes not already updated above
        const missingHandledByHash = {};
        if (fp && !alreadyCoveredHashes.has(fp)) missingHandledByHash[fp] = "accepted";
        if (legacyFp && legacyFp !== fp && !alreadyCoveredHashes.has(legacyFp)) missingHandledByHash[legacyFp] = "accepted";
        if (Object.keys(missingHandledByHash).length > 0) {
          await updateHandledAlertHashesBatch(acId, missingHandledByHash);
        }

        if (!supabaseActive) {
          invalidateAlertMemoryCache(acId);
        }
      } catch (amErr) {
        console.warn("Could not update AlertMemory row for classified category:", amErr.message);
      }
    })()
    : Promise.resolve();

  // Prepare caller's Redis session prune
  const sessionWritePromise = (sessionId && redisClient?.isOpen && callerSessionRaw)
    ? (async () => {
      try {
        const parsed = JSON.parse(callerSessionRaw);
        const { removedCount } = applyAlertRemovalToTriageData(parsed, targetIds);
        if (removedCount > 0) {
          await redisClient.set(`triage_alerts:${sessionId}`, JSON.stringify(parsed), { EX: TRIAGE_SESSION_TTL_SECONDS });
        }
      } catch (sErr) {
        console.warn("Could not prune classified category from session:", sErr.message);
      }
    })()
    : Promise.resolve();

  // Stage 2: Execute all critical Master, Outgoings, AlertMemory, and caller session writes in parallel
  const tWriteStart = Date.now();
  const [, provisionResult] = await Promise.all([
    keyInfoUpdatePromise || Promise.resolve(),
    outgoingsPromise,
    plCompClearPromise,
    alertMemoryWritePromise,
    sessionWritePromise,
  ]);
  timings.writeMs = Date.now() - tWriteStart;
  invalidatePrecomputedMemoryCache();

  if (needsOutgoingsProvision && provisionResult && supaCtx && supaCtx.masterMode === "supabase") {
    await recordReleasedQuarantineCategory(supaCtx.clientName || clientName, {
      categoryName: cleanName,
      prePopulatedBaselineZero: !provisionResult.alreadyExisted,
    }).catch(() => {});
  }

  // Stage 3: Non-critical formatting, PRECOMPUTED_KEY pruning, AutoLog, other Redis sessions, Master formula recompute,
  //          and full Outgoings/Expense Breakdown sync run cleanly in background via waitUntil
  const nowStr = new Date().toLocaleString("en-GB", { timeZone: "Europe/London" });

  const runBackgroundWork = async (yieldBeforeStart = false) => {
    if (yieldBeforeStart) {
      await new Promise((r) => setTimeout(r, 75));
    }

    // 0. Cosmetic row font/currency formatting on Client Outgoings
    for (const fmtTask of deferredFormattingTasks) {
      await fmtTask().catch(() => { });
    }

    // A. Log to AutoLog on Master Sheet
    try {
      await withRetry(() => sheets.spreadsheets.values.append({
        spreadsheetId: masterSheetId,
        range: "AutoLog!A:D",
        valueInputOption: "USER_ENTERED",
        requestBody: {
          values: [[
            nowStr,
            "EXPENSES",
            sanitizeFormulaInput(`P&L Category Classified: "${cleanName}" -> ${classificationLabel}`),
            sanitizeFormulaInput(`User ${userEmail || "admin"} classified quarantined category "${categoryName}" as ${classificationLabel}. Added to KeyInfo and cleared from PLComp quarantine. Full expense & Outgoings sync triggered.`)
          ]]
        }
      }));
    } catch (logErr) {
      console.warn("⚠️ Could not write classification to AutoLog:", logErr.message);
    }

    // B. Prune PRECOMPUTED_KEY and sweep other active Redis sessions with non-blocking SCAN + parallel chunks
    if (redisClient?.isOpen) {
      try {
        const preRaw = await redisClient.get(PRECOMPUTED_KEY);
        if (preRaw) {
          const pre = JSON.parse(preRaw);
          const { removedCount } = applyAlertRemovalToTriageData(pre, targetIds);
          if (removedCount > 0) {
            await writePrecomputedCache(pre);
          }
        }
      } catch (pErr) {
        console.warn("Could not prune classified category from precomputed cache:", pErr.message);
      }

      try {
        const allSessionKeys = await scanRedisKeys("triage_alerts:*");
        const otherKeys = allSessionKeys.filter((sk) => sk && sk !== `triage_alerts:${sessionId}`).slice(0, 50);
        for (let i = 0; i < otherKeys.length; i += 10) {
          const chunk = otherKeys.slice(i, i + 10);
          await Promise.all(
            chunk.map(async (sk) => {
              try {
                const sData = await redisClient.get(sk);
                if (sData) {
                  const parsed = JSON.parse(sData);
                  const { removedCount } = applyAlertRemovalToTriageData(parsed, targetIds);
                  if (removedCount > 0) {
                    await writeTriageSessionWithCappedTtl_(sk, JSON.stringify(parsed), {
                      preserveRemaining: true,
                    });
                  }
                }
              } catch (_) { }
            })
          );
        }
      } catch (keysErr) {
        console.warn("Could not sweep active sessions for classified category:", keysErr.message);
      }
    }

    // C. Master sync (native ExpenseBreakdown in Supabase mode; avoids clobbering finalized months via stale PLComp!F87:K87 checkboxes)
    if (supaCtx && supaCtx.masterMode === "supabase") {
      const targetClient = supaCtx.clientName || clientName;
      try {
        await syncExpenseBreakdownToClientSheetNative(sheets, targetClient);
      } catch (err) {
        console.warn("⚠️ Native ExpenseBreakdown sync error:", err.message);
      }
      try {
        await flushImmediateAndScheduleBackgroundClientRecomputes();
      } catch (_) { }
      await invalidatePmaClientCache(
        supaCtx?.clientSheetId || null,
        supaCtx?.masterSheetId || masterSheetId || null,
        ["outgoings", "budget", "expenses", "cash", "views", "dashboard"]
      ).catch(() => { });
    }
  };

  timings.beforeBgMs = Date.now() - tStart;
  try {
    const { waitUntil } = await import("@vercel/functions");
    if (typeof waitUntil === "function") {
      waitUntil(runBackgroundWork(true));
    } else {
      await runBackgroundWork(false);
    }
  } catch (_) {
    await runBackgroundWork(false);
  }

  const tInvStart = Date.now();
  await invalidatePmaClientCache(
    supaCtx?.clientSheetId || null,
    supaCtx?.masterSheetId || masterSheetId || null,
    ["outgoings", "expenses", "cash", "views"]
  ).catch(() => { });
  timings.invMs = Date.now() - tInvStart;

  console.log(
    `[classify_pl_category timing] client="${clientName}" cat="${cleanName}" preMs=${timings.prefetchMs} writeMs=${timings.writeMs} invMs=${timings.invMs} beforeBgMs=${timings.beforeBgMs} totalMs=${Date.now() - tStart}`
  );

  return {
    success: true,
    message: `Successfully classified "${cleanName}" as ${classificationLabel} and triggered Outgoings sync.`
  };
}

/**
 * PART-PAID BALANCES CHECK
 * Scans Confirmed and Outgoings for part-paid balance items ("Part-paid (balance)")
 * and raises proactive alerts explaining the projected payment date, with an interactive
 * date adjustment option directly on the alert card.
 */
export async function checkPartPaidBalances_(clientName, clientSheetId, masterSheetId, sharedData, sheets) {
  if (
    sharedData?.relationalBundle &&
    (Array.isArray(sharedData.relationalBundle.confirmedJobs) ||
      Array.isArray(sharedData.relationalBundle.outgoingItems))
  ) {
    return checkPartPaidBalancesFromEntities_(clientName, clientSheetId, masterSheetId, sharedData);
  }
  const alerts = [];
  if (!clientSheetId) return alerts;

  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const fmtDate = (d) => {
    if (!d || isNaN(d.getTime())) return "";
    return `${d.getDate()}-${months[d.getMonth()]}-${String(d.getFullYear()).slice(-2)}`;
  };

  const normalizeInvoiceRefKey_ = (raw) => {
    const cleaned = String(raw ?? "").trim().toUpperCase().replace(/[\s\u00A0]/g, "");
    if (!cleaned) return "";
    const stripped = cleaned.replace(/^INV[-_]?/i, "");
    return stripped || cleaned;
  };

  const normalizeExpenseBaseId_ = (raw) =>
    String(raw || "").trim().replace(/-(?:bal|p\d+)$/i, "").trim().toLowerCase();

  try {
    // 1. INVOICE PART-PAID BALANCES (in Confirmed tab)
    let confirmedData = sharedData?.confirmedData || null;
    if (!confirmedData && sheets) {
      try {
        const resp = await withRetry(() => sheets.spreadsheets.values.get({
          spreadsheetId: clientSheetId,
          range: "Confirmed!A1:CR5000",
          valueRenderOption: "UNFORMATTED_VALUE"
        }));
        confirmedData = resp.data?.values || [];
        if (sharedData) sharedData.confirmedData = confirmedData;
      } catch (e) {
        // Confirmed tab read failed
      }
    }

    if (confirmedData && confirmedData.length >= 2) {
      const headerRow = (confirmedData[0] || []).map(h => String(h || "").trim().toLowerCase());
      const clientCol = headerRow.indexOf("client");
      const jobCol = headerRow.indexOf("job name");

      const slotCols = {
        1: { amt: 41, ref: 42, sendDate: 43, days: 44, status: 45 },
        2: { amt: 48, ref: 49, sendDate: 50, days: 51, status: 52 },
        3: { amt: 55, ref: 56, sendDate: 57, days: 58, status: 59 },
      };

      const jobRefTotals = new Map();
      const globalRefTotals = new Map();
      for (let r = 1; r < confirmedData.length; r++) {
        const row = confirmedData[r];
        if (!row || row.length === 0) continue;

        const rowClient = String((clientCol !== -1 ? row[clientCol] : row[0]) || "").trim();
        const rowJob = String((jobCol !== -1 ? row[jobCol] : row[1]) || "").trim();
        if (!rowClient && !rowJob) continue;

        for (let s = 1; s <= 3; s++) {
          const cfg = slotCols[s];
          const normRef = normalizeInvoiceRefKey_(row[cfg.ref]);
          if (!normRef) continue;
          const sAmt = parseFloat(String(row[cfg.amt] ?? "0").replace(/[£$€,\s]/g, "")) || 0;
          if (sAmt <= 0.005) continue;

          const jobKey = `${rowClient.toLowerCase()}|||${rowJob.toLowerCase()}|||${normRef}`;
          const jBucket = jobRefTotals.get(jobKey) || { total: 0, count: 0 };
          jBucket.total += sAmt;
          jBucket.count += 1;
          jobRefTotals.set(jobKey, jBucket);

          const gBucket = globalRefTotals.get(normRef) || { total: 0, count: 0 };
          gBucket.total += sAmt;
          gBucket.count += 1;
          globalRefTotals.set(normRef, gBucket);
        }
      }

      for (let r = 1; r < confirmedData.length; r++) {
        const row = confirmedData[r];
        if (!row || row.length === 0) continue;

        const rowClient = String((clientCol !== -1 ? row[clientCol] : row[0]) || "").trim();
        const rowJob = String((jobCol !== -1 ? row[jobCol] : row[1]) || "").trim();
        if (!rowClient && !rowJob) continue;

        for (let s = 1; s <= 3; s++) {
          const cfg = slotCols[s];
          const rawStatus = String(row[cfg.status] || "").trim().toLowerCase();
          if (!rawStatus.includes("balance") || !rawStatus.includes("part")) continue;

          const rawAmt = row[cfg.amt];
          const balanceAmt = parseFloat(String(rawAmt || "0").replace(/[£$€,\s]/g, "")) || 0;
          if (balanceAmt <= 0.005) continue;

          const refVal = String(row[cfg.ref] || "").trim();
          const normRef = normalizeInvoiceRefKey_(refVal);
          const jobBucket = normRef ? jobRefTotals.get(`${rowClient.toLowerCase()}|||${rowJob.toLowerCase()}|||${normRef}`) : null;
          const globalBucket = normRef ? globalRefTotals.get(normRef) : null;
          let totalInvoiceAmt = null;
          if (jobBucket && jobBucket.count >= 2 && jobBucket.total > balanceAmt + 0.005) {
            totalInvoiceAmt = Math.round(jobBucket.total * 100) / 100;
          } else if (globalBucket && globalBucket.count >= 2 && globalBucket.total > balanceAmt + 0.005) {
            totalInvoiceAmt = Math.round(globalBucket.total * 100) / 100;
          }
          const totalAmountStr = totalInvoiceAmt !== null ? totalInvoiceAmt.toFixed(2) : "";

          const sendDateRaw = row[cfg.sendDate];
          const sendDateObj = parseConfirmedDate_(sendDateRaw) || new Date();
          const daysToPay = parseInt(row[cfg.days], 10) || 0;

          const projectedDateObj = new Date(sendDateObj.getTime() + daysToPay * 86400000);
          const sendDateStr = fmtDate(sendDateObj);
          const projectedDateStr = fmtDate(projectedDateObj);
          const isoTargetDate = toInputDateFormat(projectedDateObj);

          const endClient = rowClient || clientName;
          const displayRef = refVal ? (refVal.toUpperCase().startsWith("INV") ? refVal : `INV-${refVal}`) : "Unreferenced";

          const explanation = `Pulse has projected the remaining balance of £${balanceAmt.toFixed(2)} to be collected on ${projectedDateStr} based on the overdue mid-month collection rule (${daysToPay} days from send date). You can adjust this expected collection date below if agreed otherwise.`;

          let resolvedJobUuid = null;
          let resolvedInvoiceUuid = null;
          const confRowNum = r + 1;
          const jobsByRowMap = sharedData?.confirmedJobsByRow;
          const invsByJobMap = sharedData?.invoicesByJobId;
          if (jobsByRowMap instanceof Map) {
            let matchedJob = jobsByRowMap.get(confRowNum) || null;
            if (!matchedJob) {
              for (const candJob of jobsByRowMap.values()) {
                if (candJob?.sheet_row_num === null || candJob?.sheet_row_num === undefined || candJob?.sheet_row_num === "") continue;
                const startR = Number(candJob.sheet_row_num);
                const endR = startR + Math.max(0, Number(candJob?.sheet_child_row_count) || 0);
                if (Number.isInteger(startR) && confRowNum >= startR && confRowNum <= endR) {
                  matchedJob = candJob;
                  break;
                }
              }
            }
            if (matchedJob?.id) {
              resolvedJobUuid = matchedJob.id;
              const hasJobRow = matchedJob.sheet_row_num !== null && matchedJob.sheet_row_num !== undefined && matchedJob.sheet_row_num !== "";
              let anchorRow = hasJobRow ? Number(matchedJob.sheet_row_num) : null;
              if (anchorRow === null) {
                for (const [rKey, cand] of jobsByRowMap.entries()) {
                  if (cand?.id === matchedJob.id && Number.isInteger(rKey)) {
                    if (anchorRow === null || rKey < anchorRow) anchorRow = rKey;
                  }
                }
              }
              const offset = anchorRow !== null ? confRowNum - anchorRow : -1;
              const invList = invsByJobMap instanceof Map ? (invsByJobMap.get(matchedJob.id) || []) : [];
              let matchedInv = offset >= 0 ? invList.find(
                (inv) =>
                  inv.slot_index !== null &&
                  inv.slot_index !== undefined &&
                  inv.slot_index !== "" &&
                  Number(inv.row_offset || 0) === offset &&
                  Number(inv.slot_index) === s - 1
              ) : null;
              if (!matchedInv) {
                const slotBalanceCands = invList.filter(
                  (inv) =>
                    Number(inv.slot_index) === s - 1 &&
                    /balance/i.test(String(inv.status || ""))
                );
                const cleanRef = String(refVal || "").trim().toLowerCase();
                const cleanSend = String(sendDateStr || "").trim().toLowerCase();
                matchedInv =
                  (cleanRef
                    ? slotBalanceCands.find((inv) => String(inv.invoice_ref || "").trim().toLowerCase() === cleanRef)
                    : null) ||
                  (cleanSend
                    ? slotBalanceCands.find((inv) => String(inv.send_date || "").trim().toLowerCase() === cleanSend)
                    : null) ||
                  (slotBalanceCands.length === 1 ? slotBalanceCands[0] : null);
              }
              if (matchedInv?.id) resolvedInvoiceUuid = matchedInv.id;
            }
          }

          alerts.push({
            alertType: "part_paid_balance",
            alertKey: `part_paid_balance|${clientName}|invoice|${r + 1}|${s}|${refVal || "noref"}`,
            legacyAlertKey: `part_paid_balance|${clientName}|${refVal || (r + 1)}`,
            heading: "Part-paid invoice balance",
            detail: `${endClient} | ${rowJob}: invoice ${displayRef}${totalAmountStr ? ` (total £${totalAmountStr})` : ""} has an unpaid balance of £${balanceAmt.toFixed(2)}. Projected payment date: ${projectedDateStr}.`,
            itemType: "invoice",
            clientName,
            endClientName: endClient,
            jobName: rowJob,
            confirmedRow: r + 1,
            slot: s,
            ...(resolvedJobUuid ? { jobUuid: resolvedJobUuid } : {}),
            ...(resolvedInvoiceUuid ? { invoiceUuid: resolvedInvoiceUuid } : {}),
            ref: displayRef,
            rawRef: refVal,
            balanceAmount: balanceAmt.toFixed(2),
            ...(totalAmountStr ? { totalAmount: totalAmountStr } : {}),
            sendDate: sendDateStr,
            daysToPay: String(daysToPay),
            targetDate: projectedDateStr,
            isoTargetDate,
            explanation,
            stableJobKey: `${endClient}|${rowJob}`,
            metadata: {
              itemType: "invoice",
              clientName,
              endClientName: endClient,
              jobName: rowJob,
              confirmedRow: r + 1,
              slot: s,
              ...(resolvedJobUuid ? { jobUuid: resolvedJobUuid } : {}),
              ...(resolvedInvoiceUuid ? { invoiceUuid: resolvedInvoiceUuid } : {}),
              ref: displayRef,
              rawRef: refVal,
              balanceAmount: balanceAmt.toFixed(2),
              ...(totalAmountStr ? { totalAmount: totalAmountStr } : {}),
              sendDate: sendDateStr,
              daysToPay: String(daysToPay),
              targetDate: projectedDateStr,
              isoTargetDate,
              explanation,
              clientSheetId,
              masterSheetId
            }
          });
        }
      }
    }

    // 2. EXPENSE PART-PAID BALANCES (in Outgoings tab)
    let outgoingsData = sharedData?.outgoingsData || null;
    if (!outgoingsData && clientSheetId && sheets) {
      try {
        const resp = await withRetry(() => sheets.spreadsheets.get({
          spreadsheetId: clientSheetId,
          ranges: ["Outgoings!A1:AZ350"],
          fields: "sheets(data(rowData(values(formattedValue,note))))"
        }));
        outgoingsData = resp.data?.sheets?.[0]?.data?.[0]?.rowData || [];
        if (sharedData) sharedData.outgoingsData = outgoingsData;
      } catch (e) {
        // Outgoings tab read error
      }
    }

    if (outgoingsData && outgoingsData.length >= 2) {
      for (let rIdx = 1; rIdx < outgoingsData.length; rIdx++) {
        const rowCells = outgoingsData[rIdx]?.values || [];
        const contractor = String(rowCells[0]?.formattedValue || "").trim();
        if (!contractor || contractor.toLowerCase() === "contractors" || contractor.toLowerCase().startsWith("total")) continue;

        const rowAppIdTotals = new Map();
        for (let cIdx = 1; cIdx < rowCells.length; cIdx++) {
          const scanNote = String(rowCells[cIdx]?.note || "");
          if (!/\{App ID:/i.test(scanNote)) continue;
          const scanBlocks = scanNote.split(/(?=\{App ID:)/i).map(b => b.trim()).filter(Boolean);
          for (const sb of scanBlocks) {
            const bAppId = sb.match(/\{App ID:\s*([^}]+)\}/i)?.[1]?.trim() || "";
            const bBaseId = normalizeExpenseBaseId_(bAppId);
            if (!bBaseId) continue;
            const bAmtStr = sb.match(/\{Amt:\s*([^}]+)\}/i)?.[1] || "";
            const bAmt = parseFloat(bAmtStr.replace(/[£$€,\s]/g, "")) || 0;
            if (bAmt <= 0.005) continue;
            const bucket = rowAppIdTotals.get(bBaseId) || { total: 0, count: 0 };
            bucket.total += bAmt;
            bucket.count += 1;
            rowAppIdTotals.set(bBaseId, bucket);
          }
        }

        for (let cIdx = 1; cIdx < rowCells.length; cIdx++) {
          const cell = rowCells[cIdx];
          const note = String(cell?.note || "");
          if (!note.toLowerCase().includes("balance") || !note.toLowerCase().includes("part")) continue;

          const blocks = note.split(/(?=\{App ID:)/i).map(b => b.trim()).filter(Boolean);
          const cellAppIdTotals = new Map();
          for (const b of blocks) {
            const bAppId = b.match(/\{App ID:\s*([^}]+)\}/i)?.[1]?.trim() || "";
            const bBaseId = normalizeExpenseBaseId_(bAppId);
            if (!bBaseId) continue;
            const bAmtStr = b.match(/\{Amt:\s*([^}]+)\}/i)?.[1] || "";
            const bAmt = parseFloat(bAmtStr.replace(/[£$€,\s]/g, "")) || 0;
            if (bAmt <= 0.005) continue;
            const bucket = cellAppIdTotals.get(bBaseId) || { total: 0, count: 0 };
            bucket.total += bAmt;
            bucket.count += 1;
            cellAppIdTotals.set(bBaseId, bucket);
          }

          for (const block of blocks) {
            const statusMatch = block.match(/\{Status:\s*([^}]*)\}/i);
            const status = statusMatch ? statusMatch[1].trim().toLowerCase() : "";
            if (!status.includes("balance") || !status.includes("part")) continue;

            const appId = block.match(/\{App ID:\s*([^}]+)\}/i)?.[1]?.trim() || "";
            const amtStr = block.match(/\{Amt:\s*([^}]+)\}/i)?.[1] || "";
            const amount = parseFloat(amtStr.replace(/[£$€,\s]/g, "")) || 0;
            if (amount <= 0.005) continue;

            const baseId = normalizeExpenseBaseId_(appId);
            const cellBucket = baseId ? cellAppIdTotals.get(baseId) : null;
            const rowBucket = baseId ? rowAppIdTotals.get(baseId) : null;
            let matchedBucket = null;
            if (cellBucket && cellBucket.count >= 2 && cellBucket.total > amount + 0.005) {
              matchedBucket = cellBucket;
            } else if (rowBucket && rowBucket.count >= 2 && rowBucket.total > amount + 0.005) {
              matchedBucket = rowBucket;
            }
            const totalExpenseAmt = matchedBucket ? Math.round(matchedBucket.total * 100) / 100 : null;
            const totalAmountStr = totalExpenseAmt !== null ? totalExpenseAmt.toFixed(2) : "";

            const recDateRaw = block.match(/\{Rec date:\s*([^}]*)\}/i)?.[1]?.trim() || "";
            const payDateRaw = block.match(/\{Pay date:\s*([^}]*)\}/i)?.[1]?.trim() || "";
            const colLetter = colIndexToLetter(cIdx + 1);
            const cellCoord = `${colLetter}${rIdx + 1}`;

            let outgoingItemUuid = null;
            let periodYm = "";
            const relOutgoingItems = sharedData?.outgoingItems || sharedData?.relationalBundle?.outgoingItems || null;
            if (Array.isArray(relOutgoingItems)) {
              const normContr = String(contractor || "").trim().toLowerCase();
              const matchedOutg =
                relOutgoingItems.find((it) => it?.sheet_row_num != null && Number(it.sheet_row_num) === rIdx + 1) ||
                (normContr
                  ? relOutgoingItems.find(
                      (it) =>
                        ["contractor", "expense"].includes(String(it?.section || "").toLowerCase()) &&
                        String(it?.name || "").trim().toLowerCase() === normContr
                    )
                  : null);
              if (matchedOutg?.id) outgoingItemUuid = matchedOutg.id;
            }
            const hdrCell = outgoingsData?.[0]?.values?.[cIdx]?.formattedValue || "";
            if (hdrCell) {
              const mHdr = String(hdrCell).trim().match(/^(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*[\s'-]*(\d{2,4})$/i);
              if (mHdr) {
                const mIdx = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"].indexOf(mHdr[1].toLowerCase().slice(0, 3));
                const yr = mHdr[2].length === 2 ? `20${mHdr[2]}` : mHdr[2];
                if (mIdx >= 0) periodYm = `${yr}-${String(mIdx + 1).padStart(2, "0")}`;
              }
            }

            const explanation = `Pulse has projected this remaining expense balance of £${amount.toFixed(2)} to be paid on ${payDateRaw || "the estimated date"} based on the contractor monthly pay run rule (28th of the month, cutoff 20th). You can adjust this expected payment date below if agreed otherwise.`;

            alerts.push({
              alertType: "part_paid_balance",
              alertKey: `part_paid_balance|${clientName}|expense|${cellCoord}|${appId || "part"}`,
              legacyAlertKey: `part_paid_balance|${clientName}|expense|${cellCoord}`,
              heading: "Part-paid expense balance",
              detail: `${contractor} (Outgoings Cell ${cellCoord}): expense ${appId || ""}${totalAmountStr ? ` (total £${totalAmountStr})` : ""} has an unpaid balance of £${amount.toFixed(2)}. Projected payment date: ${payDateRaw || "estimated"}.`,
              itemType: "expense",
              clientName,
              endClientName: contractor,
              jobName: contractor,
              contractor,
              cellCoord,
              rowNum: rIdx + 1,
              ...(outgoingItemUuid ? { outgoingItemUuid } : {}),
              ...(periodYm ? { periodYm } : {}),
              appId,
              balanceAmount: amount.toFixed(2),
              ...(totalAmountStr ? { totalAmount: totalAmountStr } : {}),
              recDate: recDateRaw,
              targetDate: payDateRaw,
              isoTargetDate: toInputDateFormat(payDateRaw),
              explanation,
              stableJobKey: `${contractor}|${cellCoord}`,
              metadata: {
                itemType: "expense",
                clientName,
                endClientName: contractor,
                jobName: contractor,
                contractor,
                cellCoord,
                rowNum: rIdx + 1,
                ...(outgoingItemUuid ? { outgoingItemUuid } : {}),
                ...(periodYm ? { periodYm } : {}),
                appId,
                balanceAmount: amount.toFixed(2),
                ...(totalAmountStr ? { totalAmount: totalAmountStr } : {}),
                recDate: recDateRaw,
                targetDate: payDateRaw,
                isoTargetDate: toInputDateFormat(payDateRaw),
                explanation,
                clientSheetId,
                masterSheetId
              }
            });
          }
        }
      }
    }
  } catch (err) {
    console.error(`Error in checkPartPaidBalances_ for ${clientName}:`, err.message);
  }

  return alerts;
}


export function computeAdjustedUninvoicedRevenueValues_({
  currentFeeRevenue = 0,
  currentRechargedExpenses = 0,
  liveFeeInvoiced = 0,
  liveRechargedInvoiced = 0,
  liveTotalRealInvoiced = 0,
  mode = "",
  newFeeRevenue,
  newRechargedExpenses,
  includeRecharged = false,
}) {
  const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
  const curFee = round2(currentFeeRevenue);
  const curRech = round2(currentRechargedExpenses);
  const feeInv = round2(liveFeeInvoiced);
  const rechInv = round2(liveRechargedInvoiced);
  const totalInv = round2(liveTotalRealInvoiced);

  if (mode !== "match_invoiced" && mode !== "zero" && mode !== "custom") {
    return { valid: false, error: "Invalid adjustment mode." };
  }

  let targetFeeRevenue = curFee;
  let targetRechargedExpenses = curRech;

  if (mode === "match_invoiced") {
    targetFeeRevenue = Math.max(0, feeInv);
    targetRechargedExpenses = includeRecharged ? Math.max(0, rechInv) : curRech;
  } else if (mode === "zero") {
    targetFeeRevenue = 0;
    targetRechargedExpenses = includeRecharged ? 0 : curRech;
  } else {
    if (newFeeRevenue === undefined || newFeeRevenue === null || String(newFeeRevenue).trim() === "") {
      return { valid: false, error: "Enter a revenue amount." };
    }
    const parsedFee = parseFloat(String(newFeeRevenue).replace(/[£$€,\s]/g, ""));
    if (!Number.isFinite(parsedFee) || parsedFee < 0 || parsedFee > 1e9) {
      return { valid: false, error: "Revenue must be a valid non-negative amount." };
    }
    targetFeeRevenue = round2(parsedFee);

    if (newRechargedExpenses !== undefined && newRechargedExpenses !== null && String(newRechargedExpenses).trim() !== "") {
      const parsedRech = parseFloat(String(newRechargedExpenses).replace(/[£$€,\s]/g, ""));
      if (!Number.isFinite(parsedRech) || parsedRech < 0 || parsedRech > 1e9) {
        return { valid: false, error: "Recharged expenses must be a valid non-negative amount." };
      }
      targetRechargedExpenses = round2(parsedRech);
    }
  }

  const billableBudget = round2(targetFeeRevenue + targetRechargedExpenses);
  const rawUninvoiced = round2(billableBudget - totalInv);
  const uninvoicedAmount = Math.max(0, rawUninvoiced);
  const uninvoicedFee = Math.max(0, round2(targetFeeRevenue - feeInv));
  const uninvoicedRecharged = Math.max(0, round2(targetRechargedExpenses - rechInv));
  const resolved = rawUninvoiced <= 1.00;

  return {
    valid: true,
    targetFeeRevenue,
    targetRechargedExpenses,
    billableBudget,
    totalInvoiced: totalInv,
    feeInvoiced: feeInv,
    rechargedInvoiced: rechInv,
    uninvoicedAmount,
    uninvoicedFee,
    uninvoicedRecharged,
    resolved,
  };
}

export async function handleAdjustUninvoicedRevenue(sheets, {
  clientName,
  clientSheetId,
  masterSheetId = "",
  jobUuid = null,
  confirmedRow = null,
  endClientName = "",
  jobName = "",
  projectCode = "",
  mode = "",
  newFeeRevenue,
  newRechargedExpenses,
  includeRecharged = false,
  crmOverride = false,
  crmOverrideNote = "",
  confirmFormulaOverride = false,
  isFixedRetainerPeriod = false,
  retainerPeriodId = null,
  periodIndex = null,
  rowOffset = null,
  periodYm = "",
  isSysAdmin = false,
  canOverrideCrm = false,
  userEmail = "",
  userRole = "",
  sessionId = "",
  alertKey = "",
  fingerprintHash = "",
}) {
  if (mode !== "match_invoiced" && mode !== "zero" && mode !== "custom") {
    return { success: false, statusCode: 400, error: "Invalid adjustment mode." };
  }
  if (!clientSheetId && !clientName) {
    return { success: false, statusCode: 400, error: "Missing client context." };
  }

  const sbCtx = await resolveSupabaseSheetContext({
    spreadsheetId: clientSheetId || "",
    clientName: clientName || "",
  }).catch(() => null);
  const supabase = isSupabaseConfigured() ? getSupabaseAdmin() : null;
  if (!sbCtx?.clientId || !supabase) {
    return { success: false, statusCode: 500, error: "Could not resolve client workspace." };
  }

  const effectiveClientSheetId = sbCtx.clientSheetId || clientSheetId || "";
  const effectiveMasterSheetId = sbCtx.masterSheetId || masterSheetId || "";
  const effectiveClientName = sbCtx.clientName || clientName || "";

  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const JOB_SELECT_COLS =
    "id, tab_type, sheet_row_num, customer_name, job_name, project_code, revenue, recharged_expenses, job_type, uneven_split, retainer_series_id, is_job_costing, jc_job_revenue, extra_fields";

  let job = null;
  if (jobUuid && UUID_RE.test(String(jobUuid).trim())) {
    const { data: byId } = await supabase
      .from("pulse_jobs")
      .select(JOB_SELECT_COLS)
      .eq("client_id", sbCtx.clientId)
      .eq("tab_type", "confirmed")
      .eq("id", String(jobUuid).trim())
      .limit(1)
      .maybeSingle();
    if (byId?.id) job = byId;
  }

  const parsedRow = parseInt(confirmedRow, 10);
  if (!job && Number.isInteger(parsedRow) && parsedRow >= 2 && parsedRow <= 50000) {
    const { data: byRow } = await supabase
      .from("pulse_jobs")
      .select(JOB_SELECT_COLS)
      .eq("client_id", sbCtx.clientId)
      .eq("tab_type", "confirmed")
      .eq("sheet_row_num", parsedRow)
      .limit(1)
      .maybeSingle();
    if (byRow?.id) job = byRow;
  }

  if (!job && (endClientName || jobName)) {
    const allConfirmedJobs = await fetchAllPagedRows(() =>
      supabase
        .from("pulse_jobs")
        .select(JOB_SELECT_COLS)
        .eq("client_id", sbCtx.clientId)
        .eq("tab_type", "confirmed")
        .order("sheet_row_num", { ascending: true })
    ).then((r) => r?.data || []).catch(() => []);
    const ecNorm = String(endClientName || "").trim().toLowerCase();
    const jnNorm = String(jobName || "").trim().toLowerCase();
    const pcNorm = String(projectCode || "").trim().toLowerCase();
    job =
      allConfirmedJobs.find(
        (j) =>
          String(j.customer_name || "").trim().toLowerCase() === ecNorm &&
          String(j.job_name || "").trim().toLowerCase() === jnNorm &&
          (!pcNorm || String(j.project_code || "").trim().toLowerCase() === pcNorm)
      ) ||
      allConfirmedJobs.find(
        (j) =>
          String(j.customer_name || "").trim().toLowerCase() === ecNorm &&
          String(j.job_name || "").trim().toLowerCase() === jnNorm
      ) ||
      null;
  }

  if (!job?.id) {
    return { success: false, statusCode: 404, error: "Could not locate this confirmed job." };
  }

  const isRetainerJob = Boolean(
    job.retainer_series_id || String(job.job_type || "").toLowerCase().includes("retainer")
  );
  const isFixedRetJob = isRetainerJob && !parseVariableRetainerTag(job?.uneven_split || job?.extra_fields?.unevenSplit || "");
  if (isFixedRetJob) {
    const { data: periodInvs } = await fetchAllPagedRows(() =>
      supabase
        .from("pulse_job_invoices")
        .select("id, retainer_period_id, row_offset, invoice_ref, amount, of_which_recharged, status")
        .eq("client_id", sbCtx.clientId)
        .eq("job_id", job.id)
        .order("row_offset", { ascending: true })
        .order("slot_index", { ascending: true })
    ).catch(() => ({ data: [] }));
    const targetRowOff =
      rowOffset !== null && rowOffset !== undefined && rowOffset !== "" && Number.isInteger(Number(rowOffset))
        ? Number(rowOffset)
        : (periodIndex !== null && periodIndex !== undefined && periodIndex !== "" && Number.isInteger(Number(periodIndex))
          ? Number(periodIndex) + 1
          : (isFixedRetainerPeriod ? null : 0));
    if (targetRowOff === null && !retainerPeriodId && !periodYm) {
      return { success: false, statusCode: 400, error: "Could not resolve the target billing period for this retainer." };
    }
    let livePeriodFeeInvoiced = 0;
    for (const inv of periodInvs || []) {
      const inPeriod = retainerPeriodId
        ? inv.retainer_period_id === retainerPeriodId || (!inv.retainer_period_id && targetRowOff !== null && Number(inv.row_offset) === targetRowOff)
        : (targetRowOff !== null && Number(inv.row_offset) === targetRowOff);
      if (!inPeriod) continue;
      const ref = String(inv?.invoice_ref || "").trim();
      if (!ref || isPlaceholderInvoice(ref, inv?.status)) continue;
      const status = String(inv?.status || "").trim().toLowerCase();
      const isDraftOrUnsent = !status || status.includes("draft") || status.includes("unsent");
      if (!isDraftOrUnsent && (status === "sent" || /\bsent\b/.test(status) || status.includes("paid") || status.includes("overdue"))) {
        livePeriodFeeInvoiced += (parseMoney_(inv.amount) - parseMoney_(inv.of_which_recharged));
      }
    }
    livePeriodFeeInvoiced = Math.max(0, Math.round(livePeriodFeeInvoiced * 100) / 100);

    let targetPeriodRev = livePeriodFeeInvoiced;
    if (mode === "zero") {
      targetPeriodRev = 0;
    } else if (mode === "custom") {
      const parsedRev = parseFloat(String(newFeeRevenue ?? "").replace(/[£$€,\s]/g, ""));
      if (!Number.isFinite(parsedRev) || parsedRev < 0 || parsedRev > 1e9) {
        return { success: false, statusCode: 400, error: "Revenue must be a valid non-negative amount." };
      }
      targetPeriodRev = Math.round(parsedRev * 100) / 100;
    }

    const { updateFixedRetainerPeriodRevenueDirect } = await import("./relationalRetainersService.js");
    const pRes = await updateFixedRetainerPeriodRevenueDirect({
      clientId: sbCtx.clientId,
      clientSheetId: effectiveClientSheetId,
      masterSheetId: effectiveMasterSheetId,
      clientName: effectiveClientName,
      tabName: "Confirmed",
      jobUuid: job.id,
      retainerSeriesId: job.retainer_series_id || null,
      retainerPeriodId: retainerPeriodId || null,
      periodIndex,
      rowOffset: targetRowOff,
      periodYm: periodYm || "",
      newPeriodRevenue: targetPeriodRev,
      resetToBase: false,
      allowPlacedPeriod: true,
      isSysAdmin: Boolean(isSysAdmin),
      userEmail: String(userEmail || ""),
    });
    if (!pRes?.handled || !pRes?.success) {
      const rawErr = pRes?.error || "Could not update retainer period expected fee.";
      return {
        success: false,
        statusCode: pRes?.statusCode || 400,
        error: isSysAdmin ? rawErr : sanitizeSpreadsheetTerms(rawErr),
      };
    }

    const uninvFee = Math.max(0, Math.round((targetPeriodRev - livePeriodFeeInvoiced) * 100) / 100);
    const resolved = uninvFee <= 1.0;
    const pLbl = pRes.periodYm || periodYm || "period";
    const msg = resolved
      ? `Period fee (${pLbl}) set to £${targetPeriodRev.toFixed(2)} — alert resolved.`
      : `Period fee (${pLbl}) set to £${targetPeriodRev.toFixed(2)} (£${uninvFee.toFixed(2)} uninvoiced remaining).`;

    scheduleWaitUntil_(() =>
      logPmaActivity({
        userEmail: userEmail || "system",
        sessionId,
        alertKey,
        fingerprintHash,
        action: "ADJUST_UNINVOICED_REVENUE",
        clientName: effectiveClientName || "Unknown",
        details: `${job.customer_name || endClientName || "client"} — ${job.job_name || jobName || "job"} (${pLbl}): ${msg}`,
      }), 25);

    return {
      success: true,
      statusCode: 200,
      resolved,
      jobUuid: job.id,
      retainerPeriodId: pRes.retainerPeriodId,
      periodYm: pRes.periodYm,
      feeRevenue: targetPeriodRev,
      rechargedExpenses: 0,
      billableBudget: targetPeriodRev,
      totalInvoiced: livePeriodFeeInvoiced,
      feeInvoiced: livePeriodFeeInvoiced,
      rechargedInvoiced: 0,
      uninvoicedAmount: uninvFee,
      uninvoicedFee: uninvFee,
      uninvoicedRecharged: 0,
      message: msg,
    };
  }

  const { data: jobInvoices } = await fetchAllPagedRows(() =>
    supabase
      .from("pulse_job_invoices")
      .select("id, invoice_ref, amount, of_which_recharged, status")
      .eq("client_id", sbCtx.clientId)
      .eq("job_id", job.id)
      .order("slot_order", { ascending: true })
      .order("id", { ascending: true })
  ).catch(() => ({ data: [] }));

  let liveTotalRealInvoiced = 0;
  let liveRechargedInvoiced = 0;
  for (const inv of jobInvoices || []) {
    const ref = String(inv?.invoice_ref || "").trim();
    if (!ref || isPlaceholderInvoice(ref)) continue;
    if (inv?.amount === "" || inv?.amount === null || inv?.amount === undefined) continue;
    const amt = parseMoney_(inv.amount);
    const rechAmt = parseMoney_(inv.of_which_recharged);
    const status = String(inv?.status || "").trim().toLowerCase();
    const isDraftOrUnsent = !status || status.includes("draft") || status.includes("unsent");
    const isRealSentOrPaid =
      !isDraftOrUnsent &&
      (status === "sent" || /\bsent\b/.test(status) || status.includes("paid") || status.includes("overdue"));
    if (isRealSentOrPaid) {
      liveTotalRealInvoiced += amt;
      liveRechargedInvoiced += rechAmt;
    }
  }
  liveTotalRealInvoiced = Math.round(liveTotalRealInvoiced * 100) / 100;
  liveRechargedInvoiced = Math.round(liveRechargedInvoiced * 100) / 100;
  const liveFeeInvoiced = Math.max(0, Math.round((liveTotalRealInvoiced - liveRechargedInvoiced) * 100) / 100);

  const rawRev = Number(job.revenue) || 0;
  const currentFeeRevenue = Math.round(
    (job.is_job_costing && rawRev === 0 && Number(job.jc_job_revenue) ? Number(job.jc_job_revenue) : rawRev) * 100
  ) / 100;
  const currentRechargedExpenses = Math.round((Number(job.recharged_expenses) || 0) * 100) / 100;

  const calc = computeAdjustedUninvoicedRevenueValues_({
    currentFeeRevenue,
    currentRechargedExpenses,
    liveFeeInvoiced,
    liveRechargedInvoiced,
    liveTotalRealInvoiced,
    mode,
    newFeeRevenue,
    newRechargedExpenses,
    includeRecharged,
  });

  if (!calc.valid) {
    return { success: false, statusCode: 400, error: calc.error || "Invalid revenue amount." };
  }

  const parentRow = Number(job.sheet_row_num) || (Number.isInteger(parsedRow) && parsedRow >= 2 ? parsedRow : 2);
  const normalizedUpdates = [
    {
      cellRef: `AG${parentRow}`,
      value: String(calc.targetFeeRevenue),
      _coord: { colLetters: "AG", rowNum: parentRow, cellRef: `AG${parentRow}` },
    },
  ];
  if (Math.abs(calc.targetRechargedExpenses - currentRechargedExpenses) >= 0.01) {
    normalizedUpdates.push({
      cellRef: `R${parentRow}`,
      value: String(calc.targetRechargedExpenses),
      _coord: { colLetters: "R", rowNum: parentRow, cellRef: `R${parentRow}` },
    });
  }

  const updateRes = await updateJobFieldsDirect({
    clientSheetId: effectiveClientSheetId,
    masterSheetId: effectiveMasterSheetId,
    clientName: effectiveClientName,
    tabName: "Confirmed",
    rowNum: parentRow,
    jobUuid: job.id,
    normalizedUpdates,
    endClientName: job.customer_name || endClientName,
    jobName: job.job_name || jobName,
    isSysAdmin: Boolean(isSysAdmin),
    canOverrideCrm: Boolean(canOverrideCrm),
    confirmFormulaOverride: Boolean(confirmFormulaOverride),
    crmOverride: Boolean(crmOverride),
    crmOverrideNote: String(crmOverrideNote || ""),
    userEmail: String(userEmail || ""),
    userRole: String(userRole || ""),
  });

  if (!updateRes?.handled) {
    return { success: false, statusCode: 500, error: "Direct job update is unavailable for this client." };
  }

  if (updateRes.requiresCrmOverride || updateRes.requiresFormulaOverride || updateRes.success === false) {
    const rawErr = updateRes.error || updateRes.message || "Could not update job revenue.";
    const safeErr = isSysAdmin ? rawErr : sanitizeSpreadsheetTerms(rawErr);
    return {
      ...updateRes,
      success: false,
      statusCode: updateRes.statusCode || (updateRes.requiresCrmOverride || updateRes.requiresFormulaOverride ? 409 : 400),
      error: safeErr,
      ...(typeof updateRes.message === "string" ? { message: isSysAdmin ? updateRes.message : sanitizeSpreadsheetTerms(updateRes.message) } : {}),
    };
  }

  scheduleWaitUntil_(() =>
    logPmaActivity({
      userEmail: userEmail || "system",
      sessionId,
      alertKey,
      fingerprintHash,
      action: "ADJUST_UNINVOICED_REVENUE",
      clientName: effectiveClientName || "Unknown",
      details: `Adjusted revenue on ${job.customer_name || endClientName || "client"} — ${job.job_name || jobName || "job"} from £${currentFeeRevenue.toFixed(2)} to £${calc.targetFeeRevenue.toFixed(2)}${Math.abs(calc.targetRechargedExpenses - currentRechargedExpenses) >= 0.01 ? ` (recharged: £${currentRechargedExpenses.toFixed(2)} → £${calc.targetRechargedExpenses.toFixed(2)})` : ""} via uninvoiced revenue alert.`,
    }), 25);

  await invalidatePmaClientCache(
    effectiveClientSheetId || null,
    effectiveMasterSheetId || null,
    ["jobs", "retainers", "invoices", "cash", "views", "dashboard"]
  ).catch(() => { });

  const msg = calc.resolved
    ? `Revenue updated to £${calc.targetFeeRevenue.toFixed(2)} — alert resolved.`
    : `Revenue updated to £${calc.targetFeeRevenue.toFixed(2)} (£${calc.uninvoicedAmount.toFixed(2)} uninvoiced remaining).`;

  return {
    success: true,
    statusCode: 200,
    resolved: calc.resolved,
    jobUuid: job.id,
    previousFeeRevenue: currentFeeRevenue,
    previousRechargedExpenses: currentRechargedExpenses,
    feeRevenue: calc.targetFeeRevenue,
    rechargedExpenses: calc.targetRechargedExpenses,
    billableBudget: calc.billableBudget,
    totalInvoiced: calc.totalInvoiced,
    feeInvoiced: calc.feeInvoiced,
    rechargedInvoiced: calc.rechargedInvoiced,
    uninvoicedAmount: calc.uninvoicedAmount,
    uninvoicedFee: calc.uninvoicedFee,
    uninvoicedRecharged: calc.uninvoicedRecharged,
    message: msg,
  };
}

export async function handleUpdatePartPaidDate(sheets, {
  clientName,
  clientSheetId,
  masterSheetId,
  itemType,
  rowNumber,
  slot,
  jobUuid,
  invoiceUuid,
  outgoingItemUuid,
  periodYm,
  sendDate,
  cellCoord,
  appId,
  newDate,
  userEmail,
  isAdmin = false,
  sessionId,
  alertKey: providedAlertKey,
  fingerprintHash: providedFp
}) {
  if (!clientSheetId || !newDate) {
    throw new Error("Missing clientSheetId or newDate");
  }

  const parsedNewDate = parseConfirmedDate_(newDate);
  if (!parsedNewDate) {
    throw new Error("Invalid target date format selected");
  }
  const formattedNewDate = toSheetDateFormat(parsedNewDate);
  const now = new Date();
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const timestamp = `${now.getDate()}-${months[now.getMonth()]} ${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;

  const directPartPaid = await updatePartPaidDateDirect({
    clientName,
    clientSheetId,
    itemType,
    rowNumber,
    slot,
    jobUuid,
    invoiceUuid,
    outgoingItemUuid,
    periodYm,
    sendDate,
    cellCoord,
    appId,
    formattedNewDate,
    parsedNewDate,
    timestamp,
    userEmail,
  });
  if (directPartPaid?.handled) {
    scheduleWaitUntil_(() =>
      logPmaActivity({
        userEmail: userEmail || "system",
        sessionId,
        alertKey: providedAlertKey,
        fingerprintHash: providedFp,
        action: itemType === "invoice" ? "UPDATE_PART_PAID_INVOICE_DATE" : "UPDATE_PART_PAID_EXPENSE_DATE",
        clientName: clientName || directPartPaid.clientName || "Unknown",
        details: itemType === "invoice"
          ? `Updated part-paid invoice expected payment date to ${formattedNewDate} (${directPartPaid.newDaysToPay} days to pay) in confirmed jobs.`
          : `Updated part-paid expense expected payment date to ${formattedNewDate} in Outgoings.`,
      }), 25);
    await invalidatePmaClientCache(
      clientSheetId || null,
      masterSheetId || directPartPaid.masterSheetId || null,
      ["jobs", "invoices", "outgoings", "cash", "views"]
    ).catch(() => { });
    if (itemType === "invoice") {
      return {
        success: true,
        itemType: "invoice",
        newDaysToPay: directPartPaid.newDaysToPay,
        formattedNewDate,
        isoDate: toInputDateFormat(parsedNewDate),
        message: `Expected payment date updated to ${formattedNewDate} (${directPartPaid.newDaysToPay} days).`,
      };
    }
    return {
      success: true,
      itemType: "expense",
      formattedNewDate,
      isoDate: toInputDateFormat(parsedNewDate),
      message: `Expected payment date updated to ${formattedNewDate}.`,
    };
  }

  if (itemType === "invoice") {
    const parsedRowNum = parseInt(rowNumber, 10);
    if (!rowNumber || isNaN(parsedRowNum) || parsedRowNum < 2 || parsedRowNum > 5000 || !slot) {
      throw new Error("Missing or invalid rowNumber or slot for invoice date update");
    }
    rowNumber = parsedRowNum;
    const slotDaysCols = { 1: "AS", 2: "AZ", 3: "BG" };
    const colLetter = slotDaysCols[slot];
    if (!colLetter) throw new Error(`Invalid slot index: ${slot}`);

    const parsedSendDate = parseConfirmedDate_(sendDate) || now;
    const newDaysToPay = Math.max(0, Math.round((parsedNewDate.getTime() - parsedSendDate.getTime()) / 86400000));

    // 1. Update Days to Pay in Confirmed sheet (defer downstream Client tab recompute)
    await withRetry(() => sheets.spreadsheets.values.update({
      spreadsheetId: clientSheetId,
      range: `Confirmed!${colLetter}${rowNumber}`,
      valueInputOption: "RAW",
      _deferBackgroundRecompute: true,
      requestBody: { values: [[newDaysToPay]] }
    }));

    // 2. Append cell note and log activity cleanly in background via waitUntil
    scheduleWaitUntil_(async () => {
      try {
        const metaResp = await sheets.spreadsheets.get({
          spreadsheetId: clientSheetId,
          fields: "sheets(properties.sheetId,properties.title)"
        });
        const confSheet = metaResp.data?.sheets?.find(s => s.properties.title === "Confirmed");
        if (confSheet) {
          const gridSheetId = confSheet.properties.sheetId;
          const colIdx = (slot === 1 ? 44 : (slot === 2 ? 51 : 58)); // 0-indexed column
          const auditNote = `${timestamp}: Expected payment date adjusted to ${formattedNewDate} (${newDaysToPay} days to pay) by ${userEmail || "user"}.`;
          await sheets.spreadsheets.batchUpdate({
            spreadsheetId: clientSheetId,
            requestBody: {
              requests: [{
                updateCells: {
                  range: {
                    sheetId: gridSheetId,
                    startRowIndex: rowNumber - 1,
                    endRowIndex: rowNumber,
                    startColumnIndex: colIdx,
                    endColumnIndex: colIdx + 1
                  },
                  rows: [{
                    values: [{
                      note: auditNote
                    }]
                  }],
                  fields: "note"
                }
              }]
            }
          });
        }
      } catch (noteErr) {
        console.warn("Could not append audit note on Confirmed cell:", noteErr.message);
      }

      await logPmaActivity({
        userEmail: userEmail || "system",
        sessionId,
        alertKey: providedAlertKey,
        fingerprintHash: providedFp,
        action: "UPDATE_PART_PAID_INVOICE_DATE",
        clientName: clientName || "Unknown",
        details: `Updated part-paid invoice expected payment date to ${formattedNewDate} (${newDaysToPay} days to pay) in confirmed jobs.`
      });
    }, 25);

    await flushImmediateAndScheduleBackgroundClientRecomputes(sheets, clientName).catch(() => { });
    await invalidatePmaClientCache(
      clientSheetId || null,
      masterSheetId || null,
      ["jobs", "invoices", "outgoings", "cash", "views"]
    ).catch(() => { });

    return {
      success: true,
      itemType: "invoice",
      newDaysToPay,
      formattedNewDate,
      isoDate: toInputDateFormat(parsedNewDate),
      message: `Expected payment date updated to ${formattedNewDate} (${newDaysToPay} days).`
    };

  } else if (itemType === "expense") {
    if (!cellCoord) {
      throw new Error("Missing cellCoord for expense date update");
    }
    const coordMatch = String(cellCoord).trim().match(/^([A-Z]{1,2})(\d{1,3})$/i);
    if (!coordMatch) {
      throw new Error(`Invalid cell coordinate: ${cellCoord}`);
    }
    const cleanCellCoord = `${coordMatch[1].toUpperCase()}${parseInt(coordMatch[2], 10)}`;
    const colLetters = coordMatch[1].toUpperCase();
    const parsedExpRow = parseInt(coordMatch[2], 10);
    let colIdx = 0;
    for (let i = 0; i < colLetters.length; i++) {
      colIdx = colIdx * 26 + (colLetters.charCodeAt(i) - 64);
    }
    colIdx -= 1; // 0-indexed
    const isEditableOutgoingsRow =
      parsedExpRow !== 225 &&
      parsedExpRow !== 226 &&
      ((parsedExpRow >= 13 && parsedExpRow <= 110) || (parsedExpRow >= 126 && parsedExpRow <= 224));
    const isEditableMonthlyCol =
      (colIdx >= 6 && colIdx <= 17) ||
      (colIdx >= 21 && colIdx <= 32) ||
      (colIdx >= 36 && colIdx <= 47);
    if (!isEditableOutgoingsRow || !isEditableMonthlyCol) {
      throw new Error(`Invalid Outgoings cell coordinate: ${cellCoord}`);
    }
    cellCoord = cleanCellCoord;

    const cellRange = `Outgoings!${cellCoord}`;
    const metaResp = await sheets.spreadsheets.get({
      spreadsheetId: clientSheetId,
      ranges: [cellRange],
      fields: "sheets(properties.sheetId,properties.title,data(rowData(values(note))))"
    });
    const sheetObj = metaResp.data?.sheets?.[0];
    const gridSheetId = sheetObj?.properties?.sheetId;
    const currentNote = sheetObj?.data?.[0]?.rowData?.[0]?.values?.[0]?.note || "";

    let updatedNote = currentNote;
    if (appId && updatedNote.includes(appId)) {
      const blocks = updatedNote.split(/(?=\{App ID:)/i);
      const hasBalanceStatus = blocks.some(b => b.includes(appId) && (b.toLowerCase().includes("balance") || b.toLowerCase().includes("part-paid (balance)")));
      const newBlocks = blocks.map(b => {
        if (b.includes(appId)) {
          if (!hasBalanceStatus || b.toLowerCase().includes("balance") || b.toLowerCase().includes("part-paid (balance)")) {
            if (/\{Pay date:\s*[^}]*\}/i.test(b)) {
              return b.replace(/\{Pay date:\s*[^}]*\}/i, `{Pay date: ${formattedNewDate}}`);
            } else {
              return b + `{Pay date: ${formattedNewDate}}`;
            }
          }
        }
        return b;
      });
      updatedNote = newBlocks.join("");
    } else if (/\{Pay date:\s*[^}]*\}/i.test(updatedNote)) {
      updatedNote = updatedNote.replace(/\{Pay date:\s*[^}]*\}/i, `{Pay date: ${formattedNewDate}}`);
    } else {
      updatedNote = `${updatedNote}\n\n[${timestamp}]: Expected pay date adjusted to ${formattedNewDate} by ${userEmail || "user"}.`;
    }

    const rowNum = parsedExpRow;

    await sheets.spreadsheets.batchUpdate({
      spreadsheetId: clientSheetId,
      _deferBackgroundRecompute: true,
      requestBody: {
        requests: [{
          updateCells: {
            range: {
              sheetId: gridSheetId,
              startRowIndex: rowNum - 1,
              endRowIndex: rowNum,
              startColumnIndex: colIdx,
              endColumnIndex: colIdx + 1
            },
            rows: [{
              values: [{
                note: updatedNote
              }]
            }],
            fields: "note"
          }
        }]
      }
    });

    const safeOutgNotesVal = typeof updatedNote === "string" && /^[\s'’]*[=+\-@]/.test(updatedNote)
      ? `'${updatedNote.replace(/^[\s'’]+/, "")}`
      : String(updatedNote ?? "");
    await sheets.spreadsheets.values.update({
      spreadsheetId: clientSheetId,
      range: `OutgNotes!${cellCoord}`,
      valueInputOption: "RAW",
      _deferBackgroundRecompute: true,
      requestBody: { values: [[safeOutgNotesVal]] },
    }).catch((err) => console.warn("⚠️ OutgNotes mirror warning (handleUpdatePartPaidDate):", err.message));

    scheduleWaitUntil_(() =>
      logPmaActivity({
        userEmail: userEmail || "system",
        sessionId,
        alertKey: providedAlertKey,
        fingerprintHash: providedFp,
        action: "UPDATE_PART_PAID_EXPENSE_DATE",
        clientName: clientName || "Unknown",
        details: `Updated part-paid expense expected payment date to ${formattedNewDate} on Outgoings cell ${cellCoord}.`
      })
      , 25);

    await flushImmediateAndScheduleBackgroundClientRecomputes(sheets, clientName).catch(() => { });
    await invalidatePmaClientCache(
      clientSheetId || null,
      masterSheetId || null,
      ["jobs", "invoices", "outgoings", "cash", "views"]
    ).catch(() => { });

    return {
      success: true,
      itemType: "expense",
      formattedNewDate,
      isoDate: toInputDateFormat(parsedNewDate),
      message: `Expected payment date updated to ${formattedNewDate}.`
    };
  }

  throw new Error(`Unknown itemType: "${itemType}"`);
}

/**
 * Checks the Client Sheet "Salaries" tab for recent months where salary actuals/overrides
 * have been captured for at least one employee, one or more employees still have blank
 * actuals (rows 4..53) and are therefore silently pulling non-zero forecast costs
 * (rows 154..203), AND either:
 *   a) the relevant month's payroll has been run via the EoM "Import payroll" flow, or
 *   b) today is on or after the 15th of the subsequent month.
 */
export async function checkSalaryForecastInActualMonth_(clientName, clientSheetId, masterSheetId, sharedData, sheets) {
  if (sharedData?.relationalBundle && Array.isArray(sharedData.relationalBundle.employees)) {
    return checkSalaryForecastInActualMonthFromEntities_(
      clientName,
      clientSheetId,
      masterSheetId,
      sharedData,
      sheets
    );
  }
  const alerts = [];
  const relSalaryData = sharedData?.relationalBundle?.salaryCheckData || null;
  if (!relSalaryData && (!clientSheetId || !sheets)) return alerts;

  try {
    let salHeaderRow = [];
    let employeesRows = [];
    let actualsRows = [];
    let salForecast = [];
    let outgHeaderRow = [];
    let contractorsRows = [];

    if (relSalaryData) {
      salHeaderRow = relSalaryData.salHeaderRow || [];
      employeesRows = relSalaryData.employeesRows || [];
      actualsRows = relSalaryData.actualsRows || [];
      salForecast = relSalaryData.salForecast || [];
      outgHeaderRow = relSalaryData.outgHeaderRow || [];
      contractorsRows = relSalaryData.contractorsRows || [];
      if (employeesRows.length === 0) return alerts;
    } else {
      const resp = await withRetry(() =>
        sheets.spreadsheets.values.batchGet({
          spreadsheetId: clientSheetId,
          ranges: [
            "Salaries!A1:JC53",
            "Salaries!L154:JC203",
            "Outgoings!A1:AZ112",
          ],
          valueRenderOption: "UNFORMATTED_VALUE",
        })
      );

      const ranges = resp.data?.valueRanges || [];
      const salTop = ranges[0]?.values || [];
      salForecast = ranges[1]?.values || [];
      const outgoingsGrid = ranges[2]?.values || [];

      if (salTop.length < 4) return alerts;

      salHeaderRow = salTop[0] || [];
      employeesRows = salTop.slice(3, 53); // Rows 4..53
      actualsRows = employeesRows.map((r) => (r || []).slice(11)); // Col L onwards
      outgHeaderRow = outgoingsGrid[0] || [];
      contractorsRows = outgoingsGrid.slice(11, 112); // Outgoings rows 12..112
    }

    // Build month -> colIndex map for Outgoings
    const outgColByKey = new Map();
    for (let c = 6; c < outgHeaderRow.length; c++) {
      const m = parseHeaderMonthMeta_(outgHeaderRow[c]);
      if (m) {
        outgColByKey.set(`${m.year}-${m.monthIdx}`, c);
      }
    }

    const now = sharedData?.now instanceof Date ? sharedData.now : new Date();
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const minCheckMonthStart = new Date(now.getFullYear(), now.getMonth() - 3, 1);

    const candidateMonths = [];
    for (let c = 11; c < salHeaderRow.length; c += 7) {
      const mMeta = parseHeaderMonthMeta_(salHeaderRow[c]);
      if (!mMeta) continue;

      const monthKey = `${mMeta.year}-${mMeta.monthIdx}`;
      const monthStart = new Date(mMeta.year, mMeta.monthIdx, 1);
      if (monthStart < minCheckMonthStart) continue;

      const colOffset = c - 11;
      const outgoingsMonthColIdx = outgColByKey.has(monthKey) ? outgColByKey.get(monthKey) : -1;

      const { actualEmployeeCount, forecastOnlyEmployees } = findForecastOnlyEmployeesInMonth_({
        employeesRows,
        actualsRows,
        forecastRows: salForecast,
        colOffset,
        monthMeta: mMeta,
        contractorsRows,
        outgoingsMonthColIdx,
        employeeMetaBySlot: relSalaryData?.employeeMetaBySlot || [],
      });

      if (actualEmployeeCount < 1) continue;
      if (forecastOnlyEmployees.length === 0) continue;

      const targetMonthKey = `${mMeta.year}-${String(mMeta.monthIdx + 1).padStart(2, "0")}`;
      const subsequentMonth15th = new Date(mMeta.year, mMeta.monthIdx + 1, 15);
      const isOnOrAfter15thOfNextMonth = todayStart >= subsequentMonth15th;

      candidateMonths.push({
        c,
        mMeta,
        targetMonthKey,
        actualEmployeeCount,
        forecastOnlyEmployees,
        isOnOrAfter15thOfNextMonth,
      });
    }

    if (candidateMonths.length === 0) return alerts;

    const monthsNeedingEomCheck = candidateMonths
      .filter((cm) => !cm.isOnOrAfter15thOfNextMonth)
      .map((cm) => cm.targetMonthKey);

    let payrollRunTargetMonths = new Set();
    if (monthsNeedingEomCheck.length > 0) {
      if (sharedData?.eomPayrollRunTargetMonths instanceof Set) {
        payrollRunTargetMonths = sharedData.eomPayrollRunTargetMonths;
      } else {
        payrollRunTargetMonths = await getEomPayrollRunTargetMonthsForClient_(
          sheets,
          clientName,
          monthsNeedingEomCheck
        );
      }
    }

    for (const cm of candidateMonths) {
      const hasPayrollBeenRun = payrollRunTargetMonths.has(cm.targetMonthKey);
      if (!hasPayrollBeenRun && !cm.isOnOrAfter15thOfNextMonth) continue;

      const { c, mMeta, targetMonthKey, actualEmployeeCount, forecastOnlyEmployees } = cm;
      const colStartLetter = colIdxToLetter(c);

      for (const emp of forecastOnlyEmployees) {
        const contractorNote = emp.contractorAmount > 0
          ? ` Also has £${emp.contractorAmount.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} recorded under Contractors in ${mMeta.label}.`
          : "";
        const rolePart = emp.role ? ` (${emp.role})` : "";
        const costFmt = emp.forecastEmployerCost.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

        alerts.push({
          alertType: "salary_forecast_in_actual_month",
          alertKey: `salary_forecast_in_actual_month|${clientName}|${emp.sheetRow ?? emp.employeeUuid ?? emp.name}|${mMeta.label}`,
          legacyAlertKey: `salary_forecast_in_actual_month|${clientName}|${emp.name}|${mMeta.label}`,
          heading: `${emp.name} still on salary forecast in ${mMeta.label}`,
          detail: `${emp.name}${rolePart} has no salary actuals recorded for ${mMeta.label} and is still contributing £${costFmt} from forecast.${contractorNote}`,
          explanation: `Salary actuals are recorded for ${actualEmployeeCount} team member${actualEmployeeCount !== 1 ? "s" : ""} in ${mMeta.label}, but ${emp.name} has no actuals entered so Pulse is still including £${costFmt} from forecast (Salary £${emp.forecastSalary.toFixed(2)}, Er NICs £${emp.forecastErNic.toFixed(2)}, Er pension £${emp.forecastErPen.toFixed(2)}).${contractorNote}`,
          clientName,
          employeeName: emp.name,
          employeeUuid: emp.employeeUuid || null,
          role: emp.role,
          monthLabel: mMeta.label,
          monthKey: targetMonthKey,
          sheetRow: emp.sheetRow,
          colStartLetter,
          forecastSalary: emp.forecastSalary,
          forecastErNic: emp.forecastErNic,
          forecastErPen: emp.forecastErPen,
          forecastEmployerCost: emp.forecastEmployerCost,
          deliveryPct: emp.deliveryPct,
          startDate: emp.startDate,
          isoStartDate: emp.isoStartDate,
          suggestedNextStartIso: emp.suggestedNextStartIso,
          contractorAmount: emp.contractorAmount,
          actualEmployeeCount,
          metadata: {
            clientName,
            clientSheetId,
            masterSheetId,
            employeeName: emp.name,
            employeeUuid: emp.employeeUuid || null,
            role: emp.role,
            monthLabel: mMeta.label,
            monthKey: targetMonthKey,
            sheetRow: emp.sheetRow,
            colStartLetter,
            forecastSalary: emp.forecastSalary,
            forecastErNic: emp.forecastErNic,
            forecastErPen: emp.forecastErPen,
            forecastEmployerCost: emp.forecastEmployerCost,
            deliveryPct: emp.deliveryPct,
            startDate: emp.startDate,
            isoStartDate: emp.isoStartDate,
            suggestedNextStartIso: emp.suggestedNextStartIso,
            contractorAmount: emp.contractorAmount,
            actualEmployeeCount,
            explanation: `Salary actuals are recorded for ${actualEmployeeCount} team member${actualEmployeeCount !== 1 ? "s" : ""} in ${mMeta.label}, but ${emp.name} has no actuals entered so Pulse is still including £${costFmt} from forecast (Salary £${emp.forecastSalary.toFixed(2)}, Er NICs £${emp.forecastErNic.toFixed(2)}, Er pension £${emp.forecastErPen.toFixed(2)}).${contractorNote}`,
          },
        });
      }
    }
  } catch (err) {
    console.error(`Error in checkSalaryForecastInActualMonth_ for ${clientName}:`, err.message);
  }

  return alerts;
}

export async function handleResolveSalaryForecastMismatch(sheets, {
  clientName,
  clientSheetId,
  masterSheetId,
  sheetRow,
  employeeUuid = null,
  employeeName = "",
  colStartLetter,
  monthKey = null,
  monthLabel,
  resolutionAction,
  newStartDate,
  sessionUser,
}) {
  return await applySalaryForecastResolution_({
    sheets,
    clientSheetId,
    masterSheetId,
    clientName,
    sheetRow,
    employeeUuid,
    employeeName,
    colStartLetter,
    monthKey,
    monthLabel,
    resolutionAction,
    newStartDate,
    sessionUser,
  });
}

/**
 * Proactive check: raises alerts whenever an external Google Sheet cell link
 * failed to sync (missing permissions, renamed tab, invalid/blank/formula error cell).
 * Last synced values on the job remain preserved until resolved.
 */
export async function checkExternalSheetSyncErrors_(clientId, clientName, clientSheetId, masterSheetId) {
  const alerts = [];
  if (!clientId) return alerts;
  try {
    const { getExternalSheetLinkErrorsForClient } = await import("./externalSheetLinksService.js");
    const linkErrors = await getExternalSheetLinkErrorsForClient(clientId);
    for (const err of linkErrors) {
      const lastValNum = Number(err.lastValue) || 0;
      const lastValFmt = `£${lastValNum.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
      const jobLabel = [err.customerName, err.jobName].filter(Boolean).join(" — ");
      const sourceLoc = err.sheetName && err.cellRef ? `${err.sheetName}!${err.cellRef}` : err.cellRef || "";
      const detail = `Failed to sync ${err.fieldLabel.toLowerCase()} for ${jobLabel || "job"}${sourceLoc ? ` from external Google Sheet (${sourceLoc})` : ""}: ${err.lastError} Last synced value (${lastValFmt}) has been preserved.`;

      alerts.push({
        alertType: "external_sheet_sync_error",
        alertKey: `external_sheet_sync_error|${clientName}|${err.jobId}|${err.fieldType}`,
        heading: `External Google Sheet sync failed — ${jobLabel || "Job"} (${err.fieldLabel})`,
        detail,
        explanation: detail,
        severity: "warning",
        clientName,
        endClientName: err.customerName || "",
        customerName: err.customerName || "",
        jobName: err.jobName || "",
        tabName: err.tabName,
        rowNum: err.rowNum,
        jobUuid: err.jobId,
        fieldType: err.fieldType,
        fieldLabel: err.fieldLabel,
        externalSheetName: err.sheetName,
        externalCellRef: err.cellRef,
        externalUrl: err.spreadsheetUrl,
        lastError: err.lastError,
        lastValue: lastValNum,
        lastSyncedAt: err.lastSyncedAt,
        lastCheckedAt: err.lastCheckedAt,
        metadata: {
          clientName,
          clientSheetId,
          masterSheetId,
          endClientName: err.customerName || "",
          customerName: err.customerName || "",
          jobName: err.jobName || "",
          tabName: err.tabName,
          rowNum: err.rowNum,
          jobUuid: err.jobId,
          fieldType: err.fieldType,
          fieldLabel: err.fieldLabel,
          externalSheetName: err.sheetName,
          externalCellRef: err.cellRef,
          externalUrl: err.spreadsheetUrl,
          lastError: err.lastError,
          lastValue: lastValNum,
          lastSyncedAt: err.lastSyncedAt,
          lastCheckedAt: err.lastCheckedAt,
        },
      });
    }
  } catch (e) {
    console.warn(`Error in checkExternalSheetSyncErrors_ for ${clientName}:`, e?.message || e);
  }
  return alerts;
}

/**
 * Admin-only background safety watchdog: inspects closed historical months
 * from cached Postgres snapshots (`evaluateClientAccountingCrossCheck`) and
 * raises one consolidated alert per `(clientName, periodYm)` ONLY when an
 * item previously signed off by an admin has subsequently drifted beyond
 * £1.00 (`status === "drifted_since_signoff"`) across:
 *   - Invoiced revenue vs accounting P&L
 *   - Unexplained operating profit bridge variance
 *   - Closing bank balance vs Balance Sheet
 *   - Dividends vs Balance Sheet equity movement
 */
export async function checkAccountingCrossCheckDrift_(clientIdOrObj, clientNameArg) {
  const alerts = [];
  const clientId =
    clientIdOrObj && typeof clientIdOrObj === "object"
      ? clientIdOrObj.clientId
      : clientIdOrObj;
  const clientName =
    clientIdOrObj && typeof clientIdOrObj === "object"
      ? (clientIdOrObj.clientName || clientNameArg || "")
      : (clientNameArg || "");
  if (!clientId) return alerts;
  try {
    const {
      evaluateClientAccountingCrossCheck,
      CROSS_CHECK_TOLERANCE,
    } = await import("./accountingCrossCheckService.js");
    const evalRes = await evaluateClientAccountingCrossCheck(
      { clientId, clientName },
      { includeYear0: false }
    );
    if (!evalRes || !Array.isArray(evalRes.months) || evalRes.months.length === 0) {
      return alerts;
    }

    const WATCHED_CHECKS = [
      { key: "invoiced_vs_acct_revenue", label: "Invoiced revenue vs accounting P&L" },
      { key: "operating_profit_residual", label: "Operating profit missing from Pulse" },
      { key: "closing_bank_balance", label: "Closing bank balance vs balance sheet" },
      { key: "dividends_and_drawings", label: "Dividends vs balance sheet equity" },
    ];

    const currency = evalRes.currencySymbol || "£";
    const fmt = (v) => {
      const n = Number(v) || 0;
      return `${n < 0 ? "-" : ""}${currency}${Math.abs(n).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    };

    for (const m of evalRes.months) {
      if (!m?.hasPl) continue;
      const issues = [];
      for (const spec of WATCHED_CHECKS) {
        const cell = m.cells?.[spec.key];
        if (!cell) continue;
        if (cell.status !== "drifted_since_signoff") continue;
        const absVar = Math.abs(Number(cell.variance) || 0);
        if (absVar <= CROSS_CHECK_TOLERANCE) continue;
        issues.push({
          key: spec.key,
          label: spec.label,
          pulseAmount: cell.pulseAmount,
          accountingAmount: cell.accountingAmount,
          variance: cell.variance,
          status: cell.status,
          driftFromSignoff: cell.driftFromSignoff || 0,
        });
      }

      if (issues.length === 0) continue;

      const maxAbsVariance = Math.max(...issues.map((i) => Math.abs(Number(i.variance) || 0)));
      const fingerprint = issues
        .map((i) => `${i.key}:${Number(i.variance).toFixed(2)}:${i.status}`)
        .join(",");
      const detailParts = issues.map((i) => {
        const driftedSuffix = i.status === "drifted_since_signoff" ? " (drifted since sign-off)" : "";
        return `${i.label}: ${fmt(i.variance)} variance${driftedSuffix}`;
      });
      const detail = `${detailParts.join("; ")}.`;

      alerts.push({
        alertType: "accounting_cross_check_drift",
        alertKey: `accounting_cross_check_drift|${clientName}|${m.ym}|${fingerprint}`,
        legacyAlertKey: `accounting_cross_check_drift|${clientName}|${m.ym}`,
        severity: "warning",
        heading: `Accounting cross-check discrepancy — ${m.label}`,
        detail,
        clientName,
        periodYm: m.ym,
        monthLabel: m.label,
        issueCount: issues.length,
        maxAbsVariance,
        issues,
        metadata: {
          clientId,
          clientName,
          periodYm: m.ym,
          monthLabel: m.label,
          issueCount: issues.length,
          maxAbsVariance,
          issues,
        },
      });
    }

    // Cumulative 12-month combined Dividends + DLA check (replaces noisy monthly dividend alerts)
    const last12Div = evalRes.periodSummaries?.last12m;
    const divInfo = last12Div?.dividends;
    if (
      last12Div?.bsCount >= 3 &&
      divInfo &&
      divInfo.status === "drifted_since_signoff"
    ) {
      const targetVar = Math.abs(divInfo.combinedVariance) < Math.abs(divInfo.variance)
        ? divInfo.combinedVariance
        : divInfo.variance;
      if (Math.abs(targetVar) > CROSS_CHECK_TOLERANCE) {
        const driftedSuffix = divInfo.status === "drifted_since_signoff" ? " (drifted since sign-off)" : "";
        const fp = `cum_div:${Number(divInfo.variance).toFixed(2)}:${Number(divInfo.combinedVariance).toFixed(2)}:${divInfo.status}`;
        alerts.push({
          alertType: "accounting_cross_check_drift",
          alertKey: `accounting_cross_check_drift|${clientName}|CUMULATIVE_12M|${fp}`,
          legacyAlertKey: `accounting_cross_check_drift|${clientName}|CUMULATIVE_12M`,
          severity: "warning",
          heading: `Accounting cross-check discrepancy — Last 12 months dividends & DLA`,
          detail: `Last 12 months dividends (${fmt(divInfo.variance)} vs equity dividends, ${fmt(divInfo.combinedVariance)} vs equity dividends + DLA)${driftedSuffix}.`,
          clientName,
          periodYm: "CUMULATIVE_12M",
          monthLabel: "Last 12 months",
          issueCount: 1,
          maxAbsVariance: Math.abs(targetVar),
          issues: [{
            key: "dividends_and_drawings",
            label: "Last 12 months dividends & DLA",
            pulseAmount: divInfo.pulseDividends,
            accountingAmount: divInfo.acctCombinedDrawings,
            variance: targetVar,
            status: divInfo.status,
          }],
          metadata: {
            clientId,
            clientName,
            periodYm: "CUMULATIVE_12M",
            monthLabel: "Last 12 months",
            issueCount: 1,
            maxAbsVariance: Math.abs(targetVar),
          },
        });
      }
    }
  } catch (e) {
    console.warn(`Error in checkAccountingCrossCheckDrift_ for ${clientName}:`, e?.message || e);
  }
  return alerts;
}

const REVALIDATABLE_JOB_PROACTIVE_TYPES = new Set([
  "revenue_mismatch",
  "direct_costs_mismatch",
  "uninvoiced_revenue",
  "uninvoiced_new_job",
  "unreceived_expenses",
  "pipeline_confirmed_overlap",
  "job_structure_error",
  "retainer_schedule_anomaly",
  "sheet_bridge_retainer_edit",
  "duplicate_confirmed_job",
]);

/**
 * Re-runs the targeted proactive check for a single client job alert after editing
 * in JobDetailModal. Auto-resolves the alert in AlertMemory & caches if fixed, or
 * returns the refreshed alert payload if still active.
 */
export async function handleRevalidateProactiveAlert(sheets, {
  clientName = "",
  clientSheetId = "",
  masterSheetId = "",
  alertType = "",
  alertKey = "",
  legacyAlertKey = "",
  stableJobKey = "",
  confirmedRow = null,
  rowIndex = null,
  sessionId = "",
  automationCommanderSheetId = "",
  userEmail = "",
  isSysAdmin = false,
}) {
  if (!REVALIDATABLE_JOB_PROACTIVE_TYPES.has(alertType)) {
    return { success: true, resolved: false, skipped: true };
  }
  const sbCtx = await resolveSupabaseSheetContext({
    spreadsheetId: clientSheetId || masterSheetId || "",
    clientName: clientName || "",
  }).catch(() => null);
  if (!sbCtx?.clientId) {
    return { success: true, resolved: false, skipped: true };
  }

  const effClientName = sbCtx.clientName || clientName;
  const effClientSheetId = sbCtx.clientSheetId || clientSheetId;
  const effMasterSheetId = sbCtx.masterSheetId || masterSheetId;

  const { preloadClientRelationalProactiveBundle, buildRelationalSharedDataFromBundle } = await import("./relationalProactiveService.js");
  const bundle = await preloadClientRelationalProactiveBundle(sbCtx, {
    includeMasterMeta: true,
    includeJobs: true,
    includeInputs: false,
    includeFinancials: false,
    includeInvoices: alertType === "revenue_mismatch" || alertType === "uninvoiced_revenue" || alertType === "uninvoiced_new_job" || alertType === "retainer_schedule_anomaly" || alertType === "sheet_bridge_retainer_edit" || alertType === "duplicate_confirmed_job",
    includePl: false,
  });
  const sharedData = buildRelationalSharedDataFromBundle(bundle, {});

  let freshAlerts = [];
  if (alertType === "revenue_mismatch") {
    const [rev, uninv] = await Promise.all([
      checkRevenueMismatch_(effClientName, effClientSheetId, sharedData),
      checkUninvoicedRevenue_(effClientName, effClientSheetId, sharedData),
    ]);
    freshAlerts = deduplicateProactiveJobAlerts_([...(rev || []), ...(uninv || [])]).filter(
      (a) => a.alertType === "revenue_mismatch"
    );
  } else if (alertType === "uninvoiced_revenue") {
    freshAlerts = await checkUninvoicedRevenue_(effClientName, effClientSheetId, sharedData);
  } else if (alertType === "uninvoiced_new_job") {
    const [newJobs, uninv] = await Promise.all([
      checkUninvoicedNewJobs_(effClientName, effClientSheetId, sharedData),
      checkUninvoicedRevenue_(effClientName, effClientSheetId, sharedData),
    ]);
    freshAlerts = deduplicateProactiveJobAlerts_([...(newJobs || []), ...(uninv || [])]).filter(
      (a) => a.alertType === "uninvoiced_new_job"
    );
  } else if (alertType === "direct_costs_mismatch") {
    freshAlerts = await checkDirectCostsMismatch_(effClientName, effClientSheetId, sharedData);
  } else if (alertType === "unreceived_expenses") {
    freshAlerts = await checkUnreceivedExpenses_(effClientName, effClientSheetId, sharedData);
  } else if (alertType === "pipeline_confirmed_overlap") {
    freshAlerts = await checkPipelineConfirmedOverlap_(effClientName, effClientSheetId, sharedData);
  } else if (alertType === "job_structure_error") {
    freshAlerts = await checkJobStructureErrors_(effClientName, effClientSheetId, sharedData);
  } else if (alertType === "stale_unrecon_gap") {
    freshAlerts = await checkStaleUnreconGapExpenses_(effClientName, effClientSheetId, sharedData, sheets);
  } else if (alertType === "retainer_schedule_anomaly") {
    freshAlerts = await checkRetainerScheduleAnomalies_(effClientName, effMasterSheetId, sharedData);
  } else if (alertType === "sheet_bridge_retainer_edit") {
    freshAlerts = await checkSheetBridgeRetainerEdits_(effClientName, effMasterSheetId, sharedData);
  } else if (alertType === "duplicate_confirmed_job") {
    freshAlerts = await checkDuplicateConfirmedJobs_(effClientName, effMasterSheetId, sharedData);
  }

  const cleanStableKey = String(stableJobKey || "").trim();
  const cleanLegacyKey = String(legacyAlertKey || "").trim();
  const cleanAlertKey = String(alertKey || "").trim();
  const parsedRow = parseInt(confirmedRow, 10);

  const activeMatch = (freshAlerts || []).find((a) => {
    if (cleanAlertKey && a.alertKey === cleanAlertKey) return true;
    if (cleanLegacyKey && (a.legacyAlertKey === cleanLegacyKey || a.alertKey?.startsWith(`${cleanLegacyKey}|`))) return true;
    if (cleanStableKey && a.stableJobKey === cleanStableKey) return true;
    if (Number.isInteger(parsedRow) && parsedRow >= 2 && Number(a.confirmedRow) === parsedRow) return true;
    return false;
  });

  if (!activeMatch) {
    if (cleanAlertKey) {
      await resolveSingleProactiveAlertInMemoryAndCache({
        sheets,
        acId: automationCommanderSheetId,
        clientName: effClientName,
        alertType,
        alertKey: cleanAlertKey,
        rowIndex,
        resolution: `Auto-resolved after editing job (${userEmail || "user"})`,
        sessionId,
      }).catch(() => { });
    }
    return {
      success: true,
      resolved: true,
      alertKey: cleanAlertKey,
      message: "Alert automatically cleared after saving job changes.",
    };
  }

  const outMatch = isSysAdmin
    ? activeMatch
    : {
        ...activeMatch,
        detail: typeof activeMatch.detail === "string" ? sanitizeSpreadsheetTerms(activeMatch.detail) : activeMatch.detail,
        confirmedRow: undefined,
        metadata: activeMatch.metadata
          ? { ...activeMatch.metadata, confirmedRow: undefined }
          : activeMatch.metadata,
      };

  return {
    success: true,
    resolved: false,
    updatedAlert: outMatch,
  };
}

const VALID_QUICK_ADJUST_MODES = {
  revenue_mismatch: new Set([
    "match_invoiced_revenue",
    "match_actual_invoices_remove_placeholders",
    "custom_revenue",
    "match_period_invoiced_revenue",
    "custom_period_revenue",
    "split_retainer_extra_to_project",
  ]),
  sheet_bridge_retainer_edit: new Set(["split_retainer_extra_to_project"]),
  direct_costs_mismatch: new Set(["match_expenses_budget", "custom_direct_costs"]),
  unreceived_expenses: new Set([
    "match_received_expenses",
    "zero_direct_costs",
    "custom_direct_costs",
    "match_period_received_expenses",
    "zero_period_direct_costs",
    "custom_period_direct_costs",
  ]),
  uninvoiced_new_job: new Set(["push_start_date"]),
};

/**
 * Pure validator & calculator for quick inline adjustments on `revenue_mismatch`,
 * `direct_costs_mismatch`, `unreceived_expenses`, and `uninvoiced_new_job` alerts.
 */
export function computeQuickProactiveJobAdjustment_({
  alertType = "",
  mode = "",
  currentFeeRevenue = 0,
  currentRechargedExpenses = 0,
  currentDirectCosts = 0,
  currentStartDate = "",
  currentEndDate = "",
  liveFeeInvoiced = 0,
  liveRechargedInvoiced = 0,
  liveTotalRealInvoiced = 0,
  liveActualFeeInvoiced = 0,
  liveActualRechargedInvoiced = 0,
  liveActualTotalInvoiced = 0,
  liveManualPlaceholderCount = 0,
  liveManualPlaceholderTotal = 0,
  liveTotalExpenses = 0,
  liveTotalRealReceived = 0,
  includeRecharged = false,
  newFeeRevenue,
  newRechargedExpenses,
  newDirectCosts,
  newStartDate,
  today = new Date(),
}) {
  const allowedModes = VALID_QUICK_ADJUST_MODES[alertType];
  if (!allowedModes || !allowedModes.has(mode)) {
    return { valid: false, error: "Unsupported adjustment mode for this alert type." };
  }
  const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

  if (alertType === "revenue_mismatch") {
    let targetFeeRevenue = round2(currentFeeRevenue);
    let targetRechargedExpenses = round2(currentRechargedExpenses);
    if (mode === "match_invoiced_revenue") {
      targetFeeRevenue = Math.max(0, round2(liveFeeInvoiced));
      targetRechargedExpenses = includeRecharged ? Math.max(0, round2(liveRechargedInvoiced)) : targetRechargedExpenses;
    } else if (mode === "match_actual_invoices_remove_placeholders") {
      targetFeeRevenue = Math.max(0, round2(liveActualFeeInvoiced));
      targetRechargedExpenses = includeRecharged ? Math.max(0, round2(liveActualRechargedInvoiced)) : targetRechargedExpenses;
      const billableBudget = round2(targetFeeRevenue + targetRechargedExpenses);
      const totalInv = round2(liveActualTotalInvoiced);
      const billableDiff = Math.abs(round2(totalInv - billableBudget));
      const rechargedDiff = Math.abs(round2(round2(liveActualRechargedInvoiced) - targetRechargedExpenses));
      return {
        valid: true,
        updates: {
          feeRevenue: targetFeeRevenue,
          rechargedExpenses: targetRechargedExpenses,
        },
        removeManualPlaceholders: true,
        billableBudget,
        totalInvoiced: totalInv,
        feeInvoiced: round2(liveActualFeeInvoiced),
        rechargedInvoiced: round2(liveActualRechargedInvoiced),
        manualPlaceholderCount: 0,
        manualPlaceholderTotal: 0,
        manualPlaceholderFee: 0,
        manualPlaceholderRecharged: 0,
        actualTotalInvoiced: totalInv,
        actualFeeInvoiced: round2(liveActualFeeInvoiced),
        actualRechargedInvoiced: round2(liveActualRechargedInvoiced),
        resolved: billableDiff <= 1.0 && rechargedDiff <= 1.0,
        diff: billableDiff,
      };
    } else {
      if (newFeeRevenue === undefined || newFeeRevenue === null || String(newFeeRevenue).trim() === "") {
        return { valid: false, error: "Enter a revenue amount." };
      }
      const parsedFee = parseFloat(String(newFeeRevenue).replace(/[£$€,\s]/g, ""));
      if (!Number.isFinite(parsedFee) || parsedFee < 0 || parsedFee > 1e9) {
        return { valid: false, error: "Revenue must be a valid non-negative amount." };
      }
      targetFeeRevenue = round2(parsedFee);
      if (newRechargedExpenses !== undefined && newRechargedExpenses !== null && String(newRechargedExpenses).trim() !== "") {
        const parsedRech = parseFloat(String(newRechargedExpenses).replace(/[£$€,\s]/g, ""));
        if (!Number.isFinite(parsedRech) || parsedRech < 0 || parsedRech > 1e9) {
          return { valid: false, error: "Recharged expenses must be a valid non-negative amount." };
        }
        targetRechargedExpenses = round2(parsedRech);
      }
    }
    const billableBudget = round2(targetFeeRevenue + targetRechargedExpenses);
    const totalInv = round2(liveTotalRealInvoiced);
    const billableDiff = Math.abs(round2(totalInv - billableBudget));
    const rechargedDiff = Math.abs(round2(round2(liveRechargedInvoiced) - targetRechargedExpenses));
    return {
      valid: true,
      updates: {
        feeRevenue: targetFeeRevenue,
        rechargedExpenses: targetRechargedExpenses,
      },
      billableBudget,
      totalInvoiced: totalInv,
      resolved: billableDiff <= 1.0 && rechargedDiff <= 1.0,
      diff: billableDiff,
    };
  }

  if (alertType === "direct_costs_mismatch" || alertType === "unreceived_expenses") {
    let targetDirectCosts = round2(currentDirectCosts);
    if (mode === "match_expenses_budget") {
      targetDirectCosts = Math.max(0, round2(liveTotalExpenses));
    } else if (mode === "match_received_expenses") {
      targetDirectCosts = Math.max(0, round2(liveTotalRealReceived));
    } else if (mode === "zero_direct_costs") {
      targetDirectCosts = 0;
    } else {
      if (newDirectCosts === undefined || newDirectCosts === null || String(newDirectCosts).trim() === "") {
        return { valid: false, error: "Enter a direct cost budget amount." };
      }
      const parsedDc = parseFloat(String(newDirectCosts).replace(/[£$€,\s]/g, ""));
      if (!Number.isFinite(parsedDc) || parsedDc < 0 || parsedDc > 1e9) {
        return { valid: false, error: "Direct cost budget must be a valid non-negative amount." };
      }
      targetDirectCosts = round2(parsedDc);
    }
    const compareTotal = alertType === "unreceived_expenses" ? round2(liveTotalRealReceived) : round2(liveTotalExpenses);
    const diff = alertType === "unreceived_expenses"
      ? round2(targetDirectCosts - compareTotal)
      : Math.abs(round2(compareTotal - targetDirectCosts));
    return {
      valid: true,
      updates: { directCosts: targetDirectCosts },
      directCosts: targetDirectCosts,
      compareTotal,
      diff: Math.max(0, diff),
      resolved: diff <= 1.0,
    };
  }

  if (alertType === "uninvoiced_new_job") {
    const iso = String(newStartDate || "").trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) {
      return { valid: false, error: "Select a valid start date." };
    }
    const [yy, mm, dd] = iso.split("-").map(Number);
    const nextStart = new Date(yy, mm - 1, dd);
    if (isNaN(nextStart.getTime())) {
      return { valid: false, error: "Select a valid start date." };
    }
    const curEndParsed = currentEndDate && !isNoEndDateSentinel(currentEndDate) ? parseConfirmedDate_(currentEndDate) : null;
    let targetEndSheet = null;
    if (curEndParsed && curEndParsed < nextStart) {
      const curStartParsed = parseConfirmedDate_(currentStartDate);
      const durationMs = curStartParsed && curEndParsed >= curStartParsed ? (curEndParsed.getTime() - curStartParsed.getTime()) : 0;
      const shiftedEnd = new Date(nextStart.getTime() + durationMs);
      targetEndSheet = toSheetDateFormat(shiftedEnd);
    }
    const todayMid = new Date(today.getFullYear(), today.getMonth(), today.getDate());
    const oneMonthAgo = new Date(todayMid);
    oneMonthAgo.setMonth(oneMonthAgo.getMonth() - 1);
    return {
      valid: true,
      updates: {
        startDateSheet: toSheetDateFormat(nextStart),
        ...(targetEndSheet ? { endDateSheet: targetEndSheet } : {}),
      },
      resolved: nextStart > oneMonthAgo,
    };
  }

  return { valid: false, error: "Unsupported adjustment." };
}

/**
 * Applies a quick inline adjustment to a Confirmed job for `revenue_mismatch`,
 * `direct_costs_mismatch`, `unreceived_expenses`, or `uninvoiced_new_job`.
 */
export async function handleQuickAdjustProactiveJob(sheets, {
  clientName = "",
  clientSheetId = "",
  masterSheetId = "",
  alertType = "",
  mode = "",
  jobUuid = null,
  confirmedRow = null,
  endClientName = "",
  jobName = "",
  projectCode = "",
  includeRecharged = false,
  newFeeRevenue,
  newRechargedExpenses,
  newDirectCosts,
  newStartDate,
  crmOverride = false,
  crmOverrideNote = "",
  confirmFormulaOverride = false,
  retainerPeriodId = null,
  periodIndex = null,
  rowOffset = null,
  periodYm = "",
  jobInvoiceId = null,
  retainerAmount,
  extraAmount,
  extraJobName = "",
  extraStartDate = "",
  extraEndDate = "",
  extraProductLine = "",
  copyCommission = true,
  isSysAdmin = false,
  canOverrideCrm = false,
  userEmail = "",
  userRole = "",
  sessionId = "",
  alertKey = "",
  fingerprintHash = "",
}) {
  if (!VALID_QUICK_ADJUST_MODES[alertType]?.has(mode)) {
    return { success: false, statusCode: 400, error: "Invalid quick adjustment request." };
  }
  if (!clientSheetId && !clientName) {
    return { success: false, statusCode: 400, error: "Missing client context." };
  }

  const sbCtx = await resolveSupabaseSheetContext({
    spreadsheetId: clientSheetId || "",
    clientName: clientName || "",
  }).catch(() => null);
  const supabase = isSupabaseConfigured() ? getSupabaseAdmin() : null;
  if (!sbCtx?.clientId || !supabase) {
    return { success: false, statusCode: 500, error: "Could not resolve client workspace." };
  }

  const effectiveClientSheetId = sbCtx.clientSheetId || clientSheetId || "";
  const effectiveMasterSheetId = sbCtx.masterSheetId || masterSheetId || "";
  const effectiveClientName = sbCtx.clientName || clientName || "";

  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const JOB_SELECT_COLS =
    "id, tab_type, sheet_row_num, customer_name, job_name, project_code, revenue, direct_costs, recharged_expenses, start_date, end_date, job_type, vat_applicable, product_line, retainer_series_id, is_job_costing, jc_job_revenue, extra_fields";

  let job = null;
  if (jobUuid && UUID_RE.test(String(jobUuid).trim())) {
    const { data: byId } = await supabase
      .from("pulse_jobs")
      .select(JOB_SELECT_COLS)
      .eq("client_id", sbCtx.clientId)
      .eq("tab_type", "confirmed")
      .eq("id", String(jobUuid).trim())
      .limit(1)
      .maybeSingle();
    if (byId?.id) job = byId;
  }

  const parsedRow = parseInt(confirmedRow, 10);
  if (!job && Number.isInteger(parsedRow) && parsedRow >= 2 && parsedRow <= 50000) {
    const { data: byRow } = await supabase
      .from("pulse_jobs")
      .select(JOB_SELECT_COLS)
      .eq("client_id", sbCtx.clientId)
      .eq("tab_type", "confirmed")
      .eq("sheet_row_num", parsedRow)
      .limit(1)
      .maybeSingle();
    if (byRow?.id) job = byRow;
  }

  if (!job && (endClientName || jobName)) {
    const allConfirmedJobs = await fetchAllPagedRows(() =>
      supabase
        .from("pulse_jobs")
        .select(JOB_SELECT_COLS)
        .eq("client_id", sbCtx.clientId)
        .eq("tab_type", "confirmed")
        .order("sheet_row_num", { ascending: true })
    ).then((r) => r?.data || []).catch(() => []);
    const ecNorm = String(endClientName || "").trim().toLowerCase();
    const jnNorm = String(jobName || "").trim().toLowerCase();
    const pcNorm = String(projectCode || "").trim().toLowerCase();
    job =
      allConfirmedJobs.find(
        (j) =>
          String(j.customer_name || "").trim().toLowerCase() === ecNorm &&
          String(j.job_name || "").trim().toLowerCase() === jnNorm &&
          (!pcNorm || String(j.project_code || "").trim().toLowerCase() === pcNorm)
      ) ||
      allConfirmedJobs.find(
        (j) =>
          String(j.customer_name || "").trim().toLowerCase() === ecNorm &&
          String(j.job_name || "").trim().toLowerCase() === jnNorm
      ) ||
      null;
  }

  if (!job?.id) {
    return { success: false, statusCode: 404, error: "Could not locate this confirmed job." };
  }

  const isRetainerJob = Boolean(
    job.retainer_series_id || String(job.job_type || "").toLowerCase().includes("retainer")
  );
  if (alertType === "direct_costs_mismatch" && isRetainerJob) {
    return { success: false, statusCode: 400, error: "Quick budget adjustment is not supported for retainers." };
  }
  if (mode === "match_actual_invoices_remove_placeholders" && isRetainerJob) {
    return { success: false, statusCode: 400, error: "Quick placeholder removal is not supported for retainers." };
  }

  if (mode === "split_retainer_extra_to_project") {
    if (alertType === "sheet_bridge_retainer_edit" && !isSysAdmin) {
      return { success: false, statusCode: 403, error: "Forbidden." };
    }
    const isVariableRetainer = /\bvariable\b/i.test(String(job.job_type || ""));
    if (!isRetainerJob || isVariableRetainer) {
      return { success: false, statusCode: 400, error: "Splitting extra items applies only to fixed-schedule retainers." };
    }

    const { data: jobInvRows } = await fetchAllPagedRows(() =>
      supabase
        .from("pulse_job_invoices")
        .select("id, job_id, accounting_invoice_id, row_offset, slot_index, amount, invoice_ref, send_date, days_to_pay, status, of_which_recharged, cost_month, raw_cells, custom_formulas, field_formulas")
        .eq("client_id", sbCtx.clientId)
        .eq("job_id", job.id)
        .gt("row_offset", 0)
        .order("row_offset", { ascending: true })
        .order("slot_index", { ascending: true })
    ).catch(() => ({ data: [] }));

    const childInvs = Array.isArray(jobInvRows) ? jobInvRows : [];
    let targetInv = null;
    if (jobInvoiceId && UUID_RE.test(String(jobInvoiceId).trim())) {
      targetInv = childInvs.find((i) => i.id === String(jobInvoiceId).trim()) || null;
    }
    if (!targetInv && rowOffset !== null && rowOffset !== undefined && rowOffset !== "" && Number.isInteger(Number(rowOffset))) {
      const targetOff = Number(rowOffset);
      targetInv = childInvs
        .filter((i) => Number(i.row_offset) === targetOff && parseMoney_(i.amount) > 0.005)
        .sort((a, b) => parseMoney_(b.amount) - parseMoney_(a.amount))[0] || null;
    }
    if (!targetInv?.id) {
      return { success: false, statusCode: 404, error: "Could not locate the retainer invoice to split." };
    }

    const parseAmtStrict = (v) => {
      const n = parseFloat(String(v ?? "").replace(/[£$€,\s]/g, ""));
      return Number.isFinite(n) ? Math.round(n * 100) / 100 : NaN;
    };
    const retAmt = parseAmtStrict(retainerAmount);
    const extAmt = parseAmtStrict(extraAmount);
    if (!Number.isFinite(retAmt) || retAmt < 0.01 || !Number.isFinite(extAmt) || extAmt < 0.01) {
      return { success: false, statusCode: 400, error: "Retainer and extra amounts must both be at least £0.01." };
    }
    const rechAmt = Math.max(0, Math.round(parseMoney_(targetInv.of_which_recharged) * 100) / 100);
    const liveInvTotal = Math.round(parseMoney_(targetInv.amount) * 100) / 100;
    const liveInvFee = Math.round((liveInvTotal - rechAmt) * 100) / 100;
    if (Math.abs((retAmt + extAmt) - liveInvFee) > 0.05) {
      return {
        success: false,
        statusCode: 400,
        error: `Split amounts (£${retAmt.toFixed(2)} + £${extAmt.toFixed(2)}) must equal the current invoice fee (£${liveInvFee.toFixed(2)}).`,
      };
    }

    const cleanExtraName = sanitizeFormulaInput(
      String(extraJobName || "").replace(/[\r\n]+/g, " ").trim().slice(0, 160) || "Additional hours"
    );

    const resolveIsoOrShortToDate = (raw) => {
      const s = String(raw || "").trim();
      if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
        const [yy, mm, dd] = s.split("-").map(Number);
        const dt = new Date(yy, mm - 1, dd);
        return isNaN(dt.getTime()) ? null : dt;
      }
      return parseConfirmedDate_(s);
    };
    const invSentDt = targetInv.send_date ? parseConfirmedDate_(targetInv.send_date) : null;
    const fallbackYm = /^\d{4}-\d{2}$/.test(String(periodYm || "").trim())
      ? String(periodYm).trim()
      : (invSentDt ? `${invSentDt.getFullYear()}-${String(invSentDt.getMonth() + 1).padStart(2, "0")}` : null);
    let startDt = resolveIsoOrShortToDate(extraStartDate);
    let endDt = resolveIsoOrShortToDate(extraEndDate);
    if (!startDt && fallbackYm) {
      const [yy, mm] = fallbackYm.split("-").map(Number);
      startDt = new Date(yy, mm - 1, 1);
    }
    if (!endDt && startDt) {
      endDt = new Date(startDt.getFullYear(), startDt.getMonth() + 1, 0);
    }
    if (!startDt || !endDt || isNaN(startDt.getTime()) || isNaN(endDt.getTime()) || endDt < startDt) {
      return { success: false, statusCode: 400, error: "Select a valid month or date range for the extra project." };
    }
    const extraStartSheet = toSheetDateFormat(startDt);
    const extraEndSheet = toSheetDateFormat(endDt);
    const dateConfSheet = targetInv.send_date ? toSheetDateFormat(targetInv.send_date) : extraStartSheet;

    // 1. Update original child retainer invoice amount (clearing amount formula overrides)
    const nextRetTotal = Math.round((retAmt + rechAmt) * 100) / 100;
    const nextRawCells = Array.isArray(targetInv.raw_cells) ? [...targetInv.raw_cells] : [];
    if (nextRawCells.length > 0) nextRawCells[0] = nextRetTotal;
    const nextFieldFormulas =
      targetInv.field_formulas && typeof targetInv.field_formulas === "object" && !Array.isArray(targetInv.field_formulas)
        ? { ...targetInv.field_formulas }
        : {};
    delete nextFieldFormulas.amount;
    const nextCustomFormulas =
      targetInv.custom_formulas && typeof targetInv.custom_formulas === "object" && !Array.isArray(targetInv.custom_formulas)
        ? { ...targetInv.custom_formulas }
        : {};
    for (const fk of Object.keys(nextCustomFormulas)) {
      if (fk === "0" || fk.endsWith(":0")) delete nextCustomFormulas[fk];
    }
    const { error: updInvErr } = await supabase
      .from("pulse_job_invoices")
      .update({
        amount: nextRetTotal,
        ...(nextRawCells.length > 0 ? { raw_cells: nextRawCells } : {}),
        field_formulas: nextFieldFormulas,
        custom_formulas: nextCustomFormulas,
      })
      .eq("client_id", sbCtx.clientId)
      .eq("id", targetInv.id);
    if (updInvErr) {
      return { success: false, statusCode: 500, error: "Could not update retainer invoice amount." };
    }

    const { syncJobBridgeLayoutAfterDirectWrite } = await import("./phase8BridgeLayoutService.js");
    await syncJobBridgeLayoutAfterDirectWrite(supabase, sbCtx, { tabName: "Confirmed", jobId: job.id, repackSlots: false });

    // 2. Create the ad-hoc Confirmed project for the extra amount (reusing same invoice ref/status/dates)
    const { createJobFromInvoiceDirect } = await import("./relationalWorkspaceCatalogService.js");
    const createRes = await createJobFromInvoiceDirect({
      clientSheetId: effectiveClientSheetId,
      clientName: effectiveClientName,
      masterSheetId: effectiveMasterSheetId,
      jobName: cleanExtraName,
      projectCode: "",
      revenue: extAmt,
      directCosts: 0,
      vatYesNo: job.vat_applicable || "Yes",
      projectType: "Project",
      startDate: extraStartSheet,
      endDate: extraEndSheet,
      daysToPay: targetInv.days_to_pay !== null && targetInv.days_to_pay !== undefined ? targetInv.days_to_pay : undefined,
      rechargedExpenses: 0,
      invoice: {
        client: job.customer_name || endClientName || "",
        job: cleanExtraName,
        amount: extAmt,
        ofWhichRechgd: 0,
        invoiceNo: targetInv.invoice_ref || "",
        sentDate: targetInv.send_date || extraStartSheet,
        status: targetInv.status || "Sent",
        daysToPay: targetInv.days_to_pay !== null && targetInv.days_to_pay !== undefined ? targetInv.days_to_pay : undefined,
      },
      skipCommit: true,
    });
    if (!createRes?.success || !createRes?.jobUuid) {
      // Best-effort rollback of retainer invoice amount
      await supabase
        .from("pulse_job_invoices")
        .update({ amount: liveInvTotal, raw_cells: targetInv.raw_cells, field_formulas: targetInv.field_formulas, custom_formulas: targetInv.custom_formulas })
        .eq("client_id", sbCtx.clientId)
        .eq("id", targetInv.id);
      return { success: false, statusCode: 500, error: createRes?.error || "Could not create split ad-hoc project." };
    }

    const newJobId = createRes.jobUuid;
    const cleanProductLine = sanitizeFormulaInput(String(extraProductLine || job.product_line || "").trim().slice(0, 120));
    const { data: newJobRow } = await supabase
      .from("pulse_jobs")
      .select("raw_scalars")
      .eq("client_id", sbCtx.clientId)
      .eq("id", newJobId)
      .maybeSingle();
    const mergedRawScalars = {
      ...(newJobRow?.raw_scalars && typeof newJobRow.raw_scalars === "object" && !Array.isArray(newJobRow.raw_scalars)
        ? newJobRow.raw_scalars
        : {}),
      3: dateConfSheet,
      ...(cleanProductLine ? { 36: cleanProductLine } : {}),
    };
    await supabase
      .from("pulse_jobs")
      .update({
        date_confirmed: dateConfSheet,
        ...(cleanProductLine ? { product_line: cleanProductLine } : {}),
        raw_scalars: mergedRawScalars,
      })
      .eq("client_id", sbCtx.clientId)
      .eq("id", newJobId);
    if (targetInv.accounting_invoice_id) {
      await supabase
        .from("pulse_job_invoices")
        .update({ accounting_invoice_id: targetInv.accounting_invoice_id })
        .eq("client_id", sbCtx.clientId)
        .eq("job_id", newJobId);
    }

    // 3. Optionally clone percentage-based commissions from the retainer onto the new project
    let copiedCommissionsCount = 0;
    const affectedTabs = ["Confirmed"];
    if (copyCommission) {
      try {
        const commFilters = [`job_id.eq.${job.id}`];
        if (job.retainer_series_id && UUID_RE.test(String(job.retainer_series_id))) {
          commFilters.push(`retainer_series_id.eq.${job.retainer_series_id}`);
        }
        const { data: existingComms } = await supabase
          .from("pulse_job_commissions")
          .select("id, payee_type, employee_id, outgoing_item_id, payee_display_name, calc_basis, rate_pct, payment_trigger, spread_months, spread_anchor, timing_override_mode, timing_cutoff_day, timing_lag_days")
          .eq("client_id", sbCtx.clientId)
          .or(commFilters.join(","));
        const { upsertClientJobCommission } = await import("./commissionsService.js");
        const seenSig = new Set();
        for (const c of existingComms || []) {
          if (!c || c.calc_basis === "fixed_amount") continue;
          const rate = Number(c.rate_pct);
          if (!Number.isFinite(rate) || rate <= 0) continue;
          const sig = `${c.payee_type}|${c.employee_id || ""}|${c.outgoing_item_id || ""}|${c.payee_display_name || ""}|${rate}|${c.calc_basis}`;
          if (seenSig.has(sig)) continue;
          seenSig.add(sig);
          await upsertClientJobCommission({
            clientId: sbCtx.clientId,
            clientName: effectiveClientName,
            userEmail: userEmail || "system",
            supabase,
            payload: {
              jobId: newJobId,
              tabType: "confirmed",
              payeeType: c.payee_type,
              employeeId: c.employee_id || null,
              outgoingItemId: c.outgoing_item_id || null,
              payeeDisplayName: c.payee_display_name || "",
              externalPayeeName: c.payee_type === "external" ? (c.payee_display_name || "") : "",
              calcBasis: c.calc_basis,
              ratePct: rate,
              paymentTrigger: c.payment_trigger,
              spreadMonths: c.spread_months,
              spreadAnchor: c.spread_anchor,
              timingOverrideMode: c.timing_override_mode || "inherit",
              timingCutoffDay: c.timing_cutoff_day,
              timingLagDays: c.timing_lag_days,
            },
          });
          copiedCommissionsCount++;
        }
        if (copiedCommissionsCount > 0) affectedTabs.push("Outgoings");
      } catch (commErr) {
        console.warn(`[split_retainer_extra_to_project] Commission clone warning:`, commErr?.message || commErr);
      }
    }

    // 4. Single atomic projection commit
    const { commitDirectRelationalProjectionToEngine_ } = await import("./masterEngineRecomputeService.js");
    await commitDirectRelationalProjectionToEngine_(sbCtx, affectedTabs, { deferComparisonRecompute: false });

    // 5. Resolve alert & log activity
    if (alertKey) {
      await resolveSingleProactiveAlertInMemoryAndCache({
        sheets,
        clientName: effectiveClientName,
        alertType,
        alertKey,
        resolution: `Split invoice ${targetInv.invoice_ref || ""} into £${retAmt.toFixed(2)} retainer + £${extAmt.toFixed(2)} project "${cleanExtraName}" (${userEmail || "user"})`,
        sessionId,
      }).catch(() => { });
    }
    const summaryMsg = `Split invoice ${targetInv.invoice_ref || ""}: kept £${retAmt.toFixed(2)} on retainer and moved £${extAmt.toFixed(2)} to "${cleanExtraName}"${copiedCommissionsCount > 0 ? ` (${copiedCommissionsCount} commission rule${copiedCommissionsCount === 1 ? "" : "s"} applied)` : ""}.`;
    scheduleWaitUntil_(() =>
      logPmaActivity({
        userEmail: userEmail || "system",
        sessionId,
        alertKey,
        fingerprintHash,
        action: "SPLIT_RETAINER_INVOICE",
        clientName: effectiveClientName || "Unknown",
        details: `${job.customer_name || endClientName || "client"} — ${job.job_name || jobName || "job"}: ${summaryMsg}`,
      }), 25);

    return {
      success: true,
      statusCode: 200,
      resolved: true,
      jobUuid: job.id,
      newJobUuid: newJobId,
      alertType,
      retainerAmount: retAmt,
      extraAmount: extAmt,
      extraJobName: cleanExtraName,
      copiedCommissionsCount,
      message: summaryMsg,
    };
  }

  const isPeriodRevMode =
    alertType === "revenue_mismatch" &&
    (mode === "match_period_invoiced_revenue" || mode === "custom_period_revenue");

  if (isPeriodRevMode) {
    if (!isRetainerJob) {
      return { success: false, statusCode: 400, error: "Period-specific fee adjustment applies only to fixed retainers." };
    }
    const { data: periodInvs } = await fetchAllPagedRows(() =>
      supabase
        .from("pulse_job_invoices")
        .select("id, retainer_period_id, row_offset, invoice_ref, status, amount, of_which_recharged")
        .eq("client_id", sbCtx.clientId)
        .eq("job_id", job.id)
        .order("row_offset", { ascending: true })
        .order("slot_index", { ascending: true })
    ).catch(() => ({ data: [] }));
    const targetRowOff =
      rowOffset !== null && rowOffset !== undefined && rowOffset !== "" && Number.isInteger(Number(rowOffset))
        ? Number(rowOffset)
        : (periodIndex !== null && periodIndex !== undefined && periodIndex !== "" && Number.isInteger(Number(periodIndex))
          ? Number(periodIndex) + 1
          : null);
    let livePeriodFeeTotal = 0;
    for (const inv of periodInvs || []) {
      const inPeriod = retainerPeriodId
        ? inv.retainer_period_id === retainerPeriodId || (!inv.retainer_period_id && targetRowOff !== null && Number(inv.row_offset) === targetRowOff)
        : (targetRowOff !== null && Number(inv.row_offset) === targetRowOff);
      if (!inPeriod) continue;
      if (inv?.amount === "" || inv?.amount === null || inv?.amount === undefined) continue;
      livePeriodFeeTotal += parseMoney_(inv.amount) - parseMoney_(inv.of_which_recharged);
    }
    livePeriodFeeTotal = Math.max(0, Math.round(livePeriodFeeTotal * 100) / 100);

    let targetPeriodRev = livePeriodFeeTotal;
    if (mode === "custom_period_revenue") {
      const parsedRev = parseFloat(String(newFeeRevenue ?? "").replace(/[£$€,\s]/g, ""));
      if (!Number.isFinite(parsedRev) || parsedRev < 0 || parsedRev > 1e9) {
        return { success: false, statusCode: 400, error: "Revenue must be a valid non-negative amount." };
      }
      targetPeriodRev = Math.round(parsedRev * 100) / 100;
    }

    const { updateFixedRetainerPeriodRevenueDirect } = await import("./relationalRetainersService.js");
    const periodRes = await updateFixedRetainerPeriodRevenueDirect({
      clientId: sbCtx.clientId,
      clientSheetId: effectiveClientSheetId,
      masterSheetId: effectiveMasterSheetId,
      clientName: effectiveClientName,
      tabName: "Confirmed",
      jobUuid: job.id,
      retainerSeriesId: job.retainer_series_id || null,
      retainerPeriodId: retainerPeriodId || null,
      periodIndex,
      rowOffset: targetRowOff,
      periodYm: periodYm || "",
      newPeriodRevenue: targetPeriodRev,
      resetToBase: false,
      allowPlacedPeriod: true,
      isSysAdmin: Boolean(isSysAdmin),
      userEmail: String(userEmail || ""),
    });
    if (!periodRes?.handled || !periodRes?.success) {
      const rawErr = periodRes?.error || "Could not update retainer period expected fee.";
      return {
        success: false,
        statusCode: periodRes?.statusCode || 400,
        error: isSysAdmin ? rawErr : sanitizeSpreadsheetTerms(rawErr),
      };
    }

    const diff = Math.abs(Math.round((livePeriodFeeTotal - targetPeriodRev) * 100) / 100);
    const resolved = diff <= 1.0;
    const pLbl = periodRes.periodYm || periodYm || "period";
    const summaryMsg = resolved
      ? `Period fee (${pLbl}) set to £${targetPeriodRev.toFixed(2)} — alert resolved.`
      : `Period fee (${pLbl}) set to £${targetPeriodRev.toFixed(2)} (£${diff.toFixed(2)} difference).`;

    scheduleWaitUntil_(() =>
      logPmaActivity({
        userEmail: userEmail || "system",
        sessionId,
        alertKey,
        fingerprintHash,
        action: "QUICK_ADJUST_PROACTIVE_JOB",
        clientName: effectiveClientName || "Unknown",
        details: `${job.customer_name || endClientName || "client"} — ${job.job_name || jobName || "job"} (${alertType}): ${summaryMsg}`,
      }), 25);

    return {
      success: true,
      statusCode: 200,
      resolved,
      jobUuid: job.id,
      alertType,
      retainerPeriodId: periodRes.retainerPeriodId,
      periodYm: periodRes.periodYm,
      feeRevenue: targetPeriodRev,
      billableBudget: targetPeriodRev,
      totalInvoiced: livePeriodFeeTotal,
      feeInvoiced: livePeriodFeeTotal,
      diff,
      message: summaryMsg,
    };
  }

  const isPeriodUnrecMode =
    alertType === "unreceived_expenses" &&
    (mode === "match_period_received_expenses" || mode === "zero_period_direct_costs" || mode === "custom_period_direct_costs");

  if (isPeriodUnrecMode) {
    if (!isRetainerJob) {
      return { success: false, statusCode: 400, error: "Period-specific direct cost adjustment applies only to fixed retainers." };
    }
    const { data: periodExps } = await fetchAllPagedRows(() =>
      supabase
        .from("pulse_job_expenses")
        .select("id, retainer_period_id, row_offset, external_app_id, description, status, amount")
        .eq("client_id", sbCtx.clientId)
        .eq("job_id", job.id)
        .order("row_offset", { ascending: true })
        .order("slot_index", { ascending: true })
    ).catch(() => ({ data: [] }));

    const targetRowOff =
      rowOffset !== null && rowOffset !== undefined && rowOffset !== "" && Number.isInteger(Number(rowOffset))
        ? Number(rowOffset)
        : (periodIndex !== null && periodIndex !== undefined && periodIndex !== "" && Number.isInteger(Number(periodIndex))
          ? Number(periodIndex) + 1
          : null);

    let livePeriodRealReceived = 0;
    for (const exp of periodExps || []) {
      const inPeriod = retainerPeriodId
        ? exp.retainer_period_id === retainerPeriodId || (!exp.retainer_period_id && targetRowOff !== null && Number(exp.row_offset) === targetRowOff)
        : (targetRowOff !== null && Number(exp.row_offset) === targetRowOff);
      if (!inPeriod) continue;
      if (exp?.amount === "" || exp?.amount === null || exp?.amount === undefined) continue;
      if (!isPlaceholderExpense(exp.external_app_id, exp.description, exp.status)) {
        livePeriodRealReceived += parseMoney_(exp.amount);
      }
    }
    livePeriodRealReceived = Math.round(livePeriodRealReceived * 100) / 100;

    let targetPeriodDc = livePeriodRealReceived;
    if (mode === "zero_period_direct_costs") {
      targetPeriodDc = 0;
    } else if (mode === "custom_period_direct_costs") {
      const parsedDc = parseFloat(String(newDirectCosts ?? "").replace(/[£$€,\s]/g, ""));
      if (!Number.isFinite(parsedDc) || parsedDc < 0 || parsedDc > 1e9) {
        return { success: false, statusCode: 400, error: "Direct cost budget must be a valid non-negative amount." };
      }
      targetPeriodDc = Math.round(parsedDc * 100) / 100;
    }

    const { updateFixedRetainerPeriodDirectCostDirect } = await import("./relationalRetainersService.js");
    const periodRes = await updateFixedRetainerPeriodDirectCostDirect({
      clientId: sbCtx.clientId,
      clientSheetId: effectiveClientSheetId,
      masterSheetId: effectiveMasterSheetId,
      clientName: effectiveClientName,
      tabName: "Confirmed",
      jobUuid: job.id,
      retainerSeriesId: job.retainer_series_id || null,
      retainerPeriodId: retainerPeriodId || null,
      periodIndex,
      rowOffset: targetRowOff,
      periodYm: periodYm || "",
      newPeriodDirectCosts: targetPeriodDc,
      resetToBase: false,
      isSysAdmin: Boolean(isSysAdmin),
      userEmail: String(userEmail || ""),
    });
    if (!periodRes?.handled || !periodRes?.success) {
      const rawErr = periodRes?.error || "Could not update retainer period direct cost budget.";
      return {
        success: false,
        statusCode: periodRes?.statusCode || 400,
        error: isSysAdmin ? rawErr : sanitizeSpreadsheetTerms(rawErr),
      };
    }

    const diff = Math.max(0, Math.round((targetPeriodDc - livePeriodRealReceived) * 100) / 100);
    const resolved = diff <= 1.0;
    const pLbl = periodRes.periodYm || periodYm || "period";
    const summaryMsg = resolved
      ? `Period direct cost budget (${pLbl}) set to £${targetPeriodDc.toFixed(2)} — alert resolved.`
      : `Period direct cost budget (${pLbl}) set to £${targetPeriodDc.toFixed(2)} (£${diff.toFixed(2)} difference).`;

    scheduleWaitUntil_(() =>
      logPmaActivity({
        userEmail: userEmail || "system",
        sessionId,
        alertKey,
        fingerprintHash,
        action: "QUICK_ADJUST_PROACTIVE_JOB",
        clientName: effectiveClientName || "Unknown",
        details: `${job.customer_name || endClientName || "client"} — ${job.job_name || jobName || "job"} (${alertType}): ${summaryMsg}`,
      }), 25);

    return {
      success: true,
      statusCode: 200,
      resolved,
      jobUuid: job.id,
      alertType,
      retainerPeriodId: periodRes.retainerPeriodId,
      periodYm: periodRes.periodYm,
      directCosts: targetPeriodDc,
      compareTotal: livePeriodRealReceived,
      diff,
      message: summaryMsg,
    };
  }

  let liveTotalRealInvoiced = 0;
  let liveRechargedInvoiced = 0;
  let liveFeeInvoiced = 0;
  let liveActualTotalInvoiced = 0;
  let liveActualRechargedInvoiced = 0;
  let liveActualFeeInvoiced = 0;
  let liveManualPlaceholderCount = 0;
  let liveManualPlaceholderTotal = 0;
  let liveTotalExpenses = 0;
  let liveTotalRealReceived = 0;

  if (alertType === "revenue_mismatch") {
    const { data: jobInvoices } = await fetchAllPagedRows(() =>
      supabase
        .from("pulse_job_invoices")
        .select("id, invoice_ref, status, amount, of_which_recharged")
        .eq("client_id", sbCtx.clientId)
        .eq("job_id", job.id)
        .order("slot_order", { ascending: true })
        .order("id", { ascending: true })
    ).catch(() => ({ data: [] }));
    for (const inv of jobInvoices || []) {
      const amt = parseMoney_(inv?.amount);
      const rech = parseMoney_(inv?.of_which_recharged);
      if (
        (inv?.amount === "" || inv?.amount === null || inv?.amount === undefined) &&
        Math.abs(rech) < 0.005
      ) {
        continue;
      }
      liveTotalRealInvoiced += amt;
      liveRechargedInvoiced += rech;
      if (Math.abs(amt) > 0.004 || Math.abs(rech) > 0.004) {
        const cls = classifyRevenueMismatchInvoiceSlot(inv?.invoice_ref, inv?.status);
        if (cls.isManualPlaceholder) {
          liveManualPlaceholderCount++;
          liveManualPlaceholderTotal += amt;
        } else if (!cls.isAutoPlaceholder) {
          liveActualTotalInvoiced += amt;
          liveActualRechargedInvoiced += rech;
        }
      }
    }
    liveTotalRealInvoiced = Math.round(liveTotalRealInvoiced * 100) / 100;
    liveRechargedInvoiced = Math.round(liveRechargedInvoiced * 100) / 100;
    liveFeeInvoiced = Math.round((liveTotalRealInvoiced - liveRechargedInvoiced) * 100) / 100;
    liveActualTotalInvoiced = Math.round(liveActualTotalInvoiced * 100) / 100;
    liveActualRechargedInvoiced = Math.round(liveActualRechargedInvoiced * 100) / 100;
    liveActualFeeInvoiced = Math.round((liveActualTotalInvoiced - liveActualRechargedInvoiced) * 100) / 100;
    liveManualPlaceholderTotal = Math.round(liveManualPlaceholderTotal * 100) / 100;
  } else if (alertType === "direct_costs_mismatch" || alertType === "unreceived_expenses") {
    const { data: jobExpenses } = await fetchAllPagedRows(() =>
      supabase
        .from("pulse_job_expenses")
        .select("id, retainer_period_id, row_offset, external_app_id, description, status, amount")
        .eq("client_id", sbCtx.clientId)
        .eq("job_id", job.id)
        .order("slot_order", { ascending: true })
        .order("id", { ascending: true })
    ).catch(() => ({ data: [] }));
    const targetRowOff =
      isRetainerJob && alertType === "unreceived_expenses" && rowOffset !== null && rowOffset !== undefined && rowOffset !== "" && Number.isInteger(Number(rowOffset))
        ? Number(rowOffset)
        : (isRetainerJob && alertType === "unreceived_expenses" && periodIndex !== null && periodIndex !== undefined && periodIndex !== "" && Number.isInteger(Number(periodIndex))
          ? Number(periodIndex) + 1
          : null);
    for (const exp of jobExpenses || []) {
      if (exp?.amount === "" || exp?.amount === null || exp?.amount === undefined) continue;
      if (isRetainerJob && alertType === "unreceived_expenses" && (retainerPeriodId || targetRowOff !== null)) {
        const inPeriod = retainerPeriodId
          ? exp.retainer_period_id === retainerPeriodId || (!exp.retainer_period_id && targetRowOff !== null && Number(exp.row_offset) === targetRowOff)
          : (targetRowOff !== null && Number(exp.row_offset) === targetRowOff);
        if (!inPeriod) continue;
      }
      const amt = parseMoney_(exp.amount);
      liveTotalExpenses += amt;
      const refVal = String(exp?.external_app_id || "").trim();
      if (!isPlaceholderExpense(refVal, exp?.description, exp?.status)) {
        liveTotalRealReceived += amt;
      }
    }
    liveTotalExpenses = Math.round(liveTotalExpenses * 100) / 100;
    liveTotalRealReceived = Math.round(liveTotalRealReceived * 100) / 100;
  }

  const rawRev = Number(job.revenue) || 0;
  const currentFeeRevenue = Math.round(
    (job.is_job_costing && rawRev === 0 && Number(job.jc_job_revenue) ? Number(job.jc_job_revenue) : rawRev) * 100
  ) / 100;
  const currentRechargedExpenses = Math.round((Number(job.recharged_expenses) || 0) * 100) / 100;
  const currentDirectCosts = Math.round((Number(job.direct_costs) || 0) * 100) / 100;

  const calc = computeQuickProactiveJobAdjustment_({
    alertType,
    mode,
    currentFeeRevenue,
    currentRechargedExpenses,
    currentDirectCosts,
    currentStartDate: job.start_date || "",
    currentEndDate: job.end_date || "",
    liveFeeInvoiced,
    liveRechargedInvoiced,
    liveTotalRealInvoiced,
    liveActualFeeInvoiced,
    liveActualRechargedInvoiced,
    liveActualTotalInvoiced,
    liveManualPlaceholderCount,
    liveManualPlaceholderTotal,
    liveTotalExpenses,
    liveTotalRealReceived,
    includeRecharged: Boolean(includeRecharged),
    newFeeRevenue,
    newRechargedExpenses,
    newDirectCosts,
    newStartDate,
  });

  if (!calc.valid) {
    return { success: false, statusCode: 400, error: calc.error || "Invalid adjustment." };
  }

  const parentRow = Number(job.sheet_row_num) || (Number.isInteger(parsedRow) && parsedRow >= 2 ? parsedRow : 2);
  const normalizedUpdates = [];
  const feeChanged = calc.updates.feeRevenue !== undefined && Math.abs(calc.updates.feeRevenue - currentFeeRevenue) >= 0.01;
  const rechChanged = calc.updates.rechargedExpenses !== undefined && Math.abs(calc.updates.rechargedExpenses - currentRechargedExpenses) >= 0.01;
  if (calc.updates.feeRevenue !== undefined && (mode !== "match_actual_invoices_remove_placeholders" || feeChanged)) {
    normalizedUpdates.push({
      cellRef: `AG${parentRow}`,
      value: String(calc.updates.feeRevenue),
      _coord: { colLetters: "AG", rowNum: parentRow, cellRef: `AG${parentRow}` },
    });
  }
  if (rechChanged) {
    normalizedUpdates.push({
      cellRef: `R${parentRow}`,
      value: String(calc.updates.rechargedExpenses),
      _coord: { colLetters: "R", rowNum: parentRow, cellRef: `R${parentRow}` },
    });
  }
  if (calc.updates.directCosts !== undefined) {
    normalizedUpdates.push({
      cellRef: `AH${parentRow}`,
      value: String(calc.updates.directCosts),
      _coord: { colLetters: "AH", rowNum: parentRow, cellRef: `AH${parentRow}` },
    });
  }
  if (calc.updates.startDateSheet) {
    normalizedUpdates.push({
      cellRef: `AL${parentRow}`,
      value: String(calc.updates.startDateSheet),
      _coord: { colLetters: "AL", rowNum: parentRow, cellRef: `AL${parentRow}` },
    });
  }
  if (calc.updates.endDateSheet) {
    normalizedUpdates.push({
      cellRef: `AM${parentRow}`,
      value: String(calc.updates.endDateSheet),
      _coord: { colLetters: "AM", rowNum: parentRow, cellRef: `AM${parentRow}` },
    });
  }

  if (normalizedUpdates.length > 0) {
    const updateRes = await updateJobFieldsDirect({
      clientSheetId: effectiveClientSheetId,
      masterSheetId: effectiveMasterSheetId,
      clientName: effectiveClientName,
      tabName: "Confirmed",
      rowNum: parentRow,
      jobUuid: job.id,
      normalizedUpdates,
      endClientName: job.customer_name || endClientName,
      jobName: job.job_name || jobName,
      isSysAdmin: Boolean(isSysAdmin),
      canOverrideCrm: Boolean(canOverrideCrm),
      confirmFormulaOverride: Boolean(confirmFormulaOverride),
      crmOverride: Boolean(crmOverride),
      crmOverrideNote: String(crmOverrideNote || ""),
      userEmail: String(userEmail || ""),
      userRole: String(userRole || ""),
    });

    if (!updateRes?.handled) {
      return { success: false, statusCode: 500, error: "Direct job update is unavailable for this client." };
    }

    if (updateRes.requiresCrmOverride || updateRes.requiresFormulaOverride || updateRes.success === false) {
      const rawErr = updateRes.error || updateRes.message || "Could not update job.";
      const safeErr = isSysAdmin ? rawErr : sanitizeSpreadsheetTerms(rawErr);
      return {
        ...updateRes,
        success: false,
        statusCode: updateRes.statusCode || (updateRes.requiresCrmOverride || updateRes.requiresFormulaOverride ? 409 : 400),
        error: safeErr,
        ...(typeof updateRes.message === "string" ? { message: isSysAdmin ? updateRes.message : sanitizeSpreadsheetTerms(updateRes.message) } : {}),
      };
    }

    if (isRetainerJob && alertType === "unreceived_expenses" && calc.updates.directCosts !== undefined) {
      try {
        const [{ runRebalanceAndNormalizeJobItems }, periodsRes, invsRes, expsRes, tols] = await Promise.all([
          import("./domain/jobItemsDomainService.js"),
          supabase.from("pulse_retainer_periods").select("*").eq("client_id", sbCtx.clientId).eq("job_id", job.id).order("period_index", { ascending: true }),
          supabase.from("pulse_job_invoices").select("*").eq("client_id", sbCtx.clientId).eq("job_id", job.id).order("row_offset", { ascending: true }).order("slot_index", { ascending: true }),
          supabase.from("pulse_job_expenses").select("*").eq("client_id", sbCtx.clientId).eq("job_id", job.id).order("row_offset", { ascending: true }).order("slot_index", { ascending: true }),
          import("./sharedHelpers.js").then(({ getToleranceValues }) =>
            getToleranceValues(null, effectiveMasterSheetId || effectiveClientSheetId, {
              clientName: effectiveClientName,
              clientId: sbCtx.clientId,
            }).catch(() => ({}))
          ),
        ]);
        const updatedJobSnap = { ...job, direct_costs: calc.updates.directCosts };
        const existingExpRows = expsRes?.data || [];
        const rebRes = runRebalanceAndNormalizeJobItems({
          tabName: "Confirmed",
          job: updatedJobSnap,
          retainerPeriods: periodsRes?.data || [],
          seriesRecord: null,
          invoices: invsRes?.data || [],
          expenses: existingExpRows,
          tolerances: tols,
          normalizeKind: "expense",
          clientId: sbCtx.clientId,
          clientName: effectiveClientName,
        });
        const nextExps = rebRes?.expenses || existingExpRows;
        const exIds = new Set(existingExpRows.map((e) => e.id).filter(Boolean));
        const nxIds = new Set(nextExps.map((e) => e.id).filter(Boolean));
        const prevById = new Map(existingExpRows.filter((e) => e?.id).map((e) => [e.id, e]));
        const toUpsert = nextExps.filter((e) => {
          if (!e?.id || !exIds.has(e.id)) return false;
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
        const toInsert = nextExps.filter((e) => !e?.id || !exIds.has(e.id));
        const toDelete = existingExpRows.filter((e) => e?.id && !nxIds.has(e.id)).map((e) => e.id);
        if (toUpsert.length > 0) await supabase.from("pulse_job_expenses").upsert(toUpsert, { onConflict: "id" });
        if (toInsert.length > 0) await supabase.from("pulse_job_expenses").insert(toInsert);
        if (toDelete.length > 0) await supabase.from("pulse_job_expenses").delete().eq("client_id", sbCtx.clientId).in("id", toDelete);
        if (toUpsert.length > 0 || toInsert.length > 0 || toDelete.length > 0) {
          const { syncJobBridgeLayoutAfterDirectWrite } = await import("./phase8BridgeLayoutService.js");
          await syncJobBridgeLayoutAfterDirectWrite(supabase, sbCtx, {
            tabName: "Confirmed",
            jobId: job.id,
            repackSlots: false,
          }).catch(() => {});
        }
      } catch (rebErr) {
        console.warn("[handleQuickAdjustProactiveJob] Non-fatal retainer DC rebalance warning:", rebErr?.message || rebErr);
      }
    }
  }

  let remRes = null;
  if (calc.removeManualPlaceholders) {
    remRes = await removePlaceholderInvoicesFromJobDirect({
      clientSheetId: effectiveClientSheetId,
      masterSheetId: effectiveMasterSheetId,
      clientName: effectiveClientName,
      tabName: "Confirmed",
      jobUuid: job.id,
      rowNum: parentRow,
    });
    if (!remRes?.handled) {
      return { success: false, statusCode: 500, error: "Direct placeholder removal is unavailable for this client." };
    }
    if (remRes.success === false) {
      const rawRemErr = remRes.error || "Could not remove manual placeholders.";
      return {
        success: false,
        statusCode: remRes.statusCode || 400,
        error: isSysAdmin ? rawRemErr : sanitizeSpreadsheetTerms(rawRemErr),
      };
    }
  }

  let summaryMsg = "Job updated.";
  let removedPhCount = 0;
  if (alertType === "revenue_mismatch") {
    if (mode === "match_actual_invoices_remove_placeholders") {
      removedPhCount = Math.max(remRes?.removedManualCount || 0, liveManualPlaceholderCount);
      const phPhrase = `${removedPhCount} manual placeholder${removedPhCount === 1 ? "" : "s"}`;
      if (removedPhCount > 0) {
        if (feeChanged || rechChanged) {
          summaryMsg = calc.resolved
            ? `Revenue updated to £${calc.updates.feeRevenue.toFixed(2)} and ${phPhrase} removed — alert resolved.`
            : `Revenue updated to £${calc.updates.feeRevenue.toFixed(2)} and ${phPhrase} removed (difference £${calc.diff.toFixed(2)}).`;
        } else {
          summaryMsg = calc.resolved
            ? `Removed ${phPhrase} (revenue already matches actual invoices at £${calc.updates.feeRevenue.toFixed(2)}) — alert resolved.`
            : `Removed ${phPhrase} (difference £${calc.diff.toFixed(2)}).`;
        }
      } else if (feeChanged || rechChanged) {
        summaryMsg = calc.resolved
          ? `Revenue updated to £${calc.updates.feeRevenue.toFixed(2)} — alert resolved.`
          : `Revenue updated to £${calc.updates.feeRevenue.toFixed(2)} (difference £${calc.diff.toFixed(2)}).`;
      } else {
        summaryMsg = calc.resolved
          ? `No manual placeholders remain and revenue matches actual invoices (£${calc.updates.feeRevenue.toFixed(2)}) — alert resolved.`
          : `No manual placeholders remain (difference £${calc.diff.toFixed(2)}).`;
      }
    } else {
      summaryMsg = calc.resolved
        ? `Revenue updated to £${calc.updates.feeRevenue.toFixed(2)} — alert resolved.`
        : `Revenue updated to £${calc.updates.feeRevenue.toFixed(2)} (difference £${calc.diff.toFixed(2)}).`;
    }
  } else if (alertType === "direct_costs_mismatch" || alertType === "unreceived_expenses") {
    summaryMsg = calc.resolved
      ? `Direct cost budget updated to £${calc.updates.directCosts.toFixed(2)} — alert resolved.`
      : `Direct cost budget updated to £${calc.updates.directCosts.toFixed(2)} (£${calc.diff.toFixed(2)} difference).`;
  } else if (alertType === "uninvoiced_new_job") {
    summaryMsg = calc.resolved
      ? `Start date updated to ${calc.updates.startDateSheet} — alert resolved.`
      : `Start date updated to ${calc.updates.startDateSheet}.`;
  }

  scheduleWaitUntil_(() =>
    logPmaActivity({
      userEmail: userEmail || "system",
      sessionId,
      alertKey,
      fingerprintHash,
      action: "QUICK_ADJUST_PROACTIVE_JOB",
      clientName: effectiveClientName || "Unknown",
      details: `${job.customer_name || endClientName || "client"} — ${job.job_name || jobName || "job"} (${alertType}): ${summaryMsg}`,
    }), 25);

  await invalidatePmaClientCache(
    effectiveClientSheetId || null,
    effectiveMasterSheetId || null,
    ["jobs", "retainers", "invoices", "outgoings", "cash", "views", "dashboard"]
  ).catch(() => { });

  return {
    success: true,
    statusCode: 200,
    resolved: Boolean(calc.resolved),
    jobUuid: job.id,
    alertType,
    ...(calc.removeManualPlaceholders ? { removedManualPlaceholderCount: removedPhCount } : {}),
    ...calc,
    message: summaryMsg,
  };
}

const CREDIT_NOTE_EXCLUDED_STATUSES_ = new Set(["VOIDED", "DELETED", "PAID", "DRAFT", "SUBMITTED"]);

function parseCreditNoteMetaJson_(rowOrRawRow) {
  if (rowOrRawRow && typeof rowOrRawRow === "object" && !Array.isArray(rowOrRawRow)) {
    return extractCreditNoteMetaFromInvoiceRow(rowOrRawRow);
  }
  const rawRow = rowOrRawRow;
  if (!Array.isArray(rawRow) || rawRow.length < 20) return null;
  return extractCreditNoteMetaFromInvoiceRow({ raw_row: rawRow });
}

function normalizeCreditNoteRefForMatch_(raw) {
  return String(raw ?? "").replace(/^'/, "").replace(/^#/, "").trim().toLowerCase();
}

function normalizeParentCreditNoteNumber_(rawInvNo, cnMeta) {
  const clean = String(rawInvNo ?? "").replace(/^'/, "").trim();
  if (!clean) return "";
  // Xero Lines-mode expands multi-line credit notes into "<CN_NUMBER>-<lineIndex>" sharing raw_row[19] parent metadata
  if (cnMeta && cnMeta.isCreditNote) {
    return clean.replace(/-\d+$/, "");
  }
  return clean;
}

function collectPlacedInvoiceRefsFromPulse_(sharedData) {
  const refToJobName = new Map();
  const addRef = (rawRef, jobName) => {
    const norm = normalizeCreditNoteRefForMatch_(rawRef);
    if (!norm || refToJobName.has(norm)) return;
    refToJobName.set(norm, String(jobName || "").trim());
  };

  const relBundle = sharedData?.relationalBundle;
  if (relBundle?.invoicesByJobId instanceof Map) {
    const jobsById = new Map();
    const rowJobValues = relBundle.confirmedJobsByRow instanceof Map
      ? Array.from(relBundle.confirmedJobsByRow.values())
      : [];
    for (const j of [...(relBundle.confirmedJobs || []), ...(relBundle.pipelineJobs || []), ...rowJobValues]) {
      if (j?.id && !jobsById.has(j.id)) jobsById.set(j.id, j);
    }
    for (const [jobId, slots] of relBundle.invoicesByJobId.entries()) {
      const job = jobsById.get(jobId);
      const jName = job ? [job.customer_name, job.job_name].filter(Boolean).join(" - ") : "";
      for (const s of slots || []) {
        if (!s || s.is_placeholder) continue;
        addRef(s.invoice_ref, jName);
      }
    }
    return refToJobName;
  }

  const confirmedRows = Array.isArray(sharedData?.confirmedData) ? sharedData.confirmedData : [];
  for (let r = 1; r < confirmedRows.length; r++) {
    const row = confirmedRows[r] || [];
    const jName = [String(row[0] || "").trim(), String(row[1] || "").trim()].filter(Boolean).join(" - ");
    for (const refCol of [42, 49, 56]) {
      const val = String(row[refCol] || "").trim();
      if (val && !isPlaceholderInvoice(val, "")) {
        addRef(val, jName);
      }
    }
  }
  return refToJobName;
}

export async function checkUnallocatedCreditNotes_(
  clientName,
  clientSheetId,
  masterSheetId,
  sharedData,
  _sheets,
  { now = new Date() } = {}
) {
  const alerts = [];
  const acctToolLabel = formatAccountingToolName_(sharedData?.accountingTool);

  try {
    let rows = Array.isArray(sharedData?.relationalBundle?.accountingInvoices)
      ? sharedData.relationalBundle.accountingInvoices
      : null;

    if (!rows) {
      const sb = getSupabaseAdmin();
      if (!sb || !isSupabaseConfigured()) return [];
      const sbCtx = await resolveSupabaseSheetContext({ clientName, clientSheetId, masterSheetId }).catch(() => null);
      if (!sbCtx?.clientId) return [];
      const p12Status = await checkPhase12Stage2SchemaStatus({ supabase: sb });
      const invSelectCols = p12Status.creditNoteMetaReady
        ? "id, external_id, invoice_number, contact_name, description, reference, issue_date, status, invoice_type, total, amount_due, currency_code, credit_note_meta, raw_row"
        : "id, external_id, invoice_number, contact_name, description, reference, issue_date, status, invoice_type, total, amount_due, currency_code, raw_row";
      const { data: fetched, error: fetchErr } = await fetchAllPagedRows(
        () =>
          sb
            .from("accounting_invoices")
            .select(invSelectCols)
            .eq("client_id", sbCtx.clientId)
            .eq("record_kind", "invoice")
            .order("id", { ascending: true }),
        1000
      );
      if (fetchErr || !Array.isArray(fetched)) return [];
      rows = fetched;
    }

    if (!rows.length) return [];

    const today = now instanceof Date && !isNaN(now.getTime()) ? new Date(now.getTime()) : new Date();
    today.setHours(0, 0, 0, 0);

    const groupedByParent = new Map();
    for (const row of rows) {
      if (!row || typeof row !== "object") continue;
      const invType = String(row.invoice_type || "").trim().toUpperCase();
      const cnMeta = parseCreditNoteMetaJson_(row);
      const isCreditNote = invType === "ACCRECCREDIT" || invType === "CREDITMEMO" || Boolean(cnMeta?.isCreditNote);
      if (!isCreditNote) continue;

      const status = String(row.status || "").trim().toUpperCase();
      if (CREDIT_NOTE_EXCLUDED_STATUSES_.has(status)) continue;

      const parentCnNo = normalizeParentCreditNoteNumber_(row.invoice_number, cnMeta);
      const normKey = normalizeCreditNoteRefForMatch_(parentCnNo) || String(row.external_id || row.id || "");
      if (!normKey) continue;

      const rowTotal = Math.abs(parseMoney_(row.total));
      const rowDue = Math.abs(parseMoney_(row.amount_due));
      const metaRem = cnMeta && cnMeta.remainingCredit !== undefined && cnMeta.remainingCredit !== null
        ? Number(cnMeta.remainingCredit)
        : NaN;

      if (!groupedByParent.has(normKey)) {
        groupedByParent.set(normKey, {
          normKey,
          creditNoteNumber: parentCnNo || String(row.invoice_number || "").trim() || String(row.external_id || ""),
          externalId: String(row.external_id || "").trim(),
          contactName: String(row.contact_name || "").trim(),
          issueDateRaw: row.issue_date || "",
          status: String(row.status || "").trim(),
          currencyCode: String(row.currency_code || "GBP").trim() || "GBP",
          totalAmount: rowTotal,
          summedDue: rowDue,
          metaRemainingCredit: Number.isFinite(metaRem) ? metaRem : null,
          allocatedInvoiceNumbers: Array.isArray(cnMeta?.allocatedInvoiceNumbers)
            ? [...new Set(cnMeta.allocatedInvoiceNumbers.map(x => String(x || "").trim()).filter(Boolean))]
            : [],
        });
      } else {
        const existing = groupedByParent.get(normKey);
        existing.totalAmount = Math.round((existing.totalAmount + rowTotal) * 100) / 100;
        existing.summedDue = Math.round((existing.summedDue + rowDue) * 100) / 100;
        if (existing.metaRemainingCredit === null && Number.isFinite(metaRem)) {
          existing.metaRemainingCredit = metaRem;
        }
        if (Array.isArray(cnMeta?.allocatedInvoiceNumbers)) {
          const merged = new Set([
            ...existing.allocatedInvoiceNumbers,
            ...cnMeta.allocatedInvoiceNumbers.map(x => String(x || "").trim()).filter(Boolean),
          ]);
          existing.allocatedInvoiceNumbers = Array.from(merged);
        }
      }
    }

    if (groupedByParent.size === 0) return [];

    const placedRefsMap = collectPlacedInvoiceRefsFromPulse_(sharedData);

    for (const cn of groupedByParent.values()) {
      const remainingCredit = cn.metaRemainingCredit !== null ? cn.metaRemainingCredit : cn.summedDue;
      if (!(remainingCredit > 0.01)) continue;

      const parsedIssueDate = parseConfirmedDate_(cn.issueDateRaw);
      if (!parsedIssueDate) continue;
      const issueMidnight = new Date(parsedIssueDate.getFullYear(), parsedIssueDate.getMonth(), parsedIssueDate.getDate());
      const ageDays = Math.floor((today.getTime() - issueMidnight.getTime()) / (24 * 60 * 60 * 1000));
      if (!(ageDays > 14)) continue;

      const placedInPulse = placedRefsMap.has(normalizeCreditNoteRefForMatch_(cn.creditNoteNumber));
      const matchedJobName = placedInPulse ? (placedRefsMap.get(normalizeCreditNoteRefForMatch_(cn.creditNoteNumber)) || "") : "";
      const formattedIssueDate = toSheetDateFormat(issueMidnight) || String(cn.issueDateRaw || "");
      const partialNote = cn.allocatedInvoiceNumbers.length > 0
        ? ` Partially allocated to: ${cn.allocatedInvoiceNumbers.join(", ")}.`
        : "";
      const pulseNote = placedInPulse
        ? ` Placed in Pulse${matchedJobName ? ` (${matchedJobName})` : ""}.`
        : " Not yet placed in Pulse.";

      alerts.push({
        alertType: "unallocated_credit_note",
        alertKey: `unallocated_credit_note|${clientName}|${cn.normKey}`,
        clientName,
        accountingTool: acctToolLabel,
        heading: `Unallocated credit note — ${cn.creditNoteNumber || "Credit note"}`,
        detail: `${cn.contactName || "Customer"} | Credit note ${cn.creditNoteNumber} issued ${formattedIssueDate} (${ageDays} days old): £${remainingCredit.toFixed(2)} of £${cn.totalAmount.toFixed(2)} remains unallocated in ${acctToolLabel}.${partialNote}${pulseNote}`,
        creditNoteNumber: cn.creditNoteNumber,
        contactName: cn.contactName,
        issueDate: formattedIssueDate,
        ageDays,
        totalAmount: cn.totalAmount.toFixed(2),
        remainingCredit: remainingCredit.toFixed(2),
        currencyCode: cn.currencyCode,
        placedInPulse,
        matchedJobName,
        metadata: {
          creditNoteNumber: cn.creditNoteNumber,
          contactName: cn.contactName,
          issueDate: formattedIssueDate,
          ageDays,
          totalAmount: cn.totalAmount.toFixed(2),
          remainingCredit: remainingCredit.toFixed(2),
          currencyCode: cn.currencyCode,
          status: cn.status,
          allocatedInvoiceNumbers: cn.allocatedInvoiceNumbers,
          placedInPulse,
          matchedJobName,
          accountingTool: acctToolLabel,
          externalId: cn.externalId,
        },
      });
    }
  } catch (err) {
    console.warn(`Error in checkUnallocatedCreditNotes_ for ${clientName}:`, err?.message || err);
  }

  return alerts;
}

/**
 * Proactive check for CRM-imported commission agreements whose payee string could
 * not yet be matched to an employee, contractor, or saved payee alias (`payee_type = 'unlinked'`).
 * Emits one grouped action-required alert per distinct normalised payee alias for `/pma/alerts`.
 */
export async function checkUnlinkedCommissionPayees_(
  clientId,
  clientName,
  { supabase: supabaseOverride = null } = {}
) {
  const alerts = [];
  const sb = supabaseOverride || (isSupabaseConfigured() ? getSupabaseAdmin() : null);
  if (!sb) return alerts;

  try {
    let resolvedClientId = clientId || null;
    if (!resolvedClientId && clientName) {
      try {
        const ctx = await resolveSupabaseSheetContext({ clientName });
        resolvedClientId = ctx?.clientId || null;
      } catch {
        resolvedClientId = null;
      }
    }
    if (!resolvedClientId) return alerts;

    const schema = await checkCommissionsSchemaStatus(sb);
    if (!schema.schemaReady) return alerts;

    const { data: unlinkedRows, error: unlErr } = await sb
      .from("pulse_job_commissions")
      .select("id, job_id, retainer_series_id, tab_type, payee_display_name, crm_raw_payee, calc_basis, rate_pct, fixed_amount")
      .eq("client_id", resolvedClientId)
      .eq("payee_type", "unlinked");

    if (unlErr || !Array.isArray(unlinkedRows) || unlinkedRows.length === 0) {
      return alerts;
    }

    const commIds = unlinkedRows.map((r) => r.id).filter(Boolean);
    const hasJobs = unlinkedRows.some((r) => Boolean(r.job_id));
    const hasSeries = unlinkedRows.some((r) => Boolean(r.retainer_series_id));

    const [jobsRes, seriesRes, instRes, empRes, outgRes, kiRes, accDcRes] = await Promise.all([
      hasJobs
        ? fetchAllPagedRows(() =>
            sb
              .from("pulse_jobs")
              .select("id, customer_name, job_name, project_code, tab_type")
              .eq("client_id", resolvedClientId)
          )
        : Promise.resolve({ data: [] }),
      hasSeries
        ? sb
            .from("pulse_retainer_series")
            .select("id, customer_name, series_name, project_code, tab_type")
            .eq("client_id", resolvedClientId)
        : Promise.resolve({ data: [] }),
      commIds.length > 0
        ? fetchAllPagedRows(() =>
            sb
              .from("pulse_job_commission_instalments")
              .select("commission_id, unweighted_amount, effective_amount, status")
              .eq("client_id", resolvedClientId)
              .in("commission_id", commIds)
          )
        : Promise.resolve({ data: [] }),
      sb.from("pulse_employees").select("id, employee_name, end_date, raw_scalars").eq("client_id", resolvedClientId),
      sb
        .from("pulse_outgoing_items")
        .select("id, name, section, row_type, sheet_row_num, delivery_pct")
        .eq("client_id", resolvedClientId),
      sb
        .from("tenant_key_info")
        .select("key_info_extra")
        .eq("client_id", resolvedClientId)
        .maybeSingle(),
      (async () => {
        try {
          return await fetchAllPagedRows(() =>
            sb
              .from("accounting_direct_costs")
              .select("supplier_name, vat_amount, bill_details")
              .eq("client_id", resolvedClientId)
          );
        } catch {
          return { data: [] };
        }
      })(),
    ]);

    const jobById = new Map((jobsRes.data || []).map((j) => [j.id, j]));
    const seriesById = new Map((seriesRes.data || []).map((s) => [s.id, s]));
    const instsByCommId = new Map();
    for (const inst of instRes.data || []) {
      if (!inst?.commission_id) continue;
      if (!instsByCommId.has(inst.commission_id)) instsByCommId.set(inst.commission_id, []);
      instsByCommId.get(inst.commission_id).push(inst);
    }

    const employeeOptions = (empRes.data || [])
      .filter((e) => e?.id && !e?.raw_scalars?._isSystemCommissionRow && String(e?.employee_name || "").trim())
      .map((e) => ({ id: e.id, name: String(e.employee_name || "").trim() }))
      .sort((a, b) => a.name.localeCompare(b.name));

    const allOutgRows = outgRes.data || [];
    const contractorOptions = allOutgRows
      .filter((c) => {
        if (!c?.id || c?.row_type === "header" || c?.section !== "contractor") return false;
        const n = String(c?.name || "").trim();
        return Boolean(n) && n.toLowerCase() !== "hide";
      })
      .map((c) => ({ id: c.id, name: String(c.name || "").trim() }))
      .sort((a, b) => a.name.localeCompare(b.name));

    const expenseCategoryOptions = allOutgRows
      .filter((c) => {
        if (!c?.id || c?.row_type === "header") return false;
        const isExp = c.section === "expense" || (Number(c.sheet_row_num) >= 126 && Number(c.sheet_row_num) <= 223);
        if (!isExp) return false;
        const n = String(c?.name || "").trim();
        return Boolean(n) && n.toLowerCase() !== "hide";
      })
      .map((c) => ({
        id: c.id,
        name: String(c.name || "").trim(),
        costType: toNum(c.delivery_pct, 0) >= 0.5 ? "delivery" : "non_delivery",
      }))
      .sort((a, b) => a.name.localeCompare(b.name));

    const commCfg = normalizeClientCommissionsConfig(kiRes?.data?.key_info_extra?.commissions);
    const directCostOptions = extractDirectCostSupplierPayees(accDcRes?.data || []);
    const extOptionByNorm = new Map();
    for (const ep of commCfg.externalPayees || []) {
      const k = normalizePayeeAliasKey(ep?.name);
      if (k && !extOptionByNorm.has(k)) {
        extOptionByNorm.set(k, {
          name: ep.name,
          defaultCostType: ep.defaultCostType || "delivery",
          vatApplicable: ep.vatApplicable || "No",
          source: "saved",
        });
      }
    }
    for (const dc of directCostOptions) {
      const k = normalizePayeeAliasKey(dc?.name);
      if (k && !extOptionByNorm.has(k)) {
        extOptionByNorm.set(k, {
          name: dc.name,
          defaultCostType: dc.defaultCostType || "delivery",
          vatApplicable: dc.vatApplicable || "No",
          source: "direct_cost",
        });
      }
    }
    const externalPayeeOptions = [...extOptionByNorm.values()].sort((a, b) => a.name.localeCompare(b.name));

    const grouped = new Map();
    for (const agr of unlinkedRows) {
      const rawName = String(agr.crm_raw_payee || agr.payee_display_name || "Unassigned payee").trim() || "Unassigned payee";
      const aliasNorm = normalizePayeeAliasKey(rawName) || "unassigned";
      if (!grouped.has(aliasNorm)) {
        grouped.set(aliasNorm, {
          aliasRaw: rawName,
          aliasNormalized: aliasNorm,
          agreements: [],
          deals: [],
          totalUnweighted: 0,
          totalEffective: 0,
        });
      }
      const g = grouped.get(aliasNorm);
      g.agreements.push(agr);

      const job = agr.job_id ? jobById.get(agr.job_id) || null : null;
      const series = agr.retainer_series_id ? seriesById.get(agr.retainer_series_id) || null : null;
      const agrInsts = (instsByCommId.get(agr.id) || []).filter((i) => i.status !== "cancelled");
      let agrUnw = 0;
      let agrEff = 0;
      for (const inst of agrInsts) {
        agrUnw = round2(agrUnw + toNum(inst.unweighted_amount, 0));
        agrEff = round2(agrEff + toNum(inst.effective_amount, 0));
      }
      g.totalUnweighted = round2(g.totalUnweighted + agrUnw);
      g.totalEffective = round2(g.totalEffective + agrEff);

      g.deals.push({
        commissionId: agr.id,
        jobId: agr.job_id || null,
        retainerSeriesId: agr.retainer_series_id || null,
        customerName: String(job?.customer_name || series?.customer_name || "").trim(),
        jobName: String(job?.job_name || series?.series_name || "").trim(),
        projectCode: String(job?.project_code || series?.project_code || "").trim(),
        tabType: String(job?.tab_type || series?.tab_type || agr.tab_type || "confirmed").toLowerCase(),
        effectiveAmount: agrEff,
      });
    }

    const sortedGroups = [...grouped.values()].sort((a, b) =>
      a.aliasNormalized.localeCompare(b.aliasNormalized)
    );

    for (const g of sortedGroups) {
      const count = g.agreements.length;
      const effStr = g.totalEffective.toFixed(2);
      const unwStr = g.totalUnweighted.toFixed(2);
      alerts.push({
        alertType: "unlinked_commission_payee",
        alertKey: `unlinked_commission_payee|${clientName}|${g.aliasNormalized}`,
        clientId: resolvedClientId,
        clientName,
        aliasRaw: g.aliasRaw,
        aliasNormalized: g.aliasNormalized,
        agreementCount: count,
        totalUnweightedAmount: unwStr,
        totalEffectiveAmount: effStr,
        heading: `Unlinked commission payee — ${g.aliasRaw}`,
        detail: `${count} commission ${count === 1 ? "agreement" : "agreements"} (£${effStr}) for "${g.aliasRaw}" must be linked to an employee or external payee before payouts can be projected.`,
        metadata: {
          clientId: resolvedClientId,
          aliasRaw: g.aliasRaw,
          aliasNormalized: g.aliasNormalized,
          agreementCount: count,
          totalUnweightedAmount: unwStr,
          totalEffectiveAmount: effStr,
          deals: g.deals.slice(0, 20),
          employeeOptions,
          contractorOptions,
          externalPayeeOptions,
          expenseCategoryOptions,
        },
      });
    }
  } catch (err) {
    console.warn(`Error in checkUnlinkedCommissionPayees_ for ${clientName}:`, err?.message || err);
  }

  return alerts;
}

/**
 * Proactive check for `on_client_payment` commission instalments that have become `payable`
 * because the linked client invoice was paid, and have not yet been billed or paid.
 * Alerts PMA advisors/managers so they can inform the client.
 */
export async function checkPayableCommissionsOnClientPayment_(
  clientId,
  clientName,
  { supabase: supabaseOverride = null } = {}
) {
  const alerts = [];
  const sb = supabaseOverride || (isSupabaseConfigured() ? getSupabaseAdmin() : null);
  if (!sb) return alerts;

  try {
    let resolvedClientId = clientId || null;
    if (!resolvedClientId && clientName) {
      try {
        const ctx = await resolveSupabaseSheetContext({ clientName });
        resolvedClientId = ctx?.clientId || null;
      } catch {
        resolvedClientId = null;
      }
    }
    if (!resolvedClientId) return alerts;

    const schema = await checkCommissionsSchemaStatus(sb);
    if (!schema.schemaReady) return alerts;

    const { data: agrRows, error: agrErr } = await sb
      .from("pulse_job_commissions")
      .select(
        "id, job_id, retainer_series_id, tab_type, payee_type, employee_id, outgoing_item_id, payee_display_name, calc_basis, rate_pct, fixed_amount, payment_trigger"
      )
      .eq("client_id", resolvedClientId)
      .eq("payment_trigger", "on_client_payment")
      .eq("tab_type", "confirmed")
      .neq("payee_type", "unlinked");

    if (agrErr || !Array.isArray(agrRows) || agrRows.length === 0) {
      return alerts;
    }

    const commIds = agrRows.map((r) => r.id).filter(Boolean);
    if (commIds.length === 0) return alerts;

    const { data: instRows, error: instErr } = await fetchAllPagedRows(() =>
      sb
        .from("pulse_job_commission_instalments")
        .select(
          "id, commission_id, job_id, retainer_period_id, job_invoice_id, accounting_direct_cost_id, instalment_index, status, trigger_date, scheduled_ym, unweighted_amount, effective_amount, override_ym, external_bill_id, description"
        )
        .eq("client_id", resolvedClientId)
        .eq("status", "payable")
        .in("commission_id", commIds)
    );

    if (instErr || !Array.isArray(instRows) || instRows.length === 0) {
      return alerts;
    }

    const eligibleInsts = instRows.filter((inst) => {
      if (!inst || String(inst.status || "").toLowerCase() !== "payable") return false;
      if (round2(toNum(inst.effective_amount, 0)) <= 0) return false;
      if (String(inst.external_bill_id || "").trim()) return false;
      if (inst.accounting_direct_cost_id) return false;
      return true;
    });

    if (eligibleInsts.length === 0) return alerts;

    const agrById = new Map(agrRows.map((a) => [a.id, a]));
    const hasJobs =
      agrRows.some((r) => Boolean(r.job_id)) || eligibleInsts.some((i) => Boolean(i.job_id));
    const hasSeries = agrRows.some((r) => Boolean(r.retainer_series_id));
    const hasPeriods = eligibleInsts.some((i) => Boolean(i.retainer_period_id));
    const hasInvoices = eligibleInsts.some((i) => Boolean(i.job_invoice_id));
    const hasEmployees = agrRows.some((r) => Boolean(r.employee_id));
    const hasOutgoings = agrRows.some((r) => Boolean(r.outgoing_item_id));

    const [jobsRes, seriesRes, periodsRes, invRes, empRes, outgRes, kiRes] = await Promise.all([
      hasJobs
        ? fetchAllPagedRows(() =>
            sb
              .from("pulse_jobs")
              .select("id, customer_name, job_name, project_code, tab_type, retainer_series_id")
              .eq("client_id", resolvedClientId)
          )
        : Promise.resolve({ data: [] }),
      hasSeries
        ? sb
            .from("pulse_retainer_series")
            .select("id, customer_name, series_name, project_code, tab_type")
            .eq("client_id", resolvedClientId)
        : Promise.resolve({ data: [] }),
      hasPeriods
        ? fetchAllPagedRows(() =>
            sb
              .from("pulse_retainer_periods")
              .select("id, retainer_series_id, job_id, period_ym, customer_name, job_name, project_code")
              .eq("client_id", resolvedClientId)
          )
        : Promise.resolve({ data: [] }),
      hasInvoices
        ? fetchAllPagedRows(() =>
            sb
              .from("pulse_job_invoices")
              .select("id, job_id, amount, of_which_recharged, invoice_ref, send_date, status")
              .eq("client_id", resolvedClientId)
          )
        : Promise.resolve({ data: [] }),
      hasEmployees
        ? sb
            .from("pulse_employees")
            .select("id, employee_name")
            .eq("client_id", resolvedClientId)
        : Promise.resolve({ data: [] }),
      hasOutgoings
        ? sb
            .from("pulse_outgoing_items")
            .select("id, name, section, row_type, vat_applicable")
            .eq("client_id", resolvedClientId)
        : Promise.resolve({ data: [] }),
      sb
        .from("tenant_key_info")
        .select("key_info_extra")
        .eq("client_id", resolvedClientId)
        .maybeSingle(),
    ]);

    const jobById = new Map((jobsRes.data || []).map((j) => [j.id, j]));
    const seriesById = new Map((seriesRes.data || []).map((s) => [s.id, s]));
    const periodById = new Map((periodsRes.data || []).map((p) => [p.id, p]));
    const invById = new Map((invRes.data || []).map((inv) => [inv.id, inv]));
    const empById = new Map((empRes.data || []).map((e) => [e.id, e]));
    const outgById = new Map((outgRes.data || []).map((o) => [o.id, o]));

    const commCfg = normalizeClientCommissionsConfig(kiRes?.data?.key_info_extra?.commissions);
    const extPayeeByLower = new Map(
      (commCfg.externalPayees || [])
        .filter((ep) => String(ep?.name || "").trim())
        .map((ep) => [String(ep.name).trim().toLowerCase(), ep])
    );

    const buildRuleLabel = (agr) => {
      if (agr.calc_basis === "fixed_amount") {
        return `£${round2(toNum(agr.fixed_amount, 0)).toFixed(2)} fixed`;
      }
      const pctVal = round2(toNum(agr.rate_pct, 0) * 100);
      if (agr.calc_basis === "pct_gross_margin") {
        return `${pctVal}% of gross margin`;
      }
      return `${pctVal}% of fee revenue`;
    };

    for (const inst of eligibleInsts) {
      const agr = agrById.get(inst.commission_id);
      if (!agr) continue;

      const period = inst.retainer_period_id ? periodById.get(inst.retainer_period_id) || null : null;
      const jobId = inst.job_id || period?.job_id || agr.job_id || null;
      const job = jobId ? jobById.get(jobId) || null : null;
      const seriesId = agr.retainer_series_id || period?.retainer_series_id || job?.retainer_series_id || null;
      const series = seriesId ? seriesById.get(seriesId) || null : null;

      if (
        String(job?.tab_type || "").toLowerCase() === "pipeline" ||
        String(series?.tab_type || "").toLowerCase() === "pipeline"
      ) {
        continue;
      }

      const endClientName = String(job?.customer_name || period?.customer_name || series?.customer_name || "").trim();
      const jobName = String(job?.job_name || period?.job_name || series?.series_name || "").trim();
      const projectCode = String(job?.project_code || period?.project_code || series?.project_code || "").trim();
      const retainerPeriodYm = String(period?.period_ym || "").trim();

      const empRow = agr.employee_id ? empById.get(agr.employee_id) || null : null;
      const outRow = agr.outgoing_item_id ? outgById.get(agr.outgoing_item_id) || null : null;
      const isEmployee = agr.payee_type === "employee";
      const payeeName = String(
        isEmployee
          ? empRow?.employee_name || agr.payee_display_name || "Employee"
          : (outRow && outRow.section !== "expense" ? outRow.name : "") ||
              agr.payee_display_name ||
              outRow?.name ||
              "External payee"
      ).trim();

      const expenseCategoryName = outRow?.section === "expense" ? String(outRow.name || "").trim() : "";
      const matchedExt = !isEmployee ? extPayeeByLower.get(payeeName.toLowerCase()) || null : null;
      const vatApplicable = isEmployee
        ? "No"
        : String(matchedExt?.vatApplicable || outRow?.vat_applicable || "No").trim() === "Yes"
          ? "Yes"
          : "No";

      const inv = inst.job_invoice_id ? invById.get(inst.job_invoice_id) || null : null;
      const clientInvoiceRef = String(inv?.invoice_ref || "").trim();
      const clientInvoiceTotal = inv ? round2(toNum(inv.amount, 0)) : null;
      const clientInvoiceFee = inv
        ? round2(Math.max(0, toNum(inv.amount, 0) - toNum(inv.of_which_recharged, 0)))
        : null;
      const paidDate = String(inst.trigger_date || "").trim();
      const isPartPaid = /\bpart-paid\b/i.test(String(inst.description || ""));
      const scheduledYm = String(inst.override_ym || inst.scheduled_ym || "").trim();

      const effAmt = round2(toNum(inst.effective_amount, 0));
      const effStr = effAmt.toFixed(2);
      const amtPence = Math.round(effAmt * 100);
      const sliceKey = inst.job_invoice_id
        ? `inv_${inst.job_invoice_id}`
        : inst.retainer_period_id
          ? `per_${inst.retainer_period_id}`
          : `idx_${Number(inst.instalment_index) || 0}_${scheduledYm}`;
      const alertKey = `commission_payable_on_payment|${clientName}|${agr.id}|${sliceKey}|${amtPence}`;
      const ruleLabel = buildRuleLabel(agr);
      const cleanInvRef = clientInvoiceRef.replace(/^#/, "");
      const invSummaryPart = cleanInvRef ? `client invoice #${cleanInvRef}` : "the linked client invoice";
      const dealSummaryPart = [endClientName, jobName].filter(Boolean).join(" — ");

      alerts.push({
        alertType: "commission_payable_on_payment",
        alertKey,
        clientId: resolvedClientId,
        clientName,
        commissionId: agr.id,
        instalmentId: inst.id,
        payeeType: agr.payee_type,
        payeeName,
        expenseCategoryName,
        vatApplicable,
        commissionAmount: effStr,
        calcBasis: agr.calc_basis,
        ruleLabel,
        endClientName,
        jobName,
        projectCode,
        retainerPeriodYm,
        clientInvoiceId: inst.job_invoice_id || null,
        clientInvoiceRef,
        clientInvoiceTotal,
        clientInvoiceFee,
        paidDate,
        isPartPaid,
        scheduledYm,
        heading: `Commission payable to ${payeeName} — £${effStr}`,
        detail: `${dealSummaryPart ? `${dealSummaryPart}: ` : ""}${invSummaryPart} has been ${isPartPaid ? "part-paid" : "paid"}, making £${effStr} (${vatApplicable === "Yes" ? "excl. VAT, + VAT" : isEmployee ? "payroll" : "excl. VAT"}) payable to ${payeeName} (${ruleLabel}).`,
        metadata: {
          clientId: resolvedClientId,
          commissionId: agr.id,
          instalmentId: inst.id,
          jobId: jobId || null,
          retainerSeriesId: seriesId || null,
          retainerPeriodId: inst.retainer_period_id || null,
          retainerPeriodYm,
          payeeType: agr.payee_type,
          payeeName,
          expenseCategoryName,
          vatApplicable,
          commissionAmount: effStr,
          calcBasis: agr.calc_basis,
          ruleLabel,
          endClientName,
          jobName,
          projectCode,
          clientInvoiceId: inst.job_invoice_id || null,
          clientInvoiceRef,
          clientInvoiceTotal,
          clientInvoiceFee,
          paidDate,
          isPartPaid,
          scheduledYm,
        },
      });
    }

    alerts.sort((a, b) => {
      return (
        String(a.scheduledYm || "").localeCompare(String(b.scheduledYm || "")) ||
        String(a.payeeName || "").localeCompare(String(b.payeeName || "")) ||
        String(a.endClientName || "").localeCompare(String(b.endClientName || "")) ||
        String(a.jobName || "").localeCompare(String(b.jobName || "")) ||
        String(a.clientInvoiceRef || "").localeCompare(String(b.clientInvoiceRef || "")) ||
        String(a.alertKey || "").localeCompare(String(b.alertKey || ""))
      );
    });
  } catch (err) {
    console.warn(`Error in checkPayableCommissionsOnClientPayment_ for ${clientName}:`, err?.message || err);
  }

  return alerts;
}

/**
 * Detects active `recon_carryover` cashflow adjustments in `M+1` whose backing
 * unreconciled bank items from `M` have subsequently been reconciled/cleared in
 * Xero/QuickBooks (`stale_cash_recon_carryover`).
 * Strictly pure-relational and pre-`0057` safe.
 */
export async function checkStaleCashReconCarryovers_(clientId, clientName = "") {
  const alerts = [];
  if (!clientId || !isSupabaseConfigured()) return alerts;

  try {
    const supabase = getSupabaseAdmin();
    if (!supabase) return alerts;
    const schema = await checkCashAdjustmentsSchemaStatus(supabase);
    if (!schema.itemsTableReady || !schema.itemsMetadataReady) return alerts;

    const { data: carryRows, error: cErr } = await supabase
      .from("pulse_cash_adjustment_items")
      .select("id, target_row_key, period_ym, amount, title, is_active, metadata")
      .eq("client_id", clientId)
      .eq("source_kind", "recon_carryover")
      .eq("is_active", true)
      .limit(500);
    if (cErr || !Array.isArray(carryRows) || carryRows.length === 0) return alerts;

    const candidates = carryRows.filter((row) => {
      const m = row?.metadata && typeof row.metadata === "object" ? row.metadata : {};
      return (
        /^\d{4}-\d{2}$/.test(String(m.sourcePeriodYm || "").trim()) &&
        Array.isArray(m.unreconciledFingerprints) &&
        m.unreconciledFingerprints.length > 0
      );
    });
    if (candidates.length === 0) return alerts;

    const monthKeys = [
      ...new Set(
        candidates.map((c) => {
          const srcYm = String(c.metadata.sourcePeriodYm).trim();
          return `${srcYm.slice(2, 4)}${srcYm.slice(5, 7)}`;
        })
      ),
    ];

    const unrecRes = await fetchAllPagedRows(() =>
      supabase
        .from("bank_recon_items")
        .select("id, month_key, txn_date, payee, out_amount, in_amount, category")
        .eq("client_id", clientId)
        .eq("item_type", "unreconciled")
        .in("month_key", monthKeys)
        .order("id", { ascending: true })
    );
    if (unrecRes.error) return alerts;

    const liveByMonth = new Map();
    for (const ur of unrecRes.data || []) {
      const mk = String(ur.month_key || "").trim();
      if (!liveByMonth.has(mk)) liveByMonth.set(mk, []);
      liveByMonth.get(mk).push({
        id: ur.id,
        date: String(ur.txn_date || "").slice(0, 10),
        payee: String(ur.payee || "").trim().toLowerCase(),
        amount: round2(toNum(ur.in_amount, 0) - toNum(ur.out_amount, 0)),
      });
    }

    for (const row of candidates) {
      const srcYm = String(row.metadata.sourcePeriodYm).trim();
      const mk4 = `${srcYm.slice(2, 4)}${srcYm.slice(5, 7)}`;
      const liveItems = liveByMonth.get(mk4) || [];
      const fps = row.metadata.unreconciledFingerprints;

      let clearedCount = 0;
      let clearedAbsSum = 0;
      let totalAbsSum = 0;
      for (const fp of fps) {
        const fpAmt = round2(toNum(fp?.amount, 0));
        totalAbsSum += Math.abs(fpAmt);
        const fpId = String(fp?.id || "").trim();
        const fpDate = String(fp?.date || "").slice(0, 10);
        const fpPayee = String(fp?.payee || "").trim().toLowerCase();
        const stillUnrec = liveItems.some(
          (li) =>
            (fpId && li.id === fpId) ||
            (li.date === fpDate && li.payee === fpPayee && Math.abs(li.amount - fpAmt) < 0.02)
        );
        if (!stillUnrec) {
          clearedCount++;
          clearedAbsSum += Math.abs(fpAmt);
        }
      }

      if (clearedCount === 0) continue;

      const meta = resolveComposableCategoryMeta(row.target_row_key);
      const categoryLabel = meta?.label || row.target_row_key;
      const isSensitiveCategory = SENSITIVE_TARGET_ROW_KEYS.has(row.target_row_key);
      const curAmt = round2(toNum(row.amount, 0));
      const allCleared = clearedCount >= fps.length;
      const remainingRatio = totalAbsSum > 0.01 ? Math.max(0, 1 - clearedAbsSum / totalAbsSum) : 0;
      const recommendedRemainingAmount = allCleared ? 0 : round2(curAmt * remainingRatio);

      const alertKey = `stale_cash_recon_carryover|${clientName}|${row.id}|${clearedCount}`;
      alerts.push({
        alertType: "stale_cash_recon_carryover",
        alertKey,
        clientId,
        clientName,
        carryoverItemId: row.id,
        categoryLabel,
        periodYm: row.period_ym,
        sourcePeriodYm: srcYm,
        currentAmount: curAmt,
        clearedCount,
        totalCount: fps.length,
        allCleared,
        recommendedRemainingAmount,
        isSensitiveCategory,
        heading: allCleared
          ? `Reconciled carry-over ready to retire (${categoryLabel}, ${row.period_ym})`
          : `Part-reconciled carry-over review (${categoryLabel}, ${row.period_ym})`,
        detail: allCleared
          ? `All ${fps.length} previously unreconciled bank item(s) from ${srcYm} backing the ${categoryLabel} carry-over of £${curAmt.toFixed(2)} in ${row.period_ym} have now cleared.`
          : `${clearedCount} of ${fps.length} previously unreconciled bank item(s) from ${srcYm} backing the ${categoryLabel} carry-over of £${curAmt.toFixed(2)} in ${row.period_ym} have now cleared.`,
        metadata: {
          clientId,
          carryoverItemId: row.id,
          targetRowKey: row.target_row_key,
          categoryLabel,
          periodYm: row.period_ym,
          sourcePeriodYm: srcYm,
          currentAmount: curAmt,
          clearedCount,
          totalCount: fps.length,
          allCleared,
          recommendedRemainingAmount,
          isSensitiveCategory,
        },
      });
    }
  } catch (err) {
    console.warn(`Error in checkStaleCashReconCarryovers_ for ${clientName}:`, err?.message || err);
  }

  return alerts;
}

function addMonthsYmTaxCheck_(ym, deltaMonths) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(ym || "").trim());
  if (!m) return "";
  const abs = Number(m[1]) * 12 + (Number(m[2]) - 1) + Number(deltaMonths || 0);
  const y = Math.floor(abs / 12);
  const m0 = ((abs % 12) + 12) % 12;
  return `${y}-${String(m0 + 1).padStart(2, "0")}`;
}

function parseLegacyTaxCellNumber_(raw) {
  if (raw === null || raw === undefined || raw === "") return null;
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
  const s = String(raw).trim();
  if (!s) return null;
  if (s.startsWith("=")) {
    const m = /=\s*if\s*\([^,]+,\s*[^,]+,\s*([-+]?\d+(?:\.\d+)?)\s*\)/i.exec(s);
    if (m && Number.isFinite(Number(m[1]))) return Number(m[1]);
    return null;
  }
  const n = Number(s.replace(/[£$€,\s]/g, ""));
  return Number.isFinite(n) ? n : null;
}

/**
 * Pure-relational proactive check detecting unconfirmed initial Year 0
 * Corporation Tax or opening-quarter VAT obligations within the next
 * 12 forecast months for live Standard-tax clients (plus any legacy
 * -£1,000,000 / +£50,000 sentinel values if still present)
 * (`unconfigured_initial_tax_placeholder`).
 */
export async function checkUnconfiguredInitialTaxPlaceholders_({
  supabase = null,
  clientId = null,
  clientName = "",
  tenantKeyInfo = null,
  isSetupClient = false,
  nowYm = "",
} = {}) {
  const alerts = [];
  if (!clientId || isSetupClient) return alerts;

  try {
    const sb = supabase || (isSupabaseConfigured() ? getSupabaseAdmin() : null);
    if (!sb) return alerts;

    let tki = tenantKeyInfo;
    if (!tki) {
      const { loadTenantKeyInfo } = await import("./tenantKeyInfoService.js");
      tki = await loadTenantKeyInfo(clientId, { supabase: sb }).catch(() => null);
    }
    if (!tki?.fy_start_date) return alerts;
    const taxMethod = String(tki.tax_payment_method || "Standard").trim().toLowerCase();
    if (taxMethod.includes("transfer")) return alerts;

    // Build rolling 12-month window from current London YYYY-MM
    let yrNow;
    let moNow;
    if (/^\d{4}-\d{2}$/.test(String(nowYm || ""))) {
      yrNow = Number(String(nowYm).slice(0, 4));
      moNow = Number(String(nowYm).slice(5, 7));
    } else {
      const londonParts = new Intl.DateTimeFormat("en-GB", {
        timeZone: "Europe/London",
        year: "numeric",
        month: "2-digit",
      }).formatToParts(new Date());
      yrNow = Number(londonParts.find((p) => p.type === "year")?.value) || new Date().getUTCFullYear();
      moNow = Number(londonParts.find((p) => p.type === "month")?.value) || new Date().getUTCMonth() + 1;
    }
    const windowYms = new Set();
    for (let offset = 0; offset < 12; offset++) {
      const abs = yrNow * 12 + (moNow - 1) + offset;
      const y = Math.floor(abs / 12);
      const m0 = ((abs % 12) + 12) % 12;
      windowYms.add(`${y}-${String(m0 + 1).padStart(2, "0")}`);
    }

    const [{ computeFyCalendar }, { computeVatQuarterIndex }] = await Promise.all([
      import("./tenantKeyInfoService.js"),
      import("./calcEngine/statementsCalc.js"),
    ]);
    const fyCalendar = tki.fyCalendar?.months?.length >= 9 ? tki.fyCalendar : computeFyCalendar(tki.fy_start_date);
    const fyMonths = Array.isArray(fyCalendar?.months) ? fyCalendar.months : [];
    const vatQIdx = computeVatQuarterIndex(tki, fyCalendar);
    const vatSchemeIsCash = String(tki.vat_payment_scheme || "Accrual").trim().toLowerCase().includes("cash");

    const [seriesRes, billsRes, cashAdjRes, vatSchedRes] = await Promise.all([
      fetchAllPagedRows(() =>
        sb
          .from("pulse_metric_series")
          .select("metric_key, period_ym, numeric_value, text_value")
          .eq("client_id", clientId)
          .eq("scenario_id", "base")
          .eq("statement_scope", "cashflow")
          .in("metric_key", ["R19", "R20", "R21", "R22", "R36"])
          .order("period_ym", { ascending: true })
      ).catch(() => ({ data: [] })),
      sb
        .from("pulse_tax_bills")
        .select("tax_type, period_key, default_due_ym, actual_amount, status, source")
        .eq("client_id", clientId)
        .then((r) => (r.error ? { data: [] } : r))
        .catch(() => ({ data: [] })),
      sb
        .from("pulse_cash_adjustments")
        .select("sheet_row_num, period_ym, formula, raw_value, numeric_value")
        .eq("client_id", clientId)
        .in("sheet_row_num", [19, 20, 22])
        .then((r) => (r.error ? { data: [] } : r))
        .catch(() => ({ data: [] })),
      sb
        .from("pulse_vat_schedules")
        .select("row_index, fy1_months, fy_months_by_index")
        .eq("client_id", clientId)
        .in("row_index", [32, 34])
        .then((r) => (r.error ? { data: [] } : r))
        .catch(() => ({ data: [] })),
    ]);

    const rows = Array.isArray(seriesRes?.data) ? seriesRes.data : [];
    const byYm = new Map();
    for (const r of rows) {
      const ym = String(r?.period_ym || "").trim();
      if (!windowYms.has(ym)) continue;
      let rec = byYm.get(ym);
      if (!rec) {
        rec = {};
        byYm.set(ym, rec);
      }
      const mk = String(r?.metric_key || "").trim();
      if (mk === "R36") {
        rec.hasActual =
          (r.numeric_value !== null && r.numeric_value !== undefined && Number.isFinite(Number(r.numeric_value))) ||
          (r.text_value !== null && r.text_value !== undefined && String(r.text_value).trim() !== "");
      } else {
        rec[mk] = r.numeric_value !== null && r.numeric_value !== undefined ? Number(r.numeric_value) : 0;
      }
    }

    const bills = Array.isArray(billsRes?.data) ? billsRes.data : [];
    const cashAdjs = Array.isArray(cashAdjRes?.data) ? cashAdjRes.data : [];
    const vatRows = Array.isArray(vatSchedRes?.data) ? vatSchedRes.data : [];
    const initState =
      tki?.key_info_extra?.initialTaxState &&
      typeof tki.key_info_extra.initialTaxState === "object" &&
      !Array.isArray(tki.key_info_extra.initialTaxState)
        ? tki.key_info_extra.initialTaxState
        : {};

    const ctMonthsSet = new Set();
    const vatMonthsSet = new Set();
    const statusNotes = [];

    // 1) Legacy sentinel safety net (catches any unmigrated -1,000,000 / +50,000 rows in open forecast months)
    for (const ym of [...byYm.keys()].sort()) {
      const rec = byYm.get(ym);
      if (rec?.hasActual) continue;
      const r19 = Number(rec?.R19) || 0;
      const r20 = Number(rec?.R20) || 0;
      const r21 = Number(rec?.R21) || 0;
      const r22 = Number(rec?.R22) || 0;
      if (Math.abs(r19 - -1000000) < 1 && Math.abs(r19 + r20 - -1000000) < 1) {
        ctMonthsSet.add(ym);
      }
      if (Math.abs(r21 - 50000) < 1 && Math.abs(r21 + r22 - 50000) < 1) {
        vatMonthsSet.add(ym);
      }
    }

    // 2) Structural confirmation check: Year 0 Corporation Tax (Month 9 of FY1)
    if (fyMonths.length >= 9 && fyMonths[0]?.ym && fyMonths[8]?.ym) {
      const fyStartYm = fyMonths[0].ym;
      const y0DueYm = fyMonths[8].ym;
      const y0PeriodKey = `${addMonthsYmTaxCheck_(fyStartYm, -12)}..${addMonthsYmTaxCheck_(fyStartYm, -1)}`;
      if (windowYms.has(y0DueYm) && !byYm.get(y0DueYm)?.hasActual) {
        const hasBill = bills.some((b) => b.tax_type === "corp_tax" && (b.period_key === y0PeriodKey || b.default_due_ym === y0DueYm));
        const ctState = initState?.corpTax || null;
        const ctConfirmedInState =
          ctState?.status === "confirmed" &&
          (!ctState.periodKey || ctState.periodKey === y0PeriodKey || ctState.dueYm === y0DueYm);
        const r19Adj = cashAdjs.find((a) => Number(a.sheet_row_num) === 19 && String(a.period_ym || "").trim() === y0DueYm);
        const r20Adj = cashAdjs.find((a) => Number(a.sheet_row_num) === 20 && String(a.period_ym || "").trim() === y0DueYm);
        const r19Val = r19Adj ? parseLegacyTaxCellNumber_(r19Adj.formula || r19Adj.raw_value || r19Adj.numeric_value) : null;
        const r19ExplicitManual =
          r19Val !== null &&
          Math.abs(r19Val) > 0.01 &&
          Math.abs(r19Val - -1000000) > 1 &&
          ctState?.status !== "estimated";
        const r20SeriesVal = Number(byYm.get(y0DueYm)?.R20) || 0;
        const r20ExplicitManual =
          Boolean(r20Adj && Math.abs(parseLegacyTaxCellNumber_(r20Adj.numeric_value) || 0) > 0.01) ||
          Math.abs(r20SeriesVal) > 0.01;
        const r19Plus20Legacy =
          Math.abs((Number(byYm.get(y0DueYm)?.R19) || 0) + (Number(byYm.get(y0DueYm)?.R20) || 0) - -1000000) < 1;

        const isConfirmed = hasBill || ctConfirmedInState || r19ExplicitManual || (r20ExplicitManual && !r19Plus20Legacy);
        if (!isConfirmed) {
          ctMonthsSet.add(y0DueYm);
          const curCt = Math.abs((Number(byYm.get(y0DueYm)?.R19) || 0) + (Number(byYm.get(y0DueYm)?.R20) || 0));
          statusNotes.push(
            ctState?.status === "estimated" && Number(ctState.amount) > 0
              ? `Corporation Tax due ${formatPulseMonthYm(y0DueYm)} is currently auto-estimated at ${fmtSubZeroGbp_(ctState.amount)}`
              : curCt > 0.01 && Math.abs(curCt - 1000000) > 1
                ? `Corporation Tax due ${formatPulseMonthYm(y0DueYm)} is currently forecast at ${fmtSubZeroGbp_(curCt)}`
                : `Corporation Tax due ${formatPulseMonthYm(y0DueYm)} is currently £0`
          );
        }
      }
    }

    // 3) Structural confirmation check: Opening-quarter VAT (m = 0..3 matching stagger cycle)
    const vatRow = vatRows.find((r) => Number(r.row_index) === (vatSchemeIsCash ? 34 : 32));
    const vatArr = vatRow?.fy_months_by_index?.["0"] || vatRow?.fy1_months || [];
    for (let m = 0; m < Math.min(4, fyMonths.length); m++) {
      if ((m % 3) + 1 !== vatQIdx) continue;
      const vDueYm = fyMonths[m]?.ym || "";
      if (!vDueYm || !windowYms.has(vDueYm) || byYm.get(vDueYm)?.hasActual) continue;
      const vPeriodKey = `${addMonthsYmTaxCheck_(vDueYm, -4)}..${addMonthsYmTaxCheck_(vDueYm, -2)}`;
      const hasBill = bills.some((b) => b.tax_type === "vat" && (b.period_key === vPeriodKey || b.default_due_ym === vDueYm));
      const vState = initState?.vat?.[vPeriodKey] || null;
      const vConfirmedInState = vState?.status === "confirmed";
      const slotVal = parseLegacyTaxCellNumber_(vatArr[m]);
      const slotExplicitManual =
        slotVal !== null &&
        Math.abs(slotVal) > 0.01 &&
        Math.abs(slotVal - 50000) > 1 &&
        vState?.status !== "estimated";
      const r22Adj = cashAdjs.find((a) => Number(a.sheet_row_num) === 22 && String(a.period_ym || "").trim() === vDueYm);
      const r22SeriesVal = Number(byYm.get(vDueYm)?.R22) || 0;
      const r22ExplicitManual =
        Boolean(r22Adj && Math.abs(parseLegacyTaxCellNumber_(r22Adj.numeric_value) || 0) > 0.01) ||
        Math.abs(r22SeriesVal) > 0.01;
      const r21Plus22Legacy =
        Math.abs((Number(byYm.get(vDueYm)?.R21) || 0) + (Number(byYm.get(vDueYm)?.R22) || 0) - 50000) < 1;

      const isConfirmed = hasBill || vConfirmedInState || slotExplicitManual || (r22ExplicitManual && !r21Plus22Legacy);
      if (!isConfirmed) {
        vatMonthsSet.add(vDueYm);
        statusNotes.push(
          vState?.status === "estimated" && Math.abs(Number(vState.amount) || 0) > 0.01
            ? `VAT due ${formatPulseMonthYm(vDueYm)} is currently auto-estimated at ${fmtSubZeroGbp_(Math.abs(Number(vState.amount)))}`
            : `VAT due ${formatPulseMonthYm(vDueYm)} is currently £0`
        );
      }
    }

    const ctMonths = [...ctMonthsSet].sort();
    const vatMonths = [...vatMonthsSet].sort();
    const taxKinds = [];
    if (ctMonths.length > 0) taxKinds.push("Corporation Tax");
    if (vatMonths.length > 0) taxKinds.push("VAT");
    if (taxKinds.length === 0) return alerts;

    const affectedMonths = [...new Set([...ctMonths, ...vatMonths])].sort();
    const kindsLabel = taxKinds.join(" and ");
    const taxesUrl = `/pma?nav=taxes&client=${encodeURIComponent(clientName || "")}`;
    const alertKey = `unconfigured_initial_tax_placeholder|${clientName}|${taxKinds.join("+")}|${affectedMonths.join(",")}`;
    const notesSuffix = statusNotes.length > 0 ? ` ${statusNotes.join("; ")}.` : "";
    alerts.push({
      alertType: "unconfigured_initial_tax_placeholder",
      alertKey,
      clientId,
      clientName,
      taxKinds,
      affectedMonths,
      taxesUrl,
      setupUrl: "/pma?nav=setup",
      heading: `Initial ${kindsLabel} estimate needs confirmation`,
      detail: `${clientName || "This client"} has upcoming initial ${kindsLabel} period(s) (${affectedMonths.map(formatPulseMonthYm).join(", ")}) without a confirmed actual bill or best estimate.${notesSuffix} Review and confirm in Taxes.`,
      metadata: {
        clientId,
        taxKinds,
        affectedMonths,
        ctMonths,
        vatMonths,
        taxesUrl,
        setupUrl: "/pma?nav=setup",
      },
    });
  } catch (err) {
    console.warn(`Error in checkUnconfiguredInitialTaxPlaceholders_ for ${clientName}:`, err?.message || err);
  }

  return alerts;
}

function fmtSubZeroGbp_(val) {
  const num = Math.round(Number(val) || 0);
  const abs = Math.abs(num).toLocaleString("en-GB");
  return num < 0 ? `-£${abs}` : `£${abs}`;
}

/**
 * Pure helper evaluating whether a client's 13-week daily simulation or
 * near-term 6-month monthly forecast dips strictly below zero (`< -0.01`).
 * Never triggers on reserve target breaches above £0.
 */
export function evaluateSubZeroCashDipFromModels({
  clientId = null,
  clientName = "",
  confirmedWeekly = null,
  weightedWeekly = null,
  monthlySeriesRows = [],
  nowYm = "",
  requireRecentActualBalance = true,
  maxActualAgeMonths = 3,
} = {}) {
  // Resolve current reference year/month (London) before scanning R36 recency & 6-month window
  let baseYr;
  let baseMo;
  if (/^\d{4}-\d{2}$/.test(String(nowYm || ""))) {
    baseYr = Number(nowYm.slice(0, 4));
    baseMo = Number(nowYm.slice(5, 7));
  } else {
    const londonParts = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Europe/London",
      year: "numeric",
      month: "2-digit",
    }).formatToParts(new Date());
    baseYr = Number(londonParts.find((p) => p.type === "year")?.value) || new Date().getUTCFullYear();
    baseMo = Number(londonParts.find((p) => p.type === "month")?.value) || new Date().getUTCMonth() + 1;
  }
  const baseAbs = baseYr * 12 + (baseMo - 1);

  // Scan ALL rows for latest actual EoM balance (R36) before filtering to forward windowYms
  let latestActualYm = "";
  let latestActualAbs = null;
  for (const r of monthlySeriesRows || []) {
    if (String(r?.metric_key || "").trim() !== "R36") continue;
    const hasActual =
      (r.numeric_value !== null && r.numeric_value !== undefined && Number.isFinite(Number(r.numeric_value))) ||
      (r.text_value !== null && r.text_value !== undefined && String(r.text_value).trim() !== "");
    if (!hasActual) continue;
    const ym = String(r?.period_ym || "").trim();
    const m = /^(\d{4})-(\d{2})$/.exec(ym);
    if (!m) continue;
    const abs = Number(m[1]) * 12 + (Number(m[2]) - 1);
    if (latestActualAbs === null || abs > latestActualAbs) {
      latestActualAbs = abs;
      latestActualYm = ym;
    }
  }

  // Option 3: Suppress projected sub-zero alerts when actual EoM cash balance tracking is absent or stale
  if (requireRecentActualBalance) {
    if (latestActualAbs === null || baseAbs - latestActualAbs > maxActualAgeMonths) {
      return [];
    }
  }

  let weeklyDip = null;
  const confWeeks = Array.isArray(confirmedWeekly?.weeks) ? confirmedWeekly.weeks : [];
  const weightWeeks = Array.isArray(weightedWeekly?.weeks) ? weightedWeekly.weeks : [];
  const confLowest = Number(confirmedWeekly?.summary?.lowestDailyBalance);
  if (Number.isFinite(confLowest) && confLowest < -0.01) {
    const firstNegWeek = confWeeks.find((w) => Number(w?.lowestDailyBalance) < -0.01);
    const firstDipDate = firstNegWeek?.lowestDailyDate || confirmedWeekly?.summary?.lowestDailyDate || "";
    const weightLowest = Number(weightedWeekly?.summary?.lowestDailyBalance);
    weeklyDip = {
      lowestBalance: round2(confLowest),
      lowestDate: String(confirmedWeekly?.summary?.lowestDailyDate || firstDipDate || ""),
      firstDipDate: String(firstDipDate || ""),
      firstDipYm: String(firstDipDate || "").slice(0, 7),
      dipsWithPipeline: Number.isFinite(weightLowest) ? weightLowest < -0.01 : false,
      weightedLowestBalance: Number.isFinite(weightLowest) ? round2(weightLowest) : null,
      dipsWeekCount: confWeeks.filter((w) => Number(w?.lowestDailyBalance) < -0.01).length,
      weightedDipsWeekCount: weightWeeks.filter((w) => Number(w?.lowestDailyBalance) < -0.01).length,
    };
  }

  // Rolling 6-month monthly window (current month + 5 ahead)
  const windowYms = new Set();
  for (let offset = 0; offset < 6; offset++) {
    const abs = baseAbs + offset;
    const y = Math.floor(abs / 12);
    const m0 = ((abs % 12) + 12) % 12;
    windowYms.add(`${y}-${String(m0 + 1).padStart(2, "0")}`);
  }

  const byYm = new Map();
  for (const r of monthlySeriesRows || []) {
    const ym = String(r?.period_ym || "").trim();
    if (!windowYms.has(ym)) continue;
    let rec = byYm.get(ym);
    if (!rec) {
      rec = {};
      byYm.set(ym, rec);
    }
    const mk = String(r?.metric_key || "").trim();
    if (mk === "R36") {
      rec.hasActual =
        (r.numeric_value !== null && r.numeric_value !== undefined && Number.isFinite(Number(r.numeric_value))) ||
        (r.text_value !== null && r.text_value !== undefined && String(r.text_value).trim() !== "");
    } else if (r.numeric_value !== null && r.numeric_value !== undefined) {
      rec[mk] = Number(r.numeric_value);
    }
  }

  let monthlyDip = null;
  for (const ym of [...byYm.keys()].sort()) {
    const rec = byYm.get(ym);
    if (!rec || rec.hasActual) continue;
    const exclClose = Number(rec.R34);
    if (!Number.isFinite(exclClose) || exclClose >= -0.01) continue;
    const inclClose = Number.isFinite(Number(rec.R76)) ? Number(rec.R76) : exclClose;
    if (!monthlyDip) {
      monthlyDip = {
        firstDipYm: ym,
        worstBalance: round2(exclClose),
        worstYm: ym,
        dipsWithPipeline: inclClose < -0.01,
        weightedWorstBalance: round2(inclClose),
        affectedMonths: [ym],
      };
    } else {
      monthlyDip.affectedMonths.push(ym);
      if (exclClose < monthlyDip.worstBalance) {
        monthlyDip.worstBalance = round2(exclClose);
        monthlyDip.worstYm = ym;
      }
      if (inclClose < -0.01) {
        monthlyDip.dipsWithPipeline = true;
      }
      if (inclClose < monthlyDip.weightedWorstBalance) {
        monthlyDip.weightedWorstBalance = round2(inclClose);
      }
    }
  }

  if (!weeklyDip && !monthlyDip) return [];

  const candidateFirstYms = [weeklyDip?.firstDipYm, monthlyDip?.firstDipYm].filter((v) => /^\d{4}-\d{2}$/.test(String(v || ""))).sort();
  const firstDipYm = candidateFirstYms[0] || "";
  const dipsEvenWithPipeline = Boolean(weeklyDip?.dipsWithPipeline || monthlyDip?.dipsWithPipeline);

  let worstBalance = 0;
  let worstWhenLabel = "";
  let sourceKind = "monthly";
  if (weeklyDip && (!monthlyDip || weeklyDip.lowestBalance <= monthlyDip.worstBalance)) {
    worstBalance = weeklyDip.lowestBalance;
    worstWhenLabel = weeklyDip.lowestDate ? formatPulseDateDmy(weeklyDip.lowestDate) : formatPulseMonthYm(weeklyDip.firstDipYm);
    sourceKind = "weekly";
  } else if (monthlyDip) {
    worstBalance = monthlyDip.worstBalance;
    worstWhenLabel = formatPulseMonthYm(monthlyDip.worstYm);
    sourceKind = "monthly";
  }

  const cashUrl = `/pma?nav=cash&client=${encodeURIComponent(clientName || "")}`;
  const alertKey = `sub_zero_cash_dip|${clientName}|${firstDipYm}|${dipsEvenWithPipeline ? "incl_pipe" : "excl_pipe"}`;
  const scopeLabel = dipsEvenWithPipeline ? "" : " excluding pipeline";
  const heading = `Projected cash balance dips below zero${scopeLabel} (${fmtSubZeroGbp_(worstBalance)} on ${worstWhenLabel})`;

  const parts = [];
  if (weeklyDip) {
    parts.push(
      `13-week daily simulation dips to ${fmtSubZeroGbp_(weeklyDip.lowestBalance)} on ${formatPulseDateDmy(weeklyDip.lowestDate)} (${weeklyDip.dipsWeekCount} week(s) below zero${weeklyDip.dipsWithPipeline ? ", including with weighted pipeline" : ", covered by weighted pipeline"}).`
    );
  }
  if (monthlyDip) {
    parts.push(
      `Monthly forecast closes below zero in ${monthlyDip.affectedMonths.map(formatPulseMonthYm).join(", ")} (lowest ${fmtSubZeroGbp_(monthlyDip.worstBalance)} in ${formatPulseMonthYm(monthlyDip.worstYm)}${monthlyDip.dipsWithPipeline ? ", including with weighted pipeline" : ", covered by weighted pipeline"}).`
    );
  }
  parts.push("Review upcoming timing, payment schedules, or pipeline conversion in the cashflow forecast.");

  return [
    {
      alertType: "sub_zero_cash_dip",
      alertKey,
      clientId,
      clientName,
      firstDipYm,
      worstBalance,
      worstWhenLabel,
      sourceKind,
      dipsEvenWithPipeline,
      cashUrl,
      heading,
      detail: parts.join(" "),
      metadata: {
        clientId,
        firstDipYm,
        worstBalance,
        worstWhenLabel,
        sourceKind,
        dipsEvenWithPipeline,
        weeklyDip,
        monthlyDip,
        cashUrl,
      },
    },
  ];
}

/**
 * Pure-relational proactive check detecting projected operating cash balances
 * dipping strictly below zero (`< £0`) in either the 13-week daily simulation
 * or the next 6 open forecast months (`sub_zero_cash_dip`).
 * Explicitly excludes reserve target breaches above £0.
 */
export async function checkSubZeroCashDips_({
  supabase = null,
  clientId = null,
  clientName = "",
  isSetupClient = false,
} = {}) {
  if (!clientId || isSetupClient || !isSupabaseConfigured()) return [];

  try {
    const sb = supabase || getSupabaseAdmin();
    if (!sb) return [];

    const { data: clRow } = await sb
      .from("clients")
      .select("id, status")
      .eq("id", clientId)
      .maybeSingle();
    const st = String(clRow?.status || "active").trim().toLowerCase();
    if (["inactive", "archived", "setup", "offboarded"].includes(st)) return [];

    const [weekly, seriesRes] = await Promise.all([
      buildClientWeeklyCashflow(sb, {
        clientId,
        clientName,
        isSeniorUser: true,
      }).catch(() => null),
      fetchAllPagedRows(() =>
        sb
          .from("pulse_metric_series")
          .select("metric_key, period_ym, numeric_value, text_value")
          .eq("client_id", clientId)
          .eq("scenario_id", "base")
          .eq("statement_scope", "cashflow")
          .in("metric_key", ["R19", "R20", "R21", "R22", "R34", "R36", "R76"])
          .order("period_ym", { ascending: true })
      ).catch(() => ({ data: [] })),
    ]);

    const confirmedWeekly = weekly?.modelsByBasis?.confirmed || weekly || null;
    const weightedWeekly = weekly?.modelsByBasis?.weighted || weekly || null;

    return evaluateSubZeroCashDipFromModels({
      clientId,
      clientName,
      confirmedWeekly,
      weightedWeekly,
      monthlySeriesRows: Array.isArray(seriesRes?.data) ? seriesRes.data : [],
    });
  } catch (err) {
    console.warn(`Error in checkSubZeroCashDips_ for ${clientName}:`, err?.message || err);
    return [];
  }
}

function fmtTaxPotMoney_(val, currencySymbol = "£") {
  const num = Number(val) || 0;
  const abs = Math.abs(Math.round(num));
  return `${num < 0 ? "-" : ""}${currencySymbol || "£"}${abs.toLocaleString("en-GB")}`;
}

const TAX_POT_SHORTFALL_MIN_COVER_PCT = 80;

/**
 * Pure evaluator for the Transfers-mode tax savings pot shortfall proactive alert.
 * Only raises an alert when coverage falls below `80%`.
 */
export function evaluateTaxPotShortfallAlert({
  clientId = null,
  clientName = "",
  taxPotAdequacy = null,
  isTransfersMode = false,
  hasSavedTaxReserveEntry = true,
  currencySymbol = "£",
} = {}) {
  if (!isTransfersMode || !hasSavedTaxReserveEntry || !taxPotAdequacy) return [];
  if (!taxPotAdequacy.hasTaxReserveAccount || taxPotAdequacy.status !== "shortfall") return [];
  const surplusOrShortfall = Number(taxPotAdequacy.surplusOrShortfall) || 0;
  const accruedUnpaidTotal = Number(taxPotAdequacy.accruedUnpaidTotal) || 0;
  if (!(surplusOrShortfall < -0.5) || !(accruedUnpaidTotal > 0.01)) return [];

  const asOfYm = String(taxPotAdequacy.asOfYm || "").trim();
  const asOfLabel = asOfYm ? formatPulseMonthYm(asOfYm) : "latest balance";
  const taxReserveCash = round2(Number(taxPotAdequacy.taxReserveCash) || 0);
  const accruedUnpaidVat = round2(Number(taxPotAdequacy.accruedUnpaidVat) || 0);
  const accruedUnpaidCorpTax = round2(Number(taxPotAdequacy.accruedUnpaidCorpTax) || 0);
  const cleanTotal = round2(accruedUnpaidTotal);
  const shortfall = round2(Math.abs(surplusOrShortfall));
  const coverRatioPct = Number.isFinite(Number(taxPotAdequacy.coverRatioPct))
    ? Number(taxPotAdequacy.coverRatioPct)
    : Math.round((taxReserveCash / cleanTotal) * 100);
  if (coverRatioPct >= TAX_POT_SHORTFALL_MIN_COVER_PCT) return [];
  const sym = String(currencySymbol || "£").trim() || "£";
  const taxesUrl = `/pma?nav=taxes&client=${encodeURIComponent(clientName || "")}`;
  const alertKey = `tax_pot_shortfall|${clientName}|${asOfYm || "latest"}`;
  const heading = `Tax savings pot shortfall (${fmtTaxPotMoney_(shortfall, sym)} short as of ${asOfLabel})`;
  const detail = `Saved tax reserve balance is ${fmtTaxPotMoney_(taxReserveCash, sym)} against ${fmtTaxPotMoney_(cleanTotal, sym)} accrued unpaid tax (VAT ${fmtTaxPotMoney_(accruedUnpaidVat, sym)} + Corporation tax ${fmtTaxPotMoney_(accruedUnpaidCorpTax, sym)}), leaving a shortfall of ${fmtTaxPotMoney_(shortfall, sym)} (${coverRatioPct}% covered). Review the tax savings summary on the Taxes page.`;

  return [
    {
      alertType: "tax_pot_shortfall",
      alertKey,
      clientId,
      clientName,
      asOfYm,
      taxReserveCash,
      accruedUnpaidVat,
      accruedUnpaidCorpTax,
      accruedUnpaidTotal: cleanTotal,
      shortfall,
      surplusOrShortfall: round2(surplusOrShortfall),
      coverRatioPct,
      currencySymbol: sym,
      taxesUrl,
      heading,
      detail,
      metadata: {
        clientId,
        asOfYm,
        taxReserveCash,
        accruedUnpaidVat,
        accruedUnpaidCorpTax,
        accruedUnpaidTotal: cleanTotal,
        shortfall,
        surplusOrShortfall: round2(surplusOrShortfall),
        coverRatioPct,
        currencySymbol: sym,
        taxesUrl,
      },
    },
  ];
}

/**
 * Proactive check detecting Transfers-mode tax savings pot shortfalls against
 * accrued unpaid VAT + Corporation tax up to the latest saved month-end balance.
 * Requires a saved month-end entry containing at least one `tax_reserve` account
 * so newly configured accounts do not trigger false 100% shortfalls before entry.
 */
export async function checkTaxPotShortfalls_({
  supabase = null,
  clientId = null,
  clientName = "",
  isSetupClient = false,
} = {}) {
  if (!clientId || isSetupClient || !isSupabaseConfigured()) return [];

  try {
    const sb = supabase || getSupabaseAdmin();
    if (!sb) return [];

    const { data: clRow } = await sb
      .from("clients")
      .select("id, status")
      .eq("id", clientId)
      .maybeSingle();
    const st = String(clRow?.status || "active").trim().toLowerCase();
    if (["inactive", "archived", "setup", "offboarded"].includes(st)) return [];

    const { loadTenantKeyInfo } = await import("./tenantKeyInfoService.js");
    const tki = await loadTenantKeyInfo(clientId, { supabase: sb }).catch(() => null);
    const isTransfersMode = String(tki?.tax_payment_method || "Standard")
      .trim()
      .toLowerCase()
      .startsWith("transfer");
    if (!isTransfersMode) return [];

    const { getClientCashBankBreakdowns } = await import("./cashBankBreakdownService.js");
    const bankBd = await getClientCashBankBreakdowns(clientName).catch(() => null);
    const bdMonths = bankBd?.months && typeof bankBd.months === "object"
      ? Object.keys(bankBd.months).sort()
      : [];
    const latestBdYm = bdMonths.length > 0 ? bdMonths[bdMonths.length - 1] : "";
    const latestBdAccounts = latestBdYm ? (bankBd.months[latestBdYm]?.accounts || []) : [];
    if (!latestBdYm || latestBdAccounts.length === 0) return [];

    const configuredBanks = [
      ...(Array.isArray(tki?.bank_account_details) ? tki.bank_account_details : []),
      ...(Array.isArray(tki?.key_info_extra?.trackedTaxReserveAccounts)
        ? tki.key_info_extra.trackedTaxReserveAccounts.map((a) => ({ ...a, accountRole: "tax_reserve" }))
        : []),
    ];
    const split = resolveOperatingCashAccounts(latestBdAccounts, {
      isTransfersMode: true,
      configuredBankAccounts: configuredBanks,
    });
    const hasSavedTaxReserveEntry = split.allAccounts.some((a) => a.accountRole === "tax_reserve");
    if (!hasSavedTaxReserveEntry) return [];

    const { loadClientTaxBillsSchedule, computeTaxPotAdequacySummary } = await import("./taxBillsService.js");
    const { loadClientTaxPotTransfers } = await import("./taxTransfersService.js");
    const taxSchedule = await loadClientTaxBillsSchedule({
      clientId,
      clientName,
      clientSheetId: "",
    }).catch(() => null);
    if (!taxSchedule) return [];

    const configuredTaxReserveAccounts = (
      Array.isArray(tki?.key_info_extra?.trackedTaxReserveAccounts)
        ? tki.key_info_extra.trackedTaxReserveAccounts
        : []
    )
      .filter((a) => a?.name && String(a.name).trim())
      .map((a) => ({
        name: String(a.name).trim(),
        id: String(a.id || a.accountId || "").trim(),
      }));
    const transfers = await loadClientTaxPotTransfers({
      clientId,
      clientName,
      asOfYm: latestBdYm,
      configuredTaxReserveAccounts,
      isTransfersMode: true,
    }).catch(() => null);

    const adequacy = computeTaxPotAdequacySummary({
      taxSchedule,
      asOfYm: latestBdYm,
      taxReserveCash: split.taxReserveTotal,
      hasTaxReserveAccount: true,
      postAsOfTransfersTotal: transfers?.total || 0,
    });

    return evaluateTaxPotShortfallAlert({
      clientId,
      clientName,
      taxPotAdequacy: adequacy,
      isTransfersMode: true,
      hasSavedTaxReserveEntry: true,
      currencySymbol: tki?.currency_symbol || "£",
    });
  } catch (err) {
    console.warn(`Error in checkTaxPotShortfalls_ for ${clientName}:`, err?.message || err);
    return [];
  }
}

/**
 * Emits an actionable `ye_journal_review` alert for each Month 12 (`fy_end`) or
 * Month 1 (`fy_start_reverse`) period that has manual journal lines auto-held
 * (`treatment = "pending"`) out of Pulse Outgoings pending PMA review.
 */
export async function checkPendingYeJournals_({
  supabase = null,
  clientId,
  clientName,
  isSetupClient = false,
  tenantKeyInfo = null,
  plLinesOverride = null,
  outgoingItemsOverride = null,
  treatmentsOverride = null,
} = {}) {
  try {
    if (!clientId || !clientName || isSetupClient) return [];
    const sb = supabase || (treatmentsOverride === null && isSupabaseConfigured() ? getSupabaseAdmin() : null);
    let rows = Array.isArray(treatmentsOverride) ? treatmentsOverride : null;
    if (rows === null) {
      const { loadClientYeJournalTreatments } = await import("./yeJournalTreatmentsService.js");
      rows = await loadClientYeJournalTreatments({ clientId, clientName }, { supabase: sb }).catch(() => []);
    }
    const rawPending = (rows || []).filter((r) => r && String(r.treatment || "").toLowerCase() === "pending");
    if (rawPending.length === 0) return [];

    const [{
      classifyJournalAccountBucket,
      buildKnownPlAccountNamesSet,
    }, { YE_JOURNAL_ACTIVE_BUCKETS }] = await Promise.all([
      import("./yeJournalTreatmentsService.js"),
      import("../utils/yeJournalHelpers.js"),
    ]);

    let tki = tenantKeyInfo;
    let plLines = Array.isArray(plLinesOverride) ? plLinesOverride : null;
    let outItems = Array.isArray(outgoingItemsOverride) ? outgoingItemsOverride : null;

    if (treatmentsOverride === null && sb) {
      const loads = [];
      if (!tki) {
        loads.push(
          import("./tenantKeyInfoService.js")
            .then(({ loadTenantKeyInfo }) => loadTenantKeyInfo(clientId, { supabase: sb }))
            .then((res) => { tki = res || null; })
            .catch(() => { tki = null; })
        );
      }
      if (plLines === null) {
        loads.push(
          sb
            .from("accounting_pl_lines")
            .select("account_name, row_kind")
            .eq("client_id", clientId)
            .limit(1000)
            .then((res) => { plLines = !res?.error && Array.isArray(res?.data) ? res.data : []; })
            .catch(() => { plLines = []; })
        );
      }
      if (outItems === null) {
        loads.push(
          sb
            .from("pulse_outgoing_items")
            .select("name")
            .eq("client_id", clientId)
            .limit(500)
            .then((res) => { outItems = !res?.error && Array.isArray(res?.data) ? res.data : []; })
            .catch(() => { outItems = []; })
        );
      }
      if (loads.length > 0) await Promise.all(loads);
    }

    const fy1StartYm = parseFyStartYm(tki?.fy_start_date);
    const knownPlAccountNames = buildKnownPlAccountNamesSet({
      plLines: plLines || [],
      outgoingItems: outItems || [],
      tenantKeyInfo: tki,
    });
    const pending = rawPending.filter((r) => {
      const ym = String(r.period_ym || "").trim();
      if (fy1StartYm && ym && ym < fy1StartYm) return false;
      const storedBucket = String(r.pl_bucket || "").trim().toLowerCase();
      if (storedBucket && !YE_JOURNAL_ACTIVE_BUCKETS.has(storedBucket)) return false;
      const reBucket = classifyJournalAccountBucket(r.account_name, tki, {
        knownPlAccountNames: knownPlAccountNames.size > 0 ? knownPlAccountNames : null,
      });
      return YE_JOURNAL_ACTIVE_BUCKETS.has(reBucket);
    });
    if (pending.length === 0) return [];

    const byYm = new Map();
    for (const r of pending) {
      const ym = String(r.period_ym || "").trim();
      if (!ym) continue;
      if (!byYm.has(ym)) byYm.set(ym, []);
      byYm.get(ym).push(r);
    }

    const alerts = [];
    const SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    for (const [periodYm, lines] of byYm.entries()) {
      const [yStr, mStr] = periodYm.split("-");
      const mIdx = parseInt(mStr, 10) - 1;
      const monthLabel = mIdx >= 0 && mIdx < 12 ? `${SHORT_MONTHS[mIdx]} ${yStr}` : periodYm;
      const isStart = lines.some((l) => l.period_role === "fy_start_reverse");
      const netTotal = Math.round(lines.reduce((s, l) => s + (Number(l.signed_net_amount) || 0), 0) * 100) / 100;
      const heading = isStart
        ? `Start-of-year manual journal held for review (${monthLabel})`
        : `End-of-year manual journal held for review (${monthLabel})`;
      const sign = netTotal >= 0 ? "+" : "-";
      const formattedTotal = `${sign}£${Math.abs(netTotal).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
      const accountPreview = [...new Set(lines.map((l) => l.account_name).filter(Boolean))].slice(0, 4).join(", ");
      const alertKey = `ye_journal_review|${clientName}|${periodYm}`;

      alerts.push({
        alertType: "ye_journal_review",
        alertKey,
        legacyAlertKey: alertKey,
        severity: "actionable",
        category: "Expenses",
        heading,
        title: heading,
        detail: `${lines.length} manual journal line${lines.length === 1 ? "" : "s"} (${formattedTotal} net impact${accountPreview ? ` across ${accountPreview}` : ""}) are held out of expenses pending review. Choose whether to ignore, spread across the financial year, or keep each line in ${monthLabel}.`,
        clientName,
        timestamp: lines[0]?.updated_at || new Date().toISOString(),
        metadata: {
          clientId,
          clientName,
          periodYm,
          monthLabel,
          periodRole: isStart ? "fy_start_reverse" : "fy_end",
          lineCount: lines.length,
          netTotal,
          lines: lines.slice(0, 30).map((l) => ({
            lineKey: l.line_key,
            accountName: l.account_name,
            docNumber: l.doc_number,
            narration: l.narration,
            signedNetAmount: Number(l.signed_net_amount) || 0,
            plBucket: l.pl_bucket,
          })),
        },
      });
    }
    return alerts;
  } catch (err) {
    console.warn(`Error in checkPendingYeJournals_ for ${clientName}:`, err?.message || err);
    return [];
  }
}

/**
 * Emits an actionable `fixed_depreciation_actuals_detected` alert when a client's
 * effective depreciation treatment is `fixed_per_month` (default or per-FY override)
 * and the accounting tool starts capturing consistent actual monthly depreciation
 * across at least 2 consecutive recent months.
 */
export async function checkFixedDepreciationActuals_({
  supabase = null,
  clientId = null,
  clientName = "",
  isSetupClient = false,
  tenantKeyInfo = null,
  connectorConfig = null,
  plLinesOverride = null,
  yeTreatmentsOverride = null,
  nowYm = "",
} = {}) {
  if (!clientId || !clientName || isSetupClient) return [];

  try {
    const sb = supabase || (isSupabaseConfigured() ? getSupabaseAdmin() : null);
    if (!sb && !Array.isArray(plLinesOverride)) return [];

    const connCfg =
      connectorConfig ||
      (sb ? await loadTenantConnectorConfig({ clientId, clientName }, { supabase: sb }).catch(() => ({})) : {});

    const normDep = normalizeDepreciationTreatmentConfig(connCfg?.depreciation_treatment, {
      plCompSeedColsAtoE: connCfg?.pl_comp_meta?.seedColsAtoE,
    });
    const hasAnyFixed =
      normDep.defaultMode === "fixed_per_month" ||
      Object.values(normDep.byFyStartYm || {}).some((ov) => ov?.mode === "fixed_per_month");
    if (!hasAnyFixed) return [];

    let tki = tenantKeyInfo;
    if (!tki && sb) {
      const { loadTenantKeyInfo } = await import("./tenantKeyInfoService.js");
      tki = await loadTenantKeyInfo(clientId, { supabase: sb }).catch(() => null);
    }

    let plLines = Array.isArray(plLinesOverride) ? plLinesOverride : null;
    if (plLines === null && sb) {
      const plRes = await fetchAllPagedRows(() =>
        sb
          .from("accounting_pl_lines")
          .select("source_tab, sheet_row_num, row_kind, account_name, monthly_amounts, raw_row")
          .eq("client_id", clientId)
          .order("sheet_row_num", { ascending: true })
          .order("id", { ascending: true })
      ).catch(() => ({ data: [] }));
      plLines = Array.isArray(plRes?.data) ? plRes.data : [];
    }

    let yeRows = Array.isArray(yeTreatmentsOverride) ? yeTreatmentsOverride : null;
    if (yeRows === null && sb) {
      const { loadClientYeJournalTreatments } = await import("./yeJournalTreatmentsService.js");
      yeRows = await loadClientYeJournalTreatments(
        { clientId, clientName },
        { supabase: sb, connectorConfig: connCfg }
      ).catch(() => []);
    }

    const excludedJournalDepreciationByYm = Object.create(null);
    for (const r of Array.isArray(yeRows) ? yeRows : []) {
      if (!r || r.pl_bucket !== "depreciation") continue;
      const tr = String(r.treatment || "").toLowerCase();
      if (tr !== "exclude" && tr !== "spread_fy" && tr !== "pending") continue;
      const ym = String(r.period_ym || "").trim();
      if (!/^\d{4}-\d{2}$/.test(ym)) continue;
      excludedJournalDepreciationByYm[ym] = round2(
        (excludedJournalDepreciationByYm[ym] || 0) + (Number(r.signed_net_amount) || 0)
      );
    }

    const det = detectConsistentActualDepreciationUnderFixedMode({
      depConfig: normDep,
      fyStartDateRaw: tki?.fy_start_date,
      accountingCategoryMappings: tki?.accounting_category_mappings,
      contractorCategories: tki?.contractor_categories,
      passthroughCategories: tki?.passthrough_categories,
      plLines: plLines || [],
      plHeaders: connCfg?.pl_headers || [],
      year0PlHeaders: connCfg?.year0_pl_headers || [],
      excludedJournalDepreciationByYm,
      nowYm,
    });
    if (!det) return [];

    const toolLabel = formatAccountingToolName_(tki?.accounting_tool);
    const fmtGbp2 = (v) =>
      `£${Math.abs(Number(v) || 0).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    const preview = det.monthlyBreakdown
      .slice(-4)
      .map((m) => `${m.label}: ${fmtGbp2(m.amount)}`)
      .join(", ");
    const periodSpan =
      det.firstMonthYm === det.lastMonthYm
        ? formatYmShortLabel(det.firstMonthYm)
        : `${formatYmShortLabel(det.firstMonthYm)} – ${formatYmShortLabel(det.lastMonthYm)}`;
    const avgFmt = fmtGbp2(det.averageActualMonthly);
    const fixedFmt = fmtGbp2(det.fixedMonthlyAmount);

    const heading = `Actual monthly depreciation detected in ${toolLabel} while fixed monthly estimate is active`;
    const detail = `${toolLabel} recorded consistent monthly depreciation across ${det.consecutiveMonths} consecutive months (${periodSpan}, averaging ${avgFmt}/mo — ${preview}), while Pulse is set to a fixed monthly depreciation estimate of ${fixedFmt}/mo${det.fyRangeLabel ? ` for ${det.fyRangeLabel}` : ""}. Switch depreciation treatment to follow actual ${toolLabel} P&L figures (as-is) if monthly depreciation is now posted regularly, or ignore this alert to keep your fixed monthly figure.`;
    const alertKey = `fixed_depreciation_actuals_detected|${clientName}|${det.fyStartYm || det.firstMonthYm}`;

    return [
      {
        alertType: "fixed_depreciation_actuals_detected",
        alertKey,
        legacyAlertKey: alertKey,
        clientId,
        clientName,
        heading,
        title: heading,
        detail,
        metadata: {
          clientId,
          clientName,
          accountingTool: toolLabel,
          ...det,
          expensesUrl: `/pma?nav=expenses&client=${encodeURIComponent(clientName)}`,
        },
      },
    ];
  } catch (err) {
    console.warn(`Error in checkFixedDepreciationActuals_ for ${clientName}:`, err?.message || err);
    return [];
  }
}

/**
 * Quick adjustment handler for `stale_unrecon_gap` (overdue Outgoings gaps and
 * unreceived contractor placeholders). Supports capping the elapsed month to real
 * received bills (`cap_to_received`) or setting a custom month total (`custom_month_total`).
 */
export async function handleQuickAdjustOutgoingsGap(sheets, {
  clientName = "",
  clientSheetId = "",
  masterSheetId = "",
  outgoingItemUuid = null,
  rowNum = null,
  contractor = "",
  periodYm = "",
  month = "",
  cellCoord = "",
  appId = "",
  mode = "cap_to_received",
  newMonthTotal,
  isSysAdmin = false,
  userEmail = "user",
  sessionId = "",
  alertKey = "",
  fingerprintHash = "",
} = {}) {
  if (mode !== "cap_to_received" && mode !== "custom_month_total") {
    return { success: false, statusCode: 400, error: "Invalid adjustment mode." };
  }
  if (!clientSheetId && !clientName) {
    return { success: false, statusCode: 400, error: "Missing client context." };
  }

  let customTargetTotal = null;
  if (mode === "custom_month_total") {
    const parsed = parseFloat(String(newMonthTotal ?? "").replace(/[£$€,\s]/g, ""));
    if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1e9) {
      return { success: false, statusCode: 400, error: "Enter a valid non-negative amount." };
    }
    customTargetTotal = Math.round(parsed * 100) / 100;
  }

  const sbCtx = await resolveSupabaseSheetContext({
    spreadsheetId: clientSheetId || "",
    clientName: clientName || "",
  }).catch(() => null);
  const supabase = isSupabaseConfigured() ? getSupabaseAdmin() : null;
  if (!sbCtx?.clientId || !supabase) {
    return { success: false, statusCode: 500, error: "Could not resolve client workspace." };
  }

  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const cleanYm = String(periodYm || "").trim();
  const parsedRow = parseInt(rowNum, 10);
  const colMatch = String(cellCoord || "").trim().match(/^([A-Z]{1,2})(\d+)$/i);
  const cleanColLetter = colMatch ? colMatch[1].toUpperCase() : "";

  let item = null;
  if (outgoingItemUuid && UUID_RE.test(String(outgoingItemUuid).trim())) {
    const { data } = await supabase
      .from("pulse_outgoing_items")
      .select("id, name, section, sheet_row_num, cell_notes, field_notes, monthly_amounts, monthly_ym_amounts")
      .eq("client_id", sbCtx.clientId)
      .eq("id", String(outgoingItemUuid).trim())
      .maybeSingle();
    if (data?.id) item = data;
  }
  if (!item && Number.isInteger(parsedRow) && parsedRow >= 13 && parsedRow <= 238) {
    const { data } = await supabase
      .from("pulse_outgoing_items")
      .select("id, name, section, sheet_row_num, cell_notes, field_notes, monthly_amounts, monthly_ym_amounts")
      .eq("client_id", sbCtx.clientId)
      .eq("sheet_row_num", parsedRow)
      .maybeSingle();
    if (data?.id) item = data;
  }
  if (!item && contractor) {
    const normContr = String(contractor).trim().toLowerCase();
    const { data } = await fetchAllPagedRows(() =>
      supabase
        .from("pulse_outgoing_items")
        .select("id, name, section, sheet_row_num, cell_notes, field_notes, monthly_amounts, monthly_ym_amounts")
        .eq("client_id", sbCtx.clientId)
        .order("sheet_row_num", { ascending: true })
    ).catch(() => ({ data: [] }));
    item = (data || []).find((r) => String(r.name || "").trim().toLowerCase() === normContr) || null;
  }
  if (!item?.id) {
    return { success: false, statusCode: 404, error: "Could not locate this contractor entry." };
  }

  let effectiveYm = /^\d{4}-\d{2}$/.test(cleanYm) ? cleanYm : "";
  if (!effectiveYm && month) {
    const mMap = { jan: "01", feb: "02", mar: "03", apr: "04", may: "05", jun: "06", jul: "07", aug: "08", sep: "09", oct: "10", nov: "11", dec: "12" };
    const hm = String(month).trim().match(/^(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*[\s'-]*(\d{2,4})$/i);
    if (hm) {
      const yr = hm[2].length === 2 ? `20${hm[2]}` : hm[2];
      effectiveYm = `${yr}-${mMap[hm[1].toLowerCase().slice(0, 3)]}`;
    }
  }

  const rawNote = (effectiveYm && item.field_notes?.[`ym:${effectiveYm}`]) || "";
  const parseBlocks = (noteStr) => {
    const blocks = [];
    if (!noteStr) return blocks;
    const rawParts = noteStr.split(/(?=\{App ID:)/i).map((b) => b.trim()).filter(Boolean);
    for (const part of rawParts) {
      const bId = part.match(/\{App ID:\s*([^}]*)\}/i)?.[1]?.trim() || "";
      if (!bId) continue;
      const bAmt = parseMoney_(part.match(/\{Amt:\s*([^}]*)\}/i)?.[1] || "");
      const bRec = part.match(/\{Rec date:\s*([^}]*)\}/i)?.[1]?.trim() || "";
      const bPay = part.match(/\{Pay date:\s*([^}]*)\}/i)?.[1]?.trim() || "";
      const bDesc = part.match(/\{Description:\s*([^}]*)\}/i)?.[1]?.trim() || "";
      const bSt = part.match(/\{Status:\s*([^}]*)\}/i)?.[1]?.trim() || "";
      blocks.push({ appId: bId, amount: bAmt, recDate: bRec, payDate: bPay, description: bDesc, status: bSt });
    }
    return blocks;
  };

  let existingBlocks = parseBlocks(String(rawNote || ""));
  if (existingBlocks.length === 0) {
    const { data: ceRows } = await supabase
      .from("pulse_contractor_entries")
      .select("external_app_id, amount, received_date, payment_date, description, status")
      .eq("client_id", sbCtx.clientId)
      .eq("outgoing_item_id", item.id)
      .eq("period_ym", effectiveYm);
    existingBlocks = (ceRows || []).map((ce) => ({
      appId: String(ce.external_app_id || "").trim(),
      amount: parseMoney_(ce.amount),
      recDate: String(ce.received_date || "").trim(),
      payDate: String(ce.payment_date || "").trim(),
      description: String(ce.description || "").trim(),
      status: String(ce.status || "").trim(),
    }));
  }

  const isTargetablePlaceholder = (blk) => {
    const idUp = String(blk.appId || "").toUpperCase();
    if (idUp.includes("PLACE-COMM")) return false;
    const stLow = String(blk.status || "").toLowerCase();
    if (["paid", "complete", "received", "part-paid (paid)", "void", "deleted", "cancelled"].includes(stLow)) return false;
    return (
      idUp.includes("UNRECON-GAP") ||
      idUp.includes("PLACE-GAP") ||
      idUp.includes("MANUAL-GAP") ||
      idUp.includes("PLACE-EXP") ||
      idUp.includes("MANUAL-EXP") ||
      idUp.includes("MANUAL-ENTRY")
    );
  };

  const keptBlocks = existingBlocks.filter((b) => !isTargetablePlaceholder(b));
  const realTotal = Math.round(keptBlocks.reduce((s, b) => s + (Number(b.amount) || 0), 0) * 100) / 100;
  let nextBlocks = [...keptBlocks];
  let finalTotal = realTotal;
  let resolved = true;

  if (mode === "custom_month_total") {
    finalTotal = customTargetTotal;
    const remainder = Math.round((customTargetTotal - realTotal) * 100) / 100;
    if (remainder > 0.005) {
      const refTemplate = existingBlocks.find((b) => isTargetablePlaceholder(b)) || null;
      const monthTag = month ? String(month).replace(/\s+/g, "-") : effectiveYm;
      const newAppId =
        refTemplate?.appId && !/^UNRECON-GAP/i.test(refTemplate.appId)
          ? refTemplate.appId
          : (appId && !/^UNRECON-GAP/i.test(appId)
              ? appId
              : `PLACE-EXP-${monthTag}-${String(item.name || "Contr").replace(/[^a-zA-Z0-9]/g, "").slice(0, 5)}-${Math.floor(1000 + Math.random() * 9000)}`);
      nextBlocks.push({
        appId: newAppId,
        amount: remainder,
        recDate: refTemplate?.recDate || "",
        payDate: refTemplate?.payDate || "",
        description: refTemplate?.description || `Placeholder Entry - ${item.name}`,
        status: "",
      });
      resolved = false;
    }
  }

  const { updateOutgoingNoteDirect } = await import("./relationalWorkspaceInputsService.js");
  const effectiveClientSheetId = sbCtx.clientSheetId || clientSheetId || "";
  const effectiveMasterSheetId = sbCtx.masterSheetId || masterSheetId || "";
  const updRes = await updateOutgoingNoteDirect({
    clientSheetId: effectiveClientSheetId,
    clientName: sbCtx.clientName || clientName,
    contractorName: item.name || contractor,
    sheetRow: Number(item.sheet_row_num) || (Number.isInteger(parsedRow) ? parsedRow : null),
    outgoingItemUuid: item.id,
    colLetter: cleanColLetter,
    periodYm: effectiveYm,
    blocks: nextBlocks,
    isAdmin: Boolean(isSysAdmin),
    canViewSalaries: true,
  });

  if (!updRes?.handled) {
    return { success: false, statusCode: 500, error: "Could not update contractor entry." };
  }

  const summaryMsg = resolved
    ? `${item.name} (${month || effectiveYm}) capped at £${finalTotal.toFixed(2)} — alert resolved.`
    : `${item.name} (${month || effectiveYm}) updated to £${finalTotal.toFixed(2)} (£${Math.max(0, finalTotal - realTotal).toFixed(2)} remaining placeholder).`;

  scheduleWaitUntil_(() =>
    logPmaActivity({
      userEmail: userEmail || "system",
      sessionId,
      alertKey,
      fingerprintHash,
      action: "QUICK_ADJUST_OUTGOINGS_GAP",
      clientName: sbCtx.clientName || clientName || "Unknown",
      details: summaryMsg,
    }), 25);

  await invalidatePmaClientCache(
    effectiveClientSheetId || null,
    effectiveMasterSheetId || null,
    ["outgoings", "cash", "views", "dashboard"]
  ).catch(() => {});

  return {
    success: true,
    statusCode: 200,
    resolved,
    outgoingItemUuid: item.id,
    periodYm: effectiveYm,
    cellTotal: finalTotal,
    realReceivedTotal: realTotal,
    message: summaryMsg,
  };
}
