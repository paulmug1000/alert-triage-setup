/**
 * Semantic Cash Grid Row Identifiers
 *
 * Maps canonical 1-indexed Cash tab rows (2..38 and 43..76) to opaque semantic
 * keys (`t1_*` / `t2_*`) so non-admin clients never need raw spreadsheet row
 * numbers or cell coordinates, while relational & Sheets writers can resolve
 * targets cleanly without coordinate leakage.
 */

import { isCashCellEditable } from "./helpers.js";

export const CASH_ACTUAL_CLOSING_ROW_KEY = "t1_actual_closing_balance";

export const CASH_T2_MIRROR_ROWS = [
  [7, 49],
  [9, 51],
  [11, 53],
  [13, 55],
  [15, 57],
  [17, 59],
  [20, 62],
  [22, 64],
  [25, 67],
  [27, 69],
  [29, 71],
  [30, 72],
];

const ADJUSTMENT_ROW_NUMS = new Set([7, 9, 11, 13, 15, 17, 20, 22, 25, 27, 29, 30]);

const SPECIAL_ROW_KEYS = {
  4: "t1_opening_balance",
  32: "t1_net_cash_movement",
  33: "t1_spacer_33",
  34: "t1_closing_balance",
  35: "t1_spacer_35",
  36: CASH_ACTUAL_CLOSING_ROW_KEY,
  37: "t1_difference",
  38: "t1_footer_38",
  45: "t2_opening_balance",
  74: "t2_net_cash_movement",
  75: "t2_spacer_75",
  76: "t2_closing_balance",
};

const ROW_NUM_TO_KEY = new Map();
const KEY_TO_ROW_NUM = new Map();

for (let r = 2; r <= 38; r++) {
  const key = SPECIAL_ROW_KEYS[r] || (r < 4 ? `t1_hdr_${r}` : `t1_item_${r}`);
  ROW_NUM_TO_KEY.set(r, key);
  KEY_TO_ROW_NUM.set(key, r);
}

for (let r = 43; r <= 76; r++) {
  const key = SPECIAL_ROW_KEYS[r] || (r < 45 ? `t2_hdr_${r}` : `t2_item_${r}`);
  ROW_NUM_TO_KEY.set(r, key);
  KEY_TO_ROW_NUM.set(key, r);
}

const MIRROR_DEST_TO_SRC_KEY = new Map();
export const CASH_T2_MIRROR_KEY_PAIRS = CASH_T2_MIRROR_ROWS.map(([srcNum, destNum]) => {
  const srcKey = ROW_NUM_TO_KEY.get(srcNum);
  const destKey = ROW_NUM_TO_KEY.get(destNum);
  MIRROR_DEST_TO_SRC_KEY.set(destKey, srcKey);
  return [srcKey, destKey];
});

export function cashRowNumToKey(rowNum) {
  const n = parseInt(rowNum, 10);
  if (!Number.isInteger(n)) return "";
  return ROW_NUM_TO_KEY.get(n) || "";
}

export function resolveCashRowKeyToNum(rowKey) {
  if (!rowKey || typeof rowKey !== "string") return NaN;
  const trimmed = rowKey.trim();
  if (KEY_TO_ROW_NUM.has(trimmed)) return KEY_TO_ROW_NUM.get(trimmed);
  return NaN;
}

export function getCashRowMeta(rowNum) {
  const n = parseInt(rowNum, 10);
  const rowKey = cashRowNumToKey(n);
  const tableSection = n >= 43 ? "t2" : "t1";

  let rowRole = "item";
  if (n === 4 || n === 45) rowRole = "opening_balance";
  else if (n === 32 || n === 74) rowRole = "net_cash_movement";
  else if (n === 34 || n === 76) rowRole = "closing_balance";
  else if (n === 36) rowRole = "actual_closing_balance";
  else if (n === 37) rowRole = "difference";
  else if (n === 33 || n === 35 || n === 75) rowRole = "spacer";
  else if (n < 4 || n === 38 || n === 43 || n === 44) rowRole = "header";

  const isMovementLine = (n >= 5 && n <= 31) || (n >= 46 && n <= 73);
  const isAdjustmentLine = ADJUSTMENT_ROW_NUMS.has(n);
  const mirrorSourceKey = MIRROR_DEST_TO_SRC_KEY.get(rowKey) || null;

  return {
    rowKey,
    rowRole,
    tableSection,
    isMovementLine,
    isAdjustmentLine,
    isManualOverrideNote: n === 29 || n === 30,
    mirrorSourceKey,
  };
}

