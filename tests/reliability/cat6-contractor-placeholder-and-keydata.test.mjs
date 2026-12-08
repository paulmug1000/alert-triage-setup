import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {
  buildPureRelationalPhase9TenantFixture,
  makeSyntheticUuid,
} from "./fixtures/format-v2-snapshots.mjs";

const { isPlaceholderExpense, isPlaceholderInvoice } = await import("../../utils/helpers.js");
const { isPlaceholderExpenseId_ } = await import("../../services/nativeExpenseAutomatorService.js");
const { getCellCurrentSum_ } = await import("./helpers/legacyGridAutomatorEvaluators.mjs");
const { buildPortalKeyDataPayload } = await import("../../pages/api/portal/key-data.js");
const { invalidateSheetContextCache } = await import("../../services/masterEngineService.js");
const { invalidateClientRelationalFinancialsCache } = await import("../../services/relationalFinancialsService.js");
const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");

test("Cat6: Placeholder helpers & Outgoings automator recognize PLACE-EXP, MANUAL-EXP, and blank IDs", () => {
  assert.equal(isPlaceholderExpense("PLACE-EXP-Apr-26-Toby-1234", "Placeholder Entry", ""), true);
  assert.equal(isPlaceholderExpense("MANUAL-EXP-Apr-26-Toby-5678", "Toby Stickland", ""), true);
  assert.equal(isPlaceholderExpense("", "Manual forecast", ""), true);
  assert.equal(isPlaceholderExpense("e6ab6d1b-fa10-4068-b5ee-9acad5fcd0cb", "Toby Stickland (Whole Supp)", "Paid"), false);

  assert.equal(isPlaceholderInvoice("", ""), true);
  assert.equal(isPlaceholderInvoice("PLACE-INV-Apr26-1234", ""), true);
  assert.equal(isPlaceholderInvoice("INV-1001", "Sent"), false);

  assert.equal(isPlaceholderExpenseId_("MANUAL-EXP-Oct-26-SaloC-6611"), true);
  assert.equal(isPlaceholderExpenseId_("PLACE-EXP-Oct-26-SaloC-1122"), true);
  assert.equal(isPlaceholderExpenseId_("e6ab6d1b-fa10-4068-b5ee-9acad5fcd0cb"), false);

  const mixedNote = [
    "{App ID: xero-bill-1}{Amt: 500.00}{Status: Paid}{Rec date: 5-May-26}{Pay date: 10-May-26}{Description: Freelancer (Work)}",
    "{App ID: MANUAL-EXP-May-26-Freel-1234}{Amt: 250.00}{Status: }{Rec date: 5-May-26}{Pay date: 28-May-26}{Description: Freelancer estimate}",
    "{App ID: PLACE-EXP-May-26-Freel-5678}{Amt: 100.00}{Status: }{Rec date: 5-May-26}{Pay date: 28-May-26}{Description: Placeholder Entry}",
  ].join("\n");
  assert.equal(getCellCurrentSum_(mixedNote), 500, "getCellCurrentSum_ must exclude both MANUAL-EXP and PLACE-EXP");
});

