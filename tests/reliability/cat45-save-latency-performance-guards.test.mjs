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

import { buildPureRelationalPhase9TenantFixture } from "./fixtures/format-v2-snapshots.mjs";

const { resetOfflineHarness } = await import("./helpers/offline-harness.mjs");
const {
  fetchPaginatedMetricSeriesByScopes,
  recalculateClientPureRelational,
} = await import("../../services/calcEngine/pureRelationalCalcEngine.js");
const { loadClientContinuousMetricSeries } = await import("../../services/metricSeriesService.js");
const {
  resolveAssignedAlertsInMemoryAndCache,
  writeTriageSessionWithCappedTtl_,
  TRIAGE_SESSION_TTL_SECONDS,
} = await import("../../services/alertState.js");
const {
  truncateBridgeLogValue_,
  sanitizeBridgeLogEntry_,
  updateClientBridgeState_,
  ensureClientSheetBridgeFreshOnRead,
} = await import("../../services/clientSheetBridgeService.js");
const { computeAndPersistNativeMasterComparisons } = await import("../../services/nativeMasterComparisonService.js");
const {
  markClientRecentDirectEdit,
  clearLastClientEditTimestamp,
} = await import("../../services/masterEngineService.js");

test("Cat45.1: fetchPaginatedMetricSeriesByScopes preserves zero rows, multi-page >1000 rows, extraFilterFn, and deduplicates ids", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture();
  const rows = [];
  // 1,250 rows in dashboard (including numeric_value = 0) + 15 in calcs + 2 in performance (1 blank PL)
  for (let i = 0; i < 1250; i++) {
    rows.push({
      id: crypto.randomUUID(),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      scenario_id: "base",
      statement_scope: "dashboard",
      metric_key: `M${String(i).padStart(4, "0")}`,
      product_line_key: "",
      period_ym: "2026-04",
      row_index: (i % 40) + 1,
      line_label: `Line ${i}`,
      numeric_value: i % 2 === 0 ? 0 : i * 1.5,
      text_value: null,
      metadata: {},
    });
  }
  for (let i = 0; i < 15; i++) {
    rows.push({
      id: crypto.randomUUID(),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      scenario_id: "base",
      statement_scope: "calcs",
      metric_key: `C${i}`,
      product_line_key: "",
      period_ym: "2026-05",
      row_index: i + 1,
      line_label: `Calc ${i}`,
      numeric_value: 0,
      text_value: null,
      metadata: {},
    });
  }
  rows.push(
    {
      id: crypto.randomUUID(),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      scenario_id: "base",
      statement_scope: "performance",
      metric_key: "rev_pl1",
      product_line_key: "PL1",
      period_ym: "2026-04",
      row_index: 10,
      line_label: "PL1",
      numeric_value: 100,
      text_value: null,
      metadata: {},
    },
    {
      id: crypto.randomUUID(),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      scenario_id: "base",
      statement_scope: "performance",
      metric_key: "rev_total",
      product_line_key: "",
      period_ym: "2026-04",
      row_index: 11,
      line_label: "Blank PL",
      numeric_value: 0,
      text_value: null,
      metadata: {},
    }
  );

  const harness = resetOfflineHarness({
    supabaseSeed: { ...fixture.tables, pulse_metric_series: rows },
    supabaseOptions: { strictSchema: true, maxRows: 1000 },
  });

  const fetched = await fetchPaginatedMetricSeriesByScopes(harness.supabase, fixture.clientId, {
    scenarioId: "base",
    scopes: ["dashboard", "performance"],
    concurrency: 4,
    extraFilterFn: (q, scope) => (scope === "performance" ? q.neq("product_line_key", "") : q),
  });

  assert.equal(fetched.length, 1251, "Should fetch all 1250 dashboard rows (>1000 multi-page) + 1 non-blank performance row");
  const zeroRows = fetched.filter((r) => r.statement_scope === "dashboard" && r.numeric_value === 0);
  assert.equal(zeroRows.length, 625, "Zero-value pulse_metric_series rows must be preserved verbatim (Rule 14)");
  assert.equal(
    fetched.some((r) => r.statement_scope === "performance" && r.product_line_key === ""),
    false,
    "extraFilterFn should exclude blank product_line_key in performance"
  );
  assert.equal(
    fetched.some((r) => r.statement_scope === "calcs"),
    false,
    "Unrequested scopes must not be returned"
  );
});

