import { resetOfflineHarness, createMockReqRes } from "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";

const { reopenUnassignedAlertsInMemory, handleGetProactiveAlerts } = await import("../../services/alertState.js");
const { queryAlertMemoryTargeted, findPreviousIgnoreReason, readAlertMemory } = await import("../../services/alertMemory.js");
const { checkAllGASLocks } = await import("../../services/sharedHelpers.js");
const { readCRMCompAlerts, isExpensePlaceholderStillActive_, handleStorePrecomputed } = await import("../../services/triageSweepService.js");
const { isExpensePlaceholderActiveFromBundle, buildInvCompCandidatesAndActiveRefs_ } = await import("../../services/relationalProactiveService.js");
const { computeAndPersistNativeMasterComparisons } = await import("../../services/nativeMasterComparisonService.js");
const { formatCellForDisplay } = await import("../../services/utils/sheetValueUtils.js");
const { evaluateAutomationStatus_ } = await import("../../services/triageShared.js");
const { filterAlertMemoryRowsForDigestFallback } = await import("../../services/dailyAlertsNotifier.js");
const { checkRetainerInvoices_, checkDeletedInvoices_, checkDeletedExpenses_, checkPartPaidBalances_ } = await import("../../services/proactiveChecks.js");
const { handleAnalyzeAlert } = await import("../../services/triageAnalyzerService.js");
const { createTriageJobDirect } = await import("../../services/relationalTriageService.js");
const { invalidateSheetContextCache } = await import("../../services/masterEngineService.js");
const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");

const AC_SHEET_ID = "offline-ac-sheet";
const CLIENT_ID = "client-uuid-batch2";
const CLIENT_NAME = "Incredibble";
const CLIENT_SHEET_ID = "sb-client-batch2";
const MASTER_SHEET_ID = "sb-master-batch2";

const ADMIN_USER = {
  email: "admin@gothrive.uk",
  name: "Admin User",
  role: "Admin",
  isAdmin: true,
  isReadOnly: false,
  allowedClients: [],
};

function makeEmptyAcBook(extraBooks = {}) {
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
      TriageLog: {
        sheetId: 12,
        values: [["Timestamp", "Type", "Id", "Client", "User", "Payload", "Action", "Summary"]],
      },
    },
    ...extraBooks,
  };
}

