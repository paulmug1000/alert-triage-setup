import { resetOfflineHarness, createMockReqRes } from "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";

const {
  handleAnalyzeNoActionFlag,
  NO_ACTION_ANALYSIS_VERSION,
} = await import("../../services/triageNoActionService.js");
const {
  AUTOLOG_TYPE_PATTERNS,
  invalidatePrecomputedMemoryCache,
} = await import("../../services/triageShared.js");
const { getSheetsClient } = await import("../../services/sheetsClient.js");
const {
  parseInfoAlertDetail,
  getNoActionAnalysisBanner,
  resolveInfoAlertClientJob,
  filterAnalysisResultsForAlert,
} = await import("../../utils/helpers.js");

const AC_SHEET_ID = "offline-ac-sheet";
const CLIENT_NAME = "Test Agency";
const CLIENT_SHEET_ID = "sb-client-noaction";
const MASTER_SHEET_ID = "sb-master-noaction";

const ADMIN_USER = {
  email: "admin@gothrive.uk",
  name: "Admin User",
  role: "Admin",
  isAdmin: true,
  isReadOnly: false,
  assignedClients: "*",
  _liveVerifiedAt: Date.now(),
};

function makeEmptyRow(len = 110) {
  return new Array(len).fill("");
}

function makeBaseAcBook(clientSheetBooks = {}) {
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
    ...clientSheetBooks,
  };
}

function makeBaseSupabaseSeed(extra = {}) {
  const baseTki = [
    {
      client_id: "client-uuid-na-1",
      client_name: CLIENT_NAME,
      fy_start_date: "2026-08-01",
      date_adjustment_rules: { retainerDur: "Raw date rounding" },
    },
  ];
  return {
    clients: [
      {
        id: "client-uuid-na-1",
        client_name: CLIENT_NAME,
        master_sheet_id: MASTER_SHEET_ID,
        client_sheet_id: CLIENT_SHEET_ID,
        status: "Live",
        metadata: {},
      },
    ],
    pma_users: [
      {
        email: ADMIN_USER.email,
        name: ADMIN_USER.name,
        role: "Admin",
        status: "Active",
        assigned_clients: "*",
      },
    ],
    tenant_key_info: baseTki,
    ...extra,
  };
}

