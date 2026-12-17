import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {
  buildPureRelationalPhase9TenantFixture,
  makeSyntheticUuid,
} from "./fixtures/format-v2-snapshots.mjs";

const { invalidateSheetContextCache } = await import("../../services/masterEngineService.js");
const { invalidateClientRelationalFinancialsCache } = await import("../../services/relationalFinancialsService.js");
const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");
const { invalidateMasterEngineCache } = await import("../../services/masterEngineCore.js");
const { invalidateClientNativeMasterCompCache } = await import("../../services/nativeMasterComparisonService.js");
const { invalidateClientRelationalMasterCache } = await import("../../services/relationalMasterService.js");
const { memoryCache } = await import("../../services/cacheService.js");

const {
  reconcileAndPersistJobSlotsDirect_,
  verifyInvoiceSlotDirect,
  verifyExpenseInPulseDirect,
  updateInvoiceSlotDirect,
  updateExpenseSlotDirect,
  assignInvoiceToJobDirect,
  assignExpenseToJobDirect,
  moveInvoiceToJobDirect,
  batchAssignOrUnassignJobItemsDirect,
  moveAccountingItemToJobDirect,
} = await import("../../services/relationalWorkspaceService.js");
const { handleVerifyInvoiceSlot } = await import("../../services/workspacesItemsService.js");
const { formatVariableRetainerTag } = await import("../../utils/helpers.js");

function excelSerialUtc(year, month1, day = 1) {
  return Math.round((Date.UTC(year, month1 - 1, day) - Date.UTC(1899, 11, 30)) / 86400000);
}

function buildCanonicalOutgoingsHeaderRow0() {
  const row0 = { "0": "Category", "1": "VAT", "2": "Inv", "3": "Pay", "4": "Del%", "5": "COGS" };
  for (let m = 0; m < 36; m++) {
    const col = m < 12 ? 6 + m : m < 24 ? 21 + (m - 12) : 36 + (m - 24);
    row0[String(col)] = excelSerialUtc(2025, 4 + m, 1);
  }
  return row0;
}

function makeStrictHarness(fixture) {
  invalidateSheetContextCache();
  invalidateClientRelationalFinancialsCache();
  invalidateTenantKeyInfoCache();
  invalidateMasterEngineCache();
  invalidateClientNativeMasterCompCache();
  invalidateClientRelationalMasterCache();
  if (typeof memoryCache?.clear === "function") memoryCache.clear();

  return resetOfflineHarness({
    supabaseSeed: fixture.tables,
    supabaseOptions: { strictSchema: true },
    sheetsOptions: { emulateUserEnteredCoercion: true },
  });
}

