import {
  resetOfflineHarness,
  getBlockedFetchCalls,
} from "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {
  makeSyntheticUuid,
  makeClientRowRecord,
  makeConfirmedHeaders,
  makePopulatedJobRow,
  buildBloated5012TenantFixture,
  makeFormatV2Snapshot,
} from "./fixtures/format-v2-snapshots.mjs";

const {
  compactClientTabForStorage_,
  expandClientTabFromStorage_,
  handleVirtualSheetsCall,
  flushPendingClientImmediatePersists,
  flushImmediateAndScheduleBackgroundClientRecomputes,
  flushPendingClientRecomputes,
  commitDirectRelationalProjectionToEngine_,
  invalidateMasterEngineCache,
  resolveSupabaseSheetContext,
  getTabWriteRevision_,
  resolvePhase2SyncTabsForRecomputePass_,
} = await import("../../services/masterEngineService.js");
const { importPayrollMonthDirect } = await import("../../services/relationalViewsService.js");
const { saveEmployeeDataDirect, deleteJobDirect } = await import("../../services/relationalWorkspaceService.js");
const { flushClientNativeTabs, NativeGridTab } = await import("../../services/nativeGridWorkspace.js");
const { invalidateClientNativeCalcCache } = await import("../../services/nativeClientCalcService.js");
const nativeMasterCompMod = await import("../../services/nativeMasterComparisonService.js");
const {
  MASTER_COMP_TYPE_BY_TAB,
  loadPersistedOrEvaluateMasterComparisonTab,
  invalidateClientNativeMasterCompCache,
} = nativeMasterCompMod;
const { restoreClientSnapshot } = await import("../../services/supabaseBackupService.js");
const {
  memoryCache,
  del2TierCache,
  invalidatePmaClientCache,
  resolvePortalCache,
} = await import("../../services/cacheService.js");

function makeVirtualSheetsProxy(ctx, rawSheets) {
  return {
    spreadsheets: {
      values: {
        batchUpdate: (params) =>
          handleVirtualSheetsCall({ namespace: "values", method: "batchUpdate", params, ctx, rawSheetsApi: rawSheets }),
        batchClear: (params) =>
          handleVirtualSheetsCall({ namespace: "values", method: "batchClear", params, ctx, rawSheetsApi: rawSheets }),
        update: (params) =>
          handleVirtualSheetsCall({ namespace: "values", method: "update", params, ctx, rawSheetsApi: rawSheets }),
        append: (params) =>
          handleVirtualSheetsCall({ namespace: "values", method: "append", params, ctx, rawSheetsApi: rawSheets }),
      },
      batchUpdate: (params) =>
        handleVirtualSheetsCall({ namespace: "spreadsheets", method: "batchUpdate", params, ctx, rawSheetsApi: rawSheets }),
      get: (params) =>
        handleVirtualSheetsCall({ namespace: "spreadsheets", method: "get", params, ctx, rawSheetsApi: rawSheets }),
    },
  };
}

function makeConfirmedBlueprint(clientId, clientName, rowCount = 10) {
  const vals = [makeConfirmedHeaders(50), new Array(50).fill("")];
  const forms = [new Array(50).fill(""), new Array(50).fill("")];
  for (let r = 2; r < rowCount; r++) {
    const p = makePopulatedJobRow(r + 1, {
      client: `Client ${r}`,
      jobName: `Job ${r}`,
      colCount: 50,
    });
    vals.push(p.vals);
    forms.push(p.forms);
  }
  return {
    client_id: clientId,
    client_name: clientName,
    tab_name: "Confirmed",
    row_count: rowCount,
    col_count: 50,
    base_values_grid: vals,
    formulas_blueprint: forms,
    notes_meta: {},
    blueprint_format_version: 2,
    updated_at: "2026-12-01T00:00:00.000Z",
  };
}

test("F1.1 (Guarded): drainAndRecordDeferredBridgeStructOps_ preserves staged structural ops on baseline persistence failure and persists on retry", async () => {
  const clientName = "Client Cat1 F11";
  const clientId = makeSyntheticUuid(1101);
  const clientSheetId = "sheet-cat1-f11-client";
  const masterSheetId = "sheet-cat1-f11-master";

  const { supabase, rawSheets } = resetOfflineHarness({
    supabaseSeed: {
      clients: [
        makeClientRowRecord({
          clientId,
          clientName,
          clientSheetId,
          masterSheetId,
          modes: { sheet_bridge_mode: "live" },
        }),
      ],
      pulse_client_tab_blueprints: [makeConfirmedBlueprint(clientId, clientName, 8)],
      pulse_sheet_bridge_baselines: [
        {
          client_id: clientId,
          client_name: clientName,
          drive_version: "1",
          note_bounds_version: 2,
          tabs: {},
          updated_at: "2026-12-01T00:00:00.000Z",
        },
      ],
    },
  });
  invalidateMasterEngineCache();
  invalidateClientNativeCalcCache();

  const ctx = await resolveSupabaseSheetContext({ clientName, spreadsheetId: clientSheetId });
  assert.equal(ctx.clientMode, "supabase");
  assert.equal(ctx.sheetBridgeMode, "live");

  const metaRes = await handleVirtualSheetsCall({
    namespace: "spreadsheets",
    method: "get",
    ctx,
    rawSheetsApi: rawSheets,
    params: { spreadsheetId: clientSheetId, fields: "sheets(properties)" },
  });
  const confGid = metaRes.data.sheets.find((s) => s.properties.title === "Confirmed")?.properties?.sheetId;
  assert.ok(Number.isInteger(confGid));

  // Step 1: Execute structural insertDimension with _skipFormulaRecompute: true (stages in _deferredBridgeStructOpsByClient)
  const batchRes = await handleVirtualSheetsCall({
    namespace: "spreadsheets",
    method: "batchUpdate",
    ctx,
    rawSheetsApi: rawSheets,
    params: {
      spreadsheetId: clientSheetId,
      _skipFormulaRecompute: true,
      requestBody: {
        requests: [
          {
            insertDimension: {
              range: { sheetId: confGid, dimension: "ROWS", startIndex: 3, endIndex: 4 },
              inheritFromBefore: true,
            },
          },
        ],
      },
    },
  });
  assert.equal(batchRes.status, 200);

  // Step 2: Inject persistent transient failure across withSupabaseBaselineRetry_ attempts
  supabase.__failNext({
    table: "pulse_sheet_bridge_baselines",
    op: "upsert",
    remaining: 5,
    error: new Error("Simulated transient baseline write failure"),
  });

  await assert.rejects(
    () => flushPendingClientImmediatePersists(rawSheets, clientName),
    /Simulated transient baseline write failure/
  );
  supabase.__clearFailures();

  // Step 3: Retry flush after DB recovers — staged op was NOT spliced before failure and is durably persisted!
  await flushPendingClientImmediatePersists(rawSheets, clientName);

  const baselines = supabase.__getRows("pulse_sheet_bridge_baselines");
  const pendingOps = baselines[0]?.tabs?.__pending_structural_ops || [];
  assert.equal(pendingOps.length, 1, "F1.1: Staged structural op survived transient baseline write failure and persisted on retry");
  assert.equal(getBlockedFetchCalls().length, 0);
});