test("No-action analysis Type 1 & 2 (CRM copied checked/unchecked): handles blank Pipeline job name [code], Variable Retainer, and [Pipeline] Updated native format", async () => {
  const pipeHeader = makeEmptyRow(110);
  pipeHeader[0] = "Client"; pipeHeader[1] = "Job name"; pipeHeader[2] = "Project code"; pipeHeader[107] = "Copied to conf?";

  // Row 12: Blank Pipeline job name with project code 20985604 & Copied=Yes (The Anteroom repro)
  const pipeRow12 = makeEmptyRow(110);
  pipeRow12[0] = "Foresight News"; pipeRow12[1] = ""; pipeRow12[2] = "20985604";
  pipeRow12[32] = 5000; pipeRow12[33] = 0; pipeRow12[35] = "Project";
  pipeRow12[37] = "1-Dec-26"; pipeRow12[38] = "1-Feb-27"; pipeRow12[107] = "Yes";

  // Row 13: Reverted Pipeline job (Aura Soma | Ecommerce) with Copied=No
  const pipeRow13 = makeEmptyRow(110);
  pipeRow13[0] = "Aura Soma"; pipeRow13[1] = "Ecommerce"; pipeRow13[2] = "CRM-888";
  pipeRow13[32] = 2000; pipeRow13[33] = 0; pipeRow13[35] = "Project";
  pipeRow13[107] = "No";

  // Row 14: Variable Retainer promoted from Pipeline -> Confirmed
  const pipeRow14 = makeEmptyRow(110);
  pipeRow14[0] = "Acme"; pipeRow14[1] = "Var Ret"; pipeRow14[2] = "CRM-VR1";
  pipeRow14[32] = 1500; pipeRow14[33] = 0; pipeRow14[35] = "Retainer";
  pipeRow14[107] = "Yes";

  const pipelineRows = Array.from({ length: 15 }, () => makeEmptyRow(110));
  pipelineRows[0] = pipeHeader;
  pipelineRows[11] = pipeRow12;
  pipelineRows[12] = pipeRow13;
  pipelineRows[13] = pipeRow14;

  const confHeader = makeEmptyRow(110);
  confHeader[0] = "Client"; confHeader[1] = "Job name"; confHeader[2] = "Project code";
  const confRow35 = makeEmptyRow(110);
  confRow35[0] = "Foresight News"; confRow35[1] = "Nov-Jan project"; confRow35[2] = "20985604";
  confRow35[32] = 5000; confRow35[33] = 0; confRow35[35] = "Project"; confRow35[37] = "1-Dec-26"; confRow35[38] = "1-Feb-27";

  const confRow36 = makeEmptyRow(110);
  confRow36[0] = "Acme"; confRow36[1] = "Var Ret"; confRow36[2] = "CRM-VR1";
  confRow36[32] = 1500; confRow36[33] = 0; confRow36[35] = "Retainer";

  const confirmedRows = Array.from({ length: 36 }, () => makeEmptyRow(110));
  confirmedRows[0] = confHeader;
  confirmedRows[34] = confRow35;
  confirmedRows[35] = confRow36;

  const checkedDetail = "Copied Pipeline Project to Confirmed: Foresight News |  [20985604]";
  const uncheckedDetail = "[Pipeline] Updated: Row 13, Aura Soma | Ecommerce - directcostsprojtotalongoingpmexclvat: '' -> '0', vat: '' -> 'Yes', Copied Status: 'Yes' -> 'No'";
  const varRetDetail = "Converted Pipeline Variable Retainer (6 months) to Confirmed: Acme | Var Ret [CRM-VR1]";

  resetOfflineHarness({
    supabaseSeed: makeBaseSupabaseSeed({
      pulse_automation_logs: [
        {
          id: "log-na-1",
          client_id: "client-uuid-na-1",
          client_name: CLIENT_NAME,
          sort_seq: 1,
          timestamp_display: new Date().toISOString(),
          raw_timestamp_cell: new Date().toISOString(),
          category: "CRM Download",
          summary: "Copied",
          details: `${checkedDetail}\n${uncheckedDetail}\n${varRetDetail}`,
        },
      ],
      pulse_jobs: [
        {
          id: "job-na-pipe-12",
          client_id: "client-uuid-na-1",
          client_name: CLIENT_NAME,
          tab_type: "pipeline",
          sheet_row_num: 12,
          sheet_child_row_count: 0,
          customer_name: "Foresight News",
          job_name: "",
          project_code: "20985604",
          revenue: 5000,
          direct_costs: 0,
          job_type: "Project",
          start_date: "1-Dec-26",
          end_date: "1-Feb-27",
          copied_to_confirmed: "Yes",
          status: "Pipeline",
        },
        {
          id: "job-na-pipe-13",
          client_id: "client-uuid-na-1",
          client_name: CLIENT_NAME,
          tab_type: "pipeline",
          sheet_row_num: 13,
          sheet_child_row_count: 0,
          customer_name: "Aura Soma",
          job_name: "Ecommerce",
          project_code: "CRM-888",
          revenue: 2000,
          direct_costs: 0,
          job_type: "Project",
          copied_to_confirmed: "No",
          status: "Pipeline",
        },
        {
          id: "job-na-pipe-14",
          client_id: "client-uuid-na-1",
          client_name: CLIENT_NAME,
          tab_type: "pipeline",
          sheet_row_num: 14,
          sheet_child_row_count: 0,
          customer_name: "Acme",
          job_name: "Var Ret",
          project_code: "CRM-VR1",
          revenue: 1500,
          direct_costs: 0,
          job_type: "Retainer",
          copied_to_confirmed: "Yes",
          status: "Pipeline",
        },
        {
          id: "job-na-conf-35",
          client_id: "client-uuid-na-1",
          client_name: CLIENT_NAME,
          tab_type: "confirmed",
          sheet_row_num: 35,
          sheet_child_row_count: 0,
          customer_name: "Foresight News",
          job_name: "Nov-Jan project",
          project_code: "20985604",
          revenue: 5000,
          direct_costs: 0,
          job_type: "Project",
          start_date: "1-Dec-26",
          end_date: "1-Feb-27",
          status: "Confirmed",
        },
        {
          id: "job-na-conf-36",
          client_id: "client-uuid-na-1",
          client_name: CLIENT_NAME,
          tab_type: "confirmed",
          sheet_row_num: 36,
          sheet_child_row_count: 0,
          customer_name: "Acme",
          job_name: "Var Ret",
          project_code: "CRM-VR1",
          revenue: 1500,
          direct_costs: 0,
          job_type: "Retainer",
          status: "Confirmed",
        },
      ],
    }),
    sheetsBooks: makeBaseAcBook(),
  });
  invalidatePrecomputedMemoryCache();

  // Parser assertions
  const parsedChecked = parseInfoAlertDetail("crmCopiedConfChecked", checkedDetail);
  assert.equal(parsedChecked.client, "Foresight News");
  assert.equal(parsedChecked.job, "");
  assert.equal(parsedChecked.projectCode, "20985604");

  const parsedVarRet = parseInfoAlertDetail("crmCopiedConfChecked", varRetDetail);
  assert.equal(parsedVarRet.client, "Acme");
  assert.equal(parsedVarRet.job, "Var Ret");
  assert.equal(parsedVarRet.projectCode, "CRM-VR1");

  const parsedUnchecked = parseInfoAlertDetail("crmCopiedConfUnchecked", uncheckedDetail);
  assert.equal(parsedUnchecked.client, "Aura Soma");
  assert.equal(parsedUnchecked.job, "Ecommerce");
  assert.equal(parsedUnchecked.pipelineRow, 13);

  assert.equal(
    AUTOLOG_TYPE_PATTERNS.crmCopiedConfUnchecked.some((p) => uncheckedDetail.includes(p)),
    true
  );

  const sheets = await getSheetsClient();

  // 1. Blank Pipeline job name + [20985604]
  {
    const { req, res } = createMockReqRes({
      method: "POST",
      sessionUser: ADMIN_USER,
      body: {
        clientName: CLIENT_NAME,
        clientSheetId: CLIENT_SHEET_ID,
        masterSheetId: MASTER_SHEET_ID,
        flagType: "crmCopiedConfChecked",
        targetLine: checkedDetail,
      },
    });
    await handleAnalyzeNoActionFlag(req, res, sheets);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.analysisVersion, NO_ACTION_ANALYSIS_VERSION);
    assert.equal(res.body.overallOk, true);
    assert.equal(res.body.results.length, 1);
    assert.equal(res.body.results[0].status, "ok");
    assert.equal(res.body.results[0].projectCode, "20985604");
    assert.equal(res.body.results[0].jobName, "Nov-Jan project");
    assert.equal(res.body.results[0].checks.every((c) => c.ok), true);
  }

  // 2. Variable Retainer promotion line
  {
    const { req, res } = createMockReqRes({
      method: "POST",
      sessionUser: ADMIN_USER,
      body: {
        clientName: CLIENT_NAME,
        clientSheetId: CLIENT_SHEET_ID,
        masterSheetId: MASTER_SHEET_ID,
        flagType: "crmCopiedConfChecked",
        targetLine: varRetDetail,
      },
    });
    await handleAnalyzeNoActionFlag(req, res, sheets);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.overallOk, true);
    assert.equal(res.body.results[0].projectCode, "CRM-VR1");
  }

  // 3. [Pipeline] Updated native Copied Status -> 'No'
  {
    const { req, res } = createMockReqRes({
      method: "POST",
      sessionUser: ADMIN_USER,
      body: {
        clientName: CLIENT_NAME,
        clientSheetId: CLIENT_SHEET_ID,
        masterSheetId: MASTER_SHEET_ID,
        flagType: "crmCopiedConfUnchecked",
        targetLine: uncheckedDetail,
      },
    });
    await handleAnalyzeNoActionFlag(req, res, sheets);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.overallOk, true);
    assert.equal(res.body.results.length, 1);
    assert.equal(res.body.results[0].jobName, "Ecommerce");
    assert.equal(res.body.results[0].checks.every((c) => c.ok), true);
  }
});

