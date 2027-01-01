// Split module from masterEngineService.js (masterEngineCore.js)
import { getSupabaseAdmin, isSupabaseConfigured, fetchAllPagedRows } from "./supabaseClient.js";
import { redisClient } from "./redisClient.js";
import { extractSheetIdFromUrl } from "./sheetUtils.js";
import { asCleanString } from "../utils/helpers.js";
import { formatCellForDisplay, normalizeCellForStorage } from "./utils/sheetValueUtils.js";
import { compactGrid2D } from "./utils/sheetPrimitives.js";
import { extractTypedKeyInfoFromGrids, upsertTenantKeyInfo } from "./tenantKeyInfoService.js";

export const STAGE2_TABLES = [
  { name: "tenant_key_info", label: "Tenant KeyInfo & settings" },
  { name: "accounting_invoices", label: "Accounting invoices (InvFromApp)" },
  { name: "accounting_direct_costs", label: "Direct costs & bills (JnlsFromApp)" },
  { name: "accounting_pl_lines", label: "P&L monthly lines (PLFromApp)" },
  { name: "crm_deals_raw", label: "CRM deals (DataFromCRM)" },
  { name: "time_entries_raw", label: "Time entries (TimeComp)" },
  { name: "bank_recon_periods", label: "Bank recon periods (YYMM)" },
  { name: "bank_recon_items", label: "Bank recon transactions & items" },
  { name: "bank_recon_learning_map", label: "Bank recon category learning map" },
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
  byClientId: new Map(),
  expiresAt: 0,
  inFlight: null,
};

const UUID_REGEX_CTX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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
  if (_sheetContextCache.byClientId) _sheetContextCache.byClientId.clear();
}

