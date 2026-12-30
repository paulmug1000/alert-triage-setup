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
import { getSupabaseAdmin, isSupabaseConfigured, fetchAllPagedRows } from "./supabaseClient.js";
import { pickTypedOverRawValue } from "./utils/sheetPrimitives.js";
import { isCashCellEditable, isPlaceholderExpense, parseAccountingFloat, toSheetDateFormat } from "../utils/helpers.js";
import { BUDGET_FY_META_COLS, getBudgetFyMetaCols, isBudgetPerFyEnabled, isPerFyBudgetSection, isBudgetSalaryTemplateFormula, isBudgetMakingUpCosTemplateFormula, resolveMakingUpCosPctForFy } from "../utils/budgetCalcHelper.js";
import { buildContractorBillNoteKey, buildContractorRowNoteKey, buildDividendRowNoteKey, buildEmployeeNoteKey, buildOutgoingRowNoteKey } from "../utils/pulseNotesKeys.js";
import { convertYmMapToColMap, convertSalariesSemanticMapToColMap, isCanonicalPositionalMonthlyFormula } from "./phase8BridgeLayoutService.js";
import { parseOutgoingPeriodTransactionsJson, serializeOutgoingPeriodTransactionsJson } from "./stage3SchemaStatus.js";
import { setGridCellDirect_ } from "./relationalInputsReconcileAndParityService.js";

if (typeof window !== "undefined") {
  throw new Error("relationalInputsService is server-only.");
}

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
    const { data: prevRows, error: prevErr } = await fetchAllPagedRows((from, to) =>
      supabase
        .from("pulse_outgoing_period_transactions")
        .select("*")
        .eq("client_id", clientId)
        .in("period_ym", ymsToReplace)
        .order("id", { ascending: true })
        .range(from, to)
    );
    if (prevErr) throw new Error(`Failed snapshotting pulse_outgoing_period_transactions: ${prevErr.message}`);
    const { error } = await supabase
      .from("pulse_outgoing_period_transactions")
      .delete()
      .eq("client_id", clientId)
      .in("period_ym", ymsToReplace);
    if (error) throw new Error(`Failed clearing pulse_outgoing_period_transactions: ${error.message}`);
    try {
      for (let i = 0; i < txnInserts.length; i += 200) {
        const { error: insErr } = await supabase
          .from("pulse_outgoing_period_transactions")
          .insert(txnInserts.slice(i, i + 200));
        if (insErr) throw new Error(`Failed inserting pulse_outgoing_period_transactions: ${insErr.message}`);
      }
    } catch (replaceErr) {
      if (Array.isArray(prevRows) && prevRows.length > 0) {
        const rbErrors = [];
        const { error: rbDelErr } = await supabase
          .from("pulse_outgoing_period_transactions")
          .delete()
          .eq("client_id", clientId)
          .in("period_ym", ymsToReplace);
        if (rbDelErr) {
          console.error(`[relationalInputsService] Rollback delete failed for ${clientId}:`, rbDelErr.message);
          rbErrors.push(`rollback delete: ${rbDelErr.message}`);
        } else {
          for (let i = 0; i < prevRows.length; i += 200) {
            const { error: rbInsErr } = await supabase
              .from("pulse_outgoing_period_transactions")
              .insert(prevRows.slice(i, i + 200));
            if (rbInsErr) {
              console.error(`[relationalInputsService] Rollback insert failed for ${clientId} (chunk ${i}):`, rbInsErr.message);
              rbErrors.push(`rollback insert (chunk ${i}): ${rbInsErr.message}`);
              break;
            }
          }
        }
        if (rbErrors.length > 0) {
          throw new Error(`${replaceErr?.message || replaceErr} [Rollback failed: ${rbErrors.join("; ")}]`);
        }
      }
      throw replaceErr;
    }
  } else {
    for (let i = 0; i < txnInserts.length; i += 200) {
      const { error } = await supabase
        .from("pulse_outgoing_period_transactions")
        .insert(txnInserts.slice(i, i + 200));
      if (error) throw new Error(`Failed inserting pulse_outgoing_period_transactions: ${error.message}`);
    }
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

    const isSysOutRow = rowNum === 111 || rowNum === 225 || rowNum === 226 || rowNum === 238;
    const rawVatStr = String(vRow[1] ?? "").trim();
    const rawInvTimStr = String(vRow[2] ?? "").trim();
    const rawPayTimStr = String(vRow[3] ?? "").trim();

    items.push({
      client_id: clientId,
      client_name: clientName,
      section,
      row_type: rowType,
      category_name: "",
      sort_order: items.length,
      sheet_row_num: rowNum,
      name,
      vat_applicable: isSysOutRow ? rawVatStr : (rawVatStr || "No"),
      invoice_timing: isSysOutRow ? rawInvTimStr : (rawInvTimStr || "Curr"),
      payment_timing: isSysOutRow ? rawPayTimStr : (rawPayTimStr || "Curr"),
      delivery_pct: parseDeliveryFraction_(vRow[4], section === "contractor" ? 1 : 0),
      is_hidden: name.toLowerCase() === "hide",
      is_system_row: isSysOutRow,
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

import { resolveEffectiveTrancheDateYmd, isSettledTranche } from "../utils/paymentTranchesEngine.js";
import { loadClientPaymentTranchesBundle } from "./paymentTranchesSchemaStatus.js";

function formatShortUkDateForNote_(ymd) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(ymd || "").trim());
  if (!m) return "";
  const mos = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const moIdx = Number(m[2]) - 1;
  if (moIdx < 0 || moIdx > 11) return "";
  return `${Number(m[3])}-${mos[moIdx]}-${m[1].slice(2)}`;
}

function expandContractorEntryRawBlockWithTranches_(entry, tranches = []) {
  const raw = String(entry?.raw_block || "").trim();
  if (!Array.isArray(tranches) || tranches.length < 2) return raw;
  const appId = String(entry?.external_app_id || "").trim() || (raw.match(/\{App ID:\s*([^}]*)\}/i)?.[1] || "").trim();
  const recStr = (raw.match(/\{Rec date:\s*([^}]*)\}/i)?.[1] || "").trim() || formatShortUkDateForNote_(entry?.received_date);
  const desc = (raw.match(/\{Description:\s*([^}]*)\}/i)?.[1] || "").trim() || String(entry?.description || "").trim();
  const sorted = [...tranches].sort((a, b) => (Number(a.tranche_index) || 0) - (Number(b.tranche_index) || 0));
  return sorted
    .map((tr) => {
      const amt = (Number(tr.amount_net) || 0).toFixed(2);
      const st = isSettledTranche(tr) ? "Part-paid (paid)" : "Part-paid (balance)";
      const payYmd = resolveEffectiveTrancheDateYmd(tr);
      const payStr = formatShortUkDateForNote_(payYmd) || payYmd || "";
      return `{App ID: ${appId}}{Amt: ${amt}}{Status: ${st}}{Rec date: ${recStr}}{Pay date: ${payStr}}{Description: ${desc}}`;
    })
    .join("\n\n");
}

