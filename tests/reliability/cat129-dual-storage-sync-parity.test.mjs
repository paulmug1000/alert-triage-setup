import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {
  buildPureRelationalPhase9TenantFixture,
  makeSyntheticUuid,
} from "./fixtures/format-v2-snapshots.mjs";

const { invalidateSheetContextCache, invalidateMasterEngineCache } = await import("../../services/masterEngineCore.js");
const { invalidateClientRelationalFinancialsCache } = await import("../../services/relationalFinancialsService.js");
const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");
const { invalidateClientNativeMasterCompCache } = await import("../../services/nativeMasterComparisonService.js");
const { invalidateClientRelationalMasterCache } = await import("../../services/relationalMasterService.js");
const { invalidateBudgetSalaryParitySchemaStatusCache } = await import("../../services/budgetSalaryParitySchemaStatus.js");
const { memoryCache } = await import("../../services/cacheService.js");

const {
  syncRetainerPeriodsFromJobSave_,
  buildEvaluatedPureJobUpdatePayloads_,
} = await import("../../services/relationalJobWriteEngine.js");
const {
  updateJobFieldDirect,
  updateJobFieldsDirect,
} = await import("../../services/relationalWorkspaceJobsCoreService.js");
const {
  createOutgoingExpenseCategoryDirect,
  updateOutgoingNoteDirect,
} = await import("../../services/relationalWorkspaceService.js");
const {
  syncFixedRetainerPeriodsAndSeriesDirect_,
} = await import("../../services/relationalRetainersService.js");
const { maybeRenameJobClientOnRepo_ } = await import("../../services/automators/pureInvoiceAutomatorService.js");
const { loadPureAutomatorRepo } = await import("../../services/automators/relationalAutomatorRepo.js");
const { projectPhase8ModelToTabGrid } = await import("../../services/relationalJobsService.js");
const {
  updateViewCellDirect,
  applyExternalSheetJobUpdatesDirect,
} = await import("../../services/relationalViewsService.js");
const { saveBudgetSetupData } = await import("../../services/budgetSetupService.js");
const { saveInitialTaxSetupData } = await import("../../services/taxSetupService.js");
const { reconcileClientOperatingInputsFromGrids } = await import("../../services/relationalInputsService.js");
const { computeJobVectors } = await import("../../services/calcEngine/jobVectors.js");

function resetCaches() {
  invalidateSheetContextCache();
  invalidateClientRelationalFinancialsCache();
  invalidateTenantKeyInfoCache();
  invalidateMasterEngineCache();
  invalidateClientNativeMasterCompCache();
  invalidateClientRelationalMasterCache();
  invalidateBudgetSalaryParitySchemaStatusCache();
  if (typeof memoryCache?.clear === "function") memoryCache.clear();
}

