/**
 * ============================================================================
 * PULSE NATIVE CRM DATA SANITIZER & CLOSED-MONTH GUARD
 * ============================================================================
 * Server-only deterministic validation, auto-correction, sticky persistence,
 * and Confirmed closed-month protection for CRM ingestion (`CRMList` / `CRMComp`
 * and `runNativeCrmSequenceDirect`).
 *
 * Security invariants (`AGENTS.md` Rule 15):
 *   - Strictly server-only (`typeof window !== "undefined"` throws).
 *   - Guards all dynamic object lookups against prototype pollution.
 *   - Never chains `.catch()` on a Supabase `PostgrestFilterBuilder`.
 * ============================================================================
 */

import crypto from "crypto";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/crmDataSanitizer.js must never run in browser code.");
}

export const CRM_CORRECTIONS_PROP_KEY = "CRM_ILLEGAL_DATA_CORRECTIONS_JSON";
export const CRM_OVERRIDES_PROP_KEY = "CRM_ILLEGAL_DATA_OVERRIDES_JSON";

export const NO_END_DATE_SERIAL = 55153; // 31-Dec-2050
const MS_PER_DAY = 86400000;
const EPOCH_OFFSET_DAYS = 25569;
const MIN_PLAUSIBLE_YEAR = 2000;
const MAX_PLAUSIBLE_YEAR = 2045;
const MAX_ACTIVE_CORRECTIONS = 200;
const MAX_STORED_OVERRIDES = 250;