test("F1.2 (Guarded): values.append and flushClientNativeTabs(skipRecompute:false) propagate DB write errors", async () => {
  const clientName = "Client Cat1 F12";
  const clientId = makeSyntheticUuid(1102);
  const clientSheetId = "sheet-cat1-f12-client";
  const masterSheetId = "sheet-cat1-f12-master";

  const { supabase, rawSheets } = resetOfflineHarness({
    supabaseSeed: {
      clients: [
        makeClientRowRecord({
          clientId,
          clientName,
          clientSheetId,
          masterSheetId,
          modes: { sheet_bridge_mode: "off" },
        }),
      ],
      pulse_client_tab_blueprints: [makeConfirmedBlueprint(clientId, clientName, 6)],
    },
  });
  invalidateMasterEngineCache();
  invalidateClientNativeCalcCache();

  const ctx = await resolveSupabaseSheetContext({ clientName, spreadsheetId: clientSheetId });

  // Part A: values.append now propagates immediate DB persistence failure
  supabase.__failNext({
    table: "pulse_client_tab_blueprints",
    op: "upsert",
    error: "Simulated blueprint upsert outage",
  });
  await assert.rejects(
    () =>
      handleVirtualSheetsCall({
        namespace: "values",
        method: "append",
        ctx,
        rawSheetsApi: rawSheets,
        params: {
          spreadsheetId: clientSheetId,
          range: "Confirmed!A1",
          requestBody: { values: [["New Append Client", "Appended Job"]] },
        },
      }),
    /Simulated blueprint upsert outage/
  );

  // Part B: flushClientNativeTabs with skipRecompute=false propagates DB failure via throwOnError=true
  const clientName2 = "Client Cat1 F12b";
  const clientId2 = makeSyntheticUuid(1103);
  const clientSheetId2 = "sheet-cat1-f12b-client";
  const budGrid = Array.from({ length: 10 }, () => new Array(15).fill(""));
  const { supabase: sb2, rawSheets: rs2 } = resetOfflineHarness({
    supabaseSeed: {
      clients: [
        makeClientRowRecord({
          clientId: clientId2,
          clientName: clientName2,
          clientSheetId: clientSheetId2,
          masterSheetId: "sheet-cat1-f12b-master",
          modes: { sheet_bridge_mode: "off", jobs_mode: "grid", jobs_read_mode: "grid" },
        }),
      ],
      pulse_client_tab_blueprints: [
        {
          client_id: clientId2,
          client_name: clientName2,
          tab_name: "Budget",
          row_count: 10,
          col_count: 15,
          base_values_grid: budGrid.map((r) => [...r]),
          formulas_blueprint: budGrid.map((r) => [...r]),
          notes_meta: {},
        },
      ],
    },
  });
  invalidateMasterEngineCache();
  invalidateClientNativeCalcCache();

  const ctx2 = await resolveSupabaseSheetContext({ clientName: clientName2, spreadsheetId: clientSheetId2 });
  const sheetsProxy2 = makeVirtualSheetsProxy(ctx2, rs2);
  const nativeBudget = new NativeGridTab({
    sheetRole: "client",
    name: "Budget",
    valuesGrid: budGrid.map((r) => [...r]),
    formulasGrid: budGrid.map((r) => [...r]),
    notesGrid: {},
  });
  nativeBudget.setCell(3, 2, "Dirty Budget Line");

  sb2.__failNext({
    table: "pulse_client_tab_blueprints",
    op: "upsert",
    error: "Simulated DB failure during flushPendingClientRecomputes",
  });
  sb2.__failNext({
    table: "pulse_client_tab_blueprints",
    op: "upsert",
    error: "Simulated DB failure during flushPendingClientRecomputes",
  });
  await assert.rejects(
    () =>
      flushClientNativeTabs(sheetsProxy2, ctx2, [nativeBudget], {
        skipRecompute: false,
      }),
    /Simulated DB failure during flushPendingClientRecomputes/
  );
});

test("F1.3 (Guarded): scoped flushImmediateAndScheduleBackgroundClientRecomputes isolates unrelated tenant queues", async () => {
  const clientA = "Client Cat1 F13 Alpha";
  const clientIdA = makeSyntheticUuid(1104);
  const sheetIdA = "sheet-cat1-f13-alpha";

  const { supabase, rawSheets } = resetOfflineHarness({
    supabaseSeed: {
      clients: [
        makeClientRowRecord({
          clientId: clientIdA,
          clientName: clientA,
          clientSheetId: sheetIdA,
          masterSheetId: "sheet-cat1-f13-master",
          modes: { sheet_bridge_mode: "off" },
        }),
      ],
      pulse_client_tab_blueprints: [makeConfirmedBlueprint(clientIdA, clientA, 6)],
    },
  });
  invalidateMasterEngineCache();
  invalidateClientNativeCalcCache();

  const ctxA = await resolveSupabaseSheetContext({ clientName: clientA, spreadsheetId: sheetIdA });

  // Tenant A performs deferred write (_skipFormulaRecompute: true)
  await handleVirtualSheetsCall({
    namespace: "values",
    method: "update",
    ctx: ctxA,
    rawSheetsApi: rawSheets,
    params: {
      spreadsheetId: sheetIdA,
      range: "Confirmed!B3",
      _skipFormulaRecompute: true,
      requestBody: { values: [["Tenant A Staged Update"]] },
    },
  });

  // Before flush, DB still has original Job 2
  const beforeRows = supabase.__getRows("pulse_client_tab_blueprints");
  assert.equal(beforeRows[0].base_values_grid[2][1], "Job 2");

  // Scoped flush for another tenant leaves Tenant A's staged queue untouched
  await flushImmediateAndScheduleBackgroundClientRecomputes(rawSheets, "Unrelated Tenant Beta");
  const midRows = supabase.__getRows("pulse_client_tab_blueprints");
  assert.equal(midRows[0].base_values_grid[2][1], "Job 2", "Scoped flush for Beta must not sweep Tenant A");

  // Explicit flush for Tenant A commits Tenant A's staged update
  await flushImmediateAndScheduleBackgroundClientRecomputes(rawSheets, clientA);
  const afterRows = supabase.__getRows("pulse_client_tab_blueprints");
  assert.equal(
    afterRows[0].base_values_grid[2][1],
    "Tenant A Staged Update",
    "Scoped flush for Tenant A committed Tenant A's update"
  );
});