function makeFixedRetainerFixture({ vatValues = ["Yes", "Yes", "Yes"] } = {}) {
  const f = buildPureRelationalPhase9TenantFixture({
    clientName: "Cat129 Retainer Client",
    includeTabHeaders: true,
  });
  const jobId = makeSyntheticUuid(129100);
  const seriesId = makeSyntheticUuid(129101);
  f.tables.pulse_retainer_series = [
    {
      id: seriesId,
      client_id: f.clientId,
      client_name: f.clientName,
      tab_type: "confirmed",
      series_type: "fixed",
      series_key: `fr::r3::kormotech::retainer`,
      customer_name: "Kormotech LLC",
      series_name: "DBA Optimeal",
      vat_applicable: "Yes",
      base_revenue: 2250,
      base_direct_costs: 0,
      billing_interval_months: 1,
      invoice_send_day: 28,
      start_date: "1-Jan-27",
      end_date: "31-Mar-27",
      no_end_date: false,
      metadata: { source: "fixed_retainer_row", sheetRowNum: 3 },
    },
  ];
  const extraFields = {};
  const periods = [];
  const invs = [];
  const months = ["1-Jan-27", "1-Feb-27", "1-Mar-27"];
  const yms = ["2027-01", "2027-02", "2027-03"];

  vatValues.forEach((vat, idx) => {
    const off = idx + 1;
    const pId = makeSyntheticUuid(129110 + idx);
    extraFields[`${off}:0`] = "Kormotech LLC";
    extraFields[`${off}:1`] = "DBA Optimeal";
    extraFields[`${off}:34`] = vat;
    periods.push({
      id: pId,
      client_id: f.clientId,
      client_name: f.clientName,
      tab_type: "confirmed",
      job_id: jobId,
      retainer_series_id: seriesId,
      period_index: idx,
      period_ym: yms[idx],
      customer_name: "Kormotech LLC",
      job_name: "DBA Optimeal",
      project_code: "",
      revenue: 0,
      direct_costs: 0,
      vat_applicable: vat,
      job_type: "",
      product_line: "",
      likelihood_pct: null,
      metadata: {
        sourceRowOffset: off,
        childCols: { "0": "Kormotech LLC", "1": "DBA Optimeal", "34": vat },
      },
    });
    invs.push({
      id: makeSyntheticUuid(129120 + idx),
      client_id: f.clientId,
      client_name: f.clientName,
      job_id: jobId,
      retainer_period_id: pId,
      row_offset: off,
      slot_index: 0,
      slot_order: idx,
      amount: 2250,
      of_which_recharged: 0,
      invoice_ref: `INV-${1696 + idx}`,
      send_date: months[idx],
      days_to_pay: 14,
      status: "Draft",
      cost_month: "",
      description: "",
      is_placeholder: false,
      raw_cells: [2250, `INV-${1696 + idx}`, months[idx], 14, "Draft", "", ""],
      custom_formulas: {},
      field_formulas: {},
      cell_notes: {},
      field_notes: {},
      semantic_formulas: {},
    });
  });

  f.tables.pulse_jobs = [
    {
      id: jobId,
      client_id: f.clientId,
      client_name: f.clientName,
      tab_type: "confirmed",
      retainer_series_id: seriesId,
      retainer_period_ym: "2027-01",
      sort_order: 3,
      sheet_row_num: 3,
      sheet_child_row_count: vatValues.length,
      customer_name: "Kormotech LLC",
      job_name: "DBA Optimeal",
      project_code: "",
      lead_owner: "",
      date_confirmed: "1-Jan-27",
      lead_source: "",
      uneven_split: "",
      revenue: 2250,
      direct_costs: 0,
      recharged_expenses: 0,
      vat_applicable: "Yes",
      job_type: "Retainer",
      product_line: "",
      start_date: "1-Jan-27",
      end_date: "31-Mar-27",
      no_end_date: false,
      likelihood_pct: null,
      copied_to_confirmed: "",
      is_job_costing: false,
      raw_scalars: { "0": "Kormotech LLC", "1": "DBA Optimeal", "32": 2250, "34": "Yes", "35": "Retainer" },
      extra_fields: extraFields,
      custom_formulas: {},
      field_formulas: {},
      cell_notes: {},
      field_notes: {},
      semantic_formulas: {},
    },
  ];
  f.tables.pulse_retainer_periods = periods;
  f.tables.pulse_job_invoices = invs;
  f.tables.pulse_job_expenses = [];
  return { f, jobId, seriesId };
}

