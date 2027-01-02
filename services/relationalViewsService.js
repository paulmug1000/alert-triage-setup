/**
 * ============================================================================
 * RELATIONAL VIEWS, EOM, CASH RECON & PAYROLL DIRECT SQL SERVICE (Stage 8C-2c)
 * ============================================================================
 * Executes zero-Sheets Postgres writes for interactive view cell/spread/note
 * edits, EoM zero-budget categories, Cashflow Recon cells/notes/resolved bg,
 * Payroll document imports, External Sheet job links, and Blank-code Pipeline
 * matches.
 *
 * Security / Circular-Import Guardrail:
 *   NEVER add top-level static imports from `./viewsService.js`, `./eomTools.js`,
 *   `./cashflowReconService.js`, `./importTools.js`, `./externalSheetLinksService.js`,
 *   `./crmPipelineMatchService.js`, `./workspaces.js`, or `./triageEngine.js`.
 *   Use lazy `await import(...)` inside async functions when needed.
 * ============================================================================
 */

import { getSupabaseAdmin, fetchAllPagedRows } from "./supabaseClient.js";
import { toPositiveRowNum } from "../utils/rowNumHelpers.js";
import { colLetterToNum } from "./sheetUtils.js";
import { invalidatePmaClientCache } from "./cacheService.js";
import { formatCellForDisplay } from "./utils/sheetValueUtils.js";
import { stripManagedBonusNoteLines } from "../utils/salaryBonusImport.js";
import { checkPhase12Stage2SchemaStatus, readEntityMetaField } from "./phase12SchemaStatus.js";
import {
  applyNormalizedCellWrite_,
  colIdxToLetter_,
  createCashAdjustmentBatchWriter_,
  ensureNbToFindRowDirect_,
  formatExcelSerialOrDateText_,
  getLiveClientTabGrid_,
  hydrateEntityFormulasAndNotes_,
  isDirectRelationalWriteEnabled,
  loadClientYmLookups_,
  mergePreservedOutOfWindowSalariesYmMap_,
  mergePreservedOutOfWindowYmMap_,
  OUTGOINGS_MONTHLY_COL_SET,
  parseDeliveryFraction_,
  parseHeaderYearMonth_,
  parseNullableNumeric_,
  parseNumericOrDefault_,
  recomputeMakingUpCosNotesForCols_,
  resolveDirectWriteContext_,
  resolveMonthlyColIdx_,
  resolveSemanticMonthlyColMap_,
  resolveSemanticSalariesColMap_,
  syncOutgoingsContractorEntriesForCells_,
} from "./relationalWorkspaceService.js";
import {
  buildRelationalSheetRowData,
  preloadClientRelationalInputsBundle,
  reconstructRelationalTabFromBundle,
  resolveAuthoritativeInputAnchor,
} from "./relationalInputsService.js";
import {
  convertColMapToYmMap,
  convertSalariesColMapToSemanticMap,
  splitEntityFormulasAndNotes,
  syncJobBridgeLayoutAfterDirectWrite,
  syncManyJobBridgeLayoutsAfterDirectWrite,
} from "./phase8BridgeLayoutService.js";
import { commitDirectRelationalProjectionToEngine_, resolveStage2WriteMode_ } from "./masterEngineService.js";
import { loadTenantKeyInfo, computeFyCalendar } from "./tenantKeyInfoService.js";
import { resolveCashRowKeyToNum } from "../utils/cashRowKeys.js";
import { evaluateSafeArithmetic, formatTextForSheetUserEntered, sanitizeFormulaInput, stripSheetTextEscape, toSheetDateFormat } from "../utils/helpers.js";
import {
  isBudgetSalaryTemplateFormula,
  formatBudgetDateDMmmYy,
  isBudgetPerFyEnabled,
  isPerFyBudgetSection,
  getBudgetColFyIdx,
  mapBudgetColToCanonicalScalar,
  resolveBudgetSalaryFields,
} from "../utils/budgetCalcHelper.js";
import {
  buildPayrollValidationReport,
  computePreviousYearMonthKey,
  normalizePayrollEmployee,
  parsePayrollNumber,
} from "./payrollImportValidation.js";
import {
  detectNonJobExternalFormulaConflicts_,
  recordNonJobFormulaOverrides_,
} from "./formulaOverrideHelper.js";
import { checkBudgetSalaryParitySchemaStatus } from "./budgetSalaryParitySchemaStatus.js";

const VIEW_PAGE_SIZE = 1000;
async function fetchAllClientRowsPaged_(buildQuery) {
  const rows = [];
  for (let from = 0; ; from += VIEW_PAGE_SIZE) {
    const { data, error } = await buildQuery().range(from, from + VIEW_PAGE_SIZE - 1);
    if (error) throw new Error(error.message);
    if (Array.isArray(data) && data.length > 0) rows.push(...data);
    if (!Array.isArray(data) || data.length < VIEW_PAGE_SIZE) break;
  }
  return rows;
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const BUDGET_SECTION_FOR_ROW_ = (() => {
  const m = new Map();
  for (let r = 5; r <= 9; r++) m.set(r, "revenue");
  for (let r = 21; r <= 25; r++) m.set(r, "revenue");
  for (let r = 13; r <= 17; r++) m.set(r, "direct_cost");
  for (let r = 58; r <= 112; r++) m.set(r, "salary");
  for (let r = 118; r <= 120; r++) m.set(r, "dividend");
  for (let r = 126; r <= 141; r++) m.set(r, "contractor");
  m.set(142, "making_up_cos");
  m.set(143, "contractor");
  for (let r = 149; r <= 251; r++) m.set(r, "expense");
  return m;
})();

const MONTHLY_48_COLS = [];
for (const b of [
  { start: 6, count: 12 },
  { start: 21, count: 12 },
  { start: 36, count: 12 },
]) {
  for (let i = 0; i < b.count; i++) MONTHLY_48_COLS.push(b.start + i);
}

/**
 * Pure request validator for `handleSpreadViewRow` enforcing `screenTab === "budget"`
 * and rows `5` or `13` only.
 */
export function validateSpreadViewRowRequest_({ screenTab, rowNum, startColLetter, endColLetter }) {
  if (String(screenTab || "").trim().toLowerCase() !== "budget") {
    return { allowed: false, statusCode: 403, error: "Spread is only supported on the Budget view." };
  }
  const rn = parseInt(rowNum, 10);
  if (rn !== 5 && rn !== 13) {
    return { allowed: false, statusCode: 403, error: "Spread is not supported for this line item." };
  }
  const cleanStart = String(startColLetter || "").trim().toUpperCase();
  const cleanEnd = String(endColLetter || "").trim().toUpperCase();
  if (!/^[A-Z]{1,2}$/.test(cleanStart) || !/^[A-Z]{1,2}$/.test(cleanEnd)) {
    return { allowed: false, statusCode: 400, error: "Invalid column range for spread." };
  }
  return { allowed: true, statusCode: 200, startColLetter: cleanStart, endColLetter: cleanEnd, rowNum: rn };
}

function mergeBudgetFieldFormulas_(row, ymToCol) {
  const cf = row?.custom_formulas && typeof row.custom_formulas === "object" ? { ...row.custom_formulas } : {};
  const ff = row?.field_formulas && typeof row.field_formulas === "object" ? row.field_formulas : {};
  const scalarMap = { name: 0, equiv_or_pct: 1, start_date: 2, end_date: 3, delivery_pct: 4 };
  for (const [semKey, fVal] of Object.entries(ff)) {
    if (!fVal || typeof fVal !== "string" || !fVal.trim().startsWith("=")) continue;
    let cIdx = null;
    if (Object.prototype.hasOwnProperty.call(scalarMap, semKey)) {
      cIdx = scalarMap[semKey];
    } else if (semKey.startsWith("ym:") && ymToCol instanceof Map) {
      const ym = semKey.slice(3);
      if (ymToCol.has(ym)) cIdx = ymToCol.get(ym);
    }
    if (Number.isInteger(cIdx) && !Object.prototype.hasOwnProperty.call(cf, String(cIdx))) {
      cf[String(cIdx)] = fVal;
    }
  }
  return cf;
}

/**
 * Pure planner reproducing `eomTools.js:6907-6976` verbatim for Budget £0 category inserts
 * and blank-month fills (preserving existing formulas & values untouched).
 */
export function planZeroBudgetCategoryWrites_({ existingRows = [], categories = [], ymToCol = null }) {
  const byRow = new Map();
  const existingCategoryByKey = new Map();
  let lastPopulatedSheetRow = 149;
  let maxSortOrder = 250;

  for (const row of existingRows || []) {
    const so = Number(row?.sort_order) || 0;
    if (so > maxSortOrder) maxSortOrder = so;
    const catName = String(row?.name ?? row?.raw_scalars?.["0"] ?? "").trim();
    if (catName && !existingCategoryByKey.has(catName.toLowerCase())) {
      existingCategoryByKey.set(catName.toLowerCase(), row);
    }
    const sRow = Number(row?.sheet_row_num);
    if (!Number.isInteger(sRow) || sRow < 150 || sRow > 250) continue;
    byRow.set(sRow, row);
    const mv = resolveSemanticMonthlyColMap_(row, "monthly_ym_values", "monthly_values", ymToCol);
    const cf = mergeBudgetFieldFormulas_(row, ymToCol);
    const hasMonthData = MONTHLY_48_COLS.some((cIdx) => {
      const k = String(cIdx);
      const val = mv[k];
      const f = cf[k];
      return (val !== "" && val !== undefined && val !== null) || (typeof f === "string" && f.trim() !== "");
    });
    if (catName !== "" || hasMonthData) {
      if (sRow > lastPopulatedSheetRow) lastPopulatedSheetRow = sRow;
    }
  }

  let nextTargetRow = lastPopulatedSheetRow + 1;
  let nextOverflowSort = maxSortOrder + 1;
  const ops = [];
  const addedRowsInfo = [];

  for (const rawCat of categories || []) {
    const catName = String(rawCat || "").trim();
    if (!catName) continue;
    const matchedRow = existingCategoryByKey.get(catName.toLowerCase()) || null;
    if (!matchedRow) {
      const targetRow = nextTargetRow <= 250 ? nextTargetRow++ : null;
      const sortOrder = targetRow !== null ? targetRow : nextOverflowSort++;
      ops.push({ mode: "insert", sheetRow: targetRow, sortOrder, category: catName, fillCols: [...MONTHLY_48_COLS] });
      addedRowsInfo.push({ category: catName, sheetRow: targetRow, mode: "inserted_after_all" });
    } else {
      const existingRowNum = matchedRow.sheet_row_num != null ? Number(matchedRow.sheet_row_num) : null;
      const mv = resolveSemanticMonthlyColMap_(matchedRow, "monthly_ym_values", "monthly_values", ymToCol);
      const cf = mergeBudgetFieldFormulas_(matchedRow, ymToCol);
      const fillCols = [];
      for (const cIdx of MONTHLY_48_COLS) {
        const k = String(cIdx);
        const cur = mv[k];
        const curF = cf[k];
        if ((cur === "" || cur === undefined || cur === null) && (!curF || String(curF).trim() === "")) {
          fillCols.push(cIdx);
        }
      }
      ops.push({ mode: "fill_blank", sheetRow: existingRowNum, category: catName, existingRow: matchedRow, fillCols });
      addedRowsInfo.push({ category: catName, sheetRow: existingRowNum, mode: "filled_existing_blank_months" });
    }
  }

  return { error: null, ops, addedRowsInfo };
}

/**
 * Pure helper cloning `notes_grid.__bg_colors` cleanly (prototype-pollute guarded)
 * and setting or resetting resolved green shading per cell.
 */
export function applyCashResolvedBgToNotesGrid_(notesGrid = {}, bgChanges = []) {
  const nextNotes = notesGrid && typeof notesGrid === "object" ? { ...notesGrid } : {};
  const nextBg = Object.create(null);
  const prevBg = notesGrid?.__bg_colors && typeof notesGrid.__bg_colors === "object" ? notesGrid.__bg_colors : {};
  for (const [k, v] of Object.entries(prevBg)) {
    if (!PROTOTYPE_KEYS.has(k) && v && typeof v === "object") nextBg[k] = v;
  }
  for (const ch of bgChanges || []) {
    const r0 = parseInt(ch?.rowNum, 10) - 1;
    const c0 = parseInt(ch?.colIdx, 10);
    if (!Number.isInteger(r0) || r0 < 0 || !Number.isInteger(c0) || c0 < 0) continue;
    const key = `${r0}:${c0}`;
    const bg = ch?.backgroundColor || null;
    const isWhiteReset =
      !bg ||
      (Number(bg.red ?? 0) >= 0.99 && Number(bg.green ?? 0) >= 0.99 && Number(bg.blue ?? 0) >= 0.99);
    if (isWhiteReset) {
      delete nextBg[key];
    } else {
      nextBg[key] = bg;
    }
  }
  nextNotes.__bg_colors = nextBg;
  return nextNotes;
}

async function ensureBudgetRowDirect_(supabase, sbCtx, rowNum, fyStartYm = null) {
  const section = BUDGET_SECTION_FOR_ROW_.get(rowNum) || (rowNum >= 149 ? "expense" : "contractor");
  const { data: inserted, error } = await supabase
    .from("pulse_budget_items")
    .insert({
      client_id: sbCtx.clientId,
      client_name: sbCtx.clientName,
      section,
      sort_order: rowNum,
      sheet_row_num: rowNum,
      ...(fyStartYm && isPerFyBudgetSection(section, rowNum) ? { fy_start_ym: fyStartYm } : {}),
      name: "",
      equiv_salary: 0,
      start_date: "",
      end_date: "",
      delivery_pct: section === "contractor" ? 1 : 0,
      making_up_cos_pct: 0,
      monthly_values: {},
      monthly_ym_values: {},
      fy_totals: {},
      raw_scalars: {},
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    })
    .select("*")
    .single();
  if (error) throw new Error(`Failed creating Budget row ${rowNum}: ${error.message}`);
  return inserted;
}

async function resolveBudgetRowByNumberDirect_(supabase, sbCtx, rowNum, { colIdx = null, periodYm = "", ymLookup = null } = {}) {
  const { data: candidates, error } = await supabase
    .from("pulse_budget_items")
    .select("*")
    .eq("client_id", sbCtx.clientId)
    .eq("sheet_row_num", rowNum);
  if (error) throw new Error(`Failed loading Budget row ${rowNum}: ${error.message}`);
  const rows = Array.isArray(candidates) ? candidates : [];

  const secHint = BUDGET_SECTION_FOR_ROW_.get(rowNum) || (rowNum >= 149 ? "expense" : "");
  const isPerFySec = isPerFyBudgetSection(secHint, rowNum);
  let targetFyStartYm = "";
  let perFyEnabled = rows.some((r) => /^\d{4}-\d{2}$/.test(String(r?.fy_start_ym || "").trim()));

  if (isPerFySec && (perFyEnabled || rows.length === 0)) {
    if (!perFyEnabled) {
      const { data: nbRow } = await supabase
        .from("pulse_nb_to_find")
        .select("budget_rollups")
        .eq("client_id", sbCtx.clientId)
        .maybeSingle();
      if (nbRow?.budget_rollups?.perFyListsEnabled === true) perFyEnabled = true;
    }
    if (perFyEnabled) {
      const fyStartYms = [
        String(ymLookup?.colToYm?.get(6) || "").trim(),
        String(ymLookup?.colToYm?.get(21) || "").trim(),
        String(ymLookup?.colToYm?.get(36) || "").trim(),
      ];
      let targetFyIdx = Number.isInteger(Number(colIdx)) ? getBudgetColFyIdx(Number(colIdx)) : null;
      if (targetFyIdx === null && /^\d{4}-\d{2}$/.test(String(periodYm || "").trim()) && ymLookup?.ymToCol) {
        const mappedCol = ymLookup.ymToCol.get(String(periodYm).trim());
        if (Number.isInteger(mappedCol)) targetFyIdx = getBudgetColFyIdx(mappedCol);
      }
      targetFyStartYm = Number.isInteger(targetFyIdx) && fyStartYms[targetFyIdx] ? fyStartYms[targetFyIdx] : (fyStartYms[0] || "");
      const exact = rows.find((r) => String(r?.fy_start_ym || "").trim() === targetFyStartYm);
      if (exact) return exact;
      return await ensureBudgetRowDirect_(supabase, sbCtx, rowNum, targetFyStartYm || null);
    }
  }

  if (rows[0]?.id) return rows[0];
  return await ensureBudgetRowDirect_(supabase, sbCtx, rowNum, null);
}

async function ensureOutgoingsRowDirect_(supabase, sbCtx, rowNum) {
  let section = null;
  if (rowNum >= 13 && rowNum <= 110) section = "contractor";
  else if (rowNum === 111 || rowNum === 112) section = "making_up_cos";
  else if (rowNum === 118 || rowNum === 119) section = "dividend";
  else if (rowNum >= 126 && rowNum <= 224) section = "expense";
  else if (rowNum === 225 || rowNum === 226 || rowNum === 238) section = "system";
  if (!section) return null;

  const { data: inserted, error } = await supabase
    .from("pulse_outgoing_items")
    .insert({
      client_id: sbCtx.clientId,
      client_name: sbCtx.clientName,
      section,
      sort_order: rowNum,
      sheet_row_num: rowNum,
      name: "",
      vat_applicable: "No",
      invoice_timing: "Curr",
      payment_timing: "Curr",
      delivery_pct: section === "contractor" ? 1 : 0,
      is_hidden: false,
      is_system_row: rowNum === 111 || rowNum === 225 || rowNum === 226 || rowNum === 238,
      monthly_amounts: {},
      monthly_ym_amounts: {},
      fy_totals: {},
      raw_scalars: {},
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    })
    .select("*")
    .single();
  if (error) throw new Error(`Failed creating Outgoings row ${rowNum}: ${error.message}`);
  return inserted;
}

function formatBudgetMatrixFromRecord_(budRecord, parseCellFn, normalizeDatesFn) {
  if (!budRecord || !Array.isArray(budRecord.values_grid)) return null;
  const rowData = buildRelationalSheetRowData(
    {
      valuesGrid: budRecord.values_grid,
      formulasGrid: budRecord.formulas_grid || budRecord.values_grid,
      notesGrid: budRecord.notes_grid || {},
    },
    "Budget",
    { startRow0: 0, endRow0: 252, startCol0: 0, endCol0: 76 }
  );
  const rawMatrix = rowData.map((r) => (r.values || []).map((c) => parseCellFn(c)));
  return normalizeDatesFn ? normalizeDatesFn(rawMatrix) : rawMatrix;
}

function buildBudgetItemMetaEntry_(item, rn, ymLookup = null, colFilter = null) {
  const entry = {
    id: item.id || null,
    name: item.name || "",
    section: item.section || "",
    fyStartYm: item.fy_start_ym || null,
    unpinned: item?.sheet_row_num == null,
    sortOrder: Number.isFinite(Number(item?.sort_order)) ? Number(item.sort_order) : null,
  };
  if (item.section === "salary" || (rn >= 58 && rn <= 112)) {
    const rawS = item.raw_scalars && typeof item.raw_scalars === "object" ? item.raw_scalars : {};
    if (Array.isArray(rawS._employeeTerms) && rawS._employeeTerms.length > 0) {
      entry.employeeTerms = rawS._employeeTerms;
    }
    if (rawS._niCalculationMethod && String(rawS._niCalculationMethod).trim() !== "standard") {
      entry.niCalculationMethod = String(rawS._niCalculationMethod).trim();
    }
    if (rawS._directorAppointedDate) {
      entry.directorAppointedDate = String(rawS._directorAppointedDate).trim();
    }
    const cf = item.custom_formulas && typeof item.custom_formulas === "object" ? item.custom_formulas : {};
    const ff = item.field_formulas && typeof item.field_formulas === "object" ? item.field_formulas : {};
    const mv = item.monthly_values && typeof item.monthly_values === "object" ? item.monthly_values : {};
    const mym = item.monthly_ym_values && typeof item.monthly_ym_values === "object" ? item.monthly_ym_values : {};
    const staticCols = [];
    const colsToCheck = colFilter || MONTHLY_48_COLS;
    for (const c of colsToCheck) {
      const k = String(c);
      const ym = ymLookup?.colToYm?.get(c) || "";
      const fYm = ym ? (ff[ym] ?? ff[`ym:${ym}`]) : undefined;
      const fCol = cf[k];
      const fCand = typeof fYm === "string" && fYm.startsWith("=") ? fYm : typeof fCol === "string" && fCol.startsWith("=") ? fCol : "";
      if (fCand && isBudgetSalaryTemplateFormula(fCand)) continue;
      const hasVal =
        (ym && mym[ym] !== undefined && mym[ym] !== null && String(mym[ym]).trim() !== "") ||
        (mv[k] !== undefined && mv[k] !== null && String(mv[k]).trim() !== "");
      if (cf[`fg:${k}`] === "" || (!fCand && hasVal)) {
        staticCols.push(c);
      }
    }
    entry.staticMonthCols = staticCols;
    const salFields = resolveBudgetSalaryFields(item);
    entry.fteSalary = salFields.fteSalary;
    entry.fte = salFields.fte;
    entry.pensionOptIn = salFields.hasPension;
    entry.equivSalary = salFields.equivSalary;
  }
  return entry;
}

export function buildBudgetItemMetaByRow_(budgetItems = [], ymLookup = null) {
  const perFy = isBudgetPerFyEnabled(budgetItems);
  const fy0StartYm = perFy ? String(ymLookup?.colToYm?.get(6) || "").trim() : "";
  const itemsForFlat = perFy && fy0StartYm
    ? (budgetItems || []).filter((item) => {
        if (!item) return false;
        const rn = Number(item.sheet_row_num);
        if (!isPerFyBudgetSection(item.section, Number.isInteger(rn) ? rn : null)) return true;
        const fy = String(item.fy_start_ym || "").trim();
        return !fy || fy === fy0StartYm;
      })
    : budgetItems;
  const out = {};
  const usedRows = new Set();
  const placedRowById = new Map();
  for (const item of itemsForFlat || []) {
    const rn = Number(item?.sheet_row_num);
    if (item?.sheet_row_num != null && Number.isInteger(rn) && rn >= 1) {
      usedRows.add(rn);
      if (item.id) placedRowById.set(item.id, rn);
    }
  }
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
  const sortedItems = [...(itemsForFlat || [])].sort((a, b) => {
    const sa = Number.isFinite(Number(a?.sort_order)) ? Number(a.sort_order) : 1e9;
    const sb = Number.isFinite(Number(b?.sort_order)) ? Number(b.sort_order) : 1e9;
    if (sa !== sb) return sa - sb;
    return String(a?.id || "").localeCompare(String(b?.id || ""));
  });
  for (const item of sortedItems) {
    if (!item || placedRowById.has(item.id)) continue;
    const rn = Number(item?.sheet_row_num);
    if (item.sheet_row_num != null && Number.isInteger(rn) && rn >= 1) continue;
    const bounds = BUD_UNPINNED_BOUNDS[String(item.section || "").trim().toLowerCase()];
    if (!bounds) continue;
    for (let cand = bounds[0]; cand <= bounds[1]; cand++) {
      if (!usedRows.has(cand)) {
        usedRows.add(cand);
        if (item.id) placedRowById.set(item.id, cand);
        break;
      }
    }
  }
  for (const item of sortedItems) {
    const pinnedRn = item?.sheet_row_num != null ? Number(item.sheet_row_num) : NaN;
    const rn =
      item?.sheet_row_num != null && Number.isInteger(pinnedRn) && pinnedRn >= 1
        ? pinnedRn
        : (item?.id && placedRowById.has(item.id) ? placedRowById.get(item.id) : NaN);
    if (!Number.isInteger(rn) || rn < 1) continue;
    out[rn] = buildBudgetItemMetaEntry_(item, rn, ymLookup);
  }
  return out;
}

export function buildBudgetItemMetaByFyAndRow_(budgetItems = [], ymLookup = null, { perFyEnabled = false } = {}) {
  const perFy = perFyEnabled === true || isBudgetPerFyEnabled(budgetItems);
  const fyStartYms = [
    String(ymLookup?.colToYm?.get(6) || "").trim(),
    String(ymLookup?.colToYm?.get(21) || "").trim(),
    String(ymLookup?.colToYm?.get(36) || "").trim(),
  ];
  if (!perFy) {
    const flat = buildBudgetItemMetaByRow_(budgetItems, ymLookup);
    const out = {};
    for (let fIdx = 0; fIdx < 3; fIdx++) {
      const bucketKey = fyStartYms[fIdx] || String(fIdx);
      out[bucketKey] = flat;
    }
    return out;
  }
  const byFy = {};
  for (let fIdx = 0; fIdx < 3; fIdx++) {
    const targetFyYm = fyStartYms[fIdx] || "";
    const bucketKey = targetFyYm || String(fIdx);
    byFy[bucketKey] = {};
    const fyColStart = fIdx === 0 ? 6 : fIdx === 1 ? 21 : 36;
    const fyCols = Array.from({ length: 12 }, (_, m) => fyColStart + m);
    const itemsForFy = (budgetItems || []).filter((item) => {
      if (!item) return false;
      const rn = Number(item?.sheet_row_num);
      if (!isPerFyBudgetSection(item.section, Number.isInteger(rn) ? rn : null)) return true;
      return targetFyYm && String(item.fy_start_ym || "").trim() === targetFyYm;
    });
    const usedRows = new Set();
    const placedRowById = new Map();
    for (const it of itemsForFy) {
      const rn = Number(it?.sheet_row_num);
      if (it?.sheet_row_num != null && Number.isInteger(rn) && rn >= 1) {
        usedRows.add(rn);
        if (it.id) placedRowById.set(it.id, rn);
      }
    }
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
    const sortedItems = [...itemsForFy].sort((a, b) => {
      const sa = Number.isFinite(Number(a?.sort_order)) ? Number(a.sort_order) : 1e9;
      const sb = Number.isFinite(Number(b?.sort_order)) ? Number(b.sort_order) : 1e9;
      if (sa !== sb) return sa - sb;
      return String(a?.id || "").localeCompare(String(b?.id || ""));
    });
    for (const item of sortedItems) {
      if (!item || placedRowById.has(item.id)) continue;
      const rn = Number(item?.sheet_row_num);
      if (item.sheet_row_num != null && Number.isInteger(rn) && rn >= 1) continue;
      const bounds = BUD_UNPINNED_BOUNDS[String(item.section || "").trim().toLowerCase()];
      if (!bounds) continue;
      for (let cand = bounds[0]; cand <= bounds[1]; cand++) {
        if (!usedRows.has(cand)) {
          usedRows.add(cand);
          if (item.id) placedRowById.set(item.id, cand);
          break;
        }
      }
    }
    for (const item of sortedItems) {
      const pinnedRn = item?.sheet_row_num != null ? Number(item.sheet_row_num) : NaN;
      const rn =
        item?.sheet_row_num != null && Number.isInteger(pinnedRn) && pinnedRn >= 1
          ? pinnedRn
          : (item?.id && placedRowById.has(item.id) ? placedRowById.get(item.id) : NaN);
      if (!Number.isInteger(rn) || rn < 1) continue;
      byFy[bucketKey][rn] = buildBudgetItemMetaEntry_(item, rn, ymLookup, fyCols);
    }
  }
  return byFy;
}

/**
 * Direct SQL handler for `viewsService.handleUpdateViewCell`.
 */
async function reconstructBudgetRecordPureDirect_(sbCtx) {
  try {
    const bundle = await preloadClientRelationalInputsBundle(sbCtx, { includeBudget: true });
    const rec = reconstructRelationalTabFromBundle(bundle, "Budget");
    if (rec?.valuesGrid?.length > 0) {
      return { values_grid: rec.valuesGrid, formulas_grid: rec.valuesGrid, notes_grid: rec.notesGrid || {} };
    }
  } catch { }
  return null;
}

async function resolvePureCashTargetLookups_(supabase, sbCtx, existingRows = []) {
  const tki = await loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null);
  const cal = tki?.bridgeFyCalendar || tki?.fyCalendar || (tki?.fy_start_date ? computeFyCalendar(tki.fy_start_date) : null);
  const byMonthKey = new Map();
  if (cal?.months?.length) {
    for (let i = 0; i < cal.months.length && i < 36; i++) {
      if (cal.months[i]?.ym) byMonthKey.set(cal.months[i].ym, 1 + i);
    }
  }
  const lineToRow = new Map();
  for (const r of existingRows || []) {
    const rn = Number(r?.sheet_row_num);
    if (!Number.isInteger(rn) || rn < 1 || rn > 500) continue;
    const sec = String(r?.section_key || (rn >= 43 ? "secondary" : "primary")).trim().toLowerCase();
    for (const kRaw of [r?.semantic_line_key, r?.line_key]) {
      const k = String(kRaw || "").trim().toLowerCase();
      if (!k) continue;
      const slug = k.replace(/[^a-z0-9]+/g, "_");
      if (!lineToRow.has(`${sec}::${k}`)) lineToRow.set(`${sec}::${k}`, rn);
      if (!lineToRow.has(`${sec}::${slug}`)) lineToRow.set(`${sec}::${slug}`, rn);
      if (!lineToRow.has(k)) lineToRow.set(k, rn);
      if (!lineToRow.has(slug)) lineToRow.set(slug, rn);
    }
  }
  return { byMonthKey, lineToRow };
}

