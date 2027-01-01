/**
 * ============================================================================
 * PMA RETAINERS DOMAIN HELPERS & PIPELINE RENEWAL MATCHER
 * ============================================================================
 * Pure, SSR-safe helpers for PMA Retainers filtering, sorting, billing health,
 * cadence detection, multi-currency formatting, CSV export, and 1-to-1 greedy
 * renewal matching against Pipeline jobs and Confirmed follow-on retainers.
 * ============================================================================
 */

import {
  isNoEndDateSentinel,
  isPlaceholderInvoice,
  stripCurrency,
  getRetainerRowMonthLabel,
} from "./helpers.js";
import { resolveJobDisplayDates } from "./pipelineDateShiftHelpers.js";

const RET_SHORT_MONTHS = {
  jan: 0,
  feb: 1,
  mar: 2,
  apr: 3,
  may: 4,
  jun: 5,
  jul: 6,
  aug: 7,
  sep: 8,
  oct: 9,
  nov: 10,
  dec: 11,
};

const RET_MONTH_LABELS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

const RENEWAL_NAME_STOP_WORDS = new Set([
  "retainer",
  "ret",
  "renewal",
  "renew",
  "contract",
  "agreement",
  "ongoing",
  "monthly",
  "quarterly",
  "annual",
  "fee",
  "fees",
  "and",
  "the",
  "for",
  "of",
  "in",
  "to",
  "on",
]);

