import { readModuleFamilySource } from "./helpers/readSplitSource.mjs";
import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const { createPmaClientCacheStore } = await import("../../utils/pmaClientCacheStore.js");
const {
  memoryCache,
  resolvePortalCache,
  invalidatePmaClientCache,
} = await import("../../services/cacheService.js");
const { redisClient } = await import("../../services/redisClient.js");

test("Frontend cache store: invalidate clears cross-screen keys and rejects stale in-flight prefetches", () => {
  const store = createPmaClientCacheStore(12);
  const clientId = "anrpr-client-sheet-1";

  const epochBefore = store.getEpoch();
  assert.equal(
    store.set(clientId, "invoice_jobs_active", { jobs: [{ jobName: "Old Job" }] }, epochBefore),
    true
  );
  assert.equal(
    store.set(clientId, "invoice_jobs_all", { jobs: [{ jobName: "Old Job" }] }, epochBefore),
    true
  );
  assert.equal(
    store.set(clientId, "direct_costs_jobs_active", { jobs: [{ jobName: "Old Job" }] }, epochBefore),
    true
  );
  assert.equal(
    store.set(clientId, "retainer_jobs", { jobs: [{ jobName: "Old Retainer" }] }, epochBefore),
    true
  );

  // Simulate an in-flight prefetch captured before job creation
  const stalePrefetchEpoch = store.getEpoch();

  // Job created -> full client cache invalidated
  const nextEpoch = store.invalidate(clientId);
  assert.ok(nextEpoch > stalePrefetchEpoch);

  assert.equal(store.get(clientId, "invoice_jobs_active"), null);
  assert.equal(store.get(clientId, "invoice_jobs_all"), null);
  assert.equal(store.get(clientId, "direct_costs_jobs_active"), null);
  assert.equal(store.get(clientId, "retainer_jobs"), null);

  // Stale in-flight prefetch finishes after invalidation -> must be dropped
  assert.equal(
    store.set(clientId, "invoice_jobs_active", { jobs: [{ jobName: "Stale Prefetch Job" }] }, stalePrefetchEpoch),
    false
  );
  assert.equal(store.get(clientId, "invoice_jobs_active"), null);

  // Post-invalidation fetch captured in the same millisecond -> must be accepted
  const epochAfter = store.getEpoch();
  assert.equal(
    store.set(
      clientId,
      "invoice_jobs_active",
      { jobs: [{ jobName: "White Factory show Feb 27" }] },
      epochAfter
    ),
    true
  );
  const entry = store.get(clientId, "invoice_jobs_active");
  assert.equal(entry?.data?.jobs?.[0]?.jobName, "White Factory show Feb 27");
});

test("Frontend cache store: scoped invalidation only clears target keys and preserves others", () => {
  const store = createPmaClientCacheStore(12);
  const clientId = "anrpr-client-sheet-2";

  const e0 = store.getEpoch();
  store.set(clientId, "invoice_jobs_active", { jobs: ["A"] }, e0);
  store.set(clientId, "retainer_jobs", { jobs: ["R"] }, e0);

  const staleInvEpoch = store.getEpoch();
  store.invalidate(clientId, ["invoice_jobs_active"]);

  assert.equal(store.get(clientId, "invoice_jobs_active"), null);
  assert.deepEqual(store.get(clientId, "retainer_jobs")?.data, { jobs: ["R"] });

  // Stale write to invalidated key is rejected, while write to untouched key succeeds
  assert.equal(store.set(clientId, "invoice_jobs_active", { jobs: ["Stale"] }, staleInvEpoch), false);
  assert.equal(store.set(clientId, "retainer_jobs", { jobs: ["R2"] }, staleInvEpoch), true);
  assert.deepEqual(store.get(clientId, "retainer_jobs")?.data, { jobs: ["R2"] });
});

