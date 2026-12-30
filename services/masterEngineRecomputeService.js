// Split module from masterEngineService.js (masterEngineRecomputeService.js)
import { waitUntil } from "@vercel/functions";
import { getSupabaseAdmin } from "./supabaseClient.js";
import { tryCaptureDeferredProjectionCommit_, scheduleOrRunInteractivePureRecalc, withDeferredClientCommit } from "./deferredCommitAndRecalcCoordinator.js";
export { withDeferredClientCommit };
import { redisClient, ensureRedisConnected } from "./redisClient.js";
import {
  parseA1Range,
  PHASE4_MASTER_TAB_SET_,
  _deferredBridgeStructOpsByClient,
  _pendingClientTabsByClient,
  _unpersistedSkippedClientTabsByClient,
  _inFlightClientRecomputeByClient,
  findLastActiveClientJobRow_,
  trimTrailingEmptyCells_,
  _pendingClientCtxByClient,
  _pendingNotesChangedTabsByClient,
  _pendingAllowClearAllNotesTabsByClient,
  _activeRecomputeSourceTabsByClient,
  CORE_CLIENT_TABS,
  PHASE5_FINANCIAL_TAB_SET_,
  invalidateMasterEngineCache,
  bumpCrossInstanceTabRevision_,
  PROTOTYPE_KEYS,
  resolveSupabaseSheetContext,
  _useClientRoleFallback,
  syncStructuredKeyInfoFromGrid_,
} from "./masterEngineCore.js";
import {
  MASTER_COMP_AFFECTING_CLIENT_TABS,
  mapClientTabsToMasterCompDomains as mapClientTabsToMasterCompDomains_,
} from "./relationalDomainTables.js";

export function mapUpdatedClientTabsToDirtyDomains_(tabs = []) {
  if (!Array.isArray(tabs) || tabs.length === 0) return null;
  const NON_CALC_TABS = new Set(["Report", "DataForReport", "Sessions", "AppLog", "Welcome"]);
  const TAB_TO_DOMAIN = {
    Cash: "cash",
    Year0Data: "year0",
    VAT: "vat",
    GPbyPL: "gp_by_pl",
    Dashboard: "dashboard",
    Performance: "performance",
    Budget: "budget",
    NBtoFind: "nb_to_find",
    Salaries: "salaries",
    Outgoings: "outgoings",
    OutgNotes: "outgoings",
    Confirmed: "confirmed",
    ConfCalcs: "confirmed",
    Delivered: "confirmed",
    Pipeline: "pipeline",
    PipeCalcs: "pipeline",
  };
  const domains = new Set();
  for (const rawTab of tabs) {
    const t = String(rawTab || "").trim();
    if (!t || NON_CALC_TABS.has(t)) continue;
    const mapped = TAB_TO_DOMAIN[t];
    if (!mapped) return null; // KeyInfo or unknown tab triggers full DAG pass
    domains.add(mapped);
  }
  return domains.size > 0 ? [...domains] : null;
}

export function isNonFormulaKeyInfoOnlyUpdates_(updatesList) {
  if (!Array.isArray(updatesList) || updatesList.length === 0) return false;
  return updatesList.every((u) => {
    const p = u?.parsed || (u?.range ? parseA1Range(u.range) : null);
    return Boolean(p && p.tabName === "KeyInfo" && (p.startRow0 ?? 0) >= 119);
  });
}

function areCellValuesEqual_(a, b) {
  const na = a === undefined || a === null ? "" : a;
  const nb = b === undefined || b === null ? "" : b;
  if (na === nb) return true;
  return String(na) === String(nb);
}

export function collectChangedTabRanges_(prevVals, prevForms, nextVals, nextForms, updates) {
  const changedUpdates = [];
  const changedCells = [];
  for (const u of updates) {
    const p = u?.parsed;
    if (!p) continue;
    const rows = Array.isArray(u.values) ? u.values : [];
    const startR0 = p.startRow0 ?? 0;
    const startC0 = p.startCol0 ?? 0;
    const numRows = Math.max(rows.length, p.endRow0 !== null && p.endRow0 !== undefined ? p.endRow0 - startR0 + 1 : 0);
    let updateChanged = false;
    for (let dr = 0; dr < numRows; dr++) {
      const r0 = startR0 + dr;
      const rowVals = Array.isArray(rows[dr]) ? rows[dr] : [];
      const numCols = Math.max(rowVals.length, p.endCol0 !== null && p.endCol0 !== undefined ? p.endCol0 - startC0 + 1 : 0);
      for (let dc = 0; dc < numCols; dc++) {
        const c0 = startC0 + dc;
        const vChanged = !areCellValuesEqual_(prevVals?.[r0]?.[c0], nextVals?.[r0]?.[c0]);
        const fChanged = !areCellValuesEqual_(prevForms?.[r0]?.[c0], nextForms?.[r0]?.[c0]);
        if (vChanged || fChanged) {
          updateChanged = true;
          changedCells.push({ r0, c0 });
        }
      }
    }
    if (updateChanged) {
      changedUpdates.push(u);
    }
  }
  return {
    changed: changedUpdates.length > 0,
    changedUpdates,
    changedCells,
  };
}

export function getAffectedMasterDomainsFromChanges_(changedTabs, changedCellsByTab = new Map()) {
  const tabsSet = new Set(changedTabs);
  let needsCrm =
    tabsSet.has("CRMComp") ||
    tabsSet.has("DataFromCRM") ||
    tabsSet.has("CRMList") ||
    tabsSet.has("ConfCalcs") ||
    tabsSet.has("PipeCalcs") ||
    tabsSet.has("Performance");
  let needsPl =
    tabsSet.has("PLComp") ||
    tabsSet.has("PLFromApp") ||
    tabsSet.has("Year0PLFromApp") ||
    tabsSet.has("PLAdds");
  let needsInv =
    tabsSet.has("InvFromApp") ||
    tabsSet.has("InvAppList") ||
    tabsSet.has("InvDashList") ||
    tabsSet.has("InvComp") ||
    tabsSet.has("ConfCalcs");
  let needsDir =
    tabsSet.has("JnlsFromApp") ||
    tabsSet.has("JnlAppList") ||
    tabsSet.has("DirDashList") ||
    tabsSet.has("DirComp") ||
    tabsSet.has("ConfCalcs") ||
    tabsSet.has("PipeCalcs") ||
    tabsSet.has("Performance") ||
    tabsSet.has("Outgoings") ||
    tabsSet.has("OutgNotes") ||
    tabsSet.has("Salaries") ||
    tabsSet.has("Budget") ||
    tabsSet.has("NBtoFind") ||
    tabsSet.has("Dashboard");
  let needsYear0 =
    tabsSet.has("Year0PLFromApp") ||
    tabsSet.has("Year0Data");
  let needsTime =
    tabsSet.has("DataFromTime") ||
    tabsSet.has("TimeComp");

  if (tabsSet.has("DataChgAlert")) {
    const dcaCells = changedCellsByTab.get("DataChgAlert");
    if (!Array.isArray(dcaCells) || dcaCells.length === 0) {
      needsCrm = true;
    } else {
      for (const { r0, c0 } of dcaCells) {
        if (r0 >= 57 && r0 <= 81 && c0 <= 5) {
          needsCrm = true;
        }
      }
    }
  }

  if (tabsSet.has("KeyInfo")) {
    const kiCells = changedCellsByTab.get("KeyInfo");
    if (!Array.isArray(kiCells) || kiCells.length === 0) {
      needsCrm = true;
      needsPl = true;
      needsInv = true;
      needsDir = true;
      needsYear0 = true;
      needsTime = true;
    } else {
      for (const { r0, c0 } of kiCells) {
        // B2: tracker start date
        if (r0 === 1 && c0 === 1) {
          needsCrm = true;
          needsPl = true;
          needsInv = true;
          needsDir = true;
          needsYear0 = true;
          needsTime = true;
        } else if (r0 === 3 && c0 === 16) {
          // Q4: accounting tool
          needsInv = true;
          needsDir = true;
          needsPl = true;
        } else if (r0 === 8 && c0 === 1) {
          // B9: VAT rate
          needsInv = true;
          needsDir = true;
        } else if ((r0 === 14 && c0 === 1) || (r0 === 7 && c0 === 3)) {
          // B15 (revenue focus), D8 (direct costs mode)
          needsDir = true;
          needsPl = true;
          needsYear0 = true;
        } else if (c0 === 45 && r0 >= 3 && r0 <= 39) {
          // AT4:AT40: contractors / pass-through manual categories
          needsDir = true;
        } else if (r0 >= 31 && r0 <= 74 && c0 >= 11 && c0 <= 13) {
          // L32:N75: CRM status mappings
          needsCrm = true;
        } else if (r0 >= 31 && r0 <= 74 && (c0 === 8 || c0 === 9)) {
          // I32:J75: Lead source mappings
          needsCrm = true;
          needsPl = true;
        } else if (r0 >= 22 && r0 <= 74 && (c0 === 4 || c0 === 5)) {
          // E23:F75: Product line mappings
          needsCrm = true;
          needsPl = true;
        } else if (r0 === 10 && c0 === 3) {
          // D11: Job costing style
          needsCrm = true;
        } else if (
          (r0 === 5 && c0 === 1) || // B6: VAT quarters
          (r0 === 15 && c0 === 1) || // B16
          (r0 === 0 && c0 === 2) || // C1
          (c0 === 6 && r0 >= 4 && r0 <= 103) // G5:G104
        ) {
          needsPl = true;
          if (r0 === 15 && c0 === 1) needsYear0 = true;
        } else if (c0 === 52 && r0 >= 1 && r0 <= 208) {
          // BA2:BA209: P&L category mappings
          needsPl = true;
          if (r0 <= 77) needsYear0 = true;
        } else if (r0 === 21 && c0 === 1) {
          // B22: Work hours per day
          needsTime = true;
        }
      }
    }
  }

  const nativeDomains = [];
  if (needsInv) nativeDomains.push("inv");
  if (needsDir) nativeDomains.push("dir");
  if (needsCrm) nativeDomains.push("crm");
  if (needsPl) nativeDomains.push("pl");
  if (needsTime) nativeDomains.push("time");

  return {
    needsCrm,
    needsPl,
    needsInv,
    needsDir,
    needsYear0,
    needsTime,
    anyAffected: needsCrm || needsPl || needsInv || needsDir || needsYear0 || needsTime,
    nativeDomains,
  };
}

/**
 * Mirrors Master KeyInfo or Budget cell writes onto the Client Sheet (when client_mode = 'sheet')
 * AND into the virtual Client Sheet in Supabase (when seeded or client_mode = 'supabase').
 */
