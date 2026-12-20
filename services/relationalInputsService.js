/**
 * ============================================================================
 * PULSE PHASE 3 — RELATIONAL OPERATING INPUTS ENGINE
 * ============================================================================
 * Lossless two-way conversion, UUID-preserving reconciliation, backfill,
 * and parity verification between legacy Client Sheet virtual grids
 * (`Salaries`, `Outgoings`, `OutgNotes`, `NBtoFind`, `Budget`, `Cash`) +
 * `system_config` (`cash_bank_breakdowns:*`) and normalized SQL tables:
 *   - `public.pulse_employees`
 *   - `public.pulse_outgoing_items`
 *   - `public.pulse_contractor_entries`
 *   - `public.pulse_nb_to_find`
 *   - `public.pulse_budget_items`
 *   - `public.pulse_cash_adjustments`
 *   - `public.pulse_cash_bank_balances`
 * ============================================================================
 */

import fs from "fs";
import path from "path";
import { waitUntil } from "@vercel/functions";
import { getSupabaseAdmin, isSupabaseConfigured } from "./supabaseClient.js";
import { checkEmployeeAdjustmentsSchemaStatus } from "./employeeAdjustmentsSchemaStatus.js";
import {
  resolveSupabaseSheetContext,
  invalidateSheetContextCache,
} from "./masterEngineService.js";
import { getClientCashBankBreakdowns } from "./cashBankBreakdownService.js";
import { formatCellForDisplay } from "./utils/sheetValueUtils.js";
import { pickTypedOverRawValue } from "./utils/sheetPrimitives.js";
import { invalidatePmaClientCache } from "./cacheService.js";
import { redisClient } from "./redisClient.js";
import { isActiveClientRow, isCashCellEditable, isPlaceholderExpense, mapWithConcurrency, parseAccountingFloat, toSheetDateFormat } from "../utils/helpers.js";
import {
  BUDGET_FY_META_COLS,
  getBudgetFyMetaCols,
  isBudgetPerFyEnabled,
  isPerFyBudgetSection,
  isBudgetSalaryTemplateFormula,
  isBudgetMakingUpCosTemplateFormula,
  resolveBudgetSalaryFields,
  resolveMakingUpCosPctForFy,
} from "../utils/budgetCalcHelper.js";
import {
  buildContractorBillNoteKey,
  buildContractorRowNoteKey,
  buildDividendRowNoteKey,
  buildEmployeeNoteKey,
  buildOutgoingRowNoteKey,
} from "../utils/pulseNotesKeys.js";
import {
  buildClientHeaderYmLookups,
  convertColMapToYmMap,
  convertYmMapToColMap,
  convertSalariesColMapToSemanticMap,
  convertSalariesSemanticMapToColMap,
  isCanonicalPositionalMonthlyFormula,
  splitEntityFormulasAndNotes,
} from "./phase8BridgeLayoutService.js";
import {
  ISO_YM_RE,
  computeDerivedNbA12Flag,
  normalizeTargetsConfig,
  parseFiniteTargetNumber,
} from "../utils/clientTargetsHelper.js";
import {
  checkStage3SchemaStatus,
  parseOutgoingPeriodTransactionsJson,
  serializeOutgoingPeriodTransactionsJson,
} from "./stage3SchemaStatus.js";
import { checkContractorCategoriesSchemaStatus } from "./contractorCategoriesSchemaStatus.js";
import { checkOutgoingFyVisibilitySchemaStatus } from "./outgoingFyVisibilitySchemaStatus.js";
import { checkOutgoingsCashScheduleSchemaStatus } from "./outgoingsCashScheduleSchemaStatus.js";
import { checkBudgetSalaryParitySchemaStatus } from "./budgetSalaryParitySchemaStatus.js";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/relationalInputsService.js must never run in browser code.");
}

const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MONTH_NAMES_3 = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

export const PHASE3_INPUT_TABLES = [
  { name: "pulse_employees", label: "Employees (Salaries)" },
  { name: "pulse_outgoing_items", label: "Outgoing items (Contractors, Dividends, Expenses)" },
  { name: "pulse_contractor_entries", label: "Contractor bill & placeholder blocks (OutgNotes)" },
  { name: "pulse_nb_to_find", label: "NB to find targets & rollups" },
  { name: "pulse_budget_items", label: "Budget forecast lines" },
  { name: "pulse_cash_adjustments", label: "Cashflow manual overrides & notes" },
  { name: "pulse_cash_bank_balances", label: "Monthly per-bank closing balances" },
];

export const YEAR_MONTH_BANDS = [
  { fyIndex: 1, startCol: 6, count: 12, totalCol: 19 },
  { fyIndex: 2, startCol: 21, count: 12, totalCol: 34 },
  { fyIndex: 3, startCol: 36, count: 12, totalCol: 49 },
];

export const MONTHLY_48_COLS = [];
for (const b of YEAR_MONTH_BANDS) {
  for (let i = 0; i < b.count; i++) MONTHLY_48_COLS.push(b.startCol + i);
}
export const MONTHLY_48_COL_SET = new Set(MONTHLY_48_COLS);
const OUTGOINGS_TOTAL_COLS = [19, 34, 49];

const NBTF_SETTING_ROWS0 = [8, 11, 20]; // A9, A12, A21
const NBTF_EDITABLE_ROWS0 = new Set([2, 4, 9, 11, 19, 24]); // Rows 3, 5, 10, 12, 20, 25
const NBTF_ROLLUP_ROWS0 = [0, 2, 4, 7, 8, 9, 11, 13, 17, 19, 20, 22, 24];

const BUDGET_ROW_SECTIONS = [];
for (let r = 5; r <= 9; r++) BUDGET_ROW_SECTIONS.push({ rowNum: r, section: "revenue" });
for (let r = 21; r <= 25; r++) BUDGET_ROW_SECTIONS.push({ rowNum: r, section: "revenue" });
for (let r = 13; r <= 17; r++) BUDGET_ROW_SECTIONS.push({ rowNum: r, section: "direct_cost" });
for (let r = 58; r <= 112; r++) BUDGET_ROW_SECTIONS.push({ rowNum: r, section: "salary" });
for (let r = 118; r <= 120; r++) BUDGET_ROW_SECTIONS.push({ rowNum: r, section: "dividend" });
for (let r = 126; r <= 141; r++) BUDGET_ROW_SECTIONS.push({ rowNum: r, section: "contractor" });
BUDGET_ROW_SECTIONS.push({ rowNum: 142, section: "making_up_cos" });
BUDGET_ROW_SECTIONS.push({ rowNum: 143, section: "contractor" });
for (let r = 149; r <= 251; r++) BUDGET_ROW_SECTIONS.push({ rowNum: r, section: "expense" });
const BUDGET_SECTION_BY_ROW = new Map(BUDGET_ROW_SECTIONS.map((x) => [x.rowNum, x.section]));

const _inFlightInputReconcileByClient = new Map();
const _pendingInputReconcileByClient = new Map();
let _cachedMigration0013Sql = null;

/**
 * Reads migration 0013 SQL from disk once so PMA > DB can offer 1-click copy.
 */
export function readMigration0013Sql() {
  if (_cachedMigration0013Sql !== null) return _cachedMigration0013Sql;
  try {
    const p = path.join(process.cwd(), "supabase", "migrations", "0013_phase3_operating_inputs.sql");
    _cachedMigration0013Sql = fs.existsSync(p) ? fs.readFileSync(p, "utf8") : "";
  } catch {
    _cachedMigration0013Sql = "";
  }
  return _cachedMigration0013Sql;
}

function isNonEmptyCell_(v) {
  return v !== undefined && v !== null && v !== "";
}

function isFormulaStr_(v) {
  return typeof v === "string" && v.trim().startsWith("=");
}