test("Cat12.1 (Items C3, H1, H2, H3, H4, H7, H9, M2, M3, L3, L6): invoice assignment, partial update preservation, triage priority, split tranches, ghost-note delete, VarRet draft/£0 fee, and FK rules", async () => {
  const f = buildPureRelationalPhase9TenantFixture();
  f.tables.pulse_master_sync_configs = [
    {
      client_id: f.clientId,
      client_name: f.clientName,
      inv_app_list_meta: {
        headerRows: [["", "", "", "", "", "strippre"]],
      },
      master_key_info_grid: [["", ""], [], [], Array(17).fill("")],
    },
  ];
  f.tables.pulse_master_sync_configs[0].master_key_info_grid[3][16] = "Xero";

  const accInv1Id = makeSyntheticUuid(91201);
  f.tables.accounting_invoices = [
    {
      id: accInv1Id,
      client_id: f.clientId,
      client_name: f.clientName,
      record_kind: "invoice",
      external_id: "xero-inv-9100",
      invoice_number: "PRE-9100",
      contact_name: "Alpha Ltd",
      reference: "Manual Match Job",
      description: "Matched via strippre",
      invoice_type: "ACCREC",
      issue_date: "10-Nov-26",
      due_date: "10-Nov-26",
      status: "AUTHORISED",
      sub_total: 1000,
      tax_total: 200,
      total: 1200,
      currency_code: "GBP",
      currency_rate: 1,
      recharged_amount: 0,
      line_items: [],
    },
  ];

  // Job A: Fixed Project with manual placeholder at slot 0 & occupied real slot 1 (for C3, H1, H2, H3, H9, M2)
  const jobAId = f.jobConfId;
  f.tables.pulse_job_invoices = [
    {
      id: makeSyntheticUuid(91210),
      client_id: f.clientId,
      client_name: f.clientName,
      job_id: jobAId,
      row_offset: 0,
      slot_index: 0,
      slot_order: 0,
      amount: 1000,
      invoice_ref: "",
      send_date: "10-Nov-26",
      days_to_pay: 30,
      status: "",
      of_which_recharged: 0,
      cost_month: "",
      is_placeholder: true,
      raw_cells: {},
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
    {
      id: makeSyntheticUuid(91211),
      client_id: f.clientId,
      client_name: f.clientName,
      job_id: jobAId,
      row_offset: 0,
      slot_index: 1,
      slot_order: 1,
      amount: 4000,
      invoice_ref: "INV-9002",
      send_date: "15-Nov-26",
      days_to_pay: 30,
      status: "Sent",
      of_which_recharged: 0,
      cost_month: "",
      is_placeholder: false,
      raw_cells: {},
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
  ];

  // Job B & C: Split / part-paid invoice with 2 tranches sharing invoice_ref "SPLIT-77" (for H7, H4, L3)
  const jobBId = makeSyntheticUuid(91220);
  const jobCId = makeSyntheticUuid(91221);
  const splitBId = makeSyntheticUuid(91222);
  const splitCId = makeSyntheticUuid(91223);
  f.tables.pulse_jobs.push(
    {
      ...f.tables.pulse_jobs[0],
      id: jobBId,
      sort_order: 4,
      sheet_row_num: 4,
      customer_name: "Split Client B",
      job_name: "Split Tranche B",
      project_code: "SPL-B",
      revenue: 500,
      raw_scalars: {},
      extra_fields: {},
      cell_notes: {},
      field_notes: {},
    },
    {
      ...f.tables.pulse_jobs[0],
      id: jobCId,
      sort_order: 5,
      sheet_row_num: 5,
      customer_name: "Split Client C",
      job_name: "Split Tranche C",
      project_code: "SPL-C",
      revenue: 500,
      raw_scalars: {},
      extra_fields: {},
      cell_notes: {},
      field_notes: {},
    }
  );
  f.tables.pulse_job_invoices.push(
    {
      id: splitBId,
      client_id: f.clientId,
      client_name: f.clientName,
      job_id: jobBId,
      row_offset: 0,
      slot_index: 0,
      slot_order: 0,
      amount: 500,
      invoice_ref: "SPLIT-77",
      send_date: "01-Nov-26",
      days_to_pay: 30,
      status: "Part-paid",
      of_which_recharged: 0,
      cost_month: "",
      is_placeholder: false,
      raw_cells: {},
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
    {
      id: splitCId,
      client_id: f.clientId,
      client_name: f.clientName,
      job_id: jobCId,
      row_offset: 0,
      slot_index: 0,
      slot_order: 0,
      amount: 500,
      invoice_ref: "SPLIT-77",
      send_date: "10-Nov-26",
      days_to_pay: 15,
      status: "Sent",
      of_which_recharged: 250,
      cost_month: "Nov 26",
      is_placeholder: false,
      raw_cells: {},
      custom_formulas: {},
      cell_notes: { "0": "Ghost risk note" },
      field_formulas: {},
      field_notes: { amount: "Ghost risk note" },
    }
  );

  // Job D: Variable Retainer JobCosting job (for M3)
  const varRetJcId = makeSyntheticUuid(91230);
  const varTagJc = formatVariableRetainerTag({ seriesName: "Editorial", billableMode: "split" });
  f.tables.pulse_jobs.push({
    ...f.tables.pulse_jobs[0],
    id: varRetJcId,
    sort_order: 6,
    sheet_row_num: 6,
    customer_name: "VarRet JC Client",
    job_name: "Editorial - Nov 2026",
    project_code: "VR-JC",
    uneven_split: varTagJc,
    job_type: "Retainer",
    revenue: 1200,
    direct_costs: 0,
    is_job_costing: true,
    jc_job_revenue: 1200,
    raw_scalars: {
      "0": "VarRet JC Client",
      "1": "Editorial - Nov 2026",
      "2": "VR-JC",
      "8": 1200,
      "30": varTagJc,
      "32": 1200,
      "34": "Yes",
      "35": "Retainer",
      "36": "1-Nov-2026",
      "37": "30-Nov-2026",
      "5": "1-Nov-2026",
      "6": "30-Nov-2026",
    },
    custom_formulas: { "0:32": '=if(I6=0,"",I6)' },
    extra_fields: {},
    cell_notes: {},
    field_notes: {},
  });

  const h = makeStrictHarness(f);
  h.rawSheets.__failNext({ method: "*", error: new Error("FATAL: Sheets called in Cat12") });

  // 1. C3 + H1 + H3 + H9 + M2: assign from Triage WITHOUT keepManualPlaceholders,
  // passing sentDate===dueDate (0 daysToPay), omitted send_date fallback check on 2nd item, and `ref` fallback
  const assignRes = await assignInvoiceToJobDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    rowNum: 3,
    slotNum: 2, // Triage hint pointing to occupied slot 2 should be overridden by H3 Priority 1 manual placeholder at slot 1!
    explicitSlotSelection: true,
    fromTriage: true,
    jobUuid: jobAId,
    invoices: [
      {
        amount: 1000,
        ref: "9100", // H2 inv.ref fallback + H9 strippre matches "PRE-9100"!
        sentDate: "10-Nov-26",
        dueDate: "10-Nov-26", // H1: 0 days to pay (due on receipt)!
        daysToPay: 30,
        status: "Sent",
        ofWhichRechgd: "£250.50", // H2 currency strip
        costMonth: "Nov 26",
      },
      {
        amount: 250,
        invoiceNo: "INV-9101",
        sentDate: "12-Nov-26",
        dueDate: "27-Nov-26",
        status: "Draft",
      },
    ],
  });
  assert.equal(assignRes.handled, true);
  assert.equal(assignRes.targetRowNum, 3, "M2: targetRowNum reflects FIRST placed item (Row 3), not spilled last item");
  assert.equal(assignRes.targetSlotNum, 1, "C3 + H3: manual placeholder at Slot 1 consumed even with fromTriage=true");
  assert.equal(assignRes.placed[0].daysToPay, 0, "H1: dueDate === sentDate computes 0 daysToPay");
  assert.equal(assignRes.placed[0].invoiceNo, "9100", "H2: inv.ref fallback honored");
  assert.equal(assignRes.placed[0].ofWhichRechgd, 250.5, "H2: formatted currency stripped cleanly");
  assert.equal(assignRes.placed[1].amount, 250, "M2: full placed shape includes amount");

  const dbInvsAfterAssign = h.supabase.__getRows("pulse_job_invoices").filter((i) => i.job_id === jobAId);
  const inv9100 = dbInvsAfterAssign.find((i) => i.invoice_ref === "9100");
  assert.ok(inv9100, "9100 persisted on Job A");
  assert.equal(inv9100.days_to_pay, 0, "H1: 0 days persisted in SQL");
  assert.equal(inv9100.of_which_recharged, 250.5, "H2: recharged split persisted");
  assert.equal(inv9100.accounting_invoice_id, accInv1Id, "H9: FK resolved via InvAppList!F1 strippre rule");
  assert.equal(
    dbInvsAfterAssign.filter((i) => i.is_placeholder && Math.abs(Number(i.amount) - 1000) < 0.01).length,
    0,
    "C3: original manual £1000 placeholder consumed cleanly (no duplicate left behind)"
  );

  // 2. H2 partial update: omitting ofWhichRechgd & costMonth preserves 250.5 & "Nov 26", and omitting sentDate? (sendDate passed cleanly)
  const partialUpd = await updateInvoiceSlotDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    targetTab: "Confirmed",
    jobUuid: jobAId,
    invoiceUuid: inv9100.id,
    invoice: {
      amount: "£1,000.00",
      invoiceNo: "9100",
      sentDate: "10-Nov-26",
      daysToPay: 14,
      status: "Paid",
    },
  });
  assert.equal(partialUpd.handled, true);
  const inv9100AfterPartial = h.supabase.__getRows("pulse_job_invoices").find((i) => i.id === inv9100.id);
  assert.equal(inv9100AfterPartial.amount, 1000, "H2: £1,000.00 parsed cleanly");
  assert.equal(inv9100AfterPartial.of_which_recharged, 250.5, "H2: omitted of_which_recharged preserved");
  assert.equal(inv9100AfterPartial.cost_month, inv9100.cost_month, "H2: omitted cost_month preserved");
  assert.notEqual(String(inv9100AfterPartial.cost_month || ""), "", "H2: preserved cost_month is non-empty");

  // 3. H7 + H4 + L3: updateInvoiceSlotDirect with invoiceRef="SPLIT-77" and rowNum=5 targets tranche C (not tranche B),
  // clears its cell note without leaving a £0 ghost row, and returns invoiceUuid === splitCId
  const delSplitC = await updateInvoiceSlotDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    targetTab: "Confirmed",
    rowNum: 5,
    slotNum: 1,
    invoiceRef: "SPLIT-77",
    deleteSlot: true,
  });
  assert.equal(delSplitC.handled, true);
  assert.equal(delSplitC.jobUuid, jobCId, "H7: matched tranche C on Row 5 instead of tranche B on Row 4");
  assert.equal(delSplitC.invoiceUuid, splitCId, "L3: returned deleted invoiceUuid from refMatchOverride");
  const jobCInvsAfterDel = h.supabase.__getRows("pulse_job_invoices").filter((i) => i.job_id === jobCId);
  assert.equal(
    jobCInvsAfterDel.filter((i) => Number(i.amount) === 0 || Object.keys(i.cell_notes || {}).length > 0).length,
    0,
    "H4: deleting slot with cell note clears note and leaves ZERO £0 ghost invoice rows on Job C"
  );
  assert.equal(
    h.supabase.__getRows("pulse_job_invoices").filter((i) => i.job_id === jobBId).length,
    1,
    "H7: tranche B on Row 4 untouched"
  );

  // 4. M3: Variable Retainer JobCosting includes Draft invoice & handles realFeeTotal === 0 (100% recharged)
  const varRetAssign = await assignInvoiceToJobDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    rowNum: 6,
    slotNum: 1,
    explicitSlotSelection: true,
    invoice: {
      amount: 400,
      invoiceNo: "INV-VR-DRAFT",
      sentDate: "20-Nov-26",
      dueDate: "20-Dec-26",
      status: "Draft",
      ofWhichRechgd: 400, // 100% recharged -> net fee is £0!
      costMonth: "Nov 26",
    },
  });
  assert.equal(varRetAssign.handled, true);
  assert.equal(varRetAssign.updatedRevenue, 0, "M3: Draft + 100% recharged updates Variable Retainer revenue to 0");
  const varRetJobAfter = h.supabase.__getRows("pulse_jobs").find((j) => j.id === varRetJcId);
  assert.equal(varRetJobAfter.revenue, 0, "M3: Variable Retainer JobCosting revenue saved as 0");
  assert.equal(
    varRetJobAfter.custom_formulas?.["0:32"],
    undefined,
    "M3: Phase 1 direct unified AG write replaces legacy =if(I6=0,\"\",I6) mirror"
  );
  assert.equal(h.rawSheets.__calls.length, 0, "Zero Sheets API calls");
});

