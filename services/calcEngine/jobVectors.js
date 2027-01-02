/**
 * ============================================================================
 * PULSE PHASE 9A-1: PURE RELATIONAL JOB VECTORS & CALCS ROLLUPS ENGINE
 * ============================================================================
 * Replicates 100% verbatim Excel / Google Sheets logic for:
 *   - ConfCalcs & PipeCalcs (`computeJobVectors`) with unlimited 1:N invoices/expenses
 *   - Calcs (`computeCalcsRollups`) — revenue, income, direct costs, cashflow, VAT,
 *     invoice-date net, bookings, Lead Sources, Retainer/Project & PL1..PL4 splits
 *   - Outgoings Row 226 Recharged Expenses Recovery (`computeRechargedExpensesByMonth`)
 *   - OutgNotes -> Monthly!$FW -> Outgoings Row 243 Contractor Cash Schedule
 *     (`computeContractorCashScheduleFromEntries`)
 *   - Job-level Monthly Client Breakdown (`computeMonthlyClientBreakdown`)
 *
 * Strictly zero 2D grid reads, zero A1 notation evaluation, zero Google Sheets API calls.
 * ============================================================================
 */

import { evaluateSemanticFormula } from "../semanticFormulaService.js";
import { resolveEffectiveTrancheDateYmd } from "../../utils/paymentTranchesEngine.js";
import {
  buildJobDeliveryMonthsList,
  compileJobRecognitionSchedule,
} from "../../utils/jobRecognitionScheduleEngine.js";
import {
  normalizeRateTiers,
  readRetainerPeriodLifecycle,
  resolveEffectiveTierForYm,
} from "../../utils/retainerLifecycleEngine.js";
import {
  extractJobBookingsMeta,
  computeScheduledBookedTotalsForJob,
} from "../../utils/bookingAdjustmentsEngine.js";
import { isWave10DirectCostsV2Active, resolveDirectCostsSettings } from "./wave10DirectCostsVersion.js";
import {
  applyDualDirectCostRollupsToMonth,
  resolveJobDualDirectCostsV2,
  resolveWave10UnifiedRetainerChildDc_,
  splitChildExpensesByCategory,
} from "./directCostsV2Helpers.js";

if (typeof window !== "undefined") {
  throw new Error("calcEngine/jobVectors.js is server-only and must not be imported in client code.");
}

const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MS_PER_DAY = 86400000;
const EXCEL_EPOCH_UTC_MS = Date.UTC(1899, 11, 30); // Excel serial 0 = 1899-12-30 (post-1900 leap bug alignment)
export const NO_END_DATE_SERIAL = utcYmdToSerial(2050, 12, 31); // DATE(2050,12,31) = 55153

const MONTH_ABBR_LOWER = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const MONTH_INDEX_BY_ABBR = new Map(MONTH_ABBR_LOWER.map((abbr, idx) => [abbr, idx + 1]));

// ============================================================================
// UTC EXCEL DATE MATH HELPERS (exported for salariesCalc.js & Stage 9A-2)
// ============================================================================

export function daysInUtcMonth(year, month1) {
  return new Date(Date.UTC(year, month1, 0)).getUTCDate();
}

export function utcYmdToSerial(year, month1, day = 1) {
  return Math.round((Date.UTC(year, month1 - 1, day) - EXCEL_EPOCH_UTC_MS) / MS_PER_DAY);
}

export function excelSerialToUtcDate(serial) {
  const n = Number(serial);
  if (!Number.isFinite(n)) return null;
  return new Date(EXCEL_EPOCH_UTC_MS + Math.trunc(n) * MS_PER_DAY);
}

export function excelSerialToYmd(serial) {
  const dt = excelSerialToUtcDate(serial);
  if (!dt) return null;
  return {
    year: dt.getUTCFullYear(),
    month1: dt.getUTCMonth() + 1,
    day: dt.getUTCDate(),
  };
}

export function formatSerialMmmYy(serial) {
  const ymd = excelSerialToYmd(serial);
  if (!ymd) return "";
  return `${MONTH_ABBR_LOWER[ymd.month1 - 1]}-${String(ymd.year).slice(-2)}`;
}

export function eomonthSerial(serial, monthOffset = 0) {
  const ymd = excelSerialToYmd(serial);
  if (!ymd) return null;
  // Date.UTC(year, month0 + offset + 1, 0) gives last day of target month cleanly across negative/positive offsets
  const targetMs = Date.UTC(ymd.year, ymd.month1 - 1 + Math.trunc(monthOffset) + 1, 0);
  return Math.round((targetMs - EXCEL_EPOCH_UTC_MS) / MS_PER_DAY);
}

export function edateSerial(serial, monthOffset = 0) {
  const ymd = excelSerialToYmd(serial);
  if (!ymd) return null;
  const totalMonths = ymd.year * 12 + (ymd.month1 - 1) + Math.trunc(monthOffset);
  const targetYear = Math.floor(totalMonths / 12);
  const targetMonth1 = ((totalMonths % 12) + 12) % 12 + 1;
  const maxDay = daysInUtcMonth(targetYear, targetMonth1);
  return utcYmdToSerial(targetYear, targetMonth1, Math.min(ymd.day, maxDay));
}

export function monthStartSerial(serial) {
  const prevEnd = eomonthSerial(serial, -1);
  return prevEnd === null ? null : prevEnd + 1;
}

/**
 * Exact Excel / Google Sheets `DATEDIF(startSerial, endSerial, "m")` and `"md"`.
 */
export function datedifMonthsAndDays(startSerial, endSerial) {
  const s = excelSerialToYmd(startSerial);
  const e = excelSerialToYmd(endSerial);
  if (!s || !e || endSerial < startSerial) return { m: 0, md: 0 };

  let m = (e.year - s.year) * 12 + (e.month1 - s.month1);
  if (e.day < s.day) {
    m -= 1;
  }
  if (m < 0) m = 0;

  // Remaining whole days after advancing `m` whole months from `startSerial`
  const anchor = edateSerial(startSerial, m);
  const md = anchor !== null ? Math.max(0, Math.trunc(endSerial) - anchor) : 0;
  return { m, md };
}

/**
 * Parses Excel serials, ISO strings, UK DD/MM/YYYY, or D-MMM-YY / D MMM YYYY strings to integer UTC serial.
 */
export function parseDateToExcelSerial(val) {
  if (val === null || val === undefined || val === "") return null;
  if (typeof val === "number") {
    if (!Number.isFinite(val) || val <= 0) return null;
    return Math.trunc(val);
  }
  if (val instanceof Date) {
    if (Number.isNaN(val.getTime())) return null;
    return utcYmdToSerial(val.getUTCFullYear(), val.getUTCMonth() + 1, val.getUTCDate());
  }
  const s = String(val).trim();
  if (!s || s === "—" || s === "-" || /^(?:tbc|tbd|n\/?a|unknown|pending|no end date)\b/i.test(s) || /^q[1-4]\b/i.test(s)) return null;
  if (/^\d+(\.\d+)?$/.test(s)) {
    const n = Number(s);
    return Number.isFinite(n) && n > 10000 ? Math.trunc(n) : null;
  }
  const toSerialIfValid = (y, mo, d) => {
    const yr = y < 100 ? y + (y >= 70 ? 1900 : 2000) : y;
    return mo >= 1 && mo <= 12 && d >= 1 && d <= daysInUtcMonth(yr, mo) ? utcYmdToSerial(yr, mo, d) : null;
  };
  let m = s.match(/^\/Date\((-?\d+)(?:[+-]\d{4})?\)\/$/i);
  if (m) {
    const d = new Date(Number(m[1]));
    return Number.isNaN(d.getTime()) ? null : utcYmdToSerial(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
  }
  m = s.match(/^(\d{4})[-\/](\d{1,2})[-\/](\d{1,2})(?:[T\s].*)?$/);
  if (m) return toSerialIfValid(Number(m[1]), Number(m[2]), Number(m[3]));
  m = s.match(/^(\d{4})[-\/](\d{1,2})$/);
  if (m) return toSerialIfValid(Number(m[1]), Number(m[2]), 1);
  m = s.match(/^(\d{1,2})[\/\-](\d{4})$/);
  if (m) return toSerialIfValid(Number(m[2]), Number(m[1]), 1);
  m = s.match(UK_DATE_TIME_RE);
  if (m) return toSerialIfValid(Number(m[3]), Number(m[2]), Number(m[1]));
  m = s.match(DMY_ALPHA_TIME_RE);
  if (m) {
    const mo = MONTH_INDEX_BY_ABBR.get(m[2].slice(0, 3).toLowerCase());
    return mo ? toSerialIfValid(Number(m[3]), mo, Number(m[1])) : null;
  }
  m = s.match(/^([A-Za-z]{3,9})\.?[\s\-\/]+(\d{2,4})$/);
  if (m) {
    const mo = MONTH_INDEX_BY_ABBR.get(m[1].slice(0, 3).toLowerCase());
    return mo ? toSerialIfValid(Number(m[2]), mo, 1) : null;
  }
  // Strict anchored fallback for US/RFC English month-name dates only (rejects "TBC 2025", "Q2 2025", etc.)
  const sm = s.match(STRICT_EN_DATE_US_RE);
  if (sm) {
    const mo = MONTH_INDEX_BY_ABBR.get(sm[1].slice(0, 3).toLowerCase());
    return mo ? toSerialIfValid(Number(sm[3]), mo, Number(sm[2])) : null;
  }
  const rfc = s.match(STRICT_EN_DATE_RFC_RE);
  if (rfc) {
    const mo = MONTH_INDEX_BY_ABBR.get(rfc[2].slice(0, 3).toLowerCase());
    return mo ? toSerialIfValid(Number(rfc[3]), mo, Number(rfc[1])) : null;
  }
  const wd = s.match(STRICT_EN_DATE_WD_RE);
  if (wd) {
    const mo = MONTH_INDEX_BY_ABBR.get(wd[1].slice(0, 3).toLowerCase());
    return mo ? toSerialIfValid(Number(wd[3]), mo, Number(wd[2])) : null;
  }
  return null;
}

const EN_MO_RE_SRC = "(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\\.?";
const EN_WD_RE_SRC = "(?:Mon(?:day)?|Tue(?:sday)?|Wed(?:nesday)?|Thu(?:rsday)?|Fri(?:day)?|Sat(?:urday)?|Sun(?:day)?)";
const EN_TIME_TAIL_SRC = "(?:[T\\s]+\\d{1,2}:\\d{2}(?::\\d{2}(?:\\.\\d+)?)?(?:\\s*(?:AM|PM))?(?:\\s*(?:Z|GMT|UTC)?\\s*(?:[+-]\\d{2}:?\\d{2})?)?(?:\\s*\\([^)]{1,80}\\))?)?";
const UK_DATE_TIME_RE = new RegExp(`^(\\d{1,2})[\\/\\-](\\d{1,2})[\\/\\-](\\d{2,4})${EN_TIME_TAIL_SRC}$`, "i");
const DMY_ALPHA_TIME_RE = new RegExp(`^(\\d{1,2})[\\s\\-\\/]+([A-Za-z]{3,9})\\.?[\\s\\-\\/]+(\\d{2,4})${EN_TIME_TAIL_SRC}$`, "i");
const STRICT_EN_DATE_US_RE = new RegExp(`^(?:${EN_WD_RE_SRC},?\\s+)?(${EN_MO_RE_SRC})\\s+(\\d{1,2}),?\\s+(\\d{4}|\\d{2})${EN_TIME_TAIL_SRC}$`, "i");
const STRICT_EN_DATE_RFC_RE = new RegExp(`^(?:${EN_WD_RE_SRC},?\\s+)?(\\d{1,2})\\s+(${EN_MO_RE_SRC})\\s+(\\d{4})${EN_TIME_TAIL_SRC}$`, "i");
const STRICT_EN_DATE_WD_RE = new RegExp(`^${EN_WD_RE_SRC}\\s+(${EN_MO_RE_SRC})\\s+(\\d{1,2})\\s+(\\d{4})${EN_TIME_TAIL_SRC}$`, "i");

// ============================================================================
// INTERNAL NUMERIC / FORMULA / SPLIT HELPERS
// ============================================================================

export function toNum_(val, fallback = 0) {
  if (typeof val === "number") return Number.isFinite(val) ? val : fallback;
  if (val === null || val === undefined || val === "") return fallback;
  const cleaned = String(val).replace(/[£$€,\s]/g, "").trim();
  if (!cleaned) return fallback;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : fallback;
}

function resolveScalarOrPureFormula_(scalarVal, formulaStr, fallback = 0) {
  if (typeof scalarVal === "number" && Number.isFinite(scalarVal)) return scalarVal;
  if (scalarVal !== null && scalarVal !== undefined && String(scalarVal).trim() !== "") {
    const n = toNum_(scalarVal, NaN);
    if (Number.isFinite(n)) return n;
  }
  const f = String(formulaStr || "").trim();
  if (f.startsWith("=")) {
    const evalRes = evaluateSemanticFormula(f, null, { strictNoSheetCoords: false });
    if (evalRes.ok && Number.isFinite(evalRes.value)) return evalRes.value;
  }
  return fallback;
}

export function isYes_(val) {
  return String(val ?? "").trim().toLowerCase() === "yes";
}

export function roundHalfAway_(n, decimals = 0) {
  const x = Number(n) || 0;
  const factor = decimals === 0 ? 1 : 10 ** decimals;
  const res = ((x < 0 ? -1 : 1) * Math.round(Math.abs(x) * factor)) / factor;
  return Object.is(res, -0) ? 0 : res;
}

function round2_(n) {
  return roundHalfAway_(n, 2);
}

/**
 * Resolves full IEEE-754 float precision for repeating fractions (e.g. 1/3, 1/11) when
 * Postgres `numeric(14,2)` truncated the stored scalar, while ensuring any post-sync user
 * edit to the relational scalar always wins over stale `semantic_formulas._exact`,
 * `rawCells`, or `field_formulas`.
 */
export function resolveFullPrecisionAmount_(scalarVal, formulaStr, rawCells, rawCellIdx, fallback = 0, exactFloatVal = undefined) {
  const scalarNum = resolveScalarOrPureFormula_(scalarVal, formulaStr, fallback);
  const s2 = round2_(scalarNum);
  if (typeof exactFloatVal === "number" && Number.isFinite(exactFloatVal) && Math.abs(round2_(exactFloatVal) - s2) < 1e-6) {
    return exactFloatVal;
  }
  const f = String(formulaStr || "").trim();
  if (f.startsWith("=")) {
    const ev = evaluateSemanticFormula(f, null, { strictNoSheetCoords: false });
    if (ev.ok && Number.isFinite(ev.value) && Math.abs(round2_(ev.value) - s2) < 1e-6) {
      return ev.value;
    }
  }
  if (rawCells && typeof rawCells === "object") {
    const rc = Array.isArray(rawCells)
      ? rawCellIdx >= 0 && rawCellIdx < rawCells.length
        ? rawCells[rawCellIdx]
        : undefined
      : Object.prototype.hasOwnProperty.call(rawCells, String(rawCellIdx))
        ? rawCells[String(rawCellIdx)]
        : undefined;
    if (typeof rc === "number" && Number.isFinite(rc) && Math.abs(round2_(rc) - s2) < 1e-6) {
      return rc;
    }
  }
  return scalarNum;
}

/**
 * Extracts all `mmm-yy : amount` values from a `[Split]` string into a prototype-safe Map.
 * Matches Google Sheets: `REGEXEXTRACT(LOWER(str), LOWER(TEXT(m_start, "mmm-yy")) & "\s*:\s*(-?[0-9\.]+)")`.
 */
export function parseSplitTagMap(rawText) {
  const s = String(rawText ?? "").trim();
  const map = new Map();
  if (!/^\[split\]/i.test(s)) return map;
  const lower = s.toLowerCase();
  const re = /\b([a-z]{3}-\d{2})\s*:\s*(-?[0-9.]+)/g;
  let m;
  while ((m = re.exec(lower)) !== null) {
    const tag = m[1];
    if (!map.has(tag)) {
      const val = Number(m[2]);
      if (Number.isFinite(val)) map.set(tag, val);
    }
  }
  return map;
}

export function normalizePlCode_(productLineRaw) {
  const s = String(productLineRaw ?? "").trim();
  if (!s) return "PL1";
  const m = /^PL([1-9]\d*)(?:\b|[^0-9])/i.exec(s);
  if (m) return `PL${m[1]}`;
  return s.slice(0, 3) || "PL1";
}

export function normalizeLikelihoodPct_(val, tabType) {
  if (tabType === "confirmed") return 1;
  const n = toNum_(val, 0);
  if (!Number.isFinite(n)) return 0;
  // Relational storage stores percentages as decimals (0.75, 1), but defend against 0..100 raw entries if formula or string was "75%"
  if (typeof val === "string" && val.includes("%")) return n / 100;
  return n;
}

function buildStreamEntry_(amount, startSerial, endSerial, vatAmount = 0) {
  return {
    amount: Number.isFinite(amount) ? amount : 0,
    vatAmount: Number.isFinite(vatAmount) ? vatAmount : 0,
    startSerial,
    endSerial,
  };
}

function streamMatchesMonth_(entry, mStart, mEnd) {
  if (!entry || entry.startSerial === null || entry.endSerial === null) return false;
  // Replicates Sheets: SUMIF(endCol, ">="&mStart, val) - SUMIF(startCol, ">"&mEnd, val)
  // Exact equality check for intervals [start, end] overlapping [mStart, mEnd]:
  return entry.endSerial >= mStart && entry.startSerial <= mEnd;
}

export function computeParentJobDatesAndMonths_({ jobType, alSerial, amSerial, likelihoodPct, copiedToConfirmed, dateRules, isPipeline, todaySerial }) {
  const jtLower = jobType.toLowerCase();
  const isProject = jtLower === "project";
  const isRetainer = jtLower === "retainer";

  if (alSerial === null) {
    return { eqSerial: null, erSerial: null, esMonths: 0 };
  }

  // EQ = Start month (AL date adjustment rule)
  const currMStart = monthStartSerial(alSerial);
  const currMEnd = eomonthSerial(alSerial, 0);
  const nextMStart = currMEnd + 1;
  const alYmd = excelSerialToYmd(alSerial);
  const daysInStartM = daysInUtcMonth(alYmd.year, alYmd.month1);
  const daysLeft = nextMStart - alSerial;

  let origStart = currMStart;
  if (isProject) {
    const f15 = String(dateRules.projectStartDate || "Raw dates").trim();
    if (f15 === "5-day adjust") origStart = alYmd.day > daysInStartM - 5 ? nextMStart : currMStart;
    else if (f15 === "10-day adjust") origStart = alYmd.day > daysInStartM - 10 ? nextMStart : currMStart;
    else if (f15 === "15-day adjust") origStart = alYmd.day > daysInStartM - 15 ? nextMStart : currMStart;
  } else {
    const f17 = String(dateRules.retainerDates || "Raw dates").trim();
    if (f17 === "10-day min") origStart = daysLeft >= 10 ? currMStart : nextMStart;
    else if (f17 === "15-day min") origStart = daysLeft >= 15 ? currMStart : nextMStart;
    else if (f17 === "20-day min") origStart = daysLeft >= 20 ? currMStart : nextMStart;
  }

  let eqSerial = origStart;
  // Verbatim PipeCalcs!EQ2 KeyInfo!$F$19 (`moveCrmDatesIfPast`) logic
  if (isPipeline && jtLower !== "" && todaySerial !== null && likelihoodPct > 0 && !copiedToConfirmed) {
    const todayMStart = monthStartSerial(todaySerial);
    if (origStart < todayMStart) {
      const f19 = String(dateRules.moveCrmDatesIfPast || "").trim();
      const todayYmd = excelSerialToYmd(todaySerial);
      const nextTodayMStart = eomonthSerial(todaySerial, 0) + 1;
      if (f19 === "Yes - to curr month") eqSerial = todayMStart;
      else if (f19 === "Yes - to next month") eqSerial = nextTodayMStart;
      else if (f19 === "Yes - to m+2") eqSerial = eomonthSerial(todaySerial, 1) + 1;
      else if (f19 === "Yes - curr if before 20th") eqSerial = todayYmd.day < 20 ? todayMStart : nextTodayMStart;
    }
  }

  if (amSerial === null) {
    return { eqSerial, erSerial: null, esMonths: 0 };
  }

  let erSerial = null;
  let esMonths = 0;

  if (isProject) {
    // For Projects, calc_end depends on AM + F16; PipeCalcs shifts by m_shift = months(EQ) - months(origStart)
    const mEnd = eomonthSerial(amSerial, 0);
    const prevMEnd = eomonthSerial(amSerial, -1);
    const amYmd = excelSerialToYmd(amSerial);
    const f16 = String(dateRules.projectEndDate || "Raw dates").trim();
    let calcEnd = mEnd;
    if (f16 === "5-day adjust") calcEnd = amYmd.day <= 5 ? prevMEnd : mEnd;
    else if (f16 === "10-day adjust") calcEnd = amYmd.day <= 10 ? prevMEnd : mEnd;
    else if (f16 === "15-day adjust") calcEnd = amYmd.day <= 15 ? prevMEnd : mEnd;

    let effectiveEnd = calcEnd;
    if (isPipeline && eqSerial !== origStart) {
      const eqY = excelSerialToYmd(eqSerial);
      const origY = excelSerialToYmd(origStart);
      const mShift = (eqY.year - origY.year) * 12 + (eqY.month1 - origY.month1);
      effectiveEnd = eomonthSerial(edateSerial(calcEnd, mShift), 0);
    }

    erSerial = effectiveEnd < eqSerial ? eomonthSerial(eqSerial, 0) : effectiveEnd;

    const s = eqSerial;
    const eRaw = erSerial;
    const e = eRaw < s ? edateSerial(s, 1) : eRaw;
    const { m, md } = datedifMonthsAndDays(s, e);
    esMonths = Math.max(1, Math.round(m + md / 30.4167));
  } else if (isRetainer || jtLower !== "") {
    // For Retainers (and non-Project parent rows), ES depends on AL + AM + F18; ER depends on EQ + ES
    const s = alSerial;
    const eRaw = amSerial;
    const e = eRaw < s ? edateSerial(s, 1) : eRaw;
    const { m, md } = datedifMonthsAndDays(s, e);
    const f18 = String(dateRules.retainerDur || "Raw date rounding").trim();
    let calcVal = m;
    if (f18 === "Raw date rounding") calcVal = Math.round(m + md / 30.4167);
    else if (f18 === "Any day down bias") calcVal = m;
    else if (f18 === "25-day down bias") calcVal = m + (md > 25 ? 1 : 0);
    else if (f18 === "20-day down bias") calcVal = m + (md > 20 ? 1 : 0);
    else if (f18 === "10-day up bias") calcVal = m + (md >= 10 ? 1 : 0);
    else if (f18 === "5-day up bias") calcVal = m + (md >= 5 ? 1 : 0);
    else if (f18 === "Any day up bias") calcVal = m + (md > 0 ? 1 : 0);

    esMonths = Math.max(1, calcVal);
    const calcEnd = eomonthSerial(edateSerial(monthStartSerial(eqSerial), esMonths - 1), 0);
    erSerial = calcEnd < eqSerial ? eomonthSerial(eqSerial, 0) : calcEnd;
  }

  return { eqSerial, erSerial, esMonths };
}

function buildInvoicesAndExpensesMaps_(invoices = [], expenses = [], retainerPeriods = []) {
  const periodsByJobId = new Map();
  const periodById = new Map();
  for (const p of retainerPeriods || []) {
    if (!p?.id) continue;
    periodById.set(p.id, p);
    if (!periodsByJobId.has(p.job_id)) periodsByJobId.set(p.job_id, []);
    periodsByJobId.get(p.job_id).push(p);
  }

  const invByJob = new Map();
  for (const inv of invoices || []) {
    if (!inv?.job_id) continue;
    if (!invByJob.has(inv.job_id)) invByJob.set(inv.job_id, []);
    invByJob.get(inv.job_id).push(inv);
  }

  const expByJob = new Map();
  for (const exp of expenses || []) {
    if (!exp?.job_id) continue;
    if (!expByJob.has(exp.job_id)) expByJob.set(exp.job_id, []);
    expByJob.get(exp.job_id).push(exp);
  }

  return { periodsByJobId, periodById, invByJob, expByJob };
}

// ============================================================================
// JOB COSTING SEMANTIC SCALAR RESOLUTION
// ============================================================================

const JC_SCALAR_COL_BY_FIELD_ = {
  jc_job_revenue: 8,
  jc_contractor_costs: 10,
  jc_equiv_days: 12,
  jc_equiv_contractor_costs: 13,
  jc_contractor_costs_check: 14,
  jc_external_costs: 16,
  jc_prop_succ_fee_pct: 19,
  jc_prop_succ_fee_amt: 20,
  jc_col_x: 23,
  jc_col_y: 24,
  revenue: 32,
  direct_costs: 33,
};

const UNRESOLVED_SEMANTIC_SENTINEL_ = Symbol("unresolved_semantic");

function resolveJobFieldForSemantic_(job, f) {
  const colIdx = Object.prototype.hasOwnProperty.call(JC_SCALAR_COL_BY_FIELD_, f)
    ? JC_SCALAR_COL_BY_FIELD_[f]
    : null;

  if (job && Object.prototype.hasOwnProperty.call(job, f)) {
    const raw = job[f];
    if (raw === "" || raw === null || raw === undefined) return { ok: true, value: 0 };
    const nLoose = typeof raw === "number" ? raw : toNum_(raw, NaN);
    if (colIdx !== null && Number.isFinite(nLoose)) {
      return {
        ok: true,
        value: resolveFullPrecisionAmount_(
          raw,
          job?.field_formulas?.[f],
          job?.raw_scalars,
          colIdx,
          0,
          job?.semantic_formulas?._exact?.[f]
        ),
      };
    }
    return { ok: true, value: Number.isFinite(Number(raw)) ? Number(raw) : raw };
  }

  const computedVal = job?.semantic_formulas?._computed?.[f];
  if (computedVal !== "" && computedVal !== null && computedVal !== undefined) {
    return {
      ok: true,
      value: Number.isFinite(Number(computedVal)) ? Number(computedVal) : computedVal,
    };
  }

  const exactV = job?.semantic_formulas?._exact?.[f];
  if (typeof exactV === "number" && Number.isFinite(exactV)) {
    return { ok: true, value: exactV };
  }

  if (colIdx !== null && job?.raw_scalars && typeof job.raw_scalars === "object") {
    const rsVal = Array.isArray(job.raw_scalars)
      ? colIdx < job.raw_scalars.length
        ? job.raw_scalars[colIdx]
        : undefined
      : Object.prototype.hasOwnProperty.call(job.raw_scalars, String(colIdx))
        ? job.raw_scalars[String(colIdx)]
        : undefined;
    if (rsVal !== "" && rsVal !== null && rsVal !== undefined) {
      return {
        ok: true,
        value: Number.isFinite(Number(rsVal)) ? Number(rsVal) : rsVal,
      };
    }
  }

  return { ok: false, value: 0 };
}

function resolveJobCostingScalarSemantic_(job, targetField, tenantKeyInfo, baseFallback, visiting = new Set()) {
  const semForm = job?.semantic_formulas?.[targetField];
  if (typeof semForm !== "string" || !semForm.trim().startsWith("=")) return baseFallback;
  if (visiting.has(targetField)) return baseFallback;
  visiting.add(targetField);
  try {
    let usedKeyInfoOrJc = false;
    let unresolved = false;
    const ev = evaluateSemanticFormula(
      semForm,
      (refKey) => {
        const keyStr = String(refKey || "");
        if (keyStr.startsWith("keyinfo.")) {
          const k = keyStr.slice("keyinfo.".length);
          if (!PROTOTYPE_KEYS.has(k) && tenantKeyInfo && Object.prototype.hasOwnProperty.call(tenantKeyInfo, k)) {
            if (k === "standard_charge_out_rate" || k === "contractor_day_rate") usedKeyInfoOrJc = true;
            const raw = tenantKeyInfo[k];
            return raw === "" || raw === null || raw === undefined ? 0 : Number.isFinite(Number(raw)) ? Number(raw) : raw;
          }
          unresolved = true;
          return 0;
        }
        if (keyStr.startsWith("job.")) {
          const f = keyStr.slice("job.".length);
          if (f.startsWith("jc_")) usedKeyInfoOrJc = true;
          if (!PROTOTYPE_KEYS.has(f)) {
            const fieldFallback = resolveJobFieldForSemantic_(job, f);
            const subSem = job?.semantic_formulas?.[f];
            if (typeof subSem === "string" && subSem.trim().startsWith("=")) {
              const subVal = resolveJobCostingScalarSemantic_(
                job,
                f,
                tenantKeyInfo,
                fieldFallback.ok ? fieldFallback.value : UNRESOLVED_SEMANTIC_SENTINEL_,
                visiting
              );
              if (subVal === UNRESOLVED_SEMANTIC_SENTINEL_) {
                unresolved = true;
                return 0;
              }
              return subVal;
            }
            if (fieldFallback.ok) return fieldFallback.value;
          }
          unresolved = true;
          return 0;
        }
        unresolved = true;
        return 0;
      },
      { strictNoSheetCoords: false }
    );
    if (!unresolved && usedKeyInfoOrJc && ev.ok && typeof ev.value === "number" && Number.isFinite(ev.value)) {
      return ev.value;
    }
  } finally {
    visiting.delete(targetField);
  }
  return baseFallback;
}

// ============================================================================
// CORE VECTOR ENGINE: ConfCalcs / PipeCalcs
// ============================================================================

/**
 * Computes verbatim `ConfCalcs` / `PipeCalcs` row vectors from relational tables.
 */
export function getLondonTodaySerial_(nowDate = new Date()) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/London",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(nowDate);
  const y = Number(parts.find((p) => p.type === "year")?.value);
  const m = Number(parts.find((p) => p.type === "month")?.value);
  const d = Number(parts.find((p) => p.type === "day")?.value);
  return utcYmdToSerial(y, m, d);
}

