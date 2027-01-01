// @ts-check
/**
 * ============================================================================
 * PULSE PHASE 9.0: CANONICAL TYPED TENANT KEYINFO SERVICE
 * ============================================================================
 * Single canonical source of truth for typed tenant settings (`tenant_key_info`),
 * 36-month FY calendar math, UK payroll tax brackets (`KeyInfo!A77:T105`),
 * accounting/CRM mappings, KPI thresholds, and portal feature flags.
 *
 * Security invariants (`AGENTS.md` Rule 15):
 *   - Strictly server-only (`typeof window !== "undefined"` throws).
 *   - NEVER stores or extracts OAuth/Azure secrets (`R2:U3`, `X35`).
 *   - Guards all dynamic keys against prototype pollution (`PROTOTYPE_KEYS`).
 *   - Pre-Migration-0030 safe: degrades cleanly by projecting missing expanded
 *     fields from `pulse_financial_configs.client_key_info_grid` until
 *     `0030_phase9_0_foundation.sql` is applied in Supabase.
 * ============================================================================
 */

import path from "path";
import { formatCellForDisplay } from "./utils/sheetValueUtils.js";
import { CLIENT_KEY_INFO_STATIC_TEMPLATE } from "./sheetBridge/clientKeyInfoStaticTemplateData.js";
import { createBoundedMap, safeCloneCacheValue } from "../utils/boundedLruMap.js";
import {
  DEFAULT_STALE_PUSH_DAYS,
  parseStalePushDays,
  DEFAULT_POST_MONTH_END_ALERT_DAYS,
  parsePostMonthEndAlertDays,
  DEFAULT_AUTO_MATCH_DRAFTS,
  parseAutoMatchDrafts,
  DEFAULT_DIRECT_COST_VAT,
  parseDefaultDirectCostVat,
} from "../utils/helpers.js";
import { resolveExpectedPaymentDateMode } from "../utils/invoicePaymentDateEngine.js";
import { checkInvoiceTimingSchemaStatus } from "./invoiceTimingSchemaStatus.js";
import {
  applyDirectCostsV2ToKeyInfoGrid,
  checkDirectCostsV2SchemaStatus,
  DIRECT_COSTS_V2_TKI_COLUMNS,
  extractDirectCostsV2FromKeyInfoGrid,
  mirrorDirectCostsV2ToKeyInfoExtra,
  projectTenantKeyInfoDirectCostsV2,
} from "./directCostsV2SchemaStatus.js";
import { isWave10DirectCostsV2Active } from "./calcEngine/wave10DirectCostsVersion.js";
import { isSmartMatchingEnabled } from "../utils/matchingLearningEngine.js";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/tenantKeyInfoService.js must never run in browser code.");
}

export const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
export const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const MIGRATION_0030_PATH = path.join(
  process.cwd(),
  "supabase/migrations/0030_phase9_0_foundation.sql"
);

const EPOCH_OFFSET_DAYS = 25569;
const MONTHS_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const L1_KEY_INFO_TTL_MS = 60_000;
const SCHEMA_STATUS_TTL_MS = 60_000;

export const LEGACY_TENANT_KEY_INFO_COLUMNS = Object.freeze([
  "client_id",
  "client_name",
  "normalized_key",
  "fy_start_date",
  "revenue_or_income_mode",
  "direct_costs_mode",
  "accounting_tool",
  "crm_tool",
  "crm_drives",
  "primary_currency",
  "currency_symbol",
  "invoice_method",
  "contractor_categories",
  "passthrough_categories",
  "tracked_bank_accounts",
  "tracked_non_cash_accounts",
  "overhead_mappings",
  "product_lines",
  "lead_sources",
  "crm_field_mappings",
  "kpi_colour_rules",
  "tolerance_rules",
  "portal_feature_flags",
  "client_importrange_backup",
  "client_materialized_at",
  "updated_at",
]);

export const EXPANDED_TENANT_KEY_INFO_COLUMNS = Object.freeze([
  "corp_tax_deadline",
  "vat_quarters",
  "vat_payment_months",
  "vat_payment_scheme",
  "vat_rate",
  "tax_payment_method",
  "paye_cycle",
  "paye_quarterly_months",
  "use_gross_profit_method",
  "employment_allowance_eligible",
  "employment_allowance_amount",
  "cashflow_contractors_method",
  "personal_income_tax_managed",
  "hours_per_workday",
  "thousands_separator",
  "job_costing_style",
  "standard_charge_out_rate",
  "contractor_day_rate",
  "revenue_spread_method",
  "uneven_split",
  "no_end_date_retainer_months",
  "recharged_expenses_delivery_pct",
  "profit_share_pct",
  "profit_share_accrual",
  "profit_share_payment",
  "external_sheet_linking",
  "time_tool",
  "making_up_cos_pct",
  "start_month_pattern",
  "date_adjustment_rules",
  "payroll_tax_tables",
  "bank_account_details",
  "accounting_category_mappings",
  "chart_of_accounts",
  "pl_categories",
  "product_line_mappings",
  "standard_lead_sources",
  "lead_source_mappings",
  "crm_status_mappings",
  "crm_connection_config",
  "automation_config",
  "key_info_extra",
]);

export const HORIZON_TENANT_KEY_INFO_COLUMNS = Object.freeze([
  "sheet_fy_start_date",
  "fy_count",
  "extended_fy_meta",
]);

export const MONTHLY_36_BAND_COLS = Object.freeze([
  6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17,
  21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32,
  36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47,
]);

const MONTHLY_36_BAND_MAP = new Map(MONTHLY_36_BAND_COLS.map((col, idx) => [col, idx]));

const _tenantKeyInfoCache = createBoundedMap(150, {
  isExpired: (e) => !e || Date.now() >= e.expiresAt,
  cloneOnRead: true,
  freezeInTests: true,
});
let _schemaStatusCache = { value: null, expiresAt: 0 };
let _horizonSchemaStatusCache = { value: null, expiresAt: 0 };

function normalizeClientKeyLocal_(name) {
  return String(name || "").trim().toLowerCase().replace(/[^a-z0-9_-]/g, "_");
}

function colLetterToIdx0_(colLetter) {
  const clean = String(colLetter || "").trim().toUpperCase();
  if (!clean) return -1;
  let idx = 0;
  for (let i = 0; i < clean.length; i++) {
    const code = clean.charCodeAt(i);
    if (code < 65 || code > 90) return -1;
    idx = idx * 26 + (code - 64);
  }
  return idx - 1;
}

function getGridCellRaw_(grid, row1, colLetter) {
  if (!Array.isArray(grid)) return undefined;
  const r0 = row1 - 1;
  const c0 = colLetterToIdx0_(colLetter);
  if (r0 < 0 || c0 < 0 || r0 >= grid.length) return undefined;
  const row = grid[r0];
  if (!Array.isArray(row) || c0 >= row.length) return undefined;
  return row[c0];
}

function getGridCellStr_(grid, row1, colLetter, fallbackGrid = null) {
  let v = getGridCellRaw_(grid, row1, colLetter);
  if ((v === undefined || v === null || String(v).trim() === "") && Array.isArray(fallbackGrid)) {
    v = getGridCellRaw_(fallbackGrid, row1, colLetter);
  }
  if (v === undefined || v === null) return "";
  return String(v).trim();
}

export function parseNumberLoose(val, fallback = 0) {
  if (typeof val === "number") return Number.isFinite(val) ? val : fallback;
  if (val === undefined || val === null || val === "") return fallback;
  const s = String(val).trim();
  if (!s) return fallback;
  const isPercent = s.endsWith("%");
  const isParen = /^\(.*\)$/.test(s);
  const cleaned = s.replace(/[()%£$€,\s]/g, "");
  const n = Number(cleaned);
  if (!Number.isFinite(n)) return fallback;
  const signed = isParen ? -Math.abs(n) : n;
  return isPercent ? signed / 100 : signed;
}
const parseNumberLoose_ = parseNumberLoose;

export function parsePercentOrDecimal(val, fallback = 0) {
  if (typeof val === "number") {
    if (!Number.isFinite(val)) return fallback;
    return val;
  }
  const s = String(val ?? "").trim();
  if (!s) return fallback;
  if (s.endsWith("%")) {
    const n = parseNumberLoose_(s.slice(0, -1), NaN);
    return Number.isFinite(n) ? n / 100 : fallback;
  }
  const n = parseNumberLoose_(s, NaN);
  return Number.isFinite(n) ? n : fallback;
}
const parsePercentOrDecimal_ = parsePercentOrDecimal;

function getRangeCol_(grid, colLetter, startR1, endR1, fallbackGrid = null) {
  const out = [];
  for (let r = startR1; r <= endR1; r++) {
    const v = getGridCellStr_(grid, r, colLetter, fallbackGrid);
    if (v) out.push(v);
  }
  return out;
}

function getOpenEndedCol_(grid, colLetter, startR1, maxRows = 500, fallbackGrid = null) {
  const gLen = Array.isArray(grid) ? grid.length : 0;
  const fLen = Array.isArray(fallbackGrid) ? fallbackGrid.length : 0;
  const endR1 = Math.min(maxRows, Math.max(gLen, fLen, startR1));
  return getRangeCol_(grid, colLetter, startR1, endR1, fallbackGrid);
}

/**
 * Checks whether Migration 0030 columns exist in Supabase so runtime paths
 * degrade cleanly prior to DDL application.
 */
export async function checkPhase9FoundationSchemaStatus({ forceRefresh = false, supabase = null } = {}) {
  const now = Date.now();
  if (!forceRefresh && !supabase && _schemaStatusCache.value && now < _schemaStatusCache.expiresAt) {
    return _schemaStatusCache.value;
  }

  let sb = supabase;
  if (!sb) {
    const mod = await import("./supabaseClient.js");
    sb = mod.getSupabaseAdmin();
  }
  if (!sb) {
    return {
      schemaReady: false,
      clientsFlagReady: false,
      cashSemanticFormulaReady: false,
      tenantKeyInfoExpandedReady: false,
      migrationPath: MIGRATION_0030_PATH,
      missing: ["supabase_not_configured"],
    };
  }

  const probeCol = async (table, col) => {
    try {
      const { error } = await sb.from(table).select(col).limit(1);
      if (!error) return true;
      const msg = String(error.message || "").toLowerCase();
      if (msg.includes("does not exist") || msg.includes("column") || msg.includes("schema cache")) {
        return false;
      }
      return false;
    } catch {
      return false;
    }
  };

  const [cashSemanticFormulaReady, tenantKeyInfoExpandedReady] = await Promise.all([
    probeCol("pulse_cash_adjustments", "semantic_formula"),
    probeCol("tenant_key_info", "payroll_tax_tables"),
  ]);
  const clientsFlagReady = true;

  const missing = [];
  if (!cashSemanticFormulaReady) missing.push("pulse_cash_adjustments.semantic_formula");
  if (!tenantKeyInfoExpandedReady) missing.push("tenant_key_info.payroll_tax_tables");

  const status = {
    schemaReady: clientsFlagReady && cashSemanticFormulaReady && tenantKeyInfoExpandedReady,
    clientsFlagReady,
    cashSemanticFormulaReady,
    tenantKeyInfoExpandedReady,
    migrationPath: MIGRATION_0030_PATH,
    missing,
  };

  if (!supabase) {
    _schemaStatusCache = { value: status, expiresAt: now + SCHEMA_STATUS_TTL_MS };
  }
  return status;
}

/**
 * Checks whether Migration 0035 horizon/scenarios columns exist in Supabase
 * so runtime paths degrade cleanly via `key_info_extra` before DDL is applied.
 */
export async function checkHorizonSchemaStatus({ forceRefresh = false, supabase = null } = {}) {
  const now = Date.now();
  if (!forceRefresh && !supabase && _horizonSchemaStatusCache.value && now < _horizonSchemaStatusCache.expiresAt) {
    return _horizonSchemaStatusCache.value;
  }

  let sb = supabase;
  if (!sb) {
    try {
      const mod = await import("./supabaseClient.js");
      sb = mod.getSupabaseAdmin();
    } catch {
      sb = null;
    }
  }
  if (!sb) {
    return {
      schemaReady: false,
      tenantKeyInfoHorizonReady: false,
      statementsHorizonReady: false,
      vatHorizonReady: false,
      scenariosTableReady: false,
    };
  }

  const probeCol = async (table, col) => {
    try {
      const { error } = await sb.from(table).select(col).limit(1);
      return !error;
    } catch {
      return false;
    }
  };

  const [tenantKeyInfoHorizonReady, statementsHorizonReady, vatHorizonReady, scenariosTableReady] = await Promise.all([
    probeCol("tenant_key_info", "sheet_fy_start_date"),
    probeCol("pulse_financial_statements", "fy_months_by_index"),
    probeCol("pulse_vat_schedules", "fy_months_by_index"),
    probeCol("pulse_scenarios", "id"),
  ]);

  const status = {
    schemaReady: tenantKeyInfoHorizonReady && statementsHorizonReady && vatHorizonReady && scenariosTableReady,
    tenantKeyInfoHorizonReady,
    statementsHorizonReady,
    vatHorizonReady,
    scenariosTableReady,
  };

  if (!supabase) {
    _horizonSchemaStatusCache = { value: status, expiresAt: now + SCHEMA_STATUS_TTL_MS };
  }
  return status;
}

export function resetHorizonSchemaStatusCache() {
  _horizonSchemaStatusCache = { value: null, expiresAt: 0 };
}

/**
 * Converts a UTC year & 1-based month into a whole Excel/Sheets serial day number.
 */
export function ymdToExcelSerial(year, month1, day = 1) {
  const ms = Date.UTC(year, month1 - 1, day);
  return Math.round(ms / 86400000) + EPOCH_OFFSET_DAYS;
}

/**
 * Converts an Excel/Sheets serial number into `{ year, month1, day }` (UTC).
 */
export function excelSerialToYmd(serial) {
  const n = Number(serial);
  if (!Number.isFinite(n) || n < 1000) return null;
  const ms = Math.round((Math.floor(n) - EPOCH_OFFSET_DAYS) * 86400000);
  const dt = new Date(ms);
  if (Number.isNaN(dt.getTime())) return null;
  return {
    year: dt.getUTCFullYear(),
    month1: dt.getUTCMonth() + 1,
    day: dt.getUTCDate(),
  };
}

/**
 * Computes UK tax-year ending two-digit code matching KeyInfo!R77 & Salaries!P153:
 * `if(month <= 3, year, year + 1)` -> last 2 digits (e.g. Apr 2025..Mar 2026 => "26").
 */
export function getUkTaxYearCode(year, month1) {
  const taxYearEnd = month1 <= 3 ? year : year + 1;
  return String(taxYearEnd).slice(-2).padStart(2, "0");
}

/**
 * Parses `fyStartInput` (Excel serial, ISO date, `d-mmm-yy`, or `Mmm yy`)
 * and builds the canonical FY calendar (36 months / 3 FYs by default, or `12 * fyCount`).
 */
