// Split module from utils/helpers.js — verbatim extraction (no logic changes).

import { NO_END_DATE_SHEET_VALUE, NO_END_DATE_DISPLAY_LABEL, isNoEndDateSentinel } from "./noEndDateHelpers.js";
export { NO_END_DATE_SHEET_VALUE, NO_END_DATE_DISPLAY_LABEL, isNoEndDateSentinel };
import { redactBelowOperatingProfitForRestrictedUser } from "./corpTaxCalcHelper.js";
import { ADMIN_ONLY_FLAG_KEYS, MAX_VALID_DATE_YEAR, MIN_VALID_DATE_YEAR, PROACTIVE_TYPE_LABELS, buildValidatedDate_, filterAnalysisResultsForAlert, getFlagName, isCrmDeal, isPlaceholderExpense, isPlaceholderInvoice, isRetiredAlertType, isValidDateInputValue, parseDirectCostsMismatchDetail, parseInfoAlertDetail, parseRevenueMismatchDetail, parseStaleExpenseDetail, parseUnreceivedExpensesDetail, resolveInfoAlertClientJob, sanitizeFormulaInput, sanitizeSpreadsheetTerms, stripRowInfo, stripSheetTextEscape } from "./helpers.js";

export function validateDateRange(startVal, endVal, { allowNoEndDate = false, requireStart = false, requireEnd = false } = {}) {
  const startEmpty = startVal === undefined || startVal === null || String(startVal).trim() === "";
  const endIsSentinel = isNoEndDateSentinel(endVal);
  const endEmpty = endVal === undefined || endVal === null || String(endVal).trim() === "";

  if (requireStart && startEmpty) {
    return { valid: false, error: "Please enter a valid start date." };
  }
  if (!startEmpty && !isValidDateInputValue(startVal, { allowEmpty: false })) {
    return { valid: false, error: "Please enter a valid start date." };
  }

  if (!allowNoEndDate && !endIsSentinel) {
    if (requireEnd && endEmpty) {
      return { valid: false, error: "Please enter a valid end date." };
    }
    if (!endEmpty && !isValidDateInputValue(endVal, { allowEmpty: false })) {
      return { valid: false, error: "Please enter a valid end date." };
    }
  }

  if (!startEmpty && !endEmpty && !allowNoEndDate && !endIsSentinel) {
    const startDate = parseSheetDate(startVal);
    const endDate = parseSheetDate(endVal);
    if (startDate && endDate && endDate.getTime() < startDate.getTime()) {
      return { valid: false, error: "End date cannot be earlier than start date." };
    }
  }

  return { valid: true };
}

/**
 * Parses any date format (ISO YYYY-MM-DD, d-Mmm-yy, DD/MM/YYYY, etc.) into a Date object.
 */
export function parseSheetDate(dStr) {
  if (dStr === null || dStr === undefined || dStr === "") return null;
  if (dStr instanceof Date) {
    if (isNaN(dStr.getTime())) return null;
    const yr = dStr.getFullYear();
    return yr >= MIN_VALID_DATE_YEAR && yr <= MAX_VALID_DATE_YEAR ? dStr : null;
  }

  // 0. Google Sheets / Excel numeric serial date (e.g. 46326 for 31-Oct-2026)
  if (typeof dStr === "number" && Number.isFinite(dStr) && dStr > 20000 && dStr < 90000) {
    const utc = new Date(Math.round((dStr - 25569) * 86400 * 1000));
    return buildValidatedDate_(utc.getUTCFullYear(), utc.getUTCMonth(), utc.getUTCDate());
  }

  const s = String(dStr).trim();
  if (!s || s === "-" || s === "(blank)") return null;

  if (/^\d{5}(?:\.\d+)?$/.test(s)) {
    const num = parseFloat(s);
    if (num > 20000 && num < 90000) {
      const utc = new Date(Math.round((num - 25569) * 86400 * 1000));
      return buildValidatedDate_(utc.getUTCFullYear(), utc.getUTCMonth(), utc.getUTCDate());
    }
  }

  const months = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };

  // 1. ISO format: YYYY-MM-DD (optionally with timestamp e.g. 2026-11-05T00:00:00.000Z)
  const isoMatch = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T\s]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?$/);
  if (isoMatch) {
    const yr = parseInt(isoMatch[1], 10);
    const mIdx = parseInt(isoMatch[2], 10) - 1;
    const day = parseInt(isoMatch[3], 10);
    return buildValidatedDate_(yr, mIdx, day);
  }

  // 1b. Xero JSON date format: /Date(1763164800000+0000)/
  const xeroMatch = s.match(/^\/Date\((-?\d+)(?:[+-]\d{4})?\)\/$/);
  if (xeroMatch) {
    const ms = parseInt(xeroMatch[1], 10);
    if (Number.isFinite(ms)) {
      const utc = new Date(ms);
      if (!isNaN(utc.getTime())) {
        return buildValidatedDate_(utc.getUTCFullYear(), utc.getUTCMonth(), utc.getUTCDate());
      }
    }
  }

  // 2. DD-Mon-YY or DD-Mon-YYYY (e.g. 15-Oct-26 or 1-Jan-2025)
  const m = s.match(/^(\d{1,2})-([A-Za-z]{3})-(\d{2,4})$/);
  if (m) {
    const mIdx = months[m[2].toLowerCase()];
    if (mIdx !== undefined) {
      let yr = parseInt(m[3], 10);
      if (yr < 100) yr += (yr <= 69 ? 2000 : 1900);
      else if (m[3].length !== 4) return null;
      return buildValidatedDate_(yr, mIdx, parseInt(m[1], 10));
    }
  }

  // 3. Mon-YY or Mon-YYYY
  const myMatch = s.match(/^([A-Za-z]{3})[-/\s](\d{2,4})$/);
  if (myMatch) {
    const mIdx = months[myMatch[1].toLowerCase()];
    if (mIdx !== undefined) {
      let yr = parseInt(myMatch[2], 10);
      if (yr < 100) yr += (yr <= 69 ? 2000 : 1900);
      else if (myMatch[2].length !== 4) return null;
      return buildValidatedDate_(yr, mIdx, 1);
    }
  }

  // 4. DD/MM/YYYY, DD-MM-YYYY, or DD.MM.YYYY
  const slashMatch = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})$/);
  if (slashMatch) {
    let yr = parseInt(slashMatch[3], 10);
    if (yr < 100) yr += (yr <= 69 ? 2000 : 1900);
    else if (slashMatch[3].length !== 4) return null;
    return buildValidatedDate_(yr, parseInt(slashMatch[2], 10) - 1, parseInt(slashMatch[1], 10));
  }

  // Prevent pure integer strings from being parsed by V8 as a year (e.g. new Date("46326") -> 1-Jan-46326)
  if (/^\d+$/.test(s)) return null;

  const d = new Date(s);
  if (isNaN(d.getTime())) return null;
  const yr = d.getFullYear();
  return yr >= MIN_VALID_DATE_YEAR && yr <= MAX_VALID_DATE_YEAR ? d : null;
}

/**
 * Converts any date representation to ISO "YYYY-MM-DD" for calendar inputs.
 */