test("F1.4 (Guarded): supabaseBackupService.restoreClientSnapshot invalidates _masterCompCache via invalidateClientNativeMasterCompCache", async () => {
  assert.equal(typeof invalidateClientNativeMasterCompCache, "function");

  const clientName = "Client Cat1 F14";
  const clientId = makeSyntheticUuid(1105);
  const clientSheetId = "sheet-cat1-f14-client";
  const masterSheetId = "sheet-cat1-f14-master";
  const futureIso = "2099-01-01T00:00:00.000Z";

  const makeCompRows = (marker) =>
    Object.values(MASTER_COMP_TYPE_BY_TAB).map((comparison_type) => ({
      client_id: clientId,
      client_name: clientName,
      comparison_type,
      rows_grid: comparison_type === "pl_comp" ? [[marker]] : [["OK"]],
      computed_at: futureIso,
    }));

  const { supabase } = resetOfflineHarness({
    supabaseSeed: {
      clients: [
        makeClientRowRecord({
          clientId,
          clientName,
          clientSheetId,
          masterSheetId,
          modes: { comparison_exec_mode: "grid_virtual", sheet_bridge_mode: "off" },
        }),
      ],
      pulse_master_comparisons: makeCompRows("STALE_PRE_RESTORE_DATA"),
      pulse_master_sync_configs: [{ client_id: clientId, updated_at: "2025-01-01T00:00:00.000Z" }],
      pulse_recon_configs: [{ client_id: clientId, updated_at: "2025-01-01T00:00:00.000Z" }],
      pulse_client_tab_blueprints: [
        { client_id: clientId, client_name: clientName, tab_name: "Confirmed", updated_at: "2025-01-01T00:00:00.000Z", row_count: 2, col_count: 2, base_values_grid: [], formulas_blueprint: [], notes_meta: {} },
      ],
    },
  });
  invalidateMasterEngineCache();
  invalidateClientNativeMasterCompCache();

  const ctx = await resolveSupabaseSheetContext({ clientName, spreadsheetId: clientSheetId });
  ctx.comparisonExecMode = "grid_virtual";

  // Populate _masterCompCache with stale data
  const preRestore = await loadPersistedOrEvaluateMasterComparisonTab(ctx, "PLComp");
  assert.deepEqual(preRestore, [["STALE_PRE_RESTORE_DATA"]]);

  const snap = makeFormatV2Snapshot({
    clientId,
    clientName,
    tables: {
      pulse_master_comparisons: makeCompRows("RESTORED_SNAPSHOT_DATA"),
    },
  });

  await restoreClientSnapshot({
    uploadedPayload: snap,
    createPreRestoreBackup: false,
    skipSheetBridgeSync: true,
  });

  const dbComp = supabase.__getRows("pulse_master_comparisons");
  const plRow = dbComp.find((r) => r.comparison_type === "pl_comp");
  assert.deepEqual(plRow.rows_grid, [["RESTORED_SNAPSHOT_DATA"]]);

  // Immediately after restoreClientSnapshot (without manual invalidation), _masterCompCache must be fresh!
  const afterRestoreImmediate = await loadPersistedOrEvaluateMasterComparisonTab(ctx, "PLComp");
  assert.deepEqual(afterRestoreImmediate, [["RESTORED_SNAPSHOT_DATA"]]);
});

test("F1.5 (Guarded): del2TierCache & invalidatePmaClientCache reconnect cold Redis socket via ensureRedisConnected to evict L2 keys", async () => {
  const { redis } = resetOfflineHarness({ redisOpen: true, redisAutoReconnect: true });

  const key = "pulse:view_data:sheet-cat1-f15-client:dashboard";
  await redis.set(key, JSON.stringify({ _cachedAt: new Date(Date.now() - 120_000).toISOString(), stale: true }));
  await redis.sAdd("pulse:cache_idx:sheet-cat1-f15-client", [key]);
  memoryCache.set(key, { stale: true }, 60);

  // Simulate cold/disconnected Redis socket during invalidation; ensureRedisConnected reconnects it
  redis.isOpen = false;
  redis.isReady = false;
  await del2TierCache(key);
  assert.equal(memoryCache.get(key), null);
  assert.equal(await redis.get(key), null, "F1.5: del2TierCache reconnected cold socket and deleted L2 Redis key");

  // Repeat for invalidatePmaClientCache
  await redis.set(key, JSON.stringify({ _cachedAt: new Date(Date.now() - 120_000).toISOString(), stale: true }));
  await redis.sAdd("pulse:cache_idx:sheet-cat1-f15-client", [key]);
  redis.isOpen = false;
  redis.isReady = false;
  await invalidatePmaClientCache("sheet-cat1-f15-client", null, ["dashboard"]);
  assert.equal(await redis.get(key), null, "F1.5: invalidatePmaClientCache reconnected cold socket and evicted L2 Redis key");

  // SWR check with fresh key populated
  await redis.set(key, JSON.stringify({ _cachedAt: new Date(Date.now() - 120_000).toISOString(), stale: true }));
  const swrRes = await resolvePortalCache({
    cacheKey: key,
    l1TtlSecs: 10,
    redisTtlSecs: 1800,
    fetchFreshFn: async () => {
      throw new Error("Simulated SWR refresh rejection");
    },
  });
  assert.equal(swrRes.fromCache, true);
  assert.equal(swrRes.fromRedis, true);
  assert.equal(swrRes.staleRevalidating, true);
  assert.equal(swrRes.data.stale, true);
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(await redis.get(key), "Stale Redis entry remains after background SWR error");
});

test("Invariant (Cat 1): compactClientTabForStorage_ and expandClientTabFromStorage_ preserve >350-row template metadata & V2 formulas round-trip", () => {
  const fixture = buildBloated5012TenantFixture();
  const totalRows = 420;
  const cols = 50;
  const vals = [makeConfirmedHeaders(cols), new Array(cols).fill("")];
  const forms = [new Array(cols).fill(""), new Array(cols).fill("")];
  for (let r = 2; r < totalRows; r++) {
    if (r < 20) {
      const pop = makePopulatedJobRow(r + 1, {
        client: `Inv Client ${r}`,
        jobName: `Inv Job ${r}`,
        colCount: cols,
      });
      vals.push(pop.vals);
      forms.push(pop.forms);
    } else {
      vals.push(new Array(cols).fill(""));
      const f = new Array(cols).fill("");
      f[32] = `=SUM(AP${r + 1}:AP${r + 1})`;
      f[41] = `=AG${r + 1}`;
      forms.push(f);
    }
  }
  const notes = { "2:1": "Parent note" };

  const compacted = compactClientTabForStorage_("Confirmed", vals, forms, notes, {
    useV2Formulas: true,
  });
  assert.equal(compacted.totalRows, totalRows);
  assert.ok(compacted.storedNotes.__compact_meta, "Compacted >350-row tab emits __compact_meta");

  const record = {
    row_count: compacted.totalRows,
    col_count: cols,
    values_grid: compacted.storedValues,
    formulas_grid: compacted.storedFormulas,
    notes_grid: compacted.storedNotes,
  };
  const expanded = expandClientTabFromStorage_(record, "Confirmed");
  assert.equal(expanded.values_grid.length, totalRows);
  assert.equal(expanded.formulas_grid.length, totalRows);
  assert.equal(expanded.formulas_grid[250][32], "=SUM(AP251:AP251)");
  assert.equal(expanded.formulas_grid[250][41], "=AG251");
  assert.equal(expanded.notes_grid["2:1"], "Parent note");
  assert.equal(fixture.tables.pulse_jobs.length, 5012);
});