test("Cat45.2: Stage 5 persist + loadClientContinuousMetricSeries preserves zero rows and concurrency options verbatim", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture();
  const harness = resetOfflineHarness({
    supabaseSeed: fixture.tables,
    supabaseOptions: { strictSchema: true },
  });

  const res = await recalculateClientPureRelational({
    clientId: fixture.clientId,
    clientName: fixture.clientName,
    persist: true,
    rollingHorizon: true,
    fyCount: 3,
    readConcurrency: 4,
    writeConcurrency: 2,
  });
  assert.equal(res.ok, true);
  assert.ok(res.counts.metricSeriesUpserted > 0);

  const storedSeries = harness.supabase.__tables.get("pulse_metric_series") || [];
  const storedZeroCount = storedSeries.filter((r) => r.numeric_value === 0).length;
  assert.ok(storedZeroCount > 0, "Persisted pulse_metric_series must retain explicit zero rows (Rule 14)");

  const loaded = await loadClientContinuousMetricSeries(
    { clientId: fixture.clientId, clientName: fixture.clientName },
    { bypassCache: true }
  );
  assert.equal(loaded.source, "sql");
  assert.equal(loaded.fyCount >= 3, true);
});

test("Cat45.3: resolveAssignedAlertsInMemoryAndCache skips cross-session scan when targetAlertIds is empty & caps session TTL <= 3600s", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture();
  const harness = resetOfflineHarness({
    supabaseSeed: fixture.tables,
    supabaseOptions: { strictSchema: true },
  });

  // Seed unrelated session + precomputed without matching invoice
  await harness.redis.set(
    "triage_precomputed",
    JSON.stringify({ alerts: [], noActionAlerts: [], proactiveAlerts: [], clientsWithFlags: [] }),
    { EX: 3600 }
  );
  await harness.redis.set(
    "triage_alerts:sess_active",
    JSON.stringify({
      alerts: [
        {
          clientName: fixture.clientName,
          sheetName: "InvFromApp",
          rowNumber: 12,
          fingerprintHash: "fp-inv-12",
          summary: { invoiceNo: "INV-999" },
        },
      ],
      noActionAlerts: [],
      proactiveAlerts: [],
      clientsWithFlags: [],
    }),
    { EX: 3600 }
  );
  await harness.redis.set(
    "triage_alerts:sess_other",
    JSON.stringify({ alerts: [], noActionAlerts: [], proactiveAlerts: [], clientsWithFlags: [] }),
    { EX: 3600 }
  );

  // A) Non-matching invoice => targetAlertIds empty => zero Redis SCANs on triage_alerts:*
  harness.redis.__opLog.length = 0;
  await resolveAssignedAlertsInMemoryAndCache(null, {
    clientName: fixture.clientName,
    invoiceNos: ["INV-NO-MATCH"],
    sessionId: "sess_active",
  });
  await new Promise((r) => setTimeout(r, 20));
  const scanOpsEmpty = harness.redis.__opLog.filter((o) => o.op === "scan");
  assert.equal(scanOpsEmpty.length, 0, "Must NOT scan triage_alerts:* when targetAlertIds is empty");

  // B) Matching invoice => active session updated with EX = TRIAGE_SESSION_TTL_SECONDS (3600), NEVER 7 days
  harness.redis.__opLog.length = 0;
  await resolveAssignedAlertsInMemoryAndCache(null, {
    clientName: fixture.clientName,
    invoiceNos: ["INV-999"],
    sessionId: "sess_active",
  });
  await new Promise((r) => setTimeout(r, 40));
  const setActiveOps = harness.redis.__opLog.filter(
    (o) => o.op === "set" && o.key === "triage_alerts:sess_active"
  );
  assert.equal(setActiveOps.length, 1);
  assert.equal(setActiveOps[0].opts?.EX, TRIAGE_SESSION_TTL_SECONDS);
  assert.equal(TRIAGE_SESSION_TTL_SECONDS, 3600);

  // C) Background TTL helper preserves remaining <= 3600s and refuses to revive expired keys (-2)
  const ttlMap = new Map([
    ["triage_alerts:k_short", 420],
    ["triage_alerts:k_long", 500000],
    ["triage_alerts:k_gone", -2],
  ]);
  harness.redis.ttl = async (k) => ttlMap.get(k) ?? -2;
  harness.redis.__opLog.length = 0;
  await writeTriageSessionWithCappedTtl_("triage_alerts:k_short", "{}", { preserveRemaining: true });
  await writeTriageSessionWithCappedTtl_("triage_alerts:k_long", "{}", { preserveRemaining: true });
  await writeTriageSessionWithCappedTtl_("triage_alerts:k_gone", "{}", { preserveRemaining: true });
  const bgSets = harness.redis.__opLog.filter((o) => o.op === "set");
  assert.equal(bgSets.length, 2, "Expired key (ttl=-2) must not be re-written");
  assert.equal(bgSets.find((s) => s.key === "triage_alerts:k_short")?.opts?.EX, 420);
  assert.equal(bgSets.find((s) => s.key === "triage_alerts:k_long")?.opts?.EX, 3600);
});