test("No-action analysis Type 3 (crmCopiedConfDelete): supports both 'Deleted Confirmed Job' and '[Confirmed] Deleted Job' with parens in job name", async () => {
  const deleteLogLegacy = "Deleted Confirmed Job: Row 12, Apex Media (ID: CRM-777)";
  const deleteLogNative = "[Confirmed] Deleted Job: Row 15, Apex Media | Brand Refresh (Q4) (ID: CRM-888)";

  assert.equal(AUTOLOG_TYPE_PATTERNS.crmCopiedConfDelete.some((p) => deleteLogLegacy.includes(p)), true);
  assert.equal(AUTOLOG_TYPE_PATTERNS.crmCopiedConfDelete.some((p) => deleteLogNative.includes(p)), true);

  const pLeg = parseInfoAlertDetail("crmCopiedConfDelete", deleteLogLegacy);
  assert.equal(pLeg.client, "Apex Media");
  assert.equal(pLeg.projectCode, "CRM-777");
  const pNat = parseInfoAlertDetail("crmCopiedConfDelete", deleteLogNative);
  assert.equal(pNat.client, "Apex Media");
  assert.equal(pNat.job, "Brand Refresh (Q4)");
  assert.equal(pNat.projectCode, "CRM-888");

  const pipeRows = Array.from({ length: 5 }, () => makeEmptyRow(110));
  pipeRows[0][0] = "Client"; pipeRows[0][1] = "Job name"; pipeRows[0][2] = "Project code";
  pipeRows[1][0] = "Apex Media"; pipeRows[1][1] = "Brand Refresh (Q4)"; pipeRows[1][2] = "CRM-888";
  pipeRows[1][39] = "50%"; pipeRows[1][107] = "No";

  const confRows = Array.from({ length: 5 }, () => makeEmptyRow(60));
  confRows[0][0] = "Client"; confRows[0][1] = "Job name"; confRows[0][2] = "Project code";

  resetOfflineHarness({
    supabaseSeed: makeBaseSupabaseSeed({
      pulse_automation_logs: [
        {
          id: "log-na-del-1",
          client_id: "client-uuid-na-1",
          client_name: CLIENT_NAME,
          sort_seq: 1,
          timestamp_display: new Date().toISOString(),
          raw_timestamp_cell: new Date().toISOString(),
          category: "CRM Download",
          summary: "Delete",
          details: `${deleteLogLegacy}\n${deleteLogNative}`,
        },
      ],
      pulse_jobs: [
        {
          id: "job-na-pipe-2",
          client_id: "client-uuid-na-1",
          client_name: CLIENT_NAME,
          tab_type: "pipeline",
          sheet_row_num: 2,
          sheet_child_row_count: 0,
          customer_name: "Apex Media",
          job_name: "Brand Refresh (Q4)",
          project_code: "CRM-888",
          likelihood_pct: 0.5,
          copied_to_confirmed: "No",
          status: "Pipeline",
        },
      ],
    }),
    sheetsBooks: makeBaseAcBook(),
  });
  invalidatePrecomputedMemoryCache();

  const sheets = await getSheetsClient();
  const { req, res } = createMockReqRes({
    method: "POST",
    sessionUser: ADMIN_USER,
    body: {
      clientName: CLIENT_NAME,
      clientSheetId: CLIENT_SHEET_ID,
      masterSheetId: MASTER_SHEET_ID,
      flagType: "crmCopiedConfDelete",
      targetLine: deleteLogNative,
    },
  });
  await handleAnalyzeNoActionFlag(req, res, sheets);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.overallOk, true);
  assert.equal(res.body.results.length, 1);
  assert.equal(res.body.results[0].jobName, "Brand Refresh (Q4)");
  assert.equal(res.body.results[0].projectCode, "CRM-888");
  assert.equal(res.body.results[0].status, "ok");
});

