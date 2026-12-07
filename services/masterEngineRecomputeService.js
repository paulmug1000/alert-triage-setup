// Split module from masterEngineService.js (masterEngineRecomputeService.js)
import { waitUntil } from "@vercel/functions";
import { getSupabaseAdmin } from "./supabaseClient.js";
import {
  evaluateOutgoingsMasterTab,
  evaluateInvAppList,
  evaluateInvDashList,
  evaluateInvComp,
  evaluateJnlAppList,
  evaluateDirDashList,
  evaluateDirComp,
  evaluateCRMList,
  evaluateCRMComp,
  evaluateKeyInfoAndPLComp,
  evaluateTimeComp,
  evaluateYear0Data,
  compactGrid2D,
} from "./gasRuntime/masterFormulaEngine.js";
import { recalculateClientGrids } from "./gasRuntime/clientFormulaEngine.js";
import {
  parseA1Range,
  getOrLoadVirtualTabGrid_,
  applyWriteToGrid2D_,
  bumpTabWriteRevision_,
  saveVirtualTabGrid_,
  _gridMemoryCache,
  PHASE4_MASTER_TAB_SET_,
  setGridMemoryCache_,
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
  stampRecordCrossInstanceRev_,
  PROTOTYPE_KEYS,
  resolveSupabaseSheetContext,
  getTabWriteRevision_,
  getCrossInstanceTabRevisionsBatch_,
  GRID_CACHE_TTL_MS,
  doesCachedClientRecordSatisfy_,
  shouldStoreClientRecordInCache_,
  _useClientRoleFallback,
  expandClientTabFromStorage_,
  shouldSyncNormalizedMirrorTables,
  syncStructuredClientTablesFromGrids_,
  syncStructuredKeyInfoFromGrid_,
} from "./masterEngineCore.js";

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
    tabsSet.has("PipeCalcs");
  let needsPl =
    tabsSet.has("PLComp") ||
    tabsSet.has("PLFromApp") ||
    tabsSet.has("Year0PLFromApp") ||
    tabsSet.has("PLAdds") ||
    tabsSet.has("Outgoings");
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
    tabsSet.has("Outgoings") ||
    tabsSet.has("OutgNotes");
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
          needsPl = true;
          needsInv = true;
          needsDir = true;
          needsYear0 = true;
          needsTime = true;
        } else if (r0 === 3 && c0 === 16) {
          // Q4: accounting tool
          needsInv = true;
        } else if (r0 === 8 && c0 === 1) {
          // B9: VAT rate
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

  // Also mirror into virtual Client Sheet if client_mode === 'supabase'
  if (ctx.clientMode === "supabase") {
    try {
      const byTab = new Map();
      for (const u of clientDataUpdates) {
        if (!byTab.has(u.parsed.tabName)) byTab.set(u.parsed.tabName, []);
        byTab.get(u.parsed.tabName).push(u);
      }

      const updatedTabs = new Set();
      const isNonFormulaOnly = isNonFormulaKeyInfoOnlyUpdates_(clientDataUpdates);
      const deferBg = Boolean(options.deferBackgroundRecompute);
      const skipImmediateFlush = Boolean(options.skipFormulaRecompute);

      await Promise.all(
        [...byTab.entries()].map(async ([tabName, tabUpdates]) => {
          const rec = await getOrLoadVirtualTabGrid_(ctx, "client", tabName, rawSheetsApi);
          if (!Array.isArray(rec.values_grid) || rec.values_grid.length === 0) return;
          const prevValSnap = snapshotClientValuesForDiff_(tabName, rec.values_grid);
          const prevFormSnap = snapshotClientValuesForDiff_(tabName, rec.formulas_grid || rec.values_grid);
          let nextVals = rec.values_grid;
          let nextForms = rec.formulas_grid || rec.values_grid;
          for (const u of tabUpdates) {
            nextVals = applyWriteToGrid2D_(nextVals, u.parsed, u.values, {
              sheetRole: "client",
              tabName,
              valueInputOption: "USER_ENTERED",
              notesGrid: rec.notes_grid,
              isFormulaGrid: false,
            });
            nextForms = applyWriteToGrid2D_(nextForms, u.parsed, u.values, {
              sheetRole: "client",
              tabName,
              valueInputOption: "USER_ENTERED",
              notesGrid: rec.notes_grid,
              isFormulaGrid: true,
            });
          }
          if (
            snapshotClientValuesForDiff_(tabName, nextVals) === prevValSnap &&
            snapshotClientValuesForDiff_(tabName, nextForms) === prevFormSnap
          ) {
            return;
          }
          bumpTabWriteRevision_(ctx.clientName, "client", tabName);
          await saveVirtualTabGrid_(ctx, "client", tabName, nextVals, nextForms, rec.notes_grid, {
            memoryOnly:
              !isNonFormulaOnly &&
              !["Sessions", "AppLog", "Welcome", "OutgNotes"].includes(tabName),
          });
          updatedTabs.add(tabName);
        })
      );

      if (updatedTabs.size > 0) {
        if (isNonFormulaOnly) {
          await syncPhase5FinancialsIfEnabled_(ctx, ["KeyInfo"]);
          await import("./cacheService.js")
            .then(({ invalidatePmaClientCache }) => invalidatePmaClientCache(ctx.clientSheetId, ctx.masterSheetId))
            .catch(() => { });
        } else if (skipImmediateFlush) {
          queuePendingClientTabs_(ctx, [...updatedTabs], { isSkippedStep: true });
        } else {
          const clientCtx = { ...ctx, sheetRole: "client" };
          await recomputeAndPersistImmediateClientTabs_(clientCtx, [...updatedTabs], rawSheetsApi, {
            deferBackgroundRecompute: deferBg,
          });
        }
        if (ctx.sheetBridgeMode && ctx.sheetBridgeMode !== "off") {
          import("./clientSheetBridgeService.js")
            .then(({ scheduleOutboundSheetBridgeSync }) =>
              scheduleOutboundSheetBridgeSync(ctx.clientName, [...updatedTabs])
            )
            .catch(() => { });
        }
      }
    } catch (err) {
      console.warn(`[masterEngineService] Virtual Client Sheet mirror warning (${ctx.clientName}):`, err.message);
    }
  }
}

export async function recomputeMasterFormulasForTabs(ctx, updatedTabNames = [], rawSheetsApi = null) {
  return recomputeMasterFormulasAfterVirtualWrite_(ctx, updatedTabNames, rawSheetsApi);
}