export function computeFyCalendar(fyStartInput, options = {}) {
  const rawFyCount = Number(options?.fyCount ?? 3);
  const validFyCount = Number.isInteger(rawFyCount) && rawFyCount >= 1 ? Math.min(15, rawFyCount) : 3;
  let year = null;
  let month1 = null;

  if (typeof fyStartInput === "number" && Number.isFinite(fyStartInput) && fyStartInput > 1000) {
    const ymd = excelSerialToYmd(fyStartInput);
    if (ymd) {
      year = ymd.year;
      month1 = ymd.month1;
    }
  } else if (fyStartInput !== undefined && fyStartInput !== null && String(fyStartInput).trim() !== "") {
    const s = String(fyStartInput).trim();
    if (/^\d{4,6}(\.\d+)?$/.test(s)) {
      const ymd = excelSerialToYmd(Number(s));
      if (ymd) {
        year = ymd.year;
        month1 = ymd.month1;
      }
    } else {
      const isoMatch = s.match(/^(\d{4})-(\d{1,2})(?:-(\d{1,2}))?/);
      if (isoMatch) {
        year = parseInt(isoMatch[1], 10);
        month1 = parseInt(isoMatch[2], 10);
      } else {
        const dmyMatch = s.match(/^(\d{1,2})[\s/\-]+([A-Za-z]{3,9})[\s/\-]+(\d{2,4})$/);
        const myMatch = s.match(/^([A-Za-z]{3,9})[\s'\-]+(\d{2,4})$/);
        const slashMatch = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);
        if (dmyMatch) {
          const mIdx = MONTHS_SHORT.findIndex((m) => m.toLowerCase() === dmyMatch[2].slice(0, 3).toLowerCase());
          let y = parseInt(dmyMatch[3], 10);
          if (y < 100) y += 2000;
          if (mIdx >= 0) {
            year = y;
            month1 = mIdx + 1;
          }
        } else if (myMatch) {
          const mIdx = MONTHS_SHORT.findIndex((m) => m.toLowerCase() === myMatch[1].slice(0, 3).toLowerCase());
          let y = parseInt(myMatch[2], 10);
          if (y < 100) y += 2000;
          if (mIdx >= 0) {
            year = y;
            month1 = mIdx + 1;
          }
        } else if (slashMatch) {
          const p1 = parseInt(slashMatch[1], 10);
          const p2 = parseInt(slashMatch[2], 10);
          let y = parseInt(slashMatch[3], 10);
          if (y < 100) y += 2000;
          // UK DD/MM/YYYY default
          if (p2 >= 1 && p2 <= 12) {
            year = y;
            month1 = p2;
          } else if (p1 >= 1 && p1 <= 12) {
            year = y;
            month1 = p1;
          }
        }
      }
    }
  }

  if (!Number.isInteger(year) || !Number.isInteger(month1) || month1 < 1 || month1 > 12) {
    return null;
  }

  const months = [];
  const monthByYm = new Map();
  const totalMonths = validFyCount * 12;
  for (let i = 0; i < totalMonths; i++) {
    const dt = new Date(Date.UTC(year, month1 - 1 + i, 1));
    const y = dt.getUTCFullYear();
    const m1 = dt.getUTCMonth() + 1;
    const ym = `${y}-${String(m1).padStart(2, "0")}`;
    const startSerial = ymdToExcelSerial(y, m1, 1);
    const nextDt = new Date(Date.UTC(y, m1, 0));
    const daysInMonth = nextDt.getUTCDate();
    const endSerial = ymdToExcelSerial(y, m1, daysInMonth);
    const label = `${MONTHS_SHORT[m1 - 1]} ${String(y).slice(-2)}`;
    const entry = {
      index: i,
      fyIndex: Math.floor(i / 12) + 1,
      monthInFy: (i % 12) + 1,
      year: y,
      month1: m1,
      ym,
      daysInMonth,
      startSerial,
      endSerial,
      label,
      ukTaxYearCode: getUkTaxYearCode(y, m1),
    };
    months.push(entry);
    monthByYm.set(ym, entry);
  }

  return {
    fyStartSerial: ymdToExcelSerial(year, month1, 1),
    fyStartIso: `${year}-${String(month1).padStart(2, "0")}-01`,
    fyStartYm: `${year}-${String(month1).padStart(2, "0")}`,
    fyStartYear: year,
    fyStartMonth1: month1,
    fyCount: validFyCount,
    months,
    monthByYm,
  };
}

/**
 * Computes the continuous forward horizon FY count (`minFyCount..maxFyCount`) so
 * Pulse always exposes Current FY + `forwardYearsAfterCurrent` future FYs (default 4 => 5 forward years).
 */
export function computeRollingHorizonFyCount(
  fyStartInput,
  { now = new Date(), forwardYearsAfterCurrent = 4, minFyCount = 3, maxFyCount = 12 } = {}
) {
  const baseCal = computeFyCalendar(fyStartInput, { fyCount: 1 });
  if (!baseCal) return minFyCount;

  const refDate = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  const nowYear = refDate.getUTCFullYear();
  const nowMonth1 = refDate.getUTCMonth() + 1;
  const monthsSinceStart = (nowYear - baseCal.fyStartYear) * 12 + (nowMonth1 - baseCal.fyStartMonth1);
  const currentFyIdx = Math.max(0, Math.floor(monthsSinceStart / 12));
  const needed = currentFyIdx + 1 + Math.max(0, Number(forwardYearsAfterCurrent) || 0);
  return Math.min(maxFyCount, Math.max(minFyCount, needed));
}

/**
 * Resolves the Google Sheet's active 3-FY window start date (`sheet_fy_start_date`),
 * falling back to `key_info_extra.sheet_fy_start_date` and then Pulse's origin `fy_start_date`.
 */
export function resolveSheetFyStartDate(tki = {}) {
  const rawSheet =
    tki?.sheet_fy_start_date ||
    tki?.key_info_extra?.sheet_fy_start_date ||
    "";
  const cleanSheet = String(rawSheet).trim();
  if (cleanSheet) return cleanSheet;
  return String(tki?.fy_start_date ?? "").trim();
}

/**
 * Builds both coordinated FY calendars from `tenantKeyInfo`:
 *   - `pulseFyCalendar`: continuous horizon from Pulse origin `fy_start_date` across `fyCount` FYs
 *   - `bridgeFyCalendar`: Google Sheet's active 3-FY window anchored at `sheet_fy_start_date`
 *   - `bridgeOffsetYears`: integer FY offset of the Sheet Bridge window within `pulseFyCalendar`
 */
export function computeDualFyCalendars(
  tki = {},
  { now = new Date(), forwardYearsAfterCurrent = 4, minFyCount = 3, maxFyCount = 12 } = {}
) {
  const pulseStartInput = tki?.fy_start_date ?? tki?.key_info_extra?.fyStartSerial ?? "";
  const storedFyCount = Number(tki?.fy_count || tki?.key_info_extra?.fy_count || minFyCount);
  const rollingNeeded = computeRollingHorizonFyCount(pulseStartInput, {
    now,
    forwardYearsAfterCurrent,
    minFyCount,
    maxFyCount,
  });

  const basePulse = computeFyCalendar(pulseStartInput, { fyCount: 1 });
  const sheetStartInput = resolveSheetFyStartDate(tki) || pulseStartInput;
  let bridgeCal = computeFyCalendar(sheetStartInput, { fyCount: 3 });

  let bridgeOffsetYears = 0;
  if (basePulse && bridgeCal) {
    const diffMonths =
      (bridgeCal.fyStartYear - basePulse.fyStartYear) * 12 +
      (bridgeCal.fyStartMonth1 - basePulse.fyStartMonth1);
    if (diffMonths >= 0 && diffMonths % 12 === 0) {
      bridgeOffsetYears = Math.min(maxFyCount - 3, Math.floor(diffMonths / 12));
    } else {
      bridgeCal = computeFyCalendar(pulseStartInput, { fyCount: 3 });
      bridgeOffsetYears = 0;
    }
  } else if (basePulse) {
    bridgeCal = computeFyCalendar(pulseStartInput, { fyCount: 3 });
  }

  const fyCount = Math.min(
    maxFyCount,
    Math.max(
      minFyCount,
      Number.isInteger(storedFyCount) ? storedFyCount : minFyCount,
      rollingNeeded,
      bridgeOffsetYears + 3
    )
  );
  const pulseFyCalendar = basePulse ? computeFyCalendar(pulseStartInput, { fyCount }) : null;

  return {
    pulseFyCalendar,
    bridgeFyCalendar: bridgeCal,
    fyCount: pulseFyCalendar?.fyCount || fyCount,
    bridgeOffsetYears,
  };
}

/**
 * Converts a `"YYYY-MM"` period key to a 0-based Cash column index (`1..36`, B..AK),
 * or `-1` if not found in the 36-month calendar window.
 */
export function monthYmToCashColIdx(ym, fyCalendar) {
  if (!ym || !fyCalendar?.monthByYm) return -1;
  const entry = fyCalendar.monthByYm.get(String(ym).trim());
  if (!entry || entry.index < 0 || entry.index >= 36) return -1;
  return entry.index + 1;
}

/**
 * Converts a 0-based Cash column index (`1..36`, B..AK) to `"YYYY-MM"`.
 */
export function cashColIdxToYm(colIdx, fyCalendar) {
  const c = Number(colIdx);
  if (!Number.isInteger(c) || c < 1 || c > 36 || !fyCalendar?.months) return "";
  return fyCalendar.months[c - 1]?.ym || "";
}

/**
 * Maps a 0-based Outgoings/Budget/Performance/Dashboard monthly column index
 * (`6..17`, `21..32`, `36..47`) to `"YYYY-MM"`, or `""`.
 */
export function monthlyTabColIdxToYm(colIdx, fyCalendar) {
  const mIdx = MONTHLY_36_BAND_MAP.get(Number(colIdx));
  if (mIdx === undefined || !fyCalendar?.months) return "";
  return fyCalendar.months[mIdx]?.ym || "";
}

/**
 * Maps a `"YYYY-MM"` period key to its 0-based Outgoings/Budget/Performance/Dashboard
 * column index (`6..17`, `21..32`, `36..47`), or `-1`.
 */
export function ymToMonthlyTabColIdx(ym, fyCalendar) {
  if (!ym || !fyCalendar?.monthByYm) return -1;
  const entry = fyCalendar.monthByYm.get(String(ym).trim());
  if (!entry) return -1;
  return MONTHLY_36_BAND_COLS[entry.index] ?? -1;
}

/**
 * Extracts UK NIC, Student Loan, Pension, and PAYE tables from `KeyInfo!A77:T105`
 * dynamically by header token (`26a/26b/26c`, `27a/27b/27c`, ...).
 */
export function extractPayrollTaxTablesFromKeyInfoGrid(grid, fallbackGrid = null) {
  const source = Array.isArray(grid) && grid.length > 76 ? grid : fallbackGrid;
  if (!Array.isArray(source)) return {};

  let headerRowIdx = -1;
  const columnsByYear = new Map();

  for (let r0 = 74; r0 < Math.min(source.length, 85); r0++) {
    const row = Array.isArray(source[r0]) ? source[r0] : [];
    const found = new Map();
    for (let c0 = 1; c0 < Math.min(row.length, 30); c0++) {
      const token = String(row[c0] ?? "").trim();
      const m = token.match(/^(\d{2})([abc])$/i);
      if (!m) continue;
      const yrCode = m[1];
      const sub = m[2].toLowerCase();
      if (PROTOTYPE_KEYS.has(yrCode)) continue;
      if (!found.has(yrCode)) found.set(yrCode, {});
      found.get(yrCode)[sub] = c0;
    }
    if (found.size > 0) {
      headerRowIdx = r0;
      for (const [yrCode, cols] of found.entries()) {
        columnsByYear.set(yrCode, cols);
      }
      break;
    }
  }

  if (headerRowIdx < 0 || columnsByYear.size === 0) return {};

  // Offsets inside the KeyInfo!$A$77:$T$105 block are 1-based row offsets from row 77 (index(range, offset, match)):
  // Offset 1 = headerRowIdx (r77) -> index offset k means grid r0 = headerRowIdx + (k - 1)
  const readOffset = (k, colIdx) => {
    if (colIdx === undefined || colIdx < 0) return 0;
    const r0 = headerRowIdx + (k - 1);
    const val = source[r0]?.[colIdx];
    const altVal =
      (val === undefined || val === null || val === "") && Array.isArray(fallbackGrid)
        ? fallbackGrid[r0]?.[colIdx]
        : val;
    return parsePercentOrDecimal_(altVal, 0);
  };

  const result = {};
  for (const [yrCode, cols] of columnsByYear.entries()) {
    if (PROTOTYPE_KEYS.has(yrCode)) continue;
    const a = cols.a;
    const b = cols.b;
    const c = cols.c;
    result[yrCode] = {
      eeNicPrimaryThreshold: readOffset(3, a),
      eeNicUel: readOffset(4, a),
      eeNicRateMain: readOffset(4, b),
      eeNicMaxMain: readOffset(4, c),
      eeNicRateAboveUel: readOffset(5, b),
      erNicSecondaryThreshold: readOffset(7, a),
      erNicRateAboveSt: readOffset(8, b),
      studentLoanThreshold: readOffset(11, a),
      studentLoanRate: readOffset(11, b),
      pensionMinThreshold: readOffset(14, a),
      pensionMaxThreshold: readOffset(15, a),
      pensionEeRate: readOffset(16, b),
      pensionErRate: readOffset(17, b),
      payePersonalAllowance: readOffset(20, a),
      payeBasicLimit: readOffset(21, a),
      payeBasicRate: readOffset(21, b),
      payeBasicTaxMax: readOffset(21, c),
      payeHigherLimit: readOffset(22, a),
      payeHigherRate: readOffset(22, b),
      payeHigherTaxMax: readOffset(22, c),
      payeAdditionalRate: readOffset(23, b),
      payeTaperStart: readOffset(24, a),
      payeTaperEnd: readOffset(25, a),
      payeTaperMaxReduction: readOffset(25, c),
      payeTaperRate: readOffset(26, a),
    };
  }

  return result;
}

/**
 * Extracts KPI colouring rules (`KeyInfo!A120:B140`) cleanly without any formula leakage.
 */
function extractKpiColourRules_(grid, fallbackGrid = null) {
  return {
    grossProfit: {
      greenAbove: getGridCellRaw_(grid, 123, "B") ?? getGridCellRaw_(fallbackGrid, 123, "B") ?? "",
      orangeAbove: getGridCellRaw_(grid, 124, "B") ?? getGridCellRaw_(fallbackGrid, 124, "B") ?? "",
    },
    overheads: {
      redAbove: getGridCellRaw_(grid, 128, "B") ?? getGridCellRaw_(fallbackGrid, 128, "B") ?? "",
      greenAbove: getGridCellRaw_(grid, 129, "B") ?? getGridCellRaw_(fallbackGrid, 129, "B") ?? "",
    },
    operatingProfit: {
      greenAbove: getGridCellRaw_(grid, 133, "B") ?? getGridCellRaw_(fallbackGrid, 133, "B") ?? "",
      orangeAbove: getGridCellRaw_(grid, 134, "B") ?? getGridCellRaw_(fallbackGrid, 134, "B") ?? "",
    },
    staffCostsRatio: {
      redAbove: getGridCellRaw_(grid, 138, "B") ?? getGridCellRaw_(fallbackGrid, 138, "B") ?? "",
      orangeAbove: getGridCellRaw_(grid, 139, "B") ?? getGridCellRaw_(fallbackGrid, 139, "B") ?? "",
      greenAbove: getGridCellRaw_(grid, 140, "B") ?? getGridCellRaw_(fallbackGrid, 140, "B") ?? "",
    },
  };
}

/**
 * Extracts non-secret KeyInfo & DataChgAlert configuration from 2D grids into the
 * complete canonical typed `tenant_key_info` record.
 * NEVER extracts OAuth client secrets (`R2:U3`) or Azure client secret (`X35`).
 */
export function extractTypedKeyInfoFromGrids({
  clientId = null,
  clientName = "",
  normalizedKey = "",
  masterKeyInfoGrid = null,
  clientKeyInfoGrid = null,
  dataChgAlertGrid = null,
  outgoingsA112 = null,
  invAppListF1 = null,
  crmListRow2 = null,
  existingTenantKeyInfo = null,
  preserveMasterOnlyFields = false,
} = {}) {
  const primary = Array.isArray(clientKeyInfoGrid) && clientKeyInfoGrid.length > 0 ? clientKeyInfoGrid : masterKeyInfoGrid;
  const fallback =
    Array.isArray(clientKeyInfoGrid) && clientKeyInfoGrid.length > 0 && Array.isArray(masterKeyInfoGrid)
      ? masterKeyInfoGrid
      : null;
  const hasAnyGrid = Array.isArray(primary) && primary.length > 0;
  const extractMasterFields = hasAnyGrid && !preserveMasterOnlyFields;
  const hasMasterGrid = Array.isArray(masterKeyInfoGrid) && masterKeyInfoGrid.length > 0;
  const masterGrid = hasMasterGrid ? masterKeyInfoGrid : primary;
  const mCell = (r1, col) => (hasAnyGrid ? getGridCellStr_(masterGrid, r1, col, null) : "");
  const existing = existingTenantKeyInfo || {};
  const existingExtra =
    existing.key_info_extra && typeof existing.key_info_extra === "object" ? existing.key_info_extra : {};

  const cell = (r1, col) => (hasAnyGrid ? getGridCellStr_(primary, r1, col, fallback) : "");
  const rawCell = (r1, col) => {
    if (!hasAnyGrid) return undefined;
    const v = getGridCellRaw_(primary, r1, col);
    if ((v === undefined || v === null || v === "") && fallback) {
      return getGridCellRaw_(fallback, r1, col);
    }
    return v;
  };

  // FY Start date display + serial
  const rawFyStart = rawCell(2, "B");
  const formattedFyStart = hasAnyGrid
    ? formatCellForDisplay("master", "KeyInfo", 1, 1, rawFyStart, primary) || cell(2, "B")
    : "";
  const fyStartDate = formattedFyStart || existing.fy_start_date || "";

  const revenueFocus = cell(15, "B") || existing.revenue_or_income_mode || "Revenue";
  const dcV2Parsed = extractDirectCostsV2FromKeyInfoGrid(primary, fallback, existing, getGridCellStr_, getGridCellRaw_, parsePercentOrDecimal_);
  const directCostsMode = dcV2Parsed.direct_costs_mode;

  const trackedBankAccounts = [];
  const bankAccountDetails = [];
  if (extractMasterFields) {
    for (let r1 = 12; r1 <= 21; r1++) {
      const name = mCell(r1, "H");
      const id = mCell(r1, "I");
      if (name && !name.toLowerCase().includes("non-cash") && !name.endsWith(":")) {
        trackedBankAccounts.push(name);
        bankAccountDetails.push({ name, id });
      }
    }
  }

  const nonCashAccounts = [];
  if (extractMasterFields) {
    for (let r1 = 23; r1 <= 28; r1++) {
      const name = mCell(r1, "H");
      const id = mCell(r1, "I");
      if (name && !name.toLowerCase().includes("non-cash") && !name.endsWith(":")) {
        nonCashAccounts.push({ name, id });
      }
    }
  }

  const overheadMappings = [];
  if (extractMasterFields) {
    const maxOhRow = Math.min(masterGrid?.length || 0, 210);
    for (let r1 = 2; r1 <= maxOhRow; r1++) {
      const plCategory = mCell(r1, "AZ");
      const outgoingsCategory = mCell(r1, "BA");
      if (plCategory || outgoingsCategory) {
        overheadMappings.push({ row: r1, plCategory, outgoingsCategory });
      }
    }
  }

  const baSlice = (startR1, endR1) => (extractMasterFields ? getRangeCol_(masterGrid, "BA", startR1, endR1, null) : []);
  const accountingCategoryMappings = extractMasterFields
    ? {
      revenue: baSlice(2, 17),
      cosStaffCosts: baSlice(19, 28),
      nonCosStaffCosts: baSlice(35, 43),
      corporationTax: baSlice(50, 52),
      depreciation: baSlice(54, 56),
      otherCostOfSale: baSlice(59, 78),
      nonOperatingIncome: baSlice(81, 93),
      nonOperatingExpenses: baSlice(101, 110),
      ignore: baSlice(128, 180),
    }
    : existing.accounting_category_mappings || {};

  const productLineMappings = [];
  if (extractMasterFields) {
    for (let r1 = 23; r1 <= 62; r1++) {
      const crmProductLine = mCell(r1, "E");
      const mappedTo = mCell(r1, "F");
      if (crmProductLine || mappedTo) {
        productLineMappings.push({ crmProductLine, mappedTo });
      }
    }
  }

  const leadSourceMappings = [];
  if (extractMasterFields) {
    for (let r1 = 32; r1 <= 75; r1++) {
      const crmSource = mCell(r1, "I");
      const mappedTo = mCell(r1, "J");
      if (crmSource || mappedTo) {
        leadSourceMappings.push({ crmSource, mappedTo });
      }
    }
  }

  const crmStatusMappings = [];
  if (extractMasterFields) {
    for (let r1 = 32; r1 <= 75; r1++) {
      const status = mCell(r1, "L");
      if (status) {
        crmStatusMappings.push({
          status,
          likelihood: mCell(r1, "M"),
          startDateRule: mCell(r1, "N"),
        });
      }
    }
  }

  // Strictly NON-SECRET CRM connection params (`X11:X41` skipping `X35` `azureClientSecret`)
  const rawX11 = mCell(11, "X");
  const rawX14 = mCell(14, "X");
  const isX14LegacyUrl =
    Boolean(rawX14) &&
    !/^\d{1,4}$/.test(rawX14) &&
    (rawX14.includes("docs.google.com") || /^[A-Za-z0-9_-]{15,120}$/.test(rawX14));
  const crmConnectionConfig = extractMasterFields
    ? {
      ...(existing.crm_connection_config || {}),
      googleSheetUrl: rawX11 || (isX14LegacyUrl ? rawX14 : ""),
      googleSheetTab: mCell(12, "X") || mCell(15, "X"),
      googleSheetKeyHeaders: mCell(13, "X"),
      googleSheetHeaderRow: /^\d{1,4}$/.test(rawX14) ? rawX14 : "1",
      clickUpListId: mCell(16, "X"),
      clickUpViewId: mCell(17, "X"),
      mondayBoardId: mCell(24, "X"),
      excel: {
        azureTenantId: mCell(33, "X"),
        azureClientId: mCell(34, "X"),
        hasAzureClientSecret: Boolean(mCell(35, "X")) || Boolean(existing.crm_connection_config?.excel?.hasAzureClientSecret),
        driveId: mCell(36, "X"),
        fileId: mCell(37, "X"),
        worksheetName: mCell(38, "X"),
        range: mCell(39, "X"),
        columnRow: mCell(40, "X"),
        keyHeaders: mCell(41, "X"),
      },
    }
    : existing.crm_connection_config || {};

  // Portal feature flags (`KeyInfo!B143:B148` + DB-only portal flags)
  const existingPortalFlags = existing.portal_feature_flags || {};
  const portalFeatureFlags = hasAnyGrid
    ? {
      ...existingPortalFlags,
      showStaffCostsRatio: cell(143, "B") || existingPortalFlags.showStaffCostsRatio || "Yes",
      showCashMenu: cell(144, "B") || existingPortalFlags.showCashMenu || "Yes",
      showBudget: cell(145, "B") || existingPortalFlags.showBudget || "Yes",
      showCashflowChart: cell(146, "B") || existingPortalFlags.showCashflowChart || "Yes",
      showLast12MonthsChart: cell(147, "B") || existingPortalFlags.showLast12MonthsChart || "Yes",
      showTrendlines: cell(148, "B") || existingPortalFlags.showTrendlines || "Yes",
      showLeadSourceAnalysis:
        String(existingPortalFlags.showLeadSourceAnalysis || "No").trim().toLowerCase() === "yes" ? "Yes" : "No",
      showTaxes:
        String(existingPortalFlags.showTaxes || "No").trim().toLowerCase() === "yes" ? "Yes" : "No",
      showExpansionBreakdowns:
        String(existingPortalFlags.showExpansionBreakdowns || "Yes").trim().toLowerCase() === "no" ? "No" : "Yes",
    }
    : existingPortalFlags;

  // Automation & DataChgAlert rules (when `dataChgAlertGrid` supplied, else preserve existing)
  let automationConfig = existing.automation_config || {};
  if (Array.isArray(dataChgAlertGrid) && dataChgAlertGrid.length > 0) {
    const dca = (r1, col) => getGridCellStr_(dataChgAlertGrid, r1, col);
    const parseRuleBlock = (startR1, count, c0Name, c0Gas, c0Pma) => {
      const rules = [];
      for (let r1 = startR1; r1 < startR1 + count; r1++) {
        const label = dca(r1, c0Name);
        if (label) {
          rules.push({
            label,
            gasAction: dca(r1, c0Gas) || "Include",
            pmaAction: dca(r1, c0Pma) || "Include",
          });
        }
      }
      return rules;
    };
    automationConfig = {
      ...automationConfig,
      postMonthEndAlertDays: String(parsePostMonthEndAlertDays(automationConfig.postMonthEndAlertDays, DEFAULT_POST_MONTH_END_ALERT_DAYS)),
      smartMatchingEnabled: isSmartMatchingEnabled(automationConfig),
      frequencies: {
        invoices: dca(2, "Y"),
        crm: dca(3, "Y"),
        expenses: dca(4, "Y"),
      },
      invoices: {
        monthsToCompare: dca(32, "B") || "6",
        monthsForOthers: dca(33, "B") || "6",
        handlingMethod: dca(39, "D") || "Look for slot",
        monthTolerance: dca(39, "F") || "0",
        includeHalfThird: dca(39, "H") || "Yes",
        defaultProjectInvoiceDetails: dca(50, "B") || "50-50",
        defaultRetainerInvoiceDate: dca(51, "B") || "28",
        defaultDaysToPay: dca(52, "B") || "30",
        updateDaysToPayNewMonth: dca(47, "B") || "Yes",
        createInvoiceRowsRetainers: dca(48, "B") || "Yes",
        stalePushDays: String(parseStalePushDays(automationConfig.invoices?.stalePushDays, DEFAULT_STALE_PUSH_DAYS)),
        autoMatchDrafts: parseAutoMatchDrafts(automationConfig.invoices?.autoMatchDrafts, DEFAULT_AUTO_MATCH_DRAFTS),
        expectedPaymentDateMode: resolveExpectedPaymentDateMode(automationConfig.invoices || {}),
        discrepancies: {
          missingInvoice: dca(39, "B") || "Include",
          clientMismatch: dca(40, "B") || "Include",
          invAmtMismatch: dca(41, "B") || "Include",
          sentDateMismatch: dca(42, "B") || "Include",
          duplicateInvNo: dca(43, "B") || "Ignore",
          fullyPaidMismatch: dca(44, "B") || "Include",
          statusMismatch: dca(45, "B") || "Include",
          selectDuplicateOverride: dca(46, "B") || "Yes",
        },
      },
      expenses: {
        monthsToCompare: dca(101, "B") || "6",
        monthsForOthers: dca(102, "B") || "6",
        defaultDirectCostDetails: dca(105, "B") || "50-50",
        defaultRetainerExpenseDate: dca(106, "B") || "28",
        handlingMethod: dca(111, "H") || "Look for slot",
        monthTolerance: dca(111, "J") || "0",
        stalePushDays: String(parseStalePushDays(automationConfig.expenses?.stalePushDays, DEFAULT_STALE_PUSH_DAYS)),
        defaultDirectCostVat: parseDefaultDirectCostVat(automationConfig.expenses?.defaultDirectCostVat, DEFAULT_DIRECT_COST_VAT),
        discrepancies: {
          missingCost: dca(111, "B") || "Include",
          duplicateAppId: dca(112, "B") || "Ignore",
          descrMismatch: dca(113, "B") || "Include",
          amountMismatch: dca(114, "B") || "Include",
          vatMismatch: dca(115, "B") || "Include",
          recDateMismatch: dca(116, "B") || "Include",
          payDateMismatch: dca(117, "B") || "Include",
          statusMismatch: dca(118, "B") || "Include",
        },
      },
      crm: {
        monthsToCompare: dca(55, "B") || "6",
        monthsForOthers: dca(56, "B") || "6",
        pipelineAddJobsToConf: dca(82, "B") || "Yes",
        rules: {
          dashPipe: parseRuleBlock(59, 8, "A", "B", "C"),
          dashConf: parseRuleBlock(59, 8, "D", "E", "F"),
          crmPipe: parseRuleBlock(72, 8, "A", "B", "C"),
          crmConf: parseRuleBlock(72, 8, "D", "E", "F"),
        },
      },
    };
  }
  if (invAppListF1 !== null && invAppListF1 !== undefined) {
    automationConfig = { ...automationConfig, invoiceNumberFormatting: String(invAppListF1 || "StripPre").trim() };
  }
  let crmFieldMappings =
    existing.crm_field_mappings && typeof existing.crm_field_mappings === "object"
      ? existing.crm_field_mappings
      : {};
  if (Array.isArray(crmListRow2)) {
    const parsedFields = {};
    for (let i = 0; i < CRM_LIST_FIELD_KEYS_ORDER.length; i++) {
      const fKey = CRM_LIST_FIELD_KEYS_ORDER[i];
      parsedFields[fKey] = {
        crmField: String(crmListRow2[27 + i] ?? "").trim(),
        formatRule: String(crmListRow2[i] ?? "").trim(),
      };
    }
    crmFieldMappings = parsedFields;
    automationConfig = {
      ...automationConfig,
      crmJobDefinitions: {
        confirmedLikelihood: String(crmListRow2[107] ?? "").trim(),
        confirmedStatus: String(crmListRow2[109] ?? "").trim(),
        confirmedOperator: String(crmListRow2[111] ?? "Or").trim() || "Or",
        pipelineExcludedStatuses: String(crmListRow2[134] ?? "").trim(),
      },
    };
  } else if (crmListRow2 && typeof crmListRow2 === "object") {
    if (crmListRow2.crmFieldMappings && typeof crmListRow2.crmFieldMappings === "object") {
      crmFieldMappings = crmListRow2.crmFieldMappings;
    }
    automationConfig = {
      ...automationConfig,
      crmJobDefinitions: crmListRow2.crmJobDefinitions || crmListRow2,
    };
  }

  const hasPopulatedTaxTables_ = (tbls) =>
    Boolean(
      tbls &&
      typeof tbls === "object" &&
      Object.values(tbls).some(
        (yr) =>
          yr &&
          typeof yr === "object" &&
          Object.values(yr).some((v) => typeof v === "number" && Number.isFinite(v) && v !== 0)
      )
    );
  const hasMasterTaxGrid = Array.isArray(masterKeyInfoGrid) && masterKeyInfoGrid.length > 76;
  const hasClientTaxGrid = Array.isArray(clientKeyInfoGrid) && clientKeyInfoGrid.length > 76;
  const masterTaxTables = hasMasterTaxGrid ? extractPayrollTaxTablesFromKeyInfoGrid(masterKeyInfoGrid, null) : {};
  const clientTaxTables = hasClientTaxGrid ? extractPayrollTaxTablesFromKeyInfoGrid(clientKeyInfoGrid, null) : {};
  // Both Master and Client use canonical unrounded UK payroll tax tables (`KeyInfo!A77:S105`);
  // when Master carries populated unrounded tables, prefer Master over stale rounded Client grids.
  const parsedTaxTables = hasPopulatedTaxTables_(masterTaxTables)
    ? masterTaxTables
    : hasPopulatedTaxTables_(clientTaxTables)
      ? clientTaxTables
      : hasAnyGrid
        ? extractPayrollTaxTablesFromKeyInfoGrid(primary, fallback)
        : {};
  const payrollTaxTables =
    Object.keys(parsedTaxTables).length > 0 ? parsedTaxTables : existing.payroll_tax_tables || {};

  const sheetStdLeads = hasAnyGrid ? getRangeCol_(primary, "G", 32, 60, fallback) : [];
  const standardLeadSources = hasAnyGrid
    ? preserveMasterOnlyFields
      ? [
          ...(sheetStdLeads.length > 0 ? sheetStdLeads : (existing.standard_lead_sources || []).slice(0, 29)),
          ...(Array.isArray(existing.standard_lead_sources) ? existing.standard_lead_sources.slice(29) : []),
        ]
      : sheetStdLeads
    : existing.standard_lead_sources || [];
  const sheetClientLeads = hasAnyGrid ? getRangeCol_(primary, "G", 63, 72, fallback) : [];
  const existingClientLeads = Array.isArray(existingExtra.clientLeadSources)
    ? existingExtra.clientLeadSources
    : [];
  const clientLeadSources = hasAnyGrid
    ? preserveMasterOnlyFields
      ? [
          ...(sheetClientLeads.length > 0 ? sheetClientLeads : existingClientLeads.slice(0, 10)),
          ...existingClientLeads.slice(10),
        ]
      : sheetClientLeads
    : existingClientLeads;
  const combinedLeadSources = hasAnyGrid
    ? [...standardLeadSources, ...clientLeadSources]
    : existing.lead_sources || [];

  const rawRechargedPct = rawCell(21, "D");
  const rechargedDeliveryPct =
    rawRechargedPct === undefined || rawRechargedPct === ""
      ? existing.recharged_expenses_delivery_pct ?? 1
      : parsePercentOrDecimal_(rawRechargedPct, 1);

  const rawOutgoingsA112 =
    outgoingsA112 !== null && outgoingsA112 !== undefined
      ? parsePercentOrDecimal_(outgoingsA112, 0)
      : existing.making_up_cos_pct ?? 0;

  const extractedKpi = hasAnyGrid ? extractKpiColourRules_(primary, fallback) : null;
  const hasExtractedKpi = Boolean(
    extractedKpi &&
    ((extractedKpi.grossProfit?.greenAbove !== undefined && extractedKpi.grossProfit?.greenAbove !== "") ||
      (extractedKpi.overheads?.redAbove !== undefined && extractedKpi.overheads?.redAbove !== "") ||
      (extractedKpi.operatingProfit?.greenAbove !== undefined && extractedKpi.operatingProfit?.greenAbove !== "") ||
      (extractedKpi.staffCostsRatio?.redAbove !== undefined && extractedKpi.staffCostsRatio?.redAbove !== ""))
  );
  const existingHasKpi = Boolean(
    existing.kpi_colour_rules &&
    typeof existing.kpi_colour_rules === "object" &&
    (Array.isArray(existing.kpi_colour_rules)
      ? existing.kpi_colour_rules.some((v) => v !== "" && v !== null && v !== undefined)
      : Object.keys(existing.kpi_colour_rules).length > 0)
  );
  const hasRaw = (r1, cLetter) => {
    const v = rawCell(r1, cLetter);
    return v !== undefined && v !== null && String(v).trim() !== "";
  };

  return {
    client_id: clientId || existing.client_id || null,
    client_name: clientName || existing.client_name || "",
    normalized_key: normalizedKey || existing.normalized_key || normalizeClientKeyLocal_(clientName || existing.client_name),
    fy_start_date: fyStartDate,
    revenue_or_income_mode: revenueFocus,
    direct_costs_mode: directCostsMode,
    accounting_tool: mCell(4, "Q") || existing.accounting_tool || "None",
    crm_tool: mCell(8, "Q") || existing.crm_tool || "None",
    crm_drives: mCell(9, "Q") || existing.crm_drives || "NA",
    primary_currency: cell(17, "B") || existing.primary_currency || "GBP",
    currency_symbol: cell(4, "D") || existing.currency_symbol || "£",
    invoice_method: cell(8, "F") || existing.invoice_method || "Whole",
    contractor_categories: extractMasterFields
      ? getRangeCol_(masterGrid, "AT", 4, 22, null)
      : existing.contractor_categories || [],
    passthrough_categories: extractMasterFields
      ? getRangeCol_(masterGrid, "AT", 24, 40, null)
      : existing.passthrough_categories || [],
    tracked_bank_accounts: extractMasterFields ? trackedBankAccounts : existing.tracked_bank_accounts || [],
    tracked_non_cash_accounts: extractMasterFields ? nonCashAccounts : existing.tracked_non_cash_accounts || [],
    overhead_mappings: extractMasterFields ? overheadMappings : existing.overhead_mappings || [],
    product_lines: (() => {
      if (!hasAnyGrid) return existing.product_lines || [];
      const sheetPls = getRangeCol_(primary, "B", 23, 37, fallback);
      if (preserveMasterOnlyFields) {
        if (sheetPls.length === 0) return existing.product_lines || [];
        return [
          ...sheetPls,
          ...(Array.isArray(existing.product_lines) ? existing.product_lines.slice(15) : []),
        ];
      }
      return sheetPls;
    })(),
    lead_sources: combinedLeadSources,
    crm_field_mappings: crmFieldMappings,
    kpi_colour_rules:
      hasAnyGrid && (!preserveMasterOnlyFields || hasExtractedKpi || !existingHasKpi)
        ? extractedKpi
        : existing.kpi_colour_rules || {},
    tolerance_rules: existing.tolerance_rules || {},
    portal_feature_flags: portalFeatureFlags,
    client_importrange_backup: existing.client_importrange_backup || {},
    client_materialized_at: existing.client_materialized_at || null,
    // Expanded Stage 9.0 columns
    corp_tax_deadline:
      hasAnyGrid && (!preserveMasterOnlyFields || hasRaw(4, "B"))
        ? formatCellForDisplay("master", "KeyInfo", 3, 1, rawCell(4, "B"), primary) || cell(4, "B")
        : existing.corp_tax_deadline || "",
    vat_quarters: cell(6, "B") || existing.vat_quarters || "",
    vat_payment_months: cell(7, "B") || existing.vat_payment_months || "",
    vat_payment_scheme: cell(8, "B") || existing.vat_payment_scheme || "Accrual",
    vat_rate:
      hasAnyGrid && (!preserveMasterOnlyFields || hasRaw(9, "B"))
        ? parsePercentOrDecimal_(rawCell(9, "B"), existing.vat_rate ?? 0.2)
        : Number(existing.vat_rate ?? 0.2),
    tax_payment_method: cell(10, "B") || existing.tax_payment_method || "Standard",
    paye_cycle: cell(12, "B") || existing.paye_cycle || "Monthly",
    paye_quarterly_months: cell(13, "B") || existing.paye_quarterly_months || "N/A",
    use_gross_profit_method: cell(16, "B") || existing.use_gross_profit_method || "Yes",
    employment_allowance_eligible: cell(18, "B") || existing.employment_allowance_eligible || "No",
    employment_allowance_amount:
      hasAnyGrid && (!preserveMasterOnlyFields || hasRaw(19, "B"))
        ? parseNumberLoose_(rawCell(19, "B"), 0)
        : Number(existing.employment_allowance_amount ?? 0),
    cashflow_contractors_method: cell(20, "B") || existing.cashflow_contractors_method || "Notes metadata",
    personal_income_tax_managed: cell(21, "B") || existing.personal_income_tax_managed || "Yes",
    hours_per_workday:
      hasAnyGrid && (!preserveMasterOnlyFields || hasRaw(22, "B"))
        ? parseNumberLoose_(rawCell(22, "B"), 7.5)
        : Number(existing.hours_per_workday ?? 7.5),
    thousands_separator: cell(5, "D") || existing.thousands_separator || ",",
    job_costing_style: cell(11, "D") || existing.job_costing_style || "Standard",
    standard_charge_out_rate: hasAnyGrid && (!preserveMasterOnlyFields || hasRaw(12, "D")) ? parseNumberLoose_(rawCell(12, "D"), 0) : Number(existing.standard_charge_out_rate ?? 0),
    contractor_day_rate: hasAnyGrid && (!preserveMasterOnlyFields || hasRaw(13, "D")) ? parseNumberLoose_(rawCell(13, "D"), 0) : Number(existing.contractor_day_rate ?? 0),
    ...(dcV2Parsed.isV10Grid ? { job_costing_style: existing.job_costing_style || "Standard", standard_charge_out_rate: Number(existing.standard_charge_out_rate ?? 0), contractor_day_rate: Number(existing.contractor_day_rate ?? 0) } : {}),
    ...(dcV2Parsed.use_direct_contractor_costs !== undefined ? { use_direct_contractor_costs: dcV2Parsed.use_direct_contractor_costs } : {}),
    ...(dcV2Parsed.use_direct_passthrough_costs !== undefined ? { use_direct_passthrough_costs: dcV2Parsed.use_direct_passthrough_costs } : {}),
    ...(dcV2Parsed.job_costing_pct !== undefined ? { job_costing_pct: dcV2Parsed.job_costing_pct } : {}),
    revenue_spread_method: cell(15, "D") || existing.revenue_spread_method || "EvenByMonth",
    uneven_split: cell(16, "D") || existing.uneven_split || "Yes",
    no_end_date_retainer_months:
      hasAnyGrid && (!preserveMasterOnlyFields || hasRaw(18, "D"))
        ? Math.max(0, Math.trunc(parseNumberLoose_(rawCell(18, "D"), 18)))
        : Number(existing.no_end_date_retainer_months ?? 18),
    recharged_expenses_delivery_pct: rechargedDeliveryPct,
    profit_share_pct:
      hasAnyGrid && (!preserveMasterOnlyFields || hasRaw(11, "F"))
        ? parsePercentOrDecimal_(rawCell(11, "F"), existing.profit_share_pct ?? 0)
        : Number(existing.profit_share_pct ?? 0),
    profit_share_accrual: cell(12, "F") || existing.profit_share_accrual || "Monthly",
    profit_share_payment: cell(13, "F") || existing.profit_share_payment || "None",
    external_sheet_linking:
      hasAnyGrid && (!preserveMasterOnlyFields || hasRaw(3, "I"))
        ? (cell(3, "I").toLowerCase() === "yes" ? "Yes" : "No")
        : existing.external_sheet_linking || "No",
    time_tool: mCell(14, "Q") || existing.time_tool || "None",
    making_up_cos_pct: rawOutgoingsA112,
    start_month_pattern:
      hasAnyGrid && (!preserveMasterOnlyFields || hasRaw(2, "E") || hasRaw(6, "E"))
        ? {
          fyStartPatternA: parseNumberLoose_(rawCell(2, "E"), existing.start_month_pattern?.fyStartPatternA ?? null),
          fyStartPatternB: parseNumberLoose_(rawCell(2, "F"), existing.start_month_pattern?.fyStartPatternB ?? null),
          vatPatternA: parseNumberLoose_(rawCell(6, "E"), existing.start_month_pattern?.vatPatternA ?? null),
          vatPatternB: parseNumberLoose_(rawCell(6, "F"), existing.start_month_pattern?.vatPatternB ?? null),
        }
        : existing.start_month_pattern || {},
    date_adjustment_rules:
      hasAnyGrid && !preserveMasterOnlyFields
        ? {
          projectStartDate: cell(15, "F"),
          projectEndDate: cell(16, "F"),
          retainerDates: cell(17, "F"),
          retainerDur: cell(18, "F"),
          moveCrmDatesIfPast: cell(19, "F"),
          noEndDateRetainerMonths: Math.max(0, Math.trunc(parseNumberLoose_(rawCell(18, "D"), 18))),
        }
        : {
          ...(existing.date_adjustment_rules || {}),
          ...(cell(15, "F") ? { projectStartDate: cell(15, "F") } : {}),
          ...(cell(16, "F") ? { projectEndDate: cell(16, "F") } : {}),
          ...(cell(17, "F") ? { retainerDates: cell(17, "F") } : {}),
          ...(cell(18, "F") ? { retainerDur: cell(18, "F") } : {}),
          ...(cell(19, "F") ? { moveCrmDatesIfPast: cell(19, "F") } : {}),
        },
    payroll_tax_tables: payrollTaxTables,
    bank_account_details: extractMasterFields ? bankAccountDetails : existing.bank_account_details || [],
    accounting_category_mappings: accountingCategoryMappings,
    chart_of_accounts: extractMasterFields
      ? getOpenEndedCol_(masterGrid, "AW", 2, 500, null)
      : existing.chart_of_accounts || [],
    pl_categories: extractMasterFields
      ? getOpenEndedCol_(masterGrid, "BE", 2, 500, null)
      : existing.pl_categories || [],
    product_line_mappings: extractMasterFields ? productLineMappings : existing.product_line_mappings || [],
    standard_lead_sources: standardLeadSources,
    lead_source_mappings: extractMasterFields ? leadSourceMappings : existing.lead_source_mappings || [],
    crm_status_mappings: extractMasterFields ? crmStatusMappings : existing.crm_status_mappings || [],
    crm_connection_config: crmConnectionConfig,
    automation_config: automationConfig,
    key_info_extra: hasAnyGrid
      ? {
        ...existingExtra,
        templateVersion: cell(1, "A") || existingExtra.templateVersion || "",
        setupWarning: cell(9, "D"),
        currencyRanges: cell(6, "D") || existingExtra.currencyRanges || "",
        fyStartSerial: typeof rawFyStart === "number" ? rawFyStart : existingExtra.fyStartSerial ?? null,
        parentTemplateUrl: (extractMasterFields ? mCell(1, "E") : "") || existingExtra.parentTemplateUrl || "",
        clientLeadSources,
      }
      : existingExtra,
    updated_at: new Date().toISOString(),
  };
}

export const CRM_LIST_FIELD_KEYS_ORDER = Object.freeze([
  "client",
  "job",
  "projectCode",
  "revenue",
  "directCosts",
  "startDate",
  "endDate",
  "likelihood",
  "status",
  "projectRetainer",
  "leadSource",
  "dateAddedToPipeline",
  "productLine",
]);

export const DEFAULT_KPI_COLOUR_RULES = Object.freeze({
  grossProfit: { greenAbove: 0.495, orangeAbove: 0.445 },
  overheads: { redAbove: 0.309, greenAbove: 0 },
  operatingProfit: { greenAbove: 0.145, orangeAbove: 0.05 },
  staffCostsRatio: { redAbove: 0.705, orangeAbove: 0.66, greenAbove: 0.54 },
});

/**
 * Invalidates the in-memory L1 cache for a client's typed KeyInfo (both name and UUID keys).
 */
export function invalidateTenantKeyInfoCache(clientName, clientId = null) {
  const rawName = String(clientName || "").trim();
  const rawId = String(clientId || "").trim();
  if (!rawName && !rawId) {
    _tenantKeyInfoCache.clear();
    return;
  }

  const normTarget = rawName && !UUID_REGEX.test(rawName) ? normalizeClientKeyLocal_(rawName) : "";
  const targetIdLower = (rawId || (UUID_REGEX.test(rawName) ? rawName : "")).toLowerCase();

  if (normTarget) {
    _tenantKeyInfoCache.delete(normTarget);
    _tenantKeyInfoCache.delete(`${normTarget}::slim`);
  }
  if (targetIdLower) {
    _tenantKeyInfoCache.delete(`id:${targetIdLower}`);
    _tenantKeyInfoCache.delete(`id:${targetIdLower}::slim`);
  }

  for (const [k, entry] of _tenantKeyInfoCache.entries()) {
    const val = entry?.value;
    if (!val) continue;
    const entryNorm = normalizeClientKeyLocal_(val.client_name || "");
    const entryIdLower = String(val.client_id || "").toLowerCase();
    if ((normTarget && entryNorm === normTarget) || (targetIdLower && entryIdLower === targetIdLower)) {
      _tenantKeyInfoCache.delete(k);
    }
  }
}

/**
 * Loads the canonical typed KeyInfo record for a client (by name or UUID).
 * Pre-Migration-0030 safe: seamlessly hydrates expanded fields from
 * `pulse_financial_configs.client_key_info_grid` when columns or values are absent.
 */
export async function loadTenantKeyInfo(
  clientNameOrId,
  { bypassCache = false, supabase = null, includeConnectorState = true } = {}
) {
  const input = String(clientNameOrId || "").trim();
  if (!input) return null;

  const isUuid = UUID_REGEX.test(input);
  const cacheKey = isUuid ? `id:${input.toLowerCase()}` : normalizeClientKeyLocal_(input);
  const slimCacheKey = `${cacheKey}::slim`;
  const now = Date.now();
  if (!bypassCache && !supabase) {
    const cachedFull = _tenantKeyInfoCache.get(cacheKey);
    if (cachedFull && now < cachedFull.expiresAt) {
      return safeCloneCacheValue(cachedFull.value);
    }
    if (!includeConnectorState) {
      const cachedSlim = _tenantKeyInfoCache.get(slimCacheKey);
      if (cachedSlim && now < cachedSlim.expiresAt) {
        return safeCloneCacheValue(cachedSlim.value);
      }
    }
  }

  let sb = supabase;
  if (!sb) {
    const mod = await import("./supabaseClient.js");
    sb = mod.getSupabaseAdmin();
  }
  if (!sb) return null;

  const [status, horizonStatus, dcV2Status] = await Promise.all([
    checkPhase9FoundationSchemaStatus({ supabase: sb }),
    !includeConnectorState ? checkHorizonSchemaStatus({ supabase: sb }) : Promise.resolve(null),
    !includeConnectorState ? checkDirectCostsV2SchemaStatus({ supabase: sb }) : Promise.resolve(null),
  ]);
  const slimSelectCols =
    !includeConnectorState && status?.tenantKeyInfoExpandedReady && horizonStatus?.tenantKeyInfoHorizonReady
      ? [
          ...LEGACY_TENANT_KEY_INFO_COLUMNS,
          ...EXPANDED_TENANT_KEY_INFO_COLUMNS,
          ...HORIZON_TENANT_KEY_INFO_COLUMNS,
          ...(dcV2Status?.tenantKeyInfoReady ? DIRECT_COSTS_V2_TKI_COLUMNS : []),
        ]
          .filter((c) => c !== "connector_state")
          .join(", ")
      : "*";

  let query = sb.from("tenant_key_info").select(slimSelectCols).limit(1);
  if (isUuid) {
    query = query.eq("client_id", input);
  } else {
    query = query.eq("normalized_key", normalizeClientKeyLocal_(input));
  }

  let { data: rows, error } = await query;
  if (error && slimSelectCols !== "*") {
    let retryQ = sb.from("tenant_key_info").select("*").limit(1);
    if (isUuid) retryQ = retryQ.eq("client_id", input);
    else retryQ = retryQ.eq("normalized_key", normalizeClientKeyLocal_(input));
    ({ data: rows, error } = await retryQ);
  }
  if (error) {
    throw new Error(`loadTenantKeyInfo query failed: ${error.message}`);
  }
  let row = rows?.[0] || null;
  if (!row && !isUuid) {
    const { data: fallbackRows } = await sb
      .from("tenant_key_info")
      .select(slimSelectCols)
      .eq("client_name", input)
      .limit(1);
    row = fallbackRows?.[0] || null;
  }
  if (!row) return null;

  const resolvedSheetStart = resolveSheetFyStartDate(row);
  const resolvedFyCount = Math.max(
    3,
    Number(row.fy_count || row.key_info_extra?.fy_count || 3) || 3
  );
  const resolvedExtendedMeta =
    (row.extended_fy_meta && typeof row.extended_fy_meta === "object" && Object.keys(row.extended_fy_meta).length > 0)
      ? row.extended_fy_meta
      : (row.key_info_extra?.extended_fy_meta && typeof row.key_info_extra.extended_fy_meta === "object")
        ? row.key_info_extra.extended_fy_meta
        : {};
  const enriched = projectTenantKeyInfoDirectCostsV2(row);

  enriched.sheet_fy_start_date = resolvedSheetStart;
  enriched.fy_count = resolvedFyCount;
  enriched.extended_fy_meta = resolvedExtendedMeta;
  enriched.expected_payment_date_mode = resolveExpectedPaymentDateMode(enriched);
  if (enriched.opening_cash_balance === undefined || enriched.opening_cash_balance === null) {
    const extraOpen = row.key_info_extra?.opening_cash_balance;
    if (extraOpen !== undefined && extraOpen !== null && extraOpen !== "" && Number.isFinite(Number(extraOpen))) {
      enriched.opening_cash_balance = Number(extraOpen);
    }
  }
  if (
    (!enriched.ap_payment_run_config || typeof enriched.ap_payment_run_config !== "object" || Object.keys(enriched.ap_payment_run_config).length === 0) &&
    row.key_info_extra?.apPaymentRunConfig &&
    typeof row.key_info_extra.apPaymentRunConfig === "object" &&
    !Array.isArray(row.key_info_extra.apPaymentRunConfig)
  ) {
    enriched.ap_payment_run_config = row.key_info_extra.apPaymentRunConfig;
  }
  if (!enriched.payroll_tax_tables || typeof enriched.payroll_tax_tables !== "object" || Object.keys(enriched.payroll_tax_tables).length === 0) {
    const { DEFAULT_PAYROLL_TAX_TABLES } = await import("./globalSettingsService.js");
    enriched.payroll_tax_tables = JSON.parse(JSON.stringify(DEFAULT_PAYROLL_TAX_TABLES));
  }

  const calendar = computeFyCalendar(enriched.fy_start_date, { fyCount: resolvedFyCount });
  const bridgeCalendar = computeFyCalendar(resolvedSheetStart || enriched.fy_start_date, { fyCount: 3 }) || computeFyCalendar(enriched.fy_start_date, { fyCount: 3 }) || calendar;
  const fullRecord = {
    ...enriched,
    fyCalendar: calendar,
    bridgeFyCalendar: bridgeCalendar,
  };

  if (!supabase) {
    const keySuffix = includeConnectorState ? "" : "::slim";
    _tenantKeyInfoCache.set(`${normalizeClientKeyLocal_(fullRecord.client_name)}${keySuffix}`, {
      value: fullRecord,
      expiresAt: now + L1_KEY_INFO_TTL_MS,
    });
    if (fullRecord.client_id) {
      _tenantKeyInfoCache.set(`id:${String(fullRecord.client_id).toLowerCase()}${keySuffix}`, {
        value: fullRecord,
        expiresAt: now + L1_KEY_INFO_TTL_MS,
      });
    }
  }
  return fullRecord;
}

/**
 * Filters and upserts a typed KeyInfo payload safely (pre- and post-Migration 0030).
 */
export async function upsertTenantKeyInfo(ctx, typedPayload, { supabase = null } = {}) {
  if (!typedPayload || !ctx?.clientId) return { ok: false, reason: "missing_ctx" };

  let sb = supabase;
  if (!sb) {
    const mod = await import("./supabaseClient.js");
    sb = mod.getSupabaseAdmin();
  }
  if (!sb) return { ok: false, reason: "no_supabase" };

  const [{ checkApPhase1SchemaStatus }, status, horizonStatus, timingStatus, dcV2Status] = await Promise.all([
    import("./apTimingAndAllocationsSchemaStatus.js").catch(() => ({
      checkApPhase1SchemaStatus: async () => ({ tenantKeyInfoRunConfigReady: false }),
    })),
    checkPhase9FoundationSchemaStatus({ supabase: sb }),
    checkHorizonSchemaStatus({ supabase: sb }),
    checkInvoiceTimingSchemaStatus({ supabase: sb }),
    checkDirectCostsV2SchemaStatus({ supabase: sb }),
  ]);
  const apStatus = await checkApPhase1SchemaStatus({ supabase: sb }).catch(() => ({
    tenantKeyInfoRunConfigReady: false,
  }));
  const allowedCols = [
    ...(status.tenantKeyInfoExpandedReady
      ? [...LEGACY_TENANT_KEY_INFO_COLUMNS, ...EXPANDED_TENANT_KEY_INFO_COLUMNS]
      : LEGACY_TENANT_KEY_INFO_COLUMNS),
    ...(horizonStatus.tenantKeyInfoHorizonReady ? HORIZON_TENANT_KEY_INFO_COLUMNS : []),
    ...(timingStatus.tenantKeyInfoModeReady ? ["expected_payment_date_mode"] : []),
    ...(apStatus?.tenantKeyInfoRunConfigReady ? ["ap_payment_run_config"] : []),
    ...(dcV2Status?.tenantKeyInfoReady ? DIRECT_COSTS_V2_TKI_COLUMNS : []),
  ];

  let prevRow = null;
  if (typedPayload.fy_start_date !== undefined && typedPayload.sheet_fy_start_date === undefined) {
    const { data: existingRows } = await sb
      .from("tenant_key_info")
      .select(horizonStatus.tenantKeyInfoHorizonReady ? "fy_start_date, sheet_fy_start_date, key_info_extra" : "fy_start_date, key_info_extra")
      .eq("client_id", ctx.clientId)
      .limit(1);
    prevRow = existingRows?.[0] || null;
  }

  const effectivePayload = { ...typedPayload };
  if (effectivePayload.fy_start_date !== undefined && effectivePayload.sheet_fy_start_date === undefined) {
    const prevPulse = String(prevRow?.fy_start_date || "").trim();
    const prevSheet = String(prevRow?.sheet_fy_start_date || prevRow?.key_info_extra?.sheet_fy_start_date || "").trim();
    if (!prevSheet || !prevPulse || prevSheet === prevPulse) {
      effectivePayload.sheet_fy_start_date = effectivePayload.fy_start_date;
    }
  }

  const cleanPayload = {
    client_id: ctx.clientId,
    client_name: ctx.clientName || effectivePayload.client_name || "",
    normalized_key: ctx.normalizedKey || effectivePayload.normalized_key || normalizeClientKeyLocal_(ctx.clientName),
  };

  for (const col of allowedCols) {
    if (PROTOTYPE_KEYS.has(col)) continue;
    if (col === "client_id" || col === "client_name" || col === "normalized_key") continue;
    if (Object.prototype.hasOwnProperty.call(effectivePayload, col) && effectivePayload[col] !== undefined) {
      cleanPayload[col] = effectivePayload[col];
    }
  }

  // Always mirror horizon metadata into key_info_extra for pre-0035 compatibility when expanded cols exist
  if (
    status.tenantKeyInfoExpandedReady &&
    (effectivePayload.sheet_fy_start_date !== undefined ||
      effectivePayload.fy_count !== undefined ||
      effectivePayload.extended_fy_meta !== undefined)
  ) {
    const baseExtra =
      cleanPayload.key_info_extra && typeof cleanPayload.key_info_extra === "object"
        ? { ...cleanPayload.key_info_extra }
        : prevRow?.key_info_extra && typeof prevRow.key_info_extra === "object"
          ? { ...prevRow.key_info_extra }
          : null;
    let mergedExtra = baseExtra;
    if (!mergedExtra) {
      const { data: exExtraRows } = await sb
        .from("tenant_key_info")
        .select("key_info_extra")
        .eq("client_id", ctx.clientId)
        .limit(1);
      mergedExtra = exExtraRows?.[0]?.key_info_extra && typeof exExtraRows[0].key_info_extra === "object"
        ? { ...exExtraRows[0].key_info_extra }
        : {};
    }
    if (effectivePayload.sheet_fy_start_date !== undefined) {
      mergedExtra.sheet_fy_start_date = String(effectivePayload.sheet_fy_start_date || "").trim();
      const sheetCal = computeFyCalendar(mergedExtra.sheet_fy_start_date, { fyCount: 1 });
      if (sheetCal?.fyStartSerial) mergedExtra.fyStartSerial = sheetCal.fyStartSerial;
    }
    if (effectivePayload.fy_count !== undefined) {
      mergedExtra.fy_count = Number(effectivePayload.fy_count) || 3;
    }
    if (effectivePayload.extended_fy_meta !== undefined) {
      mergedExtra.extended_fy_meta = effectivePayload.extended_fy_meta;
    }
    cleanPayload.key_info_extra = mergedExtra;
  }

  // Mirror expected_payment_date_mode into automation_config.invoices and key_info_extra
  if (
    effectivePayload.expected_payment_date_mode !== undefined ||
    effectivePayload.expectedPaymentDateMode !== undefined
  ) {
    const resolvedMode = resolveExpectedPaymentDateMode(effectivePayload);
    if (timingStatus.tenantKeyInfoModeReady) {
      cleanPayload.expected_payment_date_mode = resolvedMode;
    }
    if (status.tenantKeyInfoExpandedReady) {
      const baseAuto =
        cleanPayload.automation_config && typeof cleanPayload.automation_config === "object"
          ? { ...cleanPayload.automation_config }
          : null;
      const baseExtra =
        cleanPayload.key_info_extra && typeof cleanPayload.key_info_extra === "object"
          ? { ...cleanPayload.key_info_extra }
          : null;
      if (!baseAuto || !baseExtra) {
        const { data: exModeRows } = await sb
          .from("tenant_key_info")
          .select("automation_config, key_info_extra")
          .eq("client_id", ctx.clientId)
          .limit(1);
        const exRow = exModeRows?.[0] || {};
        const mergedAuto = baseAuto || (exRow.automation_config && typeof exRow.automation_config === "object" ? { ...exRow.automation_config } : {});
        const mergedExtra = baseExtra || (exRow.key_info_extra && typeof exRow.key_info_extra === "object" ? { ...exRow.key_info_extra } : {});
        mergedAuto.invoices = {
          ...(mergedAuto.invoices && typeof mergedAuto.invoices === "object" ? mergedAuto.invoices : {}),
          expectedPaymentDateMode: resolvedMode,
        };
        mergedExtra.expectedPaymentDateMode = resolvedMode;
        cleanPayload.automation_config = mergedAuto;
        cleanPayload.key_info_extra = mergedExtra;
      } else {
        baseAuto.invoices = {
          ...(baseAuto.invoices && typeof baseAuto.invoices === "object" ? baseAuto.invoices : {}),
          expectedPaymentDateMode: resolvedMode,
        };
        baseExtra.expectedPaymentDateMode = resolvedMode;
        cleanPayload.automation_config = baseAuto;
        cleanPayload.key_info_extra = baseExtra;
      }
    }
  }

  // Mirror opening_cash_balance into key_info_extra for pre-0092 compatibility and include top-level with 42703 fallback
  const hasOpeningCashVal =
    Object.prototype.hasOwnProperty.call(effectivePayload, "opening_cash_balance") &&
    effectivePayload.opening_cash_balance !== undefined;
  let tryTopLevelOpeningCash = false;
  if (hasOpeningCashVal) {
    const rawOpen = effectivePayload.opening_cash_balance;
    const normalizedOpen =
      rawOpen === null || rawOpen === ""
        ? null
        : Number.isFinite(Number(rawOpen))
          ? Math.round(Number(rawOpen) * 100) / 100
          : null;
    if (normalizedOpen !== null || rawOpen === null || rawOpen === "") {
      cleanPayload.opening_cash_balance = normalizedOpen;
      tryTopLevelOpeningCash = true;
      if (status.tenantKeyInfoExpandedReady) {
        let baseExtra =
          cleanPayload.key_info_extra && typeof cleanPayload.key_info_extra === "object"
            ? { ...cleanPayload.key_info_extra }
            : prevRow?.key_info_extra && typeof prevRow.key_info_extra === "object"
              ? { ...prevRow.key_info_extra }
              : null;
        if (!baseExtra) {
          const { data: exOpenRows } = await sb
            .from("tenant_key_info")
            .select("key_info_extra")
            .eq("client_id", ctx.clientId)
            .limit(1);
          baseExtra =
            exOpenRows?.[0]?.key_info_extra && typeof exOpenRows[0].key_info_extra === "object"
              ? { ...exOpenRows[0].key_info_extra }
              : {};
        }
        if (normalizedOpen === null) delete baseExtra.opening_cash_balance;
        else baseExtra.opening_cash_balance = normalizedOpen;
        cleanPayload.key_info_extra = baseExtra;
      }
    }
  }

  // Mirror ap_payment_run_config into key_info_extra.apPaymentRunConfig
  if (
    Object.prototype.hasOwnProperty.call(effectivePayload, "ap_payment_run_config") &&
    effectivePayload.ap_payment_run_config &&
    typeof effectivePayload.ap_payment_run_config === "object" &&
    !Array.isArray(effectivePayload.ap_payment_run_config) &&
    status.tenantKeyInfoExpandedReady
  ) {
    let baseExtra =
      cleanPayload.key_info_extra && typeof cleanPayload.key_info_extra === "object"
        ? { ...cleanPayload.key_info_extra }
        : null;
    if (!baseExtra) {
      const { data: exApRows } = await sb
        .from("tenant_key_info")
        .select("key_info_extra")
        .eq("client_id", ctx.clientId)
        .limit(1);
      baseExtra =
        exApRows?.[0]?.key_info_extra && typeof exApRows[0].key_info_extra === "object"
          ? { ...exApRows[0].key_info_extra }
          : {};
    }
    baseExtra.apPaymentRunConfig = effectivePayload.ap_payment_run_config;
    cleanPayload.key_info_extra = baseExtra;
  }

  // Mirror Wave 10 direct cost toggles into key_info_extra for pre-0096 compatibility
  await mirrorDirectCostsV2ToKeyInfoExtra(sb, ctx.clientId, effectivePayload, cleanPayload, status.tenantKeyInfoExpandedReady);

  cleanPayload.updated_at = new Date().toISOString();

  let { error } = await sb.from("tenant_key_info").upsert(cleanPayload, { onConflict: "client_id" });
  if (error && tryTopLevelOpeningCash) {
    const errCode = String(error.code || "").toUpperCase();
    const errMsg = String(error.message || "").toLowerCase();
    if (errCode === "42703" || errCode === "PGRST204" || errMsg.includes("opening_cash_balance")) {
      const retryPayload = { ...cleanPayload };
      delete /** @type {any} */ (retryPayload).opening_cash_balance;
      const retryRes = await sb.from("tenant_key_info").upsert(retryPayload, { onConflict: "client_id" });
      error = retryRes.error;
    }
  }
  if (error) {
    throw new Error(`upsertTenantKeyInfo failed: ${error.message}`);
  }
  invalidateTenantKeyInfoCache(ctx.clientName, ctx.clientId);

  invalidateTenantKeyInfoCache(
    ctx.clientName || cleanPayload.client_name,
    ctx.clientId || cleanPayload.client_id
  );
  return {
    ok: true,
    expandedWritten: Boolean(status.tenantKeyInfoExpandedReady),
  };
}

/**
 * Recomputes derived KeyInfo cells verbatim (`masterFormulaEngine.js:2288-2339`):
 * `E2`, `F2`, `B4` (`corp_tax_deadline`), `E6`, `F6`, `B7` (`vat_payment_months`), `D9` (`setupWarning`).
 */
export function computeDerivedKeyInfoFields({
  fy_start_date = "",
  vat_quarters = "",
  revenue_or_income_mode = "Revenue",
  direct_costs_mode = "Contractors",
  existingCorpTaxDeadline = "",
  fyStartSerial = null,
} = {}) {
  const cal = computeFyCalendar(fy_start_date || fyStartSerial);
  let resolvedSerial = typeof fyStartSerial === "number" && Number.isFinite(fyStartSerial) ? fyStartSerial : null;
  let e2 = null;
  let f2 = null;
  let corpTaxDeadline = existingCorpTaxDeadline || "";

  const calYear = cal?.fyStartYear;
  const calMonth1 = cal?.fyStartMonth1;
  if (cal && calYear && calMonth1) {
    const isoDayMatch = /^\d{4}-\d{1,2}-(\d{1,2})/.exec(String(cal.fyStartIso || fy_start_date || "").trim());
    const startDay = isoDayMatch ? Math.max(1, Math.min(31, parseInt(isoDayMatch[1], 10))) : 1;
    resolvedSerial = ymdToExcelSerial(calYear, calMonth1, startDay);
    const m1 = calMonth1;
    e2 = m1;
    f2 = m1 <= 3 ? m1 : m1 - 3 <= 3 ? m1 - 3 : m1 - 6 <= 3 ? m1 - 6 : m1 - 9;

    // EOMONTH(B2, 8) + 1 in UTC
    const endMonth8 = new Date(Date.UTC(calYear, calMonth1 - 1 + 9, 0));
    const ctSerial = ymdToExcelSerial(
      endMonth8.getUTCFullYear(),
      endMonth8.getUTCMonth() + 1,
      endMonth8.getUTCDate()
    ) + 1;
    corpTaxDeadline = String(ctSerial);
  }

  const b6Raw = String(vat_quarters || "").trim();
  const eqCi = (a, b) => a.toLowerCase() === b.toLowerCase();
  const e6 =
    b6Raw === ""
      ? 1
      : eqCi(b6Raw, "Jan-Mar, Apr-Jun, Jul-Sep, Oct-Dec")
        ? 1
        : eqCi(b6Raw, "Feb-Apr, May-Jul, Aug-Oct, Nov-Jan")
          ? 2
          : 3;

  let f6 = null;
  if (f2 !== null && Number.isFinite(e6)) {
    const diff = f2 - e6;
    f6 = diff === 0 ? 2 : diff === -1 ? 3 : diff === 2 ? 3 : 1;
  }

  const vatPaymentMonths =
    b6Raw === ""
      ? ""
      : eqCi(b6Raw, "Jan-Mar, Apr-Jun, Jul-Sep, Oct-Dec")
        ? "Feb, May, Aug, Nov, Feb"
        : eqCi(b6Raw, "Feb-Apr, May-Jul, Aug-Oct, Nov-Jan")
          ? "Mar, Jun, Sep, Dec"
          : "Jan, Apr, Jul, Oct";

  const setupWarning =
    eqCi(String(revenue_or_income_mode || "").trim(), "income") &&
      eqCi(String(direct_costs_mode || "").trim(), "contractors")
      ? "NOT ALLOWED"
      : "OK";

  return {
    e2,
    f2,
    e6,
    f6,
    fyStartSerial: resolvedSerial,
    fyStartIso: cal?.fyStartIso || "",
    corp_tax_deadline: corpTaxDeadline,
    vat_payment_months: vatPaymentMonths,
    start_month_pattern: {
      fyStartPatternA: e2,
      fyStartPatternB: f2,
      vatPatternA: b6Raw === "" ? 1 : e6,
      vatPatternB: f6,
    },
    setupWarning,
  };
}

/**
 * Derives unique P&L category labels verbatim (`masterFormulaEngine.js:2382-2396`)
 * from relational `accounting_pl_lines` (`Year0PLFromApp` followed by `PLFromApp`).
 */
export function derivePlCategoriesFromLines(plLines = [], { headerLabel = "Description" } = {}) {
  if (!Array.isArray(plLines) || plLines.length === 0) return [];
  const sorted = [...plLines].sort((a, b) => {
    const tabOrderA = String(a?.source_tab || "PLFromApp") === "Year0PLFromApp" ? 0 : 1;
    const tabOrderB = String(b?.source_tab || "PLFromApp") === "Year0PLFromApp" ? 0 : 1;
    if (tabOrderA !== tabOrderB) return tabOrderA - tabOrderB;
    return Number(a?.sort_order ?? a?.sheet_row_num ?? 0) - Number(b?.sort_order ?? b?.sheet_row_num ?? 0);
  });

  const seen = new Set();
  const out = [];
  const addVal = (raw) => {
    const s = String(raw ?? "").trim();
    if (!s || s === "0") return;
    const lower = s.toLowerCase();
    if (seen.has(lower)) return;
    seen.add(lower);
    out.push(s);
  };
  if (headerLabel) addVal(headerLabel);
  for (const row of sorted) {
    addVal(row?.account_name ?? row?.raw_row?.[0]);
  }
  return out;
}

/**
 * Computes `KeyInfo!BG2:BG` verbatim: P&L categories not present in `BA2:BA180` mappings.
 */
export function computeRemainingPlCategories(plCategories = [], accountingCategoryMappings = {}) {
  if (!Array.isArray(plCategories) || plCategories.length === 0) return [];
  const mappedLower = new Set();
  const buckets = accountingCategoryMappings && typeof accountingCategoryMappings === "object"
    ? Object.values(accountingCategoryMappings)
    : [];
  for (const list of buckets) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const s = String(item || "").trim().toLowerCase();
      if (s) mappedLower.add(s);
    }
  }
  const out = [];
  for (const cat of plCategories) {
    const s = String(cat || "").trim();
    if (s && !mappedLower.has(s.toLowerCase())) {
      out.push(s);
    }
  }
  return out;
}

