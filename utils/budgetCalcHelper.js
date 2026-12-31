/**
 * ============================================================================
 * PURE BUDGET CALCULATION & FORMATTING HELPERS (utils/budgetCalcHelper.js)
 * ============================================================================
 * Client- & server-safe pure helpers shared across BudgetView.jsx,
 * outgoingsCalc.js, budgetPmaService.js, and sheetBridgeProjector.js.
 *
 * Strictly zero server-only imports.
 * ============================================================================
 */

import {
  DEFAULT_PAYROLL_TAX_TABLE,
  DEFAULT_SALARY_PARITY_MIN_FY_START_YM,
  buildMonthMetaFromSerial,
  buildMonthMetaFromYm,
  computeEmployerPayrollComponents,
  computeEmploymentAllowanceSchedule,
  decomposeEmployerCostOverride,
  isBudgetSalaryParityFy,
  isEmployeeActiveInMonthSerial,
  normalizePayrollTaxTableEntry,
  parsePensionOptInFlag,
  prorateMonthlySalary,
  resolveBudgetSalaryFields,
  resolvePayrollTaxTableForMonth,
  ukTaxYearCodeForYm,
} from "./payrollCalcCore.js";
import { computeEmployeeAdjustmentForMonth } from "./salaryAdjustmentCore.js";

export {
  DEFAULT_PAYROLL_TAX_TABLE,
  DEFAULT_SALARY_PARITY_MIN_FY_START_YM,
  buildMonthMetaFromSerial,
  buildMonthMetaFromYm,
  computeEmployerPayrollComponents,
  computeEmploymentAllowanceSchedule,
  decomposeEmployerCostOverride,
  isBudgetSalaryParityFy,
  isEmployeeActiveInMonthSerial,
  normalizePayrollTaxTableEntry,
  parsePensionOptInFlag,
  prorateMonthlySalary,
  resolveBudgetSalaryFields,
  resolvePayrollTaxTableForMonth,
  ukTaxYearCodeForYm,
};

const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MS_PER_DAY = 86400000;
const EXCEL_EPOCH_UTC_MS = Date.UTC(1899, 11, 30);

const SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MONTH_INDEX_BY_ABBR = new Map(SHORT_MONTHS.map((m, idx) => [m.toLowerCase(), idx + 1]));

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

export function extractPayrollTaxTable(payrollTaxTables) {
  if (!payrollTaxTables || typeof payrollTaxTables !== "object") {
    return { ...DEFAULT_PAYROLL_TAX_TABLE };
  }
  const keys = Object.keys(payrollTaxTables)
    .filter((k) => !PROTOTYPE_KEYS.has(k))
    .sort();
  if (keys.length === 0) {
    return { ...DEFAULT_PAYROLL_TAX_TABLE };
  }
  const tbl = payrollTaxTables[keys[0]] || {};
  return {
    erNicThresholdMonthly: toNum(tbl.erNicSecondaryThreshold ?? tbl.erNicThresholdMonthly ?? tbl.B83, DEFAULT_PAYROLL_TAX_TABLE.erNicThresholdMonthly),
    erNicRate: toNum(tbl.erNicRateAboveSt ?? tbl.erNicRate ?? tbl.C84, DEFAULT_PAYROLL_TAX_TABLE.erNicRate),
    pensionLowerMonthly: toNum(tbl.pensionMinThreshold ?? tbl.pensionLowerMonthly ?? tbl.B90, DEFAULT_PAYROLL_TAX_TABLE.pensionLowerMonthly),
    pensionUpperMonthly: toNum(tbl.pensionMaxThreshold ?? tbl.pensionUpperMonthly ?? tbl.B91, DEFAULT_PAYROLL_TAX_TABLE.pensionUpperMonthly),
    erPensionRate: toNum(tbl.pensionErRate ?? tbl.erPensionRate ?? tbl.C93, DEFAULT_PAYROLL_TAX_TABLE.erPensionRate),
  };
}

export const PER_FY_BUDGET_SECTIONS = Object.freeze(
  new Set(["salary", "salaries", "contractor", "contractors", "expense", "expenses"])
);

/**
 * Canonical column coordinates per Financial Year on the Google Sheet `Budget` tab (`A:BY`).
 * Monthly and FY Total columns (`G:R`+`T`, `V:AG`+`AI`, `AK:AV`+`AX`) remain unchanged.
 * FY2 & FY3 labels occupy spacer columns `U` (20) and `AJ` (35); metadata occupies `BP:BY` (67..76).
 */
export const BUDGET_FY_META_COLS = Object.freeze([
  Object.freeze({
    fyIdx: 0,
    nameCol: 0, // A
    equivCol: 1, // B
    startCol: 2, // C
    endCol: 3, // D
    delCol: 4, // E
    costCol: 5, // F
    monthStartCol: 6, // G
    totalCol: 19, // T
  }),
  Object.freeze({
    fyIdx: 1,
    nameCol: 20, // U
    equivCol: 67, // BP
    startCol: 68, // BQ
    endCol: 69, // BR
    delCol: 70, // BS
    costCol: 71, // BT
    monthStartCol: 21, // V
    totalCol: 34, // AI
  }),
  Object.freeze({
    fyIdx: 2,
    nameCol: 35, // AJ
    equivCol: 72, // BU
    startCol: 73, // BV
    endCol: 74, // BW
    delCol: 75, // BX
    costCol: 76, // BY
    monthStartCol: 36, // AK
    totalCol: 49, // AX
  }),
]);

export function isPerFyBudgetSection(section, rowNum = null) {
  const cleanSec = String(section || "").trim().toLowerCase();
  const rn = rowNum !== null && rowNum !== undefined && rowNum !== "" ? Number(rowNum) : NaN;
  if (cleanSec === "making_up_cos" || cleanSec === "dividend" || cleanSec === "dividends") return false;
  if (Number.isInteger(rn)) {
    if (rn === 142 || rn === 143 || (rn >= 118 && rn <= 120) || (rn >= 5 && rn <= 25)) return false;
    if ((rn >= 58 && rn <= 112) || (rn >= 126 && rn <= 141) || (rn >= 149 && rn <= 251)) return true;
  }
  return PER_FY_BUDGET_SECTIONS.has(cleanSec);
}

export function isBudgetPerFyEnabled(budgetItems = [], budgetRollups = null) {
  if (budgetRollups && typeof budgetRollups === "object" && budgetRollups.perFyListsEnabled === true) {
    return true;
  }
  for (const it of budgetItems || []) {
    if (it && /^\d{4}-\d{2}$/.test(String(it.fy_start_ym || "").trim())) {
      return true;
    }
  }
  return false;
}

export function getBudgetFyMetaCols(fyIdx = 0, perFyEnabled = false) {
  const rawIdx = Number(fyIdx);
  const idx = Number.isInteger(rawIdx) && rawIdx >= 0 ? rawIdx : 0;
  let band;
  if (idx < BUDGET_FY_META_COLS.length) {
    band = BUDGET_FY_META_COLS[idx];
  } else if (idx === 3) {
    band = {
      fyIdx: 3,
      nameCol: 50,
      monthStartCol: 51,
      totalCol: 64,
      equivCol: 2000,
      startCol: 2001,
      endCol: 2002,
      delCol: 2003,
      costCol: 2004,
    };
  } else {
    const base = 80 + (idx - 4) * 15;
    const metaBase = 2000 + (idx - 3) * 5;
    band = {
      fyIdx: idx,
      nameCol: base,
      monthStartCol: base + 1,
      totalCol: base + 14,
      equivCol: metaBase,
      startCol: metaBase + 1,
      endCol: metaBase + 2,
      delCol: metaBase + 3,
      costCol: metaBase + 4,
    };
  }
  if (perFyEnabled) return band;
  return {
    ...band,
    nameCol: 0,
    equivCol: 1,
    startCol: 2,
    endCol: 3,
    delCol: 4,
    costCol: 5,
  };
}

export function mapBudgetColToCanonicalScalar(colIdx) {
  const c = Number(colIdx);
  if (!Number.isInteger(c) || c < 0) return null;
  if (c >= 0 && c <= 5) return { scalarIdx: c, fyIdx: 0 };
  if (c === 20) return { scalarIdx: 0, fyIdx: 1 };
  if (c >= 67 && c <= 71) return { scalarIdx: c - 66, fyIdx: 1 };
  if (c === 35) return { scalarIdx: 0, fyIdx: 2 };
  if (c >= 72 && c <= 76) return { scalarIdx: c - 71, fyIdx: 2 };
  if (c === 50) return { scalarIdx: 0, fyIdx: 3 };
  if (c >= 80 && c < 2000 && (c - 80) % 15 === 0) return { scalarIdx: 0, fyIdx: 4 + (c - 80) / 15 };
  if (c >= 2000) return { scalarIdx: 1 + ((c - 2000) % 5), fyIdx: 3 + Math.floor((c - 2000) / 5) };
  return null;
}

export function getBudgetColFyIdx(colIdx) {
  const c = Number(colIdx);
  if (!Number.isInteger(c) || c < 0) return null;
  if ((c >= 0 && c <= 5) || (c >= 6 && c <= 17) || c === 19) return 0;
  if (c === 20 || (c >= 21 && c <= 32) || c === 34 || (c >= 67 && c <= 71)) return 1;
  if (c === 35 || (c >= 36 && c <= 47) || c === 49 || (c >= 72 && c <= 76)) return 2;
  if (c === 50 || (c >= 51 && c <= 62) || c === 64) return 3;
  if (c >= 80 && c < 2000) {
    const off = (c - 80) % 15;
    if (off === 0 || (off >= 1 && off <= 12) || off === 14) return 4 + Math.floor((c - 80) / 15);
    return null;
  }
  if (c >= 2000) return 3 + Math.floor((c - 2000) / 5);
  return null;
}

export function filterSalaryIncreaseRulesForFy(rules = [], fyStartYm = "", perFyEnabled = false) {
  if (!Array.isArray(rules)) return [];
  const cleanFyYm = String(fyStartYm || "").trim();
  if (!perFyEnabled || !cleanFyYm) return rules;
  return rules.filter((r) => {
    if (!r || typeof r !== "object") return false;
    const rFyYm = String(r.fyStartYm || "").trim();
    return rFyYm === cleanFyYm;
  });
}

export function isBudgetSalaryTemplateFormula(formulaStr) {
  if (typeof formulaStr !== "string") return false;
  const trimmed = formulaStr.trim();
  if (!trimmed.startsWith("=")) return false;
  if (/^=\s*if\s*\(\s*\$?(?:B|BP|BU)\d+\s*=\s*0\b/i.test(trimmed)) return true;
  if (
    /\$?(?:F|BT|BY)\d+/i.test(trimmed) &&
    /\$?(?:C|BQ|BV)\d+/i.test(trimmed) &&
    /\$?(?:D|BR|BW)\d+/i.test(trimmed)
  ) {
    return true;
  }
  return false;
}

export function isBudgetMakingUpCosTemplateFormula(formulaStr) {
  if (typeof formulaStr !== "string") return false;
  return /^=\s*if\s*\(\s*KeyInfo!\$?B\$?15\s*=\s*"Income"/i.test(formulaStr.trim());
}

/**
 * Resolves the Making up CoS target % (as a decimal fraction 0..1) for a specific FY
 * (`raw_scalars._pctByFy[fyStartYm]`), falling back to the legacy `making_up_cos_pct` / `B142` scalar.
 */
export function resolveMakingUpCosPctForFy(item, fyStartYm = "", perFyEnabled = false) {
  const parsePctFrac = (val) => {
    if (typeof val === "number") {
      if (!Number.isFinite(val)) return 0;
      const frac = val > 1 ? val / 100 : val;
      return frac < 0 ? 0 : frac;
    }
    if (val === null || val === undefined || val === "") return 0;
    const rawStr = String(val).trim();
    if (!rawStr) return 0;
    const hasPct = rawStr.includes("%");
    const cleaned = rawStr.replace(/[£$€%,\s]/g, "");
    if (!cleaned) return 0;
    const n = Number(cleaned);
    if (!Number.isFinite(n)) return 0;
    const frac = hasPct || n > 1 ? n / 100 : n;
    return frac < 0 ? 0 : frac;
  };
  const cleanFy = String(fyStartYm || "").trim();
  if (perFyEnabled && /^\d{4}-\d{2}$/.test(cleanFy) && !PROTOTYPE_KEYS.has(cleanFy)) {
    const map = item?.raw_scalars?._pctByFy;
    if (
      map &&
      typeof map === "object" &&
      Object.prototype.hasOwnProperty.call(map, cleanFy) &&
      map[cleanFy] !== "" &&
      map[cleanFy] !== null &&
      map[cleanFy] !== undefined
    ) {
      return parsePctFrac(map[cleanFy]);
    }
  }
  return parsePctFrac(item?.making_up_cos_pct ?? item?.raw_scalars?.["1"] ?? 0);
}

function utcYmdToSerial(year, month1, day = 1) {
  return Math.round((Date.UTC(year, month1 - 1, day) - EXCEL_EPOCH_UTC_MS) / MS_PER_DAY);
}

export function parseBudgetDateToSerial(val) {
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
  if (!s) return null;

  if (/^\d+(\.\d+)?$/.test(s)) {
    const n = Number(s);
    return Number.isFinite(n) && n > 10000 ? Math.trunc(n) : null;
  }

  // ISO YYYY-MM-DD (optionally with timestamp)
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T\s].*)?$/);
  if (m) {
    const y = Number(m[1]);
    const mo = Number(m[2]);
    const d = Number(m[3]);
    if (mo >= 1 && mo <= 12 && d >= 1 && d <= 31) return utcYmdToSerial(y, mo, d);
  }

  // UK DD/MM/YYYY or D/M/YY
  m = s.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})$/);
  if (m) {
    const d = Number(m[1]);
    const mo = Number(m[2]);
    let y = Number(m[3]);
    if (y < 100) y += y >= 70 ? 1900 : 2000;
    if (mo >= 1 && mo <= 12 && d >= 1 && d <= 31) return utcYmdToSerial(y, mo, d);
  }

  // D-MMM-YY or D-MMM-YYYY or D MMM YYYY (e.g., "1-Apr-26", "30 Sep 2026")
  m = s.match(/^(\d{1,2})[\s\-]([A-Za-z]{3,9})[\s\-](\d{2,4})$/);
  if (m) {
    const d = Number(m[1]);
    const mo = MONTH_INDEX_BY_ABBR.get(m[2].slice(0, 3).toLowerCase());
    let y = Number(m[3]);
    if (y < 100) y += y >= 70 ? 1900 : 2000;
    if (mo && d >= 1 && d <= 31) return utcYmdToSerial(y, mo, d);
  }

  // MMM-YY / MMM YYYY fallback -> 1st of month
  m = s.match(/^([A-Za-z]{3,9})[\s\-](\d{2,4})$/);
  if (m) {
    const mo = MONTH_INDEX_BY_ABBR.get(m[1].slice(0, 3).toLowerCase());
    let y = Number(m[2]);
    if (y < 100) y += y >= 70 ? 1900 : 2000;
    if (mo) return utcYmdToSerial(y, mo, 1);
  }

  const parsed = Date.parse(s);
  if (Number.isFinite(parsed)) {
    const dt = new Date(parsed);
    const hasExplicitTz = /T\d{2}:\d{2}|Z$|[+-]\d{2}:?\d{2}$/i.test(s);
    return hasExplicitTz
      ? utcYmdToSerial(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate())
      : utcYmdToSerial(dt.getFullYear(), dt.getMonth() + 1, dt.getDate());
  }
  return null;
}