export async function mirrorMasterWriteToClientSheetIfNeeded_(ctx, rawSheetsApi, rangeUpdates, options = {}) {
  if (!ctx) return;
  const clientDataUpdates = [];

  for (const item of rangeUpdates) {
    const parsed = item?.parsed || parseA1Range(item.range);
    if (parsed.tabName === "KeyInfo") {
      // Only mirror cells inside KeyInfo!A1:AZ150 (skipping C1/D1/E1/G1 sheet URL pointers on row 1 cols C..G)
      const sRow = parsed.startRow0 ?? 0;
      const sCol = parsed.startCol0 ?? 0;
      if (sRow <= 150 && sCol <= 51) {
        if (sRow === 0 && sCol >= 2 && sCol <= 6) continue;
        clientDataUpdates.push({
          range: item.range,
          values: item.values,
          parsed,
        });
      }
    } else if (parsed.tabName === "Budget") {
      clientDataUpdates.push({
        range: item.range,
        values: item.values,
        parsed,
      });
    }
  }

  if (clientDataUpdates.length === 0) return;

  if (rawSheetsApi && ctx.clientSheetId && ctx.clientMode === "sheet") {
    try {
      await rawSheetsApi.spreadsheets.values.batchUpdate({
        spreadsheetId: ctx.clientSheetId,
        requestBody: {
          valueInputOption: "USER_ENTERED",
          data: clientDataUpdates.map(({ range, values }) => ({ range, values })),
        },
      });
    } catch (err) {
      console.warn(`[masterEngineService] Direct Client Sheet mirror warning (${ctx.clientName}):`, err.message);
    }
  }

  // Also reflect mirrored changes directly in pure-relational Supabase engine when client_mode === 'supabase'
  if (ctx.clientMode === "supabase") {
    try {
      const updatedTabs = new Set();
      for (const u of clientDataUpdates) {
        if (u?.parsed?.tabName) updatedTabs.add(u.parsed.tabName);
      }
      if (updatedTabs.size > 0) {
        await commitDirectRelationalProjectionToEngine_(ctx, [...updatedTabs], {
          deferBackgroundRecompute: Boolean(options.deferBackgroundRecompute),
        });
      }
    } catch (err) {
      console.warn(`[masterEngineService] Relational Client mirror warning (${ctx.clientName}):`, err.message);
    }
  }
}

export async function recomputeMasterFormulasForTabs(ctx, updatedTabNames = [], rawSheetsApi = null) {
  return recomputeMasterFormulasAfterVirtualWrite_(ctx, updatedTabNames, rawSheetsApi);
}

export async function recomputeMasterFormulasAfterVirtualWrite_(ctx, updatedTabNames, rawSheetsApi, options = {}) {
  const forced = options.forcedDomains || null;
  const affected = forced
    ? {
        needsCrm: Boolean(forced.needsCrm),
        needsPl: Boolean(forced.needsPl),
        needsInv: Boolean(forced.needsInv),
        needsDir: Boolean(forced.needsDir),
        needsYear0: Boolean(forced.needsYear0),
        needsTime: Boolean(forced.needsTime),
        nativeDomains: [],
      }
    : getAffectedMasterDomainsFromChanges_(updatedTabNames);

  if (forced) {
    if (affected.needsInv) affected.nativeDomains.push("inv");
    if (affected.needsDir) affected.nativeDomains.push("dir");
    if (affected.needsCrm) affected.nativeDomains.push("crm");
    if (affected.needsPl) affected.nativeDomains.push("pl");
    if (affected.needsTime) affected.nativeDomains.push("time");
  }

  const anyAffected =
    affected.needsCrm ||
    affected.needsPl ||
    affected.needsInv ||
    affected.needsDir ||
    affected.needsYear0 ||
    affected.needsTime;
  if (!anyAffected) return [];

  if (!options.skipNativeComparisonRefresh && (ctx.masterComputeMode === "native" || ctx.comparisonExecMode === "relational")) {
    const { invalidateClientNativeMasterCompCache, computeAndPersistNativeMasterComparisons } = await import(
      "./nativeMasterComparisonService.js"
    );
    invalidateClientNativeMasterCompCache(ctx.clientName);
    await computeAndPersistNativeMasterComparisons(ctx, {
      source: "db",
      domains: affected.nativeDomains.length > 0 ? affected.nativeDomains : null,
    }).catch((e) => console.warn(`[masterEngineService] Master comparison recompute warning (${ctx.clientName}):`, e?.message));
  }

  const dirty = [];
  if (affected.needsDir || affected.needsPl) dirty.push("Outgoings");
  if (affected.needsYear0) dirty.push("Year0Data");
  return dirty;
}

export function stageDeferredBridgeStructOps_(clientName, requests, metaBySheetId, tabs = []) {
  const key = String(clientName || "").trim().toLowerCase();
  if (!key || !Array.isArray(requests) || requests.length === 0) return;
  let queue = _deferredBridgeStructOpsByClient.get(key);
  if (!queue) {
    queue = [];
    _deferredBridgeStructOpsByClient.set(key, queue);
  }
  queue.push({
    requests: structuredClone(requests),
    metaBySheetId: metaBySheetId instanceof Map ? new Map(metaBySheetId) : metaBySheetId,
    tabs: Array.isArray(tabs) ? [...tabs] : [],
  });
}

function hasDeferredBridgeStructOps_(ctx) {
  const key = String(ctx?.clientName || "").trim().toLowerCase();
  if (!key) return false;
  if (
    ctx.clientMode !== "supabase" ||
    ctx._suppressBridgeOutbound ||
    !ctx.sheetBridgeMode ||
    ctx.sheetBridgeMode === "off"
  ) {
    return false;
  }
  const queue = _deferredBridgeStructOpsByClient.get(key);
  return Boolean(queue && queue.length > 0);
}

async function drainAndRecordDeferredBridgeStructOps_(ctx) {
  const key = String(ctx?.clientName || "").trim().toLowerCase();
  if (!key) return;
  const queue = _deferredBridgeStructOpsByClient.get(key);
  if (!queue || queue.length === 0) return;
  const items = [...queue];
  if (ctx.clientMode !== "supabase" || ctx._suppressBridgeOutbound || !ctx.sheetBridgeMode || ctx.sheetBridgeMode === "off") {
    queue.splice(0, items.length);
    if (queue.length === 0) _deferredBridgeStructOpsByClient.delete(key);
    return;
  }
  const { recordBridgeStructuralRequests } = await import("./clientSheetBridgeService.js");
  let persistedCount = 0;
  try {
    for (const item of items) {
      await recordBridgeStructuralRequests(ctx.clientName, item.requests, item.metaBySheetId);
      persistedCount++;
    }
  } finally {
    if (persistedCount > 0) {
      queue.splice(0, persistedCount);
      if (queue.length === 0) _deferredBridgeStructOpsByClient.delete(key);
    }
  }
}

export function hasPendingOrInFlightClientRecompute_(clientNameOrKey) {
  const key = String(clientNameOrKey || "").toLowerCase();
  if (!key) return false;
  const pendingSet = _pendingClientTabsByClient.get(key);
  const unpersistedSet = _unpersistedSkippedClientTabsByClient.get(key);
  const deferredOps = _deferredBridgeStructOpsByClient.get(key);
  return Boolean(
    (pendingSet && pendingSet.size > 0) ||
    (unpersistedSet && unpersistedSet.size > 0) ||
    (deferredOps && deferredOps.length > 0) ||
    _inFlightClientRecomputeByClient.has(key)
  );
}

export function hasFormulaCellsChanged_(prevFormulas, nextFormulas) {
  const maxR = Math.max(
    Array.isArray(prevFormulas) ? prevFormulas.length : 0,
    Array.isArray(nextFormulas) ? nextFormulas.length : 0
  );
  for (let r = 0; r < maxR; r++) {
    const rA = prevFormulas?.[r] || [];
    const rB = nextFormulas?.[r] || [];
    if (rA === rB) continue;
    const maxC = Math.max(rA.length, rB.length);
    for (let c = 0; c < maxC; c++) {
      const fA = typeof rA[c] === "string" && rA[c].startsWith("=") ? rA[c] : "";
      const fB = typeof rB[c] === "string" && rB[c].startsWith("=") ? rB[c] : "";
      if (fA !== fB) return true;
    }
  }
  return false;
}

export function snapshotClientValuesForDiff_(tabName, vals) {
  if (!Array.isArray(vals)) return "[]";
  let targetRows = vals;
  if (
    (tabName === "Confirmed" || tabName === "ConfCalcs" || tabName === "Pipeline" || tabName === "PipeCalcs") &&
    vals.length > 350
  ) {
    const minDef = tabName === "Confirmed" || tabName === "ConfCalcs" ? 295 : 105;
    const activeRow = findLastActiveClientJobRow_(vals, minDef);
    const tplIdx = Math.min(vals.length - 2, activeRow + 2);
    targetRows = [...vals.slice(0, tplIdx + 1), vals[vals.length - 1] || []];
  }
  return JSON.stringify(targetRows.map((r) => trimTrailingEmptyCells_(r)));
}

const _unreconciledVirtualJobTabsByClient = new Map();

function markUnreconciledVirtualJobTabs_(clientKey, tabNames) {
  if (!clientKey || !Array.isArray(tabNames)) return;
  let set = _unreconciledVirtualJobTabsByClient.get(clientKey);
  for (const t of tabNames) {
    if (t === "Confirmed" || t === "Pipeline") {
      if (!set) {
        set = new Set();
        _unreconciledVirtualJobTabsByClient.set(clientKey, set);
      }
      set.add(t);
    }
  }
}

function clearUnreconciledVirtualJobTabs_(clientKey, tabNames) {
  if (!clientKey || !Array.isArray(tabNames)) return;
  const set = _unreconciledVirtualJobTabsByClient.get(clientKey);
  if (!set) return;
  for (const t of tabNames) {
    if (t === "Confirmed" || t === "Pipeline") {
      set.delete(t);
    }
  }
  if (set.size === 0) {
    _unreconciledVirtualJobTabsByClient.delete(clientKey);
  }
}

/**
 * Resolves which job tabs require full grid-to-SQL reconciliation vs calcs-only
 * sync during a background/follow-up recompute pass.
 */
export function resolvePhase2SyncTabsForRecomputePass_({
  phaseSyncTabs = [],
  changedSet = new Set(),
  wasPersistedToDbImmediate = new Set(),
  unreconciledVirtualJobTabs = new Set(),
  isConcurrentFn = (_tab) => false,
} = {}) {
  const fullPhase2Tabs = [];
  const calcsOnlyPhase2Tabs = [];
  for (const [baseTab, calcsTab] of [["Confirmed", "ConfCalcs"], ["Pipeline", "PipeCalcs"]]) {
    if (isConcurrentFn(baseTab) || isConcurrentFn(calcsTab)) continue;
    const baseInSync = phaseSyncTabs.includes(baseTab);
    const calcsInSync = phaseSyncTabs.includes(calcsTab);
    const needsFullPhase2FromVirtualGrid =
      baseInSync &&
      changedSet.has(baseTab) &&
      !wasPersistedToDbImmediate.has(baseTab) &&
      unreconciledVirtualJobTabs.has(baseTab);
    if (needsFullPhase2FromVirtualGrid) {
      fullPhase2Tabs.push(baseTab);
    } else if (calcsInSync) {
      calcsOnlyPhase2Tabs.push(baseTab);
    }
  }
  return { fullPhase2Tabs, calcsOnlyPhase2Tabs };
}

