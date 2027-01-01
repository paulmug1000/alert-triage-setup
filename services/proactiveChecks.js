import { isPlaceholderInvoice, isDraftInvoice, classifyRevenueMismatchInvoiceSlot, isPlaceholderExpense, isDraftExpense, toSheetDateFormat, isVariableRetainerRow, isFixedScheduleRetainer, parseVariableRetainerTag, computeInclusiveRetainerMonths, isNoEndDateSentinel, DEFAULT_POST_MONTH_END_ALERT_DAYS, parsePostMonthEndAlertDays, formatInvoiceRefForDisplay } from "../utils/helpers.js";
import { loadTenantKeyInfo } from "./tenantKeyInfoService.js";
import { formatCellForDisplay } from "./utils/sheetValueUtils.js";
import { getSupabaseAdmin } from "./supabaseClient.js";
import { loadTenantConnectorConfig } from "./stage6SchemaStatus.js";
import { computeFixedRetainerPeriodRecognitionSnapshot_ } from "../utils/proactiveFinancialImpact.js";
import { resolveSupabaseSheetContext } from "./masterEngineService.js";
import { loadRelationalDiscrepancies } from "./relationalComparisonEngine.js";
import { loadClientCrmOverrides, wasStageDealFoundAtOverride_ } from "./crmOverridesService.js";
import { enrichStaleCrmOverrideAlerts } from "./crmOverrideStaleEnrichmentHelper.js";
import { CRM_OVERRIDE_FIELD_LABELS, normalizeOverrideProjectCode } from "../utils/crmSyncPermissions.js";
import { findPossibleRetainerInvoiceFromEntities_, checkRetainerInvoicesFromEntities_, checkCRMWipeFromEntities_, checkCrmSyncBlockedFromEntities_, checkCrmIllegalDataCorrectionsFromEntities_, checkRevenueMismatchFromEntities_, checkDirectCostsMismatchFromEntities_, checkPipelineConfirmedOverlapFromEntities_, checkRetainerShrinkBlockedFromEntities_, checkUninvoicedNewJobsFromEntities_, checkUninvoicedRevenueFromEntities_, checkDeletedInvoicesFromEntities_, checkJobStructureErrorsFromEntities_, checkDeletedExpensesFromEntities_, checkUnreceivedExpensesFromEntities_, FX_RETAINER_TOLERANCE_PCT, resolveProactiveBaseCurrency_, buildAccountingInvoiceCurrencyIndex_, hasForeignCurrencyRetainerInvoice_, isFutureOrUnstartedDraftRetainerPeriod_, buildCreditNoteAllocationIndex_, resolveEffectiveFixedRetainerChildBuckets_, buildAccountingInvoiceLineItemsIndex_, lookupAccountingInvoiceLineItems_, resolveFixedRetainerChildSchedule_, checkRetainerScheduleAnomaliesFromEntities_, checkSheetBridgeRetainerEditsFromEntities_, checkDuplicateConfirmedJobsFromEntities_ } from "./proactiveEntityChecks.js";
import { classifyPossibleRetainerInvoiceMatch, buildPossibleRetainerMatchDetailText } from "../utils/retainerPossibleMatchHelpers.js";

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
  if (/\bsage\b/i.test(s)) return "Sage";
  return s;
}

/**
 * Deduplicates proactive job alerts for the same job (`stableJobKey`):
 * 1. `uninvoiced_revenue` and `retainer_invoice` take precedence over `uninvoiced_new_job`.
 * 2. `uninvoiced_revenue` takes precedence over `revenue_mismatch` when the
 *    `revenue_mismatch` represents an under-invoiced shortfall (not over-invoiced
 *    and not a recharged-only split discrepancy).
 */
