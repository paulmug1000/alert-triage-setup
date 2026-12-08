import { resetOfflineHarness, createMockReqRes } from "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";

const {
  buildAlertFingerprint,
  buildAlertFingerprintLegacy,
  readHandledAlertHashes,
  replaceHandledAlertHashesCache,
  updateHandledAlertHashesBatch,
  updateAlertMemoryRow,
  readAlertMemory,
} = await import("../../services/alertMemory.js");
const {
  handleAcknowledgeProactiveAlert,
  handleResolveProactiveAlert,
  handleGetProactiveAlerts,
} = await import("../../services/alertState.js");
const {
  PRECOMPUTED_KEY,
  invalidatePrecomputedMemoryCache,
  handleGetPrecomputed,
  isMissingExpenseDiscrepancyAlert,
} = await import("../../services/triageShared.js");
const {
  handleStorePrecomputed,
  isInvoicePlaceholderStillActive_,
  readCRMCompAlerts,
} = await import("../../services/triageSweepService.js");
const {
  preloadClientRelationalProactiveBundle,
  isInvoicePlaceholderActiveFromBundle,
} = await import("../../services/relationalProactiveService.js");
const { computeExpectedDaysToPay_ } = await import("../../services/triageAnalyzerService.js");
const {
  RELATIONAL_TRIAGE_TEXT_ONLY_COLS,
  formatTriageCellValue_,
  forceTextForTriageCol_,
} = await import("../../services/relationalTriageService.js");
const {
  extractDigestAlertSummary,
  classifyDigestAlertCategory,
} = await import("../../services/dailyAlertsNotifier.js");
const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");
const { invalidateSheetContextCache } = await import("../../services/masterEngineService.js");

const AC_SHEET_ID = "offline-ac-sheet";
const CLIENT_NAME = "Incredibble";
const CLIENT_SHEET_ID = "sb-client-incredibble";
const MASTER_SHEET_ID = "sb-master-incredibble";

const ADMIN_USER = {
  email: "admin@gothrive.uk",
  name: "Admin User",
  role: "Admin",
  isAdmin: true,
  isReadOnly: false,
  allowedClients: [],
};

function makeEmptyAcBook() {
  return {
    [AC_SHEET_ID]: {
      AlertMemory: {
        sheetId: 10,
        values: [
          [
            "FingerprintHash",
            "AlertType",
            "ClientName",
            "AlertSummary",
            "CachedOptionsJSON",
            "Status",
            "IgnoreReason",
            "FirstSeen",
            "LastSeen",
            "LastRechecked",
            "DataSnapshot",
            "Category",
          ],
        ],
      },
      AutoUpdates: {
        sheetId: 11,
        values: [
          ["ClientName", "MasterSheetId", "ClientSheetId", "Status", "Tier"],
          [CLIENT_NAME, MASTER_SHEET_ID, CLIENT_SHEET_ID, "Live", ""],
        ],
      },
      Log: {
        sheetId: 12,
        values: [["Timestamp", "Details"]],
      },
    },
  };
}

function makeBaseSupabaseSeed(extra = {}) {
  return {
    clients: [
      {
        id: "client-uuid-1",
        client_name: CLIENT_NAME,
        master_sheet_id: MASTER_SHEET_ID,
        client_sheet_id: CLIENT_SHEET_ID,
        automation_commander_sheet_id: AC_SHEET_ID,
        status: "Live",
        setup_mode: false,
        metadata: {},
      },
    ],
    users: [
      {
        email: ADMIN_USER.email,
        name: ADMIN_USER.name,
        role: "Admin",
        is_admin: true,
        is_read_only: false,
        assigned_clients: [],
      },
    ],
    ...extra,
  };
}