export async function recomputeMasterFormulasAfterVirtualWrite_(ctx, updatedTabNames, rawSheetsApi, options = {}) {
  const tabsSet = new Set(updatedTabNames);
  const forced = options.forcedDomains || null;
  const needsCrm = forced
    ? Boolean(forced.needsCrm)
    : (tabsSet.has("CRMComp") ||
      tabsSet.has("DataFromCRM") ||
      tabsSet.has("CRMList") ||
      tabsSet.has("KeyInfo") ||
      tabsSet.has("ConfCalcs") ||
      tabsSet.has("PipeCalcs"));
  const needsPl = forced
    ? Boolean(forced.needsPl)
    : (tabsSet.has("PLComp") ||
      tabsSet.has("PLFromApp") ||
      tabsSet.has("Year0PLFromApp") ||
      tabsSet.has("PLAdds") ||
      tabsSet.has("KeyInfo") ||
      tabsSet.has("Outgoings"));
  const needsInv = forced
    ? Boolean(forced.needsInv)
    : (tabsSet.has("InvFromApp") ||
      tabsSet.has("InvAppList") ||
      tabsSet.has("InvDashList") ||
      tabsSet.has("InvComp") ||
      tabsSet.has("ConfCalcs") ||
      tabsSet.has("KeyInfo"));
  const needsDir = forced
    ? Boolean(forced.needsDir)
    : (tabsSet.has("JnlsFromApp") ||
      tabsSet.has("JnlAppList") ||
      tabsSet.has("DirDashList") ||
      tabsSet.has("DirComp") ||
      tabsSet.has("ConfCalcs") ||
      tabsSet.has("Outgoings") ||
      tabsSet.has("OutgNotes") ||
      tabsSet.has("KeyInfo"));
  const needsYear0 = forced
    ? Boolean(forced.needsYear0)
    : (tabsSet.has("Year0PLFromApp") ||
      tabsSet.has("Year0Data") ||
      tabsSet.has("KeyInfo"));
  const needsTime = forced
    ? Boolean(forced.needsTime)
    : (tabsSet.has("DataFromTime") ||
      tabsSet.has("TimeComp") ||
      tabsSet.has("KeyInfo"));

  if (!needsCrm && !needsPl && !needsInv && !needsDir && !needsYear0 && !needsTime) return [];

  const masterTabsNeeded = new Set(["KeyInfo", "DataChgAlert"]);
  if (needsCrm) {
    ["DataFromCRM", "CRMList", "CRMComp", "ConfCalcs", "PipeCalcs"].forEach((t) => masterTabsNeeded.add(t));
  }
  if (needsPl) {
    ["Outgoings", "PLFromApp", "Year0PLFromApp", "PLAdds", "PLComp", "InvFromApp", "JnlsFromApp", "CRMList"].forEach((t) =>
      masterTabsNeeded.add(t)
    );
  }
  if (needsInv) {
    ["InvFromApp", "InvAppList", "InvDashList", "InvComp", "ConfCalcs"].forEach((t) => masterTabsNeeded.add(t));
  }
  if (needsDir) {
    ["JnlsFromApp", "JnlAppList", "DirDashList", "DirComp", "ConfCalcs", "Outgoings", "OutgNotes"].forEach((t) =>
      masterTabsNeeded.add(t)
    );
  }
  if (needsYear0) {
    ["Year0Data", "Year0PLFromApp"].forEach((t) => masterTabsNeeded.add(t));
  }
  if (needsTime) {
    ["TimeComp", "DataFromTime"].forEach((t) => masterTabsNeeded.add(t));
  }

  const grids = Object.create(null);
  const recordsByTab = {};
  const clientKey = String(ctx.clientName || "").toLowerCase();
  const missingMasterTabs = [];
  let nativeCompTabsSet = null;
  if (ctx.masterComputeMode === "native") {
    try {
      const { MASTER_COMP_TYPE_BY_TAB } = await import("./nativeMasterComparisonService.js");
      nativeCompTabsSet = new Set([
        "KeyInfo",
        "DataChgAlert",
        "PLAdds",
        ...Object.keys(MASTER_COMP_TYPE_BY_TAB || {}),
      ]);
    } catch { }
  }
  for (const t of masterTabsNeeded) {
    const cached = _gridMemoryCache.get(`${clientKey}::master::${t}`);
    if (cached && cached.expiresAt > Date.now() && !cached.record._valuesOnlyLoaded) {
      recordsByTab[t] = cached.record;
    } else if (ctx.masterReadMode === "relational" && PHASE4_MASTER_TAB_SET_.has(t)) {
      // Phase 4 relational tables are loaded via getOrLoadVirtualTabGrid_ below
      continue;
    } else if (nativeCompTabsSet && nativeCompTabsSet.has(t)) {
      // Phase 6B native master context & comparison tabs are loaded via getOrLoadVirtualTabGrid_ below
      continue;
    } else {
      missingMasterTabs.push(t);
    }
  }
  const supabase = getSupabaseAdmin();
  if (missingMasterTabs.length > 0 && supabase && !ctx.gridStorageRetired) {
    const { data: mRows } = await supabase
      .from("master_sheet_grids")
      .select("id, client_id, client_name, sheet_role, tab_name, values_grid, notes_grid, row_count, col_count")
      .eq("client_name", ctx.clientName)
      .eq("sheet_role", "master")
      .in("tab_name", missingMasterTabs);
    for (const r of mRows || []) {
      r.values_grid = compactGrid2D(r.values_grid || []);
      r.formulas_grid = r.values_grid;
      recordsByTab[r.tab_name] = r;
      setGridMemoryCache_(`${clientKey}::master::${r.tab_name}`, r);
    }
  }
  const tabsToLoadList = [...masterTabsNeeded].filter((t) => !recordsByTab[t]);
  const [loadedTabRecords, reconPlAdds] = await Promise.all([
    Promise.all(
      tabsToLoadList.map(async (t) => [t, await getOrLoadVirtualTabGrid_(ctx, "master", t, rawSheetsApi)])
    ),
    needsPl && ctx.reconSheetId
      ? getOrLoadVirtualTabGrid_(ctx, "recon", "PLAdds", rawSheetsApi).catch(() => null)
      : Promise.resolve(null),
  ]);
  for (const [t, rec] of loadedTabRecords) {
    recordsByTab[t] = rec;
  }
  for (const t of masterTabsNeeded) {
    const rec = recordsByTab[t];
    grids[t] = Array.isArray(rec?.values_grid) ? rec.values_grid.map((r) => (Array.isArray(r) ? [...r] : [])) : [];
  }
  if (Array.isArray(reconPlAdds?.values_grid) && reconPlAdds.values_grid.length > 0) {
    grids.ReconPLAdds = reconPlAdds.values_grid;
  }

  const watchedKeyInfoCells = [
    { range: "KeyInfo!E21", r: 20, c: 4 },
    { range: "KeyInfo!I29", r: 28, c: 8 },
    { range: "KeyInfo!E2", r: 1, c: 4 },
    { range: "KeyInfo!F2", r: 1, c: 5 },
    { range: "KeyInfo!B4", r: 3, c: 1 },
    { range: "KeyInfo!E6", r: 5, c: 4 },
    { range: "KeyInfo!F6", r: 5, c: 5 },
    { range: "KeyInfo!B7", r: 6, c: 1 },
    { range: "KeyInfo!D9", r: 8, c: 3 },
  ];
  const prevKeyInfoVals = watchedKeyInfoCells.map((cell) => grids.KeyInfo?.[cell.r]?.[cell.c] ?? "");

  const masterSnapCache = new Map();
  const snapMaster_ = (t) => {
    if (!masterSnapCache.has(t)) {
      masterSnapCache.set(t, JSON.stringify(grids[t] || []));
    }
    return masterSnapCache.get(t);
  };

  const dirtyCandidates = new Set();
  if (needsCrm) {
    snapMaster_("CRMList");
    snapMaster_("CRMComp");
    evaluateCRMList(grids);
    evaluateCRMComp(grids);
    dirtyCandidates.add("CRMList");
    dirtyCandidates.add("CRMComp");
  }
  if (needsPl || needsCrm || needsYear0) {
    if (tabsSet.has("KeyInfo") || tabsSet.has("Outgoings")) {
      snapMaster_("Outgoings");
      evaluateOutgoingsMasterTab(grids);
      dirtyCandidates.add("Outgoings");
    }
    snapMaster_("KeyInfo");
    if (needsPl) snapMaster_("PLComp");
    evaluateKeyInfoAndPLComp(grids, { clientSheetId: ctx?.clientSheetId || "" });
    dirtyCandidates.add("KeyInfo");
    if (needsPl) dirtyCandidates.add("PLComp");
  }
  if (needsYear0 && grids.Year0Data?.length > 0) {
    snapMaster_("Year0Data");
    evaluateYear0Data(grids);
    dirtyCandidates.add("Year0Data");
  }
  if (needsTime && grids.TimeComp?.length > 0) {
    snapMaster_("TimeComp");
    evaluateTimeComp(grids);
    dirtyCandidates.add("TimeComp");
  }
  if (needsInv) {
    snapMaster_("InvAppList");
    snapMaster_("InvDashList");
    snapMaster_("InvComp");
    evaluateInvAppList(grids);
    evaluateInvDashList(grids);
    evaluateInvComp(grids);
    dirtyCandidates.add("InvAppList");
    dirtyCandidates.add("InvDashList");
    dirtyCandidates.add("InvComp");
  }
  if (needsDir) {
    snapMaster_("JnlAppList");
    snapMaster_("DirDashList");
    snapMaster_("DirComp");
    evaluateJnlAppList(grids);
    evaluateDirDashList(grids);
    evaluateDirComp(grids);
    dirtyCandidates.add("JnlAppList");
    dirtyCandidates.add("DirDashList");
    dirtyCandidates.add("DirComp");
  }

  const changedMasterTabs = [...dirtyCandidates].filter(
    (t) => JSON.stringify(grids[t] || []) !== masterSnapCache.get(t)
  );

  if (changedMasterTabs.length > 0) {
    await Promise.all(
      changedMasterTabs.map((t) => {
        const origRec = recordsByTab[t] || {};
        return saveVirtualTabGrid_(ctx, "master", t, grids[t] || [], origRec.formulas_grid, origRec.notes_grid, {
          skipNativeComparisonRefresh: Boolean(options.skipNativeComparisonRefresh),
        });
      })
    );
    if (!options.skipPhase4Sync) {
      await syncPhase4MasterIngestionIfEnabled_(ctx, changedMasterTabs);
    }
  }

  const mirrorUpdates = [];
  watchedKeyInfoCells.forEach((cell, idx) => {
    const nextVal = grids.KeyInfo?.[cell.r]?.[cell.c] ?? "";
    if (nextVal !== prevKeyInfoVals[idx]) {
      mirrorUpdates.push({ range: cell.range, values: [[nextVal]] });
    }
  });
  if (mirrorUpdates.length > 0 && !options.skipMirrorToClient) {
    await mirrorMasterWriteToClientSheetIfNeeded_(ctx, rawSheetsApi, mirrorUpdates, {
      deferBackgroundRecompute: Boolean(options.deferBackgroundRecompute),
    });
  }
  return changedMasterTabs;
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
  isConcurrentFn = () => false,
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

function formulaRefsMissingSheetInMap_(f, currentTab, loadedMap) {
  if (typeof f !== "string" || !f.includes("!")) return false;
  const stripped = f.replace(/"(?:""|[^"])*"/g, "");
  const hasTab = (name) =>
    loadedMap instanceof Set ? loadedMap.has(name) : Boolean(loadedMap && loadedMap[name]);
  const matches = stripped.matchAll(/(?:'([^']+)'|([A-Za-z0-9_]+))!/g);
  for (const m of matches) {
    const refTab = m[1] || m[2];
    if (refTab && refTab !== currentTab && refTab !== "REF" && !hasTab(refTab)) {
      return true;
    }
  }
  return false;
}

let _coreClientFormulaTabsSet = null;
function getCoreClientFormulaTabsSet_() {
  if (!_coreClientFormulaTabsSet) {
    _coreClientFormulaTabsSet = new Set([
      ...CORE_CLIENT_TABS,
      "REF",
      "AppData",
      "FormCheck",
    ]);
  }
  return _coreClientFormulaTabsSet;
}