test("Cat6: buildPortalKeyDataPayload populates contractor monthlyBlocks & lockedCells even in Cell values mode", async () => {
  invalidateSheetContextCache();
  invalidateClientRelationalFinancialsCache();
  invalidateTenantKeyInfoCache();

  const fixture = buildPureRelationalPhase9TenantFixture({ includeTabHeaders: false });
  const tki = fixture.tables.tenant_key_info[0];
  tki.cashflow_contractors_method = "Cell values";
  if (fixture.tables.pulse_financial_configs?.[0]?.client_key_info_grid?.[19]) {
    fixture.tables.pulse_financial_configs[0].client_key_info_grid[19][1] = "Cell values";
  }

  const syncedBillNote = "{App ID: xero-bill-9001}{Amt: 400}{Status: Paid}{Rec date: 5-Apr-25}{Pay date: 28-Apr-25}{Description: Contractor (Synced work)}";
  const paidPlaceholderNote = "{App ID: PLACE-EXP-May-25-Contr-1111}{Amt: 300}{Status: Paid}{Rec date: 5-May-25}{Pay date: 28-May-25}{Description: Placeholder Entry}";
  const unpaidPlaceholderNote = "{App ID: PLACE-EXP-Jun-25-Contr-2222}{Amt: 250}{Status: }{Rec date: 5-Jun-25}{Pay date: 28-Jun-25}{Description: Placeholder Entry}";

  let contractorItem = fixture.tables.pulse_outgoing_items.find(
    (it) => Number(it.sheet_row_num) >= 13 && Number(it.sheet_row_num) <= 110 && it.name
  );
  if (!contractorItem) {
    contractorItem = {
      id: makeSyntheticUuid(9821),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      section: "contractor",
      sort_order: 14,
      sheet_row_num: 14,
      name: "Test Contractor",
      vat_applicable: "Yes",
      invoice_timing: "Curr",
      payment_timing: "Curr",
      delivery_pct: 1,
      is_hidden: false,
      is_system_row: false,
      monthly_amounts: { "6": 400, "7": 300, "8": 250 },
      monthly_ym_amounts: { "2025-04": 400, "2025-05": 300, "2025-06": 250 },
      fy_totals: {},
      raw_scalars: { "0": "Test Contractor", "1": "Yes", "2": "Curr", "3": "Curr", "4": "100%" },
      custom_formulas: {},
      cell_notes: {
        "6": syncedBillNote,
        "7": paidPlaceholderNote,
        "8": unpaidPlaceholderNote,
      },
      field_formulas: {},
      field_notes: {},
    };
    fixture.tables.pulse_outgoing_items.push(contractorItem);
  } else {
    contractorItem.cell_notes = {
      ...(contractorItem.cell_notes || {}),
      "6": syncedBillNote,
      "7": paidPlaceholderNote,
      "8": unpaidPlaceholderNote,
    };
    contractorItem.monthly_amounts = {
      ...(contractorItem.monthly_amounts || {}),
      "6": 400,
      "7": 300,
      "8": 250,
    };
    contractorItem.monthly_ym_amounts = {
      ...(contractorItem.monthly_ym_amounts || {}),
      "2025-04": 400,
      "2025-05": 300,
      "2025-06": 250,
    };
  }

  fixture.tables.pulse_contractor_entries.push(
    {
      id: makeSyntheticUuid(9822),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      outgoing_item_id: contractorItem.id,
      accounting_direct_cost_id: null,
      entry_type: "bill",
      sheet_row_num: contractorItem.sheet_row_num,
      sheet_col_idx: 6,
      fy_index: 0,
      month_index: 0,
      period_ym: "2025-04",
      block_order: 0,
      external_app_id: "xero-bill-9001",
      amount: 400,
      status: "Paid",
      received_date: "5-Apr-25",
      payment_date: "28-Apr-25",
      description: "Contractor (Synced work)",
      is_placeholder: false,
      raw_block: syncedBillNote,
      custom_formula: "",
    },
    {
      id: makeSyntheticUuid(9823),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      outgoing_item_id: contractorItem.id,
      accounting_direct_cost_id: null,
      entry_type: "placeholder",
      sheet_row_num: contractorItem.sheet_row_num,
      sheet_col_idx: 7,
      fy_index: 0,
      month_index: 1,
      period_ym: "2025-05",
      block_order: 0,
      external_app_id: "PLACE-EXP-May-25-Contr-1111",
      amount: 300,
      status: "Paid",
      received_date: "5-May-25",
      payment_date: "28-May-25",
      description: "Placeholder Entry",
      is_placeholder: true,
      raw_block: paidPlaceholderNote,
      custom_formula: "",
    },
    {
      id: makeSyntheticUuid(9824),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      outgoing_item_id: contractorItem.id,
      accounting_direct_cost_id: null,
      entry_type: "placeholder",
      sheet_row_num: contractorItem.sheet_row_num,
      sheet_col_idx: 8,
      fy_index: 0,
      month_index: 2,
      period_ym: "2025-06",
      block_order: 0,
      external_app_id: "PLACE-EXP-Jun-25-Contr-2222",
      amount: 250,
      status: "",
      received_date: "5-Jun-25",
      payment_date: "28-Jun-25",
      description: "Placeholder Entry",
      is_placeholder: true,
      raw_block: unpaidPlaceholderNote,
      custom_formula: "",
    }
  );

  const { rawSheets } = resetOfflineHarness({
    supabaseSeed: fixture.tables,
    supabaseOptions: { strictSchema: true },
  });
  rawSheets.__failNext({ method: "*", error: new Error("FATAL: Google Sheets called during pure_relational test") });

  const payload = await buildPortalKeyDataPayload({
    sheets: rawSheets,
    clientSheetId: fixture.clientSheetId,
    clientName: fixture.clientName,
    initialReconSheetId: fixture.reconSheetId,
    _forceInputsReadMode: "relational",
    _forceFinancialsReadMode: "relational",
    _forceReconReadMode: "relational",
  });

  assert.equal(payload.outgoings.isNotesMode, false);
  assert.equal(payload.outgoings.contractorTransactions.length, 0, "Cell values mode must keep contractorTransactions empty");

  const c = payload.outgoings.contractors.find((x) => x.rowNumber === contractorItem.sheet_row_num);
  assert.ok(c, "Contractor row must be returned");
  assert.equal(c.monthlyBlocks[1][0].length, 1, "Month 0 (synced bill) must populate monthlyBlocks");
  assert.equal(c.monthlyBlocks[1][0][0].appId, "xero-bill-9001");
  assert.equal(c.monthlyBlocks[1][1].length, 1, "Month 1 (paid placeholder) must populate monthlyBlocks");
  assert.equal(c.monthlyBlocks[1][2].length, 1, "Month 2 (unpaid placeholder) must populate monthlyBlocks");

  assert.equal(c.lockedCells[1][0], true, "Synced bill cell must be locked");
  assert.equal(c.lockedCells[1][1], true, "Paid placeholder cell must be locked");
  assert.equal(c.lockedCells[1][2], false, "Unpaid placeholder cell must be unlocked");
});
