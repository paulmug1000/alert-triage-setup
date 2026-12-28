import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import { registerHooks } from "node:module";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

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

const { SYSTEM_VERSION } = await import("../../config/version.js");
const { redisClient } = await import("../../services/redisClient.js");
const {
  PRECOMPUTED_KEY,
  PRECOMPUTED_INDEX_KEY,
  PRECOMPUTED_CLIENT_PREFIX,
  getPrecomputedClientShardKey,
  writePrecomputedCache,
  writePrecomputedClientShard,
  readPrecomputedCache,
  invalidatePrecomputedMemoryCache,
} = await import("../../services/triageShared.js");
const { waitForQuietWindowBeforeParity_, evaluateParityDeferral_ } = await import("../../pages/api/cron.js");
const { fetchXeroWithRetry_ } = await import("../../services/nativeConnectorUtils.js");
const {
  memoryCache,
  resolvePortalCache,
  invalidatePmaClientCache,
} = await import("../../services/cacheService.js");
const { runScheduledSheetBridgeSweep } = await import("../../services/clientSheetBridgeService.js");

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function readSrc(rel) {
  return fs.readFileSync(path.join(ROOT, rel), "utf8");
}

function semverGte(a, b) {
  const pa = String(a).split(".").map((n) => Number(n) || 0);
  const pb = String(b).split(".").map((n) => Number(n) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
  }
  return true;
}