export function formatBudgetDateDMmmYy(val) {
  if (val === null || val === undefined || val === "") return "";
  const serial = parseBudgetDateToSerial(val);
  if (serial === null) return String(val).trim();
  const dt = new Date(EXCEL_EPOCH_UTC_MS + serial * MS_PER_DAY);
  if (Number.isNaN(dt.getTime())) return String(val).trim();
  const day = dt.getUTCDate();
  const mmm = SHORT_MONTHS[dt.getUTCMonth()];
  const yy = String(dt.getUTCFullYear()).slice(-2);
  return `${day}-${mmm}-${yy}`;
}

export function formatBudgetMonthLabel(val, fallback = "") {
  if (val === null || val === undefined || val === "") return fallback;
  const s = String(val).trim();
  if (!s) return fallback;
  if (/^M\d{1,2}$/i.test(s)) return s;
  const ymIso = s.match(/^(\d{4})-(\d{1,2})$/);
  if (ymIso) {
    const mo = Number(ymIso[2]);
    if (mo >= 1 && mo <= 12) return `${SHORT_MONTHS[mo - 1]}-${ymIso[1].slice(-2)}`;
  }
  const serial = parseBudgetDateToSerial(val);
  if (serial !== null) {
    const dt = new Date(EXCEL_EPOCH_UTC_MS + serial * MS_PER_DAY);
    if (!Number.isNaN(dt.getTime())) {
      return `${SHORT_MONTHS[dt.getUTCMonth()]}-${String(dt.getUTCFullYear()).slice(-2)}`;
    }
  }
  return s || fallback;
}

export function computeEmployerMonthlyCost(
  equivSalary,
  taxTable = DEFAULT_PAYROLL_TAX_TABLE,
  { hasPension = true } = {}
) {
  const eq = Number(equivSalary) || 0;
  if (eq === 0) return 0;
  const tbl = taxTable && typeof taxTable === "object" ? taxTable : DEFAULT_PAYROLL_TAX_TABLE;
  return computeEmployerPayrollComponents(eq / 12, { hasPension }, tbl).totalCost;
}

export function resolveEffectiveSalaryForMonth({
  baseEquivSalary,
  employeeId = null,
  sheetRow = null,
  monthStartSerial,
  rules = [],
}) {
  const base = Number(baseEquivSalary) || 0;
  if (!Array.isArray(rules) || rules.length === 0 || monthStartSerial === null || monthStartSerial === undefined) {
    return { effectiveSalary: base, appliedRules: [], hasIncrease: false };
  }

  const empIdStr = employeeId ? String(employeeId).trim() : "";
  const rowNum = sheetRow !== null && sheetRow !== undefined && sheetRow !== "" ? Number(sheetRow) : null;

  const matching = [];
  for (let idx = 0; idx < rules.length; idx++) {
    const r = rules[idx];
    if (!r || typeof r !== "object") continue;
    if (r.enabled === false) continue;

    const effSerial = parseBudgetDateToSerial(r.effectiveDate);
    if (effSerial === null || effSerial > monthStartSerial) continue;

    const scope = String(r.scope || "employee").trim().toLowerCase();
    if (scope === "all") {
      const exclIds = Array.isArray(r.excludedEmployeeIds) ? r.excludedEmployeeIds.map(String) : [];
      const exclRows = Array.isArray(r.excludedSheetRows) ? r.excludedSheetRows.map(Number) : [];
      if (empIdStr && exclIds.includes(empIdStr)) continue;
      if (Number.isInteger(rowNum) && exclRows.includes(rowNum)) continue;
    } else {
      const rEmpId = r.employeeId ? String(r.employeeId).trim() : "";
      const rSheetRow = r.sheetRow !== null && r.sheetRow !== undefined && r.sheetRow !== "" ? Number(r.sheetRow) : null;
      const matchesById = Boolean(empIdStr && rEmpId && empIdStr === rEmpId);
      const matchesByRow =
        (!empIdStr || !rEmpId) &&
        Boolean(Number.isInteger(rowNum) && Number.isInteger(rSheetRow) && rowNum === rSheetRow);
      if (!matchesById && !matchesByRow) continue;
    }

    matching.push({
      rule: r,
      effSerial,
      scopeOrder: scope === "all" ? 0 : 1,
      sortOrder: Number.isFinite(Number(r.sortOrder)) ? Number(r.sortOrder) : idx,
      createdAt: String(r.createdAt || ""),
    });
  }

  if (matching.length === 0) {
    return { effectiveSalary: base, appliedRules: [], hasIncrease: false };
  }

  matching.sort((a, b) => {
    if (a.effSerial !== b.effSerial) return a.effSerial - b.effSerial;
    if (a.scopeOrder !== b.scopeOrder) return a.scopeOrder - b.scopeOrder;
    if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder;
    return a.createdAt.localeCompare(b.createdAt);
  });

  let sal = base;
  const appliedRules = [];
  for (const item of matching) {
    const r = item.rule;
    const adjType = String(r.adjustmentType || "pct").trim().toLowerCase();
    const val = Number(r.value);
    if (!Number.isFinite(val)) continue;
    if (adjType === "pct") {
      sal = sal * (1 + val / 100);
    } else if (adjType === "fixed") {
      sal = sal + val;
    } else if (adjType === "target_salary") {
      sal = val;
    } else {
      continue;
    }
    sal = Math.max(0, Math.round(sal * 100) / 100);
    appliedRules.push(r);
  }

  return {
    effectiveSalary: sal,
    appliedRules,
    hasIncrease: appliedRules.length > 0,
  };
}