export function invalidateMasterEngineCache(clientName = null, sheetRole = null, tabNames = null, options = {}) {
  if (options?.invalidateSheetContext || (!clientName && options?.invalidateSheetContext !== false)) {
    _sheetContextCache.expiresAt = 0;
  }
  if (!sheetRole || sheetRole === "client") {
    import("./relationalFinancialsService.js")
      .then(({ invalidateClientRelationalFinancialsCache }) => invalidateClientRelationalFinancialsCache(clientName))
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
  import("./mgmtRepEngine.js")
    .then(({ invalidateMgmtRepCache }) => invalidateMgmtRepCache(clientName))
    .catch(() => { });
}

/**
 * Returns true if a sheet ID is a synthetic Supabase-only virtual identifier (no Google Sheet exists).
 */
export function isVirtualSupabaseSheetId(id) {
  const s = String(id || "").trim();
  return !s || s.startsWith("sb-") || s.startsWith("supabase::");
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
export async function resolveSupabaseSheetContext({
  clientId = "",
  spreadsheetId = "",
  clientSheetId = "",
  masterSheetId = "",
  reconSheetId = "",
  clientName = "",
} = {}) {
  if (!isSupabaseConfigured()) return null;
  const now = Date.now();

  if (now >= _sheetContextCache.expiresAt || _sheetContextCache.byClientName.size === 0 || !_sheetContextCache.byClientId) {
    const supabase = getSupabaseAdmin();
    if (!supabase) return null;
    if (!_sheetContextCache.inFlight) {
      _sheetContextCache.inFlight = (async () => {
        try {
          let { data, error } = await supabase
            .from("clients")
            .select("id, client_name, normalized_key, client_sheet_id, master_sheet_id, recon_sheet_id, alerts_exec_mode, metadata");
          if (error) {
            const fallbackRes = await supabase
              .from("clients")
              .select("id, client_name, normalized_key, client_sheet_id, master_sheet_id, recon_sheet_id, metadata");
            data = fallbackRes.data;
            error = fallbackRes.error;
          }
          if (!error && Array.isArray(data)) {
            const bySheetId = new Map();
            const byClientName = new Map();
            const byClientId = new Map();
            for (const row of data) {
              const normKey = String(row.normalized_key || normalizeClientKey_(row.client_name || "")).trim();
              const cId =
                extractSheetIdFromUrl(row.client_sheet_id) ||
                String(row.client_sheet_id || "").trim() ||
                (normKey ? `sb-client-${normKey}` : "");
              const mId =
                extractSheetIdFromUrl(row.master_sheet_id) ||
                String(row.master_sheet_id || "").trim() ||
                (normKey ? `sb-master-${normKey}` : "");
              const rId =
                extractSheetIdFromUrl(row.recon_sheet_id) ||
                String(row.recon_sheet_id || "").trim() ||
                (normKey ? `sb-recon-${normKey}` : "");
              const entry = {
                clientId: row.id,
                clientName: row.client_name,
                normalizedKey: normKey,
                masterMode: "supabase",
                clientMode: "supabase",
                jobsMode: "relational",
                jobsReadMode: "relational",
                inputsMode: "relational",
                inputsReadMode: "relational",
                masterIngestionMode: "relational",
                masterReadMode: "relational",
                reconMode: "relational",
                reconReadMode: "relational",
                financialsMode: "relational",
                financialsReadMode: "relational",
                clientComputeMode: "native",
                masterComputeMode: "native",
                connectorPullMode: "native",
                syncOrchestratorMode: "native",
                gridStorageRetired: true,
                comparisonExecMode: "relational",
                jobsWriteMode: "relational_direct",
                proactiveExecMode: "relational",
                calcExecMode: "relational",
                automatorExecMode: "native",
                phase8Mode: "pure_relational",
                phase9CalcMode: "pure_relational",
                bridgeCodecMode: "direct_sql",
                stage1ReadMode: resolveStage1ReadMode_(row),
                stage2WriteMode: resolveStage2WriteMode_(row),
                stage3AutomatorMode: resolveStage3AutomatorMode_(row),
                sheetBridgeMode: String(row.metadata?.sheet_bridge_mode || "off").trim().toLowerCase(),
                alerts_exec_mode: row.alerts_exec_mode || null,
                alertsExecMode: String(row.alerts_exec_mode || row.metadata?.alerts_exec_mode || "legacy").trim().toLowerCase(),
                metadata: row.metadata && typeof row.metadata === "object" ? row.metadata : {},
                clientSheetId: cId,
                masterSheetId: mId,
                reconSheetId: rId,
              };
              if (row.id) byClientId.set(String(row.id).trim().toLowerCase(), entry);
              byClientName.set(String(row.client_name || "").trim().toLowerCase(), entry);
              if (normKey) byClientName.set(normKey.toLowerCase(), entry);
              if (mId) bySheetId.set(mId, { ...entry, sheetRole: "master" });
              if (rId) bySheetId.set(rId, { ...entry, sheetRole: "recon" });
              if (cId) bySheetId.set(cId, { ...entry, sheetRole: "client" });
              if (normKey) {
                bySheetId.set(`sb-client-${normKey}`, { ...entry, sheetRole: "client" });
                bySheetId.set(`sb-master-${normKey}`, { ...entry, sheetRole: "master" });
                bySheetId.set(`sb-recon-${normKey}`, { ...entry, sheetRole: "recon" });
              }
            }
            _sheetContextCache = {
              bySheetId,
              byClientName,
              byClientId,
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

  const hasValidClientNameClaim_ = (entry) => {
    if (!entry) return false;
    if (clientName === undefined || clientName === null) return true;
    if (typeof clientName !== "string") return false;
    const rawClaim = clientName.trim();
    if (!rawClaim || rawClaim.toLowerCase() === "admin") return true;
    const claimLow = rawClaim.toLowerCase();
    const claimNorm = normalizeClientKey_(rawClaim);
    const entryName = String(entry.clientName || "").trim().toLowerCase();
    const entryNorm = String(entry.normalizedKey || "").trim().toLowerCase();
    return Boolean(
      (entryName && (entryName === claimLow || normalizeClientKey_(entryName) === claimNorm)) ||
      (entryNorm && (entryNorm === claimLow || entryNorm === claimNorm))
    );
  };

  const isVirtualId_ = (v) => /^sb-(?:client|master|recon)-/i.test(v);
  const trimmedClientId = asCleanString(clientId);
  let resolvedEntry = null;
  if (trimmedClientId && !isVirtualId_(trimmedClientId)) {
    const matchedById = _sheetContextCache.byClientId?.get(trimmedClientId.toLowerCase());
    if (!matchedById || !hasValidClientNameClaim_(matchedById)) return null;
    resolvedEntry = matchedById;
  }
  const sheetIdCandidates = [spreadsheetId, clientSheetId, masterSheetId, reconSheetId]
    .map((v) => asCleanString(v))
    .filter((v) => v && !isVirtualId_(v));
  for (const trimmedSp of sheetIdCandidates) {
    let matched = null;
    if (UUID_REGEX_CTX.test(trimmedSp)) {
      matched = _sheetContextCache.byClientId?.get(trimmedSp.toLowerCase()) || null;
    } else {
      const cleanId = extractSheetIdFromUrl(trimmedSp) || trimmedSp;
      matched = _sheetContextCache.bySheetId.get(cleanId) || null;
    }
    if (!matched || !hasValidClientNameClaim_(matched)) return null;
    if (resolvedEntry && matched.clientId !== resolvedEntry.clientId) return null;
    if (!resolvedEntry) resolvedEntry = matched;
  }
  if (resolvedEntry) return resolvedEntry;
  const fallbackSheetId = asCleanString(spreadsheetId) || asCleanString(clientSheetId) || asCleanString(masterSheetId) || asCleanString(reconSheetId);
  if (fallbackSheetId) {
    const cleanId = extractSheetIdFromUrl(fallbackSheetId) || fallbackSheetId;
    const matched = _sheetContextCache.bySheetId.get(cleanId);
    if (matched) return hasValidClientNameClaim_(matched) ? matched : null;
  }
  const cleanName = asCleanString(clientName).toLowerCase();
  if (cleanName) {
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
      "pure_entity"
  )
    .trim()
    .toLowerCase();
  return VALID_STAGE1_READ_MODES.has(raw) ? raw : "pure_entity";
}

export const VALID_STAGE2_WRITE_MODES = new Set(["legacy_grid", "shadow_entity", "pure_entity"]);

export function resolveStage2WriteMode_(ctxOrRow) {
  const raw = String(
    ctxOrRow?._forceStage2WriteMode ||
      ctxOrRow?.stage2WriteMode ||
      ctxOrRow?.stage2_write_mode ||
      ctxOrRow?.metadata?.stage2_write_mode ||
      "pure_entity"
  )
    .trim()
    .toLowerCase();
  return VALID_STAGE2_WRITE_MODES.has(raw) ? raw : "pure_entity";
}

export const VALID_STAGE3_AUTOMATOR_MODES = new Set(["legacy_grid", "shadow_entity", "pure_entity"]);

export function resolveStage3AutomatorMode_(ctxOrRow) {
  const raw = String(
    ctxOrRow?._forceStage3AutomatorMode ||
      ctxOrRow?.stage3AutomatorMode ||
      ctxOrRow?.stage3_automator_mode ||
      ctxOrRow?.metadata?.stage3_automator_mode ||
      "pure_entity"
  )
    .trim()
    .toLowerCase();
  return VALID_STAGE3_AUTOMATOR_MODES.has(raw) ? raw : "pure_entity";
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
  for (let r = 2; r < grid.length; r++) {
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
    const scanLimit = Math.max(120, grid.length);
    for (let r = 2; r < scanLimit; r++) {
      if (!String(grid[r]?.[103] || "").trim()) {
        targetR = r;
        break;
      }
    }
    if (targetR === -1) {
      targetR = scanLimit;
    }
    while (grid.length <= targetR) grid.push([]);
    const row = grid[targetR] || [];
    while (row.length < 105) row.push("");
    row[103] = origCatNameByLower.get(catLower) || catLower;
    row[104] = Math.round(sumCp * mult * 100) / 100;
    grid[targetR] = row;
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

  const { error: reconPeriodErr } = await supabase.from("bank_recon_periods").upsert(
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
  if (reconPeriodErr) {
    throw new Error(`Failed upserting bank_recon_periods for ${monthKey}: ${reconPeriodErr.message}`);
  }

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

  const { data: prevReconItems, error: prevReconErr } = await fetchAllPagedRows((from, to) =>
    supabase
      .from("bank_recon_items")
      .select("*")
      .eq("client_name", ctx.clientName)
      .eq("month_key", monthKey)
      .order("id", { ascending: true })
      .range(from, to)
  );
  if (prevReconErr) {
    throw new Error(`Failed snapshotting bank_recon_items for ${monthKey}: ${prevReconErr.message}`);
  }

  const { error: delReconErr } = await supabase
    .from("bank_recon_items")
    .delete()
    .eq("client_name", ctx.clientName)
    .eq("month_key", monthKey);
  if (delReconErr) {
    throw new Error(`Failed deleting bank_recon_items for ${monthKey}: ${delReconErr.message}`);
  }

  if (itemsToInsert.length > 0) {
    try {
      for (let i = 0; i < itemsToInsert.length; i += 200) {
        const { error: insReconErr } = await supabase.from("bank_recon_items").insert(itemsToInsert.slice(i, i + 200));
        if (insReconErr) {
          throw new Error(`Failed inserting bank_recon_items for ${monthKey}: ${insReconErr.message}`);
        }
      }
    } catch (reconReplaceErr) {
      const rbErrors = [];
      if (Array.isArray(prevReconItems) && prevReconItems.length > 0) {
        const { error: rbDelErr } = await supabase.from("bank_recon_items").delete().eq("client_name", ctx.clientName).eq("month_key", monthKey);
        if (rbDelErr) {
          console.error(`[masterEngineCore] Rollback delete bank_recon_items failed for ${ctx.clientName}/${monthKey}:`, rbDelErr.message);
          rbErrors.push(`delete: ${rbDelErr.message}`);
        }
        for (let i = 0; i < prevReconItems.length; i += 200) {
          const { error: rbInsErr } = await supabase.from("bank_recon_items").insert(prevReconItems.slice(i, i + 200));
          if (rbInsErr) {
            console.error(`[masterEngineCore] Rollback insert bank_recon_items chunk ${i} failed for ${ctx.clientName}/${monthKey}:`, rbInsErr.message);
            rbErrors.push(`insert[${i}]: ${rbInsErr.message}`);
          }
        }
      }
      if (rbErrors.length > 0) {
        throw new Error(`${reconReplaceErr?.message || String(reconReplaceErr)} (rollback failures: ${rbErrors.join("; ")})`);
      }
      throw reconReplaceErr;
    }
  }
}

// Stage-4 zombie mirror tables (`client_jobs`, `client_outgoings`, `client_salaries`, `client_budgets_and_targets`, `client_cash_balances`) retired in Phase 11 Stage 1.
