import { resetOfflineHarness, createMockReqRes } from "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";

const {
  formatTextForSheetUserEntered,
  formatInvoiceRefForSheet,
  stripSheetTextEscape,
} = await import("../../utils/helpers.js");
const {
  isBridgeTextOnlyCell_,
  isSheetDateSerialCoercionOfText,
  areBridgeCellsEquivalent,
  coalesceRowChangesToBatchRanges,
  computeThreeWayTabMerge,
} = await import("../../services/clientSheetBridgeService.js");
const {
  normalizeCellForStorage,
} = await import("../../services/utils/sheetValueUtils.js");
const {
  NativeGridTab,
} = await import("./helpers/nativeGridWorkspace.mjs");
const {
  TRIAGE_CONFIRMED_PIPELINE_TEXT_ONLY_COLS,
} = await import("../../services/triageActionsService.js");
const {
  reopenUnassignedAlertsInMemory,
  reconcileResolvedDiscrepancyAlertsInMemoryAndCache,
} = await import("../../services/alertState.js");
const {
  compactAlertMemory,
  readAlertMemory,
} = await import("../../services/alertMemory.js");
const {
  shouldTriggerInlineAlertMemoryCompaction,
  resolveSweepChunkSize,
  resolveInLambdaSweepLimits,
} = await import("../../services/triageSweepService.js");
const {
  isMissingExpenseDiscrepancyAlert,
  handleGetPrecomputed,
  PRECOMPUTED_KEY,
} = await import("../../services/triageShared.js");

test("Text coercion helpers: formatTextForSheetUserEntered, formatInvoiceRefForSheet, stripSheetTextEscape", () => {
  assert.equal(formatTextForSheetUserEntered("6583-1"), "'6583-1");
  assert.equal(formatTextForSheetUserEntered("6577-1"), "'6577-1");
  assert.equal(formatTextForSheetUserEntered("0008"), "'0008");
  assert.equal(formatTextForSheetUserEntered("1/2"), "'1/2");
  assert.equal(formatTextForSheetUserEntered("=SUM(A1)"), "'=SUM(A1)");
  assert.equal(formatTextForSheetUserEntered("-123"), "'-123");
  assert.equal(formatTextForSheetUserEntered("'6583-1"), "'6583-1");
  assert.equal(formatTextForSheetUserEntered(""), "");
  assert.equal(formatTextForSheetUserEntered(null), "");

  assert.equal(formatInvoiceRefForSheet("6583-1"), "'6583-1");
  assert.equal(formatInvoiceRefForSheet("'6583-1"), "'6583-1");
  assert.equal(stripSheetTextEscape("'6583-1"), "6583-1");
  assert.equal(stripSheetTextEscape("6583-1"), "6583-1");
  assert.equal(stripSheetTextEscape("'0008"), "0008");
});