test("Cat129.1: Fixed retainer whole-job, single-child, regime-switch VAT & rename sync keep typed and childCols aligned", async () => {
  const { f, jobId } = makeFixedRetainerFixture();
  resetCaches();
  const { supabase } = resetOfflineHarness({
    supabaseSeed: f.tables,
    supabaseOptions: { strictSchema: true },
  });

  // 1) Whole-job VAT switch via fast batch update: Yes -> No across parent + children
  const sbCtx = { clientId: f.clientId, clientName: f.clientName };
  const wholeRes = await updateJobFieldsDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    tabName: "Confirmed",
    jobUuid: jobId,
    rowNum: 3,
    normalizedUpdates: [
      { _coord: { colLetters: "AI", rowNum: 3 }, value: "No" },
      { _coord: { colLetters: "AI", rowNum: 4 }, value: "No" },
      { _coord: { colLetters: "AI", rowNum: 5 }, value: "No" },
      { _coord: { colLetters: "AI", rowNum: 6 }, value: "No" },
    ],
  });
  assert.equal(wholeRes.handled, true);
  assert.equal(wholeRes.success, true);

  let periods = supabase.__getRows("pulse_retainer_periods").sort((a, b) => a.period_index - b.period_index);
  assert.equal(periods.length, 3);
  for (const p of periods) {
    assert.equal(p.vat_applicable, "No", `period ${p.period_ym} typed vat_applicable must be No`);
    assert.equal(p.metadata?.childCols?.["34"], "No", `period ${p.period_ym} childCols[34] must be No`);
  }

  // Verify calcEngine/jobVectors computes £0 VAT on all 3 retainer child invoices
  const jobAfterWhole = supabase.__getRows("pulse_jobs").find((j) => j.id === jobId);
  const invs = supabase.__getRows("pulse_job_invoices").filter((i) => i.job_id === jobId);
  const vecWhole = computeJobVectors({
    jobs: [jobAfterWhole],
    invoices: invs,
    expenses: [],
    retainerPeriods: periods,
    vatRate: 0.2,
    defaultDaysToPay: 30,
  });
  const childVecs = vecWhole.filter((v) => v.isChildRow);
  assert.equal(childVecs.length, 3);
  for (const cv of childVecs) {
    assert.equal(cv.vatApplicable, false, "Retainer child vector must not apply VAT after whole-job switch to No");
    assert.equal(cv.invoiceStreams[0]?.vatOnSent?.amount, 0, "Retainer child invoice VAT must be 0");
    assert.equal(cv.invoiceStreams[0]?.cashGross?.amount, 2250, "Retainer child gross incoming must be 2250 without VAT");
  }

  // 2) Single child-row VAT edit (row 4 / offset 1 only -> Yes) via updateJobFieldDirect
  const singleRes = await updateJobFieldDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    tabName: "Confirmed",
    targetCol: "AI",
    targetRow: 4,
    safeValue: "Yes",
    jobUuid: jobId,
  });
  assert.equal(singleRes.handled, true);
  periods = supabase.__getRows("pulse_retainer_periods").sort((a, b) => a.period_index - b.period_index);
  assert.equal(periods[0].vat_applicable, "Yes", "Period 0 typed VAT must update to Yes");
  assert.equal(periods[0].metadata?.childCols?.["34"], "Yes", "Period 0 childCols[34] must update to Yes");
  assert.equal(periods[1].vat_applicable, "No", "Period 1 must remain No");
  assert.equal(periods[2].vat_applicable, "No", "Period 2 must remain No");

  // Survives re-projection
  const proj = projectPhase8ModelToTabGrid({
    tabName: "Confirmed",
    jobs: [supabase.__getRows("pulse_jobs").find((j) => j.id === jobId)],
    invoicesByJobId: new Map([[jobId, invs]]),
    expensesByJobId: new Map(),
    retainerPeriodsByJobId: new Map([[jobId, periods]]),
    baseValuesGrid: [[]],
    baseFormulasGrid: [[]],
    baseNotesGrid: {},
  });
  assert.equal(proj.valuesGrid[3]?.[34], "Yes", "Re-projection preserves single-row Yes on period 0");
  assert.equal(proj.valuesGrid[4]?.[34], "No", "Re-projection preserves No on period 1");

  // 3) Parent rename must update BOTH typed customer_name/job_name AND childCols["0"]/["1"] WITHOUT clobbering mixed VAT
  const oldJobSnap = supabase.__getRows("pulse_jobs").find((j) => j.id === jobId);
  await syncRetainerPeriodsFromJobSave_(
    supabase,
    sbCtx,
    oldJobSnap,
    {
      ...oldJobSnap,
      customer_name: "Kormotech Renamed",
      job_name: "Optimeal Phase 2",
      vat_applicable: "No",
    },
    periods,
    { hasMutatedChildGrid: false }
  );
  periods = supabase.__getRows("pulse_retainer_periods").sort((a, b) => a.period_index - b.period_index);
  for (const p of periods) {
    assert.equal(p.customer_name, "Kormotech Renamed");
    assert.equal(p.job_name, "Optimeal Phase 2");
    assert.equal(p.metadata?.childCols?.["0"], "Kormotech Renamed", "childCols[0] must mirror customer rename");
    assert.equal(p.metadata?.childCols?.["1"], "Optimeal Phase 2", "childCols[1] must mirror job rename");
  }
  assert.equal(periods[0].vat_applicable, "Yes", "Rename must not clobber period 0 per-period VAT");
  assert.equal(periods[0].metadata?.childCols?.["34"], "Yes", "Rename must not clobber period 0 childCols[34]");

  // 4) Regime switch via mutated grid helper: parent + period 2 become Yes while periods 0 & 1 keep their values
  const regimeJob = supabase.__getRows("pulse_jobs").find((j) => j.id === jobId);
  await syncRetainerPeriodsFromJobSave_(
    supabase,
    sbCtx,
    regimeJob,
    {
      ...regimeJob,
      vat_applicable: "Yes",
      extra_fields: {
        "1:0": "Kormotech Renamed",
        "1:1": "Optimeal Phase 2",
        "1:34": "No",
        "2:0": "Kormotech Renamed",
        "2:1": "Optimeal Phase 2",
        "2:34": "No",
        "3:0": "Kormotech Renamed",
        "3:1": "Optimeal Phase 2",
        "3:34": "Yes",
      },
    },
    periods,
    { hasMutatedChildGrid: true }
  );
  periods = supabase.__getRows("pulse_retainer_periods").sort((a, b) => a.period_index - b.period_index);
  assert.equal(periods[0].vat_applicable, "No");
  assert.equal(periods[1].vat_applicable, "No");
  assert.equal(periods[2].vat_applicable, "Yes");
  assert.equal(periods[2].metadata?.childCols?.["34"], "Yes");
});