export function queuePendingClientTabs_(
  clientNameOrCtx,
  tabNames,
  {
    isSkippedStep = false,
    isDirectRelationalWrite = false,
    markUnreconciledVirtualJobs = false,
    notesChangedTabs = null,
    allowClearAllNotesTabs = null,
  } = {}
) {
  const clientName = typeof clientNameOrCtx === "object" ? clientNameOrCtx?.clientName : clientNameOrCtx;
  const key = String(clientName || "").toLowerCase();
  if (!key) return;
  if (typeof clientNameOrCtx === "object" && clientNameOrCtx) {
    const prevCtx = _pendingClientCtxByClient.get(key);
    if (prevCtx) {
      _pendingClientCtxByClient.set(key, {
        ...clientNameOrCtx,
        _suppressBridgeOutbound: Boolean(prevCtx._suppressBridgeOutbound && clientNameOrCtx._suppressBridgeOutbound),
      });
    } else {
      _pendingClientCtxByClient.set(key, clientNameOrCtx);
    }
  }
  let set = _pendingClientTabsByClient.get(key);
  if (!set) {
    set = new Set();
    _pendingClientTabsByClient.set(key, set);
  }
  for (const t of tabNames) {
    if (t) set.add(t);
  }
  if (isDirectRelationalWrite) {
    clearUnreconciledVirtualJobTabs_(key, tabNames);
  } else if (isSkippedStep || markUnreconciledVirtualJobs) {
    markUnreconciledVirtualJobTabs_(key, tabNames);
  }
  if (isSkippedStep) {
    let unpersisted = _unpersistedSkippedClientTabsByClient.get(key);
    if (!unpersisted) {
      unpersisted = new Set();
      _unpersistedSkippedClientTabsByClient.set(key, unpersisted);
    }
    for (const t of tabNames) {
      if (t) unpersisted.add(t);
    }
  }
  if (notesChangedTabs) {
    let notesSet = _pendingNotesChangedTabsByClient.get(key);
    if (!notesSet) {
      notesSet = new Set();
      _pendingNotesChangedTabsByClient.set(key, notesSet);
    }
    for (const t of notesChangedTabs) {
      if (t) notesSet.add(t);
    }
  }
  if (allowClearAllNotesTabs) {
    let clearSet = _pendingAllowClearAllNotesTabsByClient.get(key);
    if (!clearSet) {
      clearSet = new Set();
      _pendingAllowClearAllNotesTabsByClient.set(key, clearSet);
    }
    for (const t of allowClearAllNotesTabs) {
      if (t) clearSet.add(t);
    }
  }
}

const BG_CLIENT_RECOMPUTE_DEBOUNCE_MS = 1500;

const _scheduledBgClientRecomputeByClient = new Map();

const _bgClientRecomputeDeadlineByClient = new Map();

const _bgClientRecomputeWakeByClient = new Map();

function wakeBackgroundClientRecomputeSleep_(key) {
  if (!key) return;
  const wake = _bgClientRecomputeWakeByClient.get(key);
  if (typeof wake === "function") {
    _bgClientRecomputeWakeByClient.delete(key);
    wake();
  }
}

export function scheduleBackgroundClientRecompute_(ctx, rawSheetsApi = null) {
  const key = String(ctx?.clientName || "").toLowerCase();
  if (key) {
    _bgClientRecomputeDeadlineByClient.set(key, Date.now() + BG_CLIENT_RECOMPUTE_DEBOUNCE_MS);
  }
  if (key && _inFlightClientRecomputeByClient.has(key)) {
    return _inFlightClientRecomputeByClient.get(key);
  }
  if (key && _scheduledBgClientRecomputeByClient.has(key)) {
    const existingBg = _scheduledBgClientRecomputeByClient.get(key);
    try {
      waitUntil(existingBg);
    } catch {
      // Outside Vercel request context, existingBg continues running asynchronously
    }
    return existingBg;
  }
  // Debounce rapid back-to-back edits so the HTTP response flushes cleanly and
  // CPU-bound HyperFormula runs once after any burst + outbound Google Sheet push.
  const bgPromise = (async () => {
    try {
      while (key) {
        const deadline = _bgClientRecomputeDeadlineByClient.get(key) || 0;
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        await new Promise((resolve) => {
          const timer = setTimeout(() => {
            _bgClientRecomputeWakeByClient.delete(key);
            resolve();
          }, Math.min(remaining, BG_CLIENT_RECOMPUTE_DEBOUNCE_MS));
          _bgClientRecomputeWakeByClient.set(key, () => {
            clearTimeout(timer);
            _bgClientRecomputeWakeByClient.delete(key);
            resolve();
          });
        });
      }
      if (key) {
        _bgClientRecomputeDeadlineByClient.delete(key);
        _bgClientRecomputeWakeByClient.delete(key);
      }
      if (
        ctx?.clientMode === "supabase" &&
        !ctx._suppressBridgeOutbound &&
        ctx?.sheetBridgeMode &&
        ctx.sheetBridgeMode !== "off"
      ) {
        try {
          const { waitForPendingOutboundSheetBridge } = await import("./clientSheetBridgeService.js");
          await Promise.race([
            waitForPendingOutboundSheetBridge(ctx.clientName),
            new Promise((resolve) => setTimeout(resolve, 8000)),
          ]);
        } catch { }
      }
      await recomputeClientFormulasAfterVirtualWrite_(ctx, [], rawSheetsApi);
    } finally {
      if (key) {
        _bgClientRecomputeDeadlineByClient.delete(key);
        _bgClientRecomputeWakeByClient.delete(key);
      }
      if (key && _scheduledBgClientRecomputeByClient.get(key) === bgPromise) {
        _scheduledBgClientRecomputeByClient.delete(key);
      }
    }
  })().catch((e) =>
    console.warn("[masterEngineService] Background client formula recompute warning:", e.message)
  );
  if (key) {
    _scheduledBgClientRecomputeByClient.set(key, bgPromise);
  }
  try {
    waitUntil(bgPromise);
  } catch {
    // Outside Vercel request context, bgPromise continues running asynchronously
  }
  return bgPromise;
}

export async function flushPendingClientRecomputes(rawSheetsApi = null, clientName = null, { throwOnError = false } = {}) {
  const keys = clientName
    ? [String(clientName).toLowerCase()]
    : [
      ...new Set([
        ..._pendingClientTabsByClient.keys(),
        ..._unpersistedSkippedClientTabsByClient.keys(),
        ..._inFlightClientRecomputeByClient.keys(),
        ..._deferredBridgeStructOpsByClient.keys(),
      ]),
    ];
  for (const key of keys) {
    const ctx = _pendingClientCtxByClient.get(key);
    if (hasPendingOrInFlightClientRecompute_(key) && ctx) {
      try {
        await recomputeClientFormulasAfterVirtualWrite_(ctx, [], rawSheetsApi);
      } catch (e) {
        console.warn("[masterEngineService] Deferred client formula recompute warning:", e.message);
        if (throwOnError) throw e;
      }
    }
  }
}

/**
 * Persists any immediate input tab mutations (_unpersistedSkippedClientTabsByClient)
 * and drains staged bridge structural ops WITHOUT running a full Dashboard recompute.
 * Used when callers flush intermediate steps with `skipRecompute: true`.
 */
export async function flushPendingClientImmediatePersists(rawSheetsApi = null, clientName = null) {
  const keys = clientName
    ? [String(clientName).toLowerCase()]
    : [
      ...new Set([
        ..._unpersistedSkippedClientTabsByClient.keys(),
        ..._inFlightImmediateClientFlushByClient.keys(),
        ..._deferredBridgeStructOpsByClient.keys(),
      ]),
    ];
  for (const key of keys) {
    const inFlight = _inFlightImmediateClientFlushByClient.get(key);
    const ctx = _pendingClientCtxByClient.get(key);
    const unpersistedSet = _unpersistedSkippedClientTabsByClient.get(key);
    const deferredOps = _deferredBridgeStructOpsByClient.get(key);
    if (inFlight || (unpersistedSet && unpersistedSet.size > 0) || (deferredOps && deferredOps.length > 0)) {
      if (ctx) {
        await recomputeAndPersistImmediateClientTabs_(ctx, [], rawSheetsApi, {
          deferBackgroundRecompute: true,
        });
      } else if (inFlight) {
        await inFlight;
      }
    }
  }
}

/**
 * Interactive request flush: synchronously persists only any immediate input tabs
 * (_unpersistedSkippedClientTabsByClient, ~1s) and ensures downstream multi-tab
 * formula recalculation runs in the background via Vercel waitUntil instead of blocking
 * interactive HTTP responses for ~40s.
 */
const _inFlightImmediateClientFlushByClient = new Map();

export async function flushImmediateAndScheduleBackgroundClientRecomputes(rawSheetsApi = null, clientName = null) {
  const keys = clientName
    ? [String(clientName).toLowerCase()]
    : [
      ...new Set([
        ..._unpersistedSkippedClientTabsByClient.keys(),
        ..._inFlightImmediateClientFlushByClient.keys(),
        ..._pendingClientTabsByClient.keys(),
        ..._deferredBridgeStructOpsByClient.keys(),
      ]),
    ];
  for (const key of keys) {
    const inFlight = _inFlightImmediateClientFlushByClient.get(key);
    const ctx = _pendingClientCtxByClient.get(key);
    const unpersistedSet = _unpersistedSkippedClientTabsByClient.get(key);
    const deferredOps = _deferredBridgeStructOpsByClient.get(key);
    if (inFlight || (unpersistedSet && unpersistedSet.size > 0) || (deferredOps && deferredOps.length > 0)) {
      if (ctx) {
        await recomputeAndPersistImmediateClientTabs_(ctx, [], rawSheetsApi);
      } else if (inFlight) {
        await inFlight;
      }
      continue;
    }
    const pendingSet = _pendingClientTabsByClient.get(key);
    if (ctx && pendingSet && pendingSet.size > 0 && !_inFlightClientRecomputeByClient.has(key)) {
      scheduleBackgroundClientRecompute_(ctx, rawSheetsApi);
    }
  }
}

const DIRECT_INPUT_CLIENT_TABS = new Set([
  "Confirmed",
  "Pipeline",
  "KeyInfo",
  "Sessions",
  "AppLog",
  "Welcome",
]);

const FULLY_SELF_CONTAINED_CLIENT_TABS = new Set([
  "Confirmed",
  "Pipeline",
  "KeyInfo",
  "Salaries",
]);