test("Batch 1 Fix 1.1: non-missing expense & invoice discrepancies are NOT suppressed into activeExpenseIds", async () => {
  invalidatePrecomputedMemoryCache();
  const { rawSheets, redis } = resetOfflineHarness({
    supabaseSeed: makeBaseSupabaseSeed(),
    sheetsBooks: makeEmptyAcBook(),
    redisOpen: true,
    controlPlaneSource: "supabase",
  });

  const missingExp = {
    clientName: CLIENT_NAME,
    type: "expense",
    flagType: "contractorsDashboardDiscr",
    alertType: "contractorsDashboardDiscr",
    data: {
      accounting: ["1001", "Vendor A", "01-Jan-26", "100"],
      confirmed: [],
      flags: ["1", "", "", "", "", "", "", ""],
    },
    summary: { transactionId: "1001", reference: "BILL-1001" },
  };
  const vatMismatchExp = {
    clientName: CLIENT_NAME,
    type: "expense",
    flagType: "contractorsDashboardDiscr",
    alertType: "contractorsDashboardDiscr",
    data: {
      accounting: ["7555", "Vendor B", "01-Jan-26", "250"],
      confirmed: ["Vendor B", "01-Jan-26", "250"],
      flags: ["", "", "", "", "1", "", "", ""],
    },
    summary: { transactionId: "7555", reference: "BILL-7555" },
  };
  const missingInv = {
    clientName: CLIENT_NAME,
    type: "invoice",
    flagType: "invoiceDashboardDiscr",
    alertType: "invoiceDashboardDiscr",
    data: {
      accounting: ["Acme", "Job 1", "500", "500", "0", "INV-100", "01-Jan-26"],
      confirmed: [],
      flags: ["1", "", "", "", "", "", ""],
    },
    summary: { invoiceNo: "INV-100" },
  };
  const amountMismatchInv = {
    clientName: CLIENT_NAME,
    type: "invoice",
    flagType: "invoiceDashboardDiscr",
    alertType: "invoiceDashboardDiscr",
    data: {
      accounting: ["Acme", "Job 2", "750", "750", "0", "INV-101", "01-Jan-26"],
      confirmed: ["INV-101", "Acme", "700", "01-Jan-26"],
      flags: ["", "", "1", "", "", "", ""],
    },
    summary: { invoiceNo: "INV-101" },
  };

  assert.equal(isMissingExpenseDiscrepancyAlert(missingExp), true);
  assert.equal(isMissingExpenseDiscrepancyAlert(vatMismatchExp), false);

  for (const a of [missingExp, vatMismatchExp, missingInv, amountMismatchInv]) {
    a.fingerprintHash = buildAlertFingerprint(a);
  }

  await redis.set(
    PRECOMPUTED_KEY,
    JSON.stringify({
      sessionId: "sess-batch1-1",
      computedAt: new Date().toISOString(),
      alerts: [missingExp, vatMismatchExp, missingInv, amountMismatchInv],
      proactiveAlerts: [],
      noActionAlerts: [],
      clientsWithFlags: [
        {
          clientName: CLIENT_NAME,
          masterSheetId: MASTER_SHEET_ID,
          clientSheetId: CLIENT_SHEET_ID,
          flags: { contractorsDashboardDiscr: true, invoiceDashboardDiscr: true },
        },
      ],
      noActionAnalysisResults: {},
    })
  );

  const { req, res } = createMockReqRes({
    method: "POST",
    sessionUser: ADMIN_USER,
    body: {
      action: "get_precomputed",
      automationCommanderSheetId: AC_SHEET_ID,
      bustCache: true,
    },
  });

  await handleGetPrecomputed(req, res, rawSheets);
  assert.equal(res.statusCode, 200);
  const clientEntry = (res.body?.clientsWithFlags || []).find((c) => c.clientName === CLIENT_NAME);
  assert.ok(clientEntry, "expected client entry in clientsWithFlags");
  assert.equal(clientEntry.activeExpenseIds.includes("1001"), true);
  assert.equal(clientEntry.activeExpenseIds.includes("7555"), false);
  assert.equal(clientEntry.activeInvoiceIds.includes("INV-100"), true);
});