test("Invariant (Cat 1): handleVirtualSheetsCall values.update propagates DB error instead of returning silent 200", async () => {
  const clientName = "Client Cat1 Inv Update";
  const clientId = makeSyntheticUuid(1106);
  const clientSheetId = "sheet-cat1-inv-client";

  const { supabase, rawSheets } = resetOfflineHarness({
    supabaseSeed: {
      clients: [
        makeClientRowRecord({
          clientId,
          clientName,
          clientSheetId,
          masterSheetId: "sheet-cat1-inv-master",
          modes: { sheet_bridge_mode: "off" },
        }),
      ],
      pulse_client_tab_blueprints: [makeConfirmedBlueprint(clientId, clientName, 6)],
    },
  });
  invalidateMasterEngineCache();
  invalidateClientNativeCalcCache();

  const ctx = await resolveSupabaseSheetContext({ clientName, spreadsheetId: clientSheetId });
  supabase.__failNext({
    table: "pulse_client_tab_blueprints",
    op: "upsert",
    error: "Hard DB failure on values.update",
  });

  await assert.rejects(
    () =>
      handleVirtualSheetsCall({
        namespace: "values",
        method: "update",
        ctx,
        rawSheetsApi: rawSheets,
        params: {
          spreadsheetId: clientSheetId,
          range: "Confirmed!B3",
          requestBody: { values: [["Should Fail Loudly"]] },
        },
      }),
    /Hard DB failure on values\.update/
  );
});

test("Invariant (Cat 1): relational-before-blueprint ordering aborts blueprint write if pulse_jobs sync fails", async () => {
  const clientName = "Client Cat1 Inv RelFirst";
  const clientId = makeSyntheticUuid(1107);
  const clientSheetId = "sheet-cat1-inv-relfirst-client";

  const { supabase, rawSheets } = resetOfflineHarness({
    supabaseSeed: {
      clients: [
        makeClientRowRecord({
          clientId,
          clientName,
          clientSheetId,
          masterSheetId: "sheet-cat1-inv-relfirst-master",
          modes: { jobs_mode: "relational", jobs_read_mode: "relational", sheet_bridge_mode: "off" },
        }),
      ],
      pulse_client_tab_blueprints: [makeConfirmedBlueprint(clientId, clientName, 6)],
      pulse_jobs: [],
    },
  });
  invalidateMasterEngineCache();
  invalidateClientNativeCalcCache();

  const ctx = await resolveSupabaseSheetContext({ clientName, spreadsheetId: clientSheetId });
  // Fail pulse_jobs write during values.update immediate pass
  supabase.__failNext({
    table: "pulse_jobs",
    op: "upsert",
    error: "Relational pulse_jobs failure",
  });
  supabase.__failNext({
    table: "pulse_jobs",
    op: "insert",
    error: "Relational pulse_jobs failure",
  });

  await assert.rejects(
    () =>
      handleVirtualSheetsCall({
        namespace: "values",
        method: "update",
        ctx,
        rawSheetsApi: rawSheets,
        params: {
          spreadsheetId: clientSheetId,
          range: "Confirmed!B3",
          requestBody: { values: [["Blocked By Relational Failure"]] },
        },
      })
  );

  const bps = supabase.__getRows("pulse_client_tab_blueprints");
  assert.equal(
    bps[0].base_values_grid[2][1],
    "Job 2",
    "Blueprint must NOT be overwritten when relational pulse_jobs sync fails"
  );
});

test("Invariant (Cat 1): flushPendingClientImmediatePersists holds Redis bridge lock across relational pulse_jobs & __pending_structural_ops commit", async () => {
  const clientName = "Client Cat1 Struct Lock";
  const clientId = makeSyntheticUuid(1199);
  const clientSheetId = "sheet-cat1-lock-client";
  const masterSheetId = "sheet-cat1-lock-master";
  const normKey = clientName.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_");
  const lockRedisKey = `pulse:sheet_bridge_lock:${normKey}`;

  const { supabase, rawSheets, redis } = resetOfflineHarness({
    supabaseSeed: {
      clients: [
        makeClientRowRecord({
          clientId,
          clientName,
          clientSheetId,
          masterSheetId,
          modes: { jobs_mode: "relational", jobs_read_mode: "relational", sheet_bridge_mode: "live" },
        }),
      ],
      pulse_client_tab_blueprints: [makeConfirmedBlueprint(clientId, clientName, 8)],
      pulse_sheet_bridge_baselines: [
        {
          client_id: clientId,
          client_name: clientName,
          drive_version: "1",
          note_bounds_version: 2,
          tabs: {},
          updated_at: "2026-12-01T00:00:00.000Z",
        },
      ],
    },
    sheetsBooks: {
      [clientSheetId]: {
        tabs: {
          Confirmed: { sheetId: 1, values: makeConfirmedBlueprint(clientId, clientName, 8).base_values_grid, rowCount: 20, colCount: 50 },
        },
      },
    },
  });
  invalidateMasterEngineCache();
  invalidateClientNativeCalcCache();

  const ctx = await resolveSupabaseSheetContext({ clientName, spreadsheetId: clientSheetId });
  const metaRes = await handleVirtualSheetsCall({
    namespace: "spreadsheets",
    method: "get",
    ctx,
    rawSheetsApi: rawSheets,
    params: { spreadsheetId: clientSheetId, fields: "sheets(properties)" },
  });
  const confGid = metaRes.data.sheets.find((s) => s.properties.title === "Confirmed")?.properties?.sheetId;
  assert.ok(Number.isInteger(confGid));

  await handleVirtualSheetsCall({
    namespace: "spreadsheets",
    method: "batchUpdate",
    ctx,
    rawSheetsApi: rawSheets,
    params: {
      spreadsheetId: clientSheetId,
      _skipFormulaRecompute: true,
      requestBody: {
        requests: [
          {
            insertDimension: {
              range: { sheetId: confGid, dimension: "ROWS", startIndex: 3, endIndex: 4 },
              inheritFromBefore: true,
            },
          },
        ],
      },
    },
  });

  await handleVirtualSheetsCall({
    namespace: "values",
    method: "update",
    ctx,
    rawSheetsApi: rawSheets,
    params: {
      spreadsheetId: clientSheetId,
      range: "Confirmed!AP4",
      _skipFormulaRecompute: true,
      requestBody: { values: [[1250]] },
    },
  });

  // Spy on pulse_jobs and pulse_sheet_bridge_baselines writes to verify Redis lock is held during both
  let lockHeldDuringJobsWrite = false;
  let lockHeldDuringBaselineWrite = false;
  const origFrom = supabase.from.bind(supabase);
  supabase.from = (table) => {
    const q = origFrom(table);
    if (table === "pulse_jobs") {
      const origInsert = q.insert.bind(q);
      const origUpsert = q.upsert.bind(q);
      q.insert = (...args) => {
        if (redis.__store.has(lockRedisKey)) lockHeldDuringJobsWrite = true;
        return origInsert(...args);
      };
      q.upsert = (...args) => {
        if (redis.__store.has(lockRedisKey)) lockHeldDuringJobsWrite = true;
        return origUpsert(...args);
      };
    } else if (table === "pulse_sheet_bridge_baselines") {
      const origUpsert = q.upsert.bind(q);
      q.upsert = (...args) => {
        if (redis.__store.has(lockRedisKey)) lockHeldDuringBaselineWrite = true;
        return origUpsert(...args);
      };
    }
    return q;
  };

  await flushPendingClientImmediatePersists(rawSheets, clientName);

  assert.equal(lockHeldDuringJobsWrite, true, "Redis bridge lock must be held during pulse_jobs commit");
  assert.equal(lockHeldDuringBaselineWrite, true, "Redis bridge lock must stay held until __pending_structural_ops commits");
  assert.equal(redis.__store.has(lockRedisKey), false, "Redis bridge lock must be released in finally after atomic commit");
});