export function doesClientRangeNeedFormulaFlush_(parsed, clientName = "") {
  if (!parsed || !parsed.tabName) return false;
  const key = String(clientName || "").toLowerCase();
  const unpersistedSkipped = key ? _unpersistedSkippedClientTabsByClient.get(key) : null;
  if (unpersistedSkipped && unpersistedSkipped.has(parsed.tabName)) {
    return true;
  }
  if (DIRECT_INPUT_CLIENT_TABS.has(parsed.tabName)) return false;

  const sourceTabs = key ? _activeRecomputeSourceTabsByClient.get(key) : null;

  if (parsed.tabName === "Salaries") {
    // Salaries only depends on KeyInfo and itself, and is 100% evaluated immediately in Step 1
    if (!sourceTabs || !sourceTabs.has("KeyInfo")) {
      return false;
    }
    const sR = parsed.startRow0 ?? 0;
    const eR = parsed.endRow0 ?? 999;
    return eR >= 54 || sR >= 54;
  }

  if (parsed.tabName === "Outgoings") {
    const sR = parsed.startRow0 ?? 0;
    const eR = parsed.endRow0 ?? 999;
    // Rows 225..226 in Col E (E225:E226) contain formulas (=E226 and =IF(KeyInfo!$D$21=..., 1, ...)),
    // while Columns A..D contain static labels/dropdowns.
    const touchesRechargedRows = sR <= 227 && eR >= 224;
    if (parsed.endCol0 !== null && parsed.endCol0 !== undefined && parsed.endCol0 <= 4) {
      return Boolean(
        sR <= 225 &&
        eR >= 224 &&
        parsed.endCol0 >= 4 &&
        (!sourceTabs || sourceTabs.has("KeyInfo") || sourceTabs.has("Outgoings"))
      );
    }
    // In Outgoings, Rows 12..110 (direct costs), Rows 118..121 (Dividends in lieu of salary),
    // and Rows 126..224 (Expenses) only depend on Outgoings, KeyInfo, and values-only Dashboard,
    // which are evaluated immediately in Step 1 (including Row 111 Making up CoS when only Outgoings changed).
    // Rows 225..228 (Recharged expenses rows & Overheads subtotals) depend on Confirmed, KeyInfo & Performance.
    // Rows 6..9 (Salaries/Performance) and Rows 233+ (Bonus & Grand Total Overheads) depend on other tabs.
    const hasNonOutgoingsSource =
      !sourceTabs ||
      [...sourceTabs].some((t) => t !== "Outgoings" && t !== "OutgNotes");
    const touchesRow111 = sR <= 110 && eR >= 110 && hasNonOutgoingsSource;
    const touchesBottomSummaries = eR >= 232 || sR >= 232;
    const touchesStaffSummaries = sR <= 8 && eR >= 5 && Boolean(sourceTabs && (sourceTabs.has("Salaries") || sourceTabs.has("KeyInfo")));
    const touchesRechargedDeps =
      touchesRechargedRows &&
      (!sourceTabs || sourceTabs.has("Confirmed") || sourceTabs.has("KeyInfo") || sourceTabs.has("Outgoings"));
    return touchesRow111 || touchesBottomSummaries || touchesStaffSummaries || touchesRechargedDeps;
  }

  if (parsed.tabName === "NBtoFind") {
    // When only NBtoFind was edited, all NBtoFind formulas were already evaluated in Step 1
    if (sourceTabs && sourceTabs.size === 1 && sourceTabs.has("NBtoFind")) {
      return false;
    }
    return true;
  }

  if (parsed.tabName === "Cash") {
    // When only Cash was edited, all Cash formulas were already evaluated in Step 1
    if (sourceTabs && sourceTabs.size === 1 && sourceTabs.has("Cash")) {
      return false;
    }
    return true;
  }

  if (parsed.tabName === "Budget") {
    if (sourceTabs && sourceTabs.size === 1 && sourceTabs.has("Budget")) {
      return false;
    }
    return true;
  }

  if (parsed.tabName === "Performance") {
    const isHeaderRowOnly =
      parsed.startRow0 === 0 &&
      parsed.endRow0 !== null &&
      parsed.endRow0 !== undefined &&
      parsed.endRow0 === 0;
    if (isHeaderRowOnly && (!sourceTabs || !sourceTabs.has("KeyInfo"))) {
      return false;
    }
    if (sourceTabs && sourceTabs.size === 1 && sourceTabs.has("Performance")) {
      return false;
    }
    return true;
  }

  if (parsed.tabName === "VAT") {
    if (
      sourceTabs &&
      sourceTabs.size > 0 &&
      [...sourceTabs].every((t) => t === "Performance" || t === "Budget" || t === "NBtoFind" || t === "Cash")
    ) {
      return false;
    }
    return true;
  }

  return true;
}

export function remapNotesGridRows_(notesGrid, mapRowFn) {
  if (!notesGrid || typeof notesGrid !== "object") return Object.create(null);
  const next = Object.create(null);
  for (const [k, v] of Object.entries(notesGrid)) {
    if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
    if (k === "__bg_colors" && v && typeof v === "object") {
      const remappedColors = Object.create(null);
      for (const [ck, cv] of Object.entries(v)) {
        if (ck === "__proto__" || ck === "constructor" || ck === "prototype") continue;
        const cColon = ck.indexOf(":");
        if (cColon < 0) continue;
        const oldR0 = Number(ck.slice(0, cColon));
        const cPart = ck.slice(cColon + 1);
        if (!Number.isInteger(oldR0)) continue;
        const newR0 = mapRowFn(oldR0);
        if (newR0 >= 0) {
          remappedColors[`${newR0}:${cPart}`] = cv;
        }
      }
      next.__bg_colors = remappedColors;
      continue;
    }
    if (k === "__hidden_rows" && v && typeof v === "object") {
      const remappedHidden = Object.create(null);
      for (const [rk, hv] of Object.entries(v)) {
        if (!hv) continue;
        const oldR0 = Number(rk);
        if (!Number.isInteger(oldR0)) continue;
        const newR0 = mapRowFn(oldR0);
        if (newR0 >= 0) remappedHidden[String(newR0)] = true;
      }
      next.__hidden_rows = remappedHidden;
      continue;
    }
    if (k === "__row_groups" && Array.isArray(v)) {
      const remappedGroups = [];
      for (const g of v) {
        if (!g || typeof g !== "object") continue;
        const s = Number(g.startIndex);
        const e = Number(g.endIndex);
        if (!Number.isInteger(s) || !Number.isInteger(e) || e <= s) continue;
        const mapped = [];
        for (let r0 = s; r0 < e; r0++) {
          const nr = mapRowFn(r0);
          if (nr >= 0) mapped.push(nr);
        }
        if (mapped.length === 0) continue;
        mapped.sort((a, b) => a - b);
        let runStart = mapped[0];
        let prev = mapped[0];
        for (let idx = 1; idx < mapped.length; idx++) {
          if (mapped[idx] === prev + 1) {
            prev = mapped[idx];
          } else {
            remappedGroups.push({ startIndex: runStart, endIndex: prev + 1, collapsed: Boolean(g.collapsed) });
            runStart = mapped[idx];
            prev = mapped[idx];
          }
        }
        remappedGroups.push({ startIndex: runStart, endIndex: prev + 1, collapsed: Boolean(g.collapsed) });
      }
      next.__row_groups = remappedGroups;
      continue;
    }
    if (k.startsWith("__")) {
      next[k] = v;
      continue;
    }
    const colonIdx = k.indexOf(":");
    if (colonIdx < 0) continue;
    const oldR0 = Number(k.slice(0, colonIdx));
    const cPart = k.slice(colonIdx + 1);
    if (!Number.isInteger(oldR0)) continue;
    const newR0 = mapRowFn(oldR0);
    if (newR0 >= 0) {
      next[`${newR0}:${cPart}`] = v;
    }
  }
  return next;
}

function normalizeStoredRowGroups_(rawGroups) {
  if (!Array.isArray(rawGroups)) return [];
  const out = [];
  for (const g of rawGroups) {
    if (!g || typeof g !== "object") continue;
    const startIndex = Number(g.startIndex);
    const endIndex = Number(g.endIndex);
    if (!Number.isInteger(startIndex) || !Number.isInteger(endIndex) || endIndex <= startIndex) continue;
    out.push({ startIndex, endIndex, collapsed: Boolean(g.collapsed) });
  }
  return out.sort((a, b) => a.startIndex - b.startIndex || a.endIndex - b.endIndex);
}

export function deriveVirtualSheetRowGroups_(tabName, sheetId, valuesGrid, notesGrid) {
  if (tabName !== "Confirmed" && tabName !== "Pipeline") return [];
  const stored = normalizeStoredRowGroups_(notesGrid?.__row_groups);
  if (stored.length > 0) {
    return stored.map((g) => ({
      range: { sheetId, dimension: "ROWS", startIndex: g.startIndex, endIndex: g.endIndex },
      depth: 1,
      collapsed: Boolean(g.collapsed),
    }));
  }
  if (!Array.isArray(valuesGrid) || valuesGrid.length < 3) return [];

  const hiddenMap = notesGrid?.__hidden_rows && typeof notesGrid.__hidden_rows === "object" ? notesGrid.__hidden_rows : null;
  const derivedRowGroups = [];
  let r = 1;
  while (r < valuesGrid.length) {
    const row = valuesGrid[r] || [];
    const tag = String(row[2] || "");
    if (tag.includes("[Retainer Master")) {
      let endChild = r + 1;
      while (endChild < valuesGrid.length) {
        const cTag = String(valuesGrid[endChild]?.[2] || "");
        if (!cTag.includes("[Retainer") || cTag.includes("[Retainer Master")) break;
        endChild++;
      }
      if (endChild > r + 1) {
        const isCollapsed = hiddenMap ? Boolean(hiddenMap[String(r + 1)]) : true;
        derivedRowGroups.push({
          range: { sheetId, dimension: "ROWS", startIndex: r + 1, endIndex: endChild },
          depth: 1,
          collapsed: isCollapsed,
        });
      }
      r = Math.max(r + 1, endChild);
      continue;
    }

    const parentClient = String(row[0] ?? "").trim();
    const parentJob = String(row[1] ?? "").trim();
    if ((!parentClient && !parentJob) || tag.includes("[VarRetainer]")) {
      r++;
      continue;
    }
    const isParentRow =
      String(row[32] ?? "").trim() !== "" ||
      String(row[35] ?? "").trim() !== "" ||
      String(row[37] ?? "").trim() !== "" ||
      String(row[8] ?? "").trim() !== "";
    if (!isParentRow) {
      r++;
      continue;
    }

    let endChild = r + 1;
    while (endChild < valuesGrid.length) {
      const cRow = valuesGrid[endChild] || [];
      const cClient = String(cRow[0] ?? "").trim();
      const cJob = String(cRow[1] ?? "").trim();
      if (cClient !== parentClient || cJob !== parentJob) break;
      const childHasParentFields =
        String(cRow[32] ?? "").trim() !== "" ||
        String(cRow[35] ?? "").trim() !== "" ||
        String(cRow[37] ?? "").trim() !== "" ||
        String(cRow[8] ?? "").trim() !== "";
      if (childHasParentFields) break;
      endChild++;
    }
    if (endChild > r + 1) {
      const isRetainer = String(row[35] || "").trim().toLowerCase().includes("retainer");
      const isCollapsed = hiddenMap ? Boolean(hiddenMap[String(r + 1)]) : isRetainer;
      derivedRowGroups.push({
        range: { sheetId, dimension: "ROWS", startIndex: r + 1, endIndex: endChild },
        depth: 1,
        collapsed: isCollapsed,
      });
      r = endChild;
    } else {
      r++;
    }
  }
  return derivedRowGroups;
}

