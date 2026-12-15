import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import {
  buildPureRelationalPhase9TenantFixture,
  makeSyntheticUuid,
  makeClientRowRecord,
} from "./fixtures/format-v2-snapshots.mjs";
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

const { SYSTEM_VERSION } = await import("../../config/version.js");
const { computeThreeWayTabMerge } = await import("../../services/clientSheetBridgeService.js");
const { saveBudgetBatch } = await import("../../services/budgetPmaService.js");
const { redisClient } = await import("../../services/redisClient.js");
const {
  getSystemHealthSummary,
  invalidateSystemHealthCache,
} = await import("../../services/systemHealthWatchdog.js");
const {
  isTransientPostgrestError_,
  upsertInChunks_,
  deleteIdsInChunks_,
} = await import("../../services/calcEngine/pureRelationalCalcEngine.js");

function makeBudgetGridFixture() {
  const baseVals = Array.from({ length: 145 }, () => new Array(50).fill(""));
  const sheetVals = Array.from({ length: 145 }, () => new Array(50).fill(""));
  const sheetForms = Array.from({ length: 145 }, () => new Array(50).fill(""));
  const supaVals = Array.from({ length: 145 }, () => new Array(50).fill(""));
  const supaForms = Array.from({ length: 145 }, () => new Array(50).fill(""));

  for (const g of [baseVals, sheetVals, sheetForms, supaVals, supaForms]) {
    g[4][0] = "Confirmed revenue";
    g[20][0] = "";
    g[141][0] = "Making up CoS";
  }
  return { baseVals, sheetVals, sheetForms, supaVals, supaForms };
}

test("Cat110.1: computeThreeWayTabMerge honors localOnly Budget formula overrides for recalculated local formulas while still blocking external formulas", () => {
  const { baseVals, sheetVals, sheetForms, supaVals, supaForms } = makeBudgetGridFixture();

  // AM5 (row0=4, col0=38): prior baseline was 133030; AL5 update caused local formula to recalculate to 138075.33.
  // PMA saved static 140000 in Supabase.
  baseVals[4][38] = 133030;
  sheetVals[4][38] = 138075.33;
  sheetForms[4][38] = "=AL5*((X5/W5))";
  supaVals[4][38] = 140000;
  supaForms[4][38] = "";

  // AN5 (row0=4, col0=39): external-tab formula must STILL be protected even if a localOnly override exists.
  baseVals[4][39] = 135000;
  sheetVals[4][39] = 139000;
  sheetForms[4][39] = "=IMPORTRANGE(\"https://example.com\",\"Rev!A1\")";
  supaVals[4][39] = 145000;
  supaForms[4][39] = "";

  const overrides = new Map([
    ["4:38", { source: "client_metadata", tabName: "Budget", key: "4:38", formula: "", localOnly: true }],
    ["4:39", { source: "client_metadata", tabName: "Budget", key: "4:39", formula: "", localOnly: true }],
  ]);

  const merge = computeThreeWayTabMerge({
    tabName: "Budget",
    baselineValues: baseVals,
    sheetValues: sheetVals,
    sheetFormulas: sheetForms,
    supaValues: supaVals,
    supaFormulas: supaForms,
    allowInbound: false,
    sheetUnchanged: true,
    formulaOverrideCells: overrides,
    directRelationalProjection: true,
  });

  const am5Out = merge.outboundCellChanges.find((c) => c.cellA1 === "AM5");
  const an5Out = merge.outboundCellChanges.find((c) => c.cellA1 === "AN5");
  assert.ok(am5Out, "AM5 with local formula =AL5*((X5/W5)) and localOnly override must push 140000 outbound");
  assert.equal(am5Out.to, 140000);
  assert.equal(an5Out, undefined, "AN5 external IMPORTRANGE formula must remain blocked under localOnly override");
  assert.equal(merge.inboundCellChanges.length, 0, "AM5 localOnly override must not be pulled inbound over Supabase");
});

