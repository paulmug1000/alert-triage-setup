/**
 * ============================================================================
 * PULSE PHASE 11 STAGE 6: SHEET BRIDGE TAB RECONSTRUCTOR
 * ============================================================================
 * Canonical Bridge-only reconstruction of 2D tab grids (`Salaries`,
 * `Outgoings`, `OutgNotes`, `NBtoFind`, `Budget`, plus Recon `YYMM` / `PLAdds` /
 * `Data` / `KeyInfo` / `Template`) strictly for outbound Google Sheet Bridge
 * projection (`services/sheetBridge/sheetBridgeProjector.js`) and Stage-7
 * setup/export transitional compatibility.
 *
 * Non-Bridge application engines (`pureRelationalCalcEngine`, `mgmtRepEngine`,
 * `eomNarrativeService`, `eomRevenueCheckService`, `triageAnalyzerService`,
 * `nativeMasterComparisonService`) must NEVER depend on this module.
 * ============================================================================
 */

import {
  buildClientHeaderYmLookups,
  convertSalariesSemanticMapToColMap,
  convertYmMapToColMap,
} from "../phase8BridgeLayoutService.js";
import { serializeOutgoingPeriodTransactionsJson } from "../stage3SchemaStatus.js";
import { compactGrid2D, pickTypedOverRawValue } from "../utils/sheetPrimitives.js";
import {
  isReconMonthTab,
  projectReconPeriodToGrid,
  buildPlAddsGridFromAdjustments,
  rebuildReconPlAddsGridFromPeriods,
} from "../relationalReconService.js";
import {
  BUDGET_FY_META_COLS,
  getBudgetFyMetaCols,
  isBudgetPerFyEnabled,
  isPerFyBudgetSection,
  isBudgetSalaryTemplateFormula,
  isBudgetMakingUpCosTemplateFormula,
  resolveMakingUpCosPctForFy,
} from "../../utils/budgetCalcHelper.js";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/sheetBridge/sheetBridgeTabReconstructor.js must never run in browser code.");
}

const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const YEAR_MONTH_BANDS = [
  { fyIndex: 1, startCol: 6, count: 12, totalCol: 19 },
  { fyIndex: 2, startCol: 21, count: 12, totalCol: 34 },
  { fyIndex: 3, startCol: 36, count: 12, totalCol: 49 },
];

const MONTHLY_48_COLS = [];
for (const b of YEAR_MONTH_BANDS) {
  for (let i = 0; i < b.count; i++) MONTHLY_48_COLS.push(b.startCol + i);
}
const MONTHLY_48_COL_SET = new Set(MONTHLY_48_COLS);

const NBTF_ROLLUP_ROWS0 = [0, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 22, 23, 24];

const BUDGET_SECTION_ROWS = new Set();
for (let r = 4; r <= 123; r++) BUDGET_SECTION_ROWS.add(r);
for (let r = 126; r <= 143; r++) BUDGET_SECTION_ROWS.add(r);
for (let r = 149; r <= 253; r++) BUDGET_SECTION_ROWS.add(r);
for (let r = 259; r <= 290; r++) BUDGET_SECTION_ROWS.add(r);
for (let r = 297; r <= 325; r++) BUDGET_SECTION_ROWS.add(r);

function isNonEmptyCell_(val) {
  return val !== undefined && val !== null && val !== "";
}

function parseOutgoingNumericCell_(val) {
  if (typeof val === "number") return Number.isFinite(val) ? val : null;
  if (typeof val !== "string") return null;
  const s = val.trim();
  if (!s || s === "-" || s === "—") return null;
  const negParen = s.startsWith("(") && s.endsWith(")");
  let body = (negParen ? s.slice(1, -1) : s).replace(/[£$€\s]/g, "");
  if (/^-?\d{1,3}(?:\.\d{3})+(?:,\d+)?$/.test(body)) {
    body = body.replace(/\./g, "").replace(",", ".");
  } else {
    body = body.replace(/,/g, "");
  }
  if (!body) return null;
  const n = Number(body);
  if (!Number.isFinite(n)) return null;
  return negParen ? -n : n;
}

function trimTrailingEmptyGridCells_(row) {
  if (!Array.isArray(row)) return [];
  let last = row.length - 1;
  while (last >= 0 && (row[last] === "" || row[last] === null || row[last] === undefined)) last--;
  return last >= 0 ? row.slice(0, last + 1) : [];
}

function setGridCellDirect_(grid, r0, c0, val) {
  while (grid.length <= r0) grid.push([]);
  while (grid[r0].length <= c0) grid[r0].push("");
  grid[r0][c0] = val !== undefined && val !== null ? val : "";
}

function applySparseRollupsToGrid_(valuesGrid, sparseRows = {}, { skipRow0 = false } = {}) {
  if (!sparseRows || typeof sparseRows !== "object") return;
  for (const [rKey, rowObj] of Object.entries(sparseRows)) {
    const r0 = parseInt(rKey, 10);
    if (!Number.isInteger(r0) || r0 < 0 || (skipRow0 && r0 === 0) || !rowObj || typeof rowObj !== "object") continue;
    for (const [cKey, val] of Object.entries(rowObj)) {
      const c0 = parseInt(cKey, 10);
      if (!Number.isInteger(c0) || c0 < 0) continue;
      setGridCellDirect_(valuesGrid, r0, c0, val);
    }
  }
}

function resolveOutgoingsSectionLocal_(rowNum) {
  if (rowNum >= 13 && rowNum <= 110) return "contractor";
  if (rowNum === 118 || rowNum === 119) return "dividend";
  if (rowNum >= 126 && rowNum <= 224) return "expense";
  if (rowNum >= 225 && rowNum <= 226) return "expense_total";
  if (rowNum >= 262 && rowNum <= 271) return "non_op_income";
  if (rowNum >= 282 && rowNum <= 291) return "non_op_expense";
  if (rowNum === 111 || rowNum === 112 || rowNum === 238) return "system";
  return null;
}

function clone2D_(grid) {
  if (!Array.isArray(grid)) return [];
  return grid.map((r) => (Array.isArray(r) ? [...r] : []));
}

function sortItemsBySortOrder_(items = []) {
  return [...(items || [])].sort((a, b) => {
    const sa = Number.isFinite(Number(a?.sort_order)) ? Number(a.sort_order) : 1e9;
    const sb = Number.isFinite(Number(b?.sort_order)) ? Number(b.sort_order) : 1e9;
    if (sa !== sb) return sa - sb;
    return String(a?.id || "").localeCompare(String(b?.id || ""));
  });
}