/**
 * Converts either legacy 18-slot KPI arrays or structured `kpi_colour_rules` objects
 * into the canonical 18-element `KeyInfo!B123:B140` vector.
 */
export function kpiColourRulesTo18SlotArray(kpiColourRules = null) {
  if (Array.isArray(kpiColourRules)) {
    return Array.from({ length: 18 }, (_, i) => kpiColourRules[i] ?? "");
  }
  const rules = kpiColourRules && typeof kpiColourRules === "object" ? kpiColourRules : {};
  const out = new Array(18).fill("");
  out[0] = rules.grossProfit?.greenAbove ?? "";
  out[1] = rules.grossProfit?.orangeAbove ?? "";
  out[5] = rules.overheads?.redAbove ?? "";
  out[6] = rules.overheads?.greenAbove ?? "";
  out[10] = rules.operatingProfit?.greenAbove ?? "";
  out[11] = rules.operatingProfit?.orangeAbove ?? "";
  out[15] = rules.staffCostsRatio?.redAbove ?? "";
  out[16] = rules.staffCostsRatio?.orangeAbove ?? "";
  out[17] = rules.staffCostsRatio?.greenAbove ?? "";
  return out;
}

function clone2DGrid_(grid) {
  if (!Array.isArray(grid)) return [];
  return grid.map((r) => (Array.isArray(r) ? [...r] : []));
}

