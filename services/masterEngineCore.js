// Split module from masterEngineService.js (masterEngineCore.js)
import { getSupabaseAdmin, isSupabaseConfigured } from "./supabaseClient.js";
import { redisClient } from "./redisClient.js";
import { extractSheetIdFromUrl } from "./sheetsClient.js";
import { formatCellForDisplay, normalizeCellForStorage } from "./gasRuntime/sheetValueUtils.js";
import { compactGrid2D } from "./gasRuntime/masterFormulaEngine.js";
import { extractTypedKeyInfoFromGrids, upsertTenantKeyInfo } from "./tenantKeyInfoService.js";

export const STAGE2_TABLES = [
  { name: "tenant_key_info", label: "Tenant KeyInfo & settings" },
  { name: "master_sheet_grids", label: "Virtual Master, Recon & Client grids" },
  { name: "accounting_invoices", label: "Accounting invoices (InvFromApp)" },
  { name: "accounting_direct_costs", label: "Direct costs & bills (JnlsFromApp)" },
  { name: "accounting_pl_lines", label: "P&L monthly lines (PLFromApp)" },
  { name: "crm_deals_raw", label: "CRM deals (DataFromCRM)" },
  { name: "time_entries_raw", label: "Time entries (TimeComp)" },
  { name: "bank_recon_periods", label: "Bank recon periods (YYMM)" },
  { name: "bank_recon_items", label: "Bank recon transactions & items" },
  { name: "bank_recon_learning_map", label: "Bank recon category learning map" },
];

const STAGE4_TABLES = [
  { name: "client_jobs", label: "Confirmed & Pipeline jobs" },
  { name: "client_outgoings", label: "Overhead & Direct cost forecasts (Outgoings)" },
  { name: "client_salaries", label: "Staff salaries & roles (Salaries)" },
  { name: "client_budgets_and_targets", label: "Budgets & NB targets (Budget / NBtoFind)" },
  { name: "client_cash_balances", label: "Actual & forecast cash balances (Cash)" },
];

export const PAUSED_STAGE2_MIRROR_TABLES = new Set();

export const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export function shouldSyncNormalizedMirrorTables() {
  const v = String(process.env.PULSE_SYNC_NORMALIZED_MIRROR_TABLES || "").trim().toLowerCase();
  return v === "true" || v === "1";
}

export const CORE_CLIENT_TABS = [
  "Welcome",
  "Dashboard",
  "Cash",
  "Confirmed",
  "Pipeline",
  "NBtoFind",
  "Outgoings",
  "Salaries",
  "Report",
  "KeyInfo",
  "InvoicesSent",
  "Performance",
  "Budget",
  "GPbyPL",
  "DataForReport",
  "RevenueConf",
  "RevenuePipe",
  "CashIncomingConf",
  "CashIncomingPipe",
  "Calcs",
  "ErrorCheck",
  "VAT",
  "Monthly",
  "ContrPayments",
  "Sessions",
  "AppLog",
  "ConfCalcs",
  "PipeCalcs",
  "OutgNotes",
  "Year0Data",
];

export const CORE_MASTER_TABS = [
  "KeyInfo",
  "DataChgAlert",
  "Budget",
  "InvComp",
  "DirComp",
  "PLComp",
  "CRMComp",
  "TimeComp",
  "InvFromApp",
  "JnlsFromApp",
  "PLFromApp",
  "DataFromCRM",
  "CRMList",
  "InvAppList",
  "InvDashList",
  "JnlAppList",
  "DirDashList",
  "PLAdds",
  "OutgNotes",
  "AutoLog",
  "MgmtRep",
  "Year0Data",
  "Year0PLFromApp",
  "RevComp",
  "RevFromApp",
  "Outgoings",
  "MthlyClient",
  "Welcome",
  "CRMGoogleBridge",
  "CRMExcelBridge",
  "CRMExcelCopy",
  "StarterInv",
  "StarterPL",
  "DataFromTime",
  "ProjectsFromTime",
  "ConfCalcs",
  "PipeCalcs",
  "Salaries",
  "Dashboard",
  "Performance",
  "Cash",
  "Tax",
  "Calcs",
  "DataForReport",
];

export let _sheetContextCache = {
  bySheetId: new Map(),
  byClientName: new Map(),
  expiresAt: 0,
  inFlight: null,
};

export const _gridMemoryCache = new Map();

const MAX_GRID_MEMORY_CACHE = 160;

export const GRID_CACHE_TTL_MS = 30000;

const _tabWriteRevisionMap = new Map();

export const _stagedCopiedTabsByClientRole = new Map();

export const _renamedVirtualSheetIds = new Map();

export function bumpTabWriteRevision_(clientName, sheetRole, tabName) {
  const key = `${String(clientName || "").trim().toLowerCase()}::${sheetRole}::${tabName}`;
  const next = (_tabWriteRevisionMap.get(key) || 0) + 1;
  _tabWriteRevisionMap.set(key, next);
  return next;
}

export function getTabWriteRevision_(clientName, sheetRole, tabName) {
  const key = `${String(clientName || "").trim().toLowerCase()}::${sheetRole}::${tabName}`;
  return _tabWriteRevisionMap.get(key) || 0;
}

const CROSS_INSTANCE_TAB_REV_TTL_SEC = 600;

function buildCrossInstanceTabRevKey_(clientName, sheetRole, tabName) {
  return `pulse:tab_rev:${normalizeClientKey_(clientName)}:${sheetRole}:${tabName}`;
}

export async function getCrossInstanceTabRevision_(clientName, sheetRole, tabName) {
  if (!redisClient?.isOpen || !clientName || !tabName) return null;
  try {
    const val = await redisClient.get(buildCrossInstanceTabRevKey_(clientName, sheetRole, tabName));
    return val === null || val === undefined ? "0" : String(val);
  } catch {
    return null;
  }
}

export async function getCrossInstanceTabRevisionsBatch_(clientName, sheetRole, tabNames = []) {
  const result = new Map();
  const list = Array.isArray(tabNames) ? [...new Set(tabNames.filter(Boolean))] : [];
  if (!redisClient?.isOpen || !clientName || list.length === 0) {
    for (const t of list) result.set(t, null);
    return result;
  }
  try {
    const keys = list.map((t) => buildCrossInstanceTabRevKey_(clientName, sheetRole, t));
    const vals = await redisClient.mGet(keys);
    list.forEach((t, idx) => {
      const v = vals?.[idx];
      result.set(t, v === null || v === undefined ? "0" : String(v));
    });
  } catch {
    for (const t of list) result.set(t, null);
  }
  return result;
}

export async function bumpCrossInstanceTabRevision_(clientName, sheetRole, tabName) {
  bumpTabWriteRevision_(clientName, sheetRole, tabName);
  if (!redisClient?.isOpen || !clientName || !tabName) return null;
  try {
    const key = buildCrossInstanceTabRevKey_(clientName, sheetRole, tabName);
    const next = await redisClient.incr(key);
    redisClient.expire(key, CROSS_INSTANCE_TAB_REV_TTL_SEC).catch(() => { });
    return String(next);
  } catch {
    return null;
  }
}

export function stampRecordCrossInstanceRev_(clientName, sheetRole, tabName, rev) {
  if (rev === null || rev === undefined || !clientName || !tabName) return;
  const cacheKey = `${String(clientName).trim().toLowerCase()}::${sheetRole}::${tabName}`;
  const entry = _gridMemoryCache.get(cacheKey);
  if (entry?.record) {
    entry.record._crossInstanceRev = String(rev);
  }
}

export function setGridMemoryCache_(cacheKey, record, ttlMs = GRID_CACHE_TTL_MS) {
  if (_gridMemoryCache.has(cacheKey)) {
    _gridMemoryCache.delete(cacheKey);
  } else if (_gridMemoryCache.size >= MAX_GRID_MEMORY_CACHE) {
    let evictCount = Math.max(1, _gridMemoryCache.size - MAX_GRID_MEMORY_CACHE + 16);
    for (const k of _gridMemoryCache.keys()) {
      _gridMemoryCache.delete(k);
      if (--evictCount <= 0) break;
    }
  }
  _gridMemoryCache.set(cacheKey, {
    record,
    expiresAt: Date.now() + ttlMs,
  });
}

function normalizeClientKey_(name) {
  return String(name || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "_");
}

export function colLetterToIdx0(letters) {
  const clean = String(letters || "").trim().toUpperCase();
  if (!clean) return 0;
  let num = 0;
  for (let i = 0; i < clean.length; i++) {
    num = num * 26 + (clean.charCodeAt(i) - 64);
  }
  return Math.max(0, num - 1);
}

export function colIdx0ToLetter(idx0) {
  let n = Number(idx0) + 1;
  if (!Number.isFinite(n) || n <= 0 || n > 16384) {
    throw new Error(`Column index out of range (${idx0})`);
  }
  let str = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    str = String.fromCharCode(65 + rem) + str;
    n = Math.floor((n - 1) / 26);
  }
  return str || "A";
}

/**
 * Parses an A1 range string like "'2610'!U3:X16", "KeyInfo!B15", "CRMList!1:2", "AutoLog!A:D"
 */
export function parseA1Range(a1Str, defaultTab = "KeyInfo") {
  const raw = String(a1Str || "").trim();
  let tabName = defaultTab;
  let coordPart = raw;

  if (raw.includes("!")) {
    const bangIdx = raw.indexOf("!");
    tabName = raw
      .slice(0, bangIdx)
      .trim()
      .replace(/^'+|'+$/g, "");
    coordPart = raw.slice(bangIdx + 1).trim();
  } else if (raw) {
    const unquoted = raw.replace(/^'+|'+$/g, "");
    const isCoordPattern =
      /^\$?[A-Za-z]{1,3}\$?\d+(?::\$?[A-Za-z]{0,3}\$?\d*)?$/.test(unquoted) ||
      /^\$?[A-Za-z]{1,3}:\$?[A-Za-z]{1,3}$/.test(unquoted) ||
      /^\$?\d+:\$?\d+$/.test(unquoted);
    if (isCoordPattern) {
      tabName = defaultTab;
      coordPart = unquoted;
    } else {
      return { tabName: unquoted, startRow0: 0, endRow0: null, startCol0: 0, endCol0: null };
    }
  }

  if (!coordPart) {
    return { tabName, startRow0: 0, endRow0: null, startCol0: 0, endCol0: null };
  }

  const parts = coordPart.split(":");
  const parseRef = (ref, isEnd) => {
    const clean = String(ref || "").replace(/\$/g, "").trim().toUpperCase();
    const m = clean.match(/^([A-Z]+)?(\d+)?$/);
    if (!m) {
      return { col0: isEnd ? null : 0, row0: isEnd ? null : 0 };
    }
    const colLetters = m[1] || "";
    const rowDigits = m[2] || "";
    return {
      col0: colLetters ? colLetterToIdx0(colLetters) : isEnd ? null : 0,
      row0: rowDigits ? Math.max(0, parseInt(rowDigits, 10) - 1) : isEnd ? null : 0,
    };
  };

  const p1 = parseRef(parts[0], false);
  if (parts.length === 1) {
    const singleClean = String(parts[0] || "").replace(/\$/g, "").trim();
    const isRowOnly = /^\d+$/.test(singleClean);
    const isColOnly = /^[A-Za-z]+$/.test(singleClean);
    return {
      tabName,
      startRow0: p1.row0 ?? 0,
      endRow0: isColOnly ? null : p1.row0 ?? 0,
      startCol0: p1.col0 ?? 0,
      endCol0: isRowOnly ? null : p1.col0 ?? 0,
      isSingleCellAnchor: Boolean(!isColOnly && !isRowOnly),
    };
  }

  const p2 = parseRef(parts[1], true);
  return {
    tabName,
    startRow0: p1.row0 ?? 0,
    endRow0: p2.row0,
    startCol0: p1.col0 ?? 0,
    endCol0: p2.col0,
    isSingleCellAnchor: false,
  };
}

export function sliceGrid2D_(grid, parsed) {
  if (!Array.isArray(grid) || grid.length === 0) return [];
  const sRow = parsed.startRow0 ?? 0;
  const eRow = parsed.endRow0 != null ? Math.min(grid.length - 1, parsed.endRow0) : grid.length - 1;
  if (sRow > eRow || sRow >= grid.length) return [];

  const sCol = parsed.startCol0 ?? 0;
  const out = [];
  for (let r = sRow; r <= eRow; r++) {
    const rowArr = Array.isArray(grid[r]) ? grid[r] : [];
    const eCol = parsed.endCol0 != null ? parsed.endCol0 : Math.max(0, rowArr.length - 1);
    if (sCol > eCol || rowArr.length === 0) {
      out.push([]);
      continue;
    }
    const sliced = rowArr.slice(sCol, eCol + 1).map((v) => (v === null || v === undefined ? "" : v));
    while (sliced.length > 0 && sliced[sliced.length - 1] === "") {
      sliced.pop();
    }
    out.push(sliced);
  }
  while (out.length > 0 && out[out.length - 1].length === 0) {
    out.pop();
  }
  return out;
}

export function applyWriteToGrid2D_(
  grid,
  parsed,
  incomingValues,
  { sheetRole = "master", tabName = "", valueInputOption = "USER_ENTERED", notesGrid = null, isFormulaGrid = false } = {}
) {
  const nextGrid = Array.isArray(grid) ? grid.map((r) => (Array.isArray(r) ? [...r] : [])) : [];
  const rows = Array.isArray(incomingValues) ? incomingValues : [];
  const sRow = parsed.startRow0 ?? 0;
  const sCol = parsed.startCol0 ?? 0;
  const isUnboundedAnchor = Boolean(parsed.isSingleCellAnchor);

  for (let rOffset = 0; rOffset < rows.length; rOffset++) {
    const targetR = sRow + rOffset;
    if (targetR < 0 || targetR >= 50000) {
      throw new Error(`Virtual sheet write row out of bounds (${targetR + 1} in ${tabName || "sheet"})`);
    }
    if (!isUnboundedAnchor && parsed.endRow0 != null && targetR > parsed.endRow0) break;
    while (nextGrid.length <= targetR) nextGrid.push([]);
    const rowVals = Array.isArray(rows[rOffset]) ? rows[rOffset] : [rows[rOffset]];
    for (let cOffset = 0; cOffset < rowVals.length; cOffset++) {
      const targetC = sCol + cOffset;
      if (targetC < 0 || targetC >= 600) {
        throw new Error(`Virtual sheet write column out of bounds (${targetC + 1} in ${tabName || "sheet"})`);
      }
      if (!isUnboundedAnchor && parsed.endCol0 != null && targetC > parsed.endCol0) break;
      while (nextGrid[targetR].length <= targetC) nextGrid[targetR].push("");
      const val = rowVals[cOffset];
      if (isFormulaGrid) {
        nextGrid[targetR][targetC] = val === null || val === undefined ? "" : val;
      } else {
        const normalized = normalizeCellForStorage(
          sheetRole,
          tabName || parsed.tabName,
          targetR,
          targetC,
          val,
          valueInputOption,
          nextGrid,
          notesGrid
        );
        // Never persist an unevaluated formula string ("=...") into values_grid unless caller explicitly escaped it with "'=".
        const isEscapedLiteral = typeof val === "string" && val.startsWith("'");
        nextGrid[targetR][targetC] =
          valueInputOption !== "RAW" &&
          !isEscapedLiteral &&
          typeof normalized === "string" &&
          normalized.startsWith("=")
            ? ""
            : normalized;
      }
    }
  }
  return nextGrid;
}

export function clearRangeInGrid2D_(grid, parsed) {
  const nextGrid = Array.isArray(grid) ? grid.map((r) => (Array.isArray(r) ? [...r] : [])) : [];
  if (nextGrid.length === 0) return nextGrid;
  const sRow = parsed.startRow0 ?? 0;
  const eRow = parsed.endRow0 != null ? Math.min(nextGrid.length - 1, parsed.endRow0) : nextGrid.length - 1;
  const sCol = parsed.startCol0 ?? 0;

  for (let r = sRow; r <= eRow; r++) {
    if (!Array.isArray(nextGrid[r])) continue;
    const eCol = parsed.endCol0 != null ? Math.min(nextGrid[r].length - 1, parsed.endCol0) : nextGrid[r].length - 1;
    for (let c = sCol; c <= eCol; c++) {
      nextGrid[r][c] = "";
    }
  }
  return nextGrid;
}

export function invalidateSheetContextCache() {
  _sheetContextCache.expiresAt = 0;
}

export function invalidateMasterEngineCache(clientName = null, sheetRole = null, tabNames = null, options = {}) {
  if (options?.invalidateSheetContext || (!clientName && options?.invalidateSheetContext !== false)) {
    _sheetContextCache.expiresAt = 0;
  }
  if (!sheetRole || sheetRole === "client") {
    import("./relationalFinancialsService.js")
      .then(({ invalidateClientRelationalFinancialsCache }) => invalidateClientRelationalFinancialsCache(clientName))
      .catch(() => { });
    import("./nativeClientCalcService.js")
      .then(({ invalidateClientNativeCalcCache }) => invalidateClientNativeCalcCache(clientName, tabNames))
      .catch(() => { });
  }
  if (!sheetRole || sheetRole === "master" || sheetRole === "client") {
    import("./nativeMasterComparisonService.js")
      .then(({ invalidateClientNativeMasterCompCache }) => invalidateClientNativeMasterCompCache(clientName))
      .catch(() => { });
  }
  const shouldInvalidateYmLookups =
    !tabNames ||
    (Array.isArray(tabNames)
      ? tabNames.includes("KeyInfo")
      : tabNames instanceof Set
        ? tabNames.has("KeyInfo")
        : false);
  if (shouldInvalidateYmLookups) {
    import("./relationalWorkspaceService.js")
      .then(({ invalidateClientYmLookupsCache }) => invalidateClientYmLookupsCache())
      .catch(() => { });
  }
  if (!clientName) {
    _gridMemoryCache.clear();
    return;
  }
  const cleanClient = String(clientName).trim().toLowerCase();
  const rolePrefix = sheetRole ? `${cleanClient}::${sheetRole}::` : `${cleanClient}::`;
  if (tabNames && (Array.isArray(tabNames) || tabNames instanceof Set)) {
    const tabSet = tabNames instanceof Set ? tabNames : new Set(tabNames);
    if (sheetRole) {
      for (const t of tabSet) {
        _gridMemoryCache.delete(`${cleanClient}::${sheetRole}::${t}`);
      }
      return;
    }
    for (const key of _gridMemoryCache.keys()) {
      if (key.startsWith(rolePrefix)) {
        const lastSep = key.lastIndexOf("::");
        const tName = lastSep >= 0 ? key.slice(lastSep + 2) : "";
        if (tabSet.has(tName)) _gridMemoryCache.delete(key);
      }
    }
    return;
  }
  for (const key of _gridMemoryCache.keys()) {
    if (key.startsWith(rolePrefix)) _gridMemoryCache.delete(key);
  }
}

