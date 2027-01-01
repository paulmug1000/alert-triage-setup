/**
 * ============================================================================
 * PIPELINE PAST-DATE SHIFT HELPERS (Browser & Server Safe)
 * ============================================================================
 * Pure JS helpers replicating the verbatim `PipeCalcs!EQ` / `PipeCalcs!ER`
 * (`moveCrmDatesIfPast` / `KeyInfo!$F$19`) date-push logic from
 * `services/calcEngine/jobVectors.js` (`computeParentJobDatesAndMonths_`) so
 * every Pulse Portal and PMA UI surface, filter, KPI card, sort, and export
 * can display the corrected (whole-month snapped) dates with a subtle shift
 * indicator and hover tooltip — WITHOUT mutating stored `start_date` /
 * `end_date` in Supabase or Google Sheets.
 *
 * ZERO server-only imports. Sentence case copy only. Zero spreadsheet jargon.
 * ============================================================================
 */

import { isNoEndDateSentinel } from "./helpers.js";

const MS_PER_DAY = 86400000;
const EXCEL_EPOCH_UTC_MS = Date.UTC(1899, 11, 30); // Excel serial 0 = 1899-12-30
const MONTH_ABBR_LOWER = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const MONTH_INDEX_BY_ABBR = new Map(MONTH_ABBR_LOWER.map((abbr, idx) => [abbr, idx + 1]));

function daysInUtcMonth_(year, month1) {
  return new Date(Date.UTC(year, month1, 0)).getUTCDate();
}

function utcYmdToSerial_(year, month1, day = 1) {
  return Math.round((Date.UTC(year, month1 - 1, day) - EXCEL_EPOCH_UTC_MS) / MS_PER_DAY);
}

function excelSerialToYmd_(serial) {
  const n = Number(serial);
  if (!Number.isFinite(n)) return null;
  const dt = new Date(EXCEL_EPOCH_UTC_MS + Math.trunc(n) * MS_PER_DAY);
  return {
    year: dt.getUTCFullYear(),
    month1: dt.getUTCMonth() + 1,
    day: dt.getUTCDate(),
  };
}

function eomonthSerial_(serial, monthOffset = 0) {
  const ymd = excelSerialToYmd_(serial);
  if (!ymd) return null;
  const targetMs = Date.UTC(ymd.year, ymd.month1 - 1 + Math.trunc(monthOffset) + 1, 0);
  return Math.round((targetMs - EXCEL_EPOCH_UTC_MS) / MS_PER_DAY);
}

function edateSerial_(serial, monthOffset = 0) {
  const ymd = excelSerialToYmd_(serial);
  if (!ymd) return null;
  const totalMonths = ymd.year * 12 + (ymd.month1 - 1) + Math.trunc(monthOffset);
  const targetYear = Math.floor(totalMonths / 12);
  const targetMonth1 = (((totalMonths % 12) + 12) % 12) + 1;
  const maxDay = daysInUtcMonth_(targetYear, targetMonth1);
  return utcYmdToSerial_(targetYear, targetMonth1, Math.min(ymd.day, maxDay));
}

function monthStartSerial_(serial) {
  const prevEnd = eomonthSerial_(serial, -1);
  return prevEnd === null ? null : prevEnd + 1;
}

function datedifMonthsAndDays_(startSerial, endSerial) {
  const s = excelSerialToYmd_(startSerial);
  const e = excelSerialToYmd_(endSerial);
  if (!s || !e || endSerial < startSerial) return { m: 0, md: 0 };

  let m = (e.year - s.year) * 12 + (e.month1 - s.month1);
  if (e.day < s.day) {
    m -= 1;
  }
  if (m < 0) m = 0;

  const anchor = edateSerial_(startSerial, m);
  const md = anchor !== null ? Math.max(0, Math.trunc(endSerial) - anchor) : 0;
  return { m, md };
}

/**
 * Returns today's calendar date in Europe/London as `"YYYY-MM-DD"`, matching
 * `getLondonTodaySerial_` in `services/calcEngine/jobVectors.js`.
 */