export function computeSalaryRowMonthValue({
  baseEquivSalary,
  startDate,
  endDate,
  monthStartSerial,
  taxTable = DEFAULT_PAYROLL_TAX_TABLE,
  employeeId = null,
  sheetRow = null,
  rules = [],
  staticOverrideValue = null,
  isStaticOverride = false,
  isParityMode = false,
  fteSalary = null,
  fte = 1,
  hasPension = true,
  monthEndSerial = null,
  daysInMonth = null,
  ukTaxYearCode = "",
  payrollTaxTables = null,
  adjustments = [],
  monthYm = "",
  smallEmployersReliefEligible = false,
  defaultMaternityPolicy = null,
  plannedBonusGross = 0,
  matchedBonuses = [],
}) {
  const cleanBonusGross = Math.max(0, Math.round((Number(plannedBonusGross) || 0) * 100) / 100);
  if (isParityMode) {
    const cleanFte = Number.isFinite(Number(fte)) && Number(fte) > 0 ? Number(fte) : 1;
    const baseFteSalary =
      fteSalary !== null && fteSalary !== undefined && fteSalary !== "" && Number.isFinite(Number(fteSalary))
        ? Number(fteSalary)
        : cleanFte > 0
          ? (Number(baseEquivSalary) || 0) / cleanFte
          : Number(baseEquivSalary) || 0;
    const meta =
      monthEndSerial !== null && monthEndSerial !== undefined && daysInMonth
        ? {
            startSerial: monthStartSerial,
            endSerial: monthEndSerial,
            daysInMonth,
            ukTaxYearCode: ukTaxYearCode || "",
          }
        : buildMonthMetaFromSerial(monthStartSerial);
    const resolvedTaxCode = ukTaxYearCode || meta?.ukTaxYearCode || "";
    const mTaxTbl = resolvePayrollTaxTableForMonth(
      payrollTaxTables || (taxTable ? { default: taxTable } : null),
      resolvedTaxCode
    );

    if (isStaticOverride) {
      const ovVal = Number(staticOverrideValue) || 0;
      const decomp = decomposeEmployerCostOverride(ovVal, { hasPension }, mTaxTbl);
      return {
        value: ovVal,
        isActive: ovVal !== 0,
        hasIncrease: false,
        appliedRules: [],
        effectiveSalary: baseFteSalary,
        fte: cleanFte,
        hasPension,
        gross: decomp.gross,
        erNic: decomp.erNic,
        erPension: decomp.erPension,
        isProrated: false,
        bonusGross: 0,
        bonusEmployerCostDelta: 0,
        matchedBonuses: [],
        hasPlannedBonus: false,
        source: "static",
      };
    }

    const sStart = parseBudgetDateToSerial(startDate);
    const sEnd = parseBudgetDateToSerial(endDate);
    const mStart = meta?.startSerial ?? monthStartSerial;
    const mEnd = meta?.endSerial ?? monthEndSerial;
    const mDays = meta?.daysInMonth ?? daysInMonth;
    const isActive =
      baseFteSalary !== 0 &&
      isEmployeeActiveInMonthSerial(sStart, sEnd, mStart, mEnd);

    if (!isActive) {
      return {
        value: 0,
        isActive: false,
        hasIncrease: false,
        appliedRules: [],
        effectiveSalary: baseFteSalary,
        fte: cleanFte,
        hasPension,
        gross: 0,
        erNic: 0,
        erPension: 0,
        isProrated: false,
        bonusGross: 0,
        bonusEmployerCostDelta: 0,
        matchedBonuses: [],
        hasPlannedBonus: false,
        source: "inactive",
      };
    }

    const resolved = resolveEffectiveSalaryForMonth({
      baseEquivSalary: baseFteSalary,
      employeeId,
      sheetRow,
      monthStartSerial: mStart,
      rules,
    });
    const safeAdjustments = Array.isArray(adjustments) ? adjustments : [];
    const resolvedYm = monthYm || meta?.ym || "";
    const adjRes =
      safeAdjustments.length > 0
        ? computeEmployeeAdjustmentForMonth({
            baseFteSalary,
            effectiveFteSalary: resolved.effectiveSalary,
            fte: cleanFte,
            empStartSerial: sStart,
            empEndSerial: sEnd,
            monthMeta: {
              ym: resolvedYm,
              daysInMonth: mDays,
              startSerial: mStart,
              endSerial: mEnd,
              ukTaxYearCode: resolvedTaxCode,
            },
            adjustments: safeAdjustments,
            payrollTaxTables: payrollTaxTables || mTaxTbl,
            smallEmployersReliefEligible: Boolean(smallEmployersReliefEligible),
            defaultMaternityPolicy,
          })
        : null;
    const baseMonthly = (resolved.effectiveSalary * cleanFte) / 12;
    const proratedGross = adjRes?.hasAdjustment
      ? adjRes.salary
      : prorateMonthlySalary(baseMonthly, sStart, sEnd, mStart, mEnd, mDays);
    const isProrated = adjRes?.hasAdjustment ? false : Math.abs(proratedGross - baseMonthly) > 0.005;
    const baseErPensionBase = adjRes?.hasAdjustment ? adjRes.erPensionBaseSalary : null;
    const baseComp =
      cleanBonusGross > 0
        ? computeEmployerPayrollComponents(
            proratedGross,
            { hasPension, erPensionBaseSalary: baseErPensionBase },
            mTaxTbl
          )
        : null;
    const combinedGross = proratedGross + cleanBonusGross;
    const combinedErPensionBase =
      baseErPensionBase !== null && baseErPensionBase !== undefined
        ? Number(baseErPensionBase) + cleanBonusGross
        : null;
    const comp = computeEmployerPayrollComponents(
      combinedGross,
      {
        hasPension,
        erPensionBaseSalary: combinedErPensionBase,
      },
      mTaxTbl
    );
    const itemStatRecov = adjRes?.hasAdjustment ? Number(adjRes.statutoryRecoveryAmount) || 0 : 0;
    const bonusEmployerCostDelta =
      cleanBonusGross > 0 && baseComp
        ? Math.round((comp.totalCost - baseComp.totalCost) * 100) / 100
        : 0;

    return {
      value: comp.totalCost - itemStatRecov,
      isActive: true,
      hasIncrease: resolved.hasIncrease,
      appliedRules: resolved.appliedRules,
      effectiveSalary: resolved.effectiveSalary,
      fte: cleanFte,
      hasPension,
      gross: comp.gross,
      erNic: comp.erNic,
      erPension: comp.erPension,
      statutoryRecovery: itemStatRecov,
      hasTemporaryAdjustment: Boolean(adjRes?.hasAdjustment),
      temporaryAdjustmentSummary: adjRes?.hasAdjustment ? adjRes.phaseSummary || "" : "",
      isProrated,
      bonusGross: cleanBonusGross,
      bonusEmployerCostDelta,
      matchedBonuses: cleanBonusGross > 0 && Array.isArray(matchedBonuses) ? matchedBonuses : [],
      hasPlannedBonus: cleanBonusGross > 0,
      source: cleanBonusGross > 0
        ? (adjRes?.hasAdjustment ? "adjustment" : "bonus")
        : adjRes?.hasAdjustment
          ? "adjustment"
          : resolved.hasIncrease
            ? "rule"
            : "formula",
    };
  }

  if (isStaticOverride) {
    return {
      value: Number(staticOverrideValue) || 0,
      isActive: true,
      hasIncrease: false,
      appliedRules: [],
      effectiveSalary: Number(baseEquivSalary) || 0,
      bonusGross: 0,
      bonusEmployerCostDelta: 0,
      matchedBonuses: [],
      hasPlannedBonus: false,
      source: "static",
    };
  }

  const eqSal = Number(baseEquivSalary) || 0;
  const sStart = parseBudgetDateToSerial(startDate);
  const sEnd = parseBudgetDateToSerial(endDate);
  const isActive =
    eqSal !== 0 &&
    monthStartSerial !== null &&
    monthStartSerial !== undefined &&
    sStart !== null &&
    sStart <= monthStartSerial &&
    (sEnd === null || sEnd > monthStartSerial);

  if (!isActive) {
    return {
      value: 0,
      isActive: false,
      hasIncrease: false,
      appliedRules: [],
      effectiveSalary: eqSal,
      bonusGross: 0,
      bonusEmployerCostDelta: 0,
      matchedBonuses: [],
      hasPlannedBonus: false,
      source: "inactive",
    };
  }

  const resolved = resolveEffectiveSalaryForMonth({
    baseEquivSalary: eqSal,
    employeeId,
    sheetRow,
    monthStartSerial,
    rules,
  });
  const safeAdjustments = Array.isArray(adjustments) ? adjustments : [];
  if (safeAdjustments.length > 0) {
    const cleanFteLegacy = Number.isFinite(Number(fte)) && Number(fte) > 0 ? Number(fte) : 1;
    const baseFteSalLegacy =
      fteSalary !== null && fteSalary !== undefined && fteSalary !== "" && Number.isFinite(Number(fteSalary))
        ? Number(fteSalary)
        : cleanFteLegacy > 0
          ? eqSal / cleanFteLegacy
          : eqSal;
    const effFteSalLegacy = cleanFteLegacy > 0 ? resolved.effectiveSalary / cleanFteLegacy : resolved.effectiveSalary;
    const meta =
      monthEndSerial !== null && monthEndSerial !== undefined && daysInMonth
        ? {
            startSerial: monthStartSerial,
            endSerial: monthEndSerial,
            daysInMonth,
            ym: monthYm || "",
            ukTaxYearCode: ukTaxYearCode || "",
          }
        : buildMonthMetaFromSerial(monthStartSerial);
    const adjRes = computeEmployeeAdjustmentForMonth({
      baseFteSalary: baseFteSalLegacy,
      effectiveFteSalary: effFteSalLegacy,
      fte: cleanFteLegacy,
      empStartSerial: sStart,
      empEndSerial: sEnd,
      monthMeta: {
        ym: monthYm || meta?.ym || "",
        daysInMonth: meta?.daysInMonth ?? 30,
        startSerial: meta?.startSerial ?? monthStartSerial,
        endSerial: meta?.endSerial ?? monthEndSerial,
        ukTaxYearCode: ukTaxYearCode || meta?.ukTaxYearCode || "",
      },
      adjustments: safeAdjustments,
      payrollTaxTables: payrollTaxTables || taxTable,
      smallEmployersReliefEligible: Boolean(smallEmployersReliefEligible),
      defaultMaternityPolicy,
    });
    if (adjRes?.hasAdjustment) {
      const mTaxTblLegacy = resolvePayrollTaxTableForMonth(
        payrollTaxTables || (taxTable ? { default: taxTable } : null),
        ukTaxYearCode || meta?.ukTaxYearCode || ""
      );
      const beforeAdjComp =
        cleanBonusGross > 0
          ? computeEmployerPayrollComponents(
              adjRes.salary,
              { hasPension, erPensionBaseSalary: adjRes.erPensionBaseSalary },
              mTaxTblLegacy
            )
          : null;
      const combinedAdjErPenBase =
        adjRes.erPensionBaseSalary !== null && adjRes.erPensionBaseSalary !== undefined
          ? Number(adjRes.erPensionBaseSalary) + cleanBonusGross
          : null;
      const comp = computeEmployerPayrollComponents(
        adjRes.salary + cleanBonusGross,
        { hasPension, erPensionBaseSalary: combinedAdjErPenBase },
        mTaxTblLegacy
      );
      const itemStatRecov = Number(adjRes.statutoryRecoveryAmount) || 0;
      const bonusDelta =
        cleanBonusGross > 0 && beforeAdjComp
          ? Math.round((comp.totalCost - beforeAdjComp.totalCost) * 100) / 100
          : 0;
      return {
        value: comp.totalCost - itemStatRecov,
        isActive: true,
        hasIncrease: resolved.hasIncrease,
        appliedRules: resolved.appliedRules,
        effectiveSalary: resolved.effectiveSalary,
        gross: comp.gross,
        erNic: comp.erNic,
        erPension: comp.erPension,
        statutoryRecovery: itemStatRecov,
        hasTemporaryAdjustment: true,
        temporaryAdjustmentSummary: adjRes.phaseSummary || "",
        bonusGross: cleanBonusGross,
        bonusEmployerCostDelta: bonusDelta,
        matchedBonuses: cleanBonusGross > 0 && Array.isArray(matchedBonuses) ? matchedBonuses : [],
        hasPlannedBonus: cleanBonusGross > 0,
        source: "adjustment",
      };
    }
  }
  let monthlyCost = computeEmployerMonthlyCost(resolved.effectiveSalary, taxTable, { hasPension });
  let bonusEmployerCostDelta = 0;
  let bonusErNic = undefined;
  if (cleanBonusGross > 0) {
    const mTaxTblLegacy = resolvePayrollTaxTableForMonth(
      payrollTaxTables || (taxTable ? { default: taxTable } : null),
      ukTaxYearCode || ""
    );
    const baseMonthly = resolved.effectiveSalary / 12;
    const beforeComp = computeEmployerPayrollComponents(baseMonthly, { hasPension }, mTaxTblLegacy);
    const afterComp = computeEmployerPayrollComponents(baseMonthly + cleanBonusGross, { hasPension }, mTaxTblLegacy);
    bonusEmployerCostDelta = Math.round((afterComp.totalCost - beforeComp.totalCost) * 100) / 100;
    monthlyCost += afterComp.totalCost - beforeComp.totalCost;
    bonusErNic = afterComp.erNic;
  }

  return {
    value: monthlyCost,
    isActive: true,
    hasIncrease: resolved.hasIncrease,
    appliedRules: resolved.appliedRules,
    effectiveSalary: resolved.effectiveSalary,
    ...(bonusErNic !== undefined ? { erNic: bonusErNic } : {}),
    bonusGross: cleanBonusGross,
    bonusEmployerCostDelta,
    matchedBonuses: cleanBonusGross > 0 && Array.isArray(matchedBonuses) ? matchedBonuses : [],
    hasPlannedBonus: cleanBonusGross > 0,
    source: cleanBonusGross > 0 ? "bonus" : resolved.hasIncrease ? "rule" : "formula",
  };
}

export function solveMakingUpCosMonth({
  totalRev10 = 0,
  totalRev26 = 0,
  r18 = 0,
  r30 = 0,
  r31 = 0,
  r41 = 0,
  r113 = 0,
  r114 = 0,
  r119 = 0,
  r121 = 0,
  c126Sum = 0,
  c126Del = 0,
  c126NonDel = 0,
  r143Val = 0,
  b142 = 0,
  del142 = 1,
  del143 = 1,
  isIncome = false,
  isContrDC = true,
  profitSharePct = 0,
  profitShareNone = true,
}) {
  let r142 = 0;
  let r259 = 0;
  let r257 = 0;
  let r258 = 0;
  let r260 = 0;
  let r144 = 0;
  let r145Val = 0;
  const salTot = r113 + r114;

  for (let iter = 0; iter < 50; iter++) {
    r144 = c126Del + r142 * del142 + r143Val * del143;
    r145Val = c126NonDel + r142 * (1 - del142) + r143Val * (1 - del143);
    r257 = totalRev26 - r30 - r31 - r41 - r113 - r114 - (c126Sum + r142 + r143Val) - r119;
    r258 = profitShareNone ? 0 : r257 * profitSharePct;
    const nextR259 = salTot === 0 ? 0 : r258 * (r113 / salTot);
    r260 = salTot === 0 ? 0 : r258 * (r114 / salTot);

    let nextR142 = 0;
    if (b142 !== 0) {
      const raw142 = isIncome
        ? totalRev26 * b142 - r30 - r113 - r121 - nextR259 - c126Del
        : totalRev10 * b142 - r18 - (isContrDC ? r30 : r31) - r113 - r121 - nextR259 - c126Del;
      nextR142 = raw142 < 0 ? 0 : raw142;
    }

    if (Math.abs(nextR142 - r142) < 1e-11 && Math.abs(nextR259 - r259) < 1e-11) {
      r142 = nextR142;
      r259 = nextR259;
      r144 = c126Del + r142 * del142 + r143Val * del143;
      r145Val = c126NonDel + r142 * (1 - del142) + r143Val * (1 - del143);
      r257 = totalRev26 - r30 - r31 - r41 - r113 - r114 - (c126Sum + r142 + r143Val) - r119;
      r258 = profitShareNone ? 0 : r257 * profitSharePct;
      r260 = salTot === 0 ? 0 : r258 * (r114 / salTot);
      break;
    }
    r142 = nextR142;
    r259 = nextR259;
  }

  return { r142, r144, r145: r145Val, r257, r258, r259, r260 };
}

export function roundToIncrement(val, increment = 10) {
  const n = Number(val) || 0;
  if (Math.abs(n) < 0.005) return 0;
  const inc = Number(increment);
  if (!Number.isFinite(inc) || inc <= 0) {
    return Math.round(n * 100) / 100;
  }
  return Math.round(n / inc) * inc;
}