test("Bridge text-only protection: coalescing, coercion equivalence rejection, and 3-way merge self-heal", () => {
  assert.equal(isBridgeTextOnlyCell_("Confirmed", 2, 42), true); // AQ
  assert.equal(isBridgeTextOnlyCell_("Confirmed", 2, 49), true); // AX
  assert.equal(isBridgeTextOnlyCell_("Confirmed", 2, 56), true); // BE
  assert.equal(isBridgeTextOnlyCell_("Confirmed", 2, 2), true);  // C
  assert.equal(isBridgeTextOnlyCell_("Confirmed", 2, 81), true); // CD
  assert.equal(isBridgeTextOnlyCell_("Confirmed", 2, 88), true); // CK
  assert.equal(isBridgeTextOnlyCell_("Confirmed", 2, 95), true); // CR
  assert.equal(isBridgeTextOnlyCell_("Confirmed", 2, 41), false); // AP amount is numeric

  assert.equal(isSheetDateSerialCoercionOfText(1710433, "6583-1"), true);
  assert.equal(isSheetDateSerialCoercionOfText(1708242, "6577-1"), true);
  assert.equal(isSheetDateSerialCoercionOfText(1710433, "9999-1"), false);

  assert.equal(areBridgeCellsEquivalent("6583-1", 1710433, { strictText: true }), false);
  assert.equal(areBridgeCellsEquivalent("0008", 8, { strictText: true }), false);
  assert.equal(areBridgeCellsEquivalent("0008", 8, { strictText: false }), false);
  assert.equal(areBridgeCellsEquivalent("2,500", 2500, { strictText: false }), true);

  const ranges = coalesceRowChangesToBatchRanges("Confirmed", [
    { row0: 5, col0: 41, to: 600 },
    { row0: 5, col0: 42, to: "6583-1" },
    { row0: 5, col0: 2, to: "0008" },
  ]);
  const r2 = ranges.find((r) => r.range === "Confirmed!C6");
  const r42 = ranges.find((r) => r.range === "Confirmed!AP6:AQ6");
  assert.equal(r2?.values?.[0]?.[0], "'0008");
  assert.deepEqual(r42?.values?.[0], [600, "'6583-1"]);

  // Simulated 3-way merge where Google Sheet coerced "6583-1" -> 1710433
  const headers = ["Client", "Job name", "Project code"];
  const makeRow = (invRef) => {
    const row = new Array(58).fill("");
    row[0] = "Fools on Stage Limited";
    row[1] = "Fly you Fools weeklies";
    row[41] = 600;
    row[42] = invRef;
    return row;
  };
  const merge = computeThreeWayTabMerge({
    tabName: "Confirmed",
    baselineValues: [headers, makeRow("6583-1")],
    sheetValues: [headers, makeRow(1710433)],
    sheetFormulas: [headers, makeRow(1710433)],
    supaValues: [headers, makeRow("6583-1")],
    supaFormulas: [headers, makeRow("6583-1")],
    allowInbound: true,
  });

  // Must NOT overwrite Supabase "6583-1" with 1710433, and MUST schedule self-heal outbound write
  assert.equal(merge.mergedValues[1][42], "6583-1");
  assert.equal(
    merge.inboundCellChanges.some((c) => c.row0 === 1 && c.col0 === 42),
    false
  );
  assert.ok(
    merge.outboundCellChanges.some((c) => c.row0 === 1 && c.col0 === 42 && c.to === "6583-1")
  );
});

test("Virtual grid and triage text-only guards preserve dash/leading-zero strings", () => {
  assert.equal(normalizeCellForStorage("client", "Confirmed", 5, 42, "6583-1", "USER_ENTERED"), "6583-1");
  assert.equal(normalizeCellForStorage("client", "Confirmed", 5, 42, "0008", "USER_ENTERED"), "0008");
  assert.equal(normalizeCellForStorage("master", "InvFromApp", 3, 2, "6583-1", "USER_ENTERED"), "6583-1");
  assert.equal(normalizeCellForStorage("master", "InvFromApp", 3, 2, "0008", "USER_ENTERED"), "0008");

  const tab = new NativeGridTab({
    sheetRole: "client",
    name: "Confirmed",
    valuesGrid: [["Client", "Job name"], ["Acme", "Job 1"]],
    isRemote: true,
  });
  tab.setCell(2, 43, "6583-1", { isRef: true });
  tab.setCell(2, 3, "0008");
  assert.equal(tab.getValue(2, 43), "6583-1");
  assert.equal(tab.getValue(2, 3), "0008");
  const mutations = tab.mutationPhases || [];
  assert.equal(mutations[0]?.type, "values");
  assert.ok((mutations[0]?.data?.length || 0) >= 2);
  assert.equal(mutations[0].data[0].values[0][0], "'6583-1");
  assert.equal(mutations[0].data[1].values[0][0], "'0008");

  for (const colLetter of ["C", "AB", "CD", "CE", "CK", "CL", "CR"]) {
    assert.equal(TRIAGE_CONFIRMED_PIPELINE_TEXT_ONLY_COLS.has(colLetter), true, `Expected ${colLetter} in text-only set`);
  }
  assert.equal(TRIAGE_CONFIRMED_PIPELINE_TEXT_ONLY_COLS.has("CF"), false);
});

test("Alert reopening and discrepancy reconciliation helpers handle unassigned/resolved alerts cleanly", async () => {
  resetOfflineHarness();
  assert.equal(typeof reopenUnassignedAlertsInMemory, "function");
  assert.equal(typeof reconcileResolvedDiscrepancyAlertsInMemoryAndCache, "function");

  // Early-exit safety with empty inputs
  await reopenUnassignedAlertsInMemory(null, { clientName: "ANRPR", invoiceNos: [], expenseIds: [] });
  await reconcileResolvedDiscrepancyAlertsInMemoryAndCache(null, { clientName: "", activeInvoiceDiscrNos: new Set() });
});

