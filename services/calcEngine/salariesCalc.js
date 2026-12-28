/**
 * ============================================================================
 * PULSE PHASE 9A-1: PURE RELATIONAL SALARIES & PAYROLL TAX ENGINE
 * ============================================================================
 * Replicates 100% verbatim Excel / Google Sheets logic for `Salaries`:
 *   - Forecast monthly salary proration (`R154:R203 col+0`)
 *   - UK PAYE (w/ PA taper), Employee NIC, Employer NIC, Student Loan,
 *     Employee & Employer Auto-Enrolment Pension (`R154:R203 cols+1..+6`)
 *   - Effective overrides (`R304:R353`) + pure/semantic self-row formula eval
 *   - Delivery vs Non-Delivery split (`R355`, `R357`, `R358`, `R60`, `O60`, `Q60`, `R62`, `R63`)
 *   - Employment Allowance April reset & carry-forward (`R65..R69`)
 *   - Net Pay cash (`R73` M0 vs M1+), HMRC payable & Monthly/Quarterly cash (`R71`, `R74`),
 *     Pension 1-month-lag cash (`R75`), Total Salaries cash (`R77`)
 *
 * Strictly zero 2D grid reads, zero Google Sheets API calls.
 * ============================================================================
 */

import { isWave9FormulaV2Active } from "./wave9FormulaVersion.js";
import { toPositiveRowNum } from "../../utils/rowNumHelpers.js";
import { evaluateSemanticFormula } from "../semanticFormulaService.js";
import { parseDateToExcelSerial } from "./jobVectors.js";
import { resolveEffectiveSalaryForMonth } from "../../utils/budgetCalcHelper.js";
import {
  computePayrollTaxesForMonthlySalaryCore,
  isEmployeeActiveInMonthSerial,
  prorateMonthlySalary,
  resolveEaAnnualCapForTaxYear,
} from "../../utils/payrollCalcCore.js";
import { computeEmployeeAdjustmentForMonth } from "../../utils/salaryAdjustmentCore.js";
import {
  normalizeEmployeeTerms,
  resolveEmployeeMonthlyTermComputation,
  computeDirectorCumulativeNicForMonth,
  preseedDirectorTaxYearState,
  normalizeNiMethod,
} from "../../utils/employeeTermsEngine.js";

if (typeof window !== "undefined") {
  throw new Error("calcEngine/salariesCalc.js is server-only and must not be imported in client code.");
}

const SAL_FIELDS = [
  { key: "salary", colOffset: 0 },
  { key: "ee_nic", colOffset: 1 },
  { key: "er_nic", colOffset: 2 },
  { key: "student_loan", colOffset: 3 },
  { key: "ee_pension", colOffset: 4 },
  { key: "er_pension", colOffset: 5 },
  { key: "paye", colOffset: 6 },
];

function toNum_(val, fallback = 0) {
  if (typeof val === "number") return Number.isFinite(val) ? val : fallback;
  if (val === null || val === undefined || val === "") return fallback;
  const cleaned = String(val).replace(/[£$€,\s]/g, "").trim();
  if (!cleaned) return fallback;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : fallback;
}

function isYes_(val) {
  return String(val ?? "").trim().toLowerCase() === "yes";
}

function isNo_(val) {
  return String(val ?? "").trim().toLowerCase() === "no";
}

function resolveEmployeeScalar_(emp, fieldKey, rawVal, fallback = 0) {
  const f = emp?.field_formulas?.[fieldKey] ?? emp?.custom_formulas?.[fieldKey];
  if (typeof rawVal === "number" && Number.isFinite(rawVal)) return rawVal;
  if (rawVal !== null && rawVal !== undefined && String(rawVal).trim() !== "") {
    const n = toNum_(rawVal, NaN);
    if (Number.isFinite(n)) return n;
  }
  if (typeof f === "string" && f.trim().startsWith("=")) {
    const ev = evaluateSemanticFormula(f, null, { strictNoSheetCoords: false });
    if (ev.ok && Number.isFinite(ev.value)) return ev.value;
  }
  return fallback;
}

/**
 * Resolves the UK tax table record for `ukTaxYearCode` (e.g., "26a"), falling back to the nearest
 * available year in `payrollTaxTables` if a far-future 36th month exceeds KeyInfo columns.
 */
function resolveTaxTable_(taxTables, ukTaxYearCode) {
  if (!taxTables || typeof taxTables !== "object") return null;
  if (ukTaxYearCode && Object.prototype.hasOwnProperty.call(taxTables, ukTaxYearCode)) {
    return taxTables[ukTaxYearCode];
  }
  const codes = Object.keys(taxTables).sort();
  if (codes.length === 0) return null;
  const targetNum = parseInt(String(ukTaxYearCode || "").replace(/[^0-9]/g, ""), 10);
  if (Number.isFinite(targetNum)) {
    let best = codes[0];
    for (const c of codes) {
      const n = parseInt(c.replace(/[^0-9]/g, ""), 10);
      if (Number.isFinite(n) && n <= targetNum) best = c;
    }
    return taxTables[best];
  }
  return taxTables[codes[codes.length - 1]];
}

/**
 * Determines whether an employee is active in `mInfo` using the verbatim `Salaries!L154`
 * date-window activity check (`startSerial` / `endSerial` vs `mInfo.startSerial` / `mInfo.endSerial`).
 */
