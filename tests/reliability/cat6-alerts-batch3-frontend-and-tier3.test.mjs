import { resetOfflineHarness, createMockReqRes } from "./helpers/offline-harness.mjs";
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

const triageApiHandler = (await import("../../pages/api/triage.js")).default;
const {
  PRECOMPUTED_KEY,
  PRECOMPUTED_VER_KEY,
  PMA_TRIAGE_REFRESH_STATUS_KEY,
  AUTOLOG_TYPE_PATTERNS,
  invalidatePrecomputedMemoryCache,
  handleGetPrecomputed,
  getTriageRefreshStatus,
} = await import("../../services/triageShared.js");
const {
  flushAllAlertMemoryCaches,
  compactAlertMemory,
  updateAlertMemoryRowsBatch,
} = await import("../../services/alertMemory.js");
const { handleGetAlerts } = await import("../../services/alertState.js");
const { handleAnalyzeNoActionFlag } = await import("../../services/triageNoActionService.js");
const { getSheetsClient } = await import("../../services/sheetsClient.js");
const {
  ADMIN_ONLY_FLAG_KEYS,
  isAssignedIdForClient,
  countAssignedActiveIds,
  computeClientVisibleAlertCount,
} = await import("../../utils/helpers.js");

const AC_SHEET_ID = "offline-ac-sheet";
const CLIENT_A = "Acme";
const CLIENT_A_SHEET_ID = "sb-client-acme";
const CLIENT_A_MASTER_ID = "sb-master-acme";
const CLIENT_B = "OtherCo";
const CLIENT_B_SHEET_ID = "sb-client-otherco";
const CLIENT_B_MASTER_ID = "sb-master-otherco";

const ADMIN_USER = {
  email: "admin@gothrive.uk",
  name: "Admin User",
  role: "Admin",
  isAdmin: true,
  isReadOnly: false,
  assignedClients: "*",
  _liveVerifiedAt: Date.now(),
};

const NON_ADMIN_USER = {
  email: "manager@gothrive.uk",
  name: "Client Manager",
  role: "ClientManager",
  isAdmin: false,
  isReadOnly: false,
  assignedClients: [CLIENT_A],
  _liveVerifiedAt: Date.now(),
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
          [CLIENT_A, CLIENT_A_MASTER_ID, CLIENT_A_SHEET_ID, "Live", ""],
          [CLIENT_B, CLIENT_B_MASTER_ID, CLIENT_B_SHEET_ID, "Live", ""],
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
        id: "client-uuid-acme",
        client_name: CLIENT_A,
        master_sheet_id: CLIENT_A_MASTER_ID,
        client_sheet_id: CLIENT_A_SHEET_ID,
        status: "Live",
        metadata: {},
      },
      {
        id: "client-uuid-otherco",
        client_name: CLIENT_B,
        master_sheet_id: CLIENT_B_MASTER_ID,
        client_sheet_id: CLIENT_B_SHEET_ID,
        status: "Live",
        metadata: {},
      },
    ],
    tenant_key_info: [
      { client_id: "client-uuid-acme", client_name: CLIENT_A, fy_start_date: "2026-04-01" },
      { client_id: "client-uuid-otherco", client_name: CLIENT_B, fy_start_date: "2026-04-01" },
    ],
    pma_users: [
      {
        email: ADMIN_USER.email,
        name: ADMIN_USER.name,
        role: "Admin",
        status: "Active",
        assigned_clients: "*",
      },
      {
        email: NON_ADMIN_USER.email,
        name: NON_ADMIN_USER.name,
        role: "ClientManager",
        status: "Active",
        assigned_clients: [CLIENT_A],
      },
    ],
    ...extra,
  };
}

