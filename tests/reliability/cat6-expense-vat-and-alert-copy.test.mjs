import { resetOfflineHarness, createMockReqRes } from "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {
  makeSyntheticUuid,
  makeClientRowRecord,
  makeConfirmedHeaders,
  makePopulatedJobRow,
} from "./fixtures/format-v2-snapshots.mjs";

const { assignExpenseToJobDirect } = await import("../../services/relationalWorkspaceService.js");
const { handleAnalyzeAlert } = await import("../../services/triageAnalyzerService.js");
const { invalidateMasterEngineCache } = await import("../../services/masterEngineService.js");
const { invalidateClientNativeCalcCache } = await import("../../services/nativeClientCalcService.js");
const { stripRowInfo, cleanUserFacingText, sanitizeSpreadsheetTerms } = await import("../../utils/helpers.js");

const AC_SHEET_ID = "offline-ac-sheet";
const ADMIN_USER = {
  email: "admin@gothrive.uk",
  name: "Admin User",
  role: "Admin",
  isAdmin: true,
  isReadOnly: false,
  allowedClients: [],
};

test("assignExpenseToJobDirect derives vat_applicable from vatAmount (0 -> No, >0 -> Yes, negative credit note -> Yes) and respects explicit vatYesNo", async () => {
  const clientName = "Incredibble";
  const clientId = makeSyntheticUuid(8101);
  const clientSheetId = "sheet-exp-vat-client";
  const masterSheetId = "sheet-exp-vat-master";
  const jobId = makeSyntheticUuid(8201);

  const headers = makeConfirmedHeaders();
  const tabHeadersConfirmed = Object.fromEntries(headers.map((h, i) => [String(i), h]));
  const jobRow = makePopulatedJobRow(53, {
    client: "Yondr | Editorial",
    jobName: "Editorial work - Nov 2026",
    revenue: 3647.51,
    directCosts: 1876.79,
    startDate: "2026-11-01",
    endDate: "2026-11-30",
    sentDate: "2026-12-28",
  });

  const { supabase } = resetOfflineHarness({
    supabaseSeed: {
      clients: [
        {
          ...makeClientRowRecord({
            clientId,
            clientName,
            clientSheetId,
            masterSheetId,
            modes: {
              master_mode: "supabase",
              client_mode: "supabase",
              jobs_mode: "relational",
              jobs_read_mode: "relational",
              jobs_write_mode: "relational_direct",
              sheet_bridge_mode: "off",
            },
          }),
          metadata: {
            relational_jobs_state: {
              tabHeaders: {
                Confirmed: tabHeadersConfirmed,
              },
            },
          },
        },
      ],
      pulse_jobs: [
        {
          id: jobId,
          client_id: clientId,
          client_name: clientName,
          tab_type: "confirmed",
          sheet_row_num: 53,
          sheet_child_row_count: 0,
          customer_name: "Yondr | Editorial",
          job_name: "Editorial work - Nov 2026",
          job_type: "Retainer",
          status: "Confirmed",
          revenue: 3647.51,
          direct_costs: 1876.79,
          start_date: "01-Nov-26",
          end_date: "30-Nov-26",
          raw_scalars: {
            "32": 3647.51,
            "33": 1876.79,
            "35": "Retainer",
            "37": "01-Nov-26",
            "38": "30-Nov-26",
          },
          extra_fields: {},
        },
      ],
      pulse_job_invoices: [],
      pulse_job_expenses: [],
      pulse_client_tabs: [
        {
          client_id: clientId,
          tab_name: "Confirmed",
          values_grid: [headers, jobRow.vals],
        },
      ],
      pulse_client_tab_blueprints: [
        {
          client_id: clientId,
          client_name: clientName,
          tab_name: "Confirmed",
          row_count: 55,
          col_count: 107,
          base_values_grid: [headers, jobRow.vals],
        },
      ],
      pulse_master_sync_configs: [
        {
          client_id: clientId,
          master_key_info_grid: [...Array(40).fill([])],
        },
      ],
      pulse_sheet_bridge_layout_map: [],
    },
    sheetsBooks: {},
    redisOpen: true,
    controlPlaneSource: "supabase",
  });
  invalidateMasterEngineCache();
  invalidateClientNativeCalcCache();

  // 1) Zero VAT from Outgoings Inbox (vatAmount: 0, vatYesNo omitted) -> must write "No"
  const zeroVatRes = await assignExpenseToJobDirect({
    clientSheetId,
    clientName,
    masterSheetId,
    rowNum: 53,
    slotNum: 1,
    jobUuid: jobId,
    jobClient: "Yondr | Editorial",
    jobName: "Editorial work - Nov 2026",
    expenses: [
      {
        appId: "7553",
        amount: 1040,
        vatAmount: 0,
        date: "30-Nov-26",
        description: "Time For Copywriters (Bill)",
        status: "Received",
      },
    ],
  });
  assert.equal(zeroVatRes.handled, true);
  assert.equal(zeroVatRes.placed[0]?.vat, "No");
  assert.equal(zeroVatRes.placed[0]?.description, "Time For Copywriters (Bill)");
  assert.equal(zeroVatRes.placed[0]?.amount, 1040);

  // 2) Positive VAT (vatAmount: 208, vatYesNo omitted) -> must write "Yes"
  const posVatRes = await assignExpenseToJobDirect({
    clientSheetId,
    clientName,
    masterSheetId,
    rowNum: 53,
    slotNum: 2,
    jobUuid: jobId,
    jobClient: "Yondr | Editorial",
    jobName: "Editorial work - Nov 2026",
    expenses: [
      {
        appId: "7599",
        amount: 1040,
        vatAmount: 208,
        date: "30-Nov-26",
        description: "VAT Registered Supplier",
        status: "Received",
      },
    ],
  });
  assert.equal(posVatRes.handled, true);
  assert.equal(posVatRes.placed[0]?.vat, "Yes");

  // 3) Negative VAT credit note (vatAmount: -20, vatYesNo omitted) -> must write "Yes"
  const creditVatRes = await assignExpenseToJobDirect({
    clientSheetId,
    clientName,
    masterSheetId,
    rowNum: 53,
    slotNum: 3,
    jobUuid: jobId,
    jobClient: "Yondr | Editorial",
    jobName: "Editorial work - Nov 2026",
    expenses: [
      {
        appId: "7600",
        amount: -100,
        vatAmount: -20,
        date: "30-Nov-26",
        description: "Supplier Credit Note",
        status: "Received",
      },
    ],
  });
  assert.equal(creditVatRes.handled, true);
  assert.equal(creditVatRes.placed[0]?.vat, "Yes");

  // 4) Explicit vatYesNo: "No" takes precedence over vatAmount
  const explicitNoRes = await assignExpenseToJobDirect({
    clientSheetId,
    clientName,
    masterSheetId,
    rowNum: 53,
    slotNum: 1,
    createNewRow: true,
    jobUuid: jobId,
    jobClient: "Yondr | Editorial",
    jobName: "Editorial work - Nov 2026",
    expenses: [
      {
        appId: "7601",
        amount: 1000,
        vatAmount: 200,
        vatYesNo: "No",
        date: "30-Nov-26",
        description: "Explicit No Override",
        status: "Received",
      },
    ],
  });
  assert.equal(explicitNoRes.handled, true);
  assert.equal(explicitNoRes.placed[0]?.vat, "No");

  const { data: savedExps } = await supabase
    .from("pulse_job_expenses")
    .select("external_app_id, vat_applicable")
    .eq("client_id", clientId);

  const byAppId = new Map((savedExps || []).map((e) => [String(e.external_app_id), e.vat_applicable]));
  assert.equal(byAppId.get("7553"), "No");
  assert.equal(byAppId.get("7599"), "Yes");
  assert.equal(byAppId.get("7600"), "Yes");
  assert.equal(byAppId.get("7601"), "No");
});

