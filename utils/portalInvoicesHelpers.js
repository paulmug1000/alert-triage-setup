import {
  isPlaceholderInvoice,
  isPlaceholderExpense,
  canonicalizeInvoiceStatus,
  formatInvoiceNumber,
  formatInvoiceRefForDisplay,
  getRetainerRowMonthLabel,
  getTodayLocalIsoDate,
  isNoEndDateSentinel,
  normalizePeriodRevenueOverridesMap,
  resolveFixedRetainerPeriodTargetRevenue,
  normalizePeriodDirectCostOverridesMap,
  resolveFixedRetainerPeriodTargetDirectCosts,
} from "./helpers.js";
import {
  compileSearchQuery,
  findFirstSearchMatchIndex,
  matchesCompiledSearchQuery,
  textContainsExactPhrase,
} from "./searchHelpers.js";
import { parseMoney } from "../services/deepDiveHelper.js";
import { buildIgnoredItemsLookup, findIgnoredAccountingItemMatch } from "./ignoredAccountingItemsHelpers.js";
import {
  isAutoPlaceholderInvoiceSlot,
  lookupCustomerPaymentStatPure,
  resolveExpectedPaymentDateMode,
  resolveInvoicePaymentDates,
} from "./invoicePaymentDateEngine.js";
import { resolveAttachedJobDateSummary, resolveJobDisplayDates } from "./pipelineDateShiftHelpers.js";

const SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const FULL_MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];
const MONTH_NAME_INDEX = {
  jan: 0,
  feb: 1,
  mar: 2,
  apr: 3,
  may: 4,
  jun: 5,
  jul: 6,
  aug: 7,
  sep: 8,
  sept: 8,
  oct: 9,
  nov: 10,
  dec: 11,
};

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function toUtcDayMs(ymd) {
  const m = String(ymd || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  return Date.UTC(parseInt(m[1], 10), parseInt(m[2], 10) - 1, parseInt(m[3], 10));
}

/**
 * Parses common Pulse / accounting / sheet date formats into canonical "YYYY-MM-DD" (or "").
 */
export function parseInvoiceDateToYmd(val) {
  if (val === null || val === undefined || val === "") return "";
  if (val instanceof Date) {
    if (Number.isNaN(val.getTime())) return "";
    const y = val.getFullYear();
    const m = String(val.getMonth() + 1).padStart(2, "0");
    const d = String(val.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }
  if (typeof val === "number" && Number.isFinite(val) && val > 25000 && val < 95000) {
    const dt = new Date(Math.round((val - 25569) * 86400 * 1000));
    if (!Number.isNaN(dt.getTime())) {
      return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}-${String(dt.getUTCDate()).padStart(2, "0")}`;
    }
  }
  const str = String(val).replace(/^'/, "").trim();
  if (!str || str === "-" || str === "—") return "";

  if (/^\d{5}(\.\d+)?$/.test(str)) {
    const serial = Number(str);
    if (serial > 25000 && serial < 95000) {
      const dt = new Date(Math.round((serial - 25569) * 86400 * 1000));
      if (!Number.isNaN(dt.getTime())) {
        return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}-${String(dt.getUTCDate()).padStart(2, "0")}`;
      }
    }
  }

  const formatValidYmd = (y, m, d) => {
    if (y < 1900 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return "";
    const dt = new Date(Date.UTC(y, m - 1, d));
    if (dt.getUTCFullYear() !== y || dt.getUTCMonth() + 1 !== m || dt.getUTCDate() !== d) return "";
    return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  };

  // YYYY-MM-DD or YYYY/MM/DD (with optional time)
  const isoMatch = str.match(/^(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})/);
  if (isoMatch) {
    const valid = formatValidYmd(parseInt(isoMatch[1], 10), parseInt(isoMatch[2], 10), parseInt(isoMatch[3], 10));
    if (valid) return valid;
    return "";
  }

  // DD/MM/YYYY or DD-MM-YYYY
  const ukMatch = str.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})$/);
  if (ukMatch) {
    let y = parseInt(ukMatch[3], 10);
    if (y < 100) y += 2000;
    const valid = formatValidYmd(y, parseInt(ukMatch[2], 10), parseInt(ukMatch[1], 10));
    if (valid) return valid;
    return "";
  }

  // DD-Mmm-YY or DD Mmm YYYY
  const dmyMatch = str.match(/^(\d{1,2})[\s\-\/]([a-zA-Z]{3,9})[\s\-\/](\d{2,4})$/);
  if (dmyMatch) {
    const mi = MONTH_NAME_INDEX[dmyMatch[2].toLowerCase()];
    let y = parseInt(dmyMatch[3], 10);
    if (y < 100) y += 2000;
    if (mi !== undefined) {
      const valid = formatValidYmd(y, mi + 1, parseInt(dmyMatch[1], 10));
      if (valid) return valid;
    }
    return "";
  }

  // Mmm-YY or Mmm YYYY (e.g. "Dec-26", "Dec 2026")
  const myMatch = str.match(/^([a-zA-Z]{3,9})[\s\-\/](\d{2,4})$/);
  if (myMatch) {
    const mi = MONTH_NAME_INDEX[myMatch[1].toLowerCase()];
    let y = parseInt(myMatch[2], 10);
    if (y < 100) y += 2000;
    if (mi !== undefined && y >= 1900 && y <= 2100) {
      return `${y}-${String(mi + 1).padStart(2, "0")}-01`;
    }
  }

  const parsed = new Date(str);
  if (!Number.isNaN(parsed.getTime())) {
    const y = parsed.getFullYear();
    if (y >= 1900 && y <= 2100) {
      return `${y}-${String(parsed.getMonth() + 1).padStart(2, "0")}-${String(parsed.getDate()).padStart(2, "0")}`;
    }
  }
  return "";
}

/**
 * Formats "YYYY-MM-DD" as "01-Dec-26" matching Pulse Jobs table display.
 */
export function formatInvoiceDateDdMmmYy(val) {
  const ymd = parseInvoiceDateToYmd(val);
  if (!ymd) return "—";
  const [y, m, d] = ymd.split("-");
  const mName = SHORT_MONTHS[parseInt(m, 10) - 1] || "";
  if (!mName) return ymd;
  return `${d}-${mName}-${y.slice(-2)}`;
}

export function formatJobDateRangeLabel({ startDate = "", endDate = "", noEndDate = false } = {}) {
  const startYmd = parseInvoiceDateToYmd(startDate);
  const isNoEnd = Boolean(
    noEndDate ||
    isNoEndDateSentinel(endDate) ||
    String(endDate || "").trim().toLowerCase() === "no end date"
  );
  const endYmd = isNoEnd ? "" : parseInvoiceDateToYmd(endDate);
  const startFmt = startYmd ? formatInvoiceDateDdMmmYy(startYmd) : "";
  const endFmt = isNoEnd ? "No end date" : (endYmd ? formatInvoiceDateDdMmmYy(endYmd) : "");
  if (startFmt && endFmt) return `${startFmt} – ${endFmt}`;
  if (startFmt) return startFmt;
  if (endFmt && !isNoEnd) return endFmt;
  return "";
}

