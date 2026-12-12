import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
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
  invalidateGlobalExecutionControlsCache,
} = await import("../../services/globalExecutionControlsService.js");
const {
  resolveSweepPriorProgress_,
  runBackgroundTriageRefresh,
} = await import("../../services/triageSweepService.js");

const TEST_CRON_SECRET = "test-cat91-cron-secret";
const TEST_AC_ID = "12B2zv_2GVqFvjCECIPTF-CMzSwTAD3dZU-R5INy0X9M";

test("Cat91.1: resolveSweepPriorProgress_ handles startIdx=0, explicit counters, Redis recovery, and slice inference", () => {
  const nowMs = Date.UTC(2026, 11, 12, 15, 0, 0);
  const clientRows = Array.from({ length: 13 }, (_, idx) => ({
    clientName: `Client ${idx + 1}`,
    setupMode: idx === 2, // 1 setup client inside first 10 -> 9 live clients
  }));

  // 1. startIdx === 0 always starts from zero regardless of prior body/cache
  assert.deepEqual(
    resolveSweepPriorProgress_({
      reqBody: { priorClientsChecked: 9, priorErrors: 2, priorErrorDetails: [{ clientName: "X" }] },
      startIdx: 0,
      clientRows,
      cachedProgress: { nextIdx: 0, clientsChecked: 5, errors: 1, updatedAt: nowMs },
      nowMs,
    }),
    { priorClientsChecked: 0, priorErrors: 0, priorErrorDetails: [], source: "start" }
  );

  // 2. Explicit priorClientsChecked is trusted verbatim (preserves partial-failure counts without inflating)
  const errDetail = [{ clientName: "Client 7", step: "client_sweep", error: "Timeout" }];
  assert.deepEqual(
    resolveSweepPriorProgress_({
      reqBody: { priorClientsChecked: 9, priorErrors: 1, priorErrorDetails: errDetail },
      startIdx: 10,
      clientRows,
      cachedProgress: { nextIdx: 10, clientsChecked: 10, errors: 0, updatedAt: nowMs },
      nowMs,
    }),
    { priorClientsChecked: 9, priorErrors: 1, priorErrorDetails: errDetail, source: "explicit" }
  );

  // 3. Explicit priorClientsChecked: 0 is preserved verbatim
  assert.deepEqual(
    resolveSweepPriorProgress_({
      reqBody: { priorClientsChecked: 0, priorErrors: 5 },
      startIdx: 10,
      clientRows,
      cachedProgress: { nextIdx: 10, clientsChecked: 10, errors: 0, updatedAt: nowMs },
      nowMs,
    }),
    { priorClientsChecked: 0, priorErrors: 5, priorErrorDetails: [], source: "explicit" }
  );

  // 4. Omitted priorClientsChecked recovers exact count + errors from fresh matching Redis cache
  assert.deepEqual(
    resolveSweepPriorProgress_({
      reqBody: {},
      startIdx: 10,
      clientRows,
      cachedProgress: {
        nextIdx: 10,
        clientsChecked: 8,
        errors: 1,
        errorDetails: errDetail,
        updatedAt: nowMs - 60_000,
      },
      nowMs,
    }),
    { priorClientsChecked: 8, priorErrors: 1, priorErrorDetails: errDetail, source: "redis" }
  );

  // 5. Omitted priorClientsChecked with stale (>10m), mismatched nextIdx, or null Redis falls back to live slice
  assert.deepEqual(
    resolveSweepPriorProgress_({
      reqBody: {},
      startIdx: 10,
      clientRows,
      cachedProgress: { nextIdx: 10, clientsChecked: 5, errors: 0, updatedAt: nowMs - 601_000 },
      nowMs,
    }),
    { priorClientsChecked: 9, priorErrors: 0, priorErrorDetails: [], source: "inferred_slice" }
  );
  assert.deepEqual(
    resolveSweepPriorProgress_({
      reqBody: {},
      startIdx: 10,
      clientRows,
      cachedProgress: { nextIdx: 5, clientsChecked: 5, errors: 0, updatedAt: nowMs - 5_000 },
      nowMs,
    }),
    { priorClientsChecked: 9, priorErrors: 0, priorErrorDetails: [], source: "inferred_slice" }
  );
  assert.deepEqual(
    resolveSweepPriorProgress_({
      reqBody: {},
      startIdx: 10,
      clientRows,
      cachedProgress: null,
      nowMs,
    }),
    { priorClientsChecked: 9, priorErrors: 0, priorErrorDetails: [], source: "inferred_slice" }
  );
});

