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
  invalidateMasterEngineCache,
  resolveSupabaseSheetContext,
} = await import("../../services/masterEngineService.js");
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