export function getLondonTodayYmd(nowDate = new Date()) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/London",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(nowDate);
  const y = parts.find((p) => p.type === "year")?.value || "1970";
  const m = parts.find((p) => p.type === "month")?.value || "01";
  const d = parts.find((p) => p.type === "day")?.value || "01";
  return `${y}-${m}-${d}`;
}

/**
 * Converts an integer Excel UTC serial to `"YYYY-MM-DD"`.
 */
export function serialToIsoYmd(serial) {
  const ymd = excelSerialToYmd_(serial);
  if (!ymd) return "";
  return `${ymd.year}-${String(ymd.month1).padStart(2, "0")}-${String(ymd.day).padStart(2, "0")}`;
}

/**
 * Parses ISO `YYYY-MM-DD`, UK `DD/MM/YYYY` or `DD-MM-YYYY`, `D-Mmm-YY` /
 * `DD-Mmm-YYYY`, month-year `Mmm-YY`, Date, or Excel serials (`30000..100000`)
 * to an integer Excel UTC serial (or `null` if blank / sentinel / invalid).
 */
export function parseAnyJobDateToSerial(val) {
  if (val === null || val === undefined || val === "") return null;
  if (typeof val === "number") {
    if (!Number.isFinite(val) || val < 30000 || val > 100000) return null;
    return Math.trunc(val);
  }
  if (val instanceof Date) {
    if (Number.isNaN(val.getTime())) return null;
    return utcYmdToSerial_(val.getUTCFullYear(), val.getUTCMonth() + 1, val.getUTCDate());
  }
  const s = String(val).trim();
  if (!s || s === "—" || s === "-" || isNoEndDateSentinel(s)) return null;

  // Numeric serial stored as string
  if (/^\d+(\.\d+)?$/.test(s)) {
    const n = Number(s);
    return Number.isFinite(n) && n >= 30000 && n <= 100000 ? Math.trunc(n) : null;
  }

  // ISO YYYY-MM-DD (optionally with timestamp)
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T\s].*)?$/);
  if (m) {
    const y = Number(m[1]);
    const mo = Number(m[2]);
    const d = Number(m[3]);
    if (mo >= 1 && mo <= 12 && d >= 1 && d <= daysInUtcMonth_(y, mo)) return utcYmdToSerial_(y, mo, d);
    return null;
  }

  // UK DD/MM/YYYY or DD/MM/YY or DD-MM-YYYY
  m = s.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})$/);
  if (m) {
    const d = Number(m[1]);
    const mo = Number(m[2]);
    let y = Number(m[3]);
    if (y < 100) y += y >= 70 ? 1900 : 2000;
    if (mo >= 1 && mo <= 12 && d >= 1 && d <= daysInUtcMonth_(y, mo)) return utcYmdToSerial_(y, mo, d);
    return null;
  }

  // D-MMM-YY / D-MMM-YYYY / D MMM YYYY
  m = s.match(/^(\d{1,2})[\s\-\/]+([A-Za-z]{3,9})[\s\-\/]+(\d{2,4})$/);
  if (m) {
    const d = Number(m[1]);
    const mo = MONTH_INDEX_BY_ABBR.get(m[2].slice(0, 3).toLowerCase());
    let y = Number(m[3]);
    if (y < 100) y += y >= 70 ? 1900 : 2000;
    if (mo && d >= 1 && d <= daysInUtcMonth_(y, mo)) return utcYmdToSerial_(y, mo, d);
    return null;
  }

  // MMM-YY / MMM YY / MMM YYYY
  m = s.match(/^([A-Za-z]{3,9})[\s\-\/]+(\d{2,4})$/);
  if (m) {
    const mo = MONTH_INDEX_BY_ABBR.get(m[1].slice(0, 3).toLowerCase());
    let y = Number(m[2]);
    if (y < 100) y += y >= 70 ? 1900 : 2000;
    if (mo) return utcYmdToSerial_(y, mo, 1);
  }

  // ISO YYYY-MM
  m = s.match(/^(\d{4})-(\d{1,2})$/);
  if (m) {
    const y = Number(m[1]);
    const mo = Number(m[2]);
    if (mo >= 1 && mo <= 12) return utcYmdToSerial_(y, mo, 1);
  }

  // Strict anchored fallback for US/RFC English month-name dates only (rejects "TBC 2025", "Q2 2025", etc.)
  const EN_MO = "(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\\.?";
  const EN_WD = "(?:Mon(?:day)?|Tue(?:sday)?|Wed(?:nesday)?|Thu(?:rsday)?|Fri(?:day)?|Sat(?:urday)?|Sun(?:day)?)";
  const TIME_TAIL = "(?:[T\\s]\\d{1,2}:\\d{2}(?::\\d{2}(?:\\.\\d+)?)?(?:\\s*(?:AM|PM|Z|GMT|UTC|[+-]\\d{2}:?\\d{2}))?)?";
  const strictRe1 = new RegExp(`^(${EN_MO})\\s+(\\d{1,2}),?\\s+(\\d{4}|\\d{2})${TIME_TAIL}$`, "i");
  const strictRe2 = new RegExp(`^${EN_WD},?\\s+(\\d{1,2})\\s+(${EN_MO})\\s+(\\d{4})${TIME_TAIL}$`, "i");
  const strictRe3 = new RegExp(`^${EN_WD}\\s+(${EN_MO})\\s+(\\d{1,2})\\s+(\\d{4})${TIME_TAIL}$`, "i");
  let sm = s.match(strictRe1);
  if (sm) {
    const mo = MONTH_INDEX_BY_ABBR.get(sm[1].slice(0, 3).toLowerCase());
    const d = Number(sm[2]);
    let y = Number(sm[3]);
    if (y < 100) y += y >= 70 ? 1900 : 2000;
    return mo && d >= 1 && d <= daysInUtcMonth_(y, mo) ? utcYmdToSerial_(y, mo, d) : null;
  }
  sm = s.match(strictRe2);
  if (sm) {
    const d = Number(sm[1]);
    const mo = MONTH_INDEX_BY_ABBR.get(sm[2].slice(0, 3).toLowerCase());
    const y = Number(sm[3]);
    return mo && d >= 1 && d <= daysInUtcMonth_(y, mo) ? utcYmdToSerial_(y, mo, d) : null;
  }
  sm = s.match(strictRe3);
  if (sm) {
    const mo = MONTH_INDEX_BY_ABBR.get(sm[1].slice(0, 3).toLowerCase());
    const d = Number(sm[2]);
    const y = Number(sm[3]);
    return mo && d >= 1 && d <= daysInUtcMonth_(y, mo) ? utcYmdToSerial_(y, mo, d) : null;
  }
  return null;
}

