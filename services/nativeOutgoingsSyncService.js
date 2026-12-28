/**
 * ============================================================================
 * PULSE PHASE 7E-1: NATIVE OUTGOINGS, NOTES & EXPENSE BREAKDOWN ENGINE
 * ============================================================================
 * Stage 4C-1: Runtime orchestration dispatches unconditionally to
 * `./automators/pureOutgoingsAutomatorService.js` (zero legacy grid/VM branches).
 * Retains shared verbatim evaluators (`computePushOutgoingsGridEdits_`,
 * `computePullOutgoingsNotesGrid_`, `computeExpenseTransactionBreakdownEdits_`,
 * date/category helpers) and Migration 0027 status utilities.
 * ============================================================================
 */

import { sanitizeSheetCell_ } from "./nativeConnectorUtils.js";
import {
  serialToDate,
  normalizeCellForStorage,
} from "./utils/sheetValueUtils.js";
import {
  CASHFLOW_ONLY_RECON_CATEGORIES,
  extractChartOfAccountDisplayName,
  isInvalidPlExpenseLabel,
  normalizePlCategoryKey,
  buildExcludedPlCategoryKeys,
  isExcludedPlCategory,
} from "./utils/plCategoryHelpers.js";
import {
  normalizeDepreciationTreatmentConfig,
  parseFyStartMonth1,
  resolveMonthlyDepreciationForYm,
} from "../utils/depreciationTreatmentHelpers.js";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/nativeOutgoingsSyncService.js must never run in browser code.");
}

export const VALID_AUTOMATOR_EXEC_MODES = Object.freeze(["native"]);
export const PHASE7E_MODULES_READY = Object.freeze([
  "outgoings_push",
  "outgoings_notes",
  "expense_breakdown",
  "amd_connector_pulls",
  "retainer_audit",
  "invoice_gaps",
  "invoice_push",
  "part_paid_invoices",
  "stale_overdue_invoices",
  "invoice_sequence",
  "expense_gaps",
  "expense_push",
  "part_paid_expenses",
  "stale_overdue_expenses",
  "expense_discrepancies",
  "expense_sequence",
  "crm_workflow",
  "crm_push_left",
  "crm_push_right",
  "crm_copy_to_confirmed",
  "crm_instant_confirmed",
  "crm_sequence",
]);

const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MONTHS_SHORT_3 = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MONTH_MAP_3 = {
  jan: 0,
  feb: 1,
  mar: 2,
  apr: 3,
  may: 4,
  jun: 5,
  jul: 6,
  aug: 7,
  sep: 8,
  oct: 9,
  nov: 10,
  dec: 11,
};

export async function checkPhase7eAutomatorSchemaStatus() {
  return { schemaReady: true, modeColReady: true, gasVmRetired: true, retired: true, migrationSql: "", error: null };
}

export async function getPhase7eAutomatorOverviewStats() {
  return {
    schemaReady: true,
    modeColReady: true,
    gasVmRetired: true,
    retired: true,
    clientsOnNative: 0,
    clientsOnShadow: 0,
    clientsOnGasVm: 0,
    phase7eModulesReady: [...PHASE7E_MODULES_READY],
  };
}

function isSystemCommissionExpenseCategoryName_(raw) {
  const s = String(raw || "").trim().toLowerCase();
  if (!s) return false;
  return s.startsWith("commission phasing") || /^employee commissions(?:\s*\((?:non-delivery|delivery)\))?$/i.test(s);
}

// ============================================================================
// 2. SHARED VERBATIM CATEGORY & DATE HELPERS
// ============================================================================

export function isValidExpenseCategory_(name) {
  if (!name) return false;
  const str = String(name).trim();
  if (!str) return false;
  if (isSystemCommissionExpenseCategoryName_(str)) return false;
  const lower = str.toLowerCase();
  if (
    str.startsWith("#") ||
    lower.includes("#n/a") ||
    lower.includes("#ref!") ||
    lower.includes("#value!") ||
    lower.includes("#name?") ||
    lower.includes("#error!") ||
    lower.includes("#null!") ||
    lower.includes("#num!") ||
    lower.includes("#div/0!")
  ) {
    return false;
  }
  if (
    lower.startsWith("total") ||
    lower.startsWith("less ") ||
    lower.startsWith("---") ||
    lower.startsWith("===") ||
    lower.startsWith("pull p&l")
  ) {
    return false;
  }
  const ignoredHeaders = [
    "income",
    "gross profit",
    "operating profit",
    "operating expenses",
    "cost of sales",
    "profit before taxation",
    "taxation",
    "profit after taxation",
    "extra ignore",
  ];
  if (ignoredHeaders.includes(lower)) return false;
  return true;
}

