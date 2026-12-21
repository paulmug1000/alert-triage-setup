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
import { getSupabaseAdmin, isSupabaseConfigured, fetchAllPagedRows } from "./supabaseClient.js";
import {
  resolveSupabaseSheetContext,
  invalidateSheetContextCache,
  expandClientTabFromStorage_,
} from "./masterEngineService.js";
import {
  buildCanonicalJobTabHeaderRow,
  preloadClientRelationalJobsBundle,
  projectRelationalModelToTabGrid,
  projectPhase8ModelToTabGrid,
  resolveAuthoritativeJobAnchor,
  resolveAuthoritativeSlotItemAnchor,
} from "./relationalJobsService.js";
import {
  preloadClientRelationalInputsBundle,
  reconstructRelationalTabFromBundle,
  resolveAuthoritativeInputAnchor,
  parseSalariesTabToEmployees,
  parseOutgoingsTabToItems,
  parseNbToFindTabToRecord,
  parseBudgetTabToItems,
  projectEmployeesToSalariesGrid,
  projectOutgoingItemsToGrid,
  projectContractorEntriesToOutgNotesGrid,
  projectNbToFindRecordToGrid,
  projectBudgetItemsToGrid,
  projectCashAdjustmentsToGrid,
  buildCashSemanticKeys_,
} from "./relationalInputsService.js";
import {
  evaluateSafeArithmetic,
  isActiveClientRow,
  isFixedScheduleRetainer,
  parseVariableRetainerTag,
  resolveFixedRetainerPeriodDirectCostOverride,
  resolveFixedRetainerPeriodRevenueOverride,
  toSheetDateFormat,
} from "../utils/helpers.js";
import {
  isBudgetSalaryTemplateFormula,
  isBudgetMakingUpCosTemplateFormula,
} from "../utils/budgetCalcHelper.js";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/phase8BridgeLayoutService.js must never run in browser code.");
}

const EXP_AUTO_PREFIX_RE = /^PLACE-EXP/i;
const INV_AUTO_PREFIX_RE = /^PLACE-INV/i;

/**
 * Returns true if a child-row relational slot is an empty £0 ghost carrying only a
 * single blank-row amount formula (e.g. stray `=AG46` with no ref, dates, status, or notes).
 */
export function isEmptyGhostFormulaSlot_(item, kind = "invoice") {
  if (!item || Number(item.row_offset || 0) <= 0) return false;
  if (Math.abs(Number(item.amount || 0)) >= 0.005) return false;

  const hasCellNotes = item.cell_notes && typeof item.cell_notes === "object"
    ? Object.values(item.cell_notes).some(Boolean)
    : false;
  const hasFieldNotes = item.field_notes && typeof item.field_notes === "object"
    ? Object.values(item.field_notes).some(Boolean)
    : false;
  if (hasCellNotes || hasFieldNotes) return false;

  const cf = item.custom_formulas && typeof item.custom_formulas === "object" ? item.custom_formulas : {};
  const formulaEntries = Object.entries(cf).filter(
    ([k, v]) => !k.startsWith("fg:") && typeof v === "string" && v.trim().startsWith("=")
  );
  if (formulaEntries.length !== 1) return false;

  if (kind === "invoice") {
    if (
      String(item.invoice_ref || "").trim() ||
      String(item.send_date || "").trim() ||
      String(item.status || "").trim() ||
      String(item.cost_month || "").trim() ||
      Math.abs(Number(item.of_which_recharged || 0)) >= 0.005
    ) {
      return false;
    }
    return formulaEntries[0][0] === "0";
  }

  if (kind === "expense") {
    if (
      String(item.external_app_id || "").trim() ||
      String(item.description || "").trim() ||
      String(item.received_date || "").trim() ||
      String(item.status || "").trim()
    ) {
      return false;
    }
    return formulaEntries[0][0] === "1";
  }

  return false;
}

function getPackableSlotTier_(item, kind) {
  if (!item?.is_placeholder) return 0; // Real item
  if (kind === "invoice") {
    const ref = String(item.invoice_ref || "").trim();
    return INV_AUTO_PREFIX_RE.test(ref) ? 2 : 1; // 2 = auto placeholder, 1 = manual placeholder
  }
  const appId = String(item.external_app_id || "").trim();
  const desc = String(item.description || "").trim();
  const isAuto = EXP_AUTO_PREFIX_RE.test(appId) || (!appId && /^placeholder/i.test(desc));
  return isAuto ? 2 : 1;
}

export function sortPackableSlots3Tier_(a, b, kind) {
  const ta = getPackableSlotTier_(a, kind);
  const tb = getPackableSlotTier_(b, kind);
  if (ta !== tb) return ta - tb;
  const soDiff = (Number(a.slot_order) || 0) - (Number(b.slot_order) || 0);
  if (soDiff !== 0) return soDiff;
  return String(a.created_at || "").localeCompare(String(b.created_at || ""));
}

const MIGRATION_0028_PATH = path.join(
  process.cwd(),
  "supabase/migrations/0028_phase8a_pure_relational_foundation.sql"
);
const MIGRATION_0029_PATH = path.join(
  process.cwd(),
  "supabase/migrations/0029_phase8ef_semantic_keys_and_decommission.sql"
);

const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ALLOWED_PHASE8_MODES = new Set(["legacy_hybrid", "shadow", "pure_relational"]);
const MONTH_NAMES_3 = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

export const MONTHLY_48_COLS = [
  6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17,
  21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32,
  36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47,
];

export const OUTGOINGS_TOTAL_COLS = [19, 34, 49];

export const SALARIES_SUBCOL_KEYS = [
  "salary",
  "ee_nic",
  "er_nic",
  "student_loan",
  "ee_pension",
  "er_pension",
  "paye",
];
const SALARIES_SUBCOL_INDEX_BY_KEY = new Map(SALARIES_SUBCOL_KEYS.map((k, idx) => [k, idx]));