function normalizeLikelihoodDecimal_(val) {
  if (val === null || val === undefined || val === "") return 0;
  if (typeof val === "number") {
    if (!Number.isFinite(val)) return 0;
    return val > 1 ? val / 100 : val;
  }
  const s = String(val).trim();
  if (!s) return 0;
  const hasPct = s.includes("%");
  const n = parseFloat(s.replace(/[%,\s]/g, ""));
  if (!Number.isFinite(n)) return 0;
  return hasPct || n > 1 ? n / 100 : n;
}

function isCopiedFlag_(val) {
  if (val === true || val === 1) return true;
  if (typeof val === "string") return /^(yes|y|true|1)$/i.test(val.trim());
  return false;
}

/**
 * Verbatim replication of `computeParentJobDatesAndMonths_` from
 * `services/calcEngine/jobVectors.js` to determine whether an unconfirmed
 * pipeline job's dates are pushed forward by `moveCrmDatesIfPast` settings.
 *
 * Returns whole-month snapped ISO dates (`1st` of pushed start month through
 * end of pushed end month) when pushed, while keeping `"No end date"` intact.
 */
export function computePipelinePushedDates({
  jobType = "Project",
  startDate = "",
  endDate = "",
  noEndDate = false,
  likelihoodPct = 0,
  copiedToConfirmed = false,
  dateRules = null,
  isPipeline = false,
  todayYmd = "",
} = {}) {
  const rawStartStr = startDate !== null && startDate !== undefined ? String(startDate).trim() : "";
  const rawEndStr = endDate !== null && endDate !== undefined ? String(endDate).trim() : "";
  const resolvedNoEnd = Boolean(noEndDate || isNoEndDateSentinel(rawEndStr));

  const unshifted = {
    isDatePushed: false,
    isStartDatePushed: false,
    isEndDatePushed: false,
    displayStartDate: rawStartStr,
    displayEndDate: rawEndStr,
    rawStartDate: rawStartStr,
    rawEndDate: rawEndStr,
    pushedStartDate: "",
    pushedEndDate: "",
  };

  if (!isPipeline || isCopiedFlag_(copiedToConfirmed)) return unshifted;

  const normLikelihood = normalizeLikelihoodDecimal_(likelihoodPct);
  if (!(normLikelihood > 0)) return unshifted;

  const jtRaw = String(jobType || "").trim();
  const jtLower = (jtRaw || "Project").toLowerCase();
  const isProject = jtLower === "project";
  const isRetainer = jtLower === "retainer";

  const alSerial = parseAnyJobDateToSerial(rawStartStr);
  if (alSerial === null) return unshifted;

  const effTodayYmd = todayYmd || getLondonTodayYmd();
  const todaySerial = parseAnyJobDateToSerial(effTodayYmd);
  if (todaySerial === null) return unshifted;

  const rules = dateRules && typeof dateRules === "object" ? dateRules : {};

  // origStart via AL date adjustment rule (identical to jobVectors.js)
  const currMStart = monthStartSerial_(alSerial);
  const currMEnd = eomonthSerial_(alSerial, 0);
  const nextMStart = currMEnd + 1;
  const alYmd = excelSerialToYmd_(alSerial);
  const daysInStartM = daysInUtcMonth_(alYmd.year, alYmd.month1);
  const daysLeft = nextMStart - alSerial;

  let origStart = currMStart;
  if (isProject) {
    const f15 = String(rules.projectStartDate ?? rules.project_start_date ?? "Raw dates").trim();
    if (f15 === "5-day adjust") origStart = alYmd.day > daysInStartM - 5 ? nextMStart : currMStart;
    else if (f15 === "10-day adjust") origStart = alYmd.day > daysInStartM - 10 ? nextMStart : currMStart;
    else if (f15 === "15-day adjust") origStart = alYmd.day > daysInStartM - 15 ? nextMStart : currMStart;
  } else {
    const f17 = String(rules.retainerDates ?? rules.retainer_dates ?? "Raw dates").trim();
    if (f17 === "10-day min") origStart = daysLeft >= 10 ? currMStart : nextMStart;
    else if (f17 === "15-day min") origStart = daysLeft >= 15 ? currMStart : nextMStart;
    else if (f17 === "20-day min") origStart = daysLeft >= 20 ? currMStart : nextMStart;
  }

  let eqSerial = origStart;
  const todayMStart = monthStartSerial_(todaySerial);
  if (origStart !== null && todayMStart !== null && origStart < todayMStart) {
    const f19 = String(rules.moveCrmDatesIfPast ?? rules.move_crm_dates_if_past ?? "").trim();
    const todayYmdParts = excelSerialToYmd_(todaySerial);
    const nextTodayMStart = eomonthSerial_(todaySerial, 0) + 1;
    if (f19 === "Yes - to curr month") eqSerial = todayMStart;
    else if (f19 === "Yes - to next month") eqSerial = nextTodayMStart;
    else if (f19 === "Yes - to m+2") eqSerial = eomonthSerial_(todaySerial, 1) + 1;
    else if (f19 === "Yes - curr if before 20th") eqSerial = todayYmdParts.day < 20 ? todayMStart : nextTodayMStart;
  }

  // Strictly false unless moveCrmDatesIfPast actually shifted eqSerial past origStart
  if (eqSerial === null || origStart === null || !(eqSerial > origStart)) {
    return unshifted;
  }

  const pushedStartDate = serialToIsoYmd(eqSerial);
  const amSerial = resolvedNoEnd ? null : parseAnyJobDateToSerial(rawEndStr);

  if (resolvedNoEnd || amSerial === null) {
    return {
      isDatePushed: true,
      isStartDatePushed: true,
      isEndDatePushed: false,
      displayStartDate: pushedStartDate,
      displayEndDate: rawEndStr,
      rawStartDate: rawStartStr,
      rawEndDate: rawEndStr,
      pushedStartDate,
      pushedEndDate: "",
    };
  }

  let erSerial = null;
  if (isProject) {
    const mEnd = eomonthSerial_(amSerial, 0);
    const prevMEnd = eomonthSerial_(amSerial, -1);
    const amYmd = excelSerialToYmd_(amSerial);
    const f16 = String(rules.projectEndDate ?? rules.project_end_date ?? "Raw dates").trim();
    let calcEnd = mEnd;
    if (f16 === "5-day adjust") calcEnd = amYmd.day <= 5 ? prevMEnd : mEnd;
    else if (f16 === "10-day adjust") calcEnd = amYmd.day <= 10 ? prevMEnd : mEnd;
    else if (f16 === "15-day adjust") calcEnd = amYmd.day <= 15 ? prevMEnd : mEnd;

    const eqY = excelSerialToYmd_(eqSerial);
    const origY = excelSerialToYmd_(origStart);
    const mShift = (eqY.year - origY.year) * 12 + (eqY.month1 - origY.month1);
    const effectiveEnd = eomonthSerial_(edateSerial_(calcEnd, mShift), 0);
    erSerial = effectiveEnd < eqSerial ? eomonthSerial_(eqSerial, 0) : effectiveEnd;
  } else if (isRetainer || jtLower !== "") {
    const s = alSerial;
    const eRaw = amSerial;
    const e = eRaw < s ? edateSerial_(s, 1) : eRaw;
    const { m, md } = datedifMonthsAndDays_(s, e);
    const f18 = String(rules.retainerDur ?? rules.retainer_dur ?? "Raw date rounding").trim();
    let calcVal = m;
    if (f18 === "Raw date rounding") calcVal = Math.round(m + md / 30.4167);
    else if (f18 === "Any day down bias") calcVal = m;
    else if (f18 === "25-day down bias") calcVal = m + (md > 25 ? 1 : 0);
    else if (f18 === "20-day down bias") calcVal = m + (md > 20 ? 1 : 0);
    else if (f18 === "10-day up bias") calcVal = m + (md >= 10 ? 1 : 0);
    else if (f18 === "5-day up bias") calcVal = m + (md >= 5 ? 1 : 0);
    else if (f18 === "Any day up bias") calcVal = m + (md > 0 ? 1 : 0);

    const esMonths = Math.max(1, calcVal);
    const calcEnd = eomonthSerial_(edateSerial_(monthStartSerial_(eqSerial), esMonths - 1), 0);
    erSerial = calcEnd < eqSerial ? eomonthSerial_(eqSerial, 0) : calcEnd;
  }

  const pushedEndDate = erSerial !== null ? serialToIsoYmd(erSerial) : "";
  const isEndDatePushed = Boolean(pushedEndDate);

  return {
    isDatePushed: true,
    isStartDatePushed: true,
    isEndDatePushed,
    displayStartDate: pushedStartDate,
    displayEndDate: isEndDatePushed ? pushedEndDate : rawEndStr,
    rawStartDate: rawStartStr,
    rawEndDate: rawEndStr,
    pushedStartDate,
    pushedEndDate,
  };
}