test("Cat129.2: Retainer automator creation/rename preserves VAT when extra_fields lacks childCols and cascades customer rename", async () => {
  const { f, jobId, seriesId } = makeFixedRetainerFixture({ vatValues: ["Yes", "Yes"] });
  // Simulate automator-created retainer whose job.extra_fields omitted "1:34" / "2:34"
  delete f.tables.pulse_jobs[0].extra_fields["1:34"];
  delete f.tables.pulse_jobs[0].extra_fields["2:34"];

  resetCaches();
  const { supabase } = resetOfflineHarness({
    supabaseSeed: f.tables,
    supabaseOptions: { strictSchema: true },
  });

  const job = supabase.__getRows("pulse_jobs").find((j) => j.id === jobId);
  const invs = supabase.__getRows("pulse_job_invoices").filter((i) => i.job_id === jobId);
  await syncFixedRetainerPeriodsAndSeriesDirect_(
    supabase,
    { clientId: f.clientId, clientName: f.clientName },
    { tabName: "Confirmed", job, invoices: invs, expenses: [] }
  );

  const periodsAfterSync = supabase.__getRows("pulse_retainer_periods").sort((a, b) => a.period_index - b.period_index);
  assert.equal(periodsAfterSync[0].vat_applicable, "Yes", "Missing extra_fields must not wipe period 0 vat_applicable");
  assert.equal(periodsAfterSync[0].metadata?.childCols?.["34"], "Yes");
  assert.equal(periodsAfterSync[1].vat_applicable, "Yes", "Missing extra_fields must not wipe period 1 vat_applicable");

  // Invoice automator client rename cascades to pulse_retainer_periods and fixed pulse_retainer_series
  const repo = await loadPureAutomatorRepo(
    { clientId: f.clientId, clientName: f.clientName, sheetBridgeMode: "off" },
    { skipBridgeInboundCheck: true }
  );
  const repoJob = repo.getJobs("Confirmed").find((j) => j.id === jobId);
  const renamed = maybeRenameJobClientOnRepo_(
    repo,
    repoJob,
    "Kormotech New Legal Ltd",
    new Map([["inv-1696", "Kormotech New Legal Ltd"]])
  );
  assert.equal(renamed, true);
  await repo.commit();

  const periodsAfterRename = supabase.__getRows("pulse_retainer_periods");
  for (const p of periodsAfterRename) {
    assert.equal(p.customer_name, "Kormotech New Legal Ltd");
    assert.equal(p.metadata?.childCols?.["0"], "Kormotech New Legal Ltd");
  }
  const seriesAfterRename = supabase.__getRows("pulse_retainer_series").find((s) => s.id === seriesId);
  assert.equal(seriesAfterRename?.customer_name, "Kormotech New Legal Ltd");
});