function setGridCell1_(grid, row1, colLetter, val) {
  const r0 = row1 - 1;
  const c0 = colLetterToIdx0_(colLetter);
  if (r0 < 0 || c0 < 0) return;
  while (grid.length <= r0) grid.push([]);
  if (!Array.isArray(grid[r0])) grid[r0] = [];
  while (grid[r0].length <= c0) grid[r0].push("");
  grid[r0][c0] = val === undefined || val === null ? "" : val;
}

function setGridColSlice1_(grid, colLetter, startR1, endR1, list = []) {
  for (let r1 = startR1; r1 <= endR1; r1++) {
    const idx = r1 - startR1;
    setGridCell1_(grid, r1, colLetter, idx < list.length ? list[idx] ?? "" : "");
  }
}

function setGridCellIdx0_(grid, r0, c0, val) {
  if (r0 < 0 || c0 < 0) return;
  while (grid.length <= r0) grid.push([]);
  if (!Array.isArray(grid[r0])) grid[r0] = [];
  while (grid[r0].length <= c0) grid[r0].push("");
  grid[r0][c0] = val === undefined || val === null ? "" : val;
}

const KEYINFO_TAX_ROW_LABELS = Object.freeze([
  [77, "NICs"],
  [78, "Employee NICs primary threshold pm"],
  [79, "Employee NICs upper earnings limit pm"],
  [80, "Employee NICs rate above UEL"],
  [82, "Employer NICs secondary threshold pm"],
  [83, "Employer NICs above ST"],
  [85, "Student loan"],
  [86, "Employee earnings threshold pm"],
  [88, "Pension"],
  [89, "Minimum threshold pm"],
  [90, "Maximum threshold pm"],
  [91, "Employee contribution"],
  [92, "Employer contribution"],
  [94, "PAYE"],
  [95, "Personal allowance pm"],
  [96, "Basic rate pm"],
  [97, "Higher rate pm"],
  [98, "Advanced rate pm"],
  [99, "Pers allowance taper start"],
  [100, "Pers allowance taper end"],
  [101, "Pers allowance taper rate"],
]);