test("compactAlertMemory preserves cachedOptionsJSON on pending_automation rows and clears inactive rows", async () => {
  const acId = "offline-ac-sheet";
  const nowIso = new Date().toISOString();
  const expiredIso = new Date(Date.now() - 45 * 86400000).toISOString();
  const sampleOpts = JSON.stringify([{ matchType: "vat_fix", title: "Fix VAT flag" }]);

  // 1. Supabase control-plane mode: verify cached & pending_automation keep options while accepted/auto_resolved strip them and expired rows prune
  const { supabase } = resetOfflineHarness({
    supabaseSeed: {
      alert_memory: [
        {
          sheet_row_index: 2,
          fingerprint_hash: "fp-cached-1",
          alert_type: "invoiceDashboardDiscr",
          client_name: "Incredibble",
          alert_summary: "Cached alert",
          cached_options_json: sampleOpts,
          status: "cached",
          ignore_reason: "",
          first_seen: nowIso,
          last_seen: nowIso,
          last_rechecked: nowIso,
          data_snapshot: "{}",
          category: "discrepancy",
        },
        {
          sheet_row_index: 3,
          fingerprint_hash: "fp-pending-1",
          alert_type: "contractorsDashboardDiscr",
          client_name: "Incredibble",
          alert_summary: "Pending automation contractor alert",
          cached_options_json: sampleOpts,
          status: "pending_automation",
          ignore_reason: "",
          first_seen: nowIso,
          last_seen: nowIso,
          last_rechecked: nowIso,
          data_snapshot: "{}",
          category: "discrepancy",
        },
        {
          sheet_row_index: 4,
          fingerprint_hash: "fp-accepted-1",
          alert_type: "invoiceDashboardDiscr",
          client_name: "Incredibble",
          alert_summary: "Accepted alert",
          cached_options_json: sampleOpts,
          status: "accepted",
          ignore_reason: "",
          first_seen: nowIso,
          last_seen: nowIso,
          last_rechecked: nowIso,
          data_snapshot: "{}",
          category: "discrepancy",
        },
        {
          sheet_row_index: 5,
          fingerprint_hash: "fp-resolved-1",
          alert_type: "invoiceDashboardDiscr",
          client_name: "Incredibble",
          alert_summary: "Auto-resolved alert",
          cached_options_json: sampleOpts,
          status: "auto_resolved",
          ignore_reason: "",
          first_seen: nowIso,
          last_seen: nowIso,
          last_rechecked: nowIso,
          data_snapshot: "{}",
          category: "discrepancy",
        },
        {
          sheet_row_index: 6,
          fingerprint_hash: "fp-expired-1",
          alert_type: "invoiceDashboardDiscr",
          client_name: "Incredibble",
          alert_summary: "Expired auto-resolved alert",
          cached_options_json: "",
          status: "auto_resolved",
          ignore_reason: "",
          first_seen: expiredIso,
          last_seen: expiredIso,
          last_rechecked: expiredIso,
          data_snapshot: "{}",
          category: "discrepancy",
        },
      ],
    },
  });

  const firstPass = await compactAlertMemory(null, acId);
  assert.equal(firstPass.originalRows, 5);
  assert.equal(firstPass.keptRows, 4);
  assert.equal(firstPass.prunedRows, 1);
  assert.equal(firstPass.optionsClearedCount, 2);

  const rowsAfter = await readAlertMemory(null, acId, { bypassCache: true });
  const byHash = new Map(rowsAfter.map((r) => [r.fingerprintHash, r]));

  assert.equal(byHash.get("fp-cached-1")?.cachedOptionsJSON, sampleOpts);
  assert.equal(byHash.get("fp-pending-1")?.cachedOptionsJSON, sampleOpts);
  assert.equal(byHash.get("fp-accepted-1")?.cachedOptionsJSON, "");
  assert.equal(byHash.get("fp-resolved-1")?.cachedOptionsJSON, "");
  assert.equal(byHash.has("fp-expired-1"), false);

  const { data: dbRows } = await supabase
    .from("alert_memory")
    .select("fingerprint_hash, cached_options_json")
    .in("fingerprint_hash", ["fp-cached-1", "fp-pending-1", "fp-accepted-1", "fp-resolved-1"]);
  assert.equal(dbRows.length, 4);
  const dbMap = new Map(dbRows.map((r) => [r.fingerprint_hash, r.cached_options_json]));
  assert.equal(dbMap.get("fp-cached-1"), sampleOpts);
  assert.equal(dbMap.get("fp-pending-1"), sampleOpts);
  assert.equal(dbMap.get("fp-accepted-1"), "");
  assert.equal(dbMap.get("fp-resolved-1"), "");

  // Immediate second run must be a clean no-op
  const secondPass = await compactAlertMemory(null, acId);
  assert.equal(secondPass.prunedRows, 0);
  assert.equal(secondPass.optionsClearedCount, 0);

  // 2. Duplicate dedup merge in Supabase mode: pending_automation winner inherits loser's cachedOptionsJSON
  const { supabase: sbDup } = resetOfflineHarness({
    controlPlaneSource: "supabase",
    supabaseSeed: {
      alert_memory: [
        {
          id: 101,
          sheet_row_index: 2,
          fingerprint_hash: "fp-dup-pending",
          alert_type: "contractorsDashboardDiscr",
          client_name: "Incredibble",
          alert_summary: "Winner no opts",
          cached_options_json: "",
          status: "pending_automation",
          ignore_reason: "",
          first_seen: nowIso,
          last_seen: nowIso,
          last_rechecked: nowIso,
          data_snapshot: "{}",
          category: "discrepancy",
        },
        {
          id: 102,
          sheet_row_index: 3,
          fingerprint_hash: "fp-dup-pending",
          alert_type: "contractorsDashboardDiscr",
          client_name: "Incredibble",
          alert_summary: "Loser with opts",
          cached_options_json: sampleOpts,
          status: "pending_automation",
          ignore_reason: "",
          first_seen: nowIso,
          last_seen: nowIso,
          last_rechecked: nowIso,
          data_snapshot: "{}",
          category: "discrepancy",
        },
      ],
    },
  });
  // Read & compact directly from Supabase alert_memory with 0 Sheets calls
  await readAlertMemory(null, acId, { bypassCache: true });
  const sbDedup = await compactAlertMemory(null, acId);
  assert.equal(sbDedup.originalRows, 2);
  assert.equal(sbDedup.keptRows, 1);
  assert.equal(sbDedup.prunedRows, 1);
  assert.equal(sbDedup.optionsClearedCount, 0);

  const rowsAfterDup = await readAlertMemory(null, acId, { bypassCache: true });
  assert.equal(rowsAfterDup.length, 1);
  assert.equal(rowsAfterDup[0].status, "pending_automation");
  assert.equal(rowsAfterDup[0].cachedOptionsJSON, sampleOpts);
  assert.equal(sbDup.__getRows("alert_memory").length, 1);
});

