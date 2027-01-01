/**
 * ============================================================================
 * PULSE PHASE 9A-2: PURE RELATIONAL BUDGET, NB-TO-FIND & OUTGOINGS ENGINE
 * ============================================================================
 * Replicates 100% verbatim Excel / Google Sheets logic for:
 *   - `Budget` (`computeBudgetModel`) including salary NIC/pension cost rules,
 *     Making up CoS (`R142`), and Profit Share (`R257..R260`) circular solver
 *   - `NBtoFind` (`computeNbToFind`) manual targets, total/budget targets & DC%
 *   - `Outgoings` (`computeOutgoingsRollups`) including:
 *       * `R6/R7/R8/R9` Salaries & Direct-Costs-as-Contractors integration
 *       * `R111..R114` & `R233..R237` Making up CoS <-> Profit Share fixed-point solver
 *       * `R116/R245` Confirmed-only Making up CoS closed-form calculation
 *       * `R118..R123` Dividends, Total Delivery & Non-Delivery Staff Costs
 *       * `R225..R228` Recharged Expenses Forecast/Recovery & Other Expenses totals
 *       * `R242/R243/R246/R247` Contractors Cashflow (Cell Values & Metadata Notes)
 *       * `R250` Other Expenses Cashflow (Case-sensitive Depreciation exclusion)
 *       * `R273/R293` Non-operating income & expenses
 *
 * Strictly zero 2D grid reads, zero Google Sheets API calls.
 * ============================================================================
 */

import { isWave9FormulaV2Active } from "./wave9FormulaVersion.js";
import { isWave10DirectCostsV2Active, resolveDirectCostsSettings } from "./wave10DirectCostsVersion.js";
import { resolveBudgetDirectCostsMonth, resolveNbToFindDualPcts } from "./directCostsV2Helpers.js";
import { toPositiveRowNum } from "../../utils/rowNumHelpers.js";
import { parseDateToExcelSerial, computeContractorCashScheduleFromEntries } from "./jobVectors.js";
import { evaluateSemanticFormula } from "../semanticFormulaService.js";
import { parseAccountingFloat } from "../../utils/helpers.js";
import {
  isEmployeeCommissionOutgoingRow,
  isSystemManagedCommissionOutgoingRow,
} from "../../utils/outgoingFyVisibilityHelpers.js";
import {
  extractOutgoingCashSchedule,
  resolveOutgoingMonthlyCashAndVatVectors,
} from "../../utils/outgoingsCashScheduleHelpers.js";
import {
  DEFAULT_SALARY_PARITY_MIN_FY_START_YM,
  buildMonthMetaFromSerial,
  buildMonthMetaFromYm,
  computeBudgetCommissionMonth,
  computeEmployerMonthlyCost,
  computeEmployerPayrollComponents,
  decomposeEmployerCostOverride,
  filterSalaryIncreaseRulesForFy,
  isBudgetPerFyEnabled,
  isBudgetSalaryParityFy,
  isBudgetSalaryTemplateFormula,
  isEmployeeActiveInMonthSerial,
  isSystemBudgetCommissionExpenseItem,
  normalizeAssumedDirectCostsByFy,
  normalizeBudgetCommissionsByFy,
  normalizeBudgetLocksByFy,
  normalizeBudgetPlannedBonuses,
  prorateMonthlySalary,
  resolveAssumedDirectCostPctForMonth,
  resolveBudgetSalaryFields,
  resolveEffectiveSalaryForMonth,
  resolveMakingUpCosPctForFy,
  resolvePayrollTaxTableForMonth,
  resolvePlannedBonusesForEmployeeMonth,
  ukTaxYearCodeForYm,
} from "../../utils/budgetCalcHelper.js";
import { stepEmploymentAllowanceMonth } from "../../utils/payrollCalcCore.js";
import { computeEmployeeAdjustmentForMonth } from "../../utils/salaryAdjustmentCore.js";
import {
  normalizeEmployeeTerms,
  resolveEmployeeMonthlyTermComputation,
  computeDirectorCumulativeNicForMonth,
  normalizeNiMethod,
} from "../../utils/employeeTermsEngine.js";
import {
  ISO_YM_RE,
  PROTOTYPE_KEYS as TARGET_PROTOTYPE_KEYS,
  normalizeTargetsConfig,
  resolveFyStartYmForMonth,
  resolveFyUseBudgetMode,
} from "../../utils/clientTargetsHelper.js";
import {
  computeMultiYearBelowOperatingProfit,
  normalizeBudgetNonOperatingByFy,
  normalizeCorpTaxConfig,
} from "../../utils/corpTaxCalcHelper.js";

if (typeof window !== "undefined") {
  throw new Error("calcEngine/outgoingsCalc.js is server-only and must not be imported in client code.");
}

const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export const MONTHLY_36_BAND_COLS = Object.freeze([
  6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17,
  21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32,
  36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47,
]);

export function colIdxForMonth36(m) {
  if (m < 0 || m >= 36) return -1;
  return m < 12 ? 6 + m : m < 24 ? 21 + (m - 12) : 36 + (m - 24);
}

export function zerosN(totalMonths = 36) {
  return new Array(Math.max(0, Number(totalMonths) || 0)).fill(0);
}

export function blanksN(totalMonths = 36) {
  return new Array(Math.max(0, Number(totalMonths) || 0)).fill("");
}

export function zeros36() {
  return zerosN(36);
}

export function blanks36() {
  return blanksN(36);
}

export function toNumOrZero(val) {
  const n = parseAccountingFloat(val, { stripPercent: true, strict: true });
  return n !== null ? n : 0;
}

function isBlankCell_(v) {
  return v === null || v === undefined || String(v).trim() === "";
}

function isYes_(v) {
  return String(v ?? "").trim().toLowerCase() === "yes";
}

function isNo_(v) {
  return String(v ?? "").trim().toLowerCase() === "no";
}

export function sumRange36(arr, start = 0, end = 36) {
  let s = 0;
  for (let i = start; i < end; i++) s += toNumOrZero(arr[i]);
  return s;
}

export function fySums36(arr, isBlankFy = false) {
  if (isBlankFy) return ["", "", ""];
  return [
    sumRange36(arr, 0, 12),
    sumRange36(arr, 12, 24),
    sumRange36(arr, 24, 36),
  ];
}

export function fySumsN(arr, isBlankFy = false, fyCount = 3) {
  const count = Math.max(3, Number(fyCount) || 3);
  if (isBlankFy) return new Array(count).fill("");
  const out = [];
  for (let fy = 0; fy < count; fy++) {
    out.push(sumRange36(arr, fy * 12, Math.min((fy + 1) * 12, arr.length)));
  }
  return out;
}

export function calcSignedMargin(num, denom, emptyOnError = false) {
  if (!Number.isFinite(num) || !Number.isFinite(denom) || denom === 0) {
    return emptyOnError ? "" : 0;
  }
  const raw = num / denom;
  if (!Number.isFinite(raw)) return emptyOnError ? "" : 0;
  return denom < 0 && num < 0 ? -raw : raw;
}

/**
 * Pure recursive-descent evaluator for simple numeric arithmetic formulas such as
 * `=3300/12`, `=588/1.2`, `=(48000/12)+500`, `=257577.48-50446.72`, `=-12199.55`.
 * Returns `null` for any non-arithmetic token, cell/sheet reference, or malformed input.
 */
export function evalSafeArithmeticFormula_(expr) {
  if (typeof expr !== "string") return null;
  const trimmed = expr.trim();
  if (!trimmed.startsWith("=")) return null;
  const body = trimmed.slice(1).trim();
  if (!body || body.length > 512) return null;
  // Reject any characters outside digits, decimal point, whitespace, parentheses, and + - * /
  if (!/^[0-9.\s+\-*/()eE]+$/.test(body)) return null;
  // Disallow bare `e` / `E` identifiers unless part of valid scientific notation like 1e-5
  let pos = 0;

  function skipWs() {
    while (pos < body.length && /\s/.test(body[pos])) pos++;
  }

  function parseExpr() {
    let val = parseTerm();
    if (val === null) return null;
    for (;;) {
      skipWs();
      const ch = body[pos];
      if (ch === "+" || ch === "-") {
        pos++;
        const rhs = parseTerm();
        if (rhs === null) return null;
        val = ch === "+" ? val + rhs : val - rhs;
      } else {
        break;
      }
    }
    return val;
  }

  function parseTerm() {
    let val = parseUnary();
    if (val === null) return null;
    for (;;) {
      skipWs();
      const ch = body[pos];
      if (ch === "*" || ch === "/") {
        pos++;
        const rhs = parseUnary();
        if (rhs === null) return null;
        if (ch === "/") {
          if (rhs === 0) return null;
          val = val / rhs;
        } else {
          val = val * rhs;
        }
      } else {
        break;
      }
    }
    return val;
  }

  function parseUnary() {
    skipWs();
    const ch = body[pos];
    if (ch === "+" || ch === "-") {
      pos++;
      const inner = parseUnary();
      if (inner === null) return null;
      return ch === "-" ? -inner : inner;
    }
    return parsePrimary();
  }

  function parsePrimary() {
    skipWs();
    if (body[pos] === "(") {
      pos++;
      const inner = parseExpr();
      if (inner === null) return null;
      skipWs();
      if (body[pos] !== ")") return null;
      pos++;
      return inner;
    }
    const rest = body.slice(pos);
    const m = rest.match(/^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/);
    if (!m) return null;
    pos += m[0].length;
    const n = Number(m[0]);
    return Number.isFinite(n) ? n : null;
  }

  const result = parseExpr();
  skipWs();
  if (result === null || pos !== body.length || !Number.isFinite(result)) return null;
  return result;
}

function getMapValSafe_(obj, key) {
  if (!obj || typeof obj !== "object") return undefined;
  const k = String(key);
  if (PROTOTYPE_KEYS.has(k)) return undefined;
  return Object.prototype.hasOwnProperty.call(obj, k) ? obj[k] : undefined;
}

/**
 * Resolves a single monthly cell value + blank indicator from a relational line row
 * (`pulse_outgoing_items` or `pulse_budget_items`). Prefers exact arithmetic formula
 * evaluation (`field_formulas` / `custom_formulas`) over rounded SQL scalars so
 * repeating fractions (`=3300/12`, `=588/1.2`, `=2*300*4.2`) keep full IEEE-754 precision.
 */
function resolveSemanticTokensInExpr_(formulaStr, item, ym, { semanticCtx, visited }) {
  if (!semanticCtx || !/@\{[^}]+\}/.test(formulaStr)) return formulaStr;
  return formulaStr.replace(/@\{([A-Za-z0-9_.:-]+)\}/g, (full, token) => {
    const parts = String(token).split(":");
    const head = parts[0] || "";
    const arg = parts.slice(1).join(":");
    if (head === "keyinfo" || head.startsWith("keyinfo.")) {
      const kField = head.startsWith("keyinfo.") ? head.slice("keyinfo.".length) : arg;
      if (kField && !PROTOTYPE_KEYS.has(kField)) {
        const kv = semanticCtx.tenantKeyInfo?.[kField];
        if (kv !== undefined && kv !== null && kv !== "") {
          const kn = Number(String(kv).replace(/[£$€%,\s]/g, ""));
          return Number.isFinite(kn) ? String(kn) : "0";
        }
      }
      return "0";
    }
    let targetItem = null;
    let targetYm = arg || ym;
    if (head === "self") {
      targetItem = item;
    } else if (head.startsWith("outgoings.item.") || head.startsWith("budget.item.")) {
      const targetUuid = head.replace(/^(?:outgoings|budget)\.item\./, "");
      targetItem = semanticCtx.itemsById?.get(targetUuid) || null;
    }
    if (!targetItem || !targetYm) return "0";
    const mIdx = semanticCtx.monthIdxByYm?.get(targetYm);
    if (!Number.isInteger(mIdx)) {
      const rawDirect =
        getMapValSafe_(targetItem.monthly_ym_amounts ?? targetItem.monthly_ym_values, targetYm);
      const nDirect = Number(String(rawDirect ?? "").replace(/[£$€,\s]/g, ""));
      return Number.isFinite(nDirect) ? String(nDirect) : "0";
    }
    const visitKey = `${targetItem.id || targetItem.sheet_row_num || "self"}:${targetYm}`;
    if (visited.has(visitKey) || visited.size >= 16) return "0";
    visited.add(visitKey);
    const resolved = resolveMonthlyLineCell_(targetItem, mIdx, targetYm, {
      semanticCtx,
      visited,
      windowOffsetMonths: semanticCtx.windowOffsetMonths || 0,
    });
    return String(Number.isFinite(resolved.value) ? resolved.value : 0);
  });
}

function resolveMonthlyLineCell_(item, m, ym, { preferYm = true, semanticCtx = null, visited = null, windowOffsetMonths = 0 } = {}) {
  const bm = m - (Number(windowOffsetMonths) || 0);
  const colIdx = bm >= 0 && bm < 36 ? colIdxForMonth36(bm) : -1;
  const colStr = colIdx >= 0 ? String(colIdx) : "";
  const fYm = ym ? (getMapValSafe_(item?.field_formulas, ym) ?? getMapValSafe_(item?.field_formulas, `ym:${ym}`)) : undefined;
  const fCol = colStr ? getMapValSafe_(item?.custom_formulas, colStr) : undefined;
  const fCandidate = typeof fYm === "string" && fYm.startsWith("=") ? fYm : typeof fCol === "string" && fCol.startsWith("=") ? fCol : null;

  const ymMap = preferYm ? (item?.monthly_ym_amounts ?? item?.monthly_ym_values) : null;
  const colMap = item?.monthly_amounts ?? item?.monthly_values;
  let raw = ym ? getMapValSafe_(ymMap, ym) : undefined;
  if (raw === undefined && colStr) raw = getMapValSafe_(colMap, colStr);

  const evalCandidate = (expr) => {
    if (!expr || typeof expr !== "string" || !expr.startsWith("=")) return null;
    const expanded = semanticCtx && /@\{[^}]+\}/.test(expr)
      ? resolveSemanticTokensInExpr_(expr, item, ym, {
          semanticCtx,
          visited: visited || new Set([`${item?.id || item?.sheet_row_num || "self"}:${ym}`]),
        })
      : expr;
    return evalSafeArithmeticFormula_(expanded);
  };

  if (fCandidate) {
    const ev = evalCandidate(fCandidate);
    if (ev !== null) {
      return { value: ev, isBlank: false, raw: fCandidate };
    }
  }

  if (isBlankCell_(raw)) {
    return { value: 0, isBlank: true, raw: "" };
  }
  if (typeof raw === "number") {
    return { value: Number.isFinite(raw) ? raw : 0, isBlank: false, raw };
  }
  const s = String(raw).trim();
  if (s.startsWith("=")) {
    const ev = evalCandidate(s);
    if (ev !== null) return { value: ev, isBlank: false, raw: s };
  }
  const n = Number(s.replace(/[£$€,\s]/g, ""));
  if (Number.isFinite(n)) return { value: n, isBlank: false, raw };
  return { value: 0, isBlank: false, raw };
}

// ============================================================================
// 1. BUDGET ENGINE (`Budget` tab, verbatim R1..R320)
// ============================================================================

function getLatestPayrollTaxTable_(payrollTaxTables) {
  if (!payrollTaxTables || typeof payrollTaxTables !== "object") {
    return { erNicThresholdMonthly: 417, erNicRate: 0.15, pensionLowerMonthly: 520, pensionUpperMonthly: 4189, erPensionRate: 0.03 };
  }
  const keys = Object.keys(payrollTaxTables).filter((k) => !PROTOTYPE_KEYS.has(k)).sort();
  if (keys.length === 0) {
    return { erNicThresholdMonthly: 417, erNicRate: 0.15, pensionLowerMonthly: 520, pensionUpperMonthly: 4189, erPensionRate: 0.03 };
  }
  const tbl = payrollTaxTables[keys[0]] || {};
  return {
    erNicThresholdMonthly: toNumOrZero(tbl.erNicSecondaryThreshold ?? tbl.erNicThresholdMonthly ?? tbl.B83 ?? 417),
    erNicRate: toNumOrZero(tbl.erNicRateAboveSt ?? tbl.erNicRate ?? tbl.C84 ?? 0.15),
    pensionLowerMonthly: toNumOrZero(tbl.pensionMinThreshold ?? tbl.pensionLowerMonthly ?? tbl.B90 ?? 520),
    pensionUpperMonthly: toNumOrZero(tbl.pensionMaxThreshold ?? tbl.pensionUpperMonthly ?? tbl.B91 ?? 4189),
    erPensionRate: toNumOrZero(tbl.pensionErRate ?? tbl.erPensionRate ?? tbl.C93 ?? 0.03),
  };
}