export function computeJobVectors({
  jobs = [],
  invoices = [],
  expenses = [],
  retainerPeriods = [],
  retainerSeries = [],
  retainerRateTiers = [],
  tenantKeyInfo = /** @type {Record<string, any>} */ ({}),
  tabType = "confirmed",
  asOfDate = null,
  allowPipelineOverflow = true,
  useLegacyRetainerSlot1Only = false,
  paymentTranches = [],
  jobRecognitionSchedules = [],
} = {}) {
  const isPipeline = String(tabType || "confirmed").toLowerCase() === "pipeline";
  const rateTiersBySeriesId = new Map();
  for (const rt of Array.isArray(retainerRateTiers) ? retainerRateTiers : []) {
    const sid = rt?.retainer_series_id ?? rt?.retainerSeriesId;
    if (!sid) continue;
    if (!rateTiersBySeriesId.has(sid)) rateTiersBySeriesId.set(sid, []);
    rateTiersBySeriesId.get(sid).push(rt);
  }
  const schedulesByJobId = new Map();
  for (const s of Array.isArray(jobRecognitionSchedules) ? jobRecognitionSchedules : []) {
    if (!s || !s.job_id) continue;
    if (!schedulesByJobId.has(s.job_id)) schedulesByJobId.set(s.job_id, []);
    schedulesByJobId.get(s.job_id).push(s);
  }
  const tranchesByInvId = new Map();
  const tranchesByExpId = new Map();
  for (const t of Array.isArray(paymentTranches) ? paymentTranches : []) {
    if (!t) continue;
    if (t.domain === "ar_invoice" && t.job_invoice_id) {
      if (!tranchesByInvId.has(t.job_invoice_id)) tranchesByInvId.set(t.job_invoice_id, []);
      tranchesByInvId.get(t.job_invoice_id).push(t);
    } else if (t.domain === "ap_job_expense" && t.job_expense_id) {
      if (!tranchesByExpId.has(t.job_expense_id)) tranchesByExpId.set(t.job_expense_id, []);
      tranchesByExpId.get(t.job_expense_id).push(t);
    }
  }
  const todaySerial = asOfDate !== null && asOfDate !== undefined
    ? parseDateToExcelSerial(asOfDate)
    : getLondonTodaySerial_();
  const vatRate = toNum_(tenantKeyInfo.vat_rate, 0.2);
  const noEndDateRetainerMonths = Math.max(
    1,
    Math.trunc(
      toNum_(
        tenantKeyInfo.no_end_date_retainer_months ?? tenantKeyInfo.date_adjustment_rules?.noEndDateRetainerMonths,
        18
      )
    )
  );
  const dateRules = tenantKeyInfo.date_adjustment_rules || {};

  const { periodsByJobId, periodById, invByJob, expByJob } = buildInvoicesAndExpensesMaps_(
    invoices,
    expenses,
    retainerPeriods
  );
  const seriesById = new Map(
    (retainerSeries || []).filter((s) => s?.id).map((s) => [s.id, s])
  );

  const sortedJobs = [...(jobs || [])]
    .filter((j) => {
      const jt = String(j?.tab_type || tabType).toLowerCase();
      return jt === (isPipeline ? "pipeline" : "confirmed");
    })
    .sort((a, b) => {
      const ra = Number(a.sheet_row_num) || Number(a.sort_order) || 0;
      const rb = Number(b.sheet_row_num) || Number(b.sort_order) || 0;
      return ra - rb;
    });

  const vectors = [];

  for (const job of sortedJobs) {
    const customerName = String(job.customer_name || "").trim();
    const jobName = String(job.job_name || "").trim();
    const jobType = String(job.job_type || "").trim();
    const jtLower = jobType.toLowerCase();
    const isProject = jtLower === "project";
    const isRetainer = jtLower === "retainer";

    if (!customerName && !jobName && !jobType) continue;

    const jobFormulas = job.field_formulas || {};
    const jobExact = job.semantic_formulas?._exact || {};
    const baseRevenue = resolveFullPrecisionAmount_(job.revenue, jobFormulas.revenue, job.raw_scalars, 32, 0, jobExact.revenue);
    const baseDirectCosts = resolveFullPrecisionAmount_(job.direct_costs, jobFormulas.direct_costs, job.raw_scalars, 33, 0, jobExact.direct_costs);
    const hasKeyInfoRates =
      tenantKeyInfo &&
      (tenantKeyInfo.standard_charge_out_rate !== undefined || tenantKeyInfo.contractor_day_rate !== undefined);
    const primaryCurrency = String(tenantKeyInfo?.primary_currency || "GBP").trim().toUpperCase();
    const jobCurrency = String(job.currency_code || job.raw_scalars?.currencyCode || job.raw_scalars?.currency || "").trim().toUpperCase();
    const rawJobFx = Number(job.fx_rate ?? job.exchange_rate ?? job.currency_rate ?? job.raw_scalars?.exchangeRate ?? job.raw_scalars?.fxRate);
    const fxMult =
      jobCurrency && jobCurrency !== primaryCurrency && Number.isFinite(rawJobFx) && rawJobFx > 0
        ? rawJobFx
        : 1;
    const revenue = (hasKeyInfoRates
      ? resolveJobCostingScalarSemantic_(job, "revenue", tenantKeyInfo, baseRevenue)
      : baseRevenue) * fxMult;
    const v10Job = isWave10DirectCostsV2Active(tenantKeyInfo);
    const v10Dc = v10Job
      ? resolveJobDualDirectCostsV2({ job, revenue, baseDirectCosts, fxMult, tenantKeyInfo, resolveExactFn: resolveFullPrecisionAmount_ })
      : null;
    const directCosts = v10Dc
      ? v10Dc.totalDirectCosts
      : (hasKeyInfoRates
        ? resolveJobCostingScalarSemantic_(job, "direct_costs", tenantKeyInfo, baseDirectCosts)
        : baseDirectCosts) * fxMult;
    const contractorCosts = v10Dc ? v10Dc.contractorCosts : directCosts;
    const passthroughCosts = v10Dc ? v10Dc.passthroughCosts : 0;
    const income = v10Dc ? v10Dc.income : revenue - directCosts;
    const rowVatYes = isYes_(job.vat_applicable);
    const likelihoodPct = normalizeLikelihoodPct_(job.likelihood_pct, isPipeline ? "pipeline" : "confirmed");
    const copiedToConfirmed = isPipeline && isYes_(job.copied_to_confirmed);
    const activeMult = isPipeline ? (copiedToConfirmed ? 0 : 1) : 1;
    const probMult = isPipeline ? likelihoodPct * activeMult : 1;

    const alSerial = parseDateToExcelSerial(job.start_date);
    const amSerial = parseDateToExcelSerial(job.end_date);
    const dateConfSerial = parseDateToExcelSerial(job.date_confirmed);
    const plCode = normalizePlCode_(job.product_line);
    const leadSource = String(job.lead_source || "").trim();
    let hasSplit = Boolean(jobType) && /^\[split\]/i.test(String(job.uneven_split || "").trim());
    let splitMap = hasSplit ? parseSplitTagMap(job.uneven_split) : new Map();
    let directCostSplitMap = new Map();
    let hasCustomDirectCostSplit = false;
    let hasClosedPinSchedule = false;

    const jobScheduleRows =
      isProject && job.id
        ? schedulesByJobId.get(job.id) ||
          (Array.isArray(job?.field_notes?._recognitionSchedule?.rows) &&
          job.field_notes._recognitionSchedule.rows.length > 0
            ? job.field_notes._recognitionSchedule.rows
            : null)
        : null;

    let { eqSerial, erSerial, esMonths } = computeParentJobDatesAndMonths_({
      jobType,
      alSerial,
      amSerial,
      likelihoodPct,
      copiedToConfirmed,
      dateRules,
      isPipeline,
      todaySerial,
    });

    let compiledSchedule = null;
    let hasCompiledCustomSchedule = false;
    if (jobScheduleRows && jobScheduleRows.length > 0 && isProject) {
      const effStartYmd = eqSerial !== null ? excelSerialToYmd(eqSerial) : null;
      const effEndYmd = erSerial !== null ? excelSerialToYmd(erSerial) : null;
      const schedStartRaw = effStartYmd
        ? `${effStartYmd.year}-${String(effStartYmd.month1).padStart(2, "0")}-${String(effStartYmd.day).padStart(2, "0")}`
        : job.start_date;
      const schedEndRaw = effEndYmd
        ? `${effEndYmd.year}-${String(effEndYmd.month1).padStart(2, "0")}-${String(effEndYmd.day).padStart(2, "0")}`
        : job.end_date;
      const baseSchedMonths = buildJobDeliveryMonthsList(schedStartRaw, schedEndRaw, {
        noEndDate: Boolean(job.no_end_date),
      });
      const schedMonthByYm = new Map(baseSchedMonths.map((m) => [m.periodYm, m]));
      for (const sr of jobScheduleRows) {
        const sYm = String(sr?.period_ym ?? sr?.periodYm ?? "").trim().slice(0, 7);
        if (/^\d{4}-\d{2}$/.test(sYm) && !schedMonthByYm.has(sYm)) {
          const [sy, sm] = sYm.split("-").map(Number);
          const dEnd = new Date(Date.UTC(sy, sm, 0)).getUTCDate();
          const labelShort = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][sm - 1];
          schedMonthByYm.set(sYm, {
            periodYm: sYm,
            mmmYyLabel: `${labelShort} ${String(sy).slice(-2)}`,
            mmmYyKey: `${labelShort.toLowerCase()}-${String(sy).slice(-2)}`,
            daysInMonth: dEnd,
            overlapDays: dEnd,
          });
        }
      }
      const alignedSchedMonths = [...schedMonthByYm.values()].sort((a, b) => a.periodYm.localeCompare(b.periodYm));
      compiledSchedule = compileJobRecognitionSchedule({
        months: alignedSchedMonths,
        scheduleRows: jobScheduleRows,
        totalRevenue: revenue,
        totalDirectCosts: directCosts,
        recognitionMode: job.recognition_mode || job?.field_notes?._recognitionSchedule?.recognitionMode || "custom_schedule",
        directCostPhasingMode: job.direct_cost_phasing_mode || job?.field_notes?._recognitionSchedule?.directCostPhasingMode || "follow_revenue",
        spreadMethod: String(tenantKeyInfo?.revenue_spread_method || "EvenByMonth"),
      });
      hasSplit = compiledSchedule.hasCustomRevenueSplit || compiledSchedule.hasCustomDirectCostSplit;
      hasCompiledCustomSchedule = Boolean(hasSplit);
      splitMap = compiledSchedule.revenueByMmmYyMap;
      directCostSplitMap = compiledSchedule.directCostByMmmYyMap;
      hasCustomDirectCostSplit = compiledSchedule.hasCustomDirectCostSplit;
      hasClosedPinSchedule = compiledSchedule.hasClosedPins;
    }

    // Ensure compiled schedule entries (including pinned closed months and adjusted boundary months) remain inside [eqSerial, erSerial]
    if (compiledSchedule && (hasClosedPinSchedule || hasCompiledCustomSchedule) && compiledSchedule.months.length > 0) {
      const firstYm = compiledSchedule.months[0].periodYm;
      const lastYm = compiledSchedule.months[compiledSchedule.months.length - 1].periodYm;
      const firstSer = parseDateToExcelSerial(`${firstYm}-01`);
      const lastStartSer = parseDateToExcelSerial(`${lastYm}-01`);
      const lastEndSer = lastStartSer !== null ? eomonthSerial(lastStartSer, 0) : null;
      if (firstSer !== null && (eqSerial === null || firstSer < eqSerial)) eqSerial = firstSer;
      if (lastEndSer !== null && (erSerial === null || lastEndSer > erSerial)) erSerial = lastEndSer;
    }

    const etRevPm = esMonths > 0 ? (isProject ? revenue / esMonths : revenue) : isProject ? 0 : revenue;
    const euIncPm = esMonths > 0 ? (isProject ? income / esMonths : income) : isProject ? 0 : income;
    const ewCostPm = etRevPm - euIncPm;

    // Orig active months & flat/orig base metrics (`IT..JC`, supporting EvenByMonth / EvenByDay / EvenByDayFlatMonths)
    let ixOrigMonths = 0;
    if (eqSerial !== null && erSerial !== null) {
      const sY = excelSerialToYmd(eqSerial);
      const eY = excelSerialToYmd(erSerial);
      if (sY && eY) ixOrigMonths = (eY.year * 12 + eY.month1) - (sY.year * 12 + sY.month1) + 1;
    }

    const iyOrigBaseRev =
      (isRetainer ? revenue : isProject && ixOrigMonths > 0 ? revenue / ixOrigMonths : 0) * probMult;
    const izOrigBaseInc =
      (isRetainer ? income : isProject && ixOrigMonths > 0 ? income / ixOrigMonths : 0) * probMult;

    let dayStartSerial = alSerial;
    let dayEndSerial = amSerial;
    if (alSerial !== null && amSerial !== null && eqSerial !== null && erSerial !== null) {
      const origMStart = monthStartSerial(alSerial);
      if (isPipeline && eqSerial !== origMStart) {
        const eqY = excelSerialToYmd(eqSerial);
        const origY = excelSerialToYmd(origMStart);
        if (eqY && origY) {
          const mShift = (eqY.year - origY.year) * 12 + (eqY.month1 - origY.month1);
          dayStartSerial = edateSerial(alSerial, mShift);
          dayEndSerial = edateSerial(amSerial, mShift);
        }
      }
      dayStartSerial = Math.max(dayStartSerial, eqSerial);
      dayEndSerial = Math.min(dayEndSerial, erSerial);
      if (dayEndSerial < dayStartSerial) {
        dayStartSerial = eqSerial;
        dayEndSerial = erSerial;
      }
    }

    const totalDays = dayStartSerial !== null && dayEndSerial !== null ? dayEndSerial - dayStartSerial + 1 : 0;
    let totalFlatMonths = 0;
    if (dayStartSerial !== null && dayEndSerial !== null) {
      const aS = excelSerialToYmd(dayStartSerial);
      const aE = excelSerialToYmd(dayEndSerial);
      const startMStart = monthStartSerial(dayStartSerial);
      const endMStart = monthStartSerial(dayEndSerial);
      const startMDays = daysInUtcMonth(aS.year, aS.month1);
      const endMDays = daysInUtcMonth(aE.year, aE.month1);
      if (startMStart === endMStart) {
        totalFlatMonths = (aE.day - aS.day + 1) / startMDays;
      } else {
        const startMFrac = (startMDays - aS.day + 1) / startMDays;
        const endMFrac = aE.day / endMDays;
        const rawMid = (aE.year * 12 + aE.month1) - (aS.year * 12 + aS.month1) - 1;
        totalFlatMonths = startMFrac + endMFrac + Math.max(0, rawMid);
      }
    }

    // Group job's invoices and expenses cleanly between parent and Fixed-Retainer child periods
    const hasExplicitSlotOrder_ = (v) =>
      v !== null && v !== undefined && v !== "" && Number.isInteger(Number(v));
    const compareItemsOrder_ = (a, b) => {
      const hasOrderA = hasExplicitSlotOrder_(a.slot_order);
      const hasOrderB = hasExplicitSlotOrder_(b.slot_order);
      const hasCoordA = a.row_offset !== null && a.row_offset !== undefined && a.slot_index !== null && a.slot_index !== undefined;
      const hasCoordB = b.row_offset !== null && b.row_offset !== undefined && b.slot_index !== null && b.slot_index !== undefined;
      if (hasOrderA && hasOrderB && Number(a.slot_order) !== Number(b.slot_order)) {
        return Number(a.slot_order) - Number(b.slot_order);
      }
      if (hasCoordA && hasCoordB) {
        return (Number(a.row_offset) || 0) - (Number(b.row_offset) || 0) || (Number(a.slot_index) || 0) - (Number(b.slot_index) || 0);
      }
      return (Number(a.slot_order) || 0) - (Number(b.slot_order) || 0);
    };
    const jobInvs = [...(invByJob.get(job.id) || [])].sort(compareItemsOrder_);
    const jobExps = [...(expByJob.get(job.id) || [])].sort(compareItemsOrder_);
    const jobPeriods = [...(periodsByJobId.get(job.id) || [])].sort(
      (a, b) => (Number(a.period_index) || 0) - (Number(b.period_index) || 0)
    );
    const linkedSeries = job.retainer_series_id ? seriesById.get(job.retainer_series_id) : null;
    const isVariableRetainer = linkedSeries
      ? String(linkedSeries.series_type || "").toLowerCase() === "variable"
      : /^\[varret/i.test(String(job.uneven_split || "").trim());
    const isFixedScheduleRetainer = !isPipeline && isRetainer && !isVariableRetainer;
    const isNonVarRetainer = isRetainer && !isVariableRetainer;
    const rawSeriesTiers = isNonVarRetainer && linkedSeries
      ? (rateTiersBySeriesId.get(linkedSeries.id) ||
          (Array.isArray(linkedSeries?.metadata?._rateTiers) ? linkedSeries.metadata._rateTiers : []))
      : [];
    const normalizedSeriesTiers = isNonVarRetainer && (rawSeriesTiers.length > 0 || linkedSeries)
      ? normalizeRateTiers(rawSeriesTiers, linkedSeries, job)
      : [];

    // Bookings (`HK..HN`): Verbatim legacy baseline + Migration 0088 locked baseline, exclusions & scheduled pipeline totals
    const hkBookStart = dateConfSerial !== null ? monthStartSerial(dateConfSerial) : null;
    const hlBookEnd = dateConfSerial !== null ? eomonthSerial(dateConfSerial, 0) : null;
    const isNoEnd = amSerial === NO_END_DATE_SERIAL || Boolean(job.no_end_date);
    const bookedMonths = isNoEnd ? noEndDateRetainerMonths : esMonths;
    const bookingsMeta = extractJobBookingsMeta(job);
    const hasPipelineCustomSchedule =
      isPipeline &&
      isRetainer &&
      (jobPeriods.length > 0 ||
        normalizedSeriesTiers.length > 0 ||
        Boolean(job.extra_fields?._periodRevenueOverrides && Object.keys(job.extra_fields._periodRevenueOverrides).length > 0) ||
        Boolean(job.extra_fields?._periodDirectCostOverrides && Object.keys(job.extra_fields._periodDirectCostOverrides).length > 0));
    let hmIncBooked = 0;
    let hnRevBooked = 0;
    if (bookingsMeta.excludeFromBookings) {
      hmIncBooked = 0;
      hnRevBooked = 0;
    } else if (!isPipeline && bookingsMeta.hasBaseline) {
      hmIncBooked = bookingsMeta.baselineIncome ?? (isProject ? income : income * bookedMonths);
      hnRevBooked = bookingsMeta.baselineRevenue ?? (isProject ? revenue : revenue * bookedMonths);
    } else if (hasPipelineCustomSchedule) {
      const scheduledBooked = computeScheduledBookedTotalsForJob({
        job,
        periods: jobPeriods,
        rateTiers: normalizedSeriesTiers,
        series: linkedSeries,
        tenantKeyInfo,
        isPipeline: true,
        asOfDate,
      });
      hmIncBooked = scheduledBooked.income;
      hnRevBooked = scheduledBooked.revenue;
    } else {
      hnRevBooked = isProject ? revenue : revenue * bookedMonths;
      hmIncBooked = isProject ? income : income * bookedMonths;
    }
    const useUnifiedPeriodAnchor =
      isFixedScheduleRetainer &&
      (rawSeriesTiers.length > 1 ||
        normalizedSeriesTiers.some((t) => t.tierStatus === "paused") ||
        jobPeriods.some((p) => {
          const lc = readRetainerPeriodLifecycle(p);
          return (
            lc.periodStatus === "paused" ||
            lc.periodStatus === "closed_pin" ||
            Boolean(lc.billingGroupKey) ||
            p?.metadata?.unifiedPeriodAnchor === true
          );
        }));

    const periodKeyByOffset = new Map();
    jobPeriods.forEach((p, idx) => {
      const mo = Number(p.metadata?.sourceRowOffset);
      const off = Number.isInteger(mo) && mo > 0
        ? mo
        : (p.period_index != null && Number.isFinite(Number(p.period_index)) ? Number(p.period_index) : idx) + 1;
      periodKeyByOffset.set(off, `id:${p.id}`);
    });

    const resolvePeriodKey_ = (row) => {
      if (!isFixedScheduleRetainer) return null;
      if (row.retainer_period_id && periodById.has(row.retainer_period_id)) {
        return `id:${row.retainer_period_id}`;
      }
      const ro = Number(row.row_offset);
      if (Number.isInteger(ro) && ro > 0) {
        return periodKeyByOffset.get(ro) || `off:${ro}`;
      }
      return null;
    };

    const isPipelineOverflowItem_ = (row, sortedIdx) => {
      if (!isPipeline) return false;
      // Decision #1 (Phase 12 Stage 3): Include all 1:N Pipeline items in Cashflow and VAT
      // across all modes. Only exclude >3 items if a caller explicitly passes allowPipelineOverflow: false.
      if (allowPipelineOverflow) return false;
      const hasRo = row.row_offset !== null && row.row_offset !== undefined && row.row_offset !== "";
      if (hasRo) return (Number(row.row_offset) || 0) > 0 || (Number(row.slot_index) || 0) >= 3;
      return sortedIdx >= 3;
    };

    const parentInvs = [];
    const childInvsByKey = new Map();
    for (let invIdx = 0; invIdx < jobInvs.length; invIdx++) {
      const inv = jobInvs[invIdx];
      if (isPipelineOverflowItem_(inv, invIdx)) continue;
      const pKey = resolvePeriodKey_(inv);
      if (!pKey) parentInvs.push(inv);
      else {
        if (!childInvsByKey.has(pKey)) childInvsByKey.set(pKey, []);
        childInvsByKey.get(pKey).push(inv);
      }
    }

    const parentExps = [];
    const childExpsByKey = new Map();
    for (let expIdx = 0; expIdx < jobExps.length; expIdx++) {
      const exp = jobExps[expIdx];
      if (isPipelineOverflowItem_(exp, expIdx)) continue;
      const pKey = resolvePeriodKey_(exp);
      if (!pKey) parentExps.push(exp);
      else {
        if (!childExpsByKey.has(pKey)) childExpsByKey.set(pKey, []);
        childExpsByKey.get(pKey).push(exp);
      }
    }

    const buildInvoiceStreams_ = (invList, vatFlag, parentIsRetainerRow, esForRow) => {
      const streams = [];
      for (let idx = 0; idx < invList.length; idx++) {
        const inv = invList[idx];
        const hasExplicitSlot = inv.slot_index !== null && inv.slot_index !== undefined;
        const slotIdx = hasExplicitSlot ? Number(inv.slot_index) || 0 : idx;
        const invExact = inv.semantic_formulas?._exact || {};
        const invCurrency = String(inv?.currency_code || "").trim().toUpperCase();
        const invInHome = Boolean(inv?.accounting_invoice_id || inv?.is_synced || (invCurrency && invCurrency === primaryCurrency));
        const invFx = fxMult !== 1 && !invInHome ? fxMult : 1;
        const amt = resolveFullPrecisionAmount_(inv.amount, inv.field_formulas?.amount, inv.raw_cells, 0, 0, invExact.amount) * invFx;
        const recharged = resolveFullPrecisionAmount_(
          inv.of_which_recharged,
          inv.field_formulas?.of_which_recharged,
          inv.raw_cells,
          5,
          0,
          invExact.of_which_recharged
        ) * invFx;
        const sendSerial = parseDateToExcelSerial(inv.send_date);
        const daysToPay = toNum_(inv.days_to_pay, 0);
        const paySerial = sendSerial !== null ? sendSerial + daysToPay : null;
        const isRecurringPrimary = parentIsRetainerRow && idx === 0 && (!hasExplicitSlot || slotIdx === 0);

        const grossAmt = amt * probMult * (vatFlag ? 1 + vatRate : 1);
        const vatAmt = amt * probMult * (vatFlag ? vatRate : 0);
        const netAmt = amt * probMult;

        const payStart = paySerial !== null ? monthStartSerial(paySerial) : null;
        const payEnd =
          paySerial !== null
            ? isRecurringPrimary
              ? eomonthSerial(paySerial, esForRow <= 1 ? 0 : esForRow - 1)
              : eomonthSerial(paySerial, 0)
            : null;
        const sentStart = sendSerial !== null ? monthStartSerial(sendSerial) : null;
        const sentEnd =
          sendSerial !== null
            ? isPipeline && isRecurringPrimary
              ? eomonthSerial(sendSerial, esForRow === 0 ? 0 : esForRow - 1)
              : eomonthSerial(sendSerial, 0)
            : null;

        const invFallbackTranches =
          Array.isArray(inv?.field_notes?._paymentTranches) && inv.field_notes._paymentTranches.length > 0
            ? inv.field_notes._paymentTranches
            : null;
        const invTranchesSource = inv.id && tranchesByInvId.has(inv.id)
          ? tranchesByInvId.get(inv.id)
          : invFallbackTranches;
        const invTranches = invTranchesSource && invTranchesSource.length > 0
          ? [...invTranchesSource].sort((a, b) => (Number(a.tranche_index) || 0) - (Number(b.tranche_index) || 0))
          : null;
        if (invTranches && invTranches.length > 0 && !isRecurringPrimary) {
          for (let ti = 0; ti < invTranches.length; ti++) {
            const tr = invTranches[ti];
            const tNet = toNum_(tr.amount_net, 0) * invFx * probMult;
            const hasExplicitTrVat = tr.amount_vat !== null && tr.amount_vat !== undefined && tr.amount_vat !== "";
            const tVat = hasExplicitTrVat ? toNum_(tr.amount_vat, 0) * invFx * probMult : (vatFlag ? tNet * vatRate : 0);
            const tGross = tNet + tVat;
            const tPayYmd = resolveEffectiveTrancheDateYmd(tr);
            const tPaySerial = tPayYmd ? parseDateToExcelSerial(tPayYmd) : paySerial;
            const tPayStart = tPaySerial !== null ? monthStartSerial(tPaySerial) : null;
            const tPayEnd = tPaySerial !== null ? eomonthSerial(tPaySerial, 0) : null;
            streams.push({
              invoiceId: inv.id || null,
              trancheId: tr.id || null,
              slotIndex: slotIdx,
              netAmt: ti === 0 ? netAmt : 0,
              rechargedAmt: ti === 0 ? recharged : 0,
              costMonthRaw: ti === 0 ? inv.cost_month || "" : "",
              sendSerial,
              payStart: tPayStart,
              payEnd: tPayEnd,
              sentStart: ti === 0 ? sentStart : null,
              sentEnd: ti === 0 ? sentEnd : null,
              cashGross: buildStreamEntry_(tGross, tPayStart, tPayEnd, tVat),
              vatOnSent: ti === 0 ? buildStreamEntry_(vatAmt, sentStart, sentEnd, vatAmt) : buildStreamEntry_(0, null, null, 0),
              netOnSent: ti === 0 ? buildStreamEntry_(netAmt, sentStart, sentEnd, 0) : buildStreamEntry_(0, null, null, 0),
              netOnPay: buildStreamEntry_(tNet, tPayStart, tPayEnd, 0),
            });
          }
          continue;
        }

        streams.push({
          invoiceId: inv.id || null,
          slotIndex: slotIdx,
          netAmt,
          rechargedAmt: recharged,
          costMonthRaw: inv.cost_month || "",
          sendSerial,
          payStart,
          payEnd,
          sentStart,
          sentEnd,
          cashGross: buildStreamEntry_(grossAmt, payStart, payEnd, vatAmt),
          vatOnSent: buildStreamEntry_(vatAmt, sentStart, sentEnd, vatAmt),
          netOnSent: buildStreamEntry_(netAmt, sentStart, sentEnd, 0),
          netOnPay: buildStreamEntry_(netAmt, payStart, payEnd, 0),
        });
      }
      return streams;
    };

    const buildExpenseStreams_ = (expList, parentIsRetainerRow, esForRow) => {
      const streams = [];
      for (let idx = 0; idx < expList.length; idx++) {
        const exp = expList[idx];
        const hasExplicitSlot = exp.slot_index !== null && exp.slot_index !== undefined;
        const slotIdx = hasExplicitSlot ? Number(exp.slot_index) || 0 : idx;
        const expExact = exp.semantic_formulas?._exact || {};
        const expCurrency = String(exp?.currency_code || "").trim().toUpperCase();
        const expInHome = Boolean(exp?.accounting_direct_cost_id || exp?.is_synced || (expCurrency && expCurrency === primaryCurrency));
        const expFx = fxMult !== 1 && !expInHome ? fxMult : 1;
        const amt = resolveFullPrecisionAmount_(exp.amount, exp.field_formulas?.amount, exp.raw_cells, 1, 0, expExact.amount) * expFx;
        const recSerial = parseDateToExcelSerial(exp.received_date);
        const daysToPay = toNum_(exp.days_to_pay, 0);
        const paySerial = recSerial !== null ? recSerial + daysToPay : null;
        const expVatYes = isYes_(exp.vat_applicable);
        const isRecurringPrimary = parentIsRetainerRow && idx === 0 && (!hasExplicitSlot || slotIdx === 0);

        const grossAmt = amt * probMult * (expVatYes ? 1 + vatRate : 1);
        const vatAmt = amt * probMult * (expVatYes ? vatRate : 0);
        const netAmt = amt * probMult;

        const recStart = recSerial !== null ? monthStartSerial(recSerial) : null;
        const recEnd =
          recSerial !== null
            ? isRecurringPrimary
              ? eomonthSerial(recSerial, esForRow <= 1 ? 0 : esForRow - 1)
              : eomonthSerial(recSerial, 0)
            : null;
        const payStart = paySerial !== null ? monthStartSerial(paySerial) : null;
        const payEnd =
          paySerial !== null
            ? isRecurringPrimary
              ? eomonthSerial(paySerial, esForRow <= 1 ? 0 : esForRow - 1)
              : eomonthSerial(paySerial, 0)
            : null;

        const expFallbackTranches =
          Array.isArray(exp?.field_notes?._paymentTranches) && exp.field_notes._paymentTranches.length > 0
            ? exp.field_notes._paymentTranches
            : null;
        const expTranchesSource = exp.id && tranchesByExpId.has(exp.id)
          ? tranchesByExpId.get(exp.id)
          : expFallbackTranches;
        const expTranches = expTranchesSource && expTranchesSource.length > 0
          ? [...expTranchesSource].sort((a, b) => (Number(a.tranche_index) || 0) - (Number(b.tranche_index) || 0))
          : null;
        if (expTranches && expTranches.length > 0 && !isRecurringPrimary) {
          for (let ti = 0; ti < expTranches.length; ti++) {
            const tr = expTranches[ti];
            const tNet = toNum_(tr.amount_net, 0) * expFx * probMult;
            const hasExplicitTrVat = tr.amount_vat !== null && tr.amount_vat !== undefined && tr.amount_vat !== "";
            const tVat = hasExplicitTrVat ? toNum_(tr.amount_vat, 0) * expFx * probMult : (expVatYes ? tNet * vatRate : 0);
            const tGross = tNet + tVat;
            const tPayYmd = resolveEffectiveTrancheDateYmd(tr);
            const tPaySerial = tPayYmd ? parseDateToExcelSerial(tPayYmd) : paySerial;
            const tPayStart = tPaySerial !== null ? monthStartSerial(tPaySerial) : null;
            const tPayEnd = tPaySerial !== null ? eomonthSerial(tPaySerial, 0) : null;
            streams.push({
              expenseId: exp.id || null,
              trancheId: tr.id || null,
              slotIndex: slotIdx,
              netAmt: ti === 0 ? netAmt : 0,
              cashGross: buildStreamEntry_(tGross, tPayStart, tPayEnd, tVat),
              vatOnRec: ti === 0 ? buildStreamEntry_(vatAmt, recStart, recEnd, vatAmt) : buildStreamEntry_(0, null, null, 0),
              netOnRec: ti === 0 ? buildStreamEntry_(netAmt, recStart, recEnd, 0) : buildStreamEntry_(0, null, null, 0),
            });
          }
          continue;
        }

        streams.push({
          expenseId: exp.id || null,
          slotIndex: slotIdx,
          netAmt,
          cashGross: buildStreamEntry_(grossAmt, payStart, payEnd, vatAmt),
          vatOnRec: buildStreamEntry_(vatAmt, recStart, recEnd, vatAmt),
          netOnRec: buildStreamEntry_(netAmt, recStart, recEnd, 0),
        });
      }
      return streams;
    };

    // Emit Parent Row Vector
    const parentVector = {
      jobId: job.id,
      tabType: isPipeline ? "pipeline" : "confirmed",
      isChildRow: false,
      rowOffset: 0,
      customerName,
      jobName,
      customerJobKey: `${customerName.toLowerCase()}|${jobName.toLowerCase()}`,
      jobType,
      isProject,
      isRetainer,
      plCode,
      leadSource,
      vatApplicable: rowVatYes,
      likelihoodPct,
      copiedToConfirmed,
      activeMult,
      probMult,
      revenue,
      directCosts,
      contractorCosts,
      passthroughCosts,
      income,
      eoRev: revenue,
      epInc: income,
      eqSerial,
      erSerial,
      esMonths,
      etRevPm,
      euIncPm,
      ewCostPm,
      ixOrigMonths,
      iyOrigBaseRev,
      izOrigBaseInc,
      hasSplit,
      splitMap,
      directCostSplitMap,
      hasCustomDirectCostSplit,
      hasCompiledCustomSchedule,
      hasClosedPinSchedule,
      retainerTierFallback:
        useUnifiedPeriodAnchor && normalizedSeriesTiers.length > 0
          ? normalizedSeriesTiers.map((t) => ({
              fromYm: t.effectiveFromYm,
              toYm: t.effectiveToYm || null,
              rev: toNum_(t.monthlyRevenue, 0) * fxMult,
              dc: toNum_(t.monthlyDirectCosts, 0) * fxMult,
              contrDc: t.monthlyContractorCosts != null ? toNum_(t.monthlyContractorCosts, 0) * fxMult : undefined,
              ptDc: t.monthlyPassthroughCosts != null ? toNum_(t.monthlyPassthroughCosts, 0) * fxMult : undefined,
              status: t.tierStatus,
              plCode: normalizePlCode_(t.productLine || job.product_line),
            }))
          : null,
      totalDays,
      totalFlatMonths,
      dayStartSerial,
      dayEndSerial,
      hkBookStart,
      hlBookEnd,
      hmIncBooked,
      hnRevBooked,
      excludeFromBookings: bookingsMeta.excludeFromBookings,
      // Pipeline @% columns
      flRevPmPct: etRevPm * probMult,
      fmIncPmPct: euIncPm * probMult,
      foCostPmPct: (etRevPm - euIncPm) * activeMult * likelihoodPct,
      slot1InvAmount: 0,
      invoiceStreams: buildInvoiceStreams_(parentInvs, rowVatYes, isRetainer, esMonths),
      expenseStreams: buildExpenseStreams_(parentExps, isRetainer, esMonths),
    };
    const pSlot0 = parentVector.invoiceStreams[0];
    parentVector.slot1InvAmount = pSlot0 ? pSlot0.netAmt : 0;
    vectors.push(parentVector);

    // Emit Confirmed Fixed-Retainer Child Row Vectors (never present in Pipeline)
    if (isFixedScheduleRetainer) {
      const childEntries = [];
      const coveredPeriodKeys = new Set();
      jobPeriods.forEach((p, idx) => {
        const key = `id:${p.id}`;
        coveredPeriodKeys.add(key);
        const mo = Number(p.metadata?.sourceRowOffset);
        const off = Number.isInteger(mo) && mo > 0 ? mo : (Number(p.period_index) || idx) + 1;
        childEntries.push({
          sortIdx: p.period_index != null && Number.isFinite(Number(p.period_index)) ? Number(p.period_index) : idx,
          off,
          periodRec: p,
          cInvs: childInvsByKey.get(key) || [],
          cExps: childExpsByKey.get(key) || [],
        });
      });
      for (const key of new Set([...childInvsByKey.keys(), ...childExpsByKey.keys()])) {
        if (coveredPeriodKeys.has(key)) continue;
        const off = key.startsWith("off:") ? parseInt(key.slice(4), 10) : 999999;
        childEntries.push({
          sortIdx: off - 1,
          off,
          periodRec: null,
          cInvs: childInvsByKey.get(key) || [],
          cExps: childExpsByKey.get(key) || [],
        });
      }
      childEntries.sort((a, b) => (a.off - b.off) || (a.sortIdx - b.sortIdx));

      if (useUnifiedPeriodAnchor) {
        const bgAgg = new Map();
        const enrichedEntries = childEntries.map((entry) => {
          const { off, periodRec, cInvs, cExps } = entry;
          const lc = periodRec
            ? readRetainerPeriodLifecycle(periodRec)
            : { rateTierId: null, periodStatus: "active", isManualOverride: false, billingGroupKey: "" };
          const periodYm = String(periodRec?.period_ym || "").trim();
          const tier = periodYm ? resolveEffectiveTierForYm(normalizedSeriesTiers, periodYm) : null;
          let invNetSum = 0;
          for (const inv of cInvs || []) {
            if (!inv) continue;
            const invExact = inv?.semantic_formulas?._exact || {};
            const invCurrency = String(inv?.currency_code || "").trim().toUpperCase();
            const invInHome = Boolean(inv?.accounting_invoice_id || inv?.is_synced || (invCurrency && invCurrency === primaryCurrency));
            const invFx = fxMult !== 1 && !invInHome ? fxMult : 1;
            const gross = resolveFullPrecisionAmount_(inv.amount, inv.field_formulas?.amount, inv.raw_cells, 0, 0, invExact.amount) * invFx;
            const rech = resolveFullPrecisionAmount_(inv.of_which_recharged, inv.field_formulas?.of_which_recharged, inv.raw_cells, 5, 0, invExact.of_which_recharged) * invFx;
            invNetSum += gross - rech;
          }
          const v10ChildDefCat = resolveDirectCostsSettings(tenantKeyInfo).useDirectContractorCosts ? "contractor" : "passthrough";
          const uChildSplit = v10Job
            ? splitChildExpensesByCategory(cExps, { primaryCurrency, fxMult, resolveExactFn: resolveFullPrecisionAmount_, defaultCategory: v10ChildDefCat })
            : null;
          const expSum = uChildSplit
            ? uChildSplit.total
            : (cExps || []).reduce((acc, ex) => {
                const exCurrency = String(ex?.currency_code || "").trim().toUpperCase();
                const exInHome = Boolean(ex?.accounting_direct_cost_id || ex?.is_synced || (exCurrency && exCurrency === primaryCurrency));
                const exFx = fxMult !== 1 && !exInHome ? fxMult : 1;
                return acc + resolveFullPrecisionAmount_(ex.amount, ex.field_formulas?.amount, ex.raw_cells, 1, 0, ex.semantic_formulas?._exact?.amount) * exFx;
              }, 0);
          const expContrSum = uChildSplit ? uChildSplit.contractor : expSum;
          const expPtSum = uChildSplit ? uChildSplit.passthrough : 0;
          const bgKey = lc.billingGroupKey || "";
          const tierMonthlyRevHome = tier?.monthlyRevenue != null ? toNum_(tier.monthlyRevenue, 0) * fxMult : null;
          const periodRevHome = periodRec?.revenue != null ? toNum_(periodRec.revenue, 0) * fxMult : null;
          const basePeriodTargetRev =
            lc.periodStatus === "paused"
              ? 0
              : lc.isManualOverride || lc.periodStatus === "closed_pin" || periodRec?.metadata?.revenueOverridden
                ? (periodRec?.revenue != null ? periodRevHome : (tierMonthlyRevHome ?? revenue))
                : (toNum_(periodRec?.revenue, 0) > 0 ? periodRevHome : (tierMonthlyRevHome ?? revenue));
          const rowInfo = { entry, lc, periodYm, tier, invNetSum, expSum, expContrSum, expPtSum, uChildSplit, bgKey, basePeriodTargetRev };
          if (bgKey) {
            if (!bgAgg.has(bgKey)) {
              bgAgg.set(bgKey, {
                groupNetFee: 0,
                groupHasInvoices: false,
                groupExpSum: 0,
                groupExpContrSum: 0,
                groupExpPtSum: 0,
                groupHasExpenses: false,
                activeMembers: [],
                lockedRevSum: 0,
                unlockedWeightSum: 0,
              });
            }
            const g = bgAgg.get(bgKey);
            if ((cInvs || []).length > 0) {
              g.groupHasInvoices = true;
              g.groupNetFee += invNetSum;
            }
            if ((cExps || []).length > 0) {
              g.groupHasExpenses = true;
              g.groupExpSum += expSum;
              g.groupExpContrSum += expContrSum;
              g.groupExpPtSum += expPtSum;
            }
            if (lc.periodStatus !== "paused") {
              g.activeMembers.push(rowInfo);
              if (lc.periodStatus === "closed_pin" || lc.isManualOverride) {
                g.lockedRevSum += basePeriodTargetRev;
              } else {
                g.unlockedWeightSum += Math.max(0, basePeriodTargetRev);
              }
            }
          }
          return rowInfo;
        });

        for (const info of enrichedEntries) {
          const { entry, lc, periodYm, tier, invNetSum, expSum, uChildSplit, bgKey, basePeriodTargetRev } = info;
          const { off, periodRec, cInvs, cExps } = entry;
          const childVatYes = periodRec ? isYes_(periodRec.vat_applicable) : rowVatYes;
          const cSlot0 = cInvs.find((inv) => inv && (inv.slot_index == null || Number(inv.slot_index) === 0)) || null;
          const cSlot0Exact = cSlot0?.semantic_formulas?._exact || {};
          const cSlot0Currency = String(cSlot0?.currency_code || "").trim().toUpperCase();
          const cSlot0InHome = Boolean(cSlot0?.accounting_invoice_id || cSlot0?.is_synced || (cSlot0Currency && cSlot0Currency === primaryCurrency));
          const cSlot0Fx = fxMult !== 1 && !cSlot0InHome ? fxMult : 1;
          const cAp = cSlot0 ? resolveFullPrecisionAmount_(cSlot0.amount, cSlot0.field_formulas?.amount, cSlot0.raw_cells, 0, 0, cSlot0Exact.amount) * cSlot0Fx : 0;
          const cAu = cSlot0 ? resolveFullPrecisionAmount_(cSlot0.of_which_recharged, cSlot0.field_formulas?.of_which_recharged, cSlot0.raw_cells, 5, 0, cSlot0Exact.of_which_recharged) * cSlot0Fx : 0;
          const cApNet = cAp - cAu;
          const childPlCode = normalizePlCode_(tier?.productLine || periodRec?.product_line || job.product_line);
          let cEq = /^\d{4}-\d{2}$/.test(periodYm) ? parseDateToExcelSerial(`${periodYm}-01`) : null;
          if (cEq === null && eqSerial !== null && eqSerial > 0) cEq = edateSerial(eqSerial, Math.max(0, Number(entry.sortIdx) || 0));
          const cEs = cEq !== null ? 1 : 0;
          const cEr = cEq !== null ? eomonthSerial(cEq, 0) : null;
          let cEt = 0;
          let cEw = 0;
          if (lc.periodStatus === "paused") {
            cEt = 0;
            cEw = 0;
          } else if (bgKey && bgAgg.has(bgKey)) {
            const g = bgAgg.get(bgKey);
            if (lc.periodStatus === "closed_pin" || lc.isManualOverride) {
              cEt = basePeriodTargetRev;
            } else if (g.groupHasInvoices) {
              const openPool = g.groupNetFee - g.lockedRevSum;
              const unlockedCount = g.activeMembers.filter((m) => m.lc.periodStatus !== "closed_pin" && !m.lc.isManualOverride).length;
              cEt = g.unlockedWeightSum > 0 ? openPool * (Math.max(0, basePeriodTargetRev) / g.unlockedWeightSum)
                  : unlockedCount > 0
                    ? openPool / unlockedCount
                    : 0;
            } else {
              cEt = basePeriodTargetRev;
            }
            if (lc.periodStatus === "closed_pin" || lc.isManualOverride || periodRec?.metadata?.directCostOverridden) {
              cEw = toNum_(periodRec?.direct_costs, 0) * fxMult;
            } else if (g.groupHasExpenses && g.activeMembers.length > 0) {
              cEw = g.groupExpSum / g.activeMembers.length;
            } else {
              cEw = toNum_(periodRec?.direct_costs, 0) > 0
                ? toNum_(periodRec.direct_costs, 0) * fxMult
                : (tier?.monthlyDirectCosts != null ? toNum_(tier.monthlyDirectCosts, 0) * fxMult : directCosts);
            }
          } else {
            if (cInvs.length > 0 && lc.periodStatus !== "closed_pin") {
              cEt = invNetSum;
            } else {
              cEt = basePeriodTargetRev;
            }
            if (cExps.length > 0 && lc.periodStatus !== "closed_pin") {
              cEw = expSum;
            } else if (
              lc.isManualOverride ||
              lc.periodStatus === "closed_pin" ||
              periodRec?.metadata?.directCostOverridden ||
              periodRec?.metadata?.unifiedPeriodAnchor === true
            ) {
              cEw = toNum_(periodRec?.direct_costs, 0) * fxMult;
            } else {
              cEw = tier?.monthlyDirectCosts != null ? toNum_(tier.monthlyDirectCosts, 0) * fxMult : directCosts;
            }
          }

          const { contractor: uEwContr, passthrough: uEwPt } = resolveWave10UnifiedRetainerChildDc_({
            v10Job, cEw, cExps, lc, periodRec, bgKey, bgAgg, tier, job, uChildSplit,
            defaultCategory: resolveDirectCostsSettings(tenantKeyInfo).useDirectContractorCosts ? "contractor" : "passthrough",
          });
          const cEu = v10Job ? cEt - uEwPt : cEt - cEw;
          vectors.push({
            jobId: job.id,
            tabType: "confirmed",
            isChildRow: true,
            rowOffset: off,
            periodId: periodRec?.id || null,
            customerName,
            jobName,
            customerJobKey: `${customerName.toLowerCase()}|${jobName.toLowerCase()}`,
            jobType: "",
            isProject: false,
            isRetainer: false,
            plCode: childPlCode,
            leadSource: String(job.lead_source || "").trim(),
            vatApplicable: childVatYes,
            likelihoodPct: 1,
            copiedToConfirmed: false,
            activeMult: 1,
            probMult: 1,
            revenue: 0,
            directCosts: 0,
            income: 0,
            eoRev: 0,
            epInc: 0,
            eqSerial: cEq,
            erSerial: cEr,
            esMonths: cEs,
            etRevPm: cEt,
            euIncPm: cEu,
            ewCostPm: cEw,
            ewContractorPm: uEwContr,
            ewPassthroughPm: uEwPt,
            iyOrigBaseRev: 0,
            izOrigBaseInc: 0,
            hasSplit: false,
            splitMap: new Map(),
            totalDays: 0,
            totalFlatMonths: 0,
            hkBookStart: null,
            hlBookEnd: null,
            hmIncBooked: 0,
            hnRevBooked: 0,
            flRevPmPct: 0,
            fmIncPmPct: 0,
            foCostPmPct: 0,
            slot1InvAmount: cAp,
            slot1InvNetAmount: cApNet,
            periodInvNetAmount: cEt,
            periodInvSpanAmount: cEt,
            hasActiveChildInvoice: true,
            invoiceStreams: buildInvoiceStreams_(cInvs, childVatYes, false, 0),
            expenseStreams: buildExpenseStreams_(cExps, false, 0),
          });
        }
        continue;
      }

      let runningPrevSpanFee = 0;

      for (const entry of childEntries) {
        const { off, periodRec, cInvs, cExps } = entry;
        // When `pulse_retainer_periods` row exists, its `vat_applicable` explicitly stores Confirmed!AI ("" => No VAT);
        // only fall back to parent VAT when no `retainer_periods` record exists for that period.
        const childVatYes = periodRec ? isYes_(periodRec.vat_applicable) : rowVatYes;

        const cSlot0 = cInvs.find((inv) => inv && (inv.slot_index == null || Number(inv.slot_index) === 0)) || null;
        const cSlot0Exact = cSlot0?.semantic_formulas?._exact || {};
        const cSlot0Currency = String(cSlot0?.currency_code || "").trim().toUpperCase();
        const cSlot0InHome = Boolean(cSlot0?.accounting_invoice_id || cSlot0?.is_synced || (cSlot0Currency && cSlot0Currency === primaryCurrency));
        const cSlot0Fx = fxMult !== 1 && !cSlot0InHome ? fxMult : 1;
        const cAp = cSlot0
          ? resolveFullPrecisionAmount_(cSlot0.amount, cSlot0.field_formulas?.amount, cSlot0.raw_cells, 0, 0, cSlot0Exact.amount) * cSlot0Fx
          : 0;
        const cAu = cSlot0
          ? resolveFullPrecisionAmount_(
              cSlot0.of_which_recharged,
              cSlot0.field_formulas?.of_which_recharged,
              cSlot0.raw_cells,
              5,
              0,
              cSlot0Exact.of_which_recharged
            ) * cSlot0Fx
          : 0;
        const cApNet = cAp - cAu;

        let cPeriodNetFee = 0;
        let cPeriodPositiveFee = 0;
        for (const inv of cInvs || []) {
          if (!inv) continue;
          const invExact = inv?.semantic_formulas?._exact || {};
          const invCurrency = String(inv?.currency_code || "").trim().toUpperCase();
          const invInHome = Boolean(inv?.accounting_invoice_id || inv?.is_synced || (invCurrency && invCurrency === primaryCurrency));
          const invFx = fxMult !== 1 && !invInHome ? fxMult : 1;
          const gross = resolveFullPrecisionAmount_(inv.amount, inv.field_formulas?.amount, inv.raw_cells, 0, 0, invExact.amount) * invFx;
          const rech = resolveFullPrecisionAmount_(
            inv.of_which_recharged,
            inv.field_formulas?.of_which_recharged,
            inv.raw_cells,
            5,
            0,
            invExact.of_which_recharged
          ) * invFx;
          const net = gross - rech;
          cPeriodNetFee += net;
          if (net > 0) cPeriodPositiveFee += net;
        }
        const effNetFee = useLegacyRetainerSlot1Only ? cApNet : cPeriodNetFee;
        const effPosFee = useLegacyRetainerSlot1Only ? (cApNet > 0 ? cApNet : 0) : cPeriodPositiveFee;
        const cPeriodSpanFee = effNetFee > 1e-9 ? effNetFee : effPosFee;
        const isRowActive = useLegacyRetainerSlot1Only
          ? (cApNet > 0 && isRetainer)
          : (isRetainer && (effPosFee > 1e-9 || Math.abs(effNetFee) > 1e-9));

        let cEq = null;
        let cEs = 0;
        let cEr = null;
        let cEt = 0;
        let cEu = 0;

        if (isRowActive) {
          const prevM = revenue > 0 ? roundHalfAway_(runningPrevSpanFee / revenue, 0) : 0;
          if (effPosFee > 1e-9) {
            if (eqSerial !== null && eqSerial > 0) {
              cEq = edateSerial(eqSerial, prevM);
            }
          } else {
            // Standalone negative-only credit-note child row: anchor to its invoice send_date month, or previous period
            let sentSer = null;
            for (const inv of cInvs || []) {
              const s = inv?.send_date ? parseDateToExcelSerial(inv.send_date) : null;
              if (s !== null && Number.isFinite(s) && s > 0) {
                sentSer = s;
                break;
              }
            }
            if (sentSer !== null) {
              cEq = monthStartSerial(sentSer);
            } else if (eqSerial !== null && eqSerial > 0) {
              cEq = edateSerial(eqSerial, Math.max(0, prevM - 1));
            }
          }
          if (cEq !== null) {
            cEs = revenue > 0 && cPeriodSpanFee > 1e-9
              ? Math.max(1, roundHalfAway_(cPeriodSpanFee / revenue, 0))
              : 1;
            if (cEs > 0) {
              cEr = eomonthSerial(edateSerial(cEq, cEs - 1), 0);
            }
            cEt = effNetFee / Math.max(1, cEs);
            const totalChildExp = cExps.reduce((acc, ex) => {
              const exCurrency = String(ex?.currency_code || "").trim().toUpperCase();
              const exInHome = Boolean(ex?.accounting_direct_cost_id || ex?.is_synced || (exCurrency && exCurrency === primaryCurrency));
              const exFx = fxMult !== 1 && !exInHome ? fxMult : 1;
              return acc + resolveFullPrecisionAmount_(ex.amount, ex.field_formulas?.amount, ex.raw_cells, 1, 0, ex.semantic_formulas?._exact?.amount) * exFx;
            }, 0);
            cEu = cEt - totalChildExp / Math.max(1, cEs);
          }
        }

        // Accumulate sibling child net/span fee for subsequent children under the same parent
        runningPrevSpanFee += (useLegacyRetainerSlot1Only ? cApNet : cPeriodSpanFee);

        const cEw = cEt - cEu;
    const v10ChildDefCat = resolveDirectCostsSettings(tenantKeyInfo).useDirectContractorCosts ? "contractor" : "passthrough";
    const childExpSplit = v10Job
      ? splitChildExpensesByCategory(cExps, { primaryCurrency, fxMult, resolveExactFn: resolveFullPrecisionAmount_, defaultCategory: v10ChildDefCat })
      : null;
    const cEwContractorPm = childExpSplit ? (cEs > 0 ? childExpSplit.contractor / Math.max(1, cEs) : 0) : cEw;
    const cEwPassthroughPm = childExpSplit ? (cEs > 0 ? childExpSplit.passthrough / Math.max(1, cEs) : 0) : 0;
    const cEuEff = v10Job ? (cEs > 0 ? cEt - cEwPassthroughPm : 0) : cEu;
    const cVector = {
          jobId: job.id,
          tabType: "confirmed",
          isChildRow: true,
          rowOffset: off,
          periodId: periodRec?.id || null,
          customerName,
          jobName,
          customerJobKey: `${customerName.toLowerCase()}|${jobName.toLowerCase()}`,
          jobType: "",
          isProject: false,
          isRetainer: false,
          plCode,
          leadSource: String(job.lead_source || "").trim(),
          vatApplicable: childVatYes,
          likelihoodPct: 1,
          copiedToConfirmed: false,
          activeMult: 1,
          probMult: 1,
          revenue: 0,
          directCosts: 0,
          income: 0,
          eoRev: 0,
          epInc: 0,
          eqSerial: cEq,
          erSerial: cEr,
          esMonths: cEs,
          etRevPm: cEt,
          euIncPm: cEuEff,
          ewCostPm: cEw,
          ewContractorPm: cEwContractorPm,
          ewPassthroughPm: cEwPassthroughPm,
          iyOrigBaseRev: 0,
          izOrigBaseInc: 0,
          hasSplit: false,
          splitMap: new Map(),
          totalDays: 0,
          totalFlatMonths: 0,
          hkBookStart: null,
          hlBookEnd: null,
          hmIncBooked: 0,
          hnRevBooked: 0,
          flRevPmPct: 0,
          fmIncPmPct: 0,
          foCostPmPct: 0,
          slot1InvAmount: cAp,
          slot1InvNetAmount: cApNet,
          periodInvNetAmount: effNetFee,
          periodInvSpanAmount: cPeriodSpanFee,
          hasActiveChildInvoice: useLegacyRetainerSlot1Only ? (cAp > 0) : (cEs > 0),
          invoiceStreams: buildInvoiceStreams_(cInvs, childVatYes, false, 0),
          expenseStreams: buildExpenseStreams_(cExps, false, 0),
        };
        vectors.push(cVector);
      }
    }
  }

  return vectors;
}