export function applyVisualGroupRequestsToNotesGrid_(tabName, sheetId, valuesGrid, notesGrid, requests = []) {
  const nextNotes = notesGrid && typeof notesGrid === "object" ? { ...notesGrid } : {};
  let groups =
    Array.isArray(nextNotes.__row_groups) && nextNotes.__row_groups.length > 0
      ? normalizeStoredRowGroups_(nextNotes.__row_groups)
      : deriveVirtualSheetRowGroups_(tabName, sheetId, valuesGrid, nextNotes).map((g) => ({
        startIndex: g.range.startIndex,
        endIndex: g.range.endIndex,
        collapsed: Boolean(g.collapsed),
      }));
  const hiddenRows =
    nextNotes.__hidden_rows && typeof nextNotes.__hidden_rows === "object" ? { ...nextNotes.__hidden_rows } : {};
  let touched = false;

  const mergeAdjacentGroups = (list) => {
    const sorted = normalizeStoredRowGroups_(list);
    const merged = [];
    for (const g of sorted) {
      const last = merged[merged.length - 1];
      if (last && g.startIndex <= last.endIndex) {
        last.endIndex = Math.max(last.endIndex, g.endIndex);
        last.collapsed = Boolean(last.collapsed && g.collapsed);
      } else {
        merged.push({ ...g });
      }
    }
    return merged;
  };

  for (const req of requests) {
    if (!req || typeof req !== "object") continue;
    if (req.addDimensionGroup?.range?.dimension === "ROWS" && req.addDimensionGroup.range.sheetId === sheetId) {
      const s = Math.max(0, Number(req.addDimensionGroup.range.startIndex ?? 0));
      const e = Math.max(s, Number(req.addDimensionGroup.range.endIndex ?? s));
      if (e > s) {
        groups = mergeAdjacentGroups([...groups, { startIndex: s, endIndex: e, collapsed: false }]);
        touched = true;
      }
    } else if (req.deleteDimensionGroup?.range?.dimension === "ROWS" && req.deleteDimensionGroup.range.sheetId === sheetId) {
      const s = Math.max(0, Number(req.deleteDimensionGroup.range.startIndex ?? 0));
      const e = Math.max(s, Number(req.deleteDimensionGroup.range.endIndex ?? s));
      if (e > s) {
        const nextGroups = [];
        for (const g of groups) {
          if (e <= g.startIndex || s >= g.endIndex) {
            nextGroups.push(g);
          } else {
            if (g.startIndex < s) nextGroups.push({ startIndex: g.startIndex, endIndex: s, collapsed: g.collapsed });
            if (g.endIndex > e) nextGroups.push({ startIndex: e, endIndex: g.endIndex, collapsed: g.collapsed });
          }
        }
        groups = nextGroups;
        touched = true;
      }
    } else if (
      req.updateDimensionGroup?.dimensionGroup?.range?.dimension === "ROWS" &&
      req.updateDimensionGroup.dimensionGroup.range.sheetId === sheetId
    ) {
      const s = Math.max(0, Number(req.updateDimensionGroup.dimensionGroup.range.startIndex ?? 0));
      const e = Math.max(s, Number(req.updateDimensionGroup.dimensionGroup.range.endIndex ?? s));
      const collapsed = Boolean(req.updateDimensionGroup.dimensionGroup.collapsed);
      for (const g of groups) {
        if (s < g.endIndex && e > g.startIndex) {
          g.collapsed = collapsed;
          touched = true;
        }
      }
    } else if (
      req.updateDimensionProperties?.range?.dimension === "ROWS" &&
      req.updateDimensionProperties.range.sheetId === sheetId &&
      String(req.updateDimensionProperties.fields || "").includes("hiddenByUser")
    ) {
      const s = Math.max(0, Number(req.updateDimensionProperties.range.startIndex ?? 0));
      const e = Math.max(s, Number(req.updateDimensionProperties.range.endIndex ?? s));
      const hidden = Boolean(req.updateDimensionProperties.properties?.hiddenByUser);
      for (let r0 = s; r0 < e; r0++) {
        if (hidden) hiddenRows[String(r0)] = true;
        else delete hiddenRows[String(r0)];
      }
      touched = true;
    }
  }

  if (!touched) return notesGrid;
  nextNotes.__row_groups = groups;
  nextNotes.__hidden_rows = hiddenRows;
  return nextNotes;
}

const _lastClientEditTimestampMap = new Map();

export function getLastClientEditTimestamp(clientName) {
  if (!clientName) return 0;
  return _lastClientEditTimestampMap.get(String(clientName).trim().toLowerCase()) || 0;
}

export function clearLastClientEditTimestamp(clientName) {
  if (!clientName) {
    _lastClientEditTimestampMap.clear();
    return;
  }
  _lastClientEditTimestampMap.delete(String(clientName).trim().toLowerCase());
}

/**
 * Stamps both the in-process timestamp map and a short-lived Redis key (`15s`)
 * so a subsequent read on another serverless instance knows a direct DB edit
 * just occurred and skips synchronous Google Drive freshness probes.
 */
const INTERACTIVE_TRAFFIC_KEY = "pulse:interactive_traffic_active";

/**
 * Lightweight fire-and-forget Redis signal so active background cron loops yield
 * briefly while a human user is actively saving data. Never throws.
 */
export function markInteractiveTrafficActive_(ttlSecs = 8) {
  try {
    if (redisClient?.isOpen) {
      const ex = Math.max(1, Math.min(30, Number(ttlSecs) || 8));
      redisClient.set(INTERACTIVE_TRAFFIC_KEY, String(Date.now()), { EX: ex }).catch(() => {});
    }
  } catch { }
}

/**
 * Checks whether interactive user traffic was seen in the last few seconds and
 * yields briefly (bounded by `maxWaitMs`) so user requests keep Postgres headroom.
 */
export async function yieldIfInteractiveTrafficActive_({ maxWaitMs = 2500, pollMs = 400 } = {}) {
  try {
    if (!redisClient?.isOpen) return false;
    const deadline = Date.now() + Math.max(0, Number(maxWaitMs) || 2500);
    let yielded = false;
    while (Date.now() < deadline) {
      const active = await redisClient.get(INTERACTIVE_TRAFFIC_KEY).catch(() => null);
      if (!active) return yielded;
      yielded = true;
      const sleepMs = Math.min(Math.max(50, Number(pollMs) || 400), Math.max(50, deadline - Date.now()));
      await new Promise((r) => setTimeout(r, sleepMs));
    }
    return yielded;
  } catch {
    return false;
  }
}

export function scheduleDeferredBgTask_(workFn, delayMs = 350) {
  const runner = (async () => {
    if (delayMs > 0) {
      await new Promise((r) => setTimeout(r, delayMs));
    }
    return await workFn();
  })().catch((err) => {
    console.warn("[scheduleDeferredBgTask_] background task warning:", err?.message || err);
  });
  try {
    if (typeof waitUntil === "function") waitUntil(runner);
  } catch { }
  return runner;
}

export async function markClientRecentDirectEdit(clientName) {
  const key = String(clientName || "").trim().toLowerCase();
  if (!key) return;
  const redisKeySlug = key.replace(/[^a-z0-9_-]/g, "_");
  const now = Date.now();
  _lastClientEditTimestampMap.set(key, now);
  markInteractiveTrafficActive_(8);
  try {
    if (!redisClient?.isOpen) {
      await ensureRedisConnected(200).catch(() => {});
    }
    if (redisClient?.isOpen) {
      await redisClient.set(`pulse:client_last_edit:${redisKeySlug}`, String(now), { EX: 15 }).catch(() => {});
      redisClient.set(INTERACTIVE_TRAFFIC_KEY, String(now), { EX: 8 }).catch(() => {});
    }
  } catch { }
}

export async function syncPhase2RelationalJobsIfEnabled_(ctx, tabNames = [], preloadedGrids = null, { throwOnError = false } = {}) {
  if (!ctx || ctx.jobsMode !== "relational") return;
  const mapped = [];
  for (const t of Array.isArray(tabNames) ? tabNames : []) {
    if (t === "Confirmed" || t === "ConfCalcs") mapped.push("Confirmed");
    else if (t === "Pipeline" || t === "PipeCalcs") mapped.push("Pipeline");
  }
  const relevant = [...new Set(mapped)];
  if (relevant.length === 0) return;
  try {
    const { reconcileClientRelationalJobsFromGrids } = await import("./relationalJobsService.js");
    await reconcileClientRelationalJobsFromGrids(
      ctx,
      relevant,
      {
        ...(preloadedGrids ? { preloadedGrids } : {}),
        ...(ctx?._fromInboundSheetBridge ? { fromInboundSheetBridge: true } : {}),
      }
    );
    const { invalidateClientRelationalMasterCache } = await import("./relationalMasterService.js");
    invalidateClientRelationalMasterCache(ctx.clientName);
  } catch (err) {
    console.warn(`[masterEngineService] Phase 2 relational job reconciliation warning (${ctx.clientName}):`, err?.message);
    if (throwOnError) throw err;
  }
}

async function syncPhase2RelationalJobCalcsOnlyIfEnabled_(ctx, tabNames = [], preloadedGrids = null) {
  if (!ctx || ctx.jobsMode !== "relational") return;
  const mapped = [];
  for (const t of Array.isArray(tabNames) ? tabNames : []) {
    if (t === "Confirmed" || t === "ConfCalcs") mapped.push("Confirmed");
    else if (t === "Pipeline" || t === "PipeCalcs") mapped.push("Pipeline");
  }
  const relevant = [...new Set(mapped)];
  if (relevant.length === 0) return;
  try {
    const { syncRelationalJobCalcsOnlyFromGrids } = await import("./relationalJobsService.js");
    await syncRelationalJobCalcsOnlyFromGrids(
      ctx,
      relevant,
      preloadedGrids ? { preloadedGrids } : {}
    );
    const { invalidateClientRelationalMasterCache } = await import("./relationalMasterService.js");
    invalidateClientRelationalMasterCache(ctx.clientName);
  } catch (err) {
    console.warn(`[masterEngineService] Phase 2 relational calcs-only sync warning (${ctx.clientName}):`, err?.message);
  }
}

const PHASE3_INPUT_TAB_SET_ = new Set(["Salaries", "Outgoings", "OutgNotes", "NBtoFind", "Budget", "Cash"]);

export async function syncPhase3OperatingInputsIfEnabled_(
  ctx,
  tabNames = [],
  preloadedGrids = null,
  {
    allowClearAllNotes = false,
    throwOnError = false,
    preloadedInputsBundle = null,
    skipNotesFkSync = false,
    deferClientMetadataUpdate = false,
  } = {}
) {
  if (!ctx || ctx.inputsMode !== "relational") return;
  const relevant = [...new Set((Array.isArray(tabNames) ? tabNames : []).filter((t) => PHASE3_INPUT_TAB_SET_.has(t)))];
  if (relevant.length === 0) return;
  try {
    const { reconcileClientOperatingInputsFromGrids } = await import("./relationalInputsService.js");
    await reconcileClientOperatingInputsFromGrids(
      ctx,
      relevant,
      {
        ...(preloadedGrids ? { preloadedGrids } : {}),
        ...(allowClearAllNotes ? { allowClearAllNotes: true } : {}),
        ...(preloadedInputsBundle ? { preloadedInputsBundle } : {}),
        ...(skipNotesFkSync ? { skipNotesFkSync: true } : {}),
        ...(deferClientMetadataUpdate ? { deferClientMetadataUpdate: true } : {}),
      }
    );
    const { invalidateClientRelationalMasterCache } = await import("./relationalMasterService.js");
    invalidateClientRelationalMasterCache(ctx.clientName);
  } catch (err) {
    console.warn(`[masterEngineService] Phase 3 relational inputs reconciliation warning (${ctx.clientName}):`, err?.message);
    if (throwOnError) throw err;
  }
}

export async function syncPhase5FinancialsIfEnabled_(ctx, tabNames = [], preloadedGrids = null) {
  if (!ctx) return;
  try {
    const {
      invalidateClientRelationalFinancialsCache,
      reconcileClientFinancialsFromGrids,
    } = await import("./relationalFinancialsService.js");
    invalidateClientRelationalFinancialsCache(ctx.clientName);
    if (ctx.financialsMode !== "relational") return;
    const relevant = [...new Set((Array.isArray(tabNames) ? tabNames : []).filter((t) => PHASE5_FINANCIAL_TAB_SET_.has(t)))];
    if (relevant.length === 0) return;
    await reconcileClientFinancialsFromGrids(
      ctx,
      relevant,
      preloadedGrids ? { preloadedGrids } : {}
    );
  } catch (err) {
    console.warn(`[masterEngineService] Phase 5 relational financials reconciliation warning (${ctx.clientName}):`, err?.message);
  }
}