export function isCashCellEditableByRowKey(rowKey, colIdx) {
  const n = resolveCashRowKeyToNum(rowKey);
  if (!Number.isInteger(n)) return false;
  return isCashCellEditable(n, colIdx);
}

export const CASH_PAYROLL_DIVIDEND_METRIC_KEYS = new Set([
  "salaries_outgoing",
  "salaries_adjustment",
  "dividends_outgoing",
  "dividends_adjustment",
]);

const CASH_SEMANTIC_BY_ROW = new Map([
  [4, { metricKey: "opening_balance", categoryKey: "opening", isAdjustment: false, sensitivity: null }],
  [6, { metricKey: "confirmed_cash_incoming", categoryKey: "confirmed_inflow", isAdjustment: false, sensitivity: null }],
  [7, { metricKey: "cash_incoming_adjustment", categoryKey: "confirmed_inflow", isAdjustment: true, sensitivity: null }],
  [8, { metricKey: "salaries_outgoing", categoryKey: "salaries", isAdjustment: false, sensitivity: "payroll_or_dividends" }],
  [9, { metricKey: "salaries_adjustment", categoryKey: "salaries", isAdjustment: true, sensitivity: "payroll_or_dividends" }],
  [10, { metricKey: "dividends_outgoing", categoryKey: "dividends", isAdjustment: false, sensitivity: "payroll_or_dividends" }],
  [11, { metricKey: "dividends_adjustment", categoryKey: "dividends", isAdjustment: true, sensitivity: "payroll_or_dividends" }],
  [12, { metricKey: "contractors_outgoing", categoryKey: "contractors", isAdjustment: false, sensitivity: null }],
  [13, { metricKey: "contractors_adjustment", categoryKey: "contractors", isAdjustment: true, sensitivity: null }],
  [14, { metricKey: "direct_costs_outgoing", categoryKey: "direct_costs", isAdjustment: false, sensitivity: null }],
  [15, { metricKey: "direct_costs_adjustment", categoryKey: "direct_costs", isAdjustment: true, sensitivity: null }],
  [16, { metricKey: "other_expenses_outgoing", categoryKey: "other_expenses", isAdjustment: false, sensitivity: null }],
  [17, { metricKey: "other_expenses_adjustment", categoryKey: "other_expenses", isAdjustment: true, sensitivity: null }],
  [19, { metricKey: "corp_tax", categoryKey: "taxes", isAdjustment: false, sensitivity: null }],
  [20, { metricKey: "corp_tax_adjustment", categoryKey: "taxes", isAdjustment: true, sensitivity: null }],
  [21, { metricKey: "vat", categoryKey: "taxes", isAdjustment: false, sensitivity: null }],
  [22, { metricKey: "vat_adjustment", categoryKey: "taxes", isAdjustment: true, sensitivity: null }],
  [23, { metricKey: "vat_secondary", categoryKey: "taxes", isAdjustment: false, sensitivity: null }],
  [24, { metricKey: "non_op_income", categoryKey: "non_op_income", isAdjustment: false, sensitivity: null }],
  [25, { metricKey: "non_op_income_adjustment", categoryKey: "non_op_income", isAdjustment: true, sensitivity: null }],
  [26, { metricKey: "non_op_expenses", categoryKey: "non_op_expenses", isAdjustment: false, sensitivity: null }],
  [27, { metricKey: "non_op_expenses_adjustment", categoryKey: "non_op_expenses", isAdjustment: true, sensitivity: null }],
  [29, { metricKey: "other_cash_movements", categoryKey: "other_movements", isAdjustment: false, sensitivity: null }],
  [30, { metricKey: "other_cash_adjustments", categoryKey: "other_movements", isAdjustment: true, sensitivity: null }],
  [32, { metricKey: "net_cash_movement", categoryKey: "net_movement", isAdjustment: false, sensitivity: null }],
  [34, { metricKey: "closing_balance", categoryKey: "closing", isAdjustment: false, sensitivity: null }],
  [36, { metricKey: "actual_closing_balance", categoryKey: "actual_closing", isAdjustment: false, sensitivity: null }],
  [37, { metricKey: "difference", categoryKey: "difference", isAdjustment: false, sensitivity: null }],
  [45, { metricKey: "opening_balance", categoryKey: "opening", isAdjustment: false, sensitivity: null }],
  [47, { metricKey: "confirmed_cash_incoming", categoryKey: "confirmed_inflow", isAdjustment: false, sensitivity: null }],
  [48, { metricKey: "pipeline_cash_incoming", categoryKey: "pipeline_inflow", isAdjustment: false, sensitivity: null }],
  [49, { metricKey: "cash_incoming_adjustment", categoryKey: "confirmed_inflow", isAdjustment: true, sensitivity: null }],
  [50, { metricKey: "salaries_outgoing", categoryKey: "salaries", isAdjustment: false, sensitivity: "payroll_or_dividends" }],
  [51, { metricKey: "salaries_adjustment", categoryKey: "salaries", isAdjustment: true, sensitivity: "payroll_or_dividends" }],
  [52, { metricKey: "dividends_outgoing", categoryKey: "dividends", isAdjustment: false, sensitivity: "payroll_or_dividends" }],
  [53, { metricKey: "dividends_adjustment", categoryKey: "dividends", isAdjustment: true, sensitivity: "payroll_or_dividends" }],
  [54, { metricKey: "contractors_outgoing", categoryKey: "contractors", isAdjustment: false, sensitivity: null }],
  [55, { metricKey: "contractors_adjustment", categoryKey: "contractors", isAdjustment: true, sensitivity: null }],
  [56, { metricKey: "direct_costs_outgoing", categoryKey: "direct_costs", isAdjustment: false, sensitivity: null }],
  [57, { metricKey: "direct_costs_adjustment", categoryKey: "direct_costs", isAdjustment: true, sensitivity: null }],
  [58, { metricKey: "other_expenses_outgoing", categoryKey: "other_expenses", isAdjustment: false, sensitivity: null }],
  [59, { metricKey: "other_expenses_adjustment", categoryKey: "other_expenses", isAdjustment: true, sensitivity: null }],
  [61, { metricKey: "corp_tax", categoryKey: "taxes", isAdjustment: false, sensitivity: null }],
  [62, { metricKey: "corp_tax_adjustment", categoryKey: "taxes", isAdjustment: true, sensitivity: null }],
  [63, { metricKey: "vat", categoryKey: "taxes", isAdjustment: false, sensitivity: null }],
  [64, { metricKey: "vat_adjustment", categoryKey: "taxes", isAdjustment: true, sensitivity: null }],
  [65, { metricKey: "vat_secondary", categoryKey: "taxes", isAdjustment: false, sensitivity: null }],
  [66, { metricKey: "non_op_income", categoryKey: "non_op_income", isAdjustment: false, sensitivity: null }],
  [67, { metricKey: "non_op_income_adjustment", categoryKey: "non_op_income", isAdjustment: true, sensitivity: null }],
  [68, { metricKey: "non_op_expenses", categoryKey: "non_op_expenses", isAdjustment: false, sensitivity: null }],
  [69, { metricKey: "non_op_expenses_adjustment", categoryKey: "non_op_expenses", isAdjustment: true, sensitivity: null }],
  [71, { metricKey: "other_cash_movements", categoryKey: "other_movements", isAdjustment: false, sensitivity: null }],
  [72, { metricKey: "other_cash_adjustments", categoryKey: "other_movements", isAdjustment: true, sensitivity: null }],
  [74, { metricKey: "net_cash_movement", categoryKey: "net_movement", isAdjustment: false, sensitivity: null }],
  [76, { metricKey: "closing_balance", categoryKey: "closing", isAdjustment: false, sensitivity: null }],
]);

