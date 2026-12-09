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
import { compactGrid2D } from "../utils/sheetPrimitives.js";
import {
  isReconMonthTab,
  projectReconPeriodToGrid,
  buildPlAddsGridFromAdjustments,
  rebuildReconPlAddsGridFromPeriods,
} from "../relationalReconService.js";
import { isBudgetSalaryTemplateFormula } from "../../utils/budgetCalcHelper.js";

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

const NBTF_ROLLUP_ROWS0 = [0, 3, 5, 6, 7, 10, 12, 13, 14, 15, 16, 17, 18, 19, 20, 22, 23];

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

function applySparseRollupsToGrid_(valuesGrid, sparseRows = {}) {
  if (!sparseRows || typeof sparseRows !== "object") return;
  for (const [rKey, rowObj] of Object.entries(sparseRows)) {
    const r0 = parseInt(rKey, 10);
    if (!Number.isInteger(r0) || r0 < 0 || !rowObj || typeof rowObj !== "object") continue;
    for (const [cKey, val] of Object.entries(rowObj)) {
      const c0 = parseInt(cKey, 10);
      if (!Number.isInteger(c0) || c0 < 0) continue;
      setGridCellDirect_(valuesGrid, r0, c0, val);
    }
  }
}

function resolveOutgoingsSectionLocal_(rowNum) {
  if (rowNum >= 13 && rowNum <= 110) return "contractor";
  if (rowNum >= 113 && rowNum <= 122) return "dividend";
  if (rowNum >= 126 && rowNum <= 224) return "expense";
  if (rowNum >= 225 && rowNum <= 226) return "expense_total";
  if (rowNum >= 262 && rowNum <= 271) return "non_op_income";
  if (rowNum >= 282 && rowNum <= 291) return "non_op_expense";
  if (rowNum === 111 || rowNum === 112) return "system";
  return null;
}

function clone2D_(grid) {
  if (!Array.isArray(grid)) return [];
  return grid.map((r) => (Array.isArray(r) ? [...r] : []));
}

/**
 * Reconstructs `{ valuesGrid, notesGrid }` for a client operating input tab strictly
 * from a preloaded Phase 3 relational bundle for Google Sheet Bridge projection.
 */