const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MONTHS_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MONTHS_FULL = [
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
const MONTHLY_36_BAND_COLS = Object.freeze([
  6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17,
  21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32,
  36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47,
]);

// ============================================================================
// 1. PURE UTC EXCEL SERIAL DATE HELPERS
// ============================================================================

export function daysInMonthUtc(year, month1) {
  return new Date(Date.UTC(year, month1, 0)).getUTCDate();
}

export function ymdToSerialUtc(year, month1, day) {
  const utcMs = Date.UTC(year, month1 - 1, day);
  return Math.round(utcMs / MS_PER_DAY) + EPOCH_OFFSET_DAYS;
}

export function serialToYmdUtc(serial) {
  const n = Number(serial);
  if (!Number.isFinite(n)) return null;
  const days = Math.floor(n);
  const utcMs = (days - EPOCH_OFFSET_DAYS) * MS_PER_DAY;
  const dt = new Date(utcMs);
  return {
    year: dt.getUTCFullYear(),
    month1: dt.getUTCMonth() + 1,
    day: dt.getUTCDate(),
  };
}

export function todaySerialLondon(nowDate = new Date()) {
  const dt = nowDate instanceof Date && !Number.isNaN(nowDate.getTime()) ? nowDate : new Date();
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/London",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(dt);
  const y = Number(parts.find((p) => p.type === "year")?.value || dt.getUTCFullYear());
  const m = Number(parts.find((p) => p.type === "month")?.value || dt.getUTCMonth() + 1);
  const d = Number(parts.find((p) => p.type === "day")?.value || dt.getUTCDate());
  return ymdToSerialUtc(y, m, d);
}

export function eomonthSerialUtc(serial, monthsOffset = 0) {
  const ymd = serialToYmdUtc(serial);
  if (!ymd) return null;
  const totalMonths = (ymd.year * 12 + (ymd.month1 - 1)) + Math.trunc(monthsOffset);
  const targetYear = Math.floor(totalMonths / 12);
  const targetMonth0 = ((totalMonths % 12) + 12) % 12;
  const lastDay = new Date(Date.UTC(targetYear, targetMonth0 + 1, 0)).getUTCDate();
  return ymdToSerialUtc(targetYear, targetMonth0 + 1, lastDay);
}

export function edateSerialUtc(serial, monthsOffset = 0) {
  const ymd = serialToYmdUtc(serial);
  if (!ymd) return null;
  const totalMonths = (ymd.year * 12 + (ymd.month1 - 1)) + Math.trunc(monthsOffset);
  const targetYear = Math.floor(totalMonths / 12);
  const targetMonth0 = ((totalMonths % 12) + 12) % 12;
  const maxDay = daysInMonthUtc(targetYear, targetMonth0 + 1);
  return ymdToSerialUtc(targetYear, targetMonth0 + 1, Math.min(ymd.day, maxDay));
}

export function shiftYearClampedUtc(serial, deltaYears) {
  const ymd = serialToYmdUtc(serial);
  if (!ymd) return null;
  const targetYear = ymd.year + Math.trunc(deltaYears);
  const maxDay = daysInMonthUtc(targetYear, ymd.month1);
  return ymdToSerialUtc(targetYear, ymd.month1, Math.min(ymd.day, maxDay));
}

export function formatSerialDMMMYY(serial) {
  const ymd = serialToYmdUtc(serial);
  if (!ymd) return String(serial ?? "");
  return `${ymd.day}-${MONTHS_SHORT[ymd.month1 - 1]}-${String(ymd.year).slice(-2)}`;
}

export function formatSerialIso(serial) {
  const ymd = serialToYmdUtc(serial);
  if (!ymd) return "";
  return `${String(ymd.year).padStart(4, "0")}-${String(ymd.month1).padStart(2, "0")}-${String(ymd.day).padStart(2, "0")}`;
}

export function formatSerialDisplay(serial) {
  const n = Number(serial);
  if (!Number.isFinite(n)) return String(serial ?? "");
  if (Math.floor(n) === NO_END_DATE_SERIAL) return "No end date";
  return formatSerialDMMMYY(n);
}

export function formatSerialYm(serial) {
  const ymd = serialToYmdUtc(serial);
  if (!ymd) return "";
  return `${String(ymd.year).padStart(4, "0")}-${String(ymd.month1).padStart(2, "0")}`;
}

export function formatYmLabel(ym) {
  const m = String(ym || "").match(/^(\d{4})-(\d{2})$/);
  if (!m) return String(ym || "");
  const year = Number(m[1]);
  const month1 = Number(m[2]);
  if (month1 < 1 || month1 > 12) return String(ym || "");
  return `${MONTHS_SHORT[month1 - 1]} ${year}`;
}

export function formatRawCrmDateForDisplay_(rawVal, { isDerived = false, isMonthsMode = false } = {}) {
  if (isBlankValue_(rawVal)) return isDerived ? "(Derived from status)" : "";
  if (isMonthsMode) return String(rawVal).trim();
  if (rawVal instanceof Date && !Number.isNaN(rawVal.getTime())) {
    const ser = ymdToSerialUtc(rawVal.getUTCFullYear(), rawVal.getUTCMonth() + 1, rawVal.getUTCDate());
    return formatSerialDisplay(ser);
  }
  if (typeof rawVal === "number" && Number.isFinite(rawVal)) {
    if (rawVal >= 20000 && rawVal <= 65000) {
      return formatSerialDisplay(Math.floor(rawVal));
    }
    return String(rawVal);
  }
  if (typeof rawVal === "string") {
    const trimmed = rawVal.trim().replace(/^'+/, "");
    if (/^\d{5}(\.\d+)?$/.test(trimmed)) {
      const num = Number(trimmed);
      if (Number.isFinite(num) && num >= 20000 && num <= 65000) {
        return formatSerialDisplay(Math.floor(num));
      }
    }
    return rawVal.trim();
  }
  return String(rawVal).trim();
}

export function isBlankValue_(v) {
  return v === "" || v === null || v === undefined || (typeof v === "string" && v.trim() === "");
}

export function isNoEndDateSentinelLike(val) {
  if (val === "" || val === null || val === undefined) return false;
  if (typeof val === "number") return Number.isFinite(val) && Math.abs(Math.floor(val) - NO_END_DATE_SERIAL) < 1;
  if (val instanceof Date && !Number.isNaN(val.getTime())) {
    return val.getUTCFullYear() === 2050 && val.getUTCMonth() === 11 && val.getUTCDate() === 31;
  }
  const s = String(val).trim().toLowerCase().replace(/^'+/, "");
  return (
    s === "no end date" ||
    s === "31-dec-2050" ||
    s === "31-dec-50" ||
    s === "2050-12-31" ||
    s === "31/12/2050" ||
    s === "12/31/2050" ||
    s === String(NO_END_DATE_SERIAL)
  );
}

// ============================================================================
// 2. STRICT DATE PARSING & UNPARSEABLE DATE REPAIR
// ============================================================================

function findMonthIndex_(token) {
  const low = String(token || "").trim().toLowerCase();
  let idx = MONTHS_SHORT.findIndex((m) => m.toLowerCase() === low);
  if (idx >= 0) return idx + 1;
  idx = MONTHS_FULL.findIndex((m) => m.toLowerCase() === low);
  return idx >= 0 ? idx + 1 : -1;
}

function resolveYearToken_(rawYearStr, refYear) {
  const digits = String(rawYearStr || "").trim();
  const n = Number(digits);
  if (!Number.isFinite(n)) return { year: refYear, repaired: true, reason: "Malformed year" };
  if (digits.length === 2) {
    const y = n >= 70 ? 1900 + n : 2000 + n;
    return { year: y, repaired: false, reason: "" };
  }
  if (digits.length === 4 && n >= 1990 && n <= 2099) {
    return { year: n, repaired: false, reason: "" };
  }
  // 5-digit typo like "20266" or "20226" -> try slicing first 4 or 2+last2
  if (digits.length === 5 && digits.startsWith("20")) {
    const candA = Number(digits.slice(0, 4));
    const candB = Number(`20${digits.slice(-2)}`);
    const pick =
      Math.abs(candA - refYear) <= Math.abs(candB - refYear) && candA >= MIN_PLAUSIBLE_YEAR && candA <= MAX_PLAUSIBLE_YEAR
        ? candA
        : candB;
    if (pick >= MIN_PLAUSIBLE_YEAR && pick <= MAX_PLAUSIBLE_YEAR) {
      return { year: pick, repaired: true, reason: `Repaired year typo "${digits}" to ${pick}` };
    }
  }
  // 3-digit typo like "202" or 1-digit -> infer closest year to refYear
  if (digits.length === 3 && digits.startsWith("20")) {
    const candidates = [];
    for (let d = 0; d <= 9; d++) {
      const y = Number(`${digits}${d}`);
      if (y >= MIN_PLAUSIBLE_YEAR && y <= MAX_PLAUSIBLE_YEAR) candidates.push(y);
    }
    if (candidates.length > 0) {
      candidates.sort((a, b) => Math.abs(a - refYear) - Math.abs(b - refYear));
      return {
        year: candidates[0],
        repaired: true,
        reason: `Repaired incomplete year "${digits}" to ${candidates[0]}`,
      };
    }
  }
  if (n < 1990 || n > 2099) {
    return {
      year: refYear,
      repaired: true,
      reason: `Replaced out-of-range year "${digits}" with ${refYear}`,
    };
  }
  return { year: n, repaired: false, reason: "" };
}

function buildValidatedOrClampedYmd_(year, month1, day, { initialRepaired = false, initialReason = "", defaultConfidence = "high" } = {}) {
  if (month1 < 1 || month1 > 12) return null;
  const maxD = daysInMonthUtc(year, month1);
  if (day >= 1 && day <= maxD) {
    return {
      serial: ymdToSerialUtc(year, month1, day),
      repaired: initialRepaired,
      confidence: initialRepaired ? defaultConfidence : "high",
      repairKind: initialRepaired ? "repaired_date" : null,
      reason: initialReason,
    };
  }
  if (day > maxD && day <= 31) {
    const clampedSerial = ymdToSerialUtc(year, month1, maxD);
    return {
      serial: clampedSerial,
      repaired: true,
      confidence: initialRepaired ? defaultConfidence : "high",
      repairKind: "clamped_day",
      reason: initialReason
        ? `${initialReason}; adjusted invalid calendar day ${day} to ${formatSerialDMMMYY(clampedSerial)}`
        : `Adjusted invalid calendar day ${day} to ${formatSerialDMMMYY(clampedSerial)}`,
    };
  }
  return null;
}

function parseYearlessDateToken_(rawStr, { f2Mode = "Actual" } = {}) {
  if (typeof rawStr !== "string") return null;
  const s = rawStr.trim().replace(/^'+/, "");
  if (!s) return null;

  // Pattern A: D-MMM, D MMM, D/MMM, D-MMMM, D MMMM (with optional ordinal suffix st/nd/rd/th)
  const dm = s.match(/^(\d{1,2})(?:st|nd|rd|th)?[-/\s]+([A-Za-z]{3,9})$/i);
  if (dm) {
    const d = Number(dm[1]);
    const m = findMonthIndex_(dm[2]);
    if (m > 0 && d >= 1 && d <= 31) {
      return { month1: m, day: d, rawText: s, orderRepaired: false };
    }
  }

  // Pattern B: MMM D (1-digit day) or MMM Dth (with ordinal) — avoids colliding with Month-Year like "Nov-26" or "Feb 27"
  const mdOrd = s.match(/^([A-Za-z]{3,9})[-/\s]+(\d{1,2})(?:st|nd|rd|th)$/i);
  if (mdOrd) {
    const m = findMonthIndex_(mdOrd[1]);
    const d = Number(mdOrd[2]);
    if (m > 0 && d >= 1 && d <= 31) {
      return { month1: m, day: d, rawText: s, orderRepaired: false };
    }
  }
  const mdSingle = s.match(/^([A-Za-z]{3,9})\s+(\d{1})$/);
  if (mdSingle) {
    const m = findMonthIndex_(mdSingle[1]);
    const d = Number(mdSingle[2]);
    if (m > 0 && d >= 1 && d <= 9) {
      return { month1: m, day: d, rawText: s, orderRepaired: false };
    }
  }

  // Pattern C: Two-part numeric slash without year (e.g. "01/02", "15/01", "30/06")
  const twoSlash = s.match(/^(\d{1,2})\/(\d{1,2})$/);
  if (twoSlash) {
    const a = Number(twoSlash[1]);
    const b = Number(twoSlash[2]);
    const isUsMode = String(f2Mode || "").trim().toLowerCase() === "convert us";
    const primaryMonth = isUsMode ? a : b;
    const primaryDay = isUsMode ? b : a;
    if (primaryMonth >= 1 && primaryMonth <= 12 && primaryDay >= 1 && primaryDay <= 31) {
      return { month1: primaryMonth, day: primaryDay, rawText: s, orderRepaired: false };
    }
    if (primaryMonth > 12 && primaryDay >= 1 && primaryDay <= 12 && primaryMonth <= 31) {
      return { month1: primaryDay, day: primaryMonth, rawText: s, orderRepaired: true };
    }
  }

  return null;
}

function inferSingleYearlessDate_(month1, day, { refSerial = null, anchorExistingSerial = null } = {}) {
  const effRef = Number.isFinite(refSerial) ? refSerial : todaySerialLondon();
  const refYmd = serialToYmdUtc(effRef) || { year: new Date().getUTCFullYear(), month1: 1, day: 1 };
  const exYmd = Number.isFinite(anchorExistingSerial) ? serialToYmdUtc(anchorExistingSerial) : null;

  const scored = [];
  for (const y of [refYmd.year - 1, refYmd.year, refYmd.year + 1]) {
    const built = buildValidatedOrClampedYmd_(y, month1, day);
    if (!built) continue;
    let score = 0;
    if (exYmd && exYmd.year === y && exYmd.month1 === month1 && exYmd.day === day) {
      score += 55;
    }
    const delta = built.serial - effRef;
    if (delta >= -45 && delta <= 210) {
      score += 50 - Math.round(Math.abs(delta - 60) / 10);
    } else if (delta >= -90 && delta < -45) {
      score += 22 - Math.round((-45 - delta) / 3);
    } else if (delta > 210 && delta <= 310) {
      score += 32 - Math.round((delta - 210) / 5);
    } else if (delta > 310) {
      score -= 10;
    } else {
      score -= 25;
    }
    scored.push({
      year: y,
      serial: built.serial,
      repairKind: built.repairKind,
      reason: built.reason,
      delta,
      score,
    });
  }

  scored.sort((a, b) => b.score - a.score || Math.abs(a.delta) - Math.abs(b.delta));
  const top = scored[0];
  const second = scored[1] || null;
  const highConf = Boolean(top && top.score >= 30 && (!second || top.score - second.score >= 15));
  return {
    winner: top,
    ranked: scored,
    confidence: highConf ? "high" : "low",
  };
}

/**
 * Strictly parses a CRM date cell and attempts deterministic repair for
 * recoverable malformed text (impossible calendar days like 31/02/2027,
 * US MM/DD order in UK mode like 12/25/2026, yearless dates like 1-Feb,
 * or year typos like 1-Dec-202).
 */
export function parseOrRepairCrmDateCell_(rawVal, { f2Mode = "Actual", refSerial = null } = {}) {
  if (isBlankValue_(rawVal)) {
    return { blank: true, valid: true, serial: "", repaired: false, unparseable: false };
  }
  if (isNoEndDateSentinelLike(rawVal)) {
    return { blank: false, valid: true, serial: NO_END_DATE_SERIAL, repaired: false, unparseable: false };
  }
  const effRef = Number.isFinite(refSerial) ? refSerial : todaySerialLondon();
  const refYmd = serialToYmdUtc(effRef) || { year: new Date().getUTCFullYear(), month1: 1, day: 1 };

  if (typeof rawVal === "number") {
    if (Number.isFinite(rawVal) && rawVal > 20000 && rawVal < 100000) {
      return { blank: false, valid: true, serial: Math.floor(rawVal), repaired: false, unparseable: false };
    }
    return {
      blank: false,
      valid: false,
      serial: null,
      repaired: false,
      unparseable: true,
      rawText: String(rawVal),
    };
  }

  if (rawVal instanceof Date) {
    if (!Number.isNaN(rawVal.getTime())) {
      const y = rawVal.getUTCFullYear();
      if (y === 2050 && rawVal.getUTCMonth() === 11 && rawVal.getUTCDate() === 31) {
        return { blank: false, valid: true, serial: NO_END_DATE_SERIAL, repaired: false, unparseable: false };
      }
      if (y >= 1990 && y <= 2099) {
        return {
          blank: false,
          valid: true,
          serial: ymdToSerialUtc(y, rawVal.getUTCMonth() + 1, rawVal.getUTCDate()),
          repaired: false,
          unparseable: false,
        };
      }
    }
    return { blank: false, valid: false, serial: null, repaired: false, unparseable: true, rawText: String(rawVal) };
  }

  const s = String(rawVal).trim().replace(/^'+/, "");
  if (!s) return { blank: true, valid: true, serial: "", repaired: false, unparseable: false };

  const cleanedNum = s.replace(/,/g, "");
  if (/^-?\d+(\.\d+)?$/.test(cleanedNum)) {
    const num = Number(cleanedNum);
    if (Number.isFinite(num) && num > 20000 && num < 100000) {
      return { blank: false, valid: true, serial: Math.floor(num), repaired: false, unparseable: false };
    }
    return { blank: false, valid: false, serial: null, repaired: false, unparseable: true, rawText: s };
  }

  // 1. D-MMM-YY(YY) or D MMM YYYY
  const dmyAlpha = s.match(/^(\d{1,2})[-/\s]+([A-Za-z]{3,9})[-/\s]+(\d{1,6})(?:,?\s+\d{1,2}:\d{2}(?::\d{2})?)?$/);
  if (dmyAlpha) {
    const d = Number(dmyAlpha[1]);
    const m = findMonthIndex_(dmyAlpha[2]);
    if (m > 0) {
      const yrRes = resolveYearToken_(dmyAlpha[3], refYmd.year);
      const built = buildValidatedOrClampedYmd_(yrRes.year, m, d, {
        initialRepaired: yrRes.repaired,
        initialReason: yrRes.reason,
        defaultConfidence: yrRes.repaired ? "low" : "high",
      });
      if (built) return { blank: false, valid: true, unparseable: false, rawText: s, ...built };
    }
  }

  // 2. Month-Year (e.g. "Nov-26", "November 2026")
  const myAlpha = s.match(/^([A-Za-z]{3,9})[-/\s]+(\d{2,4})$/);
  if (myAlpha) {
    const m = findMonthIndex_(myAlpha[1]);
    if (m > 0) {
      const yrRes = resolveYearToken_(myAlpha[2], refYmd.year);
      if (!yrRes.repaired) {
        return {
          blank: false,
          valid: true,
          serial: ymdToSerialUtc(yrRes.year, m, 1),
          repaired: false,
          unparseable: false,
          rawText: s,
        };
      }
    }
  }

  // 3. ISO YYYY-MM-DD (optional timestamp)
  const isoMatch = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T\s]\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/);
  if (isoMatch) {
    const yr = Number(isoMatch[1]);
    const p2 = Number(isoMatch[2]);
    const p3 = Number(isoMatch[3]);
    if (yr === 2050 && p2 === 12 && p3 === 31) {
      return { blank: false, valid: true, serial: NO_END_DATE_SERIAL, repaired: false, unparseable: false, rawText: s };
    }
    if (yr >= 1990 && yr <= 2099) {
      if (p2 >= 1 && p2 <= 12) {
        const built = buildValidatedOrClampedYmd_(yr, p2, p3);
        if (built) return { blank: false, valid: true, unparseable: false, rawText: s, ...built };
      } else if (p2 > 12 && p3 >= 1 && p3 <= 12) {
        const built = buildValidatedOrClampedYmd_(yr, p3, p2, {
          initialRepaired: true,
          initialReason: `Interpreted "${s}" by swapping month and day`,
          defaultConfidence: "high",
        });
        if (built) {
          return { blank: false, valid: true, unparseable: false, rawText: s, ...built, repairKind: "us_date_order" };
        }
      }
    }
  }

  // 4. Numeric slash/dash dates: DD/MM/YYYY or MM/DD/YYYY (when Convert US)
  const numSlash = s.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{1,6})(?:,?\s+\d{1,2}:\d{2}(?::\d{2})?)?$/);
  if (numSlash) {
    const a = Number(numSlash[1]);
    const b = Number(numSlash[2]);
    const yrRes = resolveYearToken_(numSlash[3], refYmd.year);
    const isUsMode = String(f2Mode || "").trim().toLowerCase() === "convert us";
    const primaryMonth = isUsMode ? a : b;
    const primaryDay = isUsMode ? b : a;

    if (primaryMonth >= 1 && primaryMonth <= 12) {
      const built = buildValidatedOrClampedYmd_(yrRes.year, primaryMonth, primaryDay, {
        initialRepaired: yrRes.repaired,
        initialReason: yrRes.reason,
        defaultConfidence: yrRes.repaired ? "low" : "high",
      });
      if (built) return { blank: false, valid: true, unparseable: false, rawText: s, ...built };
    } else if (primaryMonth > 12 && primaryDay >= 1 && primaryDay <= 12) {
      const built = buildValidatedOrClampedYmd_(yrRes.year, primaryDay, primaryMonth, {
        initialRepaired: true,
        initialReason: isUsMode
          ? `Interpreted "${s}" as UK DD/MM format`
          : `Interpreted "${s}" as US MM/DD format`,
        defaultConfidence: "high",
      });
      if (built) {
        return {
          blank: false,
          valid: true,
          unparseable: false,
          rawText: s,
          ...built,
          repairKind: isUsMode ? "uk_date_order" : "us_date_order",
        };
      }
    }
  }

  // 5. RFC / natural English month-name date (e.g. "Dec 1, 2026" or "Tue Dec 01 2026 ...")
  if (/[A-Za-z]{3}/.test(s) && /\d{4}/.test(s)) {
    const parsedMs = Date.parse(s);
    if (!Number.isNaN(parsedMs)) {
      const dt = new Date(parsedMs);
      const yr = dt.getUTCFullYear();
      if (yr >= 1990 && yr <= 2099) {
        return {
          blank: false,
          valid: true,
          serial: ymdToSerialUtc(yr, dt.getUTCMonth() + 1, dt.getUTCDate()),
          repaired: false,
          unparseable: false,
          rawText: s,
        };
      }
    }
  }

  // 6. Yearless dates (e.g. "1-Feb", "1-Apr", "15-Jan", "1st Feb", "15 January", "Feb 1", "15/01")
  const yl = parseYearlessDateToken_(s, { f2Mode });
  if (yl) {
    const inf = inferSingleYearlessDate_(yl.month1, yl.day, { refSerial: effRef });
    if (inf.winner) {
      return {
        blank: false,
        valid: true,
        serial: inf.winner.serial,
        repaired: true,
        unparseable: false,
        yearless: true,
        yearlessMonth1: yl.month1,
        yearlessDay: yl.day,
        orderRepaired: Boolean(yl.orderRepaired),
        repairKind: "missing_year",
        confidence: inf.confidence,
        reason: inf.winner.repairKind === "clamped_day"
          ? `no year specified; ${inf.winner.reason}`
          : "no year specified",
        rawText: s,
      };
    }
  }

  return {
    blank: false,
    valid: false,
    serial: null,
    repaired: false,
    unparseable: true,
    rawText: s,
  };
}

// ============================================================================
// 3. CLOSED-MONTH METADATA & EXISTING PULSE JOB LOOKUP
// ============================================================================

export function extractClosedMonthsFromPerformance({ perfRow2 = null, fyStartDate = null, keyInfoGrid = [] } = {}) {
  const closedYmSet = new Set();
  const closedLabelByYm = Object.create(null);

  const rawFyStart = fyStartDate || keyInfoGrid?.[1]?.[1] || "";
  const parsedFy = parseOrRepairCrmDateCell_(rawFyStart);
  const fyStartSerial = parsedFy.valid && Number.isFinite(parsedFy.serial) ? parsedFy.serial : null;
  if (!fyStartSerial || !perfRow2) {
    return {
      closedYmSet,
      closedLabelByYm,
      latestClosedYm: null,
      latestClosedLabel: null,
      firstOpenMonthSerial: null,
      firstOpenMonthLabel: null,
    };
  }

  const fyYmd = serialToYmdUtc(fyStartSerial);
  if (!fyYmd) {
    return {
      closedYmSet,
      closedLabelByYm,
      latestClosedYm: null,
      latestClosedLabel: null,
      firstOpenMonthSerial: null,
      firstOpenMonthLabel: null,
    };
  }

  let flags36 = null;
  if (Array.isArray(perfRow2.fy1_months) || Array.isArray(perfRow2.fy2_months) || Array.isArray(perfRow2.fy3_months) || (perfRow2.fy_months_by_index && typeof perfRow2.fy_months_by_index === "object")) {
    const f1 = Array.isArray(perfRow2.fy1_months) ? perfRow2.fy1_months : [];
    const f2 = Array.isArray(perfRow2.fy2_months) ? perfRow2.fy2_months : [];
    const f3 = Array.isArray(perfRow2.fy3_months) ? perfRow2.fy3_months : [];
    flags36 = [];
    for (let i = 0; i < 12; i++) flags36.push(f1[i] ?? "");
    for (let i = 0; i < 12; i++) flags36.push(f2[i] ?? "");
    for (let i = 0; i < 12; i++) flags36.push(f3[i] ?? "");
    if (perfRow2.fy_months_by_index && typeof perfRow2.fy_months_by_index === "object") {
      const extKeys = Object.keys(perfRow2.fy_months_by_index)
        .map((k) => Number(k))
        .filter((n) => Number.isInteger(n) && n >= 3 && n < 20)
        .sort((a, b) => a - b);
      const maxFyIdx = extKeys.length > 0 ? extKeys[extKeys.length - 1] : 2;
      for (let f = 3; f <= maxFyIdx; f++) {
        const arr = Array.isArray(perfRow2.fy_months_by_index[String(f)]) ? perfRow2.fy_months_by_index[String(f)] : [];
        for (let i = 0; i < 12; i++) flags36.push(arr[i] ?? "");
      }
    }
  } else if (Array.isArray(perfRow2.raw_row)) {
    flags36 = MONTHLY_36_BAND_COLS.map((c) => perfRow2.raw_row[c] ?? "");
  } else if (Array.isArray(perfRow2)) {
    flags36 = MONTHLY_36_BAND_COLS.map((c) => perfRow2[c] ?? "");
  }

  if (!Array.isArray(flags36)) {
    return {
      closedYmSet,
      closedLabelByYm,
      latestClosedYm: null,
      latestClosedLabel: null,
      firstOpenMonthSerial: null,
      firstOpenMonthLabel: null,
    };
  }

  const baseMonths = fyYmd.year * 12 + (fyYmd.month1 - 1);
  let latestClosedYm = null;
  for (let i = 0; i < flags36.length; i++) {
    const flag = String(flags36[i] ?? "").trim().toLowerCase();
    if (flag !== "actual") continue;
    const tot = baseMonths + i;
    const y = Math.floor(tot / 12);
    const m1 = (tot % 12) + 1;
    const ym = `${String(y).padStart(4, "0")}-${String(m1).padStart(2, "0")}`;
    closedYmSet.add(ym);
    closedLabelByYm[ym] = formatYmLabel(ym);
    if (!latestClosedYm || ym > latestClosedYm) latestClosedYm = ym;
  }

  let firstOpenMonthSerial = null;
  let firstOpenMonthLabel = null;
  if (latestClosedYm) {
    const [ly, lm] = latestClosedYm.split("-").map(Number);
    const nextTot = ly * 12 + (lm - 1) + 1;
    const ny = Math.floor(nextTot / 12);
    const nm1 = (nextTot % 12) + 1;
    firstOpenMonthSerial = ymdToSerialUtc(ny, nm1, 1);
    firstOpenMonthLabel = formatYmLabel(`${String(ny).padStart(4, "0")}-${String(nm1).padStart(2, "0")}`);
  }

  return {
    closedYmSet,
    closedLabelByYm,
    latestClosedYm,
    latestClosedLabel: latestClosedYm ? formatYmLabel(latestClosedYm) : null,
    firstOpenMonthSerial,
    firstOpenMonthLabel,
  };
}

export async function loadClientClosedMonthsMeta(ctx, { tki: passedTki = null, keyInfoGrid = [] } = {}) {
  const empty = {
    closedYmSet: new Set(),
    closedLabelByYm: Object.create(null),
    latestClosedYm: null,
    latestClosedLabel: null,
    firstOpenMonthSerial: null,
    firstOpenMonthLabel: null,
  };
  if (!ctx?.clientId) return empty;
  try {
    const [{ getSupabaseAdmin }, { loadTenantKeyInfo }] = await Promise.all([
      import("./supabaseClient.js"),
      import("./tenantKeyInfoService.js"),
    ]);
    const supabase = getSupabaseAdmin();
    if (!supabase) return empty;

    const [stmtRes, tki] = await Promise.all([
      supabase
        .from("pulse_financial_statements")
        .select("row_index, fy1_months, fy2_months, fy3_months, raw_row")
        .eq("client_id", ctx.clientId)
        .eq("statement_type", "performance")
        .eq("row_index", 2)
        .maybeSingle(),
      passedTki
        ? Promise.resolve(passedTki)
        : keyInfoGrid?.[1]?.[1]
          ? Promise.resolve(null)
          : loadTenantKeyInfo(ctx.clientId, { supabase }).catch(() => null),
    ]);

    if (stmtRes?.error || !stmtRes?.data) return empty;
    return extractClosedMonthsFromPerformance({
      perfRow2: stmtRes.data,
      fyStartDate: tki?.fy_start_date || keyInfoGrid?.[1]?.[1] || null,
      keyInfoGrid,
    });
  } catch {
    return empty;
  }
}

export function isSerialInClosedMonth(serial, closedMonthsMeta) {
  if (!closedMonthsMeta?.latestClosedYm) return { isClosed: false, ym: null, monthLabel: null };
  const n = Number(serial);
  if (!Number.isFinite(n) || Math.floor(n) === NO_END_DATE_SERIAL) {
    return { isClosed: false, ym: null, monthLabel: null };
  }
  const ym = formatSerialYm(n);
  if (!ym) return { isClosed: false, ym: null, monthLabel: null };
  const isClosed = closedMonthsMeta.closedYmSet?.has(ym) || ym <= closedMonthsMeta.latestClosedYm;
  return {
    isClosed,
    ym,
    monthLabel: formatYmLabel(ym),
  };
}

export function buildExistingPulseJobsByCode({ confCalcsGrid = [], pipeCalcsGrid = [] } = {}) {
  const confirmedByCode = new Map();
  const pipelineByCode = new Map();

  const scanGrid = (grid, targetMap) => {
    if (!Array.isArray(grid)) return;
    for (let r = 1; r < grid.length; r++) {
      const row = grid[r];
      if (!Array.isArray(row)) continue;
      const code = String(row[2] ?? "").trim();
      if (!code) continue;
      const key = code.toLowerCase();
      if (targetMap.has(key)) continue;
      const sParsed = parseOrRepairCrmDateCell_(row[37]); // AL
      const eParsed = parseOrRepairCrmDateCell_(row[38]); // AM
      targetMap.set(key, {
        client: String(row[0] ?? "").trim(),
        jobName: String(row[1] ?? "").trim(),
        projectCode: code,
        startSerial: sParsed.valid && Number.isFinite(sParsed.serial) ? sParsed.serial : null,
        endSerial: eParsed.valid && Number.isFinite(eParsed.serial) ? eParsed.serial : null,
      });
    }
  };

  scanGrid(confCalcsGrid, confirmedByCode);
  scanGrid(pipeCalcsGrid, pipelineByCode);
  return { confirmedByCode, pipelineByCode };
}

export function extractCrmSanitizerTenantConfig({ tki = null, tenantKeyInfo = null, keyInfoGrid = [], dataChgAlertGrid = [], todaySerial = null } = {}) {
  const effectiveTki = tenantKeyInfo || tki || null;
  const getCell = (grid, r0, c0) =>
    Array.isArray(grid) && Array.isArray(grid[r0]) ? (grid[r0][c0] ?? "") : "";
  const isIgn = (r0, c0) => String(getCell(dataChgAlertGrid, r0, c0) || "").trim().toLowerCase() === "ignore";

  const hasAutoCrm = Boolean(effectiveTki?.automation_config?.crm);
  const crmTool = String(effectiveTki?.crm_tool || getCell(keyInfoGrid, 7, 16) || "").trim() || "CRM";
  const crmDrives = String(effectiveTki?.crm_drives || getCell(keyInfoGrid, 8, 16) || "").trim();
  const copyToConfEnabled = hasAutoCrm
    ? String(effectiveTki.automation_config.crm.pipelineAddJobsToConf || "").trim().toLowerCase() === "yes"
    : String(getCell(dataChgAlertGrid, 81, 1) || "").trim().toLowerCase() === "yes";

  let rightDatesIgnored;
  let confirmedStartIgnored;
  let confirmedEndIgnored;
  if (effectiveTki?.automation_config?.crm?.rules) {
    const rules = effectiveTki.automation_config.crm.rules;
    const ruleIgn = (arr, idx) => String(arr?.[idx]?.gasAction || "").trim().toLowerCase() === "ignore";
    rightDatesIgnored = ruleIgn(rules.crmConf, 5); // DataChgAlert!E77
    confirmedStartIgnored = ruleIgn(rules.dashConf, 5) && rightDatesIgnored; // E64 & E77
    confirmedEndIgnored = ruleIgn(rules.dashConf, 6) && rightDatesIgnored; // E65 & E77
  } else {
    rightDatesIgnored = isIgn(76, 4); // DataChgAlert!E77
    confirmedStartIgnored = isIgn(63, 4) && rightDatesIgnored; // DataChgAlert!E64 & E77
    confirmedEndIgnored = isIgn(64, 4) && rightDatesIgnored; // DataChgAlert!E65 & E77
  }

  const effToday = Number.isFinite(Number(todaySerial)) ? Number(todaySerial) : todaySerialLondon();
  const rawB55 = hasAutoCrm
    ? (effectiveTki.automation_config.crm.monthsToCompare ?? "")
    : getCell(dataChgAlertGrid, 54, 1); // DataChgAlert!B55
  let lookbackCutoffSerial = null;
  if (!isBlankValue_(rawB55)) {
    const b55Str = String(rawB55).trim().toLowerCase();
    if (b55Str === "all") {
      lookbackCutoffSerial = edateSerialUtc(effToday, -720);
    } else {
      const mNum = Number(b55Str);
      if (Number.isFinite(mNum) && mNum >= 0) {
        lookbackCutoffSerial = edateSerialUtc(effToday, -mNum);
      }
    }
  }

  return {
    crmTool,
    crmDrives,
    copyToConfEnabled,
    confirmedStartIgnored,
    confirmedEndIgnored,
    lookbackCutoffSerial,
  };
}

// ============================================================================
// 4. STORAGE PROPS & FINGERPRINT HELPERS
// ============================================================================

export function buildRawDealFingerprint({
  rawStart = "",
  rawEnd = "",
  rawRevenue = "",
  rawDirectCosts = "",
  rawLikelihood = "",
  startDerivedByStatus = false,
  derivedStartSerial = null,
} = {}) {
  const norm = (v) => {
    if (v === null || v === undefined) return "";
    if (v instanceof Date) return v.toISOString();
    return String(v).trim();
  };
  const payload = JSON.stringify([
    norm(rawStart),
    norm(rawEnd),
    norm(rawRevenue),
    norm(rawDirectCosts),
    norm(rawLikelihood),
    Boolean(startDerivedByStatus),
    startDerivedByStatus && Number.isFinite(derivedStartSerial) ? Math.floor(derivedStartSerial) : null,
  ]);
  return crypto.createHash("sha256").update(payload).digest("hex").slice(0, 16);
}

export function buildCrmCorrectionKey(projectCode, rawFingerprint) {
  const code = String(projectCode || "").trim().toLowerCase();
  const fp = String(rawFingerprint || "").trim().toLowerCase();
  if (!code || !fp || PROTOTYPE_KEYS.has(code)) return "";
  return `${code}|${fp}`;
}

export function parseCrmSanitizerProps(scriptProperties = {}) {
  const existingCorrectionsByKey = new Map();
  const overridesByKey = new Map();

  try {
    const rawCorr = scriptProperties?.[CRM_CORRECTIONS_PROP_KEY];
    const parsedCorr = typeof rawCorr === "string" ? JSON.parse(rawCorr) : rawCorr;
    if (Array.isArray(parsedCorr)) {
      for (const item of parsedCorr) {
        if (!item || typeof item !== "object") continue;
        const key = buildCrmCorrectionKey(item.projectCode, item.rawFingerprint);
        if (key && !existingCorrectionsByKey.has(key)) {
          existingCorrectionsByKey.set(key, item);
        }
      }
    }
  } catch { }

  try {
    const rawOv = scriptProperties?.[CRM_OVERRIDES_PROP_KEY];
    const parsedOv = typeof rawOv === "string" ? JSON.parse(rawOv) : rawOv;
    if (parsedOv && typeof parsedOv === "object" && !Array.isArray(parsedOv)) {
      for (const [k, v] of Object.entries(parsedOv)) {
        if (PROTOTYPE_KEYS.has(k) || !v || typeof v !== "object") continue;
        overridesByKey.set(String(k).toLowerCase(), v);
      }
    }
  } catch { }

  return { existingCorrectionsByKey, overridesByKey };
}

// ============================================================================
// 5. DETERMINISTIC INVERTED-DATE CANDIDATE GENERATOR & SCORER
// ============================================================================

function tryFlipNumericDmyMdy_(rawVal, fallbackSerial) {
  if (isBlankValue_(rawVal) || typeof rawVal !== "string") return null;
  const s = rawVal.trim().replace(/^'+/, "");
  const m = s.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{2,4})/);
  if (!m) return null;
  const p1 = Number(m[1]);
  const p2 = Number(m[2]);
  if (p1 < 1 || p1 > 12 || p2 < 1 || p2 > 12 || p1 === p2) return null;
  const ymd = serialToYmdUtc(fallbackSerial);
  if (!ymd) return null;
  // Flip whichever interpretation produced fallbackSerial
  const newMonth = ymd.month1 === p2 ? p1 : p2;
  const newDay = ymd.month1 === p2 ? p2 : p1;
  const maxD = daysInMonthUtc(ymd.year, newMonth);
  if (newDay > maxD) return null;
  return ymdToSerialUtc(ymd.year, newMonth, newDay);
}