test("Cat12.2 (Items H3, H4, H5, H6, M1, M4, M6, M7, L1, L2): expenses createNewRow batch spill, blank status, VarRet blank-ID guard, deletedSlotAppId snapshot, move note clear, and verify readers", async () => {
  const f = buildPureRelationalPhase9TenantFixture();
  f.tables.pulse_nb_to_find[0].outgoings_rollups = {
    rowCount: 305,
    rows: { "0": buildCanonicalOutgoingsHeaderRow0() },
  };
  const jobId = f.jobConfId;
  // Variable Retainer Confirmed Job for M4 + expense H5 snapshot
  const varExpJobId = makeSyntheticUuid(91240);
  const slotlessJobId = makeSyntheticUuid(91241);
  const moveSrcId = makeSyntheticUuid(91242);
  const moveTgtId = makeSyntheticUuid(91243);
  const varExpTag = formatVariableRetainerTag({ seriesName: "Retainer Series", billableMode: "split" });
  f.tables.pulse_jobs.push(
    {
      ...f.tables.pulse_jobs[0],
      id: varExpJobId,
      sort_order: 4,
      sheet_row_num: 4,
      customer_name: "VarRet Exp Client",
      job_name: "Retainer - Nov 2026",
      project_code: "VRE-1",
      uneven_split: varExpTag,
      job_type: "Retainer",
      revenue: 2000,
      direct_costs: 200,
      raw_scalars: { "30": varExpTag },
      extra_fields: {},
      cell_notes: {},
      field_notes: {},
    },
    {
      ...f.tables.pulse_jobs[0],
      id: slotlessJobId,
      sort_order: 5,
      sheet_row_num: null,
      customer_name: "Slotless Client",
      job_name: "Slotless Phase 8 Job",
      project_code: "SL-1",
      revenue: 900,
      raw_scalars: {},
      extra_fields: {},
      cell_notes: {},
      field_notes: {},
    },
    {
      ...f.tables.pulse_jobs[0],
      id: moveSrcId,
      sort_order: 6,
      sheet_row_num: 6,
      customer_name: "Move Src Client",
      job_name: "Move Src Job",
      project_code: "MV-SRC",
      revenue: 1500,
      raw_scalars: {},
      extra_fields: {},
      cell_notes: {},
      field_notes: {},
    },
    {
      ...f.tables.pulse_jobs[0],
      id: moveTgtId,
      sort_order: 7,
      sheet_row_num: 7,
      customer_name: "Move Tgt Client",
      job_name: "Move Tgt Job",
      project_code: "MV-TGT",
      revenue: 1500,
      raw_scalars: {},
      extra_fields: {},
      cell_notes: {},
      field_notes: {},
    }
  );
  f.tables.pulse_job_expenses = [
    {
      id: makeSyntheticUuid(91250),
      client_id: f.clientId,
      client_name: f.clientName,
      job_id: jobId,
      row_offset: 0,
      slot_index: 0,
      slot_order: 0,
      description: "Existing Contractor",
      amount: 300,
      vat_applicable: "No",
      received_date: "05-Nov-26",
      days_to_pay: 30,
      status: "Received",
      external_app_id: "EXP-SNAP-1",
      is_placeholder: false,
      raw_cells: {},
      custom_formulas: {},
      cell_notes: { "0": "Expense slot note" },
      field_formulas: {},
      field_notes: { description: "Expense slot note" },
    },
    {
      id: makeSyntheticUuid(91258),
      client_id: f.clientId,
      client_name: f.clientName,
      job_id: jobId,
      row_offset: 0,
      slot_index: 1,
      slot_order: 1,
      description: "Existing Slot 2",
      amount: 150,
      vat_applicable: "No",
      received_date: "06-Nov-26",
      days_to_pay: 30,
      status: "Received",
      external_app_id: "EXP-SNAP-2",
      is_placeholder: false,
      raw_cells: {},
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
    {
      id: makeSyntheticUuid(91259),
      client_id: f.clientId,
      client_name: f.clientName,
      job_id: jobId,
      row_offset: 0,
      slot_index: 2,
      slot_order: 2,
      description: "Existing Slot 3",
      amount: 150,
      vat_applicable: "No",
      received_date: "07-Nov-26",
      days_to_pay: 30,
      status: "Received",
      external_app_id: "EXP-SNAP-3",
      is_placeholder: false,
      raw_cells: {},
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
    // M4: blank-ID Paid expense on VarRet must NOT bump direct_costs (realBillsTotal skips blank-ID even if Paid)
    {
      id: makeSyntheticUuid(91251),
      client_id: f.clientId,
      client_name: f.clientName,
      job_id: varExpJobId,
      row_offset: 0,
      slot_index: 0,
      slot_order: 0,
      description: "Manual budget row",
      amount: 500,
      vat_applicable: "No",
      received_date: "05-Nov-26",
      days_to_pay: 30,
      status: "Paid",
      external_app_id: "",
      is_placeholder: true,
      raw_cells: {},
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
    {
      id: makeSyntheticUuid(91252),
      client_id: f.clientId,
      client_name: f.clientName,
      job_id: slotlessJobId,
      row_offset: 0,
      slot_index: 0,
      slot_order: 0,
      description: "Slotless Exp",
      amount: 150,
      vat_applicable: "No",
      received_date: "08-Nov-26",
      days_to_pay: 30,
      status: "Paid",
      external_app_id: "EXP-SLOTLESS",
      is_placeholder: false,
      raw_cells: {},
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
  ];
  f.tables.pulse_job_invoices.push({
    id: makeSyntheticUuid(91253),
    client_id: f.clientId,
    client_name: f.clientName,
    job_id: moveSrcId,
    row_offset: 0,
    slot_index: 0,
    slot_order: 0,
    amount: 1500,
    invoice_ref: "INV-MV-1",
    send_date: "01-Nov-26",
    days_to_pay: 30,
    status: "Sent",
    of_which_recharged: 0,
    cost_month: "",
    is_placeholder: false,
    raw_cells: {},
    custom_formulas: {},
    cell_notes: { "0": "Moving inv note" },
    field_formulas: {},
    field_notes: { amount: "Moving inv note" },
  });

  // Outgoings item with note ONLY in field_notes (M6) and reordered/case-varied tags
  f.tables.pulse_outgoing_items.push({
    id: makeSyntheticUuid(91260),
    client_id: f.clientId,
    client_name: f.clientName,
    section: "contractor",
    sort_order: 25,
    sheet_row_num: 25,
    name: "Jane Freelancer",
    vat_applicable: "No",
    invoice_timing: "Curr",
    payment_timing: "Curr",
    delivery_pct: 0,
    is_hidden: false,
    is_system_row: false,
    monthly_amounts: {},
    monthly_ym_amounts: { "2026-11": 450 },
    fy_totals: {},
    raw_scalars: { "0": "Jane Freelancer", "1": "No" },
    custom_formulas: {},
    cell_notes: {}, // empty on purpose to test field_notes scan (M6)
    field_formulas: {},
    field_notes: {
      "2026-11": "{Description: Nov sprint} {app id: EXP-FN-ONLY}{Status: Paid}{Amt: £450.00}{Rec date: 10-Nov-26}{Pay date: 20-Nov-26}",
    },
  });

  const h = makeStrictHarness(f);
  h.rawSheets.__failNext({ method: "*", error: new Error("FATAL: Sheets called in Cat12") });

  // 1. M1 + H6: assignExpenseToJobDirect with createNewRow: true and 4 expenses fills slots 1,2,3 on child row 1 and spills 4th onto child row 2;
  // blank status remains "" and "placeholder" status blanks to ""
  const batchExp = await assignExpenseToJobDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    jobUuid: jobId,
    createNewRow: true,
    expenses: [
      { description: "Item 1", contactName: "Vendor A", amount: 100, vatAmount: 0, date: "10-Nov-26", status: "", appId: "EXP-B1" },
      { description: "Item 2", contactName: "Vendor B", amount: 100, vatAmount: 0, date: "11-Nov-26", status: "placeholder", appId: "EXP-B2" },
      { description: "Item 3", contactName: "Vendor C", amount: 100, vatAmount: 0, date: "12-Nov-26", status: "Paid", appId: "EXP-B3" },
      { description: "Item 4", contactName: "Vendor D", amount: 100, vatAmount: 0, date: "13-Nov-26", status: "Sent", appId: "EXP-B4" },
    ],
  });
  assert.equal(batchExp.handled, true);
  assert.equal(batchExp.placed.length, 4);
  assert.equal(batchExp.placed[0].status, "", "H6: blank status stayed empty string");
  assert.equal(batchExp.placed[1].status, "", "H6: 'placeholder' status converted to empty string");
  assert.equal(batchExp.placed[2].rowNum, batchExp.placed[0].rowNum, "M1: items 1..3 landed sequentially on same child row");
  assert.equal(batchExp.placed[2].slotNum, 3, "M1: item 3 landed in slot 3 on first new row");
  assert.equal(batchExp.placed[3].rowNum, batchExp.placed[0].rowNum + 1, "M1: 4th item spilled to second new child row");
  assert.equal(batchExp.placed[3].slotNum, 1, "M1: 4th item landed in slot 1 on second child row");

  // 2. M4: assigning a blank-ID expense to Variable Retainer does NOT bump direct_costs (curDC=200 < 500 blank-ID row)
  const varRetExpRes = await assignExpenseToJobDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    jobUuid: varExpJobId,
    rowNum: 4,
    slotNum: 2,
    expenses: [
      { description: "Placeholder line", amount: 100, vatAmount: 0, date: "15-Nov-26", status: "Paid", appId: "" },
    ],
  });
  assert.equal(varRetExpRes.handled, true);
  assert.equal(varRetExpRes.updatedDirectCosts, undefined, "M4: blank-ID Paid expense did not bump Variable Retainer direct_costs");

  // 3. H5 + H4: updateExpenseSlotDirect WITHOUT expenseUuid resolves rowNum+slotNum, still returns deletedSlotAppId="EXP-SNAP-1",
  // and clears cell note leaving zero ghost £0 expense rows
  const clearExpRes = await updateExpenseSlotDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    targetTab: "Confirmed",
    rowNum: 3,
    slotNum: 1,
    deleteSlot: true,
  });
  assert.equal(clearExpRes.handled, true);
  assert.equal(clearExpRes.deletedSlotAppId, "EXP-SNAP-1", "H5: deletedSlotAppId populated even when expenseUuid omitted");
  const snapStillPresent = h.supabase.__getRows("pulse_job_expenses").filter(
    (e) => e.job_id === jobId && e.row_offset === 0 && e.slot_index === 0 && Number(e.amount) === 0
  );
  assert.equal(snapStillPresent.length, 0, "H4: zero ghost £0 expense rows left when slot with note cleared");

  // 4. H4 + L1: moveInvoiceToJobDirect to slotless target clears source slot note (no ghost on source) and returns targetRowNum: null
  const mvRes = await moveInvoiceToJobDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    tabName: "Confirmed",
    sourceJobUuid: moveSrcId,
    sourceRowNum: 6,
    sourceSlotNum: 1,
    targetJobUuid: slotlessJobId,
    targetSlotNum: 1,
    invoice: { invoiceNo: "INV-MV-1", amount: 1500, sentDate: "01-Nov-26", daysToPay: 30, status: "Sent" },
  });
  assert.equal(mvRes.handled, true);
  assert.equal(mvRes.targetRowNum, null, "L1: slotless target returns targetRowNum: null (not 0 or negative)");
  const moveSrcInvsAfter = h.supabase.__getRows("pulse_job_invoices").filter((i) => i.job_id === moveSrcId);
  assert.equal(
    moveSrcInvsAfter.filter((i) => Number(i.amount) === 0 || Object.keys(i.cell_notes || {}).length > 0).length,
    0,
    "H4: source slot note cleared so zero ghost £0 rows or leftover notes remain on source job"
  );
  assert.ok(
    moveSrcInvsAfter.every((i) => i.is_placeholder && String(i.invoice_ref || "").startsWith("PLACE-INV-")),
    "H4: only clean auto-placeholders remain on source job after move"
  );

  // 5. M6 + M7: verifyExpenseInPulseDirect finds field_notes Outgoings entry and returns liveRowNum: null for slotless Confirmed expense
  const verifyFnOut = await verifyExpenseInPulseDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    expRef: "exp-fn-only",
  });
  assert.equal(verifyFnOut.handled, true);
  assert.equal(verifyFnOut.payload.found, true, "M6: Outgoings expense stored only in field_notes found");
  assert.equal(verifyFnOut.payload.locationType, "outgoings");
  assert.equal(verifyFnOut.payload.sheetRow, 25);

  const verifySlotlessExp = await verifyExpenseInPulseDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    expRef: "EXP-SLOTLESS",
  });
  assert.equal(verifySlotlessExp.handled, true);
  assert.equal(verifySlotlessExp.payload.found, true);
  assert.equal(verifySlotlessExp.payload.liveRowNum, null, "M7: slotless job returns liveRowNum: null instead of 0");

  // 6. L2: handleVerifyInvoiceSlot returns HTTP 400 on invalid tabName BEFORE calling verifyInvoiceSlotDirect
  let statusSeen = 0;
  let jsonSeen = null;
  await handleVerifyInvoiceSlot(
    { body: { clientSheetId: f.clientSheetId, clientName: f.clientName, invoiceRef: "INV-9001", tabName: "InvalidTab" } },
    { status: (c) => ({ json: (p) => { statusSeen = c; jsonSeen = p; } }) },
    null
  );
  assert.equal(statusSeen, 400, "L2: invalid tabName rejected with HTTP 400 before Direct call");
  assert.equal(jsonSeen?.error, "Invalid tabName");

  const validVerify = await verifyInvoiceSlotDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    invoiceRef: "INV-MV-1",
    tabName: "Confirmed",
  });
  assert.equal(validVerify.handled, true);
  assert.equal(validVerify.payload.found, true);
  assert.equal(validVerify.payload.liveRowNum, null, "M7: slotless job invoice returns liveRowNum: null");
  assert.equal(h.rawSheets.__calls.length, 0, "Zero Sheets API calls");
});

