import fs from "fs";
import path from "path";
import { getSupabaseAdmin, isSupabaseConfigured, fetchAllPagedRows } from "./supabaseClient.js";
import { extractSheetIdFromUrl } from "./sheetUtils.js";
import { unwrapSheetId } from "./sheetTokenService.js";
import { sanitizeFormulaInput } from "./userPermissions.js";
import { normalizeCellForStorage } from "./utils/sheetValueUtils.js";
import { toSheetDateFormat, parseAccountingFloat } from "../utils/helpers.js";
import { projectPhase8ModelToTabGrid } from "./relationalJobsService.js";
import { preloadClientRelationalInputsBundle, reconstructRelationalTabFromBundle } from "./relationalInputsService.js";
import { preloadClientRelationalJobsBundle, buildCanonicalJobTabHeaderRow } from "./relationalJobsService.js";
import { resolveSupabaseSheetContext } from "./masterEngineService.js";
import { projectRelationalTabForBridge } from "./sheetBridge/sheetBridgeProjector.js";

const MIGRATION_0024_PATH = path.join(
  process.cwd(),
  "supabase/migrations/0024_phase7b_direct_relational_writes.sql"
);

export const ALLOWED_JOBS_WRITE_MODES = new Set(["grid_virtual", "relational_direct"]);
export const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
export const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseValidSheetRow_(val) {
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

export const NBTF_MONTHLY_COL_SET = OUTGOINGS_MONTHLY_COL_SET;

export const INVOICE_SLOT_DEFS = {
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

export const EXPENSE_SLOT_DEFS = [
  { slotIndex: 0, startCol: 75, colCount: 7 }, // BX:CD
  { slotIndex: 1, startCol: 82, colCount: 7 }, // CE:CK
  { slotIndex: 2, startCol: 89, colCount: 7 }, // CL:CR
];

export const SIMPLE_JOB_SCALAR_COLS = new Map([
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

export function parseNumericOrDefault_(val, fallback = 0, thousandsSeparator = null) {
  const n = parseAccountingFloat(val, { stripPercent: false, strict: true, thousandsSeparator });
  return n !== null ? n : fallback;
}

export function parseNullableNumeric_(val, thousandsSeparator = null) {
  return parseAccountingFloat(val, { stripPercent: true, strict: true, thousandsSeparator });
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

export function parseMonthYearHeader_(label) {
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

export function applyNormalizedCellWrite_(targetObj, formulaObj, key, tabName, r0, c0, rawInput, { preserveFormulaEscape = false, thousandsSeparator = null } = {}) {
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
  const stored = normalizeCellForStorage("client", tabName, r0, c0, strRaw, "USER_ENTERED", null, null, false, thousandsSeparator);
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

  const rec = await projectRelationalTabForBridge(sbCtx, tabName, {
    valuesOnly,
    includeNotes,
  }).catch(() => null);
  return { data: rec || null };
}

export function parseMonthlyHeaderColMap_(headerRow = [], allowedColSet = null) {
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

export async function resolveDirectWriteContext_({ clientId = "", spreadsheetId = "", clientName = "" } = {}) {
  if (!isSupabaseConfigured()) return null;
  const cleanClientId = String(clientId || "").trim();
  const cleanId = unwrapSheetId(extractSheetIdFromUrl(spreadsheetId) || String(spreadsheetId || "").trim());
  if (!cleanClientId && !cleanId && !clientName) return null;
  try {
    return await resolveSupabaseSheetContext({
      clientId: cleanClientId || "",
      spreadsheetId: cleanId || "",
      clientName: String(clientName || "").trim(),
    });
  } catch (err) {
    console.warn("[resolveDirectWriteContext_] Context lookup failed:", err?.message || err);
    return null;
  }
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
  const [rpcProbe] = await Promise.all([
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

  const hasColumn = true;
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
 * @param {'jobs'|'inputs'|'discrepancies'} _domain
 */
export function isDirectRelationalWriteEnabled(ctx, _domain = null) {
  return Boolean(ctx && ctx.clientId);
}

export function isClientSheetBridgeOff(ctx) {
  return String(ctx?.sheetBridgeMode || "").trim().toLowerCase() === "off";
}

/**
 * Allocates contiguous free 1-based sheet row numbers via `pulse_allocate_sheet_rows`
 * advisory lock RPC, with a deterministic JS scan fallback if RPC is not deployed
 * or pre-0040 ceiling (`p_count > 200`) rejects a large batch.
 */
const _allocQueues = new Map();

export async function allocateSheetRowsAtomic(ctx, tabType, count = 1, minRow = 2, maxRow = 50000, options = {}) {
  if (!ctx?.clientId) throw new Error("Client context with clientId is required.");
  const normTab = String(tabType || "").toLowerCase();
  const qKey = `${ctx.clientId}:${normTab}`;
  const prev = _allocQueues.get(qKey) || Promise.resolve();
  const run = prev.catch(() => {}).then(() =>
    allocateSheetRowsAtomicInner_(ctx, normTab, tabType, count, minRow, maxRow, options)
  );
  const tracked = run.then(
    () => {},
    () => {}
  );
  tracked.then(() => {
    if (_allocQueues.get(qKey) === tracked) _allocQueues.delete(qKey);
  });
  _allocQueues.set(qKey, tracked);
  return run;
}

async function allocateSheetRowsAtomicInner_(ctx, normTab, tabType, count = 1, minRow = 2, maxRow = 50000, options = {}) {
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase is not configured.");

  const isJobTab = normTab === "confirmed" || normTab === "pipeline";
  let layoutOccupied = null;
  if (isJobTab) {
    const layoutTab = normTab === "pipeline" ? "Pipeline" : "Confirmed";
    const layoutRows = [];
    for (let from = 0; ; from += 1000) {
      const { data: lPage, error: lErr } = await supabase
        .from("pulse_sheet_bridge_layout_map")
        .select("sheet_row_num, child_row_count")
        .eq("client_id", ctx.clientId)
        .eq("tab_name", layoutTab)
        .eq("entity_type", "job")
        .order("id", { ascending: true })
        .range(from, from + 999);
      if (lErr) break;
      if (Array.isArray(lPage) && lPage.length > 0) layoutRows.push(...lPage);
      if (!Array.isArray(lPage) || lPage.length < 1000) break;
    }
    if (layoutRows.length > 0) {
      layoutOccupied = new Set();
      for (const lr of layoutRows) {
        const start = Number(lr.sheet_row_num);
        const cnt = Math.max(0, Number(lr.child_row_count) || 0);
        if (Number.isInteger(start) && start >= minRow) {
          for (let i = 0; i <= cnt; i++) layoutOccupied.add(start + i);
        }
      }
    }
  }

  let error = null;
  const fyStartYmArg = normTab === "budget" ? (options?.fyStartYm || ctx?.fyStartYm || null) : null;
  let rpcRes = await supabase.rpc("pulse_allocate_sheet_rows", {
    p_client_id: ctx.clientId,
    p_tab_type: normTab,
    p_count: count,
    p_min_row: minRow,
    p_max_row: maxRow,
    ...(fyStartYmArg ? { p_fy_start_ym: String(fyStartYmArg).trim() } : {}),
  });
  // Clean pre-0070 fallback when p_fy_start_ym overload is not yet deployed
  if (
    fyStartYmArg &&
    rpcRes?.error &&
    (String(rpcRes.error.code || "") === "PGRST202" || /p_fy_start_ym|could not find the function/i.test(String(rpcRes.error.message || "")))
  ) {
    rpcRes = { error: rpcRes.error, data: null };
  }
  error = rpcRes.error;
  if (!error && Array.isArray(rpcRes.data) && rpcRes.data.length === count) {
    const candidateRows = rpcRes.data.map(Number);
    const hasLayoutCollision =
      layoutOccupied && candidateRows.some((rn) => layoutOccupied.has(rn));
    if (!hasLayoutCollision) {
      return candidateRows;
    }
  }

  // Fallback JS scan if function not yet deployed (pre-0024) or layout pin collided
  const occupied = new Set(layoutOccupied || []);
  if (isJobTab) {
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
    const fyStartYm = options?.fyStartYm || ctx?.fyStartYm || null;
    if (normTab === "budget" && fyStartYm) {
      const cleanFy = String(fyStartYm).trim();
      if (!/^\d{4}-\d{2}$/.test(cleanFy)) {
        throw new Error(`Invalid budget fyStartYm format: "${cleanFy}"`);
      }
    }
    const { data: rows, error: qErr } = await fetchAllPagedRows((from, to) => {
      let q = supabase
        .from(table)
        .select("sheet_row_num")
        .eq("client_id", ctx.clientId)
        .gte("sheet_row_num", minRow)
        .lte("sheet_row_num", maxRow)
        .order("id", { ascending: true })
        .range(from, to);
      if (normTab === "budget" && fyStartYm) {
        const cleanFy = String(fyStartYm).trim();
        q = q.or(`fy_start_ym.is.null,fy_start_ym.eq.${cleanFy}`);
      }
      return q;
    });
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

/**
 * Soft template-band allocator for Stage 3 operating inputs (`Salaries`, `Outgoings`, `Budget`).
 * Returns a free 1-based `sheet_row_num` inside `[minRow..maxRow]` when a Google Sheet Bridge
 * is active and capacity exists; returns `null` (pure-relational overflow row) when
 * `sheet_bridge_mode === "off"` OR when the legacy template band is full.
 */
export async function tryAllocateTemplateSheetRow(ctx, tabType, minRow, maxRow, options = {}) {
  try {
    const rows = await allocateSheetRowsAtomic(ctx, tabType, 1, minRow, maxRow, options);
    return Array.isArray(rows) && Number.isInteger(Number(rows[0])) ? Number(rows[0]) : null;
  } catch (err) {
    const msg = String(err?.message || err || "");
    if (/no (free|contiguous)/i.test(msg)) return null;
    throw err;
  }
}


export const DANGEROUS_FORMULA_FN_RE = /=\s*[\s\S]*\b(IMPORT(?:XML|DATA|HTML|FEED|RANGE)|IMAGE|HYPERLINK|QUERY|WEBSERVICE|GOOGLEFINANCE|FILTERXML)\s*\(/i;

export const FULL_JOB_COSTING_EDITABLE_COLS = new Set([
  5, 6, 7, 8, 9, 10, 11, 15, 16, 17, 18, 19, 21, 22, 23, 25, 26, 27, 28, 29,
]);

export const formatTableDateCellText_ = (val) => {
  if (typeof val === "number" && Number.isFinite(val) && val > 25000 && val < 90000) {
    const dt = new Date(Date.UTC(1899, 11, 30) + Math.round(val) * 86400000);
    if (!Number.isNaN(dt.getTime())) {
      return toSheetDateFormat(new Date(dt.getUTCFullYear(), dt.getUTCMonth(), dt.getUTCDate())) || "";
    }
  }
  return String(val ?? "").trim();
};

export function shiftFormulaRowsForIsolatedJob_(formula, minRow1, maxRow1, delta) {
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

export const mergePreservedOutOfWindowYmMap_ = (existingYmMap, newInWindowYmMap, inWindowYmMapOrSet) => {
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

export const mergePreservedOutOfWindowSalariesYmMap_ = (
  existingYmOverrides,
  nextWindowYmOverrides,
  inWindowBaseYmToCol
) => {
  const out = {};
  const isYmInWindow = (ym) => {
    if (!inWindowBaseYmToCol) return false;
    if (inWindowBaseYmToCol instanceof Map || inWindowBaseYmToCol instanceof Set) return inWindowBaseYmToCol.has(ym);
    return Object.prototype.hasOwnProperty.call(inWindowBaseYmToCol, ym);
  };
  if (existingYmOverrides && typeof existingYmOverrides === "object") {
    for (const [k, v] of Object.entries(existingYmOverrides)) {
      if (PROTOTYPE_KEYS.has(k)) continue;
      const ymPrefix = k.includes(":") ? k.slice(0, k.indexOf(":")) : "";
      if (/^\d{4}-\d{2}$/.test(ymPrefix) && !isYmInWindow(ymPrefix)) {
        out[k] = v;
      }
    }
  }
  if (nextWindowYmOverrides && typeof nextWindowYmOverrides === "object") {
    for (const [k, v] of Object.entries(nextWindowYmOverrides)) {
      if (PROTOTYPE_KEYS.has(k)) continue;
      out[k] = v;
    }
  }
  return out;
};
