// @ts-check
/**
 * ============================================================================
 * PHASE 5 (0077) — EFFECTIVE-DATED EMPLOYEE TERMS, UK DIRECTOR CUMULATIVE NIC
 * & PER-DIRECTOR DIVIDEND SCHEDULE ENGINE
 * ============================================================================
 * Pure, client- & server-safe calculation module (zero server-only imports).
 * Shared across:
 *   - `services/calcEngine/salariesCalc.js`
 *   - `services/calcEngine/outgoingsCalc.js` (`computeBudgetModel`)
 *   - `services/sheetBridge/employeeTermsBridgeCodec.js`
 *   - `services/employeeTermsService.js`
 *   - `services/directorDividendsService.js`
 *   - `components/salaries/*`
 * ============================================================================
 */

import {
  normalizePayrollTaxTableEntry,
  computePayrollTaxesForMonthlySalaryCore,
  isEmployeeActiveInMonthSerial,
  prorateMonthlySalary,
  buildMonthMetaFromYm,
} from "./payrollCalcCore.js";
import { resolveEffectiveSalaryForMonth } from "./budgetCalcHelper.js";

const MS_PER_DAY = 86400000;
const EXCEL_EPOCH_UTC_MS = Date.UTC(1899, 11, 30);
const MONTHS_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export const VALID_NI_METHODS = new Set([
  "standard",
  "director_annual",
  "director_alternative",
  "ni_exempt",
]);

export const VALID_TERM_CHANGE_TYPES = new Set([
  "initial",
  "pay_review",
  "promotion",
  "fte_change",
  "role_transfer",
  "pension_or_tax_change",
]);

export const VALID_DIVIDEND_FREQUENCIES = new Set([
  "monthly",
  "quarterly",
  "annual",
  "custom",
]);

export const VALID_DIVIDEND_STATUSES = new Set([
  "planned",
  "declared",
  "paid",
]);

/** @param {any} n */
const round2 = (n) => {
  const r = Math.round((Number(n) || 0) * 100) / 100;
  return r === 0 ? 0 : r;
};

/** @param {any} val @param {number} [fallback] */
function toNum_(val, fallback = 0) {
  if (typeof val === "number") return Number.isFinite(val) ? val : fallback;
  if (val === null || val === undefined || val === "") return fallback;
  const cleaned = String(val).replace(/[£$€,\s]/g, "").trim();
  if (!cleaned) return fallback;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : fallback;
}

/** @param {any} val @param {number} [fallback] */
export function parseDeliveryFractionSafe(val, fallback = 0) {
  if (typeof val === "number" && Number.isFinite(val)) {
    return val > 1 && val <= 100 ? Math.max(0, Math.min(1, val / 100)) : Math.max(0, Math.min(1, val));
  }
  const s = String(val ?? "").trim();
  if (!s) return fallback;
  const hasPct = s.includes("%");
  const n = Number(s.replace(/[%\s,]/g, ""));
  if (!Number.isFinite(n)) return fallback;
  if (hasPct || (n > 1 && n <= 100)) return Math.max(0, Math.min(1, n / 100));
  return Math.max(0, Math.min(1, n));
}

/** @param {any} val */
function isNo_(val) {
  return String(val ?? "").trim().toLowerCase() === "no";
}

/** @param {any} val */
function isYes_(val) {
  return String(val ?? "").trim().toLowerCase() === "yes";
}

/**
 * Converts a YYYY-MM-DD, Pulse sheet date (`1-Jan-21`, `15-Oct-26`), slash date,
 * or Excel serial into an integer Excel serial date (UTC midnight).
 * @param {any} raw
 * @returns {number | null}
 */
export function parseTermDateToSerial(raw) {
  if (raw === null || raw === undefined || raw === "") return null;
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw > 20000 && raw < 80000 ? Math.floor(raw) : null;
  }
  const s = String(raw).trim();
  if (!s) return null;
  if (/^\d{5}(?:\.\d+)?$/.test(s)) {
    const n = Math.floor(Number(s));
    return n > 20000 && n < 80000 ? n : null;
  }
  const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (iso) {
    const y = Number(iso[1]);
    const m = Number(iso[2]);
    const d = Number(iso[3]);
    if (m >= 1 && m <= 12 && d >= 1 && d <= 31) {
      return Math.round((Date.UTC(y, m - 1, d) - EXCEL_EPOCH_UTC_MS) / MS_PER_DAY);
    }
    return null;
  }
  const dmyText = /^(\d{1,2})[-/\s]([A-Za-z]{3,9})[-/\s](\d{2,4})$/.exec(s);
  if (dmyText) {
    const day = Number(dmyText[1]);
    const mIdx = MONTHS_SHORT.findIndex((ms) => ms.toLowerCase() === dmyText[2].slice(0, 3).toLowerCase());
    let yr = Number(dmyText[3]);
    if (yr < 100) yr += yr <= 69 ? 2000 : 1900;
    if (mIdx >= 0 && day >= 1 && day <= 31) {
      return Math.round((Date.UTC(yr, mIdx, day) - EXCEL_EPOCH_UTC_MS) / MS_PER_DAY);
    }
    return null;
  }
  const slash = /^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/.exec(s);
  if (slash) {
    const day = Number(slash[1]);
    const mo = Number(slash[2]);
    let yr = Number(slash[3]);
    if (yr < 100) yr += yr <= 69 ? 2000 : 1900;
    if (mo >= 1 && mo <= 12 && day >= 1 && day <= 31) {
      return Math.round((Date.UTC(yr, mo - 1, day) - EXCEL_EPOCH_UTC_MS) / MS_PER_DAY);
    }
    return null;
  }
  const ymOnly = /^(\d{4})-(\d{2})$/.exec(s);
  if (ymOnly) {
    return Math.round((Date.UTC(Number(ymOnly[1]), Number(ymOnly[2]) - 1, 1) - EXCEL_EPOCH_UTC_MS) / MS_PER_DAY);
  }
  const dt = new Date(s);
  if (!Number.isNaN(dt.getTime())) {
    const hasExplicitTz = /T\d{2}:\d{2}|Z$|[+-]\d{2}:?\d{2}$/i.test(s);
    const y = hasExplicitTz ? dt.getUTCFullYear() : dt.getFullYear();
    const m = hasExplicitTz ? dt.getUTCMonth() : dt.getMonth();
    const d = hasExplicitTz ? dt.getUTCDate() : dt.getDate();
    return Math.round((Date.UTC(y, m, d) - EXCEL_EPOCH_UTC_MS) / MS_PER_DAY);
  }
  return null;
}

