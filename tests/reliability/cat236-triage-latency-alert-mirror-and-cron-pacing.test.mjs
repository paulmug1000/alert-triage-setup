import "./helpers/offline-harness.mjs";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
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

const { resetOfflineHarness } = await import("./helpers/offline-harness.mjs");
const { SYSTEM_VERSION } = await import("../../config/version.js");
const {
  syncAlertMemoryRowsToPulseAlerts,
  mirrorReopenUnassignedToPulseAlerts,
  invalidateClientsAlertsExecModeCache,
} = await import("../../services/relationalAlertsService.js");
const { resetPulseAlertsSchemaStatusCache } = await import("../../services/pulseAlertsSchemaStatus.js");
const {
  fetchPaginatedMetricSeriesByScopes,
  isDagStateStale_,
} = await import("../../services/calcEngine/pureRelationalCalcEngine.js");
const { invalidatePmaClientCache } = await import("../../services/cacheService.js");
const { redisClient } = await import("../../services/redisClient.js");

const ROOT = process.cwd();
const CLIENT_ID = "11111111-1111-4111-8111-111111111111";
const LIVE_INV_ID = "22222222-2222-4222-8222-222222222222";
const DELETED_JOB_ID = "33333333-3333-4333-8333-333333333333";
const EXISTING_ALERT_ID = "44444444-4444-4444-8444-444444444444";

function createSpySupabase(seed = {}) {
  const tables = new Map();
  for (const [k, rows] of Object.entries(seed)) {
    tables.set(k, (rows || []).map((r) => ({ ...r })));
  }
  const ops = [];

  const getRows = (t) => {
    if (!tables.has(t)) tables.set(t, []);
    return tables.get(t);
  };

  const applyFilters = (rows, filters) =>
    rows.filter((row) =>
      filters.every((f) => {
        if (f.op === "eq") return String(row[f.col] ?? "") === String(f.val ?? "");
        if (f.op === "in") return f.vals.some((v) => String(row[f.col] ?? "") === String(v ?? ""));
        if (f.op === "neq") return String(row[f.col] ?? "") !== String(f.val ?? "");
        return true;
      })
    );

  return {
    ops,
    tables,
    from(table) {
      const state = {
        table,
        action: "select",
        filters: [],
        usedIn: false,
        usedRange: false,
        payload: null,
        onConflict: null,
        single: false,
        maybeSingle: false,
        limit: null,
      };
      const exec = () => {
        ops.push({
          table: state.table,
          action: state.action,
          usedIn: state.usedIn,
          usedRange: state.usedRange,
          filters: state.filters.map((f) => ({ op: f.op, col: f.col, count: f.vals ? f.vals.length : 1 })),
        });
        const rows = getRows(table);
        if (state.action === "select") {
          let matched = applyFilters(rows, state.filters);
          if (state.limit !== null) matched = matched.slice(0, state.limit);
          if (state.single) {
            return matched[0] ? { data: { ...matched[0] }, error: null } : { data: null, error: { code: "PGRST116", message: "No row" } };
          }
          if (state.maybeSingle) {
            return { data: matched[0] ? { ...matched[0] } : null, error: null };
          }
          return { data: matched.map((r) => ({ ...r })), error: null };
        }
        if (state.action === "upsert") {
          const items = Array.isArray(state.payload) ? state.payload : [state.payload];
          const conflictCols = String(state.onConflict || "id")
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean);
          const out = [];
          for (const item of items) {
            const idx = rows.findIndex((r) =>
              conflictCols.every((c) => String(r[c] ?? "") === String(item[c] ?? ""))
            );
            if (idx >= 0) {
              rows[idx] = { ...rows[idx], ...item };
              out.push({ ...rows[idx] });
            } else {
              const inserted = { id: item.id || crypto.randomUUID(), ...item };
              rows.push(inserted);
              out.push({ ...inserted });
            }
          }
          return { data: out, error: null };
        }
        if (state.action === "update") {
          const matched = applyFilters(rows, state.filters);
          for (const r of matched) Object.assign(r, state.payload);
          return { data: matched.map((r) => ({ ...r })), error: null };
        }
        return { data: [], error: null };
      };
      const chain = {
        select() {
          if (state.action !== "insert" && state.action !== "upsert" && state.action !== "update") {
            state.action = "select";
          }
          return chain;
        },
        upsert(payload, opts = {}) {
          state.action = "upsert";
          state.payload = payload;
          state.onConflict = opts.onConflict || null;
          return chain;
        },
        insert(payload) {
          state.action = "upsert";
          state.payload = payload;
          return chain;
        },
        update(payload) {
          state.action = "update";
          state.payload = payload;
          return chain;
        },
        eq(col, val) {
          state.filters.push({ op: "eq", col, val });
          return chain;
        },
        neq(col, val) {
          state.filters.push({ op: "neq", col, val });
          return chain;
        },
        in(col, vals) {
          state.usedIn = true;
          state.filters.push({ op: "in", col, vals: Array.isArray(vals) ? vals : [vals] });
          return chain;
        },
        order() {
          return chain;
        },
        limit(n) {
          state.limit = n;
          return chain;
        },
        range() {
          state.usedRange = true;
          return Promise.resolve(exec());
        },
        single() {
          state.single = true;
          return Promise.resolve(exec());
        },
        maybeSingle() {
          state.maybeSingle = true;
          return Promise.resolve(exec());
        },
        then(res, rej) {
          return Promise.resolve(exec()).then(res, rej);
        },
      };
      return chain;
    },
  };
}

