/**
 * ============================================================================
 * PULSE PHASE 8A: PURE RELATIONAL FOUNDATION & ISOLATED SHEET BRIDGE LAYOUT
 * ============================================================================
 * Separates domain semantics (UUIDs, unlimited 1:N invoices/expenses, typed
 * fixed-retainer periods, `YYYY-MM` operating input periods, arithmetic-only
 * `field_formulas`, and `field_notes`) from Google Sheet presentation metadata
 * (`pulse_sheet_bridge_layout_map`: row numbers, 3-slot offsets, overflow child
 * rows, coordinate-based `sheet_cell_formulas`, and quiet-window auto-repack).
 *
 * Designed for zero-downtime expand -> backfill -> parity-verify -> cutover:
 *   - All functions degrade gracefully before Migration 0028 is applied.
 *   - `backfillPhase8Foundation` defaults `dryRun = true` (`AGENTS.md` Rule 15).
 *   - `verifyPhase8aFoundationParity` verifies both deterministic scenario
 *     suites and 16/16 live client cell-for-cell projection parity.
 * ============================================================================
 */

import fs from "fs";
import path from "path";
import { getSupabaseAdmin, isSupabaseConfigured } from "./supabaseClient.js";
import {
  resolveSupabaseSheetContext,
  invalidateSheetContextCache,
  expandClientTabFromStorage_,
} from "./masterEngineService.js";
import {
  preloadClientRelationalJobsBundle,
  projectRelationalModelToTabGrid,
  resolveAuthoritativeJobAnchor,
  resolveAuthoritativeSlotItemAnchor,
} from "./relationalJobsService.js";
import {
  preloadClientRelationalInputsBundle,
  reconstructRelationalTabFromBundle,
  parseSalariesTabToEmployees,
  parseOutgoingsTabToItems,
  parseNbToFindTabToRecord,
  parseBudgetTabToItems,
} from "./relationalInputsService.js";
import {
  evaluateSafeArithmetic,
  isActiveClientRow,
  isFixedScheduleRetainer,
  parseVariableRetainerTag,
  toSheetDateFormat,
} from "../utils/helpers.js";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/phase8BridgeLayoutService.js must never run in browser code.");
}

const MIGRATION_0028_PATH = path.join(
  process.cwd(),
  "supabase/migrations/0028_phase8a_pure_relational_foundation.sql"
);

const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const ALLOWED_PHASE8_MODES = new Set(["legacy_hybrid", "shadow", "pure_relational"]);
const MONTH_NAMES_3 = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

const MONTHLY_48_COLS = [
  6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17,
  21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32,
  36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47,
];

const SALARIES_SUBCOL_KEYS = [
  "salary",
  "ee_nic",
  "er_nic",
  "student_loan",
  "ee_pension",
  "er_pension",
  "paye",
];
const SALARIES_SUBCOL_INDEX_BY_KEY = new Map(SALARIES_SUBCOL_KEYS.map((k, idx) => [k, idx]));

const JOB_COL_TO_FIELD = new Map([
  [0, "customer_name"],
  [1, "job_name"],
  [2, "project_code"],
  [3, "date_confirmed"],
  [4, "lead_source"],
  [5, "jc_start_date"],
  [6, "jc_end_date"],
  [7, "jc_fixed_variable"],
  [8, "jc_job_revenue"],
  [9, "jc_likelihood_input"],
  [10, "jc_contractor_costs"],
  [16, "jc_external_costs"],
  [17, "recharged_expenses"],
  [19, "jc_prop_succ_fee_pct"],
  [21, "jc_prop_succ_fee_rec"],
  [27, "jc_inv_no"],
  [30, "uneven_split"],
  [32, "revenue"],
  [33, "direct_costs"],
  [34, "vat_applicable"],
  [35, "job_type"],
  [36, "product_line"],
  [37, "start_date"],
  [38, "end_date"],
  [39, "likelihood_pct"],
  [107, "copied_to_confirmed"],
]);
const JOB_FIELD_TO_COL = new Map([...JOB_COL_TO_FIELD.entries()].map(([c, f]) => [f, c]));

const INVOICE_REL_TO_FIELD = new Map([
  [0, "amount"],
  [1, "invoice_ref"],
  [2, "send_date"],
  [3, "days_to_pay"],
  [4, "status"],
  [5, "of_which_recharged"],
  [6, "cost_month"],
]);

const EXPENSE_REL_TO_FIELD = new Map([
  [0, "description"],
  [1, "amount"],
  [2, "vat_applicable"],
  [3, "received_date"],
  [4, "days_to_pay"],
  [5, "status"],
  [6, "external_app_id"],
]);

const EMPLOYEE_COL_TO_FIELD = new Map([
  [0, "employee_name"],
  [1, "role_title"],
  [2, "fte_salary"],
  [3, "fte"],
  [4, "start_date"],
  [5, "end_date"],
  [6, "delivery_pct"],
  [7, "student_loan_plan"],
  [8, "pension_pct"],
]);

const OUTGOING_COL_TO_FIELD = new Map([
  [0, "name"],
  [1, "vat_applicable"],
  [2, "invoice_timing"],
  [3, "payment_timing"],
  [4, "delivery_pct"],
  [5, "extra_col_5"],
]);

const BUDGET_COL_TO_FIELD = new Map([
  [0, "name"],
  [1, "equiv_or_pct"],
  [2, "start_date"],
  [3, "end_date"],
  [4, "delivery_pct"],
]);

const NBTF_ROW_TO_KEY = new Map([
  [2, "manual_revenue_targets"],
  [4, "manual_direct_costs"],
  [8, "use_targets"],
  [9, "total_income_targets"],
  [11, "use_budget_for_targets_or_budget_targets"],
  [19, "dc_calc_row"],
  [20, "direct_costs_pct"],
  [24, "use_nb_flags"],
]);

let _cachedMigration0028Sql = null;
let _schemaStatusCache = { checkedAt: 0, status: null };

function isMissingRelationOrColErr_(err) {
  const msg = String(err?.message || err || "");
  const code = String(err?.code || "");
  return (
    code === "42P01" ||
    code === "42703" ||
    code === "PGRST204" ||
    code === "PGRST205" ||
    /does not exist|schema cache|could not find the (table|column)/i.test(msg)
  );
}