function toLocalMidnight(date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

/**
 * Stable unique identifier key for a fixed or variable retainer item.
 */
export function getRetainerKey(job) {
  if (!job || typeof job !== "object") return "row-0";
  return String(
    job.retainerSeriesId ||
    job.jobUuid ||
    job.id ||
    `row-${job.parentRowNum || job.rowNumber || 0}`
  );
}

/**
 * Normalizes invoice slots across both legacy PMA retainer shapes (job.rows[].invoiceSlots)
 * and unified Portal Jobs shapes (job.invoices).
 */
function extractUnifiedInvoiceSlots_(job) {
  if (!job || typeof job !== "object") return [];
  if (Array.isArray(job.rows) && job.rows.length > 0) {
    const out = [];
    for (const r of job.rows) {
      for (const s of r?.invoiceSlots || []) {
        if (s && typeof s === "object") out.push(s);
      }
    }
    return out;
  }
  if (Array.isArray(job.invoices) && job.invoices.length > 0) {
    return job.invoices
      .filter((inv) => inv && typeof inv === "object")
      .map((inv) => ({
        ref: inv.ref ?? inv.invoiceRef ?? "",
        amount: inv.amount ?? "",
        sentDate: inv.sentDate ?? inv.sendDate ?? "",
        daysToPay: inv.daysToPay ?? inv.days ?? 30,
        status: inv.status ?? "",
      }));
  }
  return [];
}

/**
 * Resolves the display monthly revenue & direct costs for a variable retainer series
 * based on today's month (`todayYmd`, YYYY-MM-DD). Falls back to base values when no
 * month entry matches or when not a variable retainer.
 */
export function resolvePortalVariableRetainerDisplayRates(job, todayYmd = "") {
  const baseRevenue = parseRetainerMoneyNumber(job?.baseRevenue ?? job?.varRetainerMeta?.baseRev ?? job?.revNum ?? job?.revenue);
  const baseDirectCosts = parseRetainerMoneyNumber(job?.baseDirectCosts ?? job?.varRetainerMeta?.baseDC ?? job?.costsNum ?? job?.directCosts);
  if (!job?.isVariableRetainer || !Array.isArray(job?.varSeriesMonths) || job.varSeriesMonths.length === 0) {
    return {
      displayRevenue: baseRevenue,
      displayDirectCosts: baseDirectCosts,
      baseRevenue,
      baseDirectCosts,
      isCurrentMonthOverride: false,
      monthLabel: "",
      activeMonthEntry: null,
    };
  }

  let refDate = null;
  if (todayYmd && /^\d{4}-\d{2}-\d{2}/.test(String(todayYmd))) {
    const [y, m, d] = String(todayYmd).slice(0, 10).split("-").map(Number);
    refDate = new Date(y, (m || 1) - 1, d || 1);
  } else {
    refDate = toLocalMidnight(new Date());
  }
  const targetYm = refDate.getFullYear() * 12 + refDate.getMonth();

  let activeMonthEntry = null;
  for (const entry of job.varSeriesMonths) {
    const d = parseRetainerDate(entry?.startDate);
    if (!d) continue;
    const entryYm = d.getFullYear() * 12 + d.getMonth();
    if (entryYm === targetYm) {
      activeMonthEntry = entry;
      break;
    }
  }
  if (!activeMonthEntry) {
    return {
      displayRevenue: baseRevenue,
      displayDirectCosts: baseDirectCosts,
      baseRevenue,
      baseDirectCosts,
      isCurrentMonthOverride: false,
      monthLabel: "",
      activeMonthEntry: null,
    };
  }

  const mRev =
    activeMonthEntry.revNum !== undefined && activeMonthEntry.revNum !== null && activeMonthEntry.revNum !== ""
      ? Number(activeMonthEntry.revNum) || 0
      : parseRetainerMoneyNumber(activeMonthEntry.revenue);
  const mDc =
    activeMonthEntry.costsNum !== undefined && activeMonthEntry.costsNum !== null && activeMonthEntry.costsNum !== ""
      ? Number(activeMonthEntry.costsNum) || 0
      : parseRetainerMoneyNumber(activeMonthEntry.directCosts);
  const isCurrentMonthOverride =
    Math.abs(mRev - baseRevenue) > 0.005 || Math.abs(mDc - baseDirectCosts) > 0.005;
  const activeDate = parseRetainerDate(activeMonthEntry.startDate);
  const monthLabel = activeDate
    ? `${RET_MONTH_LABELS[activeDate.getMonth()]} ${activeDate.getFullYear()}`
    : "";

  return {
    displayRevenue: mRev,
    displayDirectCosts: mDc,
    baseRevenue,
    baseDirectCosts,
    isCurrentMonthOverride,
    monthLabel,
    activeMonthEntry,
  };
}

/**
 * Parses a sheet date ("31-Jul-27", "31-Jul-2027"), ISO date ("2027-07-31"),
 * or Date into a local midnight Date. Returns null for empty / invalid values.
 */
export function parseRetainerDate(val) {
  if (val === null || val === undefined || val === "") return null;
  if (val instanceof Date) {
    return isNaN(val.getTime()) ? null : toLocalMidnight(val);
  }
  const s = String(val).trim();
  if (!s || s === "-" || s === "—" || s === "(blank)") return null;

  // Sheet format: D-Mon-YY or D-Mon-YYYY (optionally with spaces)
  const dmY = s.match(/^(\d{1,2})[-\s]([A-Za-z]{3})[-\s](\d{2,4})$/);
  if (dmY) {
    const mi = RET_SHORT_MONTHS[dmY[2].toLowerCase()];
    if (mi === undefined) return null;
    let yr = parseInt(dmY[3], 10);
    if (dmY[3].length === 2) {
      yr += yr <= 69 ? 2000 : 1900;
    }
    const day = parseInt(dmY[1], 10);
    const d = new Date(yr, mi, day);
    return isNaN(d.getTime()) ? null : d;
  }

  // ISO format: YYYY-MM-DD
  const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) {
    const d = new Date(parseInt(iso[1], 10), parseInt(iso[2], 10) - 1, parseInt(iso[3], 10));
    return isNaN(d.getTime()) ? null : d;
  }

  // UK slash format: DD/MM/YYYY or DD/MM/YY
  const slash = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);
  if (slash) {
    let yr = parseInt(slash[3], 10);
    if (slash[3].length === 2) yr += yr <= 69 ? 2000 : 1900;
    const d = new Date(yr, parseInt(slash[2], 10) - 1, parseInt(slash[1], 10));
    return isNaN(d.getTime()) ? null : d;
  }

  const parsed = new Date(s);
  return isNaN(parsed.getTime()) ? null : toLocalMidnight(parsed);
}