function applyPayrollTaxTablesToKeyInfoGrid_(grid, payrollTaxTables) {
  if (!payrollTaxTables || typeof payrollTaxTables !== "object") return;

  const populatedYears = Object.entries(payrollTaxTables).filter(([yrCode, tbl]) => {
    if (PROTOTYPE_KEYS.has(yrCode) || !/^\d{2}$/.test(yrCode)) return false;
    if (!tbl || typeof tbl !== "object") return false;
    return Object.values(tbl).some((v) => typeof v === "number" && Number.isFinite(v) && v !== 0);
  });
  if (populatedYears.length === 0) return;

  let headerRowIdx = -1;
  const colsByYear = new Map();
  for (let r0 = 74; r0 < Math.min(grid.length, 85); r0++) {
    const row = Array.isArray(grid[r0]) ? grid[r0] : [];
    const found = new Map();
    for (let c0 = 1; c0 < Math.min(row.length, 30); c0++) {
      const m = String(row[c0] ?? "").trim().match(/^(\d{2})([abc])$/i);
      if (!m) continue;
      const yrCode = m[1];
      if (PROTOTYPE_KEYS.has(yrCode)) continue;
      if (!found.has(yrCode)) found.set(yrCode, {});
      found.get(yrCode)[m[2].toLowerCase()] = c0;
    }
    if (found.size > 0) {
      headerRowIdx = r0;
      for (const [yrCode, cols] of found.entries()) colsByYear.set(yrCode, cols);
      break;
    }
  }

  if (headerRowIdx < 0) {
    headerRowIdx = 76;
    const defaultYears = ["26", "27", "28", "29", "30", "31"];
    for (const [yrCode] of populatedYears) {
      if (!defaultYears.includes(yrCode)) defaultYears.push(yrCode);
    }
    defaultYears.sort();
    for (let idx = 0; idx < defaultYears.length; idx++) {
      const yrCode = defaultYears[idx];
      if (PROTOTYPE_KEYS.has(yrCode)) continue;
      const baseCol = 1 + idx * 3;
      setGridCellIdx0_(grid, headerRowIdx, baseCol, `${yrCode}a`);
      setGridCellIdx0_(grid, headerRowIdx, baseCol + 1, `${yrCode}b`);
      setGridCellIdx0_(grid, headerRowIdx, baseCol + 2, `${yrCode}c`);
      colsByYear.set(yrCode, { a: baseCol, b: baseCol + 1, c: baseCol + 2 });
    }
    for (const [r0, label] of KEYINFO_TAX_ROW_LABELS) {
      setGridCellIdx0_(grid, r0, 0, label);
    }
  }

  const writeVal = (k, colIdx, val) => {
    if (colIdx === undefined || colIdx < 0) return;
    if (typeof val !== "number" || !Number.isFinite(val)) return;
    setGridCellIdx0_(grid, headerRowIdx + (k - 1), colIdx, val);
  };

  for (const [yrCode, tbl] of populatedYears) {
    let cols = colsByYear.get(yrCode);
    if (!cols) {
      const maxExistingCol = [...colsByYear.values()].reduce(
        (mx, c) => Math.max(mx, c.a ?? -1, c.b ?? -1, c.c ?? -1),
        0
      );
      const baseCol = maxExistingCol > 0 ? maxExistingCol + 1 : 1;
      setGridCellIdx0_(grid, headerRowIdx, baseCol, `${yrCode}a`);
      setGridCellIdx0_(grid, headerRowIdx, baseCol + 1, `${yrCode}b`);
      setGridCellIdx0_(grid, headerRowIdx, baseCol + 2, `${yrCode}c`);
      cols = { a: baseCol, b: baseCol + 1, c: baseCol + 2 };
      colsByYear.set(yrCode, cols);
    }
    writeVal(3, cols.a, tbl.eeNicPrimaryThreshold);
    writeVal(3, cols.b, 0);
    writeVal(3, cols.c, 0);
    writeVal(4, cols.a, tbl.eeNicUel);
    writeVal(4, cols.b, tbl.eeNicRateMain);
    writeVal(4, cols.c, tbl.eeNicMaxMain);
    writeVal(5, cols.b, tbl.eeNicRateAboveUel);
    writeVal(7, cols.a, tbl.erNicSecondaryThreshold);
    writeVal(7, cols.b, 0);
    writeVal(7, cols.c, 0);
    writeVal(8, cols.b, tbl.erNicRateAboveSt);
    writeVal(11, cols.a, tbl.studentLoanThreshold);
    writeVal(11, cols.b, tbl.studentLoanRate);
    writeVal(14, cols.a, tbl.pensionMinThreshold);
    writeVal(15, cols.a, tbl.pensionMaxThreshold);
    writeVal(16, cols.b, tbl.pensionEeRate);
    writeVal(17, cols.b, tbl.pensionErRate);
    writeVal(20, cols.a, tbl.payePersonalAllowance);
    writeVal(20, cols.b, 0);
    writeVal(20, cols.c, 0);
    writeVal(21, cols.a, tbl.payeBasicLimit);
    writeVal(21, cols.b, tbl.payeBasicRate);
    writeVal(21, cols.c, tbl.payeBasicTaxMax);
    writeVal(22, cols.a, tbl.payeHigherLimit);
    writeVal(22, cols.b, tbl.payeHigherRate);
    writeVal(22, cols.c, tbl.payeHigherTaxMax);
    writeVal(23, cols.b, tbl.payeAdditionalRate);
    writeVal(24, cols.a, tbl.payeTaperStart);
    writeVal(25, cols.a, tbl.payeTaperEnd);
    writeVal(25, cols.c, tbl.payeTaperMaxReduction);
    writeVal(26, cols.a, tbl.payeTaperRate);
  }
}

