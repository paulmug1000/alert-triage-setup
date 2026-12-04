import {
  resetOfflineHarness,
  createMockReqRes,
} from "./helpers/offline-harness.mjs";
import { registerHooks } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !path.extname(specifier) &&
      context.parentURL?.startsWith("file:") &&
      !context.parentURL.includes("/node_modules/")
    ) {
      const parentDir = path.dirname(fileURLToPath(context.parentURL));
      const jsCandidate = path.resolve(parentDir, `${specifier}.js`);
      if (fs.existsSync(jsCandidate)) {
        return nextResolve(pathToFileURL(jsCandidate).href, context);
      }
    }
    return nextResolve(specifier, context);
  },
});

const { buildPureRelationalPhase9TenantFixture, makeSyntheticUuid } = await import(
  "./fixtures/format-v2-snapshots.mjs"
);
const {
  GLOBAL_EXECUTION_CONTROLS_KEY,
  invalidateGlobalExecutionControlsCache,
  getGlobalExecutionControls,
  updateGlobalExecutionControls,
} = await import("../../services/globalExecutionControlsService.js");
const {
  runNativeMasterSync,
  dispatchDueNativeMasterSyncs,
} = await import("../../services/masterSyncEngine.js");
const { runScheduledSheetBridgeSweep } = await import("../../services/clientSheetBridgeService.js");
const { handleTriggerAgentRun } = await import("../../services/systemConfig.js");
const {
  runBackgroundTriageRefresh,
  handleRunFlagSweep,
  handleBuildCachedAlertOptions,
  handleStorePrecomputed,
} = await import("../../services/triageSweepService.js");
const {
  getSystemHealthSummary,
  invalidateSystemHealthCache,
} = await import("../../services/systemHealthWatchdog.js");
const { invalidateSheetContextCache } = await import("../../services/masterEngineService.js");
const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");
const { invalidateClientRelationalFinancialsCache } = await import("../../services/relationalFinancialsService.js");
const { invalidateClientNativeCalcCache } = await import("../../services/nativeClientCalcService.js");
const { invalidateClientRelationalMasterCache } = await import("../../services/relationalMasterService.js");
const { invalidateClientNativeMasterCompCache } = await import("../../services/nativeMasterComparisonService.js");
const { invalidateClientRelationalDiscrepanciesCache } = await import("../../services/relationalComparisonEngine.js");

const executionControlsHandler = (await import("../../pages/api/pma/execution-controls.js")).default;
const masterEngineHandler = (await import("../../pages/api/pma/master-engine.js")).default;
const triageHandler = (await import("../../pages/api/triage.js")).default;

const TEST_CRON_SECRET = "test-cat26-cron-secret";
const TEST_AC_ID = "12B2zv_2GVqFvjCECIPTF-CMzSwTAD3dZU-R5INy0X9M";

function makeStrictFixtureHarness(extraTables = {}) {
  invalidateGlobalExecutionControlsCache();
  invalidateSystemHealthCache();
  invalidateSheetContextCache();
  invalidateTenantKeyInfoCache();
  invalidateClientRelationalFinancialsCache();
  invalidateClientNativeCalcCache();
  invalidateClientRelationalMasterCache();
  invalidateClientNativeMasterCompCache();
  invalidateClientRelationalDiscrepanciesCache();

  const f = buildPureRelationalPhase9TenantFixture({ clientId: makeSyntheticUuid(26001) });
  if (!Array.isArray(f.tables.sync_schedules) || f.tables.sync_schedules.length === 0) {
    f.tables.sync_schedules = [
      {
        id: makeSyntheticUuid(26002),
        client_id: f.clientId,
        client_name: f.clientName,
        automation_enabled: true,
        inv_freq: "1 hr",
        last_inv_run: new Date(Date.now() - 2 * 3600 * 1000).toISOString(),
        inv_status: "OK",
        crm_freq: "1 hr",
        last_crm_run: new Date(Date.now() - 2 * 3600 * 1000).toISOString(),
        crm_status: "OK",
        exp_freq: "1 hr",
        last_exp_run: new Date(Date.now() - 2 * 3600 * 1000).toISOString(),
        exp_status: "OK",
        flags: {},
      },
    ];
  }
  const seed = {
    ...f.tables,
    ...extraTables,
  };
  const h = resetOfflineHarness({
    supabaseSeed: seed,
    supabaseOptions: { strictSchema: true },
  });
  return { f, h };
}