/**
 * Formats a retainer date value to concise "1-Aug-27" display string,
 * or "No end date" when matching the ongoing sentinel.
 */
export function formatRetainerDate(val, { noEndLabel = "No end date" } = {}) {
  if (!val && val !== 0) return "—";
  if (isNoEndDateSentinel(val)) return noEndLabel;
  const d = parseRetainerDate(val);
  if (!d) return String(val).trim() || "—";
  const dd = d.getDate();
  const mon = RET_MONTH_LABELS[d.getMonth()];
  const yy = String(d.getFullYear()).slice(-2);
  return `${dd}-${mon}-${yy}`;
}

/**
 * Formats a retainer date value to "1-Aug-2027" (4-digit year).
 */
export function formatRetainerDateFullYear(val) {
  if (!val && val !== 0) return "";
  if (isNoEndDateSentinel(val)) return "No end date";
  const d = parseRetainerDate(val);
  if (!d) return String(val).trim();
  return `${d.getDate()}-${RET_MONTH_LABELS[d.getMonth()]}-${d.getFullYear()}`;
}

/**
 * Formats a Date into ISO YYYY-MM-DD (local date parts).
 */
export function toRetainerIsoDate(d) {
  if (!(d instanceof Date) || isNaN(d.getTime())) return "";
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/**
 * Numeric parser handling currency symbols and comma/dot thousands separators.
 */
export function parseRetainerMoneyNumber(val) {
  if (typeof val === "number") return Number.isFinite(val) ? val : 0;
  const raw = stripCurrency(val);
  const num = parseFloat(raw);
  return Number.isFinite(num) ? num : 0;
}

/**
 * Multi-currency money formatter respecting tenant `currencySymbol` and `thousandsSeparator`.
 */
export function formatRetainerMoney(val, currencySymbol = "£", thousandsSeparator = ",", decimals = 2) {
  if (val === null || val === undefined || val === "") {
    return formatRetainerMoney(0, currencySymbol, thousandsSeparator, decimals);
  }
  const str = String(val).trim();
  const num = parseRetainerMoneyNumber(str);
  if (isNaN(num)) return str;

  const sym = currencySymbol || "£";
  const sep = thousandsSeparator === "." ? "." : ",";
  const decChar = sep === "." ? "," : ".";
  const abs = Math.abs(num);
  const fixed = abs.toFixed(decimals);
  const [intPart, decPart] = fixed.split(".");
  const groupedInt = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, sep);
  const formattedAbs = decimals > 0 ? `${groupedInt}${decChar}${decPart}` : groupedInt;
  return num < 0 ? `-${sym}${formattedAbs}` : `${sym}${formattedAbs}`;
}

/**
 * Detects fixed retainer billing cadence from scheduled invoice dates,
 * or returns Monthly for variable retainers.
 */