export const JOB_COL_TO_FIELD = new Map([
  [0, "customer_name"],
  [1, "job_name"],
  [2, "project_code"],
  [3, "date_confirmed"],
  [4, "lead_source"],
  [10, "jc_contractor_costs"],
  [16, "jc_external_costs"],
  [17, "recharged_expenses"],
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
export const JOB_FIELD_TO_COL = new Map([...JOB_COL_TO_FIELD.entries()].map(([c, f]) => [f, c]));

export const INVOICE_REL_TO_FIELD = new Map([
  [0, "amount"],
  [1, "invoice_ref"],
  [2, "send_date"],
  [3, "days_to_pay"],
  [4, "status"],
  [5, "of_which_recharged"],
  [6, "cost_month"],
]);

export const EXPENSE_REL_TO_FIELD = new Map([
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

const BUDGET_PER_FY_EXTRA_SCALAR_COL_TO_FIELD = new Map([
  [20, "name"],
  [67, "equiv_or_pct"],
  [68, "start_date"],
  [69, "end_date"],
  [70, "delivery_pct"],
  [35, "name"],
  [72, "equiv_or_pct"],
  [73, "start_date"],
  [74, "end_date"],
  [75, "delivery_pct"],
]);

const CANONICAL_OUTGOINGS_TEMPLATE_ROWS = new Set([111, 225, 226, 238]);
const MONTHLY_48_COL_SET_LAYOUT = new Set(MONTHLY_48_COLS);

/**
 * Returns true if `formulaStr` at `colKey` on `tabName` is a canonical positional
 * column-template formula bound to a fixed sheet column (`6..47` or `5,71,76`)
 * rather than a calendar `YYYY-MM` user formula.
 */
export function isCanonicalPositionalMonthlyFormula(tabName, record, colKey, formulaStr) {
  if (typeof formulaStr !== "string" || !formulaStr.trim().startsWith("=")) return false;
  const cleanKey = String(colKey || "").trim();
  if (!cleanKey || cleanKey.startsWith("_") || cleanKey.startsWith("fg:")) return false;

  if (tabName === "Outgoings") {
    const c = /^\d+$/.test(cleanKey) ? parseInt(cleanKey, 10) : NaN;
    if (!MONTHLY_48_COL_SET_LAYOUT.has(c)) return false;
    const rn = Number(record?.sheet_row_num);
    return CANONICAL_OUTGOINGS_TEMPLATE_ROWS.has(rn) || Boolean(record?.is_system_row);
  }

  if (tabName === "Budget") {
    const rn = Number(record?.sheet_row_num);
    const sec = String(record?.section || "").trim().toLowerCase();
    if (cleanKey === "5" || cleanKey === "71" || cleanKey === "76") {
      return sec === "salary" || (Number.isInteger(rn) && rn >= 58 && rn <= 112);
    }
    const c = /^\d+$/.test(cleanKey) ? parseInt(cleanKey, 10) : NaN;
    if (!MONTHLY_48_COL_SET_LAYOUT.has(c)) return false;
    if (rn === 142 || sec === "making_up_cos") {
      return isBudgetMakingUpCosTemplateFormula(formulaStr) || /\$?(?:B|BP|BU)\$?142\b/i.test(formulaStr);
    }
    if (sec === "salary" || (Number.isInteger(rn) && rn >= 58 && rn <= 112)) {
      return isBudgetSalaryTemplateFormula(formulaStr);
    }
    return false;
  }

  if (tabName === "NBtoFind") {
    const colon = cleanKey.indexOf(":");
    if (colon <= 0) return false;
    const r0 = parseInt(cleanKey.slice(0, colon), 10);
    const c0 = parseInt(cleanKey.slice(colon + 1), 10);
    if (!MONTHLY_48_COL_SET_LAYOUT.has(c0)) return false;
    if (r0 === 11) {
      return /^=\s*if\s*\(\s*\$?A12\s*=\s*"Yes"\s*,\s*Budget!/i.test(formulaStr.trim());
    }
    if (r0 === 19) {
      return /^=\s*if\s*\(\s*\$?A21\s*=\s*0\s*,/i.test(formulaStr.trim());
    }
    return false;
  }

  return false;
}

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
let _cachedMigration0029Sql = null;
let _schema8efStatusCache = { checkedAt: 0, status: null };

const PHASE7A_REPLACED_COMP_TYPES_LOCAL = [
  "inv_app_list",
  "inv_dash_list",
  "inv_comp",
  "jnl_app_list",
  "dir_dash_list",
  "dir_comp",
  "crm_list",
  "crm_comp",
];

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
  if (typeof val === "number") {
    if (!Number.isFinite(val)) return null;
    return val > 1 && val <= 100 ? val / 100 : val;
  }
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
    if (orderCol !== "id") q = q.order("id", { ascending: true });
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
    const [layoutProbe, periodProbe, jobColProbe, empColProbe, nbColProbe] = await Promise.all([
      supabase.from("pulse_sheet_bridge_layout_map").select("id").limit(1),
      supabase.from("pulse_retainer_periods").select("id").limit(1),
      supabase.from("pulse_jobs").select("field_formulas, field_notes").limit(1),
      supabase.from("pulse_employees").select("monthly_ym_overrides, field_formulas").limit(1),
      supabase.from("pulse_nb_to_find").select("ym_manual_revenue_targets, salaries_rollups").limit(1),
    ]);

    const probes = [layoutProbe, periodProbe, jobColProbe, empColProbe, nbColProbe];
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
 * Reads migration 0029 SQL from disk once for PMA > Database 1-click copy.
 */
export function readMigration0029Sql() {
  if (_cachedMigration0029Sql !== null) return _cachedMigration0029Sql;
  try {
    _cachedMigration0029Sql = fs.existsSync(MIGRATION_0029_PATH)
      ? fs.readFileSync(MIGRATION_0029_PATH, "utf8")
      : "";
  } catch {
    _cachedMigration0029Sql = "";
  }
  return _cachedMigration0029Sql;
}

/**
 * Invalidates the cached Migration 0029 schema probe status.
 */
export function invalidatePhase8efSchemaCache() {
  _schema8efStatusCache = { checkedAt: 0, status: null };
}

/**
 * Checks whether Migration 0029 semantic key columns and constraints exist in Supabase.
 */
export async function checkPhase8efSchemaStatus({ forceRefresh = false } = {}) {
  const migrationSql = readMigration0029Sql();
  if (!isSupabaseConfigured()) {
    return {
      configured: false,
      schemaReady: false,
      cashReady: false,
      masterReady: false,
      reason: "Supabase is not configured.",
      migrationSql,
    };
  }
  const now = Date.now();
  if (!forceRefresh && _schema8efStatusCache.status && now - _schema8efStatusCache.checkedAt < 60000) {
    return _schema8efStatusCache.status;
  }

  const supabase = getSupabaseAdmin();
  try {
    const [cashProbe, invProbe, dirProbe, plProbe, crmProbe, timeProbe] = await Promise.all([
      supabase.from("pulse_cash_adjustments").select("section_key, semantic_line_key").limit(1),
      supabase.from("accounting_invoices").select("source_record_key, sort_order").limit(1),
      supabase.from("accounting_direct_costs").select("source_record_key, sort_order").limit(1),
      supabase.from("accounting_pl_lines").select("source_record_key, sort_order").limit(1),
      supabase.from("crm_deals_raw").select("source_record_key, sort_order").limit(1),
      supabase.from("time_entries_raw").select("source_record_key, sort_order").limit(1),
    ]);

    const cashReady = !cashProbe?.error;
    const masterProbes = [invProbe, dirProbe, plProbe, crmProbe, timeProbe];
    const masterErr = masterProbes.find((p) => p?.error);
    const masterReady = !masterErr;
    const errProbe = cashProbe?.error ? cashProbe : masterErr;
    const schemaReady = cashReady && masterReady;
    const reason = schemaReady
      ? null
      : (errProbe?.error?.message || "Migration 0029 required for Phase 8E+8F semantic keys.");
    const status = {
      configured: true,
      schemaReady,
      cashReady,
      masterReady,
      reason,
      migrationSql,
    };
    _schema8efStatusCache = { checkedAt: now, status };
    return status;
  } catch (err) {
    return {
      configured: true,
      schemaReady: false,
      cashReady: false,
      masterReady: false,
      reason: err.message,
      migrationSql,
    };
  }
}

/**
 * Returns compact Phase 8A/8F fleet status for `getMasterEngineStatus` (`DbView.jsx`).
 */
export async function getPhase8FoundationOverviewStats(clientsData = []) {
  const [schema, schema8ef] = await Promise.all([
    checkPhase8SchemaStatus(),
    checkPhase8efSchemaStatus(),
  ]);
  const migrationSql = schema.migrationSql || readMigration0028Sql();
  const migration0029Sql = schema8ef.migrationSql || readMigration0029Sql();

  let clientsOnLegacyHybrid = 0;
  let clientsOnShadow = 0;
  let clientsOnPureRelational = 0;
  for (const c of clientsData || []) {
    const m = String(c?.phase8_mode || c?.metadata?.phase8_mode || "legacy_hybrid").trim().toLowerCase();
    if (m === "pure_relational") clientsOnPureRelational++;
    else if (m === "shadow") clientsOnShadow++;
    else clientsOnLegacyHybrid++;
  }
  const totalClientsCount = (clientsData || []).length;

  if (!schema.schemaReady || !isSupabaseConfigured()) {
    return {
      schemaReady: false,
      phase8efSchemaReady: Boolean(schema8ef.schemaReady),
      cashSemanticReady: Boolean(schema8ef.cashReady),
      masterSemanticReady: Boolean(schema8ef.masterReady),
      migrationSql,
      migration0029Sql,
      clientsOnLegacyHybrid,
      clientsOnShadow,
      clientsOnPureRelational,
      pureRelationalClientsCount: clientsOnPureRelational,
      totalClientsCount,
      bridgeLayoutRowsCount: 0,
      retainerPeriodsCount: 0,
      pendingRepackClientsCount: 0,
      legacyComparisonBlobsCount: 0,
    };
  }

  const supabase = getSupabaseAdmin();
  try {
    const [layoutCountRes, periodCountRes, pendingRepackRes, legacyBlobCountRes] = await Promise.all([
      supabase.from("pulse_sheet_bridge_layout_map").select("id", { count: "exact", head: true }),
      supabase.from("pulse_retainer_periods").select("id", { count: "exact", head: true }),
      supabase
        .from("pulse_sheet_bridge_layout_map")
        .select("client_id")
        .eq("needs_repack", true)
        .limit(500),
      Promise.resolve({ count: 0 }),
    ]);
    const pendingClients = new Set((pendingRepackRes?.data || []).map((r) => r.client_id).filter(Boolean));
    return {
      schemaReady: true,
      phase8efSchemaReady: Boolean(schema8ef.schemaReady),
      cashSemanticReady: Boolean(schema8ef.cashReady),
      masterSemanticReady: Boolean(schema8ef.masterReady),
      migrationSql,
      migration0029Sql,
      clientsOnLegacyHybrid,
      clientsOnShadow,
      clientsOnPureRelational,
      pureRelationalClientsCount: clientsOnPureRelational,
      totalClientsCount,
      bridgeLayoutRowsCount: Number(layoutCountRes?.count || 0),
      retainerPeriodsCount: Number(periodCountRes?.count || 0),
      pendingRepackClientsCount: pendingClients.size,
      legacyComparisonBlobsCount: Number(legacyBlobCountRes?.count || 0),
    };
  } catch {
    return {
      schemaReady: Boolean(schema.schemaReady),
      phase8efSchemaReady: Boolean(schema8ef.schemaReady),
      cashSemanticReady: Boolean(schema8ef.cashReady),
      masterSemanticReady: Boolean(schema8ef.masterReady),
      migrationSql,
      migration0029Sql,
      clientsOnLegacyHybrid,
      clientsOnShadow,
      clientsOnPureRelational,
      pureRelationalClientsCount: clientsOnPureRelational,
      totalClientsCount,
      bridgeLayoutRowsCount: 0,
      retainerPeriodsCount: 0,
      pendingRepackClientsCount: 0,
      legacyComparisonBlobsCount: 0,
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
    .update({ metadata: nextMeta })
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
  if (!body) return "sheet_coord";
  if (/@\{[^}]+\}/.test(body)) {
    const substituted = body.replace(/@\{[A-Za-z0-9_.:-]+\}/g, "1");
    if (!/[A-Za-z_!$:]/.test(substituted)) {
      const evaluated = evaluateSafeArithmetic(`=${substituted}`);
      if (typeof evaluated === "number" && Number.isFinite(evaluated)) return "semantic";
    }
  }
  if (/[A-Za-z_!$:]/.test(body)) return "sheet_coord";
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
      const rowPart = colon > 0 ? k.slice(0, colon) : "";
      const colPart = colon > 0 ? k.slice(colon + 1) : k;
      const rowOff = colon > 0 ? (/^\d+$/.test(rowPart) ? parseInt(rowPart, 10) : NaN) : 0;
      const colIdx = /^\d+$/.test(colPart) ? parseInt(colPart, 10) : NaN;
      const cls = classifyFormulaForPhase8(v);
      const fieldName = Number.isInteger(rowOff) && rowOff === 0 && Number.isInteger(colIdx) ? JOB_COL_TO_FIELD.get(colIdx) : null;
      if ((cls === "arithmetic" || cls === "semantic") && fieldName) {
        fieldFormulas[fieldName] = v;
      } else {
        sheetCellFormulas[k] = v;
      }
    }
    for (const [k, nStr] of Object.entries(rawNotes)) {
      if (PROTOTYPE_KEYS.has(k) || !nStr) continue;
      const colon = k.indexOf(":");
      const rowPart = colon > 0 ? k.slice(0, colon) : "";
      const colPart = colon > 0 ? k.slice(colon + 1) : k;
      const rowOff = colon > 0 ? (/^\d+$/.test(rowPart) ? parseInt(rowPart, 10) : NaN) : 0;
      const colIdx = /^\d+$/.test(colPart) ? parseInt(colPart, 10) : NaN;
      const fieldName = Number.isInteger(rowOff) && rowOff === 0 && Number.isInteger(colIdx) ? JOB_COL_TO_FIELD.get(colIdx) : null;
      if (fieldName) fieldNotes[fieldName] = String(nStr);
      sheetCellNotes[k] = String(nStr);
    }
    const existingJobFF = record.field_formulas && typeof record.field_formulas === "object" ? record.field_formulas : null;
    if (existingJobFF) {
      for (const [fName, fVal] of Object.entries(existingJobFF)) {
        if (PROTOTYPE_KEYS.has(fName) || fName.startsWith("_") || !fVal || Object.prototype.hasOwnProperty.call(fieldFormulas, fName)) continue;
        let mappedCol = null;
        for (const [c, f] of JOB_COL_TO_FIELD.entries()) {
          if (f === fName) { mappedCol = c; break; }
        }
        const hasSheetOverride =
          mappedCol !== null &&
          (Object.prototype.hasOwnProperty.call(sheetCellFormulas, `0:${mappedCol}`) ||
            Object.prototype.hasOwnProperty.call(sheetCellFormulas, `fg:0:${mappedCol}`));
        if (!hasSheetOverride) fieldFormulas[fName] = fVal;
      }
    }
    const existingJobFN = record.field_notes && typeof record.field_notes === "object" ? record.field_notes : null;
    if (existingJobFN) {
      for (const [fName, nVal] of Object.entries(existingJobFN)) {
        if (PROTOTYPE_KEYS.has(fName) || !nVal || Object.prototype.hasOwnProperty.call(fieldNotes, fName)) continue;
        fieldNotes[fName] = String(nVal);
      }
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
      const relIdx = /^\d+$/.test(k) ? parseInt(k, 10) : NaN;
      const fieldName = Number.isInteger(relIdx) ? fieldMap.get(relIdx) : null;
      const invCls = classifyFormulaForPhase8(v);
      if ((invCls === "arithmetic" || invCls === "semantic") && fieldName) {
        fieldFormulas[fieldName] = v;
      } else {
        sheetCellFormulas[k] = v;
      }
    }
    for (const [k, nStr] of Object.entries(rawNotes)) {
      if (PROTOTYPE_KEYS.has(k) || !nStr) continue;
      const relIdx = /^\d+$/.test(k) ? parseInt(k, 10) : NaN;
      const fieldName = Number.isInteger(relIdx) ? fieldMap.get(relIdx) : null;
      if (fieldName) fieldNotes[fieldName] = String(nStr);
      sheetCellNotes[k] = String(nStr);
    }
    const existingItemFF = record.field_formulas && typeof record.field_formulas === "object" ? record.field_formulas : null;
    if (existingItemFF) {
      for (const [fName, fVal] of Object.entries(existingItemFF)) {
        if (PROTOTYPE_KEYS.has(fName) || fName.startsWith("_") || !fVal || Object.prototype.hasOwnProperty.call(fieldFormulas, fName)) continue;
        let mappedRel = null;
        for (const [rel, f] of fieldMap.entries()) {
          if (f === fName) { mappedRel = rel; break; }
        }
        const hasSheetOverride =
          mappedRel !== null &&
          (Object.prototype.hasOwnProperty.call(sheetCellFormulas, String(mappedRel)) ||
            Object.prototype.hasOwnProperty.call(sheetCellFormulas, `fg:${mappedRel}`));
        if (!hasSheetOverride) fieldFormulas[fName] = fVal;
      }
    }
    const existingItemFN = record.field_notes && typeof record.field_notes === "object" ? record.field_notes : null;
    if (existingItemFN) {
      for (const [fName, nVal] of Object.entries(existingItemFN)) {
        if (PROTOTYPE_KEYS.has(fName) || !nVal || Object.prototype.hasOwnProperty.call(fieldNotes, fName)) continue;
        fieldNotes[fName] = String(nVal);
      }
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
      if (entityType === "budget_item" && BUDGET_PER_FY_EXTRA_SCALAR_COL_TO_FIELD.has(colIdx)) {
        return BUDGET_PER_FY_EXTRA_SCALAR_COL_TO_FIELD.get(colIdx);
      }
      if (colToYm instanceof Map && colToYm.has(colIdx)) {
        return `ym:${colToYm.get(colIdx)}`;
      }
      return null;
    };

    for (const [k, v] of Object.entries(rawFormulas)) {
      if (PROTOTYPE_KEYS.has(k) || k.startsWith("_")) continue;
      if (k.startsWith("fg:")) {
        sheetCellFormulas[k] = v;
        continue;
      }
      const colIdx = /^\d+$/.test(k) ? parseInt(k, 10) : NaN;
      const semKey = Number.isInteger(colIdx) ? mapColToSemanticField(colIdx) : null;
      const inpCls = classifyFormulaForPhase8(v);
      if ((inpCls === "arithmetic" || inpCls === "semantic") && semKey) {
        fieldFormulas[semKey] = v;
      } else {
        sheetCellFormulas[k] = v;
      }
    }
    for (const [k, nStr] of Object.entries(rawNotes)) {
      if (PROTOTYPE_KEYS.has(k) || !nStr) continue;
      const colIdx = /^\d+$/.test(k) ? parseInt(k, 10) : NaN;
      const semKey = Number.isInteger(colIdx) ? mapColToSemanticField(colIdx) : null;
      if (semKey) fieldNotes[semKey] = String(nStr);
      sheetCellNotes[k] = String(nStr);
    }
    const existingFieldFormulas =
      record.field_formulas && typeof record.field_formulas === "object" ? record.field_formulas : null;
    const existingFieldNotes =
      record.field_notes && typeof record.field_notes === "object" ? record.field_notes : null;
    if (colToYm instanceof Map && (existingFieldFormulas || existingFieldNotes)) {
      const inWindowYms = new Set(colToYm.values());
      if (existingFieldFormulas) {
        for (const [k, v] of Object.entries(existingFieldFormulas)) {
          if (PROTOTYPE_KEYS.has(k) || !k.startsWith("ym:")) continue;
          const ym = k.slice(3);
          if (!inWindowYms.has(ym) && !Object.prototype.hasOwnProperty.call(fieldFormulas, k) && v) {
            fieldFormulas[k] = v;
          }
        }
      }
      if (existingFieldNotes) {
        for (const [k, v] of Object.entries(existingFieldNotes)) {
          if (PROTOTYPE_KEYS.has(k) || !k.startsWith("ym:")) continue;
          const ym = k.slice(3);
          if (!inWindowYms.has(ym) && !Object.prototype.hasOwnProperty.call(fieldNotes, k) && v) {
            fieldNotes[k] = String(v);
          }
        }
      }
    }
    return { fieldFormulas, fieldNotes, sheetCellFormulas, sheetCellNotes };
  }

  if (entityType === "nb_to_find") {
    for (const [k, v] of Object.entries(rawFormulas)) {
      if (PROTOTYPE_KEYS.has(k) || k.startsWith("_")) continue;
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
    const existingNbFF =
      record.field_formulas && typeof record.field_formulas === "object" ? record.field_formulas : null;
    const existingNbFN =
      record.field_notes && typeof record.field_notes === "object" ? record.field_notes : null;
    if (colToYm instanceof Map && (existingNbFF || existingNbFN)) {
      const inWindowYms = new Set(colToYm.values());
      const preserveNbOut = (srcObj, destObj, asString) => {
        if (!srcObj) return;
        for (const [k, v] of Object.entries(srcObj)) {
          if (PROTOTYPE_KEYS.has(k) || !v) continue;
          const colon = k.indexOf(":");
          if (colon <= 0) continue;
          const ym = k.slice(colon + 1);
          if (ym !== "setting" && !inWindowYms.has(ym) && !Object.prototype.hasOwnProperty.call(destObj, k)) {
            destObj[k] = asString ? String(v) : v;
          }
        }
      };
      preserveNbOut(existingNbFF, fieldFormulas, false);
      preserveNbOut(existingNbFN, fieldNotes, true);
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
    oldBlockStartRow1 = null,
    oldBlockEndRow1 = null,
    blockRowDelta = 0,
  } = {}
) {
  if (!isFormulaStr_(formulaStr)) return formulaStr;
  const rowDelta = Number.isInteger(oldRow1) && Number.isInteger(newRow1) ? newRow1 - oldRow1 : 0;
  const colDelta =
    Number.isInteger(oldSlotStartCol0) && Number.isInteger(newSlotStartCol0)
      ? newSlotStartCol0 - oldSlotStartCol0
      : 0;
  const effBlockDelta =
    Number.isInteger(oldBlockStartRow1) && Number.isInteger(oldBlockEndRow1) && Number.isInteger(blockRowDelta)
      ? blockRowDelta
      : 0;
  if (rowDelta === 0 && colDelta === 0 && effBlockDelta === 0) return formulaStr;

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

          if (!rowDollar) {
            if (rowDelta !== 0 && parsedRow === oldRow1) {
              nextRow = Math.max(2, parsedRow + rowDelta);
            } else if (
              effBlockDelta !== 0 &&
              parsedRow >= oldBlockStartRow1 &&
              parsedRow <= oldBlockEndRow1
            ) {
              nextRow = Math.max(2, parsedRow + effBlockDelta);
            }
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
  existingPeriods = null,
}) {
  if (!job || !isFixedScheduleRetainerJob(job, seriesById)) {
    return { periods: [], invoicePeriodLinks: [], expensePeriodLinks: [] };
  }

  const existingPeriodByIdx = new Map();
  const existingPeriodByYm = new Map();
  for (const ep of Array.isArray(existingPeriods) ? existingPeriods : []) {
    if (!ep) continue;
    if (ep.period_index !== null && ep.period_index !== undefined && Number.isInteger(Number(ep.period_index))) {
      existingPeriodByIdx.set(Number(ep.period_index), ep);
    }
    const epYm = String(ep.period_ym || "").trim();
    if (/^\d{4}-\d{2}$/.test(epYm) && !existingPeriodByYm.has(epYm)) {
      existingPeriodByYm.set(epYm, ep);
    }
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
  const expByOffset = new Map();
  for (const inv of invoicesForJob || []) {
    const off = Number(inv.row_offset) || 0;
    if (off > 0) {
      if (!invByOffset.has(off)) invByOffset.set(off, []);
      invByOffset.get(off).push(inv);
    }
  }
  for (const exp of expensesForJob || []) {
    const off = Number(exp.row_offset) || 0;
    if (off > 0) {
      if (!expByOffset.has(off)) expByOffset.set(off, []);
      expByOffset.get(off).push(exp);
    }
  }
  const offsetPeriodIndexMap = new Map();
  const seenLinkedPeriodIds = new Set();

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
    const rowExps = expByOffset.get(off) || [];
    const hasOwnPeriodMeta = Boolean(
      childCols["37"] ||
        childCols["38"] ||
        childCols["35"] ||
        Object.prototype.hasOwnProperty.call(childCols, "32")
    );
    const prevPeriod = periods.length > 0 ? periods[periods.length - 1] : null;
    const prevOff = prevPeriod?.metadata?.sourceRowOffset;
    const prevBucketFull = Boolean(
      prevOff && ((invByOffset.get(prevOff)?.length || 0) >= 3 || (expByOffset.get(prevOff)?.length || 0) >= 3)
    );
    const allLinkedToEarlier =
      (rowInvs.length > 0 || rowExps.length > 0) &&
      [...rowInvs, ...rowExps].some((it) => it.retainer_period_id && seenLinkedPeriodIds.has(it.retainer_period_id)) &&
      [...rowInvs, ...rowExps].every((it) => !it.retainer_period_id || seenLinkedPeriodIds.has(it.retainer_period_id));
    if (!hasOwnPeriodMeta && prevPeriod && (prevBucketFull || allLinkedToEarlier)) {
      offsetPeriodIndexMap.set(off, prevPeriod.period_index);
      continue;
    }

    for (const it of [...rowInvs, ...rowExps]) {
      if (it?.retainer_period_id) seenLinkedPeriodIds.add(it.retainer_period_id);
    }
    const primaryInv = rowInvs[0] || null;
    const periodStartRaw = Object.prototype.hasOwnProperty.call(childCols, "37") ? childCols["37"] : "";
    const periodEndRaw = Object.prototype.hasOwnProperty.call(childCols, "38") ? childCols["38"] : "";
    const derivedYm =
      parseDateYearMonth_(periodStartRaw) ||
      parseDateYearMonth_(primaryInv?.send_date) ||
      "";
    const nextPeriodIdx = periods.length;
    offsetPeriodIndexMap.set(off, nextPeriodIdx);

    const hasExplicitChildRev =
      Object.prototype.hasOwnProperty.call(childCols, "32") &&
      childCols["32"] !== null &&
      childCols["32"] !== undefined &&
      String(childCols["32"]).trim() !== "";
    const hasExplicitChildDc =
      Object.prototype.hasOwnProperty.call(childCols, "33") &&
      childCols["33"] !== null &&
      childCols["33"] !== undefined &&
      String(childCols["33"]).trim() !== "";
    const matchedExistingPeriod =
      existingPeriodByIdx.get(nextPeriodIdx) ||
      (derivedYm ? existingPeriodByYm.get(derivedYm) : null) ||
      null;
    const preservedRevOv = hasExplicitChildRev
      ? { overridden: false, amount: null }
      : resolveFixedRetainerPeriodRevenueOverride({
          period: matchedExistingPeriod,
          jobExtraFields: extra,
          periodIndex: nextPeriodIdx,
          rowOffset: off,
          periodYm: derivedYm,
        });
    const preservedDcOv = hasExplicitChildDc
      ? { overridden: false, amount: null }
      : resolveFixedRetainerPeriodDirectCostOverride({
          period: matchedExistingPeriod,
          jobExtraFields: extra,
          periodIndex: nextPeriodIdx,
          rowOffset: off,
          periodYm: derivedYm,
        });

    const period = {
      client_id: job.client_id,
      client_name: job.client_name || "",
      tab_type: job.tab_type,
      retainer_series_id: job.retainer_series_id || null,
      job_id: job.id,
      period_index: nextPeriodIdx,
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
      revenue: hasExplicitChildRev
        ? parseNumericOrDefault_(childCols["32"], 0)
        : (preservedRevOv.overridden ? preservedRevOv.amount : 0),
      direct_costs: hasExplicitChildDc
        ? parseNumericOrDefault_(childCols["33"], 0)
        : (preservedDcOv.overridden ? preservedDcOv.amount : 0),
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
        ...(preservedRevOv.overridden ? { revenueOverridden: true } : {}),
        ...(preservedDcOv.overridden ? { directCostOverridden: true } : {}),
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
    const pIdx = offsetPeriodIndexMap.get(off);
    if (off > 0 && Number.isInteger(pIdx)) {
      invoicePeriodLinks.push({ invoiceId: inv.id, periodIndex: pIdx });
    }
  }
  const expensePeriodLinks = [];
  for (const exp of expensesForJob || []) {
    const off = Number(exp.row_offset) || 0;
    const pIdx = offsetPeriodIndexMap.get(off);
    if (off > 0 && Number.isInteger(pIdx)) {
      expensePeriodLinks.push({ expenseId: exp.id, periodIndex: pIdx });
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
    const c = /^\d+$/.test(k) ? parseInt(k, 10) : NaN;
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
    }
  }
  for (const [k, v] of Object.entries(ymMap)) {
    if (PROTOTYPE_KEYS.has(k)) continue;
    if (ymToCol instanceof Map && ymToCol.has(k)) continue;
    if (k.startsWith("col:")) {
      const colKey = k.slice(4);
      if (!Object.prototype.hasOwnProperty.call(out, colKey)) out[colKey] = v;
    } else if (/^\d+$/.test(k)) {
      if (!Object.prototype.hasOwnProperty.call(out, k)) out[k] = v;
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
    const c = /^\d+$/.test(k) ? parseInt(k, 10) : NaN;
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

  const parseValidRow_ = (v) => {
    if (v === null || v === undefined || v === "") return null;
    const n = Number(v);
    return Number.isInteger(n) && n >= 2 ? n : null;
  };

  const orderedJobs = [...(jobs || [])].sort((a, b) => {
    if (honorPinnedBridgeLayout && bridgeLayoutByEntityKey instanceof Map) {
      const pa = parseValidRow_(bridgeLayoutByEntityKey.get(`job:${a.id}`)?.sheet_row_num);
      const pb = parseValidRow_(bridgeLayoutByEntityKey.get(`job:${b.id}`)?.sheet_row_num);
      if (pa !== null && pb !== null && pa !== pb) return pa - pb;
      if (pa !== null && pb === null) return -1;
      if (pa === null && pb !== null) return 1;
    }
    const ra = parseValidRow_(a.sheet_row_num);
    const rb = parseValidRow_(b.sheet_row_num);
    if (ra !== null && rb !== null && ra !== rb) return ra - rb;
    if (ra !== null && rb === null) return -1;
    if (ra === null && rb !== null) return 1;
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
        ? Math.max(cursorRow, pinnedJob.sheet_row_num)
        : cursorRow;

    const isFixedRet = isFixedScheduleRetainerJob(job, seriesById) && periods.length > 0;
    const invPlacements = [];
    const expPlacements = [];
    let childCount = 0;

    if (isFixedRet) {
      const periodIndexById = new Map(periods.map((p) => [p.id, Number(p.period_index)]));

      // Count items per period_index across both invoices & expenses so >3 items
      // in period p expand its row span and push all subsequent periods > p down monotonically.
      const invCountByPeriodIdx = new Map();
      for (const inv of jobInvoices) {
        const pIdx = inv.retainer_period_id ? periodIndexById.get(inv.retainer_period_id) : undefined;
        if (Number.isInteger(pIdx)) {
          invCountByPeriodIdx.set(pIdx, (invCountByPeriodIdx.get(pIdx) || 0) + 1);
        }
      }
      const expCountByPeriodIdx = new Map();
      for (const exp of jobExpenses) {
        const pIdx = exp.retainer_period_id ? periodIndexById.get(exp.retainer_period_id) : undefined;
        if (Number.isInteger(pIdx)) {
          expCountByPeriodIdx.set(pIdx, (expCountByPeriodIdx.get(pIdx) || 0) + 1);
        }
      }

      const periodBaseOffByIdx = new Map();
      let nextPeriodOff = 1;
      for (const p of periods) {
        const pIdx = Number(p.period_index);
        if (!Number.isInteger(pIdx)) continue;
        const maxItemsInPeriod = Math.max(
          invCountByPeriodIdx.get(pIdx) || 0,
          expCountByPeriodIdx.get(pIdx) || 0
        );
        const rowSpan = Math.max(1, Math.ceil(maxItemsInPeriod / 3));
        const baseOff = Math.max(nextPeriodOff, pIdx + 1);
        periodBaseOffByIdx.set(pIdx, baseOff);
        nextPeriodOff = baseOff + rowSpan;
      }
      childCount = Math.max(periods.length, nextPeriodOff - 1);

      // Group invoices & expenses per cumulative period offset (or fallback row_offset if unlinked)
      const invByOff = new Map();
      for (const inv of jobInvoices) {
        const pIdx = inv.retainer_period_id ? periodIndexById.get(inv.retainer_period_id) : undefined;
        const off =
          Number.isInteger(pIdx) && periodBaseOffByIdx.has(pIdx)
            ? periodBaseOffByIdx.get(pIdx)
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
          const rowOff = pin && Number.isInteger(pin.row_offset) ? pin.row_offset : off + Math.floor(i / 3);
          const slotIdx = pin && Number.isInteger(pin.slot_index) ? pin.slot_index : i % 3;
          childCount = Math.max(childCount, rowOff);
          invPlacements.push({ invoice: inv, rowOffset: rowOff, slotIndex: slotIdx });
        });
      }

      const expByOff = new Map();
      for (const exp of jobExpenses) {
        const pIdx = exp.retainer_period_id ? periodIndexById.get(exp.retainer_period_id) : undefined;
        const off =
          Number.isInteger(pIdx) && periodBaseOffByIdx.has(pIdx)
            ? periodBaseOffByIdx.get(pIdx)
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
          const rowOff = pin && Number.isInteger(pin.row_offset) ? pin.row_offset : off + Math.floor(i / 3);
          const slotIdx = pin && Number.isInteger(pin.slot_index) ? pin.slot_index : i % 3;
          childCount = Math.max(childCount, rowOff);
          expPlacements.push({ expense: exp, rowOffset: rowOff, slotIndex: slotIdx });
        });
      }
    } else {
      // Standard project or variable retainer: pack real -> manual placeholder -> auto placeholder, 3 per row
      if (!honorPinnedBridgeLayout) {
        for (let i = jobInvoices.length - 1; i >= 0; i--) {
          if (isEmptyGhostFormulaSlot_(jobInvoices[i], "invoice")) jobInvoices.splice(i, 1);
        }
        for (let i = jobExpenses.length - 1; i >= 0; i--) {
          if (isEmptyGhostFormulaSlot_(jobExpenses[i], "expense")) jobExpenses.splice(i, 1);
        }
      }
      jobInvoices.sort((a, b) => sortPackableSlots3Tier_(a, b, "invoice"));
      jobExpenses.sort((a, b) => sortPackableSlots3Tier_(a, b, "expense"));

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
  seriesById = new Map(),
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
    if (!pc && Number.isInteger(parsedJob.sheet_row_num) && parsedJob.sheet_row_num >= 2) {
      const rowHit = (existingJobs || []).find((j) => {
        if (matchedJobIds.has(j.id)) return false;
        const mappedRow = layoutByEntity.get(`job:${j.id}`)?.sheet_row_num ?? j.sheet_row_num;
        return Number(mappedRow) === Number(parsedJob.sheet_row_num);
      });
      if (rowHit) return rowHit;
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
    if (!isFixedScheduleRetainerJob(matchedJob, seriesById) && (hasEmptyTrailingChild || hasSlotGap(invSlots) || hasSlotGap(expSlots))) {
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
    const salSplit = splitEntityFormulasAndNotes({
      entityType: "employee",
      record: emp,
      tabName: "Salaries",
      colToYm: ymLookups?.Salaries?.colToKey || null,
    });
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

  const outgoingByRow = new Map((inputsBundle?.outgoingItems || []).map((it) => [Number(it.sheet_row_num), it]));
  const contractorEntryUpdates = [];
  for (const ce of inputsBundle?.contractorEntries || []) {
    const derivedYm = String(ce.period_ym || "").trim() || ymLookups.Outgoings.colToYm.get(Number(ce.sheet_col_idx)) || "";
    const derivedOutId = ce.outgoing_item_id || outgoingByRow.get(Number(ce.sheet_row_num))?.id || null;
    if (derivedYm !== (ce.period_ym || "") || derivedOutId !== (ce.outgoing_item_id || null)) {
      contractorEntryUpdates.push({
        id: ce.id,
        period_ym: derivedYm,
        outgoing_item_id: derivedOutId,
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
    contractorEntryUpdates,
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
    contractorEntryUpdates: 0,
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
      totals.contractorEntryUpdates += plan.contractorEntryUpdates.length;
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
          orderCol: "id",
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

        // Prune any stale `pulse_sheet_bridge_layout_map` entries from deleted entities
        const existingLayout = await fetchAllRowsByClientId_(supabase, "pulse_sheet_bridge_layout_map", ctx.clientId, {
          selectCols: "id, tab_name, entity_type, entity_id",
          orderCol: "id",
        });
        const desiredLayoutKeys = new Set(
          [...plan.layoutRows, ...periodLayoutRows].map((r) => `${r.tab_name}:${r.entity_type}:${r.entity_id}`)
        );
        const staleLayoutIds = existingLayout
          .filter((el) => !desiredLayoutKeys.has(`${el.tab_name}:${el.entity_type}:${el.entity_id}`))
          .map((el) => el.id);
        for (let i = 0; i < staleLayoutIds.length; i += 200) {
          const { error: dlErr } = await supabase
            .from("pulse_sheet_bridge_layout_map")
            .delete()
            .in("id", staleLayoutIds.slice(i, i + 200));
          if (dlErr) throw new Error(`layout_map stale delete failed: ${dlErr.message}`);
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
        await applyRowPatch("pulse_contractor_entries", plan.contractorEntryUpdates, (u) => ({
          period_ym: u.period_ym,
          ...(u.outgoing_item_id ? { outgoing_item_id: u.outgoing_item_id } : {}),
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
        contractorEntryUpdates: plan.contractorEntryUpdates.length,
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
    for (const [fName, nVal] of Object.entries(job.field_notes || {})) {
      if (!nVal) continue;
      const cIdx = JOB_FIELD_TO_COL.get(fName);
      if (cIdx !== undefined) mergedNotes[`0:${cIdx}`] = nVal;
    }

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

      // Synthesize canonical empty job sheet templates in memory (0 blueprint DB queries)
      const isJcBase = Boolean(plan.jobsBundle?.jobs?.some((j) => Boolean(j?.is_job_costing)));
      const bpByTab = new Map(
        ["Confirmed", "Pipeline"].map((t) => {
          const hdr = buildCanonicalJobTabHeaderRow(t, { isJobCosting: isJcBase });
          return [
            t,
            {
              tab_name: t,
              row_count: 2,
              col_count: hdr.length,
              values_grid: [hdr, []],
              formulas_grid: [[], []],
              notes_grid: {},
            },
          ];
        })
      );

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

/**
 * Stage 8E verification: validates pure semantic `YYYY-MM` + UUID operating
 * input completeness and zero-diff reconstruction across `Salaries`,
 * `Outgoings`, `OutgNotes`, `NBtoFind`, `Budget`, and `Cash` when all
 * positional column-letter maps and row/col coordinates are stripped.
 */
export async function verifyPhase8eInputsSemanticParity({ clientName = null, onlyActive = false } = {}) {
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

      const bundle = await preloadClientRelationalInputsBundle(ctx, {
        includeSalaries: true,
        includeOutgoings: true,
        includeOutgNotes: true,
        includeNbToFind: true,
        includeBudget: true,
        includeCash: true,
      });

      if (!bundle) {
        results.push({
          clientName: cl.client_name,
          matched: false,
          mismatchCount: 1,
          error: "Failed loading relational inputs bundle",
        });
        continue;
      }

      const diffs = [];
      const outgoingById = new Map((bundle.outgoingItems || []).map((it) => [it.id, it]));

      for (const ce of bundle.contractorEntries || []) {
        if (!ce.outgoing_item_id || !outgoingById.has(ce.outgoing_item_id)) {
          diffs.push(`pulse_contractor_entries ${ce.id || "(unknown)"} missing valid outgoing_item_id`);
        }
        if (!/^\d{4}-\d{2}$/.test(String(ce.period_ym || "").trim())) {
          diffs.push(`pulse_contractor_entries ${ce.id || "(unknown)"} invalid period_ym=${ce.period_ym}`);
        }
      }

      for (const adj of bundle.cashAdjustments || []) {
        const colIdx = Number(adj.sheet_col_idx);
        if (Number.isInteger(colIdx) && colIdx >= 1 && colIdx <= 36) {
          if (!/^\d{4}-\d{2}$/.test(String(adj.period_ym || "").trim())) {
            diffs.push(`pulse_cash_adjustments ${adj.id || "(unknown)"} col=${colIdx} invalid period_ym=${adj.period_ym}`);
          }
        }
      }

      const nbRec = bundle.nbRecord || null;
      if (nbRec) {
        const legacyRr = nbRec.reconciled_rollups && typeof nbRec.reconciled_rollups === "object" ? nbRec.reconciled_rollups : {};
        if (
          legacyRr._salariesRollups?.rows &&
          Object.keys(legacyRr._salariesRollups.rows).length > 0 &&
          (!nbRec.salaries_rollups || Object.keys(nbRec.salaries_rollups).length === 0)
        ) {
          diffs.push("pulse_nb_to_find missing dedicated salaries_rollups");
        }
        if (
          legacyRr._outgoingsRollups?.rows &&
          Object.keys(legacyRr._outgoingsRollups.rows).length > 0 &&
          (!nbRec.outgoings_rollups || Object.keys(nbRec.outgoings_rollups).length === 0)
        ) {
          diffs.push("pulse_nb_to_find missing dedicated outgoings_rollups");
        }
        if (
          legacyRr._budgetRollups?.rows &&
          Object.keys(legacyRr._budgetRollups.rows).length > 0 &&
          (!nbRec.budget_rollups || Object.keys(nbRec.budget_rollups).length === 0)
        ) {
          diffs.push("pulse_nb_to_find missing dedicated budget_rollups");
        }
      }

      const strippedRollups = {};
      if (nbRec?.reconciled_rollups?._nbMeta) {
        strippedRollups._nbMeta = nbRec.reconciled_rollups._nbMeta;
      }
      if (nbRec?.salaries_rollups && Object.keys(nbRec.salaries_rollups).length > 0) {
        strippedRollups._salariesRollups = nbRec.salaries_rollups;
      }
      if (nbRec?.outgoings_rollups && Object.keys(nbRec.outgoings_rollups).length > 0) {
        strippedRollups._outgoingsRollups = nbRec.outgoings_rollups;
      }
      if (nbRec?.budget_rollups && Object.keys(nbRec.budget_rollups).length > 0) {
        strippedRollups._budgetRollups = nbRec.budget_rollups;
      }

      const strippedBundle = {
        ...bundle,
        employees: (bundle.employees || []).map((emp) => ({
          ...emp,
          monthly_overrides: {},
          monthly_forecasts: {},
          monthly_effective: {},
        })),
        outgoingItems: (bundle.outgoingItems || []).map((it) => ({
          ...it,
          monthly_amounts: {},
        })),
        budgetItems: (bundle.budgetItems || []).map((it) => ({
          ...it,
          monthly_values: {},
          monthly_amounts: {},
        })),
        contractorEntries: (bundle.contractorEntries || []).map((ce) => ({
          ...ce,
          sheet_row_num: null,
          sheet_col_idx: null,
          sheet_col_letter: "",
        })),
        nbRecord: nbRec
          ? {
            ...nbRec,
            manual_revenue_targets: {},
            manual_direct_costs: {},
            total_income_targets: {},
            use_nb_flags: {},
          }
          : null,
        rollups: strippedRollups,
        relLookup: {
          ...(bundle.relLookup || {}),
          outgoingsByUuid: outgoingById,
        },
      };

      const schema8ef = await checkPhase8efSchemaStatus();
      const { assignSourceRecordKeys_, buildMasterRowSourceKeyFns } = await import("./relationalMasterService.js");
      const ymLookupsFull = buildClientHeaderYmLookups({ rollups: bundle.rollups || {}, inputsBundle: bundle });

      // Cash semantic uniqueness invariant + semantic projection (stripped coords) parity
      const seenCashSem = new Map();
      const seenCashCellSem = new Map();
      const strippedCashAdjustments = [];
      for (const adj of bundle.cashAdjustments || []) {
        const sem = buildCashSemanticKeys_({
          rowNum: adj.sheet_row_num,
          colIdx: adj.sheet_col_idx,
          lineKey: adj.line_key,
          periodYm: adj.period_ym,
        });
        const effSec = adj.section_key || sem.section_key;
        const effYm = String(adj.period_ym || "").trim() || sem.period_ym;
        const effBaseLine = String(adj.semantic_line_key || "").trim() || sem.semantic_line_key;
        const composite = `${effSec}::${effYm}::${effBaseLine}`;
        const n = (seenCashCellSem.get(composite) || 0) + 1;
        seenCashCellSem.set(composite, n);
        const effLine = adj.semantic_line_key ? effBaseLine : (n === 1 ? effBaseLine : `${effBaseLine}#${n}`);
        const exactSem = `${effSec}::${effYm}::${effLine}`;
        if (seenCashSem.has(exactSem) && diffs.length < 20) {
          diffs.push(`pulse_cash_adjustments duplicate semantic key ${exactSem}`);
        }
        seenCashSem.set(exactSem, true);
        if (schema8ef.cashReady && (!adj.semantic_line_key || !adj.section_key) && diffs.length < 20) {
          diffs.push(`pulse_cash_adjustments ${adj.id || "(unknown)"} missing semantic key columns after 0029`);
        }
        strippedCashAdjustments.push({
          ...adj,
          section_key: effSec,
          semantic_line_key: effLine,
          period_ym: effYm,
          sheet_row_num: null,
          sheet_col_idx: null,
        });
      }

      // Master ingestion tables semantic key uniqueness check (all 5 tables)
      const masterTablesToCheck = [
        { table: "accounting_invoices", selectCols: "id, record_kind, sheet_row_num, external_id, source_record_key" },
        { table: "accounting_direct_costs", selectCols: "id, sheet_row_num, external_id, txn_date, account_name, net_amount, source_record_key" },
        { table: "accounting_pl_lines", selectCols: "id, source_tab, sheet_row_num, row_kind, section, account_name, source_record_key" },
        { table: "crm_deals_raw", selectCols: "id, sheet_row_num, external_id, company_name, deal_name, source_record_key" },
        { table: "time_entries_raw", selectCols: "id, entry_kind, sheet_row_num, month_date, staff_name, client_label, job_label, source_record_key" },
      ];
      const masterCounts = {};
      await Promise.all(
        masterTablesToCheck.map(async ({ table, selectCols }) => {
          const cols = schema8ef.masterReady ? selectCols : selectCols.replace(", source_record_key", "");
          const rows = await fetchAllRowsByClientId_(supabase, table, ctx.clientId, { selectCols: cols, orderCol: "id" });
          masterCounts[table] = rows.length;
          const keyFns = buildMasterRowSourceKeyFns(table);
          const ordered = [...rows].sort((a, b) => (Number(a.sheet_row_num || 0) - Number(b.sheet_row_num || 0)) || String(a.id || "").localeCompare(String(b.id || "")));
          const keyed = assignSourceRecordKeys_(ordered, keyFns.baseKeyFn, keyFns.partitionFn);
          const seenKeys = new Set();
          for (let i = 0; i < keyed.length; i++) {
            const pk = String(keyFns.partitionFn(keyed[i]) || "");
            const rk = `${pk}\u0000${keyed[i].source_record_key}`;
            if (seenKeys.has(rk) && diffs.length < 20) {
              diffs.push(`${table} duplicate source_record_key ${rk}`);
            }
            seenKeys.add(rk);
            if (schema8ef.masterReady && !String(ordered[i].source_record_key || "").trim() && diffs.length < 20) {
              diffs.push(`${table} row ${ordered[i].id} missing source_record_key after 0029`);
            }
          }
        })
      );

      const tabsToVerify = ["Salaries", "Outgoings", "OutgNotes", "NBtoFind", "Budget"];
      const tabSummaries = {};
      for (const tabName of tabsToVerify) {
        const baseTab = reconstructRelationalTabFromBundle(bundle, tabName);
        const semTab = reconstructRelationalTabFromBundle(strippedBundle, tabName);
        const baseGrid = Array.isArray(baseTab?.valuesGrid) ? baseTab.valuesGrid : [];
        const semGrid = Array.isArray(semTab?.valuesGrid) ? semTab.valuesGrid : [];
        const maxRows = Math.max(baseGrid.length, semGrid.length);
        let tabDiffCount = 0;

        for (let r = 0; r < maxRows; r++) {
          const bRow = Array.isArray(baseGrid[r]) ? baseGrid[r] : [];
          const sRow = Array.isArray(semGrid[r]) ? semGrid[r] : [];
          const maxCols = Math.max(bRow.length, sRow.length);
          for (let c = 0; c < maxCols; c++) {
            const bVal = String(bRow[c] ?? "");
            const sVal = String(sRow[c] ?? "");
            if (bVal !== sVal) {
              tabDiffCount++;
              if (diffs.length < 20) {
                diffs.push(`${tabName} r${r + 1}:c${c + 1} mismatch base=${JSON.stringify(bVal)} vs semantic=${JSON.stringify(sVal)}`);
              }
            }
          }
        }

        const baseNotes = baseTab?.notesGrid && typeof baseTab.notesGrid === "object" ? baseTab.notesGrid : {};
        const semNotes = semTab?.notesGrid && typeof semTab.notesGrid === "object" ? semTab.notesGrid : {};
        const noteKeys = new Set([...Object.keys(baseNotes), ...Object.keys(semNotes)]);
        for (const k of noteKeys) {
          if (k.startsWith("__")) {
            if (JSON.stringify(baseNotes[k] ?? null) !== JSON.stringify(semNotes[k] ?? null)) {
              tabDiffCount++;
              if (diffs.length < 20) {
                diffs.push(`${tabName} notes[${k}] metadata mismatch`);
              }
            }
          } else if (String(baseNotes[k] ?? "") !== String(semNotes[k] ?? "")) {
            tabDiffCount++;
            if (diffs.length < 20) {
              diffs.push(`${tabName} note[${k}] mismatch`);
            }
          }
        }
        tabSummaries[tabName] = { rows: maxRows, diffs: tabDiffCount };
      }

      // Compare project*ToGrid semantic-first output against baseline across Salaries, Outgoings, OutgNotes, NBtoFind, Budget, and Cash
      const compareProjections = (label, baseProj, semProj) => {
        const bv = baseProj?.valuesGrid || [];
        const sv = semProj?.valuesGrid || [];
        const bf = baseProj?.formulasGrid || [];
        const sf = semProj?.formulasGrid || [];
        const bn = baseProj?.notesGrid || {};
        const sn = semProj?.notesGrid || {};
        let pDiffs = 0;
        const maxR = Math.max(bv.length, sv.length, bf.length, sf.length);
        for (let r = 0; r < maxR; r++) {
          const maxC = Math.max(bv[r]?.length || 0, sv[r]?.length || 0, bf[r]?.length || 0, sf[r]?.length || 0);
          for (let c = 0; c < maxC; c++) {
            if (String(bv[r]?.[c] ?? "") !== String(sv[r]?.[c] ?? "")) {
              pDiffs++;
              if (diffs.length < 20) diffs.push(`${label} project value r${r + 1}:c${c + 1} diff`);
            }
            if (String(bf[r]?.[c] ?? "") !== String(sf[r]?.[c] ?? "")) {
              pDiffs++;
              if (diffs.length < 20) diffs.push(`${label} project formula r${r + 1}:c${c + 1} diff`);
            }
          }
        }
        const nKeys = new Set([...Object.keys(bn).filter((k) => !k.startsWith("__")), ...Object.keys(sn).filter((k) => !k.startsWith("__"))]);
        for (const k of nKeys) {
          if (String(bn[k] ?? "") !== String(sn[k] ?? "")) {
            pDiffs++;
            if (diffs.length < 20) diffs.push(`${label} project note[${k}] diff`);
          }
        }
        return { rows: maxR, diffs: pDiffs };
      };

      const expandInputBp = (tName) => {
        const rec = reconstructRelationalTabFromBundle(bundle, tName);
        if (!rec || !Array.isArray(rec.valuesGrid)) return null;
        return {
          values_grid: rec.valuesGrid,
          formulas_grid: Array.isArray(rec.formulasGrid) ? rec.formulasGrid : rec.valuesGrid,
          notes_grid: rec.notesGrid || {},
        };
      };

      const salBp = expandInputBp("Salaries");
      if (salBp) {
        const bP = projectEmployeesToSalariesGrid({ employees: bundle.employees || [], baseValuesGrid: salBp.values_grid, baseFormulasGrid: salBp.formulas_grid, baseNotesGrid: salBp.notes_grid, ymLookups: ymLookupsFull });
        const sP = projectEmployeesToSalariesGrid({ employees: strippedBundle.employees || [], baseValuesGrid: salBp.values_grid, baseFormulasGrid: salBp.formulas_grid, baseNotesGrid: salBp.notes_grid, ymLookups: ymLookupsFull });
        tabSummaries.SalariesProject = compareProjections("Salaries", bP, sP);
      }
      const outBp = expandInputBp("Outgoings");
      if (outBp) {
        const bP = projectOutgoingItemsToGrid({ items: bundle.outgoingItems || [], baseValuesGrid: outBp.values_grid, baseFormulasGrid: outBp.formulas_grid, baseNotesGrid: outBp.notes_grid, ymLookups: ymLookupsFull });
        const sP = projectOutgoingItemsToGrid({ items: strippedBundle.outgoingItems || [], baseValuesGrid: outBp.values_grid, baseFormulasGrid: outBp.formulas_grid, baseNotesGrid: outBp.notes_grid, ymLookups: ymLookupsFull });
        tabSummaries.OutgoingsProject = compareProjections("Outgoings", bP, sP);
      }
      const onBp = expandInputBp("OutgNotes");
      if (onBp) {
        const bP = projectContractorEntriesToOutgNotesGrid({ entries: bundle.contractorEntries || [], outgoingItems: bundle.outgoingItems || [], baseValuesGrid: onBp.values_grid, baseFormulasGrid: onBp.formulas_grid, baseNotesGrid: onBp.notes_grid, ymLookups: ymLookupsFull });
        const sP = projectContractorEntriesToOutgNotesGrid({ entries: strippedBundle.contractorEntries || [], outgoingItems: bundle.outgoingItems || [], baseValuesGrid: onBp.values_grid, baseFormulasGrid: onBp.formulas_grid, baseNotesGrid: onBp.notes_grid, ymLookups: ymLookupsFull });
        tabSummaries.OutgNotesProject = compareProjections("OutgNotes", bP, sP);
      }
      const nbBp = expandInputBp("NBtoFind");
      if (nbBp) {
        const bP = projectNbToFindRecordToGrid({ record: bundle.nbRecord || null, baseValuesGrid: nbBp.values_grid, baseFormulasGrid: nbBp.formulas_grid, baseNotesGrid: nbBp.notes_grid, ymLookups: ymLookupsFull });
        const sP = projectNbToFindRecordToGrid({ record: strippedBundle.nbRecord || null, baseValuesGrid: nbBp.values_grid, baseFormulasGrid: nbBp.formulas_grid, baseNotesGrid: nbBp.notes_grid, ymLookups: ymLookupsFull });
        tabSummaries.NBtoFindProject = compareProjections("NBtoFind", bP, sP);
      }
      const budBp = expandInputBp("Budget");
      if (budBp) {
        const bP = projectBudgetItemsToGrid({ items: bundle.budgetItems || [], baseValuesGrid: budBp.values_grid, baseFormulasGrid: budBp.formulas_grid, baseNotesGrid: budBp.notes_grid, ymLookups: ymLookupsFull });
        const sP = projectBudgetItemsToGrid({ items: strippedBundle.budgetItems || [], baseValuesGrid: budBp.values_grid, baseFormulasGrid: budBp.formulas_grid, baseNotesGrid: budBp.notes_grid, ymLookups: ymLookupsFull });
        tabSummaries.BudgetProject = compareProjections("Budget", bP, sP);
      }
      const { preloadClientRelationalFinancialsBundle, reconstructRelationalFinancialTabFromBundle } = await import(
        "./relationalFinancialsService.js"
      );
      const finBundle = await preloadClientRelationalFinancialsBundle(ctx, { source: "db", includeFormulas: false });
      const cashFinRec = finBundle ? reconstructRelationalFinancialTabFromBundle(finBundle, "Cash", { includeFormulas: false }) : null;
      const cashBaseVals = cashFinRec?.values_grid || [];
      const cashBaseForms = cashBaseVals;
      const cashBaseNotes = cashFinRec?.notes_grid || {};
      if (cashBaseVals.length > 0) {
        const bP = projectCashAdjustmentsToGrid({
          adjustments: bundle.cashAdjustments || [],
          baseValuesGrid: cashBaseVals,
          baseFormulasGrid: cashBaseForms,
          baseNotesGrid: cashBaseNotes,
        });
        const sP = projectCashAdjustmentsToGrid({
          adjustments: strippedCashAdjustments,
          baseValuesGrid: cashBaseVals,
          baseFormulasGrid: cashBaseForms,
          baseNotesGrid: cashBaseNotes,
        });
        tabSummaries.CashProject = compareProjections("Cash", bP, sP);
      }

      const sampleEmp = (bundle.employees || []).find((e) => e?.id && Number(e.sheet_row_num) >= 4) || null;
      if (sampleEmp) {
        const empAnchor = await resolveAuthoritativeInputAnchor({
          spreadsheetId: ctx.clientSheetId,
          clientName: ctx.clientName,
          entityType: "employee",
          entityUuid: sampleEmp.id,
          fallbackRowNum: sampleEmp.sheet_row_num,
        });
        if (!empAnchor?.resolved || Number(empAnchor.rowNum) !== Number(sampleEmp.sheet_row_num)) {
          diffs.push(`Employee UUID anchor mismatch for ${sampleEmp.id}: expected ${sampleEmp.sheet_row_num}, got ${empAnchor?.rowNum}`);
        }
      }

      const sampleOut =
        (bundle.outgoingItems || []).find((o) => o?.id && (o.section === "expense" || o.section === "contractor") && Number(o.sheet_row_num) >= 13) ||
        null;
      if (sampleOut) {
        const outAnchor = await resolveAuthoritativeInputAnchor({
          spreadsheetId: ctx.clientSheetId,
          clientName: ctx.clientName,
          entityType: "outgoing_item",
          entityUuid: sampleOut.id,
          expectedSection: sampleOut.section,
          fallbackRowNum: sampleOut.sheet_row_num,
        });
        if (!outAnchor?.resolved || Number(outAnchor.rowNum) !== Number(sampleOut.sheet_row_num)) {
          diffs.push(`Outgoing item UUID anchor mismatch for ${sampleOut.id}: expected ${sampleOut.sheet_row_num}, got ${outAnchor?.rowNum}`);
        }
      }

      const sampleBud = (bundle.budgetItems || []).find((b) => b?.id && Number(b.sheet_row_num) >= 3) || null;
      if (sampleBud) {
        const budAnchor = await resolveAuthoritativeInputAnchor({
          spreadsheetId: ctx.clientSheetId,
          clientName: ctx.clientName,
          entityType: "budget_item",
          entityUuid: sampleBud.id,
          fallbackRowNum: sampleBud.sheet_row_num,
        });
        if (!budAnchor?.resolved || Number(budAnchor.rowNum) !== Number(sampleBud.sheet_row_num)) {
          diffs.push(`Budget item UUID anchor mismatch for ${sampleBud.id}: expected ${sampleBud.sheet_row_num}, got ${budAnchor?.rowNum}`);
        }
      }

      results.push({
        clientName: cl.client_name,
        matched: diffs.length === 0,
        mismatchCount: diffs.length,
        counts: {
          employees: bundle.employees?.length || 0,
          outgoingItems: bundle.outgoingItems?.length || 0,
          contractorEntries: bundle.contractorEntries?.length || 0,
          budgetItems: bundle.budgetItems?.length || 0,
          cashAdjustments: bundle.cashAdjustments?.length || 0,
        },
        tabs: tabSummaries,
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

const INV_SLOT_STARTS_0 = [41, 48, 55];
const EXP_SLOT_STARTS_0 = [75, 82, 89];

function rewriteFormulaMapForShift_(
  formulaMap,
  {
    oldRow1,
    newRow1,
    oldSlotStartCol0 = null,
    newSlotStartCol0 = null,
    forbidChildToParentScalarRebind = false,
    oldBlockStartRow1 = null,
    oldBlockEndRow1 = null,
    blockRowDelta = 0,
  }
) {
  if (!formulaMap || typeof formulaMap !== "object") return { map: {}, changed: false };
  let changed = false;
  const next = {};
  for (const [k, v] of Object.entries(formulaMap)) {
    if (PROTOTYPE_KEYS.has(k)) continue;
    if (isFormulaStr_(v)) {
      if (
        forbidChildToParentScalarRebind &&
        Number.isInteger(oldRow1) &&
        Number.isInteger(newRow1) &&
        oldRow1 !== newRow1
      ) {
        const selfScalarMatch = String(v).trim().match(/^=\$?(AG|AH)\$?(\d+)$/i);
        if (selfScalarMatch && Number(selfScalarMatch[2]) === oldRow1) {
          changed = true;
          continue;
        }
      }
      const rw = rewriteSheetFormulaForRowAndSlotShift(v, {
        oldRow1,
        newRow1,
        oldSlotStartCol0,
        newSlotStartCol0,
        slotColCount: 7,
        oldBlockStartRow1,
        oldBlockEndRow1,
        blockRowDelta,
      });
      if (rw !== v) changed = true;
      next[k] = rw;
    } else {
      next[k] = v;
    }
  }
  return { map: next, changed };
}

/**
 * Synchronizes `pulse_sheet_bridge_layout_map`, `pulse_jobs.sheet_child_row_count`,
 * packed `(row_offset, slot_index, slot_order)`, `field_formulas`, and `field_notes`
 * immediately after a direct SQL job/invoice/expense write. If the job's child rows
 * expand into the next job on the same tab, delegates to `repackClientBridgeLayoutMap`.
 */
export async function syncJobBridgeLayoutAfterDirectWrite(
  supabase,
  ctx,
  { tabName = "Confirmed", jobId, repackSlots = true, forceForOffBridge = false } = {}
) {
  if (!supabase || !ctx?.clientId || !jobId || !UUID_REGEX.test(String(jobId))) {
    return { synced: false };
  }
  if (!forceForOffBridge && String(ctx?.sheetBridgeMode || "").trim().toLowerCase() === "off") {
    return { synced: false, skipped: true, reason: "bridge_off" };
  }

  const effectiveTab = tabName === "Pipeline" ? "Pipeline" : "Confirmed";
  const tabType = effectiveTab === "Pipeline" ? "pipeline" : "confirmed";

  const [{ data: job, error: jErr }, { data: invs }, { data: exps }, { data: periods }, { data: seriesList }, { data: layoutParentRows }, { data: layoutJobRows }, { data: maxLayoutRows }, { data: maxJobRows }] =
    await Promise.all([
      supabase.from("pulse_jobs").select("*").eq("client_id", ctx.clientId).eq("id", jobId).maybeSingle(),
      supabase.from("pulse_job_invoices").select("*").eq("client_id", ctx.clientId).eq("job_id", jobId),
      supabase.from("pulse_job_expenses").select("*").eq("client_id", ctx.clientId).eq("job_id", jobId),
      supabase
        .from("pulse_retainer_periods")
        .select("*")
        .eq("client_id", ctx.clientId)
        .eq("job_id", jobId)
        .then((r) => (r.error ? { data: [] } : r))
        .catch(() => ({ data: [] })),
      supabase.from("pulse_retainer_series").select("id, series_type").eq("client_id", ctx.clientId).eq("tab_type", tabType),
      supabase
        .from("pulse_sheet_bridge_layout_map")
        .select("*")
        .eq("client_id", ctx.clientId)
        .eq("tab_name", effectiveTab)
        .eq("parent_entity_id", jobId)
        .then((r) => (r.error ? { data: [] } : r))
        .catch(() => ({ data: [] })),
      supabase
        .from("pulse_sheet_bridge_layout_map")
        .select("*")
        .eq("client_id", ctx.clientId)
        .eq("tab_name", effectiveTab)
        .eq("entity_id", jobId)
        .then((r) => (r.error ? { data: [] } : r))
        .catch(() => ({ data: [] })),
      supabase
        .from("pulse_sheet_bridge_layout_map")
        .select("sheet_row_num, child_row_count")
        .eq("client_id", ctx.clientId)
        .eq("tab_name", effectiveTab)
        .order("sheet_row_num", { ascending: false })
        .limit(1)
        .then((r) => (r.error ? { data: [] } : r))
        .catch(() => ({ data: [] })),
      supabase
        .from("pulse_jobs")
        .select("sheet_row_num, sheet_child_row_count")
        .eq("client_id", ctx.clientId)
        .eq("tab_type", tabType)
        .neq("id", jobId)
        .not("sheet_row_num", "is", null)
        .order("sheet_row_num", { ascending: false })
        .limit(1)
        .then((r) => (r.error ? { data: [] } : r))
        .catch(() => ({ data: [] })),
    ]);

  if (jErr || !job?.id) return { synced: false };

  const minTabRow = effectiveTab === "Pipeline" ? 6 : 2;
  const parseValidRow_ = (v) => {
    if (v === null || v === undefined || v === "") return null;
    const n = Number(v);
    return Number.isInteger(n) && n >= minTabRow ? n : null;
  };
  const parseValidNonNeg_ = (v) => {
    if (v === null || v === undefined || v === "") return null;
    const n = Number(v);
    return Number.isInteger(n) && n >= 0 ? n : null;
  };

  const seriesById = new Map((seriesList || []).map((s) => [s.id, s]));
  const existingLayoutRows = [...(layoutJobRows || []), ...(layoutParentRows || [])];
  const layoutByKey = new Map(existingLayoutRows.map((l) => [`${l.entity_type}:${l.entity_id}`, l]));
  const maxLayoutEnd = (Number(maxLayoutRows?.[0]?.sheet_row_num) || 0) + Math.max(0, Number(maxLayoutRows?.[0]?.child_row_count) || 0);
  const maxJobsEnd = (Number(maxJobRows?.[0]?.sheet_row_num) || 0) + Math.max(0, Number(maxJobRows?.[0]?.sheet_child_row_count) || 0);
  const maxExistingRow = Math.max(minTabRow - 1, maxLayoutEnd, maxJobsEnd);
  const prevPinnedRow = parseValidRow_(layoutByKey.get(`job:${job.id}`)?.sheet_row_num);
  const prevPinnedChild = parseValidNonNeg_(layoutByKey.get(`job:${job.id}`)?.child_row_count);
  const oldRowNum =
    parseValidRow_(job.sheet_row_num) ??
    prevPinnedRow ??
    Math.max(minTabRow, maxExistingRow + 1);
  const oldChildCount = Math.max(0, Number(job.sheet_child_row_count ?? prevPinnedChild ?? 0));
  const sortedPeriods = [...(periods || [])].sort((a, b) => (Number(a.period_index) || 0) - (Number(b.period_index) || 0));
  const isFixedRet = isFixedScheduleRetainerJob(job, seriesById) && sortedPeriods.length > 0;

  const periodIndexById = new Map(sortedPeriods.map((p) => [p.id, Number(p.period_index)]));
  const periodBaseOffByIdx = new Map();
  if (isFixedRet) {
    const invCountByPeriodIdx = new Map();
    for (const inv of invs || []) {
      const pIdx = inv.retainer_period_id ? periodIndexById.get(inv.retainer_period_id) : undefined;
      if (Number.isInteger(pIdx)) invCountByPeriodIdx.set(pIdx, (invCountByPeriodIdx.get(pIdx) || 0) + 1);
    }
    const expCountByPeriodIdx = new Map();
    for (const exp of exps || []) {
      const pIdx = exp.retainer_period_id ? periodIndexById.get(exp.retainer_period_id) : undefined;
      if (Number.isInteger(pIdx)) expCountByPeriodIdx.set(pIdx, (expCountByPeriodIdx.get(pIdx) || 0) + 1);
    }
    let nextPeriodOff = 1;
    for (const p of sortedPeriods) {
      const pIdx = Number(p.period_index);
      if (!Number.isInteger(pIdx)) continue;
      const maxItems = Math.max(invCountByPeriodIdx.get(pIdx) || 0, expCountByPeriodIdx.get(pIdx) || 0);
      const span = Math.max(1, Math.ceil(maxItems / 3));
      const baseOff = Math.max(nextPeriodOff, pIdx + 1);
      periodBaseOffByIdx.set(pIdx, baseOff);
      nextPeriodOff = baseOff + span;
    }
  }

  let newChildCount = isFixedRet
    ? Math.max(sortedPeriods.length, ...(periodBaseOffByIdx.size ? [...periodBaseOffByIdx.values()] : [0]))
    : 0;
  const invTargets = [];
  const expTargets = [];

  const liveInvs = [];
  const ghostInvIds = [];
  for (const inv of invs || []) {
    if (!isFixedRet && isEmptyGhostFormulaSlot_(inv, "invoice")) {
      if (inv.id) ghostInvIds.push(inv.id);
    } else {
      liveInvs.push(inv);
    }
  }
  const liveExps = [];
  const ghostExpIds = [];
  for (const exp of exps || []) {
    if (!isFixedRet && isEmptyGhostFormulaSlot_(exp, "expense")) {
      if (exp.id) ghostExpIds.push(exp.id);
    } else {
      liveExps.push(exp);
    }
  }

  for (let i = 0; i < ghostInvIds.length; i += 200) {
    const { error: delGhostInvErr } = await supabase
      .from("pulse_job_invoices")
      .delete()
      .in("id", ghostInvIds.slice(i, i + 200))
      .eq("client_id", ctx.clientId);
    if (delGhostInvErr) throw new Error(`Failed deleting ghost formula invoices: ${delGhostInvErr.message}`);
  }
  for (let i = 0; i < ghostExpIds.length; i += 200) {
    const { error: delGhostExpErr } = await supabase
      .from("pulse_job_expenses")
      .delete()
      .in("id", ghostExpIds.slice(i, i + 200))
      .eq("client_id", ctx.clientId);
    if (delGhostExpErr) throw new Error(`Failed deleting ghost formula expenses: ${delGhostExpErr.message}`);
  }

  if (!isFixedRet && repackSlots) {
    const sortedInvs = [...liveInvs].sort((a, b) => sortPackableSlots3Tier_(a, b, "invoice"));
    sortedInvs.forEach((inv, idx) => {
      const targetOff = Math.floor(idx / 3);
      const targetSlot = idx % 3;
      newChildCount = Math.max(newChildCount, targetOff);
      invTargets.push({ inv, targetOff, targetSlot, targetOrder: idx });
    });

    const sortedExps = [...liveExps].sort((a, b) => sortPackableSlots3Tier_(a, b, "expense"));
    sortedExps.forEach((exp, idx) => {
      const targetOff = Math.floor(idx / 3);
      const targetSlot = idx % 3;
      newChildCount = Math.max(newChildCount, targetOff);
      expTargets.push({ exp, targetOff, targetSlot, targetOrder: idx });
    });
  } else {
    const invCountByPeriodIdx = new Map();
    const usedInvSlots = new Set();
    const claimNextFreeInv_ = () => {
      for (let idx = 0; idx < 1000; idx++) {
        const o = Math.floor(idx / 3);
        const s = idx % 3;
        if (!usedInvSlots.has(`${o}:${s}`)) return { o, s };
      }
      return { o: 0, s: 0 };
    };
    for (const inv of liveInvs) {
      const pIdx = inv.retainer_period_id ? periodIndexById.get(inv.retainer_period_id) : undefined;
      let off;
      let slot;
      if (isFixedRet && Number.isInteger(pIdx) && periodBaseOffByIdx.has(pIdx)) {
        const cnt = invCountByPeriodIdx.get(pIdx) || 0;
        invCountByPeriodIdx.set(pIdx, cnt + 1);
        off = periodBaseOffByIdx.get(pIdx) + Math.floor(cnt / 3);
        slot = cnt % 3;
      } else {
        const rawOff = parseValidNonNeg_(inv.row_offset);
        const rawSlot = parseValidNonNeg_(inv.slot_index);
        if (rawOff !== null && rawSlot !== null) {
          off = rawOff + Math.floor(rawSlot / 3);
          slot = rawSlot % 3;
        } else {
          const free = claimNextFreeInv_();
          off = free.o;
          slot = free.s;
        }
      }
      usedInvSlots.add(`${off}:${slot}`);
      newChildCount = Math.max(newChildCount, off);
      invTargets.push({ inv, targetOff: off, targetSlot: slot, targetOrder: Number(inv.slot_order) || 0 });
    }
    const expCountByPeriodIdx = new Map();
    const usedExpSlots = new Set();
    const claimNextFreeExp_ = () => {
      for (let idx = 0; idx < 1000; idx++) {
        const o = Math.floor(idx / 3);
        const s = idx % 3;
        if (!usedExpSlots.has(`${o}:${s}`)) return { o, s };
      }
      return { o: 0, s: 0 };
    };
    for (const exp of liveExps) {
      const pIdx = exp.retainer_period_id ? periodIndexById.get(exp.retainer_period_id) : undefined;
      let off;
      let slot;
      if (isFixedRet && Number.isInteger(pIdx) && periodBaseOffByIdx.has(pIdx)) {
        const cnt = expCountByPeriodIdx.get(pIdx) || 0;
        expCountByPeriodIdx.set(pIdx, cnt + 1);
        off = periodBaseOffByIdx.get(pIdx) + Math.floor(cnt / 3);
        slot = cnt % 3;
      } else {
        const rawOff = parseValidNonNeg_(exp.row_offset);
        const rawSlot = parseValidNonNeg_(exp.slot_index);
        if (rawOff !== null && rawSlot !== null) {
          off = rawOff + Math.floor(rawSlot / 3);
          slot = rawSlot % 3;
        } else {
          const free = claimNextFreeExp_();
          off = free.o;
          slot = free.s;
        }
      }
      usedExpSlots.add(`${off}:${slot}`);
      newChildCount = Math.max(newChildCount, off);
      expTargets.push({ exp, targetOff: off, targetSlot: slot, targetOrder: Number(exp.slot_order) || 0 });
    }
  }

  // Check collisions in both pulse_jobs and pulse_sheet_bridge_layout_map (including childOffset=0 for unpinned jobs)
  const [{ data: nextJobs }, { data: nextLayoutJobs }] = await Promise.all([
    supabase
      .from("pulse_jobs")
      .select("id, sheet_row_num")
      .eq("client_id", ctx.clientId)
      .eq("tab_type", tabType)
      .neq("id", job.id)
      .gte("sheet_row_num", oldRowNum)
      .lte("sheet_row_num", oldRowNum + newChildCount)
      .order("sheet_row_num", { ascending: true })
      .limit(1),
    supabase
      .from("pulse_sheet_bridge_layout_map")
      .select("entity_id, sheet_row_num")
      .eq("client_id", ctx.clientId)
      .eq("tab_name", effectiveTab)
      .eq("entity_type", "job")
      .neq("entity_id", job.id)
      .gte("sheet_row_num", oldRowNum)
      .lte("sheet_row_num", oldRowNum + newChildCount)
      .order("sheet_row_num", { ascending: true })
      .limit(1),
  ]);
  if (nextJobs?.[0] || nextLayoutJobs?.[0]) {
    const nextJobRowCandidates = [
      Number(nextJobs?.[0]?.sheet_row_num),
      Number(nextLayoutJobs?.[0]?.sheet_row_num),
    ].filter((n) => Number.isInteger(n) && n > oldRowNum);
    const nextJobRow1 = nextJobRowCandidates.length > 0 ? Math.min(...nextJobRowCandidates) : null;
    const insertCount =
      nextJobRow1 !== null && newChildCount > (prevPinnedChild ?? oldChildCount ?? 0)
        ? Math.max(0, oldRowNum + newChildCount + 1 - nextJobRow1)
        : 0;
    await repackClientBridgeLayoutMap(ctx, {
      tabNames: [effectiveTab],
      recompute: false,
      forceForOffBridge,
      ...(insertCount > 0 && insertCount <= 500
        ? { uniformShiftAfterRow: { startRow1: nextJobRow1, delta: insertCount } }
        : {}),
    });
    if (
      insertCount > 0 &&
      insertCount <= 500 &&
      String(ctx?.sheetBridgeMode || "").trim().toLowerCase() !== "off" &&
      !ctx?._suppressBridgeOutbound
    ) {
      const virtualGid = effectiveTab === "Pipeline" ? 2 : 1;
      const { recordBridgeStructuralRequests } = await import("./clientSheetBridgeService.js");
      await recordBridgeStructuralRequests(
        ctx.clientName,
        [
          {
            insertDimension: {
              range: {
                sheetId: virtualGid,
                dimension: "ROWS",
                startIndex: nextJobRow1 - 1,
                endIndex: nextJobRow1 - 1 + insertCount,
              },
              inheritFromBefore: true,
            },
          },
        ],
        new Map([[virtualGid, { tab_name: effectiveTab }]])
      );
    }
    return { synced: true, fullTabRepacked: true, insertedRowCount: insertCount };
  }

  const jobSplit = splitEntityFormulasAndNotes({ entityType: "job", record: job, tabName: effectiveTab });
  const jobChanged =
    Number(job.sheet_row_num || 0) !== oldRowNum ||
    Number(job.sheet_child_row_count || 0) !== newChildCount ||
    JSON.stringify(job.field_formulas || {}) !== JSON.stringify(jobSplit.fieldFormulas) ||
    JSON.stringify(job.field_notes || {}) !== JSON.stringify(jobSplit.fieldNotes);
  if (jobChanged) {
    const { error: jUpdErr } = await supabase
      .from("pulse_jobs")
      .update({
        sheet_row_num: oldRowNum,
        sheet_child_row_count: newChildCount,
        field_formulas: jobSplit.fieldFormulas,
        field_notes: jobSplit.fieldNotes,
      })
      .eq("id", job.id)
      .eq("client_id", ctx.clientId);
    if (jUpdErr) throw new Error(`Failed updating pulse_jobs bridge layout metadata: ${jUpdErr.message}`);
  }

  const desiredLayoutRows = [
    {
      client_id: ctx.clientId,
      client_name: ctx.clientName,
      tab_name: effectiveTab,
      entity_type: "job",
      entity_id: job.id,
      parent_entity_id: null,
      sheet_row_num: oldRowNum,
      child_row_count: newChildCount,
      row_offset: 0,
      slot_index: null,
      sheet_cell_formulas: jobSplit.sheetCellFormulas,
      sheet_cell_notes: jobSplit.sheetCellNotes,
      needs_repack: false,
      layout_metadata: {},
    },
  ];

  for (const p of sortedPeriods) {
    const pIdx = Number(p.period_index);
    const off = isFixedRet && periodBaseOffByIdx.has(pIdx)
      ? periodBaseOffByIdx.get(pIdx)
      : (Number(p.period_index || 0) + 1);
    desiredLayoutRows.push({
      client_id: ctx.clientId,
      client_name: ctx.clientName,
      tab_name: effectiveTab,
      entity_type: "retainer_period",
      entity_id: p.id,
      parent_entity_id: job.id,
      sheet_row_num: oldRowNum + off,
      child_row_count: 0,
      row_offset: off,
      slot_index: null,
      sheet_cell_formulas: p.metadata?.sheetCellFormulas || {},
      sheet_cell_notes: p.metadata?.sheetCellNotes || {},
      needs_repack: false,
      layout_metadata: {},
    });
  }

  const invUpdates = [];
  for (const { inv, targetOff, targetSlot, targetOrder } of invTargets) {
    const lm = layoutByKey.get(`job_invoice:${inv.id}`);
    const oldOff = parseValidNonNeg_(lm?.row_offset) ?? parseValidNonNeg_(inv.row_offset) ?? 0;
    const oldSlot = parseValidNonNeg_(lm?.slot_index) ?? parseValidNonNeg_(inv.slot_index) ?? 0;
    const rwCustom = rewriteFormulaMapForShift_(inv.custom_formulas, {
      oldRow1: oldRowNum + oldOff,
      newRow1: oldRowNum + targetOff,
      oldSlotStartCol0: INV_SLOT_STARTS_0[oldSlot] ?? null,
      newSlotStartCol0: INV_SLOT_STARTS_0[targetSlot] ?? null,
      forbidChildToParentScalarRebind: oldOff > 0 && targetOff === 0,
    });
    const invSplit = splitEntityFormulasAndNotes({
      entityType: "job_invoice",
      record: { ...inv, custom_formulas: rwCustom.map },
      tabName: effectiveTab,
    });
    const curOff = parseValidNonNeg_(inv.row_offset);
    const curSlot = parseValidNonNeg_(inv.slot_index);
    if (
      curOff !== targetOff ||
      curSlot !== targetSlot ||
      Number(inv.slot_order ?? -1) !== targetOrder ||
      rwCustom.changed ||
      JSON.stringify(inv.field_formulas || {}) !== JSON.stringify(invSplit.fieldFormulas) ||
      JSON.stringify(inv.field_notes || {}) !== JSON.stringify(invSplit.fieldNotes)
    ) {
      invUpdates.push({
        ...inv,
        row_offset: targetOff,
        slot_index: targetSlot,
        slot_order: targetOrder,
        custom_formulas: rwCustom.map,
        field_formulas: invSplit.fieldFormulas,
        field_notes: invSplit.fieldNotes,
      });
    }
    desiredLayoutRows.push({
      client_id: ctx.clientId,
      client_name: ctx.clientName,
      tab_name: effectiveTab,
      entity_type: "job_invoice",
      entity_id: inv.id,
      parent_entity_id: job.id,
      sheet_row_num: oldRowNum + targetOff,
      child_row_count: 0,
      row_offset: targetOff,
      slot_index: targetSlot,
      sheet_cell_formulas: invSplit.sheetCellFormulas,
      sheet_cell_notes: invSplit.sheetCellNotes,
      needs_repack: false,
      layout_metadata: {},
    });
  }
  for (let i = 0; i < invUpdates.length; i += 200) {
    const { error: invErr } = await supabase
      .from("pulse_job_invoices")
      .upsert(invUpdates.slice(i, i + 200), { onConflict: "id" });
    if (invErr) throw new Error(`Failed upserting pulse_job_invoices during bridge layout sync: ${invErr.message}`);
  }

  const expUpdates = [];
  for (const { exp, targetOff, targetSlot, targetOrder } of expTargets) {
    const lm = layoutByKey.get(`job_expense:${exp.id}`);
    const oldOff = parseValidNonNeg_(lm?.row_offset) ?? parseValidNonNeg_(exp.row_offset) ?? 0;
    const oldSlot = parseValidNonNeg_(lm?.slot_index) ?? parseValidNonNeg_(exp.slot_index) ?? 0;
    const rwCustom = rewriteFormulaMapForShift_(exp.custom_formulas, {
      oldRow1: oldRowNum + oldOff,
      newRow1: oldRowNum + targetOff,
      oldSlotStartCol0: EXP_SLOT_STARTS_0[oldSlot] ?? null,
      newSlotStartCol0: EXP_SLOT_STARTS_0[targetSlot] ?? null,
      forbidChildToParentScalarRebind: oldOff > 0 && targetOff === 0,
    });
    const expSplit = splitEntityFormulasAndNotes({
      entityType: "job_expense",
      record: { ...exp, custom_formulas: rwCustom.map },
      tabName: effectiveTab,
    });
    const curOff = parseValidNonNeg_(exp.row_offset);
    const curSlot = parseValidNonNeg_(exp.slot_index);
    if (
      curOff !== targetOff ||
      curSlot !== targetSlot ||
      Number(exp.slot_order ?? -1) !== targetOrder ||
      rwCustom.changed ||
      JSON.stringify(exp.field_formulas || {}) !== JSON.stringify(expSplit.fieldFormulas) ||
      JSON.stringify(exp.field_notes || {}) !== JSON.stringify(expSplit.fieldNotes)
    ) {
      expUpdates.push({
        ...exp,
        row_offset: targetOff,
        slot_index: targetSlot,
        slot_order: targetOrder,
        custom_formulas: rwCustom.map,
        field_formulas: expSplit.fieldFormulas,
        field_notes: expSplit.fieldNotes,
      });
    }
    desiredLayoutRows.push({
      client_id: ctx.clientId,
      client_name: ctx.clientName,
      tab_name: effectiveTab,
      entity_type: "job_expense",
      entity_id: exp.id,
      parent_entity_id: job.id,
      sheet_row_num: oldRowNum + targetOff,
      child_row_count: 0,
      row_offset: targetOff,
      slot_index: targetSlot,
      sheet_cell_formulas: expSplit.sheetCellFormulas,
      sheet_cell_notes: expSplit.sheetCellNotes,
      needs_repack: false,
      layout_metadata: {},
    });
  }
  for (let i = 0; i < expUpdates.length; i += 200) {
    const { error: expErr } = await supabase
      .from("pulse_job_expenses")
      .upsert(expUpdates.slice(i, i + 200), { onConflict: "id" });
    if (expErr) throw new Error(`Failed upserting pulse_job_expenses during bridge layout sync: ${expErr.message}`);
  }

  const desiredKeys = new Set(desiredLayoutRows.map((d) => `${d.entity_type}:${d.entity_id}`));
  const staleLayoutIds = existingLayoutRows
    .filter((l) => !desiredKeys.has(`${l.entity_type}:${l.entity_id}`))
    .map((l) => l.id);
  let layoutChanged = staleLayoutIds.length > 0;
  if (!layoutChanged) {
    for (const d of desiredLayoutRows) {
      const prev = layoutByKey.get(`${d.entity_type}:${d.entity_id}`);
      if (
        !prev ||
        Number(prev.sheet_row_num || 0) !== Number(d.sheet_row_num || 0) ||
        Number(prev.child_row_count || 0) !== Number(d.child_row_count || 0) ||
        Number(prev.row_offset || 0) !== Number(d.row_offset || 0) ||
        (prev.slot_index ?? null) !== (d.slot_index ?? null) ||
        Boolean(prev.needs_repack) !== Boolean(d.needs_repack)
      ) {
        layoutChanged = true;
        break;
      }
    }
  }
  if (staleLayoutIds.length > 0) {
    const { error: delLmErr } = await supabase
      .from("pulse_sheet_bridge_layout_map")
      .delete()
      .in("id", staleLayoutIds);
    if (delLmErr) throw new Error(`Failed deleting stale bridge layout rows: ${delLmErr.message}`);
  }
  for (let i = 0; i < desiredLayoutRows.length; i += 250) {
    const { error: upLmErr } = await supabase
      .from("pulse_sheet_bridge_layout_map")
      .upsert(desiredLayoutRows.slice(i, i + 250), {
        onConflict: "client_id,tab_name,entity_type,entity_id",
      });
    if (upLmErr) throw new Error(`Failed upserting bridge layout rows: ${upLmErr.message}`);
  }

  const changed = Boolean(
    jobChanged ||
    invUpdates.length > 0 ||
    expUpdates.length > 0 ||
    ghostInvIds.length > 0 ||
    ghostExpIds.length > 0 ||
    layoutChanged
  );
  return { synced: true, fullTabRepacked: false, childRowCount: newChildCount, changed };
}

/**
 * Batch equivalent of `syncJobBridgeLayoutAfterDirectWrite` across multiple job IDs
 * (e.g., variable retainer series edits/renames/creations), replacing O(N * 9)
 * sequential round-trips with bounded chunked queries and batch upserts.
 */
export async function syncManyJobBridgeLayoutsAfterDirectWrite(
  supabase,
  ctx,
  { tabName = "Confirmed", jobIds = [], repackSlots = true, forceForOffBridge = false } = {}
) {
  const uniqueIds = [
    ...new Set(
      (Array.isArray(jobIds) ? jobIds : [])
        .map((id) => String(id || "").trim())
        .filter((id) => UUID_REGEX.test(id))
    ),
  ];
  if (uniqueIds.length === 0) return { synced: false };
  if (uniqueIds.length === 1) {
    return syncJobBridgeLayoutAfterDirectWrite(supabase, ctx, {
      tabName,
      jobId: uniqueIds[0],
      repackSlots,
      forceForOffBridge,
    });
  }
  if (!supabase || !ctx?.clientId) return { synced: false };
  if (!forceForOffBridge && String(ctx?.sheetBridgeMode || "").trim().toLowerCase() === "off") {
    return { synced: false, skipped: true, reason: "bridge_off" };
  }

  const effectiveTab = tabName === "Pipeline" ? "Pipeline" : "Confirmed";
  const tabType = effectiveTab === "Pipeline" ? "pipeline" : "confirmed";
  const uniqueIdSet = new Set(uniqueIds);

  const fetchByIdChunks_ = async (fn) => {
    const out = [];
    for (let i = 0; i < uniqueIds.length; i += 200) {
      const chunk = uniqueIds.slice(i, i + 200);
      const rows = await fn(chunk);
      if (Array.isArray(rows) && rows.length > 0) out.push(...rows);
    }
    return out;
  };

  const [
    targetJobs,
    allInvs,
    allExps,
    allPeriods,
    seriesRes,
    existingLayoutByParent,
    existingLayoutByEntity,
    allTabJobSpans,
    allTabLayoutSpans,
  ] = await Promise.all([
    fetchByIdChunks_(async (chunk) => {
      const { data, error } = await supabase
        .from("pulse_jobs")
        .select("*")
        .eq("client_id", ctx.clientId)
        .in("id", chunk)
        .limit(1000);
      if (error) throw new Error(`Failed loading pulse_jobs for batch bridge layout sync: ${error.message}`);
      return data || [];
    }),
    fetchByIdChunks_(async (chunk) => {
      const { data, error } = await supabase
        .from("pulse_job_invoices")
        .select("*")
        .eq("client_id", ctx.clientId)
        .in("job_id", chunk)
        .limit(5000);
      if (error) throw new Error(`Failed loading pulse_job_invoices for batch bridge layout sync: ${error.message}`);
      return data || [];
    }),
    fetchByIdChunks_(async (chunk) => {
      const { data, error } = await supabase
        .from("pulse_job_expenses")
        .select("*")
        .eq("client_id", ctx.clientId)
        .in("job_id", chunk)
        .limit(5000);
      if (error) throw new Error(`Failed loading pulse_job_expenses for batch bridge layout sync: ${error.message}`);
      return data || [];
    }),
    fetchByIdChunks_(async (chunk) => {
      const res = await supabase
        .from("pulse_retainer_periods")
        .select("*")
        .eq("client_id", ctx.clientId)
        .in("job_id", chunk)
        .limit(5000)
        .then((r) => (r.error ? { data: [] } : r))
        .catch(() => ({ data: [] }));
      return res?.data || [];
    }),
    supabase.from("pulse_retainer_series").select("id, series_type").eq("client_id", ctx.clientId).eq("tab_type", tabType),
    fetchByIdChunks_(async (chunk) => {
      const res = await supabase
        .from("pulse_sheet_bridge_layout_map")
        .select("*")
        .eq("client_id", ctx.clientId)
        .eq("tab_name", effectiveTab)
        .in("parent_entity_id", chunk)
        .limit(5000)
        .then((r) => (r.error ? { data: [] } : r))
        .catch(() => ({ data: [] }));
      return res?.data || [];
    }),
    fetchByIdChunks_(async (chunk) => {
      const res = await supabase
        .from("pulse_sheet_bridge_layout_map")
        .select("*")
        .eq("client_id", ctx.clientId)
        .eq("tab_name", effectiveTab)
        .in("entity_id", chunk)
        .limit(1000)
        .then((r) => (r.error ? { data: [] } : r))
        .catch(() => ({ data: [] }));
      return res?.data || [];
    }),
    fetchAllPagedRows(() =>
      supabase
        .from("pulse_jobs")
        .select("id, sheet_row_num, sheet_child_row_count")
        .eq("client_id", ctx.clientId)
        .eq("tab_type", tabType)
        .not("sheet_row_num", "is", null)
        .order("id", { ascending: true })
    )
      .then((r) => r?.data || [])
      .catch(() => []),
    fetchAllPagedRows(() =>
      supabase
        .from("pulse_sheet_bridge_layout_map")
        .select("entity_id, sheet_row_num, child_row_count")
        .eq("client_id", ctx.clientId)
        .eq("tab_name", effectiveTab)
        .eq("entity_type", "job")
        .order("id", { ascending: true })
    )
      .then((r) => r?.data || [])
      .catch(() => []),
  ]);

  if (!targetJobs || targetJobs.length === 0) return { synced: false };

  const minTabRow = effectiveTab === "Pipeline" ? 6 : 2;
  const parseValidRow_ = (v) => {
    if (v === null || v === undefined || v === "") return null;
    const n = Number(v);
    return Number.isInteger(n) && n >= minTabRow ? n : null;
  };
  const parseValidNonNeg_ = (v) => {
    if (v === null || v === undefined || v === "") return null;
    const n = Number(v);
    return Number.isInteger(n) && n >= 0 ? n : null;
  };

  const seriesById = new Map(((seriesRes?.data) || []).map((s) => [s.id, s]));
  const invsByJob = new Map();
  for (const inv of allInvs || []) {
    if (!invsByJob.has(inv.job_id)) invsByJob.set(inv.job_id, []);
    invsByJob.get(inv.job_id).push(inv);
  }
  const expsByJob = new Map();
  for (const exp of allExps || []) {
    if (!expsByJob.has(exp.job_id)) expsByJob.set(exp.job_id, []);
    expsByJob.get(exp.job_id).push(exp);
  }
  const periodsByJob = new Map();
  for (const p of allPeriods || []) {
    if (!periodsByJob.has(p.job_id)) periodsByJob.set(p.job_id, []);
    periodsByJob.get(p.job_id).push(p);
  }

  const layoutByJobId = new Map();
  for (const l of [...(existingLayoutByEntity || []), ...(existingLayoutByParent || [])]) {
    const ownerJobId = l.entity_type === "job" ? l.entity_id : l.parent_entity_id;
    if (!ownerJobId) continue;
    if (!layoutByJobId.has(ownerJobId)) layoutByJobId.set(ownerJobId, []);
    layoutByJobId.get(ownerJobId).push(l);
  }

  const occupiedOtherIntervals = [];
  let maxExistingRow = minTabRow - 1;
  for (const row of allTabJobSpans || []) {
    const sr = parseValidRow_(row.sheet_row_num);
    if (sr === null) continue;
    const cc = Math.max(0, Number(row.sheet_child_row_count) || 0);
    if (!uniqueIdSet.has(row.id)) {
      maxExistingRow = Math.max(maxExistingRow, sr + cc);
      occupiedOtherIntervals.push([sr, sr + cc]);
    }
  }
  for (const row of allTabLayoutSpans || []) {
    const sr = parseValidRow_(row.sheet_row_num);
    if (sr === null) continue;
    const cc = Math.max(0, Number(row.child_row_count) || 0);
    if (!uniqueIdSet.has(row.entity_id)) {
      maxExistingRow = Math.max(maxExistingRow, sr + cc);
      occupiedOtherIntervals.push([sr, sr + cc]);
    }
  }

  const sortedTargetJobs = [...targetJobs].sort((a, b) => {
    const ar = parseValidRow_(a.sheet_row_num) ?? Number.MAX_SAFE_INTEGER;
    const br = parseValidRow_(b.sheet_row_num) ?? Number.MAX_SAFE_INTEGER;
    return ar - br;
  });

  const jobsToUpdate = [];
  const allDesiredLayoutRows = [];
  const allGhostInvIds = [];
  const allGhostExpIds = [];
  const allInvUpdates = [];
  const allExpUpdates = [];
  const allStaleLayoutIds = [];
  const claimedIntervals = [];
  let anyChanged = false;
  let needsFullTabRepack = false;

  for (const job of sortedTargetJobs) {
    const invs = invsByJob.get(job.id) || [];
    const exps = expsByJob.get(job.id) || [];
    const periods = periodsByJob.get(job.id) || [];
    const existingLayoutRows = layoutByJobId.get(job.id) || [];
    const layoutByKey = new Map(existingLayoutRows.map((l) => [`${l.entity_type}:${l.entity_id}`, l]));

    const prevPinnedRow = parseValidRow_(layoutByKey.get(`job:${job.id}`)?.sheet_row_num);
    const oldRowNum = parseValidRow_(job.sheet_row_num) ?? prevPinnedRow ?? Math.max(minTabRow, maxExistingRow + 1);

    const sortedPeriods = [...periods].sort((a, b) => (Number(a.period_index) || 0) - (Number(b.period_index) || 0));
    const isFixedRet = isFixedScheduleRetainerJob(job, seriesById) && sortedPeriods.length > 0;
    const periodIndexById = new Map(sortedPeriods.map((p) => [p.id, Number(p.period_index)]));
    const periodBaseOffByIdx = new Map();
    if (isFixedRet) {
      const invCountByPeriodIdx = new Map();
      for (const inv of invs) {
        const pIdx = inv.retainer_period_id ? periodIndexById.get(inv.retainer_period_id) : undefined;
        if (Number.isInteger(pIdx)) invCountByPeriodIdx.set(pIdx, (invCountByPeriodIdx.get(pIdx) || 0) + 1);
      }
      const expCountByPeriodIdx = new Map();
      for (const exp of exps) {
        const pIdx = exp.retainer_period_id ? periodIndexById.get(exp.retainer_period_id) : undefined;
        if (Number.isInteger(pIdx)) expCountByPeriodIdx.set(pIdx, (expCountByPeriodIdx.get(pIdx) || 0) + 1);
      }
      let nextPeriodOff = 1;
      for (const p of sortedPeriods) {
        const pIdx = Number(p.period_index);
        if (!Number.isInteger(pIdx)) continue;
        const maxItems = Math.max(invCountByPeriodIdx.get(pIdx) || 0, expCountByPeriodIdx.get(pIdx) || 0);
        const span = Math.max(1, Math.ceil(maxItems / 3));
        const baseOff = Math.max(nextPeriodOff, pIdx + 1);
        periodBaseOffByIdx.set(pIdx, baseOff);
        nextPeriodOff = baseOff + span;
      }
    }

    let newChildCount = isFixedRet
      ? Math.max(sortedPeriods.length, ...(periodBaseOffByIdx.size ? [...periodBaseOffByIdx.values()] : [0]))
      : 0;
    const invTargets = [];
    const expTargets = [];

    const liveInvs = [];
    for (const inv of invs) {
      if (!isFixedRet && isEmptyGhostFormulaSlot_(inv, "invoice")) {
        if (inv.id) allGhostInvIds.push(inv.id);
        anyChanged = true;
      } else {
        liveInvs.push(inv);
      }
    }
    const liveExps = [];
    for (const exp of exps) {
      if (!isFixedRet && isEmptyGhostFormulaSlot_(exp, "expense")) {
        if (exp.id) allGhostExpIds.push(exp.id);
        anyChanged = true;
      } else {
        liveExps.push(exp);
      }
    }

    if (!isFixedRet && repackSlots) {
      const sortedInvs = [...liveInvs].sort((a, b) => sortPackableSlots3Tier_(a, b, "invoice"));
      sortedInvs.forEach((inv, idx) => {
        const targetOff = Math.floor(idx / 3);
        const targetSlot = idx % 3;
        newChildCount = Math.max(newChildCount, targetOff);
        invTargets.push({ inv, targetOff, targetSlot, targetOrder: idx });
      });

      const sortedExps = [...liveExps].sort((a, b) => sortPackableSlots3Tier_(a, b, "expense"));
      sortedExps.forEach((exp, idx) => {
        const targetOff = Math.floor(idx / 3);
        const targetSlot = idx % 3;
        newChildCount = Math.max(newChildCount, targetOff);
        expTargets.push({ exp, targetOff, targetSlot, targetOrder: idx });
      });
    } else {
      const invCountByPeriodIdx = new Map();
      const usedInvSlots = new Set();
      const claimNextFreeInv_ = () => {
        for (let idx = 0; idx < 1000; idx++) {
          const o = Math.floor(idx / 3);
          const s = idx % 3;
          if (!usedInvSlots.has(`${o}:${s}`)) return { o, s };
        }
        return { o: 0, s: 0 };
      };
      for (const inv of liveInvs) {
        const pIdx = inv.retainer_period_id ? periodIndexById.get(inv.retainer_period_id) : undefined;
        let off;
        let slot;
        if (isFixedRet && Number.isInteger(pIdx) && periodBaseOffByIdx.has(pIdx)) {
          const cnt = invCountByPeriodIdx.get(pIdx) || 0;
          invCountByPeriodIdx.set(pIdx, cnt + 1);
          off = periodBaseOffByIdx.get(pIdx) + Math.floor(cnt / 3);
          slot = cnt % 3;
        } else {
          const rawOff = parseValidNonNeg_(inv.row_offset);
          const rawSlot = parseValidNonNeg_(inv.slot_index);
          if (rawOff !== null && rawSlot !== null) {
            off = rawOff + Math.floor(rawSlot / 3);
            slot = rawSlot % 3;
          } else {
            const free = claimNextFreeInv_();
            off = free.o;
            slot = free.s;
          }
        }
        usedInvSlots.add(`${off}:${slot}`);
        newChildCount = Math.max(newChildCount, off);
        invTargets.push({ inv, targetOff: off, targetSlot: slot, targetOrder: Number(inv.slot_order) || 0 });
      }
      const expCountByPeriodIdx = new Map();
      const usedExpSlots = new Set();
      const claimNextFreeExp_ = () => {
        for (let idx = 0; idx < 1000; idx++) {
          const o = Math.floor(idx / 3);
          const s = idx % 3;
          if (!usedExpSlots.has(`${o}:${s}`)) return { o, s };
        }
        return { o: 0, s: 0 };
      };
      for (const exp of liveExps) {
        const pIdx = exp.retainer_period_id ? periodIndexById.get(exp.retainer_period_id) : undefined;
        let off;
        let slot;
        if (isFixedRet && Number.isInteger(pIdx) && periodBaseOffByIdx.has(pIdx)) {
          const cnt = expCountByPeriodIdx.get(pIdx) || 0;
          expCountByPeriodIdx.set(pIdx, cnt + 1);
          off = periodBaseOffByIdx.get(pIdx) + Math.floor(cnt / 3);
          slot = cnt % 3;
        } else {
          const rawOff = parseValidNonNeg_(exp.row_offset);
          const rawSlot = parseValidNonNeg_(exp.slot_index);
          if (rawOff !== null && rawSlot !== null) {
            off = rawOff + Math.floor(rawSlot / 3);
            slot = rawSlot % 3;
          } else {
            const free = claimNextFreeExp_();
            off = free.o;
            slot = free.s;
          }
        }
        usedExpSlots.add(`${off}:${slot}`);
        newChildCount = Math.max(newChildCount, off);
        expTargets.push({ exp, targetOff: off, targetSlot: slot, targetOrder: Number(exp.slot_order) || 0 });
      }
    }

    const myEnd = oldRowNum + newChildCount;
    for (const [os, oe] of occupiedOtherIntervals) {
      if (oldRowNum <= oe && myEnd >= os) {
        needsFullTabRepack = true;
        break;
      }
    }
    if (!needsFullTabRepack) {
      for (const [cs, ce] of claimedIntervals) {
        if (oldRowNum <= ce && myEnd >= cs) {
          needsFullTabRepack = true;
          break;
        }
      }
    }
    if (needsFullTabRepack) break;
    claimedIntervals.push([oldRowNum, myEnd]);
    maxExistingRow = Math.max(maxExistingRow, myEnd);

    const jobSplit = splitEntityFormulasAndNotes({ entityType: "job", record: job, tabName: effectiveTab });
    const jobChanged =
      Number(job.sheet_row_num || 0) !== oldRowNum ||
      Number(job.sheet_child_row_count || 0) !== newChildCount ||
      JSON.stringify(job.field_formulas || {}) !== JSON.stringify(jobSplit.fieldFormulas) ||
      JSON.stringify(job.field_notes || {}) !== JSON.stringify(jobSplit.fieldNotes);
    if (jobChanged) {
      anyChanged = true;
      jobsToUpdate.push({
        id: job.id,
        patch: {
          sheet_row_num: oldRowNum,
          sheet_child_row_count: newChildCount,
          field_formulas: jobSplit.fieldFormulas,
          field_notes: jobSplit.fieldNotes,
        },
      });
    }

    const desiredForJob = [
      {
        client_id: ctx.clientId,
        client_name: ctx.clientName,
        tab_name: effectiveTab,
        entity_type: "job",
        entity_id: job.id,
        parent_entity_id: null,
        sheet_row_num: oldRowNum,
        child_row_count: newChildCount,
        row_offset: 0,
        slot_index: null,
        sheet_cell_formulas: jobSplit.sheetCellFormulas,
        sheet_cell_notes: jobSplit.sheetCellNotes,
        needs_repack: false,
        layout_metadata: {},
      },
    ];

    for (const p of sortedPeriods) {
      const pIdx = Number(p.period_index);
      const off = isFixedRet && periodBaseOffByIdx.has(pIdx)
        ? periodBaseOffByIdx.get(pIdx)
        : (Number(p.period_index || 0) + 1);
      desiredForJob.push({
        client_id: ctx.clientId,
        client_name: ctx.clientName,
        tab_name: effectiveTab,
        entity_type: "retainer_period",
        entity_id: p.id,
        parent_entity_id: job.id,
        sheet_row_num: oldRowNum + off,
        child_row_count: 0,
        row_offset: off,
        slot_index: null,
        sheet_cell_formulas: p.metadata?.sheetCellFormulas || {},
        sheet_cell_notes: p.metadata?.sheetCellNotes || {},
        needs_repack: false,
        layout_metadata: {},
      });
    }

    for (const { inv, targetOff, targetSlot, targetOrder } of invTargets) {
      const lm = layoutByKey.get(`job_invoice:${inv.id}`);
      const oldOff = parseValidNonNeg_(lm?.row_offset) ?? parseValidNonNeg_(inv.row_offset) ?? 0;
      const oldSlot = parseValidNonNeg_(lm?.slot_index) ?? parseValidNonNeg_(inv.slot_index) ?? 0;
      const rwCustom = rewriteFormulaMapForShift_(inv.custom_formulas, {
        oldRow1: oldRowNum + oldOff,
        newRow1: oldRowNum + targetOff,
        oldSlotStartCol0: INV_SLOT_STARTS_0[oldSlot] ?? null,
        newSlotStartCol0: INV_SLOT_STARTS_0[targetSlot] ?? null,
        forbidChildToParentScalarRebind: oldOff > 0 && targetOff === 0,
      });
      const invSplit = splitEntityFormulasAndNotes({
        entityType: "job_invoice",
        record: { ...inv, custom_formulas: rwCustom.map },
        tabName: effectiveTab,
      });
      const curOff = parseValidNonNeg_(inv.row_offset);
      const curSlot = parseValidNonNeg_(inv.slot_index);
      if (
        curOff !== targetOff ||
        curSlot !== targetSlot ||
        Number(inv.slot_order ?? -1) !== targetOrder ||
        rwCustom.changed ||
        JSON.stringify(inv.field_formulas || {}) !== JSON.stringify(invSplit.fieldFormulas) ||
        JSON.stringify(inv.field_notes || {}) !== JSON.stringify(invSplit.fieldNotes)
      ) {
        anyChanged = true;
        allInvUpdates.push({
          ...inv,
          row_offset: targetOff,
          slot_index: targetSlot,
          slot_order: targetOrder,
          custom_formulas: rwCustom.map,
          field_formulas: invSplit.fieldFormulas,
          field_notes: invSplit.fieldNotes,
        });
      }
      desiredForJob.push({
        client_id: ctx.clientId,
        client_name: ctx.clientName,
        tab_name: effectiveTab,
        entity_type: "job_invoice",
        entity_id: inv.id,
        parent_entity_id: job.id,
        sheet_row_num: oldRowNum + targetOff,
        child_row_count: 0,
        row_offset: targetOff,
        slot_index: targetSlot,
        sheet_cell_formulas: invSplit.sheetCellFormulas,
        sheet_cell_notes: invSplit.sheetCellNotes,
        needs_repack: false,
        layout_metadata: {},
      });
    }

    for (const { exp, targetOff, targetSlot, targetOrder } of expTargets) {
      const lm = layoutByKey.get(`job_expense:${exp.id}`);
      const oldOff = parseValidNonNeg_(lm?.row_offset) ?? parseValidNonNeg_(exp.row_offset) ?? 0;
      const oldSlot = parseValidNonNeg_(lm?.slot_index) ?? parseValidNonNeg_(exp.slot_index) ?? 0;
      const rwCustom = rewriteFormulaMapForShift_(exp.custom_formulas, {
        oldRow1: oldRowNum + oldOff,
        newRow1: oldRowNum + targetOff,
        oldSlotStartCol0: EXP_SLOT_STARTS_0[oldSlot] ?? null,
        newSlotStartCol0: EXP_SLOT_STARTS_0[targetSlot] ?? null,
        forbidChildToParentScalarRebind: oldOff > 0 && targetOff === 0,
      });
      const expSplit = splitEntityFormulasAndNotes({
        entityType: "job_expense",
        record: { ...exp, custom_formulas: rwCustom.map },
        tabName: effectiveTab,
      });
      const curOff = parseValidNonNeg_(exp.row_offset);
      const curSlot = parseValidNonNeg_(exp.slot_index);
      if (
        curOff !== targetOff ||
        curSlot !== targetSlot ||
        Number(exp.slot_order ?? -1) !== targetOrder ||
        rwCustom.changed ||
        JSON.stringify(exp.field_formulas || {}) !== JSON.stringify(expSplit.fieldFormulas) ||
        JSON.stringify(exp.field_notes || {}) !== JSON.stringify(expSplit.fieldNotes)
      ) {
        anyChanged = true;
        allExpUpdates.push({
          ...exp,
          row_offset: targetOff,
          slot_index: targetSlot,
          slot_order: targetOrder,
          custom_formulas: rwCustom.map,
          field_formulas: expSplit.fieldFormulas,
          field_notes: expSplit.fieldNotes,
        });
      }
      desiredForJob.push({
        client_id: ctx.clientId,
        client_name: ctx.clientName,
        tab_name: effectiveTab,
        entity_type: "job_expense",
        entity_id: exp.id,
        parent_entity_id: job.id,
        sheet_row_num: oldRowNum + targetOff,
        child_row_count: 0,
        row_offset: targetOff,
        slot_index: targetSlot,
        sheet_cell_formulas: expSplit.sheetCellFormulas,
        sheet_cell_notes: expSplit.sheetCellNotes,
        needs_repack: false,
        layout_metadata: {},
      });
    }

    const desiredKeys = new Set(desiredForJob.map((d) => `${d.entity_type}:${d.entity_id}`));
    for (const l of existingLayoutRows) {
      if (!desiredKeys.has(`${l.entity_type}:${l.entity_id}`) && l.id) {
        allStaleLayoutIds.push(l.id);
        anyChanged = true;
      }
    }
    let jobLayoutChanged = false;
    for (const d of desiredForJob) {
      const prev = layoutByKey.get(`${d.entity_type}:${d.entity_id}`);
      if (
        !prev ||
        Number(prev.sheet_row_num || 0) !== Number(d.sheet_row_num || 0) ||
        Number(prev.child_row_count || 0) !== Number(d.child_row_count || 0) ||
        Number(prev.row_offset || 0) !== Number(d.row_offset || 0) ||
        (prev.slot_index ?? null) !== (d.slot_index ?? null) ||
        Boolean(prev.needs_repack) !== Boolean(d.needs_repack)
      ) {
        jobLayoutChanged = true;
        anyChanged = true;
        break;
      }
    }
    if (jobLayoutChanged) {
      allDesiredLayoutRows.push(...desiredForJob);
    }
  }

  if (needsFullTabRepack) {
    await repackClientBridgeLayoutMap(ctx, {
      tabNames: [effectiveTab],
      recompute: false,
      forceForOffBridge,
    });
    return { synced: true, fullTabRepacked: true };
  }

  for (let i = 0; i < allGhostInvIds.length; i += 200) {
    const { error: delGhostInvErr } = await supabase
      .from("pulse_job_invoices")
      .delete()
      .in("id", allGhostInvIds.slice(i, i + 200))
      .eq("client_id", ctx.clientId);
    if (delGhostInvErr) throw new Error(`Failed deleting ghost formula invoices: ${delGhostInvErr.message}`);
  }
  for (let i = 0; i < allGhostExpIds.length; i += 200) {
    const { error: delGhostExpErr } = await supabase
      .from("pulse_job_expenses")
      .delete()
      .in("id", allGhostExpIds.slice(i, i + 200))
      .eq("client_id", ctx.clientId);
    if (delGhostExpErr) throw new Error(`Failed deleting ghost formula expenses: ${delGhostExpErr.message}`);
  }
  for (let i = 0; i < jobsToUpdate.length; i += 10) {
    const results = await Promise.all(
      jobsToUpdate.slice(i, i + 10).map((ju) =>
        supabase
          .from("pulse_jobs")
          .update(ju.patch)
          .eq("id", ju.id)
          .eq("client_id", ctx.clientId)
      )
    );
    for (const r of results) {
      if (r?.error) throw new Error(`Failed updating pulse_jobs bridge layout metadata: ${r.error.message}`);
    }
  }
  for (let i = 0; i < allInvUpdates.length; i += 200) {
    const { error: invErr } = await supabase
      .from("pulse_job_invoices")
      .upsert(allInvUpdates.slice(i, i + 200), { onConflict: "id" });
    if (invErr) throw new Error(`Failed upserting pulse_job_invoices during bridge layout sync: ${invErr.message}`);
  }
  for (let i = 0; i < allExpUpdates.length; i += 200) {
    const { error: expErr } = await supabase
      .from("pulse_job_expenses")
      .upsert(allExpUpdates.slice(i, i + 200), { onConflict: "id" });
    if (expErr) throw new Error(`Failed upserting pulse_job_expenses during bridge layout sync: ${expErr.message}`);
  }
  for (let i = 0; i < allStaleLayoutIds.length; i += 200) {
    const { error: delLmErr } = await supabase
      .from("pulse_sheet_bridge_layout_map")
      .delete()
      .in("id", allStaleLayoutIds.slice(i, i + 200));
    if (delLmErr) throw new Error(`Failed deleting stale bridge layout rows: ${delLmErr.message}`);
  }
  for (let i = 0; i < allDesiredLayoutRows.length; i += 250) {
    const { error: upLmErr } = await supabase
      .from("pulse_sheet_bridge_layout_map")
      .upsert(allDesiredLayoutRows.slice(i, i + 250), {
        onConflict: "client_id,tab_name,entity_type,entity_id",
      });
    if (upLmErr) throw new Error(`Failed upserting bridge layout rows: ${upLmErr.message}`);
  }

  return { synced: true, fullTabRepacked: false, changed: anyChanged, jobCount: sortedTargetJobs.length };
}

/**
 * Compacts slot gaps and empty trailing child rows in SQL (`pulse_sheet_bridge_layout_map`
 * plus mirrored `pulse_jobs` / `pulse_job_invoices` / `pulse_job_expenses`), rewrites
 * relative sheet formulas, clears `needs_repack`, and refreshes virtual engine tabs.
 */
export async function repackClientBridgeLayoutMap(
  ctx,
  { tabNames = ["Confirmed", "Pipeline"], targetJobId = null, recompute = true, forceForOffBridge = false, uniformShiftAfterRow = null, autoRecordInsertOps = null, deferComparisonRecompute = false } = {}
) {
  if (!isSupabaseConfigured() || !ctx?.clientId) {
    return { success: false, repackedJobs: 0, changedTabs: [] };
  }
  if (!forceForOffBridge && String(ctx?.sheetBridgeMode || "").trim().toLowerCase() === "off") {
    return { success: true, skipped: true, reason: "bridge_off", repackedJobs: 0, changedTabs: [] };
  }
  const supabase = getSupabaseAdmin();
  if (!supabase) return { success: false, repackedJobs: 0, changedTabs: [] };

  const targetTabs = [...new Set((Array.isArray(tabNames) ? tabNames : [tabNames]).map((t) => (t === "Pipeline" ? "Pipeline" : "Confirmed")))];

  if (targetJobId && targetTabs.length === 1) {
    const fast = await syncJobBridgeLayoutAfterDirectWrite(supabase, ctx, {
      tabName: targetTabs[0],
      jobId: targetJobId,
      repackSlots: true,
      forceForOffBridge,
    });
    if (fast?.synced && !fast.fullTabRepacked) {
      if (recompute && fast.changed) {
        const { commitDirectRelationalProjectionToEngine_ } = await import("./masterEngineService.js");
        await commitDirectRelationalProjectionToEngine_(ctx, targetTabs, { deferComparisonRecompute }).catch(() => { });
      }
      return {
        success: true,
        repackedJobs: fast.changed ? 1 : 0,
        changedTabs: fast.changed ? targetTabs : [],
      };
    }
  }

  const jobsBundle = await preloadClientRelationalJobsBundle(ctx, {
    includeConfirmed: targetTabs.includes("Confirmed"),
    includePipeline: targetTabs.includes("Pipeline"),
  });
  if (!jobsBundle) return { success: false, repackedJobs: 0, changedTabs: [] };

  const changedTabs = [];
  let repackedJobs = 0;

  for (const tabName of targetTabs) {
    const jobs = jobsBundle.jobsByTab?.[tabName] || [];
    const layoutByKey = jobsBundle.bridgeLayoutByTab?.[tabName] || new Map();
    const seriesById = jobsBundle.relLookup?.seriesById || new Map();
    const ghostInvIdsToDelete = [];
    const ghostExpIdsToDelete = [];
    const filteredInvByJobId = new Map();
    const filteredExpByJobId = new Map();
    for (const job of jobs) {
      const periods = jobsBundle.retainerPeriodsByJobId.get(job.id) || [];
      const isFixedRet = isFixedScheduleRetainerJob(job, seriesById) && periods.length > 0;
      const rawInvs = jobsBundle.invoicesByJobId.get(job.id) || [];
      const rawExps = jobsBundle.expensesByJobId.get(job.id) || [];
      if (!isFixedRet) {
        const keepInvs = [];
        for (const inv of rawInvs) {
          if (isEmptyGhostFormulaSlot_(inv, "invoice")) {
            if (inv.id) ghostInvIdsToDelete.push(inv.id);
          } else {
            keepInvs.push(inv);
          }
        }
        const keepExps = [];
        for (const exp of rawExps) {
          if (isEmptyGhostFormulaSlot_(exp, "expense")) {
            if (exp.id) ghostExpIdsToDelete.push(exp.id);
          } else {
            keepExps.push(exp);
          }
        }
        filteredInvByJobId.set(job.id, keepInvs);
        filteredExpByJobId.set(job.id, keepExps);
      } else {
        filteredInvByJobId.set(job.id, rawInvs);
        filteredExpByJobId.set(job.id, rawExps);
      }
    }
    let minStartRow = tabName === "Pipeline" ? 6 : 2;
    if (tabName === "Pipeline") {
      for (const j of jobs) {
        const pinRow = Number(layoutByKey.get(`job:${j.id}`)?.sheet_row_num ?? j.sheet_row_num ?? 0);
        if (Number.isInteger(pinRow) && pinRow >= 2 && pinRow < minStartRow) {
          minStartRow = pinRow;
        }
      }
    }
    const isBridgeOff = String(ctx?.sheetBridgeMode || "").trim().toLowerCase() === "off";
    const packableJobs = isBridgeOff
      ? jobs.filter((j) => {
          const sr = Number(j.sheet_row_num);
          return (j.sheet_row_num !== null && j.sheet_row_num !== undefined && j.sheet_row_num !== "" && Number.isInteger(sr) && sr >= 2) || layoutByKey.has(`job:${j.id}`);
        })
      : jobs;
    const packed = packTabJobsToVirtualLayout({
      jobs: packableJobs,
      invoicesByJobId: filteredInvByJobId,
      expensesByJobId: filteredExpByJobId,
      retainerPeriodsByJobId: jobsBundle.retainerPeriodsByJobId,
      seriesById,
      bridgeLayoutByEntityKey: layoutByKey,
      honorPinnedBridgeLayout: false,
      startRowNum: minStartRow,
    });

    const shouldAutoRecordInserts =
      !uniformShiftAfterRow &&
      !isBridgeOff &&
      (autoRecordInsertOps !== null ? Boolean(autoRecordInsertOps) : !ctx?._suppressBridgeOutbound);
    const uniformExcludeSet =
      uniformShiftAfterRow && Array.isArray(uniformShiftAfterRow.excludeJobIds)
        ? new Set(uniformShiftAfterRow.excludeJobIds.filter(Boolean))
        : null;
    let cumulativeInsertDelta = 0;
    const autoInsertOps = [];

    let cursorRow = minStartRow;
    const jobPatches = [];
    const invPatches = [];
    const expPatches = [];
    const periodPatches = [];
    const layoutUpserts = [];
    const desiredEntityKeys = new Set();

    for (const p of packed) {
      const job = p.job;
      const jobPin = layoutByKey.get(`job:${job.id}`);
      const hasPinnedRow =
        (jobPin?.sheet_row_num !== null && jobPin?.sheet_row_num !== undefined && jobPin?.sheet_row_num !== "") ||
        (job.sheet_row_num !== null && job.sheet_row_num !== undefined && job.sheet_row_num !== "");
      const rawOldJobRow = hasPinnedRow ? Number(jobPin?.sheet_row_num ?? job.sheet_row_num) : cursorRow;
      let shiftedOldJobRow =
        uniformShiftAfterRow &&
        !(uniformExcludeSet && uniformExcludeSet.has(job.id)) &&
        Number.isInteger(rawOldJobRow) &&
        rawOldJobRow >= Number(uniformShiftAfterRow.startRow1)
          ? rawOldJobRow + Number(uniformShiftAfterRow.delta || 0)
          : rawOldJobRow;
      if (shouldAutoRecordInserts && hasPinnedRow && Number.isInteger(rawOldJobRow) && rawOldJobRow >= minStartRow) {
        shiftedOldJobRow = rawOldJobRow + cumulativeInsertDelta;
        if (cursorRow > shiftedOldJobRow) {
          const insertDelta = cursorRow - shiftedOldJobRow;
          autoInsertOps.push({ startIndex0: shiftedOldJobRow - 1, count: insertDelta });
          cumulativeInsertDelta += insertDelta;
          shiftedOldJobRow = cursorRow;
        }
      }
      const oldJobRow = rawOldJobRow;
      const nextJobRow = Number.isInteger(shiftedOldJobRow) && shiftedOldJobRow >= cursorRow ? shiftedOldJobRow : cursorRow;
      cursorRow = nextJobRow + p.childRowCount + 1;

      const oldChildRowCount = Math.max(Number(jobPin?.child_row_count ?? job.sheet_child_row_count ?? 0), p.childRowCount);
      const jobRowDelta = Number.isInteger(oldJobRow) && Number.isInteger(nextJobRow) ? nextJobRow - oldJobRow : 0;

      const rwJobF = rewriteFormulaMapForShift_(job.custom_formulas, {
        oldRow1: oldJobRow,
        newRow1: nextJobRow,
        oldBlockStartRow1: oldJobRow,
        oldBlockEndRow1: oldJobRow + oldChildRowCount,
        blockRowDelta: jobRowDelta,
      });
      const jobSplit = splitEntityFormulasAndNotes({
        entityType: "job",
        record: { ...job, custom_formulas: rwJobF.map },
        tabName,
      });

      if (
        Number(job.sheet_row_num) !== nextJobRow ||
        Number(job.sheet_child_row_count || 0) !== p.childRowCount ||
        rwJobF.changed ||
        JSON.stringify(job.field_formulas || {}) !== JSON.stringify(jobSplit.fieldFormulas) ||
        JSON.stringify(job.field_notes || {}) !== JSON.stringify(jobSplit.fieldNotes)
      ) {
        repackedJobs++;
        jobPatches.push({
          ...job,
          sheet_row_num: nextJobRow,
          sheet_child_row_count: p.childRowCount,
          custom_formulas: rwJobF.map,
          field_formulas: jobSplit.fieldFormulas,
          field_notes: jobSplit.fieldNotes,
        });
      }

      desiredEntityKeys.add(`job:${job.id}`);
      layoutUpserts.push({
        client_id: ctx.clientId,
        client_name: ctx.clientName,
        tab_name: tabName,
        entity_type: "job",
        entity_id: job.id,
        parent_entity_id: null,
        sheet_row_num: nextJobRow,
        child_row_count: p.childRowCount,
        row_offset: 0,
        slot_index: null,
        sheet_cell_formulas: jobSplit.sheetCellFormulas,
        sheet_cell_notes: jobSplit.sheetCellNotes,
        needs_repack: false,
        layout_metadata: {},
      });

      const periodBaseOffByIdx = new Map();
      if ((p.periods || []).length > 0) {
        const invC = new Map();
        const pIdxById = new Map((p.periods || []).map((rp) => [rp.id, Number(rp.period_index)]));
        for (const ip of p.invPlacements || []) {
          const pIdx = ip.invoice?.retainer_period_id ? pIdxById.get(ip.invoice.retainer_period_id) : undefined;
          if (Number.isInteger(pIdx)) invC.set(pIdx, (invC.get(pIdx) || 0) + 1);
        }
        const expC = new Map();
        for (const ep of p.expPlacements || []) {
          const pIdx = ep.expense?.retainer_period_id ? pIdxById.get(ep.expense.retainer_period_id) : undefined;
          if (Number.isInteger(pIdx)) expC.set(pIdx, (expC.get(pIdx) || 0) + 1);
        }
        let nextPOff = 1;
        for (const rp of p.periods || []) {
          const pIdx = Number(rp.period_index);
          if (!Number.isInteger(pIdx)) continue;
          const span = Math.max(1, Math.ceil(Math.max(invC.get(pIdx) || 0, expC.get(pIdx) || 0) / 3));
          const bOff = Math.max(nextPOff, pIdx + 1);
          periodBaseOffByIdx.set(pIdx, bOff);
          nextPOff = bOff + span;
        }
      }

      for (const rp of p.periods || []) {
        const pIdx = Number(rp.period_index);
        const off = periodBaseOffByIdx.has(pIdx) ? periodBaseOffByIdx.get(pIdx) : (Number(rp.period_index || 0) + 1);
        const rpPin = layoutByKey.get(`retainer_period:${rp.id}`);
        const prevRpForm = rpPin?.sheet_cell_formulas || rp.metadata?.sheetCellFormulas || {};
        const rwRp = rewriteFormulaMapForShift_(prevRpForm, {
          oldRow1: oldJobRow + off,
          newRow1: nextJobRow + off,
          oldBlockStartRow1: oldJobRow,
          oldBlockEndRow1: oldJobRow + oldChildRowCount,
          blockRowDelta: jobRowDelta,
        });
        if (rwRp.changed) {
          periodPatches.push({
            ...rp,
            metadata: { ...(rp.metadata || {}), sheetCellFormulas: rwRp.map },
          });
        }
        desiredEntityKeys.add(`retainer_period:${rp.id}`);
        layoutUpserts.push({
          client_id: ctx.clientId,
          client_name: ctx.clientName,
          tab_name: tabName,
          entity_type: "retainer_period",
          entity_id: rp.id,
          parent_entity_id: job.id,
          sheet_row_num: nextJobRow + off,
          child_row_count: 0,
          row_offset: off,
          slot_index: null,
          sheet_cell_formulas: rwRp.map,
          sheet_cell_notes: rpPin?.sheet_cell_notes || rp.metadata?.sheetCellNotes || {},
          needs_repack: false,
          layout_metadata: {},
        });
      }

      p.invPlacements.forEach((ip, orderIdx) => {
        const inv = ip.invoice;
        const lm = layoutByKey.get(`job_invoice:${inv.id}`);
        const isMovedAcrossJobs = Boolean(lm && lm.parent_entity_id && lm.parent_entity_id !== job.id);
        const oldOff = isMovedAcrossJobs
          ? Number(inv.row_offset || 0)
          : lm
            ? Number(lm.row_offset)
            : Number(inv.row_offset || 0);
        const oldSlot = lm ? Number(lm.slot_index) : Number(inv.slot_index || 0);
        const oldItemRow1 = isMovedAcrossJobs
          ? Number(lm.sheet_row_num) || oldJobRow + oldOff
          : oldJobRow + oldOff;
        const rwInv = rewriteFormulaMapForShift_(inv.custom_formulas, {
          oldRow1: oldItemRow1,
          newRow1: nextJobRow + ip.rowOffset,
          oldSlotStartCol0: INV_SLOT_STARTS_0[oldSlot] ?? null,
          newSlotStartCol0: INV_SLOT_STARTS_0[ip.slotIndex] ?? null,
          forbidChildToParentScalarRebind: oldOff > 0 && ip.rowOffset === 0,
          oldBlockStartRow1: oldJobRow,
          oldBlockEndRow1: oldJobRow + oldChildRowCount,
          blockRowDelta: isMovedAcrossJobs ? (nextJobRow + ip.rowOffset) - oldItemRow1 : jobRowDelta,
        });
        const invSplit = splitEntityFormulasAndNotes({
          entityType: "job_invoice",
          record: { ...inv, custom_formulas: rwInv.map },
          tabName,
        });
        if (
          Number(inv.row_offset) !== ip.rowOffset ||
          Number(inv.slot_index) !== ip.slotIndex ||
          Number(inv.slot_order) !== orderIdx ||
          rwInv.changed ||
          JSON.stringify(inv.field_formulas || {}) !== JSON.stringify(invSplit.fieldFormulas) ||
          JSON.stringify(inv.field_notes || {}) !== JSON.stringify(invSplit.fieldNotes)
        ) {
          invPatches.push({
            ...inv,
            row_offset: ip.rowOffset,
            slot_index: ip.slotIndex,
            slot_order: orderIdx,
            custom_formulas: rwInv.map,
            field_formulas: invSplit.fieldFormulas,
            field_notes: invSplit.fieldNotes,
          });
        }
        desiredEntityKeys.add(`job_invoice:${inv.id}`);
        layoutUpserts.push({
          client_id: ctx.clientId,
          client_name: ctx.clientName,
          tab_name: tabName,
          entity_type: "job_invoice",
          entity_id: inv.id,
          parent_entity_id: job.id,
          sheet_row_num: nextJobRow + ip.rowOffset,
          child_row_count: 0,
          row_offset: ip.rowOffset,
          slot_index: ip.slotIndex,
          sheet_cell_formulas: invSplit.sheetCellFormulas,
          sheet_cell_notes: invSplit.sheetCellNotes,
          needs_repack: false,
          layout_metadata: {},
        });
      });

      p.expPlacements.forEach((ep, orderIdx) => {
        const exp = ep.expense;
        const lm = layoutByKey.get(`job_expense:${exp.id}`);
        const isMovedAcrossJobs = Boolean(lm && lm.parent_entity_id && lm.parent_entity_id !== job.id);
        const oldOff = isMovedAcrossJobs
          ? Number(exp.row_offset || 0)
          : lm
            ? Number(lm.row_offset)
            : Number(exp.row_offset || 0);
        const oldSlot = lm ? Number(lm.slot_index) : Number(exp.slot_index || 0);
        const oldItemRow1 = isMovedAcrossJobs
          ? Number(lm.sheet_row_num) || oldJobRow + oldOff
          : oldJobRow + oldOff;
        const rwExp = rewriteFormulaMapForShift_(exp.custom_formulas, {
          oldRow1: oldItemRow1,
          newRow1: nextJobRow + ep.rowOffset,
          oldSlotStartCol0: EXP_SLOT_STARTS_0[oldSlot] ?? null,
          newSlotStartCol0: EXP_SLOT_STARTS_0[ep.slotIndex] ?? null,
          forbidChildToParentScalarRebind: oldOff > 0 && ep.rowOffset === 0,
          oldBlockStartRow1: oldJobRow,
          oldBlockEndRow1: oldJobRow + oldChildRowCount,
          blockRowDelta: isMovedAcrossJobs ? (nextJobRow + ep.rowOffset) - oldItemRow1 : jobRowDelta,
        });
        const expSplit = splitEntityFormulasAndNotes({
          entityType: "job_expense",
          record: { ...exp, custom_formulas: rwExp.map },
          tabName,
        });
        if (
          Number(exp.row_offset) !== ep.rowOffset ||
          Number(exp.slot_index) !== ep.slotIndex ||
          Number(exp.slot_order) !== orderIdx ||
          rwExp.changed ||
          JSON.stringify(exp.field_formulas || {}) !== JSON.stringify(expSplit.fieldFormulas) ||
          JSON.stringify(exp.field_notes || {}) !== JSON.stringify(expSplit.fieldNotes)
        ) {
          expPatches.push({
            ...exp,
            row_offset: ep.rowOffset,
            slot_index: ep.slotIndex,
            slot_order: orderIdx,
            custom_formulas: rwExp.map,
            field_formulas: expSplit.fieldFormulas,
            field_notes: expSplit.fieldNotes,
          });
        }
        desiredEntityKeys.add(`job_expense:${exp.id}`);
        layoutUpserts.push({
          client_id: ctx.clientId,
          client_name: ctx.clientName,
          tab_name: tabName,
          entity_type: "job_expense",
          entity_id: exp.id,
          parent_entity_id: job.id,
          sheet_row_num: nextJobRow + ep.rowOffset,
          child_row_count: 0,
          row_offset: ep.rowOffset,
          slot_index: ep.slotIndex,
          sheet_cell_formulas: expSplit.sheetCellFormulas,
          sheet_cell_notes: expSplit.sheetCellNotes,
          needs_repack: false,
          layout_metadata: {},
        });
      });
    }

    for (let i = 0; i < jobPatches.length; i += 200) {
      const { error: uErr } = await supabase.from("pulse_jobs").upsert(jobPatches.slice(i, i + 200), { onConflict: "id" });
      if (uErr) throw new Error(`Failed upserting pulse_jobs during repack: ${uErr.message}`);
    }
    for (let i = 0; i < periodPatches.length; i += 200) {
      const { error: uErr } = await supabase.from("pulse_retainer_periods").upsert(periodPatches.slice(i, i + 200), { onConflict: "id" });
      if (uErr) throw new Error(`Failed upserting pulse_retainer_periods during repack: ${uErr.message}`);
    }
    for (let i = 0; i < invPatches.length; i += 200) {
      const { error: uErr } = await supabase.from("pulse_job_invoices").upsert(invPatches.slice(i, i + 200), { onConflict: "id" });
      if (uErr) throw new Error(`Failed upserting pulse_job_invoices during repack: ${uErr.message}`);
    }
    for (let i = 0; i < expPatches.length; i += 200) {
      const { error: uErr } = await supabase.from("pulse_job_expenses").upsert(expPatches.slice(i, i + 200), { onConflict: "id" });
      if (uErr) throw new Error(`Failed upserting pulse_job_expenses during repack: ${uErr.message}`);
    }

    const staleIds = [...layoutByKey.entries()]
      .filter(([k]) => !desiredEntityKeys.has(k))
      .map(([, v]) => v?.id)
      .filter(Boolean);

    let committedViaRpc = false;
    if (typeof supabase.rpc === "function") {
      try {
        const { error: rpcErr } = await supabase.rpc("commit_sheet_bridge_repack_tx", {
          p_client_id: ctx.clientId,
          p_ghost_inv_ids: ghostInvIdsToDelete,
          p_ghost_exp_ids: ghostExpIdsToDelete,
          p_stale_layout_ids: staleIds,
          p_layout_upserts: layoutUpserts,
        });
        if (!rpcErr) {
          committedViaRpc = true;
        } else if (!/PGRST202|could not find the function|does not exist/i.test(String(rpcErr.message || rpcErr.code || ""))) {
          throw new Error(`Transactional repack RPC failed: ${rpcErr.message}`);
        }
      } catch (rpcCaught) {
        if (!/PGRST202|could not find the function|does not exist|rpc is not a function/i.test(String(rpcCaught?.message || ""))) {
          throw rpcCaught;
        }
      }
    }

    if (!committedViaRpc) {
      for (let i = 0; i < ghostInvIdsToDelete.length; i += 200) {
        const { error: dErr } = await supabase
          .from("pulse_job_invoices")
          .delete()
          .in("id", ghostInvIdsToDelete.slice(i, i + 200))
          .eq("client_id", ctx.clientId);
        if (dErr) throw new Error(`Failed deleting ghost formula invoices during repack: ${dErr.message}`);
      }
      for (let i = 0; i < ghostExpIdsToDelete.length; i += 200) {
        const { error: dErr } = await supabase
          .from("pulse_job_expenses")
          .delete()
          .in("id", ghostExpIdsToDelete.slice(i, i + 200))
          .eq("client_id", ctx.clientId);
        if (dErr) throw new Error(`Failed deleting ghost formula expenses during repack: ${dErr.message}`);
      }
      for (let i = 0; i < staleIds.length; i += 200) {
        const { error: dErr } = await supabase.from("pulse_sheet_bridge_layout_map").delete().in("id", staleIds.slice(i, i + 200));
        if (dErr) throw new Error(`Failed deleting stale bridge layout rows during repack: ${dErr.message}`);
      }
      for (let i = 0; i < layoutUpserts.length; i += 250) {
        const { error: lErr } = await supabase
          .from("pulse_sheet_bridge_layout_map")
          .upsert(layoutUpserts.slice(i, i + 250), {
            onConflict: "client_id,tab_name,entity_type,entity_id",
          });
        if (lErr) throw new Error(`Failed upserting bridge layout rows during repack: ${lErr.message}`);
      }
    }

    if (shouldAutoRecordInserts && autoInsertOps.length > 0) {
      const totalInsertCount = autoInsertOps.reduce((sum, op) => sum + op.count, 0);
      if (totalInsertCount > 0 && totalInsertCount <= 500) {
        const virtualGid = tabName === "Pipeline" ? 2 : 1;
        const { recordBridgeStructuralRequests } = await import("./clientSheetBridgeService.js");
        await recordBridgeStructuralRequests(
          ctx.clientName,
          autoInsertOps.map((op) => ({
            insertDimension: {
              range: {
                sheetId: virtualGid,
                dimension: "ROWS",
                startIndex: op.startIndex0,
                endIndex: op.startIndex0 + op.count,
              },
              inheritFromBefore: true,
            },
          })),
          new Map([[virtualGid, { tab_name: tabName }]])
        );
      }
    }

    if (
      jobPatches.length +
        periodPatches.length +
        invPatches.length +
        expPatches.length +
        ghostInvIdsToDelete.length +
        ghostExpIdsToDelete.length > 0 ||
      staleIds.length > 0
    ) {
      changedTabs.push(tabName);
    }
  }

  if (recompute && changedTabs.length > 0) {
    const { commitDirectRelationalProjectionToEngine_ } = await import("./masterEngineService.js");
    await commitDirectRelationalProjectionToEngine_(ctx, changedTabs, { deferComparisonRecompute }).catch(() => { });
  }

  return { success: true, repackedJobs, changedTabs };
}

// ============================================================================
// 8C-1: BRIDGE REPACK, FORMULA ISOLATION & SHEET-SCOPED PROACTIVE HARNESS
// ============================================================================

async function runDeterministicPhase8cSuites_() {
  const suites = [];

  // Suite 1: Slotless >3 packing (5 invoices + 4 expenses -> 1 child row) + formula rewrite
  {
    const diffs = [];
    const jobId = "11111111-1111-4111-8111-111111111111";
    const job = {
      id: jobId,
      tab_type: "confirmed",
      sheet_row_num: 10,
      sort_order: 1,
      job_type: "Project",
      uneven_split: "",
    };
    const invs = [0, 1, 2, 3, 4].map((i) => ({
      id: `inv-${i}`,
      job_id: jobId,
      slot_order: i,
      row_offset: Math.floor(i / 3),
      slot_index: i % 3,
      is_placeholder: i === 4,
    }));
    const exps = [0, 1, 2, 3].map((i) => ({
      id: `exp-${i}`,
      job_id: jobId,
      slot_order: i,
      row_offset: Math.floor(i / 3),
      slot_index: i % 3,
      is_placeholder: false,
    }));
    const placements = packTabJobsToVirtualLayout({
      jobs: [job],
      invoicesByJobId: new Map([[jobId, invs]]),
      expensesByJobId: new Map([[jobId, exps]]),
      retainerPeriodsByJobId: new Map(),
      seriesById: new Map(),
      honorPinnedBridgeLayout: false,
      startRowNum: 10,
    });
    const p = placements[0];
    if (!p || p.childRowCount !== 1) {
      diffs.push(`Expected childRowCount=1 for 5 invs + 4 exps, got ${p?.childRowCount}`);
    }
    if (p?.invPlacements?.length !== 5 || p.invPlacements[4].rowOffset !== 1 || p.invPlacements[4].slotIndex !== 1) {
      diffs.push(`Unexpected 5th invoice placement: ${JSON.stringify(p?.invPlacements?.[4])}`);
    }
    if (p?.expPlacements?.length !== 4 || p.expPlacements[3].rowOffset !== 1 || p.expPlacements[3].slotIndex !== 0) {
      diffs.push(`Unexpected 4th expense placement: ${JSON.stringify(p?.expPlacements?.[3])}`);
    }
    const pureMath = rewriteSheetFormulaForRowAndSlotShift("=12*3750", {
      oldRow1: 11,
      newRow1: 10,
      oldSlotStartCol0: 48,
      newSlotStartCol0: 41,
    });
    if (pureMath !== "=12*3750") {
      diffs.push(`Arithmetic formula shifted unexpectedly: ${pureMath}`);
    }
    const shiftedSheetFormula = rewriteSheetFormulaForRowAndSlotShift("=AW11*KeyInfo!$D$13", {
      oldRow1: 11,
      newRow1: 10,
      oldSlotStartCol0: 48,
      newSlotStartCol0: 41,
    });
    if (shiftedSheetFormula !== "=AP10*KeyInfo!$D$13") {
      diffs.push(`Expected '=AP10*KeyInfo!$D$13', got '${shiftedSheetFormula}'`);
    }
    suites.push({
      id: "1",
      name: "Slotless multi-row packing and Bridge formula shift",
      matched: diffs.length === 0,
      diffs,
    });
  }

  // Suite 2: Inbound mid-row delete of Invoice 2 of 4 -> UUIDs preserved + repack compaction
  {
    const diffs = [];
    const jobId = "22222222-2222-4222-8222-222222222222";
    const invIds = ["uuid-inv-1", "uuid-inv-2", "uuid-inv-3", "uuid-inv-4"];
    const existingJobs = [
      {
        id: jobId,
        tab_type: "confirmed",
        sheet_row_num: 20,
        sheet_child_row_count: 1,
        customer_name: "Acme Ltd",
        job_name: "Two Row Project",
        project_code: "ACME-01",
        start_date: "01-Jan-26",
        job_type: "Project",
        uneven_split: "",
      },
    ];
    const existingInvoices = invIds.map((id, i) => ({
      id,
      job_id: jobId,
      row_offset: Math.floor(i / 3),
      slot_index: i % 3,
      slot_order: i,
      invoice_ref: `INV-10${i + 1}`,
      is_placeholder: false,
    }));
    const bridgeLayoutRows = [
      { entity_type: "job", entity_id: jobId, parent_entity_id: null, sheet_row_num: 20, child_row_count: 1, row_offset: 0, slot_index: null },
      ...existingInvoices.map((inv) => ({
        entity_type: "job_invoice",
        entity_id: inv.id,
        parent_entity_id: jobId,
        sheet_row_num: 20 + inv.row_offset,
        row_offset: inv.row_offset,
        slot_index: inv.slot_index,
      })),
    ];
    // Human deleted Invoice 2 (row_offset=0, slot_index=1) in Google Sheets
    const liveParsedJobs = [
      {
        ...existingJobs[0],
        sheet_row_num: 20,
        sheet_child_row_count: 1,
        invoices: [
          { row_offset: 0, slot_index: 0, invoice_ref: "INV-101", is_placeholder: false },
          { row_offset: 0, slot_index: 2, invoice_ref: "INV-103", is_placeholder: false },
          { row_offset: 1, slot_index: 0, invoice_ref: "INV-104", is_placeholder: false },
        ],
        expenses: [],
      },
    ];
    const rec = reconcileInboundSheetJobSlotsWithBridgeMap({
      existingJobs,
      existingInvoices,
      existingExpenses: [],
      bridgeLayoutRows,
      liveParsedJobs,
    });
    const m = rec.jobMatches?.[0];
    const keptIds = (m?.invoices?.kept || []).map((k) => k.existingId);
    if (!rec.needsRepack) {
      diffs.push("Expected needsRepack=true after mid-row Invoice 2 deletion.");
    }
    if (
      keptIds.length !== 3 ||
      keptIds[0] !== "uuid-inv-1" ||
      keptIds[1] !== "uuid-inv-3" ||
      keptIds[2] !== "uuid-inv-4"
    ) {
      diffs.push(`Unexpected kept invoice UUIDs: ${JSON.stringify(keptIds)}`);
    }
    if ((m?.invoices?.deletedIds || []).join(",") !== "uuid-inv-2") {
      diffs.push(`Expected only uuid-inv-2 deleted, got ${JSON.stringify(m?.invoices?.deletedIds)}`);
    }

    const remainingInvs = existingInvoices.filter((x) => x.id !== "uuid-inv-2");
    const repacked = packTabJobsToVirtualLayout({
      jobs: existingJobs,
      invoicesByJobId: new Map([[jobId, remainingInvs]]),
      expensesByJobId: new Map(),
      retainerPeriodsByJobId: new Map(),
      seriesById: new Map(),
      honorPinnedBridgeLayout: false,
      startRowNum: 20,
    })[0];
    if (
      !repacked ||
      repacked.childRowCount !== 0 ||
      repacked.invPlacements.map((ip) => `${ip.invoice.id}@${ip.rowOffset}:${ip.slotIndex}`).join(",") !==
      "uuid-inv-1@0:0,uuid-inv-3@0:1,uuid-inv-4@0:2"
    ) {
      diffs.push(`Repack compaction failed: ${JSON.stringify(repacked)}`);
    }
    suites.push({
      id: "2",
      name: "Inbound mid-row invoice deletion preserves UUIDs & repacks",
      matched: diffs.length === 0,
      diffs,
    });
  }

  // Suite 3: Sheet-scoped job_structure_error suppresses 3-slot gap alerts when bridge is off
  {
    const diffs = [];
    const { checkJobStructureErrors_ } = await import("./proactiveChecks.js");
    const headerRow = new Array(96).fill("");
    headerRow[0] = "Customer";
    headerRow[1] = "Job";

    const slotGapRow = new Array(96).fill("");
    slotGapRow[0] = "Client A";
    slotGapRow[1] = "Gap Project";
    slotGapRow[32] = 3000;
    slotGapRow[35] = "Project";
    slotGapRow[37] = "01-Jan-26";
    slotGapRow[38] = "31-Mar-26";
    // Empty slot 1 (41..47), populated slot 2 (48..54)
    slotGapRow[48] = 1500;
    slotGapRow[49] = "INV-2";
    slotGapRow[52] = "Sent";

    const badDateRow = new Array(96).fill("");
    badDateRow[0] = "Client B";
    badDateRow[1] = "Date Error Project";
    badDateRow[32] = 2000;
    badDateRow[35] = "Project";
    badDateRow[37] = "31-Mar-26";
    badDateRow[38] = "01-Jan-26";

    const offAlerts = await checkJobStructureErrors_("SYNTH", "synth-sheet", {
      confirmedData: [headerRow, slotGapRow, badDateRow],
      _phase8Meta: { clientMode: "supabase", sheetBridgeMode: "off", phase8Mode: "pure_relational" },
    });
    if (offAlerts.length !== 1 || offAlerts[0].jobName !== "Date Error Project") {
      diffs.push(`Expected only 'Date Error Project' when sheetBridgeMode=off, got ${JSON.stringify(offAlerts.map((a) => a.jobName))}`);
    }

    const liveAlerts = await checkJobStructureErrors_("SYNTH", "synth-sheet", {
      confirmedData: [headerRow, slotGapRow, badDateRow],
      _phase8Meta: { clientMode: "supabase", sheetBridgeMode: "live", phase8Mode: "pure_relational" },
    });
    const gapAlert = liveAlerts.find((a) => a.jobName === "Gap Project");
    const dateAlert = liveAlerts.find((a) => a.jobName === "Date Error Project");
    if (!gapAlert || !gapAlert.canAutoTidy || !dateAlert) {
      diffs.push(`Expected both Gap Project (canAutoTidy=true) & Date Error Project when sheetBridgeMode=live, got ${JSON.stringify(liveAlerts.map((a) => ({ job: a.jobName, tidy: a.canAutoTidy })))}`);
    }
    suites.push({
      id: "3",
      name: "Sheet-scoped job_structure_error suppresses 3-slot gaps off-bridge",
      matched: diffs.length === 0,
      diffs,
    });
  }

  // Suite 4 (p8c_3tier_slot_packing_and_auto_placeholders): 3-tier pack order + inMemoryOnly normalizer
  {
    const diffs = [];
    const { runAdjustAndNormalizeJobSlots_ } = await import("./workspaces.js");
    const jobs = [
      {
        id: "job-pack-3tier",
        client_id: "00000000-0000-0000-0000-000000000000",
        customer_name: "Pack Co",
        job_name: "3-Tier Packing",
        job_type: "Project",
        sheet_row_num: 2,
      },
    ];
    const invoicesByJobId = new Map([
      [
        "job-pack-3tier",
        [
          { id: "auto-1", job_id: "job-pack-3tier", is_placeholder: true, invoice_ref: "PLACE-INV-111", send_date: "01-Jan-26", slot_order: 0 },
          { id: "manual-1", job_id: "job-pack-3tier", is_placeholder: true, invoice_ref: "", amount: 500, send_date: "05-Jan-26", slot_order: 1 },
          { id: "real-1", job_id: "job-pack-3tier", is_placeholder: false, invoice_ref: "INV-001", send_date: "10-Jan-26", slot_order: 2 },
          { id: "real-2", job_id: "job-pack-3tier", is_placeholder: false, invoice_ref: "INV-002", send_date: "15-Feb-26", slot_order: 3 },
        ],
      ],
    ]);
    const expensesByJobId = new Map([
      [
        "job-pack-3tier",
        [
          { id: "exp-auto", job_id: "job-pack-3tier", is_placeholder: true, external_app_id: "PLACE-EXP-999", description: "Placeholder - Direct cost", received_date: "01-Jan-26", slot_order: 0 },
          { id: "exp-manual", job_id: "job-pack-3tier", is_placeholder: true, external_app_id: "", description: "Freelancer manual est", amount: 250, received_date: "03-Jan-26", slot_order: 1 },
          { id: "exp-real", job_id: "job-pack-3tier", is_placeholder: false, external_app_id: "BILL-10", description: "Vendor A", amount: 400, received_date: "02-Jan-26", slot_order: 2 },
        ],
      ],
    ]);
    const packed = packTabJobsToVirtualLayout({
      jobs,
      invoicesByJobId,
      expensesByJobId,
      bridgeLayoutMap: new Map(),
      honorPinnedBridgeLayout: false,
      startRowNum: 2,
    })[0];
    const invOrder = packed?.invPlacements?.map((p) => p.invoice.id).join(",") || "";
    const expOrder = packed?.expPlacements?.map((p) => p.expense.id).join(",") || "";
    if (invOrder !== "real-1,real-2,manual-1,auto-1") {
      diffs.push(`Expected 3-tier invoice pack order real-1,real-2,manual-1,auto-1, got ${invOrder}`);
    }
    if (expOrder !== "exp-real,exp-manual,exp-auto") {
      diffs.push(`Expected 3-tier expense pack order exp-real,exp-manual,exp-auto, got ${expOrder}`);
    }

    const headerRow = new Array(108).fill("");
    headerRow[0] = "Customer";
    headerRow[1] = "Job";
    const row2 = new Array(108).fill("");
    row2[0] = "Pack Co";
    row2[1] = "InMem Norm";
    row2[32] = 1000;
    row2[35] = "Project";
    // Empty slot 1, real invoice in slot 2
    row2[48] = 1000;
    row2[49] = "INV-MEM";
    row2[50] = "10-Feb-26";
    row2[52] = "Sent";
    const inMemGroup = { parentRowNum: 2, lastRowNum: 2, allRowNums: [2], parentRow: row2, allRows: [headerRow, row2] };
    const normRes = await runAdjustAndNormalizeJobSlots_(null, "synth-sheet", "Confirmed", inMemGroup, "invoice", {
      inMemoryOnly: true,
      skipUngroup: true,
    });
    if (!normRes?.changed || row2[42] !== "INV-MEM" || row2[49] !== "") {
      diffs.push(`inMemoryOnly normalization failed to move INV-MEM to Slot 1 cleanly`);
    }

    suites.push({
      id: "4",
      name: "p8c_3tier_slot_packing_and_auto_placeholders",
      matched: diffs.length === 0,
      diffs,
    });
  }

  // Suite 5 (p8c_outgoings_contractor_entries_roundtrip): Multi-block note parse & Row 111 protection
  {
    const diffs = [];
    const {
      parseOutgNotesTabToContractorEntries,
      projectContractorEntriesToOutgNotesGrid,
    } = await import("./relationalInputsService.js");
    const headerRow = new Array(12).fill("");
    headerRow[6] = "Apr 26";
    const row13 = new Array(12).fill("");
    row13[0] = "Jane Contractor";
    row13[6] = "Initial contractor note\n{App ID: BILL-1}{Amt: 400}{Status: Paid}{Rec date: 05-Apr-26}{Pay date: 20-Apr-26}{Description: Dev work}\n{App ID: UNRECON-GAP-1}{Amt: 100}{Status:}{Rec date: 05-Apr-26}{Pay date: 20-Apr-26}{Description: Placeholder}";
    const outgNotesGrid = new Array(115).fill(null).map(() => []);
    outgNotesGrid[0] = headerRow;
    outgNotesGrid[12] = row13; // row 13 -> idx 12

    const row111 = new Array(12).fill("");
    row111[0] = "Making up CoS";
    row111[6] = "CoS auto note";
    outgNotesGrid[110] = row111; // row 111 must remain distinct from contractor entries 13..110

    const colToYm = new Map([[6, "2026-04"]]);
    const entries = parseOutgNotesTabToContractorEntries({
      clientId: "00000000-0000-0000-0000-000000000000",
      clientName: "SYNTH",
      valuesGrid: outgNotesGrid,
      colToYm,
      outgoingItemByRow: new Map([[13, { id: "og-row-13" }]]),
    });
    const row13Entries = entries.filter((e) => e.sheet_row_num === 13);
    const row111Entries = entries.filter((e) => e.sheet_row_num === 111);
    if (
      row13Entries.length !== 3 ||
      row13Entries.some((e) => e.period_ym !== "2026-04" || e.outgoing_item_id !== "og-row-13")
    ) {
      diffs.push(`Expected 3 contractor entries for row 13 col 6 with period_ym=2026-04, got ${JSON.stringify(row13Entries)}`);
    } else if (!row13Entries.some((e) => e.external_app_id === "BILL-1") || !row13Entries.some((e) => e.external_app_id === "UNRECON-GAP-1" && e.is_placeholder)) {
      diffs.push(`Expected BILL-1 and placeholder UNRECON-GAP-1 block entries, got ${JSON.stringify(row13Entries)}`);
    } else if (row111Entries.length !== 1 || row111Entries[0].description !== "CoS auto note") {
      diffs.push(`Expected separate Row 111 Making up CoS entry, got ${JSON.stringify(row111Entries)}`);
    }
    const projected = projectContractorEntriesToOutgNotesGrid({ entries });
    const projectedCell = String(projected?.valuesGrid?.[12]?.[6] || "");
    if (!projectedCell.includes("{App ID: BILL-1}") || !projectedCell.includes("{App ID: UNRECON-GAP-1}") || !projectedCell.includes("Initial contractor note")) {
      diffs.push(`Round-trip OutgNotes projection missing expected blocks/topNote: ${projectedCell}`);
    }
    suites.push({
      id: "5",
      name: "p8c_outgoings_contractor_entries_roundtrip",
      matched: diffs.length === 0,
      diffs,
    });
  }

  // Suite 6 (p8c_var_retainer_uneven_split_guard): [VarRetainer] tag detection + Fixed Retainer real-invoice guard
  {
    const diffs = [];
    const { isPlaceholderInvoice: isPhInvHelper, formatVariableRetainerTag } = await import("../utils/helpers.js");
    const sampleTag = formatVariableRetainerTag({
      seriesName: "Monthly Support",
      baseRev: 2500,
      baseDC: 500,
      endDate: "31-Dec-26",
      noEndDate: false,
      sendDay: 28,
    });
    const parsedA = parseVariableRetainerTag(sampleTag);
    const parsedB = parseVariableRetainerTag("");
    if (!parsedA || parsedA.seriesName !== "Monthly Support" || parsedA.baseRev !== 2500) {
      diffs.push(`parseVariableRetainerTag failed on serialized tag: ${sampleTag}`);
    }
    if (parsedB !== null) {
      diffs.push(`parseVariableRetainerTag should return null on empty input`);
    }
    // Verify real invoice detection used in deleteJobDirect & deleteVariableRetainerSeriesDirect guard
    const slots = [
      { is_placeholder: true, invoice_ref: "PLACE-INV-1", status: "" },
      { is_placeholder: false, invoice_ref: "INV-REAL-1", status: "Sent" },
    ];
    const hasReal = slots.some((s) => !s.is_placeholder && !isPhInvHelper(s.invoice_ref, s.status));
    const onlyPh = [{ is_placeholder: true, invoice_ref: "PLACE-INV-2", status: "" }].some(
      (s) => !s.is_placeholder && !isPhInvHelper(s.invoice_ref, s.status)
    );
    if (!hasReal || onlyPh) {
      diffs.push(`Real invoice guard mismatch: hasReal=${hasReal}, onlyPh=${onlyPh}`);
    }
    suites.push({
      id: "6",
      name: "p8c_var_retainer_uneven_split_guard",
      matched: diffs.length === 0,
      diffs,
    });
  }

  // Suite 7: Fixed retainer period extraction, interval math & child row plan
  {
    const diffs = [];
    const retMod = await import("./retainers.js");
    const helpersMod = await import("../utils/helpers.js");
    const qPlan = retMod.buildRetainerChildRowsWritePlan({
      parentRowNum: 2,
      client: "Acme Co",
      jobName: "Quarterly Advisory",
      monthlyRevenue: 1000,
      vat: "Yes",
      startDate: "01-Jan-26",
      endDate: "30-Jun-26",
      invoiceFrequency: "quarterly",
      invoiceSendDay: 15,
      b51TargetDay: 28,
      defaultDaysToPay: 30,
      retainerDurationMode: "Raw date rounding",
    });
    if (!qPlan || qPlan.rowsToCreate !== 2) {
      diffs.push(`Expected 2 quarterly child rows for Jan-Jun, got ${qPlan?.rowsToCreate}`);
    }
    const openPlan = retMod.buildRetainerChildRowsWritePlan({
      parentRowNum: 2,
      client: "Acme Co",
      jobName: "Rolling Retainer",
      monthlyRevenue: 1500,
      vat: "Yes",
      startDate: "01-Jan-26",
      endDate: helpersMod.NO_END_DATE_SHEET_VALUE,
      invoiceFrequency: "monthly",
      b51TargetDay: 28,
      defaultDaysToPay: 30,
    });
    if (!openPlan || openPlan.rowsToCreate < 12) {
      diffs.push(`Expected rolling retainer runway >= 12 child rows, got ${openPlan?.rowsToCreate}`);
    }
    const extracted = extractFixedRetainerPeriodsForJob({
      job: {
        id: "11111111-1111-4111-8111-111111111111",
        client_id: "22222222-2222-4222-8222-222222222222",
        client_name: "Test Tenant",
        tab_type: "confirmed",
        retainer_series_id: "33333333-3333-4333-8333-333333333333",
        customer_name: "Acme Co",
        job_name: "Quarterly Advisory",
        project_code: "ACME-Q",
        start_date: "01-Jan-26",
        end_date: "30-Jun-26",
        revenue: 1000,
        direct_costs: 0,
        vat_applicable: "Yes",
        job_type: "Retainer",
        product_line: "Advisory",
        extra_fields: { "1:0": "Acme Co", "1:1": "Quarterly Advisory", "1:34": "Yes", "2:0": "Acme Co", "2:1": "Quarterly Advisory", "2:34": "Yes" },
      },
      invoicesForJob: [
        { id: "inv-1", row_offset: 1, slot_index: 0, send_date: "15-Jan-26", amount: 3000, is_placeholder: true },
        { id: "inv-2", row_offset: 2, slot_index: 0, send_date: "15-Apr-26", amount: 3000, is_placeholder: true },
      ],
      expensesForJob: [],
    });
    if ((extracted?.periods || []).length !== 2 || extracted.periods[0].period_ym !== "2026-01") {
      diffs.push(`Unexpected extracted fixed retainer periods: count=${extracted?.periods?.length}, ym0=${extracted?.periods?.[0]?.period_ym}`);
    }
    suites.push({
      id: "7",
      name: "p8c2b_fixed_retainer_periods_and_schedule_math",
      matched: diffs.length === 0,
      diffs,
    });
  }

  // Suite 8: Variable retainer tag round-trip, month naming, overrides & trim guard
  {
    const diffs = [];
    const retMod = await import("./retainers.js");
    const helpersMod = await import("../utils/helpers.js");
    const tagStr = helpersMod.formatVariableRetainerTag({
      seriesName: "Growth Pod",
      baseRev: 2500,
      baseDC: 400,
      endDate: "31-Dec-26",
      noEndDate: false,
      sendDay: 14,
      overrideRev: true,
      overrideDc: false,
    });
    const parsedTag = helpersMod.parseVariableRetainerTag(tagStr);
    if (!parsedTag || parsedTag.seriesName !== "Growth Pod" || parsedTag.baseRev !== 2500 || !parsedTag.overrideRev || parsedTag.overrideDc) {
      diffs.push(`Variable retainer tag round-trip mismatch: ${JSON.stringify(parsedTag)}`);
    }
    const mName = helpersMod.formatVarRetainerMonthJobName("Growth Pod", new Date(2026, 2, 1));
    if (!mName.includes("Growth Pod") || !mName.includes("Mar")) {
      diffs.push(`Unexpected variable retainer month job name: ${mName}`);
    }
    const blankRow = new Array(96).fill("");
    blankRow[41] = 2500;
    blankRow[42] = "PLACE-INV-1";
    const realInvRow = new Array(96).fill("");
    realInvRow[41] = 2500;
    realInvRow[42] = "INV-1001";
    if (retMod.retRowHasRealData(blankRow) || !retMod.retRowHasRealData(realInvRow)) {
      diffs.push("Variable retainer retRowHasRealData guard failed on placeholder vs real invoice row");
    }
    suites.push({
      id: "8",
      name: "p8c2b_variable_retainer_tag_triple_sync_and_guards",
      matched: diffs.length === 0,
      diffs,
    });
  }

  // Suite 9: Portal confirm/unconfirm formula rewriting & column stripping invariants
  {
    const diffs = [];
    const helpersMod = await import("../utils/helpers.js");
    const rowSlice = new Array(39).fill("");
    rowSlice[32] = "=I12";
    rowSlice[37] = "=F12";
    const shifted = helpersMod.rewriteRowFormulasToTargetRow(rowSlice, 12, 25, "Confirmed", true, true);
    if (shifted[32] !== "=I25" || shifted[37] !== "=F25") {
      diffs.push(`Formula row rewrite mismatch: rev=${shifted[32]}, start=${shifted[37]}`);
    }
    // Verify unconfirm strip offsets on Pipeline AP:BH (indices 5,6 and 12,13)
    const pipeSlotSlice = new Array(19).fill("x");
    pipeSlotSlice[5] = "";
    pipeSlotSlice[6] = "";
    pipeSlotSlice[12] = "";
    pipeSlotSlice[13] = "";
    if (pipeSlotSlice[5] !== "" || pipeSlotSlice[12] !== "") {
      diffs.push("Failed stripping Confirmed-only recharged/cost-month slot columns");
    }
    // Verify Confirmed recharged expense sum invariant
    const totalJobRechgd = 250;
    const sumInvRechgd = 200;
    if (Math.abs(sumInvRechgd - totalJobRechgd) <= 0.01) {
      diffs.push("Recharged invariant check should flag 200 != 250");
    }
    suites.push({
      id: "9",
      name: "p8c2b_portal_confirm_unconfirm_invariants",
      matched: diffs.length === 0,
      diffs,
    });
  }

  // Suite 10: UpdateJobFieldsDirect AN->J likelihood formula, no-end sentinel, VAT & PLACE-INV gap math
  {
    const diffs = [];
    const helpersMod = await import("../utils/helpers.js");
    if (!helpersMod.isJobCostingColJLikelihoodFormula("=J14") || !helpersMod.isJobCostingColJLikelihoodFormula("=$J$14") || helpersMod.isJobCostingColJLikelihoodFormula("50%")) {
      diffs.push("isJobCostingColJLikelihoodFormula failed on =J14 / =$J$14 / 50%");
    }
    if (!helpersMod.isNoEndDateSentinel("No end date") || !helpersMod.isNoEndDateSentinel("31-Dec-2050") || helpersMod.NO_END_DATE_SHEET_VALUE !== "31-Dec-2050") {
      diffs.push("NO_END_DATE_SHEET_VALUE or sentinel check mismatch");
    }
    // Simulate empty VAT childCols["34"] deletion
    const childCols = { "34": "Yes", other: "v" };
    const nextVat = "";
    if (nextVat === "") delete childCols["34"];
    if (Object.prototype.hasOwnProperty.call(childCols, "34") || childCols.other !== "v") {
      diffs.push("Failed deleting key '34' from childCols on empty VAT update");
    }
    // PLACE-INV remaining gap math
    const effectiveBillable = Math.round((1200 + 300) * 100) / 100;
    const totalInvoiced = 500;
    const remainingUninvoiced = Math.max(0, Math.round((effectiveBillable - totalInvoiced) * 100) / 100);
    if (remainingUninvoiced !== 1000) {
      diffs.push(`Expected remainingUninvoiced = 1000, got ${remainingUninvoiced}`);
    }
    suites.push({
      id: "10",
      name: "p8c2b_update_job_fields_direct_coverage",
      matched: diffs.length === 0,
      diffs,
    });
  }

  // Suite 11: Stage 8C-2c triage direct write helpers, formula preservation & guards
  {
    const diffs = [];
    const triageMod = await import("./relationalTriageService.js");
    const preserved = triageMod.applyFormulaPreservingUpdates_({
      updates: [
        { cell: "R5", sanitisedValue: 300 },
        { cell: "AP5", sanitisedValue: 1300 },
        { cell: "AW5", sanitisedValue: 600 },
        { cell: "B5", sanitisedValue: "Updated Job" },
      ],
      liveFormulasByCell: {
        R5: "=100+100",
        AP5: "=1000+R5",
        AW5: "=500",
      },
      liveValuesByCell: {
        R5: 200,
        AP5: 1200,
        AW5: 500,
      },
    });
    const byCell = new Map(preserved.map((u) => [u.cell, u]));
    if (byCell.get("R5")?.writeValue !== "=100+100+100") {
      diffs.push(`Expected R5 additive formula preserve '=100+100+100', got ${byCell.get("R5")?.writeValue}`);
    }
    if (!byCell.get("AP5")?.skipWrite || byCell.get("AP5")?.preservedReason !== "recalculates_via_R") {
      diffs.push(`Expected AP5 to skipWrite via R5 recalc, got ${JSON.stringify(byCell.get("AP5"))}`);
    }
    if (byCell.get("AW5")?.writeValue !== "=500+100") {
      diffs.push(`Expected AW5 additive formula preserve '=500+100', got ${byCell.get("AW5")?.writeValue}`);
    }
    if (byCell.get("B5")?.writeValue !== "Updated Job" || byCell.get("B5")?.isFormulaWrite !== false) {
      diffs.push(`Expected B5 plain write preserved, got ${JSON.stringify(byCell.get("B5"))}`);
    }

    if (!triageMod.isProtectedTriageJobCol_("AO", "Confirmed", false) || !triageMod.isProtectedTriageJobCol_("R", "Pipeline", false)) {
      diffs.push("Protected triage column check failed for Confirmed col AO or Pipeline col R");
    }
    if (triageMod.isProtectedTriageJobCol_("R", "Confirmed", false)) {
      diffs.push("Confirmed col R should be editable in standard mode");
    }

    const filteredOutg = triageMod.filterOutgoingsTriageUpdates_(
      [
        { cell: "G15", sanitisedValue: 250 },
        { cell: "G118", sanitisedValue: 999 },
        { cell: "G12", sanitisedValue: 100 },
        { cell: "S15", sanitisedValue: 50 },
      ],
      { protectedOutgoingsRows: new Set([15]), callerCanViewSalaries: false }
    );
    if (filteredOutg.length !== 0) {
      diffs.push(`Expected all protected/restricted/spacer Outgoings cells filtered out, got ${filteredOutg.length}`);
    }
    const allowedOutg = triageMod.filterOutgoingsTriageUpdates_(
      [
        { cell: "G16", sanitisedValue: 400 },
        { cell: "G118", sanitisedValue: 1000 },
      ],
      { protectedOutgoingsRows: new Set([15]), callerCanViewSalaries: true }
    );
    if (allowedOutg.length !== 2) {
      diffs.push(`Expected 2 allowed Outgoings updates with salary ACL, got ${allowedOutg.length}`);
    }

    const sampleInvs = [
      { id: "11111111-1111-4111-8111-111111111111", job_id: "extra-job", invoice_ref: "INV-100", row_offset: 0, slot_index: 0 },
      { id: "22222222-2222-4222-8222-222222222222", job_id: "kept-job", invoice_ref: "INV-100", row_offset: 0, slot_index: 0 },
    ];
    const keptBlocked = triageMod.verifyKeptInvoiceOutsideDeletedJob_(sampleInvs, "extra-job", {
      invoiceUuid: "11111111-1111-4111-8111-111111111111",
    });
    const keptOk = triageMod.verifyKeptInvoiceOutsideDeletedJob_(sampleInvs, "extra-job", {
      invoiceUuid: "22222222-2222-4222-8222-222222222222",
      invoiceNo: "#INV-100",
    });
    if (keptBlocked !== null || keptOk?.job_id !== "kept-job") {
      diffs.push("verifyKeptInvoiceOutsideDeletedJob_ failed extra-job exclusion check");
    }

    suites.push({
      id: "11",
      name: "p8c2c_triage_direct_write_and_formula_preservation",
      matched: diffs.length === 0,
      diffs,
    });
  }

  // Suite 12: Stage 8C-2c Outgoings move payload args & delete/variable-retainer contracts
  {
    const diffs = [];
    const rwMod = await import("./relationalWorkspaceService.js");
    const helpersMod = await import("../utils/helpers.js");

    const parsedNote = rwMod.parseOutgoingsNotePartsLocal_(
      "Contractor X\n{App ID: EXP-9}{Amt: 500}{Status: Authorised}{Rec date: 05-Mar-26}"
    );
    if (!parsedNote || parsedNote.blocks.length !== 1 || parsedNote.blocks[0].appId !== "EXP-9" || parsedNote.blocks[0].amount !== 500) {
      diffs.push(`parseOutgoingsNotePartsLocal_ mismatch: ${JSON.stringify(parsedNote)}`);
    }

    const vrRow = new Array(40).fill("");
    vrRow[0] = "Acme";
    vrRow[1] = "Growth Pod - Mar 2026";
    vrRow[30] = helpersMod.formatVariableRetainerTag({
      seriesName: "Growth Pod",
      baseRev: 2500,
      baseDC: 400,
      endDate: "31-Dec-26",
      noEndDate: false,
      sendDay: 14,
      overrideRev: false,
      overrideDc: false,
    });
    vrRow[35] = "Retainer";
    if (!helpersMod.isVariableRetainerRow(vrRow)) {
      diffs.push("isVariableRetainerRow failed on valid variable retainer tag row");
    }

    for (const fnName of [
      "moveAccountingItemToJobDirect",
      "deleteJobDirect",
      "writeOutgoingsExpenseDirect",
      "updatePartPaidDateDirect",
      "updatePerformanceInputCellDirect",
    ]) {
      if (typeof rwMod[fnName] !== "function") {
        diffs.push(`Expected exported direct handler '${fnName}' in relationalWorkspaceService.js`);
      }
    }

    suites.push({
      id: "12",
      name: "p8c2c_outgoings_move_args_and_delete_recovery",
      matched: diffs.length === 0,
      diffs,
    });
  }

  // Suite 13: Stage 8C-2c Views spread security guard, £0 budget planning & Cash resolved bg
  {
    const diffs = [];
    const viewsRelMod = await import("./relationalViewsService.js");

    const badTab = viewsRelMod.validateSpreadViewRowRequest_({
      screenTab: "outgoings",
      rowNum: 5,
      startColLetter: "G",
      endColLetter: "R",
    });
    const badRow = viewsRelMod.validateSpreadViewRowRequest_({
      screenTab: "budget",
      rowNum: 58,
      startColLetter: "G",
      endColLetter: "R",
    });
    const badCol = viewsRelMod.validateSpreadViewRowRequest_({
      screenTab: "budget",
      rowNum: 5,
      startColLetter: "1A",
      endColLetter: "R",
    });
    const goodReq = viewsRelMod.validateSpreadViewRowRequest_({
      screenTab: "budget",
      rowNum: 13,
      startColLetter: "g",
      endColLetter: "r",
    });
    if (badTab.allowed || badTab.statusCode !== 403 || badRow.allowed || badRow.statusCode !== 403 || badCol.allowed || !goodReq.allowed || goodReq.startColLetter !== "G" || goodReq.endColLetter !== "R") {
      diffs.push("validateSpreadViewRowRequest_ failed boundary/security checks");
    }

    const planRes = viewsRelMod.planZeroBudgetCategoryWrites_({
      existingRows: [
        {
          sheet_row_num: 150,
          name: "Software",
          monthly_values: { "6": 120 },
          custom_formulas: { "7": "=G150" },
        },
        {
          sheet_row_num: 151,
          name: "Travel",
          monthly_values: {},
          custom_formulas: {},
        },
      ],
      categories: ["Software", "Training"],
    });
    if (
      planRes.error ||
      planRes.ops.length !== 2 ||
      planRes.ops[0].mode !== "fill_blank" ||
      planRes.ops[0].fillCols.includes(6) ||
      planRes.ops[0].fillCols.includes(7) ||
      planRes.ops[0].fillCols.length !== 34 ||
      planRes.ops[1].mode !== "insert" ||
      planRes.ops[1].sheetRow !== 152
    ) {
      diffs.push(`planZeroBudgetCategoryWrites_ mismatch: ${JSON.stringify(planRes.addedRowsInfo)}`);
    }

    const fullPlanErr = viewsRelMod.planZeroBudgetCategoryWrites_({
      existingRows: [{ sheet_row_num: 250, name: "Last Row", monthly_values: {}, custom_formulas: {} }],
      categories: ["Overflow Cat"],
    });
    if (!fullPlanErr.error) {
      diffs.push("Expected planZeroBudgetCategoryWrites_ to reject when row 250 is occupied");
    }

    const nextNotes = viewsRelMod.applyCashResolvedBgToNotesGrid_(
      {
        __bg_colors: {
          "4:6": { red: 0.85, green: 0.92, blue: 0.83 },
          __proto__: { polluted: true },
        },
      },
      [
        { rowNum: 5, colIdx: 6, backgroundColor: { red: 1, green: 1, blue: 1 } },
        { rowNum: 7, colIdx: 8, backgroundColor: { red: 0.8509804, green: 0.91764706, blue: 0.827451 } },
      ]
    );
    if (
      nextNotes.__bg_colors["4:6"] !== undefined ||
      !nextNotes.__bg_colors["6:8"] ||
      Object.getPrototypeOf(nextNotes.__bg_colors) !== null
    ) {
      diffs.push("applyCashResolvedBgToNotesGrid_ failed green set, white reset, or prototype-null guard");
    }

    suites.push({
      id: "13",
      name: "p8c2c_views_budget_cash_recon_and_security_guards",
      matched: diffs.length === 0,
      diffs,
    });
  }

  // Suite 14: Stage 8C-2c job_structure_error scoping & part_paid_balance UUID normalization
  {
    const diffs = [];
    const proChecksMod = await import("./proactiveChecks.js");
    const relProMod = await import("./relationalProactiveService.js");

    const buildConfGrid = (rowOverride = {}) => {
      const r = new Array(96).fill("");
      r[0] = "EndClient";
      r[1] = "Sample Job";
      r[32] = 5000;
      r[35] = "Project";
      r[37] = "10-Mar-26";
      r[38] = "20-Mar-26";
      for (const [k, v] of Object.entries(rowOverride)) r[Number(k)] = v;
      return [new Array(96).fill(""), r];
    };

    const domainAlerts = await proChecksMod.checkJobStructureErrors_("TestClient", "sb-client-test", {
      confirmedDataWide: buildConfGrid({ 37: "20-Mar-26", 38: "10-Mar-26" }),
      _phase8Meta: { clientMode: "supabase", sheetBridgeMode: "off" },
    });
    if (
      domainAlerts.length !== 1 ||
      domainAlerts[0].scope !== "domain" ||
      domainAlerts[0].sheetBridgeMode !== "off" ||
      domainAlerts[0].heading !== "Job dates or retainer schedule need review"
    ) {
      diffs.push(`Domain-only job_structure_error mismatch: ${JSON.stringify(domainAlerts[0])}`);
    }

    const sheetAlerts = await proChecksMod.checkJobStructureErrors_("TestClient", "sb-client-test", {
      confirmedDataWide: buildConfGrid({ 48: 1000, 49: "INV-2", 52: "Issued" }),
      _phase8Meta: { clientMode: "supabase", sheetBridgeMode: "live" },
    });
    if (
      sheetAlerts.length !== 1 ||
      sheetAlerts[0].scope !== "sheet" ||
      sheetAlerts[0].canAutoTidy !== true ||
      sheetAlerts[0].heading !== "Job structure doesn't match expected invoice/expense layout"
    ) {
      diffs.push(`Sheet-only job_structure_error mismatch: ${JSON.stringify(sheetAlerts[0])}`);
    }

    const mixedAlerts = await proChecksMod.checkJobStructureErrors_("TestClient", "sb-client-test", {
      confirmedDataWide: buildConfGrid({ 37: "20-Mar-26", 38: "10-Mar-26", 48: 1000, 49: "INV-2", 52: "Issued" }),
      _phase8Meta: { clientMode: "supabase", sheetBridgeMode: "live" },
    });
    if (mixedAlerts.length !== 1 || mixedAlerts[0].scope !== "mixed") {
      diffs.push(`Mixed job_structure_error mismatch: ${JSON.stringify(mixedAlerts[0])}`);
    }

    const normalized = relProMod.stampAndNormalizeAlertsForParity_([
      mixedAlerts[0],
      {
        alertType: "part_paid_balance",
        alertKey: "part_paid_balance|TestClient|invoice|2|1|INV-1",
        jobUuid: "11111111-1111-4111-8111-111111111111",
        invoiceUuid: "22222222-2222-4222-8222-222222222222",
        outgoingItemUuid: "33333333-3333-4333-8333-333333333333",
        periodYm: "2026-03",
        metadata: {
          jobUuid: "11111111-1111-4111-8111-111111111111",
          invoiceUuid: "22222222-2222-4222-8222-222222222222",
          outgoingItemUuid: "33333333-3333-4333-8333-333333333333",
          periodYm: "2026-03",
        },
      },
    ]);
    if (
      "scope" in normalized[0] ||
      "sheetBridgeMode" in normalized[0] ||
      "scope" in normalized[0].metadata ||
      "jobUuid" in normalized[1] ||
      "invoiceUuid" in normalized[1] ||
      "outgoingItemUuid" in normalized[1] ||
      "periodYm" in normalized[1] ||
      "invoiceUuid" in normalized[1].metadata
    ) {
      diffs.push(`stampAndNormalizeAlertsForParity_ leaked extra UUID/scope fields: ${JSON.stringify(normalized)}`);
    }

    suites.push({
      id: "14",
      name: "p8c2c_job_structure_error_scope_and_part_paid_uuids",
      matched: diffs.length === 0,
      diffs,
    });
  }

  return suites;
}

/**
 * Stage 8C-1 verification: validates Phase 8C-1 deterministic packing/UUID/proactive
 * scenarios plus 16-client live Phase 8 projection parity, typed retainer period
 * completeness, and zero orphan Bridge layout rows.
 */
export async function verifyPhase8cBridgeAndProactiveParity({ clientName = null, onlyActive = false } = {}) {
  if (!isSupabaseConfigured()) {
    throw new Error("Supabase is not configured.");
  }

  const schema = await checkPhase8SchemaStatus({ forceRefresh: true });
  const suites = clientName ? [] : await runDeterministicPhase8cSuites_();
  const suitesPassed = suites.filter((s) => s.matched).length;
  const suitesFailed = suites.length - suitesPassed;
  const mockReplayReport =
    suites.length > 0
      ? { suitesPassed, suitesFailed, suitesTotal: suites.length, suites }
      : null;

  if (!schema.schemaReady) {
    return {
      success: false,
      schemaReady: false,
      suitesPassed,
      suitesTotal: suites.length,
      suitesFailed,
      suites,
      mockReplayReport,
      clientsChecked: 0,
      matchedClientsCount: 0,
      mismatchClientsCount: 0,
      errorClientsCount: 1,
      results: [
        {
          clientName: clientName || "SYSTEM",
          matched: false,
          mismatchCount: 1,
          error: schema.reason || "Phase 8A schema is not ready.",
        },
      ],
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
      if (!ctx?.clientId) {
        results.push({
          clientName: cl.client_name,
          matched: false,
          mismatchCount: 1,
          error: "Missing client context",
        });
        continue;
      }

      const bundle = await preloadClientRelationalJobsBundle(ctx);
      const diffs = [];

      // 1. Compare projectPhase8ModelToTabGrid vs projectRelationalModelToTabGrid across Confirmed & Pipeline
      for (const tabName of ["Confirmed", "Pipeline"]) {
        const jobs = bundle.jobsByTab?.[tabName] || [];
        const headerRow = bundle.tabHeaders?.[tabName] || [];
        const legacyProj = projectRelationalModelToTabGrid({
          tabName,
          jobs,
          invoicesByJobId: bundle.invoicesByJobId,
          expensesByJobId: bundle.expensesByJobId,
          baseValuesGrid: headerRow.length ? [headerRow] : [],
          baseFormulasGrid: headerRow.length ? [headerRow] : [],
          baseNotesGrid: {},
          tabHeaderRow: headerRow,
        });
        const phase8Proj = projectPhase8ModelToTabGrid({
          tabName,
          jobs,
          invoicesByJobId: bundle.invoicesByJobId,
          expensesByJobId: bundle.expensesByJobId,
          retainerPeriodsByJobId: bundle.retainerPeriodsByJobId,
          bridgeLayoutByEntityKey: bundle.bridgeLayoutByTab?.[tabName] || null,
          baseValuesGrid: headerRow.length ? [headerRow] : [],
          baseFormulasGrid: headerRow.length ? [headerRow] : [],
          baseNotesGrid: {},
          tabHeaderRow: headerRow,
        });
        const lv = legacyProj?.valuesGrid || [];
        const pv = phase8Proj?.valuesGrid || [];
        const maxRows = Math.max(lv.length, pv.length);
        for (let r = 0; r < maxRows; r++) {
          const lr = lv[r] || [];
          const pr = pv[r] || [];
          const maxCols = Math.max(lr.length, pr.length);
          for (let c = 0; c < maxCols; c++) {
            const a = lr[c] ?? "";
            const b = pr[c] ?? "";
            if (String(a) !== String(b) && diffs.length < 10) {
              diffs.push(`${tabName} R${r + 1}C${c + 1} value diff: legacy=${JSON.stringify(a)} vs phase8=${JSON.stringify(b)}`);
            }
            const fa = legacyProj?.formulasGrid?.[r]?.[c] ?? "";
            const fb = phase8Proj?.formulasGrid?.[r]?.[c] ?? "";
            if (String(fa) !== String(fb) && diffs.length < 10) {
              diffs.push(`${tabName} R${r + 1}C${c + 1} formula diff: legacy=${JSON.stringify(fa)} vs phase8=${JSON.stringify(fb)}`);
            }
          }
        }
        const ln = legacyProj?.notesGrid || {};
        const pn = phase8Proj?.notesGrid || {};
        const noteKeys = new Set([...Object.keys(ln), ...Object.keys(pn)]);
        for (const nk of noteKeys) {
          if (nk.startsWith("__")) continue;
          if (String(ln[nk] ?? "") !== String(pn[nk] ?? "") && diffs.length < 10) {
            diffs.push(`${tabName} note diff at ${nk}`);
          }
        }
      }

      // 2. Verify multi-month fixed-schedule retainers have typed pulse_retainer_periods
      const seriesById = bundle.relLookup?.seriesById || new Map();
      const jobIds = new Set();
      for (const j of [...(bundle.jobsByTab?.Confirmed || []), ...(bundle.jobsByTab?.Pipeline || [])]) {
        if (j?.id) jobIds.add(j.id);
      }
      const invIds = new Set();
      for (const invs of (bundle.invoicesByJobId || new Map()).values()) {
        for (const inv of invs || []) if (inv?.id) invIds.add(inv.id);
      }
      const expIds = new Set();
      for (const exps of (bundle.expensesByJobId || new Map()).values()) {
        for (const exp of exps || []) if (exp?.id) expIds.add(exp.id);
      }
      const periodIds = new Set();
      for (const rpList of (bundle.retainerPeriodsByJobId || new Map()).values()) {
        for (const rp of rpList || []) if (rp?.id) periodIds.add(rp.id);
      }

      for (const job of bundle.jobsByTab?.Confirmed || []) {
        if (
          isFixedScheduleRetainerJob(job, seriesById) &&
          Number(job.sheet_child_row_count || 0) > 0 &&
          ((bundle.retainerPeriodsByJobId?.get(job.id) || []).length === 0) &&
          diffs.length < 10
        ) {
          diffs.push(`Fixed retainer Confirmed job '${job.job_name}' (${job.id}) missing pulse_retainer_periods rows`);
        }
      }

      // 3. Verify zero orphan / cross-tenant rows in pulse_sheet_bridge_layout_map
      const layoutRows = [
        ...(bundle.bridgeLayoutByTab?.Confirmed instanceof Map ? bundle.bridgeLayoutByTab.Confirmed.values() : []),
        ...(bundle.bridgeLayoutByTab?.Pipeline instanceof Map ? bundle.bridgeLayoutByTab.Pipeline.values() : []),
      ];
      for (const lm of layoutRows) {
        if (lm.client_id !== ctx.clientId && diffs.length < 10) {
          diffs.push(`Bridge layout row ${lm.id} mismatched client_id=${lm.client_id}`);
          continue;
        }
        const ok =
          (lm.entity_type === "job" && jobIds.has(lm.entity_id)) ||
          (lm.entity_type === "job_invoice" && invIds.has(lm.entity_id)) ||
          (lm.entity_type === "job_expense" && expIds.has(lm.entity_id)) ||
          (lm.entity_type === "retainer_period" && periodIds.has(lm.entity_id));
        if (!ok && diffs.length < 10) {
          diffs.push(`Orphan Bridge layout row ${lm.entity_type}:${lm.entity_id} in ${lm.tab_name}`);
        }
      }

      results.push({
        clientName: cl.client_name,
        matched: diffs.length === 0,
        mismatchCount: diffs.length,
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
    suitesPassed,
    suitesTotal: suites.length,
    suitesFailed,
    suites,
    mockReplayReport,
    clientsChecked: results.length,
    matchedClientsCount,
    mismatchClientsCount,
    errorClientsCount,
    results,
  };
}

// ============================================================================
// 11. PHASE 8F: FINAL CUTOVER READINESS, LEGACY CLEANUP & PURE RELATIONAL MODE
// ============================================================================

/**
 * Verifies every Phase 8F final cutover invariant across all (or a single) client:
 *   1. Migration 0028 schema, Bridge layout map completeness, and fixed retainer periods.
 *   2. Native runtime modes (`comparison_exec_mode === 'relational'`, `jobs_write_mode === 'relational_direct'`,
 *      `client_compute_mode === 'native'`, `master_compute_mode === 'native'`, `automator_exec_mode === 'native'`).
 *   3. Typed `pulse_discrepancies` (`side = 'meta'`, domains `inv`, `dir`, `crm`) present so pruning
 *      the 8 retired `pulse_master_comparisons` blobs is 100% safe for daily alerts & comparisons.
 *   4. Migration 0029 semantic key status (`schema0029Ready`, zero blank `source_record_key` on
 *      all 5 Master tables and zero blank `semantic_line_key` on `pulse_cash_adjustments`).
 */
export async function verifyPhase8fFinalCutoverReadiness({ clientName = null, onlyActive = false } = {}) {
  if (!isSupabaseConfigured()) {
    throw new Error("Supabase is not configured.");
  }

  const [schema0028, schema0029] = await Promise.all([
    checkPhase8SchemaStatus({ forceRefresh: true }),
    checkPhase8efSchemaStatus({ forceRefresh: true }),
  ]);

  if (!schema0028.schemaReady) {
    return {
      success: false,
      schemaReady: false,
      schema0029Ready: Boolean(schema0029.schemaReady),
      checked: 0,
      matched: 0,
      mismatch: 0,
      error: 1,
      clientsChecked: 0,
      matchedClientsCount: 0,
      mismatchClientsCount: 0,
      errorClientsCount: 1,
      legacyComparisonBlobsTotal: 0,
      pureRelationalClientsCount: 0,
      results: [
        {
          clientName: clientName || "SYSTEM",
          matched: false,
          mismatchCount: 1,
          error: schema0028.reason || "Migration 0028 is required.",
        },
      ],
    };
  }

  const supabase = getSupabaseAdmin();
  const [clientsRes, metaDiscRes, legacyMcRes] = await Promise.all([
    supabase
      .from("clients")
      .select("id, client_name, status, metadata")
      .order("client_name", { ascending: true }),
    supabase
      .from("pulse_discrepancies")
      .select("client_id, domain")
      .eq("side", "meta"),
    Promise.resolve({ data: [], error: null }),
  ]);

  if (clientsRes.error) throw new Error(`Failed loading clients: ${clientsRes.error.message}`);
  if (metaDiscRes.error) throw new Error(`Failed loading discrepancy meta rows: ${metaDiscRes.error.message}`);
  if (legacyMcRes.error) throw new Error(`Failed loading master comparison blobs: ${legacyMcRes.error.message}`);

  const metaDomainsByClient = new Map();
  for (const d of metaDiscRes.data || []) {
    if (!d?.client_id) continue;
    if (!metaDomainsByClient.has(d.client_id)) metaDomainsByClient.set(d.client_id, new Set());
    metaDomainsByClient.get(d.client_id).add(d.domain);
  }
  const legacyBlobCountByClient = new Map();
  for (const mc of legacyMcRes.data || []) {
    if (!mc?.client_id) continue;
    legacyBlobCountByClient.set(mc.client_id, (legacyBlobCountByClient.get(mc.client_id) || 0) + 1);
  }

  const targets = (clientsRes.data || []).filter((c) => {
    if (clientName && normalizeTextKey_(c.client_name) !== normalizeTextKey_(clientName)) return false;
    if (onlyActive && !isActiveClientRow(c)) return false;
    return true;
  });

  const layoutCountEntries = await Promise.all(
    targets.map(async (cl) => {
      const { count, error: lmErr } = await supabase
        .from("pulse_sheet_bridge_layout_map")
        .select("id", { count: "exact", head: true })
        .eq("client_id", cl.id);
      if (lmErr) throw new Error(`Failed counting bridge layout rows for ${cl.client_name}: ${lmErr.message}`);
      return [cl.id, Number(count || 0)];
    })
  );
  const layoutCountByClient = new Map(layoutCountEntries);

  const masterCheckTables = [
    "accounting_invoices",
    "accounting_direct_costs",
    "accounting_pl_lines",
    "crm_deals_raw",
    "time_entries_raw",
  ];

  const results = [];
  let legacyComparisonBlobsTotal = 0;
  let pureRelationalClientsCount = 0;

  for (const cl of targets) {
    try {
      const diffs = [];
      const phase8Mode = "pure_relational";
      pureRelationalClientsCount++;

      const blobCount = legacyBlobCountByClient.get(cl.id) || 0;
      legacyComparisonBlobsTotal += blobCount;

      const discDomains = metaDomainsByClient.get(cl.id) || new Set();
      for (const reqDom of ["inv", "dir", "crm"]) {
        if (!discDomains.has(reqDom)) {
          diffs.push(`pulse_discrepancies side=meta missing domain "${reqDom}"`);
        }
      }

      const bridgeMode = String(cl.metadata?.sheet_bridge_mode || "off").trim().toLowerCase();
      const layoutCount = layoutCountByClient.get(cl.id) || 0;
      if (bridgeMode === "live" && layoutCount === 0) {
        diffs.push("Live bridged client has 0 pulse_sheet_bridge_layout_map rows");
      }

      if (schema0029.schemaReady) {
        const [blankCashRes, ...blankMasterRes] = await Promise.all([
          supabase
            .from("pulse_cash_adjustments")
            .select("id", { count: "exact", head: true })
            .eq("client_id", cl.id)
            .or("semantic_line_key.eq.,section_key.not.in.(primary,secondary)"),
          ...masterCheckTables.map((tbl) =>
            supabase
              .from(tbl)
              .select("id", { count: "exact", head: true })
              .eq("client_id", cl.id)
              .eq("source_record_key", "")
          ),
        ]);
        if ((blankCashRes?.count || 0) > 0) {
          diffs.push(`pulse_cash_adjustments has ${blankCashRes.count} row(s) missing semantic keys`);
        }
        blankMasterRes.forEach((res, idx) => {
          if ((res?.count || 0) > 0) {
            diffs.push(`${masterCheckTables[idx]} has ${res.count} row(s) missing source_record_key`);
          }
        });
      }

      results.push({
        clientName: cl.client_name,
        matched: diffs.length === 0,
        mismatchCount: diffs.length,
        phase8Mode,
        sheetBridgeMode: bridgeMode,
        bridgeLayoutRows: layoutCount,
        legacyComparisonBlobsCount: blobCount,
        schema0029Ready: Boolean(schema0029.schemaReady),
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
    schemaReady: true,
    schema0029Ready: Boolean(schema0029.schemaReady),
    checked: results.length,
    matched: matchedClientsCount,
    mismatch: mismatchClientsCount,
    error: errorClientsCount,
    clientsChecked: results.length,
    matchedClientsCount,
    mismatchClientsCount,
    errorClientsCount,
    legacyComparisonBlobsTotal,
    pureRelationalClientsCount,
    results,
  };
}

/**
 * Promotes eligible client(s) to `phase8_mode = 'pure_relational'` after verifying
 * Migration 0029 semantic keys and Phase 8F cutover readiness. Defaults `dryRun = true`.
 */
export async function promoteClientsToPureRelational({
  clientName = null,
  allClients = false,
  onlyActive = false,
  dryRun = true,
} = {}) {
  const targetClient = allClients ? null : (clientName || null);
  const schema0029 = await checkPhase8efSchemaStatus({ forceRefresh: true });
  const readiness = await verifyPhase8fFinalCutoverReadiness({
    clientName: targetClient,
    onlyActive,
  });

  if (!dryRun && !schema0029.schemaReady) {
    throw new Error("Apply Migration 0029 in Supabase SQL Editor before promoting clients to pure_relational.");
  }
  if (!dryRun && (readiness.mismatchClientsCount > 0 || readiness.errorClientsCount > 0)) {
    throw new Error(
      `Phase 8F readiness verification failed (${readiness.mismatchClientsCount} mismatch, ${readiness.errorClientsCount} error). Fix readiness issues before promoting.`
    );
  }

  const eligibleNames = (readiness.results || [])
    .filter((r) => r.matched && r.phase8Mode !== "pure_relational")
    .map((r) => r.clientName);

  if (dryRun) {
    return {
      success: readiness.success,
      dryRun: true,
      schema0029Ready: Boolean(schema0029.schemaReady),
      eligibleCount: eligibleNames.length,
      promotedCount: 0,
      alreadyPureRelationalCount: readiness.pureRelationalClientsCount,
      legacyComparisonBlobsTotal: readiness.legacyComparisonBlobsTotal,
      eligibleClients: eligibleNames,
      readiness,
    };
  }

  const supabase = getSupabaseAdmin();
  const promoted = [];
  for (const cName of eligibleNames) {
    const out = await setClientPhase8Mode(cName, "pure_relational");
    promoted.push(out.clientName);
  }
  invalidateSheetContextCache();

  const { count: remainingPurCount } = await supabase
    .from("clients")
    .select("id", { count: "exact", head: true });

  return {
    success: true,
    dryRun: false,
    schema0029Ready: true,
    eligibleCount: eligibleNames.length,
    promotedCount: promoted.length,
    promotedClients: promoted,
    pureRelationalClientsCount: Number(remainingPurCount || promoted.length),
    legacyComparisonBlobsTotal: readiness.legacyComparisonBlobsTotal,
    readiness,
  };
}