// ============================================================================
// CALCS TAB ROLLUP ENGINE (`Calcs`)
// ============================================================================

function normalizeSpreadMethodKey_(tenantKeyInfo) {
  return String(tenantKeyInfo?.revenue_spread_method || "EvenByMonth")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "");
}

function computeProjectMonthFraction_(r, mStart, mEnd, daysInM, spreadMethodKey) {
  if (
    spreadMethodKey === "evenbyday" &&
    r.totalDays > 0 &&
    r.dayStartSerial !== null &&
    r.dayStartSerial !== undefined &&
    r.dayEndSerial !== null &&
    r.dayEndSerial !== undefined
  ) {
    if (r.dayEndSerial < mStart || r.dayStartSerial > mEnd) return 0;
    const overlap = Math.min(r.dayEndSerial, mEnd) - Math.max(r.dayStartSerial, mStart) + 1;
    return overlap > 0 ? overlap / r.totalDays : 0;
  }
  if (
    spreadMethodKey === "evenbydayflatmonths" &&
    r.totalFlatMonths > 0 &&
    r.dayStartSerial !== null &&
    r.dayStartSerial !== undefined &&
    r.dayEndSerial !== null &&
    r.dayEndSerial !== undefined
  ) {
    if (r.dayEndSerial < mStart || r.dayStartSerial > mEnd) return 0;
    const overlap = Math.min(r.dayEndSerial, mEnd) - Math.max(r.dayStartSerial, mStart) + 1;
    return overlap > 0 ? (overlap / daysInM) / r.totalFlatMonths : 0;
  }
  return r.ixOrigMonths > 0 ? 1 / r.ixOrigMonths : 0;
}