/**
 * Returns true if a sheet ID is a synthetic Supabase-only virtual identifier (no Google Sheet exists).
 */
export function isVirtualSupabaseSheetId(id) {
  const s = String(id || "").trim();
  return !s || s.startsWith("sb-");
}

export function patchGridCell_(grid, r0, c0, val) {
  const out = Array.isArray(grid) ? grid.map((r) => (Array.isArray(r) ? [...r] : [])) : [];
  while (out.length <= r0) out.push([]);
  while (out[r0].length <= c0) out[r0].push("");
  out[r0][c0] = val;
  return out;
}

/**
 * Resolves whether a given spreadsheetId or clientName belongs to a client in Supabase
 * and returns its master_mode ('sheet' | 'supabase'), sheetRole ('master' | 'recon' | 'client'), etc.
 */
export async function resolveSupabaseSheetContext({ spreadsheetId = "", clientName = "" } = {}) {
  if (!isSupabaseConfigured()) return null;
  const now = Date.now();

  if (now >= _sheetContextCache.expiresAt || _sheetContextCache.byClientName.size === 0) {
    const supabase = getSupabaseAdmin();
    if (!supabase) return null;
    if (!_sheetContextCache.inFlight) {
      _sheetContextCache.inFlight = (async () => {
        try {
          let { data, error } = await supabase
            .from("clients")
            .select("id, client_name, normalized_key, master_mode, client_mode, jobs_mode, jobs_read_mode, inputs_mode, inputs_read_mode, master_ingestion_mode, master_read_mode, recon_mode, recon_read_mode, financials_mode, financials_read_mode, client_compute_mode, master_compute_mode, connector_pull_mode, sync_orchestrator_mode, grid_storage_retired, comparison_exec_mode, jobs_write_mode, proactive_exec_mode, calc_exec_mode, automator_exec_mode, phase8_mode, phase9_calc_mode, bridge_codec_mode, client_sheet_id, master_sheet_id, recon_sheet_id, metadata");
          if (error && String(error.message || "").includes("bridge_codec_mode")) {
            ({ data, error } = await supabase
              .from("clients")
              .select("id, client_name, normalized_key, master_mode, client_mode, jobs_mode, jobs_read_mode, inputs_mode, inputs_read_mode, master_ingestion_mode, master_read_mode, recon_mode, recon_read_mode, financials_mode, financials_read_mode, client_compute_mode, master_compute_mode, connector_pull_mode, sync_orchestrator_mode, grid_storage_retired, comparison_exec_mode, jobs_write_mode, proactive_exec_mode, calc_exec_mode, automator_exec_mode, phase8_mode, phase9_calc_mode, client_sheet_id, master_sheet_id, recon_sheet_id, metadata"));
          }
          if (error && String(error.message || "").includes("phase9_calc_mode")) {
            ({ data, error } = await supabase
              .from("clients")
              .select("id, client_name, normalized_key, master_mode, client_mode, jobs_mode, jobs_read_mode, inputs_mode, inputs_read_mode, master_ingestion_mode, master_read_mode, recon_mode, recon_read_mode, financials_mode, financials_read_mode, client_compute_mode, master_compute_mode, connector_pull_mode, sync_orchestrator_mode, grid_storage_retired, comparison_exec_mode, jobs_write_mode, proactive_exec_mode, calc_exec_mode, automator_exec_mode, phase8_mode, client_sheet_id, master_sheet_id, recon_sheet_id, metadata"));
          }
          if (error && String(error.message || "").includes("phase8_mode")) {
            ({ data, error } = await supabase
              .from("clients")
              .select("id, client_name, normalized_key, master_mode, client_mode, jobs_mode, jobs_read_mode, inputs_mode, inputs_read_mode, master_ingestion_mode, master_read_mode, recon_mode, recon_read_mode, financials_mode, financials_read_mode, client_compute_mode, master_compute_mode, connector_pull_mode, sync_orchestrator_mode, grid_storage_retired, comparison_exec_mode, jobs_write_mode, proactive_exec_mode, calc_exec_mode, automator_exec_mode, client_sheet_id, master_sheet_id, recon_sheet_id, metadata"));
          }
          if (error && String(error.message || "").includes("automator_exec_mode")) {
            ({ data, error } = await supabase
              .from("clients")
              .select("id, client_name, normalized_key, master_mode, client_mode, jobs_mode, jobs_read_mode, inputs_mode, inputs_read_mode, master_ingestion_mode, master_read_mode, recon_mode, recon_read_mode, financials_mode, financials_read_mode, client_compute_mode, master_compute_mode, connector_pull_mode, sync_orchestrator_mode, grid_storage_retired, comparison_exec_mode, jobs_write_mode, proactive_exec_mode, calc_exec_mode, client_sheet_id, master_sheet_id, recon_sheet_id, metadata"));
          }
          if (error && String(error.message || "").includes("calc_exec_mode")) {
            ({ data, error } = await supabase
              .from("clients")
              .select("id, client_name, normalized_key, master_mode, client_mode, jobs_mode, jobs_read_mode, inputs_mode, inputs_read_mode, master_ingestion_mode, master_read_mode, recon_mode, recon_read_mode, financials_mode, financials_read_mode, client_compute_mode, master_compute_mode, connector_pull_mode, sync_orchestrator_mode, grid_storage_retired, comparison_exec_mode, jobs_write_mode, proactive_exec_mode, client_sheet_id, master_sheet_id, recon_sheet_id, metadata"));
          }
          if (error && String(error.message || "").includes("proactive_exec_mode")) {
            ({ data, error } = await supabase
              .from("clients")
              .select("id, client_name, normalized_key, master_mode, client_mode, jobs_mode, jobs_read_mode, inputs_mode, inputs_read_mode, master_ingestion_mode, master_read_mode, recon_mode, recon_read_mode, financials_mode, financials_read_mode, client_compute_mode, master_compute_mode, connector_pull_mode, sync_orchestrator_mode, grid_storage_retired, comparison_exec_mode, jobs_write_mode, client_sheet_id, master_sheet_id, recon_sheet_id, metadata"));
          }
          if (error && (String(error.message || "").includes("comparison_exec_mode") || String(error.message || "").includes("jobs_write_mode"))) {
            ({ data, error } = await supabase
              .from("clients")
              .select("id, client_name, normalized_key, master_mode, client_mode, jobs_mode, jobs_read_mode, inputs_mode, inputs_read_mode, master_ingestion_mode, master_read_mode, recon_mode, recon_read_mode, financials_mode, financials_read_mode, client_compute_mode, master_compute_mode, connector_pull_mode, sync_orchestrator_mode, grid_storage_retired, client_sheet_id, master_sheet_id, recon_sheet_id, metadata"));
          }
          if (error && String(error.message || "").includes("grid_storage_retired")) {
            ({ data, error } = await supabase
              .from("clients")
              .select("id, client_name, normalized_key, master_mode, client_mode, jobs_mode, jobs_read_mode, inputs_mode, inputs_read_mode, master_ingestion_mode, master_read_mode, recon_mode, recon_read_mode, financials_mode, financials_read_mode, client_compute_mode, master_compute_mode, connector_pull_mode, sync_orchestrator_mode, client_sheet_id, master_sheet_id, recon_sheet_id, metadata"));
          }
          if (error && String(error.message || "").includes("sync_orchestrator_mode")) {
            ({ data, error } = await supabase
              .from("clients")
              .select("id, client_name, normalized_key, master_mode, client_mode, jobs_mode, jobs_read_mode, inputs_mode, inputs_read_mode, master_ingestion_mode, master_read_mode, recon_mode, recon_read_mode, financials_mode, financials_read_mode, client_compute_mode, master_compute_mode, connector_pull_mode, client_sheet_id, master_sheet_id, recon_sheet_id, metadata"));
          }
          if (error && (String(error.message || "").includes("client_compute_mode") || String(error.message || "").includes("master_compute_mode") || String(error.message || "").includes("connector_pull_mode"))) {
            ({ data, error } = await supabase
              .from("clients")
              .select("id, client_name, normalized_key, master_mode, client_mode, jobs_mode, jobs_read_mode, inputs_mode, inputs_read_mode, master_ingestion_mode, master_read_mode, recon_mode, recon_read_mode, financials_mode, financials_read_mode, client_sheet_id, master_sheet_id, recon_sheet_id, metadata"));
          }
          if (error && (String(error.message || "").includes("financials_mode") || String(error.message || "").includes("financials_read_mode"))) {
            ({ data, error } = await supabase
              .from("clients")
              .select("id, client_name, normalized_key, master_mode, client_mode, jobs_mode, jobs_read_mode, inputs_mode, inputs_read_mode, master_ingestion_mode, master_read_mode, recon_mode, recon_read_mode, client_sheet_id, master_sheet_id, recon_sheet_id, metadata"));
          }
          if (error && (String(error.message || "").includes("recon_mode") || String(error.message || "").includes("recon_read_mode"))) {
            ({ data, error } = await supabase
              .from("clients")
              .select("id, client_name, normalized_key, master_mode, client_mode, jobs_mode, jobs_read_mode, inputs_mode, inputs_read_mode, master_ingestion_mode, master_read_mode, client_sheet_id, master_sheet_id, recon_sheet_id, metadata"));
          }
          if (error && (String(error.message || "").includes("master_ingestion_mode") || String(error.message || "").includes("master_read_mode"))) {
            ({ data, error } = await supabase
              .from("clients")
              .select("id, client_name, normalized_key, master_mode, client_mode, jobs_mode, jobs_read_mode, inputs_mode, inputs_read_mode, client_sheet_id, master_sheet_id, recon_sheet_id, metadata"));
          }
          if (error && (String(error.message || "").includes("inputs_mode") || String(error.message || "").includes("jobs_read_mode"))) {
            ({ data, error } = await supabase
              .from("clients")
              .select("id, client_name, normalized_key, master_mode, client_mode, jobs_mode, client_sheet_id, master_sheet_id, recon_sheet_id, metadata"));
          }
          if (error && String(error.message || "").includes("jobs_mode")) {
            ({ data, error } = await supabase
              .from("clients")
              .select("id, client_name, normalized_key, master_mode, client_mode, client_sheet_id, master_sheet_id, recon_sheet_id, metadata"));
          }
          if (!error && Array.isArray(data)) {
            const bySheetId = new Map();
            const byClientName = new Map();
            for (const row of data) {
              const normKey = String(row.normalized_key || normalizeClientKey_(row.client_name || "")).trim();
              const cId =
                extractSheetIdFromUrl(row.client_sheet_id) ||
                String(row.client_sheet_id || "").trim() ||
                (row.client_mode === "supabase" && normKey ? `sb-client-${normKey}` : "");
              const mId =
                extractSheetIdFromUrl(row.master_sheet_id) ||
                String(row.master_sheet_id || "").trim() ||
                (row.master_mode === "supabase" && normKey ? `sb-master-${normKey}` : "");
              const rId =
                extractSheetIdFromUrl(row.recon_sheet_id) ||
                String(row.recon_sheet_id || "").trim() ||
                ((row.metadata?.reconMode === "supabase" || row.master_mode === "supabase") && normKey
                  ? `sb-recon-${normKey}`
                  : "");
              const entry = {
                clientId: row.id,
                clientName: row.client_name,
                normalizedKey: normKey,
                masterMode: row.master_mode || "sheet",
                clientMode: row.client_mode || "sheet",
                jobsMode: String(row.jobs_mode || row.metadata?.jobs_mode || "grid").trim().toLowerCase() === "relational"
                  ? "relational"
                  : "grid",
                jobsReadMode: String(row.jobs_read_mode || row.metadata?.jobs_read_mode || "grid").trim().toLowerCase() === "relational"
                  ? "relational"
                  : "grid",
                inputsMode: String(row.inputs_mode || row.metadata?.inputs_mode || "grid").trim().toLowerCase() === "relational"
                  ? "relational"
                  : "grid",
                inputsReadMode: String(row.inputs_read_mode || row.metadata?.inputs_read_mode || "grid").trim().toLowerCase() === "relational"
                  ? "relational"
                  : "grid",
                masterIngestionMode: String(row.master_ingestion_mode || row.metadata?.master_ingestion_mode || "grid").trim().toLowerCase() === "relational"
                  ? "relational"
                  : "grid",
                masterReadMode: String(row.master_read_mode || row.metadata?.master_read_mode || "grid").trim().toLowerCase() === "relational"
                  ? "relational"
                  : "grid",
                reconMode: String(row.recon_mode || row.metadata?.recon_mode || "grid").trim().toLowerCase() === "relational"
                  ? "relational"
                  : "grid",
                reconReadMode: String(row.recon_read_mode || row.metadata?.recon_read_mode || "grid").trim().toLowerCase() === "relational"
                  ? "relational"
                  : "grid",
                financialsMode: String(row.financials_mode || row.metadata?.financials_mode || "grid").trim().toLowerCase() === "relational"
                  ? "relational"
                  : "grid",
                financialsReadMode: String(row.financials_read_mode || row.metadata?.financials_read_mode || "grid").trim().toLowerCase() === "relational"
                  ? "relational"
                  : "grid",
                clientComputeMode: String(row.client_compute_mode || row.metadata?.client_compute_mode || "grid_gas").trim().toLowerCase(),
                masterComputeMode: String(row.master_compute_mode || row.metadata?.master_compute_mode || "grid_gas").trim().toLowerCase(),
                connectorPullMode: String(row.connector_pull_mode || row.metadata?.connector_pull_mode || "grid_gas").trim().toLowerCase(),
                syncOrchestratorMode: String(row.sync_orchestrator_mode || row.metadata?.sync_orchestrator_mode || "grid_gas").trim().toLowerCase(),
                gridStorageRetired: Boolean(row.grid_storage_retired),
                comparisonExecMode: String(row.comparison_exec_mode || row.metadata?.comparison_exec_mode || "grid_virtual").trim().toLowerCase(),
                jobsWriteMode: String(row.jobs_write_mode || row.metadata?.jobs_write_mode || "grid_virtual").trim().toLowerCase(),
                proactiveExecMode: String(row.proactive_exec_mode || row.metadata?.proactive_exec_mode || "grid_virtual").trim().toLowerCase(),
                calcExecMode: String(row.calc_exec_mode || row.metadata?.calc_exec_mode || "grid_virtual").trim().toLowerCase(),
                automatorExecMode: String(row.automator_exec_mode || row.metadata?.automator_exec_mode || "native").trim().toLowerCase(),
                phase8Mode: String(row.phase8_mode || row.metadata?.phase8_mode || "legacy_hybrid").trim().toLowerCase(),
                phase9CalcMode: (() => {
                  const m = String(row.phase9_calc_mode || row.metadata?.phase9_calc_mode || "blueprint_ast").trim().toLowerCase();
                  return m === "pure_relational" || m === "shadow" ? m : "blueprint_ast";
                })(),
                bridgeCodecMode: (() => {
                  const m = String(row.bridge_codec_mode || row.metadata?.bridge_codec_mode || "legacy_virtual").trim().toLowerCase();
                  return m === "direct_sql" || m === "shadow" ? m : "legacy_virtual";
                })(),
                stage1ReadMode: resolveStage1ReadMode_(row),
                stage2WriteMode: resolveStage2WriteMode_(row),
                stage3AutomatorMode: resolveStage3AutomatorMode_(row),
                sheetBridgeMode: String(row.metadata?.sheet_bridge_mode || "off").trim().toLowerCase(),
                metadata: row.metadata && typeof row.metadata === "object" ? row.metadata : {},
                clientSheetId: cId,
                masterSheetId: mId,
                reconSheetId: rId,
              };
              byClientName.set(String(row.client_name || "").trim().toLowerCase(), entry);
              if (normKey) byClientName.set(normKey.toLowerCase(), entry);
              if (mId) bySheetId.set(mId, { ...entry, sheetRole: "master" });
              if (rId) bySheetId.set(rId, { ...entry, sheetRole: "recon" });
              if (cId) bySheetId.set(cId, { ...entry, sheetRole: "client" });
              if (normKey) {
                if (row.client_mode === "supabase") {
                  bySheetId.set(`sb-client-${normKey}`, { ...entry, sheetRole: "client" });
                }
                if (row.master_mode === "supabase") {
                  bySheetId.set(`sb-master-${normKey}`, { ...entry, sheetRole: "master" });
                  bySheetId.set(`sb-recon-${normKey}`, { ...entry, sheetRole: "recon" });
                }
              }
            }
            _sheetContextCache = {
              bySheetId,
              byClientName,
              expiresAt: Date.now() + 30000,
              inFlight: null,
            };
          } else {
            _sheetContextCache.inFlight = null;
          }
        } catch (err) {
          _sheetContextCache.inFlight = null;
          console.warn("[masterEngineService] Context lookup warning:", err.message);
        }
      })();
    }
    await _sheetContextCache.inFlight;
  }

  if (spreadsheetId) {
    const cleanId = extractSheetIdFromUrl(spreadsheetId) || String(spreadsheetId).trim();
    const matched = _sheetContextCache.bySheetId.get(cleanId);
    if (matched) return matched;
  }
  if (clientName) {
    const cleanName = String(clientName).trim().toLowerCase();
    const matched = _sheetContextCache.byClientName.get(cleanName) || _sheetContextCache.byClientName.get(normalizeClientKey_(cleanName));
    if (matched) return matched;
  }
  return null;
}

export const VALID_STAGE1_READ_MODES = new Set(["legacy_grid", "shadow_entity", "pure_entity"]);

export function resolveStage1ReadMode_(ctxOrRow) {
  const raw = String(
    ctxOrRow?.stage1ReadMode ||
      ctxOrRow?.stage1_read_mode ||
      ctxOrRow?.metadata?.stage1_read_mode ||
      "legacy_grid"
  )
    .trim()
    .toLowerCase();
  return VALID_STAGE1_READ_MODES.has(raw) ? raw : "legacy_grid";
}

export const VALID_STAGE2_WRITE_MODES = new Set(["legacy_grid", "shadow_entity", "pure_entity"]);

export function resolveStage2WriteMode_(ctxOrRow) {
  const raw = String(
    ctxOrRow?._forceStage2WriteMode ||
      ctxOrRow?.stage2WriteMode ||
      ctxOrRow?.stage2_write_mode ||
      ctxOrRow?.metadata?.stage2_write_mode ||
      "legacy_grid"
  )
    .trim()
    .toLowerCase();
  return VALID_STAGE2_WRITE_MODES.has(raw) ? raw : "legacy_grid";
}

