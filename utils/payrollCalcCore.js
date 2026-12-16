/**
 * ============================================================================
 * UNIFIED PAYROLL & EMPLOYMENT ALLOWANCE CALCULATION CORE
 * ============================================================================
 * Client- & server-safe pure calculation module shared across:
 *   - `services/calcEngine/salariesCalc.js` (Salaries tab)
 *   - `services/calcEngine/outgoingsCalc.js` (Budget server rollups)
 *   - `utils/budgetCalcHelper.js` & `components/BudgetView.jsx` (Budget live UI)
 *
 * Strictly zero server-only imports.
 * ============================================================================
 */

const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MS_PER_DAY = 86400000;
const EXCEL_EPOCH_UTC_MS = Date.UTC(1899, 11, 30);

export const DEFAULT_SALARY_PARITY_MIN_FY_START_YM = "2027-01";

export const DEFAULT_PAYROLL_TAX_TABLE = Object.freeze({
  erNicThresholdMonthly: 417,
  erNicRate: 0.15,
  pensionLowerMonthly: 520,
  pensionUpperMonthly: 4189,
  erPensionRate: 0.03,
  erNicSecondaryThreshold: 417,
  erNicRateAboveSt: 0.15,
  pensionMinThreshold: 520,
  pensionMaxThreshold: 4189,
  pensionErRate: 0.03,
});

function toNum(val, fallback = 0) {
  if (typeof val === "number") return Number.isFinite(val) ? val : fallback;
  if (val === null || val === undefined || val === "") return fallback;
  const s = String(val).trim();
  if (!s || s === "-" || s === "£-" || s === "$-" || s === "€-") return fallback;
  const isNeg = (s.startsWith("(") && s.endsWith(")")) || s.startsWith("-");
  const cleaned = s.replace(/[£$€%,\s()]/g, "");
  if (!cleaned) return fallback;
  const n = Number(cleaned);
  if (!Number.isFinite(n)) return fallback;
  return isNeg ? -Math.abs(n) : n;
}

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

export function isBudgetSalaryParityFy(
  fyStartYm,
  { minFyStartYm = DEFAULT_SALARY_PARITY_MIN_FY_START_YM, parityByFy = null } = {}
) {
  const cleanYm = String(fyStartYm || "").trim();
  if (!/^\d{4}-\d{2}$/.test(cleanYm)) return false;
  if (
    parityByFy &&
    typeof parityByFy === "object" &&
    !PROTOTYPE_KEYS.has(cleanYm) &&
    Object.prototype.hasOwnProperty.call(parityByFy, cleanYm) &&
    typeof parityByFy[cleanYm] === "boolean"
  ) {
    return parityByFy[cleanYm];
  }
  const cleanMin = /^\d{4}-\d{2}$/.test(String(minFyStartYm || "").trim())
    ? String(minFyStartYm).trim()
    : DEFAULT_SALARY_PARITY_MIN_FY_START_YM;
  return cleanYm >= cleanMin;
}

export function ukTaxYearCodeForYm(ym) {
  const m = String(ym || "").trim().match(/^(\d{4})-(\d{2})$/);
  if (!m) return "";
  const year = Number(m[1]);
  const month1 = Number(m[2]);
  if (!Number.isInteger(year) || !Number.isInteger(month1) || month1 < 1 || month1 > 12) return "";
  const taxYearEnd = month1 <= 3 ? year : year + 1;
  return String(taxYearEnd).slice(-2).padStart(2, "0");
}

export function buildMonthMetaFromSerial(startSerial) {
  const serial = Number(startSerial);
  if (!Number.isFinite(serial)) return null;
  const dt = new Date(EXCEL_EPOCH_UTC_MS + Math.trunc(serial) * MS_PER_DAY);
  if (Number.isNaN(dt.getTime())) return null;
  const year = dt.getUTCFullYear();
  const month1 = dt.getUTCMonth() + 1;
  const daysInMonth = new Date(Date.UTC(year, month1, 0)).getUTCDate();
  const mStart = Math.round((Date.UTC(year, month1 - 1, 1) - EXCEL_EPOCH_UTC_MS) / MS_PER_DAY);
  const mEnd = Math.round((Date.UTC(year, month1 - 1, daysInMonth) - EXCEL_EPOCH_UTC_MS) / MS_PER_DAY);
  const ym = `${year}-${String(month1).padStart(2, "0")}`;
  return {
    ym,
    year,
    month1,
    daysInMonth,
    startSerial: mStart,
    endSerial: mEnd,
    ukTaxYearCode: ukTaxYearCodeForYm(ym),
  };
}

