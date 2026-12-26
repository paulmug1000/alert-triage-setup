/**
 * ============================================================================
 * CALENDAR FINANCIAL YEAR LABEL HELPERS (`utils/fyLabelHelper.js`)
 * ============================================================================
 * Pure, client- & server-safe helpers that ensure user-facing UI, KPI cards,
 * schedules, tables, modals, and activity logs ALWAYS display real calendar
 * financial year labels (e.g. "FY25", "FY26", "FY27", "FY 25/26") instead of
 * internal positional slot names ("FY0", "FY1", "FY2", "FY3", "Year 0", etc.).
 *
 * Zero server imports.
 * ============================================================================
 */

const SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MONTH_NAME_MAP = {
  jan: 0, january: 0,
  feb: 1, february: 1,
  mar: 2, march: 2,
  apr: 3, april: 3,
  may: 4,
  jun: 5, june: 5,
  jul: 6, july: 6,
  aug: 7, august: 7,
  sep: 8, sept: 8, september: 8,
  oct: 9, october: 9,
  nov: 10, november: 10,
  dec: 11, december: 11,
};

const INTERNAL_FY_SLOT_RE = /^(?:fy\s*(?:1[0-9]|0?[0-9])|year\s*(?:1[0-9]|0?[0-9])|total)$/i;
const LEADING_INTERNAL_FY_RE = /^(?:fy\s*(?:1[0-9]|0?[0-9])|year\s*(?:1[0-9]|0?[0-9]))(?=\s|$|\()/i;

function parseYearMonthFromAny_(val) {
  if (val === null || val === undefined) return null;
  if (typeof val === "object") {
    if (typeof val.isoMonth === "string") {
      const r = parseYearMonthFromAny_(val.isoMonth);
      if (r) return r;
    }
    if (typeof val.ym === "string") {
      const r = parseYearMonthFromAny_(val.ym);
      if (r) return r;
    }
    if (typeof val.monthKey === "string") {
      const r = parseYearMonthFromAny_(val.monthKey);
      if (r) return r;
    }
    if (val.parsed && typeof val.parsed === "object") {
      const r = parseYearMonthFromAny_(val.parsed);
      if (r) return r;
    }
    if (Number.isInteger(val.year) && val.year >= 1900 && val.year <= 2200) {
      const mIdx = Number.isInteger(val.monthIdx)
        ? val.monthIdx
        : Number.isInteger(val.month)
          ? val.month
          : Number.isInteger(val.month1)
            ? val.month1 - 1
            : 0;
      if (mIdx >= 0 && mIdx <= 11) {
        return { year: val.year, monthIdx: mIdx };
      }
    }
    if (typeof val.label === "string") {
      const r = parseYearMonthFromAny_(val.label);
      if (r) return r;
    }
    if (typeof val.shortLabel === "string") {
      const r = parseYearMonthFromAny_(val.shortLabel);
      if (r) return r;
    }
    return null;
  }

  const s = String(val).trim();
  if (!s) return null;

  // YYYY-MM or YYYY-MM-DD (with optional time suffix)
  const iso = /^(\d{4})-(\d{2})(?:-\d{2})?/.exec(s);
  if (iso) {
    const year = Number(iso[1]);
    const monthIdx = Number(iso[2]) - 1;
    if (year >= 1900 && year <= 2200 && monthIdx >= 0 && monthIdx <= 11) {
      return { year, monthIdx };
    }
  }

  // MMM YY / MMM-YY / MMM YYYY / Month YYYY
  const mmm = /^([a-zA-Z]+)[\s\-']+(\d{2,4})$/.exec(s);
  if (mmm) {
    const mIdx = MONTH_NAME_MAP[mmm[1].toLowerCase()];
    if (mIdx !== undefined) {
      let year = Number(mmm[2]);
      if (year < 100) year += year >= 70 ? 1900 : 2000;
      if (year >= 1900 && year <= 2200) {
        return { year, monthIdx: mIdx };
      }
    }
  }

  // D-MMM-YYYY or D MMM YYYY
  const dmmm = /^\d{1,2}[\s\-]+([a-zA-Z]+)[\s\-]+(\d{2,4})$/.exec(s);
  if (dmmm) {
    const mIdx = MONTH_NAME_MAP[dmmm[1].toLowerCase()];
    if (mIdx !== undefined) {
      let year = Number(dmmm[2]);
      if (year < 100) year += year >= 70 ? 1900 : 2000;
      if (year >= 1900 && year <= 2200) {
        return { year, monthIdx: mIdx };
      }
    }
  }

  return null;
}

function addMonthsYm_(year, monthIdx, deltaMonths) {
  const dt = new Date(Date.UTC(year, monthIdx + deltaMonths, 1));
  return { year: dt.getUTCFullYear(), monthIdx: dt.getUTCMonth() };
}

function formatShortYm_(ym) {
  const parsed = parseYearMonthFromAny_(ym);
  if (!parsed) return String(ym || "").trim();
  return `${SHORT_MONTHS[parsed.monthIdx]} ${String(parsed.year).slice(-2)}`;
}

/**
 * Returns `true` for internal positional slot labels (`"FY0"`, `"FY1"`, `"FY2"`,
 * `"FY3"`, `"Year 0"`, `"FY1 total"`, `"Total"`), `false` for real calendar FY
 * labels (`"FY25"`, `"FY26"`, `"FY 25/26"`, `"FY26/27"`).
 */
export function isInternalFySlotLabel(raw) {
  const cleaned = String(raw || "")
    .replace(/\s+total\b/gi, "")
    .trim();
  if (!cleaned) return true;
  return INTERNAL_FY_SLOT_RE.test(cleaned);
}

/**
 * Derives a two-digit calendar FY label (e.g. `"FY26"`) from the FY end month
 * or end date (`YYYY-MM`, `YYYY-MM-DD`, `"Mar 26"`, `"Jun 2027"`, etc.).
 */
export function deriveCalendarFyLabelFromEndYm(endDateOrYm, fallback = "") {
  const parsed = parseYearMonthFromAny_(endDateOrYm);
  if (!parsed) return fallback;
  return `FY${String(parsed.year).slice(-2)}`;
}

/**
 * Derives a two-digit calendar FY label (e.g. `"FY26"`) from the start month
 * of a 12-month financial year (`YYYY-MM`, `"Apr 25"`, etc.) by advancing 11 months.
 */
export function deriveCalendarFyLabelFromStartYm(startYm, fallback = "") {
  const parsed = parseYearMonthFromAny_(startYm);
  if (!parsed) return fallback;
  const end = addMonthsYm_(parsed.year, parsed.monthIdx, 11);
  return `FY${String(end.year).slice(-2)}`;
}

/**
 * Derives a two-digit calendar FY label (e.g. `"FY26"`) from a financial year's
 * month descriptors or label strings. Uses the last parseable month in the list;
 * if only the first month is present in a partial list (< 12 entries) and index 0
 * was parsed, advances 11 months from index 0.
 */
export function deriveCalendarFyLabelFromMonths(months = [], fallback = "") {
  if (!Array.isArray(months) || months.length === 0) return fallback;

  for (let i = months.length - 1; i >= 0; i--) {
    const parsed = parseYearMonthFromAny_(months[i]);
    if (parsed) {
      if (months.length < 12 && i === 0) {
        const end = addMonthsYm_(parsed.year, parsed.monthIdx, 11);
        return `FY${String(end.year).slice(-2)}`;
      }
      return `FY${String(parsed.year).slice(-2)}`;
    }
  }
  return fallback;
}

/**
 * Resolves a clean calendar financial year label for display:
 *   1. Uses `rawHeader` (stripped of trailing `"total"`) if it is NOT an internal slot name.
 *   2. Otherwise derives from `fyEndYm`.
 *   3. Otherwise derives from `fyStartYm` (+11 months).
 *   4. Otherwise derives from `months`.
 *   5. Falls back to `fallback`.
 */
export function resolveCalendarFyLabel({
  rawHeader = "",
  months = null,
  fyStartYm = "",
  fyEndYm = "",
  fallback = "",
} = {}) {
  const cleaned = String(rawHeader || "")
    .replace(/\s+total\b/gi, "")
    .trim();
  if (cleaned && !isInternalFySlotLabel(cleaned)) {
    return cleaned;
  }
  if (fyEndYm) {
    const fromEnd = deriveCalendarFyLabelFromEndYm(fyEndYm, "");
    if (fromEnd) return fromEnd;
  }
  if (fyStartYm) {
    const fromStart = deriveCalendarFyLabelFromStartYm(fyStartYm, "");
    if (fromStart) return fromStart;
  }
  if (Array.isArray(months) && months.length > 0) {
    const fromMonths = deriveCalendarFyLabelFromMonths(months, "");
    if (fromMonths) return fromMonths;
  }
  return fallback;
}

/**
 * Formats a corporation tax FY period label like `"FY26 (Apr 25 – Mar 26)"`.
 */
export function formatCorpTaxPeriodLabel({
  periodStartYm = "",
  periodEndYm = "",
  startLabel = "",
  endLabel = "",
  fallbackPrefix = "FY",
} = {}) {
  const fyShort =
    deriveCalendarFyLabelFromEndYm(periodEndYm, "") ||
    deriveCalendarFyLabelFromStartYm(periodStartYm, "") ||
    fallbackPrefix;
  const sLbl = startLabel || (periodStartYm ? formatShortYm_(periodStartYm) : "");
  const eLbl = endLabel || (periodEndYm ? formatShortYm_(periodEndYm) : "");
  if (sLbl && eLbl) return `${fyShort} (${sLbl} – ${eLbl})`;
  if (sLbl || eLbl) return `${fyShort} (${sLbl || eLbl})`;
  return fyShort;
}

/**
 * Replaces leading internal FY slot prefixes (`"FY1"`, `"FY2"`, `"Year 0"`, etc.)
 * in corporation tax period labels with the true calendar FY (e.g. `"FY26"`),
 * preserving any parenthetical date range suffix.
 */
export function sanitizeInternalFyPeriodLabel(rawLabel, { periodStartYm = "", periodEndYm = "" } = {}) {
  const clean = String(rawLabel || "").trim();
  const fyShort =
    deriveCalendarFyLabelFromEndYm(periodEndYm, "") ||
    deriveCalendarFyLabelFromStartYm(periodStartYm, "");

  if (!clean) {
    if (fyShort && periodStartYm && periodEndYm) {
      return formatCorpTaxPeriodLabel({ periodStartYm, periodEndYm });
    }
    return fyShort || "";
  }

  if (LEADING_INTERNAL_FY_RE.test(clean) && fyShort) {
    const replaced = clean.replace(LEADING_INTERNAL_FY_RE, fyShort);
    return replaced.trim();
  }

  return clean;
}