/**
 * Resolves display and raw dates across all Pulse Portal, PMA, Commission,
 * Scenario, Explore Jobs, and Invoice/Direct-Cost attached-job shapes.
 */
export function resolveJobDisplayDates(job, { dateRules = null, todayYmd = "" } = {}) {
  const empty = {
    isDatePushed: false,
    isStartDatePushed: false,
    isEndDatePushed: false,
    displayStartDate: "",
    displayEndDate: "",
    rawStartDate: "",
    rawEndDate: "",
    pushedStartDate: "",
    pushedEndDate: "",
  };
  if (!job || typeof job !== "object") return empty;

  const firstRow = Array.isArray(job.rows) && job.rows.length > 0 ? job.rows[0] : null;
  const baseStart =
    job.jobStartDate !== undefined && job.startDate === undefined
      ? (job.jobStartDate || "")
      : (job.startDate ?? firstRow?.startDate ?? "");
  const baseEnd =
    job.jobEndDate !== undefined && job.endDate === undefined
      ? (job.jobEndDate || "")
      : (job.endDate ?? firstRow?.endDate ?? "");
  const baseNoEnd = Boolean(
    job.noEndDate ?? job.jobNoEndDate ?? firstRow?.noEndDate ?? false
  );

  if (job.isDatePushed === true) {
    const rawStartDate = job.rawStartDate !== undefined ? (job.rawStartDate || "") : baseStart;
    const rawEndDate = job.rawEndDate !== undefined ? (job.rawEndDate || "") : baseEnd;
    const displayStartDate = job.pushedStartDate || baseStart;
    const resolvedNoEnd = Boolean(
      baseNoEnd || isNoEndDateSentinel(rawEndDate) || isNoEndDateSentinel(baseEnd)
    );
    const hasExplicitPushedEnd = typeof job.pushedEndDate === "string" && Boolean(job.pushedEndDate.trim());
    const isAttachedSummaryShape = job.pushedEndDate === undefined && job.rawEndDate !== undefined;
    const isEndDatePushed = Boolean(
      !resolvedNoEnd &&
        rawEndDate &&
        !isNoEndDateSentinel(rawEndDate) &&
        (hasExplicitPushedEnd ||
          (isAttachedSummaryShape && parseAnyJobDateToSerial(rawEndDate) !== null && rawEndDate !== baseEnd))
    );
    const displayEndDate = isEndDatePushed ? (job.pushedEndDate || baseEnd) : baseEnd;

    return {
      isDatePushed: true,
      isStartDatePushed: Boolean(displayStartDate),
      isEndDatePushed,
      displayStartDate,
      displayEndDate,
      rawStartDate,
      rawEndDate,
      pushedStartDate: displayStartDate,
      pushedEndDate: isEndDatePushed ? displayEndDate : "",
    };
  }

  if (dateRules && job.isDatePushed === undefined) {
    const typeLabel = String(job.type || job.tabType || job.tabName || job.status || "").trim().toLowerCase();
    const isPipeline = typeLabel === "pipeline";
    if (isPipeline) {
      const jt =
        job.projectRetainer ||
        firstRow?.projectRetainer ||
        (job.isRetainer ? "Retainer" : "Project");
      const lik =
        job.likelihoodNum !== undefined
          ? job.likelihoodNum
          : job.likelihoodPct !== undefined
            ? job.likelihoodPct
            : (job.likelihood ?? firstRow?.likelihood ?? 0);
      const copied = job.copied ?? job.copiedToConf ?? job.copiedToConfirmed ?? firstRow?.copiedToConf ?? false;
      return computePipelinePushedDates({
        jobType: jt,
        startDate: baseStart,
        endDate: baseEnd,
        noEndDate: baseNoEnd,
        likelihoodPct: lik,
        copiedToConfirmed: copied,
        dateRules,
        isPipeline: true,
        todayYmd,
      });
    }
  }

  return {
    isDatePushed: false,
    isStartDatePushed: false,
    isEndDatePushed: false,
    displayStartDate: baseStart,
    displayEndDate: baseEnd,
    rawStartDate: baseStart,
    rawEndDate: baseEnd,
    pushedStartDate: "",
    pushedEndDate: "",
  };
}