function isChildPeriodActive_(r) {
  return r?.hasActiveChildInvoice !== undefined
    ? Boolean(r.hasActiveChildInvoice)
    : Number(r?.slot1InvAmount || 0) > 0;
}

function resolveRetainerTierFallbackForMonth_(r, mStart) {
  const tiers = r?.retainerTierFallback;
  if (!Array.isArray(tiers) || tiers.length === 0) return null;
  const ymd = excelSerialToYmd(mStart);
  if (!ymd) return null;
  const ym = `${String(ymd.year).padStart(4, "0")}-${String(ymd.month1).padStart(2, "0")}`;
  for (const t of tiers) {
    if (t.fromYm <= ym && (!t.toYm || ym <= t.toYm)) return t;
  }
  return null;
}

function computeConfirmedSplitSummaryForMonth_(vectors, mStart, mEnd, mTag, unevenSplitEnabled, plFilter = null, spreadMethodKey = "evenbymonth", daysInM = 30) {
  // Child mask matches ES > 0 (v5 multi-slot/credit-note) or AP > 0 (legacy v4);
  // do NOT filter by plFilter here so tier-overridden child PL codes still suppress parent fallback.
  const activeChildKeys = new Set();
  for (const r of vectors) {
    if (r.isChildRow && isChildPeriodActive_(r) && r.erSerial !== null && r.eqSerial !== null && r.erSerial >= mStart && r.eqSerial <= mEnd) {
      activeChildKeys.add(r.customerJobKey);
    }
  }

  let retRev = 0;
  let retCost = 0;
  let stdRev = 0;
  let stdInc = 0;
  let splitRevSum = 0;
  let splitIncSum = 0;
  let splitCostSum = 0;

  for (const r of vectors) {
    if (r.erSerial === null || r.eqSerial === null || r.erSerial < mStart || r.eqSerial > mEnd) continue;
    const isTieredRetFallback = r.isRetainer && !r.isChildRow && Array.isArray(r.retainerTierFallback) && r.retainerTierFallback.length > 0;
    if (plFilter && !isTieredRetFallback && r.plCode !== plFilter) continue;

    if (r.isChildRow) {
      if (isChildPeriodActive_(r)) {
        retRev += r.etRevPm;
        retCost += r.ewCostPm;
      }
    } else if (r.isRetainer) {
      if (!activeChildKeys.has(r.customerJobKey)) {
        const fbTier = isTieredRetFallback ? resolveRetainerTierFallbackForMonth_(r, mStart) : null;
        if (fbTier) {
          if (plFilter && (fbTier.plCode || r.plCode) !== plFilter) continue;
          if (fbTier.status !== "paused") {
            retRev += fbTier.rev;
            retCost += fbTier.dc;
          }
        } else {
          if (plFilter && r.plCode !== plFilter) continue;
          retRev += r.revenue;
          retCost += r.directCosts;
        }
      }
    } else if (r.jobType !== "") {
      if ((unevenSplitEnabled && r.hasSplit) || r.hasCompiledCustomSchedule || r.hasClosedPinSchedule || r.hasCustomDirectCostSplit) {
        const splitVal = r.splitMap.has(mTag) ? r.splitMap.get(mTag) : null;
        if ((splitVal !== null && Number.isFinite(splitVal)) || r.hasCustomDirectCostSplit) {
          const effRev = splitVal !== null && Number.isFinite(splitVal) ? splitVal : 0;
          const dCost = r.hasCustomDirectCostSplit
            ? (r.directCostSplitMap instanceof Map && r.directCostSplitMap.has(mTag) ? r.directCostSplitMap.get(mTag) : 0)
            : (r.revenue !== 0 ? r.directCosts * (effRev / r.revenue) : 0);
          splitRevSum += effRev;
          splitIncSum += effRev - dCost;
          splitCostSum += dCost;
        }
      } else if (spreadMethodKey === "evenbyday" || spreadMethodKey === "evenbydayflatmonths") {
        const frac = computeProjectMonthFraction_(r, mStart, mEnd, daysInM, spreadMethodKey);
        stdRev += r.revenue * frac * r.probMult;
        stdInc += r.income * frac * r.probMult;
      } else {
        stdRev += r.iyOrigBaseRev;
        stdInc += r.izOrigBaseInc;
      }
    }
  }

  const retInc = retRev - retCost;
  const stdCost = stdRev - stdInc;
  return {
    retainerRevenue: retRev,
    retainerIncome: retInc,
    retainerDirectCosts: retCost,
    projectRevenue: stdRev + splitRevSum,
    projectIncome: stdInc + splitIncSum,
    projectDirectCosts: stdCost + splitCostSum,
    totalRevenue: retRev + stdRev + splitRevSum,
    totalIncome: retInc + stdInc + splitIncSum,
    totalDirectCosts: retCost + stdCost + splitCostSum,
  };
}

