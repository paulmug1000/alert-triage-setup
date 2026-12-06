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
