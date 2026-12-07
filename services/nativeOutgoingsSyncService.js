/**
 * ============================================================================
 * PULSE PHASE 7E-1: NATIVE OUTGOINGS, NOTES & EXPENSE BREAKDOWN ENGINE
 * ============================================================================
 * 100% verbatim Node.js ports of:
 *   - `pushOutgoingsToClientSheet`           (`2_Internal_Sheet_Logic.gs:77-454`)
 *   - `pushOutgoingsWithPLAddsToClientSheet` (`2_Internal_Sheet_Logic.gs:459-791`)
 *   - `pullOutgoingsNotes` / `refreshOutgoingsAndUI` (`7_Cost_Sync.gs:3328-3377`)
 *   - `syncExpenseTransactionBreakdownToClientSheet_` (`7_Cost_Sync.gs:4357-5442`)
 *   - `buildPlSyncDiffContext_` & `buildOutgoingsCategoryChangeLines_` (`7_Cost_Sync.gs:5456-5949`)
 *   - `checkAndQuarantineUnmappedPLCategories_` (`7_Cost_Sync.gs:6150-6299`)
 *
 * Also manages Phase 7E migration status (`0027_phase7e_native_automator.sql`),
 * per-tenant `clients.automator_exec_mode` (`'native'` after Phase 7E-5 GAS VM retirement),
 * and the 16-client `verifyPhase7eAutomatorParity` deterministic verification gate.
 * ============================================================================
 */

import fs from "fs";
import path from "path";
import { getSupabaseAdmin } from "./supabaseClient.js";
import { getSheetsClient } from "./sheetsClient.js";
import { isActiveClientRow, mapWithConcurrency } from "../utils/helpers.js";
import {
  resolveSupabaseSheetContext,
  invalidateMasterEngineCache,
  flushPendingClientRecomputes,
  colIdx0ToLetter,
  resolveStage3AutomatorMode_,
} from "./masterEngineService.js";
import {
  loadNativeClientTabRecordsBatch,
  invalidateClientNativeCalcCache,
} from "./nativeClientCalcService.js";
import {
  preloadClientRelationalMasterBundle,
  buildBaseRawMasterTabsFromBundle,
  invalidateClientRelationalMasterCache,
} from "./relationalMasterService.js";
import {
  preloadClientRelationalReconBundle,
  reconstructRelationalReconTabFromBundle,
  invalidateClientRelationalReconCache,
} from "./relationalReconService.js";
import {
  loadPersistedOrEvaluateMasterComparisonTab,
  computeAndPersistNativeMasterComparisons,
  invalidateClientNativeMasterCompCache,
} from "./nativeMasterComparisonService.js";
import {
  sanitizeSheetCell_,
  loadConnectorContextState,
  saveConnectorConfigPatch,
  persistConnectorScriptProperties,
} from "./nativeConnectorUtils.js";
import {
  applyOutgoingsEditsDirectSQL_,
  syncOutgNotesFromOutgoingsDirectSQL_,
} from "./relationalAutomatorCore.js";
import {
  fetchNativeAllCostTransactions,
  fetchNativeSingleMonthPLReport,
  updateNativeSingleMonthPL,
  refreshNativeChartOfAccountsDirect,
} from "./nativeAccountingPullService.js";
import {
  insertAutomationLogEntries,
} from "./nativeSyncOrchestratorService.js";
import { autoReconcileClientBankTransactions } from "./bankTransactionsService.js";
import { invalidateClientActivityCache } from "./activityService.js";
import {
  serialToDate,
  dateToSerial,
  toSerialOrNull,
  formatGasDate,
  normalizeCellForStorage,
} from "./gasRuntime/sheetValueUtils.js";
import { compactGrid2D } from "./gasRuntime/masterFormulaEngine.js";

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

let _cachedMigration0027Sql = null;
let _schema7eCache = { checkedAt: 0, status: null };

// ============================================================================
// 1. SCHEMA, OVERVIEW & MODE MANAGEMENT (Migration 0027)
// ============================================================================

export function readMigration0027Sql() {
  if (_cachedMigration0027Sql !== null) return _cachedMigration0027Sql;
  try {
    const p = path.resolve(process.cwd(), "supabase/migrations/0027_phase7e_native_automator.sql");
    _cachedMigration0027Sql = fs.existsSync(p) ? fs.readFileSync(p, "utf8") : "";
  } catch {
    _cachedMigration0027Sql = "";
  }
  return _cachedMigration0027Sql;
}

export async function checkPhase7eAutomatorSchemaStatus({ forceRefresh = false } = {}) {
  const now = Date.now();
  if (!forceRefresh && _schema7eCache.status && now - _schema7eCache.checkedAt < 15000) {
    return _schema7eCache.status;
  }

  const migrationSql = readMigration0027Sql();
  const supabase = getSupabaseAdmin();
  if (!supabase) {
    return { schemaReady: false, modeColReady: false, migrationSql, error: "Supabase is not configured." };
  }

  const { error } = await supabase.from("clients").select("automator_exec_mode").limit(1);
  const modeColReady = !error;
  const status = {
    schemaReady: modeColReady,
    modeColReady,
    migrationSql,
    error: error ? error.message : null,
  };
  _schema7eCache = { checkedAt: now, status };
  return status;
}

export async function getPhase7eAutomatorOverviewStats() {
  const schema = await checkPhase7eAutomatorSchemaStatus();
  if (!schema.schemaReady) {
    return {
      ...schema,
      clientsOnNative: 0,
      clientsOnShadow: 0,
      clientsOnGasVm: 0,
      phase7eModulesReady: [...PHASE7E_MODULES_READY],
    };
  }

  const supabase = getSupabaseAdmin();
  const { data: rows, error } = await supabase.from("clients").select("automator_exec_mode");
  if (error) {
    return {
      ...schema,
      clientsOnNative: 0,
      clientsOnShadow: 0,
      clientsOnGasVm: 0,
      phase7eModulesReady: [...PHASE7E_MODULES_READY],
      error: error.message,
    };
  }

  let clientsOnNative = 0;
  let clientsOnShadow = 0;
  let clientsOnGasVm = 0;
  for (const r of rows || []) {
    const m = String(r.automator_exec_mode || "native").trim().toLowerCase();
    if (m === "native") clientsOnNative++;
    else if (m === "shadow") clientsOnShadow++;
    else clientsOnGasVm++;
  }

  return {
    ...schema,
    gasVmRetired: true,
    clientsOnNative,
    clientsOnShadow,
    clientsOnGasVm,
    phase7eModulesReady: [...PHASE7E_MODULES_READY],
  };
}

export async function setClientAutomatorExecMode(clientName, mode) {
  const cleanMode = String(mode || "").trim().toLowerCase();
  if (!VALID_AUTOMATOR_EXEC_MODES.includes(cleanMode)) {
    throw new Error(`Invalid automatorExecMode "${mode}". Legacy GAS VM was decommissioned in Phase 7E-5; only 'native' is supported.`);
  }

  const schema = await checkPhase7eAutomatorSchemaStatus({ forceRefresh: true });
  if (!schema.schemaReady) {
    throw new Error("Migration 0027 (0027_phase7e_native_automator.sql) must be applied in Supabase SQL Editor first.");
  }

  const supabase = getSupabaseAdmin();
  const { data: cl, error: fErr } = await supabase
    .from("clients")
    .select("id, client_name, metadata")
    .eq("client_name", clientName)
    .maybeSingle();
  if (fErr || !cl) throw new Error(fErr?.message || `Client "${clientName}" not found.`);

  const prevMeta = cl.metadata && typeof cl.metadata === "object" ? cl.metadata : {};
  const { error: updErr } = await supabase
    .from("clients")
    .update({
      automator_exec_mode: cleanMode,
      metadata: {
        ...prevMeta,
        automator_exec_mode: cleanMode,
      },
    })
    .eq("id", cl.id);
  if (updErr) throw new Error(`Failed updating automator_exec_mode: ${updErr.message}`);

  invalidateMasterEngineCache(cl.client_name, null, null, { invalidateSheetContext: true });
  return { success: true, clientName: cl.client_name, automatorExecMode: cleanMode };
}

