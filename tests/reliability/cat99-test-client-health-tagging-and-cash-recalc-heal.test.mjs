import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import { makeSyntheticUuid, makeClientRowRecord } from "./fixtures/format-v2-snapshots.mjs";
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

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const { SYSTEM_VERSION } = await import("../../config/version.js");
const {
  detectStaleCashWaterfallCells_,
  nudgeCashTabFormulaRecalc_,
} = await import("../../services/clientSheetBridgeService.js");
const { checkAndNotifyClientParity } = await import("../../services/dailyAlertsNotifier.js");
const { redisClient } = await import("../../services/redisClient.js");
const {
  getSystemHealthSummary,
  checkAndNotifySystemHealth,
  invalidateSystemHealthCache,
} = await import("../../services/systemHealthWatchdog.js");

test("Cat99.1: detectStaleCashWaterfallCells_ detects stale opening balances when prev col row 36 is blank and ignores overridden months", () => {
  const makeGrid = () => Array.from({ length: 76 }, () => new Array(37).fill(""));

  // Consistent Cash grid -> 0 stale cells
  const clean = makeGrid();
  for (let col = 1; col <= 36; col++) {
    clean[3][col] = 100000 + col * 1000;
    clean[33][col] = 100000 + (col + 1) * 1000;
    clean[44][col] = 110000 + col * 1000;
    clean[75][col] = 110000 + (col + 1) * 1000;
  }
  assert.deepEqual(detectStaleCashWaterfallCells_(clean), []);

  // Stale AC4 (col 28) & AC45 (col 28) by £460 when AB36 (col 27, row 36) is blank
  const stale = makeGrid();
  for (let col = 1; col <= 36; col++) {
    stale[3][col] = clean[3][col];
    stale[33][col] = clean[33][col];
    stale[44][col] = clean[44][col];
    stale[75][col] = clean[75][col];
  }
  stale[33][27] = 306821;
  stale[3][28] = 306361; // £460 stale below AB34
  stale[75][27] = 328915.32;
  stale[44][28] = 328455.32; // £460 stale below AB76

  const found = detectStaleCashWaterfallCells_(stale);
  assert.equal(found.length, 2);
  assert.equal(found[0].cellA1, "AC4");
  assert.equal(found[0].prevCellA1, "AB34");
  assert.equal(found[0].diff, 460);
  assert.equal(found[1].cellA1, "AC45");
  assert.equal(found[1].prevCellA1, "AB76");
  assert.equal(found[1].diff, 460);

  // When AB36 (Actual closing balance) is populated, AC4/AC45 intentionally follow AB36 instead of AB34/AB76
  stale[35][27] = 290000;
  assert.deepEqual(detectStaleCashWaterfallCells_(stale), []);
});

test("Cat99.2: nudgeCashTabFormulaRecalc_ uses formula-safe regex ^= -> = findReplace scoped to Cash sheetId", async () => {
  const calls = [];
  const mockRawSheets = {
    spreadsheets: {
      get: async ({ spreadsheetId, fields }) => {
        calls.push({ op: "get", spreadsheetId, fields });
        return {
          data: {
            sheets: [
              { properties: { title: "Dashboard", sheetId: 11 } },
              { properties: { title: "Cash", sheetId: 777 } },
            ],
          },
        };
      },
      batchUpdate: async ({ spreadsheetId, requestBody }) => {
        calls.push({ op: "batchUpdate", spreadsheetId, requestBody });
        return { data: { replies: [{ findReplace: { occurrencesChanged: 342 } }] } };
      },
    },
  };

  const res = await nudgeCashTabFormulaRecalc_({
    rawSheets: mockRawSheets,
    spreadsheetId: "sheet-123",
    loggerPrefix: "[Test]",
  });

  assert.equal(res.nudged, true);
  assert.equal(res.formulasChanged, 342);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].requestBody, {
    requests: [
      {
        findReplace: {
          find: "^=",
          replacement: "=",
          searchByRegex: true,
          includeFormulas: true,
          sheetId: 777,
        },
      },
    ],
  });
});