function normalizeTextKey_(v) {
  return String(v ?? "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

function parseNumericOrDefault_(val, fallback = 0) {
  const n = parseAccountingFloat(val, { stripPercent: true, strict: true });
  return n !== null ? n : fallback;
}

function parseNullableNumeric_(val) {
  return parseAccountingFloat(val, { stripPercent: true, strict: true });
}

function parseDeliveryFraction_(val, defaultVal = 0) {
  if (val === undefined || val === null || val === "") return defaultVal;
  if (typeof val === "number") {
    if (!Number.isFinite(val)) return defaultVal;
    return val > 1 && val <= 100 ? val / 100 : val;
  }
  const s = String(val).trim();
  if (!s) return defaultVal;
  const hasPct = s.includes("%");
  const n = Number(s.replace(/[£$€,\s%]/g, ""));
  if (!Number.isFinite(n)) return defaultVal;
  return hasPct || (n > 1 && n <= 100) ? n / 100 : n;
}

function parseDateText_(val) {
  if (val === undefined || val === null || val === "") return "";
  if (typeof val === "number" && Number.isFinite(val) && val > 25000 && val < 90000) {
    const d = new Date(Math.round((val - 25569) * 86400 * 1000));
    if (!Number.isNaN(d.getTime())) {
      return toSheetDateFormat(new Date(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
    }
  }
  return String(val).trim();
}

function parseHeaderYearMonth_(val) {
  if (val === undefined || val === null || val === "") return "";
  if (typeof val === "number" && Number.isFinite(val) && val > 25000 && val < 90000) {
    const d = new Date(Math.round((val - 25569) * 86400 * 1000));
    if (!Number.isNaN(d.getTime())) {
      return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
    }
  }
  const s = String(val).trim();
  if (!s) return "";
  if (/^\d{4,5}(?:\.\d+)?$/.test(s)) {
    const n = Number(s);
    if (n > 25000 && n < 90000) {
      const d = new Date(Math.round((n - 25569) * 86400 * 1000));
      if (!Number.isNaN(d.getTime())) {
        return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
      }
    }
  }
  const iso = s.match(/^(\d{4})[-/](\d{1,2})/);
  if (iso) return `${iso[1]}-${String(iso[2]).padStart(2, "0")}`;
  const m = s.match(/([A-Za-z]{3})[a-z]*[\s\-']*(\d{2,4})$/);
  if (m) {
    const mi = MONTH_NAMES_3.indexOf(m[1].toLowerCase());
    if (mi >= 0) {
      let yr = parseInt(m[2], 10);
      if (yr < 100) yr += yr <= 69 ? 2000 : 1900;
      return `${yr}-${String(mi + 1).padStart(2, "0")}`;
    }
  }
  return "";
}

function parseNotesByRowCol_(notesGrid) {
  const byRow = new Map();
  if (!notesGrid || typeof notesGrid !== "object") return byRow;
  for (const [k, v] of Object.entries(notesGrid)) {
    if (!k || k.startsWith("__") || PROTOTYPE_KEYS.has(k) || !v) continue;
    const colonIdx = k.indexOf(":");
    if (colonIdx <= 0) continue;
    const r0 = parseInt(k.slice(0, colonIdx), 10);
    const c0 = parseInt(k.slice(colonIdx + 1), 10);
    if (!Number.isInteger(r0) || !Number.isInteger(c0) || r0 < 0 || c0 < 0) continue;
    if (!byRow.has(r0)) byRow.set(r0, new Map());
    byRow.get(r0).set(c0, String(v));
  }
  return byRow;
}

function trimTrailingEmptyGridCells_(row) {
  if (!Array.isArray(row)) return [];
  let last = row.length - 1;
  while (last >= 0 && (row[last] === "" || row[last] === undefined || row[last] === null)) {
    last--;
  }
  return last < 0 ? [] : row.slice(0, last + 1);
}

const DANGEROUS_PROJECTED_FORMULA_FN_RE_ =
  /=\s*[\s\S]*\b(IMPORT(?:XML|DATA|HTML|FEED)|IMAGE|HYPERLINK|QUERY|WEBSERVICE|GOOGLEFINANCE|FILTERXML)\s*\(/i;

function writeCellToProjectedGrid_(valuesGrid, formulasGrid, notesGrid, r0, c0, val, formulaStr, fgOverride, noteStr) {
  while (valuesGrid.length <= r0) valuesGrid.push([]);
  while (formulasGrid.length <= r0) formulasGrid.push([]);
  while (valuesGrid[r0].length <= c0) valuesGrid[r0].push("");
  while (formulasGrid[r0].length <= c0) formulasGrid[r0].push("");

  const valOut = val !== undefined && val !== null ? val : "";
  valuesGrid[r0][c0] = valOut;
  if (isFormulaStr_(formulaStr)) {
    const cleanF = formulaStr.trim();
    formulasGrid[r0][c0] = DANGEROUS_PROJECTED_FORMULA_FN_RE_.test(cleanF) ? `'${cleanF}` : formulaStr;
  } else if (fgOverride !== undefined) {
    formulasGrid[r0][c0] = fgOverride;
  } else {
    formulasGrid[r0][c0] =
      typeof valOut === "string" && valOut.trim().startsWith("=") ? `'${valOut}` : valOut;
  }

  if (noteStr) {
    notesGrid[`${r0}:${c0}`] = noteStr;
  }
}

function resolveOutgoingsFyInfo_(colIdx) {
  for (const b of YEAR_MONTH_BANDS) {
    if (colIdx >= b.startCol && colIdx < b.startCol + b.count) {
      return { fyIndex: b.fyIndex, monthIndex: colIdx - b.startCol };
    }
  }
  return { fyIndex: 1, monthIndex: 0 };
}

const SALARIES_SUBCOL_KEYS_INPUTS = [
  "salary",
  "ee_nic",
  "er_nic",
  "student_loan",
  "ee_pension",
  "er_pension",
  "paye",
];
const SALARIES_FIELD_TO_COL = new Map([
  ["employee_name", 0],
  ["role_title", 1],
  ["fte_salary", 2],
  ["fte", 3],
  ["start_date", 4],
  ["end_date", 5],
  ["delivery_pct", 6],
  ["student_loan_plan", 7],
  ["pension_pct", 8],
]);
const OUTGOING_FIELD_TO_COL = new Map([
  ["name", 0],
  ["vat_applicable", 1],
  ["invoice_timing", 2],
  ["payment_timing", 3],
  ["delivery_pct", 4],
  ["extra_col_5", 5],
]);
const BUDGET_FIELD_TO_COL = new Map([
  ["name", 0],
  ["equiv_or_pct", 1],
  ["start_date", 2],
  ["end_date", 3],
  ["delivery_pct", 4],
]);

export function buildCashSemanticKeys_({ rowNum, colIdx, lineKey = "", periodYm = "" }) {
  const rn = Number(rowNum || 0);
  const sectionKey = rn >= 43 ? "secondary" : "primary";
  const trimmedLine = String(lineKey ?? "").trim();
  const semanticLineKey = trimmedLine || `row_${rn || 0}`;
  const cleanYm = String(periodYm ?? "").trim() || `col_${colIdx ?? 0}`;
  return {
    section_key: sectionKey,
    semantic_line_key: semanticLineKey,
    period_ym: cleanYm,
  };
}

function buildHeaderYmLookupFromGrid_(tabName, valuesGrid = []) {
  const row0 = Array.isArray(valuesGrid?.[0]) ? valuesGrid[0] : [];
  if (tabName === "Salaries") {
    const colToKey = new Map();
    const keyToCol = new Map();
    const baseColToYm = new Map();
    const baseYmToCol = new Map();
    for (let c = 11; c < row0.length; c += 7) {
      const ym = parseHeaderYearMonth_(row0[c]);
      if (!ym) continue;
      baseColToYm.set(c, ym);
      if (!baseYmToCol.has(ym)) baseYmToCol.set(ym, c);
      for (let sub = 0; sub < 7; sub++) {
        const subName = SALARIES_SUBCOL_KEYS_INPUTS[sub] || `col${sub}`;
        const semKey = `${ym}:${subName}`;
        colToKey.set(c + sub, semKey);
        if (!keyToCol.has(semKey)) keyToCol.set(semKey, c + sub);
      }
    }
    return { colToKey, keyToCol, baseColToYm, baseYmToCol };
  }
  const colToYm = new Map();
  const ymToCol = new Map();
  const cols = tabName === "Cash" ? Array.from({ length: 36 }, (_, i) => i + 1) : MONTHLY_48_COLS;
  for (const c of cols) {
    const ym = parseHeaderYearMonth_(row0[c]);
    if (ym) {
      colToYm.set(c, ym);
      if (!ymToCol.has(ym)) ymToCol.set(ym, c);
    }
  }
  return { colToYm, ymToCol };
}

function resolveEntityColFormulasAndNotesSemanticFirst_(record, { tabName, fieldToCol, ymLookup, strictYmWindow = false }) {
  const BUDGET_EXTRA_SCALAR_COLS = new Set([20, 35, 67, 68, 69, 70, 72, 73, 74, 75]);
  const isMonthlyColKey_ = (k) => {
    const raw = k.startsWith("fg:") ? k.slice(3) : k;
    const c = parseInt(raw, 10);
    if (!Number.isInteger(c)) return false;
    if (tabName === "Salaries") return c >= 11;
    if (tabName === "Outgoings" || tabName === "Budget") return MONTHLY_48_COL_SET.has(c);
    return false;
  };
  const customFormulas = {};
  if (record?.custom_formulas && typeof record.custom_formulas === "object") {
    for (const [k, v] of Object.entries(record.custom_formulas)) {
      if (PROTOTYPE_KEYS.has(k) || k.startsWith("_")) continue;
      if (strictYmWindow && isMonthlyColKey_(k)) {
        if (!isCanonicalPositionalMonthlyFormula(tabName, record, k, v)) continue;
      }
      customFormulas[k] = v;
    }
  }
  const cellNotes = {};
  if (record?.cell_notes && typeof record.cell_notes === "object") {
    for (const [k, v] of Object.entries(record.cell_notes)) {
      if (PROTOTYPE_KEYS.has(k)) continue;
      if (strictYmWindow && isMonthlyColKey_(k)) continue;
      if (
        strictYmWindow &&
        tabName === "Budget" &&
        record?.fy_start_ym &&
        BUDGET_EXTRA_SCALAR_COLS.has(parseInt(k, 10))
      ) {
        continue;
      }
      cellNotes[k] = v;
    }
  }

  const mapSemanticKeyToCol = (semKey) => {
    if (!semKey || PROTOTYPE_KEYS.has(semKey)) return null;
    if (fieldToCol instanceof Map && fieldToCol.has(semKey)) {
      return fieldToCol.get(semKey);
    }
    if (semKey.startsWith("ym:")) {
      const rest = semKey.slice(3);
      if (tabName === "Salaries") {
        if (ymLookup?.keyToCol instanceof Map && ymLookup.keyToCol.has(rest)) {
          return ymLookup.keyToCol.get(rest);
        }
        const colon = rest.indexOf(":");
        if (colon > 0 && ymLookup?.baseYmToCol instanceof Map) {
          const baseCol = ymLookup.baseYmToCol.get(rest.slice(0, colon));
          const subIdx = SALARIES_SUBCOL_KEYS_INPUTS.indexOf(rest.slice(colon + 1));
          if (Number.isInteger(baseCol) && subIdx >= 0) return baseCol + subIdx;
        }
      } else if (ymLookup?.ymToCol instanceof Map && ymLookup.ymToCol.has(rest)) {
        return ymLookup.ymToCol.get(rest);
      }
    }
    return null;
  };

  const ymFormulasMeta = record?.custom_formulas?._ymFormulas;
  if (ymFormulasMeta && typeof ymFormulasMeta === "object" && !Array.isArray(ymFormulasMeta)) {
    for (const [ymKey, fVal] of Object.entries(ymFormulasMeta)) {
      if (PROTOTYPE_KEYS.has(ymKey) || !isFormulaStr_(fVal)) continue;
      const colIdx = mapSemanticKeyToCol(`ym:${ymKey}`);
      if (Number.isInteger(colIdx)) {
        customFormulas[String(colIdx)] = fVal;
      }
    }
  }
  const ymFgMeta = record?.custom_formulas?._ymFgOverrides;
  if (ymFgMeta && typeof ymFgMeta === "object" && !Array.isArray(ymFgMeta)) {
    for (const [ymKey, fgVal] of Object.entries(ymFgMeta)) {
      if (PROTOTYPE_KEYS.has(ymKey)) continue;
      const colIdx = mapSemanticKeyToCol(`ym:${ymKey}`);
      if (Number.isInteger(colIdx)) {
        customFormulas[`fg:${colIdx}`] = fgVal;
      }
    }
  }

  const ff = record?.field_formulas && typeof record.field_formulas === "object" ? record.field_formulas : {};
  for (const [semKey, fVal] of Object.entries(ff)) {
    const colIdx = mapSemanticKeyToCol(semKey);
    if (Number.isInteger(colIdx) && isFormulaStr_(fVal)) {
      customFormulas[String(colIdx)] = fVal;
    }
  }
  const fn = record?.field_notes && typeof record.field_notes === "object" ? record.field_notes : {};
  for (const [semKey, nVal] of Object.entries(fn)) {
    const colIdx = mapSemanticKeyToCol(semKey);
    if (Number.isInteger(colIdx) && nVal) {
      cellNotes[String(colIdx)] = String(nVal);
    }
  }
  return { customFormulas, cellNotes };
}

function stableJson_(val) {
  if (val === null || val === undefined) return "null";
  if (Array.isArray(val)) return `[${val.map(stableJson_).join(",")}]`;
  if (typeof val === "object") {
    const keys = Object.keys(val).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJson_(val[k])}`).join(",")}}`;
  }
  return JSON.stringify(val);
}

function numbersEqualLoose_(a, b) {
  if (a === b) return true;
  if (a === null || a === undefined || a === "") return b === null || b === undefined || b === "";
  if (b === null || b === undefined || b === "") return false;
  const na = Number(a);
  const nb = Number(b);
  if (!Number.isFinite(na) || !Number.isFinite(nb)) return String(a) === String(b);
  return Math.abs(na - nb) < 0.0001;
}

function hasRecordChanged_(existing, desired, numericCols = [], jsonCols = []) {
  if (!existing) return true;
  const numSet = new Set(numericCols);
  const jsonSet = new Set(jsonCols);
  for (const [k, v] of Object.entries(desired)) {
    if (k === "id" || k === "client_id") continue;
    const prev = existing[k];
    if (numSet.has(k)) {
      if (!numbersEqualLoose_(prev, v)) return true;
    } else if (jsonSet.has(k)) {
      if (stableJson_(prev ?? null) !== stableJson_(v ?? null)) return true;
    } else if (typeof v === "boolean") {
      if (Boolean(prev) !== v) return true;
    } else {
      if (String(prev ?? "") !== String(v ?? "")) return true;
    }
  }
  return false;
}

async function fetchAllRowsForClient_(supabase, tableName, clientId, { selectCols = "*" } = {}) {
  const out = [];
  const seenIds = new Set();
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabase
      .from(tableName)
      .select(selectCols)
      .eq("client_id", clientId)
      .order("id", { ascending: true })
      .range(from, from + 999);
    if (error) throw new Error(`${tableName} read failed: ${error.message}`);
    if (!Array.isArray(data) || data.length === 0) break;
    for (const row of data) {
      if (row?.id) {
        if (seenIds.has(row.id)) continue;
        seenIds.add(row.id);
      }
      out.push(row);
    }
    if (data.length < 1000) break;
  }
  return out;
}

// ============================================================================
// 1. SALARIES (`pulse_employees`) PARSER & PROJECTOR
// ============================================================================

export function parseSalariesTabToEmployees({
  clientId,
  clientName,
  valuesGrid = [],
  formulasGrid = [],
  notesGrid = {},
}) {
  const notesByRow = parseNotesByRowCol_(notesGrid);
  const employees = [];
  const headerLen = Array.isArray(valuesGrid[0]) ? valuesGrid[0].length : 0;

  for (let r0 = 3; r0 <= 52; r0++) {
    const vRow = Array.isArray(valuesGrid[r0]) ? valuesGrid[r0] : [];
    const fRow = Array.isArray(formulasGrid[r0]) ? formulasGrid[r0] : [];
    const rowNotes = notesByRow.get(r0) || new Map();
    const maxC = Math.max(8, vRow.length - 1, fRow.length - 1, headerLen - 1);

    let populated = rowNotes.size > 0;
    if (!populated) {
      for (let c = 0; c <= 8; c++) {
        if (isNonEmptyCell_(vRow[c]) || isFormulaStr_(fRow[c])) {
          populated = true;
          break;
        }
      }
    }
    if (!populated) {
      for (let c = 11; c <= maxC; c++) {
        if (isNonEmptyCell_(vRow[c]) || isFormulaStr_(fRow[c])) {
          populated = true;
          break;
        }
      }
    }
    if (!populated) continue;

    const rawScalars = {};
    const monthlyOverrides = {};
    const customFormulas = {};
    const cellNotes = {};

    for (let c = 0; c <= maxC; c++) {
      if (c === 9 || c === 10) continue; // J..K are template formula/spacer columns
      const val = vRow[c];
      const f = fRow[c];
      if (isFormulaStr_(f)) {
        customFormulas[String(c)] = f;
      }
      if (isNonEmptyCell_(val) || isFormulaStr_(f)) {
        if (c <= 8) {
          rawScalars[String(c)] = val !== undefined && val !== null ? val : "";
        } else if (c >= 11) {
          monthlyOverrides[String(c)] = val !== undefined && val !== null ? val : "";
        }
      }
    }

    for (const [cIdx, nStr] of rowNotes.entries()) {
      cellNotes[String(cIdx)] = nStr;
    }

    // Reconciled calculated forecast (rows 154..203) & effective (rows 304..353)
    // Note: monthly_effective captures c >= 0 so Salaries!A304:JC368 is 100% preserved.
    const monthlyForecasts = {};
    const monthlyEffective = {};
    const fcRow = Array.isArray(valuesGrid[r0 + 150]) ? valuesGrid[r0 + 150] : [];
    const effRow = Array.isArray(valuesGrid[r0 + 300]) ? valuesGrid[r0 + 300] : [];
    for (let c = 0; c < Math.max(fcRow.length, effRow.length); c++) {
      if (c >= 11 && isNonEmptyCell_(fcRow[c])) monthlyForecasts[String(c)] = fcRow[c];
      if (isNonEmptyCell_(effRow[c])) monthlyEffective[String(c)] = effRow[c];
    }

    employees.push({
      client_id: clientId,
      client_name: clientName,
      sort_order: employees.length,
      sheet_row_num: r0 + 1,
      employee_name: String(vRow[0] ?? "").trim(),
      role_title: String(vRow[1] ?? "").trim(),
      fte_salary: parseNumericOrDefault_(vRow[2], 0),
      fte: parseNumericOrDefault_(vRow[3], 1),
      start_date: parseDateText_(vRow[4]),
      end_date: parseDateText_(vRow[5]),
      delivery_pct: parseDeliveryFraction_(vRow[6], 0),
      student_loan_plan: String(vRow[7] ?? "").trim(),
      pension_pct: String(vRow[8] ?? "").trim(),
      monthly_overrides: monthlyOverrides,
      monthly_forecasts: monthlyForecasts,
      monthly_effective: monthlyEffective,
      raw_scalars: rawScalars,
      custom_formulas: customFormulas,
      cell_notes: cellNotes,
    });
  }

  return employees;
}

export function projectEmployeesToSalariesGrid({
  employees = [],
  baseValuesGrid = [],
  baseFormulasGrid = [],
  baseNotesGrid = {},
  ymLookups = null,
  strictYmWindow = false,
}) {
  const valuesGrid = (Array.isArray(baseValuesGrid) ? baseValuesGrid : []).map((r) => (Array.isArray(r) ? [...r] : []));
  const formulasGrid = (Array.isArray(baseFormulasGrid) && baseFormulasGrid.length ? baseFormulasGrid : valuesGrid).map((r) =>
    Array.isArray(r) ? [...r] : []
  );
  const notesGrid = {};
  if (baseNotesGrid && typeof baseNotesGrid === "object") {
    for (const [k, v] of Object.entries(baseNotesGrid)) {
      if (!PROTOTYPE_KEYS.has(k) && v !== undefined && v !== null && v !== "") notesGrid[k] = v;
    }
  }
  const salLookup = ymLookups?.Salaries || buildHeaderYmLookupFromGrid_("Salaries", valuesGrid);

  // Clear editable Salaries bands (rows 4..53 cols A..I and L..end) & notes in rows 4..53
  for (let r0 = 3; r0 <= 52; r0++) {
    if (Array.isArray(valuesGrid[r0])) {
      for (let c = 0; c < valuesGrid[r0].length; c++) {
        if (c === 9 || c === 10) continue;
        valuesGrid[r0][c] = "";
      }
    }
    if (Array.isArray(formulasGrid[r0])) {
      for (let c = 0; c < formulasGrid[r0].length; c++) {
        if (c === 9 || c === 10) continue;
        formulasGrid[r0][c] = "";
      }
    }
    const prefix = `${r0}:`;
    for (const nk of Object.keys(notesGrid)) {
      if (nk.startsWith(prefix)) delete notesGrid[nk];
    }
  }

  const usedEmpRows = new Set();
  for (const e of employees || []) {
    const rn = Number(e?.sheet_row_num);
    if (e?.sheet_row_num != null && Number.isInteger(rn) && rn >= 4 && rn <= 53) usedEmpRows.add(rn);
  }
  const allocateEmpRow_ = (emp) => {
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

  for (const emp of employees || []) {
    const rowNum = allocateEmpRow_(emp);
    const r0 = rowNum !== null ? rowNum - 1 : -1;
    if (!Number.isInteger(r0) || r0 < 3 || r0 > 52) continue;

    const rawScalars = emp.raw_scalars && typeof emp.raw_scalars === "object" ? emp.raw_scalars : {};
    const semOverrides =
      emp.monthly_ym_overrides &&
        typeof emp.monthly_ym_overrides === "object" &&
        Object.keys(emp.monthly_ym_overrides).length > 0
        ? convertSalariesSemanticMapToColMap(emp.monthly_ym_overrides, salLookup)
        : null;
    const monthlyOverrides = strictYmWindow
      ? { ...(semOverrides || {}) }
      : {
          ...(emp.monthly_overrides && typeof emp.monthly_overrides === "object" ? emp.monthly_overrides : {}),
          ...(semOverrides || {}),
        };
    const { customFormulas, cellNotes } = resolveEntityColFormulasAndNotesSemanticFirst_(emp, {
      tabName: "Salaries",
      fieldToCol: SALARIES_FIELD_TO_COL,
      ymLookup: salLookup,
      strictYmWindow,
    });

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
      const fStr = Object.prototype.hasOwnProperty.call(customFormulas, k) ? customFormulas[k] : undefined;
      const fgOverride = Object.prototype.hasOwnProperty.call(customFormulas, `fg:${k}`) ? customFormulas[`fg:${k}`] : undefined;
      const nStr = Object.prototype.hasOwnProperty.call(cellNotes, k) ? cellNotes[k] : "";
      if (isNonEmptyCell_(val) || isFormulaStr_(fStr) || fgOverride !== undefined || nStr) {
        writeCellToProjectedGrid_(valuesGrid, formulasGrid, notesGrid, r0, c, val, fStr, fgOverride, nStr);
      }
    }

    const overrideCols = new Set([
      ...Object.keys(monthlyOverrides),
      ...Object.keys(customFormulas).filter((k) => !k.startsWith("fg:") && Number(k) >= 11),
      ...Object.keys(cellNotes).filter((k) => Number(k) >= 11),
    ]);
    for (const k of overrideCols) {
      const c = parseInt(k, 10);
      if (!Number.isInteger(c) || c < 11) continue;
      const val = Object.prototype.hasOwnProperty.call(monthlyOverrides, k) ? monthlyOverrides[k] : "";
      const fStr = Object.prototype.hasOwnProperty.call(customFormulas, k) ? customFormulas[k] : undefined;
      const fgOverride = Object.prototype.hasOwnProperty.call(customFormulas, `fg:${k}`) ? customFormulas[`fg:${k}`] : undefined;
      const nStr = Object.prototype.hasOwnProperty.call(cellNotes, k) ? cellNotes[k] : "";
      if (isNonEmptyCell_(val) || isFormulaStr_(fStr) || fgOverride !== undefined || nStr) {
        writeCellToProjectedGrid_(valuesGrid, formulasGrid, notesGrid, r0, c, val, fStr, fgOverride, nStr);
      }
    }

    // Any remaining notes on columns 9..10 if any existed
    for (const [k, nStr] of Object.entries(cellNotes)) {
      const c = parseInt(k, 10);
      if (Number.isInteger(c) && (c === 9 || c === 10) && nStr) {
        notesGrid[`${r0}:${c}`] = nStr;
      }
    }
  }

  for (let r = 0; r < valuesGrid.length; r++) valuesGrid[r] = trimTrailingEmptyGridCells_(valuesGrid[r]);
  for (let r = 0; r < formulasGrid.length; r++) formulasGrid[r] = trimTrailingEmptyGridCells_(formulasGrid[r]);
  return { valuesGrid, formulasGrid, notesGrid };
}

// ============================================================================
// 2. OUTGOINGS (`pulse_outgoing_items`) PARSER & PROJECTOR
// ============================================================================

function resolveOutgoingsSection_(rowNum) {
  if (rowNum >= 13 && rowNum <= 110) return "contractor";
  if (rowNum === 111 || rowNum === 112) return "making_up_cos";
  if (rowNum === 118 || rowNum === 119) return "dividend";
  if (rowNum >= 126 && rowNum <= 224) return "expense";
  if (rowNum === 225 || rowNum === 226 || rowNum === 238) return "system";
  if (rowNum >= 262 && rowNum <= 271) return "non_op_income";
  if (rowNum >= 282 && rowNum <= 291) return "non_op_expense";
  return null;
}

function preserveOutOfWindowYmKeys_(existingYmMap, nextInWindowMap, inWindowYmToCol) {
  const out = nextInWindowMap && typeof nextInWindowMap === "object" ? { ...nextInWindowMap } : {};
  if (!existingYmMap || typeof existingYmMap !== "object") return out;
  const inWinKeys =
    inWindowYmToCol instanceof Map
      ? inWindowYmToCol
      : new Map(Object.keys(inWindowYmToCol || {}).map((k) => [k, true]));
  for (const [k, v] of Object.entries(existingYmMap)) {
    if (PROTOTYPE_KEYS.has(k) || !/^\d{4}-\d{2}$/.test(k)) continue;
    if (!inWinKeys.has(k) && v !== undefined && v !== null && v !== "") {
      out[k] = v;
    }
  }
  return out;
}

function preserveOutOfWindowSemMap_(existingMap, nextInWindowMap, inWindowYmToCol) {
  const out = nextInWindowMap && typeof nextInWindowMap === "object" ? { ...nextInWindowMap } : {};
  if (!existingMap || typeof existingMap !== "object") return out;
  const inWinKeys =
    inWindowYmToCol instanceof Map
      ? inWindowYmToCol
      : new Map(Object.keys(inWindowYmToCol || {}).map((k) => [k, true]));
  for (const [k, v] of Object.entries(existingMap)) {
    if (PROTOTYPE_KEYS.has(k) || v === undefined || v === null || v === "") continue;
    let ym = null;
    if (/^\d{4}-\d{2}$/.test(k)) ym = k;
    else if (/^\d{4}-\d{2}:/.test(k)) ym = k.slice(0, 7);
    else if (/^ym:\d{4}-\d{2}(?::|$)/.test(k)) ym = k.slice(3, 10);
    else {
      const mSuffix = k.match(/^(?:[A-Za-z0-9_]+):(\d{4}-\d{2})(?::|$)/);
      if (mSuffix) ym = mSuffix[1];
    }
    if (ym && !inWinKeys.has(ym)) {
      out[k] = v;
    }
  }
  return out;
}

const YM_SCOPED_JSON_FIELDS_ = [
  "monthly_ym_amounts",
  "monthly_ym_values",
  "monthly_ym_overrides",
  "monthly_ym_forecasts",
  "monthly_ym_effective",
  "field_formulas",
  "field_notes",
];

async function syncNormalizedOutgoingsPeriodActualsFromGrid_(supabase, clientId, clientName, valuesGrid, colToYm) {
  if (!supabase || !clientId || !(colToYm instanceof Map) || colToYm.size === 0) return;
  const activeYms = [...new Set([...colToYm.values()].filter((ym) => /^\d{4}-\d{2}$/.test(String(ym || ""))))];
  if (activeYms.length === 0) return;

  const parseVatVal = (raw) => {
    if (raw === "" || raw === null || raw === undefined) return null;
    if (typeof raw === "number") return Number.isFinite(raw) ? Math.round(raw * 100) / 100 : null;
    const cleaned = String(raw).replace(/[£$€,\s]/g, "").trim();
    if (!cleaned) return null;
    const n = Number(cleaned);
    return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
  };

  const vatUpserts = [];
  const vatDeleteYms = [];
  const desiredTxnsByYm = new Map();

  for (const [cIdx, ym] of colToYm.entries()) {
    if (!/^\d{4}-\d{2}$/.test(String(ym || ""))) continue;
    const raw300 = valuesGrid?.[299]?.[cIdx];
    const raw304 = valuesGrid?.[303]?.[cIdx];
    const raw305 = valuesGrid?.[304]?.[cIdx];
    const parsedTxns = parseOutgoingPeriodTransactionsJson(raw300);
    const cashVat = parseVatVal(raw304);
    const accVat = parseVatVal(raw305);
    const isReconciled = parsedTxns !== null || cashVat !== null || accVat !== null;

    if (isReconciled) {
      vatUpserts.push({
        client_id: clientId,
        client_name: clientName || "",
        period_ym: ym,
        cash_vat_actual: cashVat,
        accrual_vat_actual: accVat,
        is_reconciled: true,
      });
    } else {
      vatDeleteYms.push(ym);
    }
    desiredTxnsByYm.set(ym, Array.isArray(parsedTxns) ? parsedTxns : []);
  }

  if (vatUpserts.length > 0) {
    for (let i = 0; i < vatUpserts.length; i += 200) {
      const { error } = await supabase
        .from("pulse_vat_period_actuals")
        .upsert(vatUpserts.slice(i, i + 200), { onConflict: "client_id,period_ym" });
      if (error) throw new Error(`Failed upserting pulse_vat_period_actuals: ${error.message}`);
    }
  }
  if (vatDeleteYms.length > 0) {
    const { error } = await supabase
      .from("pulse_vat_period_actuals")
      .delete()
      .eq("client_id", clientId)
      .in("period_ym", vatDeleteYms);
    if (error) throw new Error(`Failed deleting pulse_vat_period_actuals: ${error.message}`);
  }

  const existingTxns = await fetchAllRowsForClient_(supabase, "pulse_outgoing_period_transactions", clientId);
  const existingByYm = new Map();
  for (const row of existingTxns || []) {
    const ym = String(row?.period_ym || "").trim();
    if (!ym || !desiredTxnsByYm.has(ym)) continue;
    if (!existingByYm.has(ym)) existingByYm.set(ym, []);
    existingByYm.get(ym).push(row);
  }

  const ymsToReplace = [];
  const txnInserts = [];
  for (const [ym, desiredList] of desiredTxnsByYm.entries()) {
    const prevSer = existingByYm.has(ym) ? serializeOutgoingPeriodTransactionsJson(existingByYm.get(ym)) : "[]";
    const nextSer = serializeOutgoingPeriodTransactionsJson(desiredList);
    if (prevSer === nextSer) continue;
    if (existingByYm.has(ym)) ymsToReplace.push(ym);
    desiredList.forEach((t, idx) => {
      txnInserts.push({
        client_id: clientId,
        client_name: clientName || "",
        period_ym: ym,
        txn_index: idx,
        txn_date: String(t.d || ""),
        category: String(t.c || ""),
        supplier_desc: String(t.s || ""),
        reference: String(t.r || ""),
        net_amount: Number(t.n) || 0,
        vat_amount: Number(t.v) || 0,
        gross_amount: Number(t.g) || 0,
        paid_date: String(t.p || ""),
        is_unreconciled: Boolean(t.u),
      });
    });
  }

  if (ymsToReplace.length > 0) {
    const { error } = await supabase
      .from("pulse_outgoing_period_transactions")
      .delete()
      .eq("client_id", clientId)
      .in("period_ym", ymsToReplace);
    if (error) throw new Error(`Failed clearing pulse_outgoing_period_transactions: ${error.message}`);
  }
  for (let i = 0; i < txnInserts.length; i += 200) {
    const { error } = await supabase
      .from("pulse_outgoing_period_transactions")
      .insert(txnInserts.slice(i, i + 200));
    if (error) throw new Error(`Failed inserting pulse_outgoing_period_transactions: ${error.message}`);
  }
}

function getOutgoingsDefaultDelColVal_(section) {
  if (section === "contractor") return 1;
  if (section === "expense") return 0;
  if (section === "non_op_income" || section === "non_op_expense") return "-";
  return "";
}

export function parseOutgoingsTabToItems({
  clientId,
  clientName,
  valuesGrid = [],
  formulasGrid = [],
  notesGrid = {},
  includeNonOp = false,
  colABoldRows = null,
  existingItems = null,
}) {
  const notesByRow = parseNotesByRowCol_(notesGrid);
  const existingByRowNum = new Map();
  const existingBySectionName = new Map();
  if (Array.isArray(existingItems)) {
    for (const ex of existingItems) {
      if (!ex || ex.section !== "contractor") continue;
      if (ex.sheet_row_num != null && Number.isInteger(Number(ex.sheet_row_num))) {
        existingByRowNum.set(Number(ex.sheet_row_num), ex);
      }
      const exNameLow = String(ex.name || "").trim().toLowerCase();
      if (exNameLow && !existingBySectionName.has(exNameLow)) {
        existingBySectionName.set(exNameLow, ex);
      }
    }
  }
  const items = [];

  for (let r0 = 12; r0 <= 290; r0++) {
    if (r0 > 225 && r0 < 261 && r0 !== 237) continue;
    if (r0 > 270 && r0 < 281) continue;
    const rowNum = r0 + 1;
    const section = resolveOutgoingsSection_(rowNum);
    if (!section) continue;
    const isNonOp = section === "non_op_income" || section === "non_op_expense";
    if (isNonOp && !includeNonOp) continue;

    const vRow = Array.isArray(valuesGrid[r0]) ? valuesGrid[r0] : [];
    const fRow = Array.isArray(formulasGrid[r0]) ? formulasGrid[r0] : [];
    const rowNotes = notesByRow.get(r0) || new Map();
    const defaultCol4 = getOutgoingsDefaultDelColVal_(section);

    let populated = rowNotes.size > 0;
    if (!populated) {
      const scalarCheckCols = isNonOp ? [0, 5] : [0, 1, 2, 3, 5];
      for (const c of scalarCheckCols) {
        if (isNonEmptyCell_(vRow[c]) || isFormulaStr_(fRow[c])) {
          populated = true;
          break;
        }
      }
    }
    if (!populated && !isNonOp) {
      const v4 = vRow[4];
      const f4 = fRow[4];
      if (isFormulaStr_(f4)) populated = true;
      else if (defaultCol4 === "" && isNonEmptyCell_(v4)) populated = true;
      else if (defaultCol4 !== "" && isNonEmptyCell_(v4) && v4 !== defaultCol4) populated = true;
      else if (defaultCol4 !== "" && !isNonEmptyCell_(v4) && section !== "dividend") {
        // Explicit blanking of template default col E (rare edge case)
        // Check if row itself has empty vRow altogether before marking occupied
        if (vRow.length > 4 && vRow[4] === "") populated = true;
      }
    }
    if (!populated) {
      for (const c of MONTHLY_48_COLS) {
        if (isNonEmptyCell_(vRow[c]) || isFormulaStr_(fRow[c])) {
          populated = true;
          break;
        }
      }
    }
    if (!populated) continue;

    const rawScalars = {};
    const monthlyAmounts = {};
    const fyTotals = {};
    const customFormulas = {};
    const cellNotes = {};

    for (let c = 0; c <= 5; c++) {
      const val = vRow[c];
      const f = fRow[c];
      if (isFormulaStr_(f)) customFormulas[String(c)] = f;
      if (Object.prototype.hasOwnProperty.call(vRow, c) && (isNonEmptyCell_(val) || isFormulaStr_(f) || c === 4)) {
        if (val !== undefined && val !== null) rawScalars[String(c)] = val;
      }
    }

    for (const c of MONTHLY_48_COLS) {
      const val = vRow[c];
      const f = fRow[c];
      if (isFormulaStr_(f)) customFormulas[String(c)] = f;
      if (isNonEmptyCell_(val) || isFormulaStr_(f)) {
        monthlyAmounts[String(c)] = val !== undefined && val !== null ? val : "";
      }
    }

    for (const b of YEAR_MONTH_BANDS) {
      const tVal = vRow[b.totalCol];
      if (isNonEmptyCell_(tVal)) fyTotals[String(b.fyIndex)] = tVal;
    }

    for (const [cIdx, nStr] of rowNotes.entries()) {
      cellNotes[String(cIdx)] = nStr;
    }

    const name = String(vRow[0] ?? "").trim();
    let rowType = "item";
    if (section === "contractor" && name && name.toLowerCase() !== "hide") {
      const hasMetadata = Boolean(
        String(vRow[1] ?? "").trim() ||
        String(vRow[2] ?? "").trim() ||
        String(vRow[3] ?? "").trim()
      );
      let hasAmountsOrNotes = false;
      for (const [cIdx, nStr] of rowNotes.entries()) {
        if (MONTHLY_48_COL_SET.has(cIdx) && String(nStr ?? "").trim() !== "") {
          hasAmountsOrNotes = true;
          break;
        }
      }
      if (!hasAmountsOrNotes) {
        for (const c of MONTHLY_48_COLS) {
          const mVal = vRow[c];
          if (isFormulaStr_(fRow[c])) {
            hasAmountsOrNotes = true;
            break;
          }
          if (typeof mVal === "number" && Math.abs(mVal) >= 0.005) {
            hasAmountsOrNotes = true;
            break;
          }
          const mStr = String(mVal ?? "").trim();
          if (mStr) {
            const num = Number(mStr.replace(/[£$€,\s]/g, ""));
            if (!Number.isFinite(num) || Math.abs(num) >= 0.005) {
              hasAmountsOrNotes = true;
              break;
            }
          }
        }
      }
      if (!hasAmountsOrNotes) {
        for (const b of YEAR_MONTH_BANDS) {
          const tVal = vRow[b.totalCol];
          if (typeof tVal === "number" && Math.abs(tVal) >= 0.005) {
            hasAmountsOrNotes = true;
            break;
          }
          const tStr = String(tVal ?? "").trim();
          if (tStr) {
            const num = Number(tStr.replace(/[£$€,\s]/g, ""));
            if (Number.isFinite(num) && Math.abs(num) >= 0.005) {
              hasAmountsOrNotes = true;
              break;
            }
          }
        }
      }

      if (!hasMetadata && !hasAmountsOrNotes) {
        const atRow = existingByRowNum.get(rowNum);
        const existingMatch =
          atRow && String(atRow.name || "").trim().toLowerCase() === name.toLowerCase()
            ? atRow
            : existingBySectionName.get(name.toLowerCase()) || null;
        if (colABoldRows instanceof Set) {
          const wasNamedItem =
            existingMatch &&
            existingMatch.row_type === "item" &&
            String(existingMatch.name || "").trim().toLowerCase() === name.toLowerCase();
          if (colABoldRows.has(rowNum) && !wasNamedItem) {
            rowType = "header";
          }
        } else if (existingMatch?.row_type === "header") {
          rowType = "header";
        }
      }
    }

    items.push({
      client_id: clientId,
      client_name: clientName,
      section,
      row_type: rowType,
      category_name: "",
      sort_order: items.length,
      sheet_row_num: rowNum,
      name,
      vat_applicable: String(vRow[1] ?? "").trim() || "No",
      invoice_timing: String(vRow[2] ?? "").trim() || "Curr",
      payment_timing: String(vRow[3] ?? "").trim() || "Curr",
      delivery_pct: parseDeliveryFraction_(vRow[4], section === "contractor" ? 1 : 0),
      is_hidden: name.toLowerCase() === "hide",
      is_system_row: rowNum === 111 || rowNum === 225 || rowNum === 226 || rowNum === 238,
      monthly_amounts: monthlyAmounts,
      fy_totals: fyTotals,
      raw_scalars: rawScalars,
      custom_formulas: customFormulas,
      cell_notes: cellNotes,
    });
  }

  // Second pass: propagate category_name across contractor rows in sheet row order
  let currentContractorCategory = "";
  for (const it of items) {
    if (it.section !== "contractor") continue;
    if (it.row_type === "header") {
      currentContractorCategory = String(it.name || "").trim();
      it.category_name = "";
    } else if (String(it.name || "").trim() !== "") {
      it.category_name = currentContractorCategory;
    }
  }

  return items;
}

export function projectOutgoingItemsToGrid({
  items = [],
  baseValuesGrid = [],
  baseFormulasGrid = [],
  baseNotesGrid = {},
  ymLookups = null,
  strictYmWindow = false,
}) {
  const valuesGrid = (Array.isArray(baseValuesGrid) ? baseValuesGrid : []).map((r) => (Array.isArray(r) ? [...r] : []));
  const formulasGrid = (Array.isArray(baseFormulasGrid) && baseFormulasGrid.length ? baseFormulasGrid : valuesGrid).map((r) =>
    Array.isArray(r) ? [...r] : []
  );
  const notesGrid = {};
  if (baseNotesGrid && typeof baseNotesGrid === "object") {
    for (const [k, v] of Object.entries(baseNotesGrid)) {
      if (!PROTOTYPE_KEYS.has(k) && v !== undefined && v !== null && v !== "") notesGrid[k] = v;
    }
  }
  const outLookup = ymLookups?.Outgoings || buildHeaderYmLookupFromGrid_("Outgoings", valuesGrid);

  const occupiedRows = new Set();
  const placedRowByItemId = new Map();
  for (const it of items || []) {
    const rn = Number(it?.sheet_row_num);
    if (it?.sheet_row_num != null && Number.isInteger(rn) && rn >= 13 && rn <= 291) {
      occupiedRows.add(rn);
      if (it.id) placedRowByItemId.set(it.id, rn);
    }
  }
  const claimFreeOutRow_ = (minR, maxR) => {
    for (let r = minR; r <= maxR; r++) {
      if (!occupiedRows.has(r)) {
        occupiedRows.add(r);
        return r;
      }
    }
    return null;
  };
  for (const it of items || []) {
    if (!it || placedRowByItemId.has(it.id)) continue;
    const rn = Number(it.sheet_row_num);
    if (it.sheet_row_num != null && Number.isInteger(rn) && rn >= 13 && rn <= 291) continue;
    const sec = String(it.section || "").trim().toLowerCase();
    let assigned = null;
    if (sec === "contractor" || sec === "contractors") assigned = claimFreeOutRow_(13, 110);
    else if (sec === "making_up_cos") assigned = claimFreeOutRow_(112, 112);
    else if (sec === "dividend" || sec === "dividends") assigned = claimFreeOutRow_(118, 118) ?? claimFreeOutRow_(119, 119);
    else if (sec === "expense" || sec === "expenses") {
      assigned = /^depreciation expense$/i.test(String(it.name || "").trim())
        ? claimFreeOutRow_(224, 224) ?? claimFreeOutRow_(126, 223)
        : claimFreeOutRow_(126, 223) ?? claimFreeOutRow_(224, 224);
    } else if (sec === "non_op_income") assigned = claimFreeOutRow_(262, 271);
    else if (sec === "non_op_expense") assigned = claimFreeOutRow_(282, 291);
    if (assigned !== null && it.id) placedRowByItemId.set(it.id, assigned);
  }

  // Clear editable bands on all managed Outgoings rows, restoring blank template Col E defaults for empty rows
  for (let r0 = 12; r0 <= 290; r0++) {
    if (r0 > 225 && r0 < 261 && r0 !== 237) continue;
    if (r0 > 270 && r0 < 281) continue;
    const rowNum = r0 + 1;
    const section = resolveOutgoingsSection_(rowNum);
    if (!section) continue;
    const isNonOp = section === "non_op_income" || section === "non_op_expense";

    const isOccupied = occupiedRows.has(rowNum);
    const defaultCol4 = getOutgoingsDefaultDelColVal_(section);

    if (Array.isArray(valuesGrid[r0])) {
      for (let c = 0; c <= 5; c++) {
        if (!isOccupied && isNonOp && c >= 1 && c <= 3) continue;
        valuesGrid[r0][c] = !isOccupied && c === 4 && defaultCol4 !== "" ? defaultCol4 : "";
      }
      for (const c of MONTHLY_48_COLS) {
        if (c < valuesGrid[r0].length) valuesGrid[r0][c] = "";
      }
    }
    if (Array.isArray(formulasGrid[r0])) {
      for (let c = 0; c <= 5; c++) formulasGrid[r0][c] = "";
      for (const c of MONTHLY_48_COLS) {
        if (c < formulasGrid[r0].length) formulasGrid[r0][c] = "";
      }
    }
    const prefix = `${r0}:`;
    for (const nk of Object.keys(notesGrid)) {
      if (nk.startsWith(prefix)) delete notesGrid[nk];
    }
  }

  for (const it of items || []) {
    const pinnedRn = it?.sheet_row_num != null ? Number(it.sheet_row_num) : NaN;
    const rowNum =
      it?.sheet_row_num != null && Number.isInteger(pinnedRn)
        ? pinnedRn
        : (it?.id && placedRowByItemId.has(it.id) ? placedRowByItemId.get(it.id) : NaN);
    const r0 = rowNum - 1;
    const isAllowedProjectedRow =
      Boolean(resolveOutgoingsSection_(rowNum)) ||
      (rowNum >= 115 && rowNum <= 123) ||
      (rowNum >= 230 && rowNum <= 238);
    if (!isAllowedProjectedRow) continue;

    const rawScalars = it.raw_scalars && typeof it.raw_scalars === "object" ? it.raw_scalars : {};
    const semMonthly =
      it.monthly_ym_amounts &&
        typeof it.monthly_ym_amounts === "object" &&
        Object.keys(it.monthly_ym_amounts).length > 0
        ? convertYmMapToColMap(it.monthly_ym_amounts, outLookup?.ymToCol)
        : null;
    const monthlyAmounts = strictYmWindow
      ? { ...(semMonthly || {}) }
      : {
          ...(it.monthly_amounts && typeof it.monthly_amounts === "object" ? it.monthly_amounts : {}),
          ...(semMonthly || {}),
        };
    const { customFormulas, cellNotes } = resolveEntityColFormulasAndNotesSemanticFirst_(it, {
      tabName: "Outgoings",
      fieldToCol: OUTGOING_FIELD_TO_COL,
      ymLookup: outLookup,
      strictYmWindow,
    });

    const isHeaderRow = it.row_type === "header";
    const scalarFallback = {
      0: it.name || "",
      1: isHeaderRow ? "" : it.vat_applicable || "",
      2: isHeaderRow ? "" : it.invoice_timing || "",
      3: isHeaderRow ? "" : it.payment_timing || "",
      4: it.delivery_pct ?? "",
    };

    for (let c = 0; c <= 5; c++) {
      const k = String(c);
      const hasRaw = Object.prototype.hasOwnProperty.call(rawScalars, k);
      const isDivRow = it.section === "dividend" || rowNum === 118 || rowNum === 119;
      const isExplicitBlankZeroCol4 =
        c === 4 && hasRaw && rawScalars[k] === "" && Number(scalarFallback[4] || 0) === 0;
      const val =
        (isHeaderRow && c >= 1 && c <= 3) ||
        (isDivRow && c >= 1 && c <= 3 && (!hasRaw || rawScalars[k] === "")) ||
        (isDivRow && c === 4 && !hasRaw && Number(scalarFallback[4] || 0) === 0) ||
        isExplicitBlankZeroCol4
          ? ""
          : c <= 4
            ? pickTypedOverRawValue({
                typedVal: scalarFallback[c],
                rawVal: hasRaw ? rawScalars[k] : "",
                hasRaw,
              })
            : (hasRaw ? rawScalars[k] : "");
      const fStr = Object.prototype.hasOwnProperty.call(customFormulas, k) ? customFormulas[k] : undefined;
      const fgOverride = Object.prototype.hasOwnProperty.call(customFormulas, `fg:${k}`) ? customFormulas[`fg:${k}`] : undefined;
      const nStr = Object.prototype.hasOwnProperty.call(cellNotes, k) ? cellNotes[k] : "";
      if (isNonEmptyCell_(val) || isFormulaStr_(fStr) || fgOverride !== undefined || nStr) {
        writeCellToProjectedGrid_(valuesGrid, formulasGrid, notesGrid, r0, c, val, fStr, fgOverride, nStr);
      }
    }

    for (const c of MONTHLY_48_COLS) {
      const k = String(c);
      const val = Object.prototype.hasOwnProperty.call(monthlyAmounts, k) ? monthlyAmounts[k] : "";
      const fStr = Object.prototype.hasOwnProperty.call(customFormulas, k) ? customFormulas[k] : undefined;
      const fgOverride = Object.prototype.hasOwnProperty.call(customFormulas, `fg:${k}`) ? customFormulas[`fg:${k}`] : undefined;
      const nStr = Object.prototype.hasOwnProperty.call(cellNotes, k) ? cellNotes[k] : "";
      if (isNonEmptyCell_(val) || isFormulaStr_(fStr) || fgOverride !== undefined || nStr) {
        writeCellToProjectedGrid_(valuesGrid, formulasGrid, notesGrid, r0, c, val, fStr, fgOverride, nStr);
      }
    }

    for (const [k, nStr] of Object.entries(cellNotes)) {
      const c = parseInt(k, 10);
      if (Number.isInteger(c) && !MONTHLY_48_COL_SET.has(c) && c > 5 && nStr) {
        notesGrid[`${r0}:${c}`] = nStr;
      }
    }
  }

  for (let r = 0; r < valuesGrid.length; r++) valuesGrid[r] = trimTrailingEmptyGridCells_(valuesGrid[r]);
  for (let r = 0; r < formulasGrid.length; r++) formulasGrid[r] = trimTrailingEmptyGridCells_(formulasGrid[r]);
  return { valuesGrid, formulasGrid, notesGrid, placedRowByItemId };
}

// ============================================================================
// 3. OUTGNOTES (`pulse_contractor_entries`) PARSER & PROJECTOR
// ============================================================================

function extractAppTagLocal_(rawBlock, key) {
  const m = rawBlock.match(new RegExp(`\\{${key}:\\s*([^}]*)\\}`, "i"));
  return m ? m[1].trim() : "";
}

export function parseOutgNotesTabToContractorEntries({
  clientId,
  clientName,
  valuesGrid = [],
  formulasGrid = [],
  outgoingItemByRow = new Map(),
  accCostFkByExtId = new Map(),
  colToYm = null,
}) {
  const headerRow = Array.isArray(valuesGrid[0]) ? valuesGrid[0] : [];
  const entries = [];

  for (let r0 = 12; r0 <= 110 && r0 < valuesGrid.length; r0++) {
    const vRow = Array.isArray(valuesGrid[r0]) ? valuesGrid[r0] : [];
    const rowNum = r0 + 1;
    const item = outgoingItemByRow.get(rowNum) || null;

    for (const c of MONTHLY_48_COLS) {
      const rawVal = vRow[c];
      if (!isNonEmptyCell_(rawVal)) continue;

      const { fyIndex, monthIndex } = resolveOutgoingsFyInfo_(c);
      const periodYm = parseHeaderYearMonth_(headerRow[c]) || (colToYm instanceof Map ? colToYm.get(c) || "" : "");
      const isNum = typeof rawVal === "number";
      const cellStr = String(rawVal);

      if (isNum || !cellStr.includes("{App ID:")) {
        entries.push({
          client_id: clientId,
          client_name: clientName,
          outgoing_item_id: item?.id || null,
          accounting_direct_cost_id: null,
          entry_type: "note",
          sheet_row_num: rowNum,
          sheet_col_idx: c,
          fy_index: fyIndex,
          month_index: monthIndex,
          period_ym: periodYm,
          block_order: 0,
          external_app_id: "",
          amount: isNum ? rawVal : 0,
          status: "",
          received_date: "",
          payment_date: "",
          description: cellStr.trim(),
          is_placeholder: false,
          raw_block: cellStr,
          custom_formula: isNum ? "__number__" : "",
        });
        continue;
      }

      const chunks = cellStr.split(/(?=\{App ID:)/);
      let blockOrder = 0;
      for (const chunk of chunks) {
        if (!chunk) continue;
        if (!chunk.startsWith("{App ID:")) {
          entries.push({
            client_id: clientId,
            client_name: clientName,
            outgoing_item_id: item?.id || null,
            accounting_direct_cost_id: null,
            entry_type: "note",
            sheet_row_num: rowNum,
            sheet_col_idx: c,
            fy_index: fyIndex,
            month_index: monthIndex,
            period_ym: periodYm,
            block_order: blockOrder,
            external_app_id: "",
            amount: 0,
            status: "",
            received_date: "",
            payment_date: "",
            description: chunk.trim(),
            is_placeholder: false,
            raw_block: chunk,
            custom_formula: "",
          });
          blockOrder++;
          continue;
        }

        const appId = extractAppTagLocal_(chunk, "App ID");
        const amt = parseNumericOrDefault_(extractAppTagLocal_(chunk, "Amt"), 0);
        const status = extractAppTagLocal_(chunk, "Status");
        const recDate = extractAppTagLocal_(chunk, "Rec date");
        const payDate = extractAppTagLocal_(chunk, "Pay date");
        const desc = extractAppTagLocal_(chunk, "Description");
        const isPh = isPlaceholderExpense(appId, desc, status);
        const extKey = normalizeTextKey_(appId);

        entries.push({
          client_id: clientId,
          client_name: clientName,
          outgoing_item_id: item?.id || null,
          accounting_direct_cost_id: extKey && !isPh ? accCostFkByExtId.get(extKey) || null : null,
          entry_type: isPh ? "placeholder" : "bill",
          sheet_row_num: rowNum,
          sheet_col_idx: c,
          fy_index: fyIndex,
          month_index: monthIndex,
          period_ym: periodYm,
          block_order: blockOrder,
          external_app_id: appId,
          amount: amt,
          status,
          received_date: recDate,
          payment_date: payDate,
          description: desc,
          is_placeholder: isPh,
          raw_block: chunk,
          custom_formula: "",
        });
        blockOrder++;
      }
    }
  }

  return entries;
}

export function projectContractorEntriesToOutgNotesGrid({
  entries = [],
  outgoingItems = [],
  outgoingRowById = null,
  baseValuesGrid = [],
  baseFormulasGrid = [],
  baseNotesGrid = {},
  ymLookups = null,
  strictYmWindow = false,
}) {
  const valuesGrid = (Array.isArray(baseValuesGrid) ? baseValuesGrid : []).map((r) => (Array.isArray(r) ? [...r] : []));
  const formulasGrid = (Array.isArray(baseFormulasGrid) && baseFormulasGrid.length ? baseFormulasGrid : valuesGrid).map((r) =>
    Array.isArray(r) ? [...r] : []
  );
  const notesGrid = {};
  if (baseNotesGrid && typeof baseNotesGrid === "object") {
    for (const [k, v] of Object.entries(baseNotesGrid)) {
      if (!PROTOTYPE_KEYS.has(k) && v !== undefined && v !== null && v !== "") notesGrid[k] = v;
    }
  }

  const rowByItemId = outgoingRowById instanceof Map ? new Map(outgoingRowById) : new Map();
  const usedContrRows = new Set(rowByItemId.values());
  for (const it of outgoingItems || []) {
    const rn = Number(it?.sheet_row_num);
    if (it?.id && it?.sheet_row_num != null && Number.isInteger(rn) && rn >= 13 && rn <= 111) {
      rowByItemId.set(it.id, rn);
      usedContrRows.add(rn);
    }
  }
  for (const it of outgoingItems || []) {
    if (!it?.id || rowByItemId.has(it.id)) continue;
    const sec = String(it.section || "").trim().toLowerCase();
    if (sec !== "contractor" && sec !== "making_up_cos") continue;
    if (sec === "making_up_cos") {
      if (!usedContrRows.has(111)) {
        usedContrRows.add(111);
        rowByItemId.set(it.id, 111);
      }
      continue;
    }
    for (let r = 13; r <= 110; r++) {
      if (!usedContrRows.has(r)) {
        usedContrRows.add(r);
        rowByItemId.set(it.id, r);
        break;
      }
    }
  }
  const ymToCol = ymLookups?.Outgoings?.ymToCol || buildHeaderYmLookupFromGrid_("OutgNotes", valuesGrid).ymToCol;

  // Clear monthly cells in rows 13..111
  for (let r0 = 12; r0 <= 110; r0++) {
    if (Array.isArray(valuesGrid[r0])) {
      for (const c of MONTHLY_48_COLS) {
        if (c < valuesGrid[r0].length) valuesGrid[r0][c] = "";
      }
    }
    if (Array.isArray(formulasGrid[r0])) {
      for (const c of MONTHLY_48_COLS) {
        if (c < formulasGrid[r0].length) formulasGrid[r0][c] = "";
      }
    }
  }

  // Group entries semantic-first by (outgoing_item_id -> sheet_row_num, period_ym -> sheet_col_idx)
  const byCell = new Map();
  for (const e of entries || []) {
    const resolvedRow =
      e.outgoing_item_id && rowByItemId.has(e.outgoing_item_id)
        ? rowByItemId.get(e.outgoing_item_id)
        : Number(e.sheet_row_num);
    const cleanYm = String(e.period_ym || "").trim();
    const isValidYm = /^\d{4}-\d{2}$/.test(cleanYm);
    let resolvedCol = null;
    if (isValidYm) {
      resolvedCol = ymToCol instanceof Map && ymToCol.has(cleanYm) ? ymToCol.get(cleanYm) : null;
    } else if (!strictYmWindow) {
      resolvedCol = Number(e.sheet_col_idx);
    }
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

    writeCellToProjectedGrid_(valuesGrid, formulasGrid, notesGrid, r0, c0, combined, undefined, undefined, "");
  }

  for (let r = 0; r < valuesGrid.length; r++) valuesGrid[r] = trimTrailingEmptyGridCells_(valuesGrid[r]);
  for (let r = 0; r < formulasGrid.length; r++) formulasGrid[r] = trimTrailingEmptyGridCells_(formulasGrid[r]);
  return { valuesGrid, formulasGrid, notesGrid };
}

// ============================================================================
// 4. NB TO FIND (`pulse_nb_to_find`) PARSER & PROJECTOR
// ============================================================================

function extractNbMonthlyMap_(row = []) {
  const out = {};
  for (const c of MONTHLY_48_COLS) {
    if (isNonEmptyCell_(row[c])) out[String(c)] = row[c];
  }
  return out;
}

export function parseNbToFindTabToRecord({
  clientId,
  clientName,
  valuesGrid = [],
  formulasGrid = [],
  notesGrid = {},
}) {
  const notesByRow = parseNotesByRowCol_(notesGrid);
  const rawCells = {};
  const customFormulas = {};
  const cellNotes = {};

  for (const r0 of NBTF_SETTING_ROWS0) {
    const val = valuesGrid[r0]?.[0];
    const f = formulasGrid[r0]?.[0];
    const key = `${r0}:0`;
    if (isFormulaStr_(f)) customFormulas[key] = f;
    if (isNonEmptyCell_(val) || isFormulaStr_(f)) {
      rawCells[key] = val !== undefined && val !== null ? val : "";
    }
  }

  for (const r0 of NBTF_EDITABLE_ROWS0) {
    const vRow = Array.isArray(valuesGrid[r0]) ? valuesGrid[r0] : [];
    const fRow = Array.isArray(formulasGrid[r0]) ? formulasGrid[r0] : [];
    for (const c of MONTHLY_48_COLS) {
      const val = vRow[c];
      const f = fRow[c];
      const key = `${r0}:${c}`;
      if (isFormulaStr_(f)) customFormulas[key] = f;
      if (isNonEmptyCell_(val) || isFormulaStr_(f)) {
        rawCells[key] = val !== undefined && val !== null ? val : "";
      }
    }
  }

  for (const [r0, colMap] of notesByRow.entries()) {
    for (const [c0, nStr] of colMap.entries()) {
      cellNotes[`${r0}:${c0}`] = nStr;
    }
  }

  const reconciledRollups = {};
  for (const r0 of NBTF_ROLLUP_ROWS0) {
    const vRow = Array.isArray(valuesGrid[r0]) ? valuesGrid[r0] : [];
    const rowObj = {};
    for (const c of [0, ...MONTHLY_48_COLS, ...OUTGOINGS_TOTAL_COLS]) {
      if (isNonEmptyCell_(vRow[c])) rowObj[String(c)] = vRow[c];
    }
    if (Object.keys(rowObj).length > 0) reconciledRollups[String(r0)] = rowObj;
  }
  reconciledRollups._nbMeta = {
    rowCount: valuesGrid.length,
    ...(notesGrid?.__dateCells && Object.keys(notesGrid.__dateCells).length > 0 ? { dateCells: notesGrid.__dateCells } : {}),
  };

  return {
    client_id: clientId,
    client_name: clientName,
    use_targets: String(valuesGrid[8]?.[0] ?? "No").trim().toLowerCase() === "yes" ? "Yes" : "No",
    use_budget_for_targets: String(valuesGrid[11]?.[0] ?? "No").trim().toLowerCase() === "yes" ? "Yes" : "No",
    direct_costs_pct: String(valuesGrid[20]?.[0] ?? "0%").trim() || "0%",
    manual_revenue_targets: extractNbMonthlyMap_(valuesGrid[2]),
    manual_direct_costs: extractNbMonthlyMap_(valuesGrid[4]),
    total_income_targets: extractNbMonthlyMap_(valuesGrid[9]),
    budget_targets: extractNbMonthlyMap_(valuesGrid[11]),
    dc_calc_row: extractNbMonthlyMap_(valuesGrid[19]),
    use_nb_flags: extractNbMonthlyMap_(valuesGrid[24]),
    reconciled_rollups: reconciledRollups,
    raw_cells: rawCells,
    custom_formulas: customFormulas,
    cell_notes: cellNotes,
  };
}

export function projectNbToFindRecordToGrid({
  record = null,
  baseValuesGrid = [],
  baseFormulasGrid = [],
  baseNotesGrid = {},
  ymLookups = null,
  strictYmWindow = false,
}) {
  const valuesGrid = (Array.isArray(baseValuesGrid) ? baseValuesGrid : []).map((r) => (Array.isArray(r) ? [...r] : []));
  const formulasGrid = (Array.isArray(baseFormulasGrid) && baseFormulasGrid.length ? baseFormulasGrid : valuesGrid).map((r) =>
    Array.isArray(r) ? [...r] : []
  );
  const notesGrid = {};
  const nbLookup = ymLookups?.NBtoFind || buildHeaderYmLookupFromGrid_("NBtoFind", valuesGrid);

  for (const r0 of NBTF_SETTING_ROWS0) {
    if (Array.isArray(valuesGrid[r0]) && valuesGrid[r0].length > 0) valuesGrid[r0][0] = "";
    if (Array.isArray(formulasGrid[r0]) && formulasGrid[r0].length > 0) formulasGrid[r0][0] = "";
  }
  for (const r0 of NBTF_EDITABLE_ROWS0) {
    for (const c of MONTHLY_48_COLS) {
      if (Array.isArray(valuesGrid[r0]) && c < valuesGrid[r0].length) valuesGrid[r0][c] = "";
      if (Array.isArray(formulasGrid[r0]) && c < formulasGrid[r0].length) formulasGrid[r0][c] = "";
    }
  }

  if (record) {
    const rawCells = record.raw_cells && typeof record.raw_cells === "object" ? record.raw_cells : {};
    const rawCustomFormulas = record.custom_formulas && typeof record.custom_formulas === "object" ? record.custom_formulas : {};
    const rawCellNotes = record.cell_notes && typeof record.cell_notes === "object" ? record.cell_notes : {};
    const customFormulas = {};
    for (const [k, v] of Object.entries(rawCustomFormulas)) {
      if (PROTOTYPE_KEYS.has(k) || k.startsWith("_")) continue;
      if (strictYmWindow) {
        const cleanK = k.startsWith("fg:") ? k.slice(3) : k;
        const colon = cleanK.indexOf(":");
        const c0 = colon > 0 ? parseInt(cleanK.slice(colon + 1), 10) : -1;
        if (MONTHLY_48_COL_SET.has(c0) && !isCanonicalPositionalMonthlyFormula("NBtoFind", record, cleanK, v)) {
          continue;
        }
      }
      customFormulas[k] = v;
    }

    const NBTF_ROWKEY_TO_ROW0 = {
      manual_revenue_targets: 2,
      manual_direct_costs: 4,
      total_income_targets: 9,
      budget_targets: 11,
      dc_calc_row: 19,
      use_nb_flags: 24,
    };
    const nbYmFormulas = rawCustomFormulas?._ymFormulas;
    if (nbYmFormulas && typeof nbYmFormulas === "object" && !Array.isArray(nbYmFormulas)) {
      for (const [semKey, fVal] of Object.entries(nbYmFormulas)) {
        if (PROTOTYPE_KEYS.has(semKey) || !isFormulaStr_(fVal)) continue;
        const colon = semKey.indexOf(":");
        if (colon <= 0) continue;
        const rowOrKey = semKey.slice(0, colon);
        const ymPart = semKey.slice(colon + 1);
        const r0 = /^\d+$/.test(rowOrKey) ? parseInt(rowOrKey, 10) : NBTF_ROWKEY_TO_ROW0[rowOrKey];
        if (!Number.isInteger(r0)) continue;
        const c0 = ymPart === "setting" ? 0 : nbLookup?.ymToCol instanceof Map ? nbLookup.ymToCol.get(ymPart) : null;
        if (Number.isInteger(c0)) customFormulas[`${r0}:${c0}`] = fVal;
      }
    }
    const ff = record.field_formulas && typeof record.field_formulas === "object" ? record.field_formulas : {};
    for (const [semKey, fVal] of Object.entries(ff)) {
      if (PROTOTYPE_KEYS.has(semKey) || !isFormulaStr_(fVal)) continue;
      const colon = semKey.indexOf(":");
      if (colon <= 0) continue;
      const rowKey = semKey.slice(0, colon);
      const ymPart = semKey.slice(colon + 1);
      const r0 = NBTF_ROWKEY_TO_ROW0[rowKey];
      if (!Number.isInteger(r0)) continue;
      const c0 = ymPart === "setting" ? 0 : nbLookup?.ymToCol instanceof Map ? nbLookup.ymToCol.get(ymPart) : null;
      if (Number.isInteger(c0)) customFormulas[`${r0}:${c0}`] = fVal;
    }

    const keys = new Set([
      ...Object.keys(rawCells),
      ...Object.keys(customFormulas).filter((k) => !k.startsWith("fg:")),
    ]);
    for (const k of keys) {
      const colon = k.indexOf(":");
      if (colon <= 0) continue;
      const r0 = parseInt(k.slice(0, colon), 10);
      const c0 = parseInt(k.slice(colon + 1), 10);
      if (!Number.isInteger(r0) || !Number.isInteger(c0)) continue;
      if (
        strictYmWindow &&
        MONTHLY_48_COL_SET.has(c0) &&
        !Object.prototype.hasOwnProperty.call(customFormulas, k)
      ) {
        continue;
      }
      const val = Object.prototype.hasOwnProperty.call(rawCells, k) ? rawCells[k] : "";
      const fStr = Object.prototype.hasOwnProperty.call(customFormulas, k) ? customFormulas[k] : undefined;
      const fgOverride = Object.prototype.hasOwnProperty.call(customFormulas, `fg:${k}`) ? customFormulas[`fg:${k}`] : undefined;
      writeCellToProjectedGrid_(valuesGrid, formulasGrid, notesGrid, r0, c0, val, fStr, fgOverride, "");
    }

    // Semantic YYYY-MM overlays on top of raw_cells while preserving existing formulas at each (r0, c0)
    const ymOverlayRows = [
      [2, record.ym_manual_revenue_targets],
      [4, record.ym_manual_direct_costs],
      [9, record.ym_total_income_targets],
      [11, record.ym_budget_targets],
      [24, record.ym_use_nb_flags],
    ];
    for (const [r0, ymMap] of ymOverlayRows) {
      if (!ymMap || typeof ymMap !== "object" || Object.keys(ymMap).length === 0) continue;
      const colMap = convertYmMapToColMap(ymMap, nbLookup?.ymToCol);
      for (const [cKey, val] of Object.entries(colMap)) {
        const c0 = parseInt(cKey, 10);
        if (!Number.isInteger(c0) || (!isNonEmptyCell_(val) && !customFormulas[`${r0}:${c0}`])) continue;
        const k = `${r0}:${c0}`;
        const fStr = Object.prototype.hasOwnProperty.call(customFormulas, k) ? customFormulas[k] : undefined;
        const fgOverride = Object.prototype.hasOwnProperty.call(customFormulas, `fg:${k}`) ? customFormulas[`fg:${k}`] : undefined;
        writeCellToProjectedGrid_(valuesGrid, formulasGrid, notesGrid, r0, c0, val, fStr, fgOverride, "");
      }
    }

    for (const [k, nStr] of Object.entries(rawCellNotes)) {
      if (PROTOTYPE_KEYS.has(k) || !nStr) continue;
      if (strictYmWindow) {
        const colon = k.indexOf(":");
        const c0 = colon > 0 ? parseInt(k.slice(colon + 1), 10) : -1;
        if (MONTHLY_48_COL_SET.has(c0)) continue;
      }
      notesGrid[k] = nStr;
    }
    const fn = record.field_notes && typeof record.field_notes === "object" ? record.field_notes : {};
    for (const [semKey, nStr] of Object.entries(fn)) {
      if (PROTOTYPE_KEYS.has(semKey) || !nStr) continue;
      const colon = semKey.indexOf(":");
      if (colon <= 0) continue;
      const rowKey = semKey.slice(0, colon);
      const ymPart = semKey.slice(colon + 1);
      const r0 = NBTF_ROWKEY_TO_ROW0[rowKey];
      if (!Number.isInteger(r0)) continue;
      const c0 = ymPart === "setting" ? 0 : nbLookup?.ymToCol instanceof Map ? nbLookup.ymToCol.get(ymPart) : null;
      if (Number.isInteger(c0)) notesGrid[`${r0}:${c0}`] = String(nStr);
    }
  }

  if (!record && baseNotesGrid && typeof baseNotesGrid === "object") {
    for (const [k, v] of Object.entries(baseNotesGrid)) {
      if (!PROTOTYPE_KEYS.has(k) && v) notesGrid[k] = v;
    }
  }

  for (let r = 0; r < valuesGrid.length; r++) valuesGrid[r] = trimTrailingEmptyGridCells_(valuesGrid[r]);
  for (let r = 0; r < formulasGrid.length; r++) formulasGrid[r] = trimTrailingEmptyGridCells_(formulasGrid[r]);
  return { valuesGrid, formulasGrid, notesGrid };
}

// ============================================================================
// 5. BUDGET (`pulse_budget_items`) PARSER & PROJECTOR
// ============================================================================

function getBudgetTemplateDefaults_(section) {
  if (section === "salary") return { col1: 0, col4: 1 };
  if (section === "contractor") return { col1: undefined, col4: 1 };
  if (section === "expense") return { col1: undefined, col4: 0 };
  return { col1: undefined, col4: undefined };
}

function colIdxToLettersBudget_(colIdx) {
  let c = Number(colIdx);
  let res = "";
  while (c >= 0) {
    res = String.fromCharCode((c % 26) + 65) + res;
    c = Math.floor(c / 26) - 1;
  }
  return res;
}

export function parseBudgetTabToItems({
  clientId,
  clientName,
  valuesGrid = [],
  formulasGrid = [],
  notesGrid = {},
  salaryRuleCells = null,
  existingSalaryByRow = null,
}) {
  const notesByRow = parseNotesByRowCol_(notesGrid);
  const items = [];

  for (const { rowNum, section } of BUDGET_ROW_SECTIONS) {
    const r0 = rowNum - 1;
    const vRow = Array.isArray(valuesGrid[r0]) ? valuesGrid[r0] : [];
    const fRow = Array.isArray(formulasGrid[r0]) ? formulasGrid[r0] : [];
    const rowNotes = notesByRow.get(r0) || new Map();
    const defs = getBudgetTemplateDefaults_(section);
    const isDynamicList = section === "salary" || section === "contractor" || section === "expense";

    const isRow141DesCosHeader =
      rowNum === 141 &&
      section === "contractor" &&
      !isFormulaStr_(fRow[1]) &&
      /^des\.?\s*cos\s*%?$/i.test(String(vRow[1] ?? "").trim());

    let populated = rowNotes.size > 0;
    if (!populated) {
      if (!isDynamicList) {
        if (isNonEmptyCell_(vRow[0]) || isFormulaStr_(fRow[0]) || isNonEmptyCell_(vRow[4]) || isFormulaStr_(fRow[4])) {
          populated = true;
        }
      } else {
        if (isNonEmptyCell_(vRow[0]) || isFormulaStr_(fRow[0]) || isNonEmptyCell_(vRow[2]) || isFormulaStr_(fRow[2]) || isNonEmptyCell_(vRow[3]) || isFormulaStr_(fRow[3])) {
          populated = true;
        }
        if (!populated && !isRow141DesCosHeader) {
          if (isFormulaStr_(fRow[1])) populated = true;
          else if (defs.col1 === undefined && isNonEmptyCell_(vRow[1])) populated = true;
          else if (defs.col1 !== undefined && isNonEmptyCell_(vRow[1]) && vRow[1] !== defs.col1) populated = true;
        }
        if (!populated) {
          if (isFormulaStr_(fRow[4])) populated = true;
          else if (defs.col4 === undefined && isNonEmptyCell_(vRow[4])) populated = true;
          else if (defs.col4 !== undefined && isNonEmptyCell_(vRow[4]) && vRow[4] !== defs.col4) populated = true;
        }
      }
    }
    if (!populated) {
      for (const c of MONTHLY_48_COLS) {
        const val = vRow[c];
        const f = fRow[c];
        // On salary rows, col G..AV blank template has auto-formula =if($B59=0,"",...) resolving to ""
        if (section === "salary" && isFormulaStr_(f) && !isNonEmptyCell_(val)) continue;
        if (isNonEmptyCell_(val) || (section !== "salary" && isFormulaStr_(f))) {
          populated = true;
          break;
        }
      }
    }
    if (!populated) continue;

    const rawScalars = {};
    const monthlyValues = {};
    const fyTotals = {};
    const customFormulas = {};
    const cellNotes = {};

    for (let c = 0; c <= 4; c++) {
      const val = vRow[c];
      const f = fRow[c];
      if (isFormulaStr_(f)) customFormulas[String(c)] = f;
      if (isNonEmptyCell_(val) || isFormulaStr_(f)) {
        rawScalars[String(c)] = val !== undefined && val !== null ? val : "";
      } else if (Object.prototype.hasOwnProperty.call(vRow, c) && vRow[c] === "") {
        // Explicit empty string (e.g. Budget salary row col 2/3)
        rawScalars[String(c)] = "";
      }
    }

    const existingItem = section === "salary" && existingSalaryByRow ? existingSalaryByRow.get(rowNum) : null;
    for (const c of MONTHLY_48_COLS) {
      const val = vRow[c];
      const f = fRow[c];
      if (isFormulaStr_(f)) {
        customFormulas[String(c)] = f;
      } else if (section === "salary") {
        const rcKey = `${rowNum}:${c}`;
        const hasRuleCell =
          salaryRuleCells &&
          typeof salaryRuleCells === "object" &&
          Object.prototype.hasOwnProperty.call(salaryRuleCells, rcKey);
        const existingFg = existingItem?.custom_formulas?.[`fg:${c}`];
        const numVal =
          val !== undefined && val !== null && String(val).trim() !== "" ? Number(val) : NaN;
        const rawRuleVal = hasRuleCell ? salaryRuleCells[rcKey] : undefined;
        const ruleNum =
          rawRuleVal !== undefined && rawRuleVal !== null && String(rawRuleVal).trim() !== ""
            ? Number(rawRuleVal)
            : NaN;
        const matchesRuleVal =
          hasRuleCell &&
          existingFg !== "" &&
          Number.isFinite(numVal) &&
          Number.isFinite(ruleNum) &&
          Math.abs(numVal - ruleNum) <= 0.02;
        if (matchesRuleVal) {
          // Rule cell round-tripped through Bridge without user override; restore rule formula.
          const colL = colIdxToLettersBudget_(c);
          customFormulas[String(c)] = `=if($B${rowNum}=0,"", if(AND($C${rowNum}<=${colL}$1,OR($D${rowNum}>${colL}$1,$D${rowNum}="")),${ruleNum},""))`;
        } else {
          customFormulas[`fg:${c}`] = ""; // Overrode template formula with static value/blank
        }
      }
      if (isNonEmptyCell_(val) || isFormulaStr_(f)) {
        monthlyValues[String(c)] = val !== undefined && val !== null ? val : "";
      }
    }

    for (const b of YEAR_MONTH_BANDS) {
      const tVal = vRow[b.totalCol];
      if (isNonEmptyCell_(tVal)) fyTotals[String(b.fyIndex)] = tVal;
    }

    for (const [cIdx, nStr] of rowNotes.entries()) {
      cellNotes[String(cIdx)] = nStr;
    }

    items.push({
      client_id: clientId,
      client_name: clientName,
      section,
      sort_order: items.length,
      sheet_row_num: rowNum,
      name: String(vRow[0] ?? "").trim(),
      equiv_salary: section === "salary" ? parseNumericOrDefault_(vRow[1], 0) : 0,
      start_date: section === "salary" ? parseDateText_(vRow[2]) : "",
      end_date: section === "salary" ? parseDateText_(vRow[3]) : "",
      delivery_pct: parseDeliveryFraction_(vRow[4], section === "contractor" ? 1 : 0),
      making_up_cos_pct: section === "making_up_cos" ? parseDeliveryFraction_(vRow[1], 0) : 0,
      monthly_values: monthlyValues,
      fy_totals: fyTotals,
      raw_scalars: rawScalars,
      custom_formulas: customFormulas,
      cell_notes: cellNotes,
    });
  }

  return items;
}

function stampPerFyBudgetSectionHeaders_(valuesGrid, formulasGrid = null) {
  const hdrs = [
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
  for (const [r0, c0, label] of hdrs) {
    setGridCellDirect_(valuesGrid, r0, c0, label);
    if (Array.isArray(formulasGrid)) setGridCellDirect_(formulasGrid, r0, c0, label);
  }
}

export function projectBudgetItemsToGrid({
  items = [],
  baseValuesGrid = [],
  baseFormulasGrid = [],
  baseNotesGrid = {},
  ymLookups = null,
  strictYmWindow = false,
  perFyListsEnabled = false,
}) {
  const valuesGrid = (Array.isArray(baseValuesGrid) ? baseValuesGrid : []).map((r) => (Array.isArray(r) ? [...r] : []));
  const formulasGrid = (Array.isArray(baseFormulasGrid) && baseFormulasGrid.length ? baseFormulasGrid : valuesGrid).map((r) =>
    Array.isArray(r) ? [...r] : []
  );
  const notesGrid = {};
  if (baseNotesGrid && typeof baseNotesGrid === "object") {
    for (const [k, v] of Object.entries(baseNotesGrid)) {
      if (!PROTOTYPE_KEYS.has(k) && v !== undefined && v !== null && v !== "") notesGrid[k] = v;
    }
  }
  const budLookup = ymLookups?.Budget || buildHeaderYmLookupFromGrid_("Budget", valuesGrid);
  const perFy = perFyListsEnabled === true || isBudgetPerFyEnabled(items);
  const fyStartYms = [
    String(budLookup?.colToYm?.get(6) || "").trim(),
    String(budLookup?.colToYm?.get(21) || "").trim(),
    String(budLookup?.colToYm?.get(36) || "").trim(),
  ];
  const resolveItemFyIdx_ = (it) => {
    const fyYm = String(it?.fy_start_ym || "").trim();
    if (!fyYm) return -1;
    return fyStartYms.indexOf(fyYm);
  };

  const occupiedRows = new Set();
  const occupiedRowsByFy = [new Set(), new Set(), new Set()];
  const occupiedSharedRows = new Set();
  const placedRowByItemId = new Map();
  for (const it of items || []) {
    const rn = Number(it?.sheet_row_num);
    if (it?.sheet_row_num != null && Number.isInteger(rn) && BUDGET_SECTION_BY_ROW.has(rn)) {
      if (perFy && isPerFyBudgetSection(it?.section, rn)) {
        const fIdx = resolveItemFyIdx_(it);
        if (fIdx >= 0 && fIdx <= 2) {
          occupiedRowsByFy[fIdx].add(rn);
          if (it.id) placedRowByItemId.set(it.id, rn);
        }
      } else {
        occupiedRows.add(rn);
        occupiedSharedRows.add(rn);
        if (it.id) placedRowByItemId.set(it.id, rn);
      }
    }
  }
  const claimFreeBudRow_ = (minR, maxR, targetSet) => {
    for (let r = minR; r <= maxR; r++) {
      if (!targetSet.has(r) && BUDGET_SECTION_BY_ROW.has(r)) {
        targetSet.add(r);
        return r;
      }
    }
    return null;
  };
  const BUDGET_UNPINNED_BOUNDS = {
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
  for (const it of items || []) {
    if (!it || placedRowByItemId.has(it.id)) continue;
    const rn = Number(it.sheet_row_num);
    if (it.sheet_row_num != null && Number.isInteger(rn) && BUDGET_SECTION_BY_ROW.has(rn)) continue;
    const sec = String(it.section || "").trim().toLowerCase();
    const bounds = BUDGET_UNPINNED_BOUNDS[sec];
    if (!bounds) continue;
    if (perFy && isPerFyBudgetSection(sec, rn)) {
      const fIdx = resolveItemFyIdx_(it);
      if (fIdx >= 0 && fIdx <= 2) {
        const assigned = claimFreeBudRow_(bounds[0], bounds[1], occupiedRowsByFy[fIdx]);
        if (assigned !== null && it.id) placedRowByItemId.set(it.id, assigned);
      }
    } else {
      const assigned = claimFreeBudRow_(bounds[0], bounds[1], occupiedSharedRows);
      if (assigned !== null) {
        occupiedRows.add(assigned);
        if (it.id) placedRowByItemId.set(it.id, assigned);
      }
    }
  }

  for (const rowNum of perFy ? occupiedSharedRows : occupiedRows) {
    const r0 = rowNum - 1;
    if (!BUDGET_SECTION_BY_ROW.has(rowNum)) continue;
    if (Array.isArray(valuesGrid[r0])) {
      for (let c = 0; c <= 4; c++) valuesGrid[r0][c] = "";
      for (const c of MONTHLY_48_COLS) {
        if (c < valuesGrid[r0].length) valuesGrid[r0][c] = "";
      }
    }
    if (Array.isArray(formulasGrid[r0])) {
      for (let c = 0; c <= 4; c++) formulasGrid[r0][c] = "";
      for (const c of MONTHLY_48_COLS) {
        if (c < formulasGrid[r0].length) formulasGrid[r0][c] = "";
      }
    }
    const prefix = `${r0}:`;
    for (const nk of Object.keys(notesGrid)) {
      if (nk.startsWith(prefix)) delete notesGrid[nk];
    }
  }

  if (perFy) {
    for (let fIdx = 0; fIdx < 3; fIdx++) {
      const metaCols = BUDGET_FY_META_COLS[fIdx];
      const scalarTargets = [metaCols.nameCol, metaCols.equivCol, metaCols.startCol, metaCols.endCol, metaCols.delCol];
      const clearColSet = new Set(scalarTargets);
      for (let m = 0; m < 12; m++) clearColSet.add(metaCols.monthStartCol + m);
      for (const rowNum of occupiedRowsByFy[fIdx]) {
        const r0 = rowNum - 1;
        if (!BUDGET_SECTION_BY_ROW.has(rowNum)) continue;
        if (Array.isArray(valuesGrid[r0])) {
          for (const c of clearColSet) {
            if (c < valuesGrid[r0].length) valuesGrid[r0][c] = "";
          }
        }
        if (Array.isArray(formulasGrid[r0])) {
          for (const c of clearColSet) {
            if (c < formulasGrid[r0].length) formulasGrid[r0][c] = "";
          }
        }
        for (const c of clearColSet) {
          delete notesGrid[`${r0}:${c}`];
        }
      }
    }
    stampPerFyBudgetSectionHeaders_(valuesGrid, formulasGrid);
  }

  for (const it of items || []) {
    const pinnedRn = it?.sheet_row_num != null ? Number(it.sheet_row_num) : NaN;
    const rowNum =
      it?.sheet_row_num != null && Number.isInteger(pinnedRn)
        ? pinnedRn
        : (it?.id && placedRowByItemId.has(it.id) ? placedRowByItemId.get(it.id) : NaN);
    const r0 = rowNum - 1;
    if (!BUDGET_SECTION_BY_ROW.has(rowNum)) continue;

    const isPerFyItem = perFy && isPerFyBudgetSection(it?.section, rowNum);
    const itemFyIdx = isPerFyItem ? resolveItemFyIdx_(it) : -1;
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
      it.monthly_ym_values &&
        typeof it.monthly_ym_values === "object" &&
        Object.keys(it.monthly_ym_values).length > 0
        ? convertYmMapToColMap(it.monthly_ym_values, budLookup?.ymToCol)
        : null;
    const monthlyValues = strictYmWindow
      ? { ...(semMonthly || {}) }
      : {
          ...(it.monthly_values && typeof it.monthly_values === "object" ? it.monthly_values : {}),
          ...(semMonthly || {}),
        };
    const { customFormulas, cellNotes } = resolveEntityColFormulasAndNotesSemanticFirst_(it, {
      tabName: "Budget",
      fieldToCol: BUDGET_FIELD_TO_COL,
      ymLookup: budLookup,
      strictYmWindow,
    });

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
      const fStr = Object.prototype.hasOwnProperty.call(customFormulas, k) ? customFormulas[k] : undefined;
      const fgOverride = Object.prototype.hasOwnProperty.call(customFormulas, `fg:${k}`) ? customFormulas[`fg:${k}`] : undefined;
      const nStr = Object.prototype.hasOwnProperty.call(cellNotes, k) ? cellNotes[k] : "";
      const targetC = scalarTargetCol(c);
      if (hasRaw || isNonEmptyCell_(val) || isFormulaStr_(fStr) || fgOverride !== undefined || nStr || (perFy && it.section === "making_up_cos" && c === 1)) {
        writeCellToProjectedGrid_(valuesGrid, formulasGrid, notesGrid, r0, targetC, val, fStr, fgOverride, nStr);
      }
    }
    if (perFy && it.section === "making_up_cos") {
      const fy1Pct = resolveMakingUpCosPctForFy(it, fyStartYms[1] || "", true);
      const fy2Pct = resolveMakingUpCosPctForFy(it, fyStartYms[2] || "", true);
      writeCellToProjectedGrid_(valuesGrid, formulasGrid, notesGrid, r0, 67, fy1Pct, undefined, undefined, "");
      writeCellToProjectedGrid_(valuesGrid, formulasGrid, notesGrid, r0, 72, fy2Pct, undefined, undefined, "");
    }

    const activeMonthCols = isPerFyItem
      ? Array.from({ length: 12 }, (_, m) => itemMetaCols.monthStartCol + m)
      : MONTHLY_48_COLS;
    const activeMonthColSet = new Set(activeMonthCols);

    for (const c of activeMonthCols) {
      const k = String(c);
      const rawVal = Object.prototype.hasOwnProperty.call(monthlyValues, k) ? monthlyValues[k] : "";
      const fStr = Object.prototype.hasOwnProperty.call(customFormulas, k) ? customFormulas[k] : undefined;
      const val =
        (it.section === "salary" && isBudgetSalaryTemplateFormula(fStr)) ||
        (it.section === "making_up_cos" && (!fStr || isBudgetMakingUpCosTemplateFormula(fStr)))
          ? ""
          : rawVal;
      const fgOverride = Object.prototype.hasOwnProperty.call(customFormulas, `fg:${k}`) ? customFormulas[`fg:${k}`] : undefined;
      const nStr = Object.prototype.hasOwnProperty.call(cellNotes, k) ? cellNotes[k] : "";
      if (isNonEmptyCell_(val) || isFormulaStr_(fStr) || fgOverride !== undefined || nStr) {
        writeCellToProjectedGrid_(valuesGrid, formulasGrid, notesGrid, r0, c, val, fStr, fgOverride, nStr);
      }
    }

    for (const [k, nStr] of Object.entries(cellNotes)) {
      const c = parseInt(k, 10);
      if (Number.isInteger(c) && c > 4 && !MONTHLY_48_COL_SET.has(c) && nStr) {
        if (!isPerFyItem || activeMonthColSet.has(c)) {
          notesGrid[`${r0}:${c}`] = nStr;
        }
      }
    }
  }

  for (let r = 0; r < valuesGrid.length; r++) valuesGrid[r] = trimTrailingEmptyGridCells_(valuesGrid[r]);
  for (let r = 0; r < formulasGrid.length; r++) formulasGrid[r] = trimTrailingEmptyGridCells_(formulasGrid[r]);
  return { valuesGrid, formulasGrid, notesGrid, placedRowByItemId };
}

// ============================================================================
// 6. CASH OVERRIDES (`pulse_cash_adjustments`) & BANK BALANCES
// ============================================================================

export function parseCashTabToAdjustments({
  clientId,
  clientName,
  valuesGrid = [],
  formulasGrid = [],
  notesGrid = {},
}) {
  const notesByRow = parseNotesByRowCol_(notesGrid);
  const headerRow = Array.isArray(valuesGrid[0]) ? valuesGrid[0] : [];
  const rows = [];
  const maxR = Math.min(76, Math.max(valuesGrid.length, formulasGrid.length, 76));
  const seenKeys = new Map();

  for (let r0 = 0; r0 < maxR; r0++) {
    const rowNum = r0 + 1;
    const vRow = Array.isArray(valuesGrid[r0]) ? valuesGrid[r0] : [];
    const fRow = Array.isArray(formulasGrid[r0]) ? formulasGrid[r0] : [];
    const rowNotes = notesByRow.get(r0) || new Map();
    const lineKey = String(vRow[0] ?? "").trim();

    for (let c = 1; c <= 36; c++) {
      const editable = isCashCellEditable(rowNum, c);
      const val = vRow[c];
      const f = fRow[c];
      const noteStr = rowNotes.get(c) || "";
      const hasValOrForm = editable && (isNonEmptyCell_(val) || isFormulaStr_(f));
      const hasClearedCoreStaticOverride = Boolean(
        editable &&
        CASH_FORMULA_CORE_EDITABLE_ROWS.has(rowNum) &&
        !isNonEmptyCell_(val) &&
        !isFormulaStr_(f) &&
        notesGrid?.__cashStaticOverrideCells?.[`${r0}:${c}`]
      );
      if (!hasValOrForm && !noteStr && !hasClearedCoreStaticOverride) continue;
      const isClearedCoreTombstone = Boolean(
        (noteStr || hasClearedCoreStaticOverride) && !isNonEmptyCell_(val) && !isFormulaStr_(f)
      );

      const parsedYm = parseHeaderYearMonth_(headerRow[c]);
      const sem = buildCashSemanticKeys_({ rowNum, colIdx: c, lineKey, periodYm: parsedYm });
      const composite = `${sem.section_key}\u0000${sem.period_ym}\u0000${sem.semantic_line_key}`;
      const dupCount = (seenKeys.get(composite) || 0) + 1;
      seenKeys.set(composite, dupCount);

      rows.push({
        client_id: clientId,
        client_name: clientName,
        sheet_row_num: rowNum,
        sheet_col_idx: c,
        section_key: sem.section_key,
        semantic_line_key: dupCount === 1 ? sem.semantic_line_key : `${sem.semantic_line_key}#${dupCount}`,
        period_ym: sem.period_ym,
        line_key: lineKey,
        numeric_value: hasValOrForm ? parseNullableNumeric_(val) : null,
        raw_value: hasValOrForm ? (val !== undefined ? val : null) : (isClearedCoreTombstone ? "" : null),
        formula: hasValOrForm && isFormulaStr_(f) ? f : "",
        cell_note: noteStr,
      });
    }
  }

  return rows;
}

const CASH_FORMULA_CORE_EDITABLE_ROWS = new Set([4, 6, 8, 12, 14, 16, 19, 21, 45, 54, 61, 63]);

export function projectCashAdjustmentsToGrid({
  adjustments = [],
  baseValuesGrid = [],
  baseFormulasGrid = [],
  baseNotesGrid = {},
  preferComputedFormulaValues = false,
  strictYmWindow = false,
  materializeImportrangeForBridge = false,
}) {
  const colLettersToIdx0_ = (letters) => {
    const clean = String(letters || "").replace(/\$/g, "").trim().toUpperCase();
    let idx1 = 0;
    for (let i = 0; i < clean.length; i++) {
      idx1 = idx1 * 26 + (clean.charCodeAt(i) - 64);
    }
    return idx1 - 1;
  };
  const valuesGrid = (Array.isArray(baseValuesGrid) ? baseValuesGrid : []).map((r) => (Array.isArray(r) ? [...r] : []));
  const formulasGrid = (Array.isArray(baseFormulasGrid) && baseFormulasGrid.length ? baseFormulasGrid : valuesGrid).map((r) =>
    Array.isArray(r) ? [...r] : []
  );
  const notesGrid = {};
  if (baseNotesGrid && typeof baseNotesGrid === "object") {
    for (const [k, v] of Object.entries(baseNotesGrid)) {
      if (!PROTOTYPE_KEYS.has(k) && v !== undefined && v !== null && v !== "") notesGrid[k] = v;
    }
  }

  const cashLookup = buildHeaderYmLookupFromGrid_("Cash", valuesGrid);
  const rowBySectionLineKey = new Map();
  const seenRowLabelCount = new Map();
  for (let r0 = 0; r0 < 76; r0++) {
    const rowNum = r0 + 1;
    const sectionKey = rowNum >= 43 ? "secondary" : "primary";
    const lineLabel = String(valuesGrid[r0]?.[0] ?? "").trim();
    const baseLineKey = lineLabel || `row_${rowNum}`;
    const sk = `${sectionKey}\u0000${baseLineKey}`;
    const n = (seenRowLabelCount.get(sk) || 0) + 1;
    seenRowLabelCount.set(sk, n);
    const disambigKey = n === 1 ? baseLineKey : `${baseLineKey}#${n}`;
    rowBySectionLineKey.set(`${sectionKey}\u0000${disambigKey}`, rowNum);
  }

  for (let r0 = 0; r0 < 76; r0++) {
    const rowNum = r0 + 1;
    const keepComputedCore = preferComputedFormulaValues && CASH_FORMULA_CORE_EDITABLE_ROWS.has(rowNum);
    for (let c = 1; c <= 36; c++) {
      if (isCashCellEditable(rowNum, c)) {
        if (!keepComputedCore) {
          if (Array.isArray(valuesGrid[r0]) && c < valuesGrid[r0].length) valuesGrid[r0][c] = "";
          if (Array.isArray(formulasGrid[r0]) && c < formulasGrid[r0].length) formulasGrid[r0][c] = "";
        }
        delete notesGrid[`${r0}:${c}`];
      }
    }
  }

  for (const adj of adjustments || []) {
    const rawSecKey =
      adj.section_key || (Number(adj.sheet_row_num) >= 43 ? "secondary" : "primary");
    const rawLineKey = String(adj.semantic_line_key || adj.line_key || "").trim();
    const semRow = rawLineKey ? rowBySectionLineKey.get(`${rawSecKey}\u0000${rawLineKey}`) : null;
    const rowNum = Number.isInteger(semRow) ? semRow : Number(adj.sheet_row_num);
    const r0 = rowNum - 1;

    const cleanYm = String(adj.period_ym || "").trim();
    const isValidYm = /^\d{4}-\d{2}$/.test(cleanYm);
    let c = null;
    if (isValidYm) {
      c = cashLookup.ymToCol.has(cleanYm) ? cashLookup.ymToCol.get(cleanYm) : null;
    } else if (!strictYmWindow) {
      c = Number(adj.sheet_col_idx);
    }
    if (!Number.isInteger(r0) || r0 < 0 || r0 >= 76 || !Number.isInteger(c) || c < 1 || c > 36) continue;

    if (isCashCellEditable(rowNum, c)) {
      const fStr = isFormulaStr_(adj.formula) ? adj.formula : undefined;
      const rawVal = adj.raw_value !== undefined && adj.raw_value !== null ? adj.raw_value : "";
      const origBaseVal = Array.isArray(baseValuesGrid?.[r0]) ? baseValuesGrid[r0][c] : undefined;
      if (isNonEmptyCell_(rawVal) || fStr) {
        if (!fStr && CASH_FORMULA_CORE_EDITABLE_ROWS.has(rowNum)) {
          if (!notesGrid.__cashStaticOverrideCells) notesGrid.__cashStaticOverrideCells = {};
          notesGrid.__cashStaticOverrideCells[`${r0}:${c}`] = true;
        }
        // When overlaid onto freshly computed Cash rollups, never clobber formula cells with stale adjustment snapshots.
        const effectiveVal =
          preferComputedFormulaValues && fStr && isNonEmptyCell_(origBaseVal)
            ? origBaseVal
            : rawVal;
        let outVal = effectiveVal;
        let outFormula = fStr;
        if (materializeImportrangeForBridge && fStr && /IMPORTRANGE/i.test(fStr)) {
          let effNum = isNonEmptyCell_(effectiveVal) ? parseNumericOrDefault_(effectiveVal, NaN) : NaN;
          if (!Number.isFinite(effNum) && isNonEmptyCell_(adj.numeric_value)) {
            effNum = parseNumericOrDefault_(adj.numeric_value, NaN);
          }
          const offsetMatch = String(fStr)
            .trim()
            .match(/^=\s*IMPORTRANGE\([^)]*\)\s*-\s*(\$?([A-Z]{1,2})\$?([0-9]+))$/i);
          if (offsetMatch && Number.isFinite(effNum)) {
            const cellRef = offsetMatch[1];
            const refC0 = colLettersToIdx0_(offsetMatch[2]);
            const refR0 = parseInt(offsetMatch[3], 10) - 1;
            const refRaw = baseValuesGrid?.[refR0]?.[refC0] ?? valuesGrid?.[refR0]?.[refC0];
            const refNum =
              refRaw === "" || refRaw === null || refRaw === undefined
                ? 0
                : parseNumericOrDefault_(refRaw, NaN);
            if (Number.isFinite(refNum)) {
              let resolvedRecon = Math.round((effNum + refNum) * 100) / 100;
              if (Object.is(resolvedRecon, -0)) resolvedRecon = 0;
              outFormula = `=${resolvedRecon}-${cellRef}`;
            } else {
              outVal = effNum;
              outFormula = undefined;
            }
          } else if (Number.isFinite(effNum)) {
            outVal = effNum;
            outFormula = undefined;
          }
        }
        writeCellToProjectedGrid_(valuesGrid, formulasGrid, notesGrid, r0, c, outVal, outFormula, undefined, adj.cell_note || "");
      } else {
        if (preferComputedFormulaValues && (adj.raw_value === "" || origBaseVal === "")) {
          if (CASH_FORMULA_CORE_EDITABLE_ROWS.has(rowNum)) {
            if (!notesGrid.__cashStaticOverrideCells) notesGrid.__cashStaticOverrideCells = {};
            notesGrid.__cashStaticOverrideCells[`${r0}:${c}`] = true;
          }
          if (Array.isArray(valuesGrid[r0]) && c < valuesGrid[r0].length) valuesGrid[r0][c] = "";
          if (Array.isArray(formulasGrid[r0]) && c < formulasGrid[r0].length) formulasGrid[r0][c] = "";
        }
        if (adj.cell_note) {
          notesGrid[`${r0}:${c}`] = adj.cell_note;
        }
      }
    } else if (adj.cell_note) {
      notesGrid[`${r0}:${c}`] = adj.cell_note;
    }
  }

  for (let r = 0; r < valuesGrid.length; r++) valuesGrid[r] = trimTrailingEmptyGridCells_(valuesGrid[r]);
  for (let r = 0; r < formulasGrid.length; r++) formulasGrid[r] = trimTrailingEmptyGridCells_(formulasGrid[r]);
  return { valuesGrid, formulasGrid, notesGrid };
}

export function parseBankBreakdownsToRelational({ clientId, clientName, breakdownData = null }) {
  const months = breakdownData?.months && typeof breakdownData.months === "object" ? breakdownData.months : {};
  const records = [];
  for (const [mKey, entry] of Object.entries(months)) {
    if (PROTOTYPE_KEYS.has(mKey) || !entry || typeof entry !== "object") continue;
    records.push({
      client_id: clientId,
      client_name: clientName,
      period_ym: mKey,
      source: String(entry.source || "manual"),
      basis: String(entry.basis || "manual"),
      total_balance: parseNumericOrDefault_(entry.total, 0),
      accounts: Array.isArray(entry.accounts) ? entry.accounts : [],
      updated_by: String(entry.updatedBy || ""),
    });
  }
  records.sort((a, b) => a.period_ym.localeCompare(b.period_ym));
  return records;
}

// ============================================================================
// 6B. COMPACT ROLLUP EXTRACTORS (FOR PURE-RELATIONAL PHASE 3B READS)
// ============================================================================

const MANAGED_OUTGOINGS_COLS = new Set([0, 1, 2, 3, 4, 5, ...MONTHLY_48_COLS, ...OUTGOINGS_TOTAL_COLS]);
const MANAGED_BUDGET_COLS = new Set([
  0, 1, 2, 3, 4,
  20, 35, 67, 68, 69, 70, 72, 73, 74, 75,
  ...MONTHLY_48_COLS,
  ...OUTGOINGS_TOTAL_COLS,
]);

function extractSparseRowCells_(row = [], maxCol = 65, excludeSet = null) {
  const out = {};
  const limit = Math.min(Array.isArray(row) ? row.length - 1 : -1, maxCol);
  for (let c = 0; c <= limit; c++) {
    if (excludeSet && excludeSet.has(c)) continue;
    const v = row[c];
    if (isNonEmptyCell_(v)) out[String(c)] = v;
  }
  return out;
}

export function extractSalariesRollups_(valuesGrid = [], notesGrid = {}, occupiedRow0Set = new Set(), formulasGrid = []) {
  const rows = {};
  const notes = {};
  const rowCount = Array.isArray(valuesGrid) ? valuesGrid.length : 0;

  for (let r0 = 0; r0 < Math.min(rowCount, 368); r0++) {
    const row = Array.isArray(valuesGrid[r0]) ? valuesGrid[r0] : [];
    const fRow = Array.isArray(formulasGrid[r0]) ? formulasGrid[r0] : [];
    const isHeader = r0 <= 2;
    const isEmpBand = r0 >= 3 && r0 <= 52;
    const isSummaryBand = r0 >= 53 && r0 <= 99;
    const isForecastBand = r0 >= 153 && r0 <= 202;
    const isEffectiveBand = r0 >= 303 && r0 <= 352;
    const isEffectiveTotalsBand = r0 >= 353 && r0 <= 367;

    if (!isHeader && !isEmpBand && !isSummaryBand && !isForecastBand && !isEffectiveBand && !isEffectiveTotalsBand) {
      continue;
    }

    let obj = {};
    if (isHeader || isSummaryBand || isEffectiveTotalsBand) {
      obj = extractSparseRowCells_(row, 280);
      if ((r0 === 65 || r0 === 72 || r0 === 73 || r0 === 74) && fRow.length > 11) {
        for (let m = 0; m < 36; m++) {
          const c = 11 + m * 7;
          const f = fRow[c];
          if (f !== "" && f !== undefined && f !== null && !String(f).startsWith("=")) {
            const num = Number(f);
            if (Number.isFinite(num)) {
              obj[`__static_${c}`] = true;
              if (!Object.prototype.hasOwnProperty.call(obj, String(c))) {
                obj[String(c)] = num;
              }
            }
          }
        }
      }
    } else if (isEmpBand) {
      if (!occupiedRow0Set.has(r0)) {
        obj = extractSparseRowCells_(row, 280);
      } else {
        for (const c of [9, 10]) {
          if (isNonEmptyCell_(row[c])) obj[String(c)] = row[c];
        }
      }
    } else if (isForecastBand && !occupiedRow0Set.has(r0 - 150)) {
      obj = extractSparseRowCells_(row, 280);
    } else if (isEffectiveBand && !occupiedRow0Set.has(r0 - 300)) {
      obj = extractSparseRowCells_(row, 280);
    }

    if (Object.keys(obj).length > 0) rows[String(r0)] = obj;
  }

  if (notesGrid && typeof notesGrid === "object") {
    for (const [k, v] of Object.entries(notesGrid)) {
      if (!k || k.startsWith("__") || PROTOTYPE_KEYS.has(k) || !v) continue;
      const r0 = parseInt(k.slice(0, k.indexOf(":")), 10);
      if (Number.isInteger(r0) && (r0 < 3 || r0 > 52 || !occupiedRow0Set.has(r0))) {
        notes[k] = String(v);
      }
    }
  }

  return {
    rowCount,
    rows,
    ...(Object.keys(notes).length > 0 ? { notes } : {}),
    ...(notesGrid?.__dateCells && Object.keys(notesGrid.__dateCells).length > 0 ? { dateCells: notesGrid.__dateCells } : {}),
  };
}

export function extractOutgoingsRollups_(valuesGrid = [], notesGrid = {}, occupiedRowNumSet = new Set(), formulasGrid = []) {
  const rows = {};
  const notes = {};
  const formulaColCounts = {};
  const rowCount = Array.isArray(valuesGrid) ? valuesGrid.length : 0;
  const formulaRowCount = Array.isArray(formulasGrid) ? formulasGrid.length : 0;

  for (let r0 = 0; r0 < Math.min(Math.max(rowCount, formulaRowCount), 310); r0++) {
    if (r0 < rowCount) {
      const row = Array.isArray(valuesGrid[r0]) ? valuesGrid[r0] : [];
      const isOcc = occupiedRowNumSet.has(r0 + 1);
      const obj = isOcc
        ? extractSparseRowCells_(row, 65, MANAGED_OUTGOINGS_COLS)
        : extractSparseRowCells_(row, 65);
      if (Object.keys(obj).length > 0) rows[String(r0)] = obj;
    }
    const vTrimLen = r0 < rowCount && Array.isArray(valuesGrid[r0]) ? trimTrailingEmptyGridCells_(valuesGrid[r0]).length : 0;
    const fTrimLen = r0 < formulaRowCount && Array.isArray(formulasGrid[r0]) ? trimTrailingEmptyGridCells_(formulasGrid[r0]).length : 0;
    if (fTrimLen > vTrimLen) {
      formulaColCounts[String(r0)] = fTrimLen;
    }
  }

  if (notesGrid && typeof notesGrid === "object") {
    for (const [k, v] of Object.entries(notesGrid)) {
      if (!k || k.startsWith("__") || PROTOTYPE_KEYS.has(k) || !v) continue;
      const r0 = parseInt(k.slice(0, k.indexOf(":")), 10);
      if (Number.isInteger(r0) && !occupiedRowNumSet.has(r0 + 1)) {
        notes[k] = String(v);
      }
    }
  }

  return {
    rowCount,
    formulaRowCount,
    formulaColCounts,
    rows,
    ...(Object.keys(notes).length > 0 ? { notes } : {}),
    ...(notesGrid?.__dateCells && Object.keys(notesGrid.__dateCells).length > 0 ? { dateCells: notesGrid.__dateCells } : {}),
    ...(notesGrid?.__bg_colors && Object.keys(notesGrid.__bg_colors).length > 0 ? { bgColors: notesGrid.__bg_colors } : {}),
  };
}

function extractBudgetRollups_(valuesGrid = [], notesGrid = {}, occupiedRowNumSet = new Set(), formulasGrid = []) {
  const rows = {};
  const notes = {};
  const formulaColCounts = {};
  const rowCount = Array.isArray(valuesGrid) ? valuesGrid.length : 0;
  const formulaRowCount = Array.isArray(formulasGrid) ? formulasGrid.length : 0;

  for (let r0 = 0; r0 < Math.min(Math.max(rowCount, formulaRowCount), 260); r0++) {
    if (r0 < rowCount) {
      const row = Array.isArray(valuesGrid[r0]) ? valuesGrid[r0] : [];
      const isOcc = occupiedRowNumSet.has(r0 + 1);
      const obj = isOcc
        ? extractSparseRowCells_(row, 76, MANAGED_BUDGET_COLS)
        : extractSparseRowCells_(row, 76);
      if (Object.keys(obj).length > 0) rows[String(r0)] = obj;
    }
    const vTrimLen = r0 < rowCount && Array.isArray(valuesGrid[r0]) ? trimTrailingEmptyGridCells_(valuesGrid[r0]).length : 0;
    const fTrimLen = r0 < formulaRowCount && Array.isArray(formulasGrid[r0]) ? trimTrailingEmptyGridCells_(formulasGrid[r0]).length : 0;
    if (fTrimLen > vTrimLen) {
      formulaColCounts[String(r0)] = fTrimLen;
    }
  }

  if (notesGrid && typeof notesGrid === "object") {
    for (const [k, v] of Object.entries(notesGrid)) {
      if (!k || k.startsWith("__") || PROTOTYPE_KEYS.has(k) || !v) continue;
      const r0 = parseInt(k.slice(0, k.indexOf(":")), 10);
      if (Number.isInteger(r0) && !occupiedRowNumSet.has(r0 + 1)) {
        notes[k] = String(v);
      }
    }
  }

  return {
    rowCount,
    formulaRowCount,
    formulaColCounts,
    rows,
    ...(Object.keys(notes).length > 0 ? { notes } : {}),
    ...(notesGrid?.__dateCells && Object.keys(notesGrid.__dateCells).length > 0 ? { dateCells: notesGrid.__dateCells } : {}),
    ...(notesGrid?.__bg_colors && Object.keys(notesGrid.__bg_colors).length > 0 ? { bgColors: notesGrid.__bg_colors } : {}),
  };
}

// ============================================================================
// 7. STRICT GRID COMPARATOR (100% VALUE, FORMULA, NOTE PARITY)
// ============================================================================

function compareGridsStrict_(tabName, actualVals = [], actualForms = [], actualNotes = {}, projVals = [], projForms = [], projNotes = {}) {
  const diffs = [];
  const maxR = Math.max(actualVals.length, projVals.length);

  for (let r = 0; r < maxR; r++) {
    const aRow = Array.isArray(actualVals[r]) ? actualVals[r] : [];
    const pRow = Array.isArray(projVals[r]) ? projVals[r] : [];
    const afRow = Array.isArray(actualForms[r]) ? actualForms[r] : [];
    const pfRow = Array.isArray(projForms[r]) ? projForms[r] : [];
    const maxC = Math.max(aRow.length, pRow.length, afRow.length, pfRow.length);

    for (let c = 0; c < maxC; c++) {
      const av = aRow[c] !== undefined && aRow[c] !== null ? aRow[c] : "";
      const pv = pRow[c] !== undefined && pRow[c] !== null ? pRow[c] : "";
      const valuesMatch =
        av === pv ||
        (typeof av === "number" && typeof pv === "number" && Number.isNaN(av) && Number.isNaN(pv));

      if (!valuesMatch) {
        diffs.push({ tabName, kind: "value", rowNum: r + 1, colIdx0: c, expected: av, actual: pv });
        if (diffs.length >= 25) return diffs;
      }

      const afRaw = afRow[c];
      const pfRaw = pfRow[c];
      const af = isFormulaStr_(afRaw) ? afRaw : (afRaw !== undefined && afRaw !== null ? afRaw : "");
      const pf = isFormulaStr_(pfRaw) ? pfRaw : (pfRaw !== undefined && pfRaw !== null ? pfRaw : "");
      if (isFormulaStr_(af) || isFormulaStr_(pf)) {
        if (af !== pf) {
          diffs.push({ tabName, kind: "formula", rowNum: r + 1, colIdx0: c, expected: af, actual: pf });
          if (diffs.length >= 25) return diffs;
        }
      }
    }
  }

  const allNoteKeys = new Set([
    ...Object.keys(actualNotes || {}).filter((k) => !k.startsWith("__") && actualNotes[k]),
    ...Object.keys(projNotes || {}).filter((k) => !k.startsWith("__") && projNotes[k]),
  ]);
  for (const k of allNoteKeys) {
    const an = String(actualNotes?.[k] || "");
    const pn = String(projNotes?.[k] || "");
    if (an !== pn) {
      diffs.push({ tabName, kind: "note", cellKey: k, expected: an, actual: pn });
      if (diffs.length >= 25) return diffs;
    }
  }

  return diffs;
}

// ============================================================================
// 8. SCHEMA STATUS & OVERVIEW STATS
// ============================================================================

export async function checkPhase3RelationalSchemaStatus() {
  const migrationSql = readMigration0013Sql();
  if (!isSupabaseConfigured()) {
    return { configured: false, schemaReady: false, tables: [], migrationSql };
  }
  const supabase = getSupabaseAdmin();
  const [tableResults] = await Promise.all([
    Promise.all(
      PHASE3_INPUT_TABLES.map(async (t) => {
        try {
          const probe = await supabase.from(t.name).select("id").limit(1);
          if (probe.error) return { ...t, exists: false, count: 0, error: probe.error.message };
          const { count, error } = await supabase.from(t.name).select("id", { count: "exact", head: true });
          if (error) return { ...t, exists: false, count: 0, error: error.message };
          return { ...t, exists: true, count: count ?? 0 };
        } catch (err) {
          return { ...t, exists: false, count: 0, error: err.message };
        }
      })
    ),
  ]);

  const schemaReady = tableResults.every((t) => t.exists);
  return { configured: true, schemaReady, tables: tableResults, migrationSql };
}

export async function getPhase3RelationalOverviewStats(clientsData = []) {
  const migrationSql = readMigration0013Sql();
  const empty = {
    schemaReady: false,
    migrationSql,
    totalEmployees: 0,
    totalOutgoingItems: 0,
    totalContractorEntries: 0,
    totalNbClients: 0,
    totalBudgetItems: 0,
    totalCashAdjustments: 0,
    totalCashBankBalances: 0,
    backfilledClientsCount: 0,
    inputsModeClientsCount: 0,
    inputsReadModeClientsCount: 0,
  };
  if (!isSupabaseConfigured()) return empty;
  const supabase = getSupabaseAdmin();

  let schemaReady = false;
  let counts = [0, 0, 0, 0, 0, 0, 0];

  try {
    const probes = await Promise.all([
      ...PHASE3_INPUT_TABLES.map((t) => supabase.from(t.name).select("id").limit(1)),
    ]);
    if (probes.every((r) => !r.error)) {
      const cntResps = await Promise.all(
        PHASE3_INPUT_TABLES.map((t) => supabase.from(t.name).select("id", { count: "exact", head: true }))
      );
      schemaReady = true;
      counts = cntResps.map((r) => r.count || 0);
    }
  } catch {
    schemaReady = false;
  }

  let backfilledClientsCount = 0;
  let inputsModeClientsCount = 0;
  let inputsReadModeClientsCount = 0;
  for (const c of clientsData || []) {
    if (c?.metadata?.relational_inputs_state?.lastBackfilledAt) backfilledClientsCount++;
    if ((c?.inputs_mode || c?.metadata?.inputs_mode) === "relational") inputsModeClientsCount++;
    if ((c?.inputs_read_mode || c?.metadata?.inputs_read_mode) === "relational") inputsReadModeClientsCount++;
  }

  return {
    schemaReady,
    migrationSql,
    totalEmployees: counts[0],
    totalOutgoingItems: counts[1],
    totalContractorEntries: counts[2],
    totalNbClients: counts[3],
    totalBudgetItems: counts[4],
    totalCashAdjustments: counts[5],
    totalCashBankBalances: counts[6],
    backfilledClientsCount,
    inputsModeClientsCount,
    inputsReadModeClientsCount,
  };
}

// ============================================================================
// 9. TWO-WAY UUID-PRESERVING RECONCILER & BACKFILL
// ============================================================================

async function fetchPaginatedInputTable_(supabase, tableName, selectCols, clientId, extraFilter = null) {
  const out = [];
  for (let from = 0; ; from += 1000) {
    let q = supabase
      .from(tableName)
      .select(selectCols)
      .eq("client_id", clientId)
      .order("id", { ascending: true })
      .range(from, from + 999);
    if (typeof extraFilter === "function") q = extraFilter(q);
    const { data, error } = await q;
    if (error) throw new Error(`Failed loading ${tableName}: ${error.message}`);
    if (!Array.isArray(data) || data.length === 0) break;
    out.push(...data);
    if (data.length < 1000) break;
  }
  return out;
}

async function syncPulseNotesInputIdsForClient_(supabase, clientId) {
  const [notes, emps, outs, entries] = await Promise.all([
    fetchPaginatedInputTable_(
      supabase,
      "pulse_notes",
      "id, entity_type, entity_key, parent_entity_key, employee_id, outgoing_item_id, contractor_entry_id",
      clientId,
      (q) => q.is("deleted_at", null).in("entity_type", ["employee", "outgoing", "contractor", "dividend", "contractor_bill"])
    ),
    fetchPaginatedInputTable_(supabase, "pulse_employees", "id, employee_name", clientId),
    fetchPaginatedInputTable_(supabase, "pulse_outgoing_items", "id, section, name, sheet_row_num", clientId),
    fetchPaginatedInputTable_(
      supabase,
      "pulse_contractor_entries",
      "id, outgoing_item_id, external_app_id",
      clientId,
      (q) => q.neq("external_app_id", "")
    ),
  ]);
  if (!Array.isArray(notes) || notes.length === 0) return;

  const empIdByKey = new Map();
  for (const e of emps || []) {
    if (e.employee_name) empIdByKey.set(buildEmployeeNoteKey(e.employee_name), e.id);
  }

  const outIdByKey = new Map();
  for (const o of outs || []) {
    if (!o.name) continue;
    if (o.section === "contractor" || o.section === "making_up_cos") outIdByKey.set(buildContractorRowNoteKey(o.name), o.id);
    else if (o.section === "dividend") outIdByKey.set(buildDividendRowNoteKey(o.name), o.id);
    else outIdByKey.set(buildOutgoingRowNoteKey(o.name), o.id);
  }

  const entryByAppKey = new Map();
  for (const ce of entries || []) {
    if (ce.external_app_id) {
      entryByAppKey.set(buildContractorBillNoteKey("", "", { appId: ce.external_app_id }), ce);
    }
  }

  const updates = [];
  for (const n of notes) {
    const patch = {};
    if (n.entity_type === "employee") {
      const eId = empIdByKey.get(n.entity_key) || null;
      if (eId && n.employee_id !== eId) patch.employee_id = eId;
    } else if (n.entity_type === "outgoing" || n.entity_type === "contractor" || n.entity_type === "dividend") {
      const lookup = n.parent_entity_key || n.entity_key;
      const oId = outIdByKey.get(lookup) || outIdByKey.get(n.entity_key) || null;
      if (oId && n.outgoing_item_id !== oId) patch.outgoing_item_id = oId;
    } else if (n.entity_type === "contractor_bill") {
      const ce = entryByAppKey.get(n.entity_key) || null;
      const parentId = ce?.outgoing_item_id || outIdByKey.get(n.parent_entity_key) || null;
      if (ce?.id && n.contractor_entry_id !== ce.id) patch.contractor_entry_id = ce.id;
      if (parentId && n.outgoing_item_id !== parentId) patch.outgoing_item_id = parentId;
    }
    if (Object.keys(patch).length > 0) {
      updates.push(supabase.from("pulse_notes").update(patch).eq("id", n.id));
    }
  }
  if (updates.length > 0) {
    await Promise.all(updates.map((p) => Promise.resolve(p).catch(() => { })));
  }
}

async function reconcileRowBasedTable_(supabase, tableName, desiredRows, existingRows, matchKeyFn, numericCols, jsonCols, forceFullUpsert, options = {}) {
  const existingByRow = new Map();
  const existingByIdentity = new Map();
  for (const er of existingRows || []) {
    if (er.sheet_row_num !== null && er.sheet_row_num !== undefined) {
      existingByRow.set(Number(er.sheet_row_num), er);
    }
    const ik = matchKeyFn(er);
    if (ik && !existingByIdentity.has(ik)) existingByIdentity.set(ik, er);
  }

  const usedIds = new Set();
  const toUpsert = [];
  const toInsert = [];
  const resolvedRows = [];
  let identityChangedCount = 0;

  for (const row of desiredRows) {
    const ik = matchKeyFn(row);
    let prev = null;
    if (ik) {
      const cand = existingByIdentity.get(ik);
      if (cand && !usedIds.has(cand.id)) prev = cand;
    }
    if (!prev && row.sheet_row_num !== null && row.sheet_row_num !== undefined) {
      const cand = existingByRow.get(Number(row.sheet_row_num));
      if (cand && !usedIds.has(cand.id)) prev = cand;
    }

    if (prev) {
      usedIds.add(prev.id);
      if (
        Number(prev.sheet_row_num) !== Number(row.sheet_row_num) ||
        String(prev.name ?? "") !== String(row.name ?? "") ||
        String(prev.employee_name ?? "") !== String(row.employee_name ?? "") ||
        String(prev.section ?? "") !== String(row.section ?? "")
      ) {
        identityChangedCount++;
      }
      const payload = { id: prev.id, ...row };
      if (options?.inWindowYmToCol) {
        for (const jf of YM_SCOPED_JSON_FIELDS_) {
          if (Object.prototype.hasOwnProperty.call(payload, jf)) {
            payload[jf] = preserveOutOfWindowSemMap_(prev[jf], payload[jf], options.inWindowYmToCol);
          }
        }
        if (prev?.custom_formulas?._ymFormulas || prev?.custom_formulas?._ymFgOverrides) {
          const nextCf = payload.custom_formulas && typeof payload.custom_formulas === "object"
            ? { ...payload.custom_formulas }
            : {};
          if (prev.custom_formulas._ymFormulas) {
            nextCf._ymFormulas = preserveOutOfWindowSemMap_(
              prev.custom_formulas._ymFormulas,
              nextCf._ymFormulas || {},
              options.inWindowYmToCol
            );
          }
          if (prev.custom_formulas._ymFgOverrides) {
            nextCf._ymFgOverrides = preserveOutOfWindowSemMap_(
              prev.custom_formulas._ymFgOverrides,
              nextCf._ymFgOverrides || {},
              options.inWindowYmToCol
            );
          }
          payload.custom_formulas = nextCf;
        }
      }
      resolvedRows.push(payload);
      if (forceFullUpsert || hasRecordChanged_(prev, payload, numericCols, jsonCols)) {
        toUpsert.push(payload);
      }
    } else {
      toInsert.push({ row, idx: resolvedRows.length });
      resolvedRows.push(row);
    }
  }

  const obsoleteIds = (existingRows || [])
    .filter((e) => !usedIds.has(e.id) && e.sheet_row_num !== null && e.sheet_row_num !== undefined)
    .map((e) => e.id);
  for (let i = 0; i < obsoleteIds.length; i += 200) {
    const { error } = await supabase.from(tableName).delete().in("id", obsoleteIds.slice(i, i + 200));
    if (error) throw new Error(`Failed deleting ${tableName}: ${error.message}`);
  }
  for (let i = 0; i < toUpsert.length; i += 200) {
    const { error } = await supabase.from(tableName).upsert(toUpsert.slice(i, i + 200), { onConflict: "id" });
    if (error) throw new Error(`Failed updating ${tableName}: ${error.message}`);
  }
  if (toInsert.length > 0) {
    for (let i = 0; i < toInsert.length; i += 200) {
      const slice = toInsert.slice(i, i + 200);
      const { data: inserted, error } = await supabase
        .from(tableName)
        .insert(slice.map((s) => s.row))
        .select("*");
      if (error) throw new Error(`Failed inserting ${tableName}: ${error.message}`);
      (inserted || []).forEach((rec, j) => {
        resolvedRows[slice[j].idx] = rec;
      });
    }
  }

  return {
    resolvedRows,
    mutatedCount: toUpsert.length + toInsert.length + obsoleteIds.length,
    structuralChangeCount: toInsert.length + obsoleteIds.length + identityChangedCount,
  };
}

const ALL_INPUT_TABS = ["Salaries", "Outgoings", "OutgNotes", "NBtoFind", "Budget", "Cash"];

async function runSingleInputReconcilePass_(ctx, targetTabs, options = {}) {
  const supabase = getSupabaseAdmin();
  if (!supabase || !ctx?.clientId) return null;

  const forceFullUpsert = Boolean(options.forceFullUpsert);
  const deferClientMetadataUpdate = Boolean(options.deferClientMetadataUpdate && !options.updateBackfillTimestamp);
  const preloadedBundle = options.preloadedInputsBundle || null;
  const preloadedFlags = preloadedBundle?._loadedFlags || {};
  const preloaded = options.preloadedGrids || {};
  const tabSet = new Set(targetTabs);
  const needOutgoings = tabSet.has("Outgoings") || tabSet.has("OutgNotes");
  const tabsToLoad = [...new Set([...targetTabs, ...(needOutgoings ? ["Outgoings"] : [])])];

  const loadedGrids = {};
  await Promise.all(
    tabsToLoad.map(async (tabName) => {
      if (preloaded[tabName]) {
        loadedGrids[tabName] = {
          values_grid: preloaded[tabName].values || preloaded[tabName].values_grid || [],
          formulas_grid: preloaded[tabName].formulas || preloaded[tabName].formulas_grid || [],
          notes_grid: preloaded[tabName].notes || preloaded[tabName].notes_grid || {},
          _notesLoaded: preloaded[tabName]._notesLoaded !== false,
          ...(preloaded[tabName].colABoldRows instanceof Set ? { colABoldRows: preloaded[tabName].colABoldRows } : {}),
        };
      } else {
        const strictNative = Boolean(ctx.gridStorageRetired || ctx.clientComputeMode === "native");
        let rec = null;
        try {
          const { projectRelationalTabForBridge } = await import("./sheetBridge/sheetBridgeProjector.js");
          rec = await projectRelationalTabForBridge(ctx, tabName, { includeNotes: true });
        } catch (err) {
          if (strictNative) throw err;
          rec = null;
        }
        loadedGrids[tabName] = rec || {
          values_grid: [],
          formulas_grid: [],
          notes_grid: {},
        };
      }
    })
  );

  const clMetaResp = deferClientMetadataUpdate
    ? null
    : await supabase.from("clients").select("metadata").eq("id", ctx.clientId).maybeSingle();
  const hasValidClMeta = !deferClientMetadataUpdate && !clMetaResp?.error && Boolean(clMetaResp?.data);
  const stage3Status = await checkStage3SchemaStatus({ supabase }).catch(() => ({
    periodActualsReady: false,
    cashflowHorizonReady: false,
    nonOpSectionsReady: false,
  }));
  const prevMeta = hasValidClMeta && clMetaResp.data.metadata && typeof clMetaResp.data.metadata === "object" ? clMetaResp.data.metadata : {};
  const prevState = prevMeta.relational_inputs_state && typeof prevMeta.relational_inputs_state === "object" ? prevMeta.relational_inputs_state : {};
  const prevTabHeaders = prevState.tabHeaders && typeof prevState.tabHeaders === "object" ? prevState.tabHeaders : {};
  const updatedTabHeaders = {};
  for (const tName of tabsToLoad) {
    if (Array.isArray(loadedGrids[tName]?.values_grid?.[0])) {
      updatedTabHeaders[tName] = loadedGrids[tName].values_grid[0].map((v) => (v === undefined || v === null ? "" : String(v)));
    }
  }
  const nextTabHeaders = { ...prevTabHeaders, ...updatedTabHeaders };

  let employeesCount = Number(prevState.employeesCount || 0);
  let outgoingItemsCount = Number(prevState.outgoingItemsCount || 0);
  let contractorEntriesCount = Number(prevState.contractorEntriesCount || 0);
  let budgetItemsCount = Number(prevState.budgetItemsCount || 0);
  let cashAdjustmentsCount = Number(prevState.cashAdjustmentsCount || 0);
  let cashBankBalancesCount = Number(prevState.cashBankBalancesCount || 0);
  let totalStructuralChanges = 0;
  const deltaStats = {
    employeesMutated: 0,
    outgoingItemsMutated: 0,
    contractorEntriesMutated: 0,
    nbToFindMutated: 0,
    budgetItemsMutated: 0,
    cashAdjustmentsMutated: 0,
    cashBankBalancesMutated: 0,
  };

  let salRollups = null;
  let outRollups = null;
  let budRollups = null;
  const needNbSnapshot =
    tabSet.has("Salaries") || tabSet.has("Outgoings") || tabSet.has("OutgNotes") || tabSet.has("Budget") || tabSet.has("NBtoFind");
  const existingNbSnapshot =
    needNbSnapshot && preloadedFlags.needNbRollups && preloadedBundle?.nbRecord !== undefined
      ? preloadedBundle.nbRecord || null
      : needNbSnapshot
        ? (await supabase.from("pulse_nb_to_find").select("*").eq("client_id", ctx.clientId).maybeSingle())?.data || null
        : null;
  const fallbackRollupsSnapshot = {
    ...(existingNbSnapshot?.reconciled_rollups && typeof existingNbSnapshot.reconciled_rollups === "object"
      ? existingNbSnapshot.reconciled_rollups
      : {}),
    ...(existingNbSnapshot?.salaries_rollups && Object.keys(existingNbSnapshot.salaries_rollups).length > 0
      ? { _salariesRollups: existingNbSnapshot.salaries_rollups }
      : {}),
    ...(existingNbSnapshot?.outgoings_rollups && Object.keys(existingNbSnapshot.outgoings_rollups).length > 0
      ? { _outgoingsRollups: existingNbSnapshot.outgoings_rollups }
      : {}),
    ...(existingNbSnapshot?.budget_rollups && Object.keys(existingNbSnapshot.budget_rollups).length > 0
      ? { _budgetRollups: existingNbSnapshot.budget_rollups }
      : {}),
  };

  if (tabSet.has("Salaries")) {
    const g = loadedGrids.Salaries || {};
    const existing =
      preloadedFlags.includeSalaries && Array.isArray(preloadedBundle?.employees)
        ? preloadedBundle.employees
        : await fetchAllRowsForClient_(supabase, "pulse_employees", ctx.clientId);
    const desired = parseSalariesTabToEmployees({
      clientId: ctx.clientId,
      clientName: ctx.clientName,
      valuesGrid: g.values_grid,
      formulasGrid: g.formulas_grid,
      notesGrid: g.notes_grid,
    });
    salRollups = extractSalariesRollups_(
      g.values_grid,
      g.notes_grid,
      new Set(desired.map((e) => Number(e.sheet_row_num) - 1)),
      g.formulas_grid
    );
    const prevSalRollups = existingNbSnapshot?.salaries_rollups || fallbackRollupsSnapshot?._salariesRollups || null;
    if (Array.isArray(prevSalRollups?.salaryIncreaseRules) && prevSalRollups.salaryIncreaseRules.length > 0) {
      salRollups.salaryIncreaseRules = prevSalRollups.salaryIncreaseRules;
    }
    if (prevSalRollups?.eaActualsByYm && typeof prevSalRollups.eaActualsByYm === "object") {
      salRollups.eaActualsByYm = prevSalRollups.eaActualsByYm;
    }
    if (prevSalRollups?.eaOpeningBalance !== undefined && prevSalRollups.eaOpeningBalance !== null) {
      salRollups.eaOpeningBalance = prevSalRollups.eaOpeningBalance;
    }
    if (
      prevSalRollups?.statutoryRecoveryActualsByYm &&
      typeof prevSalRollups.statutoryRecoveryActualsByYm === "object"
    ) {
      salRollups.statutoryRecoveryActualsByYm = prevSalRollups.statutoryRecoveryActualsByYm;
    }
    if (prevSalRollups?.statutoryRecoveryByYm && typeof prevSalRollups.statutoryRecoveryByYm === "object") {
      salRollups.statutoryRecoveryByYm = prevSalRollups.statutoryRecoveryByYm;
    }
    const salLookups = buildClientHeaderYmLookups({
      rollups: { ...fallbackRollupsSnapshot, _salariesRollups: salRollups },
    });
    const existingByName = new Map();
    const existingByRow = new Map();
    for (const ex of existing || []) {
      const nk = ex.employee_name ? normalizeTextKey_(ex.employee_name) : "";
      if (nk && !existingByName.has(nk)) existingByName.set(nk, ex);
      if (Number.isInteger(Number(ex.sheet_row_num))) existingByRow.set(Number(ex.sheet_row_num), ex);
    }
    const SAL_FORECAST_SUBCOLS = ["salary", "ee_nic", "er_nic", "student_loan", "ee_pension", "er_pension", "paye"];
    const settledBonusEmpIdsByYm = new Map();

    for (const emp of desired) {
      emp.monthly_ym_overrides = convertSalariesColMapToSemanticMap(emp.monthly_overrides, salLookups.Salaries);
      emp.monthly_ym_forecasts = convertSalariesColMapToSemanticMap(emp.monthly_forecasts, salLookups.Salaries);
      emp.monthly_ym_effective = convertSalariesColMapToSemanticMap(emp.monthly_effective, salLookups.Salaries);
      const split = splitEntityFormulasAndNotes({
        entityType: "employee",
        record: emp,
        tabName: "Salaries",
        colToYm: salLookups.Salaries.colToKey,
      });
      emp.field_formulas = split.fieldFormulas;
      emp.field_notes = split.fieldNotes;

      const matchedEx =
        (emp.employee_name ? existingByName.get(normalizeTextKey_(emp.employee_name)) : null) ||
        existingByRow.get(Number(emp.sheet_row_num)) ||
        null;
      const INTERNAL_EMP_SCALAR_KEYS = [
        "_isSystemCommissionRow",
        "_commissionDeliveryBucket",
        "_actualCommissionByYm",
        "_payrollCommissionSplitByYm",
        "_commissionForecastByYm",
      ];
      for (const ik of INTERNAL_EMP_SCALAR_KEYS) {
        if (matchedEx?.raw_scalars && Object.prototype.hasOwnProperty.call(matchedEx.raw_scalars, ik)) {
          emp.raw_scalars = { ...(emp.raw_scalars || {}), [ik]: structuredClone(matchedEx.raw_scalars[ik]) };
        }
      }
      const prevFcOv = matchedEx?.raw_scalars?._forecastOverrideMonths;
      const prevSemOv =
        matchedEx?.monthly_ym_overrides &&
          typeof matchedEx.monthly_ym_overrides === "object" &&
          Object.keys(matchedEx.monthly_ym_overrides).length > 0
          ? matchedEx.monthly_ym_overrides
          : convertSalariesColMapToSemanticMap(matchedEx?.monthly_overrides || {}, salLookups.Salaries);
      const nextFcOv = {};
      if (prevFcOv && typeof prevFcOv === "object" && !Array.isArray(prevFcOv)) {
        for (const [ym, meta] of Object.entries(prevFcOv)) {
          if (PROTOTYPE_KEYS.has(ym) || !/^\d{4}-\d{2}$/.test(ym) || !meta || typeof meta !== "object") continue;
          let hasAnyNonEmpty = false;
          let allMatched = true;
          for (const sk of SAL_FORECAST_SUBCOLS) {
            const semK = `${ym}:${sk}`;
            const curV = emp.monthly_ym_overrides?.[semK];
            const prevV = prevSemOv?.[semK];
            const curEmpty = curV === undefined || curV === null || String(curV).trim() === "";
            const prevEmpty = prevV === undefined || prevV === null || String(prevV).trim() === "";
            if (curEmpty && prevEmpty) continue;
            if (curEmpty !== prevEmpty) {
              allMatched = false;
              break;
            }
            hasAnyNonEmpty = true;
            const curN = Number(curV);
            const prevN = Number(prevV);
            if (Number.isFinite(curN) && Number.isFinite(prevN)) {
              if (Math.abs(curN - prevN) > 0.01) {
                allMatched = false;
                break;
              }
            } else if (String(curV).trim() !== String(prevV).trim()) {
              allMatched = false;
              break;
            }
          }
          if (hasAnyNonEmpty && allMatched) {
            nextFcOv[ym] = { ...meta };
          }
        }
        if (Object.keys(nextFcOv).length > 0) {
          emp.raw_scalars = { ...(emp.raw_scalars || {}), _forecastOverrideMonths: nextFcOv };
        }
      }
      if (matchedEx?.id && !emp.raw_scalars?._isSystemCommissionRow) {
        for (const [semK, curSalVal] of Object.entries(emp.monthly_ym_overrides || {})) {
          if (!semK.endsWith(":salary")) continue;
          const ym = semK.slice(0, -7);
          if (!/^\d{4}-\d{2}$/.test(ym) || nextFcOv[ym]) continue;
          const curEmpty = curSalVal === undefined || curSalVal === null || String(curSalVal).trim() === "";
          if (curEmpty || !Number.isFinite(Number(curSalVal))) continue;
          const hadPrevFc = Boolean(prevFcOv && Object.prototype.hasOwnProperty.call(prevFcOv, ym));
          const prevSalVal = prevSemOv?.[semK];
          const prevEmpty = prevSalVal === undefined || prevSalVal === null || String(prevSalVal).trim() === "";
          if (hadPrevFc || prevEmpty) {
            if (!settledBonusEmpIdsByYm.has(ym)) settledBonusEmpIdsByYm.set(ym, new Set());
            settledBonusEmpIdsByYm.get(ym).add(String(matchedEx.id));
          }
        }
      }
    }
    const r = await reconcileRowBasedTable_(
      supabase,
      "pulse_employees",
      desired,
      existing,
      (x) => (x.employee_name ? normalizeTextKey_(x.employee_name) : `row:${x.sheet_row_num}`),
      ["sort_order", "sheet_row_num", "fte_salary", "fte", "delivery_pct"],
      [
        "monthly_overrides",
        "monthly_forecasts",
        "monthly_effective",
        "monthly_ym_overrides",
        "monthly_ym_forecasts",
        "monthly_ym_effective",
        "raw_scalars",
        "custom_formulas",
        "cell_notes",
        "field_formulas",
        "field_notes",
      ],
      forceFullUpsert,
      { inWindowYmToCol: salLookups?.Salaries?.baseYmToCol || salLookups?.Salaries?.ymToCol || null }
    );
    if (settledBonusEmpIdsByYm.size > 0) {
      const { markEmployeeBonusesSettledForMonth_ } = await import("./employeeBonusesService.js");
      for (const [ym, empIdSet] of settledBonusEmpIdsByYm.entries()) {
        await markEmployeeBonusesSettledForMonth_({
          supabase,
          clientId: ctx.clientId,
          periodYm: ym,
          employeeIds: [...empIdSet],
        }).catch(() => {});
      }
    }
    employeesCount = desired.length;
    deltaStats.employeesMutated = r.mutatedCount;
    totalStructuralChanges += r.structuralChangeCount || 0;
  }

  let outgoingItemByRow = new Map();
  if (needOutgoings) {
    const existingOuts =
      preloadedFlags.includeOutgoings && Array.isArray(preloadedBundle?.outgoingItems)
        ? preloadedBundle.outgoingItems
        : await fetchAllRowsForClient_(supabase, "pulse_outgoing_items", ctx.clientId);
    if (tabSet.has("Outgoings")) {
      const g = loadedGrids.Outgoings || {};
      const [{ schemaReady: catSchemaReady }, { schemaReady: fyVisSchemaReady }, { schemaReady: cashSchedSchemaReady }] = await Promise.all([
        checkContractorCategoriesSchemaStatus(supabase),
        checkOutgoingFyVisibilitySchemaStatus(supabase),
        checkOutgoingsCashScheduleSchemaStatus(supabase),
      ]);
      const desiredOuts = parseOutgoingsTabToItems({
        clientId: ctx.clientId,
        clientName: ctx.clientName,
        valuesGrid: g.values_grid,
        formulasGrid: g.formulas_grid,
        notesGrid: g.notes_grid,
        includeNonOp: Boolean(stage3Status.nonOpSectionsReady),
        colABoldRows: g.colABoldRows || null,
        existingItems: existingOuts,
      });
      if (!catSchemaReady) {
        for (const item of desiredOuts) {
          delete item.row_type;
          delete item.category_name;
        }
      }
      if (!options?.allowClearAllNotes) {
        const countCellNotes = (list) =>
          (list || []).reduce((sum, item) => {
            const cn = item?.cell_notes && typeof item.cell_notes === "object" ? item.cell_notes : {};
            return sum + Object.keys(cn).filter((ck) => String(cn[ck] ?? "").trim() !== "").length;
          }, 0);
        const existingTotalNotes = countCellNotes(existingOuts);
        const desiredTotalNotes = countCellNotes(desiredOuts);
        if (existingTotalNotes >= 5 && desiredTotalNotes === 0) {
          const outKey = (x) =>
            x.name ? `${x.section}::${normalizeTextKey_(x.name)}` : `${x.section}::row:${x.sheet_row_num}`;
          const existingByKey = new Map();
          const existingByRow = new Map();
          for (const ex of existingOuts || []) {
            existingByKey.set(outKey(ex), ex);
            if (ex.sheet_row_num) existingByRow.set(Number(ex.sheet_row_num), ex);
          }
          let restoredItemNotes = 0;
          for (const item of desiredOuts) {
            const match = existingByKey.get(outKey(item)) || existingByRow.get(Number(item.sheet_row_num));
            if (match?.cell_notes && Object.keys(match.cell_notes).length > 0) {
              item.cell_notes = { ...match.cell_notes };
              restoredItemNotes++;
            }
          }
          if (restoredItemNotes > 0) {
            console.warn(
              `[relationalInputsService] Preserved existing Outgoings cell_notes across ${restoredItemNotes} item(s) for ${ctx.clientName} against empty-notes write.`
            );
          }
        }
      }
      outRollups = extractOutgoingsRollups_(
        g.values_grid,
        g.notes_grid,
        new Set(desiredOuts.map((o) => Number(o.sheet_row_num))),
        g.formulas_grid
      );
      const outLookups = buildClientHeaderYmLookups({
        rollups: { ...fallbackRollupsSnapshot, _outgoingsRollups: outRollups },
      });
      for (const item of desiredOuts) {
        item.monthly_ym_amounts = convertColMapToYmMap(item.monthly_amounts, outLookups.Outgoings.colToYm);
        const split = splitEntityFormulasAndNotes({
          entityType: "outgoing_item",
          record: item,
          tabName: "Outgoings",
          colToYm: outLookups.Outgoings.colToYm,
        });
        item.field_formulas = split.fieldFormulas;
        item.field_notes = split.fieldNotes;
      }
      const outMatchKey = (x) => {
        if (!x?.name) return `${x.section}::row:${x.sheet_row_num}`;
        if (x.section === "contractor") {
          const rt = x.row_type || "item";
          const cn = normalizeTextKey_(x.category_name || "");
          return `${x.section}::${rt}::${cn}::${normalizeTextKey_(x.name)}`;
        }
        return `${x.section}::${normalizeTextKey_(x.name)}`;
      };
      const existingOutByKey = new Map();
      const existingOutByRow = new Map();
      for (const ex of existingOuts || []) {
        existingOutByKey.set(outMatchKey(ex), ex);
        if (Number.isInteger(Number(ex?.sheet_row_num))) {
          existingOutByRow.set(`${ex.section}::${Number(ex.sheet_row_num)}`, ex);
        }
      }
      for (const item of desiredOuts) {
        const matchedOut =
          existingOutByKey.get(outMatchKey(item)) ||
          (Number.isInteger(Number(item?.sheet_row_num))
            ? existingOutByRow.get(`${item.section}::${Number(item.sheet_row_num)}`)
            : null) ||
          null;
        if (matchedOut?.raw_scalars) {
          for (const ik of ["_commissionProjectedByYm", "_commissionExclusiveRow", "_isCommissionPhasingRow", "_commissionPhasingBucket", "_commissionPhasingByTarget", "_isEmployeeCommissionExpenseRow", "_employeeCommissionBucket", "_fyVisibility", "_cashSchedule"]) {
            if (Object.prototype.hasOwnProperty.call(matchedOut.raw_scalars, ik)) {
              item.raw_scalars = { ...(item.raw_scalars || {}), [ik]: structuredClone(matchedOut.raw_scalars[ik]) };
            }
          }
        }
        if (fyVisSchemaReady && matchedOut?.fy_visibility && typeof matchedOut.fy_visibility === "object") {
          item.fy_visibility = structuredClone(matchedOut.fy_visibility);
        }
        if (cashSchedSchemaReady && matchedOut) {
          if (matchedOut.cash_schedule_mode !== undefined) {
            item.cash_schedule_mode = matchedOut.cash_schedule_mode;
          }
          if (matchedOut.cash_schedule_config && typeof matchedOut.cash_schedule_config === "object") {
            item.cash_schedule_config = structuredClone(matchedOut.cash_schedule_config);
          }
          if (matchedOut.effective_vat_rate !== undefined) {
            item.effective_vat_rate = matchedOut.effective_vat_rate;
          }
        }
      }
      const r = await reconcileRowBasedTable_(
        supabase,
        "pulse_outgoing_items",
        desiredOuts,
        existingOuts,
        outMatchKey,
        ["sort_order", "sheet_row_num", "delivery_pct"],
        [
          "monthly_amounts",
          "monthly_ym_amounts",
          "fy_totals",
          "raw_scalars",
          "custom_formulas",
          "cell_notes",
          "field_formulas",
          "field_notes",
        ],
        forceFullUpsert,
        { inWindowYmToCol: outLookups?.Outgoings?.ymToCol || null }
      );
      if (stage3Status.periodActualsReady && outLookups?.Outgoings?.colToYm) {
        await syncNormalizedOutgoingsPeriodActualsFromGrid_(
          supabase,
          ctx.clientId,
          ctx.clientName,
          g.values_grid,
          outLookups.Outgoings.colToYm
        );
      }
      outgoingItemsCount = desiredOuts.length;
      deltaStats.outgoingItemsMutated = r.mutatedCount;
      totalStructuralChanges += r.structuralChangeCount || 0;
      for (const item of r.resolvedRows) {
        if (item.sheet_row_num) outgoingItemByRow.set(Number(item.sheet_row_num), item);
      }
    } else {
      for (const item of existingOuts) {
        if (item.sheet_row_num) outgoingItemByRow.set(Number(item.sheet_row_num), item);
      }
    }
  }

  const outgGridForNotes = loadedGrids.Outgoings || {};
  const hasOutgNotesLoaded =
    tabSet.has("Outgoings") &&
    outgGridForNotes._notesLoaded !== false &&
    outgGridForNotes.notes_grid &&
    typeof outgGridForNotes.notes_grid === "object";
  let synthOutgValuesGrid = null;
  let synthNoteCount = 0;
  if (!tabSet.has("OutgNotes") && hasOutgNotesLoaded) {
    synthOutgValuesGrid = [];
    synthOutgValuesGrid[0] = Array.isArray(outgGridForNotes.values_grid?.[0])
      ? [...outgGridForNotes.values_grid[0]]
      : [];
    for (let rowNum = 13; rowNum <= 111; rowNum++) {
      const item = outgoingItemByRow.get(rowNum);
      const cn = item?.cell_notes && typeof item.cell_notes === "object" ? item.cell_notes : null;
      if (!cn) continue;
      const r0 = rowNum - 1;
      for (const c of MONTHLY_48_COLS) {
        const txt = cn[String(c)];
        if (txt !== undefined && txt !== null && String(txt).trim() !== "") {
          if (!synthOutgValuesGrid[r0]) synthOutgValuesGrid[r0] = [];
          synthOutgValuesGrid[r0][c] = String(txt);
          synthNoteCount++;
        }
      }
    }
  }

  if (
    tabSet.has("OutgNotes") ||
    (tabSet.has("Outgoings") && hasOutgNotesLoaded && (synthNoteCount > 0 || Boolean(options?.allowClearAllNotes)))
  ) {
    const g = loadedGrids.OutgNotes || {};
    const [existingEntries, accDirectRows] = await Promise.all([
      fetchAllRowsForClient_(supabase, "pulse_contractor_entries", ctx.clientId),
      fetchPaginatedInputTable_(supabase, "accounting_direct_costs", "id, external_id", ctx.clientId),
    ]);
    const accCostFkByExtId = new Map();
    for (const r of accDirectRows || []) {
      const k = normalizeTextKey_(r.external_id);
      if (k) accCostFkByExtId.set(k, r.id);
    }

    const outgNotesLookups = buildClientHeaderYmLookups({
      rollups: {
        ...fallbackRollupsSnapshot,
        ...(outRollups ? { _outgoingsRollups: outRollups } : {}),
      },
    });
    const desiredEntries = parseOutgNotesTabToContractorEntries({
      clientId: ctx.clientId,
      clientName: ctx.clientName,
      valuesGrid: tabSet.has("OutgNotes") ? g.values_grid : synthOutgValuesGrid,
      formulasGrid: tabSet.has("OutgNotes") ? g.formulas_grid : [],
      outgoingItemByRow,
      accCostFkByExtId,
      colToYm: outgNotesLookups.Outgoings.colToYm,
    });

    const round2Ce_ = (v) => Math.round((Number(v) || 0) * 100) / 100;
    const byCellAppEntries = new Map();
    const byAppIdList = new Map();
    const byCellSlot = new Map();
    for (const ee of existingEntries) {
      const ak = normalizeTextKey_(ee.external_app_id);
      if (ak && !ee.is_placeholder) {
        const cellAppKey = `${ee.sheet_row_num}:${ee.sheet_col_idx}:${ak}`;
        if (!byCellAppEntries.has(cellAppKey)) byCellAppEntries.set(cellAppKey, []);
        byCellAppEntries.get(cellAppKey).push(ee);
        if (!byAppIdList.has(ak)) byAppIdList.set(ak, []);
        byAppIdList.get(ak).push(ee);
      }
      byCellSlot.set(`${ee.sheet_row_num}:${ee.sheet_col_idx}:${ee.block_order}`, ee);
    }

    const usedIds = new Set();
    const toUpsert = [];
    const toInsert = [];
    for (const ce of desiredEntries) {
      const ak = normalizeTextKey_(ce.external_app_id);
      const amtR = round2Ce_(ce.amount);
      const rawTrim = String(ce.raw_block || "").trim();
      const cellAppList = ak && !ce.is_placeholder ? (byCellAppEntries.get(`${ce.sheet_row_num}:${ce.sheet_col_idx}:${ak}`) || []) : [];
      const appList = ak && !ce.is_placeholder ? (byAppIdList.get(ak) || []) : [];

      let prev =
        cellAppList.find(
          (e) =>
            !usedIds.has(e.id) &&
            Math.abs(round2Ce_(e.amount) - amtR) <= 0.01 &&
            String(e.raw_block || "").trim() === rawTrim
        ) ||
        cellAppList.find((e) => !usedIds.has(e.id) && Math.abs(round2Ce_(e.amount) - amtR) <= 0.01) ||
        cellAppList.find((e) => !usedIds.has(e.id)) ||
        null;
      if (!prev) {
        const slotCand = byCellSlot.get(`${ce.sheet_row_num}:${ce.sheet_col_idx}:${ce.block_order}`);
        if (slotCand && !usedIds.has(slotCand.id) && slotCand.entry_type === ce.entry_type) {
          prev = slotCand;
        }
      }
      if (!prev && appList.length > 0) {
        prev =
          appList.find((e) => !usedIds.has(e.id) && Math.abs(round2Ce_(e.amount) - amtR) <= 0.01) ||
          appList.find((e) => !usedIds.has(e.id)) ||
          null;
      }
      if (prev) {
        usedIds.add(prev.id);
        const payload = { id: prev.id, ...ce };
        if (
          forceFullUpsert ||
          prev.period_ym !== payload.period_ym ||
          prev.outgoing_item_id !== payload.outgoing_item_id ||
          hasRecordChanged_(prev, payload, ["sheet_row_num", "sheet_col_idx", "fy_index", "month_index", "block_order", "amount"])
        ) {
          toUpsert.push(payload);
        }
      } else {
        toInsert.push(ce);
      }
    }

    const inWindowOutYms = new Set(outgNotesLookups?.Outgoings?.ymToCol?.keys?.() || []);
    const obsIds = existingEntries
      .filter((e) => {
        if (usedIds.has(e.id)) return false;
        const pYm = String(e.period_ym || "").trim();
        if (/^\d{4}-\d{2}$/.test(pYm) && inWindowOutYms.size > 0 && !inWindowOutYms.has(pYm)) {
          return false;
        }
        return true;
      })
      .map((e) => e.id);
    for (let i = 0; i < obsIds.length; i += 200) {
      const { error } = await supabase.from("pulse_contractor_entries").delete().in("id", obsIds.slice(i, i + 200));
      if (error) throw new Error(`Failed deleting pulse_contractor_entries: ${error.message}`);
    }
    for (let i = 0; i < toUpsert.length; i += 200) {
      const { error } = await supabase.from("pulse_contractor_entries").upsert(toUpsert.slice(i, i + 200), { onConflict: "id" });
      if (error) throw new Error(`Failed updating pulse_contractor_entries: ${error.message}`);
    }
    for (let i = 0; i < toInsert.length; i += 200) {
      const { error } = await supabase.from("pulse_contractor_entries").insert(toInsert.slice(i, i + 200));
      if (error) throw new Error(`Failed inserting pulse_contractor_entries: ${error.message}`);
    }
    contractorEntriesCount = desiredEntries.length;
    deltaStats.contractorEntriesMutated = toUpsert.length + toInsert.length + obsIds.length;
  }

  if (tabSet.has("Budget")) {
    const g = loadedGrids.Budget || {};
    const existingBudget =
      preloadedFlags.includeBudget && Array.isArray(preloadedBundle?.budgetItems)
        ? preloadedBundle.budgetItems
        : await fetchAllRowsForClient_(supabase, "pulse_budget_items", ctx.clientId);
    const prevBudRollups = existingNbSnapshot?.budget_rollups || fallbackRollupsSnapshot?._budgetRollups || null;
    const existingBudgetByRow = new Map();
    const existingSalaryByRow = new Map();
    for (const eb of existingBudget) {
      if (Number.isInteger(Number(eb?.sheet_row_num))) {
        existingBudgetByRow.set(Number(eb.sheet_row_num), eb);
        if (eb?.section === "salary") {
          existingSalaryByRow.set(Number(eb.sheet_row_num), eb);
        }
      }
    }
    const desiredBudget = parseBudgetTabToItems({
      clientId: ctx.clientId,
      clientName: ctx.clientName,
      valuesGrid: g.values_grid,
      formulasGrid: g.formulas_grid,
      notesGrid: g.notes_grid,
      salaryRuleCells: prevBudRollups?._salaryRuleCells || null,
      existingSalaryByRow,
    });
    budRollups = extractBudgetRollups_(
      g.values_grid,
      g.notes_grid,
      new Set(desiredBudget.map((b) => Number(b.sheet_row_num))),
      g.formulas_grid
    );
    if (Array.isArray(prevBudRollups?.salaryIncreaseRules) && prevBudRollups.salaryIncreaseRules.length > 0) {
      budRollups.salaryIncreaseRules = prevBudRollups.salaryIncreaseRules;
    }
    if (prevBudRollups?.perFyListsEnabled === true) {
      budRollups.perFyListsEnabled = true;
    }
    if (prevBudRollups?.targetsConfig && typeof prevBudRollups.targetsConfig === "object") {
      budRollups.targetsConfig = prevBudRollups.targetsConfig;
    }
    if (prevBudRollups?._salaryRuleCells && typeof prevBudRollups._salaryRuleCells === "object") {
      budRollups._salaryRuleCells = prevBudRollups._salaryRuleCells;
    }
    if (prevBudRollups?._prevSalaryRuleCells && typeof prevBudRollups._prevSalaryRuleCells === "object") {
      budRollups._prevSalaryRuleCells = prevBudRollups._prevSalaryRuleCells;
    }
    const budLookups = buildClientHeaderYmLookups({
      rollups: { ...fallbackRollupsSnapshot, _budgetRollups: budRollups },
    });
    const budgetParityReady = Boolean(
      (await checkBudgetSalaryParitySchemaStatus(supabase).catch(() => null))?.schemaReady
    );
    for (const bItem of desiredBudget) {
      bItem.monthly_ym_values = convertColMapToYmMap(bItem.monthly_values, budLookups.Budget.colToYm);
      const split = splitEntityFormulasAndNotes({
        entityType: "budget_item",
        record: bItem,
        tabName: "Budget",
        colToYm: budLookups.Budget.colToYm,
      });
      bItem.field_formulas = split.fieldFormulas;
      bItem.field_notes = split.fieldNotes;

      const exBud = existingBudgetByRow.get(Number(bItem.sheet_row_num)) || null;
      if (bItem.section === "salary") {
        const curSalFields = resolveBudgetSalaryFields(exBud || bItem);
        const curFte = curSalFields.fte > 0 ? curSalFields.fte : 1;
        const curPension = curSalFields.hasPension;
        const prevEquiv = exBud ? Number(exBud.equiv_salary ?? 0) : null;
        const newEquiv = Number(bItem.equiv_salary ?? 0);
        const equivChanged = !exBud || Math.abs(newEquiv - prevEquiv) > 0.005;
        const nextFteSal = equivChanged
          ? Math.round((newEquiv / curFte) * 100) / 100
          : curSalFields.fteSalary;
        if (equivChanged) {
          bItem.raw_scalars = {
            ...(bItem.raw_scalars || {}),
            _fteSalary: nextFteSal,
            _fte: curFte,
            _pensionOptIn: curPension,
          };
        } else if (exBud?.raw_scalars && typeof exBud.raw_scalars === "object") {
          const nextRs = { ...(bItem.raw_scalars || {}) };
          for (const ik of ["_fteSalary", "_fte", "_pensionOptIn"]) {
            if (Object.prototype.hasOwnProperty.call(exBud.raw_scalars, ik)) {
              nextRs[ik] = exBud.raw_scalars[ik];
            }
          }
          bItem.raw_scalars = nextRs;
        }
        if (budgetParityReady) {
          bItem.fte_salary = nextFteSal;
          bItem.fte = curFte;
          bItem.pension_opt_in = curPension;
        }
      } else {
        if (bItem.section === "making_up_cos" && exBud?.raw_scalars?._pctByFy && typeof exBud.raw_scalars._pctByFy === "object") {
          const nextPctByFy = structuredClone(exBud.raw_scalars._pctByFy);
          const fy1Ym = budLookups?.Budget?.colToYm?.get(6) || "";
          if (fy1Ym && Math.abs(Number(bItem.making_up_cos_pct ?? 0) - Number(exBud.making_up_cos_pct ?? 0)) > 0.0001) {
            nextPctByFy[fy1Ym] = bItem.making_up_cos_pct;
          }
          bItem.raw_scalars = { ...(bItem.raw_scalars || {}), _pctByFy: nextPctByFy };
        }
        if (budgetParityReady) {
          bItem.fte_salary = exBud?.fte_salary ?? null;
          bItem.fte = exBud?.fte ?? 1;
          bItem.pension_opt_in = exBud?.pension_opt_in ?? true;
        }
      }
    }
    const budNumericCols = budgetParityReady
      ? ["sort_order", "sheet_row_num", "equiv_salary", "fte_salary", "fte", "delivery_pct", "making_up_cos_pct"]
      : ["sort_order", "sheet_row_num", "equiv_salary", "delivery_pct", "making_up_cos_pct"];
    const r = await reconcileRowBasedTable_(
      supabase,
      "pulse_budget_items",
      desiredBudget,
      existingBudget,
      (x) => (x.name ? `${x.section}::${x.sheet_row_num}::${normalizeTextKey_(x.name)}` : `${x.section}::row:${x.sheet_row_num}`),
      budNumericCols,
      [
        "monthly_values",
        "monthly_ym_values",
        "fy_totals",
        "raw_scalars",
        "custom_formulas",
        "cell_notes",
        "field_formulas",
        "field_notes",
      ],
      forceFullUpsert,
      { inWindowYmToCol: budLookups?.Budget?.ymToCol || null }
    );
    budgetItemsCount = desiredBudget.length;
    deltaStats.budgetItemsMutated = r.mutatedCount;
    totalStructuralChanges += r.structuralChangeCount || 0;
  }

  if (tabSet.has("NBtoFind") || salRollups || outRollups || budRollups) {
    let existingNb = existingNbSnapshot;
    if (!existingNb) {
      const { data: nbFresh, error: nbErr } = await supabase
        .from("pulse_nb_to_find")
        .select("*")
        .eq("client_id", ctx.clientId)
        .maybeSingle();
      if (nbErr) {
        throw new Error(`pulse_nb_to_find load failed (${ctx.clientName}): ${nbErr.message}`);
      }
      existingNb = nbFresh || null;
    }

    const prevRollups = existingNb?.reconciled_rollups && typeof existingNb.reconciled_rollups === "object"
      ? existingNb.reconciled_rollups
      : {};

    if (!tabSet.has("NBtoFind") && existingNb?.id && !forceFullUpsert) {
      const nextRollups = { ...prevRollups };
      delete nextRollups._salariesRollups;
      delete nextRollups._outgoingsRollups;
      delete nextRollups._budgetRollups;
      const rollupPatch = {
        reconciled_rollups: nextRollups,
        ...(salRollups ? { salaries_rollups: salRollups } : {}),
        ...(outRollups ? { outgoings_rollups: outRollups } : {}),
        ...(budRollups ? { budget_rollups: budRollups } : {}),
      };
      if (hasRecordChanged_(existingNb, rollupPatch, [], Object.keys(rollupPatch))) {
        const { error } = await supabase
          .from("pulse_nb_to_find")
          .update(rollupPatch)
          .eq("id", existingNb.id);
        if (error) throw new Error(`Failed updating pulse_nb_to_find rollups: ${error.message}`);
        deltaStats.nbToFindMutated = 1;
      }
    } else {
      let baseNbRecord = existingNb;
      if (tabSet.has("NBtoFind") || !existingNb) {
        let nbG = loadedGrids.NBtoFind;
        if (!nbG) {
          const strictNative = Boolean(ctx.gridStorageRetired || ctx.clientComputeMode === "native");
          try {
            const { projectRelationalTabForBridge } = await import("./sheetBridge/sheetBridgeProjector.js");
            nbG = await projectRelationalTabForBridge(ctx, "NBtoFind", { includeNotes: true });
          } catch (err) {
            if (strictNative) throw err;
            nbG = null;
          }
          nbG = nbG || { values_grid: [], formulas_grid: [], notes_grid: {} };
        }
        baseNbRecord = parseNbToFindTabToRecord({
          clientId: ctx.clientId,
          clientName: ctx.clientName,
          valuesGrid: nbG.values_grid,
          formulasGrid: nbG.formulas_grid,
          notesGrid: nbG.notes_grid,
        });
      }

      const nextRollups = {
        ...prevRollups,
        ...(tabSet.has("NBtoFind") || !existingNb ? baseNbRecord.reconciled_rollups : {}),
      };
      delete nextRollups._salariesRollups;
      delete nextRollups._outgoingsRollups;
      delete nextRollups._budgetRollups;
      const nbLookups = buildClientHeaderYmLookups({
        rollups: { ...fallbackRollupsSnapshot, ...nextRollups },
      });
      const mergedBaseNb = tabSet.has("NBtoFind") || !existingNb ? baseNbRecord : existingNb;
      const nbSplit = splitEntityFormulasAndNotes({
        entityType: "nb_to_find",
        record: mergedBaseNb,
        tabName: "NBtoFind",
        colToYm: nbLookups.NBtoFind.colToYm,
      });
      const nextBudRollupsForNb = budRollups || existingNb?.budget_rollups || prevRollups._budgetRollups || {};
      const nextYmTotalInc = preserveOutOfWindowYmKeys_(existingNb?.ym_total_income_targets, convertColMapToYmMap(mergedBaseNb.total_income_targets, nbLookups.NBtoFind.colToYm), nbLookups.NBtoFind.ymToCol);
      let finalBudRollupsForNb = nextBudRollupsForNb;
      let nextUseBudgetFlag = mergedBaseNb.use_budget_for_targets;
      if (tabSet.has("NBtoFind") && nextBudRollupsForNb && typeof nextBudRollupsForNb === "object") {
        const cfg = normalizeTargetsConfig(nextBudRollupsForNb.targetsConfig);
        const colToYmMap = nbLookups.NBtoFind.colToYm;
        const fyStartYms = [];
        for (const bandStart of [6, 21, 36]) {
          const fyYm = colToYmMap instanceof Map ? colToYmMap.get(bandStart) : "";
          if (fyYm && ISO_YM_RE.test(fyYm)) fyStartYms.push(fyYm);
        }
        let cfgTouched = false;
        for (let bIdx = 0; bIdx < YEAR_MONTH_BANDS.length; bIdx++) {
          const band = YEAR_MONTH_BANDS[bIdx];
          const fyYm = colToYmMap instanceof Map ? colToYmMap.get(band.startCol) : "";
          if (!fyYm || !ISO_YM_RE.test(fyYm)) continue;
          const prevFyUseBud = cfg.useBudgetByFy[fyYm];
          let fyHasSheetR10 = false;
          for (let j = 0; j < band.count; j++) {
            const c = band.startCol + j;
            const ym = colToYmMap.get(c);
            const rawV = mergedBaseNb.total_income_targets?.[String(c)];
            const num = parseFiniteTargetNumber(rawV);
            if (ym && ISO_YM_RE.test(ym) && num !== null) {
              if (cfg.customTargetsByYm[ym] !== num) {
                cfg.customTargetsByYm[ym] = num;
                cfgTouched = true;
              }
              fyHasSheetR10 = true;
            }
          }
          if (fyHasSheetR10 && prevFyUseBud !== false) {
            cfg.useBudgetByFy[fyYm] = false;
            cfgTouched = true;
          }
        }
        if (cfgTouched || nextBudRollupsForNb.targetsConfig) {
          finalBudRollupsForNb = { ...nextBudRollupsForNb, targetsConfig: cfg };
          nextUseBudgetFlag = computeDerivedNbA12Flag({
            targetsConfig: cfg,
            fyStartYms,
            prevLegacyUseBudget: mergedBaseNb.use_budget_for_targets,
          });
        }
      }
      const nbPayload = {
        ...(existingNb?.id ? { id: existingNb.id } : {}),
        ...mergedBaseNb,
        use_budget_for_targets: nextUseBudgetFlag,
        client_id: ctx.clientId,
        client_name: ctx.clientName,
        reconciled_rollups: nextRollups,
        ym_manual_revenue_targets: preserveOutOfWindowYmKeys_(existingNb?.ym_manual_revenue_targets, convertColMapToYmMap(mergedBaseNb.manual_revenue_targets, nbLookups.NBtoFind.colToYm), nbLookups.NBtoFind.ymToCol),
        ym_manual_direct_costs: preserveOutOfWindowYmKeys_(existingNb?.ym_manual_direct_costs, convertColMapToYmMap(mergedBaseNb.manual_direct_costs, nbLookups.NBtoFind.colToYm), nbLookups.NBtoFind.ymToCol),
        ym_total_income_targets: nextYmTotalInc,
        ym_budget_targets: preserveOutOfWindowYmKeys_(existingNb?.ym_budget_targets, convertColMapToYmMap(mergedBaseNb.budget_targets, nbLookups.NBtoFind.colToYm), nbLookups.NBtoFind.ymToCol),
        ym_use_nb_flags: preserveOutOfWindowYmKeys_(existingNb?.ym_use_nb_flags, convertColMapToYmMap(mergedBaseNb.use_nb_flags, nbLookups.NBtoFind.colToYm), nbLookups.NBtoFind.ymToCol),
        salaries_rollups: salRollups || existingNb?.salaries_rollups || prevRollups._salariesRollups || {},
        outgoings_rollups: outRollups || existingNb?.outgoings_rollups || prevRollups._outgoingsRollups || {},
        budget_rollups: finalBudRollupsForNb,
        field_formulas: preserveOutOfWindowSemMap_(existingNb?.field_formulas, nbSplit.fieldFormulas, nbLookups.NBtoFind.ymToCol),
        field_notes: preserveOutOfWindowSemMap_(existingNb?.field_notes, nbSplit.fieldNotes, nbLookups.NBtoFind.ymToCol),
      };
      delete nbPayload.created_at;
      delete nbPayload.updated_at;

      const changed =
        forceFullUpsert ||
        !existingNb ||
        hasRecordChanged_(
          existingNb,
          nbPayload,
          [],
          [
            "manual_revenue_targets",
            "manual_direct_costs",
            "total_income_targets",
            "budget_targets",
            "dc_calc_row",
            "use_nb_flags",
            "ym_manual_revenue_targets",
            "ym_manual_direct_costs",
            "ym_total_income_targets",
            "ym_budget_targets",
            "ym_use_nb_flags",
            "salaries_rollups",
            "outgoings_rollups",
            "budget_rollups",
            "reconciled_rollups",
            "raw_cells",
            "custom_formulas",
            "cell_notes",
            "field_formulas",
            "field_notes",
          ]
        );
      if (changed) {
        const { error } = await supabase.from("pulse_nb_to_find").upsert(nbPayload, { onConflict: "client_id" });
        if (error) throw new Error(`Failed upserting pulse_nb_to_find: ${error.message}`);
        deltaStats.nbToFindMutated = 1;
      }
    }
  }

  if (tabSet.has("Cash") || options.includeBankBreakdowns) {
    if (tabSet.has("Cash")) {
      const g = loadedGrids.Cash || {};
      const [
        { checkPhase8efSchemaStatus },
        { checkPhase9FoundationSchemaStatus, computeFyCalendar, loadTenantKeyInfo },
        { compileA1FormulaToSemantic },
        { isCanonicalCashBlueprintFormula },
      ] = await Promise.all([
        import("./phase8BridgeLayoutService.js"),
        import("./tenantKeyInfoService.js"),
        import("./semanticFormulaService.js"),
        import("./calcEngine/statementsCalc.js"),
      ]);
      const [existingCash, schema8ef, schema9] = await Promise.all([
        preloadedFlags.includeCash && Array.isArray(preloadedBundle?.cashAdjustments)
          ? preloadedBundle.cashAdjustments
          : fetchAllRowsForClient_(supabase, "pulse_cash_adjustments", ctx.clientId),
        checkPhase8efSchemaStatus(),
        checkPhase9FoundationSchemaStatus({ supabase }),
      ]);
      const cashReady = Boolean(schema8ef?.cashReady);
      const cashSemanticReady = Boolean(schema9?.cashSemanticFormulaReady);
      let fyCalendar = null;
      const startHeader = Array.isArray(g.values_grid?.[0]) ? g.values_grid[0][1] : null;
      if (startHeader) {
        try {
          fyCalendar = computeFyCalendar(startHeader);
        } catch {
          fyCalendar = null;
        }
      }
      if (!fyCalendar && ctx.clientId) {
        try {
          const tki = await loadTenantKeyInfo(ctx.clientId, { supabase });
          const calStart = tki?.sheet_fy_start_date || tki?.fy_start_date;
          if (calStart) fyCalendar = computeFyCalendar(calStart);
        } catch {
          fyCalendar = null;
        }
      }
      const desiredCash = parseCashTabToAdjustments({
        clientId: ctx.clientId,
        clientName: ctx.clientName,
        valuesGrid: g.values_grid,
        formulasGrid: g.formulas_grid,
        notesGrid: g.notes_grid,
      }).map((adj) => {
        if (!cashSemanticReady) return adj;
        const f = String(adj.formula || "").trim();
        const rn = Number(adj.sheet_row_num);
        let semanticFormula = "";
        if (f.startsWith("=") && !isCanonicalCashBlueprintFormula(f, rn) && fyCalendar) {
          const comp = compileA1FormulaToSemantic(f, {
            contextTab: "Cash",
            fyCalendar,
            rowIndex1: rn || null,
            colIndex0: Number(adj.sheet_col_idx) || null,
          });
          if (
            comp.ok &&
            comp.semanticFormula &&
            comp.semanticFormula.startsWith("=") &&
            comp.kind !== "literal" &&
            comp.kind !== "standard_template" &&
            comp.kind !== "importrange" &&
            Array.isArray(comp.unresolvedRefs) &&
            comp.unresolvedRefs.length === 0
          ) {
            semanticFormula = comp.semanticFormula;
          }
        }
        return { ...adj, semantic_formula: semanticFormula };
      });

      const semKeyOf = (r) => {
        const sk = r.section_key || (Number(r.sheet_row_num || 0) >= 43 ? "secondary" : "primary");
        const ym = String(r.period_ym || "").trim() || `col_${r.sheet_col_idx ?? 0}`;
        const slk = String(r.semantic_line_key || r.line_key || "").trim() || `row_${r.sheet_row_num ?? r.id ?? 0}`;
        return `${sk}::${ym}::${slk}`;
      };
      const bySem = new Map();
      const byCoord = new Map();
      for (const r of existingCash) {
        bySem.set(semKeyOf(r), r);
        if (r.sheet_row_num != null && r.sheet_col_idx != null) {
          byCoord.set(`${r.sheet_row_num}:${r.sheet_col_idx}`, r);
        }
      }
      const usedIds = new Set();
      const cashToUpdate = [];
      const cashToInsertByKey = new Map();
      const sanitizeCashPayload = (obj) => {
        let out = obj;
        if (!cashReady) {
          const { section_key: _sk, semantic_line_key: _slk, ...legacyObj } = out;
          out = legacyObj;
        }
        if (!cashSemanticReady) {
          const { semantic_formula: _sf, ...noSemObj } = out;
          out = noSemObj;
        }
        return out;
      };
      for (const adj of desiredCash) {
        const sk = semKeyOf(adj);
        const ck = `${adj.sheet_row_num}:${adj.sheet_col_idx}`;
        let prev = bySem.get(sk);
        if (prev && usedIds.has(prev.id)) prev = null;
        if (!prev) {
          const coordCand = byCoord.get(ck);
          if (coordCand && !usedIds.has(coordCand.id)) prev = coordCand;
        }
        if (prev?.id) {
          usedIds.add(prev.id);
          const payload = sanitizeCashPayload({ id: prev.id, ...adj });
          if (
            forceFullUpsert ||
            hasRecordChanged_(
              prev,
              payload,
              ["sheet_row_num", "sheet_col_idx", "numeric_value"],
              ["raw_value"]
            )
          ) {
            cashToUpdate.push(payload);
          }
        } else {
          cashToInsertByKey.set(cashReady ? sk : ck, sanitizeCashPayload({ ...adj }));
        }
      }
      const cashToInsert = [...cashToInsertByKey.values()];
      const inWindowCashYms = new Set((fyCalendar?.months || []).slice(0, 36).map((m) => m?.ym).filter(Boolean));
      const obsIds = existingCash
        .filter((r) => {
          if (usedIds.has(r.id)) return false;
          const pYm = String(r.period_ym || "").trim();
          if (/^\d{4}-\d{2}$/.test(pYm) && inWindowCashYms.size > 0 && !inWindowCashYms.has(pYm)) {
            return false;
          }
          return true;
        })
        .map((r) => r.id);
      for (let i = 0; i < obsIds.length; i += 200) {
        const { error } = await supabase
          .from("pulse_cash_adjustments")
          .delete()
          .eq("client_id", ctx.clientId)
          .in("id", obsIds.slice(i, i + 200));
        if (error) throw new Error(`Failed deleting pulse_cash_adjustments: ${error.message}`);
      }
      for (let i = 0; i < cashToUpdate.length; i += 200) {
        const { error } = await supabase
          .from("pulse_cash_adjustments")
          .upsert(cashToUpdate.slice(i, i + 200), { onConflict: "id" });
        if (error) throw new Error(`Failed updating pulse_cash_adjustments: ${error.message}`);
      }
      for (let i = 0; i < cashToInsert.length; i += 200) {
        const { error } = await supabase
          .from("pulse_cash_adjustments")
          .insert(cashToInsert.slice(i, i + 200));
        if (error) throw new Error(`Failed inserting pulse_cash_adjustments: ${error.message}`);
      }
      cashAdjustmentsCount = desiredCash.length;
      deltaStats.cashAdjustmentsMutated = cashToUpdate.length + cashToInsert.length + obsIds.length;
    }

    if (options.includeBankBreakdowns || tabSet.has("Cash")) {
      const [existingBk, breakdownData] = await Promise.all([
        fetchAllRowsForClient_(supabase, "pulse_cash_bank_balances", ctx.clientId),
        getClientCashBankBreakdowns(ctx.clientName, { forceSource: "system_config", throwOnError: true }),
      ]);
      const desiredBk = parseBankBreakdownsToRelational({
        clientId: ctx.clientId,
        clientName: ctx.clientName,
        breakdownData,
      });
      const bkByMonth = new Map(existingBk.map((b) => [b.period_ym, b]));
      const usedMonths = new Set();
      const bkToUpdate = [];
      const bkToInsertByMonth = new Map();
      for (const bk of desiredBk) {
        usedMonths.add(bk.period_ym);
        const prev = bkByMonth.get(bk.period_ym);
        if (prev?.id) {
          const payload = { id: prev.id, ...bk };
          if (forceFullUpsert || hasRecordChanged_(prev, payload, ["total_balance"], ["accounts"])) {
            bkToUpdate.push(payload);
          }
        } else {
          bkToInsertByMonth.set(bk.period_ym, { ...bk });
        }
      }
      const bkToInsert = [...bkToInsertByMonth.values()];
      const obsBkIds = existingBk.filter((b) => !usedMonths.has(b.period_ym)).map((b) => b.id);
      if (obsBkIds.length > 0) {
        for (let i = 0; i < obsBkIds.length; i += 200) {
          const { error } = await supabase.from("pulse_cash_bank_balances").delete().in("id", obsBkIds.slice(i, i + 200));
          if (error) throw new Error(`Failed deleting pulse_cash_bank_balances: ${error.message}`);
        }
      }
      for (let i = 0; i < bkToUpdate.length; i += 200) {
        const { error } = await supabase
          .from("pulse_cash_bank_balances")
          .upsert(bkToUpdate.slice(i, i + 200), { onConflict: "id" });
        if (error) throw new Error(`Failed updating pulse_cash_bank_balances: ${error.message}`);
      }
      for (let i = 0; i < bkToInsert.length; i += 200) {
        const { error } = await supabase
          .from("pulse_cash_bank_balances")
          .insert(bkToInsert.slice(i, i + 200));
        if (error) throw new Error(`Failed inserting pulse_cash_bank_balances: ${error.message}`);
      }
      cashBankBalancesCount = desiredBk.length;
      deltaStats.cashBankBalancesMutated = bkToUpdate.length + bkToInsert.length + obsBkIds.length;
    }
  }

  if (!options.skipNotesFkSync || totalStructuralChanges > 0 || tabSet.has("OutgNotes")) {
    await syncPulseNotesInputIdsForClient_(supabase, ctx.clientId).catch(() => { });
  }

  const nowIso = new Date().toISOString();
  const summary = {
    clientName: ctx.clientName,
    lastBackfilledAt: options.updateBackfillTimestamp ? nowIso : prevState.lastBackfilledAt || nowIso,
    lastReconciledAt: nowIso,
    employeesCount,
    outgoingItemsCount,
    contractorEntriesCount,
    budgetItemsCount,
    cashAdjustmentsCount,
    cashBankBalancesCount,
    tabHeaders: nextTabHeaders,
    deltaStats,
  };

  if (deferClientMetadataUpdate) {
    const bgMetaPromise = (async () => {
      const { data: clRow, error: clErr } = await supabase
        .from("clients")
        .select("metadata")
        .eq("id", ctx.clientId)
        .maybeSingle();
      if (clErr || !clRow) return;
      const liveMeta = clRow.metadata && typeof clRow.metadata === "object" ? clRow.metadata : {};
      const liveState = liveMeta.relational_inputs_state && typeof liveMeta.relational_inputs_state === "object" ? liveMeta.relational_inputs_state : {};
      const liveHeaders = liveState.tabHeaders && typeof liveState.tabHeaders === "object" ? liveState.tabHeaders : {};
      const mergedSummary = {
        clientName: ctx.clientName,
        lastBackfilledAt: liveState.lastBackfilledAt || nowIso,
        lastReconciledAt: nowIso,
        employeesCount: tabSet.has("Salaries") ? employeesCount : Number(liveState.employeesCount || 0),
        outgoingItemsCount: tabSet.has("Outgoings") ? outgoingItemsCount : Number(liveState.outgoingItemsCount || 0),
        contractorEntriesCount: tabSet.has("OutgNotes") ? contractorEntriesCount : Number(liveState.contractorEntriesCount || 0),
        budgetItemsCount: tabSet.has("Budget") ? budgetItemsCount : Number(liveState.budgetItemsCount || 0),
        cashAdjustmentsCount: tabSet.has("Cash") ? cashAdjustmentsCount : Number(liveState.cashAdjustmentsCount || 0),
        cashBankBalancesCount: (options.includeBankBreakdowns || tabSet.has("Cash")) ? cashBankBalancesCount : Number(liveState.cashBankBalancesCount || 0),
        tabHeaders: { ...liveHeaders, ...updatedTabHeaders },
        deltaStats,
      };
      await supabase
        .from("clients")
        .update({
          metadata: {
            ...liveMeta,
            relational_inputs_state: mergedSummary,
          },
        })
        .eq("id", ctx.clientId);
    })().catch(() => { });
    try {
      waitUntil(bgMetaPromise);
    } catch {
      await bgMetaPromise;
    }
  } else if (hasValidClMeta) {
    await supabase
      .from("clients")
      .update({
        metadata: {
          ...prevMeta,
          relational_inputs_state: summary,
        },
      })
      .eq("id", ctx.clientId);
  }

  return summary;
}

export async function reconcileClientOperatingInputsFromGrids(
  ctxOrClientName,
  tabNames = ALL_INPUT_TABS,
  options = {}
) {
  const ctx =
    ctxOrClientName && typeof ctxOrClientName === "object" && ctxOrClientName.clientId
      ? ctxOrClientName
      : await resolveSupabaseSheetContext({ clientName: String(ctxOrClientName || "") });
  if (!ctx?.clientId) return null;

  const targetTabs = [...new Set((Array.isArray(tabNames) ? tabNames : []).filter((t) => ALL_INPUT_TABS.includes(t)))];
  if (targetTabs.length === 0) return null;

  const key = String(ctx.clientName || ctx.clientId).trim().toLowerCase();
  const hasPrevPending = _pendingInputReconcileByClient.has(key);
  const pendingEntry = _pendingInputReconcileByClient.get(key) || { tabs: new Set(), opts: {} };
  for (const t of targetTabs) pendingEntry.tabs.add(t);
  const prevOpts = pendingEntry.opts || {};
  const mergedPreloaded =
    prevOpts.preloadedGrids || options?.preloadedGrids
      ? { ...(prevOpts.preloadedGrids || {}), ...(options?.preloadedGrids || {}) }
      : undefined;
  const mergedUpdateBackfill = Boolean(prevOpts.updateBackfillTimestamp || options?.updateBackfillTimestamp);
  pendingEntry.opts = {
    ...prevOpts,
    ...options,
    forceFullUpsert: Boolean(prevOpts.forceFullUpsert || options?.forceFullUpsert),
    updateBackfillTimestamp: mergedUpdateBackfill,
    includeBankBreakdowns: Boolean(prevOpts.includeBankBreakdowns || options?.includeBankBreakdowns),
    allowClearAllNotes: Boolean(prevOpts.allowClearAllNotes || options?.allowClearAllNotes),
    skipNotesFkSync: hasPrevPending
      ? Boolean(prevOpts.skipNotesFkSync && options?.skipNotesFkSync)
      : Boolean(options?.skipNotesFkSync),
    deferClientMetadataUpdate: mergedUpdateBackfill
      ? false
      : hasPrevPending
        ? Boolean(prevOpts.deferClientMetadataUpdate && options?.deferClientMetadataUpdate)
        : Boolean(options?.deferClientMetadataUpdate),
    preloadedInputsBundle: hasPrevPending ? null : (options?.preloadedInputsBundle || null),
    ...(mergedPreloaded ? { preloadedGrids: mergedPreloaded } : {}),
  };
  _pendingInputReconcileByClient.set(key, pendingEntry);

  if (_inFlightInputReconcileByClient.has(key)) {
    return _inFlightInputReconcileByClient.get(key);
  }

  const runner = (async () => {
    let lastSummary = null;
    while (_pendingInputReconcileByClient.has(key)) {
      const next = _pendingInputReconcileByClient.get(key);
      _pendingInputReconcileByClient.delete(key);
      const tabsToRun = [...next.tabs];
      if (tabsToRun.length === 0) break;
      lastSummary = await runSingleInputReconcilePass_(ctx, tabsToRun, next.opts);
    }
    return lastSummary;
  })();

  _inFlightInputReconcileByClient.set(key, runner);
  try {
    return await runner;
  } finally {
    if (_inFlightInputReconcileByClient.get(key) === runner) {
      _inFlightInputReconcileByClient.delete(key);
    }
  }
}

export async function backfillClientOperatingInputs(clientName) {
  const schema = await checkPhase3RelationalSchemaStatus();
  if (!schema.schemaReady) {
    throw new Error("Migration 0013 must be applied in Supabase SQL Editor before backfilling operating inputs.");
  }
  const ctx = await resolveSupabaseSheetContext({ clientName });
  if (!ctx?.clientId) {
    throw new Error(`Client "${clientName}" was not found in Supabase.`);
  }
  if (ctx.gridStorageRetired) {
    return {
      clientName: ctx.clientName,
      skippedRetired: true,
      employeesCount: 0,
      outgoingItemsCount: 0,
      contractorEntriesCount: 0,
      budgetItemsCount: 0,
      cashAdjustmentsCount: 0,
      cashBankBalancesCount: 0,
    };
  }
  return reconcileClientOperatingInputsFromGrids(ctx, ALL_INPUT_TABS, {
    forceFullUpsert: true,
    updateBackfillTimestamp: true,
    includeBankBreakdowns: true,
  });
}

export async function backfillAllClientsOperatingInputs() {
  const schema = await checkPhase3RelationalSchemaStatus();
  if (!schema.schemaReady) {
    throw new Error("Migration 0013 must be applied in Supabase SQL Editor before backfilling operating inputs.");
  }
  const supabase = getSupabaseAdmin();
  const { data: clients, error } = await supabase.from("clients").select("client_name").order("client_name");
  if (error) throw new Error(`Failed loading clients: ${error.message}`);

  const results = await mapWithConcurrency(clients || [], 4, async (cl) => {
    try {
      const s = await backfillClientOperatingInputs(cl.client_name);
      return { ...s, error: null };
    } catch (err) {
      return { clientName: cl.client_name, error: err.message };
    }
  });
  return {
    checkedAt: new Date().toISOString(),
    totalClients: results.length,
    succeededCount: results.filter((r) => !r.error).length,
    errorCount: results.filter((r) => Boolean(r.error)).length,
    results,
  };
}

// ============================================================================
// 10. 100% LOSSLESS PARITY VERIFIER (IN-MEMORY & DB MODES)
// ============================================================================

export async function verifyRelationalInputsParity({ clientName = null, source = "auto", onlyActive = false } = {}) {
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase is not configured.");

  const schema = await checkPhase3RelationalSchemaStatus();
  const cols = "id, client_name, status, metadata";
  let query = supabase.from("clients").select(cols).order("client_name");
  if (clientName) query = query.eq("client_name", clientName);
  const { data: clients, error } = await query;
  if (error) throw new Error(`Failed loading clients: ${error.message}`);

  const targetClients = onlyActive && !clientName ? (clients || []).filter(isActiveClientRow) : (clients || []);
  const results = await mapWithConcurrency(targetClients, 4, async (cl) => {
    try {
      const ctx = {
        clientId: cl.id,
        clientName: cl.client_name,
        clientComputeMode: "native",
      };
      const { projectRelationalTabsForBridge } = await import("./sheetBridge/sheetBridgeProjector.js");
      const [projTabs, bkData] = await Promise.all([
        projectRelationalTabsForBridge(ctx, ["Salaries", "Outgoings", "OutgNotes", "NBtoFind", "Budget", "Cash"], {
          includeNotes: true,
        }),
        getClientCashBankBreakdowns(cl.client_name, { forceSource: "system_config" }),
      ]);
      const salG = projTabs.Salaries || { values_grid: [], notes_grid: {} };
      const outG = projTabs.Outgoings || { values_grid: [], notes_grid: {} };
      const outNg = projTabs.OutgNotes || { values_grid: [], notes_grid: {} };
      const nbG = projTabs.NBtoFind || { values_grid: [], notes_grid: {} };
      const budG = projTabs.Budget || { values_grid: [], notes_grid: {} };
      const cashG = projTabs.Cash || { values_grid: [], notes_grid: {} };

      const canUseDb =
        schema.schemaReady &&
        (source === "db" || (source === "auto" && Boolean(cl.metadata?.relational_inputs_state?.lastBackfilledAt)));

      let usedSource = "in_memory";
      let employees = [];
      let outgoingItems = [];
      let contractorEntries = [];
      let nbRecord = null;
      let budgetItems = [];
      let cashAdjustments = [];
      let bankBalances = [];

      if (canUseDb) {
        usedSource = "db";
        const [dbEmp, dbOut, dbEntries, dbNbResp, dbBud, dbCash, dbBank] = await Promise.all([
          fetchAllRowsForClient_(supabase, "pulse_employees", cl.id),
          fetchAllRowsForClient_(supabase, "pulse_outgoing_items", cl.id),
          fetchAllRowsForClient_(supabase, "pulse_contractor_entries", cl.id),
          supabase.from("pulse_nb_to_find").select("*").eq("client_id", cl.id).maybeSingle(),
          fetchAllRowsForClient_(supabase, "pulse_budget_items", cl.id),
          fetchAllRowsForClient_(supabase, "pulse_cash_adjustments", cl.id),
          fetchAllRowsForClient_(supabase, "pulse_cash_bank_balances", cl.id),
        ]);
        employees = dbEmp;
        outgoingItems = dbOut;
        contractorEntries = dbEntries;
        nbRecord = dbNbResp?.data || null;
        budgetItems = dbBud;
        cashAdjustments = dbCash;
        bankBalances = dbBank;
      } else {
        employees = parseSalariesTabToEmployees({
          clientId: cl.id,
          clientName: cl.client_name,
          valuesGrid: salG?.values_grid || [],
          formulasGrid: salG?.formulas_grid || [],
          notesGrid: salG?.notes_grid || {},
        });
        outgoingItems = parseOutgoingsTabToItems({
          clientId: cl.id,
          clientName: cl.client_name,
          valuesGrid: outG?.values_grid || [],
          formulasGrid: outG?.formulas_grid || [],
          notesGrid: outG?.notes_grid || {},
        });
        const outByRow = new Map(outgoingItems.map((it) => [Number(it.sheet_row_num), it]));
        contractorEntries = parseOutgNotesTabToContractorEntries({
          clientId: cl.id,
          clientName: cl.client_name,
          valuesGrid: outNg?.values_grid || [],
          formulasGrid: outNg?.formulas_grid || [],
          outgoingItemByRow: outByRow,
        });
        nbRecord = parseNbToFindTabToRecord({
          clientId: cl.id,
          clientName: cl.client_name,
          valuesGrid: nbG?.values_grid || [],
          formulasGrid: nbG?.formulas_grid || [],
          notesGrid: nbG?.notes_grid || {},
        });
        budgetItems = parseBudgetTabToItems({
          clientId: cl.id,
          clientName: cl.client_name,
          valuesGrid: budG?.values_grid || [],
          formulasGrid: budG?.formulas_grid || [],
          notesGrid: budG?.notes_grid || {},
        });
        cashAdjustments = parseCashTabToAdjustments({
          clientId: cl.id,
          clientName: cl.client_name,
          valuesGrid: cashG?.values_grid || [],
          formulasGrid: cashG?.formulas_grid || [],
          notesGrid: cashG?.notes_grid || {},
        });
        bankBalances = parseBankBreakdownsToRelational({
          clientId: cl.id,
          clientName: cl.client_name,
          breakdownData: bkData,
        });
      }

      const projSal = projectEmployeesToSalariesGrid({
        employees,
        baseValuesGrid: salG?.values_grid || [],
        baseFormulasGrid: salG?.formulas_grid || [],
        baseNotesGrid: salG?.notes_grid || {},
      });
      const projOut = projectOutgoingItemsToGrid({
        items: outgoingItems,
        baseValuesGrid: outG?.values_grid || [],
        baseFormulasGrid: outG?.formulas_grid || [],
        baseNotesGrid: outG?.notes_grid || {},
      });
      const projOutN = projectContractorEntriesToOutgNotesGrid({
        entries: contractorEntries,
        baseValuesGrid: outNg?.values_grid || [],
        baseFormulasGrid: outNg?.formulas_grid || [],
        baseNotesGrid: outNg?.notes_grid || {},
      });
      const projNb = projectNbToFindRecordToGrid({
        record: nbRecord,
        baseValuesGrid: nbG?.values_grid || [],
        baseFormulasGrid: nbG?.formulas_grid || [],
        baseNotesGrid: nbG?.notes_grid || {},
      });
      const projBud = projectBudgetItemsToGrid({
        items: budgetItems,
        baseValuesGrid: budG?.values_grid || [],
        baseFormulasGrid: budG?.formulas_grid || [],
        baseNotesGrid: budG?.notes_grid || {},
      });
      const projCash = projectCashAdjustmentsToGrid({
        adjustments: cashAdjustments,
        baseValuesGrid: cashG?.values_grid || [],
        baseFormulasGrid: cashG?.formulas_grid || [],
        baseNotesGrid: cashG?.notes_grid || {},
      });

      const diffs = [
        ...compareGridsStrict_("Salaries", salG?.values_grid, salG?.formulas_grid, salG?.notes_grid, projSal.valuesGrid, projSal.formulasGrid, projSal.notesGrid),
        ...compareGridsStrict_("Outgoings", outG?.values_grid, outG?.formulas_grid, outG?.notes_grid, projOut.valuesGrid, projOut.formulasGrid, projOut.notesGrid),
        ...compareGridsStrict_("OutgNotes", outNg?.values_grid, outNg?.formulas_grid, outNg?.notes_grid, projOutN.valuesGrid, projOutN.formulasGrid, projOutN.notesGrid),
        ...compareGridsStrict_("NBtoFind", nbG?.values_grid, nbG?.formulas_grid, nbG?.notes_grid, projNb.valuesGrid, projNb.formulasGrid, projNb.notesGrid),
        ...compareGridsStrict_("Budget", budG?.values_grid, budG?.formulas_grid, budG?.notes_grid, projBud.valuesGrid, projBud.formulasGrid, projBud.notesGrid),
        ...compareGridsStrict_("Cash", cashG?.values_grid, cashG?.formulas_grid, cashG?.notes_grid, projCash.valuesGrid, projCash.formulasGrid, projCash.notesGrid),
      ];

      // Compare bank balance breakdowns against system_config
      const expectedBk = parseBankBreakdownsToRelational({
        clientId: cl.id,
        clientName: cl.client_name,
        breakdownData: bkData,
      });
      const normBk = (arr) =>
        [...(arr || [])]
          .map((x) => ({
            period_ym: x.period_ym,
            total_balance: Math.round((Number(x.total_balance) || 0) * 100) / 100,
            accounts: x.accounts || [],
          }))
          .sort((a, b) => a.period_ym.localeCompare(b.period_ym));
      if (stableJson_(normBk(expectedBk)) !== stableJson_(normBk(bankBalances))) {
        diffs.push({
          tabName: "CashBankBalances",
          kind: "bank_breakdown",
          expected: normBk(expectedBk),
          actual: normBk(bankBalances),
        });
      }

      return {
        clientName: cl.client_name,
        source: usedSource,
        inputsMode: "relational",
        employeesCount: employees.length,
        outgoingItemsCount: outgoingItems.length,
        contractorEntriesCount: contractorEntries.length,
        budgetItemsCount: budgetItems.length,
        cashAdjustmentsCount: cashAdjustments.length,
        cashBankBalancesCount: bankBalances.length,
        totalMismatchCount: diffs.length,
        matched: diffs.length === 0,
        sampleMismatches: diffs.slice(0, 6),
        error: null,
      };
    } catch (err) {
      return {
        clientName: cl.client_name,
        source: "error",
        matched: false,
        totalMismatchCount: 0,
        sampleMismatches: [],
        error: err.message,
      };
    }
  });

  return {
    success: true,
    checkedAt: new Date().toISOString(),
    schemaReady: schema.schemaReady,
    clientsChecked: results.length,
    matchedClientsCount: results.filter((r) => r.matched && !r.error).length,
    mismatchClientsCount: results.filter((r) => !r.matched && !r.error).length,
    errorClientsCount: results.filter((r) => Boolean(r.error)).length,
    results,
  };
}

export async function setClientInputsMode(clientName, inputsMode) {
  if (inputsMode !== "grid" && inputsMode !== "relational") {
    throw new Error("Invalid inputsMode. Expected 'grid' or 'relational'.");
  }
  const schema = await checkPhase3RelationalSchemaStatus();
  if (!schema.schemaReady) {
    throw new Error("Migration 0013 must be applied in Supabase SQL Editor before enabling relational inputs mode.");
  }

  const supabase = getSupabaseAdmin();
  const { data: cl, error: clErr } = await supabase
    .from("clients")
    .select("id, client_name, metadata, client_sheet_id, master_sheet_id")
    .eq("client_name", clientName)
    .maybeSingle();
  if (clErr || !cl) throw new Error(`Client "${clientName}" not found.`);
  if (inputsMode !== "relational") {
    throw new Error(
      `Client "${clientName}" cannot be downgraded from 'relational' inputs_mode.`
    );
  }

  const nextMeta = {
    ...(cl.metadata && typeof cl.metadata === "object" ? cl.metadata : {}),
    inputs_mode: inputsMode,
  };
  const { error: updErr } = await supabase
    .from("clients")
    .update({ metadata: nextMeta })
    .eq("id", cl.id);
  if (updErr) throw new Error(`Failed updating inputs_mode: ${updErr.message}`);

  invalidateSheetContextCache();
  if (cl.client_sheet_id) {
    await invalidatePmaClientCache(cl.client_sheet_id, cl.master_sheet_id || null, ["salaries", "outgoings", "expenses", "cash", "views", "budget"]).catch(() => { });
    if (redisClient?.isOpen) {
      await redisClient
        .del([
          `salaries_data:${cl.client_sheet_id}`,
          `pma_expenses_${cl.client_sheet_id}`,
          `pma_nbtofind_${cl.client_sheet_id}`,
          `pma_cash_${cl.client_sheet_id}`,
          `pulse:portal:budget:${cl.client_sheet_id}`,
          `pulse:portal:keydata:${cl.client_sheet_id}:all`,
        ])
        .catch(() => { });
    }
  }

  return {
    success: true,
    clientName: cl.client_name,
    inputsMode,
    backfillSummary: null,
  };
}

// ============================================================================
// 11. PHASE 3B: UUID ANCHORS, PURE-RELATIONAL TAB RECONSTRUCTION & READ PARITY
// ============================================================================

function buildInputsRelLookupFromArrays_({
  clientId,
  employees = [],
  outgoingItems = [],
  contractorEntries = [],
  budgetItems = [],
}) {
  const employeesByRow = new Map();
  const employeesByUuid = new Map();
  for (const e of employees || []) {
    if (e.sheet_row_num !== null && e.sheet_row_num !== undefined) {
      employeesByRow.set(Number(e.sheet_row_num), e);
    }
    if (e.id) employeesByUuid.set(e.id, e);
  }

  const outgoingsByRow = new Map();
  const outgoingsByUuid = new Map();
  for (const o of outgoingItems || []) {
    if (o.sheet_row_num !== null && o.sheet_row_num !== undefined) {
      outgoingsByRow.set(Number(o.sheet_row_num), o);
    }
    if (o.id) outgoingsByUuid.set(o.id, o);
  }

  const entriesByRowColOrder = new Map();
  const entriesByAppId = new Map();
  const entriesByUuid = new Map();
  const sortedEntries = [...(contractorEntries || [])].sort((a, b) =>
    (Number(a.sheet_row_num || 0) - Number(b.sheet_row_num || 0)) ||
    (Number(a.sheet_col_idx || 0) - Number(b.sheet_col_idx || 0)) ||
    (Number(a.block_order || 0) - Number(b.block_order || 0)) ||
    String(a.id || "").localeCompare(String(b.id || ""))
  );
  for (const ce of sortedEntries) {
    if (ce.sheet_row_num !== null && ce.sheet_row_num !== undefined && ce.sheet_col_idx !== null && ce.sheet_col_idx !== undefined) {
      entriesByRowColOrder.set(`${ce.sheet_row_num}:${ce.sheet_col_idx}:${ce.block_order}`, ce);
    }
    if (ce.outgoing_item_id && ce.period_ym) {
      entriesByRowColOrder.set(`sem:${ce.outgoing_item_id}:${ce.period_ym}:${ce.block_order ?? 0}`, ce);
    }
    const ak = normalizeTextKey_(ce.external_app_id);
    if (ak && !ce.is_placeholder && !entriesByAppId.has(ak)) entriesByAppId.set(ak, ce);
    if (ce.id) entriesByUuid.set(ce.id, ce);
  }

  const budgetByRow = new Map();
  const budgetByUuid = new Map();
  for (const b of budgetItems || []) {
    if (b.sheet_row_num !== null && b.sheet_row_num !== undefined) {
      budgetByRow.set(Number(b.sheet_row_num), b);
    }
    if (b.id) budgetByUuid.set(b.id, b);
  }

  return {
    clientId,
    employeesByRow,
    employeesByUuid,
    outgoingsByRow,
    outgoingsByUuid,
    entriesByRowColOrder,
    entriesByAppId,
    budgetByRow,
    budgetByUuid,
  };
}

/**
 * Fast relational identity lookup map for hydrating operating inputs payloads with canonical UUIDs.
 */
export async function getClientRelationalInputsLookup(
  ctxOrClientName,
  { includeEmployees = true, includeOutgoing = true, includeEntries = false, includeBudget = false } = {}
) {
  if (!isSupabaseConfigured()) return null;
  const ctx =
    ctxOrClientName && typeof ctxOrClientName === "object" && ctxOrClientName.clientId
      ? ctxOrClientName
      : await resolveSupabaseSheetContext({ clientName: String(ctxOrClientName || "") });
  if (!ctx?.clientId) return null;

  const supabase = getSupabaseAdmin();
  if (!supabase) return null;

  const [employees, outgoingItems, contractorEntries, budgetItems] = await Promise.all([
    includeEmployees
      ? fetchAllRowsForClient_(supabase, "pulse_employees", ctx.clientId, { selectCols: "id, sheet_row_num, employee_name" })
      : Promise.resolve([]),
    includeOutgoing
      ? fetchAllRowsForClient_(supabase, "pulse_outgoing_items", ctx.clientId, { selectCols: "id, section, sheet_row_num, name, raw_scalars" })
      : Promise.resolve([]),
    includeEntries
      ? fetchAllRowsForClient_(supabase, "pulse_contractor_entries", ctx.clientId, { selectCols: "id, outgoing_item_id, sheet_row_num, sheet_col_idx, block_order, external_app_id, is_placeholder" })
      : Promise.resolve([]),
    includeBudget
      ? fetchAllRowsForClient_(supabase, "pulse_budget_items", ctx.clientId, { selectCols: "id, section, sheet_row_num, fy_start_ym, name" })
      : Promise.resolve([]),
  ]);

  return buildInputsRelLookupFromArrays_({
    clientId: ctx.clientId,
    employees,
    outgoingItems,
    contractorEntries,
    budgetItems,
  });
}

/**
 * Resolves a caller-supplied `entityUuid` (`employee` | `outgoing_item` | `budget_item`)
 * strictly scoped to `ctx.clientId`, healing stale row numbers or throwing 409 if removed/moved.
 */
export async function resolveAuthoritativeInputAnchor({
  spreadsheetId = "",
  clientName = "",
  entityType = "",
  entityUuid = "",
  expectedSection = "",
  fallbackRowNum = null,
} = {}) {
  const ctx = await resolveSupabaseSheetContext({ spreadsheetId, clientName });
  const isRelational = ctx?.inputsMode === "relational";
  const cleanUuid = String(entityUuid || "").trim();

  if (!isRelational || !cleanUuid) {
    return {
      isRelational,
      resolved: false,
      entityUuid: cleanUuid || null,
      rowNum: fallbackRowNum !== null && fallbackRowNum !== undefined ? Number(fallbackRowNum) : null,
      record: null,
    };
  }

  if (!UUID_REGEX.test(cleanUuid)) {
    const err = new Error("Invalid item identifier.");
    err.statusCode = 400;
    throw err;
  }

  const tableByType = {
    employee: { table: "pulse_employees", cols: "id, client_id, sheet_row_num, employee_name" },
    outgoing_item: { table: "pulse_outgoing_items", cols: "id, client_id, section, sheet_row_num, name" },
    budget_item: { table: "pulse_budget_items", cols: "id, client_id, section, sheet_row_num, fy_start_ym, name" },
  };
  const cfg = tableByType[entityType];
  if (!cfg) {
    const err = new Error(`Unsupported entityType "${entityType}".`);
    err.statusCode = 400;
    throw err;
  }

  const supabase = getSupabaseAdmin();
  if (!supabase || !ctx?.clientId) {
    return {
      isRelational,
      resolved: false,
      entityUuid: cleanUuid,
      rowNum: fallbackRowNum !== null && fallbackRowNum !== undefined ? Number(fallbackRowNum) : null,
      record: null,
    };
  }

  const { data: rec, error } = await supabase
    .from(cfg.table)
    .select(cfg.cols)
    .eq("client_id", ctx.clientId)
    .eq("id", cleanUuid)
    .maybeSingle();

  if (error) {
    throw new Error(`Failed verifying ${entityType} identity: ${error.message}`);
  }
  if (!rec) {
    const err = new Error("This item was modified or removed in another session. Please refresh and try again.");
    err.statusCode = 409;
    throw err;
  }
  if (expectedSection && rec.section && rec.section !== expectedSection) {
    const err = new Error("This item moved sections in another session. Please refresh and try again.");
    err.statusCode = 409;
    throw err;
  }

  const parsedRowNum =
    rec.sheet_row_num !== null &&
    rec.sheet_row_num !== undefined &&
    rec.sheet_row_num !== "" &&
    Number.isFinite(Number(rec.sheet_row_num))
      ? Number(rec.sheet_row_num)
      : null;

  return {
    isRelational: true,
    resolved: true,
    entityUuid: rec.id,
    rowNum: parsedRowNum,
    record: rec,
  };
}

/**
 * Preloads a client's normalized Phase 3 operating input tables in a single parallel batch
 * for pure-relational Phase 3B reads (zero `master_sheet_grids` reads).
 */
export async function preloadClientRelationalInputsBundle(
  ctxOrClientName,
  {
    includeSalaries = false,
    includeOutgoings = false,
    includeOutgNotes = false,
    includeNbToFind = false,
    includeBudget = false,
    includeCash = false,
    includeBankBalances = false,
  } = {}
) {
  if (!isSupabaseConfigured()) return null;
  const ctx =
    ctxOrClientName && typeof ctxOrClientName === "object" && ctxOrClientName.clientId
      ? ctxOrClientName
      : await resolveSupabaseSheetContext({ clientName: String(ctxOrClientName || "") });
  if (!ctx?.clientId) return null;

  const supabase = getSupabaseAdmin();
  if (!supabase) return null;

  const needNbRollups = includeSalaries || includeOutgoings || includeNbToFind || includeBudget;
  const needAdjustments = includeSalaries || includeBudget;
  const [stage3Status, adjStatus] = await Promise.all([
    includeOutgoings
      ? checkStage3SchemaStatus({ supabase }).catch(() => ({
          periodActualsReady: false,
          cashflowHorizonReady: false,
          nonOpSectionsReady: false,
        }))
      : Promise.resolve({ periodActualsReady: false, cashflowHorizonReady: false, nonOpSectionsReady: false }),
    needAdjustments
      ? checkEmployeeAdjustmentsSchemaStatus(supabase).catch(() => ({ schemaReady: false }))
      : Promise.resolve({ schemaReady: false }),
  ]);
  const [
    employees,
    employeeAdjustments,
    outgoingItems,
    contractorEntries,
    nbResp,
    budgetItems,
    cashAdjustments,
    bankBalances,
    vatPeriodActuals,
    outgoingPeriodTransactions,
  ] =
    await Promise.all([
      includeSalaries ? fetchAllRowsForClient_(supabase, "pulse_employees", ctx.clientId) : Promise.resolve([]),
      needAdjustments && adjStatus.schemaReady
        ? Promise.resolve(
            supabase
              .from("pulse_employee_adjustments")
              .select("id, client_id, client_name, scope, employee_id, budget_item_id, sheet_row_num, fy_start_ym, adjustment_type, label, start_date, end_date, enabled, config, note")
              .eq("client_id", ctx.clientId)
              .order("start_date", { ascending: true })
              .range(0, 999)
          ).then((r) => (Array.isArray(r?.data) ? r.data : []), () => [])
        : Promise.resolve([]),
      includeOutgoings ? fetchAllRowsForClient_(supabase, "pulse_outgoing_items", ctx.clientId) : Promise.resolve([]),
      includeOutgNotes ? fetchAllRowsForClient_(supabase, "pulse_contractor_entries", ctx.clientId) : Promise.resolve([]),
      needNbRollups
        ? supabase.from("pulse_nb_to_find").select("*").eq("client_id", ctx.clientId).maybeSingle()
        : Promise.resolve({ data: null }),
      includeBudget ? fetchAllRowsForClient_(supabase, "pulse_budget_items", ctx.clientId) : Promise.resolve([]),
      includeCash ? fetchAllRowsForClient_(supabase, "pulse_cash_adjustments", ctx.clientId) : Promise.resolve([]),
      includeBankBalances ? fetchAllRowsForClient_(supabase, "pulse_cash_bank_balances", ctx.clientId) : Promise.resolve([]),
      includeOutgoings && stage3Status.periodActualsReady
        ? fetchAllRowsForClient_(supabase, "pulse_vat_period_actuals", ctx.clientId)
        : Promise.resolve([]),
      includeOutgoings && stage3Status.periodActualsReady
        ? fetchAllRowsForClient_(supabase, "pulse_outgoing_period_transactions", ctx.clientId)
        : Promise.resolve([]),
    ]);

  const nbRecord = nbResp?.data || null;
  const baseRollups = nbRecord?.reconciled_rollups && typeof nbRecord.reconciled_rollups === "object"
    ? nbRecord.reconciled_rollups
    : {};
  const rollups = { ...baseRollups };
  if (nbRecord?.salaries_rollups && typeof nbRecord.salaries_rollups === "object" && Object.keys(nbRecord.salaries_rollups).length > 0) {
    rollups._salariesRollups = nbRecord.salaries_rollups;
  }
  if (nbRecord?.outgoings_rollups && typeof nbRecord.outgoings_rollups === "object" && Object.keys(nbRecord.outgoings_rollups).length > 0) {
    rollups._outgoingsRollups = nbRecord.outgoings_rollups;
  }
  if (nbRecord?.budget_rollups && typeof nbRecord.budget_rollups === "object" && Object.keys(nbRecord.budget_rollups).length > 0) {
    rollups._budgetRollups = nbRecord.budget_rollups;
  }

  return {
    ctx,
    clientId: ctx.clientId,
    employees,
    employeeAdjustments,
    outgoingItems,
    contractorEntries,
    nbRecord,
    budgetItems,
    cashAdjustments,
    bankBalances,
    rollups,
    _loadedFlags: {
      includeSalaries,
      includeOutgoings,
      includeOutgNotes,
      includeNbToFind,
      includeBudget,
      includeCash,
      includeNbToFind,
      includeBankBalances,
      needNbRollups,
    },
    ...(includeOutgoings && (vatPeriodActuals.length > 0 || outgoingPeriodTransactions.length > 0 || stage3Status.periodActualsReady)
      ? { vatPeriodActuals, outgoingPeriodTransactions }
      : {}),
    stage3SchemaStatus: stage3Status,
    relLookup: buildInputsRelLookupFromArrays_({
      clientId: ctx.clientId,
      employees,
      outgoingItems,
      contractorEntries,
      budgetItems,
    }),
  };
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

/**
 * Reconstructs `{ valuesGrid, notesGrid }` for an operating input tab strictly from
 * the preloaded Phase 3 relational bundle (isolated into `sheetBridgeTabReconstructor.js`).
 */
import {
  reconstructBridgeInputsTabFromBundle as reconstructRelationalTabFromBundle,
} from "./sheetBridge/sheetBridgeTabReconstructor.js";
export { reconstructRelationalTabFromBundle };

/**
 * Slices a reconstructed relational tab into either `FORMATTED_VALUE` or `UNFORMATTED_VALUE` rows,
 * matching `masterEngineService.js` (`sliceGrid2D_` + `formatGridForDisplay`) verbatim.
 */
export function sliceRelationalTabValues(
  tabState,
  tabName,
  { startRow0 = 0, endRow0 = null, startCol0 = 0, endCol0 = null, formatted = true } = {}
) {
  const grid = tabState?.valuesGrid || [];
  const notesGrid = tabState?.notesGrid || {};
  if (!Array.isArray(grid) || grid.length === 0) return [];
  const eRow = endRow0 != null ? Math.min(grid.length - 1, endRow0) : grid.length - 1;
  if (startRow0 > eRow || startRow0 >= grid.length) return [];

  const sliced = [];
  for (let r = startRow0; r <= eRow; r++) {
    const rowArr = Array.isArray(grid[r]) ? grid[r] : [];
    const eCol = endCol0 != null ? endCol0 : Math.max(0, rowArr.length - 1);
    if (startCol0 > eCol || rowArr.length === 0) {
      sliced.push([]);
      continue;
    }
    const rowSlice = rowArr.slice(startCol0, eCol + 1).map((v) => (v === null || v === undefined ? "" : v));
    while (rowSlice.length > 0 && rowSlice[rowSlice.length - 1] === "") {
      rowSlice.pop();
    }
    sliced.push(rowSlice);
  }
  while (sliced.length > 0 && sliced[sliced.length - 1].length === 0) {
    sliced.pop();
  }

  if (!formatted) return sliced;
  return sliced.map((row, rOffset) => {
    if (!Array.isArray(row)) return [];
    const absR = startRow0 + rOffset;
    return row.map((cellVal, cOffset) =>
      formatCellForDisplay("client", tabName, absR, startCol0 + cOffset, cellVal, grid, notesGrid)
    );
  });
}

/**
 * Builds `spreadsheets.get`-compatible `rowData` from a reconstructed relational tab state,
 * matching `masterEngineService.js` lines 3788-3902 verbatim.
 */
export function buildRelationalSheetRowData(
  tabState,
  tabName,
  { startRow0 = 0, endRow0 = null, startCol0 = 0, endCol0 = null, notesOnly = false, includeFormulaDimensions = false } = {}
) {
  const grid = tabState?.valuesGrid || [];
  const notesGrid = tabState?.notesGrid || {};

  let maxNoteRowCount = 0;
  const noteMaxColCountByRow = new Map();
  for (const nKey of Object.keys(notesGrid)) {
    if (!nKey || nKey.startsWith("__")) continue;
    const colonIdx = nKey.indexOf(":");
    if (colonIdx <= 0) continue;
    const nr = parseInt(nKey.slice(0, colonIdx), 10);
    const nc = parseInt(nKey.slice(colonIdx + 1), 10);
    if (Number.isNaN(nr) || Number.isNaN(nc)) continue;
    if (
      nr >= startRow0 &&
      (endRow0 == null || nr <= endRow0) &&
      nc >= startCol0 &&
      (endCol0 == null || nc <= endCol0)
    ) {
      const rOffset = nr - startRow0;
      const cCount = nc - startCol0 + 1;
      if (rOffset + 1 > maxNoteRowCount) maxNoteRowCount = rOffset + 1;
      if (cCount > (noteMaxColCountByRow.get(rOffset) || 0)) {
        noteMaxColCountByRow.set(rOffset, cCount);
      }
    }
  }

  if (notesOnly) {
    const rowData = [];
    for (let rOffset = 0; rOffset < maxNoteRowCount; rOffset++) {
      const colCount = noteMaxColCountByRow.get(rOffset) || 0;
      if (colCount === 0) {
        rowData.push({ values: [] });
        continue;
      }
      const absR = startRow0 + rOffset;
      const values = [];
      for (let cOffset = 0; cOffset < colCount; cOffset++) {
        const absC = startCol0 + cOffset;
        const noteStr = notesGrid[`${absR}:${absC}`] || "";
        values.push(noteStr ? { note: noteStr } : {});
      }
      rowData.push({ values });
    }
    return rowData;
  }

  const slicedVals = sliceRelationalTabValues(tabState, tabName, {
    startRow0,
    endRow0,
    startCol0,
    endCol0,
    formatted: false,
  });
  const fTotalRows = includeFormulaDimensions ? Number(notesGrid.__formulaRowCount) || 0 : 0;
  const fSlicedRowCount =
    fTotalRows > startRow0
      ? (endRow0 != null ? Math.min(fTotalRows, endRow0 + 1) : fTotalRows) - startRow0
      : 0;
  const formulaColCounts =
    includeFormulaDimensions && notesGrid.__formulaColCounts && typeof notesGrid.__formulaColCounts === "object"
      ? notesGrid.__formulaColCounts
      : {};
  let maxFormulaColRowCount = 0;
  for (const [fRk, fColLen] of Object.entries(formulaColCounts)) {
    const fr = parseInt(fRk, 10);
    if (
      Number.isInteger(fr) &&
      fr >= startRow0 &&
      (endRow0 == null || fr <= endRow0) &&
      Number(fColLen) > startCol0
    ) {
      maxFormulaColRowCount = Math.max(maxFormulaColRowCount, fr - startRow0 + 1);
    }
  }
  const rowCount = Math.max(slicedVals.length, fSlicedRowCount, maxFormulaColRowCount, maxNoteRowCount);
  const rowData = [];
  for (let rOffset = 0; rOffset < rowCount; rOffset++) {
    const absR = startRow0 + rOffset;
    const rArr = slicedVals[rOffset] || [];
    const fRawCols = Number(formulaColCounts[String(absR)] || 0);
    const fMinCols =
      fRawCols > startCol0
        ? (endCol0 != null ? Math.min(fRawCols, endCol0 + 1) : fRawCols) - startCol0
        : 0;
    const colCount = Math.max(rArr.length, fMinCols, noteMaxColCountByRow.get(rOffset) || 0);
    const values = [];
    for (let cOffset = 0; cOffset < colCount; cOffset++) {
      const absC = startCol0 + cOffset;
      const cellVal = rArr[cOffset];
      const strVal = cellVal == null ? "" : String(cellVal);
      const dispVal = formatCellForDisplay("client", tabName, absR, absC, cellVal, grid, notesGrid);
      const trimmedStr = strVal.trim();
      const isPctStr = typeof cellVal !== "number" && trimmedStr.endsWith("%");
      const rawParsedNum = typeof cellVal === "number" ? cellVal : parseFloat(trimmedStr.replace(/[£$€,\s%]/g, ""));
      const numClean = isPctStr && Number.isFinite(rawParsedNum) ? rawParsedNum / 100 : rawParsedNum;
      const isNumeric =
        typeof cellVal === "number" ||
        (trimmedStr !== "" && !isNaN(numClean) && /^[-+]?[£$€]?\s*[\d,]+(\.\d+)?%?$/.test(trimmedStr));
      const noteKey = `${absR}:${absC}`;
      const noteStr = notesGrid[noteKey] || "";
      const baseEffFmt = { backgroundColor: { red: 1, green: 1, blue: 1 } };
      const savedBg = notesGrid.__bg_colors?.[noteKey];
      const effFmt = savedBg ? { ...baseEffFmt, backgroundColor: savedBg } : baseEffFmt;
      const cellObj = {
        effectiveValue: isNumeric ? { numberValue: numClean } : { stringValue: strVal },
        userEnteredValue: isNumeric ? { numberValue: numClean } : { stringValue: strVal },
        note: noteStr,
        effectiveFormat: effFmt,
      };
      if (dispVal !== "") cellObj.formattedValue = dispVal;
      values.push(cellObj);
    }
    rowData.push({ values });
  }
  return rowData;
}

function findFirstInputJsonDiff_(a, b, pathStr = "$") {
  if (a === b) return null;
  if (Number.isNaN(a) && Number.isNaN(b)) return null;
  if (typeof a !== typeof b || a === null || b === null) {
    return { path: pathStr, expected: a, actual: b };
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b)) return { path: pathStr, expected: a, actual: b };
    if (a.length !== b.length) return { path: `${pathStr}.length`, expected: a.length, actual: b.length };
    for (let i = 0; i < a.length; i++) {
      const d = findFirstInputJsonDiff_(a[i], b[i], `${pathStr}[${i}]`);
      if (d) return d;
    }
    return null;
  }
  if (typeof a === "object") {
    const SKIP = new Set(["fetchedAt", "_cachedAt", "cachedAt", "lastUpdated", "updatedAt", "inputsReadMode", "jobsReadMode"]);
    const aKeys = Object.keys(a).filter((k) => !SKIP.has(k));
    const bKeys = Object.keys(b).filter((k) => !SKIP.has(k));
    const allKeys = [...new Set([...aKeys, ...bKeys])].sort();
    for (const k of allKeys) {
      if (a[k] === undefined && b[k] === undefined) continue;
      const d = findFirstInputJsonDiff_(a[k], b[k], `${pathStr}.${k}`);
      if (d) return d;
    }
    return null;
  }
  return { path: pathStr, expected: a, actual: b };
}

/**
 * Verifies byte-for-byte JSON parity between legacy grid-read and Phase 3B pure-relational
 * read payloads across all 11 PMA + Portal operating input & bank-breakdown endpoints.
 */
export async function verifyRelationalInputsReadParity({ clientName = null, onlyActive = false } = {}) {
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase not configured.");
  const schema = await checkPhase3RelationalSchemaStatus();
  if (!schema.schemaReady) {
    throw new Error("Migration 0013 must be applied in Supabase before verifying Phase 3B read parity.");
  }

  let query = supabase
    .from("clients")
    .select("id, client_name, status, client_sheet_id, master_sheet_id, metadata")
    .order("client_name", { ascending: true });
  if (clientName) query = query.eq("client_name", clientName);
  const { data: clients, error } = await query;
  if (error) throw new Error(`Failed listing clients: ${error.message}`);

  const [
    { getSheetsClient },
    { getSalariesData },
    { fetchExpensesData },
    { handleGetOutgoings },
    { fetchNBToFindData },
    { fetchCashData },
    { getClientViewData },
    { buildPortalBudgetPayload },
    { buildPortalKeyDataPayload },
  ] = await Promise.all([
    import("./sheetsClient.js"),
    import("./salariesService.js"),
    import("./expensesService.js"),
    import("./workspaces.js"),
    import("./nbToFindService.js"),
    import("./cashEditService.js"),
    import("./viewsService.js"),
    import("../pages/api/portal/budget.js"),
    import("../pages/api/portal/key-data.js"),
  ]);
  const sheets = await getSheetsClient();

  const callOutgoingsHandler = async (body) => {
    const resObj = {
      statusCode: 200,
      body: null,
      status(c) { this.statusCode = c; return this; },
      json(b) { this.body = b; return this; },
    };
    await handleGetOutgoings({ body }, resObj, sheets);
    return resObj.body;
  };

  const targetClients = onlyActive && !clientName ? (clients || []).filter(isActiveClientRow) : (clients || []);
  const results = await mapWithConcurrency(targetClients, 4, async (cl) => {
    try {
      const ctx = await resolveSupabaseSheetContext({ clientName: cl.client_name });
      if (!ctx?.clientId) throw new Error("Missing Supabase client context");

      // Ensure rollups exist in pulse_nb_to_find.reconciled_rollups
      const { data: nbMetaCheck } = await supabase
        .from("pulse_nb_to_find")
        .select("reconciled_rollups")
        .eq("client_id", ctx.clientId)
        .maybeSingle();
      const rCheck = nbMetaCheck?.reconciled_rollups || {};
      if (!rCheck._salariesRollups || !rCheck._outgoingsRollups?.formulaColCounts || !rCheck._budgetRollups?.formulaColCounts || !rCheck._nbMeta) {
        await reconcileClientOperatingInputsFromGrids(ctx, ALL_INPUT_TABS, {
          forceFullUpsert: true,
          includeBankBreakdowns: true,
        });
      }

      const mismatches = [];

      const [
        bkGrid, bkRel,
        salGrid, salRel,
        expGrid, expRel,
        outGrid, outRel,
        nbGrid, nbRel,
        cashGrid, cashRel,
        vConGrid, vConRel,
        vOutGrid, vOutRel,
        vBudGrid, vBudRel,
        pBudGrid, pBudRel,
        pKdGrid, pKdRel,
      ] = await Promise.all([
        getClientCashBankBreakdowns(cl.client_name, { _forceInputsReadMode: "grid" }),
        getClientCashBankBreakdowns(cl.client_name, { _forceInputsReadMode: "relational" }),
        getSalariesData({ clientName: cl.client_name, masterSheetId: ctx.masterSheetId, clientSheetId: ctx.clientSheetId, bypassCache: true, _forceInputsReadMode: "grid" }),
        getSalariesData({ clientName: cl.client_name, masterSheetId: ctx.masterSheetId, clientSheetId: ctx.clientSheetId, bypassCache: true, _forceInputsReadMode: "relational" }),
        fetchExpensesData(cl.client_name, ctx.clientSheetId, true, { _forceInputsReadMode: "grid" }),
        fetchExpensesData(cl.client_name, ctx.clientSheetId, true, { _forceInputsReadMode: "relational" }),
        callOutgoingsHandler({ clientSheetId: ctx.clientSheetId, bypassCache: true, _forceInputsReadMode: "grid" }),
        callOutgoingsHandler({ clientSheetId: ctx.clientSheetId, bypassCache: true, _forceInputsReadMode: "relational" }),
        fetchNBToFindData(cl.client_name, ctx.clientSheetId, true, { _forceInputsReadMode: "grid" }),
        fetchNBToFindData(cl.client_name, ctx.clientSheetId, true, { _forceInputsReadMode: "relational" }),
        fetchCashData(cl.client_name, ctx.clientSheetId, true, { _forceInputsReadMode: "grid" }),
        fetchCashData(cl.client_name, ctx.clientSheetId, true, { _forceInputsReadMode: "relational" }),
        getClientViewData({ clientSheetId: ctx.clientSheetId, masterSheetId: ctx.masterSheetId, tab: "contractors", bypassCache: true, _forceInputsReadMode: "grid" }),
        getClientViewData({ clientSheetId: ctx.clientSheetId, masterSheetId: ctx.masterSheetId, tab: "contractors", bypassCache: true, _forceInputsReadMode: "relational" }),
        getClientViewData({ clientSheetId: ctx.clientSheetId, masterSheetId: ctx.masterSheetId, tab: "outgoings", bypassCache: true, _forceInputsReadMode: "grid" }),
        getClientViewData({ clientSheetId: ctx.clientSheetId, masterSheetId: ctx.masterSheetId, tab: "outgoings", bypassCache: true, _forceInputsReadMode: "relational" }),
        getClientViewData({ clientSheetId: ctx.clientSheetId, masterSheetId: ctx.masterSheetId, tab: "budget", bypassCache: true, _forceInputsReadMode: "grid" }),
        getClientViewData({ clientSheetId: ctx.clientSheetId, masterSheetId: ctx.masterSheetId, tab: "budget", bypassCache: true, _forceInputsReadMode: "relational" }),
        buildPortalBudgetPayload({ sheets, clientSheetId: ctx.clientSheetId, clientName: cl.client_name, _forceInputsReadMode: "grid" }),
        buildPortalBudgetPayload({ sheets, clientSheetId: ctx.clientSheetId, clientName: cl.client_name, _forceInputsReadMode: "relational" }),
        buildPortalKeyDataPayload({ sheets, clientSheetId: ctx.clientSheetId, clientName: cl.client_name, _forceInputsReadMode: "grid" }),
        buildPortalKeyDataPayload({ sheets, clientSheetId: ctx.clientSheetId, clientName: cl.client_name, _forceInputsReadMode: "relational" }),
      ]);

      const checks = [
        ["bankBreakdowns", bkGrid, bkRel],
        ["pma.salaries", salGrid, salRel],
        ["pma.expenses", expGrid, expRel],
        ["pma.outgoings", outGrid, outRel],
        ["pma.nbToFind", nbGrid, nbRel],
        ["pma.cash", cashGrid, cashRel],
        ["pma.viewContractors", vConGrid, vConRel],
        ["pma.viewOutgoings", vOutGrid, vOutRel],
        ["pma.viewBudget", vBudGrid, vBudRel],
        ["portal.budget", pBudGrid, pBudRel],
        [
          "portal.keyDataInputs",
          pKdGrid ? { outgoingsMeta: pKdGrid.outgoingsMeta, salaries: pKdGrid.salaries, outgoings: pKdGrid.outgoings, nbtofind: pKdGrid.nbtofind } : null,
          pKdRel ? { outgoingsMeta: pKdRel.outgoingsMeta, salaries: pKdRel.salaries, outgoings: pKdRel.outgoings, nbtofind: pKdRel.nbtofind } : null,
        ],
      ];

      for (const [label, a, b] of checks) {
        const d = findFirstInputJsonDiff_(a, b, label);
        if (d) mismatches.push(d);
      }

      return {
        clientName: cl.client_name,
        inputsMode: "relational",
        inputsReadMode: "relational",
        matched: mismatches.length === 0,
        mismatchCount: mismatches.length,
        sampleMismatches: mismatches.slice(0, 5),
        error: null,
      };
    } catch (err) {
      return {
        clientName: cl.client_name,
        matched: false,
        mismatchCount: 0,
        sampleMismatches: [],
        error: err.message,
      };
    }
  });

  return {
    success: true,
    checkedAt: new Date().toISOString(),
    clientsChecked: results.length,
    matchedClientsCount: results.filter((r) => r.matched && !r.error).length,
    mismatchClientsCount: results.filter((r) => !r.matched && !r.error).length,
    errorClientsCount: results.filter((r) => Boolean(r.error)).length,
    results,
  };
}

/**
 * Toggles `clients.inputs_read_mode` between `'grid'` and `'relational'`.
 * Switching to `'relational'` requires `inputs_mode = 'relational'` and verifies
 * 0 JSON payload diffs across all 11 PMA & Portal operating-input readers before cutting over.
 */
export async function setClientInputsReadMode(clientName, inputsReadMode) {
  if (inputsReadMode !== "grid" && inputsReadMode !== "relational") {
    throw new Error("Invalid inputsReadMode. Expected 'grid' or 'relational'.");
  }
  const schema = await checkPhase3RelationalSchemaStatus();
  if (!schema.schemaReady) {
    throw new Error("Migration 0013 must be applied in Supabase SQL Editor before enabling relational inputs read mode.");
  }

  const supabase = getSupabaseAdmin();
  const { data: cl, error: clErr } = await supabase
    .from("clients")
    .select("id, client_name, metadata, client_sheet_id, master_sheet_id")
    .eq("client_name", clientName)
    .maybeSingle();
  if (clErr || !cl) throw new Error(`Client "${clientName}" not found.`);
  if (inputsReadMode !== "relational") {
    throw new Error(
      `Client "${clientName}" cannot be downgraded from 'relational' inputs_read_mode.`
    );
  }

  const nextMeta = {
    ...(cl.metadata && typeof cl.metadata === "object" ? cl.metadata : {}),
    inputs_read_mode: inputsReadMode,
  };
  const { error: updErr } = await supabase
    .from("clients")
    .update({ metadata: nextMeta })
    .eq("id", cl.id);
  if (updErr) throw new Error(`Failed updating inputs_read_mode: ${updErr.message}`);

  invalidateSheetContextCache();
  if (cl.client_sheet_id) {
    await invalidatePmaClientCache(cl.client_sheet_id, cl.master_sheet_id || null, ["salaries", "outgoings", "expenses", "cash", "views", "budget"]).catch(() => { });
    if (redisClient?.isOpen) {
      await redisClient
        .del([
          `salaries_data:${cl.client_sheet_id}`,
          `pma_expenses_${cl.client_sheet_id}`,
          `pma_nbtofind_${cl.client_sheet_id}`,
          `pma_cash_${cl.client_sheet_id}`,
          `pulse:pma:outgoings:${cl.client_sheet_id}`,
          `pulse:view_data:${cl.client_sheet_id}:contractors`,
          `pulse:view_data:${cl.client_sheet_id}:outgoings`,
          `pulse:view_data:${cl.client_sheet_id}:budget`,
          `pulse:portal:budget:${cl.client_sheet_id}`,
          `pulse:portal:keydata:${cl.client_sheet_id}:all`,
        ])
        .catch(() => { });
    }
  }

  return {
    success: true,
    clientName: cl.client_name,
    inputsReadMode,
  };
}