export function buildMonthMetaFromYm(ym) {
  const m = String(ym || "").trim().match(/^(\d{4})-(\d{2})$/);
  if (!m) return null;
  const year = Number(m[1]);
  const month1 = Number(m[2]);
  if (!Number.isInteger(year) || !Number.isInteger(month1) || month1 < 1 || month1 > 12) return null;
  const daysInMonth = new Date(Date.UTC(year, month1, 0)).getUTCDate();
  const startSerial = Math.round((Date.UTC(year, month1 - 1, 1) - EXCEL_EPOCH_UTC_MS) / MS_PER_DAY);
  const endSerial = Math.round((Date.UTC(year, month1 - 1, daysInMonth) - EXCEL_EPOCH_UTC_MS) / MS_PER_DAY);
  return {
    ym: `${year}-${String(month1).padStart(2, "0")}`,
    year,
    month1,
    daysInMonth,
    startSerial,
    endSerial,
    ukTaxYearCode: ukTaxYearCodeForYm(`${year}-${String(month1).padStart(2, "0")}`),
  };
}

export function normalizePayrollTaxTableEntry(rawTbl) {
  const tbl = rawTbl && typeof rawTbl === "object" ? rawTbl : {};
  const erNicSecondaryThreshold = toNum(
    tbl.erNicSecondaryThreshold ?? tbl.erNicThresholdMonthly ?? tbl.B83,
    DEFAULT_PAYROLL_TAX_TABLE.erNicSecondaryThreshold
  );
  const erNicRateAboveSt = toNum(
    tbl.erNicRateAboveSt ?? tbl.erNicRate ?? tbl.C84,
    DEFAULT_PAYROLL_TAX_TABLE.erNicRateAboveSt
  );
  const pensionMinThreshold = toNum(
    tbl.pensionMinThreshold ?? tbl.pensionLowerMonthly ?? tbl.B90,
    DEFAULT_PAYROLL_TAX_TABLE.pensionMinThreshold
  );
  const pensionMaxThreshold = toNum(
    tbl.pensionMaxThreshold ?? tbl.pensionUpperMonthly ?? tbl.B91,
    DEFAULT_PAYROLL_TAX_TABLE.pensionMaxThreshold
  );
  const pensionErRate = toNum(
    tbl.pensionErRate ?? tbl.erPensionRate ?? tbl.C93,
    DEFAULT_PAYROLL_TAX_TABLE.pensionErRate
  );

  return {
    ...tbl,
    erNicSecondaryThreshold,
    erNicRateAboveSt,
    pensionMinThreshold,
    pensionMaxThreshold,
    pensionErRate,
    erNicThresholdMonthly: erNicSecondaryThreshold,
    erNicRate: erNicRateAboveSt,
    pensionLowerMonthly: pensionMinThreshold,
    pensionUpperMonthly: pensionMaxThreshold,
    erPensionRate: pensionErRate,
    eeNicPrimaryThreshold: toNum(tbl.eeNicPrimaryThreshold, 0),
    eeNicUel: toNum(tbl.eeNicUel, 0),
    eeNicMaxMain: toNum(tbl.eeNicMaxMain, 0),
    eeNicRateMain: toNum(tbl.eeNicRateMain, 0),
    eeNicRateAboveUel: toNum(tbl.eeNicRateAboveUel, 0),
    studentLoanThreshold: toNum(tbl.studentLoanThreshold, 0),
    studentLoanRate: toNum(tbl.studentLoanRate, 0),
    pensionEeRate: toNum(tbl.pensionEeRate, 0),
    payePersonalAllowance: toNum(tbl.payePersonalAllowance, 0),
    payeBasicLimit: toNum(tbl.payeBasicLimit, 0),
    payeHigherLimit: toNum(tbl.payeHigherLimit, 0),
    payeBasicRate: toNum(tbl.payeBasicRate, 0),
    payeHigherRate: toNum(tbl.payeHigherRate, 0),
    payeAdditionalRate: toNum(tbl.payeAdditionalRate, 0),
    payeBasicTaxMax: toNum(tbl.payeBasicTaxMax, 0),
    payeHigherTaxMax: toNum(tbl.payeHigherTaxMax, 0),
    payeTaperStart: toNum(tbl.payeTaperStart, 0),
    payeTaperEnd: toNum(tbl.payeTaperEnd, 0),
    payeTaperRate: toNum(tbl.payeTaperRate, 0),
    payeTaperMaxReduction: toNum(tbl.payeTaperMaxReduction, 0),
  };
}