/**
 * Converts a date input into ISO `YYYY-MM-DD`, or `""` if blank/invalid.
 * @param {any} raw
 * @returns {string}
 */
export function parseTermDateToIso(raw) {
  const serial = parseTermDateToSerial(raw);
  if (serial === null) return "";
  const dt = new Date(EXCEL_EPOCH_UTC_MS + serial * MS_PER_DAY);
  if (Number.isNaN(dt.getTime())) return "";
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const d = String(dt.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/**
 * Converts an Excel serial date to Pulse sheet format (`15-Oct-26`).
 * @param {number | null} serial
 * @returns {string}
 */
export function serialToSheetDate(serial) {
  if (serial === null || serial === undefined || !Number.isFinite(Number(serial))) return "";
  const dt = new Date(EXCEL_EPOCH_UTC_MS + Math.trunc(Number(serial)) * MS_PER_DAY);
  if (Number.isNaN(dt.getTime())) return "";
  const d = dt.getUTCDate();
  const m = MONTHS_SHORT[dt.getUTCMonth()];
  const y = String(dt.getUTCFullYear()).slice(-2);
  return `${d}-${m}-${y}`;
}

/**
 * Returns `YYYY-MM` from an Excel serial date.
 * @param {number | null} serial
 * @returns {string}
 */
export function serialToYm(serial) {
  if (serial === null || serial === undefined || !Number.isFinite(Number(serial))) return "";
  const dt = new Date(EXCEL_EPOCH_UTC_MS + Math.trunc(Number(serial)) * MS_PER_DAY);
  if (Number.isNaN(dt.getTime())) return "";
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}`;
}

/**
 * @param {any} raw
 * @returns {"standard" | "director_annual" | "director_alternative" | "ni_exempt"}
 */
export function normalizeNiMethod(raw) {
  const s = String(raw || "standard").trim().toLowerCase();
  if (VALID_NI_METHODS.has(s)) return /** @type {any} */ (s);
  return "standard";
}

/**
 * @param {any} emp
 * @param {any[]} rawTerms
 */
export function normalizeEmployeeTerms(emp, rawTerms = []) {
  const baseStartSerial = parseTermDateToSerial(emp?.start_date);
  const baseEndSerial = parseTermDateToSerial(emp?.end_date);
  const baseFteSalary = toNum_(emp?.fte_salary, 0);
  const baseFte = toNum_(emp?.fte, 1);
  const baseDeliveryPct = parseDeliveryFractionSafe(emp?.delivery_pct, 0);
  const baseRole = String(emp?.role_title || "").trim();
  const basePension = String(emp?.pension_pct ?? "Yes").trim() || "Yes";
  const baseStudentLoan = String(emp?.student_loan_plan ?? "No").trim() || "No";
  const baseNiMethod = normalizeNiMethod(
    emp?.ni_calculation_method ?? emp?.raw_scalars?._niCalculationMethod ?? "standard"
  );
  const baseDirAppointedIso = parseTermDateToIso(
    emp?.director_appointed_date ?? emp?.raw_scalars?._directorAppointedDate ?? ""
  );

  const list = Array.isArray(rawTerms)
    ? rawTerms
    : Array.isArray(emp?.metadata?._employeeTerms)
      ? emp.metadata._employeeTerms
      : [];

  const parsed = [];
  for (const t of list) {
    if (!t || typeof t !== "object") continue;
    const fromIso = parseTermDateToIso(t.effective_from_date ?? t.effectiveFromDate);
    const fromSerial = parseTermDateToSerial(fromIso);
    if (!fromIso || fromSerial === null) continue;
    const toIso = parseTermDateToIso(t.effective_to_date ?? t.effectiveToDate);
    const toSerial = toIso ? parseTermDateToSerial(toIso) : null;
    const pensionStr = String(t.pension_pct ?? t.pensionPct ?? basePension).trim() || "Yes";
    const slStr = String(t.student_loan_plan ?? t.studentLoanPlan ?? baseStudentLoan).trim() || "No";
    const changeRaw = String(t.change_type ?? t.changeType ?? "initial").trim().toLowerCase();
    parsed.push({
      id: t.id ? String(t.id) : null,
      employee_id: t.employee_id ? String(t.employee_id) : emp?.id ? String(emp.id) : null,
      effectiveFromDate: fromIso,
      effectiveToDate: toIso,
      startSerial: fromSerial,
      explicitEndSerial: toSerial,
      effectiveEndSerial: /** @type {number | null} */ (toSerial),
      roleTitle: String(t.role_title ?? t.roleTitle ?? baseRole).trim(),
      fteSalary: toNum_(t.fte_salary ?? t.fteSalary, baseFteSalary),
      fte: toNum_(t.fte, baseFte),
      deliveryPct: parseDeliveryFractionSafe(t.delivery_pct ?? t.deliveryPct, baseDeliveryPct),
      pensionPct: pensionStr,
      hasPension: !isNo_(pensionStr),
      studentLoanPlan: slStr,
      hasStudentLoan: isYes_(slStr),
      niCalculationMethod: normalizeNiMethod(t.ni_calculation_method ?? t.niCalculationMethod ?? baseNiMethod),
      directorAppointedDate: parseTermDateToIso(
        t.director_appointed_date ?? t.directorAppointedDate ?? baseDirAppointedIso
      ),
      changeType: VALID_TERM_CHANGE_TYPES.has(changeRaw) ? changeRaw : "initial",
      note: String(t.note || "").trim(),
      isSyntheticBaseline: false,
    });
  }

  parsed.sort((a, b) => a.startSerial - b.startSerial);

  // If employee has terms starting AFTER emp.start_date, prepend implicit baseline from scalar columns
  if (parsed.length > 0 && baseStartSerial !== null && parsed[0].startSerial > baseStartSerial) {
    parsed.unshift({
      id: null,
      employee_id: emp?.id ? String(emp.id) : null,
      effectiveFromDate: parseTermDateToIso(baseStartSerial),
      effectiveToDate: parseTermDateToIso(parsed[0].startSerial - 1),
      startSerial: baseStartSerial,
      explicitEndSerial: parsed[0].startSerial - 1,
      effectiveEndSerial: parsed[0].startSerial - 1,
      roleTitle: baseRole,
      fteSalary: baseFteSalary,
      fte: baseFte,
      deliveryPct: baseDeliveryPct,
      pensionPct: basePension,
      hasPension: !isNo_(basePension),
      studentLoanPlan: baseStudentLoan,
      hasStudentLoan: isYes_(baseStudentLoan),
      niCalculationMethod: baseNiMethod,
      directorAppointedDate: baseDirAppointedIso,
      changeType: "initial",
      note: "",
      isSyntheticBaseline: true,
    });
  }

  // Chain implicit end dates between consecutive terms
  for (let i = 0; i < parsed.length; i++) {
    const cur = parsed[i];
    const next = i + 1 < parsed.length ? parsed[i + 1] : null;
    if (next && (cur.explicitEndSerial === null || cur.explicitEndSerial >= next.startSerial)) {
      cur.effectiveEndSerial = next.startSerial - 1;
      cur.effectiveToDate = parseTermDateToIso(cur.effectiveEndSerial);
    } else if (cur.explicitEndSerial !== null) {
      cur.effectiveEndSerial = cur.explicitEndSerial;
    } else if (baseEndSerial !== null && !next) {
      cur.effectiveEndSerial = baseEndSerial;
    } else {
      cur.effectiveEndSerial = null;
    }
  }

  return parsed;
}

/**
 * Returns `true` when an employee can safely run through the legacy scalar fast path
 * for bit-for-bit day-1 IEEE-754 parity.
 * @param {any} emp
 * @param {any[]} normalizedTerms
 */
export function isStandardSingleTermEmployee(emp, normalizedTerms = []) {
  const empNi = normalizeNiMethod(
    emp?.ni_calculation_method ?? emp?.raw_scalars?._niCalculationMethod ?? "standard"
  );
  if (empNi !== "standard") return false;
  if (!Array.isArray(normalizedTerms) || normalizedTerms.length === 0) return true;
  if (normalizedTerms.length > 1) return false;
  const t = normalizedTerms[0];
  if (t.niCalculationMethod !== "standard") return false;
  const empStartSerial = parseTermDateToSerial(emp?.start_date);
  const empEndSerial = parseTermDateToSerial(emp?.end_date);
  const baseFteSalary = toNum_(emp?.fte_salary, 0);
  const baseFte = toNum_(emp?.fte, 1);
  const baseDel = parseDeliveryFractionSafe(emp?.delivery_pct, 0);
  const baseHasPension = !isNo_(emp?.pension_pct ?? "Yes");
  const baseHasSl = isYes_(emp?.student_loan_plan ?? "No");

  if (Math.abs(t.fteSalary - baseFteSalary) > 0.004) return false;
  if (Math.abs(t.fte - baseFte) > 0.0001) return false;
  if (Math.abs(t.deliveryPct - baseDel) > 0.0001) return false;
  if (Boolean(t.hasPension) !== baseHasPension) return false;
  if (Boolean(t.hasStudentLoan) !== baseHasSl) return false;
  if (empStartSerial !== null && t.startSerial > empStartSerial) return false;
  if (t.explicitEndSerial !== null && t.explicitEndSerial !== empEndSerial) return false;
  return true;
}

/**
 * Resolves day-weighted monthly compensation, delivery %, pension base, and active
 * term metadata for one employee in one calendar month (`mInfo`).
 *
 * @param {{
 *   emp: any,
 *   normalizedTerms: any[],
 *   empStartSerial: number | null,
 *   empEndSerial: number | null,
 *   monthMeta: { ym: string, startSerial: number, endSerial: number, daysInMonth: number, month1?: number },
 *   salaryIncreaseRules?: any[],
 *   sheetRowNum?: number | null,
 *   isSystemCommissionRow?: boolean,
 * }} params
 */
export function resolveEmployeeMonthlyTermComputation({
  emp,
  normalizedTerms = [],
  empStartSerial,
  empEndSerial,
  monthMeta,
  salaryIncreaseRules = [],
  sheetRowNum = null,
  isSystemCommissionRow = false,
}) {
  const mStart = monthMeta.startSerial;
  const mEnd = monthMeta.endSerial;
  const daysInM = Math.max(1, Number(monthMeta.daysInMonth) || 30);

  if (isStandardSingleTermEmployee(emp, normalizedTerms)) {
    return {
      isStandardSingleTerm: true,
      active: isEmployeeActiveInMonthSerial(empStartSerial, empEndSerial, mStart, mEnd),
      segments: [],
      totalGross: 0,
      deliveryPct: parseDeliveryFractionSafe(emp?.delivery_pct, 0),
      effectiveFteSalary: toNum_(emp?.fte_salary, 0),
      effectiveFte: toNum_(emp?.fte, 1),
      hasPension: !isNo_(emp?.pension_pct ?? "Yes"),
      hasStudentLoan: isYes_(emp?.student_loan_plan ?? "No"),
      erPensionBaseSalary: /** @type {number | null} */ (null),
      roleTitle: String(emp?.role_title || "").trim(),
      niCalculationMethod: /** @type {"standard" | "director_annual" | "director_alternative" | "ni_exempt"} */ ("standard"),
      directorAppointedDate: "",
      hasIncrease: false,
      appliedIncreaseRules: [],
    };
  }

  if (!isEmployeeActiveInMonthSerial(empStartSerial, empEndSerial, mStart, mEnd)) {
    const fallbackNi =
      normalizedTerms.length > 0
        ? normalizedTerms[normalizedTerms.length - 1].niCalculationMethod
        : normalizeNiMethod(emp?.ni_calculation_method ?? emp?.raw_scalars?._niCalculationMethod ?? "standard");
    const fallbackApp =
      normalizedTerms.length > 0
        ? normalizedTerms[normalizedTerms.length - 1].directorAppointedDate
        : parseTermDateToIso(emp?.director_appointed_date ?? emp?.raw_scalars?._directorAppointedDate ?? "");
    return {
      isStandardSingleTerm: false,
      active: false,
      segments: [],
      totalGross: 0,
      deliveryPct: parseDeliveryFractionSafe(emp?.delivery_pct, 0),
      effectiveFteSalary: 0,
      effectiveFte: 0,
      hasPension: !isNo_(emp?.pension_pct ?? "Yes"),
      hasStudentLoan: isYes_(emp?.student_loan_plan ?? "No"),
      erPensionBaseSalary: /** @type {number | null} */ (null),
      roleTitle: String(emp?.role_title || "").trim(),
      niCalculationMethod: fallbackNi,
      directorAppointedDate: fallbackApp,
      hasIncrease: false,
      appliedIncreaseRules: [],
    };
  }

  const winStart = Math.max(empStartSerial ?? mStart, mStart);
  const winEnd = Math.min(empEndSerial ?? mEnd, mEnd);
  const termsToUse =
    normalizedTerms.length > 0
      ? normalizedTerms
      : [
          {
            id: null,
            effectiveFromDate: parseTermDateToIso(empStartSerial ?? mStart),
            startSerial: empStartSerial ?? mStart,
            effectiveEndSerial: empEndSerial,
            roleTitle: String(emp?.role_title || "").trim(),
            fteSalary: toNum_(emp?.fte_salary, 0),
            fte: toNum_(emp?.fte, 1),
            deliveryPct: parseDeliveryFractionSafe(emp?.delivery_pct, 0),
            hasPension: !isNo_(emp?.pension_pct ?? "Yes"),
            hasStudentLoan: isYes_(emp?.student_loan_plan ?? "No"),
            niCalculationMethod: normalizeNiMethod(
              emp?.ni_calculation_method ?? emp?.raw_scalars?._niCalculationMethod ?? "standard"
            ),
            directorAppointedDate: parseTermDateToIso(
              emp?.director_appointed_date ?? emp?.raw_scalars?._directorAppointedDate ?? ""
            ),
            changeType: "initial",
          },
        ];

  const segments = [];
  let totalGross = 0;
  let deliveryWeightedGross = 0;
  let pensionEligibleGross = 0;
  let anyPension = false;
  let anyIncrease = false;
  const appliedRules = [];

  for (const term of termsToUse) {
    const tStart = Math.max(term.startSerial, winStart);
    const tEnd = Math.min(term.effectiveEndSerial ?? winEnd, winEnd);
    if (tEnd < tStart) continue;

    const segDays = tEnd - tStart + 1;
    let segFteSalary = term.fteSalary;
    if (
      !isSystemCommissionRow &&
      Array.isArray(salaryIncreaseRules) &&
      salaryIncreaseRules.length > 0 &&
      segFteSalary !== 0
    ) {
      // Only layer salary increase rules that take effect AFTER this explicit term's start date
      const eligibleRules = salaryIncreaseRules.filter((r) => {
        if (!r || r.enabled === false) return false;
        const rSerial = parseTermDateToSerial(r.effectiveDate);
        if (rSerial === null) return false;
        if (term.isSyntheticBaseline) return true;
        return rSerial > term.startSerial;
      });
      if (eligibleRules.length > 0) {
        const res = resolveEffectiveSalaryForMonth({
          baseEquivSalary: segFteSalary,
          employeeId: emp?.id || null,
          sheetRow: sheetRowNum ?? (Number(emp?.sheet_row_num) || null),
          monthStartSerial: tStart,
          rules: eligibleRules,
        });
        segFteSalary = res.effectiveSalary;
        if (res.hasIncrease) {
          anyIncrease = true;
          appliedRules.push(...(res.appliedRules || []));
        }
      }
    }

    const segMonthlyBase = (segFteSalary * term.fte) / 12;
    const segGross = segMonthlyBase * (segDays / daysInM);
    totalGross += segGross;
    deliveryWeightedGross += segGross * term.deliveryPct;
    if (term.hasPension) {
      anyPension = true;
      pensionEligibleGross += segGross;
    }

    segments.push({
      term,
      segStartSerial: tStart,
      segEndSerial: tEnd,
      segDays,
      segFteSalary,
      segFte: term.fte,
      segDeliveryPct: term.deliveryPct,
      segGross,
      segHasPension: Boolean(term.hasPension),
    });
  }

  if (segments.length === 0) {
    // Fallback to nearest prior term or employee scalar if gap exists between explicit_to_date and next term
    const latestPrior = [...termsToUse].reverse().find((t) => t.startSerial <= mEnd) || termsToUse[0];
    return {
      isStandardSingleTerm: false,
      active: false,
      segments: [],
      totalGross: 0,
      deliveryPct: latestPrior ? latestPrior.deliveryPct : parseDeliveryFractionSafe(emp?.delivery_pct, 0),
      effectiveFteSalary: 0,
      effectiveFte: 0,
      hasPension: latestPrior ? latestPrior.hasPension : !isNo_(emp?.pension_pct ?? "Yes"),
      hasStudentLoan: latestPrior ? latestPrior.hasStudentLoan : isYes_(emp?.student_loan_plan ?? "No"),
      erPensionBaseSalary: /** @type {number | null} */ (null),
      roleTitle: latestPrior ? latestPrior.roleTitle : String(emp?.role_title || "").trim(),
      niCalculationMethod: latestPrior ? latestPrior.niCalculationMethod : "standard",
      directorAppointedDate: latestPrior ? latestPrior.directorAppointedDate : "",
      hasIncrease: false,
      appliedIncreaseRules: [],
    };
  }

  const latestSeg = segments[segments.length - 1];
  const blendedDeliveryPct =
    totalGross > 0 ? deliveryWeightedGross / totalGross : latestSeg.segDeliveryPct;
  const erPensionBaseSalary =
    anyPension && pensionEligibleGross < totalGross - 1e-9 ? pensionEligibleGross : null;

  return {
    isStandardSingleTerm: false,
    active: true,
    segments,
    totalGross,
    deliveryPct: blendedDeliveryPct,
    effectiveFteSalary: latestSeg.segFteSalary,
    effectiveFte: latestSeg.segFte,
    hasPension: anyPension,
    hasStudentLoan: Boolean(latestSeg.term.hasStudentLoan),
    erPensionBaseSalary,
    roleTitle: latestSeg.term.roleTitle,
    niCalculationMethod: latestSeg.term.niCalculationMethod,
    directorAppointedDate: latestSeg.term.directorAppointedDate,
    hasIncrease: anyIncrease,
    appliedIncreaseRules: appliedRules,
  };
}

/**
 * Resolves annual UK NIC thresholds for a tax year from the monthly payroll tax table.
 * Preserves exact HMRC annual statutory amounts (£12,570 PT / £50,270 UEL / £5,000 or £9,100 ST)
 * instead of introducing rounding drift from `1048 * 12 = 12576` or `417 * 12 = 5004`.
 * @param {any} rawTbl
 */
export function resolveUkAnnualNicThresholds(rawTbl) {
  const tbl = normalizePayrollTaxTableEntry(rawTbl);
  const explicitAnnualPt = toNum_(rawTbl?.eeNicAnnualPrimaryThreshold, 0);
  const explicitAnnualUel = toNum_(rawTbl?.eeNicAnnualUel, 0);
  const explicitAnnualSt = toNum_(rawTbl?.erNicAnnualSecondaryThreshold, 0);

  const annualPt =
    explicitAnnualPt > 0
      ? explicitAnnualPt
      : Math.abs(tbl.eeNicPrimaryThreshold - 1048) <= 1.5
        ? 12570
        : round2(tbl.eeNicPrimaryThreshold * 12);

  const annualUel =
    explicitAnnualUel > 0
      ? explicitAnnualUel
      : Math.abs(tbl.eeNicUel - 4189) <= 1.5
        ? 50270
        : round2(tbl.eeNicUel * 12);

  const annualSt =
    explicitAnnualSt > 0
      ? explicitAnnualSt
      : Math.abs(tbl.erNicSecondaryThreshold - 417) <= 1.5
        ? 5000
        : Math.abs(tbl.erNicSecondaryThreshold - 758) <= 1.5
          ? 9100
          : round2(tbl.erNicSecondaryThreshold * 12);

  return {
    annualPt,
    annualUel,
    annualSt,
    eeNicRateMain: tbl.eeNicRateMain,
    eeNicRateAboveUel: tbl.eeNicRateAboveUel,
    erNicRateAboveSt: tbl.erNicRateAboveSt,
    tbl,
  };
}

/**
 * Computes UK tax-year (`6 Apr – 5 Apr`) start/end serials for a given `ukTaxYearCode` (e.g. `"27"` or `"27a"`).
 * @param {string} ukTaxYearCode
 */
export function getUkTaxYearBoundsSerials(ukTaxYearCode) {
  const digits = String(ukTaxYearCode || "").replace(/[^\d]/g, "");
  const endYy = digits ? parseInt(digits, 10) : NaN;
  if (!Number.isFinite(endYy)) return null;
  const endYear = endYy < 100 ? 2000 + endYy : endYy;
  const startSerial = Math.round((Date.UTC(endYear - 1, 3, 6) - EXCEL_EPOCH_UTC_MS) / MS_PER_DAY);
  const endSerial = Math.round((Date.UTC(endYear, 3, 5) - EXCEL_EPOCH_UTC_MS) / MS_PER_DAY);
  return { endYear, startSerial, endSerial };
}

/**
 * Computes HMRC CA44 pro-rata factor (`weeks / 52`) for a mid-tax-year director appointment.
 * @param {string} ukTaxYearCode
 * @param {string | number | null} directorAppointedDate
 */
export function computeDirectorshipProRataFactor(ukTaxYearCode, directorAppointedDate) {
  const bounds = getUkTaxYearBoundsSerials(ukTaxYearCode);
  const appointedSerial =
    typeof directorAppointedDate === "number"
      ? directorAppointedDate
      : parseTermDateToSerial(directorAppointedDate);
  if (!bounds || appointedSerial === null) {
    return { factor: 1, weeks: 52, isProRated: false, appointedSerial: null };
  }
  if (appointedSerial <= bounds.startSerial) {
    return { factor: 1, weeks: 52, isProRated: false, appointedSerial };
  }
  if (appointedSerial > bounds.endSerial) {
    return { factor: 0, weeks: 0, isProRated: true, appointedSerial };
  }
  const taxWeek0 = Math.min(51, Math.max(0, Math.floor((appointedSerial - bounds.startSerial) / 7)));
  const weeks = 52 - taxWeek0;
  return { factor: weeks / 52, weeks, isProRated: weeks < 52, appointedSerial };
}

/**
 * Computes cumulative UK Director Employee & Employer NIC due on `ytdGross`.
 * @param {number} ytdGross
 * @param {ReturnType<typeof resolveUkAnnualNicThresholds>} annualTbl
 * @param {number} proRataFactor
 */
export function computeCumulativeAnnualNicDue(ytdGross, annualTbl, proRataFactor = 1) {
  const gross = Math.max(0, Number(ytdGross) || 0);
  const factor = Math.max(0, Math.min(1, Number(proRataFactor) || 0));
  const pt = annualTbl.annualPt * factor;
  const uel = annualTbl.annualUel * factor;
  const st = annualTbl.annualSt * factor;

  let ytdEeNic = 0;
  if (gross > pt) {
    if (gross > uel) {
      ytdEeNic =
        (uel - pt) * annualTbl.eeNicRateMain +
        (gross - uel) * annualTbl.eeNicRateAboveUel;
    } else {
      ytdEeNic = (gross - pt) * annualTbl.eeNicRateMain;
    }
  }
  const ytdErNic = gross > st ? (gross - st) * annualTbl.erNicRateAboveSt : 0;

  return {
    ytdEeNic,
    ytdErNic,
    proRatedPt: pt,
    proRatedUel: uel,
    proRatedSt: st,
  };
}

/**
 * Evaluates Employee & Employer NIC for a single month under any of the 4 UK NI methods:
 *   - `standard`: regular monthly earnings period
 *   - `ni_exempt`: £0 EE NIC & £0 ER NIC
 *   - `director_annual`: cumulative tax-year earnings period every month
 *   - `director_alternative`: monthly Apr–Feb, cumulative balancing reconciliation in March (or leaving month)
 *
 * Mutates a cloned/new `nextState` object (pure: never mutates `state`).
 * @param {{
 *   niCalculationMethod: string,
 *   directorAppointedDate?: string,
 *   monthGross: number,
 *   monthMeta: { ym: string, month1: number, ukTaxYearCode: string, startSerial: number, endSerial: number },
 *   taxTable: any,
 *   empEndSerial?: number | null,
 *   state?: { taxYearCode: string, ytdGross: number, ytdEeNic: number, ytdErNic: number } | null,
 * }} params
 */
export function computeDirectorCumulativeNicForMonth({
  niCalculationMethod,
  directorAppointedDate = "",
  monthGross,
  monthMeta,
  taxTable,
  empEndSerial = null,
  state = null,
}) {
  const method = normalizeNiMethod(niCalculationMethod);
  const taxYearCode = String(monthMeta.ukTaxYearCode || "").replace(/[^0-9]/g, "");
  const isSameTaxYear = state && state.taxYearCode === taxYearCode;
  const baseState = isSameTaxYear
    ? { ...state }
    : { taxYearCode, ytdGross: 0, ytdEeNic: 0, ytdErNic: 0 };

  if (method === "ni_exempt") {
    return {
      ee_nic: 0,
      er_nic: 0,
      isBalancingMonth: false,
      effectiveMethod: "ni_exempt",
      nextState: baseState,
    };
  }

  const gross = Math.max(0, Number(monthGross) || 0);
  const stdTaxes = computePayrollTaxesForMonthlySalaryCore(gross, { hasStudentLoan: false, hasPension: false }, taxTable);

  if (method === "standard") {
    return {
      ee_nic: stdTaxes.ee_nic,
      er_nic: stdTaxes.er_nic,
      isBalancingMonth: false,
      effectiveMethod: "standard",
      nextState: baseState,
    };
  }

  const proRata = computeDirectorshipProRataFactor(taxYearCode, directorAppointedDate);
  // Before director appointment month: regular standard monthly NIC, excluded from director cumulative pool
  if (proRata.appointedSerial !== null && monthMeta.endSerial < proRata.appointedSerial) {
    return {
      ee_nic: stdTaxes.ee_nic,
      er_nic: stdTaxes.er_nic,
      isBalancingMonth: false,
      effectiveMethod: "standard",
      nextState: baseState,
    };
  }

  const nextYtdGross = baseState.ytdGross + gross;
  const isMarch = Number(monthMeta.month1) === 3;
  const isFinalActiveMonth =
    empEndSerial !== null &&
    empEndSerial !== undefined &&
    empEndSerial >= monthMeta.startSerial &&
    empEndSerial <= monthMeta.endSerial;
  const runCumulative = method === "director_annual" || isMarch || isFinalActiveMonth;

  if (!runCumulative) {
    return {
      ee_nic: stdTaxes.ee_nic,
      er_nic: stdTaxes.er_nic,
      isBalancingMonth: false,
      effectiveMethod: method,
      nextState: {
        taxYearCode,
        ytdGross: nextYtdGross,
        ytdEeNic: baseState.ytdEeNic + stdTaxes.ee_nic,
        ytdErNic: baseState.ytdErNic + stdTaxes.er_nic,
      },
    };
  }

  const annualTbl = resolveUkAnnualNicThresholds(taxTable);
  const due = computeCumulativeAnnualNicDue(nextYtdGross, annualTbl, proRata.factor);
  const ee_nic = Math.max(0, due.ytdEeNic - baseState.ytdEeNic);
  const er_nic = Math.max(0, due.ytdErNic - baseState.ytdErNic);

  return {
    ee_nic,
    er_nic,
    isBalancingMonth: method === "director_alternative" && (isMarch || isFinalActiveMonth),
    effectiveMethod: method,
    proRataWeeks: proRata.weeks,
    proRatedPt: due.proRatedPt,
    proRatedSt: due.proRatedSt,
    nextState: {
      taxYearCode,
      ytdGross: nextYtdGross,
      ytdEeNic: baseState.ytdEeNic + ee_nic,
      ytdErNic: baseState.ytdErNic + er_nic,
    },
  };
}

/**
 * Pre-seeds UK tax-year-to-date gross/EE NIC/ER NIC when a client's FY horizon
 * starts after April (e.g. Jan–Dec FY starts in month 10 of the UK tax year).
 * @param {{
 *   emp: any,
 *   normalizedTerms: any[],
 *   empStartSerial: number | null,
 *   empEndSerial: number | null,
 *   firstMonthYm: string,
 *   resolveTaxTableFn: (ukTaxYearCode: string) => any,
 *   salaryIncreaseRules?: any[],
 *   sheetRowNum?: number | null,
 * }} params
 */
export function preseedDirectorTaxYearState({
  emp,
  normalizedTerms,
  empStartSerial,
  empEndSerial,
  firstMonthYm,
  resolveTaxTableFn,
  salaryIncreaseRules = [],
  sheetRowNum = null,
}) {
  const firstMeta = buildMonthMetaFromYm(firstMonthYm);
  if (!firstMeta || firstMeta.month1 === 4) {
    return null;
  }
  const hasAnyDirectorTerm =
    normalizedTerms.some((t) => t.niCalculationMethod === "director_annual" || t.niCalculationMethod === "director_alternative") ||
    ["director_annual", "director_alternative"].includes(
      normalizeNiMethod(emp?.ni_calculation_method ?? emp?.raw_scalars?._niCalculationMethod ?? "standard")
    );
  if (!hasAnyDirectorTerm) return null;

  const taxYearStartYr = firstMeta.month1 <= 3 ? firstMeta.year - 1 : firstMeta.year;
  const taxYearCode = String(taxYearStartYr + 1).slice(-2);
  let state = { taxYearCode, ytdGross: 0, ytdEeNic: 0, ytdErNic: 0 };

  let y = taxYearStartYr;
  let m1 = 4;
  while (y < firstMeta.year || (y === firstMeta.year && m1 < firstMeta.month1)) {
    const ym = `${y}-${String(m1).padStart(2, "0")}`;
    const mm = buildMonthMetaFromYm(ym);
    if (mm) {
      const termComp = resolveEmployeeMonthlyTermComputation({
        emp,
        normalizedTerms,
        empStartSerial,
        empEndSerial,
        monthMeta: mm,
        salaryIncreaseRules,
        sheetRowNum,
      });
      if (termComp.active && (termComp.niCalculationMethod === "director_annual" || termComp.niCalculationMethod === "director_alternative")) {
        const tbl = resolveTaxTableFn(mm.ukTaxYearCode);
        const monthGross = termComp.isStandardSingleTerm
          ? prorateMonthlySalary(
              (toNum_(emp?.fte_salary, 0) * toNum_(emp?.fte, 1)) / 12,
              empStartSerial,
              empEndSerial,
              mm.startSerial,
              mm.endSerial,
              mm.daysInMonth
            )
          : termComp.totalGross;
        const nicRes = computeDirectorCumulativeNicForMonth({
          niCalculationMethod: termComp.niCalculationMethod,
          directorAppointedDate: termComp.directorAppointedDate,
          monthGross,
          monthMeta: mm,
          taxTable: tbl,
          empEndSerial,
          state,
        });
        state = nicRes.nextState;
      }
    }
    m1 += 1;
    if (m1 > 12) {
      m1 = 1;
      y += 1;
    }
  }
  return state;
}

// ============================================================================
// PER-DIRECTOR DIVIDEND SCHEDULE GENERATOR & COMPILER
// ============================================================================

/** @param {string} ym */
function ymToMonthsSince0_(ym) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(ym || "").trim());
  if (!m) return null;
  return Number(m[1]) * 12 + (Number(m[2]) - 1);
}

/**
 * Generates default monthly dividend item entries from a schedule definition
 * (`monthly`, `quarterly`, `annual`, or `custom`).
 * @param {any} schedule
 * @param {string[]} horizonYms
 */
export function generateScheduleMonthlyItems(schedule, horizonYms = []) {
  const freq = String(schedule?.frequency || "monthly").trim().toLowerCase();
  if (freq === "custom") return [];
  const defaultAmt = round2(toNum_(schedule?.default_amount ?? schedule?.defaultAmount, 0));
  const delPct = parseDeliveryFractionSafe(schedule?.delivery_pct ?? schedule?.deliveryPct, 0);
  const startYm = String(schedule?.start_ym ?? schedule?.startYm ?? "").trim();
  const endYm = String(schedule?.end_ym ?? schedule?.endYm ?? "").trim();

  const sortedYms = [...new Set((horizonYms || []).filter((y) => /^\d{4}-\d{2}$/.test(y)))].sort();
  if (sortedYms.length === 0) return [];
  const anchorYm = /^\d{4}-\d{2}$/.test(startYm) ? startYm : sortedYms[0];
  const anchorIdx = ymToMonthsSince0_(anchorYm);
  if (anchorIdx === null) return [];

  const step = freq === "quarterly" ? 3 : freq === "annual" ? 12 : 1;
  const out = [];
  for (const ym of sortedYms) {
    if (startYm && ym < startYm) continue;
    if (endYm && ym > endYm) continue;
    const idx = ymToMonthsSince0_(ym);
    if (idx === null || idx < anchorIdx) continue;
    if ((idx - anchorIdx) % step !== 0) continue;
    out.push({
      period_ym: ym,
      amount: defaultAmt,
      delivery_pct: delPct,
      status: "planned",
      notes: "",
    });
  }
  return out;
}

/**
 * Compiles all active `pulse_director_dividend_schedules` + `pulse_director_dividend_items`
 * deterministically into `Outgoings` Row 118 (and Row 119 only when blended delivery % varies
 * across months). Preserves arithmetic formulas from `schedule.metadata._preservedFormulasByYm`.
 *
 * @param {{
 *   schedules?: any[],
 *   items?: any[],
 *   horizonYms?: string[],
 *   currencySymbol?: string,
 * }} params
 */
export function compileDirectorDividendSchedules({
  schedules = [],
  items = [],
  horizonYms = [],
  currencySymbol = "£",
} = {}) {
  const activeSchedules = (schedules || []).filter((s) => s && s.is_active !== false);
  const itemsBySched = new Map();
  for (const it of items || []) {
    if (!it || !it.schedule_id) continue;
    const k = String(it.schedule_id);
    if (!itemsBySched.has(k)) itemsBySched.set(k, []);
    itemsBySched.get(k).push(it);
  }

  /** @type {Record<string, number>} */
  const totalByYm = {};
  /** @type {Record<string, number>} */
  const deliveryByYm = {};
  /** @type {Record<string, number>} */
  const nonDeliveryByYm = {};
  /** @type {Record<string, string[]>} */
  const breakdownLinesByYm = {};
  /** @type {Record<string, string>} */
  const preservedFormulasByYm = {};

  const ymSet = new Set((horizonYms || []).filter((y) => /^\d{4}-\d{2}$/.test(y)));
  for (const sched of activeSchedules) {
    const sId = String(sched.id || "");
    const schedDelPct = parseDeliveryFractionSafe(sched.delivery_pct, 0);
    const schedItems = sId && itemsBySched.has(sId) ? itemsBySched.get(sId) : [];
    const schedFormulas =
      sched?.metadata?._preservedFormulasByYm && typeof sched.metadata._preservedFormulasByYm === "object"
        ? sched.metadata._preservedFormulasByYm
        : {};

    for (const it of schedItems) {
      const ym = String(it.period_ym || "").trim();
      if (!/^\d{4}-\d{2}$/.test(ym) || PROTOTYPE_KEYS.has(ym)) continue;
      const amt = toNum_(it.amount, 0);
      if (Math.abs(amt) < 1e-9) continue;
      ymSet.add(ym);
      const itemDelPct =
        it.delivery_pct !== undefined && it.delivery_pct !== null && it.delivery_pct !== ""
          ? parseDeliveryFractionSafe(it.delivery_pct, schedDelPct)
          : schedDelPct;
      const delPart = amt * itemDelPct;
      const nonDelPart = amt - delPart;
      totalByYm[ym] = (totalByYm[ym] || 0) + amt;
      deliveryByYm[ym] = (deliveryByYm[ym] || 0) + delPart;
      nonDeliveryByYm[ym] = (nonDeliveryByYm[ym] || 0) + nonDelPart;
      if (!breakdownLinesByYm[ym]) breakdownLinesByYm[ym] = [];
      breakdownLinesByYm[ym].push(
        `${String(sched.director_name || "Director").trim()}: ${currencySymbol}${round2(amt).toFixed(2)}` +
          ` (${Math.round(itemDelPct * 100)}% delivery${it.status && it.status !== "planned" ? `, ${it.status}` : ""})`
      );
      if (
        activeSchedules.length === 1 &&
        typeof schedFormulas[ym] === "string" &&
        schedFormulas[ym].trim().startsWith("=")
      ) {
        preservedFormulasByYm[ym] = schedFormulas[ym].trim();
      }
    }
  }

  const nonZeroYms = Object.keys(totalByYm)
    .filter((ym) => Math.abs(totalByYm[ym]) >= 1e-9)
    .sort();

  const allSameBlend = (() => {
    if (nonZeroYms.length === 0) return true;
    const firstRatio = deliveryByYm[nonZeroYms[0]] / totalByYm[nonZeroYms[0]];
    for (let i = 1; i < nonZeroYms.length; i++) {
      const ym = nonZeroYms[i];
      const ratio = deliveryByYm[ym] / totalByYm[ym];
      if (Math.abs(ratio - firstRatio) > 0.0005) return false;
    }
    return true;
  })();

  const singleRowMode = activeSchedules.length === 0 || nonZeroYms.length <= 1 || allSameBlend;
  const constantBlendPct =
    nonZeroYms.length > 0
      ? Number((deliveryByYm[nonZeroYms[0]] / totalByYm[nonZeroYms[0]]).toFixed(6))
      : activeSchedules.length === 1
        ? parseDeliveryFractionSafe(activeSchedules[0].delivery_pct, 0)
        : 0;

  /** @type {Record<string, string>} */
  const notesByYm = {};
  if (activeSchedules.length >= 2) {
    for (const ym of nonZeroYms) {
      if (breakdownLinesByYm[ym]?.length) {
        notesByYm[ym] = breakdownLinesByYm[ym].join("\n");
      }
    }
  }

  const row118 = singleRowMode
    ? {
        name:
          activeSchedules.length === 1 && String(activeSchedules[0].director_name || "").trim()
            ? String(activeSchedules[0].director_name).trim()
            : "Div in lieu of salary",
        deliveryPct: constantBlendPct,
        monthlyYmAmounts: Object.fromEntries(nonZeroYms.map((ym) => [ym, round2(totalByYm[ym])])),
        fieldFormulasByYm: { ...preservedFormulasByYm },
        notesByYm,
      }
    : {
        name: "Director dividends (delivery)",
        deliveryPct: 1,
        monthlyYmAmounts: Object.fromEntries(
          nonZeroYms
            .filter((ym) => Math.abs(deliveryByYm[ym] || 0) >= 1e-9)
            .map((ym) => [ym, round2(deliveryByYm[ym])])
        ),
        fieldFormulasByYm: {},
        notesByYm,
      };

  const row119 = singleRowMode
    ? null
    : {
        name: "Director dividends (non-delivery)",
        deliveryPct: 0,
        monthlyYmAmounts: Object.fromEntries(
          nonZeroYms
            .filter((ym) => Math.abs(nonDeliveryByYm[ym] || 0) >= 1e-9)
            .map((ym) => [ym, round2(nonDeliveryByYm[ym])])
        ),
        fieldFormulasByYm: {},
        notesByYm: {},
      };

  return {
    singleRowMode,
    activeScheduleCount: activeSchedules.length,
    nonZeroYms,
    totalByYm: Object.fromEntries(nonZeroYms.map((ym) => [ym, round2(totalByYm[ym])])),
    deliveryByYm: Object.fromEntries(nonZeroYms.map((ym) => [ym, round2(deliveryByYm[ym] || 0)])),
    nonDeliveryByYm: Object.fromEntries(nonZeroYms.map((ym) => [ym, round2(nonDeliveryByYm[ym] || 0)])),
    breakdownLinesByYm,
    row118,
    row119,
  };
}