function isMonthStartSerial_(serial) {
  const ymd = serialToYmdUtc(serial);
  return Boolean(ymd && ymd.day === 1);
}

function isMonthEndSerial_(serial) {
  const ymd = serialToYmdUtc(serial);
  return Boolean(ymd && ymd.day === daysInMonthUtc(ymd.year, ymd.month1));
}

function buildAltOption_(id, label, startSerial, endSerial) {
  return {
    id,
    label,
    startIso: formatSerialIso(startSerial),
    endIso: formatSerialIso(endSerial),
    startDisplay: formatSerialDisplay(startSerial),
    endDisplay: formatSerialDisplay(endSerial),
  };
}

/**
 * Generates legal candidate repairs for an inverted pair (`endSerial < startSerial`)
 * and ranks them using Pulse history, proximity to reference date, month-boundary
 * alignment, duration plausibility, and minimal edit distance.
 */
export function repairInvertedDateRange_({
  startSerial = undefined,
  endSerial = undefined,
  rawStart = "",
  rawEnd = "",
  isRetainer = false,
  startWasDerivedByStatus = false,
  existingPulseJob = null,
  refSerial = null,
  isConfirmedCandidate = false,
  closedMonthsMeta = null,
} = {}) {
  const effRef = Number.isFinite(refSerial) ? refSerial : todaySerialLondon();
  const candidatesMap = new Map();

  const addCandidate = (candStart, candEnd, kind, label, yearDeltaPenalty = 0) => {
    if (!Number.isFinite(candStart) || !Number.isFinite(candEnd)) return;
    const s = Math.floor(candStart);
    const e = Math.floor(candEnd);
    if (e < s) return;
    const key = `${s}:${e}`;
    if (candidatesMap.has(key)) return;
    candidatesMap.set(key, {
      startSerial: s,
      endSerial: e,
      kind,
      label,
      yearDeltaPenalty,
    });
  };

  // 1. Shift start backwards by whole year(s)
  for (let k = 1; k <= 3; k++) {
    const shifted = shiftYearClampedUtc(startSerial, -k);
    if (shifted !== null && shifted <= endSerial) {
      addCandidate(
        shifted,
        endSerial,
        "shift_start_year_back",
        `Move start back ${k} year${k > 1 ? "s" : ""} (${formatSerialDisplay(shifted)} to ${formatSerialDisplay(endSerial)})`,
        k
      );
      break;
    }
  }

  // 2. Shift end forwards by whole year(s)
  for (let k = 1; k <= 3; k++) {
    const shifted = shiftYearClampedUtc(endSerial, k);
    if (shifted !== null && startSerial <= shifted) {
      addCandidate(
        startSerial,
        shifted,
        "shift_end_year_forward",
        `Move end forward ${k} year${k > 1 ? "s" : ""} (${formatSerialDisplay(startSerial)} to ${formatSerialDisplay(shifted)})`,
        k
      );
      break;
    }
  }

  // 3. Swap start and end
  addCandidate(
    endSerial,
    startSerial,
    "swap_dates",
    `Swap start and end (${formatSerialDisplay(endSerial)} to ${formatSerialDisplay(startSerial)})`,
    0
  );

  // 4. Flip DD/MM <-> MM/DD on either raw string when ambiguous (<= 12)
  const flippedStart = tryFlipNumericDmyMdy_(rawStart, startSerial);
  if (flippedStart !== null && flippedStart <= endSerial) {
    addCandidate(
      flippedStart,
      endSerial,
      "flip_start_dmy_mdy",
      `Interpret start as DD/MM/MM/DD (${formatSerialDisplay(flippedStart)} to ${formatSerialDisplay(endSerial)})`,
      0
    );
  }
  const flippedEnd = tryFlipNumericDmyMdy_(rawEnd, endSerial);
  if (flippedEnd !== null && startSerial <= flippedEnd) {
    addCandidate(
      startSerial,
      flippedEnd,
      "flip_end_dmy_mdy",
      `Interpret end as DD/MM/MM/DD (${formatSerialDisplay(startSerial)} to ${formatSerialDisplay(flippedEnd)})`,
      0
    );
  }

  // 5. Existing Pulse job anchor
  if (existingPulseJob) {
    const exS = existingPulseJob.startSerial;
    const exE = existingPulseJob.endSerial;
    if (Number.isFinite(exS) && exS <= endSerial) {
      addCandidate(
        exS,
        endSerial,
        "existing_pulse_start",
        `Keep existing Pulse start (${formatSerialDisplay(exS)} to ${formatSerialDisplay(endSerial)})`,
        0
      );
    }
    if (Number.isFinite(exE) && startSerial <= exE) {
      addCandidate(
        startSerial,
        exE,
        "existing_pulse_end",
        `Keep existing Pulse end (${formatSerialDisplay(startSerial)} to ${formatSerialDisplay(exE)})`,
        0
      );
    }
    if (Number.isFinite(exS) && Number.isFinite(exE) && exS <= exE) {
      addCandidate(
        exS,
        exE,
        "existing_pulse_both",
        `Keep existing Pulse dates (${formatSerialDisplay(exS)} to ${formatSerialDisplay(exE)})`,
        0
      );
    }
  }

  // 6. Derived-start ("Actual OR by Status") or small inversion month alignment
  const invGapDays = startSerial - endSerial;
  if (startWasDerivedByStatus || invGapDays <= 35) {
    const eomSame = eomonthSerialUtc(startSerial, 0);
    if (eomSame !== null && eomSame >= startSerial) {
      addCandidate(
        startSerial,
        eomSame,
        "end_of_start_month",
        `Set end to end of start month (${formatSerialDisplay(startSerial)} to ${formatSerialDisplay(eomSame)})`,
        0
      );
    }
    if (startWasDerivedByStatus) {
      const eom2 = eomonthSerialUtc(startSerial, 2);
      if (eom2 !== null && eom2 >= startSerial) {
        addCandidate(
          startSerial,
          eom2,
          "derived_start_push_end",
          `Keep status start and set 3-month end (${formatSerialDisplay(startSerial)} to ${formatSerialDisplay(eom2)})`,
          0
        );
      }
      if (isRetainer) {
        addCandidate(
          startSerial,
          NO_END_DATE_SERIAL,
          "derived_start_no_end",
          `Keep status start with No end date (${formatSerialDisplay(startSerial)} to No end date)`,
          0
        );
      }
    } else if (invGapDays <= 35) {
      const somEnd = eomonthSerialUtc(endSerial, -1) + 1;
      if (somEnd !== null && somEnd <= endSerial) {
        addCandidate(
          somEnd,
          endSerial,
          "start_of_end_month",
          `Set start to 1st of end month (${formatSerialDisplay(somEnd)} to ${formatSerialDisplay(endSerial)})`,
          0
        );
      }
    }
  }

  // Fallback: clamp end = start if somehow no candidate matched
  if (candidatesMap.size === 0) {
    addCandidate(
      startSerial,
      startSerial,
      "clamp_end_to_start",
      `Match end date to start (${formatSerialDisplay(startSerial)})`,
      0
    );
  }

  const scored = [];
  for (const cand of candidatesMap.values()) {
    let score = 0;
    const { startSerial: cs, endSerial: ce, kind, yearDeltaPenalty } = cand;

    // Signal 1: Existing Pulse anchor (strongest signal)
    if (existingPulseJob) {
      if (
        (Number.isFinite(existingPulseJob.startSerial) && cs === existingPulseJob.startSerial) ||
        (Number.isFinite(existingPulseJob.endSerial) && ce === existingPulseJob.endSerial)
      ) {
        score += 45;
      }
    }

    // Signal 2: Proximity to reference date (refSerial)
    const startOffset = cs - effRef;
    const endOffset = ce - effRef;
    if (startOffset >= -90 && startOffset <= 180) {
      const dist = Math.abs(startOffset);
      score += Math.round(30 * (1 - Math.min(dist, 180) / 210));
    } else if (endOffset < -60) {
      score -= 25;
    } else if (startOffset > 270) {
      score -= 15;
    }

    // Signal 3: Month-boundary alignment
    if (isMonthStartSerial_(cs)) score += 8;
    if (ce === NO_END_DATE_SERIAL) {
      if (isRetainer) score += 8;
    } else if (isMonthEndSerial_(ce)) {
      score += 8;
    }

    // Signal 4: Plausible duration
    if (ce !== NO_END_DATE_SERIAL) {
      const dur = ce - cs;
      if (dur >= 14 && dur <= 370) score += 15;
      else if (dur >= 1 && dur < 14) score += 5;
      else if (dur > 730) score -= 20;
    }

    // Signal 5: Small inversion guard vs whole-year shifts
    if (invGapDays <= 35 && (kind === "shift_start_year_back" || kind === "shift_end_year_forward")) {
      score -= 18;
    }

    // Signal 6: Minimal year edit distance
    if (yearDeltaPenalty === 1) score += 10;
    else if (yearDeltaPenalty >= 2) score -= 10 * (yearDeltaPenalty - 1);

    // Signal 7: Derived start ("Actual OR by Status") should generally preserve derived start
    if (startWasDerivedByStatus && kind === "shift_start_year_back") {
      score -= 25;
    }
    if (startWasDerivedByStatus && kind === "derived_start_push_end") {
      score += 18;
    }
    if (kind === "swap_dates" && isMonthStartSerial_(cs) && isMonthEndSerial_(ce)) {
      score += 12;
    }

    scored.push({ ...cand, score });
  }

  scored.sort((a, b) => b.score - a.score || a.startSerial - b.startSerial);
  const top = scored[0];
  const second = scored[1] || null;
  const highConfidence = top.score >= 45 && (!second || top.score - second.score >= 15);

  const alternatives = [];
  const seenAlt = new Set([`${top.startSerial}:${top.endSerial}`]);
  for (let i = 1; i < scored.length && alternatives.length < 3; i++) {
    const c = scored[i];
    const k = `${c.startSerial}:${c.endSerial}`;
    if (seenAlt.has(k)) continue;
    seenAlt.add(k);
    alternatives.push(buildAltOption_(c.kind, c.label, c.startSerial, c.endSerial));
  }

  if (isConfirmedCandidate && closedMonthsMeta?.firstOpenMonthSerial) {
    const openS = closedMonthsMeta.firstOpenMonthSerial;
    const openE = top.endSerial >= openS ? top.endSerial : (isRetainer ? NO_END_DATE_SERIAL : eomonthSerialUtc(openS, 0));
    const openK = `${openS}:${openE}`;
    if (!seenAlt.has(openK)) {
      seenAlt.add(openK);
      alternatives.push(
        buildAltOption_(
          "first_open_month",
          `Start in first open month (${formatSerialDisplay(openS)} to ${formatSerialDisplay(openE)})`,
          openS,
          openE
        )
      );
    }
  }

  let reason;
  if (startWasDerivedByStatus) {
    reason = `Auto-derived start date (${formatSerialDisplay(startSerial)}) is after the CRM end date (${formatSerialDisplay(endSerial)}). Adjusted to ${formatSerialDisplay(top.startSerial)} to ${formatSerialDisplay(top.endSerial)}.`;
  } else {
    reason = `CRM end date (${formatSerialDisplay(endSerial)}) is earlier than start date (${formatSerialDisplay(startSerial)}). Auto-corrected to ${formatSerialDisplay(top.startSerial)} to ${formatSerialDisplay(top.endSerial)}.`;
  }

  return {
    startSerial: top.startSerial,
    endSerial: top.endSerial,
    confidence: highConfidence ? "high" : "low",
    kind: top.kind,
    reason,
    alternatives,
  };
}