export function toInputDateFormat(dStr) {
  if (!dStr) return "";
  const d = parseSheetDate(dStr);
  if (!d) return "";
  const y = d.getFullYear();
  if (y < MIN_VALID_DATE_YEAR || y > MAX_VALID_DATE_YEAR) return "";
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${String(y).padStart(4, "0")}-${m}-${day}`;
}

/**
 * Converts any date representation to "d-Mmm-yy" (e.g. "1-Jan-25", "15-Oct-26").
 */
export function toSheetDateFormat(dStr) {
  if (!dStr) return "";
  const d = parseSheetDate(dStr);
  if (!d) {
    const raw = String(dStr).trim();
    return sanitizeFormulaInput(raw);
  }
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const day = d.getDate();
  const mmm = months[d.getMonth()];
  const yy = String(d.getFullYear()).slice(-2);
  return `${day}-${mmm}-${yy}`;
}

/**
 * Calculates payment date given a base date string and number of days to pay.
 * Returns formatted date as "d-Mmm-yy" (e.g. "24-Nov-26") or null if invalid.
 */
export function calculatePaymentDate(baseDateStr, daysToPay) {
  if (!baseDateStr && baseDateStr !== 0) return null;
  const d = parseSheetDate(baseDateStr);
  if (!d || isNaN(d.getTime())) return null;
  const days = parseInt(daysToPay, 10);
  if (isNaN(days)) return null;
  const target = new Date(d.getTime());
  target.setDate(target.getDate() + days);
  return toSheetDateFormat(target);
}

/**
 * Generates an incremented job name for duplicated jobs.
 * E.g.:
 * - "Website Redesign" -> "Website Redesign 2"
 * - "Website Redesign 2" -> "Website Redesign 3"
 * - "Website Redesign (2)" -> "Website Redesign 3"
 */
export function generateDuplicateJobName(jobName) {
  const trimmed = (jobName || "").trim();
  if (!trimmed) return "New job 2";

  // Check if ends with a space and a number: e.g. "Acme Project 2" -> "Acme Project 3"
  const spaceNumMatch = trimmed.match(/^(.*?)\s+(\d+)$/);
  if (spaceNumMatch) {
    const prefix = spaceNumMatch[1];
    const num = parseInt(spaceNumMatch[2], 10);
    return `${prefix} ${num + 1}`;
  }

  // Check if ends with "(number)": e.g. "Acme Project (2)" -> "Acme Project 3"
  const parenNumMatch = trimmed.match(/^(.*?)\s*\((\d+)\)$/);
  if (parenNumMatch) {
    const prefix = parenNumMatch[1];
    const num = parseInt(parenNumMatch[2], 10);
    return `${prefix} ${num + 1}`;
  }

  return `${trimmed} 2`;
}

/**
 * Generates a renewal job name with "(Mmm yyyy-)" appended or replacing an existing date appendage.
 * E.g.:
 * - "SEO Retainer (Jan 2025-)" -> "SEO Retainer (Jan 2026-)"
 * - "SEO Retainer (Jan 25-)" -> "SEO Retainer (Jan 2026-)"
 * - "SEO Retainer (Jan 25-Dec 25)" -> "SEO Retainer (Jan 2026-)"
 * - "SEO Retainer" -> "SEO Retainer (Jan 2026-)"
 */
export function generateRenewalJobName(jobName, renewalStartDate) {
  const baseName = (jobName || "").trim() || "Retainer";
  const d = renewalStartDate instanceof Date ? renewalStartDate : parseSheetDate(renewalStartDate);
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const mmm = d && !isNaN(d.getTime()) ? months[d.getMonth()] : months[new Date().getMonth()];
  const yyyy = d && !isNaN(d.getTime()) ? d.getFullYear() : new Date().getFullYear();
  const renewalTag = `(${mmm} ${yyyy}-)`;

  // Match existing date appendages:
  // e.g. (Jan 2025-), (Jan 25-), (Jan 25 - Dec 25), (Jan 25-Dec 25), (Jan 2025 - Dec 2025), (January 2025-), (Jan 2025 to Dec 2025)
  const dateAppendageRegex = /\s*\((?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*[-/\s]*\d{2,4}(?:[-/\s]*(?:to|-|–)?[-/\s]*(?:(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*[-/\s]*\d{2,4})?)?[-/\s]*\)\s*$/i;

  if (dateAppendageRegex.test(baseName)) {
    return baseName.replace(dateAppendageRegex, ` ${renewalTag}`);
  }
  return `${baseName} ${renewalTag}`;
}

/**
 * Calculates start and end dates for a pipeline contract renewal.
 * - Start date: The day after the origin job ends.
 * - End date: Based on the duration of the origin job.
 * Returns null if origin has no end date or is a sentinel value.
 */
export function calculateRenewalDates(startDateStr, endDateStr) {
  if (!endDateStr || isNoEndDateSentinel(endDateStr)) {
    return null;
  }
  const dEnd = parseSheetDate(endDateStr);
  if (!dEnd || isNaN(dEnd.getTime())) return null;

  // Start date of renewal is the day after the origin job ends
  const renewalStartDate = new Date(dEnd.getFullYear(), dEnd.getMonth(), dEnd.getDate() + 1);

  // Calculate duration of the origin job
  let durationMonths = 12;
  const dStart = parseSheetDate(startDateStr);
  if (dStart && !isNaN(dStart.getTime()) && dEnd >= dStart) {
    const yearDiff = dEnd.getFullYear() - dStart.getFullYear();
    const monthDiff = dEnd.getMonth() - dStart.getMonth();
    const dayDiff = dEnd.getDate() - dStart.getDate();
    const rawMonths = yearDiff * 12 + monthDiff + (dayDiff >= 20 ? 1 : 0);
    if (rawMonths > 0) {
      durationMonths = rawMonths;
    }
  }

  // End date is renewalStartDate + durationMonths - 1 day
  const targetMonth = renewalStartDate.getMonth() + durationMonths;
  const targetYear = renewalStartDate.getFullYear() + Math.floor(targetMonth / 12);
  const normalizedMonth = ((targetMonth % 12) + 12) % 12;
  const maxDays = new Date(targetYear, normalizedMonth + 1, 0).getDate();
  const nextStart = new Date(targetYear, normalizedMonth, Math.min(renewalStartDate.getDate(), maxDays));
  const renewalEndDate = new Date(nextStart.getFullYear(), nextStart.getMonth(), nextStart.getDate() - 1);

  return {
    startDateISO: toInputDateFormat(renewalStartDate),
    endDateISO: toInputDateFormat(renewalEndDate),
    startDateSheet: toSheetDateFormat(renewalStartDate),
    endDateSheet: toSheetDateFormat(renewalEndDate),
    durationMonths,
    renewalStartDate,
    renewalEndDate,
  };
}

/**
 * Validates and normalizes inherited placeholder forecasting settings passed from
 * Duplicate / Add renewal flows into job creation APIs.
 */
export function sanitizeInheritedPlaceholderDefaults(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const out = {};

  const vatNorm = String(raw.directCostVat ?? "").trim().toLowerCase();
  if (vatNorm === "yes") out.directCostVat = "Yes";
  else if (vatNorm === "no") out.directCostVat = "No";

  const parseClampedInt = (val, min, max) => {
    if (val === null || val === undefined || val === "") return null;
    const n = parseInt(String(val).trim(), 10);
    if (!Number.isFinite(n) || n < min || n > max) return null;
    return n;
  };

  const invSendDay = parseClampedInt(raw.invoiceSendDay, 1, 31);
  if (invSendDay !== null) out.invoiceSendDay = invSendDay;

  const invDays = parseClampedInt(raw.invoiceDaysToPay, 0, 365);
  if (invDays !== null) out.invoiceDaysToPay = invDays;

  const expRecDay = parseClampedInt(raw.expenseRecDay, 1, 31);
  if (expRecDay !== null) out.expenseRecDay = expRecDay;

  const expDays = parseClampedInt(raw.expenseDaysToPay, 0, 365);
  if (expDays !== null) out.expenseDaysToPay = expDays;

  return Object.keys(out).length > 0 ? out : null;
}

/**
 * Extracts placeholder forecasting defaults (direct cost VAT, invoice/expense day-of-month,
 * and payment terms) from an existing Portal or PMA job so Duplicate / Add renewal
 * preserves the source job's setup.
 */
export function extractCopiedJobPlaceholderDefaults(sourceJob) {
  if (!sourceJob || typeof sourceJob !== "object") return null;

  const rawInvs = [];
  const rawExps = [];

  if (Array.isArray(sourceJob.invoices)) {
    rawInvs.push(...sourceJob.invoices);
  }
  if (Array.isArray(sourceJob.invoiceSlots)) {
    rawInvs.push(...sourceJob.invoiceSlots);
  }
  if (Array.isArray(sourceJob.directExpenses)) {
    rawExps.push(...sourceJob.directExpenses);
  }
  if (Array.isArray(sourceJob.expenseSlots)) {
    rawExps.push(...sourceJob.expenseSlots);
  }
  const collectRowSlots = (rows) => {
    for (const r of rows || []) {
      if (Array.isArray(r?.invoiceSlots)) rawInvs.push(...r.invoiceSlots);
      if (Array.isArray(r?.invoices)) rawInvs.push(...r.invoices);
      if (Array.isArray(r?.expenseSlots)) rawExps.push(...r.expenseSlots);
      if (Array.isArray(r?.directExpenses)) rawExps.push(...r.directExpenses);
    }
  };
  collectRowSlots(sourceJob.rows);
  collectRowSlots(sourceJob.varSeriesMonths);

  const nonEmptyInvs = rawInvs.filter(
    (inv) =>
      inv &&
      ((inv.ref && String(inv.ref).trim() !== "") ||
        (inv.sendDate && String(inv.sendDate).trim() !== "") ||
        (inv.sentDate && String(inv.sentDate).trim() !== "") ||
        (inv.amount !== undefined && inv.amount !== "" && Number(String(inv.amount).replace(/[£$€,\s]/g, "")) > 0))
  );
  // Prefer placeholder invoices (most representative of recurring forecast template), fallback to any
  const orderedInvs = [
    ...nonEmptyInvs.filter((inv) => isPlaceholderInvoice(inv.ref, inv.status)),
    ...nonEmptyInvs.filter((inv) => !isPlaceholderInvoice(inv.ref, inv.status)),
  ];

  let invoiceSendDay = null;
  let invoiceDaysToPay = null;
  for (const inv of orderedInvs) {
    if (invoiceSendDay === null) {
      const sd = parseSheetDate(inv.sendDate || inv.sentDate);
      if (sd instanceof Date && !Number.isNaN(sd.getTime())) {
        invoiceSendDay = sd.getDate();
      }
    }
    if (invoiceDaysToPay === null) {
      const rawDays = inv.days ?? inv.daysToPay;
      if (rawDays !== undefined && rawDays !== null && String(rawDays).trim() !== "") {
        const parsed = parseInt(String(rawDays).replace(/[^\d-]/g, ""), 10);
        if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 365) {
          invoiceDaysToPay = parsed;
        }
      }
    }
    if (invoiceSendDay !== null && invoiceDaysToPay !== null) break;
  }

  const nonEmptyExps = rawExps.filter(
    (exp) =>
      exp &&
      ((exp.appId && String(exp.appId).trim() !== "") ||
        (exp.transactionId && String(exp.transactionId).trim() !== "") ||
        (exp.desc && String(exp.desc).trim() !== "") ||
        (exp.description && String(exp.description).trim() !== "") ||
        (exp.recDate && String(exp.recDate).trim() !== "") ||
        (exp.date && String(exp.date).trim() !== "") ||
        (exp.vat && String(exp.vat).trim() !== "") ||
        (exp.vat_applicable && String(exp.vat_applicable).trim() !== "") ||
        (exp.amount !== undefined && exp.amount !== "" && Number(String(exp.amount).replace(/[£$€,\s]/g, "")) > 0))
  );
  const orderedExps = [
    ...nonEmptyExps.filter((exp) =>
      isPlaceholderExpense(exp.appId || exp.transactionId, exp.desc || exp.description, exp.status)
    ),
    ...nonEmptyExps.filter(
      (exp) => !isPlaceholderExpense(exp.appId || exp.transactionId, exp.desc || exp.description, exp.status)
    ),
  ];

  let directCostVat = "";
  let expenseRecDay = null;
  let expenseDaysToPay = null;
  for (const exp of orderedExps) {
    if (!directCostVat) {
      const v = String(exp.vat ?? exp.vat_applicable ?? "").trim().toLowerCase();
      if (v === "yes") directCostVat = "Yes";
      else if (v === "no") directCostVat = "No";
    }
    if (expenseRecDay === null) {
      const rd = parseSheetDate(exp.recDate || exp.date || exp.received_date);
      if (rd instanceof Date && !Number.isNaN(rd.getTime())) {
        expenseRecDay = rd.getDate();
      }
    }
    if (expenseDaysToPay === null) {
      const rawDays = exp.days ?? exp.daysToPay;
      if (rawDays !== undefined && rawDays !== null && String(rawDays).trim() !== "") {
        const parsed = parseInt(String(rawDays).replace(/[^\d-]/g, ""), 10);
        if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 365) {
          expenseDaysToPay = parsed;
        }
      }
    }
    if (directCostVat && expenseRecDay !== null && expenseDaysToPay !== null) break;
  }

  return sanitizeInheritedPlaceholderDefaults({
    directCostVat,
    invoiceSendDay,
    invoiceDaysToPay,
    expenseRecDay,
    expenseDaysToPay,
  });
}

/**
 * Formats a human-readable recurrence summary for a Pipeline fixed retainer.
 * E.g. "Repeats monthly from Jun 27 to Sep 27 (4 months) · weighted by 75% likelihood".
 */
export function buildPipelineRetainerRecurrenceLabel({ startDate = undefined, endDate = undefined, noEndDate = undefined, likelihood = undefined } = {}) {
  const dStart = parseSheetDate(startDate);
  if (!(dStart instanceof Date) || Number.isNaN(dStart.getTime())) {
    return "Repeats monthly across the contract dates";
  }
  const monthsShort = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const fmtMmmYy = (d) => `${monthsShort[d.getMonth()]} ${String(d.getFullYear()).slice(-2)}`;

  const startLabel = fmtMmmYy(dStart);
  const isOngoing = Boolean(noEndDate || !endDate || isNoEndDateSentinel(endDate));
  const dEnd = !isOngoing ? parseSheetDate(endDate) : null;

  let baseText;
  if (isOngoing || !(dEnd instanceof Date) || Number.isNaN(dEnd.getTime())) {
    baseText = `Repeats monthly from ${startLabel} (ongoing)`;
  } else {
    const endLabel = fmtMmmYy(dEnd);
    const monthsCount = Math.max(1, computeInclusiveRetainerMonths(dStart, dEnd));
    baseText = `Repeats monthly from ${startLabel} to ${endLabel} (${monthsCount} ${monthsCount === 1 ? "month" : "months"})`;
  }

  const likStr = formatLikelihood(likelihood);
  const likNum = parseFloat(String(likStr || "").replace(/[%\s]/g, ""));
  if (likStr && Number.isFinite(likNum) && likNum >= 0 && likNum < 100) {
    return `${baseText} · weighted by ${likStr} likelihood`;
  }
  return baseText;
}

/**
 * Extracts target job or outgoings expense information for supported alert types:
 * - expenseUnreconGaps
 * - invoiceStaleUnsentChanges
 * - crmCopiedConfChecked
 * - uninvoiced_new_job
 * - uninvoiced_revenue
 * - unreceived_expenses
 * - revenue_mismatch
 * - direct_costs_mismatch
 * - stale_unrecon_gap
 */
function getAlertJobTargetInternal_(alertOrNa, isInfo = false, clientInfo = null) {
  if (!alertOrNa) return null;

  const m = alertOrNa.metadata || {};
  const cName = alertOrNa.clientName || clientInfo?.clientName || m.clientName || "";
  const cSheetId =
    alertOrNa.clientSheetId ||
    clientInfo?.clientSheetId ||
    clientInfo?.sheetId ||
    (alertOrNa.clientId && alertOrNa.clientId !== clientInfo?.masterSheetId ? alertOrNa.clientId : null) ||
    null;
  const effectiveClient = clientInfo
    ? { ...clientInfo, clientSheetId: cSheetId || clientInfo.clientSheetId }
    : (cName ? { clientName: cName, clientSheetId: cSheetId } : null);

  if (isInfo) {
    const flagType = alertOrNa.flagType;
    if (
      flagType !== "expenseUnreconGaps" &&
      flagType !== "invoiceStaleUnsentChanges" &&
      flagType !== "crmCopiedConfChecked"
    ) {
      return null;
    }
    const parsed = parseInfoAlertDetail(flagType, alertOrNa.flagDetail);

    if (flagType === "crmCopiedConfChecked") {
      const primaryResult =
        filterAnalysisResultsForAlert(alertOrNa.analysisResult?.results, alertOrNa.flagDetail)?.[0] || null;
      const confirmedRow = parsed?.confirmedRow || primaryResult?.confirmedRow || null;
      const pipelineRow = parsed?.pipelineRow || primaryResult?.pipelineRow || null;
      const { client: endClientName, job: jobName } = resolveInfoAlertClientJob(parsed, primaryResult);
      const projectCode = parsed?.projectCode || primaryResult?.projectCode || "";

      if (!confirmedRow && !pipelineRow && !jobName && !endClientName && !projectCode) {
        return null;
      }

      const usePipelineFallback = Boolean(!confirmedRow && !jobName && !projectCode && pipelineRow);
      return {
        isOutgoings: false,
        client: effectiveClient,
        clientName: cName,
        clientSheetId: cSheetId,
        rowNum: usePipelineFallback ? pipelineRow : (confirmedRow || null),
        tabName: usePipelineFallback ? "Pipeline" : "Confirmed",
        jobName,
        endClientName,
        projectCode,
      };
    }

    if (!parsed) return null;

    if (flagType === "expenseUnreconGaps" && (parsed.tab === "Outgoings" || (!parsed.tab && (parsed.contractor || parsed.outgoingsRow)))) {
      return {
        isOutgoings: true,
        client: effectiveClient,
        clientName: cName,
        clientSheetId: cSheetId,
        contractor: parsed.contractor,
        month: parsed.month,
        rowNum: parsed.rowNum || parsed.outgoingsRow,
        amount: parsed.amount,
        recDate: parsed.recDate,
        payDate: parsed.payDate,
        changes: parsed.changes,
        rawText: parsed.rawText,
        appId: parsed.appId || "UNRECON-GAP"
      };
    }

    return {
      isOutgoings: false,
      client: effectiveClient,
      clientName: cName,
      clientSheetId: cSheetId,
      rowNum: parsed.confirmedRow || parsed.rowNum,
      tabName: "Confirmed",
      jobName: parsed.job,
      endClientName: parsed.client,
      projectCode: parsed.projectCode
    };
  }

  // Proactive alert
  const alertType = alertOrNa.alertType;

  if (alertType === "stale_unrecon_gap") {
    const parsedFromDetail = alertOrNa.detail ? parseStaleExpenseDetail(alertOrNa.detail) : null;
    return {
      isOutgoings: true,
      client: effectiveClient,
      clientName: cName,
      clientSheetId: cSheetId,
      contractor: m.contractor || alertOrNa.contractor || parsedFromDetail?.contractor,
      cellCoord: m.cellCoord || alertOrNa.cellCoord,
      month: m.month || alertOrNa.month || parsedFromDetail?.month,
      amount: m.amount || alertOrNa.amount || parsedFromDetail?.amount,
      recDate: m.recDate || alertOrNa.recDate || parsedFromDetail?.recDate,
      payDate: m.payDate || alertOrNa.payDate || parsedFromDetail?.payDate,
      weeksAgo: m.weeksAgo || alertOrNa.weeksAgo,
      appId: m.appId || alertOrNa.appId || "UNRECON-GAP",
      description: m.description || alertOrNa.description,
      rowNum: m.rowNum || alertOrNa.rowNum || parsedFromDetail?.rowNum
    };
  }

  if (alertType === "retainer_invoice" || alertType === "retainer_credit_adjusted_invoice" || alertType === "retainer_shrink_blocked" || alertType === "retainer_schedule_anomaly" || alertType === "sheet_bridge_retainer_edit" || alertType === "duplicate_confirmed_job") {
    const rowNum = m.confirmedRow || alertOrNa.confirmedRow || (alertOrNa.detail && alertOrNa.detail.match(/Row\s*(\d+)/i)?.[1]);
    return {
      isOutgoings: false,
      client: effectiveClient,
      clientName: cName,
      clientSheetId: cSheetId,
      rowNum,
      tabName: "Confirmed",
      jobName: m.jobName || alertOrNa.jobName,
      endClientName: m.endClientName || alertOrNa.endClientName,
      projectCode: m.projectCode || alertOrNa.projectCode
    };
  }

  if (alertType === "uninvoiced_new_job" || alertType === "uninvoiced_revenue" || alertType === "closed_month_date_change") {
    const rowNum = m.confirmedRow || alertOrNa.confirmedRow || (alertOrNa.detail && alertOrNa.detail.match(/Row\s*(\d+)/i)?.[1]);
    return {
      isOutgoings: false,
      client: effectiveClient,
      clientName: cName,
      clientSheetId: cSheetId,
      rowNum,
      tabName: "Confirmed",
      jobName: m.jobName || alertOrNa.jobName,
      endClientName: m.endClientName || alertOrNa.endClientName,
      projectCode: m.projectCode || alertOrNa.projectCode
    };
  }

  if (alertType === "unreceived_expenses") {
    const parsed = (!m.directCosts && !alertOrNa.directCosts && alertOrNa.detail) ? parseUnreceivedExpensesDetail(alertOrNa.detail) : {};
    const rowNum = m.confirmedRow || alertOrNa.confirmedRow || parsed.confirmedRow || (alertOrNa.detail && alertOrNa.detail.match(/Row\s*(\d+)/i)?.[1]);
    return {
      isOutgoings: false,
      client: effectiveClient,
      clientName: cName,
      clientSheetId: cSheetId,
      rowNum,
      tabName: "Confirmed",
      jobName: m.jobName || alertOrNa.jobName || parsed.jobName,
      endClientName: m.endClientName || alertOrNa.endClientName || parsed.endClientName,
      projectCode: m.projectCode || alertOrNa.projectCode || parsed.projectCode
    };
  }

  if (alertType === "revenue_mismatch") {
    const parsed = (!m.revenue && !alertOrNa.revenue && alertOrNa.detail) ? parseRevenueMismatchDetail(alertOrNa.detail) : {};
    const rowNum = m.confirmedRow || alertOrNa.confirmedRow || parsed.confirmedRow || (alertOrNa.detail && alertOrNa.detail.match(/Row\s*(\d+)/i)?.[1]);
    return {
      isOutgoings: false,
      client: effectiveClient,
      clientName: cName,
      clientSheetId: cSheetId,
      rowNum,
      tabName: "Confirmed",
      jobName: m.jobName || alertOrNa.jobName || parsed.jobName,
      endClientName: m.endClientName || alertOrNa.endClientName || parsed.endClientName,
      projectCode: m.projectCode || alertOrNa.projectCode || parsed.projectCode
    };
  }

  if (alertType === "direct_costs_mismatch") {
    const parsed = (!m.directCosts && !alertOrNa.directCosts && alertOrNa.detail) ? parseDirectCostsMismatchDetail(alertOrNa.detail) : {};
    const tabName = m.tab || alertOrNa.tab || parsed.tab || (alertOrNa.detail && /Pipeline\s+(?:tab|jobs)/i.test(alertOrNa.detail) ? "Pipeline" : "Confirmed");
    const rowNum = m.confirmedRow || alertOrNa.confirmedRow || alertOrNa.sheetRow || parsed.rowNum || (alertOrNa.detail && alertOrNa.detail.match(/Row\s*(\d+)/i)?.[1]);
    return {
      isOutgoings: false,
      client: effectiveClient,
      clientName: cName,
      clientSheetId: cSheetId,
      rowNum,
      tabName,
      jobName: m.jobName || alertOrNa.jobName || parsed.jobName,
      endClientName: m.endClientName || alertOrNa.endClientName || parsed.endClientName,
      projectCode: m.projectCode || alertOrNa.projectCode || parsed.projectCode
    };
  }

  if (alertType === "deleted_invoice") {
    const rowNum = m.confirmedRow || alertOrNa.confirmedRow || (alertOrNa.detail && alertOrNa.detail.match(/row\s*(\d+)/i)?.[1]);
    const slotNum = m.slotNum || alertOrNa.slotNum || (alertOrNa.detail && alertOrNa.detail.match(/invoice slot\s*(\d+)/i)?.[1]);
    const invoiceRef = m.stableJobKey || alertOrNa.stableJobKey || m.invoiceRef || alertOrNa.invoiceRef || (alertOrNa.detail && alertOrNa.detail.match(/Invoice\s+([^\s(]+)/i)?.[1]);
    return {
      isOutgoings: false,
      client: effectiveClient,
      clientName: cName,
      clientSheetId: cSheetId,
      rowNum: rowNum ? Number(rowNum) : null,
      tabName: "Confirmed",
      jobName: m.jobName || alertOrNa.jobName,
      endClientName: m.endClientName || alertOrNa.endClientName,
      projectCode: m.projectCode || alertOrNa.projectCode,
      slotNum: slotNum ? Number(slotNum) : null,
      invoiceRef: invoiceRef ? String(invoiceRef).trim() : "",
      amount: m.amount || alertOrNa.amount,
      sentDate: m.sentDate || alertOrNa.sentDate,
    };
  }

  if (alertType === "deleted_expense") {
    const endClientName = String(m.endClientName || alertOrNa.endClientName || "").trim();
    const jobName = String(m.jobName || alertOrNa.jobName || "").trim();
    const rowNum = m.confirmedRow || alertOrNa.confirmedRow || (alertOrNa.detail && alertOrNa.detail.match(/row\s*(\d+)/i)?.[1]);
    const slotNum = m.slotNum || alertOrNa.slotNum || (alertOrNa.detail && alertOrNa.detail.match(/expense slot\s*(\d+)/i)?.[1]);
    const expRef = String(m.expRef || m.stableJobKey || alertOrNa.stableJobKey || (alertOrNa.detail && alertOrNa.detail.match(/Expense\s+([^\s(]+)/i)?.[1]) || "").trim();
    const isOutgoings = Boolean(m.isOutgoings || alertOrNa.isOutgoings || (!rowNum && endClientName.toLowerCase() === "outgoings"));

    if (isOutgoings) {
      return {
        isOutgoings: true,
        client: effectiveClient,
        clientName: cName,
        clientSheetId: cSheetId,
        contractor: jobName || endClientName,
        amount: m.amount || alertOrNa.amount,
        recDate: m.recDate || alertOrNa.recDate,
        appId: expRef,
        description: m.description || alertOrNa.description,
      };
    }

    return {
      isOutgoings: false,
      client: effectiveClient,
      clientName: cName,
      clientSheetId: cSheetId,
      rowNum: rowNum ? Number(rowNum) : null,
      tabName: "Confirmed",
      jobName,
      endClientName,
      projectCode: m.projectCode || alertOrNa.projectCode,
      slotNum: slotNum ? Number(slotNum) : null,
      expRef,
      description: m.description || alertOrNa.description,
      amount: m.amount || alertOrNa.amount,
      recDate: m.recDate || alertOrNa.recDate,
    };
  }

  if (alertType === "part_paid_balance") {
    const isExp = (m.itemType || alertOrNa.itemType) === "expense";
    if (isExp) {
      return {
        isOutgoings: true,
        client: effectiveClient,
        clientName: cName,
        clientSheetId: cSheetId,
        contractor: m.contractor || alertOrNa.contractor || m.endClientName || alertOrNa.endClientName,
        rowNum: m.rowNum || alertOrNa.rowNum,
        cellCoord: m.cellCoord || alertOrNa.cellCoord,
        amount: m.balanceAmount || alertOrNa.balanceAmount,
        recDate: m.recDate || alertOrNa.recDate,
        payDate: m.targetDate || alertOrNa.targetDate,
        appId: m.appId || alertOrNa.appId
      };
    }
    const rowNum = m.confirmedRow || alertOrNa.confirmedRow;
    const slotNum = m.slot || alertOrNa.slot;
    return {
      isOutgoings: false,
      client: effectiveClient,
      clientName: cName,
      clientSheetId: cSheetId,
      rowNum: rowNum ? Number(rowNum) : null,
      tabName: "Confirmed",
      jobName: m.jobName || alertOrNa.jobName,
      endClientName: m.endClientName || alertOrNa.endClientName,
      slotNum: slotNum ? Number(slotNum) : null,
      invoiceRef: m.ref || alertOrNa.ref,
      amount: m.balanceAmount || alertOrNa.balanceAmount,
      sentDate: m.sendDate || alertOrNa.sendDate,
    };
  }

  if (alertType === "crm_data_auto_corrected" || alertType === "crm_override_conflict" || alertType === "crm_override_superseded" || alertType === "crm_override_stale") {
    const projectCode = String(m.projectCode || alertOrNa.projectCode || "").trim();
    const jobName = String(m.jobName || alertOrNa.jobName || "").trim();
    const endClientName = String(m.endClientName || alertOrNa.endClientName || "").trim();
    if (alertType === "crm_data_auto_corrected") {
      const status = String(m.status || alertOrNa.status || "").trim();
      const existingValues = m.existingValues || alertOrNa.existingValues || null;
      if (status === "paused_closed_month" && !existingValues) return null;
    }
    if (!projectCode && !jobName) return null;
    const rawStage = String(m.tabName || m.stage || alertOrNa.stage || "").trim();
    const tabName = rawStage === "Pipeline" ? "Pipeline" : (rawStage === "Confirmed" ? "Confirmed" : (alertType === "crm_override_conflict" ? "Confirmed" : "Pipeline"));
    return {
      isOutgoings: false,
      client: effectiveClient,
      clientName: cName,
      clientSheetId: cSheetId,
      rowNum: null,
      tabName,
      jobName,
      endClientName,
      projectCode,
    };
  }

  if (alertType === "commission_payable_on_payment") {
    const jobUuid = String(m.jobId || alertOrNa.jobId || m.jobUuid || alertOrNa.jobUuid || "").trim();
    const retainerSeriesId = String(m.retainerSeriesId || alertOrNa.retainerSeriesId || "").trim();
    const projectCode = String(m.projectCode || alertOrNa.projectCode || "").trim();
    const jobName = String(m.jobName || alertOrNa.jobName || "").trim();
    const endClientName = String(m.endClientName || alertOrNa.endClientName || "").trim();
    if (!jobUuid && !retainerSeriesId && !projectCode && !jobName) {
      return null;
    }
    const resolvedClientId =
      effectiveClient?.clientId ||
      alertOrNa.pulseClientId ||
      m.clientId ||
      alertOrNa.clientId ||
      "";
    return {
      isOutgoings: false,
      client: effectiveClient,
      ...(resolvedClientId ? { clientId: resolvedClientId } : {}),
      clientName: cName,
      clientSheetId: cSheetId,
      rowNum: null,
      tabName: "Confirmed",
      ...(jobUuid ? { jobUuid } : {}),
      ...(retainerSeriesId ? { retainerSeriesId } : {}),
      jobName,
      endClientName,
      projectCode,
    };
  }

  if (alertType === "crm_sync_blocked" || alertType === "crm_wipe") {
    return null;
  }

  // CRM Alerts
  const ft = alertOrNa.flagType || alertOrNa.alertType || alertOrNa.type || "";
  if (ft.startsWith("crm") || alertOrNa.type === "crm" || alertOrNa.sheetName === "CRMComp") {
    const isPipeline = ft.includes("Pipe") || alertOrNa.mode === "Pipeline";
    const tabName = isPipeline ? "Pipeline" : "Confirmed";
    const isDash = ft.includes("Dash");
    const cd = alertOrNa.data?.crmData || [];
    const sd = alertOrNa.data?.sheetData || [];
    const crmClient = isDash ? cd[0] : cd[1];
    const crmJob = isDash ? cd[1] : cd[2];
    const crmCode = isDash ? cd[2] : cd[0];
    const shtClient = isDash ? sd[1] : sd[0];
    const shtJob = isDash ? sd[2] : sd[1];
    const shtCode = isDash ? sd[0] : sd[2];
    const endClientName = shtClient || crmClient || "";
    const jobName = shtJob || crmJob;
    const projectCode = shtCode || crmCode;
    const rowNum = (!isDash && alertOrNa.rowNumber) ? Number(alertOrNa.rowNumber) : (alertOrNa.jobRow ? Number(alertOrNa.jobRow) : undefined);

    return {
      isOutgoings: false,
      client: effectiveClient,
      clientName: cName,
      clientSheetId: cSheetId,
      rowNum,
      tabName,
      jobName,
      endClientName,
      projectCode
    };
  }

  return null;
}

export function getAlertJobTarget(alertOrNa, isInfo = false, clientInfo = null) {
  if (!alertOrNa) return null;
  const target = /** @type {any} */ (getAlertJobTargetInternal_(alertOrNa, isInfo, clientInfo));
  if (!target) return null;
  target.sourceAlert = alertOrNa;
  return target;
}

const RET_MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const RET_MONTH_INDEX = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };

function formatSingleDateToMonYy_(val) {
  if (!val) return "";
  const s = String(val).trim();
  const m = s.match(/^(\d{1,2})[-/ ]([A-Za-z]{3})[-/ ](\d{2,4})$/);
  if (m) {
    const monStr = m[2];
    const yrStr = m[3].length === 4 ? m[3].slice(-2) : m[3];
    return `${monStr.charAt(0).toUpperCase() + monStr.slice(1).toLowerCase()}-${yrStr}`;
  }
  const d = parseSheetDate(s);
  if (d && !isNaN(d.getTime())) {
    const monStr = RET_MONTH_NAMES[d.getMonth()];
    const yrStr = String(d.getFullYear()).slice(-2);
    return `${monStr}-${yrStr}`;
  }
  return "";
}

function isSameMonthSinglePeriodRow_(r) {
  if (!r?.startDate || !r?.endDate) return false;
  const ds = parseSheetDate(r.startDate);
  const de = parseSheetDate(r.endDate);
  if (!ds || !de || isNaN(ds.getTime()) || isNaN(de.getTime())) return false;
  return ds.getFullYear() === de.getFullYear() && ds.getMonth() === de.getMonth();
}

export function getRetainerRowMonthLabel(r, rIdx = 0, job = null) {
  // Defensive swap if called as (job, r, rIdx) or (job, r)
  if (r && typeof rIdx === "object" && rIdx !== null) {
    const tempJob = r;
    r = rIdx;
    rIdx = typeof job === "number" ? job : (typeof job === "string" ? parseInt(job, 10) || 0 : 0);
    job = tempJob;
  }
  const safeRIdx = typeof rIdx === "number" ? rIdx : (parseInt(rIdx, 10) || 0);

  // For variable retainer monthly rows and single-month retainer rows, derive period identity
  // from the row's own startDate first so stale-date shifts or mismatched invoices never relabel it.
  const preferStartDateFirst = Boolean(
    r?.startDate && (
      isVariableRetainerRow(r) ||
      Boolean(job?.isVariableRetainerSeries) ||
      Boolean(job?.isVariableRetainer) ||
      Boolean(r?.varRetainerMeta) ||
      isSameMonthSinglePeriodRow_(r)
    )
  );
  if (preferStartDateFirst) {
    const fromStart = formatSingleDateToMonYy_(r.startDate);
    if (fromStart) return fromStart;
  }

  // 1. Check if the row has an explicit date in slots or row fields
  const slotDate = r?.invoiceSlots?.[0]?.sentDate || r?.expenseSlots?.[0]?.date || r?.startDate || r?.date;
  const fromSlot = formatSingleDateToMonYy_(slotDate);
  if (fromSlot) return fromSlot;

  // 2. Derive by projecting from the retainer job's startDate + safeRIdx months
  const parentStart = job?.startDate || job?.rows?.[0]?.startDate || r?.startDate;
  if (parentStart) {
    const s = String(parentStart).trim();
    const m = s.match(/^(\d{1,2})[-/ ]([A-Za-z]{3})[-/ ](\d{2,4})$/);
    if (m) {
      const mIdx = RET_MONTH_INDEX[m[2].toLowerCase()];
      if (mIdx !== undefined) {
        const fullYr = m[3].length === 2 ? 2000 + parseInt(m[3], 10) : parseInt(m[3], 10);
        const day = Math.min(parseInt(m[1], 10) || 1, 28);
        const projectedDate = new Date(fullYr, mIdx + safeRIdx, day);
        const monStr = RET_MONTH_NAMES[projectedDate.getMonth()];
        const yrStr = String(projectedDate.getFullYear()).slice(-2);
        return `${monStr}-${yrStr}`;
      }
    }
    const d = new Date(s);
    if (!isNaN(d.getTime())) {
      const projectedDate = new Date(d.getFullYear(), d.getMonth() + safeRIdx, Math.min(d.getDate(), 28));
      const monStr = RET_MONTH_NAMES[projectedDate.getMonth()];
      const yrStr = String(projectedDate.getFullYear()).slice(-2);
      return `${monStr}-${yrStr}`;
    }
  }

  return `Month ${safeRIdx + 1}`;
}

export function computeInclusiveRetainerMonths(startInput, endInput, retainerDurMode = "Raw date rounding") {
  if (!startInput || !endInput) return 1;
  const dStart = parseSheetDate(startInput);
  const dEnd = parseSheetDate(endInput);
  if (!dStart || !dEnd || dEnd < dStart) return 1;
  if (isNoEndDateSentinel(dEnd) || dEnd.getFullYear() >= 2035) return 1;

  // Match ConfCalcs!ES / PipeCalcs!ES for Retainer rows (DATEDIF "m" / "md" + KeyInfo!F18)
  const y1 = dStart.getFullYear();
  const m1 = dStart.getMonth();
  const day1 = dStart.getDate();
  const y2 = dEnd.getFullYear();
  const m2 = dEnd.getMonth();
  const day2 = dEnd.getDate();

  let m = (y2 - y1) * 12 + (m2 - m1);
  if (day2 < day1) m -= 1;

  let d = 0;
  if (day2 >= day1) {
    d = day2 - day1;
  } else {
    const daysInPrevMonth = new Date(y2, m2, 0).getDate();
    const anchorPrev = new Date(Date.UTC(y2, m2 - 1, Math.min(day1, daysInPrevMonth)));
    const endUtc = new Date(Date.UTC(y2, m2, day2));
    d = Math.max(0, Math.round((endUtc.getTime() - anchorPrev.getTime()) / 86400000));
  }

  const mode = String(retainerDurMode || "Raw date rounding").trim().toLowerCase();
  let val = m;
  if (mode === "raw date rounding" || mode === "") val = Math.round(m + d / 30.4167);
  else if (mode === "any day down bias") val = m;
  else if (mode === "25-day down bias") val = m + (d > 25 ? 1 : 0);
  else if (mode === "20-day down bias") val = m + (d > 20 ? 1 : 0);
  else if (mode === "10-day up bias") val = m + (d >= 10 ? 1 : 0);
  else if (mode === "5-day up bias") val = m + (d >= 5 ? 1 : 0);
  else if (mode === "any day up bias") val = m + (d > 0 ? 1 : 0);
  return Math.max(1, val);
}

export function getRetainerDurationMonths(job, retainerDurMode) {
  if (!job) return 1;
  const startStr = job.startDate || job.rows?.[0]?.startDate;
  const endStr = job.endDate || job.rows?.[0]?.endDate;
  const durSetting = retainerDurMode || job.retainerDur || job.retainerDurationMode;

  if (startStr && endStr) {
    const dStart = parseSheetDate(startStr);
    const dEnd = parseSheetDate(endStr);
    if (dStart && dEnd && dEnd >= dStart) {
      if (dEnd.getFullYear() < 2035) {
        const months = computeInclusiveRetainerMonths(dStart, dEnd, durSetting);
        if (months > 0) return months;
      }
    }
  }

  if (job.rows && job.rows.length > 1) {
    return job.rows.length - 1;
  }
  return 1;
}

const SEEN_MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const SEEN_MONTH_MAP = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };

function formatSeenDatePart_(d) {
  return `${d.getDate()}-${SEEN_MONTH_NAMES[d.getMonth()]}-${String(d.getFullYear()).slice(-2)}`;
}

function formatSeenTimePart_(d) {
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function isWithinValidDateYear_(d) {
  const yr = d.getFullYear();
  return yr >= MIN_VALID_DATE_YEAR && yr <= MAX_VALID_DATE_YEAR;
}

export function formatSeenTimestamp(ts) {
  if (!ts) return "";
  if (ts instanceof Date) {
    if (!Number.isNaN(ts.getTime()) && isWithinValidDateYear_(ts)) {
      return `${formatSeenDatePart_(ts)} ${formatSeenTimePart_(ts)}`;
    }
    return "";
  }
  const str = String(ts).trim();
  if (!str) return "";

  if (str.includes("T")) {
    try {
      const d = new Date(str);
      if (!Number.isNaN(d.getTime()) && isWithinValidDateYear_(d)) {
        return `${formatSeenDatePart_(d)} ${formatSeenTimePart_(d)}`;
      }
    } catch (e) { }
    const [datePart, timePart] = str.split("T");
    const dp = parseSheetDate(datePart);
    const formattedDate = dp ? formatSeenDatePart_(dp) : datePart;
    const timeMatch = String(timePart || "").match(/^(\d{2}:\d{2})/);
    return timeMatch ? `${formattedDate} ${timeMatch[1]}` : formattedDate;
  }

  const spaceIsoMatch = str.match(
    /^(\d{4})-(\d{1,2})-(\d{1,2})\s+(\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(?:\s*(Z|[+-]\d{2}(?::?\d{2})?))?$/i
  );
  if (spaceIsoMatch) {
    const yr = Number(spaceIsoMatch[1]);
    const mIdx = Number(spaceIsoMatch[2]) - 1;
    const day = Number(spaceIsoMatch[3]);
    const hh = Number(spaceIsoMatch[4]);
    const mm = Number(spaceIsoMatch[5]);
    const ss = spaceIsoMatch[6] !== undefined ? Number(spaceIsoMatch[6]) : 0;
    const localDate = buildValidatedDate_(yr, mIdx, day);
    if (!localDate || hh > 23 || mm > 59 || ss > 59) return str;
    const tzRaw = spaceIsoMatch[8];
    if (tzRaw) {
      let tzNorm = tzRaw.toUpperCase();
      if (/^[+-]\d{2}$/.test(tzNorm)) tzNorm = `${tzNorm}:00`;
      else if (/^[+-]\d{4}$/.test(tzNorm)) tzNorm = `${tzNorm.slice(0, 3)}:${tzNorm.slice(3)}`;
      const msPart = spaceIsoMatch[7] ? `.${spaceIsoMatch[7]}` : "";
      const isoStr = `${String(yr).padStart(4, "0")}-${String(mIdx + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}T${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}:${String(ss).padStart(2, "0")}${msPart}${tzNorm}`;
      const d = new Date(isoStr);
      if (!Number.isNaN(d.getTime()) && isWithinValidDateYear_(d)) {
        return `${formatSeenDatePart_(d)} ${formatSeenTimePart_(d)}`;
      }
      return str;
    }
    return `${formatSeenDatePart_(localDate)} ${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
  }

  const ukDtMatch = str.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (ukDtMatch) {
    let yr = parseInt(ukDtMatch[3], 10);
    if (ukDtMatch[3].length === 2) yr += yr <= 69 ? 2000 : 1900;
    else if (ukDtMatch[3].length !== 4) return str;
    const d = buildValidatedDate_(yr, parseInt(ukDtMatch[2], 10) - 1, parseInt(ukDtMatch[1], 10));
    const hh = Number(ukDtMatch[4]);
    const mm = Number(ukDtMatch[5]);
    const ss = ukDtMatch[6] !== undefined ? Number(ukDtMatch[6]) : 0;
    if (!d || hh > 23 || mm > 59 || ss > 59) return str;
    return `${formatSeenDatePart_(d)} ${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
  }

  const monDtMatch = str.match(/^(\d{1,2})[-\s]([A-Za-z]{3})[-\s](\d{2,4}),?\s+(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (monDtMatch) {
    const mIdx = SEEN_MONTH_MAP[monDtMatch[2].toLowerCase()];
    if (mIdx === undefined) return str;
    let yr = parseInt(monDtMatch[3], 10);
    if (monDtMatch[3].length === 2) yr += yr <= 69 ? 2000 : 1900;
    else if (monDtMatch[3].length !== 4) return str;
    const d = buildValidatedDate_(yr, mIdx, parseInt(monDtMatch[1], 10));
    const hh = Number(monDtMatch[4]);
    const mm = Number(monDtMatch[5]);
    const ss = monDtMatch[6] !== undefined ? Number(monDtMatch[6]) : 0;
    if (!d || hh > 23 || mm > 59 || ss > 59) return str;
    return `${formatSeenDatePart_(d)} ${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
  }

  if (!/\d{1,2}:\d{2}/.test(str)) {
    const d = parseSheetDate(str);
    if (d && isWithinValidDateYear_(d)) {
      return formatSeenDatePart_(d);
    }
    return str;
  }

  const d = new Date(str);
  if (!Number.isNaN(d.getTime()) && isWithinValidDateYear_(d)) {
    return `${formatSeenDatePart_(d)} ${formatSeenTimePart_(d)}`;
  }

  return str;
}

export function formatLikelihood(val) {
  if (val === null || val === undefined || String(val).trim() === "") return "";
  const s = String(val).trim();
  if (s.endsWith("%")) return s;
  const num = parseFloat(s);
  if (isNaN(num)) return s;
  const pct = num <= 1 ? num * 100 : num;
  const rounded = Math.round(pct * 100) / 100;
  return `${rounded}%`;
}

export function normalizeLikelihoodInput(val) {
  if (val === null || val === undefined) return "";
  const s = String(val).trim();
  if (!s) return "";
  if (s.startsWith("=")) return s;
  const hasPct = s.includes("%");
  const clean = s.replace(/[%,\s]/g, "");
  const num = parseFloat(clean);
  if (isNaN(num)) return s;
  const pct = !hasPct && num > 0 && num < 1 && clean.includes(".") ? num * 100 : num;
  const rounded = Math.round(pct * 100) / 100;
  return `${rounded}%`;
}

export function isLikelihoodZero(val) {
  if (val === null || val === undefined) return false;
  const s = String(val).trim();
  if (!s || s === "-" || s === "(blank)") return false;
  const num = parseFloat(s.replace(/[%,\s]/g, ""));
  return !isNaN(num) && num === 0;
}

export function isLikelihoodHundred(val) {
  if (val === null || val === undefined) return false;
  const s = String(val).trim();
  if (!s) return false;
  if (s.includes("%")) {
    const num = parseFloat(s.replace(/[%,\s]/g, ""));
    return !isNaN(num) && Math.round(num) === 100;
  }
  const num = parseFloat(s);
  return !isNaN(num) && (num === 100 || num === 1);
}

export function isCopiedToConfYes(val) {
  return String(val || "").trim().toLowerCase() === "yes";
}

/**
 * Returns true when a Pipeline job should be suppressed from Pipeline CRM discrepancy alerts:
 * either % likelihood is 0%, or "Copied to confirmed tab?" is "Yes" (regardless of % likelihood).
 */
export function isPipelineJobSuppressed(likelihood, copiedToConf) {
  if (isLikelihoodZero(likelihood)) return true;
  if (isCopiedToConfYes(copiedToConf)) return true;
  return false;
}

/**
 * Sanitize redirect targets to prevent Open Redirect vulnerabilities (CWE-601).
 * Restricts redirects to relative internal paths (starting with / but not // or /\)
 * or explicitly trusted pulse domains.
 */
export function sanitizeRedirectUrl(url, defaultTarget = "/pma") {
  if (!url || typeof url !== "string") return defaultTarget;
  const trimmed = url.trim();
  const normalizeRootToPma_ = (pathStr) => {
    if (pathStr === "/") return "/pma";
    if (pathStr.startsWith("/?")) return `/pma${pathStr.slice(1)}`;
    return pathStr;
  };
  // Valid relative internal path: starts with / and not // or /\
  if (trimmed.startsWith("/") && !trimmed.startsWith("//") && !trimmed.startsWith("/\\")) {
    return normalizeRootToPma_(trimmed);
  }
  // Explicit trusted domains
  try {
    const parsed = new URL(trimmed);
    const isProd = process.env.NODE_ENV === "production";
    const isLocalhost = !isProd && (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1");
    const isValidScheme = parsed.protocol === "https:" || (isLocalhost && parsed.protocol === "http:");
    if (!isValidScheme) return defaultTarget;
    const trustedHosts = [
      "app.pulsedashboard.co.uk",
      "pma.pulsedashboard.co.uk",
      "pulsedashboard.co.uk",
    ];
    if (!isProd) {
      trustedHosts.push("localhost", "127.0.0.1");
    }
    if (trustedHosts.includes(parsed.hostname)) {
      if (parsed.pathname === "/") {
        parsed.pathname = "/pma";
      }
      return parsed.toString();
    }
  } catch (_) { }
  return defaultTarget;
}

/**
 * Validates that a URL is strictly a deployed Google Apps Script Web App (/exec).
 */
export function isValidGoogleScriptUrl(url) {
  if (!url || typeof url !== "string") return false;
  return /^https:\/\/script\.google\.com\/macros\/s\/[a-zA-Z0-9_-]+\/exec$/.test(url.trim());
}



/**
 * Formats a job end date for UI display, masking 31-Dec-2050 as "No end date".
 */
export function formatJobEndDateDisplay(val, fallback = "—") {
  if (isNoEndDateSentinel(val)) return NO_END_DATE_DISPLAY_LABEL;
  const s = String(val ?? "").trim();
  return s || fallback;
}

/**
 * Validates Origin / Sec-Fetch-Site headers on cookie-authenticated state-mutating requests to prevent CSRF.
 */
export function assertTrustedOrigin(req, res) {
  if (!req || !req.headers) return true;
  const origin = req.headers.origin;
  const secFetchSite = req.headers["sec-fetch-site"];
  const isProd = process.env.NODE_ENV === "production";
  const allowLocalLoopback =
    !isProd ||
    (!process.env.VERCEL &&
      /^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(String(req.headers.host || "").trim().toLowerCase()));
  const previewHostname =
    process.env.VERCEL_ENV === "preview" && process.env.VERCEL_URL
      ? String(process.env.VERCEL_URL).trim().toLowerCase().split(":")[0]
      : "";

  const isTrustedHostname = (h) => {
    if (!h) return false;
    const lower = h.toLowerCase();
    return (
      lower === "app.pulsedashboard.co.uk" ||
      lower === "pma.pulsedashboard.co.uk" ||
      lower === "pulsedashboard.co.uk" ||
      (allowLocalLoopback && (lower === "localhost" || lower === "127.0.0.1")) ||
      (previewHostname && lower === previewHostname)
    );
  };

  if (origin) {
    if (origin === "null") {
      if (res && typeof res.status === "function") {
        res.status(403).json({ success: false, error: "Forbidden: Untrusted request origin." });
      }
      return false;
    }
    try {
      const parsed = new URL(origin);
      if (!isTrustedHostname(parsed.hostname)) {
        if (res && typeof res.status === "function") {
          res.status(403).json({ success: false, error: "Forbidden: Untrusted request origin." });
        }
        return false;
      }
    } catch (_) {
      if (res && typeof res.status === "function") {
        res.status(403).json({ success: false, error: "Forbidden: Invalid request origin." });
      }
      return false;
    }
  } else if (req.headers.referer) {
    try {
      const refParsed = new URL(req.headers.referer);
      if (!isTrustedHostname(refParsed.hostname)) {
        if (res && typeof res.status === "function") {
          res.status(403).json({ success: false, error: "Forbidden: Untrusted request referer." });
        }
        return false;
      }
    } catch (_) {
      if (res && typeof res.status === "function") {
        res.status(403).json({ success: false, error: "Forbidden: Invalid request referer." });
      }
      return false;
    }
  } else if (secFetchSite && secFetchSite !== "same-origin" && secFetchSite !== "none") {
    if (res && typeof res.status === "function") {
      res.status(403).json({ success: false, error: "Forbidden: Cross-site request blocked." });
    }
    return false;
  } else if (
    process.env.VERCEL === "1" &&
    req.headers.cookie &&
    !req.headers.authorization &&
    !req.headers["x-cron-secret"] &&
    !req.headers["x-internal-secret"] &&
    !secFetchSite
  ) {
    if (res && typeof res.status === "function") {
      res.status(403).json({ success: false, error: "Forbidden: Missing origin header on cookie-authenticated request." });
    }
    return false;
  }

  return true;
}

/**
 * Guards OAuth /connect entrypoints for both POST mutations and cross-site top-level GET navigations.
 */
export function assertTrustedOAuthConnectNavigation(req, res = null) {
  if (!req || !req.headers) return false;
  if (req.method === "POST") {
    return assertTrustedOrigin(req, res);
  }
  const secFetchSite = String(req.headers["sec-fetch-site"] || "").trim().toLowerCase();
  if (secFetchSite && secFetchSite !== "same-origin" && secFetchSite !== "none") {
    if (res && typeof res.status === "function") {
      res.status(403).json({ error: "Forbidden: Cross-site OAuth initiation blocked." });
    }
    return false;
  }
  if (req.headers.origin || req.headers.referer) {
    return assertTrustedOrigin(req, res);
  }
  return true;
}

/**
 * Detects whether a Confirmed or Pipeline sheet uses the Extended JobCosting setup style.
 */
export function isJobCostingStyle({ headers = undefined, keyInfoD11 = undefined, d11Val = undefined, keyInfoStyle = undefined } = {}) {
  const rawStyle = keyInfoD11 ?? d11Val ?? keyInfoStyle ?? "";
  if (String(rawStyle).trim().toLowerCase() === "jobcosting") return true;
  if (Array.isArray(headers)) {
    const h10 = String(headers[10] || "").trim().toLowerCase();
    const h12 = String(headers[12] || "").trim().toLowerCase();
    const h16 = String(headers[16] || "").trim().toLowerCase();
    if (h10 === "contractor costs" || h12.startsWith("equiv no of days") || h16 === "external costs") {
      return true;
    }
    const h5 = String(headers[5] || "").trim().toLowerCase();
    const h8 = String(headers[8] || "").trim().toLowerCase();
    if (h5 === "date job will start" || h8 === "job revenue") return true;
  }
  return false;
}

/**
 * Returns 0-indexed column -> formula map for a JobCosting row on Confirmed or Pipeline.
 */
export function getJobCostingRowFormulasMap(sheetNameOrRowNum, maybeRowNumOrOpts, maybeOpts = {}) {
  let rowNum = sheetNameOrRowNum;
  if (typeof sheetNameOrRowNum === "string") {
    rowNum = maybeRowNumOrOpts;
  }
  return {
    10: `=M${rowNum}*KeyInfo!$D$13`,
    12: `=AG${rowNum}/KeyInfo!$D$12`,
    13: `=M${rowNum}*KeyInfo!$D$13`,
    14: `=N${rowNum}-K${rowNum}`,
    33: `=if(K${rowNum}+Q${rowNum}=0,"",K${rowNum}+Q${rowNum})`,
    40: `=if(AL${rowNum}>AM${rowNum},"Err","")`,
  };
}

const JOB_COSTING_COL_INDEX_TO_LETTER = {
  10: "K",
  12: "M",
  13: "N",
  14: "O",
  33: "AH",
  40: "AO",
};

/**
 * Returns true if a cell holds the JobCosting Pipeline likelihood formula `=J<row>`.
 */
export function isJobCostingColJLikelihoodFormula(val) {
  return typeof val === "string" && /^=\s*\$?J\$?\d+\s*$/i.test(val.trim());
}

/**
 * Returns the job-costing formula map keyed by A1 column letters instead of 0-based indices.
 */
export function getJobCostingRowFormulasLetterMap(sheetNameOrRowNum, maybeRowNumOrOpts, maybeOpts = {}) {
  let sheetName = "Confirmed";
  let rowNum = sheetNameOrRowNum;
  let opts = (typeof maybeRowNumOrOpts === "object" && maybeRowNumOrOpts !== null) ? maybeRowNumOrOpts : maybeOpts;
  if (typeof sheetNameOrRowNum === "string") {
    sheetName = sheetNameOrRowNum;
    rowNum = maybeRowNumOrOpts;
    opts = (typeof maybeOpts === "object" && maybeOpts !== null) ? maybeOpts : {};
  }
  const indexMap = getJobCostingRowFormulasMap(sheetName, rowNum, {
    commissionsEnabled: Boolean(opts?.commissionsEnabled),
  });
  const letterMap = {};
  for (const [colIdxStr, formula] of Object.entries(indexMap)) {
    const colIdx = Number(colIdxStr);
    if (opts?.hasExplicitContractorCosts && colIdx === 10) continue;
    const letter = JOB_COSTING_COL_INDEX_TO_LETTER[colIdx];
    if (letter) letterMap[letter] = formula;
  }
  return letterMap;
}

/**
 * Builds a safe clearRanges + restoreData plan for clearing/deleting job rows on Confirmed or Pipeline.
 * On JobCosting sheets, preserves active formula columns (K, M:O, AH, AO) and resets row formulas cleanly.
 */
export function buildJobRowClearAndRestorePlan({
  sheetName,
  rowNums = [],
  isJobCosting = false,
  includeCopiedCol = false,
  commissionsEnabled = false,
}) {
  const clearRanges = [];
  const restoreData = [];
  const shouldClearDD = includeCopiedCol || sheetName === "Pipeline";

  const isConfirmed = sheetName === "Confirmed";
  const invRangeSuffix = isConfirmed ? "BJ" : "BH";

  for (const r of rowNums) {
    if (!r || r < 2) continue;
    if (!isJobCosting) {
      clearRanges.push(
        `${sheetName}!A${r}:AN${r}`,
        `${sheetName}!AP${r}:${invRangeSuffix}${r}`,
        `${sheetName}!BX${r}:CR${r}`
      );
      if (shouldClearDD) clearRanges.push(`${sheetName}!DD${r}`);
    } else {
      clearRanges.push(
        `${sheetName}!A${r}:J${r}`,
        `${sheetName}!L${r}`,
        `${sheetName}!P${r}:AG${r}`,
        `${sheetName}!AI${r}:AN${r}`,
        `${sheetName}!AP${r}:${invRangeSuffix}${r}`,
        `${sheetName}!BX${r}:CR${r}`
      );
      if (shouldClearDD) clearRanges.push(`${sheetName}!DD${r}`);

      restoreData.push(
        { range: `${sheetName}!K${r}`, values: [[`=M${r}*KeyInfo!$D$13`]] },
        {
          range: `${sheetName}!M${r}:O${r}`,
          values: [[`=AG${r}/KeyInfo!$D$12`, `=M${r}*KeyInfo!$D$13`, `=N${r}-K${r}`]],
        },
        {
          range: `${sheetName}!AH${r}`,
          values: [[`=if(K${r}+Q${r}=0,"",K${r}+Q${r})`]],
        },
        { range: `${sheetName}!AO${r}`, values: [[`=if(AL${r}>AM${r},"Err","")`]] }
      );
    }
  }

  return { clearRanges, restoreData };
}

/**
 * Rewrites relative row references in a 0-indexed row array when moving a row from sourceRowNum to targetRowNum.
 */
export function rewriteRowFormulasToTargetRow(
  rowArr,
  sourceRowNum,
  targetRowNum,
  targetSheetName = null,
  isJobCosting = false,
  isParentRow = true,
  options = {}
) {
  const commissionsEnabled = Boolean(options?.commissionsEnabled);
  const out = Array.isArray(rowArr) ? [...rowArr] : [];
  if (sourceRowNum && targetRowNum && sourceRowNum !== targetRowNum) {
    for (let c = 0; c < out.length; c++) {
      const val = out[c];
      if (typeof val === "string" && val.startsWith("=")) {
        out[c] = val.replace(
          /(?<![A-Za-z0-9_])(\$?[A-Za-z]{1,3})(\$?)(\d+)(?![0-9(])/g,
          (match, colPart, dollarRow, rowStr) => {
            if (dollarRow === "$") return match;
            const rNum = parseInt(rowStr, 10);
            if (rNum === sourceRowNum) return `${colPart}${targetRowNum}`;
            return match;
          }
        );
      }
    }
  }
  if (options?.isWave10V2 && targetSheetName) {
    if (isParentRow && Number.isInteger(Number(targetRowNum)) && Number(targetRowNum) >= 2) {
      while (out.length < 34) out.push("");
      if (typeof out[10] === "string" && /^=IF\(AG\d+="","",(?:MAX\(0,AG\d+-N\(Q\d+\)\)|AG\d+)\*KEYINFO!\$D\$12\)$/i.test(out[10].trim().replace(/\s+/g, ""))) out[10] = `=IF(AG${targetRowNum}="","",MAX(0,AG${targetRowNum}-MAX(0,N(Q${targetRowNum})))*KeyInfo!$D$12)`;
      out[12] = "";
      out[13] = `=IF(OR(AG${targetRowNum}="",KeyInfo!$D$12=0),"",MAX(0,AG${targetRowNum}-MAX(0,N(Q${targetRowNum})))*KeyInfo!$D$12)`;
      out[14] = `=IF(AND(N${targetRowNum}="",K${targetRowNum}=""),"",N(N${targetRowNum})-N(K${targetRowNum}))`;
      out[33] = `=IF(N(K${targetRowNum})+N(Q${targetRowNum})=0,"",N(K${targetRowNum})+N(Q${targetRowNum}))`;
    }
    return out;
  }
  if (isJobCosting && targetSheetName) {
    const hasCoreFields =
      (out[32] !== "" && out[32] !== null && out[32] !== undefined) ||
      (out[37] !== "" && out[37] !== null && out[37] !== undefined) ||
      (out[38] !== "" && out[38] !== null && out[38] !== undefined) ||
      (out[5] !== "" && out[5] !== null && out[5] !== undefined) ||
      (out[6] !== "" && out[6] !== null && out[6] !== undefined) ||
      (out[8] !== "" && out[8] !== null && out[8] !== undefined);
    if (hasCoreFields || !isParentRow) {
      const fMap = getJobCostingRowFormulasMap(targetSheetName, targetRowNum, { commissionsEnabled });
      for (const [colStr, formula] of Object.entries(fMap)) {
        const c = Number(colStr);
        // Keep custom formula or explicit numeric override in K (col 10) on parent rows
        if (c === 10 && isParentRow && out[10] !== "" && out[10] !== null && out[10] !== undefined) continue;
        if (c === 10 && typeof out[10] === "string" && out[10].startsWith("=")) continue;
        out[c] = formula;
      }
    }
  }
  return out;
}

/**
 * Escapes PostgreSQL ILIKE wildcard characters (%, _, \) for exact case-insensitive matches.
 */
export function escapeIlikeExact(val) {
  return String(val ?? "").replace(/[\\%_]/g, "\\$&");
}

/**
 * Deterministic recursive-descent arithmetic evaluator (never uses eval or Function).
 * Evaluates simple numeric formulas like "=100+25.50*2" safely with bounded length and depth.
 */
export function evaluateSafeArithmetic(rawExpr) {
  if (typeof rawExpr !== "string") return null;
  const stripped = rawExpr.trim().replace(/^=+/, "").trim();
  if (!stripped || stripped.length > 256 || !/^[0-9+\-*/().\s]+$/.test(stripped)) {
    return null;
  }

  let pos = 0;
  const skipWs = () => {
    while (pos < stripped.length && /\s/.test(stripped[pos])) pos++;
  };

  const parseExpr = (depth) => {
    if (depth > 16) throw new Error("Depth exceeded");
    let left = parseTerm(depth + 1);
    while (true) {
      skipWs();
      const ch = stripped[pos];
      if (ch === "+" || ch === "-") {
        pos++;
        const right = parseTerm(depth + 1);
        left = ch === "+" ? left + right : left - right;
      } else {
        break;
      }
    }
    return left;
  };

  const parseTerm = (depth) => {
    if (depth > 16) throw new Error("Depth exceeded");
    let left = parseFactor(depth + 1);
    while (true) {
      skipWs();
      const ch = stripped[pos];
      if (ch === "*" || ch === "/") {
        pos++;
        const right = parseFactor(depth + 1);
        if (ch === "/") {
          if (right === 0) throw new Error("Division by zero");
          left = left / right;
        } else {
          left = left * right;
        }
      } else {
        break;
      }
    }
    return left;
  };

  const parseFactor = (depth) => {
    if (depth > 16) throw new Error("Depth exceeded");
    skipWs();
    const ch = stripped[pos];
    if (ch === "+" || ch === "-") {
      pos++;
      const inner = parseFactor(depth + 1);
      return ch === "-" ? -inner : inner;
    }
    if (ch === "(") {
      pos++;
      const inner = parseExpr(depth + 1);
      skipWs();
      if (stripped[pos] !== ")") throw new Error("Missing closing parenthesis");
      pos++;
      return inner;
    }
    const start = pos;
    let seenDot = false;
    let seenDigit = false;
    while (pos < stripped.length) {
      const c = stripped[pos];
      if (c >= "0" && c <= "9") {
        seenDigit = true;
        pos++;
      } else if (c === "." && !seenDot) {
        seenDot = true;
        pos++;
      } else {
        break;
      }
    }
    if (!seenDigit) throw new Error("Unexpected token");
    const num = Number(stripped.slice(start, pos));
    if (!Number.isFinite(num)) throw new Error("Invalid number");
    return num;
  };

  try {
    const val = parseExpr(0);
    skipWs();
    if (pos !== stripped.length || typeof val !== "number" || !Number.isFinite(val)) {
      return null;
    }
    return Math.round(val * 100) / 100;
  } catch {
    return null;
  }
}

const CANONICAL_OAUTH_HOSTS = new Set([
  "pulsedashboard.co.uk",
  "app.pulsedashboard.co.uk",
  "pma.pulsedashboard.co.uk",
]);

/**
 * Resolves the canonical Pulse host and protocol for OAuth redirect_uri generation.
 * Never trusts arbitrary x-forwarded-host values outside canonical Pulse hosts.
 */
export function resolveCanonicalOAuthHost(req) {
  const reqHostRaw = String(req?.headers?.["x-forwarded-host"] || req?.headers?.host || "")
    .split(",")[0]
    .trim()
    .toLowerCase();
  const isPulseHost = CANONICAL_OAUTH_HOSTS.has(reqHostRaw);
  const isLocalHost = !process.env.VERCEL && /^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(reqHostRaw);
  const previewHost =
    process.env.VERCEL_ENV === "preview" && process.env.VERCEL_URL
      ? String(process.env.VERCEL_URL).trim().toLowerCase()
      : "";
  const isPreviewHost = Boolean(previewHost && reqHostRaw === previewHost);
  let prodHost = "";
  try {
    const rawAppBase = String(process.env.APP_BASE_URL || "").trim();
    const normalizedAppBase = rawAppBase && !/^https?:\/\//i.test(rawAppBase) ? `https://${rawAppBase}` : rawAppBase;
    prodHost =
      (normalizedAppBase ? new URL(normalizedAppBase).host : "") ||
      process.env.VERCEL_PROJECT_PRODUCTION_URL ||
      process.env.VERCEL_URL ||
      "";
  } catch { }
  const isProd = process.env.NODE_ENV === "production";
  const isConfiguredProdHost = Boolean(prodHost && reqHostRaw === String(prodHost).trim().toLowerCase());
  const host =
    isPulseHost || isPreviewHost || isLocalHost || isConfiguredProdHost
      ? reqHostRaw
      : prodHost || "app.pulsedashboard.co.uk";
  const isLocal = isLocalHost || (!isProd && (host.startsWith("localhost") || host.startsWith("127.0.0.1")));
  const proto = isLocal ? (req?.headers?.["x-forwarded-proto"] || "http") : "https";
  return { host, proto };
}

/**
 * Ensures an external anchor URL uses strictly an http:// or https:// scheme
 * (prevents javascript: / data: / vbscript: URI execution in React 18 href bindings).
 */
export function toSafeExternalHref(url) {
  if (!url || typeof url !== "string") return "#";
  const trimmed = url.trim();
  if (!trimmed) return "#";
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return "#";
}

/**
 * Validates that a target URL is a canonical Google Apps Script Web App (/exec)
 * and executes POST without following arbitrary external redirects with secret payloads.
 */
export async function postGasWebAppLocked(targetUrl, payload, { timeoutMs = 60000 } = {}) {
  const cleanUrl = String(targetUrl || "").trim();
  if (!isValidGoogleScriptUrl(cleanUrl)) {
    throw new Error("Blocked invalid GAS Web App URL.");
  }
  const resp = await fetch(cleanUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload || {}),
    redirect: "manual",
    signal: typeof AbortSignal?.timeout === "function" ? AbortSignal.timeout(timeoutMs) : undefined,
  });
  if (resp.status >= 300 && resp.status < 400) {
    const loc = String(resp.headers.get("location") || "").trim();
    let parsedLoc = null;
    try {
      parsedLoc = new URL(loc);
    } catch (_) { }
    if (
      parsedLoc &&
      parsedLoc.protocol === "https:" &&
      (parsedLoc.hostname === "script.googleusercontent.com" || parsedLoc.hostname === "script.google.com")
    ) {
      return await fetch(parsedLoc.toString(), {
        method: "GET",
        redirect: "manual",
        signal: typeof AbortSignal?.timeout === "function" ? AbortSignal.timeout(timeoutMs) : undefined,
      });
    }
    throw new Error(`Blocked unexpected Web App redirect target (HTTP ${resp.status}).`);
  }
  return resp;
}

const PORTAL_SENSITIVE_SALARY_DIV_RE =
  /salar|staff\s*cost|staff\s*ratio|staff.*%|divid|retained\s*profit|payroll|wages|director|remuneration|net\s*pay|pension|paye|\bnic\b/i;

function isRestrictedPortalSalaryUser_(user) {
  if (!user) return true;
  if (user.isAdmin || user.role === "Admin") return false;
  return Boolean(
    user.isSenior ||
    user.role === "Senior (Restricted)" ||
    String(user.role || "").toLowerCase().includes("senior")
  );
}

function redactPortalMonthBlock_(monthBlock) {
  if (!monthBlock || typeof monthBlock !== "object") return monthBlock;
  const isRestrictedRow = (r) =>
    Boolean(
      r &&
      typeof r === "object" &&
      (r.sensitivity === "payroll_or_dividends" || PORTAL_SENSITIVE_SALARY_DIV_RE.test(String(r.label || "")))
    );
  const redactRows = (arr) =>
    Array.isArray(arr)
      ? arr.map((r) => {
        if (!isRestrictedRow(r)) return r;
        const { items: _items, deepDive: _deepDive, ...rest } = r;
        return {
          ...rest,
          value: "—",
          rawValue: null,
          mathValue: null,
          numValue: null,
        };
      })
      : arr;
  return {
    ...monthBlock,
    ...(monthBlock.kpis && typeof monthBlock.kpis === "object"
      ? {
        kpis: {
          ...monthBlock.kpis,
          staffCostsDelivery: "—",
          staffCostsNonDelivery: "—",
          staffRatio: "—",
        },
      }
      : {}),
    ...(Array.isArray(monthBlock.rows) ? { rows: redactRows(monthBlock.rows) } : {}),
    ...(Array.isArray(monthBlock.tableRows) ? { tableRows: redactRows(monthBlock.tableRows) } : {}),
    ...(monthBlock.belowOperatingProfit
      ? { belowOperatingProfit: redactBelowOperatingProfitForRestrictedUser(monthBlock.belowOperatingProfit) }
      : {}),
  };
}

/**
 * Redacts confidential salary, staff-cost, staff-ratio, and dividend fields from
 * the Portal Home payload for Senior (Restricted) sessions.
 */
export function redactPortalPayloadForUser(payload, user) {
  if (!payload || typeof payload !== "object" || !isRestrictedPortalSalaryUser_(user)) {
    return payload;
  }
  const cloned = { ...payload };
  if (cloned.currMonth && typeof cloned.currMonth === "object") {
    cloned.currMonth = redactPortalMonthBlock_(cloned.currMonth);
  }
  if (cloned.months && typeof cloned.months === "object") {
    cloned.months = {
      ...(cloned.months.curr ? { curr: redactPortalMonthBlock_(cloned.months.curr) } : {}),
      ...(cloned.months.prev ? { prev: redactPortalMonthBlock_(cloned.months.prev) } : {}),
      ...(cloned.months.next ? { next: redactPortalMonthBlock_(cloned.months.next) } : {}),
    };
  }
  return cloned;
}

/**
 * Redacts confidential salary, staff-cost, staff-ratio, and dividend rows from
 * the Portal Performance payload for Senior (Restricted) sessions.
 */
export function redactPortalPerformanceForUser(perfData, user) {
  if (!perfData || typeof perfData !== "object" || !isRestrictedPortalSalaryUser_(user)) {
    return perfData;
  }
  const isRestrictedPerfRow = (row) =>
    Boolean(
      row?.sensitivity === "payroll_or_dividends" ||
      PORTAL_SENSITIVE_SALARY_DIV_RE.test(String(row?.label || ""))
    );
  const years = Array.isArray(perfData.years)
    ? perfData.years.map((yr) => {
      if (!yr || typeof yr !== "object" || !Array.isArray(yr.rows)) return yr;
      return {
        ...yr,
        ...(yr.belowOperatingProfit
          ? { belowOperatingProfit: redactBelowOperatingProfitForRestrictedUser(yr.belowOperatingProfit) }
          : {}),
        rows: yr.rows.map((row) => {
          if (!row || typeof row !== "object") return row;
          if (!isRestrictedPerfRow(row)) return row;
          return {
            ...row,
            monthlyValues: Array.isArray(row.monthlyValues) ? row.monthlyValues.map(() => "—") : row.monthlyValues,
            monthlyMath: Array.isArray(row.monthlyMath) ? row.monthlyMath.map(() => null) : row.monthlyMath,
            totalVal: "—",
            totalMath: null,
          };
        }),
      };
    })
    : perfData.years;
  return {
    ...perfData,
    years,
  };
}

export const AUTOMATION_FREQUENCY_OPTIONS = [
  "1 min",
  "2 mins",
  "5 mins",
  "10 mins",
  "15 mins",
  "30 mins",
  "1 hr",
  "2 hrs",
  "4 hrs",
  "8 hrs",
  "12 hrs",
  "24 hrs",
  "Week",
  "2 weeks",
  "4 weeks",
  "Month on 1st",
  "Month on 5th",
  "Month on 10th",
];

export const INVOICE_NUMBER_FORMATTING_OPTIONS = [
  { value: "StripPre", label: "Strip prefix (StripPre)" },
  { value: "Full", label: "Full reference (Full)" },
  { value: "Right5", label: "Right-hand 5 digits (Right5)" },
  { value: "Right4", label: "Right-hand 4 digits (Right4)" },
  { value: "Right3", label: "Right-hand 3 digits (Right3)" },
];

export function formatInvoiceNumber(raw, setting) {
  if (!raw && raw !== 0) return "";
  const str = String(raw).trim();
  if (!str) return "";
  const rule = String(setting || "Full").trim().toLowerCase();
  switch (rule) {
    case "full":
      return str;
    case "strippre":
      return str.replace(/^[^-]+-/, "");
    case "right5":
      return str.slice(-5);
    case "right4": {
      const m = str.match(/(\d+)/);
      return m ? m[1].slice(-4) : "";
    }
    case "right3": {
      const m = str.match(/(\d+)/);
      return m ? m[1].slice(-3) : "";
    }
    default:
      return str;
  }
}

/**
 * Unified display-only invoice reference formatter used across Portal, PMA,
 * and the Google Sheet Bridge while Supabase stores the canonical full reference.
 * Preserves placeholders (`PLACE-INV-*` / `MANUAL-INV-*`) verbatim and keeps a
 * `CN-` prefix on credit notes when stripping prefixes or taking trailing digits.
 */
export function formatInvoiceRefForDisplay(
  rawRef,
  displayRule = "Full",
  { invoiceType = "", isCreditNote = false } = {}
) {
  if (rawRef === null || rawRef === undefined) return "";
  const nText = String(rawRef).replace(/^'/, "").trim();
  if (!nText) return "";
  const upper = nText.toUpperCase();
  if (upper.includes("PLACE-INV") || upper.includes("MANUAL-INV")) {
    return nText;
  }
  const rule = String(displayRule || "Full").trim().toLowerCase();
  if (!rule || rule === "full") return nText;

  const typeU = String(invoiceType ?? "").trim().toUpperCase();
  const isCn =
    Boolean(isCreditNote) ||
    typeU === "ACCRECCREDIT" ||
    typeU === "CREDITMEMO" ||
    /^(?:CN|CR)(?:[-_\s#]|\d)/i.test(nText);

  if (rule === "strippre") {
    const stripped = nText.replace(/^[^-]+-/, "");
    return isCn && !/^(?:CN|CR)[-_]/i.test(stripped) ? `CN-${stripped}` : stripped;
  }
  if (rule === "right5") {
    const tail = nText.slice(-5);
    return isCn && !/^(?:CN|CR)/i.test(tail) ? `CN-${tail}` : tail;
  }
  if (rule === "right4" || rule === "right3") {
    const n = rule === "right3" ? 3 : 4;
    const groups = nText.match(/\d+/g);
    const digits = groups ? groups[groups.length - 1].slice(-n) : "";
    return digits ? (isCn ? `CN-${digits}` : digits) : nText;
  }
  return nText;
}

/**
 * Computes UK tiered Corporation Tax for a given taxable profit using editable
 * small-profits / main rates and marginal-relief thresholds.
 */
export function calculateUkTieredCorpTax(
  profit,
  {
    smallRatePct = 19,
    mainRatePct = 25,
    lowerLimit = 50000,
    upperLimit = 250000,
  } = {}
) {
  const p = Number(profit) || 0;
  const rSmall = Math.max(0, Number(smallRatePct) || 0) / 100;
  const rMain = Math.max(0, Number(mainRatePct) || 0) / 100;
  const lower = Math.max(0, Number(lowerLimit) || 0);
  const upper = Math.max(lower, Number(upperLimit) || 0);
  const round2Val = (n) => Math.round((Number(n) || 0) * 100) / 100;

  if (p <= 0) {
    return {
      taxableProfit: round2Val(p),
      tax: 0,
      effectiveRatePct: 0,
      marginalRelief: 0,
      bandLabel: "No taxable profit (loss)",
    };
  }
  if (lower > 0 && p <= lower) {
    const tax = round2Val(p * rSmall);
    return {
      taxableProfit: round2Val(p),
      tax,
      effectiveRatePct: round2Val(rSmall * 100),
      marginalRelief: 0,
      bandLabel: `Small profits rate (${round2Val(rSmall * 100)}%)`,
    };
  }
  if (upper <= lower || p >= upper) {
    const tax = round2Val(p * rMain);
    return {
      taxableProfit: round2Val(p),
      tax,
      effectiveRatePct: round2Val(rMain * 100),
      marginalRelief: 0,
      bandLabel: `Main rate (${round2Val(rMain * 100)}%)`,
    };
  }

  // Continuous marginal relief fraction bridging small profits rate at `lower` to main rate at `upper`
  const mrf = ((rMain - rSmall) * lower) / (upper - lower);
  const mainTax = p * rMain;
  const marginalRelief = round2Val(mrf * (upper - p));
  const tax = round2Val(Math.max(0, mainTax - marginalRelief));
  const effectiveRatePct = p > 0 ? round2Val((tax / p) * 100) : 0;

  return {
    taxableProfit: round2Val(p),
    tax,
    effectiveRatePct,
    marginalRelief,
    bandLabel: `Marginal relief (${effectiveRatePct}% effective)`,
  };
}

/**
 * Formats a stored accounting tool enum value for UI display without altering stored values.
 */
export function formatAccountingToolDisplay(tool, fallback = "None") {
  const clean = String(tool || "").trim();
  if (!clean) return fallback;
  const low = clean.toLowerCase();
  if (low === "quickbooks") return "QuickBooks";
  if (low === "freeagent") return "FreeAgent";
  if (low === "sage") return "Sage";
  return clean;
}

/**
 * Formats an accounting/CRM tool identifier into a human-friendly display label.
 */
export function formatConnectionToolLabel(tool) {
  if (!tool || tool === "None") return "";
  if (tool === "Quickbooks") return "QuickBooks Online";
  if (tool === "Freeagent" || String(tool).toLowerCase() === "freeagent") return "FreeAgent";
  if (tool === "Sage" || String(tool).toLowerCase() === "sage") return "Sage";
  if (tool === "Monday") return "Monday.com";
  if (tool === "Zoho") return "Zoho CRM";
  return tool;
}

/**
 * Builds the default email requesting a client user to log into Pulse and connect their tools.
 */
export function buildConnectionEmailContent({ contactName, accountingTool, crmTool }) {
  const firstName = String(contactName || "").trim().split(/\s+/)[0] || "there";
  const accLabel = formatConnectionToolLabel(accountingTool);
  const crmLabel = formatConnectionToolLabel(crmTool);

  let toolSentence = "";
  if (accLabel && crmLabel) {
    toolSentence = `We're setting up Pulse for you, and need to create a link to your accounting (${accLabel}) and CRM (${crmLabel}) tools.`;
  } else if (accLabel) {
    toolSentence = `We're setting up Pulse for you, and need to create a link to your accounting tool (${accLabel}).`;
  } else if (crmLabel) {
    toolSentence = `We're setting up Pulse for you, and need to create a link to your CRM tool (${crmLabel}).`;
  } else {
    toolSentence = "We're setting up Pulse for you, and need to create a link to your tools.";
  }

  const subject = "Pulse setup: Please connect your tools";
  const body = [
    `Dear ${firstName},`,
    "",
    toolSentence,
    "",
    "To do this, please log in to Pulse by following this link:",
    "",
    "https://app.pulsedashboard.co.uk/pulse",
    "",
    "Then choose the service that drives your email account (eg Google or Microsoft), and approve the connection to Pulse.",
    "",
    "Once this is done, just follow the on-screen instructions to authorise the connections to the tools you use.",
    "",
    "Please reply to this email with any questions.",
    "",
    "Thanks,",
    "The Pulse Team",
  ].join("\n");

  return { subject, body };
}

export const VAR_RETAINER_PREFIX = "[VarRetainer]";

const VAR_RET_MONTHS_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const VAR_RET_MONTHS_MAP = {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
  jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
};

function parseVarRetSheetDate_(val) {
  if (!val && val !== 0) return null;
  if (val instanceof Date) return isNaN(val.getTime()) ? null : val;
  const s = String(val).trim();
  if (!s || s === "-" || s === "(blank)") return null;
  if (/^\d{5}(?:\.\d+)?$/.test(s)) {
    const num = parseFloat(s);
    if (num > 20000 && num < 90000) {
      const utc = new Date(Math.round((num - 25569) * 86400 * 1000));
      return new Date(utc.getUTCFullYear(), utc.getUTCMonth(), utc.getUTCDate());
    }
  }
  const m = s.match(/^(\d{1,2})-([A-Za-z]{3})-(\d{2,4})$/);
  if (m) {
    const mi = VAR_RET_MONTHS_MAP[m[2].toLowerCase()];
    if (mi === undefined) return null;
    let yr = parseInt(m[3], 10);
    if (m[3].length === 2) yr += yr <= 69 ? 2000 : 1900;
    return new Date(yr, mi, parseInt(m[1], 10));
  }
  const iso = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (iso) {
    return new Date(parseInt(iso[1], 10), parseInt(iso[2], 10) - 1, parseInt(iso[3], 10));
  }
  const d = new Date(s);
  return isNaN(d.getTime()) ? null : d;
}

function fmtVarRetSheetDate_(d) {
  if (!(d instanceof Date) || isNaN(d.getTime())) return "";
  return `${d.getDate()}-${VAR_RET_MONTHS_SHORT[d.getMonth()]}-${d.getFullYear()}`;
}

/**
 * Parses a Confirmed!AE / Pipeline!AE `[VarRetainer]` metadata tag using linear-time string splitting.
 * Format: `[VarRetainer] <SeriesName> | baseRev:<num> | baseDC:<num> | end:<DD-MMM-YYYY> | day:<1-31> | override:<rev|dc|both>`
 */
export function parseVariableRetainerTag(aeVal) {
  if (aeVal === null || aeVal === undefined) return null;
  let raw = String(aeVal).trim();
  if (!raw) return null;
  if (raw.startsWith("'")) raw = raw.slice(1).trim();
  if (!raw.toLowerCase().startsWith(VAR_RETAINER_PREFIX.toLowerCase())) return null;

  const rest = raw.slice(VAR_RETAINER_PREFIX.length).trim();
  const segments = rest.split("|").map((s) => s.trim()).filter(Boolean);
  const seriesName = segments[0] && !segments[0].includes(":") ? segments[0] : "";

  let baseRev = 0;
  let baseDC = 0;
  let endDate = "31-Dec-2050";
  let sendDay = 28;
  let overrideRev = false;
  let overrideDc = false;

  const startIdx = seriesName ? 1 : 0;
  for (let i = startIdx; i < segments.length; i++) {
    const seg = segments[i];
    const colonIdx = seg.indexOf(":");
    if (colonIdx <= 0) continue;
    const key = seg.slice(0, colonIdx).trim().toLowerCase();
    const val = seg.slice(colonIdx + 1).trim();
    if (key === "baserev") {
      const n = parseFloat(val.replace(/[£$€,\s]/g, ""));
      if (!isNaN(n) && n >= 0) baseRev = Math.round(n * 100) / 100;
    } else if (key === "basedc") {
      const n = parseFloat(val.replace(/[£$€,\s]/g, ""));
      if (!isNaN(n) && n >= 0) baseDC = Math.round(n * 100) / 100;
    } else if (key === "end") {
      if (val) {
        const parsed = parseVarRetSheetDate_(val);
        endDate = parsed ? fmtVarRetSheetDate_(parsed) : val;
      }
    } else if (key === "day") {
      const d = parseInt(val, 10);
      if (!isNaN(d) && d >= 1 && d <= 31) sendDay = d;
    } else if (key === "override") {
      const ov = val.toLowerCase();
      if (ov === "both") {
        overrideRev = true;
        overrideDc = true;
      } else if (ov === "rev") {
        overrideRev = true;
      } else if (ov === "dc") {
        overrideDc = true;
      }
    }
  }

  const parsedEnd = parseVarRetSheetDate_(endDate);
  const noEndDate = !endDate || String(endDate).includes("2050") || (parsedEnd ? parsedEnd.getFullYear() >= 2050 : false);

  return {
    seriesName,
    baseRev,
    baseDC,
    endDate: noEndDate ? "31-Dec-2050" : endDate,
    noEndDate,
    sendDay,
    overrideRev,
    overrideDc,
    raw,
  };
}

/**
 * Formats a `[VarRetainer]` tag for Confirmed!AE / Pipeline!AE and sanitizes against formula injection.
 */
export function formatVariableRetainerTag({
  seriesName = "",
  baseRev = 0,
  baseDC = 0,
  endDate = "31-Dec-2050",
  noEndDate = false,
  sendDay = 28,
  overrideRev = false,
  overrideDc = false,
} = {}) {
  const cleanName = String(seriesName || "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\|/g, "-")
    .trim();
  const revNum = Math.round((parseFloat(String(baseRev ?? 0).replace(/[£$€,\s]/g, "")) || 0) * 100) / 100;
  const dcNum = Math.round((parseFloat(String(baseDC ?? 0).replace(/[£$€,\s]/g, "")) || 0) * 100) / 100;
  const parsedEnd = noEndDate ? null : parseVarRetSheetDate_(endDate);
  const endStr = (noEndDate || !endDate || (parsedEnd && parsedEnd.getFullYear() >= 2050))
    ? "31-Dec-2050"
    : (parsedEnd ? fmtVarRetSheetDate_(parsedEnd) : String(endDate).replace(/\|/g, "-").trim());
  const dayInt = parseInt(String(sendDay), 10);
  const safeDay = !isNaN(dayInt) && dayInt >= 1 && dayInt <= 31 ? dayInt : 28;

  const parts = [
    `${VAR_RETAINER_PREFIX} ${cleanName}`.trim(),
    `baseRev:${revNum}`,
    `baseDC:${dcNum}`,
    `end:${endStr}`,
    `day:${safeDay}`,
  ];
  if (overrideRev && overrideDc) parts.push("override:both");
  else if (overrideRev) parts.push("override:rev");
  else if (overrideDc) parts.push("override:dc");

  return sanitizeFormulaInput(parts.join(" | "));
}

/**
 * Returns true if a sheet row array or parsed job object represents a Variable Retainer monthly row.
 */
export function isVariableRetainerRow(rowOrJob) {
  if (!rowOrJob) return false;
  if (Array.isArray(rowOrJob)) {
    const typeStr = String(rowOrJob[35] || "").trim().toLowerCase();
    if (!typeStr.includes("retainer")) return false;
    return parseVariableRetainerTag(rowOrJob[30]) !== null;
  }
  if (rowOrJob.isVariableRetainer === true) return true;
  const typeStr = String(rowOrJob.projectRetainer || rowOrJob.type || "").trim().toLowerCase();
  if (!typeStr.includes("retainer")) return false;
  if (rowOrJob.varRetainerMeta && rowOrJob.varRetainerMeta.seriesName !== undefined) return true;
  const aeVal = rowOrJob.splitStr ?? rowOrJob.unevenSplit ?? "";
  return parseVariableRetainerTag(aeVal) !== null;
}

/**
 * Returns true ONLY for standard fixed-schedule Retainer rows (excludes Variable Retainer rows).
 */
export function isFixedScheduleRetainer(rowOrJob) {
  if (!rowOrJob) return false;
  const typeStr = Array.isArray(rowOrJob)
    ? String(rowOrJob[35] || "").trim().toLowerCase()
    : String(rowOrJob.projectRetainer || rowOrJob.type || "").trim().toLowerCase();
  if (!typeStr.includes("retainer")) return false;
  return !isVariableRetainerRow(rowOrJob);
}

/**
 * Formats a variable retainer month's Job Name: `<SeriesName> - MMM YYYY`.
 */
export function formatVarRetainerMonthJobName(seriesName, dateObj) {
  const cleanSeries = String(seriesName || "").trim();
  const d = dateObj instanceof Date ? dateObj : parseVarRetSheetDate_(dateObj);
  if (!d || isNaN(d.getTime())) return cleanSeries;
  const label = `${VAR_RET_MONTHS_SHORT[d.getMonth()]} ${d.getFullYear()}`;
  return cleanSeries ? `${cleanSeries} - ${label}` : label;
}

/**
 * Groups variable retainer monthly items by `(norm(client), norm(seriesName))` chronologically.
 * Returns `{ seriesList, nonVariableItems }`.
 */
export function groupVariableRetainerSeries(items = []) {
  const map = Object.create(null);
  const nonVariableItems = [];

  for (const item of items) {
    if (!item) continue;
    const tag = item.varRetainerMeta || parseVariableRetainerTag(item.splitStr ?? item.unevenSplit ?? "");
    const isVar = Boolean(item.isVariableRetainer || (String(item.projectRetainer || "").toLowerCase().includes("retainer") && tag));
    if (!isVar || !tag) {
      nonVariableItems.push(item);
      continue;
    }
    const client = String(item.client || "").trim();
    const seriesName = tag.seriesName || String(item.jobName || "").replace(/\s*-\s*[A-Za-z]{3}\s+\d{4}$/, "").trim();
    const cKey = client.toLowerCase();
    const sKey = seriesName.toLowerCase();
    if (!cKey || !sKey || cKey === "__proto__" || sKey === "__proto__") {
      nonVariableItems.push(item);
      continue;
    }
    const mapKey = `${cKey}|||${sKey}`;
    if (!Object.prototype.hasOwnProperty.call(map, mapKey)) {
      map[mapKey] = {
        key: mapKey,
        client,
        seriesName,
        items: [],
      };
    }
    map[mapKey].items.push({ ...item, varRetainerMeta: tag });
  }

  const seriesList = Object.values(map).map((group) => {
    group.items.sort((a, b) => {
      const da = parseVarRetSheetDate_(a.startDate);
      const db = parseVarRetSheetDate_(b.startDate);
      const ta = da ? da.getTime() : 0;
      const tb = db ? db.getTime() : 0;
      if (ta !== tb) return ta - tb;
      return (a.rowNumber || a.rowNum || 0) - (b.rowNumber || b.rowNum || 0);
    });
    const latest = group.items[group.items.length - 1];
    const first = group.items[0];
    const meta = latest?.varRetainerMeta || {};
    return {
      ...group,
      baseRev: meta.baseRev ?? 0,
      baseDC: meta.baseDC ?? 0,
      endDate: meta.endDate || "31-Dec-2050",
      noEndDate: Boolean(meta.noEndDate),
      sendDay: meta.sendDay || 28,
      startDate: first?.startDate || "",
      latestItem: latest,
      firstItem: first,
    };
  });

  return { seriesList, nonVariableItems };
}

/**
 * Extracts flat invoice and expense slot arrays from either a PMA job (`job.rows`)
 * or a Portal job (`job.invoices` / `job.directExpenses`).
 */
export function extractJobRawSlotsForEligibility(job) {
  if (!job || typeof job !== "object") return { invoices: [], expenses: [] };
  if (Array.isArray(job.rows) && job.rows.length > 0) {
    const invoices = [];
    const expenses = [];
    for (const r of job.rows) {
      if (!r || typeof r !== "object") continue;
      if (Array.isArray(r.invoiceSlots)) invoices.push(...r.invoiceSlots);
      else if (Array.isArray(r.invoices)) invoices.push(...r.invoices);
      if (Array.isArray(r.expenseSlots)) expenses.push(...r.expenseSlots);
      else if (Array.isArray(r.directExpenses)) expenses.push(...r.directExpenses);
    }
    return { invoices, expenses };
  }
  return {
    invoices: Array.isArray(job.invoices) ? job.invoices : [],
    expenses: Array.isArray(job.directExpenses) ? job.directExpenses : [],
  };
}

/**
 * Evaluates whether an existing Confirmed or Pipeline job can be converted into a
 * Variable-Rate Retainer, enforcing the single-month actuals limit (max 1 calendar
 * month of real invoices and expenses, grouping part-paid companion tranches by ref).
 */
export function evaluateVariableRetainerConversionEligibility({
  isVariableRetainer = false,
  isVariableRetainerSeries = false,
  isPipeline = false,
  isReadOnly = false,
  isCrmDeal = false,
  copiedToConf = false,
  hasExternalSheetLinks = false,
  invoices = [],
  expenses = [],
  isAdmin = true,
} = {}) {
  const parseMoneyLocal_ = (v) => {
    const n = parseFloat(String(v ?? "").replace(/[£$€,\s]/g, ""));
    return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
  };
  const toYm_ = (d) => {
    if (!(d instanceof Date) || isNaN(d.getTime())) return null;
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
  };
  const formatYmLabel_ = (ym) => {
    const parts = String(ym || "").split("-");
    const yr = parseInt(parts[0], 10);
    const mo = parseInt(parts[1], 10);
    if (!yr || !mo || mo < 1 || mo > 12) return String(ym || "");
    return `${VAR_RET_MONTHS_SHORT[mo - 1]} ${yr}`;
  };

  const realInvoices = [];
  const invGroupsByRef = new Map();
  const ungroupedInvs = [];

  for (const rawInv of Array.isArray(invoices) ? invoices : []) {
    if (!rawInv || rawInv.isDeleted) continue;
    const ref = stripSheetTextEscape(String(rawInv.ref ?? rawInv.invoice_ref ?? rawInv.invoiceNo ?? "").trim());
    const amt = parseMoneyLocal_(rawInv.amount);
    const dateRaw = rawInv.sendDate ?? rawInv.sentDate ?? rawInv.send_date ?? "";
    const dateStr = String(dateRaw ?? "").trim();
    const status = String(rawInv.status ?? "").trim();
    const statusLower = status.toLowerCase();
    const rech = parseMoneyLocal_(rawInv.ofWhichRechgd ?? rawInv.of_which_recharged);
    const days = String(rawInv.days ?? rawInv.daysToPay ?? rawInv.days_to_pay ?? "").trim();
    const costMonth = String(rawInv.costMonth ?? rawInv.cost_month ?? "").trim();

    if (!ref && amt === 0 && !dateStr && !status && rech === 0) continue;

    const isReal = Boolean(
      (ref && !isPlaceholderInvoice(ref, status)) ||
      statusLower.includes("sent") ||
      statusLower.includes("paid")
    );
    if (!isReal) continue;

    const parsedDate = parseVarRetSheetDate_(dateRaw);
    const normInv = {
      amount: amt,
      ref,
      sendDate: parsedDate ? fmtVarRetSheetDate_(parsedDate) : dateStr,
      sentDate: parsedDate ? fmtVarRetSheetDate_(parsedDate) : dateStr,
      days: days || "30",
      daysToPay: days || "30",
      status,
      ofWhichRechgd: rech,
      costMonth,
      ...(rawInv.accounting_invoice_id ? { accounting_invoice_id: rawInv.accounting_invoice_id } : {}),
      ...(Array.isArray(rawInv.accounting_line_ids) && rawInv.accounting_line_ids.length > 0
        ? { accounting_line_ids: [...rawInv.accounting_line_ids] }
        : {}),
      ...(rawInv.cell_notes ? { cell_notes: rawInv.cell_notes } : {}),
      ...(rawInv.field_notes ? { field_notes: rawInv.field_notes } : {}),
    };
    realInvoices.push(normInv);

    const entry = { parsedDate, statusLower };
    if (ref && !isPlaceholderInvoice(ref, status)) {
      const refKey = ref.toUpperCase();
      if (!invGroupsByRef.has(refKey)) invGroupsByRef.set(refKey, []);
      invGroupsByRef.get(refKey).push(entry);
    } else {
      ungroupedInvs.push(entry);
    }
  }

  const monthSet = new Set();
  for (const entries of invGroupsByRef.values()) {
    const nonBalanceDates = entries
      .filter((e) => !e.statusLower.includes("balance") && e.parsedDate)
      .map((e) => e.parsedDate);
    const candidateDates = nonBalanceDates.length > 0
      ? nonBalanceDates
      : entries.filter((e) => e.parsedDate).map((e) => e.parsedDate);
    if (candidateDates.length > 0) {
      candidateDates.sort((a, b) => a.getTime() - b.getTime());
      const ym = toYm_(candidateDates[0]);
      if (ym) monthSet.add(ym);
    }
  }
  for (const entry of ungroupedInvs) {
    const ym = toYm_(entry.parsedDate);
    if (ym) monthSet.add(ym);
  }

  const realExpenses = [];
  for (const rawExp of Array.isArray(expenses) ? expenses : []) {
    if (!rawExp || rawExp.isDeleted) continue;
    const desc = stripSheetTextEscape(String(rawExp.desc ?? rawExp.description ?? "").trim());
    const amt = parseMoneyLocal_(rawExp.amount);
    const dateRaw = rawExp.recDate ?? rawExp.date ?? rawExp.received_date ?? "";
    const dateStr = String(dateRaw ?? "").trim();
    const status = String(rawExp.status ?? "").trim();
    const statusLower = status.toLowerCase();
    const id = stripSheetTextEscape(String(rawExp.appId ?? rawExp.transactionId ?? rawExp.external_app_id ?? "").trim());
    const vat = String(rawExp.vat ?? rawExp.vat_applicable ?? "Yes").trim() || "Yes";
    const days = String(rawExp.days ?? rawExp.daysToPay ?? rawExp.days_to_pay ?? "").trim();

    if (!desc && amt === 0 && !dateStr && !status && !id) continue;

    const isReal = Boolean(
      (id && !isPlaceholderExpense(id, desc, status)) ||
      statusLower === "paid" ||
      statusLower === "received" ||
      statusLower.includes("part-paid")
    );
    if (!isReal) continue;

    const parsedDate = parseVarRetSheetDate_(dateRaw);
    const ym = toYm_(parsedDate);
    if (ym) monthSet.add(ym);

    const formattedDate = parsedDate ? fmtVarRetSheetDate_(parsedDate) : dateStr;
    realExpenses.push({
      desc,
      description: desc,
      amount: amt,
      vat,
      recDate: formattedDate,
      date: formattedDate,
      days: days || "30",
      daysToPay: days || "30",
      status,
      appId: id,
      transactionId: id,
      ...(rawExp.accounting_direct_cost_id ? { accounting_direct_cost_id: rawExp.accounting_direct_cost_id } : {}),
      ...(rawExp.cell_notes ? { cell_notes: rawExp.cell_notes } : {}),
      ...(rawExp.field_notes ? { field_notes: rawExp.field_notes } : {}),
    });
  }

  const actualMonths = Array.from(monthSet).sort();
  const actualMonthLabels = actualMonths.map(formatYmLabel_);
  const realInvoiceCount = invGroupsByRef.size + ungroupedInvs.length;
  const realExpenseCount = realExpenses.length;

  let eligible = true;
  let code = null;
  let reason = "";

  if (isReadOnly) {
    eligible = false;
    code = "READ_ONLY";
    reason = "Read-only sessions cannot modify jobs.";
  } else if (isVariableRetainer || isVariableRetainerSeries) {
    eligible = false;
    code = "ALREADY_VARIABLE";
    reason = "This job is already a variable-rate retainer.";
  } else if (isCrmDeal) {
    eligible = false;
    code = "CRM_SYNCED";
    reason = "CRM-synced jobs cannot be converted to a variable-rate retainer.";
  } else if (isPipeline && (copiedToConf === true || String(copiedToConf || "").trim().toLowerCase() === "yes")) {
    eligible = false;
    code = "ALREADY_CONFIRMED";
    reason = "Cannot convert a pipeline job that has already been confirmed.";
  } else if (hasExternalSheetLinks) {
    eligible = false;
    code = "EXTERNAL_LINKS";
    reason = isAdmin
      ? "Remove external Google Sheet links from this job before converting it to a variable retainer."
      : "Remove external links from this job before converting it to a variable-rate retainer.";
  } else if (actualMonths.length > 1) {
    eligible = false;
    code = "MULTIPLE_MONTHS";
    reason = `Cannot convert to a variable-rate retainer because assigned invoices and expenses span multiple months (${actualMonthLabels.join(", ")}). Only jobs with up to one month of assigned invoices and expenses can be converted.`;
  }

  return {
    eligible,
    code,
    reason,
    realInvoices,
    realExpenses,
    realInvoiceCount,
    realExpenseCount,
    actualMonths,
    actualMonthLabels,
    actualMonthYm: actualMonths[0] || null,
    actualMonthLabel: actualMonthLabels[0] || null,
  };
}

/**
 * Strict whitelist determining whether a cell is editable in the Cash tab.
 * @param {number} rowNum 1-based sheet row number (e.g. 4, 7, 36)
 * @param {number} colIdx 0-based column index (0 = A, 1 = B, 9 = J, etc.)
 */
export function isCashCellEditable(rowNum, colIdx) {
  if (isNaN(colIdx) || colIdx < 1 || colIdx > 240) return false;
  if (rowNum === 4 && colIdx === 1) return true;
  if (rowNum === 6 && colIdx === 1) return true;
  if (rowNum === 8 && colIdx === 1) return true;
  if (rowNum === 12 && colIdx === 1) return true;
  if (rowNum === 16 && colIdx === 1) return true;
  if (rowNum === 19 && colIdx === 1) return true;
  if (rowNum === 21 && colIdx === 1) return true;
  if (rowNum === 19 && colIdx === 9) return true;
  if (rowNum === 45 && colIdx === 1) return true;
  if (rowNum === 54 && colIdx === 1) return true;
  if (rowNum === 61 && colIdx === 1) return true;
  if (rowNum === 63 && colIdx === 1) return true;
  if (rowNum === 61 && colIdx === 9) return true;
  const adjustmentRows = [7, 9, 11, 13, 14, 15, 17, 19, 20, 21, 22, 25, 27, 29, 30];
  if (adjustmentRows.includes(rowNum)) return true;
  if (rowNum === 36) return true;
  return false;
}

/**
 * Resolves the editable primary sheet metadata for Confirmed or Pipeline jobs,
 * strictly preferring the canonical editable tab before formula-mirror tabs.
 */
export function resolveEditableJobSheetMeta(sheetMetaList, tabType) {
  const list = Array.isArray(sheetMetaList) ? sheetMetaList : [];
  const isConf = String(tabType || "").trim().toLowerCase() === "confirmed";
  if (isConf) {
    return (
      list.find((s) => s?.properties?.title === "Confirmed") ||
      list.find((s) => s?.properties?.title === "ConfCalcs") ||
      null
    );
  }
  return (
    list.find((s) => s?.properties?.title === "Pipeline") ||
    list.find((s) => s?.properties?.title === "PipeCalcs") ||
    null
  );
}

/**
 * Checks whether a job row contains any non-empty invoice or direct expense slot cells,
 * excluding separator columns (AO=40, BW=74) and formula columns (BK:BV=62..73).
 */
export function rowHasJobSlotData(row, isConfirmedTab = true) {
  if (!Array.isArray(row)) return false;
  const invEndCol = isConfirmedTab ? 61 : 59;
  for (let c = 41; c <= invEndCol; c++) {
    if (String(row[c] ?? "").trim() !== "") return true;
  }
  for (let c = 75; c <= 95; c++) {
    if (String(row[c] ?? "").trim() !== "") return true;
  }
  return false;
}

/**
 * Determines whether a candidate row directly beneath a parent job is a contiguous
 * overflow/retainer child row (matching either parent identity or unnamed slot/anchor data)
 * with blank job-level revenue/direct-cost/start-date fields.
 */
export function isContiguousJobChildRow({
  row,
  candidateRowNum = null,
  parentClient = "",
  parentJobName = "",
  altParentClient = "",
  altParentJobName = "",
  isConfirmedTab = true,
  isJobCosting = false,
  anchorRowSet = null,
  cols = null,
}) {
  if (!Array.isArray(row)) return false;
  const clientIdx = cols?.client ?? 0;
  const jobNameIdx = cols?.jobName ?? 1;
  const revIdx = cols?.revenue ?? 32;
  const dcIdx = cols?.directCosts ?? 33;
  const startIdx = cols?.startDate ?? 37;
  const jobRevIdx = cols?.jobRevenue ?? 8;
  const jobStartIdx = cols?.jobStartDate ?? 5;
  const rechIdx = 17;

  const rClient = String(row[clientIdx] ?? "").trim();
  const rJobName = String(row[jobNameIdx] ?? "").trim();
  const isBlankIdentity = rClient === "" && rJobName === "";
  const hasSlotContent = rowHasJobSlotData(row, isConfirmedTab);
  const isAnchorChild = Boolean(
    anchorRowSet && Number.isFinite(candidateRowNum) && anchorRowSet.has(candidateRowNum)
  );
  const norm = (v) => String(v ?? "").trim().toLowerCase();
  const hasNonBlankIdentity = !isBlankIdentity;
  const matchesPrimary =
    hasNonBlankIdentity &&
    norm(rClient) === norm(parentClient) &&
    norm(rJobName) === norm(parentJobName);
  const matchesAlt =
    hasNonBlankIdentity &&
    Boolean(altParentClient || altParentJobName) &&
    norm(rClient) === norm(altParentClient || parentClient) &&
    norm(rJobName) === norm(altParentJobName || parentJobName);

  const isNamedSameJob = matchesPrimary || matchesAlt;
  const isUnnamedOverflowChild = isBlankIdentity && (hasSlotContent || isAnchorChild);
  if (!isNamedSameJob && !isUnnamedOverflowChild) return false;

  const rRev = String(row[revIdx] ?? "").trim();
  const rDc = String(row[dcIdx] ?? "").trim();
  const rStart = String(row[startIdx] ?? "").trim();
  const rRech = isConfirmedTab ? String(row[rechIdx] ?? "").trim() : "";
  const rechEmptyOrZero =
    rRech === "" || Math.abs(parseFloat(rRech.replace(/[£$€,\s]/g, "")) || 0) <= 0.001;

  if (isJobCosting) {
    const revOk = rRev === "" || (rRev.startsWith("=") && String(row[jobRevIdx] ?? "").trim() === "");
    const dcOk = rDc === "" || rDc.startsWith("=");
    const startOk = rStart === "" || (rStart.startsWith("=") && String(row[jobStartIdx] ?? "").trim() === "");
    return revOk && dcOk && startOk && rechEmptyOrZero;
  }
  return rRev === "" && rDc === "" && rStart === "" && rechEmptyOrZero;
}

/**
 * Determine whether a `clients` table row represents an active (non-archived, non-inactive, non-suspended) tenant.
 * Respects `metadata.statusOverride` and treats empty/missing status as `"live"` to match existing parity checks.
 * @param {object} clientRow
 * @returns {boolean}
 */
export function isActiveClientRow(clientRow) {
  const effStatus = String(clientRow?.metadata?.statusOverride || clientRow?.status || "live")
    .trim()
    .toLowerCase();
  return !["inactive", "archived", "suspended"].includes(effStatus);
}

/**
 * Execute an async mapper over `items` with bounded concurrency, preserving index order.
 * @template T, R
 * @param {T[]} items
 * @param {number} concurrency
 * @param {(item: T, index: number) => Promise<R>} fn
 * @returns {Promise<R[]>}
 */
export async function mapWithConcurrency(items, concurrency, fn) {
  const list = Array.isArray(items) ? items : [];
  if (list.length === 0) return [];
  const workerCount = Math.max(1, Math.min(Number(concurrency) || 1, list.length));
  const results = new Array(list.length);
  let nextIndex = 0;

  async function worker() {
    while (true) {
      const idx = nextIndex++;
      if (idx >= list.length) return;
      results[idx] = await fn(list[idx], idx);
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}

const ACTIONABLE_CLIENT_ALERT_KEYS = new Set([
  "invoiceDashboardDiscr",
  "contractorsDashboardDiscr",
  "passThroughDashboardDiscr",
  "expenseDashboardDiscr",
  "crmPipeDashDiscr",
  "crmPipeAppDiscr",
  "crmConfDashDiscr",
  "crmConfAppDiscr",
]);

function getClientAssignedSet_(assignedByClient, normClient) {
  if (!normClient || !assignedByClient || typeof assignedByClient !== "object") return null;
  for (const [k, s] of Object.entries(assignedByClient)) {
    if (String(k || "").trim().toLowerCase() === normClient) return s;
  }
  return null;
}

/**
 * Checks whether an invoice/expense ID has been optimistically assigned for a specific client,
 * strictly enforcing tenant isolation and normalizing leading "#" prefixes.
 */
export function isAssignedIdForClient(id, clientName, assignedByClient, assignedAppIds) {
  if (id === null || id === undefined || id === "") return false;
  const s = String(id).trim();
  const clean = s.replace(/^#/, "");
  if (!clean && !s) return false;
  const normClient = String(clientName || "").trim().toLowerCase();

  if (normClient) {
    const clientSet = getClientAssignedSet_(assignedByClient, normClient);
    if (clientSet instanceof Set) {
      if (clientSet.has(id) || clientSet.has(s) || clientSet.has(clean)) return true;
      if (!isNaN(Number(clean)) && clean !== "" && clientSet.has(Number(clean))) return true;
    }
    if (assignedAppIds instanceof Set) {
      if (assignedAppIds.has(`${normClient}::${clean}`) || assignedAppIds.has(`${normClient}::${s}`)) return true;
    }
    return false;
  }

  if (assignedAppIds instanceof Set) {
    if (assignedAppIds.has(id) || assignedAppIds.has(s) || assignedAppIds.has(clean)) return true;
    if (!isNaN(Number(clean)) && clean !== "" && assignedAppIds.has(Number(clean))) return true;
  }
  return false;
}

/**
 * Counts unique normalized IDs in `idList` that have been optimistically assigned for `clientName`.
 */
export function countAssignedActiveIds(idList, clientName, assignedByClient, assignedAppIds) {
  if (!Array.isArray(idList) || idList.length === 0) return 0;
  const seen = new Set();
  let matched = 0;
  for (const rawId of idList) {
    if (rawId === null || rawId === undefined || rawId === "") continue;
    const norm = String(rawId).trim().replace(/^#/, "").toLowerCase();
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    if (isAssignedIdForClient(rawId, clientName, assignedByClient, assignedAppIds)) {
      matched++;
    }
  }
  return matched;
}

/**
 * Canonical client badge / total discrepancy counter shared across UI views.
 * Uses category-scoped expense IDs so contractor placements never deduct from pass-through flags.
 */
export function computeClientVisibleAlertCount(
  client,
  {
    assignedByClient = {},
    assignedAppIds = null,
    isAdmin = false,
    adminOnlyFlagKeys = ADMIN_ONLY_FLAG_KEYS,
  } = {}
) {
  if (!client || typeof client !== "object") return 0;
  const cName = client.clientName || "";
  const hasScopedExpenses =
    Array.isArray(client.activeContractorExpenseIds) || Array.isArray(client.activePassThroughExpenseIds);

  const validContrExp = countAssignedActiveIds(
    client.activeContractorExpenseIds || [],
    cName,
    assignedByClient,
    assignedAppIds
  );
  const validPtExp = countAssignedActiveIds(
    client.activePassThroughExpenseIds || [],
    cName,
    assignedByClient,
    assignedAppIds
  );
  let remLegacyExp = countAssignedActiveIds(
    client.activeExpenseIds || [],
    cName,
    assignedByClient,
    assignedAppIds
  );
  const validInv = countAssignedActiveIds(
    client.activeInvoiceIds || [],
    cName,
    assignedByClient,
    assignedAppIds
  );

  let clientTotal = 0;
  for (const [flagKey, isSet] of Object.entries(client.flags || {})) {
    if (!isSet) continue;
    if (isRetiredAlertType(flagKey)) continue;
    if (!isAdmin && adminOnlyFlagKeys?.has?.(flagKey)) continue;
    let count = client.alertCounts?.[flagKey] || 0;
    if (ACTIONABLE_CLIENT_ALERT_KEYS.has(flagKey)) {
      if (flagKey === "contractorsDashboardDiscr") {
        const deduct = hasScopedExpenses
          ? Math.min(count, validContrExp)
          : Math.min(count, remLegacyExp);
        count -= deduct;
        if (!hasScopedExpenses) remLegacyExp -= deduct;
      } else if (flagKey === "passThroughDashboardDiscr") {
        const deduct = hasScopedExpenses
          ? Math.min(count, validPtExp)
          : Math.min(count, remLegacyExp);
        count -= deduct;
        if (!hasScopedExpenses) remLegacyExp -= deduct;
      } else if (flagKey === "expenseDashboardDiscr") {
        const deduct = Math.min(count, remLegacyExp);
        count -= deduct;
        remLegacyExp -= deduct;
      } else if (flagKey === "invoiceDashboardDiscr") {
        count = Math.max(0, count - validInv);
      }
      clientTotal += count;
    } else {
      clientTotal += count > 0 ? count : 0;
    }
  }
  return clientTotal;
}

/**
 * Computes the 3-state banner presentation for non-actionable ("info") alert analysis panels.
 * Separates true verification failures ("issue") from normal active alerts ("awaiting_action")
 * and resolved/passing checks ("ok"). Follows Rule 11 (sentence case) & Rule 13 (non-admin opacity).
 */
export function getNoActionAnalysisBanner(flagType, displayedResults = [], rawAnalysis = null, isAdmin = true) {
  const results = Array.isArray(displayedResults) ? displayedResults : [];
  const hasIssue = results.length > 0
    ? results.some(r => r?.status === "issue")
    : (rawAnalysis?.overallOk === false);
  const hasAwaitingAction = !hasIssue && (
    results.length > 0
      ? results.some(r => r?.status === "awaiting_action")
      : Boolean(rawAnalysis?.hasAwaitingAction)
  );

  if (hasIssue) {
    return {
      tone: "issue",
      overallOk: false,
      bg: "#fbe9e7",
      color: "#bf360c",
      border: "#ffccbc",
      text: "⚠ Issues found – review below",
    };
  }
  if (hasAwaitingAction) {
    let text = "Verified – awaiting follow-up action";
    if (flagType === "invoiceStaleUnsentChanges") {
      text = "Date updated – placeholder still awaiting invoice";
    } else if (flagType === "expenseUnreconGaps") {
      text = "Date updated – placeholder still awaiting expense";
    } else if (flagType === "expenseAdded") {
      text = isAdmin
        ? "New vendor added to Outgoings – review if expected"
        : "New vendor added to Expenses – review if expected";
    }
    return {
      tone: "awaiting_action",
      overallOk: true,
      bg: "#eff6ff",
      color: "#1d4ed8",
      border: "#bfdbfe",
      text,
    };
  }
  return {
    tone: "ok",
    overallOk: true,
    bg: "#e8f5e9",
    color: "#2e7d32",
    border: "#c8e6c9",
    text: "✓ Everything looks correct",
  };
}

export const JOB_NEW_BADGE_DAYS = 7;

export const ALLOWED_CLIENT_JOB_CREATION_ORIGINS = new Set(["manual", "duplicate", "renewal"]);

export const ALLOWED_JOB_ADDED_SOURCES = new Set([
  "manual",
  "promoted",
  "crm",
  "crm_promoted",
  "invoice",
  "duplicate",
  "renewal",
  "unconfirmed",
]);

/**
 * Returns today's local calendar date in ISO "YYYY-MM-DD" format.
 */
export function getTodayLocalIsoDate(now = new Date()) {
  const d = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  const y = String(d.getFullYear()).padStart(4, "0");
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/**
 * Formats any date representation as compact zero-padded "dd-Mmm-yy" (e.g. "04-Dec-26"),
 * or "—" when blank/sentinel.
 */
export function formatCompactDateDdMmmYy(dateVal) {
  if (dateVal === null || dateVal === undefined || dateVal === "") return "—";
  if (isNoEndDateSentinel(dateVal)) return "—";
  const d = parseSheetDate(dateVal);
  if (!d) {
    const s = String(dateVal).trim();
    return s && s !== "-" ? s : "—";
  }
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const dd = String(d.getDate()).padStart(2, "0");
  const mmm = months[d.getMonth()];
  const yy = String(d.getFullYear()).slice(-2);
  return `${dd}-${mmm}-${yy}`;
}

/**
 * Validates client-supplied job creation origin against the safe allowlist
 * (server-only origins such as "promoted", "crm", "invoice" are rejected).
 */
export function normalizeClientJobCreationOrigin(raw, fallback = "manual") {
  const normFallback = ALLOWED_CLIENT_JOB_CREATION_ORIGINS.has(String(fallback || "").trim().toLowerCase())
    ? String(fallback).trim().toLowerCase()
    : "manual";
  const norm = String(raw || "").trim().toLowerCase();
  return ALLOWED_CLIENT_JOB_CREATION_ORIGINS.has(norm) ? norm : normFallback;
}

/**
 * Builds canonical `_addedMeta` payload for `pulse_jobs.extra_fields._addedMeta`.
 */
export function buildJobAddedMeta(source = "manual", at = new Date()) {
  const norm = String(source || "").trim().toLowerCase();
  const safeSource = ALLOWED_JOB_ADDED_SOURCES.has(norm) ? norm : "manual";
  const dt = at instanceof Date ? at : new Date(at);
  const safeIso = !Number.isNaN(dt.getTime()) ? dt.toISOString() : new Date().toISOString();
  return { source: safeSource, at: safeIso };
}

/**
 * Computes "New" badge visibility, concise origin label ("how"), and tooltip
 * for a job row in both PMA and Pulse Portal. Never relies on raw `createdAt` alone
 * so historical backfilled rows are not falsely marked as new.
 */
export function resolveJobAddedBadgeInfo(
  job,
  { isCrmDeal = false, crmDisplayName = "CRM", now = new Date(), newWindowDays = JOB_NEW_BADGE_DAYS, formatDate = formatCompactDateDdMmmYy } = {}
) {
  const statusStr = String(job?.tabName || job?.type || job?.status || job?.rows?.[0]?.tabName || "Confirmed").toLowerCase();
  const isConfirmed = !statusStr.includes("pipe");
  const rawDate = job?.dateConfirmed || job?.dateConf || job?.rows?.[0]?.dateConf || "";
  const formatted = typeof formatDate === "function" ? formatDate(rawDate) : formatCompactDateDdMmmYy(rawDate);
  const formattedDate = formatted === "—" ? "" : formatted;

  const refNow = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  let isNew = false;
  const addedTs = job?.addedAt ? Date.parse(job.addedAt) : NaN;
  if (Number.isFinite(addedTs)) {
    const diffMs = refNow.getTime() - addedTs;
    isNew = diffMs >= -86400000 && diffMs <= newWindowDays * 86400000;
  } else if (rawDate) {
    const parsedDate = parseSheetDate(rawDate);
    if (parsedDate) {
      const todayStart = new Date(refNow.getFullYear(), refNow.getMonth(), refNow.getDate()).getTime();
      const dateStart = new Date(parsedDate.getFullYear(), parsedDate.getMonth(), parsedDate.getDate()).getTime();
      const diffDays = Math.round((todayStart - dateStart) / 86400000);
      isNew = diffDays >= 0 && diffDays <= newWindowDays;
    }
  }

  const rawSrc = String(job?.addedSource || "").trim().toLowerCase();
  const sourceCode = ALLOWED_JOB_ADDED_SOURCES.has(rawSrc) ? rawSrc : (isCrmDeal ? "crm" : "");
  const crmName = crmDisplayName || "CRM";

  let sourceLabel = "";
  let howTooltip = "";
  switch (sourceCode) {
    case "manual":
      sourceLabel = "Manual";
      howTooltip = "Added manually";
      break;
    case "promoted":
      sourceLabel = "From pipeline";
      howTooltip = "Promoted from pipeline";
      break;
    case "crm":
      sourceLabel = crmName;
      howTooltip = `Synced from ${crmName}`;
      break;
    case "crm_promoted":
      sourceLabel = `${crmName} · pipeline`;
      howTooltip = `Promoted from pipeline via ${crmName}`;
      break;
    case "invoice":
      sourceLabel = "From invoice";
      howTooltip = "Created from invoice";
      break;
    case "duplicate":
      sourceLabel = "Duplicated";
      howTooltip = "Duplicated from existing job";
      break;
    case "renewal":
      sourceLabel = "Renewal";
      howTooltip = "Created as renewal";
      break;
    case "unconfirmed":
      sourceLabel = "From confirmed";
      howTooltip = "Moved back from confirmed";
      break;
    default:
      sourceLabel = "";
      howTooltip = "";
      break;
  }

  const datePrefix = isConfirmed
    ? (formattedDate ? `Confirmed on ${formattedDate}` : "Date confirmed")
    : (formattedDate ? `Added to pipeline on ${formattedDate}` : "Date added to pipeline");

  const tooltip = howTooltip ? `${datePrefix} · ${howTooltip}` : datePrefix;

  return {
    isNew,
    sourceCode,
    sourceLabel,
    tooltip,
  };
}

const INTERNAL_ERROR_LEAK_RE =
  /\b(?:pulse_[a-z0-9_]+|tenant_key_info|accounting_balance_sheet_snapshots|bank_recon_[a-z0-9_]+|master_sheet_grids|client_setup_state|system_config|ai_usage_logs|pgrst\d+|violates\s+(?:unique|foreign\s+key|check|not-null)\s+constraint|relation\s+["']?[a-z0-9_.]+["']?\s+does\s+not\s+exist|column\s+["']?[a-z0-9_.]+["']?\s+(?:of\s+relation|does\s+not\s+exist)|syntax\s+error\s+at\s+or\s+near|duplicate\s+key\s+value|supabase|postgrest|gaxios|econnrefused|etimedout)\b/i;

/**
 * Masks database schema/PostgREST/stack strings and Google spreadsheet jargon from error text
 * returned to non-admin callers.
 */
export function sanitizeNonAdminServerErrorMessage(rawMessage, fallbackMsg = "An unexpected error occurred.") {
  const msg = String(rawMessage || "").trim();
  if (!msg) return fallbackMsg;
  if (INTERNAL_ERROR_LEAK_RE.test(msg)) {
    return fallbackMsg;
  }
  return sanitizeSpreadsheetTerms(msg) || fallbackMsg;
}

/**
 * Formats caught API error messages strictly separating System Admin diagnostics from non-admin users.
 */
export function formatSafeApiError(err, sessionUser, fallbackMsg = "An unexpected error occurred.") {
  const isSysAdmin = Boolean(sessionUser && !sessionUser.isReadOnly && (sessionUser.isAdmin || sessionUser.role === "Admin"));
  if (isSysAdmin) {
    return err?.message || fallbackMsg;
  }
  if (err?.isPublicClientError === true && typeof err?.message === "string" && err.message.trim()) {
    return sanitizeNonAdminServerErrorMessage(err.message, fallbackMsg);
  }
  return fallbackMsg;
}

/**
 * Redacts cached integration status payloads consistently across both `/api/integrations/status`
 * and SSR `__NEXT_DATA__` hydration for non-admin sessions.
 */
export function redactIntegrationsStatusForUser(rawIntegrations, sessionUser, {
  allowPmaDetails = false,
  matchesClientFn = null,
} = {}) {
  if (!rawIntegrations || typeof rawIntegrations !== "object") return rawIntegrations;
  const isAdmin = Boolean(sessionUser && !sessionUser.isReadOnly && (sessionUser.isAdmin || sessionUser.role === "Admin"));
  const assignedList = Array.isArray(sessionUser?.assignedClients) ? sessionUser.assignedClients : [];

  const redactMetaObj = (meta, isXeroTool) => {
    if (!meta || typeof meta !== "object") return meta;
    const {
      availableTenants: _at,
      suggestedTenant: _st,
      azureTenantId: _azT,
      azureClientId: _azC,
      lastError: _le,
      ...rest
    } = meta;
    if (!allowPmaDetails) {
      delete rest.url;
      delete rest.driveId;
      delete rest.fileId;
      delete rest.siteUrl;
      delete rest.accountsServer;
      delete rest.apiDomain;
      delete rest.userEmail;
      delete rest.authorizedByPulseEmail;
    }
    return isXeroTool ? { ...rest, availableTenants: [] } : rest;
  };

  let allClients = Array.isArray(rawIntegrations.allClients) ? rawIntegrations.allClients : [];
  if (!isAdmin) {
    const matchName = typeof matchesClientFn === "function"
      ? matchesClientFn
      : (a, b) => String(a || "").trim().toLowerCase() === String(b || "").trim().toLowerCase();

    allClients = allClients
      .filter((c) => assignedList.some((assigned) => matchName(assigned, c?.clientName)))
      .map((c) => {
        const copy = { ...c };
        delete copy.autoUpdatesRow;
        delete copy.rowNumber;
        delete copy.clientSheetId;
        delete copy.masterSheetId;
        delete copy.reconSheetId;
        delete copy.reconId;
        delete copy.masterId;
        delete copy.lastError;
        if (copy.clientId && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(copy.clientId).trim())) {
          if (copy.pulseClientId) copy.clientId = copy.pulseClientId;
          else delete copy.clientId;
        }
        if (copy.integrations && typeof copy.integrations === "object") {
          const nextInts = { ...copy.integrations };
          for (const [tKey, tVal] of Object.entries(nextInts)) {
            if (!tVal || typeof tVal !== "object") continue;
            const { availableTenants: _at, suggestedTenant: _st, lastError: _le, metadata: tMeta, ...tRest } = tVal;
            const nextMeta = redactMetaObj(tMeta, tKey === "xero");
            nextInts[tKey] = {
              ...tRest,
              ...(tKey === "xero" ? { availableTenants: [] } : {}),
              ...(nextMeta !== undefined ? { metadata: nextMeta } : {}),
            };
          }
          copy.integrations = nextInts;
        }
        if (copy.accountingStatus) {
          const { availableTenants: _aat, suggestedTenant: _ast, lastError: _ale, metadata: aMeta, ...aRest } = copy.accountingStatus;
          copy.accountingStatus = {
            ...aRest,
            availableTenants: [],
            metadata: redactMetaObj(aMeta, true),
          };
        }
        if (copy.crmStatus && typeof copy.crmStatus === "object") {
          const { availableTenants: _cat, suggestedTenant: _cst, lastError: _cle, metadata: cMeta, ...cRest } = copy.crmStatus;
          copy.crmStatus = {
            ...cRest,
            ...(cMeta !== undefined ? { metadata: redactMetaObj(cMeta, false) } : {}),
          };
        }
        if (copy.automationHealth) {
          const redactHealthEntry = (entry) => {
            if (!entry || typeof entry !== "object") return entry;
            const next = { ...entry };
            delete next.lastError;
            delete next.error;
            delete next.reconError;
            if (typeof next.summary === "string") {
              next.summary = sanitizeSpreadsheetTerms(next.summary);
            }
            if (typeof next.signalFeedback === "string") {
              next.signalFeedback = sanitizeSpreadsheetTerms(next.signalFeedback);
            }
            return next;
          };
          copy.automationHealth = {
            crm: redactHealthEntry(copy.automationHealth.crm),
            accounting: redactHealthEntry(copy.automationHealth.accounting),
          };
        }
        if (typeof copy.error === "string") {
          copy.error = "Failed to load configuration.";
        }
        return copy;
      });
  }

  const sharedXero = isAdmin && rawIntegrations.sharedXero
    ? {
      ...rawIntegrations.sharedXero,
      availableTenants: rawIntegrations.sharedXero.availableTenants || [],
    }
    : null;

  if (!isAdmin) {
    return {
      success: rawIntegrations.success,
      allClients,
      sharedXero,
      ...(rawIntegrations.attentionCount !== undefined ? { attentionCount: rawIntegrations.attentionCount } : {}),
    };
  }

  return {
    ...rawIntegrations,
    allClients,
    sharedXero,
  };
}

export const ALERT_PRIORITY_TIERS = Object.freeze(["action_required", "financial_check", "info"]);

export const ALERT_PRIORITY_META = Object.freeze({
  action_required: {
    key: "action_required",
    label: "Action required",
    rank: 0,
    bg: "#fef2f2",
    color: "#b91c1c",
    border: "#fecaca",
  },
  financial_check: {
    key: "financial_check",
    label: "Financial check",
    rank: 1,
    bg: "#fffbeb",
    color: "#b45309",
    border: "#fde68a",
  },
  info: {
    key: "info",
    label: "Info",
    rank: 2,
    bg: "#eff6ff",
    color: "#1d4ed8",
    border: "#bfdbfe",
  },
});

const ACTION_REQUIRED_ALERT_TYPES = new Set([
  "autolog_error",
  "infinite_loop",
  "crm_wipe",
  "crm_sync_blocked",
  "external_sheet_sync_error",
  "accounting_cross_check_drift",
  "job_structure_error",
  "deleted_invoice",
  "deleted_expense",
  "retainer_shrink_blocked",
  "sheet_bridge_retainer_edit",
  "unmapped_pl_category",
  "ye_journal_review",
  "unlinked_commission_payee",
  "commission_payable_on_payment",
  "unconfigured_initial_tax_placeholder",
  "sub_zero_cash_dip",
  "tax_pot_shortfall",
  "closed_month_date_change",
  "invoiceDashboardDiscr",
  "contractorsDashboardDiscr",
  "passThroughDashboardDiscr",
  "expenseDashboardDiscr",
  "crmPipeDashDiscr",
  "crmPipeAppDiscr",
  "crmConfDashDiscr",
  "crmConfAppDiscr",
]);

const FINANCIAL_CHECK_ALERT_TYPES = new Set([
  "uninvoiced_revenue",
  "uninvoiced_new_job",
  "unreceived_expenses",
  "revenue_mismatch",
  "direct_costs_mismatch",
  "retainer_invoice",
  "part_paid_balance",
  "salary_forecast_in_actual_month",
  "stale_unrecon_gap",
  "stale_cash_recon_carryover",
  "fixed_depreciation_actuals_detected",
  "pipeline_confirmed_overlap",
  "unallocated_credit_note",
  "crm_override_conflict",
  "crm_override_stale",
]);

export const INFO_ALERT_TYPE_ORDER = [
  "invoiceStaleUnsentChanges",
  "retainerInvoicesCreated",
  "retainerInvoicesDeleted",
  "expenseUnreconGaps",
  "expenseAdded",
  "crmCopiedConfChecked",
  "crmCopiedConfUnchecked",
  "crmCopiedConfDelete",
];

const INFO_PRIORITY_ALERT_TYPES = new Set([
  "retroactive_outgoings_update",
  "crm_data_auto_corrected",
  "crm_override_superseded",
  "retainer_credit_adjusted_invoice",
  ...INFO_ALERT_TYPE_ORDER,
]);

export function getAlertPriorityTier(alertOrType) {
  const rawType = typeof alertOrType === "string"
    ? alertOrType
    : (alertOrType?.flagType || alertOrType?.alertType || alertOrType?.type || "");
  const cleanType = String(rawType || "").trim();
  if (ACTION_REQUIRED_ALERT_TYPES.has(cleanType)) return "action_required";
  if (FINANCIAL_CHECK_ALERT_TYPES.has(cleanType)) return "financial_check";
  if (INFO_PRIORITY_ALERT_TYPES.has(cleanType)) return "info";
  if (typeof alertOrType === "object" && alertOrType) {
    if (alertOrType.isInfo || alertOrType.category === "informational") return "info";
    if (alertOrType.category === "discrepancy") return "action_required";
  }
  return "financial_check";
}

export function computeSnoozePresetIso(preset, now = new Date()) {
  const base = now instanceof Date && !isNaN(now.getTime()) ? new Date(now.getTime()) : new Date();
  let targetYear = base.getFullYear();
  let targetMonth = base.getMonth();
  let targetDay = base.getDate();

  if (preset === "tomorrow") {
    const d = new Date(targetYear, targetMonth, targetDay + 1);
    targetYear = d.getFullYear();
    targetMonth = d.getMonth();
    targetDay = d.getDate();
  } else if (preset === "2_days") {
    const d = new Date(targetYear, targetMonth, targetDay + 2);
    targetYear = d.getFullYear();
    targetMonth = d.getMonth();
    targetDay = d.getDate();
  } else if (preset === "next_week") {
    const daysUntilMonday = ((8 - base.getDay()) % 7) || 7;
    const d = new Date(targetYear, targetMonth, targetDay + daysUntilMonday);
    targetYear = d.getFullYear();
    targetMonth = d.getMonth();
    targetDay = d.getDate();
  } else if (preset === "1_week") {
    const d = new Date(targetYear, targetMonth, targetDay + 7);
    targetYear = d.getFullYear();
    targetMonth = d.getMonth();
    targetDay = d.getDate();
  } else if (preset === "month_end") {
    const lastDayThisMonth = new Date(targetYear, targetMonth + 1, 0).getDate();
    if (targetDay >= lastDayThisMonth) {
      const nextMonthLast = new Date(targetYear, targetMonth + 2, 0);
      targetYear = nextMonthLast.getFullYear();
      targetMonth = nextMonthLast.getMonth();
      targetDay = nextMonthLast.getDate();
    } else {
      targetDay = lastDayThisMonth;
    }
  } else if (preset === "next_month") {
    const firstNext = new Date(targetYear, targetMonth + 1, 1);
    const dow = firstNext.getDay();
    if (dow === 6) {
      firstNext.setDate(3);
    } else if (dow === 0) {
      firstNext.setDate(2);
    }
    targetYear = firstNext.getFullYear();
    targetMonth = firstNext.getMonth();
    targetDay = firstNext.getDate();
  } else {
    return "";
  }

  return `${targetYear}-${String(targetMonth + 1).padStart(2, "0")}-${String(targetDay).padStart(2, "0")}T07:00:00`;
}

export function formatSnoozePresetShortDate(isoStr) {
  const s = String(isoStr || "").trim();
  if (!s) return "";
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return "";
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  if (isNaN(d.getTime())) return "";
  return d.toLocaleDateString("en-GB", { day: "numeric", month: "short" });
}

export function getAlertSnoozePresets(now = new Date()) {
  const definitions = [
    { key: "tomorrow", title: "Tomorrow" },
    { key: "2_days", title: "In two days" },
    { key: "next_week", title: "Next week" },
    { key: "1_week", title: "One week's time" },
    { key: "next_month", title: "Next month" },
  ];
  const base = now instanceof Date && !isNaN(now.getTime()) ? now : new Date();
  const seenIsos = new Set();
  const results = [];
  for (const { key, title } of definitions) {
    let iso = computeSnoozePresetIso(key, base), shiftedNextMonth = false;
    if (key === "next_month" && iso && seenIsos.has(iso)) {
      const f = new Date(base.getFullYear(), base.getMonth() + 2, 1);
      if (f.getDay() === 6) f.setDate(3); else if (f.getDay() === 0) f.setDate(2);
      iso = `${f.getFullYear()}-${String(f.getMonth() + 1).padStart(2, "0")}-${String(f.getDate()).padStart(2, "0")}T07:00:00`;
      shiftedNextMonth = true;
    }
    if (!iso || seenIsos.has(iso)) continue;
    seenIsos.add(iso);
    const effTitle = shiftedNextMonth ? "Following month" : title, shortDate = formatSnoozePresetShortDate(iso);
    results.push({ key, title: effTitle, iso, shortDate, label: shortDate ? `${effTitle} (${shortDate})` : effTitle });
  }
  return results;
}

export const RECENT_CUSTOM_SNOOZES_STORAGE_PREFIX = "pma_recent_custom_snoozes";
export const MAX_RECENT_CUSTOM_SNOOZES = 2;

export function getRecentCustomSnoozesStorageKey(userEmail = "") {
  const email = String(userEmail || "").trim().toLowerCase();
  return email
    ? `${RECENT_CUSTOM_SNOOZES_STORAGE_PREFIX}:${email}`
    : RECENT_CUSTOM_SNOOZES_STORAGE_PREFIX;
}

function resolveRecentSnoozeEmail_(userEmail, storage) {
  const email = String(userEmail || "").trim().toLowerCase();
  if (email) return email;
  if (!storage && typeof window !== "undefined") {
    return String(window.__PULSE_SESSION_USER__?.email || "").trim().toLowerCase();
  }
  return "";
}

export function isBuiltInSnoozePresetDate(dateOrIso, now = new Date()) {
  const ts =
    dateOrIso instanceof Date
      ? dateOrIso.getTime()
      : Date.parse(String(dateOrIso || "").trim());
  if (!Number.isFinite(ts)) return false;
  const targetBucket = Math.floor(ts / 60000);
  const presets = getAlertSnoozePresets(now);
  return presets.some((p) => {
    const presetTs = new Date(p.iso).getTime();
    return Number.isFinite(presetTs) && Math.floor(presetTs / 60000) === targetBucket;
  });
}

export function formatRecentCustomSnoozeLabel(isoStr, now = new Date()) {
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return "";
  const nowDate = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  const datePart = d.toLocaleDateString(
    "en-GB",
    d.getFullYear() === nowDate.getFullYear()
      ? { day: "numeric", month: "short" }
      : { day: "numeric", month: "short", year: "numeric" }
  );
  const timePart = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  return `${datePart}, ${timePart}`;
}

export function normalizeRecentCustomSnoozes(entries, now = new Date(), limit = MAX_RECENT_CUSTOM_SNOOZES) {
  const nowDate = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  const nowMs = nowDate.getTime();
  const list = Array.isArray(entries) ? entries : [];
  const seenBuckets = new Set();
  const results = [];

  for (const item of list) {
    if (results.length >= limit) break;
    const rawIso = typeof item === "string" ? item : item?.iso;
    if (!rawIso) continue;
    const d = new Date(rawIso);
    if (Number.isNaN(d.getTime())) continue;
    if (d.getTime() <= nowMs) continue;
    const minuteBucket = Math.floor(d.getTime() / 60000);
    if (seenBuckets.has(minuteBucket)) continue;
    seenBuckets.add(minuteBucket);
    const canonicalIso = new Date(minuteBucket * 60000).toISOString();
    results.push({
      key: `recent_${canonicalIso}`,
      iso: canonicalIso,
      label: formatRecentCustomSnoozeLabel(canonicalIso, nowDate),
    });
  }

  return results;
}

export function getRecentCustomSnoozes({ userEmail = "", now = new Date(), storage = null } = {}) {
  const store = storage || (typeof window !== "undefined" ? window.localStorage : null);
  if (!store) return [];
  const key = getRecentCustomSnoozesStorageKey(resolveRecentSnoozeEmail_(userEmail, storage));
  let raw = null;
  try {
    raw = store.getItem(key);
  } catch {
    return [];
  }
  if (!raw) return [];

  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    try {
      store.removeItem(key);
    } catch {}
    return [];
  }

  const normalized = normalizeRecentCustomSnoozes(parsed, now, MAX_RECENT_CUSTOM_SNOOZES);
  const nextIsos = normalized.map((x) => x.iso);
  const exactMatch =
    Array.isArray(parsed) &&
    parsed.length === nextIsos.length &&
    parsed.every((val, idx) => val === nextIsos[idx]);

  if (!exactMatch) {
    try {
      if (nextIsos.length === 0) {
        store.removeItem(key);
      } else {
        store.setItem(key, JSON.stringify(nextIsos));
      }
    } catch {}
  }

  return normalized;
}

export function recordRecentCustomSnooze(
  isoStr,
  { userEmail = "", now = new Date(), storage = null, skipBuiltInPresets = true } = {}
) {
  const nowDate = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  const d = new Date(isoStr);
  if (
    Number.isNaN(d.getTime()) ||
    d.getTime() <= nowDate.getTime() ||
    (skipBuiltInPresets && isBuiltInSnoozePresetDate(d, nowDate))
  ) {
    return getRecentCustomSnoozes({ userEmail, now: nowDate, storage });
  }

  const canonicalIso = new Date(Math.floor(d.getTime() / 60000) * 60000).toISOString();
  const existing = getRecentCustomSnoozes({ userEmail, now: nowDate, storage });
  const next = normalizeRecentCustomSnoozes(
    [canonicalIso, ...existing.map((x) => x.iso)],
    nowDate,
    MAX_RECENT_CUSTOM_SNOOZES
  );

  const store = storage || (typeof window !== "undefined" ? window.localStorage : null);
  if (store) {
    const key = getRecentCustomSnoozesStorageKey(resolveRecentSnoozeEmail_(userEmail, storage));
    try {
      store.setItem(key, JSON.stringify(next.map((x) => x.iso)));
    } catch {}
  }

  return next;
}

export function formatAlertNoteDate(note, includeTime = true) {
  const rawTs =
    note && typeof note === "object" && !(note instanceof Date)
      ? note.timestamp || note.date || note.createdAt
      : note;
  if (!rawTs) return "-";
  const d = new Date(rawTs);
  if (Number.isNaN(d.getTime())) return "-";
  return includeTime
    ? d.toLocaleString("en-GB", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" })
    : d.toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" });
}

export function normalizeAlertNotesFromSnapshot(snap, { isAdmin = true } = {}) {
  if (!snap || typeof snap !== "object") return [];
  const out = [];
  const seen = new Set();
  const cleanText = (raw) => {
    const str = String(raw ?? "").trim();
    if (!str) return "";
    return isAdmin ? str : sanitizeSpreadsheetTerms(stripRowInfo(str));
  };

  const legacyInitial = String(snap.taskNote || "").trim();
  if (legacyInitial && !/^Snoozed\s*\(/i.test(legacyInitial)) {
    const text = cleanText(legacyInitial);
    if (text) {
      const ts = snap.taskCreatedAt || snap.snoozedAt || "";
      const key = `${ts}:::${text}`;
      seen.add(key);
      out.push({
        text,
        timestamp: ts,
        authorName: String(snap.createdByName || snap.snoozedByName || "").trim(),
        authorEmail: String(snap.createdByEmail || snap.snoozedByEmail || "").trim(),
        system: false,
      });
    }
  }

  const further = Array.isArray(snap.furtherNotes) ? snap.furtherNotes : [];
  for (const item of further) {
    if (!item || typeof item !== "object") continue;
    const text = cleanText(item.text || item.note || "");
    if (!text) continue;
    const ts = String(item.timestamp || item.date || item.createdAt || "").trim();
    const key = `${ts}:::${text}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      text,
      timestamp: ts,
      authorName: String(item.authorName || item.createdByName || "").trim(),
      authorEmail: String(item.authorEmail || item.createdByEmail || "").trim(),
      system: Boolean(item.system),
    });
  }

  return out;
}

export function getReadableAlertTypeLabel(rawType, alertOrSubType = null) {
  const key = String(rawType || "").trim();
  if (!key) return "Alert";
  if (PROACTIVE_TYPE_LABELS[key]) return PROACTIVE_TYPE_LABELS[key];
  const flagLabel = getFlagName(key, alertOrSubType);
  if (flagLabel && flagLabel !== key) return flagLabel;
  if (key === "overdue_invoice") return "Overdue invoice";
  if (key === "stale_pipeline_job") return "Stale pipeline job";
  if (key === "proactive") return "Proactive alert";
  return key.replace(/_/g, " ");
}

const LINE_NON_JOB_CODE_PREFIXES = new Set([
  "PO", "INV", "REF", "NO", "FY",
  "JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC",
  "Q1", "Q2", "Q3", "Q4",
]);

function parseLineMoney_(v) {
  if (typeof v === "number") return Number.isFinite(v) ? v : 0;
  const cleaned = String(v ?? "").replace(/[£$€,\s]/g, "").trim();
  if (!cleaned || cleaned === "-") return 0;
  const n = parseFloat(cleaned);
  return Number.isFinite(n) ? n : 0;
}

/**
 * Browser-safe extractor for project/ticket codes (e.g. `CRM-256`, `RSC-2698`) from
 * an invoice line description while rejecting 3-segment PO numbers (e.g. `GCG-2025-0017`),
 * `PO ...` prefixes, and calendar years.
 */
export function extractProjectCodeFromLineText(text) {
  const raw = String(text ?? "").trim();
  if (!raw) return "";
  const codeRe = /\b([A-Za-z]{2,5})-(\d{2,6})\b/g;
  let match;
  while ((match = codeRe.exec(raw)) !== null) {
    const full = match[0];
    const prefix = match[1].toUpperCase();
    const digits = match[2];
    const startIdx = match.index;
    const endIdx = startIdx + full.length;

    const afterSlice = raw.slice(endIdx);
    if (/^-\d/.test(afterSlice)) continue;
    const beforeSlice = raw.slice(Math.max(0, startIdx - 12), startIdx);
    if (/\d-$/.test(beforeSlice)) continue;
    if (/(?:^|[\s(])p\.?\s*o\.?[\s:#-]*$/i.test(beforeSlice)) continue;
    if (LINE_NON_JOB_CODE_PREFIXES.has(prefix)) continue;
    if (/^20\d{2}$/.test(digits)) continue;

    return full.toUpperCase();
  }
  return "";
}

/**
 * Normalizes raw invoice line items (compact `{ d, a, r, ac, an }` or detail format)
 * and filters to non-zero items (`|amount| > 0.005`) while preserving original `index`.
 */
export function normalizeMissingInvoiceLineItems(rawLineItems) {
  let arr = rawLineItems;
  if (typeof arr === "string") {
    try {
      const parsed = JSON.parse(arr);
      arr = Array.isArray(parsed) ? parsed : [];
    } catch {
      arr = [];
    }
  }
  if (!Array.isArray(arr) || arr.length === 0) return [];

  const out = [];
  for (let idx = 0; idx < arr.length; idx++) {
    const item = arr[idx];
    const obj = item && typeof item === "object" ? item : {};
    const description = String(obj.description ?? obj.d ?? obj.Description ?? "").trim();
    const rawAmt = obj.amountGbp ?? obj.amount ?? obj.a ?? obj.LineAmount ?? 0;
    const amount = Math.round(parseLineMoney_(rawAmt) * 100) / 100;
    if (Math.abs(amount) <= 0.005) continue;
    const isRecharged =
      obj.isRecharged !== undefined
        ? Boolean(obj.isRecharged)
        : Boolean(obj.r === 1 || obj.r === true || obj.r === "1");
    const accountCode = String(obj.accountCode ?? obj.ac ?? obj.AccountCode ?? "").trim();
    const accountName = String(obj.accountName ?? obj.an ?? "").trim();
    out.push({
      index: idx,
      rawIndex: idx,
      description,
      amount,
      isRecharged,
      accountCode,
      accountName,
    });
  }
  return out;
}

/**
 * Builds pre-fill defaults for `InvoicesNewJobModal` from a single invoice line item.
 */
export function resolveEffectiveAlertRechargedAmount(alertOrInv, { isCreditNote = false } = {}) {
  const raw =
    alertOrInv?.summary?.rechargedAmount ??
    alertOrInv?.rechargedAmount ??
    alertOrInv?.detectedRechargedAmount ??
    0;
  const parsedRaw = Number(raw);
  const fallback = Number.isFinite(parsedRaw) ? Math.round(parsedRaw * 100) / 100 : 0;
  const lines =
    alertOrInv?.summary?.lineItems ||
    alertOrInv?.lineItems ||
    alertOrInv?.invoiceLineItems ||
    [];
  if (!isCreditNote && Array.isArray(lines) && lines.length > 0 && lines.length < 500) {
    const rechAmts = [];
    let hasNegativeRecharged = false;
    for (const li of lines) {
      if (!li || typeof li !== "object") continue;
      const isRech = Boolean(li.isRecharged ?? (li.r === 1 || li.r === true || li.r === "1"));
      if (!isRech) continue;
      const amt = Number(li.amountGbp ?? li.amount ?? li.a) || 0;
      rechAmts.push(amt);
      if (amt < -0.004) hasNegativeRecharged = true;
    }
    if (hasNegativeRecharged) {
      return Math.max(0, Math.round(rechAmts.reduce((s, a) => s + a, 0) * 100) / 100);
    }
  }
  return fallback;
}

export function buildLineNewJobDefaults(line, parentInvoice = {}) {
  const descRaw = String(line?.description ?? line?.d ?? "");
  const projectCode = extractProjectCodeFromLineText(descRaw);
  const firstLine = descRaw
    .split(/\r?\n/)
    .map((s) => s.trim())
    .find(Boolean) || "";

  let cleanedName = firstLine;
  if (projectCode && cleanedName) {
    const escaped = projectCode.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const leadingRe = new RegExp(`^(?:\\[|\\()?\\s*${escaped}\\s*(?:\\]|\\))?\\s*(?:[:\\-–—]\\s*)?`, "i");
    const trailingRe = new RegExp(`(?:\\s*[:\\-–—]\\s*)?(?:\\[|\\()?\\s*${escaped}\\s*(?:\\]|\\))?\\s*$`, "i");
    cleanedName = cleanedName.replace(leadingRe, "").replace(trailingRe, "");
  }
  cleanedName = cleanedName.replace(/\s+/g, " ").trim();
  const jobName = cleanedName || String(parentInvoice?.job || "").trim();

  const amount = Math.round(parseLineMoney_(line?.amount ?? line?.amountGbp ?? line?.a) * 100) / 100;
  const sign = amount < 0 ? -1 : 1;
  const detectedRechargedAmount = line?.isRecharged ? Math.round(Math.abs(amount) * 100) / 100 * sign : 0;
  const parentVat = parseLineMoney_(parentInvoice?.vatAmount ?? parentInvoice?.vatIncluded);
  const hasVat = Math.abs(parentVat) > 0.005;
  const rawVat = hasVat
    ? (Math.abs(amount) > 0.005
      ? Math.round(Math.abs(amount) * 0.2 * 100) / 100 * sign
      : Math.round(parentVat * 100) / 100)
    : 0;
  const vatAmount = Object.is(rawVat, -0) ? 0 : rawVat;

  return {
    jobName,
    projectCode,
    amount,
    detectedRechargedAmount,
    vatAmount,
  };
}

const parsePlacementDate_ = (val) => {
  if (!val) return null;
  if (val instanceof Date) return isNaN(val.getTime()) ? null : val;
  const parsed = parseSheetDate(val);
  if (parsed && !isNaN(parsed.getTime())) return parsed;
  const d = new Date(val);
  return isNaN(d.getTime()) ? null : d;
};

const formatPlacementDateShort_ = (d) => {
  if (!d || isNaN(d.getTime())) return "";
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${d.getDate()}-${months[d.getMonth()]}-${d.getFullYear()}`;
};

/**
 * Evaluates whether an invoice's sentDate falls materially outside a target job or retainer month's date window.
 */
export function evaluateInvoicePlacementDateMismatch({
  invoiceList = [],
  job = null,
  isRetainer = false,
  isVarRetainer = false,
} = {}) {
  const parentRow = job?.rows?.[0] || null;
  const effectiveVarRet = Boolean(
    isVarRetainer ||
    job?.isVariableRetainer ||
    parentRow?.isVariableRetainer ||
    isVariableRetainerRow(parentRow || job)
  );
  const typeStr = String(
    parentRow?.projectRetainer || job?.projectRetainer || job?.type || ""
  ).trim().toLowerCase();
  const effectiveIsRetainer = Boolean(isRetainer || effectiveVarRet || typeStr.includes("retainer"));

  const rawStart = parentRow?.startDate || job?.startDate || "";
  const rawEnd = parentRow?.endDate || job?.endDate || "";
  const jobStart = parsePlacementDate_(rawStart);
  const jobEnd = isNoEndDateSentinel(rawEnd) ? null : parsePlacementDate_(rawEnd);
  if (!jobStart && !jobEnd) return null;

  const isSingleMonthRetainerWindow = Boolean(
    effectiveVarRet ||
    (effectiveIsRetainer &&
      jobStart &&
      jobEnd &&
      jobStart.getFullYear() === jobEnd.getFullYear() &&
      jobStart.getMonth() === jobEnd.getMonth())
  );

  let worst = null;
  const list = Array.isArray(invoiceList) ? invoiceList : [];
  for (const inv of list) {
    const invDate = parsePlacementDate_(inv?.sentDate);
    if (!invDate) continue;
    if (isSingleMonthRetainerWindow && jobStart) {
      const monthDiff = (invDate.getFullYear() - jobStart.getFullYear()) * 12 + (invDate.getMonth() - jobStart.getMonth());
      const absMonths = Math.abs(monthDiff);
      if (absMonths >= 2) {
        const diffYear = invDate.getFullYear() !== jobStart.getFullYear();
        const requireAck = absMonths >= 3 || diffYear;
        const candidate = {
          invNo: inv?.invoiceNo || "",
          invDateStr: formatPlacementDateShort_(invDate),
          jobWindowStr: rawEnd ? `${rawStart} to ${rawEnd}` : rawStart,
          absMonths,
          diffYear,
          requireAck,
          isRetainerMonth: true,
          message: `Invoice #${inv?.invoiceNo || "N/A"} is dated ${formatPlacementDateShort_(invDate)}, which is ${absMonths} month${absMonths === 1 ? "" : "s"} ${monthDiff > 0 ? "after" : "before"} this retainer month (${rawStart}${rawEnd ? ` to ${rawEnd}` : ""}).`,
        };
        if (!worst || candidate.absMonths > worst.absMonths) worst = candidate;
      }
    } else {
      const msPerDay = 86400000;
      if (jobStart && invDate.getTime() < jobStart.getTime() - 60 * msPerDay) {
        const daysBefore = Math.round((jobStart.getTime() - invDate.getTime()) / msPerDay);
        const requireAck = daysBefore > 90;
        const candidate = {
          invNo: inv?.invoiceNo || "",
          invDateStr: formatPlacementDateShort_(invDate),
          jobWindowStr: rawEnd ? `${rawStart} to ${rawEnd}` : rawStart,
          absMonths: Math.max(2, Math.round(daysBefore / 30)),
          requireAck,
          isRetainerMonth: false,
          message: `Invoice #${inv?.invoiceNo || "N/A"} is dated ${formatPlacementDateShort_(invDate)}, which is ${daysBefore} days before the job start date (${rawStart}).`,
        };
        if (!worst || candidate.absMonths > worst.absMonths) worst = candidate;
      } else if (jobEnd && invDate.getTime() > jobEnd.getTime() + 90 * msPerDay) {
        const daysAfter = Math.round((invDate.getTime() - jobEnd.getTime()) / msPerDay);
        const requireAck = daysAfter > 120;
        const candidate = {
          invNo: inv?.invoiceNo || "",
          invDateStr: formatPlacementDateShort_(invDate),
          jobWindowStr: rawStart ? `${rawStart} to ${rawEnd}` : rawEnd,
          absMonths: Math.max(3, Math.round(daysAfter / 30)),
          requireAck,
          isRetainerMonth: false,
          message: `Invoice #${inv?.invoiceNo || "N/A"} is dated ${formatPlacementDateShort_(invDate)}, which is ${daysAfter} days after the job end date (${rawEnd}).`,
        };
        if (!worst || candidate.absMonths > worst.absMonths) worst = candidate;
      }
    }
  }
  return worst;
}