test("Batch 3 Fix 3.1: handleGetPrecomputed normalizes/dedupes #-prefixed IDs and canonical helpers prevent cross-category and cross-client bleed", async () => {
  const { redis } = resetOfflineHarness({
    supabaseSeed: makeBaseSupabaseSeed(),
    sheetsBooks: makeEmptyAcBook(),
  });
  invalidatePrecomputedMemoryCache();

  await redis.set(
    PRECOMPUTED_KEY,
    JSON.stringify({
      computedAt: Date.now(),
      clientsWithFlags: [
        {
          clientName: CLIENT_A,
          masterSheetId: CLIENT_A_MASTER_ID,
          clientSheetId: CLIENT_A_SHEET_ID,
          flags: {
            invoiceDashboardDiscr: true,
            contractorsDashboardDiscr: true,
            passThroughDashboardDiscr: true,
          },
        },
      ],
      alerts: [
        {
          id: "inv-1",
          clientName: CLIENT_A,
          type: "invoice",
          flagType: "invoiceDashboardDiscr",
          alertType: "invoiceDashboardDiscr",
          sheetName: "InvComp",
          rowNumber: 10,
          fingerprintHash: "fp_inv_1",
          data: { accounting: ["Acme", "Job 1", "500", "500", "0", "#1042", "01-Jan-26"], confirmed: [], flags: ["1"] },
          summary: { invoiceNo: "#1042" },
          amount: "500.00",
        },
        {
          id: "inv-2",
          clientName: CLIENT_A,
          type: "invoice",
          flagType: "invoiceDashboardDiscr",
          alertType: "invoiceDashboardDiscr",
          sheetName: "InvComp",
          rowNumber: 11,
          fingerprintHash: "fp_inv_2",
          data: { accounting: ["Acme", "Job 2", "500", "500", "0", "1042", "01-Jan-26"], confirmed: [], flags: ["1"] },
          summary: { invoiceNo: "1042" },
          amount: "500.00",
        },
        {
          id: "exp-contr-1",
          clientName: CLIENT_A,
          type: "expense",
          flagType: "contractorsDashboardDiscr",
          alertType: "contractorsDashboardDiscr",
          expenseCategoryType: "contractor",
          sheetName: "DirComp",
          rowNumber: 20,
          fingerprintHash: "fp_exp_c1",
          data: { accounting: ["#EX-99", "Vendor C", "01-Jan-26", "250"], confirmed: [], flags: ["1"] },
          summary: { appId: "#EX-99", transactionId: "#EX-99" },
          amount: "250.00",
        },
        {
          id: "exp-pt-1",
          clientName: CLIENT_A,
          type: "expense",
          flagType: "passThroughDashboardDiscr",
          alertType: "passThroughDashboardDiscr",
          expenseCategoryType: "passthrough",
          sheetName: "DirComp",
          rowNumber: 21,
          fingerprintHash: "fp_exp_p1",
          data: { accounting: ["PT-77", "Vendor PT", "01-Jan-26", "150"], confirmed: [], flags: ["1"] },
          summary: { appId: "PT-77", transactionId: "PT-77" },
          amount: "150.00",
        },
      ],
      proactiveAlerts: [],
      noActionAlerts: [],
      noActionAnalysisResults: {},
    })
  );

  const sheets = await getSheetsClient();
  const { req, res } = createMockReqRes({
    method: "POST",
    sessionUser: ADMIN_USER,
    body: { automationCommanderSheetId: AC_SHEET_ID },
  });
  await handleGetPrecomputed(req, res, sheets);

  assert.equal(res.statusCode, 200);
  const acmeEntry = res.body.clientsWithFlags.find((c) => c.clientName === CLIENT_A);
  assert.ok(acmeEntry);
  assert.deepEqual(acmeEntry.activeInvoiceIds, ["1042"], "#1042 and 1042 deduplicate to single normalized ID");
  assert.deepEqual(acmeEntry.activeContractorExpenseIds, ["EX-99"]);
  assert.deepEqual(acmeEntry.activePassThroughExpenseIds, ["PT-77"]);
  assert.deepEqual(acmeEntry.activeExpenseIds, ["EX-99", "PT-77"]);

  // Canonical client count helper assertions
  const assignedByClient = {
    [CLIENT_A]: new Set(["1042", "EX-99"]),
    [CLIENT_B]: new Set(["PT-77"]),
  };
  const assignedAppIds = new Set([`${CLIENT_A.toLowerCase()}::1042`, `${CLIENT_A.toLowerCase()}::EX-99`]);

  assert.equal(isAssignedIdForClient("#1042", CLIENT_A, assignedByClient, assignedAppIds), true);
  assert.equal(isAssignedIdForClient("#1042", CLIENT_B, assignedByClient, assignedAppIds), false, "no cross-client bleed");
  assert.equal(countAssignedActiveIds(["#1042", "1042"], CLIENT_A, assignedByClient, assignedAppIds), 1, "no #-prefix double-count");

  const visibleCountNonAdmin = computeClientVisibleAlertCount(
    {
      clientName: CLIENT_A,
      flags: {
        invoiceDashboardDiscr: true,
        contractorsDashboardDiscr: true,
        passThroughDashboardDiscr: true,
        crmCopiedConfChecked: true,
      },
      alertCounts: {
        invoiceDashboardDiscr: 2,
        contractorsDashboardDiscr: 1,
        passThroughDashboardDiscr: 1,
        crmCopiedConfChecked: 3,
      },
      activeInvoiceIds: ["1042"],
      activeContractorExpenseIds: ["EX-99"],
      activePassThroughExpenseIds: ["PT-77"],
      activeExpenseIds: ["EX-99", "PT-77"],
    },
    { assignedByClient, assignedAppIds, isAdmin: false, adminOnlyFlagKeys: ADMIN_ONLY_FLAG_KEYS }
  );
  // 2 invoices - 1 assigned ("1042") = 1; 1 contractor - 1 assigned ("EX-99") = 0; 1 pass-through - 0 = 1; admin-only crmCopiedConfChecked excluded => total 2
  assert.equal(visibleCountNonAdmin, 2);

  const visibleCountAdmin = computeClientVisibleAlertCount(
    {
      clientName: CLIENT_A,
      flags: {
        invoiceDashboardDiscr: true,
        contractorsDashboardDiscr: true,
        passThroughDashboardDiscr: true,
        crmCopiedConfChecked: true,
      },
      alertCounts: {
        invoiceDashboardDiscr: 2,
        contractorsDashboardDiscr: 1,
        passThroughDashboardDiscr: 1,
        crmCopiedConfChecked: 3,
      },
      activeInvoiceIds: ["1042"],
      activeContractorExpenseIds: ["EX-99"],
      activePassThroughExpenseIds: ["PT-77"],
      activeExpenseIds: ["EX-99", "PT-77"],
    },
    { assignedByClient, assignedAppIds, isAdmin: true, adminOnlyFlagKeys: ADMIN_ONLY_FLAG_KEYS }
  );
  assert.equal(visibleCountAdmin, 5);
});