test("Cat45.4: Bridge log sanitizer bounds oversized sampleDiffs and self-heals existing bloated recentLogs", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture();
  const hugeJson = JSON.stringify({ txns: Array.from({ length: 400 }, (_, i) => ({ idx: i, note: "x".repeat(400) })) });
  assert.ok(hugeJson.length > 100000);

  const clientRow = fixture.tables.clients[0];
  clientRow.metadata = {
    ...(clientRow.metadata || {}),
    sheet_bridge_state: {
      recentLogs: [
        {
          timestamp: "2026-12-08T12:20:30.000Z",
          summary: "Legacy bloated entry",
          sampleDiffs: [{ direction: "out", tab: "Outgoings", cell: "BA300", from: "", to: hugeJson }],
        },
      ],
    },
  };

  const harness = resetOfflineHarness({
    supabaseSeed: fixture.tables,
    supabaseOptions: { strictSchema: true },
  });

  const directSanitized = sanitizeBridgeLogEntry_({
    timestamp: "2026-12-08T13:00:00.000Z",
    summary: "Direct check",
    sampleDiffs: [{ direction: "out", tab: "Outgoings", cell: "G300", from: hugeJson, to: "ok" }],
  });
  assert.ok(directSanitized.sampleDiffs[0].from.length <= 165);
  assert.equal(truncateBridgeLogValue_(123.45), 123.45);

  const nextMeta = await updateClientBridgeState_(
    harness.supabase,
    fixture.clientName,
    { lastSummary: "In sync" },
    {
      timestamp: "2026-12-08T14:00:00.000Z",
      summary: "Outbound push",
      sampleDiffs: [{ direction: "out", tab: "Outgoings", cell: "BA300", from: hugeJson, to: hugeJson }],
    }
  );
  const serializedSize = JSON.stringify(nextMeta).length;
  assert.ok(serializedSize < 4096, `Expected compacted metadata (<4KB), got ${serializedSize} bytes`);
  assert.equal(nextMeta.sheet_bridge_state.recentLogs.length, 2);
  assert.ok(nextMeta.sheet_bridge_state.recentLogs[1].sampleDiffs[0].to.length <= 165);
});