/**
 * Resolves semantic metadata (`metricKey`, `categoryKey`, `isAdjustment`, `sensitivity`)
 * for a Cashflow line without exposing raw spreadsheet row numbers to UI logic.
 */
export function getCashLineSemanticMeta(rowNum, label = "") {
  const n = parseInt(rowNum, 10);
  if (Number.isInteger(n) && CASH_SEMANTIC_BY_ROW.has(n)) {
    return { ...CASH_SEMANTIC_BY_ROW.get(n) };
  }
  const l = String(label || "").trim().toLowerCase();
  const isSensitiveLabel = /salar|divid|payroll|wages|director|remuneration|net\s*pay|pension|paye|\bnic\b/i.test(l);
  const isAdj = l.includes("adjust");
  if (l.includes("opening")) return { metricKey: "opening_balance", categoryKey: "opening", isAdjustment: false, sensitivity: null };
  if (l.includes("actual closing")) return { metricKey: "actual_closing_balance", categoryKey: "actual_closing", isAdjustment: false, sensitivity: null };
  if (l.includes("closing")) return { metricKey: "closing_balance", categoryKey: "closing", isAdjustment: false, sensitivity: null };
  if (l.includes("net cash")) return { metricKey: "net_cash_movement", categoryKey: "net_movement", isAdjustment: false, sensitivity: null };
  if (l.includes("difference")) return { metricKey: "difference", categoryKey: "difference", isAdjustment: false, sensitivity: null };
  if (l.includes("pipeline")) return { metricKey: "pipeline_cash_incoming", categoryKey: "pipeline_inflow", isAdjustment: false, sensitivity: null };
  if (l.includes("cash incoming") || l.includes("incoming cash")) {
    return { metricKey: isAdj ? "cash_incoming_adjustment" : "confirmed_cash_incoming", categoryKey: "confirmed_inflow", isAdjustment: isAdj, sensitivity: null };
  }
  if (l.includes("dividend")) {
    return { metricKey: isAdj ? "dividends_adjustment" : "dividends_outgoing", categoryKey: "dividends", isAdjustment: isAdj, sensitivity: "payroll_or_dividends" };
  }
  if (l.includes("salar") || isSensitiveLabel) {
    return { metricKey: isAdj ? "salaries_adjustment" : "salaries_outgoing", categoryKey: "salaries", isAdjustment: isAdj, sensitivity: "payroll_or_dividends" };
  }
  if (l.includes("contractor")) {
    return { metricKey: isAdj ? "contractors_adjustment" : "contractors_outgoing", categoryKey: "contractors", isAdjustment: isAdj, sensitivity: null };
  }
  if (l.includes("direct cost") || l.includes("pass-through")) {
    return { metricKey: isAdj ? "direct_costs_adjustment" : "direct_costs_outgoing", categoryKey: "direct_costs", isAdjustment: isAdj, sensitivity: null };
  }
  if (l.includes("other expense")) {
    return { metricKey: isAdj ? "other_expenses_adjustment" : "other_expenses_outgoing", categoryKey: "other_expenses", isAdjustment: isAdj, sensitivity: null };
  }
  if (l.includes("corporation tax")) {
    return { metricKey: isAdj ? "corp_tax_adjustment" : "corp_tax", categoryKey: "taxes", isAdjustment: isAdj, sensitivity: null };
  }
  if (l.includes("vat")) {
    return { metricKey: isAdj ? "vat_adjustment" : "vat", categoryKey: "taxes", isAdjustment: isAdj, sensitivity: null };
  }
  if (l.includes("non-operating income")) {
    return { metricKey: isAdj ? "non_op_income_adjustment" : "non_op_income", categoryKey: "non_op_income", isAdjustment: isAdj, sensitivity: null };
  }
  if (l.includes("non-operating expense")) {
    return { metricKey: isAdj ? "non_op_expenses_adjustment" : "non_op_expenses", categoryKey: "non_op_expenses", isAdjustment: isAdj, sensitivity: null };
  }
  if (l.includes("other cash") || l.includes("other adjust")) {
    return { metricKey: isAdj ? "other_cash_adjustments" : "other_cash_movements", categoryKey: "other_movements", isAdjustment: isAdj, sensitivity: null };
  }
  return { metricKey: "", categoryKey: "", isAdjustment: isAdj, sensitivity: isSensitiveLabel ? "payroll_or_dividends" : null };
}