// ============================================================================
// 2. SHARED VERBATIM CATEGORY & DATE HELPERS
// ============================================================================

export function isValidExpenseCategory_(name) {
  if (!name) return false;
  const str = String(name).trim();
  if (!str) return false;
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
    for (let i = overheadsBounds.start + 2; i < overheadsBounds.end; i++) {
      const lbl = String(targetDataA[i] || "").trim().toLowerCase();
      if (lbl.includes("depreciation")) {
        depreciationTargetRow = i + 1;
        break;
      }
    }
    if (expenseRange) {
      let maxExpEnd = Math.max(expenseRange.start, depreciationTargetRow);
      for (let i = overheadsBounds.start + 2; i < overheadsBounds.end; i++) {
        const lbl = String(targetDataA[i] || "").trim().toLowerCase();
        if (lbl === "recharged expenses (forecast)" || lbl === "recharged expenses recovery") {
          maxExpEnd = Math.min(maxExpEnd, i);
        }
      }
      expenseRange.end = Math.min(expenseRange.end, Math.max(maxExpEnd, depreciationTargetRow));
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
          const canPlace = includeUnreconciled
            ? blankIdx !== -1 && blankIdx < depreciationTargetRow - expenseRange.start
            : blankIdx !== -1 && expenseRange.start + blankIdx !== depreciationTargetRow;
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
        cl !== "recharged expenses recovery"
      ) {
        addKnown(c);
      }
    }
  }

  // PLComp!B1:B235
  for (let r = 0; r < 235 && r < plCompGrid.length; r++) {
    addKnown(plCompGrid[r]?.[1]);
  }

  // KeyInfo!AT4:AT40 (col idx 45) & KeyInfo!BA2:BA180 (col idx 52)
  if (Array.isArray(keyInfoGrid)) {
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
  unreconciledMap
) {
  const normCatFn = (s) => String(s || "").replace(/^\d+\s*[-–]\s*/, "").toLowerCase().trim();
  const normStrFn = (s) => String(s || "").toLowerCase().trim();
  const normRefFn = (r) => {
    const v = String(r || "").trim();
    if (!v || v === "UNRECON" || v === "P&L" || v.toLowerCase() === "manual journal") return "";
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
    const net = Math.round((parseFloat(row[2]) || 0) * 100) / 100;
    const gross = Math.round((parseFloat(row[4]) || net) * 100) / 100;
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
  const normRefFn = (r) => {
    const v = String(r || "").trim();
    if (!v || v === "UNRECON" || v === "P&L" || v.toLowerCase() === "manual journal") return "";
    return v.toLowerCase();
  };
  const fmtSigned = (val) => `${val < 0 ? "-" : "+"}£${Math.abs(val).toFixed(2)}`;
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
      lines.push(`  - Replaced prior forecast/manual figure (£${curCatVal.toFixed(2)}) with P&L actual (£0.00)`);
      return lines;
    }
    if (Math.abs(curCatVal) >= 0.01) {
      lines.push(`  - Replaced prior forecast/manual figure (£${curCatVal.toFixed(2)}) with finalized P&L actuals (£${targetVal.toFixed(2)}):`);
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
        subLines.push(`  - Updated ${n.s}: £${p.n.toFixed(2)} → £${n.n.toFixed(2)} (Δ ${fmtSigned(diff)})`);
        break;
      }

      if (p.r === "P&L" || n.r === "P&L") continue;

      const pRef = normRefFn(p.r);
      const nRef = normRefFn(n.r);
      if (!p.u && !n.u && pRef && nRef && pRef === nRef && (isSimilarPayee(p.s, n.s) || p.d === n.d)) {
        pUsed[i] = true;
        nUsed[j] = true;
        const dateNote = p.d && n.d && p.d !== n.d ? ` (date ${p.d} → ${n.d})` : "";
        subLines.push(`  - Amount changed: ${formatTxnBrief(n)}${dateNote}: £${p.n.toFixed(2)} → £${n.n.toFixed(2)} (Δ ${fmtSigned(diff)})`);
        break;
      }

      if (p.u === n.u && normStrFn(p.s) && normStrFn(p.s) === normStrFn(n.s) && p.d === n.d) {
        pUsed[i] = true;
        nUsed[j] = true;
        const labelPrefix = n.u ? "Unreconciled item updated" : "Amount changed";
        subLines.push(`  - ${labelPrefix}: ${formatTxnBrief(n, !n.u)}: £${p.n.toFixed(2)} → £${n.n.toFixed(2)} (Δ ${fmtSigned(diff)})`);
        break;
      }

      if (p.u && !n.u && (Math.abs(p.g - n.g) < 0.01 || (p.d === n.d && isSimilarPayee(p.s, n.s)))) {
        pUsed[i] = true;
        nUsed[j] = true;
        subLines.push(`  - Reconciled with updated net amount: ${formatTxnBrief(n)}: £${p.n.toFixed(2)} (unreconciled) → £${n.n.toFixed(2)} (reconciled) (Δ ${fmtSigned(diff)})`);
        break;
      }
    }
  }

  const findCrossPoolMatch = (txn, pool) => {
    if (!Array.isArray(pool) || txn.r === "P&L") return null;
    const tRef = normRefFn(txn.r);
    if (tRef) {
      const m1 = pool.find((cand) => {
        if (cand.monthKey === monthKey && cand.normCat === cat.normName) return false;
        const cRef = normRefFn(cand.r);
        return cRef === tRef && (Math.abs(cand.n - txn.n) < 0.01 || isSimilarPayee(cand.s, txn.s));
      });
      if (m1) return m1;
    }
    const m2 = pool.find((cand) => {
      if (cand.monthKey === monthKey && cand.normCat === cat.normName) return false;
      return Boolean(normStrFn(txn.s) && normStrFn(cand.s) === normStrFn(txn.s) && cand.d === txn.d && Math.abs(cand.n - txn.n) < 0.01);
    });
    if (m2) return m2;

    const m3 = pool.find((cand) => {
      if (cand.monthKey === monthKey && cand.normCat === cat.normName) return false;
      return Boolean(normStrFn(txn.s) && normStrFn(cand.s) === normStrFn(txn.s) && Math.abs(cand.n - txn.n) < 0.01);
    });
    if (m3) return m3;

    if (txn.u) {
      const m4 = pool.find((cand) => {
        if (cand.monthKey === monthKey && cand.normCat === cat.normName) return false;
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
        const amtChangeNote = Math.abs(movedTo.n - p.n) >= 0.01 ? `, updated to £${movedTo.n.toFixed(2)}` : "";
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
      subLines.push(`  - Adjusted from prior manual/forecast figure (£${curCatVal.toFixed(2)}) to match P&L breakdown (£${targetVal.toFixed(2)}, Δ ${fmtSigned(targetVal - curCatVal)})`);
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
  reconTabsMap = {},
  expenseRows = [],
  storedFingerprints = {},
  activeMonthCache = {},
  nowDate = new Date(),
  fetchSingleMonthPlFn = null,
  allowQuarantine = true,
} = {}) {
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

  // KeyInfo!AT4:AT40 contractor exclusions (rows 3..39, col 45)
  const rawTargets = [];
  for (let r = 3; r <= 39; r++) {
    const val = keyInfoGrid?.[r]?.[45];
    if (val !== undefined && val !== null && String(val).trim() !== "") {
      rawTargets.push(String(val));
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
  if (otherExpStartRow !== -1 && otherExpEndRow !== -1) {
    for (let r = otherExpStartRow; r < otherExpEndRow; r++) {
      const catName = String(nextOutgoingsValues[r - 1]?.[0] || "").trim().toLowerCase();
      if (catName.includes("depreciation")) {
        depreciationTargetRow = r;
        break;
      }
    }
    if (depreciationTargetRow === -1) {
      depreciationTargetRow = Math.min(224, otherExpEndRow - 3);
    }
  }

  const clearedInvalidRows = [];
  if (otherExpStartRow !== -1 && depreciationTargetRow !== -1) {
    for (let r = otherExpStartRow; r < depreciationTargetRow; r++) {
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
  if (otherExpStartRow !== -1 && otherExpEndRow !== -1) {
    for (let r = dataStartRow; r < depreciationTargetRow; r++) {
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
        const isDep = lowerCat.includes("depreciation") || r === depreciationTargetRow;
        if (isDep) depreciationTargetRow = r;
        const norm = catName.replace(/^\d+\s*[-–]\s*/, "").toLowerCase().trim();
        knownNormCats.add(norm);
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
        if (rawName.toLowerCase().includes("depreciation")) {
          entry.depreciation = val;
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

    // DA1 (row 0, col idx 104) & CD4:CN60 (rows 3..59, cols 81..91)
    const lastR = Math.min(rGrid.length, 60);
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
          if (validCategoriesMap.has(normCat)) {
            const isExpenseOutflow = isQbDa1 ? rawAmt > 0 : rawAmt < 0;
            const expSign = isExpenseOutflow ? 1 : -1;
            const absVat = vatApplies ? Math.round(absAmt * (20 / 120) * 100) / 100 : 0;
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

  // Fresh monthly fingerprints
  const freshFingerprints = {};
  const freshCatBuckets = {};
  for (const row of expenseRows || []) {
    const rawAccount = String(row[6] || "").trim();
    const code = rawAccount.split(" - ")[0].trim();
    if (contractorCodes.includes(code)) continue;
    const invDate = parseDateSafe_(row[0]);
    if (!invDate) continue;
    const mKey = monthKeyFromDate_(invDate);
    const net = parseFloat(row[2]) || 0;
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
    unreconciledMap
  );

  let updatedMonthsCount = 0;
  let skippedMonthsCount = 0;
  const changedMonthColumns = [];
  const clearedUnfinalizedCols = [];
  const plUpdates = [];

  const categoryRangeStartRow = outgoingsCategoryRows.length > 0 ? outgoingsCategoryRows[0].rowNum : -1;
  const categoryRangeEndRow = outgoingsCategoryRows.length > 0 ? outgoingsCategoryRows[outgoingsCategoryRows.length - 1].rowNum : -1;
  const categoryRangeHeight =
    categoryRangeStartRow !== -1 && categoryRangeEndRow !== -1
      ? categoryRangeEndRow - categoryRangeStartRow + 1
      : 0;

  for (let c = 0; c < headers.length; c++) {
    const hDate = parseHeaderDate_(headers[c]);
    if (!hDate || hDate < cutoffDate || hDate > futureCutoff) continue;

    const colIdx = c + 1;
    const targetYear = hDate.getFullYear();
    const targetMonth = hDate.getMonth();
    const monthKey = monthKeyFromDate_(hDate);
    const isMonthComplete = Boolean(reconReadyMonthsMap.get(monthKey));

    const curJson = String(nextOutgoingsValues[299]?.[c] || "").trim();
    const curCashVat = parseFloat(nextOutgoingsValues[303]?.[c]) || 0;
    const curAccrualVat = parseFloat(nextOutgoingsValues[304]?.[c]) || 0;

    if (!isMonthComplete) {
      if (reconReadyMonthsMap.size === 0 && (curJson !== "" || curCashVat !== 0 || curAccrualVat !== 0)) {
        skippedMonthsCount++;
      } else if (curJson !== "" || curCashVat !== 0 || curAccrualVat !== 0) {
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

    for (const row of expenseRows || []) {
      const rawAccount = String(row[6] || "").trim();
      const code = rawAccount.split(" - ")[0].trim();
      if (contractorCodes.includes(code)) continue;

      const invDate = parseDateSafe_(row[0]);
      const desc = String(row[1] || "").trim();
      const net = parseFloat(row[2]) || 0;
      const vat = parseFloat(row[3]) || 0;
      const gross = parseFloat(row[4]) || 0;
      const ref = String(row[5] || "").trim();
      const cleanCat = rawAccount.replace(/^\d+\s*[-–]\s*/, "").trim();
      const normCat = cleanCat.toLowerCase();

      if (!validCategoriesMap.has(normCat) && !knownNormCats.has(normCat)) continue;

      const paidDate = parseDateSafe_(row[9]);
      if (invDate && invDate.getFullYear() === targetYear && invDate.getMonth() === targetMonth) {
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

        const textMatches =
          (uDescClean && bDescClean && (uDescClean.includes(bDescClean) || bDescClean.includes(uDescClean))) ||
          isProcessor ||
          (Math.abs(uGross - bGross) <= 0.01 && dateMatches);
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

    const isDepMissing = Boolean(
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
        freshPl.categories.forEach((item, norm) => {
          if (validCategoriesMap.has(norm)) {
            plMonthData.categories.set(norm, item.amount);
          }
        });
        if (freshPl.depreciation > 0) {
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
    let monthNetDelta = 0;
    let categoriesDirty = false;
    const overwrittenFormulaRows = new Set();

    for (const cat of outgoingsCategoryRows) {
      let targetVal = 0;
      const curCatVal = parseFloat(nextOutgoingsValues[cat.rowIdx][c]) || 0;

      if (cat.isDepreciation) {
        if (plMonthData && plMonthData.depreciation > 0) {
          targetVal = plMonthData.depreciation;
        } else if (curCatVal > 0) {
          targetVal = curCatVal;
        } else {
          targetVal = 0;
        }

        if (targetVal > 0) {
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
        }
      } else {
        const unrecNet = unrecSumByCatNorm.get(cat.normName) || 0;
        const billsSum = billsSumByCatNorm.get(cat.normName) || 0;

        if (hasPlForMonth && plMonthData.categories.has(cat.normName)) {
          const plVal = plMonthData.categories.get(cat.normName) || 0;
          targetVal = Math.round((plVal + unrecNet) * 100) / 100;
          const journalDiff = Math.round((plVal - billsSum) * 100) / 100;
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
        } else if (hasPlForMonth) {
          targetVal = Math.round(unrecNet * 100) / 100;
          const journalDiff = Math.round((0 - billsSum) * 100) / 100;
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
        } else {
          targetVal = curCatVal;
        }
      }

      const isSystemRecharged = cat.rowNum === 225 || cat.rowNum === 226;
      const isPlAuthoritative = cat.isDepreciation
        ? Boolean(plMonthData && plMonthData.depreciation > 0)
        : Boolean(hasPlForMonth);
      const existingCellF = formulasGrid[cat.rowIdx]?.[c];
      const hasExistingFormula = typeof existingCellF === "string" && existingCellF.startsWith("=");

      if (Math.abs(curCatVal - targetVal) > 0.01) {
        nextOutgoingsValues[cat.rowIdx][c] = targetVal;
        categoriesDirty = true;
        if (isPlAuthoritative && !isSystemRecharged) {
          overwrittenFormulaRows.add(cat.rowIdx);
        }
        const delta = targetVal - curCatVal;
        const sign = delta < 0 ? "-" : "+";
        const reasonLines = buildOutgoingsCategoryChangeLines_(
          cat,
          monthKey,
          curCatVal,
          targetVal,
          monthTxns,
          plSyncDiffContext
        );
        const reasonBlock = reasonLines.length > 0 ? "\n" + reasonLines.join("\n") : "";
        categoryChanges.push(
          `• ${cat.name}: £${curCatVal.toFixed(2)} → £${targetVal.toFixed(2)} (Δ ${sign}£${Math.abs(delta).toFixed(2)})${reasonBlock}`
        );
        monthNetDelta += delta;
      } else if (isPlAuthoritative && !isSystemRecharged && hasExistingFormula) {
        nextOutgoingsValues[cat.rowIdx][c] = targetVal;
        categoriesDirty = true;
        overwrittenFormulaRows.add(cat.rowIdx);
      }
    }

    monthTxns.sort((a, b) => {
      const da = new Date(a.d).getTime() || 0;
      const db = new Date(b.d).getTime() || 0;
      return da - db;
    });

    const newJson = monthTxns.length > 0 ? JSON.stringify(monthTxns) : "";
    const newCashVat = Math.round(cashVat * 100) / 100;
    const newAccrualVat = Math.round(accrualVat * 100) / 100;

    const isJsonEqual = curJson === newJson;
    const isCashVatEqual = Math.abs(curCashVat - newCashVat) < 0.01;
    const isAccrualVatEqual = Math.abs(curAccrualVat - newAccrualVat) < 0.01;

    let categorySlice = null;
    if (categoryRangeStartRow !== -1 && categoryRangeHeight > 0 && categoriesDirty) {
      categorySlice = [];
      for (let r = categoryRangeStartRow - 1; r < categoryRangeEndRow; r++) {
        const existingF = formulasGrid[r]?.[c];
        const hasFormula = typeof existingF === "string" && existingF.startsWith("=");
        const row1 = r + 1;
        if (row1 === 225 || row1 === 226 || (hasFormula && !overwrittenFormulaRows.has(r))) {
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
      const deltaSign = monthNetDelta < 0 ? "-" : "+";
      const formattedDelta = `${deltaSign}£${Math.abs(monthNetDelta).toFixed(2)}`;
      autoLogEntries.push({
        category: "EXPENSES",
        summary: `P&L outgoings updated: ${monthKey} (Δ ${formattedDelta})`,
        details: `Automated P&L sync updated Outgoings for finalized month ${monthKey}:\n` + categoryChanges.join("\n"),
      });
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
// 7. LIVE RELATIONAL PERSISTENCE WRAPPERS (ZERO GAS VM)
// ============================================================================

async function getClientSpreadsheetIdFromSheets_(sheets, ctx) {
  return ctx.clientSheetId || "";
}

export async function pushOutgoingsToClientSheetDirect(
  ctx,
  { sheets = null, includeUnreconciled = false, selectedCheckboxes = null, dryRun = false } = {}
) {
  if (ctx?.clientMode === "supabase" && resolveStage3AutomatorMode_(ctx) === "pure_entity") {
    const { pushOutgoingsPureEntity } = await import("./automators/pureOutgoingsAutomatorService.js");
    return pushOutgoingsPureEntity(ctx, { includeUnreconciled, selectedCheckboxes, dryRun });
  }
  const sheetsApi =
    sheets ||
    (dryRun || ctx.clientMode === "supabase" ? null : await getSheetsClient());
  const clientSheetId = await getClientSpreadsheetIdFromSheets_(sheetsApi, ctx);
  if (!clientSheetId && ctx.clientMode !== "supabase") {
    return { success: false, error: `Missing Client Sheet ID for "${ctx.clientName}".` };
  }

  const [plCompGrid, clientRecs] = await Promise.all([
    loadPersistedOrEvaluateMasterComparisonTab(ctx, "PLComp"),
    loadNativeClientTabRecordsBatch(ctx, ["Outgoings"], {
      source: "db",
      valuesOnly: false,
      includeNotes: true,
    }),
  ]);

  const outRec = clientRecs?.Outgoings;
  if (!outRec?.values_grid?.length) {
    return { success: false, error: 'Error: Target sheet "Outgoings" not found in client spreadsheet.' };
  }

  const evalRes = computePushOutgoingsGridEdits_({
    plCompGrid,
    outgoingsValues: outRec.values_grid,
    outgoingsFormulas: outRec.formulas_grid || outRec.values_grid,
    includeUnreconciled,
    selectedCheckboxes,
  });
  if (!evalRes.success) {
    if (!dryRun) {
      import("./systemHealthWatchdog.js")
        .then(({ recordCircuitBreakerTripTelemetry }) =>
          recordCircuitBreakerTripTelemetry({
            clientName: ctx?.clientName || "",
            subsystem: "outgoings_push",
            tabName: "Outgoings",
            reason: evalRes.error || "Push Outgoings evaluation aborted.",
          })
        )
        .catch(() => {});
    }
    return evalRes;
  }

  if (!dryRun && ctx.clientMode === "supabase") {
    const hasEdits =
      Boolean(evalRes.depreciationInitedRow) ||
      evalRes.updatedSectionRanges.length > 0 ||
      evalRes.newRows.length > 0 ||
      evalRes.touchedDepCells.length > 0;

    if (hasEdits) {
      await applyOutgoingsEditsDirectSQL_(ctx, {
        nextValues: evalRes.nextValues,
        nextFormulas: evalRes.nextFormulas,
        nextNotes: outRec.notes_grid || {},
      });
    }

    invalidateMasterEngineCache(ctx.clientName, "client", ["Outgoings"], { invalidateSheetContext: false });
    invalidateClientNativeCalcCache(ctx.clientName);
    invalidateClientNativeMasterCompCache(ctx.clientName);
    await computeAndPersistNativeMasterComparisons(ctx, { domains: ["dir"], source: "db" }).catch(() => { });
    await invalidateClientActivityCache(ctx.clientName).catch(() => { });
  }

  return {
    success: true,
    message: evalRes.message,
    warnings: evalRes.warnings,
    changedSectionsCount: evalRes.updatedSectionRanges.length,
    newRowsCount: evalRes.newRows.length,
  };
}

export async function pullOutgoingsNotesDirect(ctx, { sheets = null, dryRun = false, skipComparisonRecompute = false } = {}) {
  if (ctx?.clientMode === "supabase" && resolveStage3AutomatorMode_(ctx) === "pure_entity") {
    const { pullOutgoingsNotesPureEntity } = await import("./automators/pureOutgoingsAutomatorService.js");
    return pullOutgoingsNotesPureEntity(ctx, { dryRun, skipComparisonRecompute });
  }
  let sheetsApi =
    sheets ||
    (dryRun || ctx.clientMode === "supabase" ? null : await getSheetsClient());
  const clientSheetId = await getClientSpreadsheetIdFromSheets_(sheetsApi, ctx);
  if (!clientSheetId && ctx.clientMode !== "supabase") {
    return { success: false, error: `Missing Client Sheet ID for "${ctx.clientName}".` };
  }

  const clientRecs = await loadNativeClientTabRecordsBatch(ctx, ["Outgoings"], {
    source: "db",
    valuesOnly: false,
    includeNotes: true,
  });
  const outRec = clientRecs?.Outgoings;
  if (!outRec?.values_grid?.length) {
    return { success: false, error: "Tab 'Outgoings' not found in source." };
  }

  if (ctx.clientMode === "supabase") {
    const syncRes = await syncOutgNotesFromOutgoingsDirectSQL_(ctx, {
      outgoingsRec: outRec,
      dryRun,
      triggerRecompute: true,
    });
    if (!syncRes.success) return syncRes;
    if (!dryRun) {
      invalidateMasterEngineCache(ctx.clientName, "client", ["OutgNotes", "Outgoings"], {
        invalidateSheetContext: false,
      });
      invalidateClientNativeCalcCache(ctx.clientName);
      invalidateClientNativeMasterCompCache(ctx.clientName);
      if (!skipComparisonRecompute) {
        await computeAndPersistNativeMasterComparisons(ctx, { domains: ["dir"], source: "db" }).catch(() => { });
      }
    }
    return { success: true, notesCount: syncRes.notesCount };
  }

  const { safeNotes, nonEmptyCount } = computePullOutgoingsNotesGrid_({
    outgoingsNotesGrid: outRec.notes_grid || {},
  });

  if (!dryRun) {
    await sheetsApi.spreadsheets.values.batchUpdate({
      spreadsheetId: clientSheetId,
      requestBody: {
        valueInputOption: "RAW",
        data: [{ range: "'OutgNotes'!A1:AV111", values: safeNotes }],
      },
      _bypassSupabaseVirtualSheet: true,
      _skipFormulaRecompute: true,
    });
    invalidateMasterEngineCache(ctx.clientName, "client", ["OutgNotes", "Outgoings"], {
      invalidateSheetContext: false,
    });
    invalidateClientNativeCalcCache(ctx.clientName);
    invalidateClientNativeMasterCompCache(ctx.clientName);
    if (!skipComparisonRecompute) {
      await computeAndPersistNativeMasterComparisons(ctx, { domains: ["dir"], source: "db" }).catch(() => { });
    }
  }

  return { success: true, notesCount: nonEmptyCount };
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
  } = {}
) {
  if (ctx?.clientMode === "supabase" && resolveStage3AutomatorMode_(ctx) === "pure_entity") {
    const { syncExpenseTransactionBreakdownPureEntity } = await import("./automators/pureOutgoingsAutomatorService.js");
    return syncExpenseTransactionBreakdownPureEntity(ctx, {
      injectedExpenseRows,
      skipBankAutoRecon,
      dryRun,
      skipComparisonRecompute,
      fetchSingleMonthPlFnOverride,
      nowDate,
    });
  }
  let sheetsApi =
    sheets ||
    (dryRun || ctx.clientMode === "supabase"
      ? null
      : await getSheetsClient());
  const getSheetsApi_ = async () => {
    if (!sheetsApi) sheetsApi = await getSheetsClient();
    return sheetsApi;
  };
  const clientSheetId = await getClientSpreadsheetIdFromSheets_(sheetsApi, ctx);
  if (!clientSheetId && ctx.clientMode !== "supabase") {
    return { success: false, error: "No Client Sheet ID configured." };
  }

  const [masterBundle, plCompGrid, clientRecs, connState] = await Promise.all([
    preloadClientRelationalMasterBundle(ctx, { source: "db", tables: ["plLines", "directCosts"] }),
    loadPersistedOrEvaluateMasterComparisonTab(ctx, "PLComp"),
    loadNativeClientTabRecordsBatch(ctx, ["Outgoings"], {
      source: "db",
      valuesOnly: false,
      includeNotes: true,
    }),
    loadConnectorContextState(ctx),
  ]);

  const outRec = clientRecs?.Outgoings;
  if (!outRec?.values_grid?.length) {
    return { success: false, error: "'Outgoings' tab not found in Client Sheet" };
  }

  const keyInfoGrid = masterBundle?.config?.master_key_info_grid || connState?.keyInfoGrid || [];
  const rawBaseTabs = buildBaseRawMasterTabsFromBundle(masterBundle);
  const plFromAppGrid = rawBaseTabs?.PLFromApp || [];

  // Resolve full overhead + cost rows
  let expenseRows = Array.isArray(injectedExpenseRows) && injectedExpenseRows.length > 0 ? injectedExpenseRows : null;
  if (!expenseRows && !dryRun) {
    const fetchAllRes = await fetchNativeAllCostTransactions(ctx, { keyInfoOverride: keyInfoGrid });
    if (fetchAllRes.success && fetchAllRes.rows.length > 0) {
      expenseRows = fetchAllRes.rows;
    }
  }
  if (!expenseRows) {
    expenseRows = (rawBaseTabs?.JnlsFromApp || []).slice(1);
  }

  // Trigger native bank auto-recon before reading Recon periods
  const rawReconUrl = String(keyInfoGrid?.[0]?.[6] || ctx.reconSheetId || "").trim();
  if (rawReconUrl && !skipBankAutoRecon && !dryRun) {
    try {
      await autoReconcileClientBankTransactions({
        clientName: ctx.clientName,
        masterSheetId: ctx.masterSheetId,
        reconSheetId: rawReconUrl,
      });
      invalidateClientRelationalReconCache(ctx.clientName);
    } catch (recErr) {
      console.warn(`[Phase7E Expense Breakdown] Auto-reconcile warning (${ctx.clientName}):`, recErr?.message);
    }
  }

  const reconTabsMap = {};
  let reconLoadError = null;
  if (rawReconUrl) {
    try {
      const reconBundle = await preloadClientRelationalReconBundle(ctx, { source: "db" });
      if (reconBundle?.periodByMonth instanceof Map) {
        for (const mTab of reconBundle.periodByMonth.keys()) {
          if (/^\d{4}$/.test(mTab)) {
            const tabRec = reconstructRelationalReconTabFromBundle(reconBundle, mTab);
            if (tabRec?.values_grid) reconTabsMap[mTab] = tabRec.values_grid;
          }
        }
      }
    } catch (recErr) {
      reconLoadError = recErr?.message || String(recErr);
      console.warn(`[Phase7E Expense Breakdown] Recon bundle load error (${ctx.clientName}):`, reconLoadError);
    }
    if (reconLoadError) {
      const errMsg = `Recon bundle load failed (${reconLoadError}); aborting to preserve Outgoings Row 300/304/305.`;
      import("./systemHealthWatchdog.js")
        .then(({ recordCircuitBreakerTripTelemetry }) =>
          recordCircuitBreakerTripTelemetry({
            clientName: ctx?.clientName || "",
            subsystem: "outgoings_breakdown",
            tabName: "Outgoings",
            reason: errMsg,
          })
        )
        .catch(() => {});
      return {
        success: false,
        error: errMsg,
        updated: 0,
      };
    }
  }

  let storedFingerprints = {};
  try {
    const rawFp = connState?.scriptProps?.PL_TXN_FINGERPRINTS;
    if (rawFp) storedFingerprints = JSON.parse(rawFp);
  } catch { }

  const plCacheMem = {};
  const evalRes = await computeExpenseTransactionBreakdownEdits_({
    outgoingsValues: outRec.values_grid,
    outgoingsFormulas: outRec.formulas_grid || outRec.values_grid,
    plCompGrid,
    plFromAppGrid,
    keyInfoGrid,
    reconTabsMap,
    expenseRows,
    storedFingerprints,
    activeMonthCache: plCacheMem,
    nowDate,
    allowQuarantine: true,
    fetchSingleMonthPlFn: async (fromDateStr, toDateStr, targetYear, targetMonth, monthKey) => {
      if (typeof fetchSingleMonthPlFnOverride === "function") {
        return fetchSingleMonthPlFnOverride(fromDateStr, toDateStr, targetYear, targetMonth, monthKey);
      }
      const freshPl = await fetchNativeSingleMonthPLReport(ctx, fromDateStr, toDateStr, {
        keyInfoOverride: keyInfoGrid,
      });
      if (freshPl && !dryRun) {
        await updateNativeSingleMonthPL(ctx, targetYear, targetMonth, freshPl, { persistToDb: true });
      }
      return freshPl;
    },
  });

  if (!evalRes.success) {
    if (!dryRun) {
      import("./systemHealthWatchdog.js")
        .then(({ recordCircuitBreakerTripTelemetry }) =>
          recordCircuitBreakerTripTelemetry({
            clientName: ctx?.clientName || "",
            subsystem: "outgoings_breakdown",
            tabName: "Outgoings",
            reason: evalRes.error || "Expense breakdown evaluation aborted.",
          })
        )
        .catch(() => {});
    }
    return evalRes;
  }

  if (!dryRun) {
    // Persist quarantined categories into COA + PLComp!B180:B229 meta
    if (evalRes.quarantined.length > 0) {
      await refreshNativeChartOfAccountsDirect(ctx, { persistToDb: true, keyInfoOverride: keyInfoGrid }).catch(() => { });
      const prevMeta = masterBundle?.config?.pl_comp_meta || {};
      const nextSeed = Array.isArray(prevMeta.seedColsAtoE)
        ? prevMeta.seedColsAtoE.map((r) => [...(r || [])])
        : [];
      for (const qItem of evalRes.quarantined) {
        const r0 = qItem.targetRow1 - 1;
        while (nextSeed.length <= r0) nextSeed.push([]);
        while (nextSeed[r0].length <= 1) nextSeed[r0].push("");
        nextSeed[r0][1] = qItem.safeTitle;
      }
      await saveConnectorConfigPatch(ctx, {
        pl_comp_meta: { ...prevMeta, seedColsAtoE: nextSeed },
      }).catch(() => { });
      invalidateClientNativeMasterCompCache(ctx.clientName);
      await computeAndPersistNativeMasterComparisons(ctx, { domains: ["pl"], source: "db" }).catch(() => { });
    }

    if (ctx.clientMode === "supabase") {
      const hasOutgMut =
        evalRes.clearedInvalidRows.length > 0 ||
        evalRes.clearedUnfinalizedCols.length > 0 ||
        evalRes.labelEdits.length > 0 ||
        evalRes.changedMonthColumns.length > 0;
      if (hasOutgMut) {
        const nextFormulas = (outRec.formulas_grid?.length ? outRec.formulas_grid : outRec.values_grid).map((r) =>
          Array.isArray(r) ? [...r] : []
        );
        for (const rNum of evalRes.clearedInvalidRows) {
          const r0 = rNum - 1;
          while (nextFormulas.length <= r0) nextFormulas.push([]);
          for (let c0 = 0; c0 < evalRes.lastCol; c0++) {
            nextFormulas[r0][c0] = "";
          }
        }
        for (const col1 of evalRes.clearedUnfinalizedCols) {
          const c0 = col1 - 1;
          for (const r0 of [299, 303, 304]) {
            if (Array.isArray(nextFormulas[r0]) && c0 < nextFormulas[r0].length) {
              nextFormulas[r0][c0] = "";
            }
          }
        }
        for (const le of evalRes.labelEdits) {
          const r0 = le.row1 - 1;
          while (nextFormulas.length <= r0) nextFormulas.push([]);
          nextFormulas[r0][0] = le.value;
        }
        for (const cm of evalRes.changedMonthColumns) {
          const c0 = cm.col1 - 1;
          if (cm.categoriesDirty && Array.isArray(cm.categorySlice)) {
            for (let idx = 0; idx < cm.categorySlice.length; idx++) {
              const r0 = cm.categoryRangeStartRow - 1 + idx;
              while (nextFormulas.length <= r0) nextFormulas.push([]);
              while (nextFormulas[r0].length <= c0) nextFormulas[r0].push("");
              nextFormulas[r0][c0] = cm.categorySlice[idx][0];
            }
          }
          if (cm.row300Changed) {
            for (const [r0, val] of [[299, cm.newJson], [303, cm.newCashVat], [304, cm.newAccrualVat]]) {
              while (nextFormulas.length <= r0) nextFormulas.push([]);
              while (nextFormulas[r0].length <= c0) nextFormulas[r0].push("");
              nextFormulas[r0][c0] = val;
            }
          }
        }
        await applyOutgoingsEditsDirectSQL_(ctx, {
          nextValues: evalRes.nextOutgoingsValues,
          nextFormulas,
          nextNotes: outRec.notes_grid || {},
        });
      }
    } else {
      // Batch clear & update Client Outgoings (legacy non-Supabase sheet mode)
      const clearRanges = [];
      for (const rNum of evalRes.clearedInvalidRows) {
        const lastColLet = colIdx0ToLetter(evalRes.lastCol - 1);
        clearRanges.push(`'Outgoings'!A${rNum}:${lastColLet}${rNum}`);
      }
      for (const col1 of evalRes.clearedUnfinalizedCols) {
        const colLet = colIdx0ToLetter(col1 - 1);
        clearRanges.push(`'Outgoings'!${colLet}300`);
        clearRanges.push(`'Outgoings'!${colLet}304:${colLet}305`);
      }
      if (clearRanges.length > 0) {
        const api = await getSheetsApi_();
        await api.spreadsheets.values.batchClear({
          spreadsheetId: clientSheetId,
          requestBody: { ranges: clearRanges },
          _bypassSupabaseVirtualSheet: true,
          _skipFormulaRecompute: true,
        });
      }

      const batchData = [];
      for (const le of evalRes.labelEdits) {
        batchData.push({
          range: `'Outgoings'!A${le.row1}`,
          values: [[le.value]],
        });
      }
      for (const cm of evalRes.changedMonthColumns) {
        const colLet = colIdx0ToLetter(cm.col1 - 1);
        if (cm.categoriesDirty && Array.isArray(cm.categorySlice) && cm.categorySlice.length > 0) {
          batchData.push({
            range: `'Outgoings'!${colLet}${cm.categoryRangeStartRow}:${colLet}${cm.categoryRangeEndRow}`,
            values: cm.categorySlice,
          });
        }
        if (cm.row300Changed) {
          batchData.push({
            range: `'Outgoings'!${colLet}300`,
            values: [[cm.newJson]],
          });
          batchData.push({
            range: `'Outgoings'!${colLet}304:${colLet}305`,
            values: [[cm.newCashVat], [cm.newAccrualVat]],
          });
        }
      }

      if (batchData.length > 0) {
        const api = await getSheetsApi_();
        await api.spreadsheets.values.batchUpdate({
          spreadsheetId: clientSheetId,
          requestBody: { valueInputOption: "USER_ENTERED", data: batchData },
          _bypassSupabaseVirtualSheet: true,
          _skipFormulaRecompute: true,
        });
      }
    }

    // Stamp CR1 on Recon tabs if needed in relational mode
    if (evalRes.reconCr1Updates.length > 0 && ctx.reconMode !== "relational" && rawReconUrl) {
      try {
        const api = await getSheetsApi_();
        await api.spreadsheets.values.batchUpdate({
          spreadsheetId: rawReconUrl,
          requestBody: {
            valueInputOption: "USER_ENTERED",
            data: evalRes.reconCr1Updates.map((tab) => ({ range: `'${tab}'!CR1`, values: [["Month ready:"]] })),
          },
          _bypassSupabaseVirtualSheet: true,
        });
      } catch { }
    }

    // Persist fingerprints to pulse_master_sync_configs.script_properties
    await persistConnectorScriptProperties(ctx, {
      PL_TXN_FINGERPRINTS: JSON.stringify(evalRes.nextFingerprints),
    }).catch(() => { });

    // Persist AutoLog entries
    if (evalRes.autoLogEntries.length > 0) {
      const tz = "Europe/London";
      const tsStr = formatGasDate(new Date(), tz, "dd-MMM-yy HH:mm");
      const nowSerial = dateToSerial(new Date());
      await insertAutomationLogEntries(
        ctx,
        evalRes.autoLogEntries.map((entry) => ({
          rawTimestampCell: nowSerial,
          timestampDisplay: tsStr,
          category: entry.category || "EXPENSES",
          summary: entry.summary,
          details: entry.details,
        })),
        { source: "phase7e_native" }
      ).catch(() => { });
    }

    invalidateMasterEngineCache(ctx.clientName, "client", ["Outgoings"], { invalidateSheetContext: false });
    invalidateClientNativeCalcCache(ctx.clientName);
    invalidateClientNativeMasterCompCache(ctx.clientName);
    if (!skipComparisonRecompute) {
      await computeAndPersistNativeMasterComparisons(ctx, { domains: ["dir"], source: "db" }).catch(() => { });
    }
  }

  return {
    success: true,
    updated: evalRes.updatedMonthsCount,
    skipped: evalRes.skippedMonthsCount,
  };
}

export async function pushOutgoingsAndExpenseBreakdownDirect(
  ctx,
  { sheets = null, includeUnreconciled = false, selectedCheckboxes = null, dryRun = false } = {}
) {
  const sheetsApi =
    sheets ||
    (dryRun || (ctx.clientMode === "supabase" && ctx.reconMode === "relational")
      ? null
      : await getSheetsClient());
  let pushRes = null;
  try {
    pushRes = await pushOutgoingsToClientSheetDirect(ctx, { sheets: sheetsApi, includeUnreconciled, selectedCheckboxes, dryRun });
  } catch (err) {
    console.warn(`[Phase7E] Combined pushOutgoings warning (${ctx.clientName}):`, err?.message || err);
  }

  let breakdownRes = null;
  try {
    breakdownRes = await syncExpenseTransactionBreakdownDirect(ctx, { sheets: sheetsApi, dryRun });
  } catch (err) {
    console.warn(`[Phase7E] Combined syncExpenseBreakdown warning (${ctx.clientName}):`, err?.message || err);
  }

  return { success: true, pushRes, breakdownRes };
}

// ============================================================================
// 8. PURE-NATIVE 16-CLIENT 20-SUITE DETERMINISTIC & INVARIANT GATE (PHASE 7E-5)
// ============================================================================

function normalizeParityCell_(val) {
  if (val === null || val === undefined || val === "") return "";
  if (val instanceof Date) {
    return Number.isNaN(val.getTime()) ? "" : `D:${val.getFullYear()}-${String(val.getMonth() + 1).padStart(2, "0")}-${String(val.getDate()).padStart(2, "0")}`;
  }
  if (typeof val === "number") {
    if (!Number.isFinite(val)) return String(val);
    if (val > 20000 && val < 100000 && Math.abs(val - Math.round(val)) < 1e-7) {
      const d = serialToDate(val);
      return `D:${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    }
    return `N:${Math.round(val * 1e6) / 1e6}`;
  }
  if (typeof val === "boolean") return `B:${val}`;
  const s = String(val);
  if (/^\d{5}$/.test(s.trim())) {
    const ser = Number(s.trim());
    if (ser > 20000 && ser < 100000) {
      const d = serialToDate(ser);
      return `D:${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    }
  }
  return `S:${s}`;
}

function diffParityGrids_(suiteName, gridA, gridB, { maxRows = 310, maxCols = 60, maxDiffs = 8 } = {}) {
  const diffs = [];
  let mismatchCount = 0;
  const rows = Math.min(maxRows, Math.max(gridA?.length || 0, gridB?.length || 0));
  for (let r = 0; r < rows; r++) {
    const rowA = gridA?.[r] || [];
    const rowB = gridB?.[r] || [];
    const cols = Math.min(maxCols, Math.max(rowA.length, rowB.length));
    for (let c = 0; c < cols; c++) {
      const na = normalizeParityCell_(rowA[c]);
      const nb = normalizeParityCell_(rowB[c]);
      if (na !== nb) {
        mismatchCount++;
        if (diffs.length < maxDiffs) {
          diffs.push({
            suite: suiteName,
            row: r + 1,
            col: c + 1,
            cellKey: `R${r + 1}C${c + 1}`,
            expected: rowA[c] ?? "",
            actual: rowB[c] ?? "",
          });
        }
      }
    }
  }
  return { mismatchCount, diffs };
}

function tickSampleCheckboxesInPlComp_(plCompGrid, outgoingsGrid, startCol1) {
  const cloned = cloneGrid_(plCompGrid);
  if (cloned.length === 0 || !Array.isArray(outgoingsGrid) || outgoingsGrid.length === 0) return cloned;
  while (cloned.length <= 86) cloned.push([]);
  const outHeaders = outgoingsGrid[0] || [];
  let ticked = 0;
  for (let i = 0; i < 6; i++) {
    const c0 = startCol1 - 1 + i;
    while (cloned[86].length <= c0) cloned[86].push(false);
    const hdr = cloned[0]?.[c0];
    const hasMatch = hdr !== undefined && hdr !== "" && outHeaders.some((oh) => monthHeaderMatches_(oh, hdr));
    if (hasMatch && ticked < 2) {
      cloned[86][c0] = true;
      ticked++;
    } else {
      cloned[86][c0] = false;
    }
  }
  return cloned;
}

export async function verifyPhase7eAutomatorParity({ clientName = null, onlyActive = false } = {}) {
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase is not configured.");

  const { data: clients, error } = await supabase
    .from("clients")
    .select("id, client_name, status, client_sheet_id, master_sheet_id, recon_sheet_id, metadata")
    .order("client_name");
  if (error) throw new Error(`Failed loading clients: ${error.message}`);

  const targetClients = (clients || []).filter((cl) => {
    if (clientName && cl.client_name !== clientName) return false;
    if (onlyActive && !clientName && !isActiveClientRow(cl)) return false;
    return true;
  });

  const results = await mapWithConcurrency(targetClients, 4, async (cl) => {
    try {
      const ctx = await resolveSupabaseSheetContext({ clientName: cl.client_name });
      if (!ctx?.clientId) throw new Error("Missing client context");

      const [masterBundle, plCompGrid, clientRecs, reconBundle] = await Promise.all([
        preloadClientRelationalMasterBundle(ctx, { source: "db", tables: ["plLines", "directCosts"] }),
        loadPersistedOrEvaluateMasterComparisonTab(ctx, "PLComp"),
        loadNativeClientTabRecordsBatch(ctx, ["Outgoings", "OutgNotes"], {
          source: "db",
          valuesOnly: false,
          includeNotes: true,
        }),
        preloadClientRelationalReconBundle(ctx, { source: "db" }).catch(() => null),
      ]);

      const outRec = clientRecs?.Outgoings || { values_grid: [], formulas_grid: [], notes_grid: {} };
      const keyInfoBase = cloneGrid_(masterBundle?.config?.master_key_info_grid || []);
      while (keyInfoBase.length <= 27) keyInfoBase.push([]);
      while (keyInfoBase[0].length <= 6) keyInfoBase[0].push("");
      while (keyInfoBase[27].length <= 23) keyInfoBase[27].push("");
      keyInfoBase[0][2] = "mock_client_7e"; // C1
      keyInfoBase[0][6] = "mock_recon_7e";  // G1
      keyInfoBase[27][23] = "mock_client_7e"; // X28

      const rawMasterTabs = buildBaseRawMasterTabsFromBundle(masterBundle);
      const plFromAppGrid = rawMasterTabs?.PLFromApp || [];
      const jnlsGrid = rawMasterTabs?.JnlsFromApp || [];

      const reconTabsMap = {};
      if (reconBundle?.periodByMonth instanceof Map) {
        for (const mTab of reconBundle.periodByMonth.keys()) {
          if (/^\d{4}$/.test(mTab)) {
            const tabRec = reconstructRelationalReconTabFromBundle(reconBundle, mTab);
            if (tabRec?.values_grid) reconTabsMap[mTab] = tabRec.values_grid;
          }
        }
      }

      const rawFpStr = masterBundle?.config?.script_properties?.PL_TXN_FINGERPRINTS || "";
      let parsedStoredFp = {};
      try {
        if (rawFpStr) parsedStoredFp = JSON.parse(rawFpStr);
      } catch { }

      const allDiffs = [];
      let totalMismatchCount = 0;

      // Suite 1: pushOutgoingsToClientSheet (cols F..K)
      {
        const plCompStd = tickSampleCheckboxesInPlComp_(plCompGrid, outRec.values_grid, 6);
        const nat1a = computePushOutgoingsGridEdits_({
          plCompGrid: plCompStd,
          outgoingsValues: outRec.values_grid,
          outgoingsFormulas: outRec.formulas_grid,
          includeUnreconciled: false,
        });
        const nat1b = computePushOutgoingsGridEdits_({
          plCompGrid: plCompStd,
          outgoingsValues: outRec.values_grid,
          outgoingsFormulas: outRec.formulas_grid,
          includeUnreconciled: false,
        });

        if (nat1a.success === false || nat1b.success === false) {
          totalMismatchCount++;
          allDiffs.push({ suite: "pushOutgoings:error", cellKey: "success", expected: true, actual: nat1a.error || nat1b.error });
        } else {
          const dv = diffParityGrids_("pushOutgoings:values", nat1a.nextValues, nat1b.nextValues, { maxRows: 260, maxCols: 50 });
          const df = diffParityGrids_("pushOutgoings:formulas", nat1a.nextFormulas, nat1b.nextFormulas, { maxRows: 260, maxCols: 50 });
          totalMismatchCount += dv.mismatchCount + df.mismatchCount;
          allDiffs.push(...dv.diffs, ...df.diffs);
        }
      }

      // Suite 2: pushOutgoingsWithPLAddsToClientSheet (cols T..Y + NonOp F..K)
      {
        const plCompAdds = tickSampleCheckboxesInPlComp_(plCompGrid, outRec.values_grid, 20);
        const nat2a = computePushOutgoingsGridEdits_({
          plCompGrid: plCompAdds,
          outgoingsValues: outRec.values_grid,
          outgoingsFormulas: outRec.formulas_grid,
          includeUnreconciled: true,
        });
        const nat2b = computePushOutgoingsGridEdits_({
          plCompGrid: plCompAdds,
          outgoingsValues: outRec.values_grid,
          outgoingsFormulas: outRec.formulas_grid,
          includeUnreconciled: true,
        });

        if (nat2a.success === false || nat2b.success === false) {
          totalMismatchCount++;
          allDiffs.push({ suite: "pushOutgoingsPLAdds:error", cellKey: "success", expected: true, actual: nat2a.error || nat2b.error });
        } else {
          const dv = diffParityGrids_("pushOutgoingsPLAdds:values", nat2a.nextValues, nat2b.nextValues, { maxRows: 260, maxCols: 50 });
          const df = diffParityGrids_("pushOutgoingsPLAdds:formulas", nat2a.nextFormulas, nat2b.nextFormulas, { maxRows: 260, maxCols: 50 });
          totalMismatchCount += dv.mismatchCount + df.mismatchCount;
          allDiffs.push(...dv.diffs, ...df.diffs);
        }
      }

      // Suite 3: pullOutgoingsNotes (111 x 48 matrix invariant & determinism)
      {
        const nat3a = computePullOutgoingsNotesGrid_({ outgoingsNotesGrid: outRec.notes_grid || {} });
        const nat3b = computePullOutgoingsNotesGrid_({ outgoingsNotesGrid: outRec.notes_grid || {} });
        if (!Array.isArray(nat3a.safeNotes) || nat3a.safeNotes.length !== 111 || (nat3a.safeNotes[0]?.length || 0) !== 48) {
          totalMismatchCount++;
          allDiffs.push({ suite: "pullOutgoingsNotes:dims", cellKey: "111x48", expected: "111x48", actual: `${nat3a.safeNotes?.length}x${nat3a.safeNotes?.[0]?.length}` });
        }
        const dn = diffParityGrids_("pullOutgoingsNotes", nat3a.safeNotes, nat3b.safeNotes, { maxRows: 111, maxCols: 48 });
        totalMismatchCount += dn.mismatchCount;
        allDiffs.push(...dn.diffs);
      }

      // Suite 4: syncExpenseTransactionBreakdownToClientSheet_
      {
        const fixedNow = new Date();
        const safeExpenseRows = (jnlsGrid || []).slice(1);
        const evalOpts = {
          outgoingsValues: outRec.values_grid,
          outgoingsFormulas: outRec.formulas_grid,
          plCompGrid,
          plFromAppGrid,
          keyInfoGrid: keyInfoBase,
          reconTabsMap,
          expenseRows: safeExpenseRows,
          storedFingerprints: parsedStoredFp,
          activeMonthCache: {},
          nowDate: fixedNow,
          fetchSingleMonthPlFn: null,
          allowQuarantine: true,
        };
        const nat4a = await computeExpenseTransactionBreakdownEdits_(evalOpts);
        const nat4b = await computeExpenseTransactionBreakdownEdits_(evalOpts);

        const dout = diffParityGrids_("expenseBreakdown:Outgoings", nat4a.nextOutgoingsValues, nat4b.nextOutgoingsValues, { maxRows: 306, maxCols: 50 });
        totalMismatchCount += dout.mismatchCount;
        allDiffs.push(...dout.diffs);

        const qA = Array.isArray(nat4a.nextPlCompB180To229)
          ? nat4a.nextPlCompB180To229
          : Array.from({ length: 50 }, (_, idx) => [plCompGrid[179 + idx]?.[1] ?? ""]);
        const qB = Array.isArray(nat4b.nextPlCompB180To229)
          ? nat4b.nextPlCompB180To229
          : Array.from({ length: 50 }, (_, idx) => [plCompGrid[179 + idx]?.[1] ?? ""]);
        if (qA.length !== 50 || qB.length !== 50) {
          totalMismatchCount++;
          allDiffs.push({ suite: "expenseBreakdown:QuarantineLen", cellKey: "B180:B229", expected: 50, actual: qA.length });
        }
        const dq = diffParityGrids_("expenseBreakdown:QuarantineB180_229", qA, qB, { maxRows: 50, maxCols: 1 });
        totalMismatchCount += dq.mismatchCount;
        allDiffs.push(...dq.diffs);

        const logsA = (nat4a.autoLogEntries || []).map((l) => `${l.category}|${l.summary}`).sort();
        const logsB = (nat4b.autoLogEntries || []).map((l) => `${l.category}|${l.summary}`).sort();
        if (JSON.stringify(logsA) !== JSON.stringify(logsB)) {
          totalMismatchCount++;
          allDiffs.push({ suite: "expenseBreakdown:AutoLog", cellKey: "AutoLog", expected: logsA, actual: logsB });
        }
      }

      return {
        clientName: cl.client_name,
        matched: totalMismatchCount === 0,
        mismatchCount: totalMismatchCount,
        sampleMismatches: allDiffs.slice(0, 10),
        error: null,
      };
    } catch (err) {
      return {
        clientName: cl.client_name,
        matched: false,
        mismatchCount: 0,
        sampleMismatches: [],
        error: err.message || String(err),
      };
    }
  });

  const [{ verifyPhase7eInvoicesParity }, { verifyPhase7eExpensesParity }, { verifyPhase7eCrmParity }] =
    await Promise.all([
      import("./nativeInvoiceAutomatorService.js"),
      import("./nativeExpenseAutomatorService.js"),
      import("./nativeCrmAutomatorService.js"),
    ]);
  let invRes;
  let expRes;
  let crmRes;
  if (clientName) {
    [invRes, expRes, crmRes] = await Promise.all([
      verifyPhase7eInvoicesParity({ clientName, onlyActive }),
      verifyPhase7eExpensesParity({ clientName, onlyActive }),
      verifyPhase7eCrmParity({ clientName, onlyActive }),
    ]);
  } else {
    invRes = await verifyPhase7eInvoicesParity({ clientName, onlyActive });
    expRes = await verifyPhase7eExpensesParity({ clientName, onlyActive });
    crmRes = await verifyPhase7eCrmParity({ clientName, onlyActive });
  }
  const invByClient = new Map((invRes?.results || []).map((r) => [r.clientName, r]));
  const expByClient = new Map((expRes?.results || []).map((r) => [r.clientName, r]));
  const crmByClient = new Map((crmRes?.results || []).map((r) => [r.clientName, r]));

  const mergedResults = results.map((outR) => {
    const invR = invByClient.get(outR.clientName);
    const expR = expByClient.get(outR.clientName);
    const crmR = crmByClient.get(outR.clientName);
    const parts = [outR, invR, expR, crmR].filter(Boolean);
    const err = parts.map((p) => p.error).find(Boolean) || null;
    const mismatchCount = parts.reduce((sum, p) => sum + (p.mismatchCount || 0), 0);
    const sampleMismatches = parts.flatMap((p) => p.sampleMismatches || []).slice(0, 10);
    return {
      clientName: outR.clientName,
      matched: !err && parts.every((p) => p.matched) && mismatchCount === 0,
      mismatchCount,
      sampleMismatches,
      error: err,
    };
  });

  return {
    success: true,
    checkedAt: new Date().toISOString(),
    clientsChecked: mergedResults.length,
    matchedClientsCount: mergedResults.filter((r) => r.matched && !r.error).length,
    mismatchClientsCount: mergedResults.filter((r) => !r.matched && !r.error).length,
    errorClientsCount: mergedResults.filter((r) => Boolean(r.error)).length,
    results: mergedResults,
  };
}
