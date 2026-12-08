/**
 * ============================================================================
 * PULSE PHASE 7E-3: NATIVE EXPENSES & DIRECT COSTS ENGINE
 * ============================================================================
 * Stage 4C-1: Runtime orchestration dispatches unconditionally to
 * `./automators/pureExpenseAutomatorService.js` (zero legacy grid/VM branches).
 * Retains shared stateless expense evaluators & helpers.
 * ============================================================================
 */

import { fmtDate_ } from "./nativeOutgoingsSyncService.js";
import {
  parseSplitDateVal_,
  computeCalendarSpanMonths_,
} from "./nativeInvoiceAutomatorService.js";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/nativeExpenseAutomatorService.js must never run in browser code.");
}

// ============================================================================
// 1. SHARED VERBATIM HELPERS (`7_Cost_Sync.gs`)
// ============================================================================

const MONTHS_SHORT_3 = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function isPlaceholderExpenseId_(id) {
  if (!id) return false;
  const s = String(id).toUpperCase();
  return (
    s.includes("PLACE-EXP") ||
    s.includes("MANUAL-EXP") ||
    s.includes("MANUAL-ENTRY") ||
    s.includes("UNRECON-GAP") ||
    s.includes("PLACE-GAP") ||
    s.includes("MANUAL-GAP") ||
    s.includes("PLACEHOLDER") ||
    s.startsWith("PLACE") ||
    s.startsWith("MANUAL")
  );
}

export function sanitizeOutgoingsNoteField_(val) {
  if (val === null || val === undefined) return "";
  return String(val).replace(/[{}]/g, "").replace(/[\r\n]+/g, " ").trim();
}


export function isFuzzyMatch_(appStr, sheetStr) {
  if (!appStr || !sheetStr) return false;
  let s1 = String(appStr).toLowerCase();
  const s2 = String(sheetStr).toLowerCase();

  if (s2.length < 3) return s1 === s2;
  if (s1.includes(s2)) return true;
  if (s1.length > 4 && s2.includes(s1)) return true;

  s1 = s1.replace(/\(.*?\)/g, "");

  const clean1 = s1.replace(/[^a-z0-9\s]/g, " ");
  const clean2 = s2.replace(/[^a-z0-9\s]/g, " ");

  const stopWords = ["and", "the", "of", "for", "with", "dr", "mr", "mrs", "ltd", "limited", "company"];
  const tokenize = (str) => str.split(/\s+/).filter((w) => w.length > 1 && !stopWords.includes(w));

  const tokensApp = tokenize(clean1);
  const tokensSheet = tokenize(clean2);
  if (tokensApp.length === 0 || tokensSheet.length === 0) return false;

  let matches = 0;
  tokensSheet.forEach((t) => {
    if (tokensApp.includes(t)) matches++;
  });
  if (matches >= 2) return true;
  if (tokensSheet.length === 1 && matches === 1) return true;
  return false;
}


export function getSpecificAppAmount_(note, appId) {
  if (!note || !appId) return 0;
  const safeId = String(appId).replace(/[-/\\^$*+?.()|[\]{}]/g, "\\$&");
  const regex = new RegExp(`\\{App ID:\\s*${safeId}(?:-P1|-bal)?\\}[^\\n]*?\\{Amt:\\s*([\\d.]+)\\}`, "gi");
  let sum = 0;
  let match;
  while ((match = regex.exec(note)) !== null) {
    sum += parseFloat(match[1]) || 0;
  }
  return Math.round(sum * 100) / 100;
}


export function checkDateTolerance_(d1, d2, toleranceMonths) {
  if (Number.isNaN(d2.getTime())) {
    return true;
  }
  if (Number.isNaN(d1.getTime())) return false;
  const monthDiff = Math.abs((d1.getFullYear() - d2.getFullYear()) * 12 + (d1.getMonth() - d2.getMonth()));
  return monthDiff <= (toleranceMonths || 0);
}