test("Cat236.1: SYSTEM_VERSION >= 3.133 and migration 0082 defines all 4 additive indexes", () => {
  assert.ok(parseFloat(SYSTEM_VERSION) >= 3.133, `Expected SYSTEM_VERSION >= 3.133, got ${SYSTEM_VERSION}`);
  assert.equal(typeof isDagStateStale_, "function");

  const migSql = fs.readFileSync(
    path.join(ROOT, "supabase/migrations/0082_performance_alert_and_cron_indexes.sql"),
    "utf8"
  );
  assert.match(migSql, /idx_pulse_alerts_client_id_id/);
  assert.match(migSql, /idx_pulse_alerts_client_type_fp/);
  assert.match(migSql, /idx_alert_memory_client_id_id/);
  assert.match(migSql, /idx_alert_memory_status_cat_id/);
  assert.match(migSql, /CREATE INDEX IF NOT EXISTS/i);
});

test("Cat236.2: syncAlertMemoryRowsToPulseAlerts uses targeted lookups (zero full-table scans), sanitizes deleted FKs, and preserves live FKs", async () => {
  resetOfflineHarness();
  resetPulseAlertsSchemaStatusCache();
  invalidateClientsAlertsExecModeCache();

  const sb = createSpySupabase({
    clients: [
      {
        id: CLIENT_ID,
        client_name: "BTB Test",
        status: "live",
        metadata: { alerts_exec_mode: "shadow" },
      },
    ],
    accounting_invoices: [
      {
        id: LIVE_INV_ID,
        client_id: CLIENT_ID,
        invoice_number: "INV-0103",
        invoice_type: "ACCREC",
      },
    ],
    pulse_jobs: [],
    pulse_alerts: [
      {
        id: EXISTING_ALERT_ID,
        client_id: CLIENT_ID,
        client_name: "BTB Test",
        category: "discrepancy",
        alert_type: "invoiceDashboardDiscr",
        subject_key: "inv:INV-0103",
        condition_hash: "cond-1",
        legacy_fingerprint_hash: "bac164c42ae25244",
        status: "active",
        job_id: null,
        accounting_invoice_id: LIVE_INV_ID,
        payload: {},
        history: [],
      },
    ],
    pma_tasks: [],
  });

  await syncAlertMemoryRowsToPulseAlerts({
    sb,
    rows: [
      {
        fingerprint_hash: "bac164c42ae25244",
        alert_type: "invoiceDashboardDiscr",
        client_name: "BTB Test",
        alert_summary: "INV-0103 mismatch",
        status: "accepted",
        ignore_reason: "",
        cached_options_json: "",
        data_snapshot: JSON.stringify({
          alertType: "invoiceDashboardDiscr",
          data: {
            accounting: ["Claire", "Coaching", "1000", "833.33", "166.67", "INV-0103"],
            confirmed: [],
          },
          job_id: DELETED_JOB_ID,
          accounting_invoice_id: LIVE_INV_ID,
        }),
      },
    ],
  });

  const fullTableRanges = sb.ops.filter(
    (o) =>
      o.usedRange &&
      (o.table === "pulse_alerts" || o.table === "pulse_jobs" || o.table === "accounting_invoices")
  );
  assert.equal(fullTableRanges.length, 0, `Expected zero full-table .range() scans, got: ${JSON.stringify(fullTableRanges)}`);

  const targetedAlertReads = sb.ops.filter((o) => o.table === "pulse_alerts" && o.action === "select" && o.usedIn);
  assert.ok(targetedAlertReads.length >= 1, "Expected targeted .in() lookup on pulse_alerts");

  const storedAlert = sb.tables.get("pulse_alerts").find((r) => r.id === EXISTING_ALERT_ID);
  assert.ok(storedAlert, "Expected existing pulse_alerts row to be updated in place");
  assert.equal(storedAlert.status, "accepted");
  assert.equal(storedAlert.job_id, null, "Deleted job FK must be sanitized to null");
  assert.equal(storedAlert.accounting_invoice_id, LIVE_INV_ID, "Live accounting_invoice_id FK must be preserved");
});