test("Cat129.3: Jobs/invoices/expenses evaluated payload builder, JC likelihood AN->J, external link semantic clear, and automator JC raw_scalars", async () => {
  // 1) buildEvaluatedPureJobUpdatePayloads_ preserves evaluated typed columns alongside semantic/raw
  const origJob = {
    id: makeSyntheticUuid(129200),
    revenue: 0,
    direct_costs: 0,
    likelihood_pct: 0.5,
  };
  const origInv = {
    id: makeSyntheticUuid(129201),
    amount: 0,
    of_which_recharged: 0,
  };
  const origExp = {
    id: makeSyntheticUuid(129202),
    amount: 0,
  };
  const evalOut = {
    job: {
      ...origJob,
      revenue: 5000,
      direct_costs: 1200,
      likelihood_pct: 0.8,
      semantic_formulas: { revenue: "=jc_job_revenue" },
      raw_scalars: { "32": 5000, "33": 1200, "39": 0.8 },
      extra_fields: {},
    },
    invoices: [
      {
        ...origInv,
        amount: 2500,
        semantic_formulas: { amount: "=5000/2" },
        raw_cells: [2500, "INV-1", "1-Jan-27", 30, "Draft", "", ""],
      },
    ],
    expenses: [
      {
        ...origExp,
        amount: 600,
        semantic_formulas: { amount: "=1200/2" },
        raw_cells: ["Desc", 600, "Yes", "1-Jan-27", 30, "Draft", ""],
      },
    ],
  };
  const built = buildEvaluatedPureJobUpdatePayloads_(origJob, [origInv], [origExp], evalOut);
  assert.equal(built.jobPatch.revenue, 5000);
  assert.equal(built.jobPatch.direct_costs, 1200);
  assert.equal(built.jobPatch.likelihood_pct, 0.8);
  assert.equal(built.invoicePatches[0].patch.amount, 2500);
  assert.equal(built.expensePatches[0].patch.amount, 600);

  // 2) Job-costing Pipeline likelihood AN -> J fast path & External Link semantic_formulas clear & syncJobRawScalars
  const f = buildPureRelationalPhase9TenantFixture({
    clientName: "Cat129 JC Client",
    includeTabHeaders: true,
  });
  const jcPipeJobId = makeSyntheticUuid(129210);
  const extConfJobId = makeSyntheticUuid(129211);
  f.tables.pulse_jobs = [
    {
      id: jcPipeJobId,
      client_id: f.clientId,
      client_name: f.clientName,
      tab_type: "pipeline",
      sort_order: 2,
      sheet_row_num: 2,
      sheet_child_row_count: 0,
      customer_name: "JC Prospect",
      job_name: "JC Pipeline Job",
      is_job_costing: true,
      revenue: 10000,
      direct_costs: 4000,
      likelihood_pct: 0.5,
      jc_likelihood_input: 0.5,
      vat_applicable: "Yes",
      raw_scalars: { "0": "JC Prospect", "1": "JC Pipeline Job", "9": 0.5, "32": 10000, "34": "Yes", "39": 0.5 },
      custom_formulas: { "0:39": "=J2" },
      field_formulas: { likelihood_pct: "=J2" },
      semantic_formulas: { likelihood_pct: "=jc_likelihood_input" },
      extra_fields: {},
      cell_notes: {},
      field_notes: {},
    },
    {
      id: extConfJobId,
      client_id: f.clientId,
      client_name: f.clientName,
      tab_type: "confirmed",
      sort_order: 2,
      sheet_row_num: 2,
      sheet_child_row_count: 0,
      customer_name: "Ext Client",
      job_name: "Ext Linked Job",
      is_job_costing: false,
      revenue: 1000,
      direct_costs: 200,
      vat_applicable: "Yes",
      raw_scalars: { "0": "Ext Client", "1": "Ext Linked Job", "32": 1000, "33": 200, "34": "Yes" },
      custom_formulas: { "0:32": "=1000", "fg:0:32": "=1000" },
      field_formulas: { revenue: "=1000" },
      semantic_formulas: { revenue: "=1000", _exact: { revenue: 1000 } },
      extra_fields: {},
      cell_notes: {},
      field_notes: {},
    },
  ];
  f.tables.pulse_job_invoices = [];
  f.tables.pulse_job_expenses = [];

  resetCaches();
  const { supabase } = resetOfflineHarness({
    supabaseSeed: f.tables,
    supabaseOptions: { strictSchema: true },
  });

  const fastRes = await updateJobFieldDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    tabName: "Pipeline",
    targetCol: "AN",
    targetRow: 2,
    safeValue: "80%",
    jobUuid: jcPipeJobId,
  });
  assert.equal(fastRes.handled, true);
  assert.equal(fastRes.success, true);

  const jcAfter = supabase.__getRows("pulse_jobs").find((j) => j.id === jcPipeJobId);
  assert.equal(jcAfter.jc_likelihood_input, 0.8);
  assert.equal(jcAfter.likelihood_pct, 0.8);
  assert.equal(jcAfter.raw_scalars["9"], 0.8);
  assert.equal(jcAfter.raw_scalars["39"], 0.8);

  const extRes = await applyExternalSheetJobUpdatesDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    jobUpdates: [{ jobId: extConfJobId, revenue: 3500 }],
  });
  assert.equal(extRes.handled, true, `applyExternalSheetJobUpdatesDirect returned: ${JSON.stringify(extRes)}`);
  assert.equal(extRes.updatedCount, 1);
  const extAfter = supabase.__getRows("pulse_jobs").find((j) => j.id === extConfJobId);
  assert.equal(extAfter.revenue, 3500, `extRes=${JSON.stringify(extRes)}, extAfter=${JSON.stringify(extAfter)}`);
  assert.equal(extAfter.raw_scalars["32"], 3500);
  assert.equal(extAfter.semantic_formulas?.revenue, undefined, "Stale semantic_formulas.revenue must be cleared");
  assert.equal(extAfter.semantic_formulas?._exact?.revenue, undefined);

  // Automator repo syncJobRawScalars covers jc_start_date/jc_end_date/jc_inv_no
  const repo = await loadPureAutomatorRepo(
    { clientId: f.clientId, clientName: f.clientName, sheetBridgeMode: "off" },
    { includePipeline: true, skipBridgeInboundCheck: true }
  );
  const repoJc = repo.getJobs("Pipeline").find((j) => j.id === jcPipeJobId);
  repo.syncJobRawScalars(repoJc, { jc_start_date: "", jc_inv_no: "INV-999" });
  assert.equal(repoJc.raw_scalars["5"], "");
  assert.equal(repoJc.raw_scalars["22"], "INV-999");
});