export function detectRetainerCadence(job) {
  if (!job) return { intervalMonths: 1, label: "Monthly" };
  if (job.isVariableRetainer) {
    return { intervalMonths: 1, label: "Monthly" };
  }

  const slots = extractUnifiedInvoiceSlots_(job);
  const slotDates = [];
  let hasQtrPlaceholder = false;
  for (const s of slots) {
    const refStr = String(s.ref || "").trim();
    if (/^PLACE-INV-QTR/i.test(refStr)) {
      hasQtrPlaceholder = true;
    }
    const hasAny = Boolean(refStr || (s.amount !== undefined && s.amount !== null && String(s.amount).trim() !== ""));
    if (!hasAny) continue;
    const sd = parseRetainerDate(s.sentDate);
    if (sd) slotDates.push(sd);
  }
  slotDates.sort((a, b) => a.getTime() - b.getTime());

  // Deduplicate dates falling in the same calendar month (e.g. split tranches in same period)
  const uniqueMonthDates = [];
  const seenMonths = new Set();
  for (const d of slotDates) {
    const ym = `${d.getFullYear()}-${d.getMonth()}`;
    if (!seenMonths.has(ym)) {
      seenMonths.add(ym);
      uniqueMonthDates.push(d);
    }
  }

  let intervalMonths = 1;
  if (uniqueMonthDates.length >= 2) {
    const gapCounts = new Map();
    for (let i = 1; i < uniqueMonthDates.length; i++) {
      const prev = uniqueMonthDates[i - 1];
      const curr = uniqueMonthDates[i];
      const diff = (curr.getFullYear() - prev.getFullYear()) * 12 + (curr.getMonth() - prev.getMonth());
      if (diff >= 1 && diff <= 12) {
        gapCounts.set(diff, (gapCounts.get(diff) || 0) + 1);
      }
    }
    let bestDiff = 1;
    let bestCount = -1;
    for (const [diff, count] of gapCounts.entries()) {
      if (count > bestCount || (count === bestCount && diff < bestDiff)) {
        bestDiff = diff;
        bestCount = count;
      }
    }
    intervalMonths = bestDiff;
  } else if (hasQtrPlaceholder || String(job.invoiceFrequency || "").trim().toLowerCase() === "quarterly") {
    intervalMonths = 3;
  }

  let label = "Monthly";
  if (intervalMonths === 2) label = "Every 2 months";
  else if (intervalMonths === 3) label = "Quarterly";
  else if (intervalMonths === 6) label = "Every 6 months";
  else if (intervalMonths === 12) label = "Annual";
  else if (intervalMonths > 1) label = `Every ${intervalMonths}m`;

  return { intervalMonths, label };
}

/**
 * Evaluates active / ending-soon / completed / no-end-date status for a retainer.
 */
export function evaluateRetainerStatus(job, todayDate = new Date()) {
  const todayStart = toLocalMidnight(todayDate);
  const effDates = resolveJobDisplayDates(job);
  const rawStart = effDates.displayStartDate || "";
  const rawEnd = effDates.displayEndDate || "";
  const isNoEndDate = Boolean(job?.noEndDate || isNoEndDateSentinel(rawEnd));
  const startDateObj = parseRetainerDate(rawStart);
  const endDateObj = isNoEndDate ? null : parseRetainerDate(rawEnd);

  let daysUntilEnd = null;
  if (!isNoEndDate && endDateObj) {
    daysUntilEnd = Math.round((endDateObj.getTime() - todayStart.getTime()) / 86400000);
  }

  const isCompleted = Boolean(
    job?.isCompleted !== undefined
      ? job.isCompleted && !isNoEndDate
      : !isNoEndDate && endDateObj && endDateObj < todayStart
  );
  const isEndingSoon = Boolean(!isNoEndDate && !isCompleted && daysUntilEnd !== null && daysUntilEnd >= 0 && daysUntilEnd <= 90);

  return {
    isCompleted,
    isNoEndDate,
    isEndingSoon,
    daysUntilEnd,
    startDateObj,
    endDateObj,
    rawStart,
    rawEnd: isNoEndDate ? "31-Dec-2050" : rawEnd,
  };
}

/**
 * Computes billing & invoice status health metrics for a retainer.
 */