export async function updateViewCellDirect({
  clientSheetId,
  clientName = "",
  screenTab,
  rowNum,
  colIdx,
  value,
  outgoingItemUuid = null,
  budgetItemUuid = null,
  lineKey = "",
  section = "",
  periodYm = "",
  fieldKey = "",
  confirmFormulaOverride = false,
  isSysAdmin = false,
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "inputs")) return { handled: false };

  const supabase = getSupabaseAdmin();
  const safeValue = sanitizeFormulaInput(value ?? "");
  const ymLookups = await loadClientYmLookups_(sbCtx, supabase);
  const OUTG_FIELD_MAP = { name: 0, vat_applicable: 1, invoice_timing: 2, payment_timing: 3, delivery_pct: 4 };
  const BUD_FIELD_MAP = { name: 0, equiv_salary: 1, equiv_or_pct: 1, making_up_cos_pct: 1, start_date: 2, end_date: 3, delivery_pct: 4 };

  if (screenTab === "contractors" || screenTab === "outgoings") {
    const cleanPeriodYm = String(periodYm || "").trim();
    let effColIdx = parseInt(colIdx, 10);
    if (cleanPeriodYm && ymLookups.Outgoings.ymToCol.has(cleanPeriodYm)) {
      effColIdx = ymLookups.Outgoings.ymToCol.get(cleanPeriodYm);
    } else if (fieldKey && Object.prototype.hasOwnProperty.call(OUTG_FIELD_MAP, String(fieldKey).trim())) {
      effColIdx = OUTG_FIELD_MAP[String(fieldKey).trim()];
    }
    const isOutOfWindowPeriod =
      !Number.isInteger(effColIdx) && /^\d{4}-\d{2}$/.test(cleanPeriodYm);
    if (!Number.isInteger(effColIdx) && !isOutOfWindowPeriod) {
      return { handled: false };
    }

    let existing = null;
    if (outgoingItemUuid && UUID_REGEX.test(String(outgoingItemUuid))) {
      const { data, error } = await supabase
        .from("pulse_outgoing_items")
        .select("*")
        .eq("client_id", sbCtx.clientId)
        .eq("id", outgoingItemUuid)
        .maybeSingle();
      if (error) throw new Error(`Failed loading Outgoings item ${outgoingItemUuid}: ${error.message}`);
      existing = data;
    }
    if (!existing && lineKey) {
      const { data: candidates } = await fetchAllPagedRows((from, to) => {
        let q = supabase.from("pulse_outgoing_items").select("*").eq("client_id", sbCtx.clientId);
        if (section) q = q.eq("section", String(section).trim());
        return q.order("id", { ascending: true }).range(from, to);
      });
      const lk = String(lineKey).trim().toLowerCase();
      existing = (candidates || []).find((c) => {
        const n = String(c.name || "").trim().toLowerCase();
        return n === lk || n.replace(/[^a-z0-9]+/g, "_") === lk;
      }) || null;
    }
    if (!existing && Number.isInteger(Number(rowNum))) {
      const { data, error } = await supabase
        .from("pulse_outgoing_items")
        .select("*")
        .eq("client_id", sbCtx.clientId)
        .eq("sheet_row_num", rowNum)
        .maybeSingle();
      if (error) throw new Error(`Failed loading Outgoings row ${rowNum}: ${error.message}`);
      existing = data;
    }
    if (!existing?.id && Number.isInteger(Number(rowNum))) {
      existing = await ensureOutgoingsRowDirect_(supabase, sbCtx, rowNum);
    }
    if (!existing?.id) return { handled: false };

    const effRowNum =
      existing.sheet_row_num !== null && existing.sheet_row_num !== undefined && existing.sheet_row_num !== "" && Number.isInteger(Number(existing.sheet_row_num))
        ? Number(existing.sheet_row_num)
        : (Number.isInteger(Number(rowNum)) ? Number(rowNum) : null);

    const rawScalars = existing.raw_scalars && typeof existing.raw_scalars === "object" ? { ...existing.raw_scalars } : {};
    const monthlyAmounts = resolveSemanticMonthlyColMap_(existing, "monthly_ym_amounts", "monthly_amounts", ymLookups.Outgoings.ymToCol);
    const { customFormulas, cellNotes } = hydrateEntityFormulasAndNotes_(existing, {
      entityType: "outgoing_item",
      ymLookup: ymLookups.Outgoings,
    });
    const r0 = Number.isInteger(effRowNum) ? effRowNum - 1 : 12;
    const { conflicts: formulaConflicts, overridesToRecord, warningResponse } =
      detectNonJobExternalFormulaConflicts_({
        tabName: "Outgoings",
        edits: [
          isOutOfWindowPeriod
            ? {
                rowNum: effRowNum ?? 13,
                colIdx0: -1,
                colLetter: cleanPeriodYm,
                fieldName: `${existing.name || `Outgoings row ${effRowNum ?? ""}`} (${cleanPeriodYm})`,
                existingFormula: existing.field_formulas?.[`ym:${cleanPeriodYm}`] || "",
                incomingVal: safeValue,
                existingVal: existing.monthly_ym_amounts?.[cleanPeriodYm] ?? "",
              }
            : {
                rowNum: effRowNum ?? 13,
                colIdx0: effColIdx,
                colLetter: colIdxToLetter_(effColIdx),
                fieldName: `${existing.name || `Outgoings row ${effRowNum ?? ""}`} (${colIdxToLetter_(effColIdx)})`,
                existingFormula: customFormulas[String(effColIdx)] || "",
                incomingVal: safeValue,
                existingVal: effColIdx <= 5 ? (rawScalars[String(effColIdx)] ?? "") : (monthlyAmounts[String(effColIdx)] ?? ""),
              },
        ],
        isSysAdmin,
      });
    if (formulaConflicts.length > 0 && !confirmFormulaOverride) {
      return warningResponse;
    }

    const updatePatch = {};
    const outOfWindowYmPatch = {};
    let outOfWindowFormulaPatch = undefined;

    if (isOutOfWindowPeriod) {
      const tempValMap = {};
      const tempFormulaMap = {};
      applyNormalizedCellWrite_(tempValMap, tempFormulaMap, cleanPeriodYm, "Outgoings", r0, 6, safeValue);
      outOfWindowYmPatch[cleanPeriodYm] = Object.prototype.hasOwnProperty.call(tempValMap, cleanPeriodYm) ? tempValMap[cleanPeriodYm] : "";
      outOfWindowFormulaPatch = tempFormulaMap[cleanPeriodYm] || null;
    } else if (effColIdx <= 5) {
      let normalizedSafeValue = safeValue;
      const safeTrimmed = String(safeValue ?? "").trim();
      const isFormulaVal = safeTrimmed.startsWith("=");
      if (!isFormulaVal && safeTrimmed !== "") {
        if (effColIdx === 1) {
          const low = safeTrimmed.toLowerCase();
          if (low === "yes" || low === "no") normalizedSafeValue = low === "yes" ? "Yes" : "No";
        } else if (effColIdx === 2 || effColIdx === 3) {
          const low = safeTrimmed.toLowerCase();
          if (low === "curr" || low === "next") normalizedSafeValue = low === "curr" ? "Curr" : "Next";
        } else if ((effColIdx === 4 || effColIdx === 5) && !safeTrimmed.includes("%")) {
          const numPct = Number(safeTrimmed.replace(/[,\s]/g, ""));
          if (Number.isFinite(numPct) && numPct > 1 && numPct <= 100) {
            normalizedSafeValue = `${numPct}%`;
          }
        }
      }
      applyNormalizedCellWrite_(rawScalars, customFormulas, String(effColIdx), "Outgoings", r0, effColIdx, normalizedSafeValue);
      if (effColIdx === 0) {
        updatePatch.name = String(rawScalars["0"] ?? normalizedSafeValue).trim();
        updatePatch.is_hidden = updatePatch.name.toLowerCase() === "hide";
      } else if (effColIdx === 1) {
        updatePatch.vat_applicable = String(rawScalars["1"] ?? normalizedSafeValue).trim() || "No";
      } else if (effColIdx === 2) {
        updatePatch.invoice_timing = String(rawScalars["2"] ?? normalizedSafeValue).trim() || "Curr";
      } else if (effColIdx === 3) {
        updatePatch.payment_timing = String(rawScalars["3"] ?? normalizedSafeValue).trim() || "Curr";
      } else if (effColIdx === 4) {
        const clearedDel = !Object.prototype.hasOwnProperty.call(rawScalars, "4") && String(normalizedSafeValue ?? "").trim() === "";
        updatePatch.delivery_pct = clearedDel ? 0 : parseDeliveryFraction_(rawScalars["4"] ?? normalizedSafeValue, existing.delivery_pct ?? 0);
      }
    } else {
      applyNormalizedCellWrite_(monthlyAmounts, customFormulas, String(effColIdx), "Outgoings", r0, effColIdx, safeValue);
    }

    const split = splitEntityFormulasAndNotes({
      entityType: "outgoing_item",
      record: {
        custom_formulas: customFormulas,
        cell_notes: cellNotes,
        field_formulas: existing.field_formulas,
        field_notes: existing.field_notes,
      },
      tabName: "Outgoings",
      colToYm: ymLookups.Outgoings.colToYm,
    });
    const nextFieldFormulas = { ...(split.fieldFormulas || {}) };
    const nextMonthlyYmAmounts = mergePreservedOutOfWindowYmMap_(
      existing.monthly_ym_amounts,
      convertColMapToYmMap(monthlyAmounts, ymLookups.Outgoings.colToYm),
      ymLookups.Outgoings.ymToCol
    );
    if (isOutOfWindowPeriod) {
      if (outOfWindowYmPatch[cleanPeriodYm] === "" || outOfWindowYmPatch[cleanPeriodYm] === null) {
        delete nextMonthlyYmAmounts[cleanPeriodYm];
      } else {
        nextMonthlyYmAmounts[cleanPeriodYm] = outOfWindowYmPatch[cleanPeriodYm];
      }
      if (outOfWindowFormulaPatch) nextFieldFormulas[`ym:${cleanPeriodYm}`] = outOfWindowFormulaPatch;
      else delete nextFieldFormulas[`ym:${cleanPeriodYm}`];
    }

    const { error: updErr } = await supabase
      .from("pulse_outgoing_items")
      .update({
        ...updatePatch,
        raw_scalars: rawScalars,
        monthly_amounts: monthlyAmounts,
        monthly_ym_amounts: nextMonthlyYmAmounts,
        custom_formulas: customFormulas,
        cell_notes: cellNotes,
        field_formulas: nextFieldFormulas,
        field_notes: split.fieldNotes,
      })
      .eq("id", existing.id)
      .eq("client_id", sbCtx.clientId);
    if (updErr) throw new Error(`Failed updating Outgoings cell: ${updErr.message}`);

    if (formulaConflicts.length > 0 && confirmFormulaOverride) {
      await recordNonJobFormulaOverrides_(supabase, sbCtx.clientId, "Outgoings", overridesToRecord);
    }

    const projRes = await commitDirectRelationalProjectionToEngine_(sbCtx, ["Outgoings"], {
      deferBackgroundRecompute: true,
      deferComparisonRecompute: true,
    });
    let outRecord = projRes?.grids?.Outgoings || null;
    if (!outRecord && resolveStage2WriteMode_(sbCtx) !== "pure_entity") {
      outRecord = (await getLiveClientTabGrid_(sbCtx, "Outgoings", { includeNotes: true }))?.data || null;
    }
    const rawGrid = outRecord?.values_grid || [];
    const notesGrid = outRecord?.notes_grid || {};
    const headerVal = isOutOfWindowPeriod
      ? cleanPeriodYm
      : (rawGrid?.[0]?.[effColIdx] || ymLookups.Outgoings.colToYm.get(effColIdx) || "");
    const cellVal = isOutOfWindowPeriod
      ? nextMonthlyYmAmounts[cleanPeriodYm]
      : (outRecord
          ? rawGrid?.[r0]?.[effColIdx]
          : (effColIdx <= 5 ? rawScalars[String(effColIdx)] : monthlyAmounts[String(effColIdx)]));
    const formattedValue =
      cellVal !== undefined
        ? (isOutOfWindowPeriod ? cellVal : (formatCellForDisplay("client", "Outgoings", r0, effColIdx, cellVal, rawGrid, notesGrid) || cellVal))
        : (value ?? "");

    return {
      handled: true,
      success: true,
      formattedValue,
      headerLabel: headerVal ? String(headerVal) : "",
      updatedMatrix: null,
      clientName: sbCtx.clientName,
      masterSheetId: sbCtx.masterSheetId,
    };
  }

  if (screenTab === "budget") {
    const cleanPeriodYm = String(periodYm || "").trim();
    const rawColIdx = parseInt(colIdx, 10);
    let effColIdx = rawColIdx;
    const scalarMapped = Number.isInteger(rawColIdx) ? mapBudgetColToCanonicalScalar(rawColIdx) : null;
    if (cleanPeriodYm && ymLookups.Budget.ymToCol.has(cleanPeriodYm)) {
      effColIdx = ymLookups.Budget.ymToCol.get(cleanPeriodYm);
    } else if (fieldKey && Object.prototype.hasOwnProperty.call(BUD_FIELD_MAP, String(fieldKey).trim())) {
      effColIdx = BUD_FIELD_MAP[String(fieldKey).trim()];
    } else if (scalarMapped) {
      effColIdx = scalarMapped.scalarIdx;
    }
    const responseColIdx =
      scalarMapped && !cleanPeriodYm && !(fieldKey && Object.prototype.hasOwnProperty.call(BUD_FIELD_MAP, String(fieldKey).trim()))
        ? rawColIdx
        : effColIdx;
    const isOutOfWindowPeriod =
      !Number.isInteger(effColIdx) && /^\d{4}-\d{2}$/.test(cleanPeriodYm);
    if (!Number.isInteger(effColIdx) && !isOutOfWindowPeriod) {
      return { handled: false };
    }

    let existing = null;
    if (budgetItemUuid && UUID_REGEX.test(String(budgetItemUuid))) {
      const { data, error } = await supabase
        .from("pulse_budget_items")
        .select("*")
        .eq("client_id", sbCtx.clientId)
        .eq("id", budgetItemUuid)
        .maybeSingle();
      if (error) throw new Error(`Failed loading Budget item ${budgetItemUuid}: ${error.message}`);
      existing = data;
    }
    if (!existing && lineKey) {
      const { data: candidates } = await fetchAllPagedRows((from, to) => {
        let q = supabase.from("pulse_budget_items").select("*").eq("client_id", sbCtx.clientId);
        if (section) q = q.eq("section", String(section).trim());
        return q.order("id", { ascending: true }).range(from, to);
      });
      const lk = String(lineKey).trim().toLowerCase();
      existing = (candidates || []).find((c) => {
        const n = String(c.name || "").trim().toLowerCase();
        return n === lk || n.replace(/[^a-z0-9]+/g, "_") === lk;
      }) || null;
    }
    if (!existing && Number.isInteger(Number(rowNum))) {
      existing = await resolveBudgetRowByNumberDirect_(supabase, sbCtx, rowNum, {
        colIdx: responseColIdx,
        periodYm: cleanPeriodYm,
        ymLookup: ymLookups.Budget,
      });
    }
    if (!existing?.id) return { handled: false };
    const budRn = Number(existing.sheet_row_num);
    const touchesSalaryOrDiv =
      existing.section === "salary" ||
      existing.section === "dividend" ||
      existing.section === "dividends" ||
      (Number.isInteger(budRn) && budRn >= 58 && budRn <= 120);
    const { assertBudgetFyEditableForClient } = await import("./budgetSalarySyncService.js");
    await assertBudgetFyEditableForClient(supabase, sbCtx, {
      fyStartYm: String(existing.fy_start_ym || "").trim(),
      colIdx: responseColIdx,
      periodYm: cleanPeriodYm,
      touchesSalariesOrDividends: touchesSalaryOrDiv,
      ymLookups,
    });

    const effRowNum =
      existing.sheet_row_num !== null && existing.sheet_row_num !== undefined && existing.sheet_row_num !== "" && Number.isInteger(Number(existing.sheet_row_num))
        ? Number(existing.sheet_row_num)
        : (Number.isInteger(Number(rowNum)) ? Number(rowNum) : null);

    const rawScalars = existing.raw_scalars && typeof existing.raw_scalars === "object" ? { ...existing.raw_scalars } : {};
    const monthlyValues = resolveSemanticMonthlyColMap_(existing, "monthly_ym_values", "monthly_values", ymLookups.Budget.ymToCol);
    const { customFormulas, cellNotes } = hydrateEntityFormulasAndNotes_(existing, {
      entityType: "budget_item",
      ymLookup: ymLookups.Budget,
    });
    const r0 = Number.isInteger(effRowNum) ? effRowNum - 1 : 12;
    const { conflicts: formulaConflicts, overridesToRecord, warningResponse } =
      detectNonJobExternalFormulaConflicts_({
        tabName: "Budget",
        edits: [
          isOutOfWindowPeriod
            ? {
                rowNum: effRowNum ?? 13,
                colIdx0: -1,
                colLetter: cleanPeriodYm,
                fieldName: `${existing.name || `Budget row ${effRowNum ?? ""}`} (${cleanPeriodYm})`,
                existingFormula: existing.field_formulas?.[`ym:${cleanPeriodYm}`] || "",
                incomingVal: safeValue,
                existingVal: existing.monthly_ym_values?.[cleanPeriodYm] ?? "",
              }
            : {
                rowNum: effRowNum ?? 13,
                colIdx0: effColIdx,
                colLetter: colIdxToLetter_(effColIdx),
                fieldName: `${existing.name || `Budget row ${effRowNum ?? ""}`} (${colIdxToLetter_(effColIdx)})`,
                existingFormula: customFormulas[String(effColIdx)] || "",
                incomingVal: safeValue,
                existingVal: effColIdx <= 4 ? (rawScalars[String(effColIdx)] ?? "") : (monthlyValues[String(effColIdx)] ?? ""),
              },
        ],
        isSysAdmin,
      });
    if (formulaConflicts.length > 0 && !confirmFormulaOverride) {
      return warningResponse;
    }

    const updatePatch = {};
    const outOfWindowYmPatch = {};
    let outOfWindowFormulaPatch = undefined;

    let normalizedSafeValue = safeValue;
    if (isOutOfWindowPeriod) {
      const tempValMap = {};
      const tempFormulaMap = {};
      applyNormalizedCellWrite_(tempValMap, tempFormulaMap, cleanPeriodYm, "Budget", r0, 6, safeValue);
      outOfWindowYmPatch[cleanPeriodYm] = Object.prototype.hasOwnProperty.call(tempValMap, cleanPeriodYm) ? tempValMap[cleanPeriodYm] : "";
      outOfWindowFormulaPatch = tempFormulaMap[cleanPeriodYm] || null;
    } else if (effColIdx <= 4) {
      if (
        (effColIdx === 4 || ((existing.section === "making_up_cos" || effRowNum === 142) && effColIdx === 1)) &&
        typeof safeValue === "string" &&
        safeValue.trim() !== "" &&
        !safeValue.trim().startsWith("=") &&
        !safeValue.includes("%")
      ) {
        const numPct = Number(safeValue.replace(/[%\s,]/g, ""));
        if (Number.isFinite(numPct) && numPct > 1 && numPct <= 100) {
          normalizedSafeValue = `${numPct}%`;
        }
      } else if (
        existing.section === "salary" &&
        (effColIdx === 2 || effColIdx === 3) &&
        typeof safeValue === "string" &&
        safeValue.trim() !== "" &&
        !safeValue.trim().startsWith("=")
      ) {
        normalizedSafeValue = toSheetDateFormat(safeValue.trim()) || safeValue.trim();
      }
      const isMakingUpCosTarget = (existing.section === "making_up_cos" || effRowNum === 142) && effColIdx === 1;
      if (isMakingUpCosTarget) {
        const fyStartYms = [
          String(ymLookups?.Budget?.colToYm?.get(6) || "").trim(),
          String(ymLookups?.Budget?.colToYm?.get(21) || "").trim(),
          String(ymLookups?.Budget?.colToYm?.get(36) || "").trim(),
        ];
        const rawPctByFy = readEntityMetaField(existing, "_pctByFy");
        let perFyEnabled = Boolean(
          (scalarMapped && scalarMapped.fyIdx > 0) ||
          (rawPctByFy && typeof rawPctByFy === "object")
        );
        if (!perFyEnabled) {
          const [nbRes, budFlagRes] = await Promise.all([
            supabase.from("pulse_nb_to_find").select("budget_rollups").eq("client_id", sbCtx.clientId).maybeSingle(),
            supabase.from("pulse_budget_items").select("id").eq("client_id", sbCtx.clientId).not("fy_start_ym", "is", null).limit(1),
          ]);
          perFyEnabled =
            nbRes.data?.budget_rollups?.perFyListsEnabled === true ||
            (Array.isArray(budFlagRes.data) && budFlagRes.data.length > 0);
        }
        const targetFyIdx = scalarMapped?.fyIdx ?? 0;
        const targetFyYm = fyStartYms[targetFyIdx] || "";
        const newFrac = parseDeliveryFraction_(normalizedSafeValue, 0);
        if (perFyEnabled && targetFyYm) {
          const prevDefaultFrac = parseDeliveryFraction_(
            existing.making_up_cos_pct ?? existing.raw_scalars?.["1"] ?? 0,
            0
          );
          const nextPctByFy =
            rawPctByFy && typeof rawPctByFy === "object"
              ? { ...rawPctByFy }
              : {};
          for (const fyYm of fyStartYms) {
            if (fyYm && !Object.prototype.hasOwnProperty.call(nextPctByFy, fyYm)) {
              nextPctByFy[fyYm] = prevDefaultFrac;
            }
          }
          nextPctByFy[targetFyYm] = newFrac;
          rawScalars._pctByFy = nextPctByFy;
          const p12Bud = await checkPhase12Stage2SchemaStatus({ supabase });
          if (p12Bud.budgetItemsMetadataReady) {
            updatePatch.metadata = {
              ...(existing.metadata && typeof existing.metadata === "object" ? existing.metadata : {}),
              _pctByFy: nextPctByFy,
            };
          }
          if (targetFyIdx === 0) {
            applyNormalizedCellWrite_(rawScalars, customFormulas, "1", "Budget", r0, 1, normalizedSafeValue);
            updatePatch.making_up_cos_pct = newFrac;
          }
        } else {
          applyNormalizedCellWrite_(rawScalars, customFormulas, String(effColIdx), "Budget", r0, effColIdx, normalizedSafeValue);
          updatePatch.making_up_cos_pct = newFrac;
        }
      } else {
        applyNormalizedCellWrite_(rawScalars, customFormulas, String(effColIdx), "Budget", r0, effColIdx, normalizedSafeValue);
        if (effColIdx === 0) {
          updatePatch.name = String(rawScalars["0"] ?? normalizedSafeValue).trim();
        } else if (effColIdx === 1) {
          if (existing.section === "salary") {
            const nextEquiv = parseNumericOrDefault_(rawScalars["1"], 0);
            updatePatch.equiv_salary = nextEquiv;
            const curSalFields = resolveBudgetSalaryFields({
              ...existing,
              raw_scalars: rawScalars,
              ...updatePatch,
            });
            const nextFteSal =
              curSalFields.fte > 0 ? Math.round((nextEquiv / curSalFields.fte) * 100) / 100 : nextEquiv;
            rawScalars._fteSalary = nextFteSal;
            rawScalars._fte = curSalFields.fte;
            const parityStatus = await checkBudgetSalaryParitySchemaStatus(supabase).catch(() => null);
            if (parityStatus?.schemaReady) {
              updatePatch.fte_salary = nextFteSal;
              updatePatch.fte = curSalFields.fte;
            }
          } else if (existing.section === "making_up_cos") {
            updatePatch.making_up_cos_pct = parseDeliveryFraction_(rawScalars["1"], 0);
          }
        } else if (effColIdx === 2 && existing.section === "salary") {
          updatePatch.start_date = formatBudgetDateDMmmYy(formatExcelSerialOrDateText_(rawScalars["2"] ?? ""));
        } else if (effColIdx === 3 && existing.section === "salary") {
          updatePatch.end_date = formatBudgetDateDMmmYy(formatExcelSerialOrDateText_(rawScalars["3"] ?? ""));
        } else if (effColIdx === 4) {
          const clearedDel = !Object.prototype.hasOwnProperty.call(rawScalars, "4") && String(normalizedSafeValue ?? "").trim() === "";
          updatePatch.delivery_pct = clearedDel ? 0 : parseDeliveryFraction_(rawScalars["4"] ?? normalizedSafeValue, existing.delivery_pct ?? 0);
        }
      }
      if (existing.section === "salary" && (effColIdx === 1 || effColIdx === 2 || effColIdx === 3)) {
        for (const c of MONTHLY_48_COLS) {
          const ck = String(c);
          const fStr = customFormulas[ck];
          const isStaticOverride = customFormulas[`fg:${ck}`] === "";
          if (!isStaticOverride && (!fStr || isBudgetSalaryTemplateFormula(fStr))) {
            delete monthlyValues[ck];
          }
        }
      }
    } else {
      applyNormalizedCellWrite_(monthlyValues, customFormulas, String(effColIdx), "Budget", r0, effColIdx, safeValue);
      if (existing.section === "salary" && !String(safeValue || "").trim().startsWith("=")) {
        customFormulas[`fg:${effColIdx}`] = "";
      } else if (existing.section === "salary") {
        delete customFormulas[`fg:${effColIdx}`];
      }
    }

    const split = splitEntityFormulasAndNotes({
      entityType: "budget_item",
      record: {
        custom_formulas: customFormulas,
        cell_notes: cellNotes,
        field_formulas: existing.field_formulas,
        field_notes: existing.field_notes,
      },
      tabName: "Budget",
      colToYm: ymLookups.Budget.colToYm,
    });
    const nextFieldFormulas = { ...(split.fieldFormulas || {}) };
    const nextMonthlyYmValues = mergePreservedOutOfWindowYmMap_(
      existing.monthly_ym_values,
      convertColMapToYmMap(monthlyValues, ymLookups.Budget.colToYm),
      ymLookups.Budget.ymToCol
    );
    if (isOutOfWindowPeriod) {
      if (outOfWindowYmPatch[cleanPeriodYm] === "" || outOfWindowYmPatch[cleanPeriodYm] === null) {
        delete nextMonthlyYmValues[cleanPeriodYm];
      } else {
        nextMonthlyYmValues[cleanPeriodYm] = outOfWindowYmPatch[cleanPeriodYm];
      }
      if (outOfWindowFormulaPatch) nextFieldFormulas[`ym:${cleanPeriodYm}`] = outOfWindowFormulaPatch;
      else delete nextFieldFormulas[`ym:${cleanPeriodYm}`];
    }

    const { error: updErr } = await supabase
      .from("pulse_budget_items")
      .update({
        ...updatePatch,
        raw_scalars: rawScalars,
        monthly_values: monthlyValues,
        monthly_ym_values: nextMonthlyYmValues,
        custom_formulas: customFormulas,
        cell_notes: cellNotes,
        field_formulas: nextFieldFormulas,
        field_notes: split.fieldNotes,
      })
      .eq("id", existing.id)
      .eq("client_id", sbCtx.clientId);
    if (updErr) throw new Error(`Failed updating Budget cell: ${updErr.message}`);

    if (formulaConflicts.length > 0 && confirmFormulaOverride) {
      await recordNonJobFormulaOverrides_(supabase, sbCtx.clientId, "Budget", overridesToRecord);
    }

    const projRes = await commitDirectRelationalProjectionToEngine_(sbCtx, ["Budget"], {
      deferBackgroundRecompute: true,
      deferComparisonRecompute: true,
    });
    let budRecord = projRes?.grids?.Budget || null;
    if (!budRecord) {
      budRecord = resolveStage2WriteMode_(sbCtx) === "pure_entity"
        ? await reconstructBudgetRecordPureDirect_(sbCtx)
        : (await getLiveClientTabGrid_(sbCtx, "Budget", { includeNotes: true }))?.data;
    }
    const rawGrid = budRecord?.values_grid || [];
    const notesGrid = budRecord?.notes_grid || {};
    const headerVal = isOutOfWindowPeriod
      ? cleanPeriodYm
      : (rawGrid?.[0]?.[responseColIdx] || ymLookups.Budget.colToYm.get(responseColIdx) || "");
    const cellVal = isOutOfWindowPeriod
      ? nextMonthlyYmValues[cleanPeriodYm]
      : (budRecord
          ? rawGrid?.[r0]?.[responseColIdx]
          : (effColIdx <= 4 ? rawScalars[String(effColIdx)] : monthlyValues[String(effColIdx)]));
    const formattedValue =
      cellVal !== undefined
        ? (isOutOfWindowPeriod ? cellVal : (formatCellForDisplay("client", "Budget", r0, responseColIdx, cellVal, rawGrid, notesGrid) || cellVal))
        : (value ?? "");

    const { parseCell, normalizeBudgetSalaryDatesInMatrix_ } = await import("./viewsService.js");
    const updatedMatrix = formatBudgetMatrixFromRecord_(budRecord, parseCell, normalizeBudgetSalaryDatesInMatrix_);

    return {
      handled: true,
      success: true,
      formattedValue,
      headerLabel: headerVal ? String(headerVal) : "",
      updatedMatrix,
      didInvalidateCache: Boolean(projRes?.didInvalidateCache),
      clientName: sbCtx.clientName,
      masterSheetId: sbCtx.masterSheetId,
    };
  }

  return { handled: false };
}