test("Cat129.4: Outgoings raw_scalars completeness & out-of-window monthly_ym_amounts preservation", async () => {
  const f = buildPureRelationalPhase9TenantFixture({
    clientName: "Cat129 Outgoings Client",
    includeTabHeaders: true,
  });
  const hdrObj = { "0": "Category", "1": "VAT", "2": "Inv", "3": "Pay", "4": "Del%", "5": "COGS" };
  for (let m = 0; m < 36; m++) {
    const col = m < 12 ? 6 + m : m < 24 ? 21 + (m - 12) : 36 + (m - 24);
    const dt = new Date(Date.UTC(2025, 3 + m, 1));
    const lbl = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][dt.getUTCMonth()];
    hdrObj[String(col)] = `${lbl} ${String(dt.getUTCFullYear()).slice(-2)}`;
  }
  f.tables.pulse_nb_to_find[0].outgoings_rollups = { rowCount: 305, rows: { "0": hdrObj } };
  const r112Id = makeSyntheticUuid(129301);
  f.tables.pulse_outgoing_items = [
    {
      id: makeSyntheticUuid(129300),
      client_id: f.clientId,
      client_name: f.clientName,
      section: "making_up_cos",
      sort_order: 111,
      sheet_row_num: 111,
      name: "",
      vat_applicable: "No",
      invoice_timing: "Curr",
      payment_timing: "Curr",
      delivery_pct: 0,
      is_hidden: false,
      is_system_row: true,
      monthly_amounts: {},
      monthly_ym_amounts: {},
      fy_totals: {},
      raw_scalars: {},
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
    {
      id: r112Id,
      client_id: f.clientId,
      client_name: f.clientName,
      section: "making_up_cos",
      sort_order: 112,
      sheet_row_num: 112,
      name: "0%",
      vat_applicable: "No",
      invoice_timing: "Curr",
      payment_timing: "Curr",
      delivery_pct: 0,
      is_hidden: false,
      is_system_row: false,
      monthly_amounts: {},
      monthly_ym_amounts: { "2024-03": 999 },
      fy_totals: {},
      raw_scalars: { "0": "0" },
      custom_formulas: {},
      cell_notes: { "6": "OLD NOTE" },
      field_formulas: {},
      field_notes: {},
    },
  ];

  resetCaches();
  const { supabase } = resetOfflineHarness({
    supabaseSeed: f.tables,
    supabaseOptions: {
      strictSchema: true,
      rpcHandlers: {
        pulse_allocate_sheet_rows: async ({ p_client_id, p_min_row = 126, p_max_row = 224 }, sb) => {
          const { data: rows } = await sb
            .from("pulse_outgoing_items")
            .select("sheet_row_num")
            .eq("client_id", p_client_id)
            .gte("sheet_row_num", p_min_row)
            .lte("sheet_row_num", p_max_row);
          const used = new Set((rows || []).map((r) => Number(r.sheet_row_num)));
          for (let r = p_min_row; r <= p_max_row; r++) {
            if (!used.has(r)) return { data: [r], error: null };
          }
          return { data: null, error: { message: "No free rows" } };
        },
      },
    },
  });

  const catRes = await createOutgoingExpenseCategoryDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    category: "Cloud Hosting",
    vat: "Yes",
    deliveryPct: "0%",
  });
  assert.equal(catRes.handled, true);
  assert.equal(catRes.success, true);

  const createdExp = supabase
    .__getRows("pulse_outgoing_items")
    .find((r) => r.section === "expense" && r.name === "Cloud Hosting");
  assert.equal(createdExp?.raw_scalars?.["2"], "Curr", "Created outgoing expense must store raw_scalars['2']");
  assert.equal(createdExp?.raw_scalars?.["3"], "Curr", "Created outgoing expense must store raw_scalars['3']");

  // Row 111 cleared blocks writes ZERO to Row 112 and must preserve out-of-window monthly_ym_amounts ("2024-03": 999)
  const noteRes = await updateOutgoingNoteDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    outgoingItemUuid: makeSyntheticUuid(129300),
    sheetRow: 111,
    colLetter: "G",
    blocks: [],
    topNote: "",
  });
  assert.equal(noteRes.handled, true);
  const r112After = supabase.__getRows("pulse_outgoing_items").find((r) => r.id === r112Id);
  assert.equal(r112After.monthly_ym_amounts?.["2024-03"], 999, "Out-of-window monthly_ym_amounts must be preserved on R112 ZERO write");
});