export function computeRetainerBillingHealth(job, todayDate = new Date()) {
  const todayStart = toLocalMidnight(todayDate);
  let overdueCount = 0;
  let overdueToSendCount = 0;
  let paidCount = 0;
  let sentCount = 0;
  let placeholderCount = 0;
  let realCount = 0;
  let nextExpectedObj = null;

  for (const s of extractUnifiedInvoiceSlots_(job)) {
      const hasRef = Boolean(s.ref && String(s.ref).trim() !== "");
      const hasAmt = parseRetainerMoneyNumber(s.amount) > 0;
      if (!hasRef && !hasAmt) continue;

      const statusLower = String(s.status || "").trim().toLowerCase();
      const isPlaceholder = isPlaceholderInvoice(s.ref, s.status);
      const sentObj = parseRetainerDate(s.sentDate);

      if (isPlaceholder) {
        placeholderCount++;
        if (sentObj && sentObj < todayStart) {
          overdueToSendCount++;
        } else if (sentObj && sentObj >= todayStart) {
          if (!nextExpectedObj || sentObj < nextExpectedObj) {
            nextExpectedObj = sentObj;
          }
        }
        continue;
      }

      realCount++;
      if (statusLower === "paid") {
        paidCount++;
        continue;
      }

      sentCount++;
      let isOverdue = statusLower === "overdue";
      if (!isOverdue && sentObj) {
        const dtp = parseInt(s.daysToPay, 10);
        const terms = Number.isFinite(dtp) && dtp >= 0 ? dtp : 30;
        const dueDate = new Date(sentObj.getFullYear(), sentObj.getMonth(), sentObj.getDate() + terms);
        if (dueDate < todayStart) {
          isOverdue = true;
        }
      }
      if (isOverdue) {
        overdueCount++;
      }
  }

  return {
    overdueCount,
    overdueToSendCount,
    needsAttention: overdueCount > 0 || overdueToSendCount > 0,
    paidCount,
    sentCount,
    placeholderCount,
    realCount,
    nextExpectedDate: nextExpectedObj ? formatRetainerDate(nextExpectedObj) : "",
    nextExpectedDateObj: nextExpectedObj,
  };
}

/**
 * Strips common date-period / renewal suffixes for resilient retainer name matching.
 */
export function normalizeRetainerBaseName(name) {
  let s = String(name || "").toLowerCase();
  // Remove parenthesized date/year/renewal markers: "(Jan 26-Jul 27)", "(Aug 2027)", "(2027)", "(Renewal)"
  s = s.replace(/\(([^)]*(?:\d{2,4}|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec|renewal|fy)[^)]*)\)/gi, " ");
  // Remove month-year tokens & year ranges like "jan 26", "aug 2027", "2026-2027", "fy27"
  s = s.replace(/\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*[\s/-]*(?:\d{2,4})?\b/gi, " ");
  s = s.replace(/\b(?:fy)?\d{2,4}(?:\s*[-/]\s*(?:fy)?\d{2,4})?\b/gi, " ");
  s = s.replace(/[^a-z0-9\s]/g, " ");
  return s.replace(/\s+/g, " ").trim();
}

function tokenizeNormalizedName(norm) {
  return norm
    .split(" ")
    .map((w) => w.trim())
    .filter((w) => w.length >= 2 && !RENEWAL_NAME_STOP_WORDS.has(w));
}

function computeNameSimilarityScore(retainerName, candidateName) {
  const normA = normalizeRetainerBaseName(retainerName);
  const normB = normalizeRetainerBaseName(candidateName);
  if (normA && normB && normA === normB) {
    return { score: 60, hasMeaningfulOverlap: true };
  }

  const tokensA = tokenizeNormalizedName(normA);
  const tokensB = tokenizeNormalizedName(normB);
  if (tokensA.length === 0 || tokensB.length === 0) {
    // Fall back to full normalized substring check if all meaningful words were stop words
    if (normA && normB && (normA.includes(normB) || normB.includes(normA))) {
      return { score: 35, hasMeaningfulOverlap: true };
    }
    return { score: 0, hasMeaningfulOverlap: false };
  }

  const setB = new Set(tokensB);
  let overlap = 0;
  for (const t of tokensA) {
    if (setB.has(t)) overlap++;
  }
  if (overlap === 0) {
    return { score: 0, hasMeaningfulOverlap: false };
  }
  const union = new Set([...tokensA, ...tokensB]).size;
  const jaccard = union > 0 ? overlap / union : 0;
  if (jaccard >= 0.5) {
    return { score: 35, hasMeaningfulOverlap: true };
  }
  return { score: 15, hasMeaningfulOverlap: true };
}

/**
 * Matches each retainer against follow-on Confirmed retainers and Pipeline jobs
 * using 1-to-1 greedy scoring per client so multi-retainer clients never produce
 * false positives or mask missing renewals.
 *
 * Returns Map<retainerKey, { status, expectedStartDate, expectedStartISO, matchedJob, matchTab }>
 * where status is: "ongoing" | "confirmed_renewal" | "in_pipeline" | "missing"
 */