export function normalizeBudgetCategoryName(name) {
  return String(name || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

/**
 * Resolves the default financial year tab index for the Budget screen:
 * During Months 1–5 (mIdx 0..4) of the current FY, defaults to that FY.
 * From Month 6 onwards (mIdx >= 5), defaults to the NEXT financial year
 * (clamped to the final FY in fyConfigs).
 */
export function computeBudgetDefaultFyIndex(fyConfigs = [], nowDate = new Date()) {
  if (!Array.isArray(fyConfigs) || fyConfigs.length === 0) return 0;
  const curYear = nowDate.getFullYear();
  const curMonth0 = nowDate.getMonth(); // 0..11

  for (let idx = 0; idx < fyConfigs.length; idx++) {
    const months = Array.isArray(fyConfigs[idx]?.months) ? fyConfigs[idx].months : [];
    for (let mIdx = 0; mIdx < months.length; mIdx++) {
      const m = months[mIdx];
      let yr = m?.parsed?.year;
      let mo0 = m?.parsed?.month;
      if (!Number.isInteger(yr) || !Number.isInteger(mo0)) {
        const ser = parseBudgetDateToSerial(m?.label);
        if (ser !== null) {
          const dt = new Date(EXCEL_EPOCH_UTC_MS + ser * MS_PER_DAY);
          if (!Number.isNaN(dt.getTime())) {
            yr = dt.getUTCFullYear();
            mo0 = dt.getUTCMonth();
          }
        }
      }
      if (yr === curYear && mo0 === curMonth0) {
        if (mIdx >= 5 && idx + 1 < fyConfigs.length) {
          return idx + 1;
        }
        return idx;
      }
    }
  }
  return 0;
}

/**
 * Resolves the default financial year tab index for the Pulse Portal Budget overview:
 * During Months 1–6 (mIdx 0..5) of the current FY, defaults to that FY.
 * From the 7th month onwards (mIdx >= 6), defaults to the NEXT financial year
 * (clamped to the final FY in years). Returns null if no month matches `nowDate`.
 */
export function computePortalBudgetDefaultFyIndex(years = [], nowDate = new Date()) {
  if (!Array.isArray(years) || years.length === 0) return null;
  const curYear = nowDate.getFullYear();
  const curMonth0 = nowDate.getMonth(); // 0..11

  for (let idx = 0; idx < years.length; idx++) {
    const yObj = years[idx] || {};
    const months = Array.isArray(yObj.months) ? yObj.months : [];
    const hdrMonths = Array.isArray(yObj.headerMonths) ? yObj.headerMonths : [];
    const count = Math.max(months.length, hdrMonths.length);
    for (let mIdx = 0; mIdx < count; mIdx++) {
      const m = months[mIdx];
      let yr = m?.parsed?.year;
      let mo0 = m?.parsed?.month;
      if (!Number.isInteger(yr) || !Number.isInteger(mo0)) {
        const iso = typeof m?.isoMonth === "string" ? m.isoMonth.trim() : "";
        const isoMatch = iso.match(/^(\d{4})-(\d{2})$/);
        if (isoMatch) {
          yr = parseInt(isoMatch[1], 10);
          mo0 = parseInt(isoMatch[2], 10) - 1;
        }
      }
      if (!Number.isInteger(yr) || !Number.isInteger(mo0)) {
        const rawLabel = m?.label ?? hdrMonths[mIdx] ?? "";
        const ser = parseBudgetDateToSerial(rawLabel);
        if (ser !== null) {
          const dt = new Date(EXCEL_EPOCH_UTC_MS + ser * MS_PER_DAY);
          if (!Number.isNaN(dt.getTime())) {
            yr = dt.getUTCFullYear();
            mo0 = dt.getUTCMonth();
          }
        }
      }
      if (yr === curYear && mo0 === curMonth0) {
        if (mIdx >= 6 && idx + 1 < years.length) {
          return idx + 1;
        }
        return idx;
      }
    }
  }
  return null;
}

/**
 * Computes a stepped arithmetic progression across 12 months starting from `firstMonthAmount`
 * that sums exactly to `Math.round(annualTotal)`.
 */
export function computeSteppedMonthlySpread(annualTotal, firstMonthAmount) {
  const rawAnnual = Number(annualTotal);
  const rawFirst = Number(firstMonthAmount);
  if (!Number.isFinite(rawAnnual) || rawAnnual <= 0) {
    return { valid: false, error: "Please enter an annual target greater than zero." };
  }
  if (!Number.isFinite(rawFirst) || rawFirst < 0) {
    return { valid: false, error: "First month amount cannot be negative." };
  }
  const targetTotal = Math.round(rawAnnual);
  const m0 = Math.round(rawFirst);
  const maxFirstMonth = Math.floor(targetTotal / 6);
  if (m0 > maxFirstMonth) {
    return {
      valid: false,
      maxFirstMonth,
      error: `First month amount cannot exceed ${maxFirstMonth} (otherwise later months would become negative).`,
    };
  }

  const step = (targetTotal - 12 * m0) / 66;
  const rawValues = Array.from({ length: 12 }, (_, k) => m0 + k * step);
  const values = rawValues.map((v, k) => (k === 0 ? m0 : Math.floor(v)));
  const currentSum = values.reduce((acc, v) => acc + v, 0);
  let remainder = targetTotal - currentSum;

  if (remainder > 0) {
    const fracIndices = Array.from({ length: 11 }, (_, i) => i + 1)
      .map((k) => ({ k, frac: rawValues[k] - Math.floor(rawValues[k]) }))
      .sort((a, b) => {
        if (Math.abs(b.frac - a.frac) > 1e-9) return b.frac - a.frac;
        return b.k - a.k; // Descending k preserves monotonicity when step >= 0
      });
    for (let i = 0; i < remainder && i < fracIndices.length; i++) {
      values[fracIndices[i].k] += 1;
    }
  } else if (remainder < 0) {
    const fracIndices = Array.from({ length: 11 }, (_, i) => i + 1)
      .map((k) => ({ k, frac: rawValues[k] - Math.floor(rawValues[k]) }))
      .sort((a, b) => {
        if (Math.abs(a.frac - b.frac) > 1e-9) return a.frac - b.frac;
        return a.k - b.k;
      });
    for (let i = 0; i < Math.abs(remainder) && i < fracIndices.length; i++) {
      if (values[fracIndices[i].k] > 0) {
        values[fracIndices[i].k] -= 1;
      }
    }
  }

  const finalTotal = values.reduce((acc, v) => acc + v, 0);
  return {
    valid: true,
    values,
    total: finalTotal,
    firstMonth: values[0],
    lastMonth: values[11],
    step: Math.round(step * 100) / 100,
    isIncreasing: step > 0.005,
    isDecreasing: step < -0.005,
  };
}

/**
 * Generates first-month revenue/income suggestions from the previous financial year's monthly data.
 */
export function buildRevenueSpreadSuggestions(prevFyData, { isIncomeMode = false } = {}) {
  if (!prevFyData || !Array.isArray(prevFyData.months) || prevFyData.months.length === 0) {
    return [];
  }
  const fyLabel = String(prevFyData.fyLabel || "Previous FY").trim();
  const months = prevFyData.months.slice(0, 12).map((m, idx) => ({
    label: formatBudgetMonthLabel(m?.label, `M${idx + 1}`),
    value: Number(m?.value) || 0,
    isActual: Boolean(m?.isActual),
    hasValue: m?.value !== null && m?.value !== undefined && m?.value !== "" && Number.isFinite(Number(m?.value)),
  }));

  const suggestions = [];
  const seenKey = new Set();
  const pushSuggestion = (id, label, detail, rawAmount) => {
    const amount = Math.round(Number(rawAmount) || 0);
    if (!Number.isFinite(amount) || amount <= 0) return;
    const dedupKey = `${label}::${amount}`;
    if (seenKey.has(dedupKey)) return;
    seenKey.add(dedupKey);
    suggestions.push({ id, label, detail, amount });
  };

  // 1. Final month of previous FY (M12)
  const finalM = months[months.length - 1];
  if (finalM && finalM.hasValue && finalM.value > 0) {
    pushSuggestion(
      "final_month",
      `Final month of ${fyLabel}`,
      `${finalM.label} · ${finalM.isActual ? "actual" : "forecast"}`,
      finalM.value
    );
  }

  // 2. Average of final quarter (Q4: M10..M12)
  const q4 = months.slice(9, 12).filter((m) => m.hasValue);
  if (q4.length > 0) {
    const q4Avg = q4.reduce((s, m) => s + m.value, 0) / q4.length;
    if (q4Avg > 0) {
      const rangeLbl = q4.length > 1 ? `${q4[0].label}–${q4[q4.length - 1].label}` : q4[0].label;
      pushSuggestion(
        "final_quarter_avg",
        "Final quarter average",
        `${rangeLbl} (${q4.length} mo)`,
        q4Avg
      );
    }
  }

  // 3. Average of most recent 3 actual months
  const actuals = months.filter((m) => m.isActual && m.hasValue);
  if (actuals.length > 0) {
    const recentActuals = actuals.slice(-3);
    const recentAvg = recentActuals.reduce((s, m) => s + m.value, 0) / recentActuals.length;
    if (recentAvg > 0) {
      const rangeLbl =
        recentActuals.length > 1
          ? `${recentActuals[0].label}–${recentActuals[recentActuals.length - 1].label}`
          : recentActuals[0].label;
      const countTxt = recentActuals.length === 3 ? "recent 3 actuals" : `${recentActuals.length} actual${recentActuals.length === 1 ? "" : "s"}`;
      pushSuggestion(
        "recent_3_actuals_avg",
        `Recent ${recentActuals.length} actual${recentActuals.length === 1 ? "" : "s"} avg`,
        `${rangeLbl} (${countTxt})`,
        recentAvg
      );
    }

    // 4. Latest actual month (if distinct from final_month)
    const latestActual = actuals[actuals.length - 1];
    if (latestActual && latestActual.value > 0 && (!finalM || latestActual.label !== finalM.label || Math.round(latestActual.value) !== Math.round(finalM.value))) {
      pushSuggestion(
        "latest_actual_month",
        `Latest actual (${latestActual.label})`,
        `${fyLabel} ${isIncomeMode ? "income" : "revenue"}`,
        latestActual.value
      );
    }
  }

  // 5. Full year monthly average
  const populated = months.filter((m) => m.hasValue);
  if (populated.length > 0) {
    const fullAvg = populated.reduce((s, m) => s + m.value, 0) / populated.length;
    if (fullAvg > 0) {
      pushSuggestion(
        "full_year_avg",
        `${fyLabel} monthly average`,
        `${populated.length}-month avg`,
        fullAvg
      );
    }
  }

  return suggestions;
}

export function shiftBudgetDateByYears(dateVal, deltaYears = 1) {
  if (dateVal === null || dateVal === undefined || String(dateVal).trim() === "") return "";
  const serial = parseBudgetDateToSerial(dateVal);
  if (serial === null) return String(dateVal).trim();
  const dt = new Date(EXCEL_EPOCH_UTC_MS + serial * MS_PER_DAY);
  if (Number.isNaN(dt.getTime())) return String(dateVal).trim();
  const targetYear = dt.getUTCFullYear() + (Number(deltaYears) || 0);
  const targetMonth = dt.getUTCMonth();
  const lastDayOfTargetMonth = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
  const clampedDay = Math.min(dt.getUTCDate(), lastDayOfTargetMonth);
  const shiftedSerial = utcYmdToSerial(targetYear, targetMonth + 1, clampedDay);
  return formatBudgetDateDMmmYy(shiftedSerial);
}

/**
 * Strips any trailing " total" suffix from sheet column headers like "FY27 total"
 * so UI badges, modals, and activity logs display clean FY labels ("FY27").
 */
export function formatCleanFyLabel(rawLabel, fallback = "") {
  const cleaned = String(rawLabel || "")
    .replace(/\s+total\b/gi, "")
    .trim();
  return cleaned || fallback;
}

/**
 * Computes a signed vertical scroll step (px per animation frame) while
 * dragging a row near the top or bottom edge of a viewport or scroll container.
 * Returns a negative delta near the top edge (scroll up), positive near the
 * bottom edge (scroll down), and 0 inside the center deadzone.
 */
export function computeDragEdgeScrollDelta(
  clientY,
  viewTop,
  viewBottom,
  { edgePx = 100, minStep = 4, maxStep = 24 } = {}
) {
  if (
    !Number.isFinite(clientY) ||
    !Number.isFinite(viewTop) ||
    !Number.isFinite(viewBottom) ||
    viewBottom <= viewTop ||
    !Number.isFinite(edgePx) ||
    edgePx <= 0
  ) {
    return 0;
  }
  const edge = Math.min(edgePx, (viewBottom - viewTop) / 3);
  if (edge <= 0) return 0;

  if (clientY < viewTop + edge) {
    const dist = Math.max(0, Math.min(edge, viewTop + edge - clientY));
    const ratio = dist / edge;
    return -Math.round(minStep + ratio * (maxStep - minStep));
  }
  if (clientY > viewBottom - edge) {
    const dist = Math.max(0, Math.min(edge, clientY - (viewBottom - edge)));
    const ratio = dist / edge;
    return Math.round(minStep + ratio * (maxStep - minStep));
  }
  return 0;
}

/**
 * Computes the exact items, skipped items, salary increase rules, slot usage,
 * and eligibility for copying a Budget section across financial years, matching
 * `copyBudgetSectionFromPrevFy` 100% verbatim.
 */
export function computeBudgetSectionCopyPlan({
  section = "salary",
  sourceItems = [],
  sourceRules = [],
  targetExistingNorms = [],
  targetExistingCount = 0,
  targetExistingRuleCount = 0,
  slotCapacity = 55,
  usedTargetSlotCount = 0,
  excludeHistoricalLeavers = true,
  copySalaryIncreaseRules = false,
  includeMonthlyAmounts = true,
  replaceExisting = true,
} = {}) {
  const cleanSection = String(section || "salary").trim().toLowerCase();
  const safeSourceItems = Array.isArray(sourceItems) ? sourceItems : [];
  const safeSourceRules = Array.isArray(sourceRules) ? sourceRules : [];
  const defaultCap = cleanSection === "salary" ? 55 : cleanSection === "contractor" ? 15 : 103;
  const resolvedSlotCap = Number.isInteger(Number(slotCapacity)) && Number(slotCapacity) > 0
    ? Number(slotCapacity)
    : defaultCap;
  const resolvedUsedSlots = Math.max(0, Number(usedTargetSlotCount) || 0);
  const resolvedTargetExistingCount = Math.max(0, Number(targetExistingCount) || 0);
  const resolvedTargetExistingRuleCount = Math.max(0, Number(targetExistingRuleCount) || 0);

  // 1. Historical leaver filter (salary only)
  const excludedLeavers = [];
  const eligibleItems = [];
  if (cleanSection === "salary" && excludeHistoricalLeavers) {
    for (const item of safeSourceItems) {
      if (!item) continue;
      if (item.isHistoricalLeaver) {
        excludedLeavers.push(item);
      } else {
        eligibleItems.push(item);
      }
    }
  } else {
    for (const item of safeSourceItems) {
      if (item) eligibleItems.push(item);
    }
  }

  // 2. Replace vs add-missing deduplication (mirrors backend normName Set logic)
  const initialTargetNorms = new Set(
    (Array.isArray(targetExistingNorms) || /** @type {any} */ (targetExistingNorms) instanceof Set ? [...targetExistingNorms] : [])
      .map((n) => String(n || "").trim())
      .filter(Boolean)
  );
  const seenNorms = new Set(replaceExisting ? [] : initialTargetNorms);
  const itemsToCopy = [];
  const skippedExisting = [];

  for (const item of eligibleItems) {
    const norm = String(item?.normName || "").trim();
    if (!replaceExisting && norm && seenNorms.has(norm)) {
      skippedExisting.push({
        ...item,
        skipReason: initialTargetNorms.has(norm) ? "already_in_target" : "duplicate_in_source",
      });
      continue;
    }
    itemsToCopy.push({
      ...item,
      includeMonthlyAmounts: cleanSection === "salary" ? false : Boolean(includeMonthlyAmounts),
    });
    if (norm) seenNorms.add(norm);
  }

  // 3. Slot capacity check
  const freeSlotCount = replaceExisting
    ? resolvedSlotCap
    : Math.max(0, resolvedSlotCap - resolvedUsedSlots);
  const exceedsSlotCap = itemsToCopy.length > freeSlotCount;

  // 4. Salary increase rules mapping & preview (salary only)
  const rulesToCopy = [];
  const skippedRules = [];
  let uncheckedRulesCount = 0;

  if (cleanSection === "salary") {
    const copiedKeySet = new Set(itemsToCopy.map((i) => String(i.sourceKey || "")).filter(Boolean));
    const leaverKeySet = new Set(excludedLeavers.map((i) => String(i.sourceKey || "")).filter(Boolean));
    const skippedKeySet = new Set(skippedExisting.map((i) => String(i.sourceKey || "")).filter(Boolean));
    const copiedByKey = new Map(
      itemsToCopy
        .filter((i) => i?.sourceKey)
        .map((i) => [String(i.sourceKey), i])
    );

    const resolveMatcherInSet = (matcher, targetSet) => {
      if (!matcher || typeof matcher !== "object") return "";
      const idKey = matcher.idMatchKey ? String(matcher.idMatchKey) : "";
      if (idKey && targetSet.has(idKey)) return idKey;
      const rowKey = matcher.rowMatchKey ? String(matcher.rowMatchKey) : "";
      if (rowKey && targetSet.has(rowKey)) return rowKey;
      if (Array.isArray(matcher.nameMatchKeys)) {
        for (const nk of matcher.nameMatchKeys) {
          const cleanNk = nk ? String(nk) : "";
          if (cleanNk && targetSet.has(cleanNk)) return cleanNk;
        }
      }
      return "";
    };

    if (!copySalaryIncreaseRules) {
      uncheckedRulesCount = safeSourceRules.length;
    } else {
      for (const rule of safeSourceRules) {
        if (!rule || typeof rule !== "object") continue;
        if (rule.scope !== "all") {
          const matchedKey = resolveMatcherInSet(rule, copiedKeySet);
          if (matchedKey) {
            rulesToCopy.push({
              ...rule,
              targetEmployeeName: copiedByKey.get(matchedKey)?.name || rule.employeeName || "",
            });
          } else {
            const matchedLeaver = resolveMatcherInSet(rule, leaverKeySet);
            const matchedSkipped = matchedLeaver ? "" : resolveMatcherInSet(rule, skippedKeySet);
            const skipReason = matchedLeaver
              ? "employee_left"
              : matchedSkipped
                ? "employee_exists"
                : "employee_missing";
            skippedRules.push({
              ...rule,
              skipReason,
            });
          }
        } else {
          const remappedExcludedNames = [];
          const droppedExcludedNames = [];
          const seenRemappedKeys = new Set();
          for (const ex of Array.isArray(rule.excludedMatchers) ? rule.excludedMatchers : []) {
            if (!ex || typeof ex !== "object") continue;
            const matchedKey = resolveMatcherInSet(ex, copiedKeySet);
            if (matchedKey) {
              if (!seenRemappedKeys.has(matchedKey)) {
                seenRemappedKeys.add(matchedKey);
                remappedExcludedNames.push(copiedByKey.get(matchedKey)?.name || ex.name || "");
              }
            } else if (ex.name) {
              droppedExcludedNames.push(ex.name);
            }
          }
          rulesToCopy.push({
            ...rule,
            remappedExcludedNames,
            droppedExcludedNames,
          });
        }
      }
    }
  }

  const canCopy =
    eligibleItems.length > 0 &&
    !exceedsSlotCap &&
    (itemsToCopy.length > 0 ||
      (cleanSection === "salary" && Boolean(copySalaryIncreaseRules) && rulesToCopy.length > 0));

  return {
    eligibleItems,
    itemsToCopy,
    excludedLeavers,
    skippedExisting,
    rulesToCopy,
    skippedRules,
    uncheckedRulesCount,
    freeSlotCount,
    exceedsSlotCap,
    canCopy,
    replacingExistingCount: replaceExisting ? resolvedTargetExistingCount : 0,
    replacingExistingRuleCount:
      cleanSection === "salary" && replaceExisting && copySalaryIncreaseRules
        ? resolvedTargetExistingRuleCount
        : 0,
  };
}

function round2Rech_(n) {
  const v = Number(n);
  return Number.isFinite(v) ? Math.round(v * 100) / 100 : 0;
}

/**
 * Allocates a recharged expenses recovery amount across eligible expense categories
 * (proportional by gross spend using largest-remainder penny rounding, or onto a single
 * selected category), clamping deductions so no category goes below zero.
 */
export function allocateRechargedExpenseDeduction({
  items = [],
  recoveryAmount = 0,
  mode = "proportional",
  targetKey = "",
} = {}) {
  const cleanRecovery = Math.max(0, round2Rech_(recoveryAmount));
  const safeItems = (Array.isArray(items) ? items : [])
    .map((it, idx) => {
      if (!it || typeof it !== "object") return null;
      const key = String(it.key ?? it.name ?? "");
      if (!key || PROTOTYPE_KEYS.has(key)) return null;
      const name = String(it.name ?? key);
      const grossAmount = round2Rech_(it.grossAmount);
      return {
        key,
        name,
        grossAmount,
        isEligible: Boolean(it.isEligible),
        idx,
      };
    })
    .filter(Boolean);

  const deductionByKey = {};
  const netByKey = {};
  for (const it of safeItems) {
    deductionByKey[it.key] = 0;
    netByKey[it.key] = it.grossAmount;
  }

  const positiveEligible = safeItems.filter((it) => it.isEligible && it.grossAmount > 0.005);
  const eligibleGrossTotal = round2Rech_(
    positiveEligible.reduce((sum, it) => sum + it.grossAmount, 0)
  );

  if (cleanRecovery <= 0.005 || positiveEligible.length === 0) {
    return {
      deductionByKey,
      netByKey,
      eligibleGrossTotal,
      appliedTotal: 0,
      unallocatedTotal: cleanRecovery,
      effectiveMode: mode === "single" ? "single" : "proportional",
      effectiveTargetKey: "",
    };
  }

  const effectiveMode =
    positiveEligible.length === 1 ? "single" : mode === "single" ? "single" : "proportional";

  if (effectiveMode === "single") {
    const normTarget = normalizeBudgetCategoryName(targetKey);
    let target =
      positiveEligible.find((it) => it.key === targetKey) ||
      (normTarget
        ? positiveEligible.find((it) => normalizeBudgetCategoryName(it.name) === normTarget)
        : null);
    if (!target) {
      target = [...positiveEligible].sort(
        (a, b) => b.grossAmount - a.grossAmount || a.idx - b.idx
      )[0];
    }
    const applied = round2Rech_(Math.min(target.grossAmount, cleanRecovery));
    deductionByKey[target.key] = applied;
    netByKey[target.key] = round2Rech_(target.grossAmount - applied);
    return {
      deductionByKey,
      netByKey,
      eligibleGrossTotal,
      appliedTotal: applied,
      unallocatedTotal: round2Rech_(Math.max(0, cleanRecovery - applied)),
      effectiveMode,
      effectiveTargetKey: target.key,
    };
  }

  const targetDeduction = round2Rech_(Math.min(cleanRecovery, eligibleGrossTotal));
  const targetCents = Math.round(targetDeduction * 100);
  const rows = positiveEligible.map((it) => {
    const capCents = Math.round(it.grossAmount * 100);
    const exactCents =
      eligibleGrossTotal > 0 ? ((targetDeduction * it.grossAmount) / eligibleGrossTotal) * 100 : 0;
    const floorCents = Math.min(capCents, Math.floor(exactCents));
    return {
      it,
      capCents,
      cents: floorCents,
      frac: exactCents - floorCents,
    };
  });

  let rem = targetCents - rows.reduce((sum, r) => sum + r.cents, 0);
  if (rem > 0) {
    const byRemainder = [...rows].sort(
      (a, b) => b.frac - a.frac || b.it.grossAmount - a.it.grossAmount || a.it.idx - b.it.idx
    );
    while (rem > 0) {
      let progressed = false;
      for (const r of byRemainder) {
        if (rem <= 0) break;
        if (r.cents < r.capCents) {
          r.cents += 1;
          rem -= 1;
          progressed = true;
        }
      }
      if (!progressed) break;
    }
  }

  for (const r of rows) {
    const ded = round2Rech_(r.cents / 100);
    deductionByKey[r.it.key] = ded;
    netByKey[r.it.key] = round2Rech_(r.it.grossAmount - ded);
  }

  return {
    deductionByKey,
    netByKey,
    eligibleGrossTotal,
    appliedTotal: targetDeduction,
    unallocatedTotal: round2Rech_(Math.max(0, cleanRecovery - targetDeduction)),
    effectiveMode,
    effectiveTargetKey: "",
  };
}

/**
 * Allocates monthly recharged recoveries across up to 12 months of eligible expense items.
 * Pass 1 deducts month-by-month; Pass 2 carries over any cross-month timing lag when multiple
 * months are active (e.g. supplier cost in Jan, recharged invoice in Feb).
 */
export function allocateMonthlyRechargedDeductions({
  items = [],
  monthlyRecoveries = [],
  activeMonthIndices = null,
  mode = "proportional",
  targetKey = "",
} = {}) {
  const activeIndices = Array.isArray(activeMonthIndices)
    ? Array.from(
        new Set(
          activeMonthIndices
            .map((v) => Number(v))
            .filter((n) => Number.isInteger(n) && n >= 0 && n < 12)
        )
      ).sort((a, b) => a - b)
    : Array.from({ length: 12 }, (_, m) => m);

  const safeItems = (Array.isArray(items) ? items : [])
    .map((it, idx) => {
      if (!it || typeof it !== "object") return null;
      const key = String(it.key ?? it.name ?? "");
      if (!key || PROTOTYPE_KEYS.has(key)) return null;
      const name = String(it.name ?? key);
      const monthlyValues = Array.from({ length: 12 }, (_, m) =>
        round2Rech_(Array.isArray(it.monthlyValues) ? it.monthlyValues[m] : 0)
      );
      return {
        key,
        name,
        isEligible: Boolean(it.isEligible),
        monthlyValues,
        idx,
      };
    })
    .filter(Boolean);

  const deductionsByKeyMonth = {};
  const netByKeyMonth = {};
  for (const it of safeItems) {
    deductionsByKeyMonth[it.key] = new Array(12).fill(0);
    netByKeyMonth[it.key] = [...it.monthlyValues];
  }

  const positiveEligibleTotals = [];
  let eligibleGrossTotal = 0;
  for (const it of safeItems) {
    if (!it.isEligible) continue;
    let itemPosSum = 0;
    for (const m of activeIndices) {
      if (it.monthlyValues[m] > 0.005) itemPosSum += it.monthlyValues[m];
    }
    itemPosSum = round2Rech_(itemPosSum);
    if (itemPosSum > 0.005) {
      eligibleGrossTotal = round2Rech_(eligibleGrossTotal + itemPosSum);
      positiveEligibleTotals.push({ key: it.key, name: it.name, grossAmount: itemPosSum, idx: it.idx });
    }
  }

  const effectiveMode =
    positiveEligibleTotals.length === 1 ? "single" : mode === "single" ? "single" : "proportional";
  let effectiveTargetKey = "";
  if (effectiveMode === "single" && positiveEligibleTotals.length > 0) {
    const normTarget = normalizeBudgetCategoryName(targetKey);
    const matched =
      positiveEligibleTotals.find((it) => it.key === targetKey) ||
      (normTarget
        ? positiveEligibleTotals.find((it) => normalizeBudgetCategoryName(it.name) === normTarget)
        : null) ||
      [...positiveEligibleTotals].sort(
        (a, b) => b.grossAmount - a.grossAmount || a.idx - b.idx
      )[0];
    effectiveTargetKey = matched.key;
  }

  const rawSum = activeIndices.reduce((s, m) => s + (Number(monthlyRecoveries?.[m]) || 0), 0);
  const requestedTotal = Math.max(0, round2Rech_(rawSum));

  if (requestedTotal <= 0.005 || positiveEligibleTotals.length === 0 || activeIndices.length === 0) {
    return {
      deductionsByKeyMonth,
      netByKeyMonth,
      requestedTotal,
      appliedTotal: 0,
      unallocatedTotal: requestedTotal,
      eligibleGrossTotal,
      usedTimingLagCarryover: false,
      effectiveMode,
      effectiveTargetKey,
    };
  }

  const posMonthSum = activeIndices.reduce(
    (s, m) => s + Math.max(0, Number(monthlyRecoveries?.[m]) || 0),
    0
  );
  const scale = posMonthSum > requestedTotal + 0.005 ? requestedTotal / posMonthSum : 1;

  // Pass 1: Month-by-month deduction
  let pass1Applied = 0;
  for (const m of activeIndices) {
    const mRec = round2Rech_(Math.max(0, Number(monthlyRecoveries?.[m]) || 0) * scale);
    if (mRec <= 0.005) continue;
    const monthAlloc = allocateRechargedExpenseDeduction({
      items: safeItems.map((it) => ({
        key: it.key,
        name: it.name,
        grossAmount: netByKeyMonth[it.key][m],
        isEligible:
          it.isEligible && (effectiveMode !== "single" || it.key === effectiveTargetKey),
      })),
      recoveryAmount: mRec,
      mode: effectiveMode,
      targetKey: effectiveTargetKey,
    });
    for (const it of safeItems) {
      const ded = monthAlloc.deductionByKey[it.key] || 0;
      if (ded > 0) {
        deductionsByKeyMonth[it.key][m] = round2Rech_(deductionsByKeyMonth[it.key][m] + ded);
        netByKeyMonth[it.key][m] = round2Rech_(netByKeyMonth[it.key][m] - ded);
        pass1Applied = round2Rech_(pass1Applied + ded);
      }
    }
  }

  // Pass 2: Cross-month timing-lag carryover when multiple months are active
  let pass2Applied = 0;
  const carryover = round2Rech_(Math.max(0, requestedTotal - pass1Applied));
  if (activeIndices.length > 1 && carryover > 0.005) {
    const flatCells = [];
    for (const it of safeItems) {
      if (!it.isEligible) continue;
      if (effectiveMode === "single" && it.key !== effectiveTargetKey) continue;
      for (const m of activeIndices) {
        const remVal = netByKeyMonth[it.key][m];
        if (remVal > 0.005) {
          flatCells.push({
            key: `${it.key}::${m}`,
            itemKey: it.key,
            m,
            name: it.name,
            grossAmount: remVal,
            isEligible: true,
          });
        }
      }
    }
    if (flatCells.length > 0) {
      const pass2Alloc = allocateRechargedExpenseDeduction({
        items: flatCells,
        recoveryAmount: carryover,
        mode: "proportional",
      });
      for (const cell of flatCells) {
        const ded = pass2Alloc.deductionByKey[cell.key] || 0;
        if (ded > 0) {
          deductionsByKeyMonth[cell.itemKey][cell.m] = round2Rech_(
            deductionsByKeyMonth[cell.itemKey][cell.m] + ded
          );
          netByKeyMonth[cell.itemKey][cell.m] = round2Rech_(
            netByKeyMonth[cell.itemKey][cell.m] - ded
          );
          pass2Applied = round2Rech_(pass2Applied + ded);
        }
      }
    }
  }

  const appliedTotal = round2Rech_(pass1Applied + pass2Applied);
  const unallocatedTotal = round2Rech_(Math.max(0, requestedTotal - appliedTotal));

  return {
    deductionsByKeyMonth,
    netByKeyMonth,
    requestedTotal,
    appliedTotal,
    unallocatedTotal,
    eligibleGrossTotal,
    usedTimingLagCarryover: pass2Applied > 0.005,
    effectiveMode,
    effectiveTargetKey,
  };
}

/**
 * Semantically matches an Actual/Performance row for Budget Variance Analysis,
 * preventing broad labels (e.g. "staff costs" in No-GP mode) from colliding with
 * earlier Costs of Sale delivery rows or ratio lines.
 */
export function findPerformanceRowForBudgetVariance(rows = [], labelMatch = "", excludeTerms = []) {
  if (!Array.isArray(rows) || rows.length === 0) return null;
  const cleanStr = (s) => String(s || "").toLowerCase().replace(/[–—]/g, "-").replace(/\s+/g, " ").trim();
  const target = cleanStr(labelMatch);
  if (!target) return null;
  const excludes = (Array.isArray(excludeTerms) ? excludeTerms : []).map(cleanStr).filter(Boolean);

  return (
    rows.find((row) => {
      const l = cleanStr(row?.label);
      if (!l || l === "hide") return false;
      if (excludes.some((term) => l.includes(term))) return false;

      if (target === "staff costs - delivery") {
        return (
          (l.includes("staff costs") && l.includes("delivery") && !l.includes("non")) ||
          (l.includes("delivery staff") && !l.includes("non"))
        );
      }
      if (target === "staff costs - non-delivery") {
        return (
          (l.includes("staff costs") && (l.includes("non-delivery") || l.includes("nondelivery") || l.includes("non delivery"))) ||
          l.includes("non-delivery staff")
        );
      }
      if (target === "staff costs") {
        return (
          l === "staff costs" ||
          (l.includes("staff costs") && (l.includes("non-delivery") || l.includes("nondelivery") || l.includes("non delivery"))) ||
          l.includes("non-delivery staff")
        );
      }
      if (target === "other expenses - delivery") {
        return (l.includes("other expenses") || l.includes("expenses")) && l.includes("delivery") && !l.includes("non");
      }
      if (target === "other expenses - non-delivery") {
        return (
          (l.includes("other expenses") || l.includes("expenses")) &&
          (l.includes("non-delivery") || l.includes("nondelivery") || l.includes("non delivery"))
        );
      }
      if (target === "other expenses") {
        return (
          l === "other expenses" ||
          ((l.includes("other expenses") || l.includes("expenses")) &&
            (l.includes("non-delivery") || l.includes("nondelivery") || l.includes("non delivery")))
        );
      }
      if (target === "direct costs" || target === "pass-through costs") {
        return (
          l === "direct costs" ||
          l === "pass-through costs" ||
          l.includes("pass-through costs") ||
          (l.includes("direct costs") &&
            !l.includes("after") &&
            !l.includes("confirmed") &&
            !l.includes("pipeline") &&
            !l.includes("nb "))
        );
      }
      if (target === "total costs of sale") {
        return l.includes("total costs of sale") || l.includes("total cost of sales");
      }
      if (target === "total outgoings" || target === "total overheads") {
        return l === "total outgoings" || l === "total overheads" || l.includes(target);
      }
      return l.includes(target);
    }) || null
  );
}

// ============================================================================
// PHASE 2 BUDGET ASSUMPTIONS: DIRECT COSTS %, COMMISSIONS OPTION A & BONUSES
// ============================================================================

export const COMMISSION_EXPENSE_CATEGORY_RE =
  /^(?:referral\s*fees?|commissions?|introducer\s*fees?|finder'?s?\s*fees?)(?:\s*\((?:non[-\s]*delivery|delivery)\))?$/i;

export const SYSTEM_BUDGET_COMM_DELIVERY_NAME = "Assumed commissions";
export const SYSTEM_BUDGET_COMM_NONDELIVERY_NAME = "Assumed commissions (non-delivery)";

const ISO_YM_BUD_RE = /^\d{4}-\d{2}$/;

function clampBudgetPct_(val, fallback = 0, min = 0, max = 100) {
  const n = typeof val === "number" ? val : toNum(val, NaN);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n * 100) / 100));
}