test("Batch 3 Fix 3.3: handleGetAlerts preserves plain string resolvedNoActionFlags while scoping client-prefixed and object entries for non-admins", async () => {
  const { redis } = resetOfflineHarness({
    supabaseSeed: makeBaseSupabaseSeed(),
    sheetsBooks: makeEmptyAcBook(),
  });
  invalidatePrecomputedMemoryCache();

  await redis.set(
    "triage_alerts:sess_3_3",
    JSON.stringify({
      alerts: [],
      noActionAlerts: [],
      proactiveAlerts: [],
      clientsWithFlags: [{ clientName: CLIENT_A }, { clientName: CLIENT_B }],
      resolvedNoActionFlags: [
        "crmCopiedConfChecked",
        `${CLIENT_A}___retainerInvoicesCreated`,
        `${CLIENT_B}___retainerInvoicesDeleted`,
        { clientName: CLIENT_A, flagType: "expenseAdded" },
        { clientName: CLIENT_B, flagType: "expenseAdded" },
      ],
    })
  );

  const { req, res } = createMockReqRes({
    method: "GET",
    sessionUser: NON_ADMIN_USER,
    query: { action: "get_alerts", sessionId: "sess_3_3" },
  });
  await handleGetAlerts(req, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.deepEqual(res.body.clientsWithFlags.map((c) => c.clientName), [CLIENT_A]);
  assert.deepEqual(res.body.resolvedNoActionFlags, [
    "crmCopiedConfChecked",
    `${CLIENT_A}___retainerInvoicesCreated`,
    { clientName: CLIENT_A, flagType: "expenseAdded" },
  ]);
});

test("Batch 3 Fix 3.8: /api/triage rejects non-admin get_ignored_alerts & unignore_alert (403) and sanitizes non-admin analysis payloads without mutating cache", async () => {
  const { redis } = resetOfflineHarness({
    supabaseSeed: makeBaseSupabaseSeed({
      pulse_automation_logs: [
        {
          id: "log-b3-1",
          client_id: "client-uuid-acme",
          client_name: CLIENT_A,
          sort_seq: 2,
          timestamp_display: new Date().toISOString(),
          raw_timestamp_cell: new Date().toISOString(),
          category: "Retainers",
          summary: "Retainer invoices created",
          details: `[Retainers - Pipeline] Added 2 child row(s) (Parent Row: 3) for Client Alpha | Monthly Retainer`,
        },
        {
          id: "log-b3-2",
          client_id: "client-uuid-acme",
          client_name: CLIENT_A,
          sort_seq: 1,
          timestamp_display: new Date().toISOString(),
          raw_timestamp_cell: new Date().toISOString(),
          category: "Expenses",
          summary: "Updates",
          details: `[Outgoings] Stale Expense - Row 13, Client Vendor B: Updated stale Placeholder/Gap date (Rec: 05-Jan-26 -> 05-Feb-26, Pay: 28-Nov-26 -> 28-Dec-26)`,
        },
      ],
      pulse_jobs: [
        {
          id: "job-b3-conf-1",
          client_id: "client-uuid-acme",
          client_name: CLIENT_A,
          tab_type: "confirmed",
          sheet_row_num: 2,
          sheet_child_row_count: 0,
          customer_name: "Client Alpha",
          job_name: "Monthly Retainer",
          status: "Confirmed",
        },
      ],
      pulse_outgoing_items: [
        {
          id: "og-b3-13",
          client_id: "client-uuid-acme",
          client_name: CLIENT_A,
          section: "contractor",
          sheet_row_num: 13,
          item_name: "Client Vendor B",
          monthly_amounts: { "6": 200 },
        },
      ],
    }),
    sheetsBooks: makeEmptyAcBook(),
  });
  invalidatePrecomputedMemoryCache();

  // 1. Non-admin HTTP 403 gate on get_ignored_alerts & unignore_alert
  for (const action of ["get_ignored_alerts", "unignore_alert"]) {
    const { req, res } = createMockReqRes({
      method: "POST",
      sessionUser: NON_ADMIN_USER,
      body: { action, automationCommanderSheetId: AC_SHEET_ID, fingerprintHash: "fp_test" },
    });
    await triageApiHandler(req, res);
    assert.equal(res.statusCode, 403, `${action} must return 403 for non-admin`);
  }

  // 2. handleAnalyzeNoActionFlag sanitizes response for non-admin without mutating Redis precomputed cache
  const targetDetail = "[Retainers - Pipeline] Added 2 child row(s) (Parent Row: 3) for Client Alpha | Monthly Retainer";
  const ogTargetDetail = "[Outgoings] Stale Expense - Row 13, Client Vendor B: Updated stale Placeholder/Gap date (Rec: 05-Jan-26 -> 05-Feb-26, Pay: 28-Nov-26 -> 28-Dec-26)";
  await redis.set(
    PRECOMPUTED_KEY,
    JSON.stringify({
      computedAt: Date.now(),
      alerts: [],
      proactiveAlerts: [],
      noActionAlerts: [
        {
          clientName: CLIENT_A,
          flagType: "retainerInvoicesCreated",
          flagDetail: targetDetail,
          fingerprintHash: "fp_na_1",
        },
        {
          clientName: CLIENT_A,
          flagType: "expenseUnreconGaps",
          flagDetail: ogTargetDetail,
          fingerprintHash: "fp_na_2",
        },
      ],
      noActionAnalysisResults: {},
    })
  );

  const sheets = await getSheetsClient();
  const { req: naReq, res: naRes } = createMockReqRes({
    method: "POST",
    sessionUser: NON_ADMIN_USER,
    body: {
      clientName: CLIENT_A,
      clientSheetId: CLIENT_A_SHEET_ID,
      masterSheetId: CLIENT_A_MASTER_ID,
      flagType: "retainerInvoicesCreated",
      targetLine: targetDetail,
    },
  });
  await handleAnalyzeNoActionFlag(naReq, naRes, sheets);

  assert.equal(naRes.statusCode, 200);
  assert.equal(naRes.body.success, true);
  assert.ok(Array.isArray(naRes.body.results) && naRes.body.results.length > 0);
  const serializedNonAdmin = JSON.stringify(naRes.body.results);
  assert.equal(/\bConfirmed tab\b|\brow\s+\d+\b/i.test(serializedNonAdmin), false, "non-admin response must not leak Confirmed tab or row coordinates");

  // Wait briefly for scheduled background cache write (25ms timer in handleAnalyzeNoActionFlag)
  await new Promise((r) => setTimeout(r, 60));
  const cachedAfter = JSON.parse(await redis.get(PRECOMPUTED_KEY));
  const cachedResult = cachedAfter.noActionAlerts[0]?.analysisResult?.results?.[0];
  assert.ok(cachedResult, "cached analysisResult should be saved");
  assert.match(JSON.stringify(cachedResult), /moved to confirmed jobs - originally created in pipeline/, "cached retainer result should use relational job copy without tab/row wording");
  assert.equal(/\bConfirmed tab\b|\brow\s+\d+\b/i.test(JSON.stringify(cachedResult)), false, "cached retainer result should also omit Confirmed tab and row coordinates for admins");

  const { req: ogReq, res: ogRes } = createMockReqRes({
    method: "POST",
    sessionUser: NON_ADMIN_USER,
    body: {
      clientName: CLIENT_A,
      clientSheetId: CLIENT_A_SHEET_ID,
      masterSheetId: CLIENT_A_MASTER_ID,
      flagType: "expenseUnreconGaps",
      targetLine: ogTargetDetail,
    },
  });
  await handleAnalyzeNoActionFlag(ogReq, ogRes, sheets);
  assert.equal(ogRes.statusCode, 200);
  assert.equal(ogRes.body.success, true);
  assert.equal(ogRes.body.results[0].tab, "Expenses", "non-admin response must sanitize Outgoings tab to Expenses");

  await new Promise((r) => setTimeout(r, 60));
  const cachedOgAfter = JSON.parse(await redis.get(PRECOMPUTED_KEY));
  const cachedOgResult = cachedOgAfter.noActionAlerts[1]?.analysisResult?.results?.[0];
  assert.ok(cachedOgResult, "cached Outgoings analysisResult should be saved");
  assert.equal(cachedOgResult.tab, "Outgoings", "cached payload must remain un-mutated for admins");
});

test("Batch 3 Fix 3.9: Tier 3 hygiene (variable retainer AutoLog pattern, full cache flush, compaction version bump, transient Redis status, and batch supersede)", async () => {
  const prevMirror = process.env.PULSE_SYNC_NORMALIZED_MIRROR_TABLES;
  process.env.PULSE_SYNC_NORMALIZED_MIRROR_TABLES = "true";
  try {
  const { redis, supabase } = resetOfflineHarness({
    supabaseSeed: makeBaseSupabaseSeed({
      alert_memory: [
        {
          fingerprint_hash: "fp_old_task",
          alert_type: "invoiceDashboardDiscr",
          client_name: CLIENT_A,
          alert_summary: "Old summary",
          cached_options_json: "",
          status: "task",
          ignore_reason: "",
          first_seen: new Date().toISOString(),
          last_seen: new Date().toISOString(),
          last_rechecked: new Date().toISOString(),
          data_snapshot: "",
          category: "triage",
        },
        {
          fingerprint_hash: "fp_kept_compact",
          alert_type: "invoiceDashboardDiscr",
          client_name: CLIENT_A,
          alert_summary: "Kept",
          cached_options_json: "{\"options\":[1]}",
          status: "ignored",
          ignore_reason: "Ignore permanently",
          first_seen: new Date().toISOString(),
          last_seen: new Date().toISOString(),
          last_rechecked: new Date().toISOString(),
          data_snapshot: "",
          category: "triage",
        },
      ],
      pma_tasks: [
        {
          id: "task-uuid-1",
          fingerprint_hash: "fp_old_task",
          client_name: CLIENT_A,
          alert_type: "invoiceDashboardDiscr",
          status: "open",
        },
      ],
    }),
    sheetsBooks: makeEmptyAcBook(),
  });
  invalidatePrecomputedMemoryCache();

  // 1. AUTOLOG_TYPE_PATTERNS covers variable retainer conversions
  const hasVarRetainerPattern = AUTOLOG_TYPE_PATTERNS.crmCopiedConfChecked.some((pat) =>
    "Converted Pipeline Variable Retainer to Confirmed: Acme | Retainer".includes(pat)
  );
  assert.equal(hasVarRetainerPattern, true);

  // 2. flushAllAlertMemoryCaches removes triage_precomputed & triage_precomputed_ver
  await redis.set(PRECOMPUTED_KEY, "{}");
  await redis.set(PRECOMPUTED_VER_KEY, "5");
  await flushAllAlertMemoryCaches(AC_SHEET_ID);
  assert.equal(await redis.get(PRECOMPUTED_KEY), null);
  assert.equal(await redis.get(PRECOMPUTED_VER_KEY), null);

  // 3. compactAlertMemory bumps handled_ver in Redis
  const sheets = await getSheetsClient();
  const verBefore = await redis.get(`pulse:alert_memory_handled_ver:${AC_SHEET_ID}`);
  await compactAlertMemory(sheets, AC_SHEET_ID);
  const verAfter = await redis.get(`pulse:alert_memory_handled_ver:${AC_SHEET_ID}`);
  assert.notEqual(verAfter, verBefore);
  assert.ok(Number(verAfter) >= 1);

  // 4. updateAlertMemoryRowsBatch marks migrated oldHash as "superseded" and removes oldHash from pma_tasks
  await updateAlertMemoryRowsBatch(sheets, AC_SHEET_ID, [
    {
      rowIndex: 2,
      updates: {
        _previousFingerprintHash: "fp_old_task",
        fingerprintHash: "fp_new_migrated",
        alertType: "invoiceDashboardDiscr",
        clientName: CLIENT_A,
        alertSummary: "New summary",
        cachedOptionsJSON: "",
        status: "task",
        ignoreReason: "",
      },
    },
  ]);

  const { data: memRows, error: memErr } = await supabase.from("alert_memory").select("*");
  assert.equal(memErr, null);
  const oldMemRow = (memRows || []).find((r) => r.fingerprint_hash === "fp_old_task");
  const newMemRow = (memRows || []).find((r) => r.fingerprint_hash === "fp_new_migrated");
  assert.equal(oldMemRow?.status, "superseded");
  assert.equal(newMemRow?.status, "task");

  const { data: taskRows, error: taskErr } = await supabase.from("pma_tasks").select("*");
  assert.equal(taskErr, null);
  assert.equal((taskRows || []).some((t) => t.fingerprint_hash === "fp_old_task"), false, "old migrated hash removed from pma_tasks");
  assert.equal((taskRows || []).some((t) => t.fingerprint_hash === "fp_new_migrated"), true, "new migrated hash synced to pma_tasks");

  // 5. getTriageRefreshStatus returns transient_error rather than idle when Redis read/parse fails
  await redis.set(PMA_TRIAGE_REFRESH_STATUS_KEY, "{not-valid-json");
  const statusRes = await getTriageRefreshStatus();
  assert.equal(statusRes.status, "transient_error");
  } finally {
    if (prevMirror === undefined) delete process.env.PULSE_SYNC_NORMALIZED_MIRROR_TABLES;
    else process.env.PULSE_SYNC_NORMALIZED_MIRROR_TABLES = prevMirror;
  }
});