function normalizeTextKey_(v) {
  return String(v ?? "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

function isNonEmptyCell_(v) {
  return v !== undefined && v !== null && v !== "";
}

function isFormulaStr_(v) {
  return typeof v === "string" && v.trim().startsWith("=");
}

function parseNumericOrDefault_(val, fallback = 0) {
  if (val === undefined || val === null || val === "") return fallback;
  if (typeof val === "number") return Number.isFinite(val) ? val : fallback;
  const s = String(val).trim();
  if (!s) return fallback;
  const isPct = s.endsWith("%");
  const n = Number(s.replace(/[£$€,\s%]/g, ""));
  if (!Number.isFinite(n)) return fallback;
  return isPct ? n / 100 : n;
}

function parseNullableLikelihood_(val) {
  if (val === undefined || val === null || val === "") return null;
  if (typeof val === "number") return Number.isFinite(val) ? val : null;
  const s = String(val).trim();
  if (!s) return null;
  const hasPct = s.includes("%");
  const n = Number(s.replace(/[%\s,]/g, ""));
  if (!Number.isFinite(n)) return null;
  return hasPct || (n > 1 && n <= 100) ? n / 100 : n;
}

function parseCellDateText_(val) {
  if (val === undefined || val === null || val === "") return "";
  if (typeof val === "number" && Number.isFinite(val) && val > 25000 && val < 90000) {
    const d = new Date(Math.round((val - 25569) * 86400 * 1000));
    if (!Number.isNaN(d.getTime())) {
      return toSheetDateFormat(new Date(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
    }
  }
  return String(val).trim();
}

function parseDateYearMonth_(val) {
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
  const iso = s.match(/^(\d{4})[-/](\d{1,2})(?:[-/]\d{1,2})?/);
  if (iso) return `${iso[1]}-${String(iso[2]).padStart(2, "0")}`;
  const dmy = s.match(/^(?:\d{1,2}[\s-/]+)?([A-Za-z]{3})[a-z]*[\s\-']*(\d{2,4})$/);
  if (dmy) {
    const mIdx = MONTH_NAMES_3.indexOf(dmy[1].toLowerCase());
    let yr = parseInt(dmy[2], 10);
    if (yr < 100) yr += yr <= 69 ? 2000 : 1900;
    if (mIdx >= 0 && Number.isFinite(yr)) {
      return `${yr}-${String(mIdx + 1).padStart(2, "0")}`;
    }
  }
  return "";
}

function safeCloneJson_(val, fallback = {}) {
  if (!val || typeof val !== "object") return fallback;
  return JSON.parse(JSON.stringify(val));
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

async function fetchAllRowsByClientId_(supabase, tableName, clientId, { selectCols = "*", orderCol = "id" } = {}) {
  const out = [];
  const seen = new Set();
  for (let from = 0; ; from += 1000) {
    let q = supabase.from(tableName).select(selectCols).eq("client_id", clientId);
    if (orderCol) q = q.order(orderCol, { ascending: true });
    const { data, error } = await q.range(from, from + 999);
    if (error) throw new Error(`${tableName} fetch failed: ${error.message}`);
    const rows = data || [];
    for (const r of rows) {
      if (r?.id) {
        if (seen.has(r.id)) continue;
        seen.add(r.id);
      }
      out.push(r);
    }
    if (rows.length < 1000) break;
  }
  return out;
}

// ============================================================================
// 1. SCHEMA READINESS & PHASE 8 MODE MANAGEMENT
// ============================================================================

/**
 * Reads migration 0028 SQL from disk once for PMA > Database 1-click copy.
 */
export function readMigration0028Sql() {
  if (_cachedMigration0028Sql !== null) return _cachedMigration0028Sql;
  try {
    _cachedMigration0028Sql = fs.existsSync(MIGRATION_0028_PATH)
      ? fs.readFileSync(MIGRATION_0028_PATH, "utf8")
      : "";
  } catch {
    _cachedMigration0028Sql = "";
  }
  return _cachedMigration0028Sql;
}

/**
 * Checks whether Migration 0028 tables and columns exist in Supabase.
 */
export async function checkPhase8SchemaStatus({ forceRefresh = false } = {}) {
  const migrationSql = readMigration0028Sql();
  if (!isSupabaseConfigured()) {
    return { configured: false, schemaReady: false, migrationSql, error: "Supabase is not configured." };
  }
  const now = Date.now();
  if (!forceRefresh && _schemaStatusCache.status && now - _schemaStatusCache.checkedAt < 30000) {
    return _schemaStatusCache.status;
  }

  const supabase = getSupabaseAdmin();
  try {
    const [layoutProbe, periodProbe, clientColProbe, jobColProbe, empColProbe, nbColProbe] = await Promise.all([
      supabase.from("pulse_sheet_bridge_layout_map").select("id").limit(1),
      supabase.from("pulse_retainer_periods").select("id").limit(1),
      supabase.from("clients").select("phase8_mode").limit(1),
      supabase.from("pulse_jobs").select("field_formulas, field_notes").limit(1),
      supabase.from("pulse_employees").select("monthly_ym_overrides, field_formulas").limit(1),
      supabase.from("pulse_nb_to_find").select("ym_manual_revenue_targets, salaries_rollups").limit(1),
    ]);

    const probes = [layoutProbe, periodProbe, clientColProbe, jobColProbe, empColProbe, nbColProbe];
    const errProbe = probes.find((p) => p?.error);
    const schemaReady = !errProbe;
    const status = {
      configured: true,
      schemaReady,
      migrationSql,
      ...(errProbe?.error && !isMissingRelationOrColErr_(errProbe.error) ? { error: errProbe.error.message } : {}),
    };
    _schemaStatusCache = { checkedAt: now, status };
    return status;
  } catch (err) {
    return { configured: true, schemaReady: false, migrationSql, error: err.message };
  }
}

/**
 * Returns compact Phase 8A fleet status for `getMasterEngineStatus` (`DbView.jsx`).
 */
export async function getPhase8FoundationOverviewStats(clientsData = []) {
  const schema = await checkPhase8SchemaStatus();
  const migrationSql = schema.migrationSql || readMigration0028Sql();

  let clientsOnLegacyHybrid = 0;
  let clientsOnShadow = 0;
  let clientsOnPureRelational = 0;
  for (const c of clientsData || []) {
    const m = String(c?.phase8_mode || c?.metadata?.phase8_mode || "legacy_hybrid").trim().toLowerCase();
    if (m === "pure_relational") clientsOnPureRelational++;
    else if (m === "shadow") clientsOnShadow++;
    else clientsOnLegacyHybrid++;
  }

  if (!schema.schemaReady || !isSupabaseConfigured()) {
    return {
      schemaReady: false,
      migrationSql,
      clientsOnLegacyHybrid,
      clientsOnShadow,
      clientsOnPureRelational,
      bridgeLayoutRowsCount: 0,
      retainerPeriodsCount: 0,
      pendingRepackClientsCount: 0,
    };
  }

  const supabase = getSupabaseAdmin();
  try {
    const [layoutCountRes, periodCountRes, pendingRepackRes] = await Promise.all([
      supabase.from("pulse_sheet_bridge_layout_map").select("id", { count: "exact", head: true }),
      supabase.from("pulse_retainer_periods").select("id", { count: "exact", head: true }),
      supabase
        .from("pulse_sheet_bridge_layout_map")
        .select("client_id")
        .eq("needs_repack", true)
        .limit(500),
    ]);
    const pendingClients = new Set((pendingRepackRes?.data || []).map((r) => r.client_id).filter(Boolean));
    return {
      schemaReady: true,
      migrationSql,
      clientsOnLegacyHybrid,
      clientsOnShadow,
      clientsOnPureRelational,
      bridgeLayoutRowsCount: Number(layoutCountRes?.count || 0),
      retainerPeriodsCount: Number(periodCountRes?.count || 0),
      pendingRepackClientsCount: pendingClients.size,
    };
  } catch {
    return {
      schemaReady: Boolean(schema.schemaReady),
      migrationSql,
      clientsOnLegacyHybrid,
      clientsOnShadow,
      clientsOnPureRelational,
      bridgeLayoutRowsCount: 0,
      retainerPeriodsCount: 0,
      pendingRepackClientsCount: 0,
    };
  }
}

/**
 * Transitions a client's `phase8_mode` after verifying schema readiness and layout backfill.
 */
export async function setClientPhase8Mode(clientName, targetMode) {
  const cleanMode = String(targetMode || "").trim().toLowerCase();
  if (!ALLOWED_PHASE8_MODES.has(cleanMode)) {
    throw new Error("Invalid phase8Mode. Expected 'legacy_hybrid', 'shadow', or 'pure_relational'.");
  }
  const schema = await checkPhase8SchemaStatus({ forceRefresh: true });
  if (!schema.schemaReady) {
    throw new Error("Migration 0028 must be applied in Supabase SQL Editor first.");
  }

  const supabase = getSupabaseAdmin();
  const ctx = await resolveSupabaseSheetContext({ clientName });
  if (!ctx?.clientId) throw new Error(`Client "${clientName}" not found.`);

  if (cleanMode !== "legacy_hybrid" && ctx.sheetBridgeMode && ctx.sheetBridgeMode !== "off") {
    const { count, error: cntErr } = await supabase
      .from("pulse_sheet_bridge_layout_map")
      .select("id", { count: "exact", head: true })
      .eq("client_id", ctx.clientId);
    if (cntErr) throw new Error(`Layout map verification failed: ${cntErr.message}`);
    if ((count || 0) === 0) {
      throw new Error(`Run Phase 8A backfill for "${ctx.clientName}" before enabling "${cleanMode}".`);
    }
  }

  const { data: clRow, error: clErr } = await supabase
    .from("clients")
    .select("id, metadata")
    .eq("id", ctx.clientId)
    .maybeSingle();
  if (clErr) throw new Error(`Failed reading client metadata: ${clErr.message}`);

  const nextMeta = {
    ...(clRow?.metadata && typeof clRow.metadata === "object" ? clRow.metadata : {}),
    phase8_mode: cleanMode,
    phase8_mode_updated_at: new Date().toISOString(),
  };

  const { error: updErr } = await supabase
    .from("clients")
    .update({ phase8_mode: cleanMode, metadata: nextMeta })
    .eq("id", ctx.clientId);
  if (updErr) throw new Error(`Failed updating phase8_mode: ${updErr.message}`);

  invalidateSheetContextCache(ctx.clientName);
  return { clientName: ctx.clientName, phase8Mode: cleanMode };
}

// ============================================================================
// 2. FORMULA CLASSIFICATION (`3.3`) & COORDINATE REWRITER
// ============================================================================

/**
 * Classifies a formula string into:
 *   - `'none'`: not a formula
 *   - `'arithmetic'`: pure numeric arithmetic (`=12*3750`, `=(43750+31500)/2`), safe for core `field_formulas`
 *   - `'sheet_coord'`: references spreadsheet cells, sheets, or spreadsheet functions (`=EOMONTH(AR6,0)+1`, `=AH18`), owned by Bridge
 */
export function classifyFormulaForPhase8(rawFormula) {
  if (!isFormulaStr_(rawFormula)) return "none";
  const body = String(rawFormula).trim().slice(1).trim();
  if (!body || /[A-Za-z_!$:]/.test(body)) return "sheet_coord";
  const evaluated = evaluateSafeArithmetic(`=${body}`);
  return typeof evaluated === "number" && Number.isFinite(evaluated) ? "arithmetic" : "sheet_coord";
}

function colIdxToLetter_(colIdx0) {
  let temp = Number(colIdx0) + 1;
  if (!Number.isInteger(temp) || temp < 1) return "A";
  let out = "";
  while (temp > 0) {
    const rem = (temp - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    temp = Math.floor((temp - 1) / 26);
  }
  return out;
}

function letterToColIdx0_(letters) {
  let n = 0;
  const up = String(letters || "").toUpperCase();
  for (let i = 0; i < up.length; i++) {
    n = n * 26 + (up.charCodeAt(i) - 64);
  }
  return n - 1;
}

/**
 * Splits coordinate-keyed `custom_formulas` & `cell_notes` into:
 *   - Core semantic `fieldFormulas` (arithmetic-only) + `fieldNotes`
 *   - Bridge-owned `sheetCellFormulas` (cell-coordinate formulas + `fg:` overrides) + `sheetCellNotes`
 */
export function splitEntityFormulasAndNotes({
  entityType,
  record,
  tabName = "Confirmed",
  colToYm = null,
}) {
  const fieldFormulas = {};
  const fieldNotes = {};
  const sheetCellFormulas = {};
  const sheetCellNotes = {};

  if (!record || typeof record !== "object") {
    return { fieldFormulas, fieldNotes, sheetCellFormulas, sheetCellNotes };
  }

  const rawFormulas = record.custom_formulas && typeof record.custom_formulas === "object" ? record.custom_formulas : {};
  const rawNotes = record.cell_notes && typeof record.cell_notes === "object" ? record.cell_notes : {};

  if (entityType === "job") {
    for (const [k, v] of Object.entries(rawFormulas)) {
      if (PROTOTYPE_KEYS.has(k)) continue;
      if (k.startsWith("fg:")) {
        sheetCellFormulas[k] = v;
        continue;
      }
      const colon = k.indexOf(":");
      const rowOff = colon > 0 ? parseInt(k.slice(0, colon), 10) : 0;
      const colIdx = colon > 0 ? parseInt(k.slice(colon + 1), 10) : parseInt(k, 10);
      const cls = classifyFormulaForPhase8(v);
      const fieldName = rowOff === 0 ? JOB_COL_TO_FIELD.get(colIdx) : null;
      if (cls === "arithmetic" && fieldName) {
        fieldFormulas[fieldName] = v;
      } else {
        sheetCellFormulas[k] = v;
      }
    }
    for (const [k, nStr] of Object.entries(rawNotes)) {
      if (PROTOTYPE_KEYS.has(k) || !nStr) continue;
      const colon = k.indexOf(":");
      const rowOff = colon > 0 ? parseInt(k.slice(0, colon), 10) : 0;
      const colIdx = colon > 0 ? parseInt(k.slice(colon + 1), 10) : parseInt(k, 10);
      const fieldName = rowOff === 0 ? JOB_COL_TO_FIELD.get(colIdx) : null;
      if (fieldName) fieldNotes[fieldName] = String(nStr);
      sheetCellNotes[k] = String(nStr);
    }
    return { fieldFormulas, fieldNotes, sheetCellFormulas, sheetCellNotes };
  }

  if (entityType === "job_invoice" || entityType === "job_expense") {
    const fieldMap = entityType === "job_invoice" ? INVOICE_REL_TO_FIELD : EXPENSE_REL_TO_FIELD;
    for (const [k, v] of Object.entries(rawFormulas)) {
      if (PROTOTYPE_KEYS.has(k)) continue;
      if (k.startsWith("fg:")) {
        sheetCellFormulas[k] = v;
        continue;
      }
      const relIdx = parseInt(k, 10);
      const fieldName = fieldMap.get(relIdx);
      if (classifyFormulaForPhase8(v) === "arithmetic" && fieldName) {
        fieldFormulas[fieldName] = v;
      } else {
        sheetCellFormulas[k] = v;
      }
    }
    for (const [k, nStr] of Object.entries(rawNotes)) {
      if (PROTOTYPE_KEYS.has(k) || !nStr) continue;
      const relIdx = parseInt(k, 10);
      const fieldName = fieldMap.get(relIdx);
      if (fieldName) fieldNotes[fieldName] = String(nStr);
      sheetCellNotes[k] = String(nStr);
    }
    return { fieldFormulas, fieldNotes, sheetCellFormulas, sheetCellNotes };
  }

  if (entityType === "employee" || entityType === "outgoing_item" || entityType === "budget_item") {
    const scalarMap =
      entityType === "employee"
        ? EMPLOYEE_COL_TO_FIELD
        : entityType === "outgoing_item"
          ? OUTGOING_COL_TO_FIELD
          : BUDGET_COL_TO_FIELD;

    const mapColToSemanticField = (colIdx) => {
      if (scalarMap.has(colIdx)) return scalarMap.get(colIdx);
      if (colToYm instanceof Map && colToYm.has(colIdx)) {
        return `ym:${colToYm.get(colIdx)}`;
      }
      return null;
    };

    for (const [k, v] of Object.entries(rawFormulas)) {
      if (PROTOTYPE_KEYS.has(k)) continue;
      if (k.startsWith("fg:")) {
        sheetCellFormulas[k] = v;
        continue;
      }
      const colIdx = parseInt(k, 10);
      const semKey = Number.isInteger(colIdx) ? mapColToSemanticField(colIdx) : null;
      if (classifyFormulaForPhase8(v) === "arithmetic" && semKey) {
        fieldFormulas[semKey] = v;
      } else {
        sheetCellFormulas[k] = v;
      }
    }
    for (const [k, nStr] of Object.entries(rawNotes)) {
      if (PROTOTYPE_KEYS.has(k) || !nStr) continue;
      const colIdx = parseInt(k, 10);
      const semKey = Number.isInteger(colIdx) ? mapColToSemanticField(colIdx) : null;
      if (semKey) fieldNotes[semKey] = String(nStr);
      sheetCellNotes[k] = String(nStr);
    }
    return { fieldFormulas, fieldNotes, sheetCellFormulas, sheetCellNotes };
  }

  if (entityType === "nb_to_find") {
    for (const [k, v] of Object.entries(rawFormulas)) {
      if (PROTOTYPE_KEYS.has(k)) continue;
      if (k.startsWith("fg:")) {
        sheetCellFormulas[k] = v;
        continue;
      }
      const colon = k.indexOf(":");
      const r0 = colon > 0 ? parseInt(k.slice(0, colon), 10) : -1;
      const colIdx = colon > 0 ? parseInt(k.slice(colon + 1), 10) : -1;
      const rowKey = NBTF_ROW_TO_KEY.get(r0);
      const ym = colIdx === 0 ? "setting" : colToYm instanceof Map ? colToYm.get(colIdx) : "";
      if (classifyFormulaForPhase8(v) === "arithmetic" && rowKey && ym) {
        fieldFormulas[`${rowKey}:${ym}`] = v;
      } else {
        sheetCellFormulas[k] = v;
      }
    }
    for (const [k, nStr] of Object.entries(rawNotes)) {
      if (PROTOTYPE_KEYS.has(k) || !nStr) continue;
      const colon = k.indexOf(":");
      const r0 = colon > 0 ? parseInt(k.slice(0, colon), 10) : -1;
      const colIdx = colon > 0 ? parseInt(k.slice(colon + 1), 10) : -1;
      const rowKey = NBTF_ROW_TO_KEY.get(r0);
      const ym = colIdx === 0 ? "setting" : colToYm instanceof Map ? colToYm.get(colIdx) : "";
      if (rowKey && ym) fieldNotes[`${rowKey}:${ym}`] = String(nStr);
      sheetCellNotes[k] = String(nStr);
    }
  }

  return { fieldFormulas, fieldNotes, sheetCellFormulas, sheetCellNotes };
}

/**
 * Rewrites unanchored local A1 cell references in a Google-Sheet formula when
 * the Bridge re-packs an item onto a new row or horizontal slot. Cross-tab refs
 * (`KeyInfo!$D$13`) and `$`-anchored coordinates (`$A$112`, `G$9`) are left untouched.
 */
export function rewriteSheetFormulaForRowAndSlotShift(
  formulaStr,
  {
    oldRow1,
    newRow1,
    oldSlotStartCol0 = null,
    newSlotStartCol0 = null,
    slotColCount = 7,
  } = {}
) {
  if (!isFormulaStr_(formulaStr)) return formulaStr;
  const rowDelta = Number.isInteger(oldRow1) && Number.isInteger(newRow1) ? newRow1 - oldRow1 : 0;
  const colDelta =
    Number.isInteger(oldSlotStartCol0) && Number.isInteger(newSlotStartCol0)
      ? newSlotStartCol0 - oldSlotStartCol0
      : 0;
  if (rowDelta === 0 && colDelta === 0) return formulaStr;

  // Preserve quoted string literals verbatim while rewriting unanchored A1 cell refs outside quotes.
  const segments = String(formulaStr).split(/("(?:""|[^"])*")/);
  return segments
    .map((seg, idx) => {
      if (idx % 2 === 1) return seg; // Inside string literal
      return seg.replace(
        /((?:'[^']+'|[A-Za-z0-9_]+)!)?(\$?)([A-Z]{1,3})(\$?)(\d+)\b(?!\s*\()/g,
        (full, sheetPrefix, colDollar, colLetters, rowDollar, rowDigits) => {
          if (sheetPrefix) return full; // Never shift cross-sheet refs like KeyInfo!$D$13
          const parsedRow = parseInt(rowDigits, 10);
          let nextColLetters = colLetters;
          let nextRow = parsedRow;

          if (!rowDollar && rowDelta !== 0 && parsedRow === oldRow1) {
            nextRow = Math.max(2, parsedRow + rowDelta);
          }
          if (!colDollar && colDelta !== 0 && Number.isInteger(oldSlotStartCol0)) {
            const c0 = letterToColIdx0_(colLetters);
            if (c0 >= oldSlotStartCol0 && c0 < oldSlotStartCol0 + slotColCount) {
              nextColLetters = colIdxToLetter_(c0 + colDelta);
            }
          }
          return `${colDollar}${nextColLetters}${rowDollar}${nextRow}`;
        }
      );
    })
    .join("");
}

// ============================================================================
// 3. FIXED RETAINER PERIODS EXTRACTOR & RECONSTRUCTOR
// ============================================================================

/**
 * Determines whether a `pulse_jobs` row represents a multi-row fixed-schedule
 * retainer (as opposed to a variable retainer or project job).
 */
export function isFixedScheduleRetainerJob(job, seriesById = null) {
  if (!job) return false;
  if (job.retainer_series_id && seriesById instanceof Map) {
    const s = seriesById.get(job.retainer_series_id);
    if (s) return s.series_type === "fixed";
  }
  const pseudoRow = new Array(38).fill("");
  pseudoRow[30] = job.uneven_split || "";
  pseudoRow[35] = job.job_type || "";
  return isFixedScheduleRetainer(pseudoRow);
}

/**
 * Extracts typed `pulse_retainer_periods` records from a fixed-schedule
 * retainer's legacy child-row `extra_fields` (`1..sheet_child_row_count`) and
 * matches child invoices/expenses to each `retainer_period_id` candidate.
 */
export function extractFixedRetainerPeriodsForJob({
  job,
  seriesById = null,
  invoicesForJob = [],
  expensesForJob = [],
}) {
  if (!job || !isFixedScheduleRetainerJob(job, seriesById)) {
    return { periods: [], invoicePeriodLinks: [], expensePeriodLinks: [] };
  }

  const childCount = Math.max(0, Number(job.sheet_child_row_count) || 0);
  const extra = job.extra_fields && typeof job.extra_fields === "object" ? job.extra_fields : {};
  const customFormulas = job.custom_formulas && typeof job.custom_formulas === "object" ? job.custom_formulas : {};
  const cellNotes = job.cell_notes && typeof job.cell_notes === "object" ? job.cell_notes : {};

  // Discover max offset present either in sheet_child_row_count, extra_fields, invoices, or expenses
  let maxOffset = childCount;
  for (const k of Object.keys(extra)) {
    if (k.startsWith("_") || PROTOTYPE_KEYS.has(k)) continue;
    const colon = k.indexOf(":");
    if (colon > 0) {
      const off = parseInt(k.slice(0, colon), 10);
      if (Number.isInteger(off) && off > maxOffset) maxOffset = off;
    }
  }
  for (const inv of invoicesForJob || []) {
    const off = Number(inv.row_offset) || 0;
    if (off > maxOffset) maxOffset = off;
  }
  for (const exp of expensesForJob || []) {
    const off = Number(exp.row_offset) || 0;
    if (off > maxOffset) maxOffset = off;
  }

  if (maxOffset <= 0) {
    return { periods: [], invoicePeriodLinks: [], expensePeriodLinks: [] };
  }

  const periods = [];
  const periodsByOffset = new Map();
  const invByOffset = new Map();
  for (const inv of invoicesForJob || []) {
    const off = Number(inv.row_offset) || 0;
    if (off > 0) {
      if (!invByOffset.has(off)) invByOffset.set(off, []);
      invByOffset.get(off).push(inv);
    }
  }

  for (let off = 1; off <= maxOffset; off++) {
    const prefix = `${off}:`;
    const childCols = {};
    const fieldFormulas = {};
    const fieldNotes = {};
    const sheetCellFormulas = {};
    const sheetCellNotes = {};

    for (const [k, v] of Object.entries(extra)) {
      if (!k.startsWith(prefix)) continue;
      const c = parseInt(k.slice(prefix.length), 10);
      if (Number.isInteger(c)) childCols[String(c)] = v;
    }

    for (const [k, v] of Object.entries(customFormulas)) {
      if (PROTOTYPE_KEYS.has(k)) continue;
      if (k.startsWith(`fg:${prefix}`)) {
        sheetCellFormulas[`fg:${k.slice(3 + prefix.length)}`] = v;
      } else if (k.startsWith(prefix)) {
        const c = parseInt(k.slice(prefix.length), 10);
        const fName = JOB_COL_TO_FIELD.get(c);
        if (classifyFormulaForPhase8(v) === "arithmetic" && fName) {
          fieldFormulas[fName] = v;
        } else {
          sheetCellFormulas[String(c)] = v;
        }
      }
    }

    for (const [k, nStr] of Object.entries(cellNotes)) {
      if (!k.startsWith(prefix) || !nStr) continue;
      const c = parseInt(k.slice(prefix.length), 10);
      const fName = JOB_COL_TO_FIELD.get(c);
      if (fName) fieldNotes[fName] = String(nStr);
      sheetCellNotes[String(c)] = String(nStr);
    }

    const rowInvs = invByOffset.get(off) || [];
    const primaryInv = rowInvs[0] || null;
    const periodStartRaw = Object.prototype.hasOwnProperty.call(childCols, "37") ? childCols["37"] : "";
    const periodEndRaw = Object.prototype.hasOwnProperty.call(childCols, "38") ? childCols["38"] : "";
    const derivedYm =
      parseDateYearMonth_(periodStartRaw) ||
      parseDateYearMonth_(primaryInv?.send_date) ||
      "";

    const period = {
      client_id: job.client_id,
      client_name: job.client_name || "",
      tab_type: job.tab_type,
      retainer_series_id: job.retainer_series_id || null,
      job_id: job.id,
      period_index: off - 1,
      period_ym: derivedYm,
      customer_name: Object.prototype.hasOwnProperty.call(childCols, "0")
        ? String(childCols["0"] ?? "").trim()
        : job.customer_name || "",
      job_name: Object.prototype.hasOwnProperty.call(childCols, "1")
        ? String(childCols["1"] ?? "").trim()
        : job.job_name || "",
      project_code: Object.prototype.hasOwnProperty.call(childCols, "2")
        ? String(childCols["2"] ?? "").trim()
        : "",
      start_date: parseCellDateText_(periodStartRaw),
      end_date: parseCellDateText_(periodEndRaw),
      revenue: Object.prototype.hasOwnProperty.call(childCols, "32")
        ? parseNumericOrDefault_(childCols["32"], 0)
        : 0,
      direct_costs: Object.prototype.hasOwnProperty.call(childCols, "33")
        ? parseNumericOrDefault_(childCols["33"], 0)
        : 0,
      vat_applicable: Object.prototype.hasOwnProperty.call(childCols, "34")
        ? String(childCols["34"] ?? "").trim()
        : "",
      job_type: Object.prototype.hasOwnProperty.call(childCols, "35")
        ? String(childCols["35"] ?? "").trim()
        : "",
      product_line: Object.prototype.hasOwnProperty.call(childCols, "36")
        ? String(childCols["36"] ?? "").trim()
        : "",
      likelihood_pct: Object.prototype.hasOwnProperty.call(childCols, "39")
        ? parseNullableLikelihood_(childCols["39"])
        : null,
      field_formulas: fieldFormulas,
      field_notes: fieldNotes,
      metadata: {
        sourceRowOffset: off,
        childCols,
        ...(Object.keys(sheetCellFormulas).length > 0 ? { sheetCellFormulas } : {}),
        ...(Object.keys(sheetCellNotes).length > 0 ? { sheetCellNotes } : {}),
      },
    };
    periods.push(period);
    periodsByOffset.set(off, period);
  }

  const invoicePeriodLinks = [];
  for (const inv of invoicesForJob || []) {
    const off = Number(inv.row_offset) || 0;
    if (off > 0 && periodsByOffset.has(off)) {
      invoicePeriodLinks.push({ invoiceId: inv.id, periodIndex: off - 1 });
    }
  }
  const expensePeriodLinks = [];
  for (const exp of expensesForJob || []) {
    const off = Number(exp.row_offset) || 0;
    if (off > 0 && periodsByOffset.has(off)) {
      expensePeriodLinks.push({ expenseId: exp.id, periodIndex: off - 1 });
    }
  }

  return { periods, invoicePeriodLinks, expensePeriodLinks };
}

// ============================================================================
// 4. OPERATING INPUTS `YYYY-MM` BIDIRECTIONAL MAPPER
// ============================================================================

/**
 * Resolves exact 0-based colIdx <-> YYYY-MM lookups for a client's `Outgoings`,
 * `Budget`, `NBtoFind`, and `Salaries` tabs from stored row-0 rollup headers.
 */
export function buildClientHeaderYmLookups({ rollups = {}, inputsBundle = null } = {}) {
  const effectiveRollups =
    rollups && Object.keys(rollups).length > 0
      ? rollups
      : inputsBundle?.rollups || {};

  const buildStandard48 = (row0Obj = {}, fallbackRow0 = {}) => {
    const colToYm = new Map();
    const ymToCol = new Map();
    for (const c of MONTHLY_48_COLS) {
      const k = String(c);
      const raw = isNonEmptyCell_(row0Obj[k]) ? row0Obj[k] : fallbackRow0[k];
      const ym = parseDateYearMonth_(raw);
      if (ym) {
        colToYm.set(c, ym);
        if (!ymToCol.has(ym)) ymToCol.set(ym, c);
      }
    }
    return { colToYm, ymToCol };
  };

  const outRow0 = effectiveRollups?._outgoingsRollups?.rows?.["0"] || {};
  const budRow0 = effectiveRollups?._budgetRollups?.rows?.["0"] || {};
  const nbRow0 = effectiveRollups?.["0"] || {};
  const salRow0 = effectiveRollups?._salariesRollups?.rows?.["0"] || {};

  const outgoings = buildStandard48(outRow0, budRow0);
  const budget = buildStandard48(budRow0, outRow0);
  const nbToFind = buildStandard48(nbRow0, outRow0);

  // Salaries uses 7-column month blocks starting at col 11 (`11, 18, 25, ...`)
  const salColToKey = new Map();
  const salKeyToCol = new Map();
  const salBaseColToYm = new Map();
  const salBaseYmToCol = new Map();
  for (const [k, v] of Object.entries(salRow0)) {
    const c = parseInt(k, 10);
    if (!Number.isInteger(c) || c < 11) continue;
    if ((c - 11) % 7 !== 0) continue;
    const ym = parseDateYearMonth_(v);
    if (!ym) continue;
    salBaseColToYm.set(c, ym);
    if (!salBaseYmToCol.has(ym)) salBaseYmToCol.set(ym, c);
    for (let sub = 0; sub < 7; sub++) {
      const subName = SALARIES_SUBCOL_KEYS[sub] || `col${sub}`;
      const semKey = `${ym}:${subName}`;
      salColToKey.set(c + sub, semKey);
      if (!salKeyToCol.has(semKey)) salKeyToCol.set(semKey, c + sub);
    }
  }

  return {
    Outgoings: outgoings,
    Budget: budget,
    NBtoFind: nbToFind,
    Salaries: {
      colToKey: salColToKey,
      keyToCol: salKeyToCol,
      baseColToYm: salBaseColToYm,
      baseYmToCol: salBaseYmToCol,
    },
  };
}

/**
 * Losslessly converts a column-keyed monthly map (`{ "6": 1200, ... }`) into a
 * semantic `YYYY-MM` map (`{ "2025-04": 1200, ... }`), preserving unmapped cols
 * under `col:<idx>` only if header lookup lacks that column.
 */
export function convertColMapToYmMap(colMap = {}, colToYm = new Map()) {
  const out = {};
  if (!colMap || typeof colMap !== "object") return out;
  for (const [k, v] of Object.entries(colMap)) {
    if (PROTOTYPE_KEYS.has(k)) continue;
    const c = parseInt(k, 10);
    if (Number.isInteger(c) && colToYm instanceof Map && colToYm.has(c)) {
      out[colToYm.get(c)] = v;
    } else if (Number.isInteger(c)) {
      out[`col:${c}`] = v;
    } else {
      out[k] = v;
    }
  }
  return out;
}

/**
 * Inverse converter from `YYYY-MM` map back to 0-based spreadsheet column map.
 */
export function convertYmMapToColMap(ymMap = {}, ymToCol = new Map()) {
  const out = {};
  if (!ymMap || typeof ymMap !== "object") return out;
  for (const [k, v] of Object.entries(ymMap)) {
    if (PROTOTYPE_KEYS.has(k)) continue;
    if (ymToCol instanceof Map && ymToCol.has(k)) {
      out[String(ymToCol.get(k))] = v;
    } else if (k.startsWith("col:")) {
      out[k.slice(4)] = v;
    } else if (/^\d+$/.test(k)) {
      out[k] = v;
    }
  }
  return out;
}

export function convertSalariesColMapToSemanticMap(colMap = {}, salariesLookup = null) {
  const out = {};
  if (!colMap || typeof colMap !== "object") return out;
  const colToKey = salariesLookup?.colToKey;
  for (const [k, v] of Object.entries(colMap)) {
    if (PROTOTYPE_KEYS.has(k)) continue;
    const c = parseInt(k, 10);
    if (Number.isInteger(c)) {
      if (c < 11) {
        out[`scalar:${c}`] = v;
      } else if (colToKey instanceof Map && colToKey.has(c)) {
        out[colToKey.get(c)] = v;
      } else {
        out[`col:${c}`] = v;
      }
    } else {
      out[k] = v;
    }
  }
  return out;
}

export function convertSalariesSemanticMapToColMap(semMap = {}, salariesLookup = null) {
  const out = {};
  if (!semMap || typeof semMap !== "object") return out;
  const keyToCol = salariesLookup?.keyToCol;
  const baseYmToCol = salariesLookup?.baseYmToCol;
  for (const [k, v] of Object.entries(semMap)) {
    if (PROTOTYPE_KEYS.has(k)) continue;
    if (k.startsWith("scalar:")) {
      out[k.slice(7)] = v;
    } else if (k.startsWith("col:")) {
      out[k.slice(4)] = v;
    } else if (keyToCol instanceof Map && keyToCol.has(k)) {
      out[String(keyToCol.get(k))] = v;
    } else {
      const colon = k.indexOf(":");
      if (colon > 0 && baseYmToCol instanceof Map) {
        const ym = k.slice(0, colon);
        const subKey = k.slice(colon + 1);
        const baseCol = baseYmToCol.get(ym);
        const subIdx = SALARIES_SUBCOL_INDEX_BY_KEY.get(subKey);
        if (Number.isInteger(baseCol) && Number.isInteger(subIdx)) {
          out[String(baseCol + subIdx)] = v;
        }
      }
    }
  }
  return out;
}

// ============================================================================
// 5. VIRTUAL SLOT PACKER & INBOUND GOOGLE SHEET ALIGNMENT (`3.1` & `3.4`)
// ============================================================================

/**
 * Deterministic Phase 8 layout packer. Assigns virtual `(sheetRowNum, rowOffset,
 * slotIndex)` coordinates purely from domain order + `pulse_retainer_periods`
 * (or honors explicit pinned Bridge map coordinates when `honorPinnedBridgeLayout`
 * is true prior to a quiet-window repack).
 */
export function packTabJobsToVirtualLayout({
  jobs = [],
  invoicesByJobId = new Map(),
  expensesByJobId = new Map(),
  retainerPeriodsByJobId = new Map(),
  seriesById = new Map(),
  bridgeLayoutByEntityKey = null,
  honorPinnedBridgeLayout = false,
  startRowNum = 2,
} = {}) {
  const placements = [];
  let cursorRow = Math.max(2, Number(startRowNum) || 2);

  const orderedJobs = [...(jobs || [])].sort((a, b) => {
    if (honorPinnedBridgeLayout && bridgeLayoutByEntityKey instanceof Map) {
      const pa = bridgeLayoutByEntityKey.get(`job:${a.id}`)?.sheet_row_num;
      const pb = bridgeLayoutByEntityKey.get(`job:${b.id}`)?.sheet_row_num;
      if (Number.isInteger(pa) && Number.isInteger(pb) && pa !== pb) return pa - pb;
    }
    const ra = Number(a.sheet_row_num);
    const rb = Number(b.sheet_row_num);
    if (Number.isInteger(ra) && Number.isInteger(rb) && ra !== rb) return ra - rb;
    return (Number(a.sort_order) || 0) - (Number(b.sort_order) || 0);
  });

  for (const job of orderedJobs) {
    const jobInvoices = [...(invoicesByJobId.get(job.id) || [])];
    const jobExpenses = [...(expensesByJobId.get(job.id) || [])];
    const periods = [...(retainerPeriodsByJobId.get(job.id) || [])].sort(
      (a, b) => (Number(a.period_index) || 0) - (Number(b.period_index) || 0)
    );
    const pinnedJob =
      honorPinnedBridgeLayout && bridgeLayoutByEntityKey instanceof Map
        ? bridgeLayoutByEntityKey.get(`job:${job.id}`)
        : null;

    const jobStartRow =
      pinnedJob && Number.isInteger(pinnedJob.sheet_row_num)
        ? pinnedJob.sheet_row_num
        : cursorRow;

    const isFixedRet = isFixedScheduleRetainerJob(job, seriesById) && periods.length > 0;
    const invPlacements = [];
    const expPlacements = [];
    let childCount = 0;

    if (isFixedRet) {
      childCount = periods.length;
      const periodIndexById = new Map(periods.map((p) => [p.id, p.period_index]));

      // Group invoices & expenses per period offset (period_index + 1), parent off = 0 if any
      const invByOff = new Map();
      for (const inv of jobInvoices) {
        const pIdx = inv.retainer_period_id ? periodIndexById.get(inv.retainer_period_id) : undefined;
        const off =
          Number.isInteger(pIdx)
            ? pIdx + 1
            : honorPinnedBridgeLayout && bridgeLayoutByEntityKey?.get(`job_invoice:${inv.id}`)
              ? bridgeLayoutByEntityKey.get(`job_invoice:${inv.id}`).row_offset
              : Math.max(0, Number(inv.row_offset) || 0);
        if (!invByOff.has(off)) invByOff.set(off, []);
        invByOff.get(off).push(inv);
      }
      for (const [off, list] of invByOff.entries()) {
        list.sort((a, b) => (Number(a.slot_order) || 0) - (Number(b.slot_order) || 0));
        list.forEach((inv, i) => {
          const pin = honorPinnedBridgeLayout ? bridgeLayoutByEntityKey?.get(`job_invoice:${inv.id}`) : null;
          const rowOff = pin ? pin.row_offset : off;
          const slotIdx = pin && Number.isInteger(pin.slot_index) ? pin.slot_index : i % 3;
          childCount = Math.max(childCount, rowOff);
          invPlacements.push({ invoice: inv, rowOffset: rowOff, slotIndex: slotIdx });
        });
      }

      const expByOff = new Map();
      for (const exp of jobExpenses) {
        const pIdx = exp.retainer_period_id ? periodIndexById.get(exp.retainer_period_id) : undefined;
        const off =
          Number.isInteger(pIdx)
            ? pIdx + 1
            : honorPinnedBridgeLayout && bridgeLayoutByEntityKey?.get(`job_expense:${exp.id}`)
              ? bridgeLayoutByEntityKey.get(`job_expense:${exp.id}`).row_offset
              : Math.max(0, Number(exp.row_offset) || 0);
        if (!expByOff.has(off)) expByOff.set(off, []);
        expByOff.get(off).push(exp);
      }
      for (const [off, list] of expByOff.entries()) {
        list.sort((a, b) => (Number(a.slot_order) || 0) - (Number(b.slot_order) || 0));
        list.forEach((exp, i) => {
          const pin = honorPinnedBridgeLayout ? bridgeLayoutByEntityKey?.get(`job_expense:${exp.id}`) : null;
          const rowOff = pin ? pin.row_offset : off;
          const slotIdx = pin && Number.isInteger(pin.slot_index) ? pin.slot_index : i % 3;
          childCount = Math.max(childCount, rowOff);
          expPlacements.push({ expense: exp, rowOffset: rowOff, slotIndex: slotIdx });
        });
      }
    } else {
      // Standard project or variable retainer: pack real items first, placeholders after, 3 per row
      const sortPackable = (a, b) => {
        const ap = a.is_placeholder ? 1 : 0;
        const bp = b.is_placeholder ? 1 : 0;
        if (ap !== bp) return ap - bp;
        return (Number(a.slot_order) || 0) - (Number(b.slot_order) || 0);
      };
      jobInvoices.sort(sortPackable);
      jobExpenses.sort(sortPackable);

      jobInvoices.forEach((inv, idx) => {
        const pin = honorPinnedBridgeLayout ? bridgeLayoutByEntityKey?.get(`job_invoice:${inv.id}`) : null;
        const rowOffset = pin && Number.isInteger(pin.row_offset) ? pin.row_offset : Math.floor(idx / 3);
        const slotIndex = pin && Number.isInteger(pin.slot_index) ? pin.slot_index : idx % 3;
        childCount = Math.max(childCount, rowOffset);
        invPlacements.push({ invoice: inv, rowOffset, slotIndex });
      });

      jobExpenses.forEach((exp, idx) => {
        const pin = honorPinnedBridgeLayout ? bridgeLayoutByEntityKey?.get(`job_expense:${exp.id}`) : null;
        const rowOffset = pin && Number.isInteger(pin.row_offset) ? pin.row_offset : Math.floor(idx / 3);
        const slotIndex = pin && Number.isInteger(pin.slot_index) ? pin.slot_index : idx % 3;
        childCount = Math.max(childCount, rowOffset);
        expPlacements.push({ expense: exp, rowOffset, slotIndex });
      });

      if (pinnedJob && Number.isInteger(pinnedJob.child_row_count)) {
        childCount = Math.max(childCount, pinnedJob.child_row_count);
      }
    }

    placements.push({
      job,
      sheetRowNum: jobStartRow,
      childRowCount: childCount,
      periods,
      invPlacements,
      expPlacements,
    });
    cursorRow = Math.max(cursorRow + childCount + 1, jobStartRow + childCount + 1);
  }

  return placements;
}

/**
 * Aligns inbound human Google Sheet edits against `pulse_sheet_bridge_layout_map`
 * before mutating SQL tables so:
 *   1. Deleting e.g. Invoice 2 of 4 against a 2-row project job deletes ONLY
 *      that invoice's UUID while preserving neighbours' exact UUIDs.
 *   2. Inserting rows above shifts `sheet_row_num` on matching entities by identity
 *      (`project_code` / `(customer, job, start_date)` / `invoice_ref` / `external_app_id`)
 *      rather than stealing a neighbour's UUID.
 *   3. Sets `needsRepack = true` whenever slot gaps or empty trailing child rows exist.
 */
export function reconcileInboundSheetJobSlotsWithBridgeMap({
  existingJobs = [],
  existingInvoices = [],
  existingExpenses = [],
  bridgeLayoutRows = [],
  liveParsedJobs = [],
} = {}) {
  const layoutByEntity = new Map();
  for (const row of bridgeLayoutRows || []) {
    if (row?.entity_type && row?.entity_id) {
      layoutByEntity.set(`${row.entity_type}:${row.entity_id}`, row);
    }
  }

  const jobById = new Map((existingJobs || []).map((j) => [j.id, j]));
  const invByJob = new Map();
  for (const inv of existingInvoices || []) {
    if (!invByJob.has(inv.job_id)) invByJob.set(inv.job_id, []);
    invByJob.get(inv.job_id).push(inv);
  }
  const expByJob = new Map();
  for (const exp of existingExpenses || []) {
    if (!expByJob.has(exp.job_id)) expByJob.set(exp.job_id, []);
    expByJob.get(exp.job_id).push(exp);
  }

  const matchedJobIds = new Set();
  const matchedInvoiceIds = new Set();
  const matchedExpenseIds = new Set();
  const jobMatches = [];
  let needsRepack = false;

  const findJobMatch = (parsedJob) => {
    const pc = normalizeTextKey_(parsedJob.project_code);
    if (pc) {
      const hit = (existingJobs || []).find(
        (j) => !matchedJobIds.has(j.id) && normalizeTextKey_(j.project_code) === pc
      );
      if (hit) return hit;
    }
    const cust = normalizeTextKey_(parsedJob.customer_name);
    const name = normalizeTextKey_(parsedJob.job_name);
    const sd = String(parsedJob.start_date || "").trim();
    const idCandidates = (existingJobs || []).filter(
      (j) =>
        !matchedJobIds.has(j.id) &&
        normalizeTextKey_(j.customer_name) === cust &&
        normalizeTextKey_(j.job_name) === name
    );
    if (idCandidates.length === 1) return idCandidates[0];
    if (idCandidates.length > 1) {
      const exactSd = idCandidates.find((j) => String(j.start_date || "").trim() === sd);
      if (exactSd) return exactSd;
      return idCandidates.sort((a, b) => {
        const ar = layoutByEntity.get(`job:${a.id}`)?.sheet_row_num ?? a.sheet_row_num ?? 0;
        const br = layoutByEntity.get(`job:${b.id}`)?.sheet_row_num ?? b.sheet_row_num ?? 0;
        return Math.abs(ar - parsedJob.sheet_row_num) - Math.abs(br - parsedJob.sheet_row_num);
      })[0];
    }
    return null;
  };

  const matchSlotItems = ({ existingItems, parsedItems, entityType, refField }) => {
    const kept = [];
    const inserted = [];
    const usedIds = new Set();

    // Pass 1: exact non-placeholder semantic identity (`invoice_ref` or `external_app_id`)
    const unmatchedParsed = [];
    for (const pi of parsedItems || []) {
      const refVal = normalizeTextKey_(pi[refField]);
      const pinHit = refVal && !pi.is_placeholder
        ? (existingItems || []).find((ei) => !usedIds.has(ei.id) && normalizeTextKey_(ei[refField]) === refVal)
        : null;
      if (pinHit) {
        usedIds.add(pinHit.id);
        kept.push({ parsed: pi, existingId: pinHit.id });
      } else {
        unmatchedParsed.push(pi);
      }
    }

    // Pass 2: match remaining items by pinned `(row_offset, slot_index)` from Bridge layout map
    for (const pi of unmatchedParsed) {
      const pinHit = (existingItems || []).find((ei) => {
        if (usedIds.has(ei.id)) return false;
        const lm = layoutByEntity.get(`${entityType}:${ei.id}`);
        const pinOff = lm ? Number(lm.row_offset) : Number(ei.row_offset);
        const pinSlot = lm ? Number(lm.slot_index) : Number(ei.slot_index);
        return pinOff === Number(pi.row_offset) && pinSlot === Number(pi.slot_index);
      });
      if (pinHit) {
        usedIds.add(pinHit.id);
        kept.push({ parsed: pi, existingId: pinHit.id });
      } else {
        inserted.push(pi);
      }
    }

    const deletedIds = (existingItems || []).filter((ei) => !usedIds.has(ei.id)).map((ei) => ei.id);
    return { kept, inserted, deletedIds };
  };

  for (const pj of liveParsedJobs || []) {
    const matchedJob = findJobMatch(pj);
    if (!matchedJob) {
      jobMatches.push({
        parsedJob: pj,
        existingJobId: null,
        invoices: { kept: [], inserted: pj.invoices || [], deletedIds: [] },
        expenses: { kept: [], inserted: pj.expenses || [], deletedIds: [] },
      });
      continue;
    }

    matchedJobIds.add(matchedJob.id);
    const invMatch = matchSlotItems({
      existingItems: invByJob.get(matchedJob.id) || [],
      parsedItems: pj.invoices || [],
      entityType: "job_invoice",
      refField: "invoice_ref",
    });
    const expMatch = matchSlotItems({
      existingItems: expByJob.get(matchedJob.id) || [],
      parsedItems: pj.expenses || [],
      entityType: "job_expense",
      refField: "external_app_id",
    });

    for (const k of invMatch.kept) matchedInvoiceIds.add(k.existingId);
    for (const k of expMatch.kept) matchedExpenseIds.add(k.existingId);

    // Check whether the parsed sheet layout now has slot gaps or an empty trailing child row
    const invSlots = pj.invoices || [];
    const expSlots = pj.expenses || [];
    const maxNeededChild = Math.max(
      invSlots.length > 0 ? Math.floor((invSlots.length - 1) / 3) : 0,
      expSlots.length > 0 ? Math.floor((expSlots.length - 1) / 3) : 0
    );
    const hasEmptyTrailingChild = Number(pj.sheet_child_row_count || 0) > maxNeededChild;
    const hasSlotGap = (items) => {
      const occupied = new Set(items.map((x) => Number(x.row_offset) * 3 + Number(x.slot_index)));
      for (let i = 0; i < items.length; i++) {
        if (!occupied.has(i)) return true;
      }
      return false;
    };
    if (!isFixedScheduleRetainerJob(matchedJob) && (hasEmptyTrailingChild || hasSlotGap(invSlots) || hasSlotGap(expSlots))) {
      needsRepack = true;
    }

    jobMatches.push({
      parsedJob: pj,
      existingJobId: matchedJob.id,
      invoices: invMatch,
      expenses: expMatch,
    });
  }

  const deletedJobIds = [...jobById.keys()].filter((id) => !matchedJobIds.has(id));
  return {
    jobMatches,
    deletedJobIds,
    needsRepack,
    matchedCount: matchedJobIds.size,
  };
}

// ============================================================================
// 6. BACKFILL BUILDER & EXECUTION (`dryRun = true` DEFAULT PER RULE 15)
// ============================================================================

async function buildPhase8TransformForClient_(supabase, ctx) {
  const [jobsBundle, inputsBundle] = await Promise.all([
    preloadClientRelationalJobsBundle(ctx),
    preloadClientRelationalInputsBundle(ctx, {
      includeSalaries: true,
      includeOutgoings: true,
      includeOutgNotes: true,
      includeNbToFind: true,
      includeBudget: true,
      includeCash: true,
    }),
  ]);

  const seriesById = jobsBundle?.relLookup?.seriesById || new Map();
  const allJobs = [
    ...(jobsBundle?.jobsByTab?.Confirmed || []),
    ...(jobsBundle?.jobsByTab?.Pipeline || []),
  ];
  const invoicesByJobId = jobsBundle?.invoicesByJobId || new Map();
  const expensesByJobId = jobsBundle?.expensesByJobId || new Map();
  const rollups = inputsBundle?.rollups || {};
  const ymLookups = buildClientHeaderYmLookups({ rollups, inputsBundle });

  const layoutRows = [];
  const jobUpdates = [];
  const retainerPeriodRows = [];
  const invoiceUpdates = [];
  const expenseUpdates = [];

  for (const job of allJobs) {
    const tabName = job.tab_type === "pipeline" ? "Pipeline" : "Confirmed";
    const jobInvs = invoicesByJobId.get(job.id) || [];
    const jobExps = expensesByJobId.get(job.id) || [];

    const jobSplit = splitEntityFormulasAndNotes({ entityType: "job", record: job, tabName });
    jobUpdates.push({
      id: job.id,
      field_formulas: jobSplit.fieldFormulas,
      field_notes: jobSplit.fieldNotes,
    });

    if (Number.isInteger(Number(job.sheet_row_num))) {
      layoutRows.push({
        client_id: ctx.clientId,
        client_name: ctx.clientName,
        tab_name: tabName,
        entity_type: "job",
        entity_id: job.id,
        parent_entity_id: null,
        sheet_row_num: Number(job.sheet_row_num),
        child_row_count: Math.max(0, Number(job.sheet_child_row_count) || 0),
        row_offset: 0,
        slot_index: null,
        sheet_cell_formulas: jobSplit.sheetCellFormulas,
        sheet_cell_notes: jobSplit.sheetCellNotes,
        needs_repack: false,
        layout_metadata: {},
      });
    }

    const { periods, invoicePeriodLinks, expensePeriodLinks } = extractFixedRetainerPeriodsForJob({
      job,
      seriesById,
      invoicesForJob: jobInvs,
      expensesForJob: jobExps,
    });

    const periodIdxByInvId = new Map(invoicePeriodLinks.map((l) => [l.invoiceId, l.periodIndex]));
    const periodIdxByExpId = new Map(expensePeriodLinks.map((l) => [l.expenseId, l.periodIndex]));
    for (const p of periods) {
      retainerPeriodRows.push(p);
    }

    for (const inv of jobInvs) {
      const invSplit = splitEntityFormulasAndNotes({ entityType: "job_invoice", record: inv, tabName });
      invoiceUpdates.push({
        id: inv.id,
        job_id: job.id,
        periodIndex: periodIdxByInvId.has(inv.id) ? periodIdxByInvId.get(inv.id) : null,
        field_formulas: invSplit.fieldFormulas,
        field_notes: invSplit.fieldNotes,
      });
      if (Number.isInteger(Number(job.sheet_row_num))) {
        const off = Math.max(0, Number(inv.row_offset) || 0);
        layoutRows.push({
          client_id: ctx.clientId,
          client_name: ctx.clientName,
          tab_name: tabName,
          entity_type: "job_invoice",
          entity_id: inv.id,
          parent_entity_id: job.id,
          sheet_row_num: Number(job.sheet_row_num) + off,
          child_row_count: 0,
          row_offset: off,
          slot_index: Number.isInteger(Number(inv.slot_index)) ? Number(inv.slot_index) : 0,
          sheet_cell_formulas: invSplit.sheetCellFormulas,
          sheet_cell_notes: invSplit.sheetCellNotes,
          needs_repack: false,
          layout_metadata: {},
        });
      }
    }

    for (const exp of jobExps) {
      const expSplit = splitEntityFormulasAndNotes({ entityType: "job_expense", record: exp, tabName });
      expenseUpdates.push({
        id: exp.id,
        job_id: job.id,
        periodIndex: periodIdxByExpId.has(exp.id) ? periodIdxByExpId.get(exp.id) : null,
        field_formulas: expSplit.fieldFormulas,
        field_notes: expSplit.fieldNotes,
      });
      if (Number.isInteger(Number(job.sheet_row_num))) {
        const off = Math.max(0, Number(exp.row_offset) || 0);
        layoutRows.push({
          client_id: ctx.clientId,
          client_name: ctx.clientName,
          tab_name: tabName,
          entity_type: "job_expense",
          entity_id: exp.id,
          parent_entity_id: job.id,
          sheet_row_num: Number(job.sheet_row_num) + off,
          child_row_count: 0,
          row_offset: off,
          slot_index: Number.isInteger(Number(exp.slot_index)) ? Number(exp.slot_index) : 0,
          sheet_cell_formulas: expSplit.sheetCellFormulas,
          sheet_cell_notes: expSplit.sheetCellNotes,
          needs_repack: false,
          layout_metadata: {},
        });
      }
    }
  }

  // Operating inputs semantic transformations
  const employeeUpdates = [];
  for (const emp of inputsBundle?.employees || []) {
    const salSplit = splitEntityFormulasAndNotes({ entityType: "employee", record: emp, tabName: "Salaries" });
    employeeUpdates.push({
      id: emp.id,
      monthly_ym_overrides: convertSalariesColMapToSemanticMap(emp.monthly_overrides, ymLookups.Salaries),
      monthly_ym_forecasts: convertSalariesColMapToSemanticMap(emp.monthly_forecasts, ymLookups.Salaries),
      monthly_ym_effective: convertSalariesColMapToSemanticMap(emp.monthly_effective, ymLookups.Salaries),
      field_formulas: salSplit.fieldFormulas,
      field_notes: salSplit.fieldNotes,
    });
    if (Number.isInteger(Number(emp.sheet_row_num))) {
      layoutRows.push({
        client_id: ctx.clientId,
        client_name: ctx.clientName,
        tab_name: "Salaries",
        entity_type: "employee",
        entity_id: emp.id,
        parent_entity_id: null,
        sheet_row_num: Number(emp.sheet_row_num),
        child_row_count: 0,
        row_offset: 0,
        slot_index: null,
        sheet_cell_formulas: salSplit.sheetCellFormulas,
        sheet_cell_notes: salSplit.sheetCellNotes,
        needs_repack: false,
        layout_metadata: {},
      });
    }
  }

  const outgoingUpdates = [];
  for (const item of inputsBundle?.outgoingItems || []) {
    const outSplit = splitEntityFormulasAndNotes({
      entityType: "outgoing_item",
      record: item,
      tabName: "Outgoings",
      colToYm: ymLookups.Outgoings.colToYm,
    });
    outgoingUpdates.push({
      id: item.id,
      monthly_ym_amounts: convertColMapToYmMap(item.monthly_amounts, ymLookups.Outgoings.colToYm),
      field_formulas: outSplit.fieldFormulas,
      field_notes: outSplit.fieldNotes,
    });
    if (Number.isInteger(Number(item.sheet_row_num))) {
      layoutRows.push({
        client_id: ctx.clientId,
        client_name: ctx.clientName,
        tab_name: "Outgoings",
        entity_type: "outgoing_item",
        entity_id: item.id,
        parent_entity_id: null,
        sheet_row_num: Number(item.sheet_row_num),
        child_row_count: 0,
        row_offset: 0,
        slot_index: null,
        sheet_cell_formulas: outSplit.sheetCellFormulas,
        sheet_cell_notes: outSplit.sheetCellNotes,
        needs_repack: false,
        layout_metadata: {},
      });
    }
  }

  const budgetUpdates = [];
  for (const bItem of inputsBundle?.budgetItems || []) {
    const budSplit = splitEntityFormulasAndNotes({
      entityType: "budget_item",
      record: bItem,
      tabName: "Budget",
      colToYm: ymLookups.Budget.colToYm,
    });
    budgetUpdates.push({
      id: bItem.id,
      monthly_ym_values: convertColMapToYmMap(bItem.monthly_values, ymLookups.Budget.colToYm),
      field_formulas: budSplit.fieldFormulas,
      field_notes: budSplit.fieldNotes,
    });
    if (Number.isInteger(Number(bItem.sheet_row_num))) {
      layoutRows.push({
        client_id: ctx.clientId,
        client_name: ctx.clientName,
        tab_name: "Budget",
        entity_type: "budget_item",
        entity_id: bItem.id,
        parent_entity_id: null,
        sheet_row_num: Number(bItem.sheet_row_num),
        child_row_count: 0,
        row_offset: 0,
        slot_index: null,
        sheet_cell_formulas: budSplit.sheetCellFormulas,
        sheet_cell_notes: budSplit.sheetCellNotes,
        needs_repack: false,
        layout_metadata: {},
      });
    }
  }

  let nbUpdate = null;
  if (inputsBundle?.nbRecord?.id) {
    const nb = inputsBundle.nbRecord;
    const nbSplit = splitEntityFormulasAndNotes({
      entityType: "nb_to_find",
      record: nb,
      tabName: "NBtoFind",
      colToYm: ymLookups.NBtoFind.colToYm,
    });
    nbUpdate = {
      id: nb.id,
      ym_manual_revenue_targets: convertColMapToYmMap(nb.manual_revenue_targets, ymLookups.NBtoFind.colToYm),
      ym_manual_direct_costs: convertColMapToYmMap(nb.manual_direct_costs, ymLookups.NBtoFind.colToYm),
      ym_total_income_targets: convertColMapToYmMap(nb.total_income_targets, ymLookups.NBtoFind.colToYm),
      ym_budget_targets: convertColMapToYmMap(nb.budget_targets, ymLookups.NBtoFind.colToYm),
      ym_use_nb_flags: convertColMapToYmMap(nb.use_nb_flags, ymLookups.NBtoFind.colToYm),
      salaries_rollups: safeCloneJson_(rollups?._salariesRollups, {}),
      outgoings_rollups: safeCloneJson_(rollups?._outgoingsRollups, {}),
      budget_rollups: safeCloneJson_(rollups?._budgetRollups, {}),
      field_formulas: nbSplit.fieldFormulas,
      field_notes: nbSplit.fieldNotes,
    };
    layoutRows.push({
      client_id: ctx.clientId,
      client_name: ctx.clientName,
      tab_name: "NBtoFind",
      entity_type: "nb_to_find",
      entity_id: nb.id,
      parent_entity_id: null,
      sheet_row_num: 1,
      child_row_count: 0,
      row_offset: 0,
      slot_index: null,
      sheet_cell_formulas: nbSplit.sheetCellFormulas,
      sheet_cell_notes: nbSplit.sheetCellNotes,
      needs_repack: false,
      layout_metadata: {},
    });
  }

  return {
    ctx,
    jobsBundle,
    inputsBundle,
    ymLookups,
    layoutRows,
    jobUpdates,
    retainerPeriodRows,
    invoiceUpdates,
    expenseUpdates,
    employeeUpdates,
    outgoingUpdates,
    budgetUpdates,
    nbUpdate,
  };
}

/**
 * Seeds `pulse_sheet_bridge_layout_map`, `pulse_retainer_periods`, semantic
 * `field_formulas`/`field_notes`, and `YYYY-MM` operating input maps across
 * target client(s). Defaults `dryRun = true` (`AGENTS.md` Rule 15).
 */
export async function backfillPhase8Foundation({
  clientName = null,
  onlyActive = false,
  dryRun = true,
} = {}) {
  if (!isSupabaseConfigured()) {
    throw new Error("Supabase is not configured.");
  }
  const schema = await checkPhase8SchemaStatus({ forceRefresh: true });
  if (!dryRun && !schema.schemaReady) {
    throw new Error("Migration 0028 must be applied in Supabase SQL Editor before applying Phase 8A backfill.");
  }

  const supabase = getSupabaseAdmin();
  const { data: allClients, error: clErr } = await supabase
    .from("clients")
    .select("id, client_name, status, client_sheet_id, master_sheet_id, metadata")
    .order("client_name", { ascending: true });
  if (clErr) throw new Error(`Failed loading clients: ${clErr.message}`);

  const targets = (allClients || []).filter((c) => {
    if (clientName && normalizeTextKey_(c.client_name) !== normalizeTextKey_(clientName)) return false;
    if (onlyActive && !isActiveClientRow(c)) return false;
    return true;
  });

  const results = [];
  let errorCount = 0;
  const totals = {
    layoutMapRows: 0,
    retainerPeriodRows: 0,
    jobFormulaRows: 0,
    invoiceUpdates: 0,
    expenseUpdates: 0,
    employeeUpdates: 0,
    outgoingUpdates: 0,
    budgetUpdates: 0,
    nbToFindUpdates: 0,
  };

  for (const cl of targets) {
    try {
      const ctx = await resolveSupabaseSheetContext({ clientName: cl.client_name });
      const plan = await buildPhase8TransformForClient_(supabase, ctx);

      const jobFormulaRows = plan.jobUpdates.filter(
        (u) => Object.keys(u.field_formulas).length > 0 || Object.keys(u.field_notes).length > 0
      ).length;

      totals.layoutMapRows += plan.layoutRows.length;
      totals.retainerPeriodRows += plan.retainerPeriodRows.length;
      totals.jobFormulaRows += jobFormulaRows;
      totals.invoiceUpdates += plan.invoiceUpdates.length;
      totals.expenseUpdates += plan.expenseUpdates.length;
      totals.employeeUpdates += plan.employeeUpdates.length;
      totals.outgoingUpdates += plan.outgoingUpdates.length;
      totals.budgetUpdates += plan.budgetUpdates.length;
      totals.nbToFindUpdates += plan.nbUpdate ? 1 : 0;

      if (!dryRun) {
        // 1. Upsert `pulse_sheet_bridge_layout_map`
        for (let i = 0; i < plan.layoutRows.length; i += 250) {
          const { error: lErr } = await supabase
            .from("pulse_sheet_bridge_layout_map")
            .upsert(plan.layoutRows.slice(i, i + 250), {
              onConflict: "client_id,tab_name,entity_type,entity_id",
            });
          if (lErr) throw new Error(`layout_map upsert failed: ${lErr.message}`);
        }

        // 2. Replace/upsert `pulse_retainer_periods` per client cleanly and collect UUIDs
        const periodIdByJobIdx = new Map();
        if (plan.retainerPeriodRows.length > 0) {
          for (let i = 0; i < plan.retainerPeriodRows.length; i += 200) {
            const chunk = plan.retainerPeriodRows.slice(i, i + 200);
            const { data: upData, error: pErr } = await supabase
              .from("pulse_retainer_periods")
              .upsert(chunk, { onConflict: "job_id,period_index" })
              .select("id, job_id, period_index");
            if (pErr) throw new Error(`retainer_periods upsert failed: ${pErr.message}`);
            for (const row of upData || []) {
              periodIdByJobIdx.set(`${row.job_id}:${row.period_index}`, row.id);
            }
          }
        }

        // Clean up any stale period rows if a fixed retainer shrank
        const existingPeriods = await fetchAllRowsByClientId_(supabase, "pulse_retainer_periods", ctx.clientId, {
          selectCols: "id, job_id, period_index",
          orderCol: null,
        });
        const desiredPeriodKeys = new Set(plan.retainerPeriodRows.map((p) => `${p.job_id}:${p.period_index}`));
        const stalePeriodIds = existingPeriods
          .filter((ep) => !desiredPeriodKeys.has(`${ep.job_id}:${ep.period_index}`))
          .map((ep) => ep.id);
        for (let i = 0; i < stalePeriodIds.length; i += 200) {
          const { error: dErr } = await supabase
            .from("pulse_retainer_periods")
            .delete()
            .in("id", stalePeriodIds.slice(i, i + 200));
          if (dErr) throw new Error(`retainer_periods delete failed: ${dErr.message}`);
        }

        // Seed layout_map entries for retainer periods too
        const periodLayoutRows = [];
        const jobsById = new Map([
          ...(plan.jobsBundle?.jobsByTab?.Confirmed || []),
          ...(plan.jobsBundle?.jobsByTab?.Pipeline || []),
        ].map((j) => [j.id, j]));
        for (const p of plan.retainerPeriodRows) {
          const periodId = periodIdByJobIdx.get(`${p.job_id}:${p.period_index}`);
          const parentJob = jobsById.get(p.job_id);
          if (!periodId || !Number.isInteger(Number(parentJob?.sheet_row_num))) continue;
          const off = p.period_index + 1;
          periodLayoutRows.push({
            client_id: ctx.clientId,
            client_name: ctx.clientName,
            tab_name: p.tab_type === "pipeline" ? "Pipeline" : "Confirmed",
            entity_type: "retainer_period",
            entity_id: periodId,
            parent_entity_id: p.job_id,
            sheet_row_num: Number(parentJob.sheet_row_num) + off,
            child_row_count: 0,
            row_offset: off,
            slot_index: null,
            sheet_cell_formulas: p.metadata?.sheetCellFormulas || {},
            sheet_cell_notes: p.metadata?.sheetCellNotes || {},
            needs_repack: false,
            layout_metadata: {},
          });
        }
        for (let i = 0; i < periodLayoutRows.length; i += 250) {
          const { error: plErr } = await supabase
            .from("pulse_sheet_bridge_layout_map")
            .upsert(periodLayoutRows.slice(i, i + 250), {
              onConflict: "client_id,tab_name,entity_type,entity_id",
            });
          if (plErr) throw new Error(`retainer_period layout_map upsert failed: ${plErr.message}`);
        }

        // 3. Batch update semantic metadata columns on existing domain rows concurrently
        const applyRowPatch = async (table, rows, buildPatch) => {
          const BATCH = 20;
          for (let i = 0; i < rows.length; i += BATCH) {
            await Promise.all(
              rows.slice(i, i + BATCH).map(async (r) => {
                const { error: uErr } = await supabase
                  .from(table)
                  .update(buildPatch(r))
                  .eq("id", r.id)
                  .eq("client_id", ctx.clientId);
                if (uErr) throw new Error(`${table} patch failed (${r.id}): ${uErr.message}`);
              })
            );
          }
        };

        await applyRowPatch("pulse_jobs", plan.jobUpdates, (u) => ({
          field_formulas: u.field_formulas,
          field_notes: u.field_notes,
        }));
        await applyRowPatch("pulse_job_invoices", plan.invoiceUpdates, (u) => ({
          retainer_period_id:
            u.periodIndex !== null ? periodIdByJobIdx.get(`${u.job_id}:${u.periodIndex}`) || null : null,
          field_formulas: u.field_formulas,
          field_notes: u.field_notes,
        }));
        await applyRowPatch("pulse_job_expenses", plan.expenseUpdates, (u) => ({
          retainer_period_id:
            u.periodIndex !== null ? periodIdByJobIdx.get(`${u.job_id}:${u.periodIndex}`) || null : null,
          field_formulas: u.field_formulas,
          field_notes: u.field_notes,
        }));
        await applyRowPatch("pulse_employees", plan.employeeUpdates, (u) => ({
          monthly_ym_overrides: u.monthly_ym_overrides,
          monthly_ym_forecasts: u.monthly_ym_forecasts,
          monthly_ym_effective: u.monthly_ym_effective,
          field_formulas: u.field_formulas,
          field_notes: u.field_notes,
        }));
        await applyRowPatch("pulse_outgoing_items", plan.outgoingUpdates, (u) => ({
          monthly_ym_amounts: u.monthly_ym_amounts,
          field_formulas: u.field_formulas,
          field_notes: u.field_notes,
        }));
        await applyRowPatch("pulse_budget_items", plan.budgetUpdates, (u) => ({
          monthly_ym_values: u.monthly_ym_values,
          field_formulas: u.field_formulas,
          field_notes: u.field_notes,
        }));
        if (plan.nbUpdate) {
          const { error: nbErr } = await supabase
            .from("pulse_nb_to_find")
            .update({
              ym_manual_revenue_targets: plan.nbUpdate.ym_manual_revenue_targets,
              ym_manual_direct_costs: plan.nbUpdate.ym_manual_direct_costs,
              ym_total_income_targets: plan.nbUpdate.ym_total_income_targets,
              ym_budget_targets: plan.nbUpdate.ym_budget_targets,
              ym_use_nb_flags: plan.nbUpdate.ym_use_nb_flags,
              salaries_rollups: plan.nbUpdate.salaries_rollups,
              outgoings_rollups: plan.nbUpdate.outgoings_rollups,
              budget_rollups: plan.nbUpdate.budget_rollups,
              field_formulas: plan.nbUpdate.field_formulas,
              field_notes: plan.nbUpdate.field_notes,
            })
            .eq("id", plan.nbUpdate.id)
            .eq("client_id", ctx.clientId);
          if (nbErr) throw new Error(`pulse_nb_to_find patch failed: ${nbErr.message}`);
        }
      }

      results.push({
        clientName: cl.client_name,
        success: true,
        layoutMapRows: plan.layoutRows.length,
        retainerPeriodRows: plan.retainerPeriodRows.length,
        employeeUpdates: plan.employeeUpdates.length,
        outgoingUpdates: plan.outgoingUpdates.length,
        budgetUpdates: plan.budgetUpdates.length,
      });
    } catch (err) {
      errorCount++;
      results.push({ clientName: cl.client_name, success: false, error: err.message });
    }
  }

  return {
    dryRun: Boolean(dryRun),
    schemaReady: schema.schemaReady,
    clientsProcessed: targets.length,
    succeededCount: results.filter((r) => r.success).length,
    errorCount,
    totals,
    results,
  };
}

// ============================================================================
// 7. PHASE 8A PARITY VERIFICATION (4 SCENARIO SUITES + 16/16 LIVE REPLAY)
// ============================================================================

function compareGridValuesAndFormulas_(tabName, baseRes, testRes) {
  const diffs = [];
  const aVals = baseRes?.valuesGrid || [];
  const bVals = testRes?.valuesGrid || [];
  const aForms = baseRes?.formulasGrid || [];
  const bForms = testRes?.formulasGrid || [];
  const maxR = Math.max(aVals.length, bVals.length);

  for (let r = 0; r < maxR; r++) {
    const ar = Array.isArray(aVals[r]) ? aVals[r] : [];
    const br = Array.isArray(bVals[r]) ? bVals[r] : [];
    const af = Array.isArray(aForms[r]) ? aForms[r] : [];
    const bf = Array.isArray(bForms[r]) ? bForms[r] : [];
    const maxC = Math.max(ar.length, br.length, af.length, bf.length);
    for (let c = 0; c < maxC; c++) {
      const av = ar[c] !== undefined && ar[c] !== null ? ar[c] : "";
      const bv = br[c] !== undefined && br[c] !== null ? br[c] : "";
      if (av !== bv) {
        diffs.push({ tabName, kind: "value", rowNum: r + 1, colIdx0: c, expected: av, actual: bv });
        if (diffs.length >= 20) return diffs;
      }
      const afs = isFormulaStr_(af[c]) ? af[c] : (af[c] !== undefined && af[c] !== null ? af[c] : "");
      const bfs = isFormulaStr_(bf[c]) ? bf[c] : (bf[c] !== undefined && bf[c] !== null ? bf[c] : "");
      if (isFormulaStr_(afs) || isFormulaStr_(bfs)) {
        if (afs !== bfs) {
          diffs.push({ tabName, kind: "formula", rowNum: r + 1, colIdx0: c, expected: afs, actual: bfs });
          if (diffs.length >= 20) return diffs;
        }
      }
    }
  }
  const aNotes = baseRes?.notesGrid || {};
  const bNotes = testRes?.notesGrid || {};
  const noteKeys = new Set([
    ...Object.keys(aNotes).filter((k) => !k.startsWith("__") && aNotes[k]),
    ...Object.keys(bNotes).filter((k) => !k.startsWith("__") && bNotes[k]),
  ]);
  for (const k of noteKeys) {
    if (String(aNotes[k] || "") !== String(bNotes[k] || "")) {
      diffs.push({ tabName, kind: "note", cellKey: k, expected: aNotes[k] || "", actual: bNotes[k] || "" });
      if (diffs.length >= 20) return diffs;
    }
  }
  return diffs;
}

function reconstructPhase8JobsTabForParity_({
  tabName,
  jobs,
  invoicesByJobId,
  expensesByJobId,
  periodsByJobId,
  layoutMapByEntity,
  seriesById,
  blueprintRec,
}) {
  const expanded = blueprintRec ? { ...blueprintRec } : null;
  if (expanded) expandClientTabFromStorage_(expanded, tabName, { valuesOnly: false });

  // Synthesize reconstructed jobs/invoices/expenses purely from Phase 8 layout map + retainer periods
  const layoutByParent = new Map();
  for (const row of layoutMapByEntity.values()) {
    if (row.tab_name !== tabName) continue;
    if (row.entity_type === "job") layoutByParent.set(row.entity_id, row);
  }

  const synthJobs = [];
  const synthInvoicesByJob = new Map();
  const synthExpensesByJob = new Map();

  for (const job of jobs || []) {
    const jobLayout = layoutByParent.get(job.id);
    if (!jobLayout) continue;
    const baseRow = Number(jobLayout.sheet_row_num);
    const mergedFormulas = { ...(jobLayout.sheet_cell_formulas || {}) };
    for (const [fName, expr] of Object.entries(job.field_formulas || {})) {
      const cIdx = JOB_FIELD_TO_COL.get(fName);
      if (cIdx !== undefined) mergedFormulas[`0:${cIdx}`] = expr;
    }
    const mergedNotes = { ...(jobLayout.sheet_cell_notes || {}) };

    // Strip child-row coordinates from parent extra_fields to prove pulse_retainer_periods round-trip works independently
    const rawExtra = job.extra_fields && typeof job.extra_fields === "object" ? job.extra_fields : {};
    const synthExtra = {};
    if (rawExtra._calcs) synthExtra._calcs = rawExtra._calcs;
    if (rawExtra._dateCells) synthExtra._dateCells = rawExtra._dateCells;

    const periods = periodsByJobId.get(job.id) || [];
    if (periods.length > 0 && isFixedScheduleRetainerJob(job, seriesById)) {
      for (const p of periods) {
        const off = p.period_index + 1;
        const origCols = p.metadata?.childCols || {};
        for (const [cStr, val] of Object.entries(origCols)) {
          synthExtra[`${off}:${cStr}`] = val;
        }
        const periodLayout = layoutMapByEntity.get(`retainer_period:${p.id}`);
        const sForms = periodLayout?.sheet_cell_formulas || p.metadata?.sheetCellFormulas || {};
        for (const [fk, fv] of Object.entries(sForms)) {
          if (fk.startsWith("fg:")) mergedFormulas[`fg:${off}:${fk.slice(3)}`] = fv;
          else mergedFormulas[`${off}:${fk}`] = fv;
        }
        for (const [fn, fv] of Object.entries(p.field_formulas || {})) {
          const cIdx = JOB_FIELD_TO_COL.get(fn);
          if (cIdx !== undefined) mergedFormulas[`${off}:${cIdx}`] = fv;
        }
      }
    } else {
      for (const [k, v] of Object.entries(rawExtra)) {
        if (!k.startsWith("_")) synthExtra[k] = v;
      }
    }

    synthJobs.push({
      ...job,
      sheet_row_num: baseRow,
      sheet_child_row_count: jobLayout.child_row_count,
      custom_formulas: mergedFormulas,
      cell_notes: mergedNotes,
      extra_fields: synthExtra,
    });

    const sInvs = [];
    for (const inv of invoicesByJobId.get(job.id) || []) {
      const lm = layoutMapByEntity.get(`job_invoice:${inv.id}`);
      const mergedInvForms = { ...(lm?.sheet_cell_formulas || {}) };
      for (const [fName, expr] of Object.entries(inv.field_formulas || {})) {
        const entry = [...INVOICE_REL_TO_FIELD.entries()].find(([, v]) => v === fName);
        if (entry) mergedInvForms[String(entry[0])] = expr;
      }
      sInvs.push({
        ...inv,
        row_offset: lm ? lm.row_offset : inv.row_offset,
        slot_index: lm ? lm.slot_index : inv.slot_index,
        custom_formulas: mergedInvForms,
        cell_notes: lm?.sheet_cell_notes || inv.cell_notes || {},
      });
    }
    synthInvoicesByJob.set(job.id, sInvs);

    const sExps = [];
    for (const exp of expensesByJobId.get(job.id) || []) {
      const lm = layoutMapByEntity.get(`job_expense:${exp.id}`);
      const mergedExpForms = { ...(lm?.sheet_cell_formulas || {}) };
      for (const [fName, expr] of Object.entries(exp.field_formulas || {})) {
        const entry = [...EXPENSE_REL_TO_FIELD.entries()].find(([, v]) => v === fName);
        if (entry) mergedExpForms[String(entry[0])] = expr;
      }
      sExps.push({
        ...exp,
        row_offset: lm ? lm.row_offset : exp.row_offset,
        slot_index: lm ? lm.slot_index : exp.slot_index,
        custom_formulas: mergedExpForms,
        cell_notes: lm?.sheet_cell_notes || exp.cell_notes || {},
      });
    }
    synthExpensesByJob.set(job.id, sExps);
  }

  return projectRelationalModelToTabGrid({
    tabName,
    jobs: synthJobs,
    invoicesByJobId: synthInvoicesByJob,
    expensesByJobId: synthExpensesByJob,
    baseValuesGrid: expanded?.values_grid || [],
    baseFormulasGrid: expanded?.formulas_grid || [],
    baseNotesGrid: expanded?.notes_grid || {},
  });
}

function runDeterministicPhase8Suites_() {
  const suites = [];

  // Suite 1: Formula classification & Bridge row/slot rewrite
  {
    const diffs = [];
    if (classifyFormulaForPhase8("=12*3750") !== "arithmetic") diffs.push("Expected =12*3750 -> arithmetic");
    if (classifyFormulaForPhase8("=EOMONTH(AR6,0)+1") !== "sheet_coord") diffs.push("Expected =EOMONTH(AR6,0)+1 -> sheet_coord");
    if (classifyFormulaForPhase8("=AH18") !== "sheet_coord") diffs.push("Expected =AH18 -> sheet_coord");
    const shifted = rewriteSheetFormulaForRowAndSlotShift("=EOMONTH(AR6,0)+1+KeyInfo!$D$13", {
      oldRow1: 6,
      newRow1: 8,
      oldSlotStartCol0: 41,
      newSlotStartCol0: 48,
    });
    if (shifted !== "=EOMONTH(AY8,0)+1+KeyInfo!$D$13") {
      diffs.push(`Unexpected formula shift result: ${shifted}`);
    }
    suites.push({
      id: "1",
      name: "Formula classification & row/slot rewrite",
      matched: diffs.length === 0,
      diffs,
    });
  }

  // Suite 2: User's 3.4 scenario — deleting Invoice 2 of 4 on a 2-row project job
  {
    const diffs = [];
    const jobId = "00000000-0000-4000-8000-000000000101";
    const inv1 = "00000000-0000-4000-8000-000000000201";
    const inv2 = "00000000-0000-4000-8000-000000000202";
    const inv3 = "00000000-0000-4000-8000-000000000203";
    const inv4 = "00000000-0000-4000-8000-000000000204";
    const existingJobs = [
      { id: jobId, customer_name: "Acme Ltd", job_name: "Brand Build", project_code: "ACME-01", start_date: "01-Jan-26" },
    ];
    const existingInvoices = [
      { id: inv1, job_id: jobId, invoice_ref: "INV-1", is_placeholder: false, slot_order: 0, row_offset: 0, slot_index: 0 },
      { id: inv2, job_id: jobId, invoice_ref: "INV-2", is_placeholder: false, slot_order: 1, row_offset: 0, slot_index: 1 },
      { id: inv3, job_id: jobId, invoice_ref: "INV-3", is_placeholder: false, slot_order: 2, row_offset: 0, slot_index: 2 },
      { id: inv4, job_id: jobId, invoice_ref: "INV-4", is_placeholder: false, slot_order: 3, row_offset: 1, slot_index: 0 },
    ];
    const bridgeLayoutRows = [
      { entity_type: "job", entity_id: jobId, sheet_row_num: 10, child_row_count: 1, row_offset: 0, slot_index: null },
      { entity_type: "job_invoice", entity_id: inv1, sheet_row_num: 10, row_offset: 0, slot_index: 0 },
      { entity_type: "job_invoice", entity_id: inv2, sheet_row_num: 10, row_offset: 0, slot_index: 1 },
      { entity_type: "job_invoice", entity_id: inv3, sheet_row_num: 10, row_offset: 0, slot_index: 2 },
      { entity_type: "job_invoice", entity_id: inv4, sheet_row_num: 11, row_offset: 1, slot_index: 0 },
    ];
    // Simulate human in Google Sheets deleting Inv 2 while rows shifted down +1 (now on Row 11 & Row 12)
    const aligned = reconcileInboundSheetJobSlotsWithBridgeMap({
      existingJobs,
      existingInvoices,
      existingExpenses: [],
      bridgeLayoutRows,
      liveParsedJobs: [
        {
          sheet_row_num: 11,
          sheet_child_row_count: 1,
          customer_name: "Acme Ltd",
          job_name: "Brand Build",
          project_code: "ACME-01",
          start_date: "01-Jan-26",
          invoices: [
            { row_offset: 0, slot_index: 0, invoice_ref: "INV-1", is_placeholder: false },
            { row_offset: 0, slot_index: 2, invoice_ref: "INV-3", is_placeholder: false },
            { row_offset: 1, slot_index: 0, invoice_ref: "INV-4", is_placeholder: false },
          ],
          expenses: [],
        },
      ],
    });
    const invRes = aligned.jobMatches[0]?.invoices;
    if (invRes?.deletedIds?.length !== 1 || invRes.deletedIds[0] !== inv2) {
      diffs.push(`Expected only inv2 deleted, got ${JSON.stringify(invRes?.deletedIds)}`);
    }
    if (!aligned.needsRepack) diffs.push("Expected needsRepack=true after Slot 2 gap");

    // Verify quiet-window repack compacts remaining 3 invoices cleanly onto 1 row (childRowCount=0)
    const packed = packTabJobsToVirtualLayout({
      jobs: existingJobs,
      invoicesByJobId: new Map([[jobId, existingInvoices.filter((i) => i.id !== inv2)]]),
      expensesByJobId: new Map(),
      retainerPeriodsByJobId: new Map(),
    });
    if (packed[0]?.childRowCount !== 0 || packed[0]?.invPlacements?.length !== 3) {
      diffs.push(`Expected repacked 1-row job with 3 slots, got childRowCount=${packed[0]?.childRowCount}`);
    }
    suites.push({
      id: "2",
      name: "Inbound sheet delete 2-of-4 UUID preservation & auto-repack",
      matched: diffs.length === 0,
      diffs,
    });
  }

  // Suite 3: Fixed retainer child rows -> `pulse_retainer_periods` extraction & packing
  {
    const diffs = [];
    const job = {
      id: "00000000-0000-4000-8000-000000000301",
      client_id: "00000000-0000-4000-8000-000000000001",
      client_name: "Test",
      tab_type: "confirmed",
      retainer_series_id: "00000000-0000-4000-8000-000000000401",
      customer_name: "Client A",
      job_name: "Retainer",
      job_type: "Retainer",
      uneven_split: "",
      sheet_row_num: 5,
      sheet_child_row_count: 2,
      extra_fields: { "1:0": "Client A", "1:1": "Retainer", "1:34": "Yes", "2:0": "Client A", "2:1": "Retainer", "2:34": "Yes" },
      custom_formulas: {},
      cell_notes: {},
    };
    const invs = [
      { id: "i1", row_offset: 1, slot_index: 0, slot_order: 0, send_date: "28-Jan-26" },
      { id: "i2", row_offset: 2, slot_index: 0, slot_order: 1, send_date: "28-Feb-26" },
    ];
    const ext = extractFixedRetainerPeriodsForJob({
      job,
      seriesById: new Map([[job.retainer_series_id, { id: job.retainer_series_id, series_type: "fixed" }]]),
      invoicesForJob: invs,
      expensesForJob: [],
    });
    if (ext.periods.length !== 2 || ext.periods[0].period_ym !== "2026-01" || ext.periods[1].period_ym !== "2026-02") {
      diffs.push(`Expected 2 typed retainer periods (2026-01, 2026-02), got ${JSON.stringify(ext.periods)}`);
    }
    if (ext.invoicePeriodLinks.length !== 2) {
      diffs.push(`Expected 2 linked retainer period invoices, got ${ext.invoicePeriodLinks.length}`);
    }
    suites.push({
      id: "3",
      name: "Fixed retainer periods lossless extraction",
      matched: diffs.length === 0,
      diffs,
    });
  }

  // Suite 4: Operating inputs YYYY-MM & Salaries 7-col bidirectional fidelity
  {
    const diffs = [];
    const lookups = buildClientHeaderYmLookups({
      rollups: {
        _outgoingsRollups: { rows: { "0": { "6": 45748, "7": 45778 } } },
        _budgetRollups: { rows: { "0": { "6": 45748, "7": 45778 } } },
        _salariesRollups: { rows: { "0": { "11": 45748, "18": 45778 } } },
      },
    });
    const outCols = { "6": 1200, "7": "ZERO" };
    const outYm = convertColMapToYmMap(outCols, lookups.Outgoings.colToYm);
    const outBack = convertYmMapToColMap(outYm, lookups.Outgoings.ymToCol);
    if (outYm["2025-04"] !== 1200 || outYm["2025-05"] !== "ZERO" || stableJson_(outCols) !== stableJson_(outBack)) {
      diffs.push(`Outgoings YYYY-MM round-trip mismatch: ${JSON.stringify({ outYm, outBack })}`);
    }
    const salCols = { "0": "Alice", "11": 5000, "12": 412.5, "18": 5000 };
    const salSem = convertSalariesColMapToSemanticMap(salCols, lookups.Salaries);
    const salBack = convertSalariesSemanticMapToColMap(salSem, lookups.Salaries);
    if (salSem["2025-04:salary"] !== 5000 || salSem["2025-04:ee_nic"] !== 412.5 || stableJson_(salCols) !== stableJson_(salBack)) {
      diffs.push(`Salaries semantic round-trip mismatch: ${JSON.stringify({ salSem, salBack })}`);
    }
    suites.push({
      id: "4",
      name: "Operating inputs YYYY-MM & Salaries block fidelity",
      matched: diffs.length === 0,
      diffs,
    });
  }

  return suites;
}

/**
 * Verifies Phase 8A pure relational foundation + Bridge layout map parity
 * (deterministic suites + live per-client projection replay).
 */
export async function verifyPhase8aFoundationParity({ clientName = null, onlyActive = false } = {}) {
  if (!isSupabaseConfigured()) {
    throw new Error("Supabase is not configured.");
  }
  const suites = clientName ? [] : runDeterministicPhase8Suites_();
  const suitesPassed = suites.filter((s) => s.matched).length;
  const suitesFailed = suites.length - suitesPassed;

  const supabase = getSupabaseAdmin();
  const { data: allClients, error: clErr } = await supabase
    .from("clients")
    .select("id, client_name, status, metadata")
    .order("client_name", { ascending: true });
  if (clErr) throw new Error(`Failed loading clients: ${clErr.message}`);

  const targets = (allClients || []).filter((c) => {
    if (clientName && normalizeTextKey_(c.client_name) !== normalizeTextKey_(clientName)) return false;
    if (onlyActive && !isActiveClientRow(c)) return false;
    return true;
  });

  const results = [];
  for (const cl of targets) {
    try {
      const ctx = await resolveSupabaseSheetContext({ clientName: cl.client_name });
      const plan = await buildPhase8TransformForClient_(supabase, ctx);

      // Load client blueprints once for Confirmed/Pipeline/Salaries/Outgoings/Budget/NBtoFind
      const bpRows = await fetchAllRowsByClientId_(supabase, "pulse_client_tab_blueprints", ctx.clientId, {
        selectCols: "*",
        orderCol: "tab_name",
      });
      const bpByTab = new Map((bpRows || []).map((r) => [r.tab_name, r]));

      const allDiffs = [];

      // 1. Confirmed & Pipeline reconstruction via Phase 8 layout map + retainer periods + field_formulas
      const layoutMapByEntity = new Map(
        plan.layoutRows.map((lr) => [`${lr.entity_type}:${lr.entity_id}`, lr])
      );
      const jobMap = new Map(plan.jobUpdates.map((ju) => [ju.id, ju]));
      const invUpdateMap = new Map(plan.invoiceUpdates.map((iu) => [iu.id, iu]));
      const expUpdateMap = new Map(plan.expenseUpdates.map((eu) => [eu.id, eu]));
      const periodsByJobId = new Map();
      for (const p of plan.retainerPeriodRows) {
        if (!periodsByJobId.has(p.job_id)) periodsByJobId.set(p.job_id, []);
        periodsByJobId.get(p.job_id).push(p);
      }

      for (const tabName of ["Confirmed", "Pipeline"]) {
        const bp = bpByTab.get(tabName);
        if (!bp) continue;
        const expandedBase = { ...bp };
        expandClientTabFromStorage_(expandedBase, tabName, { valuesOnly: false });

        const rawJobs = plan.jobsBundle?.jobsByTab?.[tabName] || [];
        const baselineProj = projectRelationalModelToTabGrid({
          tabName,
          jobs: rawJobs,
          invoicesByJobId: plan.jobsBundle.invoicesByJobId,
          expensesByJobId: plan.jobsBundle.expensesByJobId,
          baseValuesGrid: expandedBase.values_grid || [],
          baseFormulasGrid: expandedBase.formulas_grid || [],
          baseNotesGrid: expandedBase.notes_grid || {},
        });

        const phase8Jobs = rawJobs.map((j) => ({
          ...j,
          ...(jobMap.get(j.id) || {}),
        }));
        const phase8InvMap = new Map();
        const phase8ExpMap = new Map();
        for (const j of phase8Jobs) {
          phase8InvMap.set(
            j.id,
            (plan.jobsBundle.invoicesByJobId.get(j.id) || []).map((inv) => ({
              ...inv,
              ...(invUpdateMap.get(inv.id) || {}),
            }))
          );
          phase8ExpMap.set(
            j.id,
            (plan.jobsBundle.expensesByJobId.get(j.id) || []).map((exp) => ({
              ...exp,
              ...(expUpdateMap.get(exp.id) || {}),
            }))
          );
        }

        const p8Proj = reconstructPhase8JobsTabForParity_({
          tabName,
          jobs: phase8Jobs,
          invoicesByJobId: phase8InvMap,
          expensesByJobId: phase8ExpMap,
          periodsByJobId,
          layoutMapByEntity,
          seriesById: plan.jobsBundle.relLookup.seriesById,
          blueprintRec: bp,
        });

        allDiffs.push(...compareGridValuesAndFormulas_(tabName, baselineProj, p8Proj));
      }

      // 2. Operating Inputs (`Salaries`, `Outgoings`, `Budget`, `NBtoFind`) YYYY-MM semantic round-trip
      const empUpdateMap = new Map(plan.employeeUpdates.map((u) => [u.id, u]));
      const outUpdateMap = new Map(plan.outgoingUpdates.map((u) => [u.id, u]));
      const budUpdateMap = new Map(plan.budgetUpdates.map((u) => [u.id, u]));

      const p8Bundle = {
        ...plan.inputsBundle,
        rollups: {
          ...(plan.inputsBundle?.rollups || {}),
          ...(plan.nbUpdate ? {
            _salariesRollups: plan.nbUpdate.salaries_rollups,
            _outgoingsRollups: plan.nbUpdate.outgoings_rollups,
            _budgetRollups: plan.nbUpdate.budget_rollups,
          } : {}),
        },
        employees: (plan.inputsBundle?.employees || []).map((e) => {
          const u = empUpdateMap.get(e.id);
          if (!u) return e;
          return {
            ...e,
            monthly_overrides: convertSalariesSemanticMapToColMap(u.monthly_ym_overrides, plan.ymLookups.Salaries),
            monthly_forecasts: convertSalariesSemanticMapToColMap(u.monthly_ym_forecasts, plan.ymLookups.Salaries),
            monthly_effective: convertSalariesSemanticMapToColMap(u.monthly_ym_effective, plan.ymLookups.Salaries),
          };
        }),
        outgoingItems: (plan.inputsBundle?.outgoingItems || []).map((it) => {
          const u = outUpdateMap.get(it.id);
          if (!u) return it;
          return {
            ...it,
            monthly_amounts: convertYmMapToColMap(u.monthly_ym_amounts, plan.ymLookups.Outgoings.ymToCol),
          };
        }),
        budgetItems: (plan.inputsBundle?.budgetItems || []).map((it) => {
          const u = budUpdateMap.get(it.id);
          if (!u) return it;
          return {
            ...it,
            monthly_values: convertYmMapToColMap(u.monthly_ym_values, plan.ymLookups.Budget.ymToCol),
          };
        }),
      };

      for (const tabName of ["Salaries", "Outgoings", "Budget", "NBtoFind"]) {
        const baseTab = reconstructRelationalTabFromBundle(plan.inputsBundle, tabName);
        const p8Tab = reconstructRelationalTabFromBundle(p8Bundle, tabName);
        allDiffs.push(...compareGridValuesAndFormulas_(tabName, baseTab, p8Tab));
      }

      results.push({
        clientName: cl.client_name,
        matched: allDiffs.length === 0,
        mismatchCount: allDiffs.length,
        sampleMismatches: allDiffs.slice(0, 10),
      });
    } catch (err) {
      results.push({
        clientName: cl.client_name,
        matched: false,
        mismatchCount: 1,
        error: err.message,
      });
    }
  }

  const matchedClientsCount = results.filter((r) => r.matched && !r.error).length;
  const errorClientsCount = results.filter((r) => Boolean(r.error)).length;
  const mismatchClientsCount = results.length - matchedClientsCount - errorClientsCount;

  return {
    suitesPassed,
    suitesTotal: suites.length,
    suitesFailed,
    suites,
    mockReplayReport: suites.length > 0 ? { suitesPassed, suitesFailed, suitesTotal: suites.length, suites } : null,
    clientsChecked: results.length,
    matchedClientsCount,
    mismatchClientsCount,
    errorClientsCount,
    results,
  };
}

/**
 * Stage 8B-1 verification: validates pure UUID entity readiness across all
 * relational clients (`pulse_jobs`, `pulse_job_invoices`, `pulse_job_expenses`,
 * `pulse_retainer_periods`, and live authoritative UUID anchor resolution).
 */
export async function verifyPhase8bUuidReadiness({ clientName = null, onlyActive = false } = {}) {
  if (!isSupabaseConfigured()) {
    throw new Error("Supabase is not configured.");
  }

  const schema = await checkPhase8SchemaStatus({ forceRefresh: true });
  if (!schema.schemaReady) {
    return {
      success: false,
      schemaReady: false,
      checked: 0,
      matched: 0,
      mismatch: 0,
      error: 1,
      skipped: 0,
      clientsChecked: 0,
      matchedClientsCount: 0,
      mismatchClientsCount: 0,
      errorClientsCount: 1,
      results: [{ clientName: clientName || "SYSTEM", matched: false, mismatchCount: 1, error: schema.reason || "Phase 8A schema is not ready." }],
    };
  }

  const supabase = getSupabaseAdmin();
  const { data: allClients, error: clErr } = await supabase
    .from("clients")
    .select("id, client_name, status, metadata")
    .order("client_name", { ascending: true });
  if (clErr) throw new Error(`Failed loading clients: ${clErr.message}`);

  const targets = (allClients || []).filter((c) => {
    if (clientName && normalizeTextKey_(c.client_name) !== normalizeTextKey_(clientName)) return false;
    if (onlyActive && !isActiveClientRow(c)) return false;
    return true;
  });

  const results = [];
  for (const cl of targets) {
    try {
      const ctx = await resolveSupabaseSheetContext({ clientName: cl.client_name });
      if (!ctx?.clientId || !ctx?.clientSheetId) {
        results.push({
          clientName: cl.client_name,
          matched: false,
          mismatchCount: 1,
          error: "Missing Supabase client context or clientSheetId",
        });
        continue;
      }

      const [jobs, invoices, expenses, periods] = await Promise.all([
        fetchAllRowsByClientId_(supabase, "pulse_jobs", ctx.clientId, {
          selectCols: "id, client_id, tab_type, sheet_row_num, sheet_child_row_count, customer_name, job_name, job_type, uneven_split, retainer_series_id",
          orderCol: "sheet_row_num",
        }),
        fetchAllRowsByClientId_(supabase, "pulse_job_invoices", ctx.clientId, {
          selectCols: "id, client_id, job_id, row_offset, slot_index, is_placeholder",
          orderCol: "job_id",
        }),
        fetchAllRowsByClientId_(supabase, "pulse_job_expenses", ctx.clientId, {
          selectCols: "id, client_id, job_id, row_offset, slot_index, is_placeholder",
          orderCol: "job_id",
        }),
        fetchAllRowsByClientId_(supabase, "pulse_retainer_periods", ctx.clientId, {
          selectCols: "id, client_id, job_id, retainer_series_id, period_index, period_ym, tab_type",
          orderCol: "period_ym",
        }),
      ]);

      const diffs = [];
      const jobById = new Map();
      for (const j of jobs || []) {
        if (!j?.id) {
          diffs.push("Found pulse_jobs row with null id");
          continue;
        }
        if (j.client_id !== ctx.clientId) {
          diffs.push(`pulse_jobs ${j.id} has mismatched client_id=${j.client_id}`);
        }
        jobById.set(j.id, j);
      }

      for (const inv of invoices || []) {
        if (!inv?.id || !inv?.job_id) {
          diffs.push(`Found pulse_job_invoices row missing id/job_id: ${inv?.id || "(null)"}`);
          continue;
        }
        if (inv.client_id !== ctx.clientId) {
          diffs.push(`pulse_job_invoices ${inv.id} has mismatched client_id=${inv.client_id}`);
        }
        if (!jobById.has(inv.job_id)) {
          diffs.push(`Orphan pulse_job_invoices ${inv.id} referencing unknown job_id=${inv.job_id}`);
        }
        if (typeof inv.is_placeholder !== "boolean") {
          diffs.push(`pulse_job_invoices ${inv.id} has null/non-boolean is_placeholder`);
        }
      }

      for (const exp of expenses || []) {
        if (!exp?.id || !exp?.job_id) {
          diffs.push(`Found pulse_job_expenses row missing id/job_id: ${exp?.id || "(null)"}`);
          continue;
        }
        if (exp.client_id !== ctx.clientId) {
          diffs.push(`pulse_job_expenses ${exp.id} has mismatched client_id=${exp.client_id}`);
        }
        if (!jobById.has(exp.job_id)) {
          diffs.push(`Orphan pulse_job_expenses ${exp.id} referencing unknown job_id=${exp.job_id}`);
        }
        if (typeof exp.is_placeholder !== "boolean") {
          diffs.push(`pulse_job_expenses ${exp.id} has null/non-boolean is_placeholder`);
        }
      }

      const periodsByJobId = new Map();
      for (const p of periods || []) {
        if (!p?.id || !p?.job_id) {
          diffs.push(`Found pulse_retainer_periods row missing id/job_id: ${p?.id || "(null)"}`);
          continue;
        }
        if (p.client_id !== ctx.clientId) {
          diffs.push(`pulse_retainer_periods ${p.id} has mismatched client_id=${p.client_id}`);
        }
        if (!jobById.has(p.job_id)) {
          diffs.push(`Orphan pulse_retainer_periods ${p.id} referencing unknown job_id=${p.job_id}`);
        }
        if (p.period_ym && !/^\d{4}-\d{2}$/.test(String(p.period_ym))) {
          diffs.push(`pulse_retainer_periods ${p.id} invalid period_ym=${p.period_ym}`);
        }
        if (!periodsByJobId.has(p.job_id)) periodsByJobId.set(p.job_id, []);
        periodsByJobId.get(p.job_id).push(p);
      }

      // Live anchor round-trip spot checks (1 job, 1 invoice, 1 expense, 1 retainer period)
      const sampleJob = (jobs || []).find((j) => Number(j.sheet_row_num) >= 2) || null;
      if (sampleJob) {
        const expectedTab = sampleJob.tab_type === "pipeline" ? "Pipeline" : "Confirmed";
        const jAnchor = await resolveAuthoritativeJobAnchor({
          spreadsheetId: ctx.clientSheetId,
          clientName: ctx.clientName,
          jobUuid: sampleJob.id,
          expectedTabName: expectedTab,
          fallbackRowNum: sampleJob.sheet_row_num,
        });
        if (!jAnchor?.resolved || Number(jAnchor.parentRowNum) !== Number(sampleJob.sheet_row_num)) {
          diffs.push(`Job anchor resolution mismatch for ${sampleJob.id}: expected row ${sampleJob.sheet_row_num}, got ${JSON.stringify(jAnchor)}`);
        }
      }

      const sampleInv = (invoices || []).find((i) => jobById.has(i.job_id) && i.row_offset !== null && i.slot_index !== null) || null;
      if (sampleInv) {
        const parentJob = jobById.get(sampleInv.job_id);
        const expectedTab = parentJob.tab_type === "pipeline" ? "Pipeline" : "Confirmed";
        const expectedRow = Number(parentJob.sheet_row_num) + Number(sampleInv.row_offset || 0);
        const expectedSlot = Number(sampleInv.slot_index) + 1;
        const iAnchor = await resolveAuthoritativeSlotItemAnchor({
          spreadsheetId: ctx.clientSheetId,
          clientName: ctx.clientName,
          entityType: "job_invoice",
          itemUuid: sampleInv.id,
          expectedTabName: expectedTab,
          fallbackRowNum: expectedRow,
          fallbackSlotNum: expectedSlot,
        });
        if (!iAnchor?.resolved || Number(iAnchor.rowNum) !== expectedRow || Number(iAnchor.slotNum) !== expectedSlot) {
          diffs.push(`Invoice UUID anchor mismatch for ${sampleInv.id}: expected ${expectedRow}:${expectedSlot}, got ${iAnchor?.rowNum}:${iAnchor?.slotNum}`);
        }
      }

      const sampleExp = (expenses || []).find((e) => jobById.has(e.job_id) && e.row_offset !== null && e.slot_index !== null) || null;
      if (sampleExp) {
        const parentJob = jobById.get(sampleExp.job_id);
        const expectedTab = parentJob.tab_type === "pipeline" ? "Pipeline" : "Confirmed";
        const expectedRow = Number(parentJob.sheet_row_num) + Number(sampleExp.row_offset || 0);
        const expectedSlot = Number(sampleExp.slot_index) + 1;
        const eAnchor = await resolveAuthoritativeSlotItemAnchor({
          spreadsheetId: ctx.clientSheetId,
          clientName: ctx.clientName,
          entityType: "job_expense",
          itemUuid: sampleExp.id,
          expectedTabName: expectedTab,
          fallbackRowNum: expectedRow,
          fallbackSlotNum: expectedSlot,
        });
        if (!eAnchor?.resolved || Number(eAnchor.rowNum) !== expectedRow || Number(eAnchor.slotNum) !== expectedSlot) {
          diffs.push(`Expense UUID anchor mismatch for ${sampleExp.id}: expected ${expectedRow}:${expectedSlot}, got ${eAnchor?.rowNum}:${eAnchor?.slotNum}`);
        }
      }

      const samplePeriod = (periods || []).find((p) => jobById.has(p.job_id) && Number(jobById.get(p.job_id).sheet_row_num) >= 2) || null;
      if (samplePeriod) {
        const parentJob = jobById.get(samplePeriod.job_id);
        const expectedTab = samplePeriod.tab_type === "pipeline" ? "Pipeline" : "Confirmed";
        const expectedRow = Number(parentJob.sheet_row_num) + Number(samplePeriod.period_index || 0) + 1;
        const pAnchor = await resolveAuthoritativeSlotItemAnchor({
          spreadsheetId: ctx.clientSheetId,
          clientName: ctx.clientName,
          entityType: "retainer_period",
          retainerPeriodId: samplePeriod.id,
          retainerSeriesId: samplePeriod.retainer_series_id || parentJob.retainer_series_id || null,
          expectedTabName: expectedTab,
          fallbackRowNum: expectedRow,
        });
        if (!pAnchor?.resolved || Number(pAnchor.parentRowNum) !== Number(parentJob.sheet_row_num)) {
          diffs.push(`Retainer period UUID anchor mismatch for ${samplePeriod.id}: expected parent=${parentJob.sheet_row_num}, got ${JSON.stringify(pAnchor)}`);
        }
      }

      results.push({
        clientName: cl.client_name,
        matched: diffs.length === 0,
        mismatchCount: diffs.length,
        counts: {
          jobs: jobs?.length || 0,
          invoices: invoices?.length || 0,
          expenses: expenses?.length || 0,
          retainerPeriods: periods?.length || 0,
        },
        sampleMismatches: diffs.slice(0, 10),
      });
    } catch (err) {
      results.push({
        clientName: cl.client_name,
        matched: false,
        mismatchCount: 1,
        error: err.message,
      });
    }
  }

  const matchedClientsCount = results.filter((r) => r.matched && !r.error).length;
  const errorClientsCount = results.filter((r) => Boolean(r.error)).length;
  const mismatchClientsCount = results.length - matchedClientsCount - errorClientsCount;

  return {
    success: mismatchClientsCount === 0 && errorClientsCount === 0,
    checked: results.length,
    matched: matchedClientsCount,
    mismatch: mismatchClientsCount,
    error: errorClientsCount,
    skipped: 0,
    clientsChecked: results.length,
    matchedClientsCount,
    mismatchClientsCount,
    errorClientsCount,
    results,
  };
}
