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
import { serialToDate } from "./utils/sheetValueUtils.js";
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
    s.includes("PLACE-COMMIT") ||
    s.includes("PLACE-COMM") ||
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
  const regex = new RegExp(`\\{App ID:\\s*${safeId}(?:-P1|-bal)?\\}[^\\n]*?\\{Amt:\\s*(-?[\\d.]+)\\}`, "gi");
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

export function checkExpenseStaleNoteDateGrace_(appDate, sheetDate, noteText, toleranceMonths, originalReceivedDateYmd = "") {
  if (!(appDate instanceof Date) || Number.isNaN(appDate.getTime())) return false;
  if (!(sheetDate instanceof Date) || Number.isNaN(sheetDate.getTime())) return false;
  let earliestFromYm = null;
  const origMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(originalReceivedDateYmd || "").trim());
  if (origMatch) {
    earliestFromYm = parseInt(origMatch[1], 10) * 12 + (parseInt(origMatch[2], 10) - 1);
  } else if (noteText) {
    const re = /Receive date changed from\s+(\d{1,2}-[A-Za-z]{3}-\d{2,4})/gi;
    let match;
    while ((match = re.exec(String(noteText))) !== null) {
      const parsed = parseShortDdMmmYyExp_(match[1]);
      if (!parsed) continue;
      const ym = parsed.getFullYear() * 12 + parsed.getMonth();
      if (earliestFromYm === null || ym < earliestFromYm) earliestFromYm = ym;
    }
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

const COMPLETED_PLACEHOLDER_STATUSES = new Set([
  "paid",
  "complete",
  "part-paid (paid)",
  "void",
  "deleted",
  "cancelled",
]);

/**
 * Parses an `Outgoings` Row 1 month header cell into a local 1st-of-month `Date`.
 * Never calls `new Date("Dec-26")` directly (V8 misparses `MMM-YY` as year 2001).
 */
export function parseOutgoingsHeaderMonthDate_(val) {
  if (val === null || val === undefined || val === "") return null;
  if (val instanceof Date) {
    return Number.isNaN(val.getTime()) ? null : new Date(val.getFullYear(), val.getMonth(), 1);
  }
  if (typeof val === "number" && Number.isFinite(val) && val > 20000 && val < 100000) {
    const d = serialToDate(val);
    return d && !Number.isNaN(d.getTime()) ? new Date(d.getFullYear(), d.getMonth(), 1) : null;
  }
  const s = String(val).trim();
  if (!s) return null;
  if (/^\d{5}(\.\d+)?$/.test(s)) {
    const ser = parseFloat(s);
    if (ser > 20000 && ser < 100000) {
      const d = serialToDate(ser);
      return d && !Number.isNaN(d.getTime()) ? new Date(d.getFullYear(), d.getMonth(), 1) : null;
    }
  }
  const isoMatch = s.match(/^(\d{4})-(\d{1,2})(?:-\d{1,2}(?:[T\s].*)?)?$/);
  if (isoMatch) {
    const yr = parseInt(isoMatch[1], 10);
    const mo = parseInt(isoMatch[2], 10);
    if (mo >= 1 && mo <= 12) return new Date(yr, mo - 1, 1);
    return null;
  }
  const dmyMatch = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
  if (dmyMatch) {
    const yr = parseInt(dmyMatch[3], 10);
    const mo = parseInt(dmyMatch[2], 10);
    if (mo >= 1 && mo <= 12) return new Date(yr, mo - 1, 1);
    return null;
  }
  const mmmMatch = s.match(/^(?:\d{1,2}[\s/-]+)?([A-Za-z]{3,9})(?:\s*'\s*|[\s/-]+)(\d{2}|\d{4})$/);
  if (mmmMatch) {
    const mIdx = MONTHS_SHORT_3.findIndex((m) => m.toLowerCase() === mmmMatch[1].slice(0, 3).toLowerCase());
    if (mIdx === -1) return null;
    let yr = parseInt(mmmMatch[2], 10);
    if (mmmMatch[2].length === 2) yr += yr >= 70 ? 1900 : 2000;
    return new Date(yr, mIdx, 1);
  }
  return null;
}

/**
 * Detects month-stamped auto-placeholder/gap blocks (`PLACE-EXP-Nov-26-...`, `UNRECON-GAP-Nov-26-...`, etc.)
 * that were copied into a different month column, and regenerates their ID and estimated Rec/Pay dates
 * for the target column's month and contractor `Curr`/`Next` timing settings.
 */
export function repairCrossMonthPlaceholderNote_(
  noteText,
  {
    headerDate = undefined,
    recTiming = "Curr",
    payTiming = "Curr",
    contractorName = "",
    adjustEstDates = null,
    nowDate = null,
    randomFn = Math.random,
  } = {}
) {
  if (!noteText || typeof noteText !== "string" || !noteText.includes("{App ID:")) {
    return { note: noteText || "", changed: false, repairedIds: [] };
  }
  const hDate =
    headerDate instanceof Date && !Number.isNaN(headerDate.getTime())
      ? new Date(headerDate.getFullYear(), headerDate.getMonth(), 1)
      : parseOutgoingsHeaderMonthDate_(headerDate);
  if (!hDate || Number.isNaN(hDate.getTime())) {
    return { note: noteText, changed: false, repairedIds: [] };
  }

  const targetYear = hDate.getFullYear();
  const targetMonthIdx = hDate.getMonth();
  const targetDateStr = `${MONTHS_SHORT_3[targetMonthIdx]}-${String(targetYear).slice(-2)}`;

  let effectiveAdjust = typeof adjustEstDates === "function" ? adjustEstDates : null;
  if (!effectiveAdjust && nowDate instanceof Date && !Number.isNaN(nowDate.getTime())) {
    const today = new Date(nowDate);
    const currentMonthStart = new Date(today.getFullYear(), today.getMonth(), 1);
    const targetPayMonth = today.getDate() > 20 ? today.getMonth() + 1 : today.getMonth();
    const currentPayDateStr = fmtDate_(new Date(today.getFullYear(), targetPayMonth, 28));
    effectiveAdjust = (est) => {
      const payCheck = parseShortDdMmmYyExp_(est.pay);
      if (payCheck && payCheck < currentMonthStart) {
        return { ...est, pay: currentPayDateStr };
      }
      return est;
    };
  }

  const firstDataIdx = noteText.indexOf("{App ID:");
  const topAuditText = firstDataIdx > 0 ? noteText.slice(0, firstDataIdx).trim() : "";
  const bottomDataText = noteText.slice(firstDataIdx).trim();
  const rawBlocks = bottomDataText
    .split(/(?=\{App ID:)/)
    .map((s) => s.trim())
    .filter(Boolean);

  const shortCode = String(contractorName || "Row").trim().replace(/[^a-zA-Z0-9]/g, "").slice(0, 5) || "Row";
  const repairedIds = [];
  let anyChanged = false;

  const insertTagBeforeDescOrEnd = (blk, tagStr) => {
    if (/\{Description:/i.test(blk)) {
      return blk.replace(/(\{Description:)/i, `${tagStr}$1`);
    }
    return `${blk}${tagStr}`;
  };

  for (let i = 0; i < rawBlocks.length; i++) {
    const blk = rawBlocks[i];
    const appIdMatch = blk.match(/\{App ID:\s*([^}]+?)\s*\}/i);
    if (!appIdMatch) continue;
    const appId = appIdMatch[1].trim();
    const stampMatch = appId.match(
      /^(PLACE-EXP|MANUAL-EXP|MANUAL-ENTRY|UNRECON-GAP|PLACE-GAP|MANUAL-GAP)-([A-Za-z]{3})-?(\d{2})(?:$|[-_])/i
    );
    if (!stampMatch) continue;

    const stampedMonthIdx = MONTHS_SHORT_3.findIndex((m) => m.toLowerCase() === stampMatch[2].toLowerCase());
    if (stampedMonthIdx === -1) continue;
    const yy = parseInt(stampMatch[3], 10);
    const stampedYear = yy >= 70 ? 1900 + yy : 2000 + yy;
    if (stampedYear === targetYear && stampedMonthIdx === targetMonthIdx) continue;

    const statusMatch = blk.match(/\{Status:\s*([^}]*)\}/i);
    const statusLower = statusMatch ? statusMatch[1].trim().toLowerCase() : "";
    if (COMPLETED_PLACEHOLDER_STATUSES.has(statusLower)) continue;

    const prefix = stampMatch[1].toUpperCase();
    const rand = Math.floor(1000 + randomFn() * 9000);
    const nextId = `${prefix}-${targetDateStr}-${shortCode}-${rand}`;

    let est = calculateEstDates_(hDate, recTiming, payTiming);
    if (effectiveAdjust) est = effectiveAdjust({ ...est }) || est;

    const safeId = sanitizeOutgoingsNoteField_(nextId);
    const safeRec = sanitizeOutgoingsNoteField_(est.rec);
    const safePay = sanitizeOutgoingsNoteField_(est.pay);

    let nextBlk = blk.replace(/\{App ID:\s*[^}]+\}/i, `{App ID: ${safeId}}`);
    if (/\{Rec date:[^}]*\}/i.test(nextBlk)) {
      nextBlk = nextBlk.replace(/\{Rec date:[^}]*\}/i, `{Rec date: ${safeRec}}`);
    } else if (/\{Pay date:/i.test(nextBlk)) {
      nextBlk = nextBlk.replace(/(\{Pay date:)/i, `{Rec date: ${safeRec}}$1`);
    } else {
      nextBlk = insertTagBeforeDescOrEnd(nextBlk, `{Rec date: ${safeRec}}`);
    }
    if (/\{Pay date:[^}]*\}/i.test(nextBlk)) {
      nextBlk = nextBlk.replace(/\{Pay date:[^}]*\}/i, `{Pay date: ${safePay}}`);
    } else {
      nextBlk = insertTagBeforeDescOrEnd(nextBlk, `{Pay date: ${safePay}}`);
    }

    if (nextBlk !== blk) {
      rawBlocks[i] = nextBlk;
      anyChanged = true;
      repairedIds.push({ oldId: appId, newId: nextId, rec: est.rec, pay: est.pay });
    }
  }

  if (!anyChanged) {
    return { note: noteText, changed: false, repairedIds: [] };
  }

  const newBottom = rawBlocks.join("\n\n");
  const finalNote = topAuditText ? `${topAuditText}\n\n${newBottom}` : newBottom;
  return { note: finalNote, changed: true, repairedIds };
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