test("handleAnalyzeAlert for Confirmed expense VAT mismatch omits Slot/Confirmed tab/Row text while preserving write directives", async () => {
  const clientName = "Incredibble";
  const clientId = makeSyntheticUuid(8301);
  const clientSheetId = "sheet-alert-vat-client";
  const masterSheetId = "sheet-alert-vat-master";

  const confHeader = Array(96).fill("");
  const confRows = [confHeader];
  for (let r = 2; r <= 53; r++) {
    const row = Array(96).fill("");
    if (r === 53) {
      row[0] = "Yondr | Editorial";
      row[1] = "Editorial work - Nov 2026";
      row[32] = 3647.51;
      row[37] = "01-Nov-26";
      row[89] = "Time For Copywriters (Bill)";
      row[90] = 1040;
      row[91] = "Yes";
      row[92] = "30-Nov-26";
      row[93] = 30;
      row[94] = "Received";
      row[95] = "7553";
    }
    confRows.push(row);
  }

  const { rawSheets } = resetOfflineHarness({
    supabaseSeed: {
      clients: [
        {
          id: clientId,
          client_name: clientName,
          master_sheet_id: masterSheetId,
          client_sheet_id: clientSheetId,
          automation_commander_sheet_id: AC_SHEET_ID,
          status: "Live",
          setup_mode: false,
          client_mode: "sheet",
          master_mode: "sheet",
          comparison_exec_mode: "grid_virtual",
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
      alert_memory: [],
    },
    sheetsBooks: {
      [AC_SHEET_ID]: {
        AlertMemory: {
          sheetId: 10,
          values: [
            [
              "FingerprintHash", "AlertType", "ClientName", "AlertSummary",
              "CachedOptionsJSON", "Status", "IgnoreReason", "FirstSeen",
              "LastSeen", "LastRechecked", "DataSnapshot", "Category",
            ],
          ],
        },
        AutoUpdates: {
          sheetId: 11,
          values: [
            ["ClientName", "MasterSheetId", "ClientSheetId", "Status", "Tier"],
            [clientName, masterSheetId, clientSheetId, "Live", ""],
          ],
        },
      },
      [clientSheetId]: {
        Confirmed: { sheetId: 20, values: confRows },
      },
    },
    redisOpen: true,
    controlPlaneSource: "supabase",
  });

  const { req, res } = createMockReqRes({
    method: "POST",
    sessionUser: ADMIN_USER,
    body: {
      automationCommanderSheetId: AC_SHEET_ID,
      alert: {
        clientName,
        clientId: clientSheetId,
        type: "expense",
        flagType: "contractorsDashboardDiscr",
        rowNumber: 12,
        data: {
          accounting: ["30-Nov-26", "Time For Copywriters (Bill)", "1040", "TFC_INC_YON_NOV26", "Subcontractors", "Received", "7553", "", "0", "1040"],
          confirmed: ["7553", "Yondr | Editorial", "Editorial work - Nov 2026", "Time For Copywriters (Bill)", "1248", "1040", "208", "30-Nov-26", "30-Dec-26", "Received", "Slot3"],
          flags: ["", "", "", "", "1", "", "", ""],
        },
      },
    },
  });

  await handleAnalyzeAlert(req, res, rawSheets);
  assert.equal(res.statusCode, 200);
  const opt1 = res.body?.options?.[0];
  assert.ok(opt1, "expected option 1");
  assert.match(opt1.title, /Editorial work - Nov 2026/);
  assert.doesNotMatch(opt1.title, /\bSlot\s*\d+\b/i);
  assert.doesNotMatch(opt1.title, /Confirmed tab/i);
  assert.doesNotMatch(opt1.title, /\bRow\s+\d+\b/i);
  assert.doesNotMatch(opt1.matchAnalysis?.reasonForChoice || "", /\bSlot\s*\d+\b/i);
  assert.doesNotMatch(opt1.recommendedActions?.[0] || "", /\bSlot\s*\d+\b|Confirmed tab/i);
  assert.ok(
    (opt1.recommendedActions || []).some((a) => /^write No to CN53$/i.test(a)),
    "machine write directive write No to CN53 must be preserved for execution"
  );
});

test("stripRowInfo and sanitizeSpreadsheetTerms remove compact and prefixed Slot/Row/tab strings cleanly", () => {
  const cachedTitle = 'Update VAT setting to match accounting for "Time For Copywriters (Bill)" in Confirmed tab Slot3 (Row 53)';
  const cleanedTitle = cleanUserFacingText(cachedTitle);
  assert.doesNotMatch(cleanedTitle, /Slot3/i);
  assert.doesNotMatch(cleanedTitle, /\bRow\s+53\b/i);
  assert.doesNotMatch(cleanedTitle, /Confirmed tab/i);
  assert.equal(
    cleanedTitle,
    'Update VAT setting to match accounting for "Time For Copywriters (Bill)" in Confirmed jobs'
  );

  assert.equal(
    cleanUserFacingText("Allocate to Editorial work (Row 53, ExpSlot1) - placeholder match"),
    "Allocate to Editorial work - placeholder match"
  );

  const deletedExpDetail = sanitizeSpreadsheetTerms(
    "Expense 7553 (Yondr - Editorial), received 30-Nov-26, £1040.00 (Confirmed row 53, expense slot3) but no longer appears"
  );
  assert.doesNotMatch(deletedExpDetail, /slot3/i);
  assert.doesNotMatch(deletedExpDetail, /row 53/i);
});