test("Cat236.3: mirrorReopenUnassignedToPulseAlerts skips full entity lookups and only queries accounting_invoices when invoiceNos provided", async () => {
  resetOfflineHarness();
  resetPulseAlertsSchemaStatusCache();
  invalidateClientsAlertsExecModeCache();

  const sb = createSpySupabase({
    clients: [
      {
        id: CLIENT_ID,
        client_name: "BTB Test",
        status: "live",
        metadata: { alerts_exec_mode: "shadow" },
      },
    ],
    accounting_invoices: [
      { id: LIVE_INV_ID, client_id: CLIENT_ID, invoice_number: "INV-0103", invoice_type: "ACCREC" },
    ],
    pulse_alerts: [],
  });

  await mirrorReopenUnassignedToPulseAlerts({
    sb,
    clientName: "BTB Test",
    invoiceNos: [],
    expenseIds: ["EXP-1"],
  });
  const entityReadsEmpty = sb.ops.filter(
    (o) =>
      o.table === "pulse_jobs" ||
      o.table === "accounting_invoices" ||
      o.table === "pulse_employees" ||
      o.table === "pulse_outgoing_items"
  );
  assert.equal(entityReadsEmpty.length, 0, "Expected zero entity lookups when invoiceNos is empty");

  sb.ops.length = 0;
  await mirrorReopenUnassignedToPulseAlerts({
    sb,
    clientName: "BTB Test",
    invoiceNos: ["INV-0103"],
    expenseIds: [],
  });
  const jobReads = sb.ops.filter((o) => o.table === "pulse_jobs" || o.table === "pulse_employees");
  const invReads = sb.ops.filter((o) => o.table === "accounting_invoices");
  assert.equal(jobReads.length, 0, "Must never scan pulse_jobs or pulse_employees in mirrorReopenUnassignedToPulseAlerts");
  assert.ok(invReads.length >= 1, "Should query accounting_invoices when invoiceNos is non-empty");
});