export const VALID_STAGE3_AUTOMATOR_MODES = new Set(["legacy_grid", "shadow_entity", "pure_entity"]);

export function resolveStage3AutomatorMode_(ctxOrRow) {
  const raw = String(
    ctxOrRow?._forceStage3AutomatorMode ||
      ctxOrRow?.stage3AutomatorMode ||
      ctxOrRow?.stage3_automator_mode ||
      ctxOrRow?.metadata?.stage3_automator_mode ||
      "legacy_grid"
  )
    .trim()
    .toLowerCase();
  return VALID_STAGE3_AUTOMATOR_MODES.has(raw) ? raw : "legacy_grid";
}

/**
 * Admin toggle for a tenant's Phase 10 Stage 3 `stage3_automator_mode`
 * (`'legacy_grid' | 'shadow_entity' | 'pure_entity'`).
 */
export async function setClientStage3AutomatorMode(clientName, targetMode, { supabase: sbOverride = null } = {}) {
  const cleanMode = String(targetMode || "legacy_grid").trim().toLowerCase();
  if (!VALID_STAGE3_AUTOMATOR_MODES.has(cleanMode)) {
    throw new Error(
      `Invalid stage3_automator_mode "${targetMode}". Expected "legacy_grid", "shadow_entity", or "pure_entity".`
    );
  }
  const supabase = sbOverride || getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase is not configured.");

  const { data: clientRow, error } = await supabase
    .from("clients")
    .select("id, client_name, metadata")
    .eq("client_name", clientName)
    .maybeSingle();
  if (error || !clientRow) throw new Error(`Client "${clientName}" not found.`);

  const nextMeta = {
    ...(clientRow.metadata && typeof clientRow.metadata === "object" ? clientRow.metadata : {}),
    stage3_automator_mode: cleanMode,
  };

  const { error: upErr } = await supabase
    .from("clients")
    .update({ metadata: nextMeta })
    .eq("id", clientRow.id);
  if (upErr) throw new Error(`Failed updating stage3_automator_mode for "${clientRow.client_name}": ${upErr.message}`);

  invalidateSheetContextCache();
  invalidateMasterEngineCache(clientRow.client_name, "client");
  return { clientName: clientRow.client_name, stage3AutomatorMode: cleanMode };
}

/**
 * Admin toggle for a tenant's Phase 10 Stage 2 `stage2_write_mode`
 * (`'legacy_grid' | 'shadow_entity' | 'pure_entity'`).
 */
export async function setClientStage2WriteMode(clientName, targetMode, { supabase: sbOverride = null } = {}) {
  const cleanMode = String(targetMode || "legacy_grid").trim().toLowerCase();
  if (!VALID_STAGE2_WRITE_MODES.has(cleanMode)) {
    throw new Error(
      `Invalid stage2_write_mode "${targetMode}". Expected "legacy_grid", "shadow_entity", or "pure_entity".`
    );
  }
  const supabase = sbOverride || getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase is not configured.");

  const { data: clientRow, error } = await supabase
    .from("clients")
    .select("id, client_name, metadata")
    .eq("client_name", clientName)
    .maybeSingle();
  if (error || !clientRow) throw new Error(`Client "${clientName}" not found.`);

  const nextMeta = {
    ...(clientRow.metadata && typeof clientRow.metadata === "object" ? clientRow.metadata : {}),
    stage2_write_mode: cleanMode,
  };

  const { error: upErr } = await supabase
    .from("clients")
    .update({ metadata: nextMeta })
    .eq("id", clientRow.id);
  if (upErr) throw new Error(`Failed updating stage2_write_mode for "${clientRow.client_name}": ${upErr.message}`);

  invalidateSheetContextCache();
  invalidateMasterEngineCache(clientRow.client_name, "client");
  return { clientName: clientRow.client_name, stage2WriteMode: cleanMode };
}

/**
 * Admin toggle for a tenant's Phase 10 Stage 1 `stage1_read_mode`
 * (`'legacy_grid' | 'shadow_entity' | 'pure_entity'`).
 */
export async function setClientStage1ReadMode(clientName, targetMode, { supabase: sbOverride = null } = {}) {
  const cleanMode = String(targetMode || "legacy_grid").trim().toLowerCase();
  if (!VALID_STAGE1_READ_MODES.has(cleanMode)) {
    throw new Error(
      `Invalid stage1_read_mode "${targetMode}". Expected "legacy_grid", "shadow_entity", or "pure_entity".`
    );
  }
  const supabase = sbOverride || getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase is not configured.");

  const { data: clientRow, error } = await supabase
    .from("clients")
    .select("id, client_name, metadata")
    .eq("client_name", clientName)
    .maybeSingle();
  if (error || !clientRow) throw new Error(`Client "${clientName}" not found.`);

  const nextMeta = {
    ...(clientRow.metadata && typeof clientRow.metadata === "object" ? clientRow.metadata : {}),
    stage1_read_mode: cleanMode,
  };

  const { error: upErr } = await supabase
    .from("clients")
    .update({ metadata: nextMeta })
    .eq("id", clientRow.id);
  if (upErr) throw new Error(`Failed updating stage1_read_mode for "${clientRow.client_name}": ${upErr.message}`);

  invalidateSheetContextCache();
  invalidateMasterEngineCache(clientRow.client_name, "client");
  return { clientName: clientRow.client_name, stage1ReadMode: cleanMode };
}

export async function getAllCachedSupabaseSheetContexts() {
  await resolveSupabaseSheetContext({ clientName: "__warmup__" }).catch(() => null);
  const seen = new Set();
  const out = [];
  for (const entry of _sheetContextCache.byClientName?.values() || []) {
    if (!entry) continue;
    const dedupeKey = entry.clientId || String(entry.clientName || "").toLowerCase();
    if (!dedupeKey || seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    out.push(entry);
  }
  return out;
}

export let _useClientRoleFallback = false;

export function findLastActiveClientJobRow_(values, minDefault = 50) {
  if (!Array.isArray(values)) return minDefault;
  let last = 1;
  for (let r = 1; r < values.length; r++) {
    const row = values[r];
    if (!Array.isArray(row)) continue;
    if (
      (row[0] !== "" && row[0] !== null && row[0] !== undefined) ||
      (row[1] !== "" && row[1] !== null && row[1] !== undefined) ||
      (row[17] !== "" && row[17] !== null && row[17] !== undefined && row[17] !== 0) ||
      (row[32] !== "" && row[32] !== null && row[32] !== undefined && row[32] !== 0) ||
      (row[35] !== "" && row[35] !== null && row[35] !== undefined) ||
      (row[41] !== "" && row[41] !== null && row[41] !== undefined && row[41] !== 0) ||
      (row[48] !== "" && row[48] !== null && row[48] !== undefined && row[48] !== 0) ||
      (row[55] !== "" && row[55] !== null && row[55] !== undefined && row[55] !== 0)
    ) {
      last = r;
    }
  }
  return Math.max(last, minDefault);
}

const FORMULA_TOKEN_SHIFT_RE_ = /"(?:""|[^"])*"|'(?:''|[^'])*'!|[A-Za-z0-9_]+!|(?<![A-Za-z0-9_])(\$?[A-Za-z]{1,3})(\$?)(\d+)(?![0-9(])/g;

const FORMULA_COL_TOKEN_SHIFT_RE_ =
  /"(?:""|[^"])*"|'(?:''|[^'])*'!|[A-Za-z0-9_]+!|(?<![A-Za-z0-9_$])(\$?)([A-Za-z]{1,3})(\$?\d+)(?![A-Za-z0-9_(])/g;

// Matches same-sheet cell references only (skipping string literals and CrossSheet!A1:B2 references)
export const SAME_SHEET_FORMULA_REF_RE_ =
  /"(?:""|[^"])*"|((?:'(?:''|[^'])*'|[A-Za-z0-9_]+)!\$?[A-Za-z]{1,3}\$?\d+(?::\$?[A-Za-z]{1,3}\$?\d+)?)|(?<![A-Za-z0-9_$'!])(\$?[A-Za-z]{1,3})(\$?)(\d+)(?![0-9(])/g;

function shiftFormulaRowByDelta_(formula, delta) {
  if (!formula || typeof formula !== "string" || !formula.startsWith("=") || delta === 0) return formula;
  return formula.replace(FORMULA_TOKEN_SHIFT_RE_, (match, colPart, dollarRow, rowStr) => {
    if (!colPart) return match; // Skip quoted string literals and sheet prefixes
    if (dollarRow === "$") return match;
    if (/^PL$/i.test(colPart)) return match;
    const rNum = parseInt(rowStr, 10);
    return `${colPart}${Math.max(1, rNum + delta)}`;
  });
}

function colLettersToNumber_(letters) {
  let num = 0;
  const upper = String(letters || "").toUpperCase();
  for (let i = 0; i < upper.length; i++) {
    num = num * 26 + (upper.charCodeAt(i) - 64);
  }
  return num;
}

