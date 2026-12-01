/**
 * ============================================================================
 * RELATIONAL WORKSPACE SERVICE (Phase 7B)
 * ============================================================================
 * Executes direct, atomic, lossless PostgreSQL writes for interactive PMA and
 * Client Portal mutations when `clients.jobs_write_mode === 'relational_direct'`
 * and the corresponding Phase 2 / Phase 3 relational read+write modes are active.
 *
 * Every mutation preserves BOTH typed SQL columns and raw cell fidelity
 * (`raw_scalars`, `monthly_*`, `raw_cells`, `custom_formulas`, `cell_notes`),
 * rebuilds the virtual grid projection into memory cache + blueprints via
 * `commitDirectRelationalProjectionToEngine_`, and triggers any live Google
 * Sheet Bridge outbound or structural syncs cleanly.
 *
 * Any complex structural/placeholder/retainer/JobCosting mutation that requires
 * multi-row hierarchy shifts or custom spreadsheet orchestration returns
 * `{ handled: false }` so the existing verbatim handler runs unchanged.
 * ============================================================================
 */

import fs from "fs";
import path from "path";
import { getSupabaseAdmin, isSupabaseConfigured } from "./supabaseClient.js";
import { extractSheetIdFromUrl, colLetterToNum } from "./sheetsClient.js";
import { unwrapSheetId } from "./sheetTokenService.js";
import { sanitizeFormulaInput } from "./userPermissions.js";
import { normalizeCellForStorage, formatCellForDisplay } from "./gasRuntime/sheetValueUtils.js";
import { sanitizeCashAdjustmentInput } from "./cashflowReconService.js";
import {
  saveClientCashBankBreakdownMonth,
  deleteClientCashBankBreakdownMonth,
  sanitizeBreakdownAccounts,
  buildRow36FormulaFromAccounts,
} from "./cashBankBreakdownService.js";
import { formatMoney as universalFormatMoney } from "./deepDiveHelper.js";
import {
  evaluateSafeArithmetic,
  isCashCellEditable,
  isJobCostingStyle,
  isJobCostingColJLikelihoodFormula,
  toSheetDateFormat,
  isNoEndDateSentinel,
  NO_END_DATE_SHEET_VALUE,
  normalizeLikelihoodInput,
  canonicalizeInvoiceStatus,
  canonicalizeExpenseStatus,
  formatInvoiceRefForSheet,
  isPlaceholderInvoice,
  isPlaceholderExpense,
  parseVariableRetainerTag,
  formatVariableRetainerTag,
  isFixedScheduleRetainer,
  parseYearMonth,
  computeInclusiveRetainerMonths,
} from "../utils/helpers.js";
import { resolveAuthoritativeJobAnchor, verifyRelationalJobsParity } from "./relationalJobsService.js";
import { resolveAuthoritativeInputAnchor, verifyRelationalInputsParity } from "./relationalInputsService.js";
import {
  buildClientHeaderYmLookups,
  convertColMapToYmMap,
  convertSalariesColMapToSemanticMap,
  splitEntityFormulasAndNotes,
  syncJobBridgeLayoutAfterDirectWrite,
} from "./phase8BridgeLayoutService.js";
import {
  commitDirectRelationalProjectionToEngine_,
  getOrLoadVirtualTabGrid_,
  invalidateSheetContextCache,
  resolveSupabaseSheetContext,
} from "./masterEngineService.js";
import { parseOutgNotesTabToContractorEntries } from "./relationalInputsService.js";

const MIGRATION_0024_PATH = path.join(
  process.cwd(),
  "supabase/migrations/0024_phase7b_direct_relational_writes.sql"
);

const ALLOWED_JOBS_WRITE_MODES = new Set(["grid_virtual", "relational_direct"]);
const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const MONTH_NAMES = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

const OUTGOINGS_MONTHLY_COL_SET = new Set([
  6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17,
  21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32,
  36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47,
]);

const NBTF_MONTHLY_COL_SET = OUTGOINGS_MONTHLY_COL_SET;

const INVOICE_SLOT_DEFS = {
  Confirmed: [
    { slotIndex: 0, startCol: 41, colCount: 7 }, // AP:AV
    { slotIndex: 1, startCol: 48, colCount: 7 }, // AW:BC
    { slotIndex: 2, startCol: 55, colCount: 7 }, // BD:BJ
  ],
  Pipeline: [
    { slotIndex: 0, startCol: 41, colCount: 7 }, // AP:AV (cols AU/AV padded blank)
    { slotIndex: 1, startCol: 48, colCount: 7 }, // AW:BC (cols BB/BC padded blank)
    { slotIndex: 2, startCol: 55, colCount: 5 }, // BD:BH
  ],
};

const EXPENSE_SLOT_DEFS = [
  { slotIndex: 0, startCol: 75, colCount: 7 }, // BX:CD
  { slotIndex: 1, startCol: 82, colCount: 7 }, // CE:CK
  { slotIndex: 2, startCol: 89, colCount: 7 }, // CL:CR
];

const SIMPLE_JOB_SCALAR_COLS = new Map([
  ["A", { colIdx: 0, field: "customer_name", kind: "text" }],
  ["B", { colIdx: 1, field: "job_name", kind: "text" }],
  ["C", { colIdx: 2, field: "project_code", kind: "text" }],
  ["D", { colIdx: 3, field: "date_confirmed", kind: "date" }],
  ["E", { colIdx: 4, field: "lead_source", kind: "text" }],
  ["AI", { colIdx: 34, field: "vat_applicable", kind: "vat" }],
  ["AK", { colIdx: 36, field: "product_line", kind: "text" }],
  ["AN", { colIdx: 39, field: "likelihood_pct", kind: "likelihood" }],
  ["DD", { colIdx: 107, field: "copied_to_confirmed", kind: "text" }],
]);

// ============================================================================
// GENERIC HELPERS
// ============================================================================

function colIdxToLetter_(colIdx) {
  let temp = colIdx + 1;
  let letter = "";
  while (temp > 0) {
    const rem = (temp - 1) % 26;
    letter = String.fromCharCode(65 + rem) + letter;
    temp = Math.floor((temp - 1) / 26);
  }
  return letter;
}

function isFormulaStr_(val) {
  return typeof val === "string" && val.startsWith("=");
}

function parseNumericOrDefault_(val, fallback = 0) {
  if (typeof val === "number") return Number.isFinite(val) ? val : fallback;
  const s = String(val ?? "").replace(/[£$€,\s]/g, "").trim();
  if (!s || s === "-") return fallback;
  const n = Number(s);
  return Number.isFinite(n) ? n : fallback;
}