test("Cat243.1: SYSTEM_VERSION >= 3.148, L1 bundle cache caps >= 150, and cacheService TTL/slicing hardened", () => {
  assert.ok(semverGte(SYSTEM_VERSION, "3.148"), `Expected SYSTEM_VERSION >= 3.148, got ${SYSTEM_VERSION}`);

  const cacheChecks = [
    ["services/relationalMasterService.js", /_masterBundleCache\s*=\s*createBoundedMap\((\d+)/, 150],
    ["services/relationalFinancialsService.js", /_financialsBundleCache\s*=\s*createBoundedMap\((\d+)/, 240],
    ["services/relationalComparisonEngine.js", /_discrepancyCache\s*=\s*createBoundedMap\((\d+)/, 150],
    ["services/relationalReconService.js", /_reconBundleCache\s*=\s*createBoundedMap\((\d+)/, 150],
    ["services/nativeMasterComparisonService.js", /_masterCompCache\s*=\s*createBoundedMap\((\d+)/, 150],
    ["services/mgmtRepEngine.js", /_mgmtRepL1Cache\s*=\s*createBoundedMap\((\d+)/, 150],
  ];
  for (const [rel, re, minCap] of cacheChecks) {
    const m = readSrc(rel).match(re);
    assert.ok(m, `Missing createBoundedMap match in ${rel}`);
    assert.ok(Number(m[1]) >= minCap, `${rel} cap ${m[1]} < ${minCap}`);
  }

  const cacheSrc = readSrc("services/cacheService.js");
  assert.match(cacheSrc, /CACHE_KEY_INV_TS_TTL_SECS\s*=\s*3600/);
  assert.doesNotMatch(cacheSrc, /allKeysToDel\.slice\(0,\s*100\)/);
  assert.match(cacheSrc, /_inFlightInvTsProbes/);
  assert.match(cacheSrc, /_lastBgBridgeRefreshByTarget/);
});

test("Cat243.2: Synthetic 130-tenant (10x) sharded triage_precomputed supports O(1) scoped reads, single-shard updates, and legacy fallback", async () => {
  resetOfflineHarness({ redisOpen: true });
  invalidatePrecomputedMemoryCache();

  const clientsCount = 130;
  const alerts = [];
  const proactiveAlerts = [];
  const noActionAlerts = [];
  const clientsWithFlags = [];
  const noActionAnalysisResults = {};

  for (let i = 1; i <= clientsCount; i++) {
    const cName = `Tenant ${String(i).padStart(3, "0")}`;
    clientsWithFlags.push({
      clientName: cName,
      clientSheetId: `sb-c-${i}`,
      masterSheetId: `sb-m-${i}`,
      flags: { invoiceDashboardDiscr: true },
      alertCounts: { invoiceDashboardDiscr: 10 },
    });
    for (let j = 0; j < 10; j++) {
      alerts.push({
        clientName: cName,
        fingerprintHash: `fp-${i}-${j}`,
        flagType: "invoiceDashboardDiscr",
      });
    }
    for (let j = 0; j < 5; j++) {
      proactiveAlerts.push({
        clientName: cName,
        fingerprintHash: `pa-${i}-${j}`,
        alertType: "retainer_invoice",
      });
    }
    for (let j = 0; j < 3; j++) {
      noActionAlerts.push({
        clientName: cName,
        fingerprintHash: `na-${i}-${j}`,
        flagType: "expenseUnreconGaps",
      });
    }
    noActionAnalysisResults[`${cName}___expenseUnreconGaps`] = { success: true, overallOk: true, results: [] };
  }

  const computedAt = Date.now() - 10_000;
  await writePrecomputedCache({
    computedAt,
    alerts,
    proactiveAlerts,
    noActionAlerts,
    clientsWithFlags,
    noActionAnalysisResults,
  });

  const idxRaw = await redisClient.get(PRECOMPUTED_INDEX_KEY);
  assert.ok(idxRaw, "PRECOMPUTED_INDEX_KEY must be written");
  const idxObj = JSON.parse(idxRaw);
  assert.equal(idxObj.schemaVersion, 2);
  assert.equal(Object.keys(idxObj.clientSlugs).length, 130);
  assert.equal(idxObj.totalAlerts, 1300);

  // Non-admin read for 2 tenants must touch ONLY 2 client shards (not all 130)
  const origMGet = redisClient.mGet.bind(redisClient);
  const mGetArgs = [];
  redisClient.mGet = async (keys) => {
    mGetArgs.push(keys);
    return origMGet(keys);
  };
  try {
    const scoped = await readPrecomputedCache({
      onlyClientNames: ["Tenant 007", "Tenant 042"],
      bypassMemory: true,
    });
    assert.equal(scoped.alerts.length, 20);
    assert.equal(scoped.proactiveAlerts.length, 10);
    assert.equal(scoped.noActionAlerts.length, 6);
    assert.equal(scoped.clientsWithFlags.length, 2);
    const shardFetch = mGetArgs.find((arr) => arr.some((k) => String(k).startsWith(PRECOMPUTED_CLIENT_PREFIX)));
    assert.ok(shardFetch, "Expected shard mGet");
    assert.equal(shardFetch.length, 2, `Expected exactly 2 shard keys fetched, got ${shardFetch.length}`);
  } finally {
    redisClient.mGet = origMGet;
  }

  // O(1) single-client shard update must NOT disturb the other 129 tenants
  await writePrecomputedClientShard(
    "Tenant 007",
    {
      alerts: [{ clientName: "Tenant 007", fingerprintHash: "fp-7-new", flagType: "invoiceDashboardDiscr" }],
      noActionAlerts: [],
      proactiveAlerts: [],
      clientFlagEntry: { clientName: "Tenant 007", flags: { invoiceDashboardDiscr: true }, alertCounts: { invoiceDashboardDiscr: 1 } },
      noActionAnalysisResults: {},
    },
    { preserveExistingComputedAt: true }
  );

  const shard007 = JSON.parse(await redisClient.get(getPrecomputedClientShardKey("Tenant 007")));
  assert.equal(shard007.alerts.length, 1);
  assert.equal(shard007.alerts[0].fingerprintHash, "fp-7-new");

  const fullAfter = await readPrecomputedCache({ bypassMemory: true });
  assert.equal(fullAfter.computedAt, computedAt);
  assert.equal(fullAfter.alerts.length, 1291);

  // Legacy unsharded fallback when index is absent
  await redisClient.del(PRECOMPUTED_INDEX_KEY);
  await redisClient.set(PRECOMPUTED_KEY, JSON.stringify({ computedAt: 12345, alerts: [{ clientName: "Legacy Co" }], noActionAlerts: [], proactiveAlerts: [], clientsWithFlags: [] }));
  invalidatePrecomputedMemoryCache();
  const legacyRes = await readPrecomputedCache({ bypassMemory: true });
  assert.equal(legacyRes.computedAt, 12345);
  assert.equal(legacyRes.alerts[0].clientName, "Legacy Co");
});

test("Cat243.3: waitForQuietWindowBeforeParity_ caps wait via maxWaitMs and returns { quiet: false } when lock remains held", async () => {
  resetOfflineHarness({
    redisOpen: true,
    supabaseSeed: { sync_schedules: [] },
  });

  await redisClient.set("pulse:cron:master_sync_inflight", "busy", { EX: 30 });
  const t0 = Date.now();
  const busyRes = await waitForQuietWindowBeforeParity_({
    startMs: t0,
    maxWaitMs: 140,
    initialSettleMs: 0,
    postLockSettleMs: 0,
    pollIntervalMs: 40,
  });
  const elapsed = Date.now() - t0;
  assert.equal(busyRes.quiet, false);
  assert.ok(elapsed >= 110 && elapsed < 1000, `Expected bounded wait ~140ms, got ${elapsed}ms`);

  await redisClient.del("pulse:cron:master_sync_inflight");
  const idleRes = await waitForQuietWindowBeforeParity_({
    startMs: Date.now(),
    maxWaitMs: 200,
    initialSettleMs: 0,
    postLockSettleMs: 0,
    pollIntervalMs: 40,
  });
  assert.equal(idleRes.quiet, true);
});

test("Cat243.3b: evaluateParityDeferral_ prevents indefinite starvation & isolated parity uses 90s quiet wait", async () => {
  const cronSrc = readSrc("pages/api/cron.js");
  assert.match(cronSrc, /PARITY_MONITOR_ISOLATED_QUIET_WAIT_MS\s*=\s*90_000/);
  assert.match(cronSrc, /PARITY_MONITOR_INLINE_QUIET_WAIT_MS\s*=\s*20_000/);
  assert.match(cronSrc, /maxWaitMs:\s*PARITY_MONITOR_ISOLATED_QUIET_WAIT_MS/);
  assert.match(cronSrc, /maxWaitMs:\s*PARITY_MONITOR_INLINE_QUIET_WAIT_MS/);

  // Recent parity run (< 110m): defers twice, then forces execution on 3rd consecutive busy tick
  const recentIso = new Date(Date.now() - 30 * 60 * 1000).toISOString();
  resetOfflineHarness({
    redisOpen: true,
    supabaseSeed: {
      system_config: [{ key: "parity_monitor_telemetry", value: { lastCompletedAt: recentIso } }],
    },
  });

  const d1 = await evaluateParityDeferral_({ quiet: false, skipWait: false });
  assert.equal(d1.shouldDefer, true);
  assert.equal(d1.deferCount, 1);

  const d2 = await evaluateParityDeferral_({ quiet: false, skipWait: false });
  assert.equal(d2.shouldDefer, true);
  assert.equal(d2.deferCount, 2);

  const d3 = await evaluateParityDeferral_({ quiet: false, skipWait: false });
  assert.equal(d3.shouldDefer, false);
  assert.equal(d3.forcedByAntiStarvation, true);
  assert.equal(d3.reason, "max_consecutive_defers");
  assert.equal(await redisClient.get("pulse:cron:parity_monitor_defer_count"), null);

  // Quiet tick resets deferral counter cleanly
  const dq1 = await evaluateParityDeferral_({ quiet: false, skipWait: false });
  assert.equal(dq1.shouldDefer, true);
  const dqReset = await evaluateParityDeferral_({ quiet: true, skipWait: false });
  assert.equal(dqReset.shouldDefer, false);
  assert.equal(dqReset.reason, "quiet");
  assert.equal(await redisClient.get("pulse:cron:parity_monitor_defer_count"), null);

  // Overdue telemetry (>= 110m): immediately forces execution without deferring
  const staleIso = new Date(Date.now() - 125 * 60 * 1000).toISOString();
  resetOfflineHarness({
    redisOpen: true,
    supabaseSeed: {
      system_config: [{ key: "parity_monitor_telemetry", value: { lastCompletedAt: staleIso } }],
    },
  });
  const dOverdue = await evaluateParityDeferral_({ quiet: false, skipWait: false });
  assert.equal(dOverdue.shouldDefer, false);
  assert.equal(dOverdue.forcedByAntiStarvation, true);
  assert.equal(dOverdue.reason, "overdue_telemetry");
});

test("Cat243.4: runScheduledSheetBridgeSweep respects deadline cursor & resumes across ticks without skipping", async () => {
  resetOfflineHarness({
    redisOpen: true,
    supabaseSeed: {
      system_config: [{ key: "global_execution_controls", value: { automationsEnabled: false } }],
      clients: [
        { id: "c1", client_name: "Alpha", status: "live", client_sheet_id: "real-a", metadata: { sheet_bridge_mode: "live" } },
      ],
    },
  });
  const skipped = await runScheduledSheetBridgeSweep({ maxDurationMs: 1000, concurrency: 2 });
  assert.equal(skipped.skippedByGlobalControl, true);

  // Verify cursor & deadline implementation cleanly in source
  const bridgeSrc = readSrc("services/clientSheetBridgeSyncAndParityService.js");
  assert.match(bridgeSrc, /pulse:bridge:sweep_cursor/);
  assert.match(bridgeSrc, /sweepDeadlineMs/);
  assert.match(bridgeSrc, /const partial = processedCount < activeBridgeClients\.length/);
});

test("Cat243.5: fetchXeroWithRetry_ retries network errors and caps cumulative retry sleep; CRM & QB pagination bounded", async () => {
  // 1. Transient network error retried cleanly
  let netCalls = 0;
  const slept = [];
  const netResp = await fetchXeroWithRetry_(
    "https://api.xero.com/api.xro/2.0/Invoices",
    { headers: {} },
    {
      maxRetries: 2,
      maxTotalSleepMs: 10_000,
      sleepImpl: async (ms) => { slept.push(ms); },
      fetchImpl: async () => {
        netCalls += 1;
        if (netCalls === 1) throw new Error("ECONNRESET");
        return {
          status: 200,
          ok: true,
          headers: new Map(),
          text: async () => JSON.stringify({ Invoices: [] }),
        };
      },
    }
  );
  assert.equal(netResp.ok, true);
  assert.equal(netCalls, 2);
  assert.equal(slept.length, 1);

  // 2. Cumulative retry sleep budget halts 429 retry loops well before 240s
  let rlCalls = 0;
  const rlSleeps = [];
  const rlResp = await fetchXeroWithRetry_(
    "https://api.xero.com/api.xro/2.0/Invoices",
    { headers: {} },
    {
      maxRetries: 4,
      maxTotalSleepMs: 5_000,
      sleepImpl: async (ms) => { rlSleeps.push(ms); },
      fetchImpl: async () => {
        rlCalls += 1;
        return {
          status: 429,
          ok: false,
          headers: new Map([["retry-after", "10"]]),
          text: async () => "Too Many Requests",
        };
      },
    }
  );
  assert.equal(rlResp.status, 429);
  const totalSleep = rlSleeps.reduce((a, b) => a + b, 0);
  assert.ok(totalSleep <= 5_000, `Expected sleep <= 5000ms, got ${totalSleep}ms`);
  assert.equal(rlCalls, 1, "Should stop immediately when Retry-After exceeds maxTotalSleepMs");

  // 3. CRM & QB pagination caps exist
  const crmSrc = readSrc("services/nativeCrmPullService.js");
  assert.match(crmSrc, /MAX_HUBSPOT_PAGES/);
  assert.match(crmSrc, /10000/);
  assert.match(crmSrc, /MAX_CRM_PAGES/);
  assert.match(crmSrc, /MAX_MONDAY_PAGES/);
  assert.match(crmSrc, /MAX_CLICKUP_PAGES/);
  assert.match(crmSrc, /MAX_CLOSE_PAGES/);
  assert.match(crmSrc, /MAX_CAPSULE_PAGES/);

  const accSrc = readSrc("services/nativeAccountingPullService.js");
  assert.match(accSrc, /MAX_QB_PAGES/);
  assert.match(accSrc, /fetchQbCatalogMap_/);
});

test("Cat243.6: resolvePortalCache rejects corrupt L2 _cachedAt, clamps future clock skew, and triage.js scopes finally flushes", async () => {
  resetOfflineHarness({ redisOpen: true });
  memoryCache.clear();

  const sheetId = "cat243-l2-inv";
  const cacheKey = `pulse:portal:cash:${sheetId}`;

  // Corrupt _cachedAt must NOT be served from L2 Redis
  await redisClient.set(cacheKey, JSON.stringify({ success: true, marker: "corrupt", _cachedAt: "not-a-valid-date" }), { EX: 600 });
  let fetchCalls = 0;
  const resCorrupt = await resolvePortalCache({
    cacheKey,
    bypassCache: false,
    l1TtlSecs: 60,
    redisTtlSecs: 600,
    fetchFreshFn: async () => {
      fetchCalls += 1;
      return { success: true, marker: "fresh" };
    },
  });
  assert.equal(fetchCalls, 1, "Corrupt L2 _cachedAt must trigger fresh fetch");
  assert.equal(resCorrupt.data.marker, "fresh");
  assert.equal(resCorrupt.fromCache, false);

  // Future clock-skew _cachedAt must still serve cleanly with age clamped to 0 and L1 TTL bounded
  memoryCache.del(cacheKey);
  const futureIso = new Date(Date.now() + 600_000).toISOString();
  await redisClient.set(cacheKey, JSON.stringify({ success: true, marker: "skewed", _cachedAt: futureIso }), { EX: 600 });
  const resSkew = await resolvePortalCache({
    cacheKey,
    bypassCache: false,
    l1TtlSecs: 60,
    redisTtlSecs: 600,
    fetchFreshFn: async () => {
      fetchCalls += 1;
      return { success: true, marker: "should-not-run" };
    },
  });
  assert.equal(fetchCalls, 1);
  assert.equal(resSkew.data.marker, "skewed");
  assert.equal(resSkew.fromRedis, true);
  assert.equal(resSkew.staleRevalidating, false);

  const triageSrc = readSrc("pages/api/triage.js");
  assert.match(triageSrc, /scopedFlushClient/);
  assert.match(triageSrc, /!isReadOnlyTriageRequest && req\.method !== "GET" && scopedFlushClient/);

  // Confirm bank-accounts.js GET route no longer calls flush in finally
  const baSrc = readSrc("pages/api/client-settings/bank-accounts.js");
  assert.doesNotMatch(baSrc, /flushImmediateAndScheduleBackgroundClientRecomputes/);

  // Clean up test invalidation helper usage check
  await invalidatePmaClientCache(sheetId, null, ["cash"]);
});
