/**
 * ============================================================================
 * PULSE PHASE 7E-2: NATIVE INVOICES & RETAINERS ENGINE
 * ============================================================================
 * Stage 4C-1: Runtime orchestration dispatches unconditionally to
 * `./automators/pureInvoiceAutomatorService.js` (zero legacy grid/VM branches).
 * Retains shared stateless invoice matching, retainer & audit helpers.
 * ============================================================================
 */

import {
  DEFAULT_STALE_PUSH_DAYS,
  parseStalePushDays,
  DEFAULT_AUTO_MATCH_DRAFTS,
  parseAutoMatchDrafts,
} from "../utils/helpers.js";
import {
  buildInvoiceMetaLookupFromMasterBundle_,
  collectKnownProjectCodes_,
  computeTieredJobHintBonus_,
  evaluateMultiJobLineGuard_,
  buildConsolidatedClientsMap_,
  isCandidateBlockedByGuards_,
  evaluateDraftMatchPolicy_,
} from "./invoiceMatchingHelpers.js";
import {
  checkStructuredOrNoteDateGrace,
  resolveFirstUninvoicedChildYmVal,
  shouldBlockRetainerPeriodLeapfrog,
} from "./utils/retainerMatchingAndOriginalDateHelpers.js";
import { findCreditAdjustedRetainerSlot_ } from "./utils/retainerCreditAdjustedMatcher.js";
import { getSlotRechargedColIdx_, findRechargedFeeSlot_, findRechargedFeeSplitSlot_ } from "./utils/rechargedFeeInvoiceMatcher.js";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/nativeInvoiceAutomatorService.js must never run in browser code.");
}

// ============================================================================
// 1. SHARED VERBATIM HELPERS
// ============================================================================

const MONTHS_SHORT_3 = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const EPOCH_1899_MS = new Date(1899, 11, 30).getTime();


export function isPlaceholderInvoice_(ref) {
  if (!ref) return false;
  const s = String(ref).toUpperCase();
  return s.includes("PLACE-INV") || s.includes("MANUAL-INV");
}

export function isPlaceholderExpense_(ref) {
  if (!ref) return false;
  const s = String(ref).toUpperCase();
  return (
    s.includes("PLACE-EXP") ||
    s.includes("MANUAL-ENTRY") ||
    s.includes("UNRECON-GAP") ||
    s.includes("PLACE-GAP") ||
    s.includes("MANUAL-GAP")
  );
}

export function isNonZeroRecharged_(val) {
  if (val === "" || val === null || val === undefined || val === 0) return false;
  if (typeof val === "number") return Number.isFinite(val) && Math.abs(val) > 0.0001;
  const cleaned = String(val).replace(/[£$€,\s]/g, "").trim();
  if (!cleaned || cleaned === "-") return false;
  const num = parseFloat(cleaned);
  return !Number.isNaN(num) && Math.abs(num) > 0.0001;
}

export function isCellEmpty_(cellValue) {
  if (cellValue === null || cellValue === undefined) return true;
  return cellValue.toString().replace(/[\s\u00A0]/g, "") === "";
}

export function normalizeInvoiceRef(value) {
  if (isCellEmpty_(value)) return null;
  return value.toString().replace(/[\s\u00A0]/g, "").toUpperCase();
}