export function addDaysToYmd(ymd, days) {
  const ms = toUtcDayMs(ymd);
  const dNum = Number(days);
  if (ms === null || !Number.isFinite(dNum)) return "";
  const dt = new Date(ms + Math.round(dNum) * 86400000);
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}-${String(dt.getUTCDate()).padStart(2, "0")}`;
}

export function diffDaysBetweenYmd(startYmd, endYmd) {
  const sMs = toUtcDayMs(startYmd);
  const eMs = toUtcDayMs(endYmd);
  if (sMs === null || eMs === null) return null;
  return Math.round((eMs - sMs) / 86400000);
}

export function getDefaultMonthBounds(todayYmd = getTodayLocalIsoDate()) {
  const cleanToday = parseInvoiceDateToYmd(todayYmd) || getTodayLocalIsoDate();
  const [yr, mo] = cleanToday.split("-").map((v) => parseInt(v, 10));
  const monthStartYmd = `${yr}-${String(mo).padStart(2, "0")}-01`;
  const lastDay = new Date(Date.UTC(yr, mo, 0)).getUTCDate();
  const monthEndYmd = `${yr}-${String(mo).padStart(2, "0")}-${String(lastDay).padStart(2, "0")}`;

  const prevDt = new Date(Date.UTC(yr, mo - 2, 1));
  const prevYr = prevDt.getUTCFullYear();
  const prevMo = prevDt.getUTCMonth() + 1;
  const prevLastDay = new Date(Date.UTC(prevYr, prevMo, 0)).getUTCDate();
  const lastMonthStartYmd = `${prevYr}-${String(prevMo).padStart(2, "0")}-01`;
  const lastMonthEndYmd = `${prevYr}-${String(prevMo).padStart(2, "0")}-${String(prevLastDay).padStart(2, "0")}`;

  const threeMoDt = new Date(Date.UTC(yr, mo - 3, 1));
  const last3MonthsStartYmd = `${threeMoDt.getUTCFullYear()}-${String(threeMoDt.getUTCMonth() + 1).padStart(2, "0")}-01`;

  const nextDt = new Date(Date.UTC(yr, mo, 1));
  const nextYr = nextDt.getUTCFullYear();
  const nextMo = nextDt.getUTCMonth() + 1;
  const nextLastDay = new Date(Date.UTC(nextYr, nextMo, 0)).getUTCDate();
  const nextMonthStartYmd = `${nextYr}-${String(nextMo).padStart(2, "0")}-01`;
  const nextMonthEndYmd = `${nextYr}-${String(nextMo).padStart(2, "0")}-${String(nextLastDay).padStart(2, "0")}`;

  return {
    todayYmd: cleanToday,
    monthStartYmd,
    monthEndYmd,
    nextMonthStartYmd,
    nextMonthEndYmd,
    lastMonthStartYmd,
    lastMonthEndYmd,
    last3MonthsStartYmd,
  };
}

export function computeCurrentFyBounds(fyStartDateRaw, todayYmd = getTodayLocalIsoDate()) {
  const bounds = getDefaultMonthBounds(todayYmd);
  const today = bounds.todayYmd;
  const [tYr, tMo] = today.split("-").map((v) => parseInt(v, 10));

  let fyStartMonth = 4; // UK default April if unknown
  const parsedFy = parseInvoiceDateToYmd(fyStartDateRaw);
  if (parsedFy) {
    fyStartMonth = parseInt(parsedFy.split("-")[1], 10) || 4;
  } else if (fyStartDateRaw) {
    const mMatch = String(fyStartDateRaw).match(/([a-zA-Z]{3,})/);
    if (mMatch && MONTH_NAME_INDEX[mMatch[1].toLowerCase()] !== undefined) {
      fyStartMonth = MONTH_NAME_INDEX[mMatch[1].toLowerCase()] + 1;
    }
  }

  const fyStartYear = tMo >= fyStartMonth ? tYr : tYr - 1;
  const fyStartYmd = `${fyStartYear}-${String(fyStartMonth).padStart(2, "0")}-01`;
  const fyEndDt = new Date(Date.UTC(fyStartYear + 1, fyStartMonth - 1, 0));
  const fyEndYmd = `${fyEndDt.getUTCFullYear()}-${String(fyEndDt.getUTCMonth() + 1).padStart(2, "0")}-${String(fyEndDt.getUTCDate()).padStart(2, "0")}`;
  return { fyStartYmd, fyEndYmd };
}

export function normalizeInvRefKey(ref) {
  return String(ref || "")
    .replace(/^['#]+/, "")
    .trim()
    .toLowerCase();
}

export function matchAccountingInvoiceRecord(acctRows, exactMap, invFormatRule = "", rawRef = "") {
  const cleanQuery = normalizeInvRefKey(rawRef);
  if (!cleanQuery) return null;
  if (exactMap && exactMap.has(cleanQuery)) {
    return exactMap.get(cleanQuery);
  }
  if (!Array.isArray(acctRows) || acctRows.length === 0) return null;

  const cleanNoZeros = cleanQuery.replace(/^0+(?=\d)/, "");
  const rule = String(invFormatRule || "").trim().toLowerCase();

  let derivedMatch = null;
  let displayFallbackMatch = null;
  for (const row of acctRows) {
    if (!row) continue;
    const strippedHash = normalizeInvRefKey(row.invoiceNumber);
    if (!strippedHash) continue;
    if (strippedHash === cleanQuery) return row;

    if (!derivedMatch) {
      const noZeros = strippedHash.replace(/^0+(?=\d)/, "");
      if (noZeros === cleanNoZeros) {
        derivedMatch = row;
        continue;
      }
      if (rule === "strippre") {
        const sp = strippedHash.replace(/^[^-]+-/, "");
        const spNoZeros = sp.replace(/^0+(?=\d)/, "");
        if (sp === cleanQuery || spNoZeros === cleanNoZeros) {
          derivedMatch = row;
          continue;
        }
      } else if (rule === "right3" || rule === "right4" || rule === "right5") {
        const n = parseInt(rule.replace("right", ""), 10);
        if (n > 0 && strippedHash.length >= n) {
          const tail = strippedHash.slice(-n);
          const tailNoZeros = tail.replace(/^0+(?=\d)/, "");
          if (tail === cleanQuery || tailNoZeros === cleanNoZeros) {
            derivedMatch = row;
            continue;
          }
        }
        if (!displayFallbackMatch) {
          const formattedDisp = normalizeInvRefKey(
            formatInvoiceRefForDisplay(row.invoiceNumber, invFormatRule, {
              invoiceType: row.invoiceType || "",
              isCreditNote: Boolean(row.isCreditNote),
            })
          );
          if (formattedDisp) {
            const formattedNoZeros = formattedDisp.replace(/^0+(?=\d)/, "");
            if (formattedDisp === cleanQuery || formattedNoZeros === cleanNoZeros) {
              displayFallbackMatch = row;
            }
          }
        }
      }
    }
  }
  return derivedMatch || displayFallbackMatch;
}

export function resolvePortalInvoiceCanonicalStatus({
  isPlaceholder = false,
  slotStatuses = [],
  acctStatus = "",
  amountPaid = 0,
  amountDue = 0,
  fullyPaidDate = "",
  isCreditNote = false,
  hasBalanceTranche = false,
} = {}) {
  const normalizedAcct = String(acctStatus || "").trim().toUpperCase();
  const normalizedSlots = (slotStatuses || [])
    .map((s) => canonicalizeInvoiceStatus(s))
    .filter(Boolean);

  if (isPlaceholder) {
    if (normalizedSlots.some((s) => s === "Paid")) return "Paid";
    if (normalizedSlots.some((s) => s.toLowerCase().includes("part-paid"))) return "Part-paid";
    if (normalizedSlots.some((s) => s === "Sent")) return "Sent";
    if (normalizedSlots.some((s) => s === "Draft")) return "Draft";
    return "None";
  }

  // Explicit part-paid signals from Pulse job slots or accounting partial payments
  if (
    hasBalanceTranche ||
    normalizedSlots.some((s) => s.toLowerCase().includes("part-paid")) ||
    (!isCreditNote && Math.abs(Number(amountPaid) || 0) > 0.01 && Math.abs(Number(amountDue) || 0) > 0.01)
  ) {
    // Check if every slot is Paid and accounting has 0 due
    const allSlotsPaid =
      normalizedSlots.length > 0 &&
      normalizedSlots.every((s) => s === "Paid" || s.toLowerCase().includes("received"));
    if (normalizedAcct === "PAID" || (allSlotsPaid && Math.abs(Number(amountDue) || 0) <= 0.01 && !hasBalanceTranche)) {
      return "Paid";
    }
    return "Part-paid";
  }

  if (
    normalizedAcct === "PAID" ||
    (Boolean(fullyPaidDate) && !(isCreditNote && Math.abs(Number(amountDue) || 0) > 0.01)) ||
    normalizedSlots.some((s) => s === "Paid")
  ) {
    return "Paid";
  }

  if (
    normalizedAcct === "AUTHORISED" ||
    normalizedAcct === "AUTHORIZED" ||
    normalizedAcct === "SENT" ||
    normalizedAcct === "OPEN" ||
    normalizedAcct === "AWAITING PAYMENT" ||
    normalizedSlots.some((s) => s === "Sent")
  ) {
    return "Sent";
  }

  if (
    normalizedAcct === "DRAFT" ||
    normalizedAcct === "SUBMITTED" ||
    normalizedAcct === "AWAITING APPROVAL" ||
    normalizedSlots.some((s) => s === "Draft")
  ) {
    return "Draft";
  }

  return "None";
}

function buildDescriptionParts({ acctRef = "", acctLineSummary = "", jobSlotDesc = "", jobName = "" }) {
  const cleanRef = String(acctRef || "").trim();
  const cleanLine = String(acctLineSummary || "").trim();
  const cleanSlot = String(jobSlotDesc || "").trim();

  let primary = cleanRef || cleanLine || cleanSlot || "";
  let secondary = "";

  if (cleanRef && cleanLine && cleanRef.toLowerCase() !== cleanLine.toLowerCase()) {
    primary = cleanRef;
    secondary = cleanLine;
  } else if (!cleanRef && !cleanLine && cleanSlot && cleanSlot.toLowerCase() === String(jobName || "").trim().toLowerCase()) {
    primary = cleanSlot;
  }

  return {
    reference: cleanRef,
    lineSummary: cleanLine,
    displayDescription: primary,
    secondaryDescription: secondary,
  };
}

function buildJobMonthBadge(job, inv) {
  if (!job) return "";
  const isRetainerJob = Boolean(
    job.isVariableRetainer ||
    job.varRetainerMeta ||
    String(job.projectRetainer || "").trim().toLowerCase() === "retainer"
  );
  if (!isRetainerJob) return "";
  if (job.isVariableRetainer || job.varRetainerMeta) {
    const startYmd = parseInvoiceDateToYmd(job.startDate);
    if (startYmd) {
      const [y, m] = startYmd.split("-");
      const mName = SHORT_MONTHS[parseInt(m, 10) - 1] || "";
      if (mName) return `${mName} ${y.slice(-2)}`;
    }
    const nameMatch = String(job.jobName || "").match(/-\s*([A-Za-z]{3}\s+\d{4})$/);
    if (nameMatch) {
      const parts = nameMatch[1].split(/\s+/);
      return `${parts[0].slice(0, 3)} ${parts[1].slice(-2)}`;
    }
  }
  const retLabel = getRetainerRowMonthLabel(job, inv);
  if (retLabel) return retLabel;
  return "";
}

function resolveDisplayJobName(job) {
  const metaSeries = String(job?.varRetainerMeta?.seriesName || "").trim();
  if (metaSeries) return metaSeries;
  const raw = String(job?.jobName || "").trim();
  if (job?.isVariableRetainer) {
    return raw.replace(/\s*-\s*[A-Za-z]{3}\s+\d{4}$/, "").trim() || raw;
  }
  return raw;
}

function parseDaysNumber(rawDays, fallback = 30) {
  if (rawDays === null || rawDays === undefined || rawDays === "") return fallback;
  const cleaned = String(rawDays).replace(/[^\d.-]/g, "").trim();
  if (!cleaned) return fallback;
  const n = parseInt(cleaned, 10);
  if (!Number.isFinite(n) || n < 0 || n > 3650) return fallback;
  return n;
}

/**
 * Assembles the unified, deduplicated Portal Invoices list from Confirmed jobs,
 * Pipeline jobs (real invoices only), and Accounting invoices (including unassigned
 * invoices and credit notes).
 */
export function assembleUnifiedPortalInvoices({
  confirmedJobs = [],
  pipelineJobs = [],
  accountingInvoices = [],
  invFormatRule = "",
  excludeDeleted = true,
  tenantVatRate = 0.2,
  tenantCurrencyCode = "GBP",
  thousandsSeparator = ",",
  todayYmd = getTodayLocalIsoDate(),
  pulseStartYmd = "",
  ignoredInvoices = [],
  customerPaymentStats = {},
  expectedPaymentDateMode = "predicted",
  defaultDaysToPay = 30,
  stalePushDays = 7,
} = {}) {
  const resolvedExpectedMode = resolveExpectedPaymentDateMode({ expectedPaymentDateMode });
  const cleanToday = parseInvoiceDateToYmd(todayYmd) || getTodayLocalIsoDate();
  const cleanPulseStart = parseInvoiceDateToYmd(pulseStartYmd);
  const baseCurrency = String(tenantCurrencyCode || "GBP").trim().toUpperCase() || "GBP";
  const safeVatRate = Number.isFinite(Number(tenantVatRate)) ? Math.max(0, Number(tenantVatRate)) : 0.2;
  const ignoredInvLookup = buildIgnoredItemsLookup(ignoredInvoices, "invoice", invFormatRule);

  // 1. Index accounting invoices (excluding voided/deleted when configured)
  const visibleAcctRows = [];
  const acctById = new Map();
  const acctExactByRef = new Map();

  for (const rawAcct of accountingInvoices || []) {
    if (!rawAcct) continue;
    const upperSt = String(rawAcct.status || "").trim().toUpperCase();
    if (excludeDeleted && (upperSt === "VOIDED" || upperSt === "DELETED")) continue;
    const cleanNo = String(rawAcct.invoiceNumber || "").replace(/^['#]+/, "").trim();
    if (!cleanNo) continue;

    const normRec = {
      ...rawAcct,
      invoiceNumber: cleanNo,
    };
    visibleAcctRows.push(normRec);
    if (normRec.id) acctById.set(normRec.id, normRec);
    const refKey = cleanNo.toLowerCase();
    if (!acctExactByRef.has(refKey)) acctExactByRef.set(refKey, normRec);
  }

  const matchedAcctKeys = new Set();
  const realInvoiceGroups = new Map(); // groupKey -> accumulator
  const placeholderItems = [];

  const getAcctGroupKey = (acct) => {
    if (acct?.id) return `acct:${acct.id}`;
    return `ref:${normalizeInvRefKey(acct?.invoiceNumber)}`;
  };

  // Track job-level invoiced totals (excl. placeholders & drafts) so the detail view can show billing progress
  const jobBillingStatsMap = new Map(); // jobId -> { realInvoicedTotal, totalSlotsCount, siblingInvoiceIds: [] }
  const seriesSiblingMap = new Map(); // seriesKey -> Set<invoiceRowId>

  // Precompute Variable Retainer series full start-to-end date bounds across all monthly rows
  const varSeriesRowsMap = new Map();
  for (const job of confirmedJobs || []) {
    if (!job?.isVariableRetainer) continue;
    const sKey = `${String(job.client || "").trim().toLowerCase()}|||${resolveDisplayJobName(job).toLowerCase()}`;
    if (!varSeriesRowsMap.has(sKey)) varSeriesRowsMap.set(sKey, []);
    varSeriesRowsMap.get(sKey).push(job);
  }
  const varSeriesBoundsMap = new Map();
  for (const [sKey, mList] of varSeriesRowsMap.entries()) {
    const sorted = [...mList].sort((a, b) => {
      const ya = parseInvoiceDateToYmd(a.startDate);
      const yb = parseInvoiceDateToYmd(b.startDate);
      if (ya && yb && ya !== yb) return ya < yb ? -1 : 1;
      if (ya && !yb) return -1;
      if (!ya && yb) return 1;
      return (a.rowNumber || 0) - (b.rowNumber || 0);
    });
    const firstM = sorted[0];
    const lastM = sorted[sorted.length - 1];
    const meta = lastM.varRetainerMeta || firstM.varRetainerMeta || {};
    const seriesStartDate = parseInvoiceDateToYmd(firstM.startDate);
    const seriesNoEndDate = Boolean(
      meta.noEndDate ||
      isNoEndDateSentinel(meta.endDate) ||
      (!meta.endDate && (lastM.noEndDate || isNoEndDateSentinel(lastM.endDate)))
    );
    const seriesEndDate = seriesNoEndDate
      ? "No end date"
      : (parseInvoiceDateToYmd(meta.endDate) || parseInvoiceDateToYmd(lastM.endDate));
    varSeriesBoundsMap.set(sKey, {
      startDate: seriesStartDate,
      endDate: seriesEndDate,
      noEndDate: seriesNoEndDate,
    });
  }

  const processJobList = (jobs, isPipeline) => {
    for (const job of jobs || []) {
      if (!job) continue;
      const rawInvs = Array.isArray(job.invoices) ? job.invoices : [];
      let realInvoicedTotal = 0;
      const invoicedGrossByRowOffset = new Map();
      const rechargedByRowOffset = new Map();

      for (let slotIdx = 0; slotIdx < rawInvs.length; slotIdx++) {
        const inv = rawInvs[slotIdx];
        if (!inv) continue;

        const rawRef = String(inv.ref || "").trim();
        const rawStatus = canonicalizeInvoiceStatus(inv.status || "");
        const slotAmt = parseMoney(inv.amount, thousandsSeparator) || 0;
        const slotRech = parseMoney(inv.ofWhichRechgd, thousandsSeparator) || 0;
        const slotSendYmd = parseInvoiceDateToYmd(inv.sendDate);
        const slotDays = parseDaysNumber(inv.days, 30);

        const isPlaceholder = isPlaceholderInvoice(rawRef, rawStatus);

        // Pipeline jobs: ONLY include real invoices (exclude placeholders / blank slots)
        if (isPipeline && isPlaceholder) {
          continue;
        }

        // Skip completely empty blank slots on Confirmed jobs that have no amount, no ref, and no sendDate
        if (!rawRef && Math.abs(slotAmt) < 0.005 && !slotSendYmd && Math.abs(slotRech) < 0.005) {
          continue;
        }

        const parentRowNumForSlot = Number(job.rowNumber) || 0;
        const childRowNumForSlot = Number(inv.childRowNum) || 0;
        const derivedRowOffset =
          inv.rowOffset !== null && inv.rowOffset !== undefined && inv.rowOffset !== "" && Number.isInteger(Number(inv.rowOffset)) && Number(inv.rowOffset) >= 0
            ? Number(inv.rowOffset)
            : (inv.isChild && childRowNumForSlot > parentRowNumForSlot && parentRowNumForSlot > 0
              ? childRowNumForSlot - parentRowNumForSlot
              : null);
        const offKey = derivedRowOffset !== null ? derivedRowOffset : 0;

        if (!rawRef.toUpperCase().startsWith("PLACE-INV-") && Math.abs(slotRech) > 0.005) {
          rechargedByRowOffset.set(offKey, round2((rechargedByRowOffset.get(offKey) || 0) + slotRech));
        }

        if (!isPlaceholder && rawStatus.toLowerCase() !== "draft") {
          realInvoicedTotal = round2(realInvoicedTotal + slotAmt);
          invoicedGrossByRowOffset.set(offKey, round2((invoicedGrossByRowOffset.get(offKey) || 0) + slotAmt));
        }

        const slotRecord = {
          slotIndex: slotIdx,
          ref: rawRef,
          amount: slotAmt,
          sendDate: slotSendYmd,
          days: slotDays,
          status: rawStatus || "None",
          ofWhichRechgd: slotRech,
          costMonth: String(inv.costMonth || "").trim(),
          isChild: Boolean(inv.isChild),
          ...(childRowNumForSlot > 0 ? { childRowNum: childRowNumForSlot } : {}),
          ...(derivedRowOffset !== null ? { rowOffset: derivedRowOffset } : {}),
          invoiceUuid: inv.invoiceUuid || null,
          accountingInvoiceId: inv.accountingInvoiceId || null,
          description: String(inv.description || "").trim(),
          termsDueDate: String(inv.termsDueDate || "").trim(),
          termsDaysToPay: inv.termsDaysToPay ?? null,
          predictedPaymentDate: String(inv.predictedPaymentDate || "").trim(),
          predictedDaysToPay: inv.predictedDaysToPay ?? null,
          overridePaymentDate: String(inv.overridePaymentDate || "").trim(),
          overrideNote: String(inv.overrideNote || "").trim(),
          overrideStatus: String(inv.overrideStatus || "").trim(),
          paymentDateSource: String(inv.paymentDateSource || "").trim(),
        };

        if (isPlaceholder) {
          placeholderItems.push({ job, slot: slotRecord });
          continue;
        }

        // Match against accounting invoice
        let matchedAcct =
          (inv.accountingInvoiceId && acctById.get(inv.accountingInvoiceId)) ||
          matchAccountingInvoiceRecord(visibleAcctRows, acctExactByRef, invFormatRule, rawRef);

        if (matchedAcct) {
          matchedAcctKeys.add(getAcctGroupKey(matchedAcct));
        }

        const groupKey = matchedAcct ? getAcctGroupKey(matchedAcct) : `ref:${normalizeInvRefKey(rawRef)}`;
        if (!realInvoiceGroups.has(groupKey)) {
          realInvoiceGroups.set(groupKey, {
            id: groupKey,
            matchedAcct: matchedAcct || null,
            rawRefs: new Set(),
            jobEntriesMap: new Map(), // jobId -> { job, slots: [], totalAllocated, receivedAllocated, balanceAllocated, rechargedTotal }
            slotStatuses: [],
            hasBalanceTranche: false,
            firstSendDate: "",
            firstDays: null,
            balanceDays: null,
            primaryInvoiceUuid: null,
          });
        }

        const grp = realInvoiceGroups.get(groupKey);
        if (matchedAcct && !grp.matchedAcct) grp.matchedAcct = matchedAcct;
        if (rawRef) grp.rawRefs.add(rawRef.replace(/^#/, ""));
        if (rawStatus) grp.slotStatuses.push(rawStatus);
        if (rawStatus.toLowerCase().includes("balance")) {
          grp.hasBalanceTranche = true;
          grp.balanceDays = slotDays;
        }
        if (slotSendYmd && !grp.firstSendDate) grp.firstSendDate = slotSendYmd;
        if (grp.firstDays === null) grp.firstDays = slotDays;
        if (!grp.primaryInvoiceUuid && slotRecord.invoiceUuid) grp.primaryInvoiceUuid = slotRecord.invoiceUuid;

        const jKey = String(job.jobUuid || job.id || `${job.type}:${job.rowNumber}:${job.jobName}`);
        if (!grp.jobEntriesMap.has(jKey)) {
          grp.jobEntriesMap.set(jKey, {
            job,
            slots: [],
            allocatedNetAmount: 0,
            receivedNetAmount: 0,
            balanceNetAmount: 0,
            ofWhichRechgd: 0,
            monthLabels: new Set(),
          });
        }
        const je = grp.jobEntriesMap.get(jKey);
        je.slots.push(slotRecord);
        je.allocatedNetAmount = round2(je.allocatedNetAmount + slotAmt);
        je.ofWhichRechgd = round2(je.ofWhichRechgd + slotRech);
        if (rawStatus.toLowerCase().includes("balance")) {
          je.balanceNetAmount = round2(je.balanceNetAmount + slotAmt);
        } else if (rawStatus.toLowerCase().includes("part-paid") || rawStatus === "Paid") {
          je.receivedNetAmount = round2(je.receivedNetAmount + slotAmt);
        }
        const mBadge = buildJobMonthBadge(job, inv);
        if (mBadge) je.monthLabels.add(mBadge);
      }

      const jStatsKey = String(job.jobUuid || job.id || `${job.type}:${job.rowNumber}:${job.jobName}`);
      jobBillingStatsMap.set(jStatsKey, {
        realInvoicedTotal,
        invoicedGrossByRowOffset,
        rechargedByRowOffset,
        siblingIds: [],
      });
    }
  };

  processJobList(confirmedJobs, false);
  processJobList(pipelineJobs, true);

  const unifiedRows = [];
  const currentMonthYm = cleanToday.slice(0, 7);

  const formatRetainerToDateRangeLabel_ = (firstLabel, lastLabel) => {
    const startPart = String(firstLabel || "").split("–")[0].trim();
    const endPart = String(lastLabel || "").split("–").pop().trim();
    if (!startPart || startPart === endPart) return startPart || endPart;
    const m1 = /^([A-Za-z]{3})\s+(\d{4})$/.exec(startPart);
    const m2 = /^([A-Za-z]{3})\s+(\d{4})$/.exec(endPart);
    if (m1 && m2 && m1[2] === m2[2]) {
      return `${m1[1]}–${m2[1]} ${m1[2]}`;
    }
    return `${startPart}–${endPart}`;
  };

  const formatYmMonthLabel_ = (ymdOrYm) => {
    const m = /^(\d{4})-(\d{2})/.exec(String(ymdOrYm || "").trim());
    if (!m) return "";
    const mo = parseInt(m[2], 10);
    if (mo < 1 || mo > 12) return "";
    return `${SHORT_MONTHS[mo - 1]} ${m[1]}`;
  };

  const formatYmFullMonthLabel_ = (ymdOrYm) => {
    const m = /^(\d{4})-(\d{2})/.exec(String(ymdOrYm || "").trim());
    if (!m) return "";
    const mo = parseInt(m[2], 10);
    if (mo < 1 || mo > 12) return "";
    return `${FULL_MONTHS[mo - 1]} ${m[1]}`;
  };

  const formatPeriodFullMonthRangeLabel_ = (startYmVal, rowInterval = 1) => {
    const interval = Math.max(1, Number(rowInterval) || 1);
    const sYr = Math.floor(startYmVal / 12);
    const sMo = ((startYmVal % 12) + 12) % 12;
    if (interval <= 1) return `${FULL_MONTHS[sMo]} ${sYr}`;
    const endYmVal = startYmVal + interval - 1;
    const eYr = Math.floor(endYmVal / 12);
    const eMo = ((endYmVal % 12) + 12) % 12;
    if (sYr === eYr) return `${FULL_MONTHS[sMo]}–${FULL_MONTHS[eMo]} ${sYr}`;
    return `${FULL_MONTHS[sMo]} ${sYr}–${FULL_MONTHS[eMo]} ${eYr}`;
  };

  const buildFixedRetainerRevenuePeriodSummaries_ = (job, baseMonthlyRev, baseMonthlyDc, billingStats) => {
    const isFixedRet =
      String(job.projectRetainer || "").toLowerCase().includes("retainer") &&
      !job.isVariableRetainer &&
      !job.isVariableRetainerSeries;
    if (!isFixedRet || String(job.type || "Confirmed") !== "Confirmed") return null;

    const rawInvs = Array.isArray(job.invoices) ? job.invoices : [];
    const childRowNums = Array.isArray(job.childRowNumbers) ? job.childRowNumbers : [];
    const rawExps = Array.isArray(job.directExpenses) ? job.directExpenses : [];
    const revOvMap = normalizePeriodRevenueOverridesMap(job.periodRevenueOverrides);
    const dcOvMap = normalizePeriodDirectCostOverridesMap(job.periodDirectCostOverrides);
    const parentRowNum = Number(job.rowNumber) || 0;

    const offsetSet = new Set();
    for (let i = 0; i < childRowNums.length; i++) {
      const diff = Number(childRowNums[i]) - parentRowNum;
      offsetSet.add(Number.isInteger(diff) && diff >= 1 ? diff : i + 1);
    }
    for (const inv of rawInvs) {
      if (Number.isInteger(Number(inv?.rowOffset)) && Number(inv.rowOffset) >= 1) {
        offsetSet.add(Number(inv.rowOffset));
      } else if (inv?.isChild && Number(inv.childRowNum) > parentRowNum && parentRowNum > 0) {
        offsetSet.add(Number(inv.childRowNum) - parentRowNum);
      }
    }
    for (const ex of rawExps) {
      if (Number.isInteger(Number(ex?.rowOffset)) && Number(ex.rowOffset) >= 1) {
        offsetSet.add(Number(ex.rowOffset));
      }
    }
    for (const ov of Object.values(revOvMap)) {
      if (Number.isInteger(Number(ov?.rowOffset)) && Number(ov.rowOffset) >= 1) {
        offsetSet.add(Number(ov.rowOffset));
      }
    }
    for (const ov of Object.values(dcOvMap)) {
      if (Number.isInteger(Number(ov?.rowOffset)) && Number(ov.rowOffset) >= 1) {
        offsetSet.add(Number(ov.rowOffset));
      }
    }
    if (offsetSet.size === 0 && (rawInvs.length > 0 || rawExps.length > 0)) {
      offsetSet.add(0);
    }

    const sortedOffsets = [...offsetSet].sort((a, b) => a - b);
    if (sortedOffsets.length === 0) return null;

    const startYmd = parseInvoiceDateToYmd(job.startDate);
    const startMatch = startYmd ? /^(\d{4})-(\d{2})-/.exec(startYmd) : null;
    const baseYmVal = startMatch
      ? parseInt(startMatch[1], 10) * 12 + (parseInt(startMatch[2], 10) - 1)
      : null;

    const periodSummaries = [];
    let cumMonths = 0;
    for (let idx = 0; idx < sortedOffsets.length; idx++) {
      const rOff = sortedOffsets[idx];
      const pIdx = rOff === 0 ? 0 : rOff - 1;
      const periodInv = rawInvs.find((inv) => {
        if (!inv) return false;
        if (rOff === 0) return !inv.isChild;
        if (Number.isInteger(Number(inv.rowOffset)) && Number(inv.rowOffset) === rOff) return true;
        if (inv.isChild && parentRowNum > 0 && Number(inv.childRowNum) - parentRowNum === rOff) return true;
        return false;
      }) || rawInvs[idx] || null;
      const revOvEntry = job.periodRevenueOverrides?.[String(pIdx)] || null;
      const invAmt = periodInv ? (parseMoney(periodInv.amount, thousandsSeparator) || 0) : 0;
      const invRech = periodInv ? (parseMoney(periodInv.ofWhichRechgd, thousandsSeparator) || 0) : 0;
      const netInv = Math.max(0, invAmt - invRech);
      const rowInterval = baseMonthlyRev > 0 && netInv > 0
        ? Math.max(1, Math.round(netInv / baseMonthlyRev))
        : 1;

      let periodYm = "";
      let periodLabel = rOff === 0 ? "Period 1" : `Period ${rOff}`;
      let periodFullLabel = periodLabel;
      if (baseYmVal !== null) {
        const sYmVal = baseYmVal + cumMonths;
        const eYmVal = sYmVal + rowInterval - 1;
        cumMonths += rowInterval;
        const sYr = Math.floor(sYmVal / 12);
        const sMo = ((sYmVal % 12) + 12) % 12;
        const eYr = Math.floor(eYmVal / 12);
        const eMo = ((eYmVal % 12) + 12) % 12;
        periodYm = `${sYr}-${String(sMo + 1).padStart(2, "0")}`;
        periodLabel =
          rowInterval > 1
            ? `${SHORT_MONTHS[sMo]} ${sYr}–${SHORT_MONTHS[eMo]} ${eYr}`
            : `${SHORT_MONTHS[sMo]} ${sYr}`;
        periodFullLabel = formatPeriodFullMonthRangeLabel_(sYmVal, rowInterval);
      } else {
        cumMonths += rowInterval;
        const sendYm = parseInvoiceDateToYmd(periodInv?.sendDate).slice(0, 7);
        if (/^\d{4}-\d{2}$/.test(sendYm)) {
          periodYm = sendYm;
          periodLabel = formatYmMonthLabel_(sendYm) || periodLabel;
          periodFullLabel = formatYmFullMonthLabel_(sendYm) || periodLabel;
        }
      }

      const effYm = revOvEntry?.ym || periodYm;
      if (revOvEntry?.ym && /^\d{4}-\d{2}$/.test(revOvEntry.ym) && revOvEntry.ym !== periodYm && rowInterval === 1) {
        periodLabel = formatYmMonthLabel_(revOvEntry.ym) || periodLabel;
        periodFullLabel = formatYmFullMonthLabel_(revOvEntry.ym) || periodFullLabel;
      }

      const revTarget = resolveFixedRetainerPeriodTargetRevenue({
        baseMonthlyRevenue: baseMonthlyRev,
        rowInterval,
        jobExtraFields: Object.keys(revOvMap).length > 0 ? { _periodRevenueOverrides: revOvMap } : null,
        periodIndex: pIdx,
        rowOffset: rOff,
        periodYm: effYm,
      });

      const dcTarget = resolveFixedRetainerPeriodTargetDirectCosts({
        baseMonthlyDirectCosts: baseMonthlyDc,
        rowInterval,
        hasActivePeriodInvoice: Boolean(periodInv && invAmt > 0),
        jobExtraFields: Object.keys(dcOvMap).length > 0 ? { _periodDirectCostOverrides: dcOvMap } : null,
        periodIndex: pIdx,
        rowOffset: rOff,
        periodYm: effYm,
      });

      const periodRecharged = round2(billingStats?.rechargedByRowOffset?.get(rOff) || 0);
      const periodBillable = round2(revTarget.targetRevenue + periodRecharged);
      const periodInvoicedTotal = round2(billingStats?.invoicedGrossByRowOffset?.get(rOff) || 0);
      const periodLeftToInvoice = Math.max(0, round2(periodBillable - periodInvoicedTotal));

      periodSummaries.push({
        periodIndex: pIdx,
        rowOffset: rOff,
        periodYm: effYm,
        periodLabel,
        periodFullLabel,
        retainerPeriodId: revOvEntry?.retainerPeriodId || null,
        rowInterval,
        basePeriodRevenue: revTarget.baseTargetRevenue,
        effectivePeriodRevenue: revTarget.targetRevenue,
        isPeriodOverridden: revTarget.isOverridden,
        periodRecharged,
        periodBillable,
        periodInvoicedTotal,
        periodLeftToInvoice,
        periodDirectCosts: dcTarget.targetDirectCosts,
      });
    }
    return periodSummaries;
  };

  const attachJobSummary = (je) => {
    const { job } = je;
    const jKey = String(job.jobUuid || job.id || `${job.type}:${job.rowNumber}:${job.jobName}`);
    const revNum = Number.isFinite(Number(job.revNum)) ? Number(job.revNum) : (parseMoney(job.revenue, thousandsSeparator) || 0);
    const dcNum = Number.isFinite(Number(job.dcNum)) ? Number(job.dcNum) : (parseMoney(job.directCosts, thousandsSeparator) || 0);
    const rechNum = parseMoney(job.rechargedExpenses, thousandsSeparator) || 0;
    const billing = jobBillingStatsMap.get(jKey) || {
      realInvoicedTotal: 0,
      invoicedGrossByRowOffset: new Map(),
      rechargedByRowOffset: new Map(),
    };
    const totalBillable = round2(revNum + rechNum);
    const leftToInvoice = round2(totalBillable - billing.realInvoicedTotal);
    const jobMonthStartYmd = parseInvoiceDateToYmd(job.startDate);
    const seriesKey = job.isVariableRetainer ? `${String(job.client || "").trim().toLowerCase()}|||${resolveDisplayJobName(job).toLowerCase()}` : "";
    const seriesBounds = seriesKey ? varSeriesBoundsMap.get(seriesKey) : null;
    const { startDate, endDate, noEndDate, dateRangeLabel, pushedFields: pushedSummaryFields } = resolveAttachedJobDateSummary(job, { seriesBounds, parseYmd: parseInvoiceDateToYmd, formatRange: formatJobDateRangeLabel, fallbackStartYmd: jobMonthStartYmd });

    const isFixedRetainerJob =
      String(job.projectRetainer || "").toLowerCase().includes("retainer") &&
      !job.isVariableRetainer &&
      !job.isVariableRetainerSeries;

    const fixedRetainerRevenuePeriods = isFixedRetainerJob
      ? buildFixedRetainerRevenuePeriodSummaries_(job, revNum, dcNum, billing)
      : null;

    let matchedPeriodRevenueSummary = null;
    if (fixedRetainerRevenuePeriods && fixedRetainerRevenuePeriods.length > 0 && je.slots?.length > 0) {
      const firstSlot = je.slots[0];
      const slotRowOff =
        firstSlot?.rowOffset !== null && firstSlot?.rowOffset !== undefined && Number.isInteger(Number(firstSlot.rowOffset)) && Number(firstSlot.rowOffset) >= 0
          ? Number(firstSlot.rowOffset)
          : (firstSlot?.isChild && Number(firstSlot?.childRowNum) > Number(job.rowNumber) && Number(job.rowNumber) > 0
            ? Number(firstSlot.childRowNum) - Number(job.rowNumber)
            : null);
      const sendYm = firstSlot.sendDate ? String(firstSlot.sendDate).slice(0, 7) : "";
      matchedPeriodRevenueSummary =
        (slotRowOff !== null
          ? fixedRetainerRevenuePeriods.find((p) => p.rowOffset === slotRowOff) || null
          : null) ||
        (/^\d{4}-\d{2}$/.test(sendYm)
          ? fixedRetainerRevenuePeriods.find((p) => p.periodYm === sendYm) || null
          : null) ||
        (fixedRetainerRevenuePeriods.length === 1 ? fixedRetainerRevenuePeriods[0] : null);
    }

    let varPeriodLabel = "";
    let linkedPeriodYm = "";
    let linkedMonthFullLabel = "";
    let retainerToDateRevenueSummary = null;
    if (isFixedRetainerJob && fixedRetainerRevenuePeriods && fixedRetainerRevenuePeriods.length > 0) {
      const elapsedPeriods = fixedRetainerRevenuePeriods.filter(
        (p) => p.periodYm && /^\d{4}-\d{2}$/.test(p.periodYm) && p.periodYm <= currentMonthYm
      );
      if (elapsedPeriods.length > 0) {
        const feeToDate = round2(elapsedPeriods.reduce((s, p) => s + (p.effectivePeriodRevenue || 0), 0));
        const rechargedToDate = round2(elapsedPeriods.reduce((s, p) => s + (p.periodRecharged || 0), 0));
        const billableToDate = round2(elapsedPeriods.reduce((s, p) => s + (p.periodBillable || 0), 0));
        const invoicedToDate = round2(elapsedPeriods.reduce((s, p) => s + (p.periodInvoicedTotal || 0), 0));
        retainerToDateRevenueSummary = {
          periodCount: elapsedPeriods.length,
          monthCount: elapsedPeriods.reduce((s, p) => s + Math.max(1, Number(p.rowInterval) || 1), 0),
          rangeLabel: formatRetainerToDateRangeLabel_(
            elapsedPeriods[0].periodLabel,
            elapsedPeriods[elapsedPeriods.length - 1].periodLabel
          ),
          feeToDate,
          rechargedToDate,
          billableToDate,
          invoicedToDate,
          leftToInvoiceToDate: Math.max(0, round2(billableToDate - invoicedToDate)),
        };
      }
      const firstSlotSendYm = je.slots?.[0]?.sendDate ? String(je.slots[0].sendDate).slice(0, 7) : "";
      linkedPeriodYm = matchedPeriodRevenueSummary?.periodYm || (/^\d{4}-\d{2}$/.test(firstSlotSendYm) ? firstSlotSendYm : "");
      linkedMonthFullLabel = matchedPeriodRevenueSummary?.periodFullLabel || formatYmFullMonthLabel_(firstSlotSendYm);
    } else if (job.isVariableRetainer && String(job.type || "Confirmed") === "Confirmed") {
      const varYm = jobMonthStartYmd ? jobMonthStartYmd.slice(0, 7) : "";
      varPeriodLabel = formatYmMonthLabel_(jobMonthStartYmd);
      if (varYm) {
        linkedPeriodYm = varYm;
        linkedMonthFullLabel = formatYmFullMonthLabel_(varYm) || varPeriodLabel;
      }
      const siblings = [...(varSeriesRowsMap.get(seriesKey) || [job])].sort((a, b) => {
        const ya = parseInvoiceDateToYmd(a.startDate);
        const yb = parseInvoiceDateToYmd(b.startDate);
        if (ya && yb && ya !== yb) return ya < yb ? -1 : 1;
        return (a.rowNumber || 0) - (b.rowNumber || 0);
      });
      const elapsedMonths = siblings.filter((m) => {
        const ymd = parseInvoiceDateToYmd(m.startDate);
        return ymd && ymd.slice(0, 7) <= currentMonthYm;
      });
      if (elapsedMonths.length > 0) {
        const firstLabel = formatYmMonthLabel_(parseInvoiceDateToYmd(elapsedMonths[0].startDate));
        const lastLabel = formatYmMonthLabel_(parseInvoiceDateToYmd(elapsedMonths[elapsedMonths.length - 1].startDate));
        let feeToDate = 0;
        let rechargedToDate = 0;
        let invoicedToDate = 0;
        for (const m of elapsedMonths) {
          const mRev = Number.isFinite(Number(m.revNum))
            ? Number(m.revNum)
            : (parseMoney(m.revenue, thousandsSeparator) || 0);
          const mRech = parseMoney(m.rechargedExpenses, thousandsSeparator) || 0;
          const mStatsKey = String(m.jobUuid || m.id || `${m.type}:${m.rowNumber}:${m.jobName}`);
          const mInv = jobBillingStatsMap.get(mStatsKey)?.realInvoicedTotal || 0;
          feeToDate += mRev;
          rechargedToDate += mRech;
          invoicedToDate += mInv;
        }
        feeToDate = round2(feeToDate);
        rechargedToDate = round2(rechargedToDate);
        const billableToDate = round2(feeToDate + rechargedToDate);
        invoicedToDate = round2(invoicedToDate);
        retainerToDateRevenueSummary = {
          periodCount: elapsedMonths.length,
          monthCount: elapsedMonths.length,
          rangeLabel: formatRetainerToDateRangeLabel_(firstLabel, lastLabel),
          feeToDate,
          rechargedToDate,
          billableToDate,
          invoicedToDate,
          leftToInvoiceToDate: Math.max(0, round2(billableToDate - invoicedToDate)),
        };
      }
    }

    return {
      jobId: job.id || jKey,
      statsKey: jKey,
      seriesKey,
      jobUuid: job.jobUuid || null,
      retainerSeriesId: job.retainerSeriesId || null,
      rowNumber: job.rowNumber ?? null,
      type: job.type || "Confirmed",
      client: job.client || "",
      jobName: String(job.jobName || "").trim(),
      displayJobName: resolveDisplayJobName(job),
      monthLabel: Array.from(je.monthLabels).join(", "),
      projectRetainer: job.projectRetainer || "Project",
      isFixedRetainer: isFixedRetainerJob,
      isVariableRetainer: Boolean(job.isVariableRetainer),
      projectCode: job.projectCode || "",
      startDate,
      endDate,
      noEndDate,
      dateRangeLabel,
      ...pushedSummaryFields,
      vat: job.vat || "Yes",
      revNum,
      dcNum,
      rechargedExpenses: rechNum,
      ...(fixedRetainerRevenuePeriods ? { fixedRetainerRevenuePeriods } : {}),
      ...(matchedPeriodRevenueSummary ? { matchedPeriodRevenueSummary } : {}),
      ...(varPeriodLabel ? { varPeriodLabel } : {}),
      ...(linkedPeriodYm ? { linkedPeriodYm } : {}),
      ...(linkedMonthFullLabel ? { linkedMonthFullLabel } : {}),
      ...(retainerToDateRevenueSummary ? { retainerToDateRevenueSummary } : {}),
      invoicedTotal: billing.realInvoicedTotal,
      leftToInvoice,
      allocatedNetAmount: je.allocatedNetAmount,
      receivedNetAmount: je.receivedNetAmount,
      balanceNetAmount: je.balanceNetAmount,
      ofWhichRechgd: je.ofWhichRechgd,
      slots: je.slots,
    };
  };

  // Helper to build a finalized row object
  const finalizeInvoiceRow = ({
    id,
    matchedAcct,
    rawInvoiceNo,
    isPlaceholder,
    isAutoPlaceholderFlag,
    isUnassigned,
    jobEntries,
    slotStatuses,
    hasBalanceTranche,
    slotSendDate,
    slotDays,
    balanceDays,
    primaryInvoiceUuid,
    slotDesc = "",
  }) => {
    const attachedJobs = (jobEntries || []).map(attachJobSummary);
    const isMultiJobSplit = attachedJobs.length > 1;

    const cleanAcctNo = matchedAcct?.invoiceNumber ? String(matchedAcct.invoiceNumber).replace(/^['#]+/, "").trim() : "";
    const cleanSlotNo = String(rawInvoiceNo || "").replace(/^['#]+/, "").trim();
    const canonicalInvoiceNo = isPlaceholder ? "" : (cleanAcctNo || cleanSlotNo);
    const earlyIsCreditNote = Boolean(
      !isPlaceholder &&
      (matchedAcct?.isCreditNote ||
        String(matchedAcct?.invoiceType || "").toUpperCase() === "ACCRECCREDIT" ||
        String(matchedAcct?.invoiceType || "").toUpperCase() === "CREDITMEMO" ||
        Number(matchedAcct?.subTotal ?? 0) < -0.005 ||
        Number(matchedAcct?.total ?? 0) < -0.005 ||
        /^(?:CN|CR)(?:[-_\s#]|\d)/i.test(canonicalInvoiceNo))
    );
    const formattedDisplay = canonicalInvoiceNo
      ? ((invFormatRule
          ? formatInvoiceRefForDisplay(canonicalInvoiceNo, invFormatRule, {
              invoiceType: matchedAcct?.invoiceType || "",
              isCreditNote: earlyIsCreditNote,
            })
          : canonicalInvoiceNo) || canonicalInvoiceNo)
      : "";
    const invoiceNo = isPlaceholder
      ? ""
      : (formattedDisplay || canonicalInvoiceNo);
    const displayRef = isPlaceholder
      ? "Placeholder"
      : (invoiceNo || "—");

    const currencyCode = String(matchedAcct?.currencyCode || baseCurrency).toUpperCase();
    const currencyRate = Number(matchedAcct?.currencyRate || 1) > 0 ? Number(matchedAcct?.currencyRate || 1) : 1;
    const isForeignCurrency = Boolean(matchedAcct && currencyCode !== baseCurrency && currencyRate !== 1);

    const slotTotalNet = round2(attachedJobs.reduce((s, aj) => s + (aj.allocatedNetAmount || 0), 0));
    const slotTotalRech = round2(attachedJobs.reduce((s, aj) => s + (aj.ofWhichRechgd || 0), 0));

    let netAmount = 0;
    let vatAmount = 0;
    let grossAmount = 0;
    let vatEstimated = false;
    let nativeNetAmount = 0;
    let nativeGrossAmount = 0;
    let acctPaidGross = 0;
    let acctDueGross = 0;

    if (matchedAcct) {
      const subBase = round2(Number(matchedAcct.subTotalGbp ?? matchedAcct.subTotal ?? 0));
      const taxBase = round2(Number(matchedAcct.taxTotalGbp ?? matchedAcct.taxTotal ?? 0));
      const totBase = round2(Number(matchedAcct.totalGbp ?? matchedAcct.total ?? 0));
      netAmount = subBase !== 0 ? subBase : round2(totBase - taxBase);
      vatAmount = taxBase;
      grossAmount = totBase !== 0 ? totBase : round2(netAmount + vatAmount);
      nativeNetAmount = round2(Number(matchedAcct.subTotal ?? matchedAcct.total ?? netAmount));
      nativeGrossAmount = round2(Number(matchedAcct.total ?? grossAmount));
      acctPaidGross = round2(Number(matchedAcct.amountPaidGbp ?? matchedAcct.amountPaid ?? 0));
      acctDueGross = round2(Number(matchedAcct.amountDueGbp ?? matchedAcct.amountDue ?? 0));
    } else {
      netAmount = slotTotalNet;
      // Estimate VAT from attached job(s) VAT setting
      vatAmount = round2(
        attachedJobs.reduce((sum, aj) => {
          const isNoVat = String(aj.vat || "Yes").trim().toLowerCase() === "no";
          return sum + (isNoVat ? 0 : (aj.allocatedNetAmount || 0) * safeVatRate);
        }, 0)
      );
      grossAmount = round2(netAmount + vatAmount);
      nativeNetAmount = netAmount;
      nativeGrossAmount = grossAmount;
      vatEstimated = true;
    }

    const isCreditNote = Boolean(
      !isPlaceholder &&
      (matchedAcct?.isCreditNote ||
        String(matchedAcct?.invoiceType || "").toUpperCase() === "ACCRECCREDIT" ||
        String(matchedAcct?.invoiceType || "").toUpperCase() === "CREDITMEMO" ||
        netAmount < -0.005 ||
        grossAmount < -0.005 ||
        /^(?:CN|CR)(?:[-_\s#]|\d)/i.test(invoiceNo))
    );

    const acctIssueYmd = parseInvoiceDateToYmd(matchedAcct?.issueDate);
    const acctDueYmd = parseInvoiceDateToYmd(matchedAcct?.dueDate);
    const acctPaidYmd = parseInvoiceDateToYmd(matchedAcct?.fullyPaidDate);

    const status = resolvePortalInvoiceCanonicalStatus({
      isPlaceholder,
      slotStatuses,
      acctStatus: matchedAcct?.status || "",
      amountPaid: acctPaidGross,
      amountDue: acctDueGross,
      fullyPaidDate: acctPaidYmd,
      isCreditNote,
      hasBalanceTranche,
    });

    // Determine paid vs remaining balance (excl. VAT primary + incl. VAT)
    let paidNetAmount = 0;
    let balanceNetAmount = netAmount;
    let paidGrossAmount = 0;
    let balanceGrossAmount = grossAmount;

    if (isCreditNote) {
      if (status === "Paid") {
        paidNetAmount = netAmount;
        balanceNetAmount = 0;
        paidGrossAmount = grossAmount;
        balanceGrossAmount = 0;
      } else if (
        matchedAcct &&
        Math.abs(grossAmount) > 0.01 &&
        Math.abs(acctPaidGross) > 0.01 &&
        Math.abs(acctDueGross) > 0.01
      ) {
        const ratio = Math.min(1, Math.max(0, Math.abs(acctPaidGross) / Math.abs(grossAmount)));
        paidGrossAmount = -Math.abs(acctPaidGross);
        balanceGrossAmount = round2(grossAmount - paidGrossAmount);
        paidNetAmount = round2(netAmount * ratio);
        balanceNetAmount = round2(netAmount - paidNetAmount);
      } else {
        paidNetAmount = 0;
        balanceNetAmount = netAmount;
        paidGrossAmount = 0;
        balanceGrossAmount = grossAmount;
      }
    } else if (status === "Paid") {
      paidNetAmount = netAmount;
      balanceNetAmount = 0;
      paidGrossAmount = grossAmount;
      balanceGrossAmount = 0;
    } else if (status === "Part-paid") {
      const slotPaidSum = round2(attachedJobs.reduce((s, aj) => s + (aj.receivedNetAmount || 0), 0));
      const slotBalSum = round2(attachedJobs.reduce((s, aj) => s + (aj.balanceNetAmount || 0), 0));
      if (matchedAcct && Math.abs(grossAmount) > 0.01 && acctPaidGross > 0) {
        const ratio = Math.min(1, Math.max(0, acctPaidGross / grossAmount));
        paidGrossAmount = acctPaidGross;
        balanceGrossAmount = round2(Math.max(0, grossAmount - acctPaidGross));
        paidNetAmount = round2(netAmount * ratio);
        balanceNetAmount = round2(Math.max(0, netAmount - paidNetAmount));
      } else if (slotPaidSum > 0 && Math.abs(slotPaidSum + slotBalSum - netAmount) <= 0.05) {
        paidNetAmount = slotPaidSum;
        balanceNetAmount = round2(Math.max(0, netAmount - slotPaidSum));
        const ratio = netAmount > 0 ? paidNetAmount / netAmount : 0;
        paidGrossAmount = round2(grossAmount * ratio);
        balanceGrossAmount = round2(Math.max(0, grossAmount - paidGrossAmount));
      } else if (slotPaidSum > 0) {
        paidNetAmount = Math.min(netAmount, slotPaidSum);
        balanceNetAmount = round2(Math.max(0, netAmount - paidNetAmount));
        const ratio = netAmount > 0 ? paidNetAmount / netAmount : 0;
        paidGrossAmount = round2(grossAmount * ratio);
        balanceGrossAmount = round2(Math.max(0, grossAmount - paidGrossAmount));
      }
    }

    const percentPaid =
      status === "Paid"
        ? 100
        : netAmount > 0.005
          ? Math.min(100, Math.max(0, round2((paidNetAmount / netAmount) * 100)))
          : 0;

    // Dates & days to pay via unified 3-tier payment timing engine
    const sendDate = acctIssueYmd || slotSendDate || "";
    const isPrePulse = Boolean(cleanPulseStart && sendDate && sendDate < cleanPulseStart);
    const allSlotsForTiming = attachedJobs.flatMap((aj) => aj.slots || []);
    const balanceSlotForTiming = allSlotsForTiming.find((s) => String(s.status || "").toLowerCase().includes("balance"));
    const timingSlot = balanceSlotForTiming || allSlotsForTiming[0] || null;
    const customerNameForTiming =
      String(matchedAcct?.contactName || "").trim() ||
      attachedJobs[0]?.client ||
      "";
    const customerStat = lookupCustomerPaymentStatPure(customerPaymentStats, customerNameForTiming);

    const effOvDate = String(timingSlot?.overridePaymentDate || matchedAcct?.overridePaymentDate || "").trim();
    const effOvNote = String(timingSlot?.overrideNote || matchedAcct?.overrideNote || "").trim();
    const effOvStatus = String(timingSlot?.overrideStatus || matchedAcct?.overrideStatus || "").trim();

    const timing = resolveInvoicePaymentDates({
      status,
      isCreditNote,
      isPlaceholder: Boolean(
        isPlaceholder &&
          isAutoPlaceholderFlag &&
          isAutoPlaceholderInvoiceSlot({
            invoice_ref: rawInvoiceNo,
            status,
            accounting_invoice_id: matchedAcct?.id || null,
          })
      ),
      sendDateYmd: sendDate,
      termsDueDateYmd: timingSlot?.termsDueDate || "",
      termsDays:
        timingSlot?.termsDaysToPay !== null && timingSlot?.termsDaysToPay !== undefined
          ? timingSlot.termsDaysToPay
          : null,
      acctDueDateYmd: acctDueYmd,
      acctPaidDateYmd: acctPaidYmd,
      defaultDaysToPay,
      expectedPaymentDateMode: resolvedExpectedMode,
      customerStat,
      overridePaymentDateYmd: effOvDate,
      overrideNote: effOvNote,
      overrideStatus: effOvStatus,
      todayYmd: cleanToday,
      stalePushDays,
      rollPastDueToFuture: false,
      existingDaysToPay: hasBalanceTranche && balanceDays !== null ? balanceDays : slotDays,
      storedPredictedDateYmd: timingSlot?.predictedPaymentDate || "",
      storedPredictedDaysToPay: timingSlot?.predictedDaysToPay ?? null,
      storedPaymentDateSource: timingSlot?.paymentDateSource || "",
      hasAttachedJobSlot: attachedJobs.length > 0,
    });

    const effectiveTermsDays = timing.termsDaysToPay;
    const daysToPay = timing.effectiveDaysToPay;
    const paymentDate = timing.effectivePaymentDateYmd;
    const paymentDateKind = timing.paymentDateKind;
    const isOverdue = timing.isOverdue;
    const overdueDays = timing.overdueDays;

    let isOverdueToSend = false;
    let overdueToSendDays = 0;
    if (!isCreditNote && (status === "None" || status === "Draft") && sendDate && sendDate < cleanToday) {
      const diff = diffDaysBetweenYmd(sendDate, cleanToday);
      if (diff !== null && diff > 0) {
        isOverdueToSend = true;
        overdueToSendDays = diff;
      }
    }

    const client =
      String(matchedAcct?.contactName || "").trim() ||
      attachedJobs[0]?.client ||
      "";

    const rechargedAmount =
      matchedAcct && Number(matchedAcct.rechargedAmountGbp || 0) !== 0
        ? round2(Number(matchedAcct.rechargedAmountGbp))
        : slotTotalRech;

    const descInfo = buildDescriptionParts({
      acctRef: matchedAcct?.reference || "",
      acctLineSummary: matchedAcct?.lineSummary || "",
      jobSlotDesc: slotDesc,
      jobName: attachedJobs[0]?.displayJobName || "",
    });

    const jobNamesJoined = attachedJobs.map((aj) => aj.displayJobName || aj.jobName).filter(Boolean).join(", ");
    const rowSearchText = [
      invoiceNo,
      canonicalInvoiceNo && canonicalInvoiceNo !== invoiceNo ? canonicalInvoiceNo : "",
      cleanAcctNo && cleanAcctNo !== invoiceNo && cleanAcctNo !== canonicalInvoiceNo ? cleanAcctNo : "",
      isPlaceholder ? (isAutoPlaceholderFlag ? "placeholder - auto" : "placeholder - manual") : "",
      client,
      descInfo.reference,
      descInfo.lineSummary,
      slotDesc,
      jobNamesJoined,
      ...attachedJobs.flatMap((aj) => [aj.client, aj.jobName, aj.dateRangeLabel || "", aj.projectCode, aj.monthLabel]),
      isUnassigned ? (isPrePulse ? "pre-pulse" : "unassigned") : (isPrePulse ? "pre-pulse" : ""),
      isCreditNote ? "credit note" : "",
      timing.hasActiveOverride ? "custom" : "",
      timing.hasLapsedOverride ? "missed" : "",
      timing.overrideNote || "",
      status,
      currencyCode,
      String(netAmount),
      String(grossAmount),
    ]
      .filter(Boolean)
      .join("\n")
      .toLowerCase();

    const hasUnallocatedRemainder = Boolean(
      matchedAcct &&
        !isUnassigned &&
        !isPlaceholder &&
        (netAmount === 0 || slotTotalNet === 0 || Math.sign(netAmount) === Math.sign(slotTotalNet)) &&
        Math.abs(netAmount) > 0.02 &&
        Math.abs(netAmount) - Math.abs(slotTotalNet) > 0.02
    );
    const rowObj = {
      id,
      invoiceNo,
      canonicalInvoiceNo,
      rawAccountingInvoiceNo: cleanAcctNo || cleanSlotNo,
      displayRef,
      isPlaceholder,
      isAutoPlaceholder: Boolean(isAutoPlaceholderFlag),
      isUnassigned: Boolean(isUnassigned),
      hasUnallocatedRemainder,
      unallocatedNetAmount: hasUnallocatedRemainder ? round2(netAmount - slotTotalNet) : 0,
      isPrePulse,
      isCreditNote,
      isMultiJobSplit,
      hasAccountingMatch: Boolean(matchedAcct),
      accountingInvoiceId: matchedAcct?.id || null,
      primaryInvoiceUuid: primaryInvoiceUuid || null,
      accountingJobHint: String(matchedAcct?.job || "").trim(),
      allocatedInvoiceNumbers: Array.isArray(matchedAcct?.allocatedInvoiceNumbers)
        ? matchedAcct.allocatedInvoiceNumbers
        : [],
      client,
      reference: descInfo.reference,
      lineSummary: descInfo.lineSummary,
      lineCount: Number(matchedAcct?.lineCount || 0),
      lineItems: Array.isArray(matchedAcct?.lineItems) ? matchedAcct.lineItems : [],
      displayDescription: descInfo.displayDescription,
      secondaryDescription: descInfo.secondaryDescription,
      netAmount,
      vatAmount,
      grossAmount,
      vatEstimated,
      paidNetAmount,
      balanceNetAmount,
      paidGrossAmount,
      balanceGrossAmount,
      percentPaid,
      rechargedAmount,
      currencyCode,
      currencyRate,
      isForeignCurrency,
      nativeNetAmount,
      nativeGrossAmount,
      status,
      sendDate,
      daysToPay,
      termsDays: effectiveTermsDays,
      paymentDate,
      paymentDateKind,
      paymentDateSource: timing.paymentDateSource,
      termsDueDate: timing.termsDueDateYmd,
      termsDaysToPay: timing.termsDaysToPay,
      predictedPaymentDate: timing.predictedPaymentDateYmd,
      predictedDaysToPay: timing.predictedDaysToPay,
      p75PaymentDate: timing.p75PaymentDateYmd,
      customerPaymentSampleCount: timing.customerSampleCount,
      customerMedianDaysToPay: timing.customerMedianDaysToPay,
      customerMedianSlippageDays: timing.customerMedianSlippageDays,
      overridePaymentDate: timing.overridePaymentDateYmd,
      overrideNote: timing.overrideNote,
      overrideStatus: timing.overrideStatus,
      hasActiveOverride: timing.hasActiveOverride,
      hasLapsedOverride: timing.hasLapsedOverride,
      accountingDueDate: acctDueYmd || timing.termsDueDateYmd,
      accountingFullyPaidDate: acctPaidYmd,
      isOverdue,
      overdueDays,
      isOverdueToSend,
      overdueToSendDays,
      attachedJobs,
      siblingInvoiceIdsByJob: {},
      _searchText: rowSearchText,
    };

    unifiedRows.push(rowObj);

    // Register row ID for sibling cross-linking on each attached job and variable retainer series
    for (const aj of attachedJobs) {
      const stats = jobBillingStatsMap.get(aj.statsKey);
      if (stats && !stats.siblingIds.includes(rowObj.id)) {
        stats.siblingIds.push(rowObj.id);
      }
      if (aj.seriesKey) {
        if (!seriesSiblingMap.has(aj.seriesKey)) seriesSiblingMap.set(aj.seriesKey, []);
        const list = seriesSiblingMap.get(aj.seriesKey);
        if (!list.includes(rowObj.id)) list.push(rowObj.id);
      }
    }
  };

  // Emit grouped real invoices attached to jobs
  for (const grp of realInvoiceGroups.values()) {
    const firstJe = Array.from(grp.jobEntriesMap.values())[0];
    const firstSlotDesc = firstJe?.slots?.[0]?.description || "";
    const rawRefFallback = Array.from(grp.rawRefs)[0] || "";
    finalizeInvoiceRow({
      id: grp.id,
      matchedAcct: grp.matchedAcct,
      rawInvoiceNo: rawRefFallback,
      isPlaceholder: false,
      isAutoPlaceholderFlag: false,
      isUnassigned: false,
      jobEntries: Array.from(grp.jobEntriesMap.values()),
      slotStatuses: grp.slotStatuses,
      hasBalanceTranche: grp.hasBalanceTranche,
      slotSendDate: grp.firstSendDate,
      slotDays: grp.firstDays,
      balanceDays: grp.balanceDays,
      primaryInvoiceUuid: grp.primaryInvoiceUuid,
      slotDesc: firstSlotDesc,
    });
  }

  // Emit scheduled / placeholder slots from Confirmed jobs
  for (let i = 0; i < placeholderItems.length; i++) {
    const { job, slot } = placeholderItems[i];
    const mBadge = buildJobMonthBadge(job, slot);
    const jKey = String(job.jobUuid || job.id || `${job.type}:${job.rowNumber}:${job.jobName}`);
    const phId = `ph:${slot.invoiceUuid || `${jKey}:${slot.slotIndex}`}:${i}`;
    const isAutoPh = Boolean(
      slot.ref &&
      (slot.ref.toUpperCase().startsWith("PLACE-INV") || slot.ref.toUpperCase().startsWith("PLACE"))
    );

    finalizeInvoiceRow({
      id: phId,
      matchedAcct: null,
      rawInvoiceNo: slot.ref,
      isPlaceholder: true,
      isAutoPlaceholderFlag: isAutoPh,
      isUnassigned: false,
      jobEntries: [
        {
          job,
          slots: [slot],
          allocatedNetAmount: slot.amount,
          receivedNetAmount: 0,
          balanceNetAmount: slot.amount,
          ofWhichRechgd: slot.ofWhichRechgd,
          monthLabels: new Set(mBadge ? [mBadge] : []),
        },
      ],
      slotStatuses: [slot.status],
      hasBalanceTranche: false,
      slotSendDate: slot.sendDate,
      slotDays: slot.days,
      balanceDays: null,
      primaryInvoiceUuid: slot.invoiceUuid,
      slotDesc: slot.description || "",
    });
  }

  // Emit unassigned accounting invoices (and unlinked credit notes)
  for (const acct of visibleAcctRows) {
    const gKey = getAcctGroupKey(acct);
    if (matchedAcctKeys.has(gKey)) continue;
    // Also guard against ref-only collisions if already matched by another acct row with same number
    const refKey = `ref:${normalizeInvRefKey(acct.invoiceNumber)}`;
    if (realInvoiceGroups.has(refKey)) continue;
    // Suppress permanently ignored accounting invoices / credit notes from unassigned inbox & KPIs
    if (findIgnoredAccountingItemMatch(ignoredInvLookup, acct, invFormatRule)) continue;

    finalizeInvoiceRow({
      id: `unassigned:${acct.id || normalizeInvRefKey(acct.invoiceNumber)}`,
      matchedAcct: acct,
      rawInvoiceNo: acct.invoiceNumber,
      isPlaceholder: false,
      isAutoPlaceholderFlag: false,
      isUnassigned: true,
      jobEntries: [],
      slotStatuses: [],
      hasBalanceTranche: false,
      slotSendDate: "",
      slotDays: null,
      balanceDays: null,
      primaryInvoiceUuid: null,
    });
  }

  // Wire sibling invoice IDs on each row so the detail modal can jump to sibling invoices on the same job/series
  for (const row of unifiedRows) {
    for (const aj of row.attachedJobs) {
      const seriesList = aj.seriesKey ? seriesSiblingMap.get(aj.seriesKey) : null;
      const directList = jobBillingStatsMap.get(aj.statsKey)?.siblingIds || [];
      const merged = seriesList && seriesList.length > 0 ? seriesList : directList;
      row.siblingInvoiceIdsByJob[aj.jobId] = merged;
    }
  }

  return unifiedRows;
}

const ALL_DATES_FILTERS = new Set(["overdue", "overdueToSend", "unassigned", "awaiting", "attention"]);

export function isAllDatesActionFilter(filter) {
  return ALL_DATES_FILTERS.has(String(filter || ""));
}

export function resolveDateWindowBounds({
  period = "thisMonth",
  from = "",
  to = "",
  fyStartYmd = "",
  fyEndYmd = "",
  todayYmd = getTodayLocalIsoDate(),
} = {}) {
  const b = getDefaultMonthBounds(todayYmd);
  switch (period) {
    case "nextMonth":
      return { fromYmd: b.nextMonthStartYmd, toYmd: b.nextMonthEndYmd, label: "Next month", isBounded: true };
    case "lastMonth":
      return { fromYmd: b.lastMonthStartYmd, toYmd: b.lastMonthEndYmd, label: "Last month", isBounded: true };
    case "last3Months":
      return { fromYmd: b.last3MonthsStartYmd, toYmd: b.monthEndYmd, label: "Last 3 months", isBounded: true };
    case "fy":
      return {
        fromYmd: fyStartYmd || b.monthStartYmd,
        toYmd: fyEndYmd || b.monthEndYmd,
        label: "Current financial year",
        isBounded: true,
      };
    case "all":
      return { fromYmd: "", toYmd: "", label: "All time", isBounded: false };
    case "activeUpcoming":
      return { fromYmd: b.monthStartYmd, toYmd: "", label: "Active & upcoming", isBounded: false };
    case "past":
      return { fromYmd: "", toYmd: b.lastMonthEndYmd, label: "Past", isBounded: false };
    case "custom": {
      const cleanFrom = parseInvoiceDateToYmd(from);
      const cleanTo = parseInvoiceDateToYmd(to);
      return {
        fromYmd: cleanFrom,
        toYmd: cleanTo,
        label: "Custom range",
        isBounded: Boolean(cleanFrom && cleanTo),
      };
    }
    case "fromMonthStart":
      return { fromYmd: b.monthStartYmd, toYmd: "", label: "From 1st of month", isBounded: false };
    case "thisMonth":
    default:
      return { fromYmd: b.monthStartYmd, toYmd: b.monthEndYmd, label: "This month", isBounded: true };
  }
}

function matchesDateRange(sendDateYmd, fromYmd, toYmd) {
  if (!fromYmd && !toYmd) return true;
  if (!sendDateYmd) return true; // Keep undated invoices visible rather than dropping silently
  if (fromYmd && sendDateYmd < fromYmd) return false;
  if (toYmd && sendDateYmd > toYmd) return false;
  return true;
}

export function computePortalInvoicesKpis(
  invoices = [],
  {
    period = "thisMonth",
    from = "",
    to = "",
    fyStartYmd = "",
    fyEndYmd = "",
    todayYmd = getTodayLocalIsoDate(),
    includePrePulse = false,
  } = {}
) {
  const b = getDefaultMonthBounds(todayYmd);
  const windowBounds = resolveDateWindowBounds({ period, from, to, fyStartYmd, fyEndYmd, todayYmd: b.todayYmd });

  // Card 1 strictly uses the selected bounded range when bounded; otherwise strictly current calendar month
  const card1UsePeriod = Boolean(windowBounds.isBounded && period !== "thisMonth");
  const card1From = card1UsePeriod ? windowBounds.fromYmd : b.monthStartYmd;
  const card1To = card1UsePeriod ? windowBounds.toYmd : b.monthEndYmd;

  let invoicedNet = 0;
  let invoicedGross = 0;
  let invoicedCount = 0;
  let scheduledNet = 0;
  let scheduledCount = 0;

  let awaitingNet = 0;
  let awaitingGross = 0;
  let awaitingCount = 0;

  let overdueNet = 0;
  let overdueGross = 0;
  let overdueCount = 0;

  let overdueToSendNet = 0;
  let overdueToSendCount = 0;
  let unassignedNet = 0;
  let unassignedCount = 0;

  for (const inv of invoices || []) {
    if (!inv) continue;
    if (!includePrePulse && inv.isPrePulse) continue;

    // Card 1: Raised vs Scheduled in bounded month/period
    if (inv.sendDate && (!card1From || inv.sendDate >= card1From) && (!card1To || inv.sendDate <= card1To)) {
      if (inv.status === "Sent" || inv.status === "Part-paid" || inv.status === "Paid") {
        invoicedNet = round2(invoicedNet + (Number(inv.netAmount) || 0));
        invoicedGross = round2(invoicedGross + (Number(inv.grossAmount) || 0));
        invoicedCount++;
      } else if (inv.status === "None" || inv.status === "Draft") {
        scheduledNet = round2(scheduledNet + (Number(inv.netAmount) || 0));
        scheduledCount++;
      }
    }

    // Card 2: Awaiting payment across ALL dates (non-credit-note Sent + Part-paid open balance)
    if (!inv.isCreditNote && (inv.status === "Sent" || inv.status === "Part-paid")) {
      const balNet = Number(inv.balanceNetAmount ?? inv.netAmount) || 0;
      const balGross = Number(inv.balanceGrossAmount ?? inv.grossAmount) || 0;
      if (balNet > 0.005 || balGross > 0.005) {
        awaitingNet = round2(awaitingNet + balNet);
        awaitingGross = round2(awaitingGross + balGross);
        awaitingCount++;
      }
    }

    // Card 3: Overdue across ALL dates
    if (inv.isOverdue) {
      overdueNet = round2(overdueNet + (Number(inv.balanceNetAmount ?? inv.netAmount) || 0));
      overdueGross = round2(overdueGross + (Number(inv.balanceGrossAmount ?? inv.grossAmount) || 0));
      overdueCount++;
    }

    // Card 4: Needs attention (Overdue to send + Unassigned) across ALL dates
    if (inv.isOverdueToSend) {
      overdueToSendNet = round2(overdueToSendNet + (Number(inv.netAmount) || 0));
      overdueToSendCount++;
    }
    if ((inv.isUnassigned || inv.hasUnallocatedRemainder) && !inv.isPrePulse) {
      const remNet = inv.hasUnallocatedRemainder && !inv.isUnassigned
        ? (Number(inv.unallocatedNetAmount) || 0)
        : (Number(inv.netAmount) || 0);
      unassignedNet = round2(unassignedNet + remNet);
      unassignedCount++;
    }
  }

  return {
    invoicedPeriod: {
      title: card1UsePeriod ? "Invoiced in period" : "Invoiced this month",
      subtitle: card1UsePeriod ? windowBounds.label : SHORT_MONTHS[parseInt(b.monthStartYmd.split("-")[1], 10) - 1] + " " + b.monthStartYmd.slice(0, 4),
      netAmount: invoicedNet,
      grossAmount: invoicedGross,
      count: invoicedCount,
      scheduledNet,
      scheduledCount,
      fromYmd: card1From,
      toYmd: card1To,
    },
    awaitingPayment: {
      title: "Awaiting payment",
      netAmount: awaitingNet,
      grossAmount: awaitingGross,
      count: awaitingCount,
    },
    overdue: {
      title: "Overdue",
      netAmount: overdueNet,
      grossAmount: overdueGross,
      count: overdueCount,
    },
    needsAttention: {
      title: "Needs attention",
      overdueToSendCount,
      overdueToSendNet,
      unassignedCount,
      unassignedNet,
      totalCount: overdueToSendCount + unassignedCount,
    },
  };
}

export function matchesPortalInvoiceFilter(inv, filter = "all") {
  if (!inv) return false;
  switch (filter) {
    case "none":
      return inv.status === "None";
    case "draft":
      return inv.status === "Draft";
    case "sent":
      return inv.status === "Sent";
    case "partPaid":
      return inv.status === "Part-paid";
    case "paid":
      return inv.status === "Paid";
    case "overdue":
      return Boolean(inv.isOverdue);
    case "overdueToSend":
      return Boolean(inv.isOverdueToSend);
    case "unassigned":
      return Boolean((inv.isUnassigned || inv.hasUnallocatedRemainder) && !inv.isPrePulse);
    case "awaiting":
      return Boolean(!inv.isCreditNote && (inv.status === "Sent" || inv.status === "Part-paid"));
    case "attention":
      return Boolean(inv.isOverdueToSend || ((inv.isUnassigned || inv.hasUnallocatedRemainder) && !inv.isPrePulse));
    case "all":
    default:
      return true;
  }
}

export function comparePortalInvoices(a, b, sort = "sendDateAsc") {
  const dir = sort.endsWith("Desc") ? -1 : 1;
  const col = sort.replace(/(Asc|Desc)$/, "");

  const cmpStr = (sa, sb) => String(sa || "").localeCompare(String(sb || ""), undefined, { sensitivity: "base", numeric: true });
  const cmpNum = (na, nb) => (Number(na) || 0) - (Number(nb) || 0);
  const cmpDate = (da, db) => {
    if (!da && !db) return 0;
    if (!da) return 1; // Undated always last regardless of direction
    if (!db) return -1;
    return da < db ? -1 : da > db ? 1 : 0;
  };

  let res = 0;
  switch (col) {
    case "invoiceNo": {
      if (a.isPlaceholder !== b.isPlaceholder) {
        return a.isPlaceholder ? 1 : -1;
      }
      res = cmpStr(a.invoiceNo, b.invoiceNo) * dir;
      break;
    }
    case "client":
      res = cmpStr(a.client, b.client) * dir;
      break;
    case "description":
      res = cmpStr(a.displayDescription || a.reference, b.displayDescription || b.reference) * dir;
      break;
    case "jobName": {
      const ja = a.isUnassigned ? "zzz_unassigned" : a.attachedJobs.map((j) => j.displayJobName || j.jobName).join(", ");
      const jb = b.isUnassigned ? "zzz_unassigned" : b.attachedJobs.map((j) => j.displayJobName || j.jobName).join(", ");
      res = cmpStr(ja, jb) * dir;
      break;
    }
    case "amount":
      res = cmpNum(a.netAmount, b.netAmount) * dir;
      break;
    case "status": {
      const rank = { Overdue: 0, "Part-paid": 1, Sent: 2, Draft: 3, None: 4, Paid: 5 };
      const ra = a.isOverdue ? rank.Overdue : (rank[a.status] ?? 9);
      const rb = b.isOverdue ? rank.Overdue : (rank[b.status] ?? 9);
      res = (ra - rb) * dir;
      break;
    }
    case "daysToPay":
      res = cmpNum(a.daysToPay, b.daysToPay) * dir;
      break;
    case "paymentDate": {
      const dRes = cmpDate(a.paymentDate, b.paymentDate);
      res = (!a.paymentDate || !b.paymentDate) ? dRes : dRes * dir;
      break;
    }
    case "sendDate":
    default: {
      const dRes = cmpDate(a.sendDate, b.sendDate);
      res = (!a.sendDate || !b.sendDate) ? dRes : dRes * dir;
      break;
    }
  }

  if (res !== 0) return res;
  const tieDate = cmpDate(a.sendDate, b.sendDate);
  if (tieDate !== 0) return tieDate;
  return cmpStr(a.invoiceNo || a.displayRef, b.invoiceNo || b.displayRef);
}

export function filterAndSortPortalInvoices(
  invoices = [],
  {
    filter = "all",
    period = "thisMonth",
    from = "",
    to = "",
    q = "",
    sort = "sendDateAsc",
    fyStartYmd = "",
    fyEndYmd = "",
    todayYmd = getTodayLocalIsoDate(),
    includePrePulse = false,
    includePaid = true,
  } = {}
) {
  const widenAllDates = isAllDatesActionFilter(filter);
  const windowBounds = widenAllDates
    ? { fromYmd: "", toYmd: "" }
    : resolveDateWindowBounds({ period, from, to, fyStartYmd, fyEndYmd, todayYmd });
  const parsedQ = compileSearchQuery(q);

  const filtered = (invoices || []).filter((inv) => {
    if (!includePrePulse && inv?.isPrePulse) return false;
    if (!includePaid && filter !== "paid" && filter !== "unassigned" && inv?.status === "Paid") return false;
    if (!matchesPortalInvoiceFilter(inv, filter)) return false;
    if (!widenAllDates && !matchesDateRange(inv.sendDate, windowBounds.fromYmd, windowBounds.toYmd)) {
      return false;
    }
    if (!parsedQ.isEmpty && !matchesCompiledSearchQuery(inv._searchText || "", parsedQ, { numericAmounts: [inv.netAmount, inv.grossAmount, inv.balanceNetAmount, inv.balanceGrossAmount, inv.nativeNetAmount, inv.nativeGrossAmount] })) {
      return false;
    }
    return true;
  });

  filtered.sort((a, b) => comparePortalInvoices(a, b, sort));
  return filtered;
}

/**
 * Finds the 0-based row index in `invoices` corresponding to the 1st of the current month
 * when viewing "All time" so the list can auto-scroll to the start of the current month.
 */
export function findAllTimeMonthStartAnchorIndex(
  invoices = [],
  { sort = "sendDateAsc", todayYmd = getTodayLocalIsoDate() } = {}
) {
  if (!Array.isArray(invoices) || invoices.length === 0) return -1;
  const { monthStartYmd, monthEndYmd } = getDefaultMonthBounds(todayYmd);

  if (sort === "sendDateDesc") {
    const inCurrentMonthIdx = invoices.findIndex(
      (inv) => inv?.sendDate && inv.sendDate <= monthEndYmd && inv.sendDate >= monthStartYmd
    );
    if (inCurrentMonthIdx >= 0) return inCurrentMonthIdx;
    const beforeMonthIdx = invoices.findIndex((inv) => inv?.sendDate && inv.sendDate < monthStartYmd);
    return beforeMonthIdx >= 0 ? beforeMonthIdx : 0;
  }

  const onOrAfterMonthStartIdx = invoices.findIndex(
    (inv) => inv?.sendDate && inv.sendDate >= monthStartYmd
  );
  if (onOrAfterMonthStartIdx >= 0) return onOrAfterMonthStartIdx;

  for (let i = invoices.length - 1; i >= 0; i--) {
    if (invoices[i]?.sendDate) return i;
  }
  return 0;
}

/**
 * Resolves the active financial year start/end YYYY-MM-DD bounds from a keyData payload.
 */
export function resolveKeyDataCurrentFyBounds(keyData, todayYmd = getTodayLocalIsoDate()) {
  const curYr = keyData?.outgoings?.currentYear || 1;
  const yms = keyData?.outgoings?.monthYms?.[curYr] || keyData?.outgoings?.monthYms?.[1] || [];
  const validYms = (Array.isArray(yms) ? yms : []).filter((s) => /^\d{4}-\d{2}$/.test(String(s || "").trim()));
  if (validYms.length > 0) {
    const firstYm = String(validYms[0]).trim();
    const lastYm = String(validYms[validYms.length - 1]).trim();
    const [ey, em] = lastYm.split("-").map(Number);
    const lastDay = new Date(Date.UTC(ey, em, 0)).getUTCDate();
    return {
      fyStartYmd: `${firstYm}-01`,
      fyEndYmd: `${ey}-${String(em).padStart(2, "0")}-${String(lastDay).padStart(2, "0")}`,
    };
  }
  const b = getDefaultMonthBounds(todayYmd);
  return { fyStartYmd: b.monthStartYmd, fyEndYmd: b.monthEndYmd };
}

/**
 * Evaluates whether a Confirmed job (Project, Fixed Retainer, or Variable Retainer series)
 * is Completed: end date has passed AND all billable revenue is invoiced AND all real invoices are paid.
 */
export function evaluatePortalJobCompletion(
  job,
  { todayYmd = getTodayLocalIsoDate(), thousandsSeparator = "," } = {}
) {
  const b = getDefaultMonthBounds(todayYmd);
  const isConfirmed = job?.type === "Confirmed";
  if (!isConfirmed) {
    return {
      isCompleted: false,
      isFinished: false,
      isFullyInvoiced: false,
      isFullyPaid: false,
      billableTotal: 0,
      invoicedTotal: 0,
      leftToInvoice: 0,
      directCostsTotal: 0,
      directCostsReceivedTotal: 0,
      leftToReceive: 0,
      isCostsFullyReceived: false,
      incompleteReason: "",
    };
  }

  const noEnd = Boolean(job?.noEndDate || isNoEndDateSentinel(job?.endDate));
  const endYmd = noEnd ? "" : parseInvoiceDateToYmd(job?.endDate);
  const isFinished = Boolean(!noEnd && endYmd && endYmd < b.todayYmd);

  const allSeriesRows =
    job.isVariableRetainerSeries && Array.isArray(job.varSeriesMonths) && job.varSeriesMonths.length > 0
      ? job.varSeriesMonths
      : [job];

  // For open-ended Variable Retainer series, cap left-to-invoice calculation through the current month
  // so pre-generated future years do not artificially inflate near-term unbilled amounts.
  const rowsForBilling =
    noEnd && job.isVariableRetainerSeries
      ? allSeriesRows.filter((m) => {
          const mStart = parseInvoiceDateToYmd(m?.startDate);
          return !mStart || mStart <= b.monthEndYmd;
        })
      : allSeriesRows;

  let billableTotal = 0;
  let invoicedTotal = 0;
  let realInvoiceCount = 0;
  let allRealPaid = true;
  let hasOpenPlaceholderOrDraft = false;
  let directCostsTotal = 0;
  let directCostsReceivedTotal = 0;

  for (const m of rowsForBilling) {
    if (!m) continue;
    const mRev = Number.isFinite(Number(m.revNum))
      ? Number(m.revNum)
      : (parseMoney(m.revenue, thousandsSeparator) || 0);
    const mRech = parseMoney(m.rechargedExpenses, thousandsSeparator) || 0;
    billableTotal = round2(billableTotal + mRev + mRech);

    const mDc = Number.isFinite(Number(m.costsNum))
      ? Number(m.costsNum)
      : Number.isFinite(Number(m.dcNum))
        ? Number(m.dcNum)
        : (parseMoney(m.directCosts, thousandsSeparator) || 0);
    directCostsTotal = round2(directCostsTotal + Math.max(0, mDc));

    for (const inv of m.invoices || []) {
      if (!inv) continue;
      const rawRef = String(inv.ref || "").trim();
      const rawStatusStr = String(inv.status || "").trim();
      const st = canonicalizeInvoiceStatus(rawStatusStr);
      const amt = parseMoney(inv.amount, thousandsSeparator) || 0;
      const rech = parseMoney(inv.ofWhichRechgd, thousandsSeparator) || 0;
      const sendYmd = parseInvoiceDateToYmd(inv.sendDate);

      if (!rawRef && Math.abs(amt) < 0.005 && !sendYmd && Math.abs(rech) < 0.005) {
        continue;
      }

      const isPh = isPlaceholderInvoice(rawRef, st);
      if (isPh || st === "Draft" || st === "None") {
        if (Math.abs(amt) >= 0.01) {
          hasOpenPlaceholderOrDraft = true;
        }
      } else {
        realInvoiceCount++;
        invoicedTotal = round2(invoicedTotal + amt);
        const lowerRaw = rawStatusStr.toLowerCase();
        if (st !== "Paid" || lowerRaw.includes("part-paid") || lowerRaw.includes("balance")) {
          allRealPaid = false;
        }
      }
    }

    const expList = Array.isArray(m.directExpenses) ? m.directExpenses : (Array.isArray(m.expenses) ? m.expenses : []);
    for (const exp of expList) {
      if (!exp) continue;
      const eAmt = parseMoney(exp.amount, thousandsSeparator) || 0;
      const eStatusStr = String(exp.status || "").trim();
      const eSt = canonicalizeInvoiceStatus(eStatusStr);
      const isExpPh = isPlaceholderExpense(
        exp.appId || exp.ref || "",
        exp.description || exp.desc || exp.supplier || "",
        eStatusStr
      );
      if (!isExpPh && eSt !== "Draft" && eSt !== "None" && Math.abs(eAmt) >= 0.005) {
        directCostsReceivedTotal = round2(directCostsReceivedTotal + eAmt);
      }
    }
  }

  billableTotal = round2(billableTotal);
  const leftToInvoice = round2(Math.max(0, billableTotal - invoicedTotal));
  directCostsTotal = round2(Math.max(0, directCostsTotal));
  directCostsReceivedTotal = round2(directCostsReceivedTotal);
  const leftToReceive = round2(Math.max(0, directCostsTotal - directCostsReceivedTotal));
  const isCostsFullyReceived = Boolean(directCostsTotal > 0.005 && leftToReceive <= 0.01);
  const isFullyInvoiced =
    billableTotal <= 0.01
      ? !hasOpenPlaceholderOrDraft
      : invoicedTotal >= billableTotal - 1 && !hasOpenPlaceholderOrDraft;
  const isFullyPaid = realInvoiceCount > 0 ? allRealPaid : billableTotal <= 0.01;
  const isCompleted = Boolean(isFinished && isFullyInvoiced && isFullyPaid);
  const incompleteReason =
    !isCompleted && isFinished
      ? (!isFullyInvoiced ? "toInvoice" : "awaitingPayment")
      : "";

  return {
    isCompleted,
    isFinished,
    isFullyInvoiced,
    isFullyPaid,
    billableTotal,
    invoicedTotal,
    leftToInvoice,
    directCostsTotal,
    directCostsReceivedTotal,
    leftToReceive,
    isCostsFullyReceived,
    incompleteReason,
  };
}

/**
 * Evaluates whether a PMA job row-group (with rows[].invoiceSlots or varSeriesMonths[].invoiceSlots)
 * is completed: past its end date (not "No end date"), fully invoiced, and every real invoice is Paid.
 */
export function evaluatePmaJobCompletion(
  job,
  {
    todayYmd = getTodayLocalIsoDate(),
    thousandsSeparator = ",",
    isConfirmed = undefined,
    billableTotal = undefined,
  } = {}
) {
  const b = getDefaultMonthBounds(todayYmd);
  const parentRow = job?.rows?.[0] || {};
  const tabName = String(job?.tabName || parentRow.tabName || "").trim().toLowerCase();
  const confirmed =
    typeof isConfirmed === "boolean"
      ? isConfirmed
      : job?.type === "Confirmed" || tabName === "confirmed";
  if (!confirmed) {
    return {
      isCompleted: false,
      isFinished: false,
      isFullyInvoiced: false,
      isFullyPaid: false,
      billableTotal: 0,
      invoicedTotal: 0,
      leftToInvoice: 0,
      directCostsTotal: 0,
      directCostsReceivedTotal: 0,
      leftToReceive: 0,
      isCostsFullyReceived: false,
      incompleteReason: "",
    };
  }

  const rawEnd = job?.endDate || parentRow.endDate;
  const noEnd = Boolean(job?.noEndDate || isNoEndDateSentinel(rawEnd));
  const endYmd = noEnd ? "" : parseInvoiceDateToYmd(rawEnd);
  const isFinished = Boolean(!noEnd && endYmd && endYmd < b.todayYmd);

  const isVarSeries =
    Boolean(job?.isVariableRetainerSeries) &&
    Array.isArray(job?.varSeriesMonths) &&
    job.varSeriesMonths.length > 0;

  let computedBillable = 0;
  let allInvoices = [];

  if (isVarSeries) {
    const rowsForBilling = noEnd
      ? job.varSeriesMonths.filter((m) => {
          const mStart = parseInvoiceDateToYmd(m?.startDate);
          return !mStart || mStart <= b.monthEndYmd;
        })
      : job.varSeriesMonths;

    for (const m of rowsForBilling) {
      if (!m) continue;
      const mRev = Number.isFinite(Number(m.revNum))
        ? Number(m.revNum)
        : (parseMoney(m.revenue, thousandsSeparator) || 0);
      const mRech = parseMoney(m.rechargedExpenses, thousandsSeparator) || 0;
      computedBillable = round2(computedBillable + mRev + mRech);
      const slots = m.invoiceSlots || m.invoices || [];
      if (Array.isArray(slots) && slots.length > 0) {
        allInvoices.push(...slots);
      }
    }
  } else {
    if (typeof billableTotal === "number" && Number.isFinite(billableTotal)) {
      computedBillable = billableTotal;
    } else {
      const rawRev = Number.isFinite(Number(job?.revNum))
        ? Number(job.revNum)
        : (parseMoney(parentRow.revenue ?? job?.revenue, thousandsSeparator) || 0);
      const rawRech =
        parseMoney(parentRow.rechargedExpenses ?? job?.rechargedExpenses, thousandsSeparator) || 0;
      computedBillable = round2(rawRev + rawRech);
    }

    if (Array.isArray(job?.rows) && job.rows.length > 0) {
      for (const r of job.rows) {
        if (!r) continue;
        const slots = r.invoiceSlots || r.invoices || [];
        if (Array.isArray(slots) && slots.length > 0) {
          allInvoices.push(...slots);
        }
      }
    } else {
      const slots = job?.invoiceSlots || job?.invoices || [];
      if (Array.isArray(slots) && slots.length > 0) {
        allInvoices.push(...slots);
      }
    }
  }

  let invoicedTotal = 0;
  let realInvoiceCount = 0;
  let allRealPaid = true;
  let hasOpenPlaceholderOrDraft = false;

  for (const inv of allInvoices) {
    if (!inv) continue;
    const rawRef = String(inv.ref || "").trim();
    const rawStatusStr = String(inv.status || "").trim();
    const st = canonicalizeInvoiceStatus(rawStatusStr);
    const amt = parseMoney(inv.amount, thousandsSeparator) || 0;
    const rech = parseMoney(inv.ofWhichRechgd, thousandsSeparator) || 0;
    const sendYmd = parseInvoiceDateToYmd(inv.sendDate ?? inv.sentDate);

    if (!rawRef && Math.abs(amt) < 0.005 && !sendYmd && Math.abs(rech) < 0.005) {
      continue;
    }

    const isPh = isPlaceholderInvoice(rawRef, st);
    if (isPh || st === "Draft" || st === "None") {
      if (Math.abs(amt) >= 0.01) {
        hasOpenPlaceholderOrDraft = true;
      }
    } else {
      realInvoiceCount++;
      invoicedTotal = round2(invoicedTotal + amt);
      const lowerRaw = rawStatusStr.toLowerCase();
      if (st !== "Paid" || lowerRaw.includes("part-paid") || lowerRaw.includes("balance")) {
        allRealPaid = false;
      }
    }
  }

  const finalBillable = round2(computedBillable);
  const leftToInvoice = round2(Math.max(0, finalBillable - invoicedTotal));
  const isFullyInvoiced =
    finalBillable <= 0.01
      ? !hasOpenPlaceholderOrDraft
      : invoicedTotal >= finalBillable - 1 && !hasOpenPlaceholderOrDraft;
  const isFullyPaid = realInvoiceCount > 0 ? allRealPaid : finalBillable <= 0.01;
  const isCompleted = Boolean(isFinished && isFullyInvoiced && isFullyPaid);
  const incompleteReason =
    !isCompleted && isFinished
      ? (!isFullyInvoiced ? "toInvoice" : "awaitingPayment")
      : "";

  return {
    isCompleted,
    isFinished,
    isFullyInvoiced,
    isFullyPaid,
    billableTotal: finalBillable,
    invoicedTotal,
    leftToInvoice,
    incompleteReason,
  };
}

/**
 * Returns true if a job overlaps the selected bounded period (active during period).
 */
export function matchesJobActiveInPeriod(
  job,
  {
    period = "all",
    from = "",
    to = "",
    fyStartYmd = "",
    fyEndYmd = "",
    todayYmd = getTodayLocalIsoDate(),
    hasLeftToInvoice = false,
  } = {}
) {
  if (!job) return false;
  if (period === "all") return true;

  const effDates = resolveJobDisplayDates(job, { todayYmd });
  const rawStart = effDates.displayStartDate;
  const rawEnd = effDates.displayEndDate;
  const startYmd = parseInvoiceDateToYmd(rawStart);
  const noEnd = Boolean(job.noEndDate || isNoEndDateSentinel(rawEnd));
  const endYmd = noEnd ? "" : parseInvoiceDateToYmd(rawEnd);

  if (period === "activeUpcoming") {
    if (hasLeftToInvoice || noEnd || (!startYmd && !endYmd)) return true;
    const { monthStartYmd } = getDefaultMonthBounds(todayYmd);
    const effectiveEndYmd = endYmd || startYmd;
    return Boolean(
      (startYmd && startYmd >= monthStartYmd) ||
      (effectiveEndYmd && effectiveEndYmd >= monthStartYmd)
    );
  }

  if (period === "past") {
    return !matchesJobActiveInPeriod(job, {
      period: "activeUpcoming",
      todayYmd,
      hasLeftToInvoice,
    });
  }

  const { fromYmd, toYmd } = resolveDateWindowBounds({
    period,
    from,
    to,
    fyStartYmd,
    fyEndYmd,
    todayYmd,
  });
  if (!fromYmd && !toYmd) return true;

  if (toYmd && startYmd && startYmd > toYmd) return false;
  if (fromYmd && !noEnd && endYmd && endYmd < fromYmd) return false;
  return true;
}

/**
 * Computes the 4 bounded summary KPI cards for Portal Jobs, aligned with Invoices KPI geometry.
 */
export function computePortalJobsKpis(
  jobs = [],
  {
    period = "all",
    from = "",
    to = "",
    fyStartYmd = "",
    fyEndYmd = "",
    todayYmd = getTodayLocalIsoDate(),
    thousandsSeparator = ",",
  } = {}
) {
  const b = getDefaultMonthBounds(todayYmd);
  const windowBounds = resolveDateWindowBounds({
    period,
    from,
    to,
    fyStartYmd,
    fyEndYmd,
    todayYmd: b.todayYmd,
  });

  const startUsePeriod = Boolean(windowBounds.isBounded && period !== "thisMonth");
  const startFrom = startUsePeriod ? windowBounds.fromYmd : b.monthStartYmd;
  const startTo = startUsePeriod ? windowBounds.toYmd : b.monthEndYmd;

  let activeRevenue = 0;
  let activeCount = 0;
  let activeProjectCount = 0;
  let activeRetainerCount = 0;

  let startingConfirmedRevenue = 0;
  let startingConfirmedCount = 0;
  let startingPipelineCount = 0;
  let startingPipelineWeighted = 0;

  let pipelineWeighted = 0;
  let pipelineUnweighted = 0;
  let pipelineCount = 0;

  let leftToInvoiceAmount = 0;
  let unbilledJobCount = 0;
  let endedToInvoiceCount = 0;
  let endedAwaitingPaymentCount = 0;

  for (const job of jobs || []) {
    if (!job) continue;
    const revNum = Number.isFinite(Number(job.revNum))
      ? Number(job.revNum)
      : (parseMoney(job.revenue, thousandsSeparator) || 0);
    const effDates = resolveJobDisplayDates(job, { todayYmd: b.todayYmd });
    const startYmd = parseInvoiceDateToYmd(effDates.displayStartDate);
    const noEnd = Boolean(job.noEndDate || isNoEndDateSentinel(effDates.displayEndDate));
    const endYmd = noEnd ? "" : parseInvoiceDateToYmd(effDates.displayEndDate);

    if (job.type === "Confirmed") {
      const comp = evaluatePortalJobCompletion(job, {
        todayYmd: b.todayYmd,
        thousandsSeparator,
      });

      // Card 1: Live confirmed jobs active today (or incomplete and currently spanning today)
      const isLiveToday = (!startYmd || startYmd <= b.todayYmd) && (noEnd || !endYmd || endYmd >= b.todayYmd);
      if (isLiveToday && !comp.isCompleted) {
        activeRevenue = round2(activeRevenue + revNum);
        activeCount++;
        if (String(job.projectRetainer || "").toLowerCase().includes("retainer")) {
          activeRetainerCount++;
        } else {
          activeProjectCount++;
        }
      }

      // Card 2: Starting in bounded month / period
      if (startYmd && (!startFrom || startYmd >= startFrom) && (!startTo || startYmd <= startTo)) {
        startingConfirmedRevenue = round2(startingConfirmedRevenue + revNum);
        startingConfirmedCount++;
      }

      // Card 4: Left to invoice & past-end-date follow-up across incomplete confirmed jobs
      if (!comp.isCompleted) {
        if (comp.leftToInvoice > 0.01) {
          leftToInvoiceAmount = round2(leftToInvoiceAmount + comp.leftToInvoice);
          unbilledJobCount++;
        }
        if (comp.incompleteReason === "toInvoice") endedToInvoiceCount++;
        else if (comp.incompleteReason === "awaitingPayment") endedAwaitingPaymentCount++;
      }
    } else if (job.type === "Pipeline") {
      const likPct =
        typeof job.likelihoodNum === "number" && !Number.isNaN(job.likelihoodNum)
          ? job.likelihoodNum
          : (parseFloat(String(job.likelihood || "").replace("%", "")) || 0);
      const wRev =
        typeof job.weightedRevenue === "number" && Number.isFinite(job.weightedRevenue)
          ? job.weightedRevenue
          : round2(revNum * (likPct / 100));

      if (startYmd && (!startFrom || startYmd >= startFrom) && (!startTo || startYmd <= startTo)) {
        startingPipelineCount++;
        startingPipelineWeighted = round2(startingPipelineWeighted + wRev);
      }

      if (matchesJobActiveInPeriod(job, { period, from, to, fyStartYmd, fyEndYmd, todayYmd: b.todayYmd })) {
        pipelineWeighted = round2(pipelineWeighted + wRev);
        pipelineUnweighted = round2(pipelineUnweighted + revNum);
        pipelineCount++;
      }
    }
  }

  return {
    activeConfirmed: {
      title: "Active confirmed jobs",
      subtitle: "Live today",
      revenue: activeRevenue,
      count: activeCount,
      projectCount: activeProjectCount,
      retainerCount: activeRetainerCount,
    },
    startingPeriod: {
      title: startUsePeriod ? "Starting in period" : "Starting this month",
      subtitle: startUsePeriod
        ? windowBounds.label
        : `${SHORT_MONTHS[parseInt(b.monthStartYmd.split("-")[1], 10) - 1]} ${b.monthStartYmd.slice(0, 4)}`,
      confirmedRevenue: startingConfirmedRevenue,
      confirmedCount: startingConfirmedCount,
      pipelineCount: startingPipelineCount,
      pipelineWeightedRevenue: startingPipelineWeighted,
    },
    openPipeline: {
      title: "Open pipeline",
      subtitle: period === "all" || period === "activeUpcoming" ? "Weighted" : windowBounds.label,
      weightedRevenue: pipelineWeighted,
      unweightedRevenue: pipelineUnweighted,
      count: pipelineCount,
    },
    leftToInvoice: {
      title: "Left to invoice",
      subtitle: "Incomplete confirmed",
      amount: leftToInvoiceAmount,
      unbilledJobCount,
      endedToInvoiceCount,
      endedAwaitingPaymentCount,
    },
  };
}

/**
 * Finds the 0-based row index in `jobs` corresponding to the 1st of the current month
 * or later when viewing "All time" so the list opens positioned at the current month's jobs.
 */
export function findAllTimeJobsTodayAnchorIndex(
  jobs = [],
  { sort = "startDateAsc", todayYmd = getTodayLocalIsoDate() } = {}
) {
  if (!Array.isArray(jobs) || jobs.length === 0) return -1;
  const { monthStartYmd, monthEndYmd } = getDefaultMonthBounds(todayYmd);
  const getJobStartYmd = (j) => parseInvoiceDateToYmd(resolveJobDisplayDates(j, { todayYmd }).displayStartDate);

  if (sort === "startDateDesc") {
    const inCurrentMonthIdx = jobs.findIndex((j) => {
      const y = getJobStartYmd(j);
      return Boolean(y && y <= monthEndYmd && y >= monthStartYmd);
    });
    if (inCurrentMonthIdx >= 0) return inCurrentMonthIdx;
    const beforeMonthIdx = jobs.findIndex((j) => {
      const y = getJobStartYmd(j);
      return Boolean(y && y < monthStartYmd);
    });
    return beforeMonthIdx >= 0 ? beforeMonthIdx : 0;
  }

  const onOrAfterMonthStartIdx = jobs.findIndex((j) => {
    const y = getJobStartYmd(j);
    return Boolean(y && y >= monthStartYmd);
  });
  if (onOrAfterMonthStartIdx >= 0) return onOrAfterMonthStartIdx;

  for (let i = jobs.length - 1; i >= 0; i--) {
    if (getJobStartYmd(jobs[i])) return i;
  }
  return 0;
}

const PORTAL_JOB_SEARCH_INDEX_CACHE = new WeakMap();

function stripMoneyRawStr(val) {
  const s = String(val ?? "").trim();
  if (!s) return "";
  return s.replace(/[£$€,\s]/g, "");
}

function portalTextMatchesQuery(text, query, { matchAll = false } = {}) {
  if (!text) return false;
  const parsed = compileSearchQuery(query);
  if (parsed.isEmpty) return false;
  return matchesCompiledSearchQuery(text, parsed, { matchAll, emptyReturnsFalse: true });
}

function clipPortalSearchSnippet(text, query, maxLen = 76) {
  const str = text !== null && text !== undefined ? String(text).trim() : "";
  if (!str || str.length <= maxLen) return str;

  const lower = str.toLowerCase();
  const lowerMatchIdx = findFirstSearchMatchIndex(lower, query);

  if (lowerMatchIdx === -1) {
    return `${str.slice(0, maxLen - 1).trimEnd()}…`;
  }

  let matchIdx = lowerMatchIdx;
  if (lower.length !== str.length) {
    let lPos = 0;
    for (let oIdx = 0; oIdx < str.length; ) {
      const cp = str.codePointAt(oIdx);
      const ch = String.fromCodePoint(cp);
      const chLower = ch.toLowerCase();
      if (lPos + chLower.length > lowerMatchIdx) {
        matchIdx = oIdx;
        break;
      }
      lPos += chLower.length;
      oIdx += ch.length;
    }
  }

  let start = matchIdx > 20 ? matchIdx - 20 : 0;
  if (start > 0) {
    const prevSpace = str.lastIndexOf(" ", start + 6);
    if (prevSpace > 0 && start - prevSpace <= 12) {
      start = prevSpace + 1;
    }
  }

  let end = start + maxLen;
  if (end >= str.length) {
    end = str.length;
    start = Math.max(0, end - maxLen);
  } else {
    const nextSpace = str.indexOf(" ", end - 8);
    if (nextSpace !== -1 && nextSpace - end <= 10) {
      end = nextSpace;
    }
  }

  const prefix = start > 0 ? "…" : "";
  const suffix = end < str.length ? "…" : "";
  return `${prefix}${str.slice(start, end).trim()}${suffix}`;
}

function getPortalJobSearchIndex(job) {
  if (!job || typeof job !== "object") {
    return {
      primaryClient: "",
      primaryJobName: "",
      primaryProjectCode: "",
      client: "",
      jobName: "",
      projectCode: "",
      meta: "",
      invoices: "",
      expenses: "",
      core: "",
      all: "",
    };
  }
  const cached = PORTAL_JOB_SEARCH_INDEX_CACHE.get(job);
  if (cached !== undefined) return cached;

  const clientParts = [];
  const jobNameParts = [];
  const projectCodeParts = [];
  const metaParts = [];
  const invoiceParts = [];
  const expenseParts = [];

  const addTo = (arr, val) => {
    if (val === null || val === undefined) return;
    const s = String(val).trim();
    if (s) arr.push(s.toLowerCase());
  };
  const addAmountTo = (arr, rawVal, numVal) => {
    addTo(arr, rawVal);
    if (numVal !== undefined && numVal !== null && numVal !== "") {
      addTo(arr, numVal);
    }
    const stripped = stripMoneyRawStr(rawVal);
    if (stripped) addTo(arr, stripped);
  };
  const addDateTo = (arr, val) => {
    if (!val) return;
    addTo(arr, val);
    const fmt = formatInvoiceDateDdMmmYy(val);
    if (fmt && fmt !== "—") addTo(arr, fmt);
  };

  const sources =
    job.isVariableRetainerSeries && Array.isArray(job.varSeriesMonths) && job.varSeriesMonths.length > 0
      ? [job, ...job.varSeriesMonths]
      : [job];

  for (const src of sources) {
    if (!src || typeof src !== "object") continue;
    addTo(clientParts, src.client);
    addTo(jobNameParts, src.jobName);
    addTo(jobNameParts, src.seriesName);
    addTo(projectCodeParts, src.projectCode);
    addTo(metaParts, src.note);
    addTo(metaParts, src.productLine);
    addTo(metaParts, src.leadSource);
    addTo(metaParts, src.projectRetainer);
    addTo(metaParts, src.type);
    addTo(metaParts, src.status);
    addTo(metaParts, src.invNo);
    addTo(metaParts, src.likelihood);
    addDateTo(metaParts, src.startDate);
    if (src.noEndDate || isNoEndDateSentinel(src.endDate)) {
      addTo(metaParts, "no end date");
    } else {
      addDateTo(metaParts, src.endDate);
    }
    if (src.isDatePushed) {
      addDateTo(metaParts, src.pushedStartDate);
      if (src.pushedEndDate) addDateTo(metaParts, src.pushedEndDate);
    }
    addDateTo(metaParts, src.dateConfirmed);
    addAmountTo(metaParts, src.revenue, src.revNum);
    addAmountTo(metaParts, src.directCosts, src.costsNum);
    addAmountTo(metaParts, src.jcContractorCosts);
    addAmountTo(metaParts, src.jcExternalCosts);
    addAmountTo(metaParts, src.rechargedExpenses);
    if (src.isVariableRetainer || src.isVariableRetainerSeries) {
      addTo(metaParts, "variable");
      addTo(metaParts, "retainer (var)");
    }
    if (String(src.splitStr || "").trim().toLowerCase().startsWith("[split]")) {
      addTo(metaParts, "split");
    }

    if (Array.isArray(src.invoices)) {
      for (const inv of src.invoices) {
        if (!inv) continue;
        addTo(invoiceParts, inv.ref);
        if (inv.ref) {
          const stripped = formatInvoiceRefForDisplay(inv.ref, "StripPre");
          if (stripped && stripped !== inv.ref) addTo(invoiceParts, stripped);
          if (/^\d+$/.test(stripped)) {
            const noZero = stripped.replace(/^0+(?=\d)/, "");
            if (noZero && noZero !== stripped) addTo(invoiceParts, noZero);
          }
          const r4 = formatInvoiceRefForDisplay(inv.ref, "Right4");
          if (r4 && r4 !== inv.ref && r4 !== stripped) addTo(invoiceParts, r4);
        }
        addAmountTo(invoiceParts, inv.amount);
        addTo(invoiceParts, inv.status);
        addDateTo(invoiceParts, inv.sendDate ?? inv.sentDate);
        addTo(invoiceParts, inv.note);
        addTo(invoiceParts, inv.costMonth);
        addAmountTo(invoiceParts, inv.ofWhichRechgd);
      }
    }

    const exps = Array.isArray(src.directExpenses) ? src.directExpenses : src.expenseSlots;
    if (Array.isArray(exps)) {
      for (const exp of exps) {
        if (!exp) continue;
        addTo(expenseParts, exp.desc ?? exp.description);
        addTo(expenseParts, exp.appId ?? exp.transactionId);
        addAmountTo(expenseParts, exp.amount);
        addTo(expenseParts, exp.status);
        addDateTo(expenseParts, exp.recDate ?? exp.date);
        addTo(expenseParts, exp.note);
      }
    }
  }

  const client = clientParts.join("\n");
  const jobName = jobNameParts.join("\n");
  const projectCode = projectCodeParts.join("\n");
  const meta = metaParts.join("\n");
  const invoices = invoiceParts.join("\n");
  const expenses = expenseParts.join("\n");
  const core = [client, jobName, projectCode, meta].filter(Boolean).join("\n");
  const all = [core, invoices, expenses].filter(Boolean).join("\n");

  const index = {
    primaryClient: String(job.client || "").trim().toLowerCase(),
    primaryJobName: String(job.jobName || job.seriesName || "").trim().toLowerCase(),
    primaryProjectCode: String(job.projectCode || "").trim().toLowerCase(),
    client,
    jobName,
    projectCode,
    meta,
    invoices,
    expenses,
    core,
    all,
  };
  PORTAL_JOB_SEARCH_INDEX_CACHE.set(job, index);
  return index;
}

/**
 * Matches a Pulse job against a search query across all job fields, notes, invoices,
 * direct costs, variable retainer months, and optional Pulse note snippets.
 */
export function matchesPortalJobSearch(job, query, { extraNoteText = "" } = {}) {
  const parsed = compileSearchQuery(query);
  if (parsed.isEmpty) return true;
  if (!job) return false;

  const index = getPortalJobSearchIndex(job);
  const extraLower = extraNoteText ? String(extraNoteText).trim().toLowerCase() : "";
  const haystack = extraLower ? (index.all ? `${index.all}\n${extraLower}` : extraLower) : index.all;

  if (!haystack) return false;
  return matchesCompiledSearchQuery(haystack, parsed, { matchAll: true, emptyReturnsFalse: true });
}

/**
 * Scores a matched Pulse job by search relevance across primary fields, metadata, invoices, and direct costs.
 */
export function getPortalJobSearchScore(job, query, { extraNoteText = "" } = {}) {
  if (!job) return 0;
  const parsed = compileSearchQuery(query);
  if (parsed.isEmpty) return 0;
  const primaryNeedle =
    parsed.phrases.length === 1 && parsed.tokens.length === 0
      ? parsed.phrases[0]
      : parsed.rawLower;
  const index = getPortalJobSearchIndex(job);

  if (index.primaryClient === primaryNeedle || index.primaryJobName === primaryNeedle || index.primaryProjectCode === primaryNeedle) return 1000;
  if (index.primaryClient.startsWith(primaryNeedle)) return 850;
  if (index.primaryJobName.startsWith(primaryNeedle) || index.primaryProjectCode.startsWith(primaryNeedle)) return 800;
  if (matchesCompiledSearchQuery(index.client, parsed, { matchAll: true, emptyReturnsFalse: true })) return 700;
  if (matchesCompiledSearchQuery(index.jobName, parsed, { matchAll: true, emptyReturnsFalse: true })) return 650;
  if (matchesCompiledSearchQuery(index.projectCode, parsed, { matchAll: true, emptyReturnsFalse: true })) return 600;
  if (matchesCompiledSearchQuery([index.client, index.jobName], parsed, { matchAll: true, emptyReturnsFalse: true })) return 500;
  if (matchesCompiledSearchQuery(index.meta, parsed, { matchAll: true, emptyReturnsFalse: true })) return 350;
  if (matchesCompiledSearchQuery(index.core, parsed, { matchAll: true, emptyReturnsFalse: true })) return 300;
  if (matchesCompiledSearchQuery(index.invoices, parsed, { matchAll: true, emptyReturnsFalse: true })) return 250;
  if (matchesCompiledSearchQuery(index.expenses, parsed, { matchAll: true, emptyReturnsFalse: true })) return 200;
  if (extraNoteText && matchesCompiledSearchQuery(extraNoteText, parsed, { matchAll: true, emptyReturnsFalse: true })) return 150;
  return 100;
}

/**
 * Summarizes nested/non-visible field matches for a Pulse job row (invoices, direct costs, code, notes).
 */
export function getPortalJobNestedMatchSummary(
  job,
  query,
  { maxItems = 2, formatAmount = null, extraNoteText = "", invoiceNumberFormatting = "Full" } = {}
) {
  const empty = {
    items: [],
    totalCount: 0,
    countsBySection: { details: 0, invoices: 0, expenses: 0 },
    collapseToSummary: false,
  };
  if (!job) return empty;
  const parsed = compileSearchQuery(query);
  if (parsed.isEmpty) return empty;

  const visibleFields = [job.client || "", job.jobName || ""];
  const visibleMatchedAll = matchesCompiledSearchQuery(visibleFields, parsed, {
    matchAll: true,
    emptyReturnsFalse: true,
  });

  const visibleLower = visibleFields.filter(Boolean).join("\n").toLowerCase();
  const unmatchedPhrases = parsed.phrases.filter((p) => !textContainsExactPhrase(visibleLower, p));
  const unmatchedTokens = parsed.tokens.filter((t) => !visibleLower.includes(t));
  const unmatchedTerms = [...unmatchedPhrases, ...unmatchedTokens];
  const unmatchedParsed = {
    raw: parsed.raw,
    rawLower: parsed.rawLower,
    phrases: unmatchedPhrases,
    tokens: unmatchedTokens,
    terms: unmatchedTerms,
    hasQuotes: unmatchedPhrases.length > 0,
    isEmpty: unmatchedTerms.length === 0,
  };

  const fmtAmt = (val) => {
    if (!val && val !== 0) return "";
    if (typeof formatAmount === "function") return formatAmount(val);
    return String(val);
  };

  const candidates = [];
  const seen = new Set();
  const addCandidate = (label, matchText, title, section) => {
    if (!matchText) return;
    const strVal = String(matchText).trim();
    if (!strVal) return;
    const key = `${section}:${label}:${strVal.toLowerCase()}`;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push({ label, matchText: strVal, title, section });
  };

  const sources =
    job.isVariableRetainerSeries && Array.isArray(job.varSeriesMonths) && job.varSeriesMonths.length > 0
      ? [job, ...job.varSeriesMonths]
      : [job];

  for (const src of sources) {
    if (!src || typeof src !== "object") continue;
    if (src.projectCode) addCandidate("Code", src.projectCode, `Matched project code: ${src.projectCode}`, "details");
    if (src.note) addCandidate("Note", src.note, `Matched note: ${src.note}`, "details");
    if (src.productLine) addCandidate("Product line", src.productLine, `Matched product line: ${src.productLine}`, "details");
    if (src.leadSource) addCandidate("Lead source", src.leadSource, `Matched lead source: ${src.leadSource}`, "details");

    if (Array.isArray(src.invoices)) {
      for (const inv of src.invoices) {
        if (!inv) continue;
        if (inv.ref) {
          const dispRef = formatInvoiceRefForDisplay(inv.ref, invoiceNumberFormatting) || inv.ref;
          const altRef = inv.ref && inv.ref !== dispRef ? ` ${inv.ref}` : "";
          const strippedAlt = formatInvoiceRefForDisplay(inv.ref, "StripPre");
          const strippedSuffix = strippedAlt && strippedAlt !== dispRef && strippedAlt !== inv.ref ? ` ${strippedAlt}` : "";
          const extra = inv.amount ? ` (${fmtAmt(inv.amount)})` : "";
          addCandidate("Invoice", `${dispRef}${extra}${altRef}${strippedSuffix}`, `Matched invoice ${dispRef}`, "invoices");
        } else if (inv.amount) {
          addCandidate("Invoice", fmtAmt(inv.amount), `Matched invoice amount ${fmtAmt(inv.amount)}`, "invoices");
        }
        if (inv.note) {
          addCandidate("Invoice note", inv.note, `Matched invoice note: ${inv.note}`, "invoices");
        }
      }
    }

    const exps = Array.isArray(src.directExpenses) ? src.directExpenses : src.expenseSlots;
    if (Array.isArray(exps)) {
      for (const exp of exps) {
        if (!exp) continue;
        const expId = exp.appId ?? exp.transactionId;
        const expDesc = exp.desc ?? exp.description;
        if (expId) {
          addCandidate("Direct cost ID", expId, `Matched direct cost ID: ${expId}`, "expenses");
        }
        if (expDesc) {
          const extra = exp.amount ? ` (${fmtAmt(exp.amount)})` : "";
          addCandidate("Direct cost", `${expDesc}${extra}`, `Matched direct cost: ${expDesc}`, "expenses");
        } else if (exp.amount) {
          addCandidate("Direct cost", fmtAmt(exp.amount), `Matched direct cost amount ${fmtAmt(exp.amount)}`, "expenses");
        }
        if (exp.note) {
          addCandidate("Direct cost note", exp.note, `Matched direct cost note: ${exp.note}`, "expenses");
        }
      }
    }
  }

  if (extraNoteText) {
    addCandidate("Pulse note", extraNoteText, `Matched Pulse note: ${extraNoteText}`, "details");
  }

  let matched = candidates.filter((c) => {
    if (matchesCompiledSearchQuery(c.matchText, parsed, { matchAll: true, emptyReturnsFalse: true })) return true;
    if (!unmatchedParsed.isEmpty && matchesCompiledSearchQuery(c.matchText, unmatchedParsed, { matchAll: true, emptyReturnsFalse: true })) return true;
    return false;
  });

  const effectiveSnippetQuery = !unmatchedParsed.isEmpty ? unmatchedParsed : parsed;
  if (matched.length === 0 && !visibleMatchedAll) {
    matched = candidates.filter((c) => matchesCompiledSearchQuery(c.matchText, effectiveSnippetQuery, { matchAll: false, emptyReturnsFalse: true }));
  }

  const countsBySection = { details: 0, invoices: 0, expenses: 0 };
  const items = matched.map((c) => {
    countsBySection[c.section] = (countsBySection[c.section] || 0) + 1;
    return {
      ...c,
      snippet: clipPortalSearchSnippet(c.matchText, effectiveSnippetQuery, 76),
    };
  });

  return {
    items: items.slice(0, maxItems),
    totalCount: items.length,
    countsBySection,
    collapseToSummary: visibleMatchedAll,
  };
}

/**
 * Returns true if a PMA or Portal job record represents a retainer (fixed or variable).
 * Reads persisted job fields only (never unsaved draft edits), treating blank or
 * unspecified projectRetainer as "Project" to match JobsView display semantics.
 */
export function isJobRetainerRecord(job) {
  if (!job || typeof job !== "object") return false;
  if (job.isVariableRetainerSeries || job.isVariableRetainer) return true;
  const rawType = job.rows?.[0]?.projectRetainer || job.projectRetainer || "";
  return String(rawType).trim().toLowerCase().includes("retainer");
}

/**
 * Returns the initial desktop start index for scroll-up-at-top reveal:
 * first job starting on/after the 1st of the current month, or a recent tail window
 * if every job in the filtered view predates the current month.
 */
export function computeJobsTopRevealAnchorIndex(
  jobs = [],
  { todayYmd = getTodayLocalIsoDate(), fallbackRecentCount = 15 } = {}
) {
  if (!Array.isArray(jobs) || jobs.length === 0) return 0;
  const { monthStartYmd } = getDefaultMonthBounds(todayYmd);
  const getJobStartYmd = (j) => parseInvoiceDateToYmd(resolveJobDisplayDates(j, { todayYmd }).displayStartDate);

  const idx = jobs.findIndex((j) => {
    const y = getJobStartYmd(j);
    return Boolean(y && y >= monthStartYmd);
  });
  if (idx >= 0) return idx;

  const fallbackCount = Math.max(1, Number(fallbackRecentCount) || 15);
  return Math.max(0, jobs.length - fallbackCount);
}

/**
 * Walks backward by whole calendar months from `currentStartIdx` until at least `minRows`
 * earlier rows are gathered (or index 0 is reached), optionally capping any step at `maxRows`
 * so large months reveal smoothly in place.
 */
export function computeNextTopRevealStartIndex(
  jobs = [],
  currentStartIdx = 0,
  { minRows = 8, maxRows = 0 } = {}
) {
  if (!Array.isArray(jobs) || currentStartIdx <= 0) return 0;
  const startCap = Math.min(currentStartIdx, jobs.length);
  const minCount = Math.max(1, Number(minRows) || 8);
  const parsedMax = Number(maxRows);
  const maxCap = Number.isFinite(parsedMax) && parsedMax > 0 ? Math.max(1, Math.floor(parsedMax)) : 0;
  const getJobStartYmd = (j) => parseInvoiceDateToYmd(resolveJobDisplayDates(j).displayStartDate);

  let idx = startCap - 1;
  let acceptedStartIdx = startCap;

  while (idx >= 0) {
    const ymd = getJobStartYmd(jobs[idx]);
    const ym = ymd ? ymd.slice(0, 7) : "";
    if (!ym) {
      if (acceptedStartIdx < startCap) break;
      return Math.max(0, startCap - (maxCap > 0 ? maxCap : minCount));
    }
    while (idx >= 0) {
      const curYmd = getJobStartYmd(jobs[idx]);
      const curYm = curYmd ? curYmd.slice(0, 7) : "";
      if (curYm !== ym) break;
      idx--;
    }
    const monthStartIdx = idx + 1;
    const candidateCount = startCap - monthStartIdx;
    if (maxCap > 0 && candidateCount > maxCap) {
      if (acceptedStartIdx < startCap) {
        break;
      }
      return Math.max(0, startCap - maxCap);
    }
    acceptedStartIdx = monthStartIdx;
    if (candidateCount >= minCount) {
      break;
    }
  }
  return Math.max(0, acceptedStartIdx);
}

/**
 * Formats a job's start date or ISO/date string as "YYYY-MM" for top-reveal month grouping.
 */
export function formatJobsRevealMonthKey(jobOrDate) {
  const raw =
    jobOrDate && typeof jobOrDate === "object"
      ? (resolveJobDisplayDates(jobOrDate).displayStartDate || "")
      : (jobOrDate || "");
  const ymd = parseInvoiceDateToYmd(raw);
  return ymd ? ymd.slice(0, 7) : "";
}

/**
 * Formats a job's start date or ISO/date string as "Mmm YYYY" (e.g. "Nov 2026") for top-reveal labels.
 */
export function formatJobsRevealMonthLabel(jobOrDate) {
  const raw =
    jobOrDate && typeof jobOrDate === "object"
      ? (resolveJobDisplayDates(jobOrDate).displayStartDate || "")
      : (jobOrDate || "");
  const ymd = parseInvoiceDateToYmd(raw);
  if (!ymd) return "";
  const [yStr, mStr] = ymd.split("-");
  const mName = SHORT_MONTHS[parseInt(mStr, 10) - 1] || "";
  return mName ? `${mName} ${yStr}` : "";
}

/**
 * Formats a job's start date or ISO/date string as "Month YYYY" (e.g. "November 2026") for month dividers.
 */
export function formatJobsRevealFullMonthLabel(jobOrDate) {
  const raw =
    jobOrDate && typeof jobOrDate === "object"
      ? (resolveJobDisplayDates(jobOrDate).displayStartDate || "")
      : (jobOrDate || "");
  const ymd = parseInvoiceDateToYmd(raw);
  if (!ymd) return "";
  const [yStr, mStr] = ymd.split("-");
  const mName = FULL_MONTHS[parseInt(mStr, 10) - 1] || "";
  return mName ? `${mName} ${yStr}` : "";
}

/**
 * Collects up to 3 distinct concise reason labels (preserving encounter order) explaining why
 * global search results fell outside active filters.
 */
export function summarizeOutsideFilterReasons(itemsWithReasons = [], { fallback = "" } = {}) {
  const seen = new Set();
  const ordered = [];
  for (const item of itemsWithReasons || []) {
    const rawList = Array.isArray(item)
      ? item
      : (Array.isArray(item?.reasons) ? item.reasons : (typeof item === "string" ? [item] : []));
    for (const r of rawList) {
      const clean = String(r || "").trim();
      if (!clean) continue;
      const lower = clean.toLowerCase();
      if (seen.has(lower)) continue;
      seen.add(lower);
      ordered.push(clean);
      if (ordered.length >= 3) break;
    }
    if (ordered.length >= 3) break;
  }
  if (ordered.length === 0) return String(fallback || "").trim();
  return ordered.join(", ");
}