function round2Budget_(val) {
  const r = Math.round((Number(val) || 0) * 100) / 100;
  return r === 0 ? 0 : r;
}

export function isExternalCommissionExpenseCategoryName(name) {
  const s = String(name || "").trim();
  if (!s) return false;
  return COMMISSION_EXPENSE_CATEGORY_RE.test(s);
}

export function isSystemBudgetCommissionExpenseItem(item) {
  if (!item || typeof item !== "object") return false;
  if (item?.raw_scalars?._isSystemBudgetCommissionRow) return true;
  const norm = normalizeBudgetCategoryName(item?.name || item?.category || "");
  return norm === "assumed commissions" || norm === "assumed commissions (non-delivery)";
}

export function normalizeAssumedDirectCostsByFy(rawMap) {
  const out = {};
  if (!rawMap || typeof rawMap !== "object" || Array.isArray(rawMap)) return out;
  for (const [fyYm, rawCfg] of Object.entries(rawMap)) {
    const cleanFy = String(fyYm || "").trim();
    if (!cleanFy || PROTOTYPE_KEYS.has(cleanFy) || !ISO_YM_BUD_RE.test(cleanFy)) continue;
    if (!rawCfg || typeof rawCfg !== "object" || Array.isArray(rawCfg)) continue;
    const overrides = {};
    const rawOv = rawCfg.monthlyPctOverrides || rawCfg.monthlyOverrides;
    if (rawOv && typeof rawOv === "object" && !Array.isArray(rawOv)) {
      for (const [mKey, mVal] of Object.entries(rawOv)) {
        if (PROTOTYPE_KEYS.has(mKey)) continue;
        const mIdx = parseInt(mKey, 10);
        if (!Number.isInteger(mIdx) || mIdx < 0 || mIdx > 11) continue;
        if (mVal === null || mVal === undefined || String(mVal).trim() === "") continue;
        overrides[String(mIdx)] = clampBudgetPct_(mVal, 0, 0, 100);
      }
    }
    const hasSplit = rawCfg.contractorPctOfRevenue !== undefined || rawCfg.passthroughPctOfRevenue !== undefined;
    const contractorPctOfRevenue = hasSplit ? clampBudgetPct_(rawCfg.contractorPctOfRevenue, 0, 0, 100) : undefined;
    const passthroughPctOfRevenue = hasSplit ? clampBudgetPct_(rawCfg.passthroughPctOfRevenue, 0, 0, 100) : undefined;
    const totalPct = hasSplit
      ? Math.min(100, Math.round(((contractorPctOfRevenue || 0) + (passthroughPctOfRevenue || 0)) * 100) / 100)
      : clampBudgetPct_(rawCfg.pctOfRevenue, 0, 0, 100);
    out[cleanFy] = {
      enabled: Boolean(rawCfg.enabled),
      pctOfRevenue: totalPct,
      ...(hasSplit ? { contractorPctOfRevenue, passthroughPctOfRevenue } : {}),
      monthlyPctOverrides: overrides,
    };
  }
  return out;
}