/**
 * Builds sentence-case, non-spreadsheet tooltip copy describing the original
 * stored date(s) for a pushed-forward pipeline job.
 */
export function buildPushedDateTooltip({
  kind = "single",
  rawDateFormatted = "",
  rawStartFormatted = "",
  rawEndFormatted = "",
  isEndPushed = false,
} = {}) {
  if (kind === "range") {
    const cleanStart = String(rawStartFormatted || "").trim();
    const cleanEnd = String(rawEndFormatted || "").trim();
    if (isEndPushed && cleanStart && cleanStart !== "—" && cleanEnd && cleanEnd !== "—") {
      return `Pushed forward from ${cleanStart} – ${cleanEnd} based on pipeline past-date settings`;
    }
    if (cleanStart && cleanStart !== "—") {
      return `Start date pushed forward from ${cleanStart} based on pipeline past-date settings`;
    }
    return "Pushed forward based on pipeline past-date settings";
  }

  const cleanDate = String(rawDateFormatted || "").trim();
  if (cleanDate && cleanDate !== "—") {
    return `Pushed forward from ${cleanDate} based on pipeline past-date settings`;
  }
  return "Pushed forward based on pipeline past-date settings";
}

/**
 * Returns conditional pushed-date spread fields (`{}` when unshifted) so
 * backend DTO builders stay compact and parity-identical.
 */