test("Backend cacheService: cross-instance invalidation timestamp busts stale local L1 memoryCache", async () => {
  resetOfflineHarness();
  memoryCache.clear();

  const sheetId = "sheet-cross-instance-anrpr";
  const cacheKey = `pulse:pma:invoice_jobs:${sheetId}:active`;
  let fetchCount = 0;

  // 1. Instance A populates L1 + Redis
  const first = await resolvePortalCache({
    cacheKey,
    bypassCache: false,
    l1TtlSecs: 120,
    redisTtlSecs: 86400,
    isValidPayload: (c) => c && Array.isArray(c.jobs),
    fetchFreshFn: async () => {
      fetchCount++;
      return { success: true, jobs: [{ client: "Existing", jobName: "Job 1" }] };
    },
  });
  assert.equal(first.fromCache, false);
  assert.equal(first.data.jobs.length, 1);
  assert.equal(fetchCount, 1);

  // Confirm subsequent read hits local L1 memory
  const second = await resolvePortalCache({
    cacheKey,
    bypassCache: false,
    l1TtlSecs: 120,
    redisTtlSecs: 86400,
    isValidPayload: (c) => c && Array.isArray(c.jobs),
    fetchFreshFn: async () => {
      fetchCount++;
      return { success: true, jobs: [] };
    },
  });
  assert.equal(second.fromMemory, true);
  assert.equal(fetchCount, 1);

  // 2. Simulate Instance B invalidating Redis (deletes Redis key & writes pulse:cache_inv_ts:<id>),
  //    while Instance A's local L1 memoryCache still holds the old entry.
  const staleLocalEntry = memoryCache.getWithMeta(cacheKey);
  await invalidatePmaClientCache(sheetId, null, ["jobs", "invoices"]);
  // Restore local L1 entry to mimic another serverless instance whose L1 wasn't touched
  memoryCache.cache.set(cacheKey, {
    value: staleLocalEntry.value,
    storedAt: staleLocalEntry.storedAt,
    expiry: staleLocalEntry.expiry,
  });

  // 3. Instance A reads again with bypassCache: false -> must detect invTs >= storedAt, discard L1, and fetch fresh!
  const third = await resolvePortalCache({
    cacheKey,
    bypassCache: false,
    l1TtlSecs: 120,
    redisTtlSecs: 86400,
    isValidPayload: (c) => c && Array.isArray(c.jobs),
    fetchFreshFn: async () => {
      fetchCount++;
      return {
        success: true,
        jobs: [
          { client: "Belka", jobName: "White Factory show Feb 27" },
          { client: "Existing", jobName: "Job 1" },
        ],
      };
    },
  });
  assert.equal(third.fromCache, false);
  assert.equal(fetchCount, 2);
  assert.equal(third.data.jobs[0].jobName, "White Factory show Feb 27");

  // 4. Subsequent read hits fresh L1 (storedAt > invTs) without refetching
  const fourth = await resolvePortalCache({
    cacheKey,
    bypassCache: false,
    l1TtlSecs: 120,
    redisTtlSecs: 86400,
    isValidPayload: (c) => c && Array.isArray(c.jobs),
    fetchFreshFn: async () => {
      fetchCount++;
      return { success: true, jobs: [] };
    },
  });
  assert.equal(fourth.fromMemory, true);
  assert.equal(fetchCount, 2);
  assert.equal(fourth.data.jobs[0].jobName, "White Factory show Feb 27");
});

test("Backend cacheService: unrelated-scope invTs refreshes L1 from surviving Redis entry and hits L1 afterwards", async () => {
  resetOfflineHarness();
  memoryCache.clear();

  const sheetId = "sheet-unrelated-scope-anrpr";
  const cacheKey = `pulse:pma:invoice_jobs:${sheetId}:active`;
  let fetchCount = 0;

  await resolvePortalCache({
    cacheKey,
    bypassCache: false,
    l1TtlSecs: 120,
    redisTtlSecs: 86400,
    isValidPayload: (c) => c && Array.isArray(c.jobs),
    fetchFreshFn: async () => {
      fetchCount++;
      return {
        success: true,
        jobs: [{ client: "Belka", jobName: "White Factory show Feb 27" }],
      };
    },
  });
  assert.equal(fetchCount, 1);

  // Another instance invalidates an unrelated scope ("cash"), bumping pulse:cache_inv_ts:<id>
  // while leaving pulse:pma:invoice_jobs:<id>:active intact in Redis.
  const prevMem = memoryCache.getWithMeta(cacheKey);
  await invalidatePmaClientCache(sheetId, null, ["cash"]);
  memoryCache.cache.set(cacheKey, {
    value: prevMem.value,
    storedAt: prevMem.storedAt,
    expiry: prevMem.expiry,
  });
  assert.ok(await redisClient.get(cacheKey), "invoice_jobs key should remain in Redis on cash-only invalidation");

  // First read after unrelated invTs falls back to Redis and repopulates L1 with storedAt > invTs
  const afterCashInv = await resolvePortalCache({
    cacheKey,
    bypassCache: false,
    l1TtlSecs: 120,
    redisTtlSecs: 86400,
    isValidPayload: (c) => c && Array.isArray(c.jobs),
    fetchFreshFn: async () => {
      fetchCount++;
      return { success: true, jobs: [] };
    },
  });
  assert.equal(afterCashInv.fromRedis, true);
  assert.equal(fetchCount, 1);

  // Second read hits local L1 directly without calling fetchFreshFn
  const nextRead = await resolvePortalCache({
    cacheKey,
    bypassCache: false,
    l1TtlSecs: 120,
    redisTtlSecs: 86400,
    isValidPayload: (c) => c && Array.isArray(c.jobs),
    fetchFreshFn: async () => {
      fetchCount++;
      return { success: true, jobs: [] };
    },
  });
  assert.equal(nextRead.fromMemory, true);
  assert.equal(fetchCount, 1);
});