test("No-action analysis Type 4 (invoiceStaleUnsentChanges): strips (Project)/(Retainer) suffix, supports commas + £amt, and uses awaiting_action when active", async () => {
  const confRows = Array.from({ length: 50 }, () => makeEmptyRow(105));
  confRows[0][0] = "Client"; confRows[0][1] = "Job";

  // Row 48 (Orinoco repro): job in col B does NOT have " (Project)" suffix!
  confRows[47][0] = "UCL/Imperial";
  confRows[47][1] = "EnLIGHTEN( Lidocaine) - Initial Content";
  confRows[47][2] = "";
  confRows[47][32] = 10000;
  confRows[47][35] = "Project";
  confRows[47][37] = "1-Jan-27";
  confRows[47][41] = 10000;
  confRows[47][42] = "PLACE-INV";
  confRows[47][43] = "28-Dec-26";

  // Row 49 (resolved job with comma in name and real invoice)
  confRows[48][0] = "Shopify";
  confRows[48][1] = "Sales, Design & Dev";
  confRows[48][2] = "P-99";
  confRows[48][35] = "Retainer";
  confRows[48][41] = 1200;
  confRows[48][42] = "INV-1042";
  confRows[48][43] = "28-Dec-26";
  confRows[48][45] = "Sent";

  const staleActive = "[Confirmed] Stale Invoice - Row 48, UCL/Imperial | EnLIGHTEN( Lidocaine) - Initial Content (Project), Slot 1: Date moved 01-Dec-26 -> 28-Dec-26";
  const staleResolved = "[Confirmed] Stale Invoice - Row 49, Shopify | Sales, Design & Dev (Retainer), Slot 1: £1,200 - Date moved 01-Dec-26 -> 28-Dec-26";

  const parsedCard = parseInfoAlertDetail("invoiceStaleUnsentChanges", staleResolved);
  assert.equal(parsedCard.job, "Sales, Design & Dev");
  assert.equal(parsedCard.jobType, "Retainer");
  assert.equal(parsedCard.invoiceAmount, "£1,200.00");

  resetOfflineHarness({
    supabaseSeed: makeBaseSupabaseSeed({
      pulse_automation_logs: [
        {
          id: "log-na-stale-1",
          client_id: "client-uuid-na-1",
          client_name: CLIENT_NAME,
          sort_seq: 1,
          timestamp_display: new Date().toISOString(),
          raw_timestamp_cell: new Date().toISOString(),
          category: "Invoices",
          summary: "Stale Invoices",
          details: `${staleActive}\n${staleResolved}`,
        },
      ],
      pulse_jobs: [
        {
          id: "job-na-stale-48",
          client_id: "client-uuid-na-1",
          client_name: CLIENT_NAME,
          tab_type: "confirmed",
          sheet_row_num: 48,
          sheet_child_row_count: 0,
          customer_name: "UCL/Imperial",
          job_name: "EnLIGHTEN( Lidocaine) - Initial Content",
          project_code: "",
          revenue: 10000,
          job_type: "Project",
          start_date: "1-Jan-27",
          status: "Confirmed",
        },
        {
          id: "job-na-stale-49",
          client_id: "client-uuid-na-1",
          client_name: CLIENT_NAME,
          tab_type: "confirmed",
          sheet_row_num: 49,
          sheet_child_row_count: 0,
          customer_name: "Shopify",
          job_name: "Sales, Design & Dev",
          project_code: "P-99",
          job_type: "Retainer",
          status: "Confirmed",
        },
      ],
      pulse_job_invoices: [
        {
          id: "inv-na-stale-48-1",
          client_id: "client-uuid-na-1",
          job_id: "job-na-stale-48",
          row_offset: 0,
          slot_index: 0,
          slot_order: 0,
          amount: 10000,
          invoice_ref: "PLACE-INV",
          send_date: "28-Dec-26",
          status: "",
          is_placeholder: true,
        },
        {
          id: "inv-na-stale-49-1",
          client_id: "client-uuid-na-1",
          job_id: "job-na-stale-49",
          row_offset: 0,
          slot_index: 0,
          slot_order: 0,
          amount: 1200,
          invoice_ref: "INV-1042",
          send_date: "28-Dec-26",
          status: "Sent",
          is_placeholder: false,
        },
      ],
    }),
    sheetsBooks: makeBaseAcBook(),
  });
  invalidatePrecomputedMemoryCache();

  const sheets = await getSheetsClient();

  // Active stale placeholder -> awaiting_action (NOT issue!)
  {
    const { req, res } = createMockReqRes({
      method: "POST",
      sessionUser: ADMIN_USER,
      body: {
        clientName: CLIENT_NAME,
        clientSheetId: CLIENT_SHEET_ID,
        masterSheetId: MASTER_SHEET_ID,
        flagType: "invoiceStaleUnsentChanges",
        targetLine: staleActive,
      },
    });
    await handleAnalyzeNoActionFlag(req, res, sheets);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.overallOk, true);
    assert.equal(res.body.hasAwaitingAction, true);
    assert.equal(res.body.results[0].status, "awaiting_action");
    assert.equal(res.body.results[0].jobName, "EnLIGHTEN( Lidocaine) - Initial Content");
    assert.equal(res.body.results[0].jobType, "Project");

    const banner = getNoActionAnalysisBanner("invoiceStaleUnsentChanges", res.body.results, res.body, true);
    assert.equal(banner.tone, "awaiting_action");
    assert.equal(banner.text, "Date updated – placeholder still awaiting invoice");
  }

  // Resolved real invoice -> ok
  {
    const { req, res } = createMockReqRes({
      method: "POST",
      sessionUser: ADMIN_USER,
      body: {
        clientName: CLIENT_NAME,
        clientSheetId: CLIENT_SHEET_ID,
        masterSheetId: MASTER_SHEET_ID,
        flagType: "invoiceStaleUnsentChanges",
        targetLine: staleResolved,
      },
    });
    await handleAnalyzeNoActionFlag(req, res, sheets);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.overallOk, true);
    assert.equal(res.body.hasAwaitingAction, false);
    assert.equal(res.body.results[0].status, "ok");
    assert.equal(res.body.results[0].jobName, "Sales, Design & Dev");

    const banner = getNoActionAnalysisBanner("invoiceStaleUnsentChanges", res.body.results, res.body, true);
    assert.equal(banner.tone, "ok");
  }
});