test("Cat129.5: Budget salary parity sync (updateViewCellDirect, saveBudgetSetupData, inbound Budget reconcile) & taxSetupService semantic_formula", async () => {
  const f = buildPureRelationalPhase9TenantFixture({
    clientName: "Cat129 Budget Tax Client",
    includeTabHeaders: true,
  });
  f.tables.clients[0].metadata = { ...(f.tables.clients[0].metadata || {}), jobCosting: false };
  f.tables.tenant_key_info[0].fy_start_date = "2026-04-01";
  f.tables.tenant_key_info[0].tax_payment_method = "Standard";
  const salId = makeSyntheticUuid(129400);
  const cosId = makeSyntheticUuid(129401);
  f.tables.pulse_budget_items = [
    {
      id: salId,
      client_id: f.clientId,
      client_name: f.clientName,
      section: "salary",
      sort_order: 0,
      sheet_row_num: 59,
      fy_start_ym: "2026-04",
      name: "Alice Engineer",
      equiv_salary: 40000,
      fte_salary: 50000,
      fte: 0.8,
      pension_opt_in: true,
      start_date: "1-Apr-26",
      end_date: "",
      delivery_pct: 1,
      making_up_cos_pct: 0,
      monthly_values: {},
      monthly_ym_values: {},
      fy_totals: {},
      raw_scalars: { "0": "Alice Engineer", "1": 40000, "2": "1-Apr-26", "3": "", "4": 1, _fteSalary: 50000, _fte: 0.8, _pensionOptIn: true },
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
    {
      id: cosId,
      client_id: f.clientId,
      client_name: f.clientName,
      section: "making_up_cos",
      sort_order: 0,
      sheet_row_num: 142,
      name: "Making up CoS",
      equiv_salary: 0,
      fte_salary: null,
      fte: 1,
      pension_opt_in: true,
      delivery_pct: 0,
      making_up_cos_pct: 0.25,
      monthly_values: {},
      monthly_ym_values: {},
      fy_totals: {},
      raw_scalars: { "0": "Making up CoS", "1": 0.25, _pctByFy: { "2026-04": 0.25, "2027-04": 0.3 } },
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
  ];
  f.tables.pulse_cash_adjustments = [
    {
      id: makeSyntheticUuid(129410),
      client_id: f.clientId,
      client_name: f.clientName,
      sheet_row_num: 19,
      sheet_col_idx: 9,
      period_ym: "2026-12",
      line_key: "Corp tax",
      section_key: "primary",
      semantic_line_key: "primary::corp_tax",
      formula: "=-Performance!N63",
      semantic_formula: "=-pl.corp_tax_accrual[offset:-1]",
      raw_value: -1000,
      numeric_value: -1000,
      cell_note: "",
    },
  ];

  resetCaches();
  const { supabase } = resetOfflineHarness({
    supabaseSeed: f.tables,
    supabaseOptions: { strictSchema: true },
  });

  // 1) updateViewCellDirect on Budget Col B (equiv_salary) updates fte_salary & _fteSalary using FTE=0.8
  const budEdit = await updateViewCellDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    screenTab: "budget",
    rowNum: 59,
    colIdx: 1,
    value: 48000,
    budgetItemUuid: salId,
  });
  assert.equal(budEdit.handled, true);
  let salRow = supabase.__getRows("pulse_budget_items").find((b) => b.id === salId);
  assert.equal(salRow.equiv_salary, 48000);
  assert.equal(salRow.fte_salary, 60000, "fte_salary must recompute to 48000 / 0.8 = 60000");
  assert.equal(salRow.raw_scalars?._fteSalary, 60000);

  // 2) saveBudgetSetupData keeps fte_salary & _fteSalary aligned with submitted equivSalary (64000 / 0.8 = 80000)
  const fy1Months = Array.from({ length: 12 }, (_, i) => ({
    monthKey: `2026-${String(4 + i > 12 ? 4 + i - 12 : 4 + i).padStart(2, "0")}`.replace(/^2026-0([1-3])$/, "2027-0$1"),
  }));
  await saveBudgetSetupData({
    clientName: f.clientName,
    masterSheetId: f.masterSheetId,
    fy1Months,
    salaryRows: [
      {
        name: "Alice Engineer",
        equivSalary: 64000,
        startDate: "2026-04-01",
        endDate: "",
        deliveryPct: 100,
        monthlyValues: {},
      },
    ],
    makingUpCosPct: 25,
  });
  salRow = supabase.__getRows("pulse_budget_items").find((b) => b.section === "salary" && b.sheet_row_num === 59);
  assert.equal(salRow.equiv_salary, 64000);
  assert.equal(salRow.fte_salary, 80000, "saveBudgetSetupData must sync fte_salary = 64000 / 0.8 = 80000");
  assert.equal(salRow.raw_scalars?._fteSalary, 80000);

  // 3) Inbound Budget reconciliation syncs equiv_salary change into fte_salary & preserves _pctByFy on Making up CoS
  const budGridValues = [];
  for (let r = 0; r <= 145; r++) budGridValues.push([]);
  budGridValues[0][6] = "Apr 26";
  budGridValues[58] = ["Alice Engineer", 72000, "1-Apr-26", "", 1];
  budGridValues[141] = ["Making up CoS", 0.3];
  const ctx = {
    clientId: f.clientId,
    clientName: f.clientName,
    clientSheetId: f.clientSheetId,
    masterSheetId: f.masterSheetId,
    rollups: {},
  };
  await reconcileClientOperatingInputsFromGrids(ctx, ["Budget"], {
    preloadedGrids: {
      Budget: { values: budGridValues, formulas: budGridValues, notes: {} },
    },
  });
  salRow = supabase.__getRows("pulse_budget_items").find((b) => b.section === "salary" && b.sheet_row_num === 59);
  assert.equal(salRow.equiv_salary, 72000);
  assert.equal(salRow.fte_salary, 90000, "Inbound Budget edit 72000 with FTE=0.8 must update fte_salary to 90000");
  assert.equal(salRow.raw_scalars?._fteSalary, 90000);

  const cosAfter = supabase.__getRows("pulse_budget_items").find((b) => b.section === "making_up_cos" && b.sheet_row_num === 142);
  assert.equal(cosAfter.raw_scalars?._pctByFy?.["2027-04"], 0.3, "Inbound Budget reconcile must preserve FY2 _pctByFy");

  // 4) saveInitialTaxSetupData with corpTaxAmount=0 clears stale semantic_formula when setting formula=""
  await saveInitialTaxSetupData({
    clientName: f.clientName,
    masterSheetId: f.masterSheetId,
    corpTaxAmount: 0,
    vatSlots: [],
  });
  const corpTaxAdj = supabase
    .__getRows("pulse_cash_adjustments")
    .find((a) => Number(a.sheet_row_num) === 19 && Number(a.sheet_col_idx) === 9);
  assert.equal(corpTaxAdj.formula, "");
  assert.equal(corpTaxAdj.semantic_formula, "", "Stale semantic_formula must be cleared when formula is cleared");
});
