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

function makeBaseSupabaseSeed() {
  return {
    clients: [
      {
        id: "client-uuid-na-1",
        client_name: CLIENT_NAME,
        master_sheet_id: MASTER_SHEET_ID,
        client_sheet_id: CLIENT_SHEET_ID,
        automation_commander_sheet_id: AC_SHEET_ID,
        status: "Live",
        setup_mode: false,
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
    supabaseSeed: makeBaseSupabaseSeed(),
    sheetsBooks: makeBaseAcBook({
      [MASTER_SHEET_ID]: {
        AutoLog: {
          sheetId: 20,
          values: [
            ["Timestamp", "Category", "Summary", "Details"],
            [new Date().toISOString(), "CRM Download", "Copied", `${checkedDetail}\n${uncheckedDetail}\n${varRetDetail}`],
          ],
        },
      },
      [CLIENT_SHEET_ID]: {
        Pipeline: { sheetId: 21, values: pipelineRows },
        Confirmed: { sheetId: 22, values: confirmedRows },
      },
    }),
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
    supabaseSeed: makeBaseSupabaseSeed(),
    sheetsBooks: makeBaseAcBook({
      [MASTER_SHEET_ID]: {
        AutoLog: {
          sheetId: 20,
          values: [
            ["Timestamp", "Category", "Summary", "Details"],
            [new Date().toISOString(), "CRM Download", "Delete", `${deleteLogLegacy}\n${deleteLogNative}`],
          ],
        },
      },
      [CLIENT_SHEET_ID]: {
        Pipeline: { sheetId: 21, values: pipeRows },
        Confirmed: { sheetId: 22, values: confRows },
      },
    }),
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
    supabaseSeed: makeBaseSupabaseSeed(),
    sheetsBooks: makeBaseAcBook({
      [MASTER_SHEET_ID]: {
        AutoLog: {
          sheetId: 20,
          values: [
            ["Timestamp", "Category", "Summary", "Details"],
            [new Date().toISOString(), "Invoices", "Stale Invoices", `${staleActive}\n${staleResolved}`],
          ],
        },
      },
      [CLIENT_SHEET_ID]: {
        Confirmed: { sheetId: 22, values: confRows },
      },
    }),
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
    supabaseSeed: makeBaseSupabaseSeed(),
    sheetsBooks: makeBaseAcBook({
      [MASTER_SHEET_ID]: {
        AutoLog: {
          sheetId: 20,
          values: [
            ["Timestamp", "Category", "Summary", "Details"],
            [new Date().toISOString(), "Retainers", "Trimmed", delLog],
          ],
        },
      },
      [CLIENT_SHEET_ID]: {
        Confirmed: { sheetId: 22, values: [pipeRows[0]] },
        Pipeline: { sheetId: 21, values: pipeRows },
        KeyInfo: { sheetId: 23, values: Array.from({ length: 20 }, () => makeEmptyRow(10)) },
      },
    }),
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
    supabaseSeed: makeBaseSupabaseSeed(),
    sheetsBooks: makeBaseAcBook({
      [MASTER_SHEET_ID]: {
        AutoLog: {
          sheetId: 20,
          values: [
            ["Timestamp", "Category", "Summary", "Details"],
            [new Date().toISOString(), "Expenses", "Updates", `${confLog}\n${ogLog}\n${addLog}`],
          ],
        },
      },
      [CLIENT_SHEET_ID]: {
        Confirmed: { sheetId: 22, values: confRows },
        Outgoings: {
          sheetId: 21,
          values: ogRows,
          notes: {
            "15:6": "{App ID: PLACE-EXP}{Amt: 1200}{Status: Unpaid}{Rec date: 05-Aug-26}{Pay date: 28-Dec-26}",
          },
        },
      },
    }),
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