export function matchRetainerRenewals(retainersJobs = [], pipelineJobs = []) {
  const results = new Map();
  if (!Array.isArray(retainersJobs) || retainersJobs.length === 0) return results;

  const metaByKey = new Map();
  for (const job of retainersJobs) {
    const key = getRetainerKey(job);
    const rawEnd = job.endDate || job.rows?.[0]?.endDate || "";
    const isNoEnd = Boolean(job.noEndDate || isNoEndDateSentinel(rawEnd));
    const endObj = isNoEnd ? null : parseRetainerDate(rawEnd);
    const startObj = parseRetainerDate(job.startDate || job.rows?.[0]?.startDate || "");
    const expectedStartObj = endObj
      ? new Date(endObj.getFullYear(), endObj.getMonth(), endObj.getDate() + 1)
      : null;

    const info = {
      key,
      job,
      clientNorm: String(job.client || "").trim().toLowerCase(),
      isNoEnd,
      startObj,
      endObj,
      expectedStartObj,
      expectedStartDate: expectedStartObj ? formatRetainerDateFullYear(expectedStartObj) : "",
      expectedStartISO: expectedStartObj ? toRetainerIsoDate(expectedStartObj) : "",
      revNum: parseRetainerMoneyNumber(job.revenue),
    };
    metaByKey.set(key, info);

    if (isNoEnd || !expectedStartObj) {
      results.set(key, {
        status: "ongoing",
        expectedStartDate: "",
        expectedStartISO: "",
        matchedJob: null,
        matchTab: null,
      });
    }
  }

  const unmatchedNeedsRenewal = [...metaByKey.values()].filter((m) => !results.has(m.key));

  // Score candidate matching within [-7, +35] days of expectedStart
  const scorePair = (retMeta, candStartObj, candName, candProjectRetainer, candRevNum, { requireRetainerOrNameOverlap = false } = {}) => {
    if (!candStartObj || !retMeta.expectedStartObj) return null;
    const diffDays = Math.round((candStartObj.getTime() - retMeta.expectedStartObj.getTime()) / 86400000);
    if (diffDays < -7 || diffDays > 35) return null;

    const isRetType = String(candProjectRetainer || "").toLowerCase().includes("retainer");
    const nameMatch = computeNameSimilarityScore(retMeta.job.jobName, candName);
    if (requireRetainerOrNameOverlap && !isRetType && !nameMatch.hasMeaningfulOverlap) {
      return null;
    }

    let dateScore;
    if (diffDays === 0) dateScore = 100;
    else if (Math.abs(diffDays) <= 3) dateScore = 80;
    else dateScore = Math.max(10, 50 - Math.abs(diffDays));

    let revScore = 0;
    if (retMeta.revNum > 0 && candRevNum > 0) {
      const ratio = Math.abs(candRevNum - retMeta.revNum) / retMeta.revNum;
      if (ratio <= 0.35) revScore = 10;
    }

    return dateScore + (isRetType ? 40 : 0) + nameMatch.score + revScore;
  };

  // Pass 1: Already-renewed Confirmed retainers (or mid-contract splits)
  const confirmedCandidates = [];
  for (const retMeta of unmatchedNeedsRenewal) {
    for (const other of retainersJobs) {
      const otherKey = getRetainerKey(other);
      if (otherKey === retMeta.key) continue;
      if (String(other.client || "").trim().toLowerCase() !== retMeta.clientNorm) continue;
      const otherStart = metaByKey.get(otherKey)?.startObj;
      const score = scorePair(
        retMeta,
        otherStart,
        other.jobName,
        other.projectRetainer || "Retainer",
        parseRetainerMoneyNumber(other.revenue),
        { requireRetainerOrNameOverlap: false }
      );
      if (score !== null) {
        confirmedCandidates.push({ retKey: retMeta.key, candKey: otherKey, candJob: other, score });
      }
    }
  }
  confirmedCandidates.sort((a, b) => b.score - a.score);
  const usedConfirmedKeys = new Set();
  for (const pair of confirmedCandidates) {
    if (results.has(pair.retKey) || usedConfirmedKeys.has(pair.candKey)) continue;
    usedConfirmedKeys.add(pair.candKey);
    const meta = metaByKey.get(pair.retKey);
    results.set(pair.retKey, {
      status: "confirmed_renewal",
      expectedStartDate: meta.expectedStartDate,
      expectedStartISO: meta.expectedStartISO,
      matchedJob: pair.candJob,
      matchTab: "Confirmed",
    });
  }

  // Pass 2: Pipeline renewal candidates (ignore already-copied rows and explicit 0% lost deals)
  const activePipeJobs = (Array.isArray(pipelineJobs) ? pipelineJobs : []).filter((pj) => {
    if (!pj || pj.copiedToConf) return false;
    const rawLik = String(pj.likelihood || "").trim();
    if (rawLik !== "") {
      const numLik = parseFloat(rawLik.replace("%", ""));
      if (Number.isFinite(numLik) && numLik === 0) return false;
    }
    return true;
  });

  const pipelinePairs = [];
  for (const retMeta of unmatchedNeedsRenewal) {
    if (results.has(retMeta.key)) continue;
    for (let idx = 0; idx < activePipeJobs.length; idx++) {
      const pj = activePipeJobs[idx];
      if (String(pj.client || "").trim().toLowerCase() !== retMeta.clientNorm) continue;
      const pjStart = parseRetainerDate(pj.startDate);
      const score = scorePair(
        retMeta,
        pjStart,
        pj.jobName,
        pj.projectRetainer,
        parseRetainerMoneyNumber(pj.revenue),
        { requireRetainerOrNameOverlap: true }
      );
      if (score !== null) {
        pipelinePairs.push({
          retKey: retMeta.key,
          pipeId: pj.jobUuid || pj.id || `pipe:${pj.rowNum || pj.rowNumber || idx}`,
          pipeJob: pj,
          score,
        });
      }
    }
  }
  pipelinePairs.sort((a, b) => b.score - a.score);
  const usedPipeIds = new Set();
  for (const pair of pipelinePairs) {
    if (results.has(pair.retKey) || usedPipeIds.has(pair.pipeId)) continue;
    usedPipeIds.add(pair.pipeId);
    const meta = metaByKey.get(pair.retKey);
    results.set(pair.retKey, {
      status: "in_pipeline",
      expectedStartDate: meta.expectedStartDate,
      expectedStartISO: meta.expectedStartISO,
      matchedJob: pair.pipeJob,
      matchTab: "Pipeline",
    });
  }

  // Remaining unmatched retainers with an end date are missing a renewal
  for (const retMeta of unmatchedNeedsRenewal) {
    if (!results.has(retMeta.key)) {
      results.set(retMeta.key, {
        status: "missing",
        expectedStartDate: retMeta.expectedStartDate,
        expectedStartISO: retMeta.expectedStartISO,
        matchedJob: null,
        matchTab: null,
      });
    }
  }

  return results;
}