export function projectContractorEntriesToOutgNotesGrid({
  entries = [],
  outgoingItems = [],
  outgoingRowById = null,
  paymentTranches = [],
  baseValuesGrid = [],
  baseFormulasGrid = [],
  baseNotesGrid = {},
  ymLookups = null,
  strictYmWindow = false,
}) {
  const tranchesByCeId = new Map();
  for (const t of Array.isArray(paymentTranches) ? paymentTranches : []) {
    if (!t || t.domain !== "ap_contractor_entry" || !t.contractor_entry_id) continue;
    if (!tranchesByCeId.has(t.contractor_entry_id)) tranchesByCeId.set(t.contractor_entry_id, []);
    tranchesByCeId.get(t.contractor_entry_id).push(t);
  }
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
    let combined = list
      .map((b) => {
        const ceTr = b?.id ? tranchesByCeId.get(b.id) : null;
        if (ceTr && ceTr.length >= 2) {
          return expandContractorEntryRawBlockWithTranches_(b, ceTr);
        }
        return String(b.raw_block ?? "");
      })
      .join("");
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
  const r = notesGrid;
  reconciledRollups._nbMeta = {
    rowCount: valuesGrid.length,
    ...(/** @type {any} */ (r)?.__dateCells && Object.keys(/** @type {any} */ (r).__dateCells).length > 0 ? { dateCells: /** @type {any} */ (r).__dateCells } : {}),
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
      /** @type {Set<number>} */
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
      // Align Cash inbound parser with isCellInEditableBridgePosition("Cash", ...) (B04-03)
      const isExtEditable =
        c >= 1 &&
        c <= 36 &&
        (CASH_TABLE2_SECONDARY_ADJ_ROWS.has(rowNum) || rowNum === 16 || rowNum === 63);
      const editable = isCashCellEditable(rowNum, c) || isExtEditable;
      const val = vRow[c];
      const f = fRow[c];
      const noteStr = rowNotes.get(c) || "";
      const hasValOrForm = editable && (isNonEmptyCell_(val) || isFormulaStr_(f));
      const hasClearedCoreStaticOverride = Boolean(
        editable &&
        CASH_FORMULA_CORE_EDITABLE_ROWS.has(rowNum) &&
        !isNonEmptyCell_(val) &&
        !isFormulaStr_(f) &&
        /** @type {any} */ (notesGrid)?.__cashStaticOverrideCells?.[`${r0}:${c}`]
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
const CASH_TABLE2_SECONDARY_ADJ_ROWS = new Set([49, 51, 53, 55, 57, 59, 62, 64, 67, 69, 71, 72]);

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
      if (isCashCellEditable(rowNum, c) || CASH_TABLE2_SECONDARY_ADJ_ROWS.has(rowNum)) {
        if (!keepComputedCore) {
          if (Array.isArray(valuesGrid[r0]) && c < valuesGrid[r0].length) valuesGrid[r0][c] = "";
          if (Array.isArray(formulasGrid[r0]) && c < formulasGrid[r0].length) formulasGrid[r0][c] = "";
        }
        delete notesGrid[`${r0}:${c}`];
      }
    }
  }

  const colIdx0ToLetter_ = (col0) => {
    let n = col0 + 1;
    let out = "";
    while (n > 0) {
      const rem = (n - 1) % 26;
      out = String.fromCharCode(65 + rem) + out;
      n = Math.floor((n - 1) / 26);
    }
    return out;
  };
  const writtenAdjCells = new Set();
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
    writtenAdjCells.add(`${rowNum}:${c}`);

    if (isCashCellEditable(rowNum, c) || CASH_TABLE2_SECONDARY_ADJ_ROWS.has(rowNum)) {
      const fStr = isFormulaStr_(adj.formula) ? adj.formula : undefined;
      const rawVal = adj.raw_value !== undefined && adj.raw_value !== null ? adj.raw_value : "";
      const origBaseVal = Array.isArray(baseValuesGrid?.[r0]) ? baseValuesGrid[r0][c] : undefined;
      if (isNonEmptyCell_(rawVal) || fStr) {
        if (!fStr && (CASH_FORMULA_CORE_EDITABLE_ROWS.has(rowNum) || CASH_TABLE2_SECONDARY_ADJ_ROWS.has(rowNum))) {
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
          if (CASH_FORMULA_CORE_EDITABLE_ROWS.has(rowNum) || CASH_TABLE2_SECONDARY_ADJ_ROWS.has(rowNum)) {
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

  if (preferComputedFormulaValues) {
    const TABLE2_MIRROR_PAIRS = [
      [49, 7],
      [51, 9],
      [53, 11],
      [55, 13],
      [57, 15],
      [59, 17],
      [62, 20],
      [64, 22],
      [67, 25],
      [69, 27],
      [71, 29],
      [72, 30],
    ];
    for (const [secRow, primRow] of TABLE2_MIRROR_PAIRS) {
      const secR0 = secRow - 1;
      const primR0 = primRow - 1;
      for (let c = 1; c <= 36; c++) {
        if (writtenAdjCells.has(`${secRow}:${c}`)) continue;
        const colL = colIdx0ToLetter_(c);
        while (valuesGrid.length <= secR0) valuesGrid.push([]);
        while (formulasGrid.length <= secR0) formulasGrid.push([]);
        valuesGrid[secR0][c] = valuesGrid[primR0]?.[c] ?? "";
        formulasGrid[secR0][c] = `=${colL}${primRow}`;
      }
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
      updates.push(
        supabase
          .from("pulse_notes")
          .update(patch)
          .eq("id", n.id)
          .eq("client_id", clientId)
          .then(({ error }) => {
            if (error) console.warn(`[relationalInputsService] pulse_notes FK backfill warning (${n.id}): ${error.message}`);
          })
      );
    }
  }
  if (updates.length > 0) {
    await Promise.all(updates.map((p) => Promise.resolve(p).catch(() => { })));
  }
}

export { PROTOTYPE_KEYS, UUID_REGEX, YM_SCOPED_JSON_FIELDS_, _inFlightInputReconcileByClient, _pendingInputReconcileByClient, compareGridsStrict_, extractBudgetRollups_, fetchAllRowsForClient_, fetchPaginatedInputTable_, hasRecordChanged_, normalizeTextKey_, preserveOutOfWindowSemMap_, preserveOutOfWindowYmKeys_, stableJson_, syncNormalizedOutgoingsPeriodActualsFromGrid_, syncPulseNotesInputIdsForClient_ };

export {
  backfillAllClientsOperatingInputs,
  backfillClientOperatingInputs,
  buildRelationalSheetRowData,
  getClientRelationalInputsLookup,
  preloadClientRelationalInputsBundle,
  reconcileClientOperatingInputsFromGrids,
  reconstructRelationalTabFromBundle,
  resolveAuthoritativeInputAnchor,
  setClientInputsMode,
  setClientInputsReadMode,
  sliceRelationalTabValues,
  verifyRelationalInputsParity,
  verifyRelationalInputsReadParity,
} from "./relationalInputsReconcileAndParityService.js";