function buildPhase7dSalariesFixture({ clientId, clientName, clientSheetId, masterSheetId }) {
  const colCount = 26;
  const rowCount = 362;
  const vals = Array.from({ length: rowCount }, () => new Array(colCount).fill(""));
  const forms = Array.from({ length: rowCount }, () => new Array(colCount).fill(""));

  const colLet = (c) => String.fromCharCode(65 + c);
  vals[0][11] = "Nov 26";
  vals[0][18] = "Dec 26";
  // Forecast header date bounds (row 153 -> r0=152)
  vals[152][12] = 46327; // 2026-11-01
  vals[152][13] = 46356; // 2026-11-30
  vals[152][19] = 46357; // 2026-12-01
  vals[152][20] = 46387; // 2026-12-31

  for (let c = 11; c <= 24; c++) {
    const L = colLet(c);
    forms[54][c] = `=SUM(${L}4:${L}53)`;
    forms[354][c] = `=SUM(${L}304:${L}353)`;
  }

  for (const r0 of [3, 4]) {
    const r1 = r0 + 1;
    const fc0 = r0 + 150;
    const fc1 = fc0 + 1;
    const eff0 = r0 + 300;
    for (const sc of [0, 2, 3, 4, 6, 7, 8]) {
      const L = colLet(sc);
      forms[fc0][sc] = `=${L}${r1}`;
      forms[eff0][sc] = `=${L}${r1}`;
    }
    // Nov 26 (cols 11..17) and Dec 26 (cols 18..24)
    for (const [baseC, endHdrC] of [[11, 13], [18, 20]]) {
      const salL = colLet(baseC);
      const endHdrL = colLet(endHdrC);
      forms[fc0][baseC + 0] = `=IF(OR($E${fc1}="",$E${fc1}>${endHdrL}$153),"",$C${fc1}/12)`;
      forms[fc0][baseC + 1] = `=IF(${salL}${fc1}="","",0)`;
      forms[fc0][baseC + 2] = `=IF(${salL}${fc1}="","",0)`;
      forms[fc0][baseC + 3] = `=IF(${salL}${fc1}="","",0)`;
      forms[fc0][baseC + 4] = `=IF(${salL}${fc1}="","",IF($I${fc1}="Yes",80,0))`;
      forms[fc0][baseC + 5] = `=IF(${salL}${fc1}="","",IF($I${fc1}="Yes",50,0))`;
      forms[fc0][baseC + 6] = `=IF(${salL}${fc1}="","",200)`;
      for (let k = 0; k < 7; k++) {
        const L = colLet(baseC + k);
        forms[eff0][baseC + k] = `=IF(${L}${r1}="",${L}${fc1},${L}${r1})`;
      }
    }
  }

  const aliceId = makeSyntheticUuid(1201);
  const emilyId = makeSyntheticUuid(1202);
  const staleNovFc = { 11: 2000, 12: 0, 13: 0, 14: 0, 15: 80, 16: 50, 17: 200 };
  const staleNovFcEmily = { 11: 3000, 12: 0, 13: 0, 14: 0, 15: 80, 16: 50, 17: 200 };

  return {
    aliceId,
    emilyId,
    supabaseSeed: {
      clients: [
        makeClientRowRecord({
          clientId,
          clientName,
          clientSheetId,
          masterSheetId,
          modes: {
            client_compute_mode: "native",
            calc_exec_mode: "relational",
            inputs_mode: "relational",
            inputs_read_mode: "relational",
            jobs_write_mode: "relational_direct",
            sheet_bridge_mode: "off",
          },
        }),
      ],
      pulse_client_tab_blueprints: [
        {
          client_id: clientId,
          client_name: clientName,
          tab_name: "KeyInfo",
          row_count: 10,
          col_count: 10,
          base_values_grid: Array.from({ length: 10 }, () => new Array(10).fill("")),
          formulas_blueprint: Array.from({ length: 10 }, () => new Array(10).fill("")),
          notes_meta: {},
          blueprint_format_version: 2,
          updated_at: "2026-12-01T00:00:00.000Z",
        },
        {
          client_id: clientId,
          client_name: clientName,
          tab_name: "Salaries",
          row_count: rowCount,
          col_count: colCount,
          base_values_grid: vals,
          formulas_blueprint: forms,
          notes_meta: {},
          blueprint_format_version: 2,
          updated_at: "2026-12-01T00:00:00.000Z",
        },
      ],
      pulse_employees: [
        {
          id: aliceId,
          client_id: clientId,
          client_name: clientName,
          sort_order: 0,
          sheet_row_num: 4,
          employee_name: "Alice",
          role_title: "Director",
          fte_salary: 24000,
          fte: 1,
          start_date: "01/01/2026",
          end_date: "",
          delivery_pct: 1,
          student_loan_plan: "No",
          pension_pct: "Yes",
          raw_scalars: { 0: "Alice", 2: 24000, 3: 1, 4: 46023, 6: 1, 7: "No", 8: "Yes" },
          monthly_overrides: {},
          monthly_forecasts: { ...staleNovFc },
          monthly_effective: { 0: "Alice", 2: 24000, 3: 1, 4: 46023, 6: 1, 7: "No", 8: "Yes", ...staleNovFc },
          monthly_ym_overrides: {},
          monthly_ym_forecasts: { "2026-11:salary": 2000, "2026-11:ee_pension": 80, "2026-11:er_pension": 50, "2026-11:paye": 200 },
          monthly_ym_effective: { "2026-11:salary": 2000, "2026-11:ee_pension": 80, "2026-11:er_pension": 50, "2026-11:paye": 200 },
          custom_formulas: {},
          cell_notes: {},
          field_formulas: {},
          field_notes: {},
        },
        {
          id: emilyId,
          client_id: clientId,
          client_name: clientName,
          sort_order: 1,
          sheet_row_num: 5,
          employee_name: "Emily",
          role_title: "Publicist",
          fte_salary: 36000,
          fte: 1,
          start_date: "25/11/2026",
          end_date: "",
          delivery_pct: 1,
          student_loan_plan: "No",
          pension_pct: "Yes",
          raw_scalars: { 0: "Emily", 2: 36000, 3: 1, 4: 46351, 6: 1, 7: "No", 8: "Yes" },
          monthly_overrides: {},
          monthly_forecasts: { ...staleNovFcEmily },
          monthly_effective: { 0: "Emily", 2: 36000, 3: 1, 4: 46351, 6: 1, 7: "No", 8: "Yes", ...staleNovFcEmily },
          monthly_ym_overrides: {},
          monthly_ym_forecasts: { "2026-11:salary": 3000, "2026-11:ee_pension": 80, "2026-11:er_pension": 50, "2026-11:paye": 200 },
          monthly_ym_effective: { "2026-11:salary": 3000, "2026-11:ee_pension": 80, "2026-11:er_pension": 50, "2026-11:paye": 200 },
          custom_formulas: {},
          cell_notes: {},
          field_formulas: {},
          field_notes: {},
        },
      ],
      pulse_nb_to_find: [
        {
          id: makeSyntheticUuid(1299),
          client_id: clientId,
          client_name: clientName,
          reconciled_rollups: {
            tabHeaders: { Salaries: vals[0].map((v) => String(v ?? "")) },
            _salariesRollups: {
              rowCount,
              rows: {
                0: { 11: "Nov 26", 18: "Dec 26" },
                152: { 12: 46327, 13: 46356, 19: 46357, 20: 46387 },
                354: { 11: 5000, 15: 160, 16: 100, 17: 400 },
              },
            },
          },
          salaries_rollups: {
            rowCount,
            rows: {
              0: { 11: "Nov 26", 18: "Dec 26" },
              152: { 12: 46327, 13: 46356, 19: 46357, 20: 46387 },
              354: { 11: 5000, 15: 160, 16: 100, 17: 400 },
            },
          },
          outgoings_rollups: {},
          budget_rollups: {},
        },
      ],
    },
  };
}