/**
 * Evaluates the `Budget` model across all 36 FY months (`m = 0..35`), FY totals (`0..2`),
 * and 12 quarterly summaries (`4 per FY`).
 */
export function computeBudgetModel({
  budgetItems = [],
  tenantKeyInfo = /** @type {Record<string, any>} */ ({}),
  fyCalendar = undefined,
  windowOffsetMonths = 0,
  salaryIncreaseRules = [],
  employeeAdjustments = [],
  perFyListsEnabled = false,
  salaryParityMinFyStartYm = DEFAULT_SALARY_PARITY_MIN_FY_START_YM,
  salaryParityByFy = null,
  assumedDirectCostsByFy = null,
  commissionsAssumptionsByFy = null,
  plannedBonuses = [],
  nonOperatingByFy = null,
  corpTaxConfig = null,
  budgetLocksByFy = null,
} = {}) {
  const normAssumedDcByFy = normalizeAssumedDirectCostsByFy(assumedDirectCostsByFy);
  const v91 = isWave9FormulaV2Active(tenantKeyInfo);
  const normCommByFy = normalizeBudgetCommissionsByFy(commissionsAssumptionsByFy);
  const normPlannedBonuses = normalizeBudgetPlannedBonuses(plannedBonuses);
  const normNonOpByFy = normalizeBudgetNonOperatingByFy(nonOperatingByFy);
  const normLocksByFy = normalizeBudgetLocksByFy(budgetLocksByFy);
  const baseCorpTaxCfg = normalizeCorpTaxConfig(corpTaxConfig ?? tenantKeyInfo?.key_info_extra?.corpTaxConfig);
  const effectiveCorpTaxCfg = {
    ...baseCorpTaxCfg,
    byFy: { ...(baseCorpTaxCfg?.byFy || {}) },
  };
  for (const [lockFyYm, lockEntry] of Object.entries(normLocksByFy)) {
    if (lockEntry?.locked && lockEntry?.frozenConfig?.corpTaxFyConfig && !PROTOTYPE_KEYS.has(lockFyYm)) {
      effectiveCorpTaxCfg.byFy[lockFyYm] = {
        ...lockEntry.frozenConfig.corpTaxFyConfig,
      };
    }
  }
  const round2_ = (v) => Math.round((Number(v) || 0) * 100) / 100;
  const hasAnyNonZero_ = (arr) => Array.isArray(arr) && arr.some((v) => Math.abs(Number(v) || 0) >= 0.005);
  const months = fyCalendar?.months || [];
  const totalMonths = months.length || 36;
  const fyCount = Math.max(3, Math.ceil(totalMonths / 12));
  const perFy = perFyListsEnabled === true || isBudgetPerFyEnabled(budgetItems);
  const fyStartYmByFyIdx = Array.from({ length: fyCount }, (_, fy) => String(months[fy * 12]?.ym || "").trim());
  const isIncome = String(tenantKeyInfo.revenue_or_income_mode || "Revenue").trim().toLowerCase() === "income";
  const isContrDC = String(tenantKeyInfo.direct_costs_mode || "Contractors").trim().toLowerCase() === "contractors";
  const v10Bud = isWave10DirectCostsV2Active(tenantKeyInfo);
  const useGpNo = isNo_(tenantKeyInfo.use_gross_profit_method);
  const profitSharePct = toNumOrZero(tenantKeyInfo.profit_share_pct);
  const profitShareNone = String(tenantKeyInfo.profit_share_accrual || "None").trim().toLowerCase() === "none";
  const taxTbl = getLatestPayrollTaxTable_(tenantKeyInfo.payroll_tax_tables);
  const eaEligible = isYes_(tenantKeyInfo.employment_allowance_eligible);
  const eaAmount = toNumOrZero(tenantKeyInfo.employment_allowance_amount);
  const rawEaOpeningCandidate =
    tenantKeyInfo?.key_info_extra?.employmentAllowanceOpeningBalance !== null &&
    tenantKeyInfo?.key_info_extra?.employmentAllowanceOpeningBalance !== undefined &&
    tenantKeyInfo?.key_info_extra?.employmentAllowanceOpeningBalance !== ""
      ? tenantKeyInfo.key_info_extra.employmentAllowanceOpeningBalance
      : tenantKeyInfo?.employment_allowance_opening_balance;
  const salaryParityByFyMap = {};
  for (const fyYm of fyStartYmByFyIdx) {
    if (fyYm) {
      salaryParityByFyMap[fyYm] = isBudgetSalaryParityFy(fyYm, {
        minFyStartYm: salaryParityMinFyStartYm,
        parityByFy: salaryParityByFy,
      });
    }
  }

  const itemsByRowNum = new Map();
  const budgetItemsById = new Map();
  const monthIdxByYm = new Map();
  for (let mi = 0; mi < months.length; mi++) {
    if (months[mi]?.ym) monthIdxByYm.set(months[mi].ym, mi);
  }
  for (const it of budgetItems || []) {
    if (!it) continue;
    if (it.id) budgetItemsById.set(it.id, it);
    const rn = Number(it.sheet_row_num);
    if (Number.isInteger(rn) && rn > 0) {
      const hasFyTag = /^\d{4}-\d{2}$/.test(String(it.fy_start_ym || "").trim());
      if (!itemsByRowNum.has(rn) || !hasFyTag) {
        itemsByRowNum.set(rn, it);
      }
    }
  }
  const budgetSemanticCtx = { itemsById: budgetItemsById, monthIdxByYm, tenantKeyInfo, windowOffsetMonths };
  const itemMatchesFy_ = (it, curFyStartYm) => {
    if (!perFy) return true;
    const tag = String(it?.fy_start_ym || "").trim();
    if (tag) return tag === curFyStartYm;
    return perFyListsEnabled === true ? false : true;
  };

  // Group salary, contractor, dividend, expense rows
  const revRows = [5, 6, 7, 8, 9];
  const dcRows = [13, 14, 15, 16, 17];
  const incManualRows = [24, 25];
  const salaryItems = (budgetItems || []).filter((r) => r && ((Number(r.sheet_row_num) >= 58 && Number(r.sheet_row_num) <= 112) || r.section === "salary" || r.section === "salaries"));
  const divItems = (budgetItems || []).filter((r) => {
    if (!r) return false;
    const rn = Number(r.sheet_row_num);
    const sec = String(r.section || "").trim().toLowerCase();
    if (rn === 118 || rn === 120 || rn === 121 || rn === 122) return false;
    return rn === 119 || sec === "dividend" || sec === "dividends";
  });
  const divItem = itemsByRowNum.get(119) || divItems[0] || null;
  const contr126to141 = (budgetItems || []).filter((r) => r && (r.section === "contractor" || r.section === "contractors" || (Number(r.sheet_row_num) >= 126 && Number(r.sheet_row_num) <= 141)));
  const makingUpItem142 = itemsByRowNum.get(142) || (budgetItems || []).find((r) => r && r.section === "making_up_cos") || null;
  const contrItem143 = itemsByRowNum.get(143) || null;
  const expenseItems = (budgetItems || []).filter(
    (r) =>
      r &&
      !isSystemBudgetCommissionExpenseItem(r) &&
      ((Number(r.sheet_row_num) >= 149 && Number(r.sheet_row_num) <= 251) || r.section === "expense" || r.section === "expenses")
  );
  const isPinnedSheetRow_ = (r) => {
    if (r?.sheet_row_num === null || r?.sheet_row_num === undefined) return false;
    if (typeof r.sheet_row_num === "string" && r.sheet_row_num.trim() === "") return false;
    const rn = Number(r.sheet_row_num);
    return Number.isInteger(rn) && rn > 0;
  };
  const unpinnedRevItems = (budgetItems || []).filter((r) => {
    if (!r || isPinnedSheetRow_(r)) return false;
    return r.section === "revenue" || r.section === "revenue_retainer" || r.section === "revenue_project";
  });
  const unpinnedDcItems = (budgetItems || []).filter((r) => {
    if (!r || isPinnedSheetRow_(r)) return false;
    return r.section === "direct_cost" || r.section === "direct_costs";
  });
  const unpinnedIncItems = (budgetItems || []).filter((r) => {
    if (!r || isPinnedSheetRow_(r)) return false;
    return r.section === "income" || r.section === "manual_income";
  });

  const del142 = toNumOrZero(makingUpItem142?.delivery_pct ?? 1);
  const del143 = toNumOrZero(contrItem143?.delivery_pct ?? 1);
  const del119 = toNumOrZero(divItem?.delivery_pct ?? 0.5);

  const rows = {
    R5: zerosN(totalMonths), R6: zerosN(totalMonths), R7: zerosN(totalMonths), R8: zerosN(totalMonths), R9: zerosN(totalMonths), R10: zerosN(totalMonths),
    R13: zerosN(totalMonths), R14: zerosN(totalMonths), R15: zerosN(totalMonths), R16: zerosN(totalMonths), R17: zerosN(totalMonths), R18: zerosN(totalMonths),
    R18_contractor: zerosN(totalMonths), R18_passthrough: zerosN(totalMonths),
    R21: blanksN(totalMonths), R22: blanksN(totalMonths), R23: blanksN(totalMonths), R24: blanksN(totalMonths), R25: blanksN(totalMonths), R26: zerosN(totalMonths),
    R29: blanksN(totalMonths), R30: blanksN(totalMonths), R31: blanksN(totalMonths), R33: blanksN(totalMonths), R35: blanksN(totalMonths), R37: blanksN(totalMonths),
    R40: zerosN(totalMonths), R41: zerosN(totalMonths), R43: zerosN(totalMonths), R45: blanksN(totalMonths), R47: zerosN(totalMonths), R49: blanksN(totalMonths),
    R113: zerosN(totalMonths), R114: blanksN(totalMonths), R115: blanksN(totalMonths), R119: zerosN(totalMonths), R121: zerosN(totalMonths), R122: blanksN(totalMonths),
    R142: zerosN(totalMonths), R144: zerosN(totalMonths), R145: blanksN(totalMonths),
    R252: zerosN(totalMonths), R253: blanksN(totalMonths),
    R257: zerosN(totalMonths), R258: blanksN(totalMonths), R259: zerosN(totalMonths), R260: zerosN(totalMonths),
  };

  const contr126Set = new Set(contr126to141);
  const salaryEntries = salaryItems.map((item) => ({ item, months: zerosN(totalMonths) }));
  const dividendEntries = divItems.map((item) => ({ item, months: zerosN(totalMonths) }));
  const contractorEntries = contr126to141.map((item) => ({ item, months: zerosN(totalMonths) }));
  const hasSeparateContr143 = Boolean(contrItem143 && !contr126Set.has(contrItem143));
  const contr143Entry = hasSeparateContr143 ? { item: contrItem143, months: zerosN(totalMonths) } : null;
  if (contr143Entry) contractorEntries.push(contr143Entry);
  const expenseEntries = expenseItems.map((item) => ({ item, months: zerosN(totalMonths) }));

  const salaryItemMonthlyByRow = new Map();
  const salaryItemMonthlyById = new Map();
  const salaryItemCostPmByRow = new Map();
  const salaryItemCostPmById = new Map();
  const salaryItemCostPmByFyAndRow = new Map();
  const salaryRuleAppliedCells = [];
  const employmentAllowanceSchedule = [];
  const eaDelArr = zerosN(totalMonths);
  const eaNonDelArr = zerosN(totalMonths);
  const statutoryRecoveryByMonth = zerosN(totalMonths);
  const deliveryStatutoryRecoveryByMonth = zerosN(totalMonths);
  const nonDeliveryStatutoryRecoveryByMonth = zerosN(totalMonths);
  const budgetCommissionsByMonth = new Array(totalMonths).fill(null);
  const budgetCommEmpMonths = zerosN(totalMonths);
  const budgetCommExtMonths = zerosN(totalMonths);
  const budgetCommDelMonths = zerosN(totalMonths);
  const budgetCommNonDelMonths = zerosN(totalMonths);
  let prevEaRemaining = 0;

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
  const normBudgetEmpName_ = (s) => String(s || "").trim().toLowerCase().replace(/\s+/g, " ");
  const budgetNameByItemId = new Map();
  const budgetNameByFyRow = new Map();
  for (const b of salaryItems) {
    const bName = normBudgetEmpName_(b?.name);
    if (!bName) continue;
    if (b?.id) budgetNameByItemId.set(String(b.id), bName);
    const bRn = toPositiveRowNum(b?.sheet_row_num);
    if (bRn !== null) {
      const bFy = String(b?.fy_start_ym || "").trim();
      if (bFy) budgetNameByFyRow.set(`${bFy}::${bRn}`, bName);
      if (!budgetNameByFyRow.has(`::${bRn}`)) budgetNameByFyRow.set(`::${bRn}`, bName);
    }
  }

  const budAdjByItemId = new Map();
  const budAdjByFyRow = new Map();
  const budAdjByNormName = new Map();
  for (const adj of employeeAdjustments || []) {
    if (!adj || adj.enabled === false) continue;
    if (String(adj.scope || "").toLowerCase() !== "budget") continue;
    const adjRn = toPositiveRowNum(adj.sheet_row_num);
    if (adj.budget_item_id) {
      const k = String(adj.budget_item_id);
      if (!budAdjByItemId.has(k)) budAdjByItemId.set(k, []);
      budAdjByItemId.get(k).push(adj);
    } else if (adjRn !== null) {
      const fk = `${String(adj.fy_start_ym || "").trim()}::${adjRn}`;
      if (!budAdjByFyRow.has(fk)) budAdjByFyRow.set(fk, []);
      budAdjByFyRow.get(fk).push(adj);
    }
    const adjNormName =
      (adj.employee_name && normBudgetEmpName_(adj.employee_name)) ||
      (adj.budget_item_id && budgetNameByItemId.get(String(adj.budget_item_id))) ||
      (adjRn !== null
        ? budgetNameByFyRow.get(`${String(adj.fy_start_ym || "").trim()}::${adjRn}`) ||
          budgetNameByFyRow.get(`::${adjRn}`)
        : "") ||
      "";
    if (adjNormName) {
      if (!budAdjByNormName.has(adjNormName)) budAdjByNormName.set(adjNormName, []);
      budAdjByNormName.get(adjNormName).push(adj);
    }
  }

  const budEmpTermsByKey = new Map();
  const budDirNicStateByKey = new Map();
  for (const sItem of salaryItems) {
    const rawT = sItem?.raw_scalars?._employeeTerms;
    const rawNi = sItem?.raw_scalars?._niCalculationMethod;
    if ((Array.isArray(rawT) && rawT.length > 0) || (rawNi && rawNi !== "standard")) {
      const k = String(sItem?.id || sItem?.sheet_row_num || sItem?.name || "");
      const empLike = {
        id: sItem?.id || null,
        fte_salary: resolveBudgetSalaryFields(sItem).fteSalary,
        fte: resolveBudgetSalaryFields(sItem).fte,
        delivery_pct: toNumOrZero(sItem?.delivery_pct),
        start_date: sItem?.start_date,
        end_date: sItem?.end_date,
        role_title: sItem?.name || "",
        pension_pct: resolveBudgetSalaryFields(sItem).hasPension ? "Yes" : "No",
        student_loan_plan: "No",
        ni_calculation_method: normalizeNiMethod(rawNi || "standard"),
        director_appointed_date: sItem?.raw_scalars?._directorAppointedDate || "",
      };
      budEmpTermsByKey.set(k, { empLike, terms: normalizeEmployeeTerms(empLike, Array.isArray(rawT) ? rawT : []) });
    }
  }

  for (const sItem of salaryItems) {
    const rn = Number(sItem?.sheet_row_num);
    const eqSal = toNumOrZero(sItem?.equiv_salary);
    const itemFyYm = String(sItem?.fy_start_ym || "").trim();
    const resolvedItemFyYm = itemFyYm || fyStartYmByFyIdx[0] || "";
    const isItemParity = isBudgetSalaryParityFy(resolvedItemFyYm, {
      minFyStartYm: salaryParityMinFyStartYm,
      parityByFy: salaryParityByFy,
    });
    let baseCostPm = 0;
    if (isItemParity) {
      const { fteSalary, fte, equivSalary, hasPension } = resolveBudgetSalaryFields(sItem);
      const fyIdx = Math.max(0, fyStartYmByFyIdx.indexOf(resolvedItemFyYm));
      const fyTaxCode =
        months[fyIdx * 12]?.ukTaxYearCode || ukTaxYearCodeForYm(resolvedItemFyYm);
      const fyTaxTbl = resolvePayrollTaxTableForMonth(tenantKeyInfo.payroll_tax_tables, fyTaxCode);
      baseCostPm =
        fteSalary !== 0 || equivSalary !== 0
          ? computeEmployerMonthlyCost(fteSalary * fte, /** @type {any} */ (fyTaxTbl), { hasPension })
          : 0;
    } else {
      baseCostPm = eqSal !== 0 ? computeEmployerMonthlyCost(eqSal, /** @type {any} */ (taxTbl)) : 0;
    }
    if (Number.isInteger(rn) && rn >= 58 && rn <= 112) {
      if (!salaryItemMonthlyByRow.has(rn)) {
        salaryItemMonthlyByRow.set(rn, blanksN(totalMonths));
      }
      if (!perFy || !itemFyYm || itemFyYm === fyStartYmByFyIdx[0]) {
        salaryItemCostPmByRow.set(rn, baseCostPm);
      }
      if (itemFyYm) {
        salaryItemCostPmByFyAndRow.set(`${itemFyYm}:${rn}`, baseCostPm);
      }
    }
    if (sItem?.id) {
      salaryItemMonthlyById.set(sItem.id, blanksN(totalMonths));
      salaryItemCostPmById.set(sItem.id, baseCostPm);
    }
  }

  for (let m = 0; m < totalMonths; m++) {
    const mInfo = months[m];
    if (!mInfo) continue;
    const ym = mInfo.ym;
    const mStart = mInfo.startSerial;
    const metaFallback = buildMonthMetaFromYm(ym) || buildMonthMetaFromSerial(mStart);
    const mEnd = mInfo.endSerial ?? metaFallback?.endSerial ?? mStart;
    const mDays = mInfo.daysInMonth ?? metaFallback?.daysInMonth ?? 30;
    const mMonth1 = mInfo.month1 ?? metaFallback?.month1 ?? 1;
    const mUkTaxCode = mInfo.ukTaxYearCode || metaFallback?.ukTaxYearCode || ukTaxYearCodeForYm(ym);
    const curFyIdx = Math.floor(m / 12);
    const curFyStartYm = fyStartYmByFyIdx[curFyIdx] || "";
    const fyFrozen =
      curFyStartYm && !PROTOTYPE_KEYS.has(curFyStartYm) && normLocksByFy[curFyStartYm]?.locked
        ? normLocksByFy[curFyStartYm]?.frozenConfig || null
        : null;
    const fyTaxTables = fyFrozen?.payrollTaxTables || tenantKeyInfo.payroll_tax_tables;
    const fyLegacyTaxTbl = getLatestPayrollTaxTable_(fyTaxTables);
    const fyEaEligible =
      typeof fyFrozen?.eaEligible === "boolean" ? fyFrozen.eaEligible : eaEligible;
    const fyEaAmount = Number.isFinite(Number(fyFrozen?.eaAmount))
      ? Number(fyFrozen.eaAmount)
      : eaAmount;
    const fyEaOpeningCandidate =
      fyFrozen && Object.prototype.hasOwnProperty.call(fyFrozen, "eaOpeningBalance")
        ? fyFrozen.eaOpeningBalance
        : rawEaOpeningCandidate;
    const fySerEligible =
      typeof fyFrozen?.smallEmployersReliefEligible === "boolean"
        ? fyFrozen.smallEmployersReliefEligible
        : smallEmployersReliefEligible;
    const fyDefaultMatPolicy = fyFrozen?.defaultMaternityPolicy || defaultMaternityPolicy;
    const fyProfitSharePct = Number.isFinite(Number(fyFrozen?.profitSharePct))
      ? Number(fyFrozen.profitSharePct)
      : profitSharePct;
    const fyProfitShareNone =
      typeof fyFrozen?.profitShareNone === "boolean"
        ? fyFrozen.profitShareNone
        : profitShareNone;
    const hasFrozenDivDel = Number.isFinite(Number(fyFrozen?.dividendDeliveryPct));
    const frozenDivDel = hasFrozenDivDel
      ? Math.max(0, Math.min(1, Number(fyFrozen.dividendDeliveryPct)))
      : null;
    const fyDel119 = hasFrozenDivDel ? frozenDivDel : del119;
    const fyDel142 = Number.isFinite(Number(fyFrozen?.makingUpCosDeliveryPct))
      ? Math.max(0, Math.min(1, Number(fyFrozen.makingUpCosDeliveryPct)))
      : del142;
    const fyRules = filterSalaryIncreaseRulesForFy(salaryIncreaseRules, curFyStartYm, perFy);
    const isParityMonth = isBudgetSalaryParityFy(curFyStartYm, {
      minFyStartYm: salaryParityMinFyStartYm,
      parityByFy: salaryParityByFy,
    });
    const mTaxTbl = isParityMonth
      ? resolvePayrollTaxTableForMonth(fyTaxTables, mUkTaxCode)
      : fyLegacyTaxTbl;

    // Revenue R5..R9 + any unpinned revenue items
    let r10 = 0;
    for (const rn of revRows) {
      const it = itemsByRowNum.get(rn);
      const val = it ? resolveMonthlyLineCell_(it, m, ym, { semanticCtx: budgetSemanticCtx, windowOffsetMonths }).value : 0;
      rows[`R${rn}`][m] = val;
      r10 += val;
    }
    let unpinnedRevSum = 0;
    for (const it of unpinnedRevItems) {
      unpinnedRevSum += resolveMonthlyLineCell_(it, m, ym, { semanticCtx: budgetSemanticCtx, windowOffsetMonths }).value;
    }
    r10 += unpinnedRevSum;
    rows.R10[m] = r10;

    // Direct costs R13..R17 + any unpinned direct-cost items (or Assumed Direct Costs % override for the FY)
    const mInFy = m % 12;
    const { r18, r18Contr, r18Pt, unpinnedDcSum } = resolveBudgetDirectCostsMonth({
      v10Bud, tenantKeyInfo, curFyStartYm, m, mInFy, ym, rows, dcRows, unpinnedDcItems, unpinnedRevSum,
      itemsByRowNum, assumedDcByFy: normAssumedDcByFy, resolveAssumedPctFn: resolveAssumedDirectCostPctForMonth,
      resolveLineCellFn: resolveMonthlyLineCell_, budgetSemanticCtx, windowOffsetMonths, isIncome, isContrDC, round2Fn: round2_,
    });

    // Income block R21..R25 & Total Revenue/Income R26
    const budPtRatio = v10Bud && r18 !== 0 ? r18Pt / r18 : (v10Bud ? 0 : 1);
    rows.R21[m] = rows.R5[m] - rows.R13[m] * budPtRatio;
    rows.R22[m] = rows.R6[m] - rows.R14[m] * budPtRatio;
    rows.R23[m] = rows.R7[m] - rows.R15[m] * budPtRatio;
    for (const rn of incManualRows) {
      const it = itemsByRowNum.get(rn);
      const cell = it ? resolveMonthlyLineCell_(it, m, ym, { semanticCtx: budgetSemanticCtx, windowOffsetMonths }) : { value: 0, isBlank: true };
      rows[`R${rn}`][m] = cell.isBlank ? "" : cell.value;
    }
    let unpinnedIncSum = 0;
    for (const it of unpinnedIncItems) {
      const cell = resolveMonthlyLineCell_(it, m, ym, { semanticCtx: budgetSemanticCtx, windowOffsetMonths });
      if (!cell.isBlank) unpinnedIncSum += cell.value;
    }
    const r26 = isIncome
      ? toNumOrZero(rows.R21[m]) +
        toNumOrZero(rows.R22[m]) +
        toNumOrZero(rows.R23[m]) +
        toNumOrZero(rows.R24[m]) +
        toNumOrZero(rows.R25[m]) +
        (unpinnedRevSum - unpinnedDcSum * budPtRatio) +
        unpinnedIncSum
      : r10;
    rows.R26[m] = r26;

    // Budget Salaries R58..R112 -> R113, R114, R115 (Employment Allowance)
    let r113Gross = 0;
    let r114Gross = 0;
    let monthTotalErNic = 0;
    let monthStatRecov = 0;
    let monthDelStatRecov = 0;
    let monthNonDelStatRecov = 0;
    const mMetaForAdj = {
      ym,
      daysInMonth: mDays,
      startSerial: mStart,
      endSerial: mEnd,
      ukTaxYearCode: mUkTaxCode,
    };
    for (let sIdx = 0; sIdx < salaryItems.length; sIdx++) {
      const sItem = salaryItems[sIdx];
      if (!itemMatchesFy_(sItem, curFyStartYm)) continue;
      let delPct = toNumOrZero(sItem.delivery_pct);
      const budTermKey = String(sItem?.id || sItem?.sheet_row_num || sItem?.name || "");
      const budTermInfo = budEmpTermsByKey.get(budTermKey) || null;
      const bm = m - (Number(windowOffsetMonths) || 0);
      const colIdx = bm >= 0 && bm < 36 ? colIdxForMonth36(bm) : -1;
      const colStr = colIdx >= 0 ? String(colIdx) : "";
      const fYm = ym
        ? (getMapValSafe_(sItem?.field_formulas, ym) ?? getMapValSafe_(sItem?.field_formulas, `ym:${ym}`))
        : undefined;
      const fCol = colStr ? getMapValSafe_(sItem?.custom_formulas, colStr) : undefined;
      const fCandidate =
        typeof fYm === "string" && fYm.startsWith("=")
          ? fYm
          : typeof fCol === "string" && fCol.startsWith("=")
            ? fCol
            : null;
      const isTemplateFormula = Boolean(fCandidate && isBudgetSalaryTemplateFormula(fCandidate));
      const explicit = isTemplateFormula
        ? { value: 0, isBlank: true, raw: "" }
        : resolveMonthlyLineCell_(sItem, m, ym, { semanticCtx: budgetSemanticCtx, windowOffsetMonths });
      let salVal = 0;
      let hasSalVal = false;
      const sStart = parseDateToExcelSerial(sItem.start_date);
      const sEnd = parseDateToExcelSerial(sItem.end_date);
      const sRowNumAdj = toPositiveRowNum(sItem?.sheet_row_num);
      const directAdj = [
        ...((sItem?.id && budAdjByItemId.get(String(sItem.id))) || []),
        ...(sRowNumAdj !== null
          ? [
              ...(budAdjByFyRow.get(`${curFyStartYm}::${sRowNumAdj}`) || []),
              ...(budAdjByFyRow.get(`::${sRowNumAdj}`) || []),
            ]
          : []),
      ];
      const seenAdjIds = new Set();
      const seenDirectSigs = new Set();
      const itemAdjustments = [];
      for (const da of directAdj) {
        const idKey = da?.id ? String(da.id) : null;
        if (idKey && seenAdjIds.has(idKey)) continue;
        if (idKey) seenAdjIds.add(idKey);
        seenDirectSigs.add(
          `${String(da?.adjustment_type || "")}::${String(da?.start_date || "")}::${String(da?.end_date || "")}`
        );
        itemAdjustments.push(da);
      }
      const sNormName = normBudgetEmpName_(sItem?.name);
      if (sNormName && budAdjByNormName.has(sNormName)) {
        for (const ca of budAdjByNormName.get(sNormName)) {
          const idKey = ca?.id ? String(ca.id) : null;
          if (idKey && seenAdjIds.has(idKey)) continue;
          const adjFy = String(ca?.fy_start_ym || "").trim();
          if (adjFy && curFyStartYm && adjFy === curFyStartYm) continue;
          const sig = `${String(ca?.adjustment_type || "")}::${String(ca?.start_date || "")}::${String(ca?.end_date || "")}`;
          if (seenDirectSigs.has(sig)) continue;
          if (idKey) seenAdjIds.add(idKey);
          itemAdjustments.push(ca);
        }
      }
      const { bonusGross: empBonusGross } = resolvePlannedBonusesForEmployeeMonth({
        bonuses: normPlannedBonuses,
        fyStartYm: curFyStartYm,
        monthYm: ym,
        budgetItemId: sItem?.id || null,
        sheetRow: sRowNumAdj,
        employeeName: sItem?.name || "",
      });

      if (isParityMonth) {
        const { fteSalary, fte, equivSalary, hasPension } = resolveBudgetSalaryFields(sItem);
        const legacyCostPm = equivSalary !== 0 ? computeEmployerMonthlyCost(equivSalary, /** @type {any} */ (taxTbl)) : 0;
        const legacyActive = equivSalary !== 0 && sStart !== null && sStart <= mStart && (sEnd === null || sEnd > mStart);
        const legacyExpected = legacyActive ? legacyCostPm : 0;

        if (!explicit.isBlank) {
          salVal = explicit.value;
          hasSalVal = true;
          const decomp = decomposeEmployerCostOverride(salVal, { hasPension }, mTaxTbl);
          monthTotalErNic += decomp.erNic;
        } else if ((fteSalary !== 0 || equivSalary !== 0) && isEmployeeActiveInMonthSerial(sStart, sEnd, mStart, mEnd)) {
          const eff = resolveEffectiveSalaryForMonth({
            baseEquivSalary: fteSalary,
            employeeId: sItem.id || null,
            sheetRow: Number(sItem.sheet_row_num) || null,
            monthStartSerial: mStart,
            rules: fyRules,
          });
          let adjRes = null;
          if (itemAdjustments.length > 0) {
            adjRes = computeEmployeeAdjustmentForMonth({
              baseFteSalary: fteSalary,
              effectiveFteSalary: eff.effectiveSalary,
              fte,
              empStartSerial: sStart,
              empEndSerial: sEnd,
              monthMeta: mMetaForAdj,
              adjustments: itemAdjustments,
              payrollTaxTables: fyTaxTables || mTaxTbl,
              smallEmployersReliefEligible: fySerEligible,
              defaultMaternityPolicy: fyDefaultMatPolicy,
            });
          }
          const baseMonthly = (eff.effectiveSalary * fte) / 12;
          let proratedGross = adjRes?.hasAdjustment
            ? adjRes.salary
            : prorateMonthlySalary(baseMonthly, sStart, sEnd, mStart, mEnd, mDays);
          let effectiveHasPension = hasPension;
          let activeTermComp = null;
          if (budTermInfo) {
            activeTermComp = resolveEmployeeMonthlyTermComputation({
              emp: budTermInfo.empLike,
              normalizedTerms: budTermInfo.terms,
              empStartSerial: sStart,
              empEndSerial: sEnd,
              monthMeta: mMetaForAdj,
              salaryIncreaseRules: fyRules,
              sheetRowNum: Number(sItem?.sheet_row_num) || null,
            });
            if (!activeTermComp.isStandardSingleTerm && activeTermComp.active) {
              delPct = activeTermComp.deliveryPct;
              effectiveHasPension = activeTermComp.hasPension;
              if (!adjRes?.hasAdjustment) {
                proratedGross = activeTermComp.totalGross;
              }
            }
          }
          const combinedGross = proratedGross + empBonusGross;
          const baseErPenBase = adjRes?.hasAdjustment
            ? adjRes.erPensionBaseSalary
            : (activeTermComp && !activeTermComp.isStandardSingleTerm ? activeTermComp.erPensionBaseSalary : null);
          const combinedErPenBase =
            baseErPenBase !== null && baseErPenBase !== undefined
              ? Number(baseErPenBase) + empBonusGross
              : null;
          const comp = computeEmployerPayrollComponents(
            combinedGross,
            { hasPension: effectiveHasPension, erPensionBaseSalary: combinedErPenBase },
            mTaxTbl
          );
          let erNicFinal = comp.erNic;
          if (activeTermComp && !activeTermComp.isStandardSingleTerm && activeTermComp.niCalculationMethod !== "standard") {
            const nicRes = computeDirectorCumulativeNicForMonth({
              niCalculationMethod: activeTermComp.niCalculationMethod,
              directorAppointedDate: activeTermComp.directorAppointedDate,
              monthGross: combinedGross,
              monthMeta: {
                ym,
                month1: mMonth1,
                ukTaxYearCode: mUkTaxCode,
                startSerial: mStart,
                endSerial: mEnd,
              },
              taxTable: mTaxTbl,
              empEndSerial: sEnd,
              state: budDirNicStateByKey.get(budTermKey) || null,
            });
            erNicFinal = nicRes.er_nic;
            budDirNicStateByKey.set(budTermKey, nicRes.nextState);
          }
          const itemStatRecov = adjRes?.hasAdjustment ? Number(adjRes.statutoryRecoveryAmount) || 0 : 0;
          salVal = combinedGross + erNicFinal + comp.erPension - itemStatRecov;
          hasSalVal = true;
          monthTotalErNic += erNicFinal;
          if (itemStatRecov > 0) {
            monthStatRecov += itemStatRecov;
            monthDelStatRecov += itemStatRecov * delPct;
            monthNonDelStatRecov += itemStatRecov * (1 - delPct);
          }
          if (
            sRowNumAdj !== null &&
            colIdx >= 0 &&
            (eff.hasIncrease || empBonusGross > 0 || Boolean(adjRes?.hasAdjustment) || Math.abs(salVal - legacyExpected) >= 0.005)
          ) {
            salaryRuleAppliedCells.push({
              rowNum: sRowNumAdj,
              colIdx,
              ym,
              value: Math.round(salVal * 100) / 100,
              isParityOverride: true,
            });
          }
        } else if (
          sRowNumAdj !== null &&
          colIdx >= 0 &&
          Math.abs(legacyExpected) >= 0.005
        ) {
          salaryRuleAppliedCells.push({
            rowNum: sRowNumAdj,
            colIdx,
            ym,
            value: 0,
            isParityOverride: true,
          });
        }
      } else {
        const eqSal = toNumOrZero(sItem.equiv_salary);
        const { fteSalary, fte, hasPension } = resolveBudgetSalaryFields(sItem);
        const legacyRollTaxTbl = resolvePayrollTaxTableForMonth(fyTaxTables, mUkTaxCode);
        if (!explicit.isBlank) {
          salVal = explicit.value;
          hasSalVal = true;
          const decomp = decomposeEmployerCostOverride(salVal, { hasPension }, legacyRollTaxTbl);
          monthTotalErNic += decomp.erNic;
        } else {
          if (eqSal !== 0 && sStart !== null && sStart <= mStart && (sEnd === null || sEnd > mStart)) {
            const eff = resolveEffectiveSalaryForMonth({
              baseEquivSalary: eqSal,
              employeeId: sItem.id || null,
              sheetRow: Number(sItem.sheet_row_num) || null,
              monthStartSerial: mStart,
              rules: fyRules,
            });
            let adjRes = null;
            if (itemAdjustments.length > 0) {
              const effFteSalLegacy = fte > 0 ? eff.effectiveSalary / fte : eff.effectiveSalary;
              adjRes = computeEmployeeAdjustmentForMonth({
                baseFteSalary: fteSalary,
                effectiveFteSalary: effFteSalLegacy,
                fte,
                empStartSerial: sStart,
                empEndSerial: sEnd,
                monthMeta: mMetaForAdj,
                adjustments: itemAdjustments,
                payrollTaxTables: fyTaxTables || legacyRollTaxTbl,
                smallEmployersReliefEligible: fySerEligible,
                defaultMaternityPolicy: fyDefaultMatPolicy,
              });
            }
            if (adjRes?.hasAdjustment) {
              const combinedErPenBase =
                adjRes.erPensionBaseSalary !== null && adjRes.erPensionBaseSalary !== undefined
                  ? Number(adjRes.erPensionBaseSalary) + empBonusGross
                  : null;
              const comp = computeEmployerPayrollComponents(
                adjRes.salary + empBonusGross,
                { hasPension, erPensionBaseSalary: combinedErPenBase },
                legacyRollTaxTbl
              );
              const itemStatRecov = Number(adjRes.statutoryRecoveryAmount) || 0;
              salVal = comp.totalCost - itemStatRecov;
              hasSalVal = true;
              monthTotalErNic += comp.erNic;
              if (itemStatRecov > 0) {
                monthStatRecov += itemStatRecov;
                monthDelStatRecov += itemStatRecov * delPct;
                monthNonDelStatRecov += itemStatRecov * (1 - delPct);
              }
            } else {
              salVal = computeEmployerMonthlyCost(eff.effectiveSalary, /** @type {any} */ (fyLegacyTaxTbl), { hasPension });
              if (empBonusGross > 0) {
                const baseM = eff.effectiveSalary / 12;
                const bComp = computeEmployerPayrollComponents(baseM, { hasPension }, legacyRollTaxTbl);
                const aComp = computeEmployerPayrollComponents(baseM + empBonusGross, { hasPension }, legacyRollTaxTbl);
                salVal += aComp.totalCost - bComp.totalCost;
                monthTotalErNic += aComp.erNic;
              } else {
                const decomp = decomposeEmployerCostOverride(salVal, { hasPension }, legacyRollTaxTbl);
                monthTotalErNic += decomp.erNic;
              }
              hasSalVal = true;
            }
            if ((eff.hasIncrease || empBonusGross > 0 || Boolean(adjRes?.hasAdjustment)) && sRowNumAdj !== null && colIdx >= 0) {
              salaryRuleAppliedCells.push({
                rowNum: sRowNumAdj,
                colIdx,
                ym,
                value: Math.round(salVal * 100) / 100,
              });
            }
          }
        }
      }

      const sRowNum = toPositiveRowNum(sItem?.sheet_row_num);
      if (hasSalVal && sRowNum !== null && salaryItemMonthlyByRow.has(sRowNum)) {
        salaryItemMonthlyByRow.get(sRowNum)[m] = salVal;
      }
      if (hasSalVal && sItem?.id && salaryItemMonthlyById.has(sItem.id)) {
        salaryItemMonthlyById.get(sItem.id)[m] = salVal;
      }
      salaryEntries[sIdx].months[m] = salVal;
      r113Gross += salVal * delPct;
      r114Gross += salVal * (1 - delPct);
    }

    statutoryRecoveryByMonth[m] = Math.round(monthStatRecov * 100) / 100;
    deliveryStatutoryRecoveryByMonth[m] = Math.round(monthDelStatRecov * 100) / 100;
    nonDeliveryStatutoryRecoveryByMonth[m] = Math.round(monthNonDelStatRecov * 100) / 100;

    const eaStep = stepEmploymentAllowanceMonth({
      mIndex: m,
      month1: mMonth1,
      ukTaxYearCode: mUkTaxCode,
      totalErNic: monthTotalErNic,
      deliveryGross: r113Gross,
      nonDeliveryGross: r114Gross,
      prevEaRemaining,
      eaEligible: fyEaEligible,
      eaAmount: fyEaAmount,
      eaOpeningBalance: fyEaOpeningCandidate,
      applyToTotals: isParityMonth,
    });
    prevEaRemaining = eaStep.eaRemaining;
    employmentAllowanceSchedule.push({
      monthIndex: m,
      ym,
      ...eaStep,
    });
    eaDelArr[m] = eaStep.eaDel;
    eaNonDelArr[m] = eaStep.eaNonDel;

    const r113 = eaStep.netDelivery;
    const r114 = eaStep.netNonDelivery;
    rows.R113[m] = r113;
    rows.R114[m] = r114;
    rows.R115[m] = isParityMonth && eaStep.eaClaimed > 0.0001 ? Math.round(eaStep.eaClaimed * 100) / 100 : "";

    // Dividends R119 (Decision #2: sum all section='dividend' rows weighted by each row's delivery_pct)
    let r119 = 0;
    let r121 = 0;
    for (let dIdx = 0; dIdx < divItems.length; dIdx++) {
      const dItem = divItems[dIdx];
      if (!itemMatchesFy_(dItem, curFyStartYm)) continue;
      const dv = resolveMonthlyLineCell_(dItem, m, ym, { semanticCtx: budgetSemanticCtx, windowOffsetMonths }).value;
      const dPct = hasFrozenDivDel ? fyDel119 : toNumOrZero(dItem?.delivery_pct ?? 0.5);
      dividendEntries[dIdx].months[m] = dv;
      r119 += dv;
      r121 += dv * dPct;
    }
    rows.R119[m] = r119;
    const r122Val = r119 - r121;
    rows.R121[m] = r121;
    rows.R122[m] = useGpNo ? "" : r122Val;

    // Expenses R149..R251 -> R252, R253
    let expSum = 0;
    let expDel = 0;
    let expNonDel = 0;
    for (let eIdx = 0; eIdx < expenseItems.length; eIdx++) {
      const eItem = expenseItems[eIdx];
      if (!itemMatchesFy_(eItem, curFyStartYm)) continue;
      const v = resolveMonthlyLineCell_(eItem, m, ym, { semanticCtx: budgetSemanticCtx, windowOffsetMonths }).value;
      const d = toNumOrZero(eItem.delivery_pct);
      expenseEntries[eIdx].months[m] = v;
      expSum += v;
      expDel += v * d;
      expNonDel += v * (1 - d);
    }
    const commTaxTbl = resolvePayrollTaxTableForMonth(fyTaxTables, mUkTaxCode);
    const commRes = computeBudgetCommissionMonth({
      fyConfig: normCommByFy[curFyStartYm] || null,
      mIdxInFy: mInFy,
      r10Revenue: r10,
      r26Income: r26,
      isIncomeMode: isIncome,
      taxTable: commTaxTbl,
      eaAvailableAfterStaff: eaStep.eaRemaining,
      eaEligible: fyEaEligible,
      applyEa: isParityMonth,
    });
    prevEaRemaining = commRes.eaRemainingAfterComm;
    budgetCommissionsByMonth[m] = commRes;
    budgetCommEmpMonths[m] = commRes.empNetCost;
    budgetCommExtMonths[m] = commRes.extCommission;
    budgetCommDelMonths[m] = commRes.expDel;
    budgetCommNonDelMonths[m] = commRes.expNonDel;
    if (commRes.totalExpense > 0) {
      expSum += commRes.totalExpense;
      expDel += commRes.expDel;
      expNonDel += commRes.expNonDel;
    }

    const r252 = useGpNo ? expSum : expDel;
    const r253 = useGpNo ? "" : expNonDel;
    rows.R252[m] = r252;
    rows.R253[m] = r253;

    const r30 = useGpNo ? "" : (v10Bud ? (isIncome ? r252 : r18Pt) : (isIncome || isContrDC ? r252 : r18));
    const r31 = useGpNo ? "" : (v10Bud ? (isIncome ? "" : r252) : (isIncome || isContrDC ? "" : r252));
    const r41 = useGpNo ? (v10Bud ? (isIncome ? r252 + toNumOrZero(r253) : r252 + toNumOrZero(r253) + r18Pt) : (isIncome || isContrDC ? r252 + toNumOrZero(r253) : r252 + toNumOrZero(r253) + r18)) : toNumOrZero(r253);
    rows.R30[m] = r30;
    rows.R31[m] = r31;
    rows.R41[m] = r41;

    // Fixed-point solve Budget R142 (Making up CoS) <-> R257..R259 (Profit Share)
    let c126Sum = 0;
    let c126Del = 0;
    let c126NonDel = 0;
    for (let cIdx = 0; cIdx < contr126to141.length; cIdx++) {
      const cItem = contr126to141[cIdx];
      if (!itemMatchesFy_(cItem, curFyStartYm)) continue;
      const v = resolveMonthlyLineCell_(cItem, m, ym, { semanticCtx: budgetSemanticCtx, windowOffsetMonths }).value;
      const d = toNumOrZero(cItem.delivery_pct);
      contractorEntries[cIdx].months[m] = v;
      c126Sum += v;
      c126Del += v * d;
      c126NonDel += v * (1 - d);
    }
    const r143Val = contrItem143 ? resolveMonthlyLineCell_(contrItem143, m, ym, { semanticCtx: budgetSemanticCtx, windowOffsetMonths }).value : 0;
    if (contr143Entry) contr143Entry.months[m] = r143Val;

    let r142 = 0;
    const b142 = Number.isFinite(Number(fyFrozen?.makingUpCosPct))
      ? Number(fyFrozen.makingUpCosPct)
      : resolveMakingUpCosPctForFy(makingUpItem142, curFyStartYm, perFy);
    let r259 = 0;
    let r257 = 0;
    let r258 = 0;
    let r260 = 0;
    let r144 = 0;
    let r145Val = 0;

    for (let iter = 0; iter < 50; iter++) {
      r144 = c126Del + r142 * fyDel142 + r143Val * del143;
      r145Val = c126NonDel + r142 * (1 - fyDel142) + r143Val * (1 - del143);
      r257 = r26 - toNumOrZero(r30) - toNumOrZero(r31) - r41 - r113 - r114 - (c126Sum + r142 + r143Val) - r119;
      r258 = fyProfitShareNone ? 0 : r257 * fyProfitSharePct;
      const salTot = r113 + r114;
      const nextR259 = salTot === 0 ? 0 : r258 * (r113 / salTot);
      r260 = salTot === 0 ? 0 : r258 * (r114 / salTot);

      let nextR142 = 0;
      if (b142 !== 0) {
        const raw142 = v10Bud
          ? (isIncome ? r26 * b142 - toNumOrZero(r30) - r18Contr - r113 - r121 - nextR259 - c126Del : r10 * b142 - r18 - toNumOrZero(r31) - r113 - r121 - nextR259 - c126Del)
          : (isIncome ? r26 * b142 - toNumOrZero(r30) - r113 - r121 - nextR259 - c126Del : r10 * b142 - r18 - (isContrDC ? toNumOrZero(r30) : toNumOrZero(r31)) - r113 - r121 - nextR259 - c126Del);
        nextR142 = raw142 < 0 ? 0 : raw142;
      }

      if (Math.abs(nextR142 - r142) < 1e-11 && Math.abs(nextR259 - r259) < 1e-11) {
        r142 = nextR142;
        r259 = nextR259;
        r144 = c126Del + r142 * fyDel142 + r143Val * del143;
        r145Val = c126NonDel + r142 * (1 - fyDel142) + r143Val * (1 - del143);
        r257 = r26 - toNumOrZero(r30) - toNumOrZero(r31) - r41 - r113 - r114 - (c126Sum + r142 + r143Val) - r119;
        r258 = fyProfitShareNone ? 0 : r257 * fyProfitSharePct;
        r260 = salTot === 0 ? 0 : r258 * (r114 / salTot);
        break;
      }
      r142 = nextR142;
      r259 = nextR259;
    }

    rows.R142[m] = r142;
    rows.R144[m] = r144;
    rows.R145[m] = useGpNo ? "" : r145Val;
    rows.R257[m] = r257;
    rows.R258[m] = fyProfitShareNone ? "" : r258;
    rows.R259[m] = r259;
    rows.R260[m] = r260;

    // Summary rows R29..R49
    const dcPlusContrForR29 = v10Bud ? r18Contr : (!isIncome && isContrDC ? r18 : 0);
    const r29 = useGpNo ? "" : r113 + r121 + r144 + r259 + dcPlusContrForR29;
    const r33 = useGpNo ? "" : toNumOrZero(r29) + toNumOrZero(r30) + toNumOrZero(r31);
    const r35 = useGpNo ? "" : r26 - /** @type {number} */ (r33);
    const r37 = useGpNo ? "" : r26 === 0 ? "" : /** @type {number} */ (r35) / r26;

    const r40 = useGpNo
      ? r113 + r114 + r121 + toNumOrZero(r122Val) + r144 + toNumOrZero(r145Val) + r259 + r260 + (v91 ? dcPlusContrForR29 : 0)
      : r114 + toNumOrZero(r122Val) + toNumOrZero(r145Val) + r260;
    const r43 = r40 + r41;
    const r45 = useGpNo ? "" : r26 === 0 ? "" : r43 / r26;
    const r47 = useGpNo ? r26 - r43 : /** @type {number} */ (r35) - r43;
    const r49 = calcSignedMargin(r47, r26, true);

    rows.R29[m] = r29;
    rows.R33[m] = r33;
    rows.R35[m] = r35;
    rows.R37[m] = r37;
    rows.R40[m] = r40;
    rows.R43[m] = r43;
    rows.R45[m] = r45;
    rows.R47[m] = r47;
    rows.R49[m] = r49;
  }

  // FY totals (`0..fyCount-1`) & quarterly summaries (`0..fyCount*4-1`)
  const fyTotals = Array.from({ length: fyCount }, (_, fy) => fy).map((fy) => {
    const s = fy * 12;
    const e = Math.min(s + 12, totalMonths);
    const t26 = sumRange36(rows.R26, s, e);
    const t33 = useGpNo ? "" : sumRange36(rows.R33, s, e);
    const t35 = useGpNo ? "" : sumRange36(rows.R35, s, e);
    const t43 = sumRange36(rows.R43, s, e);
    const t47 = sumRange36(rows.R47, s, e);
    return {
      R26: t26,
      R33: t33,
      R35: t35,
      R37: useGpNo ? "" : t26 === 0 ? "" : /** @type {number} */ (t35) / t26,
      R43: t43,
      R45: useGpNo ? "" : t26 === 0 ? "" : t43 / t26,
      R47: t47,
      R49: calcSignedMargin(t47, t26, true),
    };
  });

  const quarters = [];
  const totalQuarters = fyCount * 4;
  for (let q = 0; q < totalQuarters; q++) {
    const s = q * 3;
    const e = Math.min(s + 3, totalMonths);
    const q306 = sumRange36(rows.R26, s, e);
    const q308 = sumRange36(rows.R33, s, e);
    const q310 = sumRange36(rows.R35, s, e);
    const q314 = sumRange36(rows.R43, s, e);
    const q318 = sumRange36(rows.R47, s, e);
    quarters.push({
      qIndex: q,
      R306: q306,
      R308: q308,
      R310: q310,
      R312: q306 === 0 ? "" : q310 / q306,
      R314: q314,
      R316: q306 === 0 ? "" : q314 / q306,
      R318: q318,
      R320: calcSignedMargin(q318, q306, true),
    });
  }

  const directCostMeta = {
    13: { name: "Confirmed direct costs", detail: "Direct costs on confirmed revenue" },
    14: { name: "Pipeline direct costs", detail: "Direct costs on pipeline" },
    15: { name: "New business to find direct costs", detail: "Direct costs on new business to find" },
  };
  const directCostEntries = [];
  if (!isIncome && (isContrDC || useGpNo)) {
    for (const rn of dcRows) {
      const dcArr = rows[`R${rn}`];
      if (!hasAnyNonZero_(dcArr)) continue;
      const preset = directCostMeta[rn];
      directCostEntries.push({
        name: preset ? preset.name : String(itemsByRowNum.get(rn)?.name || "").trim() || "Other direct costs",
        detail: preset ? preset.detail : "",
        months: dcArr.map(round2_),
      });
    }
  }

  const belowOpYearsInput = Array.from({ length: fyCount }, (_, fy) => {
    const startIdx = fy * 12;
    const fyStartYm = fyStartYmByFyIdx[fy] || "";
    const fyEndYm = String(months[startIdx + 11]?.ym || "").trim();
    const nonOpEntry = fyStartYm && !PROTOTYPE_KEYS.has(fyStartYm) ? normNonOpByFy[fyStartYm] || null : null;
    const slice12 = (arr) =>
      Array.from({ length: 12 }, (_, m) => toNumOrZero(arr?.[startIdx + m]));
    return {
      fyStartYm,
      fyEndYm,
      fyId: `fy${fy + 1}`,
      isYear0: false,
      revenueMonths: slice12(rows.R26),
      operatingProfitMonths: slice12(rows.R47),
      dividendsAsSalaryMonths: slice12(rows.R119),
      nonOpIncomeMonths: nonOpEntry?.enabled ? nonOpEntry.nonOpIncomeMonths : new Array(12).fill(0),
      nonOpExpenseMonths: nonOpEntry?.enabled ? nonOpEntry.nonOpExpenseMonths : new Array(12).fill(0),
      monthStatuses: new Array(12).fill("Budget"),
    };
  });
  const belowOperatingProfitByFy = computeMultiYearBelowOperatingProfit({
    yearsInput: belowOpYearsInput,
    corpTaxConfig: effectiveCorpTaxCfg,
    isBudget: true,
  });

  const breakdown = {
    useGpMethod: !useGpNo,
    isIncomeMode: isIncome,
    directCostsMode: isIncome ? "Pass-through" : isContrDC ? "Contractors" : "Pass-through",
    salaries: salaryEntries
      .filter((e) => hasAnyNonZero_(e.months))
      .map((e) => ({
        name: String(e.item?.name || "").trim() || "Unnamed employee",
        delPct: toNumOrZero(e.item?.delivery_pct),
        months: e.months.map(round2_),
      })),
    employmentAllowance:
      hasAnyNonZero_(eaDelArr) || hasAnyNonZero_(eaNonDelArr)
        ? { del: eaDelArr.map(round2_), nonDel: eaNonDelArr.map(round2_) }
        : null,
    dividends: hasAnyNonZero_(rows.R119)
      ? {
          name:
            divItems.length === 1
              ? String(divItems[0]?.name || "").trim() || "Dividends as salary"
              : "Dividends as salary",
          delPct: (() => {
            const tot = rows.R119.reduce((s, v) => s + toNumOrZero(v), 0);
            const totDel = rows.R121.reduce((s, v) => s + toNumOrZero(v), 0);
            return Math.abs(tot) > 1e-9 ? round2_(totDel / tot) : del119;
          })(),
          months: rows.R119.map(round2_),
        }
      : null,
    dividendRows: dividendEntries
      .filter((e) => hasAnyNonZero_(e.months))
      .map((e) => ({
        name: String(e.item?.name || "").trim() || "Dividends as salary",
        delPct: toNumOrZero(e.item?.delivery_pct ?? 0.5),
        months: e.months.map(round2_),
      })),
    contractors: contractorEntries
      .filter((e) => hasAnyNonZero_(e.months))
      .map((e) => ({
        name: String(e.item?.name || "").trim() || "Unnamed contractor",
        delPct: toNumOrZero(e.item?.delivery_pct ?? 1),
        months: e.months.map(round2_),
      })),
    directCosts: directCostEntries,
    makingUpCos: hasAnyNonZero_(rows.R142)
      ? { delPct: del142, months: rows.R142.map(round2_) }
      : null,
    profitShare:
      hasAnyNonZero_(rows.R259) || hasAnyNonZero_(rows.R260)
        ? { del: rows.R259.map(round2_), nonDel: rows.R260.map(round2_) }
        : null,
    statutoryRecovery:
      hasAnyNonZero_(deliveryStatutoryRecoveryByMonth) || hasAnyNonZero_(nonDeliveryStatutoryRecoveryByMonth)
        ? {
            del: deliveryStatutoryRecoveryByMonth.map(round2_),
            nonDel: nonDeliveryStatutoryRecoveryByMonth.map(round2_),
          }
        : null,
    budgetCommissionsSummary: hasAnyNonZero_(budgetCommDelMonths) || hasAnyNonZero_(budgetCommNonDelMonths)
      ? {
          empNetCost: budgetCommEmpMonths.map(round2_),
          extCommission: budgetCommExtMonths.map(round2_),
          expDel: budgetCommDelMonths.map(round2_),
          expNonDel: budgetCommNonDelMonths.map(round2_),
        }
      : null,
    expenses: [
      ...expenseEntries
        .filter((e) => hasAnyNonZero_(e.months))
        .map((e) => ({
          name: String(e.item?.name || "").trim() || "Unnamed expense",
          delPct: toNumOrZero(e.item?.delivery_pct),
          months: e.months.map(round2_),
        })),
      ...(hasAnyNonZero_(budgetCommEmpMonths)
        ? [
            {
              name: "Assumed commissions (employees)",
              delPct: 1,
              months: budgetCommEmpMonths.map(round2_),
              del: budgetCommEmpMonths.map((empTot, idx) => {
                const denom = empTot + budgetCommExtMonths[idx];
                const totDel = budgetCommDelMonths[idx] || 0;
                const totNonDel = budgetCommNonDelMonths[idx] || 0;
                const tot = totDel + totNonDel;
                const dFrac = tot > 0 ? totDel / tot : 1;
                return round2_(empTot * dFrac);
              }),
              nonDel: budgetCommEmpMonths.map((empTot, idx) => {
                const totDel = budgetCommDelMonths[idx] || 0;
                const totNonDel = budgetCommNonDelMonths[idx] || 0;
                const tot = totDel + totNonDel;
                const dFrac = tot > 0 ? totDel / tot : 1;
                return round2_(empTot - round2_(empTot * dFrac));
              }),
            },
          ]
        : []),
      ...(hasAnyNonZero_(budgetCommExtMonths)
        ? [
            {
              name: "Assumed commissions (external)",
              delPct: 1,
              months: budgetCommExtMonths.map(round2_),
              del: budgetCommExtMonths.map((extTot, idx) => {
                const empTot = budgetCommEmpMonths[idx] || 0;
                const totDel = budgetCommDelMonths[idx] || 0;
                const totNonDel = budgetCommNonDelMonths[idx] || 0;
                const tot = totDel + totNonDel;
                const dFrac = tot > 0 ? totDel / tot : 1;
                const empDel = round2_(empTot * dFrac);
                return round2_(totDel - empDel);
              }),
              nonDel: budgetCommExtMonths.map((extTot, idx) => {
                const empTot = budgetCommEmpMonths[idx] || 0;
                const totDel = budgetCommDelMonths[idx] || 0;
                const totNonDel = budgetCommNonDelMonths[idx] || 0;
                const tot = totDel + totNonDel;
                const dFrac = tot > 0 ? totDel / tot : 1;
                const empNonDel = round2_(empTot - round2_(empTot * dFrac));
                return round2_(totNonDel - empNonDel);
              }),
            },
          ]
        : []),
    ],
    belowOperatingProfitByFy,
  };

  return {
    rows,
    fyTotals,
    quarters,
    salaryItemMonthlyByRow,
    salaryItemMonthlyById,
    salaryItemCostPmByRow,
    salaryItemCostPmById,
    salaryItemCostPmByFyAndRow,
    salaryRuleAppliedCells,
    employmentAllowanceSchedule,
    statutoryRecoveryByMonth,
    deliveryStatutoryRecoveryByMonth,
    nonDeliveryStatutoryRecoveryByMonth,
    budgetCommissionsByMonth,
    budgetCommDelMonths,
    budgetCommNonDelMonths,
    salaryParityByFy: salaryParityByFyMap,
    belowOperatingProfitByFy,
    breakdown,
  };
}