/**
 * Finds the index of the current-month (or nearest upcoming) row in an expanded retainer schedule.
 */
export function findCurrentMonthRowIndex(rows, job, todayDate = new Date()) {
  if (!Array.isArray(rows) || rows.length === 0) return -1;
  const curY = todayDate.getFullYear();
  const curM = todayDate.getMonth();
  const curYmKey = curY * 12 + curM;

  let exactIdx = -1;
  let nextUpcomingIdx = -1;
  let minUpcomingDiff = Infinity;

  rows.forEach((r, idx) => {
    // First try explicit startDate / invoice slot sentDate
    let d = parseRetainerDate(r.startDate);
    if (!d) {
      const slotWithDate = (r.invoiceSlots || []).find((s) => parseRetainerDate(s.sentDate));
      if (slotWithDate) d = parseRetainerDate(slotWithDate.sentDate);
    }
    // Fallback for fixed retainer child rows using getRetainerRowMonthLabel ("Jan 2026")
    if (!d && job) {
      const label = getRetainerRowMonthLabel(r, idx, job);
      const m = String(label || "").match(/([A-Za-z]{3})\s+(\d{4})/);
      if (m && RET_SHORT_MONTHS[m[1].toLowerCase()] !== undefined) {
        d = new Date(parseInt(m[2], 10), RET_SHORT_MONTHS[m[1].toLowerCase()], 1);
      }
    }
    if (!d) return;
    const ymKey = d.getFullYear() * 12 + d.getMonth();
    if (ymKey === curYmKey && exactIdx === -1) {
      exactIdx = idx;
    } else if (ymKey > curYmKey) {
      const diff = ymKey - curYmKey;
      if (diff < minUpcomingDiff) {
        minUpcomingDiff = diff;
        nextUpcomingIdx = idx;
      }
    }
  });

  if (exactIdx !== -1) return exactIdx;
  if (nextUpcomingIdx !== -1) return nextUpcomingIdx;
  return rows.length - 1;
}