function computePipelineSummaryForMonth_(vectors, mStart, mEnd, mTag, unevenSplitEnabled, plFilter = null, weighted = true, spreadMethodKey = "evenbymonth", daysInM = 30) {
  let retRev = 0;
  let retInc = 0;
  let retCost = 0;
  let stdRev = 0;
  let stdInc = 0;
  let stdCost = 0;
  let splitRevSum = 0;
  let splitIncSum = 0;
  let splitCostSum = 0;

  for (const r of vectors) {
    if (plFilter && r.plCode !== plFilter) continue;
    if (r.copiedToConfirmed) continue;
    if (r.erSerial === null || r.eqSerial === null || r.erSerial < mStart || r.eqSerial > mEnd) continue;

    const w = weighted ? r.likelihoodPct : 1;

    if (r.isRetainer) {
      retRev += r.revenue * w;
      retInc += (r.revenue - r.directCosts) * w;
      retCost += r.directCosts * w;
    } else {
      if ((unevenSplitEnabled && r.hasSplit) || r.hasCompiledCustomSchedule || r.hasClosedPinSchedule || r.hasCustomDirectCostSplit) {
        const splitVal = r.splitMap.has(mTag) ? r.splitMap.get(mTag) : null;
        if ((splitVal !== null && Number.isFinite(splitVal)) || r.hasCustomDirectCostSplit) {
          const effRev = splitVal !== null && Number.isFinite(splitVal) ? splitVal : 0;
          if (weighted) {
            const dCost = r.hasCustomDirectCostSplit
              ? (r.directCostSplitMap instanceof Map && r.directCostSplitMap.has(mTag) ? r.directCostSplitMap.get(mTag) : 0)
              : (r.revenue !== 0 ? r.directCosts * (effRev / r.revenue) : 0);
            splitRevSum += effRev * w;
            splitIncSum += (effRev - dCost) * w;
            splitCostSum += dCost * w;
          } else {
            // Unweighted AL checks split_rev_val only (verbatim to Calcs!AL2)
            splitRevSum += effRev;
          }
        }
      } else if (spreadMethodKey === "evenbyday" || spreadMethodKey === "evenbydayflatmonths") {
        const frac = computeProjectMonthFraction_(r, mStart, mEnd, daysInM, spreadMethodKey);
        const rowRev = r.revenue * frac;
        const rowInc = r.income * frac;
        if (weighted) {
          stdRev += rowRev * r.probMult;
          stdInc += rowInc * r.probMult;
          stdCost += (rowRev - rowInc) * r.probMult;
        } else {
          stdRev += rowRev;
          stdInc += rowInc;
          stdCost += rowRev - rowInc;
        }
      } else {
        const rowRevUnweighted = r.ixOrigMonths > 0 ? r.revenue / r.ixOrigMonths : 0;
        const rowIncUnweighted = r.ixOrigMonths > 0 ? (r.revenue - r.directCosts) / r.ixOrigMonths : 0;
        if (weighted) {
          stdRev += r.iyOrigBaseRev;
          stdInc += r.izOrigBaseInc;
          stdCost += r.iyOrigBaseRev - r.izOrigBaseInc;
        } else {
          stdRev += rowRevUnweighted;
          stdInc += rowIncUnweighted;
          stdCost += rowRevUnweighted - rowIncUnweighted;
        }
      }
    }
  }

  return {
    retainerRevenue: retRev,
    retainerIncome: retInc,
    retainerDirectCosts: retCost,
    projectRevenue: stdRev + splitRevSum,
    projectIncome: stdInc + splitIncSum,
    projectDirectCosts: stdCost + splitCostSum,
    totalRevenue: retRev + stdRev + splitRevSum,
    totalIncome: retInc + stdInc + splitIncSum,
    totalDirectCosts: retCost + stdCost + splitCostSum,
  };
}