export async function syncPhase4MasterIngestionIfEnabled_(ctx, tabNames = [], options = {}) {
  if (!ctx) return;
  const list = Array.isArray(tabNames) ? tabNames : [];
  if (list.includes("KeyInfo")) {
    import("./relationalMasterService.js")
      .then(({ invalidateClientRelationalMasterCache }) => invalidateClientRelationalMasterCache(ctx.clientName))
      .catch(() => { });
  }
  if (ctx.masterIngestionMode !== "relational") return;
  const relevant = [...new Set(list.filter((t) => PHASE4_MASTER_TAB_SET_.has(t)))];
  if (relevant.length === 0) return;
  try {
    const { reconcileClientMasterIngestionFromGrids } = await import("./relationalMasterService.js");
    const reconcileOpts =
      ctx.masterComputeMode === "native"
        ? { skipConfigUpsert: options?.skipConfigUpsert ?? true }
        : {};
    await reconcileClientMasterIngestionFromGrids(ctx, relevant, reconcileOpts);
  } catch (err) {
    console.warn(`[masterEngineService] Phase 4 relational master reconciliation warning (${ctx.clientName}):`, err?.message);
  }
}

export async function syncPhase4ReconIfEnabled_(ctx, tabNames = [], { deletedMonthKeys = [] } = {}) {
  if (!ctx) return;
  try {
    const {
      isManagedReconTab,
      invalidateClientRelationalReconCache,
      reconcileClientReconFromGrids,
      deleteClientReconPeriod,
    } = await import("./relationalReconService.js");
    invalidateClientRelationalReconCache(ctx.clientName);
    if (ctx.reconMode !== "relational") return;

    const cleanDeleted = [...new Set((deletedMonthKeys || []).map((t) => String(t || "").trim()).filter(Boolean))];
    for (const delTab of cleanDeleted) {
      if (/^\d{4}$/.test(delTab)) {
        await deleteClientReconPeriod(ctx, delTab).catch((err) =>
          console.warn(`[masterEngineService] Phase 4C delete recon period warning (${ctx.clientName}/${delTab}):`, err?.message)
        );
      }
    }

    const relevant = [...new Set((Array.isArray(tabNames) ? tabNames : []).map((t) => String(t || "").trim()).filter((t) => isManagedReconTab(t)))];
    if (relevant.length > 0) {
      await reconcileClientReconFromGrids(ctx, relevant);
    }
  } catch (err) {
    console.warn(`[masterEngineService] Phase 4C relational recon reconciliation warning (${ctx.clientName}):`, err?.message);
  }
}

export async function recomputeAndPersistImmediateClientTabs_(
  ctx,
  targetTabNames,
  rawSheetsApi = null,
  { notesChangedTabs = new Set(), allowClearAllNotesTabs = new Set(), deferBackgroundRecompute = false } = {}
) {
  const clientKey = String(ctx.clientName || "").toLowerCase();
  if (Array.isArray(targetTabNames) && targetTabNames.length > 0) {
    queuePendingClientTabs_(ctx, targetTabNames, {
      isSkippedStep: true,
      notesChangedTabs,
      allowClearAllNotesTabs,
    });
  } else {
    _pendingClientCtxByClient.set(clientKey, ctx);
    if (notesChangedTabs || allowClearAllNotesTabs) {
      queuePendingClientTabs_(ctx, [], { notesChangedTabs, allowClearAllNotesTabs });
    }
  }

  if (_inFlightImmediateClientFlushByClient.has(clientKey)) {
    return _inFlightImmediateClientFlushByClient.get(clientKey);
  }

  const runLoop = (async () => {
    while (true) {
      const skippedSet = _unpersistedSkippedClientTabsByClient.get(clientKey);
      const deferredOps = _deferredBridgeStructOpsByClient.get(clientKey);
      if ((!skippedSet || skippedSet.size === 0) && (!deferredOps || deferredOps.length === 0)) break;
      await runSingleImmediateClientTabsPass_(ctx, [], rawSheetsApi, { deferBackgroundRecompute });
    }
  })();

  _inFlightImmediateClientFlushByClient.set(clientKey, runLoop);
  try {
    await runLoop;
  } finally {
    if (_inFlightImmediateClientFlushByClient.get(clientKey) === runLoop) {
      _inFlightImmediateClientFlushByClient.delete(clientKey);
    }
  }
}

async function runSingleImmediateClientTabsPass_(
  ctx,
  targetTabNames,
  rawSheetsApi = null,
  {
    notesChangedTabs = new Set(),
    allowClearAllNotesTabs = new Set(),
    deferBackgroundRecompute = false,
    skipPrimaryRelationalJobsSync = false,
    skipPrimaryRelationalInputsSync = false,
    preloadedInputsBundle = null,
    skipNotesFkSync = false,
    deferClientMetadataUpdate = false,
    preBumpedRevMap = null,
  } = {}
) {
  const clientKey = String(ctx.clientName || "").toLowerCase();
  _lastClientEditTimestampMap.set(clientKey, Date.now());

  const nonFormulaTabs = new Set(["Sessions", "AppLog", "Welcome"]);
  const skippedSet = _unpersistedSkippedClientTabsByClient.get(clientKey);
  const pendingNotesSet = _pendingNotesChangedTabsByClient.get(clientKey);
  const pendingClearSet = _pendingAllowClearAllNotesTabsByClient.get(clientKey);

  const allImmediateTabs = [
    ...new Set([...(skippedSet ? [...skippedSet] : []), ...(Array.isArray(targetTabNames) ? targetTabNames : [])]),
  ].filter((t) => t && !nonFormulaTabs.has(t));

  if (skippedSet) skippedSet.clear();

  const mergedNotesChanged = new Set([
    ...(pendingNotesSet ? [...pendingNotesSet] : []),
    ...(notesChangedTabs instanceof Set ? [...notesChangedTabs] : Array.isArray(notesChangedTabs) ? notesChangedTabs : []),
  ]);
  if (pendingNotesSet) pendingNotesSet.clear();

  const mergedAllowClearNotes = new Set([
    ...(pendingClearSet ? [...pendingClearSet] : []),
    ...(allowClearAllNotesTabs instanceof Set
      ? [...allowClearAllNotesTabs]
      : Array.isArray(allowClearAllNotesTabs)
        ? allowClearAllNotesTabs
        : []),
  ]);
  if (pendingClearSet) pendingClearSet.clear();

  if (allImmediateTabs.length === 0) {
    await drainAndRecordDeferredBridgeStructOps_(ctx);
    if (hasPendingOrInFlightClientRecompute_(clientKey)) {
      scheduleBackgroundClientRecompute_(ctx, rawSheetsApi);
    }
    return;
  }

  clearUnreconciledVirtualJobTabs_(clientKey, allImmediateTabs);

  const commitStructOpsAndStamp = async () => {
    if (ctx?.clientId && allImmediateTabs.some((t) => t === "Confirmed" || t === "Pipeline")) {
      const supabase = getSupabaseAdmin();
      if (supabase) {
        const stampPromise = supabase
          .from("clients")
          .select("metadata")
          .eq("id", ctx.clientId)
          .maybeSingle()
          .then(async ({ data }) => {
            if (!data) return null;
            const prevMeta = data.metadata && typeof data.metadata === "object" ? data.metadata : {};
            const prevState =
              prevMeta.relational_jobs_state && typeof prevMeta.relational_jobs_state === "object"
                ? prevMeta.relational_jobs_state
                : {};
            const { error: stampErr } = await supabase
              .from("clients")
              .update({
                metadata: {
                  ...prevMeta,
                  relational_jobs_state: {
                    ...prevState,
                    lastReconciledAt: new Date().toISOString(),
                    lastDirectWriteAt: new Date().toISOString(),
                  },
                },
              })
              .eq("id", ctx.clientId);
            if (stampErr) {
              console.warn(`[masterEngineService] Failed stamping relational_jobs_state (${ctx.clientName}):`, stampErr.message);
            }
            return null;
          })
          .catch(() => { });
        try {
          waitUntil(stampPromise);
        } catch {
          await stampPromise;
        }
      }
    }
    if (hasDeferredBridgeStructOps_(ctx)) {
      await drainAndRecordDeferredBridgeStructOps_(ctx);
    }
  };

  if (hasDeferredBridgeStructOps_(ctx)) {
    const { withClientSheetBridgeLock } = await import("./clientSheetBridgeService.js");
    await withClientSheetBridgeLock(ctx.clientName, commitStructOpsAndStamp);
  } else {
    await commitStructOpsAndStamp();
  }

  await Promise.all(
    allImmediateTabs.map((t) =>
      preBumpedRevMap?.has(t)
        ? Promise.resolve(preBumpedRevMap.get(t))
        : bumpCrossInstanceTabRevision_(ctx.clientName, "client", t)
    )
  ).catch(() => []);

  invalidateMasterEngineCache(ctx.clientName, "client", allImmediateTabs);
  const { invalidateClientRelationalFinancialsCache } = await import("./relationalFinancialsService.js");
  invalidateClientRelationalFinancialsCache(ctx.clientName);

  let activeSourceSet = _activeRecomputeSourceTabsByClient.get(clientKey);
  if (!activeSourceSet) {
    activeSourceSet = new Set();
    _activeRecomputeSourceTabsByClient.set(clientKey, activeSourceSet);
  }
  for (const t of allImmediateTabs) activeSourceSet.add(t);

  if (
    ctx.clientMode === "supabase" &&
    !ctx._suppressBridgeOutbound &&
    ctx.sheetBridgeMode &&
    ctx.sheetBridgeMode !== "off"
  ) {
    await drainAndRecordDeferredBridgeStructOps_(ctx);
    try {
      const { scheduleOutboundSheetBridgeSync } = await import("./clientSheetBridgeService.js");
      scheduleOutboundSheetBridgeSync(ctx.clientName, allImmediateTabs);
    } catch (bridgeErr) {
      console.warn(`[masterEngineService] Bridge schedule warning (${ctx.clientName}):`, bridgeErr?.message);
    }
  }

  queuePendingClientTabs_(ctx, allImmediateTabs);
  if (!deferBackgroundRecompute) {
    scheduleBackgroundClientRecompute_(ctx, rawSheetsApi);
  }
  return { localGrids: {} };
}