export function normalizeInvoiceRef_(ref, rule) {
  if (!ref && ref !== 0) return "";
  let s = String(ref).trim();
  if (!s) return "";
  s = s.replace(/[\s\u00A0]/g, "");

  const isCnRef = /^(?:CN|CR)(?:[-_\s#]|\d)/i.test(s);
  if (rule === "Right4") {
    const match = s.match(/\d+/g);
    const digits = match ? match.join("") : s;
    const tail = digits.length >= 4 ? digits.slice(-4) : digits;
    return tail && isCnRef ? `CN-${tail}` : tail;
  }
  if (rule === "Right5") {
    const match = s.match(/\d+/g);
    const digits = match ? match.join("") : s;
    const tail = digits.length >= 5 ? digits.slice(-5) : digits;
    return tail && isCnRef ? `CN-${tail}` : tail;
  }
  if (rule === "Right3") {
    const match = s.match(/\d+/g);
    const digits = match ? match.join("") : s;
    const tail = digits.length >= 3 ? digits.slice(-3) : digits;
    return tail && isCnRef ? `CN-${tail}` : tail;
  }
  if (rule === "StripPre") {
    return s.replace(/^[^-_\s]+[-_\s]/, "").toUpperCase();
  }
  return s.replace(/^[A-Za-z]+[-_\s]/, "").replace(/^INV[-_\s]?/i, "").toUpperCase();
}

export function stripInvoiceRefPrefix_(ref) {
  return normalizeInvoiceRef_(ref, "StripPre");
}

export function safeParseDays_(val) {
  if (val instanceof Date) {
    const serial = Math.round((val.getTime() - EPOCH_1899_MS) / 86400000);
    if (serial > 0 && serial < 366) {
      return serial;
    }
    return NaN;
  }
  return parseFloat(val);
}

export function calculateDaysBetween_(startDate, endDate) {
  if (
    !(startDate instanceof Date) ||
    !(endDate instanceof Date) ||
    Number.isNaN(startDate.getTime()) ||
    Number.isNaN(endDate.getTime())
  ) {
    return "";
  }
  const oneDay = 24 * 60 * 60 * 1000;
  return Math.round((endDate.getTime() - startDate.getTime()) / oneDay);
}

export function parseVariableRetainerTag_(cellVal) {
  const raw = String(cellVal === null || cellVal === undefined ? "" : cellVal).trim();
  if (!raw || raw.indexOf("[VarRetainer]") !== 0) return null;
  const rest = raw.slice("[VarRetainer]".length).trim();
  const res = {
    isVariableRetainer: true,
    series: "",
    seriesName: "",
    baseRev: 0,
    baseDc: 0,
    baseDC: 0,
    sendDay: 28,
    end: "",
    overrideRev: false,
    overrideDc: false,
  };
  if (!rest) return res;
  const parts = rest.split("|");
  let startIdx = 0;
  if (parts.length > 0 && parts[0].trim() && parts[0].indexOf(":") === -1) {
    res.series = parts[0].trim();
    res.seriesName = res.series;
    startIdx = 1;
  }
  for (let p = startIdx; p < parts.length; p++) {
    const token = parts[p].trim();
    if (!token) continue;
    const colonIdx = token.indexOf(":");
    if (colonIdx === -1) continue;
    const k = token.slice(0, colonIdx).trim().toLowerCase();
    const v = token.slice(colonIdx + 1).trim();
    if (k === "series") {
      res.series = v;
      res.seriesName = v;
    } else if (k === "baserev") {
      const n = parseFloat(v);
      if (Number.isFinite(n) && n >= 0) res.baseRev = n;
    } else if (k === "basedc") {
      const n = parseFloat(v);
      if (Number.isFinite(n) && n >= 0) {
        res.baseDc = n;
        res.baseDC = n;
      }
    } else if (k === "day" || k === "sendday") {
      const d = parseInt(v, 10);
      if (Number.isFinite(d) && d >= 1 && d <= 31) res.sendDay = d;
    } else if (k === "end") {
      res.end = v;
    } else if (k === "override") {
      const ov = v.toLowerCase();
      if (ov === "both") {
        res.overrideRev = true;
        res.overrideDc = true;
      } else if (ov === "rev") {
        res.overrideRev = true;
      } else if (ov === "dc") {
        res.overrideDc = true;
      }
    } else if (k === "overriderev") {
      res.overrideRev = v === "1" || v.toLowerCase() === "true";
    } else if (k === "overridedc") {
      res.overrideDc = v === "1" || v.toLowerCase() === "true";
    }
  }
  return res;
}

export function isVariableRetainerRow_(row) {
  return Boolean(
    row &&
    row.length > 30 &&
    String(row[30] === null || row[30] === undefined ? "" : row[30])
      .trim()
      .indexOf("[VarRetainer]") === 0
  );
}

export function isFixedScheduleRetainer_(row, typeColIdx) {
  if (!row) return false;
  const idx = typeColIdx !== undefined && typeColIdx !== -1 ? typeColIdx : 35;
  const rawType = String(row[idx] || "").trim().toLowerCase();
  return rawType.includes("retainer") && !isVariableRetainerRow_(row);
}

export function parsePaymentDate_(raw) {
  if (!raw) return null;
  if (raw instanceof Date) return Number.isNaN(raw.getTime()) ? null : raw;
  if (typeof raw === "number" && raw > 20000 && raw < 100000) {
    return new Date(EPOCH_1899_MS + Math.round(raw * 86400000));
  }
  const str = String(raw).trim();
  if (!str) return null;
  const match = str.match(/\/Date\((\d+)/);
  if (match) {
    return new Date(parseInt(match[1], 10));
  }
  if (/^\d{5}(\.\d+)?$/.test(str)) {
    const serial = parseFloat(str);
    if (serial > 20000 && serial < 100000) {
      return new Date(EPOCH_1899_MS + Math.round(serial * 86400000));
    }
  }
  const d = new Date(str);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function parseSplitDateVal_(val) {
  if (val instanceof Date && !Number.isNaN(val.getTime())) return val;
  if (typeof val === "number" && val > 20000 && val < 70000) {
    return new Date(EPOCH_1899_MS + Math.round(val * 86400000));
  }
  if (typeof val === "string" && val.trim() !== "") {
    const d = new Date(val);
    if (!Number.isNaN(d.getTime())) return d;
  }
  return null;
}

function parseA1RangeLocal_(a1Str) {
  const clean = String(a1Str || "").includes("!") ? String(a1Str).split("!").pop().trim() : String(a1Str || "").trim();
  const [startPart, endPart] = clean.split(":");
  const parseCell = (cell) => {
    const m = /^\$?([A-Za-z]+)\$?(\d+)$/.exec(String(cell || "").trim());
    if (!m) return { row1: 1, col1: 1 };
    let col1 = 0;
    for (const ch of m[1].toUpperCase()) col1 = col1 * 26 + (ch.charCodeAt(0) - 64);
    return { row1: parseInt(m[2], 10), col1 };
  };
  const s = parseCell(startPart);
  const e = endPart ? parseCell(endPart) : s;
  return {
    startRow1: Math.min(s.row1, e.row1),
    startCol1: Math.min(s.col1, e.col1),
    numRows: Math.abs(e.row1 - s.row1) + 1,
    numCols: Math.abs(e.col1 - s.col1) + 1,
  };
}

export function computeCalendarSpanMonths_(start, end) {
  if (!(start instanceof Date) || Number.isNaN(start.getTime()) || !(end instanceof Date) || Number.isNaN(end.getTime())) {
    return 1;
  }
  if (end < start || end.getFullYear() >= 2035) return 1;
  const rawSpan = end.getFullYear() * 12 + end.getMonth() - (start.getFullYear() * 12 + start.getMonth()) + 1;
  const daysInEndMonth = new Date(end.getFullYear(), end.getMonth() + 1, 0).getDate();
  if (rawSpan > 1 && end.getDate() <= start.getDate() && end.getDate() < daysInEndMonth) {
    return Math.max(1, rawSpan - 1);
  }
  return Math.max(1, rawSpan);
}

export function computeInclusiveRetainerMonths_(start, end, retainerDurMode) {
  if (!(start instanceof Date) || Number.isNaN(start.getTime()) || !(end instanceof Date) || Number.isNaN(end.getTime())) {
    return 1;
  }
  if (end < start || end.getFullYear() >= 2035) return 1;

  const y1 = start.getFullYear();
  const m1 = start.getMonth();
  const d1 = start.getDate();
  const y2 = end.getFullYear();
  const m2 = end.getMonth();
  const d2 = end.getDate();

  let m = (y2 - y1) * 12 + (m2 - m1);
  if (d2 < d1) m -= 1;

  let d = 0;
  if (d2 >= d1) {
    d = d2 - d1;
  } else {
    const daysInPrevMonth = new Date(y2, m2, 0).getDate();
    const anchorPrev = new Date(Date.UTC(y2, m2 - 1, Math.min(d1, daysInPrevMonth)));
    const endUtc = new Date(Date.UTC(y2, m2, d2));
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

export function calculateRevenueSplit_(amount, mode, start, end, retainerDay, xeroCount = 0, latestRealDate = null) {
  const mid = new Date(start.getTime() + (end.getTime() - start.getTime()) / 2);
  const modeClean = String(mode).trim().toLowerCase();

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
    if (xeroCount === 0) {
      weights = [0.5, 0.5];
      dates = [start, end];
    } else {
      weights = [1];
      dates = [end];
    }
  } else if (modeClean.includes("33-33-33")) {
    if (xeroCount === 0) {
      weights = [1 / 3, 1 / 3, 1 / 3];
      dates = [start, mid, end];
    } else if (xeroCount === 1) {
      weights = [0.5, 0.5];
      dates = [mid, end];
    } else {
      weights = [1];
      dates = [end];
    }
  } else if (modeClean.includes("50-25-25")) {
    if (xeroCount === 0) {
      weights = [0.5, 0.25, 0.25];
      dates = [start, mid, end];
    } else if (xeroCount === 1) {
      weights = [0.5, 0.5];
      dates = [mid, end];
    } else {
      weights = [1];
      dates = [end];
    }
  } else if (modeClean.includes("25-25-50")) {
    if (xeroCount === 0) {
      weights = [0.25, 0.25, 0.5];
      dates = [start, mid, end];
    } else if (xeroCount === 1) {
      weights = [1 / 3, 2 / 3];
      dates = [mid, end];
    } else {
      weights = [1];
      dates = [end];
    }
  } else if (modeClean.includes("25-75")) {
    if (xeroCount === 0) {
      weights = [0.25, 0.75];
      dates = [start, end];
    } else {
      weights = [1];
      dates = [end];
    }
  } else if (modeClean.includes("100 at start")) {
    weights = [1];
    dates = [start];
  } else {
    weights = [1];
    dates = [end];
  }

  const allocations = [];
  for (let i = 0; i < weights.length; i++) {
    allocations.push({ amt: amount * weights[i], date: dates[i] });
  }
  return allocations;
}

export function getDiscrepancySettings_(alertTab, rangeAddr = "A40:B45") {
  const settings = { include: [], exclude: [], ignore: [] };
  if (!alertTab) return settings;
  const p = parseA1RangeLocal_(rangeAddr);
  const values = alertTab.getValues(p.startRow1, p.startCol1, p.numRows, p.numCols);
  values.forEach((row) => {
    const headerName = (row[0] || "").toString().trim().replace(/\s+/g, " ");
    const action = (row[1] || "").toString().toLowerCase().trim();
    if (headerName) {
      if (action === "include") settings.include.push(headerName);
      else if (action === "exclude") settings.exclude.push(headerName);
      else if (action === "ignore") settings.ignore.push(headerName);
    }
  });
  return settings;
}

export function countRowsWithFlags_(data, startRow, colIndexes) {
  let count = 0;
  for (let i = startRow; i < data.length; i++) {
    let hasFlag = false;
    for (const idx of colIndexes) {
      if (data[i]?.[idx] === 1) {
        hasFlag = true;
        break;
      }
    }
    if (hasFlag) count++;
  }
  return count;
}

// ============================================================================
// 2. HEADER MAP UTILITY
// ============================================================================

export function getHeaderMap_(headers) {
  const map = Object.create(null);
  (headers || []).forEach((header, index) => {
    if (header) {
      const normalizedHeader = header.toString().trim().replace(/\s+/g, " ");
      map[normalizedHeader] = index;
    }
  });
  return map;
}

const CLIENT_LEGAL_SUFFIX_RE_ =
  /\b(ltd|limited|inc|incorporated|llp|llc|plc|gmbh|sarl|sas|bv|nv|ab|ag|pty|corp|corporation|company|holdings|holding|group|uk|usa|intl|international)\b/g;
const CLIENT_STOP_WORDS_ = new Set(["the", "a", "an", "and", "of", "for", "with", "at", "by", "in", "on", "to"]);

/**
 * Normalizes a client or job name for matching by stripping punctuation,
 * ampersands, leading articles, and common legal suffixes.
 */
export function normalizeClientMatchText_(raw) {
  const base = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!base) return "";
  const stripped = base
    .replace(CLIENT_LEGAL_SUFFIX_RE_, " ")
    .replace(/\bco$/g, " ")
    .replace(/^(the|a|an)\s+/i, "")
    .replace(/\s+/g, " ")
    .trim();
  return stripped || base;
}

function tokenizeClientMatch_(norm) {
  if (!norm) return [];
  return norm.split(" ").filter((w) => w.length >= 2 && !CLIENT_STOP_WORDS_.has(w));
}

function clientBigramDice_(normA, normB) {
  const s1 = String(normA || "").replace(/\s+/g, "");
  const s2 = String(normB || "").replace(/\s+/g, "");
  if (s1.length < 2 || s2.length < 2) return s1 === s2 && s1.length > 0 ? 1 : 0;
  const map = new Map();
  for (let i = 0; i < s1.length - 1; i++) {
    const bg = s1.slice(i, i + 2);
    map.set(bg, (map.get(bg) || 0) + 1);
  }
  let hits = 0;
  for (let i = 0; i < s2.length - 1; i++) {
    const bg = s2.slice(i, i + 2);
    const count = map.get(bg) || 0;
    if (count > 0) {
      hits++;
      map.set(bg, count - 1);
    }
  }
  return (2 * hits) / (s1.length - 1 + (s2.length - 1));
}

function sharedTokenStemLen_(a, b) {
  const lim = Math.min(a.length, b.length);
  let k = 0;
  while (k < lim && a[k] === b[k]) k++;
  return k;
}

function hasNumericTokenConflict_(normA, normB) {
  const na = String(normA || "").match(/\d+/g) || [];
  const nb = String(normB || "").match(/\d+/g) || [];
  return na.length > 0 && nb.length > 0 && na.join(",") !== nb.join(",");
}

/**
 * Scores how closely an accounting invoice client name matches a Pulse job client name.
 * Returns `{ score, tier, isExact }` where `score > 0` indicates an eligible match.
 */
export function scoreClientMatch_(sourceClientRaw, targetClientRaw) {
  const rawA = String(sourceClientRaw || "").trim().toLowerCase();
  const rawB = String(targetClientRaw || "").trim().toLowerCase();
  if (!rawA || !rawB) return { score: 0, tier: "none", isExact: false };

  // Tier 1: Exact raw match
  if (rawA === rawB) return { score: 100, tier: "exact", isExact: true };

  // Tier 2: Legal-suffix / punctuation / whitespace normalized exact match
  const normA = normalizeClientMatchText_(rawA);
  const normB = normalizeClientMatchText_(rawB);
  if (normA.length >= 2 && normA === normB) {
    return { score: 95, tier: "norm_exact", isExact: true };
  }
  const compactA = normA.replace(/\s+/g, "");
  const compactB = normB.replace(/\s+/g, "");
  if (compactA.length >= 4 && compactA === compactB) {
    return { score: 93, tier: "compact_exact", isExact: true };
  }

  // Tier 3: Substring match (raw preserved verbatim, then normalized without numeric conflict)
  if (rawA.length > 3 && rawB.length > 3 && (rawA.includes(rawB) || rawB.includes(rawA))) {
    const ratio = Math.min(rawA.length, rawB.length) / Math.max(rawA.length, rawB.length);
    return { score: Math.round(80 + 10 * ratio), tier: "substring", isExact: false };
  }
  const numConflict = hasNumericTokenConflict_(normA, normB);
  if (!numConflict && normA.length > 3 && normB.length > 3 && (normA.includes(normB) || normB.includes(normA))) {
    const ratio = Math.min(normA.length, normB.length) / Math.max(normA.length, normB.length);
    return { score: Math.round(80 + 10 * ratio), tier: "norm_substring", isExact: false };
  }

  // Tier 4: Anchored multi-token, shared-stem, and high-bigram similarity
  const tA = tokenizeClientMatch_(normA);
  const tB = tokenizeClientMatch_(normB);
  const d = clientBigramDice_(normA, normB);
  if (tA.length > 0 && tB.length > 0 && !numConflict) {
    const setB = new Set(tB);
    const exactTokens = [];
    const remA = [];
    for (const w of tA) {
      if (setB.has(w)) exactTokens.push(w);
      else remA.push(w);
    }
    const setExact = new Set(exactTokens);
    const remB = tB.filter((w) => !setExact.has(w));

    let stemMatches = 0;
    const usedB = new Set();
    for (const wa of remA) {
      for (let bi = 0; bi < remB.length; bi++) {
        if (usedB.has(bi)) continue;
        const wb = remB[bi];
        const sl = sharedTokenStemLen_(wa, wb);
        if (sl >= 4 && sl >= Math.min(wa.length, wb.length) * 0.5) {
          stemMatches++;
          usedB.add(bi);
          break;
        }
      }
    }

    const firstTokenMatches = tA[0] === tB[0];
    const leadingTwoMatch = firstTokenMatches && tA.length >= 2 && tB.length >= 2 && tA[1] === tB[1];
    const allRemainingMatchedByStem = remA.length === stemMatches && remB.length === stemMatches;

    if (
      firstTokenMatches &&
      exactTokens.length >= 1 &&
      stemMatches >= 1 &&
      allRemainingMatchedByStem &&
      normA.length >= 5 &&
      normB.length >= 5
    ) {
      return { score: 80 + Math.round(8 * d), tier: "exact_plus_stem", isExact: false };
    }
    if (leadingTwoMatch && tA[0].length + tA[1].length >= 5 && (stemMatches >= 1 || d >= 0.5)) {
      return { score: 74 + Math.round(8 * d), tier: "leading_two_tokens", isExact: false };
    }
    if (compactA.length >= 6 && compactB.length >= 6 && d >= 0.82 && compactA.slice(0, 2) === compactB.slice(0, 2)) {
      return { score: Math.round(68 + 10 * d), tier: "high_dice", isExact: false };
    }
  }

  // Tier 5: Legacy first-word fallback
  if (rawA.length > 3 && rawB.length > 3) {
    const cleanSource = rawA.replace(/^(the|a|an)\s+/i, "").split(/[\s-]+/)[0];
    const cleanTarget = rawB.replace(/^(the|a|an)\s+/i, "").split(/[\s-]+/)[0];
    if (cleanSource.length > 3 && cleanSource === cleanTarget) {
      return { score: 60, tier: "first_word", isExact: false };
    }
  }

  return { score: 0, tier: "none", isExact: false };
}

function checkClientMatch_(row, clientIdx, sourceClient) {
  return scoreClientMatch_(sourceClient, row[clientIdx]).score > 0;
}

export function computeJobHintBonus_(invoiceData, row, headerMap, opts = {}) {
  return computeTieredJobHintBonus_(invoiceData, row, headerMap, {
    allowLineDescriptions: opts.allowLineDescriptions !== false,
    normalizeTextFn: normalizeClientMatchText_,
  }).bonus;
}

export function computeSlotDateDiffDays_(sourceDate, slotDateRaw, jobStart, jobEnd) {
  if (!(sourceDate instanceof Date) || Number.isNaN(sourceDate.getTime())) return 9999;
  const slotDate = !isCellEmpty_(slotDateRaw) ? new Date(slotDateRaw) : null;
  if (slotDate && !Number.isNaN(slotDate.getTime())) {
    return Math.abs(Math.round((sourceDate.getTime() - slotDate.getTime()) / 86400000));
  }
  const hasS = jobStart instanceof Date && !Number.isNaN(jobStart.getTime());
  const hasE = jobEnd instanceof Date && !Number.isNaN(jobEnd.getTime());
  if (hasS && hasE) {
    if (sourceDate >= jobStart && sourceDate <= jobEnd) return 0;
    const dS = Math.abs(Math.round((sourceDate.getTime() - jobStart.getTime()) / 86400000));
    const dE = Math.abs(Math.round((sourceDate.getTime() - jobEnd.getTime()) / 86400000));
    return Math.min(dS, dE);
  }
  if (hasS) return Math.abs(Math.round((sourceDate.getTime() - jobStart.getTime()) / 86400000));
  if (hasE) return Math.abs(Math.round((sourceDate.getTime() - jobEnd.getTime()) / 86400000));
  return 9999;
}

/**
 * Ranks eligible slot candidates by client match quality, job hint bonus, slot priority,
 * and date proximity, refusing fuzzy or unhinted multi-job auto-placement when candidates tie closely.
 */
export function selectBestSlotCandidate_(candidates) {
  if (!Array.isArray(candidates) || candidates.length === 0) return null;
  const sorted = [...candidates].sort((a, b) => {
    const exactDiff = (b.isExactClient ? 1 : 0) - (a.isExactClient ? 1 : 0);
    if (exactDiff !== 0) return exactDiff;
    const totalDiff = (b.clientScore + (b.jobHintBonus || 0)) - (a.clientScore + (a.jobHintBonus || 0));
    if (totalDiff !== 0) return totalDiff;
    const clientDiff = b.clientScore - a.clientScore;
    if (clientDiff !== 0) return clientDiff;
    const prioDiff = (b.slotPriority || 0) - (a.slotPriority || 0);
    if (prioDiff !== 0) return prioDiff;
    const dateDiff = (a.dateDiffDays ?? 9999) - (b.dateDiffDays ?? 9999);
    if (dateDiff !== 0) return dateDiff;
    const rowDiff = (a.rowOrder ?? 0) - (b.rowOrder ?? 0);
    if (rowDiff !== 0) return rowDiff;
    return (a.slotOrder ?? 0) - (b.slotOrder ?? 0);
  });

  const best = sorted[0];
  if (!best.isExactClient) {
    const bestTotal = best.clientScore + (best.jobHintBonus || 0);
    const hasAmbiguousClient = sorted.some(
      (c) => c.clientNormKey !== best.clientNormKey && c.clientScore + (c.jobHintBonus || 0) >= bestTotal - 10
    );
    if (hasAmbiguousClient) return null;
  }
  if ((best.jobHintBonus || 0) === 0 && best.parentRowIdx !== undefined) {
    const bestDateDiff = best.dateDiffDays ?? 9999;
    const hasAmbiguousSameClientJob = sorted.some(
      (c) =>
        c.parentRowIdx !== undefined &&
        c.parentRowIdx !== best.parentRowIdx &&
        c.clientNormKey === best.clientNormKey &&
        (c.jobHintBonus || 0) === 0 &&
        c.clientScore === best.clientScore &&
        (c.slotPriority || 0) === (best.slotPriority || 0) &&
        Math.abs((c.dateDiffDays ?? 9999) - bestDateDiff) <= 15
    );
    if (hasAmbiguousSameClientJob) return null;
  }

  return { row: best.row, invSection: best.invSection, matchType: best.matchType };
}

export function checkDateWindow_(sourceDate, targetDate, toleranceMonths) {
  if (Number.isNaN(targetDate.getTime())) return false;
  const monthsDiff =
    (sourceDate.getFullYear() - targetDate.getFullYear()) * 12 + (sourceDate.getMonth() - targetDate.getMonth());
  return Math.abs(monthsDiff) <= toleranceMonths;
}

export function parseShortDdMmmYy_(raw) {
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

export function checkStaleNoteDateGrace_(sourceDate, slotDateObj, noteText, toleranceMonths, originalSendDateYmd = "") {
  return checkStructuredOrNoteDateGrace(
    sourceDate,
    slotDateObj,
    noteText,
    toleranceMonths,
    originalSendDateYmd,
    /Send date of stale unsent invoice changed from\s+(\d{1,2}-[A-Za-z]{3}-\d{2,4})/gi
  );
}

export function checkJobDateWindow_(sourceDate, jobStart, jobEnd, toleranceMonths) {
  if (Number.isNaN(jobStart.getTime()) || Number.isNaN(jobEnd.getTime())) return false;
  const minDate = new Date(jobStart);
  minDate.setMonth(minDate.getMonth() - toleranceMonths);
  minDate.setDate(1);
  const maxDate = new Date(jobEnd);
  maxDate.setMonth(maxDate.getMonth() + toleranceMonths + 1);
  maxDate.setDate(0);
  return sourceDate >= minDate && sourceDate <= maxDate;
}

function findNextEmptySlot_(row, headerMap) {
  let firstAutoSlot = -1;
  let firstManualPlaceholderSlot = -1;
  let firstBlankSlot = -1;
  for (let j = 1; j <= 3; j++) {
    const amtHeader = j === 1 ? "Project invoice 1 / monthly retainer (excl VAT)" : `Project invoice ${j} (excl VAT)`;
    const refHeader = `Inv ${j} ref`;
    const ref = row[headerMap[refHeader]];
    const rawAmt = String(row[headerMap[amtHeader]] || "").replace(/,/g, "");
    const amt = parseFloat(rawAmt) || 0;
    const isAuto = isPlaceholderInvoice_(ref);
    const isOccupied = !isCellEmpty_(ref) && ref !== 0;

    if (isAuto) {
      if (firstAutoSlot === -1) firstAutoSlot = j;
    } else if (!isOccupied && Math.abs(amt) > 0.001) {
      if (firstManualPlaceholderSlot === -1) firstManualPlaceholderSlot = j;
    } else if (!isOccupied) {
      if (firstBlankSlot === -1) firstBlankSlot = j;
    }
  }
  if (firstAutoSlot !== -1) return firstAutoSlot;
  if (firstManualPlaceholderSlot !== -1) return firstManualPlaceholderSlot;
  return firstBlankSlot;
}

function calculateUsedAmount_(row, headerMap, groupRows) {
  let sum = 0;
  const rowsToScan =
    Array.isArray(groupRows) && groupRows.length > 0 ? groupRows.map((g) => g.row) : [row];
  for (let r = 0; r < rowsToScan.length; r++) {
    const scanRow = rowsToScan[r];
    for (let j = 1; j <= 3; j++) {
      const amtHeader = j === 1 ? "Project invoice 1 / monthly retainer (excl VAT)" : `Project invoice ${j} (excl VAT)`;
      const refHeader = `Inv ${j} ref`;
      const ref = scanRow[headerMap[refHeader]];
      const isAuto = isPlaceholderInvoice_(ref);
      const isOccupied = !isCellEmpty_(ref) && ref !== 0;
      if (isOccupied && !isAuto) {
        const rawVal = String(scanRow[headerMap[amtHeader]] || "").replace(/,/g, "");
        const val = parseFloat(rawVal);
        if (!Number.isNaN(val)) sum += val;
      }
    }
  }
  return sum;
}

function checkCapacity_(row, headerMap, newAmount, slotIndex, jobRevenue, groupRows, targetRowIdx, isForeign) {
  let currentUsed = 0;
  const entriesToScan =
    Array.isArray(groupRows) && groupRows.length > 0
      ? groupRows
      : [{ row, rowIdx: targetRowIdx }];

  for (let r = 0; r < entriesToScan.length; r++) {
    const scanRow = entriesToScan[r].row;
    const scanIdx = entriesToScan[r].rowIdx;
    for (let j = 1; j <= 3; j++) {
      const amtHeader = j === 1 ? "Project invoice 1 / monthly retainer (excl VAT)" : `Project invoice ${j} (excl VAT)`;
      const refHeader = `Inv ${j} ref`;
      if (!(scanIdx === targetRowIdx && j === slotIndex)) {
        const ref = scanRow[headerMap[refHeader]];
        const isAuto = isPlaceholderInvoice_(ref);
        const isOccupied = !isCellEmpty_(ref) && ref !== 0;
        if (isOccupied && !isAuto) {
          const rawVal = String(scanRow[headerMap[amtHeader]] || "").replace(/,/g, "");
          const val = parseFloat(rawVal);
          if (!Number.isNaN(val)) currentUsed += Math.round(val * 100);
        }
      }
    }
  }
  const newTotal = currentUsed + Math.round(newAmount);
  const capacityBuffer = isForeign
    ? Math.round(Math.abs(jobRevenue) * 0.1)
    : Math.max(500, Math.round(Math.abs(jobRevenue) * 0.01));
  return newTotal <= Math.round(jobRevenue) + capacityBuffer;
}

import { evaluateLearnedInvoiceClientMatch, buildLearnedAwareClientScorer } from "../utils/matchingLearningEngine.js";
export function findSlotWithTolerance_(
  invoiceData,
  confirmedData,
  headerMap,
  toleranceMonths,
  allowSplitMatch,
  primaryCurrency,
  confirmedTab = null,
  options = {}
) {
  const {
    invoiceMethod = "Whole",
    autoMatchDrafts = DEFAULT_AUTO_MATCH_DRAFTS,
    knownCodesMap = null,
    consolidatedClientsMap = null,
    diagnostics = null,
    learnedBundle = null,
  } = options || {};
  const mClient_ = (r) => { const bm = scoreClientMatch_(sourceClient, r[clientIndex]); if (bm.score > 0 || !learnedBundle?.enabled) return bm; const lc = evaluateLearnedInvoiceClientMatch(learnedBundle, sourceClient, r[clientIndex]); return lc.matched && lc.tier === "confirmed" && (!lc.isUmbrellaCandidate || computeJobHintBonus_(invoiceData, r, headerMap, { allowLineDescriptions: true }) >= 15) ? { score: 85, isExact: false, isLearnedAlias: true } : bm; };

  const clientIndex = headerMap["Client"];
  const sourceClient = invoiceData.client ? invoiceData.client.toString().trim().toLowerCase() : "";

  const cleanSourceAmt = String(invoiceData.totalExclVat).replace(/,/g, "");
  const sourceAmount = Math.round(parseFloat(cleanSourceAmt) * 100);
  const rawRechNum = Number(invoiceData.rechargedAmount) || 0;
  const rechargedPence = rawRechNum > 0.005 ? Math.round(rawRechNum * 100) : 0;
  const feeSourceAmount = rechargedPence > 0 && sourceAmount > rechargedPence ? sourceAmount - rechargedPence : 0;
  const sourceDate = new Date(invoiceData.sentDate);
  if (Number.isNaN(sourceAmount) || Number.isNaN(sourceDate.getTime())) return null;

  const revenueIdx = headerMap["Revenue (Proj total / Ongoing pm) - excl VAT"];
  const startIdx = headerMap["Start date"];
  const endIdx = headerMap["End date"];
  const typeIdx = headerMap["Project / retainer"];

  const invCurrency = invoiceData.currency ? String(invoiceData.currency).trim().toUpperCase() : "";
  const isForeign =
    invCurrency && primaryCurrency && invCurrency !== String(primaryCurrency).trim().toUpperCase();
  const isMatch = (targetVal, sourceVal) => {
    if (isForeign) {
      const diff = Math.abs(targetVal - sourceVal);
      const limit = Math.abs(sourceVal) * 0.1;
      return diff <= limit;
    }
    const limit = Math.max(500, Math.round(Math.abs(sourceVal) * 0.01));
    return Math.abs(targetVal - sourceVal) <= limit;
  };

  const invoiceNoToFind = invoiceData.invoiceNo ? String(invoiceData.invoiceNo).toUpperCase().trim() : "";
  const jobNameIdx = headerMap["Job name"];
  const rechIdx =
    headerMap["Recharged expenses (excl VAT)"] !== undefined ? headerMap["Recharged expenses (excl VAT)"] : 17;

  const resolveJobGroupContext_ = (rowIdx) => {
    const r = confirmedData[rowIdx];
    const effRevRaw = parseFloat(String(r[revenueIdx]).replace(/,/g, "")) || 0;
    const effRechRaw = parseFloat(String(r[rechIdx]).replace(/,/g, "")) || 0;
    let effRev = Math.round(effRevRaw * 100);
    let effRech = Math.round(effRechRaw * 100);
    let effStart = new Date(r[startIdx]);
    let effEnd = new Date(r[endIdx]);
    let effType = typeIdx !== undefined && r[typeIdx] ? String(r[typeIdx]).trim().toLowerCase() : "";
    let parentIdx = rowIdx;

    const thisJobName =
      jobNameIdx !== undefined && r[jobNameIdx] ? String(r[jobNameIdx]).trim().toLowerCase() : "";
    const thisClient = r[clientIndex] ? r[clientIndex].toString().trim().toLowerCase() : sourceClient;

    if (effRev === 0 && effRech === 0 && jobNameIdx !== undefined && thisJobName) {
      for (let p = rowIdx - 1; p >= 1; p--) {
        const pRow = confirmedData[p];
        const pClient = pRow[clientIndex] ? pRow[clientIndex].toString().trim().toLowerCase() : "";
        const pJobName = pRow[jobNameIdx] ? String(pRow[jobNameIdx]).trim().toLowerCase() : "";
        const pRevRaw = parseFloat(String(pRow[revenueIdx]).replace(/,/g, "")) || 0;
        const pRechRaw = parseFloat(String(pRow[rechIdx]).replace(/,/g, "")) || 0;
        const pType = typeIdx !== undefined && pRow[typeIdx] ? String(pRow[typeIdx]).trim().toLowerCase() : "";
        if (pClient !== thisClient || pJobName !== thisJobName) break;
        if (pRevRaw > 0 || pRechRaw > 0) {
          parentIdx = p;
          effRev = Math.round(pRevRaw * 100);
          effRech = Math.round(pRechRaw * 100);
          effStart = new Date(pRow[startIdx]);
          effEnd = new Date(pRow[endIdx]);
          effType = pType;
          break;
        }
      }
    }

    const groupRows = [{ row: confirmedData[parentIdx], rowIdx: parentIdx }];
    let firstUninvoicedChildIdx = -1;
    let firstUninvoicedChildAmt = 0;
    let firstUninvoicedChildFeeAmt = 0;
    let firstUninvoicedChildOffset = -1;
    let firstUninvoicedChildDateRaw = null;
    let childOffset = -1;
    let intervalMonths = 1;

    const parentIsVarRetainer = isVariableRetainerRow_(confirmedData[parentIdx]);
    const isFixedRetainer = effType.includes("retainer") && !parentIsVarRetainer;

    if (!isFixedRetainer && jobNameIdx !== undefined && thisJobName) {
      for (let c = parentIdx + 1; c < confirmedData.length; c++) {
        const cRow = confirmedData[c];
        const cClient = cRow[clientIndex] ? cRow[clientIndex].toString().trim().toLowerCase() : "";
        const cJobName = cRow[jobNameIdx] ? String(cRow[jobNameIdx]).trim().toLowerCase() : "";
        const cRevRaw = parseFloat(String(cRow[revenueIdx]).replace(/,/g, "")) || 0;
        const cRechRaw = parseFloat(String(cRow[rechIdx]).replace(/,/g, "")) || 0;
        const cStart = cRow[startIdx];
        if (cClient !== thisClient || cJobName !== thisJobName) break;
        if (cRevRaw > 0 || cRechRaw > 0 || (cStart && String(cStart).trim() !== "")) break;
        groupRows.push({ row: cRow, rowIdx: c });
      }
    } else if (isFixedRetainer && jobNameIdx !== undefined && thisJobName) {
      const slot1AmtIdx = headerMap["Project invoice 1 / monthly retainer (excl VAT)"];
      const slot1RefIdx = headerMap["Inv 1 ref"];
      const slot1DateIdx = headerMap["Inv 1 SEND date"];
      const childDates = [];
      let firstRealAmt = 0;
      const slotDefsForRet = [
        { amt: slot1AmtIdx, rech: headerMap["Inv 1 of which recharged (excl VAT)"] ?? rechIdx },
        { amt: headerMap["Project invoice 2 / interim (excl VAT)"], rech: headerMap["Inv 2 of which recharged (excl VAT)"] },
        { amt: headerMap["Project invoice 3 / final (excl VAT)"], rech: headerMap["Inv 3 of which recharged (excl VAT)"] },
      ];
      let cIdx = 0;
      for (let c = parentIdx + 1; c < confirmedData.length; c++) {
        const cRow = confirmedData[c];
        const cClient = cRow[clientIndex] ? cRow[clientIndex].toString().trim().toLowerCase() : "";
        const cJobName = cRow[jobNameIdx] ? String(cRow[jobNameIdx]).trim().toLowerCase() : "";
        const cRevRaw = parseFloat(String(cRow[revenueIdx]).replace(/,/g, "")) || 0;
        const cRechRaw = parseFloat(String(cRow[rechIdx]).replace(/,/g, "")) || 0;
        const cStart = cRow[startIdx];
        if (cClient !== thisClient || cJobName !== thisJobName) break;
        if (cRevRaw > 0 || cRechRaw > 0 || (cStart && String(cStart).trim() !== "")) break;

        if (c === rowIdx) childOffset = cIdx;
        const cDateRaw = slot1DateIdx !== undefined ? cRow[slot1DateIdx] : null;
        if (!isCellEmpty_(cDateRaw) && !Number.isNaN(new Date(cDateRaw).getTime())) {
          childDates.push(new Date(cDateRaw));
        }
        if (firstRealAmt <= 0) {
          let rowPosNet = 0;
          for (const sd of slotDefsForRet) {
            if (sd.amt === undefined) continue;
            const amtK = parseFloat(String(cRow[sd.amt] || "").replace(/[^0-9.-]/g, "")) || 0;
            const rechK = sd.rech !== undefined ? (parseFloat(String(cRow[sd.rech] || "").replace(/[^0-9.-]/g, "")) || 0) : 0;
            const netK = amtK - rechK;
            if (netK > 0) rowPosNet += netK;
          }
          if (rowPosNet > 0) firstRealAmt = rowPosNet;
        }

        if (firstUninvoicedChildIdx === -1 && slot1AmtIdx !== undefined && slot1RefIdx !== undefined) {
          const cAmtRaw = String(cRow[slot1AmtIdx] || "").replace(/,/g, "");
          const cAmt = Math.round(parseFloat(cAmtRaw) * 100);
          const s1RechIdx = getSlotRechargedColIdx_(headerMap, 1);
          const cRechRaw = s1RechIdx !== undefined ? String(cRow[s1RechIdx] || "").replace(/,/g, "") : "";
          const cRech = Math.round((parseFloat(cRechRaw) || 0) * 100);
          const cRef = cRow[slot1RefIdx];
          const cOccupied = !isCellEmpty_(cRef) && cRef !== 0 && !isPlaceholderInvoice_(cRef);
          if (!cOccupied && !Number.isNaN(cAmt) && cAmt > 0) {
            firstUninvoicedChildIdx = c;
            firstUninvoicedChildAmt = cAmt;
            firstUninvoicedChildFeeAmt = Math.max(0, cAmt - cRech);
            firstUninvoicedChildOffset = cIdx;
            firstUninvoicedChildDateRaw = cDateRaw;
          }
        }
        cIdx++;
      }
      const effMonthlyFee = parseFloat(String(confirmedData[parentIdx][revenueIdx] || "").replace(/[^0-9.-]/g, "")) || 0;
      const effTypeLower = String(effType || "").toLowerCase();
      if (effTypeLower.includes("quarter")) intervalMonths = 3;
      else if (effTypeLower.includes("semi-annual") || effTypeLower.includes("semiannual") || effTypeLower.includes("half"))
        intervalMonths = 6;
      else if (effTypeLower.includes("annual") || effTypeLower.includes("year")) intervalMonths = 12;
      else if (effTypeLower.includes("bi-month") || effTypeLower.includes("bimonth")) intervalMonths = 2;
      else if (
        effMonthlyFee > 0 &&
        firstRealAmt > 0 &&
        (childDates.length < 2 || firstRealAmt / effMonthlyFee >= 2.85)
      ) {
        const multiples = [2, 3, 6, 12];
        for (let mi = 0; mi < multiples.length; mi++) {
          if (Math.abs(firstRealAmt / effMonthlyFee - multiples[mi]) <= 0.15) {
            intervalMonths = multiples[mi];
            break;
          }
        }
      }
      if (intervalMonths === 1 && childDates.length >= 2) {
        const sortedD = childDates.slice().sort((a, b) => a.getTime() - b.getTime());
        const d1 = sortedD[sortedD.length - 2];
        const d2 = sortedD[sortedD.length - 1];
        const calDiff = d2.getFullYear() * 12 + d2.getMonth() - (d1.getFullYear() * 12 + d1.getMonth());
        if (calDiff > 0) intervalMonths = calDiff;
      }
    }

    const firstUninvoicedChildYmVal = resolveFirstUninvoicedChildYmVal({
      isFixedRetainer,
      firstUninvoicedChildIdx,
      headerMap,
      confirmedTab,
      firstUninvoicedChildDateRaw,
      effStart,
      firstUninvoicedChildOffset,
      intervalMonths,
    });

    return {
      parentIdx,
      effectiveJobRev: effRev + effRech,
      effectiveFeeRev: effRev,
      effectiveJobStart: effStart,
      effectiveJobEnd: effEnd,
      isRetainer: isFixedRetainer,
      isVariableRetainer: parentIsVarRetainer,
      groupRows,
      firstUninvoicedChildIdx,
      firstUninvoicedChildAmt,
      firstUninvoicedChildFeeAmt,
      firstUninvoicedChildYmVal,
      childOffset,
      intervalMonths,
    };
  };

  // Pre-pass duplicate guard
  if (invoiceNoToFind) {
    for (let i = 1; i < confirmedData.length; i++) {
      const row = confirmedData[i];
      if (!checkClientMatch_(row, clientIndex, sourceClient)) continue;
      for (let j = 1; j <= 3; j++) {
        const refHeader = `Inv ${j} ref`;
        const existingRef = String(row[headerMap[refHeader]] || "").toUpperCase().trim();
        if (existingRef === invoiceNoToFind) {
          return { row: i + 1, invSection: j, matchType: "Existing" };
        }
      }
    }
  }

  // Draft safeguard early exit when autoMatchDrafts === "No"
  if (
    evaluateDraftMatchPolicy_({
      invoiceData,
      autoMatchDrafts,
      candidate: { matchType: "Full", isExactClient: true, amountDiffPence: 0, jobHintBonus: 25, slotPriority: 3 },
    }).reason === "draft_disabled"
  ) {
    return null;
  }

  const knownCodes =
    knownCodesMap instanceof Map ? knownCodesMap : collectKnownProjectCodes_(confirmedData, headerMap);
  const consolidatedMap =
    consolidatedClientsMap instanceof Map
      ? consolidatedClientsMap
      : buildConsolidatedClientsMap_(
          confirmedData,
          headerMap,
          normalizeClientMatchText_,
          isPlaceholderInvoice_,
          normalizeInvoiceRef
        );

  const guardContext = {
    confirmedTab,
    sourceDate,
    toleranceMonths,
    isCellEmptyFn: isCellEmpty_,
    isPlaceholderInvoiceFn: isPlaceholderInvoice_,
    checkJobDateWindowFn: checkJobDateWindow_,
    checkDateWindowFn: checkDateWindow_,
    checkStaleNoteDateGraceFn: checkStaleNoteDateGrace_,
    calculateUsedAmountFn: calculateUsedAmount_,
  };
  const learnedClientScorer_ = learnedBundle?.enabled ? buildLearnedAwareClientScorer(scoreClientMatch_, learnedBundle, { minTier: "confirmed" }) : scoreClientMatch_;
  const checkCandidateBlocked_ = (clientNormKey, candidateRow, ctx, rowIdx) =>
    isCandidateBlockedByGuards_({
      invoiceData, confirmedData, headerMap, knownCodesMap: knownCodes,
      consolidatedInfo: consolidatedMap.get(clientNormKey), invoiceMethod, candidateRow, ctx, rowIdx,
      sourceAmountPence: sourceAmount, scoreClientMatchFn: learnedClientScorer_,
      normalizeTextFn: normalizeClientMatchText_, diagnostics, guardContext,
    });

  // Invoice-level multi-job line guard (Whole mode only)
  const invLineGuard = evaluateMultiJobLineGuard_({
    invoiceData, confirmedData, headerMap, knownCodesMap: knownCodes, invoiceMethod,
    sourceAmountPence: sourceAmount, scoreClientMatchFn: learnedClientScorer_, normalizeTextFn: normalizeClientMatchText_,
  });
  if (invLineGuard.blocked) {
    if (diagnostics && typeof diagnostics === "object") {
      diagnostics.invoiceGuardBlocked = true;
      diagnostics.invoiceGuardReason = invLineGuard.reason || "";
    }
    return null;
  }

  // Pass 1 search (rank across all eligible rows rather than first-row-wins)
  const pass1Candidates = [];
  for (let i = 1; i < confirmedData.length; i++) {
    const row = confirmedData[i];
    const clientMatch = mClient_(row);
    if (clientMatch.score <= 0) continue;
    const clientNormKey = normalizeClientMatchText_(row[clientIndex]);
    const ctx = resolveJobGroupContext_(i);
    const parentRow = confirmedData[ctx.parentIdx] || row;

    if (checkCandidateBlocked_(clientNormKey, parentRow, ctx, i)) continue;

    const jobHintBonus = computeJobHintBonus_(invoiceData, parentRow, headerMap, { allowLineDescriptions: true });
    const { effectiveJobRev, effectiveJobStart, effectiveJobEnd, isRetainer, groupRows } = ctx;

    for (const checkAutoPass of [false, true]) {
      for (let j = 1; j <= 3; j++) {
        const amountHeader =
          j === 1 ? "Project invoice 1 / monthly retainer (excl VAT)" : `Project invoice ${j} (excl VAT)`;
        const refHeader = `Inv ${j} ref`;
        const dateHeader = `Inv ${j} SEND date`;
        const targetAmountRaw = String(row[headerMap[amountHeader]] || "").replace(/,/g, "");
        const targetAmount = Math.round(parseFloat(targetAmountRaw) * 100);
        const targetRef = row[headerMap[refHeader]];
        const targetDateRaw = row[headerMap[dateHeader]];

        const isOccupied = !isCellEmpty_(targetRef) && targetRef !== 0;
        const isAutoPlaceholder = isPlaceholderInvoice_(targetRef);

        if (isOccupied && !isAutoPlaceholder) continue;
        if (checkAutoPass !== isAutoPlaceholder) continue;

        if (!Number.isNaN(targetAmount) && targetAmount !== 0) {
          if (isMatch(targetAmount, sourceAmount)) {
            if (isRetainer && j === 1 && ctx.firstUninvoicedChildIdx !== -1 && i > ctx.firstUninvoicedChildIdx) {
              if (
                isMatch(ctx.firstUninvoicedChildAmt, targetAmount) ||
                shouldBlockRetainerPeriodLeapfrog({
                  sourceDate,
                  firstYmVal: ctx.firstUninvoicedChildYmVal,
                  confirmedTab,
                  rowIdx: i,
                  targetDateRaw,
                  effectiveJobStart,
                  childOffset: ctx.childOffset,
                  intervalMonths: ctx.intervalMonths,
                })
              ) {
                continue;
              }
            }
            if (effectiveJobRev > 0) {
              const effCapRev = isRetainer && targetAmount > effectiveJobRev ? targetAmount : effectiveJobRev;
              if (!checkCapacity_(row, headerMap, sourceAmount, j, effCapRev, groupRows, i, isForeign)) continue;
            }
            const slotHasDate = !isCellEmpty_(targetDateRaw) && !Number.isNaN(new Date(targetDateRaw).getTime());
            const isFirstBlankRetainerChild = isRetainer && j === 1 && i === ctx.firstUninvoicedChildIdx;
            const checkRetainerFirstSlotWindow = (slotDate) => {
              if (!isFirstBlankRetainerChild || Number.isNaN(slotDate.getTime())) return false;
              const sourceYm = sourceDate.getFullYear() * 12 + sourceDate.getMonth();
              const targetYm = slotDate.getFullYear() * 12 + slotDate.getMonth();
              const truePeriodYm =
                !Number.isNaN(effectiveJobStart.getTime()) && ctx.childOffset >= 0
                  ? effectiveJobStart.getFullYear() * 12 +
                  effectiveJobStart.getMonth() +
                  ctx.childOffset * ctx.intervalMonths
                  : targetYm;
              const minAllowedYm = Math.min(targetYm, truePeriodYm) - toleranceMonths;
              const maxAllowedYm = targetYm + Math.max(1, toleranceMonths);
              return sourceYm >= minAllowedYm && sourceYm <= maxAllowedYm;
            };

            const getSlotDateNote = () =>
              confirmedTab && headerMap[dateHeader] !== undefined
                ? confirmedTab.getNote(i + 1, headerMap[dateHeader] + 1) || ""
                : "";
            const getSlotOriginalSendDate = () =>
              confirmedTab && headerMap[dateHeader] !== undefined && typeof confirmedTab.getOriginalSendDate === "function"
                ? confirmedTab.getOriginalSendDate(i + 1, headerMap[dateHeader] + 1) || ""
                : "";

            let slotMatched = false;
            if (isAutoPlaceholder) {
              const jobWindowOk = (!isRetainer || !slotHasDate) && checkJobDateWindow_(sourceDate, effectiveJobStart, effectiveJobEnd, toleranceMonths);
              const slotDateObj = slotHasDate ? new Date(targetDateRaw) : null;
              const slotWindowOk =
                slotHasDate &&
                (checkDateWindow_(sourceDate, slotDateObj, toleranceMonths) ||
                  checkRetainerFirstSlotWindow(slotDateObj) ||
                  checkStaleNoteDateGrace_(sourceDate, slotDateObj, getSlotDateNote(), toleranceMonths, getSlotOriginalSendDate()));
              if (jobWindowOk || slotWindowOk) slotMatched = true;
            } else if (slotHasDate) {
              const slotDateObj = new Date(targetDateRaw);
              if (
                checkDateWindow_(sourceDate, slotDateObj, toleranceMonths) ||
                checkRetainerFirstSlotWindow(slotDateObj) ||
                checkStaleNoteDateGrace_(sourceDate, slotDateObj, getSlotDateNote(), toleranceMonths, getSlotOriginalSendDate())
              ) {
                slotMatched = true;
              }
            } else {
              if (checkJobDateWindow_(sourceDate, effectiveJobStart, effectiveJobEnd, toleranceMonths)) {
                slotMatched = true;
              }
            }

            if (slotMatched) {
              const candidate = {
                row: i + 1,
                invSection: j,
                matchType: "Full",
                clientScore: clientMatch.score,
                isExactClient: clientMatch.isExact,
              isLearnedClientAlias: Boolean(clientMatch.isLearnedAlias),
                clientNormKey,
                jobHintBonus,
                slotPriority: isAutoPlaceholder ? 2 : 3,
                parentRowIdx: ctx.parentIdx,
                dateDiffDays: computeSlotDateDiffDays_(sourceDate, targetDateRaw, effectiveJobStart, effectiveJobEnd),
                amountDiffPence: Math.abs(targetAmount - sourceAmount),
                rowOrder: i,
                slotOrder: j,
              };
              if (evaluateDraftMatchPolicy_({ invoiceData, autoMatchDrafts, candidate }).allowed) {
                pass1Candidates.push(candidate);
              }
            }
          }
        }
      }
    }

    if (!isRetainer) {
      const emptySlot = findNextEmptySlot_(row, headerMap);
      if (emptySlot !== -1 && effectiveJobRev > 0) {
        if (!checkCapacity_(row, headerMap, sourceAmount, emptySlot, effectiveJobRev, groupRows, i, isForeign)) {
          continue;
        }
        const usedAmt = Math.round(calculateUsedAmount_(row, headerMap, groupRows) * 100);
        const remaining = effectiveJobRev - usedAmt;
        const matchesRev = isMatch(effectiveJobRev, sourceAmount);
        const matchesRem = isMatch(remaining, sourceAmount);
        if (matchesRev || matchesRem) {
          if (checkJobDateWindow_(sourceDate, effectiveJobStart, effectiveJobEnd, toleranceMonths)) {
            const emptyDateHeader = `Inv ${emptySlot} SEND date`;
            const amountDiffPence = Math.min(
              matchesRev ? Math.abs(effectiveJobRev - sourceAmount) : Infinity,
              matchesRem ? Math.abs(remaining - sourceAmount) : Infinity
            );
            const candidate = {
              row: i + 1,
              invSection: emptySlot,
              matchType: "Full",
              clientScore: clientMatch.score,
              isExactClient: clientMatch.isExact,
              isLearnedClientAlias: Boolean(clientMatch.isLearnedAlias),
              clientNormKey,
              jobHintBonus,
              slotPriority: 1,
              parentRowIdx: ctx.parentIdx,
              dateDiffDays: computeSlotDateDiffDays_(
                sourceDate,
                row[headerMap[emptyDateHeader]],
                effectiveJobStart,
                effectiveJobEnd
              ),
              amountDiffPence,
              rowOrder: i,
              slotOrder: emptySlot,
            };
            if (evaluateDraftMatchPolicy_({ invoiceData, autoMatchDrafts, candidate }).allowed) {
              pass1Candidates.push(candidate);
            }
          }
        }
      }
    }
  }

  const bestPass1 = selectBestSlotCandidate_(pass1Candidates);
  if (bestPass1) return bestPass1;

  if (rechargedPence > 0 && feeSourceAmount > 0) {
    const bestRechargedFee = findRechargedFeeSlot_({ invoiceData, confirmedData, headerMap, toleranceMonths, confirmedTab, autoMatchDrafts, sourceClient, feeSourceAmount, sourceDate, isForeign, isMatch, resolveJobGroupContext_, checkCandidateBlocked_, computeJobHintBonus_, computeSlotDateDiffDays_, findNextEmptySlot_, checkDateWindow_, checkJobDateWindow_, checkStaleNoteDateGrace_, isCellEmpty_, isPlaceholderInvoice_, normalizeClientMatchText_, scoreClientMatch_: learnedClientScorer_, selectBestSlotCandidate_ });
    if (bestRechargedFee) return bestRechargedFee;
  }

  // Pass 1B: Credit-Adjusted Retainer Auto-match (positive retainer fee line(s) + negative credit line(s))
  const creditAdjustedMatch = findCreditAdjustedRetainerSlot_({
    invoiceData,
    confirmedData,
    headerMap,
    toleranceMonths,
    confirmedTab,
    autoMatchDrafts,
    invoiceMethod,
    knownCodesMap: knownCodes,
    consolidatedClientsMap: consolidatedMap,
    sourceClient,
    sourceAmount,
    sourceDate,
    isForeign,
    isMatch,
    resolveJobGroupContext_,
    checkCapacity_,
    checkDateWindow_,
    checkJobDateWindow_,
    checkStaleNoteDateGrace_,
    computeJobHintBonus_,
    computeSlotDateDiffDays_,
    isCellEmpty_,
    isPlaceholderInvoice_,
    normalizeClientMatchText_,
    parseVariableRetainerTag_,
    scoreClientMatch_: learnedClientScorer_,
    selectBestSlotCandidate_,
  });
  if (creditAdjustedMatch) return creditAdjustedMatch;

  // Pass 1C: Variable Retainer Auto-match
  if (sourceAmount > 0 && !isForeign) {
    const varCandidates = [];
    let competingOpenJobsCount = 0;
    const invLineTexts = Array.isArray(invoiceData.lineItems)
      ? invoiceData.lineItems.map((li) => String(li?.description ?? li?.d ?? "").trim()).filter(Boolean)
      : [];
    const invDescLower = [String(invoiceData.job || "").trim(), ...invLineTexts]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    const invRefLower = String(invoiceData.invoiceNo || "").trim().toLowerCase();
    const codeIdx = headerMap["Project code"];
    const ref1HeaderIdx = headerMap["Inv 1 ref"];

    for (let i = 1; i < confirmedData.length; i++) {
      const row = confirmedData[i];
      const clientMatch = mClient_(row);
      if (clientMatch.score <= 0) continue;
      const ctx = resolveJobGroupContext_(i);
      if (ctx.parentIdx !== i) continue;
      if (Number.isNaN(ctx.effectiveJobStart.getTime()) || Number.isNaN(ctx.effectiveJobEnd.getTime())) continue;
      if (!checkJobDateWindow_(sourceDate, ctx.effectiveJobStart, ctx.effectiveJobEnd, toleranceMonths)) continue;

      if (ctx.isVariableRetainer) {
        const clientNormKey = normalizeClientMatchText_(row[clientIndex]);
        if (checkCandidateBlocked_(clientNormKey, row, ctx, i)) continue;
        const s1Ref = ref1HeaderIdx !== undefined ? row[ref1HeaderIdx] : null;
        const s1Occupied = !isCellEmpty_(s1Ref) && s1Ref !== 0 && !isPlaceholderInvoice_(s1Ref);
        if (!s1Occupied) {
          const meta = parseVariableRetainerTag_(row[30]);
          const seriesLower = meta && meta.series ? String(meta.series).trim().toLowerCase() : "";
          const projCodeLower =
            codeIdx !== undefined && row[codeIdx] ? String(row[codeIdx]).trim().toLowerCase() : "";
          const explicitTextMatch =
            (seriesLower.length >= 3 && (invDescLower.includes(seriesLower) || invRefLower.includes(seriesLower))) ||
            (projCodeLower.length >= 2 && (invDescLower.includes(projCodeLower) || invRefLower.includes(projCodeLower)));
          varCandidates.push({ rowIdx: i, explicitTextMatch, isExactClient: clientMatch.isExact });
        }
      } else if (ctx.isRetainer) {
        if (ctx.firstUninvoicedChildIdx !== -1) competingOpenJobsCount++;
      } else {
        const usedAmt = Math.round(calculateUsedAmount_(row, headerMap, ctx.groupRows) * 100);
        if (ctx.effectiveJobRev - usedAmt > 500) competingOpenJobsCount++;
      }
    }

    const explicitMatches = varCandidates.filter((c) => c.explicitTextMatch);
    let chosenVar = null;
    if (explicitMatches.length === 1) chosenVar = explicitMatches[0];
    else if (varCandidates.length === 1 && competingOpenJobsCount === 0) chosenVar = varCandidates[0];

    if (
      chosenVar &&
      evaluateDraftMatchPolicy_({
        invoiceData,
        autoMatchDrafts,
        candidate: {
          matchType: "VariableRetainerAuto",
          isExactClient: chosenVar.isExactClient,
          amountDiffPence: 0,
          jobHintBonus: chosenVar.explicitTextMatch ? 25 : 0,
          slotPriority: 2,
        },
      }).allowed
    ) {
      const varTargetFeePence = rechargedPence > 0 && feeSourceAmount > 0 ? feeSourceAmount : sourceAmount;
      return {
        row: chosenVar.rowIdx + 1,
        invSection: 1,
        matchType: "VariableRetainerAuto",
        updateRevenueTo: Math.round((varTargetFeePence / 100) * 100) / 100,
        ...(rechargedPence > 0 && feeSourceAmount > 0 ? { matchedExclRecharged: true } : {}),
      };
    }
  }

  // Pass 2: Split Match Search (ranked with ambiguity guard)
  if (String(allowSplitMatch).trim().toLowerCase() === "yes") {
    const pass2Candidates = [];
    for (let i = 1; i < confirmedData.length; i++) {
      const row = confirmedData[i];
      const clientMatch = mClient_(row);
      if (clientMatch.score <= 0) continue;
      const ctx = resolveJobGroupContext_(i);
      if (ctx.isRetainer) continue;

      const emptySlot = findNextEmptySlot_(row, headerMap);
      if (emptySlot === -1) continue;

      const { effectiveJobRev: jobRev, effectiveJobStart: jobStart, effectiveJobEnd: jobEnd, groupRows } = ctx;
      if (jobRev === 0) continue;
      if (!checkCapacity_(row, headerMap, sourceAmount, emptySlot, jobRev, groupRows, i, isForeign)) continue;

      const usedAmt = Math.round(calculateUsedAmount_(row, headerMap, groupRows) * 100);
      const remaining = jobRev - usedAmt;
      if (!checkJobDateWindow_(sourceDate, jobStart, jobEnd, toleranceMonths)) continue;

      const clientNormKey = normalizeClientMatchText_(row[clientIndex]);
      const parentRow = confirmedData[ctx.parentIdx] || row;

      if (checkCandidateBlocked_(clientNormKey, parentRow, ctx, i)) continue;

      const jobHintBonus = computeJobHintBonus_(invoiceData, parentRow, headerMap, { allowLineDescriptions: true });
      const slotDateHeader = `Inv ${emptySlot} SEND date`;
      const dateDiffDays = computeSlotDateDiffDays_(sourceDate, row[headerMap[slotDateHeader]], jobStart, jobEnd);

      const fractionSpecs = [
        { type: "Half", ratio: 0.5, slotPriority: 3 },
        { type: "Third", ratio: 1 / 3, slotPriority: 2 },
        { type: "Quarter", ratio: 0.25, slotPriority: 1 },
        { type: "ThreeQuarter", ratio: 0.75, slotPriority: 1 },
      ];

      for (const spec of fractionSpecs) {
        const revMatch = isMatch(jobRev * spec.ratio, sourceAmount);
        const remMatch = isMatch(remaining * spec.ratio, sourceAmount);
        if (revMatch || remMatch) {
          const amountDiffPence = Math.min(
            revMatch ? Math.abs(Math.round(jobRev * spec.ratio) - sourceAmount) : Infinity,
            remMatch ? Math.abs(Math.round(remaining * spec.ratio) - sourceAmount) : Infinity
          );
          const candidate = {
            row: i + 1,
            invSection: emptySlot,
            matchType: spec.type,
            clientScore: clientMatch.score,
            isExactClient: clientMatch.isExact,
            ...(clientMatch.isLearnedAlias ? { isLearnedClientAlias: true } : {}),
            clientNormKey,
            jobHintBonus,
            slotPriority: spec.slotPriority,
            parentRowIdx: ctx.parentIdx,
            dateDiffDays,
            amountDiffPence,
            rowOrder: i,
            slotOrder: emptySlot,
          };
          if (evaluateDraftMatchPolicy_({ invoiceData, autoMatchDrafts, candidate }).allowed) {
            pass2Candidates.push(candidate);
          }
          break;
        }
      }
    }
    const bestPass2 = selectBestSlotCandidate_(pass2Candidates);
    if (bestPass2) return bestPass2;

    if (rechargedPence > 0 && feeSourceAmount > 0) {
      const bestPass2Rech = findRechargedFeeSplitSlot_({
        invoiceData, confirmedData, headerMap, toleranceMonths, autoMatchDrafts,
        sourceClient, feeSourceAmount, sourceDate, isForeign, isMatch,
        resolveJobGroupContext_, checkCandidateBlocked_, computeJobHintBonus_,
        computeSlotDateDiffDays_, findNextEmptySlot_, checkJobDateWindow_,
        normalizeClientMatchText_, scoreClientMatch_: learnedClientScorer_, selectBestSlotCandidate_,
      });
      if (bestPass2Rech) return bestPass2Rech;
    }
  }

  return null;
}

const SHEET_ERR_TOKEN_RE_ = /^#(REF!|ERROR!|NAME\?|VALUE!|N\/A|NUM!|DIV\/0!|NULL!)(?:\b|\s|\(|$)/i;

export function isSheetErrorToken_(v) {
  return typeof v === "string" && SHEET_ERR_TOKEN_RE_.test(v.trim());
}

// ============================================================================
// 7. ROLLING LOG & INVCOMP EVALUATION HELPERS
// ============================================================================

export function computeUpdatedRollingLog_(rawHistory, count, isSuccess, runMsg, nowMs = Date.now()) {
  const dayMillis = 24 * 60 * 60 * 1000;
  const weekMillis = 7 * dayMillis;
  const weekCutoff = nowMs - weekMillis;
  const dayCutoff = nowMs - dayMillis;

  let history = [];
  try {
    if (rawHistory && rawHistory !== "") {
      const parsed = JSON.parse(rawHistory);
      if (Array.isArray(parsed)) history = parsed;
    }
  } catch {
    history = [];
  }

  let cleanCount = 0;
  if (typeof count === "number") cleanCount = count;
  else if (typeof count === "object" && count !== null && count.count !== undefined) cleanCount = Number(count.count) || 0;

  history.push({ ts: nowMs, c: cleanCount, s: isSuccess, m: String(runMsg) });
  history = history.filter((entry) => entry.ts > weekCutoff);

  let totalDayUpdates = 0;
  let totalWeekUpdates = 0;
  let totalFailures = 0;
  let lastError = "";

  for (const entry of history) {
    let val = entry.c;
    if (typeof val === "object" && val !== null) val = val.count ? Number(val.count) : 0;
    if (Number.isNaN(val)) val = 0;
    totalWeekUpdates += Number(val) || 0;
    if (entry.ts > dayCutoff) {
      totalDayUpdates += Number(val) || 0;
      if (!entry.s) {
        totalFailures++;
        lastError = entry.m;
      }
    }
  }

  let summary = `L: ${cleanCount} D: ${totalDayUpdates} W: ${totalWeekUpdates}`;
  if (totalFailures > 0) {
    summary += ` | ${totalFailures} Failures`;
    if (lastError) summary += ` (Last: ${lastError.substring(0, 10)}...)`;
  } else if (runMsg && runMsg !== "Run OK") {
    summary += runMsg.startsWith(" |") ? runMsg : ` | ${runMsg}`;
  } else {
    summary += " | OK";
  }

  return { historyJson: JSON.stringify(history), summary };
}

// ============================================================================
// 8. PURE-ENTITY INVOICE ORCHESTRATOR DISPATCHERS (STAGE 4C-1)
// ============================================================================

export async function pushMatchedInvoicesToConfirmedDirect(
  ctx,
  { sheets = null, dryRun = false, nowDate = new Date(), repoOverride = null } = {}
) {
  const { runPurePushInvDetailsDirect } = await import("./automators/pureInvoiceAutomatorService.js");
  return runPurePushInvDetailsDirect(ctx, { sheets, dryRun, nowDate, repoOverride });
}

export async function processPartPaidInvoicesDirect(
  ctx,
  { sheets = null, dryRun = false, nowDate = new Date(), repoOverride = null } = {}
) {
  const { runPureUpdatePartPaidInvoicesDirect } = await import("./automators/pureInvoiceAutomatorService.js");
  return runPureUpdatePartPaidInvoicesDirect(ctx, { sheets, dryRun, nowDate, repoOverride });
}

export async function updateStaleUnsentInvoicesDirect(
  ctx,
  { sheets = null, dryRun = false, nowDate = new Date(), repoOverride = null } = {}
) {
  const { runPureRollForwardUnsentStaleInvoicesDirect } = await import("./automators/pureInvoiceAutomatorService.js");
  return runPureRollForwardUnsentStaleInvoicesDirect(ctx, { sheets, dryRun, nowDate, repoOverride });
}

export async function updateOverdueInvoicesInConfirmedDirect(
  ctx,
  { sheets = null, dryRun = false, nowDate = new Date(), repoOverride = null } = {}
) {
  const { runPureRollForwardOverdueInvoicesDirect } = await import("./automators/pureInvoiceAutomatorService.js");
  return runPureRollForwardOverdueInvoicesDirect(ctx, { sheets, dryRun, nowDate, repoOverride });
}

export async function runRetainerInvoiceFixDirect(
  ctx,
  { sheets = null, dryRun = false, nowDate = new Date(), repoOverride = null } = {}
) {
  const { runPureRetainerAuditDirect } = await import("./automators/pureInvoiceAutomatorService.js");
  return runPureRetainerAuditDirect(ctx, { sheets, dryRun, nowDate, repoOverride });
}

export async function runManualInvoiceGapScanDirect(
  ctx,
  { sheets = null, dryRun = false, nowDate = new Date(), repoOverride = null } = {}
) {
  const { runPureAuditInvoiceGapsDirect } = await import("./automators/pureInvoiceAutomatorService.js");
  return runPureAuditInvoiceGapsDirect(ctx, { sheets, dryRun, nowDate, repoOverride });
}

export async function runNativeInvoiceSequenceDirect(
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
  const { runPureInvoiceSequenceDirect } = await import("./automators/pureInvoiceAutomatorService.js");
  return runPureInvoiceSequenceDirect(ctx, {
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