/**
 * Computes verbatim `Calcs` monthly rollups for all 36 FY months (`m = 0..35`).
 */
export function computeCalcsRollups({
  confirmedVectors = [],
  pipelineVectors = [],
  tenantKeyInfo = /** @type {Record<string, any>} */ ({}),
  fyCalendar = undefined,
  bookingAdjustments = [],
} = {}) {
  const months = fyCalendar?.months || [];
  const unevenSplitEnabled = String(tenantKeyInfo.uneven_split || "Yes").trim().toLowerCase() === "yes";
  const spreadMethodKey = normalizeSpreadMethodKey_(tenantKeyInfo);
  const leadSources = Array.isArray(tenantKeyInfo.lead_sources) ? tenantKeyInfo.lead_sources : [];
  const leadSourceSet = new Set(leadSources.map((s) => String(s || "").trim()).filter(Boolean));
  const excludedConfirmedJobIds = new Set();
  for (const r of confirmedVectors) {
    if (!r.isChildRow && r.excludeFromBookings && r.jobId) excludedConfirmedJobIds.add(r.jobId);
  }
  const additionsByYm = new Map();
  for (const adj of Array.isArray(bookingAdjustments) ? bookingAdjustments : []) {
    if (!adj || adj.adjustment_kind !== "addition" || adj.is_ignored) continue;
    if (adj.job_id && excludedConfirmedJobIds.has(adj.job_id)) continue;
    const effYm = String(adj.effective_ym || "").trim();
    if (!/^\d{4}-\d{2}$/.test(effYm)) continue;
    if (!additionsByYm.has(effYm)) additionsByYm.set(effYm, []);
    additionsByYm.get(effYm).push(adj);
  }

  return months.map((mInfo) => {
    const mStart = mInfo.startSerial;
    const mEnd = mInfo.endSerial;
    const daysInM = mInfo.daysInMonth || (mEnd - mStart + 1);
    const mTag = formatSerialMmmYy(mStart);

    // Performance / Income / Revenue / Direct Costs (`E, F, H, K, L, N, AL`)
    const confAll = computeConfirmedSplitSummaryForMonth_(confirmedVectors, mStart, mEnd, mTag, unevenSplitEnabled, null, spreadMethodKey, daysInM);
    const pipeAll = computePipelineSummaryForMonth_(pipelineVectors, mStart, mEnd, mTag, unevenSplitEnabled, null, true, spreadMethodKey, daysInM);
    const pipeUnweighted = computePipelineSummaryForMonth_(pipelineVectors, mStart, mEnd, mTag, unevenSplitEnabled, null, false, spreadMethodKey, daysInM);

    // Cash In & Out + VAT (`Q, R, V, W, X, Y, AA, AB, AD, AE, AF, AG, AI, AJ, AT`)
    let confCashIn = 0; // R
    let pipeCashIn = 0; // Q
    let confOutputVatOnInvSent = 0; // X
    let pipeOutputVatOnInvSent = 0; // V
    let confOutputVatOnCashIn = 0; // AF
    let pipeOutputVatOnCashIn = 0; // AD
    let confNetInvRaised = 0; // AI
    let confNetInvCashIn = 0; // AJ

    for (const r of confirmedVectors) {
      for (const s of r.invoiceStreams) {
        if (streamMatchesMonth_(s.cashGross, mStart, mEnd)) {
          confCashIn += s.cashGross.amount;
          confOutputVatOnCashIn += s.cashGross.vatAmount;
          confNetInvCashIn += s.netOnPay.amount;
        }
        if (streamMatchesMonth_(s.vatOnSent, mStart, mEnd)) {
          confOutputVatOnInvSent += s.vatOnSent.amount;
        }
        if (streamMatchesMonth_(s.netOnSent, mStart, mEnd)) {
          confNetInvRaised += s.netOnSent.amount;
        }
      }
    }

    for (const r of pipelineVectors) {
      for (const s of r.invoiceStreams) {
        if (streamMatchesMonth_(s.cashGross, mStart, mEnd)) {
          pipeCashIn += s.cashGross.amount;
          pipeOutputVatOnCashIn += s.cashGross.vatAmount;
        }
        if (streamMatchesMonth_(s.vatOnSent, mStart, mEnd)) {
          pipeOutputVatOnInvSent += s.vatOnSent.amount;
        }
      }
    }

    let confDirectCostsOut = 0; // AB
    let pipeDirectCostsOut = 0; // AA
    let confInputVatOnCostRec = 0; // Y
    let pipeInputVatOnCostRec = 0; // W
    let confInputVatOnCostPaid = 0; // AG
    let pipeInputVatOnCostPaid = 0; // AE
    let confNetCostsRec = 0; // AT

    for (const r of confirmedVectors) {
      for (const s of r.expenseStreams) {
        if (streamMatchesMonth_(s.cashGross, mStart, mEnd)) {
          confDirectCostsOut += s.cashGross.amount;
          confInputVatOnCostPaid += s.cashGross.vatAmount;
        }
        if (streamMatchesMonth_(s.vatOnRec, mStart, mEnd)) {
          confInputVatOnCostRec += s.vatOnRec.amount;
        }
        if (streamMatchesMonth_(s.netOnRec, mStart, mEnd)) {
          confNetCostsRec += s.netOnRec.amount;
        }
      }
    }

    for (const r of pipelineVectors) {
      for (const s of r.expenseStreams) {
        if (streamMatchesMonth_(s.cashGross, mStart, mEnd)) {
          pipeDirectCostsOut += s.cashGross.amount;
          pipeInputVatOnCostPaid += s.cashGross.vatAmount;
        }
        if (streamMatchesMonth_(s.vatOnRec, mStart, mEnd)) {
          pipeInputVatOnCostRec += s.vatOnRec.amount;
        }
      }
    }

    // Bookings & Lead Sources (`AN, AO, AQ, AR` + `BB..EP`, `CS..GO`)
    let confIncBooked = 0;
    let confRevBooked = 0;
    let pipeIncBooked = 0;
    let pipeRevBooked = 0;
    const confIncBookedByLeadSource = {};
    const confRevBookedByLeadSource = {};
    const pipeIncBookedByLeadSource = {};

    for (const src of leadSourceSet) {
      if (PROTOTYPE_KEYS.has(src)) continue;
      confIncBookedByLeadSource[src] = 0;
      confRevBookedByLeadSource[src] = 0;
      pipeIncBookedByLeadSource[src] = 0;
    }

    for (const r of confirmedVectors) {
      if (r.isChildRow || r.excludeFromBookings) continue;
      if (r.hkBookStart !== null && r.hlBookEnd !== null && r.hlBookEnd >= mStart && r.hkBookStart <= mEnd) {
        confIncBooked += r.hmIncBooked;
        confRevBooked += r.hnRevBooked;
        if (r.leadSource && !PROTOTYPE_KEYS.has(r.leadSource)) {
          confIncBookedByLeadSource[r.leadSource] = (confIncBookedByLeadSource[r.leadSource] || 0) + r.hmIncBooked;
          confRevBookedByLeadSource[r.leadSource] = (confRevBookedByLeadSource[r.leadSource] || 0) + r.hnRevBooked;
        }
      }
    }
    const monthAdditions = mInfo.ym ? additionsByYm.get(mInfo.ym) : null;
    if (monthAdditions) {
      for (const adj of monthAdditions) {
        const incD = Number(adj.income_delta) || 0;
        const revD = Number(adj.revenue_delta) || 0;
        confIncBooked += incD;
        confRevBooked += revD;
        const src = String(adj.lead_source || "").trim();
        if (src && !PROTOTYPE_KEYS.has(src)) {
          confIncBookedByLeadSource[src] = (confIncBookedByLeadSource[src] || 0) + incD;
          confRevBookedByLeadSource[src] = (confRevBookedByLeadSource[src] || 0) + revD;
        }
      }
    }

    for (const r of pipelineVectors) {
      if (r.hkBookStart !== null && r.hlBookEnd !== null && r.hlBookEnd >= mStart && r.hkBookStart <= mEnd) {
        pipeIncBooked += r.hmIncBooked;
        pipeRevBooked += r.hnRevBooked;
        if (r.leadSource && !PROTOTYPE_KEYS.has(r.leadSource)) {
          pipeIncBookedByLeadSource[r.leadSource] = (pipeIncBookedByLeadSource[r.leadSource] || 0) + r.hmIncBooked;
        }
      }
    }

    // PL1..PLN Retainer & Project breakdowns (sheet template reads PL1..PL4; analytics support all configured PLs)
    const configuredPlCount = Array.isArray(tenantKeyInfo?.product_lines)
      ? tenantKeyInfo.product_lines.filter((s) => String(s || "").trim() !== "").length
      : 0;
    const plCodesSet = new Set();
    const minPlSlots = Math.max(15, configuredPlCount);
    for (let plIdx = 1; plIdx <= minPlSlots; plIdx++) plCodesSet.add(`PL${plIdx}`);
    for (const r of confirmedVectors) {
      if (r?.plCode && /^PL[1-9]\d*$/.test(r.plCode)) plCodesSet.add(r.plCode);
    }
    for (const r of pipelineVectors) {
      if (r?.plCode && /^PL[1-9]\d*$/.test(r.plCode)) plCodesSet.add(r.plCode);
    }
    const plBreakdowns = { confirmed: {}, pipeline: {} };
    for (const pl of plCodesSet) {
      plBreakdowns.confirmed[pl] = computeConfirmedSplitSummaryForMonth_(
        confirmedVectors,
        mStart,
        mEnd,
        mTag,
        unevenSplitEnabled,
        pl,
        spreadMethodKey,
        daysInM
      );
      plBreakdowns.pipeline[pl] = computePipelineSummaryForMonth_(
        pipelineVectors,
        mStart,
        mEnd,
        mTag,
        unevenSplitEnabled,
        pl,
        true,
        spreadMethodKey,
        daysInM
      );
    }

    const v10Rollup = isWave10DirectCostsV2Active(tenantKeyInfo);
    const dualRes = v10Rollup
      ? applyDualDirectCostRollupsToMonth({ confirmedVectors, pipelineVectors, confAll, pipeAll, plBreakdowns, plCodesSet, mStart, mEnd, mTag, unevenSplitEnabled, spreadMethodKey, daysInM, isChildPeriodActiveFn: isChildPeriodActive_, fracFn: computeProjectMonthFraction_, tierFbFn: resolveRetainerTierFallbackForMonth_ })
      : null;
    const dualConfCost = dualRes?.dualConf || null;
    const dualPipeCost = dualRes?.dualPipe || null;
    return {
      monthIndex: mInfo.index,
      fyIndex: mInfo.fyIndex,
      monthInFy: mInfo.monthInFy,
      ym: mInfo.ym,
      mTag,
      startSerial: mStart,
      endSerial: mEnd,
      // Canonical Calcs totals matching pulse_job_monthly_rollups
      confirmed_revenue: confAll.totalRevenue,
      confirmed_net_income: dualConfCost ? confAll.totalRevenue - dualConfCost.passthrough : confAll.totalIncome,
      confirmed_direct_costs: dualConfCost ? dualConfCost.contractor + dualConfCost.passthrough : confAll.totalDirectCosts,
      confirmed_contractor_costs: dualConfCost ? dualConfCost.contractor : confAll.totalDirectCosts,
      confirmed_passthrough_costs: dualConfCost ? dualConfCost.passthrough : 0,
      pipeline_revenue: pipeAll.totalRevenue,
      pipeline_income: dualPipeCost ? pipeAll.totalRevenue - dualPipeCost.passthrough : pipeAll.totalIncome,
      pipeline_direct_costs: dualPipeCost ? dualPipeCost.contractor + dualPipeCost.passthrough : pipeAll.totalDirectCosts,
      pipeline_contractor_costs: dualPipeCost ? dualPipeCost.contractor : pipeAll.totalDirectCosts,
      pipeline_passthrough_costs: dualPipeCost ? dualPipeCost.passthrough : 0,
      pipeline_revenue_unweighted: pipeUnweighted.totalRevenue,
      confirmed_cash_in: confCashIn,
      pipeline_cash_in: pipeCashIn,
      confirmed_direct_costs_out: confDirectCostsOut,
      pipeline_direct_costs_out: pipeDirectCostsOut,
      // Retainer vs Project totals (`HS..HZ`)
      confirmed_retainer_income: confAll.retainerIncome,
      confirmed_project_income: confAll.projectIncome,
      confirmed_retainer_revenue: confAll.retainerRevenue,
      confirmed_project_revenue: confAll.projectRevenue,
      pipeline_retainer_income: pipeAll.retainerIncome,
      pipeline_project_income: pipeAll.projectIncome,
      pipeline_retainer_revenue: pipeAll.retainerRevenue,
      pipeline_project_revenue: pipeAll.projectRevenue,
      // VAT & Invoice-date timing streams (`V, W, X, Y, AD, AE, AF, AG, AI, AJ, AT`)
      pipeline_output_vat_on_inv_sent: pipeOutputVatOnInvSent,
      pipeline_input_vat_on_cost_rec: pipeInputVatOnCostRec,
      confirmed_output_vat_on_inv_sent: confOutputVatOnInvSent,
      confirmed_input_vat_on_cost_rec: confInputVatOnCostRec,
      pipeline_output_vat_on_cash_in: pipeOutputVatOnCashIn,
      pipeline_input_vat_on_cost_paid: pipeInputVatOnCostPaid,
      confirmed_output_vat_on_cash_in: confOutputVatOnCashIn,
      confirmed_input_vat_on_cost_paid: confInputVatOnCostPaid,
      confirmed_net_invoiced_raised: confNetInvRaised,
      confirmed_net_invoiced_paid: confNetInvCashIn,
      confirmed_net_direct_costs_rec: confNetCostsRec,
      // Bookings (`AN, AO, AQ, AR` + lead source breakdown)
      confirmed_income_booked: confIncBooked,
      pipeline_income_booked: pipeIncBooked,
      confirmed_revenue_booked: confRevBooked,
      pipeline_revenue_booked: pipeRevBooked,
      confirmed_income_booked_by_lead_source: confIncBookedByLeadSource,
      confirmed_revenue_booked_by_lead_source: confRevBookedByLeadSource,
      pipeline_income_booked_by_lead_source: pipeIncBookedByLeadSource,
      plBreakdowns,
    };
  });
}

/**
 * Computes sparse per-job monthly recognition, billing, cash & VAT vectors across
 * the full continuous `fyCalendar` horizon so `pulse_job_period_recognitions` is
 * 100% additive to `computeCalcsRollups` + `computeRechargedExpensesByMonth` with
 * zero fixed 36-month cap.
 */