async function loadReferencedReconGridsForClientFormulas_(ctx, formulaGrids, rawSheetsApi = null) {
  const reconTabs = new Set();
  const rx = /IMPORTRANGE\s*\(\s*(?:KeyInfo!)?\$?G\$?1\s*,\s*"([^"]+)"/gi;
  for (const fGrid of formulaGrids || []) {
    if (!Array.isArray(fGrid)) continue;
    for (let r = 0; r < fGrid.length; r++) {
      const row = fGrid[r];
      if (!Array.isArray(row)) continue;
      for (let c = 0; c < row.length; c++) {
        const f = row[c];
        if (typeof f !== "string" || !f.includes("!") || !/IMPORTRANGE/i.test(f)) continue;
        rx.lastIndex = 0;
        let m;
        while ((m = rx.exec(f)) !== null) {
          const refRange = m[1] || "";
          const bang = refRange.indexOf("!");
          if (bang > 0) {
            const tabName = refRange.slice(0, bang).trim().replace(/^'|'$/g, "");
            if (tabName) reconTabs.add(tabName);
          }
        }
      }
    }
  }
  if (reconTabs.size === 0) return null;
  const out = Object.create(null);
  if (ctx?.reconReadMode === "relational") {
    try {
      const {
        isManagedReconTab,
        preloadClientRelationalReconBundle,
        reconstructRelationalReconTabFromBundle,
      } = await import("./relationalReconService.js");
      const bundle = await preloadClientRelationalReconBundle(ctx, { source: "db" });
      for (const tabName of reconTabs) {
        if (!isManagedReconTab(tabName)) continue;
        const relRec = reconstructRelationalReconTabFromBundle(bundle, tabName);
        if (relRec && Array.isArray(relRec.values_grid)) {
          out[tabName] = { values: relRec.values_grid };
        }
      }
    } catch { }
  }
  const missingReconTabs = [...reconTabs].filter((t) => !out[t]);
  if (missingReconTabs.length > 0) {
    await Promise.all(
      missingReconTabs.map(async (tabName) => {
        const rec = await getOrLoadVirtualTabGrid_(ctx, "recon", tabName, rawSheetsApi, {
          valuesOnly: true,
        }).catch(() => null);
        if (rec && Array.isArray(rec.values_grid)) {
          out[tabName] = { values: rec.values_grid };
        }
      })
    );
  }
  return Object.keys(out).length > 0 ? out : null;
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

  const localGrids = Object.create(null);
  const records = {};

  // Always include KeyInfo in localGrids if cached (or load it if a tab besides Confirmed/Pipeline needs it)
  // and if Outgoings is updated, include values-only Dashboard so Row 111 ("Making up CoS") evaluates immediately.
  const needKeyInfo = allImmediateTabs.some((t) => t !== "Confirmed" && t !== "Pipeline");
  const needDashboard = allImmediateTabs.includes("Outgoings") && !allImmediateTabs.includes("Dashboard");

  const keyInfoCacheKey = `${clientKey}::client::KeyInfo`;
  const keyInfoEntry = _gridMemoryCache.get(keyInfoCacheKey);
  let keyInfoRec = keyInfoEntry && keyInfoEntry.expiresAt > Date.now() ? keyInfoEntry.record : null;

  const dashEntry = needDashboard ? _gridMemoryCache.get(`${clientKey}::client::Dashboard`) : null;
  let dashRec = dashEntry && dashEntry.expiresAt > Date.now() ? dashEntry.record : null;

  const [loadedKeyInfoRec, loadedDashRec] = await Promise.all([
    !keyInfoRec && needKeyInfo
      ? getOrLoadVirtualTabGrid_(ctx, "client", "KeyInfo", rawSheetsApi, { valuesOnly: true })
      : Promise.resolve(null),
    !dashRec && needDashboard
      ? getOrLoadVirtualTabGrid_(ctx, "client", "Dashboard", rawSheetsApi, { valuesOnly: true }).catch(() => null)
      : Promise.resolve(null),
  ]);
  if (!keyInfoRec && loadedKeyInfoRec) keyInfoRec = loadedKeyInfoRec;
  if (!dashRec && loadedDashRec) dashRec = loadedDashRec;

  if (keyInfoRec && !allImmediateTabs.includes("KeyInfo")) {
    localGrids.KeyInfo = {
      values: Array.isArray(keyInfoRec.values_grid) ? keyInfoRec.values_grid : [],
      formulas: Array.isArray(keyInfoRec.formulas_grid) ? keyInfoRec.formulas_grid : [],
      notes: keyInfoRec.notes_grid || {},
    };
  }

  if (dashRec) {
    localGrids.Dashboard = {
      values: Array.isArray(dashRec.values_grid) ? dashRec.values_grid : [],
      formulas: [],
      notes: {},
    };
  }

  const autoDerivedDashboard =
    allImmediateTabs.includes("Performance") && !allImmediateTabs.includes("Dashboard");
  const immediateEvalTabs = autoDerivedDashboard
    ? [...allImmediateTabs, "Dashboard"]
    : allImmediateTabs;

  // If Performance is updated directly (e.g. Month Actual/Forecast or Corp Tax rate), include values-only
  // KeyInfo/Calcs/NBtoFind/Outgoings/ErrorCheck so Performance & Dashboard evaluate immediately in Step 1.
  if (allImmediateTabs.includes("Performance")) {
    const perfDeps = ["KeyInfo", "Calcs", "NBtoFind", "Outgoings", "ErrorCheck"].filter(
      (depTab) => !immediateEvalTabs.includes(depTab) && !localGrids[depTab]
    );
    if (perfDeps.length > 0) {
      await Promise.all(
        perfDeps.map(async (depTab) => {
          const depEntry = _gridMemoryCache.get(`${clientKey}::client::${depTab}`);
          let depRec = depEntry && depEntry.expiresAt > Date.now() ? depEntry.record : null;
          if (!depRec) {
            depRec = await getOrLoadVirtualTabGrid_(ctx, "client", depTab, rawSheetsApi, { valuesOnly: true }).catch(() => null);
          }
          if (depRec) {
            localGrids[depTab] = {
              values: Array.isArray(depRec.values_grid) ? depRec.values_grid : [],
              formulas: [],
              notes: {},
            };
          }
        })
      );
    }
  }

  // If Confirmed or Pipeline is updated directly, preload values-only KeyInfo so formulas like AH (KeyInfo!$D$12)
  // evaluate immediately instead of hitting refsMissing and skipping value clears.
  if (
    (allImmediateTabs.includes("Confirmed") || allImmediateTabs.includes("Pipeline")) &&
    !allImmediateTabs.includes("KeyInfo") &&
    !localGrids.KeyInfo
  ) {
    const kiEntry = _gridMemoryCache.get(`${clientKey}::client::KeyInfo`);
    let kiRec = kiEntry && kiEntry.expiresAt > Date.now() ? kiEntry.record : null;
    if (!kiRec) {
      kiRec = await getOrLoadVirtualTabGrid_(ctx, "client", "KeyInfo", rawSheetsApi, { valuesOnly: true }).catch(() => null);
    }
    if (kiRec) {
      localGrids.KeyInfo = {
        values: Array.isArray(kiRec.values_grid) ? kiRec.values_grid : [],
        formulas: [],
        notes: {},
      };
    }
  }

  // If OutgNotes is updated, include cached Outgoings (with notes) so notes sync accurately
  if (allImmediateTabs.includes("OutgNotes") && !allImmediateTabs.includes("Outgoings")) {
    const outgEntry = _gridMemoryCache.get(`${clientKey}::client::Outgoings`);
    const outgRec =
      outgEntry && outgEntry.expiresAt > Date.now() && outgEntry.record?._notesLoaded !== false
        ? outgEntry.record
        : null;
    if (outgRec) {
      localGrids.Outgoings = {
        values: Array.isArray(outgRec.values_grid) ? outgRec.values_grid : [],
        formulas: Array.isArray(outgRec.formulas_grid) ? outgRec.formulas_grid : [],
        notes: outgRec.notes_grid || {},
      };
    }
  }

  const loadedImmediateRecs = await Promise.all(
    immediateEvalTabs.map(async (tabName) => {
      const cacheKey = `${clientKey}::client::${tabName}`;
      const entry = _gridMemoryCache.get(cacheKey);
      let rec =
        entry && entry.expiresAt > Date.now() && !entry.record?._valuesOnlyLoaded
          ? entry.record
          : null;
      if (!rec) {
        rec = await getOrLoadVirtualTabGrid_(ctx, "client", tabName, rawSheetsApi);
      }
      return [tabName, rec];
    })
  );
  for (const [tabName, rec] of loadedImmediateRecs) {
    if (!rec) continue;
    records[tabName] = rec;
    const origVals = Array.isArray(rec.values_grid) ? rec.values_grid : [];
    const vGrid = origVals.map((r) => (Array.isArray(r) ? [...r] : []));
    const fGrid =
      Array.isArray(rec.formulas_grid) && rec.formulas_grid.length > 0
        ? rec.formulas_grid
        : vGrid.map((r) => [...r]);
    localGrids[tabName] = {
      values: vGrid,
      formulas: fGrid,
      notes: rec.notes_grid || {},
    };
  }

  // Wipe self-contained formula cells on each target tab so recalculateClientGrids computes fresh values
  const preservedFormulaValues = new Map();
  const refsMissingPreserved = new Map();
  for (const tabName of immediateEvalTabs) {
    const entry = localGrids[tabName];
    if (!entry) continue;
    const { values: vGrid, formulas: fGrid } = entry;
    const maxWipeR =
      (tabName === "Confirmed" || tabName === "ConfCalcs" || tabName === "Pipeline" || tabName === "PipeCalcs") &&
        fGrid.length > 350
        ? Math.min(fGrid.length, findLastActiveClientJobRow_(vGrid, tabName.startsWith("Conf") ? 295 : 105) + 4)
        : fGrid.length;
    for (let r = 0; r < maxWipeR; r++) {
      const rowF = fGrid[r] || [];
      for (let c = 0; c < rowF.length; c++) {
        const f = rowF[c];
        if (typeof f === "string" && f.startsWith("=")) {
          const curV = vGrid[r]?.[c];
          if (typeof curV === "string" && curV.startsWith("#REF! (Array result was not expanded")) {
            continue;
          }
          if (tabName === "DataForReport" && (c === 6 || r === 2)) {
            continue;
          }
          const refsMissing = formulaRefsMissingSheetInMap_(f, tabName, localGrids);
          const hasImportRange = /IMPORTRANGE\s*\(/i.test(f);
          if (
            (refsMissing || hasImportRange) &&
            curV !== "" &&
            curV !== null &&
            curV !== undefined &&
            !(typeof curV === "string" && curV.startsWith("#VALUE! (Cannot coerce 'Symbol("))
          ) {
            preservedFormulaValues.set(`${tabName}!${r},${c}`, curV);
          }
          if (refsMissing) {
            if (
              curV !== "" &&
              curV !== null &&
              curV !== undefined &&
              !(typeof curV === "string" && curV.startsWith("#VALUE! (Cannot coerce 'Symbol("))
            ) {
              refsMissingPreserved.set(`${tabName}!${r},${c}`, curV);
            }
            continue;
          }
          if (vGrid[r]) vGrid[r][c] = "";
        }
      }
    }
  }

  const reconGrids = localGrids.Cash?.formulas
    ? await loadReferencedReconGridsForClientFormulas_(ctx, [localGrids.Cash.formulas], rawSheetsApi)
    : null;

  recalculateClientGrids(localGrids, {
    changedTabs: immediateEvalTabs,
    onlyTabs: new Set(immediateEvalTabs),
    reconGrids,
    preservedFormulaValues,
  });

  for (const [key, prevVal] of refsMissingPreserved.entries()) {
    const bangIdx = key.lastIndexOf("!");
    if (bangIdx <= 0) continue;
    const tName = key.slice(0, bangIdx);
    const [rStr, cStr] = key.slice(bangIdx + 1).split(",");
    const rIdx = Number(rStr);
    const cIdx = Number(cStr);
    if (localGrids[tName]?.values?.[rIdx]) {
      localGrids[tName].values[rIdx][cIdx] = prevVal;
    }
  }

  const isPhase7dRelational = ctx.clientComputeMode === "native" && ctx.calcExecMode === "relational";
  const metaTouchTabsImmediate = [];
  const immediateWriteTabs = [];
  const directRelationalInputSet = new Set(["Confirmed", "Pipeline", "Salaries", "Outgoings", "OutgNotes", "Budget", "NBtoFind"]);
  for (const t of allImmediateTabs) {
    if (!localGrids[t]) continue;
    if (
      isPhase7dRelational &&
      skipPrimaryRelationalJobsSync &&
      directRelationalInputSet.has(t) &&
      !mergedNotesChanged.has(t) &&
      !mergedAllowClearNotes.has(t)
    ) {
      metaTouchTabsImmediate.push(t);
    } else {
      immediateWriteTabs.push(t);
    }
  }

  // Reconcile primary relational tables, blueprints, and any deferred structural ops
  // under the per-tenant Redis bridge lock so a concurrent bridge Lambda cannot see
  // shifted pulse_jobs before __pending_structural_ops reaches pulse_sheet_bridge_baselines.
  const commitImmediateAndStructOps = async () => {
    try {
      if (skipPrimaryRelationalJobsSync) {
        clearUnreconciledVirtualJobTabs_(clientKey, allImmediateTabs);
        if (ctx?.clientId && allImmediateTabs.some((t) => t === "Confirmed" || t === "Pipeline")) {
          const supabase = getSupabaseAdmin();
          if (supabase) {
            const stampPromise = supabase
              .from("clients")
              .select("metadata")
              .eq("id", ctx.clientId)
              .maybeSingle()
              .then(({ data }) => {
                if (!data) return null;
                const prevMeta = data.metadata && typeof data.metadata === "object" ? data.metadata : {};
                const prevState =
                  prevMeta.relational_jobs_state && typeof prevMeta.relational_jobs_state === "object"
                    ? prevMeta.relational_jobs_state
                    : {};
                return supabase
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
              })
              .catch(() => { });
            try {
              waitUntil(stampPromise);
            } catch {
              await stampPromise;
            }
          }
        }
      } else {
        await syncPhase2RelationalJobsIfEnabled_(ctx, allImmediateTabs, localGrids, {
          throwOnError: ctx.jobsReadMode === "relational",
        });
        clearUnreconciledVirtualJobTabs_(clientKey, allImmediateTabs);
      }
      if (!skipPrimaryRelationalInputsSync) {
        await syncPhase3OperatingInputsIfEnabled_(ctx, allImmediateTabs, localGrids, {
          allowClearAllNotes: mergedAllowClearNotes.size > 0,
          throwOnError: ctx.inputsReadMode === "relational",
          preloadedInputsBundle,
          skipNotesFkSync,
          deferClientMetadataUpdate,
        });
      }
    } catch (relSyncErr) {
      invalidateMasterEngineCache(ctx.clientName, "client", allImmediateTabs);
      throw relSyncErr;
    }

    const sbTouch =
      metaTouchTabsImmediate.length > 0 && ctx.clientId && ctx.phase9CalcMode !== "pure_relational"
        ? getSupabaseAdmin()
        : null;
    await Promise.all([
      ...immediateWriteTabs.map((t) => {
        const isFullySelfContained = FULLY_SELF_CONTAINED_CLIENT_TABS.has(t);
        return saveVirtualTabGrid_(
          ctx,
          "client",
          t,
          localGrids[t].values,
          localGrids[t].formulas,
          records[t]?.notes_grid || {},
          {
            valuesOnly: !mergedNotesChanged.has(t),
            allowClearAllNotes: mergedAllowClearNotes.has(t),
            markPersistedImmediate: isFullySelfContained,
            markPersistedToDbImmediate: true,
            markNeedsPhase3InputsSync: Boolean(skipPrimaryRelationalInputsSync && PHASE3_INPUT_TAB_SET_.has(t)),
          }
        );
      }),
      ...metaTouchTabsImmediate.map((t) =>
        saveVirtualTabGrid_(
          ctx,
          "client",
          t,
          localGrids[t].values,
          localGrids[t].formulas,
          records[t]?.notes_grid || {},
          {
            valuesOnly: true,
            memoryOnly: true,
            markPersistedImmediate: FULLY_SELF_CONTAINED_CLIENT_TABS.has(t),
            markPersistedToDbImmediate: true,
            markNeedsPhase3InputsSync: Boolean(skipPrimaryRelationalInputsSync && PHASE3_INPUT_TAB_SET_.has(t)),
          }
        )
      ),
      ...(sbTouch
        ? [
          Promise.resolve(
            sbTouch
              .from("pulse_client_tab_blueprints")
              .update({ updated_at: new Date().toISOString() })
              .eq("client_id", ctx.clientId)
              .in("tab_name", metaTouchTabsImmediate)
          ).catch(() => { }),
        ]
        : []),
      ...(autoDerivedDashboard && localGrids.Dashboard
        ? [
          saveVirtualTabGrid_(
            ctx,
            "client",
            "Dashboard",
            localGrids.Dashboard.values,
            localGrids.Dashboard.formulas,
            records.Dashboard?.notes_grid || {},
            {
              valuesOnly: true,
              ...(isPhase7dRelational ? { memoryOnly: true } : {}),
              markPersistedImmediate: false,
              markPersistedToDbImmediate: true,
            }
          ),
        ]
        : []),
    ]);

    if (hasDeferredBridgeStructOps_(ctx)) {
      await drainAndRecordDeferredBridgeStructOps_(ctx);
    }
  };

  if (hasDeferredBridgeStructOps_(ctx)) {
    const { withClientSheetBridgeLock } = await import("./clientSheetBridgeService.js");
    await withClientSheetBridgeLock(ctx.clientName, commitImmediateAndStructOps);
  } else {
    await commitImmediateAndStructOps();
  }

  const immediateWrittenSet = new Set(immediateWriteTabs);
  const extraTabsToBump = allImmediateTabs.filter((t) => !immediateWrittenSet.has(t));
  if (extraTabsToBump.length > 0) {
    await Promise.all(
      extraTabsToBump.map(async (t) => {
        const rev = preBumpedRevMap?.has(t)
          ? preBumpedRevMap.get(t)
          : await bumpCrossInstanceTabRevision_(ctx.clientName, "client", t);
        stampRecordCrossInstanceRev_(ctx.clientName, "client", t, rev);
      })
    );
  }

  await syncPhase5FinancialsIfEnabled_(ctx, immediateEvalTabs, localGrids);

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
  return { localGrids };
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
  } = {}
) {
  if (!ctx?.clientName) return null;
  const tabs = [...new Set((Array.isArray(targetTabNames) ? targetTabNames : [targetTabNames]).filter(Boolean))];
  if (tabs.length === 0) return null;

  const clientKeyLower = String(ctx.clientName || "").trim().toLowerCase();
  clearUnreconciledVirtualJobTabs_(clientKeyLower, tabs);
  invalidateMasterEngineCache(ctx.clientName, "client", tabs);
  try {
    const { invalidateClientRelationalMasterCache } = await import("./relationalMasterService.js");
    invalidateClientRelationalMasterCache(ctx.clientName);
  } catch { }

  // Phase 9B-1: Pure Relational Calculation Engine direct dispatch (`phase9_calc_mode === 'pure_relational'`)
  if (
    ctx.phase9CalcMode === "pure_relational" &&
    ctx.clientId &&
    !tabs.includes("Report") &&
    !tabs.includes("DataForReport")
  ) {
    await Promise.all(
      tabs.map((t) => bumpCrossInstanceTabRevision_(ctx.clientName, "client", t))
    ).catch(() => []);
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
        await syncRelationalJobCustomFormulasDirect_(supabase, ctx, jobTabsToSync).catch((fErr) => {
          console.warn(`[masterEngineService] Custom job formula sync warning (${ctx.clientName}):`, fErr?.message);
        });
      }
    }
    const { recalculateClientPureRelational } = await import("./calcEngine/pureRelationalCalcEngine.js");
    const p9Res = await recalculateClientPureRelational({
      clientId: ctx.clientId,
      clientName: ctx.clientName,
      persist: true,
    });
    await import("./cacheService.js")
      .then(({ invalidatePmaClientCache }) =>
        invalidatePmaClientCache(ctx.clientSheetId, ctx.masterSheetId)
      )
      .catch(() => { });
    let nativeCompMod = null;
    if (ctx.masterComputeMode === "native") {
      nativeCompMod = await import("./nativeMasterComparisonService.js").catch(() => null);
      if (nativeCompMod?.invalidateClientNativeMasterCompCache) {
        nativeCompMod.invalidateClientNativeMasterCompCache(ctx.clientName);
      }
    }
    if (
      (ctx.masterComputeMode === "native" || ctx.comparisonExecMode === "relational") &&
      Array.isArray(tabs)
    ) {
      const compDomains = mapClientTabsToMasterCompDomains_(tabs);
      if (compDomains === null || (Array.isArray(compDomains) && compDomains.length > 0)) {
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
    }
    if (!ctx._suppressBridgeOutbound && ctx.sheetBridgeMode && ctx.sheetBridgeMode !== "off") {
      const bridgePromise = import("./clientSheetBridgeService.js")
        .then(({ scheduleOutboundSheetBridgeSync }) =>
          scheduleOutboundSheetBridgeSync(ctx.clientName, tabs)
        )
        .catch(() => { });
      try {
        if (typeof waitUntil === "function") waitUntil(bridgePromise);
      } catch { }
    }
    return {
      grids: {},
      inputsBundle: { outgoingItems: p9Res?.inputs?.outgoingItems || [] },
      phase9CalcMode: "pure_relational",
      counts: p9Res?.counts || null,
    };
  }

  const bundleOut = {};
  const needKeyInfoWarm = true;
  const needDashboardWarm = tabs.includes("Outgoings") && !tabs.includes("Dashboard");
  const keyInfoEntry = needKeyInfoWarm ? _gridMemoryCache.get(`${clientKeyLower}::client::KeyInfo`) : null;
  const dashEntry = needDashboardWarm ? _gridMemoryCache.get(`${clientKeyLower}::client::Dashboard`) : null;
  const shouldWarmKeyInfo = needKeyInfoWarm && !(keyInfoEntry && keyInfoEntry.expiresAt > Date.now());
  const shouldWarmDash = needDashboardWarm && !(dashEntry && dashEntry.expiresAt > Date.now());

  let directRevMap = new Map();
  try {
    const { loadNativeClientTabRecordsBatch } = await import("./nativeClientCalcService.js");
    const [directRevs, loadedMap] = await Promise.all([
      Promise.all(
        tabs.map(async (t) => [t, await bumpCrossInstanceTabRevision_(ctx.clientName, "client", t)])
      ),
      loadNativeClientTabRecordsBatch(ctx, tabs, {
        source: "db",
        valuesOnly: false,
        includeNotes: true,
        bundleOut,
      }),
      shouldWarmKeyInfo
        ? getOrLoadVirtualTabGrid_(ctx, "client", "KeyInfo", null, { valuesOnly: true }).catch(() => null)
        : Promise.resolve(null),
      shouldWarmDash
        ? getOrLoadVirtualTabGrid_(ctx, "client", "Dashboard", null, { valuesOnly: true }).catch(() => null)
        : Promise.resolve(null),
    ]);
    directRevMap = new Map(directRevs);
    for (const t of tabs) {
      const rec = loadedMap?.[t];
      if (!rec || !Array.isArray(rec.values_grid) || rec.values_grid.length === 0) continue;
      setGridMemoryCache_(`${clientKeyLower}::client::${t}`, {
        client_id: ctx.clientId,
        client_name: ctx.clientName,
        sheet_role: "client",
        tab_name: t,
        ...rec,
        _valuesOnlyLoaded: false,
        _notesLoaded: true,
        _crossInstanceRev: directRevMap.get(t) ?? null,
      });
    }
  } catch (err) {
    console.warn(`[masterEngineService] Direct projection reload warning (${ctx.clientName}):`, err?.message);
  }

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

  queuePendingClientTabs_(ctx, tabs, {
    isSkippedStep: true,
    isDirectRelationalWrite: true,
    notesChangedTabs,
    allowClearAllNotesTabs,
  });
  const notesChangedLen = notesChangedTabs instanceof Set ? notesChangedTabs.size : Array.isArray(notesChangedTabs) ? notesChangedTabs.length : 0;
  const allowClearLen = allowClearAllNotesTabs instanceof Set ? allowClearAllNotesTabs.size : Array.isArray(allowClearAllNotesTabs) ? allowClearAllNotesTabs.length : 0;
  const canSkipNotesFkSync =
    notesChangedLen === 0 &&
    allowClearLen === 0 &&
    (!Array.isArray(structuralRequests) || structuralRequests.length === 0);
  const passRes = await runSingleImmediateClientTabsPass_(ctx, [], null, {
    deferBackgroundRecompute,
    skipPrimaryRelationalJobsSync: true,
    skipPrimaryRelationalInputsSync,
    preloadedInputsBundle: bundleOut.inputsBundle || null,
    skipNotesFkSync: canSkipNotesFkSync,
    deferClientMetadataUpdate: true,
    preBumpedRevMap: directRevMap,
  });
  return {
    grids: passRes?.localGrids || {},
    inputsBundle: bundleOut.inputsBundle || null,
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
    let crossInstanceRetries = 0;
    const affectedMasterDomains = new Set();
    while (true) {
      const pendingSet = _pendingClientTabsByClient.get(clientKey);
      if (!pendingSet || pendingSet.size === 0) break;
      const allUpdatedTabs = [...pendingSet];
      pendingSet.clear();
      const unreconciledVirtualJobTabs = new Set();
      const unreconciledSet = _unreconciledVirtualJobTabsByClient.get(clientKey);
      if (unreconciledSet) {
        for (const t of allUpdatedTabs) {
          if (unreconciledSet.has(t)) {
            unreconciledVirtualJobTabs.add(t);
            unreconciledSet.delete(t);
          }
        }
        if (unreconciledSet.size === 0) {
          _unreconciledVirtualJobTabsByClient.delete(clientKey);
        }
      }
      const passRes = await executeClientFormulaRecomputePass_(ctx, clientKey, allUpdatedTabs, rawSheetsApi, {
        allowCrossInstanceRetry: crossInstanceRetries < 2,
        unreconciledVirtualJobTabs,
      });
      if (passRes?.queuedCrossInstanceRetry) {
        crossInstanceRetries++;
      }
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
    const passRes = await executeClientFormulaRecomputePass_(suppressedCtx, clientKey, tabs, null, {
      allowClearAllNotesTabs: clearSet,
    });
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
  const passRes = await executeClientFormulaRecomputePass_(suppressedCtx, clientKey, ["KeyInfo"], null);

  if (!skipMasterCompRefresh && (ctx.masterComputeMode === "native" || ctx.masterComputeMode === "shadow")) {
    const {
      invalidateClientNativeMasterCompCache,
      computeAndPersistNativeMasterComparisons,
    } = await import("./nativeMasterComparisonService.js");
    invalidateClientNativeMasterCompCache(ctx.clientName);
    await computeAndPersistNativeMasterComparisons(ctx, { source: "db" }).catch(() => { });
  }

  // Stamp `dashboard` row 1 updated_at so non-mutating days do not re-trigger hourly rollovers
  const sb = getSupabaseAdmin();
  if (sb && ctx.clientId) {
    try {
      await sb
        .from("pulse_financial_statements")
        .update({ updated_at: new Date().toISOString() })
        .eq("client_id", ctx.clientId)
        .eq("statement_type", "dashboard")
        .eq("row_index", 1);
    } catch (_) { }
  }

  return {
    skipped: false,
    clientName: ctx.clientName,
    affectsMasterComparisons: Boolean(passRes?.affectsMasterComparisons),
  };
}

const CLIENT_TAB_DIRECT_DEPS = {
  KeyInfo: [],
  Confirmed: [],
  Pipeline: [],
  Salaries: ["KeyInfo"],
  ConfCalcs: ["Confirmed", "KeyInfo"],
  PipeCalcs: ["Pipeline", "KeyInfo"],
  Calcs: ["ConfCalcs", "PipeCalcs", "KeyInfo"],
  ErrorCheck: ["ConfCalcs", "PipeCalcs"],
  RevenueConf: ["ConfCalcs", "KeyInfo"],
  RevenuePipe: ["PipeCalcs", "KeyInfo"],
  Budget: ["KeyInfo", "Performance"],
  NBtoFind: ["KeyInfo", "Budget", "Dashboard"],
  OutgNotes: ["Outgoings", "KeyInfo"],
  Outgoings: ["KeyInfo", "Salaries", "Performance", "Dashboard", "Confirmed", "Monthly"],
  Performance: ["KeyInfo", "Calcs", "NBtoFind", "Outgoings"],
  Dashboard: ["Performance", "ErrorCheck", "KeyInfo", "Outgoings", "Calcs"],
  Monthly: ["KeyInfo", "Dashboard", "Outgoings", "ConfCalcs", "PipeCalcs", "OutgNotes"],
  VAT: ["KeyInfo", "Outgoings", "Calcs"],
  Cash: ["KeyInfo", "Calcs", "Outgoings", "Performance", "VAT"],
  GPbyPL: ["Performance", "Outgoings", "KeyInfo", "Dashboard", "Calcs"],
  Year0Data: ["Performance", "KeyInfo", "ErrorCheck"],
  InvoicesSent: ["Monthly"],
  CashIncomingConf: ["Monthly"],
  CashIncomingPipe: ["Monthly"],
  ContrPayments: ["Monthly", "KeyInfo"],
  Report: ["KeyInfo", "DataForReport", "Dashboard", "Cash"],
  DataForReport: ["Report", "KeyInfo"],
};

const MASTER_COMP_AFFECTING_CLIENT_TABS = new Set([
  "Confirmed",
  "ConfCalcs",
  "Pipeline",
  "PipeCalcs",
  "Outgoings",
  "OutgNotes",
  "KeyInfo",
]);

function mapClientTabsToMasterCompDomains_(tabs = []) {
  const domainSet = new Set();
  for (const t of tabs) {
    if (t === "KeyInfo") return null;
    if (t === "Confirmed" || t === "ConfCalcs") {
      domainSet.add("inv");
      domainSet.add("dir");
      domainSet.add("crm");
    } else if (t === "Pipeline" || t === "PipeCalcs") {
      domainSet.add("crm");
    } else if (t === "Outgoings" || t === "OutgNotes") {
      domainSet.add("dir");
    }
  }
  return [...domainSet];
}

function triggerPhase9ShadowCheck_(ctx) {
  if (ctx?.phase9CalcMode !== "shadow" || !ctx?.clientId) return;
  import("./calcEngine/pureRelationalCalcEngine.js")
    .then(async ({ recalculateClientPureRelational, comparePureRelationalWithStored }) => {
      const p9Res = await recalculateClientPureRelational({
        clientId: ctx.clientId,
        clientName: ctx.clientName,
        persist: false,
      });
      const cmp = comparePureRelationalWithStored({
        inputs: p9Res.inputs,
        result: p9Res.result,
        tolerance: 0.01,
      });
      if (cmp.diffCount > 0) {
        console.warn(
          `[phase9-shadow] ${ctx.clientName} diffCount=${cmp.diffCount}`,
          JSON.stringify(cmp.diffs.slice(0, 5))
        );
      }
    })
    .catch((e) => console.warn("[phase9-shadow] check warning:", e?.message));
}

async function reconcilePureRelationalGridsBeforeCalc_(
  ctx,
  clientKey,
  candidateTabs = [],
  { allowClearAllNotesTabs = null } = {}
) {
  const uniqueTabs = [...new Set((Array.isArray(candidateTabs) ? candidateTabs : []).filter(Boolean))];
  if (uniqueTabs.length === 0 || !ctx?.clientId) return { reconciledTabs: [] };

  const preloadedGrids = Object.create(null);
  const cachedRecsByTab = Object.create(null);
  const reconciledTabs = [];
  const allowClearSet = new Set(
    allowClearAllNotesTabs instanceof Set
      ? [...allowClearAllNotesTabs]
      : Array.isArray(allowClearAllNotesTabs)
        ? allowClearAllNotesTabs
        : []
  );

  for (const tabName of uniqueTabs) {
    const entry = _gridMemoryCache.get(`${clientKey}::client::${tabName}`);
    const rec = entry && entry.expiresAt > Date.now() ? entry.record : null;
    if (
      rec &&
      rec._unreconciledPureRelationalWrite &&
      Array.isArray(rec.values_grid) &&
      rec.values_grid.length > 0
    ) {
      reconciledTabs.push(tabName);
      cachedRecsByTab[tabName] = rec;
      preloadedGrids[tabName] = {
        values: rec.values_grid,
        formulas: Array.isArray(rec.formulas_grid) ? rec.formulas_grid : [],
        notes: rec.notes_grid || {},
        _notesLoaded: rec._notesLoaded !== false,
      };
      if (rec._allowClearAllNotes) allowClearSet.add(tabName);
    }
  }

  if (reconciledTabs.length === 0) {
    return { reconciledTabs: [] };
  }

  if (reconciledTabs.includes("OutgNotes") && !preloadedGrids.Outgoings) {
    const outgEntry = _gridMemoryCache.get(`${clientKey}::client::Outgoings`);
    const outgRec = outgEntry && outgEntry.expiresAt > Date.now() ? outgEntry.record : null;
    if (outgRec && outgRec._notesLoaded !== false && Array.isArray(outgRec.values_grid)) {
      preloadedGrids.Outgoings = {
        values: outgRec.values_grid,
        formulas: Array.isArray(outgRec.formulas_grid) ? outgRec.formulas_grid : [],
        notes: outgRec.notes_grid || {},
        _notesLoaded: true,
      };
    }
  }

  const jobTabs = reconciledTabs.filter((t) => t === "Confirmed" || t === "Pipeline");
  if (jobTabs.length > 0) {
    const [{ loadTenantKeyInfo }, { synthesizeJobCalcsGrid }] = await Promise.all([
      import("./tenantKeyInfoService.js"),
      import("./calcEngine/jobCalcsGridSynthesizer.js"),
    ]);
    const tki = await loadTenantKeyInfo(ctx.clientId).catch(() => ({}));
    for (const jt of jobTabs) {
      const calcsTab = jt === "Pipeline" ? "PipeCalcs" : "ConfCalcs";
      const calcsGrid = synthesizeJobCalcsGrid({
        tabName: calcsTab,
        sourceValuesGrid: preloadedGrids[jt].values,
        tenantKeyInfo: tki || {},
      });
      preloadedGrids[calcsTab] = { values: calcsGrid, formulas: calcsGrid, notes: {} };
    }
    await syncPhase2RelationalJobsIfEnabled_(ctx, jobTabs, preloadedGrids, { throwOnError: true });
    clearUnreconciledVirtualJobTabs_(clientKey, jobTabs);
  }

  const inputTabs = reconciledTabs.filter((t) => PHASE3_INPUT_TAB_SET_.has(t));
  if (inputTabs.length > 0) {
    await syncPhase3OperatingInputsIfEnabled_(ctx, inputTabs, preloadedGrids, {
      allowClearAllNotes: inputTabs.some((t) => allowClearSet.has(t)),
      throwOnError: true,
    });
  }

  if (reconciledTabs.includes("Performance") && preloadedGrids.Performance?.values?.length) {
    const supabase = getSupabaseAdmin();
    if (!supabase) throw new Error("Supabase admin client unavailable for Performance bridge sync.");
    const PERF_EDITABLE_ROWS = [2, 8, 9, 16, 17, 24, 25, 32, 42, 55, 72];
    const { data: existingPerfRows, error: perfFetchErr } = await supabase
      .from("pulse_financial_statements")
      .select("id, row_index, section, line_label, raw_row")
      .eq("client_id", ctx.clientId)
      .eq("statement_type", "performance")
      .in("row_index", PERF_EDITABLE_ROWS);
    if (perfFetchErr) {
      throw new Error(`Failed loading Performance rows (${ctx.clientName}): ${perfFetchErr.message}`);
    }
    const existingByRow = new Map((existingPerfRows || []).map((r) => [Number(r.row_index), r]));
    const sliceFixed = (arr, start, len) => {
      const out = [];
      for (let i = 0; i < len; i++) {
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
    const DEFAULT_PERF_ROW_META = {
      2: { section: "header", line_label: "Forecast / Actual" },
      55: { section: "tax", line_label: "Corporation tax rate (cashflow)" },
      72: { section: "tax", line_label: "Corporation tax rate (actual)" },
    };
    const nowIso = new Date().toISOString();
    const perfUpserts = [];
    for (const rowNum of PERF_EDITABLE_ROWS) {
      const r0 = rowNum - 1;
      const gridRow = preloadedGrids.Performance.values[r0];
      const existingStmt = existingByRow.get(rowNum);
      if (!Array.isArray(gridRow) && !existingStmt) continue;
      const updatedRow = Array.isArray(gridRow) ? [...gridRow] : [...(existingStmt?.raw_row || [])];
      const defaultMeta = DEFAULT_PERF_ROW_META[rowNum] || { section: "", line_label: "" };
      perfUpserts.push({
        client_id: ctx.clientId,
        client_name: ctx.clientName,
        statement_type: "performance",
        row_index: rowNum,
        section: existingStmt?.section || defaultMeta.section,
        line_label: existingStmt?.line_label || String(updatedRow[0] || defaultMeta.line_label).trim(),
        fy1_months: sliceFixed(updatedRow, 6, 12),
        fy1_total: parseTotalOrNull(updatedRow, 19, 18),
        fy2_months: sliceFixed(updatedRow, 21, 12),
        fy2_total: parseTotalOrNull(updatedRow, 34, 33),
        fy3_months: sliceFixed(updatedRow, 36, 12),
        fy3_total: parseTotalOrNull(updatedRow, 49, 48),
        raw_row: updatedRow,
        updated_at: nowIso,
      });
    }
    if (perfUpserts.length > 0) {
      const { error: perfUpdErr } = await supabase
        .from("pulse_financial_statements")
        .upsert(perfUpserts, { onConflict: "client_id,statement_type,row_index" });
      if (perfUpdErr) {
        throw new Error(`Failed saving Performance rows (${ctx.clientName}): ${perfUpdErr.message}`);
      }
      const { invalidateClientRelationalFinancialsCache } = await import("./relationalFinancialsService.js");
      invalidateClientRelationalFinancialsCache(ctx.clientName);
    }
  }

  if (reconciledTabs.includes("KeyInfo") && preloadedGrids.KeyInfo?.values?.length) {
    await syncPhase5FinancialsIfEnabled_(ctx, ["KeyInfo"], {
      KeyInfo: {
        values_grid: preloadedGrids.KeyInfo.values,
        formulas_grid: preloadedGrids.KeyInfo.formulas,
        notes_grid: preloadedGrids.KeyInfo.notes,
      },
    });
    await syncStructuredKeyInfoFromGrid_(ctx, null, {
      clientKeyInfoGrid: preloadedGrids.KeyInfo.values,
      preserveMasterOnlyFields: true,
    });
  }

  for (const tabName of reconciledTabs) {
    const rec = cachedRecsByTab[tabName];
    if (rec) {
      rec._unreconciledPureRelationalWrite = false;
      rec._allowClearAllNotes = false;
    }
  }
  invalidateMasterEngineCache(ctx.clientName, "client", reconciledTabs);
  const { invalidateClientNativeCalcCache } = await import("./nativeClientCalcService.js");
  invalidateClientNativeCalcCache(ctx.clientName);

  return { reconciledTabs };
}

async function executeClientFormulaRecomputePass_(ctx, clientKey, allUpdatedTabs, rawSheetsApi, options = {}) {
  const nonFormulaTabs = new Set(["Sessions", "AppLog", "Welcome"]);
  const hasCalcRelevantChange = allUpdatedTabs.some((t) => !nonFormulaTabs.has(t));
  if (!hasCalcRelevantChange) {
    return { affectsMasterComparisons: false, masterCompDomains: [] };
  }

  const changedSet = new Set(allUpdatedTabs);

  // Phase 9B-1: Pure Relational Calculation Engine direct execution (`phase9_calc_mode === 'pure_relational'`)
  if (
    ctx.phase9CalcMode === "pure_relational" &&
    ctx.clientId &&
    !changedSet.has("Report") &&
    !changedSet.has("DataForReport")
  ) {
    await reconcilePureRelationalGridsBeforeCalc_(ctx, clientKey, allUpdatedTabs, {
      allowClearAllNotesTabs: options?.allowClearAllNotesTabs,
    });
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
    });
    invalidateMasterEngineCache(ctx.clientName, "client");
    const { invalidateClientNativeCalcCache } = await import("./nativeClientCalcService.js");
    invalidateClientNativeCalcCache(ctx.clientName);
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

  // Phase 7D: Incremental Financial Core evaluation (skips 9 sheet-only tabs; 0 JSONB blueprint re-writes)
  if (
    ctx.clientComputeMode === "native" &&
    ctx.calcExecMode === "relational" &&
    !changedSet.has("Report") &&
    !changedSet.has("DataForReport")
  ) {
    try {
      const {
        CORE_FINANCIAL_CALC_TABS,
        evaluateIncrementalFinancialCore,
        PURE_FORMULA_DERIVED_TABS,
        PHASE5_OUTPUT_TABS,
      } = await import("./relationalCalcService.js");
      const supabase7d = getSupabaseAdmin();
      const trackedCrossRevTabs7d = [
        "Confirmed",
        "Pipeline",
        "Salaries",
        "Outgoings",
        "OutgNotes",
        "Budget",
        "NBtoFind",
        "Cash",
        "KeyInfo",
      ];
      const startRevByTab7d = {};
      for (const t of CORE_CLIENT_TABS) {
        startRevByTab7d[t] = getTabWriteRevision_(ctx.clientName, "client", t);
      }
      const startCrossRevByTab7d = await getCrossInstanceTabRevisionsBatch_(
        ctx.clientName,
        "client",
        trackedCrossRevTabs7d
      );

      const cachedPreloaded = Object.create(null);
      const alreadyEvaluated7d = new Set();
      const wasPersistedToDbImmediate7d = new Set();
      const needsPhase3InputsSync7d = new Set();
      const loadCheckTabs = [...new Set([...CORE_FINANCIAL_CALC_TABS, "Monthly"])];
      for (const t of loadCheckTabs) {
        const entry = _gridMemoryCache.get(`${clientKey}::client::${t}`);
        if (entry && entry.expiresAt > Date.now() && !entry.record?._valuesOnlyLoaded) {
          const liveCrossRev = startCrossRevByTab7d.get(t);
          if (
            liveCrossRev !== undefined &&
            liveCrossRev !== null &&
            entry.record?._crossInstanceRev !== undefined &&
            String(entry.record._crossInstanceRev) !== String(liveCrossRev)
          ) {
            _gridMemoryCache.delete(`${clientKey}::client::${t}`);
            continue;
          }
          cachedPreloaded[t] = entry.record;
          if (entry.record._persistedImmediate) {
            entry.record._persistedImmediate = false;
            alreadyEvaluated7d.add(t);
          }
          if (entry.record._persistedToDbImmediate) {
            entry.record._persistedToDbImmediate = false;
            wasPersistedToDbImmediate7d.add(t);
          }
          if (entry.record._needsPhase3InputsSync) {
            entry.record._needsPhase3InputsSync = false;
            needsPhase3InputsSync7d.add(t);
          }
        }
      }

      const incRes = await evaluateIncrementalFinancialCore(ctx, allUpdatedTabs, {
        preloadedRecordsByTab: cachedPreloaded,
        alreadyEvaluatedTabs: alreadyEvaluated7d,
        source: "db",
      });

      const endCrossRevByTab7d = await getCrossInstanceTabRevisionsBatch_(
        ctx.clientName,
        "client",
        trackedCrossRevTabs7d
      );
      const crossInstanceConcurrentTabs7d = new Set();
      for (const t of trackedCrossRevTabs7d) {
        const startCross = startCrossRevByTab7d.get(t);
        const endCross = endCrossRevByTab7d.get(t);
        if (
          startCross !== null &&
          startCross !== undefined &&
          endCross !== null &&
          endCross !== undefined &&
          String(endCross) !== String(startCross) &&
          getTabWriteRevision_(ctx.clientName, "client", t) === startRevByTab7d[t]
        ) {
          crossInstanceConcurrentTabs7d.add(t);
          if (t === "Confirmed") crossInstanceConcurrentTabs7d.add("ConfCalcs");
          if (t === "Pipeline") crossInstanceConcurrentTabs7d.add("PipeCalcs");
        }
      }

      const phase5Set = new Set(PHASE5_OUTPUT_TABS);
      const concurrentTabs7d = [];
      const dirtyTabs7d = [];
      for (const t of Object.keys(incRes.grids || {})) {
        if (nonFormulaTabs.has(t) || incRes.unaffectedTabs.has(t) || alreadyEvaluated7d.has(t)) continue;
        if (!incRes.grids[t]?.values?.length) continue;
        if (getTabWriteRevision_(ctx.clientName, "client", t) !== startRevByTab7d[t]) {
          concurrentTabs7d.push(t);
          continue;
        }
        if (crossInstanceConcurrentTabs7d.has(t)) {
          continue;
        }
        if (incRes.evaluatedTabs.includes(t) || incRes.changedPhase5Tabs.includes(t) || (changedSet.has(t) && !wasPersistedToDbImmediate7d.has(t))) {
          dirtyTabs7d.push(t);
        }
      }
      if (concurrentTabs7d.length > 0) {
        queuePendingClientTabs_(ctx, concurrentTabs7d);
      }
      const localConcurrentSet7d = new Set(concurrentTabs7d);
      const anyConcurrent7d = (t) => localConcurrentSet7d.has(t) || crossInstanceConcurrentTabs7d.has(t);

      // Refresh in-memory cache with fresh Phase 5 / Financial Core grids
      for (const t of dirtyTabs7d) {
        if (t === "Monthly" && incRes.usedMonthlyContractorSlice) continue;
        const g = incRes.grids[t];
        if (!g) continue;
        const prevRec = cachedPreloaded[t] || {};
        setGridMemoryCache_(`${clientKey}::client::${t}`, {
          ...prevRec,
          client_id: ctx.clientId,
          client_name: ctx.clientName,
          sheet_role: "client",
          tab_name: t,
          row_count: g.values.length,
          col_count: Math.max(Number(prevRec.col_count) || 0, g.values.reduce((m, r) => Math.max(m, Array.isArray(r) ? r.length : 0), 0)),
          values_grid: g.values,
          formulas_grid: g.formulas,
          notes_grid: prevRec.notes_grid || g.notes || {},
          updated_at: new Date().toISOString(),
          _valuesOnlyLoaded: false,
          _notesLoaded: true,
          _crossInstanceRev: endCrossRevByTab7d.get(t) ?? prevRec._crossInstanceRev ?? null,
        });
      }

      const phaseSyncTabs7d = [...new Set([...allUpdatedTabs, ...dirtyTabs7d])];
      const valueChanged7dSet = new Set(incRes.valueChangedTabs || []);
      const unreconciledVirtualJobTabs7d =
        options?.unreconciledVirtualJobTabs instanceof Set ? options.unreconciledVirtualJobTabs : new Set();
      const { fullPhase2Tabs: candidateFullPhase2Tabs7d, calcsOnlyPhase2Tabs: calcsOnlyPhase2Tabs7d } =
        resolvePhase2SyncTabsForRecomputePass_({
          phaseSyncTabs: phaseSyncTabs7d,
          changedSet,
          wasPersistedToDbImmediate: wasPersistedToDbImmediate7d,
          unreconciledVirtualJobTabs: unreconciledVirtualJobTabs7d,
          isConcurrentFn: anyConcurrent7d,
        });
      let fullPhase2Tabs7d = candidateFullPhase2Tabs7d;
      if (fullPhase2Tabs7d.length > 0) {
        const preSyncCrossRevByTab = await getCrossInstanceTabRevisionsBatch_(
          ctx.clientName,
          "client",
          fullPhase2Tabs7d
        );
        fullPhase2Tabs7d = fullPhase2Tabs7d.filter((t) => {
          if (getTabWriteRevision_(ctx.clientName, "client", t) !== startRevByTab7d[t]) {
            return false;
          }
          const startCross = startCrossRevByTab7d.get(t);
          const curCross = preSyncCrossRevByTab.get(t);
          if (
            startCross !== null &&
            startCross !== undefined &&
            curCross !== null &&
            curCross !== undefined &&
            String(curCross) !== String(startCross)
          ) {
            return false;
          }
          return true;
        });
      }
      if (fullPhase2Tabs7d.length > 0) {
        if (hasDeferredBridgeStructOps_(ctx)) {
          const { withClientSheetBridgeLock } = await import("./clientSheetBridgeService.js");
          await withClientSheetBridgeLock(ctx.clientName, async () => {
            await syncPhase2RelationalJobsIfEnabled_(ctx, fullPhase2Tabs7d, incRes.grids);
            await drainAndRecordDeferredBridgeStructOps_(ctx);
          });
        } else {
          await syncPhase2RelationalJobsIfEnabled_(ctx, fullPhase2Tabs7d, incRes.grids);
        }
      }
      if (calcsOnlyPhase2Tabs7d.length > 0) {
        await syncPhase2RelationalJobCalcsOnlyIfEnabled_(ctx, calcsOnlyPhase2Tabs7d, incRes.grids);
      }
      await syncPhase3OperatingInputsIfEnabled_(
        ctx,
        phaseSyncTabs7d.filter(
          (t) =>
            !anyConcurrent7d(t) &&
            (!wasPersistedToDbImmediate7d.has(t) ||
              valueChanged7dSet.has(t) ||
              needsPhase3InputsSync7d.has(t))
        ),
        incRes.grids,
        { allowClearAllNotes: Boolean(ctx._suppressBridgeOutbound) }
      );

      let queuedCrossInstanceRetry = false;
      if (incRes.changedPhase5Tabs.length > 0 && crossInstanceConcurrentTabs7d.size === 0) {
        const preloadedPhase5 = {};
        for (const p5 of PHASE5_OUTPUT_TABS) {
          const g5 = incRes.grids[p5];
          if (g5?.values?.length) {
            preloadedPhase5[p5] = {
              values_grid: g5.values,
              formulas_grid: g5.formulas,
              notes_grid: g5.notes || {},
              updated_at: new Date().toISOString(),
            };
          }
        }
        await syncPhase5FinancialsIfEnabled_(ctx, incRes.changedPhase5Tabs, preloadedPhase5);
      } else if (
        incRes.changedPhase5Tabs.length > 0 &&
        crossInstanceConcurrentTabs7d.size > 0 &&
        options?.allowCrossInstanceRetry
      ) {
        queuePendingClientTabs_(ctx, [...crossInstanceConcurrentTabs7d]);
        queuedCrossInstanceRetry = true;
      }

      // Metadata-only updated_at touch on master comparison input tabs (0 JSONB bytes written)
      const touchInputTabs = phaseSyncTabs7d.filter(
        (t) =>
          !anyConcurrent7d(t) &&
          (t === "Confirmed" || t === "Pipeline" || t === "Outgoings" || t === "OutgNotes")
      );
      if (supabase7d && ctx.clientId && ctx.phase9CalcMode !== "pure_relational" && touchInputTabs.length > 0 && crossInstanceConcurrentTabs7d.size === 0) {
        try {
          await supabase7d
            .from("pulse_client_tab_blueprints")
            .update({ updated_at: new Date().toISOString() })
            .eq("client_id", ctx.clientId)
            .in("tab_name", touchInputTabs);
        } catch { }
      }

      // Persist any non-Phase5, non-pure-derived, non-already-persisted dirty tab (e.g. non-relational notes)
      const fallbackBpPersistTabs = dirtyTabs7d.filter(
        (t) =>
          !phase5Set.has(t) &&
          !PURE_FORMULA_DERIVED_TABS.has(t) &&
          !wasPersistedToDbImmediate7d.has(t) &&
          !alreadyEvaluated7d.has(t) &&
          !touchInputTabs.includes(t)
      );
      if (fallbackBpPersistTabs.length > 0) {
        await Promise.all(
          fallbackBpPersistTabs.map((t) =>
            saveVirtualTabGrid_(
              ctx,
              "client",
              t,
              incRes.grids[t].values,
              incRes.grids[t].formulas,
              cachedPreloaded[t]?.notes_grid || {},
              { valuesOnly: !changedSet.has(t) }
            )
          )
        );
      }

      if (ctx.phase9CalcMode === "shadow") {
        triggerPhase9ShadowCheck_(ctx);
      }
      if (ctx.masterComputeMode === "native") {
        import("./nativeMasterComparisonService.js")
          .then(({ invalidateClientNativeMasterCompCache }) => invalidateClientNativeMasterCompCache(ctx.clientName))
          .catch(() => { });
      }

      if (dirtyTabs7d.length > 0) {
        await import("./cacheService.js")
          .then(({ invalidatePmaClientCache }) =>
            invalidatePmaClientCache(ctx.clientSheetId, ctx.masterSheetId)
          )
          .catch(() => { });
        if (ctx.clientSheetId && incRes.grids.Dashboard?.values?.length) {
          import("./portalDataService.js")
            .then(({ warmPortalHomeFromVirtualGrids }) =>
              warmPortalHomeFromVirtualGrids({
                clientSheetId: ctx.clientSheetId,
                clientName: ctx.clientName,
                keyInfoValues: incRes.grids.KeyInfo?.values || [],
                dashboardValues: incRes.grids.Dashboard?.values || [],
                year0Values: incRes.grids.Year0Data?.values || [],
              })
            )
            .catch(() => { });
        }
      }

      const refreshedExpiry7d = Date.now() + GRID_CACHE_TTL_MS;
      for (const tabName of CORE_CLIENT_TABS) {
        const entry = _gridMemoryCache.get(`${clientKey}::client::${tabName}`);
        if (entry) entry.expiresAt = refreshedExpiry7d;
      }

      if (
        !ctx._suppressBridgeOutbound &&
        ctx.clientMode === "supabase" &&
        ctx.sheetBridgeMode &&
        ctx.sheetBridgeMode !== "off"
      ) {
        const bridgeTabs7d = [...new Set([...allUpdatedTabs, ...dirtyTabs7d])];
        await drainAndRecordDeferredBridgeStructOps_(ctx);
        if (bridgeTabs7d.length > 0) {
          import("./clientSheetBridgeService.js")
            .then(({ scheduleOutboundSheetBridgeSync }) =>
              scheduleOutboundSheetBridgeSync(ctx.clientName, bridgeTabs7d)
            )
            .catch(() => { });
        }
      }

      const masterCompTabs7d = phaseSyncTabs7d.filter((t) => MASTER_COMP_AFFECTING_CLIENT_TABS.has(t));
      return {
        affectsMasterComparisons: masterCompTabs7d.length > 0,
        masterCompDomains: masterCompTabs7d.length > 0 ? mapClientTabsToMasterCompDomains_(masterCompTabs7d) : [],
        queuedCrossInstanceRetry,
      };
    } catch (err7d) {
      console.warn(`[masterEngineService] Phase 7D incremental calc fallback (${ctx.clientName}):`, err7d?.message);
    }
  }

  const unaffectedTabs = new Set();
  if (!changedSet.has("KeyInfo")) {
    unaffectedTabs.add("KeyInfo");
    if (!changedSet.has("Salaries")) {
      unaffectedTabs.add("Salaries");
    }
    if (!changedSet.has("Budget")) {
      unaffectedTabs.add("Budget");
    }
    if (!changedSet.has("DataForReport") && !changedSet.has("Report")) {
      unaffectedTabs.add("DataForReport");
    }
    if (!changedSet.has("Confirmed") && !changedSet.has("ConfCalcs") && !changedSet.has("RevenueConf")) {
      unaffectedTabs.add("Confirmed");
      unaffectedTabs.add("ConfCalcs");
      unaffectedTabs.add("RevenueConf");
      if (!changedSet.has("CashIncomingConf")) unaffectedTabs.add("CashIncomingConf");
      if (!changedSet.has("InvoicesSent")) unaffectedTabs.add("InvoicesSent");
    }
    if (!changedSet.has("Pipeline") && !changedSet.has("PipeCalcs") && !changedSet.has("RevenuePipe")) {
      unaffectedTabs.add("Pipeline");
      unaffectedTabs.add("PipeCalcs");
      unaffectedTabs.add("RevenuePipe");
      if (!changedSet.has("CashIncomingPipe")) unaffectedTabs.add("CashIncomingPipe");
    }
    if (
      unaffectedTabs.has("ConfCalcs") &&
      unaffectedTabs.has("PipeCalcs") &&
      !changedSet.has("Calcs") &&
      !changedSet.has("ErrorCheck")
    ) {
      unaffectedTabs.add("Calcs");
      unaffectedTabs.add("ErrorCheck");
      if (
        unaffectedTabs.has("Budget") &&
        !changedSet.has("NBtoFind") &&
        !changedSet.has("Dashboard")
      ) {
        unaffectedTabs.add("NBtoFind");
      }
      if (
        unaffectedTabs.has("Salaries") &&
        unaffectedTabs.has("NBtoFind") &&
        !changedSet.has("Outgoings") &&
        !changedSet.has("OutgNotes") &&
        !changedSet.has("Monthly") &&
        !changedSet.has("Performance") &&
        !changedSet.has("Dashboard")
      ) {
        unaffectedTabs.add("Outgoings");
        unaffectedTabs.add("OutgNotes");
        unaffectedTabs.add("Monthly");
        unaffectedTabs.add("Performance");
        unaffectedTabs.add("Dashboard");
        if (!changedSet.has("ContrPayments")) unaffectedTabs.add("ContrPayments");
        if (!changedSet.has("Year0Data")) unaffectedTabs.add("Year0Data");
        if (!changedSet.has("VAT")) unaffectedTabs.add("VAT");
        if (!changedSet.has("GPbyPL")) unaffectedTabs.add("GPbyPL");
      }
    }
  }

  function isMonthlyColUnaffected_(c) {
    if (!unaffectedTabs.has("KeyInfo")) return false;
    if (c >= 175 && c <= 185 && unaffectedTabs.has("OutgNotes")) return true;
    if ((c === 10 || (c >= 41 && c <= 57) || (c >= 83 && c <= 105)) && unaffectedTabs.has("PipeCalcs")) return true;
    if (
      (c === 2 ||
        (c >= 17 && c <= 39) ||
        (c >= 59 && c <= 81) ||
        (c >= 107 && c <= 130) ||
        (c >= 142 && c <= 167)) &&
      unaffectedTabs.has("ConfCalcs")
    ) {
      return true;
    }
    return false;
  }

  // Record per-tab write revisions at pass start to prevent overwriting concurrent user edits
  const startRevByTab = {};
  for (const t of CORE_CLIENT_TABS) {
    startRevByTab[t] = getTabWriteRevision_(ctx.clientName, "client", t);
  }

  const supabase = getSupabaseAdmin();
  const recordsByTab = {};
  const prevSnapshots = {};
  const grids = Object.create(null);
  const preservedFormulaValues = new Map();
  const alreadyEvaluatedTabs = new Set();
  const wasPersistedToDbImmediate = new Set();

  // Compute exact set of unaffected tabs actually read by any affected tab
  const neededUnaffectedDeps = new Set();
  for (const tabName of CORE_CLIENT_TABS) {
    if (nonFormulaTabs.has(tabName) || unaffectedTabs.has(tabName)) continue;
    const deps = CLIENT_TAB_DIRECT_DEPS[tabName] || [];
    for (const d of deps) {
      if (tabName === "Monthly") {
        if (d === "ConfCalcs" && unaffectedTabs.has("ConfCalcs") && isMonthlyColUnaffected_(2)) continue;
        if (d === "PipeCalcs" && unaffectedTabs.has("PipeCalcs") && isMonthlyColUnaffected_(10)) continue;
        if (d === "OutgNotes" && unaffectedTabs.has("OutgNotes") && isMonthlyColUnaffected_(175)) continue;
      }
      neededUnaffectedDeps.add(d);
    }
  }

  // 1. Check in-memory cache first; batch-load only affected tabs + needed direct dependencies
  const missingAffectedTabs = [];
  const missingUnaffectedTabs = [];
  const missingUnaffectedWithNotesTabs = [];
  for (const tabName of CORE_CLIENT_TABS) {
    if (nonFormulaTabs.has(tabName)) continue;
    const cacheKey = `${clientKey}::client::${tabName}`;
    const cached = _gridMemoryCache.get(cacheKey);
    const isUnneededUnaffected = unaffectedTabs.has(tabName) && !neededUnaffectedDeps.has(tabName);
    const isUnaffected = unaffectedTabs.has(tabName);
    const requiresNotes = isUnaffected && tabName === "Outgoings" && !unaffectedTabs.has("OutgNotes");
    if (
      cached &&
      cached.expiresAt > Date.now() &&
      doesCachedClientRecordSatisfy_(cached.record, { valuesOnly: isUnaffected, includeNotes: requiresNotes })
    ) {
      recordsByTab[tabName] = cached.record;
      if (cached.record._persistedImmediate) {
        cached.record._persistedImmediate = false;
        alreadyEvaluatedTabs.add(tabName);
      }
      if (cached.record._persistedToDbImmediate) {
        cached.record._persistedToDbImmediate = false;
        wasPersistedToDbImmediate.add(tabName);
      }
      if (cached.record._needsPhase3InputsSync) {
        cached.record._needsPhase3InputsSync = false;
      }
    } else if (isUnneededUnaffected) {
      recordsByTab[tabName] = { values_grid: [], formulas_grid: [], notes_grid: {}, _skippedFetch: true };
    } else if (requiresNotes) {
      missingUnaffectedWithNotesTabs.push(tabName);
    } else if (isUnaffected) {
      missingUnaffectedTabs.push(tabName);
    } else {
      missingAffectedTabs.push(tabName);
    }
  }

  if (
    (missingAffectedTabs.length > 0 || missingUnaffectedTabs.length > 0 || missingUnaffectedWithNotesTabs.length > 0) &&
    supabase
  ) {
    if (ctx.clientComputeMode === "native") {
      try {
        const { loadNativeClientTabRecordsBatch } = await import("./nativeClientCalcService.js");
        const allMissingTabs = [
          ...missingAffectedTabs,
          ...missingUnaffectedWithNotesTabs,
          ...missingUnaffectedTabs,
        ];
        const missingCrossRevs = await getCrossInstanceTabRevisionsBatch_(ctx.clientName, "client", allMissingTabs);
        const loadedMap = await loadNativeClientTabRecordsBatch(ctx, allMissingTabs, {
          source: "db",
          valuesOnly: false,
          includeNotes: true,
        });
        for (const t of allMissingTabs) {
          const rec = loadedMap[t];
          if (!rec) continue;
          const isAff = missingAffectedTabs.includes(t);
          const reqNotes = missingUnaffectedWithNotesTabs.includes(t);
          rec._valuesOnlyLoaded = !isAff;
          rec._notesLoaded = isAff || reqNotes;
          rec._crossInstanceRev = missingCrossRevs.get(t) ?? null;
          recordsByTab[t] = rec;
          const existing = _gridMemoryCache.get(`${clientKey}::client::${t}`);
          if (shouldStoreClientRecordInCache_(existing, { valuesOnly: !isAff, includeNotes: rec._notesLoaded })) {
            setGridMemoryCache_(`${clientKey}::client::${t}`, rec);
          }
        }
      } catch (natLoadErr) {
        console.warn(`[masterEngineService] Native client batch load fallback (${ctx.clientName}):`, natLoadErr?.message);
      }
    }

    const stillMissingAffected = missingAffectedTabs.filter((t) => !recordsByTab[t]);
    const stillMissingUnaffNotes = missingUnaffectedWithNotesTabs.filter((t) => !recordsByTab[t]);
    const stillMissingUnaff = missingUnaffectedTabs.filter((t) => !recordsByTab[t]);

    const dbRole = _useClientRoleFallback ? "master" : "client";
    const queries = [];
    if (!ctx.gridStorageRetired && stillMissingAffected.length > 0) {
      const targetNames = _useClientRoleFallback
        ? stillMissingAffected.map((t) => `Client::${t}`)
        : stillMissingAffected;
      const CHUNK_SIZE = 5;
      for (let i = 0; i < targetNames.length; i += CHUNK_SIZE) {
        const chunk = targetNames.slice(i, i + CHUNK_SIZE);
        queries.push(
          supabase
            .from("master_sheet_grids")
            .select("id, client_id, client_name, sheet_role, tab_name, values_grid, formulas_grid, notes_grid, row_count, col_count")
            .eq("client_name", ctx.clientName)
            .eq("sheet_role", dbRole)
            .in("tab_name", chunk)
            .then(({ data }) => ({ rows: data || [], valuesOnly: false, includeNotes: true }))
        );
      }
    }
    if (!ctx.gridStorageRetired && stillMissingUnaffNotes.length > 0) {
      const targetNames = _useClientRoleFallback
        ? stillMissingUnaffNotes.map((t) => `Client::${t}`)
        : stillMissingUnaffNotes;
      queries.push(
        supabase
          .from("master_sheet_grids")
          .select("id, client_id, client_name, sheet_role, tab_name, values_grid, notes_grid, row_count, col_count")
          .eq("client_name", ctx.clientName)
          .eq("sheet_role", dbRole)
          .in("tab_name", targetNames)
          .then(({ data }) => ({ rows: data || [], valuesOnly: true, includeNotes: true }))
      );
    }
    if (!ctx.gridStorageRetired && stillMissingUnaff.length > 0) {
      const targetNames = _useClientRoleFallback
        ? stillMissingUnaff.map((t) => `Client::${t}`)
        : stillMissingUnaff;
      queries.push(
        supabase
          .from("master_sheet_grids")
          .select("id, client_id, client_name, sheet_role, tab_name, values_grid, row_count, col_count")
          .eq("client_name", ctx.clientName)
          .eq("sheet_role", dbRole)
          .in("tab_name", targetNames)
          .then(({ data }) => ({ rows: data || [], valuesOnly: true, includeNotes: false }))
      );
    }
    const queryResults = await Promise.all(queries);
    for (const { rows, valuesOnly, includeNotes } of queryResults) {
      for (const r of rows) {
        const cleanTab = r.tab_name.startsWith("Client::") ? r.tab_name.slice(8) : r.tab_name;
        if (!recordsByTab[cleanTab]) {
          expandClientTabFromStorage_(r, cleanTab, { valuesOnly });
          r._valuesOnlyLoaded = valuesOnly;
          r._notesLoaded = !valuesOnly || includeNotes;
          recordsByTab[cleanTab] = r;
          const existing = _gridMemoryCache.get(`${clientKey}::client::${cleanTab}`);
          if (shouldStoreClientRecordInCache_(existing, { valuesOnly, includeNotes })) {
            setGridMemoryCache_(`${clientKey}::client::${cleanTab}`, r);
          }
        }
      }
    }
  }

  for (const tabName of CORE_CLIENT_TABS) {
    if (nonFormulaTabs.has(tabName)) continue;
    let rec = recordsByTab[tabName];
    if (rec && rec._skippedFetch) {
      continue;
    }
    if (!rec) {
      const isUnaff = unaffectedTabs.has(tabName);
      rec = await getOrLoadVirtualTabGrid_(ctx, "client", tabName, rawSheetsApi, {
        valuesOnly: isUnaff,
        includeNotes: isUnaff && tabName === "Outgoings" && !unaffectedTabs.has("OutgNotes"),
      });
      recordsByTab[tabName] = rec;
    }
    const origVals = Array.isArray(rec.values_grid) ? rec.values_grid : [];
    const isUnaffected = unaffectedTabs.has(tabName) || alreadyEvaluatedTabs.has(tabName);

    if (isUnaffected) {
      grids[tabName] = {
        values: origVals,
        formulas: rec.formulas_grid || [],
        notes: rec.notes_grid || {},
        _valuesOnlyLoaded: Boolean(rec._valuesOnlyLoaded),
        _notesLoaded: rec._notesLoaded !== false,
      };
      continue;
    }

    prevSnapshots[tabName] = snapshotClientValuesForDiff_(tabName, origVals);

    const vGrid = origVals.map((r) => (Array.isArray(r) ? [...r] : []));
    const fGrid =
      Array.isArray(rec.formulas_grid) && rec.formulas_grid.length > 0
        ? rec.formulas_grid
        : vGrid.map((r) => [...r]);

    // Wipe formula cell values (except blocked spill #REF! and DataForReport external IMPORTRANGE cols/rows)
    // so recalculateClientGrids computes fresh values across all dependent tabs
    const maxWipeR =
      (tabName === "Confirmed" || tabName === "ConfCalcs" || tabName === "Pipeline" || tabName === "PipeCalcs") &&
        fGrid.length > 350
        ? Math.min(fGrid.length, findLastActiveClientJobRow_(vGrid, tabName.startsWith("Conf") ? 295 : 105) + 4)
        : fGrid.length;
    for (let r = 0; r < maxWipeR; r++) {
      const rowF = fGrid[r] || [];
      for (let c = 0; c < rowF.length; c++) {
        const f = rowF[c];
        if (typeof f === "string" && f.startsWith("=")) {
          if (tabName === "Monthly" && isMonthlyColUnaffected_(c)) {
            continue;
          }
          const curV = vGrid[r]?.[c];
          if (typeof curV === "string" && curV.startsWith("#REF! (Array result was not expanded")) {
            continue;
          }
          if (tabName === "DataForReport" && (c === 6 || r === 2)) {
            continue;
          }
          const refsNonCore = formulaRefsMissingSheetInMap_(f, tabName, getCoreClientFormulaTabsSet_());
          const hasImportRange = /IMPORTRANGE\s*\(/i.test(f);
          if (
            (refsNonCore || hasImportRange) &&
            curV !== "" &&
            curV !== null &&
            curV !== undefined &&
            !(typeof curV === "string" && curV.startsWith("#VALUE! (Cannot coerce 'Symbol("))
          ) {
            preservedFormulaValues.set(`${tabName}!${r},${c}`, curV);
          }
          if (refsNonCore) {
            continue;
          }
          if (tabName === "Calcs" && curV !== "" && curV !== undefined && curV !== null) {
            const refsPipe = f.includes("PipeCalcs");
            const refsConf = f.includes("ConfCalcs");
            if (refsPipe && !refsConf && unaffectedTabs.has("PipeCalcs")) continue;
            if (refsConf && !refsPipe && unaffectedTabs.has("ConfCalcs")) continue;
          }
          if (vGrid[r]) vGrid[r][c] = "";
        }
      }
    }

    grids[tabName] = {
      values: vGrid,
      formulas: fGrid,
      notes: rec.notes_grid || {},
    };
  }

  const reconGrids =
    grids.Cash?.formulas && !unaffectedTabs.has("Cash")
      ? await loadReferencedReconGridsForClientFormulas_(ctx, [grids.Cash.formulas], rawSheetsApi)
      : null;

  recalculateClientGrids(grids, {
    changedTabs: allUpdatedTabs,
    unaffectedTabs,
    alreadyEvaluatedTabs,
    reconGrids,
    preservedFormulaValues,
  });

  // 2. Persist any unpersisted updated tabs plus any downstream tabs whose evaluated values changed
  //    (guarding against overwriting any tab mutated concurrently during this pass)
  const concurrentUpdatedTabs = [];
  const dirtyTabs = CORE_CLIENT_TABS.filter((t) => {
    if (nonFormulaTabs.has(t) || unaffectedTabs.has(t) || alreadyEvaluatedTabs.has(t) || !grids[t]?.values?.length) {
      return false;
    }
    if (getTabWriteRevision_(ctx.clientName, "client", t) !== startRevByTab[t]) {
      concurrentUpdatedTabs.push(t);
      return false;
    }
    if (changedSet.has(t) && !wasPersistedToDbImmediate.has(t)) return true;
    return snapshotClientValuesForDiff_(t, grids[t].values) !== prevSnapshots[t];
  });

  if (concurrentUpdatedTabs.length > 0) {
    queuePendingClientTabs_(ctx, concurrentUpdatedTabs);
  }

  await Promise.all(
    dirtyTabs.map((t) =>
      saveVirtualTabGrid_(
        ctx,
        "client",
        t,
        grids[t].values,
        grids[t].formulas,
        recordsByTab[t]?.notes_grid || {},
        { valuesOnly: !changedSet.has(t) || wasPersistedToDbImmediate.has(t) }
      )
    )
  );

  const phaseSyncTabs = [...new Set([...allUpdatedTabs, ...dirtyTabs])];
  const localConcurrentSet = new Set(concurrentUpdatedTabs);
  const unreconciledVirtualJobTabsLegacy =
    options?.unreconciledVirtualJobTabs instanceof Set ? options.unreconciledVirtualJobTabs : new Set();
  const { fullPhase2Tabs, calcsOnlyPhase2Tabs } = resolvePhase2SyncTabsForRecomputePass_({
    phaseSyncTabs,
    changedSet,
    wasPersistedToDbImmediate,
    unreconciledVirtualJobTabs: unreconciledVirtualJobTabsLegacy,
    isConcurrentFn: (t) => localConcurrentSet.has(t),
  });
  if (fullPhase2Tabs.length > 0) {
    if (hasDeferredBridgeStructOps_(ctx)) {
      const { withClientSheetBridgeLock } = await import("./clientSheetBridgeService.js");
      await withClientSheetBridgeLock(ctx.clientName, async () => {
        await syncPhase2RelationalJobsIfEnabled_(ctx, fullPhase2Tabs, grids);
        await drainAndRecordDeferredBridgeStructOps_(ctx);
      });
    } else {
      await syncPhase2RelationalJobsIfEnabled_(ctx, fullPhase2Tabs, grids);
    }
  }
  if (calcsOnlyPhase2Tabs.length > 0) {
    await syncPhase2RelationalJobCalcsOnlyIfEnabled_(ctx, calcsOnlyPhase2Tabs, grids);
  }
  await syncPhase3OperatingInputsIfEnabled_(
    ctx,
    phaseSyncTabs.filter((t) => !localConcurrentSet.has(t)),
    grids,
    { allowClearAllNotes: Boolean(ctx._suppressBridgeOutbound) }
  );
  await syncPhase5FinancialsIfEnabled_(ctx, phaseSyncTabs, grids);
  if (ctx.clientComputeMode === "shadow") {
    import("./nativeClientCalcService.js")
      .then(({ runShadowClientCalcCheck }) => runShadowClientCalcCheck(ctx, phaseSyncTabs, grids))
      .catch((e) => console.warn("[masterEngineService] Phase 6A shadow check warning:", e?.message));
  }
  if (ctx.calcExecMode === "shadow" && ctx.clientComputeMode === "native") {
    import("./relationalCalcService.js")
      .then(({ runShadowCalcCheck }) => runShadowCalcCheck(ctx, allUpdatedTabs, grids))
      .catch((e) => console.warn("[masterEngineService] Phase 7D shadow check warning:", e?.message));
  }
  if (ctx.phase9CalcMode === "shadow") {
    triggerPhase9ShadowCheck_(ctx);
  }
  if (ctx.masterComputeMode === "native") {
    import("./nativeMasterComparisonService.js")
      .then(({ invalidateClientNativeMasterCompCache }) => invalidateClientNativeMasterCompCache(ctx.clientName))
      .catch(() => { });
  }

  if (dirtyTabs.length > 0) {
    await import("./cacheService.js")
      .then(({ invalidatePmaClientCache }) =>
        invalidatePmaClientCache(ctx.clientSheetId, ctx.masterSheetId)
      )
      .catch(() => { });
    if (ctx.clientSheetId) {
      const resolveCachedOrMemVals = async (tab) => {
        if (Array.isArray(grids[tab]?.values) && grids[tab].values.length > 0) return grids[tab].values;
        const memRec = _gridMemoryCache.get(`${clientKey}::client::${tab}`)?.record;
        if (Array.isArray(memRec?.values_grid) && memRec.values_grid.length > 0) return memRec.values_grid;
        const loaded = await getOrLoadVirtualTabGrid_(ctx, "client", tab, rawSheetsApi, { valuesOnly: true });
        return Array.isArray(loaded?.values_grid) ? loaded.values_grid : [];
      };
      Promise.all([
        resolveCachedOrMemVals("KeyInfo"),
        resolveCachedOrMemVals("Dashboard"),
        resolveCachedOrMemVals("Year0Data"),
      ])
        .then(async ([keyInfoValues, dashboardValues, year0Values]) => {
          if (!dashboardValues.length) return;
          const { warmPortalHomeFromVirtualGrids } = await import("./portalDataService.js");
          await warmPortalHomeFromVirtualGrids({
            clientSheetId: ctx.clientSheetId,
            clientName: ctx.clientName,
            keyInfoValues,
            dashboardValues,
            year0Values,
          });
        })
        .catch(() => { });
    }
  }

  // Refresh memory cache TTL for all loaded tabs of this client so consecutive operations stay warm
  const refreshedExpiry = Date.now() + GRID_CACHE_TTL_MS;
  for (const tabName of CORE_CLIENT_TABS) {
    const cacheKey = `${clientKey}::client::${tabName}`;
    const entry = _gridMemoryCache.get(cacheKey);
    if (entry) {
      entry.expiresAt = refreshedExpiry;
    }
  }

  // Sync Stage 4 normalized mirror tables only when explicitly enabled (paused by default)
  if (shouldSyncNormalizedMirrorTables()) {
    const changedTabList = [...new Set([...allUpdatedTabs, ...dirtyTabs])];
    syncStructuredClientTablesFromGrids_(ctx, grids, changedTabList).catch((e) =>
      console.warn("[masterEngineService] Stage 4 relational sync warning:", e.message)
    );
  }

  if (
    !ctx._suppressBridgeOutbound &&
    ctx.clientMode === "supabase" &&
    ctx.sheetBridgeMode &&
    ctx.sheetBridgeMode !== "off"
  ) {
    const bridgeTabs = [...new Set([...allUpdatedTabs, ...dirtyTabs])];
    await drainAndRecordDeferredBridgeStructOps_(ctx);
    if (bridgeTabs.length > 0) {
      import("./clientSheetBridgeService.js")
        .then(({ scheduleOutboundSheetBridgeSync }) =>
          scheduleOutboundSheetBridgeSync(ctx.clientName, bridgeTabs)
        )
        .catch(() => { });
    }
  }
  const masterCompTabs = phaseSyncTabs.filter((t) => MASTER_COMP_AFFECTING_CLIENT_TABS.has(t));
  return {
    affectsMasterComparisons: masterCompTabs.length > 0,
    masterCompDomains: masterCompTabs.length > 0 ? mapClientTabsToMasterCompDomains_(masterCompTabs) : [],
  };
}