test("Cat110.2: computeThreeWayTabMerge skips identical-formula outbound loops on Budget rows 21 & 142 while allowing formula-to-formula edits", () => {
  const { baseVals, sheetVals, sheetForms, supaVals, supaForms } = makeBudgetGridFixture();

  // Row 21 AM21 (row0=20, col0=38): Sheet and Supabase have the IDENTICAL local formula `=AM5-AM13`,
  // but cached numeric values differ (138075.33 vs 132694.15) and baseline differs.
  baseVals[20][38] = 130000;
  sheetVals[20][38] = 138075.33;
  sheetForms[20][38] = "=AM5-AM13";
  supaVals[20][38] = 132694.15;
  supaForms[20][38] = "=AM5-AM13";

  // Row 142 AO142 (row0=141, col0=40): identical formula on Sheet and Supabase
  baseVals[141][40] = 0;
  sheetVals[141][40] = 0;
  sheetForms[141][40] = '=if(KeyInfo!$B$15="Income", 0, 1)';
  supaVals[141][40] = 4861.63;
  supaForms[141][40] = '=if(KeyInfo!$B$15="Income", 0, 1)';

  // Control AP21 (row0=20, col0=41): DIFFERENT formula text must still push outbound!
  baseVals[20][41] = 100;
  sheetVals[20][41] = 100;
  sheetForms[20][41] = "=AP5-AP13";
  supaVals[20][41] = 200;
  supaForms[20][41] = "=AP5-AP13+100";

  const merge = computeThreeWayTabMerge({
    tabName: "Budget",
    baselineValues: baseVals,
    sheetValues: sheetVals,
    sheetFormulas: sheetForms,
    supaValues: supaVals,
    supaFormulas: supaForms,
    allowInbound: false,
    sheetUnchanged: true,
    directRelationalProjection: true,
  });

  assert.equal(
    merge.outboundCellChanges.find((c) => c.cellA1 === "AM21"),
    undefined,
    "Identical formula on Budget AM21 must not emit a no-op outbound push"
  );
  assert.equal(
    merge.outboundCellChanges.find((c) => c.cellA1 === "AO142"),
    undefined,
    "Identical formula on Budget AO142 must not emit a no-op outbound push"
  );
  assert.equal(merge.nextBaselineValues[20][38], 138075.33, "Identical-formula no-op refreshes baseline to live Sheet value");
  assert.ok(
    merge.outboundCellChanges.find((c) => c.cellA1 === "AP21"),
    "Different formula-to-formula edit on AP21 must still emit outbound push"
  );
});

test("Cat110.3: saveBudgetBatch records localOnly overrides for static Budget edits while gating external-tab formulas behind confirmFormulaOverride", async () => {
  const f = buildPureRelationalPhase9TenantFixture({
    clientId: makeSyntheticUuid(11001),
    clientName: "Client Cat110 Budget Overrides",
    clientSheetId: "sb-client-cat110",
    masterSheetId: "sb-master-cat110",
    reconSheetId: "sb-recon-cat110",
  });
  const templateBud = f.tables.pulse_budget_items[0] || {};
  f.tables.pulse_budget_items.push({
    ...templateBud,
    id: makeSyntheticUuid(11005),
    client_id: f.clientId,
    client_name: f.clientName,
    section: "revenue",
    sort_order: 5,
    sheet_row_num: 5,
    name: "Confirmed revenue",
    monthly_values: {},
    monthly_ym_values: {},
    raw_scalars: { "0": "Confirmed revenue" },
    custom_formulas: {
      "39": "=IMPORTRANGE(\"https://ext.test/s\",\"A1\")",
    },
    field_formulas: {
      "ym:2027-07": "=IMPORTRANGE(\"https://ext.test/s\",\"A1\")",
    },
    cell_notes: {},
    field_notes: {},
  });

  const h = resetOfflineHarness({
    supabaseSeed: f.tables,
    supabaseOptions: { strictSchema: true },
  });

  // 1) Editing col 38 (AM5, no external formula) records localOnly: true override
  const resStatic = await saveBudgetBatch({
    clientName: f.clientName,
    clientSheetId: f.clientSheetId,
    masterSheetId: f.masterSheetId,
    updates: [{ sheetRow: 5, colIdx: 38, value: 140000 }],
    isSysAdmin: true,
  });
  assert.equal(resStatic.success, true);

  const clAfterStatic = h.supabase.__getRows("clients").find((c) => c.id === f.clientId);
  const budOv = clAfterStatic?.metadata?.bridge_formula_overrides?.Budget || {};
  assert.equal(budOv["4:38"]?.localOnly, true);
  assert.equal(budOv["4:38"]?.formula, "");

  // 2) Editing col 39 (external IMPORTRANGE formula) without confirmFormulaOverride returns warning instead of saving
  const resExtWarn = await saveBudgetBatch({
    clientName: f.clientName,
    clientSheetId: f.clientSheetId,
    masterSheetId: f.masterSheetId,
    updates: [{ sheetRow: 5, colIdx: 39, value: 145000 }],
    isSysAdmin: true,
    confirmFormulaOverride: false,
  });
  assert.equal(resExtWarn.requiresFormulaOverride, true);
  assert.equal(resExtWarn.statusCode, 409);
});