test("Cat26.1: Global execution controls default ON, persist updates, and track resume timestamps", async () => {
  const { h } = makeStrictFixtureHarness();

  const initial = await getGlobalExecutionControls({ bypassCache: true });
  assert.equal(initial.automationsEnabled, true);
  assert.equal(initial.alertSweepsEnabled, true);
  assert.equal(initial.automationsResumedAt, null);
  assert.equal(initial.alertSweepsResumedAt, null);

  // Simulate an active running triage status in Redis before pausing alert sweeps
  await h.redis.set(
    "pulse:triage_refresh_status",
    JSON.stringify({ status: "running", step: "sweep", progress: "Scanning...", updatedAt: Date.now() })
  );

  const afterPause = await updateGlobalExecutionControls({
    automationsEnabled: false,
    alertSweepsEnabled: false,
    updatedBy: "admin@pulsedashboard.co.uk",
  });
  assert.equal(afterPause.automationsEnabled, false);
  assert.equal(afterPause.alertSweepsEnabled, false);
  assert.equal(afterPause.automationsUpdatedBy, "admin@pulsedashboard.co.uk");
  assert.equal(afterPause.alertSweepsUpdatedBy, "admin@pulsedashboard.co.uk");
  assert.ok(afterPause.automationsUpdatedAt);
  assert.ok(afterPause.alertSweepsUpdatedAt);
  assert.equal(afterPause.automationsResumedAt, null);
  assert.equal(afterPause.alertSweepsResumedAt, null);

  // Pausing alert sweeps clears any running refresh status in Redis so UI does not spin indefinitely
  const statusAfterPause = JSON.parse(await h.redis.get("pulse:triage_refresh_status"));
  assert.equal(statusAfterPause.status, "idle");

  // Re-reading from DB with cache invalidated reflects persisted values
  invalidateGlobalExecutionControlsCache();
  const reloaded = await getGlobalExecutionControls({ bypassCache: true });
  assert.equal(reloaded.automationsEnabled, false);
  assert.equal(reloaded.alertSweepsEnabled, false);

  // Set cooldown key, then resume both toggles -> sets resumedAt and deletes cooldown key
  await h.redis.set("pulse:cron:ten_min_housekeeping_last", new Date().toISOString());
  const afterResume = await updateGlobalExecutionControls({
    automationsEnabled: true,
    alertSweepsEnabled: true,
    updatedBy: "admin@pulsedashboard.co.uk",
  });
  assert.equal(afterResume.automationsEnabled, true);
  assert.equal(afterResume.alertSweepsEnabled, true);
  assert.ok(afterResume.automationsResumedAt);
  assert.ok(afterResume.alertSweepsResumedAt);
  assert.equal(await h.redis.get("pulse:cron:ten_min_housekeeping_last"), null);

  const row = h.supabase.__getRows("system_config").find((r) => r.key === GLOBAL_EXECUTION_CONTROLS_KEY);
  assert.ok(row, "system_config row persisted");
});

