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

import fs from "fs";
import path from "path";
import { formatCellForDisplay } from "./gasRuntime/sheetValueUtils.js";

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

export const MONTHLY_36_BAND_COLS = Object.freeze([
  6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17,
  21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32,
  36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47,
]);

const MONTHLY_36_BAND_MAP = new Map(MONTHLY_36_BAND_COLS.map((col, idx) => [col, idx]));

const _tenantKeyInfoCache = new Map();
let _schemaStatusCache = { value: null, expiresAt: 0 };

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

function parseNumberLoose_(val, fallback = 0) {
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

function parsePercentOrDecimal_(val, fallback = 0) {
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

  const [clientsFlagReady, cashSemanticFormulaReady, tenantKeyInfoExpandedReady] = await Promise.all([
    probeCol("clients", "phase9_calc_mode"),
    probeCol("pulse_cash_adjustments", "semantic_formula"),
    probeCol("tenant_key_info", "payroll_tax_tables"),
  ]);

  const missing = [];
  if (!clientsFlagReady) missing.push("clients.phase9_calc_mode");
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
 * and builds the canonical 36-month FY calendar.
 */
export function computeFyCalendar(fyStartInput) {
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
  for (let i = 0; i < 36; i++) {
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
    months,
    monthByYm,
  };
}

/**
 * Converts a `"YYYY-MM"` period key to a 0-based Cash column index (`1..36`, B..AK),
 * or `-1` if not found in the 36-month calendar.
 */
export function monthYmToCashColIdx(ym, fyCalendar) {
  if (!ym || !fyCalendar?.monthByYm) return -1;
  const entry = fyCalendar.monthByYm.get(String(ym).trim());
  return entry ? entry.index + 1 : -1;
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
  jnlAppListF2 = null,
  crmListRow2 = null,
  existingTenantKeyInfo = null,
} = {}) {
  const primary = Array.isArray(clientKeyInfoGrid) && clientKeyInfoGrid.length > 0 ? clientKeyInfoGrid : masterKeyInfoGrid;
  const fallback =
    Array.isArray(clientKeyInfoGrid) && clientKeyInfoGrid.length > 0 && Array.isArray(masterKeyInfoGrid)
      ? masterKeyInfoGrid
      : null;
  const hasAnyGrid = Array.isArray(primary) && primary.length > 0;
  const existing = existingTenantKeyInfo || {};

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
  const rawDcMode = cell(8, "D") || existing.direct_costs_mode || "Contractors";
  const directCostsMode =
    revenueFocus === "Income" ? "Pass-through" : rawDcMode === "Pass-through" ? "Pass-through" : "Contractors";

  const trackedBankAccounts = [];
  const bankAccountDetails = [];
  if (hasAnyGrid) {
    for (let r1 = 12; r1 <= 21; r1++) {
      const name = cell(r1, "H");
      const id = cell(r1, "I");
      if (name && !name.toLowerCase().includes("non-cash") && !name.endsWith(":")) {
        trackedBankAccounts.push(name);
        bankAccountDetails.push({ name, id });
      }
    }
  }

  const nonCashAccounts = [];
  if (hasAnyGrid) {
    for (let r1 = 23; r1 <= 28; r1++) {
      const name = cell(r1, "H");
      const id = cell(r1, "I");
      if (name && !name.toLowerCase().includes("non-cash") && !name.endsWith(":")) {
        nonCashAccounts.push({ name, id });
      }
    }
  }

  const overheadMappings = [];
  if (hasAnyGrid) {
    const maxOhRow = Math.min(Math.max(primary?.length || 0, fallback?.length || 0), 210);
    for (let r1 = 2; r1 <= maxOhRow; r1++) {
      const plCategory = cell(r1, "AZ");
      const outgoingsCategory = cell(r1, "BA");
      if (plCategory || outgoingsCategory) {
        overheadMappings.push({ row: r1, plCategory, outgoingsCategory });
      }
    }
  }

  const baSlice = (startR1, endR1) => (hasAnyGrid ? getRangeCol_(primary, "BA", startR1, endR1, fallback) : []);
  const accountingCategoryMappings = hasAnyGrid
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
  if (hasAnyGrid) {
    for (let r1 = 23; r1 <= 62; r1++) {
      const crmProductLine = cell(r1, "E");
      const mappedTo = cell(r1, "F");
      if (crmProductLine || mappedTo) {
        productLineMappings.push({ crmProductLine, mappedTo });
      }
    }
  }

  const leadSourceMappings = [];
  if (hasAnyGrid) {
    for (let r1 = 32; r1 <= 75; r1++) {
      const crmSource = cell(r1, "I");
      const mappedTo = cell(r1, "J");
      if (crmSource || mappedTo) {
        leadSourceMappings.push({ crmSource, mappedTo });
      }
    }
  }

  const crmStatusMappings = [];
  if (hasAnyGrid) {
    for (let r1 = 32; r1 <= 75; r1++) {
      const status = cell(r1, "L");
      if (status) {
        crmStatusMappings.push({
          status,
          likelihood: cell(r1, "M"),
          startDateRule: cell(r1, "N"),
        });
      }
    }
  }

  // Strictly NON-SECRET CRM connection params (`X11:X41` skipping `X35` `azureClientSecret`)
  const rawX11 = cell(11, "X");
  const rawX14 = cell(14, "X");
  const isX14LegacyUrl =
    Boolean(rawX14) &&
    !/^\d{1,4}$/.test(rawX14) &&
    (rawX14.includes("docs.google.com") || /^[A-Za-z0-9_-]{15,120}$/.test(rawX14));
  const crmConnectionConfig = hasAnyGrid
    ? {
        googleSheetUrl: rawX11 || (isX14LegacyUrl ? rawX14 : ""),
        googleSheetTab: cell(12, "X") || cell(15, "X"),
        googleSheetKeyHeaders: cell(13, "X"),
        googleSheetHeaderRow: /^\d{1,4}$/.test(rawX14) ? rawX14 : "1",
        clickUpListId: cell(16, "X"),
        clickUpViewId: cell(17, "X"),
        mondayBoardId: cell(24, "X"),
        excel: {
          azureTenantId: cell(33, "X"),
          azureClientId: cell(34, "X"),
          hasAzureClientSecret: Boolean(cell(35, "X")),
          driveId: cell(36, "X"),
          fileId: cell(37, "X"),
          worksheetName: cell(38, "X"),
          range: cell(39, "X"),
          columnRow: cell(40, "X"),
          keyHeaders: cell(41, "X"),
        },
      }
    : existing.crm_connection_config || {};

  // Portal feature flags (`KeyInfo!B143:B148`)
  const existingPortalFlags = existing.portal_feature_flags || {};
  const portalFeatureFlags = hasAnyGrid
    ? {
        showStaffCostsRatio: cell(143, "B") || existingPortalFlags.showStaffCostsRatio || "Yes",
        showCashMenu: cell(144, "B") || existingPortalFlags.showCashMenu || "Yes",
        showBudget: cell(145, "B") || existingPortalFlags.showBudget || "Yes",
        showCashflowChart: cell(146, "B") || existingPortalFlags.showCashflowChart || "Yes",
        showLast12MonthsChart: cell(147, "B") || existingPortalFlags.showLast12MonthsChart || "Yes",
        showTrendlines: cell(148, "B") || existingPortalFlags.showTrendlines || "Yes",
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
  if (jnlAppListF2 !== null && jnlAppListF2 !== undefined) {
    automationConfig = { ...automationConfig, expenseStatusMapping: String(jnlAppListF2 || "Actual").trim() };
  }
  if (crmListRow2 && typeof crmListRow2 === "object") {
    automationConfig = { ...automationConfig, crmJobDefinitions: crmListRow2 };
  }

  const parsedTaxTables = hasAnyGrid ? extractPayrollTaxTablesFromKeyInfoGrid(primary, fallback) : {};
  const payrollTaxTables =
    Object.keys(parsedTaxTables).length > 0 ? parsedTaxTables : existing.payroll_tax_tables || {};

  const standardLeadSources = hasAnyGrid
    ? getRangeCol_(primary, "G", 32, 60, fallback)
    : existing.standard_lead_sources || [];
  const clientLeadSources = hasAnyGrid ? getRangeCol_(primary, "G", 63, 72, fallback) : [];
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

  return {
    client_id: clientId || existing.client_id || null,
    client_name: clientName || existing.client_name || "",
    normalized_key: normalizedKey || existing.normalized_key || normalizeClientKeyLocal_(clientName || existing.client_name),
    fy_start_date: fyStartDate,
    revenue_or_income_mode: revenueFocus,
    direct_costs_mode: directCostsMode,
    accounting_tool: cell(4, "Q") || existing.accounting_tool || "None",
    crm_tool: cell(8, "Q") || existing.crm_tool || "None",
    crm_drives: cell(9, "Q") || existing.crm_drives || "NA",
    primary_currency: cell(17, "B") || existing.primary_currency || "GBP",
    currency_symbol: cell(4, "D") || existing.currency_symbol || "£",
    invoice_method: cell(8, "F") || existing.invoice_method || "Whole",
    contractor_categories: hasAnyGrid
      ? getRangeCol_(primary, "AT", 4, 22, fallback)
      : existing.contractor_categories || [],
    passthrough_categories: hasAnyGrid
      ? getRangeCol_(primary, "AT", 24, 40, fallback)
      : existing.passthrough_categories || [],
    tracked_bank_accounts: hasAnyGrid ? trackedBankAccounts : existing.tracked_bank_accounts || [],
    tracked_non_cash_accounts: hasAnyGrid ? nonCashAccounts : existing.tracked_non_cash_accounts || [],
    overhead_mappings: hasAnyGrid ? overheadMappings : existing.overhead_mappings || [],
    product_lines: hasAnyGrid ? getRangeCol_(primary, "B", 23, 37, fallback) : existing.product_lines || [],
    lead_sources: combinedLeadSources,
    crm_field_mappings: existing.crm_field_mappings || {},
    kpi_colour_rules: hasAnyGrid ? extractKpiColourRules_(primary, fallback) : existing.kpi_colour_rules || {},
    tolerance_rules: existing.tolerance_rules || {},
    portal_feature_flags: portalFeatureFlags,
    client_importrange_backup: existing.client_importrange_backup || {},
    client_materialized_at: existing.client_materialized_at || null,
    // Expanded Stage 9.0 columns
    corp_tax_deadline: hasAnyGrid
      ? formatCellForDisplay("master", "KeyInfo", 3, 1, rawCell(4, "B"), primary) || cell(4, "B")
      : existing.corp_tax_deadline || "",
    vat_quarters: cell(6, "B") || existing.vat_quarters || "",
    vat_payment_months: cell(7, "B") || existing.vat_payment_months || "",
    vat_payment_scheme: cell(8, "B") || existing.vat_payment_scheme || "Accrual",
    vat_rate: hasAnyGrid ? parsePercentOrDecimal_(rawCell(9, "B"), 0.2) : Number(existing.vat_rate ?? 0.2),
    tax_payment_method: cell(10, "B") || existing.tax_payment_method || "Standard",
    paye_cycle: cell(12, "B") || existing.paye_cycle || "Monthly",
    paye_quarterly_months: cell(13, "B") || existing.paye_quarterly_months || "N/A",
    use_gross_profit_method: cell(16, "B") || existing.use_gross_profit_method || "Yes",
    employment_allowance_eligible: cell(18, "B") || existing.employment_allowance_eligible || "No",
    employment_allowance_amount: hasAnyGrid
      ? parseNumberLoose_(rawCell(19, "B"), 0)
      : Number(existing.employment_allowance_amount ?? 0),
    cashflow_contractors_method: cell(20, "B") || existing.cashflow_contractors_method || "Notes metadata",
    personal_income_tax_managed: cell(21, "B") || existing.personal_income_tax_managed || "Yes",
    hours_per_workday: hasAnyGrid
      ? parseNumberLoose_(rawCell(22, "B"), 7.5)
      : Number(existing.hours_per_workday ?? 7.5),
    thousands_separator: cell(5, "D") || existing.thousands_separator || ",",
    job_costing_style: cell(11, "D") || existing.job_costing_style || "Standard",
    standard_charge_out_rate: hasAnyGrid
      ? parseNumberLoose_(rawCell(12, "D"), 2750)
      : Number(existing.standard_charge_out_rate ?? 2750),
    contractor_day_rate: hasAnyGrid
      ? parseNumberLoose_(rawCell(13, "D"), 2000)
      : Number(existing.contractor_day_rate ?? 2000),
    revenue_spread_method: cell(15, "D") || existing.revenue_spread_method || "EvenByMonth",
    uneven_split: cell(16, "D") || existing.uneven_split || "Yes",
    no_end_date_retainer_months: hasAnyGrid
      ? Math.max(0, Math.trunc(parseNumberLoose_(rawCell(18, "D"), 18)))
      : Number(existing.no_end_date_retainer_months ?? 18),
    recharged_expenses_delivery_pct: rechargedDeliveryPct,
    profit_share_pct: hasAnyGrid
      ? parsePercentOrDecimal_(rawCell(11, "F"), 0)
      : Number(existing.profit_share_pct ?? 0),
    profit_share_accrual: cell(12, "F") || existing.profit_share_accrual || "Monthly",
    profit_share_payment: cell(13, "F") || existing.profit_share_payment || "None",
    external_sheet_linking:
      hasAnyGrid ? (cell(3, "I").toLowerCase() === "yes" ? "Yes" : "No") : existing.external_sheet_linking || "No",
    time_tool: cell(14, "Q") || existing.time_tool || "None",
    making_up_cos_pct: rawOutgoingsA112,
    start_month_pattern: hasAnyGrid
      ? {
          fyStartPatternA: parseNumberLoose_(rawCell(2, "E"), null),
          fyStartPatternB: parseNumberLoose_(rawCell(2, "F"), null),
          vatPatternA: parseNumberLoose_(rawCell(6, "E"), null),
          vatPatternB: parseNumberLoose_(rawCell(6, "F"), null),
        }
      : existing.start_month_pattern || {},
    date_adjustment_rules: hasAnyGrid
      ? {
          projectStartDate: cell(15, "F"),
          projectEndDate: cell(16, "F"),
          retainerDates: cell(17, "F"),
          retainerDur: cell(18, "F"),
          moveCrmDatesIfPast: cell(19, "F"),
          noEndDateRetainerMonths: Math.max(0, Math.trunc(parseNumberLoose_(rawCell(18, "D"), 18))),
        }
      : existing.date_adjustment_rules || {},
    payroll_tax_tables: payrollTaxTables,
    bank_account_details: hasAnyGrid ? bankAccountDetails : existing.bank_account_details || [],
    accounting_category_mappings: accountingCategoryMappings,
    chart_of_accounts: hasAnyGrid
      ? getOpenEndedCol_(primary, "AW", 2, 500, fallback)
      : existing.chart_of_accounts || [],
    pl_categories: hasAnyGrid
      ? getOpenEndedCol_(primary, "BE", 2, 500, fallback)
      : existing.pl_categories || [],
    product_line_mappings: hasAnyGrid ? productLineMappings : existing.product_line_mappings || [],
    standard_lead_sources: standardLeadSources,
    lead_source_mappings: hasAnyGrid ? leadSourceMappings : existing.lead_source_mappings || [],
    crm_status_mappings: hasAnyGrid ? crmStatusMappings : existing.crm_status_mappings || [],
    crm_connection_config: crmConnectionConfig,
    automation_config: automationConfig,
    key_info_extra: hasAnyGrid
      ? {
          templateVersion: cell(1, "A"),
          setupWarning: cell(9, "D"),
          currencyRanges: cell(6, "D"),
          fyStartSerial: typeof rawFyStart === "number" ? rawFyStart : null,
        }
      : existing.key_info_extra || {},
    updated_at: new Date().toISOString(),
  };
}

/**
 * Invalidates the in-memory L1 cache for a client's typed KeyInfo.
 */
export function invalidateTenantKeyInfoCache(clientName) {
  if (!clientName) {
    _tenantKeyInfoCache.clear();
    return;
  }
  const key = normalizeClientKeyLocal_(clientName);
  _tenantKeyInfoCache.delete(key);
}

/**
 * Loads the canonical typed KeyInfo record for a client (by name or UUID).
 * Pre-Migration-0030 safe: seamlessly hydrates expanded fields from
 * `pulse_financial_configs.client_key_info_grid` when columns or values are absent.
 */
export async function loadTenantKeyInfo(clientNameOrId, { bypassCache = false, supabase = null } = {}) {
  const input = String(clientNameOrId || "").trim();
  if (!input) return null;

  const isUuid = UUID_REGEX.test(input);
  const cacheKey = isUuid ? `id:${input.toLowerCase()}` : normalizeClientKeyLocal_(input);
  const now = Date.now();
  if (!bypassCache && !supabase) {
    const cached = _tenantKeyInfoCache.get(cacheKey);
    if (cached && now < cached.expiresAt) {
      return cached.value;
    }
  }

  let sb = supabase;
  if (!sb) {
    const mod = await import("./supabaseClient.js");
    sb = mod.getSupabaseAdmin();
  }
  if (!sb) return null;

  const status = await checkPhase9FoundationSchemaStatus({ supabase: sb });
  let query = sb.from("tenant_key_info").select("*").limit(1);
  if (isUuid) {
    query = query.eq("client_id", input);
  } else {
    query = query.eq("normalized_key", normalizeClientKeyLocal_(input));
  }

  const { data: rows, error } = await query;
  if (error) {
    throw new Error(`loadTenantKeyInfo query failed: ${error.message}`);
  }
  let row = rows?.[0] || null;
  if (!row && !isUuid) {
    const { data: fallbackRows } = await sb
      .from("tenant_key_info")
      .select("*")
      .eq("client_name", input)
      .limit(1);
    row = fallbackRows?.[0] || null;
  }
  if (!row) return null;

  const needsGridHydration =
    !status.tenantKeyInfoExpandedReady ||
    !row.payroll_tax_tables ||
    Object.keys(row.payroll_tax_tables).length === 0;

  let enriched = row;
  if (needsGridHydration && row.client_id) {
    const { data: cfgRows } = await sb
      .from("pulse_financial_configs")
      .select("client_key_info_grid")
      .eq("client_id", row.client_id)
      .limit(1);
    const clientKiGrid = cfgRows?.[0]?.client_key_info_grid;
    if (Array.isArray(clientKiGrid) && clientKiGrid.length > 0) {
      enriched = extractTypedKeyInfoFromGrids({
        clientId: row.client_id,
        clientName: row.client_name,
        normalizedKey: row.normalized_key,
        clientKeyInfoGrid: clientKiGrid,
        existingTenantKeyInfo: row,
      });
    }
  }

  const calendar = computeFyCalendar(enriched.fy_start_date);
  const fullRecord = {
    ...enriched,
    fyCalendar: calendar,
  };

  if (!supabase) {
    _tenantKeyInfoCache.set(normalizeClientKeyLocal_(fullRecord.client_name), {
      value: fullRecord,
      expiresAt: now + L1_KEY_INFO_TTL_MS,
    });
    if (fullRecord.client_id) {
      _tenantKeyInfoCache.set(`id:${String(fullRecord.client_id).toLowerCase()}`, {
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

  const status = await checkPhase9FoundationSchemaStatus({ supabase: sb });
  const allowedCols = status.tenantKeyInfoExpandedReady
    ? [...LEGACY_TENANT_KEY_INFO_COLUMNS, ...EXPANDED_TENANT_KEY_INFO_COLUMNS]
    : LEGACY_TENANT_KEY_INFO_COLUMNS;

  const cleanPayload = {
    client_id: ctx.clientId,
    client_name: ctx.clientName || typedPayload.client_name || "",
    normalized_key: ctx.normalizedKey || typedPayload.normalized_key || normalizeClientKeyLocal_(ctx.clientName),
  };

  for (const col of allowedCols) {
    if (PROTOTYPE_KEYS.has(col)) continue;
    if (col === "client_id" || col === "client_name" || col === "normalized_key") continue;
    if (Object.prototype.hasOwnProperty.call(typedPayload, col) && typedPayload[col] !== undefined) {
      cleanPayload[col] = typedPayload[col];
    }
  }
  cleanPayload.updated_at = new Date().toISOString();

  const { error } = await sb.from("tenant_key_info").upsert(cleanPayload, { onConflict: "client_id" });
  if (error) {
    throw new Error(`upsertTenantKeyInfo failed: ${error.message}`);
  }

  invalidateTenantKeyInfoCache(ctx.clientName || cleanPayload.client_name);
  return {
    ok: true,
    expandedWritten: Boolean(status.tenantKeyInfoExpandedReady),
  };
}