test("Cat12.3 (Items H4, H8, H10, M8, M9, L7, L9): catalog match priority, unassign+assign skip, childRowNumbers pruning, Outgoings-to-Job formula clear & notes commit, and Retainer - Quarterly seriesById", async () => {
  const f = buildPureRelationalPhase9TenantFixture();
  f.tables.pulse_nb_to_find[0].outgoings_rollups = {
    rowCount: 305,
    rows: { "0": buildCanonicalOutgoingsHeaderRow0() },
  };
  f.tables.pulse_master_sync_configs = [
    {
      client_id: f.clientId,
      client_name: f.clientName,
      inv_app_list_meta: { headerRows: [[""]] },
      master_key_info_grid: [["", ""], [], [], Array(17).fill("")],
    },
  ];
  f.tables.pulse_master_sync_configs[0].master_key_info_grid[3][16] = "Xero";

  const wrongRowJobId = f.jobConfId; // Row 3
  const rightCodeJobId = makeSyntheticUuid(91270); // Row 4, child row 1 holds trailing item with note
  const retQuarterlyId = makeSyntheticUuid(91271);
  const retSeriesId = makeSyntheticUuid(91272);
  const trailingChildInvId = makeSyntheticUuid(91273);
  const parentInvId = makeSyntheticUuid(91274);

  f.tables.pulse_retainer_series = [
    {
      id: retSeriesId,
      client_id: f.clientId,
      client_name: f.clientName,
      tab_type: "confirmed",
      series_type: "fixed",
      series_key: "qret",
      customer_name: "Quarterly Client",
      series_name: "Quarterly Service",
      project_code: "Q-RET",
      start_date: "01-Nov-26",
      end_date: "28-Feb-27",
      base_revenue: 1000,
    },
  ];

  f.tables.pulse_jobs.push(
    {
      ...f.tables.pulse_jobs[0],
      id: rightCodeJobId,
      sort_order: 4,
      sheet_row_num: 4,
      sheet_child_row_count: 1,
      customer_name: "Code Match Client",
      job_name: "Matched By Code",
      project_code: "PRJ-CODE-1",
      revenue: 2000,
      raw_scalars: {},
      extra_fields: {},
      cell_notes: {},
      field_notes: {},
    },
    {
      ...f.tables.pulse_jobs[0],
      id: retQuarterlyId,
      retainer_series_id: retSeriesId,
      sort_order: 6,
      sheet_row_num: 6,
      sheet_child_row_count: 2,
      customer_name: "Quarterly Client",
      job_name: "Quarterly Service",
      project_code: "Q-RET",
      job_type: "Retainer - Quarterly",
      uneven_split: "",
      revenue: 1000,
      raw_scalars: {},
      extra_fields: {},
      cell_notes: {},
      field_notes: {},
    }
  );
  const qP0Id = makeSyntheticUuid(91275);
  const qP1Id = makeSyntheticUuid(91276);
  f.tables.pulse_retainer_periods = [
    {
      id: qP0Id,
      client_id: f.clientId,
      client_name: f.clientName,
      tab_type: "confirmed",
      retainer_series_id: retSeriesId,
      job_id: retQuarterlyId,
      period_index: 0,
      period_ym: "2026-11",
      customer_name: "Quarterly Client",
      job_name: "Quarterly Service",
      project_code: "Q-RET",
      start_date: "01-Nov-26",
      end_date: "30-Nov-26",
      revenue: 1000,
      job_type: "Retainer - Quarterly",
      metadata: { childCols: { "34": "Yes" } },
    },
    {
      id: qP1Id,
      client_id: f.clientId,
      client_name: f.clientName,
      tab_type: "confirmed",
      retainer_series_id: retSeriesId,
      job_id: retQuarterlyId,
      period_index: 1,
      period_ym: "2027-02",
      customer_name: "Quarterly Client",
      job_name: "Quarterly Service",
      project_code: "Q-RET",
      start_date: "01-Feb-27",
      end_date: "28-Feb-27",
      revenue: 1000,
      job_type: "Retainer - Quarterly",
      metadata: { childCols: { "34": "Yes" } },
    },
  ];

  f.tables.pulse_job_invoices.push(
    {
      id: parentInvId,
      client_id: f.clientId,
      client_name: f.clientName,
      job_id: rightCodeJobId,
      row_offset: 0,
      slot_index: 0,
      slot_order: 0,
      amount: 1200,
      invoice_ref: "CAT-KEEP",
      send_date: "05-Nov-26",
      days_to_pay: 30,
      status: "Sent",
      of_which_recharged: 0,
      cost_month: "",
      is_placeholder: false,
      raw_cells: {},
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
    {
      id: trailingChildInvId,
      client_id: f.clientId,
      client_name: f.clientName,
      job_id: rightCodeJobId,
      row_offset: 1,
      slot_index: 0,
      slot_order: 1,
      amount: 800,
      invoice_ref: "CAT-TRAIL",
      send_date: "10-Nov-26",
      days_to_pay: 30,
      status: "Sent",
      of_which_recharged: 0,
      cost_month: "",
      is_placeholder: false,
      raw_cells: {},
      custom_formulas: {},
      cell_notes: { "0": "Trailing child note" },
      field_formulas: {},
      field_notes: { amount: "Trailing child note" },
    }
  );
  f.tables.accounting_invoices = [
    {
      id: makeSyntheticUuid(91277),
      client_id: f.clientId,
      client_name: f.clientName,
      record_kind: "invoice",
      external_id: "x-keep",
      invoice_number: "CAT-KEEP",
      contact_name: "Code Match Client",
      reference: "PRJ-CODE-1",
      issue_date: "05-Nov-26",
      due_date: "05-Dec-26",
      status: "AUTHORISED",
      sub_total: 1200,
      tax_total: 240,
      total: 1440,
      currency_code: "GBP",
      currency_rate: 1,
      recharged_amount: 0,
      line_items: [],
    },
  ];

  // Outgoings contractor row (Row 20) with custom_formulas on col 25 ("2026-11") and two blocks (one moved, one kept with newlines in desc)
  const contractorRowId = makeSyntheticUuid(91280);
  const novCol = 25;
  f.tables.pulse_outgoing_items.push({
    id: contractorRowId,
    client_id: f.clientId,
    client_name: f.clientName,
    section: "contractor",
    sort_order: 20,
    sheet_row_num: 20,
    name: "Bob Contractor",
    vat_applicable: "Yes",
    invoice_timing: "Curr",
    payment_timing: "Curr",
    delivery_pct: 1,
    is_hidden: false,
    is_system_row: false,
    monthly_amounts: { [String(novCol)]: 900 },
    monthly_ym_amounts: { "2026-11": 900 },
    fy_totals: {},
    raw_scalars: { "0": "Bob Contractor", "1": "Yes" },
    custom_formulas: { [String(novCol)]: "=500+400", [`fg:${novCol}`]: "=500+400" },
    cell_notes: {
      [String(novCol)]: "{App ID: DC-MOVE-ME}{Amt: 500}{Status: Paid}{Rec date: 08-Nov-26}{Pay date: 18-Nov-26}{Description: Moved part}\n{App ID: DC-KEEP}{Amt: 400}{Status: Paid}{Rec date: 09-Nov-26}{Pay date: 19-Nov-26}{Description: Line1\nLine2}",
    },
    field_formulas: { "2026-11": "=500+400" },
    field_notes: {
      "2026-11": "{App ID: DC-MOVE-ME}{Amt: 500}{Status: Paid}{Rec date: 08-Nov-26}{Pay date: 18-Nov-26}{Description: Moved part}\n{App ID: DC-KEEP}{Amt: 400}{Status: Paid}{Rec date: 09-Nov-26}{Pay date: 19-Nov-26}{Description: Line1\nLine2}",
    },
  });

  const h = makeStrictHarness(f);
  h.rawSheets.__failNext({ method: "*", error: new Error("FATAL: Sheets called in Cat12") });

  // 1. H10 + L7 + H4 + M8: batchAssignOrUnassignJobItemsDirect with stale rowNum=3 but projectCode="PRJ-CODE-1" matches Row 4!
  // Same key "CAT-KEEP" in BOTH unassignKeys & assignItems unassigns and skips re-assign (L7);
  // unassigning "CAT-TRAIL" clears its note (H4) and prunes trailing child row from childRowNumbers (M8)!
  const batchRes = await batchAssignOrUnassignJobItemsDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    itemType: "invoice",
    targetJob: {
      rowNum: 3, // stale wrong row!
      projectCode: "PRJ-CODE-1",
      client: "Code Match Client",
      jobName: "Matched By Code",
    },
    unassignKeys: ["CAT-KEEP", "CAT-TRAIL"],
    assignItems: [{ key: "CAT-KEEP", invoiceNo: "CAT-KEEP" }],
    isSysAdmin: true,
  });
  assert.equal(batchRes.handled, true);
  assert.equal(batchRes.matchedJobName, "Matched By Code", "H10: projectCode matched Row 4 before stale rowNum=3");
  assert.equal(batchRes.unassignedCount, 2, "Both invoices unassigned");
  assert.equal(batchRes.assignedCount, 0, "L7: CAT-KEEP in both unassignKeys & assignItems was skipped in Step B");
  assert.deepEqual(batchRes.childRowNumbers, [], "M8: cleared trailing empty child row pruned from childRowNumbers");
  const remainingCodeJobInvs = h.supabase.__getRows("pulse_job_invoices").filter((i) => i.job_id === rightCodeJobId);
  assert.equal(
    remainingCodeJobInvs.filter((i) => Number(i.amount) === 0 || Object.keys(i.cell_notes || {}).length > 0 || i.row_offset > 0).length,
    0,
    "H4: zero ghost rows, zero stale notes, and zero trailing child rows left after unassign"
  );
  assert.ok(
    remainingCodeJobInvs.every((i) => i.is_placeholder && String(i.invoice_ref || "").startsWith("PLACE-INV-")),
    "H4: remaining rows are fresh auto-placeholders on parent row only"
  );
  assert.equal(
    h.supabase.__getRows("pulse_job_invoices").filter((i) => i.job_id === wrongRowJobId).length,
    1,
    "H10: wrong Row 3 job untouched"
  );

  // 2. H8 + M9: moveAccountingItemToJobDirect Case 2 (Outgoings-to-Job)
  const moveOutRes = await moveAccountingItemToJobDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    itemType: "directCost",
    itemKey: "DC-MOVE-ME",
    sourceType: "outgoings",
    targetJob: { projectCode: "PRJ-CODE-1" },
    isSysAdmin: true,
  });
  assert.equal(moveOutRes.handled, true);
  assert.equal(moveOutRes.movedFrom, "outgoings");
  assert.equal(moveOutRes.expPayload.vatYesNo, "No", "M9: fallback expPayload uses vatYesNo='No'");

  const ogRowAfter = h.supabase.__getRows("pulse_outgoing_items").find((o) => o.id === contractorRowId);
  assert.equal(ogRowAfter.monthly_amounts[String(novCol)], 400);
  assert.equal(ogRowAfter.custom_formulas[String(novCol)], undefined, "H8: Outgoings cell custom_formulas cleared on move");
  assert.equal(ogRowAfter.field_formulas["2026-11"], undefined, "H8: Outgoings field_formulas cleared on move");
  assert.ok(!ogRowAfter.cell_notes[String(novCol)].includes("\nLine2"), "M9: newlines stripped from remaining block field");

  // 3. L9: reconcileAndPersistJobSlotsDirect_ with "Retainer - Quarterly" & series_type "fixed"
  const retJob = h.supabase.__getRows("pulse_jobs").find((j) => j.id === retQuarterlyId);
  const reconcRet = await reconcileAndPersistJobSlotsDirect_({
    sbCtx: {
      clientId: f.clientId,
      clientName: f.clientName,
      clientSheetId: f.clientSheetId,
      masterSheetId: f.masterSheetId,
      clientMode: "supabase",
      clientComputeMode: "native",
      jobsMode: "relational",
      jobsReadMode: "relational",
      jobsWriteMode: "relational_direct",
      gridStorageRetired: true,
      sheetBridgeMode: "off",
    },
    supabase: h.supabase,
    tabName: "Confirmed",
    job: retJob,
    normalizeKind: "invoice",
    mutateProjectedGridFn: async ({ writeCell }) => {
      writeCell(2, 41, 1000);
      writeCell(2, 42, "QINV-1");
      writeCell(2, 43, "15-Nov-26");
      writeCell(2, 44, 30);
      writeCell(2, 45, "Sent");
      return {};
    },
  });
  assert.equal(reconcRet.handled, true, "L9: Retainer - Quarterly reconciled cleanly with seriesById");
  assert.equal(reconcRet.persistedInvs[0].retainer_period_id, qP0Id, "C5 + L9: period FK attached for period index 0");
  assert.equal(h.rawSheets.__calls.length, 0, "Zero Sheets API calls");
});
