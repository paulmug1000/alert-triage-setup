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
import { getSupabaseAdmin, isSupabaseConfigured, fetchAllPagedRows } from "./supabaseClient.js";
import { extractSheetIdFromUrl, colLetterToNum } from "./sheetsClient.js";
import { unwrapSheetId } from "./sheetTokenService.js";
import { sanitizeFormulaInput } from "./userPermissions.js";
import { normalizeCellForStorage, formatCellForDisplay } from "./gasRuntime/sheetValueUtils.js";

const DANGEROUS_FORMULA_FN_RE = /=\s*[\s\S]*\b(IMPORT(?:XML|DATA|HTML|FEED|RANGE)|IMAGE|HYPERLINK|QUERY|WEBSERVICE|GOOGLEFINANCE|FILTERXML)\s*\(/i;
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
  stripSheetTextEscape,
  formatTextForSheetUserEntered,
  isPlaceholderInvoice,
  isPlaceholderExpense,
  parseVariableRetainerTag,
  formatVariableRetainerTag,
  isFixedScheduleRetainer,
  isVariableRetainerRow,
  parseYearMonth,
  computeInclusiveRetainerMonths,
  parseSheetDate,
  validateDateRange,
  getJobCostingRowFormulasLetterMap,
  hasActiveCrmIntegration,
  isCrmDrivenTab,
  getCrmDisplayName,
} from "../utils/helpers.js";
import {
  resolveAuthoritativeJobAnchor,
  verifyRelationalJobsParity,
  parseTabGridToRelationalModel,
  projectPhase8ModelToTabGrid,
} from "./relationalJobsService.js";
import {
  resolveAuthoritativeInputAnchor,
  verifyRelationalInputsParity,
  buildCashSemanticKeys_,
  parseOutgNotesTabToContractorEntries,
  preloadClientRelationalInputsBundle,
  reconstructRelationalTabFromBundle,
} from "./relationalInputsService.js";
import { preloadClientRelationalJobsBundle, buildCanonicalJobTabHeaderRow } from "./relationalJobsService.js";
import {
  getToleranceValues,
  matchInvoiceRowByNumberAndRule,
  buildInvFromAppMetaMap,
  lookupInvFromAppMeta,
} from "./sharedHelpers.js";
import {
  buildClientHeaderYmLookups,
  convertColMapToYmMap,
  convertYmMapToColMap,
  convertSalariesColMapToSemanticMap,
  convertSalariesSemanticMapToColMap,
  splitEntityFormulasAndNotes,
  syncJobBridgeLayoutAfterDirectWrite,
} from "./phase8BridgeLayoutService.js";
import {
  bumpCrossInstanceTabRevision_,
  commitDirectRelationalProjectionToEngine_,
  getOrLoadVirtualTabGrid_,
  invalidateSheetContextCache,
  resolveSupabaseSheetContext,
  saveVirtualTabGrid_,
} from "./masterEngineService.js";
import { scheduleBackgroundClientRecompute_ } from "./masterEngineRecomputeService.js";
import { upsertTenantKeyInfo, loadTenantKeyInfo, computeFyCalendar, MONTHLY_36_BAND_COLS } from "./tenantKeyInfoService.js";
import { computePayrollTaxesForMonthlySalary, isEmployeeActiveInMonth } from "./calcEngine/salariesCalc.js";
import {
  detectJobFormulaConflicts_,
  detectNonJobExternalFormulaConflicts_,
  recordNonJobFormulaOverrides_,
  buildFormulaOverrideWarningResponse,
} from "./formulaOverrideHelper.js";

const MIGRATION_0024_PATH = path.join(
  process.cwd(),
  "supabase/migrations/0024_phase7b_direct_relational_writes.sql"
);

const ALLOWED_JOBS_WRITE_MODES = new Set(["grid_virtual", "relational_direct"]);
const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parseValidSheetRow_(val) {
  if (val === null || val === undefined || val === "") return null;
  const n = Number(val);
  return Number.isInteger(n) && n >= 2 ? n : null;
}

const MONTH_NAMES = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

export const OUTGOINGS_MONTHLY_COL_SET = new Set([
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

export function colIdxToLetter_(colIdx) {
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

export function parseNumericOrDefault_(val, fallback = 0) {
  if (typeof val === "number") return Number.isFinite(val) ? val : fallback;
  const s = String(val ?? "").replace(/[£$€,\s]/g, "").trim();
  if (!s || s === "-") return fallback;
  const n = Number(s);
  return Number.isFinite(n) ? n : fallback;
}

export function parseNullableNumeric_(val) {
  if (val === "" || val === null || val === undefined) return null;
  if (typeof val === "number") return Number.isFinite(val) ? val : null;
  const s = String(val).replace(/[£$€,\s%]/g, "").trim();
  if (!s || s === "-") return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

export function parseNullableLikelihood_(val) {
  if (val === "" || val === null || val === undefined) return null;
  if (typeof val === "number") {
    if (!Number.isFinite(val)) return null;
    return val > 1 && val <= 100 ? val / 100 : val;
  }
  const s = String(val).trim();
  if (!s || s === "-") return null;
  const hasPct = s.includes("%");
  const n = Number(s.replace(/[%\s,]/g, ""));
  if (!Number.isFinite(n)) return null;
  if (hasPct || (n > 1 && n <= 100)) return n / 100;
  return n;
}

export function parseDeliveryFraction_(val, fallback = 0) {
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

export function parseHeaderYearMonth_(val) {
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

export function formatExcelSerialOrDateText_(val) {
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

export function applyNormalizedCellWrite_(targetObj, formulaObj, key, tabName, r0, c0, rawInput, { preserveFormulaEscape = false } = {}) {
  const strRaw = rawInput === null || rawInput === undefined ? "" : rawInput;
  const isEscapedText = typeof strRaw === "string" && strRaw.startsWith("'");
  if (!isEscapedText && typeof strRaw === "string" && strRaw.trim().startsWith("=")) {
    const cleanF = strRaw.trim();
    if (DANGEROUS_FORMULA_FN_RE.test(cleanF)) {
      delete formulaObj[key];
      delete formulaObj[`fg:${key}`];
      const safeLit = preserveFormulaEscape ? `'${cleanF}` : cleanF;
      targetObj[key] = safeLit;
      return { value: safeLit, formula: "" };
    }
    formulaObj[key] = cleanF;
    delete formulaObj[`fg:${key}`];
    // Numeric/display value is recomputed immediately by engine; keep blank until recalculated
    delete targetObj[key];
    return { value: "", formula: cleanF };
  }
  delete formulaObj[key];
  delete formulaObj[`fg:${key}`];
  const stored = normalizeCellForStorage("client", tabName, r0, c0, strRaw, "USER_ENTERED", null, null);
  let finalVal =
    stored === null || stored === undefined
      ? ""
      : isEscapedText
        ? stored
        : typeof stored === "string" && stored.startsWith("=")
          ? ""
          : stored;
  if (preserveFormulaEscape && typeof finalVal === "string" && /^[\s'’]*[=+\-@]/.test(finalVal) && isNaN(Number(finalVal.trim()))) {
    finalVal = sanitizeFormulaInput(finalVal);
  }
  if (finalVal === "") {
    delete targetObj[key];
  } else {
    targetObj[key] = finalVal;
  }
  return { value: finalVal, formula: "" };
}

const LIVE_FINANCIAL_GRID_TABS = new Set(["KeyInfo", "Cash", "Performance", "Dashboard", "VAT", "Year0Data"]);
const LIVE_INPUT_GRID_TABS = new Set(["Outgoings", "OutgNotes", "Salaries", "Budget", "NBtoFind"]);
const LIVE_JOB_GRID_TABS = new Set(["Confirmed", "Pipeline"]);

export async function getLiveClientTabGrid_(
  sbCtx,
  tabName,
  { includeNotes = false, valuesOnly = true, forceMode = null, strictNoFallback = false } = {}
) {
  if (!sbCtx || !tabName) return { data: null };
  const useRel = forceMode !== "grid";

  if (useRel && sbCtx.clientId) {
    if (LIVE_FINANCIAL_GRID_TABS.has(tabName) && sbCtx.financialsMode === "relational") {
      try {
        const { loadRelationalFinancialGrids } = await import("./relationalFinancialViewHelper.js");
        const { tabs } = await loadRelationalFinancialGrids(sbCtx, [tabName], {
          includeFormulas: !valuesOnly,
          includeCashAdjustments: tabName === "Cash" && (!valuesOnly || includeNotes),
        });
        const rec = tabs?.[tabName] || null;
        if (rec && Array.isArray(rec.values_grid) && (tabName !== "KeyInfo" || rec.values_grid.length > 0)) {
          return { data: rec };
        }
        if (strictNoFallback) {
          throw new Error(`strictNoFallback: empty relational financial grid for ${tabName}`);
        }
      } catch (err) {
        if (strictNoFallback) throw err;
      }
    }

    if (LIVE_INPUT_GRID_TABS.has(tabName) && sbCtx.inputsMode === "relational") {
      try {
        const bundle = await preloadClientRelationalInputsBundle(sbCtx, {
          includeSalaries: tabName === "Salaries",
          includeOutgoings: tabName === "Outgoings",
          includeOutgNotes: tabName === "OutgNotes",
          includeNbToFind: tabName === "NBtoFind",
          includeBudget: tabName === "Budget",
        });
        const { valuesGrid, notesGrid } = reconstructRelationalTabFromBundle(bundle, tabName);
        if (Array.isArray(valuesGrid) && valuesGrid.length > 0) {
          const formulasGrid = valuesGrid.map((row) =>
            Array.isArray(row)
              ? row.map((cell) =>
                typeof cell === "string" && /^[\s'’]*[=+\-@]/.test(cell) && isNaN(Number(cell.trim()))
                  ? sanitizeFormulaInput(cell)
                  : cell
              )
              : row
          );
          return {
            data: {
              tab_name: tabName,
              row_count: valuesGrid.length,
              col_count: Array.isArray(valuesGrid[0]) ? valuesGrid[0].length : 0,
              values_grid: valuesGrid,
              formulas_grid: formulasGrid,
              notes_grid: notesGrid || {},
            },
          };
        }
        if (strictNoFallback) {
          throw new Error(`strictNoFallback: empty relational inputs grid for ${tabName}`);
        }
      } catch (err) {
        if (strictNoFallback) throw err;
      }
    }

    if (LIVE_JOB_GRID_TABS.has(tabName) && sbCtx.jobsMode === "relational") {
      try {
        const bundle = await preloadClientRelationalJobsBundle(sbCtx, {
          includeConfirmed: tabName === "Confirmed",
          includePipeline: tabName === "Pipeline",
        });
        const rawHdr = bundle?.tabHeaders?.[tabName];
        let hdrArr = [];
        if (rawHdr && typeof rawHdr === "object") {
          for (const [k, v] of Object.entries(rawHdr)) {
            const c = parseInt(k, 10);
            if (Number.isInteger(c) && c >= 0) hdrArr[c] = v;
          }
        }
        const jobsList = bundle?.jobsByTab?.[tabName] || [];
        if (hdrArr.length === 0 && !strictNoFallback) {
          const fallbackRec = await getOrLoadVirtualTabGrid_(sbCtx, "client", tabName, null, {
            valuesOnly: true,
          }).catch(() => null);
          if (Array.isArray(fallbackRec?.values_grid?.[0]) && fallbackRec.values_grid[0].length > 0) {
            hdrArr = [...fallbackRec.values_grid[0]];
          }
        }
        if (hdrArr.length === 0 && (jobsList.length > 0 || strictNoFallback || sbCtx.storageMode === "pure_relational")) {
          const isJobCostingTenant = jobsList.some((j) => Boolean(j?.is_job_costing));
          hdrArr = buildCanonicalJobTabHeaderRow(tabName, { isJobCosting: isJobCostingTenant });
        }
        if (bundle && (jobsList.length > 0 || hdrArr.length > 0)) {
          const baseHdrGrid = hdrArr.length > 0 ? [hdrArr] : [];
          const proj = projectPhase8ModelToTabGrid({
            tabName,
            jobs: jobsList,
            invoicesByJobId: bundle.invoicesByJobId,
            expensesByJobId: bundle.expensesByJobId,
            retainerPeriodsByJobId: bundle.retainerPeriodsByJobId,
            seriesById: bundle.relLookup?.seriesById,
            bridgeLayoutByEntityKey: bundle.bridgeLayoutByTab?.[tabName],
            baseValuesGrid: baseHdrGrid,
            baseFormulasGrid: baseHdrGrid,
          });
          const maxCols = proj.valuesGrid.reduce(
            (m, r) => Math.max(m, Array.isArray(r) ? r.length : 0),
            hdrArr.length
          );
          return {
            data: {
              tab_name: tabName,
              row_count: proj.valuesGrid.length,
              col_count: maxCols,
              values_grid: proj.valuesGrid,
              formulas_grid: proj.formulasGrid,
              notes_grid: proj.notesGrid || {},
            },
          };
        }
        if (strictNoFallback) {
          throw new Error(`strictNoFallback: empty relational jobs grid for ${tabName}`);
        }
      } catch (err) {
        if (strictNoFallback) throw err;
      }
    }
  }

  if (strictNoFallback && useRel) {
    throw new Error(`strictNoFallback: relational mode unavailable for ${tabName}`);
  }

  const rec = await getOrLoadVirtualTabGrid_(sbCtx, "client", tabName, null, {
    valuesOnly,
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

export async function resolveDirectWriteContext_({ spreadsheetId, clientName }) {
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

export async function loadClientYmLookups_(sbCtx, supabase) {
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
  let lookups = buildClientHeaderYmLookups({ rollups });
  if (lookups.Outgoings.colToYm.size === 0 || lookups.Salaries.baseColToYm.size === 0) {
    const tki = await loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null);
    const cal = tki?.fy_start_date ? computeFyCalendar(tki.fy_start_date) : null;
    if (cal?.months?.length) {
      if (lookups.Outgoings.colToYm.size === 0) {
        const outRow0 = {};
        for (let i = 0; i < cal.months.length && i < MONTHLY_36_BAND_COLS.length; i++) {
          outRow0[String(MONTHLY_36_BAND_COLS[i])] = cal.months[i].startSerial;
        }
        rollups._outgoingsRollups = {
          ...(rollups._outgoingsRollups || {}),
          rows: { ...(rollups._outgoingsRollups?.rows || {}), "0": outRow0 },
        };
      }
      if (lookups.Salaries.baseColToYm.size === 0) {
        const salRow0 = {};
        for (let i = 0; i < cal.months.length && i < 36; i++) {
          salRow0[String(11 + i * 7)] = cal.months[i].startSerial;
        }
        rollups._salariesRollups = {
          ...(rollups._salariesRollups || {}),
          rows: { ...(rollups._salariesRollups?.rows || {}), "0": salRow0 },
        };
      }
      lookups = buildClientHeaderYmLookups({ rollups });
    }
  }
  if (lookups.Outgoings.colToYm.size > 0 || lookups.Salaries.baseColToYm.size > 0) {
    _ymLookupsCache.set(cacheKey, {
      expiresAt: Date.now() + YM_LOOKUPS_CACHE_TTL_MS,
      lookups,
    });
  }
  return lookups;
}

export function resolveMonthlyColIdx_(keyOrLetter, ymToColMap) {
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

/**
 * Resolves a monthly col-index map semantic-first (`monthly_ym_*` preferred over legacy positional map).
 */
export function resolveSemanticMonthlyColMap_(record, semanticField, legacyField, ymToColMap) {
  const leg = record?.[legacyField] && typeof record[legacyField] === "object" ? { ...record[legacyField] } : {};
  const semRaw = record?.[semanticField];
  if (!semRaw || typeof semRaw !== "object" || Object.keys(semRaw).length === 0) return leg;
  const converted = convertYmMapToColMap(semRaw, ymToColMap);
  return { ...leg, ...converted };
}

/**
 * Resolves a Salaries monthly col-index map semantic-first (`monthly_ym_*` preferred over legacy positional map).
 */
export function resolveSemanticSalariesColMap_(record, semanticField, legacyField, salariesLookup) {
  const leg = record?.[legacyField] && typeof record[legacyField] === "object" ? { ...record[legacyField] } : {};
  const semRaw = record?.[semanticField];
  if (!semRaw || typeof semRaw !== "object" || Object.keys(semRaw).length === 0) return leg;
  const converted = convertSalariesSemanticMapToColMap(semRaw, salariesLookup);
  return { ...leg, ...converted };
}

const HYDRATE_EMP_FIELD_TO_COL = new Map([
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
const HYDRATE_OUTG_FIELD_TO_COL = new Map([
  ["name", 0],
  ["vat_applicable", 1],
  ["invoice_timing", 2],
  ["payment_timing", 3],
  ["delivery_pct", 4],
  ["extra_col_5", 5],
]);
const HYDRATE_BUD_FIELD_TO_COL = new Map([
  ["name", 0],
  ["equiv_or_pct", 1],
  ["start_date", 2],
  ["end_date", 3],
  ["delivery_pct", 4],
]);
const HYDRATE_NBTF_KEY_TO_ROW = new Map([
  ["manual_revenue_targets", 2],
  ["manual_direct_costs", 4],
  ["use_targets", 8],
  ["total_income_targets", 9],
  ["use_budget_for_targets_or_budget_targets", 11],
  ["dc_calc_row", 19],
  ["direct_costs_pct", 20],
  ["use_nb_flags", 24],
]);

export function hydrateEntityFormulasAndNotes_(record, { entityType, ymLookup = null } = {}) {
  const customFormulas =
    record?.custom_formulas && typeof record.custom_formulas === "object" ? { ...record.custom_formulas } : {};
  const cellNotes =
    record?.cell_notes && typeof record.cell_notes === "object" ? { ...record.cell_notes } : {};

  const fieldFormulas = record?.field_formulas && typeof record.field_formulas === "object" ? record.field_formulas : {};
  const fieldNotes = record?.field_notes && typeof record.field_notes === "object" ? record.field_notes : {};

  if (entityType === "nb_to_find") {
    const mapNbSemKey = (semKey) => {
      if (!semKey || PROTOTYPE_KEYS.has(semKey)) return null;
      const colon = semKey.indexOf(":");
      if (colon <= 0) return null;
      const r0 = HYDRATE_NBTF_KEY_TO_ROW.get(semKey.slice(0, colon));
      const ym = semKey.slice(colon + 1);
      if (r0 === undefined) return null;
      const colIdx = ym === "setting" ? 0 : ymLookup?.ymToCol instanceof Map ? ymLookup.ymToCol.get(ym) : null;
      return Number.isInteger(colIdx) ? `${r0}:${colIdx}` : null;
    };
    for (const [semKey, fVal] of Object.entries(fieldFormulas)) {
      const k = mapNbSemKey(semKey);
      if (k && typeof fVal === "string" && fVal.trim().startsWith("=") && !Object.prototype.hasOwnProperty.call(customFormulas, k)) {
        customFormulas[k] = fVal;
      }
    }
    for (const [semKey, nVal] of Object.entries(fieldNotes)) {
      const k = mapNbSemKey(semKey);
      if (k && nVal && !Object.prototype.hasOwnProperty.call(cellNotes, k)) {
        cellNotes[k] = String(nVal);
      }
    }
    return { customFormulas, cellNotes };
  }

  const fieldToCol =
    entityType === "employee"
      ? HYDRATE_EMP_FIELD_TO_COL
      : entityType === "budget_item"
        ? HYDRATE_BUD_FIELD_TO_COL
        : HYDRATE_OUTG_FIELD_TO_COL;

  const mapSemKey = (semKey) => {
    if (!semKey || PROTOTYPE_KEYS.has(semKey)) return null;
    if (fieldToCol.has(semKey)) return fieldToCol.get(semKey);
    if (semKey.startsWith("ym:")) {
      const rest = semKey.slice(3);
      if (entityType === "employee") {
        if (ymLookup?.keyToCol instanceof Map && ymLookup.keyToCol.has(rest)) {
          return ymLookup.keyToCol.get(rest);
        }
      } else if (ymLookup?.ymToCol instanceof Map && ymLookup.ymToCol.has(rest)) {
        return ymLookup.ymToCol.get(rest);
      }
    }
    return null;
  };

  for (const [semKey, fVal] of Object.entries(fieldFormulas)) {
    const colIdx = mapSemKey(semKey);
    if (Number.isInteger(colIdx) && typeof fVal === "string" && fVal.trim().startsWith("=") && !Object.prototype.hasOwnProperty.call(customFormulas, String(colIdx))) {
      customFormulas[String(colIdx)] = fVal;
    }
  }
  for (const [semKey, nVal] of Object.entries(fieldNotes)) {
    const colIdx = mapSemKey(semKey);
    if (Number.isInteger(colIdx) && nVal && !Object.prototype.hasOwnProperty.call(cellNotes, String(colIdx))) {
      cellNotes[String(colIdx)] = String(nVal);
    }
  }
  return { customFormulas, cellNotes };
}

const YM_KEY_RE = /^\d{4}-\d{2}$/;
const SALARIES_FORECAST_SUBCOL_KEYS = [
  "salary",
  "ee_nic",
  "er_nic",
  "student_loan",
  "ee_pension",
  "er_pension",
  "paye",
];

function readForecastOverrideMonths_(rawScalars) {
  const out = {};
  const src = rawScalars && typeof rawScalars === "object" ? rawScalars._forecastOverrideMonths : null;
  if (!src || typeof src !== "object" || Array.isArray(src)) return out;
  for (const [k, v] of Object.entries(src)) {
    if (PROTOTYPE_KEYS.has(k) || !YM_KEY_RE.test(k)) continue;
    if (v && typeof v === "object" && !Array.isArray(v)) {
      out[k] = { ...v };
    }
  }
  return out;
}

function writeForecastOverrideMonths_(rawScalars, mapObj) {
  if (!rawScalars || typeof rawScalars !== "object") return;
  const clean = {};
  for (const [k, v] of Object.entries(mapObj || {})) {
    if (PROTOTYPE_KEYS.has(k) || !YM_KEY_RE.test(k)) continue;
    if (v && typeof v === "object" && !Array.isArray(v)) {
      clean[k] = v;
    }
  }
  if (Object.keys(clean).length > 0) {
    rawScalars._forecastOverrideMonths = clean;
  } else {
    delete rawScalars._forecastOverrideMonths;
  }
}

function roundTwoDec_(val) {
  const r = Math.round((Number(val) || 0) * 100) / 100;
  return r === 0 ? 0 : r;
}

function buildAutoCalculatedSalaryAmounts_(salaryNum, { hasStudentLoan, hasPension }, payrollTaxTables, ukTaxYearCode) {
  const res = computePayrollTaxesForMonthlySalary(
    salaryNum,
    { hasStudentLoan, hasPension },
    payrollTaxTables,
    ukTaxYearCode
  );
  return [
    roundTwoDec_(res.salary),
    roundTwoDec_(res.ee_nic),
    roundTwoDec_(res.er_nic),
    roundTwoDec_(res.student_loan),
    roundTwoDec_(res.ee_pension),
    roundTwoDec_(res.er_pension),
    roundTwoDec_(res.paye),
  ];
}

function cloneSalariesLookupWithMonth_(salLookup, startColIdx, ym) {
  const colToKey = new Map(salLookup?.colToKey instanceof Map ? salLookup.colToKey : []);
  const keyToCol = new Map(salLookup?.keyToCol instanceof Map ? salLookup.keyToCol : []);
  const baseColToYm = new Map(salLookup?.baseColToYm instanceof Map ? salLookup.baseColToYm : []);
  const baseYmToCol = new Map(salLookup?.baseYmToCol instanceof Map ? salLookup.baseYmToCol : []);
  if (Number.isInteger(startColIdx) && startColIdx >= 11 && ym && YM_KEY_RE.test(ym)) {
    if (!baseColToYm.has(startColIdx)) baseColToYm.set(startColIdx, ym);
    if (!baseYmToCol.has(ym)) baseYmToCol.set(ym, startColIdx);
    for (let sub = 0; sub < SALARIES_FORECAST_SUBCOL_KEYS.length; sub++) {
      const semKey = `${ym}:${SALARIES_FORECAST_SUBCOL_KEYS[sub]}`;
      if (!colToKey.has(startColIdx + sub)) colToKey.set(startColIdx + sub, semKey);
      if (!keyToCol.has(semKey)) keyToCol.set(semKey, startColIdx + sub);
    }
  }
  return { colToKey, keyToCol, baseColToYm, baseYmToCol };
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
  const resolvedExistingRow = anchor.rowNum ?? existing?.sheet_row_num;
  const rawRowNum = existing?.id ? resolvedExistingRow : (resolvedExistingRow ?? sheetRow);
  let rowNum = rawRowNum !== null && rawRowNum !== undefined && rawRowNum !== "" ? parseInt(rawRowNum, 10) : NaN;
  if (Number.isNaN(rowNum) && !employeeUuid && !existing) {
    const allocated = await allocateSheetRowsAtomic(sbCtx, "salaries", 1, 4, 53);
    rowNum = allocated[0];
  }
  if (!Number.isNaN(rowNum) && (rowNum < 4 || rowNum > 53)) {
    throw new Error("sheetRow must be between 4 and 53.");
  }
  if (!existing && Number.isNaN(rowNum)) {
    throw new Error("sheetRow must be between 4 and 53.");
  }
  const effectiveSheetRow = !Number.isNaN(rowNum) ? rowNum : null;
  if (!existing && effectiveSheetRow !== null) {
    const { data, error: fetchErr } = await supabase
      .from("pulse_employees")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("sheet_row_num", effectiveSheetRow)
      .maybeSingle();
    if (fetchErr) throw new Error(`Failed loading employee row ${effectiveSheetRow}: ${fetchErr.message}`);
    existing = data;
  }

  const ymLookups = await loadClientYmLookups_(sbCtx, supabase);
  let salLookup = ymLookups.Salaries;
  const rawScalars = existing?.raw_scalars && typeof existing.raw_scalars === "object" ? { ...existing.raw_scalars } : {};
  const { customFormulas, cellNotes } = hydrateEntityFormulasAndNotes_(existing, {
    entityType: "employee",
    ymLookup: salLookup,
  });
  const r0 = effectiveSheetRow !== null && effectiveSheetRow >= 4 ? effectiveSheetRow - 1 : 3;

  const colInputs = [
    formatTextForSheetUserEntered(sanitizeFormulaInput(employeeData.name || "")),
    formatTextForSheetUserEntered(sanitizeFormulaInput(employeeData.role || "")),
    sanitizeFormulaInput(employeeData.fteSalary ?? ""),
    sanitizeFormulaInput(employeeData.fte ?? ""),
    sanitizeFormulaInput(employeeData.startDate ?? ""),
    sanitizeFormulaInput(employeeData.endDate ?? ""),
    sanitizeFormulaInput(employeeData.deliveryPct ?? ""),
    sanitizeFormulaInput(employeeData.studentLoan ?? ""),
    sanitizeFormulaInput(employeeData.pension ?? ""),
  ];
  for (let c = 0; c <= 8; c++) {
    applyNormalizedCellWrite_(rawScalars, customFormulas, String(c), "Salaries", r0, c, colInputs[c], { preserveFormulaEscape: true });
    if (c === 0 || c === 1) {
      delete customFormulas[String(c)];
      delete customFormulas[`fg:${c}`];
    }
  }

  let notesChanged = false;
  if (employeeData.notes && typeof employeeData.notes === "object" && employeeData.notes.name !== undefined) {
    const nameNote = String(employeeData.notes.name ?? "");
    if (nameNote) cellNotes["0"] = nameNote;
    else delete cellNotes["0"];
    for (let c = 1; c <= 8; c++) delete cellNotes[String(c)];
    notesChanged = true;
  }

  const normalizedName = stripSheetTextEscape(String(rawScalars["0"] ?? employeeData.name ?? "")).trim();
  const normalizedRole = stripSheetTextEscape(String(rawScalars["1"] ?? employeeData.role ?? "")).trim();
  const nextStudentLoanPlan = String(rawScalars["7"] ?? employeeData.studentLoan ?? "").trim();
  const nextPensionPct = String(rawScalars["8"] ?? employeeData.pension ?? "").trim();

  let monthlyOverrides = existing?.monthly_overrides ? { ...existing.monthly_overrides } : {};
  let monthlyYmOverrides = existing?.monthly_ym_overrides
    ? { ...existing.monthly_ym_overrides }
    : convertSalariesColMapToSemanticMap(monthlyOverrides, salLookup);

  const fcOvMap = readForecastOverrideMonths_(rawScalars);
  if (existing && Object.keys(fcOvMap).length > 0) {
    monthlyOverrides = resolveSemanticSalariesColMap_(existing, "monthly_ym_overrides", "monthly_overrides", salLookup);
    const tki = await loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null);
    const fyCalendar = computeFyCalendar(tki?.fy_start_date);
    const hasStudentLoan = nextStudentLoanPlan.toLowerCase() === "yes";
    const hasPension = nextPensionPct.toLowerCase() !== "no";

    for (const [ym, meta] of Object.entries(fcOvMap)) {
      const mInfo = fyCalendar?.monthByYm?.get(ym) || null;
      const startColIdx = salLookup.baseYmToCol.get(ym) ?? (Number.isInteger(mInfo?.index) ? 11 + mInfo.index * 7 : undefined);
      if (!Number.isInteger(startColIdx) || startColIdx < 11) continue;
      salLookup = cloneSalariesLookupWithMonth_(salLookup, startColIdx, ym);

      const hasAnyExistingCell = SALARIES_FORECAST_SUBCOL_KEYS.some((_, k) => {
        const colKey = String(startColIdx + k);
        const v = monthlyOverrides[colKey];
        const f = customFormulas[colKey];
        return (v !== undefined && v !== null && String(v).trim() !== "") || (typeof f === "string" && f.trim().startsWith("="));
      });
      if (!hasAnyExistingCell) {
        delete fcOvMap[ym];
        continue;
      }

      const salNum = Number.isFinite(Number(meta?.salary))
        ? Number(meta.salary)
        : parseNullableNumeric_(monthlyOverrides[String(startColIdx)]);
      if (salNum === null || !Number.isFinite(salNum) || salNum < 0) continue;

      const amounts7 = buildAutoCalculatedSalaryAmounts_(
        salNum,
        { hasStudentLoan, hasPension },
        tki?.payroll_tax_tables || {},
        mInfo?.ukTaxYearCode || ""
      );
      for (let k = 0; k < 7; k++) {
        const colIdx = startColIdx + k;
        applyNormalizedCellWrite_(monthlyOverrides, customFormulas, String(colIdx), "Salaries", r0, colIdx, amounts7[k], {
          preserveFormulaEscape: true,
        });
      }
    }
    writeForecastOverrideMonths_(rawScalars, fcOvMap);
    monthlyYmOverrides = convertSalariesColMapToSemanticMap(monthlyOverrides, salLookup);
  }

  const split = splitEntityFormulasAndNotes({
    entityType: "employee",
    record: {
      custom_formulas: customFormulas,
      cell_notes: cellNotes,
      field_formulas: existing?.field_formulas,
      field_notes: existing?.field_notes,
    },
    tabName: "Salaries",
    colToYm: salLookup.colToKey,
  });

  const payload = {
    client_id: sbCtx.clientId,
    client_name: sbCtx.clientName,
    sort_order: existing?.sort_order ?? (effectiveSheetRow !== null ? effectiveSheetRow - 4 : 0),
    sheet_row_num: effectiveSheetRow,
    employee_name: normalizedName,
    role_title: normalizedRole,
    fte_salary: parseNumericOrDefault_(rawScalars["2"] ?? employeeData.fteSalary, 0),
    fte: parseNumericOrDefault_(rawScalars["3"] ?? employeeData.fte, 1),
    start_date: formatExcelSerialOrDateText_(rawScalars["4"] ?? employeeData.startDate),
    end_date: formatExcelSerialOrDateText_(rawScalars["5"] ?? employeeData.endDate),
    delivery_pct: parseDeliveryFraction_(rawScalars["6"] ?? employeeData.deliveryPct, 0),
    student_loan_plan: nextStudentLoanPlan,
    pension_pct: nextPensionPct,
    monthly_overrides: monthlyOverrides,
    monthly_forecasts: existing?.monthly_forecasts || {},
    monthly_effective: existing?.monthly_effective || {},
    monthly_ym_overrides: monthlyYmOverrides,
    monthly_ym_forecasts: existing?.monthly_ym_forecasts || convertSalariesColMapToSemanticMap(existing?.monthly_forecasts || {}, salLookup),
    monthly_ym_effective: existing?.monthly_ym_effective || convertSalariesColMapToSemanticMap(existing?.monthly_effective || {}, salLookup),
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
    ...(notesChanged && !String(employeeData.notes?.name ?? "") ? { allowClearAllNotesTabs: ["Salaries"] } : {}),
  });

  return { handled: true, success: true, sheetRow: effectiveSheetRow, employeeUuid: savedUuid, message: "Employee updated successfully." };
}

export async function saveSalaryForecastOverrideDirect({
  masterSheetId,
  clientSheetId,
  clientName,
  sheetRow,
  employeeUuid = null,
  monthKeys = [],
  salaryAmount = null,
  clear = false,
  sessionUserEmail = "",
}) {
  if (!clientSheetId && !masterSheetId) return { handled: false };
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId || masterSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "inputs")) return { handled: false };

  const dedupedMonthKeys = [];
  const seenMonthKeys = new Set();
  for (const rawKey of Array.isArray(monthKeys) ? monthKeys : []) {
    const k = String(rawKey || "").trim();
    if (!YM_KEY_RE.test(k)) {
      const err = new Error("Invalid month key format. Expected YYYY-MM.");
      err.statusCode = 400;
      throw err;
    }
    if (!seenMonthKeys.has(k)) {
      seenMonthKeys.add(k);
      dedupedMonthKeys.push(k);
    }
  }
  if (dedupedMonthKeys.length === 0 || dedupedMonthKeys.length > 36) {
    const err = new Error("Between 1 and 36 valid month keys are required.");
    err.statusCode = 400;
    throw err;
  }

  let roundedSalary = null;
  if (!clear) {
    if (salaryAmount === null || salaryAmount === undefined || String(salaryAmount).trim() === "") {
      const err = new Error("Monthly salary amount is required.");
      err.statusCode = 400;
      throw err;
    }
    if (typeof salaryAmount === "string" && salaryAmount.trim().startsWith("=")) {
      const err = new Error("Please enter a numeric salary amount.");
      err.statusCode = 400;
      throw err;
    }
    let parsedSalary = NaN;
    if (typeof salaryAmount === "number") {
      parsedSalary = salaryAmount;
    } else {
      const cleaned = String(salaryAmount).replace(/[£$€,\s]/g, "").trim();
      if (/^-?\d+(?:\.\d+)?$/.test(cleaned)) {
        parsedSalary = Number(cleaned);
      }
    }
    if (!Number.isFinite(parsedSalary) || parsedSalary < 0 || parsedSalary > 10_000_000) {
      const err = new Error("Monthly salary must be a valid non-negative number up to 10,000,000.");
      err.statusCode = 400;
      throw err;
    }
    roundedSalary = roundTwoDec_(parsedSalary);
  }

  const anchor = await resolveAuthoritativeInputAnchor({
    spreadsheetId: clientSheetId || masterSheetId,
    clientName: sbCtx.clientName,
    entityType: "employee",
    entityUuid: employeeUuid,
    fallbackRowNum: sheetRow,
  });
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
  const resolvedExistingRow = anchor.rowNum ?? existing?.sheet_row_num;
  const rawRowNum = existing?.id ? resolvedExistingRow : (resolvedExistingRow ?? sheetRow);
  const rowNum = rawRowNum !== null && rawRowNum !== undefined && rawRowNum !== "" ? parseInt(rawRowNum, 10) : NaN;
  if ((!existing?.id && (Number.isNaN(rowNum) || rowNum < 4 || rowNum > 53)) || (!Number.isNaN(rowNum) && (rowNum < 4 || rowNum > 53))) {
    const err = new Error("Employee row reference must be between 4 and 53.");
    err.statusCode = 400;
    throw err;
  }
  if (!existing && !Number.isNaN(rowNum)) {
    const { data, error: fetchErr } = await supabase
      .from("pulse_employees")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("sheet_row_num", rowNum)
      .maybeSingle();
    if (fetchErr) throw new Error(`Failed loading employee row ${rowNum}: ${fetchErr.message}`);
    existing = data;
  }
  if (!existing?.id) {
    const err = new Error("Employee not found.");
    err.statusCode = 404;
    throw err;
  }

  const [ymLookups, tki] = await Promise.all([
    loadClientYmLookups_(sbCtx, supabase),
    loadTenantKeyInfo(sbCtx.clientId, { supabase }),
  ]);
  const fyCalendar = computeFyCalendar(tki?.fy_start_date);
  let salLookup = ymLookups.Salaries;

  const monthlyOverrides = resolveSemanticSalariesColMap_(existing, "monthly_ym_overrides", "monthly_overrides", salLookup);
  const { customFormulas, cellNotes } = hydrateEntityFormulasAndNotes_(existing, {
    entityType: "employee",
    ymLookup: salLookup,
  });
  const rawScalars = existing?.raw_scalars && typeof existing.raw_scalars === "object" ? { ...existing.raw_scalars } : {};
  const forecastMap = readForecastOverrideMonths_(rawScalars);
  const r0 = !Number.isNaN(rowNum) && rowNum >= 4 ? rowNum - 1 : 3;

  const hasStudentLoan = String(existing.student_loan_plan ?? "").trim().toLowerCase() === "yes";
  const hasPension = String(existing.pension_pct ?? "").trim().toLowerCase() !== "no";
  const fteSalaryVal = parseNumericOrDefault_(existing.fte_salary ?? rawScalars["2"], 0);
  const fteVal = parseNumericOrDefault_(existing.fte ?? rawScalars["3"], 1);
  const isSingleMonth = dedupedMonthKeys.length === 1;
  const nowIso = new Date().toISOString();

  const updatedMonths = [];
  const skippedActualMonths = [];
  const skippedInactiveMonths = [];
  const skippedOutOfRangeMonths = [];

  for (const ym of dedupedMonthKeys) {
    const mInfo = fyCalendar?.monthByYm?.get(ym) || null;
    const startColIdx = salLookup.baseYmToCol.get(ym) ?? (Number.isInteger(mInfo?.index) ? 11 + mInfo.index * 7 : undefined);
    if (!Number.isInteger(startColIdx) || startColIdx < 11 || startColIdx + 6 > 263 || !mInfo) {
      if (isSingleMonth) {
        const err = new Error(`Month ${ym} is outside the forecast window.`);
        err.statusCode = 400;
        throw err;
      }
      skippedOutOfRangeMonths.push(ym);
      continue;
    }

    salLookup = cloneSalariesLookupWithMonth_(salLookup, startColIdx, ym);

    const hasExistingOv = SALARIES_FORECAST_SUBCOL_KEYS.some((_, k) => {
      const colKey = String(startColIdx + k);
      const v = monthlyOverrides[colKey];
      const f = customFormulas[colKey];
      return (v !== undefined && v !== null && String(v).trim() !== "") || (typeof f === "string" && f.trim().startsWith("="));
    });
    const isExistingFcOv = Object.prototype.hasOwnProperty.call(forecastMap, ym);

    if (hasExistingOv && !isExistingFcOv) {
      if (isSingleMonth) {
        const err = new Error("Cannot change salary forecast for a month that already has actuals.");
        err.statusCode = 400;
        throw err;
      }
      skippedActualMonths.push(ym);
      continue;
    }

    const activeInMonth = isEmployeeActiveInMonth(existing, mInfo);
    const hasForecastAmt = Number(existing.monthly_ym_forecasts?.[`${ym}:salary`] || 0) > 0 || fteSalaryVal * fteVal > 0;
    if (!clear && !(activeInMonth && hasForecastAmt) && !isExistingFcOv) {
      if (isSingleMonth) {
        const err = new Error("Employee is not active in this month.");
        err.statusCode = 400;
        throw err;
      }
      skippedInactiveMonths.push(ym);
      continue;
    }

    if (clear) {
      if (!isExistingFcOv) {
        continue;
      }
      for (let k = 0; k < 7; k++) {
        const colIdx = startColIdx + k;
        applyNormalizedCellWrite_(monthlyOverrides, customFormulas, String(colIdx), "Salaries", r0, colIdx, "", {
          preserveFormulaEscape: true,
        });
      }
      delete forecastMap[ym];
      updatedMonths.push(ym);
    } else {
      const amounts7 = buildAutoCalculatedSalaryAmounts_(
        roundedSalary,
        { hasStudentLoan, hasPension },
        tki?.payroll_tax_tables || {},
        mInfo.ukTaxYearCode
      );
      for (let k = 0; k < 7; k++) {
        const colIdx = startColIdx + k;
        applyNormalizedCellWrite_(monthlyOverrides, customFormulas, String(colIdx), "Salaries", r0, colIdx, amounts7[k], {
          preserveFormulaEscape: true,
        });
      }
      forecastMap[ym] = {
        salary: roundedSalary,
        updatedAt: nowIso,
        updatedBy: String(sessionUserEmail || "").trim(),
      };
      updatedMonths.push(ym);
    }
  }

  if (updatedMonths.length === 0) {
    if (clear) {
      return {
        handled: true,
        success: true,
        employeeUuid: existing.id,
        sheetRow: !Number.isNaN(rowNum) ? rowNum : null,
        updatedMonths: [],
        skippedActualMonths,
        skippedInactiveMonths,
        skippedOutOfRangeMonths,
        cleared: true,
        message: "No edited forecast months to reset.",
      };
    }
    const reason =
      skippedActualMonths.length > 0 && skippedInactiveMonths.length === 0
        ? "All selected months already have actuals."
        : skippedInactiveMonths.length > 0 && skippedActualMonths.length === 0
          ? "Employee is not active in any of the selected months."
          : "No eligible forecast months were found to update.";
    const err = new Error(reason);
    err.statusCode = 400;
    throw err;
  }

  writeForecastOverrideMonths_(rawScalars, forecastMap);
  const split = splitEntityFormulasAndNotes({
    entityType: "employee",
    record: {
      custom_formulas: customFormulas,
      cell_notes: cellNotes,
      field_formulas: existing?.field_formulas,
      field_notes: existing?.field_notes,
    },
    tabName: "Salaries",
    colToYm: salLookup.colToKey,
  });

  const { error } = await supabase
    .from("pulse_employees")
    .update({
      monthly_overrides: monthlyOverrides,
      monthly_ym_overrides: convertSalariesColMapToSemanticMap(monthlyOverrides, salLookup),
      raw_scalars: rawScalars,
      custom_formulas: customFormulas,
      cell_notes: cellNotes,
      field_formulas: split.fieldFormulas,
      field_notes: split.fieldNotes,
    })
    .eq("id", existing.id)
    .eq("client_id", sbCtx.clientId);
  if (error) throw new Error(`Failed updating salary forecast override: ${error.message}`);

  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Salaries"]);
  return {
    handled: true,
    success: true,
    employeeUuid: existing.id,
    sheetRow: !Number.isNaN(rowNum) ? rowNum : null,
    updatedMonths,
    skippedActualMonths,
    skippedInactiveMonths,
    skippedOutOfRangeMonths,
    cleared: Boolean(clear),
    message: clear
      ? `Reset salary forecast for ${updatedMonths.length} month${updatedMonths.length === 1 ? "" : "s"}.`
      : `Updated salary forecast for ${updatedMonths.length} month${updatedMonths.length === 1 ? "" : "s"}.`,
  };
}

export async function saveSalaryAmountOverrideDirect({
  masterSheetId,
  clientSheetId,
  clientName,
  sheetRow,
  employeeUuid = null,
  employeeName = "",
  colLetterStart,
  monthKey = null,
  amounts,
  confirmFormulaOverride = false,
  isSysAdmin = false,
}) {
  if (!clientSheetId && !masterSheetId) return { handled: false };
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId || masterSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "inputs")) return { handled: false };

  const anchor = await resolveAuthoritativeInputAnchor({
    spreadsheetId: clientSheetId || masterSheetId,
    clientName: sbCtx.clientName,
    entityType: "employee",
    entityUuid: employeeUuid,
    fallbackRowNum: sheetRow,
  });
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
  const resolvedExistingRow = anchor.rowNum ?? existing?.sheet_row_num;
  const rawRowNum = existing?.id ? resolvedExistingRow : (resolvedExistingRow ?? sheetRow);
  const rowNum = rawRowNum !== null && rawRowNum !== undefined && rawRowNum !== "" ? parseInt(rawRowNum, 10) : NaN;
  if (!existing?.id && !Number.isNaN(rowNum) && (rowNum < 4 || rowNum > 53)) {
    throw new Error("sheetRow must be between 4 and 53.");
  }
  if (!existing?.id && Number.isNaN(rowNum) && !employeeName) {
    throw new Error("sheetRow must be between 4 and 53.");
  }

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

  if (!existing && !Number.isNaN(rowNum)) {
    const { data, error: fetchErr } = await supabase
      .from("pulse_employees")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("sheet_row_num", rowNum)
      .maybeSingle();
    if (fetchErr) throw new Error(`Failed loading employee row ${rowNum}: ${fetchErr.message}`);
    existing = data;
  }
  if (!existing && employeeName) {
    const cleanEmpName = String(employeeName || "").trim().toLowerCase();
    const { data: allEmps, error: allErr } = await supabase
      .from("pulse_employees")
      .select("*")
      .eq("client_id", sbCtx.clientId);
    if (allErr) throw new Error(`Failed searching employee by name: ${allErr.message}`);
    const matches = (allEmps || []).filter(
      (e) => String(e.employee_name || "").trim().toLowerCase() === cleanEmpName
    );
    if (matches.length === 1) existing = matches[0];
  }
  if (!existing && !Number.isNaN(rowNum) && rowNum >= 4 && rowNum <= 53) {
    const cleanName = stripSheetTextEscape(sanitizeFormulaInput(String(employeeName || "").trim()));
    const { data: inserted, error: insErr } = await supabase
      .from("pulse_employees")
      .insert({
        client_id: sbCtx.clientId,
        client_name: sbCtx.clientName,
        sort_order: rowNum - 4,
        sheet_row_num: rowNum,
        employee_name: cleanName,
        raw_scalars: cleanName ? { "0": cleanName } : {},
      })
      .select("*")
      .single();
    if (insErr) throw new Error(`Failed inserting missing employee row ${rowNum}: ${insErr.message}`);
    existing = inserted;
  }
  if (!existing?.id) return { handled: false };

  const monthlyOverrides = resolveSemanticSalariesColMap_(existing, "monthly_ym_overrides", "monthly_overrides", ymLookups.Salaries);
  const { customFormulas, cellNotes } = hydrateEntityFormulasAndNotes_(existing, {
    entityType: "employee",
    ymLookup: ymLookups.Salaries,
  });
  const r0 = !Number.isNaN(rowNum) && rowNum >= 4 ? rowNum - 1 : 3;
  const resolvedYm = cleanMonthKey || ymLookups.Salaries.baseColToYm.get(startColIdx) || null;

  const candidateEdits = [];
  for (let i = 0; i < amounts.length; i++) {
    const colIdx = startColIdx + i;
    const rawV = sanitizeFormulaInput(amounts[i] === null || amounts[i] === undefined ? "" : amounts[i]);
    candidateEdits.push({
      rowNum: r0 + 1,
      colIdx0: colIdx,
      colLetter: colIdxToLetter_(colIdx),
      fieldName: `${existing.employee_name || employeeName || `Salary row ${r0 + 1}`} (${resolvedYm || colIdxToLetter_(colIdx)})`,
      existingFormula: customFormulas[String(colIdx)] || "",
      incomingVal: rawV,
      existingVal: monthlyOverrides[String(colIdx)] ?? "",
    });
  }
  const { conflicts: formulaConflicts, overridesToRecord, warningResponse } =
    detectNonJobExternalFormulaConflicts_({
      tabName: "Salaries",
      edits: candidateEdits,
      isSysAdmin,
    });
  if (formulaConflicts.length > 0 && !confirmFormulaOverride) {
    return warningResponse;
  }

  for (let i = 0; i < amounts.length; i++) {
    const colIdx = startColIdx + i;
    const rawV = sanitizeFormulaInput(amounts[i] === null || amounts[i] === undefined ? "" : amounts[i]);
    applyNormalizedCellWrite_(monthlyOverrides, customFormulas, String(colIdx), "Salaries", r0, colIdx, rawV, { preserveFormulaEscape: true });
  }
  const existingFcMap = readForecastOverrideMonths_(existing.raw_scalars);
  let rawScalarsUpdate = null;
  if (resolvedYm && Object.prototype.hasOwnProperty.call(existingFcMap, resolvedYm)) {
    const nextRawScalars = existing?.raw_scalars && typeof existing.raw_scalars === "object" ? { ...existing.raw_scalars } : {};
    delete existingFcMap[resolvedYm];
    writeForecastOverrideMonths_(nextRawScalars, existingFcMap);
    rawScalarsUpdate = nextRawScalars;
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

  const { error } = await supabase
    .from("pulse_employees")
    .update({
      monthly_overrides: monthlyOverrides,
      monthly_ym_overrides: convertSalariesColMapToSemanticMap(monthlyOverrides, ymLookups.Salaries),
      ...(rawScalarsUpdate ? { raw_scalars: rawScalarsUpdate } : {}),
      custom_formulas: customFormulas,
      cell_notes: cellNotes,
      field_formulas: split.fieldFormulas,
      field_notes: split.fieldNotes,
    })
    .eq("id", existing.id);
  if (error) throw new Error(`Failed updating salary override: ${error.message}`);

  if (formulaConflicts.length > 0 && confirmFormulaOverride) {
    await recordNonJobFormulaOverrides_(supabase, sbCtx.clientId, "Salaries", overridesToRecord);
  }

  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Salaries"]);
  return {
    handled: true,
    success: true,
    employeeUuid: existing.id,
    monthKey: resolvedYm,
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
  confirmFormulaOverride = false,
  isSysAdmin = false,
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
  const monthlyMap = resolveSemanticMonthlyColMap_(existing, "monthly_ym_amounts", "monthly_amounts", ymLookups.Outgoings.ymToCol);
  const { customFormulas, cellNotes } = hydrateEntityFormulasAndNotes_(existing, {
    entityType: "outgoing_item",
    ymLookup: ymLookups.Outgoings,
  });
  const r0 = rowNum - 1;

  const divEdits = [];
  if (deliveryPct !== undefined && deliveryPct !== null) {
    divEdits.push({
      rowNum,
      colIdx0: 4,
      colLetter: "E",
      fieldName: "Dividends delivery %",
      existingFormula: customFormulas["4"] || "",
      incomingVal: sanitizeFormulaInput(deliveryPct),
      existingVal: rawScalars["4"] ?? existing?.delivery_pct ?? "",
    });
  }
  if (description !== undefined && description !== null) {
    divEdits.push({
      rowNum,
      colIdx0: 0,
      colLetter: "A",
      fieldName: "Dividends description",
      existingFormula: customFormulas["0"] || "",
      incomingVal: sanitizeFormulaInput(description),
      existingVal: rawScalars["0"] ?? existing?.name ?? "",
    });
  }
  if (monthlyAmounts && typeof monthlyAmounts === "object") {
    for (const [colOrYm, val] of Object.entries(monthlyAmounts)) {
      if (val === undefined) continue;
      const colIdx = resolveMonthlyColIdx_(colOrYm, ymLookups.Outgoings.ymToCol);
      if (Number.isNaN(colIdx) || !OUTGOINGS_MONTHLY_COL_SET.has(colIdx)) continue;
      divEdits.push({
        rowNum,
        colIdx0: colIdx,
        colLetter: colIdxToLetter_(colIdx),
        fieldName: `Dividends (${ymLookups.Outgoings.colToYm.get(colIdx) || colIdxToLetter_(colIdx)})`,
        existingFormula: customFormulas[String(colIdx)] || "",
        incomingVal: sanitizeFormulaInput(val),
        existingVal: monthlyMap[String(colIdx)] ?? "",
      });
    }
  }
  const { conflicts: formulaConflicts, overridesToRecord, warningResponse } =
    detectNonJobExternalFormulaConflicts_({
      tabName: "Outgoings",
      edits: divEdits,
      isSysAdmin,
    });
  if (formulaConflicts.length > 0 && !confirmFormulaOverride) {
    return warningResponse;
  }

  if (!existing?.id) {
    if (!Object.prototype.hasOwnProperty.call(rawScalars, "0")) {
      rawScalars["0"] = rowNum === 118 ? "Dividends in lieu of salary" : "";
    }
    if (!Object.prototype.hasOwnProperty.call(rawScalars, "1")) rawScalars["1"] = "No";
    if (!Object.prototype.hasOwnProperty.call(rawScalars, "2")) rawScalars["2"] = "Curr";
    if (!Object.prototype.hasOwnProperty.call(rawScalars, "3")) rawScalars["3"] = "Curr";
    if (!Object.prototype.hasOwnProperty.call(rawScalars, "4")) rawScalars["4"] = 0;
  }

  if (deliveryPct !== undefined && deliveryPct !== null) {
    applyNormalizedCellWrite_(rawScalars, customFormulas, "4", "Outgoings", r0, 4, sanitizeFormulaInput(deliveryPct));
  }
  if (description !== undefined && description !== null) {
    applyNormalizedCellWrite_(rawScalars, customFormulas, "0", "Outgoings", r0, 0, sanitizeFormulaInput(description));
  }
  if (monthlyAmounts && typeof monthlyAmounts === "object") {
    for (const [colOrYm, val] of Object.entries(monthlyAmounts)) {
      if (val === undefined) continue;
      const colIdx = resolveMonthlyColIdx_(colOrYm, ymLookups.Outgoings.ymToCol);
      if (Number.isNaN(colIdx) || !OUTGOINGS_MONTHLY_COL_SET.has(colIdx)) continue;
      applyNormalizedCellWrite_(monthlyMap, customFormulas, String(colIdx), "Outgoings", r0, colIdx, sanitizeFormulaInput(val));
    }
  }

  const split = splitEntityFormulasAndNotes({
    entityType: "outgoing_item",
    record: {
      custom_formulas: customFormulas,
      cell_notes: cellNotes,
      field_formulas: existing?.field_formulas,
      field_notes: existing?.field_notes,
    },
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
    vat_applicable: existing?.vat_applicable || rawScalars["1"] || "No",
    invoice_timing: existing?.invoice_timing || rawScalars["2"] || "Curr",
    payment_timing: existing?.payment_timing || rawScalars["3"] || "Curr",
    delivery_pct: parseDeliveryFraction_(rawScalars["4"] ?? existing?.delivery_pct ?? 0, 0),
    is_hidden: nextName.toLowerCase() === "hide",
    is_system_row: false,
    monthly_amounts: monthlyMap,
    monthly_ym_amounts: convertColMapToYmMap(monthlyMap, ymLookups.Outgoings.colToYm),
    fy_totals: existing?.fy_totals || {},
    raw_scalars: rawScalars,
    custom_formulas: customFormulas,
    cell_notes: cellNotes,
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

  if (formulaConflicts.length > 0 && confirmFormulaOverride) {
    await recordNonJobFormulaOverrides_(supabase, sbCtx.clientId, "Outgoings", overridesToRecord);
  }

  const projRes = await commitDirectRelationalProjectionToEngine_(sbCtx, ["Outgoings"], { skipPrimaryRelationalInputsSync: true });
  let outgoingsGrid = projRes?.grids?.Outgoings || null;
  if (!outgoingsGrid) {
    const fallbackOut = await getLiveClientTabGrid_(sbCtx, "Outgoings").catch(() => null);
    outgoingsGrid = fallbackOut?.data?.values_grid || null;
  }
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
    outgoingsGrid,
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
  const { customFormulas, cellNotes } = hydrateEntityFormulasAndNotes_(existing || {}, {
    entityType: "outgoing_item",
    ymLookup: ymLookups.Outgoings,
  });
  const r0 = rowNum - 1;

  applyNormalizedCellWrite_(rawScalars, customFormulas, "0", "Outgoings", r0, 0, cleanCategory);
  applyNormalizedCellWrite_(rawScalars, customFormulas, "1", "Outgoings", r0, 1, cleanVat);
  applyNormalizedCellWrite_(rawScalars, customFormulas, "4", "Outgoings", r0, 4, cleanDelPct);

  const split = splitEntityFormulasAndNotes({
    entityType: "outgoing_item",
    record: {
      custom_formulas: customFormulas,
      cell_notes: cellNotes,
      field_formulas: existing?.field_formulas,
      field_notes: existing?.field_notes,
    },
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
    cell_notes: cellNotes,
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
    await commitDirectRelationalProjectionToEngine_(sbCtx, ["Outgoings"], { skipPrimaryRelationalInputsSync: true });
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
  reconciledColLetters = new Set(),
  reconciledMonths = new Set(),
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "inputs")) return { handled: false };

  const cleanCategory = sanitizeFormulaInput(String(category || "").trim());
  if (!cleanCategory) throw new Error("Expense category name is required.");

  const hasMonthly = Boolean(monthlyAmounts && Object.keys(monthlyAmounts).length > 0);
  const supabase = getSupabaseAdmin();
  if (hasMonthly && ((reconciledColLetters instanceof Set && reconciledColLetters.size > 0) || (reconciledMonths instanceof Set && reconciledMonths.size > 0))) {
    const ymLookups = await loadClientYmLookups_(sbCtx, supabase);
    for (const k of Object.keys(monthlyAmounts)) {
      const clean = String(k || "").trim();
      if (!clean) continue;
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
    }
  }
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

  let needsFallbackProjection = false;
  if (hasMonthly) {
    const amtRes = await saveExpenseAmountDirect({
      clientName: sbCtx.clientName,
      clientSheetId,
      sheetRow: targetRow,
      outgoingItemUuid: metaRes.outgoingItemUuid || null,
      monthlyAmounts,
      reconciledColLetters,
      reconciledMonths,
    });
    if (!amtRes?.handled || !(Number(amtRes.updated || 0) > 0 || Number(amtRes.notesUpdated || 0) > 0)) {
      needsFallbackProjection = true;
    }
  }
  if (needsFallbackProjection) {
    await commitDirectRelationalProjectionToEngine_(sbCtx, ["Outgoings"], { skipPrimaryRelationalInputsSync: true });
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
  const { customFormulas, cellNotes } = hydrateEntityFormulasAndNotes_(existing, {
    entityType: "outgoing_item",
    ymLookup: ymLookups.Outgoings,
  });
  applyNormalizedCellWrite_(rawScalars, customFormulas, "4", "Outgoings", rowNum - 1, 4, newDelPct);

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

  const { error } = await supabase
    .from("pulse_outgoing_items")
    .update({
      delivery_pct: isDel ? 1 : 0,
      raw_scalars: rawScalars,
      custom_formulas: customFormulas,
      cell_notes: cellNotes,
      field_formulas: split.fieldFormulas,
      field_notes: split.fieldNotes,
    })
    .eq("id", existing.id);
  if (error) throw new Error(`Failed updating expense delivery %: ${error.message}`);

  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Outgoings"], { skipPrimaryRelationalInputsSync: true });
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
  confirmFormulaOverride = false,
  isSysAdmin = false,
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

  const monthlyMap = resolveSemanticMonthlyColMap_(existing, "monthly_ym_amounts", "monthly_amounts", ymLookups.Outgoings.ymToCol);
  const { customFormulas, cellNotes: notesMap } = hydrateEntityFormulasAndNotes_(existing, {
    entityType: "outgoing_item",
    ymLookup: ymLookups.Outgoings,
  });
  const r0 = rowNum - 1;

  const expEdits = [];
  if (monthlyAmounts && typeof monthlyAmounts === "object") {
    for (const [colOrYm, val] of Object.entries(monthlyAmounts)) {
      const colIdx = resolveMonthlyColIdx_(colOrYm, ymLookups.Outgoings.ymToCol);
      if (Number.isNaN(colIdx) || !OUTGOINGS_MONTHLY_COL_SET.has(colIdx)) continue;
      const cleanVal = sanitizeFormulaInput(String(val ?? "").trim());
      expEdits.push({
        rowNum,
        colIdx0: colIdx,
        colLetter: colIdxToLetter_(colIdx),
        fieldName: `${existing.name || `Expense row ${rowNum}`} (${ymLookups.Outgoings.colToYm.get(colIdx) || colIdxToLetter_(colIdx)})`,
        existingFormula: customFormulas[String(colIdx)] || "",
        incomingVal: cleanVal,
        existingVal: monthlyMap[String(colIdx)] ?? "",
      });
    }
  }
  const { conflicts: formulaConflicts, overridesToRecord, warningResponse } =
    detectNonJobExternalFormulaConflicts_({
      tabName: "Outgoings",
      edits: expEdits,
      isSysAdmin,
    });
  if (formulaConflicts.length > 0 && !confirmFormulaOverride) {
    return warningResponse;
  }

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
    record: {
      custom_formulas: customFormulas,
      cell_notes: notesMap,
      field_formulas: existing.field_formulas,
      field_notes: existing.field_notes,
    },
    tabName: "Outgoings",
    colToYm: ymLookups.Outgoings.colToYm,
  });

  const { error } = await supabase
    .from("pulse_outgoing_items")
    .update({
      monthly_amounts: monthlyMap,
      monthly_ym_amounts: mergePreservedOutOfWindowYmMap_(existing.monthly_ym_amounts, convertColMapToYmMap(monthlyMap, ymLookups.Outgoings.colToYm), ymLookups.Outgoings.ymToCol),
      custom_formulas: customFormulas,
      cell_notes: notesMap,
      field_formulas: split.fieldFormulas,
      field_notes: split.fieldNotes,
    })
    .eq("id", existing.id);
  if (error) throw new Error(`Failed updating expense amounts: ${error.message}`);

  if (formulaConflicts.length > 0 && confirmFormulaOverride) {
    await recordNonJobFormulaOverrides_(supabase, sbCtx.clientId, "Outgoings", overridesToRecord);
  }

  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Outgoings"], {
    notesChangedTabs: notesCount > 0 ? ["Outgoings"] : [],
    allowClearAllNotesTabs:
      notesCount > 0 && Object.values(cellNotes || {}).some((v) => !String(v ?? "")) ? ["Outgoings"] : [],
    skipPrimaryRelationalInputsSync: true,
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
  confirmFormulaOverride = false,
  isSysAdmin = false,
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
      .select("id, client_id, section, sheet_row_num, is_system_row")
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
      const anchoredRow = Number(rec.sheet_row_num);
      if (rec.is_system_row === true || !Number.isInteger(anchoredRow) || anchoredRow < 126 || anchoredRow > 224) {
        const err = new Error("Invalid or system-managed expense entry.");
        err.statusCode = 400;
        throw err;
      }
      anchorByUuid.set(rec.id, anchoredRow);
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
    const { customFormulas: hydratedFormulas, cellNotes: hydratedNotes } = hydrateEntityFormulasAndNotes_(ex, {
      entityType: "outgoing_item",
      ymLookup: ymLookups.Outgoings,
    });
    const state = {
      id: ex.id,
      name: ex.name || "",
      monthly_amounts: resolveSemanticMonthlyColMap_(ex, "monthly_ym_amounts", "monthly_amounts", ymLookups.Outgoings.ymToCol),
      custom_formulas: hydratedFormulas,
      cell_notes: hydratedNotes,
      field_formulas: ex.field_formulas,
      field_notes: ex.field_notes,
    };
    touched.set(rn, state);
    return state;
  };

  const batchEdits = [];
  for (const item of valueItems) {
    const st = getMutable(item.rowNum);
    if (!st) return { handled: false };
    batchEdits.push({
      rowNum: item.rowNum,
      colIdx0: item.colIdx,
      colLetter: colIdxToLetter_(item.colIdx),
      fieldName: `${st.name || `Expense row ${item.rowNum}`} (${ymLookups.Outgoings.colToYm.get(item.colIdx) || colIdxToLetter_(item.colIdx)})`,
      existingFormula: st.custom_formulas[String(item.colIdx)] || "",
      incomingVal: item.value,
      existingVal: st.monthly_amounts[String(item.colIdx)] ?? "",
    });
  }
  const { conflicts: formulaConflicts, overridesToRecord, warningResponse } =
    detectNonJobExternalFormulaConflicts_({
      tabName: "Outgoings",
      edits: batchEdits,
      isSysAdmin,
    });
  if (formulaConflicts.length > 0 && !confirmFormulaOverride) {
    return warningResponse;
  }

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
          record: {
            custom_formulas: st.custom_formulas,
            cell_notes: st.cell_notes,
            field_formulas: st.field_formulas,
            field_notes: st.field_notes,
          },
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

  if (formulaConflicts.length > 0 && confirmFormulaOverride) {
    await recordNonJobFormulaOverrides_(supabase, sbCtx.clientId, "Outgoings", overridesToRecord);
  }

  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Outgoings"], {
    notesChangedTabs: noteItems.length > 0 ? ["Outgoings"] : [],
    allowClearAllNotesTabs: noteItems.some((n) => !n.note) ? ["Outgoings"] : [],
    skipPrimaryRelationalInputsSync: true,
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
  if (!cleanVendorName) throw Object.assign(new Error("Contractor name cannot be blank"), { statusCode: 400 });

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
      const rawDel = existing.raw_scalars?.["4"];
      let formattedDelPct = pctString;
      if (rawDel !== undefined && rawDel !== null && String(rawDel).trim() !== "") {
        const s = String(rawDel).trim();
        if (s.endsWith("%")) {
          formattedDelPct = s;
        } else {
          const n = Number(s);
          formattedDelPct = Number.isFinite(n) ? `${Math.round((n <= 1 ? n * 100 : n) * 100) / 100}%` : pctString;
        }
      } else if (typeof existing.delivery_pct === "number" && Number.isFinite(existing.delivery_pct)) {
        formattedDelPct = `${Math.round((existing.delivery_pct <= 1 ? existing.delivery_pct * 100 : existing.delivery_pct) * 100) / 100}%`;
      }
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
          deliveryPct: formattedDelPct,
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

  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Outgoings"], { skipPrimaryRelationalInputsSync: true });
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
  const { customFormulas, cellNotes } = hydrateEntityFormulasAndNotes_(existing || {}, {
    entityType: "outgoing_item",
    ymLookup: ymLookups.Outgoings,
  });
  const r0 = rowNum - 1;

  applyNormalizedCellWrite_(rawScalars, customFormulas, "0", "Outgoings", r0, 0, sanitizeFormulaInput(cleanVendorName));
  applyNormalizedCellWrite_(rawScalars, customFormulas, "1", "Outgoings", r0, 1, sanitizeFormulaInput(cleanVat));
  applyNormalizedCellWrite_(rawScalars, customFormulas, "2", "Outgoings", r0, 2, sanitizeFormulaInput(cleanInvTiming));
  applyNormalizedCellWrite_(rawScalars, customFormulas, "3", "Outgoings", r0, 3, sanitizeFormulaInput(cleanPayTiming));
  applyNormalizedCellWrite_(rawScalars, customFormulas, "4", "Outgoings", r0, 4, pctString);

  const split = splitEntityFormulasAndNotes({
    entityType: "outgoing_item",
    record: {
      custom_formulas: customFormulas,
      cell_notes: cellNotes,
      field_formulas: existing?.field_formulas,
      field_notes: existing?.field_notes,
    },
    tabName: "Outgoings",
    colToYm: ymLookups.Outgoings.colToYm,
  });

  const existingYmMap =
    existing?.monthly_ym_amounts && Object.keys(existing.monthly_ym_amounts).length > 0
      ? existing.monthly_ym_amounts
      : convertColMapToYmMap(existing?.monthly_amounts || {}, ymLookups.Outgoings.colToYm);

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
    monthly_ym_amounts: existingYmMap,
    fy_totals: existing?.fy_totals || {},
    raw_scalars: rawScalars,
    custom_formulas: customFormulas,
    cell_notes: cellNotes,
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

  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Outgoings"], { skipPrimaryRelationalInputsSync: true });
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

  const monthlyMap = resolveSemanticMonthlyColMap_(existing, "monthly_ym_amounts", "monthly_amounts", ymLookups.Outgoings.ymToCol);
  const { customFormulas, cellNotes } = hydrateEntityFormulasAndNotes_(existing || {}, {
    entityType: "outgoing_item",
    ymLookup: ymLookups.Outgoings,
  });
  const writeValue = zero ? "Zero" : "";
  applyNormalizedCellWrite_(monthlyMap, customFormulas, String(colIdx), "Outgoings", 111, colIdx, writeValue);

  const split = splitEntityFormulasAndNotes({
    entityType: "outgoing_item",
    record: {
      custom_formulas: customFormulas,
      cell_notes: cellNotes,
      field_formulas: existing?.field_formulas,
      field_notes: existing?.field_notes,
    },
    tabName: "Outgoings",
    colToYm: ymLookups.Outgoings.colToYm,
  });

  const payload = {
    client_id: sbCtx.clientId,
    client_name: sbCtx.clientName,
    section: "making_up_cos",
    sort_order: existing?.sort_order ?? 112,
    sheet_row_num: 112,
    name: existing?.name !== undefined ? existing.name : String(existing?.raw_scalars?.["0"] ?? ""),
    vat_applicable: existing?.vat_applicable || "No",
    invoice_timing: existing?.invoice_timing || "Curr",
    payment_timing: existing?.payment_timing || "Curr",
    delivery_pct: existing?.delivery_pct ?? 0,
    is_hidden: false,
    is_system_row: false,
    monthly_amounts: monthlyMap,
    monthly_ym_amounts: convertColMapToYmMap(monthlyMap, ymLookups.Outgoings.colToYm),
    fy_totals: existing?.fy_totals || {},
    raw_scalars: existing?.raw_scalars || {},
    custom_formulas: customFormulas,
    cell_notes: cellNotes,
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

  const commitRes = await commitDirectRelationalProjectionToEngine_(sbCtx, ["Outgoings"], { skipPrimaryRelationalInputsSync: true });

  // Read recalculated Row 111 (preferring fresh evaluated grid in blueprint_ast/shadow mode)
  let recalculatedAmount = 0;
  let recalculatedFormatted = "£0";
  try {
    let raw111 = commitRes?.grids?.Outgoings?.values?.[110]?.[colIdx];
    if (raw111 === undefined) {
      const { data: bp } = await getLiveClientTabGrid_(sbCtx, "Outgoings");
      raw111 = bp?.values_grid?.[110]?.[colIdx];
    }
    recalculatedAmount = parseNumericOrDefault_(raw111, 0);
    recalculatedFormatted =
      formatCellForDisplay("client", "Outgoings", 110, colIdx, raw111) ||
      (recalculatedAmount ? `£${Math.round(recalculatedAmount).toLocaleString("en-GB")}` : "£0");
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
  const { customFormulas, cellNotes } = hydrateEntityFormulasAndNotes_(existing || {}, {
    entityType: "outgoing_item",
    ymLookup: ymLookups.Outgoings,
  });
  applyNormalizedCellWrite_(rawScalars, customFormulas, "0", "Outgoings", 111, 0, formattedPct);

  const split = splitEntityFormulasAndNotes({
    entityType: "outgoing_item",
    record: {
      custom_formulas: customFormulas,
      cell_notes: cellNotes,
      field_formulas: existing?.field_formulas,
      field_notes: existing?.field_notes,
    },
    tabName: "Outgoings",
    colToYm: ymLookups.Outgoings.colToYm,
  });

  const existingYmMap =
    existing?.monthly_ym_amounts && Object.keys(existing.monthly_ym_amounts).length > 0
      ? existing.monthly_ym_amounts
      : convertColMapToYmMap(existing?.monthly_amounts || {}, ymLookups.Outgoings.colToYm);

  const payload = {
    client_id: sbCtx.clientId,
    client_name: sbCtx.clientName,
    section: "making_up_cos",
    sort_order: existing?.sort_order ?? 112,
    sheet_row_num: 112,
    name: formattedPct,
    vat_applicable: existing?.vat_applicable || "No",
    invoice_timing: existing?.invoice_timing || "Curr",
    payment_timing: existing?.payment_timing || "Curr",
    delivery_pct: existing?.delivery_pct ?? 0,
    is_hidden: false,
    is_system_row: false,
    monthly_amounts: existing?.monthly_amounts || {},
    monthly_ym_amounts: existingYmMap,
    fy_totals: existing?.fy_totals || {},
    raw_scalars: rawScalars,
    custom_formulas: customFormulas,
    cell_notes: cellNotes,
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

  await upsertTenantKeyInfo(sbCtx, { making_up_cos_pct: cleanNum / 100 }, { supabase }).catch((e) =>
    console.warn("[setMakingUpCosTargetDirect] tenant_key_info sync warning:", e.message)
  );

  const commitRes = await commitDirectRelationalProjectionToEngine_(sbCtx, ["Outgoings"], { skipPrimaryRelationalInputsSync: true });

  // Read recalculated rows 111 & 112 (preferring fresh evaluated grid in blueprint_ast/shadow mode)
  const commitOutValues = Array.isArray(commitRes?.grids?.Outgoings?.values) && commitRes.grids.Outgoings.values.length > 111
    ? commitRes.grids.Outgoings.values
    : null;
  const { data: bp } = await getLiveClientTabGrid_(sbCtx, "Outgoings", { includeNotes: true });

  const vGrid = commitOutValues || (Array.isArray(bp?.values_grid) ? bp.values_grid : []);
  const notesGrid = (commitRes?.grids?.Outgoings?.notes && typeof commitRes.grids.Outgoings.notes === "object" && Object.keys(commitRes.grids.Outgoings.notes).length > 0)
    ? commitRes.grids.Outgoings.notes
    : (bp?.notes_grid && typeof bp.notes_grid === "object" ? bp.notes_grid : {});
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
    } else {
      const parsedDate = new Date(hStr);
      if (!Number.isNaN(parsedDate.getTime()) && parsedDate.getFullYear() > 2020) {
        dateObj = parsedDate;
      }
    }
    if (!dateObj) continue;
    const cLetter = colIdxToLetter_(i);
    const val111Num = parseNumericOrDefault_(row111[i], 0);
    const val111Str =
      formatCellForDisplay("client", "Outgoings", 110, i, row111[i]) ||
      (val111Num ? `£${Math.round(val111Num).toLocaleString("en-GB")}` : "£0");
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

export function parseOutgoingsNotePartsLocal_(note) {
  const str = String(note || "");
  if (!str) return { topNote: "", blocks: [] };
  const firstIdxMatch = str.match(/\{App ID:/i);
  const firstBlockIdx = firstIdxMatch ? firstIdxMatch.index : -1;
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
  const rawBlocks = blockText.split(/(?=\{App ID:)/i).map((s) => s.trim()).filter(Boolean);
  for (const raw of rawBlocks) {
    if (!/\{App ID:/i.test(raw)) continue;
    const getTag = (key) => {
      const m = raw.match(new RegExp(`\\{${key}:\\s*([^}]*)\\}`, "i"));
      return m ? m[1].trim() : "";
    };
    const appId = getTag("App ID");
    if (!appId) continue;
    const amtStr = getTag("Amt");
    const amount = parseFloat(amtStr.replace(/[£$€,\s]/g, "")) || 0;
    const status = getTag("Status");
    const recDate = getTag("Rec date");
    const payDate = getTag("Pay date");
    const description = getTag("Description");
    blocks.push({ appId, amount, status, recDate, payDate, description });
  }
  return { topNote, blocks };
}

function cleanOutgNoteBlockField_(val) {
  return String(val == null ? "" : val).replace(/[{}\r\n]/g, " ").trim();
}

export function formatOutgoingsNoteBlocksLocal_(topNote, blocks = [], { blankLineBeforeBlocks = false, normalizeDates = true } = {}) {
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

export async function syncOutgoingsContractorEntriesForCells_(supabase, sbCtx, ymLookups, cellPayloads = [], headerRow = []) {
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
    const { data: accRows, error: accErr } = await fetchAllPagedRows(() =>
      supabase
        .from("accounting_direct_costs")
        .select("id, external_id")
        .eq("client_id", sbCtx.clientId)
        .order("id", { ascending: true })
    );
    if (accErr) throw new Error(`Failed loading accounting_direct_costs FKs: ${accErr.message}`);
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

    const resolvedPeriodYm = ymLookups?.Outgoings?.colToYm?.get(p.colIdx) || "";
    if (p.outgoingItemId && resolvedPeriodYm) {
      const { error: delItemErr } = await supabase
        .from("pulse_contractor_entries")
        .delete()
        .eq("client_id", sbCtx.clientId)
        .eq("outgoing_item_id", p.outgoingItemId)
        .eq("period_ym", resolvedPeriodYm);
      if (delItemErr) throw new Error(`Failed clearing contractor entries item ${p.outgoingItemId} ym ${resolvedPeriodYm}: ${delItemErr.message}`);
    }

    const cleanNote = String(p.noteStr || "");
    if (!cleanNote.trim()) continue;

    const valuesGrid = [];
    const formulasGrid = [];
    valuesGrid[0] = Array.isArray(headerRow) ? headerRow : [];
    valuesGrid[p.rowNum - 1] = [];
    valuesGrid[p.rowNum - 1][p.colIdx] = cleanNote;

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

export async function recomputeMakingUpCosNotesForCols_(supabase, sbCtx, ymLookups, touchedColIndices = []) {
  const uniqueCols = [...new Set((touchedColIndices || []).filter((c) => OUTGOINGS_MONTHLY_COL_SET.has(c)))];
  if (uniqueCols.length === 0) return { updatedCosCells: {}, cosNoteChanged: false };

  const commitRes = await commitDirectRelationalProjectionToEngine_(sbCtx, ["Outgoings", "OutgNotes"], {
    notesChangedTabs: ["Outgoings"],
    allowClearAllNotesTabs: ["Outgoings"],
    deferBackgroundRecompute: true,
    skipPrimaryRelationalInputsSync: true,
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

  const commitOutValues =
    Array.isArray(commitRes?.grids?.Outgoings?.values) && commitRes.grids.Outgoings.values.length > 110
      ? commitRes.grids.Outgoings.values
      : null;
  const headerRow = Array.isArray((commitOutValues || bp?.values_grid)?.[0]) ? (commitOutValues || bp?.values_grid)[0] : [];
  const { customFormulas: row111Formulas, cellNotes: row111Notes } = hydrateEntityFormulasAndNotes_(row111, {
    entityType: "outgoing_item",
    ymLookup: ymLookups?.Outgoings || null,
  });
  const cosInvTiming = commitOutValues?.[110]?.[2] ?? row111.invoice_timing ?? "Curr";
  const cosPayTiming = commitOutValues?.[110]?.[3] ?? row111.payment_timing ?? "Curr";
  const updatedCosCells = {};
  const cellPayloads = [];
  let cosNoteChanged = false;

  for (const colIdx of uniqueCols) {
    const colLetter = colIdxToLetter_(colIdx);
    const raw111Amt = commitOutValues?.[110]?.[colIdx] ?? bp?.values_grid?.[110]?.[colIdx] ?? row111.monthly_amounts?.[String(colIdx)] ?? 0;
    const cosVal = parseNumericOrDefault_(raw111Amt, 0);
    const existingCosNote = String(row111Notes[String(colIdx)] || "");
    const hCellStr = formatOutgoingsHeaderLabel_(headerRow, colIdx, ymLookups?.Outgoings?.colToYm?.get(colIdx) || "");

    updatedCosCells[colLetter] = {
      amount: cosVal,
      formatted:
        formatCellForDisplay("client", "Outgoings", 110, colIdx, raw111Amt) ||
        (cosVal ? `£${Math.round(cosVal).toLocaleString("en-GB")}` : "£0"),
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
        customFormula: "",
      });
    }
  }

  if (cosNoteChanged) {
    const split111 = splitEntityFormulasAndNotes({
      entityType: "outgoing_item",
      record: {
        custom_formulas: row111Formulas,
        cell_notes: row111Notes,
        field_formulas: row111.field_formulas,
        field_notes: row111.field_notes,
      },
      tabName: "Outgoings",
      colToYm: ymLookups?.Outgoings?.colToYm || null,
    });
    const { error: updErr } = await supabase
      .from("pulse_outgoing_items")
      .update({
        cell_notes: row111Notes,
        custom_formulas: row111Formulas,
        field_formulas: split111.fieldFormulas,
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
  const itemMonthly = resolveSemanticMonthlyColMap_(item, "monthly_ym_amounts", "monthly_amounts", ymLookups.Outgoings.ymToCol);
  const existingValue = parseNumericOrDefault_(itemMonthly?.[String(colIdx)], 0);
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
  const matchedMonthly = resolveSemanticMonthlyColMap_(matched, "monthly_ym_amounts", "monthly_amounts", ymLookups.Outgoings.ymToCol);
  const existingValue = parseNumericOrDefault_(matchedMonthly?.[String(colIdx)], 0);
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

async function ensureOutgoingItemRowDirect_(supabase, sbCtx, rowNum, fallbackName = "") {
  let section = null;
  if (rowNum >= 13 && rowNum <= 110) section = "contractor";
  else if (rowNum === 111 || rowNum === 112) section = "making_up_cos";
  else if (rowNum === 118 || rowNum === 119) section = "dividend";
  else if (rowNum >= 126 && rowNum <= 224) section = "expense";
  else if (rowNum === 225 || rowNum === 226) section = "system";
  if (!section) return null;

  const cleanName = String(fallbackName || "").trim();
  const payload = {
    client_id: sbCtx.clientId,
    client_name: sbCtx.clientName,
    section,
    sort_order: rowNum,
    sheet_row_num: rowNum,
    name: cleanName,
    vat_applicable: "No",
    invoice_timing: "Curr",
    payment_timing: "Curr",
    delivery_pct: section === "contractor" ? 1 : 0,
    is_hidden: cleanName.toLowerCase() === "hide",
    is_system_row: rowNum === 111 || rowNum === 225 || rowNum === 226,
    monthly_amounts: {},
    monthly_ym_amounts: {},
    fy_totals: {},
    raw_scalars: cleanName ? { "0": cleanName } : {},
    custom_formulas: {},
    cell_notes: {},
    field_formulas: {},
    field_notes: {},
  };
  const { data: inserted, error: insErr } = await supabase
    .from("pulse_outgoing_items")
    .insert(payload)
    .select("*")
    .single();
  if (insErr) throw new Error(`Failed creating Outgoings row ${rowNum}: ${insErr.message}`);
  return inserted;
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
  canViewSalaries = true,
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

  if (!Number.isNaN(rowNum)) {
    if (!canViewSalaries && ((rowNum >= 115 && rowNum <= 123) || (rowNum >= 230 && rowNum <= 238))) {
      throw Object.assign(new Error("Forbidden: Access to salary and dividend rows is restricted."), { statusCode: 403 });
    }
    const isEditableRow =
      rowNum === 111 ||
      (rowNum >= 13 && rowNum <= 110) ||
      (rowNum >= 126 && rowNum <= 224) ||
      ((rowNum === 118 || rowNum === 119) && canViewSalaries);
    if (!isEditableRow) {
      throw Object.assign(new Error("Selected row is not editable."), { statusCode: 400 });
    }
  }

  const colIdx = resolveMonthlyColIdx_(periodYm || colLetter, ymLookups.Outgoings.ymToCol);
  if (Number.isNaN(colIdx) || !OUTGOINGS_MONTHLY_COL_SET.has(colIdx) || Number.isNaN(rowNum) || rowNum < 13 || rowNum > 238) {
    return { handled: false };
  }
  const cleanColLetter = colIdxToLetter_(colIdx);
  const resolvedPeriodYm = ymLookups.Outgoings.colToYm.get(colIdx) || "";

  let [{ data: existing, error: fetchErr }, { data: bp }, { computeOutgoingsDefaultDates_ }] = await Promise.all([
    resolvedUuid && UUID_REGEX.test(resolvedUuid)
      ? supabase.from("pulse_outgoing_items").select("*").eq("client_id", sbCtx.clientId).eq("id", resolvedUuid).maybeSingle()
      : supabase.from("pulse_outgoing_items").select("*").eq("client_id", sbCtx.clientId).eq("sheet_row_num", rowNum).maybeSingle(),
    getLiveClientTabGrid_(sbCtx, "Outgoings"),
    import("./workspaces.js"),
  ]);
  if (fetchErr) throw new Error(`Failed loading Outgoings row ${rowNum}: ${fetchErr.message}`);
  if (!existing?.id) {
    existing = await ensureOutgoingItemRowDirect_(supabase, sbCtx, rowNum, contractorName);
  }
  if (!existing?.id) return { handled: false };

  const headerRow = Array.isArray(bp?.values_grid?.[0]) ? bp.values_grid[0] : [];
  const existingNote = String(existing.cell_notes?.[String(colIdx)] || "");
  const prevNoteBlocks = existingNote ? (parseOutgoingsNotePartsLocal_(existingNote).blocks || []) : [];
  const prevAppIds = prevNoteBlocks
    .map((b) => String(b?.appId || b?.transactionId || "").trim())
    .filter(Boolean);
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

  const { customFormulas, cellNotes: notesMap } = hydrateEntityFormulasAndNotes_(existing, {
    entityType: "outgoing_item",
    ymLookup: ymLookups.Outgoings,
  });
  if (noteStr) notesMap[String(colIdx)] = noteStr;
  else delete notesMap[String(colIdx)];

  const monthlyMap = resolveSemanticMonthlyColMap_(existing, "monthly_ym_amounts", "monthly_amounts", ymLookups.Outgoings.ymToCol);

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
        const m112 = resolveSemanticMonthlyColMap_(row112, "monthly_ym_amounts", "monthly_amounts", ymLookups.Outgoings.ymToCol);
        const { customFormulas: f112, cellNotes: n112 } = hydrateEntityFormulasAndNotes_(row112 || {}, {
          entityType: "outgoing_item",
          ymLookup: ymLookups.Outgoings,
        });
        applyNormalizedCellWrite_(m112, f112, String(colIdx), "Outgoings", 111, colIdx, "ZERO");
        const s112 = splitEntityFormulasAndNotes({
          entityType: "outgoing_item",
          record: {
            custom_formulas: f112,
            cell_notes: n112,
            field_formulas: row112?.field_formulas,
            field_notes: row112?.field_notes,
          },
          tabName: "Outgoings",
          colToYm: ymLookups.Outgoings.colToYm,
        });
        const row112Payload = {
          client_id: sbCtx.clientId,
          client_name: sbCtx.clientName,
          section: "making_up_cos",
          sort_order: row112?.sort_order ?? 112,
          sheet_row_num: 112,
          name: row112?.name !== undefined ? row112.name : String(row112?.raw_scalars?.["0"] ?? ""),
          vat_applicable: row112?.vat_applicable || "No",
          invoice_timing: row112?.invoice_timing || "Curr",
          payment_timing: row112?.payment_timing || "Curr",
          delivery_pct: row112?.delivery_pct ?? 0,
          is_hidden: false,
          is_system_row: false,
          monthly_amounts: m112,
          monthly_ym_amounts: convertColMapToYmMap(m112, ymLookups.Outgoings.colToYm),
          fy_totals: row112?.fy_totals || {},
          raw_scalars: row112?.raw_scalars || {},
          custom_formulas: f112,
          cell_notes: n112,
          field_formulas: s112.fieldFormulas,
          field_notes: s112.fieldNotes,
        };
        if (row112?.id) {
          const { error: u112Err } = await supabase
            .from("pulse_outgoing_items")
            .update(row112Payload)
            .eq("id", row112.id)
            .eq("client_id", sbCtx.clientId);
          if (u112Err) throw new Error(`Failed updating Making up CoS row 112 ZERO: ${u112Err.message}`);
        } else {
          const { error: i112Err } = await supabase.from("pulse_outgoing_items").insert(row112Payload);
          if (i112Err) throw new Error(`Failed inserting Making up CoS row 112 ZERO: ${i112Err.message}`);
        }
      }
    } else {
      applyNormalizedCellWrite_(monthlyMap, customFormulas, String(colIdx), "Outgoings", rowNum - 1, colIdx, cellTotal || "");
    }
  }

  const split = splitEntityFormulasAndNotes({
    entityType: "outgoing_item",
    record: {
      custom_formulas: customFormulas,
      cell_notes: notesMap,
      field_formulas: existing.field_formulas,
      field_notes: existing.field_notes,
    },
    tabName: "Outgoings",
    colToYm: ymLookups.Outgoings.colToYm,
  });

  const updPayload = {
    cell_notes: notesMap,
    field_notes: split.fieldNotes,
    ...(blocks !== undefined && rowNum !== 111
      ? {
        monthly_amounts: monthlyMap,
        monthly_ym_amounts: mergePreservedOutOfWindowYmMap_(existing.monthly_ym_amounts, convertColMapToYmMap(monthlyMap, ymLookups.Outgoings.colToYm), ymLookups.Outgoings.ymToCol),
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
      [{ outgoingItemId: existing.id, rowNum, colIdx, noteStr, customFormula: "" }],
      headerRow
    );
  }

  let updatedCosCell = null;
  let didRunCosProjection = false;
  let cosNoteChanged = false;
  if (rowNum >= 13 && rowNum <= 110) {
    const cosRes = await recomputeMakingUpCosNotesForCols_(supabase, sbCtx, ymLookups, [colIdx]);
    updatedCosCell = cosRes.updatedCosCells[cleanColLetter] || null;
    didRunCosProjection = true;
    cosNoteChanged = Boolean(cosRes.cosNoteChanged);
  }

  if (!didRunCosProjection || cosNoteChanged) {
    await commitDirectRelationalProjectionToEngine_(sbCtx, ["Outgoings", "OutgNotes"], {
      notesChangedTabs: ["Outgoings"],
      allowClearAllNotesTabs: !noteStr || cosNoteChanged ? ["Outgoings"] : [],
      skipPrimaryRelationalInputsSync: true,
    });
  } else {
    scheduleBackgroundClientRecompute_(sbCtx);
  }

  const newAppIds = blocks !== undefined
    ? resolvedBlocks
      .map((b) => String(b?.appId || b?.transactionId || "").trim())
      .filter(Boolean)
    : [];
  const newAppIdsLower = new Set(newAppIds.map((id) => id.toLowerCase()));
  const removedAppIds = blocks !== undefined
    ? prevAppIds.filter((id) => !newAppIdsLower.has(id.toLowerCase()))
    : [];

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
    assignedAppIds: newAppIds,
    removedAppIds,
    clientName: sbCtx.clientName,
    masterSheetId: sbCtx.masterSheetId,
  };
}

export async function updateOutgoingNotesBatchDirect({
  clientSheetId,
  clientName,
  validUpdates = [],
  canViewSalaries = true,
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "inputs")) return { handled: false };
  if (!Array.isArray(validUpdates) || validUpdates.length === 0) {
    return { handled: true, success: true, updatedCount: 0, updatedCosCells: {}, assignedAppIds: [], removedAppIds: [], clientName: sbCtx.clientName, masterSheetId: sbCtx.masterSheetId };
  }

  const supabase = getSupabaseAdmin();
  const ymLookups = await loadClientYmLookups_(sbCtx, supabase);
  const rowNums = [...new Set(validUpdates.map((u) => Number(u.sheetRow)).filter((n) => Number.isInteger(n)))];
  const uuidList = [
    ...new Set(
      validUpdates
        .map((u) => String(u.outgoingItemUuid || "").trim())
        .filter((id) => id && UUID_REGEX.test(id))
    ),
  ];

  const [byRowRes, byUuidRes, { data: bp }, { computeOutgoingsDefaultDates_ }] = await Promise.all([
    rowNums.length > 0
      ? supabase.from("pulse_outgoing_items").select("*").eq("client_id", sbCtx.clientId).in("sheet_row_num", rowNums)
      : Promise.resolve({ data: [], error: null }),
    uuidList.length > 0
      ? supabase.from("pulse_outgoing_items").select("*").eq("client_id", sbCtx.clientId).in("id", uuidList)
      : Promise.resolve({ data: [], error: null }),
    getLiveClientTabGrid_(sbCtx, "Outgoings"),
    import("./workspaces.js"),
  ]);
  if (byRowRes.error) throw new Error(`Failed loading Outgoings batch rows: ${byRowRes.error.message}`);
  if (byUuidRes.error) throw new Error(`Failed loading Outgoings batch rows by UUID: ${byUuidRes.error.message}`);

  const headerRow = Array.isArray(bp?.values_grid?.[0]) ? bp.values_grid[0] : [];
  const byRow = new Map((byRowRes.data || []).map((r) => [Number(r.sheet_row_num), r]));
  const byUuid = new Map((byUuidRes.data || []).map((r) => [r.id, r]));

  // Pre-validate & deduplicate resolved updates BEFORE any DB inserts (no partial leaks!)
  const resolvedQueueMap = new Map();
  const pendingMissingRows = new Map();

  for (const u of validUpdates) {
    const colIdx = resolveMonthlyColIdx_(u.periodYm || u.colLetter, ymLookups.Outgoings.ymToCol);
    if (Number.isNaN(colIdx) || !OUTGOINGS_MONTHLY_COL_SET.has(colIdx)) continue;

    let rec = null;
    const uIdStr = String(u.outgoingItemUuid || "").trim();
    if (uIdStr && UUID_REGEX.test(uIdStr)) {
      rec = byUuid.get(uIdStr) || null;
    }
    const parsedFallbackRow = u.sheetRow !== null && u.sheetRow !== undefined && String(u.sheetRow).trim() !== ""
      ? parseInt(u.sheetRow, 10)
      : NaN;
    if (!rec && Number.isInteger(parsedFallbackRow)) {
      rec = byRow.get(parsedFallbackRow) || null;
    }

    const effRowNum = rec && Number.isInteger(Number(rec.sheet_row_num)) ? Number(rec.sheet_row_num) : parsedFallbackRow;
    if (!Number.isInteger(effRowNum)) continue;

    if (!canViewSalaries && ((effRowNum >= 115 && effRowNum <= 123) || (effRowNum >= 230 && effRowNum <= 238))) {
      throw Object.assign(new Error("Forbidden: Access to salary and dividend rows is restricted."), { statusCode: 403 });
    }
    const isBatchEditable =
      (effRowNum >= 13 && effRowNum <= 110) ||
      (effRowNum >= 126 && effRowNum <= 224) ||
      ((effRowNum === 118 || effRowNum === 119) && canViewSalaries);
    if (!isBatchEditable) continue;

    if (!rec?.id && !pendingMissingRows.has(effRowNum)) {
      pendingMissingRows.set(effRowNum, u.contractorName || "");
    }

    const dedupeKey = `${rec?.id || `r:${effRowNum}`}:${colIdx}`;
    resolvedQueueMap.set(dedupeKey, { u, colIdx, rec, effRowNum });
  }

  for (const [missingRowNum, fallbackName] of pendingMissingRows.entries()) {
    if (!byRow.has(missingRowNum)) {
      const created = await ensureOutgoingItemRowDirect_(supabase, sbCtx, missingRowNum, fallbackName);
      if (created?.id) byRow.set(missingRowNum, created);
    }
  }

  const touched = new Map();
  const entryPayloads = [];
  const touchedCosColIndices = new Set();
  const batchPrevAppIds = [];
  const batchAssignedAppIds = [];
  let appliedCount = 0;

  for (const entry of resolvedQueueMap.values()) {
    const { u, colIdx, effRowNum } = entry;
    const rec = entry.rec || byRow.get(effRowNum) || null;
    if (!rec?.id) continue;

    let st = touched.get(rec.id);
    if (!st) {
      const { customFormulas: hydratedFormulas, cellNotes: hydratedNotes } = hydrateEntityFormulasAndNotes_(rec, {
        entityType: "outgoing_item",
        ymLookup: ymLookups.Outgoings,
      });
      st = {
        rec,
        monthly_amounts: resolveSemanticMonthlyColMap_(rec, "monthly_ym_amounts", "monthly_amounts", ymLookups.Outgoings.ymToCol),
        custom_formulas: hydratedFormulas,
        cell_notes: hydratedNotes,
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

    const prevCellNote = String(st.cell_notes?.[String(colIdx)] || "");
    if (prevCellNote) {
      for (const pb of parseOutgoingsNotePartsLocal_(prevCellNote).blocks || []) {
        const prevId = String(pb?.appId || pb?.transactionId || "").trim();
        if (prevId) batchPrevAppIds.push(prevId);
      }
    }

    const noteStr = formatOutgoingsNoteBlocksLocal_(u.topNote || "", resolvedBlocks, { blankLineBeforeBlocks: false, normalizeDates: true });
    for (const nb of resolvedBlocks) {
      const nextId = String(nb?.appId || nb?.transactionId || "").trim();
      if (nextId) batchAssignedAppIds.push(nextId);
    }
    const cellTotal = resolvedBlocks
      .filter((b) => !String(b?.appId || "").startsWith("UNRECON-GAP"))
      .reduce((sum, b) => sum + (parseFloat(b?.amount) || 0), 0);

    applyNormalizedCellWrite_(st.monthly_amounts, st.custom_formulas, String(colIdx), "Outgoings", effRowNum - 1, colIdx, cellTotal || "");
    if (noteStr) st.cell_notes[String(colIdx)] = noteStr;
    else delete st.cell_notes[String(colIdx)];

    if (effRowNum >= 13 && effRowNum <= 111) {
      entryPayloads.push({
        outgoingItemId: rec.id,
        rowNum: effRowNum,
        colIdx,
        noteStr,
        customFormula: "",
      });
    }
    if (effRowNum >= 13 && effRowNum <= 110) {
      touchedCosColIndices.add(colIdx);
    }
    appliedCount++;
  }

  await Promise.all(
    [...touched.values()].map(async (st) => {
      const split = splitEntityFormulasAndNotes({
        entityType: "outgoing_item",
        record: {
          custom_formulas: st.custom_formulas,
          cell_notes: st.cell_notes,
          field_formulas: st.rec.field_formulas,
          field_notes: st.rec.field_notes,
        },
        tabName: "Outgoings",
        colToYm: ymLookups.Outgoings.colToYm,
      });
      const { error } = await supabase
        .from("pulse_outgoing_items")
        .update({
          monthly_amounts: st.monthly_amounts,
          monthly_ym_amounts: mergePreservedOutOfWindowYmMap_(st.rec.monthly_ym_amounts, convertColMapToYmMap(st.monthly_amounts, ymLookups.Outgoings.colToYm), ymLookups.Outgoings.ymToCol),
          custom_formulas: st.custom_formulas,
          cell_notes: st.cell_notes,
          field_formulas: split.fieldFormulas,
          field_notes: split.fieldNotes,
        })
        .eq("id", st.rec.id)
        .eq("client_id", sbCtx.clientId);
      if (error) throw new Error(`Failed updating Outgoings batch row ${st.rec.sheet_row_num}: ${error.message}`);
    })
  );

  await syncOutgoingsContractorEntriesForCells_(supabase, sbCtx, ymLookups, entryPayloads, headerRow);

  let updatedCosCells = {};
  let didRunCosProjection = false;
  let cosNoteChanged = false;
  if (touchedCosColIndices.size > 0) {
    const cosRes = await recomputeMakingUpCosNotesForCols_(supabase, sbCtx, ymLookups, [...touchedCosColIndices]);
    updatedCosCells = cosRes.updatedCosCells || {};
    didRunCosProjection = true;
    cosNoteChanged = Boolean(cosRes.cosNoteChanged);
  }

  if (appliedCount > 0) {
    if (!didRunCosProjection || cosNoteChanged) {
      await commitDirectRelationalProjectionToEngine_(sbCtx, ["Outgoings", "OutgNotes"], {
        notesChangedTabs: ["Outgoings"],
        allowClearAllNotesTabs: ["Outgoings"],
        skipPrimaryRelationalInputsSync: true,
      });
    } else {
      scheduleBackgroundClientRecompute_(sbCtx);
    }
  }

  const assignedAppIdSetLower = new Set(batchAssignedAppIds.map((id) => id.toLowerCase()));
  const removedAppIds = [...new Set(batchPrevAppIds.filter((id) => !assignedAppIdSetLower.has(id.toLowerCase())))];

  return {
    handled: true,
    success: true,
    updatedCount: appliedCount,
    updatedCosCells,
    assignedAppIds: [...new Set(batchAssignedAppIds)],
    removedAppIds,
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
    const minCandidateRow = Math.max(13, lastFilledRow + 1);
    if (lastFilledRow < 12 || minCandidateRow > 110) {
      throw new Error(`No existing row for "${categoryName}" and no blank rows available in contractor section (rows 13-110)`);
    }
    const candidateBlank = byRow.get(minCandidateRow) || null;
    if (candidateBlank?.id && !String(candidateBlank.name || "").trim()) {
      sheetRow = minCandidateRow;
    } else {
      try {
        const [allocated] = await allocateSheetRowsAtomic(sbCtx, "outgoings", 1, minCandidateRow, 110);
        sheetRow = allocated;
      } catch {
        throw new Error(`No existing row for "${categoryName}" and no blank rows available in contractor section (rows 13-110)`);
      }
    }
    isNewVendor = true;
    const existingBlank = byRow.get(sheetRow) || null;
    const rawScalars = {};
    const { customFormulas, cellNotes: existingBlankNotes } = hydrateEntityFormulasAndNotes_(existingBlank || {}, {
      entityType: "outgoing_item",
      ymLookup: ymLookups.Outgoings,
    });
    const r0 = sheetRow - 1;
    applyNormalizedCellWrite_(rawScalars, customFormulas, "0", "Outgoings", r0, 0, sanitizeFormulaInput(String(categoryName || "")));
    applyNormalizedCellWrite_(rawScalars, customFormulas, "1", "Outgoings", r0, 1, sanitizeFormulaInput(String(vatCharged || "No")));
    applyNormalizedCellWrite_(rawScalars, customFormulas, "2", "Outgoings", r0, 2, "Next");
    applyNormalizedCellWrite_(rawScalars, customFormulas, "3", "Outgoings", r0, 3, "Next");
    applyNormalizedCellWrite_(rawScalars, customFormulas, "4", "Outgoings", r0, 4, "100%");
    applyNormalizedCellWrite_(rawScalars, customFormulas, "5", "Outgoings", r0, 5, "100%");
    const blankSplit = splitEntityFormulasAndNotes({
      entityType: "outgoing_item",
      record: {
        custom_formulas: customFormulas,
        cell_notes: existingBlankNotes,
        field_formulas: existingBlank?.field_formulas,
        field_notes: existingBlank?.field_notes,
      },
      tabName: "Outgoings",
      colToYm: ymLookups.Outgoings.colToYm,
    });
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
      cell_notes: existingBlankNotes,
      field_formulas: blankSplit.fieldFormulas,
      field_notes: blankSplit.fieldNotes,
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

  const matchedMonthly = resolveSemanticMonthlyColMap_(matchedItem, "monthly_ym_amounts", "monthly_amounts", ymLookups.Outgoings.ymToCol);
  const existingValue = parseNumericOrDefault_(matchedMonthly?.[String(colIdx)], 0);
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

  const monthlyMap = resolveSemanticMonthlyColMap_(matchedItem, "monthly_ym_amounts", "monthly_amounts", ymLookups.Outgoings.ymToCol);
  const { customFormulas, cellNotes: notesMap } = hydrateEntityFormulasAndNotes_(matchedItem, {
    entityType: "outgoing_item",
    ymLookup: ymLookups.Outgoings,
  });
  applyNormalizedCellWrite_(monthlyMap, customFormulas, String(colIdx), "Outgoings", sheetRow - 1, colIdx, newValue);
  if (newNote) notesMap[String(colIdx)] = newNote;
  else delete notesMap[String(colIdx)];

  const split = splitEntityFormulasAndNotes({
    entityType: "outgoing_item",
    record: {
      custom_formulas: customFormulas,
      cell_notes: notesMap,
      field_formulas: matchedItem.field_formulas,
      field_notes: matchedItem.field_notes,
    },
    tabName: "Outgoings",
    colToYm: ymLookups.Outgoings.colToYm,
  });

  const { error: updErr } = await supabase
    .from("pulse_outgoing_items")
    .update({
      monthly_amounts: monthlyMap,
      monthly_ym_amounts: mergePreservedOutOfWindowYmMap_(matchedItem.monthly_ym_amounts, convertColMapToYmMap(monthlyMap, ymLookups.Outgoings.colToYm), ymLookups.Outgoings.ymToCol),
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
    [{ outgoingItemId: matchedItem.id, rowNum: sheetRow, colIdx, noteStr: newNote, customFormula: "" }],
    headerRow
  );
  await recomputeMakingUpCosNotesForCols_(supabase, sbCtx, ymLookups, [colIdx]);
  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Outgoings", "OutgNotes"], {
    notesChangedTabs: ["Outgoings"],
    allowClearAllNotesTabs: !newNote ? ["Outgoings"] : [],
    skipPrimaryRelationalInputsSync: true,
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
      const parsedJobRow = job?.id ? parseValidSheetRow_(job.sheet_row_num) : null;
      if (job?.id && parsedJobRow !== null) {
        const targetOffset = !Number.isNaN(parsedRowNum) && parsedRowNum >= parsedJobRow
          ? parsedRowNum - parsedJobRow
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
      } else if (job?.id && parsedJobRow === null) {
        const { data: cands } = await fetchAllPagedRows(() =>
          supabase
            .from("pulse_job_invoices")
            .select("*")
            .eq("client_id", sbCtx.clientId)
            .eq("job_id", job.id)
            .eq("slot_index", parsedSlot - 1)
            .ilike("status", "%balance%")
            .order("id", { ascending: true })
        );
        const cleanSend = String(sendDate || "").trim().toLowerCase();
        invRow =
          (cands || []).find((cand) => (cleanSend ? String(cand.send_date || "").trim().toLowerCase() === cleanSend : false)) ||
          ((cands || []).length === 1 ? cands[0] : null);
      }
    }

    if (!invRow && !Number.isNaN(parsedRowNum) && parsedRowNum >= 2 && parsedSlot >= 1 && parsedSlot <= 3) {
      const { data: layoutInv } = await supabase
        .from("pulse_sheet_bridge_layout_map")
        .select("entity_id, parent_entity_id")
        .eq("client_id", sbCtx.clientId)
        .eq("tab_name", "Confirmed")
        .eq("entity_type", "job_invoice")
        .eq("sheet_row_num", parsedRowNum)
        .eq("slot_index", parsedSlot - 1)
        .maybeSingle();
      if (layoutInv?.entity_id) {
        const { data: dInv } = await supabase
          .from("pulse_job_invoices")
          .select("*")
          .eq("client_id", sbCtx.clientId)
          .eq("id", layoutInv.entity_id)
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
    }

    if (!invRow && parsedSlot >= 1 && parsedSlot <= 3) {
      const { data: partPaidInvs } = await fetchAllPagedRows(() =>
        supabase
          .from("pulse_job_invoices")
          .select("*")
          .eq("client_id", sbCtx.clientId)
          .eq("slot_index", parsedSlot - 1)
          .ilike("status", "%balance%")
          .order("id", { ascending: true })
      );
      const cleanSend = String(sendDate || "").trim().toLowerCase();
      const matched = (partPaidInvs || []).find((cand) =>
        cleanSend ? String(cand.send_date || "").trim().toLowerCase() === cleanSend : false
      ) || ((partPaidInvs || []).length === 1 ? partPaidInvs[0] : null);
      if (matched?.id && matched.job_id) {
        const { data: dJob } = await supabase
          .from("pulse_jobs")
          .select("*")
          .eq("client_id", sbCtx.clientId)
          .eq("id", matched.job_id)
          .maybeSingle();
        if (dJob?.id) {
          invRow = matched;
          job = dJob;
        }
      }
    }

    if (!invRow?.id || !job?.id) return { handled: false };
    const { parseConfirmedDate_ } = await import("./proactiveChecks.js");
    const parsedSendDate = parseConfirmedDate_(sendDate || invRow.send_date) || new Date();
    const newDaysToPay = Math.max(0, Math.round((parsedNewDate.getTime() - parsedSendDate.getTime()) / 86400000));
    const effectiveSlot = Number(invRow.slot_index || 0) + 1;
    const parsedJobRowFinal = parseValidSheetRow_(job.sheet_row_num);
    const effectiveRow =
      parsedJobRowFinal !== null
        ? parsedJobRowFinal + Number(invRow.row_offset || 0)
        : !Number.isNaN(parsedRowNum) && parsedRowNum >= 2
          ? parsedRowNum
          : null;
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
      allowClearAllNotesTabs: ["Confirmed"],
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
    if ((Number.isNaN(rowNum) || Number.isNaN(colIdx)) && appId) {
      const { data: ceRows } = await supabase
        .from("pulse_contractor_entries")
        .select("outgoing_item_id, period_ym, sheet_row_num, sheet_col_idx, status")
        .eq("client_id", sbCtx.clientId)
        .eq("external_app_id", String(appId).trim())
        .limit(20);
      const candidates = (ceRows || []).filter((r) => r?.outgoing_item_id);
      const ceMatch =
        (!Number.isNaN(rowNum) &&
          candidates.find((r) => Number(r.sheet_row_num) === rowNum && String(r.status || "").toLowerCase().includes("balance"))) ||
        (!Number.isNaN(rowNum) && candidates.find((r) => Number(r.sheet_row_num) === rowNum)) ||
        candidates.find((r) => String(r.status || "").toLowerCase().includes("balance")) ||
        candidates[0] ||
        null;
      if (ceMatch) {
        if (!resolvedUuid) resolvedUuid = ceMatch.outgoing_item_id;
        if (Number.isNaN(rowNum) && Number.isInteger(Number(ceMatch.sheet_row_num))) {
          rowNum = Number(ceMatch.sheet_row_num);
        }
        if (Number.isNaN(colIdx) && ceMatch.period_ym) {
          colIdx = resolveMonthlyColIdx_(ceMatch.period_ym, ymLookups.Outgoings.ymToCol);
        }
        if (Number.isNaN(colIdx) && Number.isInteger(Number(ceMatch.sheet_col_idx))) {
          colIdx = Number(ceMatch.sheet_col_idx);
        }
      }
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
    if (Number.isInteger(Number(item.sheet_row_num))) rowNum = Number(item.sheet_row_num);

    const headerRow = Array.isArray(bp?.values_grid?.[0]) ? bp.values_grid[0] : [];
    const { customFormulas: itemFormulas, cellNotes: notesMap } = hydrateEntityFormulasAndNotes_(item, {
      entityType: "outgoing_item",
      ymLookup: ymLookups.Outgoings,
    });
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
      record: {
        custom_formulas: itemFormulas,
        cell_notes: notesMap,
        field_formulas: item.field_formulas,
        field_notes: item.field_notes,
      },
      tabName: "Outgoings",
      colToYm: ymLookups.Outgoings.colToYm,
    });

    const { error: updErr } = await supabase
      .from("pulse_outgoing_items")
      .update({
        cell_notes: notesMap,
        custom_formulas: itemFormulas,
        field_formulas: split.fieldFormulas,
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
        [{ outgoingItemId: item.id, rowNum, colIdx, noteStr: updatedNote, customFormula: "" }],
        headerRow
      );
    }

    await commitDirectRelationalProjectionToEngine_(sbCtx, ["Outgoings", "OutgNotes"], {
      notesChangedTabs: ["Outgoings"],
      allowClearAllNotesTabs: ["Outgoings"],
      skipPrimaryRelationalInputsSync: true,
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
    getLiveClientTabGrid_(sbCtx, "Outgoings", { includeNotes: true }),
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
    const { data: jnls } = await fetchAllPagedRows(() =>
      supabase
        .from("accounting_direct_costs")
        .select("account_name, description, vat_amount")
        .eq("client_id", sbCtx.clientId)
        .order("id", { ascending: true })
    );
    const matchingTxns = (jnls || []).filter((r) => {
      const acc = String(r.account_name || "").replace(/^\d+\s*[-–]\s*/, "").trim().toLowerCase();
      const desc = String(r.description || "").toLowerCase();
      return acc === normClean || acc.includes(normClean) || desc.includes(normClean);
    });
    if (matchingTxns.length > 0) {
      const hasVat = matchingTxns.some((r) => Math.abs(Number(r.vat_amount) || 0) > 0.001);
      vatSetting = hasVat ? "Yes" : "No";
    }
  }

  let computedPL = null;
  const outHeaders = prefetched?.outHeaders || bp?.values_grid?.[0] || [];
  let templateRow = Array.isArray(prefetched?.templateRow) && prefetched.templateRow.length > 0 ? prefetched.templateRow : null;
  if (!templateRow) {
    const hasBpFormulas =
      Array.isArray(bp?.formulas_grid?.[125]) &&
      bp.formulas_grid[125].some((v) => typeof v === "string" && v.trim().startsWith("="));
    if (hasBpFormulas) {
      templateRow = bp.formulas_grid[125];
    } else {
      const r126Formulas = rowMap.get(126)?.custom_formulas && typeof rowMap.get(126).custom_formulas === "object"
        ? rowMap.get(126).custom_formulas
        : {};
      templateRow = new Array(50).fill("");
      for (const [k, v] of Object.entries(r126Formulas)) {
        const ci = parseInt(k, 10);
        if (Number.isInteger(ci) && ci >= 0 && ci < 60 && typeof v === "string" && v.trim().startsWith("=")) {
          templateRow[ci] = v;
        }
      }
      if (!String(templateRow[19] || "").trim().startsWith("=")) templateRow[19] = "=SUM(G126:R126)";
      if (!String(templateRow[34] || "").trim().startsWith("=")) templateRow[34] = "=SUM(V126:AG126)";
      if (!String(templateRow[49] || "").trim().startsWith("=")) templateRow[49] = "=SUM(AK126:AV126)";
    }
  }
  if (masterSheetId && Array.isArray(outHeaders) && outHeaders.length > 0 && Array.isArray(templateRow)) {
    let plAppRows = prefetched?.plAppRows ?? null;
    let plCompRows = prefetched?.plCompRows ?? null;
    if ((plAppRows === null || plCompRows === null) && resolvedMasterCtx?.masterMode === "supabase") {
      if (resolvedMasterCtx.masterComputeMode === "native") {
        try {
          const { loadPersistedOrEvaluateMasterComparisonTab } = await import("./nativeMasterComparisonService.js");
          if (plCompRows === null) {
            const plCompNat = await loadPersistedOrEvaluateMasterComparisonTab(resolvedMasterCtx, "PLComp").catch(() => null);
            if (Array.isArray(plCompNat) && plCompNat.length > 0) plCompRows = plCompNat;
          }
        } catch { }
      }
      if (plAppRows === null) {
        try {
          const { preloadClientRelationalMasterBundle, buildBaseRawMasterTabsFromBundle } = await import("./relationalMasterService.js");
          const mBundle = await preloadClientRelationalMasterBundle(resolvedMasterCtx, { source: "db", tabs: ["PLFromApp"] });
          const rawTabs = mBundle ? buildBaseRawMasterTabsFromBundle(mBundle, ["PLFromApp"]) : null;
          if (Array.isArray(rawTabs?.PLFromApp) && rawTabs.PLFromApp.length > 0) {
            plAppRows = rawTabs.PLFromApp;
          }
        } catch { }
      }
      if ((plAppRows === null || plCompRows === null) && !resolvedMasterCtx.gridStorageRetired) {
        const [plAppRec, plCompRec] = await Promise.all([
          plAppRows === null ? getOrLoadVirtualTabGrid_(resolvedMasterCtx, "master", "PLFromApp").catch(() => null) : null,
          plCompRows === null ? getOrLoadVirtualTabGrid_(resolvedMasterCtx, "master", "PLComp").catch(() => null) : null,
        ]);
        if (plAppRows === null) plAppRows = plAppRec?.values_grid || [];
        if (plCompRows === null) plCompRows = plCompRec?.values_grid || [];
      }
      if (plAppRows === null) plAppRows = [];
      if (plCompRows === null) plCompRows = [];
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
  const { customFormulas: existingFormulas, cellNotes: existingNotes } = hydrateEntityFormulasAndNotes_(existingRow || {}, {
    entityType: "outgoing_item",
    ymLookup: ymLookups.Outgoings,
  });
  const customFormulas = {};
  const monthlyAmounts = {};
  const fyTotals = existingRow?.fy_totals && typeof existingRow.fy_totals === "object" ? { ...existingRow.fy_totals } : {};
  const OUTG_FY_COL_TO_IDX = { 19: "1", 34: "2", 49: "3" };

  const metaCells = [sanitizeFormulaInput(cleanName), vatSetting, "Curr", "Curr", isDeliveryExpense ? "100%" : "0%", "100%"];
  metaCells.forEach((v, c) => {
    applyNormalizedCellWrite_(rawScalars, customFormulas, String(c), "Outgoings", r0, c, v);
  });
  if (computedPL && Array.isArray(computedPL.rowValues)) {
    for (let i = 0; i < computedPL.rowValues.length; i++) {
      const c = 6 + i;
      const val = computedPL.rowValues[i];
      if (OUTGOINGS_MONTHLY_COL_SET.has(c)) {
        applyNormalizedCellWrite_(monthlyAmounts, customFormulas, String(c), "Outgoings", r0, c, val);
      } else if (OUTG_FY_COL_TO_IDX[c]) {
        const fyKey = OUTG_FY_COL_TO_IDX[c];
        if (typeof val === "string" && val.trim().startsWith("=")) {
          customFormulas[String(c)] = val.trim();
          delete customFormulas[`fg:${c}`];
        } else if (val !== "" && val !== null && val !== undefined) {
          fyTotals[fyKey] = val;
        }
      }
    }
  }

  for (const [fKey, fVal] of Object.entries(existingFormulas)) {
    if (!Object.prototype.hasOwnProperty.call(customFormulas, fKey)) {
      const colIdxNum = parseInt(fKey.replace(/^fg:/, ""), 10);
      if (!OUTGOINGS_MONTHLY_COL_SET.has(colIdxNum) && colIdxNum > 5 && !OUTG_FY_COL_TO_IDX[colIdxNum]) {
        customFormulas[fKey] = fVal;
      }
    }
  }

  const split = splitEntityFormulasAndNotes({
    entityType: "outgoing_item",
    record: {
      custom_formulas: customFormulas,
      cell_notes: existingNotes,
      field_formulas: existingRow?.field_formulas,
      field_notes: existingRow?.field_notes,
    },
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
    fy_totals: fyTotals,
    raw_scalars: rawScalars,
    custom_formulas: customFormulas,
    cell_notes: existingNotes,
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
    deferBackgroundRecompute: resolvedMasterCtx?.masterMode === "supabase",
    skipPrimaryRelationalInputsSync: true,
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

  const targetTab = String(tabName || "Confirmed").trim();
  if (targetTab !== "Confirmed" && targetTab !== "Pipeline") return { handled: false };

  const supabase = getSupabaseAdmin();
  const tabType = targetTab === "Pipeline" ? "pipeline" : "confirmed";
  const cleanTargetRef = String(invoiceRef || "").trim().toLowerCase();
  const parsedRowNum = rowNum ? parseInt(rowNum, 10) : null;

  const [{ data: tabJobs, error: jErr }, { data: invs, error: iErr }] = await Promise.all([
    fetchAllPagedRows(() =>
      supabase
        .from("pulse_jobs")
        .select("id, tab_type, sheet_row_num, customer_name, job_name, project_code")
        .eq("client_id", sbCtx.clientId)
        .eq("tab_type", tabType)
        .order("id", { ascending: true })
    ),
    fetchAllPagedRows(() =>
      supabase
        .from("pulse_job_invoices")
        .select("*")
        .eq("client_id", sbCtx.clientId)
        .order("id", { ascending: true })
    ),
  ]);
  if (jErr || iErr) return { handled: false };

  const jobById = new Map((tabJobs || []).map((j) => [j.id, j]));
  const rowOfCand = (inv) => {
    const pRow = parseValidSheetRow_(jobById.get(inv.job_id)?.sheet_row_num);
    return pRow !== null ? pRow + Number(inv.row_offset || 0) : null;
  };
  const candidates = (invs || [])
    .filter((inv) => jobById.has(inv.job_id) && String(inv.invoice_ref || "").trim().toLowerCase() === cleanTargetRef)
    .sort((a, b) => {
      const ra = rowOfCand(a) ?? 999999;
      const rb = rowOfCand(b) ?? 999999;
      if (ra !== rb) return ra - rb;
      return Number(a.slot_index || 0) - Number(b.slot_index || 0);
    });
  let matched = null;
  if (invoiceUuid) matched = candidates.find((c) => c.id === invoiceUuid) || null;
  if (!matched && jobUuid) matched = candidates.find((c) => c.job_id === jobUuid) || null;
  if (!matched && parsedRowNum && !Number.isNaN(parsedRowNum)) {
    matched = candidates.find((c) => rowOfCand(c) === parsedRowNum) || null;
    if (!matched) {
      let bestDist = Infinity;
      for (const c of candidates) {
        const cr = rowOfCand(c);
        if (cr === null) continue;
        const dist = Math.abs(cr - parsedRowNum);
        if (dist <= 35 && dist < bestDist) {
          bestDist = dist;
          matched = c;
        }
      }
    }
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
  const parentRow = parseValidSheetRow_(job.sheet_row_num);
  const liveRowNum = parentRow !== null ? parentRow + Number(matched.row_offset || 0) : null;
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
      rowShifted: Boolean(parsedRowNum && liveRowNum !== null && liveRowNum !== parsedRowNum),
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
      fetchAllPagedRows(() =>
        supabase
          .from("pulse_jobs")
          .select("id, sheet_row_num, customer_name, job_name, project_code")
          .eq("client_id", sbCtx.clientId)
          .eq("tab_type", "confirmed")
          .order("id", { ascending: true })
      ),
      fetchAllPagedRows(() =>
        supabase
          .from("pulse_job_expenses")
          .select("*")
          .eq("client_id", sbCtx.clientId)
          .order("id", { ascending: true })
      ),
    ]);
    const jobById = new Map((confJobs || []).map((j) => [j.id, j]));
    const rowOfCand = (exp) => {
      const pRow = parseValidSheetRow_(jobById.get(exp.job_id)?.sheet_row_num);
      return pRow !== null ? pRow + Number(exp.row_offset || 0) : null;
    };
    const candidates = (exps || [])
      .filter((e) => jobById.has(e.job_id) && String(e.external_app_id || "").trim().toLowerCase() === cleanTargetRef)
      .sort((a, b) => {
        const ra = rowOfCand(a) ?? 999999;
        const rb = rowOfCand(b) ?? 999999;
        if (ra !== rb) return ra - rb;
        return Number(a.slot_index || 0) - Number(b.slot_index || 0);
      });
    let matched = null;
    if (parsedRowNum && !Number.isNaN(parsedRowNum)) {
      matched = candidates.find((c) => rowOfCand(c) === parsedRowNum) || null;
      if (!matched) {
        let bestDist = Infinity;
        for (const c of candidates) {
          const cr = rowOfCand(c);
          if (cr === null) continue;
          const dist = Math.abs(cr - parsedRowNum);
          if (dist <= 35 && dist < bestDist) {
            bestDist = dist;
            matched = c;
          }
        }
      }
    }
    if (!matched) matched = candidates[0] || null;
    if (matched) {
      const job = jobById.get(matched.job_id);
      const parentRow = parseValidSheetRow_(job.sheet_row_num);
      const liveRowNum = parentRow !== null ? parentRow + Number(matched.row_offset || 0) : null;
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
          rowShifted: Boolean(parsedRowNum && liveRowNum !== null && liveRowNum !== parsedRowNum),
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
    const fieldNotes = item.field_notes && typeof item.field_notes === "object" ? item.field_notes : {};
    const cellNotes = item.cell_notes && typeof item.cell_notes === "object" ? item.cell_notes : {};
    const colSet = new Set(OUTGOINGS_MONTHLY_COL_SET);
    for (const colStr of Object.keys(cellNotes)) {
      const ci = parseInt(colStr, 10);
      if (!Number.isNaN(ci) && ci >= 6) colSet.add(ci);
    }
    for (const ymKey of Object.keys(fieldNotes)) {
      const cleanYm = ymKey.startsWith("ym:") ? ymKey.slice(3) : ymKey;
      const ci = ymLookups.Outgoings.ymToCol.get(cleanYm);
      if (Number.isInteger(ci) && ci >= 6) colSet.add(ci);
    }
    const sortedCols = Array.from(colSet).sort((a, b) => a - b);
    for (const colIdx of sortedCols) {
      const ym = ymLookups.Outgoings.colToYm.get(colIdx) || "";
      const note = (ym && (fieldNotes[`ym:${ym}`] || fieldNotes[ym])) || cellNotes[String(colIdx)] || "";
      if (!note || !/\{app\s*id:/i.test(String(note))) continue;
      const parts = parseOutgoingsNotePartsLocal_(note);
      const matchedBlock = parts.blocks.find((b) => String(b.appId || "").trim().toLowerCase() === cleanTargetRef);
      if (matchedBlock) {
        const remainingBlocks = parts.blocks.filter((b) => String(b.appId || "").trim().toLowerCase() !== cleanTargetRef);
        const colLetter = colIdxToLetter_(colIdx);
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

export async function ensureNbToFindRowDirect_(supabase, sbCtx) {
  const { data: inserted, error } = await supabase
    .from("pulse_nb_to_find")
    .insert({
      client_id: sbCtx.clientId,
      client_name: sbCtx.clientName,
      use_targets: "No",
      use_budget_for_targets: "No",
      direct_costs_pct: "0%",
      manual_revenue_targets: {},
      manual_direct_costs: {},
      total_income_targets: {},
      budget_targets: {},
      dc_calc_row: {},
      use_nb_flags: {},
      ym_manual_revenue_targets: {},
      ym_manual_direct_costs: {},
      ym_total_income_targets: {},
      ym_budget_targets: {},
      ym_use_nb_flags: {},
      reconciled_rollups: {},
      salaries_rollups: {},
      outgoings_rollups: {},
      budget_rollups: {},
      raw_cells: {},
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    })
    .select("*")
    .single();
  if (error) throw new Error(`Failed initializing NBtoFind record: ${error.message}`);
  return inserted;
}

async function resolveNbtfYmLookupWithFyFallback_(sbCtx, supabase, ymLookups) {
  const ymToCol = new Map(ymLookups?.NBtoFind?.ymToCol || []);
  const colToYm = new Map(ymLookups?.NBtoFind?.colToYm || []);
  if ((ymToCol.size < 36 || colToYm.size < 36) && sbCtx?.clientId) {
    try {
      const {
        loadTenantKeyInfo,
        computeFyCalendar,
        MONTHLY_36_BAND_COLS,
        ymToMonthlyTabColIdx,
        monthlyTabColIdxToYm,
      } = await import("./tenantKeyInfoService.js");
      const tki = await loadTenantKeyInfo(sbCtx.clientId, { supabase });
      const fyCal = tki?.fyCalendar || (tki?.fy_start_date ? computeFyCalendar(tki.fy_start_date) : null);
      if (fyCal?.months?.length) {
        for (const m of fyCal.months) {
          if (!m?.ym) continue;
          const colIdx = ymToMonthlyTabColIdx(m.ym, fyCal);
          if (colIdx >= 0 && !ymToCol.has(m.ym)) {
            ymToCol.set(m.ym, colIdx);
          }
        }
        for (const colIdx of MONTHLY_36_BAND_COLS) {
          const ym = monthlyTabColIdxToYm(colIdx, fyCal);
          if (ym && !colToYm.has(colIdx)) {
            colToYm.set(colIdx, ym);
          }
        }
      }
    } catch { }
  }
  return { ymToCol, colToYm };
}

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
  let { data: existing, error: fetchErr } = await supabase
    .from("pulse_nb_to_find")
    .select("*")
    .eq("client_id", sbCtx.clientId)
    .maybeSingle();
  if (fetchErr) throw new Error(`Failed loading NBtoFind record: ${fetchErr.message}`);
  if (!existing?.id) {
    existing = await ensureNbToFindRowDirect_(supabase, sbCtx);
  }

  const ymLookups = await loadClientYmLookups_(sbCtx, supabase).catch(() => null);
  const { ymToCol: nbtfYmToCol, colToYm: nbtfColToYm } = await resolveNbtfYmLookupWithFyFallback_(
    sbCtx,
    supabase,
    ymLookups
  );
  const rawCells = existing.raw_cells && typeof existing.raw_cells === "object" ? { ...existing.raw_cells } : {};
  const { customFormulas, cellNotes } = hydrateEntityFormulasAndNotes_(existing, {
    entityType: "nb_to_find",
    ymLookup: { ymToCol: nbtfYmToCol, colToYm: nbtfColToYm },
  });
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

  const splitNb = splitEntityFormulasAndNotes({
    entityType: "nb_to_find",
    record: {
      custom_formulas: customFormulas,
      cell_notes: cellNotes,
      field_formulas: existing.field_formulas,
      field_notes: existing.field_notes,
    },
    tabName: "NBtoFind",
    colToYm: nbtfColToYm,
  });

  const { error } = await supabase
    .from("pulse_nb_to_find")
    .update({
      use_targets: nextUseTargets,
      use_budget_for_targets: nextUseBudget,
      direct_costs_pct: nextDcPct,
      raw_cells: rawCells,
      custom_formulas: customFormulas,
      cell_notes: cellNotes,
      field_formulas: splitNb.fieldFormulas,
      field_notes: splitNb.fieldNotes,
    })
    .eq("id", existing.id);
  if (error) throw new Error(`Failed updating NBtoFind settings: ${error.message}`);

  await commitDirectRelationalProjectionToEngine_(sbCtx, ["NBtoFind"], { skipPrimaryRelationalInputsSync: true });
  return { handled: true, success: true, updated };
}

export async function saveNBToFindMonthlyValuesDirect({
  clientName,
  clientSheetId,
  sheetRow,
  fieldKey = null,
  monthlyValues,
  cellNotes,
  confirmFormulaOverride = false,
  isSysAdmin = false,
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
  let [{ data: existing, error: fetchErr }, ymLookups] = await Promise.all([
    supabase
      .from("pulse_nb_to_find")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .maybeSingle(),
    loadClientYmLookups_(sbCtx, supabase).catch(() => null),
  ]);
  if (fetchErr) throw new Error(`Failed loading NBtoFind record: ${fetchErr.message}`);
  if (!existing?.id) {
    existing = await ensureNbToFindRowDirect_(supabase, sbCtx);
  }

  const { ymToCol: nbtfYmToCol, colToYm: nbtfColToYm } = await resolveNbtfYmLookupWithFyFallback_(
    sbCtx,
    supabase,
    ymLookups
  );

  const rawCells = existing.raw_cells && typeof existing.raw_cells === "object" ? { ...existing.raw_cells } : {};
  const { customFormulas, cellNotes: notesMap } = hydrateEntityFormulasAndNotes_(existing, {
    entityType: "nb_to_find",
    ymLookup: { ymToCol: nbtfYmToCol, colToYm: nbtfColToYm },
  });

  const revTargets = resolveSemanticMonthlyColMap_(existing, "ym_manual_revenue_targets", "manual_revenue_targets", nbtfYmToCol);
  const manualDc = resolveSemanticMonthlyColMap_(existing, "ym_manual_direct_costs", "manual_direct_costs", nbtfYmToCol);
  const incTargets = resolveSemanticMonthlyColMap_(existing, "ym_total_income_targets", "total_income_targets", nbtfYmToCol);
  const useNbFlags = resolveSemanticMonthlyColMap_(existing, "ym_use_nb_flags", "use_nb_flags", nbtfYmToCol);

  const r0 = rowNum - 1;
  let updated = 0;
  let notesUpdated = 0;

  const targetMonthlyObjPre =
    rowNum === 3 ? revTargets : rowNum === 5 ? manualDc : rowNum === 10 ? incTargets : useNbFlags;
  const nbEdits = [];
  if (monthlyValues && typeof monthlyValues === "object") {
    for (const [colOrYm, val] of Object.entries(monthlyValues)) {
      const colIdx = resolveMonthlyColIdx_(colOrYm, nbtfYmToCol);
      if (Number.isNaN(colIdx) || !NBTF_MONTHLY_COL_SET.has(colIdx)) continue;
      const cleanVal =
        rowNum === 25
          ? (String(val ?? "").trim().toLowerCase() === "no" ? "No" : "Yes")
          : sanitizeFormulaInput(String(val ?? "").trim());
      nbEdits.push({
        rowNum,
        colIdx0: colIdx,
        colLetter: colIdxToLetter_(colIdx),
        fieldName: `NB to find row ${rowNum} (${nbtfColToYm.get(colIdx) || colIdxToLetter_(colIdx)})`,
        existingFormula: customFormulas[`${r0}:${colIdx}`] || "",
        incomingVal: cleanVal,
        existingVal: targetMonthlyObjPre[String(colIdx)] ?? rawCells[`${r0}:${colIdx}`] ?? "",
      });
    }
  }
  const { conflicts: formulaConflicts, overridesToRecord, warningResponse } =
    detectNonJobExternalFormulaConflicts_({
      tabName: "NBtoFind",
      edits: nbEdits,
      isSysAdmin,
    });
  if (formulaConflicts.length > 0 && !confirmFormulaOverride) {
    return warningResponse;
  }

  if (monthlyValues && typeof monthlyValues === "object") {
    for (const [colOrYm, val] of Object.entries(monthlyValues)) {
      const colIdx = resolveMonthlyColIdx_(colOrYm, nbtfYmToCol);
      if (Number.isNaN(colIdx) || !NBTF_MONTHLY_COL_SET.has(colIdx)) continue;
      const cleanVal =
        rowNum === 25
          ? (String(val ?? "").trim().toLowerCase() === "no" ? "No" : "Yes")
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
    record: {
      custom_formulas: customFormulas,
      cell_notes: notesMap,
      field_formulas: existing.field_formulas,
      field_notes: existing.field_notes,
    },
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

  if (formulaConflicts.length > 0 && confirmFormulaOverride) {
    await recordNonJobFormulaOverrides_(supabase, sbCtx.clientId, "NBtoFind", overridesToRecord);
  }

  await commitDirectRelationalProjectionToEngine_(sbCtx, ["NBtoFind"], {
    notesChangedTabs: notesUpdated > 0 ? ["NBtoFind"] : [],
    allowClearAllNotesTabs:
      notesUpdated > 0 && Object.values(cellNotes || {}).some((v) => !String(v ?? "")) ? ["NBtoFind"] : [],
    skipPrimaryRelationalInputsSync: true,
  });
  return { handled: true, success: true, sheetRow: rowNum, updated };
}

// ============================================================================
// CASH & BANK BREAKDOWNS DIRECT WRITERS
// ============================================================================

/**
 * Shared helper for `saveCashBatchDirect` & `saveCashflowReconCellsDirect` that indexes
 * `pulse_cash_adjustments` semantic-first (`section_key` + `period_ym` + `semantic_line_key`)
 * and flushes deletes/upserts/inserts safely both before and after Migration 0029.
 */
export async function createCashAdjustmentBatchWriter_({
  supabase,
  sbCtx,
  existingRows = [],
  cashValuesGrid = [],
}) {
  const [
    { checkPhase8efSchemaStatus },
    { checkPhase9FoundationSchemaStatus, computeFyCalendar, loadTenantKeyInfo, cashColIdxToYm },
    { compileA1FormulaToSemantic },
    { isCanonicalCashBlueprintFormula },
  ] = await Promise.all([
    import("./phase8BridgeLayoutService.js"),
    import("./tenantKeyInfoService.js"),
    import("./semanticFormulaService.js"),
    import("./calcEngine/statementsCalc.js"),
  ]);
  const [schema8ef, schema9] = await Promise.all([
    checkPhase8efSchemaStatus(),
    checkPhase9FoundationSchemaStatus({ supabase }),
  ]);
  const cashReady = Boolean(schema8ef?.cashReady);
  const cashSemanticReady = Boolean(schema9?.cashSemanticFormulaReady);
  const headerRow = Array.isArray(cashValuesGrid?.[0]) ? cashValuesGrid[0] : [];

  let fyCalendar = null;
  if (headerRow[1]) {
    try {
      fyCalendar = computeFyCalendar(headerRow[1]);
    } catch {
      fyCalendar = null;
    }
  }
  if (!fyCalendar && sbCtx?.clientId) {
    try {
      const tki = await loadTenantKeyInfo(sbCtx.clientId, { supabase });
      fyCalendar = tki?.fyCalendar || (tki?.fy_start_date ? computeFyCalendar(tki.fy_start_date) : null);
    } catch {
      fyCalendar = null;
    }
  }

  const compileCashSemanticFormula = (formulaStr, rowNum, colIdx) => {
    if (!cashSemanticReady) return "";
    const f = String(formulaStr || "").trim();
    if (!f.startsWith("=") || f.toUpperCase().includes("IMPORTRANGE") || isCanonicalCashBlueprintFormula(f, rowNum) || !fyCalendar) {
      return "";
    }
    const comp = compileA1FormulaToSemantic(f, {
      contextTab: "Cash",
      fyCalendar,
      rowIndex1: rowNum || null,
      colIndex0: Number.isInteger(Number(colIdx)) ? Number(colIdx) : null,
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
      return comp.semanticFormula;
    }
    return "";
  };

  const semKeyOf = (r) => {
    const sk = r.section_key || (Number(r.sheet_row_num || 0) >= 43 ? "secondary" : "primary");
    const ym = String(r.period_ym || "").trim() || `col_${r.sheet_col_idx ?? 0}`;
    const slk = String(r.semantic_line_key || r.line_key || "").trim() || `row_${r.sheet_row_num ?? r.id ?? 0}`;
    return `${sk}::${ym}::${slk}`;
  };

  const existingBySem = new Map();
  const existingByCoord = new Map();
  for (const row of existingRows || []) {
    existingBySem.set(semKeyOf(row), row);
    if (row.sheet_row_num != null && row.sheet_col_idx != null) {
      existingByCoord.set(`${row.sheet_row_num}:${row.sheet_col_idx}`, row);
    }
  }

  const pendingByKey = new Map();
  const getOrInitAdj = (rowNum, colIdx) => {
    const key = `${rowNum}:${colIdx}`;
    if (pendingByKey.has(key)) return pendingByKey.get(key);
    const derivedYm = parseHeaderYearMonth_(headerRow[colIdx]) || cashColIdxToYm(colIdx, fyCalendar);
    const derivedLineKey = String(cashValuesGrid[rowNum - 1]?.[0] ?? "").trim();
    const sem = buildCashSemanticKeys_({ rowNum, colIdx, lineKey: derivedLineKey, periodYm: derivedYm });
    const sk = `${sem.section_key}::${sem.period_ym}::${sem.semantic_line_key}`;
    const ex = existingBySem.get(sk) || existingByCoord.get(key);
    const entry = ex
      ? {
        ...ex,
        sheet_row_num: rowNum,
        sheet_col_idx: colIdx,
        period_ym: sem.period_ym,
        ...(derivedLineKey ? { line_key: derivedLineKey } : {}),
        ...(cashReady ? { section_key: sem.section_key, semantic_line_key: ex.semantic_line_key || sem.semantic_line_key } : {}),
        ...(cashSemanticReady ? { semantic_formula: ex.semantic_formula ?? "" } : {}),
      }
      : {
        client_id: sbCtx.clientId,
        client_name: sbCtx.clientName,
        sheet_row_num: rowNum,
        sheet_col_idx: colIdx,
        period_ym: sem.period_ym,
        line_key: derivedLineKey,
        ...(cashReady ? { section_key: sem.section_key, semantic_line_key: sem.semantic_line_key } : {}),
        numeric_value: null,
        raw_value: null,
        formula: "",
        ...(cashSemanticReady ? { semantic_formula: "" } : {}),
        cell_note: "",
      };
    if (!cashReady) {
      delete entry.section_key;
      delete entry.semantic_line_key;
    }
    if (!cashSemanticReady) {
      delete entry.semantic_formula;
    }
    pendingByKey.set(key, entry);
    return entry;
  };

  const CASH_USER_ADJ_ROWS_FLUSH = new Set([7, 9, 11, 13, 15, 17, 20, 22, 25, 27, 29, 30, 36]);
  const flush = async () => {
    const toDeleteIds = [];
    const toUpsert = [];
    const toInsert = [];
    for (const rec of pendingByKey.values()) {
      const { _preserveTombstone, ...cleanRec } = rec;
      const hasVal = cleanRec.raw_value !== null && cleanRec.raw_value !== "" && cleanRec.raw_value !== undefined;
      const hasForm = Boolean(cleanRec.formula);
      const hasNote = Boolean(cleanRec.cell_note);
      const isClearedCoreTombstone =
        Boolean(_preserveTombstone) ||
        (!CASH_USER_ADJ_ROWS_FLUSH.has(Number(cleanRec.sheet_row_num)) &&
          cleanRec.raw_value === "" &&
          !hasForm);
      if (!hasVal && !hasForm && !hasNote && !isClearedCoreTombstone) {
        if (cleanRec.id) toDeleteIds.push(cleanRec.id);
      } else if (cleanRec.id) {
        toUpsert.push(cleanRec);
      } else {
        toInsert.push(cleanRec);
      }
    }
    if (toDeleteIds.length > 0) {
      const { error } = await supabase
        .from("pulse_cash_adjustments")
        .delete()
        .eq("client_id", sbCtx.clientId)
        .in("id", toDeleteIds);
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
  };

  return { getOrInitAdj, flush, compileCashSemanticFormula, cashSemanticReady, fyCalendar, cashColIdxToYm };
}

export async function saveCashBatchDirect({
  clientName,
  clientSheetId,
  updates = [],
  cellNotes = [],
  isAdmin = true,
  isSysAdmin = null,
  confirmFormulaOverride = false,
  preserveBankBreakdown = false,
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "inputs")) return { handled: false };

  if ((!Array.isArray(updates) || updates.length === 0) && (!Array.isArray(cellNotes) || cellNotes.length === 0)) {
    return { handled: true, success: true, savedValuesCount: 0, savedNotesCount: 0, clientName: sbCtx.clientName };
  }

  const supabase = getSupabaseAdmin();
  const [bpResp, adjRows] = await Promise.all([
    getLiveClientTabGrid_(sbCtx, "Cash"),
    (async () => {
      const all = [];
      for (let from = 0; ; from += 1000) {
        const { data, error } = await supabase
          .from("pulse_cash_adjustments")
          .select("*")
          .eq("client_id", sbCtx.clientId)
          .order("id", { ascending: true })
          .range(from, from + 999);
        if (error) throw new Error(`Failed loading Cash adjustments: ${error.message}`);
        if (Array.isArray(data) && data.length > 0) all.push(...data);
        if (!Array.isArray(data) || data.length < 1000) break;
      }
      return all;
    })(),
  ]);
  const adjResp = { data: adjRows, error: null };

  const cashVGrid = Array.isArray(bpResp?.data?.values_grid) ? bpResp.data.values_grid : [];
  const headerRow = Array.isArray(cashVGrid[0]) ? cashVGrid[0] : [];
  const headerColMap = parseMonthlyHeaderColMap_(headerRow);
  const rowByLineKey = new Map();
  for (let r = 1; r < cashVGrid.length; r++) {
    const label = String(cashVGrid[r]?.[0] ?? "").trim().toLowerCase();
    if (!label) continue;
    const rowNum1 = r + 1;
    const tblPrefix = rowNum1 >= 43 ? "t2:" : "t1:";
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
    if (!Number.isInteger(rowNum) || rowNum < 1 || rowNum > 500 || !Number.isInteger(colIdx) || colIdx < 1 || colIdx > 36) {
      continue;
    }
    validNotes.push({ rowNum, colIdx, note: String(cn?.note ?? "") });
  }

  if (validValues.length === 0 && validNotes.length === 0) {
    return { handled: true, success: true, savedValuesCount: 0, savedNotesCount: 0, clientName: sbCtx.clientName };
  }

  const adjByCoord = new Map(
    (adjResp.data || [])
      .filter((a) => a.sheet_row_num != null && a.sheet_col_idx != null)
      .map((a) => [`${a.sheet_row_num}:${a.sheet_col_idx}`, a])
  );
  const cashEdits = validValues.map((vItem) => {
    const existingAdj = adjByCoord.get(`${vItem.rowNum}:${vItem.colIdx}`);
    const rowLabel = String(cashVGrid[vItem.rowNum - 1]?.[0] ?? "").trim() || `Cash row ${vItem.rowNum}`;
    return {
      rowNum: vItem.rowNum,
      colIdx0: vItem.colIdx,
      colLetter: colIdxToLetter_(vItem.colIdx),
      fieldName: `${rowLabel} (${colIdxToLetter_(vItem.colIdx)})`,
      existingFormula: existingAdj?.formula || "",
      incomingVal: vItem.value,
      existingVal: existingAdj?.numeric_value ?? existingAdj?.raw_value ?? cashVGrid[vItem.rowNum - 1]?.[vItem.colIdx] ?? "",
    };
  });
  const effectiveSysAdmin = isSysAdmin !== null && isSysAdmin !== undefined ? Boolean(isSysAdmin) : Boolean(isAdmin);
  const { conflicts: formulaConflicts, overridesToRecord, warningResponse } =
    detectNonJobExternalFormulaConflicts_({
      tabName: "Cash",
      edits: cashEdits,
      isSysAdmin: effectiveSysAdmin,
    });
  if (formulaConflicts.length > 0 && !confirmFormulaOverride) {
    return warningResponse;
  }

  const { getOrInitAdj, flush, compileCashSemanticFormula, cashSemanticReady, fyCalendar, cashColIdxToYm } = await createCashAdjustmentBatchWriter_({
    supabase,
    sbCtx,
    existingRows: adjResp.data || [],
    cashValuesGrid: cashVGrid,
  });

  const CASH_USER_ADJ_ROWS = new Set([7, 9, 11, 13, 15, 17, 20, 22, 25, 27, 29, 30, 36]);
  for (const vItem of validValues) {
    const rec = getOrInitAdj(vItem.rowNum, vItem.colIdx);
    const tmpValObj = {};
    const tmpFormObj = {};
    const norm = applyNormalizedCellWrite_(tmpValObj, tmpFormObj, "v", "Cash", vItem.rowNum - 1, vItem.colIdx, vItem.value, { preserveFormulaEscape: true });
    if (norm.formula) {
      delete rec._preserveTombstone;
      rec.formula = norm.formula;
      if (cashSemanticReady) {
        rec.semantic_formula = compileCashSemanticFormula(norm.formula, vItem.rowNum, vItem.colIdx);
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
      const isClearedCoreRow = norm.value === "" && !CASH_USER_ADJ_ROWS.has(vItem.rowNum);
      if (isClearedCoreRow) {
        rec._preserveTombstone = true;
        rec.raw_value = "";
      } else {
        delete rec._preserveTombstone;
        rec.raw_value = norm.value === "" ? null : norm.value;
      }
      rec.numeric_value = norm.value === "" ? null : parseNullableNumeric_(norm.value);
    }
  }

  for (const nItem of validNotes) {
    const rec = getOrInitAdj(nItem.rowNum, nItem.colIdx);
    rec.cell_note = nItem.note;
  }

  await flush();

  if (formulaConflicts.length > 0 && confirmFormulaOverride) {
    await recordNonJobFormulaOverrides_(supabase, sbCtx.clientId, "Cash", overridesToRecord);
  }

  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Cash"], {
    notesChangedTabs: validNotes.length > 0 ? ["Cash"] : [],
    allowClearAllNotesTabs: validNotes.some((n) => !n.note) ? ["Cash"] : [],
    skipPrimaryRelationalInputsSync: true,
  });

  // Delete stale bank-account breakdowns when Row 36 is edited directly via saveCashBatchDirect
  const row36Cols = preserveBankBreakdown ? [] : validValues.filter((v) => v.rowNum === 36);
  if (row36Cols.length > 0) {
    for (const u of row36Cols) {
      const mKey = parseHeaderYearMonth_(headerRow[u.colIdx]) || cashColIdxToYm(u.colIdx, fyCalendar);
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

  let currencyRaw = String(kiBpResp?.data?.values_grid?.[16]?.[1] || "").trim().toUpperCase();
  if (!currencyRaw && sbCtx?.clientId) {
    try {
      const { loadTenantKeyInfo } = await import("./tenantKeyInfoService.js");
      const tki = await loadTenantKeyInfo(sbCtx.clientId, { supabase });
      currencyRaw = String(tki?.primary_currency || tki?.currency_symbol || "").trim().toUpperCase();
    } catch { }
  }
  const currencySymbol = currencyRaw === "USD" || currencyRaw === "$" ? "$" : currencyRaw === "EUR" || currencyRaw === "€" ? "€" : "£";

  const cleanAccounts = sanitizeBreakdownAccounts(accounts);
  const shouldClear = Boolean(clear) || cleanAccounts.length === 0;
  const colLetter = colIdxToLetter_(targetColIdx);

  if (shouldClear) {
    const clearCashRes = await saveCashBatchDirect({
      clientName: sbCtx.clientName,
      clientSheetId,
      updates: [{ sheetRow: 36, colIdx: targetColIdx, colLetter, value: "" }],
      cellNotes: [],
      isAdmin: true,
      confirmFormulaOverride: true,
      preserveBankBreakdown: true,
    });
    if (clearCashRes?.handled && !clearCashRes.success) return clearCashRes;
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
  const saveCashRes = await saveCashBatchDirect({
    clientName: sbCtx.clientName,
    clientSheetId,
    updates: [{ sheetRow: 36, colIdx: targetColIdx, colLetter, value: sheetCellValue }],
    cellNotes: [],
    isAdmin: true,
    confirmFormulaOverride: true,
    preserveBankBreakdown: true,
  });
  if (saveCashRes?.handled && !saveCashRes.success) return saveCashRes;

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
        if (reqTbl === 1 && rowNum1 >= 43) continue;
        if (reqTbl === 2 && rowNum1 < 43) continue;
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

export async function markPipelineCopiedDirect({
  clientSheetId,
  pipelineRow,
  jobUuid = null,
  clientName = "",
  endClientName = "",
  jobName = "",
  projectCode = "",
}) {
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
      .eq("tab_type", "pipeline")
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
  if (!job?.id && (projectCode || endClientName || jobName)) {
    const { data: pipeJobs } = await fetchAllPagedRows(() =>
      supabase
        .from("pulse_jobs")
        .select("*")
        .eq("client_id", sbCtx.clientId)
        .eq("tab_type", "pipeline")
        .order("id", { ascending: true })
    );
    const norm = (v) => String(v ?? "").trim().toLowerCase();
    const nc = norm(endClientName);
    const nj = norm(jobName);
    const nCode = norm(projectCode);
    if (nCode) {
      const codeMatches = (pipeJobs || []).filter((j) => norm(j.project_code) === nCode);
      if (codeMatches.length === 1) job = codeMatches[0];
    }
    if (!job && (nc || nj)) {
      const nameMatches = (pipeJobs || []).filter(
        (j) => (!nc || norm(j.customer_name) === nc) && (!nj || norm(j.job_name) === nj)
      );
      if (nameMatches.length === 1) job = nameMatches[0];
    }
  }
  if (!job?.id) return { handled: false };

  const rawScalars = job.raw_scalars && typeof job.raw_scalars === "object" ? { ...job.raw_scalars } : {};
  const customFormulas = job.custom_formulas && typeof job.custom_formulas === "object" ? { ...job.custom_formulas } : {};
  rawScalars["107"] = "Yes";
  delete customFormulas["0:107"];
  delete customFormulas["fg:0:107"];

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
    .eq("id", job.id)
    .eq("client_id", sbCtx.clientId);
  if (error) throw new Error(`Failed updating Pipeline DD${job.sheet_row_num || parsedPipeRow}: ${error.message}`);

  await syncJobBridgeLayoutAfterDirectWrite(supabase, sbCtx, { tabName: "Pipeline", jobId: job.id, repackSlots: false });
  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Pipeline"]);
  return { handled: true, success: true };
}

export async function updatePerformanceInputCellDirect({
  clientSheetId,
  clientName,
  rowNum,
  colIdx,
  value,
  deferBackgroundRecompute = false,
  confirmFormulaOverride = false,
  isSysAdmin = false,
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "inputs")) return { handled: false };

  const targetRow = parseInt(rowNum, 10);
  const targetCol = parseInt(colIdx, 10);
  if (!Number.isInteger(targetRow) || targetRow < 1 || !Number.isInteger(targetCol) || targetCol < 0) {
    throw new Error("Invalid Performance cell coordinate.");
  }

  const { data: bp } = await getLiveClientTabGrid_(sbCtx, "Performance", {
    valuesOnly: false,
    includeNotes: true,
  }).catch(() => ({ data: null }));
  const isPureRelFin =
    sbCtx.financialsMode === "relational" ||
    sbCtx.phase9CalcMode === "pure_relational" ||
    sbCtx.gridStorageRetired === true;
  if (!bp && !isPureRelFin) return { handled: false };

  const valuesGrid = Array.isArray(bp?.values_grid) ? bp.values_grid.map((r) => (Array.isArray(r) ? [...r] : [])) : [];
  const formulasGrid = Array.isArray(bp?.formulas_grid)
    ? bp.formulas_grid.map((r) => (Array.isArray(r) ? [...r] : []))
    : valuesGrid.map((r) => [...r]);
  const notesGrid = bp?.notes_grid && typeof bp.notes_grid === "object" ? { ...bp.notes_grid } : {};

  const r0 = targetRow - 1;
  const supabase = getSupabaseAdmin();
  const finCfgPre =
    supabase && isPureRelFin
      ? await Promise.resolve(
        supabase
          .from("pulse_financial_configs")
          .select("client_id, tab_meta")
          .eq("client_id", sbCtx.clientId)
          .maybeSingle()
      )
        .then((r) => r?.data || null)
        .catch(() => null)
      : null;
  const preExistingFormula =
    String(finCfgPre?.tab_meta?.Performance?.formulas_grid?.[r0]?.[targetCol] ?? "") ||
    String(formulasGrid[r0]?.[targetCol] ?? "");
  const preExistingVal = valuesGrid[r0]?.[targetCol] ?? "";
  const { conflicts: formulaConflicts, overridesToRecord, warningResponse } =
    detectNonJobExternalFormulaConflicts_({
      tabName: "Performance",
      edits: [
        {
          rowNum: targetRow,
          colIdx0: targetCol,
          colLetter: colIdxToLetter_(targetCol),
          fieldName: `${String(valuesGrid[r0]?.[0] || `Performance row ${targetRow}`).trim()} (${colIdxToLetter_(targetCol)})`,
          existingFormula: preExistingFormula,
          incomingVal: value === null || value === undefined ? "" : value,
          existingVal: preExistingVal,
        },
      ],
      isSysAdmin,
    });
  if (formulaConflicts.length > 0 && !confirmFormulaOverride) {
    return warningResponse;
  }

  while (valuesGrid.length <= r0) valuesGrid.push([]);
  while (formulasGrid.length <= r0) formulasGrid.push([]);
  while (valuesGrid[r0].length <= targetCol) valuesGrid[r0].push("");
  while (formulasGrid[r0].length <= targetCol) formulasGrid[r0].push("");

  const rawStr = value === null || value === undefined ? "" : value;
  const isFormulaCandidate = typeof rawStr === "string" && rawStr.trim().startsWith("=");
  const isTriggerLike = typeof rawStr === "string" && /^[\s'’]*[=+\-@]/.test(rawStr) && isNaN(Number(rawStr.trim()));
  const isFormulaWrite = isFormulaCandidate && !DANGEROUS_FORMULA_FN_RE.test(rawStr);
  if (isFormulaWrite) {
    const cleanFormula = rawStr.trim();
    formulasGrid[r0][targetCol] = cleanFormula;
  } else {
    const sanitized = sanitizeFormulaInput(typeof rawStr === "string" ? rawStr : rawStr);
    const normalized = isFormulaCandidate
      ? sanitized
      : normalizeCellForStorage("client", "Performance", r0, targetCol, sanitized, "USER_ENTERED", null, null);
    const rawStored = normalized === null || normalized === undefined ? "" : normalized;
    const storedVal =
      typeof rawStored === "string" && /^[\s'’]*[=+\-@]/.test(rawStored) && isNaN(Number(rawStored.trim()))
        ? sanitizeFormulaInput(rawStored)
        : rawStored;
    valuesGrid[r0][targetCol] = storedVal;
    formulasGrid[r0][targetCol] = storedVal;
  }

  if (supabase && isPureRelFin) {
    const sliceFixed = (arr, start, count) => {
      const out = [];
      for (let i = 0; i < count; i++) {
        const v = arr[start + i];
        out.push(v === undefined || v === null ? "" : v);
      }
      return out;
    };
    const parseTotalOrNull = (arr, primaryCol, altCol) => {
      for (const c of [primaryCol, altCol]) {
        const raw = arr[c];
        if (typeof raw === "number" && Number.isFinite(raw)) return raw;
        let s = String(raw ?? "").replace(/[£$€,\s]/g, "").trim();
        if (!s) continue;
        const isPct = s.endsWith("%");
        if (isPct) s = s.slice(0, -1).trim();
        if (/^\((.*)\)$/.test(s)) s = `-${s.slice(1, -1).trim()}`;
        if (s && /^-?\d+(?:\.\d+)?$/.test(s)) {
          const n = Number(s);
          return isPct ? n / 100 : n;
        }
      }
      return null;
    };
    const { data: existingStmt, error: stFetchErr } = await supabase
      .from("pulse_financial_statements")
      .select("id, section, line_label, raw_row")
      .eq("client_id", sbCtx.clientId)
      .eq("statement_type", "performance")
      .eq("row_index", targetRow)
      .maybeSingle();
    if (stFetchErr) throw new Error(`Failed loading Performance row ${targetRow}: ${stFetchErr.message}`);

    const updatedRow = Array.isArray(valuesGrid[r0]) ? [...valuesGrid[r0]] : [];
    if (!bp && Array.isArray(existingStmt?.raw_row)) {
      for (let ci = 0; ci < existingStmt.raw_row.length; ci++) {
        if (ci !== targetCol && (updatedRow[ci] === undefined || updatedRow[ci] === "")) {
          updatedRow[ci] = existingStmt.raw_row[ci];
        }
      }
      updatedRow[targetCol] = valuesGrid[r0][targetCol];
    }

    const DEFAULT_PERF_ROW_META = {
      2: { section: "header", line_label: "Forecast / Actual" },
      55: { section: "tax", line_label: "Corporation tax rate (cashflow)" },
      72: { section: "tax", line_label: "Corporation tax rate (actual)" },
    };
    const defaultMeta = DEFAULT_PERF_ROW_META[targetRow] || { section: "", line_label: "" };
    const nowIso = new Date().toISOString();
    const stmtPayload = {
      client_id: sbCtx.clientId,
      client_name: sbCtx.clientName,
      statement_type: "performance",
      row_index: targetRow,
      section: existingStmt?.section || defaultMeta.section,
      line_label: existingStmt?.line_label || String(updatedRow[0] || defaultMeta.line_label).trim(),
      fy1_months: sliceFixed(updatedRow, 6, 12),
      fy1_total: parseTotalOrNull(updatedRow, 18, 19),
      fy2_months: sliceFixed(updatedRow, 21, 12),
      fy2_total: parseTotalOrNull(updatedRow, 33, 34),
      fy3_months: sliceFixed(updatedRow, 36, 12),
      fy3_total: parseTotalOrNull(updatedRow, 48, 49),
      raw_row: updatedRow,
      updated_at: nowIso,
    };
    const { error: stUpdErr } = await supabase
      .from("pulse_financial_statements")
      .upsert(stmtPayload, { onConflict: "client_id,statement_type,row_index" });
    if (stUpdErr) throw new Error(`Failed saving Performance row ${targetRow}: ${stUpdErr.message}`);

    const { data: finCfg } = await supabase
      .from("pulse_financial_configs")
      .select("client_id, tab_meta")
      .eq("client_id", sbCtx.clientId)
      .maybeSingle();
    const prevTabMeta = finCfg?.tab_meta && typeof finCfg.tab_meta === "object" ? finCfg.tab_meta : {};
    const prevPerfFormulas = prevTabMeta?.Performance?.formulas_grid;
    if (isFormulaWrite || isFormulaCandidate || isTriggerLike || (Array.isArray(prevPerfFormulas) && prevPerfFormulas.length > 0)) {
      const mergedFormulasGrid =
        Array.isArray(prevPerfFormulas) && prevPerfFormulas.length > 0
          ? prevPerfFormulas.map((r) => (Array.isArray(r) ? [...r] : []))
          : formulasGrid.map((r) => (Array.isArray(r) ? [...r] : []));
      while (mergedFormulasGrid.length <= r0) mergedFormulasGrid.push([]);
      while (mergedFormulasGrid[r0].length <= targetCol) mergedFormulasGrid[r0].push("");
      mergedFormulasGrid[r0][targetCol] = formulasGrid[r0][targetCol];
      const nextTabMeta = {
        ...prevTabMeta,
        Performance: {
          ...(prevTabMeta.Performance || {}),
          present: true,
          row_count: Math.max(Number(prevTabMeta?.Performance?.row_count) || 0, mergedFormulasGrid.length),
          col_count: Math.max(Number(prevTabMeta?.Performance?.col_count) || 0, mergedFormulasGrid[r0].length),
          formulas_grid: mergedFormulasGrid,
          updated_at: nowIso,
        },
      };
      if (finCfg?.client_id) {
        const { error: cfgUpdErr } = await supabase
          .from("pulse_financial_configs")
          .update({ tab_meta: nextTabMeta, updated_at: nowIso })
          .eq("client_id", sbCtx.clientId);
        if (cfgUpdErr) throw new Error(`Failed updating Performance tab_meta: ${cfgUpdErr.message}`);
      } else {
        const { error: cfgInsErr } = await supabase
          .from("pulse_financial_configs")
          .upsert(
            {
              client_id: sbCtx.clientId,
              client_name: sbCtx.clientName,
              tab_meta: nextTabMeta,
              updated_at: nowIso,
            },
            { onConflict: "client_id" }
          );
        if (cfgInsErr) throw new Error(`Failed initializing Performance tab_meta: ${cfgInsErr.message}`);
      }
    }

    const { invalidateClientRelationalFinancialsCache } = await import("./relationalFinancialsService.js");
    invalidateClientRelationalFinancialsCache(sbCtx.clientName);
  }

  if (!sbCtx.gridStorageRetired && sbCtx.phase9CalcMode !== "pure_relational") {
    await saveVirtualTabGrid_(sbCtx, "client", "Performance", valuesGrid, formulasGrid, notesGrid, {
      notesLoaded: true,
    });
    if (sbCtx.financialsMode === "relational") {
      const { reconcileClientFinancialsFromGrids } = await import("./relationalFinancialsService.js");
      await reconcileClientFinancialsFromGrids(sbCtx, ["Performance"], {
        preloadedGrids: {
          Performance: { values_grid: valuesGrid, formulas_grid: formulasGrid, notes_grid: notesGrid },
        },
      });
    }
  }

  if (formulaConflicts.length > 0 && confirmFormulaOverride) {
    await recordNonJobFormulaOverrides_(supabase, sbCtx.clientId, "Performance", overridesToRecord);
  }

  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Performance"], {
    deferBackgroundRecompute: Boolean(deferBackgroundRecompute),
    skipPrimaryRelationalInputsSync: true,
  });
  return {
    handled: true,
    success: true,
    clientName: sbCtx.clientName,
    masterSheetId: sbCtx.masterSheetId,
  };
}

const FULL_JOB_COSTING_EDITABLE_COLS = new Set([
  5, 6, 7, 8, 9, 10, 11, 15, 16, 17, 18, 19, 21, 22, 23, 25, 26, 27, 28, 29,
]);

function isProtectedJobFieldColDirect_(tabName, colIdx0) {
  if (!Number.isInteger(colIdx0) || colIdx0 < 0 || colIdx0 > 130) return true;
  const invProtectedStart = tabName === "Confirmed" ? 62 : 60;
  return (
    (colIdx0 >= 5 && colIdx0 <= 29 && !FULL_JOB_COSTING_EDITABLE_COLS.has(colIdx0)) ||
    colIdx0 === 31 ||
    colIdx0 === 40 ||
    (colIdx0 >= invProtectedStart && colIdx0 <= 74) ||
    (colIdx0 >= 96 && colIdx0 <= 106)
  );
}

async function resolveJobByUuidOrRowDirect_({ sbCtx, supabase, tabName, jobUuid = null, rowNum = null }) {
  const tabType = tabName === "Pipeline" ? "pipeline" : "confirmed";
  let anchor = null;
  if (jobUuid) {
    anchor = await resolveAuthoritativeJobAnchor({
      spreadsheetId: sbCtx.clientSheetId || "",
      clientName: sbCtx.clientName,
      jobUuid,
      expectedTabName: tabName,
      fallbackRowNum: rowNum,
    });
  }
  if (anchor?.resolved && anchor.jobUuid) {
    const { data } = await supabase
      .from("pulse_jobs")
      .select("*")
      .eq("id", anchor.jobUuid)
      .eq("client_id", sbCtx.clientId)
      .maybeSingle();
    if (data?.id) return data;
  }
  const parsedRow = parseInt(rowNum, 10);
  if (Number.isInteger(parsedRow) && parsedRow >= 2) {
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
      return cand;
    }
  }
  return null;
}

async function syncRetainerPeriodMetadataOnParentEdit_(supabase, sbCtx, jobId, mergedPatch) {
  const hasCust = Object.prototype.hasOwnProperty.call(mergedPatch, "customer_name");
  const hasName = Object.prototype.hasOwnProperty.call(mergedPatch, "job_name");
  const hasVat = Object.prototype.hasOwnProperty.call(mergedPatch, "vat_applicable");
  if (!hasCust && !hasName && !hasVat) return;

  const { data: retPeriods, error: rpFetchErr } = await supabase
    .from("pulse_retainer_periods")
    .select("id, metadata")
    .eq("client_id", sbCtx.clientId)
    .eq("job_id", jobId);
  if (rpFetchErr || !Array.isArray(retPeriods) || retPeriods.length === 0) return;

  await Promise.all(
    retPeriods.map((rp) => {
      const patch = {};
      if (hasCust) patch.customer_name = mergedPatch.customer_name;
      if (hasName) patch.job_name = mergedPatch.job_name;
      if (hasVat) {
        const nextChildCols = { ...(rp.metadata?.childCols || {}) };
        if (mergedPatch.vat_applicable === "") delete nextChildCols["34"];
        else nextChildCols["34"] = mergedPatch.vat_applicable;
        patch.metadata = { ...(rp.metadata || {}), childCols: nextChildCols };
      }
      return supabase
        .from("pulse_retainer_periods")
        .update(patch)
        .eq("id", rp.id)
        .eq("client_id", sbCtx.clientId);
    })
  );
}

async function syncRetainerSeriesOnParentEdit_(supabase, sbCtx, job, mergedPatch) {
  if (!job?.retainer_series_id || !mergedPatch || typeof mergedPatch !== "object") return;
  const seriesPatch = {};
  if (Object.prototype.hasOwnProperty.call(mergedPatch, "customer_name")) seriesPatch.customer_name = mergedPatch.customer_name;
  if (Object.prototype.hasOwnProperty.call(mergedPatch, "job_name")) seriesPatch.series_name = mergedPatch.job_name;
  if (Object.prototype.hasOwnProperty.call(mergedPatch, "project_code")) seriesPatch.project_code = mergedPatch.project_code;
  if (Object.prototype.hasOwnProperty.call(mergedPatch, "lead_source")) seriesPatch.lead_source = mergedPatch.lead_source;
  if (Object.prototype.hasOwnProperty.call(mergedPatch, "product_line")) seriesPatch.product_line = mergedPatch.product_line;
  if (Object.prototype.hasOwnProperty.call(mergedPatch, "vat_applicable")) seriesPatch.vat_applicable = mergedPatch.vat_applicable;
  if (Object.prototype.hasOwnProperty.call(mergedPatch, "revenue")) seriesPatch.base_revenue = mergedPatch.revenue ?? 0;
  if (Object.prototype.hasOwnProperty.call(mergedPatch, "direct_costs")) seriesPatch.base_direct_costs = mergedPatch.direct_costs ?? 0;
  if (Object.keys(seriesPatch).length === 0) return;

  const { data: ser, error: serErr } = await supabase
    .from("pulse_retainer_series")
    .select("id, series_type")
    .eq("id", job.retainer_series_id)
    .eq("client_id", sbCtx.clientId)
    .maybeSingle();
  if (serErr || !ser?.id) return;
  if (String(ser.series_type || "").trim().toLowerCase() !== "fixed") return;

  await supabase
    .from("pulse_retainer_series")
    .update(seriesPatch)
    .eq("id", job.retainer_series_id)
    .eq("client_id", sbCtx.clientId);
}

function applySimpleJobScalarField_({ job, tabName, colLetters, colIdx, safeValue, rowOffset }) {
  const customFormulas = job.custom_formulas && typeof job.custom_formulas === "object" ? { ...job.custom_formulas } : {};
  const rawScalars = job.raw_scalars && typeof job.raw_scalars === "object" ? { ...job.raw_scalars } : {};
  const extraFields = job.extra_fields && typeof job.extra_fields === "object" ? { ...job.extra_fields } : {};

  let effColLetters = colLetters;
  let effColIdx = colIdx;
  if (
    tabName === "Pipeline" &&
    colLetters === "AN" &&
    rowOffset === 0 &&
    job.is_job_costing &&
    isJobCostingColJLikelihoodFormula(customFormulas["0:39"])
  ) {
    effColLetters = "J";
    effColIdx = 9;
  }

  let normalizedInput = safeValue;
  if (effColLetters === "AN" || effColLetters === "J") {
    normalizedInput = normalizeLikelihoodInput(safeValue);
  }
  const tmpTarget = {};
  const tmpForm = { ...customFormulas };
  const baseRow1 = parseValidSheetRow_(job.sheet_row_num) ?? 2;
  applyNormalizedCellWrite_(tmpTarget, tmpForm, `${rowOffset}:${effColIdx}`, tabName, baseRow1 - 1 + rowOffset, effColIdx, normalizedInput);
  const key = `${rowOffset}:${effColIdx}`;
  const hasFormula = Boolean(tmpForm[key]);
  const storedVal = Object.prototype.hasOwnProperty.call(tmpTarget, key) ? tmpTarget[key] : "";

  if (rowOffset === 0) {
    if (storedVal === "" || hasFormula) delete rawScalars[String(effColIdx)];
    else rawScalars[String(effColIdx)] = storedVal;
  } else {
    if (storedVal === "" || hasFormula) delete extraFields[key];
    else extraFields[key] = storedVal;
  }

  const patch = { raw_scalars: rawScalars, extra_fields: extraFields, custom_formulas: tmpForm };
  if (rowOffset === 0 && !hasFormula) {
    if (effColLetters === "A") patch.customer_name = String(storedVal ?? "").trim();
    else if (effColLetters === "B") patch.job_name = String(storedVal ?? "").trim();
    else if (effColLetters === "C") patch.project_code = String(storedVal ?? "").trim();
    else if (effColLetters === "D") patch.date_confirmed = formatTableDateCellText_(storedVal);
    else if (effColLetters === "E") patch.lead_source = String(storedVal ?? "").trim();
    else if (effColLetters === "AI") patch.vat_applicable = String(storedVal ?? "").trim();
    else if (effColLetters === "AK") patch.product_line = String(storedVal ?? "").trim();
    else if (effColLetters === "AN") patch.likelihood_pct = parseNullableLikelihood_(storedVal);
    else if (effColLetters === "J") {
      const parsedL = parseNullableLikelihood_(storedVal);
      patch.jc_likelihood_input = parsedL;
      patch.likelihood_pct = parsedL;
    } else if (effColLetters === "DD") patch.copied_to_confirmed = String(storedVal ?? "").trim();
  }

  return { canApply: true, patch, storedVal, effColLetters };
}

export async function updateJobFieldDirect({
  clientSheetId,
  masterSheetId = "",
  clientName = "",
  tabName,
  targetCol,
  targetRow,
  jobUuid = null,
  rowOffset: explicitRowOffset = null,
  safeValue,
  endClientName = "",
  jobName = "",
  confirmFormulaOverride = false,
  isSysAdmin = false,
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "jobs")) return { handled: false };
  if (masterSheetId && !sbCtx.masterSheetId) sbCtx.masterSheetId = masterSheetId;

  const colIdx0 = colLetterToNum(targetCol) - 1;
  if ((!targetRow && !jobUuid) || isProtectedJobFieldColDirect_(tabName, colIdx0)) return { handled: false };

  const tabType = tabName === "Pipeline" ? "pipeline" : "confirmed";
  const supabase = getSupabaseAdmin();
  const job = await resolveJobByUuidOrRowDirect_({ sbCtx, supabase, tabName, jobUuid, rowNum: targetRow });
  if (!job?.id) return { handled: false };

  const parentRow = parseValidSheetRow_(job.sheet_row_num);
  const parsedExplicitOff =
    explicitRowOffset !== null && explicitRowOffset !== undefined && Number.isInteger(Number(explicitRowOffset))
      ? Number(explicitRowOffset)
      : null;
  const rowOffset =
    parsedExplicitOff !== null && parsedExplicitOff >= 0
      ? parsedExplicitOff
      : parentRow !== null && targetRow
        ? Number(targetRow) - parentRow
        : !targetRow && jobUuid
          ? 0
          : parentRow === null && Number(job.sheet_child_row_count || 0) === 0
            ? 0
            : -1;
  if (rowOffset < 0 || rowOffset > Math.max(0, Number(job.sheet_child_row_count) || 0)) {
    return { handled: false };
  }

  const isJobCostingCtx = Boolean(job?.is_job_costing || sbCtx?.metadata?.jobCosting);
  const { conflicts: formulaConflicts, overridesToRecord } = detectJobFormulaConflicts_({
    job,
    tabName,
    updates: [
      {
        colLetters: targetCol,
        rowOffset,
        rowNum: targetRow,
        value: safeValue,
      },
    ],
    isJobCosting: isJobCostingCtx,
  });
  if (formulaConflicts.length > 0 && !confirmFormulaOverride) {
    return buildFormulaOverrideWarningResponse({
      conflicts: formulaConflicts,
      isSysAdmin: Boolean(isSysAdmin),
    });
  }
  const hasFormulaOverridesToAdd = Boolean(confirmFormulaOverride && Object.keys(overridesToRecord).length > 0);

  // Validate date order directly on parent/child dates
  const isFormulaDateStr_ = (v) => typeof v === "string" && v.trim().startsWith("=");
  if (["AL", "AM", "F", "G"].includes(targetCol) && !isFormulaDateStr_(safeValue) && rowOffset === 0) {
    const existingStart = String(
      (job.raw_scalars?.["37"] ?? "") !== "" ? job.raw_scalars["37"] : (job.start_date || job.jc_start_date || "")
    ).trim();
    const existingEnd = String(
      (job.raw_scalars?.["38"] ?? "") !== "" ? job.raw_scalars["38"] : (job.end_date || job.jc_end_date || "")
    ).trim();
    const effStart = targetCol === "AL" || targetCol === "F" ? safeValue : existingStart;
    const effEnd = targetCol === "AM" || targetCol === "G" ? safeValue : existingEnd;
    if (!isFormulaDateStr_(effStart) && !isFormulaDateStr_(effEnd)) {
      const dateCheck = validateDateRange(effStart, effEnd, {
        allowNoEndDate: isNoEndDateSentinel(effEnd),
        requireStart: false,
        requireEnd: false,
      });
      if (!dateCheck.valid) {
        return {
          handled: true,
          statusCode: 400,
          success: false,
          error: dateCheck.error || "End date cannot be earlier than start date.",
        };
      }
    }
  }

  // Fast scalar path for simple metadata fields (formulas route through full path for in-memory evaluation)
  const isSafeValueFormula =
    typeof safeValue === "string" && !safeValue.startsWith("'") && safeValue.trim().startsWith("=");
  const colDef = !isSafeValueFormula ? SIMPLE_JOB_SCALAR_COLS.get(targetCol) : null;
  if (colDef) {
    const applied = applySimpleJobScalarField_({
      job,
      tabName,
      colLetters: targetCol,
      colIdx: colDef.colIdx,
      safeValue,
      rowOffset,
    });
    if (!applied.canApply) return { handled: false };

    if (rowOffset === 0 && ["A", "B", "AI"].includes(targetCol) && (Number(job.sheet_child_row_count) || 0) > 0) {
      const nextExtra = { ...(applied.patch.extra_fields || {}) };
      const nextForms = { ...(applied.patch.custom_formulas || {}) };
      const cIdx = colDef.colIdx;
      for (let off = 1; off <= Number(job.sheet_child_row_count); off++) {
        delete nextForms[`${off}:${cIdx}`];
        delete nextForms[`fg:${off}:${cIdx}`];
        if (applied.storedVal === "") delete nextExtra[`${off}:${cIdx}`];
        else nextExtra[`${off}:${cIdx}`] = applied.storedVal;
      }
      applied.patch.extra_fields = nextExtra;
      applied.patch.custom_formulas = nextForms;
    }

    const jobSplit = splitEntityFormulasAndNotes({
      entityType: "job",
      record: { ...job, ...applied.patch },
      tabName,
    });
    applied.patch.field_formulas = jobSplit.fieldFormulas;
    applied.patch.field_notes = jobSplit.fieldNotes;
    if (hasFormulaOverridesToAdd) {
      applied.patch.extra_fields = mergePreservedJobExtraFields_(job.extra_fields, applied.patch.extra_fields, {
        formulaOverridesToAdd: overridesToRecord,
      });
    }

    const { error } = await supabase
      .from("pulse_jobs")
      .update(applied.patch)
      .eq("id", job.id)
      .eq("client_id", sbCtx.clientId);
    if (error) throw new Error(`Failed updating job field ${targetCol}: ${error.message}`);

    if (rowOffset === 0 && (targetCol === "A" || targetCol === "B" || targetCol === "AI" || targetCol === "C" || targetCol === "E" || targetCol === "AK")) {
      await syncRetainerPeriodMetadataOnParentEdit_(supabase, sbCtx, job.id, applied.patch);
      await syncRetainerSeriesOnParentEdit_(supabase, sbCtx, job, applied.patch);
    }

    await syncJobBridgeLayoutAfterDirectWrite(supabase, sbCtx, { tabName, jobId: job.id, repackSlots: false });
    await commitDirectRelationalProjectionToEngine_(sbCtx, [tabName]);
    return {
      handled: true,
      success: true,
      backgroundProvisioning: false,
      invoiceSlotUpdates: [],
      expenseSlotUpdates: [],
      resolvedClient: sbCtx.clientName,
      resolvedEndClient: applied.patch.customer_name ?? job.customer_name ?? "",
      resolvedJobName: applied.patch.job_name ?? job.job_name ?? "",
      normalizedVal: safeValue,
    };
  }

  // Provisioning Confirmed Fixed Retainer on Type -> "Retainer"
  const isProvisioningRetainer =
    tabName === "Confirmed" && rowOffset === 0 && targetCol === "AJ" && String(safeValue || "").trim().toLowerCase() === "retainer";
  if (isProvisioningRetainer) {
    const reconcAj = await reconcileAndPersistJobSlotsDirect_({
      sbCtx,
      supabase,
      tabName: "Confirmed",
      job,
      normalizeKind: null,
      repackSlots: false,
      skipCommit: Boolean(!parseVariableRetainerTag(job.uneven_split || job.raw_scalars?.["30"])),
      mutateProjectedGridFn: async ({ writeCell }) => {
        writeCell(1, 35, safeValue);
        return {
          ...(hasFormulaOverridesToAdd ? { formulaOverridesToAdd: overridesToRecord } : {}),
        };
      },
    });
    if (!parseVariableRetainerTag(job.uneven_split || job.raw_scalars?.["30"])) {
      const retSvc = await import("./relationalRetainersService.js");
      const provRes = await retSvc.provisionRetainerChildRowsDirect({
        clientSheetId: sbCtx.clientSheetId || clientSheetId,
        masterSheetId: sbCtx.masterSheetId || masterSheetId || "",
        clientName: sbCtx.clientName,
        jobUuid: job.id,
        parentRowNum: reconcAj.job?.sheet_row_num ?? job.sheet_row_num,
        client: reconcAj.job?.customer_name || job.customer_name || endClientName || "",
        jobName: reconcAj.job?.job_name || job.job_name || jobName || "",
      });
      if (!provRes?.handled || !provRes.success || (provRes.childRowCount || 0) <= 0) {
        await commitDirectRelationalProjectionToEngine_(sbCtx, ["Confirmed"]);
      }
      if (provRes?.handled && !provRes.success) {
        return {
          handled: true,
          success: false,
          statusCode: provRes.statusCode || 400,
          error: provRes.error || "Failed provisioning retainer child rows.",
        };
      }
    }
    return {
      handled: true,
      success: true,
      backgroundProvisioning: false,
      invoiceSlotUpdates: [],
      expenseSlotUpdates: [],
      resolvedClient: sbCtx.clientName,
      resolvedEndClient: reconcAj.job?.customer_name || job.customer_name || "",
      resolvedJobName: reconcAj.job?.job_name || job.job_name || "",
      normalizedVal: safeValue,
    };
  }

  // Full path for AG/I, AH/K, R, AL/F, AM/G, AJ, AE, formulas, and all editable JobCosting columns
  const tolerances = await getToleranceValues(null, sbCtx.masterSheetId || clientSheetId, {
    clientName: sbCtx.clientName,
    clientId: sbCtx.clientId,
  }).catch(() => null);
  const needsInvoiceAdj =
    (tabName === "Confirmed" || tabName === "Pipeline") &&
    rowOffset === 0 &&
    (["AG", "I", "AL", "AM", "F", "G"].includes(targetCol) || (tabName === "Confirmed" && targetCol === "R"));
  const needsExpenseAdj =
    (tabName === "Confirmed" || tabName === "Pipeline") &&
    rowOffset === 0 &&
    ["AH", "K", "AL", "AM", "F", "G"].includes(targetCol);
  const normalizeKind =
    needsInvoiceAdj && needsExpenseAdj
      ? "both"
      : needsInvoiceAdj
        ? "invoice"
        : needsExpenseAdj
          ? "expense"
          : null;

  const parseNumField_ = (v) => parseFloat(String(v ?? "").replace(/[£$€,\s]/g, "")) || 0;
  let jobBudgetOrRevenue;
  if (targetCol === "AG" || targetCol === "I") {
    jobBudgetOrRevenue = isSafeValueFormula ? undefined : parseNumField_(safeValue);
  } else if (targetCol === "AH" || targetCol === "K") {
    jobBudgetOrRevenue = isSafeValueFormula ? undefined : parseNumField_(safeValue);
  } else if (tabName === "Confirmed" && targetCol === "R") {
    jobBudgetOrRevenue = undefined;
  }

  const rowDelta = Number(job.sheet_row_num);
  const effectiveParentRow =
    job.sheet_row_num !== null && job.sheet_row_num !== undefined && Number.isInteger(rowDelta) && rowDelta >= 2
      ? rowDelta
      : null;
  const reconcRes = await reconcileAndPersistJobSlotsDirect_({
    sbCtx,
    supabase,
    tabName,
    job,
    normalizeKind,
    jobBudgetOrRevenue,
    tolerances,
    repackSlots: false,
    mutateProjectedGridFn: async ({ writeCell, valuesGrid, formulasGrid }) => {
      const isJobCosting = Boolean(job.is_job_costing) || isJobCostingStyle({ headers: valuesGrid?.[0] || [] });
      let writeCol = targetCol;
      if (isJobCosting && rowOffset === 0) {
        if (targetCol === "AL") writeCol = "F";
        else if (targetCol === "AM") writeCol = "G";
        else if (targetCol === "AG") writeCol = "I";
        else if (targetCol === "AH") writeCol = "K";
      } else if (tabName === "Pipeline" && targetCol === "AN" && rowOffset === 0 && isJobCosting && isJobCostingColJLikelihoodFormula(job.custom_formulas?.["0:39"])) {
        writeCol = "J";
      }
      const writeVal = writeCol === "AN" || writeCol === "J" ? normalizeLikelihoodInput(safeValue) : safeValue;
      const hadExistingExplicitContractor =
        String(valuesGrid?.[1]?.[10] ?? "").trim() !== "" &&
        !(typeof formulasGrid?.[1]?.[10] === "string" && formulasGrid[1][10].trim().startsWith("="));
      const hasExplicitContractorCosts = writeCol === "K"
        ? (String(safeValue || "").trim() !== "" && !isSafeValueFormula)
        : hadExistingExplicitContractor;

      const writeColIdx0 = colLetterToNum(writeCol) - 1;
      const vRowIdx = 1 + rowOffset;
      writeCell(vRowIdx, writeColIdx0, writeVal);
      if (rowOffset === 0 && ["A", "B", "AI"].includes(writeCol) && (Number(job.sheet_child_row_count) || 0) > 0) {
        for (let off = 1; off <= Number(job.sheet_child_row_count); off++) {
          writeCell(1 + off, writeColIdx0, writeVal);
        }
      }

      if (isJobCosting && rowOffset === 0) {
        const jcFormulas = getJobCostingRowFormulasLetterMap(tabName, 2, {
          hasExplicitContractorCosts,
        });
        for (const [fCol, fStr] of Object.entries(jcFormulas)) {
          if (fCol === writeCol) continue;
          if (["K", "AG", "AH", "AL", "AM", "M", "N", "O", "U", "AO"].includes(fCol)) {
            const fIdx = colLetterToNum(fCol) - 1;
            if (fIdx >= 0) writeCell(1, fIdx, fStr);
          }
        }
      }
      return {
        ...(hasFormulaOverridesToAdd ? { formulaOverridesToAdd: overridesToRecord } : {}),
      };
    },
  });

  const respParentRow =
    reconcRes.job?.sheet_row_num !== null && reconcRes.job?.sheet_row_num !== undefined && Number(reconcRes.job.sheet_row_num) >= 2
      ? Number(reconcRes.job.sheet_row_num)
      : (effectiveParentRow ?? 2);
  const invNorm = reconcRes.normRes?.byKind?.invoice
    ? remapNormResForResponse_(reconcRes.normRes.byKind.invoice, respParentRow, 2)
    : null;
  const expNorm = reconcRes.normRes?.byKind?.expense
    ? remapNormResForResponse_(reconcRes.normRes.byKind.expense, respParentRow, 2)
    : null;

  return {
    handled: true,
    success: true,
    backgroundProvisioning: false,
    invoiceSlotUpdates: invNorm?.placeholderAdjustment?.slotUpdates || [],
    expenseSlotUpdates: expNorm?.placeholderAdjustment?.slotUpdates || [],
    resolvedClient: sbCtx.clientName,
    resolvedEndClient: reconcRes.job?.customer_name || job.customer_name || "",
    resolvedJobName: reconcRes.job?.job_name || job.job_name || "",
    normalizedVal: safeValue,
  };
}

export async function updateJobFieldsDirect({
  clientSheetId,
  masterSheetId = "",
  clientName = "",
  tabName,
  rowNum = null,
  jobUuid = null,
  normalizedUpdates = [],
  hasInvoices = false,
  invoices = [],
  isRetainer = undefined,
  endClientName = "",
  jobName = "",
  isSysAdmin = false,
  confirmFormulaOverride = false,
}) {
  if (!hasInvoices && (!Array.isArray(normalizedUpdates) || normalizedUpdates.length === 0)) {
    return { handled: false };
  }
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "jobs")) return { handled: false };
  if (masterSheetId && !sbCtx.masterSheetId) sbCtx.masterSheetId = masterSheetId;

  if (hasInvoices && (!Array.isArray(invoices) || invoices.length > 500)) {
    return {
      handled: true,
      statusCode: 400,
      success: false,
      error: "Batch invoice update exceeds maximum of 500 invoices.",
    };
  }

  for (const u of normalizedUpdates) {
    const colIdx0 = colLetterToNum(u?._coord?.colLetters || "") - 1;
    if (!u?._coord?.colLetters || isProtectedJobFieldColDirect_(tabName, colIdx0)) {
      return { handled: false };
    }
  }

  const targetRowLookup = rowNum || normalizedUpdates[0]?._coord?.rowNum;
  const supabase = getSupabaseAdmin();
  const job = await resolveJobByUuidOrRowDirect_({
    sbCtx,
    supabase,
    tabName,
    jobUuid,
    rowNum: targetRowLookup,
  });
  if (!job?.id) return { handled: false };

  // Align relative row offsets if caller row shifted since UI loaded
  let workingUpdates = normalizedUpdates.map((u) => ({
    ...u,
    _coord: { ...u._coord },
  }));
  const realParentRow = parseValidSheetRow_(job.sheet_row_num);
  if (realParentRow !== null && targetRowLookup && Number(targetRowLookup) !== realParentRow && jobUuid) {
    const shiftDelta = realParentRow - Number(targetRowLookup);
    for (const u of workingUpdates) {
      u._coord.rowNum += shiftDelta;
      u._coord.cellRef = `${u._coord.colLetters}${u._coord.rowNum}`;
    }
  }

  const findUpdateByCol_ = (cols) => workingUpdates.find((u) => cols.includes(u._coord.colLetters));
  const typeUpdate = findUpdateByCol_(["AJ"]);
  const revUpdate = findUpdateByCol_(["AG", "I"]);
  const rechUpdate = tabName === "Confirmed" ? findUpdateByCol_(["R"]) : null;
  const costUpdate = findUpdateByCol_(["AH", "K"]);
  let startDateUpdate = findUpdateByCol_(["AL", "F"]);
  let endDateUpdate = findUpdateByCol_(["AM", "G"]);
  let dateUpdate = startDateUpdate || endDateUpdate;

  let isRetainerJob = false;
  if (tabName === "Confirmed") {
    if (isRetainer !== undefined) isRetainerJob = Boolean(isRetainer);
    else if (typeUpdate) isRetainerJob = String(typeUpdate.value || "").trim().toLowerCase() === "retainer";
    else isRetainerJob = String(job.job_type || job.raw_scalars?.["35"] || "").trim().toLowerCase().includes("retainer");
  }

  const isVarRetainerRow = Boolean(parseVariableRetainerTag(job.uneven_split || job.raw_scalars?.["30"]));
  const isFixedRetainerJob = isRetainerJob && !isVarRetainerRow;
  const isChangingToRetainer =
    tabName === "Confirmed" &&
    typeUpdate &&
    String(typeUpdate.value || "").trim().toLowerCase() === "retainer" &&
    !isVarRetainerRow;
  const isExistingRetainer = isFixedRetainerJob && !isChangingToRetainer;
  const isSettingRetainer =
    workingUpdates.some((u) => u._coord.colLetters === "AJ" && String(u.value || "").trim().toLowerCase() === "retainer") &&
    !isVarRetainerRow;

  // Date no-op stripping & start/end order validation (verbatim handleUpdateJobFields)
  if (startDateUpdate || endDateUpdate) {
    const isFormulaDateStr_ = (v) => typeof v === "string" && v.trim().startsWith("=");
    const existingStart = String(
      (job.raw_scalars?.["37"] ?? "") !== "" ? job.raw_scalars["37"] : (job.start_date || job.jc_start_date || "")
    ).trim();
    const existingEnd = String(
      (job.raw_scalars?.["38"] ?? "") !== "" ? job.raw_scalars["38"] : (job.end_date || job.jc_end_date || "")
    ).trim();

    if (startDateUpdate && !isFormulaDateStr_(startDateUpdate.value) && !isFormulaDateStr_(existingStart)) {
      const dNewStart = parseSheetDate(startDateUpdate.value);
      const dOldStart = parseSheetDate(existingStart);
      if (dNewStart && dOldStart && dNewStart.getTime() === dOldStart.getTime()) {
        workingUpdates = workingUpdates.filter((u) => u !== startDateUpdate);
        startDateUpdate = null;
      }
    }
    if (endDateUpdate && !isFormulaDateStr_(endDateUpdate.value) && !isFormulaDateStr_(existingEnd)) {
      const nextNoEnd = isNoEndDateSentinel(endDateUpdate.value);
      const prevNoEnd = isNoEndDateSentinel(existingEnd);
      const dNewEnd = nextNoEnd ? null : parseSheetDate(endDateUpdate.value);
      const dOldEnd = prevNoEnd ? null : parseSheetDate(existingEnd);
      if ((nextNoEnd && prevNoEnd) || (!nextNoEnd && !prevNoEnd && dNewEnd && dOldEnd && dNewEnd.getTime() === dOldEnd.getTime())) {
        workingUpdates = workingUpdates.filter((u) => u !== endDateUpdate);
        endDateUpdate = null;
      }
    }
    dateUpdate = startDateUpdate || endDateUpdate;
    if (workingUpdates.length === 0 && !hasInvoices) {
      return {
        handled: true,
        success: true,
        noOp: true,
        invoiceSlotUpdates: [],
        expenseSlotUpdates: [],
        trimmed: 0,
        grown: 0,
        trimmedRowNums: [],
        addedChildRows: [],
        shiftedExistingRows: false,
        isRetainer: isRetainerJob,
        resolvedClient: sbCtx.clientName,
        effectiveClient: job.customer_name || endClientName || "",
        effectiveJobName: job.job_name || jobName || "",
      };
    }

    const effStart = startDateUpdate ? startDateUpdate.value : existingStart;
    const effEnd = endDateUpdate ? endDateUpdate.value : existingEnd;
    const isRetainerForDate =
      isRetainerJob || String(typeUpdate?.value || job.job_type || "").trim().toLowerCase().includes("retainer");
    if (!isFormulaDateStr_(effStart) && !isFormulaDateStr_(effEnd)) {
      const dateCheck = validateDateRange(effStart, effEnd, {
        allowNoEndDate: isRetainerForDate && isNoEndDateSentinel(effEnd),
        requireStart: false,
        requireEnd: false,
      });
      if (!dateCheck.valid) {
        return {
          handled: true,
          statusCode: 400,
          success: false,
          error: dateCheck.error || "End date cannot be earlier than start date.",
        };
      }
    }
  }

  const clientUpdate = findUpdateByCol_(["A"]);
  const jobNameUpdate = findUpdateByCol_(["B"]);
  const effectiveClient = clientUpdate ? String(clientUpdate.value || "") : (job.customer_name || endClientName || "");
  const effectiveJobName = jobNameUpdate ? String(jobNameUpdate.value || "") : (job.job_name || jobName || "");

  const isRetainerStructuralOp =
    (tabName === "Confirmed" || tabName === "Pipeline") &&
    (isChangingToRetainer || (isExistingRetainer && (startDateUpdate || endDateUpdate)));

  const isJobCostingCtx = Boolean(job?.is_job_costing || sbCtx?.metadata?.jobCosting);
  const childCountForConflict = Math.max(0, Number(job.sheet_child_row_count) || 0);
  const conflictCandidates = workingUpdates.map((u) => {
    const uRowNum = u?._coord?.rowNum;
    const rowOffset = Number.isInteger(u?._coord?.rowOffset)
      ? u._coord.rowOffset
      : realParentRow !== null && uRowNum
        ? Number(uRowNum) - realParentRow
        : !uRowNum || childCountForConflict === 0
          ? 0
          : -1;
    return {
      colLetters: u?._coord?.colLetters,
      rowOffset,
      rowNum: uRowNum ?? (realParentRow !== null && rowOffset >= 0 ? realParentRow + rowOffset : null),
      value: u?.value,
      fieldName: u?.fieldName,
    };
  });
  const { conflicts: formulaConflicts, overridesToRecord } = detectJobFormulaConflicts_({
    job,
    tabName,
    updates: conflictCandidates,
    isJobCosting: isJobCostingCtx,
  });
  if (formulaConflicts.length > 0 && !confirmFormulaOverride) {
    return buildFormulaOverrideWarningResponse({
      conflicts: formulaConflicts,
      isSysAdmin: Boolean(isSysAdmin),
    });
  }
  const hasFormulaOverridesToAdd = Boolean(confirmFormulaOverride && Object.keys(overridesToRecord).length > 0);

  // Fast pure scalar path (when no invoices, no retainer structural op, no formula writes, and all columns are simple scalars)
  const isPureSimpleScalars =
    !hasInvoices &&
    !isRetainerStructuralOp &&
    workingUpdates.every((u) => {
      const colL = u?._coord?.colLetters;
      const v = u?.value;
      const isF = typeof v === "string" && !v.startsWith("'") && v.trim().startsWith("=");
      return !isF && SIMPLE_JOB_SCALAR_COLS.has(colL);
    });

  if (isPureSimpleScalars) {
    let mutableJob = {
      ...job,
      raw_scalars: job.raw_scalars && typeof job.raw_scalars === "object" ? { ...job.raw_scalars } : {},
      extra_fields: job.extra_fields && typeof job.extra_fields === "object" ? { ...job.extra_fields } : {},
      custom_formulas: job.custom_formulas && typeof job.custom_formulas === "object" ? { ...job.custom_formulas } : {},
    };
    let mergedPatch = {};
    const mutParentRow = parseValidSheetRow_(mutableJob.sheet_row_num);
    for (const u of workingUpdates) {
      const rowOffset = Number.isInteger(u?._coord?.rowOffset)
        ? u._coord.rowOffset
        : mutParentRow !== null && u._coord.rowNum
          ? Number(u._coord.rowNum) - mutParentRow
          : !u._coord.rowNum || Number(mutableJob.sheet_child_row_count || 0) === 0
            ? 0
            : -1;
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
      if (rowOffset === 0 && ["A", "B", "AI"].includes(u._coord.colLetters) && (Number(mutableJob.sheet_child_row_count) || 0) > 0) {
        const nextExtra = { ...(applied.patch.extra_fields || {}) };
        const nextForms = { ...(applied.patch.custom_formulas || {}) };
        const cIdx = colDef.colIdx;
        for (let off = 1; off <= Number(mutableJob.sheet_child_row_count); off++) {
          delete nextForms[`${off}:${cIdx}`];
          delete nextForms[`fg:${off}:${cIdx}`];
          if (applied.storedVal === "") delete nextExtra[`${off}:${cIdx}`];
          else nextExtra[`${off}:${cIdx}`] = applied.storedVal;
        }
        applied.patch.extra_fields = nextExtra;
        applied.patch.custom_formulas = nextForms;
      }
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
    if (hasFormulaOverridesToAdd) {
      mergedPatch.extra_fields = mergePreservedJobExtraFields_(mutableJob.extra_fields, mergedPatch.extra_fields, {
        formulaOverridesToAdd: overridesToRecord,
      });
    }

    const { error } = await supabase
      .from("pulse_jobs")
      .update(mergedPatch)
      .eq("id", job.id)
      .eq("client_id", sbCtx.clientId);
    if (error) throw new Error(`Failed updating job fields directly: ${error.message}`);

    await syncRetainerPeriodMetadataOnParentEdit_(supabase, sbCtx, job.id, mergedPatch);
    await syncRetainerSeriesOnParentEdit_(supabase, sbCtx, job, mergedPatch);
    await syncJobBridgeLayoutAfterDirectWrite(supabase, sbCtx, { tabName, jobId: job.id, repackSlots: false });
    await commitDirectRelationalProjectionToEngine_(sbCtx, [tabName]);
    return {
      handled: true,
      success: true,
      invoiceSlotUpdates: [],
      expenseSlotUpdates: [],
      trimmed: 0,
      grown: 0,
      trimmedRowNums: [],
      addedChildRows: [],
      shiftedExistingRows: false,
      isRetainer: isRetainerJob,
      resolvedClient: sbCtx.clientName,
      effectiveClient: mutableJob.customer_name || "",
      effectiveJobName: mutableJob.job_name || "",
    };
  }

  // Exclude start/end date writes on existing fixed retainer before calling structural retainer handler
  const initialUpdates = workingUpdates.filter((u) => {
    const colUp = u._coord.colLetters;
    if (isExistingRetainer) {
      if (startDateUpdate && (colUp === "AL" || colUp === "AM" || colUp === "F" || colUp === "G")) return false;
      if (endDateUpdate && (colUp === "AM" || colUp === "G")) return false;
    }
    return true;
  });

  const tolerances = await getToleranceValues(null, sbCtx.masterSheetId || clientSheetId, {
    clientName: sbCtx.clientName,
    clientId: sbCtx.clientId,
  }).catch(() => null);

  // Apply non-invoice updates onto projected job grid
  const applyInitialUpdatesOnGrid_ = (writeCell, valuesGrid, formulasGrid) => {
    const isJobCosting = Boolean(job.is_job_costing) || isJobCostingStyle({ headers: valuesGrid?.[0] || [] });
    const touchedAnyParentMeta = { a: false, b: false, ai: false };
    const writtenColsParent = new Set();
    const childCount = Math.max(0, Number(job.sheet_child_row_count) || 0);
    const hadExistingExplicitContractor =
      String(valuesGrid?.[1]?.[10] ?? "").trim() !== "" &&
      !(typeof formulasGrid?.[1]?.[10] === "string" && formulasGrid[1][10].trim().startsWith("="));

    for (const u of initialUpdates) {
      const colUp = u._coord.colLetters;
      const uRowNum = u._coord.rowNum;
      const rowOff = Number.isInteger(u?._coord?.rowOffset)
        ? u._coord.rowOffset
        : realParentRow !== null && uRowNum
          ? Number(uRowNum) - realParentRow
          : !uRowNum || childCount === 0
            ? 0
            : -1;
      if (rowOff < 0 || rowOff > childCount) {
        throw new Error(`Update row ${uRowNum} out of job range`);
      }
      let v = u.value;
      if ((colUp === "AM" || colUp === "G") && (isNoEndDateSentinel(v) || (isSettingRetainer && !String(v || "").trim()))) {
        v = NO_END_DATE_SHEET_VALUE;
      } else if (colUp === "AN") {
        v = normalizeLikelihoodInput(v);
      }
      let writeCol = colUp;
      if (isJobCosting && rowOff === 0) {
        if (colUp === "AL") writeCol = "F";
        else if (colUp === "AM") writeCol = "G";
        else if (colUp === "AG") writeCol = "I";
        else if (colUp === "AH") writeCol = "K";
      }
      if (
        tabName === "Pipeline" &&
        colUp === "AN" &&
        rowOff === 0 &&
        isJobCosting &&
        isJobCostingColJLikelihoodFormula(job.custom_formulas?.["0:39"])
      ) {
        writeCol = "J";
      }
      const writeColIdx0 = colLetterToNum(writeCol) - 1;
      const safeVal = sanitizeFormulaInput(v);
      writeCell(1 + rowOff, writeColIdx0, safeVal);

      if (rowOff === 0) {
        writtenColsParent.add(writeCol);
        if (writeCol === "A") touchedAnyParentMeta.a = true;
        if (writeCol === "B") touchedAnyParentMeta.b = true;
        if (writeCol === "AI") touchedAnyParentMeta.ai = true;
        if ((writeCol === "A" || writeCol === "B" || writeCol === "AI") && childCount > 0) {
          for (let off = 1; off <= childCount; off++) {
            writeCell(1 + off, writeColIdx0, safeVal);
          }
        }
      }
    }

    if (isJobCosting) {
      const hasExplicitContractorCosts = costUpdate
        ? (String(costUpdate.value || "").trim() !== "" && !(typeof costUpdate.value === "string" && costUpdate.value.trim().startsWith("=")))
        : hadExistingExplicitContractor;
      const jcFormulas = getJobCostingRowFormulasLetterMap(tabName, 2, {
        hasExplicitContractorCosts,
      });
      for (const [fCol, fStr] of Object.entries(jcFormulas)) {
        if (writtenColsParent.has(fCol)) continue;
        if (["K", "AG", "AH", "AL", "AM", "M", "N", "O", "U", "AO"].includes(fCol)) {
          const fIdx = colLetterToNum(fCol) - 1;
          if (fIdx >= 0) writeCell(1, fIdx, fStr);
        }
      }
    }
    return touchedAnyParentMeta;
  };

  if (isRetainerStructuralOp) {
    let curJobForRet = job;
    if (initialUpdates.length > 0) {
      const preReconc = await reconcileAndPersistJobSlotsDirect_({
        sbCtx,
        supabase,
        tabName,
        job,
        normalizeKind: null,
        repackSlots: false,
        skipBridgeSync: true,
        skipCommit: true,
        mutateProjectedGridFn: async ({ writeCell, valuesGrid, formulasGrid }) => {
          applyInitialUpdatesOnGrid_(writeCell, valuesGrid, formulasGrid);
          return {
            ...(hasFormulaOverridesToAdd ? { formulaOverridesToAdd: overridesToRecord } : {}),
          };
        },
      });
      if (preReconc?.job?.id) curJobForRet = preReconc.job;
    }

    const ensurePreReconcCommitted_ = async () => {
      if (initialUpdates.length > 0) {
        await syncJobBridgeLayoutAfterDirectWrite(supabase, sbCtx, { tabName, jobId: curJobForRet.id, repackSlots: false });
        await commitDirectRelationalProjectionToEngine_(sbCtx, [tabName]);
      }
    };

    const retSvc = await import("./relationalRetainersService.js");
    if (isChangingToRetainer) {
      const provRes = await retSvc.provisionRetainerChildRowsDirect({
        clientSheetId: sbCtx.clientSheetId || clientSheetId,
        masterSheetId: sbCtx.masterSheetId || masterSheetId || "",
        clientName: sbCtx.clientName,
        jobUuid: curJobForRet.id,
        parentRowNum: curJobForRet.sheet_row_num,
        client: effectiveClient,
        jobName: effectiveJobName,
      });
      if (!provRes?.handled || !provRes.success || (provRes.childRowCount || 0) <= 0) {
        await ensurePreReconcCommitted_();
      }
      if (provRes?.handled && !provRes.success) {
        return {
          handled: true,
          statusCode: provRes.statusCode || 400,
          success: false,
          error: provRes.error || "Failed provisioning retainer child rows.",
          resolvedClient: sbCtx.clientName,
          effectiveClient,
          effectiveJobName,
        };
      }
      return {
        handled: true,
        success: true,
        invoiceSlotUpdates: [],
        expenseSlotUpdates: [],
        trimmed: 0,
        grown: 0,
        trimmedRowNums: [],
        addedChildRows: [],
        shiftedExistingRows: false,
        isRetainer: isRetainerJob,
        resolvedClient: sbCtx.clientName,
        effectiveClient: curJobForRet.customer_name || effectiveClient,
        effectiveJobName: curJobForRet.job_name || effectiveJobName,
      };
    }

    if (startDateUpdate) {
      const retStartResult = await retSvc.changeRetainerStartDateDirect({
        clientSheetId: sbCtx.clientSheetId || clientSheetId,
        masterSheetId: sbCtx.masterSheetId || masterSheetId || "",
        client: effectiveClient,
        jobName: effectiveJobName,
        parentRowNum: curJobForRet.sheet_row_num,
        newStartDate: startDateUpdate.value,
        newEndDate: endDateUpdate ? endDateUpdate.value : undefined,
        noEndDate: endDateUpdate ? isNoEndDateSentinel(endDateUpdate.value) : undefined,
        newMonthlyAmount: revUpdate ? revUpdate.value : undefined,
        clientName: sbCtx.clientName,
        preloadedTolerances: tolerances,
        isAdmin: isSysAdmin,
        jobUuid: curJobForRet.id,
        retainerSeriesId: curJobForRet.retainer_series_id || null,
      });
      if (!retStartResult?.handled || !retStartResult.success) {
        await ensurePreReconcCommitted_();
        if (!retStartResult?.handled) return { handled: false };
        return {
          handled: true,
          statusCode: 200,
          success: false,
          blocked: retStartResult.blocked,
          ...(retStartResult.blockedRowNum !== undefined ? { blockedRowNum: retStartResult.blockedRowNum } : {}),
          ...(retStartResult.blockedInvoiceRef ? { blockedInvoiceRef: retStartResult.blockedInvoiceRef } : {}),
          ...(retStartResult.blockedReason ? { blockedReason: retStartResult.blockedReason } : {}),
          error: retStartResult.error,
          resolvedClient: sbCtx.clientName,
          effectiveClient,
          effectiveJobName,
        };
      }
      return {
        handled: true,
        success: true,
        invoiceSlotUpdates: Array.isArray(retStartResult?.updatedChildSlots) ? retStartResult.updatedChildSlots : [],
        expenseSlotUpdates: [],
        trimmed: retStartResult?.trimmed || 0,
        grown: retStartResult?.grown || 0,
        trimmedRowNums: retStartResult?.trimmedRowNums || [],
        addedChildRows: retStartResult?.addedChildRows || [],
        shiftedExistingRows: Boolean(retStartResult?.shiftedExistingRows),
        isRetainer: isRetainerJob,
        resolvedClient: sbCtx.clientName,
        effectiveClient,
        effectiveJobName,
      };
    }

    if (endDateUpdate) {
      const retEndResult = await retSvc.changeRetainerEndDateDirect({
        clientSheetId: sbCtx.clientSheetId || clientSheetId,
        masterSheetId: sbCtx.masterSheetId || masterSheetId || "",
        client: effectiveClient,
        jobName: effectiveJobName,
        parentRowNum: curJobForRet.sheet_row_num,
        newEndDate: endDateUpdate.value,
        noEndDate: isNoEndDateSentinel(endDateUpdate.value),
        clientName: sbCtx.clientName,
        preloadedTolerances: tolerances,
        isAdmin: isSysAdmin,
        jobUuid: curJobForRet.id,
        retainerSeriesId: curJobForRet.retainer_series_id || null,
      });
      if (!retEndResult?.handled || !retEndResult.success) {
        await ensurePreReconcCommitted_();
        if (!retEndResult?.handled) return { handled: false };
        return {
          handled: true,
          statusCode: 200,
          success: false,
          blocked: retEndResult.blocked,
          ...(retEndResult.blockedRowNum !== undefined ? { blockedRowNum: retEndResult.blockedRowNum } : {}),
          ...(retEndResult.blockedInvoiceRef ? { blockedInvoiceRef: retEndResult.blockedInvoiceRef } : {}),
          ...(retEndResult.blockedReason ? { blockedReason: retEndResult.blockedReason } : {}),
          error: retEndResult.error,
          resolvedClient: sbCtx.clientName,
          effectiveClient,
          effectiveJobName,
        };
      }
      return {
        handled: true,
        success: true,
        invoiceSlotUpdates: [],
        expenseSlotUpdates: [],
        trimmed: retEndResult?.trimmed || 0,
        grown: retEndResult?.grown || 0,
        trimmedRowNums: retEndResult?.trimmedRowNums || [],
        addedChildRows: retEndResult?.addedChildRows || [],
        shiftedExistingRows: false,
        isRetainer: isRetainerJob,
        resolvedClient: sbCtx.clientName,
        effectiveClient,
        effectiveJobName,
      };
    }
  }

  // Full batch: revenue/cost/dates/JobCosting/hasInvoices
  const needInvNorm = !hasInvoices && Boolean(revUpdate || rechUpdate || (!isExistingRetainer && dateUpdate));
  const needExpNorm = Boolean(costUpdate || (!isExistingRetainer && dateUpdate));
  const normalizeKind = needInvNorm && needExpNorm ? "both" : needInvNorm ? "invoice" : needExpNorm ? "expense" : null;

  const parseMoneyField_ = (v) => parseFloat(String(v ?? "").replace(/[£$€,\s]/g, "")) || 0;
  const revIsFormula = Boolean(revUpdate && typeof revUpdate.value === "string" && !revUpdate.value.startsWith("'") && revUpdate.value.trim().startsWith("="));
  const costIsFormula = Boolean(costUpdate && typeof costUpdate.value === "string" && !costUpdate.value.startsWith("'") && costUpdate.value.trim().startsWith("="));
  let jobBudgetOrRevenue;
  if (needInvNorm && !needExpNorm) {
    jobBudgetOrRevenue = revUpdate && !revIsFormula ? parseMoneyField_(revUpdate.value) : undefined;
  } else if (needExpNorm && !needInvNorm) {
    jobBudgetOrRevenue = costUpdate && !costIsFormula ? parseMoneyField_(costUpdate.value) : undefined;
  } else if (needInvNorm && needExpNorm) {
    jobBudgetOrRevenue = {
      invoice: revUpdate && !revIsFormula ? parseMoneyField_(revUpdate.value) : undefined,
      expense: costUpdate && !costIsFormula ? parseMoneyField_(costUpdate.value) : undefined,
    };
  }

  let autoPlaceholderRefGen = null;
  if (hasInvoices) {
    const wsMod = await import("./workspaces.js");
    autoPlaceholderRefGen = wsMod.generateAutoPlaceholderRef_;
  }

  const reconcRes = await reconcileAndPersistJobSlotsDirect_({
    sbCtx,
    supabase,
    tabName,
    job,
    normalizeKind,
    jobBudgetOrRevenue,
    tolerances,
    repackSlots: hasInvoices,
    mutateProjectedGridFn: async ({ group, valuesGrid, formulasGrid, existingInvs, writeCell, appendVirtualChildRow }) => {
      const touched = applyInitialUpdatesOnGrid_(writeCell, valuesGrid, formulasGrid);
      const removedInvoiceNos = [];

      if (hasInvoices) {
        const activeInvoices = invoices.filter(
          (inv) =>
            !inv?.isDeleted &&
            ((inv.amount !== "" && parseMoneyField_(inv.amount) > 0) ||
              (inv.ofWhichRechgd !== "" && parseMoneyField_(inv.ofWhichRechgd) > 0) ||
              (inv.ref && String(inv.ref).trim() !== "") ||
              inv.sentDate)
        );
        if (tabName === "Confirmed") {
          const keptInvRefsLower = new Set(
            activeInvoices
              .filter((inv) => inv.ref && !isPlaceholderInvoice(inv.ref, inv.status))
              .map((inv) => String(inv.ref).trim().replace(/^#/, "").toLowerCase())
          );
          for (const prevInv of existingInvs || []) {
            const prevRef = String(prevInv?.invoice_ref || "").trim();
            const prevSt = String(prevInv?.status || "").trim();
            if (prevRef && !isPlaceholderInvoice(prevRef, prevSt)) {
              const normPrev = prevRef.replace(/^#/, "").toLowerCase();
              if (!keptInvRefsLower.has(normPrev)) {
                removedInvoiceNos.push(prevRef);
              }
            }
          }
        }
        const effectiveRev = revUpdate && !revIsFormula
          ? parseMoneyField_(revUpdate.value)
          : parseMoneyField_(valuesGrid[1]?.[32] ?? job.revenue);
        const effectiveRechgd =
          tabName === "Confirmed"
            ? rechUpdate
              ? parseMoneyField_(rechUpdate.value)
              : parseMoneyField_(valuesGrid[1]?.[17] ?? job.recharged_expenses)
            : 0;
        const effectiveBillable = Math.round((effectiveRev + effectiveRechgd) * 100) / 100;
        const totalInvoiced = activeInvoices.reduce((sum, inv) => sum + parseMoneyField_(inv.amount), 0);
        const remainingUninvoiced = Math.max(0, Math.round((effectiveBillable - totalInvoiced) * 100) / 100);
        const needsAutoPlaceholder = !isExistingRetainer && remainingUninvoiced > 0.01 && effectiveBillable > 0;
        const totalManualRechgd = activeInvoices.reduce((sum, inv) => sum + parseMoneyField_(inv.ofWhichRechgd), 0);
        const remainingRechgd =
          tabName === "Confirmed"
            ? Math.max(0, Math.min(remainingUninvoiced, Math.round((effectiveRechgd - totalManualRechgd) * 100) / 100))
            : 0;

        const totalSlotsNeeded = activeInvoices.length + (needsAutoPlaceholder ? 1 : 0);
        const rowsNeeded = Math.max(1, Math.ceil(totalSlotsNeeded / 3));
        while (group.allRowNums.length < rowsNeeded && !isExistingRetainer) {
          appendVirtualChildRow();
        }

        const isConfTab = tabName === "Confirmed";
        const slotColsIdx = [41, 48, 55];
        const b52Int = parseInt(tolerances?.defaultDaysToPay, 10);
        const daysToPayDefault = !Number.isNaN(b52Int) && b52Int >= 0 && b52Int <= 365 ? b52Int : 30;
        const jobStartDate = valuesGrid[1]?.[37] ? parseSheetDate(valuesGrid[1][37]) : new Date();

        group.allRowNums.forEach((vRowNum, rowIdx) => {
          const r0 = vRowNum - 1;
          for (let s = 0; s < 3; s++) {
            const slotGlobalIdx = rowIdx * 3 + s;
            const cStart = slotColsIdx[s];
            const width = isConfTab || s < 2 ? 7 : 5;
            if (slotGlobalIdx < activeInvoices.length) {
              const inv = activeInvoices[slotGlobalIdx];
              const amt = parseMoneyField_(inv.amount);
              const ref = sanitizeFormulaInput(stripSheetTextEscape(inv.ref || ""));
              const sent = toSheetDateFormat(inv.sentDate) || "";
              const parsedDays = parseInt(String(inv.daysToPay ?? "").replace(/[^\d-]/g, ""), 10);
              const days = !Number.isNaN(parsedDays) && parsedDays >= 0 && parsedDays <= 365 ? parsedDays : daysToPayDefault;
              const st = sanitizeFormulaInput(canonicalizeInvoiceStatus(inv.status) || "");
              writeCell(r0, cStart, amt);
              writeCell(r0, cStart + 1, ref);
              writeCell(r0, cStart + 2, sent);
              writeCell(r0, cStart + 3, days);
              writeCell(r0, cStart + 4, st);
              if (isConfTab) {
                const rechAmtNum = Math.round(parseMoneyField_(inv.ofWhichRechgd) * 100) / 100;
                writeCell(r0, cStart + 5, rechAmtNum > 0 ? rechAmtNum : "");
                writeCell(r0, cStart + 6, rechAmtNum > 0 ? sanitizeFormulaInput(String(inv.costMonth || "").trim()) : "");
              }
            } else if (needsAutoPlaceholder && slotGlobalIdx === activeInvoices.length) {
              const autoRef = autoPlaceholderRefGen ? autoPlaceholderRefGen("PLACE-INV") : `PLACE-INV-${Date.now()}`;
              const sent = toSheetDateFormat(jobStartDate || new Date());
              writeCell(r0, cStart, remainingUninvoiced);
              writeCell(r0, cStart + 1, autoRef);
              writeCell(r0, cStart + 2, sent);
              writeCell(r0, cStart + 3, daysToPayDefault);
              writeCell(r0, cStart + 4, "");
              if (isConfTab) {
                writeCell(r0, cStart + 5, remainingRechgd > 0 ? remainingRechgd : "");
                writeCell(r0, cStart + 6, "");
              }
            } else {
              for (let k = 0; k < width; k++) writeCell(r0, cStart + k, "");
            }
          }
        });
      }

      return {
        touched,
        removedInvoiceNos,
        pruneEmptyChildRows: Boolean(hasInvoices && !isExistingRetainer),
        ...(hasFormulaOverridesToAdd ? { formulaOverridesToAdd: overridesToRecord } : {}),
      };
    },
  });

  if (reconcRes.mutRes?.touched && (reconcRes.mutRes.touched.a || reconcRes.mutRes.touched.b || reconcRes.mutRes.touched.ai)) {
    await syncRetainerPeriodMetadataOnParentEdit_(supabase, sbCtx, job.id, {
      ...(reconcRes.mutRes.touched.a ? { customer_name: reconcRes.job?.customer_name || "" } : {}),
      ...(reconcRes.mutRes.touched.b ? { job_name: reconcRes.job?.job_name || "" } : {}),
      ...(reconcRes.mutRes.touched.ai ? { vat_applicable: reconcRes.job?.vat_applicable || "" } : {}),
    });
  }

  const respParentRow = parseValidSheetRow_(reconcRes.job?.sheet_row_num) ?? realParentRow ?? 2;
  const invNorm = reconcRes.normRes?.byKind?.invoice
    ? remapNormResForResponse_(reconcRes.normRes.byKind.invoice, respParentRow, 2)
    : null;
  const expNorm = reconcRes.normRes?.byKind?.expense
    ? remapNormResForResponse_(reconcRes.normRes.byKind.expense, respParentRow, 2)
    : null;

  return {
    handled: true,
    success: true,
    invoiceSlotUpdates: invNorm?.placeholderAdjustment?.slotUpdates || [],
    expenseSlotUpdates: expNorm?.placeholderAdjustment?.slotUpdates || [],
    removedInvoiceNos: reconcRes.mutRes?.removedInvoiceNos || [],
    trimmed: 0,
    grown: 0,
    trimmedRowNums: [],
    addedChildRows: [],
    shiftedExistingRows: false,
    isRetainer: isRetainerJob,
    resolvedClient: sbCtx.clientName,
    effectiveClient: reconcRes.job?.customer_name || effectiveClient,
    effectiveJobName: reconcRes.job?.job_name || effectiveJobName,
  };
}

// ============================================================================
// PHASE 8C: IN-MEMORY JOB SLOT RECONCILER & SHARED HELPERS
// ============================================================================

export function writeVirtualGridCell_(valuesGrid, formulasGrid, tabName, r0, c0, rawInput, { preserveFormulaEscape = false } = {}) {
  while (valuesGrid.length <= r0) valuesGrid.push([]);
  while (formulasGrid.length <= r0) formulasGrid.push([]);
  if (!Array.isArray(valuesGrid[r0])) valuesGrid[r0] = [];
  if (!Array.isArray(formulasGrid[r0])) formulasGrid[r0] = [];
  while (valuesGrid[r0].length <= c0) valuesGrid[r0].push("");
  while (formulasGrid[r0].length <= c0) formulasGrid[r0].push("");

  const strRaw = rawInput === null || rawInput === undefined ? "" : rawInput;
  const isEscapedText = typeof strRaw === "string" && strRaw.startsWith("'");
  if (!isEscapedText && typeof strRaw === "string" && strRaw.trim().startsWith("=")) {
    const cleanF = strRaw.trim();
    if (DANGEROUS_FORMULA_FN_RE.test(cleanF)) {
      valuesGrid[r0][c0] = cleanF;
      formulasGrid[r0][c0] = `'${cleanF}`;
      return;
    }
    formulasGrid[r0][c0] = cleanF;
    if (valuesGrid[r0][c0] === undefined || valuesGrid[r0][c0] === null) {
      valuesGrid[r0][c0] = "";
    }
    return;
  }
  const stored = normalizeCellForStorage("client", tabName, r0, c0, strRaw, "USER_ENTERED", null, null);
  if (isEscapedText) {
    let lit = stored === null || stored === undefined ? "" : stored;
    if (preserveFormulaEscape && typeof lit === "string" && /^[\s'’]*[=+\-@]/.test(lit) && isNaN(Number(lit.trim()))) {
      lit = sanitizeFormulaInput(lit);
    }
    valuesGrid[r0][c0] = lit;
    formulasGrid[r0][c0] = typeof lit === "string" && lit.startsWith("=") ? strRaw : lit;
    return;
  }
  const finalVal =
    stored === null || stored === undefined
      ? ""
      : typeof stored === "string" && stored.startsWith("=")
        ? ""
        : stored;
  valuesGrid[r0][c0] = finalVal;
  formulasGrid[r0][c0] = finalVal;
}

const SHEET_ERROR_CELL_RE_ = /^#(REF!|ERROR!|NAME\?|VALUE!|DIV\/0!|N\/A|NUM!|NULL!)/i;

export function isSheetErrorCellVal_(v) {
  if (typeof v === "number") return !Number.isFinite(v);
  if (typeof v !== "string") return false;
  const s = v.trim();
  if (!s) return false;
  return SHEET_ERROR_CELL_RE_.test(s) || s.toUpperCase() === "NAN";
}

function shiftFormulaRowsForIsolatedJob_(formula, minRow1, maxRow1, delta) {
  if (typeof formula !== "string" || !delta || !formula.trim().startsWith("=")) return formula;
  const segs = formula.split(/("(?:[^"]|"")*")/);
  for (let i = 0; i < segs.length; i += 2) {
    segs[i] = segs[i].replace(/(^|[^A-Z0-9_!])(\$?[A-Z]{1,3})(\$?)(\d+)(?![A-Z0-9_(])/gi, (m, pre, col, absRow, rowStr) => {
      const r = parseInt(rowStr, 10);
      if (Number.isInteger(r) && r >= minRow1 && r <= maxRow1) {
        const nextR = r + delta;
        if (nextR >= 1) return `${pre}${col}${absRow}${nextR}`;
      }
      return m;
    });
  }
  return segs.join("");
}

export function shiftIsolatedGridFormulas_(formulasGrid, minRow1, maxRow1, delta) {
  if (!Array.isArray(formulasGrid) || !delta) return;
  for (let r0 = 1; r0 < formulasGrid.length; r0++) {
    const fRow = formulasGrid[r0];
    if (!Array.isArray(fRow)) continue;
    for (let c0 = 0; c0 < fRow.length; c0++) {
      const f = fRow[c0];
      if (typeof f === "string" && f.trim().startsWith("=")) {
        fRow[c0] = shiftFormulaRowsForIsolatedJob_(f, minRow1, maxRow1, delta);
      }
    }
  }
}

export function applyA1BatchToVirtualGrid_(valuesGrid, formulasGrid, batchData, tabName, { preserveFormulaEscape = false } = {}) {
  if (!Array.isArray(batchData) || batchData.length === 0) return;
  for (const item of batchData) {
    const rangeStr = String(item?.range || "").trim();
    const m = rangeStr.match(/^(?:[^!]+!)?([A-Z]{1,3})(\d+)(?::([A-Z]{1,3})(\d+))?$/i);
    if (!m) continue;
    const c1 = colLetterToNum(m[1]) - 1;
    const r1 = parseInt(m[2], 10) - 1;
    const c2 = m[3] ? colLetterToNum(m[3]) - 1 : c1;
    const r2 = m[4] ? parseInt(m[4], 10) - 1 : r1;
    if (!Number.isInteger(c1) || !Number.isInteger(r1) || r1 < 0 || c1 < 0) continue;
    const rows = Array.isArray(item.values) ? item.values : [];
    for (let r = r1; r <= r2; r++) {
      const rowVals = Array.isArray(rows[r - r1]) ? rows[r - r1] : [];
      for (let c = c1; c <= c2; c++) {
        writeVirtualGridCell_(valuesGrid, formulasGrid, tabName, r, c, rowVals[c - c1] ?? "", { preserveFormulaEscape });
      }
    }
  }
}

function relocateVirtualGridNotes_(notesGrid, relocations, slotKind, tabName) {
  if (!notesGrid || !Array.isArray(relocations) || relocations.length === 0) return false;
  const width = slotKind === "invoice" ? (tabName === "Confirmed" ? 7 : 5) : 7;
  const getBaseCol = (slotNum) => {
    if (slotKind === "invoice") return slotNum === 1 ? 41 : slotNum === 2 ? 48 : 55;
    return slotNum === 1 ? 75 : slotNum === 2 ? 82 : 89;
  };
  let didMutateNotes = false;
  const emptyClears = [];
  const captured = [];
  for (const rel of relocations) {
    if (!rel?.toRow || !rel?.toSlot) continue;
    if (rel.isEmpty || !rel.fromRow || !rel.fromSlot) {
      emptyClears.push({ toRow: rel.toRow, toSlot: rel.toSlot });
      continue;
    }
    if (rel.fromRow === rel.toRow && rel.fromSlot === rel.toSlot) continue;
    const srcR0 = rel.fromRow - 1;
    const srcBase = getBaseCol(rel.fromSlot);
    const cellNotes = [];
    for (let k = 0; k < width; k++) {
      const key = `${srcR0}:${srcBase + k}`;
      const existing = notesGrid[key] || "";
      if (existing) didMutateNotes = true;
      cellNotes.push(existing);
      delete notesGrid[key];
    }
    captured.push({ toRow: rel.toRow, toSlot: rel.toSlot, cellNotes });
  }
  for (const clr of emptyClears) {
    const dstR0 = clr.toRow - 1;
    const dstBase = getBaseCol(clr.toSlot);
    for (let k = 0; k < width; k++) {
      const key = `${dstR0}:${dstBase + k}`;
      if (Object.prototype.hasOwnProperty.call(notesGrid, key)) {
        delete notesGrid[key];
        didMutateNotes = true;
      }
    }
  }
  for (const entry of captured) {
    const dstR0 = entry.toRow - 1;
    const dstBase = getBaseCol(entry.toSlot);
    for (let k = 0; k < width; k++) {
      const key = `${dstR0}:${dstBase + k}`;
      if (entry.cellNotes[k]) {
        notesGrid[key] = entry.cellNotes[k];
        didMutateNotes = true;
      } else if (Object.prototype.hasOwnProperty.call(notesGrid, key)) {
        delete notesGrid[key];
        didMutateNotes = true;
      }
    }
  }
  return didMutateNotes;
}

function clearSlotNotesInVirtualGrid_(notesGrid, r0, baseCol, width) {
  if (!notesGrid || !Number.isInteger(r0) || r0 < 0 || !Number.isInteger(baseCol)) return false;
  let didClear = false;
  for (let k = 0; k < width; k++) {
    const key = `${r0}:${baseCol + k}`;
    if (Object.prototype.hasOwnProperty.call(notesGrid, key)) {
      delete notesGrid[key];
      didClear = true;
    }
  }
  return didClear;
}

export async function resolveSlotFkMapsDirect_(supabase, clientId, { invoiceRefs = [], expenseIds = [] } = {}) {
  const invFkByRef = new Map();
  const expFkByExtId = new Map();
  const cleanRefSet = new Set((invoiceRefs || []).map((r) => String(r || "").trim().toLowerCase()).filter(Boolean));
  const cleanExtSet = new Set((expenseIds || []).map((e) => String(e || "").trim().toLowerCase()).filter(Boolean));

  await Promise.all([
    cleanRefSet.size > 0
      ? (async () => {
        let invFormatRule = "";
        try {
          const { data: cfg } = await supabase
            .from("pulse_master_sync_configs")
            .select("inv_app_list_meta")
            .eq("client_id", clientId)
            .maybeSingle();
          const headerRows = cfg?.inv_app_list_meta?.headerRows || [];
          invFormatRule = String(headerRows?.[0]?.[5] ?? "").trim().toLowerCase();
        } catch {
          invFormatRule = "";
        }
        for (let from = 0; ; from += 1000) {
          const { data, error } = await supabase
            .from("accounting_invoices")
            .select("id, invoice_number")
            .eq("client_id", clientId)
            .eq("record_kind", "invoice")
            .order("id", { ascending: true })
            .range(from, from + 999);
          if (error || !Array.isArray(data) || data.length === 0) break;
          for (const r of data) {
            const rawInvNo = String(r.invoice_number || "").replace(/^'/, "").trim();
            const rawKey = rawInvNo.toLowerCase();
            if (rawKey && cleanRefSet.has(rawKey) && !invFkByRef.has(rawKey)) {
              invFkByRef.set(rawKey, r.id);
            }
            if (invFormatRule && rawInvNo) {
              let fmtKey = rawKey;
              if (invFormatRule === "strippre") {
                fmtKey = rawInvNo.replace(/^[^-]+-/, "").toLowerCase();
              } else if (invFormatRule === "right3" || invFormatRule === "right4" || invFormatRule === "right5") {
                const n = parseInt(invFormatRule.replace("right", ""), 10);
                if (n > 0 && rawInvNo.length >= n) fmtKey = rawInvNo.slice(-n).toLowerCase();
              }
              if (fmtKey && cleanRefSet.has(fmtKey) && !invFkByRef.has(fmtKey)) {
                invFkByRef.set(fmtKey, r.id);
              }
            }
          }
          if (data.length < 1000) break;
        }
      })().catch(() => { })
      : Promise.resolve(),
    cleanExtSet.size > 0
      ? (async () => {
        for (let from = 0; ; from += 1000) {
          const { data, error } = await supabase
            .from("accounting_direct_costs")
            .select("id, external_id")
            .eq("client_id", clientId)
            .order("id", { ascending: true })
            .range(from, from + 999);
          if (error || !Array.isArray(data) || data.length === 0) break;
          for (const r of data) {
            const k = String(r.external_id || "").trim().toLowerCase();
            if (k && cleanExtSet.has(k) && !expFkByExtId.has(k)) expFkByExtId.set(k, r.id);
          }
          if (data.length < 1000) break;
        }
      })().catch(() => { })
      : Promise.resolve(),
  ]);

  return { invFkByRef, expFkByExtId };
}

export async function resolveJobAndSlotDirect_({
  sbCtx,
  supabase,
  tabName = "Confirmed",
  jobUuid = null,
  itemUuid = null,
  entityTable = "pulse_job_invoices",
  rowNum = null,
  slotNum = null,
  jobClient = "",
  jobName = "",
  expectedProjectCode = "",
  allowFallbackByNames = true,
}) {
  let effectiveTab = tabName === "Pipeline" ? "Pipeline" : "Confirmed";
  let parsedRow = parseInt(rowNum, 10);
  let parsedSlot = parseInt(slotNum, 10);
  let job = null;
  let existingSlot = null;

  if (itemUuid && UUID_REGEX.test(String(itemUuid))) {
    const { data: directSlot } = await supabase
      .from(entityTable)
      .select("*")
      .eq("id", itemUuid)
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
        const dParentRow = parseValidSheetRow_(directJob.sheet_row_num);
        parsedRow = dParentRow !== null ? dParentRow + Number(directSlot.row_offset || 0) : NaN;
      }
    }
  }

  const tabType = effectiveTab === "Pipeline" ? "pipeline" : "confirmed";
  if (!job?.id && jobUuid && UUID_REGEX.test(String(jobUuid))) {
    const { data } = await supabase
      .from("pulse_jobs")
      .select("*")
      .eq("id", jobUuid)
      .eq("client_id", sbCtx.clientId)
      .maybeSingle();
    if (data?.id) {
      job = data;
      effectiveTab = data.tab_type === "pipeline" ? "Pipeline" : "Confirmed";
    }
  }

  if (!job?.id && !Number.isNaN(parsedRow) && parsedRow >= 2) {
    const { data: candidates } = await supabase
      .from("pulse_jobs")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("tab_type", tabType)
      .lte("sheet_row_num", parsedRow)
      .order("sheet_row_num", { ascending: false })
      .limit(1);
    const cand = candidates?.[0];
    if (cand && parsedRow <= Number(cand.sheet_row_num) + Math.max(0, Number(cand.sheet_child_row_count) || 0)) {
      job = cand;
    }
  }

  if (!job?.id && allowFallbackByNames && (expectedProjectCode || jobName || jobClient)) {
    const { data: tabJobs } = await fetchAllPagedRows(() =>
      supabase
        .from("pulse_jobs")
        .select("*")
        .eq("client_id", sbCtx.clientId)
        .eq("tab_type", tabType)
        .order("sheet_row_num", { ascending: true })
        .order("id", { ascending: true })
    );
    const norm = (v) => String(v ?? "").trim().toLowerCase();
    const cleanCode = norm(expectedProjectCode);
    const nc = norm(jobClient);
    const nj = norm(jobName);
    if (cleanCode && !["-", "n/a", "none"].includes(cleanCode)) {
      const codeMatches = (tabJobs || []).filter((j) => norm(j.project_code) === cleanCode);
      if (codeMatches.length === 1) {
        job = codeMatches[0];
      } else if (codeMatches.length > 1) {
        job =
          codeMatches.find((j) => (!nc || norm(j.customer_name) === nc) && (!nj || norm(j.job_name) === nj)) ||
          (nj ? codeMatches.find((j) => norm(j.job_name) === nj) : null) ||
          codeMatches[0];
      }
    }
    if (!job && (nc || nj)) {
      job =
        (tabJobs || []).find((j) => (!nc || norm(j.customer_name) === nc) && (!nj || norm(j.job_name) === nj)) ||
        (!nc && nj ? ((tabJobs || []).filter((j) => norm(j.job_name) === nj).length === 1 ? (tabJobs || []).find((j) => norm(j.job_name) === nj) : null) : null);
    }
  }

  return { effectiveTab, parsedRow, parsedSlot, job, existingSlot };
}

function remapVirtualRowInObject_(obj, rowDelta) {
  if (!obj || typeof obj !== "object" || !rowDelta) return obj;
  const next = { ...obj };
  if (Number.isInteger(next.rowNum)) next.rowNum += rowDelta;
  if (Array.isArray(next.slotUpdates)) {
    next.slotUpdates = next.slotUpdates.map((u) => (
      u && typeof u === "object" && Number.isInteger(u.rowNum)
        ? { ...u, rowNum: u.rowNum + rowDelta }
        : u
    ));
  }
  return next;
}

export function remapNormResForResponse_(normRes, realParentRowNum, virtualParentRowNum = 2) {
  const rowDelta = Number(realParentRowNum) - Number(virtualParentRowNum);
  const placeholderAdjustment = normRes?.placeholderAdjustment
    ? remapVirtualRowInObject_(normRes.placeholderAdjustment, rowDelta)
    : null;
  const normalizedSlots = Array.isArray(normRes?.normalizedSlots)
    ? normRes.normalizedSlots.map((u) => remapVirtualRowInObject_(u, rowDelta))
    : [];
  return { placeholderAdjustment, normalizedSlots };
}

export function mergePreservedJobExtraFields_(
  existingExtra,
  parsedExtra,
  { unlinkExternalRevenue = false, formulaOverridesToAdd = null } = {}
) {
  const next = { ...(parsedExtra && typeof parsedExtra === "object" ? parsedExtra : {}) };
  if (existingExtra && typeof existingExtra === "object") {
    for (const [k, v] of Object.entries(existingExtra)) {
      if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
      if (k === "_externalLinks" || k === "_formulaOverrides" || !k.startsWith("_")) continue;
      if (next[k] === undefined && v !== undefined) {
        next[k] = v;
      }
    }
    if (existingExtra._externalLinks && typeof existingExtra._externalLinks === "object") {
      const nextLinks = {};
      for (const [lk, lv] of Object.entries(existingExtra._externalLinks)) {
        if (lk === "__proto__" || lk === "constructor" || lk === "prototype") continue;
        if (unlinkExternalRevenue && lk === "revenue") continue;
        nextLinks[lk] = lv;
      }
      if (Object.keys(nextLinks).length > 0) {
        next._externalLinks = nextLinks;
      } else {
        delete next._externalLinks;
      }
    }
  }
  const hasNewOverrides =
    formulaOverridesToAdd && typeof formulaOverridesToAdd === "object" && Object.keys(formulaOverridesToAdd).length > 0;
  const existingOverrides =
    existingExtra?._formulaOverrides && typeof existingExtra._formulaOverrides === "object"
      ? existingExtra._formulaOverrides
      : null;
  if (existingOverrides || hasNewOverrides) {
    const mergedOverrides = {};
    for (const [ok, ov] of Object.entries(existingOverrides || {})) {
      if (ok === "__proto__" || ok === "constructor" || ok === "prototype") continue;
      mergedOverrides[ok] = ov;
    }
    for (const [ok, ov] of Object.entries(formulaOverridesToAdd || {})) {
      if (ok === "__proto__" || ok === "constructor" || ok === "prototype") continue;
      mergedOverrides[ok] = ov;
    }
    if (Object.keys(mergedOverrides).length > 0) {
      next._formulaOverrides = mergedOverrides;
    } else {
      delete next._formulaOverrides;
    }
  }
  return next;
}

export async function reconcileAndPersistJobSlotsDirect_({
  sbCtx,
  supabase,
  tabName = "Confirmed",
  job,
  normalizeKind = "invoice",
  extraChildRows = 0,
  jobBudgetOrRevenue = undefined,
  tolerances = null,
  repackSlots = true,
  skipCommit = false,
  skipBridgeSync = false,
  mutateProjectedGridFn,
}) {
  const { data: bp } = await getLiveClientTabGrid_(sbCtx, tabName);
  let headerRow = Array.isArray(bp?.values_grid?.[0]) ? [...bp.values_grid[0]] : [];
  if (
    headerRow.length === 0 &&
    (sbCtx?.phase8Mode === "pure_relational" || sbCtx?.phase9CalcMode === "pure_relational" || sbCtx?.gridStorageRetired)
  ) {
    headerRow = buildCanonicalJobTabHeaderRow(tabName, {
      isJobCosting: Boolean(job?.is_job_costing || sbCtx?.metadata?.jobCosting),
    });
  }
  if (headerRow.length === 0) return { handled: false };

  const layoutSelectCols =
    "entity_type, entity_id, parent_entity_id, sheet_row_num, child_row_count, row_offset, slot_index, sheet_cell_formulas, sheet_cell_notes, layout_metadata";
  const fetchJobLayoutRows = async () => {
    try {
      const byEntity = [];
      const byParent = [];
      for (let from = 0; ; from += 1000) {
        const { data, error } = await supabase
          .from("pulse_sheet_bridge_layout_map")
          .select(layoutSelectCols)
          .eq("client_id", sbCtx.clientId)
          .eq("tab_name", tabName)
          .eq("entity_id", job.id)
          .order("id", { ascending: true })
          .range(from, from + 999);
        if (error || !Array.isArray(data) || data.length === 0) break;
        byEntity.push(...data);
        if (data.length < 1000) break;
      }
      for (let from = 0; ; from += 1000) {
        const { data, error } = await supabase
          .from("pulse_sheet_bridge_layout_map")
          .select(layoutSelectCols)
          .eq("client_id", sbCtx.clientId)
          .eq("tab_name", tabName)
          .eq("parent_entity_id", job.id)
          .order("id", { ascending: true })
          .range(from, from + 999);
        if (error || !Array.isArray(data) || data.length === 0) break;
        byParent.push(...data);
        if (data.length < 1000) break;
      }
      const map = new Map();
      for (const row of [...byEntity, ...byParent]) {
        if (row?.entity_type && row?.entity_id) {
          map.set(`${row.entity_type}:${row.entity_id}`, row);
        }
      }
      return map;
    } catch {
      return new Map();
    }
  };

  const [invRes, expRes, retRes, bridgeLayoutByEntityKey, seriesRow] = await Promise.all([
    supabase
      .from("pulse_job_invoices")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("job_id", job.id)
      .order("row_offset", { ascending: true })
      .order("slot_index", { ascending: true }),
    supabase
      .from("pulse_job_expenses")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("job_id", job.id)
      .order("row_offset", { ascending: true })
      .order("slot_index", { ascending: true }),
    supabase
      .from("pulse_retainer_periods")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("job_id", job.id)
      .order("period_index", { ascending: true }),
    fetchJobLayoutRows(),
    job.retainer_series_id
      ? (async () => {
        try {
          const { data } = await supabase
            .from("pulse_retainer_series")
            .select("id, series_type")
            .eq("id", job.retainer_series_id)
            .eq("client_id", sbCtx.clientId)
            .maybeSingle();
          return data || null;
        } catch {
          return null;
        }
      })()
      : Promise.resolve(null),
  ]);

  if (invRes.error) throw new Error(`Failed loading invoices for job ${job.id}: ${invRes.error.message}`);
  if (expRes.error) throw new Error(`Failed loading expenses for job ${job.id}: ${expRes.error.message}`);

  const existingInvs = invRes.data || [];
  const existingExps = expRes.data || [];
  const existingRetPeriods = retRes.data || [];

  const jobPinLayout = bridgeLayoutByEntityKey.get(`job:${job.id}`);
  const jobPinRow = parseValidSheetRow_(jobPinLayout?.sheet_row_num);
  const jobPinChild = Number(jobPinLayout?.child_row_count) || 0;
  const maxExistingOffset = Math.max(
    0,
    Number(job.sheet_child_row_count) || 0,
    jobPinChild,
    existingRetPeriods.length,
    ...existingInvs.map((i) => Number(i.row_offset) || 0),
    ...existingExps.map((e) => Number(e.row_offset) || 0)
  );
  const isolatedChildCount = maxExistingOffset + Math.max(0, extraChildRows);
  const realParentRow = jobPinRow ?? parseValidSheetRow_(job.sheet_row_num) ?? 2;
  const isoRowDelta = realParentRow - 2;
  const isolatedBridgeLayoutByEntityKey = new Map();
  for (const [lk, lv] of bridgeLayoutByEntityKey.entries()) {
    if (!lv || typeof lv !== "object") continue;
    if (lv.entity_type === "job" && lv.entity_id === job.id) {
      isolatedBridgeLayoutByEntityKey.set(lk, {
        ...lv,
        sheet_row_num: 2,
        child_row_count: maxExistingOffset,
      });
    } else {
      const lvRow = parseValidSheetRow_(lv.sheet_row_num);
      isolatedBridgeLayoutByEntityKey.set(lk, {
        ...lv,
        ...(lvRow !== null ? { sheet_row_num: Math.max(2, lvRow - isoRowDelta) } : {}),
      });
    }
  }
  const isolatedJob = {
    ...job,
    sheet_row_num: 2,
    sheet_child_row_count: maxExistingOffset,
  };

  const projected = projectPhase8ModelToTabGrid({
    tabName,
    jobs: [isolatedJob],
    invoicesByJobId: new Map([[job.id, existingInvs]]),
    expensesByJobId: new Map([[job.id, existingExps]]),
    retainerPeriodsByJobId: new Map([[job.id, existingRetPeriods]]),
    seriesById: seriesRow?.id ? new Map([[seriesRow.id, seriesRow]]) : null,
    bridgeLayoutByEntityKey: isolatedBridgeLayoutByEntityKey,
    baseValuesGrid: [[...headerRow]],
    baseFormulasGrid: [[...headerRow]],
    baseNotesGrid: {},
  });

  const valuesGrid = projected.valuesGrid;
  const formulasGrid = projected.formulasGrid;
  const notesGrid = projected.notesGrid;

  if (isoRowDelta !== 0) {
    shiftIsolatedGridFormulas_(formulasGrid, realParentRow, realParentRow + isolatedChildCount + 5, -isoRowDelta);
  }

  const ensureRowLen = (r0) => {
    while (valuesGrid.length <= r0) valuesGrid.push([]);
    while (formulasGrid.length <= r0) formulasGrid.push([]);
    if (!Array.isArray(valuesGrid[r0])) valuesGrid[r0] = [];
    if (!Array.isArray(formulasGrid[r0])) formulasGrid[r0] = [];
    while (valuesGrid[r0].length < Math.max(headerRow.length, 108)) valuesGrid[r0].push("");
    while (formulasGrid[r0].length < Math.max(headerRow.length, 108)) formulasGrid[r0].push("");
  };
  for (let r0 = 0; r0 <= 1 + isolatedChildCount; r0++) {
    ensureRowLen(r0);
    if (r0 > 1 + maxExistingOffset) {
      const curVat = job.vat_applicable || "";
      valuesGrid[r0][0] = job.customer_name || "";
      valuesGrid[r0][1] = job.job_name || "";
      valuesGrid[r0][34] = curVat;
      formulasGrid[r0][0] = job.customer_name || "";
      formulasGrid[r0][1] = job.job_name || "";
      formulasGrid[r0][34] = curVat;
    }
  }

  const group = {
    parentRowNum: 2,
    lastRowNum: 2 + isolatedChildCount,
    allRowNums: Array.from({ length: 1 + isolatedChildCount }, (_, idx) => 2 + idx),
    parentRow: valuesGrid[1],
    allRows: valuesGrid,
  };

  const appendVirtualChildRow = () => {
    const newVRowNum = (group.allRowNums[group.allRowNums.length - 1] || 2) + 1;
    const r0 = newVRowNum - 1;
    ensureRowLen(r0);
    const curClient = String(valuesGrid[1]?.[0] ?? job.customer_name ?? "");
    const curJob = String(valuesGrid[1]?.[1] ?? job.job_name ?? "");
    const curVat = String(valuesGrid[1]?.[34] ?? job.vat_applicable ?? "");
    valuesGrid[r0][0] = curClient;
    valuesGrid[r0][1] = curJob;
    valuesGrid[r0][34] = curVat;
    formulasGrid[r0][0] = curClient;
    formulasGrid[r0][1] = curJob;
    formulasGrid[r0][34] = curVat;
    group.allRowNums.push(newVRowNum);
    group.lastRowNum = newVRowNum;
    return newVRowNum;
  };

  const writeCell = (r0, c0, rawInput, cellOpts) =>
    writeVirtualGridCell_(valuesGrid, formulasGrid, tabName, r0, c0, rawInput, cellOpts);

  const mutRes = await mutateProjectedGridFn({
    group,
    valuesGrid,
    formulasGrid,
    notesGrid,
    headerRow,
    existingInvs,
    existingExps,
    existingRetPeriods,
    writeCell,
    appendVirtualChildRow,
  });
  if (mutRes?.abortHandledFalse) return { handled: false };
  if (mutRes?.shortCircuitResult) return mutRes.shortCircuitResult;

  // Evaluate any active "=" formulas (e.g. JobCosting =if(I2=0,"",I2)) in memory before slot normalization
  let hasActiveIsoFormula = false;
  for (let r0 = 1; r0 < formulasGrid.length && !hasActiveIsoFormula; r0++) {
    const fRow = formulasGrid[r0];
    if (!Array.isArray(fRow)) continue;
    for (let c0 = 0; c0 < fRow.length; c0++) {
      if (typeof fRow[c0] === "string" && fRow[c0].trim().startsWith("=")) {
        hasActiveIsoFormula = true;
        break;
      }
    }
  }
  if (hasActiveIsoFormula) {
    const beforeEvalValues = valuesGrid.map((r) => (Array.isArray(r) ? [...r] : []));
    const { evaluateJobCostingTabFormulasInMemory } = await import("./nativeGridWorkspace.js");
    const evalTabObj = {
      name: tabName,
      valuesGrid: valuesGrid.map((r) => (Array.isArray(r) ? [...r] : [])),
      formulasGrid,
      notesGrid,
    };
    await evaluateJobCostingTabFormulasInMemory(sbCtx, {}, evalTabObj, { maxRow1: valuesGrid.length + 2 }).catch(() => false);
    const evaluatedGrid = evalTabObj.valuesGrid || [];
    for (let r0 = 1; r0 < evaluatedGrid.length; r0++) {
      ensureRowLen(r0);
      const eRow = evaluatedGrid[r0] || [];
      const fRow = formulasGrid[r0] || [];
      const prevRow = beforeEvalValues[r0] || [];
      for (let c0 = 0; c0 < eRow.length; c0++) {
        let nextV = eRow[c0];
        if (typeof fRow[c0] === "string" && fRow[c0].trim().startsWith("=")) {
          const prevV = prevRow[c0];
          if (isSheetErrorCellVal_(nextV) && prevV !== undefined && prevV !== null && prevV !== "" && !isSheetErrorCellVal_(prevV)) {
            nextV = prevV;
          }
        }
        valuesGrid[r0][c0] = nextV;
      }
    }
    group.parentRow = valuesGrid[1];
  }

  const kindsToNorm =
    normalizeKind === "both"
      ? ["invoice", "expense"]
      : normalizeKind
        ? [normalizeKind]
        : [];

  let combinedNormRes = {
    placeholderAdjustment: null,
    batchData: [],
    relocations: [],
    normalizedSlots: [],
    clearedEmptyChildRows: [],
  };
  let notesDidChange = Boolean(mutRes?.notesChanged);
  const invRelocMap = new Map();
  const expRelocMap = new Map();

  if (kindsToNorm.length > 0) {
    const { runAdjustAndNormalizeJobSlots_ } = await import("./workspaces.js");
    for (const k of kindsToNorm) {
      const budgetArg =
        typeof jobBudgetOrRevenue === "object" && jobBudgetOrRevenue !== null
          ? jobBudgetOrRevenue[k]
          : k === (mutRes?.budgetKind || kindsToNorm[0])
            ? jobBudgetOrRevenue
            : undefined;
      const nRes = await runAdjustAndNormalizeJobSlots_(
        null,
        sbCtx.clientSheetId || "",
        tabName,
        group,
        k,
        {
          jobBudgetOrRevenue: mutRes?.effectiveBudgetOrRevenue?.[k] ?? budgetArg,
          masterSheetId: sbCtx.masterSheetId || "",
          preloadedTolerances: tolerances,
          skipUngroup: true,
          inMemoryOnly: true,
        }
      );
      applyA1BatchToVirtualGrid_(valuesGrid, formulasGrid, nRes?.batchData, tabName);
      group.allRows = valuesGrid;
      group.lastRowNum = group.allRowNums.length > 0 ? Math.max(...group.allRowNums) : 2;
      if (relocateVirtualGridNotes_(notesGrid, nRes?.relocations, k, tabName)) {
        notesDidChange = true;
      }
      for (const rel of nRes?.relocations || []) {
        if (!rel?.fromRow || !rel?.fromSlot || !rel?.toRow || !rel?.toSlot) continue;
        const fromKey = `${rel.fromRow - 2}:${rel.fromSlot - 1}`;
        const toKey = `${rel.toRow - 2}:${rel.toSlot - 1}`;
        if (k === "invoice") invRelocMap.set(toKey, fromKey);
        else expRelocMap.set(toKey, fromKey);
      }
      if (k === kindsToNorm[0]) {
        combinedNormRes = {
          placeholderAdjustment: nRes?.placeholderAdjustment || null,
          batchData: [...(nRes?.batchData || [])],
          relocations: [...(nRes?.relocations || [])],
          normalizedSlots: [...(nRes?.normalizedSlots || [])],
          clearedEmptyChildRows: [...(nRes?.clearedEmptyChildRows || [])],
          byKind: { [k]: nRes },
        };
      } else {
        combinedNormRes.batchData.push(...(nRes?.batchData || []));
        combinedNormRes.relocations.push(...(nRes?.relocations || []));
        combinedNormRes.normalizedSlots.push(...(nRes?.normalizedSlots || []));
        if (Array.isArray(nRes?.clearedEmptyChildRows) && nRes.clearedEmptyChildRows.length > 0) {
          combinedNormRes.clearedEmptyChildRows = Array.from(
            new Set([...(combinedNormRes.clearedEmptyChildRows || []), ...nRes.clearedEmptyChildRows])
          );
        }
        combinedNormRes.byKind[k] = nRes;
      }
    }
  }

  if (Array.isArray(mutRes?.rowOffsetRelocations)) {
    for (const rel of mutRes.rowOffsetRelocations) {
      const fromOff = Number(rel?.fromOffset);
      const toOff = Number(rel?.toOffset);
      if (!Number.isInteger(fromOff) || !Number.isInteger(toOff) || fromOff < 0 || toOff < 0) continue;
      for (let s = 0; s < 3; s++) {
        invRelocMap.set(`${toOff}:${s}`, `${fromOff}:${s}`);
        expRelocMap.set(`${toOff}:${s}`, `${fromOff}:${s}`);
      }
    }
  }

  // Also clear A:B:AI on any newly appended extra child row left completely empty after normalization,
  // and prune trailing empty child rows when bulk-rewriting/shrinking slots (e.g. hasInvoices: true)
  const hasRowOtherData_ = (r0) => {
    const vRow = valuesGrid[r0] || [];
    const fRow = formulasGrid[r0] || [];
    return (
      vRow.some((val, idx) => idx > 1 && idx !== 34 && String(val ?? "").trim() !== "") ||
      fRow.some((val, idx) => idx > 1 && idx !== 34 && typeof val === "string" && val.startsWith("="))
    );
  };
  const clearChildMetaCols_ = (r0) => {
    valuesGrid[r0][0] = "";
    valuesGrid[r0][1] = "";
    valuesGrid[r0][34] = "";
    formulasGrid[r0][0] = "";
    formulasGrid[r0][1] = "";
    formulasGrid[r0][34] = "";
  };
  for (let r0 = 2; r0 < valuesGrid.length; r0++) {
    if (!hasRowOtherData_(r0) && r0 > 1 + maxExistingOffset) {
      clearChildMetaCols_(r0);
    }
  }
  if (mutRes?.pruneEmptyChildRows && existingRetPeriods.length === 0) {
    for (let r0 = valuesGrid.length - 1; r0 >= 2; r0--) {
      if (hasRowOtherData_(r0)) break;
      clearChildMetaCols_(r0);
    }
  }

  if (isoRowDelta !== 0) {
    shiftIsolatedGridFormulas_(formulasGrid, 2, valuesGrid.length + 2, isoRowDelta);
  }

  const parsed = parseTabGridToRelationalModel({
    clientId: sbCtx.clientId,
    clientName: sbCtx.clientName,
    tabName,
    valuesGrid,
    formulasGrid,
    notesGrid,
  });
  const parsedJob = parsed?.jobs?.[0];
  if (!parsedJob) {
    throw new Error(`Failed parsing reconciled ${tabName} job ${job.id}`);
  }

  const jobSplit = splitEntityFormulasAndNotes({
    entityType: "job",
    record: parsedJob,
    tabName,
  });

  const jobUpdatePayload = {
    sheet_child_row_count: Math.max(0, Number(parsedJob.sheet_child_row_count) || 0),
    customer_name: parsedJob.customer_name || "",
    job_name: parsedJob.job_name || "",
    project_code: parsedJob.project_code || "",
    date_confirmed: parsedJob.date_confirmed || "",
    lead_source: parsedJob.lead_source || "",
    uneven_split: parsedJob.uneven_split || "",
    revenue: parsedJob.revenue ?? 0,
    direct_costs: parsedJob.direct_costs ?? 0,
    recharged_expenses: parsedJob.recharged_expenses ?? 0,
    vat_applicable: parsedJob.vat_applicable || "",
    job_type: parsedJob.job_type || "",
    product_line: parsedJob.product_line || "",
    start_date: parsedJob.start_date || "",
    end_date: parsedJob.end_date || "",
    no_end_date: Boolean(parsedJob.no_end_date),
    likelihood_pct: parsedJob.likelihood_pct ?? null,
    copied_to_confirmed: parsedJob.copied_to_confirmed || "",
    is_job_costing: Boolean(parsedJob.is_job_costing),
    jc_start_date: parsedJob.jc_start_date || "",
    jc_end_date: parsedJob.jc_end_date || "",
    jc_fixed_variable: parsedJob.jc_fixed_variable || "",
    jc_job_revenue: parsedJob.jc_job_revenue ?? null,
    jc_likelihood_input: parsedJob.jc_likelihood_input ?? null,
    jc_contractor_costs: parsedJob.jc_contractor_costs ?? null,
    jc_external_costs: parsedJob.jc_external_costs ?? null,
    jc_prop_succ_fee_pct: parsedJob.jc_prop_succ_fee_pct ?? null,
    jc_prop_succ_fee_rec: parsedJob.jc_prop_succ_fee_rec || "",
    jc_inv_no: parsedJob.jc_inv_no || "",
    raw_scalars: parsedJob.raw_scalars || {},
    custom_formulas: parsedJob.custom_formulas || {},
    field_formulas: jobSplit.fieldFormulas,
    extra_fields: mergePreservedJobExtraFields_(job.extra_fields, parsedJob.extra_fields, {
      unlinkExternalRevenue: Boolean(mutRes?.unlinkExternalRevenue),
      formulaOverridesToAdd: mutRes?.formulaOverridesToAdd || null,
    }),
    cell_notes: parsedJob.cell_notes || {},
    field_notes: jobSplit.fieldNotes,
  };

  const { data: savedJobRow, error: jobUpdErr } = await supabase
    .from("pulse_jobs")
    .update(jobUpdatePayload)
    .eq("id", job.id)
    .eq("client_id", sbCtx.clientId)
    .select("*")
    .single();
  if (jobUpdErr) throw new Error(`Failed updating reconciled job ${job.id}: ${jobUpdErr.message}`);

  if (
    existingRetPeriods.length > 0 &&
    (
      jobUpdatePayload.customer_name !== String(job.customer_name || "") ||
      jobUpdatePayload.job_name !== String(job.job_name || "") ||
      jobUpdatePayload.vat_applicable !== String(job.vat_applicable || "")
    )
  ) {
    await Promise.all(
      existingRetPeriods.map((rp) => {
        const nextChildCols = { ...(rp.metadata?.childCols || {}), "34": jobUpdatePayload.vat_applicable };
        return supabase
          .from("pulse_retainer_periods")
          .update({
            customer_name: jobUpdatePayload.customer_name,
            job_name: jobUpdatePayload.job_name,
            metadata: { ...(rp.metadata || {}), childCols: nextChildCols },
          })
          .eq("id", rp.id)
          .eq("client_id", sbCtx.clientId);
      })
    );
  }

  await syncRetainerSeriesOnParentEdit_(supabase, sbCtx, job, jobUpdatePayload);

  // Batch lookup FKs for any parsed invoice refs / expense external IDs
  const periodIdByIdx = new Map(existingRetPeriods.map((p) => [Number(p.period_index), p.id]));
  const parsedInvs = Array.isArray(parsedJob.invoices) ? parsedJob.invoices : [];
  const parsedExps = Array.isArray(parsedJob.expenses) ? parsedJob.expenses : [];
  const { invFkByRef, expFkByExtId } = await resolveSlotFkMapsDirect_(supabase, sbCtx.clientId, {
    invoiceRefs: parsedInvs.filter((i) => !i.is_placeholder && i.invoice_ref).map((i) => i.invoice_ref),
    expenseIds: parsedExps.filter((e) => !e.is_placeholder && e.external_app_id).map((e) => e.external_app_id),
  });

  // Match & diff-persist pulse_job_invoices
  const usedInvIds = new Set();
  const invByCoord = new Map(existingInvs.map((e) => [`${e.row_offset}:${e.slot_index}`, e]));
  const relocatedInvSources = new Set(invRelocMap.values());
  const invsToUpdate = [];
  const invsToInsert = [];

  parsedInvs.forEach((pInv, idx) => {
    const refLow = String(pInv.invoice_ref || "").trim().toLowerCase();
    const coordKey = `${pInv.row_offset}:${pInv.slot_index}`;
    let matchedPre = null;
    if (!pInv.is_placeholder && refLow) {
      matchedPre = existingInvs.find(
        (e) => !usedInvIds.has(e.id) && !e.is_placeholder && String(e.invoice_ref || "").trim().toLowerCase() === refLow
      ) || null;
    }
    if (!matchedPre && invRelocMap.has(coordKey)) {
      const candidate = invByCoord.get(invRelocMap.get(coordKey));
      if (candidate && !usedInvIds.has(candidate.id)) matchedPre = candidate;
    }
    if (!matchedPre && !relocatedInvSources.has(coordKey)) {
      const candidate = invByCoord.get(coordKey);
      if (candidate && !usedInvIds.has(candidate.id)) matchedPre = candidate;
    }
    if (matchedPre) usedInvIds.add(matchedPre.id);

    const invSplit = splitEntityFormulasAndNotes({
      entityType: "job_invoice",
      record: pInv,
      tabName,
    });
    const stInvLow = String(pInv.status || "").trim().toLowerCase();
    const isRealInvNoRef = Boolean(
      !refLow &&
      matchedPre &&
      !matchedPre.is_placeholder &&
      (stInvLow.includes("sent") || stInvLow.includes("paid"))
    );
    const effectiveInvIsPlaceholder = isRealInvNoRef ? false : Boolean(pInv.is_placeholder);
    const resolvedAccInvId = !effectiveInvIsPlaceholder
      ? (refLow
        ? (invFkByRef.get(refLow) ?? (matchedPre && String(matchedPre.invoice_ref || "").trim().toLowerCase() === refLow ? matchedPre.accounting_invoice_id : null) ?? null)
        : (matchedPre && !matchedPre.is_placeholder ? (matchedPre.accounting_invoice_id ?? null) : null))
      : null;

    const payload = {
      job_id: job.id,
      client_id: sbCtx.clientId,
      client_name: sbCtx.clientName,
      retainer_period_id: Number(pInv.row_offset) >= 1 ? (periodIdByIdx.get(Number(pInv.row_offset) - 1) || null) : null,
      accounting_invoice_id: resolvedAccInvId,
      row_offset: pInv.row_offset,
      slot_index: pInv.slot_index,
      slot_order: pInv.slot_order ?? idx,
      amount: pInv.amount ?? 0,
      of_which_recharged: pInv.of_which_recharged ?? 0,
      invoice_ref: pInv.invoice_ref || "",
      send_date: pInv.send_date || "",
      days_to_pay: pInv.days_to_pay ?? null,
      status: pInv.status || "",
      cost_month: pInv.cost_month || "",
      description: matchedPre?.description || pInv.description || "",
      is_placeholder: effectiveInvIsPlaceholder,
      raw_cells: Array.isArray(pInv.raw_cells) ? pInv.raw_cells : [],
      custom_formulas: pInv.custom_formulas || {},
      field_formulas: invSplit.fieldFormulas,
      cell_notes: pInv.cell_notes || {},
      field_notes: invSplit.fieldNotes,
    };

    if (matchedPre) invsToUpdate.push({ id: matchedPre.id, payload });
    else invsToInsert.push(payload);
  });

  const invIdsToDelete = existingInvs.filter((e) => !usedInvIds.has(e.id)).map((e) => e.id);
  const persistedInvs = [];

  if (invIdsToDelete.length > 0) {
    const { error: delInvErr } = await supabase
      .from("pulse_job_invoices")
      .delete()
      .in("id", invIdsToDelete)
      .eq("client_id", sbCtx.clientId);
    if (delInvErr) throw new Error(`Failed pruning removed job invoices: ${delInvErr.message}`);
  }
  if (invsToUpdate.length > 0) {
    const updResults = await Promise.all(
      invsToUpdate.map(({ id, payload }) =>
        supabase.from("pulse_job_invoices").update(payload).eq("id", id).eq("client_id", sbCtx.clientId).select("*").single()
      )
    );
    for (const r of updResults) {
      if (r.error) throw new Error(`Failed updating job invoice: ${r.error.message}`);
      if (r.data) persistedInvs.push(r.data);
    }
  }
  if (invsToInsert.length > 0) {
    const { data: insData, error: insInvErr } = await supabase
      .from("pulse_job_invoices")
      .insert(invsToInsert)
      .select("*");
    if (insInvErr) throw new Error(`Failed inserting job invoices: ${insInvErr.message}`);
    if (Array.isArray(insData)) persistedInvs.push(...insData);
  }

  // Match & diff-persist pulse_job_expenses
  const usedExpIds = new Set();
  const expByCoord = new Map(existingExps.map((e) => [`${e.row_offset}:${e.slot_index}`, e]));
  const relocatedExpSources = new Set(expRelocMap.values());
  const expsToUpdate = [];
  const expsToInsert = [];

  parsedExps.forEach((pExp, idx) => {
    const extLow = String(pExp.external_app_id || "").trim().toLowerCase();
    const coordKey = `${pExp.row_offset}:${pExp.slot_index}`;
    let matchedPre = null;
    if (!pExp.is_placeholder && extLow) {
      matchedPre = existingExps.find(
        (e) => !usedExpIds.has(e.id) && !e.is_placeholder && String(e.external_app_id || "").trim().toLowerCase() === extLow
      ) || null;
    }
    if (!matchedPre && expRelocMap.has(coordKey)) {
      const candidate = expByCoord.get(expRelocMap.get(coordKey));
      if (candidate && !usedExpIds.has(candidate.id)) matchedPre = candidate;
    }
    if (!matchedPre && !relocatedExpSources.has(coordKey)) {
      const candidate = expByCoord.get(coordKey);
      if (candidate && !usedExpIds.has(candidate.id)) matchedPre = candidate;
    }
    if (matchedPre) usedExpIds.add(matchedPre.id);

    const expSplit = splitEntityFormulasAndNotes({
      entityType: "job_expense",
      record: pExp,
      tabName,
    });
    const stExpLow = String(pExp.status || "").trim().toLowerCase();
    const isRealExpNoId = Boolean(
      !extLow &&
      matchedPre &&
      !matchedPre.is_placeholder &&
      (stExpLow.includes("received") || stExpLow.includes("paid") || stExpLow.includes("approved") || stExpLow.includes("bill"))
    );
    const effectiveExpIsPlaceholder = isRealExpNoId ? false : Boolean(pExp.is_placeholder);
    const resolvedAccDcId = !effectiveExpIsPlaceholder
      ? (extLow
        ? (expFkByExtId.get(extLow) ?? (matchedPre && String(matchedPre.external_app_id || "").trim().toLowerCase() === extLow ? matchedPre.accounting_direct_cost_id : null) ?? null)
        : (matchedPre && !matchedPre.is_placeholder ? (matchedPre.accounting_direct_cost_id ?? null) : null))
      : null;

    const payload = {
      job_id: job.id,
      client_id: sbCtx.clientId,
      client_name: sbCtx.clientName,
      retainer_period_id: Number(pExp.row_offset) >= 1 ? (periodIdByIdx.get(Number(pExp.row_offset) - 1) || null) : null,
      accounting_direct_cost_id: resolvedAccDcId,
      row_offset: pExp.row_offset,
      slot_index: pExp.slot_index,
      slot_order: pExp.slot_order ?? idx,
      description: pExp.description || "",
      amount: pExp.amount ?? 0,
      vat_applicable: pExp.vat_applicable || "",
      received_date: pExp.received_date || "",
      days_to_pay: pExp.days_to_pay ?? null,
      status: pExp.status || "",
      external_app_id: pExp.external_app_id || "",
      is_placeholder: effectiveExpIsPlaceholder,
      raw_cells: Array.isArray(pExp.raw_cells) ? pExp.raw_cells : [],
      custom_formulas: pExp.custom_formulas || {},
      field_formulas: expSplit.fieldFormulas,
      cell_notes: pExp.cell_notes || {},
      field_notes: expSplit.fieldNotes,
    };

    if (matchedPre) expsToUpdate.push({ id: matchedPre.id, payload });
    else expsToInsert.push(payload);
  });

  const expIdsToDelete = existingExps.filter((e) => !usedExpIds.has(e.id)).map((e) => e.id);
  const persistedExps = [];

  if (expIdsToDelete.length > 0) {
    const { error: delExpErr } = await supabase
      .from("pulse_job_expenses")
      .delete()
      .in("id", expIdsToDelete)
      .eq("client_id", sbCtx.clientId);
    if (delExpErr) throw new Error(`Failed pruning removed job expenses: ${delExpErr.message}`);
  }
  if (expsToUpdate.length > 0) {
    const updResults = await Promise.all(
      expsToUpdate.map(({ id, payload }) =>
        supabase.from("pulse_job_expenses").update(payload).eq("id", id).eq("client_id", sbCtx.clientId).select("*").single()
      )
    );
    for (const r of updResults) {
      if (r.error) throw new Error(`Failed updating job expense: ${r.error.message}`);
      if (r.data) persistedExps.push(r.data);
    }
  }
  if (expsToInsert.length > 0) {
    const { data: insData, error: insExpErr } = await supabase
      .from("pulse_job_expenses")
      .insert(expsToInsert)
      .select("*");
    if (insExpErr) throw new Error(`Failed inserting job expenses: ${insExpErr.message}`);
    if (Array.isArray(insData)) persistedExps.push(...insData);
  }

  if (!skipBridgeSync) {
    await syncJobBridgeLayoutAfterDirectWrite(supabase, sbCtx, { tabName, jobId: job.id, repackSlots });
  }
  const { data: refreshedJob } = await supabase
    .from("pulse_jobs")
    .select("*")
    .eq("id", job.id)
    .eq("client_id", sbCtx.clientId)
    .maybeSingle();

  if (!skipCommit) {
    await commitDirectRelationalProjectionToEngine_(sbCtx, [tabName], {
      ...(notesDidChange ? { notesChangedTabs: [tabName], allowClearAllNotesTabs: [tabName] } : {}),
    });
  }

  return {
    handled: true,
    job: refreshedJob || savedJobRow,
    parsedJob,
    persistedInvs,
    persistedExps,
    normRes: combinedNormRes,
    mutRes,
    notesDidChange,
  };
}

export async function addNewJobDirect({
  clientSheetId,
  clientName,
  targetTab,
  jobData,
  defaultDaysToPay = 30,
  tolerances = null,
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "jobs")) return { handled: false };

  const effectiveTab = targetTab === "Pipeline" ? "Pipeline" : "Confirmed";
  const isConfTarget = effectiveTab === "Confirmed";
  const isRetainerJob = String(jobData?.projectRetainer || "").trim().toLowerCase() === "retainer";
  const isConfirmedRetainer = isConfTarget && isRetainerJob;
  if (isConfirmedRetainer) {
    return { handled: false };
  }

  const supabase = getSupabaseAdmin();
  const [{ data: bp }, kiRes, effectiveTols] = await Promise.all([
    getLiveClientTabGrid_(sbCtx, effectiveTab),
    getLiveClientTabGrid_(sbCtx, "KeyInfo").catch(() => ({ data: null })),
    tolerances
      ? Promise.resolve(tolerances)
      : getToleranceValues(null, sbCtx.masterSheetId || clientSheetId, {
        clientName: sbCtx.clientName,
        clientId: sbCtx.clientId,
      }).catch(() => null),
  ]);
  let headerRow = Array.isArray(bp?.values_grid?.[0]) ? bp.values_grid[0] : [];
  if (
    headerRow.length === 0 &&
    (sbCtx.storageMode === "pure_relational" || sbCtx.phase9CalcMode === "pure_relational" || sbCtx.jobsMode === "relational")
  ) {
    const tkiStyle = await loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null);
    const jcFlag =
      String(tkiStyle?.job_costing_style || "").trim().toLowerCase() === "jobcosting" ||
      Boolean(sbCtx?.metadata?.jobCosting);
    headerRow = buildCanonicalJobTabHeaderRow(effectiveTab, { isJobCosting: jcFlag });
  }
  if (headerRow.length === 0) return { handled: false };
  const isJobCosting = isJobCostingStyle({ headers: headerRow });

  // Guard: verify KeyInfo!D16 uneven split permission before mutating
  const rawSplitInput = sanitizeFormulaInput(jobData?.unevenSplit || jobData?.splitStr || "");
  if (rawSplitInput && String(rawSplitInput).trim().toLowerCase().startsWith("[split]")) {
    const d16Val = String(kiRes?.data?.values_grid?.[15]?.[3] ?? "").trim().toLowerCase();
    if (d16Val !== "yes") {
      throw Object.assign(
        new Error("Uneven revenue splits are not enabled for this client."),
        { statusCode: 400 }
      );
    }
  }

  let clientDefaultDays = Number.isInteger(defaultDaysToPay) && defaultDaysToPay >= 0 && defaultDaysToPay <= 365
    ? defaultDaysToPay
    : 30;
  const b52Val = parseInt(effectiveTols?.defaultDaysToPay, 10);
  if (!Number.isNaN(b52Val) && b52Val >= 0 && b52Val <= 365) {
    clientDefaultDays = b52Val;
  }

  const formattedDateConf = toSheetDateFormat(jobData.dateConfirmed || jobData.dateAdded || new Date());
  const resolvedStartStr = toSheetDateFormat(jobData.startDate);
  const resolvedEndDate = isRetainerJob
    ? ((jobData.endDate && !jobData.noEndDate && !isNoEndDateSentinel(jobData.endDate)) ? toSheetDateFormat(jobData.endDate) : NO_END_DATE_SHEET_VALUE)
    : (isNoEndDateSentinel(jobData.endDate) ? NO_END_DATE_SHEET_VALUE : toSheetDateFormat(jobData.endDate));
  const parsedRev = parseFloat(jobData.jobRevenue ?? jobData.revenue) || 0;
  const parsedDir = parseFloat(jobData.directCosts) || 0;
  const parsedRechgd = isConfTarget ? Math.round((parseFloat(jobData.rechargedExpenses) || 0) * 100) / 100 : 0;
  const hasExplicitLikelihood =
    effectiveTab === "Pipeline" &&
    jobData.likelihood !== undefined &&
    jobData.likelihood !== null &&
    String(jobData.likelihood).trim() !== "";
  const formattedLikelihood =
    effectiveTab === "Pipeline"
      ? (hasExplicitLikelihood ? (normalizeLikelihoodInput(jobData.likelihood) || "") : "")
      : "100%";

  const invArrRaw = Array.isArray(jobData?.invoices) ? jobData.invoices : [];
  const finalInvoicesList = [];
  invArrRaw.forEach((inv, idx) => {
    const amt = parseFloat(inv.amount) || 0;
    const rechAmt = isConfTarget ? Math.round((parseFloat(inv.ofWhichRechgd) || 0) * 100) / 100 : 0;
    const costMonth = isConfTarget && rechAmt > 0 ? sanitizeFormulaInput(String(inv.costMonth || "").trim()) : "";
    const ref = sanitizeFormulaInput(stripSheetTextEscape(inv.invoiceNo || ""));
    const sent = toSheetDateFormat(inv.sentDate);
    let days = clientDefaultDays;
    if (inv.daysToPay !== undefined && inv.daysToPay !== null && inv.daysToPay !== "") {
      const sDays = String(inv.daysToPay).trim();
      if (!/^[0-9]{4}[-/]/.test(sDays) && !/[A-Za-z]{3}/.test(sDays)) {
        const p = parseInt(sDays.replace(/[^\d-]/g, ""), 10);
        if (!Number.isNaN(p) && p >= 0 && p <= 365) days = p;
      }
    }
    const st = sanitizeFormulaInput(canonicalizeInvoiceStatus(inv.status) || "");
    if (amt > 0 || rechAmt > 0 || ref || sent || st) {
      const rowOffset = inv.rowOffset !== undefined ? inv.rowOffset : Math.floor(idx / 3);
      const slotNum = inv.slotNum || ((idx % 3) + 1);
      finalInvoicesList.push({ rowOffset, slotNum, amt, ref, sent, days, st, ofWhichRechgd: rechAmt, costMonth });
    }
  });

  const expArrRaw = Array.isArray(jobData?.expenses) ? jobData.expenses : [];
  const finalExpensesList = [];
  expArrRaw.forEach((exp, idx) => {
    const desc = sanitizeFormulaInput(exp.description || "");
    const amt = parseFloat(exp.amount) || 0;
    const vatVal = sanitizeFormulaInput(exp.vat || "No");
    const dt = toSheetDateFormat(exp.date);
    let dp = clientDefaultDays;
    if (exp.daysToPay !== undefined && exp.daysToPay !== null && exp.daysToPay !== "") {
      const sDp = String(exp.daysToPay).trim();
      if (!/^[0-9]{4}[-/]/.test(sDp) && !/[A-Za-z]{3}/.test(sDp)) {
        const p = parseInt(sDp.replace(/[^\d-]/g, ""), 10);
        if (!Number.isNaN(p) && p >= 0 && p <= 365) dp = p;
      }
    }
    const st = sanitizeFormulaInput(canonicalizeExpenseStatus(exp.status) || "");
    const txId = sanitizeFormulaInput(exp.transactionId || "");
    if (amt > 0 || desc || dt || txId) {
      const rowOffset = exp.rowOffset !== undefined ? exp.rowOffset : Math.floor(idx / 3);
      const slotNum = exp.slotNum || ((idx % 3) + 1);
      finalExpensesList.push({ rowOffset, slotNum, desc, amt, vatVal, dt, dp, st, txId });
    }
  });

  const isPipelineFixedRetainer =
    !isConfTarget &&
    isRetainerJob &&
    !parseVariableRetainerTag(jobData.unevenSplit || jobData.splitStr);

  const billableRev = Math.round((parsedRev + parsedRechgd) * 100) / 100;
  if (
    (finalInvoicesList.length === 0 && billableRev > 0) ||
    (finalExpensesList.length === 0 && parsedDir > 0)
  ) {
    const { calculateRevenueSplit, generateAutoPlaceholderRef_ } = await import("./workspaces.js");
    if (finalInvoicesList.length === 0 && billableRev > 0) {
      const startDate = jobData.startDate ? parseSheetDate(jobData.startDate) : new Date();
      const endDate = jobData.endDate ? parseSheetDate(jobData.endDate) : startDate;
      let allocations;
      if (isPipelineFixedRetainer) {
        const retInvDay = parseInt(effectiveTols?.retainerInvoiceDay, 10) > 0 ? parseInt(effectiveTols.retainerInvoiceDay, 10) : 28;
        const baseD = startDate instanceof Date && !Number.isNaN(startDate.getTime()) ? startDate : new Date();
        const maxD = new Date(baseD.getFullYear(), baseD.getMonth() + 1, 0).getDate();
        let invDate = new Date(baseD.getFullYear(), baseD.getMonth(), Math.min(retInvDay, maxD));
        const now = new Date();
        const curMonthStart = new Date(now.getFullYear(), now.getMonth(), 1);
        if (invDate < curMonthStart) invDate = new Date(now.getFullYear(), now.getMonth(), 5);
        allocations = [{ date: invDate, amt: parsedRev }];
      } else {
        allocations = parsedRev > 0
          ? calculateRevenueSplit(parsedRev, effectiveTols?.invoiceLogicMode || "50-50", startDate, endDate, effectiveTols?.retainerInvoiceDay || 28, 0)
          : [{ date: endDate || startDate, amt: 0 }];
      }
      if (parsedRechgd > 0 && allocations.length > 0) {
        allocations[allocations.length - 1].amt = Math.round(((allocations[allocations.length - 1].amt || 0) + parsedRechgd) * 100) / 100;
      }
      allocations.forEach((alloc, idx) => {
        const isLast = idx === allocations.length - 1;
        finalInvoicesList.push({
          rowOffset: Math.floor(idx / 3),
          slotNum: (idx % 3) + 1,
          amt: alloc.amt,
          ref: generateAutoPlaceholderRef_("PLACE-INV"),
          sent: toSheetDateFormat(alloc.date),
          days: clientDefaultDays,
          st: "",
          ofWhichRechgd: isConfTarget && isLast && parsedRechgd > 0 ? parsedRechgd : 0,
          costMonth: "",
        });
      });
    }

    if (finalExpensesList.length === 0 && parsedDir > 0) {
      const startDate = jobData.startDate ? parseSheetDate(jobData.startDate) : new Date();
      const endDate = jobData.endDate ? parseSheetDate(jobData.endDate) : startDate;
      let allocations;
      let placeholderDesc = "Placeholder - Direct cost";
      if (isPipelineFixedRetainer) {
        const retExpDay = parseInt(effectiveTols?.retainerExpenseDay, 10) > 0 ? parseInt(effectiveTols.retainerExpenseDay, 10) : 28;
        const baseD = startDate instanceof Date && !Number.isNaN(startDate.getTime()) ? startDate : new Date();
        const maxD = new Date(baseD.getFullYear(), baseD.getMonth() + 1, 0).getDate();
        let expDate = new Date(baseD.getFullYear(), baseD.getMonth(), Math.min(retExpDay, maxD));
        const now = new Date();
        const curMonthStart = new Date(now.getFullYear(), now.getMonth(), 1);
        if (expDate < curMonthStart) expDate = new Date(now.getFullYear(), now.getMonth(), 5);
        allocations = [{ date: expDate, amt: parsedDir }];
        placeholderDesc = "Placeholder Entry - Retainer Direct Cost";
      } else {
        allocations = calculateRevenueSplit(parsedDir, effectiveTols?.expenseLogicMode || "100 at start", startDate, endDate, effectiveTols?.retainerExpenseDay || 28, 0);
      }
      allocations.forEach((alloc, idx) => {
        finalExpensesList.push({
          rowOffset: Math.floor(idx / 3),
          slotNum: (idx % 3) + 1,
          desc: placeholderDesc,
          amt: alloc.amt,
          vatVal: sanitizeFormulaInput(jobData.vat || "Yes"),
          dt: toSheetDateFormat(alloc.date),
          dp: clientDefaultDays,
          st: "",
          txId: generateAutoPlaceholderRef_("PLACE-EXP"),
        });
      });
    }
  }

  // Pack invoices and expenses slot indices 0..2 per rowOffset respecting non-empty ordering
  const maxInvRowOffset = finalInvoicesList.reduce((max, i) => Math.max(max, i.rowOffset), 0);
  const maxExpRowOffset = finalExpensesList.reduce((max, e) => Math.max(max, e.rowOffset), 0);
  const childRowCount = Math.max(maxInvRowOffset, maxExpRowOffset, 0);

  const tabType = effectiveTab === "Pipeline" ? "pipeline" : "confirmed";
  const allocatedRows = await allocateSheetRowsAtomic(sbCtx, tabType, 1 + childRowCount, 2, 5000);
  const targetRow = allocatedRows[0];
  const r0Parent = targetRow - 1;

  const formattedClient = sanitizeFormulaInput(jobData.client || "");
  const formattedJobName = sanitizeFormulaInput(jobData.jobName || "");
  const formattedCode = sanitizeFormulaInput(jobData.projectCode || "");
  const formattedLeadSrc = sanitizeFormulaInput(jobData.leadSource || "");
  const formattedVat = sanitizeFormulaInput(jobData.vat || "Yes");
  const formattedType = sanitizeFormulaInput(jobData.projectRetainer || "Project");
  const formattedProdLine = sanitizeFormulaInput(jobData.productLine || "");

  const rawScalars = {};
  const tmpF = {};
  const extraFields = {};
  const scalarEntries = [
    [0, formattedClient],
    [1, formattedJobName],
    [2, formattedCode],
    [3, formattedDateConf],
    [4, formattedLeadSrc],
    [34, formattedVat],
    [35, formattedType],
    [36, formattedProdLine],
  ];
  if (isConfTarget && jobData.rechargedExpenses !== undefined && String(jobData.rechargedExpenses).trim() !== "") {
    scalarEntries.push([17, parsedRechgd]);
  }
  if (rawSplitInput) {
    scalarEntries.push([30, rawSplitInput]);
  }
  if (effectiveTab === "Pipeline" && formattedLikelihood) {
    scalarEntries.push([39, formattedLikelihood]);
  }

  let jcStart = "";
  let jcEnd = "";
  let jcFixedVar = "";
  let jcRev = null;
  let jcLikel = null;
  let jcContractor = null;
  let jcExt = null;
  let jcPct = null;
  let jcRec = "";
  let jcInvNo = "";

  if (isJobCosting) {
    jcStart = resolvedStartStr;
    jcEnd = resolvedEndDate;
    jcRev = parsedRev;
    scalarEntries.push([5, resolvedStartStr], [6, resolvedEndDate], [8, parsedRev]);
    if (jobData.fixedVariable !== undefined) {
      jcFixedVar = sanitizeFormulaInput(jobData.fixedVariable || "");
      scalarEntries.push([7, jcFixedVar]);
    }
    const hasExplicitContractor =
      (jobData.contractorCosts !== undefined && String(jobData.contractorCosts).trim() !== "") ||
      (jobData.contractorCosts === undefined && parsedDir > 0);
    if (hasExplicitContractor) {
      const cVal = jobData.contractorCosts !== undefined ? (parseFloat(jobData.contractorCosts) || 0) : parsedDir;
      jcContractor = cVal;
      scalarEntries.push([10, cVal]);
    }
    if (jobData.externalCosts !== undefined && String(jobData.externalCosts).trim() !== "") {
      jcExt = parseFloat(jobData.externalCosts) || 0;
      scalarEntries.push([16, jcExt]);
    }
    if (jobData.propSuccFeePct !== undefined && String(jobData.propSuccFeePct).trim() !== "") {
      let pVal = parseFloat(String(jobData.propSuccFeePct).replace(/%/g, ""));
      if (!Number.isNaN(pVal)) {
        if (pVal > 1) pVal = pVal / 100;
        jcPct = pVal;
        scalarEntries.push([19, pVal]);
      }
    }
    if (jobData.propSuccFeeRec !== undefined && String(jobData.propSuccFeeRec).trim() !== "") {
      let rVal = parseFloat(String(jobData.propSuccFeeRec).replace(/%/g, ""));
      if (!Number.isNaN(rVal)) {
        if (rVal > 1) rVal = rVal / 100;
        jcRec = String(rVal);
        scalarEntries.push([21, rVal]);
      }
    }
    if (jobData.invNo !== undefined) {
      jcInvNo = sanitizeFormulaInput(jobData.invNo || "");
      scalarEntries.push([27, jcInvNo]);
    }
    const jcFormulas = getJobCostingRowFormulasLetterMap(effectiveTab, targetRow, {
      hasExplicitContractorCosts: hasExplicitContractor,
    });
    for (const [fCol, fStr] of Object.entries(jcFormulas)) {
      const cIdx = colLetterToNum(fCol) - 1;
      scalarEntries.push([cIdx, fStr]);
    }
  } else {
    scalarEntries.push(
      [32, parsedRev],
      [33, parsedDir],
      [37, resolvedStartStr],
      [38, resolvedEndDate]
    );
  }

  const prefixedF = {};
  for (const [colIdx, val] of scalarEntries) {
    applyNormalizedCellWrite_(rawScalars, tmpF, String(colIdx), effectiveTab, r0Parent, colIdx, val);
  }
  for (const [fk, fv] of Object.entries(tmpF)) {
    if (!fk || fk.startsWith("fg:")) continue;
    prefixedF[fk.includes(":") ? fk : `0:${fk}`] = fv;
  }

  if (childRowCount > 0) {
    for (let c = 1; c <= childRowCount; c++) {
      extraFields[`${c}:0`] = formattedClient;
      extraFields[`${c}:1`] = formattedJobName;
      extraFields[`${c}:34`] = formattedVat;
    }
  }

  const jobSplit = splitEntityFormulasAndNotes({
    entityType: "job",
    record: { custom_formulas: prefixedF, cell_notes: {} },
    tabName: effectiveTab,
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
    uneven_split: String(rawSplitInput || "").trim(),
    revenue: parsedRev,
    direct_costs: parsedDir,
    recharged_expenses: parsedRechgd,
    vat_applicable: formattedVat,
    job_type: formattedType,
    product_line: formattedProdLine,
    start_date: resolvedStartStr,
    end_date: resolvedEndDate,
    no_end_date: isNoEndDateSentinel(resolvedEndDate),
    likelihood_pct: effectiveTab === "Pipeline" ? (formattedLikelihood ? parseNullableLikelihood_(formattedLikelihood) : null) : null,
    copied_to_confirmed: "",
    is_job_costing: isJobCosting,
    jc_start_date: jcStart,
    jc_end_date: jcEnd,
    jc_fixed_variable: jcFixedVar,
    jc_job_revenue: jcRev,
    jc_likelihood_input: jcLikel,
    jc_contractor_costs: jcContractor,
    jc_external_costs: jcExt,
    jc_prop_succ_fee_pct: jcPct,
    jc_prop_succ_fee_rec: jcRec,
    jc_inv_no: jcInvNo,
    raw_scalars: rawScalars,
    custom_formulas: prefixedF,
    field_formulas: jobSplit.fieldFormulas,
    extra_fields: extraFields,
    cell_notes: {},
    field_notes: jobSplit.fieldNotes,
  };

  const { data: insertedJob, error: insJobErr } = await supabase
    .from("pulse_jobs")
    .insert(jobPayload)
    .select("*")
    .single();
  if (insJobErr) throw new Error(`Failed inserting new job: ${insJobErr.message}`);

  const { invFkByRef, expFkByExtId } = await resolveSlotFkMapsDirect_(supabase, sbCtx.clientId, {
    invoiceRefs: finalInvoicesList.filter((i) => !isPlaceholderInvoice(i.ref, i.st)).map((i) => i.ref),
    expenseIds: finalExpensesList.filter((e) => !isPlaceholderExpense(e.txId, e.desc, e.st)).map((e) => e.txId),
  });

  const invDefs = INVOICE_SLOT_DEFS[effectiveTab] || INVOICE_SLOT_DEFS.Confirmed;
  const invoiceRows = [];
  finalInvoicesList.forEach((inv, idx) => {
    const slotIndex = Math.max(0, Math.min(2, (Number(inv.slotNum) || 1) - 1));
    const def = invDefs[slotIndex];
    if (!def) return;
    const isPhInv = isPlaceholderInvoice(inv.ref, inv.st);
    const cellArr = isConfTarget
      ? [inv.amt, inv.ref, inv.sent, inv.days, inv.st, inv.ofWhichRechgd > 0 ? inv.ofWhichRechgd : "", inv.costMonth]
      : def.colCount === 7
        ? [inv.amt, inv.ref, inv.sent, inv.days, inv.st, "", ""]
        : [inv.amt, inv.ref, inv.sent, inv.days, inv.st];
    const rawCells = [];
    const tmpObj = {};
    const tmpInvF = {};
    cellArr.forEach((cv, rel) => {
      const n = applyNormalizedCellWrite_(tmpObj, tmpInvF, String(rel), effectiveTab, r0Parent + inv.rowOffset, def.startCol + rel, cv);
      rawCells.push(n.value);
    });
    const invSplit = splitEntityFormulasAndNotes({
      entityType: "job_invoice",
      record: { custom_formulas: tmpInvF, cell_notes: {} },
      tabName: effectiveTab,
    });
    const refLow = String(inv.ref || "").trim().toLowerCase();
    invoiceRows.push({
      job_id: insertedJob.id,
      client_id: sbCtx.clientId,
      client_name: sbCtx.clientName,
      accounting_invoice_id: !isPhInv && refLow ? (invFkByRef.get(refLow) || null) : null,
      row_offset: inv.rowOffset,
      slot_index: slotIndex,
      slot_order: idx,
      amount: inv.amt,
      invoice_ref: inv.ref,
      send_date: inv.sent,
      days_to_pay: inv.days,
      status: inv.st,
      of_which_recharged: inv.ofWhichRechgd,
      cost_month: inv.costMonth,
      description: "",
      is_placeholder: isPhInv,
      raw_cells: rawCells,
      custom_formulas: tmpInvF,
      field_formulas: invSplit.fieldFormulas,
      cell_notes: {},
      field_notes: invSplit.fieldNotes,
    });
  });

  if (invoiceRows.length > 0) {
    const { error: invErr } = await supabase.from("pulse_job_invoices").insert(invoiceRows);
    if (invErr) throw new Error(`Failed inserting job invoices: ${invErr.message}`);
  }

  const expenseRows = [];
  finalExpensesList.forEach((exp, idx) => {
    const slotIndex = Math.max(0, Math.min(2, (Number(exp.slotNum) || 1) - 1));
    const def = EXPENSE_SLOT_DEFS[slotIndex];
    if (!def) return;
    const isPhExp = isPlaceholderExpense(exp.txId, exp.desc, exp.st);
    const rawCells = [];
    const tmpObj = {};
    const tmpExpF = {};
    [exp.desc, exp.amt, exp.vatVal, exp.dt, exp.dp, exp.st, exp.txId].forEach((cv, rel) => {
      const n = applyNormalizedCellWrite_(tmpObj, tmpExpF, String(rel), effectiveTab, r0Parent + exp.rowOffset, def.startCol + rel, cv);
      rawCells.push(n.value);
    });
    const expSplit = splitEntityFormulasAndNotes({
      entityType: "job_expense",
      record: { custom_formulas: tmpExpF, cell_notes: {} },
      tabName: effectiveTab,
    });
    const extLow = String(exp.txId || "").trim().toLowerCase();
    expenseRows.push({
      job_id: insertedJob.id,
      client_id: sbCtx.clientId,
      client_name: sbCtx.clientName,
      accounting_direct_cost_id: !isPhExp && extLow ? (expFkByExtId.get(extLow) || null) : null,
      row_offset: exp.rowOffset,
      slot_index: slotIndex,
      slot_order: idx,
      description: exp.desc,
      amount: exp.amt,
      vat_applicable: exp.vatVal,
      received_date: exp.dt,
      days_to_pay: exp.dp,
      status: exp.st,
      external_app_id: exp.txId,
      is_placeholder: isPhExp,
      raw_cells: rawCells,
      custom_formulas: tmpExpF,
      field_formulas: expSplit.fieldFormulas,
      cell_notes: {},
      field_notes: expSplit.fieldNotes,
    });
  });

  if (expenseRows.length > 0) {
    const { error: expErr } = await supabase.from("pulse_job_expenses").insert(expenseRows);
    if (expErr) throw new Error(`Failed inserting job expenses: ${expErr.message}`);
  }

  await syncJobBridgeLayoutAfterDirectWrite(supabase, sbCtx, { tabName: effectiveTab, jobId: insertedJob.id, repackSlots: true });
  await commitDirectRelationalProjectionToEngine_(sbCtx, [effectiveTab]);

  const totalInvoicedAmt = finalInvoicesList.reduce((sum, i) => sum + (parseFloat(i.amt) || 0), 0);
  const totalExpensesAmt = finalExpensesList.reduce((sum, e) => sum + (parseFloat(e.amt) || 0), 0);

  const nonRetainerRows = [];
  for (let rIdx = 0; rIdx <= childRowCount; rIdx++) {
    const thisRowNum = targetRow + rIdx;
    const isParent = rIdx === 0;
    const rowInvoices = finalInvoicesList.filter((i) => i.rowOffset === rIdx);
    const rowExpenses = finalExpensesList.filter((e) => e.rowOffset === rIdx);

    const invoiceSlots = [1, 2, 3].map((n) => {
      const inv = rowInvoices.find((i) => i.slotNum === n) || null;
      return {
        slotNum: n,
        rowOffset: rIdx,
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

    const expenseSlots = [1, 2, 3].map((n) => {
      const exp = rowExpenses.find((e) => e.slotNum === n) || null;
      return {
        slotNum: n,
        rowOffset: rIdx,
        description: exp?.desc || "",
        amount: exp?.amt ? `£${parseFloat(exp.amt).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : "",
        vat: exp?.vatVal || "",
        date: exp?.dt || "",
        daysToPay: exp?.dp !== undefined ? String(exp.dp) : "",
        status: exp?.st ? canonicalizeExpenseStatus(exp.st) : "",
        transactionId: exp?.txId || "",
        highlighted: false,
        note: "",
      };
    });

    if (isParent) {
      nonRetainerRows.push({
        rowNum: thisRowNum,
        isParent: true,
        tabName: effectiveTab,
        note: "",
        client: formattedClient,
        jobName: formattedJobName,
        projectCode: formattedCode,
        dateConf: formattedDateConf,
        leadSrc: formattedLeadSrc,
        unevenSplit: rawSplitInput,
        rechargedExpenses:
          isConfTarget && parsedRechgd > 0
            ? `£${parsedRechgd.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
            : "",
        revenue: `£${parsedRev.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
        directCosts: `£${parsedDir.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
        vat: formattedVat,
        projectRetainer: formattedType,
        prodLine: formattedProdLine,
        startDate: resolvedStartStr,
        endDate: resolvedEndDate,
        likelihood: formattedLikelihood,
        copiedToConf: effectiveTab === "Pipeline" ? "" : null,
        leftToInvoice: `£${Math.max(0, parsedRev + parsedRechgd - totalInvoicedAmt).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
        costsOutstanding: `£${Math.max(0, parsedDir - totalExpensesAmt).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
        invoiceSlots,
        expenseSlots,
      });
    } else {
      nonRetainerRows.push({
        rowNum: thisRowNum,
        isParent: false,
        tabName: effectiveTab,
        note: "",
        client: formattedClient,
        jobName: formattedJobName,
        projectCode: formattedCode,
        vat: formattedVat,
        invoiceSlots,
        expenseSlots,
      });
    }
  }

  return {
    handled: true,
    success: true,
    targetRow,
    targetTab: effectiveTab,
    childRowCount,
    jobUuid: insertedJob.id,
    backgroundProvisioning: false,
    clientName: sbCtx.clientName,
    masterSheetId: sbCtx.masterSheetId,
    writtenInvoicesCount: finalInvoicesList.length,
    writtenExpensesCount: finalExpensesList.length,
    newJob: {
      id: `${effectiveTab.toLowerCase()}_${targetRow}`,
      jobUuid: insertedJob.id,
      tabName: effectiveTab,
      status: effectiveTab,
      client: formattedClient,
      jobName: formattedJobName,
      projectCode: formattedCode,
      copiedToConf: effectiveTab === "Pipeline" ? "" : null,
      note: "",
      rows: nonRetainerRows,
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
  newJobRevenue = undefined,
  keepJobRevenue = false,
  unlinkExternalRevenue = false,
  updateJobRecharged = false,
  newJobRecharged = undefined,
  updateClientName = false,
  newClientName = "",
  invoiceRef = "",
  jobClient = "",
  jobName = "",
  fromTriage = false,
  masterSheetId = "",
}) {
  if (!deleteSlot && !invoice) return { handled: false };
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "jobs")) return { handled: false };
  if (masterSheetId && !sbCtx.masterSheetId) sbCtx.masterSheetId = masterSheetId;

  const supabase = getSupabaseAdmin();
  const resolved = await resolveJobAndSlotDirect_({
    sbCtx,
    supabase,
    tabName: targetTab,
    jobUuid,
    itemUuid: invoiceUuid,
    entityTable: "pulse_job_invoices",
    rowNum,
    slotNum,
    jobClient,
    jobName,
    allowFallbackByNames: Boolean(jobClient || jobName),
  });

  let { effectiveTab, parsedRow, parsedSlot, job, existingSlot } = resolved;

  // If invoiceRef provided, scan across tenant jobs on effectiveTab with local row/job priority
  const cleanTargetRef = String(invoiceRef || "").trim().toLowerCase();
  let refMatchOverride = null;
  if (cleanTargetRef && !createNewRow) {
    const tabType = effectiveTab === "Pipeline" ? "pipeline" : "confirmed";
    const { data: allInvRows } = await fetchAllPagedRows(() =>
      supabase
        .from("pulse_job_invoices")
        .select("*, pulse_jobs!inner(id, tab_type, sheet_row_num)")
        .eq("client_id", sbCtx.clientId)
        .eq("pulse_jobs.tab_type", tabType)
        .order("id", { ascending: true })
    );
    const rowOfInv = (r) => {
      const pRow = parseValidSheetRow_(r?.pulse_jobs?.sheet_row_num);
      return pRow !== null ? pRow + Number(r.row_offset || 0) : null;
    };
    const refMatches = (allInvRows || [])
      .filter((r) => String(r.invoice_ref || "").trim().toLowerCase() === cleanTargetRef)
      .sort((a, b) => {
        const ra = rowOfInv(a) ?? 999999;
        const rb = rowOfInv(b) ?? 999999;
        if (ra !== rb) return ra - rb;
        return Number(a.slot_index || 0) - Number(b.slot_index || 0);
      });
    const targetInvId = existingSlot?.id || (invoiceUuid && UUID_REGEX.test(String(invoiceUuid)) ? String(invoiceUuid) : null);
    const hasParsedRow = !Number.isNaN(parsedRow) && parsedRow >= 2;
    const hasParsedSlot = !Number.isNaN(parsedSlot) && parsedSlot >= 1 && parsedSlot <= 3;
    let matchingInv = null;
    if (targetInvId) {
      matchingInv = refMatches.find((r) => r.id === targetInvId) || null;
    }
    if (!matchingInv && job?.id) {
      const sameJobMatches = refMatches.filter((r) => r.job_id === job.id);
      if (sameJobMatches.length > 0) {
        if (hasParsedRow) {
          matchingInv =
            sameJobMatches.find((r) => rowOfInv(r) === parsedRow && (!hasParsedSlot || Number(r.slot_index) + 1 === parsedSlot)) ||
            sameJobMatches.find((r) => rowOfInv(r) === parsedRow) ||
            null;
        }
        if (!matchingInv && hasParsedSlot) {
          matchingInv = sameJobMatches.find((r) => Number(r.slot_index) + 1 === parsedSlot) || null;
        }
        if (!matchingInv && hasParsedRow) {
          let bestDist = Infinity;
          for (const r of sameJobMatches) {
            const rr = rowOfInv(r);
            if (rr === null) continue;
            const d = Math.abs(rr - parsedRow);
            if (d < bestDist) {
              bestDist = d;
              matchingInv = r;
            }
          }
        }
        if (!matchingInv) matchingInv = sameJobMatches[0];
      }
    }
    if (!matchingInv && hasParsedRow) {
      matchingInv = refMatches.find((r) => rowOfInv(r) === parsedRow) || null;
      if (!matchingInv) {
        let bestDist = Infinity;
        for (const r of refMatches) {
          const rr = rowOfInv(r);
          if (rr === null) continue;
          const d = Math.abs(rr - parsedRow);
          if (d <= 35 && d < bestDist) {
            bestDist = d;
            matchingInv = r;
          }
        }
      }
    }
    if (!matchingInv) matchingInv = refMatches[0] || null;
    if (matchingInv) {
      if (!job?.id || matchingInv.job_id !== job.id) {
        const { data: matchedJob } = await supabase
          .from("pulse_jobs")
          .select("*")
          .eq("id", matchingInv.job_id)
          .eq("client_id", sbCtx.clientId)
          .maybeSingle();
        if (matchedJob?.id) job = matchedJob;
      }
      refMatchOverride = {
        rowOffset: Number(matchingInv.row_offset) || 0,
        slotNum: Number(matchingInv.slot_index) + 1,
        invoiceId: matchingInv.id,
      };
    } else if (deleteSlot) {
      return {
        handled: true,
        success: true,
        alreadyDeleted: true,
        message: "Invoice reference was not found on the Confirmed tab. It appears to have already been removed.",
      };
    }
  }

  if (!job?.id) return { handled: false };
  if (!parsedSlot || parsedSlot < 1 || parsedSlot > 3) parsedSlot = 1;
  const singleInvParentRow = parseValidSheetRow_(job.sheet_row_num);
  const singleInvOffset = existingSlot ? Number(existingSlot.row_offset || 0) : (singleInvParentRow !== null && parsedRow >= singleInvParentRow ? parsedRow - singleInvParentRow : 0);

  const tolerRes = await getToleranceValues(null, sbCtx.masterSheetId || clientSheetId, {
    clientName: sbCtx.clientName,
    clientId: sbCtx.clientId,
  }).catch(() => null);
  const { resolveLiveInvoiceSlot_ } = await import("./workspaces.js");

  const reconcRes = await reconcileAndPersistJobSlotsDirect_({
    sbCtx,
    supabase,
    tabName: effectiveTab,
    job,
    normalizeKind: "invoice",
    extraChildRows: createNewRow ? 1 : 0,
    tolerances: tolerRes,
    repackSlots: true,
    mutateProjectedGridFn: async ({ group, valuesGrid, formulasGrid, notesGrid, headerRow, writeCell, appendVirtualChildRow }) => {
      const isConfTab = effectiveTab === "Confirmed";
      let vTargetRowNum = createNewRow
        ? group.lastRowNum
        : Math.max(2, Math.min(group.lastRowNum, 2 + Math.max(0, singleInvOffset)));
      let vTargetSlotNum = createNewRow ? 1 : parsedSlot;

      if (refMatchOverride) {
        vTargetRowNum = 2 + refMatchOverride.rowOffset;
        vTargetSlotNum = refMatchOverride.slotNum;
      } else if (!deleteSlot && !createNewRow && invoice) {
        const liveResolved = await resolveLiveInvoiceSlot_(
          null,
          sbCtx.clientSheetId || "",
          effectiveTab,
          group.allRowNums,
          vTargetRowNum,
          vTargetSlotNum,
          invoice,
          {
            preferRequestedIfValid: !fromTriage,
            cachedAllRows: valuesGrid,
            jobClient: jobClient || job.customer_name || "",
            jobName: jobName || job.job_name || "",
            inMemoryOnly: true,
          }
        ).catch(() => null);
        if (liveResolved?.rowNum && liveResolved?.slotNum) {
          while (liveResolved.rowNum >= 2 && !group.allRowNums.includes(liveResolved.rowNum)) {
            const prevLen = group.allRowNums.length;
            appendVirtualChildRow();
            if (group.allRowNums.length === prevLen) break;
          }
          vTargetRowNum = liveResolved.rowNum;
          vTargetSlotNum = liveResolved.slotNum;
        }
      }

      const deletedRowSnapshot = valuesGrid[vTargetRowNum - 1]
        ? [...valuesGrid[vTargetRowNum - 1]]
        : null;
      const baseCol = vTargetSlotNum === 1 ? 41 : vTargetSlotNum === 2 ? 48 : 55;
      const deletedSlotRef = deletedRowSnapshot
        ? String(deletedRowSnapshot[baseCol + 1] ?? "").trim()
        : "";

      const isInvPlaceholder = !deleteSlot && invoice && (
        isPlaceholderInvoice(invoice.invoiceNo, invoice.status) ||
        !String(invoice.invoiceNo || "").trim()
      );
      const sanitizedInvStatus = (!deleteSlot && invoice)
        ? (isInvPlaceholder || String(invoice.status || "").trim().toLowerCase() === "placeholder"
          ? ""
          : (canonicalizeInvoiceStatus(invoice.status) || ""))
        : "";
      const formattedSentDate = (!deleteSlot && invoice?.sentDate)
        ? (toSheetDateFormat(invoice.sentDate) || invoice.sentDate)
        : "";
      const hasRechFieldsUpdate = isConfTab && !deleteSlot && invoice && (invoice.ofWhichRechgd !== undefined || invoice.costMonth !== undefined);
      const writeFull7Cols = isConfTab && (deleteSlot || hasRechFieldsUpdate);
      const parsedRechNum = (!deleteSlot && hasRechFieldsUpdate)
        ? Math.max(0, Math.round((parseFloat(String(invoice.ofWhichRechgd ?? "").replace(/[£$€,\s]/g, "")) || 0) * 100) / 100)
        : 0;
      const rechCellVal = parsedRechNum > 0 ? parsedRechNum : "";
      const existingCmVal = valuesGrid[vTargetRowNum - 1]?.[baseCol + 6] ?? "";
      const cmCellVal = (hasRechFieldsUpdate && parsedRechNum > 0 && invoice.costMonth !== undefined)
        ? sanitizeFormulaInput(String(invoice.costMonth || "").trim())
        : (hasRechFieldsUpdate && parsedRechNum > 0 && invoice.costMonth === undefined
          ? existingCmVal
          : "");
      const cleanInvAmt = !deleteSlot ? (parseFloat(String(invoice?.amount ?? "0").replace(/[£$€,\s]/g, "")) || 0) : 0;
      const values = deleteSlot
        ? (isConfTab ? ["", "", "", "", "", "", ""] : ["", "", "", "", ""])
        : [
          cleanInvAmt,
          stripSheetTextEscape(invoice.invoiceNo || ""),
          formattedSentDate,
          invoice.daysToPay || 30,
          sanitizeFormulaInput(sanitizedInvStatus),
          ...(writeFull7Cols ? [rechCellVal, cmCellVal] : []),
        ];

      for (let k = 0; k < values.length; k++) {
        writeCell(vTargetRowNum - 1, baseCol + k, values[k]);
      }
      const notesChanged = deleteSlot
        ? clearSlotNotesInVirtualGrid_(notesGrid, vTargetRowNum - 1, baseCol, values.length)
        : false;

      const cleanNewClientName = String(newClientName || "").trim();
      if (!deleteSlot && updateClientName && cleanNewClientName) {
        for (const r of group.allRowNums) {
          const existingA = String(valuesGrid?.[r - 1]?.[0] || "").trim();
          if (r === 2 || (createNewRow && r === vTargetRowNum) || existingA !== "") {
            writeCell(r - 1, 0, sanitizeFormulaInput(cleanNewClientName));
          }
        }
      }

      let effectiveRecharged = undefined;
      if (isConfTab && updateJobRecharged && newJobRecharged !== undefined) {
        const newRechNum = Math.max(0, Math.round((parseFloat(String(newJobRecharged ?? "0").replace(/[£$€,\s]/g, "")) || 0) * 100) / 100);
        const rechCellVal = newRechNum > 0 ? newRechNum : "";
        writeCell(1, 17, rechCellVal);
        effectiveRecharged = rechCellVal;
      }

      let effectiveRevenue = undefined;
      if (updateJobRevenue && newJobRevenue !== undefined) {
        const requestedBillable = parseFloat(String(newJobRevenue ?? "0").replace(/[£$€,\s]/g, "")) || 0;
        const isJobCosting = isJobCostingStyle({ headers: headerRow });
        const rechargedExp = isConfTab
          ? (parseFloat(String(valuesGrid?.[1]?.[17] || "0").replace(/[£$€,\s]/g, "")) || 0)
          : 0;
        const pureFeeRevenue = Math.max(0, Math.round((requestedBillable - rechargedExp) * 100) / 100);
        if (isJobCosting) {
          writeCell(1, 8, pureFeeRevenue);
          writeCell(1, 32, isConfTab ? `=if(I2=0,"",I2)` : `=I2`);
        } else {
          writeCell(1, 32, pureFeeRevenue);
        }
        effectiveRevenue = pureFeeRevenue;
      }

      let restoredPlaceholderSlot = null;
      if (deleteSlot && isConfTab && vTargetRowNum !== 2) {
        const parentRow = valuesGrid[1] || [];
        const isRetainerParent = isFixedScheduleRetainer(parentRow);
        const rowAfterDelete = valuesGrid[vTargetRowNum - 1] || [];
        const rowStillHasInvoice = [41, 48, 55].some((col) => {
          const a = parseFloat(String(rowAfterDelete[col] ?? "0").replace(/[£$€,\s]/g, "")) || 0;
          const rf = String(rowAfterDelete[col + 1] ?? "").trim();
          const snt = String(rowAfterDelete[col + 2] ?? "").trim();
          const st = String(rowAfterDelete[col + 4] ?? "").trim();
          return a > 0 || rf !== "" || snt !== "" || st !== "";
        });
        if (isRetainerParent && !rowStillHasInvoice) {
          const { buildRetainerChildPlaceholderSlot } = await import("./retainers.js");
          const retChildRows = group.allRowNums
            .filter((rn) => rn !== 2)
            .map((rn) => ({ rowNum: rn, row: valuesGrid[rn - 1] || [] }));
          const restored = buildRetainerChildPlaceholderSlot({
            parentRow,
            childRows: retChildRows,
            targetRowNum: vTargetRowNum,
            deletedRowSnapshot,
            tolerance: tolerRes,
            overrideMonthlyRevenue: effectiveRevenue,
          });
          if (restored) {
            restoredPlaceholderSlot = { rowNum: vTargetRowNum, ...restored.slot };
            for (let k = 0; k < restored.values.length; k++) {
              writeCell(vTargetRowNum - 1, 41 + k, restored.values[k]);
            }
          }
        }
      }

      const hasExtRevLink = Boolean(job?.extra_fields?._externalLinks?.revenue?.spreadsheetId);
      const shouldUnlinkExternalRevenue = Boolean(
        updateJobRevenue && (unlinkExternalRevenue || (isConfTab && isVariableRetainerRow(valuesGrid[1]) && hasExtRevLink))
      );

      let varRetUpdatedRev = undefined;
      if (isConfTab && !deleteSlot && !isInvPlaceholder && !updateJobRevenue && !keepJobRevenue && !hasExtRevLink && isVariableRetainerRow(valuesGrid[1])) {
        let realFeeTotal = 0;
        for (const rn of group.allRowNums) {
          const rArr = valuesGrid[rn - 1] || [];
          for (const bCol of [41, 48, 55]) {
            const amt = parseFloat(String(rArr[bCol] ?? "").replace(/[£$€,\s]/g, "")) || 0;
            const refStr = String(rArr[bCol + 1] ?? "").trim();
            const stStr = String(rArr[bCol + 4] ?? "").trim().toLowerCase();
            const rechAmt = parseFloat(String(rArr[bCol + 5] ?? "").replace(/[£$€,\s]/g, "")) || 0;
            if (amt !== 0 && !isPlaceholderInvoice(refStr, stStr) && stStr !== "draft") {
              realFeeTotal += Math.max(0, amt - rechAmt);
            }
          }
        }
        realFeeTotal = Math.round(realFeeTotal * 100) / 100;
        const curRev = parseFloat(String(valuesGrid[1]?.[32] ?? "").replace(/[£$€,\s]/g, "")) || 0;
        if (realFeeTotal > 0 && Math.abs(realFeeTotal - curRev) > 0.01) {
          const isJC = isJobCostingStyle({ headers: headerRow });
          const revCol = isJC ? 8 : 32;
          const existingF = String(formulasGrid[1]?.[revCol] ?? "").trim();
          if (!existingF.startsWith("=")) {
            varRetUpdatedRev = realFeeTotal;
            effectiveRevenue = realFeeTotal;
            writeCell(1, revCol, realFeeTotal);
            if (isJC) {
              writeCell(1, 32, `=if(I2=0,"",I2)`);
              valuesGrid[1][32] = realFeeTotal;
            }
          }
        }
      }

      return {
        vTargetRowNum,
        vTargetSlotNum,
        deletedSlotRef,
        restoredPlaceholderSlot,
        effectiveRecharged,
        effectiveRevenue,
        varRetUpdatedRev,
        notesChanged,
        unlinkExternalRevenue: shouldUnlinkExternalRevenue,
        invRefWritten: !deleteSlot ? stripSheetTextEscape(invoice.invoiceNo || "") : "",
        effectiveBudgetOrRevenue: { invoice: effectiveRevenue },
      };
    },
  });

  if (!reconcRes?.handled) return { handled: false };

  const m = reconcRes.mutRes || {};
  const realParentRow = parseValidSheetRow_(reconcRes.job.sheet_row_num);
  const rowDelta = realParentRow !== null ? realParentRow - 2 : 0;
  const realRowNum = realParentRow !== null ? Number(m.vTargetRowNum) + rowDelta : null;
  const { placeholderAdjustment, normalizedSlots } = remapNormResForResponse_(reconcRes.normRes, realParentRow || 2, 2);
  const remappedRestored = m.restoredPlaceholderSlot
    ? { ...m.restoredPlaceholderSlot, rowNum: realParentRow !== null ? Number(m.restoredPlaceholderSlot.rowNum) + rowDelta : null }
    : null;

  let finalInvUuid = existingSlot?.id || refMatchOverride?.invoiceId || null;
  if (!deleteSlot) {
    const relocTarget = (reconcRes.normRes?.relocations || []).find(
      (r) => !r.isEmpty && Number(r.fromRow) === Number(m.vTargetRowNum) && Number(r.fromSlot) === Number(m.vTargetSlotNum)
    );
    const lookupVRow = relocTarget ? Number(relocTarget.toRow) : Number(m.vTargetRowNum);
    const lookupVSlot = relocTarget ? Number(relocTarget.toSlot) : Number(m.vTargetSlotNum);
    const matchedPersisted =
      (reconcRes.persistedInvs || []).find(
        (i) => !i.is_placeholder && m.invRefWritten && String(i.invoice_ref || "").trim().toLowerCase() === m.invRefWritten.toLowerCase()
      ) ||
      (reconcRes.persistedInvs || []).find(
        (i) => Number(i.row_offset) === lookupVRow - 2 && Number(i.slot_index) === lookupVSlot - 1
      );
    if (matchedPersisted?.id) finalInvUuid = matchedPersisted.id;
  }

  return {
    handled: true,
    success: true,
    deleted: Boolean(deleteSlot),
    ...(deleteSlot ? { deletedRowNum: realRowNum, deletedSlotNum: m.vTargetSlotNum } : {}),
    rowNum: realRowNum,
    slotNum: m.vTargetSlotNum,
    jobUuid: reconcRes.job.id,
    invoiceUuid: finalInvUuid,
    deletedSlotRef: m.deletedSlotRef || "",
    restoredPlaceholderSlot: remappedRestored,
    placeholderAdjustment,
    normalizedSlots,
    updatedRevenue: (updateJobRevenue || m.varRetUpdatedRev !== undefined) ? m.effectiveRevenue : undefined,
    updatedRechargedExpenses: updateJobRecharged ? m.effectiveRecharged : undefined,
    unlinkedExternalRevenue: Boolean(m.unlinkExternalRevenue),
    clientName: sbCtx.clientName,
    masterSheetId: sbCtx.masterSheetId,
    endClient: reconcRes.job.customer_name || "",
    jobName: reconcRes.job.job_name || "",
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
  expenseRef = "",
  clearAllSiblingTranches = false,
  jobClient = "",
  jobName = "",
  jobBudget = undefined,
  fromTriage = false,
  masterSheetId = "",
}) {
  if (!deleteSlot && !expense) return { handled: false };
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "jobs")) return { handled: false };
  if (masterSheetId && !sbCtx.masterSheetId) sbCtx.masterSheetId = masterSheetId;

  const supabase = getSupabaseAdmin();
  const resolved = await resolveJobAndSlotDirect_({
    sbCtx,
    supabase,
    tabName: targetTab,
    jobUuid,
    itemUuid: expenseUuid,
    entityTable: "pulse_job_expenses",
    rowNum,
    slotNum,
    jobClient,
    jobName,
    allowFallbackByNames: Boolean(jobClient || jobName),
  });

  let { effectiveTab, parsedRow, parsedSlot, job, existingSlot } = resolved;

  const cleanTargetRef = String(expenseRef || "").trim().toLowerCase();
  let refMatchOverride = null;
  if (deleteSlot && cleanTargetRef && !createNewRow) {
    const existingAppIdNorm = String(existingSlot?.external_app_id || "").trim().toLowerCase();
    if (!existingSlot || existingAppIdNorm !== cleanTargetRef) {
      const tabType = effectiveTab === "Pipeline" ? "pipeline" : "confirmed";
      const { data: allExpRows } = await fetchAllPagedRows(() =>
        supabase
          .from("pulse_job_expenses")
          .select("*, pulse_jobs!inner(id, tab_type, sheet_row_num)")
          .eq("client_id", sbCtx.clientId)
          .eq("pulse_jobs.tab_type", tabType)
          .order("id", { ascending: true })
      );
      const matchingExps = (allExpRows || []).filter(
        (r) => String(r.external_app_id || "").trim().toLowerCase() === cleanTargetRef
      );
      const preferredExp = (job?.id && matchingExps.find((r) => r.job_id === job.id)) || matchingExps[0] || null;
      if (preferredExp) {
        if (!job?.id || preferredExp.job_id !== job.id) {
          const { data: matchedJob } = await supabase
            .from("pulse_jobs")
            .select("*")
            .eq("id", preferredExp.job_id)
            .eq("client_id", sbCtx.clientId)
            .maybeSingle();
          if (matchedJob?.id) job = matchedJob;
        }
        existingSlot = preferredExp;
        refMatchOverride = {
          rowOffset: Number(preferredExp.row_offset) || 0,
          slotNum: Number(preferredExp.slot_index) + 1,
          expenseId: preferredExp.id,
        };
      } else {
        return {
          handled: true,
          success: true,
          alreadyDeleted: true,
          message: "Expense was not found on this job. It appears to have already been removed.",
        };
      }
    }
  }

  if (!job?.id) return { handled: false };
  const prevExpAppId = existingSlot?.external_app_id ? String(existingSlot.external_app_id).trim() : "";
  const initialDeletedSlotAppId = (
    prevExpAppId &&
    !isPlaceholderExpense(prevExpAppId, existingSlot?.description || "", existingSlot?.status || "")
  ) ? prevExpAppId : "";
  const effectiveSlotNum = refMatchOverride?.slotNum || (parsedSlot >= 1 && parsedSlot <= 3 ? parsedSlot : 1);
  const singleExpParentRow = parseValidSheetRow_(job.sheet_row_num);
  const singleExpOffset = refMatchOverride
    ? refMatchOverride.rowOffset
    : (existingSlot ? Number(existingSlot.row_offset || 0) : (singleExpParentRow !== null && parsedRow >= singleExpParentRow ? parsedRow - singleExpParentRow : 0));

  const tolerRes = await getToleranceValues(null, sbCtx.masterSheetId || clientSheetId, {
    clientName: sbCtx.clientName,
    clientId: sbCtx.clientId,
  }).catch(() => null);
  const { resolveLiveExpenseSlot_ } = await import("./workspaces.js");

  const reconcRes = await reconcileAndPersistJobSlotsDirect_({
    sbCtx,
    supabase,
    tabName: effectiveTab,
    job,
    normalizeKind: "expense",
    extraChildRows: createNewRow ? 1 : 0,
    tolerances: tolerRes,
    repackSlots: true,
    mutateProjectedGridFn: async ({ group, valuesGrid, formulasGrid, notesGrid, headerRow, writeCell, appendVirtualChildRow }) => {
      let vTargetRowNum = createNewRow
        ? group.lastRowNum
        : Math.max(2, Math.min(group.lastRowNum, 2 + Math.max(0, singleExpOffset)));
      let vTargetSlotNum = createNewRow ? 1 : effectiveSlotNum;

      if (refMatchOverride) {
        vTargetRowNum = Math.max(2, Math.min(group.lastRowNum, 2 + refMatchOverride.rowOffset));
        vTargetSlotNum = refMatchOverride.slotNum;
      } else if (!deleteSlot && !createNewRow && expense) {
        const liveResolved = await resolveLiveExpenseSlot_(
          null,
          sbCtx.clientSheetId || "",
          effectiveTab,
          group.allRowNums,
          vTargetRowNum,
          vTargetSlotNum,
          expense,
          {
            preferRequestedIfValid: !fromTriage,
            cachedAllRows: valuesGrid,
            jobClient: jobClient || job.customer_name || "",
            jobName: jobName || job.job_name || "",
            inMemoryOnly: true,
          }
        ).catch(() => null);
        if (liveResolved?.rowNum && liveResolved?.slotNum) {
          while (liveResolved.rowNum >= 2 && !group.allRowNums.includes(liveResolved.rowNum)) {
            const prevLen = group.allRowNums.length;
            appendVirtualChildRow();
            if (group.allRowNums.length === prevLen) break;
          }
          vTargetRowNum = liveResolved.rowNum;
          vTargetSlotNum = liveResolved.slotNum;
        }
      }

      const baseCol = vTargetSlotNum === 1 ? 75 : vTargetSlotNum === 2 ? 82 : 89;
      const targetRowBefore = valuesGrid[vTargetRowNum - 1] || [];
      const liveAppIdRaw = String(targetRowBefore[baseCol + 6] ?? "").trim();
      const liveRealAppId = (
        liveAppIdRaw &&
        !isPlaceholderExpense(liveAppIdRaw, String(targetRowBefore[baseCol] ?? ""), String(targetRowBefore[baseCol + 5] ?? ""))
      ) ? liveAppIdRaw : "";
      const resolvedDeletedSlotAppId = liveRealAppId || initialDeletedSlotAppId;

      const isExpPlaceholder = !deleteSlot && expense && isPlaceholderExpense(
        expense.transactionId,
        expense.description,
        expense.status
      );
      const sanitizedExpStatus = (!deleteSlot && expense)
        ? (isExpPlaceholder || String(expense.status || "").trim().toLowerCase() === "placeholder"
          ? ""
          : (canonicalizeExpenseStatus(expense.status) || ""))
        : "";
      const formattedDate = (!deleteSlot && expense?.date) ? (toSheetDateFormat(expense.date) || expense.date) : "";
      const values = deleteSlot
        ? ["", "", "", "", "", "", ""]
        : [
          sanitizeFormulaInput(expense.description || ""),
          expense.amount || 0,
          sanitizeFormulaInput(expense.vat || "No"),
          formattedDate,
          expense.daysToPay || 30,
          sanitizeFormulaInput(sanitizedExpStatus),
          sanitizeFormulaInput(expense.transactionId || ""),
        ];

      for (let k = 0; k < 7; k++) {
        writeCell(vTargetRowNum - 1, baseCol + k, values[k]);
      }
      let notesChanged = deleteSlot
        ? clearSlotNotesInVirtualGrid_(notesGrid, vTargetRowNum - 1, baseCol, 7)
        : false;

      let clearedTrancheCount = deleteSlot ? 1 : 0;
      if (deleteSlot && clearAllSiblingTranches && resolvedDeletedSlotAppId) {
        const targetIdLower = resolvedDeletedSlotAppId.toLowerCase();
        for (const rn of group.allRowNums) {
          const rArr = valuesGrid[rn - 1] || [];
          for (const bCol of [75, 82, 89]) {
            if (rn === vTargetRowNum && bCol === baseCol) continue;
            const idStr = String(rArr[bCol + 6] ?? "").trim();
            if (idStr && idStr.toLowerCase() === targetIdLower) {
              for (let k = 0; k < 7; k++) {
                writeCell(rn - 1, bCol + k, "");
              }
              if (clearSlotNotesInVirtualGrid_(notesGrid, rn - 1, bCol, 7)) {
                notesChanged = true;
              }
              clearedTrancheCount++;
            }
          }
        }
      }

      let varRetAutoBumpedDc = null;
      if (effectiveTab === "Confirmed" && !deleteSlot && !isExpPlaceholder && isVariableRetainerRow(valuesGrid[1])) {
        let realBillsTotal = 0;
        for (const rn of group.allRowNums) {
          const rArr = valuesGrid[rn - 1] || [];
          for (const bCol of [75, 82, 89]) {
            const dStr = String(rArr[bCol] ?? "").trim();
            const aNum = parseFloat(String(rArr[bCol + 1] ?? "").replace(/[£$€,\s]/g, "")) || 0;
            const stStr = String(rArr[bCol + 5] ?? "").trim().toLowerCase();
            const idStr = String(rArr[bCol + 6] ?? "").trim();
            if (aNum > 0 && ((!isPlaceholderExpense(idStr, dStr, stStr)) || stStr === "paid" || stStr === "received")) {
              realBillsTotal += aNum;
            }
          }
        }
        realBillsTotal = Math.round(realBillsTotal * 100) / 100;
        const curDC = parseFloat(String(valuesGrid[1]?.[33] ?? "").replace(/[£$€,\s]/g, "")) || 0;
        if (realBillsTotal > curDC + 0.01) {
          const isJC = isJobCostingStyle({ headers: headerRow });
          const dcCol = isJC ? 10 : 33;
          const existingF = String(formulasGrid[1]?.[dcCol] ?? "").trim();
          if (!existingF.startsWith("=")) {
            varRetAutoBumpedDc = realBillsTotal;
            writeCell(1, dcCol, varRetAutoBumpedDc);
            if (isJC) valuesGrid[1][33] = varRetAutoBumpedDc;
          }
        }
      }

      return {
        vTargetRowNum,
        vTargetSlotNum,
        varRetAutoBumpedDc,
        resolvedDeletedSlotAppId,
        clearedTrancheCount,
        notesChanged,
        txIdWritten: !deleteSlot ? sanitizeFormulaInput(expense.transactionId || "") : "",
        effectiveBudgetOrRevenue: {
          expense: varRetAutoBumpedDc !== null ? varRetAutoBumpedDc : jobBudget,
        },
      };
    },
  });

  if (!reconcRes?.handled) return { handled: false };

  const m = reconcRes.mutRes || {};
  const realParentRow = parseValidSheetRow_(reconcRes.job.sheet_row_num);
  const realRowNum = realParentRow !== null ? Number(m.vTargetRowNum) + (realParentRow - 2) : null;
  const { placeholderAdjustment, normalizedSlots } = remapNormResForResponse_(reconcRes.normRes, realParentRow || 2, 2);
  const deletedSlotAppId = m.resolvedDeletedSlotAppId || initialDeletedSlotAppId;

  let finalExpUuid = existingSlot?.id || null;
  if (!deleteSlot) {
    const relocTarget = (reconcRes.normRes?.relocations || []).find(
      (r) => !r.isEmpty && Number(r.fromRow) === Number(m.vTargetRowNum) && Number(r.fromSlot) === Number(m.vTargetSlotNum)
    );
    const lookupVRow = relocTarget ? Number(relocTarget.toRow) : Number(m.vTargetRowNum);
    const lookupVSlot = relocTarget ? Number(relocTarget.toSlot) : Number(m.vTargetSlotNum);
    const matchedPersisted =
      (reconcRes.persistedExps || []).find(
        (e) => !e.is_placeholder && m.txIdWritten && String(e.external_app_id || "").trim().toLowerCase() === m.txIdWritten.toLowerCase()
      ) ||
      (reconcRes.persistedExps || []).find(
        (e) => Number(e.row_offset) === lookupVRow - 2 && Number(e.slot_index) === lookupVSlot - 1
      );
    if (matchedPersisted?.id) finalExpUuid = matchedPersisted.id;
  }

  return {
    handled: true,
    success: true,
    deleted: Boolean(deleteSlot),
    ...(deleteSlot ? { deletedRowNum: realRowNum, deletedSlotNum: m.vTargetSlotNum, clearedTrancheCount: m.clearedTrancheCount || 1 } : {}),
    ...(deletedSlotAppId ? { deletedSlotAppId } : {}),
    rowNum: realRowNum,
    slotNum: m.vTargetSlotNum,
    jobUuid: reconcRes.job.id,
    expenseUuid: finalExpUuid,
    placeholderAdjustment,
    normalizedSlots,
    ...(m.varRetAutoBumpedDc !== null && m.varRetAutoBumpedDc !== undefined ? { updatedDirectCosts: m.varRetAutoBumpedDc } : {}),
    clientName: sbCtx.clientName,
    masterSheetId: sbCtx.masterSheetId,
    endClient: reconcRes.job.customer_name || "",
    jobName: reconcRes.job.job_name || "",
  };
}

export async function assignInvoiceToJobDirect({
  clientSheetId,
  clientName = "",
  masterSheetId = "",
  rowNum,
  slotNum,
  invoice = null,
  invoices = null,
  createNewRow = false,
  jobClient = "",
  jobName = "",
  updateClientName = false,
  newClientName = "",
  updateJobName = false,
  newJobName = "",
  updateJobRevenue = false,
  newJobRevenue = undefined,
  keepJobRevenue = false,
  unlinkExternalRevenue = false,
  updateJobRecharged = false,
  newJobRecharged = undefined,
  explicitSlotSelection = false,
  keepManualPlaceholders = undefined,
  allowReplaceBlankStatusRef = false,
  fromTriage = false,
  jobUuid = null,
  invoiceUuid = null,
}) {
  const invoiceList = Array.isArray(invoices) && invoices.length > 0 ? invoices : (invoice ? [invoice] : []);
  if (invoiceList.length === 0) return { handled: false };

  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "jobs")) return { handled: false };
  if (masterSheetId && !sbCtx.masterSheetId) sbCtx.masterSheetId = masterSheetId;

  const supabase = getSupabaseAdmin();
  const resolved = await resolveJobAndSlotDirect_({
    sbCtx,
    supabase,
    tabName: "Confirmed",
    jobUuid,
    itemUuid: invoiceUuid,
    entityTable: "pulse_job_invoices",
    rowNum,
    slotNum,
    jobClient,
    jobName,
    allowFallbackByNames: true,
  });
  const { job } = resolved;
  if (!job?.id) return { handled: false };

  const effectiveTab = job.tab_type === "pipeline" ? "Pipeline" : "Confirmed";
  const isConfTab = effectiveTab === "Confirmed";
  const tolerRes = await getToleranceValues(null, sbCtx.masterSheetId || clientSheetId, {
    clientName: sbCtx.clientName,
    clientId: sbCtx.clientId,
  }).catch(() => null);
  const { resolveLiveInvoiceSlot_, isAutoInvoicePlaceholderRef_ } = await import("./workspaces.js");

  const batchInvParentRow = parseValidSheetRow_(job.sheet_row_num);
  const batchInvOffset = resolved.existingSlot ? Number(resolved.existingSlot.row_offset || 0) : (batchInvParentRow !== null && resolved.parsedRow >= batchInvParentRow ? resolved.parsedRow - batchInvParentRow : 0);
  const reqStartSlot = resolved.parsedSlot >= 1 && resolved.parsedSlot <= 3 ? resolved.parsedSlot : 1;

  const reconcRes = await reconcileAndPersistJobSlotsDirect_({
    sbCtx,
    supabase,
    tabName: effectiveTab,
    job,
    normalizeKind: "invoice",
    extraChildRows: createNewRow ? 1 : 0,
    tolerances: tolerRes,
    repackSlots: true,
    mutateProjectedGridFn: async ({ group, valuesGrid, formulasGrid, headerRow, writeCell, appendVirtualChildRow }) => {
      let firstNewVRow = createNewRow ? group.lastRowNum : null;
      let currVRow = createNewRow
        ? group.lastRowNum
        : Math.max(2, Math.min(group.lastRowNum, 2 + Math.max(0, batchInvOffset)));
      let currSlot = createNewRow ? 1 : reqStartSlot;

      const cleanNewClientName = String(newClientName || "").trim();
      if (updateClientName && cleanNewClientName) {
        for (const r of group.allRowNums) {
          const existingA = String(valuesGrid?.[r - 1]?.[0] || "").trim();
          if (r === 2 || (createNewRow && r === currVRow) || existingA !== "") {
            writeCell(r - 1, 0, sanitizeFormulaInput(cleanNewClientName));
          }
        }
      }

      const cleanNewJobName = String(newJobName || "").trim();
      if (updateJobName && cleanNewJobName) {
        for (const r of group.allRowNums) {
          const existingB = String(valuesGrid?.[r - 1]?.[1] || "").trim();
          if (r === 2 || (createNewRow && r === currVRow) || existingB !== "") {
            writeCell(r - 1, 1, sanitizeFormulaInput(cleanNewJobName));
          }
        }
      }

      let effectiveRecharged = undefined;
      if (isConfTab && updateJobRecharged && newJobRecharged !== undefined) {
        const newRechNum = Math.max(0, Math.round((parseFloat(String(newJobRecharged ?? "0").replace(/[£$€,\s]/g, "")) || 0) * 100) / 100);
        const rechCellVal = newRechNum > 0 ? newRechNum : "";
        writeCell(1, 17, rechCellVal);
        effectiveRecharged = rechCellVal;
      }

      let effectiveRevenue = undefined;
      if (updateJobRevenue && newJobRevenue !== undefined) {
        const requestedBillable = parseFloat(String(newJobRevenue ?? "0").replace(/[£$€,\s]/g, "")) || 0;
        const isJC = isJobCostingStyle({ headers: headerRow });
        const rechargedExp = isConfTab
          ? (parseFloat(String(valuesGrid?.[1]?.[17] || "0").replace(/[£$€,\s]/g, "")) || 0)
          : 0;
        const pureFee = Math.max(0, Math.round((requestedBillable - rechargedExp) * 100) / 100);
        if (isJC) {
          writeCell(1, 8, pureFee);
          writeCell(1, 32, isConfTab ? `=if(I2=0,"",I2)` : `=I2`);
        } else {
          writeCell(1, 32, pureFee);
        }
        effectiveRevenue = pureFee;
      }

      const placed = [];
      let firstVRow = currVRow;
      let firstVSlot = currSlot;
      let lastVRow = currVRow;
      let lastVSlot = currSlot;

      for (let i = 0; i < invoiceList.length; i++) {
        const inv = invoiceList[i];
        let tVRow = currVRow;
        let tSlot = currSlot;
        let invWasNewRow = Boolean(createNewRow && i === 0);

        if (createNewRow && currSlot > 3) {
          tVRow = appendVirtualChildRow();
          tSlot = 1;
          invWasNewRow = true;
          if (firstNewVRow === null) firstNewVRow = tVRow;
        } else if (!(createNewRow && i === 0)) {
          const invForSlot = inv?.invoiceNo ? inv : (inv?.ref ? { ...inv, invoiceNo: inv.ref } : inv);
          const liveResolved = await resolveLiveInvoiceSlot_(
            null,
            sbCtx.clientSheetId || "",
            effectiveTab,
            group.allRowNums,
            currVRow,
            currSlot,
            invForSlot,
            {
              preferRequestedIfValid: Boolean(!fromTriage && !createNewRow && explicitSlotSelection && i === 0),
              allowReplaceBlankStatusRequestedSlot: Boolean(!fromTriage && explicitSlotSelection && allowReplaceBlankStatusRef && i === 0),
              skipManualPlaceholders: Boolean(!fromTriage && keepManualPlaceholders),
              cachedAllRows: valuesGrid,
              jobClient: cleanNewClientName || jobClient || job.customer_name || "",
              jobName: cleanNewJobName || jobName || job.job_name || "",
              inMemoryOnly: true,
            }
          ).catch(() => null);

          if (liveResolved?.rowNum && liveResolved?.slotNum) {
            while (liveResolved.rowNum >= 2 && !group.allRowNums.includes(liveResolved.rowNum)) {
              const prevLen = group.allRowNums.length;
              appendVirtualChildRow();
              if (group.allRowNums.length === prevLen) break;
            }
            tVRow = liveResolved.rowNum;
            tSlot = liveResolved.slotNum;
            invWasNewRow = Boolean(liveResolved.createdNewRow);
            if (liveResolved.createdNewRow && firstNewVRow === null) firstNewVRow = tVRow;
          } else {
            // Check if any slot across group is completely free or placeholder; otherwise spill to new virtual child row
            let foundFree = null;
            for (const rn of group.allRowNums) {
              const rArr = valuesGrid[rn - 1] || [];
              for (let s = 1; s <= 3; s++) {
                const bc = s === 1 ? 41 : s === 2 ? 48 : 55;
                const refV = String(rArr[bc + 1] ?? "").trim();
                const amtV = parseFloat(String(rArr[bc] ?? "").replace(/[£$€,\s]/g, "")) || 0;
                if (!refV && amtV === 0) {
                  foundFree = { rowNum: rn, slotNum: s };
                  break;
                }
              }
              if (foundFree) break;
            }
            if (foundFree) {
              tVRow = foundFree.rowNum;
              tSlot = foundFree.slotNum;
            } else {
              tVRow = appendVirtualChildRow();
              tSlot = 1;
              invWasNewRow = true;
              if (firstNewVRow === null) firstNewVRow = tVRow;
            }
          }
        }

        const baseCol = tSlot === 1 ? 41 : tSlot === 2 ? 48 : 55;
        const formattedSent = inv.sentDate ? (toSheetDateFormat(inv.sentDate) || "") : "";
        let days = 30;
        if (inv.sentDate && inv.dueDate) {
          const sentD = parseSheetDate(inv.sentDate);
          const dueD = parseSheetDate(inv.dueDate);
          if (sentD && dueD) {
            const diff = Math.round((dueD.getTime() - sentD.getTime()) / 86400000);
            if (!Number.isNaN(diff)) days = diff;
          }
        } else if (inv.daysToPay !== undefined && inv.daysToPay !== null && String(inv.daysToPay).trim() !== "") {
          const parsedDays = parseInt(inv.daysToPay, 10);
          if (!Number.isNaN(parsedDays)) days = parsedDays;
        }
        const invAmt = parseFloat(String(inv.amount ?? "0").replace(/[£$€,\s]/g, "")) || 0;
        const invRef = stripSheetTextEscape(inv.invoiceNo || inv.ref || "");
        const cleanStatus = inv.status ? canonicalizeInvoiceStatus(inv.status) : "";
        const invStatus = sanitizeFormulaInput(cleanStatus);
        const hasAssignRech = isConfTab && inv.ofWhichRechgd !== undefined;
        const rechNum = hasAssignRech
          ? Math.max(0, Math.round((parseFloat(String(inv.ofWhichRechgd || "").replace(/[£$€,\s]/g, "")) || 0) * 100) / 100)
          : 0;
        const rechVal = hasAssignRech ? (rechNum > 0 ? rechNum : "") : undefined;
        const cmVal = (isConfTab && inv.costMonth !== undefined)
          ? (rechNum > 0 ? sanitizeFormulaInput(String(inv.costMonth || "").trim()) : "")
          : undefined;

        writeCell(tVRow - 1, baseCol, invAmt);
        writeCell(tVRow - 1, baseCol + 1, invRef);
        if (formattedSent) writeCell(tVRow - 1, baseCol + 2, formattedSent);
        writeCell(tVRow - 1, baseCol + 3, days);
        writeCell(tVRow - 1, baseCol + 4, invStatus);
        if (hasAssignRech) writeCell(tVRow - 1, baseCol + 5, rechVal);
        if (cmVal !== undefined && (isConfTab || tSlot !== 3)) writeCell(tVRow - 1, baseCol + 6, cmVal);

        placed.push({
          rowNum: tVRow,
          slotNum: tSlot,
          invoiceNo: inv.invoiceNo || inv.ref || invRef,
          amount: invAmt,
          amt: invAmt,
          sentDate: formattedSent || inv.sentDate || "",
          daysToPay: days,
          status: cleanStatus,
          ...(hasAssignRech ? { ofWhichRechgd: rechVal } : {}),
          ...(cmVal !== undefined ? { costMonth: cmVal } : {}),
          isNewRow: invWasNewRow,
        });
        if (i === 0) {
          firstVRow = tVRow;
          firstVSlot = tSlot;
        }
        lastVRow = tVRow;
        lastVSlot = tSlot;
        currVRow = tVRow;
        currSlot = tSlot + 1;
      }

      const hasExtRevLink = Boolean(job?.extra_fields?._externalLinks?.revenue?.spreadsheetId);
      const shouldUnlinkExternalRevenue = Boolean(
        updateJobRevenue && (unlinkExternalRevenue || (isConfTab && isVariableRetainerRow(valuesGrid[1]) && hasExtRevLink))
      );

      let varRetUpdatedRev = undefined;
      if (isConfTab && !updateJobRevenue && !keepJobRevenue && !hasExtRevLink && isVariableRetainerRow(valuesGrid[1])) {
        let realFeeTotal = 0;
        let realInvCount = 0;
        for (const rn of group.allRowNums) {
          const rArr = valuesGrid[rn - 1] || [];
          for (const bCol of [41, 48, 55]) {
            const amt = parseFloat(String(rArr[bCol] ?? "").replace(/[£$€,\s]/g, "")) || 0;
            const refStr = String(rArr[bCol + 1] ?? "").trim();
            const rAmt = parseFloat(String(rArr[bCol + 5] ?? "").replace(/[£$€,\s]/g, "")) || 0;
            if (refStr && !isAutoInvoicePlaceholderRef_(refStr) && !isPlaceholderInvoice(refStr)) {
              realFeeTotal += Math.max(0, amt - rAmt);
              realInvCount++;
            }
          }
        }
        realFeeTotal = Math.round(realFeeTotal * 100) / 100;
        if (realInvCount > 0) {
          const isJC = isJobCostingStyle({ headers: headerRow });
          const revCol = isJC ? 8 : 32;
          const existingF = String(formulasGrid[1]?.[revCol] ?? "").trim();
          if (!existingF.startsWith("=")) {
            varRetUpdatedRev = realFeeTotal;
            effectiveRevenue = realFeeTotal;
            writeCell(1, revCol, realFeeTotal);
            if (isJC) {
              writeCell(1, 32, `=if(I2=0,"",I2)`);
              valuesGrid[1][32] = realFeeTotal;
            }
          }
        }
      }

      return {
        placed,
        firstNewVRow,
        firstVRow,
        firstVSlot,
        lastVRow,
        lastVSlot,
        effectiveRevenue,
        effectiveRecharged,
        varRetUpdatedRev,
        unlinkExternalRevenue: shouldUnlinkExternalRevenue,
        effectiveBudgetOrRevenue: { invoice: effectiveRevenue },
      };
    },
  });

  if (!reconcRes?.handled) return { handled: false };

  const m = reconcRes.mutRes || {};
  const realParentRow = parseValidSheetRow_(reconcRes.job.sheet_row_num);
  const rowDelta = realParentRow !== null ? realParentRow - 2 : 0;
  const invRelocs = reconcRes.normRes?.relocations || [];
  const remapCoord = (vR, vS) => {
    const rel = invRelocs.find((r) => !r.isEmpty && r.fromRow === vR && r.fromSlot === vS);
    return rel ? { vRow: rel.toRow, vSlot: rel.toSlot } : { vRow: vR, vSlot: vS };
  };
  const remappedFirst = remapCoord(m.firstVRow || m.lastVRow || 2, m.firstVSlot || m.lastVSlot || 1);
  const remappedPlaced = (m.placed || []).map((p) => {
    const next = remapCoord(p.rowNum, p.slotNum);
    return {
      ...p,
      rowNum: realParentRow !== null ? next.vRow + rowDelta : null,
      slotNum: next.vSlot,
    };
  });
  const firstNewRowNum = m.firstNewVRow && realParentRow !== null ? m.firstNewVRow + rowDelta : null;
  const targetRowNum = realParentRow !== null ? remappedFirst.vRow + rowDelta : null;
  const { placeholderAdjustment, normalizedSlots } = remapNormResForResponse_(reconcRes.normRes, realParentRow || 2, 2);

  return {
    handled: true,
    success: true,
    jobUuid: reconcRes.job.id,
    newRowNum: createNewRow ? (firstNewRowNum ?? targetRowNum) : firstNewRowNum,
    targetRowNum,
    targetSlotNum: remappedFirst.vSlot || 1,
    placed: remappedPlaced,
    placeholderAdjustment,
    normalizedSlots,
    updatedRevenue: (updateJobRevenue || m.varRetUpdatedRev !== undefined) ? m.effectiveRevenue : undefined,
    updatedRechargedExpenses: updateJobRecharged ? m.effectiveRecharged : undefined,
    unlinkedExternalRevenue: Boolean(m.unlinkExternalRevenue),
    clientName: sbCtx.clientName,
    masterSheetId: sbCtx.masterSheetId,
    endClient: reconcRes.job.customer_name || "",
    jobName: reconcRes.job.job_name || "",
  };
}

function formatCatalogExpenseDescription_(exp) {
  let rawVendor = String(exp?.contactName || "").trim();
  let rawDesc = String(exp?.description || "").trim();
  const rawAccount = String(exp?.accountName || "").trim();
  const bracketRegex = /^([^(]+?)\s*[\(\[]([^)\]]+)[\)\]]$/;

  let vendor = "";
  let description = "";
  if (rawVendor) {
    const vMatch = rawVendor.match(bracketRegex);
    if (vMatch) {
      vendor = vMatch[1].trim();
      description = vMatch[2].trim();
    } else {
      vendor = rawVendor;
    }
  }
  if (rawDesc) {
    const dMatch = rawDesc.match(bracketRegex);
    if (dMatch) {
      if (!vendor) vendor = dMatch[1].trim();
      if (!description || description === rawDesc) description = dMatch[2].trim();
    } else if (!description) {
      if (!vendor || rawDesc.toLowerCase() !== vendor.toLowerCase()) description = rawDesc;
    }
  }
  if (!vendor) {
    vendor = rawDesc || rawAccount || "Expense";
    if (vendor === description) description = "";
  }
  if (description && vendor && description.toLowerCase() === vendor.toLowerCase()) {
    description = "";
  }
  if (vendor && description) return `${vendor} (${description})`;
  return vendor || description || exp?.accountName || "";
}

export async function assignExpenseToJobDirect({
  clientSheetId,
  clientName = "",
  masterSheetId = "",
  rowNum,
  slotNum,
  expense = null,
  expenses = null,
  createNewRow = false,
  jobClient = "",
  jobName = "",
  jobUuid = null,
  expenseUuid = null,
  jobBudget = undefined,
  fromTriage = false,
}) {
  const expenseList = Array.isArray(expenses) && expenses.length > 0 ? expenses : (expense ? [expense] : []);
  if (expenseList.length === 0) return { handled: false };

  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "jobs")) return { handled: false };
  if (masterSheetId && !sbCtx.masterSheetId) sbCtx.masterSheetId = masterSheetId;

  const supabase = getSupabaseAdmin();
  const resolved = await resolveJobAndSlotDirect_({
    sbCtx,
    supabase,
    tabName: "Confirmed",
    jobUuid,
    itemUuid: expenseUuid,
    entityTable: "pulse_job_expenses",
    rowNum,
    slotNum,
    jobClient,
    jobName,
    allowFallbackByNames: true,
  });
  const { job } = resolved;
  if (!job?.id) return { handled: false };

  const effectiveTab = job.tab_type === "pipeline" ? "Pipeline" : "Confirmed";
  const tolerRes = await getToleranceValues(null, sbCtx.masterSheetId || clientSheetId, {
    clientName: sbCtx.clientName,
    clientId: sbCtx.clientId,
  }).catch(() => null);
  const { resolveLiveExpenseSlot_, isAutoExpensePlaceholderId_ } = await import("./workspaces.js");

  const batchExpParentRow = parseValidSheetRow_(job.sheet_row_num);
  const batchExpOffset = resolved.existingSlot ? Number(resolved.existingSlot.row_offset || 0) : (batchExpParentRow !== null && resolved.parsedRow >= batchExpParentRow ? resolved.parsedRow - batchExpParentRow : 0);
  const reqStartSlot = resolved.parsedSlot >= 1 && resolved.parsedSlot <= 3 ? resolved.parsedSlot : 1;

  const reconcRes = await reconcileAndPersistJobSlotsDirect_({
    sbCtx,
    supabase,
    tabName: effectiveTab,
    job,
    normalizeKind: "expense",
    extraChildRows: createNewRow ? 1 : 0,
    tolerances: tolerRes,
    repackSlots: true,
    mutateProjectedGridFn: async ({ group, valuesGrid, formulasGrid, headerRow, writeCell, appendVirtualChildRow }) => {
      let firstNewVRow = createNewRow ? group.lastRowNum : null;
      let currVRow = createNewRow
        ? group.lastRowNum
        : Math.max(2, Math.min(group.lastRowNum, 2 + Math.max(0, batchExpOffset)));
      let currSlot = createNewRow ? 1 : reqStartSlot;

      const placed = [];
      let lastVRow = currVRow;
      let lastVSlot = currSlot;

      for (let i = 0; i < expenseList.length; i++) {
        const exp = expenseList[i];
        let tVRow = currVRow;
        let tSlot = currSlot;

        if (createNewRow && currSlot > 3) {
          tVRow = appendVirtualChildRow();
          tSlot = 1;
          if (firstNewVRow === null) firstNewVRow = tVRow;
        } else if (!createNewRow) {
          const liveResolved = await resolveLiveExpenseSlot_(
            null,
            sbCtx.clientSheetId || "",
            effectiveTab,
            group.allRowNums,
            currVRow,
            currSlot,
            exp,
            {
              preferRequestedIfValid: Boolean(!fromTriage && expenseList.length === 1),
              cachedAllRows: valuesGrid,
              jobClient: jobClient || job.customer_name || "",
              jobName: jobName || job.job_name || "",
              inMemoryOnly: true,
            }
          ).catch(() => null);

          if (liveResolved?.rowNum && liveResolved?.slotNum) {
            while (liveResolved.rowNum >= 2 && !group.allRowNums.includes(liveResolved.rowNum)) {
              const prevLen = group.allRowNums.length;
              appendVirtualChildRow();
              if (group.allRowNums.length === prevLen) break;
            }
            tVRow = liveResolved.rowNum;
            tSlot = liveResolved.slotNum;
            if (liveResolved.createdNewRow && firstNewVRow === null) firstNewVRow = tVRow;
          } else {
            let foundFree = null;
            for (const rn of group.allRowNums) {
              const rArr = valuesGrid[rn - 1] || [];
              for (let s = 1; s <= 3; s++) {
                const bc = s === 1 ? 75 : s === 2 ? 82 : 89;
                const dV = String(rArr[bc] ?? "").trim();
                const aV = parseFloat(String(rArr[bc + 1] ?? "").replace(/[£$€,\s]/g, "")) || 0;
                const idV = String(rArr[bc + 6] ?? "").trim();
                if (!idV && !dV && aV === 0) {
                  foundFree = { rowNum: rn, slotNum: s };
                  break;
                }
              }
              if (foundFree) break;
            }
            if (foundFree) {
              tVRow = foundFree.rowNum;
              tSlot = foundFree.slotNum;
            } else {
              tVRow = appendVirtualChildRow();
              tSlot = 1;
              if (firstNewVRow === null) firstNewVRow = tVRow;
            }
          }
        }

        const baseCol = tSlot === 1 ? 75 : tSlot === 2 ? 82 : 89;
        const formattedDate = exp.date ? (toSheetDateFormat(exp.date) || exp.date) : "";
        const desc = formatCatalogExpenseDescription_(exp);
        const days = parseInt(exp.daysToPay, 10) || 30;
        const amt = parseFloat(String(exp.amount ?? "0").replace(/[£$€,\s]/g, "")) || 0;
        const explicitVat = String(exp.vatYesNo ?? exp.vat ?? "").trim().toLowerCase();
        const vatAmountRaw = parseFloat(String(exp.vatAmount ?? "0").replace(/[£$€,\s]/g, "")) || 0;
        const vatYesNo = explicitVat === "yes" ? "Yes" : explicitVat === "no" ? "No" : (Math.abs(vatAmountRaw) > 0.005 ? "Yes" : "No");
        const rawExpStatus = String(exp.status || "").trim();
        const cleanExpStatus = rawExpStatus.toLowerCase() === "placeholder"
          ? ""
          : (rawExpStatus ? canonicalizeExpenseStatus(rawExpStatus) : "");
        const st = sanitizeFormulaInput(cleanExpStatus);
        const txId = sanitizeFormulaInput(exp.appId || "");
        const vals = [sanitizeFormulaInput(desc), amt, sanitizeFormulaInput(vatYesNo), formattedDate, days, st, txId];

        for (let k = 0; k < 7; k++) {
          writeCell(tVRow - 1, baseCol + k, vals[k]);
        }

        placed.push({
          rowNum: tVRow,
          slotNum: tSlot,
          description: desc,
          amount: amt,
          amt,
          vat: vatYesNo,
          date: formattedDate,
          status: st,
          transactionId: txId,
          appId: exp.appId || txId,
        });
        lastVRow = tVRow;
        lastVSlot = tSlot;
        currVRow = tVRow;
        currSlot = tSlot + 1;
      }

      let varRetAutoBumpedDc = null;
      if (effectiveTab === "Confirmed" && isVariableRetainerRow(valuesGrid[1])) {
        let realBillsTotal = 0;
        for (const rn of group.allRowNums) {
          const rArr = valuesGrid[rn - 1] || [];
          for (const bCol of [75, 82, 89]) {
            const dStr = String(rArr[bCol] ?? "").trim();
            const aNum = parseFloat(String(rArr[bCol + 1] ?? "").replace(/[£$€,\s]/g, "")) || 0;
            const stStr = String(rArr[bCol + 5] ?? "").trim().toLowerCase();
            const idStr = String(rArr[bCol + 6] ?? "").trim();
            if (aNum > 0 && !isAutoExpensePlaceholderId_(idStr) && !isPlaceholderExpense(idStr, dStr, stStr)) {
              realBillsTotal += aNum;
            }
          }
        }
        realBillsTotal = Math.round(realBillsTotal * 100) / 100;
        const curDC = parseFloat(String(valuesGrid[1]?.[33] ?? "").replace(/[£$€,\s]/g, "")) || 0;
        if (realBillsTotal > curDC + 0.01) {
          const isJC = isJobCostingStyle({ headers: headerRow });
          const dcCol = isJC ? 10 : 33;
          const existingF = String(formulasGrid[1]?.[dcCol] ?? "").trim();
          if (!existingF.startsWith("=")) {
            varRetAutoBumpedDc = realBillsTotal;
            writeCell(1, dcCol, varRetAutoBumpedDc);
            if (isJC) valuesGrid[1][33] = varRetAutoBumpedDc;
          }
        }
      }

      return {
        placed,
        firstNewVRow,
        lastVRow,
        lastVSlot,
        varRetAutoBumpedDc,
        effectiveBudgetOrRevenue: {
          expense: varRetAutoBumpedDc !== null ? varRetAutoBumpedDc : jobBudget,
        },
      };
    },
  });

  if (!reconcRes?.handled) return { handled: false };

  const m = reconcRes.mutRes || {};
  const realParentRow = parseValidSheetRow_(reconcRes.job.sheet_row_num);
  const rowDelta = realParentRow !== null ? realParentRow - 2 : 0;
  const expRelocs = reconcRes.normRes?.relocations || [];
  const remapExpCoord = (vR, vS) => {
    const rel = expRelocs.find((r) => !r.isEmpty && r.fromRow === vR && r.fromSlot === vS);
    return rel ? { vRow: rel.toRow, vSlot: rel.toSlot } : { vRow: vR, vSlot: vS };
  };
  const remappedPlaced = (m.placed || []).map((p) => {
    const next = remapExpCoord(p.rowNum, p.slotNum);
    return {
      ...p,
      rowNum: realParentRow !== null ? next.vRow + rowDelta : null,
      slotNum: next.vSlot,
    };
  });
  const remappedLast = remapExpCoord(m.lastVRow || 2, m.lastVSlot || 1);
  const firstNewRowNum = m.firstNewVRow && realParentRow !== null ? m.firstNewVRow + rowDelta : null;
  const targetRowNum = realParentRow !== null ? remappedLast.vRow + rowDelta : null;
  const { placeholderAdjustment, normalizedSlots } = remapNormResForResponse_(reconcRes.normRes, realParentRow || 2, 2);

  return {
    handled: true,
    success: true,
    jobUuid: reconcRes.job.id,
    targetRowNum,
    targetSlotNum: remappedLast.vSlot || 1,
    firstNewRowNum,
    placed: remappedPlaced,
    placeholderAdjustment,
    normalizedSlots,
    ...(m.varRetAutoBumpedDc !== null && m.varRetAutoBumpedDc !== undefined ? { updatedDirectCosts: m.varRetAutoBumpedDc } : {}),
    clientName: sbCtx.clientName,
    masterSheetId: sbCtx.masterSheetId,
    endClient: reconcRes.job.customer_name || "",
    jobName: reconcRes.job.job_name || "",
  };
}

export async function moveInvoiceToJobDirect({
  clientSheetId,
  clientName = "",
  masterSheetId = "",
  tabName = "Confirmed",
  sourceRowNum,
  sourceSlotNum,
  sourceJobClient = "",
  sourceJobName = "",
  targetJobClient = "",
  targetJobName = "",
  targetRowNum,
  targetSlotNum,
  createNewRow = false,
  updateTargetRevenue = false,
  newTargetRevenue = undefined,
  invoice,
  sourceJobUuid = null,
  sourceInvoiceUuid = null,
  targetJobUuid = null,
  targetInvoiceUuid = null,
}) {
  if (!invoice) return { handled: false };
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "jobs")) return { handled: false };
  if (masterSheetId && !sbCtx.masterSheetId) sbCtx.masterSheetId = masterSheetId;

  const supabase = getSupabaseAdmin();
  const initialTab = tabName === "Pipeline" ? "Pipeline" : "Confirmed";

  const [srcResolved, tgtResolved] = await Promise.all([
    resolveJobAndSlotDirect_({
      sbCtx,
      supabase,
      tabName: initialTab,
      jobUuid: sourceJobUuid,
      itemUuid: sourceInvoiceUuid,
      entityTable: "pulse_job_invoices",
      rowNum: sourceRowNum,
      slotNum: sourceSlotNum,
      jobClient: sourceJobClient,
      jobName: sourceJobName,
      allowFallbackByNames: true,
    }),
    resolveJobAndSlotDirect_({
      sbCtx,
      supabase,
      tabName: initialTab,
      jobUuid: targetJobUuid,
      itemUuid: targetInvoiceUuid,
      entityTable: "pulse_job_invoices",
      rowNum: targetRowNum,
      slotNum: targetSlotNum,
      jobClient: targetJobClient,
      jobName: targetJobName,
      allowFallbackByNames: true,
    }),
  ]);

  if (!srcResolved.job?.id || !tgtResolved.job?.id) return { handled: false };

  const effectiveTab = srcResolved.effectiveTab === "Pipeline" ? "Pipeline" : "Confirmed";
  const isConfTab = effectiveTab === "Confirmed";
  const tolerRes = await getToleranceValues(null, sbCtx.masterSheetId || clientSheetId, {
    clientName: sbCtx.clientName,
    clientId: sbCtx.clientId,
  }).catch(() => null);
  const { buildRetainerChildPlaceholderSlot } = await import("./retainers.js");

  const srcParentRow = parseValidSheetRow_(srcResolved.job.sheet_row_num);
  const srcOffset = srcResolved.existingSlot ? Number(srcResolved.existingSlot.row_offset || 0) : (srcParentRow !== null && srcResolved.parsedRow >= srcParentRow ? srcResolved.parsedRow - srcParentRow : 0);
  const tgtParentRow = parseValidSheetRow_(tgtResolved.job.sheet_row_num);
  const tgtOffset = tgtResolved.existingSlot ? Number(tgtResolved.existingSlot.row_offset || 0) : (tgtParentRow !== null && tgtResolved.parsedRow >= tgtParentRow ? tgtResolved.parsedRow - tgtParentRow : 0);
  const srcSlotNum = srcResolved.parsedSlot >= 1 && srcResolved.parsedSlot <= 3 ? srcResolved.parsedSlot : 1;
  const sBaseCol = srcSlotNum === 1 ? 41 : srcSlotNum === 2 ? 48 : 55;

  const daysToPay = parseInt(invoice.daysToPay, 10) || 30;
  const invAmt = parseFloat(invoice.amount) || 0;
  const invRef = stripSheetTextEscape(invoice.invoiceNo || invoice.ref || "");
  const invStatus = sanitizeFormulaInput(invoice.status ? canonicalizeInvoiceStatus(invoice.status) : "Sent");
  const formattedSentDate = invoice.sentDate ? (toSheetDateFormat(invoice.sentDate) || invoice.sentDate) : "";

  const isSameJobMove = srcResolved.job.id === tgtResolved.job.id;

  if (isSameJobMove) {
    const reconcRes = await reconcileAndPersistJobSlotsDirect_({
      sbCtx,
      supabase,
      tabName: effectiveTab,
      job: srcResolved.job,
      normalizeKind: "invoice",
      extraChildRows: createNewRow ? 1 : 0,
      tolerances: tolerRes,
      repackSlots: true,
      mutateProjectedGridFn: async ({ group, valuesGrid, notesGrid, headerRow, writeCell }) => {
        const vSrcRow = Math.max(2, Math.min(group.lastRowNum, 2 + Math.max(0, srcOffset)));
        const srcRowBefore = [...(valuesGrid[vSrcRow - 1] || [])];
        const rawMovedRech = isConfTab
          ? (invoice.ofWhichRechgd !== undefined ? invoice.ofWhichRechgd : srcRowBefore[sBaseCol + 5])
          : "";
        const movedRechNum = isConfTab
          ? Math.round((parseFloat(String(rawMovedRech || "").replace(/[£$€,\s]/g, "")) || 0) * 100) / 100
          : 0;
        const movedRechVal = movedRechNum > 0 ? movedRechNum : "";
        const movedCostMonth = (isConfTab && movedRechNum > 0)
          ? sanitizeFormulaInput(String(invoice.costMonth !== undefined ? invoice.costMonth : (srcRowBefore[sBaseCol + 6] ?? "")).trim())
          : "";

        const vTgtRow = createNewRow
          ? group.lastRowNum
          : Math.max(2, Math.min(group.lastRowNum, 2 + Math.max(0, tgtOffset)));
        const vTgtSlot = createNewRow ? 1 : (tgtResolved.parsedSlot >= 1 && tgtResolved.parsedSlot <= 3 ? tgtResolved.parsedSlot : 1);
        const tBaseCol = vTgtSlot === 1 ? 41 : vTgtSlot === 2 ? 48 : 55;

        // Capture source notes, clear source slot & notes, then write destination slot
        const clearLen = isConfTab || srcSlotNum !== 3 ? 7 : 5;
        const capturedSrcNotes = [];
        for (let k = 0; k < clearLen; k++) {
          capturedSrcNotes.push(notesGrid?.[`${vSrcRow - 1}:${sBaseCol + k}`] || "");
        }
        let notesChanged = clearSlotNotesInVirtualGrid_(notesGrid, vSrcRow - 1, sBaseCol, clearLen);
        for (let k = 0; k < clearLen; k++) writeCell(vSrcRow - 1, sBaseCol + k, "");

        const tgtWriteVals = isConfTab || vTgtSlot !== 3
          ? [invAmt, invRef, formattedSentDate, daysToPay, invStatus, movedRechVal, movedCostMonth]
          : [invAmt, invRef, formattedSentDate, daysToPay, invStatus];
        for (let k = 0; k < tgtWriteVals.length; k++) {
          writeCell(vTgtRow - 1, tBaseCol + k, tgtWriteVals[k]);
          if (notesGrid) {
            const dstKey = `${vTgtRow - 1}:${tBaseCol + k}`;
            if (capturedSrcNotes[k]) {
              notesGrid[dstKey] = capturedSrcNotes[k];
              notesChanged = true;
            } else if (Object.prototype.hasOwnProperty.call(notesGrid, dstKey)) {
              delete notesGrid[dstKey];
              notesChanged = true;
            }
          }
        }

        let effectiveTargetRevenue = undefined;
        if (updateTargetRevenue && newTargetRevenue !== undefined) {
          const reqBill = parseFloat(newTargetRevenue) || 0;
          const isJC = isJobCostingStyle({ headers: headerRow });
          const rechExp = isConfTab ? (parseFloat(String(valuesGrid[1]?.[17] || "0").replace(/[£$€,\s]/g, "")) || 0) : 0;
          const pureFee = Math.max(0, Math.round((reqBill - rechExp) * 100) / 100);
          if (isJC) {
            writeCell(1, 8, pureFee);
            writeCell(1, 32, isConfTab ? `=if(I2=0,"",I2)` : `=I2`);
          } else {
            writeCell(1, 32, pureFee);
          }
          effectiveTargetRevenue = pureFee;
        }

        let restoredSourceSlot = null;
        if (isConfTab && vTgtRow !== vSrcRow && vSrcRow !== 2) {
          const parentRow = valuesGrid[1] || [];
          const srcAfter = valuesGrid[vSrcRow - 1] || [];
          const stillHasInv = [41, 48, 55].some((col) => {
            const a = parseFloat(String(srcAfter[col] ?? "0").replace(/[£$€,\s]/g, "")) || 0;
            const rf = String(srcAfter[col + 1] ?? "").trim();
            const snt = String(srcAfter[col + 2] ?? "").trim();
            const st = String(srcAfter[col + 4] ?? "").trim();
            return a > 0 || rf !== "" || snt !== "" || st !== "";
          });
          if (String(parentRow[35] ?? "").trim().toLowerCase().includes("retainer") && !stillHasInv) {
            const retChildRows = group.allRowNums.filter((rn) => rn !== 2).map((rn) => ({ rowNum: rn, row: valuesGrid[rn - 1] || [] }));
            const restored = buildRetainerChildPlaceholderSlot({
              parentRow,
              childRows: retChildRows,
              targetRowNum: vSrcRow,
              deletedRowSnapshot: srcRowBefore,
              tolerance: tolerRes,
            });
            if (restored) {
              restoredSourceSlot = { rowNum: vSrcRow, ...restored.slot };
              for (let k = 0; k < restored.values.length; k++) writeCell(vSrcRow - 1, 41 + k, restored.values[k]);
            }
          }
        }

        return {
          vTgtRow,
          vTgtSlot,
          effectiveTargetRevenue,
          restoredSourceSlot,
          notesChanged,
          effectiveBudgetOrRevenue: { invoice: effectiveTargetRevenue },
        };
      },
    });

    if (!reconcRes?.handled) return { handled: false };
    const m = reconcRes.mutRes || {};
    const realParent = parseValidSheetRow_(reconcRes.job.sheet_row_num);
    const rowDelta = realParent !== null ? realParent - 2 : 0;
    const { placeholderAdjustment, normalizedSlots } = remapNormResForResponse_(reconcRes.normRes, realParent || 2, 2);
    return {
      handled: true,
      success: true,
      targetRowNum: realParent !== null ? Number(m.vTgtRow) + rowDelta : null,
      targetSlotNum: m.vTgtSlot,
      isNewRow: Boolean(createNewRow),
      restoredSourceSlot: m.restoredSourceSlot
        ? { ...m.restoredSourceSlot, rowNum: realParent !== null ? Number(m.restoredSourceSlot.rowNum) + rowDelta : null }
        : null,
      sourcePlaceholderAdjustment: placeholderAdjustment,
      targetPlaceholderAdjustment: placeholderAdjustment,
      sourceNormalizedSlots: normalizedSlots,
      targetNormalizedSlots: normalizedSlots,
      updatedTargetRevenue: updateTargetRevenue ? m.effectiveTargetRevenue : undefined,
      clientName: sbCtx.clientName,
      masterSheetId: sbCtx.masterSheetId,
      targetJobName: reconcRes.job.job_name || "",
      sourceJobName: reconcRes.job.job_name || "",
    };
  }

  // Cross-job move: extract source recharged metadata first, write target FIRST, then clear source, then single commit
  const { data: srcInvsBefore } = await supabase
    .from("pulse_job_invoices")
    .select("*")
    .eq("client_id", sbCtx.clientId)
    .eq("job_id", srcResolved.job.id);
  const _unusedCrossJobSrcOffset = srcOffset;
  const matchedSrcInv = (srcInvsBefore || []).find((i) => Number(i.row_offset) === srcOffset && Number(i.slot_index) === srcSlotNum - 1);
  const rawMovedRech = isConfTab
    ? (invoice.ofWhichRechgd !== undefined ? invoice.ofWhichRechgd : (matchedSrcInv?.of_which_recharged ?? ""))
    : "";
  const movedRechNum = isConfTab
    ? Math.round((parseFloat(String(rawMovedRech || "").replace(/[£$€,\s]/g, "")) || 0) * 100) / 100
    : 0;
  const movedRechVal = movedRechNum > 0 ? movedRechNum : "";
  const movedCostMonth = (isConfTab && movedRechNum > 0)
    ? sanitizeFormulaInput(String(invoice.costMonth !== undefined ? invoice.costMonth : (matchedSrcInv?.cost_month ?? "")).trim())
    : "";

  const tgtReconcRes = await reconcileAndPersistJobSlotsDirect_({
    sbCtx,
    supabase,
    tabName: effectiveTab,
    job: tgtResolved.job,
    normalizeKind: "invoice",
    extraChildRows: createNewRow ? 1 : 0,
    tolerances: tolerRes,
    repackSlots: true,
    skipCommit: true,
    mutateProjectedGridFn: async ({ group, valuesGrid, notesGrid, headerRow, writeCell }) => {
      const vTgtRow = createNewRow
        ? group.lastRowNum
        : Math.max(2, Math.min(group.lastRowNum, 2 + Math.max(0, tgtOffset)));
      const vTgtSlot = createNewRow ? 1 : (tgtResolved.parsedSlot >= 1 && tgtResolved.parsedSlot <= 3 ? tgtResolved.parsedSlot : 1);
      const tBaseCol = vTgtSlot === 1 ? 41 : vTgtSlot === 2 ? 48 : 55;
      const tgtWriteVals = isConfTab || vTgtSlot !== 3
        ? [invAmt, invRef, formattedSentDate, daysToPay, invStatus, movedRechVal, movedCostMonth]
        : [invAmt, invRef, formattedSentDate, daysToPay, invStatus];
      let notesChanged = false;
      const srcSlotNotes = matchedSrcInv?.cell_notes && typeof matchedSrcInv.cell_notes === "object" ? matchedSrcInv.cell_notes : null;
      for (let k = 0; k < tgtWriteVals.length; k++) {
        writeCell(vTgtRow - 1, tBaseCol + k, tgtWriteVals[k]);
        if (srcSlotNotes && srcSlotNotes[String(k)] && notesGrid) {
          notesGrid[`${vTgtRow - 1}:${tBaseCol + k}`] = srcSlotNotes[String(k)];
          notesChanged = true;
        }
      }

      let effectiveTargetRevenue = undefined;
      if (updateTargetRevenue && newTargetRevenue !== undefined) {
        const reqBill = parseFloat(newTargetRevenue) || 0;
        const isJC = isJobCostingStyle({ headers: headerRow });
        const rechExp = isConfTab ? (parseFloat(String(valuesGrid[1]?.[17] || "0").replace(/[£$€,\s]/g, "")) || 0) : 0;
        const pureFee = Math.max(0, Math.round((reqBill - rechExp) * 100) / 100);
        if (isJC) {
          writeCell(1, 8, pureFee);
          writeCell(1, 32, isConfTab ? `=if(I2=0,"",I2)` : `=I2`);
        } else {
          writeCell(1, 32, pureFee);
        }
        effectiveTargetRevenue = pureFee;
      }

      return {
        vTgtRow,
        vTgtSlot,
        effectiveTargetRevenue,
        notesChanged,
        effectiveBudgetOrRevenue: { invoice: effectiveTargetRevenue },
      };
    },
  });

  if (!tgtReconcRes?.handled) return { handled: false };

  const srcReconcRes = await reconcileAndPersistJobSlotsDirect_({
    sbCtx,
    supabase,
    tabName: effectiveTab,
    job: srcResolved.job,
    normalizeKind: "invoice",
    tolerances: tolerRes,
    repackSlots: true,
    skipCommit: true,
    mutateProjectedGridFn: async ({ group, valuesGrid, notesGrid, writeCell }) => {
      const vSrcRow = Math.max(2, Math.min(group.lastRowNum, 2 + srcOffset));
      const srcRowBefore = [...(valuesGrid[vSrcRow - 1] || [])];
      const clearLen = isConfTab || srcSlotNum !== 3 ? 7 : 5;
      for (let k = 0; k < clearLen; k++) writeCell(vSrcRow - 1, sBaseCol + k, "");
      const notesChanged = clearSlotNotesInVirtualGrid_(notesGrid, vSrcRow - 1, sBaseCol, clearLen);

      let restoredSourceSlot = null;
      if (isConfTab && vSrcRow !== 2) {
        const parentRow = valuesGrid[1] || [];
        const srcAfter = valuesGrid[vSrcRow - 1] || [];
        const stillHasInv = [41, 48, 55].some((col) => {
          const a = parseFloat(String(srcAfter[col] ?? "0").replace(/[£$€,\s]/g, "")) || 0;
          const rf = String(srcAfter[col + 1] ?? "").trim();
          const snt = String(srcAfter[col + 2] ?? "").trim();
          const st = String(srcAfter[col + 4] ?? "").trim();
          return a > 0 || rf !== "" || snt !== "" || st !== "";
        });
        if (String(parentRow[35] ?? "").trim().toLowerCase().includes("retainer") && !stillHasInv) {
          const retChildRows = group.allRowNums.filter((rn) => rn !== 2).map((rn) => ({ rowNum: rn, row: valuesGrid[rn - 1] || [] }));
          const restored = buildRetainerChildPlaceholderSlot({
            parentRow,
            childRows: retChildRows,
            targetRowNum: vSrcRow,
            deletedRowSnapshot: srcRowBefore,
            tolerance: tolerRes,
          });
          if (restored) {
            restoredSourceSlot = { rowNum: vSrcRow, ...restored.slot };
            for (let k = 0; k < restored.values.length; k++) writeCell(vSrcRow - 1, 41 + k, restored.values[k]);
          }
        }
      }
      return { restoredSourceSlot, notesChanged };
    },
  });

  await commitDirectRelationalProjectionToEngine_(sbCtx, [effectiveTab], {
    ...(tgtReconcRes.notesDidChange || srcReconcRes?.notesDidChange ? { notesChangedTabs: [effectiveTab], allowClearAllNotesTabs: [effectiveTab] } : {}),
  });

  // Re-fetch post-commit targetJob coordinate in case source repack shifted rows
  const { data: freshTgtJob } = await supabase
    .from("pulse_jobs")
    .select("sheet_row_num, job_name")
    .eq("id", tgtResolved.job.id)
    .eq("client_id", sbCtx.clientId)
    .maybeSingle();
  const realTgtParent = parseValidSheetRow_(freshTgtJob?.sheet_row_num) ?? parseValidSheetRow_(tgtReconcRes.job.sheet_row_num);
  const realSrcParent = parseValidSheetRow_(srcReconcRes?.job?.sheet_row_num) ?? parseValidSheetRow_(srcResolved.job.sheet_row_num);

  const tm = tgtReconcRes.mutRes || {};
  const sm = srcReconcRes?.mutRes || {};
  const { placeholderAdjustment: targetPlaceholderAdjustment, normalizedSlots: targetNormalizedSlots } =
    remapNormResForResponse_(tgtReconcRes.normRes, realTgtParent || 2, 2);
  const { placeholderAdjustment: sourcePlaceholderAdjustment, normalizedSlots: sourceNormalizedSlots } =
    remapNormResForResponse_(srcReconcRes?.normRes, realSrcParent || 2, 2);

  return {
    handled: true,
    success: true,
    targetRowNum: realTgtParent !== null ? Number(tm.vTgtRow) + (realTgtParent - 2) : null,
    targetSlotNum: tm.vTgtSlot,
    isNewRow: Boolean(createNewRow),
    restoredSourceSlot: sm.restoredSourceSlot
      ? { ...sm.restoredSourceSlot, rowNum: realSrcParent !== null ? Number(sm.restoredSourceSlot.rowNum) + (realSrcParent - 2) : null }
      : null,
    sourcePlaceholderAdjustment,
    targetPlaceholderAdjustment,
    sourceNormalizedSlots,
    targetNormalizedSlots,
    updatedTargetRevenue: updateTargetRevenue ? tm.effectiveTargetRevenue : undefined,
    clientName: sbCtx.clientName,
    masterSheetId: sbCtx.masterSheetId,
    targetJobName: freshTgtJob?.job_name || tgtResolved.job.job_name || "",
    sourceJobName: srcResolved.job.job_name || "",
  };
}

export async function moveExpenseToJobDirect({
  clientSheetId,
  clientName = "",
  masterSheetId = "",
  tabName = "Confirmed",
  sourceRowNum,
  sourceSlotNum,
  sourceJobClient = "",
  sourceJobName = "",
  targetJobClient = "",
  targetJobName = "",
  targetRowNum,
  targetSlotNum,
  createNewRow = false,
  updateTargetBudget = false,
  newTargetBudget = undefined,
  moveAllSiblingTranches = false,
  expense,
  sourceJobUuid = null,
  sourceExpenseUuid = null,
  targetJobUuid = null,
  targetExpenseUuid = null,
}) {
  if (!expense) return { handled: false };
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "jobs")) return { handled: false };
  if (masterSheetId && !sbCtx.masterSheetId) sbCtx.masterSheetId = masterSheetId;

  const supabase = getSupabaseAdmin();
  const initialTab = tabName === "Pipeline" ? "Pipeline" : "Confirmed";

  const [srcResolved, tgtResolved] = await Promise.all([
    resolveJobAndSlotDirect_({
      sbCtx,
      supabase,
      tabName: initialTab,
      jobUuid: sourceJobUuid,
      itemUuid: sourceExpenseUuid,
      entityTable: "pulse_job_expenses",
      rowNum: sourceRowNum,
      slotNum: sourceSlotNum,
      jobClient: sourceJobClient,
      jobName: sourceJobName,
      allowFallbackByNames: true,
    }),
    resolveJobAndSlotDirect_({
      sbCtx,
      supabase,
      tabName: initialTab,
      jobUuid: targetJobUuid,
      itemUuid: targetExpenseUuid,
      entityTable: "pulse_job_expenses",
      rowNum: targetRowNum,
      slotNum: targetSlotNum,
      jobClient: targetJobClient,
      jobName: targetJobName,
      allowFallbackByNames: true,
    }),
  ]);

  if (!srcResolved.job?.id || !tgtResolved.job?.id) return { handled: false };

  const effectiveTab = srcResolved.effectiveTab === "Pipeline" ? "Pipeline" : "Confirmed";
  const tolerRes = await getToleranceValues(null, sbCtx.masterSheetId || "", {
    clientName: sbCtx.clientName,
    clientId: sbCtx.clientId,
  }).catch(() => null);
  const { findAvailableSlotInGroup_ } = await import("./accountingCatalogService.js");

  const srcParentRow = parseValidSheetRow_(srcResolved.job.sheet_row_num);
  const srcOffset = srcResolved.existingSlot
    ? Number(srcResolved.existingSlot.row_offset || 0)
    : (srcParentRow !== null && srcResolved.parsedRow >= srcParentRow ? srcResolved.parsedRow - srcParentRow : 0);
  const tgtParentRow = parseValidSheetRow_(tgtResolved.job.sheet_row_num);
  const tgtOffset = tgtResolved.existingSlot
    ? Number(tgtResolved.existingSlot.row_offset || 0)
    : (tgtParentRow !== null && tgtResolved.parsedRow >= tgtParentRow ? tgtResolved.parsedRow - tgtParentRow : 0);
  const srcSlotNum = srcResolved.parsedSlot >= 1 && srcResolved.parsedSlot <= 3 ? srcResolved.parsedSlot : 1;

  const cleanTxId = sanitizeFormulaInput(String(expense.transactionId || expense.appId || "").trim());
  const isRealSynced = Boolean(
    cleanTxId &&
    !isPlaceholderExpense(cleanTxId, expense.description || "", expense.status || "")
  );
  const sanitizedStatus = isRealSynced
    ? sanitizeFormulaInput(canonicalizeExpenseStatus(expense.status || "") || "")
    : (String(expense.status || "").trim().toLowerCase() === "placeholder"
      ? ""
      : sanitizeFormulaInput(canonicalizeExpenseStatus(expense.status || "") || ""));
  const formattedSingleDate = expense.date ? (toSheetDateFormat(expense.date) || expense.date) : "";
  const singleVals = [
    sanitizeFormulaInput(String(expense.description || "").trim()),
    Math.round((parseFloat(String(expense.amount ?? "").replace(/[£$€,\s]/g, "")) || 0) * 100) / 100,
    sanitizeFormulaInput(String(expense.vat || "No").trim() || "No"),
    formattedSingleDate,
    parseInt(expense.daysToPay, 10) || 30,
    sanitizedStatus,
    cleanTxId,
  ];

  const writeExpenseSlot = (writeCell, vRow, vSlot, vals) => {
    const bCol = vSlot === 1 ? 75 : vSlot === 2 ? 82 : 89;
    for (let k = 0; k < 7; k++) {
      writeCell(vRow - 1, bCol + k, vals[k]);
    }
  };

  const applyBudgetUpdateIfSafe = (valuesGrid, formulasGrid, headerRow, writeCell) => {
    if (!updateTargetBudget || newTargetBudget === undefined) return undefined;
    const isJC = isJobCostingStyle({ headers: headerRow });
    if (isJC) return undefined;
    const budget = Math.max(0, Math.round((parseFloat(String(newTargetBudget).replace(/[£$€,\s]/g, "")) || 0) * 100) / 100);
    if (isVariableRetainerRow(valuesGrid[1]) && String(formulasGrid[1]?.[33] || "").trim().startsWith("=")) {
      return undefined;
    }
    writeCell(1, 33, budget);
    return budget;
  };

  const isSameJobMove = srcResolved.job.id === tgtResolved.job.id;

  if (isSameJobMove) {
    const reconcRes = await reconcileAndPersistJobSlotsDirect_({
      sbCtx,
      supabase,
      tabName: effectiveTab,
      job: srcResolved.job,
      normalizeKind: "expense",
      extraChildRows: createNewRow ? 1 : 0,
      tolerances: tolerRes,
      repackSlots: true,
      mutateProjectedGridFn: async ({ group, valuesGrid, formulasGrid, notesGrid, headerRow, writeCell }) => {
        const vSrcRow = Math.max(2, Math.min(group.lastRowNum, 2 + Math.max(0, srcOffset)));
        const vTgtRow = createNewRow
          ? group.lastRowNum
          : Math.max(2, Math.min(group.lastRowNum, 2 + Math.max(0, tgtOffset)));
        const vTgtSlot = createNewRow ? 1 : (tgtResolved.parsedSlot >= 1 && tgtResolved.parsedSlot <= 3 ? tgtResolved.parsedSlot : 1);

        const sBaseCol = srcSlotNum === 1 ? 75 : srcSlotNum === 2 ? 82 : 89;
        const tBaseCol = vTgtSlot === 1 ? 75 : vTgtSlot === 2 ? 82 : 89;
        const capturedSrcNotes = Array.from({ length: 7 }, (_, k) => notesGrid?.[`${vSrcRow - 1}:${sBaseCol + k}`] || "");
        let notesChanged = clearSlotNotesInVirtualGrid_(notesGrid, vSrcRow - 1, sBaseCol, 7);

        writeExpenseSlot(writeCell, vSrcRow, srcSlotNum, ["", "", "", "", "", "", ""]);
        writeExpenseSlot(writeCell, vTgtRow, vTgtSlot, singleVals);
        if (notesGrid) {
          for (let k = 0; k < 7; k++) {
            const dstKey = `${vTgtRow - 1}:${tBaseCol + k}`;
            if (capturedSrcNotes[k]) {
              notesGrid[dstKey] = capturedSrcNotes[k];
              notesChanged = true;
            } else if (Object.prototype.hasOwnProperty.call(notesGrid, dstKey)) {
              delete notesGrid[dstKey];
              notesChanged = true;
            }
          }
        }

        const effectiveTargetBudget = applyBudgetUpdateIfSafe(valuesGrid, formulasGrid, headerRow, writeCell);
        return {
          vTgtRow,
          vTgtSlot,
          effectiveTargetBudget,
          notesChanged,
          effectiveBudgetOrRevenue: { expense: effectiveTargetBudget },
        };
      },
    });

    if (!reconcRes?.handled) return { handled: false };
    const m = reconcRes.mutRes || {};
    const realParent = parseValidSheetRow_(reconcRes.job.sheet_row_num) ?? 2;
    const { placeholderAdjustment, normalizedSlots } = remapNormResForResponse_(reconcRes.normRes, realParent, 2);
    return {
      handled: true,
      success: true,
      targetRowNum: Number(m.vTgtRow) + (realParent - 2),
      targetSlotNum: m.vTgtSlot,
      isNewRow: Boolean(createNewRow),
      movedTrancheCount: 1,
      sourcePlaceholderAdjustment: placeholderAdjustment,
      targetPlaceholderAdjustment: placeholderAdjustment,
      sourceNormalizedSlots: normalizedSlots,
      targetNormalizedSlots: normalizedSlots,
      updatedTargetBudget: m.effectiveTargetBudget,
      clientName: sbCtx.clientName,
      masterSheetId: sbCtx.masterSheetId,
      targetJobName: reconcRes.job.job_name || "",
      sourceJobName: reconcRes.job.job_name || "",
    };
  }

  // Cross-job move: load source job expense rows first
  const { data: srcExpsBefore } = await supabase
    .from("pulse_job_expenses")
    .select("*")
    .eq("client_id", sbCtx.clientId)
    .eq("job_id", srcResolved.job.id)
    .order("row_offset", { ascending: true })
    .order("slot_index", { ascending: true });

  let preparedPlacements = [];
  if (moveAllSiblingTranches && isRealSynced && Array.isArray(srcExpsBefore) && srcExpsBefore.length > 0) {
    const cleanTxLower = cleanTxId.toLowerCase();
    const matching = srcExpsBefore.filter(
      (e) => !e.is_placeholder && String(e.external_app_id || "").trim().toLowerCase() === cleanTxLower
    );
    if (matching.length > 0) {
      preparedPlacements = matching.map((s) => {
        const dtStr = s.received_date ? (toSheetDateFormat(s.received_date) || s.received_date) : "";
        const dObj = parseSheetDate(s.received_date || "");
        const targetMonthKey = dObj ? `${dObj.getFullYear()}-${String(dObj.getMonth() + 1).padStart(2, "0")}` : "";
        return {
          rowOffset: Number(s.row_offset || 0),
          slotNum: Number(s.slot_index || 0) + 1,
          vals: [
            sanitizeFormulaInput(String(s.description || "").trim()),
            Math.round((parseFloat(s.amount) || 0) * 100) / 100,
            sanitizeFormulaInput(String(s.vat_applicable || "").trim() || "No"),
            dtStr,
            s.days_to_pay || 30,
            sanitizeFormulaInput(canonicalizeExpenseStatus(s.status || "") || ""),
            sanitizeFormulaInput(String(s.external_app_id || "").trim()),
          ],
          targetMonthKey,
          slotNotes: s.cell_notes && typeof s.cell_notes === "object" ? s.cell_notes : null,
        };
      });
    }
  }
  if (preparedPlacements.length === 0) {
    const matchedSingleSrcExp =
      (srcExpsBefore || []).find((e) => Number(e.row_offset || 0) === srcOffset && Number(e.slot_index || 0) === srcSlotNum - 1) ||
      srcResolved.existingSlot ||
      null;
    const dObj = parseSheetDate(formattedSingleDate);
    const targetMonthKey = dObj ? `${dObj.getFullYear()}-${String(dObj.getMonth() + 1).padStart(2, "0")}` : "";
    preparedPlacements = [{
      rowOffset: srcOffset,
      slotNum: srcSlotNum,
      vals: singleVals,
      targetMonthKey,
      slotNotes: matchedSingleSrcExp?.cell_notes && typeof matchedSingleSrcExp.cell_notes === "object" ? matchedSingleSrcExp.cell_notes : null,
    }];
  }

  // Write target FIRST
  const tgtReconcRes = await reconcileAndPersistJobSlotsDirect_({
    sbCtx,
    supabase,
    tabName: effectiveTab,
    job: tgtResolved.job,
    normalizeKind: "expense",
    extraChildRows: createNewRow ? 1 : 0,
    tolerances: tolerRes,
    repackSlots: true,
    skipCommit: true,
    mutateProjectedGridFn: async ({ group, valuesGrid, formulasGrid, notesGrid, headerRow, writeCell, appendVirtualChildRow }) => {
      let firstTgtRow = null;
      let firstTgtSlot = null;
      let notesChanged = false;

      preparedPlacements.forEach((entry, idx) => {
        let vTgtRow = null;
        let vTgtSlot = null;

        if (idx === 0 && preparedPlacements.length === 1 && !createNewRow && tgtResolved.parsedSlot >= 1 && tgtResolved.parsedSlot <= 3) {
          const candidateRow = Math.max(2, Math.min(group.lastRowNum, 2 + Math.max(0, tgtOffset)));
          const bCol = tgtResolved.parsedSlot === 1 ? 75 : tgtResolved.parsedSlot === 2 ? 82 : 89;
          const curArr = valuesGrid[candidateRow - 1] || [];
          const curDesc = String(curArr[bCol] ?? "").trim();
          const curId = String(curArr[bCol + 6] ?? "").trim();
          const curSt = String(curArr[bCol + 5] ?? "").trim();
          const curReal = Boolean(curId && !isPlaceholderExpense(curId, curDesc, curSt));
          if (!curReal) {
            vTgtRow = candidateRow;
            vTgtSlot = tgtResolved.parsedSlot;
          }
        } else if (idx === 0 && createNewRow) {
          vTgtRow = group.lastRowNum;
          vTgtSlot = 1;
        }

        if (!vTgtRow || !vTgtSlot) {
          const slotMatch = findAvailableSlotInGroup_(group, "directCost", entry.targetMonthKey);
          vTgtRow = slotMatch ? slotMatch.rowNum : appendVirtualChildRow();
          vTgtSlot = slotMatch ? slotMatch.slotNum : 1;
        }

        writeExpenseSlot(writeCell, vTgtRow, vTgtSlot, entry.vals);
        if (entry.slotNotes && notesGrid) {
          const tBaseCol = vTgtSlot === 1 ? 75 : vTgtSlot === 2 ? 82 : 89;
          for (let k = 0; k < 7; k++) {
            if (entry.slotNotes[String(k)]) {
              notesGrid[`${vTgtRow - 1}:${tBaseCol + k}`] = entry.slotNotes[String(k)];
              notesChanged = true;
            }
          }
        }
        if (idx === 0) {
          firstTgtRow = vTgtRow;
          firstTgtSlot = vTgtSlot;
        }
      });

      const effectiveTargetBudget = applyBudgetUpdateIfSafe(valuesGrid, formulasGrid, headerRow, writeCell);
      return {
        vTgtRow: firstTgtRow || 2,
        vTgtSlot: firstTgtSlot || 1,
        effectiveTargetBudget,
        notesChanged,
        effectiveBudgetOrRevenue: { expense: effectiveTargetBudget },
      };
    },
  });

  if (!tgtReconcRes?.handled) return { handled: false };

  // Clear source SECOND
  const srcReconcRes = await reconcileAndPersistJobSlotsDirect_({
    sbCtx,
    supabase,
    tabName: effectiveTab,
    job: srcResolved.job,
    normalizeKind: "expense",
    tolerances: tolerRes,
    repackSlots: true,
    skipCommit: true,
    mutateProjectedGridFn: async ({ group, notesGrid, writeCell }) => {
      let notesChanged = false;
      for (const entry of preparedPlacements) {
        const vSrcRow = Math.max(2, Math.min(group.lastRowNum, 2 + Math.max(0, entry.rowOffset)));
        const sBaseCol = entry.slotNum === 1 ? 75 : entry.slotNum === 2 ? 82 : 89;
        writeExpenseSlot(writeCell, vSrcRow, entry.slotNum, ["", "", "", "", "", "", ""]);
        if (clearSlotNotesInVirtualGrid_(notesGrid, vSrcRow - 1, sBaseCol, 7)) {
          notesChanged = true;
        }
      }
      return { notesChanged };
    },
  });

  await commitDirectRelationalProjectionToEngine_(sbCtx, [effectiveTab], {
    ...(tgtReconcRes.notesDidChange || srcReconcRes?.notesDidChange ? { notesChangedTabs: [effectiveTab], allowClearAllNotesTabs: [effectiveTab] } : {}),
  });

  const { data: freshTgtJob } = await supabase
    .from("pulse_jobs")
    .select("sheet_row_num, job_name")
    .eq("id", tgtResolved.job.id)
    .eq("client_id", sbCtx.clientId)
    .maybeSingle();
  const realTgtParent = parseValidSheetRow_(freshTgtJob?.sheet_row_num ?? tgtReconcRes.job.sheet_row_num) ?? 2;
  const realSrcParent = parseValidSheetRow_(srcReconcRes?.job?.sheet_row_num ?? srcResolved.job.sheet_row_num) ?? 2;

  const tm = tgtReconcRes.mutRes || {};
  const { placeholderAdjustment: targetPlaceholderAdjustment, normalizedSlots: targetNormalizedSlots } =
    remapNormResForResponse_(tgtReconcRes.normRes, realTgtParent, 2);
  const { placeholderAdjustment: sourcePlaceholderAdjustment, normalizedSlots: sourceNormalizedSlots } =
    remapNormResForResponse_(srcReconcRes?.normRes, realSrcParent, 2);

  return {
    handled: true,
    success: true,
    targetRowNum: Number(tm.vTgtRow) + (realTgtParent - 2),
    targetSlotNum: tm.vTgtSlot,
    isNewRow: Boolean(createNewRow),
    movedTrancheCount: preparedPlacements.length,
    sourcePlaceholderAdjustment,
    targetPlaceholderAdjustment,
    sourceNormalizedSlots,
    targetNormalizedSlots,
    updatedTargetBudget: tm.effectiveTargetBudget,
    clientName: sbCtx.clientName,
    masterSheetId: sbCtx.masterSheetId,
    targetJobName: freshTgtJob?.job_name || tgtResolved.job.job_name || "",
    sourceJobName: srcResolved.job.job_name || "",
  };
}

export async function createJobFromInvoiceDirect({
  clientSheetId,
  clientName = "",
  masterSheetId = "",
  jobName = "",
  projectCode = "",
  revenue,
  directCosts,
  vatYesNo,
  projectType = "Project",
  startDate,
  endDate,
  daysToPay,
  rechargedExpenses,
  invoice,
}) {
  if (!invoice || String(projectType || "").trim().toLowerCase() === "retainer") {
    return { handled: false };
  }
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "jobs")) return { handled: false };
  if (masterSheetId && !sbCtx.masterSheetId) sbCtx.masterSheetId = masterSheetId;

  const supabase = getSupabaseAdmin();
  const [{ data: bp }, tols] = await Promise.all([
    getLiveClientTabGrid_(sbCtx, "Confirmed"),
    getToleranceValues(null, sbCtx.masterSheetId || clientSheetId, {
      clientName: sbCtx.clientName,
      clientId: sbCtx.clientId,
    }).catch(() => null),
  ]);
  let headerRow = Array.isArray(bp?.values_grid?.[0]) ? bp.values_grid[0] : [];
  if (
    headerRow.length === 0 &&
    (sbCtx.storageMode === "pure_relational" || sbCtx.phase9CalcMode === "pure_relational" || sbCtx.jobsMode === "relational")
  ) {
    const tkiStyle = await loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null);
    const jcFlag =
      String(tkiStyle?.job_costing_style || "").trim().toLowerCase() === "jobcosting" ||
      Boolean(sbCtx?.metadata?.jobCosting);
    headerRow = buildCanonicalJobTabHeaderRow("Confirmed", { isJobCosting: jcFlag });
  }
  if (headerRow.length === 0) return { handled: false };
  const isJobCosting = isJobCostingStyle({ headers: headerRow });

  let clientDefaultDays = 30;
  const b52Val = parseInt(tols?.defaultDaysToPay, 10);
  if (!Number.isNaN(b52Val) && b52Val >= 0 && b52Val <= 365) {
    clientDefaultDays = b52Val;
  }

  let finalDaysToPay = clientDefaultDays;
  const explicitDays = daysToPay !== undefined ? daysToPay : invoice.daysToPay;
  const looksLikeDate = (val) => {
    if (!val) return false;
    const s = String(val).trim();
    return /^[0-9]{4}[-/][0-9]{1,2}[-/][0-9]{1,2}/.test(s) ||
      /^[0-9]{1,2}[-/][A-Za-z]{3}[-/][0-9]{2,4}/.test(s) ||
      /^[0-9]{1,2}\/[0-9]{1,2}\/[0-9]{2,4}/.test(s) ||
      /[A-Za-z]{3,9}/.test(s);
  };
  if (explicitDays !== undefined && explicitDays !== null && explicitDays !== "" && !looksLikeDate(explicitDays)) {
    const parsedDays = parseInt(String(explicitDays).replace(/[^\d-]/g, ""), 10);
    if (!Number.isNaN(parsedDays) && parsedDays >= 0 && parsedDays <= 365) finalDaysToPay = parsedDays;
  } else if (invoice.sentDate && invoice.dueDate) {
    const sent = parseSheetDate(invoice.sentDate);
    const due = parseSheetDate(invoice.dueDate);
    if (sent && due) {
      const diff = Math.round((due.getTime() - sent.getTime()) / 86400000);
      if (!Number.isNaN(diff)) {
        finalDaysToPay = diff > 0 ? diff : (invoice.status?.toLowerCase() === "paid" ? 0 : clientDefaultDays);
      }
    }
  }
  finalDaysToPay = typeof finalDaysToPay === "number" && !Number.isNaN(finalDaysToPay)
    ? Math.min(365, Math.max(0, finalDaysToPay))
    : clientDefaultDays;

  const todayFormatted = toSheetDateFormat(new Date());
  const rawRechgd = rechargedExpenses ?? invoice.ofWhichRechgd;
  const parsedRechgd = Math.round((parseFloat(rawRechgd) || 0) * 100) / 100;
  const invRechgd = Math.round((parseFloat(invoice.ofWhichRechgd ?? 0) || 0) * 100) / 100;
  const parsedRev = (revenue !== undefined && revenue !== null && String(revenue).trim() !== "")
    ? (parseFloat(revenue) || 0)
    : Math.max(0, Math.round(((parseFloat(invoice.amount) || 0) - invRechgd) * 100) / 100);
  const parsedDir = parseFloat(directCosts) || 0;
  const resolvedStartStr = toSheetDateFormat(startDate || invoice.sentDate);
  const resolvedEndStr = toSheetDateFormat(endDate || invoice.dueDate);

  const allocatedRows = await allocateSheetRowsAtomic(sbCtx, "confirmed", 1, 2, 5000);
  const newRow = allocatedRows[0];
  const r0 = newRow - 1;

  const cleanCust = sanitizeFormulaInput(String(invoice.client || "").trim());
  const cleanJob = sanitizeFormulaInput(String(jobName || invoice.job || "").trim());
  const cleanCode = sanitizeFormulaInput(String(projectCode || "").trim());
  const cleanVat = sanitizeFormulaInput(vatYesNo || (invoice.vatAmount > 0 ? "Yes" : "No"));
  const cleanType = sanitizeFormulaInput(projectType || "Project");

  const rawScalars = {};
  const tmpF = {};
  const scalarEntries = [
    [0, cleanCust],
    [1, cleanJob],
    [2, cleanCode],
    [3, todayFormatted],
    [34, cleanVat],
    [35, cleanType],
  ];
  if (parsedRechgd > 0) scalarEntries.push([17, parsedRechgd]);
  if (isJobCosting) {
    scalarEntries.push([5, resolvedStartStr], [6, resolvedEndStr], [8, parsedRev]);
    if (parsedDir > 0) scalarEntries.push([10, parsedDir]);
    const jcFormulas = getJobCostingRowFormulasLetterMap("Confirmed", newRow, { hasExplicitContractorCosts: parsedDir > 0 });
    for (const [fCol, fStr] of Object.entries(jcFormulas)) {
      scalarEntries.push([colLetterToNum(fCol) - 1, fStr]);
    }
  } else {
    scalarEntries.push([32, parsedRev], [33, parsedDir], [37, resolvedStartStr], [38, resolvedEndStr]);
  }
  const prefixedF = {};
  for (const [colIdx, val] of scalarEntries) {
    applyNormalizedCellWrite_(rawScalars, tmpF, String(colIdx), "Confirmed", r0, colIdx, val);
  }
  for (const [fk, fv] of Object.entries(tmpF)) {
    if (!fk || fk.startsWith("fg:")) continue;
    prefixedF[fk.includes(":") ? fk : `0:${fk}`] = fv;
  }

  const jobSplit = splitEntityFormulasAndNotes({
    entityType: "job",
    record: { custom_formulas: prefixedF, cell_notes: {} },
    tabName: "Confirmed",
  });

  const { data: insertedJob, error: insJobErr } = await supabase
    .from("pulse_jobs")
    .insert({
      client_id: sbCtx.clientId,
      client_name: sbCtx.clientName,
      tab_type: "confirmed",
      retainer_series_id: null,
      retainer_period_ym: "",
      sort_order: newRow,
      sheet_row_num: newRow,
      sheet_child_row_count: 0,
      customer_name: cleanCust,
      job_name: cleanJob,
      project_code: cleanCode,
      lead_owner: "",
      date_confirmed: todayFormatted,
      lead_source: "",
      uneven_split: "",
      revenue: parsedRev,
      direct_costs: parsedDir,
      recharged_expenses: parsedRechgd,
      vat_applicable: cleanVat,
      job_type: cleanType,
      product_line: "",
      start_date: resolvedStartStr,
      end_date: resolvedEndStr,
      no_end_date: isNoEndDateSentinel(resolvedEndStr),
      likelihood_pct: null,
      copied_to_confirmed: "",
      is_job_costing: isJobCosting,
      jc_start_date: isJobCosting ? resolvedStartStr : "",
      jc_end_date: isJobCosting ? resolvedEndStr : "",
      jc_job_revenue: isJobCosting ? parsedRev : null,
      jc_contractor_costs: isJobCosting && parsedDir > 0 ? parsedDir : null,
      raw_scalars: rawScalars,
      custom_formulas: prefixedF,
      field_formulas: jobSplit.fieldFormulas,
      extra_fields: {},
      cell_notes: {},
      field_notes: jobSplit.fieldNotes,
    })
    .select("*")
    .single();
  if (insJobErr) throw new Error(`Failed inserting job from invoice: ${insJobErr.message}`);

  const invAmt = parseFloat(invoice.amount) || 0;
  const invRef = sanitizeFormulaInput(stripSheetTextEscape(invoice.invoiceNo || ""));
  const invSent = toSheetDateFormat(invoice.sentDate);
  const invStatus = sanitizeFormulaInput(canonicalizeInvoiceStatus(invoice.status) || "");
  const invCm = invRechgd > 0 ? sanitizeFormulaInput(String(invoice.costMonth || "").trim()) : "";
  const isPhInv = isPlaceholderInvoice(invRef, invStatus);

  const { invFkByRef } = await resolveSlotFkMapsDirect_(supabase, sbCtx.clientId, {
    invoiceRefs: !isPhInv && invRef ? [invRef] : [],
  });

  const rawCells = [];
  const tmpInvObj = {};
  const tmpInvF = {};
  [invAmt, invRef, invSent, finalDaysToPay, invStatus, invRechgd > 0 ? invRechgd : "", invCm].forEach((cv, rel) => {
    const n = applyNormalizedCellWrite_(tmpInvObj, tmpInvF, String(rel), "Confirmed", r0, 41 + rel, cv);
    rawCells.push(n.value);
  });
  const invSplit = splitEntityFormulasAndNotes({
    entityType: "job_invoice",
    record: { custom_formulas: tmpInvF, cell_notes: {} },
    tabName: "Confirmed",
  });

  const { error: invErr } = await supabase.from("pulse_job_invoices").insert({
    job_id: insertedJob.id,
    client_id: sbCtx.clientId,
    client_name: sbCtx.clientName,
    accounting_invoice_id: !isPhInv && invRef ? (invFkByRef.get(invRef.toLowerCase()) || null) : null,
    row_offset: 0,
    slot_index: 0,
    slot_order: 0,
    amount: invAmt,
    of_which_recharged: invRechgd,
    invoice_ref: invRef,
    send_date: invSent,
    days_to_pay: finalDaysToPay,
    status: invStatus,
    cost_month: invCm,
    description: "",
    is_placeholder: isPhInv,
    raw_cells: rawCells,
    custom_formulas: tmpInvF,
    field_formulas: invSplit.fieldFormulas,
    cell_notes: {},
    field_notes: invSplit.fieldNotes,
  });
  if (invErr) throw new Error(`Failed inserting initial invoice on new job: ${invErr.message}`);

  await syncJobBridgeLayoutAfterDirectWrite(supabase, sbCtx, { tabName: "Confirmed", jobId: insertedJob.id, repackSlots: true });
  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Confirmed"]);

  return {
    handled: true,
    success: true,
    newRowNum: newRow,
    jobUuid: insertedJob.id,
    backgroundProvisioning: false,
    clientName: sbCtx.clientName,
    masterSheetId: sbCtx.masterSheetId,
  };
}

export async function markPipelineAlreadyConfirmedDirect({
  clientSheetId,
  clientName = "",
  rowNum = null,
  originalRowNum = null,
  jobUuid = null,
  endClientName = "",
  jobName = "",
  updates = [],
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "jobs")) return { handled: false };

  const supabase = getSupabaseAdmin();
  const resolved = await resolveJobAndSlotDirect_({
    sbCtx,
    supabase,
    tabName: "Pipeline",
    jobUuid,
    rowNum,
    jobClient: endClientName,
    jobName,
    allowFallbackByNames: Boolean(endClientName || jobName),
  });
  const job = resolved.job;
  if (!job?.id || job.tab_type !== "pipeline") return { handled: false };

  // CRM Pipeline guard using virtual KeyInfo!Q8:Q9
  const parentProjectCode = String(job.project_code || "").trim();
  if (parentProjectCode) {
    const { data: kiGrid } = await getLiveClientTabGrid_(sbCtx, "KeyInfo").catch(() => ({ data: null }));
    const kiRows = kiGrid?.values_grid || [];
    const crmTool = String(kiRows[7]?.[16] ?? "None").trim() || "None";
    const crmDrives = String(kiRows[8]?.[16] ?? "NA").trim() || "NA";
    if (hasActiveCrmIntegration(crmTool) && isCrmDrivenTab("pipeline", crmDrives)) {
      throw Object.assign(
        new Error(`Cannot manually confirm a CRM pipeline deal. Please update the deal status directly in ${getCrmDisplayName(crmTool)}.`),
        { statusCode: 400 }
      );
    }
  }

  const parsedOrigRow = parseInt(originalRowNum ?? rowNum, 10);
  const realPRow = parseValidSheetRow_(job.sheet_row_num);
  const rowDelta = realPRow !== null && !Number.isNaN(parsedOrigRow) && parsedOrigRow >= 2 ? realPRow - parsedOrigRow : 0;

  const reconcRes = await reconcileAndPersistJobSlotsDirect_({
    sbCtx,
    supabase,
    tabName: "Pipeline",
    job,
    normalizeKind: null,
    repackSlots: false,
    mutateProjectedGridFn: async ({ headerRow, writeCell }) => {
      const isJC = isJobCostingStyle({ headers: headerRow });
      let likelihoodColIdx = 39; // AN
      let copiedColIdx = 107; // DD
      const lIdx = headerRow.findIndex((h) => {
        const s = String(h || "").trim().toLowerCase();
        return s === "% likel." || s === "% likelihood" || s === "% likely" || s === "likelihood";
      });
      if (lIdx !== -1) likelihoodColIdx = lIdx;
      const cIdx = headerRow.findIndex((h) => {
        const s = String(h || "").trim().toLowerCase();
        return s.includes("copied") || s.includes("conf?");
      });
      if (cIdx !== -1) copiedColIdx = cIdx;

      writeCell(1, likelihoodColIdx, "100%");
      writeCell(1, copiedColIdx, "Yes");

      if (Array.isArray(updates) && updates.length > 0) {
        const ALLOWED_UPDATE_COLS = new Set(["A", "B", "C", "D", "E", "F", "G", "H", "I", "K", "Q", "R", "T", "V", "AB", "AE", "AG", "AH", "AI", "AJ", "AK", "AL", "AM", "AN", "DD"]);
        const PIPE_TEXT_COLS = new Set(["A", "B", "C", "E", "H", "AB", "AE", "AI", "AJ", "AK"]);
        for (const u of updates) {
          const match = String(u?.cellRef || "").trim().toUpperCase().match(/^([A-Z]{1,2})(\d{1,4})$/);
          const shiftedMatchRow = match ? parseInt(match[2], 10) + rowDelta : NaN;
          const isTargetParentUpdate = realPRow !== null ? shiftedMatchRow === realPRow : (Number.isNaN(parsedOrigRow) || parseInt(match?.[2] || "", 10) === parsedOrigRow);
          if (match && ALLOWED_UPDATE_COLS.has(match[1]) && isTargetParentUpdate && u.value !== undefined) {
            let targetCol = match[1];
            if (isJC) {
              if (targetCol === "AL") targetCol = "F";
              else if (targetCol === "AM") targetCol = "G";
              else if (targetCol === "AG") targetCol = "I";
              else if (targetCol === "AH") targetCol = "K";
            }
            const colIdx = colLetterToNum(targetCol) - 1;
            const safeVal = typeof u.value === "number"
              ? (PIPE_TEXT_COLS.has(targetCol) ? formatTextForSheetUserEntered(u.value) : u.value)
              : (PIPE_TEXT_COLS.has(targetCol) ? formatTextForSheetUserEntered(String(u.value)) : sanitizeFormulaInput(String(u.value)));
            writeCell(1, colIdx, safeVal);
          }
        }
      }
      return {};
    },
  });

  if (!reconcRes?.handled) return { handled: false };

  return {
    handled: true,
    success: true,
    rowNum: parseValidSheetRow_(reconcRes.job.sheet_row_num),
    jobUuid: reconcRes.job.id,
    clientName: sbCtx.clientName,
    masterSheetId: sbCtx.masterSheetId,
  };
}

// ============================================================================
// PHASE 8C: ACCOUNTING CATALOG DIRECT WRITERS (INVENTORY + BATCH/MOVE)
// ============================================================================

async function loadAccountingInvoicesDirect_(sbCtx, supabase) {
  const PAGE_SIZE = 1000;
  const invRows = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await supabase
      .from("accounting_invoices")
      .select("external_id, invoice_number, contact_name, reference, description, invoice_type, issue_date, due_date, fully_paid_date, status, sub_total, tax_total, total, currency_code, currency_rate, recharged_amount, line_items")
      .eq("client_id", sbCtx.clientId)
      .eq("record_kind", "invoice")
      .order("sort_order", { ascending: true })
      .order("id", { ascending: true })
      .range(from, from + PAGE_SIZE - 1);
    if (error) throw new Error(`Failed loading accounting invoices: ${error.message}`);
    if (Array.isArray(data) && data.length > 0) invRows.push(...data);
    if (!Array.isArray(data) || data.length < PAGE_SIZE) break;
  }

  const { data: cfg } = await supabase
    .from("pulse_master_sync_configs")
    .select("inv_app_list_meta, master_key_info_grid")
    .eq("client_id", sbCtx.clientId)
    .maybeSingle();

  const headerRows = cfg?.inv_app_list_meta?.headerRows || [];
  const invFormatRule = String(headerRows?.[0]?.[5] ?? "").trim();
  const ca1Val = String(headerRows?.[0]?.[78] ?? "").trim().toLowerCase(); // CA is col 78 (0-indexed)
  const excludeDeleted = ca1Val !== "no";
  const kiGrid = cfg?.master_key_info_grid || [];
  const accountingTool = String(kiGrid?.[3]?.[16] ?? "None").trim() || "None";

  const invFromAppRows = [
    ["InvoiceNumber", "ContactName", "Reference", "Description", "Total", "SubTotal", "TotalTax", "Type", "DateString", "DueDateString", "FullyPaidOnDate", "Status", "CurrencyCode", "CurrencyRate", "RechargedAmount", "LineItems"],
    ...invRows.map((r) => [
      r.invoice_number, r.contact_name, r.reference, r.description,
      r.total, r.sub_total, r.tax_total, r.invoice_type,
      r.issue_date, r.due_date, r.fully_paid_date, r.status,
      r.currency_code, r.currency_rate, r.recharged_amount,
      typeof r.line_items === "string" ? r.line_items : JSON.stringify(r.line_items || []),
    ]),
  ];
  const metaIndex = buildInvFromAppMetaMap(invFromAppRows, invFormatRule);
  const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

  const items = [];
  const byKey = new Map();
  for (const r of invRows) {
    const rawInvNo = String(r.invoice_number || "").replace(/^'/, "").trim();
    if (!rawInvNo) continue;
    const upperStatus = String(r.status || "").trim().toUpperCase();
    if (excludeDeleted && (upperStatus === "VOIDED" || upperStatus === "DELETED")) continue;

    // Apply InvAppList!F1 format transform to match Confirmed slot references cleanly
    const formattedInvNo = (() => {
      const rule = invFormatRule.toLowerCase();
      if (rule === "strippre") return rawInvNo.replace(/^[^-]+-/, "");
      if (rule === "right3" || rule === "right4" || rule === "right5") {
        const n = parseInt(rule.replace("right", ""), 10);
        if (n > 0 && rawInvNo.length >= n) return rawInvNo.slice(-n);
      }
      return rawInvNo;
    })();

    const rateRaw = parseFloat(r.currency_rate);
    const rate = Number.isFinite(rateRaw) && rateRaw > 0 ? rateRaw : 1;
    const grossAmt = round2((parseFloat(r.total) || 0) / rate);
    const exclAmt = round2((parseFloat(r.sub_total) || 0) / rate);
    const vatAmt = round2((parseFloat(r.tax_total) || 0) / rate);
    const amount = exclAmt !== 0 ? exclAmt : grossAmt;

    const sentDateObj = parseSheetDate(r.issue_date);
    const dueDateObj = parseSheetDate(r.due_date);
    const sentDate = toSheetDateFormat(r.issue_date);
    const dueDate = toSheetDateFormat(r.due_date);
    const fullyPaidOn = toSheetDateFormat(r.fully_paid_date);

    let daysToPay = 30;
    if (sentDateObj && dueDateObj) {
      const diff = Math.round((dueDateObj.getTime() - sentDateObj.getTime()) / 86400000);
      if (Number.isFinite(diff) && diff >= 0 && diff <= 365) daysToPay = diff;
    }

    const status = canonicalizeInvoiceStatus(r.status) || "Sent";
    const meta = lookupInvFromAppMeta(metaIndex, formattedInvNo) || lookupInvFromAppMeta(metaIndex, rawInvNo);
    const key = formattedInvNo.toLowerCase();

    const item = {
      key,
      itemType: "invoice",
      invoiceNo: formattedInvNo,
      client: String(r.contact_name || "").trim(),
      job: String(r.reference || "").trim(),
      reference: String(r.reference || "").trim(),
      amount,
      grossAmount: grossAmt,
      vatAmount: vatAmt,
      sentDate,
      dueDate,
      fullyPaidOn,
      daysToPay,
      status,
      currency: String(r.currency_code || "GBP").trim() || "GBP",
      dateTs: sentDateObj ? sentDateObj.getTime() : 0,
      monthKey: sentDateObj ? `${sentDateObj.getFullYear()}-${String(sentDateObj.getMonth() + 1).padStart(2, "0")}` : "",
      detectedRechargedAmount: round2(meta?.rechargedAmountGbp ?? ((parseFloat(r.recharged_amount) || 0) / rate)),
      lineItems: Array.isArray(meta?.lineItems) ? meta.lineItems : (Array.isArray(r.line_items) ? r.line_items : []),
    };
    if (!byKey.has(key)) {
      byKey.set(key, item);
      items.push(item);
    }
    const rawKey = rawInvNo.toLowerCase();
    if (!byKey.has(rawKey)) byKey.set(rawKey, item);
  }

  return { accountingTool, items, byKey };
}

async function loadAccountingDirectCostsDirect_(sbCtx, supabase, buildExpenseDescFn) {
  const PAGE_SIZE = 1000;
  const dcRows = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await supabase
      .from("accounting_direct_costs")
      .select("external_id, cost_type, supplier_name, description, account_name, txn_date, due_date, paid_date, net_amount, vat_amount, gross_amount, status, reference, currency_code, currency_rate")
      .eq("client_id", sbCtx.clientId)
      .order("sort_order", { ascending: true })
      .order("id", { ascending: true })
      .range(from, from + PAGE_SIZE - 1);
    if (error) throw new Error(`Failed loading accounting direct costs: ${error.message}`);
    if (Array.isArray(data) && data.length > 0) dcRows.push(...data);
    if (!Array.isArray(data) || data.length < PAGE_SIZE) break;
  }

  const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
  const items = [];
  const byKey = new Map();
  for (const r of dcRows) {
    const appId = String(r.external_id || "").replace(/^'/, "").trim();
    if (!appId) continue;
    const upperStatus = String(r.status || "").trim().toUpperCase();
    if (upperStatus === "VOIDED" || upperStatus === "DELETED") continue;

    const rateRaw = parseFloat(r.currency_rate);
    const rate = Number.isFinite(rateRaw) && rateRaw > 0 ? rateRaw : 1;
    const amount = round2((parseFloat(r.net_amount) || 0) / rate);
    const vatAmount = round2((parseFloat(r.vat_amount) || 0) / rate);
    const grossAmount = round2(((parseFloat(r.gross_amount) || 0) / rate) || amount + vatAmount);
    const dateObj = parseSheetDate(r.txn_date);
    const rawLower = String(r.status || "").trim().toLowerCase();
    const status = canonicalizeExpenseStatus(r.status || "") || (rawLower === "draft" ? "Draft" : "Received");

    const contactName = String(r.supplier_name || "").trim();
    const description = String(r.description || "").trim();
    const accountName = String(r.account_name || "").trim();
    const displayDescription = buildExpenseDescFn({ contactName, description, accountName });
    const key = appId.toLowerCase();

    const item = {
      key,
      itemType: "directCost",
      appId,
      description,
      displayDescription,
      reference: String(r.reference || "").trim(),
      accountName,
      contactName,
      amount,
      vatAmount,
      grossAmount,
      vatYesNo: Math.abs(vatAmount) > 0.005 ? "Yes" : "No",
      date: toSheetDateFormat(r.txn_date),
      datePaid: toSheetDateFormat(r.paid_date),
      daysToPay: 30,
      status,
      currency: String(r.currency_code || "GBP").trim() || "GBP",
      dateTs: dateObj ? dateObj.getTime() : 0,
      monthKey: dateObj ? `${dateObj.getFullYear()}-${String(dateObj.getMonth() + 1).padStart(2, "0")}` : "",
      expenseCategoryType: r.cost_type || "contractor",
    };
    if (!byKey.has(key)) {
      byKey.set(key, item);
      items.push(item);
    }
  }

  return { items, byKey };
}

async function scanOutgoingsContractorsMapDirect_(sbCtx, supabase, parseOutgNoteFn) {
  const outgoingsByAppId = new Map();
  const { data: ogRows, error } = await supabase
    .from("pulse_outgoing_items")
    .select("*")
    .eq("client_id", sbCtx.clientId)
    .gte("sheet_row_num", 13)
    .lte("sheet_row_num", 110)
    .order("sheet_row_num", { ascending: true });
  if (error) throw new Error(`Failed scanning Outgoings rows: ${error.message}`);

  const { Outgoings: ogLookup } = await loadClientYmLookups_(sbCtx, supabase);

  for (const og of ogRows || []) {
    const contractorName = String(og.name || "").trim() || "Contractor";
    const fieldNotes = og.field_notes && typeof og.field_notes === "object" ? og.field_notes : {};
    const cellNotes = og.cell_notes && typeof og.cell_notes === "object" ? og.cell_notes : {};
    for (const colIdx of OUTGOINGS_MONTHLY_COL_SET) {
      const ym = ogLookup.colToYm.get(colIdx) || "";
      const noteStr = (ym && (fieldNotes[`ym:${ym}`] || fieldNotes[ym])) || cellNotes[String(colIdx)] || "";
      if (!noteStr || !noteStr.includes("{App ID:")) continue;
      const parsed = parseOutgNoteFn(noteStr);
      const colLetter = colIdxToLetter_(colIdx);
      for (const blk of parsed.blocks || []) {
        const idKey = String(blk.appId || "").trim().toLowerCase();
        if (!idKey) continue;
        if (!outgoingsByAppId.has(idKey)) outgoingsByAppId.set(idKey, []);
        outgoingsByAppId.get(idKey).push({
          ogRow: og,
          sheetRow: Number(og.sheet_row_num),
          colIdx,
          colLetter,
          ym,
          contractorName,
          block: blk,
          parsedNote: parsed,
        });
      }
    }
  }

  return { outgoingsByAppId, ogLookup };
}

function matchCatalogTargetJobDirect_(jobsList, targetJob) {
  if (!Array.isArray(jobsList) || !targetJob) return null;
  if (targetJob.jobUuid) {
    const byId = jobsList.find((j) => j.id === targetJob.jobUuid);
    if (byId) return byId;
  }
  const norm = (s) => String(s ?? "").trim().toLowerCase();
  const cleanCode = (s) => {
    const k = norm(s);
    return ["", "-", "n/a", "none", "—"].includes(k) ? "" : k;
  };
  const targetCode = cleanCode(targetJob.projectCode);
  const targetClient = norm(targetJob.client);
  const targetName = norm(targetJob.jobName);
  const reqRowNum = parseInt(targetJob.rowNum || targetJob.rowNumber, 10);
  const matchesRow = (j) => {
    const pRow = parseValidSheetRow_(j?.sheet_row_num);
    if (pRow === null || Number.isNaN(reqRowNum) || reqRowNum < 2) return false;
    return reqRowNum >= pRow && reqRowNum <= pRow + Math.max(0, Number(j.sheet_child_row_count) || 0);
  };

  if (targetCode) {
    const byCode = jobsList.find((j) => cleanCode(j.project_code) === targetCode);
    if (byCode) return byCode;
  }
  if (targetClient && targetName) {
    const matches = jobsList.filter(
      (j) => norm(j.customer_name) === targetClient && norm(j.job_name) === targetName
    );
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) {
      if (!Number.isNaN(reqRowNum) && reqRowNum >= 2) {
        return matches.find(matchesRow) || matches[0];
      }
      return matches[0];
    }
  }
  if (!Number.isNaN(reqRowNum) && reqRowNum >= 2) {
    return jobsList.find(matchesRow) || null;
  }
  return null;
}

async function buildGlobalSlotPlacementsDirect_(sbCtx, supabase, itemType) {
  const tableName = itemType === "invoice" ? "pulse_job_invoices" : "pulse_job_expenses";
  const slotMap = new Map();
  const PAGE_SIZE = 1000;
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await supabase
      .from(tableName)
      .select("*, pulse_jobs!inner(id, tab_type, sheet_row_num, sheet_child_row_count, customer_name, job_name, project_code, job_type)")
      .eq("client_id", sbCtx.clientId)
      .eq("pulse_jobs.tab_type", "confirmed")
      .range(from, from + PAGE_SIZE - 1);
    if (error) throw new Error(`Failed loading job placements (${tableName}): ${error.message}`);
    for (const row of data || []) {
      const pj = row.pulse_jobs;
      if (!pj?.id || row.is_placeholder) continue;
      const rawKey = itemType === "invoice"
        ? (isPlaceholderInvoice(row.invoice_ref, row.status) ? "" : String(row.invoice_ref || "").trim().toLowerCase())
        : (isPlaceholderExpense(row.external_app_id, row.description, row.status) ? "" : String(row.external_app_id || "").trim().toLowerCase());
      if (!rawKey) continue;
      if (!slotMap.has(rawKey)) slotMap.set(rawKey, []);
      const rawRowOff = row.row_offset !== null && row.row_offset !== undefined && row.row_offset !== "" ? Number(row.row_offset) : 0;
      const rawSlotIdx = row.slot_index !== null && row.slot_index !== undefined && row.slot_index !== "" ? Number(row.slot_index) : 0;
      const effectiveOff = rawSlotIdx >= 3 ? rawRowOff + Math.floor(rawSlotIdx / 3) : rawRowOff;
      const effectiveSlotNum = (rawSlotIdx >= 0 ? rawSlotIdx % 3 : 0) + 1;
      slotMap.get(rawKey).push({
        job: pj,
        slotRow: row,
        rowOffset: Number.isInteger(effectiveOff) && effectiveOff >= 0 ? effectiveOff : 0,
        slotNum: effectiveSlotNum,
      });
    }
    if (!Array.isArray(data) || data.length < PAGE_SIZE) break;
  }
  return slotMap;
}

export async function batchAssignOrUnassignJobItemsDirect({
  clientSheetId,
  masterSheetId = "",
  clientName = "",
  itemType = "invoice",
  targetJob,
  assignItems = [],
  unassignKeys = [],
  updateJobRevenue = false,
  newJobRevenue,
  updateJobBudget = false,
  newJobBudget,
  isSysAdmin = false,
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "jobs")) return { handled: false };
  if (masterSheetId && !sbCtx.masterSheetId) sbCtx.masterSheetId = masterSheetId;

  const supabase = getSupabaseAdmin();
  const targetJobUuid = targetJob?.jobUuid && UUID_REGEX.test(String(targetJob.jobUuid)) ? String(targetJob.jobUuid) : "";
  const [confJobs, slotMap, tolerances] = await Promise.all([
    targetJobUuid
      ? supabase
        .from("pulse_jobs")
        .select("*")
        .eq("client_id", sbCtx.clientId)
        .eq("tab_type", "confirmed")
        .eq("id", targetJobUuid)
        .maybeSingle()
        .then((r) => {
          if (r.error) throw new Error(`Failed loading Confirmed job: ${r.error.message}`);
          return r.data ? [r.data] : [];
        })
      : (async () => {
        const rows = [];
        for (let from = 0; ; from += 1000) {
          const { data, error } = await supabase
            .from("pulse_jobs")
            .select("*")
            .eq("client_id", sbCtx.clientId)
            .eq("tab_type", "confirmed")
            .order("id", { ascending: true })
            .range(from, from + 999);
          if (error) throw new Error(`Failed loading Confirmed jobs: ${error.message}`);
          if (Array.isArray(data) && data.length > 0) rows.push(...data);
          if (!Array.isArray(data) || data.length < 1000) break;
        }
        return rows;
      })(),
    buildGlobalSlotPlacementsDirect_(sbCtx, supabase, itemType),
    getToleranceValues(null, sbCtx.masterSheetId || "", {
      clientName: sbCtx.clientName,
      clientId: sbCtx.clientId,
    }).catch(() => null),
  ]);

  const matchedJob = matchCatalogTargetJobDirect_(confJobs || [], targetJob);
  if (!matchedJob) {
    throw Object.assign(new Error("Job could not be found in confirmed jobs. Please save the job first."), { statusCode: 400 });
  }

  const { parseOutgNotesTabToContractorEntries: _unused } = {};
  const [catalogMod, workspacesMod] = await Promise.all([
    import("./accountingCatalogService.js"),
    import("./workspaces.js"),
  ]);
  const {
    buildUpdatedJobArraysFromRows_,
    findAvailableSlotInGroup_,
    buildInvoiceWriteValues_,
    buildExpenseWriteValues_,
    buildExpenseDescription_,
    applySlotWriteToGroup_,
    maybeRestoreRetainerSlot_,
    buildRevenueOrBudgetWrites_,
  } = catalogMod;
  const { parseOutgoingsNoteParts_ } = workspacesMod;

  const [catalog, outgoingsScan] = await Promise.all([
    itemType === "invoice"
      ? loadAccountingInvoicesDirect_(sbCtx, supabase)
      : loadAccountingDirectCostsDirect_(sbCtx, supabase, buildExpenseDescription_),
    itemType === "directCost" && assignItems.length > 0
      ? scanOutgoingsContractorsMapDirect_(sbCtx, supabase, parseOutgoingsNoteParts_)
      : Promise.resolve({ outgoingsByAppId: new Map() }),
  ]);

  let unassignedCount = 0;
  let assignedCount = 0;
  const resolvedAlertKeys = [];
  const unassignedInvoiceNos = [];
  const unassignedExpenseIds = [];


  const reconcRes = await reconcileAndPersistJobSlotsDirect_({
    sbCtx,
    supabase,
    tabName: "Confirmed",
    job: matchedJob,
    normalizeKind: itemType === "invoice" ? "invoice" : "expense",
    tolerances,
    repackSlots: true,
    mutateProjectedGridFn: async ({ group, valuesGrid, formulasGrid, notesGrid, headerRow, writeCell, appendVirtualChildRow }) => {
      // Track placement map relative to virtual Row 2
      const targetPlacementsByKey = new Map();
      for (const [k, list] of slotMap.entries()) {
        const local = list.filter((p) => p.job.id === matchedJob.id).map((p) => ({
          rowNum: 2 + p.rowOffset,
          slotNum: p.slotNum,
        }));
        if (local.length > 0) targetPlacementsByKey.set(k, local);
      }
      const initialTargetKeys = new Set(targetPlacementsByKey.keys());
      let notesChanged = false;

      // Step A: Unassign selected keys
      const auxWrites = [];
      for (const rawKey of unassignKeys) {
        const key = String(rawKey || "").trim().toLowerCase();
        if (!key) continue;
        const placements = targetPlacementsByKey.get(key) || [];
        for (const p of placements) {
          const snapshot = valuesGrid[p.rowNum - 1] ? [...valuesGrid[p.rowNum - 1]] : null;
          if (itemType === "invoice" && snapshot) {
            const refCol = p.slotNum === 1 ? 42 : p.slotNum === 2 ? 49 : 56;
            const removedRef = String(snapshot[refCol] || "").trim();
            if (removedRef && !isPlaceholderInvoice(removedRef)) unassignedInvoiceNos.push(removedRef);
          } else if (itemType !== "invoice" && snapshot) {
            const expIdCol = p.slotNum === 1 ? 81 : p.slotNum === 2 ? 88 : 95;
            const expDescCol = expIdCol - 6;
            const expStatusCol = expIdCol - 1;
            const removedAppId = String(snapshot[expIdCol] || "").trim();
            if (
              removedAppId &&
              !isPlaceholderExpense(removedAppId, String(snapshot[expDescCol] || ""), String(snapshot[expStatusCol] || ""))
            ) {
              unassignedExpenseIds.push(removedAppId);
            }
          }
          const blankVals = ["", "", "", "", "", "", ""];
          const w = applySlotWriteToGroup_(group, itemType, p.rowNum, p.slotNum, blankVals);
          const baseCol = itemType === "invoice"
            ? (p.slotNum === 1 ? 41 : p.slotNum === 2 ? 48 : 55)
            : (p.slotNum === 1 ? 75 : p.slotNum === 2 ? 82 : 89);
          if (clearSlotNotesInVirtualGrid_(notesGrid, p.rowNum - 1, baseCol, 7)) {
            notesChanged = true;
          }
          if (itemType === "invoice") {
            maybeRestoreRetainerSlot_(group, p.rowNum, p.slotNum, w, auxWrites, snapshot, tolerances);
          }
          if (w) applyA1BatchToVirtualGrid_(valuesGrid, formulasGrid, [w], "Confirmed");
          unassignedCount++;
        }
        targetPlacementsByKey.delete(key);
      }
      if (auxWrites.length > 0) {
        applyA1BatchToVirtualGrid_(valuesGrid, formulasGrid, auxWrites, "Confirmed");
      }

      // Step B: Assign selected accounting items into available slots
      for (const reqItem of assignItems) {
        const rawKey = typeof reqItem === "string" ? reqItem : (reqItem?.key || reqItem?.invoiceNo || reqItem?.appId);
        const key = String(rawKey || "").trim().toLowerCase();
        if (!key) continue;

        const authItem = catalog.byKey.get(key);
        if (!authItem) {
          throw Object.assign(new Error(`Item "${rawKey}" was not found in the accounting feed.`), { statusCode: 404 });
        }
        if (initialTargetKeys.has(key) || targetPlacementsByKey.has(key)) continue;

        const otherPlacements = (slotMap.get(key) || []).filter((p) => p.job.id !== matchedJob.id);
        const inOutgoings = itemType === "directCost" && (outgoingsScan.outgoingsByAppId.get(key) || []).length > 0;
        if (otherPlacements.length > 0 || inOutgoings) {
          throw Object.assign(
            new Error(`"${itemType === "invoice" ? `#${authItem.invoiceNo}` : authItem.displayDescription}" is already assigned elsewhere. Use Reassign to move it.`),
            { statusCode: 409 }
          );
        }

        const targetMonthKey = (typeof reqItem === "object" && reqItem?.monthKey) || authItem.monthKey || "";
        const existingSlot = findAvailableSlotInGroup_(group, itemType, targetMonthKey);
        const targetVRow = existingSlot ? existingSlot.rowNum : appendVirtualChildRow();
        const targetVSlot = existingSlot ? existingSlot.slotNum : 1;

        const values = itemType === "invoice"
          ? buildInvoiceWriteValues_({
            ...authItem,
            ...(typeof reqItem === "object" && reqItem?.ofWhichRechgd !== undefined
              ? { ofWhichRechgd: reqItem.ofWhichRechgd, costMonth: reqItem.costMonth || "" }
              : {}),
          })
          : buildExpenseWriteValues_(authItem);

        const w = applySlotWriteToGroup_(group, itemType, targetVRow, targetVSlot, values);
        if (w) applyA1BatchToVirtualGrid_(valuesGrid, formulasGrid, [w], "Confirmed");

        assignedCount++;
        resolvedAlertKeys.push(itemType === "invoice" ? authItem.invoiceNo : authItem.appId);
      }

      // Step C: Optional job revenue / direct cost budget increase
      const formulaRowForStepC = isVariableRetainerRow(valuesGrid[1]) ? (formulasGrid[1] || null) : null;
      const { writes: budgetWrites, updatedRevenue, updatedDirectCosts } = buildRevenueOrBudgetWrites_(
        group,
        itemType,
        { updateJobRevenue, newJobRevenue, updateJobBudget, newJobBudget, formulaRow: formulaRowForStepC }
      );
      if (budgetWrites.length > 0) {
        applyA1BatchToVirtualGrid_(valuesGrid, formulasGrid, budgetWrites, "Confirmed");
      }

      return {
        updatedRevenue,
        updatedDirectCosts,
        notesChanged,
        effectiveBudgetOrRevenue: {
          [itemType === "invoice" ? "invoice" : "expense"]: itemType === "invoice" ? updatedRevenue : updatedDirectCosts,
        },
        // Capture post-norm grid right after normalize runs via updatedArrays built below
        valuesGridRef: valuesGrid,
        groupRef: group,
      };
    },
  });

  if (!reconcRes?.handled) return { handled: false };

  const realParent = parseValidSheetRow_(reconcRes.job.sheet_row_num) ?? 2;
  const virtualRowsGrid = reconcRes.mutRes?.valuesGridRef || [];
  const childSpan = Math.max(0, Number(reconcRes.job.sheet_child_row_count) || 0);
  const realChildNums = Array.from({ length: childSpan }, (_, i) => realParent + 1 + i);
  const allRealRows = [realParent, ...realChildNums];
  const allRowsMapped = [];
  for (let i = 0; i < allRealRows.length; i++) {
    allRowsMapped[allRealRows[i] - 1] = virtualRowsGrid[1 + i] || [];
  }
  const updatedArrays = buildUpdatedJobArraysFromRows_(
    allRowsMapped,
    allRealRows,
    isFixedScheduleRetainer(virtualRowsGrid[1] || []),
    isSysAdmin
  );

  return {
    handled: true,
    success: true,
    assignedCount,
    unassignedCount,
    resolvedAlertKeys,
    unassignedInvoiceNos,
    unassignedExpenseIds,
    allRowsMapped,
    matchedJobName: reconcRes.job.job_name || "",
    matchedJobClient: reconcRes.job.customer_name || "",
    updatedInvoices: updatedArrays.invoices,
    updatedDirectExpenses: updatedArrays.directExpenses,
    ...(isSysAdmin ? { childRowNumbers: realChildNums } : {}),
    ...(reconcRes.mutRes?.updatedRevenue !== undefined ? { updatedRevenue: reconcRes.mutRes.updatedRevenue } : {}),
    ...(reconcRes.mutRes?.updatedDirectCosts !== undefined ? { updatedDirectCosts: reconcRes.mutRes.updatedDirectCosts } : {}),
    clientName: sbCtx.clientName,
    masterSheetId: sbCtx.masterSheetId,
  };
}

export async function moveAccountingItemToJobDirect({
  clientSheetId,
  masterSheetId = "",
  clientName = "",
  itemType = "invoice",
  itemKey = "",
  sourceType = "auto",
  targetJob,
  updateJobRevenue = false,
  newJobRevenue,
  updateJobBudget = false,
  newJobBudget,
  isSysAdmin = false,
}) {
  const cleanKey = String(itemKey || "").trim().toLowerCase();
  if (!cleanKey) return { handled: false };

  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "jobs")) return { handled: false };
  if (masterSheetId && !sbCtx.masterSheetId) sbCtx.masterSheetId = masterSheetId;

  const supabase = getSupabaseAdmin();
  const [catalogMod, workspacesMod] = await Promise.all([
    import("./accountingCatalogService.js"),
    import("./workspaces.js"),
  ]);
  const {
    buildUpdatedJobArraysFromRows_,
    findAvailableSlotInGroup_,
    buildInvoiceWriteValues_,
    buildExpenseWriteValues_,
    buildExpenseDescription_,
    applySlotWriteToGroup_,
    maybeRestoreRetainerSlot_,
    buildRevenueOrBudgetWrites_,
  } = catalogMod;
  const { parseOutgoingsNoteParts_, buildUpdatedCosNote_ } = workspacesMod;

  const targetMoveJobUuid = targetJob?.jobUuid && UUID_REGEX.test(String(targetJob.jobUuid)) ? String(targetJob.jobUuid) : "";
  const [confJobs, slotMap, tolerances] = await Promise.all([
    targetMoveJobUuid
      ? supabase
        .from("pulse_jobs")
        .select("*")
        .eq("client_id", sbCtx.clientId)
        .eq("tab_type", "confirmed")
        .eq("id", targetMoveJobUuid)
        .maybeSingle()
        .then((r) => {
          if (r.error) throw new Error(`Failed loading Confirmed job: ${r.error.message}`);
          return r.data ? [r.data] : [];
        })
      : (async () => {
        const rows = [];
        for (let from = 0; ; from += 1000) {
          const { data, error } = await supabase
            .from("pulse_jobs")
            .select("*")
            .eq("client_id", sbCtx.clientId)
            .eq("tab_type", "confirmed")
            .order("id", { ascending: true })
            .range(from, from + 999);
          if (error) throw new Error(`Failed loading Confirmed jobs: ${error.message}`);
          if (Array.isArray(data) && data.length > 0) rows.push(...data);
          if (!Array.isArray(data) || data.length < 1000) break;
        }
        return rows;
      })(),
    buildGlobalSlotPlacementsDirect_(sbCtx, supabase, itemType),
    getToleranceValues(null, sbCtx.masterSheetId || "", {
      clientName: sbCtx.clientName,
      clientId: sbCtx.clientId,
    }).catch(() => null),
  ]);

  const matchedTargetJob = matchCatalogTargetJobDirect_(confJobs || [], targetJob);
  if (!matchedTargetJob) {
    throw Object.assign(new Error("Destination job could not be found in confirmed jobs."), { statusCode: 400 });
  }

  const jobPlacements = slotMap.get(cleanKey) || [];
  const otherJobPlacements = jobPlacements.filter((p) => p.job.id !== matchedTargetJob.id);

  let outgoingsMatches = [];
  let ogLookup = null;
  if (itemType === "directCost" && (sourceType === "outgoings" || otherJobPlacements.length === 0)) {
    const ogScan = await scanOutgoingsContractorsMapDirect_(sbCtx, supabase, parseOutgoingsNoteParts_);
    outgoingsMatches = ogScan.outgoingsByAppId.get(cleanKey) || [];
    ogLookup = ogScan.ogLookup;
  }

  // Case 1: Move from another Confirmed job
  if (otherJobPlacements.length > 0 && sourceType !== "outgoings") {
    const partialSourceJobRow = otherJobPlacements[0].job;
    const { data: primarySourceJobRow, error: srcJobLoadErr } = await supabase
      .from("pulse_jobs")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("id", partialSourceJobRow.id)
      .single();
    if (srcJobLoadErr || !primarySourceJobRow) {
      throw new Error(`Failed loading source job ${partialSourceJobRow.id}: ${srcJobLoadErr?.message || "not found"}`);
    }
    const sourcePlacements = otherJobPlacements.filter((p) => p.job.id === primarySourceJobRow.id);

    const preparedPlacements = sourcePlacements.map((p) => {
      const s = p.slotRow;
      const trancheVals = itemType === "invoice"
        ? [
          s.amount ?? "",
          stripSheetTextEscape(s.invoice_ref || ""),
          s.send_date ? (toSheetDateFormat(s.send_date) || s.send_date) : "",
          s.days_to_pay || 30,
          sanitizeFormulaInput(canonicalizeInvoiceStatus(s.status || "")),
          s.of_which_recharged || "",
          sanitizeFormulaInput(String(s.cost_month || "").trim()),
        ]
        : [
          sanitizeFormulaInput(String(s.description || "").trim()),
          Math.round((parseFloat(s.amount) || 0) * 100) / 100,
          String(s.vat_applicable || "").trim() || "No",
          s.received_date ? (toSheetDateFormat(s.received_date) || s.received_date) : "",
          s.days_to_pay || 30,
          sanitizeFormulaInput(canonicalizeExpenseStatus(s.status || "")),
          sanitizeFormulaInput(String(s.external_app_id || "").trim()),
        ];
      const dtStr = itemType === "invoice" ? s.send_date : s.received_date;
      const d = parseSheetDate(dtStr);
      const targetMonthKey = d ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}` : "";
      return { rowOffset: p.rowOffset, slotNum: p.slotNum, trancheVals, targetMonthKey };
    });

    const tgtReconcRes = await reconcileAndPersistJobSlotsDirect_({
      sbCtx,
      supabase,
      tabName: "Confirmed",
      job: matchedTargetJob,
      normalizeKind: itemType === "invoice" ? "invoice" : "expense",
      tolerances,
      repackSlots: true,
      skipCommit: true,
      mutateProjectedGridFn: async ({ group, valuesGrid, formulasGrid, appendVirtualChildRow }) => {
        for (const entry of preparedPlacements) {
          const slotMatch = findAvailableSlotInGroup_(group, itemType, entry.targetMonthKey);
          const vRow = slotMatch ? slotMatch.rowNum : appendVirtualChildRow();
          const vSlot = slotMatch ? slotMatch.slotNum : 1;
          const w = applySlotWriteToGroup_(group, itemType, vRow, vSlot, entry.trancheVals);
          if (w) applyA1BatchToVirtualGrid_(valuesGrid, formulasGrid, [w], "Confirmed");
        }
        const { writes: budgetWrites, updatedRevenue, updatedDirectCosts } = buildRevenueOrBudgetWrites_(
          group,
          itemType,
          { updateJobRevenue, newJobRevenue, updateJobBudget, newJobBudget }
        );
        if (budgetWrites.length > 0) {
          applyA1BatchToVirtualGrid_(valuesGrid, formulasGrid, budgetWrites, "Confirmed");
        }
        return {
          updatedRevenue,
          updatedDirectCosts,
          effectiveBudgetOrRevenue: {
            [itemType === "invoice" ? "invoice" : "expense"]: itemType === "invoice" ? updatedRevenue : updatedDirectCosts,
          },
          valuesGridRef: valuesGrid,
        };
      },
    });

    if (!tgtReconcRes?.handled) return { handled: false };

    const srcReconcRes = await reconcileAndPersistJobSlotsDirect_({
      sbCtx,
      supabase,
      tabName: "Confirmed",
      job: primarySourceJobRow,
      normalizeKind: itemType === "invoice" ? "invoice" : "expense",
      tolerances,
      repackSlots: true,
      skipCommit: true,
      mutateProjectedGridFn: async ({ group, valuesGrid, formulasGrid, notesGrid }) => {
        const auxWrites = [];
        let notesChanged = false;
        for (const entry of preparedPlacements) {
          const vSrcRow = Math.max(2, Math.min(group.lastRowNum, 2 + entry.rowOffset));
          const snapshot = valuesGrid[vSrcRow - 1] ? [...valuesGrid[vSrcRow - 1]] : null;
          const w = applySlotWriteToGroup_(group, itemType, vSrcRow, entry.slotNum, ["", "", "", "", "", "", ""]);
          const baseCol = itemType === "invoice"
            ? (entry.slotNum === 1 ? 41 : entry.slotNum === 2 ? 48 : 55)
            : (entry.slotNum === 1 ? 75 : entry.slotNum === 2 ? 82 : 89);
          if (clearSlotNotesInVirtualGrid_(notesGrid, vSrcRow - 1, baseCol, 7)) {
            notesChanged = true;
          }
          if (itemType === "invoice") {
            maybeRestoreRetainerSlot_(group, vSrcRow, entry.slotNum, w, auxWrites, snapshot, tolerances);
          }
          if (w) applyA1BatchToVirtualGrid_(valuesGrid, formulasGrid, [w], "Confirmed");
        }
        if (auxWrites.length > 0) applyA1BatchToVirtualGrid_(valuesGrid, formulasGrid, auxWrites, "Confirmed");
        return { notesChanged };
      },
    });

    await commitDirectRelationalProjectionToEngine_(sbCtx, ["Confirmed"], {
      ...(tgtReconcRes.notesDidChange || srcReconcRes?.notesDidChange ? { notesChangedTabs: ["Confirmed"] } : {}),
    });

    const realParent = parseValidSheetRow_(tgtReconcRes.job.sheet_row_num) ?? 2;
    const virtualRowsGrid = tgtReconcRes.mutRes?.valuesGridRef || [];
    const tgtSpan = Math.max(0, Number(tgtReconcRes.job.sheet_child_row_count) || 0);
    const realChildNums = Array.from({ length: tgtSpan }, (_, i) => realParent + 1 + i);
    const allRealRows = [realParent, ...realChildNums];
    const allRowsMapped = [];
    for (let i = 0; i < allRealRows.length; i++) {
      allRowsMapped[allRealRows[i] - 1] = virtualRowsGrid[1 + i] || [];
    }
    const updatedArrays = buildUpdatedJobArraysFromRows_(
      allRowsMapped,
      allRealRows,
      isFixedScheduleRetainer(virtualRowsGrid[1] || []),
      isSysAdmin
    );

    return {
      handled: true,
      success: true,
      movedFrom: "job",
      movedTrancheCount: preparedPlacements.length,
      sourceJobName: primarySourceJobRow.job_name || "",
      targetJobName: tgtReconcRes.job.job_name || "",
      updatedInvoices: updatedArrays.invoices,
      updatedDirectExpenses: updatedArrays.directExpenses,
      ...(tgtReconcRes.mutRes?.updatedRevenue !== undefined ? { updatedRevenue: tgtReconcRes.mutRes.updatedRevenue } : {}),
      ...(tgtReconcRes.mutRes?.updatedDirectCosts !== undefined ? { updatedDirectCosts: tgtReconcRes.mutRes.updatedDirectCosts } : {}),
      clientName: sbCtx.clientName,
      masterSheetId: sbCtx.masterSheetId,
    };
  }

  // Case 2: Move direct cost from Contractors (Outgoings rows 13..110) onto target Confirmed job
  if (itemType === "directCost" && outgoingsMatches.length > 0) {
    const catalog = await loadAccountingDirectCostsDirect_(sbCtx, supabase, buildExpenseDescription_);
    const authItem = catalog.byKey.get(cleanKey);
    const firstMatch = outgoingsMatches[0];
    const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
    const expPayload = authItem || {
      appId: firstMatch.block.appId,
      description: firstMatch.block.description,
      contactName: firstMatch.contractorName,
      amount: round2(outgoingsMatches.reduce((s, m) => s + (parseFloat(m.block.amount) || 0), 0)),
      vatAmount: 0,
      vatYesNo: "No",
      date: firstMatch.block.recDate,
      daysToPay: 30,
      status: firstMatch.block.status || "Received",
    };

    const targetMonthKey = (() => {
      const d = parseSheetDate(expPayload.date || "");
      return d ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}` : "";
    })();

    // Step 1: Write destination Confirmed slot FIRST so Outgoings is never wiped if target write fails
    const tgtReconcRes = await reconcileAndPersistJobSlotsDirect_({
      sbCtx,
      supabase,
      tabName: "Confirmed",
      job: matchedTargetJob,
      normalizeKind: "expense",
      tolerances,
      repackSlots: true,
      skipCommit: true,
      mutateProjectedGridFn: async ({ group, valuesGrid, formulasGrid, headerRow, appendVirtualChildRow }) => {
        const slotMatch = findAvailableSlotInGroup_(group, "directCost", targetMonthKey);
        const vRow = slotMatch ? slotMatch.rowNum : appendVirtualChildRow();
        const vSlot = slotMatch ? slotMatch.slotNum : 1;
        const slotVals = buildExpenseWriteValues_(expPayload);
        const w = applySlotWriteToGroup_(group, "directCost", vRow, vSlot, slotVals);
        if (w) applyA1BatchToVirtualGrid_(valuesGrid, formulasGrid, [w], "Confirmed");

        const { writes: budgetWrites, updatedDirectCosts } = buildRevenueOrBudgetWrites_(
          group,
          "directCost",
          { updateJobBudget, newJobBudget }
        );
        if (budgetWrites.length > 0) {
          const isJC = isJobCostingStyle({ headers: headerRow });
          const realParent = parseValidSheetRow_(matchedTargetJob.sheet_row_num) ?? 2;
          const fixedWrites = isJC
            ? budgetWrites.map((bw) => ({
              ...bw,
              values: (bw.values || []).map((rv) =>
                rv.map((cv) => (typeof cv === "string" && cv.includes("I2") ? cv.replace(/\bI2\b/g, `I${realParent}`) : cv))
              ),
            }))
            : budgetWrites;
          applyA1BatchToVirtualGrid_(valuesGrid, formulasGrid, fixedWrites, "Confirmed");
        }
        return {
          updatedDirectCosts,
          effectiveBudgetOrRevenue: { expense: updatedDirectCosts },
          valuesGridRef: valuesGrid,
        };
      },
    });

    if (!tgtReconcRes?.handled) return { handled: false };

    // Step 2: Remove matching {App ID} blocks from Outgoings rows 13..110 + sync contractor_entries + Row 111 notes
    const cellMap = new Map();
    for (const m of outgoingsMatches) {
      const ck = `${m.sheetRow}:${m.colIdx}`;
      if (!cellMap.has(ck)) cellMap.set(ck, m);
    }

    const [ymLookups, { data: ogBp }] = await Promise.all([
      loadClientYmLookups_(sbCtx, supabase),
      getLiveClientTabGrid_(sbCtx, "Outgoings"),
    ]);
    const ogHeaderRow = Array.isArray(ogBp?.values_grid?.[0]) ? ogBp.values_grid[0] : [];

    const rowUpdatesByRow = new Map();
    const updatedCellsForEntries = [];
    const touchedCols = new Set();

    const cleanField = (v) => String(v ?? "").replace(/[{}\r\n]/g, " ").trim();
    for (const cm of cellMap.values()) {
      const ogId = cm.ogRow.id;
      if (!rowUpdatesByRow.has(ogId)) {
        rowUpdatesByRow.set(ogId, {
          og: cm.ogRow,
          monthlyAmounts: resolveSemanticMonthlyColMap_(cm.ogRow, "monthly_ym_amounts", "monthly_amounts", ymLookups.Outgoings.ymToCol),
          cellNotes: { ...(cm.ogRow.cell_notes || {}) },
          customFormulas: { ...(cm.ogRow.custom_formulas || {}) },
        });
      }
      const rec = rowUpdatesByRow.get(ogId);
      const remainingBlocks = (cm.parsedNote.blocks || []).filter((b) => String(b.appId || "").trim().toLowerCase() !== cleanKey);
      const blockStr = remainingBlocks
        .map((b) => {
          const safeId = cleanField(b.appId);
          const safeAmt = Number.isFinite(Number(b.amount)) ? Number(b.amount) : cleanField(b.amount);
          const safeStatus = cleanField(b.status);
          const safeRec = cleanField(b.recDate);
          const safePay = cleanField(b.payDate);
          const safeDesc = cleanField(b.description);
          return `{App ID: ${safeId}}{Amt: ${safeAmt}}{Status:${safeStatus ? " " + safeStatus : ""}}{Rec date:${safeRec ? " " + safeRec : ""}}{Pay date:${safePay ? " " + safePay : ""}}{Description:${safeDesc ? " " + safeDesc : ""}}`;
        })
        .join("\n");
      const noteStr = cm.parsedNote.topNote
        ? cm.parsedNote.topNote + (blockStr ? "\n" + blockStr : "")
        : blockStr;
      const cellTotal = round2(
        remainingBlocks
          .filter((b) => !String(b.appId || "").startsWith("UNRECON-GAP"))
          .reduce((sum, b) => sum + (parseFloat(b.amount) || 0), 0)
      );

      const cKey = String(cm.colIdx);
      if (cellTotal) rec.monthlyAmounts[cKey] = cellTotal;
      else delete rec.monthlyAmounts[cKey];
      if (noteStr) rec.cellNotes[cKey] = noteStr;
      else delete rec.cellNotes[cKey];
      delete rec.customFormulas[cKey];
      delete rec.customFormulas[`fg:${cKey}`];

      touchedCols.add(cm.colIdx);
      updatedCellsForEntries.push({
        outgoingItemId: cm.ogRow.id,
        rowNum: cm.sheetRow,
        colIdx: cm.colIdx,
        noteStr,
        customFormula: "",
      });
    }

    for (const rec of rowUpdatesByRow.values()) {
      const fakeOg = {
        ...rec.og,
        monthly_amounts: rec.monthlyAmounts,
        cell_notes: rec.cellNotes,
        custom_formulas: rec.customFormulas,
      };
      const sp = splitEntityFormulasAndNotes({
        entityType: "outgoing_item",
        record: fakeOg,
        tabName: "Outgoings",
        colToYm: ymLookups.Outgoings.colToYm,
      });
      const { error: ogUpdErr } = await supabase
        .from("pulse_outgoing_items")
        .update({
          monthly_amounts: rec.monthlyAmounts,
          monthly_ym_amounts: mergePreservedOutOfWindowYmMap_(rec.og.monthly_ym_amounts, convertColMapToYmMap(rec.monthlyAmounts, ymLookups.Outgoings.colToYm), ymLookups.Outgoings.ymToCol),
          custom_formulas: rec.customFormulas,
          field_formulas: sp.fieldFormulas,
          cell_notes: rec.cellNotes,
          field_notes: sp.fieldNotes,
        })
        .eq("id", rec.og.id)
        .eq("client_id", sbCtx.clientId);
      if (ogUpdErr) throw new Error(`Failed removing moved contractor cost from Outgoings row ${rec.og.sheet_row_num}: ${ogUpdErr.message}`);
    }

    await syncOutgoingsContractorEntriesForCells_(supabase, sbCtx, ymLookups, updatedCellsForEntries, ogHeaderRow);
    await recomputeMakingUpCosNotesForCols_(supabase, sbCtx, ymLookups, [...touchedCols]);

    await commitDirectRelationalProjectionToEngine_(sbCtx, ["Confirmed", "Outgoings", "OutgNotes"], {
      notesChangedTabs: ["Outgoings"],
      allowClearAllNotesTabs: ["Outgoings"],
    });

    const realParent = parseValidSheetRow_(tgtReconcRes.job.sheet_row_num) ?? 2;
    const virtualRowsGrid = tgtReconcRes.mutRes?.valuesGridRef || [];
    const tgtSpan = Math.max(0, Number(tgtReconcRes.job.sheet_child_row_count) || 0);
    const realChildNums = Array.from({ length: tgtSpan }, (_, i) => realParent + 1 + i);
    const allRealRows = [realParent, ...realChildNums];
    const allRowsMapped = [];
    for (let i = 0; i < allRealRows.length; i++) {
      allRowsMapped[allRealRows[i] - 1] = virtualRowsGrid[1 + i] || [];
    }
    const updatedArrays = buildUpdatedJobArraysFromRows_(
      allRowsMapped,
      allRealRows,
      isFixedScheduleRetainer(virtualRowsGrid[1] || []),
      isSysAdmin
    );

    return {
      handled: true,
      success: true,
      movedFrom: "outgoings",
      movedTrancheCount: outgoingsMatches.length,
      contractorName: firstMatch.contractorName,
      targetJobName: tgtReconcRes.job.job_name || "",
      expPayload,
      updatedDirectExpenses: updatedArrays.directExpenses,
      ...(tgtReconcRes.mutRes?.updatedDirectCosts !== undefined ? { updatedDirectCosts: tgtReconcRes.mutRes.updatedDirectCosts } : {}),
      clientName: sbCtx.clientName,
      masterSheetId: sbCtx.masterSheetId,
    };
  }

  throw Object.assign(new Error("Item was not found on another job or in Contractors. Please refresh and try again."), { statusCode: 404 });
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
  allowSingleVariableRetainerRow = true,
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "jobs")) return { handled: false };

  const effectiveTab = String(targetTab || "").trim().toLowerCase() === "pipeline" ? "Pipeline" : "Confirmed";
  const tabType = effectiveTab === "Pipeline" ? "pipeline" : "confirmed";
  const parsedRow = parseInt(rowNum, 10);
  const supabase = getSupabaseAdmin();

  const norm = (v) => String(v ?? "").trim().toLowerCase();
  const cleanCodeRaw = norm(expectedProjectCode);
  const cleanExpectedCode = ["-", "n/a", "none"].includes(cleanCodeRaw) ? "" : cleanCodeRaw;
  const matchesExpectedIdentity_ = (candidate) => {
    if (!candidate?.id) return false;
    if (expectedJobName && candidate.job_name && norm(expectedJobName) !== norm(candidate.job_name)) return false;
    if (expectedEndClientName && candidate.customer_name && norm(expectedEndClientName) !== norm(candidate.customer_name)) return false;
    if (cleanExpectedCode && candidate.project_code && cleanExpectedCode !== norm(candidate.project_code)) return false;
    return true;
  };

  let job = null;
  let rowMismatchCandidate = null;
  const hasExplicitUuid = Boolean(jobUuid && UUID_REGEX.test(String(jobUuid)));
  if (hasExplicitUuid) {
    const { data, error } = await supabase
      .from("pulse_jobs")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("tab_type", tabType)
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
    if (data?.id && !matchesExpectedIdentity_(data)) {
      rowMismatchCandidate = data;
      job = null;
    } else {
      job = data;
    }
  }

  // Child-row guard & identity fallback by project code / client + job name when rowNum shifted or was omitted
  if (!job?.id && !hasExplicitUuid && (!Number.isNaN(parsedRow) || cleanExpectedCode || expectedJobName || expectedEndClientName)) {
    const tabJobs = [];
    for (let from = 0; ; from += 1000) {
      const { data, error: tabErr } = await supabase
        .from("pulse_jobs")
        .select("*")
        .eq("client_id", sbCtx.clientId)
        .eq("tab_type", tabType)
        .order("id", { ascending: true })
        .range(from, from + 999);
      if (tabErr) throw new Error(`Failed searching ${effectiveTab} jobs: ${tabErr.message}`);
      if (Array.isArray(data) && data.length > 0) tabJobs.push(...data);
      if (!Array.isArray(data) || data.length < 1000) break;
    }
    if (!Number.isNaN(parsedRow) && parsedRow >= 2) {
      const parentOfChild = (tabJobs || []).find((j) => {
        const sr = Number(j.sheet_row_num);
        const cc = Number(j.sheet_child_row_count) || 0;
        return Number.isInteger(sr) && sr >= 2 && cc > 0 && parsedRow > sr && parsedRow <= sr + cc;
      });
      if (parentOfChild) {
        return { handled: false };
      }
    }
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

  if (!job?.id && rowMismatchCandidate?.id) {
    throw Object.assign(new Error("Job data has changed since it was opened. Please refresh and try again."), { statusCode: 409 });
  }
  if (!job?.id) return { handled: false };
  const varTagRaw = job.uneven_split || job.raw_scalars?.["30"] || job.job_name;
  if (!allowSingleVariableRetainerRow && parseVariableRetainerTag(varTagRaw)) {
    return { handled: false };
  }

  const jobEffectiveTab = job.tab_type === "pipeline" ? "Pipeline" : "Confirmed";
  if (!matchesExpectedIdentity_(job)) {
    throw Object.assign(new Error("Job data has changed since it was opened. Please refresh and try again."), { statusCode: 409 });
  }

  if (checkCrmGuard) {
    if (job.extra_fields?._externalLinks?.crmDealId) {
      return {
        handled: true,
        blockedByCrmGuard: true,
        statusCode: 409,
        success: false,
        error: "Cannot delete a job synced from your CRM. Update or remove the deal in your CRM instead.",
      };
    }
    const { data: linkedDeal } = await supabase
      .from("crm_deals_raw")
      .select("id")
      .eq("client_id", sbCtx.clientId)
      .eq("matched_job_id", job.id)
      .limit(1)
      .maybeSingle();
    if (linkedDeal?.id) {
      return {
        handled: true,
        blockedByCrmGuard: true,
        statusCode: 409,
        success: false,
        error: "Cannot delete a job linked to a CRM deal. Update or remove the deal in your CRM instead.",
      };
    }
  }

  const [{ data: invRows }, { data: expRows }] = await Promise.all([
    supabase
      .from("pulse_job_invoices")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("job_id", job.id),
    supabase
      .from("pulse_job_expenses")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("job_id", job.id),
  ]);

  const childCount = Math.max(0, Number(job.sheet_child_row_count) || 0);
  const validJobRow = parseValidSheetRow_(job.sheet_row_num);
  const rowsToClear = validJobRow !== null ? Array.from({ length: childCount + 1 }, (_, i) => validJobRow + i) : [];

  if (allowFixedRetainerWithGuard) {
    for (const inv of invRows || []) {
      const ref = String(inv.invoice_ref || "").trim();
      const st = String(inv.status || "").trim();
      const stLower = st.toLowerCase();
      if ((ref && !isPlaceholderInvoice(ref, st)) || stLower.includes("sent") || stLower.includes("paid")) {
        const errRow = validJobRow !== null ? validJobRow + Number(inv.row_offset || 0) : null;
        throw Object.assign(
          new Error(`Cannot delete retainer: Found real invoice "${ref || st}"${errRow !== null ? ` on row ${errRow}` : ""}`),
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
        rowNum: validJobRow !== null ? validJobRow + Number(inv.row_offset || 0) : null,
      });
    }
  }

  await bumpCrossInstanceTabRevision_(sbCtx.clientName, "client", jobEffectiveTab).catch(() => { });

  const childDelResults = await Promise.all([
    supabase
      .from("pulse_sheet_bridge_layout_map")
      .delete()
      .eq("client_id", sbCtx.clientId)
      .eq("tab_name", jobEffectiveTab)
      .eq("entity_id", job.id),
    supabase
      .from("pulse_sheet_bridge_layout_map")
      .delete()
      .eq("client_id", sbCtx.clientId)
      .eq("tab_name", jobEffectiveTab)
      .eq("parent_entity_id", job.id),
    supabase
      .from("pulse_retainer_periods")
      .delete()
      .eq("client_id", sbCtx.clientId)
      .eq("job_id", job.id),
    supabase
      .from("pulse_job_invoices")
      .delete()
      .eq("client_id", sbCtx.clientId)
      .eq("job_id", job.id),
    supabase
      .from("pulse_job_expenses")
      .delete()
      .eq("client_id", sbCtx.clientId)
      .eq("job_id", job.id),
    supabase
      .from("pulse_notes")
      .delete()
      .eq("client_id", sbCtx.clientId)
      .eq("job_id", job.id),
  ]);
  for (const delRes of childDelResults) {
    if (delRes?.error) {
      throw new Error(`Failed deleting job child records: ${delRes.error.message}`);
    }
  }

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
  const unassignedExpenses = [];
  for (const exp of expRows || []) {
    const extId = String(exp.external_app_id || "").trim();
    const desc = String(exp.description || "").trim();
    const st = String(exp.status || "").trim();
    if (extId && !isPlaceholderExpense(extId, desc, st)) {
      unassignedExpenses.push({
        appId: extId,
        description: desc,
        amount: parseNumericOrDefault_(exp.amount, 0),
        status: st,
        slotNum: Number(exp.slot_index || 0) + 1,
        rowNum: validJobRow !== null ? validJobRow + Number(exp.row_offset || 0) : null,
      });
    }
  }

  return {
    handled: true,
    success: true,
    deletedRowNumber: validJobRow,
    clearedRowsCount: rowsToClear.length > 0 ? rowsToClear.length : 1 + childCount,
    rowsToClear,
    jobUuid: job.id,
    tabName: jobEffectiveTab,
    endClient: job.customer_name || "",
    jobName: job.job_name || "",
    unassignedInvoices,
    unassignedExpenses,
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

  const confirmedJobs = [];
  for (let from = 0; ; from += 1000) {
    const { data, error: jobsErr } = await supabase
      .from("pulse_jobs")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("tab_type", "confirmed")
      .order("id", { ascending: true })
      .range(from, from + 999);
    if (jobsErr) throw new Error(`Failed loading Confirmed jobs: ${jobsErr.message}`);
    if (Array.isArray(data) && data.length > 0) confirmedJobs.push(...data);
    if (!Array.isArray(data) || data.length < 1000) break;
  }

  const confirmedSeries = [];
  for (let from = 0; ; from += 1000) {
    const { data, error: serErr } = await supabase
      .from("pulse_retainer_series")
      .select("id, series_type, series_name")
      .eq("client_id", sbCtx.clientId)
      .order("id", { ascending: true })
      .range(from, from + 999);
    if (serErr) break;
    if (Array.isArray(data) && data.length > 0) confirmedSeries.push(...data);
    if (!Array.isArray(data) || data.length < 1000) break;
  }
  const seriesTypeById = new Map(confirmedSeries.map((s) => [s.id, String(s.series_type || "").trim().toLowerCase()]));
  const variableSeriesIds = new Set(
    confirmedSeries.filter((s) => String(s.series_type || "").trim().toLowerCase() === "variable").map((s) => s.id)
  );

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
  if (anchorJob) {
    const anchorSeriesType = anchorJob.retainer_series_id ? seriesTypeById.get(anchorJob.retainer_series_id) : "";
    if (!anchorTag && anchorSeriesType !== "variable") {
      return { handled: false };
    }
  }
  if (retainerSeriesId && seriesTypeById.has(retainerSeriesId) && seriesTypeById.get(retainerSeriesId) !== "variable" && !anchorTag) {
    return { handled: false };
  }

  const targetSeriesId = retainerSeriesId || anchorJob?.retainer_series_id || null;
  const targetSeriesLower = norm(anchorTag?.seriesName || seriesName || "");
  const targetClientLower = norm(anchorJob?.customer_name || endClientName);

  if (!targetSeriesId && !targetSeriesLower) {
    return { handled: true, notFound: true, invalidSeries: true };
  }

  const seriesJobs = (confirmedJobs || []).filter((j) => {
    const jTag = parseVariableRetainerTag(j.uneven_split || j.raw_scalars?.["30"] || j.job_name);
    const isVarJob = Boolean(jTag) || (j.retainer_series_id && variableSeriesIds.has(j.retainer_series_id));
    if (!isVarJob) return false;
    if (targetSeriesId && j.retainer_series_id === targetSeriesId) return true;
    if (!jTag || !targetSeriesLower) return false;
    const sameClient = Boolean(targetClientLower) && norm(j.customer_name) === targetClientLower;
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
      const validJRow = parseValidSheetRow_(j?.sheet_row_num);
      const rNum = validJRow !== null ? validJRow + Number(inv.row_offset || 0) : null;
      throw Object.assign(
        new Error("Cannot delete this variable retainer because it has actual invoices or expenses assigned to it."),
        { statusCode: 400, detailError: `Cannot delete variable retainer: Found real invoice "${ref || st}"${rNum !== null ? ` on row ${rNum}` : ""}` }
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
      const validJRow = parseValidSheetRow_(j?.sheet_row_num);
      const rNum = validJRow !== null ? validJRow + Number(exp.row_offset || 0) : null;
      throw Object.assign(
        new Error("Cannot delete this variable retainer because it has actual invoices or expenses assigned to it."),
        { statusCode: 400, detailError: `Cannot delete variable retainer: Found real expense "${desc || id}"${rNum !== null ? ` on row ${rNum}` : ""}` }
      );
    }
  }

  const rowsToClear = [];
  let totalLogicalRows = 0;
  for (const j of seriesJobs) {
    const baseRow = parseValidSheetRow_(j.sheet_row_num);
    const ch = Math.max(0, Number(j.sheet_child_row_count) || 0);
    totalLogicalRows += 1 + ch;
    if (baseRow !== null) {
      for (let off = 0; off <= ch; off++) rowsToClear.push(baseRow + off);
    }
  }

  await bumpCrossInstanceTabRevision_(sbCtx.clientName, "client", "Confirmed").catch(() => { });

  const childDelResults = await Promise.all([
    supabase
      .from("pulse_sheet_bridge_layout_map")
      .delete()
      .eq("client_id", sbCtx.clientId)
      .eq("tab_name", "Confirmed")
      .in("entity_id", seriesJobIds),
    supabase
      .from("pulse_sheet_bridge_layout_map")
      .delete()
      .eq("client_id", sbCtx.clientId)
      .eq("tab_name", "Confirmed")
      .in("parent_entity_id", seriesJobIds),
    supabase
      .from("pulse_retainer_periods")
      .delete()
      .eq("client_id", sbCtx.clientId)
      .in("job_id", seriesJobIds),
    supabase
      .from("pulse_job_invoices")
      .delete()
      .eq("client_id", sbCtx.clientId)
      .in("job_id", seriesJobIds),
    supabase
      .from("pulse_job_expenses")
      .delete()
      .eq("client_id", sbCtx.clientId)
      .in("job_id", seriesJobIds),
    supabase
      .from("pulse_notes")
      .delete()
      .eq("client_id", sbCtx.clientId)
      .in("job_id", seriesJobIds),
  ]);
  for (const delRes of childDelResults) {
    if (delRes?.error) {
      throw new Error(`Failed deleting variable retainer child records: ${delRes.error.message}`);
    }
  }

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
    clearedRowsCount: rowsToClear.length > 0 ? rowsToClear.length : totalLogicalRows,
    rowsToClear: rowsToClear.sort((a, b) => a - b),
    seriesJobIds,
    endClient: seriesJobs[0]?.customer_name || endClientName || "",
    seriesName: anchorTag?.seriesName || seriesName || "",
    clientName: sbCtx.clientName,
    masterSheetId: sbCtx.masterSheetId,
  };
}

const formatTableDateCellText_ = (val) => {
  if (typeof val === "number" && Number.isFinite(val) && val > 25000 && val < 90000) {
    const dt = new Date(Date.UTC(1899, 11, 30) + Math.round(val) * 86400000);
    if (!Number.isNaN(dt.getTime())) {
      return toSheetDateFormat(new Date(dt.getUTCFullYear(), dt.getUTCMonth(), dt.getUTCDate())) || "";
    }
  }
  return String(val ?? "").trim();
};

const formatTablePctCellText_ = (val, fallback = "") => {
  if (val === undefined || val === null || String(val).trim() === "") return fallback;
  if (typeof val === "number" && Number.isFinite(val)) {
    return `${Math.round(val * 10000) / 100}%`;
  }
  const s = String(val).trim();
  return s || fallback;
};

const mergePreservedOutOfWindowYmMap_ = (existingYmMap, newInWindowYmMap, inWindowYmMapOrSet) => {
  const out = {};
  const hasInWindow = (ym) => {
    if (!inWindowYmMapOrSet) return true;
    if (inWindowYmMapOrSet instanceof Map || inWindowYmMapOrSet instanceof Set) return inWindowYmMapOrSet.has(ym);
    return Object.prototype.hasOwnProperty.call(inWindowYmMapOrSet, ym);
  };
  if (existingYmMap && typeof existingYmMap === "object") {
    for (const [ym, v] of Object.entries(existingYmMap)) {
      if (ym === "__proto__" || ym === "constructor" || ym === "prototype") continue;
      if (!hasInWindow(ym)) out[ym] = v;
    }
  }
  if (newInWindowYmMap && typeof newInWindowYmMap === "object") {
    for (const [ym, v] of Object.entries(newInWindowYmMap)) {
      if (ym === "__proto__" || ym === "constructor" || ym === "prototype") continue;
      out[ym] = v;
    }
  }
  return out;
};

const isEmptyObj_ = (obj) => !obj || typeof obj !== "object" || Object.keys(obj).length === 0;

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
            sort_order: Math.max(0, r - 4),
            employee_name: "",
            role_title: "",
            fte_salary: 0,
            fte: 1,
            start_date: "",
            end_date: "",
            delivery_pct: 0,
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
          else if (c === 2) emp.fte_salary = parseNullableNumeric_(sv) ?? 0;
          else if (c === 3) emp.fte = parseNullableNumeric_(sv) ?? 1;
          else if (c === 4) emp.start_date = formatTableDateCellText_(sv);
          else if (c === 5) emp.end_date = formatTableDateCellText_(sv);
          else if (c === 6) emp.delivery_pct = parseDeliveryFraction_(sv, 0);
          else if (c === 7) emp.student_loan_plan = String(sv ?? "").trim();
          else if (c === 8) emp.pension_pct = formatTablePctCellText_(sv, "");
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
    const toDeleteIds = [];
    for (const r of modifiedRows) {
      const emp = empByRow.get(r);
      if (!emp) continue;
      const isRowEmpty =
        isEmptyObj_(emp.raw_scalars) &&
        isEmptyObj_(emp.monthly_overrides) &&
        isEmptyObj_(emp.monthly_ym_overrides) &&
        isEmptyObj_(emp.monthly_forecasts) &&
        isEmptyObj_(emp.monthly_ym_forecasts) &&
        isEmptyObj_(emp.monthly_effective) &&
        isEmptyObj_(emp.monthly_ym_effective) &&
        isEmptyObj_(emp.custom_formulas) &&
        isEmptyObj_(emp.cell_notes);
      if (isRowEmpty) {
        if (emp.id) toDeleteIds.push(emp.id);
        continue;
      }
      if (emp.id) toUpsert.push(emp);
      else toInsert.push(emp);
    }
    if (toUpsert.length > 0) {
      const { error } = await supabase.from("pulse_employees").upsert(toUpsert, { onConflict: "id" });
      if (error) throw new Error(`Failed updating Salaries table rows: ${error.message}`);
    }
    if (toInsert.length > 0) {
      const { error } = await supabase.from("pulse_employees").insert(toInsert);
      if (error) throw new Error(`Failed inserting Salaries table rows: ${error.message}`);
    }
    if (toDeleteIds.length > 0) {
      const { error } = await supabase.from("pulse_employees").delete().eq("client_id", sbCtx.clientId).in("id", toDeleteIds);
      if (error) throw new Error(`Failed deleting cleared Salaries rows: ${error.message}`);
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
    const newRowsSet = new Set();
    const wroteDelColSet = new Set();

    const sectionForRow_ = (r) => {
      if (r >= 13 && r <= 110) return "contractor";
      if (r === 118 || r === 119) return "dividend";
      if (r >= 126 && r <= 224) return "expense";
      return null;
    };

    for (const w of outWrites) {
      for (let r = w.minRow; r <= w.maxRow; r++) {
        const rowSec = sectionForRow_(r);
        if (!rowSec) {
          throw Object.assign(new Error("This row is not within an editable section."), { statusCode: 403 });
        }
        let item = outByRow.get(r);
        if (!item) {
          item = {
            client_id: sbCtx.clientId,
            client_name: sbCtx.clientName,
            section: rowSec,
            sort_order: r,
            sheet_row_num: r,
            name: "",
            vat_applicable: "No",
            invoice_timing: "Curr",
            payment_timing: "Curr",
            delivery_pct: rowSec === "contractor" ? 1 : 0,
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
          newRowsSet.add(r);
        }
        const origYmAmounts = item.monthly_ym_amounts && typeof item.monthly_ym_amounts === "object" ? item.monthly_ym_amounts : {};
        const rawScalars = item.raw_scalars && typeof item.raw_scalars === "object" ? { ...item.raw_scalars } : {};
        const monthlyAmounts = resolveSemanticMonthlyColMap_(item, "monthly_ym_amounts", "monthly_amounts", ymLookups?.Outgoings?.ymToCol);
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
            else if (c === 4) {
              wroteDelColSet.add(r);
              item.delivery_pct = parseDeliveryFraction_(sv, rowSec === "contractor" ? 1 : 0);
            }
          } else if (OUTGOINGS_MONTHLY_COL_SET.has(c)) {
            applyNormalizedCellWrite_(monthlyAmounts, customFormulas, String(c), "Outgoings", r - 1, c, val);
          }
        }
        const inWindowYm = convertColMapToYmMap(monthlyAmounts, ymLookups?.Outgoings?.colToYm);
        const mergedYm = mergePreservedOutOfWindowYmMap_(origYmAmounts, inWindowYm, ymLookups?.Outgoings?.ymToCol);
        if (
          newRowsSet.has(r) &&
          !wroteDelColSet.has(r) &&
          (rowSec === "contractor" || rowSec === "expense") &&
          (!isEmptyObj_(monthlyAmounts) || !isEmptyObj_(mergedYm) || !isEmptyObj_(rawScalars))
        ) {
          rawScalars["4"] = rowSec === "contractor" ? 1 : 0;
        }
        item.raw_scalars = rawScalars;
        item.monthly_amounts = monthlyAmounts;
        item.monthly_ym_amounts = mergedYm;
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
    const toDeleteIds = [];
    for (const r of modifiedRows) {
      const item = outByRow.get(r);
      if (!item) continue;
      const isRowEmpty =
        !item.is_system_row &&
        isEmptyObj_(item.raw_scalars) &&
        isEmptyObj_(item.monthly_amounts) &&
        isEmptyObj_(item.monthly_ym_amounts) &&
        isEmptyObj_(item.custom_formulas) &&
        isEmptyObj_(item.cell_notes);
      if (isRowEmpty) {
        if (item.id) toDeleteIds.push(item.id);
        continue;
      }
      if (item.id) toUpsert.push(item);
      else toInsert.push(item);
    }
    if (toUpsert.length > 0) {
      const { error } = await supabase.from("pulse_outgoing_items").upsert(toUpsert, { onConflict: "id" });
      if (error) throw new Error(`Failed updating Outgoings table rows: ${error.message}`);
    }
    if (toInsert.length > 0) {
      const { error } = await supabase.from("pulse_outgoing_items").insert(toInsert);
      if (error) throw new Error(`Failed inserting Outgoings table rows: ${error.message}`);
    }
    if (toDeleteIds.length > 0) {
      const { error } = await supabase.from("pulse_outgoing_items").delete().eq("client_id", sbCtx.clientId).in("id", toDeleteIds);
      if (error) throw new Error(`Failed deleting cleared Outgoings rows: ${error.message}`);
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
    const nbYmToCol = ymLookups?.NBtoFind?.ymToCol;
    const revTargets = resolveSemanticMonthlyColMap_(nbRec, "ym_manual_revenue_targets", "manual_revenue_targets", nbYmToCol);
    const manualDirectCosts = resolveSemanticMonthlyColMap_(nbRec, "ym_manual_direct_costs", "manual_direct_costs", nbYmToCol);
    const totalIncomeTargets = resolveSemanticMonthlyColMap_(nbRec, "ym_total_income_targets", "total_income_targets", nbYmToCol);
    const useNbFlags = resolveSemanticMonthlyColMap_(nbRec, "ym_use_nb_flags", "use_nb_flags", nbYmToCol);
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
          if (r === 12 && c === 0) useBudget = String(norm.value ?? "").trim().toLowerCase() === "yes" ? "Yes" : "No";
          if (r === 21 && c === 0) dcPct = formatTablePctCellText_(norm.value, "0%");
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
      record: { custom_formulas: customFormulas, cell_notes: nbRec.cell_notes || {}, field_formulas: nbRec.field_formulas, field_notes: nbRec.field_notes },
      tabName: "NBtoFind",
      colToYm: ymLookups?.NBtoFind?.colToYm,
    });

    const nbColToYm = ymLookups?.NBtoFind?.colToYm;
    const { error: updNbErr } = await supabase
      .from("pulse_nb_to_find")
      .update({
        use_targets: useTargets,
        use_budget_for_targets: useBudget,
        direct_costs_pct: dcPct,
        manual_revenue_targets: revTargets,
        ym_manual_revenue_targets: mergePreservedOutOfWindowYmMap_(nbRec.ym_manual_revenue_targets, convertColMapToYmMap(revTargets, nbColToYm), nbYmToCol),
        manual_direct_costs: manualDirectCosts,
        ym_manual_direct_costs: mergePreservedOutOfWindowYmMap_(nbRec.ym_manual_direct_costs, convertColMapToYmMap(manualDirectCosts, nbColToYm), nbYmToCol),
        total_income_targets: totalIncomeTargets,
        ym_total_income_targets: mergePreservedOutOfWindowYmMap_(nbRec.ym_total_income_targets, convertColMapToYmMap(totalIncomeTargets, nbColToYm), nbYmToCol),
        use_nb_flags: useNbFlags,
        ym_use_nb_flags: mergePreservedOutOfWindowYmMap_(nbRec.ym_use_nb_flags, convertColMapToYmMap(useNbFlags, nbColToYm), nbYmToCol),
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