export function isAllZeroPlaceholderTaxTable(rawTbl) {
  if (!rawTbl || typeof rawTbl !== "object") return true;
  const erThresh = toNum(rawTbl.erNicSecondaryThreshold ?? rawTbl.erNicThresholdMonthly ?? rawTbl.B83, 0);
  const erRate = toNum(rawTbl.erNicRateAboveSt ?? rawTbl.erNicRate ?? rawTbl.C84, 0);
  const penMin = toNum(rawTbl.pensionMinThreshold ?? rawTbl.pensionLowerMonthly ?? rawTbl.B90, 0);
  const penMax = toNum(rawTbl.pensionMaxThreshold ?? rawTbl.pensionUpperMonthly ?? rawTbl.B91, 0);
  const penErRate = toNum(rawTbl.pensionErRate ?? rawTbl.erPensionRate ?? rawTbl.C93, 0);
  const eeThresh = toNum(rawTbl.eeNicPrimaryThreshold, 0);
  const eeRate = toNum(rawTbl.eeNicRateMain, 0);
  const payePa = toNum(rawTbl.payePersonalAllowance, 0);
  const payeBasic = toNum(rawTbl.payeBasicRate, 0);
  return (
    erThresh === 0 &&
    erRate === 0 &&
    penMin === 0 &&
    penMax === 0 &&
    penErRate === 0 &&
    eeThresh === 0 &&
    eeRate === 0 &&
    payePa === 0 &&
    payeBasic === 0
  );
}

function isSingleTaxTableObject(obj) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return false;
  return (
    Object.prototype.hasOwnProperty.call(obj, "erNicSecondaryThreshold") ||
    Object.prototype.hasOwnProperty.call(obj, "erNicThresholdMonthly") ||
    Object.prototype.hasOwnProperty.call(obj, "payePersonalAllowance") ||
    Object.prototype.hasOwnProperty.call(obj, "erNicRate") ||
    Object.prototype.hasOwnProperty.call(obj, "erNicRateAboveSt") ||
    Object.prototype.hasOwnProperty.call(obj, "B83")
  );
}

export function resolvePayrollTaxTableForMonth(taxTablesOrTable, ukTaxYearCode = "") {
  if (!taxTablesOrTable || typeof taxTablesOrTable !== "object") {
    return { ...DEFAULT_PAYROLL_TAX_TABLE };
  }
  if (isSingleTaxTableObject(taxTablesOrTable)) {
    return isAllZeroPlaceholderTaxTable(taxTablesOrTable)
      ? { ...DEFAULT_PAYROLL_TAX_TABLE }
      : normalizePayrollTaxTableEntry(taxTablesOrTable);
  }

  const cleanCode = String(ukTaxYearCode || "").trim();
  if (
    cleanCode &&
    !PROTOTYPE_KEYS.has(cleanCode) &&
    Object.prototype.hasOwnProperty.call(taxTablesOrTable, cleanCode) &&
    !isAllZeroPlaceholderTaxTable(taxTablesOrTable[cleanCode])
  ) {
    return normalizePayrollTaxTableEntry(taxTablesOrTable[cleanCode]);
  }

  const validKeys = Object.keys(taxTablesOrTable)
    .filter((k) => !PROTOTYPE_KEYS.has(k) && taxTablesOrTable[k] && typeof taxTablesOrTable[k] === "object")
    .filter((k) => !isAllZeroPlaceholderTaxTable(taxTablesOrTable[k]))
    .sort();

  if (validKeys.length === 0) {
    return { ...DEFAULT_PAYROLL_TAX_TABLE };
  }

  const numericEntries = [];
  const otherKeys = [];
  for (const k of validKeys) {
    const digits = k.replace(/[^0-9]/g, "");
    if (digits.length > 0) {
      const n = parseInt(digits, 10);
      if (Number.isFinite(n)) {
        numericEntries.push({ key: k, num: n });
        continue;
      }
    }
    otherKeys.push(k);
  }

  if (numericEntries.length > 0) {
    numericEntries.sort((a, b) => a.num - b.num);
    const targetDigits = cleanCode.replace(/[^0-9]/g, "");
    const targetNum = targetDigits.length > 0 ? parseInt(targetDigits, 10) : NaN;
    if (Number.isFinite(targetNum)) {
      let best = numericEntries[0];
      for (const entry of numericEntries) {
        if (entry.num <= targetNum) best = entry;
      }
      return normalizePayrollTaxTableEntry(taxTablesOrTable[best.key]);
    }
    return normalizePayrollTaxTableEntry(taxTablesOrTable[numericEntries[numericEntries.length - 1].key]);
  }

  return normalizePayrollTaxTableEntry(taxTablesOrTable[otherKeys[otherKeys.length - 1]]);
}