test("Cat110.4: Watchdog names live clients in pendingMismatches on run-1 parity_monitor_mismatch", async () => {
  invalidateSystemHealthCache();
  const nowIso = new Date().toISOString();
  const liveId = makeSyntheticUuid(11002);

  resetOfflineHarness({
    supabaseOptions: { strictSchema: true },
    supabaseSeed: {
      clients: [
        makeClientRowRecord({
          clientId: liveId,
          clientName: "Get Better",
          clientSheetId: "sb-client-gb110",
          masterSheetId: "sb-master-gb110",
          modes: { sheet_bridge_mode: "off" },
        }),
      ],
      system_config: [
        { key: "supabase_cron_clock", value: { lastWebhookReceivedAt: nowIso } },
        { key: "parity_monitor_telemetry", value: { lastCompletedAt: nowIso, lastStatus: "success" } },
        { key: "system_integrity_telemetry", value: { checkedAt: nowIso, telemetryErrors: [] } },
        {
          key: "client_parity_monitor_state",
          value: {
            lastCheckedAt: nowIso,
            clientsChecked: 1,
            matchedClientsCount: 0,
            mismatchClientsCount: 1,
            productionMismatchClientsCount: 1,
            testMismatchClientsCount: 0,
            clients: {},
            pendingMismatches: {
              "Get Better": {
                count: 1,
                tabs: ["Dashboard"],
                totalMismatchCount: 44,
                fingerprint: "44:0:0|Dashboard:AM6",
              },
            },
          },
        },
        { key: "system_watchdog_state", value: { activeIncidents: {}, transientCounts: {} } },
      ],
    },
  });

  if (redisClient?.isOpen) {
    await redisClient.set("triage_precomputed", JSON.stringify({ computedAt: nowIso }));
  }

  const summary = await getSystemHealthSummary({ bypassCache: true });
  const parityIssue = summary.issues.find((i) => i.id === "parity_monitor_mismatch");
  assert.ok(parityIssue, "Expected parity_monitor_mismatch issue");
  assert.match(parityIssue.detail, /Get Better/);
  assert.match(parityIssue.detail, /44 cell diff\(s\) on Dashboard/);
  assert.doesNotMatch(parityIssue.detail, /Reported mismatchClientsCount=/);
});

test("Cat110.5: PostgREST transient schema-cache helper retries PGRST002/schema-cache errors, fails fast on non-transient errors, and bumps SYSTEM_VERSION", async () => {
  assert.equal(
    isTransientPostgrestError_({
      code: "PGRST002",
      message: "Could not query the database for the schema cache. Retrying.",
    }),
    true
  );
  assert.equal(
    isTransientPostgrestError_({ message: "duplicate key value violates unique constraint" }),
    false
  );

  // Transient schema cache error succeeds on retry
  let upsertCalls = 0;
  const mockSupabaseUpsertRetry = {
    from() {
      return {
        upsert: async () => {
          upsertCalls++;
          if (upsertCalls === 1) {
            return {
              error: {
                code: "PGRST002",
                message: "Could not query the database for the schema cache. Retrying.",
              },
            };
          }
          return { data: [], error: null };
        },
      };
    },
  };
  await upsertInChunks_(mockSupabaseUpsertRetry, "pulse_metric_series", [{ id: "r1" }], "client_id", {
    retryDelaysMs: [1, 1],
  });
  assert.equal(upsertCalls, 2, "upsertInChunks_ should retry once on transient schema-cache error and succeed");

  // Non-transient error throws immediately without retry
  let failFastCalls = 0;
  const mockSupabaseFailFast = {
    from() {
      return {
        upsert: async () => {
          failFastCalls++;
          return { error: { code: "23505", message: "duplicate key value violates unique constraint" } };
        },
      };
    },
  };
  await assert.rejects(
    () => upsertInChunks_(mockSupabaseFailFast, "pulse_metric_series", [{ id: "r1" }], "client_id", { retryDelaysMs: [1, 1] }),
    /pulse_metric_series upsert failed: duplicate key value/
  );
  assert.equal(failFastCalls, 1, "upsertInChunks_ must not retry non-transient errors");

  // Transient delete retry also works
  let deleteCalls = 0;
  const mockSupabaseDelRetry = {
    from() {
      return {
        delete() {
          return this;
        },
        eq() {
          return this;
        },
        in: async () => {
          deleteCalls++;
          if (deleteCalls === 1) {
            return { error: { code: "PGRST002", message: "Could not query the database for the schema cache. Retrying." } };
          }
          return { error: null };
        },
      };
    },
  };
  await deleteIdsInChunks_(mockSupabaseDelRetry, "pulse_metric_series", "c1", ["id1"], { retryDelaysMs: [1, 1] });
  assert.equal(deleteCalls, 2);

  assert.match(SYSTEM_VERSION, /^\d+\.\d{3}$/);
  assert.ok(parseFloat(SYSTEM_VERSION) >= 2.783, `Expected SYSTEM_VERSION >= 2.783, got ${SYSTEM_VERSION}`);
});