test("Cat236.4: fetchPaginatedMetricSeriesByScopes prefetches pages in parallel, fetches tail pages, preserves zeros, and deduplicates ids", async () => {
  const totalRows = 3250; // 4 pages (1000, 1000, 1000, 250); pretend expectedCount=2000 so pages 2 and 3 are tail fetches
  const dataset = [];
  for (let i = 0; i < totalRows; i++) {
    dataset.push({
      id: `id-${i}`,
      client_id: CLIENT_ID,
      scenario_id: "base",
      statement_scope: "dashboard",
      metric_key: `M${String(i).padStart(4, "0")}`,
      product_line_key: "",
      period_ym: "2026-04",
      row_index: (i % 40) + 1,
      line_label: `Line ${i}`,
      numeric_value: i % 2 === 0 ? 0 : i,
      text_value: null,
    });
  }
  const seenRanges = [];
  const fakeSb = {
    from() {
      let rangeStart = 0;
      let rangeEnd = 999;
      const chain = {
        select: () => chain,
        eq: () => chain,
        order: () => chain,
        range: (from, to) => {
          rangeStart = from;
          rangeEnd = to;
          seenRanges.push([from, to]);
          const slice = dataset.slice(rangeStart, rangeEnd + 1);
          // Inject duplicate row on boundary to verify dedup
          if (rangeStart === 1000 && dataset[999]) {
            return Promise.resolve({ data: [dataset[999], ...slice.slice(0, 999)], error: null });
          }
          return Promise.resolve({ data: slice, error: null });
        },
      };
      return chain;
    },
  };

  const out = await fetchPaginatedMetricSeriesByScopes(fakeSb, CLIENT_ID, {
    scopes: ["dashboard"],
    concurrency: 4,
    expectedCountByScope: { dashboard: 2000 },
  });

  assert.deepEqual(seenRanges.slice(0, 2).sort((a, b) => a[0] - b[0]), [[0, 999], [1000, 1999]]);
  assert.ok(seenRanges.some(([s]) => s === 2000), "Expected tail fetch starting at 2000");
  assert.ok(seenRanges.some(([s]) => s === 3000), "Expected tail fetch starting at 3000");
  assert.equal(out.length, totalRows - 1, "Expected duplicate boundary id to be deduplicated");
  assert.ok(out.some((r) => r.numeric_value === 0), "Zero numeric rows must be preserved");
});

test("Cat236.5: invalidatePmaClientCache uses redis.multi() when available and falls back when absent", async () => {
  resetOfflineHarness();
  const origMulti = redisClient.multi;
  const origIsOpen = redisClient.isOpen;
  let multiExecCalled = 0;
  let multiOps = 0;

  try {
    Object.defineProperty(redisClient, "isOpen", { value: true, configurable: true });
    redisClient.multi = () => {
      const chain = {
        del() {
          multiOps++;
          return chain;
        },
        set() {
          multiOps++;
          return chain;
        },
        async exec() {
          multiExecCalled++;
          return [];
        },
      };
      return chain;
    };

    await invalidatePmaClientCache("sheet-client-1", "sheet-master-1", ["jobs", "views"]);
    assert.equal(multiExecCalled, 1, "Expected single redis.multi().exec() round-trip");
    assert.ok(multiOps >= 2, "Expected del/set commands batched in multi");

    // Fallback when .multi is absent (matches offline harness)
    delete redisClient.multi;
    await assert.doesNotReject(() =>
      invalidatePmaClientCache("sheet-client-1", "sheet-master-1", ["jobs", "views"])
    );
  } finally {
    if (origMulti) redisClient.multi = origMulti;
    else delete redisClient.multi;
    Object.defineProperty(redisClient, "isOpen", { value: origIsOpen, configurable: true });
  }
});