function makeBaseSupabaseSeed(extra = {}, clientOverrides = {}) {
  return {
    clients: [
      {
        id: CLIENT_ID,
        client_name: CLIENT_NAME,
        master_sheet_id: MASTER_SHEET_ID,
        client_sheet_id: CLIENT_SHEET_ID,
        automation_commander_sheet_id: AC_SHEET_ID,
        status: "Live",
        setup_mode: false,
        client_mode: "supabase",
        master_mode: "supabase",
        comparison_exec_mode: "relational",
        metadata: {},
        ...clientOverrides,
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
    tenant_key_info: [{ client_id: CLIENT_ID, normalized_key: CLIENT_ID, client_name: CLIENT_NAME, fy_start_date: "2025-04-01" }],
    ...extra,
  };
}

test("Batch 2 Fix 2.1: reopenUnassignedAlertsInMemory paginates >1,000 pulse_jobs & pulse_job_invoices without silent truncation", async () => {
  const jobs = [];
  const invoices = [];
  for (let i = 0; i < 1050; i++) {
    const padded = String(i).padStart(4, "0");
    jobs.push({
      id: `job-${padded}`,
      client_id: CLIENT_ID,
      tab_type: "confirmed",
    });
    invoices.push({
      id: `inv-row-${padded}`,
      client_id: CLIENT_ID,
      job_id: `job-${padded}`,
      invoice_ref: `INV-${padded}`,
      status: "Sent",
    });
  }

  const nowIso = new Date().toISOString();
  const { rawSheets } = resetOfflineHarness({
    supabaseSeed: makeBaseSupabaseSeed({
      pulse_jobs: jobs,
      pulse_job_invoices: invoices,
      alert_memory: [
        {
          id: "am-1040",
          automation_commander_sheet_id: AC_SHEET_ID,
          fingerprint_hash: "fp-inv-1040",
          alert_type: "invoiceDashboardDiscr",
          client_name: CLIENT_NAME,
          alert_summary: "Invoice INV-1040",
          status: "accepted",
          ignore_reason: "",
          first_seen: nowIso,
          last_seen: nowIso,
          data_snapshot: JSON.stringify({
            type: "invoice",
            clientName: CLIENT_NAME,
            summary: { invoiceNo: "INV-1040" },
            data: { accounting: ["Client", "Job", "100", "100", "0", "INV-1040"] },
          }),
          category: "discrepancy",
        },
        {
          id: "am-unassigned",
          automation_commander_sheet_id: AC_SHEET_ID,
          fingerprint_hash: "fp-inv-unassigned",
          alert_type: "invoiceDashboardDiscr",
          client_name: CLIENT_NAME,
          alert_summary: "Invoice INV-UNASSIGNED",
          status: "accepted",
          ignore_reason: "",
          first_seen: nowIso,
          last_seen: nowIso,
          data_snapshot: JSON.stringify({
            type: "invoice",
            clientName: CLIENT_NAME,
            summary: { invoiceNo: "INV-UNASSIGNED" },
            data: { accounting: ["Client", "Job", "200", "200", "0", "INV-UNASSIGNED"] },
          }),
          category: "discrepancy",
        },
      ],
    }),
    sheetsBooks: makeEmptyAcBook(),
    redisOpen: true,
    controlPlaneSource: "supabase",
  });

  await reopenUnassignedAlertsInMemory(rawSheets, {
    acSheetId: AC_SHEET_ID,
    clientName: CLIENT_NAME,
    clientSheetId: CLIENT_SHEET_ID,
    invoiceNos: ["INV-1040", "INV-UNASSIGNED"],
  });

  const rows = await readAlertMemory(rawSheets, AC_SHEET_ID, { bypassCache: true });
  const row1040 = rows.find((r) => r.fingerprintHash === "fp-inv-1040");
  const rowUnassigned = rows.find((r) => r.fingerprintHash === "fp-inv-unassigned");
  assert.equal(row1040?.status, "accepted", "assigned invoice past row 1,000 must remain accepted");
  assert.equal(rowUnassigned?.status, "auto_resolved", "unassigned invoice must reopen cleanly");
});

test("Batch 2 Fix 2.2: queryAlertMemoryTargeted unions hash + secondary filters so findPreviousIgnoreReason works in Supabase", async () => {
  const nowIso = new Date().toISOString();
  const fpCurrent = "fp-current-inv77";
  const fpOld = "fp-old-inv77";

  const { rawSheets } = resetOfflineHarness({
    supabaseSeed: makeBaseSupabaseSeed({
      alert_memory: [
        {
          id: "am-cur",
          automation_commander_sheet_id: AC_SHEET_ID,
          fingerprint_hash: fpCurrent,
          alert_type: "invoiceDashboardDiscr",
          client_name: CLIENT_NAME,
          alert_summary: "Invoice INV-77 current",
          status: "cached",
          ignore_reason: "",
          first_seen: nowIso,
          last_seen: nowIso,
          data_snapshot: JSON.stringify({ summary: { invoiceNo: "INV-77" } }),
          category: "discrepancy",
        },
        {
          id: "am-old",
          automation_commander_sheet_id: AC_SHEET_ID,
          fingerprint_hash: fpOld,
          alert_type: "invoiceDashboardDiscr",
          client_name: CLIENT_NAME,
          alert_summary: "Invoice INV-77 old",
          status: "ignored",
          ignore_reason: "Intentional write-off",
          first_seen: "2026-01-01T00:00:00Z",
          last_seen: "2026-01-10T00:00:00Z",
          data_snapshot: JSON.stringify({ summary: { invoiceNo: "INV-77" } }),
          category: "discrepancy",
        },
      ],
    }),
    sheetsBooks: makeEmptyAcBook(),
    redisOpen: true,
    controlPlaneSource: "supabase",
  });

  const rows = await queryAlertMemoryTargeted(rawSheets, AC_SHEET_ID, {
    hashes: [fpCurrent],
    clientName: CLIENT_NAME,
    statuses: ["ignored", "superseded"],
  });

  const hashes = rows.map((r) => r.fingerprintHash);
  assert.ok(hashes.includes(fpCurrent), "must return current hash row regardless of status");
  assert.ok(hashes.includes(fpOld), "must return ignored sibling row from secondary filters");

  const prevIgnore = await findPreviousIgnoreReason(rows, {
    clientName: CLIENT_NAME,
    type: "invoice",
    flagType: "invoiceDashboardDiscr",
    fingerprintHash: fpCurrent,
    summary: { invoiceNo: "INV-77" },
  });
  assert.ok(prevIgnore, "expected previous ignore reason match");
  assert.equal(prevIgnore.ignoreReason, "Intentional write-off");
});

test("Batch 2 Fix 2.3: checkAllGASLocks accepts 1D/2D and readCRMCompAlerts Phase 7A returns null when CRM lock active", async () => {
  const freshTs = new Date().toISOString();

  const { rawSheets } = resetOfflineHarness({
    supabaseSeed: makeBaseSupabaseSeed({
      pulse_master_sync_configs: [
        {
          client_id: CLIENT_ID,
          client_name: CLIENT_NAME,
        },
      ],
      sync_schedules: [
        {
          client_id: CLIENT_ID,
          client_name: CLIENT_NAME,
          flags: {
            sequence_locks: {
              crm: { locked: true, locked_at: freshTs },
            },
          },
        },
      ],
      tenant_key_info: [
        {
          client_id: CLIENT_ID,
          normalized_key: CLIENT_ID,
          client_name: CLIENT_NAME,
          fy_start_date: "2025-04-01",
          crm_tool: "HubSpot",
          crm_drives: "PipeAndConf",
        },
      ],
    }),
    supabaseBooks: undefined,
    sheetsBooks: makeEmptyAcBook({
      [MASTER_SHEET_ID]: {},
    }),
    redisOpen: true,
    controlPlaneSource: "supabase",
  });
  invalidateSheetContextCache();
  invalidateTenantKeyInfoCache();

  const lockSlice = ["", "", "", "", "", "", "YES", freshTs];
  const lock1D = await checkAllGASLocks(rawSheets, MASTER_SHEET_ID, lockSlice);
  const lock2D = await checkAllGASLocks(rawSheets, MASTER_SHEET_ID, [lockSlice]);
  assert.equal(lock1D.crm.locked, true);
  assert.equal(lock2D.crm.locked, true);

  const res = await readCRMCompAlerts(
    rawSheets,
    MASTER_SHEET_ID,
    "Pipeline",
    ["crmCopiedConfChecked"],
    MASTER_SHEET_ID
  );
  assert.equal(res, null, "active CRM lock in Phase 7A must return null rather than []");
});

test("Batch 2 Fix 2.4: computeAndPersistNativeMasterComparisons Phase 7A early return updates crm_comp_controls and preserves untouched domain counts", async () => {
  const { supabase } = resetOfflineHarness({
    supabaseSeed: makeBaseSupabaseSeed(
      {
        pulse_master_sync_configs: [
          {
            client_id: CLIENT_ID,
            master_key_info_grid: [],
            crm_comp_controls: { headerRows: [[], ["", "Pipeline"]] },
          },
        ],
        pulse_master_comparisons: [],
        pulse_discrepancies: [],
        pulse_client_tabs: [],
        pulse_jobs: [],
        pulse_job_invoices: [],
        pulse_job_expenses: [],
        accounting_invoices: [],
        accounting_direct_costs: [],
        crm_deals: [],
      },
      {
        metadata: {
          native_master_comp_state: {
            invDiscrepancyCount: 4,
            dirDiscrepancyCount: 2,
          },
        },
      }
    ),
    sheetsBooks: makeEmptyAcBook(),
    redisOpen: true,
    controlPlaneSource: "supabase",
  });

  const res = await computeAndPersistNativeMasterComparisons(
    {
      clientId: CLIENT_ID,
      clientName: CLIENT_NAME,
      masterSheetId: MASTER_SHEET_ID,
      clientSheetId: CLIENT_SHEET_ID,
      masterMode: "supabase",
      comparisonExecMode: "relational",
    },
    {
      domains: ["crm"],
      requestedCrmMode: "Confirmed",
      source: "db",
    }
  );

  assert.equal(res.source, "relational_discrepancies");
  assert.ok("crmDashDiscrepancyCount" in res.summary);
  assert.ok("crmAppDiscrepancyCount" in res.summary);

  const { data: tkiRow } = await supabase
    .from("tenant_key_info")
    .select("connector_state")
    .eq("client_id", CLIENT_ID)
    .maybeSingle();
  assert.equal(tkiRow?.connector_state?.crm_comp_controls?.headerRows?.[1]?.[1], "Confirmed");

  const { data: cl } = await supabase
    .from("clients")
    .select("metadata")
    .eq("id", CLIENT_ID)
    .maybeSingle();
  const state = cl?.metadata?.native_master_comp_state;
  assert.equal(state?.invDiscrepancyCount, 4, "untouched inv count must be preserved");
  assert.equal(state?.dirDiscrepancyCount, 2, "untouched dir count must be preserved");
  assert.equal(typeof state?.crmDiscrepancyCount, "number");
  assert.ok(state?.lastComputedAt);
});

test("Batch 2 Fix 2.5: formatCellForDisplay formats CRMComp Row 6 (row0=5) % Likelihood as percentage", () => {
  assert.equal(formatCellForDisplay("master", "CRMComp", 5, 7, 0.5), "50.00%");
  assert.equal(formatCellForDisplay("master", "CRMComp", 6, 7, 0.75), "75.00%");
  assert.equal(formatCellForDisplay("master", "CRMComp", 4, 7, 0.5), "0.5", "header rows stay unformatted");
});

test("Batch 2 Fix 2.7: crm_sync_blocked wakeup, placeholder matchers, retainer cadence, nullable fields & pending_automation", async () => {
  const nowMs = Date.now();
  const meta = {
    invAutoLastRunMs: nowMs - 120000,
    expAutoLastRunMs: nowMs - 120000,
    crmAutoLastRunMs: nowMs - 120000,
  };
  assert.equal(
    evaluateAutomationStatus_("crm_sync_blocked", "proactive", meta, nowMs, nowMs),
    "cached",
    "crm_sync_blocked must NOT be delayed into pending_automation"
  );
  assert.equal(
    evaluateAutomationStatus_("crmPipeDashDiscr", "discrepancy", meta, nowMs, nowMs),
    "pending_automation"
  );

  // Confirmed Slot 4 wrapped onto child row with blank headers + (Project) suffix
  const emptyHeaders = Array(96).fill("");
  const parentRow = Array(96).fill("");
  parentRow[0] = CLIENT_NAME;
  parentRow[1] = "Build Site";
  const childRow = Array(96).fill("");
  childRow[76] = "400"; // Slot 1 (wrapped from Slot 4) amt col 76
  childRow[81] = "PLACE-EXP-4"; // Slot 1 (wrapped from Slot 4) ref col 81

  const outgoingsHeader = [
    { formattedValue: "Contractor" },
    { formattedValue: "VAT" },
    { formattedValue: "Jan 26" },
  ];
  const outgoingsWrongRow = [
    { formattedValue: "Other Contractor" },
    { formattedValue: "No" },
    { formattedValue: "100", note: "" },
  ];
  const outgoingsTargetRow = [
    { formattedValue: "Alice Dev" },
    { formattedValue: "No" },
    { formattedValue: "500", note: "{App ID: PLACE-EXP-99}{Status: Unpaid}" },
  ];

  // Minimal sheets mock for Outgoings shifted-row test
  const mockOutgoingsSheets = {
    spreadsheets: {
      values: {
        get: async ({ range }) => {
          if (String(range).startsWith("Confirmed!")) {
            return { data: { values: [emptyHeaders, parentRow, childRow] } };
          }
          if (range === "Outgoings!A1:A300") {
            return { data: { values: [["Contractor"], ["Other Contractor"], ["Alice Dev"]] } };
          }
          return { data: { values: [] } };
        },
      },
      get: async ({ ranges }) => {
        const target = ranges[1] || "";
        const rowNum = parseInt(String(target).match(/(\d+)/)?.[1] || "0", 10);
        const picked = rowNum === 3 ? outgoingsTargetRow : outgoingsWrongRow;
        return {
          data: {
            sheets: [
              {
                data: [
                  { rowData: [{ values: outgoingsHeader }] },
                  { rowData: [{ values: picked }] },
                ],
              },
            ],
          },
        };
      },
    },
  };

  const slot4Line = "[Confirmed] Stale Expense - Row 2, Incredibble | Build Site (Project), Slot 4: placeholder";
  assert.equal(
    await isExpensePlaceholderStillActive_(slot4Line, CLIENT_SHEET_ID, null, mockOutgoingsSheets),
    true
  );
  const relBundle = {
    clientSheetId: CLIENT_SHEET_ID,
    confirmedData: [emptyHeaders, parentRow, childRow],
    outgoingsData: [
      { values: outgoingsHeader },
      { values: outgoingsWrongRow },
      { values: outgoingsTargetRow },
    ],
  };
  assert.equal(isExpensePlaceholderActiveFromBundle(slot4Line, relBundle), true);

  // Shifted Outgoings row: line says (Row 2) which now belongs to "Other Contractor", while Alice Dev shifted to Row 3
  const shiftedOutLine = "[Outgoings] Jan 26 - Alice Dev (Row 2): £500 - Updated stale placeholder date (Rec: 01-Jan-26->15-Jan-26)";
  assert.equal(
    await isExpensePlaceholderStillActive_(shiftedOutLine, CLIENT_SHEET_ID, null, mockOutgoingsSheets),
    true
  );
  assert.equal(isExpensePlaceholderActiveFromBundle(shiftedOutLine, relBundle), true);

  // Mark Paid -> flips to false
  outgoingsTargetRow[2].note = "{App ID: EXP-REAL-1}{Status: Paid}";
  assert.equal(isExpensePlaceholderActiveFromBundle(shiftedOutLine, relBundle), false);

  // Nullable sheet_row_num / slot_index safety
  const nullRowJobMap = new Map();
  const invMap = new Map([
    ["job-null", [{ id: "inv-1", row_offset: 0, slot_index: null, invoice_ref: "INV-N", amount: 100, send_date: "01-Jan-20" }]],
  ]);
  const delInvAlerts = await checkDeletedInvoices_(
    CLIENT_NAME,
    CLIENT_SHEET_ID,
    MASTER_SHEET_ID,
    {
      confirmedData: [emptyHeaders],
      confirmedJobsByRow: nullRowJobMap,
      invoicesByJobId: invMap,
      invAppRows: [],
    },
    null
  );
  assert.ok(Array.isArray(delInvAlerts));

  const delExpAlerts = await checkDeletedExpenses_(
    CLIENT_NAME,
    CLIENT_SHEET_ID,
    MASTER_SHEET_ID,
    {
      confirmedData: [emptyHeaders],
      confirmedJobsByRow: new Map([[undefined, { id: "job-null", sheet_row_num: null }]]),
      expensesByJobId: new Map([["job-null", [{ external_app_id: "EXP-1", slot_index: null }]]]),
      dirCompCandidateRows: [],
    },
    null
  );
  assert.ok(Array.isArray(delExpAlerts));

  const partPaidAlerts = await checkPartPaidBalances_(
    CLIENT_NAME,
    CLIENT_SHEET_ID,
    MASTER_SHEET_ID,
    {
      confirmedData: [emptyHeaders],
      confirmedJobsByRow: new Map([[0, { id: "job-null", sheet_row_num: null }]]),
      invoicesByJobId: invMap,
      outgoingsData: [],
    },
    null
  );
  assert.ok(Array.isArray(partPaidAlerts));

  // checkRetainerInvoices_ quarterly cadence inference on child rows (sumInvSlotAmounts_ returns primitive number)
  const confRetHeader = Array(70).fill("");
  const today = new Date();
  const startD = new Date(today.getFullYear(), today.getMonth() - 5, 1);
  const q1Send = new Date(today.getFullYear(), today.getMonth() - 4, 15);
  const q2Send = new Date(today.getFullYear(), today.getMonth() - 1, 15);
  const endD = new Date(today.getFullYear(), today.getMonth() + 6, 28);
  const fmtIso = (d) => d.toISOString().slice(0, 10);

  const retParent = Array(70).fill("");
  retParent[0] = CLIENT_NAME;
  retParent[1] = "Quarterly Support";
  retParent[32] = 1000; // monthly revenue £1k -> quarterly £3k
  retParent[35] = "Retainer";
  retParent[37] = fmtIso(startD);
  retParent[38] = fmtIso(endD);

  const retChild1 = Array(70).fill("");
  retChild1[0] = CLIENT_NAME;
  retChild1[1] = "Quarterly Support";
  retChild1[41] = 3000;
  retChild1[42] = "INV-Q1";
  retChild1[43] = fmtIso(q1Send);
  retChild1[45] = "Paid";

  const retChild2 = Array(70).fill("");
  retChild2[0] = CLIENT_NAME;
  retChild2[1] = "Quarterly Support";
  retChild2[41] = 3000;
  retChild2[42] = "INV-Q2";
  retChild2[43] = fmtIso(q2Send);
  retChild2[45] = "Sent";

  const retAlerts = await checkRetainerInvoices_(
    CLIENT_NAME,
    CLIENT_SHEET_ID,
    MASTER_SHEET_ID,
    { confirmedData: [confRetHeader, retParent, retChild1, retChild2], invAppRows: [] },
    null
  );
  assert.equal(retAlerts.length, 0, "quarterly retainer covered for current period must not raise false monthly alert");

  // handleGetProactiveAlerts suppresses pending_automation rows while returning cached rows
  const nowIso = new Date().toISOString();
  const { rawSheets: proSheets } = resetOfflineHarness({
    supabaseSeed: makeBaseSupabaseSeed({
      alert_memory: [
        {
          id: "am-pa-1",
          automation_commander_sheet_id: AC_SHEET_ID,
          fingerprint_hash: "fp-pro-pending-1",
          alert_type: "retainer_invoice",
          client_name: CLIENT_NAME,
          alert_summary: "Pending proactive",
          status: "pending_automation",
          first_seen: nowIso,
          last_seen: nowIso,
          data_snapshot: JSON.stringify({
            clientName: CLIENT_NAME,
            alertType: "retainer_invoice",
            jobName: "Pending Retainer",
          }),
          category: "proactive",
        },
        {
          id: "am-pa-2",
          automation_commander_sheet_id: AC_SHEET_ID,
          fingerprint_hash: "fp-pro-cached-1",
          alert_type: "retainer_invoice",
          client_name: CLIENT_NAME,
          alert_summary: "Cached proactive",
          status: "cached",
          first_seen: nowIso,
          last_seen: nowIso,
          data_snapshot: JSON.stringify({
            clientName: CLIENT_NAME,
            alertType: "retainer_invoice",
            jobName: "Cached Retainer",
          }),
          category: "proactive",
        },
      ],
    }),
    sheetsBooks: makeEmptyAcBook(),
    redisOpen: true,
    controlPlaneSource: "supabase",
  });

  const { req, res } = createMockReqRes({
    method: "POST",
    sessionUser: ADMIN_USER,
    body: { automationCommanderSheetId: AC_SHEET_ID, clientName: CLIENT_NAME },
  });
  await handleGetProactiveAlerts(req, res, proSheets);
  assert.equal(res.statusCode, 200);
  const proAlerts = res.body?.alerts || res.body?.proactiveAlerts || [];
  assert.equal(proAlerts.length, 1);
  assert.equal(proAlerts[0].fingerprintHash, "fp-pro-cached-1");
});

test("Batch 2 Fix 2.8: non-VAT Outgoings emits info review option (never dead existing_job), and CRM create_new passes directCosts + likelihood", async () => {
  const { rawSheets } = resetOfflineHarness({
    supabaseSeed: makeBaseSupabaseSeed({
      alert_memory: [],
    }),
    sheetsBooks: makeEmptyAcBook({
      [CLIENT_SHEET_ID]: {
        Outgoings: {
          sheetId: 30,
          values: [
            ["Contractor", "VAT", "Jan 26"],
            ...Array(11).fill([]),
            ["Alice Dev", "No", "250"],
          ],
        },
      },
      [MASTER_SHEET_ID]: {
        KeyInfo: {
          sheetId: 31,
          values: [
            ...Array(8).fill([]),
            [...Array(16).fill(""), "Pipeline"],
          ],
        },
      },
    }),
    redisOpen: true,
    controlPlaneSource: "supabase",
  });

  // 1) Non-VAT Outgoings discrepancy -> matchType: "info" + actionButtonText: "Mark as reviewed"
  {
    const { req, res } = createMockReqRes({
      method: "POST",
      sessionUser: ADMIN_USER,
      body: {
        automationCommanderSheetId: AC_SHEET_ID,
        alert: {
          clientName: CLIENT_NAME,
          clientId: CLIENT_SHEET_ID,
          type: "expense",
          flagType: "contractorsDashboardDiscr",
          rowNumber: 12,
          data: {
            accounting: ["01-Jan-26", "Consulting fee", "300", "0", "0", "Paid", "tx-99", "15-Jan-26", "0", "Xero"],
            confirmed: ["tx-99", CLIENT_NAME, "Consulting", "Alice Dev", "250", "0", "No", "01-Jan-26", "15-Jan-26", "Paid", "OG-Jan 26"],
            flags: ["", "", "", "1", "", "", "", ""],
          },
        },
      },
    });
    await handleAnalyzeAlert(req, res, rawSheets);
    assert.equal(res.statusCode, 200);
    const opt1 = res.body?.options?.[0];
    assert.ok(opt1);
    assert.equal(opt1.matchType, "info", "non-VAT Outgoings option must not emit dead existing_job");
    assert.equal(opt1.actionButtonText, "Mark as reviewed");
  }

  // 2) CRM Pipeline missing job -> create_new includes both directCosts + directCostBudget + likelihood
  {
    const { req, res } = createMockReqRes({
      method: "POST",
      sessionUser: ADMIN_USER,
      body: {
        automationCommanderSheetId: AC_SHEET_ID,
        alert: {
          clientName: CLIENT_NAME,
          clientId: CLIENT_SHEET_ID,
          masterSheetId: MASTER_SHEET_ID,
          type: "crm",
          flagType: "crmPipeDashDiscr",
          mode: "Pipeline",
          subType: "not_found",
          rowNumber: 8,
          data: {
            crmData: ["Beta Co", "New Campaign", "PRJ-7", "12000", "3500", "01-Feb-26", "31-Mar-26", "75%"],
            sheetData: [],
            flags: ["1", "", "", "", "", "", "", ""],
          },
        },
      },
    });
    await handleAnalyzeAlert(req, res, rawSheets);
    assert.equal(res.statusCode, 200);
    const createOpt = (res.body?.options || []).find((o) => o.matchType === "create_new");
    assert.ok(createOpt?.newJobData, "expected create_new option with newJobData");
    assert.equal(createOpt.newJobData.directCosts, "3500");
    assert.equal(createOpt.newJobData.directCostBudget, "3500");
    assert.equal(createOpt.newJobData.likelihood, "75%");
  }

  // 3) Relational createTriageJobDirect propagates directCostBudget & Pipeline likelihood into pulse_jobs
  const pipeHeader = Array(108).fill("");
  pipeHeader[0] = "Client";
  pipeHeader[1] = "Job name";
  pipeHeader[2] = "Project code";
  pipeHeader[32] = "Revenue";
  pipeHeader[33] = "Direct Costs";
  pipeHeader[39] = "% Likely";

  const { supabase: sbCreate } = resetOfflineHarness({
    supabaseSeed: makeBaseSupabaseSeed(
      {
        pulse_client_tabs: [
          {
            client_id: CLIENT_ID,
            tab_name: "Pipeline",
            values_grid: [pipeHeader],
          },
        ],
        pulse_master_sync_configs: [
          {
            client_id: CLIENT_ID,
            master_key_info_grid: [...Array(6).fill([]), [...Array(30).fill(""), "", "", "30"]],
          },
        ],
        pulse_jobs: [],
        pulse_job_invoices: [],
        pulse_job_expenses: [],
        pulse_retainer_periods: [],
        pulse_retainer_series: [],
        pulse_sheet_bridge_layout_map: [],
        tenant_key_info: [{ client_id: CLIENT_ID, normalized_key: CLIENT_ID, client_name: CLIENT_NAME, fy_start_date: "2025-04-01" }],
        pulse_client_tab_blueprints: [{ client_id: CLIENT_ID, tab_name: "Pipeline", base_values_grid: [pipeHeader] }],
      },
      {
        client_compute_mode: "native",
        jobs_mode: "relational",
        jobs_read_mode: "relational",
        jobs_write_mode: "relational_direct",
        phase8_mode: "direct",
      }
    ),
    sheetsBooks: makeEmptyAcBook(),
    redisOpen: true,
    controlPlaneSource: "supabase",
  });
  invalidateSheetContextCache();
  invalidateTenantKeyInfoCache();

  const createRes = await createTriageJobDirect({
    clientSheetId: CLIENT_SHEET_ID,
    masterSheetId: MASTER_SHEET_ID,
    clientName: CLIENT_NAME,
    alert: { type: "crm", mode: "Pipeline", sheetName: "CRMComp" },
    option: {
      matchType: "create_new",
      newJobData: {
        clientName: "Beta Co",
        jobName: "New Campaign",
        projectCode: "PRJ-7",
        revenue: "12000",
        directCostBudget: "3500",
        startDate: "01-Feb-26",
        endDate: "31-Mar-26",
        likelihood: "75%",
      },
    },
  });
  assert.equal(createRes.handled, true);
  assert.equal(createRes.writeTab, "Pipeline");
  const { data: createdJobs } = await sbCreate.from("pulse_jobs").select("*").eq("client_id", CLIENT_ID);
  assert.equal(createdJobs.length, 1);
  assert.equal(Number(createdJobs[0].direct_costs), 3500);
  assert.equal(createdJobs[0].likelihood_pct, 0.75);
});

test("Cat6: checkDeletedInvoices_ suppresses historical active Xero invoices while flagging genuinely deleted ones", async () => {
  resetOfflineHarness({
    supabaseSeed: {
      clients: [],
    },
    sheetsBooks: {},
    redisOpen: false,
    controlPlaneSource: "sheets",
  });
  invalidateSheetContextCache();

  // Confirmed rows: 0011 (historical paid in Xero, sent date pushed into window) + 1337 (genuinely DELETED in Xero)
  const confHeader = Array(70).fill("");
  confHeader[0] = "Client";
  confHeader[1] = "Job name";
  confHeader[41] = "Project invoice 1 / monthly retainer (excl VAT)";
  confHeader[42] = "Inv 1 ref";
  confHeader[43] = "Inv 1 SEND date";

  const row0011 = Array(70).fill("");
  row0011[0] = "Fern Connect Ltd";
  row0011[1] = "Project Saturn";
  row0011[41] = 10000;
  row0011[42] = "0011";
  row0011[43] = "28-Jan-26";

  const row1337 = Array(70).fill("");
  row1337[0] = "Madison's Niche";
  row1337[1] = "Triple Whale";
  row1337[41] = 155;
  row1337[42] = "1337";
  row1337[43] = "03-Dec-25";

  // InvComp!AT6:BS5000 mock rows: col index 5 = ref, col index 21 = missing flag ("1")
  const invCompRow0011 = Array(26).fill("");
  invCompRow0011[5] = "0011";
  invCompRow0011[21] = "1";
  const invCompRow1337 = Array(26).fill("");
  invCompRow1337[5] = "1337";
  invCompRow1337[21] = "1";

  const mockSheets = {
    spreadsheets: {
      values: {
        get: async ({ range }) => {
          if (String(range).startsWith("InvComp!AT6")) {
            return { data: { values: [invCompRow0011, invCompRow1337] } };
          }
          return { data: { values: [] } };
        },
      },
    },
  };

  const alerts = await checkDeletedInvoices_(
    CLIENT_NAME,
    CLIENT_SHEET_ID,
    MASTER_SHEET_ID,
    {
      confirmedData: [confHeader, row0011, row1337],
      activeAccountingInvRefs: new Set(["0011", "inv-0011"]),
    },
    mockSheets
  );

  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].alertType, "deleted_invoice");
  assert.equal(alerts[0].invoiceRef, "1337");

  // Also verify buildInvCompCandidatesAndActiveRefs_ includes older PAID rows and excludes DELETED rows
  const invHeaders = ["InvoiceID", "ContactName", "InvoiceNumber", "Reference", "Type", "Date", "DueDate", "Status", "AmountDue", "AmountPaid", "Total", "FullyPaidOnDate", "SentToContact", "SubTotal", "TotalTax", "CurrencyCode", "CurrencyRate"];
  const invAppHeaderRow0 = Array(80).fill("");
  invAppHeaderRow0[5] = "Right4";
  invAppHeaderRow0[78] = "Yes";
  const invAppHeaderRow1 = Array(20).fill("");
  invAppHeaderRow1[0] = "ContactName";
  invAppHeaderRow1[1] = "Reference";
  invAppHeaderRow1[5] = "InvoiceNumber";
  invAppHeaderRow1[6] = "Date";
  invAppHeaderRow1[7] = "DueDate";
  invAppHeaderRow1[10] = "Type";
  invAppHeaderRow1[11] = "CurrencyCode";
  invAppHeaderRow1[12] = "CurrencyRate";
  invAppHeaderRow1[14] = "FullyPaidOnDate";
  invAppHeaderRow1[15] = "Status";
  invAppHeaderRow1[16] = "SentToContact";
  invAppHeaderRow1[17] = "Total";
  invAppHeaderRow1[18] = "SubTotal";
  invAppHeaderRow1[19] = "TotalTax";

  const syncCfg = {
    inv_headers: invHeaders,
    master_key_info_grid: [
      [],
      ["", 45748],
      [],
      ["", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "Xero"],
    ],
    inv_app_list_meta: {
      rowCount: 3,
      headerRows: [invAppHeaderRow0, invAppHeaderRow1, []],
    },
    inv_comp_controls: {
      rowCount: 5,
      headerRows: [[], [12, "Sent date", 0, 0, true], [], [], []],
    },
  };

  const accRows = [
    {
      id: "acc-1",
      sort_order: 1,
      sheet_row_num: 2,
      raw_row: ["x1", "Fern Connect", "INV-0011", "SAT", "ACCREC", 45404, 45418, "PAID", 0, 10000, 10000, 45420, true, 10000, 0, "GBP", 1],
    },
    {
      id: "acc-2",
      sort_order: 2,
      sheet_row_num: 3,
      raw_row: ["x2", "Fern Connect", "INV-0011", "SAT", "ACCREC", 45384, 45398, "DELETED", 0, 0, 0, "", false, 0, 0, "GBP", 1],
    },
    {
      id: "acc-3",
      sort_order: 3,
      sheet_row_num: 4,
      raw_row: ["x3", "Madison's Niche", "INV-1337", "TW", "ACCREC", 45994, 46008, "DELETED", 155, 0, 155, "", false, 155, 0, "GBP", 1],
    },
  ];

  const { activeAccountingInvRefs } = buildInvCompCandidatesAndActiveRefs_(syncCfg, accRows);
  assert.equal(activeAccountingInvRefs.has("0011"), true);
  assert.equal(activeAccountingInvRefs.has("inv-0011"), true);
  assert.equal(activeAccountingInvRefs.has("1337"), false);
  assert.equal(activeAccountingInvRefs.has("inv-1337"), false);
});