test("No-action analysis Type 5 & 6 (retainerInvoicesCreated & retainerInvoicesDeleted): parses Excel serial dates and [Retainers - Pipeline] trimmed logs", async () => {
  // Single-month Pipeline retainer (1 Apr 2026 -> 30 Apr 2026 in Excel serial numbers: 46113 -> 46142)
  const pipeRows = Array.from({ length: 6 }, () => makeEmptyRow(65));
  pipeRows[0][0] = "Client"; pipeRows[0][1] = "Job";
  pipeRows[1][0] = "Barn Theatre"; pipeRows[1][1] = "Retainer"; pipeRows[1][2] = "P-RET1";
  pipeRows[1][32] = 2000; pipeRows[1][35] = "Retainer";
  pipeRows[1][37] = 46113; pipeRows[1][38] = 46142; pipeRows[1][41] = 2000;

  const delLog = "[Retainers - Pipeline] Trimmed 16 excess child row(s) (Parent Row: 2) for Barn Theatre | Retainer";
  const parsedDel = parseInfoAlertDetail("retainerInvoicesDeleted", delLog);
  assert.equal(parsedDel.tab, "Pipeline");
  assert.equal(parsedDel.client, "Barn Theatre");
  assert.equal(parsedDel.job, "Retainer");
  assert.equal(parsedDel.pipelineRow, 2);

  resetOfflineHarness({
    supabaseSeed: makeBaseSupabaseSeed({
      pulse_automation_logs: [
        {
          id: "log-na-ret-1",
          client_id: "client-uuid-na-1",
          client_name: CLIENT_NAME,
          sort_seq: 1,
          timestamp_display: new Date().toISOString(),
          raw_timestamp_cell: new Date().toISOString(),
          category: "Retainers",
          summary: "Trimmed",
          details: delLog,
        },
      ],
      pulse_jobs: [
        {
          id: "job-na-ret-pipe-2",
          client_id: "client-uuid-na-1",
          client_name: CLIENT_NAME,
          tab_type: "pipeline",
          sheet_row_num: 2,
          sheet_child_row_count: 0,
          customer_name: "Barn Theatre",
          job_name: "Retainer",
          project_code: "P-RET1",
          revenue: 2000,
          job_type: "Retainer",
          start_date: "1-Apr-2026",
          end_date: "30-Apr-2026",
          status: "Pipeline",
        },
      ],
      pulse_job_invoices: [
        {
          id: "inv-na-ret-2-1",
          client_id: "client-uuid-na-1",
          job_id: "job-na-ret-pipe-2",
          row_offset: 0,
          slot_index: 0,
          slot_order: 0,
          amount: 2000,
          status: "",
        },
      ],
    }),
    sheetsBooks: makeBaseAcBook(),
  });
  invalidatePrecomputedMemoryCache();

  const sheets = await getSheetsClient();
  const { req, res } = createMockReqRes({
    method: "POST",
    sessionUser: ADMIN_USER,
    body: {
      clientName: CLIENT_NAME,
      clientSheetId: CLIENT_SHEET_ID,
      masterSheetId: MASTER_SHEET_ID,
      flagType: "retainerInvoicesDeleted",
      targetLine: delLog,
    },
  });
  await handleAnalyzeNoActionFlag(req, res, sheets);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.overallOk, true);
  assert.equal(res.body.results[0].status, "ok");
  assert.match(res.body.results[0].checks[0].message, /1 month total/);
});