test("Cat99.3: checkAndNotifyClientParity includes APPTEST with explicit (test client) tagging and split counts", async () => {
  const { supabase } = resetOfflineHarness({
    supabaseOptions: { strictSchema: true },
    supabaseSeed: {
      system_config: [
        {
          key: "client_parity_monitor_state",
          value: {
            lastCheckedAt: new Date(Date.now() - 3600_000).toISOString(),
            clients: {},
            pendingMismatches: {},
            transientErrors: {},
            baselines: {},
          },
        },
      ],
    },
  });

  const sampleCashDiff = {
    tab: "Cash",
    cell: "AC4",
    rowLabel: "Opening balance",
    colLabel: "Jul 27",
    sheetValue: 306361,
    supabaseValue: 306821,
  };

  // Run with requireConsecutiveMismatchRuns=1 (simulating second consecutive mismatch) -> test-only alert
  const testOnlyRes = await checkAndNotifyClientParity({
    dryRunEmail: true,
    persistState: true,
    persistTelemetry: true,
    requireConsecutiveMismatchRuns: 1,
    parityReportOverride: {
      checkedAt: new Date().toISOString(),
      clientsChecked: 2,
      results: [
        {
          clientName: "Acme Production",
          dashboardMismatchCount: 0,
          cashMismatchCount: 0,
          relationalMismatchCount: 0,
          totalMismatchCount: 0,
          sampleMismatches: [],
          error: null,
        },
        {
          clientName: "APPTEST",
          dashboardMismatchCount: 0,
          cashMismatchCount: 36,
          relationalMismatchCount: 0,
          totalMismatchCount: 36,
          sampleMismatches: [sampleCashDiff],
          error: null,
        },
      ],
    },
  });

  assert.equal(testOnlyRes.mismatchClientsCount, 1);
  assert.equal(testOnlyRes.productionMismatchClientsCount, 0);
  assert.equal(testOnlyRes.testMismatchClientsCount, 1);
  assert.deepEqual(testOnlyRes.flaggedClients, ["APPTEST"]);
  assert.match(testOnlyRes.emailSubject, /^Pulse parity check \(test client\): disparities detected \(APPTEST\)$/);
  assert.match(testOnlyRes.emailHtml, /APPTEST \(test client\)/);
  assert.match(testOnlyRes.emailHtml, /Test client/);
  assert.match(testOnlyRes.emailHtml, /All live clients matched/);
  assert.match(testOnlyRes.emailText, /APPTEST \(test client\)/);

  const savedState = supabase
    .__getRows("system_config")
    .filter((r) => r.key === "client_parity_monitor_state")
    .at(-1)?.value;
  assert.equal(savedState.productionMismatchClientsCount, 0);
  assert.equal(savedState.testMismatchClientsCount, 1);
  assert.equal(savedState.clients?.APPTEST?.isTestClient, true);

  // Mixed live + APPTEST notification clearly distinguishes counts
  const mixedRes = await checkAndNotifyClientParity({
    dryRunEmail: true,
    persistState: false,
    persistTelemetry: false,
    requireConsecutiveMismatchRuns: 1,
    parityReportOverride: {
      checkedAt: new Date().toISOString(),
      clientsChecked: 2,
      results: [
        {
          clientName: "Acme Production",
          dashboardMismatchCount: 1,
          cashMismatchCount: 0,
          relationalMismatchCount: 0,
          totalMismatchCount: 1,
          sampleMismatches: [
            { tab: "Dashboard", cell: "G12", rowLabel: "Revenue", colLabel: "Jan 27", sheetValue: 100, supabaseValue: 150 },
          ],
          error: null,
        },
        {
          clientName: "APPTEST",
          dashboardMismatchCount: 0,
          cashMismatchCount: 36,
          relationalMismatchCount: 0,
          totalMismatchCount: 36,
          sampleMismatches: [sampleCashDiff],
          error: null,
        },
      ],
    },
  });
  assert.equal(mixedRes.productionMismatchClientsCount, 1);
  assert.equal(mixedRes.testMismatchClientsCount, 1);
  assert.match(mixedRes.emailSubject, /^Pulse parity check: disparities detected \(1 client, 1 test client\)$/);
});

