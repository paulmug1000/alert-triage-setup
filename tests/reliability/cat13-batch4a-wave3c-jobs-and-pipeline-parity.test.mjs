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
  updateJobFieldDirect,
  updateJobFieldsDirect,
  addNewJobDirect,
  createJobFromInvoiceDirect,
  markPipelineCopiedDirect,
  markPipelineAlreadyConfirmedDirect,
  deleteJobDirect,
  deleteVariableRetainerSeriesDirect,
} = await import("../../services/relationalWorkspaceService.js");
const {
  handleAddNewJob,
  handleCreateJobFromInvoice,
  handleMarkPipelineCopied,
  handleMarkPipelineAlreadyConfirmed,
} = await import("../../services/workspacesJobsService.js");
const { formatVariableRetainerTag } = await import("../../utils/helpers.js");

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

function makeMockRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
}

test("Cat13.1 (Jobs C2, C3, C5, C9, H5, H6, H8, H10, H11, M2, M10): updateJobFieldDirect & updateJobFieldsDirect JC/slotless/Retainer/series/formula parity", async () => {
  const f = buildPureRelationalPhase9TenantFixture();

  // Configure custom client tolerances on pulse_master_sync_configs so M10 is proven via clientName/clientId
  f.tables.pulse_master_sync_configs = [
    {
      client_id: f.clientId,
      client_name: f.clientName,
      data_chg_alert_grid: Array.from({ length: 55 }, () => Array(5).fill("")),
    },
  ];
  f.tables.pulse_master_sync_configs[0].data_chg_alert_grid[50][1] = 28; // B51 retainer invoice day
  f.tables.pulse_master_sync_configs[0].data_chg_alert_grid[51][1] = 45; // B52 default daysToPay = 45

  // Add JobCosting Confirmed job at row 6 with explicit contractor costs (K = 400) & custom_formulas
  const jcJobId = makeSyntheticUuid(93001);
  f.tables.pulse_jobs.push({
    ...f.tables.pulse_jobs[0],
    id: jcJobId,
    tab_type: "confirmed",
    sort_order: 6,
    sheet_row_num: 6,
    sheet_child_row_count: 0,
    customer_name: "JC Client",
    job_name: "JC Project",
    project_code: "JC-01",
    revenue: 2000,
    direct_costs: 400,
    vat_applicable: "Yes",
    job_type: "Project",
    start_date: "1-Dec-26",
    end_date: "31-Dec-26",
    is_job_costing: true,
    jc_start_date: "1-Dec-26",
    jc_end_date: "31-Dec-26",
    jc_job_revenue: 2000,
    jc_contractor_costs: 400,
    raw_scalars: {},
    custom_formulas: {
      "0:32": "=I6",
      "0:33": "=K6",
      "0:37": "=F6",
      "0:38": "=G6",
    },
    extra_fields: {},
    cell_notes: {},
    field_formulas: {},
    field_notes: {},
  });

  // Add slotless Confirmed job (sheet_row_num: null) with 2 real invoices & 1 stale empty child row (for C5, C9, M2, H5, H6)
  const slotlessJobId = makeSyntheticUuid(93002);
  f.tables.pulse_jobs.push({
    ...f.tables.pulse_jobs[0],
    id: slotlessJobId,
    tab_type: "confirmed",
    sort_order: 20,
    sheet_row_num: null,
    sheet_child_row_count: 1,
    customer_name: "Slotless Co",
    job_name: "Slotless Build",
    project_code: "SL-01",
    date_confirmed: "10-Nov-26",
    revenue: 4000,
    direct_costs: 0,
    vat_applicable: "Yes",
    job_type: "Project",
    start_date: "1-Dec-26",
    end_date: "31-Dec-26",
    is_job_costing: false,
    raw_scalars: {},
    custom_formulas: {},
    extra_fields: {
      "1:0": "Slotless Co",
      "1:1": "Slotless Build",
      "1:34": "Yes",
    },
    cell_notes: {},
    field_formulas: {},
    field_notes: {},
  });
  f.tables.pulse_job_invoices.push(
    {
      id: makeSyntheticUuid(93011),
      client_id: f.clientId,
      client_name: f.clientName,
      job_id: slotlessJobId,
      row_offset: 0,
      slot_index: 0,
      slot_order: 0,
      amount: 1000,
      invoice_ref: "INV-SL-1",
      send_date: "5-Dec-26",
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
      id: makeSyntheticUuid(93012),
      client_id: f.clientId,
      client_name: f.clientName,
      job_id: slotlessJobId,
      row_offset: 0,
      slot_index: 1,
      slot_order: 1,
      amount: 3000,
      invoice_ref: "INV-SL-2",
      send_date: "10-Dec-26",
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
    }
  );

  // Add Fixed Retainer series + job + period (for H8 part 3)
  const fixedSeriesId = makeSyntheticUuid(93020);
  const fixedRetJobId = makeSyntheticUuid(93021);
  f.tables.pulse_retainer_series = [
    {
      id: fixedSeriesId,
      client_id: f.clientId,
      client_name: f.clientName,
      tab_type: "confirmed",
      series_type: "fixed",
      series_key: "fr::r10::retainer co::monthly care",
      customer_name: "Retainer Co",
      series_name: "Monthly Care",
      project_code: "RET-1",
      lead_source: "Inbound",
      product_line: "Support",
      vat_applicable: "Yes",
      base_revenue: 1500,
      base_direct_costs: 200,
      billing_interval_months: 1,
      invoice_send_day: 28,
      start_date: "1-Dec-26",
      end_date: "31-Dec-50",
      no_end_date: true,
      metadata: {},
    },
  ];
  f.tables.pulse_jobs.push({
    ...f.tables.pulse_jobs[0],
    id: fixedRetJobId,
    tab_type: "confirmed",
    retainer_series_id: fixedSeriesId,
    sort_order: 10,
    sheet_row_num: 10,
    sheet_child_row_count: 1,
    customer_name: "Retainer Co",
    job_name: "Monthly Care",
    project_code: "RET-1",
    lead_source: "Inbound",
    revenue: 1500,
    direct_costs: 200,
    vat_applicable: "Yes",
    job_type: "Retainer",
    product_line: "Support",
    start_date: "1-Dec-26",
    end_date: "31-Dec-50",
    no_end_date: true,
    is_job_costing: false,
    raw_scalars: {},
    custom_formulas: {},
    extra_fields: {
      "1:0": "Retainer Co",
      "1:1": "Monthly Care",
      "1:34": "Yes",
    },
    cell_notes: {},
    field_formulas: {},
    field_notes: {},
  });
  f.tables.pulse_retainer_periods = [
    {
      id: makeSyntheticUuid(93022),
      client_id: f.clientId,
      client_name: f.clientName,
      series_id: fixedSeriesId,
      job_id: fixedRetJobId,
      period_index: 0,
      period_ym: "2026-12",
      customer_name: "Retainer Co",
      job_name: "Monthly Care",
      metadata: { childCols: { "34": "Yes" } },
    },
  ];

  // Add JobCosting Pipeline job (AN -> J likelihood redirect, H11)
  const jcPipeJobId = makeSyntheticUuid(93030);
  f.tables.pulse_jobs.push({
    ...f.tables.pulse_jobs[1],
    id: jcPipeJobId,
    tab_type: "pipeline",
    sort_order: 5,
    sheet_row_num: 5,
    sheet_child_row_count: 0,
    customer_name: "JC Pipe Co",
    job_name: "JC Pipe Deal",
    project_code: "",
    is_job_costing: true,
    likelihood_pct: 0.5,
    jc_likelihood_input: 0.5,
    raw_scalars: {},
    custom_formulas: {
      "0:39": "=J5",
    },
    extra_fields: {},
    cell_notes: {},
    field_formulas: {},
    field_notes: {},
  });

  const h = makeStrictHarness(f);
  h.rawSheets.__failNext({ method: "*", error: new Error("Should not call Google Sheets in Cat13.1") });

  // 1) C2: Update Revenue on Row 6 JobCosting job while K = 400 explicit contractor cost exists -> K must stay 400 (not overwritten by formula) & AG formula remains anchored cleanly
  const jcRes = await updateJobFieldDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    tabName: "Confirmed",
    targetCol: "AG",
    targetRow: 6,
    jobUuid: jcJobId,
    safeValue: "2500",
  });
  assert.equal(jcRes.handled, true);
  assert.equal(jcRes.success, true);
  const jcRowAfter = h.supabase.__getRows("pulse_jobs").find((j) => j.id === jcJobId);
  assert.equal(jcRowAfter.direct_costs, 400, "C2: explicit contractor cost in Col K preserved on AG update");
  assert.equal(jcRowAfter.revenue, 2500, "C2: JC revenue updated to 2500");
  assert.equal(jcRowAfter.custom_formulas?.["0:32"], '=if(I6=0,"",I6)', "C2: Row 6 JC formula cell reference anchored to I6");

  // 2) C3: Non-double-subtracted rowDelta in updateJobFieldsDirect on Row 6 JC job updating AG + placeholder shift check
  const jcBatchRes = await updateJobFieldsDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    tabName: "Confirmed",
    rowNum: 6,
    jobUuid: jcJobId,
    normalizedUpdates: [{ _coord: { colLetters: "AG", rowNum: 6 }, value: "3000" }],
  });
  assert.equal(jcBatchRes.handled, true);
  assert.equal(jcBatchRes.success, true);
  for (const su of jcBatchRes.invoiceSlotUpdates || []) {
    assert.ok(su.rowNum >= 6, `C3: expected slotUpdate.rowNum >= 6 (no double -2 shift), got ${su.rowNum}`);
  }

  // 3) H5 + H6: updateJobFieldDirect on Column D formats date_confirmed as d-mmm-yy (not DD/MM/YYYY) and returns [] slots
  const dRes = await updateJobFieldDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    tabName: "Confirmed",
    targetCol: "D",
    targetRow: null,
    jobUuid: slotlessJobId,
    safeValue: "2026-12-15",
  });
  assert.equal(dRes.handled, true);
  assert.deepEqual(dRes.invoiceSlotUpdates, [], "H6: simple scalar returns [] instead of null");
  assert.deepEqual(dRes.expenseSlotUpdates, [], "H6: simple scalar returns [] instead of null");
  const slotlessAfterD = h.supabase.__getRows("pulse_jobs").find((j) => j.id === slotlessJobId);
  assert.equal(slotlessAfterD.date_confirmed, "15-Dec-26", "H5: Col D formatted as d-mmm-yy");

  // 4) C5 + C9 + H10 + M2 + M10: batch invoice update on slotless job (sheet_row_num: null) removes INV-SL-1 & INV-SL-2, neutralizes "=1+1" ref as literal non-formula text, prunes trailing empty child row 1, and auto-placeholder uses B52 = 45 days
  const slBatchRes = await updateJobFieldsDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    tabName: "Confirmed",
    rowNum: null,
    jobUuid: slotlessJobId,
    normalizedUpdates: [{ _coord: { colLetters: "B", rowNum: null, rowOffset: 0 }, value: "Slotless Updated" }],
    hasInvoices: true,
    invoices: [
      { amount: 1500, ref: "=1+1", sentDate: "2026-12-05", daysToPay: 10, status: "Sent" },
    ],
  });
  assert.equal(slBatchRes.handled, true);
  assert.equal(slBatchRes.success, true);
  assert.deepEqual(slBatchRes.removedInvoiceNos, ["INV-SL-1", "INV-SL-2"], "C5: removed real invoice refs reported for alert reopening");
  const slInvs = h.supabase.__getRows("pulse_job_invoices").filter((i) => i.job_id === slotlessJobId);
  const realSlInv = slInvs.find((i) => !i.is_placeholder);
  const phSlInv = slInvs.find((i) => i.is_placeholder);
  assert.equal(realSlInv?.invoice_ref, "=1+1", "H10: escaped invoice ref preserved as literal text without evaluating =1+1 -> 2");
  assert.equal(realSlInv?.custom_formulas?.["1"], undefined, "H10: sanitized invoice ref never stored as an active '=' formula");
  assert.equal(phSlInv?.days_to_pay, 45, "M10: auto-placeholder uses client B52 = 45");
  const slotlessAfterPrune = h.supabase.__getRows("pulse_jobs").find((j) => j.id === slotlessJobId);
  assert.equal(slotlessAfterPrune.extra_fields?.["1:0"], undefined, "M2: emptied trailing child row extra_fields cleared");
  assert.equal(slotlessAfterPrune.extra_fields?.["1:34"], undefined, "M2: emptied trailing child row VAT cleared");

  // 5) H8 part 3 + H6: Parent Fixed Retainer edit updates pulse_retainer_series, pulse_retainer_periods, and child extra_fields + returns isRetainer: true
  const retEditRes = await updateJobFieldsDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    tabName: "Confirmed",
    rowNum: 10,
    jobUuid: fixedRetJobId,
    normalizedUpdates: [
      { _coord: { colLetters: "A", rowNum: 10 }, value: "Retainer Co Renamed" },
      { _coord: { colLetters: "B", rowNum: 10 }, value: "Monthly Care Pro" },
      { _coord: { colLetters: "AI", rowNum: 10 }, value: "No" },
    ],
  });
  assert.equal(retEditRes.handled, true);
  assert.equal(retEditRes.isRetainer, true, "H6: simple scalar path returns isRetainer: true");
  assert.equal(retEditRes.trimmed, 0, "H6: trimmed defaults to numeric 0");
  assert.equal(retEditRes.grown, 0, "H6: grown defaults to numeric 0");
  assert.deepEqual(retEditRes.addedChildRows, [], "H6: addedChildRows defaults to []");

  const updatedSeries = h.supabase.__getRows("pulse_retainer_series").find((s) => s.id === fixedSeriesId);
  assert.equal(updatedSeries.customer_name, "Retainer Co Renamed", "H8: fixed retainer series customer_name synced");
  assert.equal(updatedSeries.series_name, "Monthly Care Pro", "H8: fixed retainer series_name synced");
  assert.equal(updatedSeries.vat_applicable, "No", "H8: fixed retainer series vat_applicable synced");

  const updatedPeriod = h.supabase.__getRows("pulse_retainer_periods").find((p) => p.job_id === fixedRetJobId);
  assert.equal(updatedPeriod.customer_name, "Retainer Co Renamed", "H8: retainer period customer_name synced");
  assert.equal(updatedPeriod.job_name, "Monthly Care Pro", "H8: retainer period job_name synced");
  assert.equal(updatedPeriod.metadata?.childCols?.["34"], "No", "H8: retainer period childCols VAT synced");

  const updatedRetJob = h.supabase.__getRows("pulse_jobs").find((j) => j.id === fixedRetJobId);
  assert.equal(updatedRetJob.extra_fields?.["1:0"], "Retainer Co Renamed", "H8: child extra_fields Col A synced");
  assert.equal(updatedRetJob.extra_fields?.["1:1"], "Monthly Care Pro", "H8: child extra_fields Col B synced");
  assert.equal(updatedRetJob.extra_fields?.["1:34"], "No", "H8: child extra_fields Col AI synced");

  // 6) H11: Pipeline JC AN -> J redirect updates BOTH jc_likelihood_input and likelihood_pct
  const pipeLRes = await updateJobFieldDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    tabName: "Pipeline",
    targetCol: "AN",
    targetRow: 5,
    jobUuid: jcPipeJobId,
    safeValue: "80%",
  });
  assert.equal(pipeLRes.handled, true);
  const updatedJcPipe = h.supabase.__getRows("pulse_jobs").find((j) => j.id === jcPipeJobId);
  assert.equal(updatedJcPipe.jc_likelihood_input, 0.8, "H11: jc_likelihood_input updated");
  assert.equal(updatedJcPipe.likelihood_pct, 0.8, "H11: likelihood_pct synced alongside jc_likelihood_input");

  assert.equal(h.rawSheets.__calls.length, 0, "Zero Google Sheets calls in Cat13.1");
});