export function computeJobPeriodRecognitions({
  confirmedVectors = [],
  pipelineVectors = [],
  confirmedJobs = [],
  confirmedInvoices = [],
  bookingAdjustments = [],
  tenantKeyInfo = /** @type {Record<string, any>} */ ({}),
  fyCalendar = undefined,
} = {}) {
  const months = fyCalendar?.months || [];
  if (months.length === 0) return [];
  const unevenSplitEnabled = String(tenantKeyInfo.uneven_split || "Yes").trim().toLowerCase() === "yes";
  const spreadMethodKey = normalizeSpreadMethodKey_(tenantKeyInfo);

  const confirmedJobIds = new Set(
    (confirmedJobs || [])
      .filter((j) => String(j?.tab_type || "confirmed").toLowerCase() === "confirmed")
      .map((j) => j.id)
      .filter(Boolean)
  );
  const excludedConfirmedJobIds = new Set(
    (confirmedJobs || [])
      .filter((j) => String(j?.tab_type || "confirmed").toLowerCase() === "confirmed" && extractJobBookingsMeta(j).excludeFromBookings)
      .map((j) => j.id)
      .filter(Boolean)
  );
  const bookingAdjByYm = new Map();
  for (const adj of bookingAdjustments || []) {
    if (!adj || adj.is_ignored) continue;
    if (String(adj.tab_type || "confirmed").toLowerCase() !== "confirmed") continue;
    if (String(adj.adjustment_kind || "").toLowerCase() !== "addition") continue;
    const jId = adj.job_id;
    const ym = String(adj.effective_ym || "").trim();
    if (!jId || !ym || excludedConfirmedJobIds.has(jId)) continue;
    if (confirmedJobIds.size > 0 && !confirmedJobIds.has(jId)) continue;
    if (!bookingAdjByYm.has(ym)) bookingAdjByYm.set(ym, []);
    bookingAdjByYm.get(ym).push(adj);
  }
  const primaryCurrencyRec = String(tenantKeyInfo?.primary_currency || "GBP").trim().toUpperCase();
  const confirmedJobFxById = new Map();
  for (const j of confirmedJobs || []) {
    if (!j?.id || String(j?.tab_type || "confirmed").toLowerCase() !== "confirmed") continue;
    const jCur = String(j.currency_code || j.raw_scalars?.currencyCode || j.raw_scalars?.currency || "").trim().toUpperCase();
    const rawFx = Number(j.fx_rate ?? j.exchange_rate ?? j.currency_rate ?? j.raw_scalars?.exchangeRate ?? j.raw_scalars?.fxRate);
    const jFx = jCur && jCur !== primaryCurrencyRec && Number.isFinite(rawFx) && rawFx > 0 ? rawFx : 1;
    confirmedJobFxById.set(j.id, jFx);
  }
  const rechargedByJob = new Map();
  for (const inv of confirmedInvoices || []) {
    if (!inv?.job_id || (confirmedJobIds.size > 0 && !confirmedJobIds.has(inv.job_id))) continue;
    const costMonthStr = String(inv.cost_month ?? "").trim();
    const isSplit = /^\[split\]/i.test(costMonthStr);
    const jobFx = confirmedJobFxById.get(inv.job_id) || 1;
    const invCurrency = String(inv?.currency_code || "").trim().toUpperCase();
    const invInHome = Boolean(inv?.accounting_invoice_id || inv?.is_synced || (invCurrency && invCurrency === primaryCurrencyRec));
    const invFx = jobFx !== 1 && !invInHome ? jobFx : 1;
    if (!rechargedByJob.has(inv.job_id)) rechargedByJob.set(inv.job_id, []);
    if (isSplit) {
      const rawSplitMap = parseSplitTagMap(costMonthStr);
      const scaledSplitMap = invFx !== 1
        ? new Map([...rawSplitMap.entries()].map(([k, v]) => [k, v * invFx]))
        : rawSplitMap;
      rechargedByJob.get(inv.job_id).push({ isSplit: true, splitMap: scaledSplitMap });
    } else {
      const recharged = resolveFullPrecisionAmount_(
        inv.of_which_recharged,
        inv.field_formulas?.of_which_recharged,
        inv.raw_cells,
        5,
        0,
        inv.semantic_formulas?._exact?.of_which_recharged
      ) * invFx;
      if (recharged === 0) continue;
      const effSerial =
        parseDateToExcelSerial(costMonthStr) ??
        (costMonthStr === "" ? parseDateToExcelSerial(inv.send_date) : null);
      if (effSerial !== null) {
        rechargedByJob.get(inv.job_id).push({ isSplit: false, effSerial, amount: recharged });
      }
    }
  }

  const out = [];
  for (const mInfo of months) {
    const mStart = mInfo.startSerial;
    const mEnd = mInfo.endSerial;
    const daysInM = mInfo.daysInMonth || (mEnd - mStart + 1);
    const mTag = formatSerialMmmYy(mStart);
    const periodYm = mInfo.ym;
    if (!periodYm) continue;

    const activeChildKeys = new Set();
    for (const r of confirmedVectors) {
      if (r.isChildRow && isChildPeriodActive_(r) && r.erSerial !== null && r.eqSerial !== null && r.erSerial >= mStart && r.eqSerial <= mEnd) {
        activeChildKeys.add(r.customerJobKey);
      }
    }

    const byKey = new Map();
    const getAcc = (jobId, tabType, plCode, isRet) => {
      const k = `${jobId}`;
      let acc = byKey.get(k);
      if (!acc) {
        acc = {
          job_id: jobId,
          tab_type: tabType,
          product_line_key: plCode || "PL1",
          is_retainer: Boolean(isRet),
          period_ym: periodYm,
          recognised_revenue: 0,
          recognised_net_income: 0,
          recognised_direct_cost: 0,
          unweighted_revenue: 0,
          booked_revenue: 0,
          booked_income: 0,
          recharged_amount: 0,
          invoiced_raised: 0,
          invoiced_cash: 0,
          expense_cash: 0,
          output_vat_invoiced: 0,
          input_vat_cost_rec: 0,
          output_vat_cash_in: 0,
          input_vat_cost_paid: 0,
        };
        byKey.set(k, acc);
      }
      return acc;
    };

    for (const r of confirmedVectors) {
      if (!r?.jobId) continue;
      const acc = getAcc(r.jobId, "confirmed", r.plCode, r.isRetainer || r.isChildRow);
      if (r.erSerial !== null && r.eqSerial !== null && r.erSerial >= mStart && r.eqSerial <= mEnd) {
        if (r.isChildRow) {
          if (isChildPeriodActive_(r)) {
            if (r.plCode) acc.product_line_key = r.plCode;
            acc.recognised_revenue += r.etRevPm;
            acc.recognised_direct_cost += r.ewCostPm;
            acc.recognised_net_income += r.etRevPm - r.ewCostPm;
          }
        } else if (r.isRetainer) {
          if (!activeChildKeys.has(r.customerJobKey)) {
            const fbTier = Array.isArray(r.retainerTierFallback) && r.retainerTierFallback.length > 0
              ? resolveRetainerTierFallbackForMonth_(r, mStart)
              : null;
            if (fbTier) {
              if (fbTier.plCode) acc.product_line_key = fbTier.plCode;
              if (fbTier.status !== "paused") {
                acc.recognised_revenue += fbTier.rev;
                acc.recognised_direct_cost += fbTier.dc;
                acc.recognised_net_income += fbTier.rev - fbTier.dc;
              }
            } else {
              acc.recognised_revenue += r.revenue;
              acc.recognised_direct_cost += r.directCosts;
              acc.recognised_net_income += r.revenue - r.directCosts;
            }
          }
        } else if (r.jobType !== "") {
          if ((unevenSplitEnabled && r.hasSplit) || r.hasCompiledCustomSchedule || r.hasClosedPinSchedule || r.hasCustomDirectCostSplit) {
            const splitVal = r.splitMap.has(mTag) ? r.splitMap.get(mTag) : null;
            if ((splitVal !== null && Number.isFinite(splitVal)) || r.hasCustomDirectCostSplit) {
              const effRev = splitVal !== null && Number.isFinite(splitVal) ? splitVal : 0;
              const dCost = r.hasCustomDirectCostSplit
                ? (r.directCostSplitMap instanceof Map && r.directCostSplitMap.has(mTag) ? r.directCostSplitMap.get(mTag) : 0)
                : (r.revenue !== 0 ? r.directCosts * (effRev / r.revenue) : 0);
              acc.recognised_revenue += effRev;
              acc.recognised_direct_cost += dCost;
              acc.recognised_net_income += effRev - dCost;
            }
          } else if (spreadMethodKey === "evenbyday" || spreadMethodKey === "evenbydayflatmonths") {
            const frac = computeProjectMonthFraction_(r, mStart, mEnd, daysInM, spreadMethodKey);
            const rev = r.revenue * frac * r.probMult;
            const inc = r.income * frac * r.probMult;
            acc.recognised_revenue += rev;
            acc.recognised_net_income += inc;
            acc.recognised_direct_cost += rev - inc;
          } else {
            acc.recognised_revenue += r.iyOrigBaseRev;
            acc.recognised_net_income += r.izOrigBaseInc;
            acc.recognised_direct_cost += r.iyOrigBaseRev - r.izOrigBaseInc;
          }
        }
      }

      if (!r.isChildRow && r.hkBookStart !== null && r.hlBookEnd !== null && r.hlBookEnd >= mStart && r.hkBookStart <= mEnd) {
        acc.booked_income += r.hmIncBooked;
        acc.booked_revenue += r.hnRevBooked;
      }

      for (const s of r.invoiceStreams || []) {
        if (streamMatchesMonth_(s.cashGross, mStart, mEnd)) {
          acc.invoiced_cash += s.cashGross.amount;
          acc.output_vat_cash_in += s.cashGross.vatAmount;
        }
        if (streamMatchesMonth_(s.vatOnSent, mStart, mEnd)) {
          acc.output_vat_invoiced += s.vatOnSent.amount;
        }
        if (streamMatchesMonth_(s.netOnSent, mStart, mEnd)) {
          acc.invoiced_raised += s.netOnSent.amount;
        }
      }
      for (const s of r.expenseStreams || []) {
        if (streamMatchesMonth_(s.cashGross, mStart, mEnd)) {
          acc.expense_cash += s.cashGross.amount;
          acc.input_vat_cost_paid += s.cashGross.vatAmount;
        }
        if (streamMatchesMonth_(s.vatOnRec, mStart, mEnd)) {
          acc.input_vat_cost_rec += s.vatOnRec.amount;
        }
      }
    }

    const monthAdjs = bookingAdjByYm.get(periodYm);
    if (monthAdjs) {
      for (const adj of monthAdjs) {
        const jobVec = confirmedVectors.find((v) => v.jobId === adj.job_id);
        const acc = getAcc(adj.job_id, "confirmed", jobVec?.plCode || "PL1", jobVec?.isRetainer || String(adj.job_type || "").toLowerCase().includes("retainer"));
        acc.booked_revenue += Number(adj.revenue_delta) || 0;
        acc.booked_income += Number(adj.income_delta) || 0;
      }
    }

    for (const [jId, items] of rechargedByJob.entries()) {
      let recAmt = 0;
      for (const it of items) {
        if (it.isSplit) {
          if (it.splitMap.has(mTag)) recAmt += it.splitMap.get(mTag);
        } else if (it.effSerial >= mStart && it.effSerial <= mEnd) {
          recAmt += it.amount;
        }
      }
      if (recAmt !== 0) {
        const jobVec = confirmedVectors.find((v) => v.jobId === jId);
        const acc = getAcc(jId, "confirmed", jobVec?.plCode || "PL1", jobVec?.isRetainer || false);
        acc.recharged_amount += -recAmt;
      }
    }

    for (const r of pipelineVectors) {
      if (!r?.jobId || r.copiedToConfirmed) continue;
      const acc = getAcc(r.jobId, "pipeline", r.plCode, r.isRetainer);
      if (r.erSerial !== null && r.eqSerial !== null && r.erSerial >= mStart && r.eqSerial <= mEnd) {
        const w = r.likelihoodPct;
        if (r.isRetainer) {
          acc.recognised_revenue += r.revenue * w;
          acc.recognised_net_income += (r.revenue - r.directCosts) * w;
          acc.recognised_direct_cost += r.directCosts * w;
          acc.unweighted_revenue += r.revenue;
        } else if ((unevenSplitEnabled && r.hasSplit) || r.hasCompiledCustomSchedule || r.hasClosedPinSchedule || r.hasCustomDirectCostSplit) {
          const splitVal = r.splitMap.has(mTag) ? r.splitMap.get(mTag) : null;
          if ((splitVal !== null && Number.isFinite(splitVal)) || r.hasCustomDirectCostSplit) {
            const effRev = splitVal !== null && Number.isFinite(splitVal) ? splitVal : 0;
            const dCost = r.hasCustomDirectCostSplit
              ? (r.directCostSplitMap instanceof Map && r.directCostSplitMap.has(mTag) ? r.directCostSplitMap.get(mTag) : 0)
              : (r.revenue !== 0 ? r.directCosts * (effRev / r.revenue) : 0);
            acc.recognised_revenue += effRev * w;
            acc.recognised_net_income += (effRev - dCost) * w;
            acc.recognised_direct_cost += dCost * w;
            acc.unweighted_revenue += effRev;
          }
        } else if (spreadMethodKey === "evenbyday" || spreadMethodKey === "evenbydayflatmonths") {
          const frac = computeProjectMonthFraction_(r, mStart, mEnd, daysInM, spreadMethodKey);
          const rowRevUnweighted = r.revenue * frac;
          const rowIncUnweighted = r.income * frac;
          acc.recognised_revenue += rowRevUnweighted * r.probMult;
          acc.recognised_net_income += rowIncUnweighted * r.probMult;
          acc.recognised_direct_cost += (rowRevUnweighted - rowIncUnweighted) * r.probMult;
          acc.unweighted_revenue += rowRevUnweighted;
        } else {
          const rowRevUnweighted = r.ixOrigMonths > 0 ? r.revenue / r.ixOrigMonths : 0;
          acc.recognised_revenue += r.iyOrigBaseRev;
          acc.recognised_net_income += r.izOrigBaseInc;
          acc.recognised_direct_cost += r.iyOrigBaseRev - r.izOrigBaseInc;
          acc.unweighted_revenue += rowRevUnweighted;
        }
      }
      if (r.hkBookStart !== null && r.hlBookEnd !== null && r.hlBookEnd >= mStart && r.hkBookStart <= mEnd) {
        acc.booked_income += r.hmIncBooked;
        acc.booked_revenue += r.hnRevBooked;
      }
      for (const s of r.invoiceStreams || []) {
        if (streamMatchesMonth_(s.cashGross, mStart, mEnd)) {
          acc.invoiced_cash += s.cashGross.amount;
          acc.output_vat_cash_in += s.cashGross.vatAmount;
        }
        if (streamMatchesMonth_(s.vatOnSent, mStart, mEnd)) {
          acc.output_vat_invoiced += s.vatOnSent.amount;
        }
      }
      for (const s of r.expenseStreams || []) {
        if (streamMatchesMonth_(s.cashGross, mStart, mEnd)) {
          acc.expense_cash += s.cashGross.amount;
          acc.input_vat_cost_paid += s.cashGross.vatAmount;
        }
        if (streamMatchesMonth_(s.vatOnRec, mStart, mEnd)) {
          acc.input_vat_cost_rec += s.vatOnRec.amount;
        }
      }
    }

    for (const acc of byKey.values()) {
      const hasAny =
        Math.abs(acc.recognised_revenue) > 1e-9 ||
        Math.abs(acc.recognised_net_income) > 1e-9 ||
        Math.abs(acc.recognised_direct_cost) > 1e-9 ||
        Math.abs(acc.unweighted_revenue) > 1e-9 ||
        Math.abs(acc.booked_revenue) > 1e-9 ||
        Math.abs(acc.booked_income) > 1e-9 ||
        Math.abs(acc.recharged_amount) > 1e-9 ||
        Math.abs(acc.invoiced_raised) > 1e-9 ||
        Math.abs(acc.invoiced_cash) > 1e-9 ||
        Math.abs(acc.expense_cash) > 1e-9 ||
        Math.abs(acc.output_vat_invoiced) > 1e-9 ||
        Math.abs(acc.input_vat_cost_rec) > 1e-9 ||
        Math.abs(acc.output_vat_cash_in) > 1e-9 ||
        Math.abs(acc.input_vat_cost_paid) > 1e-9;
      if (hasAny) out.push(acc);
    }
  }
  return out;
}

// ============================================================================
// OUTGOINGS ROW 226 RECHARGED EXPENSES RECOVERY
// ============================================================================

/**
 * Replicates Outgoings Row 226 (`Recharged expenses recovery`) verbatim from Confirmed invoices.
 * Evaluates effective date `cost_month` (fallback `send_date`) OR `[Split]` mmm-yy tags.
 */
export function computeRechargedExpensesByMonth({
  confirmedJobs = [],
  confirmedInvoices = [],
  tenantKeyInfo = /** @type {Record<string, any>} */ ({}),
  fyCalendar = undefined,
} = {}) {
  const months = fyCalendar?.months || [];
  const primaryCurrency = String(tenantKeyInfo?.primary_currency || "GBP").trim().toUpperCase();
  const confirmedJobIds = new Set();
  const confirmedJobFxById = new Map();
  for (const j of confirmedJobs || []) {
    if (String(j?.tab_type || "confirmed").toLowerCase() !== "confirmed") continue;
    confirmedJobIds.add(j.id);
    const jCur = String(j.currency_code || j.raw_scalars?.currencyCode || j.raw_scalars?.currency || "").trim().toUpperCase();
    const rawFx = Number(j.fx_rate ?? j.exchange_rate ?? j.currency_rate ?? j.raw_scalars?.exchangeRate ?? j.raw_scalars?.fxRate);
    confirmedJobFxById.set(
      j.id,
      jCur && jCur !== primaryCurrency && Number.isFinite(rawFx) && rawFx > 0 ? rawFx : 1
    );
  }

  const parsedInvoices = [];
  for (const inv of confirmedInvoices || []) {
    if (!inv?.job_id || (confirmedJobIds.size > 0 && !confirmedJobIds.has(inv.job_id))) continue;
    const costMonthStr = String(inv.cost_month ?? "").trim();
    const isSplit = /^\[split\]/i.test(costMonthStr);
    const jobFx = confirmedJobFxById.get(inv.job_id) || 1;
    const invCurrency = String(inv?.currency_code || "").trim().toUpperCase();
    const invInHome = Boolean(inv?.accounting_invoice_id || inv?.is_synced || (invCurrency && invCurrency === primaryCurrency));
    const invFx = jobFx !== 1 && !invInHome ? jobFx : 1;
    if (isSplit) {
      const rawSplitMap = parseSplitTagMap(costMonthStr);
      const scaledSplitMap = invFx !== 1
        ? new Map([...rawSplitMap.entries()].map(([k, v]) => [k, v * invFx]))
        : rawSplitMap;
      parsedInvoices.push({
        isSplit: true,
        splitMap: scaledSplitMap,
      });
    } else {
      const recharged = resolveFullPrecisionAmount_(
        inv.of_which_recharged,
        inv.field_formulas?.of_which_recharged,
        inv.raw_cells,
        5,
        0,
        inv.semantic_formulas?._exact?.of_which_recharged
      ) * invFx;
      if (recharged === 0) continue;
      const effSerial =
        parseDateToExcelSerial(costMonthStr) ??
        (costMonthStr === "" ? parseDateToExcelSerial(inv.send_date) : null);
      if (effSerial !== null) {
        parsedInvoices.push({ isSplit: false, effSerial, amount: recharged });
      }
    }
  }

  const rechargedPositiveByMonth = [];
  const recoveryRow226ByMonth = [];

  for (const mInfo of months) {
    const mStart = mInfo.startSerial;
    const mEnd = mInfo.endSerial;
    const mTag = formatSerialMmmYy(mStart);
    let total = 0;

    for (const item of parsedInvoices) {
      if (item.isSplit) {
        if (item.splitMap.has(mTag)) total += item.splitMap.get(mTag);
      } else if (item.effSerial >= mStart && item.effSerial <= mEnd) {
        total += item.amount;
      }
    }

    rechargedPositiveByMonth.push(total);
    recoveryRow226ByMonth.push(total === 0 ? 0 : -total);
  }

  return { rechargedPositiveByMonth, recoveryRow226ByMonth };
}