test("Batch 1 Fix 1.2: proactive legacyAlertKey never blackholes distinct retainer_invoice alerts, while honoring legacy 'ignored'", async () => {
  invalidatePrecomputedMemoryCache();
  const janAlert = {
    clientName: CLIENT_NAME,
    type: "proactive",
    alertType: "retainer_invoice",
    jobName: "Monthly Retainer",
    expectedByDate: "2026-01-31",
    legacyAlertKey: `${CLIENT_NAME}|proactive|retainer_invoice|Monthly Retainer`,
    alertKey: `${CLIENT_NAME}|proactive|retainer_invoice|Monthly Retainer|2026-01-31`,
  };
  const febAlert = {
    clientName: CLIENT_NAME,
    type: "proactive",
    alertType: "retainer_invoice",
    jobName: "Monthly Retainer",
    expectedByDate: "2026-02-28",
    legacyAlertKey: `${CLIENT_NAME}|proactive|retainer_invoice|Monthly Retainer`,
    alertKey: `${CLIENT_NAME}|proactive|retainer_invoice|Monthly Retainer|2026-02-28`,
  };

  janAlert.fingerprintHash = buildAlertFingerprint(janAlert);
  janAlert.legacyFingerprintHash = buildAlertFingerprintLegacy(janAlert);
  febAlert.fingerprintHash = buildAlertFingerprint(febAlert);
  febAlert.legacyFingerprintHash = buildAlertFingerprintLegacy(febAlert);

  assert.notEqual(janAlert.fingerprintHash, febAlert.fingerprintHash);
  assert.equal(janAlert.legacyFingerprintHash, febAlert.legacyFingerprintHash);

  const nowIso = new Date().toISOString();
  const { rawSheets, redis } = resetOfflineHarness({
    supabaseSeed: makeBaseSupabaseSeed({
      alert_memory: [
        {
          id: "am-jan",
          automation_commander_sheet_id: AC_SHEET_ID,
          fingerprint_hash: janAlert.fingerprintHash,
          alert_type: "retainer_invoice",
          client_name: CLIENT_NAME,
          alert_summary: "Jan retainer",
          status: "cached",
          first_seen: nowIso,
          last_seen: nowIso,
          data_snapshot: JSON.stringify(janAlert),
          category: "proactive",
        },
        {
          id: "am-feb",
          automation_commander_sheet_id: AC_SHEET_ID,
          fingerprint_hash: febAlert.fingerprintHash,
          alert_type: "retainer_invoice",
          client_name: CLIENT_NAME,
          alert_summary: "Feb retainer",
          status: "cached",
          first_seen: nowIso,
          last_seen: nowIso,
          data_snapshot: JSON.stringify(febAlert),
          category: "proactive",
        },
      ],
    }),
    sheetsBooks: makeEmptyAcBook(),
    redisOpen: true,
    controlPlaneSource: "supabase",
  });

  // Acknowledge January alert
  {
    const { req, res } = createMockReqRes({
      method: "POST",
      sessionUser: ADMIN_USER,
      body: {
        automationCommanderSheetId: AC_SHEET_ID,
        clientName: CLIENT_NAME,
        alertKey: janAlert.alertKey,
        alertData: janAlert,
      },
    });
    await handleAcknowledgeProactiveAlert(req, res, rawSheets);
    assert.equal(res.statusCode, 200);
  }

  const handledAfterAck = await readHandledAlertHashes(rawSheets, AC_SHEET_ID);
  assert.equal(handledAfterAck[janAlert.fingerprintHash], "accepted");
  assert.equal(
    handledAfterAck[janAlert.legacyFingerprintHash],
    undefined,
    "legacyFingerprintHash must NOT be added to handledMap on acknowledge"
  );

  // Verify precomputed still returns Feb alert and suppresses Jan alert
  await redis.set(
    PRECOMPUTED_KEY,
    JSON.stringify({
      sessionId: "sess-batch1-2",
      computedAt: nowIso,
      alerts: [],
      noActionAlerts: [],
      proactiveAlerts: [janAlert, febAlert],
      clientsWithFlags: [
        {
          clientName: CLIENT_NAME,
          masterSheetId: MASTER_SHEET_ID,
          clientSheetId: CLIENT_SHEET_ID,
          flags: {},
        },
      ],
      noActionAnalysisResults: {},
    })
  );

  {
    const { req, res } = createMockReqRes({
      method: "POST",
      sessionUser: ADMIN_USER,
      body: {
        action: "get_precomputed",
        automationCommanderSheetId: AC_SHEET_ID,
        bustCache: true,
      },
    });
    await handleGetPrecomputed(req, res, rawSheets);
    assert.equal(res.statusCode, 200);
    const remaining = res.body?.proactiveAlerts || [];
    assert.deepEqual(
      remaining.map((a) => a.expectedByDate),
      ["2026-02-28"]
    );
  }

  // Also test handleGetProactiveAlerts returns Feb alert consistently
  {
    const { req, res } = createMockReqRes({
      method: "POST",
      sessionUser: ADMIN_USER,
      body: {
        automationCommanderSheetId: AC_SHEET_ID,
        clientName: CLIENT_NAME,
      },
    });
    await handleGetProactiveAlerts(req, res, rawSheets);
    assert.equal(res.statusCode, 200);
    const proList = res.body?.alerts || res.body?.proactiveAlerts || [];
    assert.deepEqual(
      proList.map((a) => a.expectedByDate),
      ["2026-02-28"]
    );
  }

  // Also test handleResolveProactiveAlert on Feb does not write legacyHash
  {
    const { req, res } = createMockReqRes({
      method: "POST",
      sessionUser: ADMIN_USER,
      body: {
        automationCommanderSheetId: AC_SHEET_ID,
        clientName: CLIENT_NAME,
        alertKey: febAlert.alertKey,
        alertData: febAlert,
        resolution: "Resolved in test",
      },
    });
    await handleResolveProactiveAlert(req, res, rawSheets);
    assert.equal(res.statusCode, 200);
  }

  const handledAfterResolve = await readHandledAlertHashes(rawSheets, AC_SHEET_ID);
  assert.equal(handledAfterResolve[febAlert.legacyFingerprintHash], undefined);

  // Legacy 'ignored' still honored as fallback when new hash has no direct entry
  const marAlert = {
    clientName: CLIENT_NAME,
    type: "proactive",
    alertType: "retainer_invoice",
    jobName: "Monthly Retainer",
    expectedByDate: "2026-03-31",
    legacyAlertKey: janAlert.legacyAlertKey,
    alertKey: `${CLIENT_NAME}|proactive|retainer_invoice|Monthly Retainer|2026-03-31`,
  };
  marAlert.fingerprintHash = buildAlertFingerprint(marAlert);
  marAlert.legacyFingerprintHash = buildAlertFingerprintLegacy(marAlert);

  await updateHandledAlertHashesBatch(AC_SHEET_ID, {
    [marAlert.legacyFingerprintHash]: "ignored",
  });
  await redis.set(
    PRECOMPUTED_KEY,
    JSON.stringify({
      sessionId: "sess-batch1-2b",
      computedAt: nowIso,
      alerts: [],
      noActionAlerts: [],
      proactiveAlerts: [marAlert],
      clientsWithFlags: [
        {
          clientName: CLIENT_NAME,
          masterSheetId: MASTER_SHEET_ID,
          clientSheetId: CLIENT_SHEET_ID,
          flags: {},
        },
      ],
      noActionAnalysisResults: {},
    })
  );

  {
    const { req, res } = createMockReqRes({
      method: "POST",
      sessionUser: ADMIN_USER,
      body: {
        action: "get_precomputed",
        automationCommanderSheetId: AC_SHEET_ID,
        bustCache: true,
      },
    });
    await handleGetPrecomputed(req, res, rawSheets);
    assert.equal(res.statusCode, 200);
    const remaining = res.body?.proactiveAlerts || [];
    assert.equal(remaining.length, 0, "legacy 'ignored' should still suppress un-handled new hash");
  }
});