function colNumberToLetters_(num) {
  let n = Math.max(1, Math.trunc(Number(num) || 1));
  let out = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

export function shiftFormulaColByDelta_(formula, colDelta) {
  if (!formula || typeof formula !== "string" || !formula.startsWith("=") || colDelta === 0) return formula;
  return formula.replace(FORMULA_COL_TOKEN_SHIFT_RE_, (match, colAbs, colLetters, rowPart) => {
    if (!colLetters) return match; // Skip quoted string literals and sheet prefixes
    if (colAbs === "$") return match;
    if (/^PL$/i.test(colLetters)) return match;
    const isLower = colLetters === colLetters.toLowerCase();
    const curColNum = colLettersToNumber_(colLetters);
    if (curColNum < 1 || curColNum > 18278) return match;
    const nextColNum = curColNum + colDelta;
    if (nextColNum < 1 || nextColNum > 18278) return match;
    const shifted = colNumberToLetters_(nextColNum);
    return `${isLower ? shifted.toLowerCase() : shifted}${rowPart}`;
  });
}

export function shiftRelativeRowsAboveThreshold_(formula, minRow1Inclusive, delta) {
  if (!formula || typeof formula !== "string" || !formula.startsWith("=") || delta === 0) return formula;
  return formula.replace(SAME_SHEET_FORMULA_REF_RE_, (match, crossSheetRef, colPart, dollarRow, rowStr) => {
    if (crossSheetRef || !colPart) return match; // Skip quoted string literals and cross-sheet refs
    if (dollarRow === "$") return match;
    if (/^PL$/i.test(colPart)) return match;
    const rNum = parseInt(rowStr, 10);
    if (rNum < minRow1Inclusive) return match;
    return `${colPart}${Math.max(1, rNum + delta)}`;
  });
}

function buildCompiledRowFormulaShifter_(tplFormRow) {
  const descriptors = new Array(tplFormRow.length);
  for (let c = 0; c < tplFormRow.length; c++) {
    const cell = tplFormRow[c];
    if (typeof cell !== "string" || !cell.startsWith("=")) {
      descriptors[c] = null;
      continue;
    }
    const parts = [];
    const baseRows = [];
    let lastIdx = 0;
    FORMULA_TOKEN_SHIFT_RE_.lastIndex = 0;
    let m;
    while ((m = FORMULA_TOKEN_SHIFT_RE_.exec(cell)) !== null) {
      const colPart = m[1];
      if (!colPart || m[2] === "$" || /^PL$/i.test(colPart)) continue;
      parts.push(cell.slice(lastIdx, m.index) + colPart);
      baseRows.push(parseInt(m[3], 10));
      lastIdx = m.index + m[0].length;
    }
    if (baseRows.length === 0) {
      descriptors[c] = null;
    } else {
      parts.push(cell.slice(lastIdx));
      descriptors[c] = { parts, baseRows };
    }
  }
  return descriptors;
}

function applyCompiledRowFormulaShifter_(tplFormRow, descriptors, delta) {
  if (delta === 0) return [...tplFormRow];
  const out = [...tplFormRow];
  for (let c = 0; c < descriptors.length; c++) {
    const desc = descriptors[c];
    if (!desc) continue;
    const { parts, baseRows } = desc;
    let s = parts[0];
    for (let i = 0; i < baseRows.length; i++) {
      s += Math.max(1, baseRows[i] + delta) + parts[i + 1];
    }
    out[c] = s;
  }
  return out;
}

export function trimTrailingEmptyCells_(row) {
  if (!Array.isArray(row) || row.length === 0) return [];
  let end = row.length;
  while (end > 0) {
    const v = row[end - 1];
    if (v !== "" && v !== null && v !== undefined) break;
    end--;
  }
  const out = new Array(end);
  for (let i = 0; i < end; i++) {
    const v = row[i];
    out[i] = v === null || v === undefined ? "" : v;
  }
  return out;
}

export function compactFormulasGrid2D_(fGrid, { hasSkippedMiddleRows = false } = {}) {
  if (!Array.isArray(fGrid) || fGrid.length === 0) return [];
  const fullOnlyFormulas = [];
  const out = [];
  for (let r = 0; r < fGrid.length; r++) {
    const row = Array.isArray(fGrid[r]) ? fGrid[r] : [];
    const fullRow = [];
    const compactRow = [];
    const isTailAfterSkip = hasSkippedMiddleRows && r === fGrid.length - 1;
    const prevFullRow = r > 0 && !isTailAfterSkip ? fullOnlyFormulas[r - 1] : null;
    const prevBlockRow = r >= 77 && !isTailAfterSkip ? fullOnlyFormulas[r - 77] : null;
    for (let c = 0; c < row.length; c++) {
      const cell = row[c];
      if (typeof cell === "string" && cell.startsWith("=")) {
        fullRow[c] = cell;
        if (prevFullRow && typeof prevFullRow[c] === "string" && prevFullRow[c].startsWith("=")) {
          if (shiftFormulaRowByDelta_(prevFullRow[c], 1) === cell) {
            compactRow[c] = "^";
            continue;
          }
        }
        if (prevBlockRow && typeof prevBlockRow[c] === "string" && prevBlockRow[c].startsWith("=")) {
          if (shiftFormulaRowByDelta_(prevBlockRow[c], 77) === cell) {
            compactRow[c] = "^77";
            continue;
          }
        }
        compactRow[c] = cell;
      } else {
        fullRow[c] = "";
        compactRow[c] = "";
      }
    }
    fullOnlyFormulas.push(fullRow);
    out.push(trimTrailingEmptyCells_(compactRow));
  }
  return out;
}

export function isBlueprintV2FormulasPayload(storedForms) {
  return (
    Array.isArray(storedForms) &&
    storedForms[0] === "__BP_V2__" &&
    Boolean(storedForms[1]) &&
    typeof storedForms[1] === "object"
  );
}

export function compactFormulasGridV2_(fGrid, { hasSkippedMiddleRows = false } = {}) {
  const rowsArr = Array.isArray(fGrid) ? fGrid : [];
  const rowCount = rowsArr.length;
  let colCount = 0;
  for (let r = 0; r < rowCount; r++) {
    const len = Array.isArray(rowsArr[r]) ? rowsArr[r].length : 0;
    if (len > colCount) colCount = len;
  }
  const fullOnlyFormulas = [];
  const lits = [];
  const b77 = [];
  const openVRunByCol = new Map();
  const vRuns = [];
  const hRuns = [];

  for (let r = 0; r < rowCount; r++) {
    const row = Array.isArray(rowsArr[r]) ? rowsArr[r] : [];
    const fullRow = new Array(row.length).fill("");
    const isTailAfterSkip = hasSkippedMiddleRows && r === rowCount - 1;
    const prevFullRow = r > 0 && !isTailAfterSkip ? fullOnlyFormulas[r - 1] : null;
    const prevBlockRow = r >= 77 && !isTailAfterSkip ? fullOnlyFormulas[r - 77] : null;
    let activeHRun = null;

    const flushHRun = () => {
      if (activeHRun) {
        hRuns.push(activeHRun);
        activeHRun = null;
      }
    };

    for (let c = 0; c < row.length; c++) {
      const cell = row[c];
      if (typeof cell !== "string" || !cell.startsWith("=")) {
        flushHRun();
        const openV = openVRunByCol.get(c);
        if (openV) {
          vRuns.push(openV);
          openVRunByCol.delete(c);
        }
        continue;
      }
      fullRow[c] = cell;

      if (prevFullRow && typeof prevFullRow[c] === "string" && prevFullRow[c].startsWith("=")) {
        if (shiftFormulaRowByDelta_(prevFullRow[c], 1) === cell) {
          flushHRun();
          const openV = openVRunByCol.get(c);
          if (openV && openV[2] === r - 1) {
            openV[2] = r;
          } else {
            if (openV) vRuns.push(openV);
            openVRunByCol.set(c, [c, r, r]);
          }
          continue;
        }
      }

      const openV = openVRunByCol.get(c);
      if (openV) {
        vRuns.push(openV);
        openVRunByCol.delete(c);
      }

      if (prevBlockRow && typeof prevBlockRow[c] === "string" && prevBlockRow[c].startsWith("=")) {
        if (shiftFormulaRowByDelta_(prevBlockRow[c], 77) === cell) {
          flushHRun();
          b77.push([r, c]);
          continue;
        }
      }

      if (c > 0 && typeof fullRow[c - 1] === "string" && fullRow[c - 1].startsWith("=")) {
        if (shiftFormulaColByDelta_(fullRow[c - 1], 1) === cell) {
          if (activeHRun && activeHRun[2] === c - 1) {
            activeHRun[2] = c;
          } else {
            flushHRun();
            activeHRun = [r, c, c];
          }
          continue;
        }
      }

      flushHRun();
      lits.push([r, c, cell]);
    }
    flushHRun();
    fullOnlyFormulas.push(fullRow);
  }

  for (const openV of openVRunByCol.values()) {
    vRuns.push(openV);
  }
  vRuns.sort((a, b) => a[1] - b[1] || a[0] - b[0]);

  return [
    "__BP_V2__",
    {
      rows: rowCount,
      cols: colCount,
      lits,
      vRuns,
      hRuns,
      b77,
    },
  ];
}

export function expandFormulasGridV2_(storedForms, storedVals, minCols = 0, tabName = "") {
  const payload = storedForms[1] || {};
  const declaredRows = Math.max(0, Math.trunc(Number(payload.rows) || 0));
  const rowCount = Math.max(declaredRows, Array.isArray(storedVals) ? storedVals.length : 0);
  const declaredCols = Math.max(0, Math.trunc(Number(payload.cols) || 0));
  const isCalcsSpillTab = tabName === "ConfCalcs" || tabName === "PipeCalcs";

  const litsByRow = new Map();
  for (const item of Array.isArray(payload.lits) ? payload.lits : []) {
    if (!Array.isArray(item) || item.length < 3) continue;
    const [r, c, f] = item;
    let map = litsByRow.get(r);
    if (!map) {
      map = new Map();
      litsByRow.set(r, map);
    }
    map.set(c, f);
  }

  const b77ByRow = new Map();
  for (const item of Array.isArray(payload.b77) ? payload.b77 : []) {
    if (!Array.isArray(item) || item.length < 2) continue;
    const [r, c] = item;
    let set = b77ByRow.get(r);
    if (!set) {
      set = new Set();
      b77ByRow.set(r, set);
    }
    set.add(c);
  }

  const vColsByRow = new Map();
  for (const run of Array.isArray(payload.vRuns) ? payload.vRuns : []) {
    if (!Array.isArray(run) || run.length < 3) continue;
    const [c, startR, endR] = run;
    for (let r = startR; r <= endR; r++) {
      let set = vColsByRow.get(r);
      if (!set) {
        set = new Set();
        vColsByRow.set(r, set);
      }
      set.add(c);
    }
  }

  const hColsByRow = new Map();
  for (const run of Array.isArray(payload.hRuns) ? payload.hRuns : []) {
    if (!Array.isArray(run) || run.length < 3) continue;
    const [r, startC, endC] = run;
    let set = hColsByRow.get(r);
    if (!set) {
      set = new Set();
      hColsByRow.set(r, set);
    }
    for (let c = startC; c <= endC; c++) {
      set.add(c);
    }
  }

  const fullOnlyFormulas = [];
  const out = [];
  for (let r = 0; r < rowCount; r++) {
    const vRow = Array.isArray(storedVals?.[r]) ? storedVals[r] : [];
    const rowLits = litsByRow.get(r);
    const rowV = vColsByRow.get(r);
    const rowH = hColsByRow.get(r);
    const rowB77 = b77ByRow.get(r);
    let maxRowCol = Math.max(vRow.length, declaredCols, r === 0 ? minCols : 0);
    if (rowLits) {
      for (const c of rowLits.keys()) if (c + 1 > maxRowCol) maxRowCol = c + 1;
    }
    if (rowV) {
      for (const c of rowV) if (c + 1 > maxRowCol) maxRowCol = c + 1;
    }
    if (rowH) {
      for (const c of rowH) if (c + 1 > maxRowCol) maxRowCol = c + 1;
    }
    if (rowB77) {
      for (const c of rowB77) if (c + 1 > maxRowCol) maxRowCol = c + 1;
    }

    const fullRow = new Array(maxRowCol).fill("");
    const outRow = new Array(maxRowCol).fill("");
    const prevFullRow = r > 0 ? fullOnlyFormulas[r - 1] : null;
    const prevBlockRow = r >= 77 ? fullOnlyFormulas[r - 77] : null;

    for (let c = 0; c < maxRowCol; c++) {
      let resolvedFormula = "";
      if (rowLits && rowLits.has(c)) {
        resolvedFormula = rowLits.get(c) || "";
      } else if (rowV && rowV.has(c) && prevFullRow && prevFullRow[c]) {
        resolvedFormula = shiftFormulaRowByDelta_(prevFullRow[c], 1);
      } else if (rowB77 && rowB77.has(c) && prevBlockRow && prevBlockRow[c]) {
        resolvedFormula = shiftFormulaRowByDelta_(prevBlockRow[c], 77);
      } else if (rowH && rowH.has(c) && c > 0 && fullRow[c - 1]) {
        resolvedFormula = shiftFormulaColByDelta_(fullRow[c - 1], 1);
      }

      if (isCalcsSpillTab && c < 108 && !(r === 0 && c === 0)) {
        resolvedFormula = "";
      }
      fullRow[c] = resolvedFormula;
      const safeValFallback =
        typeof vRow[c] === "string" && vRow[c].startsWith("=") ? "" : (vRow[c] ?? "");
      outRow[c] = resolvedFormula || safeValFallback;
    }
    fullOnlyFormulas.push(fullRow);
    out.push(outRow);
  }
  return out;
}

export function expandFormulasGrid2D_(storedForms, storedVals, minCols = 0, tabName = "") {
  if (isBlueprintV2FormulasPayload(storedForms)) {
    return expandFormulasGridV2_(storedForms, storedVals, minCols, tabName);
  }
  const rowCount = Math.max(
    Array.isArray(storedForms) ? storedForms.length : 0,
    Array.isArray(storedVals) ? storedVals.length : 0
  );
  const isCalcsSpillTab = tabName === "ConfCalcs" || tabName === "PipeCalcs";
  const fullOnlyFormulas = [];
  const out = [];
  for (let r = 0; r < rowCount; r++) {
    const fRow = Array.isArray(storedForms?.[r]) ? storedForms[r] : [];
    const vRow = Array.isArray(storedVals?.[r]) ? storedVals[r] : [];
    const colCount = Math.max(fRow.length, vRow.length, r === 0 ? minCols : 0);
    const fullRow = new Array(colCount);
    const outRow = new Array(colCount);
    const prevFullRow = r > 0 ? fullOnlyFormulas[r - 1] : null;
    const prevBlockRow = r >= 77 ? fullOnlyFormulas[r - 77] : null;
    for (let c = 0; c < colCount; c++) {
      const token = fRow[c];
      let resolvedFormula = "";
      if (token === "^" && prevFullRow && prevFullRow[c]) {
        resolvedFormula = shiftFormulaRowByDelta_(prevFullRow[c], 1);
      } else if (token === "^77" && prevBlockRow && prevBlockRow[c]) {
        resolvedFormula = shiftFormulaRowByDelta_(prevBlockRow[c], 77);
      } else if (typeof token === "string" && token.startsWith("=")) {
        resolvedFormula = token;
      }
      // ConfCalcs/PipeCalcs cols A:DD (0..107) other than A1 are owned by the A1 spill formula; strip stray cell formulas
      if (isCalcsSpillTab && c < 108 && !(r === 0 && c === 0)) {
        resolvedFormula = "";
      }
      fullRow[c] = resolvedFormula;
      outRow[c] = resolvedFormula || (vRow[c] ?? "");
      // Never promote a formula-like string ("=...") from base_values_grid into formulas_grid
      const safeValFallback =
        typeof vRow[c] === "string" && vRow[c].startsWith("=") ? "" : (vRow[c] ?? "");
      outRow[c] = resolvedFormula || safeValFallback;
    }
    fullOnlyFormulas.push(fullRow);
    out.push(outRow);
  }
  return out;
}

export function trimMasterCalcsGrid_(rawRows) {
  const compacted = compactGrid2D(rawRows);
  if (compacted.length <= 130) return compacted;
  let lastActive = 119;
  const checkCols = [0, 1, 17, 32, 35, 37, 41, 48, 55, 76, 83, 90];
  const isAct = (v) => v !== "" && v !== null && v !== undefined && v !== 0 && v !== "0" && v !== false;
  for (let r = compacted.length - 1; r >= 120; r--) {
    const row = compacted[r];
    if (!Array.isArray(row)) continue;
    if (checkCols.some((c) => isAct(row[c]))) {
      lastActive = r;
      break;
    }
  }
  const keepCount = Math.min(compacted.length, lastActive + 11);
  return compactGrid2D(compacted.slice(0, keepCount));
}

function findLastActiveJobRowFromFormulas_(fGrid, minDefault = 295) {
  if (!Array.isArray(fGrid)) return minDefault;
  let last = 1;
  const scanMax = Math.min(fGrid.length - 1, 5050);
  for (let r = 1; r <= scanMax; r++) {
    const row = fGrid[r];
    if (!Array.isArray(row)) continue;
    if (row.some((c) => typeof c === "string" && c.startsWith("="))) {
      last = r;
    }
  }
  return Math.max(last, minDefault);
}

export function compactClientTabForStorage_(
  tabName,
  valuesGrid,
  formulasGrid,
  notesGrid,
  { useV2Formulas = false, compactMeta = null } = {}
) {
  const cleanNotes = { ...(notesGrid || {}) };
  delete cleanNotes.__formulas_grid;
  delete cleanNotes.__compact_meta;

  const vGrid = Array.isArray(valuesGrid) ? valuesGrid : [];
  let fGrid = Array.isArray(formulasGrid) && formulasGrid.length > 0 ? formulasGrid : vGrid;
  const effectiveTotalRows = Math.max(
    vGrid.length,
    fGrid.length,
    Number(compactMeta?.totalRows) || 0
  );
  const compactFormFn = useV2Formulas ? compactFormulasGridV2_ : compactFormulasGrid2D_;

  if (tabName === "ConfCalcs" || tabName === "PipeCalcs") {
    // Strip any stray formulas inside A2:DD (c < 108, excluding A1) so the A1 spill formula cannot be blocked by #REF!
    fGrid = fGrid.map((row, r) => {
      if (!Array.isArray(row)) return row;
      let changed = false;
      const limit = Math.min(row.length, 108);
      for (let c = 0; c < limit; c++) {
        if (r === 0 && c === 0) continue;
        if (typeof row[c] === "string" && row[c].startsWith("=")) {
          changed = true;
          break;
        }
      }
      if (!changed) return row;
      const copy = [...row];
      for (let c = 0; c < limit; c++) {
        if (r === 0 && c === 0) continue;
        if (typeof copy[c] === "string" && copy[c].startsWith("=")) copy[c] = "";
      }
      return copy;
    });
  }

  if (
    (tabName === "Confirmed" || tabName === "ConfCalcs" || tabName === "Pipeline" || tabName === "PipeCalcs") &&
    effectiveTotalRows > 350
  ) {
    const minDef = tabName === "Confirmed" || tabName === "ConfCalcs" ? 295 : 105;
    const activeRow =
      vGrid.length > minDef
        ? findLastActiveClientJobRow_(vGrid, minDef)
        : findLastActiveJobRowFromFormulas_(fGrid, minDef);
    const templateRowIdx =
      Number.isInteger(compactMeta?.templateRowIdx) && compactMeta.templateRowIdx >= 2
        ? Math.min(effectiveTotalRows - 2, compactMeta.templateRowIdx)
        : Math.min(effectiveTotalRows - 2, activeRow + 2);
    if (effectiveTotalRows > templateRowIdx + 3) {
      const compactVals =
        vGrid.length === 0
          ? []
          : [...vGrid.slice(0, Math.min(vGrid.length, templateRowIdx + 1)), ...(vGrid.length > templateRowIdx + 1 ? [vGrid[vGrid.length - 1] || []] : [])].map((r) =>
            trimTrailingEmptyCells_(r)
          );
      const rawCompactForms =
        fGrid.length > templateRowIdx + 1
          ? [...fGrid.slice(0, templateRowIdx + 1), fGrid[fGrid.length - 1] || []]
          : fGrid;
      const compactForms = compactFormFn(rawCompactForms, { hasSkippedMiddleRows: true });
      cleanNotes.__compact_meta = {
        totalRows: effectiveTotalRows,
        templateRowIdx,
      };
      return { storedValues: compactVals, storedFormulas: compactForms, storedNotes: cleanNotes, totalRows: effectiveTotalRows };
    }
  }

  const compactVals = vGrid.map((r) => trimTrailingEmptyCells_(r));
  const storedFormulas = compactFormFn(fGrid);
  return { storedValues: compactVals, storedFormulas, storedNotes: cleanNotes, totalRows: effectiveTotalRows };
}

export function expandClientTabFromStorage_(data, tabName, { valuesOnly = false } = {}) {
  const hadNotesGridFromDb = Boolean(data.notes_grid && typeof data.notes_grid === "object");
  const rawNotes = hadNotesGridFromDb ? { ...data.notes_grid } : {};
  const hasLegacyEmbeddedFormulas = Array.isArray(rawNotes.__formulas_grid);
  const hasDbFormulasCol = Array.isArray(data.formulas_grid) && data.formulas_grid.length > 0;
  const storedVals = Array.isArray(data.values_grid) ? data.values_grid : [];
  const minCols = Math.min(Math.max(0, Number(data.col_count) || 0), 600);
  let meta = rawNotes.__compact_meta;
  if (
    !meta &&
    data.row_count > storedVals.length &&
    storedVals.length >= 2 &&
    (tabName === "Confirmed" || tabName === "ConfCalcs" || tabName === "Pipeline" || tabName === "PipeCalcs")
  ) {
    meta = { totalRows: data.row_count, templateRowIdx: storedVals.length - 2 };
  }
  const storedForms = !valuesOnly
    ? (hasDbFormulasCol
      ? data.formulas_grid
      : hasLegacyEmbeddedFormulas
        ? rawNotes.__formulas_grid
        : storedVals)
    : null;

  delete rawNotes.__formulas_grid;
  delete rawNotes.__compact_meta;

  const rawDbNotesJson = !hasLegacyEmbeddedFormulas && hadNotesGridFromDb ? JSON.stringify(rawNotes) : null;
  const rawDbFormulasJson = !valuesOnly && hasDbFormulasCol ? JSON.stringify(data.formulas_grid) : null;
  const hasMigratedFormulasCol = !hasLegacyEmbeddedFormulas && (hasDbFormulasCol || storedVals.length === 0);

  const compactFormRowCount = isBlueprintV2FormulasPayload(storedForms)
    ? Math.max(0, Math.trunc(Number(storedForms[1]?.rows) || 0))
    : Array.isArray(storedForms)
      ? storedForms.length
      : 0;
  const compactSourceRowCount = valuesOnly
    ? Math.max(storedVals.length, Math.trunc(Number(meta?.templateRowIdx) || 0) + 2)
    : Math.max(storedVals.length, compactFormRowCount);

  if (
    meta &&
    meta.totalRows > Math.max(storedVals.length, compactFormRowCount) &&
    (storedVals.length >= 2 || compactFormRowCount >= 2 || (meta.templateRowIdx >= 2 && storedVals.length === 0))
  ) {
    const totalRows = Math.min(Math.max(0, Math.trunc(Number(meta.totalRows) || 0)), 50000);
    const upperBoundIdx = !valuesOnly && compactFormRowCount > 0
      ? compactFormRowCount - 1
      : Math.max(storedVals.length - 1, Math.trunc(Number(meta.templateRowIdx) || 0));
    const templateRowIdx = Math.max(0, Math.min(upperBoundIdx, Math.trunc(Number(meta.templateRowIdx) || 0)));
    const uncompactedForms = valuesOnly ? null : expandFormulasGrid2D_(storedForms, storedVals, minCols, tabName);
    const expandedVals = [];
    const expandedForms = valuesOnly ? expandedVals : [];
    const tplValRow = storedVals.length > templateRowIdx && Array.isArray(storedVals[templateRowIdx])
      ? storedVals[templateRowIdx]
      : [];
    const tplFormRow = uncompactedForms ? (uncompactedForms[templateRowIdx] || []) : null;
    const tplFormulaShifter = !valuesOnly && tplFormRow ? buildCompiledRowFormulaShifter_(tplFormRow) : null;
    const tailValRow = storedVals.length > templateRowIdx + 1 && Array.isArray(storedVals[storedVals.length - 1])
      ? storedVals[storedVals.length - 1]
      : [];
    const tailFormRow = uncompactedForms ? (uncompactedForms[uncompactedForms.length - 1] || []) : null;

    for (let r = 0; r <= templateRowIdx; r++) {
      const rowCopy = Array.isArray(storedVals[r]) ? [...storedVals[r]] : [];
      if (r === 0 && minCols > rowCopy.length && storedVals.length > 0) {
        while (rowCopy.length < minCols) rowCopy.push("");
      }
      expandedVals.push(rowCopy);
      if (!valuesOnly) {
        expandedForms.push(Array.isArray(uncompactedForms[r]) ? [...uncompactedForms[r]] : []);
      }
    }
    for (let r = templateRowIdx + 1; r < totalRows - 1; r++) {
      expandedVals.push([...tplValRow]);
      if (!valuesOnly) {
        expandedForms.push(
          tplFormRow ? applyCompiledRowFormulaShifter_(tplFormRow, tplFormulaShifter, r - templateRowIdx) : []
        );
      }
    }
    expandedVals.push([...tailValRow]);
    if (!valuesOnly) {
      expandedForms.push([...tailFormRow]);
    }

    data.values_grid = expandedVals;
    data.formulas_grid = expandedForms;
    data.notes_grid = rawNotes;
    data.tab_name = tabName;
    data.sheet_role = "client";
    data._storedTemplateRowIdx = templateRowIdx;
    data._hasMigratedFormulasCol = hasMigratedFormulasCol;
    data._notesLoaded = hadNotesGridFromDb;
    if (rawDbNotesJson) {
      data._dbNotesJson = rawDbNotesJson;
    }
    if (rawDbFormulasJson) {
      data._dbFormulasJson = rawDbFormulasJson;
    }
    return data;
  }

  const expandedVals = storedVals.map((r, rIdx) => {
    const copy = Array.isArray(r) ? [...r] : [];
    if (rIdx === 0 && minCols > copy.length) {
      while (copy.length < minCols) copy.push("");
    }
    return copy;
  });
  const expandedForms = valuesOnly ? expandedVals : expandFormulasGrid2D_(storedForms, expandedVals, minCols, tabName);

  data.values_grid = expandedVals;
  data.formulas_grid = expandedForms;
  data.notes_grid = rawNotes;
  data.tab_name = tabName;
  data.sheet_role = "client";
  data._hasMigratedFormulasCol = hasMigratedFormulasCol;
  data._notesLoaded = hadNotesGridFromDb;
  if (rawDbNotesJson) {
    data._dbNotesJson = rawDbNotesJson;
  }
  if (rawDbFormulasJson) {
    data._dbFormulasJson = rawDbFormulasJson;
  }
  return data;
}

export const _inFlightGridLoads = new Map();

export function doesCachedClientRecordSatisfy_(rec, { valuesOnly = false, includeNotes = false } = {}) {
  return Boolean(rec && (!rec._valuesOnlyLoaded || valuesOnly) && (!valuesOnly || !includeNotes || rec._notesLoaded !== false));
}

export function shouldStoreClientRecordInCache_(existingEntry, { valuesOnly = false, includeNotes = false } = {}) {
  if (!existingEntry || existingEntry.expiresAt <= Date.now()) return true;
  if (!valuesOnly) return true;
  if (includeNotes) return Boolean(existingEntry.record?._valuesOnlyLoaded);
  return Boolean(existingEntry.record?._valuesOnlyLoaded && existingEntry.record?._notesLoaded === false);
}

export const NATIVE_CONNECTOR_BYPASS_GRID_TABS = new Set([
  "InvFromApp",
  "RevFromApp",
  "JnlsFromApp",
  "PLFromApp",
  "Year0PLFromApp",
  "DataFromCRM",
  "DataFromTime",
  "ProjectsFromTime",
  "CRMGoogleBridge",
  "CRMExcelBridge",
  "CRMExcelCopy",
  "GasScriptProps",
]);

export const EAGER_FULL_LOAD_CLIENT_TABS = new Set([
  "Confirmed",
  "Pipeline",
  "Outgoings",
  "OutgNotes",
  "Salaries",
  "NBtoFind",
  "Budget",
  "Cash",
  "KeyInfo",
]);

export async function getOrLoadVirtualTabGrid_(ctx, sheetRole, tabName, rawSheetsApi = null, options = {}) {
  const eagerFullClientLoad =
    sheetRole === "client" && ctx?.clientComputeMode === "native" && EAGER_FULL_LOAD_CLIENT_TABS.has(tabName);
  const valuesOnly = eagerFullClientLoad ? false : Boolean(options?.valuesOnly);
  const includeNotes = eagerFullClientLoad ? true : Boolean(options?.includeNotes);
  const skipNativeMasterCompRecompute = Boolean(options?.skipNativeMasterCompRecompute);
  const supabase = getSupabaseAdmin();
  if (!supabase) return { values_grid: [], formulas_grid: [], notes_grid: {} };

  const cacheKey = `${ctx.clientName.toLowerCase()}::${sheetRole}::${tabName}`;
  const cached = _gridMemoryCache.get(cacheKey);
  if (
    cached &&
    cached.expiresAt > Date.now() &&
    (sheetRole !== "client" || doesCachedClientRecordSatisfy_(cached.record, { valuesOnly, includeNotes }))
  ) {
    return cached.record;
  }

  // Coalesce concurrent requests for the same tab
  if (!skipNativeMasterCompRecompute) {
    const fullInFlight = _inFlightGridLoads.get(cacheKey);
    if (fullInFlight) {
      return fullInFlight;
    }
  }
  const notesInFlightKey = `${cacheKey}::vn`;
  if (!skipNativeMasterCompRecompute && valuesOnly && !includeNotes && _inFlightGridLoads.has(notesInFlightKey)) {
    return _inFlightGridLoads.get(notesInFlightKey);
  }
  const baseInFlightKey = !valuesOnly ? cacheKey : includeNotes ? notesInFlightKey : `${cacheKey}::vo`;
  const inFlightKey = skipNativeMasterCompRecompute ? `${baseInFlightKey}::norecomp` : baseInFlightKey;
  if (_inFlightGridLoads.has(inFlightKey)) {
    return _inFlightGridLoads.get(inFlightKey);
  }

  const loadPromise = (async () => {
    let data = null;
    let error = null;
    const revBeforeLoadPromise = getCrossInstanceTabRevision_(ctx.clientName, sheetRole, tabName);

    if (sheetRole === "client" && ctx.clientComputeMode === "native") {
      try {
        const effectiveIncludeNotes = !valuesOnly || includeNotes;
        const { loadNativeClientTabRecord } = await import("./nativeClientCalcService.js");
        const [revBeforeLoad, relRec] = await Promise.all([
          revBeforeLoadPromise,
          loadNativeClientTabRecord(ctx, tabName, {
            source: "db",
            valuesOnly,
            includeNotes: effectiveIncludeNotes,
          }),
        ]);
        if (relRec && Array.isArray(relRec.values_grid) && relRec.values_grid.length > 0) {
          const recOut = {
            client_id: ctx.clientId,
            client_name: ctx.clientName,
            sheet_role: "client",
            tab_name: tabName,
            ...relRec,
            _valuesOnlyLoaded: valuesOnly,
            _notesLoaded: effectiveIncludeNotes,
            _crossInstanceRev: revBeforeLoad,
          };
          const existing = _gridMemoryCache.get(cacheKey);
          if (shouldStoreClientRecordInCache_(existing, { valuesOnly, includeNotes: effectiveIncludeNotes })) {
            setGridMemoryCache_(cacheKey, recOut);
          }
          return recOut;
        }
      } catch (natErr) {
        console.warn(`[masterEngineService] Native client tab load fallback (${ctx.clientName}/${tabName}):`, natErr?.message);
        if (ctx.gridStorageRetired) throw natErr;
      }
    }

    const revBeforeLoad = await revBeforeLoadPromise;

    if (sheetRole === "master" && ctx.masterComputeMode === "native") {
      try {
        const {
          MASTER_COMP_TYPE_BY_TAB,
          loadMasterContextTabFromConfig,
          loadPersistedOrEvaluateMasterComparisonTab,
        } = await import("./nativeMasterComparisonService.js");
        if (tabName === "KeyInfo" || tabName === "DataChgAlert" || tabName === "PLAdds") {
          const ctxGrid = await loadMasterContextTabFromConfig(ctx, tabName);
          if (Array.isArray(ctxGrid) && ctxGrid.length > 0) {
            const recOut = {
              client_id: ctx.clientId,
              client_name: ctx.clientName,
              sheet_role: "master",
              tab_name: tabName,
              values_grid: ctxGrid,
              formulas_grid: ctxGrid,
              notes_grid: {},
              row_count: ctxGrid.length,
              col_count: ctxGrid.reduce((m, r) => Math.max(m, Array.isArray(r) ? r.length : 0), 0),
              updated_at: new Date().toISOString(),
              _crossInstanceRev: revBeforeLoad,
            };
            setGridMemoryCache_(cacheKey, recOut);
            return recOut;
          }
        } else if (Object.prototype.hasOwnProperty.call(MASTER_COMP_TYPE_BY_TAB, tabName)) {
          const compGrid = await loadPersistedOrEvaluateMasterComparisonTab(ctx, tabName, {
            allowRecompute: !skipNativeMasterCompRecompute,
          });
          if (Array.isArray(compGrid)) {
            const recOut = {
              client_id: ctx.clientId,
              client_name: ctx.clientName,
              sheet_role: "master",
              tab_name: tabName,
              values_grid: compGrid,
              formulas_grid: compGrid,
              notes_grid: {},
              row_count: compGrid.length,
              col_count: compGrid.reduce((m, r) => Math.max(m, Array.isArray(r) ? r.length : 0), 0),
              updated_at: new Date().toISOString(),
              _crossInstanceRev: revBeforeLoad,
            };
            if (!skipNativeMasterCompRecompute) {
              setGridMemoryCache_(cacheKey, recOut);
            }
            return recOut;
          }
        }
      } catch (natMasterErr) {
        console.warn(`[masterEngineService] Native master tab load fallback (${ctx.clientName}/${tabName}):`, natMasterErr?.message);
        if (ctx.gridStorageRetired) throw natMasterErr;
      }
    }

    if (
      sheetRole === "master" &&
      ctx.connectorPullMode === "native" &&
      NATIVE_CONNECTOR_BYPASS_GRID_TABS.has(tabName)
    ) {
      try {
        if (
          tabName === "CRMGoogleBridge" ||
          tabName === "CRMExcelBridge" ||
          tabName === "CRMExcelCopy" ||
          tabName === "GasScriptProps"
        ) {
          const { data: cfg6c } = await supabase
            .from("pulse_master_sync_configs")
            .select("crm_google_bridge_grid, crm_excel_bridge_grid, crm_excel_copy_grid, script_properties")
            .eq("client_id", ctx.clientId)
            .maybeSingle();
          if (cfg6c) {
            let vGrid = [];
            if (tabName === "CRMGoogleBridge") vGrid = Array.isArray(cfg6c.crm_google_bridge_grid) ? cfg6c.crm_google_bridge_grid : [];
            else if (tabName === "CRMExcelBridge") vGrid = Array.isArray(cfg6c.crm_excel_bridge_grid) ? cfg6c.crm_excel_bridge_grid : [];
            else if (tabName === "CRMExcelCopy") vGrid = Array.isArray(cfg6c.crm_excel_copy_grid) ? cfg6c.crm_excel_copy_grid : [];
            else if (tabName === "GasScriptProps") {
              const sp = cfg6c.script_properties && typeof cfg6c.script_properties === "object" ? cfg6c.script_properties : {};
              vGrid = [["Key", "Value"], ...Object.entries(sp).map(([k, v]) => [k, String(v ?? "")])];
            }
            const compacted = compactGrid2D(vGrid);
            const recOut = {
              client_id: ctx.clientId,
              client_name: ctx.clientName,
              sheet_role: "master",
              tab_name: tabName,
              values_grid: compacted,
              formulas_grid: compacted,
              notes_grid: {},
              row_count: compacted.length,
              col_count: compacted.reduce((m, r) => Math.max(m, Array.isArray(r) ? r.length : 0), 0),
              updated_at: new Date().toISOString(),
              _crossInstanceRev: revBeforeLoad,
            };
            setGridMemoryCache_(cacheKey, recOut);
            return recOut;
          }
        } else {
          const {
            preloadClientRelationalMasterBundle,
            reconstructRelationalMasterTabFromBundle,
          } = await import("./relationalMasterService.js");
          const bundle = await preloadClientRelationalMasterBundle(ctx, {
            source: "db",
            tabs: [tabName],
          });
          const rGrid = await reconstructRelationalMasterTabFromBundle(bundle, tabName, ctx);
          if (Array.isArray(rGrid)) {
            const compacted = compactGrid2D(rGrid);
            const recOut = {
              client_id: ctx.clientId,
              client_name: ctx.clientName,
              sheet_role: "master",
              tab_name: tabName,
              values_grid: compacted,
              formulas_grid: compacted,
              notes_grid: {},
              row_count: compacted.length,
              col_count: compacted.reduce((m, r) => Math.max(m, Array.isArray(r) ? r.length : 0), 0),
              updated_at: new Date().toISOString(),
              _crossInstanceRev: revBeforeLoad,
            };
            setGridMemoryCache_(cacheKey, recOut);
            return recOut;
          }
        }
      } catch (c6LoadErr) {
        console.warn(`[masterEngineService] Native connector tab load fallback (${ctx.clientName}/${tabName}):`, c6LoadErr?.message);
        if (ctx.gridStorageRetired) throw c6LoadErr;
      }
    }

    if (sheetRole === "master" && ctx.syncOrchestratorMode === "native") {
      try {
        const {
          MASTER_AUX_COL_BY_TAB,
          MASTER_TRANSIENT_CLIENT_MIRROR_TABS,
          loadClientAutomationLogGrid,
          loadClientExecutionLogGrid,
          loadMasterAuxTabFromConfig,
        } = await import("./nativeSyncOrchestratorService.js");
        if (tabName === "AutoLog") {
          const alGrid = await loadClientAutomationLogGrid(ctx, { limit: 2500 });
          const recOut = {
            client_id: ctx.clientId,
            client_name: ctx.clientName,
            sheet_role: "master",
            tab_name: "AutoLog",
            values_grid: alGrid,
            formulas_grid: alGrid,
            notes_grid: {},
            row_count: alGrid.length,
            col_count: 4,
            updated_at: new Date().toISOString(),
            _crossInstanceRev: revBeforeLoad,
          };
          setGridMemoryCache_(cacheKey, recOut);
          return recOut;
        }
        if (tabName === "GasExecLogs") {
          const exGrid = await loadClientExecutionLogGrid(ctx, { limit: 50 });
          const recOut = {
            client_id: ctx.clientId,
            client_name: ctx.clientName,
            sheet_role: "master",
            tab_name: "GasExecLogs",
            values_grid: exGrid,
            formulas_grid: exGrid,
            notes_grid: {},
            row_count: exGrid.length,
            col_count: 7,
            updated_at: new Date().toISOString(),
            _crossInstanceRev: revBeforeLoad,
          };
          setGridMemoryCache_(cacheKey, recOut);
          return recOut;
        }
        if (Object.prototype.hasOwnProperty.call(MASTER_AUX_COL_BY_TAB, tabName)) {
          const auxRec = await loadMasterAuxTabFromConfig(ctx, tabName);
          if (auxRec && Array.isArray(auxRec.values_grid)) {
            const compacted = compactGrid2D(auxRec.values_grid);
            const recOut = {
              client_id: ctx.clientId,
              client_name: ctx.clientName,
              sheet_role: "master",
              tab_name: tabName,
              values_grid: compacted,
              formulas_grid: Array.isArray(auxRec.formulas_grid) && auxRec.formulas_grid.length > 0 ? auxRec.formulas_grid : compacted,
              notes_grid: {},
              row_count: compacted.length,
              col_count: compacted.reduce((m, r) => Math.max(m, Array.isArray(r) ? r.length : 0), 0),
              updated_at: new Date().toISOString(),
              _crossInstanceRev: revBeforeLoad,
            };
            setGridMemoryCache_(cacheKey, recOut);
            return recOut;
          }
        }
        if (MASTER_TRANSIENT_CLIENT_MIRROR_TABS.has(tabName)) {
          if (ctx.clientComputeMode === "native") {
            const clientTargetTab = tabName === "MthlyClient" ? "Monthly" : tabName;
            const { loadNativeClientTabRecord } = await import("./nativeClientCalcService.js");
            const cRec = await loadNativeClientTabRecord(ctx, clientTargetTab, { source: "db", valuesOnly: true }).catch(() => null);
            if (cRec && Array.isArray(cRec.values_grid)) {
              const compacted = compactGrid2D(cRec.values_grid);
              const recOut = {
                client_id: ctx.clientId,
                client_name: ctx.clientName,
                sheet_role: "master",
                tab_name: tabName,
                values_grid: compacted,
                formulas_grid: compacted,
                notes_grid: cRec.notes_grid || {},
                row_count: compacted.length,
                col_count: compacted.reduce((m, r) => Math.max(m, Array.isArray(r) ? r.length : 0), 0),
                updated_at: new Date().toISOString(),
                _crossInstanceRev: revBeforeLoad,
              };
              setGridMemoryCache_(cacheKey, recOut);
              return recOut;
            }
          }
        }
      } catch (c6dLoadErr) {
        console.warn(`[masterEngineService] Native Phase 6D tab load fallback (${ctx.clientName}/${tabName}):`, c6dLoadErr?.message);
        if (ctx.gridStorageRetired) throw c6dLoadErr;
      }
    }

    if (sheetRole === "recon" && (ctx.reconReadMode === "relational" || ctx.syncOrchestratorMode === "native")) {
      try {
        const {
          isManagedReconTab,
          preloadClientRelationalReconBundle,
          reconstructRelationalReconTabFromBundle,
        } = await import("./relationalReconService.js");
        if (isManagedReconTab(tabName)) {
          const bundle = await preloadClientRelationalReconBundle(ctx, { source: "db" });
          const rRec = reconstructRelationalReconTabFromBundle(bundle, tabName);
          if (rRec && Array.isArray(rRec.values_grid)) {
            const recOut = {
              client_id: ctx.clientId,
              client_name: ctx.clientName,
              sheet_role: "recon",
              tab_name: tabName,
              values_grid: compactGrid2D(rRec.values_grid),
              formulas_grid: compactGrid2D(rRec.formulas_grid || rRec.values_grid),
              notes_grid: rRec.notes_grid || {},
              row_count: rRec.row_count || rRec.values_grid.length,
              col_count: rRec.col_count || 0,
              updated_at: rRec.updated_at || new Date().toISOString(),
              _crossInstanceRev: revBeforeLoad,
            };
            setGridMemoryCache_(cacheKey, recOut);
            return recOut;
          }
        }
      } catch (relReconLoadErr) {
        console.warn(`[masterEngineService] Native recon tab load fallback (${ctx.clientName}/${tabName}):`, relReconLoadErr?.message);
        if (ctx.gridStorageRetired) throw relReconLoadErr;
      }
    }

    if (ctx.gridStorageRetired && ctx.clientComputeMode === "native" && ctx.masterComputeMode === "native" && ctx.syncOrchestratorMode === "native") {
      return {
        client_id: ctx.clientId,
        client_name: ctx.clientName,
        sheet_role: sheetRole,
        tab_name: tabName,
        values_grid: [],
        formulas_grid: [],
        notes_grid: {},
        row_count: 0,
        col_count: 0,
      };
    }

    if (sheetRole === "client") {
      const selectCols = !valuesOnly
        ? "id, client_id, client_name, sheet_role, tab_name, values_grid, formulas_grid, notes_grid, row_count, col_count, updated_at"
        : includeNotes
          ? "id, client_id, client_name, sheet_role, tab_name, values_grid, notes_grid, row_count, col_count, updated_at"
          : "id, client_id, client_name, sheet_role, tab_name, values_grid, row_count, col_count, updated_at";
      const dbRole = _useClientRoleFallback ? "master" : "client";
      const dbTab = _useClientRoleFallback ? `Client::${tabName}` : tabName;
      const res = await supabase
        .from("master_sheet_grids")
        .select(selectCols)
        .eq("client_name", ctx.clientName)
        .eq("sheet_role", dbRole)
        .eq("tab_name", dbTab)
        .maybeSingle();
      data = res.data;
      error = res.error;
      if (!error && !data && !_useClientRoleFallback) {
        const legacyRes = await supabase
          .from("master_sheet_grids")
          .select(selectCols)
          .eq("client_name", ctx.clientName)
          .eq("sheet_role", "master")
          .eq("tab_name", `Client::${tabName}`)
          .maybeSingle();
        if (!legacyRes.error && legacyRes.data) {
          data = legacyRes.data;
        }
      }
      if (!error && data) {
        expandClientTabFromStorage_(data, tabName, { valuesOnly });
        data._valuesOnlyLoaded = valuesOnly;
        data._notesLoaded = !valuesOnly || includeNotes;
        data._crossInstanceRev = revBeforeLoad;
        const existing = _gridMemoryCache.get(cacheKey);
        if (shouldStoreClientRecordInCache_(existing, { valuesOnly, includeNotes })) {
          setGridMemoryCache_(cacheKey, data);
        }
        return data;
      }
    } else {
      const res = await supabase
        .from("master_sheet_grids")
        .select("id, client_id, client_name, sheet_role, tab_name, values_grid, notes_grid, row_count, col_count, updated_at")
        .eq("client_name", ctx.clientName)
        .eq("sheet_role", sheetRole)
        .eq("tab_name", tabName)
        .maybeSingle();
      data = res.data;
      error = res.error;
      if (!error && data) {
        data.values_grid = compactGrid2D(data.values_grid || []);
        data.formulas_grid = data.values_grid;
        data._crossInstanceRev = revBeforeLoad;
        setGridMemoryCache_(cacheKey, data);
        return data;
      }
    }

    // Lazy-seed from underlying Google Sheet if not yet in master_sheet_grids
    const sourceSheetId =
      sheetRole === "recon" ? ctx.reconSheetId : sheetRole === "client" ? ctx.clientSheetId : ctx.masterSheetId;
    if (rawSheetsApi && sourceSheetId) {
      try {
        const [valResp, formResp] = await Promise.all([
          rawSheetsApi.spreadsheets.values.get({
            spreadsheetId: sourceSheetId,
            range: `'${tabName}'`,
            valueRenderOption: "UNFORMATTED_VALUE",
          }),
          rawSheetsApi.spreadsheets.values
            .get({
              spreadsheetId: sourceSheetId,
              range: `'${tabName}'`,
              valueRenderOption: "FORMULA",
            })
            .catch(() => ({ data: { values: [] } })),
        ]);
        const valuesGrid = valResp?.data?.values || [];
        const formulasGrid = formResp?.data?.values || valuesGrid;
        const maxCols = valuesGrid.reduce((acc, r) => Math.max(acc, Array.isArray(r) ? r.length : 0), 0);

        await saveVirtualTabGrid_(ctx, sheetRole, tabName, valuesGrid, formulasGrid, {});
        const saved = _gridMemoryCache.get(cacheKey)?.record;
        if (saved) return saved;
        return {
          client_id: ctx.clientId,
          client_name: ctx.clientName,
          sheet_role: sheetRole,
          tab_name: tabName,
          values_grid: valuesGrid,
          formulas_grid: formulasGrid,
          notes_grid: {},
          row_count: valuesGrid.length,
          col_count: maxCols,
        };
      } catch {
        // Tab may not exist on legacy sheet
      }
    }

    const emptyRecord = {
      client_id: ctx.clientId,
      client_name: ctx.clientName,
      sheet_role: sheetRole,
      tab_name: tabName,
      values_grid: [],
      formulas_grid: [],
      notes_grid: {},
      row_count: 0,
      col_count: 0,
    };
    return emptyRecord;
  })();

  _inFlightGridLoads.set(inFlightKey, loadPromise);
  try {
    return await loadPromise;
  } finally {
    _inFlightGridLoads.delete(inFlightKey);
  }
}

export async function getVirtualTabGridForWrite_(ctx, sheetRole, tabName, rawSheetsApi = null, options = {}) {
  const supabase = getSupabaseAdmin();
  const clientKeyLower = String(ctx.clientName || "").trim().toLowerCase();
  const cacheKey = `${clientKeyLower}::${sheetRole}::${tabName}`;
  const cached = _gridMemoryCache.get(cacheKey);
  const hasUnpersistedLocalWrite =
    sheetRole === "client" &&
    Boolean(_unpersistedSkippedClientTabsByClient.get(clientKeyLower)?.has(tabName));

  if (cached && !hasUnpersistedLocalWrite) {
    const liveCrossRev = await getCrossInstanceTabRevision_(ctx.clientName, sheetRole, tabName);
    if (liveCrossRev !== null) {
      if (
        cached.record?._crossInstanceRev === undefined ||
        String(cached.record._crossInstanceRev) !== String(liveCrossRev)
      ) {
        _gridMemoryCache.delete(cacheKey);
      }
    } else if (sheetRole === "client" && ctx.clientComputeMode === "native") {
      if (ctx.phase9CalcMode === "pure_relational" || tabName === "Confirmed" || tabName === "Pipeline") {
        // Pure relational tabs and relational jobs can change without touching blueprint JSONB; fail closed without Redis.
        _gridMemoryCache.delete(cacheKey);
      } else if (supabase && ctx.clientId) {
        try {
          const { data: bpMeta } = await supabase
            .from("pulse_client_tab_blueprints")
            .select("updated_at")
            .eq("client_id", ctx.clientId)
            .eq("tab_name", String(tabName))
            .maybeSingle();
          const dbUpdatedMs = bpMeta?.updated_at ? new Date(bpMeta.updated_at).getTime() : 0;
          const cachedUpdatedMs = cached.record?.updated_at ? new Date(cached.record.updated_at).getTime() : 0;
          if (!cachedUpdatedMs || (dbUpdatedMs > 0 && dbUpdatedMs > cachedUpdatedMs)) {
            _gridMemoryCache.delete(cacheKey);
          }
        } catch (_) {
          _gridMemoryCache.delete(cacheKey);
        }
      }
    } else if (supabase) {
      const skipGridStalenessCheck =
        (sheetRole === "master" && (ctx.masterComputeMode === "native" || ctx.syncOrchestratorMode === "native")) ||
        (sheetRole === "recon" && ctx.syncOrchestratorMode === "native");
      if (!skipGridStalenessCheck) {
        try {
          const q = supabase
            .from("master_sheet_grids")
            .select("updated_at")
            .eq("client_name", ctx.clientName);
          let metaRow = null;
          if (sheetRole === "client") {
            const { data: candidates } = await q
              .in("sheet_role", ["client", "master"])
              .in("tab_name", [String(tabName), `Client::${String(tabName)}`]);
            metaRow =
              (candidates || []).find((r) => r.sheet_role === "client" && r.tab_name === String(tabName)) ||
              (candidates || []).find((r) => r.sheet_role === "master" && r.tab_name === `Client::${String(tabName)}`) ||
              null;
          } else {
            const resSingle = await q.eq("sheet_role", sheetRole).eq("tab_name", tabName).maybeSingle();
            metaRow = resSingle?.data || null;
          }
          const dbUpdatedMs = metaRow?.updated_at ? new Date(metaRow.updated_at).getTime() : 0;
          const cachedUpdatedMs = cached.record?.updated_at ? new Date(cached.record.updated_at).getTime() : 0;
          if (dbUpdatedMs > 0 && (!cachedUpdatedMs || dbUpdatedMs > cachedUpdatedMs)) {
            _gridMemoryCache.delete(cacheKey);
          }
        } catch (_) { }
      }
    }
  }
  const effectiveOpts =
    sheetRole === "client" && options.includeNotes === undefined
      ? { ...options, includeNotes: true }
      : options;
  return getOrLoadVirtualTabGrid_(ctx, sheetRole, tabName, rawSheetsApi, effectiveOpts);
}

export function recomputeReconTabFormulasSync_(grid) {
  if (!Array.isArray(grid) || grid.length < 3) return;

  // 1. Recompute U3:X17 from bank transactions A3:Q (unbounded rows)
  // Col I (index 8): OutAmount, Col J (index 9): InAmount, Col Q (index 16): Category
  const categoryTotals = new Map();
  const maxTxRow = grid.length;
  for (let r = 2; r < maxTxRow; r++) {
    const row = grid[r] || [];
    const cat = String(row[16] || "").trim().toLowerCase();
    if (!cat) continue;
    const outVal = parseFloat(String(row[8] || "0").replace(/[£,\s]/g, "")) || 0;
    const inVal = parseFloat(String(row[9] || "0").replace(/[£,\s]/g, "")) || 0;
    if (!categoryTotals.has(cat)) {
      categoryTotals.set(cat, { out: 0, in: 0 });
    }
    const entry = categoryTotals.get(cat);
    entry.out += outVal;
    entry.in += inVal;
  }

  let totalOut = 0;
  let totalIn = 0;
  let totalNet = 0;

  for (let r = 2; r <= 15; r++) {
    const row = grid[r] || [];
    const catName = String(row[20] || "").trim();
    if (!catName || catName.toLowerCase() === "total") continue;
    const catKey = catName.toLowerCase();
    const entry = categoryTotals.get(catKey) || { out: 0, in: 0 };
    const outVal = Math.round(entry.out * 100) / 100;
    const inVal = Math.round(entry.in * 100) / 100;
    const netVal = Math.round((inVal - outVal) * 100) / 100;

    while (row.length < 24) row.push("");
    row[21] = outVal;
    row[22] = inVal;
    row[23] = netVal;
    grid[r] = row;

    totalOut += outVal;
    totalIn += inVal;
    totalNet += netVal;
  }

  // Row 17 (index 16): Total
  if (grid.length > 16) {
    const row17 = grid[16] || [];
    while (row17.length < 24) row17.push("");
    row17[20] = "Total";
    row17[21] = Math.round(totalOut * 100) / 100;
    row17[22] = Math.round(totalIn * 100) / 100;
    row17[23] = Math.round(totalNet * 100) / 100;
    grid[16] = row17;
  }

  // 2. Recompute CP (col 93) & CZ3:DA from unreconciled items CD4:CN (unbounded rows)
  const da1Val = String(grid[0]?.[104] || "").trim().toLowerCase();
  const isQb = da1Val.includes("quick");
  const mult = isQb ? -1 : 1;

  const plCategorySums = new Map();
  const origCatNameByLower = new Map();
  const maxUnrecRow = grid.length;
  for (let r = 3; r < maxUnrecRow; r++) {
    const row = grid[r] || [];
    const origCat = String(row[90] || "").trim();
    const cat = origCat.toLowerCase();
    const rawAmtStr = String(row[86] ?? "").trim();
    if (!cat && !rawAmtStr) {
      if (row.length > 93 && row[93] !== "") {
        row[93] = "";
        grid[r] = row;
      }
      continue;
    }
    const rawAmt = parseNumericVal_(row[86]);
    const vatApplies = String(row[91] || "").trim().toLowerCase() === "yes";
    const cpVal = -(vatApplies ? rawAmt / 1.2 : rawAmt);
    while (row.length < 94) row.push("");
    row[93] = Math.round(cpVal * 100) / 100;
    grid[r] = row;
    if (cat) {
      if (!origCatNameByLower.has(cat)) origCatNameByLower.set(cat, origCat);
      plCategorySums.set(cat, (plCategorySums.get(cat) || 0) + cpVal);
    }
  }

  const seenCzCats = new Set();
  for (let r = 2; r < Math.min(grid.length, 120); r++) {
    const row = grid[r] || [];
    const czCat = String(row[103] || "").trim();
    if (!czCat) continue;
    const czLower = czCat.toLowerCase();
    seenCzCats.add(czLower);
    const sumCp = plCategorySums.get(czLower) || 0;
    const daVal = Math.round(sumCp * mult * 100) / 100;
    while (row.length < 105) row.push("");
    row[104] = daVal;
    grid[r] = row;
  }

  for (const [catLower, sumCp] of plCategorySums.entries()) {
    if (seenCzCats.has(catLower) || Math.abs(sumCp) <= 1e-9) continue;
    let targetR = -1;
    for (let r = 2; r < 120; r++) {
      if (!String(grid[r]?.[103] || "").trim()) {
        targetR = r;
        break;
      }
    }
    if (targetR === -1) break;
    while (grid.length <= targetR) grid.push([]);
    const row = grid[targetR] || [];
    while (row.length < 105) row.push("");
    row[103] = origCatNameByLower.get(catLower) || catLower;
    row[104] = Math.round(sumCp * mult * 100) / 100;
    grid[targetR] = row;
  }
}

const PURE_RELATIONAL_NO_BLUEPRINT_TABS_ = new Set([
  "KeyInfo",
  "Confirmed",
  "Pipeline",
  "ConfCalcs",
  "PipeCalcs",
  "Monthly",
  "Salaries",
  "Outgoings",
  "OutgNotes",
  "NBtoFind",
  "Budget",
  "Performance",
  "Dashboard",
  "GPbyPL",
  "VAT",
  "Cash",
  "Year0Data",
]);

export async function saveVirtualTabGrid_(
  ctx,
  sheetRole,
  tabName,
  valuesGrid,
  formulasGrid = null,
  notesGrid = null,
  options = {}
) {
  const supabase = getSupabaseAdmin();
  if (!supabase) return;

  const cacheKey = `${ctx.clientName.toLowerCase()}::${sheetRole}::${tabName}`;
  const existing = _gridMemoryCache.get(cacheKey)?.record || {};

  if (sheetRole === "client") {
    const fullValues = Array.isArray(valuesGrid) ? valuesGrid : [];
    const fullFormulas =
      Array.isArray(formulasGrid) && formulasGrid.length > 0 ? formulasGrid : existing.formulas_grid || fullValues;
    const baseNotes = notesGrid || existing.notes_grid || {};
    const maxCols = Math.max(
      Number(existing.col_count) || 0,
      fullValues.reduce((acc, r) => Math.max(acc, Array.isArray(r) ? r.length : 0), 0),
      fullFormulas.reduce((acc, r) => Math.max(acc, Array.isArray(r) ? r.length : 0), 0)
    );
    const resolvedNotesLoaded =
      options.notesLoaded !== undefined
        ? Boolean(options.notesLoaded)
        : notesGrid !== null
          ? true
          : existing._notesLoaded !== false;
    const isPureRelCanonicalTab =
      ctx.phase9CalcMode === "pure_relational" && PURE_RELATIONAL_NO_BLUEPRINT_TABS_.has(tabName);
    const markUnreconciledPureRel = Boolean(
      isPureRelCanonicalTab && !options.skipPureRelationalReconcile
    );

    if (options.memoryOnly) {
      const inMemoryRecord = {
        client_id: ctx.clientId,
        client_name: ctx.clientName,
        sheet_role: "client",
        tab_name: tabName,
        values_grid: fullValues,
        formulas_grid: fullFormulas,
        notes_grid: { ...baseNotes },
        row_count: fullValues.length,
        col_count: maxCols,
        updated_at: new Date().toISOString(),
        _storedTemplateRowIdx: existing._storedTemplateRowIdx,
        _hasMigratedFormulasCol: existing._hasMigratedFormulasCol,
        _dbNotesJson: existing._dbNotesJson,
        _dbFormulasJson: existing._dbFormulasJson,
        _notesLoaded: resolvedNotesLoaded,
        _allowClearAllNotes: Boolean(options.allowClearAllNotes || existing._allowClearAllNotes),
        _unreconciledPureRelationalWrite:
          markUnreconciledPureRel || Boolean(existing._unreconciledPureRelationalWrite),
        _crossInstanceRev: existing._crossInstanceRev ?? null,
        _persistedImmediate: Boolean(options.markPersistedImmediate),
        _persistedToDbImmediate: Boolean(options.markPersistedToDbImmediate),
        _needsPhase3InputsSync: Boolean(options.markNeedsPhase3InputsSync),
      };
      delete inMemoryRecord.notes_grid.__formulas_grid;
      delete inMemoryRecord.notes_grid.__compact_meta;
      setGridMemoryCache_(cacheKey, inMemoryRecord);
      return;
    }

    if (ctx.clientComputeMode === "native") {
      const inMemoryRecord = {
        client_id: ctx.clientId,
        client_name: ctx.clientName,
        sheet_role: "client",
        tab_name: tabName,
        values_grid: fullValues,
        formulas_grid: fullFormulas,
        notes_grid: { ...baseNotes },
        row_count: fullValues.length,
        col_count: maxCols,
        updated_at: new Date().toISOString(),
        _hasMigratedFormulasCol: true,
        _notesLoaded: resolvedNotesLoaded,
        _allowClearAllNotes: Boolean(options.allowClearAllNotes || existing._allowClearAllNotes),
        _unreconciledPureRelationalWrite:
          markUnreconciledPureRel || Boolean(existing._unreconciledPureRelationalWrite),
        _crossInstanceRev: existing._crossInstanceRev ?? null,
        _persistedImmediate: Boolean(options.markPersistedImmediate),
        _persistedToDbImmediate: Boolean(options.markPersistedToDbImmediate || options.markPersistedImmediate),
        _needsPhase3InputsSync: Boolean(options.markNeedsPhase3InputsSync),
      };
      delete inMemoryRecord.notes_grid.__formulas_grid;
      delete inMemoryRecord.notes_grid.__compact_meta;
      setGridMemoryCache_(cacheKey, inMemoryRecord);
      if (!isPureRelCanonicalTab) {
        const {
          saveNativeClientTabBlueprint,
        } = await import("./nativeClientCalcService.js");
        await saveNativeClientTabBlueprint(ctx, tabName, fullValues, fullFormulas, baseNotes, {
          ...options,
          notesLoaded: resolvedNotesLoaded,
        });
      }
      const nextCrossRev = await bumpCrossInstanceTabRevision_(ctx.clientName, "client", tabName);
      if (nextCrossRev !== null) {
        inMemoryRecord._crossInstanceRev = nextCrossRev;
        stampRecordCrossInstanceRev_(ctx.clientName, "client", tabName, nextCrossRev);
      }
      return;
    }

    const dbSheetRole = _useClientRoleFallback ? "master" : "client";
    const dbTabName = _useClientRoleFallback ? `Client::${tabName}` : tabName;

    // Fast path for valuesOnly saves (downstream tabs whose formulas/notes did not change):
    // avoid running compactFormulasGrid2D_ regex compaction across all rows once formulas_grid is migrated.
    if (!options.memoryOnly && !_useClientRoleFallback && Boolean(options.valuesOnly) && existing._hasMigratedFormulasCol) {
      let fastNextTplIdx = undefined;
      let fastStoredValues = null;
      if (
        (tabName === "Confirmed" || tabName === "ConfCalcs" || tabName === "Pipeline" || tabName === "PipeCalcs") &&
        fullValues.length > 350
      ) {
        const minDef = tabName === "Confirmed" || tabName === "ConfCalcs" ? 295 : 105;
        const activeRow = findLastActiveClientJobRow_(fullValues, minDef);
        const tplIdx = Math.min(fullValues.length - 2, activeRow + 2);
        if (fullValues.length > tplIdx + 3) {
          fastNextTplIdx = tplIdx;
          if (existing._storedTemplateRowIdx === undefined || fastNextTplIdx === existing._storedTemplateRowIdx) {
            fastStoredValues = [...fullValues.slice(0, tplIdx + 1), fullValues[fullValues.length - 1] || []].map((r) =>
              trimTrailingEmptyCells_(r)
            );
          }
        }
      } else {
        fastStoredValues = fullValues.map((r) => trimTrailingEmptyCells_(r));
      }

      if (fastStoredValues) {
        const inMemoryRecord = {
          client_id: ctx.clientId,
          client_name: ctx.clientName,
          sheet_role: "client",
          tab_name: tabName,
          values_grid: fullValues,
          formulas_grid: fullFormulas,
          notes_grid: { ...baseNotes },
          row_count: fullValues.length,
          col_count: maxCols,
          updated_at: new Date().toISOString(),
          _storedTemplateRowIdx: fastNextTplIdx ?? existing._storedTemplateRowIdx,
          _hasMigratedFormulasCol: true,
          _dbNotesJson: existing._dbNotesJson,
          _dbFormulasJson: existing._dbFormulasJson,
          _notesLoaded: existing._notesLoaded !== false,
          _persistedImmediate: Boolean(options.markPersistedImmediate),
          _persistedToDbImmediate: Boolean(options.markPersistedToDbImmediate || options.markPersistedImmediate),
          _needsPhase3InputsSync: Boolean(options.markNeedsPhase3InputsSync),
        };
        delete inMemoryRecord.notes_grid.__formulas_grid;
        delete inMemoryRecord.notes_grid.__compact_meta;
        setGridMemoryCache_(cacheKey, inMemoryRecord);

        const { error: updErr } = await supabase
          .from("master_sheet_grids")
          .update({
            values_grid: fastStoredValues,
            row_count: fullValues.length,
            col_count: maxCols,
            updated_at: inMemoryRecord.updated_at,
          })
          .eq("client_name", ctx.clientName)
          .eq("sheet_role", dbSheetRole)
          .eq("tab_name", dbTabName);
        if (!updErr) {
          const nextCrossRev = await bumpCrossInstanceTabRevision_(ctx.clientName, "client", tabName);
          if (nextCrossRev !== null) {
            inMemoryRecord._crossInstanceRev = nextCrossRev;
            stampRecordCrossInstanceRev_(ctx.clientName, "client", tabName, nextCrossRev);
          }
          return;
        }
      }
    }

    const { storedValues, storedFormulas, storedNotes, totalRows } = compactClientTabForStorage_(
      tabName,
      fullValues,
      fullFormulas,
      baseNotes
    );
    const nextTplIdx = storedNotes.__compact_meta?.templateRowIdx;
    const nextNotesJson = JSON.stringify(storedNotes);
    const nextFormulasJson = JSON.stringify(storedFormulas);

    const inMemoryRecord = {
      client_id: ctx.clientId,
      client_name: ctx.clientName,
      sheet_role: "client",
      tab_name: tabName,
      values_grid: fullValues,
      formulas_grid: fullFormulas,
      notes_grid: { ...baseNotes },
      row_count: totalRows,
      col_count: maxCols,
      updated_at: new Date().toISOString(),
      _storedTemplateRowIdx: nextTplIdx ?? existing._storedTemplateRowIdx,
      _hasMigratedFormulasCol: true,
      _dbNotesJson: nextNotesJson,
      _dbFormulasJson: nextFormulasJson,
      _notesLoaded: true,
      _persistedImmediate: Boolean(options.markPersistedImmediate),
      _persistedToDbImmediate: Boolean(options.markPersistedToDbImmediate || options.markPersistedImmediate),
      _needsPhase3InputsSync: Boolean(options.markNeedsPhase3InputsSync),
    };
    delete inMemoryRecord.notes_grid.__formulas_grid;
    delete inMemoryRecord.notes_grid.__compact_meta;

    setGridMemoryCache_(cacheKey, inMemoryRecord);

    if (!_useClientRoleFallback && existing._hasMigratedFormulasCol) {
      const updatePayload = {
        values_grid: storedValues,
        row_count: totalRows,
        col_count: maxCols,
        updated_at: inMemoryRecord.updated_at,
      };
      if (!existing._dbFormulasJson || nextFormulasJson !== existing._dbFormulasJson) {
        updatePayload.formulas_grid = storedFormulas;
      }
      if (!existing._dbNotesJson || nextNotesJson !== existing._dbNotesJson) {
        updatePayload.notes_grid = storedNotes;
      }
      const { error: updErr } = await supabase
        .from("master_sheet_grids")
        .update(updatePayload)
        .eq("client_name", ctx.clientName)
        .eq("sheet_role", dbSheetRole)
        .eq("tab_name", dbTabName);
      if (!updErr) {
        const nextCrossRev = await bumpCrossInstanceTabRevision_(ctx.clientName, "client", tabName);
        if (nextCrossRev !== null) {
          inMemoryRecord._crossInstanceRev = nextCrossRev;
          stampRecordCrossInstanceRev_(ctx.clientName, "client", tabName, nextCrossRev);
        }
        return;
      }
    }

    const payload = {
      client_id: ctx.clientId,
      client_name: ctx.clientName,
      sheet_role: dbSheetRole,
      tab_name: dbTabName,
      values_grid: storedValues,
      formulas_grid: storedFormulas,
      notes_grid: storedNotes,
      row_count: totalRows,
      col_count: maxCols,
      updated_at: inMemoryRecord.updated_at,
    };

    let { error: upsertErr } = await supabase.from("master_sheet_grids").upsert(payload, {
      onConflict: "client_name,sheet_role,tab_name",
    });

    if (upsertErr && !_useClientRoleFallback && upsertErr.message.includes("sheet_role")) {
      _useClientRoleFallback = true;
      payload.sheet_role = "master";
      payload.tab_name = `Client::${tabName}`;
      const retry = await supabase.from("master_sheet_grids").upsert(payload, {
        onConflict: "client_name,sheet_role,tab_name",
      });
      upsertErr = retry.error;
    }

    if (upsertErr) {
      throw new Error(`Supabase master_sheet_grids client upsert failed (${tabName}): ${upsertErr.message}`);
    }
    const nextCrossRev = await bumpCrossInstanceTabRevision_(ctx.clientName, "client", tabName);
    if (nextCrossRev !== null) {
      inMemoryRecord._crossInstanceRev = nextCrossRev;
      stampRecordCrossInstanceRev_(ctx.clientName, "client", tabName, nextCrossRev);
    }
    return;
  }

  if (sheetRole === "recon" && /^\d{4}$/.test(String(tabName || "").trim())) {
    recomputeReconTabFormulasSync_(valuesGrid);
  }

  const compactedValues =
    sheetRole === "master" && (tabName === "ConfCalcs" || tabName === "PipeCalcs")
      ? trimMasterCalcsGrid_(valuesGrid || [])
      : compactGrid2D(valuesGrid || []);
  const finalNotes = notesGrid || existing.notes_grid || {};
  const maxCols = compactedValues.reduce((acc, r) => Math.max(acc, Array.isArray(r) ? r.length : 0), 0);

  const payload = {
    client_id: ctx.clientId,
    client_name: ctx.clientName,
    sheet_role: sheetRole,
    tab_name: tabName,
    values_grid: compactedValues,
    notes_grid: finalNotes,
    row_count: compactedValues.length,
    col_count: maxCols,
    updated_at: new Date().toISOString(),
    ...(sheetRole === "master" && tabName === "Year0Data" && Array.isArray(formulasGrid) && formulasGrid.length > 0
      ? { formulas_grid: compactGrid2D(formulasGrid) }
      : {}),
  };

  const cachedRecordOut = {
    ...payload,
    formulas_grid: formulasGrid || existing.formulas_grid || compactedValues,
    _crossInstanceRev: existing._crossInstanceRev ?? null,
  };
  setGridMemoryCache_(cacheKey, cachedRecordOut);

  if (options.memoryOnly) {
    return;
  }

  const finishNonClientPersist_ = async () => {
    const rev = await bumpCrossInstanceTabRevision_(ctx.clientName, sheetRole, tabName);
    if (rev !== null) {
      cachedRecordOut._crossInstanceRev = rev;
      stampRecordCrossInstanceRev_(ctx.clientName, sheetRole, tabName, rev);
    }
  };

  if (sheetRole === "master" && ctx.masterComputeMode === "native") {
    const {
      MASTER_COMP_TYPE_BY_TAB,
      syncMasterContextGridsToConfig,
      invalidateClientNativeMasterCompCache,
      computeAndPersistNativeMasterComparisons,
    } = await import("./nativeMasterComparisonService.js");
    if (
      tabName === "KeyInfo" ||
      tabName === "DataChgAlert" ||
      tabName === "PLAdds" ||
      Object.prototype.hasOwnProperty.call(MASTER_COMP_TYPE_BY_TAB, tabName)
    ) {
      await syncMasterContextGridsToConfig(ctx, { [tabName]: compactedValues });
      if (tabName === "KeyInfo") {
        await syncStructuredKeyInfoFromGrid_(ctx, valuesGrid).catch((e) =>
          console.warn("[masterEngineService] KeyInfo relational sync warning:", e.message)
        );
      } else if (tabName === "DataChgAlert") {
        await syncStructuredKeyInfoFromGrid_(ctx, null, { dataChgAlertGrid: valuesGrid }).catch((e) =>
          console.warn("[masterEngineService] DataChgAlert relational sync warning:", e.message)
        );
      } else if (tabName === "TimeComp" && ctx.masterIngestionMode === "relational") {
        const { reconcileClientMasterIngestionFromGrids } = await import("./relationalMasterService.js");
        await reconcileClientMasterIngestionFromGrids(ctx, ["TimeComp"], {
          gridsOverride: { TimeComp: compactedValues },
          skipConfigUpsert: true,
        });
      }
      invalidateClientNativeMasterCompCache(ctx.clientName);
      if (
        !options.skipNativeComparisonRefresh &&
        (tabName === "KeyInfo" ||
          tabName === "PLAdds" ||
          Object.prototype.hasOwnProperty.call(MASTER_COMP_TYPE_BY_TAB, tabName))
      ) {
        const masterTabDomainMap = {
          InvAppList: ["inv"],
          InvDashList: ["inv"],
          InvComp: ["inv"],
          JnlAppList: ["dir"],
          DirDashList: ["dir"],
          DirComp: ["dir"],
          Outgoings: ["dir"],
          CRMList: ["crm"],
          CRMComp: ["crm"],
          PLAdds: ["pl"],
          PLComp: ["pl"],
          TimeComp: ["time"],
        };
        const targetDomains = tabName === "KeyInfo" ? null : masterTabDomainMap[tabName] || null;
        const compRes = await computeAndPersistNativeMasterComparisons(ctx, {
          source: "db",
          domains: targetDomains,
        }).catch((e) => {
          console.warn(`[masterEngineService] Native comparison refresh warning (${ctx.clientName}/${tabName}):`, e?.message);
          return null;
        });
        if (Array.isArray(compRes?.grids?.[tabName]) && compRes.grids[tabName].length > 0) {
          const recomputedGrid = compactGrid2D(compRes.grids[tabName]);
          cachedRecordOut.values_grid = recomputedGrid;
          cachedRecordOut.formulas_grid = recomputedGrid;
          cachedRecordOut.row_count = recomputedGrid.length;
          cachedRecordOut.col_count = recomputedGrid.reduce(
            (acc, r) => Math.max(acc, Array.isArray(r) ? r.length : 0),
            0
          );
          cachedRecordOut.updated_at = compRes.computedAt || new Date().toISOString();
          setGridMemoryCache_(cacheKey, cachedRecordOut);
        }
      }
      await finishNonClientPersist_();
      return;
    }
  }

  if (
    sheetRole === "master" &&
    ctx.connectorPullMode === "native" &&
    NATIVE_CONNECTOR_BYPASS_GRID_TABS.has(tabName)
  ) {
    if (
      tabName === "CRMGoogleBridge" ||
      tabName === "CRMExcelBridge" ||
      tabName === "CRMExcelCopy" ||
      tabName === "GasScriptProps"
    ) {
      const colPatch = {};
      if (tabName === "CRMGoogleBridge") colPatch.crm_google_bridge_grid = compactedValues;
      else if (tabName === "CRMExcelBridge") colPatch.crm_excel_bridge_grid = compactedValues;
      else if (tabName === "CRMExcelCopy") colPatch.crm_excel_copy_grid = compactedValues;
      else if (tabName === "GasScriptProps") {
        const spMap = {};
        for (let r = 1; r < compactedValues.length; r++) {
          const k = String(compactedValues[r]?.[0] ?? "").trim();
          if (k) spMap[k] = String(compactedValues[r]?.[1] ?? "");
        }
        colPatch.script_properties = spMap;
      }
      const { error: p6cErr } = await supabase
        .from("pulse_master_sync_configs")
        .upsert(
          { client_id: ctx.clientId, client_name: ctx.clientName, ...colPatch, updated_at: new Date().toISOString() },
          { onConflict: "client_id" }
        );
      if (p6cErr) throw new Error(`pulse_master_sync_configs upsert failed (${tabName}): ${p6cErr.message}`);
      await finishNonClientPersist_();
      return;
    }

    const headerColByPhase4Tab = {
      InvFromApp: "inv_headers",
      RevFromApp: "rev_headers",
      JnlsFromApp: "jnl_headers",
      PLFromApp: "pl_headers",
      Year0PLFromApp: "year0_pl_headers",
      DataFromCRM: "crm_raw_headers",
      DataFromTime: "time_data_headers",
      ProjectsFromTime: "time_projects_headers",
    };
    const headerCol = headerColByPhase4Tab[tabName];
    if (headerCol && Array.isArray(compactedValues?.[0]) && compactedValues[0].length > 0 && ctx.clientId) {
      try {
        const { error: hdrUpsertErr } = await supabase
          .from("pulse_master_sync_configs")
          .upsert(
            {
              client_id: ctx.clientId,
              client_name: ctx.clientName,
              [headerCol]: compactedValues[0].map((v) => String(v ?? "").trim()),
              updated_at: new Date().toISOString(),
            },
            { onConflict: "client_id" }
          );
        if (hdrUpsertErr) {
          console.warn(`[masterEngineService] pulse_master_sync_configs header upsert warning (${tabName}):`, hdrUpsertErr.message);
        }
      } catch (_) { }
    }

    const { reconcileClientMasterIngestionFromGrids } = await import("./relationalMasterService.js");
    await reconcileClientMasterIngestionFromGrids(ctx, [tabName], {
      gridsOverride: { [tabName]: compactedValues },
      skipConfigUpsert: true,
    });
    await finishNonClientPersist_();
    return;
  }

  if (sheetRole === "master" && ctx.syncOrchestratorMode === "native") {
    const {
      MASTER_AUX_COL_BY_TAB,
      MASTER_TRANSIENT_CLIENT_MIRROR_TABS,
      replaceClientAutomationLogFromGrid,
      replaceClientExecutionLogsFromGrid,
      saveMasterAuxTabsToConfig,
    } = await import("./nativeSyncOrchestratorService.js");
    if (tabName === "AutoLog") {
      await replaceClientAutomationLogFromGrid(ctx, compactedValues);
      await finishNonClientPersist_();
      return;
    }
    if (tabName === "GasExecLogs") {
      await replaceClientExecutionLogsFromGrid(ctx, compactedValues);
      await finishNonClientPersist_();
      return;
    }
    if (Object.prototype.hasOwnProperty.call(MASTER_AUX_COL_BY_TAB, tabName)) {
      await saveMasterAuxTabsToConfig(ctx, {
        [tabName]: { values_grid: compactedValues, formulas_grid: formulasGrid },
      });
      await finishNonClientPersist_();
      return;
    }
    if (MASTER_TRANSIENT_CLIENT_MIRROR_TABS.has(tabName)) {
      return;
    }
  }

  if (sheetRole === "recon" && ctx.syncOrchestratorMode === "native") {
    const { isManagedReconTab, reconcileClientReconFromGrids } = await import("./relationalReconService.js");
    if (isManagedReconTab(tabName)) {
      await reconcileClientReconFromGrids(ctx, [tabName], {
        recordsOverride: {
          [tabName]: {
            values_grid: compactedValues,
            formulas_grid: formulasGrid || compactedValues,
            notes_grid: finalNotes,
            row_count: compactedValues.length,
            col_count: maxCols,
          },
        },
      });
      await finishNonClientPersist_();
      return true;
    }
  }

  if (ctx.gridStorageRetired && ctx.clientComputeMode === "native" && ctx.masterComputeMode === "native" && ctx.syncOrchestratorMode === "native") {
    return false;
  }

  const { error: upsertErr } = await supabase.from("master_sheet_grids").upsert(payload, {
    onConflict: "client_name,sheet_role,tab_name",
  });
  if (upsertErr) {
    throw new Error(`Supabase master_sheet_grids upsert failed (${tabName}): ${upsertErr.message}`);
  }
  await finishNonClientPersist_();

  // Keep live tenant_key_info synchronized unconditionally; normalized recon/master ingestion uses Phase 4 lossless services
  if (sheetRole === "master" && tabName === "KeyInfo") {
    await syncStructuredKeyInfoFromGrid_(ctx, valuesGrid).catch((e) =>
      console.warn("[masterEngineService] KeyInfo relational sync warning:", e.message)
    );
  } else if (sheetRole === "master" && tabName === "DataChgAlert") {
    await syncStructuredKeyInfoFromGrid_(ctx, null, { dataChgAlertGrid: valuesGrid }).catch((e) =>
      console.warn("[masterEngineService] DataChgAlert relational sync warning:", e.message)
    );
  } else if (
    sheetRole === "recon" &&
    /^\d{4}$/.test(tabName) &&
    (options?.syncNormalizedMirrors || shouldSyncNormalizedMirrorTables())
  ) {
    if (ctx.reconMode === "relational") {
      const { reconcileClientReconFromGrids } = await import("./relationalReconService.js");
      await reconcileClientReconFromGrids(ctx, [tabName], {
        recordsOverride: {
          [tabName]: {
            values_grid: compactedValues,
            formulas_grid: formulasGrid || compactedValues,
            notes_grid: finalNotes,
            row_count: compactedValues.length,
            col_count: maxCols,
          },
        },
      }).catch((e) => console.warn("[masterEngineService] Recon Phase 4C sync warning:", e.message));
      return true;
    } else {
      await syncReconPeriodAndItemsFromGrid_(ctx, tabName, valuesGrid).catch((e) =>
        console.warn("[masterEngineService] Recon relational sync warning:", e.message)
      );
    }
  }
}

export function hashTabNameToSheetId_(tabName) {
  let h = 1000;
  const s = String(tabName || "");
  for (let i = 0; i < s.length; i++) {
    h = (h * 31 + s.charCodeAt(i)) & 0x3fffffff;
  }
  return h;
}

export const _pendingClientTabsByClient = new Map();

export const _pendingClientCtxByClient = new Map();

export const _inFlightClientRecomputeByClient = new Map();

export const _unpersistedSkippedClientTabsByClient = new Map();

export const _pendingNotesChangedTabsByClient = new Map();

export const _pendingAllowClearAllNotesTabsByClient = new Map();

export const _activeRecomputeSourceTabsByClient = new Map();

export const _deferredBridgeStructOpsByClient = new Map();

export const PHASE5_FINANCIAL_TAB_SET_ = new Set([
  "Calcs",
  "Year0Data",
  "Performance",
  "Dashboard",
  "GPbyPL",
  "VAT",
  "Cash",
  "ErrorCheck",
  "KeyInfo",
]);

export const PHASE4_MASTER_TAB_SET_ = new Set([
  "InvFromApp",
  "RevFromApp",
  "JnlsFromApp",
  "PLFromApp",
  "Year0PLFromApp",
  "DataFromCRM",
  "DataFromTime",
  "ProjectsFromTime",
  "CRMList",
  "CRMComp",
  "InvAppList",
  "InvDashList",
  "InvComp",
  "JnlAppList",
  "DirDashList",
  "DirComp",
  "PLComp",
  "TimeComp",
]);

/**
 * Extracts structured settings from a KeyInfo 2D grid and upserts public.tenant_key_info
 */
export async function syncStructuredKeyInfoFromGrid_(ctx, keyInfoGrid, extraGrids = {}) {
  const supabase = getSupabaseAdmin();
  const hasKi =
    Array.isArray(keyInfoGrid) ||
    Array.isArray(extraGrids?.masterKeyInfoGrid) ||
    Array.isArray(extraGrids?.clientKeyInfoGrid);
  const hasDca = Array.isArray(extraGrids?.dataChgAlertGrid);
  if (!supabase || (!hasKi && !hasDca) || !ctx?.clientId) return;

  const { data: existingRows } = await supabase
    .from("tenant_key_info")
    .select("*")
    .eq("client_id", ctx.clientId)
    .limit(1);

  const payload = extractTypedKeyInfoFromGrids({
    clientId: ctx.clientId,
    clientName: ctx.clientName,
    normalizedKey: ctx.normalizedKey || normalizeClientKey_(ctx.clientName),
    masterKeyInfoGrid: extraGrids?.masterKeyInfoGrid || (Array.isArray(keyInfoGrid) ? keyInfoGrid : null),
    clientKeyInfoGrid: extraGrids?.clientKeyInfoGrid || null,
    dataChgAlertGrid: extraGrids?.dataChgAlertGrid || null,
    outgoingsA112: extraGrids?.outgoingsA112 ?? null,
    existingTenantKeyInfo: existingRows?.[0] || null,
    preserveMasterOnlyFields: Boolean(extraGrids?.preserveMasterOnlyFields),
  });

  await upsertTenantKeyInfo(ctx, payload, { supabase });
}

export function parseNumericVal_(val) {
  if (typeof val === "number") return isNaN(val) ? 0 : val;
  if (val == null || val === "") return 0;
  const s = String(val).trim();
  const isParen = /^\(.*\)$/.test(s);
  const cleaned = s.replace(/[()£$€,\s]/g, "");
  const num = parseFloat(cleaned);
  if (isNaN(num)) return 0;
  return isParen ? -Math.abs(num) : num;
}

/**
 * Extracts structured Bank Recon period summary and items from a Recon YYMM grid
 */
export async function syncReconPeriodAndItemsFromGrid_(ctx, monthKey, grid) {
  if (ctx.reconMode === "native" || ctx.gridStorageRetired) {
    const { reconcileClientReconFromGrids } = await import("./relationalReconService.js");
    await reconcileClientReconFromGrids(ctx, [monthKey], {
      gridsOverride: { [monthKey]: grid },
    });
    return;
  }
  const supabase = getSupabaseAdmin();
  if (!supabase || !Array.isArray(grid) || !/^\d{4}$/.test(monthKey)) return;

  const yy = monthKey.slice(0, 2);
  const mm = monthKey.slice(2, 4);
  const isoMonth = `20${yy}-${mm}`;

  const da1Raw = String(grid[0]?.[colLetterToIdx0("DA")] ?? "").trim();
  const accountingPlatform = da1Raw.toLowerCase().includes("quick") ? "Quickbooks" : "Xero";
  const cr2Raw = grid[1]?.[colLetterToIdx0("CR")];
  const isComplete = Boolean(cr2Raw === true || String(cr2Raw ?? "").trim().toUpperCase() === "TRUE");

  // Totals in U3:X16 (rows 2..15, cols 20..23)
  const actualsSummary = {};
  for (let r = 2; r <= 15; r++) {
    const label = String(grid[r]?.[20] ?? "").trim();
    if (!label || label.toLowerCase() === "total") continue;
    actualsSummary[label] = {
      out: String(grid[r]?.[21] ?? ""),
      in: String(grid[r]?.[22] ?? ""),
      net: parseNumericVal_(grid[r]?.[23]),
      formattedNet: String(grid[r]?.[23] ?? "£0.00"),
    };
  }

  await supabase.from("bank_recon_periods").upsert(
    {
      client_id: ctx.clientId,
      client_name: ctx.clientName,
      month_key: monthKey,
      iso_month: isoMonth,
      accounting_platform: accountingPlatform,
      is_complete: isComplete,
      actuals_summary: actualsSummary,
      updated_at: new Date().toISOString(),
    },
    { onConflict: "client_id,month_key" }
  );

  // Extract reconciled bank transactions (A3:Q200 -> rows 2..199) and unreconciled items (CD4:CN60 -> rows 3..59, cols 81..91)
  const itemsToInsert = [];
  for (let r = 2; r < Math.min(grid.length, 200); r++) {
    const row = grid[r] || [];
    const txnDate = formatCellForDisplay("recon", monthKey, r, 1, row[1] || row[0], grid);
    const accountName = String(row[2] || "").trim();
    const payee = String(row[3] || row[4] || "").trim();
    const particulars = String(row[4] || "").trim();
    const ref = String(row[6] || row[5] || "").trim();
    const outAmt = parseNumericVal_(row[8]);
    const inAmt = parseNumericVal_(row[9]);
    const category = String(row[16] || "").trim();
    if (!txnDate && !payee && !outAmt && !inAmt) continue;
    itemsToInsert.push({
      client_id: ctx.clientId,
      client_name: ctx.clientName,
      month_key: monthKey,
      item_type: "reconciled",
      row_index: r + 1,
      is_reconciled: true,
      txn_date: txnDate,
      account_name: accountName,
      payee,
      particulars,
      reference: ref,
      out_amount: outAmt,
      in_amount: inAmt,
      net_amount: inAmt - outAmt,
      vat_amount: 0,
      category,
    });
  }

  const colCD = colLetterToIdx0("CD"); // 81
  for (let r = 3; r < Math.min(grid.length, 60); r++) {
    const row = grid[r] || [];
    const dateVal = row[colCD + 2] ?? row[colCD]; // CF for Xero, CD for QB
    const txnDate = formatCellForDisplay("recon", monthKey, r, colCD + 2, dateVal, grid);
    const payee = String(row[colCD + 3] || "").trim(); // CG
    const particulars = String(row[colCD + 4] || "").trim(); // CH
    const rawAmt = parseNumericVal_(row[colCD + 5]); // CI
    const cat = String(row[colCD + 9] || "").trim(); // CM
    const vatApplies = String(row[colCD + 10] || "No").trim(); // CN
    const vatAmt = vatApplies.toLowerCase() === "yes" ? Math.round(Math.abs(rawAmt) * (20 / 120) * 100) / 100 : 0;
    const netAmt = Math.round((Math.abs(rawAmt) - vatAmt) * 100) / 100;
    if (!txnDate && !payee && !rawAmt) continue;
    itemsToInsert.push({
      client_id: ctx.clientId,
      client_name: ctx.clientName,
      month_key: monthKey,
      item_type: "unreconciled",
      row_index: r + 1,
      is_reconciled: false,
      txn_date: txnDate,
      account_name: "",
      payee,
      particulars,
      reference: "",
      out_amount: rawAmt < 0 ? Math.abs(rawAmt) : 0,
      in_amount: rawAmt > 0 ? rawAmt : 0,
      net_amount: netAmt,
      vat_amount: vatAmt,
      category: cat,
      vat_applies: vatApplies,
      is_excluded: false,
    });
  }

  await supabase
    .from("bank_recon_items")
    .delete()
    .eq("client_name", ctx.clientName)
    .eq("month_key", monthKey);

  if (itemsToInsert.length > 0) {
    for (let i = 0; i < itemsToInsert.length; i += 200) {
      await supabase.from("bank_recon_items").insert(itemsToInsert.slice(i, i + 200));
    }
  }
}

/**
 * Synchronizes the 5 Stage 4 structured relational tables (client_jobs, client_outgoings,
 * client_salaries, client_budgets_and_targets, client_cash_balances) when those tables exist in Supabase.
 */
let _stage4TablesVerified = false;

const _inFlightStage4SyncByClient = new Map();

export async function syncStructuredClientTablesFromGrids_(ctx, grids, changedTabs = null, options = {}) {
  if (!options?.force && !shouldSyncNormalizedMirrorTables()) return;
  const clientKey = String(ctx?.clientName || "").trim().toLowerCase();
  if (!clientKey) {
    return syncStructuredClientTablesFromGridsImpl_(ctx, grids, changedTabs, options);
  }
  const prev = _inFlightStage4SyncByClient.get(clientKey) || Promise.resolve();
  const next = prev
    .catch(() => { })
    .then(() => syncStructuredClientTablesFromGridsImpl_(ctx, grids, changedTabs, options));
  _inFlightStage4SyncByClient.set(clientKey, next);
  try {
    await next;
  } finally {
    if (_inFlightStage4SyncByClient.get(clientKey) === next) {
      _inFlightStage4SyncByClient.delete(clientKey);
    }
  }
}

async function syncStructuredClientTablesFromGridsImpl_(ctx, grids, changedTabs = null, options = {}) {
  if (!options?.force && !shouldSyncNormalizedMirrorTables()) return;
  const supabase = getSupabaseAdmin();
  if (!supabase || !grids) return;
  const tabSet = changedTabs ? new Set(changedTabs) : null;

  if (!_stage4TablesVerified) {
    // Quick probe once per process to see if Stage 4 tables exist in Supabase
    const { error: probeErr } = await supabase.from("client_jobs").select("id").limit(1);
    if (probeErr) return; // 0004_stage4_client_sheet_engine.sql not applied yet
    _stage4TablesVerified = true;
  }

  const nowIso = new Date().toISOString();

  // 1. client_jobs (Confirmed & Pipeline)
  for (const [tabName, tabType] of [
    ["Confirmed", "confirmed"],
    ["Pipeline", "pipeline"],
  ]) {
    if (tabSet && !tabSet.has(tabName)) continue;
    const vGrid = grids[tabName]?.values;
    if (!Array.isArray(vGrid) || vGrid.length === 0) continue;
    const maxRow = findLastActiveClientJobRow_(vGrid, 1);
    const jobRows = [];
    for (let r = 1; r <= maxRow && r < vGrid.length; r++) {
      const row = vGrid[r] || [];
      const cName = String(row[0] ?? "").trim();
      const jName = String(row[1] ?? "").trim();
      const totalVal = parseNumericVal_(row[32]);
      if (!cName && !jName && !totalVal) continue;
      jobRows.push({
        client_id: ctx.clientId,
        client_name: ctx.clientName,
        tab_type: tabType,
        row_index: r + 1,
        sort_order: r,
        customer_name: cName,
        job_name: jName,
        project_code: String(row[2] ?? "").trim(),
        date_confirmed: formatCellForDisplay("client", tabName, r, 3, row[3], vGrid),
        lead_source: String(row[5] ?? "").trim(),
        job_type: String(row[35] ?? "Project").trim(),
        product_line: String(row[6] ?? "").trim(),
        start_date: formatCellForDisplay("client", tabName, r, 37, row[37], vGrid),
        end_date: formatCellForDisplay("client", tabName, r, 38, row[38], vGrid),
        likelihood_pct: parseNumericVal_(row[39] ?? 1),
        total_revenue: totalVal,
        total_direct_costs: parseNumericVal_(row[33]),
        raw_row: row.slice(0, 108),
        updated_at: nowIso,
      });
    }
    const { error: delErr } = await supabase
      .from("client_jobs")
      .delete()
      .eq("client_name", ctx.clientName)
      .eq("tab_type", tabType);
    if (delErr) {
      console.warn(`[masterEngineService] client_jobs delete error (${ctx.clientName}/${tabType}):`, delErr.message);
    }
    for (let i = 0; i < jobRows.length; i += 200) {
      const { error: insErr } = await supabase.from("client_jobs").insert(jobRows.slice(i, i + 200));
      if (insErr) {
        console.warn(`[masterEngineService] client_jobs insert error (${ctx.clientName}/${tabType}):`, insErr.message);
      }
    }
  }

  // 2. client_outgoings (Outgoings)
  if (!tabSet || tabSet.has("Outgoings")) {
    const outGrid = grids.Outgoings?.values;
    if (Array.isArray(outGrid) && outGrid.length > 0) {
      const outNotes = grids.Outgoings?.notes || {};
      const mHeaders = (outGrid[0] || []).slice(6, 48).map((v, i) => formatCellForDisplay("client", "Outgoings", 0, 6 + i, v, outGrid));
      const outRows = [];
      for (let r = 11; r < Math.min(outGrid.length, 310); r++) {
        const row = outGrid[r] || [];
        const catName = String(row[0] ?? "").trim();
        if (!catName) continue;
        const monthlyAmounts = {};
        const monthlyNotes = {};
        for (let c = 6; c <= 47; c++) {
          const mKey = mHeaders[c - 6] || `Col_${c}`;
          const v = row[c];
          if (v !== "" && v !== null && v !== undefined) monthlyAmounts[mKey] = parseNumericVal_(v);
          const nk = `${r}:${c}`;
          if (outNotes[nk]) monthlyNotes[mKey] = outNotes[nk];
        }
        outRows.push({
          client_id: ctx.clientId,
          client_name: ctx.clientName,
          section: r < 110 ? "contractor" : r < 120 ? "cos_topup" : "expense",
          row_index: r + 1,
          label: catName,
          vat_applicable: String(row[1] ?? "No").trim(),
          invoice_status: String(row[2] ?? "").trim(),
          pay_status: String(row[3] ?? "").trim(),
          delivery_pct: parseNumericVal_(row[4]),
          likelihood_pct: parseNumericVal_(row[5] ?? 1),
          monthly_values: monthlyAmounts,
          cell_notes: monthlyNotes,
          raw_row: row.slice(0, 50),
          updated_at: nowIso,
        });
      }
      const { error: delOutErr } = await supabase.from("client_outgoings").delete().eq("client_name", ctx.clientName);
      if (delOutErr) {
        console.warn(`[masterEngineService] client_outgoings delete error (${ctx.clientName}):`, delOutErr.message);
      }
      for (let i = 0; i < outRows.length; i += 200) {
        const { error: insOutErr } = await supabase.from("client_outgoings").insert(outRows.slice(i, i + 200));
        if (insOutErr) {
          console.warn(`[masterEngineService] client_outgoings insert error (${ctx.clientName}):`, insOutErr.message);
        }
      }
    }
  }

  // 3. client_salaries (Salaries)
  if (!tabSet || tabSet.has("Salaries")) {
    const salGrid = grids.Salaries?.values;
    if (Array.isArray(salGrid) && salGrid.length > 0) {
      const salRows = [];
      for (let r = 3; r < Math.min(salGrid.length, 65); r++) {
        const row = salGrid[r] || [];
        const sName = String(row[0] ?? "").trim();
        const sRole = String(row[1] ?? "").trim();
        const annual = parseNumericVal_(row[2]);
        if (!sName && !sRole && !annual) continue;
        salRows.push({
          client_id: ctx.clientId,
          client_name: ctx.clientName,
          row_index: r + 1,
          sort_order: r,
          employee_name: sName,
          role_title: sRole,
          fte_salary: annual,
          fte_fraction: parseNumericVal_(row[3] ?? 1),
          start_date: formatCellForDisplay("client", "Salaries", r, 4, row[4], salGrid),
          end_date: formatCellForDisplay("client", "Salaries", r, 5, row[5], salGrid),
          delivery_pct: parseNumericVal_(row[6]),
          student_loan_plan: String(row[7] ?? "None").trim(),
          pension_opt_in: String(row[8] ?? "Yes").trim(),
          raw_row: row.slice(0, 270),
          updated_at: nowIso,
        });
      }
      const { error: delSalErr } = await supabase.from("client_salaries").delete().eq("client_name", ctx.clientName);
      if (delSalErr) {
        console.warn(`[masterEngineService] client_salaries delete error (${ctx.clientName}):`, delSalErr.message);
      }
      if (salRows.length > 0) {
        const { error: insSalErr } = await supabase.from("client_salaries").insert(salRows);
        if (insSalErr) {
          console.warn(`[masterEngineService] client_salaries insert error (${ctx.clientName}):`, insSalErr.message);
        }
      }
    }
  }

  // 4. client_budgets_and_targets (Budget & NBtoFind)
  for (const [tabName, modelType] of [
    ["Budget", "budget"],
    ["NBtoFind", "nb_to_find"],
  ]) {
    if (tabSet && !tabSet.has(tabName)) continue;
    const bGrid = grids[tabName]?.values;
    if (!Array.isArray(bGrid) || bGrid.length === 0) continue;
    const bRows = [];
    for (let r = 1; r < Math.min(bGrid.length, 260); r++) {
      const row = bGrid[r] || [];
      const lbl = String(row[0] ?? "").trim();
      if (!lbl) continue;
      bRows.push({
        client_id: ctx.clientId,
        client_name: ctx.clientName,
        model_type: modelType,
        row_index: r + 1,
        line_key: `R${r + 1}`,
        label: lbl,
        raw_row: row.slice(0, 60),
        updated_at: nowIso,
      });
    }
    const { error: delBudErr } = await supabase
      .from("client_budgets_and_targets")
      .delete()
      .eq("client_name", ctx.clientName)
      .eq("model_type", modelType);
    if (delBudErr) {
      console.warn(`[masterEngineService] client_budgets_and_targets delete error (${ctx.clientName}/${modelType}):`, delBudErr.message);
    }
    for (let i = 0; i < bRows.length; i += 200) {
      const { error: insBudErr } = await supabase.from("client_budgets_and_targets").insert(bRows.slice(i, i + 200));
      if (insBudErr) {
        console.warn(`[masterEngineService] client_budgets_and_targets insert error (${ctx.clientName}/${modelType}):`, insBudErr.message);
      }
    }
  }

  // 5. client_cash_balances (Cash)
  if ((!tabSet || tabSet.has("Cash")) && Array.isArray(grids.Cash?.values) && grids.Cash.values.length > 0) {
    const cashGrid = grids.Cash.values;
    const cashRow0 = cashGrid[0] || [];
    const cashRows = [];
    for (let c = 1; c < cashRow0.length; c++) {
      const mDate = formatCellForDisplay("client", "Cash", 0, c, cashRow0[c], cashGrid);
      if (!mDate) continue;
      cashRows.push({
        client_id: ctx.clientId,
        client_name: ctx.clientName,
        month_date: mDate,
        col_index: c + 1,
        account_balances: {
          opening_balance: parseNumericVal_(cashGrid[3]?.[c]),
          forecast_closing_balance: parseNumericVal_(cashGrid[33]?.[c]),
          actual_closing_balance:
            cashGrid[35]?.[c] !== "" && cashGrid[35]?.[c] !== undefined ? parseNumericVal_(cashGrid[35]?.[c]) : null,
        },
        adjustments: {},
        updated_at: nowIso,
      });
    }
    const { error: delCashErr } = await supabase.from("client_cash_balances").delete().eq("client_name", ctx.clientName);
    if (delCashErr) {
      console.warn(`[masterEngineService] client_cash_balances delete error (${ctx.clientName}):`, delCashErr.message);
    }
    if (cashRows.length > 0) {
      const { error: insCashErr } = await supabase.from("client_cash_balances").insert(cashRows);
      if (insCashErr) {
        console.warn(`[masterEngineService] client_cash_balances insert error (${ctx.clientName}):`, insCashErr.message);
      }
    }
  }
}