// ============================================================================
// OUTGNOTES -> MONTHLY!$FW -> OUTGOINGS ROW 243 CONTRACTOR CASH SCHEDULE
// ============================================================================

function getOutgoingItemCellVal_(item, ym, colIdx) {
  if (!item) return undefined;
  const ymMap = item.monthly_ym_amounts;
  if (ymMap && typeof ymMap === "object" && Object.prototype.hasOwnProperty.call(ymMap, ym)) {
    return ymMap[ym];
  }
  const colMap = item.monthly_amounts;
  if (colMap && typeof colMap === "object" && colIdx !== undefined && Object.prototype.hasOwnProperty.call(colMap, String(colIdx))) {
    return colMap[String(colIdx)];
  }
  return undefined;
}

/**
 * Replicates `OutgNotes` -> `Monthly!$FW` -> `Outgoings!Row243` (`Cash amount for month incl VAT (metadata notes method)`)
 * directly from `pulse_contractor_entries` and `pulse_outgoing_items`.
 */
export function computeContractorCashScheduleFromEntries({
  contractorEntries = [],
  outgoingItems = [],
  tenantKeyInfo = /** @type {Record<string, any>} */ ({}),
  fyCalendar = undefined,
  windowOffsetMonths = 0,
  paymentTranches = [],
} = {}) {
  const months = fyCalendar?.months || [];
  const vatRate = toNum_(tenantKeyInfo.vat_rate, 0.2);
  const tranchesByCeId = new Map();
  for (const t of Array.isArray(paymentTranches) ? paymentTranches : []) {
    if (t && t.domain === "ap_contractor_entry" && t.contractor_entry_id) {
      if (!tranchesByCeId.has(t.contractor_entry_id)) tranchesByCeId.set(t.contractor_entry_id, []);
      tranchesByCeId.get(t.contractor_entry_id).push(t);
    }
  }

  const itemsById = new Map();
  const itemsByRow = new Map();
  for (const it of outgoingItems || []) {
    if (!it) continue;
    if (it.id) itemsById.set(it.id, it);
    const r = Number(it.sheet_row_num);
    if (Number.isInteger(r) && r >= 13 && r <= 111) itemsByRow.set(r, it);
  }

  const ymToMonthInfo = new Map(months.map((m) => [m.ym, m]));

  // Group contractor entries by (itemId || rowNum, period_ym), supporting both pinned rows and unpinned (sheet_row_num=null) items
  const entriesByCell = new Map();
  for (const e of contractorEntries || []) {
    if (!e) continue;
    const rawEntryRow = Number(e.sheet_row_num);
    const item =
      (e.outgoing_item_id && itemsById.get(e.outgoing_item_id)) ||
      (e.sheet_row_num != null && Number.isInteger(rawEntryRow) && rawEntryRow >= 13 && rawEntryRow <= 111
        ? itemsByRow.get(rawEntryRow)
        : null);
    if (!item) continue;
    const sec = String(item.section || "").trim().toLowerCase();
    if (sec && sec !== "contractor" && sec !== "making_up_cos") continue;

    const rawItemRow = item.sheet_row_num != null ? Number(item.sheet_row_num) : Number(e.sheet_row_num);
    const rowNum =
      (item.sheet_row_num != null || e.sheet_row_num != null) && Number.isInteger(rawItemRow) && rawItemRow >= 13 && rawItemRow <= 111
        ? rawItemRow
        : null;

    let ym = String(e.period_ym || "").trim();
    if (!ym && Number.isInteger(Number(e.fy_index)) && Number.isInteger(Number(e.month_index))) {
      const fyIdx1 = Number(e.fy_index);
      const moIdx0 = Number(e.month_index);
      if (fyIdx1 >= 1 && moIdx0 >= 0 && moIdx0 < 12) {
        const mIdx = (fyIdx1 - 1) * 12 + moIdx0;
        if (months[mIdx]) ym = months[mIdx].ym;
      }
    }
    if (!ym || !ymToMonthInfo.has(ym)) continue;

    const cellKey = `${item.id || `r${rowNum}`}\0${ym}`;
    if (!entriesByCell.has(cellKey)) {
      entriesByCell.set(cellKey, { item, rowNum, ym, list: [] });
    }
    entriesByCell.get(cellKey).list.push(e);
  }

  const scheduleEntries = [];

  for (const bucket of entriesByCell.values()) {
    const { item, rowNum, ym, list: cellList } = bucket;
    if (!item || !String(item.name || "").trim()) continue;

    const mInfo = ymToMonthInfo.get(ym);
    const bmIdx = mInfo ? mInfo.index - (Number(windowOffsetMonths) || 0) : -1;
    const outgColIdx = bmIdx >= 0 && bmIdx < 36
      ? (bmIdx < 12 ? 6 + bmIdx : bmIdx < 24 ? 21 + (bmIdx - 12) : 36 + (bmIdx - 24))
      : undefined;
    const outgCellRaw = getOutgoingItemCellVal_(item, ym, outgColIdx);

    // OutgNotes C85 applies IF(ISBLANK(Outgoings!cell),,) -> skip if empty string/null/undefined (note 0 is NOT blank!)
    if (outgCellRaw === null || outgCellRaw === undefined || String(outgCellRaw).trim() === "") continue;

    const vatMult = isYes_(item.vat_applicable) ? 1 + vatRate : 1;
    const sorted = [...cellList].sort((a, b) => (Number(a.block_order) || 0) - (Number(b.block_order) || 0));
    const structuredBlocks = sorted.filter((b) => String(b.external_app_id || "").trim() !== "" || String(b.raw_block || "").includes("{App ID:"));

    if (structuredBlocks.length >= 2) {
      // Multi-block path (`EC3:EP1000` -> `ET..FG`)
      for (const blk of structuredBlocks) {
        const blkTranches = blk.id && tranchesByCeId.has(blk.id)
          ? [...tranchesByCeId.get(blk.id)].sort((a, b) => (Number(a.tranche_index) || 0) - (Number(b.tranche_index) || 0))
          : null;
        if (blkTranches && blkTranches.length > 0) {
          for (const tr of blkTranches) {
            const tPayYmd = resolveEffectiveTrancheDateYmd(tr);
            const tPaySerial = tPayYmd ? parseDateToExcelSerial(tPayYmd) : parseDateToExcelSerial(blk.payment_date);
            if (tPaySerial === null) continue;
            const netAmt = toNum_(tr.amount_net, 0);
            const grossRounded = round2_(netAmt * vatMult);
            scheduleEntries.push({
              outgoingRowNum: rowNum,
              outgoingItemUuid: item.id || null,
              contractorName: item.name,
              sourceYm: ym,
              externalAppId: blk.external_app_id || "",
              description: blk.description || "",
              netAmount: netAmt,
              grossAmount: grossRounded,
              paySerial: tPaySerial,
              status: tr.status === "paid" ? "Part-paid (paid)" : "Part-paid (balance)",
              recSerial: parseDateToExcelSerial(blk.received_date),
              isSingleBlock: false,
            });
          }
          continue;
        }
        const paySerial = parseDateToExcelSerial(blk.payment_date);
        if (paySerial === null) continue;
        const netAmt = toNum_(blk.amount, 0);
        const grossRounded = round2_(netAmt * vatMult);
        scheduleEntries.push({
          outgoingRowNum: rowNum,
          outgoingItemUuid: item.id || null,
          contractorName: item.name,
          sourceYm: ym,
          externalAppId: blk.external_app_id || "",
          description: blk.description || "",
          netAmount: netAmt,
          grossAmount: grossRounded,
          paySerial,
          status: String(blk.status || "").trim(),
          recSerial: parseDateToExcelSerial(blk.received_date),
          isSingleBlock: false,
        });
      }
    } else if (structuredBlocks.length === 1) {
      // Single structured block (`DM3:DZ1000` -> `ET..FG`)
      const blk = structuredBlocks[0];
      const blkTranches = blk.id && tranchesByCeId.has(blk.id)
        ? [...tranchesByCeId.get(blk.id)].sort((a, b) => (Number(a.tranche_index) || 0) - (Number(b.tranche_index) || 0))
        : null;
      if (blkTranches && blkTranches.length > 0) {
        const recSerialTr =
          parseDateToExcelSerial(blk.received_date) ??
          (mInfo ? eomonthSerial(mInfo.startSerial, 0) : null);
        for (const tr of blkTranches) {
          const tPayYmd = resolveEffectiveTrancheDateYmd(tr);
          const tPaySerial = tPayYmd ? parseDateToExcelSerial(tPayYmd) : parseDateToExcelSerial(blk.payment_date);
          if (tPaySerial === null) continue;
          const netAmt = toNum_(tr.amount_net, 0);
          const grossRounded = round2_(netAmt * vatMult);
          scheduleEntries.push({
            outgoingRowNum: rowNum,
            outgoingItemUuid: item.id || null,
            contractorName: item.name,
            sourceYm: ym,
            externalAppId: blk.external_app_id || "",
            description: blk.description || "",
            netAmount: netAmt,
            grossAmount: grossRounded,
            paySerial: tPaySerial,
            status: tr.status === "paid" ? "Part-paid (paid)" : "Part-paid (balance)",
            recSerial: recSerialTr,
            isSingleBlock: false,
          });
        }
        continue;
      }
      const paySerial = parseDateToExcelSerial(blk.payment_date);
      if (paySerial === null) continue;
      // C119 checks OutgNotes numeric Amt (`DQ`) when present, else `DP`
      const blkAmtRaw = blk.amount;
      const netAmt = blkAmtRaw !== null && blkAmtRaw !== undefined && Number.isFinite(Number(blkAmtRaw))
        ? Number(blkAmtRaw)
        : toNum_(outgCellRaw, 0);
      const grossRounded = round2_(netAmt * vatMult);
      const recSerial =
        parseDateToExcelSerial(blk.received_date) ??
        (mInfo ? eomonthSerial(mInfo.startSerial, 0) : null);
      scheduleEntries.push({
        outgoingRowNum: rowNum,
        outgoingItemUuid: item.id || null,
        contractorName: item.name,
        sourceYm: ym,
        externalAppId: blk.external_app_id || "",
        description: blk.description || "",
        netAmount: netAmt,
        grossAmount: grossRounded,
        paySerial,
        status: String(blk.status || "").trim(),
        recSerial,
        isSingleBlock: true,
      });
    } else {
      // Pure text/note cell without `{App ID:...}` -> pay date is blank -> OutgNotes C123 returns ""
      continue;
    }
  }

  const contractorCashByMonth = months.map((mInfo) => {
    const mStart = mInfo.startSerial;
    const mEnd = mInfo.endSerial;
    let sum = 0;
    for (const se of scheduleEntries) {
      if (se.paySerial >= mStart && se.paySerial <= mEnd) {
        sum += se.grossAmount;
      }
    }
    return round2_(sum);
  });

  return { contractorCashByMonth, scheduleEntries };
}

// ============================================================================
// JOB-LEVEL MONTHLY BREAKDOWN (`Monthly` Tab Replacement)
// ============================================================================

/**
 * Produces per-month confirmed & pipeline job revenue/income breakdown without any 2D sheet projection.
 */
export function computeMonthlyClientBreakdown({
  confirmedVectors = [],
  pipelineVectors = [],
  tenantKeyInfo = /** @type {Record<string, any>} */ ({}),
  fyCalendar = undefined,
} = {}) {
  const months = fyCalendar?.months || [];
  const unevenSplitEnabled = String(tenantKeyInfo.uneven_split || "Yes").trim().toLowerCase() === "yes";
  const spreadMethodKey = normalizeSpreadMethodKey_(tenantKeyInfo);

  return months.map((mInfo) => {
    const mStart = mInfo.startSerial;
    const mEnd = mInfo.endSerial;
    const daysInM = mInfo.daysInMonth || (mEnd - mStart + 1);
    const mTag = formatSerialMmmYy(mStart);

    const activeChildKeys = new Set();
    for (const r of confirmedVectors) {
      if (r.isChildRow && isChildPeriodActive_(r) && r.erSerial !== null && r.eqSerial !== null && r.erSerial >= mStart && r.eqSerial <= mEnd) {
        activeChildKeys.add(r.customerJobKey);
      }
    }

    const confirmedItems = [];
    for (const r of confirmedVectors) {
      if (r.erSerial === null || r.eqSerial === null || r.erSerial < mStart || r.eqSerial > mEnd) continue;
      let rev = 0;
      let inc = 0;
      let cost = 0;
      let itemPlCode = r.plCode;
      if (r.isChildRow) {
        if (!isChildPeriodActive_(r)) continue;
        rev = r.etRevPm;
        inc = r.euIncPm;
        cost = r.ewCostPm;
      } else if (r.isRetainer) {
        if (activeChildKeys.has(r.customerJobKey)) continue;
        const fbTier = Array.isArray(r.retainerTierFallback) && r.retainerTierFallback.length > 0
          ? resolveRetainerTierFallbackForMonth_(r, mStart)
          : null;
        if (fbTier) {
          if (fbTier.status === "paused") continue;
          if (fbTier.plCode) itemPlCode = fbTier.plCode;
          rev = fbTier.rev;
          cost = fbTier.dc;
          inc = fbTier.rev - fbTier.dc;
        } else {
          rev = r.revenue;
          cost = r.directCosts;
          inc = r.income;
        }
      } else if (r.jobType !== "") {
        if ((unevenSplitEnabled && r.hasSplit) || r.hasCompiledCustomSchedule || r.hasClosedPinSchedule || r.hasCustomDirectCostSplit) {
          const sv = r.splitMap.has(mTag) ? r.splitMap.get(mTag) : 0;
          const dc = r.hasCustomDirectCostSplit
            ? (r.directCostSplitMap instanceof Map && r.directCostSplitMap.has(mTag) ? r.directCostSplitMap.get(mTag) : 0)
            : (r.revenue !== 0 ? r.directCosts * (sv / r.revenue) : 0);
          rev = sv;
          cost = dc;
          inc = sv - dc;
        } else if (spreadMethodKey === "evenbyday" || spreadMethodKey === "evenbydayflatmonths") {
          const frac = computeProjectMonthFraction_(r, mStart, mEnd, daysInM, spreadMethodKey);
          rev = r.revenue * frac * r.probMult;
          inc = r.income * frac * r.probMult;
          cost = rev - inc;
        } else {
          rev = r.iyOrigBaseRev;
          inc = r.izOrigBaseInc;
          cost = rev - inc;
        }
      }
      if (rev !== 0 || inc !== 0 || cost !== 0) {
        confirmedItems.push({
          jobId: r.jobId,
          customerName: r.customerName,
          jobName: r.jobName,
          plCode: itemPlCode,
          isRetainer: r.isRetainer || r.isChildRow,
          revenue: rev,
          income: inc,
          directCosts: cost,
        });
      }
    }

    const pipelineItems = [];
    for (const r of pipelineVectors) {
      if (r.copiedToConfirmed) continue;
      if (r.erSerial === null || r.eqSerial === null || r.erSerial < mStart || r.eqSerial > mEnd) continue;
      let rev = 0;
      let inc = 0;
      let cost = 0;
      if (r.isRetainer) {
        rev = r.revenue * r.likelihoodPct;
        inc = r.income * r.likelihoodPct;
        cost = r.directCosts * r.likelihoodPct;
      } else if ((unevenSplitEnabled && r.hasSplit) || r.hasCompiledCustomSchedule || r.hasClosedPinSchedule || r.hasCustomDirectCostSplit) {
        const sv = r.splitMap.has(mTag) ? r.splitMap.get(mTag) : 0;
        const dc = r.hasCustomDirectCostSplit
          ? (r.directCostSplitMap instanceof Map && r.directCostSplitMap.has(mTag) ? r.directCostSplitMap.get(mTag) : 0)
          : (r.revenue !== 0 ? r.directCosts * (sv / r.revenue) : 0);
        rev = sv * r.likelihoodPct;
        cost = dc * r.likelihoodPct;
        inc = (sv - dc) * r.likelihoodPct;
      } else if (spreadMethodKey === "evenbyday" || spreadMethodKey === "evenbydayflatmonths") {
        const frac = computeProjectMonthFraction_(r, mStart, mEnd, daysInM, spreadMethodKey);
        rev = r.revenue * frac * r.probMult;
        inc = r.income * frac * r.probMult;
        cost = rev - inc;
      } else {
        rev = r.iyOrigBaseRev;
        inc = r.izOrigBaseInc;
        cost = rev - inc;
      }
      if (rev !== 0 || inc !== 0 || cost !== 0) {
        pipelineItems.push({
          jobId: r.jobId,
          customerName: r.customerName,
          jobName: r.jobName,
          plCode: r.plCode,
          isRetainer: r.isRetainer,
          likelihoodPct: r.likelihoodPct,
          revenue: rev,
          income: inc,
          directCosts: cost,
        });
      }
    }

    return {
      monthIndex: mInfo.index,
      ym: mInfo.ym,
      confirmedItems,
      pipelineItems,
    };
  });
}