export function buildPushedDateFields(params) {
  const m = computePipelinePushedDates(params);
  if (!m.isDatePushed) return {};
  return {
    isDatePushed: true,
    pushedStartDate: m.pushedStartDate,
    ...(m.isEndDatePushed ? { pushedEndDate: m.pushedEndDate } : {}),
  };
}

/**
 * Copies already-computed pushed-date fields from a job object (`{}` if none).
 */
export function copyPushedDateFields(job) {
  if (!job?.isDatePushed) return {};
  return {
    isDatePushed: true,
    pushedStartDate: job.pushedStartDate || "",
    ...(job.pushedEndDate ? { pushedEndDate: job.pushedEndDate } : {}),
  };
}

/**
 * Resolves display and raw summary dates for attached jobs in Portal Invoices
 * and Direct Costs payloads without duplicating date-shift branching.
 *
 * @param {any} job
 * @param {{ seriesBounds?: any, parseYmd?: (v: any) => string, formatRange?: (opts: any) => string, fallbackStartYmd?: string }} [opts]
 */
export function resolveAttachedJobDateSummary(
  job,
  {
    seriesBounds = null,
    parseYmd = (v) => String(v || ""),
    formatRange = () => "",
    fallbackStartYmd = "",
  } = {}
) {
  const effDates = resolveJobDisplayDates(job);
  const isSummaryDatePushed = Boolean(!seriesBounds && effDates.isDatePushed);
  const noEndDate = seriesBounds ? seriesBounds.noEndDate : Boolean(job.noEndDate || isNoEndDateSentinel(job.endDate));
  const rawStartDate = isSummaryDatePushed ? parseYmd(effDates.rawStartDate) : "";
  const rawEndDate = isSummaryDatePushed ? (noEndDate ? "No end date" : parseYmd(effDates.rawEndDate)) : "";
  const rawDateRangeLabel = isSummaryDatePushed ? formatRange({ startDate: rawStartDate, endDate: rawEndDate, noEndDate }) : "";
  const startDate = seriesBounds ? seriesBounds.startDate : (isSummaryDatePushed ? parseYmd(effDates.displayStartDate) : fallbackStartYmd);
  const endDate = noEndDate ? "No end date" : (seriesBounds ? seriesBounds.endDate : parseYmd(isSummaryDatePushed ? effDates.displayEndDate : job.endDate));
  const dateRangeLabel = formatRange({ startDate, endDate, noEndDate });
  return {
    startDate,
    endDate,
    noEndDate,
    dateRangeLabel,
    pushedFields: isSummaryDatePushed ? { isDatePushed: true, rawStartDate, rawEndDate, rawDateRangeLabel } : {},
  };
}