test("shouldTriggerInlineAlertMemoryCompaction ignores permanent rows below ceiling and triggers on transient spike", () => {
  const makeRows = (count, status) => Array.from({ length: count }, () => ({ status }));

  // 2,500 permanent + 1,000 auto_resolved -> total 3,500 (>2000), transient 1,000 (<=2000) -> no compaction
  const permanentHeavy = [
    ...makeRows(1500, "accepted"),
    ...makeRows(1000, "ignored"),
    ...makeRows(1000, "auto_resolved"),
  ];
  const res1 = shouldTriggerInlineAlertMemoryCompaction(permanentHeavy);
  assert.equal(res1.shouldCompact, false);
  assert.equal(res1.totalCount, 3500);
  assert.equal(res1.transientCount, 1000);
  assert.equal(res1.reason, "");

  // 1,500 permanent + 2,100 auto_resolved -> transient 2,100 (>2000) -> triggers transient_threshold
  const transientSpike = [
    ...makeRows(1500, "accepted"),
    ...makeRows(2100, "auto_resolved"),
  ];
  const res2 = shouldTriggerInlineAlertMemoryCompaction(transientSpike);
  assert.equal(res2.shouldCompact, true);
  assert.equal(res2.transientCount, 2100);
  assert.equal(res2.reason, "transient_threshold");

  // 6,100 permanent + 10 cached -> total 6,110 (>6000) -> triggers total_ceiling
  const overCeiling = [
    ...makeRows(6100, "accepted"),
    ...makeRows(10, "cached"),
  ];
  const res3 = shouldTriggerInlineAlertMemoryCompaction(overCeiling);
  assert.equal(res3.shouldCompact, true);
  assert.equal(res3.totalCount, 6110);
  assert.equal(res3.transientCount, 10);
  assert.equal(res3.reason, "total_ceiling");
});