export function reconstructBridgeInputsTabFromBundle(bundle, tabName) {
  if (!bundle) return { valuesGrid: [], notesGrid: {} };
  const rollups = bundle.rollups && typeof bundle.rollups === "object" ? bundle.rollups : {};
  const ymLookups = buildClientHeaderYmLookups({ rollups, inputsBundle: bundle });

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

    applySparseRollupsToGrid_(valuesGrid, salR.rows || {});

    for (const emp of bundle.employees || []) {
      const r0 = Number(emp.sheet_row_num) - 1;
      if (!Number.isInteger(r0) || r0 < 3 || r0 > 52) continue;
      const rawScalars = emp.raw_scalars && typeof emp.raw_scalars === "object" ? emp.raw_scalars : {};
      const semOverrides =
        emp.monthly_ym_overrides && typeof emp.monthly_ym_overrides === "object" && Object.keys(emp.monthly_ym_overrides).length > 0
          ? convertSalariesSemanticMapToColMap(emp.monthly_ym_overrides, ymLookups.Salaries)
          : null;
      const monthlyOverrides = {
        ...(emp.monthly_overrides && typeof emp.monthly_overrides === "object" ? emp.monthly_overrides : {}),
        ...(semOverrides || {}),
      };
      const semForecasts =
        emp.monthly_ym_forecasts && typeof emp.monthly_ym_forecasts === "object" && Object.keys(emp.monthly_ym_forecasts).length > 0
          ? convertSalariesSemanticMapToColMap(emp.monthly_ym_forecasts, ymLookups.Salaries)
          : null;
      const monthlyForecasts = {
        ...(emp.monthly_forecasts && typeof emp.monthly_forecasts === "object" ? emp.monthly_forecasts : {}),
        ...(semForecasts || {}),
      };
      const semEffective =
        emp.monthly_ym_effective && typeof emp.monthly_ym_effective === "object" && Object.keys(emp.monthly_ym_effective).length > 0
          ? convertSalariesSemanticMapToColMap(emp.monthly_ym_effective, ymLookups.Salaries)
          : null;
      const monthlyEffective = {
        ...(emp.monthly_effective && typeof emp.monthly_effective === "object" ? emp.monthly_effective : {}),
        ...(semEffective || {}),
      };
      const customFormulas = emp.custom_formulas && typeof emp.custom_formulas === "object" ? emp.custom_formulas : {};
      const cellNotes = emp.cell_notes && typeof emp.cell_notes === "object" ? emp.cell_notes : {};

      const hasNonMetaScalars = Object.keys(rawScalars).some((k) => !k.startsWith("_"));
      const useScalarFallback =
        !hasNonMetaScalars &&
        Object.keys(monthlyOverrides).length === 0 &&
        Object.keys(customFormulas).length === 0 &&
        Object.keys(cellNotes).length === 0;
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
        const val = Object.prototype.hasOwnProperty.call(rawScalars, k)
          ? rawScalars[k]
          : useScalarFallback
            ? scalarFallback[c]
            : "";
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

    applySparseRollupsToGrid_(valuesGrid, outR.rows || {});

    if (hasNormalizedActuals && ymLookups?.Outgoings?.ymToCol) {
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

    for (const it of bundle.outgoingItems || []) {
      const rowNum = Number(it.sheet_row_num);
      const r0 = rowNum - 1;
      if (!resolveOutgoingsSectionLocal_(rowNum)) continue;

      const rawScalars = it.raw_scalars && typeof it.raw_scalars === "object" ? it.raw_scalars : {};
      const semMonthly =
        it.monthly_ym_amounts && typeof it.monthly_ym_amounts === "object" && Object.keys(it.monthly_ym_amounts).length > 0
          ? convertYmMapToColMap(it.monthly_ym_amounts, ymLookups.Outgoings.ymToCol)
          : null;
      const monthlyAmounts = {
        ...(it.monthly_amounts && typeof it.monthly_amounts === "object" ? it.monthly_amounts : {}),
        ...(semMonthly || {}),
      };
      const fyTotals = it.fy_totals && typeof it.fy_totals === "object" ? it.fy_totals : {};
      const customFormulas = it.custom_formulas && typeof it.custom_formulas === "object" ? it.custom_formulas : {};
      const cellNotes = it.cell_notes && typeof it.cell_notes === "object" ? it.cell_notes : {};

      const useScalarFallback =
        Object.keys(rawScalars).length === 0 &&
        Object.keys(monthlyAmounts).length === 0 &&
        Object.keys(customFormulas).length === 0 &&
        Object.keys(cellNotes).length === 0;
      const scalarFallback = {
        0: it.name || "",
        1: it.vat_applicable || "",
        2: it.invoice_timing || "",
        3: it.payment_timing || "",
        4: it.delivery_pct ?? "",
      };
      for (let c = 0; c <= 5; c++) {
        const k = String(c);
        const hasRaw = Object.prototype.hasOwnProperty.call(rawScalars, k);
        const val = hasRaw ? rawScalars[k] : useScalarFallback && c <= 4 ? scalarFallback[c] : "";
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
    const outHdr = rollups._outgoingsRollups?.rows?.["0"] || null;
    const valuesGrid = Array.from({ length: 112 }, () => []);
    if (outHdr) applySparseRollupsToGrid_(valuesGrid, { 0: outHdr });
    const byCell = new Map();
    for (const e of bundle.contractorEntries || []) {
      const resolvedRow =
        e.sheet_row_num !== null && e.sheet_row_num !== undefined
          ? Number(e.sheet_row_num)
          : Number(bundle.relLookup?.outgoingsByUuid?.get(e.outgoing_item_id)?.sheet_row_num || 0);
      const resolvedCol =
        e.sheet_col_idx !== null && e.sheet_col_idx !== undefined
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
      if (!String(valuesGrid[10]?.[0] ?? "").trim()) setGridCellDirect_(valuesGrid, 10, 0, "Use budget for revenue targets?");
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

    applySparseRollupsToGrid_(valuesGrid, budR.rows || {});

    for (const it of bundle.budgetItems || []) {
      const rowNum = Number(it.sheet_row_num);
      const r0 = rowNum - 1;
      if (!BUDGET_SECTION_ROWS.has(rowNum)) continue;

      const rawScalars = it.raw_scalars && typeof it.raw_scalars === "object" ? it.raw_scalars : {};
      const semMonthly =
        it.monthly_ym_values && typeof it.monthly_ym_values === "object" && Object.keys(it.monthly_ym_values).length > 0
          ? convertYmMapToColMap(it.monthly_ym_values, ymLookups.Budget.ymToCol)
          : null;
      const monthlyValues = {
        ...(it.monthly_values && typeof it.monthly_values === "object" ? it.monthly_values : {}),
        ...(semMonthly || {}),
      };
      const fyTotals = it.fy_totals && typeof it.fy_totals === "object" ? it.fy_totals : {};
      const customFormulas = it.custom_formulas && typeof it.custom_formulas === "object" ? it.custom_formulas : {};
      const fieldFormulas = it.field_formulas && typeof it.field_formulas === "object" ? it.field_formulas : {};
      const cellNotes = it.cell_notes && typeof it.cell_notes === "object" ? it.cell_notes : {};

      const useScalarFallback =
        Object.keys(rawScalars).length === 0 &&
        Object.keys(monthlyValues).length === 0 &&
        Object.keys(customFormulas).length === 0 &&
        Object.keys(fieldFormulas).length === 0 &&
        Object.keys(cellNotes).length === 0;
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
        const val = hasRaw ? rawScalars[k] : useScalarFallback ? scalarFallback[c] : "";
        if (isNonEmptyCell_(val)) setGridCellDirect_(valuesGrid, r0, c, val);
      }
      for (const c of MONTHLY_48_COLS) {
        const k = String(c);
        const colYm = ymLookups?.Budget?.colToYm?.get(c);
        const fStr =
          (colYm && (fieldFormulas[colYm] ?? fieldFormulas[`ym:${colYm}`])) ||
          customFormulas[k] ||
          "";
        if (it.section === "salary" && isBudgetSalaryTemplateFormula(fStr)) {
          continue;
        }
        const val = Object.prototype.hasOwnProperty.call(monthlyValues, k) ? monthlyValues[k] : "";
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