test("Cat13.2 (Jobs H1, H2, H4, H10, M7, M10): empty pure_relational header synthesis, blank likelihood, no_end_date, invRef sanitization, and Fixed Retainer wrappers", async () => {
  const f = buildPureRelationalPhase9TenantFixture();
  // Remove ALL jobs & header configs so Confirmed and Pipeline tabs start completely empty (H10)
  f.tables.pulse_jobs = [];
  f.tables.pulse_job_invoices = [];
  f.tables.pulse_job_expenses = [];
  f.tables.pulse_tab_configs = (f.tables.pulse_tab_configs || []).filter(
    (c) => c.tab_name !== "Confirmed" && c.tab_name !== "Pipeline"
  );
  // Ensure KeyInfo!D16 = "No" so [split] guard is tested
  f.tables.tenant_key_info[0].uneven_split = "No";
  const kiTab = (f.tables.pulse_tab_configs || []).find((c) => c.tab_name === "KeyInfo");
  if (kiTab?.values_grid?.[15]) {
    kiTab.values_grid[15][3] = "No";
  }
  f.tables.pulse_master_sync_configs = [
    {
      client_id: f.clientId,
      client_name: f.clientName,
      data_chg_alert_grid: Array.from({ length: 55 }, () => Array(5).fill("")),
    },
  ];
  f.tables.pulse_master_sync_configs[0].data_chg_alert_grid[50][1] = 28;
  f.tables.pulse_master_sync_configs[0].data_chg_alert_grid[51][1] = 60; // B52 default daysToPay = 60

  const h = makeStrictHarness(f);
  h.rawSheets.__failNext({ method: "*", error: new Error("Should not call Google Sheets in Cat13.2") });

  // 1) H4 + H10: First Pipeline job added on empty pure_relational tab with blank likelihood stays null (not 0.5) & sanitizes invoiceNo
  const addPipeRes = await addNewJobDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    targetTab: "Pipeline",
    jobData: {
      client: "Fresh Client",
      jobName: "Blank Likelihood Deal",
      revenue: 5000,
      directCosts: 0,
      vat: "Yes",
      projectRetainer: "Project",
      startDate: "2026-12-01",
      endDate: "2026-12-31",
      likelihood: "",
      invoices: [{ amount: 5000, invoiceNo: "=CMD|calc", sentDate: "2026-12-10", status: "Sent" }],
    },
  });
  assert.equal(addPipeRes.handled, true, "H10: addNewJobDirect handles empty pure_relational Pipeline tab");
  assert.equal(addPipeRes.success, true);
  const pipeJob = h.supabase.__getRows("pulse_jobs").find((j) => j.id === addPipeRes.jobUuid);
  assert.equal(pipeJob.likelihood_pct, null, "H4: omitted/blank Pipeline likelihood stored as null, not 0.5");
  const pipeInv = h.supabase.__getRows("pulse_job_invoices").find((i) => i.job_id === addPipeRes.jobUuid);
  assert.ok(pipeInv.invoice_ref.startsWith("'="), `H10: formula invoice ref neutralized: ${pipeInv.invoice_ref}`);

  // 2) M7 + H10: createJobFromInvoiceDirect on empty pure_relational Confirmed tab sets no_end_date: true on 2050 sentinel and neutralizes invoiceNo
  const cfiRes = await createJobFromInvoiceDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    jobName: "Endless Project",
    revenue: 1200,
    directCosts: 0,
    vatYesNo: "Yes",
    projectType: "Project",
    startDate: "2026-12-01",
    endDate: "2050-12-31",
    invoice: {
      client: "Sentinel Co",
      job: "Endless Project",
      invoiceNo: "=1+1",
      amount: 1200,
      sentDate: "2026-12-01",
      dueDate: "2026-12-31",
      status: "Sent",
    },
  });
  assert.equal(cfiRes.handled, true);
  assert.equal(cfiRes.success, true);
  const cfiJob = h.supabase.__getRows("pulse_jobs").find((j) => j.id === cfiRes.jobUuid);
  assert.equal(cfiJob.no_end_date, true, "M7: createJobFromInvoiceDirect computes no_end_date: true for 31-Dec-50");
  const cfiInv = h.supabase.__getRows("pulse_job_invoices").find((i) => i.job_id === cfiRes.jobUuid);
  assert.ok(cfiInv.invoice_ref.startsWith("'="), `H10: createJobFromInvoiceDirect neutralizes invoiceNo: ${cfiInv.invoice_ref}`);

  // 3) H1: handleAddNewJob Fixed Retainer Direct wrapper checks KeyInfo!D16 uneven split guard cleanly
  const splitDeniedRes = makeMockRes();
  await handleAddNewJob(
    {
      body: {
        clientSheetId: f.clientSheetId,
        clientName: f.clientName,
        targetTab: "Confirmed",
        jobData: {
          client: "Blocked Split Co",
          jobName: "Blocked Retainer",
          projectRetainer: "Retainer",
          unevenSplit: "[SPLIT]50/50",
          jobRevenue: 1000,
          startDate: "2026-12-01",
          endDate: "2027-01-31",
        },
      },
    },
    splitDeniedRes,
    h.sheets
  );
  assert.equal(splitDeniedRes.statusCode, 400, "H1: Fixed Retainer rejects [SPLIT] when KeyInfo!D16 is No");

  // 4) H1: handleAddNewJob Fixed Retainer Direct wrapper forwards jobData.expenses (preserving daysToPay: 0), jobRevenue, and dateAdded
  const addRetRes = makeMockRes();
  await handleAddNewJob(
    {
      body: {
        clientSheetId: f.clientSheetId,
        clientName: f.clientName,
        targetTab: "Confirmed",
        jobData: {
          client: "Retainer Expense Co",
          jobName: "Monthly Support",
          projectRetainer: "Retainer",
          jobRevenue: 2000,
          directCosts: 300,
          vat: "Yes",
          dateAdded: "2026-11-20",
          startDate: "2026-12-01",
          endDate: "2027-01-31",
          expenses: [
            { description: "Zero-day bill", amount: 300, vat: "Yes", date: "2026-12-05", daysToPay: 0, status: "Paid", transactionId: "EXP-RET-0" },
          ],
        },
      },
    },
    addRetRes,
    h.sheets
  );
  assert.equal(addRetRes.statusCode, 200);
  assert.equal(addRetRes.body?.success, true);
  const retJob = h.supabase.__getRows("pulse_jobs").find((j) => j.id === addRetRes.body.jobUuid);
  assert.equal(retJob.revenue, 2000, "H1: jobRevenue fallback forwarded to createFixedRetainerJobDirect");
  assert.equal(retJob.date_confirmed, "20-Nov-26", "H1: dateAdded fallback forwarded to date_confirmed");
  const retExps = h.supabase.__getRows("pulse_job_expenses").filter((e) => e.job_id === addRetRes.body.jobUuid);
  assert.equal(retExps.length, 1, "H1: jobData.expenses forwarded & persisted");
  assert.equal(retExps[0].days_to_pay, 0, "H1: expense daysToPay=0 preserved instead of replaced by default");

  // 5) H2: handleCreateJobFromInvoice Fixed Retainer Direct wrapper calculates dueDate - sentDate (or 0 for Paid)
  const cfiRetRes = makeMockRes();
  await handleCreateJobFromInvoice(
    {
      body: {
        clientSheetId: f.clientSheetId,
        clientName: f.clientName,
        jobName: "Retainer From Paid Inv",
        projectType: "Retainer",
        startDate: "2026-12-01",
        endDate: "2027-01-31",
        invoice: {
          client: "CFI Retainer Co",
          job: "Retainer From Paid Inv",
          invoiceNo: "INV-CFI-RET-1",
          amount: 1500,
          sentDate: "2026-12-01",
          dueDate: "2026-12-01",
          status: "Paid",
        },
      },
    },
    cfiRetRes,
    h.sheets
  );
  assert.equal(cfiRetRes.statusCode, 200);
  const cfiRetPaidInv = h.supabase
    .__getRows("pulse_job_invoices")
    .find((i) => i.job_id === cfiRetRes.body.jobUuid && !i.is_placeholder);
  assert.equal(cfiRetPaidInv?.days_to_pay, 0, "H2: Fixed Retainer invoice from paid same-day invoice gets 0 days_to_pay");

  const cfiRetSentRes = makeMockRes();
  await handleCreateJobFromInvoice(
    {
      body: {
        clientSheetId: f.clientSheetId,
        clientName: f.clientName,
        jobName: "Retainer From 14d Inv",
        projectType: "Retainer",
        startDate: "2027-02-01",
        endDate: "2027-03-31",
        invoice: {
          client: "CFI Retainer 14d Co",
          job: "Retainer From 14d Inv",
          invoiceNo: "INV-CFI-RET-2",
          amount: 1800,
          sentDate: "2027-02-01",
          dueDate: "2027-02-15",
          status: "Sent",
        },
      },
    },
    cfiRetSentRes,
    h.sheets
  );
  assert.equal(cfiRetSentRes.statusCode, 200);
  const cfiRet14dInv = h.supabase
    .__getRows("pulse_job_invoices")
    .find((i) => i.job_id === cfiRetSentRes.body.jobUuid && !i.is_placeholder);
  assert.equal(cfiRet14dInv?.days_to_pay, 14, "H2: Fixed Retainer invoice calculates dueDate - sentDate = 14");

  assert.equal(h.rawSheets.__calls.length, 0, "Zero Google Sheets calls in Cat13.2");
});