// ============================================================================
// 2. NB-TO-FIND ENGINE (`NBtoFind` tab, verbatim R1..R25)
// ============================================================================

function colIdxToLetters_(colIdx) {
  let n = Number(colIdx) + 1;
  if (!Number.isInteger(n) || n <= 0) return "";
  let s = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    s = String.fromCharCode(65 + rem) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

function translateNbFormulaToSemantic_(formulaStr, colLetter) {
  if (typeof formulaStr !== "string" || !formulaStr || !colLetter) return formulaStr;
  const segments = formulaStr.split(/("(?:[^"]|"")*")/);
  const dash4 = new RegExp(`Dashboard!\\$?${colLetter}\\$?4(?![0-9A-Z_])`, "gi");
  const dash5 = new RegExp(`Dashboard!\\$?${colLetter}\\$?5(?![0-9A-Z_])`, "gi");
  const budget26 = new RegExp(`Budget!\\$?${colLetter}\\$?26(?![0-9A-Z_])`, "gi");
  const budgetRow = new RegExp(`Budget!\\$?${colLetter}\\$?(\\d+)(?![0-9A-Z_])`, "gi");
  const nbRow = new RegExp(`(^|[^A-Z0-9_!])\\$?${colLetter}\\$?(3|5|10|11|12|18|20)(?![0-9A-Z_])`, "gi");

  for (let i = 0; i < segments.length; i += 2) {
    segments[i] = segments[i]
      .replace(dash4, "@{dash.conf_rev}")
      .replace(dash5, "@{dash.pipe_rev}")
      .replace(budget26, "@{budget.total_rev}")
      .replace(budgetRow, "@{budget.r$1}")
      .replace(nbRow, "$1@{nb.r$2}");
  }
  return segments.join("");
}

function isCanonicalNbR12Formula_(f) {
  return /^=IF\(\s*\$?A\$?12\s*=\s*"Yes"\s*,\s*Budget!\$?[A-Z]+\$?26\s*,\s*""\s*\)$/i.test(String(f || "").trim());
}

function isCanonicalNbR20Formula_(f) {
  return /^=IF\(\s*\$?B\$?20\s*=\s*0\s*,\s*""\s*,\s*\$?[A-Z]+\$?18\s*\*\s*\$?B\$?20\s*\)$/i.test(String(f || "").trim());
}

function getExplicitNbOverrideCellVal_(row, ymField, legacyField, m, ym, isCanonicalTemplateFn, formulaCtx = null) {
  const bm = m - (Number(formulaCtx?.windowOffsetMonths) || 0);
  const colIdx = bm >= 0 && bm < 36 ? colIdxForMonth36(bm) : -1;
  const colStr = colIdx >= 0 ? String(colIdx) : "";
  const fYm = ym
    ? (getMapValSafe_(row?.field_formulas, `${ymField}:${ym}`) ??
       getMapValSafe_(row?.field_formulas, `${legacyField}:${ym}`) ??
       getMapValSafe_(row?.field_formulas, ym))
    : undefined;
  const fCol = colStr ? getMapValSafe_(row?.custom_formulas, `${legacyField}:${colStr}`) : undefined;
  const fRowCol =
    colStr && formulaCtx?.row0 !== undefined ? getMapValSafe_(row?.custom_formulas, `${formulaCtx.row0}:${colStr}`) : undefined;
  const fCand =
    typeof fYm === "string" && fYm.startsWith("=")
      ? fYm
      : typeof fCol === "string" && fCol.startsWith("=")
        ? fCol
        : typeof fRowCol === "string" && fRowCol.startsWith("=")
          ? fRowCol
          : null;
  if (fCand) {
    if (isCanonicalTemplateFn(fCand)) {
      return { hasOverride: false };
    }
    const colLetter = colIdx >= 0 ? colIdxToLetters_(colIdx) : "";
    const translated = colLetter ? translateNbFormulaToSemantic_(fCand, colLetter) : fCand;
    if (formulaCtx?.metricResolver) {
      const sem = evaluateSemanticFormula(translated, formulaCtx.metricResolver, { strictNoSheetCoords: false });
      if (sem.ok) {
        if (sem.value === "" || sem.value === null || sem.value === undefined) return { hasOverride: true, value: "" };
        if (Number.isFinite(sem.value)) return { hasOverride: true, value: sem.value };
      }
    }
    const ev = evalSafeArithmeticFormula_(fCand);
    if (ev !== null) return { hasOverride: true, value: ev };
  }
  const byYm = ym ? getMapValSafe_(row?.[ymField], ym) : undefined;
  if (byYm !== undefined && byYm !== null) return { hasOverride: true, value: byYm };
  const byCol = colStr ? getMapValSafe_(row?.[legacyField], colStr) : undefined;
  if (byCol !== undefined && byCol !== null) return { hasOverride: true, value: byCol };
  return { hasOverride: false };
}

/** @param {any} [fallback] */
function getNbCellVal_(row, ymField, legacyField, m, ym, fallback = "", formulaCtx = null) {
  const bm = m - (Number(formulaCtx?.windowOffsetMonths) || 0);
  const colIdx = bm >= 0 && bm < 36 ? colIdxForMonth36(bm) : -1;
  const colStr = colIdx >= 0 ? String(colIdx) : "";
  const fYm = ym
    ? (getMapValSafe_(row?.field_formulas, `${ymField}:${ym}`) ??
       getMapValSafe_(row?.field_formulas, `${legacyField}:${ym}`) ??
       getMapValSafe_(row?.field_formulas, ym))
    : undefined;
  const fCol = colStr ? getMapValSafe_(row?.custom_formulas, `${legacyField}:${colStr}`) : undefined;
  const fRowCol =
    colStr && formulaCtx?.row0 !== undefined ? getMapValSafe_(row?.custom_formulas, `${formulaCtx.row0}:${colStr}`) : undefined;
  const fCand =
    typeof fYm === "string" && fYm.startsWith("=")
      ? fYm
      : typeof fCol === "string" && fCol.startsWith("=")
        ? fCol
        : typeof fRowCol === "string" && fRowCol.startsWith("=")
          ? fRowCol
          : null;
  if (fCand) {
    const colLetter = colIdx >= 0 ? colIdxToLetters_(colIdx) : "";
    const translated = colLetter ? translateNbFormulaToSemantic_(fCand, colLetter) : fCand;
    if (formulaCtx?.metricResolver) {
      const sem = evaluateSemanticFormula(translated, formulaCtx.metricResolver, { strictNoSheetCoords: false });
      if (sem.ok && Number.isFinite(sem.value)) return sem.value;
    }
    const ev = evalSafeArithmeticFormula_(fCand);
    if (ev !== null) return ev;
  }
  const byYm = ym ? getMapValSafe_(row?.[ymField], ym) : undefined;
  if (byYm !== undefined && byYm !== null) return byYm;
  const byCol = colStr ? getMapValSafe_(row?.[legacyField], colStr) : undefined;
  if (byCol !== undefined && byCol !== null) return byCol;
  return fallback;
}

/**
 * Evaluates `NBtoFind` (`R3, R5, R12, R14, R18, R20, R23, R25`) purely relationally.
 */
export function computeNbToFind({
  nbToFindRow = null,
  budgetResult = null,
  calcsRollups = [],
  tenantKeyInfo = /** @type {Record<string, any>} */ ({}),
  fyCalendar = undefined,
  windowOffsetMonths = 0,
} = {}) {
  const months = fyCalendar?.months || [];
  const totalMonths = months.length || 36;
  const isIncome = String(tenantKeyInfo.revenue_or_income_mode || "Revenue").trim().toLowerCase() === "income";
  const nb = nbToFindRow || {};

  const v10 = isWave10DirectCostsV2Active(tenantKeyInfo);
  const dcCfgOutg = v10 ? resolveDirectCostsSettings(tenantKeyInfo) : null;
  const useTargets = isYes_(nb.use_targets);
  const useBudget = isYes_(nb.use_budget_for_targets);
  const dualNbPcts = v10 ? resolveNbToFindDualPcts(nb, tenantKeyInfo) : null;
  const dcPct = dualNbPcts ? dualNbPcts.totalPct : toNumOrZero(nb.direct_costs_pct);
  const targetsConfig = normalizeTargetsConfig(nb?.budget_rollups?.targetsConfig);

  const R3 = zerosN(totalMonths);
  const R5 = zerosN(totalMonths);
  const R10 = blanksN(totalMonths);
  const R12 = blanksN(totalMonths);
  const R14 = blanksN(totalMonths);
  const R18 = zerosN(totalMonths);
  const R20 = blanksN(totalMonths);
  const R23 = zerosN(totalMonths);
  const R23_contractor = zerosN(totalMonths);
  const R23_passthrough = zerosN(totalMonths);
  const R25 = new Array(totalMonths).fill("Yes");

  for (let m = 0; m < totalMonths; m++) {
    const ym = months[m]?.ym || "";
    const fyStartYm = resolveFyStartYmForMonth(months, m);
    const { useBudget: useBudgetForMonth, isExplicit: isTargetsExplicit } = resolveFyUseBudgetMode({
      targetsConfig,
      fyStartYm,
      legacyNbUseBudget: useBudget,
      scope: "nbtofind",
    });
    const bm = m - (Number(windowOffsetMonths) || 0);
    const colIdx = bm >= 0 && bm < 36 ? colIdxForMonth36(bm) : -1;
    const colStr = colIdx >= 0 ? String(colIdx) : "";
    const c = calcsRollups[m] || {};

    const confBase = isIncome ? toNumOrZero(c.confirmed_net_income) : toNumOrZero(c.confirmed_revenue);
    const pipeBase = isIncome ? toNumOrZero(c.pipeline_income) : toNumOrZero(c.pipeline_revenue);
    const existingRev = confBase + pipeBase;
    const budgetTarget = useBudgetForMonth ? toNumOrZero(budgetResult?.rows?.R26?.[m]) : "";
    const nbR11Val = colStr && !isBlankCell_(getMapValSafe_(nb?.raw_cells, `10:${colStr}`))
      ? toNumOrZero(getMapValSafe_(nb?.raw_cells, `10:${colStr}`))
      : 0;

    let resolvedTotalTarget = 0;
    let resolvedManualRev = 0;
    let resolvedManualDc = 0;
    let resolvedR12 = useBudgetForMonth ? toNumOrZero(budgetResult?.rows?.R26?.[m]) : 0;
    let resolvedR18 = 0;
    let resolvedR20 = 0;
    const metricResolver = (metricKey) => {
      if (metricKey === "dash.conf_rev") return confBase;
      if (metricKey === "dash.pipe_rev") return pipeBase;
      if (metricKey === "budget.total_rev") return toNumOrZero(budgetResult?.rows?.R26?.[m]);
      if (/^budget\.r(\d+)$/i.test(metricKey)) {
        const budKey = `R${metricKey.slice(8)}`;
        return toNumOrZero(budgetResult?.rows?.[budKey]?.[m]);
      }
      if (metricKey === "nb.r10") return resolvedTotalTarget;
      if (metricKey === "nb.r11") return nbR11Val;
      if (metricKey === "nb.r12") return resolvedR12;
      if (metricKey === "nb.r3") return resolvedManualRev;
      if (metricKey === "nb.r5") return resolvedManualDc;
      if (metricKey === "nb.r18") return resolvedR18;
      if (metricKey === "nb.r20") return resolvedR20;
      return 0;
    };

    const r12Override = getExplicitNbOverrideCellVal_(nb, "ym_budget_targets", "budget_targets", m, ym, isCanonicalNbR12Formula_, {
      row0: 11,
      metricResolver,
      windowOffsetMonths,
    });
    const r12Val = r12Override.hasOverride
      ? (isBlankCell_(r12Override.value) ? "" : toNumOrZero(r12Override.value))
      : budgetTarget;
    resolvedR12 = r12Val === "" ? 0 : toNumOrZero(r12Val);

    let totalTargetRaw = getNbCellVal_(nb, "ym_total_income_targets", "total_income_targets", m, ym, "", {
      row0: 9,
      metricResolver,
      windowOffsetMonths,
    });
    if (isTargetsExplicit && useBudgetForMonth) {
      const hasCustomR10Formula =
        (ym && typeof getMapValSafe_(nb?.field_formulas, `total_income_targets:${ym}`) === "string" && getMapValSafe_(nb?.field_formulas, `total_income_targets:${ym}`).startsWith("=")) ||
        (colStr && typeof getMapValSafe_(nb?.custom_formulas, `9:${colStr}`) === "string" && getMapValSafe_(nb?.custom_formulas, `9:${colStr}`).startsWith("="));
      if (!hasCustomR10Formula) {
        totalTargetRaw = "";
      }
    } else if (
      isTargetsExplicit &&
      !useBudgetForMonth &&
      isBlankCell_(totalTargetRaw) &&
      ym &&
      ISO_YM_RE.test(ym) &&
      !TARGET_PROTOTYPE_KEYS.has(ym) &&
      Object.prototype.hasOwnProperty.call(targetsConfig.customTargetsByYm, ym)
    ) {
      totalTargetRaw = targetsConfig.customTargetsByYm[ym];
    }
    resolvedTotalTarget = isBlankCell_(totalTargetRaw) ? 0 : toNumOrZero(totalTargetRaw);

    const manualRev = toNumOrZero(
      getNbCellVal_(nb, "ym_manual_revenue_targets", "manual_revenue_targets", m, ym, 0, /** @type {any} */ ({
        row0: 2,
        metricResolver,
        windowOffsetMonths,
      }))
    );
    resolvedManualRev = manualRev;

    const manualDc = toNumOrZero(
      getNbCellVal_(nb, "ym_manual_direct_costs", "manual_direct_costs", m, ym, 0, /** @type {any} */ ({
        row0: 4,
        metricResolver,
        windowOffsetMonths,
      }))
    );
    resolvedManualDc = manualDc;

    const useNbRaw = String(getNbCellVal_(nb, "ym_use_nb_flags", "use_nb_flags", m, ym, "Yes", { windowOffsetMonths }) || "Yes").trim();

    R3[m] = manualRev;
    R5[m] = manualDc;
    R10[m] = isBlankCell_(totalTargetRaw) ? "" : toNumOrZero(totalTargetRaw);
    R12[m] = r12Val;

    /** @type {string | number} */
    let r14 = "";
    if (useTargets) {
      if (!isBlankCell_(totalTargetRaw)) {
        r14 = toNumOrZero(totalTargetRaw) - existingRev;
      } else if (r12Val !== "") {
        r14 = toNumOrZero(r12Val) - existingRev;
      }
    }
    R14[m] = r14;
    R25[m] = useNbRaw;

    const useNbNo = useNbRaw.toLowerCase() === "no";
    const r18 = useNbNo ? 0 : (r14 === "" ? manualRev : (/** @type {number} */ (r14) < 0 ? 0 : /** @type {number} */ (r14)));
    resolvedR18 = r18;
    R18[m] = r18;

    const r20Override = getExplicitNbOverrideCellVal_(nb, "ym_dc_calc_row", "dc_calc_row", m, ym, isCanonicalNbR20Formula_, {
      row0: 19,
      metricResolver,
      windowOffsetMonths,
    });
    const r20 = r20Override.hasOverride
      ? (isBlankCell_(r20Override.value) ? "" : toNumOrZero(r20Override.value))
      : (dcPct === 0 ? "" : r18 * dcPct);
    resolvedR20 = r20 === "" ? 0 : toNumOrZero(r20);
    R20[m] = r20;

    const r23 = useNbNo ? 0 : (r20 === "" ? manualDc : toNumOrZero(r20));
    R23[m] = r23;
    if (dualNbPcts) {
      if (useNbNo || r23 === 0) {
        R23_contractor[m] = 0;
        R23_passthrough[m] = 0;
      } else if (dualNbPcts.totalPct > 0) {
        const cAmt = r23 * (dualNbPcts.contractorPct / dualNbPcts.totalPct);
        R23_contractor[m] = cAmt;
        R23_passthrough[m] = r23 - cAmt;
      } else {
        const dcCfgNb = resolveDirectCostsSettings(tenantKeyInfo);
        R23_contractor[m] = dcCfgNb.useDirectContractorCosts ? r23 : 0;
        R23_passthrough[m] = dcCfgNb.useDirectContractorCosts ? 0 : (dcCfgNb.useDirectPassthroughCosts ? r23 : 0);
      }
    } else {
      R23_contractor[m] = isIncome ? 0 : r23;
      R23_passthrough[m] = isIncome ? r23 : 0;
    }
  }

  return { R3, R5, R10, R12, R14, R18, R20, R23, R23_contractor, R23_passthrough, R25 };
}

// ============================================================================
// 3. OUTGOINGS ENGINE (`Outgoings` tab, verbatim R1..R305)
// ============================================================================

/**
 * Computes all `Outgoings` rollup rows (`R6..R9`, `R111..R123`, `R225..R228`,
 * `R233..R237`, `R242..R250`, `R273`, `R293`, `R304`, `R305`), as well as the
 * exact 36-month contractor (`R12..R111`) and expense (`R125..R226`) vectors needed
 * by `VAT`.
 */
export function computeOutgoingsRollups({
  outgoingItems = [],
  contractorEntries = [],
  paymentTranches = [],
  salariesResult = null,
  calcsRollups = [],
  nbToFindResult = null,
  rechargedByMonth = [],
  actualMonthFlags = null,
  outgoingsExtraMeta = /** @type {Record<string, any>} */ ({}),
  tenantKeyInfo = /** @type {Record<string, any>} */ ({}),
  fyCalendar = undefined,
  allowRunRateContinuation = false,
  windowOffsetMonths = 0,
} = {}) {
  const months = fyCalendar?.months || [];
  const totalMonths = months.length || 36;
  const fyCount = Math.max(3, Math.ceil(totalMonths / 12));
  const isIncome = String(tenantKeyInfo.revenue_or_income_mode || "Revenue").trim().toLowerCase() === "income";
  const isContrDC = String(tenantKeyInfo.direct_costs_mode || "Contractors").trim().toLowerCase() === "contractors";
  const v10Bud = isWave10DirectCostsV2Active(tenantKeyInfo);
  const useGpNo = isNo_(tenantKeyInfo.use_gross_profit_method);
  const v91 = isWave9FormulaV2Active(tenantKeyInfo);
  const v10 = isWave10DirectCostsV2Active(tenantKeyInfo);
  const dcCfgOutg = v10 ? resolveDirectCostsSettings(tenantKeyInfo) : null;
  const vatRate = toNumOrZero(tenantKeyInfo.vat_rate ?? 0.2);
  const profitSharePct = toNumOrZero(tenantKeyInfo.profit_share_pct);
  const profitShareAccrual = String(tenantKeyInfo.profit_share_accrual || "None").trim();
  const profitSharePayment = String(tenantKeyInfo.profit_share_payment || "None").trim();
  const profitShareNone = profitShareAccrual.toLowerCase() === "none";

  const itemsByRowNum = new Map();
  const outgoingsById = new Map();
  const outMonthIdxByYm = new Map();
  for (let mi = 0; mi < months.length; mi++) {
    if (months[mi]?.ym) outMonthIdxByYm.set(months[mi].ym, mi);
  }
  const contractors12_110 = [];
  const expenses125_224 = [];
  const dividendItems = [];
  let row111Item = null;
  let row112Item = null;
  let row118Item = null;
  let row238Item = null;

  for (const it of outgoingItems || []) {
    if (!it) continue;
    if (it.id) outgoingsById.set(it.id, it);
    const rn = Number(it.sheet_row_num);
    const sec = String(it.section || "").trim().toLowerCase();
    if (Number.isInteger(rn) && rn > 0) itemsByRowNum.set(rn, it);
    if (rn === 111 || (sec === "making_up_cos" && rn !== 112)) row111Item = it;
    else if (rn === 112) row112Item = it;
    else if (
      rn === 118 ||
      (((sec === "dividend" || sec === "dividends") &&
        rn !== 117 &&
        rn !== 120 &&
        rn !== 121 &&
        rn !== 122 &&
        rn !== 123))
    ) {
      dividendItems.push(it);
      if (rn === 118 || !row118Item) row118Item = it;
    } else if (rn === 238) row238Item = it;
    else if (sec === "contractor" || sec === "contractors") contractors12_110.push(it);
    else if ((sec === "expense" || sec === "expenses") && rn !== 225 && rn !== 226) expenses125_224.push(it);
    else if (!sec) {
      if (rn >= 12 && rn <= 110) contractors12_110.push(it);
      else if (rn >= 125 && rn <= 224) expenses125_224.push(it);
    }
  }
  const outgoingsSemanticCtx = { itemsById: outgoingsById, monthIdxByYm: outMonthIdxByYm, tenantKeyInfo, windowOffsetMonths };

  // Fallback by section when sheet_row_num wasn't set symmetrically (never let R117 override R118)
  if (!row118Item) {
    row118Item =
      (outgoingItems || []).find(
        (r) => r && r.section === "dividend" && (r.sheet_row_num == null || Number(r.sheet_row_num) === 118)
      ) || null;
  }
  if (dividendItems.length === 0 && row118Item) {
    dividendItems.push(row118Item);
  }

  const a112 = toNumOrZero(row112Item?.raw_scalars?.["0"] ?? row112Item?.name ?? 0);
  const row111HasCustomDel =
    row111Item?.raw_scalars &&
    Object.prototype.hasOwnProperty.call(row111Item.raw_scalars, "4") &&
    !isBlankCell_(row111Item.raw_scalars["4"]) &&
    !String(row111Item?.custom_formulas?.["4"] || "").trim().startsWith("=");
  const del111 = a112 === 0 ? 0 : (row111HasCustomDel ? toNumOrZero(row111Item.delivery_pct ?? 1) : 1);
  const del118 = row118Item ? toNumOrZero(row118Item.delivery_pct ?? 0.5) : 0.5;
  const rechargedDelPct = isBlankCell_(tenantKeyInfo?.recharged_expenses_delivery_pct)
    ? 1
    : toNumOrZero(tenantKeyInfo.recharged_expenses_delivery_pct);

  // Pre-resolve every contractor (section='contractor' + R12..R110) and expense (section='expense' + R125..R224) monthly vector once
  const bridgeOffForRunRate = String(tenantKeyInfo?.sheet_bridge_mode || "live").trim().toLowerCase() === "off";
  const winOffForRunRate = bridgeOffForRunRate ? 0 : Math.max(0, Math.trunc(Number(windowOffsetMonths) || 0));
  const minRunRateStartFy = 3 + Math.floor(winOffForRunRate / 12);

  const resolveListVectors = (list) =>
    list.map((it) => {
      const vals = zerosN(totalMonths);
      const fyHasExplicit = new Array(fyCount).fill(false);
      for (let m = 0; m < totalMonths; m++) {
        const cell = resolveMonthlyLineCell_(it, m, months[m]?.ym || "", { semanticCtx: outgoingsSemanticCtx, windowOffsetMonths });
        vals[m] = cell.value;
        if (!cell.isBlank || cell.value !== 0) {
          const fyIdx = Math.floor(m / 12);
          if (fyIdx < fyCount) fyHasExplicit[fyIdx] = true;
        }
      }
      if (allowRunRateContinuation && fyCount > 3 && !isSystemManagedCommissionOutgoingRow(it)) {
        let lastPopFy = -1;
        for (let fy = 0; fy < fyCount; fy++) {
          if (fyHasExplicit[fy]) lastPopFy = fy;
        }
        if (lastPopFy >= 0) {
          const tailVal = toNumOrZero(vals[(lastPopFy + 1) * 12 - 1]);
          if (tailVal !== 0) {
            for (let fy = Math.max(minRunRateStartFy, lastPopFy + 1); fy < fyCount; fy++) {
              const s = fy * 12;
              const e = Math.min(s + 12, totalMonths);
              for (let m = s; m < e; m++) vals[m] = tailVal;
            }
          }
        }
      }
      // Blank Outgoings!F12:F111 evaluates to 0 in SUMPRODUCT / M0 formulas (never default blank to 1)
      const colFRaw = it?.raw_scalars?.["5"];
      const colF = isBlankCell_(colFRaw) ? 0 : toNumOrZero(colFRaw);
      const parsedSheetRow = Number(it?.sheet_row_num);
      const vatYes = isYes_(it.vat_applicable);
      const invTiming = String(it.invoice_timing || "Curr").trim();
      const payTiming = String(it.payment_timing || "Curr").trim();
      const cashSchedule = extractOutgoingCashSchedule(it);
      const hasCustomCashOrVat =
        cashSchedule.cashScheduleMode !== "follow_pnl" ||
        cashSchedule.effectiveVatRate !== null;
      const cashVatResolved = hasCustomCashOrVat
        ? resolveOutgoingMonthlyCashAndVatVectors({
            vals,
            totalMonths,
            fyMonths: months,
            payTiming,
            invTiming,
            vatYes,
            tenantVatRate: vatRate,
            schedule: cashSchedule,
          })
        : null;
      return {
        item: it,
        sheetRowNum: it?.sheet_row_num != null && Number.isInteger(parsedSheetRow) && parsedSheetRow > 0 ? parsedSheetRow : null,
        name: String(it.name || ""),
        vatYes,
        invTiming,
        payTiming,
        delPct: toNumOrZero(it.delivery_pct),
        isEmployeeCommissionExpense: isEmployeeCommissionOutgoingRow(it),
        cashSchedule,
        hasCustomCashOrVat: Boolean(cashVatResolved?.hasCustomCashOrVat),
        effectiveVatRate: cashVatResolved ? cashVatResolved.effectiveRate : null,
        grossCashOut: cashVatResolved ? cashVatResolved.grossCashOut : null,
        cashVat: cashVatResolved ? cashVatResolved.cashVat : null,
        accrualVat: cashVatResolved ? cashVatResolved.accrualVat : null,
        colF,
        vals,
      };
    });

  const resolvedContr12_110 = resolveListVectors(contractors12_110);
  const resolvedExp125_224 = resolveListVectors(expenses125_224);
  const resolvedDividends = dividendItems.map((it) => {
    const vals = zerosN(totalMonths);
    for (let m = 0; m < totalMonths; m++) {
      vals[m] = resolveMonthlyLineCell_(it, m, months[m]?.ym || "", {
        semanticCtx: outgoingsSemanticCtx,
        windowOffsetMonths,
      }).value;
    }
    const parsedSheetRow = Number(it?.sheet_row_num);
    return {
      item: it,
      sheetRowNum:
        it?.sheet_row_num != null && Number.isInteger(parsedSheetRow) && parsedSheetRow > 0
          ? parsedSheetRow
          : null,
      name: String(it?.name || ""),
      delPct: toNumOrZero(it?.delivery_pct ?? 0.5),
      vals,
    };
  });

  const nonOpInByMonth = outgoingsExtraMeta?.nonOpIncomeByMonth || zerosN(totalMonths);
  const nonOpOutByMonth = outgoingsExtraMeta?.nonOpExpenseByMonth || zerosN(totalMonths);
  const r300JsonByMonth = outgoingsExtraMeta?.r300JsonByMonth || blanksN(totalMonths);
  const r304Raw = outgoingsExtraMeta?.actualVatCashByMonth || blanksN(totalMonths);
  const r305Raw = outgoingsExtraMeta?.actualVatAccrualByMonth || blanksN(totalMonths);
  const r304ByMonth = Array.from({ length: totalMonths }, (_, m) => (m < r304Raw.length ? r304Raw[m] : ""));
  const r305ByMonth = Array.from({ length: totalMonths }, (_, m) => (m < r305Raw.length ? r305Raw[m] : ""));

  const rowValuesBySheetNum = new Map();
  const rowValuesByItemId = new Map();
  for (const rc of resolvedContr12_110) {
    if (rc.sheetRowNum !== null) rowValuesBySheetNum.set(rc.sheetRowNum, rc.vals);
    if (rc.item?.id) rowValuesByItemId.set(rc.item.id, rc.vals);
  }
  for (const re of resolvedExp125_224) {
    if (re.sheetRowNum !== null) rowValuesBySheetNum.set(re.sheetRowNum, re.vals);
    if (re.item?.id) rowValuesByItemId.set(re.item.id, re.vals);
  }
  for (const rd of resolvedDividends) {
    if (rd.sheetRowNum !== null) rowValuesBySheetNum.set(rd.sheetRowNum, rd.vals);
    if (rd.item?.id) rowValuesByItemId.set(rd.item.id, rd.vals);
  }

  const salRollups = salariesResult?.monthlyRollups || [];

  // Output arrays
  const R6 = zerosN(totalMonths);
  const R7 = blanksN(totalMonths);
  const R8 = zerosN(totalMonths);
  const R9 = zerosN(totalMonths);
  const R111 = a112 === 0 ? blanksN(totalMonths) : zerosN(totalMonths);
  const R112HardZero = new Array(totalMonths).fill(false);
  const R113 = zerosN(totalMonths);
  const R114 = blanksN(totalMonths);
  const R116 = a112 === 0 ? blanksN(totalMonths) : zerosN(totalMonths);
  const R118 = zerosN(totalMonths);
  const divDelByMonth = zerosN(totalMonths);
  const divNonDelByMonth = zerosN(totalMonths);
  const R120 = zerosN(totalMonths);
  const R121 = blanksN(totalMonths);
  const R122 = zerosN(totalMonths);
  const R123 = blanksN(totalMonths);
  const R225 = zerosN(totalMonths);
  const R226 = zerosN(totalMonths);
  const R227 = zerosN(totalMonths);
  const R228 = blanksN(totalMonths);
  const R233 = zerosN(totalMonths);
  const R234 = profitShareNone ? blanksN(totalMonths) : zerosN(totalMonths);
  const R235 = zerosN(totalMonths);
  const R236 = zerosN(totalMonths);
  const R237 = profitShareNone ? blanksN(totalMonths) : zerosN(totalMonths);
  const R238 = blanksN(totalMonths);
  const profitShareReleaseTotal = zerosN(totalMonths);
  const profitShareReleaseDel = zerosN(totalMonths);
  const profitShareReleaseNonDel = zerosN(totalMonths);
  const profitShareCashByMonth = zerosN(totalMonths);
  const psMode = String(profitSharePayment || "").trim().toLowerCase();
  const psYearlyMatch = /^yearly\s*m\s*(\d{1,2})$/i.exec(psMode);
  const psUnifiedOffset = psYearlyMatch
    ? (() => {
        const n = Number(psYearlyMatch[1]);
        return n >= 12 && n <= 24 ? n - 12 : -1;
      })()
    : -1;
  if (row238Item) {
    for (let m = 0; m < totalMonths; m++) {
      const ym = months[m]?.ym || "";
      const rel = toNumOrZero(resolveMonthlyLineCell_(row238Item, m, ym, { semanticCtx: outgoingsSemanticCtx, windowOffsetMonths }).value);
      profitShareReleaseTotal[m] = rel;
      if (Math.abs(rel) > 1e-9) R238[m] = rel;
    }
  }
  const R242 = zerosN(totalMonths);
  const R245 = zerosN(totalMonths);
  const R246 = zerosN(totalMonths);
  const R247 = zerosN(totalMonths);
  const R250 = zerosN(totalMonths);
  const R273 = zerosN(totalMonths);
  const R293 = zerosN(totalMonths);

  const { contractorCashByMonth: R243 } = computeContractorCashScheduleFromEntries({
    contractorEntries,
    outgoingItems,
    tenantKeyInfo,
    fyCalendar,
    windowOffsetMonths,
    paymentTranches,
  });

  for (let m = 0; m < totalMonths; m++) {
    const ym = months[m]?.ym || "";
    const sr = salRollups[m] || {};
    const c = calcsRollups[m] || {};
    const nb18 = toNumOrZero(nbToFindResult?.R18?.[m]);
    const nb23 = toNumOrZero(nbToFindResult?.R23?.[m]);

    const rawR6 = useGpNo
      ? toNumOrZero(sr.grossStaffCost) - toNumOrZero(sr.statutoryRecoveryClaimed)
      : toNumOrZero(sr.netDeliveryStaffCost);
    const rawR7 = useGpNo ? 0 : toNumOrZero(sr.netNonDeliveryStaffCost);
    const release = toNumOrZero(profitShareReleaseTotal[m]);
    let r6 = rawR6;
    let r7 = useGpNo ? "" : rawR7;
    if (Math.abs(release) > 1e-9) {
      // Attribute accrual release across delivery / non-delivery using the source FY's accrued profit share split
      const curFy = Math.floor(m / 12);
      let accStart = 0;
      let accEnd = m;
      if (psUnifiedOffset === 0 && m % 12 === 11) {
        accStart = curFy * 12;
        accEnd = curFy * 12 + 11;
      } else if (curFy >= 1) {
        accStart = (curFy - 1) * 12;
        accEnd = curFy * 12;
      }
      let accTot = 0;
      let accDel = 0;
      for (let i = accStart; i < accEnd; i++) {
        accTot += toNumOrZero(R234[i]);
        accDel += toNumOrZero(R235[i]);
      }
      let delRatio = 1;
      if (Math.abs(accTot) > 1e-9 && Number.isFinite(accDel / accTot)) {
        delRatio = Math.max(0, Math.min(1, accDel / accTot));
      } else if (rawR6 + rawR7 > 0) {
        delRatio = Math.max(0, Math.min(1, rawR6 / (rawR6 + rawR7)));
      }
      if (useGpNo) {
        profitShareReleaseDel[m] = release;
        profitShareReleaseNonDel[m] = 0;
        r6 = rawR6 - release;
        r7 = "";
      } else {
        const relDel = release * delRatio;
        const relNonDel = release - relDel;
        profitShareReleaseDel[m] = relDel;
        profitShareReleaseNonDel[m] = relNonDel;
        r6 = rawR6 - relDel;
        r7 = rawR7 - relNonDel;
      }
    }
    let empCommReclassSum = 0;
    let empCommReclassDel = 0;
    let empCommReclassNonDel = 0;
    for (const re of resolvedExp125_224) {
      if (!re.isEmployeeCommissionExpense) continue;
      const v = toNumOrZero(re.vals[m]);
      empCommReclassSum += v;
      empCommReclassDel += v * re.delPct;
      empCommReclassNonDel += v * (1 - re.delPct);
    }
    if (useGpNo) {
      r6 = r6 - empCommReclassSum;
      r7 = "";
    } else {
      r6 = r6 - empCommReclassDel;
      r7 = toNumOrZero(r7) - empCommReclassNonDel;
    }
    const r7Num = toNumOrZero(r7);
    R6[m] = r6;
    R7[m] = r7;

    const confRev = toNumOrZero(c.confirmed_revenue);
    const confDc = toNumOrZero(c.confirmed_direct_costs);
    const confContrDc = v10 ? (dcCfgOutg.useDirectContractorCosts ? toNumOrZero(c.confirmed_contractor_costs) : 0) : (isIncome ? 0 : isContrDC ? confDc : 0);
    const confPtDc = v10 ? toNumOrZero(c.confirmed_passthrough_costs) : (isIncome || !isContrDC ? confDc : 0);
    const pipeRev = toNumOrZero(c.pipeline_revenue);
    const pipeDc = toNumOrZero(c.pipeline_direct_costs);
    const pipeContrDc = v10 ? (dcCfgOutg.useDirectContractorCosts ? toNumOrZero(c.pipeline_contractor_costs) : 0) : (isIncome ? 0 : isContrDC ? pipeDc : 0);
    const pipePtDc = v10 ? toNumOrZero(c.pipeline_passthrough_costs) : (isIncome || !isContrDC ? pipeDc : 0);
    const nbContrDc = v10 ? toNumOrZero(nbToFindResult?.R23_contractor?.[m]) : (isIncome ? 0 : isContrDC ? nb23 : 0);
    const nbPtDc = v10 ? toNumOrZero(nbToFindResult?.R23_passthrough?.[m]) : (isIncome || !isContrDC ? nb23 : 0);
    const perfR18 = v10 ? confPtDc + pipePtDc + nbPtDc : confDc + pipeDc + nb23;
    R9[m] = v10 ? confContrDc + pipeContrDc + nbContrDc : (isIncome ? 0 : (isContrDC ? perfR18 : 0));

    let r118 = 0;
    let divDelTotal = 0;
    for (const rd of resolvedDividends) {
      const dv = toNumOrZero(rd.vals[m]);
      r118 += dv;
      divDelTotal += dv * rd.delPct;
    }
    const divNonDelTotal = r118 - divDelTotal;
    divDelByMonth[m] = divDelTotal;
    divNonDelByMonth[m] = divNonDelTotal;
    R118[m] = r118;
    R120[m] = useGpNo ? r118 : divDelTotal;
    R121[m] = useGpNo ? "" : divNonDelTotal;

    // Recharged expenses & Other expenses R225..R228 (`recoveryRow226ByMonth` is already negated)
    const r226 = toNumOrZero(rechargedByMonth[m]);
    const isForecastM = String(actualMonthFlags?.[m] || "Forecast").trim().toLowerCase() !== "actual";
    const r300Blank = isBlankCell_(r300JsonByMonth[m]);
    const r225 = isForecastM && r300Blank ? -r226 : 0;
    R225[m] = r225;
    R226[m] = r226;

    let expSum = 0;
    let expDel = 0;
    let expNonDel = 0;
    for (const re of resolvedExp125_224) {
      const v = re.vals[m];
      expSum += v;
      expDel += v * re.delPct;
      expNonDel += v * (1 - re.delPct);
    }
    const r227 = useGpNo ? expSum + r225 + r226 : expDel + (r225 + r226) * rechargedDelPct;
    const r228 = useGpNo ? "" : expNonDel + (r225 + r226) * (1 - rechargedDelPct);
    R227[m] = r227;
    R228[m] = r228;

    // Dashboard invariants needed inside Outgoings R111 & R233
    const perfR26 = v10
      ? (isIncome ? (confRev - confPtDc) + (pipeRev - pipePtDc) + (nb18 - nbPtDc) : confRev + pipeRev + nb18)
      : (isIncome ? (confRev - confDc) + (pipeRev - pipeDc) + (nb18 - nb23) : confRev + pipeRev + nb18);
    const dashR9 = perfR26;
    const dashR4 = v10
      ? (isIncome ? confRev - confPtDc : confRev)
      : (isIncome ? confRev - confDc : confRev);
    const dashR13 = v10
      ? (useGpNo ? 0 : (isIncome ? r227 : perfR18))
      : (useGpNo ? 0 : (isIncome || isContrDC ? r227 : perfR18));
    const dashR14 = v10
      ? (useGpNo ? 0 : (isIncome ? 0 : r227))
      : (useGpNo ? 0 : (isIncome || isContrDC ? 0 : r227));
    const dashR24 = v10
      ? (useGpNo ? (isIncome ? r227 : r227 + perfR18) : toNumOrZero(r228))
      : (useGpNo ? (isIncome || isContrDC ? r227 : r227 + perfR18) : toNumOrZero(r228));

    // Contractor R12..R110 sums
    let cSum = 0;
    let cDel = 0;
    let cNonDel = 0;
    for (const rc of resolvedContr12_110) {
      const v = rc.vals[m];
      cSum += v;
      cDel += v * rc.delPct;
      cNonDel += v * (1 - rc.delPct);
    }

    // Check Outgoings!G112:AX112 "ZERO" gate
    const r112Cell = row112Item ? resolveMonthlyLineCell_(row112Item, m, ym, { windowOffsetMonths }).raw : "";
    const isZeroFlag = String(r112Cell || "").trim().toUpperCase() === "ZERO";
    R112HardZero[m] = isZeroFlag;
    const makingUpActive = (!v91 || !useGpNo) && a112 !== 0 && !isZeroFlag;

    // Fixed-point solve circular dependency R111 <-> R233..R236
    let r111Val = 0;
    let r235Val = 0;
    let r233Val = 0;
    let r234Val = 0;
    let r236Val = 0;
    let r113Val = 0;
    let r114Val = 0;

    for (let iter = 0; iter < 60; iter++) {
      r113Val = useGpNo ? cSum + r111Val : cDel + r111Val * del111;
      r114Val = useGpNo ? 0 : cNonDel + r111Val * (1 - del111);
      r233Val = dashR9 - dashR13 - dashR14 - dashR24 - r6 - r7Num - R9[m] - r113Val - r114Val - r118;
      r234Val = profitShareNone ? 0 : r233Val * profitSharePct;
      const salTot = r6 + r7Num;
      const next235 = salTot === 0 ? 0 : r234Val * (r6 / salTot);
      r236Val = salTot === 0 ? 0 : r234Val * (r7Num / salTot);

      let next111 = 0;
      if (makingUpActive) {
        const raw111 =
          dashR9 * a112 - dashR13 - dashR14 - r6 - R9[m] - next235 - cDel - divDelTotal;
        next111 = raw111 < 0 ? 0 : raw111;
      }

      if (Math.abs(next111 - r111Val) < 1e-11 && Math.abs(next235 - r235Val) < 1e-11) {
        r111Val = next111;
        r235Val = next235;
        r113Val = useGpNo ? cSum + r111Val : cDel + r111Val * del111;
        r114Val = useGpNo ? 0 : cNonDel + r111Val * (1 - del111);
        r233Val = dashR9 - dashR13 - dashR14 - dashR24 - r6 - r7Num - R9[m] - r113Val - r114Val - r118;
        r234Val = profitShareNone ? 0 : r233Val * profitSharePct;
        r236Val = salTot === 0 ? 0 : r234Val * (r7Num / salTot);
        break;
      }
      r111Val = next111;
      r235Val = next235;
    }

    R111[m] = a112 === 0 ? "" : r111Val;
    R113[m] = r113Val;
    R114[m] = useGpNo ? "" : r114Val;
    R233[m] = r233Val;
    R234[m] = profitShareNone ? "" : r234Val;
    R235[m] = r235Val;
    R236[m] = r236Val;

    R122[m] = useGpNo ? r6 + R9[m] + r113Val + r118 + (profitShareNone ? 0 : r234Val) : r6 + R9[m] + r113Val + R120[m] + r235Val;
    R123[m] = useGpNo ? "" : r7Num + r114Val + divNonDelTotal + r236Val;

    // Verbatim Outgoings!R237 & Outgoings!R245 / R116 (confirmed only)
    const confDcExpr = v10
      ? (isIncome ? dashR13 + confContrDc : confContrDc + confPtDc + dashR14)
      : (isIncome ? dashR13 : confDc + (isContrDC ? dashR13 : dashR14));
    const innerBase = dashR4 * a112 - confDcExpr - r6 - cDel - divDelTotal;
    const innerPos = innerBase < 0 ? 0 : innerBase;
    const confProfit = dashR4 - confDcExpr - dashR24 - r6 - r7Num - cDel - cNonDel - r118 - innerPos;

    R237[m] = profitShareNone ? "" : confProfit * profitSharePct;

    let r245Val = 0;
    // Verbatim Google Sheets `if(AL$111=0, 0, ...)`: blank "" !== 0 in bridge-live mode; pure-relational bridgeOff uses numeric 0 check
    const isBridgeOffRow = String(tenantKeyInfo?.sheet_bridge_mode || "live").trim().toLowerCase() === "off";
    const r111ActiveFor245 = isBridgeOffRow ? Math.abs(toNumOrZero(R111[m])) > 1e-9 : R111[m] !== 0;
    if (r111ActiveFor245) {
      const psFactor = r6 + r7Num === 0 ? 1 : profitSharePct * (r6 / (r6 + r7Num));
      const raw245 = innerBase - confProfit * psFactor;
      r245Val = raw245 < 0 ? 0 : raw245;
    }
    R245[m] = r245Val;
    R116[m] = a112 === 0 ? "" : r245Val;

    R273[m] = toNumOrZero(nonOpInByMonth[m]);
    R293[m] = toNumOrZero(nonOpOutByMonth[m]);
  }

  // Row 8: Total amount leaving bank incl Profit Share payments (`$T$234`, `$AI$234`, `$AX$234` across YearlyM12..YearlyM18),
  // offset by any accrued profit share released via actual payroll imports (Row 238)
  const fyPsTotals = Array.from({ length: fyCount }, (_, fy) =>
    sumRange36(R234, fy * 12, Math.min((fy + 1) * 12, totalMonths))
  );
  const releasedBySourceFy = Array.from({ length: fyCount }, (_, fy) => {
    const winStart = psUnifiedOffset === 0 ? fy * 12 : (fy + 1) * 12;
    const winEnd = Math.min(totalMonths, winStart + 12);
    if (winStart >= winEnd) return 0;
    return sumRange36(profitShareReleaseTotal, winStart, winEnd);
  });
  const bridgeOff = String(tenantKeyInfo.sheet_bridge_mode || "live").trim().toLowerCase() === "off";
  const effectiveFyPsPay = (fyIdx) => {
    const accrued = fyPsTotals[fyIdx] || 0;
    const released = releasedBySourceFy[fyIdx] || 0;
    if (bridgeOff) {
      if (accrued <= 0) return 0;
      return Math.max(0, accrued - Math.max(0, released));
    }
    // Verbatim live Google Sheet Bridge parity (Outgoings!R8):
    // =IF($AI$234>0, MAX(0,$AI$234-$AX$238), IF($AX$238>0, 0, $AI$234))
    if (Math.abs(released) <= 1e-9) return accrued;
    if (accrued > 0) return Math.max(0, accrued - released);
    return released > 0 ? 0 : accrued;
  };
  const isPsMonthly = psMode === "monthly";
  for (let m = 0; m < totalMonths; m++) {
    const baseSalCash = toNumOrZero(salRollups[m]?.totalSalariesCash);
    let psPay = 0;
    if (!profitShareNone && profitSharePct > 0) {
      if (isPsMonthly) {
        const relM = Math.max(0, toNumOrZero(profitShareReleaseTotal[m]));
        psPay = Math.max(0, toNumOrZero(R234[m]) - relM);
      } else if (psUnifiedOffset >= 0) {
        // Standardized uniform payout schedule across all FYs & rolling horizons (M-1 / H-4):
        // FY fy pays in month fy * 12 + 11 + psUnifiedOffset (YearlyM12..YearlyM24).
        for (let fy = 0; fy < fyCount; fy++) {
          if (m === fy * 12 + 11 + psUnifiedOffset) {
            psPay += effectiveFyPsPay(fy);
          }
        }
      }
    }
    profitShareCashByMonth[m] = psPay;
    R8[m] = baseSalCash + psPay;
  }

  // Contractors R242, R246, R247 & Other expenses R250 (cash timing across Curr/Next)
  const row111HasCustomVat =
    row111Item?.raw_scalars &&
    Object.prototype.hasOwnProperty.call(row111Item.raw_scalars, "1") &&
    !isBlankCell_(row111Item.raw_scalars["1"]) &&
    !String(row111Item?.custom_formulas?.["1"] || "").trim().startsWith("=");
  const row111VatYes = a112 === 0 ? false : (row111HasCustomVat ? isYes_(row111Item?.vat_applicable) : true);
  const row111HasCustomPay =
    row111Item?.raw_scalars &&
    Object.prototype.hasOwnProperty.call(row111Item.raw_scalars, "3") &&
    !isBlankCell_(row111Item.raw_scalars["3"]) &&
    !String(row111Item?.custom_formulas?.["3"] || "").trim().startsWith("=");
  const row111PayTiming = a112 === 0 ? "Curr" : (row111HasCustomPay ? String(row111Item.payment_timing || "Next").trim() : "Next");
  const row111HasCustomInv =
    row111Item?.raw_scalars &&
    Object.prototype.hasOwnProperty.call(row111Item.raw_scalars, "2") &&
    !isBlankCell_(row111Item.raw_scalars["2"]) &&
    !String(row111Item?.custom_formulas?.["2"] || "").trim().startsWith("=");
  const row111InvTiming = a112 === 0 ? "Curr" : (row111HasCustomInv ? String(row111Item.invoice_timing || "Curr").trim() : "Curr");
  const vatMult111 = row111VatYes ? 1 + vatRate : 1;
  const pay111Next = row111PayTiming === "Next";
  const row111ColFRaw = row111Item?.raw_scalars?.["5"];
  const row111ColF = isBlankCell_(row111ColFRaw) ? 0 : toNumOrZero(row111ColFRaw);

  // Include R111 alongside R12..R110 for R242 (`G$12:G$111`)
  const contr12_111ForCash = [
    ...resolvedContr12_110,
    {
      vatYes: row111VatYes,
      payTiming: row111PayTiming,
      invTiming: row111InvTiming,
      colF: row111ColF,
      vals: R111.map(toNumOrZero),
    },
  ];

  // Include R225 & R226 alongside R125..R224 for R250 (`G$125:G$226`)
  const row225Item = itemsByRowNum.get(225);
  const row226Item = itemsByRowNum.get(226);
  const r226PayRaw =
    row226Item?.raw_scalars && Object.prototype.hasOwnProperty.call(row226Item.raw_scalars, "3")
      ? row226Item.raw_scalars["3"]
      : "";
  const r226InvRaw =
    row226Item?.raw_scalars && Object.prototype.hasOwnProperty.call(row226Item.raw_scalars, "2")
      ? row226Item.raw_scalars["2"]
      : "";
  const exp125_226ForCash = [
    ...resolvedExp125_224,
    {
      name: String(row225Item?.name || "Recharged expenses (forecast)"),
      vatYes: row225Item ? isYes_(row225Item.vat_applicable) : true,
      payTiming: String(row225Item?.payment_timing || "Curr").trim(),
      invTiming: String(row225Item?.invoice_timing || "Curr").trim(),
      vals: R225,
    },
    {
      name: String(row226Item?.name || "Recharged expenses recovery"),
      vatYes: row226Item ? isYes_(row226Item.vat_applicable) : false,
      payTiming: String(r226PayRaw ?? "").trim(),
      invTiming: String(r226InvRaw ?? "").trim(),
      vals: R226,
    },
  ];

  for (let m = 0; m < totalMonths; m++) {
    let r242 = 0;
    for (const rc of contr12_111ForCash) {
      if (rc.hasCustomCashOrVat && Array.isArray(rc.grossCashOut)) {
        r242 += toNumOrZero(rc.grossCashOut[m]);
        continue;
      }
      const vm = rc.vatYes ? 1 + vatRate : 1;
      if (rc.payTiming === "Curr") {
        r242 += m === 0 ? rc.vals[0] * vm * rc.colF : rc.vals[m] * vm;
      } else if (m > 0) {
        // Outgoings!R242 uses `$D<>"Curr"` for the prior-month lagged payout
        r242 += rc.vals[m - 1] * vm;
      }
    }
    R242[m] = r242;

    let adj111 = 0;
    if (m === 0) {
      adj111 = pay111Next ? 0 : (toNumOrZero(R111[0]) - toNumOrZero(R245[0])) * vatMult111;
    } else {
      const srcIdx = pay111Next ? m - 1 : m;
      adj111 = (toNumOrZero(R111[srcIdx]) - toNumOrZero(R245[srcIdx])) * vatMult111;
    }
    R246[m] = R242[m] - adj111;
    R247[m] = toNumOrZero(R243[m]) - adj111;

    let r250 = 0;
    for (const re of exp125_226ForCash) {
      // Exact Google Sheets case-sensitive `REGEXMATCH($A, "Depreciation")` in bridge-live mode; case-insensitive in bridgeOff
      if (bridgeOff ? /depreciation/i.test(re.name) : re.name.includes("Depreciation")) continue;
      // Cash-neutral reclassified employee commissions (cash stays on Salaries / Cash!R8)
      if (re.isEmployeeCommissionExpense) continue;
      if (re.hasCustomCashOrVat && Array.isArray(re.grossCashOut)) {
        r250 += toNumOrZero(re.grossCashOut[m]);
        continue;
      }
      const vm = re.vatYes ? 1 + vatRate : 1;
      if (re.payTiming === "Curr") {
        r250 += re.vals[m] * vm;
      } else if (re.payTiming === "Next" && m > 0) {
        // Note: R250 checks `$D="Next"` (so blank `payTiming` like R226 yields 0)
        r250 += re.vals[m - 1] * vm;
      }
    }
    R250[m] = r250;
  }

  return {
    R6, R7, R8, R9,
    R111, R112HardZero, R113, R114, R116, R118, R120, R121, R122, R123,
    R225, R226, R227, R228,
    R233, R234, R235, R236, R237, R238,
    profitShareReleaseTotal,
    profitShareReleaseDel,
    profitShareReleaseNonDel,
    profitShareCashByMonth,
    fyPsTotals,
    releasedBySourceFy,
    R242, R243, R245, R246, R247, R250,
    R273, R293,
    R304: r304ByMonth,
    R305: r305ByMonth,
    rowValuesBySheetNum,
    rowValuesByItemId,
    contr12_111ForCash,
    exp125_226ForCash,
    a112,
    del111,
    row111VatYes,
    row111PayTiming,
    row111InvTiming,
    del118,
    divDelByMonth,
    divNonDelByMonth,
    dividendItemsCount: dividendItems.length,
    rechargedDelPct,
  };
}