// ============================================================================
// 6. MAIN ROW SANITISER (CALLED BY BOTH CRMList EVALUATORS)
// ============================================================================

export function sanitizeCrmListRow_({
  rowValues = undefined,
  rawStart = "",
  rawEnd = "",
  rawRevenue = "",
  rawDirectCosts = "",
  rawLikelihood = "",
  f2Mode = "Actual",
  g2Mode = "Actual",
  h2Mode = "Actual",
  startWasDerivedByStatus = false,
  isConfirmedCandidate = false,
  confirmedRule = null,
  pipelineRule = null,
  crmSanitizerContext = null,
} = {}) {
  const [A, B, C, rawD, rawE, rawF, rawG, rawH, I, J, K, L, M, N, AP] = rowValues || [];
  let D = rawD;
  let E = rawE;
  let F = rawF;
  let G = rawG;
  let H = rawH;

  const projectCode = String(C ?? "").trim();
  const clientName = String(A ?? "").trim();
  const jobName = String(B ?? "").trim();
  const isRetainer = /retain/i.test(String(J ?? ""));
  const ctxObj = crmSanitizerContext && typeof crmSanitizerContext === "object" ? crmSanitizerContext : null;

  const nowDate = ctxObj?.nowDate instanceof Date ? ctxObj.nowDate : new Date();
  const todaySer = Number.isFinite(ctxObj?.todaySerial) ? ctxObj.todaySerial : todaySerialLondon(nowDate);
  const existingPulseJobsByCode = ctxObj?.existingPulseJobsByCode || null;
  const codeLower = projectCode.toLowerCase();
  const existingConfirmedJob = codeLower ? existingPulseJobsByCode?.confirmedByCode?.get(codeLower) || null : null;
  const existingPipelineJob = codeLower ? existingPulseJobsByCode?.pipelineByCode?.get(codeLower) || null : null;
  const existingPulseJob = existingConfirmedJob || existingPipelineJob || null;
  const closedMonthsMeta = ctxObj?.closedMonthsMeta || null;
  const crmTool = String(ctxObj?.crmTool || "CRM").trim() || "CRM";
  const crmDrivesRaw = String(ctxObj?.crmDrives || "").trim();
  const crmDrivesLower = crmDrivesRaw.toLowerCase();
  const crmDrivesConfirmed = crmDrivesLower === "pipeandconf" || crmDrivesLower === "confirmed";
  const copyToConfEnabled = Boolean(ctxObj?.copyToConfEnabled);
  const confirmedStartIgnored = Boolean(ctxObj?.confirmedStartIgnored);
  const confirmedEndIgnored = Boolean(ctxObj?.confirmedEndIgnored);
  const lookbackCutoffSerial = Number.isFinite(Number(ctxObj?.lookbackCutoffSerial))
    ? Number(ctxObj.lookbackCutoffSerial)
    : null;

  const { existingCorrectionsByKey, overridesByKey } = ctxObj?.parsedProps || parseCrmSanitizerProps(ctxObj?.scriptProperties || {});
  const derivedStartNum = startWasDerivedByStatus && typeof F === "number" && Number.isFinite(F) ? F : null;
  const rawFingerprint = buildRawDealFingerprint({
    rawStart,
    rawEnd,
    rawRevenue,
    rawDirectCosts,
    rawLikelihood,
    startDerivedByStatus: startWasDerivedByStatus,
    derivedStartSerial: derivedStartNum,
  });
  const corrKey = buildCrmCorrectionKey(projectCode, rawFingerprint);
  const stickyExisting = corrKey ? existingCorrectionsByKey.get(corrKey) || null : null;
  const userOverride = corrKey ? overridesByKey.get(corrKey) || null : null;
  const refSerial =
    stickyExisting && Number.isFinite(Number(stickyExisting.refSerial))
      ? Number(stickyExisting.refSerial)
      : todaySer;

  const issues = [];
  const reasons = [];
  let confidence = "high";
  let alternatives = [];

  // A. Check negative revenue / direct costs
  if (typeof D === "number" && Number.isFinite(D) && D < 0) {
    issues.push("negative_revenue");
    reasons.push(`Negative revenue (${D}) was clamped to 0.`);
    D = 0;
    confidence = "low";
  }
  if (typeof E === "number" && Number.isFinite(E) && E < 0) {
    issues.push("negative_direct_costs");
    reasons.push(`Negative direct costs (${E}) were clamped to 0.`);
    E = 0;
    confidence = "low";
  }

  // B. Check likelihood outside 0..1 (0-100%)
  if (!isBlankValue_(H)) {
    const hNum = typeof H === "number" ? H : Number(String(H).replace(/%/g, "").trim());
    if (Number.isFinite(hNum)) {
      if (hNum < 0) {
        issues.push("likelihood_out_of_range");
        reasons.push(`Likelihood (${Math.round(hNum * 100)}%) was below 0% and clamped to 0%.`);
        H = 0;
        confidence = "low";
      } else if (hNum > 1) {
        issues.push("likelihood_out_of_range");
        if (hNum <= 100 && String(h2Mode || "").trim().toLowerCase() !== "divide by 100" && !String(rawLikelihood).includes("%")) {
          const scaled = Math.round((hNum / 100) * 10000) / 10000;
          reasons.push(`Likelihood (${hNum}) exceeded 100% and was converted to ${Math.round(scaled * 100)}%.`);
          H = scaled;
        } else {
          reasons.push(`Likelihood (${Math.round(hNum * 100)}%) exceeded 100% and was clamped to 100%.`);
          H = 1;
        }
        confidence = "low";
      }
    }
  }

  // Resolve Confirmed status after likelihood normalisation (supports both explicit boolean & CRMList DD2/DF2/DH2 rule)
  let effConfirmedCandidate = Boolean(isConfirmedCandidate);
  if (!effConfirmedCandidate && confirmedRule && typeof confirmedRule === "object") {
    const dd2 = String(confirmedRule.dd2ConfDef || "").trim().toLowerCase();
    const dh2 = String(confirmedRule.dh2AndOr || "Or").trim().toLowerCase();
    const inclRe = confirmedRule.inclRegex || null;
    const hLike = H === "" || H === null || H === undefined ? null : Number(H);
    const statText = String(I ?? "");
    const hasLikeRule = dd2 === "likelihood 100%";
    const c1 = hasLikeRule ? hLike === 1 : true;
    const c2 = inclRe ? inclRe.test(statText) : true;
    effConfirmedCandidate = dh2 === "and"
      ? (c1 && c2)
      : ((hasLikeRule && hLike === 1) || (inclRe ? inclRe.test(statText) : false));
  }

  // C. Parse / validate Start & End dates strictly (catching unparseable text & impossible days)
  /** @type {number | null} */
  let startSerial = null;
  /** @type {number | null} */
  let endSerial = null;
  let startUnparseable = false;
  let endUnparseable = false;
  let startYearless = null;
  let endYearless = null;

  if (!isBlankValue_(rawStart) && !startWasDerivedByStatus) {
    const pStart = parseOrRepairCrmDateCell_(rawStart, { f2Mode, refSerial });
    if (pStart.valid && Number.isFinite(pStart.serial)) {
      startSerial = Number(pStart.serial);
      if (pStart.yearless) {
        startYearless = {
          month1: pStart.yearlessMonth1,
          day: pStart.yearlessDay,
          rawText: pStart.rawText || String(rawStart).trim(),
        };
      } else if (pStart.repaired) {
        issues.push("unparseable_date");
        reasons.push(`Start date "${String(rawStart).trim()}" (${pStart.reason}) was repaired to ${formatSerialDisplay(startSerial)}.`);
        if (pStart.confidence === "low") confidence = "low";
      }
      F = startSerial;
    } else if (pStart.unparseable) {
      startUnparseable = true;
      issues.push("unparseable_date");
      confidence = "low";
    }
  } else if (!isBlankValue_(F)) {
    const pF = parseOrRepairCrmDateCell_(F, { f2Mode: "Actual", refSerial });
    if (pF.valid && Number.isFinite(pF.serial)) {
      startSerial = Number(pF.serial);
      F = startSerial;
    } else if (pF.unparseable) {
      startUnparseable = true;
      issues.push("unparseable_date");
      confidence = "low";
    }
  }

  const gModeLower = String(g2Mode || "Actual").trim().toLowerCase();
  const isMonthsEndMode = gModeLower.startsWith("months");
  if (!isBlankValue_(rawEnd) && !isMonthsEndMode) {
    const pEnd = parseOrRepairCrmDateCell_(rawEnd, { f2Mode: "Actual", refSerial });
    if (pEnd.valid && Number.isFinite(pEnd.serial)) {
      endSerial = Number(pEnd.serial);
      if (pEnd.yearless) {
        endYearless = {
          month1: pEnd.yearlessMonth1,
          day: pEnd.yearlessDay,
          rawText: pEnd.rawText || String(rawEnd).trim(),
        };
      } else if (pEnd.repaired) {
        issues.push("unparseable_date");
        reasons.push(`End date "${String(rawEnd).trim()}" (${pEnd.reason}) was repaired to ${formatSerialDisplay(endSerial)}.`);
        if (pEnd.confidence === "low") confidence = "low";
      }
      G = endSerial;
    } else if (pEnd.unparseable) {
      endUnparseable = true;
      issues.push("unparseable_date");
      confidence = "low";
    }
  } else if (!isBlankValue_(G)) {
    const pG = parseOrRepairCrmDateCell_(G, { f2Mode: "Actual", refSerial });
    if (pG.valid && Number.isFinite(pG.serial)) {
      endSerial = Number(pG.serial);
      G = endSerial;
    } else if (pG.unparseable) {
      endUnparseable = true;
      issues.push("unparseable_date");
      confidence = "low";
    }
  }

  // Also flag Months mode when rawEnd is non-blank and <= 0 or non-numeric
  if (!isBlankValue_(rawEnd) && isMonthsEndMode) {
    const mNum = Number(String(rawEnd).replace(/,/g, "").trim());
    if (!Number.isFinite(mNum) || mNum <= 0) {
      endUnparseable = true;
      if (!issues.includes("unparseable_date")) issues.push("unparseable_date");
      confidence = "low";
    }
  }

  // C2. Pair-aware year inference for yearless dates (e.g. "1-Feb" to "1-Apr" or "15-Jan" to "30-Jun-27")
  if (startYearless || endYearless) {
    if (!issues.includes("missing_year")) issues.push("missing_year");
    const refYmd = serialToYmdUtc(refSerial) || { year: new Date().getUTCFullYear(), month1: 1, day: 1 };
    const exStartYmd = existingPulseJob?.startSerial ? serialToYmdUtc(existingPulseJob.startSerial) : null;
    const exEndYmd = existingPulseJob?.endSerial ? serialToYmdUtc(existingPulseJob.endSerial) : null;
    const startAnchorMatches =
      startYearless &&
      exStartYmd &&
      exStartYmd.month1 === startYearless.month1 &&
      exStartYmd.day === startYearless.day
        ? existingPulseJob.startSerial
        : null;
    const endAnchorMatches =
      endYearless &&
      exEndYmd &&
      exEndYmd.month1 === endYearless.month1 &&
      exEndYmd.day === endYearless.day
        ? existingPulseJob.endSerial
        : null;

    if (startYearless && endYearless) {
      const pairs = [];
      for (const sy of [refYmd.year - 1, refYmd.year, refYmd.year + 1, refYmd.year + 2]) {
        const sCand = buildValidatedOrClampedYmd_(sy, startYearless.month1, startYearless.day);
        if (!sCand) continue;
        let chosenE = null;
        let chosenEy = sy;
        for (const ey of [sy, sy + 1]) {
          const eCand = buildValidatedOrClampedYmd_(ey, endYearless.month1, endYearless.day);
          if (eCand && eCand.serial >= sCand.serial) {
            chosenE = eCand;
            chosenEy = ey;
            break;
          }
        }
        if (!chosenE) continue;
        let score = 0;
        if (
          startAnchorMatches !== null &&
          endAnchorMatches !== null &&
          startAnchorMatches === sCand.serial &&
          endAnchorMatches === chosenE.serial
        ) {
          score += 55;
        }
        if (sCand.serial <= refSerial && chosenE.serial >= refSerial) {
          score += 50;
        } else if (sCand.serial > refSerial) {
          const leadDays = sCand.serial - refSerial;
          if (leadDays <= 210) score += 45 - Math.round(leadDays / 14);
          else if (leadDays <= 320) score += 28 - Math.round((leadDays - 210) / 8);
          else score -= 10;
        } else {
          const agoDays = refSerial - chosenE.serial;
          score += agoDays <= 45 ? 18 : -30;
        }
        pairs.push({ sy, ey: chosenEy, sSerial: sCand.serial, eSerial: chosenE.serial, score });
      }
      pairs.sort((a, b) => b.score - a.score || Math.abs(a.sSerial - refSerial) - Math.abs(b.sSerial - refSerial));
      if (pairs.length > 0) {
        const top = pairs[0];
        const second = pairs[1] || null;
        startSerial = top.sSerial;
        endSerial = top.eSerial;
        F = startSerial;
        G = endSerial;
        if (!(top.score >= 30 && (!second || top.score - second.score >= 15))) {
          confidence = "low";
        }
        reasons.push(
          `Start date "${startYearless.rawText}" and end date "${endYearless.rawText}" had no year; inferred ${formatSerialDisplay(startSerial)} to ${formatSerialDisplay(endSerial)}.`
        );
        const seenAlt = new Set([`${startSerial}:${endSerial}`]);
        const orderedAlts = [
          pairs.find((p) => p.sy === top.sy - 1),
          pairs.find((p) => p.sy === top.sy + 1),
          ...pairs.slice(1),
        ].filter(Boolean);
        for (const cand of orderedAlts) {
          const k = `${cand.sSerial}:${cand.eSerial}`;
          if (seenAlt.has(k)) continue;
          seenAlt.add(k);
          alternatives.push(
            buildAltOption_(
              `year_${cand.sy}_${cand.ey}`,
              `Use ${formatSerialDisplay(cand.sSerial)} to ${formatSerialDisplay(cand.eSerial)}`,
              cand.sSerial,
              cand.eSerial
            )
          );
          if (alternatives.length >= 3) break;
        }
      }
    } else if (startYearless && !endYearless && endSerial !== null && endSerial !== NO_END_DATE_SERIAL) {
      const endYmd = serialToYmdUtc(endSerial);
      const candidates = [];
      if (endYmd) {
        for (const sy of [endYmd.year, endYmd.year - 1]) {
          const sCand = buildValidatedOrClampedYmd_(sy, startYearless.month1, startYearless.day);
          if (!sCand || sCand.serial > endSerial) continue;
          const dur = endSerial - sCand.serial;
          let score = 0;
          if (startAnchorMatches !== null && startAnchorMatches === sCand.serial) score += 55;
          if (dur >= 0 && dur <= 366) score += 45;
          else if (dur <= 731) score += 5;
          if (sCand.serial >= refSerial - 90 && sCand.serial <= refSerial + 275) score += 15;
          candidates.push({ sy, serial: sCand.serial, dur, score });
        }
      }
      candidates.sort((a, b) => b.score - a.score || Math.abs(a.serial - refSerial) - Math.abs(b.serial - refSerial));
      if (candidates.length > 0) {
        const top = candidates[0];
        const second = candidates[1] || null;
        startSerial = top.serial;
        F = startSerial;
        if (!(top.score >= 30 && (!second || top.score - second.score >= 15))) {
          confidence = "low";
        }
        reasons.push(
          `Start date "${startYearless.rawText}" had no year; inferred ${formatSerialDisplay(startSerial)} to align with end date ${formatSerialDisplay(endSerial)}.`
        );
        const seenAlt = new Set([`${startSerial}:${endSerial}`]);
        for (const cand of candidates.slice(1)) {
          const k = `${cand.serial}:${endSerial}`;
          if (seenAlt.has(k)) continue;
          seenAlt.add(k);
          alternatives.push(
            buildAltOption_(
              `year_${cand.sy}`,
              `Use ${formatSerialDisplay(cand.serial)} to ${formatSerialDisplay(endSerial)}`,
              cand.serial,
              endSerial
            )
          );
          if (alternatives.length >= 3) break;
        }
      } else {
        const inf = inferSingleYearlessDate_(startYearless.month1, startYearless.day, {
          refSerial,
          anchorExistingSerial: startAnchorMatches,
        });
        if (inf.winner) {
          startSerial = inf.winner.serial;
          F = startSerial;
          confidence = "low";
          reasons.push(`Start date "${startYearless.rawText}" had no year; inferred ${formatSerialDisplay(startSerial)}.`);
        }
      }
    } else if (!startYearless && endYearless && startSerial !== null) {
      const startYmd = serialToYmdUtc(startSerial);
      const candidates = [];
      if (startYmd) {
        for (const ey of [startYmd.year, startYmd.year + 1]) {
          const eCand = buildValidatedOrClampedYmd_(ey, endYearless.month1, endYearless.day);
          if (!eCand || eCand.serial < startSerial) continue;
          const dur = eCand.serial - startSerial;
          let score = 0;
          if (endAnchorMatches !== null && endAnchorMatches === eCand.serial) score += 55;
          if (dur >= 0 && dur <= 366) score += 45;
          else if (dur <= 731) score += 5;
          if (eCand.serial >= refSerial - 45 && eCand.serial <= refSerial + 366) score += 15;
          candidates.push({ ey, serial: eCand.serial, dur, score });
        }
      }
      candidates.sort((a, b) => b.score - a.score || Math.abs(a.dur - 90) - Math.abs(b.dur - 90));
      if (candidates.length > 0) {
        const top = candidates[0];
        const second = candidates[1] || null;
        endSerial = top.serial;
        G = endSerial;
        if (!(top.score >= 30 && (!second || top.score - second.score >= 15))) {
          confidence = "low";
        }
        reasons.push(
          `End date "${endYearless.rawText}" had no year; inferred ${formatSerialDisplay(endSerial)} to align with start date ${formatSerialDisplay(startSerial)}.`
        );
        const seenAlt = new Set([`${startSerial}:${endSerial}`]);
        for (const cand of candidates.slice(1)) {
          const k = `${startSerial}:${cand.serial}`;
          if (seenAlt.has(k)) continue;
          seenAlt.add(k);
          alternatives.push(
            buildAltOption_(
              `year_${cand.ey}`,
              `Use ${formatSerialDisplay(startSerial)} to ${formatSerialDisplay(cand.serial)}`,
              startSerial,
              cand.serial
            )
          );
          if (alternatives.length >= 3) break;
        }
      } else {
        const inf = inferSingleYearlessDate_(endYearless.month1, endYearless.day, {
          refSerial,
          anchorExistingSerial: endAnchorMatches,
        });
        if (inf.winner) {
          endSerial = inf.winner.serial;
          G = endSerial;
          confidence = "low";
          reasons.push(`End date "${endYearless.rawText}" had no year; inferred ${formatSerialDisplay(endSerial)}.`);
        }
      }
    } else if (startYearless) {
      const inf = inferSingleYearlessDate_(startYearless.month1, startYearless.day, {
        refSerial,
        anchorExistingSerial: startAnchorMatches,
      });
      if (inf.winner) {
        startSerial = inf.winner.serial;
        F = startSerial;
        if (inf.confidence === "low") confidence = "low";
        reasons.push(`Start date "${startYearless.rawText}" had no year; inferred ${formatSerialDisplay(startSerial)}.`);
        if (isMonthsEndMode && !isBlankValue_(rawEnd) && !endUnparseable) {
          const mNum = Number(String(rawEnd).replace(/,/g, "").trim());
          if (Number.isFinite(mNum) && mNum > 0) {
            endSerial = edateSerialUtc(startSerial, mNum) - 1;
            G = endSerial;
          }
        }
        if (endSerial !== null) {
          const seenAlt = new Set([`${startSerial}:${endSerial}`]);
          for (const cand of inf.ranked.slice(1)) {
            const candEnd = endSerial >= cand.serial
              ? endSerial
              : (isRetainer ? NO_END_DATE_SERIAL : eomonthSerialUtc(cand.serial, 0));
            const k = `${cand.serial}:${candEnd}`;
            if (seenAlt.has(k)) continue;
            seenAlt.add(k);
            alternatives.push(
              buildAltOption_(
                `year_${cand.year}`,
                `Use ${formatSerialDisplay(cand.serial)} to ${formatSerialDisplay(candEnd)}`,
                cand.serial,
                candEnd
              )
            );
            if (alternatives.length >= 3) break;
          }
        }
      }
    } else if (endYearless) {
      const inf = inferSingleYearlessDate_(endYearless.month1, endYearless.day, {
        refSerial,
        anchorExistingSerial: endAnchorMatches,
      });
      if (inf.winner) {
        endSerial = inf.winner.serial;
        G = endSerial;
        if (inf.confidence === "low") confidence = "low";
        reasons.push(`End date "${endYearless.rawText}" had no year; inferred ${formatSerialDisplay(endSerial)}.`);
      }
    }
  }

  // Fallback fill for genuinely unparseable text (e.g. "TBC", "ASAP")
  if (startUnparseable && endUnparseable) {
    const fallbackS = existingPulseJob?.startSerial ?? (eomonthSerialUtc(refSerial, -1) + 1);
    const fallbackE =
      existingPulseJob?.endSerial ??
      (isRetainer ? NO_END_DATE_SERIAL : eomonthSerialUtc(fallbackS, 0));
    startSerial = fallbackS;
    endSerial = fallbackE >= fallbackS ? fallbackE : fallbackS;
    F = startSerial;
    G = endSerial;
    reasons.push(
      `Unparseable start ("${String(rawStart).trim()}") and end ("${String(rawEnd).trim()}") dates replaced with ${formatSerialDisplay(startSerial)} to ${formatSerialDisplay(endSerial)}.`
    );
  } else if (startUnparseable) {
    let fallbackS = existingPulseJob?.startSerial ?? null;
    if (fallbackS === null && endSerial !== null) {
      fallbackS = endSerial === NO_END_DATE_SERIAL ? (eomonthSerialUtc(refSerial, -1) + 1) : (eomonthSerialUtc(endSerial, -1) + 1);
      if (fallbackS > endSerial) fallbackS = endSerial;
    }
    if (fallbackS === null) fallbackS = eomonthSerialUtc(refSerial, -1) + 1;
    startSerial = fallbackS;
    F = startSerial;
    reasons.push(`Unparseable start date ("${String(rawStart).trim()}") replaced with ${formatSerialDisplay(startSerial)}.`);
  } else if (endUnparseable) {
    let fallbackE = existingPulseJob?.endSerial ?? null;
    if (fallbackE !== null && startSerial !== null && fallbackE < startSerial) fallbackE = null;
    if (fallbackE === null) {
      if (isRetainer) fallbackE = NO_END_DATE_SERIAL;
      else if (startSerial !== null) fallbackE = eomonthSerialUtc(startSerial, 0);
      else fallbackE = eomonthSerialUtc(refSerial, 0);
    }
    endSerial = fallbackE;
    G = endSerial;
    reasons.push(`Unparseable end date ("${String(rawEnd).trim()}") replaced with ${formatSerialDisplay(endSerial)}.`);
  }

  // If Start was repaired from unparseable text and CRM End was blank under a derived-end g2Mode,
  // recompute derived G now so CA4:CO does not silently drop the deal.
  if (startSerial !== null && isBlankValue_(G) && isBlankValue_(rawEnd)) {
    let derivedEnd = null;
    if (gModeLower === "addretend" && isRetainer) derivedEnd = NO_END_DATE_SERIAL;
    else if (gModeLower === "2monthsforall" || gModeLower === "actualor2monthsforall" || gModeLower === "monthsor2monthsforall") {
      derivedEnd = edateSerialUtc(startSerial, 2);
    } else if (gModeLower === "3monthsforall" || gModeLower === "actualor3monthsforall" || gModeLower === "monthsor3monthsforall") {
      derivedEnd = edateSerialUtc(startSerial, 3);
    } else if (gModeLower === "4monthsforall" || gModeLower === "actualor4monthsforall" || gModeLower === "monthsor4monthsforall") {
      derivedEnd = edateSerialUtc(startSerial, 4);
    } else if (gModeLower === "actualoraddretendor2monthsproj") {
      derivedEnd = isRetainer ? NO_END_DATE_SERIAL : edateSerialUtc(startSerial, 2);
    } else if (gModeLower === "actualoraddretendor3monthsproj") {
      derivedEnd = isRetainer ? NO_END_DATE_SERIAL : edateSerialUtc(startSerial, 3);
    } else if (gModeLower === "actualoraddretendor4monthsproj") {
      derivedEnd = isRetainer ? NO_END_DATE_SERIAL : edateSerialUtc(startSerial, 4);
    }
    if (derivedEnd !== null) {
      endSerial = derivedEnd;
      G = endSerial;
    }
  }

  const isConfirmedScopeForRepair = crmDrivesConfirmed
    ? (effConfirmedCandidate || Boolean(existingConfirmedJob))
    : Boolean(copyToConfEnabled && effConfirmedCandidate && !existingConfirmedJob);

  // D. Inverted date range check (end < start)
  if (startSerial !== null && endSerial !== null && endSerial < startSerial) {
    issues.push(startWasDerivedByStatus ? "derived_start_after_end" : "end_before_start");
    const invRes = repairInvertedDateRange_({
      startSerial,
      endSerial,
      rawStart,
      rawEnd,
      isRetainer,
      startWasDerivedByStatus,
      existingPulseJob,
      refSerial,
      isConfirmedCandidate: isConfirmedScopeForRepair,
      closedMonthsMeta,
    });
    startSerial = invRes.startSerial;
    endSerial = invRes.endSerial;
    F = startSerial;
    G = endSerial;
    if (invRes.confidence === "low") confidence = "low";
    reasons.push(invRes.reason);
    alternatives = invRes.alternatives;
  }

  // E. Apply sticky correction (prevents time-drift) or user override
  const hasAnyIssue = issues.length > 0;
  const stickyIssues = Array.isArray(stickyExisting?.issues) ? stickyExisting.issues : [];
  const stickySupersededByMissingYear =
    issues.includes("missing_year") &&
    !issues.includes("unparseable_date") &&
    stickyIssues.includes("unparseable_date");
  let handledByOverride = false;
  if (userOverride) {
    if (userOverride.keepExistingConfirmedDates && existingConfirmedJob?.startSerial && existingConfirmedJob?.endSerial) {
      startSerial = existingConfirmedJob.startSerial;
      endSerial = existingConfirmedJob.endSerial;
      F = startSerial;
      G = endSerial;
      handledByOverride = true;
    } else if (Number.isFinite(Number(userOverride.startSerial)) && Number.isFinite(Number(userOverride.endSerial))) {
      startSerial = Number(userOverride.startSerial);
      endSerial = Number(userOverride.endSerial);
      F = startSerial;
      G = endSerial;
      handledByOverride = true;
    }
  } else if (
    stickyExisting &&
    stickyExisting.status === "paused_closed_month" &&
    !stickySupersededByMissingYear &&
    Number.isFinite(Number(stickyExisting.proposedStartSerial)) &&
    Number.isFinite(Number(stickyExisting.proposedEndSerial))
  ) {
    startSerial = Number(stickyExisting.proposedStartSerial);
    endSerial = Number(stickyExisting.proposedEndSerial);
    F = startSerial;
    G = endSerial;
    if (Array.isArray(stickyExisting.alternatives) && stickyExisting.alternatives.length > 0) {
      alternatives = stickyExisting.alternatives;
    }
    if (stickyExisting.confidence === "low") confidence = "low";
  } else if (
    hasAnyIssue &&
    stickyExisting &&
    !stickySupersededByMissingYear &&
    Number.isFinite(Number(stickyExisting.appliedStartSerial)) &&
    Number.isFinite(Number(stickyExisting.appliedEndSerial))
  ) {
    startSerial = Number(stickyExisting.appliedStartSerial);
    endSerial = Number(stickyExisting.appliedEndSerial);
    F = startSerial;
    G = endSerial;
    if (Array.isArray(stickyExisting.alternatives) && stickyExisting.alternatives.length > 0) {
      alternatives = stickyExisting.alternatives;
    }
    if (stickyExisting.confidence === "low") confidence = "low";
  }

  const isExcludedByStatus = Boolean(pipelineRule?.addExclRegex && pipelineRule.addExclRegex.test(String(I ?? "")));
  const isUnsyncedPipelineOnlyWon =
    crmDrivesLower === "pipeline" &&
    effConfirmedCandidate &&
    !existingPipelineJob &&
    !(copyToConfEnabled && !existingConfirmedJob);
  const isOutsideLookbackUnsynced =
    !existingPulseJob &&
    lookbackCutoffSerial !== null &&
    startSerial !== null &&
    startSerial < lookbackCutoffSerial;
  const isSyncedByPulse =
    !isUnsyncedPipelineOnlyWon &&
    !(isExcludedByStatus && !effConfirmedCandidate && !existingPulseJob) &&
    !isOutsideLookbackUnsynced;

  if (isSyncedByPulse && ctxObj?.activeRawFingerprintsByCode instanceof Map && codeLower) {
    ctxObj.activeRawFingerprintsByCode.set(codeLower, rawFingerprint);
  }

  const hasDateIssue = issues.some((i) =>
    i === "end_before_start" ||
    i === "derived_start_after_end" ||
    i === "unparseable_date" ||
    i === "missing_year"
  );

  // F. Confirmed closed-month guard (only when CRM drives Confirmed / auto-copies brand-new Confirmed with illegal dates, and ONLY when moving into a closed period)
  let status = hasAnyIssue ? "auto_corrected" : "clean";
  let pausedClosedMonthLabel = null;
  const isConfirmedScope =
    (Boolean(existingConfirmedJob) && crmDrivesConfirmed) ||
    (!existingConfirmedJob && effConfirmedCandidate && (crmDrivesConfirmed || copyToConfEnabled));
  let closedMonthTriggered = false;

  if (
    isSyncedByPulse &&
    closedMonthsMeta?.latestClosedYm &&
    startSerial !== null &&
    endSerial !== null &&
    !userOverride?.allowClosedMonth
  ) {
    const startClosed = isSerialInClosedMonth(startSerial, closedMonthsMeta);
    const endClosed = isSerialInClosedMonth(endSerial, closedMonthsMeta);

    if (existingConfirmedJob && crmDrivesConfirmed) {
      const existingStartClosed =
        existingConfirmedJob.startSerial !== null
          ? isSerialInClosedMonth(existingConfirmedJob.startSerial, closedMonthsMeta)
          : { isClosed: true };
      const existingEndClosed =
        existingConfirmedJob.endSerial !== null
          ? isSerialInClosedMonth(existingConfirmedJob.endSerial, closedMonthsMeta)
          : { isClosed: true };

      const movedStartIntoClosed =
        existingConfirmedJob.startSerial !== null &&
        !existingStartClosed.isClosed &&
        startClosed.isClosed &&
        startSerial !== existingConfirmedJob.startSerial &&
        !confirmedStartIgnored;
      const movedEndIntoClosed =
        existingConfirmedJob.endSerial !== null &&
        !existingEndClosed.isClosed &&
        endClosed.isClosed &&
        endSerial !== existingConfirmedJob.endSerial &&
        !confirmedEndIgnored;

      if (movedStartIntoClosed || movedEndIntoClosed) {
        closedMonthTriggered = true;
        pausedClosedMonthLabel =
          (movedStartIntoClosed ? startClosed.monthLabel : endClosed.monthLabel) ||
          closedMonthsMeta.latestClosedLabel;
      }
    } else if (!existingConfirmedJob && effConfirmedCandidate && hasDateIssue && (crmDrivesConfirmed || copyToConfEnabled)) {
      if (startClosed.isClosed || endClosed.isClosed) {
        closedMonthTriggered = true;
        pausedClosedMonthLabel = (startClosed.isClosed ? startClosed.monthLabel : endClosed.monthLabel) || closedMonthsMeta.latestClosedLabel;
      }
    }
  }

  if (closedMonthTriggered) {
    status = "paused_closed_month";
    const proposedStartSerial = startSerial;
    const proposedEndSerial = endSerial;

    if (closedMonthsMeta?.firstOpenMonthSerial) {
      const openS = closedMonthsMeta.firstOpenMonthSerial;
      const openE = proposedEndSerial >= openS ? proposedEndSerial : (isRetainer ? NO_END_DATE_SERIAL : eomonthSerialUtc(openS, 0));
      const openOpt = buildAltOption_(
        "first_open_month",
        `Start in first open month (${formatSerialDisplay(openS)} to ${formatSerialDisplay(openE)})`,
        openS,
        openE
      );
      if (!alternatives.some((a) => a.startIso === openOpt.startIso && a.endIso === openOpt.endIso)) {
        alternatives = [openOpt, ...alternatives].slice(0, 4);
      }
    }

    if (existingConfirmedJob?.startSerial && existingConfirmedJob?.endSerial) {
      // Revert F & G back to existing Confirmed dates so CRMComp stays quiet and closed actuals are untouched
      F = existingConfirmedJob.startSerial;
      G = existingConfirmedJob.endSerial;
      reasons.push(
        `Paused Confirmed date change to ${formatSerialDisplay(proposedStartSerial)} – ${formatSerialDisplay(proposedEndSerial)} because ${pausedClosedMonthLabel} is already closed (actuals). Kept existing Pulse dates (${formatSerialDisplay(existingConfirmedJob.startSerial)} – ${formatSerialDisplay(existingConfirmedJob.endSerial)}).`
      );
    } else {
      if (ctxObj?.pausedConfirmedCodes instanceof Set && projectCode) {
        ctxObj.pausedConfirmedCodes.add(projectCode.toUpperCase());
      }
      reasons.push(
        `Paused adding this Confirmed job because the corrected dates (${formatSerialDisplay(proposedStartSerial)} – ${formatSerialDisplay(proposedEndSerial)}) fall in closed month ${pausedClosedMonthLabel}.`
      );
    }

    if (ctxObj?.collector instanceof Map && projectCode) {
      const dedupeKey = codeLower || `${clientName}|${jobName}`;
      ctxObj.collector.set(dedupeKey, {
        projectCode,
        clientName,
        jobName,
        crmTool,
        stage: "Confirmed",
        status: "paused_closed_month",
        confidence,
        issues: [...new Set([...issues, "closed_month_guard"])],
        reason: reasons.join(" "),
        rawFingerprint,
        refSerial,
        detectedAt: stickyExisting?.detectedAt || nowDate.toISOString(),
        closedMonthLabel: pausedClosedMonthLabel,
        firstOpenMonthIso: closedMonthsMeta?.firstOpenMonthSerial ? formatSerialIso(closedMonthsMeta.firstOpenMonthSerial) : null,
        firstOpenMonthLabel: closedMonthsMeta?.firstOpenMonthLabel || null,
        isRetainer,
        appliedStartSerial: F,
        appliedEndSerial: G,
        proposedStartSerial,
        proposedEndSerial,
        rawValues: {
          startDate: formatRawCrmDateForDisplay_(rawStart, { isDerived: startWasDerivedByStatus }),
          endDate: formatRawCrmDateForDisplay_(rawEnd, { isMonthsMode: isMonthsEndMode }),
          revenue: rawRevenue === "" || rawRevenue === null || rawRevenue === undefined ? "" : rawRevenue,
          directCosts: rawDirectCosts === "" || rawDirectCosts === null || rawDirectCosts === undefined ? "" : rawDirectCosts,
          likelihood: rawLikelihood === "" || rawLikelihood === null || rawLikelihood === undefined ? "" : rawLikelihood,
        },
        existingValues: existingConfirmedJob
          ? {
            startIso: formatSerialIso(existingConfirmedJob.startSerial),
            endIso: formatSerialIso(existingConfirmedJob.endSerial),
            startDisplay: formatSerialDisplay(existingConfirmedJob.startSerial),
            endDisplay: formatSerialDisplay(existingConfirmedJob.endSerial),
          }
          : null,
        proposedValues: {
          startIso: formatSerialIso(proposedStartSerial),
          endIso: formatSerialIso(proposedEndSerial),
          startDisplay: formatSerialDisplay(proposedStartSerial),
          endDisplay: formatSerialDisplay(proposedEndSerial),
        },
        appliedValues: {
          startIso: formatSerialIso(F),
          endIso: formatSerialIso(G),
          startDisplay: formatSerialDisplay(F),
          endDisplay: formatSerialDisplay(G),
          revenue: D,
          directCosts: E,
          likelihood: H,
        },
        alternatives,
      });
    }
  } else if (hasAnyIssue && !handledByOverride && isSyncedByPulse) {
    if (ctxObj?.collector instanceof Map && projectCode) {
      const dedupeKey = codeLower || `${clientName}|${jobName}`;
      const alertStage =
        (existingConfirmedJob && crmDrivesConfirmed) ||
        (!existingConfirmedJob && effConfirmedCandidate && (crmDrivesConfirmed || copyToConfEnabled))
          ? "Confirmed"
          : (existingPipelineJob ? "Pipeline" : (existingConfirmedJob ? "Confirmed" : "Pipeline"));
      ctxObj.collector.set(dedupeKey, {
        projectCode,
        clientName,
        jobName,
        crmTool,
        stage: alertStage,
        status: "auto_corrected",
        confidence,
        issues: [...new Set(issues)],
        reason: reasons.join(" "),
        rawFingerprint,
        refSerial,
        detectedAt: stickyExisting?.detectedAt || nowDate.toISOString(),
        closedMonthLabel: null,
        firstOpenMonthIso: closedMonthsMeta?.firstOpenMonthSerial ? formatSerialIso(closedMonthsMeta.firstOpenMonthSerial) : null,
        firstOpenMonthLabel: closedMonthsMeta?.firstOpenMonthLabel || null,
        isRetainer,
        appliedStartSerial: startSerial,
        appliedEndSerial: endSerial,
        rawValues: {
          startDate: formatRawCrmDateForDisplay_(rawStart, { isDerived: startWasDerivedByStatus }),
          endDate: formatRawCrmDateForDisplay_(rawEnd, { isMonthsMode: isMonthsEndMode }),
          revenue: rawRevenue === "" || rawRevenue === null || rawRevenue === undefined ? "" : rawRevenue,
          directCosts: rawDirectCosts === "" || rawDirectCosts === null || rawDirectCosts === undefined ? "" : rawDirectCosts,
          likelihood: rawLikelihood === "" || rawLikelihood === null || rawLikelihood === undefined ? "" : rawLikelihood,
        },
        existingValues: existingPulseJob
          ? {
            startIso: formatSerialIso(existingPulseJob.startSerial),
            endIso: formatSerialIso(existingPulseJob.endSerial),
            startDisplay: formatSerialDisplay(existingPulseJob.startSerial),
            endDisplay: formatSerialDisplay(existingPulseJob.endSerial),
          }
          : null,
        proposedValues: null,
        appliedValues: {
          startIso: formatSerialIso(F),
          endIso: formatSerialIso(G),
          startDisplay: formatSerialDisplay(F),
          endDisplay: formatSerialDisplay(G),
          revenue: D,
          directCosts: E,
          likelihood: H,
        },
        alternatives,
      });
    }
  }

  return {
    cells: [A, B, C, D, E, F, G, H, I, J, K, L, M, N, AP],
    status,
    confidence,
    issues,
    rawFingerprint,
  };
}