test("F1.6 (Guarded): importPayrollMonthDirect & saveEmployeeDataDirect persist monthly_forecasts, monthly_effective, and salaries_rollups immediately on Phase 7D", async () => {
  const clientName = "Client Cat1 F16 Salaries";
  const clientId = makeSyntheticUuid(1200);
  const clientSheetId = "sheet-cat1-f16-client";
  const masterSheetId = "sheet-cat1-f16-master";
  const fixture = buildPhase7dSalariesFixture({ clientId, clientName, clientSheetId, masterSheetId });

  const { supabase } = resetOfflineHarness({ supabaseSeed: fixture.supabaseSeed });
  invalidateMasterEngineCache();
  invalidateClientNativeCalcCache();

  // 1) Import Nov 26 payroll for Alice with erPension: 0 (no background Step 2 flush yet!)
  const importRes = await importPayrollMonthDirect({
    clientSheetId,
    clientName,
    targetMonthStr: "Nov 26",
    allEmployeeNames: ["Alice", "Emily"],
    extractedData: {
      period: "Nov 2026",
      employees: [
        {
          originalName: "Alice",
          mappedName: "Alice",
          grossPay: 2100,
          eeNic: 0,
          erNic: 0,
          studLoan: 0,
          eePension: 0,
          erPension: 0,
          paye: 190,
        },
      ],
    },
  });
  assert.equal(importRes.handled, true);
  assert.equal(importRes.writeSuccess, true);

  let emps = supabase.__getRows("pulse_employees");
  let alice = emps.find((e) => e.id === fixture.aliceId);
  assert.equal(alice.monthly_effective["11"], 2100, "Immediate import must update Alice monthly_effective salary");
  assert.equal(alice.monthly_effective["16"], 0, "Immediate import must overwrite forecast erPension (50) with actual 0 in monthly_effective");
  assert.equal(alice.monthly_ym_effective["2026-11:er_pension"], 0, "Immediate import must persist 0 er_pension in monthly_ym_effective");

  let nbRow = supabase.__getRows("pulse_nb_to_find")[0];
  assert.equal(nbRow.salaries_rollups.rows["354"]["16"], 50, "Row 355 Er Pension total must drop from 100 to 50 (0 Alice + 50 Emily forecast)");

  // 2) Move Emily's start date from 25/11/2026 to 01/12/2026 via saveEmployeeDataDirect
  const saveEmpRes = await saveEmployeeDataDirect({
    masterSheetId,
    clientSheetId,
    clientName,
    sheetRow: 5,
    employeeUuid: fixture.emilyId,
    employeeData: {
      name: "Emily",
      role: "Publicist",
      fteSalary: "36000",
      fte: "1",
      startDate: "01/12/2026",
      endDate: "",
      deliveryPct: "100%",
      studentLoan: "No",
      pension: "Yes",
    },
  });
  assert.equal(saveEmpRes.handled, true);

  emps = supabase.__getRows("pulse_employees");
  const emily = emps.find((e) => e.id === fixture.emilyId);
  assert.equal(emily.monthly_forecasts["11"], undefined, "Emily Nov 26 forecast salary must be cleared after moving start date to 01/12/2026");
  assert.equal(emily.monthly_effective["11"], undefined, "Emily Nov 26 effective salary must be cleared after moving start date to 01/12/2026");
  assert.equal(emily.monthly_ym_forecasts["2026-11:salary"], undefined, "Emily 2026-11 semantic forecast must be cleared");
  assert.equal(emily.monthly_forecasts["18"], 3000, "Emily Dec 26 forecast salary must evaluate to 3000");

  nbRow = supabase.__getRows("pulse_nb_to_find")[0];
  assert.equal(nbRow.salaries_rollups.rows["354"]["11"], 2100, "Row 355 Nov 26 salary total must reflect Alice actuals only (2100)");
  assert.equal(nbRow.salaries_rollups.rows["354"]["16"], 0, "Row 355 Nov 26 Er Pension total must be 0");
});