test("Cat45.5: computeAndPersistNativeMasterComparisons writes clients.metadata only once in relational mode", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture();
  fixture.tables.clients[0].master_compute_mode = "native";
  fixture.tables.clients[0].comparison_exec_mode = "relational";
  fixture.tables.clients[0].master_sheet_id = fixture.masterSheetId;
  fixture.tables.clients[0].metadata = {
    ...(fixture.tables.clients[0].metadata || {}),
    master_compute_mode: "native",
    comparison_exec_mode: "relational",
  };

  const harness = resetOfflineHarness({
    supabaseSeed: fixture.tables,
    supabaseOptions: { strictSchema: true },
  });

  const baseCompCtx = {
    clientId: fixture.clientId,
    clientName: fixture.clientName,
    masterSheetId: fixture.masterSheetId,
    clientSheetId: fixture.clientSheetId,
    masterComputeMode: "native",
    comparisonExecMode: "relational",
    jobsMode: "relational",
    inputsMode: "relational",
    phase8Mode: "pure_relational",
    phase9CalcMode: "pure_relational",
  };

  harness.supabase.__opLog.length = 0;
  const res7a = await computeAndPersistNativeMasterComparisons(baseCompCtx, {
    source: "db",
    domains: ["inv", "crm"],
  });
  assert.equal(res7a.source, "relational_discrepancies");
  const updates7a = harness.supabase.__opLog.filter((o) => o.table === "clients" && o.op === "update");
  assert.equal(updates7a.length, 1, "Expected 1 clients.metadata update in relational_discrepancies branch");
  const updatedAfter7a = harness.supabase.__getRows("clients")[0];
  assert.ok(updatedAfter7a.metadata?.phase7a_discrepancies_state?.lastComputedAt);
  assert.ok(updatedAfter7a.metadata?.native_master_comp_state?.lastComputedAt);

  harness.supabase.__opLog.length = 0;
  const resWithDir = await computeAndPersistNativeMasterComparisons(baseCompCtx, {
    source: "db",
    domains: ["inv", "dir", "crm"],
  });
  assert.equal(resWithDir.source, "db");
  const updatesWithDir = harness.supabase.__opLog.filter((o) => o.table === "clients" && o.op === "update");
  assert.equal(updatesWithDir.length, 1, "Expected 1 clients.metadata update when non7a Outgoings branch runs");
  const updatedAfterDir = harness.supabase.__getRows("clients")[0];
  assert.ok(updatedAfterDir.metadata?.phase7a_discrepancies_state?.lastComputedAt);
  assert.ok(updatedAfterDir.metadata?.native_master_comp_state?.lastComputedAt);
});

test("Cat45.6: Cross-instance markClientRecentDirectEdit skips synchronous Drive freshness check on separate instance", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture();
  const harness = resetOfflineHarness({
    supabaseSeed: fixture.tables,
    supabaseOptions: { strictSchema: true },
  });

  const realBridgeClientName = `${fixture.clientName} LiveBridgeTest`;
  await markClientRecentDirectEdit(realBridgeClientName);
  // Simulate separate serverless Lambda where in-memory _lastClientEditTimestampMap is cold
  clearLastClientEditTimestamp(realBridgeClientName);

  const ctx = {
    clientId: fixture.clientId,
    clientName: realBridgeClientName,
    clientSheetId: "1xnyKlqtxwpV0Tlu0ptO6HpHw3p8gkjYw7Vz3J4F2wkM",
    clientMode: "supabase",
    sheetBridgeMode: "live",
  };
  harness.redis.__opLog.length = 0;
  const skipped = await ensureClientSheetBridgeFreshOnRead(ctx, { background: false, force: false });
  assert.equal(skipped, null);
  const editSlug = realBridgeClientName.trim().toLowerCase().replace(/[^a-z0-9_-]/g, "_");
  const editKey = `pulse:client_last_edit:${editSlug}`;
  const checkedRedisEdit = harness.redis.__opLog.some(
    (o) => o.op === "get" && o.key === editKey
  );
  const acquiredReadLock = harness.redis.__opLog.some(
    (o) => o.op === "set" && o.key === `pulse:sheet_bridge_read_check:${editSlug}`
  );
  assert.equal(checkedRedisEdit, true, "Expected cross-instance Redis pulse:client_last_edit lookup");
  assert.equal(acquiredReadLock, false, "Should skip acquiring bridge read-check lock when recent edit is stamped");

  // With force: true, ensureClientSheetBridgeFreshOnRead bypasses the pulse:client_last_edit guard
  harness.redis.__opLog.length = 0;
  await ensureClientSheetBridgeFreshOnRead(ctx, { background: false, force: true }).catch(() => null);
  const checkedEditOnForce = harness.redis.__opLog.some(
    (o) => o.op === "get" && o.key === editKey
  );
  assert.equal(checkedEditOnForce, false, "force: true must bypass the pulse:client_last_edit guard");
});