export function resolveAssumedDirectCostPctForMonth(fyConfig, mIdx0to11 = 0) {
  if (!fyConfig || typeof fyConfig !== "object" || !fyConfig.enabled) return null;
  const mKey = String(Math.max(0, Math.min(11, Number(mIdx0to11) || 0)));
  const ov = fyConfig.monthlyPctOverrides;
  const rawPct =
    ov && typeof ov === "object" && !PROTOTYPE_KEYS.has(mKey) && Object.prototype.hasOwnProperty.call(ov, mKey)
      ? ov[mKey]
      : fyConfig.pctOfRevenue;
  return clampBudgetPct_(rawPct, 0, 0, 100) / 100;
}

export function normalizeBudgetCommissionsByFy(rawMap) {
  const out = {};
  if (!rawMap || typeof rawMap !== "object" || Array.isArray(rawMap)) return out;
  for (const [fyYm, rawCfg] of Object.entries(rawMap)) {
    const cleanFy = String(fyYm || "").trim();
    if (!cleanFy || PROTOTYPE_KEYS.has(cleanFy) || !ISO_YM_BUD_RE.test(cleanFy)) continue;
    if (!rawCfg || typeof rawCfg !== "object" || Array.isArray(rawCfg)) continue;
    const rawBasis = String(rawCfg.revenueBasis || "auto").trim().toLowerCase();
    const revenueBasis = rawBasis === "revenue" || rawBasis === "income" ? rawBasis : "auto";
    const overrides = {};
    const rawOv = rawCfg.monthlyOverrides;
    if (rawOv && typeof rawOv === "object" && !Array.isArray(rawOv)) {
      for (const [mKey, mObj] of Object.entries(rawOv)) {
        if (PROTOTYPE_KEYS.has(mKey)) continue;
        const mIdx = parseInt(mKey, 10);
        if (!Number.isInteger(mIdx) || mIdx < 0 || mIdx > 11) continue;
        if (!mObj || typeof mObj !== "object" || Array.isArray(mObj)) continue;
        const entry = {};
        if (
          mObj.pctRevenueWithCommission !== undefined &&
          mObj.pctRevenueWithCommission !== null &&
          String(mObj.pctRevenueWithCommission).trim() !== ""
        ) {
          entry.pctRevenueWithCommission = clampBudgetPct_(mObj.pctRevenueWithCommission, 0, 0, 100);
        }
        if (
          mObj.commissionRatePct !== undefined &&
          mObj.commissionRatePct !== null &&
          String(mObj.commissionRatePct).trim() !== ""
        ) {
          entry.commissionRatePct = clampBudgetPct_(mObj.commissionRatePct, 0, 0, 100);
        }
        if (Object.keys(entry).length > 0) {
          overrides[String(mIdx)] = entry;
        }
      }
    }
    out[cleanFy] = {
      enabled: Boolean(rawCfg.enabled),
      pctRevenueWithCommission: clampBudgetPct_(rawCfg.pctRevenueWithCommission, 0, 0, 100),
      commissionRatePct: clampBudgetPct_(rawCfg.commissionRatePct, 0, 0, 100),
      employeeSharePct: clampBudgetPct_(
        rawCfg.employeeSharePct !== undefined && rawCfg.employeeSharePct !== null && rawCfg.employeeSharePct !== ""
          ? rawCfg.employeeSharePct
          : 100,
        100,
        0,
        100
      ),
      deliveryPct: clampBudgetPct_(
        rawCfg.deliveryPct !== undefined && rawCfg.deliveryPct !== null && rawCfg.deliveryPct !== ""
          ? rawCfg.deliveryPct
          : 100,
        100,
        0,
        100
      ),
      includeEmployerPension: rawCfg.includeEmployerPension !== false,
      revenueBasis,
      monthlyOverrides: overrides,
    };
  }
  return out;
}