test("F1.7 (Guarded): _needsPhase3InputsSync ensures Step 2 persists Phase 3 derived columns even when Step 1 used skipPrimaryRelationalInputsSync", async () => {
  const clientName = "Client Cat1 F17 SkipSync";
  const clientId = makeSyntheticUuid(1300);
  const clientSheetId = "sheet-cat1-f17-client";
  const masterSheetId = "sheet-cat1-f17-master";
  const fixture = buildPhase7dSalariesFixture({ clientId, clientName, clientSheetId, masterSheetId });

  const { supabase, rawSheets } = resetOfflineHarness({ supabaseSeed: fixture.supabaseSeed });
  invalidateMasterEngineCache();
  invalidateClientNativeCalcCache();

  // Simulate a direct SQL edit to Emily's raw_scalars["4"] (start_date moved to 01/12/2026 = 46357)
  // while leaving monthly_forecasts / monthly_effective stale in pulse_employees.
  const emilyRec = supabase.__getRows("pulse_employees").find((e) => e.id === fixture.emilyId);
  await supabase
    .from("pulse_employees")
    .update({
      start_date: "01/12/2026",
      raw_scalars: { ...emilyRec.raw_scalars, 4: 46357 },
    })
    .eq("id", fixture.emilyId);

  const bpInitialUpdatedAt = supabase.__getRows("pulse_client_tab_blueprints").find((b) => b.tab_name === "Salaries").updated_at;
  const ctx = await resolveSupabaseSheetContext({ clientName, spreadsheetId: clientSheetId });
  await commitDirectRelationalProjectionToEngine_(ctx, ["Salaries"], {
    skipPrimaryRelationalInputsSync: true,
    deferBackgroundRecompute: true,
  });

  // Before Step 2 flush, DB still has stale forecast
  assert.equal(
    supabase.__getRows("pulse_employees").find((e) => e.id === fixture.emilyId).monthly_effective["11"],
    3000
  );

  // Flush Step 2 — _needsPhase3InputsSync must force Phase 3 inputs sync for Salaries
  // without rewriting pulse_client_tab_blueprints.base_values_grid!
  await flushPendingClientRecomputes(rawSheets, clientName);

  const emilyAfter = supabase.__getRows("pulse_employees").find((e) => e.id === fixture.emilyId);
  assert.equal(emilyAfter.monthly_forecasts["11"], undefined, "Step 2 must persist cleared Nov 26 forecast via _needsPhase3InputsSync");
  assert.equal(emilyAfter.monthly_effective["11"], undefined, "Step 2 must persist cleared Nov 26 effective via _needsPhase3InputsSync");

  const nbAfter = supabase.__getRows("pulse_nb_to_find")[0];
  assert.equal(nbAfter.salaries_rollups.rows["354"]["11"], 2000, "Step 2 must persist updated salaries_rollups");
  const bpAfter = supabase.__getRows("pulse_client_tab_blueprints").find((b) => b.tab_name === "Salaries");
  assert.notEqual(bpAfter.updated_at, bpInitialUpdatedAt, "Step 1 metadata touch updated_at should occur");
  assert.equal(bpAfter.base_values_grid[3][0], "", "Phase 7D must not serialize employee values into blueprint JSONB");
});

test("F1.8 (Guarded): resolvePhase2SyncTabsForRecomputePass_ blocks full grid-to-SQL job reconciliation unless tab came from an unreconciled virtual-grid write", () => {
  // 1) Confirmed pulled into phaseSyncTabs via ConfCalcs hydration during an unrelated Outgoings/Cash pass
  const unrelatedRes = resolvePhase2SyncTabsForRecomputePass_({
    phaseSyncTabs: ["Outgoings", "Confirmed", "ConfCalcs", "Dashboard", "Cash"],
    changedSet: new Set(["Outgoings"]),
    wasPersistedToDbImmediate: new Set(),
    unreconciledVirtualJobTabs: new Set(),
  });
  assert.deepEqual(unrelatedRes.fullPhase2Tabs, []);
  assert.deepEqual(unrelatedRes.calcsOnlyPhase2Tabs, ["Confirmed"]);

  // 2) Direct relational write (e.g. moveInvoiceToJobDirect) whose _persistedToDbImmediate flag was wiped by invalidateMasterEngineCache
  const directWipedRes = resolvePhase2SyncTabsForRecomputePass_({
    phaseSyncTabs: ["Confirmed", "ConfCalcs", "Dashboard"],
    changedSet: new Set(["Confirmed"]),
    wasPersistedToDbImmediate: new Set(),
    unreconciledVirtualJobTabs: new Set(),
  });
  assert.deepEqual(directWipedRes.fullPhase2Tabs, []);
  assert.deepEqual(directWipedRes.calcsOnlyPhase2Tabs, ["Confirmed"]);

  // 3) Genuine unpersisted virtual-grid write (e.g. legacy Sheets proxy write with _skipFormulaRecompute or Inspector edit)
  const virtualRes = resolvePhase2SyncTabsForRecomputePass_({
    phaseSyncTabs: ["Confirmed", "ConfCalcs"],
    changedSet: new Set(["Confirmed"]),
    wasPersistedToDbImmediate: new Set(),
    unreconciledVirtualJobTabs: new Set(["Confirmed"]),
  });
  assert.deepEqual(virtualRes.fullPhase2Tabs, ["Confirmed"]);
  assert.deepEqual(virtualRes.calcsOnlyPhase2Tabs, []);

  // 4) Concurrent write skips both full and calcs-only sync
  const concurrentRes = resolvePhase2SyncTabsForRecomputePass_({
    phaseSyncTabs: ["Confirmed", "ConfCalcs"],
    changedSet: new Set(["Confirmed"]),
    wasPersistedToDbImmediate: new Set(),
    unreconciledVirtualJobTabs: new Set(["Confirmed"]),
    isConcurrentFn: (t) => t === "Confirmed",
  });
  assert.deepEqual(concurrentRes.fullPhase2Tabs, []);
  assert.deepEqual(concurrentRes.calcsOnlyPhase2Tabs, []);
});