export function parseDateSafe_(val) {
  if (!val) return null;
  if (val instanceof Date) {
    return !Number.isNaN(val.getTime()) ? val : null;
  }
  if (typeof val === "number" && val > 20000 && val < 100000) {
    return serialToDate(val);
  }
  const s = String(val).trim();
  if (!s) return null;
  const msMatch = s.match(/\/Date\((\d+)/);
  if (msMatch) {
    return new Date(parseInt(msMatch[1], 10));
  }
  if (/^\d{5}(\.\d+)?$/.test(s)) {
    const serial = parseFloat(s);
    if (serial > 20000 && serial < 100000) {
      return serialToDate(serial);
    }
  }
  const d = new Date(s);
  if (!Number.isNaN(d.getTime())) return d;
  const parts = s.split(/[\/\-\.]/);
  if (parts.length === 3) {
    const p0 = parseInt(parts[0], 10);
    const p1 = parseInt(parts[1], 10);
    const p2 = parseInt(parts[2], 10);
    if (p0 <= 31 && p1 <= 12 && p2 > 1900) {
      const dd = new Date(p2, p1 - 1, p0);
      if (!Number.isNaN(dd.getTime())) return dd;
    }
  }
  return null;
}

export function parseHeaderDate_(str) {
  if (!str) return null;
  if (str instanceof Date && !Number.isNaN(str.getTime())) {
    const d = new Date(str);
    d.setDate(1);
    d.setHours(0, 0, 0, 0);
    return d;
  }
  if (typeof str === "number" && str > 20000 && str < 100000) {
    const d = serialToDate(str);
    if (d && !Number.isNaN(d.getTime())) {
      d.setDate(1);
      d.setHours(0, 0, 0, 0);
      return d;
    }
  }
  if (typeof str === "string" && /^\d{5}(\.\d+)?$/.test(str.trim())) {
    const ser = parseFloat(str.trim());
    if (ser > 20000 && ser < 100000) {
      const d = serialToDate(ser);
      if (d && !Number.isNaN(d.getTime())) {
        d.setDate(1);
        d.setHours(0, 0, 0, 0);
        return d;
      }
    }
  }
  const match = String(str).match(/([a-zA-Z]{3,})\s*[\-\s]?\s*(\d{2,4})/);
  if (match) {
    const m = MONTH_MAP_3[match[1].toLowerCase().substring(0, 3)];
    let y = parseInt(match[2], 10);
    if (y < 100) y += 2000;
    if (m !== undefined && !Number.isNaN(y)) return new Date(y, m, 1);
  }
  const d = new Date(str);
  if (Number.isNaN(d.getTime())) return null;
  d.setDate(1);
  d.setHours(0, 0, 0, 0);
  return d;
}

export function fmtDate_(d) {
  if (!d) return "";
  const date = parseDateSafe_(d);
  if (!date) return "";
  return `${date.getDate()}-${MONTHS_SHORT_3[date.getMonth()]}-${String(date.getFullYear()).slice(-2)}`;
}

function monthHeaderMatches_(a, b) {
  const sa = a === null || a === undefined ? "" : String(a);
  const sb = b === null || b === undefined ? "" : String(b);
  if (sa === sb) return true;
  const da = parseHeaderDate_(a);
  const db = parseHeaderDate_(b);
  if (da && db) {
    return da.getFullYear() === db.getFullYear() && da.getMonth() === db.getMonth();
  }
  return false;
}

function cloneGrid_(grid = []) {
  return (Array.isArray(grid) ? grid : []).map((r) => (Array.isArray(r) ? [...r] : []));
}

function setGridCell_(grid, r0, c0, val) {
  while (grid.length <= r0) grid.push([]);
  while (grid[r0].length <= c0) grid[r0].push("");
  grid[r0][c0] = val;
}

function setOutgoingsUserEnteredCell_(valuesGrid, formulasGrid, r0, c0, rawVal) {
  while (valuesGrid.length <= r0) valuesGrid.push([]);
  while (valuesGrid[r0].length <= c0) valuesGrid[r0].push("");
  while (formulasGrid.length <= r0) formulasGrid.push([]);
  while (formulasGrid[r0].length <= c0) formulasGrid[r0].push("");
  const normVal = normalizeCellForStorage(
    "client",
    "Outgoings",
    r0,
    c0,
    rawVal,
    "USER_ENTERED",
    valuesGrid
  );
  valuesGrid[r0][c0] = normVal;
  if (typeof rawVal === "string" && rawVal.trim().startsWith("=")) {
    formulasGrid[r0][c0] = rawVal.trim();
  } else {
    formulasGrid[r0][c0] = normVal;
  }
}

function isTruthCheckbox_(val) {
  if (val === true) return true;
  if (typeof val === "string" && val.trim().toUpperCase() === "TRUE") return true;
  return false;
}

function monthKeyFromDate_(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

function isPlSheetErrorToken_(val) {
  return typeof val === "string" && /^#(REF!|ERROR!|NAME\?|VALUE!|N\/A|NUM!|DIV\/0!|NULL!)(?:\b|\s|\(|$)/i.test(val.trim());
}

function safeParsePlNum_(val) {
  if (isPlSheetErrorToken_(val)) return 0;
  return parseFloat(String(val || "0").replace(/[£$€,\s]/g, "")) || 0;
}

// ============================================================================
// 3. PUSH OUTGOINGS & PL-ADDS EVALUATOR (`2_Internal_Sheet_Logic.gs:77-791`)
// ============================================================================

export function computePushOutgoingsGridEdits_({
  plCompGrid = [],
  outgoingsValues = [],
  outgoingsFormulas = [],
  includeUnreconciled = false,
  selectedCheckboxes = null,
} = {}) {
  const DEFAULTS_OVERHEAD = ["Yes", "Curr", "Curr", "0%", "100%"];
  const DEFAULTS_COS = ["No", "Curr", "Curr", "100%", "100%"];
  const DEFAULTS_NON_OP = ["No", "Curr", "Curr", "0%", "100%"];

  const COS_START_ROW = 30;
  const COS_ROW_COUNT = 20;
  const NON_OP_INC_START = 52;
  const NON_OP_INC_COUNT = 10;
  const NON_OP_EXP_START = 65;
  const NON_OP_EXP_COUNT = 10;
  const OTHER_EXPENSES_START_ROW = 89;

  if (!Array.isArray(plCompGrid) || plCompGrid.length < OTHER_EXPENSES_START_ROW || isPlSheetErrorToken_(plCompGrid[0]?.[0])) {
    return { success: false, error: 'Error: Source sheet "PLComp" is missing, collapsed, or contains error tokens.' };
  }
  if (!Array.isArray(outgoingsValues) || outgoingsValues.length === 0) {
    return { success: false, error: 'Error: Target sheet "Outgoings" not found in client spreadsheet.' };
  }

  const nextValues = cloneGrid_(outgoingsValues);
  const nextFormulas = Array.isArray(outgoingsFormulas) && outgoingsFormulas.length > 0
    ? cloneGrid_(outgoingsFormulas)
    : cloneGrid_(outgoingsValues);

  const warnings = [];
  const dataStartCol = includeUnreconciled ? 20 : 6; // T=20 vs F=6
  const standardDataStartCol = 6; // F=6

  // Checkboxes F87:K87 (row 86, cols 5..10) or T87:Y87 (row 86, cols 19..24), or explicit selectedCheckboxes override
  const hasExplicitCheckboxes = Array.isArray(selectedCheckboxes) && selectedCheckboxes.length === 6;
  const checkboxes = [];
  const sourceMonthHeaders = [];
  for (let i = 0; i < 6; i++) {
    const c0 = dataStartCol - 1 + i;
    checkboxes.push(hasExplicitCheckboxes ? Boolean(selectedCheckboxes[i]) : (plCompGrid[86]?.[c0] ?? false));
    sourceMonthHeaders.push(plCompGrid[0]?.[c0] ?? "");
  }

  const sourceDataE = plCompGrid.map((r) => (r && r[4] !== undefined && r[4] !== null ? r[4] : ""));
  const depreciationTotalIndex = sourceDataE.indexOf("Depreciation total");

  const getSliceColE = (start1, count) => {
    const arr = [];
    for (let k = 0; k < count; k++) {
      arr.push(plCompGrid[start1 - 1 + k]?.[4] ?? "");
    }
    return arr;
  };
  const getColSlice = (start1, count, col1) => {
    const arr = [];
    for (let k = 0; k < count; k++) {
      arr.push(plCompGrid[start1 - 1 + k]?.[col1 - 1] ?? "");
    }
    return arr;
  };

  const cosCategories = getSliceColE(COS_START_ROW, COS_ROW_COUNT);
  const nonOpIncCategories = getSliceColE(NON_OP_INC_START, NON_OP_INC_COUNT);
  const nonOpExpCategories = getSliceColE(NON_OP_EXP_START, NON_OP_EXP_COUNT);
  const lastRowSource = plCompGrid.length;
  const overheadHeight = lastRowSource >= OTHER_EXPENSES_START_ROW ? lastRowSource - OTHER_EXPENSES_START_ROW + 1 : 0;
  const overheadCategories = overheadHeight > 0 ? getSliceColE(OTHER_EXPENSES_START_ROW, overheadHeight) : [];

  const categoryTypeMap = new Map();
  cosCategories.forEach((c) => {
    if (isValidExpenseCategory_(c)) categoryTypeMap.set(c.toString().trim(), "CoS");
  });
  nonOpIncCategories.forEach((c) => {
    if (isValidExpenseCategory_(c)) {
      const name = c.toString().trim();
      if (!includeUnreconciled || !categoryTypeMap.has(name)) categoryTypeMap.set(name, "NonOp");
    }
  });
  nonOpExpCategories.forEach((c) => {
    if (isValidExpenseCategory_(c)) {
      const name = c.toString().trim();
      if (!includeUnreconciled || !categoryTypeMap.has(name)) categoryTypeMap.set(name, "NonOp");
    }
  });
  overheadCategories.forEach((c) => {
    if (isValidExpenseCategory_(c)) {
      const name = c.toString().trim();
      if (!includeUnreconciled || !categoryTypeMap.has(name)) categoryTypeMap.set(name, "Overhead");
    }
  });

  // Locate Target Sections in Client Outgoings Col A
  const targetDataA = nextValues.map((r) => (r && r[0] !== undefined && r[0] !== null ? r[0] : ""));
  const findSectionBounds = (startHeader, endHeader) => {
    const start = targetDataA.indexOf(startHeader);
    let end = -1;
    if (start !== -1) {
      for (let i = start; i < targetDataA.length; i++) {
        if (targetDataA[i] === endHeader) {
          end = i;
          break;
        }
      }
    }
    return { start, end };
  };

  const overheadsBounds = findSectionBounds("Other expenses", "Total other expenses");
  if (!includeUnreconciled && (overheadsBounds.start === -1 || overheadsBounds.end === -1)) {
    const altEnd = targetDataA.indexOf("Total other expenses - delivery");
    if (altEnd !== -1) overheadsBounds.end = altEnd;
  } else if (includeUnreconciled && overheadsBounds.end === -1) {
    const altEnd = targetDataA.indexOf("Total other expenses - delivery");
    if (altEnd !== -1) overheadsBounds.end = altEnd;
  }

  const nonOpIncBounds = findSectionBounds("Non-operating income", "Total non-operating income");
  const nonOpExpBounds = findSectionBounds("Non-operating expenses", "Total non-operating expenses");

  if (overheadsBounds.start === -1 || overheadsBounds.end === -1) {
    const msg = includeUnreconciled
      ? 'Error: Could not find anchor headers "Other expenses" or "Total other expenses..." in Outgoings.'
      : 'Error: Could not find "Other expenses" section in Outgoings.';
    return { success: false, error: msg };
  }

  const defineRange = (bounds) => {
    if (bounds.start === -1 || bounds.end === -1) return null;
    const start = bounds.start + 3;
    const end = bounds.end - 1;
    const height = end - start + 1;
    if (includeUnreconciled) {
      return height > 0 ? { start, end, height } : null;
    }
    return { start, end, height };
  };

  const expenseRange = defineRange(overheadsBounds);
  const nonOpIncRange = defineRange(nonOpIncBounds);
  const nonOpExpRange = defineRange(nonOpExpBounds);

  let depreciationTargetRow = Math.min(224, overheadsBounds.end + 1 - 3);
  if (includeUnreconciled) {
    let maxRowBeforeSystem = overheadsBounds.end;
    for (let i = overheadsBounds.start + 2; i < overheadsBounds.end; i++) {
      const lbl = String(targetDataA[i] || "").trim().toLowerCase();
      if (lbl.includes("depreciation")) {
        depreciationTargetRow = i + 1;
      }
      if (lbl === "recharged expenses (forecast)" || lbl === "recharged expenses recovery") {
        maxRowBeforeSystem = Math.min(maxRowBeforeSystem, i);
      }
    }
    depreciationTargetRow = Math.min(depreciationTargetRow, maxRowBeforeSystem);
    if (expenseRange) {
      expenseRange.end = Math.min(overheadsBounds.end - 1, maxRowBeforeSystem);
      expenseRange.height = Math.max(0, expenseRange.end - expenseRange.start + 1);
    }
    if (!expenseRange || expenseRange.start > expenseRange.end || depreciationTargetRow < expenseRange.start) {
      return { success: false, error: "Error: Invalid expense data range calculated." };
    }
  } else {
    let maxRowBeforeSystem = overheadsBounds.end;
    for (let i = overheadsBounds.start + 2; i < overheadsBounds.end; i++) {
      const lbl = String(targetDataA[i] || "").trim().toLowerCase();
      if (lbl.includes("depreciation")) {
        depreciationTargetRow = i + 1;
      }
      if (lbl === "recharged expenses (forecast)" || lbl === "recharged expenses recovery") {
        maxRowBeforeSystem = Math.min(maxRowBeforeSystem, i);
      }
    }
    depreciationTargetRow = Math.min(depreciationTargetRow, maxRowBeforeSystem);
    if (expenseRange) {
      expenseRange.end = Math.min(overheadsBounds.end - 1, maxRowBeforeSystem);
      expenseRange.height = Math.max(0, expenseRange.end - expenseRange.start + 1);
    }
  }

  const targetLastCol = nextValues.reduce((m, r) => Math.max(m, Array.isArray(r) ? r.length : 0), 0);
  const targetMonthHeaders = nextValues[0] || [];

  const getTargetCats = (rangeDef) => {
    if (!rangeDef || rangeDef.height <= 0) return [];
    const cats = [];
    for (let k = 0; k < rangeDef.height; k++) {
      const v = nextValues[rangeDef.start - 1 + k]?.[0];
      cats.push(v === null || v === undefined ? "" : v.toString().trim());
    }
    return cats;
  };

  const targetCatsOverhead = getTargetCats(expenseRange);
  const targetCatsNonOpInc = getTargetCats(nonOpIncRange);
  const targetCatsNonOpExp = getTargetCats(nonOpExpRange);

  const expectedDepreciationName = "Depreciation expense";
  const curDepName = String(nextValues[depreciationTargetRow - 1]?.[0] ?? "").trim();
  let depreciationInitedRow = null;
  if (!curDepName) {
    setOutgoingsUserEnteredCell_(nextValues, nextFormulas, depreciationTargetRow - 1, 0, expectedDepreciationName);
    for (let k = 0; k < 5; k++) {
      setOutgoingsUserEnteredCell_(nextValues, nextFormulas, depreciationTargetRow - 1, 1 + k, DEFAULTS_OVERHEAD[k]);
    }
    depreciationInitedRow = depreciationTargetRow;
    if (expenseRange) {
      const depIndex = depreciationTargetRow - expenseRange.start;
      if (depIndex >= 0 && depIndex < targetCatsOverhead.length) {
        targetCatsOverhead[depIndex] = expectedDepreciationName;
      }
    }
  }

  const updatedSectionRanges = [];
  const newRows = [];
  const clearedBgRanges = [];
  const touchedDepCells = [];

  checkboxes.forEach((isChecked, i) => {
    if (!isTruthCheckbox_(isChecked)) return;
    const columnToProcess = dataStartCol + i;
    const sourceMonth = sourceMonthHeaders[i];

    const targetColIndex = targetMonthHeaders.findIndex((header) => monthHeaderMatches_(header, sourceMonth));
    if (targetColIndex === -1) {
      warnings.push(`Warning: Month "${sourceMonth}" not found in Outgoings sheet.`);
      return;
    }
    const targetColumn = targetColIndex + 1;

    // A. Main CoS + Overheads
    const cosVals = getColSlice(COS_START_ROW, COS_ROW_COUNT, columnToProcess);
    const ovrVals = overheadHeight > 0 ? getColSlice(OTHER_EXPENSES_START_ROW, overheadHeight, columnToProcess) : [];
    if (cosVals.some(isPlSheetErrorToken_) || ovrVals.some(isPlSheetErrorToken_)) {
      warnings.push(`Warning: Month "${sourceMonth}" contains PLComp error tokens — skipped to prevent zeroing static cells.`);
      return;
    }
    const mainDataMap = new Map();
    cosCategories.forEach((c, ix) => {
      if (isValidExpenseCategory_(c)) mainDataMap.set(c.toString().trim(), cosVals[ix] || 0);
    });
    overheadCategories.forEach((c, ix) => {
      if (isValidExpenseCategory_(c)) mainDataMap.set(c.toString().trim(), ovrVals[ix] || 0);
    });

    if (expenseRange && expenseRange.height > 0) {
      const mainVals = [];
      const mainForms = [];
      for (let k = 0; k < expenseRange.height; k++) {
        const r0 = expenseRange.start - 1 + k;
        mainVals.push([nextValues[r0]?.[targetColIndex] ?? ""]);
        const fCell = nextFormulas[r0]?.[targetColIndex];
        mainForms.push([typeof fCell === "string" && fCell.startsWith("=") ? fCell : ""]);
      }

      const mainNewRows = [];
      mainDataMap.forEach((val, cat) => {
        if (!isValidExpenseCategory_(cat)) return;
        const safeVal = typeof val === "string" ? sanitizeSheetCell_(val) : val;
        const idx = targetCatsOverhead.indexOf(cat);
        if (idx !== -1) {
          mainVals[idx][0] = safeVal;
        } else {
          const blankIdx = targetCatsOverhead.indexOf("");
          const canPlace =
            blankIdx !== -1 &&
            expenseRange.start + blankIdx !== depreciationTargetRow &&
            (!includeUnreconciled || blankIdx < depreciationTargetRow - expenseRange.start || depreciationTargetRow < expenseRange.start);
          if (canPlace) {
            targetCatsOverhead[blankIdx] = cat;
            mainVals[blankIdx][0] = safeVal;
            const type = categoryTypeMap.get(cat) || "Overhead";
            mainNewRows.push({
              row: expenseRange.start + blankIdx,
              name: cat,
              defaults: type === "CoS" ? DEFAULTS_COS : DEFAULTS_OVERHEAD,
              col1: targetColumn,
            });
          } else {
            warnings.push(
              includeUnreconciled
                ? `Warning: No blank rows available for "${cat}".`
                : `Warning: No blank rows in Overheads for "${cat}"`
            );
          }
        }
      });

      targetCatsOverhead.forEach((cat, idx) => {
        if (mainForms[idx][0]) {
          mainVals[idx][0] = mainForms[idx][0];
          return;
        }
        const catLower = String(cat || "").trim().toLowerCase();
        if (
          cat &&
          cat !== expectedDepreciationName &&
          !catLower.startsWith("recharged expenses") &&
          !catLower.startsWith("commission phasing") &&
          !mainDataMap.has(cat)
        ) {
          mainVals[idx][0] = 0;
        } else if (typeof mainVals[idx][0] === "string") {
          mainVals[idx][0] = sanitizeSheetCell_(mainVals[idx][0]);
        }
      });

      for (let k = 0; k < expenseRange.height; k++) {
        const r0 = expenseRange.start - 1 + k;
        const cellVal = mainVals[k][0];
        if (mainForms[k][0]) {
          setGridCell_(nextFormulas, r0, targetColIndex, mainForms[k][0]);
        } else {
          setOutgoingsUserEnteredCell_(nextValues, nextFormulas, r0, targetColIndex, cellVal);
        }
      }
      updatedSectionRanges.push({
        startRow1: expenseRange.start,
        endRow1: expenseRange.end,
        col1: targetColumn,
        valuesCol: mainVals,
      });
      clearedBgRanges.push({
        startRow1: expenseRange.start,
        endRow1: expenseRange.end,
        col1: targetColumn,
      });

      for (const item of mainNewRows) {
        const r0 = item.row - 1;
        const safeName = sanitizeSheetCell_(item.name);
        setOutgoingsUserEnteredCell_(nextValues, nextFormulas, r0, 0, safeName);
        for (let dIdx = 0; dIdx < 5; dIdx++) {
          setOutgoingsUserEnteredCell_(nextValues, nextFormulas, r0, 1 + dIdx, item.defaults[dIdx]);
        }
        newRows.push({ ...item, safeName, lastCol: targetLastCol });
      }
    }

    // B. Non-Operating Income & Non-Operating Expenses
    const nonOpSourceCol = includeUnreconciled ? standardDataStartCol + i : columnToProcess;
    const processNonOpSection = (sourceStart, sourceCount, sourceCats, rangeDef, targetCatsList) => {
      if (!rangeDef || rangeDef.height <= 0) return;
      const srcVals = getColSlice(sourceStart, sourceCount, nonOpSourceCol);
      const dataMap = new Map();
      sourceCats.forEach((cat, idx) => {
        if (isValidExpenseCategory_(cat)) dataMap.set(cat.toString().trim(), srcVals[idx] || 0);
      });

      const secVals = [];
      const secForms = [];
      for (let k = 0; k < rangeDef.height; k++) {
        const r0 = rangeDef.start - 1 + k;
        secVals.push([nextValues[r0]?.[targetColIndex] ?? ""]);
        const fCell = nextFormulas[r0]?.[targetColIndex];
        secForms.push([typeof fCell === "string" && fCell.startsWith("=") ? fCell : ""]);
      }

      const secNewRows = [];
      dataMap.forEach((val, cat) => {
        if (!isValidExpenseCategory_(cat)) return;
        const safeVal = typeof val === "string" ? sanitizeSheetCell_(val) : val;
        const idx = targetCatsList.indexOf(cat);
        if (idx !== -1) {
          secVals[idx][0] = safeVal;
        } else {
          const blankIdx = targetCatsList.indexOf("");
          if (blankIdx !== -1) {
            const isDepRow = rangeDef.start + blankIdx === depreciationTargetRow;
            if (includeUnreconciled || !isDepRow) {
              targetCatsList[blankIdx] = cat;
              secVals[blankIdx][0] = safeVal;
              const type = categoryTypeMap.get(cat);
              const defaults = includeUnreconciled
                ? DEFAULTS_NON_OP
                : type === "CoS"
                  ? DEFAULTS_COS
                  : type === "NonOp"
                    ? DEFAULTS_NON_OP
                    : DEFAULTS_OVERHEAD;
              secNewRows.push({
                row: rangeDef.start + blankIdx,
                name: cat,
                defaults,
                col1: targetColumn,
              });
            }
          } else {
            warnings.push(`Warning: No blank rows available for "${cat}" in Outgoings.`);
          }
        }
      });

      targetCatsList.forEach((cat, idx) => {
        if (secForms[idx][0]) {
          secVals[idx][0] = secForms[idx][0];
          return;
        }
        const isDep = cat === expectedDepreciationName;
        const shouldZero = includeUnreconciled ? Boolean(cat && !dataMap.has(cat)) : Boolean(cat && !isDep && !dataMap.has(cat));
        if (shouldZero) {
          secVals[idx][0] = 0;
        } else if (typeof secVals[idx][0] === "string") {
          secVals[idx][0] = sanitizeSheetCell_(secVals[idx][0]);
        }
      });

      for (let k = 0; k < rangeDef.height; k++) {
        const r0 = rangeDef.start - 1 + k;
        const cellVal = secVals[k][0];
        if (secForms[k][0]) {
          setGridCell_(nextFormulas, r0, targetColIndex, secForms[k][0]);
        } else {
          setOutgoingsUserEnteredCell_(nextValues, nextFormulas, r0, targetColIndex, cellVal);
        }
      }
      updatedSectionRanges.push({
        startRow1: rangeDef.start,
        endRow1: rangeDef.end,
        col1: targetColumn,
        valuesCol: secVals,
      });
      clearedBgRanges.push({
        startRow1: rangeDef.start,
        endRow1: rangeDef.end,
        col1: targetColumn,
      });

      for (const item of secNewRows) {
        const r0 = item.row - 1;
        const safeName = sanitizeSheetCell_(item.name);
        setOutgoingsUserEnteredCell_(nextValues, nextFormulas, r0, 0, safeName);
        for (let dIdx = 0; dIdx < 5; dIdx++) {
          setOutgoingsUserEnteredCell_(nextValues, nextFormulas, r0, 1 + dIdx, item.defaults[dIdx]);
        }
        newRows.push({ ...item, safeName, lastCol: targetLastCol });
      }
    };

    if (nonOpIncRange) {
      processNonOpSection(NON_OP_INC_START, NON_OP_INC_COUNT, nonOpIncCategories, nonOpIncRange, targetCatsNonOpInc);
    }
    if (nonOpExpRange) {
      processNonOpSection(NON_OP_EXP_START, NON_OP_EXP_COUNT, nonOpExpCategories, nonOpExpRange, targetCatsNonOpExp);
    }

    // C. Update Depreciation Total
    if (
      depreciationTotalIndex !== -1 &&
      depreciationTargetRow > 0 &&
      depreciationTargetRow !== 225 &&
      depreciationTargetRow !== 226
    ) {
      const existingDepFormula = nextFormulas[depreciationTargetRow - 1]?.[targetColIndex];
      const hasFormula = typeof existingDepFormula === "string" && existingDepFormula.startsWith("=");
      if (!hasFormula) {
        const depreciationValue = plCompGrid[depreciationTotalIndex]?.[columnToProcess - 1] ?? "";
        const safeDep =
          typeof depreciationValue === "string"
            ? sanitizeSheetCell_(depreciationValue)
            : depreciationValue || 0;
        setOutgoingsUserEnteredCell_(nextValues, nextFormulas, depreciationTargetRow - 1, targetColIndex, safeDep);
        touchedDepCells.push({ row1: depreciationTargetRow, col1: targetColumn, value: safeDep });
      }
    } else if (depreciationTotalIndex === -1) {
      warnings.push('Warning: "Depreciation total" not found in PLComp.');
    }
  });

  const uniqueWarnings = [...new Set(warnings)];
  let finalMessage = includeUnreconciled
    ? 'Finished pushing "PL Adds" to client sheet.'
    : "Finished pushing outgoings to client sheet.";
  if (uniqueWarnings.length > 0) {
    finalMessage += "\n\nProcess completed with warnings:\n" + uniqueWarnings.join("\n");
  }

  return {
    success: true,
    nextValues,
    nextFormulas,
    updatedSectionRanges,
    clearedBgRanges,
    newRows,
    depreciationInitedRow,
    touchedDepCells,
    warnings: uniqueWarnings,
    message: finalMessage,
  };
}

// ============================================================================
// 4. OUTGOINGS NOTES EVALUATOR (`7_Cost_Sync.gs:3334-3377`)
// ============================================================================

export function computePullOutgoingsNotesGrid_({ outgoingsNotesGrid = {} } = {}) {
  const ROWS = 111;
  const COLS = 48; // A1:AV111
  const safeNotes = [];
  let nonEmptyCount = 0;

  if (Array.isArray(outgoingsNotesGrid)) {
    for (let r = 0; r < ROWS; r++) {
      const row = outgoingsNotesGrid[r] || [];
      const outRow = [];
      for (let c = 0; c < COLS; c++) {
        const cell = row[c];
        if (typeof cell !== "string" || !cell) {
          outRow.push("");
        } else {
          const safe = sanitizeSheetCell_(cell);
          if (safe) nonEmptyCount++;
          outRow.push(safe);
        }
      }
      safeNotes.push(outRow);
    }
  } else {
    const notesObj = outgoingsNotesGrid && typeof outgoingsNotesGrid === "object" ? outgoingsNotesGrid : {};
    for (let r = 0; r < ROWS; r++) {
      const outRow = [];
      for (let c = 0; c < COLS; c++) {
        const raw = notesObj[`${r}:${c}`] ?? notesObj[`${r},${c}`] ?? "";
        if (typeof raw !== "string" || !raw) {
          outRow.push("");
        } else {
          const safe = sanitizeSheetCell_(raw);
          if (safe) nonEmptyCount++;
          outRow.push(safe);
        }
      }
      safeNotes.push(outRow);
    }
    // Count overflow contractor notes (virtual rows >= 319) without expanding physical A1:AV111 bridge grid
    for (const [k, raw] of Object.entries(notesObj)) {
      if (typeof raw !== "string" || !raw) continue;
      const m = String(k).match(/^(\d+)[:,](\d+)$/);
      if (!m) continue;
      const r = Number(m[1]);
      const c = Number(m[2]);
      if (r >= 319 && c >= 0 && c < COLS) {
        if (sanitizeSheetCell_(raw)) nonEmptyCount++;
      }
    }
  }

  return { safeNotes, nonEmptyCount };
}

// ============================================================================
// 5. QUARANTINE & P&L DIFF ATTRIBUTION (`7_Cost_Sync.gs:5456-6299`)
// ============================================================================

export function computeQuarantineUnmappedPLCategories_({
  plFromAppGrid = [],
  plCompGrid = [],
  keyInfoGrid = [],
  tenantKeyInfo = null,
  outgoingsValues = [],
  knownNormCats = null,
} = {}) {
  if (
    !Array.isArray(plFromAppGrid) ||
    plFromAppGrid.length <= 1 ||
    !Array.isArray(plCompGrid) ||
    plCompGrid.length < 180 ||
    isPlSheetErrorToken_(plFromAppGrid[0]?.[0]) ||
    isPlSheetErrorToken_(plCompGrid[0]?.[0])
  ) {
    return { quarantined: [], nextPlCompB180To229: [], autoLogEntries: [] };
  }

  const knownMappedNormSet = new Set();
  const addKnown = (raw) => {
    const s = String(raw || "").trim();
    if (!s) return;
    knownMappedNormSet.add(s.toLowerCase());
    knownMappedNormSet.add(s.replace(/^\d+\s*[-–]\s*/, "").toLowerCase().trim());
  };

  if (knownNormCats && knownNormCats.size > 0) {
    knownNormCats.forEach(addKnown);
  } else {
    for (let r = 119; r <= 234 && r < outgoingsValues.length; r++) {
      const c = String(outgoingsValues[r]?.[0] || "").trim();
      const cl = c.toLowerCase();
      if (
        c &&
        !cl.startsWith("total") &&
        !cl.startsWith("---") &&
        cl !== "recharged expenses (forecast)" &&
        cl !== "recharged expenses recovery" &&
        !isSystemCommissionExpenseCategoryName_(cl)
      ) {
        addKnown(c);
      }
    }
  }

  // PLComp!B1:B235
  for (let r = 0; r < 235 && r < plCompGrid.length; r++) {
    addKnown(plCompGrid[r]?.[1]);
  }

  // Prefer full typed tenantKeyInfo category arrays (<=500 items); fallback to legacy KeyInfo slices
  if (tenantKeyInfo && typeof tenantKeyInfo === "object") {
    if (Array.isArray(tenantKeyInfo.contractor_categories)) {
      for (const c of tenantKeyInfo.contractor_categories) addKnown(c);
    }
    if (Array.isArray(tenantKeyInfo.passthrough_categories)) {
      for (const p of tenantKeyInfo.passthrough_categories) addKnown(p);
    }
    const accMap = tenantKeyInfo.accounting_category_mappings;
    if (accMap && typeof accMap === "object") {
      for (const arr of Object.values(accMap)) {
        if (Array.isArray(arr)) {
          for (const item of arr) addKnown(item);
        }
      }
    }
  } else if (Array.isArray(keyInfoGrid)) {
    for (let r = 3; r <= 39 && r < keyInfoGrid.length; r++) {
      addKnown(keyInfoGrid[r]?.[45]);
    }
    for (let r = 1; r <= 179 && r < keyInfoGrid.length; r++) {
      addKnown(keyInfoGrid[r]?.[52]);
    }
  }

  const IGNORE_TITLES = new Set([
    "description",
    "income",
    "total income",
    "less cost of sales",
    "cost of sales",
    "total cost of sales",
    "gross profit",
    "less operating expenses",
    "operating expenses",
    "total operating expenses",
    "operating profit",
    "net profit",
    "total other income",
    "less other expenses",
    "total other expenses",
    "net other income",
    "profit before taxation",
    "taxation",
    "profit after taxation",
    "other comprehensive income",
    "total comprehensive income",
    "pull p&l:",
    "extra ignore",
  ]);

  const unmappedToQuarantine = [];
  const maxScanRows = Math.max(plFromAppGrid.length, 20);
  for (let r = 0; r < maxScanRows && r < plFromAppGrid.length; r++) {
    const rawTitle = String(plFromAppGrid[r]?.[0] || "").trim();
    if (!rawTitle) continue;
    const lower = rawTitle.toLowerCase();
    if (
      lower.startsWith("#") ||
      lower.includes("#n/a") ||
      lower.includes("#ref!") ||
      lower.includes("#value!") ||
      lower.includes("#name?") ||
      lower.includes("#error!")
    ) {
      continue;
    }
    if (IGNORE_TITLES.has(lower)) continue;
    if (lower.startsWith("total ") || lower.startsWith("less ") || lower.startsWith("---") || lower.startsWith("===")) {
      continue;
    }

    const cleanTitle = rawTitle.replace(/^\d+\s*[-–]\s*/, "").trim();
    const normClean = cleanTitle.toLowerCase();
    const normRaw = lower;
    if (!knownMappedNormSet.has(normRaw) && !knownMappedNormSet.has(normClean)) {
      unmappedToQuarantine.push({ rawTitle, cleanTitle });
      knownMappedNormSet.add(normRaw);
      knownMappedNormSet.add(normClean);
    }
  }

  const extraIgnoreVals = [];
  for (let row1 = 180; row1 <= 229; row1++) {
    extraIgnoreVals.push([plCompGrid[row1 - 1]?.[1] ?? ""]);
  }

  if (unmappedToQuarantine.length === 0) {
    return { quarantined: [], nextPlCompB180To229: extraIgnoreVals, autoLogEntries: [] };
  }

  const quarantined = [];
  const autoLogEntries = [];
  for (const item of unmappedToQuarantine) {
    let targetRow = -1;
    for (let i = 0; i < extraIgnoreVals.length; i++) {
      const val = String(extraIgnoreVals[i][0] || "").trim();
      if (!val) {
        targetRow = 180 + i;
        const safeTitle = sanitizeSheetCell_(item.cleanTitle);
        extraIgnoreVals[i][0] = safeTitle;
        break;
      }
    }
    if (targetRow !== -1) {
      quarantined.push({ ...item, safeTitle: sanitizeSheetCell_(item.cleanTitle), targetRow1: targetRow });
      autoLogEntries.push({
        category: "EXPENSES",
        summary: `New P&L Category Quarantined: "${item.cleanTitle}"`,
        details: `Detected unmapped nominal account in PLFromApp: "${item.rawTitle}". Refreshed Chart of Accounts (KeyInfo!AW) and quarantined into PLComp!B${targetRow} to prevent Outgoings pollution pending PMA classification.`,
      });
    }
  }

  return { quarantined, nextPlCompB180To229: extraIgnoreVals, autoLogEntries };
}

export function buildPlSyncDiffContext_(
  headers,
  outgoingsData,
  cutoffDate,
  futureCutoff,
  expenseRows,
  unreconciledMap,
  { isQbBreakdown = false } = {}
) {
  const normCatFn = (s) => String(s || "").replace(/^\d+\s*[-–]\s*/, "").toLowerCase().trim();
  const normStrFn = (s) => String(s || "").toLowerCase().trim();
  const isGenericJournalOrYeRef = (r) => {
    const v = String(r || "").trim();
    if (!v) return false;
    return /^manual\s+journal(?:\s*[-–:]|$)/i.test(v) || /^ye[-_]/i.test(v);
  };
  const normRefFn = (r) => {
    const v = String(r || "").trim();
    if (!v || v === "UNRECON" || v === "P&L" || isGenericJournalOrYeRef(v)) return "";
    return v.toLowerCase();
  };

  const prevTxnsByMonth = new Map();
  const prevBuckets = new Map();
  const newBuckets = new Map();

  for (let c = 0; c < headers.length; c++) {
    const hDate = parseHeaderDate_(headers[c]);
    if (!hDate || hDate < cutoffDate || hDate > futureCutoff) continue;
    const mKey = monthKeyFromDate_(hDate);
    const rawJson = String(outgoingsData[299]?.[c] || "").trim();
    if (!rawJson) continue;
    try {
      const parsed = JSON.parse(rawJson);
      if (Array.isArray(parsed)) {
        prevTxnsByMonth.set(mKey, parsed);
        for (const t of parsed) {
          if (!t || t.r === "P&L") continue;
          const nCat = normCatFn(t.c);
          if (!nCat) continue;
          const bKey = `${mKey}||${nCat}`;
          if (!prevBuckets.has(bKey)) prevBuckets.set(bKey, []);
          prevBuckets.get(bKey).push({
            d: String(t.d || ""),
            c: String(t.c || "").replace(/^\d+\s*[-–]\s*/, "").trim(),
            s: String(t.s || "").trim(),
            r: String(t.r || "").trim(),
            n: Math.round((parseFloat(t.n) || 0) * 100) / 100,
            g: Math.round((parseFloat(t.g ?? t.n) || 0) * 100) / 100,
            u: Boolean(t.u),
            monthKey: mKey,
            normCat: nCat,
          });
        }
      }
    } catch { }
  }

  for (const row of expenseRows || []) {
    const rawAccount = String(row[6] || "").trim();
    if (!rawAccount) continue;
    const invDate = parseDateSafe_(row[0]);
    if (!invDate || invDate < cutoffDate || invDate > futureCutoff) continue;
    const mKey = monthKeyFromDate_(invDate);
    const cleanCat = rawAccount.replace(/^\d+\s*[-–]\s*/, "").trim();
    const nCat = cleanCat.toLowerCase();
    if (!nCat) continue;
    const rawFx = parseFloat(row[11]);
    const fxRate = isQbBreakdown && Number.isFinite(rawFx) && rawFx > 0 ? rawFx : 1;
    const net = Math.round((parseFloat(row[2]) || 0) * fxRate * 100) / 100;
    const gross = Math.round((parseFloat(row[4]) || parseFloat(row[2]) || 0) * fxRate * 100) / 100;
    const bKey = `${mKey}||${nCat}`;
    if (!newBuckets.has(bKey)) newBuckets.set(bKey, []);
    newBuckets.get(bKey).push({
      d: fmtDate_(invDate),
      c: cleanCat,
      s: String(row[1] || "").trim(),
      r: String(row[5] || "").trim(),
      n: net,
      g: gross,
      u: false,
      monthKey: mKey,
      normCat: nCat,
    });
  }

  if (unreconciledMap && typeof unreconciledMap.forEach === "function") {
    unreconciledMap.forEach((items, mKey) => {
      for (const u of items || []) {
        const cleanCat = String(u.c || "").replace(/^\d+\s*[-–]\s*/, "").trim();
        const nCat = cleanCat.toLowerCase();
        if (!nCat) continue;
        const bKey = `${mKey}||${nCat}`;
        if (!newBuckets.has(bKey)) newBuckets.set(bKey, []);
        newBuckets.get(bKey).push({
          d: String(u.d || ""),
          c: cleanCat,
          s: String(u.s || "").trim(),
          r: String(u.r || "UNRECON").trim(),
          n: Math.round((parseFloat(u.n) || 0) * 100) / 100,
          g: Math.round((parseFloat(u.g ?? u.n) || 0) * 100) / 100,
          u: true,
          monthKey: mKey,
          normCat: nCat,
        });
      }
    });
  }

  const globalRemovedPool = [];
  const globalAddedPool = [];
  const allBucketKeys = new Set([...prevBuckets.keys(), ...newBuckets.keys()]);

  for (const bKey of allBucketKeys) {
    const pList = prevBuckets.get(bKey) || [];
    const nList = newBuckets.get(bKey) || [];
    const pUsed = new Array(pList.length).fill(false);
    const nUsed = new Array(nList.length).fill(false);

    for (let i = 0; i < pList.length; i++) {
      const p = pList[i];
      for (let j = 0; j < nList.length; j++) {
        if (nUsed[j]) continue;
        const n = nList[j];
        if (Math.abs(p.n - n.n) < 0.01) {
          const pRef = normRefFn(p.r);
          const nRef = normRefFn(n.r);
          const sameRef = Boolean(pRef && nRef && pRef === nRef);
          const sameDesc = normStrFn(p.s) === normStrFn(n.s);
          if (sameRef || sameDesc) {
            pUsed[i] = true;
            nUsed[j] = true;
            break;
          }
        }
      }
    }

    for (let i = 0; i < pList.length; i++) {
      if (pUsed[i]) continue;
      const p = pList[i];
      const pRef = normRefFn(p.r);
      for (let j = 0; j < nList.length; j++) {
        if (nUsed[j]) continue;
        const n = nList[j];
        const nRef = normRefFn(n.r);
        const sameRef = Boolean(pRef && nRef && pRef === nRef);
        const sameDescAndDate = Boolean(
          normStrFn(p.s) && normStrFn(p.s) === normStrFn(n.s) && p.d && p.d === n.d
        );
        if (sameRef || sameDescAndDate) {
          pUsed[i] = true;
          nUsed[j] = true;
          break;
        }
      }
    }

    for (let i = 0; i < pList.length; i++) {
      if (!pUsed[i]) globalRemovedPool.push(pList[i]);
    }
    for (let j = 0; j < nList.length; j++) {
      if (!nUsed[j]) globalAddedPool.push(nList[j]);
    }
  }

  return { prevTxnsByMonth, globalRemovedPool, globalAddedPool };
}

const OUTGOINGS_MONTH_SHORT_ = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function formatOutgoingsMonthLabel_(monthKey) {
  const parts = String(monthKey || "").split("-");
  const yr = parseInt(parts[0], 10);
  const mo = parseInt(parts[1], 10);
  if (!yr || !mo || mo < 1 || mo > 12) return String(monthKey || "");
  return `${OUTGOINGS_MONTH_SHORT_[mo - 1]} ${yr}`;
}

function formatOutgoingsCurrency_(v) {
  const r = Math.round((Number(v) || 0) * 100) / 100;
  if (Math.abs(r) < 0.005) return "£0.00";
  const absStr = Math.abs(r).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `${r < 0 ? "-" : ""}£${absStr}`;
}

function formatOutgoingsSignedCurrency_(v) {
  const r = Math.round((Number(v) || 0) * 100) / 100;
  if (Math.abs(r) < 0.005) return "£0.00";
  const absStr = Math.abs(r).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `${r < 0 ? "-" : "+"}£${absStr}`;
}

export function buildOutgoingsCategoryChangeLines_(
  cat,
  monthKey,
  curCatVal,
  targetVal,
  monthTxns,
  plSyncDiffContext
) {
  const normCatFn = (s) => String(s || "").replace(/^\d+\s*[-–]\s*/, "").toLowerCase().trim();
  const normStrFn = (s) => String(s || "").toLowerCase().trim();
  const isGenericJournalOrYeRef = (r) => {
    const v = String(r || "").trim();
    if (!v) return false;
    return /^manual\s+journal(?:\s*[-–:]|$)/i.test(v) || /^ye[-_]/i.test(v);
  };
  const normRefFn = (r) => {
    const v = String(r || "").trim();
    if (!v || v === "UNRECON" || v === "P&L" || isGenericJournalOrYeRef(v)) return "";
    return v.toLowerCase();
  };
  const fmtSigned = (val) => formatOutgoingsSignedCurrency_(val);
  const isSimilarPayee = (a, b) => {
    const sa = normStrFn(a);
    const sb = normStrFn(b);
    if (!sa || !sb) return false;
    if (sa === sb) return true;
    const baseA = sa.split("(")[0].trim();
    const baseB = sb.split("(")[0].trim();
    return Boolean(baseA.length >= 3 && baseB.length >= 3 && (baseA.includes(baseB) || baseB.includes(baseA)));
  };
  const formatTxnBrief = (t, includeRef = true) => {
    const desc = String(t.s || "Transaction").trim();
    const ref = String(t.r || "").trim();
    const hasRealRef = includeRef && ref && ref !== "UNRECON" && ref !== "P&L" && !desc.toLowerCase().includes(ref.toLowerCase());
    const refPart = hasRealRef ? ` [Ref: ${ref}]` : "";
    const datePart = t.d && ref !== "P&L" ? ` on ${t.d}` : "";
    return `${desc}${refPart}${datePart}`;
  };

  const prevMonthTxns = plSyncDiffContext?.prevTxnsByMonth?.get(monthKey) || null;
  const isCatMatch = (t) => {
    if (!t) return false;
    if (cat.isDepreciation) {
      return normCatFn(t.c) === cat.normName || normStrFn(t.s).includes("depreciation");
    }
    return normCatFn(t.c) === cat.normName;
  };

  const newCatTxns = (monthTxns || []).filter(isCatMatch).map((t) => ({
    d: String(t.d || ""),
    c: String(t.c || ""),
    s: String(t.s || "").trim(),
    r: String(t.r || "").trim(),
    n: Math.round((parseFloat(t.n) || 0) * 100) / 100,
    g: Math.round((parseFloat(t.g ?? t.n) || 0) * 100) / 100,
    u: Boolean(t.u),
  }));

  if (!prevMonthTxns) {
    const lines = [];
    if (Math.abs(curCatVal) >= 0.01 && newCatTxns.length === 0) {
      lines.push(`  - Replaced prior forecast/manual figure (${formatOutgoingsCurrency_(curCatVal)}) with P&L actual (£0.00)`);
      return lines;
    }
    if (Math.abs(curCatVal) >= 0.01) {
      lines.push(`  - Replaced prior forecast/manual figure (${formatOutgoingsCurrency_(curCatVal)}) with finalised P&L actuals (${formatOutgoingsCurrency_(targetVal)}):`);
    }
    newCatTxns.slice(0, 8).forEach((n) => {
      if (n.r === "P&L") {
        lines.push(`  - ${n.s}: ${fmtSigned(n.n)}`);
      } else if (n.u) {
        lines.push(`  - Unreconciled item: ${formatTxnBrief(n, false)} (${fmtSigned(n.n)})`);
      } else {
        lines.push(`  - ${formatTxnBrief(n)} (${fmtSigned(n.n)})`);
      }
    });
    if (newCatTxns.length > 8) {
      lines.push(`  - ...and ${newCatTxns.length - 8} more transaction(s)`);
    }
    return lines;
  }

  const prevCatTxns = prevMonthTxns.filter(isCatMatch).map((t) => ({
    d: String(t.d || ""),
    c: String(t.c || ""),
    s: String(t.s || "").trim(),
    r: String(t.r || "").trim(),
    n: Math.round((parseFloat(t.n) || 0) * 100) / 100,
    g: Math.round((parseFloat(t.g ?? t.n) || 0) * 100) / 100,
    u: Boolean(t.u),
  }));

  const prevTxnsSum = Math.round(prevCatTxns.reduce((acc, t) => acc + t.n, 0) * 100) / 100;
  const pUsed = new Array(prevCatTxns.length).fill(false);
  const nUsed = new Array(newCatTxns.length).fill(false);

  for (let i = 0; i < prevCatTxns.length; i++) {
    const p = prevCatTxns[i];
    for (let j = 0; j < newCatTxns.length; j++) {
      if (nUsed[j]) continue;
      const n = newCatTxns[j];
      if (
        p.u === n.u &&
        (p.r === "P&L") === (n.r === "P&L") &&
        normStrFn(p.s) === normStrFn(n.s) &&
        normStrFn(p.r) === normStrFn(n.r) &&
        p.d === n.d &&
        Math.abs(p.n - n.n) < 0.01
      ) {
        pUsed[i] = true;
        nUsed[j] = true;
        break;
      }
    }
  }

  for (let i = 0; i < prevCatTxns.length; i++) {
    if (pUsed[i]) continue;
    const p = prevCatTxns[i];
    for (let j = 0; j < newCatTxns.length; j++) {
      if (nUsed[j]) continue;
      const n = newCatTxns[j];
      if (Math.abs(p.n - n.n) < 0.01 && (p.r === "P&L") === (n.r === "P&L")) {
        const pRef = normRefFn(p.r);
        const nRef = normRefFn(n.r);
        const sameRef = Boolean(pRef && nRef && pRef === nRef);
        const sameDesc = normStrFn(p.s) === normStrFn(n.s);
        const unrecToRecMatch = p.u !== n.u && (p.d === n.d || isSimilarPayee(p.s, n.s));
        if (sameRef || sameDesc || unrecToRecMatch) {
          pUsed[i] = true;
          nUsed[j] = true;
          break;
        }
      }
    }
  }

  const subLines = [];

  for (let i = 0; i < prevCatTxns.length; i++) {
    if (pUsed[i]) continue;
    const p = prevCatTxns[i];
    for (let j = 0; j < newCatTxns.length; j++) {
      if (nUsed[j]) continue;
      const n = newCatTxns[j];
      const diff = Math.round((n.n - p.n) * 100) / 100;
      if (Math.abs(diff) < 0.01) continue;

      if (p.r === "P&L" && n.r === "P&L" && normStrFn(p.s) === normStrFn(n.s)) {
        pUsed[i] = true;
        nUsed[j] = true;
        subLines.push(`  - Updated ${n.s}: ${formatOutgoingsCurrency_(p.n)} → ${formatOutgoingsCurrency_(n.n)} (${fmtSigned(diff)})`);
        break;
      }

      if (p.r === "P&L" || n.r === "P&L") continue;

      const pRef = normRefFn(p.r);
      const nRef = normRefFn(n.r);
      if (!p.u && !n.u && pRef && nRef && pRef === nRef && (isSimilarPayee(p.s, n.s) || p.d === n.d)) {
        pUsed[i] = true;
        nUsed[j] = true;
        const dateNote = p.d && n.d && p.d !== n.d ? ` (date ${p.d} → ${n.d})` : "";
        subLines.push(`  - Amount changed: ${formatTxnBrief(n)}${dateNote}: ${formatOutgoingsCurrency_(p.n)} → ${formatOutgoingsCurrency_(n.n)} (${fmtSigned(diff)})`);
        break;
      }

      if (p.u === n.u && normStrFn(p.s) && normStrFn(p.s) === normStrFn(n.s) && p.d === n.d) {
        pUsed[i] = true;
        nUsed[j] = true;
        const labelPrefix = n.u ? "Unreconciled item updated" : "Amount changed";
        subLines.push(`  - ${labelPrefix}: ${formatTxnBrief(n, !n.u)}: ${formatOutgoingsCurrency_(p.n)} → ${formatOutgoingsCurrency_(n.n)} (${fmtSigned(diff)})`);
        break;
      }

      if (p.u && !n.u && (Math.abs(p.g - n.g) < 0.01 || (p.d === n.d && isSimilarPayee(p.s, n.s)))) {
        pUsed[i] = true;
        nUsed[j] = true;
        subLines.push(`  - Reconciled with updated net amount: ${formatTxnBrief(n)}: ${formatOutgoingsCurrency_(p.n)} (unreconciled) → ${formatOutgoingsCurrency_(n.n)} (reconciled) (${fmtSigned(diff)})`);
        break;
      }
    }
  }

  const findCrossPoolMatch = (txn, pool) => {
    if (!Array.isArray(pool) || txn.r === "P&L" || isGenericJournalOrYeRef(txn.r)) return null;
    const tRef = normRefFn(txn.r);
    if (tRef) {
      const m1 = pool.find((cand) => {
        if (cand.monthKey === monthKey && cand.normCat === cat.normName) return false;
        if (isGenericJournalOrYeRef(cand.r)) return false;
        const cRef = normRefFn(cand.r);
        return cRef === tRef && (Math.abs(cand.n - txn.n) < 0.01 || isSimilarPayee(cand.s, txn.s));
      });
      if (m1) return m1;
    }
    const m2 = pool.find((cand) => {
      if (cand.monthKey === monthKey && cand.normCat === cat.normName) return false;
      if (isGenericJournalOrYeRef(cand.r)) return false;
      return Boolean(normStrFn(txn.s) && normStrFn(cand.s) === normStrFn(txn.s) && cand.d === txn.d && Math.abs(cand.n - txn.n) < 0.01);
    });
    if (m2) return m2;

    const m3 = pool.find((cand) => {
      if (cand.monthKey === monthKey && cand.normCat === cat.normName) return false;
      if (isGenericJournalOrYeRef(cand.r)) return false;
      return Boolean(normStrFn(txn.s) && normStrFn(cand.s) === normStrFn(txn.s) && Math.abs(cand.n - txn.n) < 0.01);
    });
    if (m3) return m3;

    if (txn.u) {
      const m4 = pool.find((cand) => {
        if (cand.monthKey === monthKey && cand.normCat === cat.normName) return false;
        if (isGenericJournalOrYeRef(cand.r)) return false;
        return !cand.u && cand.monthKey === monthKey && (Math.abs(cand.g - txn.g) < 0.01 || Math.abs(cand.n - txn.n) < 0.01) && (cand.d === txn.d || isSimilarPayee(cand.s, txn.s));
      });
      if (m4) return m4;
    }
    return null;
  };

  for (let i = 0; i < prevCatTxns.length; i++) {
    if (pUsed[i]) continue;
    const p = prevCatTxns[i];
    const impact = Math.round(-p.n * 100) / 100;
    if (Math.abs(impact) < 0.01) continue;

    if (p.r === "P&L") {
      subLines.push(`  - Removed ${p.s}: ${fmtSigned(impact)}`);
      continue;
    }
    const movedTo = findCrossPoolMatch(p, plSyncDiffContext?.globalAddedPool);
    if (movedTo) {
      if (movedTo.monthKey === monthKey && movedTo.normCat !== cat.normName) {
        const amtChangeNote = Math.abs(movedTo.n - p.n) >= 0.01 ? `, updated to ${formatOutgoingsCurrency_(movedTo.n)}` : "";
        subLines.push(`  - Moved to ${movedTo.c}: ${formatTxnBrief(p, !p.u)} (${fmtSigned(impact)}${amtChangeNote})`);
      } else {
        const catNote = movedTo.normCat !== cat.normName ? `, ${movedTo.c}` : "";
        subLines.push(`  - Moved to ${movedTo.monthKey} (new date ${movedTo.d || "N/A"}${catNote}): ${formatTxnBrief(p, !p.u)} (${fmtSigned(impact)})`);
      }
      continue;
    }
    if (p.u) {
      const hasReconciledInCat = newCatTxns.some(
        (t) => !t.u && t.r !== "P&L" && (Math.abs(t.n - p.n) < 0.01 || Math.abs(t.g - p.g) < 0.01 || isSimilarPayee(p.s, t.s))
      );
      if (hasReconciledInCat) {
        subLines.push(`  - Unreconciled item cleared (reconciled in accounting): ${formatTxnBrief(p, false)} (${fmtSigned(impact)})`);
      } else {
        subLines.push(`  - Removed unreconciled item: ${formatTxnBrief(p, false)} (${fmtSigned(impact)})`);
      }
    } else {
      subLines.push(`  - Removed: ${formatTxnBrief(p)} (${fmtSigned(impact)})`);
    }
  }

  for (let j = 0; j < newCatTxns.length; j++) {
    if (nUsed[j]) continue;
    const n = newCatTxns[j];
    const impact = Math.round(n.n * 100) / 100;
    if (Math.abs(impact) < 0.01) continue;

    if (n.r === "P&L") {
      subLines.push(`  - Added ${n.s}: ${fmtSigned(impact)}`);
      continue;
    }
    const movedFrom = findCrossPoolMatch(n, plSyncDiffContext?.globalRemovedPool);
    if (movedFrom) {
      if (movedFrom.monthKey === monthKey && movedFrom.normCat !== cat.normName) {
        subLines.push(`  - Moved from ${movedFrom.c}: ${formatTxnBrief(n, !n.u)} (${fmtSigned(impact)})`);
      } else {
        const catNote = movedFrom.normCat !== cat.normName ? `, ${movedFrom.c}` : "";
        subLines.push(`  - Moved from ${movedFrom.monthKey} (was ${movedFrom.d || "N/A"}${catNote}): ${formatTxnBrief(n, !n.u)} (${fmtSigned(impact)})`);
      }
      continue;
    }
    if (n.u) {
      subLines.push(`  - Added unreconciled item: ${formatTxnBrief(n, false)} (${fmtSigned(impact)})`);
    } else {
      subLines.push(`  - Added: ${formatTxnBrief(n)} (${fmtSigned(impact)})`);
    }
  }

  const priorCellVariance = Math.round((prevTxnsSum - curCatVal) * 100) / 100;
  if (Math.abs(priorCellVariance) >= 0.01) {
    if (subLines.length === 0) {
      subLines.push(`  - Adjusted from prior manual/forecast figure (${formatOutgoingsCurrency_(curCatVal)}) to match P&L breakdown (${formatOutgoingsCurrency_(targetVal)}, ${fmtSigned(targetVal - curCatVal)})`);
    } else {
      subLines.push(`  - Prior manual/forecast variance adjusted: ${fmtSigned(priorCellVariance)}`);
    }
  }

  if (subLines.length > 10) {
    const extra = subLines.length - 10;
    return [...subLines.slice(0, 10), `  - ...and ${extra} more transaction change(s)`];
  }
  return subLines;
}

// ============================================================================
// 6. EXPENSE TRANSACTION BREAKDOWN EVALUATOR (`7_Cost_Sync.gs:4357-5442`)
// ============================================================================

export async function computeExpenseTransactionBreakdownEdits_({
  outgoingsValues = [],
  outgoingsFormulas = [],
  plCompGrid = [],
  plFromAppGrid = [],
  keyInfoGrid = [],
  tenantKeyInfo = null,
  reconTabsMap = {},
  expenseRows = [],
  storedFingerprints = {},
  activeMonthCache = {},
  nowDate = new Date(),
  fetchSingleMonthPlFn = null,
  allowQuarantine = true,
  releasedQuarantineCategories = [],
  yeJournalDeltas = null,
  depreciationTreatment = null,
  fyStartMonth1 = null,
} = {}) {
  const effectiveFyStartMonth1 = Number.isInteger(fyStartMonth1) && fyStartMonth1 >= 1 && fyStartMonth1 <= 12
    ? fyStartMonth1
    : parseFyStartMonth1(tenantKeyInfo?.fy_start_date || keyInfoGrid?.[1]?.[1]);
  const effectiveDepConfig = depreciationTreatment
    ? normalizeDepreciationTreatmentConfig(depreciationTreatment, { plCompSeedColsAtoE: null })
    : (Array.isArray(plCompGrid) && plCompGrid.length > 27
        ? normalizeDepreciationTreatmentConfig(null, { plCompSeedColsAtoE: plCompGrid })
        : normalizeDepreciationTreatmentConfig(null));
  if (!Array.isArray(outgoingsValues) || outgoingsValues.length === 0) {
    return { success: false, error: "'Outgoings' tab not found in Client Sheet" };
  }

  const nextOutgoingsValues = cloneGrid_(outgoingsValues);
  const formulasGrid =
    Array.isArray(outgoingsFormulas) && outgoingsFormulas.length > 0
      ? cloneGrid_(outgoingsFormulas)
      : cloneGrid_(outgoingsValues);

  const lastCol = Math.max(
    nextOutgoingsValues.reduce((m, r) => Math.max(m, Array.isArray(r) ? r.length : 0), 0),
    50
  );
  while (nextOutgoingsValues.length < 310) {
    nextOutgoingsValues.push(new Array(lastCol).fill(""));
  }
  for (let r = 0; r < nextOutgoingsValues.length; r++) {
    if (!Array.isArray(nextOutgoingsValues[r])) {
      nextOutgoingsValues[r] = new Array(lastCol).fill("");
    }
  }
  const headers = nextOutgoingsValues[0] || [];

  const labelEdits = [];
  if (String(nextOutgoingsValues[299]?.[0] || "").trim() !== "Transactions Breakdown (JSON)") {
    setGridCell_(nextOutgoingsValues, 299, 0, "Transactions Breakdown (JSON)");
    labelEdits.push({ row1: 300, col1: 1, value: "Transactions Breakdown (JSON)", style: "meta300" });
  }
  if (String(nextOutgoingsValues[303]?.[0] || "").trim() !== "Actual VAT on expenses (Cash basis)") {
    setGridCell_(nextOutgoingsValues, 303, 0, "Actual VAT on expenses (Cash basis)");
    labelEdits.push({ row1: 304, col1: 1, value: "Actual VAT on expenses (Cash basis)", style: "boldLabel" });
  }
  if (String(nextOutgoingsValues[304]?.[0] || "").trim() !== "Actual VAT on expenses (Accrual basis)") {
    setGridCell_(nextOutgoingsValues, 304, 0, "Actual VAT on expenses (Accrual basis)");
    labelEdits.push({ row1: 305, col1: 1, value: "Actual VAT on expenses (Accrual basis)", style: "boldLabel" });
  }

  // Contractor & pass-through exclusions (prefer full typed tenantKeyInfo; fallback KeyInfo!AT4:AT40)
  const rawTargets = [];
  if (
    tenantKeyInfo &&
    (Array.isArray(tenantKeyInfo.contractor_categories) || Array.isArray(tenantKeyInfo.passthrough_categories))
  ) {
    for (const v of [
      ...(Array.isArray(tenantKeyInfo.contractor_categories) ? tenantKeyInfo.contractor_categories : []),
      ...(Array.isArray(tenantKeyInfo.passthrough_categories) ? tenantKeyInfo.passthrough_categories : []),
    ]) {
      if (v !== undefined && v !== null && String(v).trim() !== "") {
        rawTargets.push(String(v));
      }
    }
  } else {
    for (let r = 3; r <= 39; r++) {
      const val = keyInfoGrid?.[r]?.[45];
      if (val !== undefined && val !== null && String(val).trim() !== "") {
        rawTargets.push(String(val));
      }
    }
  }
  const contractorCodes = rawTargets.filter(String).map((s) => s.split(" - ")[0].trim());

  // Locate "Other expenses" bounds in Outgoings Col A
  let otherExpStartRow = -1;
  let otherExpEndRow = -1;
  for (let r = 0; r < nextOutgoingsValues.length; r++) {
    const colAVal = String(nextOutgoingsValues[r][0] || "").trim().toLowerCase();
    if (colAVal === "other expenses" && otherExpStartRow === -1) {
      otherExpStartRow = r + 1;
    } else if (
      (colAVal === "total other expenses" || colAVal.startsWith("total other expenses")) &&
      otherExpEndRow === -1 &&
      otherExpStartRow !== -1
    ) {
      otherExpEndRow = r + 1;
      break;
    }
  }

  let depreciationTargetRow = -1;
  let rechargedStartRow = -1;
  let expenseScanEndRow = -1;
  if (otherExpStartRow !== -1 && otherExpEndRow !== -1) {
    for (let r = otherExpStartRow; r < otherExpEndRow; r++) {
      const catName = String(nextOutgoingsValues[r - 1]?.[0] || "").trim().toLowerCase();
      if (r === 225 || r === 226 || catName === "recharged expenses (forecast)" || catName === "recharged expenses recovery") {
        rechargedStartRow = rechargedStartRow === -1 ? r : Math.min(rechargedStartRow, r);
        continue;
      }
      if (catName.includes("depreciation")) {
        depreciationTargetRow = r;
      }
    }
    if (depreciationTargetRow === -1) {
      depreciationTargetRow = Math.min(224, otherExpEndRow - 3);
    }
    const rechargedLimit = rechargedStartRow !== -1 ? rechargedStartRow - 1 : Math.min(224, otherExpEndRow - 1);
    expenseScanEndRow = Math.max(depreciationTargetRow - 1, rechargedLimit);
  }

  const clearedInvalidRows = [];
  if (otherExpStartRow !== -1 && expenseScanEndRow !== -1) {
    for (let r = otherExpStartRow; r <= expenseScanEndRow; r++) {
      if (r === depreciationTargetRow || r === 225 || r === 226 || r === 238) continue;
      const rowNum = r;
      const name = String(nextOutgoingsValues[r - 1]?.[0] || "").trim();
      const lower = name.toLowerCase();
      const isErrorCat =
        name.startsWith("#") ||
        lower.includes("#n/a") ||
        lower.includes("#ref!") ||
        lower.includes("#value!") ||
        lower.includes("#name?") ||
        lower.includes("#error!") ||
        lower.includes("#null!") ||
        lower.includes("#num!") ||
        lower.includes("#div/0!");
      const isIgnoreCat =
        isErrorCat ||
        lower === "income" ||
        lower === "gross profit" ||
        lower === "total income" ||
        lower === "total cost of sales" ||
        lower === "less cost of sales" ||
        lower === "less operating expenses" ||
        lower === "operating profit" ||
        lower.startsWith("total operating") ||
        lower.startsWith("---") ||
        lower.startsWith("===") ||
        (rowNum === 125 && name !== "");
      if (isIgnoreCat && name) {
        clearedInvalidRows.push(rowNum);
        for (let c = 0; c < lastCol; c++) nextOutgoingsValues[r - 1][c] = "";
      }
    }
  }

  const dataStartRow = Math.max(126, otherExpStartRow + 2);
  const outgoingsCategoryRows = [];
  const knownNormCats = new Set();
  if (otherExpStartRow !== -1 && otherExpEndRow !== -1 && expenseScanEndRow !== -1) {
    for (let r = dataStartRow; r <= expenseScanEndRow; r++) {
      const catName = String(nextOutgoingsValues[r - 1]?.[0] || "").trim();
      const lowerCat = catName.toLowerCase();
      const isInvalid =
        !catName ||
        catName.startsWith("#") ||
        lowerCat.includes("#n/a") ||
        lowerCat.includes("#ref!") ||
        lowerCat.includes("#value!") ||
        lowerCat.startsWith("total") ||
        lowerCat.startsWith("less ") ||
        lowerCat.startsWith("---") ||
        lowerCat.startsWith("===");
      if (!isInvalid) {
        if (isSystemCommissionExpenseCategoryName_(lowerCat)) {
          continue;
        }
        const isDep = lowerCat.includes("depreciation") || r === depreciationTargetRow;
        const norm = catName.replace(/^\d+\s*[-–]\s*/, "").toLowerCase().trim();
        const isRechargedSystem = r === 225 || r === 226 || r === 238 || lowerCat.startsWith("recharged expenses");
        if (!isRechargedSystem) {
          knownNormCats.add(norm);
        }
        // Avoid double-counting depreciation onto legacy mid-list rows when a canonical depreciation row exists below them
        if (isDep && r !== depreciationTargetRow) {
          continue;
        }
        outgoingsCategoryRows.push({
          rowIdx: r - 1,
          rowNum: r,
          name: catName,
          normName: norm,
          isDepreciation: isDep,
        });
      }
    }
  }

  const DEFAULTS_OVERHEAD = ["Yes", "Curr", "Curr", "0%", "100%"];
  const DEFAULTS_COS = ["Yes", "Curr", "Curr", "100%", "100%"];

  const validCategoriesMap = new Map();
  let plCompData = Array.isArray(plCompGrid) && plCompGrid.length > 0 ? cloneGrid_(plCompGrid) : null;
  let plCompDepRowIdx = -1;
  const quarantined = [];
  const autoLogEntries = [];
  let nextPlCompB180To229 = null;
  const quarantinedNormSet = new Set();

  if (plCompData) {
    if (allowQuarantine) {
      const qRes = computeQuarantineUnmappedPLCategories_({
        plFromAppGrid,
        plCompGrid: plCompData,
        keyInfoGrid,
        tenantKeyInfo,
        outgoingsValues: nextOutgoingsValues,
        knownNormCats,
      });
      if (qRes.quarantined.length > 0) {
        quarantined.push(...qRes.quarantined);
        autoLogEntries.push(...qRes.autoLogEntries);
        nextPlCompB180To229 = qRes.nextPlCompB180To229;
        for (const qItem of qRes.quarantined) {
          setGridCell_(plCompData, qItem.targetRow1 - 1, 1, qItem.safeTitle);
          const qNorm = String(qItem.safeTitle || qItem.rawTitle || "").replace(/^\d+\s*[-–]\s*/, "").toLowerCase().trim();
          if (qNorm) quarantinedNormSet.add(qNorm);
        }
      }
    }

    for (let r = 29; r <= 48 && r < plCompData.length; r++) {
      const rawName = String(plCompData[r]?.[4] || "").trim();
      const lowerRaw = rawName.toLowerCase();
      const isInvalid =
        !rawName ||
        rawName.startsWith("#") ||
        lowerRaw.includes("#n/a") ||
        lowerRaw.includes("#ref!") ||
        lowerRaw.includes("#value!") ||
        lowerRaw.startsWith("total") ||
        lowerRaw.startsWith("less ") ||
        lowerRaw.startsWith("---") ||
        lowerRaw.startsWith("===");
      if (!isInvalid) {
        const norm = rawName.replace(/^\d+\s*[-–]\s*/, "").toLowerCase().trim();
        if (norm && !quarantinedNormSet.has(norm) && !validCategoriesMap.has(norm)) {
          validCategoriesMap.set(norm, {
            displayName: rawName,
            type: "CoS",
            defaults: DEFAULTS_COS,
            compRowIdx: r,
          });
        }
      }
    }

    const maxOvhRow = Math.min(plCompData.length - 1, 595);
    for (let r = 88; r <= maxOvhRow; r++) {
      const rawName = String(plCompData[r]?.[4] || "").trim();
      const lowerRaw = rawName.toLowerCase();
      const isInvalid =
        !rawName ||
        rawName.startsWith("#") ||
        lowerRaw.includes("#n/a") ||
        lowerRaw.includes("#ref!") ||
        lowerRaw.includes("#value!") ||
        lowerRaw.startsWith("total") ||
        lowerRaw.startsWith("less ") ||
        lowerRaw.startsWith("---") ||
        lowerRaw.startsWith("===");
      if (!isInvalid) {
        const norm = rawName.replace(/^\d+\s*[-–]\s*/, "").toLowerCase().trim();
        if (norm && !quarantinedNormSet.has(norm) && !validCategoriesMap.has(norm)) {
          validCategoriesMap.set(norm, {
            displayName: rawName,
            type: "Overhead",
            defaults: DEFAULTS_OVERHEAD,
            compRowIdx: r,
          });
        }
      }
    }

    for (let r = 0; r < plCompData.length; r++) {
      if (String(plCompData[r]?.[4] || "").trim().toLowerCase() === "depreciation total") {
        plCompDepRowIdx = r;
        break;
      }
    }
  }

  const excludedUnreconKeys = buildExcludedPlCategoryKeys({
    tenantKeyInfo,
    plCompGrid: plCompData,
    extraQuarantinedNames: [...quarantinedNormSet],
    keyInfoGrid,
  });
  const extraUnreconCategoriesMap = new Map();
  const addExtraUnreconCategory = (displayName, rawForCheck, { type = "Overhead", defaults = DEFAULTS_OVERHEAD, fromCoa = false } = {}) => {
    const cleanDisplay = String(displayName ?? "").trim();
    if (!cleanDisplay || isInvalidPlExpenseLabel(cleanDisplay)) return;
    const norm = normalizePlCategoryKey(cleanDisplay);
    if (
      !norm ||
      CASHFLOW_ONLY_RECON_CATEGORIES.has(norm) ||
      CASHFLOW_ONLY_RECON_CATEGORIES.has(cleanDisplay.toLowerCase()) ||
      quarantinedNormSet.has(norm) ||
      excludedUnreconKeys?.quarantinedNormSet?.has(norm) ||
      validCategoriesMap.has(norm)
    ) {
      return;
    }
    if (type !== "CoS" && isExcludedPlCategory(rawForCheck, excludedUnreconKeys, { fromCoa })) {
      return;
    }
    if (!extraUnreconCategoriesMap.has(norm)) {
      extraUnreconCategoriesMap.set(norm, { displayName: cleanDisplay, type, defaults });
    }
  };

  for (const cosCat of tenantKeyInfo?.accounting_category_mappings?.otherCostOfSale || []) {
    addExtraUnreconCategory(cosCat, cosCat, { type: "CoS", defaults: DEFAULTS_COS, fromCoa: false });
  }
  for (const outCat of outgoingsCategoryRows) {
    if (outCat.isDepreciation || outCat.rowNum === 225 || outCat.rowNum === 226 || outCat.rowNum === 238) continue;
    addExtraUnreconCategory(outCat.name, outCat.name, { type: "Overhead", defaults: DEFAULTS_OVERHEAD, fromCoa: false });
  }
  for (const rawCoa of tenantKeyInfo?.chart_of_accounts || []) {
    const cleaned = extractChartOfAccountDisplayName(rawCoa);
    if (!cleaned) continue;
    addExtraUnreconCategory(cleaned, rawCoa, { type: "Overhead", defaults: DEFAULTS_OVERHEAD, fromCoa: true });
  }

  // Ingest P&L data from PLFromApp + overlay from PLComp
  const plDataByMonth = new Map();
  const getPlEntry = (mKey) => {
    if (!plDataByMonth.has(mKey)) {
      plDataByMonth.set(mKey, { categories: new Map(), depreciation: 0 });
    }
    return plDataByMonth.get(mKey);
  };

  if (Array.isArray(plFromAppGrid) && plFromAppGrid.length > 1) {
    const plHeaders = plFromAppGrid[0] || [];
    for (let c = 1; c < plHeaders.length; c++) {
      const hDate = parseHeaderDate_(plHeaders[c]);
      if (!hDate) continue;
      const mKey = monthKeyFromDate_(hDate);
      const entry = getPlEntry(mKey);
      for (let r = 1; r < plFromAppGrid.length; r++) {
        const rawName = String(plFromAppGrid[r]?.[0] || "").trim();
        if (!rawName) continue;
        const val = safeParsePlNum_(plFromAppGrid[r]?.[c]);
        if (rawName.toLowerCase().includes("depreciation") && !/^total\b/i.test(rawName)) {
          entry.depreciation = Math.round(((entry.depreciation || 0) + val) * 100) / 100;
        } else {
          const norm = rawName.replace(/^\d+\s*[-–]\s*/, "").toLowerCase().trim();
          if (validCategoriesMap.has(norm)) {
            entry.categories.set(norm, val);
          }
        }
      }
    }
  }

  if (Array.isArray(plCompData) && plCompData.length > 0 && (plCompData.length <= 88 || isPlSheetErrorToken_(plCompData[0]?.[0]))) {
    return {
      success: false,
      error: "Error: Collapsed or errored PLComp grid detected; aborting breakdown sync to protect Outgoings actuals.",
      updated: 0,
      logs: [],
    };
  }

  if (plCompData && plCompData.length > 88) {
    const compHeaders = plCompData[0] || [];
    for (let c = 5; c <= 10 && c < compHeaders.length; c++) {
      const hDate = parseHeaderDate_(compHeaders[c]);
      if (!hDate) continue;
      const mKey = monthKeyFromDate_(hDate);
      const entry = getPlEntry(mKey);
      if (plCompDepRowIdx !== -1 && !isPlSheetErrorToken_(plCompData[plCompDepRowIdx]?.[c])) {
        entry.depreciation = safeParsePlNum_(plCompData[plCompDepRowIdx]?.[c]);
      }
      validCategoriesMap.forEach((info, norm) => {
        if (info.compRowIdx !== undefined && info.compRowIdx < plCompData.length) {
          const rawCell = plCompData[info.compRowIdx]?.[c];
          if (!isPlSheetErrorToken_(rawCell)) {
            entry.categories.set(norm, safeParsePlNum_(rawCell));
          }
        }
      });
    }
  }

  // Parse Recon YYMM tabs
  const unreconciledMap = new Map();
  const reconReadyMonthsMap = new Map();
  const reconCr1Updates = [];

  for (const [rawTabName, rGrid] of Object.entries(reconTabsMap || {})) {
    if (PROTOTYPE_KEYS.has(rawTabName) || !Array.isArray(rGrid)) continue;
    const tabName = String(rawTabName || "").trim();
    if (!/^\d{4}$/.test(tabName)) continue;
    const yy = parseInt(tabName.slice(0, 2), 10);
    const mm = parseInt(tabName.slice(2, 4), 10);
    const fullYear = yy < 100 ? 2000 + yy : yy;
    const monthKey = `${fullYear}-${String(mm).padStart(2, "0")}`;

    // CR1:CR2 -> col index 95 (1-idx 96)
    const cr1Val = String(rGrid[0]?.[95] || "").trim();
    if (!cr1Val) {
      reconCr1Updates.push(tabName);
    }
    const cr2Val = rGrid[1]?.[95];
    const isReady = cr2Val === true || String(cr2Val || "").trim().toUpperCase() === "TRUE";
    reconReadyMonthsMap.set(monthKey, isReady);

    // DA1 (row 0, col idx 104) & CD4:CN* (rows 3.., cols 81..91 — uncapped beyond row 60)
    const lastR = rGrid.length;
    const maxCols = rGrid.reduce((m, r) => Math.max(m, Array.isArray(r) ? r.length : 0), 0);
    if (maxCols >= 92 && lastR >= 4) {
      const da1Val = String(rGrid[0]?.[104] || "").trim().toLowerCase();
      const isQbDa1 = da1Val.includes("quick");
      for (let r = 3; r < lastR; r++) {
        const rowArr = rGrid[r] || [];
        const dateVal = rowArr[83]; // CF (col 84 -> 0-idx 83)
        const payee = String(rowArr[84] || "").trim();
        const amtStr = String(rowArr[86] || "0").trim();
        const isParenNeg = /^\(.*\)$/.test(amtStr);
        let rawAmt = parseFloat(amtStr.replace(/[()£$€,\s]/g, "")) || 0;
        if (isParenNeg) rawAmt = -Math.abs(rawAmt);
        const absAmt = Math.abs(rawAmt);
        const cat = String(rowArr[90] || "").trim();
        const vatApplies = String(rowArr[91] || "").trim().toLowerCase() === "yes";

        if (absAmt > 0 && cat) {
          const cleanCat = cat.replace(/^\d+\s*[-–]\s*/, "").trim();
          const normCat = cleanCat.toLowerCase();
          if (validCategoriesMap.has(normCat) || extraUnreconCategoriesMap.has(normCat)) {
            const isExpenseOutflow = isQbDa1 ? rawAmt > 0 : rawAmt < 0;
            const expSign = isExpenseOutflow ? 1 : -1;
            const rawVatCandidate =
              tenantKeyInfo?.vat_rate !== "" && tenantKeyInfo?.vat_rate !== null && tenantKeyInfo?.vat_rate !== undefined
                ? tenantKeyInfo.vat_rate
                : keyInfoGrid?.[8]?.[1];
            const rawTenantVatRate = rawVatCandidate === "" || rawVatCandidate === null || rawVatCandidate === undefined ? NaN : Number(rawVatCandidate);
            const effVatRate = Number.isFinite(rawTenantVatRate) && rawTenantVatRate >= 0 && rawTenantVatRate < 1 ? rawTenantVatRate : 0.2;
            const absVat = vatApplies && effVatRate > 0 ? Math.round(absAmt * (effVatRate / (1 + effVatRate)) * 100) / 100 : 0;
            const absNet = Math.round((absAmt - absVat) * 100) / 100;
            const grossAmt = Math.round(absAmt * expSign * 100) / 100;
            const vatAmt = Math.round(absVat * expSign * 100) / 100;
            const netAmt = Math.round(absNet * expSign * 100) / 100;
            const desc = payee || "Unreconciled item";

            let dStr = "";
            const parsedDate = parseDateSafe_(dateVal);
            if (parsedDate) {
              dStr = fmtDate_(parsedDate);
            } else if (dateVal) {
              dStr = String(dateVal);
            }

            if (!unreconciledMap.has(monthKey)) {
              unreconciledMap.set(monthKey, []);
            }
            unreconciledMap.get(monthKey).push({
              d: dStr,
              c: cleanCat,
              s: desc,
              r: "UNRECON",
              n: netAmt,
              v: vatAmt,
              g: grossAmt,
              p: dStr,
              u: true,
            });
          }
        }
      }
    }
  }

  // Trailing 13m window & finalized months list
  const cutoffDate = new Date(nowDate.getFullYear(), nowDate.getMonth() - 13, 1);
  const futureCutoff = new Date(nowDate.getFullYear(), nowDate.getMonth() + 2, 1);
  const finalizedMonthKeys = [];
  for (let c = 0; c < headers.length; c++) {
    const hDate = parseHeaderDate_(headers[c]);
    if (!hDate || hDate < cutoffDate || hDate > futureCutoff) continue;
    const mKey = monthKeyFromDate_(hDate);
    if (reconReadyMonthsMap.get(mKey)) {
      finalizedMonthKeys.push(mKey);
    }
  }
  finalizedMonthKeys.sort();
  const latestFinalizedMonthKey = finalizedMonthKeys.length > 0 ? finalizedMonthKeys[finalizedMonthKeys.length - 1] : null;

  const isQbBreakdown = /quickbooks/i.test(
    String(tenantKeyInfo?.accounting_tool || keyInfoGrid?.[10]?.[1] || "")
  );

  // Fresh monthly fingerprints
  const freshFingerprints = {};
  const freshCatBuckets = {};
  const matchesContractorCode_ = (rawAcc) => {
    const parts = rawAcc.split(" - ");
    const c = parts[0].trim();
    const nm = parts.slice(1).join(" - ").trim();
    return (
      contractorCodes.includes(c) ||
      contractorCodes.includes(rawAcc) ||
      (nm !== "" && contractorCodes.includes(nm))
    );
  };
  for (const row of expenseRows || []) {
    const rawAccount = String(row[6] || "").trim();
    if (matchesContractorCode_(rawAccount)) continue;
    const invDate = parseDateSafe_(row[0]);
    if (!invDate) continue;
    const mKey = monthKeyFromDate_(invDate);
    const rawFx = parseFloat(row[11]);
    const fxRate = isQbBreakdown && Number.isFinite(rawFx) && rawFx > 0 ? rawFx : 1;
    const net = (parseFloat(row[2]) || 0) * fxRate;
    const normCat = rawAccount.replace(/^\d+\s*[-–]\s*/, "").trim().toLowerCase();

    if (!freshFingerprints[mKey]) {
      freshFingerprints[mKey] = { count: 0, netSum: 0, catSig: "" };
      freshCatBuckets[mKey] = {};
    }
    freshFingerprints[mKey].count++;
    freshFingerprints[mKey].netSum = Math.round((freshFingerprints[mKey].netSum + net) * 100) / 100;
    if (normCat) {
      if (!freshCatBuckets[mKey][normCat]) {
        freshCatBuckets[mKey][normCat] = { count: 0, netSum: 0 };
      }
      freshCatBuckets[mKey][normCat].count++;
      freshCatBuckets[mKey][normCat].netSum = Math.round((freshCatBuckets[mKey][normCat].netSum + net) * 100) / 100;
    }
  }
  for (const mKey of Object.keys(freshCatBuckets)) {
    const bucket = freshCatBuckets[mKey];
    freshFingerprints[mKey].catSig = Object.keys(bucket)
      .sort()
      .map((k) => `${k}:${bucket[k].count}:${bucket[k].netSum.toFixed(2)}`)
      .join("|");
  }

  const nextFingerprints = JSON.parse(JSON.stringify(storedFingerprints || {}));
  const plSyncDiffContext = buildPlSyncDiffContext_(
    headers,
    nextOutgoingsValues,
    cutoffDate,
    futureCutoff,
    expenseRows,
    unreconciledMap,
    { isQbBreakdown }
  );

  let updatedMonthsCount = 0;
  let skippedMonthsCount = 0;
  const changedMonthColumns = [];
  const clearedUnfinalizedCols = [];
  const plUpdates = [];
  const addedCategoryRows = [];
  const dirtyCategoryRowNumsSet = new Set();

  let categoryRangeStartRow = outgoingsCategoryRows.length > 0 ? outgoingsCategoryRows[0].rowNum : -1;
  let categoryRangeEndRow = outgoingsCategoryRows.length > 0 ? outgoingsCategoryRows[outgoingsCategoryRows.length - 1].rowNum : -1;
  let categoryRangeHeight =
    categoryRangeStartRow !== -1 && categoryRangeEndRow !== -1
      ? categoryRangeEndRow - categoryRangeStartRow + 1
      : 0;

  const releasedCategoryMap = new Map();
  for (const item of Array.isArray(releasedQuarantineCategories) ? releasedQuarantineCategories : []) {
    const rawName = typeof item === "string" ? item : (item?.normName || item?.cleanName || item?.categoryName);
    const norm = String(rawName || "").replace(/^\d+\s*[-–]\s*/, "").toLowerCase().trim();
    if (!norm || PROTOTYPE_KEYS.has(norm)) continue;
    const prev = releasedCategoryMap.get(norm);
    const prePopZero = Boolean(prev?.prePopulatedBaselineZero || (typeof item === "object" && item?.prePopulatedBaselineZero));
    releasedCategoryMap.set(norm, { normName: norm, prePopulatedBaselineZero: prePopZero });
  }

  for (let c = 0; c < headers.length; c++) {
    const hDate = parseHeaderDate_(headers[c]);
    if (!hDate || hDate < cutoffDate || hDate > futureCutoff) continue;

    const colIdx = c + 1;
    const targetYear = hDate.getFullYear();
    const targetMonth = hDate.getMonth();
    const monthKey = monthKeyFromDate_(hDate);
    const isMonthComplete = Boolean(reconReadyMonthsMap.get(monthKey));

    const curJson = String(nextOutgoingsValues[299]?.[c] || "").trim();
    const rawCashCell = nextOutgoingsValues[303]?.[c];
    const rawAccrualCell = nextOutgoingsValues[304]?.[c];
    const hasCurCashCell = rawCashCell !== "" && rawCashCell !== null && rawCashCell !== undefined;
    const hasCurAccrualCell = rawAccrualCell !== "" && rawAccrualCell !== null && rawAccrualCell !== undefined;
    const curCashVat = parseFloat(rawCashCell) || 0;
    const curAccrualVat = parseFloat(rawAccrualCell) || 0;
    const hasFinalizedVatCells = hasCurCashCell || hasCurAccrualCell;

    if (!isMonthComplete) {
      if (reconReadyMonthsMap.size === 0 && (curJson !== "" || hasFinalizedVatCells)) {
        skippedMonthsCount++;
      } else if (curJson !== "" || hasFinalizedVatCells) {
        setGridCell_(nextOutgoingsValues, 299, c, "");
        setGridCell_(nextOutgoingsValues, 303, c, "");
        setGridCell_(nextOutgoingsValues, 304, c, "");
        clearedUnfinalizedCols.push(colIdx);
        updatedMonthsCount++;
      } else {
        skippedMonthsCount++;
      }
      continue;
    }

    const monthTxns = [];
    const billsSumByCatNorm = new Map();
    let accrualVat = 0;
    let cashVat = 0;
    const yeBackedEntriesForMonth = yeJournalDeltas?.backedOutMatchEntriesByYm?.get?.(monthKey) || [];
    const yeMatchedBackoutIdx = new Set();
    const yeOccCounter = new Map();

    for (const row of expenseRows || []) {
      const rawAccount = String(row[6] || "").trim();
      if (matchesContractorCode_(rawAccount)) continue;

      const invDate = parseDateSafe_(row[0]);
      const desc = String(row[1] || "").trim();
      const rawFx = parseFloat(row[11]);
      const fxRate = isQbBreakdown && Number.isFinite(rawFx) && rawFx > 0 ? rawFx : 1;
      const net = (parseFloat(row[2]) || 0) * fxRate;
      const vat = (parseFloat(row[3]) || 0) * fxRate;
      const gross = (parseFloat(row[4]) || 0) * fxRate;
      const ref = String(row[5] || "").trim();
      const cleanCat = rawAccount.replace(/^\d+\s*[-–]\s*/, "").trim();
      const normCat = cleanCat.toLowerCase();

      if (!validCategoriesMap.has(normCat) && !knownNormCats.has(normCat)) continue;

      const paidDate = parseDateSafe_(row[9]);
      let isBackedOutYeLine = false;
      const checkBackedOutYeLineForYm_ = (matchList, matchedIdxSet, occCounterMap) => {
        if (!Array.isArray(matchList) || matchList.length === 0) return false;
        const jMeta = row._journalMeta && typeof row._journalMeta === "object" ? row._journalMeta : null;
        const isMj = Boolean(jMeta?.isManualJournal || ref.toLowerCase().startsWith("manual journal"));
        if (!isMj) return false;
        const jId = String(jMeta?.journalId || ref || row[8] || "jnl").trim().replace(/-\d+$/, "") || "jnl";
        const occKey = `${jId}|${normCat}`;
        const occIdx = occCounterMap.get(occKey) || 0;
        occCounterMap.set(occKey, occIdx + 1);
        const builtKey = `${jId}::${normCat}::${occIdx}`;
        const docPart = String(jMeta?.docNumber || ref.replace(/^Manual Journal\s*[-–]?\s*/i, "").trim() || jId).toLowerCase();
        const matchIdx = matchList.findIndex((be, bi) => {
          if (matchedIdxSet.has(bi)) return false;
          if (be.lineKey && be.lineKey === builtKey) return true;
          if (be.normalizedAccount !== normCat) return false;
          if (be.journalId && be.journalId === jId && Math.abs(be.signedNetAmount - net) < 0.02) return true;
          if (be.docNumber && be.docNumber.toLowerCase() === docPart && Math.abs(be.signedNetAmount - net) < 0.02) return true;
          return false;
        });
        if (matchIdx !== -1) {
          matchedIdxSet.add(matchIdx);
          return true;
        }
        return false;
      };
      if (invDate && invDate.getFullYear() === targetYear && invDate.getMonth() === targetMonth) {
        // Check whether this manual journal line is held/excluded/spread by YE journal treatment
        isBackedOutYeLine = checkBackedOutYeLineForYm_(yeBackedEntriesForMonth, yeMatchedBackoutIdx, yeOccCounter);
        if (isBackedOutYeLine) continue;

        accrualVat += vat;
        monthTxns.push({
          d: fmtDate_(invDate),
          c: cleanCat,
          s: desc,
          r: ref,
          n: Math.round(net * 100) / 100,
          v: Math.round(vat * 100) / 100,
          g: Math.round(gross * 100) / 100,
          p: paidDate ? fmtDate_(paidDate) : "",
          u: false,
        });
        billsSumByCatNorm.set(normCat, (billsSumByCatNorm.get(normCat) || 0) + net);
      }

      if (paidDate && paidDate.getFullYear() === targetYear && paidDate.getMonth() === targetMonth) {
        if (!invDate || invDate.getFullYear() !== targetYear || invDate.getMonth() !== targetMonth) {
          const invMonthKey = invDate ? monthKeyFromDate_(invDate) : "";
          const invYeList = invMonthKey ? (yeJournalDeltas?.backedOutMatchEntriesByYm?.get?.(invMonthKey) || []) : [];
          if (invYeList.length > 0 && checkBackedOutYeLineForYm_(invYeList, new Set(), new Map())) {
            continue;
          }
        }
        cashVat += vat;
      }
    }

    // Deduplicate unreconciled items (1-to-1 and 2-item split)
    const unrecForMonth = unreconciledMap.get(monthKey) || [];
    const unrecSumByCatNorm = new Map();
    const matchedBillIndices = new Set();

    for (const u of unrecForMonth) {
      const uGross = Math.round((u.g || 0) * 100) / 100;
      const uNet = Math.round((u.n || 0) * 100) / 100;
      const uDate = parseDateSafe_(u.d);
      const uDescClean = String(u.s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
      const uPayeeTokens = String(u.s || "")
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, " ")
        .split(/\s+/)
        .filter((t) => t.length >= 3 && !["ltd", "limited", "inc", "plc", "llc", "the", "and", "for", "trading"].includes(t));
      const isProcessor =
        uDescClean.includes("gocardless") ||
        uDescClean.includes("stripe") ||
        uDescClean.includes("paypal") ||
        uDescClean.includes("worldpay");

      const matchesPayeeForSplit = (bDesc) => {
        if (isProcessor) return true;
        const bRaw = String(bDesc || "").toLowerCase();
        const bClean = bRaw.replace(/[^a-z0-9]/g, "");
        if (!uDescClean || !bClean) return false;
        if (uDescClean.includes(bClean) || bClean.includes(uDescClean)) return true;
        const bBaseClean = bRaw.split("(")[0].replace(/[^a-z0-9]/g, "");
        if (bBaseClean.length >= 3 && (uDescClean.includes(bBaseClean) || bBaseClean.includes(uDescClean))) return true;
        return uPayeeTokens.some((tok) => bClean.includes(tok));
      };

      let isAlreadyReconciledInActuals = false;
      for (let bIdx = 0; bIdx < monthTxns.length; bIdx++) {
        if (matchedBillIndices.has(bIdx)) continue;
        const bill = monthTxns[bIdx];
        if (bill.r === "P&L" || bill.u) continue;
        const bGross = Math.round((bill.g || 0) * 100) / 100;
        const bNet = Math.round((bill.n || 0) * 100) / 100;
        const bDescClean = String(bill.s || "").toLowerCase().replace(/[^a-z0-9]/g, "");

        const amountMatches =
          Math.abs(uGross - bGross) <= 0.02 ||
          Math.abs(uNet - bNet) <= 0.02 ||
          Math.abs(uGross - bNet) <= 0.02 ||
          Math.abs(uNet - bGross) <= 0.02;
        if (!amountMatches) continue;

        const bDate = parseDateSafe_(bill.d);
        let dateMatches = true;
        if (uDate && bDate) {
          const diffDays = Math.abs(uDate.getTime() - bDate.getTime()) / 86400000;
          dateMatches = diffDays <= 5;
        }
        if (!dateMatches) continue;

        const hasBothDescs = Boolean(uDescClean && bDescClean);
        const textMatches =
          (hasBothDescs && (uDescClean.includes(bDescClean) || bDescClean.includes(uDescClean))) ||
          isProcessor ||
          (!hasBothDescs && Math.abs(uGross - bGross) <= 0.01 && dateMatches);
        if (textMatches) {
          isAlreadyReconciledInActuals = true;
          matchedBillIndices.add(bIdx);
          break;
        }
      }

      if (!isAlreadyReconciledInActuals && Math.abs(uGross) > 0) {
        const candidateBills = [];
        for (let bIdx = 0; bIdx < monthTxns.length; bIdx++) {
          if (matchedBillIndices.has(bIdx)) continue;
          const b = monthTxns[bIdx];
          if (b.r === "P&L" || b.u) continue;
          if ((uGross > 0 && (b.g || 0) <= 0) || (uGross < 0 && (b.g || 0) >= 0)) continue;
          if (!matchesPayeeForSplit(b.s)) continue;
          const bDate = parseDateSafe_(b.d);
          const diffDays = uDate && bDate ? Math.abs(uDate.getTime() - bDate.getTime()) / 86400000 : 0;
          if (diffDays <= 5) {
            candidateBills.push({
              bIdx,
              bDate,
              gross: Math.round((b.g || 0) * 100) / 100,
              net: Math.round((b.n || 0) * 100) / 100,
            });
          }
        }
        for (let i = 0; i < candidateBills.length; i++) {
          for (let j = i + 1; j < candidateBills.length; j++) {
            if (isProcessor && candidateBills[i].bDate && candidateBills[j].bDate) {
              const pairDays = Math.abs(candidateBills[i].bDate.getTime() - candidateBills[j].bDate.getTime()) / 86400000;
              if (pairDays > 2) continue;
            }
            const sumGross = Math.round((candidateBills[i].gross + candidateBills[j].gross) * 100) / 100;
            const sumNet = Math.round((candidateBills[i].net + candidateBills[j].net) * 100) / 100;
            if (Math.abs(uGross - sumGross) <= 0.02 || Math.abs(uNet - sumNet) <= 0.02) {
              isAlreadyReconciledInActuals = true;
              matchedBillIndices.add(candidateBills[i].bIdx);
              matchedBillIndices.add(candidateBills[j].bIdx);
              break;
            }
          }
          if (isAlreadyReconciledInActuals) break;
        }
      }

      if (isAlreadyReconciledInActuals) continue;
      monthTxns.push(u);
      accrualVat += u.v || 0;
      cashVat += u.v || 0;
      const norm = String(u.c || "").replace(/^\d+\s*[-–]\s*/, "").toLowerCase().trim();
      unrecSumByCatNorm.set(norm, (unrecSumByCatNorm.get(norm) || 0) + (u.n || 0));
    }

    // 2.5 On-Demand Targeted Single-Month P&L Check
    let plMonthData = plDataByMonth.get(monthKey);
    let hasPlForMonth = Boolean(plMonthData && plMonthData.categories && plMonthData.categories.size > 0);
    const isMissingPlData = !hasPlForMonth;

    const storedFp = nextFingerprints[monthKey];
    const freshFp = freshFingerprints[monthKey] || { count: 0, netSum: 0 };

    let hasFingerprintChanged = false;
    if (!storedFp) {
      if (!isMissingPlData) {
        nextFingerprints[monthKey] = {
          count: freshFp.count,
          netSum: freshFp.netSum,
          catSig: freshFp.catSig || "",
          depChecked: true,
          lastCheckedAt: nowDate.getTime(),
        };
      } else {
        hasFingerprintChanged = true;
      }
    } else if (storedFp.count !== freshFp.count || Math.abs(storedFp.netSum - freshFp.netSum) > 0.01) {
      hasFingerprintChanged = true;
    } else if (typeof storedFp.catSig !== "string") {
      storedFp.catSig = freshFp.catSig || "";
    } else if (storedFp.catSig !== (freshFp.catSig || "")) {
      hasFingerprintChanged = true;
    }

    const isLatestFinalized = monthKey === latestFinalizedMonthKey;
    const SIX_HOURS_MS = 6 * 60 * 60 * 1000;
    const nowMs = nowDate.getTime();
    const lastCheckedAt = storedFp?.lastCheckedAt || 0;
    const isCooldownExpired = nowMs - lastCheckedAt > SIX_HOURS_MS;

    const depPolicyForPull = resolveMonthlyDepreciationForYm(effectiveDepConfig, monthKey, effectiveFyStartMonth1);
    const isDepMissing = Boolean(
      depPolicyForPull.mode !== "fixed_per_month" &&
      isLatestFinalized &&
      depreciationTargetRow !== -1 &&
      (!plMonthData || !plMonthData.depreciation) &&
      (!storedFp?.depChecked || isCooldownExpired)
    );

    let shouldFetchLivePl = false;
    if (isMissingPlData || hasFingerprintChanged || isDepMissing) {
      shouldFetchLivePl = true;
    } else if (isLatestFinalized && isCooldownExpired) {
      const alreadyChecked = Boolean(activeMonthCache && activeMonthCache[`PL_ACTIVE_MONTH_${monthKey}`]);
      if (!alreadyChecked) shouldFetchLivePl = true;
    }

    if (shouldFetchLivePl && typeof fetchSingleMonthPlFn === "function") {
      const fromDateStr = `${targetYear}-${String(targetMonth + 1).padStart(2, "0")}-01`;
      const lastDay = new Date(targetYear, targetMonth + 1, 0).getDate();
      const toDateStr = `${targetYear}-${String(targetMonth + 1).padStart(2, "0")}-${String(lastDay).padStart(2, "0")}`;

      const freshPl = await fetchSingleMonthPlFn(fromDateStr, toDateStr, targetYear, targetMonth, monthKey);
      if (freshPl) {
        plUpdates.push({ monthKey, targetYear, targetMonth, freshPl });
        if (!plMonthData) {
          plMonthData = { categories: new Map(), depreciation: 0 };
          plDataByMonth.set(monthKey, plMonthData);
        }
        // Clear stale non-zero categories omitted when Xero/QuickBooks drops £0.00 accounts
        if (freshPl.categories instanceof Map && freshPl.categories.size > 0) {
          plMonthData.categories.clear();
          freshPl.categories.forEach((item, norm) => {
            if (validCategoriesMap.has(norm)) {
              plMonthData.categories.set(norm, item.amount);
            }
          });
        }
        if (typeof freshPl.depreciation === "number" && Number.isFinite(freshPl.depreciation) && freshPl.depreciation !== 0) {
          plMonthData.depreciation = freshPl.depreciation;
        }
        hasPlForMonth = true;
        nextFingerprints[monthKey] = {
          count: freshFp.count,
          netSum: freshFp.netSum,
          catSig: freshFp.catSig || "",
          depChecked: true,
          lastCheckedAt: nowDate.getTime(),
        };
      }
      if (isLatestFinalized && activeMonthCache) {
        activeMonthCache[`PL_ACTIVE_MONTH_${monthKey}`] = "true";
      }
    }

    // 3. Automated Outgoings Categories Sync
    const lastDayOfMonth = new Date(targetYear, targetMonth + 1, 0);
    const monthEndStr = fmtDate_(lastDayOfMonth);

    const categoryChanges = [];
    let monthActionedYeJournalSourceYm = "";
    let monthNetDelta = 0;
    let monthOutgoingsBefore = 0;
    let monthOutgoingsAfter = 0;
    let categoriesDirty = false;
    const overwrittenFormulaRows = new Set();

    if (hasPlForMonth) {
      for (const [norm, unrecNet] of unrecSumByCatNorm.entries()) {
        if (Math.abs(unrecNet) < 0.01 || knownNormCats.has(norm)) continue;
        const meta = validCategoriesMap.get(norm) || extraUnreconCategoriesMap.get(norm);
        if (!meta) continue;
        let freeRowNum = -1;
        if (otherExpStartRow !== -1 && expenseScanEndRow !== -1) {
          for (let r = dataStartRow; r <= expenseScanEndRow; r++) {
            if (r === depreciationTargetRow || r === 225 || r === 226 || r === 238) continue;
            if (String(nextOutgoingsValues[r - 1]?.[0] || "").trim() === "") {
              freeRowNum = r;
              break;
            }
          }
        }
        if (freeRowNum === -1) continue;
        const safeName = sanitizeSheetCell_(meta.displayName);
        const r0 = freeRowNum - 1;
        setGridCell_(nextOutgoingsValues, r0, 0, safeName);
        for (let dIdx = 0; dIdx < meta.defaults.length; dIdx++) {
          setGridCell_(nextOutgoingsValues, r0, 1 + dIdx, meta.defaults[dIdx]);
        }
        addedCategoryRows.push({ rowNum: freeRowNum, name: safeName, defaults: meta.defaults });
        outgoingsCategoryRows.push({
          rowIdx: r0,
          rowNum: freeRowNum,
          name: safeName,
          normName: norm,
          isDepreciation: false,
        });
        outgoingsCategoryRows.sort((a, b) => a.rowNum - b.rowNum);
        knownNormCats.add(norm);
        categoryRangeStartRow = outgoingsCategoryRows.length > 0 ? outgoingsCategoryRows[0].rowNum : -1;
        categoryRangeEndRow = outgoingsCategoryRows.length > 0 ? outgoingsCategoryRows[outgoingsCategoryRows.length - 1].rowNum : -1;
        categoryRangeHeight =
          categoryRangeStartRow !== -1 && categoryRangeEndRow !== -1
            ? categoryRangeEndRow - categoryRangeStartRow + 1
            : 0;
      }
    }

    for (const cat of outgoingsCategoryRows) {
      let targetVal = 0;
      const curCatVal = parseFloat(nextOutgoingsValues[cat.rowIdx][c]) || 0;

      if (cat.isDepreciation) {
        const depPolicy = resolveMonthlyDepreciationForYm(effectiveDepConfig, monthKey, effectiveFyStartMonth1);
        const yeDepBackout = Number(yeJournalDeltas?.depreciationBackoutByYm?.[monthKey]) || 0;
        const yeDepSpread = Number(yeJournalDeltas?.depreciationSpreadAddByYm?.[monthKey]) || 0;
        const hasYeDepAdj = Math.abs(yeDepBackout) >= 0.005 || Math.abs(yeDepSpread) >= 0.005;

        if (depPolicy.mode === "fixed_per_month") {
          targetVal = Math.round(depPolicy.monthlyAmount * 100) / 100;
          if (targetVal > 0) {
            monthTxns.push({
              d: monthEndStr,
              c: cat.name,
              s: "Fixed monthly depreciation",
              r: "PULSE",
              n: targetVal,
              v: 0,
              g: targetVal,
              p: "",
              u: false,
            });
          }
        } else {
          if (hasYeDepAdj) {
            const basePlDep = plMonthData && plMonthData.depreciation ? Number(plMonthData.depreciation) : 0;
            targetVal = Math.round((basePlDep - yeDepBackout + yeDepSpread) * 100) / 100;
          } else if (plMonthData && Number(plMonthData.depreciation || 0) !== 0) {
            targetVal = Number(plMonthData.depreciation);
          } else if (curCatVal > 0) {
            targetVal = curCatVal;
          } else {
            targetVal = 0;
          }

          if (Math.abs(targetVal) >= 0.005) {
            const baseAfterBackout = Math.round(((plMonthData?.depreciation || 0) - yeDepBackout) * 100) / 100;
            if (Math.abs(baseAfterBackout) >= 0.005 && !hasYeDepAdj) {
              monthTxns.push({
                d: monthEndStr,
                c: cat.name,
                s: "Depreciation (from P&L)",
                r: "P&L",
                n: Math.round(targetVal * 100) / 100,
                v: 0,
                g: Math.round(targetVal * 100) / 100,
                p: "",
                u: false,
              });
            } else {
              if (Math.abs(baseAfterBackout) >= 0.005) {
                monthTxns.push({
                  d: monthEndStr,
                  c: cat.name,
                  s: "Depreciation (from P&L)",
                  r: "P&L",
                  n: baseAfterBackout,
                  v: 0,
                  g: baseAfterBackout,
                  p: "",
                  u: false,
                });
              }
              if (Math.abs(yeDepSpread) >= 0.005) {
                monthTxns.push({
                  d: monthEndStr,
                  c: cat.name,
                  s: "Year-end journal spread (1/12 of FY)",
                  r: "YE-SPREAD",
                  n: Math.round(yeDepSpread * 100) / 100,
                  v: 0,
                  g: Math.round(yeDepSpread * 100) / 100,
                  p: "",
                  u: false,
                });
              }
            }
          }
        }
      } else {
        const unrecNet = unrecSumByCatNorm.get(cat.normName) || 0;
        const billsSum = billsSumByCatNorm.get(cat.normName) || 0;
        const yeBackout = Number(yeJournalDeltas?.backoutBySourceYmAndCat?.[monthKey]?.[cat.normName]) || 0;
        const yeSpreadAdd = Number(yeJournalDeltas?.spreadAddByTargetYmAndCat?.[monthKey]?.[cat.normName]) || 0;

        if (hasPlForMonth && plMonthData.categories.has(cat.normName)) {
          const rawPlVal = plMonthData.categories.get(cat.normName) || 0;
          const adjustedPlBase = Math.round((rawPlVal - yeBackout) * 100) / 100;
          targetVal = Math.round((adjustedPlBase + yeSpreadAdd + unrecNet) * 100) / 100;
          const journalDiff = Math.round((adjustedPlBase - billsSum) * 100) / 100;
          if (Math.abs(journalDiff) >= 0.01) {
            monthTxns.push({
              d: monthEndStr,
              c: cat.name,
              s: "Journal / adjustment (from P&L)",
              r: "P&L",
              n: journalDiff,
              v: 0,
              g: journalDiff,
              p: "",
              u: false,
            });
          }
          if (Math.abs(yeSpreadAdd) >= 0.01) {
            monthTxns.push({
              d: monthEndStr,
              c: cat.name,
              s: "Year-end journal spread (1/12 of FY)",
              r: "YE-SPREAD",
              n: Math.round(yeSpreadAdd * 100) / 100,
              v: 0,
              g: Math.round(yeSpreadAdd * 100) / 100,
              p: "",
              u: false,
            });
          }
        } else if (hasPlForMonth) {
          const adjustedPlBase = Math.round((0 - yeBackout) * 100) / 100;
          targetVal = Math.round((adjustedPlBase + yeSpreadAdd + unrecNet) * 100) / 100;
          const journalDiff = Math.round((adjustedPlBase - billsSum) * 100) / 100;
          if (Math.abs(journalDiff) >= 0.01) {
            monthTxns.push({
              d: monthEndStr,
              c: cat.name,
              s: "Journal / adjustment (from P&L)",
              r: "P&L",
              n: journalDiff,
              v: 0,
              g: journalDiff,
              p: "",
              u: false,
            });
          }
          if (Math.abs(yeSpreadAdd) >= 0.01) {
            monthTxns.push({
              d: monthEndStr,
              c: cat.name,
              s: "Year-end journal spread (1/12 of FY)",
              r: "YE-SPREAD",
              n: Math.round(yeSpreadAdd * 100) / 100,
              v: 0,
              g: Math.round(yeSpreadAdd * 100) / 100,
              p: "",
              u: false,
            });
          }
        } else {
          targetVal = curCatVal;
        }
      }

      const isSystemRecharged = cat.rowNum === 225 || cat.rowNum === 226 || cat.rowNum === 238;
      const depPolicyForAuth = cat.isDepreciation
        ? resolveMonthlyDepreciationForYm(effectiveDepConfig, monthKey, effectiveFyStartMonth1)
        : null;
      const isPlAuthoritative = cat.isDepreciation
        ? Boolean(
            depPolicyForAuth?.mode === "fixed_per_month" ||
            (plMonthData && plMonthData.depreciation > 0) ||
            Math.abs(Number(yeJournalDeltas?.depreciationBackoutByYm?.[monthKey]) || 0) >= 0.005 ||
            Math.abs(Number(yeJournalDeltas?.depreciationSpreadAddByYm?.[monthKey]) || 0) >= 0.005
          )
        : Boolean(hasPlForMonth);
      const existingCellF = formulasGrid[cat.rowIdx]?.[c];
      const hasExistingFormula = typeof existingCellF === "string" && existingCellF.startsWith("=");
      const didCategoryChange = Math.abs(curCatVal - targetVal) > 0.01;
      const releasedInfo = !isSystemRecharged ? releasedCategoryMap.get(cat.normName) || null : null;
      const effectiveBeforeVal = releasedInfo?.prePopulatedBaselineZero ? 0 : curCatVal;
      const didLoggableChange = Math.abs(effectiveBeforeVal - targetVal) > 0.01;

      if (!isSystemRecharged || didCategoryChange) {
        monthOutgoingsBefore += effectiveBeforeVal;
        monthOutgoingsAfter += didCategoryChange ? targetVal : curCatVal;
      }

      if (didCategoryChange) {
        nextOutgoingsValues[cat.rowIdx][c] = targetVal;
        categoriesDirty = true;
        dirtyCategoryRowNumsSet.add(cat.rowNum);
        if (isPlAuthoritative && !isSystemRecharged) {
          overwrittenFormulaRows.add(cat.rowIdx);
        }
      } else if (isPlAuthoritative && !isSystemRecharged && hasExistingFormula) {
        nextOutgoingsValues[cat.rowIdx][c] = targetVal;
        categoriesDirty = true;
        dirtyCategoryRowNumsSet.add(cat.rowNum);
        overwrittenFormulaRows.add(cat.rowIdx);
      }

      if (didLoggableChange) {
        const delta = targetVal - effectiveBeforeVal;
        const reasonLines = buildOutgoingsCategoryChangeLines_(
          cat,
          monthKey,
          effectiveBeforeVal,
          targetVal,
          monthTxns,
          plSyncDiffContext
        );
        if (!monthActionedYeJournalSourceYm) {
          const hasSpread = cat.isDepreciation
            ? Math.abs(Number(yeJournalDeltas?.depreciationSpreadAddByYm?.[monthKey]) || 0) >= 0.005
            : Math.abs(Number(yeJournalDeltas?.spreadAddByTargetYmAndCat?.[monthKey]?.[cat.normName]) || 0) >= 0.005;
          const hasActionedBackout = (yeJournalDeltas?.backedOutMatchEntriesByYm?.get?.(monthKey) || []).some(
            (e) => (e.treatment === "spread_fy" || e.treatment === "exclude") && (cat.isDepreciation ? true : e.normalizedAccount === cat.normName)
          );
          const hasYeSpreadReason = reasonLines.some((l) => /\[Ref:\s*YE-SPREAD\]|Year-end journal spread/i.test(l));
          if (hasSpread || hasActionedBackout || hasYeSpreadReason) {
            monthActionedYeJournalSourceYm =
              yeJournalDeltas?.spreadSourcePeriodYmByTargetYm?.[monthKey] || monthKey;
          }
        }
        const reasonBlock = reasonLines.length > 0 ? "\n" + reasonLines.join("\n") : "";
        const categoryDisplayLabel = releasedInfo
          ? `${cat.name} (released from quarantine)`
          : cat.name;
        categoryChanges.push(
          `• ${categoryDisplayLabel}: ${formatOutgoingsCurrency_(effectiveBeforeVal)} → ${formatOutgoingsCurrency_(targetVal)} (${formatOutgoingsSignedCurrency_(delta)})${reasonBlock}`
        );
        monthNetDelta += delta;
      }
    }

    monthTxns.sort((a, b) => {
      const da = new Date(a.d).getTime() || 0;
      const db = new Date(b.d).getTime() || 0;
      return da - db;
    });

    const newJson = isMonthComplete || monthTxns.length > 0 ? JSON.stringify(monthTxns) : "";
    const newCashVat = Math.round(cashVat * 100) / 100;
    const newAccrualVat = Math.round(accrualVat * 100) / 100;

    const isJsonEqual = curJson === newJson;
    const isCashVatEqual = hasCurCashCell && Math.abs(curCashVat - newCashVat) < 0.01;
    const isAccrualVatEqual = hasCurAccrualCell && Math.abs(curAccrualVat - newAccrualVat) < 0.01;

    let categorySlice = null;
    if (categoryRangeStartRow !== -1 && categoryRangeHeight > 0 && categoriesDirty) {
      categorySlice = [];
      for (let r = categoryRangeStartRow - 1; r < categoryRangeEndRow; r++) {
        const existingF = formulasGrid[r]?.[c];
        const hasFormula = typeof existingF === "string" && existingF.startsWith("=");
        const row1 = r + 1;
        if (row1 === 225 || row1 === 226 || row1 === 238 || (hasFormula && !overwrittenFormulaRows.has(r))) {
          categorySlice.push([hasFormula ? existingF : nextOutgoingsValues[r][c]]);
        } else {
          const rawVal = nextOutgoingsValues[r][c];
          categorySlice.push([typeof rawVal === "string" ? sanitizeSheetCell_(rawVal) : rawVal]);
        }
      }
    }

    const row300Changed = !isJsonEqual || !isCashVatEqual || !isAccrualVatEqual;
    if (row300Changed) {
      setGridCell_(nextOutgoingsValues, 299, c, newJson);
      setGridCell_(nextOutgoingsValues, 303, c, newCashVat);
      setGridCell_(nextOutgoingsValues, 304, c, newAccrualVat);
    }

    if (categoriesDirty || row300Changed) {
      changedMonthColumns.push({
        col1: colIdx,
        monthKey,
        categoriesDirty,
        categoryRangeStartRow,
        categoryRangeEndRow,
        categorySlice,
        row300Changed,
        newJson,
        newCashVat,
        newAccrualVat,
      });
      updatedMonthsCount++;
    } else {
      skippedMonthsCount++;
    }

    if (categoryChanges.length > 0) {
      const beforeRounded = Math.round(monthOutgoingsBefore * 100) / 100;
      const afterRounded = Math.round(monthOutgoingsAfter * 100) / 100;
      const netDeltaRounded = Math.round(monthNetDelta * 100) / 100;
      const formattedDelta = formatOutgoingsSignedCurrency_(netDeltaRounded);
      const monthLabel = formatOutgoingsMonthLabel_(monthKey);
      const yeNoteLine = monthActionedYeJournalSourceYm
        ? `\n  - Driven by actioned year-end journal (${formatOutgoingsMonthLabel_(monthActionedYeJournalSourceYm)}, period ${monthActionedYeJournalSourceYm})`
        : "";
      autoLogEntries.push({
        category: "EXPENSES",
        summary: `P&L outgoings updated: ${monthKey} (${formattedDelta})`,
        details:
          `${monthLabel}: Automated P&L sync updated expenses for finalised month: ${formatOutgoingsCurrency_(beforeRounded)} → ${formatOutgoingsCurrency_(afterRounded)} (${formattedDelta}):\n` +
          categoryChanges.join("\n") +
          yeNoteLine,
      });
    }
  }

  // Catch any brand-new unmapped categories discovered during on-demand single-month live P&L pulls
  if (allowQuarantine && plCompData && plUpdates.length > 0) {
    const freshTitleSet = new Set();
    const freshPlRows = [["Description"]];
    for (const upd of plUpdates) {
      const cats = upd?.freshPl?.categories;
      if (!cats || typeof cats.forEach !== "function") continue;
      cats.forEach((item) => {
        const title = String(item?.originalTitle || "").trim();
        if (title && !freshTitleSet.has(title.toLowerCase())) {
          freshTitleSet.add(title.toLowerCase());
          freshPlRows.push([title]);
        }
      });
    }
    if (freshPlRows.length > 1) {
      const postQRes = computeQuarantineUnmappedPLCategories_({
        plFromAppGrid: freshPlRows,
        plCompGrid: plCompData,
        keyInfoGrid,
        tenantKeyInfo,
        outgoingsValues: nextOutgoingsValues,
        knownNormCats,
      });
      if (postQRes.quarantined.length > 0) {
        quarantined.push(...postQRes.quarantined);
        autoLogEntries.push(...postQRes.autoLogEntries);
        nextPlCompB180To229 = postQRes.nextPlCompB180To229;
        for (const qItem of postQRes.quarantined) {
          setGridCell_(plCompData, qItem.targetRow1 - 1, 1, qItem.safeTitle);
          const qNorm = String(qItem.safeTitle || qItem.rawTitle || "").replace(/^\d+\s*[-–]\s*/, "").toLowerCase().trim();
          if (qNorm) quarantinedNormSet.add(qNorm);
        }
      }
    }
  }

  return {
    success: true,
    updatedMonthsCount,
    skippedMonthsCount,
    lastCol,
    nextOutgoingsValues,
    labelEdits,
    clearedInvalidRows,
    categoryRangeStartRow,
    categoryRangeEndRow,
    changedMonthColumns,
    clearedUnfinalizedCols,
    addedCategoryRows,
    dirtyCategoryRowNums: [...dirtyCategoryRowNumsSet].sort((a, b) => a - b),
    reconCr1Updates,
    plUpdates,
    quarantined,
    nextPlCompB180To229,
    autoLogEntries,
    nextFingerprints,
    summaryMsg: `[Expense Breakdown] Synced: ${updatedMonthsCount} month(s) updated, ${skippedMonthsCount} unchanged month(s) skipped.`,
  };
}

// ============================================================================
// 7. PURE-ENTITY ORCHESTRATOR DISPATCHERS (STAGE 4C-1)
// ============================================================================

export async function pushOutgoingsToClientSheetDirect(
  ctx,
  { sheets = null, includeUnreconciled = false, selectedCheckboxes = null, dryRun = false } = {}
) {
  void sheets;
  const { pushOutgoingsPureEntity } = await import("./automators/pureOutgoingsAutomatorService.js");
  return pushOutgoingsPureEntity(ctx, { includeUnreconciled, selectedCheckboxes, dryRun });
}

export async function pullOutgoingsNotesDirect(
  ctx,
  { sheets = null, dryRun = false, skipComparisonRecompute = false } = {}
) {
  void sheets;
  const { pullOutgoingsNotesPureEntity } = await import("./automators/pureOutgoingsAutomatorService.js");
  return pullOutgoingsNotesPureEntity(ctx, { dryRun, skipComparisonRecompute });
}

export async function syncExpenseTransactionBreakdownDirect(
  ctx,
  {
    sheets = null,
    injectedExpenseRows = null,
    skipBankAutoRecon = false,
    dryRun = false,
    skipComparisonRecompute = false,
    fetchSingleMonthPlFnOverride = null,
    nowDate = new Date(),
    targetMonthKey = "",
    suppressOutgoingsUpdateAutoLog = false,
  } = {}
) {
  void sheets;
  const { syncExpenseTransactionBreakdownPureEntity } = await import("./automators/pureOutgoingsAutomatorService.js");
  return syncExpenseTransactionBreakdownPureEntity(ctx, {
    injectedExpenseRows,
    skipBankAutoRecon,
    dryRun,
    skipComparisonRecompute,
    fetchSingleMonthPlFnOverride,
    nowDate,
    targetMonthKey,
    suppressOutgoingsUpdateAutoLog,
  });
}

export async function pushOutgoingsAndExpenseBreakdownDirect(
  ctx,
  { sheets = null, includeUnreconciled = false, selectedCheckboxes = null, dryRun = false } = {}
) {
  void sheets;
  let pushRes = null;
  try {
    pushRes = await pushOutgoingsToClientSheetDirect(ctx, { includeUnreconciled, selectedCheckboxes, dryRun });
  } catch (err) {
    console.warn(`[Phase7E] Combined pushOutgoings warning (${ctx?.clientName}):`, err?.message || err);
  }

  let breakdownRes = null;
  try {
    breakdownRes = await syncExpenseTransactionBreakdownDirect(ctx, { dryRun });
  } catch (err) {
    console.warn(`[Phase7E] Combined syncExpenseBreakdown warning (${ctx?.clientName}):`, err?.message || err);
  }

  return { success: true, pushRes, breakdownRes };
}