export function buildCrmSanitizerScriptPropUpdates({
  collector = undefined,
  previousScriptProperties = {},
  activeRawFingerprintsByCode = null,
} = {}) {
  const { existingCorrectionsByKey, overridesByKey } = parseCrmSanitizerProps(previousScriptProperties);
  const nextCorrections = collector instanceof Map ? Array.from(collector.values()).slice(0, MAX_ACTIVE_CORRECTIONS) : [];

  const nextOverrides = Object.create(null);
  let overrideEntries = 0;
  for (const [k, v] of overridesByKey.entries()) {
    if (PROTOTYPE_KEYS.has(k) || overrideEntries >= MAX_STORED_OVERRIDES) continue;
    if (activeRawFingerprintsByCode instanceof Map) {
      const pipeIdx = k.lastIndexOf("|");
      const code = pipeIdx > 0 ? k.slice(0, pipeIdx) : "";
      const fp = pipeIdx > 0 ? k.slice(pipeIdx + 1) : "";
      const currentFp = activeRawFingerprintsByCode.get(code);
      // Automatically retire overrides once the CRM deal is removed or its raw values change
      if (!currentFp || currentFp !== fp) continue;
    }
    nextOverrides[k] = v;
    overrideEntries++;
  }

  const newlyDetectedLogs = [];
  for (const entry of nextCorrections) {
    const key = buildCrmCorrectionKey(entry.projectCode, entry.rawFingerprint);
    if (!existingCorrectionsByKey.has(key)) {
      if (entry.status === "paused_closed_month") {
        newlyDetectedLogs.push(
          `[CRM Closed-Month Guard] ${entry.clientName} | ${entry.jobName} [${entry.projectCode}]: ${entry.reason}`
        );
      } else {
        newlyDetectedLogs.push(
          `[CRM Data Auto-Correction (${entry.confidence} confidence)] ${entry.clientName} | ${entry.jobName} [${entry.projectCode}]: ${entry.reason}`
        );
      }
    }
  }

  const updates = {};
  const clearKeys = [];

  if (nextCorrections.length > 0) {
    updates[CRM_CORRECTIONS_PROP_KEY] = JSON.stringify(nextCorrections);
  } else if (previousScriptProperties?.[CRM_CORRECTIONS_PROP_KEY] !== undefined) {
    clearKeys.push(CRM_CORRECTIONS_PROP_KEY);
  }

  if (Object.keys(nextOverrides).length > 0) {
    updates[CRM_OVERRIDES_PROP_KEY] = JSON.stringify(nextOverrides);
  } else if (previousScriptProperties?.[CRM_OVERRIDES_PROP_KEY] !== undefined) {
    clearKeys.push(CRM_OVERRIDES_PROP_KEY);
  }

  return {
    nextCorrections,
    newlyDetectedLogs,
    updates,
    clearKeys,
  };
}
