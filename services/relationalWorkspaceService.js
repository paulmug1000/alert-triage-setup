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
  parseVariableRetainerTag,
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

async function loadClientYmLookups_(sbCtx, supabase) {
  if (!supabase || !sbCtx?.clientId) return buildClientHeaderYmLookups({ rollups: {} });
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
  return buildClientHeaderYmLookups({ rollups });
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

  const anchor = await resolveAuthoritativeInputAnchor({
    spreadsheetId: clientSheetId,
    clientName: sbCtx.clientName,
    entityType: "outgoing_item",
    entityUuid: outgoingItemUuid,
    expectedSection: "dividend",
    fallbackRowNum: sheetRow,
  });
  const rowNum = parseInt(anchor.rowNum ?? sheetRow, 10);
  if (rowNum !== 118 && rowNum !== 119) {
    throw new Error("Invalid dividends row: must be 118 or 119.");
  }

  const supabase = getSupabaseAdmin();
  const [ymLookups, directResp] = await Promise.all([
    loadClientYmLookups_(sbCtx, supabase),
    anchor?.resolved && anchor.entityUuid && UUID_REGEX.test(anchor.entityUuid)
      ? supabase.from("pulse_outgoing_items").select("*").eq("client_id", sbCtx.clientId).eq("id", anchor.entityUuid).maybeSingle()
      : Promise.resolve({ data: null, error: null }),
  ]);
  if (directResp.error) throw new Error(`Failed loading dividend item ${anchor.entityUuid}: ${directResp.error.message}`);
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

  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Outgoings"]);
  return { handled: true, success: true, outgoingItemUuid: savedUuid, message: "Dividends updated successfully." };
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

  if (!job?.id) return { handled: false };
  if (parseVariableRetainerTag(job.job_name)) {
    return { handled: false };
  }

  const jobEffectiveTab = job.tab_type === "pipeline" ? "Pipeline" : "Confirmed";
  const norm = (v) => String(v ?? "").trim().toLowerCase();
  if (expectedJobName && job.job_name && norm(expectedJobName) !== norm(job.job_name)) {
    throw Object.assign(new Error("Job data has changed since it was opened. Please refresh and try again."), { statusCode: 409 });
  }
  if (expectedEndClientName && job.customer_name && norm(expectedEndClientName) !== norm(job.customer_name)) {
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
    const useNbFlags = nbRec.use_nb_flags && typeof nbRec.use_nb_flags === "object" ? { ...nbRec.use_nb_flags } : {};
    let useBudget = nbRec.use_budget_for_targets || "No";
    let dcPct = nbRec.direct_costs_pct || "0%";

    for (const w of nbWrites) {
      for (let r = w.minRow; r <= w.maxRow; r++) {
        const r0 = r - 1;
        const rowOffset = r - w.minRow;
        for (let c = w.minColIdx; c <= w.maxColIdx; c++) {
          const val = w.values?.[rowOffset]?.[c - w.minColIdx] ?? "";
          const norm = applyNormalizedCellWrite_(rawCells, customFormulas, `${r0}:${c}`, "NBtoFind", r0, c, val);
          if (r === 12 && c === 0) useBudget = String(norm.value ?? "").trim() || "No";
          if (r === 21 && c === 0) dcPct = String(norm.value ?? "").trim() || "0%";
          if (r === 3 && NBTF_MONTHLY_COL_SET.has(c)) {
            if (norm.value === "" && !norm.formula) delete revTargets[String(c)];
            else revTargets[String(c)] = norm.value;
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
        use_budget_for_targets: useBudget,
        direct_costs_pct: dcPct,
        manual_revenue_targets: revTargets,
        ym_manual_revenue_targets: convertColMapToYmMap(revTargets, ymLookups?.NBtoFind?.colToYm),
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