/**
 * Formula-injection safe CSV cell quoting.
 */
function csvEscapeCell(val) {
  let s = String(val ?? "");
  if (/^[=+\-@\t\r]/.test(s)) {
    s = `'${s}`;
  }
  if (/[",\n\r]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

/**
 * Generates a formula-safe CSV export of the current filtered retainers list.
 */
export function buildRetainersCsv(
  enrichedItems = [],
  { currencySymbol = "£", thousandsSeparator = "," } = {}
) {
  const headers = [
    "Client",
    "Job name",
    "Project code",
    "Type",
    "Cadence",
    "Monthly revenue",
    "Monthly direct costs",
    "Margin %",
    "VAT",
    "Start date",
    "End date",
    "Status",
    "Overdue invoices",
    "Overdue to send",
    "Next expected invoice",
    "Renewal status",
    "Renewal deal",
    "Renewal likelihood",
  ];

  const lines = [headers.map(csvEscapeCell).join(",")];
  for (const item of enrichedItems) {
    const { job, cadence, statusInfo, billing, renewal } = item;
    const revNum = parseRetainerMoneyNumber(job.revenue);
    const dcNum = parseRetainerMoneyNumber(
      job.isVariableRetainer ? job.directCosts : (job.directCosts ?? job.rows?.[0]?.directCosts)
    );
    const marginPct = revNum > 0 ? `${Math.round(((revNum - dcNum) / revNum) * 100)}%` : "—";
    const statusText = statusInfo.isCompleted
      ? "Completed"
      : statusInfo.isEndingSoon
        ? "Ending soon"
        : "Active";

    let renewalStatusText = "No renewal";
    if (renewal?.status === "ongoing") renewalStatusText = "Ongoing";
    else if (renewal?.status === "confirmed_renewal") renewalStatusText = "Renewed (confirmed)";
    else if (renewal?.status === "in_pipeline") renewalStatusText = "In pipeline";

    const row = [
      job.client || "",
      job.jobName || "",
      job.projectCode || "",
      job.isVariableRetainer ? "Variable" : "Fixed",
      cadence?.label || "Monthly",
      formatRetainerMoney(revNum, currencySymbol, thousandsSeparator),
      formatRetainerMoney(dcNum, currencySymbol, thousandsSeparator),
      marginPct,
      job.vat || "",
      formatRetainerDate(statusInfo.rawStart),
      statusInfo.isNoEndDate ? "No end date" : formatRetainerDate(statusInfo.rawEnd),
      statusText,
      String(billing?.overdueCount || 0),
      String(billing?.overdueToSendCount || 0),
      billing?.nextExpectedDate || "",
      renewalStatusText,
      renewal?.matchedJob?.jobName || "",
      renewal?.matchedJob?.likelihood || "",
    ];
    lines.push(row.map(csvEscapeCell).join(","));
  }
  return lines.join("\r\n");
}
