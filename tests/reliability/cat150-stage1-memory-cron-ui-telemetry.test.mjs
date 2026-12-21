import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createBoundedMap, safeCloneCacheValue } from "../../utils/boundedLruMap.js";
import { memoryCache } from "../../services/cacheService.js";
import {
  evaluateUiCrashEvents_,
  recordUiCrashEvent,
  readUiCrashTelemetryState,
  clearUiCrashTelemetry,
  _resetUiCrashFallbackForTest,
} from "../../services/apiErrorTelemetryService.js";

const APP_ROOT = path.resolve(process.cwd());

export const name = "cat150-stage1-memory-cron-ui-telemetry";

export async function run() {
  // 1. BoundedLruMap enforces maxEntries, LRU order, expiry sweep, and onEvict hook
  const evicted = [];
  let now = 1000;
  const map = createBoundedMap(3, {
    isExpired: (e) => e.exp <= now,
    onEvict: (k) => evicted.push(k),
  });
  map.set("a", { v: 1, exp: 5000 });
  map.set("b", { v: 2, exp: 1200 });
  map.set("c", { v: 3, exp: 5000 });
  // Access "a" so "b" is oldest
  assert.equal(map.get("a")?.v, 1);
  // Advance past "b" expiry; setting "d" should sweep "b" first without evicting "a" or "c"
  now = 1500;
  map.set("d", { v: 4, exp: 5000 });
  assert.equal(map.size, 3);
  assert.equal(map.has("a"), true);
  assert.equal(map.has("c"), true);
  assert.equal(map.has("d"), true);
  assert.equal(map.has("b"), false);
  assert.deepEqual(evicted, ["b"]);
  // Adding "e" evicts oldest live key ("c", because "a" was accessed before "d" and after "c")
  map.set("e", { v: 5, exp: 5000 });
  assert.equal(map.size, 3);
  assert.equal(map.has("c"), false);
  assert.equal(map.has("e"), true);

  // 2. safeCloneCacheValue prevents in-place mutation of nested objects
  const orig = { role: "Admin", nested: { salary: 50000 } };
  const cloned = safeCloneCacheValue(orig);
  cloned.nested.salary = 0;
  assert.equal(orig.nested.salary, 50000);

  // 3. memoryCache isolates returned objects against in-place mutation and enforces LRU cap
  const testPrefix = `cat150_test_${Date.now()}_`;
  memoryCache.set(`${testPrefix}mut`, { ok: true, secret: "keep" }, 60);
  const read1 = memoryCache.get(`${testPrefix}mut`);
  assert.equal(read1.secret, "keep");
  read1.secret = "REDACTED";
  const read2 = memoryCache.get(`${testPrefix}mut`);
  assert.equal(read2.secret, "keep", "memoryCache must return cloned objects to prevent cross-request mutation");
  memoryCache.del(`${testPrefix}mut`);

  // 4. UI crash telemetry scrubs PII/tokens, respects acknowledgement timestamp, and escalates at 3+ events
  _resetUiCrashFallbackForTest();
  await recordUiCrashEvent(
    {
      route: "/pulse/550e8400-e29b-41d4-a716-446655440000?token=secret123",
      error: "TypeError for user@example.com with Bearer abcdef1234567890",
      component: "at BudgetView (webpack:///budget.js:12)",
      role: "Standard",
    },
    { forceRecord: true }
  );
  const state1 = await readUiCrashTelemetryState();
  assert.ok(state1.events.length >= 1);
  const ev = state1.events[0];
  assert.equal(ev.route, "/pulse/:id");
  assert.ok(!ev.error.includes("user@example.com"), "Email must be scrubbed from UI crash telemetry");
  assert.ok(!ev.error.includes("abcdef1234567890"), "Bearer token must be scrubbed from UI crash telemetry");

  const nowMs = Date.now();
  const warnIssue = evaluateUiCrashEvents_({
    events: [{ at: new Date(nowMs - 60_000).toISOString(), route: "/pma", error: "Boom", component: "HomeView" }],
    now: nowMs,
    ackedAtMs: 0,
  });
  assert.equal(warnIssue.id, "ui_client_crashes");
  assert.equal(warnIssue.severity, "warning");
  assert.equal(warnIssue.immediateEmail, false);

  const critIssue = evaluateUiCrashEvents_({
    events: [
      { at: new Date(nowMs - 60_000).toISOString(), route: "/pma", error: "Boom 1" },
      { at: new Date(nowMs - 50_000).toISOString(), route: "/pma", error: "Boom 2" },
      { at: new Date(nowMs - 40_000).toISOString(), route: "/pulse", error: "Boom 3" },
    ],
    now: nowMs,
    ackedAtMs: 0,
  });
  assert.equal(critIssue.severity, "critical");
  assert.equal(critIssue.immediateEmail, true);
  assert.equal(critIssue.totalCount, 3);
  assert.equal(critIssue.distinctRoutes, 2);

  const clearedIssue = evaluateUiCrashEvents_({
    events: [{ at: new Date(nowMs - 60_000).toISOString(), route: "/pma", error: "Boom" }],
    now: nowMs,
    ackedAtMs: nowMs - 10_000,
  });
  assert.equal(clearedIssue, null);
  await clearUiCrashTelemetry({ now: nowMs });
  _resetUiCrashFallbackForTest();

  // 5. Cron coordinator isolates backup & external sheet links and relocates settle loops
  const cronSrc = fs.readFileSync(path.join(APP_ROOT, "pages/api/cron.js"), "utf8");
  assert.ok(cronSrc.includes("onlyDailyBackup"), "cron.js must isolate daily backup sweep");
  assert.ok(cronSrc.includes("onlyExternalSheetLinks"), "cron.js must isolate external sheet link sync");
  assert.ok(cronSrc.includes("waitForQuietWindowBeforeIntegrity_"), "cron.js must extract integrity settle wait");
  assert.ok(cronSrc.includes("waitForQuietWindowBeforeParity_"), "cron.js must extract parity settle wait");

  // 6. Browser caches & polling guards exist
  const modalCacheSrc = fs.readFileSync(path.join(APP_ROOT, "utils/sheetModalCache.js"), "utf8");
  assert.ok(modalCacheSrc.includes("createBoundedMap"), "sheetModalCache.js must use bounded LRU maps");
  const taskCtxSrc = fs.readFileSync(path.join(APP_ROOT, "contexts/TaskContext.js"), "utf8");
  assert.ok(taskCtxSrc.includes("visibilityState"), "TaskContext.js must pause polling when tab is hidden");
  const appLogSrc = fs.readFileSync(path.join(APP_ROOT, "components/AppLogView.jsx"), "utf8");
  assert.ok(appLogSrc.includes("visibilityState"), "AppLogView.jsx must pause polling when tab is hidden");

  return { passed: true, checks: 6 };
}

if (import.meta.url === `file://${process.argv[1].replace(/\\/g, "/")}` || process.argv[1]?.endsWith("cat150-stage1-memory-cron-ui-telemetry.test.mjs")) {
  run()
    .then((res) => {
      console.log(`PASS ${name}:`, JSON.stringify(res));
    })
    .catch((err) => {
      console.error(`FAIL ${name}:`, err);
      process.exit(1);
    });
}