test("Batch 2 Fix 2.11: pending_automation alerts are suppressed from triage_precomputed and digest fallback, and disabled frequencies skip delay", async () => {
  const nowMs = Date.now();
  assert.equal(
    evaluateAutomationStatus_("invoiceDashboardDiscr", "discrepancy", {
      invFreq: "",
      invAutoLastRunMs: nowMs - 3600_000,
    }, nowMs, nowMs),
    "cached",
    "disabled invoice automation frequency must return cached immediately"
  );
  assert.equal(
    evaluateAutomationStatus_("invoiceDashboardDiscr", "discrepancy", {
      invFreq: "2 hrs",
      invAutoLastRunMs: nowMs - 3600_000,
    }, nowMs, nowMs),
    "pending_automation",
    "enabled invoice automation awaiting next run must return pending_automation"
  );

  const prevCronSecret = process.env.CRON_SECRET;
  const testCronSecret = "test-cat6-pending-suppression-secret";
  process.env.CRON_SECRET = testCronSecret;

  try {
    const nowIso = new Date(nowMs).toISOString();
    const { rawSheets, redis } = resetOfflineHarness({
      supabaseSeed: makeBaseSupabaseSeed({
        alert_memory: [
          {
            id: "am-sup-discr-pending",
            automation_commander_sheet_id: AC_SHEET_ID,
            fingerprint_hash: "fp-discr-pending",
            alert_type: "invoiceDashboardDiscr",
            client_name: CLIENT_NAME,
            alert_summary: "Pending discrepancy",
            cached_options_json: JSON.stringify([{ title: "Place in Job", action: "assign" }]),
            status: "pending_automation",
            first_seen: nowIso,
            last_seen: nowIso,
            data_snapshot: JSON.stringify({
              clientName: CLIENT_NAME,
              flagType: "invoiceDashboardDiscr",
              summary: { invoiceNo: "INV-P1" },
            }),
            category: "discrepancy",
          },
          {
            id: "am-sup-discr-cached",
            automation_commander_sheet_id: AC_SHEET_ID,
            fingerprint_hash: "fp-discr-cached",
            alert_type: "invoiceDashboardDiscr",
            client_name: CLIENT_NAME,
            alert_summary: "Cached discrepancy",
            cached_options_json: JSON.stringify([{ title: "Place in Job", action: "assign" }]),
            status: "cached",
            first_seen: nowIso,
            last_seen: nowIso,
            data_snapshot: JSON.stringify({
              clientName: CLIENT_NAME,
              flagType: "invoiceDashboardDiscr",
              summary: { invoiceNo: "INV-C1" },
            }),
            category: "discrepancy",
          },
          {
            id: "am-sup-pro-pending",
            automation_commander_sheet_id: AC_SHEET_ID,
            fingerprint_hash: "fp-pro-pending",
            alert_type: "retainer_invoice",
            client_name: CLIENT_NAME,
            alert_summary: "Pending proactive",
            status: "pending_automation",
            first_seen: nowIso,
            last_seen: nowIso,
            data_snapshot: JSON.stringify({
              clientName: CLIENT_NAME,
              alertType: "retainer_invoice",
              jobName: "Pending Retainer",
            }),
            category: "proactive",
          },
          {
            id: "am-sup-pro-cached",
            automation_commander_sheet_id: AC_SHEET_ID,
            fingerprint_hash: "fp-pro-cached",
            alert_type: "retainer_invoice",
            client_name: CLIENT_NAME,
            alert_summary: "Cached proactive",
            status: "cached",
            first_seen: nowIso,
            last_seen: nowIso,
            data_snapshot: JSON.stringify({
              clientName: CLIENT_NAME,
              alertType: "retainer_invoice",
              jobName: "Cached Retainer",
            }),
            category: "proactive",
          },
        ],
      }),
      sheetsBooks: makeEmptyAcBook(),
      redisOpen: true,
      controlPlaneSource: "supabase",
    });

    const { req, res } = createMockReqRes({
      method: "POST",
      sessionUser: ADMIN_USER,
      body: {
        secret: testCronSecret,
        automationCommanderSheetId: AC_SHEET_ID,
      },
    });
    await handleStorePrecomputed(req, res, rawSheets);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body?.success, true);

    const rawPre = await redis.get("triage_precomputed");
    assert.ok(rawPre, "triage_precomputed must be stored in Redis");
    const parsedPre = JSON.parse(rawPre);
    assert.deepEqual(
      (parsedPre.alerts || []).map((a) => a.fingerprintHash),
      ["fp-discr-cached"]
    );
    assert.deepEqual(
      (parsedPre.proactiveAlerts || []).map((a) => a.fingerprintHash),
      ["fp-pro-cached"]
    );

    const digestRows = filterAlertMemoryRowsForDigestFallback(
      [
        {
          clientName: CLIENT_NAME,
          alertType: "retainer_invoice",
          alertSummary: "Pending proactive",
          status: "pending_automation",
          category: "proactive",
          dataSnapshot: "{}",
        },
        {
          clientName: CLIENT_NAME,
          alertType: "retainer_invoice",
          alertSummary: "Cached proactive",
          status: "cached",
          category: "proactive",
          dataSnapshot: "{}",
        },
      ],
      new Set()
    );
    assert.deepEqual(
      digestRows.map((r) => r.summary),
      ["Cached proactive"]
    );
  } finally {
    if (prevCronSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = prevCronSecret;
  }
});