test("Cat99.4: Watchdog separates APPTEST test_client_* warnings from production parity_monitor_mismatch and bridge_alignment_drift", async () => {
  invalidateSystemHealthCache();
  const nowIso = new Date().toISOString();
  const liveId = makeSyntheticUuid(99001);
  const apptestId = makeSyntheticUuid(99002);

  resetOfflineHarness({
    supabaseOptions: { strictSchema: true },
    supabaseSeed: {
      clients: [
        makeClientRowRecord({
          clientId: liveId,
          clientName: "Live Client Co",
          clientSheetId: "sb-client-live99",
          masterSheetId: "sb-master-live99",
          modes: { sheet_bridge_mode: "off" },
        }),
        {
          ...makeClientRowRecord({
            clientId: apptestId,
            clientName: "APPTEST",
            clientSheetId: "1ApptestRealSheetId",
            masterSheetId: "sb-master-apptest99",
            modes: { sheet_bridge_mode: "live" },
          }),
          metadata: {
            sheet_bridge_mode: "live",
            sheet_bridge_state: {
              lastSuccessAt: nowIso,
              lastError: "Mock APPTEST row-shift error",
            },
          },
        },
      ],
      system_config: [
        { key: "supabase_cron_clock", value: { lastWebhookReceivedAt: nowIso } },
        { key: "parity_monitor_telemetry", value: { lastCompletedAt: nowIso, lastStatus: "success" } },
        { key: "system_integrity_telemetry", value: { checkedAt: nowIso, telemetryErrors: [] } },
        {
          key: "client_parity_monitor_state",
          value: {
            lastCheckedAt: nowIso,
            clientsChecked: 2,
            matchedClientsCount: 1,
            mismatchClientsCount: 1,
            productionMismatchClientsCount: 0,
            testMismatchClientsCount: 1,
            clients: {
              APPTEST: {
                isTestClient: true,
                totalMismatchCount: 36,
                cashMismatchCount: 36,
                tabs: ["Cash"],
                sampleMismatches: [
                  { tab: "Cash", cell: "AC4", rowLabel: "Opening balance", colLabel: "Jul 27", sheetValue: 306361, supabaseValue: 306821 },
                ],
              },
            },
            pendingMismatches: {},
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
  assert.equal(summary.healthy, false);
  assert.equal(summary.hasProductionIssues, false);
  assert.equal(summary.hasTestClientIssues, true);

  const byId = new Map(summary.issues.map((i) => [i.id, i]));
  assert.equal(byId.has("parity_monitor_mismatch"), false, "APPTEST alone must not trigger live parity_monitor_mismatch");
  assert.equal(byId.has("bridge_alignment_drift"), false, "APPTEST bridge error alone must not trigger live bridge_alignment_drift");
  assert.equal(byId.has("test_client_parity_mismatch"), true);
  assert.equal(byId.has("test_client_bridge_drift"), true);

  const testParity = byId.get("test_client_parity_mismatch");
  assert.equal(testParity.isTestClient, true);
  assert.match(testParity.title, /Test client parity drift detected \(APPTEST\)/);
  assert.match(testParity.detail, /Cashflow=36/);
  assert.match(testParity.detail, /Live production clients are unaffected/);

  const testBridge = byId.get("test_client_bridge_drift");
  assert.equal(testBridge.isTestClient, true);
  assert.match(testBridge.title, /Test client bridge sync error detected \(APPTEST\)/);

  const watchdogRes = await checkAndNotifySystemHealth({
    dryRunEmail: true,
    persistState: true,
    includeIntegrityCollection: false,
  });
  assert.match(
    watchdogRes.emailSubject,
    /^Pulse system monitor \(test client\): 2 test client issues detected$/
  );
  assert.match(watchdogRes.emailHtml, /All live production clients are healthy/);
  assert.match(watchdogRes.emailHtml, /Test client/);
  assert.match(watchdogRes.emailText, /\[test client\]/);
});

test("Cat99.5: HomeView styles test-client warnings separately in sentence case, cron forwards healStaleSheetRecalc, and version bumped", () => {
  const homeSrc = fs.readFileSync(path.join(rootDir, "components/HomeView.jsx"), "utf8");
  const cronSrc = fs.readFileSync(path.join(rootDir, "pages/api/cron.js"), "utf8");

  assert.match(homeSrc, /isTestOnlyBanner/);
  assert.match(homeSrc, /Test client health warning \(APPTEST\)/);
  assert.match(homeSrc, /All live production clients are healthy/);
  assert.match(homeSrc, /isTestIssue \? "Test client"/);
  assert.doesNotMatch(homeSrc, /Test Client Health Warning/);

  assert.match(cronSrc, /healStaleSheetRecalc:\s*Boolean\(req\.body\?\.healStaleSheetRecalc\)/);

  assert.match(SYSTEM_VERSION, /^\d+\.\d{3}$/);
  assert.ok(parseFloat(SYSTEM_VERSION) >= 2.795, `Expected SYSTEM_VERSION >= 2.795, got ${SYSTEM_VERSION}`);
});

test("Cat99.6: Suppressed in-flight bridgePendingSync mismatches do not leak into mismatchClientsCount or trigger false watchdog alerts", async () => {
  invalidateSystemHealthCache();
  const nowIso = new Date().toISOString();
  const liveId = makeSyntheticUuid(99006);

  const { supabase } = resetOfflineHarness({
    supabaseOptions: { strictSchema: true },
    supabaseSeed: {
      clients: [
        makeClientRowRecord({
          clientId: liveId,
          clientName: "Inflight Bridge Co",
          clientSheetId: "sb-client-inflight99",
          masterSheetId: "sb-master-inflight99",
          modes: { sheet_bridge_mode: "off" },
        }),
      ],
      system_config: [
        { key: "supabase_cron_clock", value: { lastWebhookReceivedAt: nowIso } },
        { key: "parity_monitor_telemetry", value: { lastCompletedAt: nowIso, lastStatus: "success" } },
        { key: "system_integrity_telemetry", value: { checkedAt: nowIso, telemetryErrors: [] } },
        { key: "system_watchdog_state", value: { activeIncidents: {}, transientCounts: {} } },
      ],
    },
  });

  if (redisClient?.isOpen) {
    await redisClient.set("triage_precomputed", JSON.stringify({ computedAt: nowIso }));
  }

  // 1) Transient bridgePendingSync with no prior mismatch must NOT increment mismatch counts or alert watchdog
  const suppressedRes = await checkAndNotifyClientParity({
    dryRunEmail: true,
    persistState: true,
    persistTelemetry: true,
    requireConsecutiveMismatchRuns: 2,
    parityReportOverride: {
      checkedAt: nowIso,
      clientsChecked: 1,
      results: [
        {
          clientName: "Inflight Bridge Co",
          bridgePendingSync: true,
          dashboardMismatchCount: 0,
          cashMismatchCount: 4,
          relationalMismatchCount: 0,
          totalMismatchCount: 4,
          sampleMismatches: [
            { tab: "Cash", cell: "G12", rowLabel: "Cash in", colLabel: "Jan 27", sheetValue: 100, supabaseValue: 200 },
          ],
          error: null,
        },
      ],
    },
  });

  assert.equal(suppressedRes.mismatchClientsCount, 0);
  assert.equal(suppressedRes.productionMismatchClientsCount, 0);
  assert.equal(suppressedRes.bridgePendingClientsCount, 1);
  assert.equal(suppressedRes.newlyFlaggedCount, 0);

  const savedParity = supabase
    .__getRows("system_config")
    .filter((r) => r.key === "client_parity_monitor_state")
    .at(-1)?.value;
  assert.equal(savedParity.mismatchClientsCount, 0);
  assert.equal(savedParity.productionMismatchClientsCount, 0);
  assert.equal(savedParity.bridgePendingClientsCount, 1);
  assert.deepEqual(savedParity.clients, {});
  assert.deepEqual(savedParity.pendingMismatches, {});

  // Watchdog reading that persisted state must report completely healthy (zero parity_monitor_mismatch false alarm)
  invalidateSystemHealthCache();
  const health = await getSystemHealthSummary({ bypassCache: true });
  assert.equal(health.healthy, true);
  assert.equal(health.issues.find((i) => i.id === "parity_monitor_mismatch"), undefined);

  // 2) If client ALREADY has an active notified mismatch in `clients`, bridgePendingSync preserves mismatch count
  resetOfflineHarness({
    supabaseOptions: { strictSchema: true },
    supabaseSeed: {
      system_config: [
        {
          key: "client_parity_monitor_state",
          value: {
            lastCheckedAt: nowIso,
            clients: {
              "Inflight Bridge Co": {
                fingerprint: "0:4:0|",
                notifiedAt: nowIso,
                totalMismatchCount: 4,
                cashMismatchCount: 4,
                tabs: ["Cash"],
              },
            },
            pendingMismatches: {},
            transientErrors: {},
            baselines: {},
          },
        },
      ],
    },
  });

  const persistedRes = await checkAndNotifyClientParity({
    dryRunEmail: true,
    persistState: false,
    persistTelemetry: false,
    requireConsecutiveMismatchRuns: 2,
    parityReportOverride: {
      checkedAt: nowIso,
      clientsChecked: 1,
      results: [
        {
          clientName: "Inflight Bridge Co",
          bridgePendingSync: true,
          dashboardMismatchCount: 0,
          cashMismatchCount: 4,
          relationalMismatchCount: 0,
          totalMismatchCount: 4,
          sampleMismatches: [],
          error: null,
        },
      ],
    },
  });
  assert.equal(persistedRes.mismatchClientsCount, 1);
  assert.equal(persistedRes.productionMismatchClientsCount, 1);
  assert.equal(persistedRes.bridgePendingClientsCount, 0);
});