export async function commitDirectRelationalProjectionToEngine_(
  ctx,
  targetTabNames,
  {
    notesChangedTabs = [],
    allowClearAllNotesTabs = [],
    structuralRequests = [],
    sheetGidByTabName = {},
    deferBackgroundRecompute = false,
    skipPrimaryRelationalInputsSync = false,
    skipJobCustomFormulaSync = false,
    onlyCrossJobFormulas = false,
    editedJobId = null,
    editedJobIds = null,
    skipComparisonRecompute = false,
    deferComparisonRecompute = false,
    skipPureRelationalRecalc = false,
    awaitPureRelationalRecalc = false,
    forceBackgroundRecalcInTests = false,
    extraDirtyDomains = null,
    forceFullDirtyDomains = false,
    _flushingDeferredCommit = false,
    refreshClientAlertsInBackground = undefined,
  } = {}
) {
  if (!ctx?.clientName) return null;
  const tabs = [...new Set((Array.isArray(targetTabNames) ? targetTabNames : [targetTabNames]).filter(Boolean))];
  if (tabs.length === 0) return null;
  const deferredCap = tryCaptureDeferredProjectionCommit_(ctx, tabs, {
    notesChangedTabs, allowClearAllNotesTabs, structuralRequests, sheetGidByTabName,
    skipJobCustomFormulaSync, onlyCrossJobFormulas, editedJobId, editedJobIds,
    skipComparisonRecompute, deferComparisonRecompute, skipPureRelationalRecalc,
    awaitPureRelationalRecalc, forceBackgroundRecalcInTests, extraDirtyDomains, forceFullDirtyDomains, _flushingDeferredCommit,
  });
  if (deferredCap.captured) return deferredCap.placeholderResult;

  const clientKeyLower = String(ctx.clientName || "").trim().toLowerCase();
  clearUnreconciledVirtualJobTabs_(clientKeyLower, tabs);
  invalidateMasterEngineCache(ctx.clientName, "client", tabs);
  try {
    const { invalidateClientRelationalMasterCache } = await import("./relationalMasterService.js");
    invalidateClientRelationalMasterCache(ctx.clientName);
  } catch { }

  // Phase 9B-1: Pure Relational Calculation Engine direct dispatch (`pure_relational`)
  if (!ctx.clientId) {
    return { grids: {}, inputsBundle: null };
  }
  await Promise.all([
    markClientRecentDirectEdit(ctx.clientName),
    skipPureRelationalRecalc
      ? Promise.resolve()
      : import("./calcEngine/pureRelationalCalcEngine.js").then(({ markClientRelationalInputsDirty }) =>
          markClientRelationalInputsDirty(ctx.clientId)
        ),
    ...tabs.map((t) => bumpCrossInstanceTabRevision_(ctx.clientName, "client", t)),
  ]).catch(() => []);
  if (
    Array.isArray(structuralRequests) &&
    structuralRequests.length > 0 &&
    ctx.clientMode === "supabase" &&
    !ctx._suppressBridgeOutbound &&
    ctx.sheetBridgeMode &&
    ctx.sheetBridgeMode !== "off"
  ) {
    const metaBySheetId = new Map();
    if (sheetGidByTabName instanceof Map) {
      for (const [k, v] of sheetGidByTabName.entries()) {
        if (v && typeof v === "object" && v.tab_name) metaBySheetId.set(k, v);
        else if (typeof k === "string" && (typeof v === "number" || typeof v === "string")) {
          metaBySheetId.set(v, { tab_name: k });
        }
      }
    } else if (sheetGidByTabName && typeof sheetGidByTabName === "object") {
      for (const [k, v] of Object.entries(sheetGidByTabName)) {
        if (PROTOTYPE_KEYS.has(k)) continue;
        if (v && typeof v === "object" && v.tab_name) metaBySheetId.set(Number.isFinite(Number(k)) ? Number(k) : k, v);
        else if (typeof v === "number" || typeof v === "string") metaBySheetId.set(v, { tab_name: k });
      }
    }
    const { recordBridgeStructuralRequests } = await import("./clientSheetBridgeService.js");
    await recordBridgeStructuralRequests(ctx.clientName, structuralRequests, metaBySheetId);
  }
  const jobTabsToSync = tabs.filter((t) => t === "Confirmed" || t === "Pipeline");
  if (!skipJobCustomFormulaSync && jobTabsToSync.length > 0) {
    const { syncRelationalJobCustomFormulasDirect_ } = await import("./relationalJobFormulaSyncService.js");
    const supabase = getSupabaseAdmin();
    if (supabase) {
      await syncRelationalJobCustomFormulasDirect_(supabase, ctx, jobTabsToSync, {
        onlyCrossJobFormulas,
        editedJobId,
        editedJobIds,
      }).catch((fErr) => {
        console.warn(`[masterEngineService] Custom job formula sync warning (${ctx.clientName}):`, fErr?.message);
      });
    }
  }
  let p9Res = null;
  let didInvalidateCache = false;
  let scheduledRecalcBg = false;
  const baseDirtyDomains = forceFullDirtyDomains ? null : mapUpdatedClientTabsToDirtyDomains_(tabs);
  const mergedDirtyDomains = baseDirtyDomains === null
    ? null
    : [...new Set([...(baseDirtyDomains || []), ...(Array.isArray(extraDirtyDomains) ? extraDirtyDomains : [])].filter(Boolean))];
  const invalidateClientCaches_ = () =>
    import("./cacheService.js")
      .then(({ invalidatePmaClientCache }) => invalidatePmaClientCache(ctx.clientSheetId, ctx.masterSheetId))
      .catch(() => { });
  await invalidateClientCaches_();
  didInvalidateCache = true;
  if (!skipPureRelationalRecalc && !tabs.every((t) => t === "Report" || t === "DataForReport")) {
    const recalcOutcome = await scheduleOrRunInteractivePureRecalc({
      clientId: ctx.clientId,
      clientName: ctx.clientName,
      dirtyDomains: mergedDirtyDomains && mergedDirtyDomains.length > 0 ? mergedDirtyDomains : undefined,
      awaitRecalc: awaitPureRelationalRecalc,
      forceBackgroundInTests: forceBackgroundRecalcInTests,
      onPersisted: async (bgRes) => {
        await invalidateClientCaches_();
        const bgCommTabs = (Array.isArray(bgRes?.commSyncDirtyDomains) ? bgRes.commSyncDirtyDomains : [])
          .map((d) => (d === "dir" ? "Salaries" : d === "pl" ? "Outgoings" : null))
          .filter(Boolean);
        if (bgCommTabs.length > 0 && !ctx._suppressBridgeOutbound && ctx.sheetBridgeMode && ctx.sheetBridgeMode !== "off") {
          await import("./clientSheetBridgeService.js")
            .then(({ scheduleOutboundSheetBridgeSync }) => scheduleOutboundSheetBridgeSync(ctx.clientName, bgCommTabs))
            .catch(() => { });
        }
      },
    });
    scheduledRecalcBg = Boolean(recalcOutcome?.deferred);
    p9Res = recalcOutcome?.result || null;
  }
  let nativeCompMod = null;
  if (ctx.masterComputeMode === "native") {
    nativeCompMod = await import("./nativeMasterComparisonService.js").catch(() => null);
    if (nativeCompMod?.invalidateClientNativeMasterCompCache) {
      nativeCompMod.invalidateClientNativeMasterCompCache(ctx.clientName);
    }
  }
  const compDomains =
    !skipComparisonRecompute &&
    (ctx.masterComputeMode === "native" || ctx.comparisonExecMode === "relational") &&
    Array.isArray(tabs)
      ? mapClientTabsToMasterCompDomains_(tabs)
      : false;
  const shouldRunCompTask =
    compDomains === null || (Array.isArray(compDomains) && compDomains.length > 0);
  const runCompTask_ = shouldRunCompTask
    ? async () => {
        try {
          const { computeAndPersistNativeMasterComparisons } =
            nativeCompMod || (await import("./nativeMasterComparisonService.js"));
          await computeAndPersistNativeMasterComparisons(ctx, {
            source: "db",
            ...(compDomains ? { domains: compDomains } : {}),
          });
        } catch (compErr) {
          console.warn(`[masterEngineService] Direct comparison refresh warning (${ctx.clientName}):`, compErr?.message);
        }
      }
    : null;

  const commSyncDirtyDomains = Array.isArray(p9Res?.commSyncDirtyDomains) ? p9Res.commSyncDirtyDomains : [];
  const commSyncOutboundTabs = [];
  for (const d of commSyncDirtyDomains) {
    if (d === "dir" && !commSyncOutboundTabs.includes("Salaries")) commSyncOutboundTabs.push("Salaries");
    else if (d === "pl" && !commSyncOutboundTabs.includes("Outgoings")) commSyncOutboundTabs.push("Outgoings");
  }
  const bridgeOutboundTabs = [...new Set([...(Array.isArray(tabs) ? tabs : []), ...commSyncOutboundTabs])];

  if (!ctx._suppressBridgeOutbound && ctx.sheetBridgeMode && ctx.sheetBridgeMode !== "off") {
    const bridgePromise = import("./clientSheetBridgeService.js")
      .then(({ scheduleOutboundSheetBridgeSync }) =>
        scheduleOutboundSheetBridgeSync(ctx.clientName, bridgeOutboundTabs)
      )
      .catch(() => { });
    try {
      if (typeof waitUntil === "function") waitUntil(bridgePromise);
    } catch { }
  }
  const shouldRefreshAlerts = Boolean(
    refreshClientAlertsInBackground !== undefined
      ? refreshClientAlertsInBackground
      : process.env.VERCEL_ENV === "production"
  );
  const runAlertRefreshTask_ =
    shouldRefreshAlerts && !skipPureRelationalRecalc && ctx.clientId && ctx.clientName
      ? async () => {
          await import("./triageFlagSweepRunnerService.js")
            .then(({ runSingleClientTriageAndProactiveRefresh }) =>
              runSingleClientTriageAndProactiveRefresh({
                clientId: ctx.clientId,
                clientName: ctx.clientName,
                triggerSource: "direct_edit",
                skipIfDebounced: true,
              })
            )
            .catch(() => { });
        }
      : null;

  if (runCompTask_ && !deferComparisonRecompute) {
    await runCompTask_();
    if (runAlertRefreshTask_) {
      scheduleDeferredBgTask_(runAlertRefreshTask_, 350);
    }
  } else if (runCompTask_ && runAlertRefreshTask_) {
    // Chain comparison refresh -> single-client alert refresh inside one delayed waitUntil
    // so HTTP 200 and AlertMemory updates finish first with zero contention.
    scheduleDeferredBgTask_(async () => {
      await runCompTask_();
      await runAlertRefreshTask_();
    }, 350);
  } else if (runCompTask_) {
    scheduleDeferredBgTask_(runCompTask_, 350);
  } else if (runAlertRefreshTask_) {
    scheduleDeferredBgTask_(runAlertRefreshTask_, 350);
  }
  return {
    grids: {},
    inputsBundle: { outgoingItems: p9Res?.inputs?.outgoingItems || [] },
    phase9CalcMode: "pure_relational",
    counts: p9Res?.counts || null,
    budgetResult: p9Res?.result?.budgetResult || null,
    budgetRollups: p9Res?.inputs?.nbToFindRow?.budget_rollups || null,
    commSyncDirtyDomains,
    commSyncOutboundTabs,
    didInvalidateCache,
    recalcDeferredToBackground: scheduledRecalcBg,
  };
}