test("No-action analysis Type 7 & 8 (expenseUnreconGaps & expenseAdded): comma job names, parens in contractor names, Pay-only summary, and awaiting_action + non-admin banner", async () => {
  const confRows = Array.from({ length: 10 }, () => makeEmptyRow(100));
  confRows[0][0] = "Client"; confRows[0][1] = "Job"; // intentional missing expense headers -> tests defaultExpCols fallback!
  confRows[4][0] = "Jenki Drinks LTD";
  confRows[4][1] = "Dev, QA & Launch";
  confRows[4][81] = "PLACE-EXP"; // Slot 1 App ID default col
  confRows[4][76] = "1050";      // Slot 1 Amt default col
  confRows[4][78] = "05-Oct-26"; // Slot 1 Rec date default col

  const ogRows = Array.from({ length: 20 }, () => makeEmptyRow(20));
  ogRows[0] = ["Vendor", "VAT", "Inv", "Pay", "Del", "", "Aug 26", "Sep 26"];
  ogRows[15][0] = "Studio (UK) Ltd";
  ogRows[15][6] = "£1,200";
  ogRows[16][0] = "Office Supplies";

  const confLog = "[Confirmed] Row 5, Jenki Drinks LTD | Dev, QA & Launch (Project), Slot 1: £1,050 - Rec Date updated 05-Sep-26 -> 05-Oct-26";
  const ogLog = "[Outgoings] Aug 26 - Studio (UK) Ltd (Row 16): £1,200 - Updated stale placeholder date - Pay: 28-Nov-26->28-Dec-26";
  const addLog = "[Outgoings] Created New Row: Office Supplies (£120.00)";

  const parsedAdd = parseInfoAlertDetail("expenseAdded", addLog);
  assert.equal(parsedAdd.contractor, "Office Supplies");
  assert.equal(parsedAdd.amount, "£120.00");

  resetOfflineHarness({
    supabaseSeed: makeBaseSupabaseSeed({
      pulse_automation_logs: [
        {
          id: "log-na-exp-1",
          client_id: "client-uuid-na-1",
          client_name: CLIENT_NAME,
          sort_seq: 1,
          timestamp_display: new Date().toISOString(),
          raw_timestamp_cell: new Date().toISOString(),
          category: "Expenses",
          summary: "Updates",
          details: `${confLog}\n${ogLog}\n${addLog}`,
        },
      ],
      pulse_jobs: [
        {
          id: "job-na-exp-conf-5",
          client_id: "client-uuid-na-1",
          client_name: CLIENT_NAME,
          tab_type: "confirmed",
          sheet_row_num: 5,
          sheet_child_row_count: 0,
          customer_name: "Jenki Drinks LTD",
          job_name: "Dev, QA & Launch",
          job_type: "Project",
          status: "Confirmed",
        },
      ],
      pulse_job_expenses: [
        {
          id: "exp-na-conf-5-1",
          client_id: "client-uuid-na-1",
          job_id: "job-na-exp-conf-5",
          row_offset: 0,
          slot_index: 0,
          slot_order: 0,
          amount: 1050,
          received_date: "05-Oct-26",
          external_app_id: "PLACE-EXP",
          is_placeholder: true,
        },
      ],
      pulse_outgoing_items: [
        {
          id: "og-na-16",
          client_id: "client-uuid-na-1",
          client_name: CLIENT_NAME,
          section: "contractor",
          sheet_row_num: 16,
          name: "Studio (UK) Ltd",
          raw_scalars: { "0": "Studio (UK) Ltd" },
          monthly_amounts: { "6": 1200 },
          monthly_ym_amounts: { "2026-08": 1200 },
          cell_notes: {
            "6": "{App ID: PLACE-EXP}{Amt: 1200}{Status: Unpaid}{Rec date: 05-Aug-26}{Pay date: 28-Dec-26}",
          },
          field_notes: {
            "ym:2026-08": "{App ID: PLACE-EXP}{Amt: 1200}{Status: Unpaid}{Rec date: 05-Aug-26}{Pay date: 28-Dec-26}",
          },
        },
        {
          id: "og-na-17",
          client_id: "client-uuid-na-1",
          client_name: CLIENT_NAME,
          section: "contractor",
          sheet_row_num: 17,
          name: "Office Supplies",
          raw_scalars: { "0": "Office Supplies" },
          monthly_amounts: { "6": 120 },
          monthly_ym_amounts: { "2026-08": 120 },
        },
      ],
      pulse_contractor_entries: [
        {
          id: "ce-na-16-6",
          client_id: "client-uuid-na-1",
          outgoing_item_id: "og-na-16",
          contractor_name: "Studio (UK) Ltd",
          sheet_row_num: 16,
          sheet_col_idx: 6,
          period_ym: "2026-08",
          external_app_id: "PLACE-EXP",
          amount: 1200,
          status: "Unpaid",
          rec_date: "05-Aug-26",
          pay_date: "28-Dec-26",
          raw_block: "{App ID: PLACE-EXP}{Amt: 1200}{Status: Unpaid}{Rec date: 05-Aug-26}{Pay date: 28-Dec-26}",
        },
      ],
      pulse_nb_to_find: [
        {
          id: "nb-na-1",
          client_id: "client-uuid-na-1",
          client_name: CLIENT_NAME,
          outgoings_rollups: {
            rowCount: 306,
            rows: { "0": { "0": "Vendor", "6": "Aug 26", "7": "Sep 26" } },
          },
        },
      ],
    }),
    sheetsBooks: makeBaseAcBook(),
  });
  invalidatePrecomputedMemoryCache();

  const sheets = await getSheetsClient();

  // Confirmed comma job + (Project) suffix + default col fallback -> awaiting_action
  {
    const { req, res } = createMockReqRes({
      method: "POST",
      sessionUser: ADMIN_USER,
      body: {
        clientName: CLIENT_NAME,
        clientSheetId: CLIENT_SHEET_ID,
        masterSheetId: MASTER_SHEET_ID,
        flagType: "expenseUnreconGaps",
        targetLine: confLog,
      },
    });
    await handleAnalyzeNoActionFlag(req, res, sheets);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.overallOk, true);
    assert.equal(res.body.hasAwaitingAction, true);
    assert.equal(res.body.results[0].status, "awaiting_action");
    assert.equal(res.body.results[0].jobName, "Dev, QA & Launch");
  }

  // Outgoings contractor with parentheses + Pay-only update (never prints empty Rec date) -> awaiting_action
  {
    const { req, res } = createMockReqRes({
      method: "POST",
      sessionUser: ADMIN_USER,
      body: {
        clientName: CLIENT_NAME,
        clientSheetId: CLIENT_SHEET_ID,
        masterSheetId: MASTER_SHEET_ID,
        flagType: "expenseUnreconGaps",
        targetLine: ogLog,
      },
    });
    await handleAnalyzeNoActionFlag(req, res, sheets);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.overallOk, true);
    assert.equal(res.body.results[0].status, "awaiting_action");
    assert.equal(res.body.results[0].contractor, "Studio (UK) Ltd");
    assert.doesNotMatch(res.body.results[0].checks[0].message, /Rec date moved to ,/);
  }

  // expenseAdded when vendor still present -> awaiting_action + Rule 13 non-admin banner says Expenses
  {
    const { req, res } = createMockReqRes({
      method: "POST",
      sessionUser: ADMIN_USER,
      body: {
        clientName: CLIENT_NAME,
        clientSheetId: CLIENT_SHEET_ID,
        masterSheetId: MASTER_SHEET_ID,
        flagType: "expenseAdded",
        targetLine: addLog,
      },
    });
    await handleAnalyzeNoActionFlag(req, res, sheets);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.overallOk, true);
    assert.equal(res.body.hasAwaitingAction, true);
    assert.equal(res.body.results[0].status, "awaiting_action");

    const adminBanner = getNoActionAnalysisBanner("expenseAdded", res.body.results, res.body, true);
    const nonAdminBanner = getNoActionAnalysisBanner("expenseAdded", res.body.results, res.body, false);
    assert.equal(adminBanner.text, "New vendor added to Outgoings – review if expected");
    assert.equal(nonAdminBanner.text, "New vendor added to Expenses – review if expected");
  }
});