/**
 * Direct SQL handler for `viewsService.handleSpreadViewRow`.
 */
export async function spreadViewRowDirect({
  clientSheetId,
  clientName = "",
  rowNum,
  startColIdx,
  endColIdx,
  values = [],
  budgetItemUuid = null,
  lineKey = "",
  section = "",
  periodYms = null,
  confirmFormulaOverride = false,
  isSysAdmin = false,
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "inputs")) return { handled: false };

  const supabase = getSupabaseAdmin();
  const ymLookups = await loadClientYmLookups_(sbCtx, supabase);

  let existing = null;
  if (budgetItemUuid && UUID_REGEX.test(String(budgetItemUuid))) {
    const { data, error: uErr } = await supabase
      .from("pulse_budget_items")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("id", budgetItemUuid)
      .maybeSingle();
    if (uErr) throw new Error(`Failed loading Budget item ${budgetItemUuid}: ${uErr.message}`);
    existing = data;
  }
  if (!existing && lineKey) {
    const { data: candidates } = await fetchAllPagedRows((from, to) => {
      let q = supabase.from("pulse_budget_items").select("*").eq("client_id", sbCtx.clientId);
      if (section) q = q.eq("section", String(section).trim());
      return q.order("id", { ascending: true }).range(from, to);
    });
    const lk = String(lineKey).trim().toLowerCase();
    existing = (candidates || []).find((c) => {
      const n = String(c.name || "").trim().toLowerCase();
      return n === lk || n.replace(/[^a-z0-9]+/g, "_") === lk;
    }) || null;
  }
  if (!existing && Number.isInteger(Number(rowNum))) {
    existing = await resolveBudgetRowByNumberDirect_(supabase, sbCtx, rowNum, {
      colIdx: startColIdx,
      periodYm: Array.isArray(periodYms) && periodYms[0] ? String(periodYms[0]).trim() : "",
      ymLookup: ymLookups.Budget,
    });
  }
  if (!existing?.id) return { handled: false };

  const effRowNum =
    existing.sheet_row_num !== null && existing.sheet_row_num !== undefined && existing.sheet_row_num !== "" && Number.isInteger(Number(existing.sheet_row_num))
      ? Number(existing.sheet_row_num)
      : (Number.isInteger(Number(rowNum)) ? Number(rowNum) : null);
  const touchesSalaryOrDivSpread =
    existing.section === "salary" ||
    existing.section === "dividend" ||
    existing.section === "dividends" ||
    (Number.isInteger(effRowNum) && effRowNum >= 58 && effRowNum <= 120);
  const { assertBudgetFyEditableForClient } = await import("./budgetSalarySyncService.js");
  await assertBudgetFyEditableForClient(supabase, sbCtx, {
    fyStartYm: String(existing.fy_start_ym || "").trim(),
    colIdx: startColIdx,
    periodYm: Array.isArray(periodYms) && periodYms[0] ? String(periodYms[0]).trim() : "",
    touchesSalariesOrDividends: touchesSalaryOrDivSpread,
    ymLookups,
  });
  const r0 = Number.isInteger(effRowNum) ? effRowNum - 1 : 12;

  const monthlyValues = resolveSemanticMonthlyColMap_(existing, "monthly_ym_values", "monthly_values", ymLookups.Budget.ymToCol);
  const { customFormulas, cellNotes } = hydrateEntityFormulasAndNotes_(existing, {
    entityType: "budget_item",
    ymLookup: ymLookups.Budget,
  });
  const safeValues = (values || []).map((v) => sanitizeFormulaInput(v ?? ""));
  const targetCols = Array.isArray(periodYms) && periodYms.length > 0
    ? periodYms.map((ym) => ymLookups.Budget.ymToCol.get(String(ym || "").trim())).filter((c) => Number.isInteger(c))
    : Array.from({ length: Math.max(0, Math.min(safeValues.length, endColIdx - startColIdx + 1)) }, (_, i) => startColIdx + i);

  const spreadEdits = [];
  for (let i = 0; i < safeValues.length && i < targetCols.length; i++) {
    const cIdx = targetCols[i];
    spreadEdits.push({
      rowNum: effRowNum ?? 13,
      colIdx0: cIdx,
      colLetter: colIdxToLetter_(cIdx),
      fieldName: `${existing.name || `Budget row ${effRowNum ?? ""}`} (${colIdxToLetter_(cIdx)})`,
      existingFormula: customFormulas[String(cIdx)] || "",
      incomingVal: safeValues[i],
      existingVal: monthlyValues[String(cIdx)] ?? "",
    });
  }
  const { conflicts: formulaConflicts, overridesToRecord, warningResponse } =
    detectNonJobExternalFormulaConflicts_({
      tabName: "Budget",
      edits: spreadEdits,
      isSysAdmin,
    });
  if (formulaConflicts.length > 0 && !confirmFormulaOverride) {
    return warningResponse;
  }

  for (let i = 0; i < safeValues.length && i < targetCols.length; i++) {
    const cIdx = targetCols[i];
    applyNormalizedCellWrite_(monthlyValues, customFormulas, String(cIdx), "Budget", r0, cIdx, safeValues[i]);
  }

  const split = splitEntityFormulasAndNotes({
    entityType: "budget_item",
    record: {
      custom_formulas: customFormulas,
      cell_notes: cellNotes,
      field_formulas: existing.field_formulas,
      field_notes: existing.field_notes,
    },
    tabName: "Budget",
    colToYm: ymLookups.Budget.colToYm,
  });

  const { error: updErr } = await supabase
    .from("pulse_budget_items")
    .update({
      monthly_values: monthlyValues,
      monthly_ym_values: mergePreservedOutOfWindowYmMap_(
        existing.monthly_ym_values,
        convertColMapToYmMap(monthlyValues, ymLookups.Budget.colToYm),
        ymLookups.Budget.ymToCol
      ),
      custom_formulas: customFormulas,
      cell_notes: cellNotes,
      field_formulas: split.fieldFormulas,
      field_notes: split.fieldNotes,
    })
    .eq("id", existing.id)
    .eq("client_id", sbCtx.clientId);
  if (updErr) throw new Error(`Failed spreading Budget row ${effRowNum ?? existing.id}: ${updErr.message}`);

  if (formulaConflicts.length > 0 && confirmFormulaOverride) {
    await recordNonJobFormulaOverrides_(supabase, sbCtx.clientId, "Budget", overridesToRecord);
  }

  const projRes = await commitDirectRelationalProjectionToEngine_(sbCtx, ["Budget"], {
    deferBackgroundRecompute: true,
    deferComparisonRecompute: true,
  });
  let budRecord = projRes?.grids?.Budget || null;
  if (!budRecord) {
    budRecord = resolveStage2WriteMode_(sbCtx) === "pure_entity"
      ? await reconstructBudgetRecordPureDirect_(sbCtx)
      : (await getLiveClientTabGrid_(sbCtx, "Budget", { includeNotes: true }))?.data;
  }
  const { parseCell, normalizeBudgetSalaryDatesInMatrix_ } = await import("./viewsService.js");
  const updatedMatrix = formatBudgetMatrixFromRecord_(budRecord, parseCell, normalizeBudgetSalaryDatesInMatrix_);

  return {
    handled: true,
    success: true,
    safeValues,
    updatedMatrix,
    didInvalidateCache: Boolean(projRes?.didInvalidateCache),
    clientName: sbCtx.clientName,
    masterSheetId: sbCtx.masterSheetId,
  };
}