function applySharedKeyInfoCellsToGrid_(grid, tki, derived, { resetKpiToParent = false } = {}) {
  const tplVer = String(tki?.key_info_extra?.templateVersion || "").trim();
  if (tplVer) setGridCell1_(grid, 1, "A", tplVer);
  const fyVal = derived.fyStartSerial ?? tki.fy_start_date ?? "";
  setGridCell1_(grid, 2, "B", fyVal);
  if (derived.e2 !== null) setGridCell1_(grid, 2, "E", derived.e2);
  if (derived.f2 !== null) setGridCell1_(grid, 2, "F", derived.f2);
  if (derived.corp_tax_deadline) {
    const ctNum = Number(derived.corp_tax_deadline);
    setGridCell1_(grid, 4, "B", Number.isFinite(ctNum) && derived.corp_tax_deadline !== "" ? ctNum : derived.corp_tax_deadline);
  }
  setGridCell1_(grid, 6, "B", tki.vat_quarters || "");
  setGridCell1_(grid, 6, "E", tki.start_month_pattern?.vatPatternA ?? derived.e6 ?? 1);
  if (derived.f6 !== null) setGridCell1_(grid, 6, "F", tki.start_month_pattern?.vatPatternB ?? derived.f6);
  setGridCell1_(grid, 7, "B", tki.vat_payment_months ?? derived.vat_payment_months ?? "");
  setGridCell1_(grid, 8, "B", tki.vat_payment_scheme || "Accrual");
  setGridCell1_(grid, 9, "B", tki.vat_rate ?? 0.2);
  setGridCell1_(grid, 10, "B", tki.tax_payment_method || "Standard");
  setGridCell1_(grid, 12, "B", tki.paye_cycle || "Monthly");
  setGridCell1_(grid, 13, "B", tki.paye_quarterly_months || "N/A");
  setGridCell1_(grid, 15, "B", tki.revenue_or_income_mode || "Revenue");
  setGridCell1_(grid, 16, "B", tki.use_gross_profit_method || "Yes");
  setGridCell1_(grid, 17, "B", tki.primary_currency || "GBP");
  setGridCell1_(grid, 18, "B", tki.employment_allowance_eligible || "No");
  setGridCell1_(grid, 19, "B", tki.employment_allowance_amount ?? 0);
  setGridCell1_(grid, 20, "B", tki.cashflow_contractors_method || "Notes metadata");
  setGridCell1_(grid, 21, "B", tki.personal_income_tax_managed || "Yes");
  setGridCell1_(grid, 22, "B", tki.hours_per_workday ?? 7.5);

  setGridCell1_(grid, 3, "H", "Revenue / direct costs external sheet linking");
  setGridCell1_(grid, 3, "I", String(tki.external_sheet_linking || "No").trim().toLowerCase() === "yes" ? "Yes" : "No");

  setGridCell1_(grid, 4, "D", tki.currency_symbol || "£");
  setGridCell1_(grid, 5, "D", tki.thousands_separator || ",");
  if (isWave10DirectCostsV2Active(tki)) {
    applyDirectCostsV2ToKeyInfoGrid(grid, tki, derived, setGridCell1_);
  } else {
    setGridCell1_(grid, 8, "D", tki.direct_costs_mode || "Contractors");
    setGridCell1_(grid, 9, "D", derived.setupWarning || "OK");
    setGridCell1_(grid, 11, "C", "Job costing style");
    setGridCell1_(grid, 11, "D", tki.job_costing_style || "Standard");
    setGridCell1_(grid, 12, "C", "Standard charge out rate");
    setGridCell1_(grid, 12, "D", tki.standard_charge_out_rate ?? 0);
    setGridCell1_(grid, 13, "C", "Standard contractor day rate");
    setGridCell1_(grid, 13, "D", tki.contractor_day_rate ?? 0);
  }
  setGridCell1_(grid, 15, "D", tki.revenue_spread_method || "EvenByMonth");
  setGridCell1_(grid, 16, "D", tki.uneven_split || "Yes");
  setGridCell1_(grid, 18, "D", tki.no_end_date_retainer_months ?? 18);
  const recPct = Number(tki.recharged_expenses_delivery_pct ?? 1);
  setGridCell1_(grid, 21, "C", "Recharged expenses delivery %");
  setGridCell1_(grid, 21, "D", recPct === 0 ? 0 : 1);

  setGridCell1_(grid, 8, "F", tki.invoice_method || "Whole");
  setGridCell1_(grid, 11, "F", tki.profit_share_pct ?? 0);
  setGridCell1_(grid, 12, "F", tki.profit_share_accrual || "Monthly");
  setGridCell1_(grid, 13, "F", tki.profit_share_payment || "None");
  const da = tki.date_adjustment_rules || {};
  setGridCell1_(grid, 15, "F", da.projectStartDate || "");
  setGridCell1_(grid, 16, "F", da.projectEndDate || "");
  setGridCell1_(grid, 17, "F", da.retainerDates || "");
  setGridCell1_(grid, 18, "F", da.retainerDur || "");
  setGridCell1_(grid, 19, "F", da.moveCrmDatesIfPast || "");

  // Cash & Non-cash bank accounts (`H12:I21`, `H23:I28`)
  const bankDetails = Array.isArray(tki.bank_account_details) ? tki.bank_account_details : [];
  for (let i = 0; i < 10; i++) {
    setGridCell1_(grid, 12 + i, "H", bankDetails[i]?.name || "");
    setGridCell1_(grid, 12 + i, "I", bankDetails[i]?.id || "");
  }
  const nonCashDetails = Array.isArray(tki.tracked_non_cash_accounts) ? tki.tracked_non_cash_accounts : [];
  for (let i = 0; i < 6; i++) {
    setGridCell1_(grid, 23 + i, "H", nonCashDetails[i]?.name || "");
    setGridCell1_(grid, 23 + i, "I", nonCashDetails[i]?.id || "");
  }

  // Product lines (`B23:B37`) & Lead sources (`G32:G60`, `G63:G72`)
  setGridColSlice1_(grid, "B", 23, 37, Array.isArray(tki.product_lines) ? tki.product_lines : []);
  const stdLeads = Array.isArray(tki.standard_lead_sources) ? tki.standard_lead_sources : [];
  setGridColSlice1_(grid, "G", 32, 60, stdLeads);
  const extraLeads = Array.isArray(tki.key_info_extra?.clientLeadSources)
    ? tki.key_info_extra.clientLeadSources
    : Array.isArray(tki.lead_sources)
      ? tki.lead_sources.slice(stdLeads.length)
      : [];
  setGridColSlice1_(grid, "G", 63, 72, extraLeads);

  // KPI rules (`B123:B140`) & Portal flags (`A142:B148`)
  const kpiVec = kpiColourRulesTo18SlotArray(tki.kpi_colour_rules || DEFAULT_KPI_COLOUR_RULES);
  setGridCell1_(grid, 120, "A", resetKpiToParent ? "KPI colouring rules" : tki.key_info_extra?.kpiHeaderLabel || "KPI colouring rules");
  for (let i = 0; i < 18; i++) {
    setGridCell1_(grid, 123 + i, "B", kpiVec[i] ?? "");
  }
  const pf = tki.portal_feature_flags || {};
  setGridCell1_(grid, 142, "A", "Pulse portal settings");
  setGridCell1_(grid, 143, "A", "Show staff costs to revenue / income ratio?");
  setGridCell1_(grid, 143, "B", pf.showStaffCostsRatio || "Yes");
  setGridCell1_(grid, 144, "A", "Show cash menu?");
  setGridCell1_(grid, 144, "B", pf.showCashMenu || "Yes");
  setGridCell1_(grid, 145, "A", "Show budget functionality?");
  setGridCell1_(grid, 145, "B", pf.showBudget || "Yes");
  setGridCell1_(grid, 146, "A", "Show cashflow chart?");
  setGridCell1_(grid, 146, "B", pf.showCashflowChart || "Yes");
  setGridCell1_(grid, 147, "A", "Show last 12 months chart?");
  setGridCell1_(grid, 147, "B", pf.showLast12MonthsChart || "Yes");
  setGridCell1_(grid, 148, "A", "Show trendlines?");
  setGridCell1_(grid, 148, "B", pf.showTrendlines || "Yes");

  applyPayrollTaxTablesToKeyInfoGrid_(grid, tki.payroll_tax_tables);
}