test("isMissingExpenseDiscrepancyAlert and handleGetPrecomputed never populate activeExpenseIds for VAT/amount/date mismatches", async () => {
  assert.equal(isMissingExpenseDiscrepancyAlert({ data: { flags: ["1", "", "", "", "", "", "", ""] } }), true);
  assert.equal(isMissingExpenseDiscrepancyAlert({ data: { flags: ["", "", "", "", "1", "", "", ""] } }), false);
  assert.equal(isMissingExpenseDiscrepancyAlert({ data: { flags: ["", "", "", "1", "", "", "", ""] } }), false);
  assert.equal(isMissingExpenseDiscrepancyAlert({ data: { flags: [] } }), false);
  assert.equal(isMissingExpenseDiscrepancyAlert(null), false);

  const acId = "offline-ac-sheet";
  const { rawSheets, redis } = resetOfflineHarness({
    supabaseSeed: {
      clients: [
        {
          id: "c-inc",
          client_name: "Incredibble",
          status: "Live",
          setup_mode: false,
          metadata: {},
        },
      ],
      users: [
        { email: "admin@gothrive.uk", role: "Admin", is_admin: true, assigned_clients: [] },
      ],
    },
  });

  await redis.set(
    PRECOMPUTED_KEY,
    JSON.stringify({
      sessionId: "sess-test-1",
      computedAt: new Date().toISOString(),
      alerts: [
        {
          clientName: "Incredibble",
          type: "expense",
          flagType: "contractorsDashboardDiscr",
          alertType: "contractorsDashboardDiscr",
          fingerprintHash: "fp-missing-exp-1001",
          data: { flags: ["1", "", "", "", "", "", "", ""] },
          summary: { transactionId: "1001", reference: "INV-1001" },
        },
        {
          clientName: "Incredibble",
          type: "expense",
          flagType: "contractorsDashboardDiscr",
          alertType: "contractorsDashboardDiscr",
          fingerprintHash: "fp-vat-exp-7555",
          data: { flags: ["", "", "", "", "1", "", "", ""] },
          summary: { transactionId: "7555", reference: "LW00476" },
        },
      ],
      proactiveAlerts: [],
      noActionAlerts: [],
      clientsWithFlags: [
        {
          clientName: "Incredibble",
          masterSheetId: "sb-master-incredibble",
          clientSheetId: "sb-client-incredibble",
          flags: { contractorsDashboardDiscr: true },
        },
      ],
      noActionAnalysisResults: {},
    })
  );

  const { req, res } = createMockReqRes({
    body: { action: "get_precomputed", automationCommanderSheetId: acId, bustCache: true },
    sessionUser: { email: "admin@gothrive.uk", isAdmin: true, role: "Admin" },
  });
  await handleGetPrecomputed(req, res, rawSheets);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body?.success, true);
  assert.equal(res.body?.totalAlerts, 2);
  const incClient = (res.body?.clientsWithFlags || []).find((c) => c.clientName === "Incredibble");
  assert.ok(incClient);
  assert.equal(incClient.alertCounts?.contractorsDashboardDiscr, 2);
  assert.equal(incClient.activeExpenseIds.includes("1001"), true);
  assert.equal(incClient.activeExpenseIds.includes("7555"), false);
});

test("resolveSweepChunkSize and resolveInLambdaSweepLimits avoid Vercel HTTP 508 hop limits", () => {
  assert.equal(resolveSweepChunkSize({ forceProactive: true }), 5);
  assert.equal(resolveSweepChunkSize({ forceAll: true }), 5);
  assert.equal(resolveSweepChunkSize({}), 6);

  // 13 clients take <= 3 chunks at chunkSize=5
  assert.ok(Math.ceil(13 / resolveSweepChunkSize({ forceProactive: true })) <= 3);

  assert.equal(resolveInLambdaSweepLimits({ AWS_LAMBDA_FUNCTION_MEMORY_SIZE: "1024" }).maxRssMb, 768);
  assert.equal(resolveInLambdaSweepLimits({ AWS_LAMBDA_FUNCTION_MEMORY_SIZE: "2048" }).maxRssMb, 1536);
  assert.ok(resolveInLambdaSweepLimits({}).maxRssMb >= 700);
});