test("Cat13.3 (Jobs C6, H9, H12, M4): Pipeline copied/already-confirmed rowDelta & text cols, and slotless job/VarRet delete", async () => {
  const f = buildPureRelationalPhase9TenantFixture();
  f.tables.tenant_key_info[0].crm_tool = "None";
  // Set Pipeline job sheet_row_num = 9 (shifted from stale UI row 4), give fg:0:107 formula
  const pipeJob = f.tables.pulse_jobs.find((j) => j.id === f.jobPipeId);
  pipeJob.sheet_row_num = 9;
  pipeJob.custom_formulas = { "0:107": "=\"No\"", "fg:0:107": "=\"No\"" };

  // Slotless job (sheet_row_num: null) with child row and variable retainer slotless row
  const slotlessDelId = makeSyntheticUuid(93301);
  const varRetSlotlessId = makeSyntheticUuid(93302);
  f.tables.pulse_jobs.push(
    {
      ...f.tables.pulse_jobs[0],
      id: slotlessDelId,
      tab_type: "confirmed",
      sort_order: 25,
      sheet_row_num: null,
      sheet_child_row_count: 1,
      customer_name: "Delete Co",
      job_name: "Slotless To Delete",
      raw_scalars: {},
      custom_formulas: {},
      extra_fields: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
    {
      ...f.tables.pulse_jobs[0],
      id: varRetSlotlessId,
      tab_type: "confirmed",
      sort_order: 26,
      sheet_row_num: null,
      sheet_child_row_count: 0,
      customer_name: "VarDel Co",
      job_name: "VarRet Dec 26",
      uneven_split: formatVariableRetainerTag({ seriesName: "VarSeries", billableMode: "split" }),
      raw_scalars: {},
      custom_formulas: {},
      extra_fields: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    }
  );
  f.tables.pulse_job_invoices.push({
    id: makeSyntheticUuid(93310),
    client_id: f.clientId,
    client_name: f.clientName,
    job_id: varRetSlotlessId,
    row_offset: 0,
    slot_index: 0,
    slot_order: 0,
    amount: 500,
    invoice_ref: "INV-VAR-BLOCK",
    send_date: "5-Dec-26",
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
  });

  const h = makeStrictHarness(f);
  h.rawSheets.__failNext({ method: "*", error: new Error("Should not call Google Sheets in Cat13.3") });

  // 1) H9: markPipelineCopiedDirect refuses wrong tab (Confirmed UUID cannot satisfy Pipeline lookup) & handleMarkPipelineCopied does not write Pipeline!DDNaN
  const wrongTabCopy = await markPipelineCopiedDirect({
    clientSheetId: f.clientSheetId,
    pipelineRow: null,
    jobUuid: f.jobConfId,
    clientName: f.clientName,
  });
  assert.equal(wrongTabCopy.handled, false, "H9: markPipelineCopiedDirect refuses Confirmed UUID");

  const missingRes = makeMockRes();
  await handleMarkPipelineCopied(
    {
      body: {
        clientSheetId: f.clientSheetId,
        clientName: f.clientName,
        pipelineRow: null,
        jobUuid: makeSyntheticUuid(99999), // non-existent UUID -> resolveAuthoritativeJobAnchor returns 409 (not 500)
      },
    },
    missingRes,
    h.sheets
  );
  assert.equal(missingRes.statusCode, 409, "H9: handleMarkPipelineCopied propagates 409 instead of 500 or Pipeline!DDNaN");

  // 2) C6 + M4: handleMarkPipelineAlreadyConfirmed shifts stale UI row 4 -> authoritative row 9 & preserves text updates + markPipelineCopiedDirect clears fg:0:107
  const macRes = makeMockRes();
  await handleMarkPipelineAlreadyConfirmed(
    {
      body: {
        clientSheetId: f.clientSheetId,
        clientName: f.clientName,
        rowNum: 4, // stale UI row (rowDelta = 9 - 4 = +5)
        jobUuid: f.jobPipeId,
        updates: [{ cellRef: "C4", value: "0008" }],
      },
    },
    macRes,
    h.sheets
  );
  assert.equal(macRes.statusCode, 200);
  const pipeAfterMac = h.supabase.__getRows("pulse_jobs").find((j) => j.id === f.jobPipeId);
  assert.equal(pipeAfterMac.copied_to_confirmed, "Yes", "C6: Pipeline job marked copied");
  assert.equal(pipeAfterMac.likelihood_pct, 1, "C6: Pipeline likelihood set to 100%");
  assert.equal(pipeAfterMac.project_code, "0008", "C6+M4: stale row C4 update preserved across rowDelta and leading zeros preserved");

  const mpcRes = await markPipelineCopiedDirect({
    clientSheetId: f.clientSheetId,
    pipelineRow: 9,
    jobUuid: f.jobPipeId,
    clientName: f.clientName,
  });
  assert.equal(mpcRes.handled, true);
  const pipeAfterMpc = h.supabase.__getRows("pulse_jobs").find((j) => j.id === f.jobPipeId);
  assert.equal(pipeAfterMpc.custom_formulas?.["fg:0:107"], undefined, "M4: fg:0:107 deleted");

  // 3) H12: deleteJobDirect on slotless job (sheet_row_num: null) returns deletedRowNumber: null and non-zero logical clearedRowsCount
  const delSlotlessRes = await deleteJobDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    targetTab: "Confirmed",
    jobUuid: slotlessDelId,
  });
  assert.equal(delSlotlessRes.handled, true);
  assert.equal(delSlotlessRes.deletedRowNumber, null, "H12: slotless delete returns deletedRowNumber: null instead of 0");
  assert.equal(delSlotlessRes.clearedRowsCount, 2, "H12: slotless delete returns logical clearedRowsCount (1 + childCount = 2)");

  // 4) H12: deleteVariableRetainerSeriesDirect on slotless job with real invoice never emits "on row 0"
  let caughtVarErr = null;
  try {
    await deleteVariableRetainerSeriesDirect({
      clientSheetId: f.clientSheetId,
      clientName: f.clientName,
      jobUuid: varRetSlotlessId,
    });
  } catch (e) {
    caughtVarErr = e;
  }
  assert.ok(caughtVarErr, "Expected blocked error on Variable Retainer with real invoice");
  assert.ok(!String(caughtVarErr.detailError || "").includes("on row 0"), `H12: detailError must not mention row 0, got: ${caughtVarErr.detailError}`);

  assert.equal(h.rawSheets.__calls.length, 0, "Zero Google Sheets calls in Cat13.3");
});