export async function recomputeClientFormulasAfterVirtualWrite_(ctx, updatedTabNames, rawSheetsApi) {
  const clientKey = String(ctx.clientName || "").toLowerCase();
  if (clientKey) {
    _bgClientRecomputeDeadlineByClient.delete(clientKey);
    wakeBackgroundClientRecomputeSleep_(clientKey);
  }
  _lastClientEditTimestampMap.set(clientKey, Date.now());
  if (Array.isArray(updatedTabNames) && updatedTabNames.length > 0) {
    queuePendingClientTabs_(ctx, updatedTabNames, { markUnreconciledVirtualJobs: true });
  }
  const skippedSet = _unpersistedSkippedClientTabsByClient.get(clientKey);
  if (skippedSet && skippedSet.size > 0) {
    queuePendingClientTabs_(ctx, [...skippedSet]);
    skippedSet.clear();
  }

  while (_inFlightClientRecomputeByClient.has(clientKey)) {
    await _inFlightClientRecomputeByClient.get(clientKey).catch(() => { });
  }

  const pendingSetCheck = _pendingClientTabsByClient.get(clientKey);
  if (!pendingSetCheck || pendingSetCheck.size === 0) {
    await drainAndRecordDeferredBridgeStructOps_(ctx);
    _activeRecomputeSourceTabsByClient.delete(clientKey);
    return;
  }

  const runPassPromise = (async () => {
    let needsMasterCompRefresh = false;
    let recomputeAllDomains = false;
    const affectedMasterDomains = new Set();
    while (true) {
      const pendingSet = _pendingClientTabsByClient.get(clientKey);
      if (!pendingSet || pendingSet.size === 0) break;
      const allUpdatedTabs = [...pendingSet];
      pendingSet.clear();
      clearUnreconciledVirtualJobTabs_(clientKey, allUpdatedTabs);
      const passRes = await executeClientFormulaRecomputePass_(ctx, clientKey, allUpdatedTabs, rawSheetsApi, {});
      if (passRes?.affectsMasterComparisons) {
        needsMasterCompRefresh = true;
        if (passRes.masterCompDomains === null) {
          recomputeAllDomains = true;
        } else if (Array.isArray(passRes.masterCompDomains)) {
          for (const d of passRes.masterCompDomains) affectedMasterDomains.add(d);
        }
      }
    }
    if (
      needsMasterCompRefresh &&
      (ctx.masterComputeMode === "native" || ctx.masterComputeMode === "shadow")
    ) {
      try {
        const {
          invalidateClientNativeMasterCompCache,
          computeAndPersistNativeMasterComparisons,
        } = await import("./nativeMasterComparisonService.js");
        invalidateClientNativeMasterCompCache(ctx.clientName);
        await computeAndPersistNativeMasterComparisons(ctx, {
          source: "db",
          domains: recomputeAllDomains || affectedMasterDomains.size === 0 ? null : [...affectedMasterDomains],
        });
        if (ctx.masterComputeMode === "native") {
          const [{ markMasterComparisonsFresh }, { invalidatePmaClientCache }] = await Promise.all([
            import("./masterSyncEngine.js"),
            import("./cacheService.js"),
          ]);
          markMasterComparisonsFresh(ctx.clientName);
          await invalidatePmaClientCache(ctx.clientSheetId, ctx.masterSheetId).catch(() => { });
        }
      } catch (e) {
        console.warn(
          `[masterEngineService] Post-client-recompute master comparison refresh warning (${ctx.clientName}):`,
          e?.message
        );
      }
    }
  })();

  _inFlightClientRecomputeByClient.set(clientKey, runPassPromise);
  try {
    await runPassPromise;
  } finally {
    if (_inFlightClientRecomputeByClient.get(clientKey) === runPassPromise) {
      _inFlightClientRecomputeByClient.delete(clientKey);
      if (!(_pendingClientTabsByClient.get(clientKey)?.size > 0)) {
        _activeRecomputeSourceTabsByClient.delete(clientKey);
      }
    }
  }
}

export async function recomputeClientFormulasForBridge(
  clientName,
  changedTabs = [],
  { allowClearAllNotesTabs = [] } = {}
) {
  const ctx = await resolveSupabaseSheetContext({ clientName });
  if (!ctx || ctx.clientMode !== "supabase") return;
  const tabs = Array.isArray(changedTabs) && changedTabs.length > 0 ? changedTabs : ["Confirmed"];
  const clearSet = new Set(Array.isArray(allowClearAllNotesTabs) ? allowClearAllNotesTabs : []);
  const suppressedCtx = { ...ctx, sheetRole: "client", _suppressBridgeOutbound: true, _fromInboundSheetBridge: true };
  if (
    ctx.phase9CalcMode === "pure_relational" &&
    ctx.clientId &&
    !tabs.includes("Report") &&
    !tabs.includes("DataForReport")
  ) {
    const clientKey = String(ctx.clientName || "").toLowerCase();
    const passRes = await executeClientFormulaRecomputePass_(suppressedCtx, clientKey, tabs, null, {});
    if (
      passRes?.affectsMasterComparisons &&
      (ctx.masterComputeMode === "native" || ctx.comparisonExecMode === "relational")
    ) {
      const { computeAndPersistNativeMasterComparisons } = await import("./nativeMasterComparisonService.js");
      await computeAndPersistNativeMasterComparisons(ctx, {
        source: "db",
        ...(passRes.masterCompDomains?.length ? { domains: passRes.masterCompDomains } : {}),
      }).catch((compErr) => {
        console.warn(`[masterEngineService] Bridge comparison refresh warning (${ctx.clientName}):`, compErr?.message);
      });
    }
    return;
  }
  await recomputeAndPersistImmediateClientTabs_(
    suppressedCtx,
    tabs,
    null,
    {
      notesChangedTabs: clearSet,
      allowClearAllNotesTabs: clearSet,
    }
  );
  await flushPendingClientRecomputes(null, ctx.clientName);
}

/**
 * Re-evaluates TODAY()-dependent client financial formulas (Calcs -> ConfCalcs/PipeCalcs
 * -> Performance -> Dashboard -> Cash -> Year0Data -> VAT -> GPbyPL -> ErrorCheck) and
 * updates `pulse_financial_statements` when the UTC date rolls over (e.g., 1st of month).
 */
export async function recomputeClientFinancialsForDateRollover(
  clientName,
  { skipMasterCompRefresh = true } = {}
) {
  const ctx = await resolveSupabaseSheetContext({ clientName });
  if (!ctx || ctx.clientMode !== "supabase") {
    return { skipped: true, reason: "not_supabase_client" };
  }
  const clientKey = String(ctx.clientName || "").toLowerCase();
  const suppressedCtx = { ...ctx, sheetRole: "client", _suppressBridgeOutbound: true };
  const passRes = await executeClientFormulaRecomputePass_(suppressedCtx, clientKey, ["KeyInfo"], null, {
    readConcurrency: 4,
    writeConcurrency: 2,
  });

  if (!skipMasterCompRefresh && (ctx.masterComputeMode === "native" || ctx.masterComputeMode === "shadow")) {
    const {
      invalidateClientNativeMasterCompCache,
      computeAndPersistNativeMasterComparisons,
    } = await import("./nativeMasterComparisonService.js");
    invalidateClientNativeMasterCompCache(ctx.clientName);
    await computeAndPersistNativeMasterComparisons(ctx, { source: "db" }).catch(() => { });
  }

  // Stamp `dashboard` row 1 updated_at only pre-0042 (`!stage5Ready`) so non-mutating days do not re-trigger rollovers
  const sb = getSupabaseAdmin();
  if (sb && ctx.clientId) {
    try {
      const { checkStage5SchemaStatus } = await import("./stage5SchemaStatus.js");
      const st5 = await checkStage5SchemaStatus({ supabase: sb }).catch(() => ({ stage5Ready: false }));
      if (!st5?.stage5Ready) {
        const { error: stampErr } = await sb
          .from("pulse_financial_statements")
          .update({ updated_at: new Date().toISOString() })
          .eq("client_id", ctx.clientId)
          .eq("statement_type", "dashboard")
          .eq("row_index", 1);
        if (stampErr) {
          console.warn(`[masterEngineRecompute] Failed stamping dashboard updated_at for ${ctx.clientName}:`, stampErr.message);
        }
      }
    } catch (_) { }
  }

  return {
    skipped: false,
    clientName: ctx.clientName,
    affectsMasterComparisons: Boolean(passRes?.affectsMasterComparisons),
  };
}

async function executeClientFormulaRecomputePass_(ctx, clientKey, allUpdatedTabs, rawSheetsApi, options = {}) {
  const nonFormulaTabs = new Set(["Sessions", "AppLog", "Welcome"]);
  const hasCalcRelevantChange = allUpdatedTabs.some((t) => !nonFormulaTabs.has(t));
  if (!hasCalcRelevantChange || !ctx?.clientId) {
    return { affectsMasterComparisons: false, masterCompDomains: [] };
  }
  if (allUpdatedTabs.every((t) => t === "Report" || t === "DataForReport" || nonFormulaTabs.has(t))) {
    return { affectsMasterComparisons: false, masterCompDomains: [] };
  }

  // Phase 9B-1+: All writes are direct relational; virtual-grid reconciliation removed in Phase 11 Stage 6.
  const jobTabsToSync = allUpdatedTabs.filter((t) => t === "Confirmed" || t === "Pipeline");
  if (!options?.skipJobCustomFormulaSync && jobTabsToSync.length > 0) {
    const { syncRelationalJobCustomFormulasDirect_ } = await import("./relationalJobFormulaSyncService.js");
    const supabase = getSupabaseAdmin();
    if (supabase) {
      await syncRelationalJobCustomFormulasDirect_(supabase, ctx, jobTabsToSync).catch((fErr) => {
        console.warn(`[masterEngineService] Custom job formula sync warning (${ctx.clientName}):`, fErr?.message);
      });
    }
  }
  const { recalculateClientPureRelational } = await import("./calcEngine/pureRelationalCalcEngine.js");
  await recalculateClientPureRelational({
    clientId: ctx.clientId,
    clientName: ctx.clientName,
    persist: true,
    dirtyDomains: mapUpdatedClientTabsToDirtyDomains_(allUpdatedTabs),
    ...(Number.isFinite(Number(options?.readConcurrency)) ? { readConcurrency: Number(options.readConcurrency) } : {}),
    ...(Number.isFinite(Number(options?.writeConcurrency)) ? { writeConcurrency: Number(options.writeConcurrency) } : {}),
  });
  invalidateMasterEngineCache(ctx.clientName, "client");
  await import("./cacheService.js")
    .then(({ invalidatePmaClientCache }) =>
      invalidatePmaClientCache(ctx.clientSheetId, ctx.masterSheetId)
    )
    .catch(() => { });
  if (ctx.masterComputeMode === "native") {
    import("./nativeMasterComparisonService.js")
      .then(({ invalidateClientNativeMasterCompCache }) => invalidateClientNativeMasterCompCache(ctx.clientName))
      .catch(() => { });
  }
  if (
    !ctx._suppressBridgeOutbound &&
    ctx.clientMode === "supabase" &&
    ctx.sheetBridgeMode &&
    ctx.sheetBridgeMode !== "off"
  ) {
    import("./clientSheetBridgeService.js")
      .then(({ scheduleOutboundSheetBridgeSync }) =>
        scheduleOutboundSheetBridgeSync(ctx.clientName, allUpdatedTabs)
      )
      .catch(() => { });
  }
  const masterCompTabsP9 = allUpdatedTabs.filter((t) => MASTER_COMP_AFFECTING_CLIENT_TABS.has(t));
  return {
    affectsMasterComparisons: masterCompTabsP9.length > 0,
    masterCompDomains: masterCompTabsP9.length > 0 ? mapClientTabsToMasterCompDomains_(masterCompTabsP9) : [],
    phase9CalcMode: "pure_relational",
  };
}