/**
 * Reconstructs `{ valuesGrid, notesGrid }` for a client operating input tab strictly
 * from a preloaded Phase 3 relational bundle for Google Sheet Bridge projection.
 */
export function reconstructBridgeInputsTabFromBundle(
  bundle,
  tabName,
  { ymLookupsOverride = null, strictYmWindow = false } = {}
) {
  if (!bundle) return { valuesGrid: [], notesGrid: {} };
  const rollups = bundle.rollups && typeof bundle.rollups === "object" ? bundle.rollups : {};
  const ymLookups = ymLookupsOverride || buildClientHeaderYmLookups({ rollups, inputsBundle: bundle });

  if (tabName === "Salaries") {
    const salR = rollups._salariesRollups && typeof rollups._salariesRollups === "object" ? rollups._salariesRollups : {};
    const targetLen = Math.max(0, Number(salR.rowCount) || 0);
    const valuesGrid = Array.from({ length: targetLen }, () => []);
    const notesGrid = {};
    if (salR.dateCells && typeof salR.dateCells === "object") notesGrid.__dateCells = salR.dateCells;
    if (salR.notes && typeof salR.notes === "object") {
      for (const [k, v] of Object.entries(salR.notes)) {
        if (!PROTOTYPE_KEYS.has(k) && v) notesGrid[k] = v;
      }
    }

    applySparseRollupsToGrid_(valuesGrid, salR.rows || {}, { skipRow0: strictYmWindow });

    const usedEmpRows = new Set();
    for (const emp of bundle.employees || []) {
      const rn = Number(emp?.sheet_row_num);
      if (emp?.sheet_row_num != null && Number.isInteger(rn) && rn >= 4 && rn <= 53) usedEmpRows.add(rn);
    }
    const allocateSalRow_ = (emp) => {
      const pinned = Number(emp?.sheet_row_num);
      if (emp?.sheet_row_num != null && Number.isInteger(pinned) && pinned >= 4 && pinned <= 53) return pinned;
      for (let cand = 4; cand <= 53; cand++) {
        if (!usedEmpRows.has(cand)) {
          usedEmpRows.add(cand);
          return cand;
        }
      }
      return null;
    };

    const orderedEmps = sortItemsBySortOrder_(bundle.employees || []);
    for (const emp of orderedEmps) {
      const rowNum = allocateSalRow_(emp);
      const r0 = rowNum !== null ? rowNum - 1 : -1;
      if (!Number.isInteger(r0) || r0 < 3 || r0 > 52) continue;
      const rawScalars = emp.raw_scalars && typeof emp.raw_scalars === "object" ? emp.raw_scalars : {};
      const mergeSemSalaryMap_ = (legacyObj, semObj, semMapObj) => {
        if (strictYmWindow) return { ...(semMapObj || {}) };
        const legCopy = legacyObj && typeof legacyObj === "object" ? { ...legacyObj } : {};
        if (semMapObj && semObj && ymLookups?.Salaries?.colToKey instanceof Map) {
          let minInWin = "";
          for (const key of ymLookups.Salaries.colToKey.values()) {
            const ym = String(key || "").slice(0, 7);
            if (/^\d{4}-\d{2}$/.test(ym) && (!minInWin || ym < minInWin)) minInWin = ym;
          }
          if (minInWin && Object.keys(semObj).some((k) => /^\d{4}-\d{2}/.test(k) && k.slice(0, 7) < minInWin)) {
            for (const c of ymLookups.Salaries.colToKey.keys()) delete legCopy[String(c)];
          }
        }
        return { ...legCopy, ...(semMapObj || {}) };
      };
      const semOverrides =
        emp.monthly_ym_overrides && typeof emp.monthly_ym_overrides === "object" && Object.keys(emp.monthly_ym_overrides).length > 0
          ? convertSalariesSemanticMapToColMap(emp.monthly_ym_overrides, ymLookups.Salaries)
          : null;
      const monthlyOverrides = mergeSemSalaryMap_(emp.monthly_overrides, emp.monthly_ym_overrides, semOverrides);
      const semForecasts =
        emp.monthly_ym_forecasts && typeof emp.monthly_ym_forecasts === "object" && Object.keys(emp.monthly_ym_forecasts).length > 0
          ? convertSalariesSemanticMapToColMap(emp.monthly_ym_forecasts, ymLookups.Salaries)
          : null;
      const monthlyForecasts = mergeSemSalaryMap_(emp.monthly_forecasts, emp.monthly_ym_forecasts, semForecasts);
      const semEffective =
        emp.monthly_ym_effective && typeof emp.monthly_ym_effective === "object" && Object.keys(emp.monthly_ym_effective).length > 0
          ? convertSalariesSemanticMapToColMap(emp.monthly_ym_effective, ymLookups.Salaries)
          : null;
      const monthlyEffective = mergeSemSalaryMap_(emp.monthly_effective, emp.monthly_ym_effective, semEffective);
      const customFormulas = emp.custom_formulas && typeof emp.custom_formulas === "object" ? emp.custom_formulas : {};
      const cellNotes = emp.cell_notes && typeof emp.cell_notes === "object" ? emp.cell_notes : {};

      const scalarFallback = {
        0: emp.employee_name || "",
        1: emp.role_title || "",
        2: emp.fte_salary ?? "",
        3: emp.fte ?? "",
        4: emp.start_date || "",
        5: emp.end_date || "",
        6: emp.delivery_pct ?? "",
        7: emp.student_loan_plan || "",
        8: emp.pension_pct || "",
      };
      for (let c = 0; c <= 8; c++) {
        const k = String(c);
        const hasRaw = Object.prototype.hasOwnProperty.call(rawScalars, k);
        const val = pickTypedOverRawValue({
          typedVal: scalarFallback[c],
          rawVal: hasRaw ? rawScalars[k] : "",
          hasRaw,
          isDateCol: c === 4 || c === 5,
        });
        if (isNonEmptyCell_(val)) setGridCellDirect_(valuesGrid, r0, c, val);
      }
      for (const [k, v] of Object.entries(monthlyOverrides)) {
        const c = parseInt(k, 10);
        if (Number.isInteger(c) && c >= 11 && isNonEmptyCell_(v)) setGridCellDirect_(valuesGrid, r0, c, v);
      }
      for (const [k, v] of Object.entries(monthlyForecasts)) {
        const c = parseInt(k, 10);
        if (Number.isInteger(c) && c >= 11 && isNonEmptyCell_(v)) setGridCellDirect_(valuesGrid, r0 + 150, c, v);
      }
      for (const [k, v] of Object.entries(monthlyEffective)) {
        const c = parseInt(k, 10);
        if (Number.isInteger(c) && c >= 0 && isNonEmptyCell_(v)) setGridCellDirect_(valuesGrid, r0 + 300, c, v);
      }
      for (const [k, nStr] of Object.entries(cellNotes)) {
        const c = parseInt(k, 10);
        if (Number.isInteger(c) && c >= 0 && nStr) notesGrid[`${r0}:${c}`] = nStr;
      }
    }

    for (let r = 0; r < valuesGrid.length; r++) valuesGrid[r] = trimTrailingEmptyGridCells_(valuesGrid[r]);
    return { valuesGrid, notesGrid };
  }

  if (tabName === "Outgoings") {
    const outR = rollups._outgoingsRollups && typeof rollups._outgoingsRollups === "object" ? rollups._outgoingsRollups : {};
    const hasNormalizedActuals =
      (Array.isArray(bundle.vatPeriodActuals) && bundle.vatPeriodActuals.length > 0) ||
      (Array.isArray(bundle.outgoingPeriodTransactions) && bundle.outgoingPeriodTransactions.length > 0);
    const targetLen = Math.max(hasNormalizedActuals ? 305 : 0, Number(outR.rowCount) || 0);
    const valuesGrid = Array.from({ length: targetLen }, () => []);
    const notesGrid = {};
    if (outR.dateCells && typeof outR.dateCells === "object") notesGrid.__dateCells = outR.dateCells;
    if (outR.bgColors && typeof outR.bgColors === "object") notesGrid.__bg_colors = outR.bgColors;
    if (outR.formulaRowCount != null) notesGrid.__formulaRowCount = Number(outR.formulaRowCount) || 0;
    if (outR.formulaColCounts && typeof outR.formulaColCounts === "object") notesGrid.__formulaColCounts = outR.formulaColCounts;
    if (outR.notes && typeof outR.notes === "object") {
      for (const [k, v] of Object.entries(outR.notes)) {
        if (!PROTOTYPE_KEYS.has(k) && v) notesGrid[k] = v;
      }
    }

    applySparseRollupsToGrid_(valuesGrid, outR.rows || {}, { skipRow0: strictYmWindow });

    if (hasNormalizedActuals && ymLookups?.Outgoings?.ymToCol) {
      for (const c of MONTHLY_48_COLS) {
        setGridCellDirect_(valuesGrid, 299, c, "");
        setGridCellDirect_(valuesGrid, 303, c, "");
        setGridCellDirect_(valuesGrid, 304, c, "");
      }
      const txnsByYm = new Map();
      for (const t of bundle.outgoingPeriodTransactions || []) {
        const ym = String(t?.period_ym || "").trim();
        if (!ym) continue;
        if (!txnsByYm.has(ym)) txnsByYm.set(ym, []);
        txnsByYm.get(ym).push(t);
      }
      const reconciledYms = new Set();
      for (const vr of bundle.vatPeriodActuals || []) {
        const ym = String(vr?.period_ym || "").trim();
        if (!ym) continue;
        if (vr.is_reconciled) reconciledYms.add(ym);
        const colIdx = ymLookups.Outgoings.ymToCol.get(ym);
        if (colIdx === undefined || colIdx === null) continue;
        if (vr.cash_vat_actual !== null && vr.cash_vat_actual !== undefined && vr.cash_vat_actual !== "") {
          setGridCellDirect_(valuesGrid, 303, colIdx, Number(vr.cash_vat_actual));
        } else if (vr.is_reconciled) {
          setGridCellDirect_(valuesGrid, 303, colIdx, "");
        }
        if (vr.accrual_vat_actual !== null && vr.accrual_vat_actual !== undefined && vr.accrual_vat_actual !== "") {
          setGridCellDirect_(valuesGrid, 304, colIdx, Number(vr.accrual_vat_actual));
        } else if (vr.is_reconciled) {
          setGridCellDirect_(valuesGrid, 304, colIdx, "");
        }
      }
      for (const [ym, txns] of txnsByYm.entries()) {
        const colIdx = ymLookups.Outgoings.ymToCol.get(ym);
        if (colIdx === undefined || colIdx === null) continue;
        setGridCellDirect_(valuesGrid, 299, colIdx, serializeOutgoingPeriodTransactionsJson(txns));
      }
      for (const ym of reconciledYms) {
        if (txnsByYm.has(ym)) continue;
        const colIdx = ymLookups.Outgoings.ymToCol.get(ym);
        if (colIdx === undefined || colIdx === null) continue;
        setGridCellDirect_(valuesGrid, 299, colIdx, "[]");
      }
    }

    const usedOutRows = new Set();
    const placedOutRowById = new Map();
    for (const it of bundle.outgoingItems || []) {
      const rn = Number(it?.sheet_row_num);
      if (it?.sheet_row_num != null && Number.isInteger(rn) && resolveOutgoingsSectionLocal_(rn)) {
        usedOutRows.add(rn);
        if (it.id) placedOutRowById.set(it.id, rn);
      }
    }
    const claimFreeOutR_ = (minR, maxR) => {
      for (let r = minR; r <= maxR; r++) {
        if (!usedOutRows.has(r)) {
          usedOutRows.add(r);
          return r;
        }
      }
      return null;
    };
    const orderedOutgoingItems = sortItemsBySortOrder_(bundle.outgoingItems || []);
    for (const it of orderedOutgoingItems) {
      if (!it || placedOutRowById.has(it.id)) continue;
      if (it.sheet_row_num != null && Number.isInteger(Number(it.sheet_row_num))) continue;
      const sec = String(it.section || "").trim().toLowerCase();
      let assigned = null;
      if (sec === "contractor" || sec === "contractors") assigned = claimFreeOutR_(13, 110);
      else if (sec === "making_up_cos") assigned = claimFreeOutR_(112, 112);
      else if (sec === "dividend" || sec === "dividends") assigned = claimFreeOutR_(118, 118) ?? claimFreeOutR_(119, 119);
      else if (sec === "expense" || sec === "expenses") {
        assigned = /^depreciation expense$/i.test(String(it.name || "").trim())
          ? claimFreeOutR_(224, 224) ?? claimFreeOutR_(126, 223)
          : claimFreeOutR_(126, 223) ?? claimFreeOutR_(224, 224);
      } else if (sec === "non_op_income") assigned = claimFreeOutR_(262, 271);
      else if (sec === "non_op_expense") assigned = claimFreeOutR_(282, 291);
      if (assigned !== null && it.id) placedOutRowById.set(it.id, assigned);
    }

    for (const it of bundle.outgoingItems || []) {
      const pinnedRn = it?.sheet_row_num != null ? Number(it.sheet_row_num) : NaN;
      const rowNum =
        it?.sheet_row_num != null && Number.isInteger(pinnedRn)
          ? pinnedRn
          : (it?.id && placedOutRowById.has(it.id) ? placedOutRowById.get(it.id) : NaN);
      const r0 = rowNum - 1;
      if (!resolveOutgoingsSectionLocal_(rowNum)) continue;

      const rawScalars = it.raw_scalars && typeof it.raw_scalars === "object" ? it.raw_scalars : {};
      const semMonthly =
        it.monthly_ym_amounts && typeof it.monthly_ym_amounts === "object" && Object.keys(it.monthly_ym_amounts).length > 0
          ? convertYmMapToColMap(it.monthly_ym_amounts, ymLookups.Outgoings.ymToCol)
          : null;
      const monthlyAmounts = (() => {
        if (strictYmWindow) return { ...(semMonthly || {}) };
        const legAmt = it.monthly_amounts && typeof it.monthly_amounts === "object" ? { ...it.monthly_amounts } : {};
        if (semMonthly && ymLookups?.Outgoings?.ymToCol instanceof Map) {
          let minInWin = "";
          for (const ym of ymLookups.Outgoings.ymToCol.keys()) {
            if (/^\d{4}-\d{2}$/.test(ym) && (!minInWin || ym < minInWin)) minInWin = ym;
          }
          if (minInWin && Object.keys(it.monthly_ym_amounts || {}).some((k) => /^\d{4}-\d{2}$/.test(k) && k < minInWin)) {
            for (const c of ymLookups.Outgoings.ymToCol.values()) delete legAmt[String(c)];
          }
        }
        return { ...legAmt, ...(semMonthly || {}) };
      })();
      const fyTotals = it.fy_totals && typeof it.fy_totals === "object" ? it.fy_totals : {};
      const customFormulas = it.custom_formulas && typeof it.custom_formulas === "object" ? it.custom_formulas : {};
      const cellNotes = it.cell_notes && typeof it.cell_notes === "object" ? it.cell_notes : {};

      const scalarFallback = {
        0: it.name || "",
        1: it.vat_applicable || "",
        2: it.invoice_timing || "",
        3: it.payment_timing || "",
        4: it.delivery_pct ?? "",
      };
      const isDivRow = it.section === "dividend" || rowNum === 118 || rowNum === 119;
      const isSysOutRow = rowNum === 225 || rowNum === 226 || rowNum === 238;
      for (let c = 0; c <= 5; c++) {
        const k = String(c);
        const hasRaw = Object.prototype.hasOwnProperty.call(rawScalars, k);
        const isExplicitBlankZeroCol4 =
          c === 4 && hasRaw && rawScalars[k] === "" && Number(scalarFallback[4] || 0) === 0;
        const isBlankSysTiming = isSysOutRow && c >= 2 && c <= 3 && (!hasRaw || rawScalars[k] === "");
        const val =
          (isDivRow && c >= 1 && c <= 3 && (!hasRaw || rawScalars[k] === "")) ||
          (isDivRow && c === 4 && !hasRaw && Number(scalarFallback[4] || 0) === 0) ||
          isBlankSysTiming ||
          isExplicitBlankZeroCol4
            ? ""
            : pickTypedOverRawValue({
                typedVal: c <= 4 ? scalarFallback[c] : undefined,
                rawVal: hasRaw ? rawScalars[k] : "",
                hasRaw,
              });
        if (isNonEmptyCell_(val)) setGridCellDirect_(valuesGrid, r0, c, val);
      }
      for (const c of MONTHLY_48_COLS) {
        const k = String(c);
        const val = Object.prototype.hasOwnProperty.call(monthlyAmounts, k) ? monthlyAmounts[k] : "";
        if (isNonEmptyCell_(val)) setGridCellDirect_(valuesGrid, r0, c, val);
      }
      for (const b of YEAR_MONTH_BANDS) {
        const tv = fyTotals[String(b.fyIndex)];
        if (rowNum === 112) {
          if (isNonEmptyCell_(tv)) setGridCellDirect_(valuesGrid, r0, b.totalCol, tv);
          continue;
        }
        const totalColFormula = String(customFormulas[String(b.totalCol)] || "").trim();
        if (totalColFormula.startsWith("=") && !/^=\s*SUM\s*\(/i.test(totalColFormula)) {
          if (isNonEmptyCell_(tv)) setGridCellDirect_(valuesGrid, r0, b.totalCol, tv);
          continue;
        }
        let bandSum = 0;
        let hasBandNumeric = false;
        for (let m = 0; m < b.count; m++) {
          const k = String(b.startCol + m);
          if (!Object.prototype.hasOwnProperty.call(monthlyAmounts, k)) continue;
          const n = parseOutgoingNumericCell_(monthlyAmounts[k]);
          if (n !== null) {
            bandSum += n;
            hasBandNumeric = true;
          }
        }
        const roundedSum = Math.round(bandSum * 100) / 100;
        const parsedTv = parseOutgoingNumericCell_(tv);
        if (typeof tv === "string" && parsedTv !== null && Math.abs(parsedTv - roundedSum) < 1e-6) {
          setGridCellDirect_(valuesGrid, r0, b.totalCol, tv);
        } else if (hasBandNumeric) {
          setGridCellDirect_(valuesGrid, r0, b.totalCol, roundedSum);
        } else if (isNonEmptyCell_(tv)) {
          setGridCellDirect_(valuesGrid, r0, b.totalCol, 0);
        }
      }
      for (const [k, nStr] of Object.entries(cellNotes)) {
        const c = parseInt(k, 10);
        if (Number.isInteger(c) && c >= 0 && nStr) notesGrid[`${r0}:${c}`] = nStr;
      }
    }

    for (let r = 0; r < valuesGrid.length; r++) valuesGrid[r] = trimTrailingEmptyGridCells_(valuesGrid[r]);
    return { valuesGrid, notesGrid };
  }

  if (tabName === "OutgNotes") {
    const outHdr = !strictYmWindow ? rollups._outgoingsRollups?.rows?.["0"] || null : null;
    const valuesGrid = Array.from({ length: 112 }, () => []);
    if (outHdr) applySparseRollupsToGrid_(valuesGrid, { 0: outHdr });
    const placedContrRowById = new Map();
    const usedContrRows = new Set();
    for (const it of bundle.outgoingItems || []) {
      const rn = Number(it?.sheet_row_num);
      if (it?.id && it?.sheet_row_num != null && Number.isInteger(rn) && rn >= 13 && rn <= 110) {
        placedContrRowById.set(it.id, rn);
        usedContrRows.add(rn);
      }
    }
    for (const it of sortItemsBySortOrder_(bundle.outgoingItems || [])) {
      if (!it?.id || placedContrRowById.has(it.id)) continue;
      if (String(it.section || "").trim().toLowerCase() !== "contractor") continue;
      for (let r = 13; r <= 110; r++) {
        if (!usedContrRows.has(r)) {
          usedContrRows.add(r);
          placedContrRowById.set(it.id, r);
          break;
        }
      }
    }
    const byCell = new Map();
    for (const e of bundle.contractorEntries || []) {
      const resolvedRow =
        e.sheet_row_num !== null && e.sheet_row_num !== undefined
          ? Number(e.sheet_row_num)
          : Number(
              placedContrRowById.get(e.outgoing_item_id) ||
              bundle.relLookup?.outgoingsByUuid?.get(e.outgoing_item_id)?.sheet_row_num ||
              0
            );
      const resolvedCol =
        !strictYmWindow && e.sheet_col_idx !== null && e.sheet_col_idx !== undefined
          ? Number(e.sheet_col_idx)
          : ymLookups.Outgoings.ymToCol.get(String(e.period_ym || "").trim());
      if (!Number.isInteger(resolvedRow) || !Number.isInteger(resolvedCol)) continue;
      const k = `${resolvedRow}:${resolvedCol}`;
      if (!byCell.has(k)) byCell.set(k, []);
      byCell.get(k).push({ ...e, _resolvedRow: resolvedRow, _resolvedCol: resolvedCol });
    }
    for (const list of byCell.values()) {
      list.sort((a, b) => (Number(a.block_order) || 0) - (Number(b.block_order) || 0));
      const first = list[0];
      const r0 = Number(first._resolvedRow) - 1;
      const c0 = Number(first._resolvedCol);
      if (r0 < 12 || r0 > 110 || !MONTHLY_48_COL_SET.has(c0)) continue;
      const formulaMeta = String(first.custom_formula || "");
      let combined = list.map((b) => String(b.raw_block ?? "")).join("");
      if (formulaMeta === "__number__" && combined !== "" && !Number.isNaN(Number(combined))) {
        combined = Number(combined);
      }
      if (isNonEmptyCell_(combined)) setGridCellDirect_(valuesGrid, r0, c0, combined);
    }
    for (let r = 0; r < valuesGrid.length; r++) valuesGrid[r] = trimTrailingEmptyGridCells_(valuesGrid[r]);
    return { valuesGrid, notesGrid: {} };
  }

  if (tabName === "NBtoFind") {
    const rec = bundle.nbRecord;
    const rr = rec?.reconciled_rollups && typeof rec.reconciled_rollups === "object" ? rec.reconciled_rollups : {};
    const nbMeta = rr._nbMeta && typeof rr._nbMeta === "object" ? rr._nbMeta : {};
    const targetLen = Math.max(25, Number(nbMeta.rowCount) || 0);
    const valuesGrid = Array.from({ length: targetLen }, () => []);
    const notesGrid = {};
    if (nbMeta.dateCells && typeof nbMeta.dateCells === "object") notesGrid.__dateCells = nbMeta.dateCells;

    if (rec) {
      for (const r0 of NBTF_ROLLUP_ROWS0) {
        if (strictYmWindow && r0 === 0) continue;
        const rowObj = rr[String(r0)];
        if (!rowObj || typeof rowObj !== "object") continue;
        for (const [cKey, val] of Object.entries(rowObj)) {
          const c0 = parseInt(cKey, 10);
          if (Number.isInteger(c0) && c0 >= 0 && isNonEmptyCell_(val)) {
            setGridCellDirect_(valuesGrid, r0, c0, val);
          }
        }
      }
      const rawCells = rec.raw_cells && typeof rec.raw_cells === "object" ? rec.raw_cells : {};
      for (const [k, val] of Object.entries(rawCells)) {
        const colon = k.indexOf(":");
        if (colon <= 0) continue;
        const r0 = parseInt(k.slice(0, colon), 10);
        const c0 = parseInt(k.slice(colon + 1), 10);
        if (Number.isInteger(r0) && Number.isInteger(c0) && isNonEmptyCell_(val)) {
          setGridCellDirect_(valuesGrid, r0, c0, val);
        }
      }
      const ymOverlayRows = [
        [2, rec.ym_manual_revenue_targets],
        [4, rec.ym_manual_direct_costs],
        [9, rec.ym_total_income_targets],
        [11, rec.ym_budget_targets],
        [24, rec.ym_use_nb_flags],
      ];
      for (const [r0, ymMap] of ymOverlayRows) {
        if (!ymMap || typeof ymMap !== "object" || Object.keys(ymMap).length === 0) continue;
        const colMap = convertYmMapToColMap(ymMap, ymLookups.NBtoFind.ymToCol);
        for (const [cKey, val] of Object.entries(colMap)) {
          const c0 = parseInt(cKey, 10);
          if (Number.isInteger(c0) && isNonEmptyCell_(val)) {
            setGridCellDirect_(valuesGrid, r0, c0, val);
          }
        }
      }
      const cellNotes = rec.cell_notes && typeof rec.cell_notes === "object" ? rec.cell_notes : {};
      for (const [k, nStr] of Object.entries(cellNotes)) {
        if (!PROTOTYPE_KEYS.has(k) && nStr) notesGrid[k] = nStr;
      }

      if (!String(valuesGrid[7]?.[0] ?? "").trim()) setGridCellDirect_(valuesGrid, 7, 0, "Use targets?");
      if (!String(valuesGrid[8]?.[0] ?? "").trim() && String(rec.use_targets ?? "").trim()) {
        setGridCellDirect_(valuesGrid, 8, 0, String(rec.use_targets).trim());
      }
      if (!String(valuesGrid[10]?.[0] ?? "").trim()) setGridCellDirect_(valuesGrid, 10, 0, "Use budget for revenue targets?");
      if (!String(valuesGrid[11]?.[0] ?? "").trim() && String(rec.use_budget_for_targets ?? "").trim()) {
        setGridCellDirect_(valuesGrid, 11, 0, String(rec.use_budget_for_targets).trim());
      }
      if (!String(valuesGrid[20]?.[0] ?? "").trim() && String(rec.direct_costs_pct ?? "").trim() !== "") {
        const dcNum = Number(rec.direct_costs_pct);
        setGridCellDirect_(valuesGrid, 20, 0, Number.isFinite(dcNum) ? dcNum : String(rec.direct_costs_pct).trim());
      }
    }

    for (let r = 0; r < valuesGrid.length; r++) valuesGrid[r] = trimTrailingEmptyGridCells_(valuesGrid[r]);
    return { valuesGrid, notesGrid };
  }

  if (tabName === "Budget") {
    const budR = rollups._budgetRollups && typeof rollups._budgetRollups === "object" ? rollups._budgetRollups : {};
    const targetLen = Math.max(0, Number(budR.rowCount) || 0);
    const valuesGrid = Array.from({ length: targetLen }, () => []);
    const notesGrid = {};
    if (budR.dateCells && typeof budR.dateCells === "object") notesGrid.__dateCells = budR.dateCells;
    if (budR.bgColors && typeof budR.bgColors === "object") notesGrid.__bg_colors = budR.bgColors;
    if (budR.formulaRowCount != null) notesGrid.__formulaRowCount = Number(budR.formulaRowCount) || 0;
    if (budR.formulaColCounts && typeof budR.formulaColCounts === "object") notesGrid.__formulaColCounts = budR.formulaColCounts;
    if (budR.notes && typeof budR.notes === "object") {
      for (const [k, v] of Object.entries(budR.notes)) {
        if (!PROTOTYPE_KEYS.has(k) && v) notesGrid[k] = v;
      }
    }

    applySparseRollupsToGrid_(valuesGrid, budR.rows || {}, { skipRow0: strictYmWindow });

    const perFy = isBudgetPerFyEnabled(bundle.budgetItems || [], budR);
    const fyStartYms = [
      String(ymLookups?.Budget?.colToYm?.get(6) || "").trim(),
      String(ymLookups?.Budget?.colToYm?.get(21) || "").trim(),
      String(ymLookups?.Budget?.colToYm?.get(36) || "").trim(),
    ];
    const resolveBudItemFyIdx_ = (it) => {
      const fyYm = String(it?.fy_start_ym || "").trim();
      return fyYm ? fyStartYms.indexOf(fyYm) : -1;
    };

    const usedBudRows = new Set();
    const usedBudRowsByFy = [new Set(), new Set(), new Set()];
    const placedBudRowById = new Map();
    for (const it of bundle.budgetItems || []) {
      const rn = Number(it?.sheet_row_num);
      if (it?.sheet_row_num != null && Number.isInteger(rn) && BUDGET_SECTION_ROWS.has(rn)) {
        if (perFy && isPerFyBudgetSection(it?.section, rn)) {
          const fIdx = resolveBudItemFyIdx_(it);
          if (fIdx >= 0 && fIdx <= 2) {
            usedBudRowsByFy[fIdx].add(rn);
            if (it.id) placedBudRowById.set(it.id, rn);
          }
        } else {
          usedBudRows.add(rn);
          if (it.id) placedBudRowById.set(it.id, rn);
        }
      }
    }
    const claimFreeBudR_ = (minR, maxR, targetSet) => {
      for (let r = minR; r <= maxR; r++) {
        if (!targetSet.has(r) && BUDGET_SECTION_ROWS.has(r)) {
          targetSet.add(r);
          return r;
        }
      }
      return null;
    };
    const BUD_UNPINNED_BOUNDS = {
      revenue: [8, 9],
      revenue_retainer: [5, 9],
      revenue_project: [5, 9],
      direct_cost: [13, 17],
      direct_costs: [13, 17],
      income: [24, 25],
      manual_income: [24, 25],
      salary: [58, 112],
      dividend: [119, 119],
      dividends: [118, 120],
      contractor: [126, 141],
      contractors: [126, 141],
      making_up_cos: [142, 142],
      expense: [149, 251],
      expenses: [149, 251],
    };
    for (const it of sortItemsBySortOrder_(bundle.budgetItems || [])) {
      if (!it || placedBudRowById.has(it.id)) continue;
      if (it.sheet_row_num != null && Number.isInteger(Number(it.sheet_row_num)) && BUDGET_SECTION_ROWS.has(Number(it.sheet_row_num))) continue;
      const sec = String(it.section || "").trim().toLowerCase();
      const bounds = BUD_UNPINNED_BOUNDS[sec];
      if (!bounds) continue;
      if (perFy && isPerFyBudgetSection(sec, null)) {
        const fIdx = resolveBudItemFyIdx_(it);
        if (fIdx >= 0 && fIdx <= 2) {
          const assigned = claimFreeBudR_(bounds[0], bounds[1], usedBudRowsByFy[fIdx]);
          if (assigned !== null && it.id) placedBudRowById.set(it.id, assigned);
        }
      } else {
        const assigned = claimFreeBudR_(bounds[0], bounds[1], usedBudRows);
        if (assigned !== null && it.id) placedBudRowById.set(it.id, assigned);
      }
    }

    if (perFy) {
      const perFyHdrs = [
        [56, 20, "Name (FY2)"],
        [56, 35, "Name (FY3)"],
        [56, 67, "Equiv salary (FY2)"],
        [56, 68, "Start (FY2)"],
        [56, 69, "End (FY2)"],
        [56, 70, "Del % (FY2)"],
        [56, 71, "Cost/mth (FY2)"],
        [56, 72, "Equiv salary (FY3)"],
        [56, 73, "Start (FY3)"],
        [56, 74, "End (FY3)"],
        [56, 75, "Del % (FY3)"],
        [56, 76, "Cost/mth (FY3)"],
        [124, 20, "Contractor (FY2)"],
        [124, 35, "Contractor (FY3)"],
        [124, 70, "Del % (FY2)"],
        [124, 75, "Del % (FY3)"],
        [147, 20, "Category (FY2)"],
        [147, 35, "Category (FY3)"],
        [147, 70, "Del % (FY2)"],
        [147, 75, "Del % (FY3)"],
      ];
      for (const [r0, c0, label] of perFyHdrs) {
        setGridCellDirect_(valuesGrid, r0, c0, label);
      }
    }

    for (const it of bundle.budgetItems || []) {
      const pinnedRn = it?.sheet_row_num != null ? Number(it.sheet_row_num) : NaN;
      const rowNum =
        it?.sheet_row_num != null && Number.isInteger(pinnedRn)
          ? pinnedRn
          : (it?.id && placedBudRowById.has(it.id) ? placedBudRowById.get(it.id) : NaN);
      const r0 = rowNum - 1;
      if (!BUDGET_SECTION_ROWS.has(rowNum)) continue;

      const isPerFyItem = perFy && isPerFyBudgetSection(it?.section, rowNum);
      const itemFyIdx = isPerFyItem ? resolveBudItemFyIdx_(it) : -1;
      if (isPerFyItem && (itemFyIdx < 0 || itemFyIdx > 2)) continue;
      const itemMetaCols = isPerFyItem ? getBudgetFyMetaCols(itemFyIdx, true) : getBudgetFyMetaCols(0, false);
      const scalarTargetCol = (c) =>
        c === 0
          ? itemMetaCols.nameCol
          : c === 1
            ? itemMetaCols.equivCol
            : c === 2
              ? itemMetaCols.startCol
              : c === 3
                ? itemMetaCols.endCol
                : itemMetaCols.delCol;

      const rawScalars = it.raw_scalars && typeof it.raw_scalars === "object" ? it.raw_scalars : {};
      const semMonthly =
        it.monthly_ym_values && typeof it.monthly_ym_values === "object" && Object.keys(it.monthly_ym_values).length > 0
          ? convertYmMapToColMap(it.monthly_ym_values, ymLookups.Budget.ymToCol)
          : null;
      const monthlyValues = (() => {
        if (strictYmWindow) return { ...(semMonthly || {}) };
        const legVal = it.monthly_values && typeof it.monthly_values === "object" ? { ...it.monthly_values } : {};
        if (semMonthly && ymLookups?.Budget?.ymToCol instanceof Map) {
          let minInWin = "";
          for (const ym of ymLookups.Budget.ymToCol.keys()) {
            if (/^\d{4}-\d{2}$/.test(ym) && (!minInWin || ym < minInWin)) minInWin = ym;
          }
          if (minInWin && Object.keys(it.monthly_ym_values || {}).some((k) => /^\d{4}-\d{2}$/.test(k) && k < minInWin)) {
            for (const c of ymLookups.Budget.ymToCol.values()) delete legVal[String(c)];
          }
        }
        return { ...legVal, ...(semMonthly || {}) };
      })();
      const fyTotals = it.fy_totals && typeof it.fy_totals === "object" ? it.fy_totals : {};
      const customFormulas = it.custom_formulas && typeof it.custom_formulas === "object" ? it.custom_formulas : {};
      const fieldFormulas = it.field_formulas && typeof it.field_formulas === "object" ? it.field_formulas : {};
      const cellNotes = it.cell_notes && typeof it.cell_notes === "object" ? it.cell_notes : {};

      const scalarFallback = {
        0: it.name || "",
        1: it.section === "salary" ? (it.equiv_salary ?? "") : (it.section === "making_up_cos" ? (it.making_up_cos_pct ?? "") : ""),
        2: it.start_date || "",
        3: it.end_date || "",
        4: it.delivery_pct ?? "",
      };
      for (let c = 0; c <= 4; c++) {
        const k = String(c);
        const hasRaw = Object.prototype.hasOwnProperty.call(rawScalars, k);
        let val = pickTypedOverRawValue({
          typedVal: scalarFallback[c],
          rawVal: hasRaw ? rawScalars[k] : "",
          hasRaw,
          isDateCol: c === 2 || c === 3,
        });
        if (perFy && it.section === "making_up_cos" && c === 1) {
          val = resolveMakingUpCosPctForFy(it, fyStartYms[0] || "", true);
        }
        if (isNonEmptyCell_(val) || (perFy && it.section === "making_up_cos" && c === 1)) {
          setGridCellDirect_(valuesGrid, r0, scalarTargetCol(c), val);
        }
      }
      if (perFy && it.section === "making_up_cos") {
        setGridCellDirect_(valuesGrid, r0, 67, resolveMakingUpCosPctForFy(it, fyStartYms[1] || "", true));
        setGridCellDirect_(valuesGrid, r0, 72, resolveMakingUpCosPctForFy(it, fyStartYms[2] || "", true));
      }

      const activeMonthCols = isPerFyItem
        ? Array.from({ length: 12 }, (_, m) => itemMetaCols.monthStartCol + m)
        : MONTHLY_48_COLS;
      const activeMonthColSet = new Set(activeMonthCols);

      for (const c of activeMonthCols) {
        const k = String(c);
        const colYm = ymLookups?.Budget?.colToYm?.get(c);
        const fStr =
          (colYm && (fieldFormulas[colYm] ?? fieldFormulas[`ym:${colYm}`])) ||
          customFormulas[k] ||
          "";
        if (
          (it.section === "salary" && isBudgetSalaryTemplateFormula(fStr)) ||
          (it.section === "making_up_cos" && (!fStr || isBudgetMakingUpCosTemplateFormula(fStr)))
        ) {
          continue;
        }
        const val = Object.prototype.hasOwnProperty.call(monthlyValues, k) ? monthlyValues[k] : "";
        if (isNonEmptyCell_(val)) setGridCellDirect_(valuesGrid, r0, c, val);
      }
      if (isPerFyItem) {
        const tv = fyTotals[String(itemFyIdx + 1)];
        if (isNonEmptyCell_(tv)) setGridCellDirect_(valuesGrid, r0, itemMetaCols.totalCol, tv);
      } else {
        for (const b of YEAR_MONTH_BANDS) {
          const tv = fyTotals[String(b.fyIndex)];
          if (isNonEmptyCell_(tv)) setGridCellDirect_(valuesGrid, r0, b.totalCol, tv);
        }
      }
      for (const [k, nStr] of Object.entries(cellNotes)) {
        const c = parseInt(k, 10);
        if (!Number.isInteger(c) || c < 0 || !nStr) continue;
        if (c <= 4) {
          notesGrid[`${r0}:${scalarTargetCol(c)}`] = nStr;
        } else if (!isPerFyItem || activeMonthColSet.has(c)) {
          notesGrid[`${r0}:${c}`] = nStr;
        }
      }
    }

    if (perFy) {
      for (const rn of [142, 143]) {
        const delVal = valuesGrid[rn - 1]?.[4];
        if (isNonEmptyCell_(delVal)) {
          setGridCellDirect_(valuesGrid, rn - 1, 70, delVal);
          setGridCellDirect_(valuesGrid, rn - 1, 75, delVal);
        }
      }
    }

    for (let r = 0; r < valuesGrid.length; r++) valuesGrid[r] = trimTrailingEmptyGridCells_(valuesGrid[r]);
    return { valuesGrid, notesGrid };
  }

  return { valuesGrid: [], notesGrid: {} };
}

/**
 * Reconstructs `{ sheet_role: 'recon', tab_name, values_grid, formulas_grid, notes_grid }`
 * from a preloaded Phase 4C Recon relational bundle.
 */
export function reconstructBridgeReconTabFromBundle(bundle, tabName) {
  if (!bundle || !tabName) return null;
  const cleanTab = String(tabName ?? "").trim();
  if (bundle.reconstructedTabCache?.has(cleanTab)) {
    const c = bundle.reconstructedTabCache.get(cleanTab);
    return c
      ? {
        ...c,
        values_grid: clone2D_(c.values_grid),
        formulas_grid: clone2D_(c.formulas_grid),
        notes_grid: { ...(c.notes_grid || {}) },
      }
      : null;
  }

  const cfg = bundle.config || {};
  let out = null;

  if (isReconMonthTab(cleanTab)) {
    const period = bundle.periodByMonth?.get(cleanTab);
    if (!period) return null;
    const items = bundle.itemsByMonth?.get(cleanTab) || [];
    const valuesGrid = projectReconPeriodToGrid(period, items);
    const maxCols = valuesGrid.reduce((m, r) => Math.max(m, Array.isArray(r) ? r.length : 0), 0);
    out = {
      sheet_role: "recon",
      tab_name: cleanTab,
      values_grid: valuesGrid,
      formulas_grid: valuesGrid,
      notes_grid: period.notes_grid && typeof period.notes_grid === "object" ? { ...period.notes_grid } : {},
      row_count: valuesGrid.length,
      col_count: maxCols,
      updated_at: period.updated_at || cfg.updated_at || null,
    };
  } else if (cleanTab === "PLAdds") {
    const rawPlAdds = Array.isArray(cfg.pl_adds_grid) ? cfg.pl_adds_grid : [];
    const g =
      Array.isArray(bundle.plAdjustments) && bundle.plAdjustments.length > 0
        ? buildPlAddsGridFromAdjustments({
            plAdjustments: bundle.plAdjustments,
            plAddsGridFallback: rawPlAdds,
            dataGrid: Array.isArray(cfg.data_grid) ? cfg.data_grid : [],
            periods: Array.isArray(bundle.periods) ? bundle.periods : [],
          })
        : rawPlAdds.length > 0 || (Array.isArray(bundle.periods) && bundle.periods.length > 0)
          ? rebuildReconPlAddsGridFromPeriods({
              plAddsGrid: rawPlAdds,
              dataGrid: Array.isArray(cfg.data_grid) ? cfg.data_grid : [],
              periods: Array.isArray(bundle.periods) ? bundle.periods : [],
            })
          : [];
    const hasTab = (cfg.tab_list || []).some((t) => t.tab_name === "PLAdds") || g.length > 0;
    if (hasTab) {
      out = {
        sheet_role: "recon",
        tab_name: "PLAdds",
        values_grid: g,
        formulas_grid: g,
        notes_grid: {},
        row_count: g.length,
        col_count: g.reduce((m, r) => Math.max(m, Array.isArray(r) ? r.length : 0), 0),
        updated_at: cfg.updated_at || null,
      };
    }
  } else if (cleanTab === "Data") {
    const g = Array.isArray(cfg.data_grid) ? compactGrid2D(cfg.data_grid) : [];
    const hasTab = (cfg.tab_list || []).some((t) => t.tab_name === "Data") || g.length > 0;
    if (hasTab) {
      out = {
        sheet_role: "recon",
        tab_name: "Data",
        values_grid: g,
        formulas_grid: g,
        notes_grid: {},
        row_count: g.length,
        col_count: g.reduce((m, r) => Math.max(m, Array.isArray(r) ? r.length : 0), 0),
        updated_at: cfg.updated_at || null,
      };
    }
  } else if (cleanTab === "KeyInfo") {
    const g = Array.isArray(cfg.key_info_grid) ? compactGrid2D(cfg.key_info_grid) : [];
    const hasTab = (cfg.tab_list || []).some((t) => t.tab_name === "KeyInfo") || g.length > 0;
    if (hasTab) {
      out = {
        sheet_role: "recon",
        tab_name: "KeyInfo",
        values_grid: g,
        formulas_grid: g,
        notes_grid: {},
        row_count: g.length,
        col_count: g.reduce((m, r) => Math.max(m, Array.isArray(r) ? r.length : 0), 0),
        updated_at: cfg.updated_at || null,
      };
    }
  } else if (cleanTab === "Template") {
    const tpl = cfg.template_meta && typeof cfg.template_meta === "object" ? cfg.template_meta : null;
    const hasTab =
      (cfg.tab_list || []).some((t) => t.tab_name === "Template") ||
      (Array.isArray(tpl?.values_grid) && tpl.values_grid.length > 0);
    if (hasTab && tpl) {
      const vg = Array.isArray(tpl.values_grid) ? compactGrid2D(tpl.values_grid) : [];
      const fg = Array.isArray(tpl.formulas_grid) && tpl.formulas_grid.length > 0
        ? compactGrid2D(tpl.formulas_grid)
        : vg;
      out = {
        sheet_role: "recon",
        tab_name: "Template",
        values_grid: vg,
        formulas_grid: fg,
        notes_grid: tpl.notes_grid && typeof tpl.notes_grid === "object" ? { ...tpl.notes_grid } : {},
        row_count: vg.length,
        col_count: vg.reduce((m, r) => Math.max(m, Array.isArray(r) ? r.length : 0), 0),
        updated_at: cfg.updated_at || null,
      };
    }
  }

  bundle.reconstructedTabCache?.set(cleanTab, out);
  return out
    ? {
      ...out,
      values_grid: clone2D_(out.values_grid),
      formulas_grid: clone2D_(out.formulas_grid),
      notes_grid: { ...(out.notes_grid || {}) },
    }
    : null;
}

export {
  reconstructBridgeInputsTabFromBundle as reconstructRelationalTabFromBundle,
  reconstructBridgeReconTabFromBundle as reconstructRelationalReconTabFromBundle,
};