export function getStaticClientKeyInfoTemplate() {
  return CLIENT_KEY_INFO_STATIC_TEMPLATE || { values_grid: [], formulas_grid: [] };
}

/**
 * Projects typed `tenant_key_info` fields cleanly onto a Client `KeyInfo` grid
 * for live Sheet Bridge outbound sync, defaulting missing static label scaffolding
 * from `clientKeyInfoStaticTemplate.json` and never writing any secrets.
 */
export function projectTenantKeyInfoToClientKeyInfoGrid(tki, baseGrid = null, { resetKpiToParent = false } = {}) {
  const effectiveBase =
    Array.isArray(baseGrid) && baseGrid.length > 0
      ? baseGrid
      : (getStaticClientKeyInfoTemplate().values_grid || []);
  const grid = clone2DGrid_(effectiveBase);
  if (!tki || typeof tki !== "object") return grid;
  const sheetStartDate = resolveSheetFyStartDate(tki) || tki.fy_start_date;
  const sheetCal = computeFyCalendar(sheetStartDate, { fyCount: 1 });
  const effectiveSheetSerial =
    sheetCal?.fyStartSerial ??
    (sheetStartDate === tki.fy_start_date ? (tki.key_info_extra?.fyStartSerial ?? null) : null);
  const derived = computeDerivedKeyInfoFields({
    fy_start_date: sheetStartDate,
    vat_quarters: tki.vat_quarters,
    revenue_or_income_mode: tki.revenue_or_income_mode,
    direct_costs_mode: tki.direct_costs_mode,
    existingCorpTaxDeadline:
      sheetStartDate === tki.fy_start_date ? tki.corp_tax_deadline : "",
    fyStartSerial: effectiveSheetSerial,
  });
  applySharedKeyInfoCellsToGrid_(grid, { ...tki, fy_start_date: sheetStartDate }, derived, { resetKpiToParent });
  setGridCell1_(grid, 4, "Q", tki.accounting_tool || "None");
  setGridCell1_(grid, 8, "Q", tki.crm_tool || "None");
  setGridCell1_(grid, 9, "Q", tki.crm_drives || "NA");
  if (tki.time_tool) setGridCell1_(grid, 14, "Q", tki.time_tool);
  const assocCount = Math.max(
    0,
    Math.min(50, Math.floor(Number(tki?.key_info_extra?.corpTaxConfig?.associatedCompaniesCount) || 0))
  );
  if (assocCount > 0) {
    setGridCell1_(grid, 10, "C", "Associated companies");
    setGridCell1_(grid, 10, "D", assocCount);
  }
  return grid;
}

/**
 * Patches Master `master_key_info_grid` & `data_chg_alert_grid` from canonical `tenant_key_info`
 * without ever writing OAuth tokens (`R2:U3`) or overwriting non-masked Azure secrets when absent.
 */
export function patchMasterGridsFromTenantKeyInfo(
  tki,
  { masterKeyInfoGrid = null, dataChgAlertGrid = null, resetKpiToParent = false } = {}
) {
  const keyInfoGrid = clone2DGrid_(masterKeyInfoGrid);
  const dcaGrid = clone2DGrid_(dataChgAlertGrid);

  if (tki && typeof tki === "object") {
    const derived = computeDerivedKeyInfoFields({
      fy_start_date: tki.fy_start_date,
      vat_quarters: tki.vat_quarters,
      revenue_or_income_mode: tki.revenue_or_income_mode,
      direct_costs_mode: tki.direct_costs_mode,
      existingCorpTaxDeadline: tki.corp_tax_deadline,
      fyStartSerial: tki.key_info_extra?.fyStartSerial ?? null,
    });
    applySharedKeyInfoCellsToGrid_(keyInfoGrid, tki, derived, { resetKpiToParent });

    // Master-only KeyInfo columns
    if (tki.key_info_extra?.parentTemplateUrl !== undefined) {
      setGridCell1_(keyInfoGrid, 1, "E", tki.key_info_extra.parentTemplateUrl || "");
    }
    setGridCell1_(keyInfoGrid, 4, "Q", tki.accounting_tool || "None");
    setGridCell1_(keyInfoGrid, 8, "Q", tki.crm_tool || "None");
    setGridCell1_(keyInfoGrid, 9, "Q", tki.crm_drives || "NA");
    if (tki.time_tool) setGridCell1_(keyInfoGrid, 14, "Q", tki.time_tool);

    const crmConn = tki.crm_connection_config || {};
    setGridCell1_(keyInfoGrid, 11, "X", crmConn.googleSheetUrl || "");
    setGridCell1_(keyInfoGrid, 12, "X", crmConn.googleSheetTab || "");
    setGridCell1_(keyInfoGrid, 13, "X", crmConn.googleSheetKeyHeaders || "");
    setGridCell1_(keyInfoGrid, 14, "X", crmConn.googleSheetHeaderRow || "1");
    setGridCell1_(keyInfoGrid, 16, "X", crmConn.clickUpListId || "");
    setGridCell1_(keyInfoGrid, 17, "X", crmConn.clickUpViewId || "");
    setGridCell1_(keyInfoGrid, 24, "X", crmConn.mondayBoardId || "");
    const excel = crmConn.excel || {};
    setGridCell1_(keyInfoGrid, 33, "X", excel.azureTenantId || "");
    setGridCell1_(keyInfoGrid, 34, "X", excel.azureClientId || "");
    setGridCell1_(keyInfoGrid, 35, "X", "");
    setGridCell1_(keyInfoGrid, 36, "X", excel.driveId || "");
    setGridCell1_(keyInfoGrid, 37, "X", excel.fileId || "");
    setGridCell1_(keyInfoGrid, 38, "X", excel.worksheetName || "");
    setGridCell1_(keyInfoGrid, 39, "X", excel.range || "");
    setGridCell1_(keyInfoGrid, 40, "X", excel.columnRow || "");
    setGridCell1_(keyInfoGrid, 41, "X", excel.keyHeaders || "");

    setGridColSlice1_(keyInfoGrid, "AT", 4, 22, Array.isArray(tki.contractor_categories) ? tki.contractor_categories : []);
    setGridColSlice1_(keyInfoGrid, "AT", 24, 40, Array.isArray(tki.passthrough_categories) ? tki.passthrough_categories : []);

    const accMap = tki.accounting_category_mappings || {};
    setGridColSlice1_(keyInfoGrid, "BA", 2, 17, accMap.revenue || []);
    setGridColSlice1_(keyInfoGrid, "BA", 19, 28, accMap.cosStaffCosts || []);
    setGridColSlice1_(keyInfoGrid, "BA", 35, 43, accMap.nonCosStaffCosts || []);
    setGridColSlice1_(keyInfoGrid, "BA", 50, 52, accMap.corporationTax || []);
    setGridColSlice1_(keyInfoGrid, "BA", 54, 56, accMap.depreciation || []);
    setGridColSlice1_(keyInfoGrid, "BA", 59, 78, accMap.otherCostOfSale || []);
    setGridColSlice1_(keyInfoGrid, "BA", 81, 93, accMap.nonOperatingIncome || []);
    setGridColSlice1_(keyInfoGrid, "BA", 101, 110, accMap.nonOperatingExpenses || []);
    setGridColSlice1_(keyInfoGrid, "BA", 128, 180, accMap.ignore || []);

    const plMap = Array.isArray(tki.product_line_mappings) ? tki.product_line_mappings : [];
    for (let i = 0; i < 40; i++) {
      setGridCell1_(keyInfoGrid, 23 + i, "E", plMap[i]?.crmProductLine || "");
      setGridCell1_(keyInfoGrid, 23 + i, "F", plMap[i]?.mappedTo || "");
    }
    const lsMap = Array.isArray(tki.lead_source_mappings) ? tki.lead_source_mappings : [];
    for (let i = 0; i < 44; i++) {
      setGridCell1_(keyInfoGrid, 32 + i, "I", lsMap[i]?.crmSource || "");
      setGridCell1_(keyInfoGrid, 32 + i, "J", lsMap[i]?.mappedTo || "");
    }
    const stMap = Array.isArray(tki.crm_status_mappings) ? tki.crm_status_mappings : [];
    for (let i = 0; i < 44; i++) {
      setGridCell1_(keyInfoGrid, 32 + i, "L", stMap[i]?.status || "");
      setGridCell1_(keyInfoGrid, 32 + i, "M", stMap[i]?.likelihood || "");
      setGridCell1_(keyInfoGrid, 32 + i, "N", stMap[i]?.startDateRule || "");
    }

    // CoA (`AW2:AW`), P&L categories (`BE2:BE`), Remaining categories (`BG2:BG`)
    const coa = Array.isArray(tki.chart_of_accounts) ? tki.chart_of_accounts : [];
    const plCats = Array.isArray(tki.pl_categories) ? tki.pl_categories : [];
    const remCats = computeRemainingPlCategories(plCats, accMap);
    const maxCatRows = Math.max(keyInfoGrid.length, coa.length + 1, plCats.length + 1, remCats.length + 1, 200);
    for (let r1 = 2; r1 <= maxCatRows; r1++) {
      const idx = r1 - 2;
      setGridCell1_(keyInfoGrid, r1, "AW", idx < coa.length ? coa[idx] : "");
      setGridCell1_(keyInfoGrid, r1, "BE", idx < plCats.length ? plCats[idx] : "");
      setGridCell1_(keyInfoGrid, r1, "BG", idx < remCats.length ? remCats[idx] : "");
    }

    // DataChgAlert rules
    const auto = tki.automation_config || {};
    if (auto.frequencies) {
      setGridCell1_(dcaGrid, 2, "Y", auto.frequencies.invoices ?? "");
      setGridCell1_(dcaGrid, 3, "Y", auto.frequencies.crm ?? "");
      setGridCell1_(dcaGrid, 4, "Y", auto.frequencies.expenses ?? "");
    }
    const ensureDcaLabel_ = (r1, colLetter, labelText) => {
      const r0 = r1 - 1;
      const c0 = colLetterToIdx0_(colLetter);
      const cur = String(dcaGrid?.[r0]?.[c0] ?? "").trim();
      if (!cur) setGridCell1_(dcaGrid, r1, colLetter, labelText);
    };
    {
      const inv = auto.invoices || {};
      setGridCell1_(dcaGrid, 32, "B", inv.monthsToCompare ?? "6");
      setGridCell1_(dcaGrid, 33, "B", inv.monthsForOthers ?? "6");
      setGridCell1_(dcaGrid, 39, "D", inv.handlingMethod ?? "Look for slot");
      setGridCell1_(dcaGrid, 39, "F", inv.monthTolerance ?? "0");
      setGridCell1_(dcaGrid, 39, "H", inv.includeHalfThird ?? "Yes");
      setGridCell1_(dcaGrid, 50, "B", inv.defaultProjectInvoiceDetails ?? "50-50");
      setGridCell1_(dcaGrid, 51, "B", inv.defaultRetainerInvoiceDate ?? "28");
      setGridCell1_(dcaGrid, 52, "B", inv.defaultDaysToPay ?? "30");
      setGridCell1_(dcaGrid, 47, "B", inv.updateDaysToPayNewMonth ?? "Yes");
      setGridCell1_(dcaGrid, 48, "B", inv.createInvoiceRowsRetainers ?? "Yes");
      const d = inv.discrepancies || {};
      ensureDcaLabel_(39, "A", "Missing invoice?");
      ensureDcaLabel_(40, "A", "Client mismatch");
      ensureDcaLabel_(41, "A", "Inv amt mismatch?");
      ensureDcaLabel_(42, "A", "Sent date mismatch?");
      ensureDcaLabel_(43, "A", "Duplicate inv no ?");
      ensureDcaLabel_(44, "A", "Fully paid on mismatch?");
      ensureDcaLabel_(45, "A", "Status mismatch?");
      setGridCell1_(dcaGrid, 39, "B", d.missingInvoice ?? "Include");
      setGridCell1_(dcaGrid, 40, "B", d.clientMismatch ?? "Include");
      setGridCell1_(dcaGrid, 41, "B", d.invAmtMismatch ?? "Include");
      setGridCell1_(dcaGrid, 42, "B", d.sentDateMismatch ?? "Include");
      setGridCell1_(dcaGrid, 43, "B", d.duplicateInvNo ?? "Ignore");
      setGridCell1_(dcaGrid, 44, "B", d.fullyPaidMismatch ?? "Include");
      setGridCell1_(dcaGrid, 45, "B", d.statusMismatch ?? "Include");
      setGridCell1_(dcaGrid, 46, "B", d.selectDuplicateOverride ?? "Yes");
    }
    {
      const exp = auto.expenses || {};
      setGridCell1_(dcaGrid, 101, "B", exp.monthsToCompare ?? "6");
      setGridCell1_(dcaGrid, 102, "B", exp.monthsForOthers ?? "6");
      setGridCell1_(dcaGrid, 105, "B", exp.defaultDirectCostDetails ?? "50-50");
      setGridCell1_(dcaGrid, 106, "B", exp.defaultRetainerExpenseDate ?? "28");
      setGridCell1_(dcaGrid, 111, "H", exp.handlingMethod ?? "Look for slot");
      setGridCell1_(dcaGrid, 111, "J", exp.monthTolerance ?? "0");
      const d = exp.discrepancies || {};
      ensureDcaLabel_(111, "A", "Missing cost?");
      ensureDcaLabel_(112, "A", "Duplicate app ID?");
      ensureDcaLabel_(113, "A", "Descr. mismatch?");
      ensureDcaLabel_(114, "A", "Amount mismatch?");
      ensureDcaLabel_(115, "A", "VAT mismatch?");
      ensureDcaLabel_(116, "A", "Rec date mismatch?");
      ensureDcaLabel_(117, "A", "Pay date mismatch?");
      ensureDcaLabel_(118, "A", "Status mismatch?");
      setGridCell1_(dcaGrid, 111, "B", d.missingCost ?? "Include");
      setGridCell1_(dcaGrid, 112, "B", d.duplicateAppId ?? "Ignore");
      setGridCell1_(dcaGrid, 113, "B", d.descrMismatch ?? "Include");
      setGridCell1_(dcaGrid, 114, "B", d.amountMismatch ?? "Include");
      setGridCell1_(dcaGrid, 115, "B", d.vatMismatch ?? "Include");
      setGridCell1_(dcaGrid, 116, "B", d.recDateMismatch ?? "Include");
      setGridCell1_(dcaGrid, 117, "B", d.payDateMismatch ?? "Include");
      setGridCell1_(dcaGrid, 118, "B", d.statusMismatch ?? "Include");
    }
    {
      const crmAuto = auto.crm || {};
      const crmMonths = crmAuto.monthsToCompare ?? crmAuto.monthsForOthers ?? "6";
      setGridCell1_(dcaGrid, 55, "B", crmMonths);
      setGridCell1_(dcaGrid, 56, "B", crmMonths);
      setGridCell1_(dcaGrid, 82, "B", crmAuto.pipelineAddJobsToConf ?? "Yes");
      const rules = crmAuto.rules || {};
      const defaultDashPipeLabels = [
        "Missing job?",
        "Client mismatch?",
        "Job name mismatch?",
        "Revenue mismatch?",
        "Direct costs mismatch?",
        "Start date mismatch?",
        "End date mismatch?",
        "% likel. mismatch",
      ];
      const defaultDashConfLabels = [
        "Missing job?",
        "Client mismatch?",
        "Job name mismatch?",
        "Revenue mismatch?",
        "Direct costs mismatch?",
        "Start date mismatch?",
        "End date mismatch?",
      ];
      const defaultCrmPipeLabels = [
        "Missing job?",
        "Client mismatch?",
        "Job name mismatch?",
        "Revenue mismatch?",
        "Direct costs mismatch?",
        "Start date mismatch?",
        "End date mismatch?",
        "% likel. mismatch",
      ];
      const defaultCrmConfLabels = [
        "Missing job?",
        "Client mismatch?",
        "Job name mismatch?",
        "Revenue mismatch?",
        "Direct costs mismatch?",
        "Start date mismatch?",
        "End date mismatch?",
      ];
      const patchRuleList = (startR1, nameCol, gasCol, pmaCol, list, defaultLabels, defaultMissingGas = "Include") => {
        if (Array.isArray(list) && list.length > 0) {
          list.slice(0, 8).forEach((rule, idx) => {
            if (rule?.label) setGridCell1_(dcaGrid, startR1 + idx, nameCol, rule.label);
            if (rule?.gasAction) setGridCell1_(dcaGrid, startR1 + idx, gasCol, rule.gasAction);
            if (rule?.pmaAction) setGridCell1_(dcaGrid, startR1 + idx, pmaCol, rule.pmaAction);
          });
        } else if (Array.isArray(defaultLabels)) {
          defaultLabels.forEach((lbl, idx) => {
            ensureDcaLabel_(startR1 + idx, nameCol, lbl);
            const fallbackGas = /missing\s*job/i.test(lbl) ? defaultMissingGas : "Include";
            ensureDcaLabel_(startR1 + idx, gasCol, fallbackGas);
            ensureDcaLabel_(startR1 + idx, pmaCol, "Include");
          });
        }
      };
      patchRuleList(59, "A", "B", "C", rules.dashPipe, defaultDashPipeLabels, "Include");
      patchRuleList(59, "D", "E", "F", rules.dashConf, defaultDashConfLabels, "Include");
      patchRuleList(72, "A", "B", "C", rules.crmPipe, defaultCrmPipeLabels, "Exclude");
      patchRuleList(72, "D", "E", "F", rules.crmConf, defaultCrmConfLabels, "Exclude");
    }
  }

  return { masterKeyInfoGrid: keyInfoGrid, dataChgAlertGrid: dcaGrid };
}