/**
 * Direct SQL handler for `viewsService.handleUpdateCellNote`.
 */
export async function updateCellNoteDirect({
  clientSheetId,
  masterSheetId = "",
  clientName = "",
  targetTab,
  rowNum,
  colIdx,
  note = "",
  jobUuid = null,
  invoiceUuid = null,
  expenseUuid = null,
  fieldIdx = null,
  outgoingItemUuid = null,
  budgetItemUuid = null,
  employeeUuid = null,
  rowKey = null,
  lineKey = null,
  periodYm = null,
  monthKey = null,
  fieldKey = null,
}) {
  const isJobTab = targetTab === "Confirmed" || targetTab === "Pipeline";
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId || masterSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, isJobTab ? "jobs" : "inputs")) return { handled: false };

  const supabase = getSupabaseAdmin();
  let cleanNote = String(note ?? "");
  const isPureEntityNote = resolveStage2WriteMode_(sbCtx) === "pure_entity";
  const effMonthKey = String(periodYm || monthKey || "").trim();

  if (targetTab === "Outgoings" || targetTab === "OutgNotes") {
    const ymLookups = await loadClientYmLookups_(sbCtx, supabase);
    let effColIdx = parseInt(colIdx, 10);
    if (effMonthKey && ymLookups.Outgoings.ymToCol.has(effMonthKey)) {
      effColIdx = ymLookups.Outgoings.ymToCol.get(effMonthKey);
    }

    let existing = null;
    if (outgoingItemUuid && UUID_REGEX.test(String(outgoingItemUuid))) {
      const { data, error } = await supabase
        .from("pulse_outgoing_items")
        .select("*")
        .eq("client_id", sbCtx.clientId)
        .eq("id", outgoingItemUuid)
        .maybeSingle();
      if (error) throw new Error(`Failed loading Outgoings item ${outgoingItemUuid}: ${error.message}`);
      existing = data;
    }
    if (!existing && lineKey) {
      const { data: candidates } = await fetchAllPagedRows((from, to) =>
        supabase
          .from("pulse_outgoing_items")
          .select("*")
          .eq("client_id", sbCtx.clientId)
          .order("id", { ascending: true })
          .range(from, to)
      );
      const lk = String(lineKey).trim().toLowerCase();
      existing = (candidates || []).find((c) => {
        const n = String(c.name || "").trim().toLowerCase();
        return n === lk || n.replace(/[^a-z0-9]+/g, "_") === lk;
      }) || null;
    }
    if (!existing && Number.isInteger(Number(rowNum))) {
      const { data, error } = await supabase
        .from("pulse_outgoing_items")
        .select("*")
        .eq("client_id", sbCtx.clientId)
        .eq("sheet_row_num", rowNum)
        .maybeSingle();
      if (error) throw new Error(`Failed loading Outgoings row ${rowNum}: ${error.message}`);
      existing = data;
    }
    if (!existing?.id && Number.isInteger(Number(rowNum))) existing = await ensureOutgoingsRowDirect_(supabase, sbCtx, rowNum);
    if (!existing?.id) return { handled: false };

    const effRowNum =
      existing.sheet_row_num !== null && existing.sheet_row_num !== undefined && existing.sheet_row_num !== "" && Number.isInteger(Number(existing.sheet_row_num))
        ? Number(existing.sheet_row_num)
        : (Number.isInteger(Number(rowNum)) ? Number(rowNum) : null);

    const isInWindowCol = Number.isInteger(effColIdx) && effColIdx >= 0;
    const isOutOfWindowMonth = !isInWindowCol && /^\d{4}-\d{2}$/.test(effMonthKey);
    if (!isInWindowCol && !isOutOfWindowMonth) return { handled: false };

    const { customFormulas, cellNotes } = hydrateEntityFormulasAndNotes_(existing, {
      entityType: "outgoing_item",
      ymLookup: ymLookups.Outgoings,
    });
    let existingNote = isInWindowCol
      ? String(cellNotes[String(effColIdx)] || "")
      : String(existing.field_notes?.[`ym:${effMonthKey}`] || "");
    const sanitizedUserText = cleanNote.replace(/[{}]/g, "").trim();
    const preservedMetaLines = existingNote.split(/\r?\n/).filter((line) => /\{App ID:/i.test(line));
    cleanNote = [sanitizedUserText, ...preservedMetaLines].filter(Boolean).join("\n\n");

    if (isInWindowCol) {
      if (cleanNote) cellNotes[String(effColIdx)] = cleanNote;
      else delete cellNotes[String(effColIdx)];
    }

    const split = splitEntityFormulasAndNotes({
      entityType: "outgoing_item",
      record: {
        custom_formulas: customFormulas,
        cell_notes: cellNotes,
        field_formulas: existing.field_formulas,
        field_notes: existing.field_notes,
      },
      tabName: "Outgoings",
      colToYm: ymLookups.Outgoings.colToYm,
    });
    const nextFieldNotes = { ...(split.fieldNotes || {}) };
    if (isOutOfWindowMonth) {
      if (cleanNote) nextFieldNotes[`ym:${effMonthKey}`] = cleanNote;
      else delete nextFieldNotes[`ym:${effMonthKey}`];
    }

    const { error: updErr } = await supabase
      .from("pulse_outgoing_items")
      .update({ cell_notes: cellNotes, field_notes: nextFieldNotes })
      .eq("id", existing.id)
      .eq("client_id", sbCtx.clientId);
    if (updErr) throw new Error(`Failed updating Outgoings note: ${updErr.message}`);

    if (isInWindowCol && ((Number.isInteger(effRowNum) && effRowNum >= 13 && effRowNum <= 111) || existing.section === "contractor" || existing.section === "making_up_cos") && OUTGOINGS_MONTHLY_COL_SET.has(effColIdx)) {
      let outHeaderRow = [];
      if (isPureEntityNote) {
        for (const [ck, ym] of ymLookups.Outgoings.colToYm.entries()) outHeaderRow[ck] = ym;
      } else {
        const { data: outBp } = await getLiveClientTabGrid_(sbCtx, "Outgoings");
        outHeaderRow = Array.isArray(outBp?.values_grid?.[0]) ? outBp.values_grid[0] : [];
      }
      await syncOutgoingsContractorEntriesForCells_(
        supabase,
        sbCtx,
        ymLookups,
        [{ outgoingItemId: existing.id, rowNum: effRowNum, colIdx: effColIdx, noteStr: cleanNote, customFormula: "" }],
        outHeaderRow
      );
    }
    if (((Number.isInteger(effRowNum) && effRowNum >= 13 && effRowNum <= 110) || existing.section === "contractor") && Number.isInteger(effColIdx) && OUTGOINGS_MONTHLY_COL_SET.has(effColIdx)) {
      await recomputeMakingUpCosNotesForCols_(supabase, sbCtx, ymLookups, [effColIdx]);
    }

    await commitDirectRelationalProjectionToEngine_(sbCtx, ["Outgoings", "OutgNotes"], {
      notesChangedTabs: ["Outgoings"],
      allowClearAllNotesTabs: !cleanNote ? ["Outgoings"] : [],
      deferBackgroundRecompute: true,
      deferComparisonRecompute: true,
    });
    return { handled: true, success: true, cleanNote, clientName: sbCtx.clientName, masterSheetId: sbCtx.masterSheetId };
  }

  if (targetTab === "Budget") {
    const ymLookups = await loadClientYmLookups_(sbCtx, supabase);
    const rawColIdx = parseInt(colIdx, 10);
    let effColIdx = rawColIdx;
    const scalarMapped = Number.isInteger(rawColIdx) ? mapBudgetColToCanonicalScalar(rawColIdx) : null;
    if (effMonthKey && ymLookups.Budget.ymToCol.has(effMonthKey)) {
      effColIdx = ymLookups.Budget.ymToCol.get(effMonthKey);
    } else if (scalarMapped) {
      effColIdx = scalarMapped.scalarIdx;
    }

    let existing = null;
    if (budgetItemUuid && UUID_REGEX.test(String(budgetItemUuid))) {
      const { data, error } = await supabase
        .from("pulse_budget_items")
        .select("*")
        .eq("client_id", sbCtx.clientId)
        .eq("id", budgetItemUuid)
        .maybeSingle();
      if (error) throw new Error(`Failed loading Budget item ${budgetItemUuid}: ${error.message}`);
      existing = data;
    }
    if (!existing && lineKey) {
      const { data: candidates } = await fetchAllPagedRows((from, to) =>
        supabase
          .from("pulse_budget_items")
          .select("*")
          .eq("client_id", sbCtx.clientId)
          .order("id", { ascending: true })
          .range(from, to)
      );
      const lk = String(lineKey).trim().toLowerCase();
      existing = (candidates || []).find((c) => {
        const n = String(c.name || "").trim().toLowerCase();
        return n === lk || n.replace(/[^a-z0-9]+/g, "_") === lk;
      }) || null;
    }
    if (!existing && BUDGET_SECTION_FOR_ROW_.has(rowNum)) {
      existing = await resolveBudgetRowByNumberDirect_(supabase, sbCtx, rowNum, {
        colIdx: rawColIdx,
        periodYm: effMonthKey,
        ymLookup: ymLookups.Budget,
      });
    }

    const isInWindowCol = Number.isInteger(effColIdx) && effColIdx >= 0;
    const isOutOfWindowMonth = !isInWindowCol && /^\d{4}-\d{2}$/.test(effMonthKey);
    if (!isInWindowCol && !isOutOfWindowMonth) return { handled: false };

    if (existing?.id) {
      const budNoteRn = Number(existing.sheet_row_num);
      const { assertBudgetFyEditableForClient } = await import("./budgetSalarySyncService.js");
      await assertBudgetFyEditableForClient(supabase, sbCtx, {
        fyStartYm: String(existing.fy_start_ym || "").trim(),
        colIdx: rawColIdx,
        periodYm: effMonthKey,
        touchesSalariesOrDividends:
          existing.section === "salary" ||
          existing.section === "dividend" ||
          existing.section === "dividends" ||
          (Number.isInteger(budNoteRn) && budNoteRn >= 58 && budNoteRn <= 120),
        ymLookups,
      });
      const { customFormulas, cellNotes } = hydrateEntityFormulasAndNotes_(existing, {
        entityType: "budget_item",
        ymLookup: ymLookups.Budget,
      });
      if (isInWindowCol) {
        if (cleanNote) cellNotes[String(effColIdx)] = cleanNote;
        else delete cellNotes[String(effColIdx)];
      }

      const split = splitEntityFormulasAndNotes({
        entityType: "budget_item",
        record: {
          custom_formulas: customFormulas,
          cell_notes: cellNotes,
          field_formulas: existing.field_formulas,
          field_notes: existing.field_notes,
        },
        tabName: "Budget",
        colToYm: ymLookups.Budget.colToYm,
      });
      const nextFieldNotes = { ...(split.fieldNotes || {}) };
      if (isOutOfWindowMonth) {
        if (cleanNote) nextFieldNotes[`ym:${effMonthKey}`] = cleanNote;
        else delete nextFieldNotes[`ym:${effMonthKey}`];
      }

      const { error: updErr } = await supabase
        .from("pulse_budget_items")
        .update({ cell_notes: cellNotes, custom_formulas: customFormulas, field_formulas: split.fieldFormulas, field_notes: nextFieldNotes })
        .eq("id", existing.id)
        .eq("client_id", sbCtx.clientId);
      if (updErr) throw new Error(`Failed updating Budget note: ${updErr.message}`);
    } else {
      if (!isInWindowCol || rowNum < 2 || rowNum > 300 || effColIdx < 0 || effColIdx > 60) return { handled: false };
      let { data: nbRec, error: nbFetchErr } = await supabase
        .from("pulse_nb_to_find")
        .select("*")
        .eq("client_id", sbCtx.clientId)
        .maybeSingle();
      if (nbFetchErr) throw new Error(`Failed loading Budget rollup notes: ${nbFetchErr.message}`);
      if (!nbRec?.id) {
        nbRec = await ensureNbToFindRowDirect_(supabase, sbCtx);
      }
      const prevBudRollups = nbRec.budget_rollups && typeof nbRec.budget_rollups === "object"
        ? JSON.parse(JSON.stringify(nbRec.budget_rollups))
        : { rowCount: 260, rows: {} };
      const notesMap = prevBudRollups.notes && typeof prevBudRollups.notes === "object"
        ? { ...prevBudRollups.notes }
        : {};
      const noteKey = `${rowNum - 1}:${effColIdx}`;
      if (cleanNote) notesMap[noteKey] = cleanNote;
      else delete notesMap[noteKey];
      prevBudRollups.notes = notesMap;

      const { error: nbUpdErr } = await supabase
        .from("pulse_nb_to_find")
        .update({ budget_rollups: prevBudRollups })
        .eq("id", nbRec.id)
        .eq("client_id", sbCtx.clientId);
      if (nbUpdErr) throw new Error(`Failed updating Budget rollup note: ${nbUpdErr.message}`);
    }

    await commitDirectRelationalProjectionToEngine_(sbCtx, ["Budget"], {
      notesChangedTabs: ["Budget"],
      allowClearAllNotesTabs: !cleanNote ? ["Budget"] : [],
      deferBackgroundRecompute: true,
      deferComparisonRecompute: true,
    });
    return { handled: true, success: true, cleanNote, clientName: sbCtx.clientName, masterSheetId: sbCtx.masterSheetId };
  }

  if (targetTab === "Salaries") {
    const ymLookups = await loadClientYmLookups_(sbCtx, supabase);
    let effColIdx = parseInt(colIdx, 10);
    const SAL_FIELD_OFFSETS = {
      salary: 0,
      ee_nic: 1,
      er_nic: 2,
      student_loan: 3,
      ee_pension: 4,
      er_pension: 5,
      paye: 6,
    };
    const effSubKey = fieldKey && Object.prototype.hasOwnProperty.call(SAL_FIELD_OFFSETS, String(fieldKey).trim())
      ? String(fieldKey).trim()
      : "salary";
    if (effMonthKey && ymLookups.Salaries?.baseYmToCol?.has(effMonthKey)) {
      const baseCol = ymLookups.Salaries.baseYmToCol.get(effMonthKey);
      effColIdx = baseCol + SAL_FIELD_OFFSETS[effSubKey];
    }
    const isInWindowCol = Number.isInteger(effColIdx) && effColIdx >= 0;
    const isOutOfWindowMonth = !isInWindowCol && /^\d{4}-\d{2}$/.test(effMonthKey);
    if (!isInWindowCol && !isOutOfWindowMonth) return { handled: false };

    let existing = null;
    if (employeeUuid && UUID_REGEX.test(String(employeeUuid))) {
      const { data, error } = await supabase
        .from("pulse_employees")
        .select("*")
        .eq("client_id", sbCtx.clientId)
        .eq("id", employeeUuid)
        .maybeSingle();
      if (error) throw new Error(`Failed loading Salaries employee ${employeeUuid}: ${error.message}`);
      existing = data;
    }
    if (!existing && lineKey) {
      const { data: candidates } = await supabase
        .from("pulse_employees")
        .select("*")
        .eq("client_id", sbCtx.clientId);
      const lk = String(lineKey).trim().toLowerCase();
      existing = (candidates || []).find((c) => {
        const n = String(c.employee_name || c.name || "").trim().toLowerCase();
        return n === lk || n.replace(/[^a-z0-9]+/g, "_") === lk;
      }) || null;
    }
    if (!existing) {
      if (rowNum < 4 || rowNum > 53) return { handled: false };
      const { data, error } = await supabase
        .from("pulse_employees")
        .select("*")
        .eq("client_id", sbCtx.clientId)
        .eq("sheet_row_num", rowNum)
        .maybeSingle();
      if (error) throw new Error(`Failed loading Salaries row ${rowNum}: ${error.message}`);
      existing = data;
    }
    if (!existing?.id) return { handled: false };

    const { customFormulas, cellNotes } = hydrateEntityFormulasAndNotes_(existing, {
      entityType: "employee",
      ymLookup: ymLookups.Salaries,
    });
    if (isInWindowCol) {
      if (cleanNote) cellNotes[String(effColIdx)] = cleanNote;
      else delete cellNotes[String(effColIdx)];
    }

    const split = splitEntityFormulasAndNotes({
      entityType: "employee",
      record: {
        custom_formulas: customFormulas,
        cell_notes: cellNotes,
        field_formulas: existing.field_formulas,
        field_notes: existing.field_notes,
      },
      tabName: "Salaries",
      colToYm: ymLookups.Salaries.colToKey,
    });
    const nextFieldNotes = { ...(split.fieldNotes || {}) };
    if (isOutOfWindowMonth) {
      const semNoteKey = `ym:${effMonthKey}:${effSubKey}`;
      if (cleanNote) nextFieldNotes[semNoteKey] = cleanNote;
      else delete nextFieldNotes[semNoteKey];
    }

    const { error: updErr } = await supabase
      .from("pulse_employees")
      .update({ cell_notes: cellNotes, custom_formulas: customFormulas, field_formulas: split.fieldFormulas, field_notes: nextFieldNotes })
      .eq("id", existing.id)
      .eq("client_id", sbCtx.clientId);
    if (updErr) throw new Error(`Failed updating Salaries note: ${updErr.message}`);

    await commitDirectRelationalProjectionToEngine_(sbCtx, ["Salaries"], {
      notesChangedTabs: ["Salaries"],
      allowClearAllNotesTabs: !cleanNote ? ["Salaries"] : [],
      deferBackgroundRecompute: true,
      deferComparisonRecompute: true,
    });
    return { handled: true, success: true, cleanNote, clientName: sbCtx.clientName, masterSheetId: sbCtx.masterSheetId };
  }

  if (targetTab === "NBtoFind") {
    const ymLookups = await loadClientYmLookups_(sbCtx, supabase);
    const NBTF_FIELD_TO_ROW = {
      manual_revenue_targets: 3,
      confirmed_pct_target: 3,
      manual_direct_costs: 5,
      weighted_pipeline_pct_target: 5,
      total_income_targets: 10,
      use_nb_flags: 25,
    };
    const effRowNum = (fieldKey && NBTF_FIELD_TO_ROW[String(fieldKey).trim()])
      ? NBTF_FIELD_TO_ROW[String(fieldKey).trim()]
      : rowNum;
    let effColIdx = parseInt(colIdx, 10);
    if (effMonthKey && ymLookups?.NBtoFind?.ymToCol?.has(effMonthKey)) {
      effColIdx = ymLookups.NBtoFind.ymToCol.get(effMonthKey);
    }
    const isInWindowCol = Number.isInteger(effColIdx) && effColIdx >= 0;
    const isOutOfWindowMonth = !isInWindowCol && /^\d{4}-\d{2}$/.test(effMonthKey);
    const NBTF_ROW_TO_SEM_PREFIX = {
      3: "manual_revenue_targets_ym",
      5: "manual_direct_costs_ym",
      10: "total_income_targets_ym",
      25: "use_nb_flags_ym",
    };
    const semOutPrefix = NBTF_ROW_TO_SEM_PREFIX[Number(effRowNum)];
    if (!isInWindowCol && (!isOutOfWindowMonth || !semOutPrefix)) return { handled: false };

    let { data: nbRec, error } = await supabase
      .from("pulse_nb_to_find")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .maybeSingle();
    if (error) throw new Error(`Failed loading NBtoFind record: ${error.message}`);
    if (!nbRec?.id) {
      nbRec = await ensureNbToFindRowDirect_(supabase, sbCtx);
    }

    const { customFormulas, cellNotes } = hydrateEntityFormulasAndNotes_(nbRec, {
      entityType: "nb_to_find",
      ymLookup: ymLookups.NBtoFind,
    });
    if (isInWindowCol) {
      const noteKey = `${effRowNum - 1}:${effColIdx}`;
      if (cleanNote) cellNotes[noteKey] = cleanNote;
      else delete cellNotes[noteKey];
    }

    const split = splitEntityFormulasAndNotes({
      entityType: "nb_to_find",
      record: {
        custom_formulas: customFormulas,
        cell_notes: cellNotes,
        field_formulas: nbRec.field_formulas,
        field_notes: nbRec.field_notes,
      },
      tabName: "NBtoFind",
      colToYm: ymLookups.NBtoFind.colToYm,
    });
    const nextFieldNotes = { ...(split.fieldNotes || {}) };
    if (isOutOfWindowMonth && semOutPrefix) {
      const semNoteKey = `${semOutPrefix}:${effMonthKey}`;
      if (cleanNote) nextFieldNotes[semNoteKey] = cleanNote;
      else delete nextFieldNotes[semNoteKey];
    }

    const { error: updErr } = await supabase
      .from("pulse_nb_to_find")
      .update({ cell_notes: cellNotes, custom_formulas: customFormulas, field_formulas: split.fieldFormulas, field_notes: nextFieldNotes })
      .eq("id", nbRec.id)
      .eq("client_id", sbCtx.clientId);
    if (updErr) throw new Error(`Failed updating NBtoFind note: ${updErr.message}`);

    await commitDirectRelationalProjectionToEngine_(sbCtx, ["NBtoFind"], {
      notesChangedTabs: ["NBtoFind"],
      allowClearAllNotesTabs: !cleanNote ? ["NBtoFind"] : [],
      deferBackgroundRecompute: true,
      deferComparisonRecompute: true,
    });
    return { handled: true, success: true, cleanNote, clientName: sbCtx.clientName, masterSheetId: sbCtx.masterSheetId };
  }

  if (isJobTab) {
    const tabType = targetTab === "Pipeline" ? "pipeline" : "confirmed";
    const jobCols = "id, client_id, tab_type, sheet_row_num, sheet_child_row_count, cell_notes, custom_formulas, field_notes";
    const invCols = "id, client_id, job_id, row_offset, slot_index, cell_notes, custom_formulas, field_notes";
    const expCols = "id, client_id, job_id, row_offset, slot_index, cell_notes, custom_formulas, field_notes";
    let job = null;
    let rowOffset = 0;
    let invRowDirect = null;
    let expRowDirect = null;

    if (invoiceUuid) {
      const { data: invByUuid } = await supabase
        .from("pulse_job_invoices")
        .select(invCols)
        .eq("client_id", sbCtx.clientId)
        .eq("id", invoiceUuid)
        .maybeSingle();
      if (invByUuid?.id) {
        invRowDirect = invByUuid;
        rowOffset = Math.max(0, Number(invByUuid.row_offset) || 0);
        if (invByUuid.job_id) {
          const { data: parentJob } = await supabase
            .from("pulse_jobs")
            .select(jobCols)
            .eq("client_id", sbCtx.clientId)
            .eq("id", invByUuid.job_id)
            .maybeSingle();
          if (parentJob?.id) job = parentJob;
        }
      }
    } else if (expenseUuid) {
      const { data: expByUuid } = await supabase
        .from("pulse_job_expenses")
        .select(expCols)
        .eq("client_id", sbCtx.clientId)
        .eq("id", expenseUuid)
        .maybeSingle();
      if (expByUuid?.id) {
        expRowDirect = expByUuid;
        rowOffset = Math.max(0, Number(expByUuid.row_offset) || 0);
        if (expByUuid.job_id) {
          const { data: parentJob } = await supabase
            .from("pulse_jobs")
            .select(jobCols)
            .eq("client_id", sbCtx.clientId)
            .eq("id", expByUuid.job_id)
            .maybeSingle();
          if (parentJob?.id) job = parentJob;
        }
      }
    }

    if (!job?.id && jobUuid) {
      const { data: jByUuid } = await supabase
        .from("pulse_jobs")
        .select(jobCols)
        .eq("client_id", sbCtx.clientId)
        .eq("id", jobUuid)
        .maybeSingle();
      if (jByUuid?.id) {
        job = jByUuid;
        const jobSheetRow = toPositiveRowNum(jByUuid.sheet_row_num);
        if (jobSheetRow !== null && Number.isInteger(rowNum)) {
          rowOffset = Math.max(0, rowNum - jobSheetRow);
        }
      }
    }

    // Resolve via Phase 8 bridge layout pins when UUIDs were not supplied
    let pinRows = [];
    if (!job?.id) {
      const { data: fetchedPins } = await supabase
        .from("pulse_sheet_bridge_layout_map")
        .select("entity_type, entity_id, sheet_row_num, row_offset, slot_index")
        .eq("client_id", sbCtx.clientId)
        .eq("tab_name", targetTab)
        .eq("sheet_row_num", rowNum)
        .order("slot_index", { ascending: true, nullsFirst: true });
      pinRows = fetchedPins || [];

      const jobPin = pinRows.find((p) => p.entity_type === "job");
      if (jobPin?.entity_id) {
        const { data: jRec, error: jPinErr } = await supabase
          .from("pulse_jobs")
          .select(jobCols)
          .eq("client_id", sbCtx.clientId)
          .eq("id", jobPin.entity_id)
          .maybeSingle();
        if (jPinErr) throw new Error(`Failed loading pinned ${targetTab} job for note: ${jPinErr.message}`);
        job = jRec || null;
        rowOffset = Math.max(0, Number(jobPin.row_offset) || 0);
      }
    }

    if (!job?.id) {
      const { data: candidates, error: jErr } = await supabase
        .from("pulse_jobs")
        .select(jobCols)
        .eq("client_id", sbCtx.clientId)
        .eq("tab_type", tabType)
        .lte("sheet_row_num", rowNum)
        .order("sheet_row_num", { ascending: false })
        .limit(1);
      if (jErr) throw new Error(`Failed loading ${targetTab} job for note: ${jErr.message}`);
      const cand = candidates?.[0];
      if (!cand?.id || rowNum > Number(cand.sheet_row_num) + Math.max(0, Number(cand.sheet_child_row_count) || 0)) {
        return { handled: false };
      }
      job = cand;
      rowOffset = rowNum - Number(job.sheet_row_num);
    }

    const invSlotEnd = targetTab === "Confirmed" ? 61 : 59;

    if (invRowDirect?.id || (colIdx >= 41 && colIdx <= invSlotEnd)) {
      const slotIdx = invRowDirect ? Number(invRowDirect.slot_index) : (colIdx < 48 ? 0 : colIdx < 55 ? 1 : 2);
      const startC = slotIdx === 0 ? 41 : slotIdx === 1 ? 48 : 55;
      const resolvedFieldIdx =
        fieldIdx !== null && fieldIdx !== undefined && Number.isInteger(Number(fieldIdx))
          ? Number(fieldIdx)
          : Math.max(0, colIdx - startC);
      const invPin = pinRows.find((p) => p.entity_type === "job_invoice" && Number(p.slot_index) === slotIdx);
      let invRow = invRowDirect;
      if (!invRow?.id && invPin?.entity_id) {
        const { data: byPin } = await supabase
          .from("pulse_job_invoices")
          .select(invCols)
          .eq("client_id", sbCtx.clientId)
          .eq("id", invPin.entity_id)
          .maybeSingle();
        invRow = byPin || null;
      }
      if (!invRow?.id) {
        const { data: bySlot } = await supabase
          .from("pulse_job_invoices")
          .select(invCols)
          .eq("client_id", sbCtx.clientId)
          .eq("job_id", job.id)
          .eq("row_offset", rowOffset)
          .eq("slot_index", slotIdx)
          .maybeSingle();
        invRow = bySlot || null;
      }
      if (!invRow?.id) {
        if (!cleanNote) {
          return { handled: true, success: true, cleanNote: "", clientName: sbCtx.clientName, masterSheetId: sbCtx.masterSheetId };
        }
        return { handled: false };
      }
      const notesMap = invRow.cell_notes && typeof invRow.cell_notes === "object" ? { ...invRow.cell_notes } : {};
      if (cleanNote) notesMap[String(resolvedFieldIdx)] = cleanNote;
      else delete notesMap[String(resolvedFieldIdx)];
      const sp = splitEntityFormulasAndNotes({
        entityType: "job_invoice",
        record: { ...invRow, cell_notes: notesMap },
        tabName: targetTab,
      });
      const { error: invNoteUpdErr } = await supabase
        .from("pulse_job_invoices")
        .update({ cell_notes: notesMap, field_notes: sp.fieldNotes })
        .eq("id", invRow.id)
        .eq("client_id", sbCtx.clientId);
      if (invNoteUpdErr) throw new Error(`Failed updating invoice note (${invRow.id}): ${invNoteUpdErr.message}`);
    } else if (expRowDirect?.id || (colIdx >= 75 && colIdx <= 95)) {
      const slotIdx = expRowDirect ? Number(expRowDirect.slot_index) : (colIdx < 82 ? 0 : colIdx < 89 ? 1 : 2);
      const startC = slotIdx === 0 ? 75 : slotIdx === 1 ? 82 : 89;
      const resolvedFieldIdx =
        fieldIdx !== null && fieldIdx !== undefined && Number.isInteger(Number(fieldIdx))
          ? Number(fieldIdx)
          : Math.max(0, colIdx - startC);
      const expPin = pinRows.find((p) => p.entity_type === "job_expense" && Number(p.slot_index) === slotIdx);
      let expRow = expRowDirect;
      if (!expRow?.id && expPin?.entity_id) {
        const { data: byPin } = await supabase
          .from("pulse_job_expenses")
          .select(expCols)
          .eq("client_id", sbCtx.clientId)
          .eq("id", expPin.entity_id)
          .maybeSingle();
        expRow = byPin || null;
      }
      if (!expRow?.id) {
        const { data: bySlot } = await supabase
          .from("pulse_job_expenses")
          .select(expCols)
          .eq("client_id", sbCtx.clientId)
          .eq("job_id", job.id)
          .eq("row_offset", rowOffset)
          .eq("slot_index", slotIdx)
          .maybeSingle();
        expRow = bySlot || null;
      }
      if (!expRow?.id) {
        if (!cleanNote) {
          return { handled: true, success: true, cleanNote: "", clientName: sbCtx.clientName, masterSheetId: sbCtx.masterSheetId };
        }
        return { handled: false };
      }
      const notesMap = expRow.cell_notes && typeof expRow.cell_notes === "object" ? { ...expRow.cell_notes } : {};
      if (cleanNote) notesMap[String(resolvedFieldIdx)] = cleanNote;
      else delete notesMap[String(resolvedFieldIdx)];
      const sp = splitEntityFormulasAndNotes({
        entityType: "job_expense",
        record: { ...expRow, cell_notes: notesMap },
        tabName: targetTab,
      });
      const { error: expNoteUpdErr } = await supabase
        .from("pulse_job_expenses")
        .update({ cell_notes: notesMap, field_notes: sp.fieldNotes })
        .eq("id", expRow.id)
        .eq("client_id", sbCtx.clientId);
      if (expNoteUpdErr) throw new Error(`Failed updating expense note (${expRow.id}): ${expNoteUpdErr.message}`);
    } else if (rowOffset >= 0) {
      const notesMap = job.cell_notes && typeof job.cell_notes === "object" ? { ...job.cell_notes } : {};
      if (cleanNote) notesMap[`${rowOffset}:${colIdx}`] = cleanNote;
      else {
        delete notesMap[`${rowOffset}:${colIdx}`];
        if (rowOffset === 0) delete notesMap[String(colIdx)];
      }
      const sp = splitEntityFormulasAndNotes({
        entityType: "job",
        record: { ...job, cell_notes: notesMap },
        tabName: targetTab,
      });
      const { error: jobNoteUpdErr } = await supabase
        .from("pulse_jobs")
        .update({ cell_notes: notesMap, field_notes: sp.fieldNotes })
        .eq("id", job.id)
        .eq("client_id", sbCtx.clientId);
      if (jobNoteUpdErr) throw new Error(`Failed updating job note (${job.id}): ${jobNoteUpdErr.message}`);
    } else {
      return { handled: false };
    }

    await syncJobBridgeLayoutAfterDirectWrite(supabase, sbCtx, { tabName: targetTab, jobId: job.id, repackSlots: false });
    await commitDirectRelationalProjectionToEngine_(sbCtx, [targetTab], {
      notesChangedTabs: [targetTab],
      allowClearAllNotesTabs: !cleanNote ? [targetTab] : [],
      deferBackgroundRecompute: true,
      deferComparisonRecompute: true,
    });
    return { handled: true, success: true, cleanNote, clientName: sbCtx.clientName, masterSheetId: sbCtx.masterSheetId };
  }

  if (targetTab === "Cash") {
    const [bpWrap, adjRows] = await Promise.all([
      isPureEntityNote
        ? Promise.resolve({ data: null })
        : getLiveClientTabGrid_(sbCtx, "Cash", { valuesOnly: false, includeNotes: true }).catch(() => ({ data: null })),
      fetchAllClientRowsPaged_(() =>
        supabase
          .from("pulse_cash_adjustments")
          .select("*")
          .eq("client_id", sbCtx.clientId)
          .order("id", { ascending: true })
      ),
    ]);
    const cashBp = bpWrap?.data || null;
    let effRowNum = rowKey ? resolveCashRowKeyToNum(rowKey) : NaN;
    let effColIdx = parseInt(colIdx, 10);
    if ((!Number.isInteger(effRowNum) && lineKey) || effMonthKey) {
      const cashLookups = await resolvePureCashTargetLookups_(supabase, sbCtx, adjRows);
      if (!Number.isInteger(effRowNum) && lineKey) {
        const lk = String(lineKey).trim().toLowerCase();
        effRowNum = cashLookups.lineToRow.get(lk) ?? cashLookups.lineToRow.get(lk.replace(/[^a-z0-9]+/g, "_")) ?? NaN;
      }
      if (effMonthKey && cashLookups.byMonthKey.has(effMonthKey)) {
        effColIdx = cashLookups.byMonthKey.get(effMonthKey);
      }
    }
    if (!Number.isInteger(effRowNum)) effRowNum = parseInt(rowNum, 10);
    const isOutOfWinCashYm = Boolean(effMonthKey && /^\d{4}-\d{2}$/.test(effMonthKey) && (!Number.isInteger(effColIdx) || effColIdx < 1 || effColIdx > 36));
    if (effRowNum < 2 || effRowNum > 80 || !Number.isInteger(effRowNum) || (!isOutOfWinCashYm && (!Number.isInteger(effColIdx) || effColIdx < 1 || effColIdx > 36))) {
      return { handled: false };
    }
    const { getOrInitAdj, flush } = await createCashAdjustmentBatchWriter_({
      supabase,
      sbCtx,
      existingRows: adjRows || [],
      cashValuesGrid: Array.isArray(cashBp?.values_grid) ? cashBp.values_grid : [],
    });
    const rec = getOrInitAdj(effRowNum, isOutOfWinCashYm ? null : effColIdx, isOutOfWinCashYm ? effMonthKey : "");
    rec.cell_note = cleanNote;
    await flush();

    await commitDirectRelationalProjectionToEngine_(sbCtx, ["Cash"], {
      notesChangedTabs: ["Cash"],
      allowClearAllNotesTabs: !cleanNote ? ["Cash"] : [],
      deferBackgroundRecompute: true,
      deferComparisonRecompute: true,
    });
    return { handled: true, success: true, cleanNote, clientName: sbCtx.clientName, masterSheetId: sbCtx.masterSheetId };
  }

  return { handled: false };
}