test("Cat26.2: When Automations toggle is OFF, all automation sequences skip without running or mutating data", async () => {
  const prevCronSecret = process.env.CRON_SECRET;
  process.env.CRON_SECRET = TEST_CRON_SECRET;
  try {
    const { f, h } = makeStrictFixtureHarness();
    // Ensure client has bridge mode enabled and sync schedule due
    f.tables.clients[0].metadata = {
      ...(f.tables.clients[0].metadata || {}),
      sheet_bridge_mode: "live",
    };
    const prevLastInvRun = f.tables.sync_schedules[0].last_inv_run;

    await updateGlobalExecutionControls({
      automationsEnabled: false,
      alertSweepsEnabled: true,
      updatedBy: "admin@pulsedashboard.co.uk",
    });

    // 1. dispatchDueNativeMasterSyncs must skip immediately
    const dispatchRes = await dispatchDueNativeMasterSyncs({
      baseUrl: "https://app.pulsedashboard.co.uk",
      cronSecret: TEST_CRON_SECRET,
    });
    assert.equal(dispatchRes.dispatched, 0);
    assert.equal(dispatchRes.skippedByGlobalControl, true);

    // 2. runNativeMasterSync must skip immediately without setting in_flight_since or logging executions
    const nativeRes = await runNativeMasterSync({
      sheets: h.rawSheets,
      clientName: f.clientName,
      syncType: "invoice",
    });
    assert.equal(nativeRes.skipped, true);
    assert.equal(nativeRes.pausedByGlobalControl, true);
    assert.equal(h.supabase.__getRows("sync_schedules")[0].last_inv_run, prevLastInvRun);
    assert.equal(h.supabase.__getRows("sync_schedules")[0].flags?.in_flight_since ?? null, null);
    assert.equal(h.supabase.__getRows("pulse_execution_logs").length, 0);

    // 3. runScheduledSheetBridgeSweep must skip immediately
    const bridgeRes = await runScheduledSheetBridgeSweep();
    assert.equal(bridgeRes.checked, 0);
    assert.equal(bridgeRes.synced, 0);
    assert.equal(bridgeRes.skippedByGlobalControl, true);

    // 4. handleTriggerAgentRun must return 409 pausedByGlobalControl
    const { req: trigReq, res: trigRes } = createMockReqRes({
      method: "POST",
      body: { clientName: f.clientName, types: ["invoice"] },
      sessionUser: { email: "admin@pulsedashboard.co.uk", role: "Admin", isAdmin: true, assignedClients: "*" },
    });
    await handleTriggerAgentRun(trigReq, trigRes, h.rawSheets);
    assert.equal(trigRes.statusCode, 409);
    assert.equal(trigRes.body?.pausedByGlobalControl, true);

    // 5. /api/pma/master-engine run_native_sync returns 409 for admin, 200 skipped for cron
    const { req: meAdminReq, res: meAdminRes } = createMockReqRes({
      method: "POST",
      body: { action: "run_native_sync", clientName: f.clientName, syncType: "invoice" },
      sessionUser: { email: "admin@pulsedashboard.co.uk", role: "Admin", isAdmin: true, assignedClients: "*" },
    });
    await masterEngineHandler(meAdminReq, meAdminRes);
    assert.equal(meAdminRes.statusCode, 409);
    assert.equal(meAdminRes.body?.pausedByGlobalControl, true);

    const { req: meCronReq, res: meCronRes } = createMockReqRes({
      method: "POST",
      headers: { "x-cron-secret": TEST_CRON_SECRET },
      body: { action: "run_native_sync", clientName: f.clientName, syncType: "invoice", secret: TEST_CRON_SECRET },
    });
    await masterEngineHandler(meCronReq, meCronRes);
    assert.equal(meCronRes.statusCode, 200);
    assert.equal(meCronRes.body?.skipped, true);
    assert.equal(meCronRes.body?.pausedByGlobalControl, true);

    // 6. Recompute remains allowed even when Automations are paused
    const { req: recomputeReq, res: recomputeRes } = createMockReqRes({
      method: "POST",
      body: { action: "run_native_sync", clientName: f.clientName, syncType: "recompute", skipAlertsRefresh: true },
      sessionUser: { email: "admin@pulsedashboard.co.uk", role: "Admin", isAdmin: true, assignedClients: "*" },
    });
    await masterEngineHandler(recomputeReq, recomputeRes);
    assert.equal(recomputeRes.statusCode, 200);
    assert.equal(recomputeRes.body?.success, true);

    // 7. Switching Automations back ON allows runNativeMasterSync to run normally again
    await updateGlobalExecutionControls({
      automationsEnabled: true,
      updatedBy: "admin@pulsedashboard.co.uk",
    });
    const resumedRes = await runNativeMasterSync({
      sheets: null,
      clientName: f.clientName,
      syncType: "invoice",
    });
    assert.equal(resumedRes.skipped, undefined);
    assert.equal(resumedRes.pausedByGlobalControl, undefined);
    assert.equal(resumedRes.clientName, f.clientName);
    assert.notEqual(h.supabase.__getRows("sync_schedules")[0].last_inv_run, prevLastInvRun);
  } finally {
    if (prevCronSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = prevCronSecret;
  }
});

test("Cat26.3: When Alert sweeps toggle is OFF, all alert sweep sequences and triggers skip without running", async () => {
  const prevCronSecret = process.env.CRON_SECRET;
  process.env.CRON_SECRET = TEST_CRON_SECRET;
  try {
    const { h } = makeStrictFixtureHarness();

    await updateGlobalExecutionControls({
      automationsEnabled: true,
      alertSweepsEnabled: false,
      updatedBy: "admin@pulsedashboard.co.uk",
    });

    // 1. runBackgroundTriageRefresh skips immediately and does NOT set status to running
    const bgRes = await runBackgroundTriageRefresh({
      baseUrl: "https://app.pulsedashboard.co.uk",
      cronSecret: TEST_CRON_SECRET,
      automationCommanderSheetId: TEST_AC_ID,
      chain: true,
    });
    assert.equal(bgRes.success, false);
    assert.equal(bgRes.skipped, true);
    assert.equal(bgRes.pausedByGlobalControl, true);
    assert.equal(await h.redis.get("pulse:triage_refresh_status"), null);

    // 2. handleRunFlagSweep skips immediately
    const { req: sweepReq, res: sweepRes } = createMockReqRes({
      method: "POST",
      body: { secret: TEST_CRON_SECRET, automationCommanderSheetId: TEST_AC_ID, startIdx: 0, chain: true },
    });
    await handleRunFlagSweep(sweepReq, sweepRes, h.rawSheets);
    assert.equal(sweepRes.statusCode, 200);
    assert.equal(sweepRes.body?.skipped, true);
    assert.equal(sweepRes.body?.pausedByGlobalControl, true);
    assert.equal(sweepRes.body?.clientsChecked, 0);
    assert.equal(sweepRes.body?.hasMore, false);

    // 3. handleBuildCachedAlertOptions skips immediately
    const { req: buildReq, res: buildRes } = createMockReqRes({
      method: "POST",
      body: { secret: TEST_CRON_SECRET, automationCommanderSheetId: TEST_AC_ID, chain: true },
    });
    await handleBuildCachedAlertOptions(buildReq, buildRes, h.rawSheets);
    assert.equal(buildRes.statusCode, 200);
    assert.equal(buildRes.body?.skipped, true);
    assert.equal(buildRes.body?.pausedByGlobalControl, true);
    assert.equal(buildRes.body?.processed, 0);
    assert.equal(buildRes.body?.hasMore, false);

    // 4. handleStorePrecomputed with chain=true skips immediately
    const { req: storeReq, res: storeRes } = createMockReqRes({
      method: "POST",
      body: { secret: TEST_CRON_SECRET, automationCommanderSheetId: TEST_AC_ID, chain: true },
    });
    await handleStorePrecomputed(storeReq, storeRes, h.rawSheets);
    assert.equal(storeRes.statusCode, 200);
    assert.equal(storeRes.body?.skipped, true);
    assert.equal(storeRes.body?.pausedByGlobalControl, true);
    assert.equal(storeRes.body?.stored, 0);

    // 5. /api/triage trigger_refresh returns 409 pausedByGlobalControl
    const { req: trigRefReq, res: trigRefRes } = createMockReqRes({
      method: "POST",
      body: { action: "trigger_refresh", automationCommanderSheetId: TEST_AC_ID },
      sessionUser: { email: "admin@pulsedashboard.co.uk", role: "Admin", isAdmin: true, assignedClients: "*" },
    });
    await triageHandler(trigRefReq, trigRefRes);
    assert.equal(trigRefRes.statusCode, 409);
    assert.equal(trigRefRes.body?.pausedByGlobalControl, true);

    // 6. /api/triage trigger_proactive_checks returns 409 pausedByGlobalControl
    const { req: proReq, res: proRes } = createMockReqRes({
      method: "POST",
      body: { action: "trigger_proactive_checks", automationCommanderSheetId: TEST_AC_ID },
      sessionUser: { email: "admin@pulsedashboard.co.uk", role: "Admin", isAdmin: true, assignedClients: "*" },
    });
    await triageHandler(proReq, proRes);
    assert.equal(proRes.statusCode, 409);
    assert.equal(proRes.body?.pausedByGlobalControl, true);

    // 7. /api/triage get_supabase_mode_clients reports both booleans accurately
    const { req: supaReq, res: supaRes } = createMockReqRes({
      method: "POST",
      body: { action: "get_supabase_mode_clients", secret: TEST_CRON_SECRET, automationCommanderSheetId: TEST_AC_ID },
    });
    await triageHandler(supaReq, supaRes);
    assert.equal(supaRes.statusCode, 200);
    assert.equal(supaRes.body?.automationsEnabled, true);
    assert.equal(supaRes.body?.alertSweepsEnabled, false);
  } finally {
    if (prevCronSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = prevCronSecret;
  }
});

test("Cat26.4: System health watchdog suppresses false-positive stale/overdue issues while paused and during post-resume grace", async () => {
  const tenHoursAgo = new Date(Date.now() - 10 * 3600 * 1000).toISOString();
  const { f, h } = makeStrictFixtureHarness({
    system_config: [
      {
        key: "system_watchdog_sweep_telemetry",
        value: {
          lastRunAt: tenHoursAgo,
          lastRunErrorsCount: 2,
          consecutiveErrorRuns: 2,
          lastRunErrorDetails: [{ clientName: "Acme", error: "Prior error" }],
        },
      },
      {
        key: GLOBAL_EXECUTION_CONTROLS_KEY,
        value: {
          automationsEnabled: false,
          alertSweepsEnabled: false,
          automationsUpdatedAt: tenHoursAgo,
          alertSweepsUpdatedAt: tenHoursAgo,
        },
      },
    ],
  });

  // Make sync schedule look 10h overdue for an hourly sync
  f.tables.sync_schedules[0].automation_enabled = true;
  f.tables.sync_schedules[0].inv_freq = "1 hr";
  f.tables.sync_schedules[0].last_inv_run = tenHoursAgo;
  // Seed precomputed cache 4h stale
  await h.redis.set("triage_precomputed", JSON.stringify({ computedAt: tenHoursAgo }));

  const pausedSummary = await getSystemHealthSummary({ bypassCache: true });
  const pausedIds = new Set(pausedSummary.issues.map((i) => i.id));
  assert.equal(pausedIds.has("alert_cache_stale"), false, "alert_cache_stale suppressed when alert sweeps paused");
  assert.equal(pausedIds.has("flag_sweep_health"), false, "flag_sweep_health suppressed when alert sweeps paused");
  assert.equal(pausedIds.has("master_sync_failures"), false, "overdueSyncs suppressed when automations paused");
  assert.equal(pausedSummary.globalControls.automationsEnabled, false);
  assert.equal(pausedSummary.globalControls.alertSweepsEnabled, false);

  // Resume both toggles -> grace windows should still suppress immediate stale/overdue storm
  await updateGlobalExecutionControls({
    automationsEnabled: true,
    alertSweepsEnabled: true,
    updatedBy: "admin@pulsedashboard.co.uk",
  });
  const resumedSummary = await getSystemHealthSummary({ bypassCache: true });
  const resumedIds = new Set(resumedSummary.issues.map((i) => i.id));
  assert.equal(resumedIds.has("alert_cache_stale"), false, "alert_cache_stale suppressed during 90m resume grace");
  assert.equal(resumedIds.has("flag_sweep_health"), false, "flag_sweep_health suppressed during 15m resume grace");
  assert.equal(resumedIds.has("master_sync_failures"), false, "overdueSyncs measured from automationsResumedAt");
});

test("Cat26.5: /api/pma/execution-controls enforces auth, origin, read-only, and boolean payload validation", async () => {
  makeStrictFixtureHarness();

  // 1. Unauthenticated -> 401
  const unauth = createMockReqRes({ method: "GET", sessionUser: null });
  await executionControlsHandler(unauth.req, unauth.res);
  assert.equal(unauth.res.statusCode, 401);

  // 2. Non-admin (ClientManager) -> 403
  const nonAdmin = createMockReqRes({
    method: "GET",
    sessionUser: { email: "cm@pulsedashboard.co.uk", role: "ClientManager", isAdmin: false, assignedClients: ["Client A"] },
  });
  await executionControlsHandler(nonAdmin.req, nonAdmin.res);
  assert.equal(nonAdmin.res.statusCode, 403);

  // 3. Read-only admin -> 403
  const readOnly = createMockReqRes({
    method: "POST",
    body: { automationsEnabled: false },
    sessionUser: { email: "ro@pulsedashboard.co.uk", role: "Admin", isAdmin: true, isReadOnly: true, authProvider: "EmailOTP" },
  });
  await executionControlsHandler(readOnly.req, readOnly.res);
  assert.equal(readOnly.res.statusCode, 403);

  // 4. Untrusted origin on POST -> 403
  const adminUser = { email: "admin@pulsedashboard.co.uk", role: "Admin", isAdmin: true, assignedClients: "*" };
  const badOrigin = createMockReqRes({
    method: "POST",
    headers: { origin: "https://evil.example.com" },
    body: { automationsEnabled: false },
    sessionUser: adminUser,
  });
  await executionControlsHandler(badOrigin.req, badOrigin.res);
  assert.equal(badOrigin.res.statusCode, 403);

  // 5. Invalid payload (missing fields or non-boolean) -> 400
  const emptyBody = createMockReqRes({ method: "POST", body: {}, sessionUser: adminUser });
  await executionControlsHandler(emptyBody.req, emptyBody.res);
  assert.equal(emptyBody.res.statusCode, 400);

  const nonBool = createMockReqRes({ method: "POST", body: { automationsEnabled: "no" }, sessionUser: adminUser });
  await executionControlsHandler(nonBool.req, nonBool.res);
  assert.equal(nonBool.res.statusCode, 400);

  // 6. Valid Admin GET & POST -> 200
  const getOk = createMockReqRes({ method: "GET", sessionUser: adminUser });
  await executionControlsHandler(getOk.req, getOk.res);
  assert.equal(getOk.res.statusCode, 200);
  assert.equal(getOk.res.body?.success, true);
  assert.equal(getOk.res.body?.controls?.automationsEnabled, true);
  assert.equal(getOk.res.body?.controls?.alertSweepsEnabled, true);

  const postOk = createMockReqRes({
    method: "POST",
    body: { automationsEnabled: false },
    sessionUser: adminUser,
  });
  await executionControlsHandler(postOk.req, postOk.res);
  assert.equal(postOk.res.statusCode, 200);
  assert.equal(postOk.res.body?.success, true);
  assert.equal(postOk.res.body?.controls?.automationsEnabled, false);
  assert.equal(postOk.res.body?.controls?.alertSweepsEnabled, true);
  assert.ok(postOk.res.body?.systemHealth);
});