export function deduplicateProactiveJobAlerts_(alerts = []) {
  const completedRevenueKeys = new Set();
  const retainerInvoiceKeys = new Set();
  for (const a of alerts || []) {
    if (!a || !a.stableJobKey) continue;
    const key = `${String(a.clientName || "").trim().toLowerCase()}:::${a.stableJobKey}`;
    if (a.alertType === "uninvoiced_revenue") completedRevenueKeys.add(key);
    else if (a.alertType === "retainer_invoice") retainerInvoiceKeys.add(key);
  }
  if (completedRevenueKeys.size === 0 && retainerInvoiceKeys.size === 0) return alerts || [];
  return (alerts || []).filter((a) => {
    if (!a || !a.stableJobKey) return true;
    const key = `${String(a.clientName || "").trim().toLowerCase()}:::${a.stableJobKey}`;
    if (a.alertType === "uninvoiced_new_job") {
      return !completedRevenueKeys.has(key) && !retainerInvoiceKeys.has(key);
    }
    if (!completedRevenueKeys.has(key)) return true;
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

/**
 * Collects active job keys and normalized subjects for `uninvoiced_revenue` and
 * `retainer_invoice` rows so legacy `alert_memory` sweeps auto-resolve
 * superseded `uninvoiced_new_job` rows in lockstep with `pulse_alerts`.
 * @param {{ memoryRows?: any[], sweepItems?: any[], proactiveSubjMatcher?: any }} [options]
 */
export function collectSupersedingUninvoicedJobKeys({ memoryRows = [], sweepItems = [], proactiveSubjMatcher = null } = {}) {
  const revenueJobKeys = new Set();
  const retainerJobKeys = new Set();
  const activeStatuses = new Set(["cached", "task", "accepted", "pending_automation"]);
  const addKey = (targetSet, clientName, jobKey, subject) => {
    if (jobKey) targetSet.add(`${clientName}:::${jobKey}`);
    const subj = proactiveSubjMatcher ? proactiveSubjMatcher.normalizeJobSubject(subject) : "";
    if (subj) targetSet.add(`${clientName}:::subj:${subj}`);
  };
  for (const r of memoryRows || []) {
    if (!r || !activeStatuses.has(r.status)) continue;
    if (r.alertType !== "uninvoiced_revenue" && r.alertType !== "retainer_invoice") continue;
    try {
      const snap = JSON.parse(r.dataSnapshot || "{}");
      const jobKey = snap.stableJobKey || snap.metadata?.stableJobKey;
      const rawSubj = proactiveSubjMatcher ? proactiveSubjMatcher.getMemoryRowSubject(r, snap) : "";
      addKey(r.alertType === "retainer_invoice" ? retainerJobKeys : revenueJobKeys, r.clientName, jobKey, rawSubj);
    } catch (_) { }
  }
  for (const item of sweepItems || []) {
    if (!item) continue;
    if (item.alertType !== "uninvoiced_revenue" && item.alertType !== "retainer_invoice") continue;
    const targetSet = item.alertType === "retainer_invoice" ? retainerJobKeys : revenueJobKeys;
    for (const a of item.alerts || []) {
      const jobKey = a.stableJobKey || a.metadata?.stableJobKey;
      const rawSubj = proactiveSubjMatcher ? proactiveSubjMatcher.getAlertSubject(item.clientName, item.alertType, a) : "";
      addKey(targetSet, item.clientName, jobKey, rawSubj);
    }
  }
  return { revenueJobKeys, retainerJobKeys };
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
    const lineItemsIndex = buildAccountingInvoiceLineItemsIndex_(sharedData);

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
        const priorSentInvoices = unsentSendDate
          ? sentInvoices.filter((d) => d.getTime() < unsentSendDate.getTime())
          : sentInvoices;
        const lastRealSent = priorSentInvoices.length > 0 ? priorSentInvoices[priorSentInvoices.length - 1] : null;
        const possibleMatch1 = await findPossibleRetainerInvoice_(masterSheetId, clientSheetId, clientNameRow, unsentSendDate, sharedData, sheets, r);
        let detail1 = `${clientNameRow} - ${jobName}: invoice was scheduled for ${fmtDate(unsentSendDate)} but has no reference number - it may not have been sent yet.`;
        const matchInfo1 = classifyPossibleRetainerInvoiceMatch({
          possibleMatch: possibleMatch1,
          expectedPeriodAmount: expectedPeriodAmount,
          rawLineItems: possibleMatch1 ? lookupAccountingInvoiceLineItems_({ invoiceRef: possibleMatch1.invoiceNo }, clientNameRow, lineItemsIndex) : null,
        });
        detail1 += buildPossibleRetainerMatchDetailText({ possibleMatch: possibleMatch1, classification: matchInfo1, clientNameRow, expectedLabel: "retainer amount", includeChangedHint: true });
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
          possibleMatchCase: matchInfo1.possibleMatchCase,
          ...(matchInfo1.retainerFeeAmount ? { possibleMatchRetainerFeeAmount: String(matchInfo1.retainerFeeAmount) } : {}),
          ...(matchInfo1.adjustmentAmount ? { possibleMatchAdjustmentAmount: String(matchInfo1.adjustmentAmount) } : {}),
          ...(matchInfo1.adjustmentSummary ? { possibleMatchAdjustmentSummary: matchInfo1.adjustmentSummary } : {}),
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
        const matchInfo2 = classifyPossibleRetainerInvoiceMatch({
          possibleMatch: possibleMatch2,
          expectedPeriodAmount: expectedPeriodAmount,
          rawLineItems: possibleMatch2 ? lookupAccountingInvoiceLineItems_({ invoiceRef: possibleMatch2.invoiceNo }, clientNameRow, lineItemsIndex) : null,
        });
        detail2 += buildPossibleRetainerMatchDetailText({ possibleMatch: possibleMatch2, classification: matchInfo2, clientNameRow, expectedLabel: "retainer amount", includeChangedHint: true });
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
          possibleMatchCase: matchInfo2.possibleMatchCase,
          ...(matchInfo2.retainerFeeAmount ? { possibleMatchRetainerFeeAmount: String(matchInfo2.retainerFeeAmount) } : {}),
          ...(matchInfo2.adjustmentAmount ? { possibleMatchAdjustmentAmount: String(matchInfo2.adjustmentAmount) } : {}),
          ...(matchInfo2.adjustmentSummary ? { possibleMatchAdjustmentSummary: matchInfo2.adjustmentSummary } : {}),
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
        const matchInfoVar = classifyPossibleRetainerInvoiceMatch({
          possibleMatch,
          expectedPeriodAmount: monthlyRevenue,
          rawLineItems: possibleMatch ? lookupAccountingInvoiceLineItems_({ invoiceRef: possibleMatch.invoiceNo }, clientNameRow, lineItemsIndex) : null,
        });
        detail += buildPossibleRetainerMatchDetailText({ possibleMatch, classification: matchInfoVar, clientNameRow, expectedLabel: "amount", includeChangedHint: false });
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
          possibleMatchCase: matchInfoVar.possibleMatchCase,
          ...(matchInfoVar.retainerFeeAmount ? { possibleMatchRetainerFeeAmount: String(matchInfoVar.retainerFeeAmount) } : {}),
          ...(matchInfoVar.adjustmentAmount ? { possibleMatchAdjustmentAmount: String(matchInfoVar.adjustmentAmount) } : {}),
          ...(matchInfoVar.adjustmentSummary ? { possibleMatchAdjustmentSummary: matchInfoVar.adjustmentSummary } : {}),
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

export async function checkCrmOverrides_(clientName, masterSheetId, { clientId = null, crmTool = "", nowDate = new Date(), relBundle = null } = {}) {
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
            discrepancyFirstSeenAt: ov.discrepancyFirstSeenAt || "",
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
            discrepancyFirstSeenAt: stageOv.discrepancyFirstSeenAt || "",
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
    if (out.stale.length > 0) {
      await enrichStaleCrmOverrideAlerts({ clientId: effClientId, staleAlerts: out.stale, overridesMap, relBundle });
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
              primaryInvoiceDescription,
              recognizedSpreadPeriodLabel,
              isExactRetainerMultiple,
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
              const recognizedMonthlyRevenue = recSnap.recognizedSpreadMonths > 0
                ? (Math.round((parseFloat(String(recSnap.recognisedRevenue || 0)) / recSnap.recognizedSpreadMonths) * 100) / 100).toFixed(2)
                : recSnap.recognisedRevenue;
              const primaryInvSendDate = primaryInv?.sendDateRaw ? toSheetDateFormat(primaryInv.sendDateRaw) : "";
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
                jobType: "Retainer", isRetainer: true, isFixedRetainerPeriod: true, ...recSnap,
                baseMonthlyFee: feeBudget.toFixed(2),
                recognizedMonthlyRevenue,
                recognizedSpreadPeriodLabel: recognizedSpreadPeriodLabel || "",
                isExactRetainerMultiple: Boolean(isExactRetainerMultiple),
                periodIndex: ci, rowOffset: ci + 1, periodYm, periodLabel,
                ...(isMixed ? { mixedRetainerSplit: mixedLines } : {}),
                primaryInvoiceRef: primaryInv?.invoiceRef || "",
                primaryInvoiceSendDate: primaryInvSendDate,
                primaryInvoiceDescription: primaryInvoiceDescription || "",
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
                  jobType: "Retainer", isRetainer: true, isFixedRetainerPeriod: true, ...recSnap,
                  baseMonthlyFee: feeBudget.toFixed(2),
                  recognizedMonthlyRevenue,
                  recognizedSpreadPeriodLabel: recognizedSpreadPeriodLabel || "",
                  isExactRetainerMultiple: Boolean(isExactRetainerMultiple),
                  periodIndex: ci, rowOffset: ci + 1, periodYm, periodLabel,
                  ...(isMixed ? { mixedRetainerSplit: mixedLines } : {}),
                  primaryInvoiceRef: primaryInv?.invoiceRef || "",
                  primaryInvoiceSendDate: primaryInvSendDate,
                  primaryInvoiceDescription: primaryInvoiceDescription || "",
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
      if (startDate && startDate > today) {
        const skipRows = collectJobRows_(data, r);
        r += Math.max(1, skipRows.length);
        continue;
      }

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

              const childJobUuid = sharedData?.confirmedJobsByRow?.get?.(sheetRow)?.id || null;
              alerts.push({
                alertType: "direct_costs_mismatch",
                ...(childJobUuid ? { jobUuid: childJobUuid } : {}),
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
        const parentJobUuid = sharedData?.confirmedJobsByRow?.get?.(sheetRow)?.id || null;
        alerts.push({
          alertType: "direct_costs_mismatch",
          ...(parentJobUuid ? { jobUuid: parentJobUuid } : {}),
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

export async function checkCreditAdjustedRetainerInvoices_(clientName, masterSheetId, sharedData) {
  if (sharedData?.relationalBundle) {
    const { checkCreditAdjustedRetainerInvoicesFromEntities_ } = await import("./retainerCreditAdjustedInvoiceService.js");
    return checkCreditAdjustedRetainerInvoicesFromEntities_(clientName, sharedData);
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
    const seenKeys = Object.create(null);

    for (let r = 0; r < data.length; r++) {
      const row = data[r];
      const details = String(row[3] || "");
      if (!details.includes(WARNING_FRAGMENT)) continue;

      const timestamp = row[0];
      const tsStr = timestamp instanceof Date ? timestamp.toISOString() : String(timestamp || "");

      for (const line of details.split(/\r?\n/)) {
        const lineMatch = line.match(/unable to trim excess child row(?:\s+(\d+))?\s+for\s+(.+?)\s+due to actuals/i);
        if (!lineMatch) continue;
        const childRowNum = lineMatch[1] ? parseInt(lineMatch[1], 10) : null;
        const clientJobStr = lineMatch[2].trim();
        let endClientStr = "", jobName = "";
        if (clientJobStr.includes(" | ")) {
          endClientStr = clientJobStr.slice(0, clientJobStr.indexOf(" | ")).trim();
          jobName = clientJobStr.slice(clientJobStr.indexOf(" | ") + 3).trim();
        } else { jobName = clientJobStr; }

        const dedupeKey = childRowNum ? `row:${childRowNum}` : `job:${endClientStr.toLowerCase()}|${(jobName || clientJobStr).toLowerCase()}`;
        if (seenKeys[dedupeKey]) continue;
        seenKeys[dedupeKey] = true;

        const rowPart = childRowNum ? `|row${childRowNum}` : "";
        alerts.push({
          alertType: "retainer_shrink_blocked",
          alertKey: `retainer_shrink_blocked|${clientName}|${endClientStr || "unknown"}|${jobName || clientJobStr}${rowPart}${tsStr ? `|${tsStr}` : ""}`,
          legacyAlertKey: `retainer_shrink_blocked|${clientName}|${endClientStr || "unknown"}|${jobName || clientJobStr}${rowPart}`,
          heading: "Retainer billing entry blocked from trimming - manual review needed",
          detail: `Retainer contract shrunk but the system was unable to automatically trim a scheduled retainer billing entry because it contains actuals (expenses or invoices already recorded).\nJob: ${clientJobStr || clientName}.\nThis entry falls outside the new contract period and cannot be removed automatically.\nAction required: manually review this entry in confirmed jobs and decide whether to keep, adjust, or remove it.\nFirst detected: ${tsStr ? tsStr.slice(0, 10) : "(unknown date)"}.`,
          jobName, endClientName: endClientStr, childRowNum, clientJobStr, timestamp: tsStr,
          ...(childRowNum ? { confirmedRow: childRowNum } : {}),
        });
      }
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
  if (noHash) {
    set.add(noHash);
    if (/^\d+$/.test(noHash)) {
      const noZeros = noHash.replace(/^0+(?=\d)/, "");
      if (noZeros) set.add(noZeros);
    }
  }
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
    const noHash = low.replace(/^#/, "");
    if (activeAccountingInvRefs.has(low) || activeAccountingInvRefs.has(noHash)) return false;
    const sufM = /^(.+)-([1-9]\d?)$/.exec(noHash);
    if (sufM) {
      const base = sufM[1];
      const baseNoZeros = /^\d+$/.test(base) ? base.replace(/^0+(?=\d)/, "") : "";
      if (activeAccountingInvRefs.has(base) || (baseNoZeros && activeAccountingInvRefs.has(baseNoZeros))) {
        return false;
      }
    }
    return true;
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

    const tki = await loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null);
    const f1Format = String(cfg?.inv_app_list_meta?.headerRows?.[0]?.[5] || "Full").trim();
    const dispRule = String(tki?.automation_config?.invoiceNumberFormatting || "").trim();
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
        if (dispRule && dispRule.toLowerCase() !== "full") {
          addActiveInvRefToSet_(refs, formatInvoiceRefForDisplay(row?.invoice_number, dispRule));
        }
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

export { detectPLSectionForAccount } from "./plQuarantineService.js";
export {
  checkAutoLogErrors_,
  checkAutoLogInfiniteLoops_,
  checkPartPaidBalances_,
  checkQuarantinedPLCategories_,
  checkRetroactiveOutgoingsChanges_,
  checkSalaryForecastInActualMonth_,
  checkStaleUnreconGapExpenses_,
  computeAdjustedUninvoicedRevenueValues_,
  computeOutgoingsPLRowValues_,
  ensureCategoryInOutgoings_,
  handleAdjustUninvoicedRevenue,
  handleClassifyPLCategory,
  handleResolveSalaryForecastMismatch,
  handleUpdatePartPaidDate,
  isAutoLogTimestampNewer_,
  parseAutoLogTimestampMs_,
  pushCategoryPLAmountsToOutgoings_,
} from "./proactiveOutgoingsAndPartPaidChecks.js";

export {
  checkAccountingCrossCheckDrift_,
  checkClosedMonthDateChanges_,
  checkExternalSheetSyncErrors_,
  checkFixedDepreciationActuals_,
  checkPayableCommissionsOnClientPayment_,
  checkPendingYeJournals_,
  checkStaleCashReconCarryovers_,
  checkSubZeroCashDips_,
  checkTaxPotShortfalls_,
  checkUnallocatedCreditNotes_,
  checkUnconfiguredInitialTaxPlaceholders_,
  checkUnlinkedCommissionPayees_,
  computeQuickProactiveJobAdjustment_,
  evaluateSubZeroCashDipFromModels,
  evaluateTaxPotShortfallAlert,
  handleQuickAdjustOutgoingsGap,
  handleQuickAdjustProactiveJob,
  handleRevalidateProactiveAlert,
} from "./proactiveAdvisoryAndActionChecks.js";