/**
 * Direct SQL handler for `eomTools.handleEomAddZeroBudgetCategory`.
 */
export async function addZeroBudgetCategoriesDirect({
  clientSheetId,
  clientName = "",
  categories = [],
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "inputs")) return { handled: false };

  const supabase = getSupabaseAdmin();
  const [ymLookups, { data: rows150, error: qErr }, { data: nbRow }] = await Promise.all([
    loadClientYmLookups_(sbCtx, supabase),
    fetchAllPagedRows((from, to) =>
      supabase
        .from("pulse_budget_items")
        .select("*")
        .eq("client_id", sbCtx.clientId)
        .or("and(sheet_row_num.gte.150,sheet_row_num.lte.250),and(section.eq.expense,sheet_row_num.is.null)")
        .order("sheet_row_num", { ascending: true })
        .order("id", { ascending: true })
        .range(from, to)
    ),
    supabase
      .from("pulse_nb_to_find")
      .select("budget_rollups")
      .eq("client_id", sbCtx.clientId)
      .maybeSingle(),
  ]);
  if (qErr) throw new Error(`Failed loading Budget category rows: ${qErr.message}`);

  const perFy = isBudgetPerFyEnabled(rows150 || [], nbRow?.budget_rollups);
  const fyStartYms = [
    String(ymLookups?.Budget?.colToYm?.get(6) || "").trim(),
    String(ymLookups?.Budget?.colToYm?.get(21) || "").trim(),
    String(ymLookups?.Budget?.colToYm?.get(36) || "").trim(),
  ];
  const populatedFyYms = perFy
    ? [...new Set((rows150 || []).map((r) => String(r?.fy_start_ym || "").trim()).filter((ym) => fyStartYms.includes(ym)))]
    : [];
  const targetFyList = perFy
    ? (populatedFyYms.length > 0 ? populatedFyYms : [fyStartYms[0]].filter(Boolean))
    : [null];

  const addedRowsInfo = [];
  for (const targetFyYm of targetFyList) {
    const scopedRows = perFy
      ? (rows150 || []).filter((r) => String(r?.fy_start_ym || "").trim() === targetFyYm)
      : rows150 || [];
    const fyIdx = targetFyYm ? fyStartYms.indexOf(targetFyYm) : -1;
    const fyColStart = fyIdx === 1 ? 21 : fyIdx === 2 ? 36 : 6;
    const allowedColsSet = perFy
      ? new Set(Array.from({ length: 12 }, (_, m) => fyColStart + m))
      : null;
    const { error: planErr, ops, addedRowsInfo: fyAddedInfo } = planZeroBudgetCategoryWrites_({
      existingRows: scopedRows,
      categories,
      ymToCol: ymLookups.Budget.ymToCol,
    });
    if (planErr) {
      return { handled: true, statusCode: 400, error: planErr };
    }
    if (!targetFyYm || fyIdx === 0) addedRowsInfo.push(...fyAddedInfo);

    for (const op of ops) {
      const fillCols = allowedColsSet ? (op.fillCols || []).filter((c) => allowedColsSet.has(c)) : op.fillCols;
      if (op.mode === "insert") {
        const monthlyValues = {};
        for (const cIdx of fillCols) monthlyValues[String(cIdx)] = 0;
        const rawScalars = { "4": 0 };
        const customFormulas = {};
        const r0Bud = op.sheetRow !== null && op.sheetRow !== undefined ? op.sheetRow - 1 : 149;
        applyNormalizedCellWrite_(
          rawScalars,
          customFormulas,
          "0",
          "Budget",
          r0Bud,
          0,
          formatTextForSheetUserEntered(sanitizeFormulaInput(op.category)),
          { preserveFormulaEscape: true }
        );
        delete customFormulas["0"];
        delete customFormulas["fg:0"];
        const cleanCategoryName = stripSheetTextEscape(String(rawScalars["0"] ?? op.category ?? "")).trim();
        const split = splitEntityFormulasAndNotes({
          entityType: "budget_item",
          record: { custom_formulas: customFormulas, cell_notes: {} },
          tabName: "Budget",
          colToYm: ymLookups.Budget.colToYm,
        });
        const { error: insErr } = await supabase.from("pulse_budget_items").insert({
          client_id: sbCtx.clientId,
          client_name: sbCtx.clientName,
          section: "expense",
          sort_order: op.sortOrder ?? op.sheetRow ?? 251,
          sheet_row_num: op.sheetRow ?? null,
          ...(targetFyYm ? { fy_start_ym: targetFyYm } : {}),
          name: cleanCategoryName,
          equiv_salary: 0,
          start_date: "",
          end_date: "",
          delivery_pct: 0,
          making_up_cos_pct: 0,
          monthly_values: monthlyValues,
          monthly_ym_values: convertColMapToYmMap(monthlyValues, ymLookups.Budget.colToYm),
          fy_totals: {},
          raw_scalars: rawScalars,
          custom_formulas: customFormulas,
          cell_notes: {},
          field_formulas: split.fieldFormulas,
          field_notes: split.fieldNotes,
        });
        if (insErr) throw new Error(`Failed inserting Budget £0 category row ${op.sheetRow}: ${insErr.message}`);
      } else if (fillCols.length > 0 && op.existingRow?.id) {
        const monthlyValues = resolveSemanticMonthlyColMap_(
          op.existingRow,
          "monthly_ym_values",
          "monthly_values",
          ymLookups.Budget.ymToCol
        );
        const { customFormulas, cellNotes } = hydrateEntityFormulasAndNotes_(op.existingRow, {
          entityType: "budget_item",
          ymLookup: ymLookups.Budget,
        });
        for (const cIdx of fillCols) {
          monthlyValues[String(cIdx)] = 0;
          delete customFormulas[String(cIdx)];
        }
        const splitExisting = splitEntityFormulasAndNotes({
          entityType: "budget_item",
          record: {
            custom_formulas: customFormulas,
            cell_notes: cellNotes,
            field_formulas: op.existingRow.field_formulas,
            field_notes: op.existingRow.field_notes,
          },
          tabName: "Budget",
          colToYm: ymLookups.Budget.colToYm,
        });
        const { error: updErr } = await supabase
          .from("pulse_budget_items")
          .update({
            monthly_values: monthlyValues,
            monthly_ym_values: mergePreservedOutOfWindowYmMap_(
              op.existingRow.monthly_ym_values,
              convertColMapToYmMap(monthlyValues, ymLookups.Budget.colToYm),
              ymLookups.Budget.ymToCol
            ),
            custom_formulas: customFormulas,
            field_formulas: splitExisting.fieldFormulas,
          })
          .eq("id", op.existingRow.id)
          .eq("client_id", sbCtx.clientId);
        if (updErr) throw new Error(`Failed filling £0 months for Budget row ${op.sheetRow}: ${updErr.message}`);
      }
    }
  }

  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Budget"], { deferComparisonRecompute: true });
  return {
    handled: true,
    success: true,
    addedRowsInfo,
    clientName: sbCtx.clientName,
    masterSheetId: sbCtx.masterSheetId,
  };
}