/**
 * Verbatim `Salaries!L154` date-window activity check.
 */
export function isEmployeeActiveInMonthSerial(startSerial, endSerial, mStart, mEnd) {
  if (
    startSerial === null ||
    startSerial === undefined ||
    mStart === null ||
    mStart === undefined ||
    mEnd === null ||
    mEnd === undefined
  ) {
    return false;
  }
  if (startSerial > mEnd) return false;
  if (endSerial !== null && endSerial !== undefined && (endSerial < mStart || endSerial < startSerial)) {
    return false;
  }
  return true;
}

/**
 * Verbatim `Salaries!L154` calendar-day proration.
 */
export function prorateMonthlySalary(baseMonthly, startSerial, endSerial, mStart, mEnd, daysInMonth) {
  const base = Number(baseMonthly) || 0;
  const days = Number(daysInMonth) || 0;
  if (base === 0 || days <= 0) return 0;

  if (startSerial <= mStart && (endSerial === null || endSerial === undefined || endSerial >= mEnd)) {
    return base;
  }
  if (startSerial < mStart && endSerial !== null && endSerial !== undefined && endSerial < mEnd) {
    return base * ((endSerial - mStart + 1) / days);
  }
  if (startSerial > mStart && (endSerial === null || endSerial === undefined || endSerial > mEnd)) {
    return base * ((mEnd - startSerial + 1) / days);
  }
  if (endSerial !== null && endSerial !== undefined) {
    return base * ((endSerial - startSerial + 1) / days);
  }
  return base;
}

/**
 * Computes employer monthly payroll components (`gross`, `erNic`, `erPension`, `totalCost`)
 * verbatim from `Salaries!N154` & `Salaries!Q154`.
 */
export function computeEmployerPayrollComponents(
  monthlyGross,
  { hasPension = true } = {},
  rawTaxTable = null
) {
  const gross = Number.isFinite(Number(monthlyGross)) ? Number(monthlyGross) : 0;
  if (gross <= 0) {
    return { gross: gross < 0 ? gross : 0, erNic: 0, erPension: 0, totalCost: gross < 0 ? gross : 0 };
  }
  const tbl = normalizePayrollTaxTableEntry(rawTaxTable);
  const erNic =
    gross < tbl.erNicSecondaryThreshold
      ? 0
      : (gross - tbl.erNicSecondaryThreshold) * tbl.erNicRateAboveSt;

  let erPension = 0;
  if (hasPension && gross >= tbl.pensionMinThreshold) {
    const band =
      gross > tbl.pensionMaxThreshold
        ? tbl.pensionMaxThreshold - tbl.pensionMinThreshold
        : gross - tbl.pensionMinThreshold;
    erPension = Math.max(0, band * tbl.pensionErRate);
  }

  return {
    gross,
    erNic,
    erPension,
    totalCost: gross + erNic + erPension,
  };
}

/**
 * Exact piecewise-linear inverse of `computeEmployerPayrollComponents` for manual
 * static employer-cost overrides so Employment Allowance captures implied Er NIC.
 */