test("F1.9 (Guarded): Direct job delete after cache-invalidated direct projection never resurrects deleted job during Step 2 or subsequent Outgoings recompute", async () => {
  const clientName = "Client Cat1 F19 Resurrect Guard";
  const clientId = makeSyntheticUuid(1400);
  const clientSheetId = "sheet-cat1-f19-client";
  const masterSheetId = "sheet-cat1-f19-master";
  const job16Id = makeSyntheticUuid(1416);
  const job35Id = makeSyntheticUuid(1435);

  const confHeaders = makeConfirmedHeaders(108);
  const confVals = [confHeaders, new Array(108).fill("")];
  const confForms = [new Array(108).fill(""), new Array(108).fill("")];
  const calcsHeaders = new Array(263).fill("");
  calcsHeaders[0] = "Client";
  calcsHeaders[1] = "Job name";
  calcsHeaders[146] = "Start month";

  const { supabase, rawSheets } = resetOfflineHarness({
    supabaseSeed: {
      clients: [
        makeClientRowRecord({
          clientId,
          clientName,
          clientSheetId,
          masterSheetId,
          modes: {
            client_compute_mode: "native",
            calc_exec_mode: "relational",
            jobs_mode: "relational",
            jobs_read_mode: "relational",
            inputs_mode: "relational",
            inputs_read_mode: "relational",
            jobs_write_mode: "relational_direct",
            phase8_mode: "pure_relational",
            sheet_bridge_mode: "off",
          },
        }),
      ],
      pulse_client_tab_blueprints: [
        {
          client_id: clientId,
          client_name: clientName,
          tab_name: "KeyInfo",
          row_count: 10,
          col_count: 10,
          base_values_grid: Array.from({ length: 10 }, () => new Array(10).fill("")),
          formulas_blueprint: Array.from({ length: 10 }, () => new Array(10).fill("")),
          notes_meta: {},
          blueprint_format_version: 2,
          updated_at: "2026-12-01T00:00:00.000Z",
        },
        {
          client_id: clientId,
          client_name: clientName,
          tab_name: "Confirmed",
          row_count: 40,
          col_count: 108,
          base_values_grid: confVals,
          formulas_blueprint: confForms,
          notes_meta: {},
          blueprint_format_version: 2,
          updated_at: "2026-12-01T00:00:00.000Z",
        },
        {
          client_id: clientId,
          client_name: clientName,
          tab_name: "ConfCalcs",
          row_count: 40,
          col_count: 263,
          base_values_grid: [calcsHeaders],
          formulas_blueprint: [new Array(263).fill("")],
          notes_meta: { __derived_values_stripped: true },
          blueprint_format_version: 2,
          updated_at: "2026-12-01T00:00:00.000Z",
        },
      ],
      pulse_jobs: [
        {
          id: job16Id,
          client_id: clientId,
          client_name: clientName,
          tab_type: "confirmed",
          sort_order: 0,
          sheet_row_num: 16,
          sheet_child_row_count: 0,
          customer_name: "Client Alpha",
          job_name: "Nov-Jan project",
          project_code: "",
          revenue: 5000,
          direct_costs: 0,
          vat_applicable: "Yes",
          job_type: "Project",
          start_date: "1-Nov-26",
          end_date: "31-Jan-27",
          raw_scalars: { 0: "Client Alpha", 1: "Nov-Jan project", 32: 5000, 33: 0, 34: "Yes", 35: "Project", 37: 46327, 38: 46418 },
          custom_formulas: {},
          extra_fields: {},
          cell_notes: {},
          field_formulas: {},
          field_notes: {},
        },
        {
          id: job35Id,
          client_id: clientId,
          client_name: clientName,
          tab_type: "confirmed",
          sort_order: 1,
          sheet_row_num: 35,
          sheet_child_row_count: 0,
          customer_name: "Client Alpha",
          job_name: "Nov-Jan project",
          project_code: "20985604",
          revenue: 5000,
          direct_costs: 0,
          vat_applicable: "Yes",
          job_type: "Project",
          start_date: "1-Dec-26",
          end_date: "1-Feb-27",
          raw_scalars: { 0: "Client Alpha", 1: "Nov-Jan project", 2: "20985604", 32: 5000, 33: 0, 34: "Yes", 35: "Project", 37: 46357, 38: 46419 },
          custom_formulas: {},
          extra_fields: {},
          cell_notes: {},
          field_formulas: {},
          field_notes: {},
        },
      ],
      pulse_sheet_bridge_layout_map: [
        {
          id: makeSyntheticUuid(1450),
          client_id: clientId,
          client_name: clientName,
          tab_name: "Confirmed",
          entity_type: "job",
          entity_id: job16Id,
          parent_entity_id: null,
          sheet_row_num: 16,
          child_row_count: 0,
          row_offset: 0,
          slot_index: null,
          sheet_cell_formulas: {},
          sheet_cell_notes: {},
          needs_repack: false,
          last_human_edit_at: null,
          layout_metadata: {},
        },
        {
          id: makeSyntheticUuid(1451),
          client_id: clientId,
          client_name: clientName,
          tab_name: "Confirmed",
          entity_type: "job",
          entity_id: job35Id,
          parent_entity_id: null,
          sheet_row_num: 35,
          child_row_count: 0,
          row_offset: 0,
          slot_index: null,
          sheet_cell_formulas: {},
          sheet_cell_notes: {},
          needs_repack: false,
          last_human_edit_at: null,
          layout_metadata: {},
        },
      ],
    },
  });
  invalidateMasterEngineCache();
  invalidateClientNativeCalcCache();

  const ctx = await resolveSupabaseSheetContext({ clientName, spreadsheetId: clientSheetId });

  // Step A: Direct write (simulating moveInvoiceToJobDirect) commits projection & queues deferred background recompute
  await commitDirectRelationalProjectionToEngine_(ctx, ["Confirmed"], { deferBackgroundRecompute: true });

  // Step B: PMA jobs view refresh invalidates in-memory engine cache (wiping _persistedToDbImmediate)
  invalidateMasterEngineCache(clientName, "client", ["Confirmed", "Pipeline", "ConfCalcs", "PipeCalcs", "Outgoings"]);

  // Step C: Delete Row 16 directly via deleteJobDirect while Step 2 recompute from Step A is pending
  const revBeforeDelete = getTabWriteRevision_(clientName, "client", "Confirmed");
  const delRes = await deleteJobDirect({
    clientSheetId,
    clientName,
    targetTab: "Confirmed",
    jobUuid: job16Id,
    rowNum: 16,
    checkCrmGuard: false,
    expectedEndClientName: "Client Alpha",
    expectedJobName: "Nov-Jan project",
  });
  assert.equal(delRes.handled, true);
  assert.ok(getTabWriteRevision_(clientName, "client", "Confirmed") > revBeforeDelete, "deleteJobDirect must advance tab write revision");

  // Step D: Flush pending Step 2 recomputes — Row 16 must NOT be resurrected
  await flushPendingClientRecomputes(rawSheets, clientName);

  const jobsAfterFlush = supabase.__getRows("pulse_jobs");
  assert.equal(jobsAfterFlush.length, 1, "Deleted Row 16 must not be resurrected after cache invalidation + Step 2 flush");
  assert.equal(jobsAfterFlush[0].id, job35Id);

  // Step E: Subsequent unrelated Outgoings recompute must not re-insert Row 16 or stamp last_human_edit_at
  await commitDirectRelationalProjectionToEngine_(ctx, ["Outgoings"], {
    skipPrimaryRelationalInputsSync: true,
    deferBackgroundRecompute: true,
  });
  await flushPendingClientRecomputes(rawSheets, clientName);

  const jobsAfterOutgoings = supabase.__getRows("pulse_jobs");
  assert.equal(jobsAfterOutgoings.length, 1, "Outgoings recompute must not trigger Confirmed job resurrection");
  assert.equal(jobsAfterOutgoings[0].id, job35Id);
  const lmAfter = supabase.__getRows("pulse_sheet_bridge_layout_map").find((l) => l.entity_id === job35Id);
  assert.equal(lmAfter?.last_human_edit_at ?? null, null, "Unrelated recompute must not overwrite layout_map last_human_edit_at");
});