function formatTestShortDate(d) {
  const mons = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${d.getDate()}-${mons[d.getMonth()]}-${String(d.getFullYear()).slice(-2)}`;
}

function buildOngoingRetainerSeed({
  jobId,
  customerName,
  jobName,
  logDetail,
  logCategory = "Retainers",
  pastMonths = 3,
  futureMonths = 18,
  overflowAfterIndices = [1, 3],
  includeBlankChildRow = false,
  monthlyRev = 4170,
  monthlyDc = 2250,
  sheetRowNum = 40,
}) {
  const now = new Date();
  const baseYear = now.getFullYear();
  const baseMonth = now.getMonth() - (pastMonths - 1);
  const startDt = new Date(baseYear, baseMonth, 1);
  const totalPeriods = pastMonths + futureMonths;

  const invoices = [];
  const expenses = [];
  const extraFields = {};
  let rowOff = 1;

  for (let p = 0; p < totalPeriods; p++) {
    const dt = new Date(baseYear, baseMonth + p, 15);
    const sendStr = formatTestShortDate(dt);
    extraFields[`${rowOff}:0`] = customerName;
    extraFields[`${rowOff}:1`] = jobName;
    invoices.push({
      id: `inv-${jobId}-${p}`,
      client_id: "client-uuid-na-1",
      job_id: jobId,
      row_offset: rowOff,
      slot_index: 0,
      slot_order: rowOff * 3,
      invoice_ref: p < pastMonths - 1 ? `INV-${p + 1}` : "",
      amount: monthlyRev,
      send_date: sendStr,
      status: p < pastMonths - 1 ? "Paid" : "",
      is_placeholder: p >= pastMonths - 1,
    });
    rowOff++;

    if (overflowAfterIndices.includes(p)) {
      extraFields[`${rowOff}:0`] = customerName;
      extraFields[`${rowOff}:1`] = jobName;
      expenses.push({
        id: `exp-${jobId}-ov-${p}`,
        client_id: "client-uuid-na-1",
        job_id: jobId,
        row_offset: rowOff,
        slot_index: 0,
        slot_order: rowOff * 3,
        description: `Overflow contractor cost ${p}`,
        amount: 500,
        received_date: sendStr,
        status: "Paid",
      });
      rowOff++;
    }
  }

  if (includeBlankChildRow) {
    // Genuinely blank child row (no invoice AND no expense) must still fail invoice check
    extraFields[`${rowOff}:0`] = customerName;
    extraFields[`${rowOff}:1`] = jobName;
    rowOff++;
  }

  const maxChild = rowOff - 1;
  return makeBaseSupabaseSeed({
    pulse_automation_logs: [
      {
        id: `log-${jobId}`,
        client_id: "client-uuid-na-1",
        client_name: CLIENT_NAME,
        sort_seq: 1,
        timestamp_display: new Date().toISOString(),
        raw_timestamp_cell: new Date().toISOString(),
        category: logCategory,
        summary: "Retainer update",
        details: logDetail,
      },
    ],
    pulse_jobs: [
      {
        id: jobId,
        client_id: "client-uuid-na-1",
        client_name: CLIENT_NAME,
        tab_type: "confirmed",
        sheet_row_num: sheetRowNum,
        sheet_child_row_count: maxChild,
        customer_name: customerName,
        job_name: jobName,
        project_code: "",
        revenue: monthlyRev,
        direct_costs: monthlyDc,
        job_type: "Retainer",
        start_date: formatTestShortDate(startDt),
        end_date: "31-Dec-2050",
        no_end_date: true,
        status: "Confirmed",
        extra_fields: extraFields,
      },
    ],
    pulse_job_invoices: invoices,
    pulse_job_expenses: expenses,
  });
}

test("No-action analysis multi-pipe customer name + optional Parent Row + expense-only overflow child rows (Incredibble repro)", async () => {
  const logLine = "[Retainers - Confirmed] Added 18 child row(s) for Yondr | Editorial | Editorial work";
  resetOfflineHarness({
    supabaseSeed: buildOngoingRetainerSeed({
      jobId: "job-yondr-editorial",
      customerName: "Yondr | Editorial",
      jobName: "Editorial work",
      logDetail: logLine,
      pastMonths: 3,
      futureMonths: 18,
      overflowAfterIndices: [1, 3],
    }),
    sheetsBooks: makeBaseAcBook(),
  });
  invalidatePrecomputedMemoryCache();

  const sheets = await getSheetsClient();
  const { req, res } = createMockReqRes({
    method: "POST",
    sessionUser: ADMIN_USER,
    body: {
      clientName: CLIENT_NAME,
      clientSheetId: CLIENT_SHEET_ID,
      masterSheetId: MASTER_SHEET_ID,
      flagType: "retainerInvoicesCreated",
      targetLine: logLine,
    },
  });
  await handleAnalyzeNoActionFlag(req, res, sheets);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.analysisVersion, 3);
  assert.equal(res.body.overallOk, true);
  assert.equal(res.body.results.length, 1);
  assert.equal(res.body.results[0].status, "ok");
  assert.equal(res.body.results[0].clientName, "Yondr | Editorial");
  assert.equal(res.body.results[0].jobName, "Editorial work");
  const msgs = res.body.results[0].checks.map((c) => c.message).join("\n");
  assert.match(msgs, /21 found, 21 expected \(3 past\/current \+ 18 forward\) - ✓ full coverage/);
  assert.match(msgs, /✓ All 21 scheduled billing entries have invoice amounts/);
});

test("No-action analysis retainerInvoicesCreated still flags genuinely blank child row (no invoice and no expense)", async () => {
  const logLine = "[Retainers - Confirmed] Added 18 child row(s) for Yondr | Editorial | Editorial work";
  resetOfflineHarness({
    supabaseSeed: buildOngoingRetainerSeed({
      jobId: "job-yondr-blank-row",
      customerName: "Yondr | Editorial",
      jobName: "Editorial work",
      logDetail: logLine,
      pastMonths: 3,
      futureMonths: 18,
      overflowAfterIndices: [1],
      includeBlankChildRow: true,
    }),
    sheetsBooks: makeBaseAcBook(),
  });
  invalidatePrecomputedMemoryCache();

  const sheets = await getSheetsClient();
  const { req, res } = createMockReqRes({
    method: "POST",
    sessionUser: ADMIN_USER,
    body: {
      clientName: CLIENT_NAME,
      clientSheetId: CLIENT_SHEET_ID,
      masterSheetId: MASTER_SHEET_ID,
      flagType: "retainerInvoicesCreated",
      targetLine: logLine,
    },
  });
  await handleAnalyzeNoActionFlag(req, res, sheets);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.overallOk, false);
  assert.equal(res.body.results[0].status, "issue");
  const msgs = res.body.results[0].checks.map((c) => c.message).join("\n");
  assert.match(msgs, /✗ Scheduled billing entry has no invoice amount/);
});

test("No-action analysis resolves multi-pipe job names cleanly across created, deleted, and stale invoice checks", async () => {
  const createdLog = "[Retainers - Confirmed] Added 18 child row(s) for Placefirst | Oxfordshire | Nuneaton | Edinburgh";
  const deletedLog = "[Retainers - Confirmed] Trimmed 2 excess child row(s) for Placefirst | Oxfordshire | Nuneaton | Edinburgh";
  const staleLog = "[Confirmed] Stale Invoice - Row 40, Placefirst | Oxfordshire | Nuneaton | Edinburgh (Retainer), Slot 1: £4,170 - Date moved 01-Jan-27 -> 01-Feb-27";

  const seed = buildOngoingRetainerSeed({
    jobId: "job-pipe-in-jobname",
    customerName: "Placefirst",
    jobName: "Oxfordshire | Nuneaton | Edinburgh",
    logDetail: `${createdLog}\n${deletedLog}\n${staleLog}`,
    pastMonths: 3,
    futureMonths: 18,
    overflowAfterIndices: [1],
    sheetRowNum: 40,
  });
  resetOfflineHarness({ supabaseSeed: seed, sheetsBooks: makeBaseAcBook() });
  invalidatePrecomputedMemoryCache();

  const sheets = await getSheetsClient();

  for (const [flagType, targetLine] of [
    ["retainerInvoicesCreated", createdLog],
    ["retainerInvoicesDeleted", deletedLog],
  ]) {
    const { req, res } = createMockReqRes({
      method: "POST",
      sessionUser: ADMIN_USER,
      body: {
        clientName: CLIENT_NAME,
        clientSheetId: CLIENT_SHEET_ID,
        masterSheetId: MASTER_SHEET_ID,
        flagType,
        targetLine,
      },
    });
    await handleAnalyzeNoActionFlag(req, res, sheets);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.overallOk, true, `${flagType} failed: ${JSON.stringify(res.body.results)}`);
    assert.equal(res.body.results[0].clientName, "Placefirst");
    assert.equal(res.body.results[0].jobName, "Oxfordshire | Nuneaton | Edinburgh");
  }

  // Stale invoice check on multi-pipe job name
  {
    const { req, res } = createMockReqRes({
      method: "POST",
      sessionUser: ADMIN_USER,
      body: {
        clientName: CLIENT_NAME,
        clientSheetId: CLIENT_SHEET_ID,
        masterSheetId: MASTER_SHEET_ID,
        flagType: "invoiceStaleUnsentChanges",
        targetLine: staleLog,
      },
    });
    await handleAnalyzeNoActionFlag(req, res, sheets);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.overallOk, true);
    assert.equal(res.body.results[0].clientName, "Placefirst");
    assert.equal(res.body.results[0].jobName, "Oxfordshire | Nuneaton | Edinburgh");
  }
});

test("No-action analysis retainerInvoicesDeleted with pipe in customer name excludes expense-only overflow child rows", async () => {
  const logLine = "[Retainers - Confirmed] Trimmed 2 excess child row(s) for Yondr | Editorial | Editorial work";
  resetOfflineHarness({
    supabaseSeed: buildOngoingRetainerSeed({
      jobId: "job-yondr-del",
      customerName: "Yondr | Editorial",
      jobName: "Editorial work",
      logDetail: logLine,
      pastMonths: 3,
      futureMonths: 18,
      overflowAfterIndices: [0, 2],
    }),
    sheetsBooks: makeBaseAcBook(),
  });
  invalidatePrecomputedMemoryCache();

  const sheets = await getSheetsClient();
  const { req, res } = createMockReqRes({
    method: "POST",
    sessionUser: ADMIN_USER,
    body: {
      clientName: CLIENT_NAME,
      clientSheetId: CLIENT_SHEET_ID,
      masterSheetId: MASTER_SHEET_ID,
      flagType: "retainerInvoicesDeleted",
      targetLine: logLine,
    },
  });
  await handleAnalyzeNoActionFlag(req, res, sheets);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.overallOk, true);
  assert.equal(res.body.results[0].status, "ok");
  assert.equal(res.body.results[0].clientName, "Yondr | Editorial");
  assert.equal(res.body.results[0].jobName, "Editorial work");
  const msgs = res.body.results[0].checks.map((c) => c.message).join("\n");
  assert.match(msgs, /21 found, 21 expected \(3 past\/current \+ 18 forward\) - correct count/);
});

test("resolveInfoAlertClientJob and filterAnalysisResultsForAlert handle multi-pipe client/job pairs", () => {
  const resolved = resolveInfoAlertClientJob(
    { client: "Yondr", job: "Editorial | Editorial work" },
    { clientName: "Yondr | Editorial", jobName: "Editorial work" }
  );
  assert.deepEqual(resolved, { client: "Yondr | Editorial", job: "Editorial work" });

  // Unmatched names keep parsed first, falling back to result
  assert.deepEqual(
    resolveInfoAlertClientJob(
      { client: "Acme", job: "Website" },
      { clientName: "Other", jobName: "-" }
    ),
    { client: "Acme", job: "Website" }
  );

  const multiResults = [
    { clientName: "Yondr | Editorial", jobName: "Editorial" },
    { clientName: "Yondr | Editorial", jobName: "Editorial work" },
  ];
  const filteredWork = filterAnalysisResultsForAlert(
    multiResults,
    "[Retainers - Confirmed] Added 18 child row(s) for Yondr | Editorial | Editorial work"
  );
  assert.equal(filteredWork.length, 1);
  assert.equal(filteredWork[0].jobName, "Editorial work");

  const filteredShort = filterAnalysisResultsForAlert(
    multiResults,
    "[Retainers - Confirmed] Added 18 child row(s) for Yondr | Editorial | Editorial"
  );
  assert.ok(filteredShort.some((r) => r.jobName === "Editorial"));
});