export function decomposeEmployerCostOverride(
  overrideTotal,
  { hasPension = true } = {},
  rawTaxTable = null
) {
  const target = Number.isFinite(Number(overrideTotal)) ? Number(overrideTotal) : 0;
  if (target <= 0) {
    return { gross: target < 0 ? target : 0, erNic: 0, erPension: 0, totalCost: target };
  }

  const tbl = normalizePayrollTaxTableEntry(rawTaxTable);
  const erNicSt = tbl.erNicSecondaryThreshold;
  const erNicRate = tbl.erNicRateAboveSt;
  const penLow = tbl.pensionMinThreshold;
  const penHigh = tbl.pensionMaxThreshold;
  const penRate = tbl.pensionErRate;

  const rawBreakpoints = [0, erNicSt];
  if (hasPension) {
    rawBreakpoints.push(penLow, penHigh);
  }
  const breakpoints = [...new Set(rawBreakpoints.filter((x) => Number.isFinite(x) && x >= 0))].sort(
    (a, b) => a - b
  );
  if (breakpoints[0] !== 0) breakpoints.unshift(0);

  let chosenIdx = 0;
  let chosenBaseCost = 0;
  for (let i = 0; i < breakpoints.length; i++) {
    const costAtBp = computeEmployerPayrollComponents(breakpoints[i], { hasPension }, tbl).totalCost;
    if (costAtBp <= target + 1e-9) {
      chosenIdx = i;
      chosenBaseCost = costAtBp;
    } else {
      break;
    }
  }

  const bStart = breakpoints[chosenIdx];
  const bNext = chosenIdx + 1 < breakpoints.length ? breakpoints[chosenIdx + 1] : Infinity;
  const mid = Number.isFinite(bNext) ? (bStart + bNext) / 2 : bStart + 1000;
  const slope =
    1 +
    (mid >= erNicSt ? erNicRate : 0) +
    (hasPension && mid >= penLow && mid < penHigh ? penRate : 0);

  const gross = Math.max(0, bStart + (target - chosenBaseCost) / (slope || 1));
  const comp = computeEmployerPayrollComponents(gross, { hasPension }, tbl);
  return {
    gross: comp.gross,
    erNic: comp.erNic,
    erPension: comp.erPension,
    totalCost: target,
  };
}

export function resolveEaAnnualCapForTaxYear(ukTaxYearCode, configuredAmount, eaEligible) {
  const n = toNum(configuredAmount, 0);
  if (!eaEligible || n <= 0) return 0;
  const ty = parseInt(String(ukTaxYearCode || "").replace(/[^\d]/g, ""), 10);
  // UK statutory Employment Allowance cap was £5,000 for 2024/25 ("25") and earlier, rising to £10,500 from 2025/26 ("26")
  if (Number.isFinite(ty) && ty <= 25 && n > 5000) return 5000;
  return n;
}

export function stepEmploymentAllowanceMonth({
  mIndex = 0,
  month1 = 1,
  ukTaxYearCode = "",
  totalErNic = 0,
  deliveryGross = 0,
  nonDeliveryGross = 0,
  prevEaRemaining = 0,
  eaEligible = false,
  eaAmount = 0,
  eaOpeningBalance = null,
  applyToTotals = true,
}) {
  const eaYearCap = resolveEaAnnualCapForTaxYear(ukTaxYearCode, eaAmount, eaEligible);
  const eaAnnualReset = Number(month1) === 4 ? eaYearCap : 0;
  const rawOpening =
    eaOpeningBalance !== null && eaOpeningBalance !== undefined && eaOpeningBalance !== ""
      ? toNum(eaOpeningBalance, NaN)
      : NaN;
  const hasOpeningEa = Number.isFinite(rawOpening) && rawOpening >= 0;

  const eaAvailable =
    mIndex === 0
      ? eaAnnualReset > 0
        ? eaAnnualReset
        : hasOpeningEa && eaEligible
          ? rawOpening
          : 0
      : eaAnnualReset > 0
        ? eaAnnualReset
        : Math.max(0, Number(prevEaRemaining) || 0);

  const eaUsed = eaEligible ? Math.min(Math.max(0, Number(totalErNic) || 0), eaAvailable) : 0;
  const eaRemaining = Math.max(0, eaAvailable - eaUsed);

  const delGross = Number(deliveryGross) || 0;
  const nonDelGross = Number(nonDeliveryGross) || 0;
  const grossTotal = delGross + nonDelGross;

  const eaClaimed = applyToTotals ? eaUsed : 0;
  const eaDel = applyToTotals && grossTotal !== 0 ? (eaClaimed / grossTotal) * delGross : 0;
  const eaNonDel = applyToTotals && grossTotal !== 0 ? (eaClaimed / grossTotal) * nonDelGross : 0;

  return {
    month1: Number(month1) || 0,
    ukTaxYearCode,
    applied: Boolean(applyToTotals),
    eaAnnualReset,
    eaAvailable,
    eaUsed,
    eaClaimed,
    eaRemaining,
    eaDel,
    eaNonDel,
    grossDelivery: delGross,
    grossNonDelivery: nonDelGross,
    netDelivery: delGross - eaDel,
    netNonDelivery: nonDelGross - eaNonDel,
  };
}