test("Structural guard: job & item mutation handlers await invalidatePmaClientCache before HTTP 200", () => {
  const jobsSvc = readModuleFamilySource(process.cwd(), "services/workspacesJobsService.js");
  const itemsSvc = fs.readFileSync(
    path.join(process.cwd(), "services/workspacesItemsService.js"),
    "utf8"
  );
  const viewsSvc = fs.readFileSync(
    path.join(process.cwd(), "services/viewsService.js"),
    "utf8"
  );

  // Every invalidatePmaClientCache call in handleAddNewJob and handleCreateJobFromInvoice must be awaited
  const addNewJobSection = jobsSvc.slice(
    jobsSvc.indexOf("export async function handleAddNewJob("),
    jobsSvc.indexOf("export async function handleMarkPipelineCopied(")
  );
  const createFromInvSection = jobsSvc.slice(
    jobsSvc.indexOf("export async function handleCreateJobFromInvoice("),
    jobsSvc.indexOf("export async function handleAddNewJob(")
  );

  for (const [name, section] of [
    ["handleAddNewJob", addNewJobSection],
    ["handleCreateJobFromInvoice", createFromInvSection],
  ]) {
    const matches = section.match(/.*invalidatePmaClientCache\(/g) || [];
    assert.ok(matches.length >= 3, `${name} should have >=3 invalidatePmaClientCache calls, got ${matches.length}`);
    for (const line of matches) {
      assert.match(line, /\bawait\s+invalidatePmaClientCache\(/, `${name} has unawaited call: ${line.trim()}`);
    }
  }

  for (const [label, src] of [
    ["workspacesItemsService.js", itemsSvc],
    ["viewsService.js", viewsSvc],
  ]) {
    const lines = src.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].includes("invalidatePmaClientCache(")) {
        assert.match(
          lines[i],
          /\bawait\s+invalidatePmaClientCache\(/,
          `${label}:${i + 1} has unawaited invalidatePmaClientCache: ${lines[i].trim()}`
        );
      }
    }
  }
});

test("Backend invalidatePmaClientCache clears Stage 1 mode-prefixed jobs keys and preserves unrelated cash invalidation", async () => {
  resetOfflineHarness();
  memoryCache.clear();

  const sheetId = "sheet-stage1-mode-keys";
  const pureJobsKey = `pulse:pma:jobs:${sheetId}:pure_entity:All`;
  const legacyJobsKey = `pulse:pma:jobs:${sheetId}:legacy_grid:All`;
  const pureConfKey = `pulse:pma:jobs:${sheetId}:pure_entity:Confirmed`;
  const invJobsActiveKey = `pulse:pma:invoice_jobs:${sheetId}:active`;
  const cashKey = `pulse:portal:cash:${sheetId}`;

  await redisClient.set(pureJobsKey, JSON.stringify({ success: true, jobs: [{ jobName: "Job A" }] }));
  await redisClient.set(legacyJobsKey, JSON.stringify({ success: true, jobs: [{ jobName: "Job A" }] }));
  await redisClient.set(pureConfKey, JSON.stringify({ success: true, jobs: [{ jobName: "Job A" }] }));
  await redisClient.set(invJobsActiveKey, JSON.stringify({ success: true, jobs: [{ jobName: "Job A" }] }));
  await redisClient.set(cashKey, JSON.stringify({ success: true, cash: [] }));

  // Scoped "cash" invalidation must NOT delete Stage 1 jobs keys or invoice_jobs keys
  await invalidatePmaClientCache(sheetId, null, ["cash"]);
  assert.notEqual(await redisClient.get(pureJobsKey), null);
  assert.notEqual(await redisClient.get(legacyJobsKey), null);
  assert.notEqual(await redisClient.get(invJobsActiveKey), null);
  assert.equal(await redisClient.get(cashKey), null);

  // Scoped ["jobs", "invoices"] invalidation MUST delete Stage 1 jobs keys & invoice_jobs keys
  await invalidatePmaClientCache(sheetId, null, ["jobs", "invoices"]);
  assert.equal(await redisClient.get(pureJobsKey), null);
  assert.equal(await redisClient.get(legacyJobsKey), null);
  assert.equal(await redisClient.get(pureConfKey), null);
  assert.equal(await redisClient.get(invJobsActiveKey), null);
});

test("Structural guard: Alert accept and unsnooze handlers invalidate/reload frontend cached client data on success", () => {
  const triagePage = fs.readFileSync(
    path.join(process.cwd(), "pages/triage.jsx"),
    "utf8"
  );
  const triageHook = fs.readFileSync(
    path.join(process.cwd(), "hooks/useTriageEngine.js"),
    "utf8"
  );
  const snoozedView = fs.readFileSync(
    path.join(process.cwd(), "components/alerts/SnoozedAlertsTabView.jsx"),
    "utf8"
  );

  assert.equal(fs.existsSync(path.join(process.cwd(), "components/TasksView.jsx")), false, "TasksView.jsx must be retired");
  assert.match(triagePage, /invalidateCachedClientData/, "pages/triage.jsx must destructure invalidateCachedClientData");
  assert.match(triageHook, /invalidateCachedClientData\(/, "hooks/useTriageEngine.js must invoke invalidateCachedClientData after accepting an option");
  assert.match(snoozedView, /reloadFromCache/, "components/alerts/SnoozedAlertsTabView.jsx must invoke reloadFromCache after unsnoozing");
});