async function resolveMasterKeyInfoSupabaseClient_(supabase = null) {
  if (supabase) return supabase;
  const mod = await import("./supabaseClient.js");
  return mod.getSupabaseAdmin();
}

async function resolveMasterSyncConfigRow_(sb, clientId) {
  if (!sb || !clientId) return null;
  const { loadTenantConnectorConfig } = await import("./stage6SchemaStatus.js");
  return loadTenantConnectorConfig(clientId, { supabase: sb, throwOnError: true });
}

/**
 * Direct-SQL helper for updating Accounting Org IDs (`tenant_key_info.key_info_extra.xeroTenantId` / `qbRealmId` / `freeagentSubdomain` / `sageBusinessId`)
 * without routing through legacy virtual Sheets or JSONB grids.
 */
export async function persistMasterAccountingOrgIdDirect(
  ctx,
  { xeroTenantId = undefined, qbRealmId = undefined, freeagentSubdomain = undefined, sageBusinessId = undefined } = {},
  { supabase = null } = {}
) {
  if (!ctx?.clientId) return { ok: false, reason: "missing_ctx" };
  const sb = await resolveMasterKeyInfoSupabaseClient_(supabase);
  if (!sb) return { ok: false, reason: "no_supabase" };

  const existing = await loadTenantKeyInfo(ctx.clientId, { bypassCache: true, supabase: sb }).catch(() => null);
  const nextExtra =
    existing?.key_info_extra && typeof existing.key_info_extra === "object"
      ? { ...existing.key_info_extra }
      : {};
  let touched = false;
  if (xeroTenantId !== undefined) {
    const cleanXeroId = String(xeroTenantId ?? "").trim();
    nextExtra.xeroTenantId = cleanXeroId;
    if (!cleanXeroId) nextExtra.xeroDisconnected = true;
    else delete nextExtra.xeroDisconnected;
    touched = true;
  }
  if (qbRealmId !== undefined) {
    const cleanQbId = String(qbRealmId ?? "").trim();
    nextExtra.qbRealmId = cleanQbId;
    if (!cleanQbId) nextExtra.qbDisconnected = true;
    else delete nextExtra.qbDisconnected;
    touched = true;
  }
  if (freeagentSubdomain !== undefined) {
    const cleanFaSub = String(freeagentSubdomain ?? "").trim();
    nextExtra.freeagentSubdomain = cleanFaSub;
    if (!cleanFaSub) nextExtra.freeagentDisconnected = true;
    else delete nextExtra.freeagentDisconnected;
    touched = true;
  }
  if (sageBusinessId !== undefined) {
    const cleanSageId = String(sageBusinessId ?? "").trim();
    nextExtra.sageBusinessId = cleanSageId;
    if (!cleanSageId) nextExtra.sageDisconnected = true;
    else delete nextExtra.sageDisconnected;
    touched = true;
  }

  if (touched) {
    await upsertTenantKeyInfo(ctx, { key_info_extra: nextExtra }, { supabase: sb });
  }

  invalidateTenantKeyInfoCache(ctx.clientName, ctx.clientId);
  return { ok: true };
}

/**
 * Reads typed + Master Sync Config spreadsheet CRM integration settings directly from Supabase
 * (`tenant_key_info.crm_connection_config`, `crm_tool`, `CRMList!AD2`, `DataFromCRM!1:1`).
 */
export async function readSpreadsheetCrmConfigDirect(ctx, { supabase = null } = {}) {
  if (!ctx?.clientId) return null;
  const sb = await resolveMasterKeyInfoSupabaseClient_(supabase);
  if (!sb) return null;

  const [tki, syncCfg] = await Promise.all([
    loadTenantKeyInfo(ctx.clientId, { bypassCache: true, supabase: sb }).catch(() => null),
    resolveMasterSyncConfigRow_(sb, ctx.clientId).catch(() => null),
  ]);

  const conn = tki?.crm_connection_config && typeof tki.crm_connection_config === "object"
    ? tki.crm_connection_config
    : {};
  const excelConn = conn.excel && typeof conn.excel === "object" ? conn.excel : {};

  const crmRow2 = Array.isArray(syncCfg?.crm_list_config?.headerRows?.[1])
    ? syncCfg.crm_list_config.headerRows[1]
    : [];
  const dfcHeaders = (Array.isArray(syncCfg?.crm_raw_headers) ? syncCfg.crm_raw_headers : [])
    .map((h) => String(h ?? "").trim())
    .filter(Boolean);

  return {
    crmTool: String(tki?.crm_tool || "").trim(),
    googleSheet: {
      url: String(conn.googleSheetUrl || "").trim(),
      tab: String(conn.googleSheetTab || "").trim(),
      keyHeaders: String(conn.googleSheetKeyHeaders || "").trim(),
      headerRow: String(conn.googleSheetHeaderRow || "1").trim(),
      x11Url: String(conn.googleSheetUrl || "").trim(),
      x12Tab: String(conn.googleSheetTab || "").trim(),
      x14Url: "",
      x15Tab: "",
    },
    excel: {
      azureTenantId: String(excelConn.azureTenantId || "").trim(),
      azureClientId: String(excelConn.azureClientId || "").trim(),
      hasAzureClientSecret: Boolean(excelConn.hasAzureClientSecret),
      azureClientSecret: "",
      driveId: String(excelConn.driveId || "").trim(),
      fileId: String(excelConn.fileId || "").trim(),
      worksheetName: String(excelConn.worksheetName || "").trim(),
      range: String(excelConn.range || "").trim(),
      columnRow: String(excelConn.columnRow || "").trim(),
      keyHeaders: String(excelConn.keyHeaders || "").trim(),
    },
    ad2: String(crmRow2[29] ?? "").trim(),
    dfcHeaders,
  };
}

/**
 * Direct-SQL helper for saving Google Sheet or Microsoft Excel CRM config
 * (`tenant_key_info` + `pulse_master_sync_configs`). Never stores secrets in KeyInfo.
 */
export async function saveSpreadsheetCrmIntegrationDirect(
  ctx,
  { crmTool = "", googleSheet = null, excel = null, setDefaultAd2 = false } = {},
  { supabase = null } = {}
) {
  if (!ctx?.clientId) return { ok: false, reason: "missing_ctx" };
  const sb = await resolveMasterKeyInfoSupabaseClient_(supabase);
  if (!sb) return { ok: false, reason: "no_supabase" };

  const existing = await loadTenantKeyInfo(ctx.clientId, { bypassCache: true, supabase: sb }).catch(() => null);
  const prevConn = existing?.crm_connection_config && typeof existing.crm_connection_config === "object"
    ? existing.crm_connection_config
    : {};
  const nextConn = { ...prevConn };

  if (googleSheet && typeof googleSheet === "object") {
    if (googleSheet.url !== undefined) nextConn.googleSheetUrl = String(googleSheet.url ?? "").trim();
    if (googleSheet.tab !== undefined) nextConn.googleSheetTab = String(googleSheet.tab ?? "").trim();
    if (googleSheet.keyHeaders !== undefined) nextConn.googleSheetKeyHeaders = String(googleSheet.keyHeaders ?? "").trim();
    if (googleSheet.headerRow !== undefined) nextConn.googleSheetHeaderRow = String(googleSheet.headerRow ?? "").trim();
  }

  if (excel && typeof excel === "object") {
    const prevExcel = prevConn.excel && typeof prevConn.excel === "object" ? prevConn.excel : {};
    const nextExcel = { ...prevExcel };
    if (excel.azureTenantId !== undefined) nextExcel.azureTenantId = String(excel.azureTenantId ?? "").trim();
    if (excel.azureClientId !== undefined) nextExcel.azureClientId = String(excel.azureClientId ?? "").trim();
    if (excel.hasAzureClientSecret !== undefined) nextExcel.hasAzureClientSecret = Boolean(excel.hasAzureClientSecret);
    if (excel.driveId !== undefined) nextExcel.driveId = String(excel.driveId ?? "").trim();
    if (excel.fileId !== undefined) nextExcel.fileId = String(excel.fileId ?? "").trim();
    if (excel.worksheetName !== undefined) nextExcel.worksheetName = String(excel.worksheetName ?? "").trim();
    if (excel.range !== undefined) nextExcel.range = String(excel.range ?? "").trim();
    if (excel.columnRow !== undefined) nextExcel.columnRow = String(excel.columnRow ?? "").trim();
    if (excel.keyHeaders !== undefined) nextExcel.keyHeaders = String(excel.keyHeaders ?? "").trim();
    nextConn.excel = nextExcel;
  }

  const typedPatch = { crm_connection_config: nextConn };
  if (crmTool !== undefined) typedPatch.crm_tool = String(crmTool ?? "").trim() || "None";

  await upsertTenantKeyInfo(ctx, typedPatch, { supabase: sb });

  const syncCfg = setDefaultAd2 ? await resolveMasterSyncConfigRow_(sb, ctx.clientId).catch(() => null) : null;
  if (syncCfg && setDefaultAd2 && syncCfg.crm_list_config && typeof syncCfg.crm_list_config === "object") {
    const syncUpdate = {};
    const nextCrmListCfg = structuredClone(syncCfg.crm_list_config);
    if (!Array.isArray(nextCrmListCfg.headerRows)) nextCrmListCfg.headerRows = [[], []];
    while (nextCrmListCfg.headerRows.length < 2) nextCrmListCfg.headerRows.push([]);
    if (!Array.isArray(nextCrmListCfg.headerRows[1])) nextCrmListCfg.headerRows[1] = [];
    while (nextCrmListCfg.headerRows[1].length <= 29) nextCrmListCfg.headerRows[1].push("");
    nextCrmListCfg.headerRows[1][29] = "System ID (Do Not Edit)";
    const { patchTenantConnectorConfig } = await import("./stage6SchemaStatus.js");
    await patchTenantConnectorConfig(
      ctx,
      { crm_list_config: nextCrmListCfg },
      { supabase: sb, clientName: ctx.clientName }
    );
  }

  invalidateTenantKeyInfoCache(ctx.clientName, ctx.clientId);
  return { ok: true };
}

/**
 * Direct-SQL helper for disconnecting Google Sheet (`X11:X15`) or Microsoft Excel (`X33:X41`)
 * while preserving `crm_tool` (`Q8`).
 */
export async function clearSpreadsheetCrmIntegrationDirect(
  ctx,
  { type = "google_sheet" } = {},
  { supabase = null } = {}
) {
  if (!ctx?.clientId) return { ok: false, reason: "missing_ctx" };
  const sb = await resolveMasterKeyInfoSupabaseClient_(supabase);
  if (!sb) return { ok: false, reason: "no_supabase" };

  const existing = await loadTenantKeyInfo(ctx.clientId, { bypassCache: true, supabase: sb }).catch(() => null);
  const prevConn = existing?.crm_connection_config && typeof existing.crm_connection_config === "object"
    ? existing.crm_connection_config
    : {};
  const nextConn = { ...prevConn };
  const isExcel = String(type || "").toLowerCase() === "excel";

  if (isExcel) {
    nextConn.excel = {
      azureTenantId: "",
      azureClientId: "",
      hasAzureClientSecret: false,
      driveId: "",
      fileId: "",
      worksheetName: "",
      range: "",
      columnRow: "",
      keyHeaders: "",
    };
  } else {
    nextConn.googleSheetUrl = "";
    nextConn.googleSheetTab = "";
    nextConn.googleSheetKeyHeaders = "";
    nextConn.googleSheetHeaderRow = "";
  }

  await upsertTenantKeyInfo(ctx, { crm_connection_config: nextConn }, { supabase: sb });

  invalidateTenantKeyInfoCache(ctx.clientName, ctx.clientId);
  return { ok: true };
}