function parseShortDdMmmYyExp_(raw) {
  const m = String(raw || "").trim().match(/^(\d{1,2})-([A-Za-z]{3})-(\d{2,4})$/);
  if (!m) return null;
  const mon = MONTHS_SHORT_3.findIndex((x) => x.toLowerCase() === m[2].toLowerCase());
  if (mon === -1) return null;
  const day = parseInt(m[1], 10);
  let yr = parseInt(m[3], 10);
  if (m[3].length === 2) yr += yr >= 70 ? 1900 : 2000;
  const d = new Date(yr, mon, day);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function checkExpenseStaleNoteDateGrace_(appDate, sheetDate, noteText, toleranceMonths) {
  if (!noteText || !(appDate instanceof Date) || Number.isNaN(appDate.getTime())) return false;
  if (!(sheetDate instanceof Date) || Number.isNaN(sheetDate.getTime())) return false;
  const re = /Receive date changed from\s+(\d{1,2}-[A-Za-z]{3}-\d{2,4})/gi;
  let earliestFromYm = null;
  let match;
  while ((match = re.exec(String(noteText))) !== null) {
    const parsed = parseShortDdMmmYyExp_(match[1]);
    if (!parsed) continue;
    const ym = parsed.getFullYear() * 12 + parsed.getMonth();
    if (earliestFromYm === null || ym < earliestFromYm) earliestFromYm = ym;
  }
  if (earliestFromYm === null) return false;
  const slotYm = sheetDate.getFullYear() * 12 + sheetDate.getMonth();
  const appYm = appDate.getFullYear() * 12 + appDate.getMonth();
  const tol = Number(toleranceMonths) || 0;
  const minYm = Math.min(earliestFromYm, slotYm) - tol;
  const maxYm = Math.max(earliestFromYm, slotYm) + tol;
  return appYm >= minYm && appYm <= maxYm;
}

export function calculateEstDates_(headerDateRaw, recTimingStr, payTimingStr) {
  if (!headerDateRaw || !(headerDateRaw instanceof Date)) return { rec: "", pay: "" };
  const getTargetDate = (baseDate, timing, dayOfMonth) => {
    const d = new Date(baseDate.getFullYear(), baseDate.getMonth(), 1);
    if (String(timing).trim().toLowerCase().includes("next")) {
      d.setMonth(d.getMonth() + 1);
    }
    d.setDate(dayOfMonth);
    return fmtDate_(d);
  };
  return {
    rec: getTargetDate(headerDateRaw, recTimingStr || "Curr", 5),
    pay: getTargetDate(headerDateRaw, payTimingStr || "Curr", 28),
  };
}


export function calculateProjectSplit_(amount, mode, start, end, retainerDay, xeroCount = 0, latestRealDate = null) {
  const mid = new Date(start.getTime() + (end.getTime() - start.getTime()) / 2);
  const modeClean = String(mode).toLowerCase();

  if (modeClean === "even-split") {
    const totalMonths = computeCalendarSpanMonths_(start, end);
    const startYm = start.getFullYear() * 12 + start.getMonth();
    const effectiveEndYm = startYm + totalMonths - 1;
    const countBasedYm = startYm + xeroCount;

    const parsedLatest = parseSplitDateVal_(latestRealDate);
    const dateBasedYm = parsedLatest
      ? parsedLatest.getFullYear() * 12 + parsedLatest.getMonth() + 1
      : startYm;

    const firstTargetYm = Math.min(effectiveEndYm, Math.max(countBasedYm, dateBasedYm));
    const slotsNeeded = Math.max(1, effectiveEndYm - firstTargetYm + 1);
    const amtPerMonth = amount / slotsNeeded;
    const allocations = [];
    for (let m = 0; m < slotsNeeded; m++) {
      const ym = firstTargetYm + m;
      const yr = Math.floor(ym / 12);
      const mo = ((ym % 12) + 12) % 12;
      const maxDays = new Date(yr, mo + 1, 0).getDate();
      const invDate = new Date(yr, mo, Math.min(retainerDay || 28, maxDays));
      allocations.push({ amt: amtPerMonth, date: invDate });
    }
    return allocations;
  }

  let weights = [1];
  let dates = [end];

  if (modeClean.includes("50-50")) {
    if (xeroCount === 0) { weights = [0.5, 0.5]; dates = [start, end]; }
    else { weights = [1]; dates = [end]; }
  } else if (modeClean.includes("33-33-33")) {
    if (xeroCount === 0) { weights = [1 / 3, 1 / 3, 1 / 3]; dates = [start, mid, end]; }
    else if (xeroCount === 1) { weights = [0.5, 0.5]; dates = [mid, end]; }
    else { weights = [1]; dates = [end]; }
  } else if (modeClean.includes("50-25-25")) {
    if (xeroCount === 0) { weights = [0.5, 0.25, 0.25]; dates = [start, mid, end]; }
    else if (xeroCount === 1) { weights = [0.5, 0.5]; dates = [mid, end]; }
    else { weights = [1]; dates = [end]; }
  } else if (modeClean.includes("25-25-50")) {
    if (xeroCount === 0) { weights = [0.25, 0.25, 0.5]; dates = [start, mid, end]; }
    else if (xeroCount === 1) { weights = [1 / 3, 2 / 3]; dates = [mid, end]; }
    else { weights = [1]; dates = [end]; }
  } else if (modeClean.includes("25-75")) {
    if (xeroCount === 0) { weights = [0.25, 0.75]; dates = [start, end]; }
    else { weights = [1]; dates = [end]; }
  } else if (modeClean.includes("100 at start")) {
    weights = [1]; dates = [start];
  } else {
    weights = [1]; dates = [end];
  }

  const allocations = [];
  for (let i = 0; i < weights.length; i++) {
    allocations.push({ amt: amount * weights[i], date: dates[i] });
  }
  return allocations;
}


// ============================================================================
// 8. PURE-ENTITY EXPENSE ORCHESTRATOR DISPATCHERS (STAGE 4C-1)
// ============================================================================

export async function pushMatchedDirectCostsDirect(
  ctx,
  { sheets = null, dryRun = false, nowDate = new Date(), repoOverride = null } = {}
) {
  const { runPurePushExpDetailsDirect } = await import("./automators/pureExpenseAutomatorService.js");
  return runPurePushExpDetailsDirect(ctx, { sheets, dryRun, nowDate, repoOverride });
}

export async function runManualExpenseGapScanDirect(
  ctx,
  { sheets = null, dryRun = false, nowDate = new Date(), repoOverride = null } = {}
) {
  const { runPureAuditAllOutgoingsGapsDirect } = await import("./automators/pureExpenseAutomatorService.js");
  return runPureAuditAllOutgoingsGapsDirect(ctx, { sheets, dryRun, nowDate, repoOverride });
}

export async function processPartPaidExpensesDirect(
  ctx,
  { sheets = null, dryRun = false, nowDate = new Date(), repoOverride = null } = {}
) {
  const { runPureUpdatePartPaidExpensesDirect } = await import("./automators/pureExpenseAutomatorService.js");
  return runPureUpdatePartPaidExpensesDirect(ctx, { sheets, dryRun, nowDate, repoOverride });
}

export async function updateStaleExpensesInConfirmedDirect(
  ctx,
  { sheets = null, dryRun = false, nowDate = new Date(), repoOverride = null } = {}
) {
  const { runPureRollForwardStaleConfirmedExpensesDirect } = await import("./automators/pureExpenseAutomatorService.js");
  return runPureRollForwardStaleConfirmedExpensesDirect(ctx, { sheets, dryRun, nowDate, repoOverride });
}

export async function updateOverdueExpensesInOutgoingsDirect(
  ctx,
  { sheets = null, dryRun = false, nowDate = new Date(), repoOverride = null } = {}
) {
  const { runPureRollForwardOverdueOutgoingsExpensesDirect } = await import("./automators/pureExpenseAutomatorService.js");
  return runPureRollForwardOverdueOutgoingsExpensesDirect(ctx, { sheets, dryRun, nowDate, repoOverride });
}

export async function runNativeExpenseSequenceDirect(
  ctx,
  {
    sheets = null,
    dryRun = false,
    userEmail = "System",
    onProgress = null,
    nowDate = new Date(),
    repoOverride = null,
    skipPull = false,
    evalOnly = false,
  } = {}
) {
  const { runPureExpenseSequenceDirect } = await import("./automators/pureExpenseAutomatorService.js");
  return runPureExpenseSequenceDirect(ctx, {
    sheets,
    dryRun,
    userEmail,
    onProgress,
    nowDate,
    repoOverride,
    skipPull,
    evalOnly,
  });
}