export function isEmployeeActiveInMonth(empCtxOrRow, mInfo) {
  if (!empCtxOrRow || !mInfo) return false;
  const startSerial =
    empCtxOrRow.startSerial !== undefined
      ? empCtxOrRow.startSerial
      : parseDateToExcelSerial(empCtxOrRow.start_date ?? empCtxOrRow.raw_scalars?.["4"]);
  const endSerial =
    empCtxOrRow.endSerial !== undefined
      ? empCtxOrRow.endSerial
      : parseDateToExcelSerial(empCtxOrRow.end_date ?? empCtxOrRow.raw_scalars?.["5"]);

  const mStart = mInfo.startSerial;
  const mEnd = mInfo.endSerial;

  return isEmployeeActiveInMonthSerial(startSerial, endSerial, mStart, mEnd);
}

/**
 * Computes monthly UK payroll taxes (EE NIC, ER NIC, Student Loan, EE/ER Pension, PAYE w/ PA taper)
 * for a given monthly gross salary using the exact `Salaries!M154:R154` formulas.
 */
export function computePayrollTaxesForMonthlySalary(
  monthlySalary,
  { hasStudentLoan = false, hasPension = true, erPensionBaseSalary = null } = {},
  taxTablesOrTable = null,
  ukTaxYearCode = ""
) {
  return computePayrollTaxesForMonthlySalaryCore(
    monthlySalary,
    { hasStudentLoan, hasPension, erPensionBaseSalary },
    taxTablesOrTable,
    ukTaxYearCode
  );
}

function computeEmployeeForecastForMonth_(
  empCtx,
  mInfo,
  tbl,
  salaryIncreaseRules = [],
  {
    employeeAdjustments = [],
    taxTables = null,
    smallEmployersReliefEligible = false,
    defaultMaternityPolicy = null,
  } = {}
) {
  const { fteSalary, fte, startSerial, endSerial, hasStudentLoan, hasPension, isSystemCommissionRow } = empCtx;
  const mStart = mInfo.startSerial;
  const mEnd = mInfo.endSerial;
  const daysInM = mInfo.daysInMonth;

  // Verbatim Salaries!L154 proration logic:
  if (!isEmployeeActiveInMonth(empCtx, mInfo)) {
    return {
      active: false,
      hasSalaryIncrease: false,
      hasTemporaryAdjustment: false,
      phaseSummary: "",
      activeAdjustmentIds: [],
      activeAdjustmentTypes: [],
      statutoryRecoverableGross: 0,
      statutoryRecoveryAmount: 0,
      effectiveFteSalary: fteSalary,
      appliedIncreaseRules: [],
      salary: 0,
      ee_nic: 0,
      er_nic: 0,
      student_loan: 0,
      ee_pension: 0,
      er_pension: 0,
      paye: 0,
    };
  }

  let effectiveFteSalary = fteSalary;
  let hasSalaryIncrease = false;
  let appliedIncreaseRules = [];
  if (!isSystemCommissionRow && Array.isArray(salaryIncreaseRules) && salaryIncreaseRules.length > 0 && fteSalary !== 0) {
    const resolved = resolveEffectiveSalaryForMonth({
      baseEquivSalary: fteSalary,
      employeeId: empCtx.id || null,
      sheetRow: empCtx.sheetRowNum || null,
      monthStartSerial: mStart,
      rules: salaryIncreaseRules,
    });
    effectiveFteSalary = resolved.effectiveSalary;
    hasSalaryIncrease = resolved.hasIncrease;
    appliedIncreaseRules = resolved.appliedRules || [];
  }

  const baseMonthly = (effectiveFteSalary * fte) / 12;
  let salary = prorateMonthlySalary(baseMonthly, startSerial, endSerial, mStart, mEnd, daysInM);
  let erPensionBaseSalary = null;
  let adjResult = null;
  if (!isSystemCommissionRow && Array.isArray(employeeAdjustments) && employeeAdjustments.length > 0) {
    adjResult = computeEmployeeAdjustmentForMonth({
      baseFteSalary: fteSalary,
      effectiveFteSalary,
      fte,
      empStartSerial: startSerial,
      empEndSerial: endSerial,
      monthMeta: mInfo,
      adjustments: employeeAdjustments,
      payrollTaxTables: taxTables || tbl,
      smallEmployersReliefEligible,
      defaultMaternityPolicy,
    });
    if (adjResult?.hasAdjustment) {
      salary = adjResult.salary;
      erPensionBaseSalary = adjResult.erPensionBaseSalary;
    }
  }

  const taxes = computePayrollTaxesForMonthlySalary(
    salary,
    { hasStudentLoan, hasPension, erPensionBaseSalary },
    tbl
  );
  return {
    active: true,
    hasSalaryIncrease,
    hasTemporaryAdjustment: Boolean(adjResult?.hasAdjustment),
    phaseSummary: adjResult?.phaseSummary || "",
    activeAdjustmentIds: (adjResult?.activeAdjustments || []).map((a) => a.id).filter(Boolean),
    activeAdjustmentTypes: (adjResult?.activeAdjustments || []).map((a) => a.adjustment_type).filter(Boolean),
    statutoryRecoverableGross: adjResult?.statutoryRecoverableGross || 0,
    statutoryRecoveryAmount: adjResult?.statutoryRecoveryAmount || 0,
    effectiveFteSalary,
    appliedIncreaseRules,
    ...taxes,
  };
}