test("Cat91.2: runBackgroundTriageRefresh (chain=false) forwards cumulative priorClientsChecked, priorErrors, priorErrorDetails, and chunkSize=5", async () => {
  invalidateGlobalExecutionControlsCache();
  const f = buildPureRelationalPhase9TenantFixture({ clientId: makeSyntheticUuid(91001) });
  resetOfflineHarness({
    supabaseSeed: f.tables,
    supabaseOptions: { strictSchema: true },
  });

  const sweepPayloads = [];
  const batch2Err = [{ clientName: "Eleven", step: "client_sweep", error: "Transient 502" }];
  const prevFetch = globalThis.fetch;

  globalThis.fetch = async (_url, init = {}) => {
    const body = JSON.parse(String(init.body || "{}"));
    if (body.action === "run_flag_sweep") {
      sweepPayloads.push(body);
      if (body.startIdx === 0) {
        return new Response(
          JSON.stringify({ success: true, clientsChecked: 5, errors: 0, errorDetails: [], hasMore: true, nextIdx: 5 }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (body.startIdx === 5) {
        return new Response(
          JSON.stringify({ success: true, clientsChecked: 4, errors: 1, errorDetails: batch2Err, hasMore: true, nextIdx: 10 }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(
        JSON.stringify({ success: true, clientsChecked: 3, errors: 0, errorDetails: [], hasMore: false, nextIdx: 15 }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    if (body.action === "build_cached_alert_options") {
      return new Response(
        JSON.stringify({ success: true, hasMore: false }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    if (body.action === "store_precomputed") {
      return new Response(
        JSON.stringify({ success: true, totalAlerts: 0 }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    throw new Error(`Unexpected action in fetch stub: ${body.action}`);
  };

  try {
    const res = await runBackgroundTriageRefresh({
      baseUrl: "https://app.pulsedashboard.co.uk",
      cronSecret: TEST_CRON_SECRET,
      automationCommanderSheetId: TEST_AC_ID,
      forceProactive: true,
      chain: false,
    });
    assert.equal(res.success, true);
    assert.equal(sweepPayloads.length, 3);

    assert.equal(sweepPayloads[0].startIdx, 0);
    assert.equal(sweepPayloads[0].chunkSize, 5);
    assert.equal(sweepPayloads[0].priorClientsChecked, 0);
    assert.equal(sweepPayloads[0].priorErrors, 0);
    assert.deepEqual(sweepPayloads[0].priorErrorDetails, []);

    assert.equal(sweepPayloads[1].startIdx, 5);
    assert.equal(sweepPayloads[1].chunkSize, 5);
    assert.equal(sweepPayloads[1].priorClientsChecked, 5);
    assert.equal(sweepPayloads[1].priorErrors, 0);
    assert.deepEqual(sweepPayloads[1].priorErrorDetails, []);

    assert.equal(sweepPayloads[2].startIdx, 10);
    assert.equal(sweepPayloads[2].chunkSize, 5);
    assert.equal(sweepPayloads[2].priorClientsChecked, 9);
    assert.equal(sweepPayloads[2].priorErrors, 1);
    assert.deepEqual(sweepPayloads[2].priorErrorDetails, batch2Err);
  } finally {
    globalThis.fetch = prevFetch;
  }
});