/**
 * Direct SQL handler for all 5 Client-Sheet Cash writers in `cashflowReconService.js`.
 */
export async function saveCashflowReconCellsDirect({
  clientSheetId,
  clientName = "",
  updates = [],
  notes = [],
  bgChanges = [],
  isAdmin = true,
  cashTabSheetId = 0,
  skipComposableSync = false,
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "inputs")) return { handled: false };

  const supabase = getSupabaseAdmin();
  const isPureEntityRecon = resolveStage2WriteMode_(sbCtx) === "pure_entity";
  const { sanitizeCashAdjustmentInput, isAllowedNonAdminReconFormula_ } = await import("./cashflowReconService.js");
  const [bpWrap, adjRows] = await Promise.all([
    isPureEntityRecon
      ? Promise.resolve({ data: null })
      : getLiveClientTabGrid_(sbCtx, "Cash", { valuesOnly: false, includeNotes: true }).catch(() => ({ data: null })),
    fetchAllClientRowsPaged_(() =>
      supabase
        .from("pulse_cash_adjustments")
        .select("*")
        .eq("client_id", sbCtx.clientId)
        .order("id", { ascending: true })
    ),
  ]);
  const bp = bpWrap?.data || null;

  const cashValuesGrid = Array.isArray(bp?.values_grid) ? bp.values_grid.map((r) => (Array.isArray(r) ? [...r] : [])) : [];
  const cashFormulasGrid = Array.isArray(bp?.formulas_grid)
    ? bp.formulas_grid.map((r) => (Array.isArray(r) ? [...r] : []))
    : cashValuesGrid.map((r) => [...r]);
  const headerRow = Array.isArray(cashValuesGrid[0]) ? cashValuesGrid[0] : [];

  const cashLookups = await resolvePureCashTargetLookups_(supabase, sbCtx, adjRows);
  const resolveReconTarget = (item) => {
    let rowNum = resolveCashRowKeyToNum(item?.rowKey);
    if (!Number.isInteger(rowNum)) {
      const ik = String(item?.itemKey || item?.lineKey || "").trim().toLowerCase();
      const sec = String(item?.sectionKey || item?.section || "").trim().toLowerCase();
      if (ik) {
        rowNum =
          (sec && cashLookups.lineToRow.get(`${sec}::${ik}`)) ??
          (sec && cashLookups.lineToRow.get(`${sec}::${ik.replace(/[^a-z0-9]+/g, "_")}`)) ??
          cashLookups.lineToRow.get(ik) ??
          cashLookups.lineToRow.get(ik.replace(/[^a-z0-9]+/g, "_")) ??
          NaN;
      }
    }
    if (!Number.isInteger(rowNum)) rowNum = parseInt(item?.rowNum ?? item?.sheetRow, 10);

    let colIdx = NaN;
    const ym = String(item?.periodYm || item?.monthKey || "").trim();
    if (ym && cashLookups.byMonthKey.has(ym)) {
      colIdx = cashLookups.byMonthKey.get(ym);
    } else if (item?.colIdx !== undefined && item?.colIdx !== "") {
      colIdx = parseInt(item.colIdx, 10);
    } else if (item?.colLetter) {
      colIdx = colLetterToNum(String(item.colLetter).trim().toUpperCase()) - 1;
    }
    return { rowNum, colIdx };
  };

  const { getOrInitAdj, flush, compileCashSemanticFormula, cashSemanticReady, cashManagedColsReady } = await createCashAdjustmentBatchWriter_({
    supabase,
    sbCtx,
    existingRows: adjRows || [],
    cashValuesGrid,
  });

  const resolvedUpdateCoords = [];
  const reconSyncQueue = [];
  const preReconSnapshotMonths = new Set();
  for (const u of updates || []) {
    const { rowNum, colIdx } = resolveReconTarget(u);
    if (!Number.isInteger(rowNum) || rowNum < 1 || rowNum > 80 || !Number.isInteger(colIdx) || colIdx < 1 || colIdx > 50) continue;
    resolvedUpdateCoords.push({ rowNum, colIdx });

    const cleanValRaw = typeof u.value === "string" ? u.value.trim().replace(/^['’]=/, "=") : u.value;
    let safeValue = sanitizeCashAdjustmentInput(cleanValRaw ?? "");
    if (!isAdmin && typeof safeValue === "string" && safeValue.startsWith("=")) {
      if (/^=[0-9+\-*/().\s]+$/.test(safeValue)) {
        const ev = evaluateSafeArithmetic(safeValue);
        const res = typeof ev === "number" && Number.isFinite(ev) ? Math.round(ev * 100) / 100 : null;
        safeValue = res !== null ? res : sanitizeFormulaInput(safeValue.replace(/^=+/, ""));
      } else if (!isAllowedNonAdminReconFormula_(safeValue)) {
        safeValue = sanitizeFormulaInput(safeValue.replace(/^=+/, ""));
      }
    }

    const rec = getOrInitAdj(rowNum, colIdx);
    const tmpValObj = {};
    const tmpFormObj = {};
    const norm = applyNormalizedCellWrite_(tmpValObj, tmpFormObj, "v", "Cash", rowNum - 1, colIdx, safeValue, { preserveFormulaEscape: true });
    if (norm.formula) {
      delete rec._preserveTombstone;
      rec.formula = norm.formula;
      if (cashSemanticReady) {
        rec.semantic_formula = compileCashSemanticFormula(norm.formula, rowNum, colIdx);
      }
      const ev = evaluateSafeArithmetic(norm.formula);
      if (typeof ev === "number" && Number.isFinite(ev)) {
        const rounded = Math.round(ev * 100) / 100;
        rec.numeric_value = rounded;
        rec.raw_value = rounded;
      } else {
        rec.numeric_value = null;
        rec.raw_value = "";
      }
    } else {
      rec.formula = "";
      if (cashSemanticReady) {
        rec.semantic_formula = "";
      }
      const CASH_USER_ADJ_ROWS = new Set([7, 9, 11, 13, 15, 17, 20, 22, 25, 27, 29, 30, 36]);
      const isClearedCoreRow = norm.value === "" && !CASH_USER_ADJ_ROWS.has(rowNum);
      if (isClearedCoreRow) rec._preserveTombstone = true;
      else delete rec._preserveTombstone;
      rec.raw_value = norm.value === "" ? (isClearedCoreRow ? "" : null) : norm.value;
      rec.numeric_value = norm.value === "" ? null : parseNullableNumeric_(norm.value);
    }
    if (cashManagedColsReady && (rowNum === 20 || rowNum === 22)) {
      rec.managed_by_tax_bills = false;
      rec.managed_tax_bill_ids = [];
    }
    const targetPeriodYm = String(rec?.period_ym || "").trim();
    const isReconPinWrite = Boolean(
      u?.formulaSpec?.kind === "single_recon" ||
        u?.formulaSpec?.kind === "transfer_recon" ||
        (rec.formula && /^=\s*-?\d+(?:\.\d+)?\s*-\s*(?:\$?[A-Z]{1,2}\$?\d+|SUM\(|\()/i.test(rec.formula)) ||
        (rowNum === 36 && rec.numeric_value !== null)
    );
    if (isReconPinWrite && /^\d{4}-\d{2}$/.test(targetPeriodYm)) {
      preReconSnapshotMonths.add(targetPeriodYm);
    }
    reconSyncQueue.push({
      rowNum,
      colIdx,
      periodYm: targetPeriodYm,
      rawFormula: rec.formula || "",
      compiledSemanticFormula: cashSemanticReady ? (rec.semantic_formula || "") : "",
      numericValue: rec.numeric_value,
      formulaSpec: u?.formulaSpec || null,
      note: undefined,
      isNoteOnly: false,
    });
  }

  for (const n of notes || []) {
    const { rowNum, colIdx } = resolveReconTarget(n);
    if (!Number.isInteger(rowNum) || rowNum < 1 || rowNum > 80 || !Number.isInteger(colIdx) || colIdx < 1 || colIdx > 50) continue;
    const rec = getOrInitAdj(rowNum, colIdx);
    const cleanNoteStr = String(n?.note ?? "");
    rec.cell_note = cleanNoteStr;
    const existingSync = reconSyncQueue.find((q) => q.rowNum === rowNum && q.colIdx === colIdx);
    if (existingSync) {
      existingSync.note = cleanNoteStr;
    } else {
      reconSyncQueue.push({
        rowNum,
        colIdx,
        periodYm: String(rec?.period_ym || "").trim(),
        rawFormula: "",
        numericValue: undefined,
        formulaSpec: null,
        note: cleanNoteStr,
        isNoteOnly: true,
      });
    }
  }

  // Capture immutable pre_recon snapshot right before first EoM recon pin / Row 36 actual close
  if (preReconSnapshotMonths.size > 0) {
    try {
      const { ensurePreReconCashflowSnapshot } = await import("./cashflowSnapshotsService.js");
      for (const ymSnap of preReconSnapshotMonths) {
        await ensurePreReconCashflowSnapshot({
          supabase,
          clientId: sbCtx.clientId,
          clientName: sbCtx.clientName,
          periodYm: ymSnap,
          capturedBy: "eom_recon",
        });
      }
    } catch (snapErr) {
      console.warn("[saveCashflowReconCellsDirect] Pre-recon snapshot warning:", snapErr?.message || snapErr);
    }
  }

  await flush();

  // Keep composable `pulse_cash_adjustment_items` in sync with direct recon writes
  if (!skipComposableSync && reconSyncQueue.length > 0) {
    try {
      const { syncDirectReconCellToComposable_ } = await import("./cashAdjustmentsService.js");
      for (const sq of reconSyncQueue) {
        if (!/^\d{4}-\d{2}$/.test(sq.periodYm)) continue;
        await syncDirectReconCellToComposable_({
          supabase,
          sbCtx,
          rowNum: sq.rowNum,
          periodYm: sq.periodYm,
          rawFormula: sq.rawFormula,
          compiledSemanticFormula: sq.compiledSemanticFormula || "",
          numericValue: sq.numericValue,
          cellNote: sq.note,
          formulaSpec: sq.formulaSpec,
          isNoteOnly: Boolean(sq.isNoteOnly),
          userEmail: "eom_recon",
        });
      }
    } catch (syncErr) {
      console.warn("[saveCashflowReconCellsDirect] Non-fatal composable sync warning:", syncErr?.message || syncErr);
    }
  }

  // Mark matching tax-bill instalments as paid when Recon reconciles Cash row 20 or 22
  const taxReconUpdates = resolvedUpdateCoords.filter((c) => c.rowNum === 20 || c.rowNum === 22);
  if (taxReconUpdates.length > 0) {
    try {
      const { markTaxBillInstallmentsPaidForReconMonth } = await import("./taxBillsService.js");
      for (const coord of taxReconUpdates) {
        const adjEntry = getOrInitAdj(coord.rowNum, coord.colIdx);
        const ym = String(adjEntry?.period_ym || "").trim();
        if (/^\d{4}-\d{2}$/.test(ym)) {
          await markTaxBillInstallmentsPaidForReconMonth(supabase, sbCtx.clientId, {
            taxType: coord.rowNum === 22 ? "vat" : "corp_tax",
            periodYm: ym,
          });
        }
      }
    } catch (taxErr) {
      console.warn("[saveCashflowReconCellsDirect] Tax bill instalment sync warning:", taxErr?.message || taxErr);
    }
  }

  const resolvedBgChanges = (bgChanges || []).map((ch) => {
    const { rowNum: rResolved, colIdx: cResolved } = resolveReconTarget(ch);
    return {
      ...ch,
      rowNum: Number.isInteger(rResolved) ? rResolved : ch?.rowNum,
      colIdx: Number.isInteger(cResolved) ? cResolved : ch?.colIdx,
    };
  });
  const structuralRequests = [];
  if (Array.isArray(resolvedBgChanges) && resolvedBgChanges.length > 0) {
    const { loadTenantFinancialTabMeta, patchTenantFinancialTabMeta } = await import("./stage6SchemaStatus.js");
    const finCfg = await loadTenantFinancialTabMeta(sbCtx, { supabase }).catch(() => ({ tab_meta: {} }));
    const prevMeta = finCfg?.tab_meta && typeof finCfg.tab_meta === "object" ? finCfg.tab_meta : {};
    const seedNotesGrid = {
      ...(prevMeta.Cash?.notes_grid && typeof prevMeta.Cash.notes_grid === "object" ? prevMeta.Cash.notes_grid : {}),
      ...(bp?.notes_grid && typeof bp.notes_grid === "object" ? bp.notes_grid : {}),
    };
    const nextNotesGrid = applyCashResolvedBgToNotesGrid_(seedNotesGrid, resolvedBgChanges);
    try {
      await patchTenantFinancialTabMeta(
        sbCtx,
        {
          tab_meta: {
            Cash: {
              ...(prevMeta.Cash && typeof prevMeta.Cash === "object" ? prevMeta.Cash : {}),
              notes_grid: nextNotesGrid,
              updated_at: new Date().toISOString(),
            },
          },
        },
        { supabase, clientName: sbCtx.clientName }
      );
      const { invalidateClientRelationalFinancialsCache } = await import("./relationalFinancialsService.js");
      invalidateClientRelationalFinancialsCache(sbCtx.clientName);
    } catch { }
    for (const ch of resolvedBgChanges) {
      const rNum = parseInt(ch?.rowNum, 10);
      const cIdx = parseInt(ch?.colIdx, 10);
      if (!Number.isInteger(rNum) || !Number.isInteger(cIdx) || !ch?.backgroundColor) continue;
      structuralRequests.push({
        repeatCell: {
          range: {
            sheetId: cashTabSheetId || 0,
            startRowIndex: rNum - 1,
            endRowIndex: rNum,
            startColumnIndex: cIdx,
            endColumnIndex: cIdx + 1,
          },
          cell: { userEnteredFormat: { backgroundColor: ch.backgroundColor } },
          fields: "userEnteredFormat.backgroundColor",
        },
      });
    }
  }

  const projRes = await commitDirectRelationalProjectionToEngine_(sbCtx, ["Cash"], {
    notesChangedTabs: (notes.length > 0 || bgChanges.length > 0) ? ["Cash"] : [],
    structuralRequests,
    sheetGidByTabName: cashTabSheetId ? { Cash: cashTabSheetId } : {},
    skipPrimaryRelationalInputsSync: true,
    deferComparisonRecompute: true,
  });

  let cashRec = projRes?.grids?.Cash || null;
  if (!cashRec) {
    if (!isPureEntityRecon) {
      cashRec = (await getLiveClientTabGrid_(sbCtx, "Cash", { includeNotes: true }))?.data || null;
    } else {
      const { loadRelationalFinancialGrids } = await import("./relationalFinancialViewHelper.js");
      const relFin = await loadRelationalFinancialGrids(sbCtx, ["Cash"], { includeFormulas: false }).catch(() => null);
      cashRec = relFin?.tabs?.Cash || null;
    }
  }
  const cashVals = cashRec?.values || cashRec?.values_grid;
  const cashNotes = cashRec?.notes || cashRec?.notes_grid || {};
  let firstFormattedValue = "";
  if (resolvedUpdateCoords.length > 0 && cashVals) {
    const u0 = resolvedUpdateCoords[0];
    const r0 = u0.rowNum - 1;
    const c0 = u0.colIdx;
    const rawVal = cashVals?.[r0]?.[c0];
    if (rawVal !== undefined && !(typeof rawVal === "string" && rawVal.trim().startsWith("="))) {
      firstFormattedValue = formatCellForDisplay("client", "Cash", r0, c0, rawVal, cashVals, cashNotes) || rawVal;
    }
  }
  if (!firstFormattedValue && updates.length > 0) {
    const rawCandidate = updates[0]?.value ?? "";
    if (typeof rawCandidate === "string" && rawCandidate.trim().startsWith("=")) {
      const ev = evaluateSafeArithmetic(rawCandidate);
      if (typeof ev === "number" && Number.isFinite(ev)) {
        const rounded = Math.round(ev * 100) / 100;
        const u0 = resolvedUpdateCoords[0];
        firstFormattedValue = (cashVals && u0)
          ? (formatCellForDisplay("client", "Cash", u0.rowNum - 1, u0.colIdx, rounded, cashVals, cashNotes) || String(rounded))
          : String(rounded);
      } else {
        firstFormattedValue = isAdmin ? rawCandidate : "";
      }
    } else {
      firstFormattedValue = rawCandidate;
    }
  }

  return {
    handled: true,
    success: true,
    formattedValue: firstFormattedValue,
    clientName: sbCtx.clientName,
    masterSheetId: sbCtx.masterSheetId,
  };
}

function isDateMatchLocal_(sheetHeader, aiDate) {
  if (!sheetHeader || !aiDate) return false;
  const s1 = String(sheetHeader).toLowerCase();
  const s2 = String(aiDate).toLowerCase();
  if (s1 === s2) return true;
  const months = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
  const m1 = months.find((m) => s1.includes(m));
  const m2 = months.find((m) => s2.includes(m));
  const y1 = s1.match(/\d{2,4}/);
  const y2 = s2.match(/\d{2,4}/);
  if (m1 && m2 && m1 === m2) {
    if (!y1 || !y2) return true;
    const year1 = y1[0].length === 2 ? "20" + y1[0] : y1[0];
    const year2 = y2[0].length === 2 ? "20" + y2[0] : y2[0];
    return year1 === year2;
  }
  return false;
}

/**
 * Direct SQL handler for `importTools.writePayrollDataToSheet_`.
 */
export async function importPayrollMonthDirect({
  clientSheetId,
  clientName = "",
  extractedData,
  targetMonthStr,
  allEmployeeNames = [],
  helpers = {},
  isAdmin = true,
  imageMeta = null,
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "inputs")) return { handled: false };

  /** @type {any} */
  const safeHelpers = helpers;
  const [{ parseHeaderMonthMeta_: salParseHeaderMeta, findForecastOnlyEmployeesInMonth_: salFindForecastOnly }, { monthStrToEomKey_: eomMonthToKey }] =
    await Promise.all([
      safeHelpers.parseHeaderMonthMeta_ && safeHelpers.findForecastOnlyEmployeesInMonth_
        ? Promise.resolve(safeHelpers)
        : import("./salariesService.js"),
      safeHelpers.monthStrToEomKey_ ? Promise.resolve(safeHelpers) : import("./eomTools.js"),
    ]);

  const normalizePayrollEmployee_ = safeHelpers.normalizePayrollEmployee_ || normalizePayrollEmployee;
  const isDateMatchJs_ = safeHelpers.isDateMatchJs_ || isDateMatchLocal_;
  const parseHeaderMonthMeta_ = safeHelpers.parseHeaderMonthMeta_ || salParseHeaderMeta;
  const findForecastOnlyEmployeesInMonth_ = safeHelpers.findForecastOnlyEmployeesInMonth_ || salFindForecastOnly;
  const monthStrToEomKey_ = safeHelpers.monthStrToEomKey_ || eomMonthToKey;

  const supabase = getSupabaseAdmin();
  const { projectRelationalTabsForBridge } = await import("./sheetBridge/sheetBridgeProjector.js");
  const [ymLookups, { data: empRows, error: empErr }, projectedTabsRaw] = await Promise.all([
    loadClientYmLookups_(sbCtx, supabase),
    supabase.from("pulse_employees").select("*").eq("client_id", sbCtx.clientId).order("sheet_row_num", { ascending: true }),
    projectRelationalTabsForBridge(sbCtx, ["Salaries", "Outgoings"], { valuesOnly: true, includeNotes: true }).catch(() => ({})),
  ]);
  if (empErr) throw new Error(`Failed loading employees: ${empErr.message}`);
  /** @type {Record<string, any>} */
  const projectedTabs = projectedTabsRaw || {};

  const salTop = Array.isArray(projectedTabs?.Salaries?.values_grid) ? projectedTabs.Salaries.values_grid : [];
  const outgoingsGrid = Array.isArray(projectedTabs?.Outgoings?.values_grid) ? projectedTabs.Outgoings.values_grid : [];
  const headers = salTop[0] || [];
  const targetMeta = parseHeaderMonthMeta_(targetMonthStr);

  let startColIdx0 = -1;
  for (let i = 11; i < headers.length; i += 7) {
    const hVal = headers[i];
    if (!hVal) continue;
    if (isDateMatchJs_(hVal, targetMonthStr)) {
      startColIdx0 = i;
      break;
    }
    if (targetMeta) {
      const hMeta = parseHeaderMonthMeta_(hVal);
      if (hMeta && hMeta.year === targetMeta.year && hMeta.monthIdx === targetMeta.monthIdx) {
        startColIdx0 = i;
        break;
      }
    }
  }
  if (startColIdx0 === -1) {
    return { handled: true, writeSuccess: false, error: `Could not find column for '${targetMonthStr}' in the Salaries header row.` };
  }
  const startColLetter = colIdxToLetter_(startColIdx0);
  const targetYm =
    ymLookups.Salaries?.baseColToYm?.get(startColIdx0) ||
    (targetMeta ? `${targetMeta.year}-${String(targetMeta.monthIdx + 1).padStart(2, "0")}` : monthStrToEomKey_(targetMonthStr));

  const empByRow = new Map();
  const empByName = new Map();
  for (const e of empRows || []) {
    if (e?.raw_scalars?._isSystemCommissionRow) continue;
    const rN = Number(e.sheet_row_num);
    if (Number.isInteger(rN) && rN >= 4) empByRow.set(rN, e);
    const nm = String(e.employee_name || e.raw_scalars?.["0"] || "").trim().toLowerCase();
    if (nm && !empByName.has(nm)) empByName.set(nm, e);
  }
  const namesFoundInDoc = (extractedData?.employees || []).filter((e) => e.mappedName !== "NEW_STARTER").map((e) => e.mappedName);
  const missingFromDoc = (allEmployeeNames || []).filter((n) => n && !namesFoundInDoc.includes(n));
  const newStarters = (extractedData?.employees || []).filter((e) => e.mappedName === "NEW_STARTER").map((e) => e.originalName);
  const unmatched = [];
  const empById = new Map((empRows || []).filter((e) => e?.id).map((e) => [e.id, e]));
  const usedEmpRows = new Set(
    (empRows || [])
      .map((e) => Number(e?.sheet_row_num))
      .filter((n) => Number.isInteger(n) && n >= 4 && n <= 53)
  );
  let overflowEmpSortOrder = (empRows || []).length + 50;
  const allocatePayrollSheetRow_ = (preferredIdx = -1) => {
    const pref = preferredIdx >= 0 ? preferredIdx + 4 : null;
    if (pref !== null && pref >= 4 && pref <= 53 && !usedEmpRows.has(pref)) {
      usedEmpRows.add(pref);
      return pref;
    }
    for (let candidate = 4; candidate <= 53; candidate++) {
      if (!usedEmpRows.has(candidate)) {
        usedEmpRows.add(candidate);
        return candidate;
      }
    }
    return null;
  };

  const writtenTotals = { grossPay: 0, eeNic: 0, erNic: 0, studLoan: 0, eePension: 0, erPension: 0, paye: 0 };
  let updateCount = 0;
  const importedEmployees = [];
  const pendingEmpUpdates = [];
  const writtenEmpIds = new Set();

  const clearTargetYmForecastOverrideTag_ = (rawScalars) => {
    if (!targetYm || !rawScalars || typeof rawScalars !== "object") return null;
    const fcOv = rawScalars._forecastOverrideMonths;
    const commByYm = rawScalars._commissionForecastByYm;
    const splitByYm = rawScalars._payrollCommissionSplitByYm;
    const actCommByYm = rawScalars._actualCommissionByYm;
    const hasFc = Boolean(fcOv && typeof fcOv === "object" && Object.prototype.hasOwnProperty.call(fcOv, targetYm));
    const hasComm = Boolean(commByYm && typeof commByYm === "object" && Object.prototype.hasOwnProperty.call(commByYm, targetYm));
    const hasSplit = Boolean(splitByYm && typeof splitByYm === "object" && Object.prototype.hasOwnProperty.call(splitByYm, targetYm));
    const hasActComm = Boolean(actCommByYm && typeof actCommByYm === "object" && Object.prototype.hasOwnProperty.call(actCommByYm, targetYm));
    if (!hasFc && !hasComm && !hasSplit && !hasActComm) {
      return null;
    }
    const nextRaw = { ...rawScalars };
    if (hasFc) {
      const nextFc = { ...fcOv };
      delete nextFc[targetYm];
      if (Object.keys(nextFc).length > 0) {
        nextRaw._forecastOverrideMonths = nextFc;
      } else {
        delete nextRaw._forecastOverrideMonths;
      }
    }
    if (hasComm) {
      const nextComm = { ...commByYm };
      delete nextComm[targetYm];
      if (Object.keys(nextComm).length > 0) {
        nextRaw._commissionForecastByYm = nextComm;
      } else {
        delete nextRaw._commissionForecastByYm;
      }
    }
    if (hasSplit) {
      const nextSplit = { ...splitByYm };
      delete nextSplit[targetYm];
      if (Object.keys(nextSplit).length > 0) {
        nextRaw._payrollCommissionSplitByYm = nextSplit;
      } else {
        delete nextRaw._payrollCommissionSplitByYm;
      }
    }
    if (hasActComm) {
      const nextActComm = { ...actCommByYm };
      delete nextActComm[targetYm];
      if (Object.keys(nextActComm).length > 0) {
        nextRaw._actualCommissionByYm = nextActComm;
      } else {
        delete nextRaw._actualCommissionByYm;
      }
    }
    return nextRaw;
  };

  for (const rawEmp of extractedData?.employees || []) {
    const emp = normalizePayrollEmployee_(rawEmp);
    if (emp.mappedName === "NEW_STARTER") {
      importedEmployees.push({
        name: emp.originalName || rawEmp.originalName || "New Starter",
        salary: emp.grossPay || 0,
        eeNic: emp.eeNic || 0,
        erNic: emp.erNic || 0,
        studLoan: emp.studLoan || 0,
        erPension: emp.erPension || 0,
        eePension: emp.eePension || 0,
        paye: emp.paye || 0,
        takeHomePay: emp.takeHomePay ?? null,
        afterTaxDeductions: emp.afterTaxDeductions ?? null,
        nonTaxableAdditions: emp.nonTaxableAdditions ?? null,
        status: "new_starter",
        written: false,
      });
      continue;
    }
    const normMappedName = String(emp.mappedName || "").trim().toLowerCase();
    const rowIdx = (allEmployeeNames || []).indexOf(emp.mappedName);
    let existing =
      (rawEmp.employeeUuid ? empById.get(rawEmp.employeeUuid) : null) ||
      (normMappedName ? empByName.get(normMappedName) : null) ||
      (rowIdx !== -1 ? empByRow.get(rowIdx + 4) : null) ||
      null;

    if (!existing && rowIdx === -1) {
      unmatched.push(emp.originalName || rawEmp.originalName);
      importedEmployees.push({
        name: emp.originalName || rawEmp.originalName || "Unmatched",
        salary: emp.grossPay || 0,
        eeNic: emp.eeNic || 0,
        erNic: emp.erNic || 0,
        studLoan: emp.studLoan || 0,
        erPension: emp.erPension || 0,
        eePension: emp.eePension || 0,
        paye: emp.paye || 0,
        takeHomePay: emp.takeHomePay ?? null,
        afterTaxDeductions: emp.afterTaxDeductions ?? null,
        nonTaxableAdditions: emp.nonTaxableAdditions ?? null,
        status: "unmatched",
        written: false,
      });
      continue;
    }

    const existingRowNum =
      existing?.sheet_row_num != null && Number.isInteger(Number(existing.sheet_row_num)) && Number(existing.sheet_row_num) >= 4 && Number(existing.sheet_row_num) <= 53
        ? Number(existing.sheet_row_num)
        : null;
    const sheetRow = existing?.id
      ? existingRowNum
      : allocatePayrollSheetRow_(rowIdx);
    const effR0 = sheetRow !== null ? sheetRow - 1 : 3;
    const vals = [emp.grossPay, emp.eeNic, emp.erNic, emp.studLoan, emp.eePension, emp.erPension, emp.paye];

    if (!existing?.id) {
      const { data: inserted, error: insErr } = await supabase
        .from("pulse_employees")
        .insert({
          client_id: sbCtx.clientId,
          client_name: sbCtx.clientName,
          sort_order: sheetRow !== null ? Math.max(0, sheetRow - 4) : overflowEmpSortOrder++,
          sheet_row_num: sheetRow,
          employee_name: emp.mappedName,
          role_title: "",
          fte_salary: 0,
          fte: 1,
          start_date: "",
          end_date: "",
          delivery_pct: 0,
          student_loan_plan: "",
          pension_pct: "",
          monthly_overrides: {},
          monthly_forecasts: {},
          monthly_effective: {},
          monthly_ym_overrides: {},
          monthly_ym_forecasts: {},
          monthly_ym_effective: {},
          raw_scalars: { "0": emp.mappedName },
          custom_formulas: {},
          cell_notes: {},
          field_formulas: {},
          field_notes: {},
        })
        .select("*")
        .single();
      if (insErr) throw new Error(`Failed creating employee ${emp.mappedName}: ${insErr.message}`);
      existing = inserted;
      if (sheetRow !== null) empByRow.set(sheetRow, existing);
      if (existing.id) empById.set(existing.id, existing);
      if (normMappedName) empByName.set(normMappedName, existing);
    }

    const monthlyOverrides = resolveSemanticSalariesColMap_(
      existing,
      "monthly_ym_overrides",
      "monthly_overrides",
      ymLookups.Salaries
    );
    const { customFormulas, cellNotes: hydratedNotes } = hydrateEntityFormulasAndNotes_(existing, {
      entityType: "employee",
      ymLookup: ymLookups.Salaries,
    });
    for (let k = 0; k < 7; k++) {
      applyNormalizedCellWrite_(monthlyOverrides, customFormulas, String(startColIdx0 + k), "Salaries", effR0, startColIdx0 + k, vals[k]);
    }
    if (hydratedNotes[String(startColIdx0)]) {
      const stripped = stripManagedBonusNoteLines(hydratedNotes[String(startColIdx0)]);
      if (stripped !== String(hydratedNotes[String(startColIdx0)])) {
        if (stripped) hydratedNotes[String(startColIdx0)] = stripped;
        else delete hydratedNotes[String(startColIdx0)];
      }
    }
    const split = splitEntityFormulasAndNotes({
      entityType: "employee",
      record: {
        custom_formulas: customFormulas,
        cell_notes: hydratedNotes,
        field_formulas: existing.field_formulas,
        field_notes: existing.field_notes,
      },
      tabName: "Salaries",
      colToYm: ymLookups.Salaries.colToKey,
    });

    writtenEmpIds.add(existing.id);
    const nextRawScalarsMatched = clearTargetYmForecastOverrideTag_(existing.raw_scalars);

    pendingEmpUpdates.push({
      id: existing.id,
      sheetRow,
      payload: {
        monthly_overrides: monthlyOverrides,
        monthly_ym_overrides: mergePreservedOutOfWindowSalariesYmMap_(
          existing.monthly_ym_overrides,
          convertSalariesColMapToSemanticMap(monthlyOverrides, ymLookups.Salaries),
          ymLookups.Salaries.baseYmToCol
        ),
        ...(nextRawScalarsMatched ? { raw_scalars: nextRawScalarsMatched } : {}),
        custom_formulas: customFormulas,
        cell_notes: hydratedNotes,
        field_formulas: split.fieldFormulas,
        field_notes: split.fieldNotes,
      },
    });

    writtenTotals.grossPay += vals[0];
    writtenTotals.eeNic += vals[1];
    writtenTotals.erNic += vals[2];
    writtenTotals.studLoan += vals[3];
    writtenTotals.eePension += vals[4];
    writtenTotals.erPension += vals[5];
    writtenTotals.paye += vals[6];
    updateCount++;
    importedEmployees.push({
      employeeUuid: existing.id,
      name: emp.mappedName,
      ...(isAdmin ? { sheetRow } : {}),
      salary: emp.grossPay || 0,
      eeNic: emp.eeNic || 0,
      erNic: emp.erNic || 0,
      studLoan: emp.studLoan || 0,
      erPension: emp.erPension || 0,
      eePension: emp.eePension || 0,
      paye: emp.paye || 0,
      takeHomePay: emp.takeHomePay ?? null,
      afterTaxDeductions: emp.afterTaxDeductions ?? null,
      nonTaxableAdditions: emp.nonTaxableAdditions ?? null,
      status: "matched",
      written: true,
    });
  }

  // Clear temporary forecast overrides on employees absent from the imported payroll document
  // so Row 55 totals match the imported payroll and missing employees are surfaced for resolution.
  // For `_isSystemCommissionRow` rows, also strip settled actual commission split for `targetYm` so re-importing payroll never double-counts.
  for (const e of empRows || []) {
    if (!e?.id || writtenEmpIds.has(e.id)) continue;
    const isSysCommRow = Boolean(e?.raw_scalars?._isSystemCommissionRow);
    const nextRawScalarsAbsent = clearTargetYmForecastOverrideTag_(e.raw_scalars);
    if (!nextRawScalarsAbsent) continue;

    const absentRowNum = Number(e.sheet_row_num) || 4;
    const absentOverrides = resolveSemanticSalariesColMap_(
      e,
      "monthly_ym_overrides",
      "monthly_overrides",
      ymLookups.Salaries
    );
    const { customFormulas: absentFormulas, cellNotes: absentNotes } = hydrateEntityFormulasAndNotes_(e, {
      entityType: "employee",
      ymLookup: ymLookups.Salaries,
    });
    for (let k = 0; k < 7; k++) {
      if (isSysCommRow) {
        delete absentOverrides[String(startColIdx0 + k)];
        delete absentFormulas[String(startColIdx0 + k)];
      } else {
        applyNormalizedCellWrite_(
          absentOverrides,
          absentFormulas,
          String(startColIdx0 + k),
          "Salaries",
          absentRowNum - 1,
          startColIdx0 + k,
          ""
        );
      }
    }
    if (isSysCommRow && absentNotes[String(startColIdx0)]) {
      delete absentNotes[String(startColIdx0)];
    } else if (absentNotes[String(startColIdx0)]) {
      const strippedAbsent = stripManagedBonusNoteLines(absentNotes[String(startColIdx0)]);
      if (strippedAbsent !== String(absentNotes[String(startColIdx0)])) {
        if (strippedAbsent) absentNotes[String(startColIdx0)] = strippedAbsent;
        else delete absentNotes[String(startColIdx0)];
      }
    }
    const absentSplit = splitEntityFormulasAndNotes({
      entityType: "employee",
      record: {
        custom_formulas: absentFormulas,
        cell_notes: absentNotes,
        field_formulas: e.field_formulas,
        field_notes: e.field_notes,
      },
      tabName: "Salaries",
      colToYm: ymLookups.Salaries.colToKey,
    });
    pendingEmpUpdates.push({
      id: e.id,
      sheetRow: absentRowNum,
      payload: {
        monthly_overrides: absentOverrides,
        monthly_ym_overrides: mergePreservedOutOfWindowSalariesYmMap_(
          e.monthly_ym_overrides,
          convertSalariesColMapToSemanticMap(absentOverrides, ymLookups.Salaries),
          ymLookups.Salaries.baseYmToCol
        ),
        raw_scalars: nextRawScalarsAbsent,
        custom_formulas: absentFormulas,
        cell_notes: absentNotes,
        field_formulas: absentSplit.fieldFormulas,
        field_notes: absentSplit.fieldNotes,
      },
    });
  }

  if (pendingEmpUpdates.length > 0) {
    await Promise.all(
      pendingEmpUpdates.map(async (u) => {
        const { error: updErr } = await supabase
          .from("pulse_employees")
          .update(u.payload)
          .eq("id", u.id)
          .eq("client_id", sbCtx.clientId);
        if (updErr) throw new Error(`Failed saving payroll actuals for row ${u.sheetRow}: ${updErr.message}`);
      })
    );
  }

  if (targetYm) {
    try {
      const { markEmployeeBonusesSettledForMonth_ } = await import("./employeeBonusesService.js");
      await markEmployeeBonusesSettledForMonth_({
        supabase,
        clientId: sbCtx.clientId,
        periodYm: targetYm,
      });
    } catch (bonusErr) {
      console.warn("Payroll import -> one-off bonus settle warning:", bonusErr?.message);
    }
  }

  const projRes = await commitDirectRelationalProjectionToEngine_(sbCtx, ["Salaries"], { deferComparisonRecompute: true });
  let updatedSalGrid = projRes?.grids?.Salaries?.values || projRes?.grids?.Salaries?.values_grid || null;
  if (!updatedSalGrid) {
    const { projectRelationalTabForBridge } = await import("./sheetBridge/sheetBridgeProjector.js");
    const bridgeSal = await projectRelationalTabForBridge(sbCtx, "Salaries", { valuesOnly: true, includeNotes: true }).catch(() => null);
    updatedSalGrid = bridgeSal?.values_grid || salTop;
  }

  let salCurrencySymbol = "£";
  try {
    const { loadTenantKeyInfo } = await import("./tenantKeyInfoService.js");
    const tki = await loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null);
    const symRaw = String(tki?.currency_symbol || "").trim();
    const curRaw = String(tki?.primary_currency || "").trim().toUpperCase();
    if (symRaw === "$" || curRaw === "USD") salCurrencySymbol = "$";
    else if (symRaw === "€" || curRaw === "EUR") salCurrencySymbol = "€";
    else if (symRaw) salCurrencySymbol = symRaw;
  } catch { }

  const parseNum = (v) => (typeof v === "number" ? v : parseFloat(String(v || "").replace(/[^0-9.-]/g, "")) || 0);
  const rawRow55 = [0, 1, 2, 3, 4, 5, 6].map((idx) => parseNum(updatedSalGrid[54]?.[startColIdx0 + idx]));
  let sheetTotalsRawValues = [0, 0, 0, 0, 0, 0, 0];
  let sheetTotalsFormattedValues = Array(7).fill(`${salCurrencySymbol}0.00`);
  const maxEmpEndRowIdx = Math.min(updatedSalGrid.length - 1, 52);
  if (rawRow55.some((v) => Math.abs(v) > 0.001)) {
    sheetTotalsRawValues = rawRow55.map((v) => Math.round(v * 100) / 100);
    sheetTotalsFormattedValues = sheetTotalsRawValues.map(
      (v) => `${salCurrencySymbol}${v.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
    );
  } else {
    const computedSums = [0, 0, 0, 0, 0, 0, 0];
    for (let r = 3; r <= maxEmpEndRowIdx; r++) {
      const empRow = updatedSalGrid[r] || [];
      for (let idx = 0; idx < 7; idx++) computedSums[idx] += parseNum(empRow[startColIdx0 + idx]);
    }
    sheetTotalsRawValues = computedSums.map((v) => Math.round(v * 100) / 100);
    sheetTotalsFormattedValues = sheetTotalsRawValues.map(
      (v) => `${salCurrencySymbol}${v.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
    );
  }

  const columnsSummary = [
    { key: "salary", label: "Salary", importedTotal: Math.round(writtenTotals.grossPay * 100) / 100, sheetTotal: sheetTotalsRawValues[0], sheetFormatted: sheetTotalsFormattedValues[0], diff: Math.round(Math.abs(writtenTotals.grossPay - sheetTotalsRawValues[0]) * 100) / 100, reconciled: Math.abs(writtenTotals.grossPay - sheetTotalsRawValues[0]) <= 1.0 },
    { key: "eeNic", label: "Ee NICs", importedTotal: Math.round(writtenTotals.eeNic * 100) / 100, sheetTotal: sheetTotalsRawValues[1], sheetFormatted: sheetTotalsFormattedValues[1], diff: Math.round(Math.abs(writtenTotals.eeNic - sheetTotalsRawValues[1]) * 100) / 100, reconciled: Math.abs(writtenTotals.eeNic - sheetTotalsRawValues[1]) <= 1.0 },
    { key: "erNic", label: "Er NICs", importedTotal: Math.round(writtenTotals.erNic * 100) / 100, sheetTotal: sheetTotalsRawValues[2], sheetFormatted: sheetTotalsFormattedValues[2], diff: Math.round(Math.abs(writtenTotals.erNic - sheetTotalsRawValues[2]) * 100) / 100, reconciled: Math.abs(writtenTotals.erNic - sheetTotalsRawValues[2]) <= 1.0 },
    { key: "studLoan", label: "Student Loan", importedTotal: Math.round(writtenTotals.studLoan * 100) / 100, sheetTotal: sheetTotalsRawValues[3], sheetFormatted: sheetTotalsFormattedValues[3], diff: Math.round(Math.abs(writtenTotals.studLoan - sheetTotalsRawValues[3]) * 100) / 100, reconciled: Math.abs(writtenTotals.studLoan - sheetTotalsRawValues[3]) <= 1.0 },
    { key: "erPension", label: "Er Pension", importedTotal: Math.round(writtenTotals.erPension * 100) / 100, sheetTotal: sheetTotalsRawValues[5], sheetFormatted: sheetTotalsFormattedValues[5], diff: Math.round(Math.abs(writtenTotals.erPension - sheetTotalsRawValues[5]) * 100) / 100, reconciled: Math.abs(writtenTotals.erPension - sheetTotalsRawValues[5]) <= 1.0 },
    { key: "eePension", label: "Ee Pension", importedTotal: Math.round(writtenTotals.eePension * 100) / 100, sheetTotal: sheetTotalsRawValues[4], sheetFormatted: sheetTotalsFormattedValues[4], diff: Math.round(Math.abs(writtenTotals.eePension - sheetTotalsRawValues[4]) * 100) / 100, reconciled: Math.abs(writtenTotals.eePension - sheetTotalsRawValues[4]) <= 1.0 },
    { key: "paye", label: "PAYE", importedTotal: Math.round(writtenTotals.paye * 100) / 100, sheetTotal: sheetTotalsRawValues[6], sheetFormatted: sheetTotalsFormattedValues[6], diff: Math.round(Math.abs(writtenTotals.paye - sheetTotalsRawValues[6]) * 100) / 100, reconciled: Math.abs(writtenTotals.paye - sheetTotalsRawValues[6]) <= 1.0 },
  ];

  const docTotals = extractedData?.totals ? normalizePayrollEmployee_(extractedData.totals) : {};
  const totalsSource = extractedData?.totalsSource === "document" ? "document" : "calculated";
  const totalsCheck = ["grossPay", "eeNic", "erNic", "studLoan", "eePension", "erPension", "paye"].map((cat) => {
    const docVal = parseFloat(docTotals[cat]) || 0;
    const writtenVal = Math.round(writtenTotals[cat] * 100) / 100;
    const diff = Math.round(Math.abs(docVal - writtenVal) * 100) / 100;
    return { category: cat, documentTotal: docVal, writtenTotal: writtenVal, diff, reconciled: diff <= 1.0 };
  });

  const writtenEmployeeNames = new Set(importedEmployees.filter((e) => e.written).map((e) => e.name));
  const employeesRows = updatedSalGrid.slice(3, maxEmpEndRowIdx + 1);
  const actualsRows = employeesRows.map((r) => (r || []).slice(11));
  const salForecast = updatedSalGrid.slice(153, 153 + employeesRows.length).map((r) => (r || []).slice(11));
  const outgHeaders = outgoingsGrid[0] || [];
  let outgoingsMonthColIdx = -1;
  for (let c = 6; c < outgHeaders.length; c++) {
    const hVal = outgHeaders[c];
    if (!hVal) continue;
    if (isDateMatchJs_(hVal, targetMonthStr)) { outgoingsMonthColIdx = c; break; }
    if (targetMeta) {
      const hMeta = parseHeaderMonthMeta_(hVal);
      if (hMeta && hMeta.year === targetMeta.year && hMeta.monthIdx === targetMeta.monthIdx) { outgoingsMonthColIdx = c; break; }
    }
  }
  const monthMeta = targetMeta || parseHeaderMonthMeta_(headers[startColIdx0]);
  const { forecastOnlyEmployees } = findForecastOnlyEmployeesInMonth_({
    employeesRows,
    actualsRows,
    forecastRows: salForecast,
    colOffset: startColIdx0 - 11,
    monthMeta,
    contractorsRows: outgoingsGrid.slice(11, 112),
    outgoingsMonthColIdx,
    excludeEmployeeNames: writtenEmployeeNames,
  });

  const targetMonthKey = monthMeta ? `${monthMeta.year}-${String(monthMeta.monthIdx + 1).padStart(2, "0")}` : monthStrToEomKey_(targetMonthStr);

  // Build prior-month actuals map for pension continuity validation (zero extra queries).
  const priorMonthByEmployee = new Map();
  const prevYm = computePreviousYearMonthKey(targetMonthKey);
  const prevStartColIdx =
    (prevYm && ymLookups.Salaries?.baseYmToCol?.get(prevYm)) ??
    (startColIdx0 >= 18 ? startColIdx0 - 7 : -1);
  if (Number.isInteger(prevStartColIdx) && prevStartColIdx >= 11) {
    for (const e of empRows || []) {
      const prevOverrides = resolveSemanticSalariesColMap_(e, "monthly_ym_overrides", "monthly_overrides", ymLookups.Salaries);
      const prevData = {
        grossPay: parsePayrollNumber(prevOverrides[String(prevStartColIdx)]),
        eePension: parsePayrollNumber(prevOverrides[String(prevStartColIdx + 4)]),
        erPension: parsePayrollNumber(prevOverrides[String(prevStartColIdx + 5)]),
      };
      if (e.id) priorMonthByEmployee.set(e.id, prevData);
      const empNm = String(e.employee_name || e.raw_scalars?.["0"] || "").trim().toLowerCase();
      if (empNm && !priorMonthByEmployee.has(empNm)) priorMonthByEmployee.set(empNm, prevData);
    }
  }

  const validationReport = buildPayrollValidationReport({
    extractedData,
    importedEmployees,
    columnsSummary,
    totalsCheck,
    totalsSource,
    priorMonthByEmployee,
    imageMeta,
    isAdmin,
  });

  const blockingForecastEmployees = forecastOnlyEmployees.map((emp) => {
    const matchedEmp =
      (emp.sheetRow ? empByRow.get(Number(emp.sheetRow)) : null) ||
      empByName.get(String(emp.name || "").trim().toLowerCase()) ||
      null;
    const outEmp = {
      ...emp,
      sheetRow: emp.sheetRow ?? matchedEmp?.sheet_row_num ?? null,
      employeeUuid: matchedEmp?.id || null,
      employeeName: emp.name || matchedEmp?.employee_name || "",
      monthKey: targetMonthKey || null,
      monthLabel: targetMonthStr,
      colStartLetter: startColLetter,
    };
    return outEmp;
  });
  const blockingNames = new Set(blockingForecastEmployees.map((e) => e.name));
  const inactiveMissingFromDoc = missingFromDoc.filter((n) => !blockingNames.has(n));

  await invalidatePmaClientCache(sbCtx.clientSheetId || clientSheetId, sbCtx.masterSheetId || null, ["salaries", "views"]).catch(() => { });

  return {
    handled: true,
    writeSuccess: true,
    updateCount,
    targetMonthStr,
    targetMonthKey,
    ...(isAdmin ? { startCol: startColLetter } : {}),
    missingFromDoc,
    inactiveMissingFromDoc,
    blockingForecastEmployees,
    requiresForecastResolution: blockingForecastEmployees.length > 0,
    newStarters,
    unmatched,
    totalsSource,
    totalsCheck,
    importedEmployees: validationReport.importedEmployees,
    columnsSummary: validationReport.columnsSummary,
    netPayChecks: validationReport.netPayChecks,
    validationWarnings: validationReport.validationWarnings,
    hasBlockingValidationWarnings: validationReport.hasBlockingValidationWarnings,
    blockingValidationCount: validationReport.blockingValidationCount,
    advisoryValidationCount: validationReport.advisoryValidationCount,
    allMatch: validationReport.allMatch,
  };
}

/**
 * Direct SQL writer for `externalSheetLinksService` (`revenue` AG / `directCosts` AH).
 */
export async function applyExternalSheetJobUpdatesDirect({
  clientSheetId,
  clientName = "",
  jobUpdates = [],
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "jobs")) return { handled: false };
  if (!Array.isArray(jobUpdates) || jobUpdates.length === 0) return { handled: true, updatedCount: 0, affectedTabs: [] };

  const supabase = getSupabaseAdmin();
  const jobIds = [...new Set(jobUpdates.map((u) => u.jobId).filter((id) => UUID_REGEX.test(String(id || ""))))];
  if (jobIds.length === 0) return { handled: false };

  const { data: jobs, error: fErr } = await supabase
    .from("pulse_jobs")
    .select("*")
    .eq("client_id", sbCtx.clientId)
    .in("id", jobIds);
  if (fErr) throw new Error(`Failed loading externally linked jobs: ${fErr.message}`);
  const jobById = new Map((jobs || []).map((j) => [j.id, j]));
  const affectedTabs = new Set();
  const jobIdsByTab = new Map();
  const pendingUpdates = [];

  const mergedByJobId = new Map();
  for (const upd of jobUpdates) {
    const job = jobById.get(upd.jobId);
    if (!job?.id) continue;
    const prevMerged = mergedByJobId.get(job.id);
    const inContr = upd.jcContractorCosts !== undefined ? upd.jcContractorCosts : upd.jc_contractor_costs;
    const inExt = upd.jcExternalCosts !== undefined ? upd.jcExternalCosts : upd.jc_external_costs;
    if (prevMerged) {
      if (upd.revenue !== undefined) prevMerged.revenue = upd.revenue;
      if (upd.directCosts !== undefined) prevMerged.directCosts = upd.directCosts;
      if (inContr !== undefined) prevMerged.jcContractorCosts = inContr;
      if (inExt !== undefined) prevMerged.jcExternalCosts = inExt;
    } else {
      mergedByJobId.set(job.id, {
        jobId: job.id,
        revenue: upd.revenue,
        directCosts: upd.directCosts,
        ...(inContr !== undefined ? { jcContractorCosts: inContr } : {}),
        ...(inExt !== undefined ? { jcExternalCosts: inExt } : {}),
      });
    }
  }

  for (const upd of mergedByJobId.values()) {
    const job = jobById.get(upd.jobId);
    if (!job?.id) continue;
    const resolvedTab = String(job.tab_type || "").toLowerCase() === "pipeline" ? "Pipeline" : "Confirmed";
    affectedTabs.add(resolvedTab);
    if (!jobIdsByTab.has(resolvedTab)) jobIdsByTab.set(resolvedTab, []);
    jobIdsByTab.get(resolvedTab).push(job.id);

    const rawScalars = job.raw_scalars && typeof job.raw_scalars === "object" ? { ...job.raw_scalars } : {};
    const customFormulas = job.custom_formulas && typeof job.custom_formulas === "object" ? { ...job.custom_formulas } : {};
    const fieldFormulasInput = job.field_formulas && typeof job.field_formulas === "object" ? { ...job.field_formulas } : {};
    const semanticFormulas = job.semantic_formulas && typeof job.semantic_formulas === "object" ? structuredClone(job.semantic_formulas) : {};
    const clearSemanticField_ = (fieldName) => {
      delete semanticFormulas[fieldName];
      if (semanticFormulas._exact && Object.prototype.hasOwnProperty.call(semanticFormulas._exact, fieldName)) {
        delete semanticFormulas._exact[fieldName];
        if (Object.keys(semanticFormulas._exact).length === 0) delete semanticFormulas._exact;
      }
      if (semanticFormulas._computed && Object.prototype.hasOwnProperty.call(semanticFormulas._computed, fieldName)) {
        delete semanticFormulas._computed[fieldName];
        if (Object.keys(semanticFormulas._computed).length === 0) delete semanticFormulas._computed;
      }
    };
    const patch = {};

    if (upd.revenue !== undefined) {
      patch.revenue = upd.revenue;
      rawScalars["32"] = upd.revenue;
      delete customFormulas["0:32"];
      delete customFormulas["fg:0:32"];
      delete fieldFormulasInput.revenue;
      clearSemanticField_("revenue");
    }
    if (upd.jcContractorCosts !== undefined) {
      patch.jc_contractor_costs = upd.jcContractorCosts;
      rawScalars["10"] = upd.jcContractorCosts;
      delete customFormulas["0:10"];
      delete customFormulas["fg:0:10"];
      delete fieldFormulasInput.jc_contractor_costs;
      clearSemanticField_("jc_contractor_costs");
    }
    if (upd.jcExternalCosts !== undefined) {
      patch.jc_external_costs = upd.jcExternalCosts;
      rawScalars["16"] = upd.jcExternalCosts;
      delete customFormulas["0:16"];
      delete customFormulas["fg:0:16"];
      delete fieldFormulasInput.jc_external_costs;
      clearSemanticField_("jc_external_costs");
    }
    if (upd.directCosts !== undefined) {
      patch.direct_costs = upd.directCosts;
      rawScalars["33"] = upd.directCosts;
      delete customFormulas["0:33"];
      delete customFormulas["fg:0:33"];
      delete fieldFormulasInput.direct_costs;
      clearSemanticField_("direct_costs");
    }
    const effectiveContr = upd.jcContractorCosts !== undefined ? upd.jcContractorCosts : job.jc_contractor_costs;
    if ((effectiveContr === null || effectiveContr === undefined) && (upd.revenue !== undefined || upd.jcExternalCosts !== undefined)) {
      if (semanticFormulas._computed) delete semanticFormulas._computed.jc_contractor_costs;
      if (semanticFormulas._exact) delete semanticFormulas._exact.jc_contractor_costs;
      if (semanticFormulas._computed && Object.keys(semanticFormulas._computed).length === 0) delete semanticFormulas._computed;
      if (semanticFormulas._exact && Object.keys(semanticFormulas._exact).length === 0) delete semanticFormulas._exact;
    }

    const sp = splitEntityFormulasAndNotes({
      entityType: "job",
      record: { ...job, custom_formulas: customFormulas, field_formulas: fieldFormulasInput },
      tabName: resolvedTab,
    });

    pendingUpdates.push({
      id: job.id,
      payload: {
        ...patch,
        raw_scalars: rawScalars,
        custom_formulas: customFormulas,
        semantic_formulas: semanticFormulas,
        field_formulas: sp.fieldFormulas,
        field_notes: sp.fieldNotes,
        updated_at: new Date().toISOString(),
      },
    });
  }

  for (let i = 0; i < pendingUpdates.length; i += 8) {
    const results = await Promise.all(
      pendingUpdates.slice(i, i + 8).map((u) =>
        supabase
          .from("pulse_jobs")
          .update(u.payload)
          .eq("id", u.id)
          .eq("client_id", sbCtx.clientId)
      )
    );
    for (let k = 0; k < results.length; k++) {
      if (results[k]?.error) {
        throw new Error(`Failed updating externally linked job ${pendingUpdates[i + k].id}: ${results[k].error.message}`);
      }
    }
  }
  for (const [resolvedTab, tabJobIds] of jobIdsByTab.entries()) {
    await syncManyJobBridgeLayoutsAfterDirectWrite(supabase, sbCtx, { tabName: resolvedTab, jobIds: tabJobIds, repackSlots: false });
  }

  const tabsArr = [...affectedTabs];
  if (tabsArr.length > 0) {
    await commitDirectRelationalProjectionToEngine_(sbCtx, tabsArr, { deferComparisonRecompute: true });
  }
  return {
    handled: true,
    updatedCount: jobUpdates.length,
    affectedTabs: tabsArr,
    clientName: sbCtx.clientName,
    masterSheetId: sbCtx.masterSheetId,
  };
}

/**
 * Direct SQL writer for `crmPipelineMatchService.applyBlankCodePipelineMatches`.
 */
export async function applyBlankCodePipelineMatchesDirect({
  clientSheetId,
  clientId = null,
  clientName = "",
  matches = [],
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName, clientId });
  if (!isDirectRelationalWriteEnabled(sbCtx, "jobs")) return { handled: false };

  const supabase = getSupabaseAdmin();
  const pipeJobs = await fetchAllClientRowsPaged_(() =>
    supabase
      .from("pulse_jobs")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("tab_type", "pipeline")
      .order("sort_order", { ascending: true })
      .order("sheet_row_num", { ascending: true, nullsFirst: false })
  );

  const byRow = new Map();
  const byId = new Map();
  let maxSheetRowNum = 0;
  for (const j of pipeJobs || []) {
    if (j?.id) byId.set(j.id, j);
    const rN = Number(j.sheet_row_num);
    if (Number.isInteger(rN) && rN >= 2) {
      byRow.set(rN, j);
      if (rN > maxSheetRowNum) maxSheetRowNum = rN;
    }
  }
  const maxAllowedRow = Math.min(5000, Math.max(maxSheetRowNum + 50, byRow.size + 50, 200));
  const seenJobKeys = new Set();
  const seenCodes = new Set();
  const skipped = [];
  const validatedQueue = [];

  for (const item of matches || []) {
    const rawUuid = item?.jobUuid ? String(item.jobUuid).trim() : "";
    const hasUuid = Boolean(rawUuid && UUID_REGEX.test(rawUuid));
    const rowNum = parseInt(item?.pipelineRow, 10);
    const hasRow = Number.isInteger(rowNum) && rowNum >= 2 && rowNum <= maxAllowedRow;
    const projectCode = String(item?.projectCode || "").trim();
    if ((!hasUuid && !hasRow) || !projectCode) continue;

    const job = hasUuid ? (byId.get(rawUuid) || (hasRow ? byRow.get(rowNum) : null)) : byRow.get(rowNum);
    if (!job?.id) return { handled: false };
    const jobDedupeKey = job.id;
    if (seenJobKeys.has(jobDedupeKey) || seenCodes.has(projectCode.toUpperCase())) {
      skipped.push({ rowNum: hasRow ? rowNum : job.sheet_row_num, jobUuid: job.id, projectCode, reason: "Duplicate selection in request" });
      continue;
    }

    const existingCode = String(job.project_code ?? job.raw_scalars?.["2"] ?? "").trim();
    if (existingCode) {
      skipped.push({ rowNum: hasRow ? rowNum : job.sheet_row_num, jobUuid: job.id, projectCode, reason: `Row already has code "${existingCode}"` });
      continue;
    }

    seenJobKeys.add(jobDedupeKey);
    seenCodes.add(projectCode.toUpperCase());
    validatedQueue.push({ job, rowNum: hasRow ? rowNum : job.sheet_row_num, projectCode });
  }

  const appliedJobIds = [];
  const pipeUpdTasks = validatedQueue.map(({ job, rowNum, projectCode }) => {
    const safeCode = sanitizeFormulaInput(projectCode);
    const rawScalars = job.raw_scalars && typeof job.raw_scalars === "object" ? { ...job.raw_scalars } : {};
    const customFormulas = job.custom_formulas && typeof job.custom_formulas === "object" ? { ...job.custom_formulas } : {};
    rawScalars["2"] = safeCode;
    delete customFormulas["0:2"];
    const sp = splitEntityFormulasAndNotes({
      entityType: "job",
      record: { ...job, custom_formulas: customFormulas },
      tabName: "Pipeline",
    });
    return async () => {
      const { error: updErr } = await supabase
        .from("pulse_jobs")
        .update({
          project_code: safeCode,
          raw_scalars: rawScalars,
          custom_formulas: customFormulas,
          field_formulas: sp.fieldFormulas,
          field_notes: sp.fieldNotes,
          updated_at: new Date().toISOString(),
        })
        .eq("id", job.id)
        .eq("client_id", sbCtx.clientId);
      if (updErr) throw new Error(`Failed setting project code on Pipeline row ${rowNum}: ${updErr.message}`);
      appliedJobIds.push(job.id);
    };
  });

  for (let i = 0; i < pipeUpdTasks.length; i += 8) {
    await Promise.all(pipeUpdTasks.slice(i, i + 8).map((fn) => fn()));
  }
  const appliedCount = appliedJobIds.length;
  if (appliedJobIds.length > 0) {
    await syncManyJobBridgeLayoutsAfterDirectWrite(supabase, sbCtx, { tabName: "Pipeline", jobIds: appliedJobIds, repackSlots: false });
    await commitDirectRelationalProjectionToEngine_(sbCtx, ["Pipeline"], { deferComparisonRecompute: true });
  }

  return {
    handled: true,
    appliedCount,
    skipped,
    clientName: sbCtx.clientName,
    masterSheetId: sbCtx.masterSheetId,
  };
}