test("Batch 1 Fix 1.2b: handleStorePrecomputed removes resurrected 'cached' hashes from Redis handledMap", async () => {
  invalidatePrecomputedMemoryCache();
  const prevSecret = process.env.CRON_SECRET;
  process.env.CRON_SECRET = "batch1-test-cron-secret";

  try {
    const nowIso = new Date().toISOString();
    const { rawSheets } = resetOfflineHarness({
      supabaseSeed: makeBaseSupabaseSeed({
        alert_memory: [
          {
            id: "am-1",
            automation_commander_sheet_id: AC_SHEET_ID,
            fingerprint_hash: "resurrect_hash_1",
            client_name: CLIENT_NAME,
            alert_type: "invoiceDashboardDiscr",
            alert_summary: "Resurrected invoice",
            status: "cached",
            first_seen: nowIso,
            last_seen: nowIso,
            category: "discrepancy",
          },
          {
            id: "am-2",
            automation_commander_sheet_id: AC_SHEET_ID,
            fingerprint_hash: "stay_accepted_2",
            client_name: CLIENT_NAME,
            alert_type: "invoiceDashboardDiscr",
            alert_summary: "Accepted invoice",
            status: "accepted",
            first_seen: nowIso,
            last_seen: nowIso,
            category: "discrepancy",
          },
        ],
      }),
      sheetsBooks: makeEmptyAcBook(),
      redisOpen: true,
      controlPlaneSource: "supabase",
    });

    await replaceHandledAlertHashesCache(AC_SHEET_ID, {
      resurrect_hash_1: "auto_resolved",
      stay_accepted_2: "accepted",
    });

    const { req, res } = createMockReqRes({
      method: "POST",
      sessionUser: ADMIN_USER,
      body: {
        secret: "batch1-test-cron-secret",
        automationCommanderSheetId: AC_SHEET_ID,
        noActionAnalysisResults: {},
      },
    });

    await handleStorePrecomputed(req, res, rawSheets);
    assert.equal(res.statusCode, 200);

    const handledAfter = await readHandledAlertHashes(rawSheets, AC_SHEET_ID);
    assert.equal(
      handledAfter.resurrect_hash_1,
      undefined,
      "active 'cached' row must clear stale handledMap entry"
    );
    assert.equal(
      handledAfter.stay_accepted_2,
      "accepted",
      "non-active handled row must remain in handledMap"
    );
  } finally {
    if (prevSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = prevSecret;
  }
});

test("Batch 1 Fix 1.3: _previousFingerprintHash supersedes old alert_memory row and avoids duplicate active/pma_tasks rows", async () => {
  const prevMirror = process.env.PULSE_SYNC_NORMALIZED_MIRROR_TABLES;
  process.env.PULSE_SYNC_NORMALIZED_MIRROR_TABLES = "true";
  try {
    const { supabase, rawSheets } = resetOfflineHarness({
      supabaseSeed: makeBaseSupabaseSeed({
        alert_memory: [
          {
            id: "am-mig-1",
            automation_commander_sheet_id: AC_SHEET_ID,
            fingerprint_hash: "old_hash_123",
            client_name: CLIENT_NAME,
            alert_type: "retainer_invoice",
            alert_summary: "Legacy retainer",
            status: "task",
            data_snapshot: JSON.stringify({ taskKey: "task_99" }),
            first_seen: "2026-01-01T00:00:00Z",
            last_seen: "2026-01-02T00:00:00Z",
            category: "proactive",
          },
        ],
        pma_tasks: [
          {
            fingerprint_hash: "old_hash_123",
            client_name: CLIENT_NAME,
            alert_type: "retainer_invoice",
            status: "task",
          },
        ],
      }),
      sheetsBooks: makeEmptyAcBook(),
      redisOpen: true,
      controlPlaneSource: "supabase",
    });

    await replaceHandledAlertHashesCache(AC_SHEET_ID, { old_hash_123: "task" });

    await updateAlertMemoryRow(rawSheets, AC_SHEET_ID, null, {
      fingerprintHash: "new_hash_456",
      _previousFingerprintHash: "old_hash_123",
      alertType: "retainer_invoice",
      clientName: CLIENT_NAME,
      alertSummary: "Migrated retainer",
      dataSnapshot: JSON.stringify({ taskKey: "task_99" }),
      status: "task",
      lastSeen: "2026-02-01T00:00:00Z",
    });

    const rows = await readAlertMemory(rawSheets, AC_SHEET_ID, { bypassCache: true });
    const newRow = rows.find((r) => r.fingerprintHash === "new_hash_456");
    const oldRow = rows.find((r) => r.fingerprintHash === "old_hash_123");
    assert.ok(newRow, "new hash row must exist");
    assert.equal(newRow.status, "task");
    assert.equal(oldRow?.status, "superseded", "old hash row must be marked superseded instead of remaining active");

    const activeTaskRows = rows.filter((r) => r.status === "task");
    assert.equal(activeTaskRows.length, 1, "must not leave duplicate active 'task' rows");

    const { data: pmaTasks } = await supabase.from("pma_tasks").select("*");
    assert.equal(pmaTasks.length, 1, "old_hash_123 must be removed from pma_tasks when migrated to new_hash_456");
    assert.equal(pmaTasks[0].fingerprint_hash, "new_hash_456");
  } finally {
    if (prevMirror === undefined) delete process.env.PULSE_SYNC_NORMALIZED_MIRROR_TABLES;
    else process.env.PULSE_SYNC_NORMALIZED_MIRROR_TABLES = prevMirror;
  }
});

test("Batch 1 Fix 1.4: updateHandledAlertHashesBatch never overwrites evicted/corrupt Redis cache with partial 1-entry map", async () => {
  const { redis } = resetOfflineHarness({
    supabaseSeed: makeBaseSupabaseSeed(),
    sheetsBooks: makeEmptyAcBook(),
    redisOpen: true,
    controlPlaneSource: "supabase",
  });

  const cacheKey = `pulse:alert_memory_handled:${AC_SHEET_ID}`;
  const verKey = `pulse:alert_memory_handled_ver:${AC_SHEET_ID}`;

  // Case A: Redis cache evicted (key missing)
  await updateHandledAlertHashesBatch(AC_SHEET_ID, { single_hash: "accepted" });
  assert.equal(
    await redis.get(cacheKey),
    null,
    "missing Redis handled cache must NOT be overwritten with partial 1-entry map"
  );
  assert.ok(await redis.get(verKey), "version key should still bump on cache miss");

  // Case B: Corrupt JSON in Redis cache
  await redis.set(cacheKey, "{corrupt-json");
  await updateHandledAlertHashesBatch(AC_SHEET_ID, { single_hash: "accepted" });
  assert.equal(
    await redis.get(cacheKey),
    "{corrupt-json",
    "corrupt cache should not be replaced by a partial delta map"
  );

  // Case C: Valid existing cache IS merged atomically
  await replaceHandledAlertHashesCache(AC_SHEET_ID, { existing_hash: "ignored" });
  await updateHandledAlertHashesBatch(AC_SHEET_ID, { single_hash: "accepted" });
  const parsed = JSON.parse(await redis.get(cacheKey));
  assert.deepEqual(parsed, {
    existing_hash: "ignored",
    single_hash: "accepted",
  });
});

test("Batch 1 Fix 1.5: placeholder invoice matching strips trailing (Project) / (Retainer) suffix in both Sheet and relational paths", async () => {
  const confirmedHeader = Array(70).fill("");
  const confirmedRow = Array(70).fill("");
  confirmedRow[0] = CLIENT_NAME;
  confirmedRow[1] = "Monthly SEO";
  confirmedRow[41] = "2500";
  confirmedRow[42] = "PLACE-INV-1";
  confirmedRow[43] = "2026-01-31";
  confirmedRow[45] = "Unsent";

  const { rawSheets } = resetOfflineHarness({
    supabaseSeed: makeBaseSupabaseSeed(),
    sheetsBooks: {
      [CLIENT_SHEET_ID]: {
        Confirmed: {
          sheetId: 20,
          values: [confirmedHeader, confirmedRow],
        },
      },
    },
    redisOpen: true,
    controlPlaneSource: "supabase",
  });

  const lineActiveRetainer = "[Confirmed] Stale Invoice - Row 2, Incredibble | Monthly SEO (Retainer), Slot 1: placeholder due 31-Jan-26";
  const lineActiveProject = "[Confirmed] Stale Invoice - Row 2, Incredibble | Monthly SEO (Project), Slot 1: placeholder due 31-Jan-26";
  const lineDifferentJob = "[Confirmed] Stale Invoice - Row 2, Incredibble | Unrelated Job (Retainer), Slot 1: placeholder due 31-Jan-26";

  assert.equal(
    await isInvoicePlaceholderStillActive_(lineActiveRetainer, CLIENT_SHEET_ID, null, rawSheets),
    true
  );
  assert.equal(
    await isInvoicePlaceholderStillActive_(lineActiveProject, CLIENT_SHEET_ID, null, rawSheets),
    true
  );
  assert.equal(
    await isInvoicePlaceholderStillActive_(lineDifferentJob, CLIENT_SHEET_ID, null, rawSheets),
    false
  );

  // Also test relational bundle helper
  const relBundle = {
    clientSheetId: CLIENT_SHEET_ID,
    confirmedData: [confirmedHeader, [...confirmedRow]],
  };
  assert.equal(isInvoicePlaceholderActiveFromBundle(lineActiveRetainer, relBundle), true);
  assert.equal(isInvoicePlaceholderActiveFromBundle(lineActiveProject, relBundle), true);
  assert.equal(isInvoicePlaceholderActiveFromBundle(lineDifferentJob, relBundle), false);

  // Paid or real invoice flips to false
  relBundle.confirmedData[1][45] = "Paid";
  assert.equal(isInvoicePlaceholderActiveFromBundle(lineActiveRetainer, relBundle), false);
  relBundle.confirmedData[1][45] = "Unsent";
  relBundle.confirmedData[1][42] = "INV-999";
  assert.equal(isInvoicePlaceholderActiveFromBundle(lineActiveRetainer, relBundle), false);
});

test("Batch 1 Fix 1.6: preloadClientRelationalProactiveBundle selects child_row_count from pulse_sheet_bridge_layout_map", async () => {
  resetOfflineHarness({
    supabaseSeed: makeBaseSupabaseSeed({
      pulse_jobs: [
        {
          id: "job-pin-1",
          client_id: "client-uuid-1",
          tab_type: "confirmed",
          sheet_row_num: null,
          sort_order: 0,
          customer_name: CLIENT_NAME,
          job_name: "Pinned Job",
        },
      ],
      pulse_sheet_bridge_layout_map: [
        {
          id: "lm-1",
          client_id: "client-uuid-1",
          tab_name: "Confirmed",
          entity_type: "job",
          entity_id: "job-pin-1",
          sheet_row_num: 12,
          row_offset: 0,
          slot_index: null,
          child_row_count: 2,
        },
      ],
    }),
    sheetsBooks: makeEmptyAcBook(),
    redisOpen: true,
    controlPlaneSource: "supabase",
  });

  const bundle = await preloadClientRelationalProactiveBundle(
    {
      clientId: "client-uuid-1",
      clientName: CLIENT_NAME,
      masterSheetId: MASTER_SHEET_ID,
      clientSheetId: CLIENT_SHEET_ID,
    },
    {
      includeJobs: true,
      includeMasterMeta: false,
      includeFinancials: false,
      includeInputs: false,
      includeInvoices: false,
      includePl: false,
    }
  );

  assert.equal(bundle.confirmedJobsByRow.get(12)?.id, "job-pin-1");
});

test("Batch 1 Fix 1.7: readCRMCompAlerts returns null when CRM live lock active and throws on transient read failure", async () => {
  const fixClientId = "00000000-0000-4000-8000-000000000107";
  // 1) Active CRM live lock in sync_schedules.flags.sequence_locks.crm -> returns null (0 Sheets calls)
  {
    const freshTs = new Date().toISOString();

    const { rawSheets } = resetOfflineHarness({
      supabaseSeed: {
        ...makeBaseSupabaseSeed({
          tenant_key_info: [
            {
              client_id: fixClientId,
              client_name: CLIENT_NAME,
              crm_tool: "HubSpot",
              crm_drives: "PipeAndConf",
            },
          ],
          pulse_master_sync_configs: [
            {
              client_id: fixClientId,
              client_name: CLIENT_NAME,
            },
          ],
          sync_schedules: [
            {
              client_id: fixClientId,
              client_name: CLIENT_NAME,
              flags: {
                sequence_locks: {
                  crm: { locked: true, locked_at: freshTs },
                },
              },
            },
          ],
        }),
        clients: [
          {
            ...makeBaseSupabaseSeed().clients[0],
            id: fixClientId,
          },
        ],
      },
      sheetsBooks: makeEmptyAcBook(),
      redisOpen: true,
      controlPlaneSource: "supabase",
    });
    invalidateTenantKeyInfoCache();
    invalidateSheetContextCache();

    const lockResult = await readCRMCompAlerts(
      rawSheets,
      MASTER_SHEET_ID,
      "Pipeline",
      ["crmCopiedConfChecked"],
      MASTER_SHEET_ID
    );
    assert.equal(lockResult, null, "active CRM lock must return null rather than []");
    assert.equal(rawSheets.__calls.length, 0);
  }

  // 2a) Relational transient read failure -> rejects (does NOT swallow as [])
  {
    const { rawSheets, supabase } = resetOfflineHarness({
      supabaseSeed: {
        ...makeBaseSupabaseSeed({
          tenant_key_info: [
            {
              client_id: fixClientId,
              client_name: CLIENT_NAME,
              crm_tool: "HubSpot",
              crm_drives: "PipeAndConf",
            },
          ],
          pulse_master_sync_configs: [
            {
              client_id: fixClientId,
              client_name: CLIENT_NAME,
              data_chg_alert_grid: [[], [], [], []],
            },
          ],
        }),
        clients: [
          {
            ...makeBaseSupabaseSeed().clients[0],
            id: fixClientId,
          },
        ],
      },
      sheetsBooks: makeEmptyAcBook(),
      redisOpen: true,
      controlPlaneSource: "supabase",
    });
    invalidateTenantKeyInfoCache();
    invalidateSheetContextCache();

    supabase.__failNext({
      table: "pulse_discrepancies",
      op: "select",
      error: new Error("Supabase 503 transient failure"),
    });

    await assert.rejects(
      () => readCRMCompAlerts(rawSheets, MASTER_SHEET_ID, "Pipeline", ["crmCopiedConfChecked"], MASTER_SHEET_ID),
      /Supabase 503 transient failure/
    );
  }

  // 2b) Unmapped fallback transient Sheets read failure -> rejects (does NOT swallow as [])
  resetOfflineHarness({
    supabaseSeed: { ...makeBaseSupabaseSeed(), clients: [] },
    sheetsBooks: {},
    redisOpen: true,
    controlPlaneSource: "supabase",
  });
  invalidateTenantKeyInfoCache();
  invalidateSheetContextCache();

  const failingSheets = {
    spreadsheets: {
      values: {
        get: async () => {
          throw new Error("Sheets 503 transient failure");
        },
        batchGet: async () => {
          throw new Error("Sheets 503 transient failure");
        },
      },
    },
  };

  await assert.rejects(
    () => readCRMCompAlerts(failingSheets, "unmapped-sheet-id", "Pipeline", ["crmCopiedConfChecked"], "unmapped-sheet-id"),
    /Sheets 503 transient failure/
  );
});

test("Batch 1 Fix 1.8 & 1.10: computeExpectedDaysToPay_ & RELATIONAL_TRIAGE_TEXT_ONLY_COLS coercion", () => {
  assert.equal(computeExpectedDaysToPay_("2026-01-01", "2026-01-31"), 30);
  assert.equal(computeExpectedDaysToPay_("01-Jan-26", "16-Jan-26"), 15);
  assert.equal(computeExpectedDaysToPay_(46023, 46033), 10);
  assert.equal(computeExpectedDaysToPay_("not-a-date", "2026-01-31"), null);
  assert.equal(computeExpectedDaysToPay_("2026-01-01", ""), null);

  assert.equal(RELATIONAL_TRIAGE_TEXT_ONLY_COLS.has("CF"), false);
  assert.equal(RELATIONAL_TRIAGE_TEXT_ONLY_COLS.has("C"), true);
  assert.equal(RELATIONAL_TRIAGE_TEXT_ONLY_COLS.has("CD"), true);
  assert.equal(RELATIONAL_TRIAGE_TEXT_ONLY_COLS.has("CJ"), true);
  assert.equal(RELATIONAL_TRIAGE_TEXT_ONLY_COLS.has("CK"), true);
  assert.equal(RELATIONAL_TRIAGE_TEXT_ONLY_COLS.has("CR"), true);

  assert.equal(forceTextForTriageCol_("CF", 30, "Confirmed"), "30");
  assert.equal(formatTriageCellValue_(30, "CF", "Confirmed"), "30");

  assert.equal(forceTextForTriageCol_("CJ", "00123", "Confirmed"), "'00123");
  assert.equal(formatTriageCellValue_("=CMD()", "CJ", "Confirmed"), "'=CMD()");

  assert.equal(forceTextForTriageCol_("A", "007", "Outgoings"), "'007");
  assert.equal(forceTextForTriageCol_("E", 250, "Outgoings"), "250");
});

test("Batch 1 Fix 1.9: extractDigestAlertSummary & classifyDigestAlertCategory handle proactive and discrepancy alerts cleanly", () => {
  assert.equal(classifyDigestAlertCategory({ alertType: "retainer_invoice" }), "proactive");
  assert.equal(classifyDigestAlertCategory({ alertType: "deleted_expense" }), "proactive");
  assert.equal(classifyDigestAlertCategory({ alertType: "contractorsDashboardDiscr" }), "expense");
  assert.equal(classifyDigestAlertCategory({ alertType: "passThroughDashboardDiscr" }), "expense");
  assert.equal(classifyDigestAlertCategory({ alertType: "invoiceDashboardDiscr" }), "invoice");
  assert.equal(classifyDigestAlertCategory({ alertType: "crmPipeDashDiscr" }), "crm");

  assert.equal(
    extractDigestAlertSummary({ summary: { summary: "Invoice INV-42 amount mismatch" } }),
    "Invoice INV-42 amount mismatch"
  );
  assert.equal(
    extractDigestAlertSummary({ alertType: "retainer_invoice", heading: "Retainer invoice overdue" }),
    "Retainer invoice overdue"
  );
  assert.equal(
    extractDigestAlertSummary({
      type: "crm",
      subType: "field_mismatch",
      data: { crmData: ["Client A", "Website"] },
    }),
    "CRM field mismatch: Client A — Website"
  );
});