export function computeEmploymentAllowanceSchedule({
  months = [],
  totalErNicByMonth = [],
  deliveryGrossByMonth = [],
  nonDeliveryGrossByMonth = [],
  eaEligible = false,
  eaAmount = 0,
  eaOpeningBalance = null,
  applyByMonth = null,
} = {}) {
  const schedule = [];
  let prevEaRemaining = 0;

  for (let m = 0; m < months.length; m++) {
    const mInfo = months[m] || {};
    const step = stepEmploymentAllowanceMonth({
      mIndex: m,
      month1: mInfo.month1,
      ukTaxYearCode: mInfo.ukTaxYearCode || ukTaxYearCodeForYm(mInfo.ym),
      totalErNic: totalErNicByMonth[m] || 0,
      deliveryGross: deliveryGrossByMonth[m] || 0,
      nonDeliveryGross: nonDeliveryGrossByMonth[m] || 0,
      prevEaRemaining,
      eaEligible,
      eaAmount,
      eaOpeningBalance,
      applyToTotals: applyByMonth ? Boolean(applyByMonth[m]) : true,
    });
    prevEaRemaining = step.eaRemaining;
    schedule.push({
      monthIndex: m,
      ym: mInfo.ym || "",
      ...step,
    });
  }

  return schedule;
}

export function parsePensionOptInFlag(val, defaultVal = true) {
  if (val === null || val === undefined || val === "") return defaultVal;
  if (typeof val === "boolean") return val;
  if (typeof val === "number") return val !== 0;
  const s = String(val).trim().toLowerCase();
  if (!s) return defaultVal;
  if (s === "false" || s === "no" || s === "0" || s === "n") return false;
  if (s === "true" || s === "yes" || s === "1" || s === "y") return true;
  return defaultVal;
}

export function resolveBudgetSalaryFields(item) {
  const rawFte = item?.fte ?? item?.raw_scalars?._fte;
  const parsedFte = rawFte !== null && rawFte !== undefined && rawFte !== "" ? toNum(rawFte, NaN) : NaN;
  const hasExplicitFte = Number.isFinite(parsedFte) && parsedFte > 0;
  const fte = hasExplicitFte ? parsedFte : 1;

  const rawFteSal = item?.fteSalary ?? item?.fte_salary ?? item?.raw_scalars?._fteSalary;
  const parsedFteSal =
    rawFteSal !== null && rawFteSal !== undefined && rawFteSal !== "" ? toNum(rawFteSal, NaN) : NaN;
  const hasExplicitFteSalary = Number.isFinite(parsedFteSal);

  let fteSalary = 0;
  let equivSalary = 0;
  if (hasExplicitFteSalary) {
    fteSalary = parsedFteSal;
    equivSalary = round2(fteSalary * fte);
  } else {
    equivSalary = toNum(item?.equivSalary ?? item?.equiv_salary ?? item?.raw_scalars?.["1"], 0);
    fteSalary = fte > 0 ? round2(equivSalary / fte) : equivSalary;
  }

  const rawPen = item?.pensionOptIn ?? item?.pension_opt_in ?? item?.raw_scalars?._pensionOptIn;
  const hasPension = parsePensionOptInFlag(rawPen, true);

  return {
    fteSalary,
    fte,
    equivSalary,
    hasPension,
    hasExplicitFte,
    hasExplicitFteSalary,
  };
}