export function computeBudgetCommissionMonth({
  fyConfig = undefined,
  mIdxInFy = 0,
  r10Revenue = 0,
  r26Income = 0,
  isIncomeMode = false,
  taxTable = null,
  eaAvailableAfterStaff = 0,
  eaEligible = false,
  applyEa = false,
} = {}) {
  const safeEaAvail = Math.max(0, round2Budget_(eaAvailableAfterStaff));
  if (!fyConfig || typeof fyConfig !== "object" || !fyConfig.enabled) {
    return {
      active: false,
      baseRevenue: 0,
      baseCommission: 0,
      empBaseCommission: 0,
      extCommission: 0,
      empErNic: 0,
      empErPension: 0,
      empGrossCost: 0,
      empEaUsed: 0,
      empNetCost: 0,
      totalExpense: 0,
      expDel: 0,
      expNonDel: 0,
      eaRemainingAfterComm: safeEaAvail,
    };
  }

  const basis =
    fyConfig.revenueBasis === "revenue"
      ? "revenue"
      : fyConfig.revenueBasis === "income"
        ? "income"
        : isIncomeMode
          ? "income"
          : "revenue";
  const baseRevenue = Math.max(0, Number(basis === "revenue" ? r10Revenue : r26Income) || 0);
  const mKey = String(Math.max(0, Math.min(11, Number(mIdxInFy) || 0)));
  const ov =
    fyConfig.monthlyOverrides &&
    typeof fyConfig.monthlyOverrides === "object" &&
    !PROTOTYPE_KEYS.has(mKey) &&
    Object.prototype.hasOwnProperty.call(fyConfig.monthlyOverrides, mKey)
      ? fyConfig.monthlyOverrides[mKey]
      : null;

  const pctRev = clampBudgetPct_(ov?.pctRevenueWithCommission ?? fyConfig.pctRevenueWithCommission, 0, 0, 100) / 100;
  const ratePct = clampBudgetPct_(ov?.commissionRatePct ?? fyConfig.commissionRatePct, 0, 0, 100) / 100;
  const baseCommission = round2Budget_(baseRevenue * pctRev * ratePct);

  if (baseCommission <= 0) {
    return {
      active: true,
      baseRevenue: round2Budget_(baseRevenue),
      baseCommission: 0,
      empBaseCommission: 0,
      extCommission: 0,
      empErNic: 0,
      empErPension: 0,
      empGrossCost: 0,
      empEaUsed: 0,
      empNetCost: 0,
      totalExpense: 0,
      expDel: 0,
      expNonDel: 0,
      eaRemainingAfterComm: safeEaAvail,
    };
  }

  const empShareFrac = clampBudgetPct_(fyConfig.employeeSharePct ?? 100, 100, 0, 100) / 100;
  const empBaseCommission = round2Budget_(baseCommission * empShareFrac);
  const extCommission = round2Budget_(baseCommission - empBaseCommission);

  const tbl = normalizePayrollTaxTableEntry(taxTable);
  const empErNic = round2Budget_(empBaseCommission * (Number(tbl.erNicRate) || 0));
  const empErPension =
    fyConfig.includeEmployerPension !== false
      ? round2Budget_(empBaseCommission * (Number(tbl.erPensionRate) || 0))
      : 0;
  const empGrossCost = round2Budget_(empBaseCommission + empErNic + empErPension);
  const empEaUsed =
    eaEligible && applyEa && empErNic > 0 && safeEaAvail > 0
      ? round2Budget_(Math.min(empErNic, safeEaAvail))
      : 0;
  const eaRemainingAfterComm = Math.max(0, round2Budget_(safeEaAvail - empEaUsed));
  const empNetCost = round2Budget_(empGrossCost - empEaUsed);
  const totalExpense = round2Budget_(empNetCost + extCommission);

  const delFrac = clampBudgetPct_(fyConfig.deliveryPct ?? 100, 100, 0, 100) / 100;
  const expDel = round2Budget_(totalExpense * delFrac);
  const expNonDel = round2Budget_(totalExpense - expDel);

  return {
    active: true,
    baseRevenue: round2Budget_(baseRevenue),
    baseCommission,
    empBaseCommission,
    extCommission,
    empErNic,
    empErPension,
    empGrossCost,
    empEaUsed,
    empNetCost,
    totalExpense,
    expDel,
    expNonDel,
    eaRemainingAfterComm,
  };
}

function cleanBonusText_(val, maxLen = 120) {
  let s = String(val ?? "").trim();
  if (s.startsWith("'=")) s = s.slice(1);
  return s.slice(0, maxLen);
}

export function normalizeBudgetPlannedBonuses(rawList) {
  if (!Array.isArray(rawList)) return [];
  const out = [];
  const seenIds = new Set();
  for (let i = 0; i < rawList.length && out.length < 500; i++) {
    const b = rawList[i];
    if (!b || typeof b !== "object" || Array.isArray(b)) continue;
    const periodYm = String(b.periodYm ?? b.period_ym ?? "").trim();
    if (!ISO_YM_BUD_RE.test(periodYm)) continue;
    const amount = round2Budget_(b.amount);
    if (!Number.isFinite(amount) || amount <= 0 || amount > 10_000_000) continue;
    const rawFy = String(b.fyStartYm ?? b.fy_start_ym ?? "").trim();
    const fyStartYm = ISO_YM_BUD_RE.test(rawFy) ? rawFy : "";
    const rawBudgetItemId = String(b.budgetItemId ?? b.budget_item_id ?? "").trim();
    const budgetItemId = rawBudgetItemId && !PROTOTYPE_KEYS.has(rawBudgetItemId) ? rawBudgetItemId : null;
    const rawRow = b.sheetRow ?? b.sheet_row_num;
    const parsedRow = rawRow !== null && rawRow !== undefined && rawRow !== "" ? parseInt(rawRow, 10) : null;
    const sheetRow = Number.isInteger(parsedRow) && parsedRow >= 58 && parsedRow <= 112 ? parsedRow : null;
    const employeeName = cleanBonusText_(b.employeeName ?? b.employee_name ?? "", 120);
    if (!budgetItemId && sheetRow === null && !employeeName) continue;
    const idRaw = String(b.id || "").trim();
    const id = idRaw && !PROTOTYPE_KEYS.has(idRaw) ? idRaw : `pb_${fyStartYm || "all"}_${periodYm}_${i}`;
    if (seenIds.has(id)) continue;
    seenIds.add(id);
    out.push({
      id,
      ...(fyStartYm ? { fyStartYm } : {}),
      periodYm,
      budgetItemId,
      sheetRow,
      employeeName,
      amount,
      label: cleanBonusText_(b.label ?? "", 120),
      source: String(b.source || "manual").trim().slice(0, 40) || "manual",
      enabled: b.enabled !== false,
    });
  }
  return out;
}

export function resolvePlannedBonusesForEmployeeMonth({
  bonuses = [],
  fyStartYm = "",
  monthYm = "",
  budgetItemId = null,
  sheetRow = null,
  employeeName = "",
} = {}) {
  const cleanYm = String(monthYm || "").trim();
  if (!Array.isArray(bonuses) || bonuses.length === 0 || !ISO_YM_BUD_RE.test(cleanYm)) {
    return { bonusGross: 0, matchedBonuses: [] };
  }
  const cleanFy = String(fyStartYm || "").trim();
  const cleanId = budgetItemId ? String(budgetItemId).trim() : "";
  const cleanRow = Number.isInteger(Number(sheetRow)) ? Number(sheetRow) : null;
  const cleanNormName = normalizeBudgetCategoryName(employeeName);

  const matchedBonuses = [];
  const seenIds = new Set();
  let bonusGross = 0;

  for (const b of bonuses) {
    if (!b || b.enabled === false) continue;
    if (String(b.periodYm || "").trim() !== cleanYm) continue;
    const bFy = String(b.fyStartYm || "").trim();
    if (bFy && cleanFy && bFy !== cleanFy) continue;

    const bId = b.budgetItemId ? String(b.budgetItemId).trim() : "";
    const bRow = Number.isInteger(Number(b.sheetRow)) ? Number(b.sheetRow) : null;
    const bNormName = normalizeBudgetCategoryName(b.employeeName);

    let isMatch = false;
    if (cleanId && bId) {
      isMatch = cleanId === bId;
    } else if (cleanRow !== null && bRow !== null && (!bId || !cleanId)) {
      isMatch = cleanRow === bRow;
    } else if (cleanNormName && bNormName && (!bId || !cleanId)) {
      isMatch = cleanNormName === bNormName;
    }

    if (!isMatch) continue;
    const bKey = b.id || `${cleanYm}:${bId || bRow || bNormName}:${b.amount}:${b.label}`;
    if (seenIds.has(bKey)) continue;
    seenIds.add(bKey);
    const amt = round2Budget_(b.amount);
    if (amt > 0) {
      bonusGross = round2Budget_(bonusGross + amt);
      matchedBonuses.push(b);
    }
  }

  return { bonusGross, matchedBonuses };
}