function parseNullableNumeric_(val) {
  if (val === "" || val === null || val === undefined) return null;
  if (typeof val === "number") return Number.isFinite(val) ? val : null;
  const s = String(val).replace(/[£$€,\s%]/g, "").trim();
  if (!s || s === "-") return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

function parseDeliveryFraction_(val, fallback = 0) {
  if (typeof val === "number") {
    if (!Number.isFinite(val)) return fallback;
    return val > 1 ? Math.round((val / 100) * 10000) / 10000 : val;
  }
  const s = String(val ?? "").trim();
  if (!s) return fallback;
  const hasPct = s.includes("%");
  const num = Number(s.replace(/[%\s,]/g, ""));
  if (!Number.isFinite(num)) return fallback;
  if (hasPct || num > 1) return Math.round((num / 100) * 10000) / 10000;
  return num;
}

function parseMonthYearHeader_(label) {
  if (!label || typeof label !== "string") return null;
  const match = label.trim().match(/^([A-Za-z]{3})\s*'?(\d{2,4})$/i);
  if (!match) return null;
  const monthIdx = MONTH_NAMES.indexOf(match[1].toLowerCase());
  if (monthIdx === -1) return null;
  let year = parseInt(match[2], 10);
  if (year < 100) year += 2000;
  return {
    monthIdx,
    year,
    label: `${match[1]} ${String(year).slice(-2)}`,
    monthKey: `${year}-${String(monthIdx + 1).padStart(2, "0")}`,
  };
}

function parseHeaderYearMonth_(val) {
  if (typeof val === "number" && Number.isFinite(val) && val > 30000 && val < 90000) {
    const dt = new Date(Date.UTC(1899, 11, 30) + Math.round(val) * 86400000);
    if (!Number.isNaN(dt.getTime())) {
      return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}`;
    }
  }
  const parsed = parseMonthYearHeader_(String(val || ""));
  if (parsed) return parsed.monthKey;
  const iso = String(val || "").trim().match(/^(\d{4})-(\d{2})/);
  if (iso) return `${iso[1]}-${iso[2]}`;
  return "";
}

function formatExcelSerialOrDateText_(val) {
  if (typeof val === "number" && Number.isFinite(val) && val > 20000 && val < 90000) {
    const dt = new Date(Date.UTC(1899, 11, 30) + Math.round(val) * 86400000);
    if (!Number.isNaN(dt.getTime())) {
      const dd = String(dt.getUTCDate()).padStart(2, "0");
      const mm = String(dt.getUTCMonth() + 1).padStart(2, "0");
      const yy = dt.getUTCFullYear();
      return `${dd}/${mm}/${yy}`;
    }
  }
  return String(val ?? "").trim();
}

function applyNormalizedCellWrite_(targetObj, formulaObj, key, tabName, r0, c0, rawInput) {
  const strRaw = rawInput === null || rawInput === undefined ? "" : rawInput;
  if (typeof strRaw === "string" && strRaw.startsWith("=")) {
    const cleanF = sanitizeFormulaInput(strRaw);
    if (cleanF.startsWith("=")) {
      formulaObj[key] = cleanF;
      // Numeric/display value is recomputed immediately by engine; keep 0 placeholder until recalculated or blank
      delete targetObj[key];
      return { value: "", formula: cleanF };
    }
  }
  delete formulaObj[key];
  delete formulaObj[`fg:${key}`];
  const stored = normalizeCellForStorage("client", tabName, r0, c0, strRaw, "USER_ENTERED", null, null);
  const finalVal =
    stored === null || stored === undefined
      ? ""
      : typeof stored === "string" && stored.startsWith("=")
        ? ""
        : stored;
  if (finalVal === "") {
    delete targetObj[key];
  } else {
    targetObj[key] = finalVal;
  }
  return { value: finalVal, formula: "" };
}

async function getLiveClientTabGrid_(sbCtx, tabName, { includeNotes = false } = {}) {
  const rec = await getOrLoadVirtualTabGrid_(sbCtx, "client", tabName, null, {
    valuesOnly: true,
    includeNotes,
  }).catch(() => null);
  return { data: rec || null };
}

function parseMonthlyHeaderColMap_(headerRow = [], allowedColSet = null) {
  const byMonthKey = new Map();
  const byColIdx = new Map();
  for (let c = 1; c < headerRow.length; c++) {
    if (allowedColSet && !allowedColSet.has(c)) continue;
    const raw = headerRow[c];
    let mk = "";
    if (typeof raw === "number" && Number.isFinite(raw) && raw > 30000 && raw < 90000) {
      const dt = new Date(Date.UTC(1899, 11, 30) + Math.round(raw) * 86400000);
      if (!Number.isNaN(dt.getTime())) {
        mk = `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}`;
      }
    } else {
      const p = parseMonthYearHeader_(String(raw || ""));
      if (p) mk = p.monthKey;
    }
    if (mk) {
      if (!byMonthKey.has(mk)) byMonthKey.set(mk, c);
      byColIdx.set(c, mk);
    }
  }
  return { byMonthKey, byColIdx };
}

async function resolveDirectWriteContext_({ spreadsheetId, clientName }) {
  if (!isSupabaseConfigured()) return null;
  const cleanId = unwrapSheetId(extractSheetIdFromUrl(spreadsheetId) || String(spreadsheetId || "").trim());
  if (!cleanId && !clientName) return null;
  return await resolveSupabaseSheetContext({
    spreadsheetId: cleanId || "",
    clientName: String(clientName || "").trim(),
  }).catch(() => null);
}

// ============================================================================
// SCHEMA, GATING & ATOMIC ROW ALLOCATION
// ============================================================================

export function readMigration0024Sql() {
  try {
    return fs.readFileSync(MIGRATION_0024_PATH, "utf8");
  } catch {
    return "-- Migration 0024 SQL file not found on disk.";
  }
}

export async function checkPhase7bDirectWritesSchemaStatus() {
  const migrationSql = readMigration0024Sql();
  if (!isSupabaseConfigured()) {
    return { configured: false, schemaReady: false, hasColumn: false, hasAllocatorRpc: false, migrationSql };
  }
  const supabase = getSupabaseAdmin();
  const [colProbe, rpcProbe] = await Promise.all([
    Promise.resolve(supabase.from("clients").select("jobs_write_mode").limit(1))
      .then((r) => !r.error)
      .catch(() => false),
    Promise.resolve(
      supabase.rpc("pulse_allocate_sheet_rows", {
        p_client_id: "00000000-0000-0000-0000-000000000000",
        p_tab_type: "invalid_probe",
        p_count: 1,
        p_min_row: 2,
        p_max_row: 10,
      })
    )
      .then((r) => {
        const msg = String(r?.error?.message || "");
        // Unsupported tab_type exception proves the function exists in schema & executed!
        return !r.error || msg.includes("Unsupported tab_type");
      })
      .catch(() => false),
  ]);

  const hasColumn = Boolean(colProbe);
  const hasAllocatorRpc = Boolean(rpcProbe);
  return {
    configured: true,
    schemaReady: hasColumn && hasAllocatorRpc,
    hasColumn,
    hasAllocatorRpc,
    migrationSql,
  };
}

/**
 * Checks whether direct SQL mutations should be used for a given client & domain.
 * @param {object} ctx Supabase context from `resolveSupabaseSheetContext`
 * @param {'jobs'|'inputs'|'discrepancies'} domain
 */
export function isDirectRelationalWriteEnabled(ctx, domain = "inputs") {
  if (!ctx || !ctx.clientId) return false;
  if (ctx.clientMode !== "supabase" || ctx.clientComputeMode !== "native") return false;
  if (ctx.jobsWriteMode !== "relational_direct") return false;
  if (domain === "jobs") {
    return ctx.jobsMode === "relational" && ctx.jobsReadMode === "relational";
  }
  if (domain === "inputs") {
    return ctx.inputsMode === "relational" && ctx.inputsReadMode === "relational";
  }
  return ctx.jobsMode === "relational" && ctx.inputsMode === "relational";
}

/**
 * Allocates contiguous free 1-based sheet row numbers via `pulse_allocate_sheet_rows`
 * advisory lock RPC, with a deterministic JS scan fallback if RPC is not deployed.
 */
export async function allocateSheetRowsAtomic(ctx, tabType, count = 1, minRow = 2, maxRow = 5000) {
  if (!ctx?.clientId) throw new Error("Client context with clientId is required.");
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase is not configured.");

  const { data, error } = await supabase.rpc("pulse_allocate_sheet_rows", {
    p_client_id: ctx.clientId,
    p_tab_type: String(tabType || "").toLowerCase(),
    p_count: count,
    p_min_row: minRow,
    p_max_row: maxRow,
  });

  if (!error && Array.isArray(data) && data.length === count) {
    return data.map(Number);
  }

  // Fallback JS scan if function not yet deployed (pre-0024)
  const normTab = String(tabType || "").toLowerCase();
  const occupied = new Set();
  if (normTab === "confirmed" || normTab === "pipeline") {
    const rows = [];
    const PAGE_SIZE = 1000;
    for (let from = 0; ; from += PAGE_SIZE) {
      const { data: page, error: qErr } = await supabase
        .from("pulse_jobs")
        .select("sheet_row_num, sheet_child_row_count")
        .eq("client_id", ctx.clientId)
        .eq("tab_type", normTab)
        .order("id", { ascending: true })
        .range(from, from + PAGE_SIZE - 1);
      if (qErr) throw new Error(qErr.message);
      if (Array.isArray(page) && page.length > 0) rows.push(...page);
      if (!Array.isArray(page) || page.length < PAGE_SIZE) break;
    }
    for (const r of rows || []) {
      const start = Number(r.sheet_row_num);
      const cnt = Math.max(0, Number(r.sheet_child_row_count) || 0);
      if (Number.isInteger(start) && start >= minRow) {
        for (let i = 0; i <= cnt; i++) occupied.add(start + i);
      }
    }
    const maxOcc = occupied.size > 0 ? Math.max(...occupied) : minRow - 1;
    let start = Math.max(minRow, maxOcc + 1);
    const out = [];
    while (start <= maxRow && out.length < count) {
      if (!occupied.has(start)) out.push(start);
      else out.length = 0;
      start++;
    }
    if (out.length === count) return out;
  } else if (normTab === "outgoings" || normTab === "salaries" || normTab === "budget") {
    const table =
      normTab === "salaries"
        ? "pulse_employees"
        : normTab === "budget"
          ? "pulse_budget_items"
          : "pulse_outgoing_items";
    const { data: rows, error: qErr } = await supabase
      .from(table)
      .select("sheet_row_num")
      .eq("client_id", ctx.clientId)
      .gte("sheet_row_num", minRow)
      .lte("sheet_row_num", maxRow);
    if (qErr) throw new Error(qErr.message);
    for (const r of rows || []) {
      if (Number.isInteger(Number(r.sheet_row_num))) occupied.add(Number(r.sheet_row_num));
    }
    const out = [];
    for (let cand = minRow; cand <= maxRow; cand++) {
      if (!occupied.has(cand)) {
        out.push(cand);
        if (out.length === count) return out;
      } else {
        out.length = 0;
      }
    }
  }

  throw new Error(error?.message || `No free rows available in [${minRow}..${maxRow}] for ${tabType}.`);
}

// ============================================================================
// SALARIES & DIVIDENDS DIRECT WRITERS
// ============================================================================

const YM_LOOKUPS_CACHE_TTL_MS = 5 * 60 * 1000;
const _ymLookupsCache = new Map();

export function invalidateClientYmLookupsCache(clientId = null) {
  if (!clientId) {
    _ymLookupsCache.clear();
    return;
  }
  _ymLookupsCache.delete(String(clientId));
}

async function loadClientYmLookups_(sbCtx, supabase) {
  if (!supabase || !sbCtx?.clientId) return buildClientHeaderYmLookups({ rollups: {} });
  const cacheKey = String(sbCtx.clientId);
  const cached = _ymLookupsCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.lookups;
  }
  const { data: nbRec } = await supabase
    .from("pulse_nb_to_find")
    .select("reconciled_rollups, salaries_rollups, outgoings_rollups, budget_rollups")
    .eq("client_id", sbCtx.clientId)
    .maybeSingle();
  const baseRollups =
    nbRec?.reconciled_rollups && typeof nbRec.reconciled_rollups === "object"
      ? nbRec.reconciled_rollups
      : {};
  const rollups = {
    ...baseRollups,
    ...(nbRec?.salaries_rollups && Object.keys(nbRec.salaries_rollups).length > 0 ? { _salariesRollups: nbRec.salaries_rollups } : {}),
    ...(nbRec?.outgoings_rollups && Object.keys(nbRec.outgoings_rollups).length > 0 ? { _outgoingsRollups: nbRec.outgoings_rollups } : {}),
    ...(nbRec?.budget_rollups && Object.keys(nbRec.budget_rollups).length > 0 ? { _budgetRollups: nbRec.budget_rollups } : {}),
  };
  const lookups = buildClientHeaderYmLookups({ rollups });
  if (lookups.Outgoings.colToYm.size > 0 || lookups.Salaries.baseColToYm.size > 0) {
    _ymLookupsCache.set(cacheKey, {
      expiresAt: Date.now() + YM_LOOKUPS_CACHE_TTL_MS,
      lookups,
    });
  }
  return lookups;
}

function resolveMonthlyColIdx_(keyOrLetter, ymToColMap) {
  const clean = String(keyOrLetter || "").trim();
  if (!clean) return NaN;
  if (/^\d{4}-\d{2}$/.test(clean) && ymToColMap instanceof Map && ymToColMap.has(clean)) {
    return ymToColMap.get(clean);
  }
  const upper = clean.toUpperCase();
  if (/^[A-Z]{1,2}$/.test(upper)) {
    return colLetterToNum(upper) - 1;
  }
  return NaN;
}

export async function saveEmployeeDataDirect({
  masterSheetId,
  clientSheetId,
  clientName,
  sheetRow,
  employeeUuid = null,
  employeeData,
}) {
  const sbCtx = await resolveDirectWriteContext_({
    spreadsheetId: clientSheetId || masterSheetId,
    clientName,
  });
  if (!isDirectRelationalWriteEnabled(sbCtx, "inputs")) return { handled: false };

  const anchor = await resolveAuthoritativeInputAnchor({
    spreadsheetId: clientSheetId || masterSheetId,
    clientName: sbCtx.clientName,
    entityType: "employee",
    entityUuid: employeeUuid,
    fallbackRowNum: sheetRow,
  });
  const rowNum = parseInt(anchor.rowNum ?? sheetRow, 10);
  if (!rowNum || rowNum < 4 || rowNum > 53) {
    throw new Error("sheetRow must be between 4 and 53.");
  }

  const supabase = getSupabaseAdmin();
  let existing = null;
  if (anchor?.resolved && anchor.entityUuid && UUID_REGEX.test(anchor.entityUuid)) {
    const { data, error } = await supabase
      .from("pulse_employees")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("id", anchor.entityUuid)
      .maybeSingle();
    if (error) throw new Error(`Failed loading employee ${anchor.entityUuid}: ${error.message}`);
    existing = data;
  }
  if (!existing) {
    const { data, error: fetchErr } = await supabase
      .from("pulse_employees")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("sheet_row_num", rowNum)
      .maybeSingle();
    if (fetchErr) throw new Error(`Failed loading employee row ${rowNum}: ${fetchErr.message}`);
    existing = data;
  }

  const rawScalars = existing?.raw_scalars && typeof existing.raw_scalars === "object" ? { ...existing.raw_scalars } : {};
  const customFormulas =
    existing?.custom_formulas && typeof existing.custom_formulas === "object" ? { ...existing.custom_formulas } : {};
  const cellNotes = existing?.cell_notes && typeof existing.cell_notes === "object" ? { ...existing.cell_notes } : {};
  const r0 = rowNum - 1;

  const colInputs = [
    employeeData.name || "",
    employeeData.role || "",
    employeeData.fteSalary || "",
    employeeData.fte || "",
    employeeData.startDate || "",
    employeeData.endDate || "",
    employeeData.deliveryPct || "",
    employeeData.studentLoan || "",
    employeeData.pension || "",
  ];
  for (let c = 0; c <= 8; c++) {
    applyNormalizedCellWrite_(rawScalars, customFormulas, String(c), "Salaries", r0, c, colInputs[c]);
  }

  let notesChanged = false;
  if (employeeData.notes && typeof employeeData.notes === "object" && employeeData.notes.name !== undefined) {
    const nameNote = String(employeeData.notes.name ?? "");
    if (nameNote) cellNotes["0"] = nameNote;
    else delete cellNotes["0"];
    for (let c = 1; c <= 8; c++) delete cellNotes[String(c)];
    notesChanged = true;
  }

  const ymLookups = await loadClientYmLookups_(sbCtx, supabase);
  const split = splitEntityFormulasAndNotes({
    entityType: "employee",
    record: { custom_formulas: customFormulas, cell_notes: cellNotes },
    tabName: "Salaries",
    colToYm: ymLookups.Salaries.colToKey,
  });

  const normalizedName = String(employeeData.name || "").trim();
  const payload = {
    client_id: sbCtx.clientId,
    client_name: sbCtx.clientName,
    sort_order: existing?.sort_order ?? rowNum - 4,
    sheet_row_num: rowNum,
    employee_name: normalizedName,
    role_title: String(employeeData.role || "").trim(),
    fte_salary: parseNumericOrDefault_(rawScalars["2"] ?? employeeData.fteSalary, 0),
    fte: parseNumericOrDefault_(rawScalars["3"] ?? employeeData.fte, 1),
    start_date: formatExcelSerialOrDateText_(rawScalars["4"] ?? employeeData.startDate),
    end_date: formatExcelSerialOrDateText_(rawScalars["5"] ?? employeeData.endDate),
    delivery_pct: parseDeliveryFraction_(rawScalars["6"] ?? employeeData.deliveryPct, 0),
    student_loan_plan: String(rawScalars["7"] ?? employeeData.studentLoan ?? "").trim(),
    pension_pct: String(rawScalars["8"] ?? employeeData.pension ?? "").trim(),
    monthly_overrides: existing?.monthly_overrides || {},
    monthly_forecasts: existing?.monthly_forecasts || {},
    monthly_effective: existing?.monthly_effective || {},
    monthly_ym_overrides: existing?.monthly_ym_overrides || convertSalariesColMapToSemanticMap(existing?.monthly_overrides || {}, ymLookups.Salaries),
    monthly_ym_forecasts: existing?.monthly_ym_forecasts || convertSalariesColMapToSemanticMap(existing?.monthly_forecasts || {}, ymLookups.Salaries),
    monthly_ym_effective: existing?.monthly_ym_effective || convertSalariesColMapToSemanticMap(existing?.monthly_effective || {}, ymLookups.Salaries),
    raw_scalars: rawScalars,
    custom_formulas: customFormulas,
    cell_notes: cellNotes,
    field_formulas: split.fieldFormulas,
    field_notes: split.fieldNotes,
  };

  let savedUuid = existing?.id || null;
  if (existing?.id) {
    const { error } = await supabase.from("pulse_employees").update(payload).eq("id", existing.id);
    if (error) throw new Error(`Failed updating employee: ${error.message}`);
  } else {
    const { data: inserted, error } = await supabase.from("pulse_employees").insert(payload).select("id").single();
    if (error) throw new Error(`Failed inserting employee: ${error.message}`);
    savedUuid = inserted?.id || null;
  }

  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Salaries"], {
    notesChangedTabs: notesChanged ? ["Salaries"] : [],
  });

  return { handled: true, success: true, sheetRow: rowNum, employeeUuid: savedUuid, message: "Employee updated successfully." };
}

export async function saveSalaryAmountOverrideDirect({
  masterSheetId,
  clientSheetId,
  clientName,
  sheetRow,
  employeeUuid = null,
  colLetterStart,
  monthKey = null,
  amounts,
}) {
  if (!clientSheetId) return { handled: false };
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId || masterSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "inputs")) return { handled: false };

  const anchor = await resolveAuthoritativeInputAnchor({
    spreadsheetId: clientSheetId || masterSheetId,
    clientName: sbCtx.clientName,
    entityType: "employee",
    entityUuid: employeeUuid,
    fallbackRowNum: sheetRow,
  });
  const rowNum = parseInt(anchor.rowNum ?? sheetRow, 10);
  if (!rowNum || rowNum < 4 || rowNum > 53) {
    throw new Error("sheetRow must be between 4 and 53.");
  }

  const supabase = getSupabaseAdmin();
  const ymLookups = await loadClientYmLookups_(sbCtx, supabase);
  const cleanMonthKey = monthKey ? String(monthKey).trim() : "";
  const resolvedFromYm =
    cleanMonthKey && /^\d{4}-\d{2}$/.test(cleanMonthKey) && ymLookups.Salaries.baseYmToCol.has(cleanMonthKey)
      ? ymLookups.Salaries.baseYmToCol.get(cleanMonthKey)
      : NaN;
  const startColIdx = !Number.isNaN(resolvedFromYm)
    ? resolvedFromYm
    : colLetterToNum(String(colLetterStart || "").trim().toUpperCase()) - 1;
  if (
    Number.isNaN(startColIdx) ||
    startColIdx < 11 ||
    (startColIdx - 11) % 7 !== 0 ||
    !Array.isArray(amounts) ||
    amounts.length < 1 ||
    amounts.length > 7 ||
    startColIdx + amounts.length - 1 > 263
  ) {
    throw new Error("Invalid salary override column range.");
  }

  let existing = null;
  if (anchor?.resolved && anchor.entityUuid && UUID_REGEX.test(anchor.entityUuid)) {
    const { data, error } = await supabase
      .from("pulse_employees")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("id", anchor.entityUuid)
      .maybeSingle();
    if (error) throw new Error(`Failed loading employee ${anchor.entityUuid}: ${error.message}`);
    existing = data;
  }
  if (!existing) {
    const { data, error: fetchErr } = await supabase
      .from("pulse_employees")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("sheet_row_num", rowNum)
      .maybeSingle();
    if (fetchErr) throw new Error(`Failed loading employee row ${rowNum}: ${fetchErr.message}`);
    existing = data;
  }
  if (!existing?.id) return { handled: false };

  const monthlyOverrides =
    existing.monthly_overrides && typeof existing.monthly_overrides === "object" ? { ...existing.monthly_overrides } : {};
  const customFormulas =
    existing.custom_formulas && typeof existing.custom_formulas === "object" ? { ...existing.custom_formulas } : {};
  const r0 = rowNum - 1;

  for (let i = 0; i < amounts.length; i++) {
    const colIdx = startColIdx + i;
    const rawV = amounts[i] === null || amounts[i] === undefined ? "" : amounts[i];
    applyNormalizedCellWrite_(monthlyOverrides, customFormulas, String(colIdx), "Salaries", r0, colIdx, rawV);
  }

  const split = splitEntityFormulasAndNotes({
    entityType: "employee",
    record: { custom_formulas: customFormulas, cell_notes: existing.cell_notes || {} },
    tabName: "Salaries",
    colToYm: ymLookups.Salaries.colToKey,
  });

  const { error } = await supabase
    .from("pulse_employees")
    .update({
      monthly_overrides: monthlyOverrides,
      monthly_ym_overrides: convertSalariesColMapToSemanticMap(monthlyOverrides, ymLookups.Salaries),
      custom_formulas: customFormulas,
      field_formulas: split.fieldFormulas,
      field_notes: split.fieldNotes,
    })
    .eq("id", existing.id);
  if (error) throw new Error(`Failed updating salary override: ${error.message}`);

  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Salaries"]);
  return {
    handled: true,
    success: true,
    employeeUuid: existing.id,
    monthKey: cleanMonthKey || ymLookups.Salaries.baseColToYm.get(startColIdx) || null,
    message: "Salary amount override saved.",
  };
}

export async function saveDividendsDataDirect({
  clientSheetId,
  clientName,
  sheetRow = 118,
  outgoingItemUuid = null,
  deliveryPct,
  monthlyAmounts,
  description,
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "inputs")) return { handled: false };

  const cleanUuid = String(outgoingItemUuid || "").trim();
  if (cleanUuid && !UUID_REGEX.test(cleanUuid)) {
    const err = new Error("Invalid item identifier.");
    err.statusCode = 400;
    throw err;
  }

  const supabase = getSupabaseAdmin();
  const [ymLookups, directResp] = await Promise.all([
    loadClientYmLookups_(sbCtx, supabase),
    cleanUuid
      ? supabase.from("pulse_outgoing_items").select("*").eq("client_id", sbCtx.clientId).eq("id", cleanUuid).maybeSingle()
      : Promise.resolve({ data: null, error: null }),
  ]);
  if (directResp.error) throw new Error(`Failed loading dividend item ${cleanUuid}: ${directResp.error.message}`);
  if (cleanUuid && !directResp.data) {
    const err = new Error("This item was modified or removed in another session. Please refresh and try again.");
    err.statusCode = 409;
    throw err;
  }
  if (cleanUuid && directResp.data?.section && directResp.data.section !== "dividend") {
    const err = new Error("This item moved sections in another session. Please refresh and try again.");
    err.statusCode = 409;
    throw err;
  }

  const rowNum = parseInt(directResp.data?.sheet_row_num ?? sheetRow, 10);
  if (rowNum !== 118 && rowNum !== 119) {
    throw new Error("Invalid dividends row: must be 118 or 119.");
  }

  let existing = directResp.data || null;
  if (!existing) {
    const { data, error: fetchErr } = await supabase
      .from("pulse_outgoing_items")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("sheet_row_num", rowNum)
      .maybeSingle();
    if (fetchErr) throw new Error(`Failed loading dividend row ${rowNum}: ${fetchErr.message}`);
    existing = data;
  }

  const rawScalars = existing?.raw_scalars && typeof existing.raw_scalars === "object" ? { ...existing.raw_scalars } : {};
  const monthlyMap = existing?.monthly_amounts && typeof existing.monthly_amounts === "object" ? { ...existing.monthly_amounts } : {};
  const customFormulas = existing?.custom_formulas && typeof existing.custom_formulas === "object" ? { ...existing.custom_formulas } : {};
  const r0 = rowNum - 1;

  if (deliveryPct !== undefined && deliveryPct !== null) {
    applyNormalizedCellWrite_(rawScalars, customFormulas, "4", "Outgoings", r0, 4, deliveryPct);
  }
  if (description !== undefined && description !== null) {
    applyNormalizedCellWrite_(rawScalars, customFormulas, "0", "Outgoings", r0, 0, description);
  }
  if (monthlyAmounts && typeof monthlyAmounts === "object") {
    for (const [colOrYm, val] of Object.entries(monthlyAmounts)) {
      if (val === undefined) continue;
      const colIdx = resolveMonthlyColIdx_(colOrYm, ymLookups.Outgoings.ymToCol);
      if (Number.isNaN(colIdx) || !OUTGOINGS_MONTHLY_COL_SET.has(colIdx)) continue;
      applyNormalizedCellWrite_(monthlyMap, customFormulas, String(colIdx), "Outgoings", r0, colIdx, val);
    }
  }

  const split = splitEntityFormulasAndNotes({
    entityType: "outgoing_item",
    record: { custom_formulas: customFormulas, cell_notes: existing?.cell_notes || {} },
    tabName: "Outgoings",
    colToYm: ymLookups.Outgoings.colToYm,
  });
  const nextName = String(rawScalars["0"] ?? existing?.name ?? "").trim();
  const payload = {
    client_id: sbCtx.clientId,
    client_name: sbCtx.clientName,
    section: "dividend",
    sort_order: existing?.sort_order ?? rowNum,
    sheet_row_num: rowNum,
    name: nextName,
    vat_applicable: existing?.vat_applicable || "No",
    invoice_timing: existing?.invoice_timing || "Curr",
    payment_timing: existing?.payment_timing || "Curr",
    delivery_pct: parseDeliveryFraction_(rawScalars["4"] ?? existing?.delivery_pct ?? 0, 0),
    is_hidden: nextName.toLowerCase() === "hide",
    is_system_row: false,
    monthly_amounts: monthlyMap,
    monthly_ym_amounts: convertColMapToYmMap(monthlyMap, ymLookups.Outgoings.colToYm),
    fy_totals: existing?.fy_totals || {},
    raw_scalars: rawScalars,
    custom_formulas: customFormulas,
    cell_notes: existing?.cell_notes || {},
    field_formulas: split.fieldFormulas,
    field_notes: split.fieldNotes,
  };

  let savedUuid = existing?.id || null;
  if (existing?.id) {
    const { error } = await supabase.from("pulse_outgoing_items").update(payload).eq("id", existing.id);
    if (error) throw new Error(`Failed updating dividend row: ${error.message}`);
  } else {
    const { data: inserted, error } = await supabase.from("pulse_outgoing_items").insert(payload).select("id").single();
    if (error) throw new Error(`Failed inserting dividend row: ${error.message}`);
    savedUuid = inserted?.id || null;
  }

  const projRes = await commitDirectRelationalProjectionToEngine_(sbCtx, ["Outgoings"]);
  const outgoingItemUuidsByRow = { [rowNum]: savedUuid };
  for (const item of projRes?.inputsBundle?.outgoingItems || []) {
    const rn = Number(item?.sheet_row_num);
    if ((rn === 118 || rn === 119) && item?.id) {
      outgoingItemUuidsByRow[rn] = item.id;
    }
  }
  return {
    handled: true,
    success: true,
    outgoingItemUuid: savedUuid,
    outgoingItemUuidsByRow,
    outgoingsGrid: projRes?.grids?.Outgoings || null,
    message: "Dividends updated successfully.",
  };
}

// ============================================================================
// OUTGOINGS / EXPENSES / CONTRACTORS / MAKING UP COS DIRECT WRITERS
// ============================================================================

export async function saveExpenseMetadataDirect({
  clientName,
  clientSheetId,
  sheetRow,
  outgoingItemUuid = null,
  category,
  vat,
  deliveryPct,
  _skipProjection = false,
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "inputs")) return { handled: false };

  const anchor = await resolveAuthoritativeInputAnchor({
    spreadsheetId: clientSheetId,
    clientName: sbCtx.clientName,
    entityType: "outgoing_item",
    entityUuid: outgoingItemUuid,
    expectedSection: "expense",
    fallbackRowNum: sheetRow,
  });
  const rowNum = parseInt(anchor.rowNum ?? sheetRow, 10);
  if (Number.isNaN(rowNum) || rowNum < 126 || rowNum > 224) {
    throw new Error("Invalid or system-managed expense entry.");
  }

  const cleanCategory = sanitizeFormulaInput(category || "");
  const cleanVat = vat === "Yes" || vat === true ? "Yes" : "No";
  const pctNum = parseFloat(String(deliveryPct ?? "").replace(/%/g, "").trim());
  const cleanDelPct = Number.isFinite(pctNum) ? `${Math.max(0, Math.min(100, pctNum))}%` : "0%";

  const supabase = getSupabaseAdmin();
  const [ymLookups, directResp] = await Promise.all([
    loadClientYmLookups_(sbCtx, supabase),
    anchor?.resolved && anchor.entityUuid && UUID_REGEX.test(anchor.entityUuid)
      ? supabase.from("pulse_outgoing_items").select("*").eq("client_id", sbCtx.clientId).eq("id", anchor.entityUuid).maybeSingle()
      : Promise.resolve({ data: null, error: null }),
  ]);
  if (directResp.error) throw new Error(`Failed loading expense item ${anchor.entityUuid}: ${directResp.error.message}`);
  let existing = directResp.data || null;
  if (!existing) {
    const { data, error: fetchErr } = await supabase
      .from("pulse_outgoing_items")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("sheet_row_num", rowNum)
      .maybeSingle();
    if (fetchErr) throw new Error(`Failed loading expense row ${rowNum}: ${fetchErr.message}`);
    existing = data;
  }

  const rawScalars = existing?.raw_scalars && typeof existing.raw_scalars === "object" ? { ...existing.raw_scalars } : {};
  const customFormulas = existing?.custom_formulas && typeof existing.custom_formulas === "object" ? { ...existing.custom_formulas } : {};
  const r0 = rowNum - 1;

  applyNormalizedCellWrite_(rawScalars, customFormulas, "0", "Outgoings", r0, 0, cleanCategory);
  applyNormalizedCellWrite_(rawScalars, customFormulas, "1", "Outgoings", r0, 1, cleanVat);
  applyNormalizedCellWrite_(rawScalars, customFormulas, "4", "Outgoings", r0, 4, cleanDelPct);

  const split = splitEntityFormulasAndNotes({
    entityType: "outgoing_item",
    record: { custom_formulas: customFormulas, cell_notes: existing?.cell_notes || {} },
    tabName: "Outgoings",
    colToYm: ymLookups.Outgoings.colToYm,
  });

  const payload = {
    client_id: sbCtx.clientId,
    client_name: sbCtx.clientName,
    section: "expense",
    sort_order: existing?.sort_order ?? rowNum,
    sheet_row_num: rowNum,
    name: String(rawScalars["0"] ?? cleanCategory).trim(),
    vat_applicable: cleanVat,
    invoice_timing: existing?.invoice_timing || "Curr",
    payment_timing: existing?.payment_timing || "Curr",
    delivery_pct: parseDeliveryFraction_(rawScalars["4"] ?? cleanDelPct, 0),
    is_hidden: String(rawScalars["0"] ?? cleanCategory).trim().toLowerCase() === "hide",
    is_system_row: false,
    monthly_amounts: existing?.monthly_amounts || {},
    monthly_ym_amounts: existing?.monthly_ym_amounts || convertColMapToYmMap(existing?.monthly_amounts || {}, ymLookups.Outgoings.colToYm),
    fy_totals: existing?.fy_totals || {},
    raw_scalars: rawScalars,
    custom_formulas: customFormulas,
    cell_notes: existing?.cell_notes || {},
    field_formulas: split.fieldFormulas,
    field_notes: split.fieldNotes,
  };

  let savedUuid = existing?.id || null;
  if (existing?.id) {
    const { error } = await supabase.from("pulse_outgoing_items").update(payload).eq("id", existing.id);
    if (error) throw new Error(`Failed updating expense row: ${error.message}`);
  } else {
    const { data: inserted, error } = await supabase.from("pulse_outgoing_items").insert(payload).select("id").single();
    if (error) throw new Error(`Failed inserting expense row: ${error.message}`);
    savedUuid = inserted?.id || null;
  }

  if (!_skipProjection) {
    await commitDirectRelationalProjectionToEngine_(sbCtx, ["Outgoings"]);
  }
  return { handled: true, success: true, sheetRow: rowNum, outgoingItemUuid: savedUuid, cleanCategory, cleanVat, cleanDelPct };
}

export async function createOutgoingExpenseCategoryDirect({
  clientName,
  clientSheetId,
  category,
  vat = "No",
  deliveryPct = "0%",
  monthlyAmounts = {},
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "inputs")) return { handled: false };

  const cleanCategory = sanitizeFormulaInput(String(category || "").trim());
  if (!cleanCategory) throw new Error("Expense category name is required.");

  const supabase = getSupabaseAdmin();
  const { data: rows126, error: qErr } = await supabase
    .from("pulse_outgoing_items")
    .select("id, sheet_row_num, name, is_system_row")
    .eq("client_id", sbCtx.clientId)
    .gte("sheet_row_num", 126)
    .lte("sheet_row_num", 224)
    .order("sheet_row_num", { ascending: true });
  if (qErr) throw new Error(`Failed scanning Outgoings expense rows: ${qErr.message}`);

  const rowMap = new Map((rows126 || []).map((r) => [Number(r.sheet_row_num), r]));
  let targetRow = null;
  for (let cand = 126; cand <= 224; cand++) {
    const ex = rowMap.get(cand);
    if (!ex) {
      targetRow = cand;
      break;
    }
    if (!ex.is_system_row && String(ex.name || "").trim() === "") {
      targetRow = cand;
      break;
    }
  }
  if (!targetRow || targetRow > 224) {
    throw Object.assign(new Error("All editable expense slots are currently full."), { statusCode: 400 });
  }

  const hasMonthly = Boolean(monthlyAmounts && Object.keys(monthlyAmounts).length > 0);
  const metaRes = await saveExpenseMetadataDirect({
    clientName: sbCtx.clientName,
    clientSheetId,
    sheetRow: targetRow,
    category: cleanCategory,
    vat,
    deliveryPct,
    _skipProjection: hasMonthly,
  });
  if (!metaRes?.handled) return { handled: false };

  if (hasMonthly) {
    await saveExpenseAmountDirect({
      clientName: sbCtx.clientName,
      clientSheetId,
      sheetRow: targetRow,
      outgoingItemUuid: metaRes.outgoingItemUuid || null,
      monthlyAmounts,
    });
  }

  return {
    handled: true,
    success: true,
    sheetRow: targetRow,
    outgoingItemUuid: metaRes.outgoingItemUuid || null,
    category: cleanCategory,
  };
}

export async function toggleExpenseDeliveryDirect({
  clientName,
  clientSheetId,
  sheetRow,
  outgoingItemUuid = null,
  targetDelivery,
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "inputs")) return { handled: false };

  const anchor = await resolveAuthoritativeInputAnchor({
    spreadsheetId: clientSheetId,
    clientName: sbCtx.clientName,
    entityType: "outgoing_item",
    entityUuid: outgoingItemUuid,
    expectedSection: "expense",
    fallbackRowNum: sheetRow,
  });
  const rowNum = parseInt(anchor.rowNum ?? sheetRow, 10);
  if (Number.isNaN(rowNum) || rowNum < 126 || rowNum > 224) {
    throw new Error("Invalid or system-managed expense entry.");
  }

  const isDel = targetDelivery === true || targetDelivery === "100%" || targetDelivery === "delivery";
  const newDelPct = isDel ? "100%" : "0%";

  const supabase = getSupabaseAdmin();
  const [ymLookups, directResp] = await Promise.all([
    loadClientYmLookups_(sbCtx, supabase),
    anchor?.resolved && anchor.entityUuid && UUID_REGEX.test(anchor.entityUuid)
      ? supabase.from("pulse_outgoing_items").select("*").eq("client_id", sbCtx.clientId).eq("id", anchor.entityUuid).maybeSingle()
      : Promise.resolve({ data: null, error: null }),
  ]);
  if (directResp.error) throw new Error(`Failed loading expense item ${anchor.entityUuid}: ${directResp.error.message}`);
  let existing = directResp.data || null;
  if (!existing) {
    const { data, error: fetchErr } = await supabase
      .from("pulse_outgoing_items")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("sheet_row_num", rowNum)
      .maybeSingle();
    if (fetchErr) throw new Error(`Failed loading expense row ${rowNum}: ${fetchErr.message}`);
    existing = data;
  }
  if (!existing?.id) return { handled: false };

  const rawScalars = existing.raw_scalars && typeof existing.raw_scalars === "object" ? { ...existing.raw_scalars } : {};
  const customFormulas = existing.custom_formulas && typeof existing.custom_formulas === "object" ? { ...existing.custom_formulas } : {};
  applyNormalizedCellWrite_(rawScalars, customFormulas, "4", "Outgoings", rowNum - 1, 4, newDelPct);

  const split = splitEntityFormulasAndNotes({
    entityType: "outgoing_item",
    record: { custom_formulas: customFormulas, cell_notes: existing.cell_notes || {} },
    tabName: "Outgoings",
    colToYm: ymLookups.Outgoings.colToYm,
  });

  const { error } = await supabase
    .from("pulse_outgoing_items")
    .update({
      delivery_pct: isDel ? 1 : 0,
      raw_scalars: rawScalars,
      custom_formulas: customFormulas,
      field_formulas: split.fieldFormulas,
      field_notes: split.fieldNotes,
    })
    .eq("id", existing.id);
  if (error) throw new Error(`Failed updating expense delivery %: ${error.message}`);

  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Outgoings"]);
  return { handled: true, success: true, sheetRow: rowNum, outgoingItemUuid: existing.id, deliveryPct: newDelPct };
}

export async function saveExpenseAmountDirect({
  clientName,
  clientSheetId,
  sheetRow,
  outgoingItemUuid = null,
  monthlyAmounts,
  cellNotes,
  reconciledColLetters = new Set(),
  reconciledMonths = new Set(),
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "inputs")) return { handled: false };

  const anchor = await resolveAuthoritativeInputAnchor({
    spreadsheetId: clientSheetId,
    clientName: sbCtx.clientName,
    entityType: "outgoing_item",
    entityUuid: outgoingItemUuid,
    expectedSection: "expense",
    fallbackRowNum: sheetRow,
  });
  const rowNum = parseInt(anchor.rowNum ?? sheetRow, 10);
  if (Number.isNaN(rowNum) || rowNum < 126 || rowNum > 224) {
    throw new Error("Invalid or system-managed expense entry.");
  }

  let updatedCount = 0;
  let notesCount = 0;

  const supabase = getSupabaseAdmin();
  const [ymLookups, directResp] = await Promise.all([
    loadClientYmLookups_(sbCtx, supabase),
    anchor?.resolved && anchor.entityUuid && UUID_REGEX.test(anchor.entityUuid)
      ? supabase.from("pulse_outgoing_items").select("*").eq("client_id", sbCtx.clientId).eq("id", anchor.entityUuid).maybeSingle()
      : Promise.resolve({ data: null, error: null }),
  ]);
  if (directResp.error) throw new Error(`Failed loading expense item ${anchor.entityUuid}: ${directResp.error.message}`);

  const checkReconciledKey = (colOrYm) => {
    const clean = String(colOrYm || "").trim();
    if (!clean) return;
    if (/^\d{4}-\d{2}$/.test(clean) && reconciledMonths instanceof Set && reconciledMonths.has(clean)) {
      throw new Error("Cannot modify expenses for a reconciled month.");
    }
    const cleanLetter = clean.toUpperCase();
    if (/^[A-Z]{1,2}$/.test(cleanLetter) && reconciledColLetters instanceof Set && reconciledColLetters.has(cleanLetter)) {
      throw new Error("Cannot modify expenses for a reconciled month.");
    }
    const colIdx = resolveMonthlyColIdx_(clean, ymLookups.Outgoings.ymToCol);
    if (!Number.isNaN(colIdx)) {
      const letter = colIdxToLetter_(colIdx);
      const ym = ymLookups.Outgoings.colToYm.get(colIdx);
      if (
        (reconciledColLetters instanceof Set && reconciledColLetters.has(letter)) ||
        (ym && reconciledMonths instanceof Set && reconciledMonths.has(ym))
      ) {
        throw new Error("Cannot modify expenses for a reconciled month.");
      }
    }
  };

  if (monthlyAmounts && typeof monthlyAmounts === "object") {
    for (const k of Object.keys(monthlyAmounts)) checkReconciledKey(k);
  }
  if (cellNotes && typeof cellNotes === "object") {
    for (const k of Object.keys(cellNotes)) checkReconciledKey(k);
  }

  let existing = directResp.data || null;
  if (!existing) {
    const { data, error: fetchErr } = await supabase
      .from("pulse_outgoing_items")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("sheet_row_num", rowNum)
      .maybeSingle();
    if (fetchErr) throw new Error(`Failed loading expense row ${rowNum}: ${fetchErr.message}`);
    existing = data;
  }
  if (!existing?.id) return { handled: false };

  const monthlyMap = existing.monthly_amounts && typeof existing.monthly_amounts === "object" ? { ...existing.monthly_amounts } : {};
  const customFormulas = existing.custom_formulas && typeof existing.custom_formulas === "object" ? { ...existing.custom_formulas } : {};
  const notesMap = existing.cell_notes && typeof existing.cell_notes === "object" ? { ...existing.cell_notes } : {};
  const r0 = rowNum - 1;

  if (monthlyAmounts && typeof monthlyAmounts === "object") {
    for (const [colOrYm, val] of Object.entries(monthlyAmounts)) {
      const colIdx = resolveMonthlyColIdx_(colOrYm, ymLookups.Outgoings.ymToCol);
      if (Number.isNaN(colIdx) || !OUTGOINGS_MONTHLY_COL_SET.has(colIdx)) continue;
      const cleanVal = sanitizeFormulaInput(String(val ?? "").trim());
      applyNormalizedCellWrite_(monthlyMap, customFormulas, String(colIdx), "Outgoings", r0, colIdx, cleanVal);
      updatedCount++;
    }
  }

  if (cellNotes && typeof cellNotes === "object") {
    for (const [colOrYm, noteVal] of Object.entries(cellNotes)) {
      const colIdx = resolveMonthlyColIdx_(colOrYm, ymLookups.Outgoings.ymToCol);
      if (Number.isNaN(colIdx) || !OUTGOINGS_MONTHLY_COL_SET.has(colIdx)) continue;
      const cleanNote = String(noteVal ?? "");
      if (cleanNote) notesMap[String(colIdx)] = cleanNote;
      else delete notesMap[String(colIdx)];
      notesCount++;
    }
  }

  if (updatedCount === 0 && notesCount === 0) {
    return { handled: true, success: true, outgoingItemUuid: existing.id, updated: 0 };
  }

  const split = splitEntityFormulasAndNotes({
    entityType: "outgoing_item",
    record: { custom_formulas: customFormulas, cell_notes: notesMap },
    tabName: "Outgoings",
    colToYm: ymLookups.Outgoings.colToYm,
  });

  const { error } = await supabase
    .from("pulse_outgoing_items")
    .update({
      monthly_amounts: monthlyMap,
      monthly_ym_amounts: convertColMapToYmMap(monthlyMap, ymLookups.Outgoings.colToYm),
      custom_formulas: customFormulas,
      cell_notes: notesMap,
      field_formulas: split.fieldFormulas,
      field_notes: split.fieldNotes,
    })
    .eq("id", existing.id);
  if (error) throw new Error(`Failed updating expense amounts: ${error.message}`);

  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Outgoings"], {
    notesChangedTabs: notesCount > 0 ? ["Outgoings"] : [],
  });
  return { handled: true, success: true, sheetRow: rowNum, outgoingItemUuid: existing.id, updated: updatedCount };
}

export async function saveExpenseBatchDirect({
  clientName,
  clientSheetId,
  updates = [],
  cellNotes = [],
  reconciledColLetters = new Set(),
  reconciledMonths = new Set(),
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "inputs")) return { handled: false };

  const supabase = getSupabaseAdmin();
  const ymLookups = await loadClientYmLookups_(sbCtx, supabase);

  // Batch-verify all supplied outgoingItemUuid anchors in one query instead of per-cell roundtrips
  const rawUuids = new Set();
  for (const up of updates || []) {
    const u = String(up?.outgoingItemUuid || "").trim();
    if (u) rawUuids.add(u);
  }
  for (const cn of cellNotes || []) {
    const u = String(cn?.outgoingItemUuid || "").trim();
    if (u) rawUuids.add(u);
  }
  const anchorByUuid = new Map();
  if (rawUuids.size > 0) {
    const uniqueUuids = [...rawUuids];
    for (const u of uniqueUuids) {
      if (!UUID_REGEX.test(u)) {
        const err = new Error("Invalid item identifier.");
        err.statusCode = 400;
        throw err;
      }
    }
    const { data: anchorRows, error: anchorErr } = await supabase
      .from("pulse_outgoing_items")
      .select("id, client_id, section, sheet_row_num")
      .eq("client_id", sbCtx.clientId)
      .in("id", uniqueUuids);
    if (anchorErr) {
      throw new Error(`Failed verifying outgoing_item identity: ${anchorErr.message}`);
    }
    for (const rec of anchorRows || []) {
      if (rec.section && rec.section !== "expense") {
        const err = new Error("This item moved sections in another session. Please refresh and try again.");
        err.statusCode = 409;
        throw err;
      }
      anchorByUuid.set(rec.id, Number(rec.sheet_row_num));
    }
    if (anchorByUuid.size !== uniqueUuids.length) {
      const err = new Error("This item was modified or removed in another session. Please refresh and try again.");
      err.statusCode = 409;
      throw err;
    }
  }

  const dedupedValues = new Map();
  for (const up of updates || []) {
    let rowNum = parseInt(up?.sheetRow, 10);
    const cleanUuid = String(up?.outgoingItemUuid || "").trim();
    if (cleanUuid && anchorByUuid.has(cleanUuid)) {
      rowNum = anchorByUuid.get(cleanUuid);
    }
    if (Number.isNaN(rowNum) || rowNum < 126 || rowNum > 224) continue;
    const colKey = up?.monthKey || up?.isoMonth || up?.colLetter;
    const colIdx = resolveMonthlyColIdx_(colKey, ymLookups.Outgoings.ymToCol);
    if (Number.isNaN(colIdx) || !OUTGOINGS_MONTHLY_COL_SET.has(colIdx)) continue;
    const cleanLetter = colIdxToLetter_(colIdx);
    const resolvedYm = ymLookups.Outgoings.colToYm.get(colIdx);
    if (
      (reconciledColLetters instanceof Set && reconciledColLetters.has(cleanLetter)) ||
      (resolvedYm && reconciledMonths instanceof Set && reconciledMonths.has(resolvedYm))
    ) {
      throw new Error("Cannot modify expenses for a reconciled month.");
    }
    dedupedValues.set(`${rowNum}_${cleanLetter}`, {
      rowNum,
      colIdx,
      value: sanitizeFormulaInput(String(up?.value ?? "").trim()),
    });
  }

  const dedupedNotes = new Map();
  for (const cn of cellNotes || []) {
    let rowNum = parseInt(cn?.sheetRow, 10);
    const cleanUuid = String(cn?.outgoingItemUuid || "").trim();
    if (cleanUuid && anchorByUuid.has(cleanUuid)) {
      rowNum = anchorByUuid.get(cleanUuid);
    }
    if (Number.isNaN(rowNum) || rowNum < 126 || rowNum > 224) continue;
    const colKey = cn?.monthKey || cn?.isoMonth || cn?.colLetter;
    const colIdx = resolveMonthlyColIdx_(colKey, ymLookups.Outgoings.ymToCol);
    if (Number.isNaN(colIdx) || !OUTGOINGS_MONTHLY_COL_SET.has(colIdx)) continue;
    const cleanLetter = colIdxToLetter_(colIdx);
    const resolvedYm = ymLookups.Outgoings.colToYm.get(colIdx);
    if (
      (reconciledColLetters instanceof Set && reconciledColLetters.has(cleanLetter)) ||
      (resolvedYm && reconciledMonths instanceof Set && reconciledMonths.has(resolvedYm))
    ) {
      throw new Error("Cannot modify expenses for a reconciled month.");
    }
    dedupedNotes.set(`${rowNum}_${cleanLetter}`, {
      rowNum,
      colIdx,
      note: String(cn?.note ?? ""),
    });
  }

  const valueItems = [...dedupedValues.values()];
  const noteItems = [...dedupedNotes.values()];
  if (valueItems.length === 0 && noteItems.length === 0) {
    return { handled: true, success: true, savedValuesCount: 0, savedNotesCount: 0 };
  }

  const rowNumsNeeded = [...new Set([...valueItems.map((x) => x.rowNum), ...noteItems.map((x) => x.rowNum)])];
  const { data: existingRows, error: fetchErr } = await supabase
    .from("pulse_outgoing_items")
    .select("*")
    .eq("client_id", sbCtx.clientId)
    .in("sheet_row_num", rowNumsNeeded);
  if (fetchErr) throw new Error(`Failed loading expense batch rows: ${fetchErr.message}`);

  const byRow = new Map((existingRows || []).map((r) => [Number(r.sheet_row_num), r]));
  const touched = new Map();
  const getMutable = (rn) => {
    if (touched.has(rn)) return touched.get(rn);
    const ex = byRow.get(rn);
    if (!ex) return null;
    const state = {
      id: ex.id,
      monthly_amounts: ex.monthly_amounts && typeof ex.monthly_amounts === "object" ? { ...ex.monthly_amounts } : {},
      custom_formulas: ex.custom_formulas && typeof ex.custom_formulas === "object" ? { ...ex.custom_formulas } : {},
      cell_notes: ex.cell_notes && typeof ex.cell_notes === "object" ? { ...ex.cell_notes } : {},
    };
    touched.set(rn, state);
    return state;
  };

  for (const item of valueItems) {
    const st = getMutable(item.rowNum);
    if (!st) return { handled: false };
    applyNormalizedCellWrite_(
      st.monthly_amounts,
      st.custom_formulas,
      String(item.colIdx),
      "Outgoings",
      item.rowNum - 1,
      item.colIdx,
      item.value
    );
  }
  for (const item of noteItems) {
    const st = getMutable(item.rowNum);
    if (!st) return { handled: false };
    if (item.note) st.cell_notes[String(item.colIdx)] = item.note;
    else delete st.cell_notes[String(item.colIdx)];
  }

  const touchedList = [...touched.values()];
  for (let i = 0; i < touchedList.length; i += 10) {
    const chunk = touchedList.slice(i, i + 10);
    await Promise.all(
      chunk.map(async (st) => {
        const split = splitEntityFormulasAndNotes({
          entityType: "outgoing_item",
          record: { custom_formulas: st.custom_formulas, cell_notes: st.cell_notes },
          tabName: "Outgoings",
          colToYm: ymLookups.Outgoings.colToYm,
        });
        const { error } = await supabase
          .from("pulse_outgoing_items")
          .update({
            monthly_amounts: st.monthly_amounts,
            monthly_ym_amounts: convertColMapToYmMap(st.monthly_amounts, ymLookups.Outgoings.colToYm),
            custom_formulas: st.custom_formulas,
            cell_notes: st.cell_notes,
            field_formulas: split.fieldFormulas,
            field_notes: split.fieldNotes,
          })
          .eq("id", st.id);
        if (error) throw new Error(`Failed saving expense batch row: ${error.message}`);
      })
    );
  }

  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Outgoings"], {
    notesChangedTabs: noteItems.length > 0 ? ["Outgoings"] : [],
  });
  return {
    handled: true,
    success: true,
    savedValuesCount: valueItems.length,
    savedNotesCount: noteItems.length,
  };
}

export async function createOutgoingsVendorDirect({
  clientSheetId,
  clientName,
  vendorName,
  vatFlag,
  invTiming,
  payTiming,
  deliveryPct,
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "inputs")) return { handled: false };

  const cleanVendorName = String(vendorName || "").trim();
  if (!cleanVendorName) throw new Error("Contractor name cannot be blank");

  const pctNum = parseFloat(String(deliveryPct !== undefined && deliveryPct !== "" ? deliveryPct : "100").replace(/%/g, ""));
  const pctString = `${Number.isFinite(pctNum) ? Math.max(0, Math.min(100, pctNum)) : 100}%`;

  const supabase = getSupabaseAdmin();
  const { data: contractors, error: fetchErr } = await supabase
    .from("pulse_outgoing_items")
    .select("*")
    .eq("client_id", sbCtx.clientId)
    .gte("sheet_row_num", 13)
    .lte("sheet_row_num", 110);
  if (fetchErr) throw new Error(`Failed loading Outgoings contractors: ${fetchErr.message}`);

  for (const existing of contractors || []) {
    const exName = String(existing.name || "").trim();
    if (exName && exName.toLowerCase() === cleanVendorName.toLowerCase()) {
      return {
        handled: true,
        alreadyExisted: true,
        sheetRow: Number(existing.sheet_row_num),
        outgoingItemUuid: existing.id,
        vendor: {
          sheetRow: Number(existing.sheet_row_num),
          outgoingItemUuid: existing.id,
          name: exName,
          vatFlag: String(existing.vat_applicable || vatFlag || "Yes").trim(),
          invTiming: String(existing.invoice_timing || invTiming || "Next").trim(),
          payTiming: String(existing.payment_timing || payTiming || "Next").trim(),
          deliveryPct: String(existing.raw_scalars?.["4"] ?? pctString),
          cells: {},
        },
        tenantClient: sbCtx.clientName,
      };
    }
  }

  let newRow;
  try {
    const [allocated] = await allocateSheetRowsAtomic(sbCtx, "outgoings", 1, 13, 110);
    newRow = allocated;
  } catch {
    throw Object.assign(new Error("Contractors section is full (max row 110)"), { statusCode: 400 });
  }

  const rawScalars = {};
  const customFormulas = {};
  const r0 = newRow - 1;
  applyNormalizedCellWrite_(rawScalars, customFormulas, "0", "Outgoings", r0, 0, sanitizeFormulaInput(cleanVendorName));
  applyNormalizedCellWrite_(rawScalars, customFormulas, "1", "Outgoings", r0, 1, sanitizeFormulaInput(String(vatFlag || "Yes")));
  applyNormalizedCellWrite_(rawScalars, customFormulas, "2", "Outgoings", r0, 2, sanitizeFormulaInput(String(invTiming || "Next")));
  applyNormalizedCellWrite_(rawScalars, customFormulas, "3", "Outgoings", r0, 3, sanitizeFormulaInput(String(payTiming || "Next")));
  applyNormalizedCellWrite_(rawScalars, customFormulas, "4", "Outgoings", r0, 4, pctString);

  const payload = {
    client_id: sbCtx.clientId,
    client_name: sbCtx.clientName,
    section: "contractor",
    sort_order: newRow,
    sheet_row_num: newRow,
    name: cleanVendorName,
    vat_applicable: String(rawScalars["1"] ?? vatFlag ?? "Yes").trim() || "Yes",
    invoice_timing: String(rawScalars["2"] ?? invTiming ?? "Next").trim() || "Next",
    payment_timing: String(rawScalars["3"] ?? payTiming ?? "Next").trim() || "Next",
    delivery_pct: parseDeliveryFraction_(rawScalars["4"] ?? pctString, 1),
    is_hidden: cleanVendorName.toLowerCase() === "hide",
    is_system_row: false,
    monthly_amounts: {},
    monthly_ym_amounts: {},
    fy_totals: {},
    raw_scalars: rawScalars,
    custom_formulas: customFormulas,
    cell_notes: {},
    field_formulas: {},
    field_notes: {},
  };

  const { data: inserted, error: insErr } = await supabase.from("pulse_outgoing_items").insert(payload).select("id").single();
  if (insErr) throw new Error(`Failed inserting contractor: ${insErr.message}`);
  const savedUuid = inserted?.id || null;

  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Outgoings"]);
  return {
    handled: true,
    alreadyExisted: false,
    sheetRow: newRow,
    outgoingItemUuid: savedUuid,
    tenantClient: sbCtx.clientName,
    vendor: {
      sheetRow: newRow,
      outgoingItemUuid: savedUuid,
      name: cleanVendorName,
      vatFlag: vatFlag || "Yes",
      invTiming: invTiming || "Next",
      payTiming: payTiming || "Next",
      deliveryPct: pctString,
      cells: {},
    },
  };
}

export async function updateOutgoingsVendorDirect({
  clientSheetId,
  clientName,
  sheetRow,
  outgoingItemUuid = null,
  vendorName,
  vatFlag,
  invTiming,
  payTiming,
  deliveryPct,
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "inputs")) return { handled: false };

  let rowNum = parseInt(sheetRow, 10);
  let resolvedUuid = outgoingItemUuid || null;
  if (outgoingItemUuid) {
    const anchor = await resolveAuthoritativeInputAnchor({
      spreadsheetId: clientSheetId,
      clientName: sbCtx.clientName,
      entityType: "outgoing_item",
      entityUuid: outgoingItemUuid,
      expectedSection: "contractor",
      fallbackRowNum: rowNum,
    });
    if (anchor.rowNum) rowNum = anchor.rowNum;
    if (anchor.entityUuid) resolvedUuid = anchor.entityUuid;
  }
  if (Number.isNaN(rowNum) || rowNum < 13 || rowNum > 110) {
    throw Object.assign(new Error("Invalid row for Outgoings contractor"), { statusCode: 400 });
  }

  const cleanVendorName = String(vendorName || "").trim();
  if (!cleanVendorName) {
    throw Object.assign(new Error("Contractor name cannot be blank"), { statusCode: 400 });
  }

  const pctNum = parseFloat(String(deliveryPct !== undefined && deliveryPct !== "" ? deliveryPct : "100").replace(/%/g, ""));
  const pctString = `${Number.isFinite(pctNum) ? Math.max(0, Math.min(100, pctNum)) : 100}%`;
  const cleanVat = String(vatFlag || "Yes").trim().toLowerCase().startsWith("n") ? "No" : "Yes";
  const cleanInvTiming = String(invTiming || "Next").trim().toLowerCase().startsWith("cur") ? "Curr" : "Next";
  const cleanPayTiming = String(payTiming || "Next").trim().toLowerCase().startsWith("cur") ? "Curr" : "Next";

  const supabase = getSupabaseAdmin();
  const [ymLookups, directResp] = await Promise.all([
    loadClientYmLookups_(sbCtx, supabase),
    resolvedUuid && UUID_REGEX.test(resolvedUuid)
      ? supabase.from("pulse_outgoing_items").select("*").eq("client_id", sbCtx.clientId).eq("id", resolvedUuid).maybeSingle()
      : Promise.resolve({ data: null, error: null }),
  ]);
  if (directResp.error) throw new Error(`Failed loading contractor ${resolvedUuid}: ${directResp.error.message}`);
  let existing = directResp.data || null;
  if (!existing) {
    const { data, error: fetchErr } = await supabase
      .from("pulse_outgoing_items")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("sheet_row_num", rowNum)
      .maybeSingle();
    if (fetchErr) throw new Error(`Failed loading contractor row ${rowNum}: ${fetchErr.message}`);
    existing = data;
  }

  const rawScalars = existing?.raw_scalars && typeof existing.raw_scalars === "object" ? { ...existing.raw_scalars } : {};
  const customFormulas = existing?.custom_formulas && typeof existing.custom_formulas === "object" ? { ...existing.custom_formulas } : {};
  const r0 = rowNum - 1;

  applyNormalizedCellWrite_(rawScalars, customFormulas, "0", "Outgoings", r0, 0, sanitizeFormulaInput(cleanVendorName));
  applyNormalizedCellWrite_(rawScalars, customFormulas, "1", "Outgoings", r0, 1, sanitizeFormulaInput(cleanVat));
  applyNormalizedCellWrite_(rawScalars, customFormulas, "2", "Outgoings", r0, 2, sanitizeFormulaInput(cleanInvTiming));
  applyNormalizedCellWrite_(rawScalars, customFormulas, "3", "Outgoings", r0, 3, sanitizeFormulaInput(cleanPayTiming));
  applyNormalizedCellWrite_(rawScalars, customFormulas, "4", "Outgoings", r0, 4, pctString);

  const split = splitEntityFormulasAndNotes({
    entityType: "outgoing_item",
    record: { custom_formulas: customFormulas, cell_notes: existing?.cell_notes || {} },
    tabName: "Outgoings",
    colToYm: ymLookups.Outgoings.colToYm,
  });

  const payload = {
    client_id: sbCtx.clientId,
    client_name: sbCtx.clientName,
    section: "contractor",
    sort_order: existing?.sort_order ?? rowNum,
    sheet_row_num: rowNum,
    name: cleanVendorName,
    vat_applicable: cleanVat,
    invoice_timing: cleanInvTiming,
    payment_timing: cleanPayTiming,
    delivery_pct: parseDeliveryFraction_(rawScalars["4"] ?? pctString, 1),
    is_hidden: cleanVendorName.toLowerCase() === "hide",
    is_system_row: false,
    monthly_amounts: existing?.monthly_amounts || {},
    monthly_ym_amounts: existing?.monthly_ym_amounts || convertColMapToYmMap(existing?.monthly_amounts || {}, ymLookups.Outgoings.colToYm),
    fy_totals: existing?.fy_totals || {},
    raw_scalars: rawScalars,
    custom_formulas: customFormulas,
    cell_notes: existing?.cell_notes || {},
    field_formulas: split.fieldFormulas,
    field_notes: split.fieldNotes,
  };

  let savedUuid = existing?.id || null;
  if (existing?.id) {
    const { error } = await supabase.from("pulse_outgoing_items").update(payload).eq("id", existing.id);
    if (error) throw new Error(`Failed updating contractor: ${error.message}`);
  } else {
    const { data: inserted, error } = await supabase.from("pulse_outgoing_items").insert(payload).select("id").single();
    if (error) throw new Error(`Failed inserting contractor: ${error.message}`);
    savedUuid = inserted?.id || null;
  }

  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Outgoings"]);
  return {
    handled: true,
    sheetRow: rowNum,
    outgoingItemUuid: savedUuid,
    tenantClient: sbCtx.clientName,
    vendor: {
      sheetRow: rowNum,
      outgoingItemUuid: savedUuid,
      name: cleanVendorName,
      vatFlag: cleanVat,
      invTiming: cleanInvTiming,
      payTiming: cleanPayTiming,
      deliveryPct: pctString,
    },
  };
}

export async function setMakingUpCosZeroDirect({
  clientSheetId,
  clientName,
  colLetter,
  monthKey = null,
  zero,
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "inputs")) return { handled: false };

  const supabase = getSupabaseAdmin();
  const ymLookups = await loadClientYmLookups_(sbCtx, supabase);
  const colIdx = resolveMonthlyColIdx_(monthKey || colLetter, ymLookups.Outgoings.ymToCol);
  if (Number.isNaN(colIdx) || !OUTGOINGS_MONTHLY_COL_SET.has(colIdx)) {
    throw Object.assign(new Error("Invalid Outgoings monthly column"), { statusCode: 400 });
  }
  const cleanColLetter = colIdxToLetter_(colIdx);

  const { data: existing, error: fetchErr } = await supabase
    .from("pulse_outgoing_items")
    .select("*")
    .eq("client_id", sbCtx.clientId)
    .eq("sheet_row_num", 112)
    .maybeSingle();
  if (fetchErr) throw new Error(`Failed loading Making up CoS row 112: ${fetchErr.message}`);

  const monthlyMap = existing?.monthly_amounts && typeof existing.monthly_amounts === "object" ? { ...existing.monthly_amounts } : {};
  const customFormulas = existing?.custom_formulas && typeof existing.custom_formulas === "object" ? { ...existing.custom_formulas } : {};
  const writeValue = zero ? "Zero" : "";
  applyNormalizedCellWrite_(monthlyMap, customFormulas, String(colIdx), "Outgoings", 111, colIdx, writeValue);

  const split = splitEntityFormulasAndNotes({
    entityType: "outgoing_item",
    record: { custom_formulas: customFormulas, cell_notes: existing?.cell_notes || {} },
    tabName: "Outgoings",
    colToYm: ymLookups.Outgoings.colToYm,
  });

  const payload = {
    client_id: sbCtx.clientId,
    client_name: sbCtx.clientName,
    section: "making_up_cos",
    sort_order: existing?.sort_order ?? 112,
    sheet_row_num: 112,
    name: existing?.name || String(existing?.raw_scalars?.["0"] || ""),
    vat_applicable: "No",
    invoice_timing: "Curr",
    payment_timing: "Curr",
    delivery_pct: 0,
    is_hidden: false,
    is_system_row: false,
    monthly_amounts: monthlyMap,
    monthly_ym_amounts: convertColMapToYmMap(monthlyMap, ymLookups.Outgoings.colToYm),
    fy_totals: existing?.fy_totals || {},
    raw_scalars: existing?.raw_scalars || {},
    custom_formulas: customFormulas,
    cell_notes: existing?.cell_notes || {},
    field_formulas: split.fieldFormulas,
    field_notes: split.fieldNotes,
  };

  if (existing?.id) {
    const { error } = await supabase.from("pulse_outgoing_items").update(payload).eq("id", existing.id);
    if (error) throw new Error(`Failed updating Making up CoS row 112: ${error.message}`);
  } else {
    const { error } = await supabase.from("pulse_outgoing_items").insert(payload);
    if (error) throw new Error(`Failed inserting Making up CoS row 112: ${error.message}`);
  }

  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Outgoings"]);

  // Read recalculated Row 111 directly from Outgoings blueprint
  let recalculatedAmount = 0;
  let recalculatedFormatted = "£0";
  try {
    const { data: bp } = await getLiveClientTabGrid_(sbCtx, "Outgoings");
    const raw111 = bp?.values_grid?.[110]?.[colIdx];
    recalculatedAmount = parseNumericOrDefault_(raw111, 0);
    recalculatedFormatted =
      formatCellForDisplay("client", "Outgoings", 110, colIdx, raw111) ||
      (recalculatedAmount ? `£${recalculatedAmount.toLocaleString("en-GB")}` : "£0");
  } catch { }

  return {
    handled: true,
    clientName: sbCtx.clientName,
    colLetter: cleanColLetter,
    monthKey: ymLookups.Outgoings.colToYm.get(colIdx) || monthKey || null,
    isZero: !!zero,
    overrideValue: writeValue,
    amount: recalculatedAmount,
    formatted: recalculatedFormatted,
  };
}

export async function setMakingUpCosTargetDirect({
  clientSheetId,
  clientName,
  targetPct,
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "inputs")) return { handled: false };

  const cleanNum = Math.min(100, Math.max(0, parseInt(String(targetPct).replace(/[^0-9]/g, ""), 10) || 0));
  const formattedPct = `${cleanNum}%`;

  const supabase = getSupabaseAdmin();
  const [ymLookups, { data: existing, error: fetchErr }] = await Promise.all([
    loadClientYmLookups_(sbCtx, supabase),
    supabase
      .from("pulse_outgoing_items")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("sheet_row_num", 112)
      .maybeSingle(),
  ]);
  if (fetchErr) throw new Error(`Failed loading Making up CoS row 112: ${fetchErr.message}`);

  const rawScalars = existing?.raw_scalars && typeof existing.raw_scalars === "object" ? { ...existing.raw_scalars } : {};
  const customFormulas = existing?.custom_formulas && typeof existing.custom_formulas === "object" ? { ...existing.custom_formulas } : {};
  applyNormalizedCellWrite_(rawScalars, customFormulas, "0", "Outgoings", 111, 0, formattedPct);

  const split = splitEntityFormulasAndNotes({
    entityType: "outgoing_item",
    record: { custom_formulas: customFormulas, cell_notes: existing?.cell_notes || {} },
    tabName: "Outgoings",
    colToYm: ymLookups.Outgoings.colToYm,
  });

  const payload = {
    client_id: sbCtx.clientId,
    client_name: sbCtx.clientName,
    section: "making_up_cos",
    sort_order: existing?.sort_order ?? 112,
    sheet_row_num: 112,
    name: formattedPct,
    vat_applicable: "No",
    invoice_timing: "Curr",
    payment_timing: "Curr",
    delivery_pct: 0,
    is_hidden: false,
    is_system_row: false,
    monthly_amounts: existing?.monthly_amounts || {},
    monthly_ym_amounts: existing?.monthly_ym_amounts || convertColMapToYmMap(existing?.monthly_amounts || {}, ymLookups.Outgoings.colToYm),
    fy_totals: existing?.fy_totals || {},
    raw_scalars: rawScalars,
    custom_formulas: customFormulas,
    cell_notes: existing?.cell_notes || {},
    field_formulas: split.fieldFormulas,
    field_notes: split.fieldNotes,
  };

  if (existing?.id) {
    const { error } = await supabase.from("pulse_outgoing_items").update(payload).eq("id", existing.id);
    if (error) throw new Error(`Failed updating Making up CoS target: ${error.message}`);
  } else {
    const { error } = await supabase.from("pulse_outgoing_items").insert(payload);
    if (error) throw new Error(`Failed inserting Making up CoS target: ${error.message}`);
  }

  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Outgoings"]);

  // Read recalculated rows 111 & 112 directly from Outgoings blueprint
  const { data: bp } = await getLiveClientTabGrid_(sbCtx, "Outgoings", { includeNotes: true });

  const vGrid = Array.isArray(bp?.values_grid) ? bp.values_grid : [];
  const notesGrid = bp?.notes_grid && typeof bp.notes_grid === "object" ? bp.notes_grid : {};
  const hdrRow = Array.isArray(vGrid[0]) ? vGrid[0] : [];
  const row111 = Array.isArray(vGrid[110]) ? vGrid[110] : [];
  const row112 = Array.isArray(vGrid[111]) ? vGrid[111] : [];

  const SHEET_EPOCH = Date.UTC(1899, 11, 30);
  const makingUpCosCells = {};
  for (let i = 6; i < hdrRow.length; i++) {
    const rawH = hdrRow[i];
    if (rawH === "" || rawH === null || rawH === undefined) continue;
    const hStr = String(rawH);
    if (hStr.toLowerCase().includes("total") || hStr.toLowerCase().includes("fy")) continue;
    let dateObj = null;
    if (typeof rawH === "number" && Number.isFinite(rawH) && rawH > 20000) {
      const d = new Date(SHEET_EPOCH + Math.round(rawH) * 86400000);
      if (!Number.isNaN(d.getTime()) && d.getUTCFullYear() > 2020) dateObj = d;
    } else if (parseMonthYearHeader_(hStr)) {
      const p = parseMonthYearHeader_(hStr);
      dateObj = new Date(Date.UTC(p.year, p.monthIdx, 1));
    }
    if (!dateObj) continue;
    const cLetter = colIdxToLetter_(i);
    const val111Num = parseNumericOrDefault_(row111[i], 0);
    const val111Str = val111Num ? `£${val111Num.toLocaleString("en-GB")}` : "£0";
    const raw112 = String(row112[i] ?? "").trim();
    makingUpCosCells[cLetter] = {
      amount: val111Num,
      formatted: val111Str,
      isZero: raw112.toUpperCase() === "ZERO",
      overrideValue: raw112,
      note: notesGrid[`110:${i}`] || "",
    };
  }

  return {
    handled: true,
    clientName: sbCtx.clientName,
    targetPct: formattedPct,
    makingUpCos: {
      name: String(row111[0] || "").trim() || "Making up Cos",
      pct: formattedPct,
      cells: makingUpCosCells,
    },
  };
}

// ============================================================================
// OUTGOINGS CONTRACTOR CELL & {APP ID:...} DIRECT SQL ENGINE
// ============================================================================

const OUTG_MONTH_LABELS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function formatOutgoingsHeaderLabel_(headerRow = [], colIdx, periodYm = "") {
  const ym = parseHeaderYearMonth_(headerRow?.[colIdx]) || periodYm;
  if (ym && /^\d{4}-\d{2}$/.test(ym)) {
    const [y, m] = ym.split("-");
    const mIdx = parseInt(m, 10) - 1;
    if (mIdx >= 0 && mIdx < 12) {
      return `${OUTG_MONTH_LABELS[mIdx]} ${y.slice(-2)}`;
    }
  }
  return String(formatCellForDisplay("client", "Outgoings", 0, colIdx, headerRow?.[colIdx]) || "").trim();
}

function parseOutgoingsNotePartsLocal_(note) {
  const str = String(note || "");
  if (!str) return { topNote: "", blocks: [] };
  const firstBlockIdx = str.indexOf("{App ID:");
  let topNote = "";
  let blockText = "";
  if (firstBlockIdx !== -1) {
    topNote = str.substring(0, firstBlockIdx).trim();
    blockText = str.substring(firstBlockIdx);
  } else if (str.includes("{") && str.includes("}")) {
    blockText = str;
  } else {
    topNote = str.trim();
  }
  const blocks = [];
  const blockRegex = /\{App ID:\s*([^}]+)\}\{Amt:\s*([^}]+)\}(?:\{Status:\s*([^}]*)\})?(?:\{Rec date:\s*([^}]*)\})?(?:\{Pay date:\s*([^}]*)\})?(?:\{Description:\s*([^}]*)\})?/g;
  let match;
  while ((match = blockRegex.exec(blockText)) !== null) {
    blocks.push({
      appId: match[1]?.trim() || "",
      amount: parseFloat(String(match[2] || "").replace(/[£$€,\s]/g, "")) || 0,
      status: match[3]?.trim() || "",
      recDate: match[4]?.trim() || "",
      payDate: match[5]?.trim() || "",
      description: match[6]?.trim() || "",
    });
  }
  return { topNote, blocks };
}

function cleanOutgNoteBlockField_(val) {
  return String(val == null ? "" : val).replace(/[{}\r\n]/g, " ").trim();
}

function formatOutgoingsNoteBlocksLocal_(topNote, blocks = [], { blankLineBeforeBlocks = false, normalizeDates = true } = {}) {
  const blockStr = (blocks || [])
    .map((b) => {
      const safeId = cleanOutgNoteBlockField_(b.appId);
      const safeAmt = Number.isFinite(Number(b.amount)) ? Number(b.amount) : cleanOutgNoteBlockField_(b.amount);
      const safeStatus = cleanOutgNoteBlockField_(b.status);
      const recRaw = b.recDate ? (normalizeDates ? toSheetDateFormat(b.recDate) || b.recDate : b.recDate) : "";
      const payRaw = b.payDate ? (normalizeDates ? toSheetDateFormat(b.payDate) || b.payDate : b.payDate) : "";
      const safeRec = cleanOutgNoteBlockField_(recRaw);
      const safePay = cleanOutgNoteBlockField_(payRaw);
      const safeDesc = cleanOutgNoteBlockField_(b.description);
      return `{App ID: ${safeId}}{Amt: ${safeAmt}}{Status:${safeStatus ? " " + safeStatus : ""}}{Rec date:${safeRec ? " " + safeRec : ""}}{Pay date:${safePay ? " " + safePay : ""}}{Description:${safeDesc ? " " + safeDesc : ""}}`;
    })
    .join("\n");
  if (topNote) {
    if (!blockStr) return topNote;
    return `${topNote}${blankLineBeforeBlocks ? "\n\n" : "\n"}${blockStr}`;
  }
  return blockStr;
}

async function syncOutgoingsContractorEntriesForCells_(supabase, sbCtx, ymLookups, cellPayloads = [], headerRow = []) {
  const validPayloads = (cellPayloads || []).filter(
    (p) => Number.isInteger(p.rowNum) && p.rowNum >= 13 && p.rowNum <= 111 && OUTGOINGS_MONTHLY_COL_SET.has(p.colIdx)
  );
  if (validPayloads.length === 0) return;

  // Collect real appIds in non-empty notes to resolve accounting_direct_cost_id FKs in one query
  const candidateAppIds = new Set();
  for (const p of validPayloads) {
    if (!p.noteStr || !p.noteStr.includes("{App ID:")) continue;
    const { blocks } = parseOutgoingsNotePartsLocal_(p.noteStr);
    for (const b of blocks) {
      if (b.appId && !isPlaceholderExpense(b.appId, b.description, b.status)) {
        candidateAppIds.add(String(b.appId).trim());
      }
    }
  }
  const accCostFkByExtId = new Map();
  if (candidateAppIds.size > 0) {
    const { data: accRows } = await supabase
      .from("accounting_direct_costs")
      .select("id, external_id")
      .eq("client_id", sbCtx.clientId)
      .in("external_id", [...candidateAppIds]);
    for (const r of accRows || []) {
      const k = String(r.external_id || "").trim().toLowerCase();
      if (k) accCostFkByExtId.set(k, r.id);
    }
  }

  for (const p of validPayloads) {
    const { error: delErr } = await supabase
      .from("pulse_contractor_entries")
      .delete()
      .eq("client_id", sbCtx.clientId)
      .eq("sheet_row_num", p.rowNum)
      .eq("sheet_col_idx", p.colIdx);
    if (delErr) throw new Error(`Failed clearing contractor entries row ${p.rowNum} col ${p.colIdx}: ${delErr.message}`);

    const cleanNote = String(p.noteStr || "");
    if (!cleanNote.trim()) continue;

    const valuesGrid = [];
    const formulasGrid = [];
    valuesGrid[0] = Array.isArray(headerRow) ? headerRow : [];
    valuesGrid[p.rowNum - 1] = [];
    valuesGrid[p.rowNum - 1][p.colIdx] = cleanNote;
    if (isFormulaStr_(p.customFormula)) {
      formulasGrid[p.rowNum - 1] = [];
      formulasGrid[p.rowNum - 1][p.colIdx] = p.customFormula;
    }

    const entries = parseOutgNotesTabToContractorEntries({
      clientId: sbCtx.clientId,
      clientName: sbCtx.clientName,
      valuesGrid,
      formulasGrid,
      outgoingItemByRow: new Map([[p.rowNum, { id: p.outgoingItemId || null }]]),
      accCostFkByExtId,
      colToYm: ymLookups?.Outgoings?.colToYm || null,
    });
    if (entries.length > 0) {
      const { error: insErr } = await supabase.from("pulse_contractor_entries").insert(entries);
      if (insErr) throw new Error(`Failed inserting contractor entries row ${p.rowNum} col ${p.colIdx}: ${insErr.message}`);
    }
  }
}

async function recomputeMakingUpCosNotesForCols_(supabase, sbCtx, ymLookups, touchedColIndices = []) {
  const uniqueCols = [...new Set((touchedColIndices || []).filter((c) => OUTGOINGS_MONTHLY_COL_SET.has(c)))];
  if (uniqueCols.length === 0) return { updatedCosCells: {}, cosNoteChanged: false };

  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Outgoings", "OutgNotes"], {
    notesChangedTabs: ["Outgoings"],
    deferBackgroundRecompute: true,
  });

  const [{ data: row111, error: rErr }, { data: bp }, { buildUpdatedCosNote_ }] = await Promise.all([
    supabase
      .from("pulse_outgoing_items")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("sheet_row_num", 111)
      .maybeSingle(),
    getLiveClientTabGrid_(sbCtx, "Outgoings"),
    import("./workspaces.js"),
  ]);
  if (rErr || !row111?.id) return { updatedCosCells: {}, cosNoteChanged: false };

  const headerRow = Array.isArray(bp?.values_grid?.[0]) ? bp.values_grid[0] : [];
  const row111Notes = row111.cell_notes && typeof row111.cell_notes === "object" ? { ...row111.cell_notes } : {};
  const cosInvTiming = row111.invoice_timing || "Curr";
  const cosPayTiming = row111.payment_timing || "Curr";
  const updatedCosCells = {};
  const cellPayloads = [];
  let cosNoteChanged = false;

  for (const colIdx of uniqueCols) {
    const colLetter = colIdxToLetter_(colIdx);
    const raw111Amt = bp?.values_grid?.[110]?.[colIdx] ?? row111.monthly_amounts?.[String(colIdx)] ?? 0;
    const cosVal = parseNumericOrDefault_(raw111Amt, 0);
    const existingCosNote = String(row111Notes[String(colIdx)] || "");
    const hCellStr = formatOutgoingsHeaderLabel_(headerRow, colIdx, ymLookups?.Outgoings?.colToYm?.get(colIdx) || "");

    updatedCosCells[colLetter] = {
      amount: cosVal,
      formatted: cosVal ? `£${cosVal.toLocaleString("en-GB")}` : "£0",
    };

    const newCosNote = buildUpdatedCosNote_(
      {
        effectiveValue: { numberValue: cosVal },
        formattedValue: String(cosVal),
        note: existingCosNote,
      },
      hCellStr,
      cosInvTiming,
      cosPayTiming,
      colLetter
    );

    if (newCosNote !== null && newCosNote !== existingCosNote) {
      cosNoteChanged = true;
      if (newCosNote) row111Notes[String(colIdx)] = newCosNote;
      else delete row111Notes[String(colIdx)];
      cellPayloads.push({
        outgoingItemId: row111.id,
        rowNum: 111,
        colIdx,
        noteStr: newCosNote,
        customFormula: row111.custom_formulas?.[String(colIdx)] || "",
      });
    }
  }

  if (cosNoteChanged) {
    const split111 = splitEntityFormulasAndNotes({
      entityType: "outgoing_item",
      record: { custom_formulas: row111.custom_formulas || {}, cell_notes: row111Notes },
      tabName: "Outgoings",
      colToYm: ymLookups?.Outgoings?.colToYm || null,
    });
    const { error: updErr } = await supabase
      .from("pulse_outgoing_items")
      .update({
        cell_notes: row111Notes,
        field_notes: split111.fieldNotes,
      })
      .eq("id", row111.id)
      .eq("client_id", sbCtx.clientId);
    if (updErr) throw new Error(`Failed updating Row 111 Making up CoS notes: ${updErr.message}`);

    await syncOutgoingsContractorEntriesForCells_(supabase, sbCtx, ymLookups, cellPayloads, headerRow);
  }

  return { updatedCosCells, cosNoteChanged };
}

export async function getOutgoingsCellDirect({
  clientSheetId,
  clientName,
  sheetRow = null,
  outgoingItemUuid = null,
  colLetter = "",
  periodYm = "",
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "inputs")) return { handled: false };

  const supabase = getSupabaseAdmin();
  const ymLookups = await loadClientYmLookups_(sbCtx, supabase);

  let rowNum = parseInt(sheetRow, 10);
  let resolvedUuid = outgoingItemUuid || null;
  if (outgoingItemUuid) {
    const anchor = await resolveAuthoritativeInputAnchor({
      spreadsheetId: clientSheetId,
      clientName: sbCtx.clientName,
      entityType: "outgoing_item",
      entityUuid: outgoingItemUuid,
      fallbackRowNum: Number.isNaN(rowNum) ? null : rowNum,
    });
    if (anchor?.rowNum) rowNum = anchor.rowNum;
    if (anchor?.entityUuid) resolvedUuid = anchor.entityUuid;
  }

  const colIdx = resolveMonthlyColIdx_(periodYm || colLetter, ymLookups.Outgoings.ymToCol);
  if (Number.isNaN(colIdx) || !OUTGOINGS_MONTHLY_COL_SET.has(colIdx) || Number.isNaN(rowNum) || rowNum < 13 || rowNum > 238) {
    return { handled: false };
  }
  const cleanColLetter = colIdxToLetter_(colIdx);

  const query = resolvedUuid && UUID_REGEX.test(resolvedUuid)
    ? supabase.from("pulse_outgoing_items").select("*").eq("client_id", sbCtx.clientId).eq("id", resolvedUuid).maybeSingle()
    : supabase.from("pulse_outgoing_items").select("*").eq("client_id", sbCtx.clientId).eq("sheet_row_num", rowNum).maybeSingle();
  const { data: item, error } = await query;
  if (error) throw new Error(`Failed reading Outgoings cell: ${error.message}`);

  const noteStr = String(item?.cell_notes?.[String(colIdx)] || "");
  const existingValue = parseNumericOrDefault_(item?.monthly_amounts?.[String(colIdx)], 0);
  const { topNote, blocks } = parseOutgoingsNotePartsLocal_(noteStr);

  return {
    handled: true,
    sheetRow: rowNum,
    outgoingItemUuid: item?.id || null,
    contractorName: item?.name || "",
    colIdx,
    colLetter: cleanColLetter,
    periodYm: ymLookups.Outgoings.colToYm.get(colIdx) || periodYm || "",
    noteStr,
    existingValue,
    topNote,
    blocks,
    item,
  };
}

export async function checkOutgoingsCellDirect({
  clientSheetId,
  clientName,
  categoryName,
  expenseMonth,
  expenseDate,
  amount = 0,
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "inputs")) return { handled: false };

  const ym = parseYearMonth(expenseMonth || expenseDate);
  if (!ym) {
    return {
      handled: true,
      success: false,
      error: `Could not parse expense month: "${expenseMonth || expenseDate}"`,
    };
  }
  const ymKey = `${ym.year}-${String(ym.month).padStart(2, "0")}`;
  const supabase = getSupabaseAdmin();
  const ymLookups = await loadClientYmLookups_(sbCtx, supabase);
  const colIdx = ymLookups.Outgoings.ymToCol.get(ymKey);
  if (colIdx === undefined || !OUTGOINGS_MONTHLY_COL_SET.has(colIdx)) {
    return {
      handled: true,
      success: true,
      found: false,
      error: `Month column not found for ${ymKey}`,
    };
  }
  const colLetter = colIdxToLetter_(colIdx);

  const { data: rows13, error } = await supabase
    .from("pulse_outgoing_items")
    .select("*")
    .eq("client_id", sbCtx.clientId)
    .gte("sheet_row_num", 13)
    .lte("sheet_row_num", 110)
    .order("sheet_row_num", { ascending: true });
  if (error) throw new Error(`Failed scanning Outgoings contractors: ${error.message}`);

  const categoryLower = String(categoryName || "").toLowerCase().trim();
  const matched = (rows13 || []).find((r) => String(r.name || "").toLowerCase().trim() === categoryLower);
  if (!matched) {
    return { handled: true, success: true, found: false, isNewVendor: true };
  }

  const sheetRow = Number(matched.sheet_row_num);
  const existingValue = parseNumericOrDefault_(matched.monthly_amounts?.[String(colIdx)], 0);
  const existingNote = String(matched.cell_notes?.[String(colIdx)] || "");
  const { topNote, blocks } = parseOutgoingsNotePartsLocal_(existingNote);
  const placeholderBlocks = blocks.filter((b) => isPlaceholderExpense(b.appId, b.description, b.status));
  const totalManual = placeholderBlocks.reduce((sum, b) => sum + (parseFloat(b.amount) || 0), 0);
  const expenseAmt = parseFloat(amount) || 0;
  const canUseUp = totalManual > 0 && expenseAmt <= totalManual + 0.001;
  const monthDateObj = new Date(ym.year, ym.month - 1, 1);
  const monthLabel = monthDateObj.toLocaleString("en-GB", { month: "short", year: "2-digit" });

  return {
    handled: true,
    success: true,
    found: true,
    sheetRow,
    outgoingItemUuid: matched.id,
    colLetter,
    periodYm: ymKey,
    monthLabel,
    existingValue,
    topNote,
    allBlocks: blocks,
    placeholderBlocks,
    totalManual,
    canUseUp,
  };
}

export async function updateOutgoingNoteDirect({
  clientSheetId,
  clientName,
  contractorName = "",
  sheetRow = null,
  outgoingItemUuid = null,
  colLetter = "",
  periodYm = "",
  blocks,
  topNote,
  isAdmin = false,
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "inputs")) return { handled: false };

  const supabase = getSupabaseAdmin();
  const ymLookups = await loadClientYmLookups_(sbCtx, supabase);
  let rowNum = parseInt(sheetRow, 10);
  let resolvedUuid = outgoingItemUuid || null;
  if (outgoingItemUuid) {
    const anchor = await resolveAuthoritativeInputAnchor({
      spreadsheetId: clientSheetId,
      clientName: sbCtx.clientName,
      entityType: "outgoing_item",
      entityUuid: outgoingItemUuid,
      fallbackRowNum: Number.isNaN(rowNum) ? null : rowNum,
    });
    if (anchor?.rowNum) rowNum = anchor.rowNum;
    if (anchor?.entityUuid) resolvedUuid = anchor.entityUuid;
  }

  const colIdx = resolveMonthlyColIdx_(periodYm || colLetter, ymLookups.Outgoings.ymToCol);
  if (Number.isNaN(colIdx) || !OUTGOINGS_MONTHLY_COL_SET.has(colIdx) || Number.isNaN(rowNum) || rowNum < 13 || rowNum > 238) {
    return { handled: false };
  }
  const cleanColLetter = colIdxToLetter_(colIdx);
  const resolvedPeriodYm = ymLookups.Outgoings.colToYm.get(colIdx) || "";

  const [{ data: existing, error: fetchErr }, { data: bp }, { computeOutgoingsDefaultDates_ }] = await Promise.all([
    resolvedUuid && UUID_REGEX.test(resolvedUuid)
      ? supabase.from("pulse_outgoing_items").select("*").eq("client_id", sbCtx.clientId).eq("id", resolvedUuid).maybeSingle()
      : supabase.from("pulse_outgoing_items").select("*").eq("client_id", sbCtx.clientId).eq("sheet_row_num", rowNum).maybeSingle(),
    getLiveClientTabGrid_(sbCtx, "Outgoings"),
    import("./workspaces.js"),
  ]);
  if (fetchErr) throw new Error(`Failed loading Outgoings row ${rowNum}: ${fetchErr.message}`);
  if (!existing?.id) return { handled: false };

  const headerRow = Array.isArray(bp?.values_grid?.[0]) ? bp.values_grid[0] : [];
  const existingNote = String(existing.cell_notes?.[String(colIdx)] || "");
  let finalTopNote = typeof topNote === "string" ? topNote.trim() : "";
  if (topNote === undefined) {
    finalTopNote = parseOutgoingsNotePartsLocal_(existingNote).topNote;
  }

  let resolvedBlocks = Array.isArray(blocks) ? blocks : [];
  const hasBlankPlaceholderDates = resolvedBlocks.some((b) => {
    const idUpper = String(b?.appId || "").toUpperCase();
    const isPl = idUpper.includes("PLACE-EXP") || idUpper.includes("MANUAL-EXP") || idUpper.includes("MANUAL-ENTRY") || idUpper.includes("UNRECON-GAP");
    return isPl && (!b.recDate || !b.payDate);
  });
  if (hasBlankPlaceholderDates) {
    const hStr = formatOutgoingsHeaderLabel_(headerRow, colIdx, resolvedPeriodYm);
    const est = computeOutgoingsDefaultDates_(hStr, existing.invoice_timing || "Curr", existing.payment_timing || "Curr");
    if (est.rec || est.pay) {
      resolvedBlocks = resolvedBlocks.map((b) => {
        const idUpper = String(b?.appId || "").toUpperCase();
        const isPl = idUpper.includes("PLACE-EXP") || idUpper.includes("MANUAL-EXP") || idUpper.includes("MANUAL-ENTRY") || idUpper.includes("UNRECON-GAP");
        if (!isPl) return b;
        return { ...b, recDate: b.recDate || est.rec, payDate: b.payDate || est.pay };
      });
    }
  }

  const noteStr = formatOutgoingsNoteBlocksLocal_(finalTopNote, resolvedBlocks, { blankLineBeforeBlocks: false, normalizeDates: true });
  const cellTotal = resolvedBlocks
    .filter((b) => !String(b?.appId || "").startsWith("UNRECON-GAP"))
    .reduce((sum, b) => sum + (parseFloat(b?.amount) || 0), 0);

  const notesMap = existing.cell_notes && typeof existing.cell_notes === "object" ? { ...existing.cell_notes } : {};
  if (noteStr) notesMap[String(colIdx)] = noteStr;
  else delete notesMap[String(colIdx)];

  const monthlyMap = existing.monthly_amounts && typeof existing.monthly_amounts === "object" ? { ...existing.monthly_amounts } : {};
  const customFormulas = existing.custom_formulas && typeof existing.custom_formulas === "object" ? { ...existing.custom_formulas } : {};

  if (blocks !== undefined) {
    if (rowNum === 111) {
      // Never overwrite Row 111 formula/amount; Row 112 holds ZERO override
      if (resolvedBlocks.length === 0) {
        const { data: row112 } = await supabase
          .from("pulse_outgoing_items")
          .select("*")
          .eq("client_id", sbCtx.clientId)
          .eq("sheet_row_num", 112)
          .maybeSingle();
        if (row112?.id) {
          const m112 = row112.monthly_amounts && typeof row112.monthly_amounts === "object" ? { ...row112.monthly_amounts } : {};
          const f112 = row112.custom_formulas && typeof row112.custom_formulas === "object" ? { ...row112.custom_formulas } : {};
          applyNormalizedCellWrite_(m112, f112, String(colIdx), "Outgoings", 111, colIdx, "ZERO");
          const s112 = splitEntityFormulasAndNotes({
            entityType: "outgoing_item",
            record: { custom_formulas: f112, cell_notes: row112.cell_notes || {} },
            tabName: "Outgoings",
            colToYm: ymLookups.Outgoings.colToYm,
          });
          await supabase
            .from("pulse_outgoing_items")
            .update({
              monthly_amounts: m112,
              monthly_ym_amounts: convertColMapToYmMap(m112, ymLookups.Outgoings.colToYm),
              custom_formulas: f112,
              field_formulas: s112.fieldFormulas,
              field_notes: s112.fieldNotes,
            })
            .eq("id", row112.id)
            .eq("client_id", sbCtx.clientId);
        }
      }
    } else {
      applyNormalizedCellWrite_(monthlyMap, customFormulas, String(colIdx), "Outgoings", rowNum - 1, colIdx, cellTotal || "");
    }
  }

  const split = splitEntityFormulasAndNotes({
    entityType: "outgoing_item",
    record: { custom_formulas: customFormulas, cell_notes: notesMap },
    tabName: "Outgoings",
    colToYm: ymLookups.Outgoings.colToYm,
  });

  const updPayload = {
    cell_notes: notesMap,
    field_notes: split.fieldNotes,
    ...(blocks !== undefined && rowNum !== 111
      ? {
          monthly_amounts: monthlyMap,
          monthly_ym_amounts: convertColMapToYmMap(monthlyMap, ymLookups.Outgoings.colToYm),
          custom_formulas: customFormulas,
          field_formulas: split.fieldFormulas,
        }
      : {}),
  };

  const { error: updErr } = await supabase
    .from("pulse_outgoing_items")
    .update(updPayload)
    .eq("id", existing.id)
    .eq("client_id", sbCtx.clientId);
  if (updErr) throw new Error(`Failed updating outgoing note: ${updErr.message}`);

  if (rowNum >= 13 && rowNum <= 111) {
    await syncOutgoingsContractorEntriesForCells_(
      supabase,
      sbCtx,
      ymLookups,
      [{ outgoingItemId: existing.id, rowNum, colIdx, noteStr, customFormula: customFormulas[String(colIdx)] || "" }],
      headerRow
    );
  }

  let updatedCosCell = null;
  if (rowNum >= 13 && rowNum <= 110) {
    const { updatedCosCells } = await recomputeMakingUpCosNotesForCols_(supabase, sbCtx, ymLookups, [colIdx]);
    updatedCosCell = updatedCosCells[cleanColLetter] || null;
  }

  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Outgoings", "OutgNotes"], {
    notesChangedTabs: ["Outgoings"],
  });

  return {
    handled: true,
    success: true,
    cellRef: `Outgoings!${cleanColLetter}${rowNum}`,
    sheetRow: rowNum,
    colLetter: cleanColLetter,
    outgoingItemUuid: existing.id,
    contractorName: contractorName || existing.name || "",
    blockCount: Array.isArray(blocks) ? blocks.length : 0,
    cellTotal,
    updatedCosCell,
    clientName: sbCtx.clientName,
    masterSheetId: sbCtx.masterSheetId,
  };
}

export async function updateOutgoingNotesBatchDirect({
  clientSheetId,
  clientName,
  validUpdates = [],
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "inputs")) return { handled: false };
  if (!Array.isArray(validUpdates) || validUpdates.length === 0) {
    return { handled: true, success: true, updatedCount: 0, updatedCosCells: {}, clientName: sbCtx.clientName, masterSheetId: sbCtx.masterSheetId };
  }

  const supabase = getSupabaseAdmin();
  const ymLookups = await loadClientYmLookups_(sbCtx, supabase);
  const rowNums = [...new Set(validUpdates.map((u) => Number(u.sheetRow)).filter((n) => Number.isInteger(n)))];

  const [{ data: existingRows, error: fetchErr }, { data: bp }, { computeOutgoingsDefaultDates_ }] = await Promise.all([
    supabase.from("pulse_outgoing_items").select("*").eq("client_id", sbCtx.clientId).in("sheet_row_num", rowNums),
    getLiveClientTabGrid_(sbCtx, "Outgoings"),
    import("./workspaces.js"),
  ]);
  if (fetchErr) throw new Error(`Failed loading Outgoings batch rows: ${fetchErr.message}`);

  const headerRow = Array.isArray(bp?.values_grid?.[0]) ? bp.values_grid[0] : [];
  const byRow = new Map((existingRows || []).map((r) => [Number(r.sheet_row_num), r]));
  const touched = new Map();
  const entryPayloads = [];
  const touchedCosColIndices = new Set();

  for (const u of validUpdates) {
    const colIdx = resolveMonthlyColIdx_(u.periodYm || u.colLetter, ymLookups.Outgoings.ymToCol);
    if (Number.isNaN(colIdx) || !OUTGOINGS_MONTHLY_COL_SET.has(colIdx)) continue;
    const rec = byRow.get(Number(u.sheetRow));
    if (!rec?.id) return { handled: false };

    let st = touched.get(rec.id);
    if (!st) {
      st = {
        rec,
        monthly_amounts: rec.monthly_amounts && typeof rec.monthly_amounts === "object" ? { ...rec.monthly_amounts } : {},
        custom_formulas: rec.custom_formulas && typeof rec.custom_formulas === "object" ? { ...rec.custom_formulas } : {},
        cell_notes: rec.cell_notes && typeof rec.cell_notes === "object" ? { ...rec.cell_notes } : {},
      };
      touched.set(rec.id, st);
    }

    let resolvedBlocks = Array.isArray(u.blocks) ? u.blocks : [];
    const needsDateBackfill = resolvedBlocks.some((b) => {
      const idUpper = String(b?.appId || "").toUpperCase();
      const isPl = idUpper.includes("PLACE-EXP") || idUpper.includes("MANUAL-EXP") || idUpper.includes("MANUAL-ENTRY") || idUpper.includes("UNRECON-GAP");
      return isPl && (!b.recDate || !b.payDate);
    });
    if (needsDateBackfill) {
      const resolvedYm = ymLookups.Outgoings.colToYm.get(colIdx) || "";
      const hStr = formatOutgoingsHeaderLabel_(headerRow, colIdx, resolvedYm);
      const est = computeOutgoingsDefaultDates_(hStr, rec.invoice_timing || "Curr", rec.payment_timing || "Curr");
      if (est.rec || est.pay) {
        resolvedBlocks = resolvedBlocks.map((b) => {
          const idUpper = String(b?.appId || "").toUpperCase();
          const isPl = idUpper.includes("PLACE-EXP") || idUpper.includes("MANUAL-EXP") || idUpper.includes("MANUAL-ENTRY") || idUpper.includes("UNRECON-GAP");
          if (!isPl) return b;
          return { ...b, recDate: b.recDate || est.rec, payDate: b.payDate || est.pay };
        });
      }
    }

    const noteStr = formatOutgoingsNoteBlocksLocal_(u.topNote || "", resolvedBlocks, { blankLineBeforeBlocks: false, normalizeDates: true });
    const cellTotal = resolvedBlocks
      .filter((b) => !String(b?.appId || "").startsWith("UNRECON-GAP"))
      .reduce((sum, b) => sum + (parseFloat(b?.amount) || 0), 0);

    applyNormalizedCellWrite_(st.monthly_amounts, st.custom_formulas, String(colIdx), "Outgoings", Number(u.sheetRow) - 1, colIdx, cellTotal || "");
    if (noteStr) st.cell_notes[String(colIdx)] = noteStr;
    else delete st.cell_notes[String(colIdx)];

    if (Number(u.sheetRow) >= 13 && Number(u.sheetRow) <= 111) {
      entryPayloads.push({
        outgoingItemId: rec.id,
        rowNum: Number(u.sheetRow),
        colIdx,
        noteStr,
        customFormula: st.custom_formulas[String(colIdx)] || "",
      });
    }
    if (Number(u.sheetRow) >= 13 && Number(u.sheetRow) <= 110) {
      touchedCosColIndices.add(colIdx);
    }
  }

  for (const st of touched.values()) {
    const split = splitEntityFormulasAndNotes({
      entityType: "outgoing_item",
      record: { custom_formulas: st.custom_formulas, cell_notes: st.cell_notes },
      tabName: "Outgoings",
      colToYm: ymLookups.Outgoings.colToYm,
    });
    const { error } = await supabase
      .from("pulse_outgoing_items")
      .update({
        monthly_amounts: st.monthly_amounts,
        monthly_ym_amounts: convertColMapToYmMap(st.monthly_amounts, ymLookups.Outgoings.colToYm),
        custom_formulas: st.custom_formulas,
        cell_notes: st.cell_notes,
        field_formulas: split.fieldFormulas,
        field_notes: split.fieldNotes,
      })
      .eq("id", st.rec.id)
      .eq("client_id", sbCtx.clientId);
    if (error) throw new Error(`Failed updating Outgoings batch row ${st.rec.sheet_row_num}: ${error.message}`);
  }

  await syncOutgoingsContractorEntriesForCells_(supabase, sbCtx, ymLookups, entryPayloads, headerRow);

  let updatedCosCells = {};
  if (touchedCosColIndices.size > 0) {
    const cosRes = await recomputeMakingUpCosNotesForCols_(supabase, sbCtx, ymLookups, [...touchedCosColIndices]);
    updatedCosCells = cosRes.updatedCosCells || {};
  }

  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Outgoings", "OutgNotes"], {
    notesChangedTabs: ["Outgoings"],
  });

  return {
    handled: true,
    success: true,
    updatedCount: validUpdates.length,
    updatedCosCells,
    clientName: sbCtx.clientName,
    masterSheetId: sbCtx.masterSheetId,
  };
}

export async function writeOutgoingsExpenseDirect({
  clientSheetId,
  clientName,
  outgoingsData,
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "inputs")) return { handled: false };

  const { categoryName, expenseMonth, transactionId, amount, description, status, recDate, payDate, vatCharged, mode = "add_alongside" } = outgoingsData || {};
  const ym = parseYearMonth(expenseMonth || recDate);
  if (!ym) throw new Error(`Could not parse month from "${expenseMonth || recDate}"`);
  const ymKey = `${ym.year}-${String(ym.month).padStart(2, "0")}`;

  const supabase = getSupabaseAdmin();
  const [ymLookups, { data: rows13, error: fErr }, { data: bp }] = await Promise.all([
    loadClientYmLookups_(sbCtx, supabase),
    supabase
      .from("pulse_outgoing_items")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .gte("sheet_row_num", 13)
      .lte("sheet_row_num", 110)
      .order("sheet_row_num", { ascending: true }),
    getLiveClientTabGrid_(sbCtx, "Outgoings"),
  ]);
  if (fErr) throw new Error(`Failed loading Outgoings contractors: ${fErr.message}`);

  const colIdx = ymLookups.Outgoings.ymToCol.get(ymKey);
  if (colIdx === undefined || !OUTGOINGS_MONTHLY_COL_SET.has(colIdx)) {
    throw new Error(`Could not find column for month ${expenseMonth} in Outgoings header row`);
  }
  const colLetter = colIdxToLetter_(colIdx);
  const headerRow = Array.isArray(bp?.values_grid?.[0]) ? bp.values_grid[0] : [];

  const categoryLower = String(categoryName || "").toLowerCase().trim();
  const byRow = new Map((rows13 || []).map((r) => [Number(r.sheet_row_num), r]));
  let matchedItem = null;
  let lastFilledRow = 12;
  for (let r = 13; r <= 110; r++) {
    const item = byRow.get(r);
    const vName = String(item?.name || "").trim();
    if (vName.toLowerCase() === categoryLower) {
      matchedItem = item;
      break;
    }
    if (vName) lastFilledRow = r;
  }

  let isNewVendor = false;
  let sheetRow;
  if (matchedItem) {
    sheetRow = Number(matchedItem.sheet_row_num);
  } else {
    const nextBlankRow = lastFilledRow + 1;
    if (lastFilledRow <= 12 || nextBlankRow > 110) {
      throw new Error(`No existing row for "${categoryName}" and no blank rows available in contractor section (rows 13-110)`);
    }
    sheetRow = nextBlankRow;
    isNewVendor = true;
    const existingBlank = byRow.get(sheetRow) || null;
    const rawScalars = {};
    const customFormulas = {};
    const r0 = sheetRow - 1;
    applyNormalizedCellWrite_(rawScalars, customFormulas, "0", "Outgoings", r0, 0, sanitizeFormulaInput(String(categoryName || "")));
    applyNormalizedCellWrite_(rawScalars, customFormulas, "1", "Outgoings", r0, 1, sanitizeFormulaInput(String(vatCharged || "No")));
    applyNormalizedCellWrite_(rawScalars, customFormulas, "2", "Outgoings", r0, 2, "Next");
    applyNormalizedCellWrite_(rawScalars, customFormulas, "3", "Outgoings", r0, 3, "Next");
    applyNormalizedCellWrite_(rawScalars, customFormulas, "4", "Outgoings", r0, 4, "100%");
    const basePayload = {
      client_id: sbCtx.clientId,
      client_name: sbCtx.clientName,
      section: "contractor",
      sort_order: existingBlank?.sort_order ?? sheetRow,
      sheet_row_num: sheetRow,
      name: String(categoryName || "").trim(),
      vat_applicable: String(vatCharged || "No").trim() || "No",
      invoice_timing: "Next",
      payment_timing: "Next",
      delivery_pct: 1,
      is_hidden: String(categoryName || "").trim().toLowerCase() === "hide",
      is_system_row: false,
      monthly_amounts: existingBlank?.monthly_amounts || {},
      monthly_ym_amounts: existingBlank?.monthly_ym_amounts || {},
      fy_totals: existingBlank?.fy_totals || {},
      raw_scalars: rawScalars,
      custom_formulas: customFormulas,
      cell_notes: existingBlank?.cell_notes || {},
      field_formulas: {},
      field_notes: {},
    };
    if (existingBlank?.id) {
      const { data: upd, error: uErr } = await supabase.from("pulse_outgoing_items").update(basePayload).eq("id", existingBlank.id).select("*").single();
      if (uErr) throw new Error(`Failed initializing contractor row ${sheetRow}: ${uErr.message}`);
      matchedItem = upd;
    } else {
      const { data: ins, error: iErr } = await supabase.from("pulse_outgoing_items").insert(basePayload).select("*").single();
      if (iErr) throw new Error(`Failed inserting contractor row ${sheetRow}: ${iErr.message}`);
      matchedItem = ins;
    }
  }

  const existingValue = parseNumericOrDefault_(matchedItem.monthly_amounts?.[String(colIdx)], 0);
  const existingNote = String(matchedItem.cell_notes?.[String(colIdx)] || "");
  const { topNote, blocks: existingBlocks } = parseOutgoingsNotePartsLocal_(existingNote);
  const placeholderBlocks = existingBlocks.filter((b) => isPlaceholderExpense(b.appId, b.description, b.status));
  const nonPlaceholderBlocks = existingBlocks.filter((b) => !isPlaceholderExpense(b.appId, b.description, b.status));

  const placedAmount = parseFloat(amount) || 0;
  const newBlock = {
    appId: transactionId || `EXP-${Date.now()}`,
    amount: placedAmount,
    status: status ? String(status).trim() : "",
    recDate: recDate ? String(recDate).trim() : "",
    payDate: payDate ? String(payDate).trim() : "",
    description: description ? String(description).trim() : "",
  };

  let resultingBlocks = [];
  const placementMode = mode || "add_alongside";
  if (placementMode === "replace") {
    resultingBlocks = [...nonPlaceholderBlocks, newBlock];
  } else if (placementMode === "use_up") {
    let remainingToDeduct = placedAmount;
    const reducedPlaceholders = [];
    for (const pb of placeholderBlocks) {
      const pbAmount = parseFloat(pb.amount) || 0;
      const used = Math.min(remainingToDeduct, pbAmount);
      const newAmount = Math.round((pbAmount - used) * 100) / 100;
      remainingToDeduct -= used;
      if (newAmount > 0.004) {
        reducedPlaceholders.push({ ...pb, amount: newAmount });
      }
    }
    resultingBlocks = [...nonPlaceholderBlocks, ...reducedPlaceholders, newBlock];
  } else {
    const existingIndex = existingBlocks.findIndex((b) => b.appId && b.appId === newBlock.appId);
    if (existingIndex >= 0) {
      resultingBlocks = [...existingBlocks];
      resultingBlocks[existingIndex] = newBlock;
    } else {
      resultingBlocks = [...existingBlocks, newBlock];
    }
  }

  const newValue = Math.round(resultingBlocks.reduce((sum, b) => sum + (parseFloat(b.amount) || 0), 0) * 100) / 100;
  const newNote = formatOutgoingsNoteBlocksLocal_(topNote, resultingBlocks, { blankLineBeforeBlocks: true, normalizeDates: false });

  const monthlyMap = matchedItem.monthly_amounts && typeof matchedItem.monthly_amounts === "object" ? { ...matchedItem.monthly_amounts } : {};
  const customFormulas = matchedItem.custom_formulas && typeof matchedItem.custom_formulas === "object" ? { ...matchedItem.custom_formulas } : {};
  const notesMap = matchedItem.cell_notes && typeof matchedItem.cell_notes === "object" ? { ...matchedItem.cell_notes } : {};
  applyNormalizedCellWrite_(monthlyMap, customFormulas, String(colIdx), "Outgoings", sheetRow - 1, colIdx, newValue);
  if (newNote) notesMap[String(colIdx)] = newNote;
  else delete notesMap[String(colIdx)];

  const split = splitEntityFormulasAndNotes({
    entityType: "outgoing_item",
    record: { custom_formulas: customFormulas, cell_notes: notesMap },
    tabName: "Outgoings",
    colToYm: ymLookups.Outgoings.colToYm,
  });

  const { error: updErr } = await supabase
    .from("pulse_outgoing_items")
    .update({
      monthly_amounts: monthlyMap,
      monthly_ym_amounts: convertColMapToYmMap(monthlyMap, ymLookups.Outgoings.colToYm),
      custom_formulas: customFormulas,
      cell_notes: notesMap,
      field_formulas: split.fieldFormulas,
      field_notes: split.fieldNotes,
    })
    .eq("id", matchedItem.id)
    .eq("client_id", sbCtx.clientId);
  if (updErr) throw new Error(`Failed saving Outgoings expense row ${sheetRow}: ${updErr.message}`);

  await syncOutgoingsContractorEntriesForCells_(
    supabase,
    sbCtx,
    ymLookups,
    [{ outgoingItemId: matchedItem.id, rowNum: sheetRow, colIdx, noteStr: newNote, customFormula: customFormulas[String(colIdx)] || "" }],
    headerRow
  );
  await recomputeMakingUpCosNotesForCols_(supabase, sbCtx, ymLookups, [colIdx]);
  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Outgoings", "OutgNotes"], {
    notesChangedTabs: ["Outgoings"],
  });

  return {
    handled: true,
    sheetRow,
    colLetter,
    newValue,
    prevValue: existingValue,
    isNewVendor,
    mode: placementMode,
    resultingBlocks,
    outgoingItemUuid: matchedItem.id,
    clientName: sbCtx.clientName,
    masterSheetId: sbCtx.masterSheetId,
  };
}

// ============================================================================
// PROACTIVE QUICK-FIX DIRECT WRITERS (PART-PAID DATE & P&L OUTGOINGS PROVISION)
// ============================================================================

export async function updatePartPaidDateDirect({
  clientName,
  clientSheetId,
  itemType,
  rowNumber,
  slot,
  jobUuid = null,
  invoiceUuid = null,
  outgoingItemUuid = null,
  periodYm = "",
  sendDate,
  cellCoord,
  appId,
  formattedNewDate,
  parsedNewDate,
  timestamp,
  userEmail = "user",
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!sbCtx?.clientId || sbCtx.clientMode !== "supabase" || sbCtx.clientComputeMode !== "native" || sbCtx.jobsWriteMode !== "relational_direct") {
    return { handled: false };
  }

  const supabase = getSupabaseAdmin();

  if (itemType === "invoice") {
    if (!isDirectRelationalWriteEnabled(sbCtx, "jobs")) return { handled: false };
    let invRow = null;
    let job = null;

    if (invoiceUuid && UUID_REGEX.test(String(invoiceUuid))) {
      const { data: dInv } = await supabase
        .from("pulse_job_invoices")
        .select("*")
        .eq("client_id", sbCtx.clientId)
        .eq("id", invoiceUuid)
        .maybeSingle();
      if (dInv?.id && dInv.job_id) {
        const { data: dJob } = await supabase
          .from("pulse_jobs")
          .select("*")
          .eq("client_id", sbCtx.clientId)
          .eq("id", dInv.job_id)
          .maybeSingle();
        if (dJob?.id) {
          invRow = dInv;
          job = dJob;
        }
      }
    }

    const parsedSlot = parseInt(slot, 10);
    const parsedRowNum = parseInt(rowNumber, 10);
    if (!invRow && parsedSlot >= 1 && parsedSlot <= 3) {
      if (jobUuid && UUID_REGEX.test(String(jobUuid))) {
        const { data: dJob } = await supabase
          .from("pulse_jobs")
          .select("*")
          .eq("client_id", sbCtx.clientId)
          .eq("id", jobUuid)
          .maybeSingle();
        job = dJob;
      } else if (!Number.isNaN(parsedRowNum) && parsedRowNum >= 2) {
        const { data: cands } = await supabase
          .from("pulse_jobs")
          .select("*")
          .eq("client_id", sbCtx.clientId)
          .eq("tab_type", "confirmed")
          .lte("sheet_row_num", parsedRowNum)
          .order("sheet_row_num", { ascending: false })
          .limit(1);
        const c = cands?.[0];
        if (c && parsedRowNum <= Number(c.sheet_row_num) + Math.max(0, Number(c.sheet_child_row_count) || 0)) {
          job = c;
        }
      }
      if (job?.id) {
        const targetOffset = !Number.isNaN(parsedRowNum) && parsedRowNum >= Number(job.sheet_row_num)
          ? parsedRowNum - Number(job.sheet_row_num)
          : 0;
        const { data: queried } = await supabase
          .from("pulse_job_invoices")
          .select("*")
          .eq("client_id", sbCtx.clientId)
          .eq("job_id", job.id)
          .eq("row_offset", targetOffset)
          .eq("slot_index", parsedSlot - 1)
          .maybeSingle();
        invRow = queried;
      }
    }

    if (!invRow?.id || !job?.id) return { handled: false };
    const { parseConfirmedDate_ } = await import("./proactiveChecks.js");
    const parsedSendDate = parseConfirmedDate_(sendDate || invRow.send_date) || new Date();
    const newDaysToPay = Math.max(0, Math.round((parsedNewDate.getTime() - parsedSendDate.getTime()) / 86400000));
    const effectiveSlot = Number(invRow.slot_index || 0) + 1;
    const effectiveRow = Number(job.sheet_row_num || 0) + Number(invRow.row_offset || 0);
    const auditNote = `${timestamp}: Expected payment date adjusted to ${formattedNewDate} (${newDaysToPay} days to pay) by ${userEmail || "user"}.`;

    const rawCells = Array.isArray(invRow.raw_cells) ? [...invRow.raw_cells] : [invRow.amount ?? "", invRow.invoice_ref || "", invRow.send_date || "", invRow.days_to_pay ?? 30, invRow.status || "", invRow.of_which_recharged || "", invRow.cost_month || ""];
    while (rawCells.length < 7) rawCells.push("");
    rawCells[3] = newDaysToPay;

    const customFormulas = invRow.custom_formulas && typeof invRow.custom_formulas === "object" ? { ...invRow.custom_formulas } : {};
    delete customFormulas["3"];
    const cellNotes = invRow.cell_notes && typeof invRow.cell_notes === "object" ? { ...invRow.cell_notes } : {};
    cellNotes["3"] = auditNote;

    const invSplit = splitEntityFormulasAndNotes({
      entityType: "job_invoice",
      record: { ...invRow, custom_formulas: customFormulas, cell_notes: cellNotes },
      tabName: "Confirmed",
    });

    const { error: updErr } = await supabase
      .from("pulse_job_invoices")
      .update({
        days_to_pay: newDaysToPay,
        raw_cells: rawCells,
        custom_formulas: customFormulas,
        cell_notes: cellNotes,
        field_formulas: invSplit.fieldFormulas,
        field_notes: invSplit.fieldNotes,
      })
      .eq("id", invRow.id)
      .eq("client_id", sbCtx.clientId);
    if (updErr) throw new Error(`Failed updating part-paid invoice date: ${updErr.message}`);

    await syncJobBridgeLayoutAfterDirectWrite(supabase, sbCtx, { tabName: "Confirmed", jobId: job.id, repackSlots: false });
    await commitDirectRelationalProjectionToEngine_(sbCtx, ["Confirmed"], {
      notesChangedTabs: ["Confirmed"],
    });

    return {
      handled: true,
      itemType: "invoice",
      newDaysToPay,
      rowNumber: effectiveRow,
      slot: effectiveSlot,
      clientName: sbCtx.clientName,
      masterSheetId: sbCtx.masterSheetId,
    };
  }

  if (itemType === "expense") {
    if (!isDirectRelationalWriteEnabled(sbCtx, "inputs")) return { handled: false };
    const ymLookups = await loadClientYmLookups_(sbCtx, supabase);

    let rowNum = NaN;
    let colIdx = NaN;
    let resolvedUuid = outgoingItemUuid || null;

    if (outgoingItemUuid) {
      const anchor = await resolveAuthoritativeInputAnchor({
        spreadsheetId: clientSheetId,
        clientName: sbCtx.clientName,
        entityType: "outgoing_item",
        entityUuid: outgoingItemUuid,
      });
      if (anchor?.rowNum) rowNum = anchor.rowNum;
      if (anchor?.entityUuid) resolvedUuid = anchor.entityUuid;
    }
    if (periodYm) {
      colIdx = resolveMonthlyColIdx_(periodYm, ymLookups.Outgoings.ymToCol);
    }
    if (cellCoord) {
      const coordMatch = String(cellCoord).trim().match(/^([A-Z]{1,2})(\d{1,3})$/i);
      if (!coordMatch) throw new Error(`Invalid cell coordinate: ${cellCoord}`);
      if (Number.isNaN(rowNum)) rowNum = parseInt(coordMatch[2], 10);
      if (Number.isNaN(colIdx)) colIdx = colLetterToNum(coordMatch[1].toUpperCase()) - 1;
    }
    if (Number.isNaN(rowNum) || rowNum < 12 || rowNum > 228 || Number.isNaN(colIdx) || !OUTGOINGS_MONTHLY_COL_SET.has(colIdx)) {
      throw new Error(`Invalid Outgoings row/column for part-paid date update`);
    }

    const [{ data: item, error: fetchErr }, { data: bp }] = await Promise.all([
      resolvedUuid && UUID_REGEX.test(resolvedUuid)
        ? supabase.from("pulse_outgoing_items").select("*").eq("client_id", sbCtx.clientId).eq("id", resolvedUuid).maybeSingle()
        : supabase.from("pulse_outgoing_items").select("*").eq("client_id", sbCtx.clientId).eq("sheet_row_num", rowNum).maybeSingle(),
      getLiveClientTabGrid_(sbCtx, "Outgoings"),
    ]);
    if (fetchErr || !item?.id) return { handled: false };

    const headerRow = Array.isArray(bp?.values_grid?.[0]) ? bp.values_grid[0] : [];
    const notesMap = item.cell_notes && typeof item.cell_notes === "object" ? { ...item.cell_notes } : {};
    const currentNote = String(notesMap[String(colIdx)] || "");
    let updatedNote = currentNote;
    if (appId && updatedNote.includes(appId)) {
      const blocks = updatedNote.split(/(?=\{App ID:)/i);
      const hasBalanceStatus = blocks.some((b) => b.includes(appId) && (b.toLowerCase().includes("balance") || b.toLowerCase().includes("part-paid (balance)")));
      const newBlocks = blocks.map((b) => {
        if (b.includes(appId)) {
          if (!hasBalanceStatus || b.toLowerCase().includes("balance") || b.toLowerCase().includes("part-paid (balance)")) {
            if (/\{Pay date:\s*[^}]*\}/i.test(b)) {
              return b.replace(/\{Pay date:\s*[^}]*\}/i, `{Pay date: ${formattedNewDate}}`);
            }
            return `${b}{Pay date: ${formattedNewDate}}`;
          }
        }
        return b;
      });
      updatedNote = newBlocks.join("");
    } else if (/\{Pay date:\s*[^}]*\}/i.test(updatedNote)) {
      updatedNote = updatedNote.replace(/\{Pay date:\s*[^}]*\}/i, `{Pay date: ${formattedNewDate}}`);
    } else {
      updatedNote = `${updatedNote}\n\n[${timestamp}]: Expected pay date adjusted to ${formattedNewDate} by ${userEmail || "user"}.`;
    }

    notesMap[String(colIdx)] = updatedNote;
    const split = splitEntityFormulasAndNotes({
      entityType: "outgoing_item",
      record: { custom_formulas: item.custom_formulas || {}, cell_notes: notesMap },
      tabName: "Outgoings",
      colToYm: ymLookups.Outgoings.colToYm,
    });

    const { error: updErr } = await supabase
      .from("pulse_outgoing_items")
      .update({
        cell_notes: notesMap,
        field_notes: split.fieldNotes,
      })
      .eq("id", item.id)
      .eq("client_id", sbCtx.clientId);
    if (updErr) throw new Error(`Failed updating Outgoings part-paid date note: ${updErr.message}`);

    if (rowNum >= 13 && rowNum <= 111) {
      await syncOutgoingsContractorEntriesForCells_(
        supabase,
        sbCtx,
        ymLookups,
        [{ outgoingItemId: item.id, rowNum, colIdx, noteStr: updatedNote, customFormula: item.custom_formulas?.[String(colIdx)] || "" }],
        headerRow
      );
    }

    await commitDirectRelationalProjectionToEngine_(sbCtx, ["Outgoings", "OutgNotes"], {
      notesChangedTabs: ["Outgoings"],
    });

    return {
      handled: true,
      itemType: "expense",
      cellCoord: `${colIdxToLetter_(colIdx)}${rowNum}`,
      clientName: sbCtx.clientName,
      masterSheetId: sbCtx.masterSheetId,
    };
  }

  return { handled: false };
}

export async function provisionPlCategoryInOutgoingsDirect({
  clientSheetId,
  clientName,
  categoryName,
  isDeliveryExpense = false,
  masterSheetId = null,
  options = {},
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "inputs")) return { handled: false };

  const cleanName = String(categoryName || "").replace(/^\d+\s*[-–]\s*/, "").trim();
  const normClean = cleanName.toLowerCase();
  if (!cleanName || normClean === "recharged expenses (forecast)" || normClean === "recharged expenses recovery") {
    return { handled: true, result: null };
  }

  const MIN_CATEGORY_ROW = 126;
  const MAX_CATEGORY_ROW = 223;
  const supabase = getSupabaseAdmin();
  const [ymLookups, { data: rows124, error: qErr }, { data: bp }] = await Promise.all([
    loadClientYmLookups_(sbCtx, supabase),
    supabase
      .from("pulse_outgoing_items")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .gte("sheet_row_num", 124)
      .lte("sheet_row_num", MAX_CATEGORY_ROW + 2)
      .order("sheet_row_num", { ascending: true }),
    getLiveClientTabGrid_(sbCtx, "Outgoings"),
  ]);
  if (qErr) throw new Error(`Failed scanning Outgoings expense rows: ${qErr.message}`);

  const rowMap = new Map((rows124 || []).map((r) => [Number(r.sheet_row_num), r]));
  const existingCats = new Set();
  const populatedCategoryRows = [];
  for (let r = MIN_CATEGORY_ROW; r <= MAX_CATEGORY_ROW; r++) {
    const raw = String(rowMap.get(r)?.name || "").trim();
    const lower = raw.toLowerCase();
    if (
      raw &&
      !raw.startsWith("#") &&
      !lower.includes("#n/a") &&
      !lower.startsWith("total") &&
      !lower.startsWith("---") &&
      !lower.startsWith("===") &&
      lower !== "other expenses" &&
      lower !== "recharged expenses (forecast)" &&
      lower !== "recharged expenses recovery"
    ) {
      const norm = raw.replace(/^\d+\s*[-–]\s*/, "").toLowerCase().trim();
      existingCats.add(norm);
      populatedCategoryRows.push(r);
    }
  }
  if (existingCats.has(normClean)) {
    return { handled: true, result: { alreadyExisted: true } };
  }

  const maxUsedCategoryRow = populatedCategoryRows.length > 0 ? Math.max(...populatedCategoryRows) : MIN_CATEGORY_ROW - 1;
  const targetSheetRow = maxUsedCategoryRow + 1;
  if (targetSheetRow > MAX_CATEGORY_ROW) {
    return { handled: true, result: null };
  }

  const prefetched = options?.prefetched || null;
  let vatSetting = "Yes";
  const resolvedMasterCtx = masterSheetId
    ? await resolveSupabaseSheetContext({ spreadsheetId: masterSheetId, clientName: sbCtx.clientName }).catch(() => null)
    : sbCtx;

  if (Array.isArray(prefetched?.jnlsRows)) {
    const matchingTxns = prefetched.jnlsRows.filter((r) => {
      const acc = String(r[6] || "").replace(/^\d+\s*[-–]\s*/, "").trim().toLowerCase();
      const desc = String(r[1] || "").toLowerCase();
      return acc === normClean || acc.includes(normClean) || desc.includes(normClean);
    });
    if (matchingTxns.length > 0) {
      const hasVat = matchingTxns.some((r) => Math.abs(parseFloat(String(r[3] || "0").replace(/[£$€,\s]/g, "")) || 0) > 0.001);
      vatSetting = hasVat ? "Yes" : "No";
    }
  } else if (masterSheetId && resolvedMasterCtx?.masterMode === "supabase") {
    const { data: jnls } = await supabase
      .from("accounting_journal_entries")
      .select("account_name, description, tax_amount")
      .eq("client_id", sbCtx.clientId)
      .limit(500);
    const matchingTxns = (jnls || []).filter((r) => {
      const acc = String(r.account_name || "").replace(/^\d+\s*[-–]\s*/, "").trim().toLowerCase();
      const desc = String(r.description || "").toLowerCase();
      return acc === normClean || acc.includes(normClean) || desc.includes(normClean);
    });
    if (matchingTxns.length > 0) {
      const hasVat = matchingTxns.some((r) => Math.abs(Number(r.tax_amount) || 0) > 0.001);
      vatSetting = hasVat ? "Yes" : "No";
    }
  }

  let computedPL = null;
  const outHeaders = prefetched?.outHeaders || bp?.values_grid?.[0] || [];
  const templateRow = prefetched?.templateRow || bp?.formulas_grid?.[125] || bp?.values_grid?.[125] || [];
  if (masterSheetId && Array.isArray(outHeaders) && outHeaders.length > 0 && Array.isArray(templateRow)) {
    let plAppRows = prefetched?.plAppRows ?? null;
    let plCompRows = prefetched?.plCompRows ?? null;
    if ((plAppRows === null || plCompRows === null) && resolvedMasterCtx?.masterMode === "supabase") {
      const [plAppRec, plCompRec] = await Promise.all([
        plAppRows === null ? getOrLoadVirtualTabGrid_(resolvedMasterCtx, "master", "PLFromApp").catch(() => null) : null,
        plCompRows === null ? getOrLoadVirtualTabGrid_(resolvedMasterCtx, "master", "PLComp").catch(() => null) : null,
      ]);
      if (plAppRows === null) plAppRows = plAppRec?.values_grid || [];
      if (plCompRows === null) plCompRows = plCompRec?.values_grid || [];
    }
    if (Array.isArray(plAppRows) && Array.isArray(plCompRows)) {
      try {
        const { computeOutgoingsPLRowValues_ } = await import("./proactiveChecks.js");
        computedPL = computeOutgoingsPLRowValues_(cleanName, targetSheetRow, plAppRows, plCompRows, outHeaders, templateRow);
      } catch (plErr) {
        console.warn(`[Outgoings Provision Direct] Could not compute P&L amounts for "${cleanName}":`, plErr.message);
      }
    }
  }

  const existingRow = rowMap.get(targetSheetRow) || null;
  const r0 = targetSheetRow - 1;
  const rawScalars = {};
  const customFormulas = {};
  const monthlyAmounts = {};

  const metaCells = [sanitizeFormulaInput(cleanName), vatSetting, "Curr", "Curr", isDeliveryExpense ? "100%" : "0%", "100%"];
  metaCells.forEach((v, c) => {
    applyNormalizedCellWrite_(rawScalars, customFormulas, String(c), "Outgoings", r0, c, v);
  });
  if (computedPL && Array.isArray(computedPL.rowValues)) {
    for (let i = 0; i < computedPL.rowValues.length; i++) {
      const c = 6 + i;
      const val = computedPL.rowValues[i];
      if (OUTGOINGS_MONTHLY_COL_SET.has(c) || c >= 6) {
        applyNormalizedCellWrite_(monthlyAmounts, customFormulas, String(c), "Outgoings", r0, c, val);
      }
    }
  }

  const split = splitEntityFormulasAndNotes({
    entityType: "outgoing_item",
    record: { custom_formulas: customFormulas, cell_notes: existingRow?.cell_notes || {} },
    tabName: "Outgoings",
    colToYm: ymLookups.Outgoings.colToYm,
  });

  const payload = {
    client_id: sbCtx.clientId,
    client_name: sbCtx.clientName,
    section: "expense",
    sort_order: existingRow?.sort_order ?? targetSheetRow,
    sheet_row_num: targetSheetRow,
    name: cleanName,
    vat_applicable: vatSetting,
    invoice_timing: "Curr",
    payment_timing: "Curr",
    delivery_pct: isDeliveryExpense ? 1 : 0,
    is_hidden: cleanName.toLowerCase() === "hide",
    is_system_row: false,
    monthly_amounts: monthlyAmounts,
    monthly_ym_amounts: convertColMapToYmMap(monthlyAmounts, ymLookups.Outgoings.colToYm),
    fy_totals: existingRow?.fy_totals || {},
    raw_scalars: rawScalars,
    custom_formulas: customFormulas,
    cell_notes: existingRow?.cell_notes || {},
    field_formulas: split.fieldFormulas,
    field_notes: split.fieldNotes,
  };

  if (existingRow?.id) {
    const { error: uErr } = await supabase.from("pulse_outgoing_items").update(payload).eq("id", existingRow.id).eq("client_id", sbCtx.clientId);
    if (uErr) throw new Error(`Failed updating provisioned Outgoings row ${targetSheetRow}: ${uErr.message}`);
  } else {
    const { error: iErr } = await supabase.from("pulse_outgoing_items").insert(payload);
    if (iErr) throw new Error(`Failed inserting provisioned Outgoings row ${targetSheetRow}: ${iErr.message}`);
  }

  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Outgoings"], {
    deferBackgroundRecompute: true,
  });

  return {
    handled: true,
    result: { targetSheetRow, cleanName, vatSetting },
  };
}

export async function verifyInvoiceSlotDirect({
  clientSheetId,
  clientName,
  rowNum,
  jobUuid = null,
  invoiceUuid = null,
  invoiceRef,
  tabName = "Confirmed",
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "jobs")) return { handled: false };

  const supabase = getSupabaseAdmin();
  const targetTab = tabName === "Pipeline" ? "Pipeline" : "Confirmed";
  const tabType = targetTab === "Pipeline" ? "pipeline" : "confirmed";
  const cleanTargetRef = String(invoiceRef || "").trim().toLowerCase();
  const parsedRowNum = rowNum ? parseInt(rowNum, 10) : null;

  const [{ data: tabJobs, error: jErr }, { data: invs, error: iErr }] = await Promise.all([
    supabase.from("pulse_jobs").select("id, tab_type, sheet_row_num, customer_name, job_name, project_code").eq("client_id", sbCtx.clientId).eq("tab_type", tabType),
    supabase.from("pulse_job_invoices").select("*").eq("client_id", sbCtx.clientId),
  ]);
  if (jErr || iErr) return { handled: false };

  const jobById = new Map((tabJobs || []).map((j) => [j.id, j]));
  const candidates = (invs || []).filter((inv) => jobById.has(inv.job_id) && String(inv.invoice_ref || "").trim().toLowerCase() === cleanTargetRef);
  let matched = null;
  if (invoiceUuid) matched = candidates.find((c) => c.id === invoiceUuid) || null;
  if (!matched && jobUuid) matched = candidates.find((c) => c.job_id === jobUuid) || null;
  if (!matched && parsedRowNum) {
    matched = candidates.find((c) => Number(jobById.get(c.job_id).sheet_row_num) + Number(c.row_offset || 0) === parsedRowNum) || null;
  }
  if (!matched) matched = candidates[0] || null;

  if (!matched) {
    return {
      handled: true,
      payload: {
        success: true,
        found: false,
        message: `Invoice reference "${invoiceRef}" was not found on ${targetTab}.`,
      },
    };
  }
  const job = jobById.get(matched.job_id);
  const liveRowNum = Number(job.sheet_row_num || 0) + Number(matched.row_offset || 0);
  const isConfTab = targetTab === "Confirmed";
  return {
    handled: true,
    payload: {
      success: true,
      found: true,
      jobUuid: job.id,
      invoiceUuid: matched.id,
      liveRowNum,
      liveSlotNum: Number(matched.slot_index || 0) + 1,
      liveClient: String(job.customer_name || "").trim(),
      liveJobName: String(job.job_name || "").trim(),
      liveProjectCode: String(job.project_code || "").trim(),
      liveAmount: matched.amount ?? "",
      liveSentDate: String(matched.send_date || "").trim(),
      liveStatus: canonicalizeInvoiceStatus(matched.status) || "",
      liveOfWhichRechgd: isConfTab ? (matched.of_which_recharged || "") : "",
      liveCostMonth: isConfTab ? String(matched.cost_month || "").trim() : "",
      rowShifted: parsedRowNum ? liveRowNum !== parsedRowNum : false,
    },
  };
}

export async function verifyExpenseInPulseDirect({
  clientSheetId,
  clientName,
  expRef,
  rowNum,
  endClientName = "",
  jobName = "",
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!sbCtx?.clientId || sbCtx.clientMode !== "supabase" || sbCtx.clientComputeMode !== "native" || sbCtx.jobsWriteMode !== "relational_direct") {
    return { handled: false };
  }
  if (!isDirectRelationalWriteEnabled(sbCtx, "jobs") || !isDirectRelationalWriteEnabled(sbCtx, "inputs")) {
    return { handled: false };
  }

  const supabase = getSupabaseAdmin();
  const cleanTargetRef = String(expRef || "").trim().toLowerCase();
  const parsedRowNum = rowNum ? parseInt(rowNum, 10) : null;
  const expectOutgoingsOnly = String(endClientName || "").trim().toLowerCase() === "outgoings" && !parsedRowNum;

  if (!expectOutgoingsOnly) {
    const [{ data: confJobs }, { data: exps }] = await Promise.all([
      supabase.from("pulse_jobs").select("id, sheet_row_num, customer_name, job_name, project_code").eq("client_id", sbCtx.clientId).eq("tab_type", "confirmed"),
      supabase.from("pulse_job_expenses").select("*").eq("client_id", sbCtx.clientId),
    ]);
    const jobById = new Map((confJobs || []).map((j) => [j.id, j]));
    const candidates = (exps || []).filter((e) => jobById.has(e.job_id) && String(e.external_app_id || "").trim().toLowerCase() === cleanTargetRef);
    const matched = (parsedRowNum
      ? candidates.find((c) => Number(jobById.get(c.job_id).sheet_row_num) + Number(c.row_offset || 0) === parsedRowNum)
      : null) || candidates[0];
    if (matched) {
      const job = jobById.get(matched.job_id);
      const liveRowNum = Number(job.sheet_row_num || 0) + Number(matched.row_offset || 0);
      return {
        handled: true,
        payload: {
          success: true,
          found: true,
          locationType: "confirmed",
          jobUuid: job.id,
          expenseUuid: matched.id,
          liveRowNum,
          liveSlotNum: Number(matched.slot_index || 0) + 1,
          liveClient: String(job.customer_name || endClientName || "").trim(),
          liveJobName: String(job.job_name || jobName || "").trim(),
          liveProjectCode: String(job.project_code || "").trim(),
          liveDescription: String(matched.description || "").trim(),
          liveAmount: matched.amount ?? "",
          liveDate: String(matched.received_date || "").trim(),
          liveStatus: String(matched.status || "").trim(),
          rowShifted: parsedRowNum ? liveRowNum !== parsedRowNum : false,
        },
      };
    }
  }

  const ymLookups = await loadClientYmLookups_(sbCtx, supabase);
  const { data: ogItems } = await supabase
    .from("pulse_outgoing_items")
    .select("*")
    .eq("client_id", sbCtx.clientId)
    .gte("sheet_row_num", 13)
    .lte("sheet_row_num", 229)
    .order("sheet_row_num", { ascending: true });

  for (const item of ogItems || []) {
    const sheetRow = Number(item.sheet_row_num);
    if (sheetRow > 111 && sheetRow < 124) continue;
    const categoryName = String(item.name || item.raw_scalars?.["1"] || jobName || "").trim();
    for (const [colStr, note] of Object.entries(item.cell_notes || {})) {
      const colIdx = parseInt(colStr, 10);
      if (Number.isNaN(colIdx) || colIdx < 6 || !note || !String(note).includes("{App ID:")) continue;
      const parts = parseOutgoingsNotePartsLocal_(note);
      const matchedBlock = parts.blocks.find((b) => String(b.appId || "").trim().toLowerCase() === cleanTargetRef);
      if (matchedBlock) {
        const remainingBlocks = parts.blocks.filter((b) => String(b.appId || "").trim().toLowerCase() !== cleanTargetRef);
        const colLetter = colIdxToLetter_(colIdx);
        const ym = ymLookups.Outgoings.colToYm.get(colIdx) || "";
        const monthLabel = ym ? formatOutgoingsHeaderLabel_([], colIdx, ym) : colLetter;
        return {
          handled: true,
          payload: {
            success: true,
            found: true,
            locationType: "outgoings",
            outgoingItemUuid: item.id,
            periodYm: ym,
            sheetRow,
            colLetter,
            categoryName: categoryName || String(jobName || "Overheads").trim(),
            monthLabel: monthLabel || colLetter,
            topNote: parts.topNote || "",
            remainingBlocks,
            removedBlock: matchedBlock,
          },
        };
      }
    }
  }

  return {
    handled: true,
    payload: {
      success: true,
      found: false,
      message: `Expense reference "${expRef}" was not found in Pulse.`,
    },
  };
}

// ============================================================================
// NB TO FIND DIRECT WRITERS
// ============================================================================

export async function saveNBToFindSettingsDirect({
  clientName,
  clientSheetId,
  useTargets,
  useBudgetForIncomeTargets,
  directCostsPercentage,
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "inputs")) return { handled: false };

  const supabase = getSupabaseAdmin();
  const { data: existing, error: fetchErr } = await supabase
    .from("pulse_nb_to_find")
    .select("*")
    .eq("client_id", sbCtx.clientId)
    .maybeSingle();
  if (fetchErr) throw new Error(`Failed loading NBtoFind record: ${fetchErr.message}`);
  if (!existing?.id) return { handled: false };

  const rawCells = existing.raw_cells && typeof existing.raw_cells === "object" ? { ...existing.raw_cells } : {};
  const customFormulas = existing.custom_formulas && typeof existing.custom_formulas === "object" ? { ...existing.custom_formulas } : {};
  let updated = 0;

  let nextUseTargets = existing.use_targets || "No";
  if (useTargets !== undefined) {
    nextUseTargets = useTargets === "Yes" || useTargets === true ? "Yes" : "No";
    applyNormalizedCellWrite_(rawCells, customFormulas, "8:0", "NBtoFind", 8, 0, nextUseTargets);
    updated++;
  }

  let nextUseBudget = existing.use_budget_for_targets || "No";
  if (useBudgetForIncomeTargets !== undefined) {
    nextUseBudget = useBudgetForIncomeTargets === "Yes" || useBudgetForIncomeTargets === true ? "Yes" : "No";
    applyNormalizedCellWrite_(rawCells, customFormulas, "11:0", "NBtoFind", 11, 0, nextUseBudget);
    updated++;
  }

  let nextDcPct = existing.direct_costs_pct || "0%";
  if (directCostsPercentage !== undefined) {
    const pctNum = parseFloat(String(directCostsPercentage ?? "").replace(/%/g, "").trim());
    nextDcPct = Number.isFinite(pctNum) ? `${Math.max(0, Math.min(100, pctNum))}%` : "0%";
    applyNormalizedCellWrite_(rawCells, customFormulas, "20:0", "NBtoFind", 20, 0, nextDcPct);
    updated++;
  }

  if (updated === 0) return { handled: true, success: true, updated: 0 };

  const ymLookups = await loadClientYmLookups_(sbCtx, supabase).catch(() => null);
  const splitNb = splitEntityFormulasAndNotes({
    entityType: "nb_to_find",
    record: {
      custom_formulas: customFormulas,
      cell_notes: existing.cell_notes || {},
    },
    tabName: "NBtoFind",
    colToYm: ymLookups?.NBtoFind?.colToYm,
  });

  const { error } = await supabase
    .from("pulse_nb_to_find")
    .update({
      use_targets: nextUseTargets,
      use_budget_for_targets: nextUseBudget,
      direct_costs_pct: nextDcPct,
      raw_cells: rawCells,
      custom_formulas: customFormulas,
      field_formulas: splitNb.fieldFormulas,
      field_notes: splitNb.fieldNotes,
    })
    .eq("id", existing.id);
  if (error) throw new Error(`Failed updating NBtoFind settings: ${error.message}`);

  await commitDirectRelationalProjectionToEngine_(sbCtx, ["NBtoFind"]);
  return { handled: true, success: true, updated };
}

export async function saveNBToFindMonthlyValuesDirect({
  clientName,
  clientSheetId,
  sheetRow,
  fieldKey = null,
  monthlyValues,
  cellNotes,
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "inputs")) return { handled: false };

  const FIELD_TO_ROW = {
    manual_revenue_targets: 3,
    manual_direct_costs: 5,
    total_income_targets: 10,
    use_nb_flags: 25,
  };
  let rowNum = parseInt(sheetRow, 10);
  if (![3, 5, 10, 25].includes(rowNum) && fieldKey && FIELD_TO_ROW[String(fieldKey).trim()]) {
    rowNum = FIELD_TO_ROW[String(fieldKey).trim()];
  }
  if (![3, 5, 10, 25].includes(rowNum)) {
    throw new Error("Invalid NB to find entry specified.");
  }

  const supabase = getSupabaseAdmin();
  const [{ data: existing, error: fetchErr }, ymLookups] = await Promise.all([
    supabase
      .from("pulse_nb_to_find")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .maybeSingle(),
    loadClientYmLookups_(sbCtx, null).catch(() => null),
  ]);
  if (fetchErr) throw new Error(`Failed loading NBtoFind record: ${fetchErr.message}`);
  if (!existing?.id) return { handled: false };

  const nbtfYmToCol = ymLookups?.NBtoFind?.ymToCol || new Map();
  const nbtfColToYm = ymLookups?.NBtoFind?.colToYm || new Map();

  const rawCells = existing.raw_cells && typeof existing.raw_cells === "object" ? { ...existing.raw_cells } : {};
  const customFormulas = existing.custom_formulas && typeof existing.custom_formulas === "object" ? { ...existing.custom_formulas } : {};
  const notesMap = existing.cell_notes && typeof existing.cell_notes === "object" ? { ...existing.cell_notes } : {};

  const revTargets = existing.manual_revenue_targets && typeof existing.manual_revenue_targets === "object" ? { ...existing.manual_revenue_targets } : {};
  const manualDc = existing.manual_direct_costs && typeof existing.manual_direct_costs === "object" ? { ...existing.manual_direct_costs } : {};
  const incTargets = existing.total_income_targets && typeof existing.total_income_targets === "object" ? { ...existing.total_income_targets } : {};
  const useNbFlags = existing.use_nb_flags && typeof existing.use_nb_flags === "object" ? { ...existing.use_nb_flags } : {};

  const r0 = rowNum - 1;
  let updated = 0;
  let notesUpdated = 0;

  if (monthlyValues && typeof monthlyValues === "object") {
    for (const [colOrYm, val] of Object.entries(monthlyValues)) {
      const colIdx = resolveMonthlyColIdx_(colOrYm, nbtfYmToCol);
      if (Number.isNaN(colIdx) || !NBTF_MONTHLY_COL_SET.has(colIdx)) continue;
      const cleanVal =
        rowNum === 25
          ? (val === "Yes" || val === true ? "Yes" : val === "No" || val === false ? "No" : "")
          : sanitizeFormulaInput(String(val ?? "").trim());
      const res = applyNormalizedCellWrite_(rawCells, customFormulas, `${r0}:${colIdx}`, "NBtoFind", r0, colIdx, cleanVal);
      const targetMonthlyObj =
        rowNum === 3 ? revTargets : rowNum === 5 ? manualDc : rowNum === 10 ? incTargets : useNbFlags;
      if (res.value === "" && !res.formula) delete targetMonthlyObj[String(colIdx)];
      else targetMonthlyObj[String(colIdx)] = res.value;
      updated++;
    }
  }

  if (cellNotes && typeof cellNotes === "object") {
    for (const [colOrYm, noteVal] of Object.entries(cellNotes)) {
      const colIdx = resolveMonthlyColIdx_(colOrYm, nbtfYmToCol);
      if (Number.isNaN(colIdx) || !NBTF_MONTHLY_COL_SET.has(colIdx)) continue;
      const cleanNote = String(noteVal ?? "");
      if (cleanNote) notesMap[`${r0}:${colIdx}`] = cleanNote;
      else delete notesMap[`${r0}:${colIdx}`];
      notesUpdated++;
    }
  }

  if (updated === 0 && notesUpdated === 0) {
    return { handled: true, success: true, updated: 0 };
  }

  const splitNb = splitEntityFormulasAndNotes({
    entityType: "nb_to_find",
    record: { custom_formulas: customFormulas, cell_notes: notesMap },
    tabName: "NBtoFind",
    colToYm: nbtfColToYm,
  });

  const { error } = await supabase
    .from("pulse_nb_to_find")
    .update({
      manual_revenue_targets: revTargets,
      manual_direct_costs: manualDc,
      total_income_targets: incTargets,
      use_nb_flags: useNbFlags,
      ym_manual_revenue_targets: convertColMapToYmMap(revTargets, nbtfColToYm),
      ym_manual_direct_costs: convertColMapToYmMap(manualDc, nbtfColToYm),
      ym_total_income_targets: convertColMapToYmMap(incTargets, nbtfColToYm),
      ym_use_nb_flags: convertColMapToYmMap(useNbFlags, nbtfColToYm),
      raw_cells: rawCells,
      custom_formulas: customFormulas,
      cell_notes: notesMap,
      field_formulas: splitNb.fieldFormulas,
      field_notes: splitNb.fieldNotes,
    })
    .eq("id", existing.id);
  if (error) throw new Error(`Failed updating NBtoFind values: ${error.message}`);

  await commitDirectRelationalProjectionToEngine_(sbCtx, ["NBtoFind"], {
    notesChangedTabs: notesUpdated > 0 ? ["NBtoFind"] : [],
  });
  return { handled: true, success: true, sheetRow: rowNum, updated };
}

// ============================================================================
// CASH & BANK BREAKDOWNS DIRECT WRITERS
// ============================================================================

export async function saveCashBatchDirect({
  clientName,
  clientSheetId,
  updates = [],
  cellNotes = [],
  isAdmin = true,
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "inputs")) return { handled: false };

  if ((!Array.isArray(updates) || updates.length === 0) && (!Array.isArray(cellNotes) || cellNotes.length === 0)) {
    return { handled: true, success: true, savedValuesCount: 0, savedNotesCount: 0, clientName: sbCtx.clientName };
  }

  const supabase = getSupabaseAdmin();
  const [bpResp, adjResp] = await Promise.all([
    getLiveClientTabGrid_(sbCtx, "Cash"),
    supabase.from("pulse_cash_adjustments").select("*").eq("client_id", sbCtx.clientId),
  ]);
  if (adjResp.error) throw new Error(`Failed loading Cash adjustments: ${adjResp.error.message}`);

  const cashVGrid = Array.isArray(bpResp?.data?.values_grid) ? bpResp.data.values_grid : [];
  const headerRow = Array.isArray(cashVGrid[0]) ? cashVGrid[0] : [];
  const headerColMap = parseMonthlyHeaderColMap_(headerRow);
  const rowByLineKey = new Map();
  for (let r = 1; r < cashVGrid.length; r++) {
    const label = String(cashVGrid[r]?.[0] ?? "").trim().toLowerCase();
    if (!label) continue;
    const rowNum1 = r + 1;
    const tblPrefix = rowNum1 >= 40 ? "t2:" : "t1:";
    if (!rowByLineKey.has(`${tblPrefix}${label}`)) {
      rowByLineKey.set(`${tblPrefix}${label}`, rowNum1);
    }
    if (!rowByLineKey.has(label)) {
      rowByLineKey.set(label, rowNum1);
    }
  }

  const resolveCashTarget = (item, maxRow) => {
    let rowNum = parseInt(item?.sheetRow, 10);
    if (!Number.isInteger(rowNum) || rowNum < 1 || rowNum > maxRow) {
      const lk = String(item?.lineKey || "").trim().toLowerCase();
      rowNum = lk && rowByLineKey.has(lk) ? rowByLineKey.get(lk) : NaN;
    }
    let colIdx = NaN;
    if (item?.colIdx !== undefined && item?.colIdx !== null && item?.colIdx !== "") {
      colIdx = parseInt(item.colIdx, 10);
    } else if (item?.monthKey && headerColMap.byMonthKey.has(String(item.monthKey).trim())) {
      colIdx = headerColMap.byMonthKey.get(String(item.monthKey).trim());
    } else if (item?.colLetter) {
      colIdx = colLetterToNum(item.colLetter) - 1;
    }
    return { rowNum, colIdx };
  };

  const validValues = [];
  for (const up of updates || []) {
    const { rowNum, colIdx } = resolveCashTarget(up, 500);
    if (!Number.isInteger(rowNum) || rowNum < 1 || rowNum > 500 || !Number.isInteger(colIdx) || colIdx < 0 || colIdx > 100) {
      continue;
    }
    if (!isCashCellEditable(rowNum, colIdx)) continue;

    let cleanVal = sanitizeCashAdjustmentInput(String(up?.value ?? "").trim());
    if (!isAdmin && typeof cleanVal === "string" && cleanVal.startsWith("=")) {
      const evaluated = evaluateSafeArithmetic(cleanVal);
      const resolved =
        typeof evaluated === "number" && Number.isFinite(evaluated)
          ? Math.round(evaluated * 100) / 100
          : null;
      cleanVal = resolved !== null ? resolved : sanitizeFormulaInput(cleanVal.replace(/^=+/, ""));
    }
    validValues.push({ rowNum, colIdx, value: cleanVal });
  }

  const validNotes = [];
  for (const cn of cellNotes || []) {
    const { rowNum, colIdx } = resolveCashTarget(cn, 500);
    if (!Number.isInteger(rowNum) || rowNum < 2 || rowNum > 500 || !Number.isInteger(colIdx) || colIdx < 1 || colIdx > 36) {
      continue;
    }
    validNotes.push({ rowNum, colIdx, note: String(cn?.note ?? "") });
  }

  if (validValues.length === 0 && validNotes.length === 0) {
    return { handled: true, success: true, savedValuesCount: 0, savedNotesCount: 0, clientName: sbCtx.clientName };
  }

  const existingByKey = new Map();
  for (const row of adjResp.data || []) {
    existingByKey.set(`${row.sheet_row_num}:${row.sheet_col_idx}`, row);
  }

  const pendingByKey = new Map();
  const getOrInitAdj = (rowNum, colIdx) => {
    const key = `${rowNum}:${colIdx}`;
    if (pendingByKey.has(key)) return pendingByKey.get(key);
    const ex = existingByKey.get(key);
    const derivedYm = parseHeaderYearMonth_(headerRow[colIdx]);
    const derivedLineKey = String(cashVGrid[rowNum - 1]?.[0] ?? "").trim();
    const entry = ex
      ? {
        ...ex,
        ...(derivedYm ? { period_ym: derivedYm } : {}),
        ...(derivedLineKey ? { line_key: derivedLineKey } : {}),
      }
      : {
        client_id: sbCtx.clientId,
        client_name: sbCtx.clientName,
        sheet_row_num: rowNum,
        sheet_col_idx: colIdx,
        period_ym: derivedYm,
        line_key: derivedLineKey,
        numeric_value: null,
        raw_value: null,
        formula: "",
        cell_note: "",
      };
    pendingByKey.set(key, entry);
    return entry;
  };

  for (const vItem of validValues) {
    const rec = getOrInitAdj(vItem.rowNum, vItem.colIdx);
    const tmpValObj = {};
    const tmpFormObj = {};
    const norm = applyNormalizedCellWrite_(tmpValObj, tmpFormObj, "v", "Cash", vItem.rowNum - 1, vItem.colIdx, vItem.value);
    if (norm.formula) {
      rec.formula = norm.formula;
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
      rec.raw_value = norm.value === "" ? null : norm.value;
      rec.numeric_value = norm.value === "" ? null : parseNullableNumeric_(norm.value);
    }
  }

  for (const nItem of validNotes) {
    const rec = getOrInitAdj(nItem.rowNum, nItem.colIdx);
    rec.cell_note = nItem.note;
  }

  const toDeleteIds = [];
  const toUpsert = [];
  const toInsert = [];
  for (const rec of pendingByKey.values()) {
    const hasVal = rec.raw_value !== null && rec.raw_value !== "" && rec.raw_value !== undefined;
    const hasForm = Boolean(rec.formula);
    const hasNote = Boolean(rec.cell_note);
    if (!hasVal && !hasForm && !hasNote) {
      if (rec.id) toDeleteIds.push(rec.id);
    } else if (rec.id) {
      toUpsert.push(rec);
    } else {
      toInsert.push(rec);
    }
  }

  if (toDeleteIds.length > 0) {
    const { error } = await supabase.from("pulse_cash_adjustments").delete().in("id", toDeleteIds);
    if (error) throw new Error(`Failed deleting cleared Cash rows: ${error.message}`);
  }
  if (toUpsert.length > 0) {
    const { error } = await supabase.from("pulse_cash_adjustments").upsert(toUpsert, { onConflict: "id" });
    if (error) throw new Error(`Failed upserting Cash adjustments: ${error.message}`);
  }
  if (toInsert.length > 0) {
    const { error } = await supabase.from("pulse_cash_adjustments").insert(toInsert);
    if (error) throw new Error(`Failed inserting Cash adjustments: ${error.message}`);
  }

  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Cash"], {
    notesChangedTabs: validNotes.length > 0 ? ["Cash"] : [],
  });

  // Delete stale bank-account breakdowns when Row 36 is edited directly via saveCashBatchDirect
  const row36Cols = validValues.filter((v) => v.rowNum === 36);
  if (row36Cols.length > 0) {
    for (const u of row36Cols) {
      const mKey = parseHeaderYearMonth_(headerRow[u.colIdx]);
      if (mKey) {
        await deleteClientCashBankBreakdownMonth({
          clientName: sbCtx.clientName,
          monthKey: mKey,
          updatedBy: "System",
        }).catch(() => { });
      }
    }
  }

  return {
    handled: true,
    success: true,
    savedValuesCount: validValues.length,
    savedNotesCount: validNotes.length,
    clientName: sbCtx.clientName,
    masterSheetId: sbCtx.masterSheetId,
  };
}

export async function saveCashBankBreakdownDirect({
  clientName,
  clientSheetId,
  monthKey,
  accounts = [],
  clear = false,
  userEmail,
}) {
  const cleanMonth = String(monthKey || "").trim();
  if (!/^\d{4}-\d{2}$/.test(cleanMonth)) {
    throw new Error("Invalid monthKey: expected YYYY-MM format.");
  }
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "inputs")) return { handled: false };

  const supabase = getSupabaseAdmin();
  const [cashBpResp, kiBpResp] = await Promise.all([
    getLiveClientTabGrid_(sbCtx, "Cash"),
    getLiveClientTabGrid_(sbCtx, "KeyInfo"),
  ]);

  const cashVGrid = Array.isArray(cashBpResp?.data?.values_grid) ? cashBpResp.data.values_grid : [];
  const hdrRow = Array.isArray(cashVGrid[0]) ? cashVGrid[0] : [];
  const { byMonthKey } = parseMonthlyHeaderColMap_(hdrRow);
  const targetColIdx = byMonthKey.get(cleanMonth) ?? -1;
  if (targetColIdx < 1 || targetColIdx > 36) {
    throw new Error(`Month "${cleanMonth}" was not found on the Cash tab.`);
  }

  const currencyRaw = String(kiBpResp?.data?.values_grid?.[16]?.[1] || "GBP").trim().toUpperCase();
  const currencySymbol = currencyRaw === "USD" ? "$" : currencyRaw === "EUR" ? "€" : "£";

  const cleanAccounts = sanitizeBreakdownAccounts(accounts);
  const shouldClear = Boolean(clear) || cleanAccounts.length === 0;
  const colLetter = colIdxToLetter_(targetColIdx);

  if (shouldClear) {
    await saveCashBatchDirect({
      clientName: sbCtx.clientName,
      clientSheetId,
      updates: [{ sheetRow: 36, colIdx: targetColIdx, colLetter, value: "" }],
      cellNotes: [],
      isAdmin: true,
    });
    await deleteClientCashBankBreakdownMonth({
      clientName: sbCtx.clientName,
      monthKey: cleanMonth,
      updatedBy: userEmail || "System",
    });
    return {
      handled: true,
      success: true,
      cleared: true,
      monthKey: cleanMonth,
      colIdx: targetColIdx,
      total: null,
      numericValue: null,
      formattedValue: "",
      bankBreakdown: null,
      clientName: sbCtx.clientName,
      masterSheetId: sbCtx.masterSheetId,
    };
  }

  const total = Math.round(cleanAccounts.reduce((s, a) => s + a.amount, 0) * 100) / 100;
  const sheetCellValue = buildRow36FormulaFromAccounts(cleanAccounts);
  await saveCashBatchDirect({
    clientName: sbCtx.clientName,
    clientSheetId,
    updates: [{ sheetRow: 36, colIdx: targetColIdx, colLetter, value: sheetCellValue }],
    cellNotes: [],
    isAdmin: true,
  });

  const savedEntry = await saveClientCashBankBreakdownMonth({
    clientName: sbCtx.clientName,
    monthKey: cleanMonth,
    accounts: cleanAccounts,
    total,
    source: "pma_cash_edit",
    basis: "manual",
    updatedBy: userEmail || "System",
  });

  return {
    handled: true,
    success: true,
    cleared: false,
    monthKey: cleanMonth,
    colIdx: targetColIdx,
    total,
    numericValue: total,
    formattedValue: universalFormatMoney(total, 0, currencySymbol, ","),
    bankBreakdown: {
      monthKey: cleanMonth,
      source: savedEntry.source,
      basis: savedEntry.basis,
      accounts: cleanAccounts,
      total,
      matchesCell: true,
      cellTotal: total,
      labelsInferred: false,
      updatedAt: savedEntry.updatedAt,
    },
    clientName: sbCtx.clientName,
    masterSheetId: sbCtx.masterSheetId,
  };
}

export async function saveCashCellNoteDirect({
  clientName,
  clientSheetId,
  sheetRow,
  colIdx,
  colLetter,
  lineKey = null,
  monthKey = null,
  note = "",
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "inputs")) return { handled: false };

  let rowNum = parseInt(sheetRow, 10);
  let finalColIdx =
    colIdx !== undefined && colIdx !== null && colIdx !== ""
      ? parseInt(colIdx, 10)
      : colLetter
      ? colLetterToNum(colLetter) - 1
      : NaN;

  if ((!Number.isInteger(rowNum) && lineKey) || (!Number.isInteger(finalColIdx) && monthKey)) {
    const bpResp = await getLiveClientTabGrid_(sbCtx, "Cash");
    const cashVGrid = Array.isArray(bpResp?.data?.values_grid) ? bpResp.data.values_grid : [];
    if (!Number.isInteger(rowNum) && lineKey) {
      const targetLk = String(lineKey).trim().toLowerCase();
      const reqTbl = targetLk.startsWith("t2:") ? 2 : targetLk.startsWith("t1:") ? 1 : 0;
      const bareLk = targetLk.replace(/^t[12]:/, "");
      for (let r = 1; r < cashVGrid.length; r++) {
        const rowNum1 = r + 1;
        if (reqTbl === 1 && rowNum1 >= 40) continue;
        if (reqTbl === 2 && rowNum1 < 40) continue;
        if (String(cashVGrid[r]?.[0] ?? "").trim().toLowerCase() === bareLk) {
          rowNum = rowNum1;
          break;
        }
      }
    }
    if (!Number.isInteger(finalColIdx) && monthKey) {
      const hdrMap = parseMonthlyHeaderColMap_(Array.isArray(cashVGrid[0]) ? cashVGrid[0] : []);
      if (hdrMap.byMonthKey.has(String(monthKey).trim())) {
        finalColIdx = hdrMap.byMonthKey.get(String(monthKey).trim());
      }
    }
  }

  if (!Number.isInteger(rowNum) || rowNum < 1 || rowNum > 100) {
    throw new Error("Invalid Cash row index: must be an integer between 1 and 100.");
  }
  if (!Number.isInteger(finalColIdx) || finalColIdx < 1 || finalColIdx > 40) {
    throw new Error("Notes can only be added between Column B and Column AO (column index 1 to 40).");
  }
  // `pulse_cash_adjustments` covers rows 1..76, cols 1..36; fallback to grid if outside
  if (rowNum > 76 || finalColIdx > 36) return { handled: false };

  const finalColLetter = colIdxToLetter_(finalColIdx);
  const cleanNote = String(note ?? "");
  await saveCashBatchDirect({
    clientName: sbCtx.clientName,
    clientSheetId,
    updates: [],
    cellNotes: [{ sheetRow: rowNum, colIdx: finalColIdx, colLetter: finalColLetter, lineKey, monthKey, note: cleanNote }],
    isAdmin: true,
  });

  return {
    handled: true,
    success: true,
    cellRef: `${finalColLetter}${rowNum}`,
    sheetRow: rowNum,
    colIdx: finalColIdx,
    note: cleanNote,
    clientName: sbCtx.clientName,
    masterSheetId: sbCtx.masterSheetId,
  };
}

// ============================================================================
// JOBS, INVOICES & EXPENSE SLOTS DIRECT WRITERS
// ============================================================================

export async function markPipelineCopiedDirect({ clientSheetId, pipelineRow, jobUuid = null, clientName }) {
  const parsedPipeRow = parseInt(pipelineRow, 10);
  if (!clientSheetId || (!jobUuid && (Number.isNaN(parsedPipeRow) || parsedPipeRow < 2 || parsedPipeRow > 5000))) {
    throw Object.assign(new Error("Missing or invalid clientSheetId or pipelineRow"), { statusCode: 400 });
  }
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "jobs")) return { handled: false };

  const supabase = getSupabaseAdmin();
  let job = null;
  if (jobUuid && UUID_REGEX.test(String(jobUuid))) {
    const { data, error } = await supabase
      .from("pulse_jobs")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("id", jobUuid)
      .maybeSingle();
    if (error) throw new Error(`Failed loading Pipeline job ${jobUuid}: ${error.message}`);
    job = data;
  }
  if (!job && !Number.isNaN(parsedPipeRow) && parsedPipeRow >= 2) {
    const { data, error: fetchErr } = await supabase
      .from("pulse_jobs")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("tab_type", "pipeline")
      .eq("sheet_row_num", parsedPipeRow)
      .maybeSingle();
    if (fetchErr) throw new Error(`Failed loading Pipeline row ${parsedPipeRow}: ${fetchErr.message}`);
    job = data;
  }
  if (!job?.id) return { handled: false };

  const rawScalars = job.raw_scalars && typeof job.raw_scalars === "object" ? { ...job.raw_scalars } : {};
  const customFormulas = job.custom_formulas && typeof job.custom_formulas === "object" ? { ...job.custom_formulas } : {};
  rawScalars["107"] = "Yes";
  delete customFormulas["0:107"];

  const split = splitEntityFormulasAndNotes({
    entityType: "job",
    record: { ...job, custom_formulas: customFormulas },
    tabName: "Pipeline",
  });

  const { error } = await supabase
    .from("pulse_jobs")
    .update({
      copied_to_confirmed: "Yes",
      raw_scalars: rawScalars,
      custom_formulas: customFormulas,
      field_formulas: split.fieldFormulas,
      field_notes: split.fieldNotes,
    })
    .eq("id", job.id);
  if (error) throw new Error(`Failed updating Pipeline DD${job.sheet_row_num || parsedPipeRow}: ${error.message}`);

  await syncJobBridgeLayoutAfterDirectWrite(supabase, sbCtx, { tabName: "Pipeline", jobId: job.id, repackSlots: false });
  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Pipeline"]);
  return { handled: true, success: true };
}

function applySimpleJobScalarField_({ job, tabName, colLetters, colIdx, safeValue, rowOffset }) {
  const customFormulas = job.custom_formulas && typeof job.custom_formulas === "object" ? { ...job.custom_formulas } : {};
  const rawScalars = job.raw_scalars && typeof job.raw_scalars === "object" ? { ...job.raw_scalars } : {};
  const extraFields = job.extra_fields && typeof job.extra_fields === "object" ? { ...job.extra_fields } : {};

  if (isFormulaStr_(customFormulas[`${rowOffset}:${colIdx}`])) {
    return { canApply: false };
  }

  let normalizedInput = safeValue;
  if (colLetters === "AN") {
    normalizedInput = normalizeLikelihoodInput(safeValue);
  }
  const tmpTarget = {};
  const tmpForm = { ...customFormulas };
  applyNormalizedCellWrite_(tmpTarget, tmpForm, "v", tabName, job.sheet_row_num - 1 + rowOffset, colIdx, normalizedInput);
  const storedVal = Object.prototype.hasOwnProperty.call(tmpTarget, "v") ? tmpTarget.v : "";

  if (rowOffset === 0) {
    if (storedVal === "") delete rawScalars[String(colIdx)];
    else rawScalars[String(colIdx)] = storedVal;
  } else {
    const k = `${rowOffset}:${colIdx}`;
    if (storedVal === "") delete extraFields[k];
    else extraFields[k] = storedVal;
  }

  const patch = { raw_scalars: rawScalars, extra_fields: extraFields };
  if (rowOffset === 0) {
    if (colLetters === "A") patch.customer_name = String(storedVal ?? "").trim();
    else if (colLetters === "B") patch.job_name = String(storedVal ?? "").trim();
    else if (colLetters === "C") patch.project_code = String(storedVal ?? "").trim();
    else if (colLetters === "D") patch.date_confirmed = formatExcelSerialOrDateText_(storedVal);
    else if (colLetters === "E") patch.lead_source = String(storedVal ?? "").trim();
    else if (colLetters === "AI") patch.vat_applicable = String(storedVal ?? "").trim();
    else if (colLetters === "AK") patch.product_line = String(storedVal ?? "").trim();
    else if (colLetters === "AN") patch.likelihood_pct = parseNullableNumeric_(storedVal);
    else if (colLetters === "DD") patch.copied_to_confirmed = String(storedVal ?? "").trim();
  }

  return { canApply: true, patch, storedVal };
}

export async function updateJobFieldDirect({
  clientSheetId,
  clientName,
  tabName,
  targetCol,
  targetRow,
  jobUuid = null,
  safeValue,
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "jobs")) return { handled: false };

  const colDef = SIMPLE_JOB_SCALAR_COLS.get(targetCol);
  if (!colDef || !targetRow) return { handled: false };

  const tabType = tabName === "Pipeline" ? "pipeline" : "confirmed";
  const supabase = getSupabaseAdmin();
  let anchor = null;
  if (jobUuid) {
    anchor = await resolveAuthoritativeJobAnchor({
      spreadsheetId: clientSheetId,
      clientName: sbCtx.clientName,
      jobUuid,
      expectedTabName: tabName,
      fallbackRowNum: targetRow,
    });
  }

  let job = null;
  if (anchor?.resolved && anchor.jobUuid) {
    const { data } = await supabase
      .from("pulse_jobs")
      .select("*")
      .eq("id", anchor.jobUuid)
      .eq("client_id", sbCtx.clientId)
      .maybeSingle();
    job = data;
  } else {
    const { data: candidates } = await supabase
      .from("pulse_jobs")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("tab_type", tabType)
      .lte("sheet_row_num", targetRow)
      .order("sheet_row_num", { ascending: false })
      .limit(1);
    const cand = candidates?.[0];
    if (cand && targetRow <= cand.sheet_row_num + Math.max(0, cand.sheet_child_row_count || 0)) {
      job = cand;
    }
  }
  if (!job?.id) return { handled: false };

  // JobCosting Col AN may redirect to J if AN is a likelihood formula — fall back to existing
  if (job.is_job_costing && targetCol === "AN" && isJobCostingColJLikelihoodFormula(job.custom_formulas?.["0:39"])) {
    return { handled: false };
  }

  const rowOffset = targetRow - Number(job.sheet_row_num);
  if (rowOffset < 0 || rowOffset > Math.max(0, Number(job.sheet_child_row_count) || 0)) {
    return { handled: false };
  }

  const applied = applySimpleJobScalarField_({
    job,
    tabName,
    colLetters: targetCol,
    colIdx: colDef.colIdx,
    safeValue,
    rowOffset,
  });
  if (!applied.canApply) return { handled: false };

  // Mirror legacy group VAT broadcast when AI updated on parent row
  if (targetCol === "AI" && rowOffset === 0 && (Number(job.sheet_child_row_count) || 0) > 0) {
    const nextExtra = { ...(applied.patch.extra_fields || {}) };
    for (let off = 1; off <= Number(job.sheet_child_row_count); off++) {
      if (isFormulaStr_(job.custom_formulas?.[`${off}:34`])) return { handled: false };
      if (applied.storedVal === "") delete nextExtra[`${off}:34`];
      else nextExtra[`${off}:34`] = applied.storedVal;
    }
    applied.patch.extra_fields = nextExtra;
  }

  const jobSplit = splitEntityFormulasAndNotes({
    entityType: "job",
    record: { ...job, ...applied.patch },
    tabName,
  });
  applied.patch.field_formulas = jobSplit.fieldFormulas;
  applied.patch.field_notes = jobSplit.fieldNotes;

  const { error } = await supabase.from("pulse_jobs").update(applied.patch).eq("id", job.id);
  if (error) throw new Error(`Failed updating job field ${targetCol}: ${error.message}`);

  // Keep `pulse_retainer_periods` synchronized when customer_name, job_name, or VAT changes on parent row
  if (rowOffset === 0 && (targetCol === "A" || targetCol === "B" || targetCol === "AI")) {
    const { data: retPeriods } = await supabase
      .from("pulse_retainer_periods")
      .select("id, metadata")
      .eq("client_id", sbCtx.clientId)
      .eq("job_id", job.id)
      .then((r) => (r.error ? { data: [] } : r))
      .catch(() => ({ data: [] }));
    if (Array.isArray(retPeriods) && retPeriods.length > 0) {
      await Promise.all(
        retPeriods.map((rp) => {
          const patch = {};
          if (targetCol === "A") patch.customer_name = applied.patch.customer_name;
          if (targetCol === "B") patch.job_name = applied.patch.job_name;
          if (targetCol === "AI") {
            const nextChildCols = { ...(rp.metadata?.childCols || {}) };
            if (applied.storedVal === "") delete nextChildCols["34"];
            else nextChildCols["34"] = applied.storedVal;
            patch.metadata = { ...(rp.metadata || {}), childCols: nextChildCols };
          }
          return supabase.from("pulse_retainer_periods").update(patch).eq("id", rp.id).eq("client_id", sbCtx.clientId);
        })
      ).catch(() => { });
    }
  }

  await syncJobBridgeLayoutAfterDirectWrite(supabase, sbCtx, { tabName, jobId: job.id, repackSlots: false });
  await commitDirectRelationalProjectionToEngine_(sbCtx, [tabName]);
  return {
    handled: true,
    resolvedClient: sbCtx.clientName,
    resolvedEndClient: job.customer_name || "",
    resolvedJobName: job.job_name || "",
    normalizedVal: safeValue,
  };
}

export async function updateJobFieldsDirect({
  clientSheetId,
  clientName,
  tabName,
  jobUuid = null,
  normalizedUpdates = [],
  hasInvoices = false,
  isRetainer = false,
}) {
  if (hasInvoices || isRetainer || !Array.isArray(normalizedUpdates) || normalizedUpdates.length === 0) {
    return { handled: false };
  }
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "jobs")) return { handled: false };

  // Only handle batch writes when every cell targets simple metadata scalars
  for (const u of normalizedUpdates) {
    if (!SIMPLE_JOB_SCALAR_COLS.has(u?._coord?.colLetters)) {
      return { handled: false };
    }
  }

  const firstRow = normalizedUpdates[0]._coord.rowNum;
  const tabType = tabName === "Pipeline" ? "pipeline" : "confirmed";
  const supabase = getSupabaseAdmin();

  let job = null;
  if (jobUuid) {
    const anchor = await resolveAuthoritativeJobAnchor({
      spreadsheetId: clientSheetId,
      clientName: sbCtx.clientName,
      jobUuid,
      expectedTabName: tabName,
      fallbackRowNum: firstRow,
    });
    if (anchor?.resolved && anchor.jobUuid) {
      const { data } = await supabase
        .from("pulse_jobs")
        .select("*")
        .eq("id", anchor.jobUuid)
        .eq("client_id", sbCtx.clientId)
        .maybeSingle();
      job = data;
    }
  } else {
    const { data } = await supabase
      .from("pulse_jobs")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("tab_type", tabType)
      .eq("sheet_row_num", firstRow)
      .maybeSingle();
    job = data;
  }
  if (!job?.id) return { handled: false };
  if (job.is_job_costing && normalizedUpdates.some((u) => u._coord.colLetters === "AN")) {
    return { handled: false };
  }

  let mutableJob = {
    ...job,
    raw_scalars: job.raw_scalars && typeof job.raw_scalars === "object" ? { ...job.raw_scalars } : {},
    extra_fields: job.extra_fields && typeof job.extra_fields === "object" ? { ...job.extra_fields } : {},
  };
  let mergedPatch = {};

  for (const u of normalizedUpdates) {
    const rowOffset = Number(u._coord.rowNum) - Number(mutableJob.sheet_row_num);
    if (rowOffset < 0 || rowOffset > Math.max(0, Number(mutableJob.sheet_child_row_count) || 0)) {
      return { handled: false };
    }
    const colDef = SIMPLE_JOB_SCALAR_COLS.get(u._coord.colLetters);
    const applied = applySimpleJobScalarField_({
      job: mutableJob,
      tabName,
      colLetters: u._coord.colLetters,
      colIdx: colDef.colIdx,
      safeValue: sanitizeFormulaInput(u.value),
      rowOffset,
    });
    if (!applied.canApply) return { handled: false };
    mutableJob = { ...mutableJob, ...applied.patch };
    mergedPatch = { ...mergedPatch, ...applied.patch };
  }

  const jobSplit = splitEntityFormulasAndNotes({
    entityType: "job",
    record: { ...mutableJob, ...mergedPatch },
    tabName,
  });
  mergedPatch.field_formulas = jobSplit.fieldFormulas;
  mergedPatch.field_notes = jobSplit.fieldNotes;

  const { error } = await supabase.from("pulse_jobs").update(mergedPatch).eq("id", job.id);
  if (error) throw new Error(`Failed updating job fields directly: ${error.message}`);

  if (
    Object.prototype.hasOwnProperty.call(mergedPatch, "customer_name") ||
    Object.prototype.hasOwnProperty.call(mergedPatch, "job_name") ||
    Object.prototype.hasOwnProperty.call(mergedPatch, "vat_applicable")
  ) {
    const { data: retPeriods } = await supabase
      .from("pulse_retainer_periods")
      .select("id, metadata")
      .eq("client_id", sbCtx.clientId)
      .eq("job_id", job.id)
      .then((r) => (r.error ? { data: [] } : r))
      .catch(() => ({ data: [] }));
    if (Array.isArray(retPeriods) && retPeriods.length > 0) {
      await Promise.all(
        retPeriods.map((rp) => {
          const patch = {};
          if (Object.prototype.hasOwnProperty.call(mergedPatch, "customer_name")) patch.customer_name = mergedPatch.customer_name;
          if (Object.prototype.hasOwnProperty.call(mergedPatch, "job_name")) patch.job_name = mergedPatch.job_name;
          if (Object.prototype.hasOwnProperty.call(mergedPatch, "vat_applicable")) {
            const nextChildCols = { ...(rp.metadata?.childCols || {}) };
            nextChildCols["34"] = mergedPatch.vat_applicable;
            patch.metadata = { ...(rp.metadata || {}), childCols: nextChildCols };
          }
          return supabase.from("pulse_retainer_periods").update(patch).eq("id", rp.id).eq("client_id", sbCtx.clientId);
        })
      ).catch(() => { });
    }
  }

  await syncJobBridgeLayoutAfterDirectWrite(supabase, sbCtx, { tabName, jobId: job.id, repackSlots: false });
  await commitDirectRelationalProjectionToEngine_(sbCtx, [tabName]);
  return {
    handled: true,
    resolvedClient: sbCtx.clientName,
    effectiveClient: mutableJob.customer_name || "",
    effectiveJobName: mutableJob.job_name || "",
  };
}

export async function addNewJobDirect({
  clientSheetId,
  clientName,
  targetTab,
  jobData,
  defaultDaysToPay = 30,
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "jobs")) return { handled: false };

  const invArrRaw = Array.isArray(jobData?.invoices) ? jobData.invoices : [];
  const expArrRaw = Array.isArray(jobData?.expenses) ? jobData.expenses : [];
  const isRetainer = String(jobData?.projectRetainer || "").trim().toLowerCase() === "retainer";
  // Delegate retainers and uneven splits to specialized handlers; support unlimited 1:N invoices/expenses here
  if (isRetainer || jobData?.unevenSplit || jobData?.splitStr) {
    return { handled: false };
  }

  const invArr = [...invArrRaw].sort((a, b) => {
    const ap = isPlaceholderInvoice(a?.invoiceNo, a?.status) ? 1 : 0;
    const bp = isPlaceholderInvoice(b?.invoiceNo, b?.status) ? 1 : 0;
    return ap - bp;
  });
  const expArr = [...expArrRaw];

  const supabase = getSupabaseAdmin();
  const { data: bp } = await getLiveClientTabGrid_(sbCtx, targetTab);
  const headerRow = Array.isArray(bp?.values_grid?.[0]) ? bp.values_grid[0] : [];
  if (headerRow.length === 0 || isJobCostingStyle({ headers: headerRow })) {
    return { handled: false };
  }

  const tabType = targetTab === "Pipeline" ? "pipeline" : "confirmed";
  const isConfTarget = targetTab === "Confirmed";
  const childRowCount = Math.max(
    0,
    invArr.length > 0 ? Math.floor((invArr.length - 1) / 3) : 0,
    expArr.length > 0 ? Math.floor((expArr.length - 1) / 3) : 0
  );
  const allocatedRows = await allocateSheetRowsAtomic(sbCtx, tabType, 1 + childRowCount, 2, 5000);
  const targetRow = allocatedRows[0];
  const r0 = targetRow - 1;

  const formattedDateConf = toSheetDateFormat(jobData.dateConfirmed || jobData.dateAdded || new Date());
  const resolvedStartStr = toSheetDateFormat(jobData.startDate);
  const resolvedEndDate = isNoEndDateSentinel(jobData.endDate) ? NO_END_DATE_SHEET_VALUE : toSheetDateFormat(jobData.endDate);
  const parsedRev = parseFloat(jobData.revenue) || 0;
  const parsedDir = parseFloat(jobData.directCosts) || 0;
  const parsedRechgd = isConfTarget ? Math.round((parseFloat(jobData.rechargedExpenses) || 0) * 100) / 100 : 0;
  const formattedLikelihood =
    targetTab === "Pipeline" ? (normalizeLikelihoodInput(jobData.likelihood) || "50%") : "100%";

  const rawScalars = {};
  const tmpF = {};
  const scalarEntries = [
    [0, sanitizeFormulaInput(jobData.client || "")],
    [1, sanitizeFormulaInput(jobData.jobName || "")],
    [2, sanitizeFormulaInput(jobData.projectCode || "")],
    [3, formattedDateConf],
    [4, sanitizeFormulaInput(jobData.leadSource || "")],
    [32, parsedRev],
    [33, parsedDir],
    [34, sanitizeFormulaInput(jobData.vat || "Yes")],
    [35, sanitizeFormulaInput(jobData.projectRetainer || "Project")],
    [36, sanitizeFormulaInput(jobData.productLine || "")],
    [37, resolvedStartStr],
    [38, resolvedEndDate],
  ];
  if (isConfTarget && jobData.rechargedExpenses !== undefined && String(jobData.rechargedExpenses).trim() !== "") {
    scalarEntries.push([17, parsedRechgd]);
  }
  if (targetTab === "Pipeline" && jobData.likelihood !== undefined && jobData.likelihood !== null && jobData.likelihood !== "") {
    scalarEntries.push([39, formattedLikelihood]);
  }
  for (const [colIdx, val] of scalarEntries) {
    applyNormalizedCellWrite_(rawScalars, tmpF, String(colIdx), targetTab, r0, colIdx, val);
  }

  const jobSplit = splitEntityFormulasAndNotes({
    entityType: "job",
    record: { custom_formulas: tmpF, cell_notes: {} },
    tabName: targetTab,
  });

  const jobPayload = {
    client_id: sbCtx.clientId,
    client_name: sbCtx.clientName,
    tab_type: tabType,
    retainer_series_id: null,
    retainer_period_ym: "",
    sort_order: targetRow,
    sheet_row_num: targetRow,
    sheet_child_row_count: childRowCount,
    customer_name: String(jobData.client || "").trim(),
    job_name: String(jobData.jobName || "").trim(),
    project_code: String(jobData.projectCode || "").trim(),
    lead_owner: "",
    date_confirmed: formattedDateConf,
    lead_source: String(jobData.leadSource || "").trim(),
    uneven_split: "",
    revenue: parsedRev,
    direct_costs: parsedDir,
    recharged_expenses: parsedRechgd,
    vat_applicable: sanitizeFormulaInput(jobData.vat || "Yes"),
    job_type: sanitizeFormulaInput(jobData.projectRetainer || "Project"),
    product_line: sanitizeFormulaInput(jobData.productLine || ""),
    start_date: resolvedStartStr,
    end_date: resolvedEndDate,
    no_end_date: isNoEndDateSentinel(jobData.endDate),
    likelihood_pct: parseNullableNumeric_(formattedLikelihood),
    copied_to_confirmed: "",
    is_job_costing: false,
    raw_scalars: rawScalars,
    custom_formulas: tmpF,
    field_formulas: jobSplit.fieldFormulas,
    extra_fields: {},
    cell_notes: {},
    field_notes: jobSplit.fieldNotes,
  };

  const { data: insertedJob, error: insJobErr } = await supabase
    .from("pulse_jobs")
    .insert(jobPayload)
    .select("*")
    .single();
  if (insJobErr) throw new Error(`Failed inserting new job: ${insJobErr.message}`);

  const clientDefaultDays = Number.isInteger(defaultDaysToPay) && defaultDaysToPay >= 0 && defaultDaysToPay <= 365 ? defaultDaysToPay : 30;
  const invDefs = INVOICE_SLOT_DEFS[targetTab] || INVOICE_SLOT_DEFS.Confirmed;
  const finalInvoicesList = [];
  const invoiceRows = [];

  invArr.forEach((inv, idx) => {
    const rowOffset = Math.floor(idx / 3);
    const slotIndex = idx % 3;
    const def = invDefs[slotIndex];
    if (!def) return;
    const amt = parseFloat(inv.amount) || 0;
    const rechAmt = isConfTarget ? Math.round((parseFloat(inv.ofWhichRechgd) || 0) * 100) / 100 : 0;
    const costMonth = isConfTarget && rechAmt > 0 ? sanitizeFormulaInput(String(inv.costMonth || "").trim()) : "";
    const ref = formatInvoiceRefForSheet(inv.invoiceNo || "");
    const isPhInv = isPlaceholderInvoice(ref, inv.status);
    const sent = toSheetDateFormat(inv.sentDate);
    const parsedDays = parseInt(inv.daysToPay, 10);
    const days = !Number.isNaN(parsedDays) && parsedDays >= 0 ? parsedDays : clientDefaultDays;
    const st = sanitizeFormulaInput(canonicalizeInvoiceStatus(inv.status) || "");
    const rawCells = [];
    const cellArr = isConfTarget
      ? [amt, ref, sent, days, st, rechAmt > 0 ? rechAmt : "", costMonth]
      : def.colCount === 7
        ? [amt, ref, sent, days, st, "", ""]
        : [amt, ref, sent, days, st];
    const tmpObj = {};
    const tmpInvF = {};
    cellArr.forEach((cv, rel) => {
      const n = applyNormalizedCellWrite_(tmpObj, tmpInvF, String(rel), targetTab, r0 + rowOffset, def.startCol + rel, cv);
      rawCells.push(n.value);
    });
    const invSplit = splitEntityFormulasAndNotes({
      entityType: "job_invoice",
      record: { custom_formulas: tmpInvF, cell_notes: {} },
      tabName: targetTab,
    });
    invoiceRows.push({
      job_id: insertedJob.id,
      client_id: sbCtx.clientId,
      client_name: sbCtx.clientName,
      row_offset: rowOffset,
      slot_index: def.slotIndex,
      slot_order: idx,
      amount: amt,
      invoice_ref: ref,
      send_date: sent,
      days_to_pay: days,
      status: st,
      of_which_recharged: rechAmt,
      cost_month: costMonth,
      description: "",
      is_placeholder: isPhInv,
      raw_cells: rawCells,
      custom_formulas: tmpInvF,
      field_formulas: invSplit.fieldFormulas,
      cell_notes: {},
      field_notes: invSplit.fieldNotes,
    });
    finalInvoicesList.push({
      slotNum: slotIndex + 1,
      rowOffset,
      amt,
      ofWhichRechgd: rechAmt,
      costMonth,
      ref,
      sent,
      days,
      st,
    });
  });

  if (invoiceRows.length > 0) {
    const { error: invErr } = await supabase.from("pulse_job_invoices").insert(invoiceRows);
    if (invErr) throw new Error(`Failed inserting job invoices: ${invErr.message}`);
  }

  const finalExpensesList = [];
  const expenseRows = [];
  expArr.forEach((exp, idx) => {
    const rowOffset = Math.floor(idx / 3);
    const slotIndex = idx % 3;
    const def = EXPENSE_SLOT_DEFS[slotIndex];
    if (!def) return;
    const desc = sanitizeFormulaInput(exp.description || "");
    const amt = parseFloat(exp.amount) || 0;
    const vat = sanitizeFormulaInput(exp.vat || "No");
    const dt = toSheetDateFormat(exp.date);
    const parsedExpDays = parseInt(exp.daysToPay, 10);
    const days = !Number.isNaN(parsedExpDays) && parsedExpDays >= 0 ? parsedExpDays : clientDefaultDays;
    const st = sanitizeFormulaInput(canonicalizeExpenseStatus(exp.status || ""));
    const txId = sanitizeFormulaInput(exp.transactionId || "");
    const rawCells = [];
    const tmpObj = {};
    const tmpExpF = {};
    [desc, amt, vat, dt, days, st, txId].forEach((cv, rel) => {
      const n = applyNormalizedCellWrite_(tmpObj, tmpExpF, String(rel), targetTab, r0 + rowOffset, def.startCol + rel, cv);
      rawCells.push(n.value);
    });
    const expSplit = splitEntityFormulasAndNotes({
      entityType: "job_expense",
      record: { custom_formulas: tmpExpF, cell_notes: {} },
      tabName: targetTab,
    });
    expenseRows.push({
      job_id: insertedJob.id,
      client_id: sbCtx.clientId,
      client_name: sbCtx.clientName,
      row_offset: rowOffset,
      slot_index: def.slotIndex,
      slot_order: idx,
      description: desc,
      amount: amt,
      vat_applicable: vat,
      received_date: dt,
      days_to_pay: days,
      status: st,
      external_app_id: txId,
      is_placeholder: false,
      raw_cells: rawCells,
      custom_formulas: tmpExpF,
      field_formulas: expSplit.fieldFormulas,
      cell_notes: {},
      field_notes: expSplit.fieldNotes,
    });
    finalExpensesList.push({
      slotNum: slotIndex + 1,
      rowOffset,
      desc,
      amt,
      vat,
      dt,
      days,
      st,
      txId,
    });
  });

  if (expenseRows.length > 0) {
    const { error: expErr } = await supabase.from("pulse_job_expenses").insert(expenseRows);
    if (expErr) throw new Error(`Failed inserting job expenses: ${expErr.message}`);
  }

  await syncJobBridgeLayoutAfterDirectWrite(supabase, sbCtx, { tabName: targetTab, jobId: insertedJob.id, repackSlots: true });
  await commitDirectRelationalProjectionToEngine_(sbCtx, [targetTab]);

  const totalInvoicedAmt = finalInvoicesList.reduce((sum, i) => sum + (parseFloat(i.amt) || 0), 0);
  const totalExpensesAmt = finalExpensesList.reduce((sum, e) => sum + (parseFloat(e.amt) || 0), 0);

  const invReturnCount = Math.max(3, finalInvoicesList.length);
  const invoiceSlots = Array.from({ length: invReturnCount }, (_, idx) => {
    const inv = finalInvoicesList[idx] || null;
    return {
      slotNum: (idx % 3) + 1,
      rowOffset: Math.floor(idx / 3),
      amount: inv?.amt ? `£${parseFloat(inv.amt).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : "",
      ref: inv?.ref || "",
      sentDate: inv?.sent || "",
      daysToPay: inv?.days !== undefined ? String(inv.days) : "",
      status: inv?.st ? canonicalizeInvoiceStatus(inv.st) : "",
      ofWhichRechgd:
        isConfTarget && inv?.ofWhichRechgd > 0
          ? `£${parseFloat(inv.ofWhichRechgd).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
          : "",
      costMonth: isConfTarget && inv?.ofWhichRechgd > 0 ? inv?.costMonth || "" : "",
      highlighted: false,
      note: "",
    };
  });

  const expReturnCount = Math.max(3, finalExpensesList.length);
  const expenseSlots = Array.from({ length: expReturnCount }, (_, idx) => {
    const exp = finalExpensesList[idx] || null;
    return {
      slotNum: (idx % 3) + 1,
      rowOffset: Math.floor(idx / 3),
      description: exp?.desc || "",
      amount: exp?.amt ? `£${parseFloat(exp.amt).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : "",
      vat: exp?.vat || "",
      date: exp?.dt || "",
      daysToPay: exp?.days !== undefined ? String(exp.days) : "",
      status: exp?.st || "",
      transactionId: exp?.txId || "",
      highlighted: false,
      note: "",
    };
  });

  return {
    handled: true,
    success: true,
    targetRow,
    targetTab,
    childRowCount: 0,
    backgroundProvisioning: false,
    clientName: sbCtx.clientName,
    masterSheetId: sbCtx.masterSheetId,
    writtenInvoicesCount: finalInvoicesList.length,
    writtenExpensesCount: finalExpensesList.length,
    newJob: {
      id: `${targetTab.toLowerCase()}_${targetRow}`,
      tabName: targetTab,
      status: targetTab,
      client: sanitizeFormulaInput(jobData.client || ""),
      jobName: sanitizeFormulaInput(jobData.jobName || ""),
      projectCode: sanitizeFormulaInput(jobData.projectCode || ""),
      copiedToConf: targetTab === "Pipeline" ? "" : null,
      note: "",
      rows: [
        {
          rowNum: targetRow,
          isParent: true,
          tabName: targetTab,
          note: "",
          client: sanitizeFormulaInput(jobData.client || ""),
          jobName: sanitizeFormulaInput(jobData.jobName || ""),
          projectCode: sanitizeFormulaInput(jobData.projectCode || ""),
          dateConf: formattedDateConf,
          leadSrc: sanitizeFormulaInput(jobData.leadSource || ""),
          unevenSplit: "",
          rechargedExpenses:
            isConfTarget && parsedRechgd > 0
              ? `£${parsedRechgd.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
              : "",
          revenue: `£${parsedRev.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
          directCosts: `£${parsedDir.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
          vat: sanitizeFormulaInput(jobData.vat || "Yes"),
          projectRetainer: sanitizeFormulaInput(jobData.projectRetainer || "Project"),
          prodLine: sanitizeFormulaInput(jobData.productLine || ""),
          startDate: resolvedStartStr,
          endDate: resolvedEndDate,
          likelihood: formattedLikelihood,
          copiedToConf: targetTab === "Pipeline" ? "" : null,
          leftToInvoice: `£${Math.max(0, parsedRev + parsedRechgd - totalInvoicedAmt).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
          costsOutstanding: `£${Math.max(0, parsedDir - totalExpensesAmt).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
          invoiceSlots,
          expenseSlots,
        },
      ],
    },
  };
}

export async function updateInvoiceSlotDirect({
  clientSheetId,
  clientName,
  targetTab = "Confirmed",
  rowNum,
  slotNum,
  jobUuid = null,
  invoiceUuid = null,
  invoice,
  deleteSlot = false,
  createNewRow = false,
  updateJobRevenue = false,
  updateJobRecharged = false,
  invoiceRef = "",
}) {
  // Complex multi-row creation or amount+revenue coupled edits delegate to specialized handler
  if (createNewRow || (!deleteSlot && (updateJobRevenue || updateJobRecharged || !invoice))) {
    return { handled: false };
  }
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "jobs")) return { handled: false };

  let effectiveTab = targetTab;
  let parsedRow = parseInt(rowNum, 10);
  let parsedSlot = parseInt(slotNum, 10);
  const supabase = getSupabaseAdmin();

  let job = null;
  let existingSlot = null;
  if (invoiceUuid) {
    const { data: directSlot } = await supabase
      .from("pulse_job_invoices")
      .select("*")
      .eq("id", invoiceUuid)
      .eq("client_id", sbCtx.clientId)
      .maybeSingle();
    if (directSlot?.id && directSlot.job_id) {
      const { data: directJob } = await supabase
        .from("pulse_jobs")
        .select("*")
        .eq("id", directSlot.job_id)
        .eq("client_id", sbCtx.clientId)
        .maybeSingle();
      if (directJob?.id) {
        existingSlot = directSlot;
        job = directJob;
        effectiveTab = directJob.tab_type === "pipeline" ? "Pipeline" : "Confirmed";
        parsedSlot = Number(directSlot.slot_index) + 1;
        parsedRow = Number(directJob.sheet_row_num) + Number(directSlot.row_offset || 0);
      }
    }
  }

  if (!parsedRow || parsedRow < 2 || parsedSlot < 1 || parsedSlot > 3) return { handled: false };

  const tabType = effectiveTab === "Pipeline" ? "pipeline" : "confirmed";
  if (!job?.id && jobUuid) {
    const anchor = await resolveAuthoritativeJobAnchor({
      spreadsheetId: clientSheetId,
      clientName: sbCtx.clientName,
      jobUuid,
      expectedTabName: effectiveTab,
      fallbackRowNum: parsedRow,
    });
    if (anchor?.resolved && anchor.jobUuid) {
      const { data } = await supabase
        .from("pulse_jobs")
        .select("*")
        .eq("id", anchor.jobUuid)
        .eq("client_id", sbCtx.clientId)
        .maybeSingle();
      job = data;
    }
  } else if (!job?.id) {
    const { data: candidates } = await supabase
      .from("pulse_jobs")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("tab_type", tabType)
      .lte("sheet_row_num", parsedRow)
      .order("sheet_row_num", { ascending: false })
      .limit(1);
    const cand = candidates?.[0];
    if (cand && parsedRow <= cand.sheet_row_num + Math.max(0, cand.sheet_child_row_count || 0)) {
      job = cand;
    }
  }
  if (!job?.id) return { handled: false };
  if (job.retainer_series_id || String(job.job_type || "").toLowerCase().includes("retainer")) {
    return { handled: false };
  }

  const rowOffset = parsedRow - Number(job.sheet_row_num);
  if (rowOffset < 0 || rowOffset > Math.max(0, Number(job.sheet_child_row_count) || 0)) {
    return { handled: false };
  }

  if (!existingSlot) {
    const { data: queriedSlot, error: slotErr } = await supabase
      .from("pulse_job_invoices")
      .select("*")
      .eq("job_id", job.id)
      .eq("row_offset", rowOffset)
      .eq("slot_index", parsedSlot - 1)
      .maybeSingle();
    if (slotErr || !queriedSlot?.id) return { handled: false };
    existingSlot = queriedSlot;
  }
  if (!existingSlot?.id || (!deleteSlot && existingSlot.is_placeholder)) return { handled: false };

  if (deleteSlot) {
    if (Object.keys(job.custom_formulas || {}).some((k) => k === "0:32" || k === "0:17")) {
      if (updateJobRevenue || updateJobRecharged) return { handled: false };
    }
    const { error: delErr } = await supabase
      .from("pulse_job_invoices")
      .delete()
      .eq("id", existingSlot.id)
      .eq("client_id", sbCtx.clientId);
    if (delErr) throw new Error(`Failed deleting invoice slot: ${delErr.message}`);

    if (updateJobRevenue || updateJobRecharged) {
      const nextScalars = job.raw_scalars && typeof job.raw_scalars === "object" ? { ...job.raw_scalars } : {};
      const jobPatch = {};
      if (updateJobRevenue) {
        const deletedAmt = parseNumericOrDefault_(existingSlot.amount, 0);
        const prevRev = parseNumericOrDefault_(job.revenue, 0);
        const nextRev = Math.max(0, Math.round((prevRev - deletedAmt) * 100) / 100);
        jobPatch.revenue = nextRev;
        nextScalars["32"] = nextRev;
      }
      if (updateJobRecharged && effectiveTab === "Confirmed") {
        const deletedRech = parseNumericOrDefault_(existingSlot.of_which_recharged, 0);
        const prevRech = parseNumericOrDefault_(job.recharged_expenses, 0);
        const nextRech = Math.max(0, Math.round((prevRech - deletedRech) * 100) / 100);
        jobPatch.recharged_expenses = nextRech;
        nextScalars["17"] = nextRech;
      }
      jobPatch.raw_scalars = nextScalars;
      await supabase.from("pulse_jobs").update(jobPatch).eq("id", job.id).eq("client_id", sbCtx.clientId);
    }

    await syncJobBridgeLayoutAfterDirectWrite(supabase, sbCtx, { tabName: effectiveTab, jobId: job.id, repackSlots: true });
    await commitDirectRelationalProjectionToEngine_(sbCtx, [effectiveTab]);
    return {
      handled: true,
      success: true,
      deleted: true,
      deletedRowNum: parsedRow,
      deletedSlotNum: parsedSlot,
      jobUuid: job.id,
      invoiceUuid: existingSlot.id,
      restoredPlaceholderSlot: null,
      placeholderAdjustment: null,
      normalizedSlots: [],
      clientName: sbCtx.clientName,
      masterSheetId: sbCtx.masterSheetId,
      endClient: job.customer_name || "",
      jobName: job.job_name || "",
    };
  }

  const nextAmt = parseFloat(invoice.amount) || 0;
  const prevAmt = parseNumericOrDefault_(existingSlot.amount, 0);
  // If formulas exist or recharged amount changed (when non-formula amount change allowed without job revenue coupling), inspect carefully
  if (Object.keys(existingSlot.custom_formulas || {}).length > 0) {
    return { handled: false };
  }

  const isConfTab = effectiveTab === "Confirmed";
  const def = (INVOICE_SLOT_DEFS[effectiveTab] || INVOICE_SLOT_DEFS.Confirmed)[parsedSlot - 1];
  const ref = formatInvoiceRefForSheet(invoiceRef || invoice.invoiceNo || "");
  const sent = toSheetDateFormat(invoice.sentDate);
  const days = parseInt(invoice.daysToPay, 10) || existingSlot.days_to_pay || 30;
  const st = sanitizeFormulaInput(canonicalizeInvoiceStatus(invoice.status || ""));
  const rechAmt = isConfTab
    ? (invoice.ofWhichRechgd !== undefined ? Math.max(0, Math.round((parseFloat(invoice.ofWhichRechgd) || 0) * 100) / 100) : parseNumericOrDefault_(existingSlot.of_which_recharged, 0))
    : 0;
  const costMonth = isConfTab && rechAmt > 0 ? sanitizeFormulaInput(String(invoice.costMonth || "").trim()) : "";

  let nextAccInvId = existingSlot.accounting_invoice_id || null;
  if (ref !== String(existingSlot.invoice_ref || "")) {
    if (ref && !isPlaceholderInvoice(ref, st)) {
      const { data: accMatch } = await supabase
        .from("accounting_invoices")
        .select("id")
        .eq("client_id", sbCtx.clientId)
        .eq("record_kind", "invoice")
        .eq("invoice_number", ref)
        .limit(1)
        .maybeSingle();
      nextAccInvId = accMatch?.id || null;
    } else {
      nextAccInvId = null;
    }
  }

  const cellArr = isConfTab
    ? [nextAmt, ref, sent, days, st, rechAmt > 0 ? rechAmt : "", costMonth]
    : def.colCount === 7
      ? [nextAmt, ref, sent, days, st, "", ""]
      : [nextAmt, ref, sent, days, st];
  const rawCells = [];
  const tmpObj = {};
  const tmpForm = {};
  cellArr.forEach((cv, rel) => {
    const n = applyNormalizedCellWrite_(tmpObj, tmpForm, String(rel), effectiveTab, parsedRow - 1, def.startCol + rel, cv);
    rawCells.push(n.value);
  });

  const invSplit = splitEntityFormulasAndNotes({
    entityType: "job_invoice",
    record: { ...existingSlot, custom_formulas: tmpForm },
    tabName: effectiveTab,
  });

  const { error: updErr } = await supabase
    .from("pulse_job_invoices")
    .update({
      amount: nextAmt,
      of_which_recharged: rechAmt,
      accounting_invoice_id: nextAccInvId,
      invoice_ref: ref,
      send_date: sent,
      days_to_pay: days,
      status: st,
      cost_month: costMonth,
      raw_cells: rawCells,
      custom_formulas: tmpForm,
      field_formulas: invSplit.fieldFormulas,
      field_notes: invSplit.fieldNotes,
    })
    .eq("id", existingSlot.id);
  if (updErr) throw new Error(`Failed updating invoice slot: ${updErr.message}`);

  const amtDelta = Math.abs(nextAmt - prevAmt);
  await syncJobBridgeLayoutAfterDirectWrite(supabase, sbCtx, {
    tabName: effectiveTab,
    jobId: job.id,
    repackSlots: amtDelta > 0.005,
  });
  await commitDirectRelationalProjectionToEngine_(sbCtx, [effectiveTab]);
  return {
    handled: true,
    success: true,
    rowNum: parsedRow,
    slotNum: parsedSlot,
    jobUuid: job.id,
    invoiceUuid: existingSlot.id,
    restoredPlaceholderSlot: null,
    placeholderAdjustment: null,
    normalizedSlots: [],
    clientName: sbCtx.clientName,
    masterSheetId: sbCtx.masterSheetId,
    endClient: job.customer_name || "",
    jobName: job.job_name || "",
  };
}

export async function updateExpenseSlotDirect({
  clientSheetId,
  clientName,
  targetTab = "Confirmed",
  rowNum,
  slotNum,
  jobUuid = null,
  expenseUuid = null,
  expense,
  deleteSlot = false,
  createNewRow = false,
}) {
  if (createNewRow || (!deleteSlot && !expense)) return { handled: false };
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "jobs")) return { handled: false };

  let effectiveTab = targetTab;
  let parsedRow = parseInt(rowNum, 10);
  let parsedSlot = parseInt(slotNum, 10);
  const supabase = getSupabaseAdmin();
  let job = null;
  let existingSlot = null;

  if (expenseUuid) {
    const { data: directSlot } = await supabase
      .from("pulse_job_expenses")
      .select("*")
      .eq("id", expenseUuid)
      .eq("client_id", sbCtx.clientId)
      .maybeSingle();
    if (directSlot?.id && directSlot.job_id) {
      const { data: directJob } = await supabase
        .from("pulse_jobs")
        .select("*")
        .eq("id", directSlot.job_id)
        .eq("client_id", sbCtx.clientId)
        .maybeSingle();
      if (directJob?.id) {
        existingSlot = directSlot;
        job = directJob;
        effectiveTab = directJob.tab_type === "pipeline" ? "Pipeline" : "Confirmed";
        parsedSlot = Number(directSlot.slot_index) + 1;
        parsedRow = Number(directJob.sheet_row_num) + Number(directSlot.row_offset || 0);
      }
    }
  }

  if (!parsedRow || parsedRow < 2 || parsedSlot < 1 || parsedSlot > 3) return { handled: false };

  const tabType = effectiveTab === "Pipeline" ? "pipeline" : "confirmed";
  if (!job?.id && jobUuid) {
    const anchor = await resolveAuthoritativeJobAnchor({
      spreadsheetId: clientSheetId,
      clientName: sbCtx.clientName,
      jobUuid,
      expectedTabName: effectiveTab,
      fallbackRowNum: parsedRow,
    });
    if (anchor?.resolved && anchor.jobUuid) {
      const { data } = await supabase
        .from("pulse_jobs")
        .select("*")
        .eq("id", anchor.jobUuid)
        .eq("client_id", sbCtx.clientId)
        .maybeSingle();
      job = data;
    }
  } else if (!job?.id) {
    const { data: candidates } = await supabase
      .from("pulse_jobs")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("tab_type", tabType)
      .lte("sheet_row_num", parsedRow)
      .order("sheet_row_num", { ascending: false })
      .limit(1);
    const cand = candidates?.[0];
    if (cand && parsedRow <= cand.sheet_row_num + Math.max(0, cand.sheet_child_row_count || 0)) {
      job = cand;
    }
  }
  if (!job?.id) return { handled: false };
  if (job.retainer_series_id || String(job.job_type || "").toLowerCase().includes("retainer")) {
    return { handled: false };
  }

  const rowOffset = parsedRow - Number(job.sheet_row_num);
  if (rowOffset < 0 || rowOffset > Math.max(0, Number(job.sheet_child_row_count) || 0)) {
    return { handled: false };
  }

  if (!existingSlot) {
    const { data: queriedSlot, error: slotErr } = await supabase
      .from("pulse_job_expenses")
      .select("*")
      .eq("job_id", job.id)
      .eq("row_offset", rowOffset)
      .eq("slot_index", parsedSlot - 1)
      .maybeSingle();
    if (slotErr || !queriedSlot?.id) return { handled: false };
    existingSlot = queriedSlot;
  }
  if (!existingSlot?.id || (!deleteSlot && existingSlot.is_placeholder)) return { handled: false };

  if (deleteSlot) {
    const { error: delErr } = await supabase
      .from("pulse_job_expenses")
      .delete()
      .eq("id", existingSlot.id)
      .eq("client_id", sbCtx.clientId);
    if (delErr) throw new Error(`Failed deleting expense slot: ${delErr.message}`);

    await syncJobBridgeLayoutAfterDirectWrite(supabase, sbCtx, { tabName: effectiveTab, jobId: job.id, repackSlots: true });
    await commitDirectRelationalProjectionToEngine_(sbCtx, [effectiveTab]);
    return {
      handled: true,
      success: true,
      deleted: true,
      deletedRowNum: parsedRow,
      deletedSlotNum: parsedSlot,
      jobUuid: job.id,
      expenseUuid: existingSlot.id,
      placeholderAdjustment: null,
      normalizedSlots: [],
      clientName: sbCtx.clientName,
      masterSheetId: sbCtx.masterSheetId,
      endClient: job.customer_name || "",
      jobName: job.job_name || "",
    };
  }

  const nextAmt = parseFloat(expense.amount) || 0;
  if (Object.keys(existingSlot.custom_formulas || {}).length > 0) {
    return { handled: false };
  }

  const def = EXPENSE_SLOT_DEFS[parsedSlot - 1];
  const desc = sanitizeFormulaInput(expense.description || "");
  const vat = expense.vat || "No";
  const dt = toSheetDateFormat(expense.date);
  const days = parseInt(expense.daysToPay, 10) || existingSlot.days_to_pay || 30;
  const st = sanitizeFormulaInput(canonicalizeExpenseStatus(expense.status || ""));
  const txId = sanitizeFormulaInput(expense.transactionId || "");

  let nextAccCostId = existingSlot.accounting_direct_cost_id || null;
  if (txId !== String(existingSlot.external_app_id || "")) {
    if (txId) {
      const { data: accCost } = await supabase
        .from("accounting_direct_costs")
        .select("id")
        .eq("client_id", sbCtx.clientId)
        .eq("external_id", txId)
        .limit(1)
        .maybeSingle();
      nextAccCostId = accCost?.id || null;
    } else {
      nextAccCostId = null;
    }
  }

  const rawCells = [];
  const tmpObj = {};
  const tmpForm = {};
  [desc, nextAmt, vat, dt, days, st, txId].forEach((cv, rel) => {
    const n = applyNormalizedCellWrite_(tmpObj, tmpForm, String(rel), effectiveTab, parsedRow - 1, def.startCol + rel, cv);
    rawCells.push(n.value);
  });

  const expSplit = splitEntityFormulasAndNotes({
    entityType: "job_expense",
    record: { ...existingSlot, custom_formulas: tmpForm },
    tabName: effectiveTab,
  });

  const { error: updErr } = await supabase
    .from("pulse_job_expenses")
    .update({
      amount: nextAmt,
      accounting_direct_cost_id: nextAccCostId,
      description: desc,
      vat_applicable: vat,
      received_date: dt,
      days_to_pay: days,
      status: st,
      external_app_id: txId,
      raw_cells: rawCells,
      custom_formulas: tmpForm,
      field_formulas: expSplit.fieldFormulas,
      field_notes: expSplit.fieldNotes,
    })
    .eq("id", existingSlot.id);
  if (updErr) throw new Error(`Failed updating expense slot: ${updErr.message}`);

  await syncJobBridgeLayoutAfterDirectWrite(supabase, sbCtx, { tabName: effectiveTab, jobId: job.id, repackSlots: false });
  await commitDirectRelationalProjectionToEngine_(sbCtx, [effectiveTab]);
  return {
    handled: true,
    success: true,
    rowNum: parsedRow,
    slotNum: parsedSlot,
    jobUuid: job.id,
    expenseUuid: existingSlot.id,
    placeholderAdjustment: null,
    normalizedSlots: [],
    clientName: sbCtx.clientName,
    masterSheetId: sbCtx.masterSheetId,
    endClient: job.customer_name || "",
    jobName: job.job_name || "",
  };
}

export async function deleteJobDirect({
  clientSheetId,
  clientName,
  targetTab = "Confirmed",
  jobUuid = null,
  rowNum = null,
  checkCrmGuard = false,
  expectedEndClientName = "",
  expectedJobName = "",
  expectedProjectCode = "",
  allowFixedRetainerWithGuard = false,
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "jobs")) return { handled: false };

  const effectiveTab = String(targetTab || "").trim().toLowerCase() === "pipeline" ? "Pipeline" : "Confirmed";
  const tabType = effectiveTab === "Pipeline" ? "pipeline" : "confirmed";
  const parsedRow = parseInt(rowNum, 10);
  const supabase = getSupabaseAdmin();

  let job = null;
  if (jobUuid && UUID_REGEX.test(String(jobUuid))) {
    const { data, error } = await supabase
      .from("pulse_jobs")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("id", jobUuid)
      .maybeSingle();
    if (error) throw new Error(`Failed loading job ${jobUuid}: ${error.message}`);
    job = data;
  } else if (!Number.isNaN(parsedRow) && parsedRow >= 2) {
    const { data, error } = await supabase
      .from("pulse_jobs")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("tab_type", tabType)
      .eq("sheet_row_num", parsedRow)
      .maybeSingle();
    if (error) throw new Error(`Failed loading ${effectiveTab} row ${parsedRow}: ${error.message}`);
    job = data;
  }

  const norm = (v) => String(v ?? "").trim().toLowerCase();
  const cleanCodeRaw = norm(expectedProjectCode);
  const cleanExpectedCode = ["-", "n/a", "none"].includes(cleanCodeRaw) ? "" : cleanCodeRaw;

  // Identity fallback by project code / client + job name when rowNum shifted or was omitted
  if (!job?.id && (cleanExpectedCode || expectedJobName || expectedEndClientName)) {
    const { data: tabJobs, error: tabErr } = await supabase
      .from("pulse_jobs")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("tab_type", tabType)
      .order("sheet_row_num", { ascending: true });
    if (tabErr) throw new Error(`Failed searching ${effectiveTab} jobs: ${tabErr.message}`);
    if (cleanExpectedCode) {
      job = (tabJobs || []).find((j) => norm(j.project_code) === cleanExpectedCode) || null;
    }
    if (!job && (expectedJobName || expectedEndClientName)) {
      const nc = norm(expectedEndClientName);
      const nj = norm(expectedJobName);
      job =
        (tabJobs || []).find((j) => (!nc || norm(j.customer_name) === nc) && (!nj || norm(j.job_name) === nj)) ||
        (!nc && nj ? ((tabJobs || []).filter((j) => norm(j.job_name) === nj).length === 1 ? (tabJobs || []).find((j) => norm(j.job_name) === nj) : null) : null);
    }
  }

  if (!job?.id) return { handled: false };
  const varTagRaw = job.uneven_split || job.raw_scalars?.["30"] || job.job_name;
  if (parseVariableRetainerTag(varTagRaw)) {
    return { handled: false };
  }

  const jobEffectiveTab = job.tab_type === "pipeline" ? "Pipeline" : "Confirmed";
  if (expectedJobName && job.job_name && norm(expectedJobName) !== norm(job.job_name)) {
    throw Object.assign(new Error("Job data has changed since it was opened. Please refresh and try again."), { statusCode: 409 });
  }
  if (expectedEndClientName && job.customer_name && norm(expectedEndClientName) !== norm(job.customer_name)) {
    throw Object.assign(new Error("Job data has changed since it was opened. Please refresh and try again."), { statusCode: 409 });
  }
  if (cleanExpectedCode && job.project_code && cleanExpectedCode !== norm(job.project_code)) {
    throw Object.assign(new Error("Job data has changed since it was opened. Please refresh and try again."), { statusCode: 409 });
  }

  if (checkCrmGuard) {
    if (job.extra_fields?._externalLinks?.crmDealId) {
      return { handled: false };
    }
    const { data: linkedDeal } = await supabase
      .from("crm_deals_raw")
      .select("id")
      .eq("client_id", sbCtx.clientId)
      .eq("matched_job_id", job.id)
      .limit(1)
      .maybeSingle();
    if (linkedDeal?.id) {
      return { handled: false };
    }
  }

  const { data: invRows } = await supabase
    .from("pulse_job_invoices")
    .select("*")
    .eq("client_id", sbCtx.clientId)
    .eq("job_id", job.id);

  if (allowFixedRetainerWithGuard) {
    for (const inv of invRows || []) {
      const ref = String(inv.invoice_ref || "").trim();
      const st = String(inv.status || "").trim();
      const stLower = st.toLowerCase();
      if ((ref && !isPlaceholderInvoice(ref, st)) || stLower.includes("sent") || stLower.includes("paid")) {
        const errRow = Number(job.sheet_row_num || 0) + Number(inv.row_offset || 0);
        throw Object.assign(
          new Error(`Cannot delete retainer: Found real invoice "${ref || st}" on row ${errRow}`),
          { statusCode: 400 }
        );
      }
    }
  }

  const unassignedInvoices = [];
  for (const inv of invRows || []) {
    const ref = String(inv.invoice_ref || "").trim();
    const st = String(inv.status || "").trim();
    if (ref && !isPlaceholderInvoice(ref, st)) {
      unassignedInvoices.push({
        invoiceNo: ref,
        amount: parseNumericOrDefault_(inv.amount, 0),
        sentDate: inv.send_date || "",
        status: st,
        slotNum: Number(inv.slot_index || 0) + 1,
        rowNum: Number(job.sheet_row_num || 0) + Number(inv.row_offset || 0),
      });
    }
  }

  const childCount = Math.max(0, Number(job.sheet_child_row_count) || 0);
  const rowsToClear = Array.from({ length: childCount + 1 }, (_, i) => Number(job.sheet_row_num) + i);

  await supabase
    .from("pulse_sheet_bridge_layout_map")
    .delete()
    .eq("client_id", sbCtx.clientId)
    .eq("tab_name", jobEffectiveTab)
    .eq("entity_id", job.id);
  await supabase
    .from("pulse_sheet_bridge_layout_map")
    .delete()
    .eq("client_id", sbCtx.clientId)
    .eq("tab_name", jobEffectiveTab)
    .eq("parent_entity_id", job.id);
  await supabase
    .from("pulse_retainer_periods")
    .delete()
    .eq("client_id", sbCtx.clientId)
    .eq("job_id", job.id);

  const { error: delInvErr } = await supabase
    .from("pulse_job_invoices")
    .delete()
    .eq("client_id", sbCtx.clientId)
    .eq("job_id", job.id);
  if (delInvErr) throw new Error(`Failed deleting job invoices: ${delInvErr.message}`);

  const { error: delExpErr } = await supabase
    .from("pulse_job_expenses")
    .delete()
    .eq("client_id", sbCtx.clientId)
    .eq("job_id", job.id);
  if (delExpErr) throw new Error(`Failed deleting job expenses: ${delExpErr.message}`);

  await supabase
    .from("pulse_notes")
    .delete()
    .eq("client_id", sbCtx.clientId)
    .eq("job_id", job.id);

  const { error: delJobErr } = await supabase
    .from("pulse_jobs")
    .delete()
    .eq("client_id", sbCtx.clientId)
    .eq("id", job.id);
  if (delJobErr) throw new Error(`Failed deleting job: ${delJobErr.message}`);

  if (job.retainer_series_id) {
    const { count } = await supabase
      .from("pulse_jobs")
      .select("id", { count: "exact", head: true })
      .eq("client_id", sbCtx.clientId)
      .eq("retainer_series_id", job.retainer_series_id);
    if ((count || 0) === 0) {
      await supabase
        .from("pulse_retainer_series")
        .delete()
        .eq("client_id", sbCtx.clientId)
        .eq("id", job.retainer_series_id);
    }
  }

  await commitDirectRelationalProjectionToEngine_(sbCtx, [jobEffectiveTab]);
  return {
    handled: true,
    success: true,
    deletedRowNumber: Number(job.sheet_row_num),
    clearedRowsCount: rowsToClear.length,
    rowsToClear,
    jobUuid: job.id,
    tabName: jobEffectiveTab,
    endClient: job.customer_name || "",
    jobName: job.job_name || "",
    unassignedInvoices,
    clientName: sbCtx.clientName,
    masterSheetId: sbCtx.masterSheetId,
  };
}

export async function deleteVariableRetainerSeriesDirect({
  clientSheetId,
  clientName,
  jobUuid = null,
  retainerSeriesId = null,
  rowNum = null,
  seriesName = "",
  endClientName = "",
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "jobs")) return { handled: false };

  const supabase = getSupabaseAdmin();
  const norm = (v) => String(v ?? "").trim().toLowerCase();
  const parsedRow = parseInt(rowNum, 10);

  const { data: confirmedJobs, error: jobsErr } = await supabase
    .from("pulse_jobs")
    .select("*")
    .eq("client_id", sbCtx.clientId)
    .eq("tab_type", "confirmed")
    .order("sheet_row_num", { ascending: true });
  if (jobsErr) throw new Error(`Failed loading Confirmed jobs: ${jobsErr.message}`);

  let anchorJob = null;
  if (jobUuid && UUID_REGEX.test(String(jobUuid))) {
    anchorJob = (confirmedJobs || []).find((j) => j.id === jobUuid) || null;
  }
  if (!anchorJob && retainerSeriesId && UUID_REGEX.test(String(retainerSeriesId))) {
    anchorJob = (confirmedJobs || []).find((j) => j.retainer_series_id === retainerSeriesId) || null;
  }
  if (!anchorJob && !Number.isNaN(parsedRow) && parsedRow >= 2) {
    anchorJob = (confirmedJobs || []).find((j) => Number(j.sheet_row_num) === parsedRow) || null;
  }

  const anchorTag = parseVariableRetainerTag(anchorJob?.uneven_split || anchorJob?.raw_scalars?.["30"] || anchorJob?.job_name);
  const targetSeriesId = retainerSeriesId || anchorJob?.retainer_series_id || null;
  const targetSeriesLower = norm(anchorTag?.seriesName || seriesName || (!anchorJob ? "" : anchorJob.job_name));
  const targetClientLower = norm(anchorJob?.customer_name || endClientName);

  if (!targetSeriesId && !targetSeriesLower) {
    return { handled: true, notFound: true, invalidSeries: true };
  }

  const seriesJobs = (confirmedJobs || []).filter((j) => {
    if (targetSeriesId && j.retainer_series_id === targetSeriesId) return true;
    const jTag = parseVariableRetainerTag(j.uneven_split || j.raw_scalars?.["30"]);
    if (!jTag || !targetSeriesLower) return false;
    const sameClient = !targetClientLower || norm(j.customer_name) === targetClientLower;
    return sameClient && norm(jTag.seriesName) === targetSeriesLower;
  });

  if (seriesJobs.length === 0) {
    return { handled: true, notFound: true };
  }

  const seriesJobIds = seriesJobs.map((j) => j.id);
  const jobById = new Map(seriesJobs.map((j) => [j.id, j]));

  const [{ data: seriesInvs, error: invErr }, { data: seriesExps, error: expErr }] = await Promise.all([
    supabase.from("pulse_job_invoices").select("*").eq("client_id", sbCtx.clientId).in("job_id", seriesJobIds),
    supabase.from("pulse_job_expenses").select("*").eq("client_id", sbCtx.clientId).in("job_id", seriesJobIds),
  ]);
  if (invErr) throw new Error(`Failed checking variable retainer invoices: ${invErr.message}`);
  if (expErr) throw new Error(`Failed checking variable retainer expenses: ${expErr.message}`);

  for (const inv of seriesInvs || []) {
    const ref = String(inv.invoice_ref || "").trim();
    const st = String(inv.status || "").trim();
    const stLower = st.toLowerCase();
    if ((ref && !isPlaceholderInvoice(ref, st)) || stLower.includes("sent") || stLower.includes("paid")) {
      const j = jobById.get(inv.job_id);
      const rNum = Number(j?.sheet_row_num || 0) + Number(inv.row_offset || 0);
      throw Object.assign(
        new Error("Cannot delete this variable retainer because it has actual invoices or expenses assigned to it."),
        { statusCode: 400, detailError: `Cannot delete variable retainer: Found real invoice "${ref || st}" on row ${rNum}` }
      );
    }
  }
  for (const exp of seriesExps || []) {
    const id = String(exp.external_app_id || "").trim();
    const desc = String(exp.description || "").trim();
    const st = String(exp.status || "").trim();
    const stLower = st.toLowerCase();
    if ((id && !isPlaceholderExpense(id, desc, st)) || stLower === "paid" || stLower === "received") {
      const j = jobById.get(exp.job_id);
      const rNum = Number(j?.sheet_row_num || 0) + Number(exp.row_offset || 0);
      throw Object.assign(
        new Error("Cannot delete this variable retainer because it has actual invoices or expenses assigned to it."),
        { statusCode: 400, detailError: `Cannot delete variable retainer: Found real expense "${desc || id}" on row ${rNum}` }
      );
    }
  }

  const rowsToClear = [];
  for (const j of seriesJobs) {
    const baseRow = Number(j.sheet_row_num || 0);
    const ch = Math.max(0, Number(j.sheet_child_row_count) || 0);
    if (baseRow >= 2) {
      for (let off = 0; off <= ch; off++) rowsToClear.push(baseRow + off);
    }
  }

  await supabase
    .from("pulse_sheet_bridge_layout_map")
    .delete()
    .eq("client_id", sbCtx.clientId)
    .eq("tab_name", "Confirmed")
    .in("entity_id", seriesJobIds);
  await supabase
    .from("pulse_sheet_bridge_layout_map")
    .delete()
    .eq("client_id", sbCtx.clientId)
    .eq("tab_name", "Confirmed")
    .in("parent_entity_id", seriesJobIds);
  await supabase
    .from("pulse_retainer_periods")
    .delete()
    .eq("client_id", sbCtx.clientId)
    .in("job_id", seriesJobIds);

  const { error: delInvErr } = await supabase
    .from("pulse_job_invoices")
    .delete()
    .eq("client_id", sbCtx.clientId)
    .in("job_id", seriesJobIds);
  if (delInvErr) throw new Error(`Failed deleting variable retainer invoices: ${delInvErr.message}`);

  const { error: delExpErr } = await supabase
    .from("pulse_job_expenses")
    .delete()
    .eq("client_id", sbCtx.clientId)
    .in("job_id", seriesJobIds);
  if (delExpErr) throw new Error(`Failed deleting variable retainer expenses: ${delExpErr.message}`);

  await supabase
    .from("pulse_notes")
    .delete()
    .eq("client_id", sbCtx.clientId)
    .in("job_id", seriesJobIds);

  const { error: delJobsErr } = await supabase
    .from("pulse_jobs")
    .delete()
    .eq("client_id", sbCtx.clientId)
    .in("id", seriesJobIds);
  if (delJobsErr) throw new Error(`Failed deleting variable retainer jobs: ${delJobsErr.message}`);

  const distinctSeriesIds = [...new Set(seriesJobs.map((j) => j.retainer_series_id).filter(Boolean))];
  for (const sId of distinctSeriesIds) {
    const { count } = await supabase
      .from("pulse_jobs")
      .select("id", { count: "exact", head: true })
      .eq("client_id", sbCtx.clientId)
      .eq("retainer_series_id", sId);
    if ((count || 0) === 0) {
      await supabase
        .from("pulse_retainer_series")
        .delete()
        .eq("client_id", sbCtx.clientId)
        .eq("id", sId);
    }
  }

  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Confirmed"]);
  return {
    handled: true,
    success: true,
    clearedRowsCount: rowsToClear.length,
    rowsToClear: rowsToClear.sort((a, b) => a - b),
    seriesJobIds,
    endClient: seriesJobs[0]?.customer_name || endClientName || "",
    seriesName: anchorTag?.seriesName || seriesName || "",
    clientName: sbCtx.clientName,
    masterSheetId: sbCtx.masterSheetId,
  };
}

export async function saveTableDataDirect({
  clientSheetId,
  clientName,
  cellWrites = [],
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "inputs")) return { handled: false };
  if (!Array.isArray(cellWrites) || cellWrites.length === 0) {
    return { handled: true, success: true, updatedCount: 0, clientName: sbCtx.clientName, masterSheetId: sbCtx.masterSheetId };
  }

  const supabase = getSupabaseAdmin();
  const ymLookups = await loadClientYmLookups_(sbCtx, supabase).catch(() => null);
  const salWrites = cellWrites.filter((w) => w.tabName === "Salaries");
  const outWrites = cellWrites.filter((w) => w.tabName === "Outgoings");
  const nbWrites = cellWrites.filter((w) => w.tabName === "NBtoFind");
  const affectedTabs = [];

  if (salWrites.length > 0) {
    const { data: existingEmps } = await supabase
      .from("pulse_employees")
      .select("*")
      .eq("client_id", sbCtx.clientId);
    const empByRow = new Map((existingEmps || []).map((e) => [Number(e.sheet_row_num), e]));
    const modifiedRows = new Set();

    for (const w of salWrites) {
      for (let r = w.minRow; r <= w.maxRow; r++) {
        let emp = empByRow.get(r);
        if (!emp) {
          emp = {
            client_id: sbCtx.clientId,
            client_name: sbCtx.clientName,
            sheet_row_num: r,
            sort_order: r,
            employee_name: "",
            role_title: "",
            fte_salary: null,
            fte: null,
            start_date: "",
            end_date: "",
            delivery_pct: 1,
            student_loan_plan: "",
            pension_pct: "",
            raw_scalars: {},
            monthly_overrides: {},
            monthly_ym_overrides: {},
            monthly_forecasts: {},
            monthly_ym_forecasts: {},
            monthly_effective: {},
            monthly_ym_effective: {},
            custom_formulas: {},
            cell_notes: {},
          };
          empByRow.set(r, emp);
        }
        const rawScalars = emp.raw_scalars && typeof emp.raw_scalars === "object" ? { ...emp.raw_scalars } : {};
        const customFormulas = emp.custom_formulas && typeof emp.custom_formulas === "object" ? { ...emp.custom_formulas } : {};
        const rowOffset = r - w.minRow;
        for (let c = w.minColIdx; c <= w.maxColIdx; c++) {
          const val = w.values?.[rowOffset]?.[c - w.minColIdx] ?? "";
          const norm = applyNormalizedCellWrite_(rawScalars, customFormulas, String(c), "Salaries", r - 1, c, val);
          const sv = norm.value;
          if (c === 0) emp.employee_name = String(sv ?? "").trim();
          else if (c === 1) emp.role_title = String(sv ?? "").trim();
          else if (c === 2) emp.fte_salary = parseNullableNumeric_(sv);
          else if (c === 3) emp.fte = parseNullableNumeric_(sv);
          else if (c === 4) emp.start_date = String(sv ?? "").trim();
          else if (c === 5) emp.end_date = String(sv ?? "").trim();
          else if (c === 6) emp.delivery_pct = parseNullableNumeric_(sv);
          else if (c === 7) emp.student_loan_plan = String(sv ?? "").trim();
          else if (c === 8) emp.pension_pct = String(sv ?? "").trim();
        }
        emp.raw_scalars = rawScalars;
        emp.custom_formulas = customFormulas;
        const split = splitEntityFormulasAndNotes({
          entityType: "employee",
          record: emp,
          tabName: "Salaries",
          colToYm: ymLookups?.Salaries?.colToKey,
        });
        emp.field_formulas = split.fieldFormulas;
        emp.field_notes = split.fieldNotes;
        modifiedRows.add(r);
      }
    }

    const toUpsert = [];
    const toInsert = [];
    for (const r of modifiedRows) {
      const emp = empByRow.get(r);
      if (emp?.id) toUpsert.push(emp);
      else if (emp) toInsert.push(emp);
    }
    if (toUpsert.length > 0) {
      const { error } = await supabase.from("pulse_employees").upsert(toUpsert, { onConflict: "id" });
      if (error) throw new Error(`Failed updating Salaries table rows: ${error.message}`);
    }
    if (toInsert.length > 0) {
      const { error } = await supabase.from("pulse_employees").insert(toInsert);
      if (error) throw new Error(`Failed inserting Salaries table rows: ${error.message}`);
    }
    affectedTabs.push("Salaries");
  }

  if (outWrites.length > 0) {
    const { data: existingOut } = await supabase
      .from("pulse_outgoing_items")
      .select("*")
      .eq("client_id", sbCtx.clientId);
    const outByRow = new Map((existingOut || []).map((o) => [Number(o.sheet_row_num), o]));
    const modifiedRows = new Set();

    const sectionForRow_ = (r) => {
      if (r >= 13 && r <= 110) return "contractor";
      if (r >= 115 && r <= 123) return "dividend";
      return "expense";
    };

    for (const w of outWrites) {
      for (let r = w.minRow; r <= w.maxRow; r++) {
        let item = outByRow.get(r);
        if (!item) {
          item = {
            client_id: sbCtx.clientId,
            client_name: sbCtx.clientName,
            section: sectionForRow_(r),
            sort_order: r,
            sheet_row_num: r,
            name: "",
            vat_applicable: "No",
            invoice_timing: "Curr",
            payment_timing: "Curr",
            delivery_pct: r >= 13 && r <= 110 ? 1 : 0,
            is_hidden: false,
            is_system_row: false,
            raw_scalars: {},
            monthly_amounts: {},
            monthly_ym_amounts: {},
            fy_totals: {},
            custom_formulas: {},
            cell_notes: {},
          };
          outByRow.set(r, item);
        }
        const rawScalars = item.raw_scalars && typeof item.raw_scalars === "object" ? { ...item.raw_scalars } : {};
        const monthlyAmounts = item.monthly_amounts && typeof item.monthly_amounts === "object" ? { ...item.monthly_amounts } : {};
        const customFormulas = item.custom_formulas && typeof item.custom_formulas === "object" ? { ...item.custom_formulas } : {};
        const rowOffset = r - w.minRow;
        for (let c = w.minColIdx; c <= w.maxColIdx; c++) {
          const val = w.values?.[rowOffset]?.[c - w.minColIdx] ?? "";
          if (c >= 0 && c <= 5) {
            const norm = applyNormalizedCellWrite_(rawScalars, customFormulas, String(c), "Outgoings", r - 1, c, val);
            const sv = norm.value;
            if (c === 0) {
              item.name = String(sv ?? "").trim();
              item.is_hidden = item.name.toLowerCase() === "hide";
            } else if (c === 1) item.vat_applicable = String(sv ?? "").trim() || "No";
            else if (c === 2) item.invoice_timing = String(sv ?? "").trim() || "Curr";
            else if (c === 3) item.payment_timing = String(sv ?? "").trim() || "Curr";
            else if (c === 4) item.delivery_pct = parseNullableNumeric_(sv);
          } else if (OUTGOINGS_MONTHLY_COL_SET.has(c)) {
            applyNormalizedCellWrite_(monthlyAmounts, customFormulas, String(c), "Outgoings", r - 1, c, val);
          }
        }
        item.raw_scalars = rawScalars;
        item.monthly_amounts = monthlyAmounts;
        item.monthly_ym_amounts = convertColMapToYmMap(monthlyAmounts, ymLookups?.Outgoings?.colToYm);
        item.custom_formulas = customFormulas;
        const split = splitEntityFormulasAndNotes({
          entityType: "outgoing_item",
          record: item,
          tabName: "Outgoings",
          colToYm: ymLookups?.Outgoings?.colToYm,
        });
        item.field_formulas = split.fieldFormulas;
        item.field_notes = split.fieldNotes;
        modifiedRows.add(r);
      }
    }

    const toUpsert = [];
    const toInsert = [];
    for (const r of modifiedRows) {
      const item = outByRow.get(r);
      if (item?.id) toUpsert.push(item);
      else if (item) toInsert.push(item);
    }
    if (toUpsert.length > 0) {
      const { error } = await supabase.from("pulse_outgoing_items").upsert(toUpsert, { onConflict: "id" });
      if (error) throw new Error(`Failed updating Outgoings table rows: ${error.message}`);
    }
    if (toInsert.length > 0) {
      const { error } = await supabase.from("pulse_outgoing_items").insert(toInsert);
      if (error) throw new Error(`Failed inserting Outgoings table rows: ${error.message}`);
    }
    affectedTabs.push("Outgoings");
  }

  if (nbWrites.length > 0) {
    const { data: nbRec, error: nbErr } = await supabase
      .from("pulse_nb_to_find")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .maybeSingle();
    if (nbErr || !nbRec?.id) return { handled: false };

    const rawCells = nbRec.raw_cells && typeof nbRec.raw_cells === "object" ? { ...nbRec.raw_cells } : {};
    const customFormulas = nbRec.custom_formulas && typeof nbRec.custom_formulas === "object" ? { ...nbRec.custom_formulas } : {};
    const revTargets = nbRec.manual_revenue_targets && typeof nbRec.manual_revenue_targets === "object" ? { ...nbRec.manual_revenue_targets } : {};
    const manualDirectCosts = nbRec.manual_direct_costs && typeof nbRec.manual_direct_costs === "object" ? { ...nbRec.manual_direct_costs } : {};
    const totalIncomeTargets = nbRec.total_income_targets && typeof nbRec.total_income_targets === "object" ? { ...nbRec.total_income_targets } : {};
    const useNbFlags = nbRec.use_nb_flags && typeof nbRec.use_nb_flags === "object" ? { ...nbRec.use_nb_flags } : {};
    let useTargets = nbRec.use_targets || "No";
    let useBudget = nbRec.use_budget_for_targets || "No";
    let dcPct = nbRec.direct_costs_pct || "0%";

    for (const w of nbWrites) {
      for (let r = w.minRow; r <= w.maxRow; r++) {
        const r0 = r - 1;
        const rowOffset = r - w.minRow;
        for (let c = w.minColIdx; c <= w.maxColIdx; c++) {
          const val = w.values?.[rowOffset]?.[c - w.minColIdx] ?? "";
          const norm = applyNormalizedCellWrite_(rawCells, customFormulas, `${r0}:${c}`, "NBtoFind", r0, c, val);
          if (r === 9 && c === 0) useTargets = String(norm.value ?? "").trim().toLowerCase() === "yes" ? "Yes" : "No";
          if (r === 12 && c === 0) useBudget = String(norm.value ?? "").trim() || "No";
          if (r === 21 && c === 0) dcPct = String(norm.value ?? "").trim() || "0%";
          if (r === 3 && NBTF_MONTHLY_COL_SET.has(c)) {
            if (norm.value === "" && !norm.formula) delete revTargets[String(c)];
            else revTargets[String(c)] = norm.value;
          }
          if (r === 5 && NBTF_MONTHLY_COL_SET.has(c)) {
            if (norm.value === "" && !norm.formula) delete manualDirectCosts[String(c)];
            else manualDirectCosts[String(c)] = norm.value;
          }
          if (r === 10 && NBTF_MONTHLY_COL_SET.has(c)) {
            if (norm.value === "" && !norm.formula) delete totalIncomeTargets[String(c)];
            else totalIncomeTargets[String(c)] = norm.value;
          }
          if (r === 25 && NBTF_MONTHLY_COL_SET.has(c)) {
            if (norm.value === "" && !norm.formula) delete useNbFlags[String(c)];
            else useNbFlags[String(c)] = norm.value;
          }
        }
      }
    }

    const nbSplit = splitEntityFormulasAndNotes({
      entityType: "nb_to_find",
      record: { custom_formulas: customFormulas, cell_notes: nbRec.cell_notes || {} },
      tabName: "NBtoFind",
      colToYm: ymLookups?.NBtoFind?.colToYm,
    });

    const { error: updNbErr } = await supabase
      .from("pulse_nb_to_find")
      .update({
        use_targets: useTargets,
        use_budget_for_targets: useBudget,
        direct_costs_pct: dcPct,
        manual_revenue_targets: revTargets,
        ym_manual_revenue_targets: convertColMapToYmMap(revTargets, ymLookups?.NBtoFind?.colToYm),
        manual_direct_costs: manualDirectCosts,
        ym_manual_direct_costs: convertColMapToYmMap(manualDirectCosts, ymLookups?.NBtoFind?.colToYm),
        total_income_targets: totalIncomeTargets,
        ym_total_income_targets: convertColMapToYmMap(totalIncomeTargets, ymLookups?.NBtoFind?.colToYm),
        use_nb_flags: useNbFlags,
        ym_use_nb_flags: convertColMapToYmMap(useNbFlags, ymLookups?.NBtoFind?.colToYm),
        raw_cells: rawCells,
        custom_formulas: customFormulas,
        field_formulas: nbSplit.fieldFormulas,
        field_notes: nbSplit.fieldNotes,
      })
      .eq("id", nbRec.id);
    if (updNbErr) throw new Error(`Failed updating NBtoFind table cells: ${updNbErr.message}`);
    affectedTabs.push("NBtoFind");
  }

  if (affectedTabs.length > 0) {
    await commitDirectRelationalProjectionToEngine_(sbCtx, [...new Set(affectedTabs)]);
  }

  return {
    handled: true,
    success: true,
    updatedCount: cellWrites.length,
    clientName: sbCtx.clientName,
    masterSheetId: sbCtx.masterSheetId,
  };
}

// ============================================================================
// PHASE 7B CONTROL PLANE: VERIFICATION & CUTOVER
// ============================================================================

export async function verifyDirectRelationalWriteParity({ clientName = null, onlyActive = false } = {}) {
  const schema = await checkPhase7bDirectWritesSchemaStatus();
  const [jobsParity, inputsParity] = await Promise.all([
    verifyRelationalJobsParity({ clientName, source: "db", onlyActive }),
    verifyRelationalInputsParity({ clientName, source: "db", onlyActive }),
  ]);

  const supabase = getSupabaseAdmin();
  const byClient = new Map();
  for (const r of jobsParity?.results || []) {
    if (!PROTOTYPE_KEYS.has(r.clientName)) {
      byClient.set(r.clientName, { clientName: r.clientName, jobsOk: r.matched, inputsOk: true, issues: r.matched ? [] : ["Jobs parity diff"] });
    }
  }
  for (const r of inputsParity?.results || []) {
    const prev = byClient.get(r.clientName) || { clientName: r.clientName, jobsOk: true, inputsOk: true, issues: [] };
    prev.inputsOk = Boolean(r.matched);
    if (!r.matched) prev.issues.push("Inputs parity diff");
    byClient.set(r.clientName, prev);
  }

  // Verify zero duplicate sheet_row_num coordinates per client across pulse_jobs
  if (supabase && byClient.size > 0) {
    const jobCoords = [];
    const PAGE_SIZE = 1000;
    for (let from = 0; ; from += PAGE_SIZE) {
      let q = supabase.from("pulse_jobs").select("client_name, tab_type, sheet_row_num");
      if (clientName) q = q.eq("client_name", clientName);
      const { data: page, error: coordErr } = await q.order("id", { ascending: true }).range(from, from + PAGE_SIZE - 1);
      if (coordErr) throw new Error(coordErr.message);
      if (Array.isArray(page) && page.length > 0) jobCoords.push(...page);
      if (!Array.isArray(page) || page.length < PAGE_SIZE) break;
    }
    const seen = new Set();
    for (const row of jobCoords || []) {
      const k = `${row.client_name}::${row.tab_type}::${row.sheet_row_num}`;
      if (seen.has(k)) {
        const entry = byClient.get(row.client_name);
        if (entry) entry.issues.push(`Duplicate job coordinate ${row.tab_type} row ${row.sheet_row_num}`);
      }
      seen.add(k);
    }
  }

  const results = [...byClient.values()].map((r) => ({
    ...r,
    matched: r.jobsOk && r.inputsOk && r.issues.length === 0,
  }));
  const passedClients = results.filter((r) => r.matched).length;
  return {
    schemaReady: schema.schemaReady,
    checkedClients: results.length,
    passedClients,
    failedClients: results.length - passedClients,
    results,
  };
}

export async function setClientJobsWriteMode(clientName, jobsWriteMode) {
  if (!ALLOWED_JOBS_WRITE_MODES.has(jobsWriteMode)) {
    throw new Error(`Invalid jobs_write_mode '${jobsWriteMode}'. Must be 'grid_virtual' or 'relational_direct'.`);
  }
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase is not configured.");

  if (jobsWriteMode === "relational_direct") {
    const schema = await checkPhase7bDirectWritesSchemaStatus();
    if (!schema.schemaReady) {
      throw new Error("Migration 0024 must be applied in Supabase SQL Editor before enabling 'relational_direct' write mode.");
    }
    const check = await verifyDirectRelationalWriteParity({ clientName });
    if (check.failedClients > 0) {
      throw new Error(`Cannot enable 'relational_direct' for ${clientName}: parity/coordinate verification failed.`);
    }
  }

  const { data: clRow, error: clErr } = await supabase
    .from("clients")
    .select("id, client_name, client_mode, client_compute_mode, jobs_mode, jobs_read_mode, inputs_mode, inputs_read_mode")
    .eq("client_name", clientName)
    .maybeSingle();
  if (clErr || !clRow) {
    throw new Error(`Client '${clientName}' not found.`);
  }
  if (jobsWriteMode === "relational_direct") {
    if (
      clRow.client_mode !== "supabase" ||
      clRow.client_compute_mode !== "native" ||
      clRow.jobs_mode !== "relational" ||
      clRow.jobs_read_mode !== "relational" ||
      clRow.inputs_mode !== "relational" ||
      clRow.inputs_read_mode !== "relational"
    ) {
      throw new Error(
        `Client '${clientName}' must be in supabase + native + relational jobs/inputs read & write modes before enabling 'relational_direct'.`
      );
    }
  }

  const { error } = await supabase
    .from("clients")
    .update({ jobs_write_mode: jobsWriteMode })
    .eq("id", clRow.id);
  if (error) throw new Error(`Failed updating jobs_write_mode for ${clientName}: ${error.message}`);

  invalidateSheetContextCache();
  return { clientName: clRow.client_name, jobsWriteMode };
}