function salColIdxToLetters_(colIdx0) {
  let n = Number(colIdx0) + 1;
  if (!Number.isInteger(n) || n <= 0) return "";
  let s = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    s = String.fromCharCode(65 + rem) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

function rewriteEmployeeRowScalarRefs_(formulaStr, sheetRowNum, monthlySalaryColIdx = -1) {
  if (typeof formulaStr !== "string" || !formulaStr) return formulaStr;
  const row = Number(sheetRowNum);
  if (!Number.isInteger(row) || row <= 0) return formulaStr;

  const colMetricMap = {
    C: "@{emp.fte_salary}",
    D: "@{emp.fte}",
    G: "@{emp.delivery_pct}",
  };
  const salColLetter = monthlySalaryColIdx >= 0 ? salColIdxToLetters_(monthlySalaryColIdx) : "";
  const refRegex = new RegExp(`(^|[^A-Z0-9_!])\\$?([A-Z]+)\\$?${row}(?![0-9A-Z_])`, "gi");
  const segments = formulaStr.split(/("(?:[^"]|"")*")/);
  for (let i = 0; i < segments.length; i += 2) {
    segments[i] = segments[i].replace(refRegex, (full, prefix, col) => {
      const cu = String(col).toUpperCase();
      if (salColLetter && cu === salColLetter) return `${prefix}@{emp.monthly_salary}`;
      const replacement = colMetricMap[cu];
      return replacement ? `${prefix}${replacement}` : full;
    });
  }
  return segments.join("");
}

function evaluateEmployeeOverrideFormula_(formulaStr, empCtx, monthlySalaryColIdx = -1, monthlySalaryVal = 0) {
  const rewritten = rewriteEmployeeRowScalarRefs_(formulaStr, empCtx?.sheetRowNum, monthlySalaryColIdx);
  const ev = evaluateSemanticFormula(
    rewritten,
    (metricKey) => {
      if (/\.fte_salary$/.test(metricKey)) return empCtx.fteSalary;
      if (/\.fte$/.test(metricKey)) return empCtx.fte;
      if (/\.delivery_pct$/.test(metricKey)) return empCtx.deliveryPct;
      if (/\.monthly_salary$/.test(metricKey)) return monthlySalaryVal;
      return 0;
    },
    { strictNoSheetCoords: false }
  );
  return ev.ok && Number.isFinite(ev.value) ? ev.value : null;
}

function resolveEmployeeOverrideValue_(emp, empCtx, ym, colIdx, fieldKey, monthlySalaryColIdx = -1, monthlySalaryVal = 0) {
  const ymKey = `${ym}:${fieldKey}`;
  const ymOverrides = emp?.monthly_ym_overrides;
  const colOverrides = emp?.monthly_overrides;

  // Evaluate explicit formula first even when a cached scalar also exists in monthly_overrides / monthly_ym_overrides
  const fStr = emp?.field_formulas?.[`ym:${ymKey}`] ?? emp?.custom_formulas?.[String(colIdx)];
  if (typeof fStr === "string" && fStr.trim().startsWith("=")) {
    const fVal = evaluateEmployeeOverrideFormula_(fStr, empCtx, monthlySalaryColIdx, monthlySalaryVal);
    if (fVal !== null) return fVal;
  }

  let raw = undefined;
  if (ymOverrides && typeof ymOverrides === "object" && Object.prototype.hasOwnProperty.call(ymOverrides, ymKey)) {
    raw = ymOverrides[ymKey];
  } else if (
    colOverrides &&
    typeof colOverrides === "object" &&
    Object.prototype.hasOwnProperty.call(colOverrides, String(colIdx))
  ) {
    raw = colOverrides[String(colIdx)];
  }

  if (raw === undefined || raw === null || raw === "") {
    return null;
  }

  if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
  const s = String(raw).trim();
  if (!s) return null;
  if (s.startsWith("=")) {
    return evaluateEmployeeOverrideFormula_(s, empCtx, monthlySalaryColIdx, monthlySalaryVal);
  }
  const n = toNum_(s, NaN);
  return Number.isFinite(n) ? n : null;
}

function resolveEaAnnualCapForTaxYear_(ukTaxYearCode, configuredAmount, eaEligible) {
  return resolveEaAnnualCapForTaxYear(ukTaxYearCode, configuredAmount, eaEligible);
}

/**
 * Computes all 36 months of `Salaries` rollups from `pulse_employees` + `tenant_key_info` + `fyCalendar`.
 */
export function computeSalariesRollups({
  employees = [],
  employeeTerms = [],
  tenantKeyInfo = /** @type {Record<string, any>} */ ({}),
  fyCalendar = undefined,
  summaryOverrides = null,
  windowOffsetMonths = 0,
  eaActualsByYm = null,
  eaOpeningBalance = null,
  salaryIncreaseRules = [],
  employeeAdjustments = [],
  statutoryRecoveryActualsByYm = null,
} = {}) {
  const v91 = isWave9FormulaV2Active(tenantKeyInfo);
  const getSummaryOverride_ = (mIdx, ym, fieldKey) => {
    if (!summaryOverrides || typeof summaryOverrides !== "object") return null;
    const keys = [`${mIdx}:${fieldKey}`, `${ym}:${fieldKey}`];
    for (const k of keys) {
      if (Object.prototype.hasOwnProperty.call(summaryOverrides, k)) {
        const v = summaryOverrides[k];
        if (v !== null && v !== undefined && v !== "" && Number.isFinite(Number(v))) {
          return Number(v);
        }
      }
    }
    return null;
  };
  const months = fyCalendar?.months || [];
  const taxTables = tenantKeyInfo.payroll_tax_tables || {};
  const payeCycle = String(tenantKeyInfo.paye_cycle || "Monthly").trim();
  const isMonthlyPaye = payeCycle.toLowerCase() === "monthly";
  const eaEligible = isYes_(tenantKeyInfo.employment_allowance_eligible);
  const eaAmount = toNum_(tenantKeyInfo.employment_allowance_amount, 0);
  const rawOpeningCandidate =
    eaOpeningBalance !== null && eaOpeningBalance !== undefined && eaOpeningBalance !== ""
      ? eaOpeningBalance
      : tenantKeyInfo?.key_info_extra?.employmentAllowanceOpeningBalance !== null &&
          tenantKeyInfo?.key_info_extra?.employmentAllowanceOpeningBalance !== undefined &&
          tenantKeyInfo?.key_info_extra?.employmentAllowanceOpeningBalance !== ""
        ? tenantKeyInfo.key_info_extra.employmentAllowanceOpeningBalance
        : tenantKeyInfo?.employment_allowance_opening_balance;
  const rawOpeningEa =
    rawOpeningCandidate !== null && rawOpeningCandidate !== undefined && rawOpeningCandidate !== ""
      ? toNum_(rawOpeningCandidate, NaN)
      : NaN;
  const hasOpeningEa = Number.isFinite(rawOpeningEa) && rawOpeningEa >= 0;

  const sortedEmps = [...(employees || [])].sort((a, b) => {
    const sa = Number(a.sheet_row_num) || Number(a.sort_order) || 0;
    const sb = Number(b.sheet_row_num) || Number(b.sort_order) || 0;
    return sa - sb;
  });

  const rawSer =
    tenantKeyInfo?.key_info_extra?.smallEmployersReliefEligible ??
    tenantKeyInfo?.small_employers_relief_eligible;
  const smallEmployersReliefEligible =
    rawSer === true ||
    isYes_(rawSer) ||
    String(rawSer ?? "").trim().toLowerCase() === "true" ||
    String(rawSer ?? "").trim() === "1";
  const defaultMaternityPolicy =
    tenantKeyInfo?.key_info_extra?.defaultMaternityPolicy &&
    typeof tenantKeyInfo.key_info_extra.defaultMaternityPolicy === "object"
      ? tenantKeyInfo.key_info_extra.defaultMaternityPolicy
      : null;

  const adjustmentsByEmpId = new Map();
  const adjustmentsByRow = new Map();
  for (const adj of employeeAdjustments || []) {
    if (!adj || adj.enabled === false) continue;
    if (String(adj.scope || "live").toLowerCase() === "budget") continue;
    const adjRn = toPositiveRowNum(adj.sheet_row_num);
    if (adj.employee_id) {
      const k = String(adj.employee_id);
      if (!adjustmentsByEmpId.has(k)) adjustmentsByEmpId.set(k, []);
      adjustmentsByEmpId.get(k).push(adj);
    } else if (adjRn !== null) {
      if (!adjustmentsByRow.has(adjRn)) adjustmentsByRow.set(adjRn, []);
      adjustmentsByRow.get(adjRn).push(adj);
    }
  }

  const termsByEmpId = new Map();
  for (const t of employeeTerms || []) {
    if (!t || !t.employee_id) continue;
    const k = String(t.employee_id);
    if (!termsByEmpId.has(k)) termsByEmpId.set(k, []);
    termsByEmpId.get(k).push(t);
  }

  const empContexts = sortedEmps.map((emp) => {
    const rawTerms = emp.id ? termsByEmpId.get(String(emp.id)) || [] : [];
    const normalizedTerms = normalizeEmployeeTerms(emp, rawTerms);
    const startSerial = parseDateToExcelSerial(emp.start_date);
    const endSerial = parseDateToExcelSerial(emp.end_date);
    const initialDirState =
      months.length > 0 && months[0]?.ym
        ? preseedDirectorTaxYearState({
            emp,
            normalizedTerms,
            empStartSerial: startSerial,
            empEndSerial: endSerial,
            firstMonthYm: months[0].ym,
            resolveTaxTableFn: (code) => resolveTaxTable_(taxTables, code),
            salaryIncreaseRules,
            sheetRowNum: Number(emp.sheet_row_num) || 0,
          })
        : null;
    return {
      emp,
      id: emp.id || null,
      sheetRowNum: Number(emp.sheet_row_num) || 0,
      employeeName: String(emp.employee_name || "").trim(),
      isSystemCommissionRow: Boolean(emp?.metadata?._isSystemCommissionRow ?? emp?.raw_scalars?._isSystemCommissionRow),
      fteSalary: resolveEmployeeScalar_(emp, "fte_salary", emp.fte_salary, 0),
      fte: resolveEmployeeScalar_(emp, "fte", emp.fte, 0),
      deliveryPct: resolveEmployeeScalar_(emp, "delivery_pct", emp.delivery_pct, 0),
      startSerial,
      endSerial,
      hasStudentLoan: isYes_(emp.student_loan_plan),
      hasPension: !isNo_(emp.pension_pct),
      niCalculationMethod: normalizeNiMethod(
        emp?.ni_calculation_method ?? emp?.raw_scalars?._niCalculationMethod ?? "standard"
      ),
      normalizedTerms,
      directorNicState: initialDirState,
    };
  });

  const employeeBreakdowns = empContexts.map((ctx) => ({
    id: ctx.id,
    employeeName: ctx.employeeName,
    deliveryPct: ctx.deliveryPct,
    months: [],
  }));

  const monthlyRollups = [];

  for (let m = 0; m < months.length; m++) {
    const mInfo = months[m];
    const tbl = resolveTaxTable_(taxTables, mInfo.ukTaxYearCode);

    const totals = { salary: 0, ee_nic: 0, er_nic: 0, student_loan: 0, ee_pension: 0, er_pension: 0, paye: 0 };
    const deliveryTotals = { salary: 0, ee_nic: 0, er_nic: 0, student_loan: 0, ee_pension: 0, er_pension: 0, paye: 0 };
    const nonDeliveryTotals = { salary: 0, ee_nic: 0, er_nic: 0, student_loan: 0, ee_pension: 0, er_pension: 0, paye: 0 };
    const actualTotals = { salary: 0, ee_nic: 0, er_nic: 0, student_loan: 0, ee_pension: 0, er_pension: 0, paye: 0 };
    const actualDeliveryTotals = { salary: 0, ee_nic: 0, er_nic: 0, student_loan: 0, ee_pension: 0, er_pension: 0, paye: 0 };
    const actualNonDeliveryTotals = { salary: 0, ee_nic: 0, er_nic: 0, student_loan: 0, ee_pension: 0, er_pension: 0, paye: 0 };

    let statutoryRecoveryModelled = 0;
    let deliveryStatutoryRecoveryModelled = 0;
    let nonDeliveryStatutoryRecoveryModelled = 0;
    let empCommGrossStaffCost = 0;
    let empCommDeliveryGrossStaffCost = 0;

    for (let eIdx = 0; eIdx < empContexts.length; eIdx++) {
      const ctx = empContexts[eIdx];
      const empAdjList =
        (ctx.id && adjustmentsByEmpId.get(String(ctx.id))) ||
        (ctx.sheetRowNum > 0 && adjustmentsByRow.get(ctx.sheetRowNum)) ||
        [];
      const termComp = resolveEmployeeMonthlyTermComputation({
        emp: ctx.emp,
        normalizedTerms: ctx.normalizedTerms,
        empStartSerial: ctx.startSerial,
        empEndSerial: ctx.endSerial,
        monthMeta: mInfo,
        salaryIncreaseRules,
        sheetRowNum: ctx.sheetRowNum,
        isSystemCommissionRow: ctx.isSystemCommissionRow,
      });
      const prevDirState = ctx.directorNicState;
      const useDirectorCumNic = !termComp.isStandardSingleTerm && termComp.niCalculationMethod !== "standard";
      let fc;
      let monthDeliveryPct = ctx.deliveryPct;
      if (termComp.isStandardSingleTerm) {
        fc = computeEmployeeForecastForMonth_(ctx, mInfo, tbl, salaryIncreaseRules, {
          employeeAdjustments: empAdjList,
          taxTables,
          smallEmployersReliefEligible,
          defaultMaternityPolicy,
        });
      } else if (!termComp.active) {
        fc = {
          active: false,
          hasSalaryIncrease: false,
          hasTemporaryAdjustment: false,
          phaseSummary: "",
          activeAdjustmentIds: [],
          activeAdjustmentTypes: [],
          statutoryRecoverableGross: 0,
          statutoryRecoveryAmount: 0,
          effectiveFteSalary: termComp.effectiveFteSalary,
          appliedIncreaseRules: [],
          salary: 0,
          ee_nic: 0,
          er_nic: 0,
          student_loan: 0,
          ee_pension: 0,
          er_pension: 0,
          paye: 0,
        };
        monthDeliveryPct = termComp.deliveryPct;
      } else {
        monthDeliveryPct = termComp.deliveryPct;
        let salary = termComp.totalGross;
        let erPensionBaseSalary = termComp.erPensionBaseSalary;
        let adjResult = null;
        if (!ctx.isSystemCommissionRow && Array.isArray(empAdjList) && empAdjList.length > 0) {
          adjResult = computeEmployeeAdjustmentForMonth({
            baseFteSalary: termComp.effectiveFteSalary,
            effectiveFteSalary: termComp.effectiveFteSalary,
            fte: termComp.effectiveFte,
            empStartSerial: ctx.startSerial,
            empEndSerial: ctx.endSerial,
            monthMeta: mInfo,
            adjustments: empAdjList,
            payrollTaxTables: taxTables || tbl,
            smallEmployersReliefEligible,
            defaultMaternityPolicy,
          });
          if (adjResult?.hasAdjustment) {
            salary = adjResult.salary;
            erPensionBaseSalary = adjResult.erPensionBaseSalary;
          }
        }
        const taxes = computePayrollTaxesForMonthlySalary(
          salary,
          { hasStudentLoan: termComp.hasStudentLoan, hasPension: termComp.hasPension, erPensionBaseSalary },
          tbl
        );
        let eeNicFc = taxes.ee_nic;
        let erNicFc = taxes.er_nic;
        if (useDirectorCumNic) {
          const fcNicRes = computeDirectorCumulativeNicForMonth({
            niCalculationMethod: termComp.niCalculationMethod,
            directorAppointedDate: termComp.directorAppointedDate,
            monthGross: salary,
            monthMeta: mInfo,
            taxTable: tbl,
            empEndSerial: ctx.endSerial,
            state: prevDirState,
          });
          eeNicFc = fcNicRes.ee_nic;
          erNicFc = fcNicRes.er_nic;
        }
        fc = {
          active: true,
          hasSalaryIncrease: termComp.hasIncrease,
          hasTemporaryAdjustment: Boolean(adjResult?.hasAdjustment),
          phaseSummary: adjResult?.phaseSummary || "",
          activeAdjustmentIds: (adjResult?.activeAdjustments || []).map((a) => a.id).filter(Boolean),
          activeAdjustmentTypes: (adjResult?.activeAdjustments || []).map((a) => a.adjustment_type).filter(Boolean),
          statutoryRecoverableGross: adjResult?.statutoryRecoverableGross || 0,
          statutoryRecoveryAmount: adjResult?.statutoryRecoveryAmount || 0,
          effectiveFteSalary: termComp.effectiveFteSalary,
          appliedIncreaseRules: termComp.appliedIncreaseRules || [],
          ...taxes,
          ee_nic: eeNicFc,
          er_nic: erNicFc,
        };
      }
      const eff = {};
      let effNicRes = null;

      for (const f of SAL_FIELDS) {
        const bm = m - (Number(windowOffsetMonths) || 0);
        const monthlySalColIdx = bm >= 0 && bm < 36 ? 11 + bm * 7 : -1;
        const colIdx = monthlySalColIdx >= 0 ? monthlySalColIdx + f.colOffset : -1;
        const resolvedSalVal = f.key === "salary" ? fc.salary : (eff.salary ?? fc.salary);
        const ov = resolveEmployeeOverrideValue_(ctx.emp, ctx, mInfo.ym, colIdx, f.key, monthlySalColIdx, resolvedSalVal);
        let fallbackVal = fc[f.key];
        if (useDirectorCumNic && effNicRes) {
          if (f.key === "ee_nic") fallbackVal = effNicRes.ee_nic;
          else if (f.key === "er_nic") fallbackVal = effNicRes.er_nic;
        }
        const val = ov !== null ? ov : fallbackVal;
        eff[f.key] = val;
        if (f.key === "salary" && useDirectorCumNic) {
          effNicRes = computeDirectorCumulativeNicForMonth({
            niCalculationMethod: termComp.niCalculationMethod,
            directorAppointedDate: termComp.directorAppointedDate,
            monthGross: Math.max(0, Number(eff.salary) || 0),
            monthMeta: mInfo,
            taxTable: tbl,
            empEndSerial: ctx.endSerial,
            state: prevDirState,
          });
        }
        totals[f.key] += val;
        deliveryTotals[f.key] += val * monthDeliveryPct;
        if (ov !== null) {
          actualTotals[f.key] += ov;
          actualDeliveryTotals[f.key] += ov * monthDeliveryPct;
        }
      }

      if (useDirectorCumNic && effNicRes) {
        const taxYearCode = String(mInfo.ukTaxYearCode || "").replace(/[^0-9]/g, "");
        const baseState =
          prevDirState && prevDirState.taxYearCode === taxYearCode
            ? prevDirState
            : { taxYearCode, ytdGross: 0, ytdEeNic: 0, ytdErNic: 0 };
        ctx.directorNicState = {
          taxYearCode,
          ytdGross: effNicRes.nextState.ytdGross,
          ytdEeNic: baseState.ytdEeNic + (Number(eff.ee_nic) || 0),
          ytdErNic: baseState.ytdErNic + (Number(eff.er_nic) || 0),
        };
      }

      const hasManualBaseSalaryOverride =
        (ctx.emp?.metadata?._forecastOverrideMonths?.[mInfo.ym]?.manualBaseSalary ??
          ctx.emp?.raw_scalars?._forecastOverrideMonths?.[mInfo.ym]?.manualBaseSalary) !== undefined;
      if (ctx.isSystemCommissionRow) {
        const empGross =
          (Number(eff.salary) || 0) +
          (Number(eff.er_nic) || 0) +
          (Number(eff.er_pension) || 0);
        empCommGrossStaffCost += empGross;
        empCommDeliveryGrossStaffCost += empGross * monthDeliveryPct;
      }
      if (fc.statutoryRecoveryAmount > 0 && !hasManualBaseSalaryOverride) {
        statutoryRecoveryModelled += fc.statutoryRecoveryAmount;
        deliveryStatutoryRecoveryModelled += fc.statutoryRecoveryAmount * monthDeliveryPct;
        nonDeliveryStatutoryRecoveryModelled += fc.statutoryRecoveryAmount * (1 - monthDeliveryPct);
      }

      employeeBreakdowns[eIdx].months.push({
        monthIndex: m,
        ym: mInfo.ym,
        effectiveDeliveryPct: monthDeliveryPct,
        effectiveRoleTitle: termComp.roleTitle || ctx.emp?.role_title || "",
        niCalculationMethod: termComp.niCalculationMethod || "standard",
        forecast: fc,
        effective: eff,
      });
    }

    for (const f of SAL_FIELDS) {
      nonDeliveryTotals[f.key] = totals[f.key] - deliveryTotals[f.key];
      actualNonDeliveryTotals[f.key] = actualTotals[f.key] - actualDeliveryTotals[f.key];
    }

    // R60 / O60 / Q60 (`gross_staff_cost = salary + er_nic + er_pension`)
    const grossStaffCost = totals.salary + totals.er_nic + totals.er_pension; // L60
    const deliveryGrossStaffCost = deliveryTotals.salary + deliveryTotals.er_nic + deliveryTotals.er_pension; // O60
    const nonDeliveryGrossStaffCost =
      nonDeliveryTotals.salary + nonDeliveryTotals.er_nic + nonDeliveryTotals.er_pension; // Q60

    // Employment Allowance (`R65..R69`)
    const eaYearCap = resolveEaAnnualCapForTaxYear_(mInfo.ukTaxYearCode, eaAmount, eaEligible);
    const eaAnnualReset = mInfo.month1 === 4 ? eaYearCap : 0; // R65
    const prevEaRemaining = m > 0 ? monthlyRollups[m - 1].eaRemaining : 0;
    const eaAvailOverride = getSummaryOverride_(m, mInfo.ym, "eaAvailable");
    const eaAvailable =
      eaAvailOverride !== null
        ? eaAvailOverride
        : m === 0
          ? eaAnnualReset > 0
            ? eaAnnualReset
            : hasOpeningEa && eaEligible
              ? rawOpeningEa
              : 0
          : eaAnnualReset > 0
            ? eaAnnualReset
            : prevEaRemaining; // R66
    const eaClaimedModelled = eaEligible ? Math.min(totals.er_nic, eaAvailable) : 0;
    const rawEaActualEntry =
      eaActualsByYm &&
      typeof eaActualsByYm === "object" &&
      mInfo.ym &&
      Object.prototype.hasOwnProperty.call(eaActualsByYm, mInfo.ym)
        ? eaActualsByYm[mInfo.ym]
        : undefined;
    const rawEaActualVal =
      rawEaActualEntry && typeof rawEaActualEntry === "object"
        ? rawEaActualEntry.amount
        : rawEaActualEntry;
    const eaActualSource =
      rawEaActualEntry && typeof rawEaActualEntry === "object" && rawEaActualEntry.source
        ? String(rawEaActualEntry.source)
        : "";
    const parsedEaActual =
      rawEaActualVal !== null && rawEaActualVal !== undefined && rawEaActualVal !== "" && Number.isFinite(Number(rawEaActualVal))
        ? Math.max(0, Number(rawEaActualVal))
        : null;
    const eaClaimedSummaryOvr = parsedEaActual === null ? getSummaryOverride_(m, mInfo.ym, "eaClaimed") : null;
    const eaClaimedIsActual = parsedEaActual !== null || eaClaimedSummaryOvr !== null;
    const eaClaimed =
      parsedEaActual !== null
        ? parsedEaActual
        : eaClaimedSummaryOvr !== null
          ? Math.max(0, eaClaimedSummaryOvr)
          : eaClaimedModelled; // R67
    const erNicPayable = totals.er_nic - eaClaimed; // R68
    const eaRemaining = Math.max(0, eaAvailable - eaClaimed); // R69

    const rawStatRecovEntry =
      statutoryRecoveryActualsByYm &&
      typeof statutoryRecoveryActualsByYm === "object" &&
      mInfo.ym &&
      Object.prototype.hasOwnProperty.call(statutoryRecoveryActualsByYm, mInfo.ym)
        ? statutoryRecoveryActualsByYm[mInfo.ym]
        : undefined;
    const rawStatRecovVal =
      rawStatRecovEntry && typeof rawStatRecovEntry === "object"
        ? rawStatRecovEntry.amount
        : rawStatRecovEntry;
    const statutoryRecoveryActualSource =
      rawStatRecovEntry && typeof rawStatRecovEntry === "object" && rawStatRecovEntry.source
        ? String(rawStatRecovEntry.source)
        : "";
    const parsedStatRecovActual =
      rawStatRecovVal !== null &&
      rawStatRecovVal !== undefined &&
      rawStatRecovVal !== "" &&
      Number.isFinite(Number(rawStatRecovVal))
        ? Math.max(0, Number(rawStatRecovVal))
        : null;
    const statutoryRecoveryIsActual = parsedStatRecovActual !== null;
    const statutoryRecoveryClaimed = statutoryRecoveryIsActual
      ? parsedStatRecovActual
      : statutoryRecoveryModelled;
    const statRecovDelRatio =
      statutoryRecoveryModelled > 0
        ? deliveryStatutoryRecoveryModelled / statutoryRecoveryModelled
        : grossStaffCost !== 0
          ? deliveryGrossStaffCost / grossStaffCost
          : 1;
    const deliveryStatutoryRecovery = statutoryRecoveryClaimed * statRecovDelRatio;
    const nonDeliveryStatutoryRecovery = statutoryRecoveryClaimed - deliveryStatutoryRecovery;
    const empCommNonDeliveryGrossStaffCost = empCommGrossStaffCost - empCommDeliveryGrossStaffCost;
    const empCommNetDeliveryStaffCost =
      grossStaffCost !== 0
        ? empCommDeliveryGrossStaffCost - (eaClaimed / grossStaffCost) * empCommDeliveryGrossStaffCost
        : 0;
    const empCommNetNonDeliveryStaffCost =
      grossStaffCost !== 0
        ? empCommNonDeliveryGrossStaffCost - (eaClaimed / grossStaffCost) * empCommNonDeliveryGrossStaffCost
        : 0;

    // Net Staff Cost split (`R62`, `R63`), adjusted for EA and HMRC statutory pay recovery
    const netDeliveryStaffCost =
      (grossStaffCost !== 0 ? deliveryGrossStaffCost - (eaClaimed / grossStaffCost) * deliveryGrossStaffCost : 0) -
      deliveryStatutoryRecovery; // R62
    const netNonDeliveryStaffCost =
      (grossStaffCost !== 0
        ? nonDeliveryGrossStaffCost - (eaClaimed / grossStaffCost) * nonDeliveryGrossStaffCost
        : 0) - nonDeliveryStatutoryRecovery; // R63

    // HMRC Payable (`R71`)
    const hmrcPayableBeforeRecovery = totals.ee_nic + erNicPayable + totals.student_loan + totals.paye;
    const hmrcPayable = hmrcPayableBeforeRecovery - statutoryRecoveryClaimed; // R71

    // Cash outflows (`R73..R77`)
    //   v9.1: salary - ee_nic - student_loan - ee_pension - paye for ALL months (incl. M0)
    //   v9.0 verbatim legacy M0: L355 - M355 - Q355 - R355 (`salary - ee_nic - er_pension - paye`)
    const netPayCash =
      !v91 && m === 0
        ? totals.salary - totals.ee_nic - totals.er_pension - totals.paye
        : totals.salary - totals.ee_nic - totals.student_loan - totals.ee_pension - totals.paye;

    let hmrcCash = 0; // R74
    const hmrcOverride = getSummaryOverride_(m, mInfo.ym, "hmrcCash");
    if (hmrcOverride !== null) {
      hmrcCash = hmrcOverride;
    } else if (m > 0) {
      if (isMonthlyPaye) {
        hmrcCash = monthlyRollups[m - 1].hmrcPayable;
      } else if (m >= 3 && (mInfo.month1 === 1 || mInfo.month1 === 4 || mInfo.month1 === 7 || mInfo.month1 === 10)) {
        hmrcCash =
          monthlyRollups[m - 3].hmrcPayable +
          monthlyRollups[m - 2].hmrcPayable +
          monthlyRollups[m - 1].hmrcPayable;
      }
    }

    const pensionOverride = getSummaryOverride_(m, mInfo.ym, "pensionCash");
    const pensionCash =
      pensionOverride !== null
        ? pensionOverride
        : m === 0
          ? 0
          : monthlyRollups[m - 1].totals.ee_pension + monthlyRollups[m - 1].totals.er_pension; // R75

    const totalSalariesCash = netPayCash + hmrcCash + pensionCash; // R77

    monthlyRollups.push({
      monthIndex: m,
      fyIndex: mInfo.fyIndex,
      monthInFy: mInfo.monthInFy,
      ym: mInfo.ym,
      month1: mInfo.month1,
      ukTaxYearCode: mInfo.ukTaxYearCode,
      totals,
      deliveryTotals,
      nonDeliveryTotals,
      actualTotals,
      actualDeliveryTotals,
      actualNonDeliveryTotals,
      grossStaffCost, // R60
      deliveryGrossStaffCost, // O60
      nonDeliveryGrossStaffCost, // Q60
      netDeliveryStaffCost, // R62
      netNonDeliveryStaffCost, // R63
      eaAnnualReset, // R65
      eaAvailable, // R66
      eaClaimed, // R67
      eaClaimedModelled,
      eaClaimedIsActual,
      eaActualSource,
      erNicPayable, // R68
      eaRemaining, // R69
      statutoryRecoveryModelled,
      statutoryRecoveryClaimed,
      statutoryRecoveryIsActual,
      statutoryRecoveryActualSource,
      deliveryStatutoryRecovery,
      nonDeliveryStatutoryRecovery,
      empCommGrossStaffCost,
      empCommDeliveryGrossStaffCost,
      empCommNonDeliveryGrossStaffCost,
      empCommNetDeliveryStaffCost,
      empCommNetNonDeliveryStaffCost,
      hmrcPayableBeforeRecovery,
      hmrcPayable, // R71
      netPayCash, // R73
      hmrcCash, // R74
      pensionCash, // R75
      totalSalariesCash, // R77
    });
  }

  return { monthlyRollups, employeeBreakdowns };
}