test("Cat236.6: source contracts for deferred fan-out, targeted alert_memory, scope-hash skip, lazy sheets, and cron pacing", () => {
  const recomputeSrc = fs.readFileSync(path.join(ROOT, "services/masterEngineRecomputeService.js"), "utf8");
  assert.match(recomputeSrc, /markInteractiveTrafficActive_/);
  assert.match(recomputeSrc, /yieldIfInteractiveTrafficActive_/);
  assert.match(recomputeSrc, /scheduleDeferredBgTask_/);

  for (const rel of [
    "services/triageAnalyzerService.js",
    "services/triageAnalyzerExpenseAndCrmService.js",
    "services/triageFlagSweepRunnerService.js",
    "services/triageSweepService.js",
  ]) {
    const src = fs.readFileSync(path.join(ROOT, rel), "utf8");
    assert.match(src, /queryAlertMemoryTargeted/, `${rel} must use queryAlertMemoryTargeted`);
  }

  const runnerSrc = fs.readFileSync(path.join(ROOT, "services/calcEngine/pureRelationalRecalcRunner.js"), "utf8");
  assert.match(runnerSrc, /computeMetricSeriesScopeDigests_/);
  assert.match(runnerSrc, /canUseScopeHashSkip/);
  assert.match(runnerSrc, /!dagWasStale/);
  assert.match(runnerSrc, /!forceRefreshHeaders/);
  assert.match(runnerSrc, /metricSeriesScopeHashes/);
  assert.match(runnerSrc, /metricSeriesScopeCounts/);

  const backupSrc = fs.readFileSync(path.join(ROOT, "services/supabaseBackupService.js"), "utf8");
  assert.match(backupSrc, /markDagStateStale_/);

  const actionsSrc = fs.readFileSync(path.join(ROOT, "services/triageActionsService.js"), "utf8");
  assert.match(actionsSrc, /getLazySheets_/);
  assert.match(actionsSrc, /!directDelRes\.didInvalidateCache/);
  assert.match(actionsSrc, /!directCellRes\.didInvalidateCache/);

  const triageApiSrc = fs.readFileSync(path.join(ROOT, "pages/api/triage.js"), "utf8");
  assert.match(triageApiSrc, /alreadyInvalidated/);
  assert.match(triageApiSrc, /delete data\.didInvalidateCache/);
  assert.match(triageApiSrc, /"accept_option"/);
  assert.match(triageApiSrc, /"delete_job"/);

  const cronSrc = fs.readFileSync(path.join(ROOT, "pages/api/cron.js"), "utf8");
  assert.match(cronSrc, /waitForMasterSyncQuietWindow_/);
  assert.match(cronSrc, /onlyClientNames:\s*syncDispatchRes\.syncedClientNames/);
  assert.match(cronSrc, /onlyClientNames:\s*bridgeRes\.syncedClientNames/);
  assert.match(cronSrc, /maxConcurrency:\s*(?:[2-8])/);

  const portalSrc = fs.readFileSync(path.join(ROOT, "services/portalDataService.js"), "utf8");
  assert.match(portalSrc, /pulse:cron:portal_warm_inflight/);
  assert.match(portalSrc, /onlyClientNames\s*=\s*null/);
  assert.match(portalSrc, /yieldIfInteractiveTrafficActive_/);

  const syncEngineSrc = fs.readFileSync(path.join(ROOT, "services/masterSyncEngine.js"), "utf8");
  assert.match(syncEngineSrc, /maxConcurrency\s*=\s*(?:[2-8])/);
  assert.match(syncEngineSrc, /syncedClientNames/);
  assert.match(syncEngineSrc, /yieldIfInteractiveTrafficActive_/);

  const bridgeSrc = fs.readFileSync(path.join(ROOT, "services/clientSheetBridgeSyncAndParityService.js"), "utf8");
  assert.match(bridgeSrc, /safeConcurrency|mapWithConcurrency\(activeBridgeClients,\s*(?:[2-8]),/);
  assert.match(bridgeSrc, /syncedClientNames/);
  assert.match(bridgeSrc, /yieldIfInteractiveTrafficActive_/);

  const watchdogSrc = fs.readFileSync(path.join(ROOT, "services/alertsParityWatchdogService.js"), "utf8");
  assert.match(watchdogSrc, /yieldIfInteractiveTrafficActive_/);

  const flagSweepSrc = fs.readFileSync(path.join(ROOT, "services/triageFlagSweepRunnerService.js"), "utf8");
  assert.match(flagSweepSrc, /pulse:cron:alerts_burnin_last/);
});