function addMonthsYmBud_(ym, deltaMonths) {
  const s = String(ym || "").trim();
  const m = /^(\d{4})-(\d{2})$/.exec(s);
  if (!m) return "";
  const yr = parseInt(m[1], 10);
  const mo = parseInt(m[2], 10);
  if (!Number.isInteger(yr) || !Number.isInteger(mo) || mo < 1 || mo > 12) return "";
  const dt = new Date(Date.UTC(yr, mo - 1 + (Number(deltaMonths) || 0), 1));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}`;
}

function normPctRateBud_(rawVal) {
  if (rawVal === null || rawVal === undefined || rawVal === "") return 0;
  if (typeof rawVal === "number") {
    if (!Number.isFinite(rawVal)) return 0;
    return rawVal > 1 ? rawVal / 100 : rawVal;
  }
  const s = String(rawVal).trim();
  if (!s) return 0;
  const hasPct = s.endsWith("%");
  const n = toNum(s, 0);
  if (!Number.isFinite(n)) return 0;
  if (hasPct || n > 1) return n / 100;
  return n;
}

/**
 * Computes per-FY Budget Commission Modeller suggestions (`pctRevenueWithCommission`,
 * `commissionRatePct`, `effectivePctOfRevenue`, `employeeSharePct`, `deliveryPct`)
 * from previous-FY closed "Actual" months using confirmed commission agreements &
 * instalments, with fallback to Outgoings commission expense rows (backing out
 * employer NIC/pension on-costs on employee commission rows).
 */
export function computeBudgetCommissionSuggestionsByFy({
  fyStartYms = [],
  fyLabels = [],
  year0Label = "Previous FY",
  year0RevenueMonths = [],
  dashRevenueByFy = [],
  dashStatusByFy = [],
  confirmedAgreements = [],
  confirmedInstalments = [],
  outgoingItems = [],
  payrollTaxTables = null,
} = {}) {
  const out = {};
  const fyCount = Math.max(3, Math.min(10, Array.isArray(fyStartYms) ? fyStartYms.length : 3));

  const agreementsById = new Map();
  for (const agr of Array.isArray(confirmedAgreements) ? confirmedAgreements : []) {
    if (!agr || !agr.id) continue;
    if (agr.tab_type && String(agr.tab_type).trim().toLowerCase() !== "confirmed") continue;
    agreementsById.set(String(agr.id), agr);
  }

  const instalmentsList = (Array.isArray(confirmedInstalments) ? confirmedInstalments : []).filter(
    (inst) => inst && String(inst.status || "").trim().toLowerCase() !== "cancelled"
  );

  const commOutItems = [];
  for (const it of Array.isArray(outgoingItems) ? outgoingItems : []) {
    if (!it || typeof it !== "object") continue;
    const rn = Number(it.sheet_row_num);
    const sec = String(it.section || "").trim().toLowerCase();
    const isExpSec = sec === "expense" || sec === "expenses" || (!sec && rn >= 125 && rn <= 224);
    if (!isExpSec || rn === 225 || rn === 226) continue;
    if (isSystemBudgetCommissionExpenseItem(it)) continue;
    const nm = String(it.name || "").trim();
    const code = String(it.item_code || "").trim();
    const roleHint = String(it?.raw_scalars?._commissionRole || "").trim().toLowerCase();
    const isEmpComm = /employee\s+commissions/i.test(nm) || roleHint === "employee";
    const isExtComm = !isEmpComm && (isExternalCommissionExpenseCategoryName(nm) || /^place-comm-/i.test(code));
    if (isEmpComm || isExtComm) {
      commOutItems.push({ item: it, isEmpComm, delPct: Math.max(0, Math.min(1, toNum(it.delivery_pct ?? 1, 1))) });
    }
  }

  const year0StartYm = ISO_YM_BUD_RE.test(String(fyStartYms?.[0] || "").trim())
    ? addMonthsYmBud_(fyStartYms[0], -12)
    : "";
  const year0Nums = Array.from({ length: 12 }, (_, m) => toNum(year0RevenueMonths?.[m], 0));
  const year0HasAnyRev = year0Nums.some((v) => Math.abs(v) >= 0.005);

  const evaluatePeriod = ({ kIdx = -1, fyStartYm = "", fyLabel = "", revMonths = [], actualFlags = [] }) => {
    const actualYms = new Set();
    const monthColByYm = new Map();
    let actualRevenueTotal = 0;

    for (let m = 0; m < 12; m++) {
      const ym = fyStartYm ? addMonthsYmBud_(fyStartYm, m) : "";
      const isAct = Boolean(actualFlags[m]);
      if (isAct && ym) {
        actualYms.add(ym);
        if (kIdx >= 0 && kIdx <= 2) {
          const bridgeCol = (kIdx === 0 ? 6 : kIdx === 1 ? 21 : 36) + m;
          monthColByYm.set(ym, String(bridgeCol));
        }
      }
      if (isAct) {
        actualRevenueTotal += Number(revMonths[m]) || 0;
      }
    }
    actualRevenueTotal = round2Budget_(actualRevenueTotal);
    const actualMonthsCount = actualYms.size;

    const emptyMetric = {
      fyStartYm,
      fyLabel,
      actualMonthsCount,
      actualRevenueTotal,
      totalBaseCommission: 0,
      effectivePctOfRevenue: 0,
      pctRevenueWithCommission: 0,
      commissionRatePct: 0,
      employeeSharePct: 100,
      deliveryPct: 100,
      hasCommissionActuals: false,
      usedFallbackOutgoings: false,
    };

    if (actualMonthsCount <= 0 || actualRevenueTotal <= 0) {
      return emptyMetric;
    }

    let empBase = 0;
    let extBase = 0;
    const pctGroupMap = new Map();

    for (const inst of instalmentsList) {
      const ym = String(inst.scheduled_ym || "").trim();
      if (!ym || !actualYms.has(ym)) continue;
      const agr = agreementsById.get(String(inst.commission_id || ""));
      if (!agr) continue;
      const amt = Math.max(0, toNum(inst.effective_amount ?? inst.unweighted_amount, 0));
      if (amt <= 0) continue;

      if (String(agr.payee_type || "").trim().toLowerCase() === "employee") {
        empBase += amt;
      } else {
        extBase += amt;
      }

      if (String(agr.calc_basis || "").trim() === "pct_fee_revenue") {
        const rFrac = normPctRateBud_(agr.rate_pct);
        if (rFrac > 0 && rFrac <= 1) {
          const anchor = String(inst.job_id || agr.job_id || agr.retainer_series_id || agr.id || "");
          const gKey = `${anchor}::${ym}`;
          if (!pctGroupMap.has(gKey)) {
            pctGroupMap.set(gKey, { commSum: 0, maxImpliedRev: 0 });
          }
          const grp = pctGroupMap.get(gKey);
          grp.commSum += amt;
          const impliedRev = amt / rFrac;
          if (impliedRev > grp.maxImpliedRev) {
            grp.maxImpliedRev = impliedRev;
          }
        }
      }
    }

    let sumPctComm = 0;
    let sumImpliedRev = 0;
    for (const grp of pctGroupMap.values()) {
      if (grp.commSum > 0 && grp.maxImpliedRev > 0) {
        sumPctComm += grp.commSum;
        sumImpliedRev += grp.maxImpliedRev;
      }
    }
    const avgDealRatePct =
      sumImpliedRev > 0.005 ? round2Budget_((sumPctComm / sumImpliedRev) * 100) : 0;

    let outgRawTotal = 0;
    let outgWeightedDelTotal = 0;
    let fallbackEmpBase = 0;
    let fallbackExtBase = 0;

    for (const ym of actualYms) {
      const colKey = monthColByYm.get(ym) || "";
      const mTaxTbl = normalizePayrollTaxTableEntry(
        resolvePayrollTaxTableForMonth(payrollTaxTables, ukTaxYearCodeForYm(ym))
      );
      const empGrossUp = 1 + (Number(mTaxTbl.erNicRate) || 0) + (Number(mTaxTbl.pensionErRate) || 0);

      for (const entry of commOutItems) {
        const it = entry.item;
        let rawVal = undefined;
        if (
          it.monthly_ym_amounts &&
          typeof it.monthly_ym_amounts === "object" &&
          !PROTOTYPE_KEYS.has(ym) &&
          Object.prototype.hasOwnProperty.call(it.monthly_ym_amounts, ym)
        ) {
          rawVal = it.monthly_ym_amounts[ym];
        } else if (
          colKey &&
          it.monthly_amounts &&
          typeof it.monthly_amounts === "object" &&
          !PROTOTYPE_KEYS.has(colKey) &&
          Object.prototype.hasOwnProperty.call(it.monthly_amounts, colKey)
        ) {
          rawVal = it.monthly_amounts[colKey];
        }
        const amt = Math.max(0, toNum(rawVal, 0));
        if (amt <= 0) continue;
        outgRawTotal += amt;
        outgWeightedDelTotal += amt * entry.delPct;
        if (entry.isEmpComm) {
          fallbackEmpBase += empGrossUp > 0 ? amt / empGrossUp : amt;
        } else {
          fallbackExtBase += amt;
        }
      }
    }

    let usedFallbackOutgoings = false;
    if (empBase + extBase < 0.005 && fallbackEmpBase + fallbackExtBase >= 0.005) {
      empBase = fallbackEmpBase;
      extBase = fallbackExtBase;
      usedFallbackOutgoings = true;
    }

    const totalBaseCommission = round2Budget_(empBase + extBase);
    const effectivePctOfRevenue = round2Budget_((totalBaseCommission / actualRevenueTotal) * 100);
    const hasCommissionActuals = totalBaseCommission >= 0.01 && effectivePctOfRevenue > 0;
    const employeeSharePct = hasCommissionActuals
      ? Math.max(0, Math.min(100, Math.round((empBase / totalBaseCommission) * 1000) / 10))
      : 100;
    const deliveryPct =
      outgRawTotal > 0.005
        ? Math.max(0, Math.min(100, Math.round((outgWeightedDelTotal / outgRawTotal) * 1000) / 10))
        : 100;

    let commissionRatePct = 0;
    let pctRevenueWithCommission = 0;
    if (hasCommissionActuals) {
      if (avgDealRatePct > 0 && avgDealRatePct >= effectivePctOfRevenue) {
        commissionRatePct = Math.min(100, round2Budget_(avgDealRatePct));
        pctRevenueWithCommission = Math.min(
          100,
          round2Budget_((effectivePctOfRevenue / commissionRatePct) * 100)
        );
      } else {
        pctRevenueWithCommission = 100;
        commissionRatePct = Math.min(100, effectivePctOfRevenue);
      }
    }

    return {
      fyStartYm,
      fyLabel,
      actualMonthsCount,
      actualRevenueTotal,
      totalBaseCommission,
      effectivePctOfRevenue,
      pctRevenueWithCommission,
      commissionRatePct,
      employeeSharePct,
      deliveryPct,
      hasCommissionActuals,
      usedFallbackOutgoings,
    };
  };

  // Sequential historical/active periods: [0]=Year0, [1]=FY1, [2]=FY2, ...
  const periods = [
    evaluatePeriod({
      kIdx: -1,
      fyStartYm: year0StartYm,
      fyLabel: String(year0Label || "Previous FY").trim() || "Previous FY",
      revMonths: year0Nums,
      actualFlags: Array.from({ length: 12 }, (_, m) => {
        const raw = year0RevenueMonths?.[m];
        return year0HasAnyRev && raw !== null && raw !== undefined && String(raw).trim() !== "";
      }),
    }),
  ];

  for (let k = 0; k < fyCount; k++) {
    const startYm = String(fyStartYms?.[k] || "").trim();
    const lbl = String(fyLabels?.[k] || `FY${k + 1}`).trim() || `FY${k + 1}`;
    const revs = Array.from({ length: 12 }, (_, m) => toNum(dashRevenueByFy?.[k]?.[m], 0));
    const actFlags = Array.from({ length: 12 }, (_, m) => {
      return String(dashStatusByFy?.[k]?.[m] || "").trim().toLowerCase() === "actual";
    });
    periods.push(
      evaluatePeriod({
        kIdx: k,
        fyStartYm: startYm,
        fyLabel: lbl,
        revMonths: revs,
        actualFlags: actFlags,
      })
    );
  }

  for (let bIdx = 0; bIdx < fyCount; bIdx++) {
    const immediatePrev = periods[bIdx];
    let chosen = null;
    let sourceKind = "none";

    if (immediatePrev && immediatePrev.actualMonthsCount > 0 && immediatePrev.actualRevenueTotal > 0) {
      if (!immediatePrev.hasCommissionActuals && bIdx === 0 && periods[1]?.hasCommissionActuals) {
        chosen = periods[1];
        sourceKind = "current_fy_ytd";
      } else {
        chosen = immediatePrev;
        sourceKind = immediatePrev.actualMonthsCount === 12 ? "prev_fy_full" : "prev_fy_ytd";
      }
    } else {
      // Immediate prior FY has 0 actual months: walk backward to most recent period with actuals
      for (let p = bIdx - 1; p >= 0; p--) {
        if (periods[p]?.actualMonthsCount > 0 && periods[p]?.actualRevenueTotal > 0 && periods[p]?.hasCommissionActuals) {
          chosen = periods[p];
          sourceKind = "latest_actual_fy";
          break;
        }
      }
      if (!chosen) {
        for (let p = bIdx - 1; p >= 0; p--) {
          if (periods[p]?.actualMonthsCount > 0 && periods[p]?.actualRevenueTotal > 0) {
            chosen = periods[p];
            sourceKind = "latest_actual_fy";
            break;
          }
        }
      }
    }

    const suggestion = chosen
      ? {
          ...chosen,
          sourceKind,
          sourceLabel:
            chosen.actualMonthsCount === 12
              ? `${chosen.fyLabel} actuals`
              : `${chosen.fyLabel} YTD actuals (${chosen.actualMonthsCount} mo)`,
        }
      : {
          fyStartYm: "",
          fyLabel: "",
          actualMonthsCount: 0,
          actualRevenueTotal: 0,
          totalBaseCommission: 0,
          effectivePctOfRevenue: 0,
          pctRevenueWithCommission: 0,
          commissionRatePct: 0,
          employeeSharePct: 100,
          deliveryPct: 100,
          hasCommissionActuals: false,
          usedFallbackOutgoings: false,
          sourceKind: "none",
          sourceLabel: "",
        };

    const targetStartYm = String(fyStartYms?.[bIdx] || "").trim();
    if (targetStartYm && !PROTOTYPE_KEYS.has(targetStartYm)) {
      out[targetStartYm] = suggestion;
    }
    out[String(bIdx)] = suggestion;
  }

  return out;
}

/**
 * Normalizes per-FY Live Salaries synchronization toggles stored on
 * `pulse_nb_to_find.budget_rollups.salarySyncByFy`.
 */
export function normalizeBudgetSalarySyncByFy(raw) {
  const out = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw)) {
    const cleanKey = String(k || "").trim();
    if (!cleanKey || PROTOTYPE_KEYS.has(cleanKey) || !ISO_YM_BUD_RE.test(cleanKey)) continue;
    if (!v || typeof v !== "object" || Array.isArray(v)) continue;
    out[cleanKey] = {
      enabled: Boolean(v.enabled),
      lastSyncedAt: v.lastSyncedAt ? String(v.lastSyncedAt).slice(0, 64) : null,
      lastSyncedBy: String(v.lastSyncedBy || "").trim().slice(0, 160),
    };
  }
  return out;
}

/**
 * Normalizes per-FY approved budget locks (`frozenConfig` + `approvedSnapshot`)
 * stored on `pulse_nb_to_find.budget_rollups.budgetLocksByFy`.
 */
export function normalizeBudgetLocksByFy(raw) {
  const out = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw)) {
    const cleanKey = String(k || "").trim();
    if (!cleanKey || PROTOTYPE_KEYS.has(cleanKey) || !ISO_YM_BUD_RE.test(cleanKey)) continue;
    if (!v || typeof v !== "object" || Array.isArray(v)) continue;
    const frozenCfg =
      v.frozenConfig && typeof v.frozenConfig === "object" && !Array.isArray(v.frozenConfig)
        ? v.frozenConfig
        : null;
    const appSnap =
      v.approvedSnapshot && typeof v.approvedSnapshot === "object" && !Array.isArray(v.approvedSnapshot)
        ? v.approvedSnapshot
        : null;
    out[cleanKey] = {
      locked: Boolean(v.locked),
      lockedAt: v.lockedAt ? String(v.lockedAt).slice(0, 64) : null,
      lockedBy: String(v.lockedBy || "").trim().slice(0, 160),
      note: String(v.note || "").trim().slice(0, 300),
      lastLockedAt: v.lastLockedAt
        ? String(v.lastLockedAt).slice(0, 64)
        : (v.lockedAt ? String(v.lockedAt).slice(0, 64) : null),
      lastLockedBy: String(v.lastLockedBy || v.lockedBy || "").trim().slice(0, 160),
      frozenConfig: frozenCfg,
      approvedSnapshot: appSnap,
    };
  }
  return out;
}

/**
 * Produces client-safe lock metadata by stripping heavy `approvedSnapshot` blobs
 * (and optionally `frozenConfig` / admin emails for Portal or Restricted sessions).
 */
export function buildPublicBudgetLocksByFy(
  rawLocks,
  { includeFrozenConfig = true, includeStaffIdentity = true } = {}
) {
  const norm = normalizeBudgetLocksByFy(rawLocks);
  const out = {};
  for (const [fyYm, entry] of Object.entries(norm)) {
    if (PROTOTYPE_KEYS.has(fyYm)) continue;
    out[fyYm] = {
      locked: Boolean(entry.locked),
      lockedAt: entry.lockedAt || null,
      ...(includeStaffIdentity ? { lockedBy: entry.lockedBy || "", lastLockedBy: entry.lastLockedBy || "" } : {}),
      note: entry.note || "",
      lastLockedAt: entry.lastLockedAt || null,
      hasRevertSnapshot: Boolean(!entry.locked && entry.approvedSnapshot),
      ...(includeFrozenConfig && entry.locked && entry.frozenConfig ? { frozenConfig: entry.frozenConfig } : {}),
    };
  }
  return out;
}
