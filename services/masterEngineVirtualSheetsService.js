// Split module from masterEngineService.js (masterEngineVirtualSheetsService.js)
import { waitUntil } from "@vercel/functions";

const CANONICAL_PURE_RELATIONAL_CLIENT_TABS = Object.freeze([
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
import { getSupabaseAdmin } from "./supabaseClient.js";
import { formatCellForDisplay, formatGridForDisplay, normalizeCellForStorage } from "./gasRuntime/sheetValueUtils.js";
import { compactGrid2D } from "./gasRuntime/masterFormulaEngine.js";
import {
  parseA1Range,
  PHASE4_MASTER_TAB_SET_,
  PHASE5_FINANCIAL_TAB_SET_,
  getOrLoadVirtualTabGrid_,
  sliceGrid2D_,
  _gridMemoryCache,
  doesCachedClientRecordSatisfy_,
  _inFlightGridLoads,
  EAGER_FULL_LOAD_CLIENT_TABS,
  shouldStoreClientRecordInCache_,
  setGridMemoryCache_,
  _useClientRoleFallback,
  expandClientTabFromStorage_,
  getVirtualTabGridForWrite_,
  applyWriteToGrid2D_,
  _pendingClientTabsByClient,
  bumpTabWriteRevision_,
  saveVirtualTabGrid_,
  clearRangeInGrid2D_,
  CORE_MASTER_TABS,
  hashTabNameToSheetId_,
  CORE_CLIENT_TABS,
  _stagedCopiedTabsByClientRole,
  _renamedVirtualSheetIds,
  SAME_SHEET_FORMULA_REF_RE_,
  shiftRelativeRowsAboveThreshold_,
  syncStructuredClientTablesFromGrids_,
} from "./masterEngineCore.js";
import {
  doesClientRangeNeedFormulaFlush_,
  hasPendingOrInFlightClientRecompute_,
  recomputeClientFormulasAfterVirtualWrite_,
  snapshotClientValuesForDiff_,
  recomputeAndPersistImmediateClientTabs_,
  hasFormulaCellsChanged_,
  isNonFormulaKeyInfoOnlyUpdates_,
  recomputeMasterFormulasAfterVirtualWrite_,
  syncPhase4MasterIngestionIfEnabled_,
  mirrorMasterWriteToClientSheetIfNeeded_,
  syncPhase4ReconIfEnabled_,
  syncPhase5FinancialsIfEnabled_,
  queuePendingClientTabs_,
  collectChangedTabRanges_,
  getAffectedMasterDomainsFromChanges_,
  deriveVirtualSheetRowGroups_,
  applyVisualGroupRequestsToNotesGrid_,
  stageDeferredBridgeStructOps_,
  remapNotesGridRows_,
  syncPhase2RelationalJobsIfEnabled_,
  syncPhase3OperatingInputsIfEnabled_,
} from "./masterEngineRecomputeService.js";

const CASH_GRAY_ROWS = new Set([6, 8, 10, 12, 14, 16, 19, 21, 24, 26, 28, 29, 35]);

const CASH_CREAM_R18_60_COLS = new Set([2, 9, 10, 31, 32, 33, 34, 35, 36]);

const CASH_CREAM_R20_COLS = new Set([19, 20, 23, 25]);

const CASH_CREAM_R62_COLS = new Set([2, 19, 20]);

function getCashEffectiveFormat_(r0, c0) {
  const isBold =
    r0 === 0 ||
    r0 === 3 ||
    r0 === 33 ||
    r0 === 44 ||
    r0 === 75 ||
    (c0 === 0 && (r0 === 1 || r0 === 35 || r0 === 42));

  let bg = { red: 1, green: 1, blue: 1 };
  if (r0 === 0 && c0 <= 36) {
    bg = { red: 56 / 255, green: 118 / 255, blue: 29 / 255 };
  } else if ((r0 === 33 || r0 === 75) && c0 <= 36) {
    bg = { red: 207 / 255, green: 226 / 255, blue: 243 / 255 };
  } else if (CASH_GRAY_ROWS.has(r0) && c0 >= 1 && c0 <= 36) {
    bg = { red: 239 / 255, green: 239 / 255, blue: 239 / 255 };
  } else if (r0 === 3) {
    if (c0 === 1) bg = { red: 1, green: 1, blue: 0 };
    else if (c0 === 10 || c0 === 11) bg = { red: 234 / 255, green: 209 / 255, blue: 220 / 255 };
  } else if ((r0 === 7 || r0 === 11 || r0 === 15) && c0 === 1) {
    bg = { red: 1, green: 1, blue: 0 };
  } else if (r0 === 18 || r0 === 60) {
    if (c0 === 1) bg = { red: 1, green: 1, blue: 0 };
    else if (CASH_CREAM_R18_60_COLS.has(c0)) bg = { red: 1, green: 242 / 255, blue: 204 / 255 };
  } else if (r0 === 20) {
    if (c0 === 1 || c0 === 2) bg = { red: 1, green: 1, blue: 0 };
    else if (CASH_CREAM_R20_COLS.has(c0)) bg = { red: 1, green: 242 / 255, blue: 204 / 255 };
  } else if (r0 === 44 && (c0 === 1 || c0 === 10 || c0 === 11)) {
    bg = { red: 234 / 255, green: 209 / 255, blue: 220 / 255 };
  } else if (r0 === 62) {
    if (c0 === 1) bg = { red: 1, green: 1, blue: 0 };
    else if (CASH_CREAM_R62_COLS.has(c0)) bg = { red: 1, green: 242 / 255, blue: 204 / 255 };
  }

  return {
    backgroundColor: bg,
    textFormat: { bold: isBold },
  };
}

/**
 * Intercepts Google Sheets v4 API calls from sheetsClient.js when a client's
 * master_mode === 'supabase' (for Master/Recon) or client_mode === 'supabase' (for Client Sheet).
 */
export async function handleVirtualSheetsCall({
  namespace,
  method,
  params,
  ctx,
  rawSheetsApi,
}) {
  const supabase = getSupabaseAdmin();
  const sheetRole = ctx.sheetRole; // 'master' | 'recon' | 'client'
  const spreadsheetId = params?.spreadsheetId || "";

  // 1. values.get
  if (namespace === "values" && method === "get") {
    const rangeStr = params.range || "KeyInfo!A1:Z100";
    const parsed = parseA1Range(rangeStr);
    if (sheetRole === "client" && ctx.sheetBridgeMode === "live") {
      await import("./clientSheetBridgeService.js")
        .then(({ ensureClientSheetBridgeFreshOnRead }) =>
          ensureClientSheetBridgeFreshOnRead(ctx, { background: !params._forceInboundBridgeCheck })
        )
        .catch((e) => console.warn("[masterEngineService] Bridge read check warning:", e.message));
    }
    if (
      sheetRole === "client" &&
      params.valueRenderOption !== "FORMULA" &&
      doesClientRangeNeedFormulaFlush_(parsed, ctx.clientName)
    ) {
      if (hasPendingOrInFlightClientRecompute_(ctx.clientName)) {
        await recomputeClientFormulasAfterVirtualWrite_(ctx, [], rawSheetsApi).catch((e) =>
          console.warn("[masterEngineService] Read-barrier formula recompute warning:", e.message)
        );
      }
    }
    const isUnformatted = params.valueRenderOption === "UNFORMATTED_VALUE";
    const isFormulaReq = params.valueRenderOption === "FORMULA";
    let rec = null;
    if (sheetRole === "master" && ctx.masterComputeMode === "native" && !isFormulaReq) {
      try {
        const {
          MASTER_COMP_TYPE_BY_TAB,
          loadMasterContextTabFromConfig,
          loadPersistedOrEvaluateMasterComparisonTab,
        } = await import("./nativeMasterComparisonService.js");
        if (parsed.tabName === "KeyInfo" || parsed.tabName === "DataChgAlert" || parsed.tabName === "PLAdds") {
          const ctxGrid = await loadMasterContextTabFromConfig(ctx, parsed.tabName);
          if (Array.isArray(ctxGrid) && ctxGrid.length > 0) {
            rec = {
              values_grid: ctxGrid,
              formulas_grid: ctxGrid,
              notes_grid: {},
            };
          }
        } else if (Object.prototype.hasOwnProperty.call(MASTER_COMP_TYPE_BY_TAB, parsed.tabName)) {
          const compGrid = await loadPersistedOrEvaluateMasterComparisonTab(ctx, parsed.tabName);
          if (Array.isArray(compGrid)) {
            rec = {
              values_grid: compGrid,
              formulas_grid: compGrid,
              notes_grid: {},
            };
          }
        }
      } catch (natMasterErr) {
        console.warn(`[masterEngineService] Native master get fallback for ${ctx.clientName}/${parsed.tabName}:`, natMasterErr?.message);
      }
    }
    if (
      !rec &&
      sheetRole === "master" &&
      ctx.masterReadMode === "relational" &&
      !isFormulaReq &&
      PHASE4_MASTER_TAB_SET_.has(parsed.tabName)
    ) {
      try {
        const {
          preloadClientRelationalMasterBundle,
          reconstructRelationalMasterTabFromBundle,
        } = await import("./relationalMasterService.js");
        const bundle = await preloadClientRelationalMasterBundle(ctx, {
          source: "db",
          tabs: [parsed.tabName],
        });
        const reconGrid = await reconstructRelationalMasterTabFromBundle(bundle, parsed.tabName, ctx);
        rec = {
          values_grid: reconGrid,
          formulas_grid: reconGrid,
          notes_grid: {},
        };
      } catch (relErr) {
        console.warn(`[masterEngineService] Relational master read fallback for ${ctx.clientName}/${parsed.tabName}:`, relErr?.message);
        rec = null;
      }
    } else if (
      sheetRole === "recon" &&
      (ctx.reconReadMode === "relational" || ctx.syncOrchestratorMode === "native") &&
      !isFormulaReq
    ) {
      try {
        const {
          isManagedReconTab,
          preloadClientRelationalReconBundle,
          reconstructRelationalReconTabFromBundle,
        } = await import("./relationalReconService.js");
        if (isManagedReconTab(parsed.tabName)) {
          const bundle = await preloadClientRelationalReconBundle(ctx, { source: "db" });
          const reconstructed = reconstructRelationalReconTabFromBundle(bundle, parsed.tabName);
          if (reconstructed) {
            if (
              /^\d{4}$/.test(parsed.tabName) &&
              ctx.financialsReadMode === "relational" &&
              Array.isArray(reconstructed.values_grid)
            ) {
              const {
                rangeTouchesLiveReconOverlay_,
                hydrateLiveReconPeriodGridForClient,
              } = await import("./relationalReconLiveService.js");
              if (rangeTouchesLiveReconOverlay_(parsed)) {
                await hydrateLiveReconPeriodGridForClient(ctx, parsed.tabName, reconstructed.values_grid)
                  .catch((hErr) => console.warn(`[masterEngineService] Live recon get hydration warning (${ctx.clientName}/${parsed.tabName}):`, hErr?.message));
              }
            }
            rec = reconstructed;
          }
        }
      } catch (relErr) {
        console.warn(`[masterEngineService] Relational recon read fallback for ${ctx.clientName}/${parsed.tabName}:`, relErr?.message);
        rec = null;
      }
    } else if (
      sheetRole === "client" &&
      (params._forceFinancialsReadMode === "relational" ||
        (params._forceFinancialsReadMode !== "grid" && ctx.financialsReadMode === "relational")) &&
      PHASE5_FINANCIAL_TAB_SET_.has(parsed.tabName)
    ) {
      try {
        const {
          preloadClientRelationalFinancialsBundle,
          reconstructRelationalFinancialTabFromBundle,
        } = await import("./relationalFinancialsService.js");
        const bundle = await preloadClientRelationalFinancialsBundle(ctx, {
          source: "db",
          includeFormulas: isFormulaReq,
        });
        const reconstructed = reconstructRelationalFinancialTabFromBundle(bundle, parsed.tabName, {
          includeFormulas: isFormulaReq,
        });
        if (reconstructed) rec = reconstructed;
      } catch (relErr) {
        console.warn(`[masterEngineService] Relational financials read fallback for ${ctx.clientName}/${parsed.tabName}:`, relErr?.message);
        rec = null;
      }
    }
    if (!rec) {
      rec = await getOrLoadVirtualTabGrid_(ctx, sheetRole, parsed.tabName, rawSheetsApi, {
        valuesOnly: sheetRole === "client" && !isFormulaReq,
        includeNotes: false,
      });
    }
    const isFormula =
      isFormulaReq && Array.isArray(rec.formulas_grid) && rec.formulas_grid.length > 0;
    const sourceGrid = isFormula ? rec.formulas_grid : rec.values_grid || [];
    const sliced = sliceGrid2D_(sourceGrid, parsed);
    const values =
      isFormula || isUnformatted
        ? sliced
        : formatGridForDisplay(
          sheetRole,
          parsed.tabName,
          sliced,
          parsed.startRow0 ?? 0,
          parsed.startCol0 ?? 0,
          rec.values_grid || [],
          rec.notes_grid || {}
        );
    return {
      status: 200,
      data: {
        range: rangeStr,
        majorDimension: "ROWS",
        values,
      },
    };
  }

  // 2. values.batchGet
  if (namespace === "values" && method === "batchGet") {
    const ranges = Array.isArray(params.ranges) ? params.ranges : [params.ranges].filter(Boolean);
    const parsedList = ranges.map((r) => ({ raw: r, parsed: parseA1Range(r) }));
    if (sheetRole === "client" && ctx.sheetBridgeMode === "live") {
      await import("./clientSheetBridgeService.js")
        .then(({ ensureClientSheetBridgeFreshOnRead }) =>
          ensureClientSheetBridgeFreshOnRead(ctx, { background: !params._forceInboundBridgeCheck })
        )
        .catch((e) => console.warn("[masterEngineService] Bridge read check warning:", e.message));
    }
    if (
      sheetRole === "client" &&
      params.valueRenderOption !== "FORMULA" &&
      parsedList.some((p) => doesClientRangeNeedFormulaFlush_(p.parsed, ctx.clientName))
    ) {
      if (hasPendingOrInFlightClientRecompute_(ctx.clientName)) {
        await recomputeClientFormulasAfterVirtualWrite_(ctx, [], rawSheetsApi).catch((e) =>
          console.warn("[masterEngineService] Read-barrier formula recompute warning:", e.message)
        );
      }
    }
    const uniqueTabs = [...new Set(parsedList.map((p) => p.parsed.tabName))];

    const isFormulaReq = params.valueRenderOption === "FORMULA";
    const isUnformattedReq = params.valueRenderOption === "UNFORMATTED_VALUE";
    const useValuesOnly = !isFormulaReq;
    const byTab = new Map();
    if (sheetRole === "client") {
      const clientKeyLower = ctx.clientName.toLowerCase();
      const cachedHitTabs = new Set();
      for (const t of uniqueTabs) {
        const cKey = `${clientKeyLower}::client::${t}`;
        const cached = _gridMemoryCache.get(cKey);
        if (
          cached &&
          cached.expiresAt > Date.now() &&
          doesCachedClientRecordSatisfy_(cached.record, { valuesOnly: useValuesOnly, includeNotes: false })
        ) {
          byTab.set(t, cached.record);
          cachedHitTabs.add(t);
        }
      }
      const useRelFinancialsBatch =
        params._forceFinancialsReadMode === "relational" ||
        (params._forceFinancialsReadMode !== "grid" && ctx.financialsReadMode === "relational");
      const relFinTabs = useRelFinancialsBatch
        ? uniqueTabs.filter((t) => !cachedHitTabs.has(t) && PHASE5_FINANCIAL_TAB_SET_.has(t))
        : [];
      if (relFinTabs.length > 0) {
        try {
          const {
            preloadClientRelationalFinancialsBundle,
            reconstructRelationalFinancialTabFromBundle,
          } = await import("./relationalFinancialsService.js");
          const bundle = await preloadClientRelationalFinancialsBundle(ctx, {
            source: "db",
            includeFormulas: isFormulaReq,
          });
          for (const t of relFinTabs) {
            const reconstructed = reconstructRelationalFinancialTabFromBundle(bundle, t, {
              includeFormulas: isFormulaReq,
            });
            if (reconstructed) byTab.set(t, reconstructed);
          }
        } catch (relErr) {
          console.warn(`[masterEngineService] Relational financials batchGet fallback for ${ctx.clientName}:`, relErr?.message);
        }
      }
      const uncachedTabs = [];
      const inFlightWaits = [];
      for (const t of uniqueTabs) {
        if (byTab.has(t)) continue;
        const cKey = `${clientKeyLower}::client::${t}`;
        const cached = _gridMemoryCache.get(cKey);
        if (
          cached &&
          cached.expiresAt > Date.now() &&
          doesCachedClientRecordSatisfy_(cached.record, { valuesOnly: useValuesOnly, includeNotes: false })
        ) {
          byTab.set(t, cached.record);
        } else {
          const inflight =
            _inFlightGridLoads.get(cKey) ||
            (useValuesOnly ? _inFlightGridLoads.get(`${cKey}::vn`) || _inFlightGridLoads.get(`${cKey}::vo`) : null);
          if (inflight) {
            inFlightWaits.push(
              inflight.then((rec) => {
                if (rec) byTab.set(t, rec);
              })
            );
          } else {
            uncachedTabs.push(t);
          }
        }
      }
      if (uncachedTabs.length > 0 && supabase && ctx.clientComputeMode === "native") {
        try {
          const { loadNativeClientTabRecordsBatch } = await import("./nativeClientCalcService.js");
          const eagerFullTabs = uncachedTabs.filter((t) => EAGER_FULL_LOAD_CLIENT_TABS.has(t));
          const otherUncachedTabs = uncachedTabs.filter((t) => !EAGER_FULL_LOAD_CLIENT_TABS.has(t));
          const [eagerMap, otherMap] = await Promise.all([
            eagerFullTabs.length > 0
              ? loadNativeClientTabRecordsBatch(ctx, eagerFullTabs, {
                source: "db",
                valuesOnly: false,
                includeNotes: true,
              })
              : Promise.resolve({}),
            otherUncachedTabs.length > 0
              ? loadNativeClientTabRecordsBatch(ctx, otherUncachedTabs, {
                source: "db",
                valuesOnly: useValuesOnly,
                includeNotes: !useValuesOnly,
              })
              : Promise.resolve({}),
          ]);
          const applyLoadedNativeBatch_ = (tabList, loadedMap, recValuesOnly, recIncludeNotes) => {
            for (const t of tabList) {
              const rec = loadedMap?.[t];
              if (!rec || !Array.isArray(rec.values_grid) || rec.values_grid.length === 0) continue;
              const fullRec = {
                client_id: ctx.clientId,
                client_name: ctx.clientName,
                sheet_role: "client",
                tab_name: t,
                ...rec,
                _valuesOnlyLoaded: recValuesOnly,
                _notesLoaded: recIncludeNotes,
              };
              byTab.set(t, fullRec);
              const existing = _gridMemoryCache.get(`${clientKeyLower}::client::${t}`);
              if (shouldStoreClientRecordInCache_(existing, { valuesOnly: recValuesOnly, includeNotes: recIncludeNotes })) {
                setGridMemoryCache_(`${clientKeyLower}::client::${t}`, fullRec);
              }
            }
          };
          applyLoadedNativeBatch_(eagerFullTabs, eagerMap, false, true);
          applyLoadedNativeBatch_(otherUncachedTabs, otherMap, useValuesOnly, !useValuesOnly);
        } catch (natErr) {
          console.warn(`[masterEngineService] Native client batchGet fallback (${ctx.clientName}):`, natErr?.message);
        }
      }
      const gridUncachedTabs = uncachedTabs.filter((t) => !byTab.has(t));
      if (gridUncachedTabs.length > 0 && supabase) {
        const dbRole = _useClientRoleFallback ? "master" : "client";
        const targetNames = _useClientRoleFallback
          ? gridUncachedTabs.map((t) => `Client::${t}`)
          : gridUncachedTabs;
        const selectCols = useValuesOnly
          ? "id, client_id, client_name, sheet_role, tab_name, values_grid, row_count, col_count, updated_at"
          : "id, client_id, client_name, sheet_role, tab_name, values_grid, formulas_grid, notes_grid, row_count, col_count, updated_at";
        const flightSuffix = useValuesOnly ? "::vo" : "";
        const batchPromise = (async () => {
          const { data: rows } = await supabase
            .from("master_sheet_grids")
            .select(selectCols)
            .eq("client_name", ctx.clientName)
            .eq("sheet_role", dbRole)
            .in("tab_name", targetNames);
          const loadedMap = new Map();
          for (const r of rows || []) {
            const cleanTab = r.tab_name.startsWith("Client::") ? r.tab_name.slice(8) : r.tab_name;
            expandClientTabFromStorage_(r, cleanTab, { valuesOnly: useValuesOnly });
            r._valuesOnlyLoaded = useValuesOnly;
            r._notesLoaded = !useValuesOnly;
            loadedMap.set(cleanTab, r);
            byTab.set(cleanTab, r);
            const existing = _gridMemoryCache.get(`${clientKeyLower}::client::${cleanTab}`);
            if (shouldStoreClientRecordInCache_(existing, { valuesOnly: useValuesOnly, includeNotes: false })) {
              setGridMemoryCache_(`${clientKeyLower}::client::${cleanTab}`, r);
            }
          }
          return loadedMap;
        })();
        for (const t of gridUncachedTabs) {
          const fKey = `${clientKeyLower}::client::${t}${flightSuffix}`;
          _inFlightGridLoads.set(
            fKey,
            batchPromise.then((m) => m.get(t) || null)
          );
        }
        try {
          await batchPromise;
        } finally {
          for (const t of gridUncachedTabs) {
            const fKey = `${clientKeyLower}::client::${t}${flightSuffix}`;
            _inFlightGridLoads.delete(fKey);
          }
        }
      }
      if (inFlightWaits.length > 0) {
        await Promise.all(inFlightWaits);
      }
      const remainingTabs = uniqueTabs.filter((t) => !byTab.has(t));
      for (let i = 0; i < remainingTabs.length; i += 3) {
        const chunk = remainingTabs.slice(i, i + 3);
        await Promise.all(
          chunk.map(async (tabName) => {
            const rec = await getOrLoadVirtualTabGrid_(ctx, "client", tabName, rawSheetsApi, {
              valuesOnly: useValuesOnly,
              includeNotes: false,
            });
            byTab.set(tabName, rec);
          })
        );
      }
    } else {
      const clientKeyLower = ctx.clientName.toLowerCase();
      if (sheetRole === "master" && ctx.masterComputeMode === "native" && !isFormulaReq) {
        try {
          const {
            MASTER_COMP_TYPE_BY_TAB,
            loadMasterContextTabFromConfig,
            loadPersistedOrEvaluateMasterComparisonTab,
          } = await import("./nativeMasterComparisonService.js");
          const nativeCtxTabs = uniqueTabs.filter((t) => !byTab.has(t) && (t === "KeyInfo" || t === "DataChgAlert" || t === "PLAdds"));
          const nativeCompTabs = uniqueTabs.filter((t) => !byTab.has(t) && Object.prototype.hasOwnProperty.call(MASTER_COMP_TYPE_BY_TAB, t));
          if (nativeCtxTabs.length > 0 || nativeCompTabs.length > 0) {
            await Promise.all([
              ...nativeCtxTabs.map(async (t) => {
                const ctxGrid = await loadMasterContextTabFromConfig(ctx, t);
                if (Array.isArray(ctxGrid) && ctxGrid.length > 0) {
                  const recOut = {
                    client_id: ctx.clientId,
                    client_name: ctx.clientName,
                    sheet_role: "master",
                    tab_name: t,
                    values_grid: ctxGrid,
                    formulas_grid: ctxGrid,
                    notes_grid: {},
                    row_count: ctxGrid.length,
                    col_count: ctxGrid.reduce((m, r) => Math.max(m, Array.isArray(r) ? r.length : 0), 0),
                    updated_at: new Date().toISOString(),
                  };
                  byTab.set(t, recOut);
                  setGridMemoryCache_(`${clientKeyLower}::master::${t}`, recOut);
                }
              }),
              ...nativeCompTabs.map(async (t) => {
                const compGrid = await loadPersistedOrEvaluateMasterComparisonTab(ctx, t);
                if (Array.isArray(compGrid)) {
                  const recOut = {
                    client_id: ctx.clientId,
                    client_name: ctx.clientName,
                    sheet_role: "master",
                    tab_name: t,
                    values_grid: compGrid,
                    formulas_grid: compGrid,
                    notes_grid: {},
                    row_count: compGrid.length,
                    col_count: compGrid.reduce((m, r) => Math.max(m, Array.isArray(r) ? r.length : 0), 0),
                    updated_at: new Date().toISOString(),
                  };
                  byTab.set(t, recOut);
                  setGridMemoryCache_(`${clientKeyLower}::master::${t}`, recOut);
                }
              }),
            ]);
          }
        } catch (natMasterErr) {
          console.warn(`[masterEngineService] Native master batchGet fallback for ${ctx.clientName}:`, natMasterErr?.message);
        }
      }
      const relationalPhase4Tabs =
        sheetRole === "master" && ctx.masterReadMode === "relational" && !isFormulaReq
          ? uniqueTabs.filter((t) => !byTab.has(t) && PHASE4_MASTER_TAB_SET_.has(t))
          : [];
      if (relationalPhase4Tabs.length > 0) {
        try {
          const {
            preloadClientRelationalMasterBundle,
            reconstructRelationalMasterTabFromBundle,
          } = await import("./relationalMasterService.js");
          const bundle = await preloadClientRelationalMasterBundle(ctx, {
            source: "db",
            tabs: relationalPhase4Tabs,
          });
          await Promise.all(
            relationalPhase4Tabs.map(async (t) => {
              const reconGrid = await reconstructRelationalMasterTabFromBundle(bundle, t, ctx);
              byTab.set(t, {
                values_grid: reconGrid,
                formulas_grid: reconGrid,
                notes_grid: {},
              });
            })
          );
        } catch (relErr) {
          console.warn(`[masterEngineService] Relational master batchGet fallback for ${ctx.clientName}:`, relErr?.message);
        }
      }
      if (sheetRole === "master" && ctx.connectorPullMode === "native") {
        const c6Tabs = uniqueTabs.filter(
          (t) =>
            !byTab.has(t) &&
            (t === "CRMGoogleBridge" || t === "CRMExcelBridge" || t === "CRMExcelCopy" || t === "GasScriptProps")
        );
        if (c6Tabs.length > 0) {
          try {
            const { data: cfg6c } = await supabase
              .from("pulse_master_sync_configs")
              .select("crm_google_bridge_grid, crm_excel_bridge_grid, crm_excel_copy_grid, script_properties")
              .eq("client_id", ctx.clientId)
              .maybeSingle();
            if (cfg6c) {
              for (const t of c6Tabs) {
                let vGrid = [];
                if (t === "CRMGoogleBridge") vGrid = Array.isArray(cfg6c.crm_google_bridge_grid) ? cfg6c.crm_google_bridge_grid : [];
                else if (t === "CRMExcelBridge") vGrid = Array.isArray(cfg6c.crm_excel_bridge_grid) ? cfg6c.crm_excel_bridge_grid : [];
                else if (t === "CRMExcelCopy") vGrid = Array.isArray(cfg6c.crm_excel_copy_grid) ? cfg6c.crm_excel_copy_grid : [];
                else if (t === "GasScriptProps") {
                  const sp = cfg6c.script_properties && typeof cfg6c.script_properties === "object" ? cfg6c.script_properties : {};
                  vGrid = [["Key", "Value"], ...Object.entries(sp).map(([k, v]) => [k, String(v ?? "")])];
                }
                const compacted = compactGrid2D(vGrid);
                const recOut = {
                  values_grid: compacted,
                  formulas_grid: compacted,
                  notes_grid: {},
                };
                byTab.set(t, recOut);
                setGridMemoryCache_(`${clientKeyLower}::master::${t}`, recOut);
              }
            }
          } catch (c6Err) {
            console.warn(`[masterEngineService] Phase 6C batchGet fallback (${ctx.clientName}):`, c6Err?.message);
          }
        }
      }
      if (sheetRole === "master" && ctx.syncOrchestratorMode === "native") {
        try {
          const {
            PHASE6D_MASTER_LOG_AND_AUX_TABS,
          } = await import("./nativeSyncOrchestratorService.js");
          const c6dTabs = uniqueTabs.filter((t) => !byTab.has(t) && PHASE6D_MASTER_LOG_AND_AUX_TABS.has(t));
          if (c6dTabs.length > 0) {
            await Promise.all(
              c6dTabs.map(async (t) => {
                const loaded = await getOrLoadVirtualTabGrid_(ctx, "master", t, rawSheetsApi).catch(() => null);
                if (loaded) byTab.set(t, loaded);
              })
            );
          }
        } catch (c6dErr) {
          console.warn(`[masterEngineService] Phase 6D batchGet fallback (${ctx.clientName}):`, c6dErr?.message);
        }
      }
      if (sheetRole === "recon" && (ctx.reconReadMode === "relational" || ctx.syncOrchestratorMode === "native") && !isFormulaReq) {
        try {
          const {
            isManagedReconTab,
            preloadClientRelationalReconBundle,
            reconstructRelationalReconTabFromBundle,
          } = await import("./relationalReconService.js");
          const managedTabs = uniqueTabs.filter((t) => isManagedReconTab(t));
          if (managedTabs.length > 0) {
            const bundle = await preloadClientRelationalReconBundle(ctx, { source: "db" });
            const liveOverlayHelper =
              ctx.financialsReadMode === "relational"
                ? await import("./relationalReconLiveService.js")
                : null;
            for (const t of managedTabs) {
              const reconstructed = reconstructRelationalReconTabFromBundle(bundle, t);
              if (reconstructed) {
                if (
                  liveOverlayHelper &&
                  /^\d{4}$/.test(t) &&
                  Array.isArray(reconstructed.values_grid) &&
                  parsedList.some((p) => p.parsed.tabName === t && liveOverlayHelper.rangeTouchesLiveReconOverlay_(p.parsed))
                ) {
                  await liveOverlayHelper
                    .hydrateLiveReconPeriodGridForClient(ctx, t, reconstructed.values_grid)
                    .catch((hErr) => console.warn(`[masterEngineService] Live recon batchGet hydration warning (${ctx.clientName}/${t}):`, hErr?.message));
                }
                byTab.set(t, reconstructed);
              }
            }
          }
        } catch (relErr) {
          console.warn(`[masterEngineService] Relational recon batchGet fallback for ${ctx.clientName}:`, relErr?.message);
        }
      }
      const uncachedTabs = [];
      const inFlightWaits = [];
      for (const t of uniqueTabs) {
        if (byTab.has(t)) continue;
        const cKey = `${clientKeyLower}::${sheetRole}::${t}`;
        const cached = _gridMemoryCache.get(cKey);
        if (cached && cached.expiresAt > Date.now()) {
          byTab.set(t, cached.record);
        } else {
          const inflight = _inFlightGridLoads.get(cKey) || _inFlightGridLoads.get(`${cKey}::vo`);
          if (inflight) {
            inFlightWaits.push(
              inflight.then((rec) => {
                if (rec) byTab.set(t, rec);
              })
            );
          } else {
            uncachedTabs.push(t);
          }
        }
      }
      if (uncachedTabs.length > 0 && supabase) {
        const batchPromise = (async () => {
          const { data: rows } = await supabase
            .from("master_sheet_grids")
            .select("id, client_id, client_name, sheet_role, tab_name, values_grid, notes_grid, row_count, col_count, updated_at")
            .eq("client_name", ctx.clientName)
            .eq("sheet_role", sheetRole)
            .in("tab_name", uncachedTabs);
          const loadedMap = new Map();
          for (const r of rows || []) {
            r.values_grid = compactGrid2D(r.values_grid || []);
            r.formulas_grid = r.values_grid;
            loadedMap.set(r.tab_name, r);
            byTab.set(r.tab_name, r);
            setGridMemoryCache_(`${clientKeyLower}::${sheetRole}::${r.tab_name}`, r);
          }
          return loadedMap;
        })();
        for (const t of uncachedTabs) {
          const fKey = `${clientKeyLower}::${sheetRole}::${t}`;
          _inFlightGridLoads.set(
            fKey,
            batchPromise.then((m) => m.get(t) || null)
          );
        }
        try {
          await batchPromise;
        } finally {
          for (const t of uncachedTabs) {
            _inFlightGridLoads.delete(`${clientKeyLower}::${sheetRole}::${t}`);
          }
        }
      }
      if (inFlightWaits.length > 0) {
        await Promise.all(inFlightWaits);
      }
    }

    const valueRanges = [];
    for (const item of parsedList) {
      let rec = byTab.get(item.parsed.tabName);
      if (!rec) {
        rec = await getOrLoadVirtualTabGrid_(ctx, sheetRole, item.parsed.tabName, rawSheetsApi);
        byTab.set(item.parsed.tabName, rec);
      }
      const isFormula =
        isFormulaReq && Array.isArray(rec.formulas_grid) && rec.formulas_grid.length > 0;
      const sourceGrid = isFormula ? rec.formulas_grid : rec.values_grid || [];
      const sliced = sliceGrid2D_(sourceGrid, item.parsed);
      const values =
        isFormula || isUnformattedReq
          ? sliced
          : formatGridForDisplay(
            sheetRole,
            item.parsed.tabName,
            sliced,
            item.parsed.startRow0 ?? 0,
            item.parsed.startCol0 ?? 0,
            rec.values_grid || [],
            rec.notes_grid || {}
          );
      valueRanges.push({
        range: item.raw,
        majorDimension: "ROWS",
        values,
      });
    }

    return {
      status: 200,
      data: {
        spreadsheetId,
        valueRanges,
      },
    };
  }

  // 3. values.update
  if (namespace === "values" && method === "update") {
    const rangeStr = params.range || "KeyInfo!A1";
    const incomingValues = params.requestBody?.values || params.resource?.values || [];
    const valueInputOption = params.valueInputOption || params.requestBody?.valueInputOption || "USER_ENTERED";
    const parsed = parseA1Range(rangeStr);
    const rec = await getVirtualTabGridForWrite_(ctx, sheetRole, parsed.tabName, rawSheetsApi);
    const prevValSnap =
      sheetRole === "client" ? snapshotClientValuesForDiff_(parsed.tabName, rec.values_grid) : null;
    const prevFormSnap =
      sheetRole === "client"
        ? snapshotClientValuesForDiff_(parsed.tabName, rec.formulas_grid || rec.values_grid)
        : null;
    const prevFormulasGrid = sheetRole === "client" ? rec.formulas_grid || rec.values_grid : null;
    const updatedValues = applyWriteToGrid2D_(rec.values_grid || [], parsed, incomingValues, {
      sheetRole,
      tabName: parsed.tabName,
      valueInputOption,
      notesGrid: rec.notes_grid,
      isFormulaGrid: false,
    });
    const updatedFormulas = applyWriteToGrid2D_(rec.formulas_grid || rec.values_grid || [], parsed, incomingValues, {
      sheetRole,
      tabName: parsed.tabName,
      valueInputOption,
      notesGrid: rec.notes_grid,
      isFormulaGrid: true,
    });
    if (
      prevValSnap !== null &&
      snapshotClientValuesForDiff_(parsed.tabName, updatedValues) === prevValSnap &&
      snapshotClientValuesForDiff_(parsed.tabName, updatedFormulas) === prevFormSnap
    ) {
      if (sheetRole === "client" && !params._skipFormulaRecompute) {
        const pendingSet = _pendingClientTabsByClient.get(String(ctx.clientName || "").toLowerCase());
        if (pendingSet && pendingSet.size > 0) {
          if (params._syncFormulaRecompute) {
            await recomputeClientFormulasAfterVirtualWrite_(ctx, [], rawSheetsApi).catch((e) =>
              console.warn("[masterEngineService] Client formula recompute warning:", e.message)
            );
          } else {
            await recomputeAndPersistImmediateClientTabs_(ctx, [], rawSheetsApi).catch((e) =>
              console.warn("[masterEngineService] Immediate client tab recompute warning:", e.message)
            );
          }
        }
      }
      return {
        status: 200,
        data: {
          spreadsheetId,
          updatedRange: rangeStr,
          updatedRows: incomingValues.length,
        },
      };
    }
    const formulasChanged =
      sheetRole === "client" ? hasFormulaCellsChanged_(prevFormulasGrid, updatedFormulas) : false;
    const isNonFormulaKeyInfoOnly = isNonFormulaKeyInfoOnlyUpdates_([{ parsed }]);
    bumpTabWriteRevision_(ctx.clientName, sheetRole, parsed.tabName);
    const isDeferredClientSave =
      sheetRole === "client" &&
      !isNonFormulaKeyInfoOnly &&
      !["Sessions", "AppLog", "Welcome"].includes(parsed.tabName);
    const savedReconInline = await saveVirtualTabGrid_(ctx, sheetRole, parsed.tabName, updatedValues, updatedFormulas, rec.notes_grid, {
      memoryOnly: isDeferredClientSave,
    });

    if (sheetRole === "master") {
      if (!params._skipMasterFormulaRecompute && !isNonFormulaKeyInfoOnly) {
        await recomputeMasterFormulasAfterVirtualWrite_(ctx, [parsed.tabName], rawSheetsApi).catch((e) =>
          console.warn("[masterEngineService] Formula recompute warning:", e.message)
        );
      }
      await syncPhase4MasterIngestionIfEnabled_(ctx, [parsed.tabName]);
      await mirrorMasterWriteToClientSheetIfNeeded_(ctx, rawSheetsApi, [{ range: rangeStr, values: incomingValues }]);
    } else if (sheetRole === "recon") {
      if (!savedReconInline) {
        await syncPhase4ReconIfEnabled_(ctx, [parsed.tabName]);
      }
    } else if (sheetRole === "client") {
      if (isNonFormulaKeyInfoOnly) {
        await syncPhase5FinancialsIfEnabled_(ctx, [parsed.tabName]);
        await import("./cacheService.js")
          .then(({ invalidatePmaClientCache }) => invalidatePmaClientCache(ctx.clientSheetId, ctx.masterSheetId))
          .catch(() => { });
        if (ctx.sheetBridgeMode && ctx.sheetBridgeMode !== "off") {
          import("./clientSheetBridgeService.js")
            .then(({ scheduleOutboundSheetBridgeSync }) =>
              scheduleOutboundSheetBridgeSync(ctx.clientName, [parsed.tabName])
            )
            .catch(() => { });
        }
      } else if (params._skipFormulaRecompute) {
        queuePendingClientTabs_(ctx, [parsed.tabName], {
          isSkippedStep: true,
          notesChangedTabs: formulasChanged ? [parsed.tabName] : null,
        });
      } else if (params._syncFormulaRecompute) {
        await recomputeClientFormulasAfterVirtualWrite_(ctx, [parsed.tabName], rawSheetsApi);
      } else {
        await recomputeAndPersistImmediateClientTabs_(ctx, [parsed.tabName], rawSheetsApi, {
          notesChangedTabs: formulasChanged ? new Set([parsed.tabName]) : new Set(),
          deferBackgroundRecompute: Boolean(params._deferBackgroundRecompute),
        });
      }
    }

    return {
      status: 200,
      data: {
        spreadsheetId,
        updatedRange: rangeStr,
        updatedRows: incomingValues.length,
      },
    };
  }

  // 4. values.batchUpdate
  if (namespace === "values" && method === "batchUpdate") {
    const dataItems = params.requestBody?.data || params.resource?.data || [];
    const valueInputOption =
      params.valueInputOption || params.requestBody?.valueInputOption || params.resource?.valueInputOption || "USER_ENTERED";
    const byTabUpdates = new Map();
    for (const d of dataItems) {
      if (!d || !d.range) continue;
      const parsed = parseA1Range(d.range);
      if (!byTabUpdates.has(parsed.tabName)) byTabUpdates.set(parsed.tabName, []);
      byTabUpdates.get(parsed.tabName).push({ parsed, values: d.values || [], rawRange: d.range });
    }

    const actuallyChangedTabs = [];
    const inlineReconciledReconTabs = new Set();
    const formulasChangedTabs = new Set();
    const changedMasterCellsByTab = new Map();
    const changedMasterMirrorItems = [];
    const masterSaveJobs = [];
    const tabEntries = [...byTabUpdates.entries()];
    const allBatchUpdates = [];
    for (const [, updates] of tabEntries) allBatchUpdates.push(...updates);
    const isNonFormulaKeyInfoOnlyBatch = isNonFormulaKeyInfoOnlyUpdates_(allBatchUpdates);
    const preloadedRecs = await Promise.all(
      tabEntries.map(([tabName]) => getVirtualTabGridForWrite_(ctx, sheetRole, tabName, rawSheetsApi))
    );
    for (let idx = 0; idx < tabEntries.length; idx++) {
      const [tabName, updates] = tabEntries[idx];
      const rec = preloadedRecs[idx];
      const prevValSnap =
        sheetRole === "client" ? snapshotClientValuesForDiff_(tabName, rec.values_grid) : null;
      const prevFormSnap =
        sheetRole === "client"
          ? snapshotClientValuesForDiff_(tabName, rec.formulas_grid || rec.values_grid)
          : null;
      const prevFormulasGrid = sheetRole === "client" ? rec.formulas_grid || rec.values_grid : null;
      let nextVals = rec.values_grid || [];
      let nextForms = rec.formulas_grid || rec.values_grid || [];
      for (const u of updates) {
        nextVals = applyWriteToGrid2D_(nextVals, u.parsed, u.values, {
          sheetRole,
          tabName,
          valueInputOption,
          notesGrid: rec.notes_grid,
          isFormulaGrid: false,
        });
        nextForms = applyWriteToGrid2D_(nextForms, u.parsed, u.values, {
          sheetRole,
          tabName,
          valueInputOption,
          notesGrid: rec.notes_grid,
          isFormulaGrid: true,
        });
      }
      if (sheetRole === "master") {
        const diff = collectChangedTabRanges_(
          rec.values_grid || [],
          rec.formulas_grid || rec.values_grid || [],
          nextVals,
          nextForms,
          updates
        );
        if (!diff.changed) {
          continue;
        }
        changedMasterCellsByTab.set(tabName, diff.changedCells);
        for (const cu of diff.changedUpdates) {
          changedMasterMirrorItems.push({ range: cu.rawRange, values: cu.values, parsed: cu.parsed });
        }
      } else if (
        prevValSnap !== null &&
        snapshotClientValuesForDiff_(tabName, nextVals) === prevValSnap &&
        snapshotClientValuesForDiff_(tabName, nextForms) === prevFormSnap
      ) {
        continue;
      }
      bumpTabWriteRevision_(ctx.clientName, sheetRole, tabName);
      if (sheetRole === "client" && hasFormulaCellsChanged_(prevFormulasGrid, nextForms)) {
        formulasChangedTabs.add(tabName);
      }
      actuallyChangedTabs.push(tabName);
      const isDeferredClientSave =
        sheetRole === "client" &&
        !isNonFormulaKeyInfoOnlyBatch &&
        !["Sessions", "AppLog", "Welcome"].includes(tabName);
      const savePromise = saveVirtualTabGrid_(ctx, sheetRole, tabName, nextVals, nextForms, rec.notes_grid, {
        memoryOnly: isDeferredClientSave,
        ...(sheetRole === "master" ? { skipNativeComparisonRefresh: true } : {}),
      });
      if (sheetRole === "master") {
        masterSaveJobs.push(savePromise);
      } else {
        const didInline = await savePromise;
        if (sheetRole === "recon" && didInline) inlineReconciledReconTabs.add(tabName);
      }
    }
    if (masterSaveJobs.length > 0) {
      await Promise.all(masterSaveJobs);
    }

    if (sheetRole === "master" && actuallyChangedTabs.length > 0) {
      const affected = getAffectedMasterDomainsFromChanges_(actuallyChangedTabs, changedMasterCellsByTab);
      const needsMasterRecompute = !params._skipMasterFormulaRecompute && !isNonFormulaKeyInfoOnlyBatch && affected.anyAffected;
      const runMasterRecomputeAndSync_ = async () => {
        let recomputedTabs = [];
        if (needsMasterRecompute) {
          recomputedTabs = await recomputeMasterFormulasAfterVirtualWrite_(ctx, actuallyChangedTabs, rawSheetsApi, {
            forcedDomains: affected,
            skipNativeComparisonRefresh: true,
            skipPhase4Sync: true,
            deferBackgroundRecompute: params._deferMasterRecompute ? false : Boolean(params._deferBackgroundRecompute),
          }).catch((e) => {
            console.warn("[masterEngineService] Formula recompute warning:", e.message);
            return [];
          });
        }
        if (ctx.masterComputeMode === "native" && affected.nativeDomains.length > 0) {
          const { computeAndPersistNativeMasterComparisons } = await import("./nativeMasterComparisonService.js");
          await computeAndPersistNativeMasterComparisons(ctx, {
            source: "db",
            domains: affected.nativeDomains,
          }).catch((e) =>
            console.warn(`[masterEngineService] Native comparison refresh warning (${ctx.clientName}):`, e?.message)
          );
        }
        const phase4Tabs = [...new Set([...actuallyChangedTabs, ...recomputedTabs])];
        await syncPhase4MasterIngestionIfEnabled_(ctx, phase4Tabs);
      };

      if (params._deferMasterRecompute) {
        const bgMasterPromise = runMasterRecomputeAndSync_().catch((e) =>
          console.warn("[masterEngineService] Background master recompute warning:", e?.message)
        );
        try {
          waitUntil(bgMasterPromise);
        } catch {
          // Outside Vercel runtime, allow background promise to settle
        }
      } else {
        await runMasterRecomputeAndSync_();
      }

      if (changedMasterMirrorItems.length > 0) {
        await mirrorMasterWriteToClientSheetIfNeeded_(ctx, rawSheetsApi, changedMasterMirrorItems, {
          deferBackgroundRecompute: Boolean(params._deferBackgroundRecompute),
          skipFormulaRecompute: Boolean(params._skipClientMirrorFlush),
        });
      }
    } else if (sheetRole === "recon" && actuallyChangedTabs.length > 0) {
      const remainingReconTabs = actuallyChangedTabs.filter((t) => !inlineReconciledReconTabs.has(t));
      if (remainingReconTabs.length > 0) {
        await syncPhase4ReconIfEnabled_(ctx, remainingReconTabs);
      }
    } else if (sheetRole === "client") {
      const pendingSet = _pendingClientTabsByClient.get(String(ctx.clientName || "").toLowerCase());
      const hasWork = actuallyChangedTabs.length > 0 || (pendingSet && pendingSet.size > 0);
      if (isNonFormulaKeyInfoOnlyBatch && (!pendingSet || pendingSet.size === 0)) {
        if (actuallyChangedTabs.length > 0) {
          await syncPhase5FinancialsIfEnabled_(ctx, actuallyChangedTabs);
          await import("./cacheService.js")
            .then(({ invalidatePmaClientCache }) => invalidatePmaClientCache(ctx.clientSheetId, ctx.masterSheetId))
            .catch(() => { });
          if (ctx.sheetBridgeMode && ctx.sheetBridgeMode !== "off") {
            import("./clientSheetBridgeService.js")
              .then(({ scheduleOutboundSheetBridgeSync }) =>
                scheduleOutboundSheetBridgeSync(ctx.clientName, actuallyChangedTabs)
              )
              .catch(() => { });
          }
        }
      } else if (params._skipFormulaRecompute) {
        if (actuallyChangedTabs.length > 0) {
          queuePendingClientTabs_(ctx, actuallyChangedTabs, {
            isSkippedStep: true,
            notesChangedTabs: [...formulasChangedTabs],
          });
        }
      } else if (hasWork) {
        if (params._syncFormulaRecompute) {
          await recomputeClientFormulasAfterVirtualWrite_(ctx, actuallyChangedTabs, rawSheetsApi);
        } else {
          await recomputeAndPersistImmediateClientTabs_(ctx, actuallyChangedTabs, rawSheetsApi, {
            notesChangedTabs: formulasChangedTabs,
            deferBackgroundRecompute: Boolean(params._deferBackgroundRecompute),
          });
        }
      }
    }

    return {
      status: 200,
      data: {
        spreadsheetId,
        totalUpdatedRanges: dataItems.length,
      },
    };
  }

  // 5. values.append
  if (namespace === "values" && method === "append") {
    const rangeStr = params.range || "AutoLog!A:D";
    const incomingValues = params.requestBody?.values || params.resource?.values || [];
    if (!Array.isArray(incomingValues) || incomingValues.length > 50000) {
      throw new Error("values.append payload exceeds maximum row limit (50,000).");
    }
    for (const row of incomingValues) {
      if (Array.isArray(row) && row.length > 600) {
        throw new Error("values.append payload exceeds maximum column limit (600).");
      }
    }
    const valueInputOption = params.valueInputOption || "USER_ENTERED";
    const parsed = parseA1Range(rangeStr);
    if (
      sheetRole === "master" &&
      parsed.tabName === "AutoLog" &&
      (ctx.syncOrchestratorMode === "native" ||
        ctx.syncOrchestratorMode === "relational" ||
        ctx.gridStorageRetired)
    ) {
      const { insertAutomationLogEntries } = await import("./nativeSyncOrchestratorService.js");
      const normAppendRows = incomingValues.map((row) =>
        (Array.isArray(row) ? row : [row]).map((v, cIdx) =>
          normalizeCellForStorage(sheetRole, "AutoLog", 1, (parsed.startCol0 ?? 0) + cIdx, v, valueInputOption, [], {})
        )
      );
      await insertAutomationLogEntries(ctx, normAppendRows, { source: "values.append" });
      return {
        status: 200,
        data: {
          spreadsheetId,
          updates: { updatedRange: rangeStr, updatedRows: incomingValues.length },
        },
      };
    }
    const rec = await getVirtualTabGridForWrite_(ctx, sheetRole, parsed.tabName, rawSheetsApi);
    const baseRow0 = Array.isArray(rec.values_grid) ? rec.values_grid.length : 0;
    if (baseRow0 + incomingValues.length > 50000) {
      throw new Error(`values.append would exceed maximum tab row limit (50,000) for "${parsed.tabName}".`);
    }
    const normRows = incomingValues.map((row, rIdx) =>
      (Array.isArray(row) ? row : [row]).map((v, cIdx) =>
        normalizeCellForStorage(
          sheetRole,
          parsed.tabName,
          baseRow0 + rIdx,
          (parsed.startCol0 ?? 0) + cIdx,
          v,
          valueInputOption,
          rec.values_grid,
          rec.notes_grid
        )
      )
    );
    const nextVals = Array.isArray(rec.values_grid) ? [...rec.values_grid, ...normRows] : [...normRows];
    const nextForms = Array.isArray(rec.formulas_grid) ? [...rec.formulas_grid, ...incomingValues] : [...incomingValues];
    bumpTabWriteRevision_(ctx.clientName, sheetRole, parsed.tabName);
    const isDeferredClientSave =
      sheetRole === "client" && !["Sessions", "AppLog", "Welcome"].includes(parsed.tabName);
    const didAppendRecon = await saveVirtualTabGrid_(ctx, sheetRole, parsed.tabName, nextVals, nextForms, rec.notes_grid, {
      memoryOnly: isDeferredClientSave,
    });

    if (sheetRole === "recon") {
      if (!didAppendRecon) {
        await syncPhase4ReconIfEnabled_(ctx, [parsed.tabName]);
      }
    } else if (sheetRole === "master") {
      if (!params._skipMasterFormulaRecompute) {
        await recomputeMasterFormulasAfterVirtualWrite_(ctx, [parsed.tabName], rawSheetsApi).catch((e) =>
          console.warn("[masterEngineService] Master formula recompute after append warning:", e.message)
        );
      }
      await syncPhase4MasterIngestionIfEnabled_(ctx, [parsed.tabName]);
    } else if (sheetRole === "client") {
      if (params._skipFormulaRecompute) {
        queuePendingClientTabs_(ctx, [parsed.tabName], {
          isSkippedStep: true,
          notesChangedTabs: [parsed.tabName],
        });
      } else if (params._syncFormulaRecompute) {
        await recomputeClientFormulasAfterVirtualWrite_(ctx, [parsed.tabName], rawSheetsApi);
      } else {
        await recomputeAndPersistImmediateClientTabs_(ctx, [parsed.tabName], rawSheetsApi, {
          notesChangedTabs: new Set([parsed.tabName]),
        });
      }
    }

    return {
      status: 200,
      data: {
        spreadsheetId,
        updates: { updatedRange: rangeStr, updatedRows: incomingValues.length },
      },
    };
  }

  // 6. values.clear & values.batchClear
  if (namespace === "values" && (method === "clear" || method === "batchClear")) {
    const ranges =
      method === "clear"
        ? [params.range].filter(Boolean)
        : params.requestBody?.ranges || params.resource?.ranges || [];
    const byTabClears = new Map();
    for (const r of ranges) {
      const parsed = parseA1Range(r);
      if (!byTabClears.has(parsed.tabName)) byTabClears.set(parsed.tabName, []);
      byTabClears.get(parsed.tabName).push(parsed);
    }

    const formulasChangedTabs = new Set();
    const inlineClearedReconTabs = new Set();
    for (const [tabName, clears] of byTabClears.entries()) {
      const rec = await getVirtualTabGridForWrite_(ctx, sheetRole, tabName, rawSheetsApi);
      const prevFormulasGrid = sheetRole === "client" ? rec.formulas_grid || rec.values_grid : null;
      let nextVals = rec.values_grid || [];
      let nextForms = rec.formulas_grid || rec.values_grid || [];
      for (const c of clears) {
        nextVals = clearRangeInGrid2D_(nextVals, c);
        nextForms = clearRangeInGrid2D_(nextForms, c);
      }
      if (sheetRole === "client" && hasFormulaCellsChanged_(prevFormulasGrid, nextForms)) {
        formulasChangedTabs.add(tabName);
      }
      bumpTabWriteRevision_(ctx.clientName, sheetRole, tabName);
      const isDeferredClientSave =
        Boolean(params._skipFormulaRecompute) ||
        (sheetRole === "client" && !["Sessions", "AppLog", "Welcome"].includes(tabName));
      const didClearRecon = await saveVirtualTabGrid_(ctx, sheetRole, tabName, nextVals, nextForms, rec.notes_grid, {
        memoryOnly: isDeferredClientSave,
      });
      if (sheetRole === "recon" && didClearRecon) {
        inlineClearedReconTabs.add(tabName);
      }
    }

    if (sheetRole === "client") {
      if (params._skipFormulaRecompute) {
        queuePendingClientTabs_(ctx, [...byTabClears.keys()], {
          isSkippedStep: true,
          notesChangedTabs: [...formulasChangedTabs],
        });
      } else if (params._syncFormulaRecompute) {
        await recomputeClientFormulasAfterVirtualWrite_(ctx, [...byTabClears.keys()], rawSheetsApi);
      } else {
        await recomputeAndPersistImmediateClientTabs_(ctx, [...byTabClears.keys()], rawSheetsApi, {
          notesChangedTabs: formulasChangedTabs,
        });
      }
    } else if (sheetRole === "master") {
      const clearedMasterTabs = [...byTabClears.keys()];
      if (!params._skipMasterFormulaRecompute && clearedMasterTabs.length > 0) {
        await recomputeMasterFormulasAfterVirtualWrite_(ctx, clearedMasterTabs, rawSheetsApi).catch((e) =>
          console.warn("[masterEngineService] Formula recompute warning:", e.message)
        );
      }
      await syncPhase4MasterIngestionIfEnabled_(ctx, clearedMasterTabs);
    } else if (sheetRole === "recon") {
      const remClears = [...byTabClears.keys()].filter((t) => !inlineClearedReconTabs.has(t));
      if (remClears.length > 0) {
        await syncPhase4ReconIfEnabled_(ctx, remClears);
      }
    }

    return {
      status: 200,
      data: { spreadsheetId, clearedRanges: ranges },
    };
  }

  // 7. spreadsheets.get
  if (namespace === "spreadsheets" && method === "get") {
    const requestedRanges = Array.isArray(params.ranges) ? params.ranges : params.ranges ? [params.ranges] : [];
    const includeGridData = Boolean(params.includeGridData || requestedRanges.length > 0);
    const fieldsStrTop = String(params.fields || "");
    const wantRowGroups = !fieldsStrTop || fieldsStrTop.includes("rowGroups");
    const wantRowMetadata = !fieldsStrTop || fieldsStrTop.includes("rowMetadata") || fieldsStrTop.includes("hiddenByUser");
    if (sheetRole === "client" && includeGridData && ctx.sheetBridgeMode === "live") {
      await import("./clientSheetBridgeService.js")
        .then(({ ensureClientSheetBridgeFreshOnRead }) =>
          ensureClientSheetBridgeFreshOnRead(ctx, { background: !params._forceInboundBridgeCheck })
        )
        .catch((e) => console.warn("[masterEngineService] Bridge read check warning:", e.message));
    }
    if (
      sheetRole === "client" &&
      includeGridData &&
      (requestedRanges.length === 0 || requestedRanges.some((r) => doesClientRangeNeedFormulaFlush_(parseA1Range(r), ctx.clientName)))
    ) {
      if (hasPendingOrInFlightClientRecompute_(ctx.clientName)) {
        await recomputeClientFormulasAfterVirtualWrite_(ctx, [], rawSheetsApi).catch((e) =>
          console.warn("[masterEngineService] Read-barrier formula recompute warning:", e.message)
        );
      }
    }
    const targetTabNames =
      requestedRanges.length > 0 ? new Set(requestedRanges.map((r) => parseA1Range(r).tabName)) : null;

    let allTabs = [];
    if (sheetRole === "client") {
      if (!includeGridData) {
        if (ctx.phase9CalcMode === "pure_relational") {
          for (const tName of CANONICAL_PURE_RELATIONAL_CLIENT_TABS) {
            allTabs.push({ tab_name: tName, row_count: 400, col_count: 150, sheet_role: "client" });
          }
        } else if (ctx.clientComputeMode === "native") {
          const { data: bpRows } = await supabase
            .from("pulse_client_tab_blueprints")
            .select("tab_name, row_count, col_count")
            .eq("client_id", ctx.clientId)
            .order("tab_name", { ascending: true });
          for (const r of bpRows || []) {
            allTabs.push({ ...r, sheet_role: "client" });
          }
        }
        if (allTabs.length === 0) {
          const { data: tabRows } = await supabase
            .from("master_sheet_grids")
            .select("tab_name, sheet_role, row_count, col_count")
            .eq("client_name", ctx.clientName)
            .or("sheet_role.eq.client,and(sheet_role.eq.master,tab_name.like.Client::%)")
            .order("tab_name", { ascending: true });
          const seen = new Set();
          for (const r of tabRows || []) {
            const cleanTab = r.tab_name.startsWith("Client::") ? r.tab_name.slice(8) : r.tab_name;
            if (seen.has(cleanTab)) continue;
            seen.add(cleanTab);
            allTabs.push({ ...r, tab_name: cleanTab, sheet_role: "client" });
          }
        }
        if (wantRowGroups || wantRowMetadata) {
          const needHydrateTabs = allTabs.filter(
            (t) =>
              (t.tab_name === "Confirmed" || t.tab_name === "Pipeline") &&
              (!targetTabNames || targetTabNames.has(t.tab_name))
          );
          if (needHydrateTabs.length > 0) {
            await Promise.all(
              needHydrateTabs.map(async (t) => {
                const rec = await getOrLoadVirtualTabGrid_(ctx, "client", t.tab_name, null, {
                  valuesOnly: true,
                  includeNotes: true,
                }).catch(() => null);
                if (rec) {
                  t.values_grid = rec.values_grid;
                  t.notes_grid = rec.notes_grid;
                  t.row_count = rec.row_count || t.row_count;
                }
              })
            );
          }
        }
      } else if (targetTabNames && targetTabNames.size > 0) {
        const fieldsStr = String(params.fields || "");
        const needFormulas = !fieldsStr || fieldsStr.includes("userEnteredValue");
        const needNotes = !fieldsStr || fieldsStr.includes("note") || fieldsStr.includes("effectiveFormat");
        const useRelFinancialsGet =
          params._forceFinancialsReadMode === "relational" ||
          (params._forceFinancialsReadMode !== "grid" && ctx.financialsReadMode === "relational");
        let relFinancialsBundle = null;
        let reconstructFinancialsFn = null;
        if (useRelFinancialsGet && [...targetTabNames].some((t) => PHASE5_FINANCIAL_TAB_SET_.has(t))) {
          try {
            const mod = await import("./relationalFinancialsService.js");
            relFinancialsBundle = await mod.preloadClientRelationalFinancialsBundle(ctx, {
              source: "db",
              includeFormulas: needFormulas,
            });
            reconstructFinancialsFn = mod.reconstructRelationalFinancialTabFromBundle;
          } catch (relErr) {
            console.warn(`[masterEngineService] Relational financials spreadsheets.get fallback for ${ctx.clientName}:`, relErr?.message);
          }
        }
        const loadedTargetTabs = await Promise.all(
          [...targetTabNames].map((tName) => {
            if (relFinancialsBundle && reconstructFinancialsFn && PHASE5_FINANCIAL_TAB_SET_.has(tName)) {
              const reconstructed = reconstructFinancialsFn(relFinancialsBundle, tName, {
                includeFormulas: needFormulas,
              });
              if (reconstructed) return reconstructed;
            }
            return getOrLoadVirtualTabGrid_(ctx, "client", tName, rawSheetsApi, {
              valuesOnly: !needFormulas,
              includeNotes: needNotes,
            });
          })
        );
        allTabs.push(...loadedTargetTabs);
      } else {
        const fieldsStr = String(params.fields || "");
        const needFormulas = !fieldsStr || fieldsStr.includes("userEnteredValue");
        if (ctx.phase9CalcMode === "pure_relational") {
          try {
            const { loadNativeClientTabRecordsBatch } = await import("./nativeClientCalcService.js");
            const loadedMap = await loadNativeClientTabRecordsBatch(ctx, [...CANONICAL_PURE_RELATIONAL_CLIENT_TABS], {
              source: "db",
              valuesOnly: !needFormulas,
              includeNotes: true,
            });
            for (const tName of CANONICAL_PURE_RELATIONAL_CLIENT_TABS) {
              if (loadedMap?.[tName]) allTabs.push(loadedMap[tName]);
            }
          } catch (natErr) {
            console.warn(`[masterEngineService] Pure-relational spreadsheets.get fallback (${ctx.clientName}):`, natErr?.message);
          }
        } else if (ctx.clientComputeMode === "native") {
          try {
            const { data: bpRows } = await supabase
              .from("pulse_client_tab_blueprints")
              .select("tab_name")
              .eq("client_id", ctx.clientId)
              .order("tab_name", { ascending: true });
            const bpTabs = (bpRows || []).map((r) => r.tab_name).filter(Boolean);
            if (bpTabs.length > 0) {
              const { loadNativeClientTabRecordsBatch } = await import("./nativeClientCalcService.js");
              const loadedMap = await loadNativeClientTabRecordsBatch(ctx, bpTabs, {
                source: "db",
                valuesOnly: !needFormulas,
                includeNotes: true,
              });
              for (const tName of bpTabs) {
                if (loadedMap?.[tName]) allTabs.push(loadedMap[tName]);
              }
            }
          } catch (natErr) {
            console.warn(`[masterEngineService] Native client spreadsheets.get fallback (${ctx.clientName}):`, natErr?.message);
          }
        }
        if (allTabs.length === 0) {
          const selectCols = needFormulas
            ? "tab_name, sheet_role, row_count, col_count, values_grid, formulas_grid, notes_grid"
            : "tab_name, sheet_role, row_count, col_count, values_grid, notes_grid";
          const { data: tabRows } = await supabase
            .from("master_sheet_grids")
            .select(selectCols)
            .eq("client_name", ctx.clientName)
            .or("sheet_role.eq.client,and(sheet_role.eq.master,tab_name.like.Client::%)")
            .order("tab_name", { ascending: true });
          const seen = new Set();
          for (const r of tabRows || []) {
            const cleanTab = r.tab_name.startsWith("Client::") ? r.tab_name.slice(8) : r.tab_name;
            if (seen.has(cleanTab)) continue;
            seen.add(cleanTab);
            expandClientTabFromStorage_(r, cleanTab, { valuesOnly: !needFormulas });
            allTabs.push(r);
          }
        }
      }
    } else {
      let reconResolvedFromSql = false;
      if (sheetRole === "recon" && (ctx.reconReadMode === "relational" || ctx.syncOrchestratorMode === "native")) {
        try {
          const {
            isManagedReconTab,
            preloadClientRelationalReconBundle,
            reconstructRelationalReconTabFromBundle,
          } = await import("./relationalReconService.js");
          const bundle = await preloadClientRelationalReconBundle(ctx, { source: "db" });
          const rawTabListMeta = Array.isArray(bundle?.config?.tab_list) ? bundle.config.tab_list : [];
          const tabListMeta =
            rawTabListMeta.length > 0
              ? rawTabListMeta
              : bundle && (bundle.periods.length > 0 || Object.keys(bundle.config || {}).length > 0)
                ? [
                  ...(bundle.periods || []).map((p) => ({
                    tab_name: p.month_key,
                    row_count: p.row_count || 200,
                    col_count: p.col_count || 105,
                  })),
                  ...["PLAdds", "Data", "KeyInfo", "Template"].filter((cfgT) => {
                    if (cfgT === "PLAdds") return Array.isArray(bundle.config?.pl_adds_grid) && bundle.config.pl_adds_grid.length > 0;
                    if (cfgT === "Data") return Array.isArray(bundle.config?.data_grid) && bundle.config.data_grid.length > 0;
                    if (cfgT === "KeyInfo") return Array.isArray(bundle.config?.key_info_grid) && bundle.config.key_info_grid.length > 0;
                    if (cfgT === "Template") return Boolean(bundle.config?.template_meta?.values_grid?.length);
                    return false;
                  }).map((cfgT) => ({ tab_name: cfgT, row_count: 200, col_count: 50 })),
                ]
                : [];
          if (bundle && (tabListMeta.length > 0 || bundle.periods.length > 0)) {
            if (!includeGridData) {
              if (tabListMeta.length > 0) {
                allTabs = tabListMeta.map((t) => ({
                  tab_name: t.tab_name,
                  row_count: t.row_count || 0,
                  col_count: t.col_count || 0,
                }));
                reconResolvedFromSql = true;
              }
            } else if (targetTabNames && targetTabNames.size > 0) {
              const fieldsStr = String(params.fields || "");
              const wantsAllProperties = !fieldsStr || fieldsStr.includes("properties");
              const targetList = [...targetTabNames];
              if (targetList.every((t) => isManagedReconTab(t))) {
                const gridByTab = new Map();
                for (const tName of targetList) {
                  const reconstructed = reconstructRelationalReconTabFromBundle(bundle, tName);
                  if (reconstructed) gridByTab.set(tName, reconstructed);
                }
                if (gridByTab.size === targetList.length) {
                  if (wantsAllProperties && tabListMeta.length > 0) {
                    allTabs = tabListMeta.map((m) => gridByTab.get(m.tab_name) || { ...m, formulas_grid: [] });
                  } else {
                    allTabs = [...gridByTab.values()];
                  }
                  reconResolvedFromSql = true;
                }
              }
            } else if (tabListMeta.length > 0 && tabListMeta.every((t) => isManagedReconTab(t.tab_name))) {
              allTabs = tabListMeta
                .map((t) => reconstructRelationalReconTabFromBundle(bundle, t.tab_name))
                .filter(Boolean);
              reconResolvedFromSql = allTabs.length === tabListMeta.length;
            }
          }
        } catch (relErr) {
          console.warn(`[masterEngineService] Relational recon spreadsheets.get fallback for ${ctx.clientName}:`, relErr?.message);
        }
      } else if (sheetRole === "master" && (ctx.masterComputeMode === "native" || ctx.syncOrchestratorMode === "native")) {
        const masterTabNames =
          targetTabNames && targetTabNames.size > 0
            ? [...targetTabNames]
            : [...new Set([...CORE_MASTER_TABS, "GasScriptProps", "GasExecLogs"])];
        if (!includeGridData) {
          allTabs = masterTabNames.map((t) => ({
            tab_name: t,
            row_count: 1,
            col_count: 1,
          }));
          reconResolvedFromSql = true;
        } else {
          const loadedMaster = await Promise.all(
            masterTabNames.map(async (tName) => {
              const rec = await getOrLoadVirtualTabGrid_(ctx, "master", tName, rawSheetsApi, { valuesOnly: true }).catch(() => null);
              return rec
                ? {
                  tab_name: tName,
                  row_count: rec.row_count || (rec.values_grid || []).length,
                  col_count: rec.col_count || 0,
                  values_grid: rec.values_grid || [],
                  formulas_grid: rec.formulas_grid || rec.values_grid || [],
                  notes_grid: rec.notes_grid || {},
                }
                : null;
            })
          );
          allTabs = loadedMaster.filter(Boolean);
          reconResolvedFromSql = true;
        }
      }

      if (!reconResolvedFromSql) {
        if (includeGridData && targetTabNames && targetTabNames.size > 0) {
          const fieldsStr = String(params.fields || "");
          const wantsAllProperties = !fieldsStr || fieldsStr.includes("properties");
          const targetList = [...targetTabNames];
          const [gridRes, metaRes] = await Promise.all([
            supabase
              .from("master_sheet_grids")
              .select("tab_name, row_count, col_count, values_grid, notes_grid")
              .eq("client_name", ctx.clientName)
              .eq("sheet_role", sheetRole)
              .in("tab_name", targetList),
            wantsAllProperties
              ? supabase
                .from("master_sheet_grids")
                .select("tab_name, row_count, col_count")
                .eq("client_name", ctx.clientName)
                .eq("sheet_role", sheetRole)
                .order("tab_name", { ascending: true })
              : Promise.resolve({ data: [] }),
          ]);
          const gridByTab = new Map();
          for (const r of gridRes.data || []) {
            r.values_grid = compactGrid2D(r.values_grid || []);
            r.formulas_grid = r.values_grid;
            gridByTab.set(r.tab_name, r);
          }
          if (wantsAllProperties && Array.isArray(metaRes.data) && metaRes.data.length > 0) {
            allTabs = metaRes.data.map((m) => gridByTab.get(m.tab_name) || { ...m, formulas_grid: [] });
          } else {
            allTabs = [...gridByTab.values()];
          }
        } else {
          const selectCols = includeGridData
            ? "tab_name, row_count, col_count, values_grid, notes_grid"
            : "tab_name, row_count, col_count";
          const { data: tabRows } = await supabase
            .from("master_sheet_grids")
            .select(selectCols)
            .eq("client_name", ctx.clientName)
            .eq("sheet_role", sheetRole)
            .order("tab_name", { ascending: true });
          allTabs = (tabRows || []).map((r) => ({ ...r, formulas_grid: r.values_grid }));
        }
      }

      if (sheetRole === "recon") {
        allTabs.sort((a, b) => {
          const aIsMonth = /^\d{4}$/.test(a.tab_name);
          const bIsMonth = /^\d{4}$/.test(b.tab_name);
          if (aIsMonth && bIsMonth) return b.tab_name.localeCompare(a.tab_name);
          if (aIsMonth !== bIsMonth) return aIsMonth ? -1 : 1;
          return a.tab_name.localeCompare(b.tab_name);
        });
      }
    }

    const sheetsPayload = allTabs.map((t, idx) => {
      const sId = hashTabNameToSheetId_(t.tab_name);
      const sheetObj = {
        properties: {
          sheetId: sId,
          title: t.tab_name,
          index: idx,
          gridProperties: {
            rowCount:
              t.row_count > 0
                ? Math.max(t.row_count, Array.isArray(t.values_grid) ? t.values_grid.length : 0)
                : Math.max(1000, Array.isArray(t.values_grid) ? t.values_grid.length : 0),
            columnCount: Math.max(50, t.col_count || 0),
          },
        },
      };

      if (sheetRole === "client" && (t.tab_name === "Confirmed" || t.tab_name === "Pipeline") && Array.isArray(t.values_grid)) {
        const derivedRowGroups = deriveVirtualSheetRowGroups_(t.tab_name, sId, t.values_grid, t.notes_grid);
        if (derivedRowGroups.length > 0) {
          sheetObj.rowGroups = derivedRowGroups;
        }
      }

      if (includeGridData) {
        const matchingRanges =
          requestedRanges.length > 0
            ? requestedRanges.map((r) => parseA1Range(r, t.tab_name)).filter((p) => p.tabName === t.tab_name)
            : [{ tabName: t.tab_name, startRow0: 0, endRow0: (t.row_count || 1) - 1, startCol0: 0, endCol0: (t.col_count || 1) - 1 }];

        if (matchingRanges.length > 0) {
          const fieldsStr = String(params.fields || "");
          const wantFormulas = !fieldsStr || fieldsStr.includes("userEnteredValue");
          const isNotesOnlyReq =
            fieldsStr.includes("note") &&
            !fieldsStr.includes("formattedValue") &&
            !fieldsStr.includes("effectiveValue") &&
            !fieldsStr.includes("userEnteredValue") &&
            !fieldsStr.includes("effectiveFormat");

          sheetObj.data = matchingRanges.map((mr) => {
            const mrStartR = mr.startRow0 ?? 0;
            const mrStartC = mr.startCol0 ?? 0;
            let maxNoteRowCount = 0;
            const noteMaxColCountByRow = new Map();
            if (t.notes_grid && typeof t.notes_grid === "object") {
              for (const nKey of Object.keys(t.notes_grid)) {
                if (nKey.startsWith("__") || !t.notes_grid[nKey]) continue;
                const colonIdx = nKey.indexOf(":");
                if (colonIdx <= 0) continue;
                const nr = parseInt(nKey.slice(0, colonIdx), 10);
                const nc = parseInt(nKey.slice(colonIdx + 1), 10);
                if (Number.isNaN(nr) || Number.isNaN(nc)) continue;
                if (
                  nr >= mrStartR &&
                  (mr.endRow0 == null || nr <= mr.endRow0) &&
                  nc >= mrStartC &&
                  (mr.endCol0 == null || nc <= mr.endCol0)
                ) {
                  const rOffset = nr - mrStartR;
                  const cCount = nc - mrStartC + 1;
                  if (rOffset + 1 > maxNoteRowCount) maxNoteRowCount = rOffset + 1;
                  if (cCount > (noteMaxColCountByRow.get(rOffset) || 0)) {
                    noteMaxColCountByRow.set(rOffset, cCount);
                  }
                }
              }
            }

            if (isNotesOnlyReq) {
              const rowData = [];
              for (let rOffset = 0; rOffset < maxNoteRowCount; rOffset++) {
                const colCount = noteMaxColCountByRow.get(rOffset) || 0;
                if (colCount === 0) {
                  rowData.push({ values: [] });
                  continue;
                }
                const absR = mrStartR + rOffset;
                const values = [];
                for (let cOffset = 0; cOffset < colCount; cOffset++) {
                  const absC = mrStartC + cOffset;
                  const noteStr = t.notes_grid?.[`${absR}:${absC}`] || "";
                  values.push(noteStr ? { note: noteStr } : {});
                }
                rowData.push({ values });
              }
              return {
                startRow: mrStartR,
                startColumn: mrStartC,
                rowData,
                ...(wantRowMetadata
                  ? {
                    rowMetadata: Array.from({ length: rowCount }, (_, rOff) => ({
                      hiddenByUser: Boolean(t.notes_grid?.__hidden_rows?.[String(mrStartR + rOff)]),
                    })),
                  }
                  : {}),
              };
            }

            const slicedVals = sliceGrid2D_(t.values_grid || [], mr);
            const slicedForms = wantFormulas ? sliceGrid2D_(t.formulas_grid || t.values_grid || [], mr) : [];
            const rowCount = Math.max(
              slicedVals.length,
              slicedForms.length,
              maxNoteRowCount,
              t.tab_name === "Cash" && mr.endRow0 != null ? Math.min(76, mr.endRow0 + 1) - mrStartR : 0
            );
            const rowData = [];
            for (let rOffset = 0; rOffset < rowCount; rOffset++) {
              const absR = mrStartR + rOffset;
              const rArr = slicedVals[rOffset] || [];
              const fArr = slicedForms[rOffset] || [];
              const colCount = Math.max(
                rArr.length,
                fArr.length,
                noteMaxColCountByRow.get(rOffset) || 0,
                t.tab_name === "Cash" && mr.endCol0 != null ? Math.min(37, mr.endCol0 + 1) - mrStartC : 0
              );
              const values = [];
              for (let cOffset = 0; cOffset < colCount; cOffset++) {
                const absC = (mr.startCol0 ?? 0) + cOffset;
                const cellVal = rArr[cOffset];
                const strVal = cellVal == null ? "" : String(cellVal);
                const dispVal = formatCellForDisplay(
                  sheetRole,
                  t.tab_name,
                  absR,
                  absC,
                  cellVal,
                  t.values_grid,
                  t.notes_grid
                );
                const formVal = fArr[cOffset] == null ? strVal : String(fArr[cOffset]);
                const numClean = typeof cellVal === "number" ? cellVal : parseFloat(strVal.replace(/[£$€,\s]/g, ""));
                const isNumeric =
                  typeof cellVal === "number" ||
                  (strVal !== "" && !isNaN(numClean) && /^[-+]?[£$€]?\s*[\d,]+(\.\d+)?%?$/.test(strVal.trim()));
                const noteKey = `${absR}:${absC}`;
                const noteStr = t.notes_grid?.[noteKey] || "";
                const baseEffFmt =
                  t.tab_name === "Cash"
                    ? getCashEffectiveFormat_(absR, absC)
                    : { backgroundColor: { red: 1, green: 1, blue: 1 } };
                const savedBg = t.notes_grid?.__bg_colors?.[`${absR}:${absC}`];
                const effFmt = savedBg ? { ...baseEffFmt, backgroundColor: savedBg } : baseEffFmt;
                const cellObj = {
                  effectiveValue: isNumeric ? { numberValue: numClean } : { stringValue: strVal },
                  userEnteredValue: formVal.startsWith("=")
                    ? { formulaValue: formVal }
                    : isNumeric
                      ? { numberValue: numClean }
                      : { stringValue: strVal },
                  note: noteStr,
                  effectiveFormat: effFmt,
                };
                if (dispVal !== "") {
                  cellObj.formattedValue = dispVal;
                }
                values.push(cellObj);
              }
              rowData.push({ values });
            }
            return {
              startRow: mr.startRow0 ?? 0,
              startColumn: mr.startCol0 ?? 0,
              rowData,
              ...(wantRowMetadata
                ? {
                  rowMetadata: Array.from({ length: rowCount }, (_, rOff) => ({
                    hiddenByUser: Boolean(t.notes_grid?.__hidden_rows?.[String((mr.startRow0 ?? 0) + rOff)]),
                  })),
                }
                : {}),
            };
          });
        }
      }
      return sheetObj;
    });

    if (targetTabNames && targetTabNames.size > 0) {
      const filteredSheets = sheetsPayload.filter((s) => targetTabNames.has(s.properties.title));
      return {
        status: 200,
        data: {
          spreadsheetId,
          properties: { title: `${ctx.clientName} (${sheetRole})` },
          sheets: filteredSheets.length > 0 ? filteredSheets : sheetsPayload,
        },
      };
    }

    return {
      status: 200,
      data: {
        spreadsheetId,
        properties: { title: `${ctx.clientName} (${sheetRole})` },
        sheets: sheetsPayload,
      },
    };
  }

  // 8. spreadsheets.batchUpdate (handles updateSheetProperties, updateCells, repeatCell backgroundColor, moveDimension, insertDimension, deleteDimension)
  if (namespace === "spreadsheets" && method === "batchUpdate") {
    const requests = params.requestBody?.requests || params.resource?.requests || [];
    const isBgRepeatCell_ = (req) => {
      const rng = req?.repeatCell?.range;
      if (!rng || !String(req?.repeatCell?.fields || "").includes("backgroundColor")) return false;
      const rCount = Math.max(
        0,
        Number(rng.endRowIndex ?? Number(rng.startRowIndex ?? 0) + 1) - Number(rng.startRowIndex ?? 0)
      );
      const cCount = Math.max(
        0,
        Number(rng.endColumnIndex ?? Number(rng.startColumnIndex ?? 0) + 1) - Number(rng.startColumnIndex ?? 0)
      );
      return rCount > 0 && cCount > 0 && rCount * cCount <= 20000;
    };
    const hasDataOrSheetUpdates = requests.some(
      (req) =>
        req.updateSheetProperties?.properties ||
        req.deleteSheet?.sheetId !== undefined ||
        req.updateCells?.range ||
        isBgRepeatCell_(req) ||
        (req.moveDimension?.source && req.moveDimension.source.dimension === "ROWS") ||
        (req.insertDimension?.range && req.insertDimension.range.dimension === "ROWS") ||
        (req.deleteDimension?.range && req.deleteDimension.range.dimension === "ROWS")
    );
    if (!hasDataOrSheetUpdates) {
      // Visual-only operations (row grouping, hiddenByUser, repeatCell formatting) require zero DB queries
      // and must NOT prematurely flush pending formula recomputes in the middle of a multi-step operation
      // unless explicitly requested via _flushPendingRecompute.
      if (sheetRole === "client" && ctx.sheetBridgeMode && ctx.sheetBridgeMode !== "off") {
        const hasRowGroupOrHideOps = requests.some(
          (req) =>
            req?.addDimensionGroup?.range?.dimension === "ROWS" ||
            req?.deleteDimensionGroup?.range?.dimension === "ROWS" ||
            req?.updateDimensionGroup?.dimensionGroup?.range?.dimension === "ROWS" ||
            (req?.updateDimensionProperties?.range?.dimension === "ROWS" &&
              String(req?.updateDimensionProperties?.fields || "").includes("hiddenByUser"))
        );
        if (hasRowGroupOrHideOps) {
          const visualMetaBySheetId = new Map(
            CORE_CLIENT_TABS.map((tn) => [hashTabNameToSheetId_(tn), { tab_name: tn }])
          );
          const visualTabs = new Set();
          for (const req of requests) {
            const sId =
              req?.addDimensionGroup?.range?.sheetId ??
              req?.deleteDimensionGroup?.range?.sheetId ??
              req?.updateDimensionGroup?.dimensionGroup?.range?.sheetId ??
              req?.updateDimensionProperties?.range?.sheetId ??
              null;
            const tn = sId !== null ? visualMetaBySheetId.get(sId)?.tab_name : null;
            if (tn) visualTabs.add(tn);
          }
          const cKeyLower = String(ctx.clientName || "").toLowerCase();
          for (const tn of visualTabs) {
            const memEntry = _gridMemoryCache.get(`${cKeyLower}::client::${tn}`);
            if (memEntry?.record) {
              memEntry.record.notes_grid = applyVisualGroupRequestsToNotesGrid_(
                tn,
                hashTabNameToSheetId_(tn),
                memEntry.record.values_grid,
                memEntry.record.notes_grid,
                requests
              );
            }
          }
          if (params._skipFormulaRecompute) {
            stageDeferredBridgeStructOps_(ctx.clientName, requests, visualMetaBySheetId, [...visualTabs]);
          } else {
            const { recordBridgeStructuralRequests, scheduleOutboundSheetBridgeSync } = await import(
              "./clientSheetBridgeService.js"
            );
            await recordBridgeStructuralRequests(ctx.clientName, requests, visualMetaBySheetId);
            if (visualTabs.size > 0) {
              scheduleOutboundSheetBridgeSync(ctx.clientName, [...visualTabs]);
            }
          }
        }
      }
      if (sheetRole === "client" && params._flushPendingRecompute) {
        const pendingSet = _pendingClientTabsByClient.get(String(ctx.clientName || "").toLowerCase());
        if (pendingSet && pendingSet.size > 0) {
          if (params._syncFormulaRecompute) {
            await recomputeClientFormulasAfterVirtualWrite_(ctx, [], rawSheetsApi);
          } else {
            await recomputeAndPersistImmediateClientTabs_(ctx, [], rawSheetsApi);
          }
        }
      }
      return {
        status: 200,
        data: { spreadsheetId, replies: requests.map(() => ({})) },
      };
    }

    let tabMetaRows = [];
    let usingBlueprintMeta = false;
    if (sheetRole === "client") {
      if (ctx.phase9CalcMode === "pure_relational") {
        tabMetaRows = CANONICAL_PURE_RELATIONAL_CLIENT_TABS.map((tName) => ({
          id: `rel-client:${tName}`,
          tab_name: tName,
          sheet_role: "client",
          isPureRelationalClient: true,
        }));
      } else if (ctx.clientComputeMode === "native") {
        const { data: bpRows } = await supabase
          .from("pulse_client_tab_blueprints")
          .select("id, tab_name")
          .eq("client_id", ctx.clientId)
          .order("tab_name", { ascending: true });
        if (Array.isArray(bpRows) && bpRows.length > 0) {
          tabMetaRows = bpRows.map((r) => ({ id: r.id, tab_name: r.tab_name, sheet_role: "client" }));
          usingBlueprintMeta = true;
        }
      }
      if (tabMetaRows.length === 0 && ctx.phase9CalcMode !== "pure_relational") {
        const { data: rows } = await supabase
          .from("master_sheet_grids")
          .select("id, tab_name, sheet_role")
          .eq("client_name", ctx.clientName)
          .or("sheet_role.eq.client,and(sheet_role.eq.master,tab_name.like.Client::%)")
          .order("tab_name", { ascending: true });
        const seen = new Set();
        for (const r of rows || []) {
          const cleanTab = r.tab_name.startsWith("Client::") ? r.tab_name.slice(8) : r.tab_name;
          if (seen.has(cleanTab)) continue;
          seen.add(cleanTab);
          tabMetaRows.push({ id: r.id, tab_name: cleanTab, sheet_role: "client" });
        }
      }
    } else if (sheetRole === "recon" && (ctx.reconReadMode === "relational" || ctx.syncOrchestratorMode === "native")) {
      const { isManagedReconTab, preloadClientRelationalReconBundle } = await import("./relationalReconService.js");
      const rBundle = await preloadClientRelationalReconBundle(ctx, { source: "db" });
      const reconTabNames = new Set(["KeyInfo", "PLAdds", "Data", "Template"]);
      for (const mKey of rBundle?.periodByMonth?.keys?.() || []) {
        reconTabNames.add(mKey);
      }
      for (const metaItem of Array.isArray(rBundle?.config?.tab_list) ? rBundle.config.tab_list : []) {
        const tn = typeof metaItem === "string" ? metaItem : metaItem?.tab_name;
        if (tn && isManagedReconTab(tn)) reconTabNames.add(tn);
      }
      tabMetaRows = [...reconTabNames].map((tn) => ({
        id: `rel-recon:${tn}`,
        tab_name: tn,
        sheet_role: "recon",
        isRelationalRecon: true,
      }));
      const stagePrefix = `${ctx.clientName.toLowerCase()}::recon::`;
      for (const [sKey, sRec] of _stagedCopiedTabsByClientRole.entries()) {
        if (sKey.startsWith(stagePrefix)) {
          tabMetaRows.push({
            id: `staged:${sRec.tab_name}`,
            tab_name: sRec.tab_name,
            sheet_role: "recon",
            isStagedTemp: true,
          });
        }
      }
    } else if (sheetRole === "master" && (ctx.masterComputeMode === "native" || ctx.syncOrchestratorMode === "native")) {
      const masterTabNames = [...new Set([...CORE_MASTER_TABS, "GasScriptProps", "GasExecLogs"])];
      tabMetaRows = masterTabNames.map((tn) => ({
        id: `rel-master:${tn}`,
        tab_name: tn,
        sheet_role: "master",
        isRelationalMaster: true,
      }));
    } else {
      const { data: rows } = await supabase
        .from("master_sheet_grids")
        .select("id, tab_name, sheet_role")
        .eq("client_name", ctx.clientName)
        .eq("sheet_role", sheetRole)
        .order("tab_name", { ascending: true });
      tabMetaRows = rows || [];
    }

    const metaBySheetId = new Map();
    const metaByTabName = new Map();
    tabMetaRows.forEach((t) => {
      metaBySheetId.set(hashTabNameToSheetId_(t.tab_name), t);
      metaByTabName.set(t.tab_name, t);
    });
    const renamePrefix = `${ctx.clientName.toLowerCase()}::${sheetRole}::`;
    for (const [aliasKey, newTabName] of _renamedVirtualSheetIds.entries()) {
      if (!aliasKey.startsWith(renamePrefix)) continue;
      const oldSheetId = Number(aliasKey.slice(renamePrefix.length));
      const matchedMeta = metaByTabName.get(newTabName);
      if (matchedMeta && Number.isFinite(oldSheetId) && !metaBySheetId.has(oldSheetId)) {
        metaBySheetId.set(oldSheetId, matchedMeta);
      }
    }

    const loadedTargetBySheetId = new Map();
    const getTargetTabRecord = async (sId) => {
      if (loadedTargetBySheetId.has(sId)) return loadedTargetBySheetId.get(sId);
      const meta = metaBySheetId.get(sId);
      if (!meta) return null;
      const stageKey = `${ctx.clientName.toLowerCase()}::${sheetRole}::${meta.tab_name}`;
      const staged = _stagedCopiedTabsByClientRole.get(stageKey);
      const rec = staged
        ? { ...staged, tab_name: meta.tab_name }
        : await getVirtualTabGridForWrite_(ctx, sheetRole, meta.tab_name, rawSheetsApi);
      rec.id = meta.id;
      rec.tab_name = meta.tab_name;
      loadedTargetBySheetId.set(sId, rec);
      return rec;
    };

    const dirtyTargets = new Map();
    const valueChangedClientTabs = new Set();
    const noteOnlyClientTabs = new Set();
    const clearedNotesClientTabs = new Set();
    const renamedReconTabs = new Set();
    const deletedReconTabs = new Set();

    for (const req of requests) {
      if (req.updateSheetProperties?.properties) {
        const props = req.updateSheetProperties.properties;
        const meta = metaBySheetId.get(props.sheetId);
        if (meta && props.title && props.title !== meta.tab_name) {
          const oldTabName = meta.tab_name;
          if (meta.isStagedTemp || meta.isRelationalRecon || meta.isRelationalMaster || meta.isPureRelationalClient) {
            const oldStageKey = `${ctx.clientName.toLowerCase()}::${sheetRole}::${oldTabName}`;
            const prevRec = await getTargetTabRecord(props.sheetId);
            _stagedCopiedTabsByClientRole.delete(oldStageKey);
            meta.tab_name = props.title;
            meta.isStagedTemp = false;
            if (prevRec) {
              prevRec.tab_name = props.title;
              dirtyTargets.set(props.title, prevRec);
            }
          } else {
            await supabase
              .from(usingBlueprintMeta ? "pulse_client_tab_blueprints" : "master_sheet_grids")
              .update({ tab_name: props.title })
              .eq("id", meta.id);
            meta.tab_name = props.title;
          }
          if (_renamedVirtualSheetIds.size > 500) _renamedVirtualSheetIds.clear();
          _renamedVirtualSheetIds.set(`${renamePrefix}${props.sheetId}`, props.title);
          metaBySheetId.set(hashTabNameToSheetId_(props.title), meta);
          if (sheetRole === "recon") {
            if (/^\d{4}$/.test(String(oldTabName || "").trim())) {
              deletedReconTabs.add(oldTabName);
            }
            renamedReconTabs.add(props.title);
          }
        }
      } else if (req.deleteSheet?.sheetId !== undefined) {
        const meta = metaBySheetId.get(req.deleteSheet.sheetId);
        if (meta) {
          if (meta.isStagedTemp) {
            _stagedCopiedTabsByClientRole.delete(`${ctx.clientName.toLowerCase()}::${sheetRole}::${meta.tab_name}`);
          } else if (!meta.isRelationalRecon && !meta.isRelationalMaster && !meta.isPureRelationalClient) {
            await supabase
              .from(usingBlueprintMeta ? "pulse_client_tab_blueprints" : "master_sheet_grids")
              .delete()
              .eq("id", meta.id);
          }
          _renamedVirtualSheetIds.delete(`${renamePrefix}${req.deleteSheet.sheetId}`);
          metaBySheetId.delete(req.deleteSheet.sheetId);
          dirtyTargets.delete(meta.tab_name);
          if (sheetRole === "recon") {
            deletedReconTabs.add(meta.tab_name);
            renamedReconTabs.add("PLAdds");
          }
        }
      } else if (isBgRepeatCell_(req)) {
        const rng = req.repeatCell.range;
        const target = await getTargetTabRecord(rng.sheetId);
        if (target) {
          const sR = Math.max(0, Number(rng.startRowIndex ?? 0));
          const eR = Math.max(sR + 1, Number(rng.endRowIndex ?? sR + 1));
          const sC = Math.max(0, Number(rng.startColumnIndex ?? 0));
          const eC = Math.max(sC + 1, Number(rng.endColumnIndex ?? sC + 1));
          const nextNotes = { ...(target.notes_grid || {}) };
          const bgColors = { ...(nextNotes.__bg_colors || {}) };
          const bg =
            req.repeatCell?.cell?.userEnteredFormat?.backgroundColor ||
            req.repeatCell?.cell?.effectiveFormat?.backgroundColor ||
            null;
          const isWhiteReset =
            bg &&
            Number(bg.red ?? 0) >= 0.99 &&
            Number(bg.green ?? 0) >= 0.99 &&
            Number(bg.blue ?? 0) >= 0.99;
          for (let r = sR; r < eR; r++) {
            for (let c = sC; c < eC; c++) {
              const key = `${r}:${c}`;
              if (bg && !isWhiteReset) bgColors[key] = bg;
              else delete bgColors[key];
            }
          }
          nextNotes.__bg_colors = bgColors;
          target.notes_grid = nextNotes;
          dirtyTargets.set(target.tab_name, target);
          if (sheetRole === "client") {
            if (target.tab_name === "Outgoings") {
              valueChangedClientTabs.add(target.tab_name);
            } else {
              noteOnlyClientTabs.add(target.tab_name);
            }
          }
        }
      } else if (req.updateCells?.range) {
        const rng = req.updateCells.range;
        const target = await getTargetTabRecord(rng.sheetId);
        if (target && Array.isArray(req.updateCells.rows)) {
          const fieldsStr = String(req.updateCells.fields || "");
          const isNoteOnly = fieldsStr.includes("note") && !fieldsStr.includes("userEnteredValue");
          const nextNotes = { ...(target.notes_grid || {}) };
          const sR = rng.startRowIndex ?? 0;
          const sC = rng.startColumnIndex ?? 0;

          req.updateCells.rows.forEach((r, rOff) => {
            (r.values || []).forEach((v, cOff) => {
              if (v.note !== undefined) {
                const key = `${sR + rOff}:${sC + cOff}`;
                if (v.note) nextNotes[key] = String(v.note);
                else {
                  delete nextNotes[key];
                  if (sheetRole === "client") clearedNotesClientTabs.add(target.tab_name);
                }
              }
            });
          });

          if (isNoteOnly) {
            target.notes_grid = nextNotes;
            dirtyTargets.set(target.tab_name, target);
            if (sheetRole === "client") {
              if (target.tab_name === "Outgoings") {
                valueChangedClientTabs.add(target.tab_name);
              } else {
                noteOnlyClientTabs.add(target.tab_name);
              }
            }
          } else {
            const incoming = req.updateCells.rows.map((r) =>
              (r.values || []).map((v) => {
                const uev = v.userEnteredValue || {};
                return uev.stringValue ?? uev.numberValue ?? uev.boolValue ?? uev.formulaValue ?? "";
              })
            );
            const parsed = {
              tabName: target.tab_name,
              startRow0: sR,
              startCol0: sC,
            };
            const nextVals = applyWriteToGrid2D_(target.values_grid || [], parsed, incoming, {
              sheetRole,
              tabName: target.tab_name,
              notesGrid: nextNotes,
              isFormulaGrid: false,
            });
            const nextForms = applyWriteToGrid2D_(target.formulas_grid || target.values_grid || [], parsed, incoming, {
              sheetRole,
              tabName: target.tab_name,
              notesGrid: nextNotes,
              isFormulaGrid: true,
            });
            target.values_grid = nextVals;
            target.formulas_grid = nextForms;
            target.notes_grid = nextNotes;
            dirtyTargets.set(target.tab_name, target);
            if (sheetRole === "client") valueChangedClientTabs.add(target.tab_name);
          }
        }
      } else if (req.moveDimension?.source && req.moveDimension.source.dimension === "ROWS") {
        const src = req.moveDimension.source;
        const target = await getTargetTabRecord(src.sheetId);
        if (target) {
          const s = Math.max(0, Number(src.startIndex ?? 0));
          const e = Math.max(s, Number(src.endIndex ?? s + 1));
          const count = e - s;
          const d = Math.max(0, Number(req.moveDimension.destinationIndex ?? 0));
          const nextVals = (target.values_grid || []).map((r) => (Array.isArray(r) ? [...r] : []));
          const nextForms = (target.formulas_grid || target.values_grid || []).map((r, r0) => ({
            oldR1: r0 + 1,
            cells: Array.isArray(r) ? [...r] : [],
          }));
          const minLen = Math.max(s + count, d);
          if (count > 0 && d !== s && minLen <= 50000) {
            while (nextVals.length < minLen) nextVals.push([]);
            while (nextForms.length < minLen) nextForms.push({ oldR1: nextForms.length + 1, cells: [] });
            const movedV = nextVals.splice(s, count);
            const movedF = nextForms.splice(s, count);
            const insertAt = d <= s ? d : Math.max(0, d - count);
            nextVals.splice(insertAt, 0, ...movedV);
            nextForms.splice(insertAt, 0, ...movedF);
            const oldRow1ToNewRow1 = new Map();
            nextForms.forEach((fObj, newR0) => {
              oldRow1ToNewRow1.set(fObj.oldR1, newR0 + 1);
            });
            const finalForms = nextForms.map((fObj) =>
              fObj.cells.map((cell) =>
                typeof cell === "string" && cell.startsWith("=")
                  ? cell.replace(SAME_SHEET_FORMULA_REF_RE_, (match, crossSheetRef, colPart, dollarRow, rowStr) => {
                    if (crossSheetRef || !colPart || /^PL$/i.test(colPart)) return match;
                    const oldR1 = parseInt(rowStr, 10);
                    const mappedR1 = oldRow1ToNewRow1.get(oldR1);
                    return mappedR1 && mappedR1 !== oldR1 ? `${colPart}${dollarRow}${mappedR1}` : match;
                  })
                  : cell
              )
            );
            target.values_grid = nextVals;
            target.formulas_grid = finalForms;
            target.notes_grid = remapNotesGridRows_(target.notes_grid, (oldR0) => {
              if (oldR0 >= s && oldR0 < s + count) return insertAt + (oldR0 - s);
              if (s < insertAt && oldR0 >= s + count && oldR0 < insertAt + count) return oldR0 - count;
              if (insertAt < s && oldR0 >= insertAt && oldR0 < s) return oldR0 + count;
              return oldR0;
            });
            dirtyTargets.set(target.tab_name, target);
            if (sheetRole === "client") valueChangedClientTabs.add(target.tab_name);
          }
        }
      } else if (req.insertDimension?.range && req.insertDimension.range.dimension === "ROWS") {
        const rng = req.insertDimension.range;
        const target = await getTargetTabRecord(rng.sheetId);
        if (target) {
          const s = Math.max(0, Number(rng.startIndex ?? 0));
          const e = Math.max(s, Number(rng.endIndex ?? s + 1));
          const count = e - s;
          if (count > 0) {
            if (s > 50000 || s + count > 50000 || (target.values_grid || []).length + count > 50000) {
              throw new Error(`insertDimension exceeds maximum virtual sheet row limit (50000)`);
            }
            const nextVals = (target.values_grid || []).map((r) => (Array.isArray(r) ? [...r] : []));
            const nextForms = (target.formulas_grid || target.values_grid || []).map((r, r0) => ({
              oldR1: r0 + 1,
              cells: Array.isArray(r) ? [...r] : [],
            }));
            while (nextVals.length < s) nextVals.push([]);
            while (nextForms.length < s) nextForms.push({ oldR1: nextForms.length + 1, cells: [] });

            const inherit = Boolean(req.insertDimension.inheritFromBefore) && s > 0;
            const rawDonorCells = inherit && nextForms[s - 1] ? nextForms[s - 1].cells : [];
            const rowBelowCells = inherit && nextForms[s] ? nextForms[s].cells : [];
            const tplFormCells = inherit
              ? rawDonorCells.map((c, colIdx) => {
                if (typeof c !== "string" || !c.startsWith("=")) return "";
                // Skip Row-2 vertical spill anchors when Row 3 does not hold a formula in that column
                if (s === 2 && !(typeof rowBelowCells[colIdx] === "string" && rowBelowCells[colIdx].startsWith("="))) {
                  return "";
                }
                return c;
              })
              : [];

            const insertedV = Array.from({ length: count }, () => []);
            const insertedF = Array.from({ length: count }, (_, k) => ({
              isInserted: true,
              cells: tplFormCells.map((cell) => {
                if (typeof cell !== "string" || !cell.startsWith("=")) return "";
                const withShiftedBelow = shiftRelativeRowsAboveThreshold_(cell, s + 1, count);
                // Shift inherited relative refs <= s by +(k + 1) without double-shifting refs that were >= s + 1 or cross-sheet refs
                return withShiftedBelow.replace(SAME_SHEET_FORMULA_REF_RE_, (match, crossSheetRef, colPart, dollarRow, rowStr) => {
                  if (crossSheetRef || !colPart || dollarRow === "$" || /^PL$/i.test(colPart)) return match;
                  const rNum = parseInt(rowStr, 10);
                  if (rNum > s) return match;
                  return `${colPart}${Math.max(1, rNum + k + 1)}`;
                });
              }),
            }));
            nextVals.splice(s, 0, ...insertedV);
            nextForms.splice(s, 0, ...insertedF);

            const finalForms = nextForms.map((fObj) => {
              if (fObj.isInserted) return fObj.cells;
              return fObj.cells.map((cell) => shiftRelativeRowsAboveThreshold_(cell, s + 1, count));
            });
            target.values_grid = nextVals;
            target.formulas_grid = finalForms;
            target.notes_grid = remapNotesGridRows_(target.notes_grid, (oldR0) =>
              oldR0 >= s ? oldR0 + count : oldR0
            );
            dirtyTargets.set(target.tab_name, target);
            if (sheetRole === "client") valueChangedClientTabs.add(target.tab_name);
          }
        }
      } else if (req.deleteDimension?.range && req.deleteDimension.range.dimension === "ROWS") {
        const rng = req.deleteDimension.range;
        const target = await getTargetTabRecord(rng.sheetId);
        if (target) {
          const s = Math.max(0, Number(rng.startIndex ?? 0));
          const e = Math.max(s, Number(rng.endIndex ?? s + 1));
          const count = e - s;
          const nextVals = (target.values_grid || []).map((r) => (Array.isArray(r) ? [...r] : []));
          const nextForms = (target.formulas_grid || target.values_grid || []).map((r, r0) => ({
            oldR1: r0 + 1,
            cells: Array.isArray(r) ? [...r] : [],
          }));
          if (count > 0 && s < nextVals.length) {
            nextVals.splice(s, count);
            nextForms.splice(s, count);
            const finalForms = nextForms.map((fObj) =>
              fObj.cells.map((cell) => shiftRelativeRowsAboveThreshold_(cell, e + 1, -count))
            );
            target.values_grid = nextVals;
            target.formulas_grid = finalForms;
            target.notes_grid = remapNotesGridRows_(target.notes_grid, (oldR0) => {
              if (oldR0 >= s && oldR0 < s + count) return -1;
              if (oldR0 >= s + count) return oldR0 - count;
              return oldR0;
            });
            dirtyTargets.set(target.tab_name, target);
            if (sheetRole === "client") valueChangedClientTabs.add(target.tab_name);
          }
        }
      } else if (
        req.addDimensionGroup?.range?.dimension === "ROWS" ||
        req.deleteDimensionGroup?.range?.dimension === "ROWS" ||
        req.updateDimensionGroup?.dimensionGroup?.range?.dimension === "ROWS" ||
        (req.updateDimensionProperties?.range?.dimension === "ROWS" &&
          String(req.updateDimensionProperties.fields || "").includes("hiddenByUser"))
      ) {
        const sId =
          req.addDimensionGroup?.range?.sheetId ??
          req.deleteDimensionGroup?.range?.sheetId ??
          req.updateDimensionGroup?.dimensionGroup?.range?.sheetId ??
          req.updateDimensionProperties?.range?.sheetId ??
          null;
        const target = sId !== null ? await getTargetTabRecord(sId) : null;
        if (target) {
          target.notes_grid = applyVisualGroupRequestsToNotesGrid_(
            target.tab_name,
            sId,
            target.values_grid,
            target.notes_grid,
            [req]
          );
          dirtyTargets.set(target.tab_name, target);
        }
      }
    }

    const pendingClientSet = _pendingClientTabsByClient.get(String(ctx.clientName || "").toLowerCase());
    const willRunClientFormulaRecompute =
      sheetRole === "client" &&
      !params._skipFormulaRecompute &&
      (valueChangedClientTabs.size > 0 || (pendingClientSet && pendingClientSet.size > 0));

    const inlineStructReconTabs = new Set();
    for (const [tabName, target] of dirtyTargets.entries()) {
      bumpTabWriteRevision_(ctx.clientName, sheetRole, tabName);
      const isDeferredClientSave =
        sheetRole === "client" &&
        !["Sessions", "AppLog", "Welcome"].includes(tabName) &&
        (Boolean(params._skipFormulaRecompute) || willRunClientFormulaRecompute);
      const didInline = await saveVirtualTabGrid_(
        ctx,
        sheetRole,
        tabName,
        target.values_grid || [],
        target.formulas_grid || [],
        target.notes_grid || {},
        { memoryOnly: isDeferredClientSave, allowClearAllNotes: clearedNotesClientTabs.has(tabName) }
      );
      if (sheetRole === "recon" && didInline) {
        inlineStructReconTabs.add(tabName);
      }
    }

    if (sheetRole === "client") {
      if (params._skipFormulaRecompute) {
        if (valueChangedClientTabs.size > 0 || dirtyTargets.size > 0) {
          queuePendingClientTabs_(ctx, [...valueChangedClientTabs, ...dirtyTargets.keys()], {
            isSkippedStep: true,
            notesChangedTabs: [...dirtyTargets.keys()],
            allowClearAllNotesTabs: [...clearedNotesClientTabs],
          });
        }
      } else if (willRunClientFormulaRecompute) {
        if (params._syncFormulaRecompute) {
          if (clearedNotesClientTabs.size > 0) {
            queuePendingClientTabs_(ctx, [], { allowClearAllNotesTabs: [...clearedNotesClientTabs] });
          }
          await recomputeClientFormulasAfterVirtualWrite_(
            ctx,
            [...valueChangedClientTabs, ...dirtyTargets.keys()],
            rawSheetsApi
          );
        } else {
          await recomputeAndPersistImmediateClientTabs_(
            ctx,
            [...valueChangedClientTabs, ...dirtyTargets.keys()],
            rawSheetsApi,
            {
              notesChangedTabs: new Set(dirtyTargets.keys()),
              allowClearAllNotesTabs: clearedNotesClientTabs,
              deferBackgroundRecompute: Boolean(params._deferBackgroundRecompute),
            }
          );
        }
      } else if (noteOnlyClientTabs.size > 0) {
        const noteTabsArr = [...noteOnlyClientTabs];
        const noteGrids = {};
        for (const [tName, rec] of dirtyTargets.entries()) {
          noteGrids[tName] = {
            values: rec.values_grid || [],
            formulas: rec.formulas_grid || [],
            notes: rec.notes_grid || {},
          };
        }
        await syncPhase2RelationalJobsIfEnabled_(ctx, noteTabsArr, noteGrids);
        await syncPhase3OperatingInputsIfEnabled_(ctx, noteTabsArr, noteGrids, {
          allowClearAllNotes: noteTabsArr.some((t) => clearedNotesClientTabs.has(t)),
        });
        await syncPhase5FinancialsIfEnabled_(ctx, noteTabsArr, noteGrids);
        syncStructuredClientTablesFromGrids_(ctx, noteGrids, noteTabsArr).catch((e) =>
          console.warn("[masterEngineService] Stage 4 relational note sync warning:", e.message)
        );
      }

      if (ctx.sheetBridgeMode && ctx.sheetBridgeMode !== "off") {
        if (params._skipFormulaRecompute) {
          stageDeferredBridgeStructOps_(ctx.clientName, requests, metaBySheetId, [...dirtyTargets.keys()]);
        } else {
          const { recordBridgeStructuralRequests, scheduleOutboundSheetBridgeSync } = await import(
            "./clientSheetBridgeService.js"
          );
          await recordBridgeStructuralRequests(ctx.clientName, requests, metaBySheetId);
          if (dirtyTargets.size > 0) {
            scheduleOutboundSheetBridgeSync(ctx.clientName, [...dirtyTargets.keys()]);
          }
        }
      }
    } else if (sheetRole === "master") {
      const touchedMasterTabs = [...dirtyTargets.keys()];
      if (touchedMasterTabs.length > 0) {
        if (!params._skipMasterFormulaRecompute) {
          await recomputeMasterFormulasAfterVirtualWrite_(ctx, touchedMasterTabs, rawSheetsApi).catch((e) =>
            console.warn("[masterEngineService] Master formula recompute after batchUpdate warning:", e.message)
          );
        }
        await syncPhase4MasterIngestionIfEnabled_(ctx, touchedMasterTabs);
      }
    } else if (sheetRole === "recon") {
      const touchedReconTabs = [...new Set([...dirtyTargets.keys(), ...renamedReconTabs])].filter(
        (t) => !inlineStructReconTabs.has(t)
      );
      if (touchedReconTabs.length > 0 || deletedReconTabs.size > 0) {
        await syncPhase4ReconIfEnabled_(ctx, touchedReconTabs, {
          deletedMonthKeys: [...deletedReconTabs],
        });
        if (ctx.masterComputeMode === "native") {
          import("./nativeMasterComparisonService.js")
            .then(({ invalidateClientNativeMasterCompCache }) => invalidateClientNativeMasterCompCache(ctx.clientName))
            .catch(() => { });
        }
      }
    }

    return {
      status: 200,
      data: { spreadsheetId, replies: requests.map(() => ({})) },
    };
  }

  // 9. spreadsheets.sheets.copyTo (used by reconTabService when duplicating Template -> YYMM)
  if (namespace === "sheets" && method === "copyTo") {
    let sourceTabName = "Template";
    let knownTabNames = [];
    if (sheetRole === "recon" && (ctx.reconReadMode === "relational" || ctx.syncOrchestratorMode === "native")) {
      try {
        const { preloadClientRelationalReconBundle } = await import("./relationalReconService.js");
        const rBundle = await preloadClientRelationalReconBundle(ctx, { source: "db" });
        knownTabNames = [...new Set(["KeyInfo", "PLAdds", "Data", "Template", ...Array.from(rBundle?.periodByMonth?.keys?.() || [])])];
      } catch { }
    } else if (supabase) {
      const { data: metaTabs } = await supabase
        .from("master_sheet_grids")
        .select("tab_name")
        .eq("client_name", ctx.clientName)
        .eq("sheet_role", sheetRole)
        .order("tab_name", { ascending: true });
      knownTabNames = (metaTabs || []).map((t) => t.tab_name).filter(Boolean);
    }
    if (params.sheetId !== undefined && params.sheetId !== null) {
      const matched = knownTabNames.find((tn) => hashTabNameToSheetId_(tn) === Number(params.sheetId));
      if (matched) sourceTabName = matched;
    }
    const sourceRec = await getOrLoadVirtualTabGrid_(ctx, sheetRole, sourceTabName, rawSheetsApi);
    const tempTitle = `Copy of ${sourceTabName} ${Date.now().toString().slice(-4)}`;
    if (ctx.gridStorageRetired || (sheetRole === "recon" && ctx.syncOrchestratorMode === "native")) {
      const stageKey = `${ctx.clientName.toLowerCase()}::${sheetRole}::${tempTitle}`;
      _stagedCopiedTabsByClientRole.set(stageKey, {
        client_id: ctx.clientId,
        client_name: ctx.clientName,
        sheet_role: sheetRole,
        tab_name: tempTitle,
        values_grid: (sourceRec.values_grid || []).map((r) => (Array.isArray(r) ? [...r] : [])),
        formulas_grid: (sourceRec.formulas_grid || sourceRec.values_grid || []).map((r) => (Array.isArray(r) ? [...r] : [])),
        notes_grid: sourceRec.notes_grid && typeof sourceRec.notes_grid === "object" ? { ...sourceRec.notes_grid } : {},
      });
    } else {
      await saveVirtualTabGrid_(
        ctx,
        sheetRole,
        tempTitle,
        sourceRec.values_grid || [],
        sourceRec.formulas_grid || [],
        sourceRec.notes_grid || {}
      );
      if (supabase) {
        const { data: tabRows } = await supabase
          .from("master_sheet_grids")
          .select("tab_name")
          .eq("client_name", ctx.clientName)
          .eq("sheet_role", sheetRole)
          .order("tab_name", { ascending: true });
        knownTabNames = (tabRows || []).map((t) => t.tab_name).filter(Boolean);
      }
    }
    const idx = knownTabNames.findIndex((t) => t === tempTitle);
    const newSheetId = hashTabNameToSheetId_(tempTitle);
    return {
      status: 200,
      data: {
        sheetId: newSheetId,
        title: tempTitle,
        index: idx >= 0 ? idx : 0,
      },
    };
  }

  return { status: 200, data: {} };
}
