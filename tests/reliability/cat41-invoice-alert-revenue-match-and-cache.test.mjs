import {
  resetOfflineHarness,
} from "./helpers/offline-harness.mjs";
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

import {
  buildPureRelationalPhase9TenantFixture,
  makeSyntheticUuid,
} from "./fixtures/format-v2-snapshots.mjs";

const { invalidateSheetContextCache } = await import("../../services/masterEngineService.js");
const { invalidateMasterEngineCache } = await import("../../services/masterEngineCore.js");
const { invalidateClientRelationalFinancialsCache } = await import("../../services/relationalFinancialsService.js");
const { invalidateClientRelationalReconCache } = await import("../../services/relationalReconService.js");
const { invalidateClientRelationalMasterCache } = await import("../../services/relationalMasterService.js");
const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");
const { invalidateClientYmLookupsCache } = await import("../../services/relationalWorkspaceService.js");
const { invalidateClientNativeMasterCompCache } = await import("../../services/nativeMasterComparisonService.js");
const { invalidateClientRelationalDiscrepanciesCache } = await import("../../services/relationalComparisonEngine.js");
const { invalidatePrecomputedMemoryCache } = await import("../../services/triageShared.js");
const { memoryCache } = await import("../../services/cacheService.js");

const { buildInvoiceRevenueMatchPrompt_ } = await import("../../services/triageAnalyzerService.js");
const { applyTriageCellUpdatesDirect } = await import("../../services/relationalTriageService.js");
const { resolveLiveInvoiceSlot_ } = await import("../../services/workspacesShared.js");

function clearAllCaches() {
  invalidateSheetContextCache();
  invalidateMasterEngineCache();
  invalidateClientRelationalFinancialsCache();
  invalidateClientRelationalReconCache();
  invalidateClientRelationalMasterCache();
  invalidateTenantKeyInfoCache();
  invalidateClientYmLookupsCache();
  invalidateClientNativeMasterCompCache();
  invalidateClientRelationalDiscrepanciesCache();
  invalidatePrecomputedMemoryCache();
  if (typeof memoryCache?.clear === "function") memoryCache.clear();
}

function makePureRelFixture() {
  const f = buildPureRelationalPhase9TenantFixture();
  f.tables.clients[0] = {
    ...f.tables.clients[0],
    phase9_calc_mode: "pure_relational",
    jobs_write_mode: "relational_direct",
    jobs_mode: "relational",
    jobs_read_mode: "relational",
    inputs_mode: "relational",
    inputs_read_mode: "relational",
    financials_mode: "relational",
    financials_read_mode: "relational",
    recon_mode: "relational",
    recon_read_mode: "relational",
    client_compute_mode: "native",
    master_compute_mode: "native",
    calc_exec_mode: "relational",
    comparison_exec_mode: "relational",
    sync_orchestrator_mode: "native",
    connector_pull_mode: "native",
    automator_exec_mode: "native",
    proactive_exec_mode: "relational",
    grid_storage_retired: true,
  };
  f.tables.pulse_jobs = [];
  f.tables.pulse_job_invoices = [];
  f.tables.pulse_job_expenses = [];
  f.tables.pulse_retainer_series = [];
  f.tables.pulse_retainer_periods = [];
  f.tables.alert_memory = [];
  return f;
}

function makeStrictHarness(fixture) {
  clearAllCaches();
  const h = resetOfflineHarness({
    supabaseSeed: fixture.tables,
    supabaseOptions: { strictSchema: true },
    sheetsOptions: { emulateUserEnteredCoercion: true },
  });
  h.rawSheets.__failNext({
    method: "*",
    error: new Error("Cat41 zero-Sheets guard: rawSheets must never be called in pure_relational mode"),
  });
  return h;
}

function makeJobRow(f, { id, rowNum, customer = "Poppin Candy Limited", jobName = "Klaviyo Support", revenue = 3250, recharged = 0, isJobCosting = false, fixedVariable = "" } = {}) {
  return {
    id,
    client_id: f.clientId,
    client_name: f.clientName,
    tab_type: "confirmed",
    retainer_series_id: null,
    retainer_period_ym: "",
    sort_order: rowNum,
    sheet_row_num: rowNum,
    sheet_child_row_count: 0,
    customer_name: customer,
    job_name: jobName,
    project_code: "",
    lead_owner: "",
    date_confirmed: "",
    lead_source: "",
    uneven_split: "",
    revenue,
    direct_costs: 0,
    recharged_expenses: recharged,
    vat_applicable: "Yes",
    job_type: fixedVariable ? "Retainer" : "Project",
    product_line: "",
    start_date: "1-Dec-26",
    end_date: "31-Dec-26",
    no_end_date: false,
    likelihood_pct: null,
    copied_to_confirmed: "",
    is_job_costing: isJobCosting,
    jc_start_date: "",
    jc_end_date: "",
    jc_fixed_variable: fixedVariable,
    jc_job_revenue: isJobCosting ? revenue : null,
    jc_likelihood_input: null,
    jc_contractor_costs: null,
    jc_external_costs: null,
    jc_prop_succ_fee_pct: null,
    jc_prop_succ_fee_rec: "",
    jc_inv_no: "",
    raw_scalars: isJobCosting
      ? {
          0: customer,
          1: jobName,
          8: revenue,
          16: fixedVariable,
          17: recharged,
          32: revenue,
          34: "Yes",
          35: fixedVariable ? "Retainer" : "Project",
          37: 46357,
          38: 46387,
        }
      : {
          0: customer,
          1: jobName,
          16: fixedVariable,
          17: recharged,
          32: revenue,
          34: "Yes",
          35: fixedVariable ? "Retainer" : "Project",
          37: 46357,
          38: 46387,
        },
    custom_formulas: isJobCosting ? { "0:32": '=if(I2=0,"",I2)' } : {},
    field_formulas: {},
    extra_fields: {},
    cell_notes: {},
    field_notes: {},
  };
}

function makeInvoiceRow(f, { id, jobId, invoiceRef = "2007", amount = 3250, ofWhichRecharged = 0, status = "Sent", rowOffset = 0, slotIndex = 0 } = {}) {
  return {
    id,
    client_id: f.clientId,
    client_name: f.clientName,
    job_id: jobId,
    row_offset: rowOffset,
    slot_index: slotIndex,
    slot_order: rowOffset * 3 + slotIndex,
    is_placeholder: false,
    amount,
    invoice_ref: invoiceRef,
    send_date: "1-Dec-26",
    days_to_pay: 30,
    status,
    of_which_recharged: ofWhichRecharged,
    cost_month: "",
    description: "",
    raw_cells: [amount, invoiceRef, 46357, 30, status, ofWhichRecharged || "", ""],
    custom_formulas: {},
    field_formulas: {},
    cell_notes: {},
    field_notes: {},
  };
}

test("Cat41.1: buildInvoiceRevenueMatchPrompt_ evaluates increases, decreases, recharged offsets, and exclusions", () => {
  const baseArgs = {
    updatesInvoiceAmount: true,
    isFixedRetainer: false,
    isVariableRetainer: false,
    isOnlyInvoiceOnJob: true,
    otherNonAutoInvoiceTotal: 0,
    invoiceNo: "2007",
    jobName: "Klaviyo Support",
    clientName: "Poppin Candy Limited",
    parentRowNum: 1768,
    currentInvoiceAmount: 3250,
    newInvoiceAmount: 3750,
    currentOfWhichRechgd: 0,
    currentJobRevenue: 3250,
    isJobCosting: false,
  };

  // Increase on single full-revenue invoice
  const inc = buildInvoiceRevenueMatchPrompt_(baseArgs);
  assert.equal(inc?.invoiceNo, "2007");
  assert.equal(inc?.currentInvoiceAmount, 3250);
  assert.equal(inc?.newInvoiceAmount, 3750);
  assert.equal(inc?.currentJobRevenue, 3250);
  assert.equal(inc?.newJobRevenue, 3750);
  assert.equal(inc?.currentOfWhichRechgd, 0);

  // Decrease on single full-revenue invoice
  const dec = buildInvoiceRevenueMatchPrompt_({
    ...baseArgs,
    newInvoiceAmount: 2750,
  });
  assert.equal(dec?.currentInvoiceAmount, 3250);
  assert.equal(dec?.newInvoiceAmount, 2750);
  assert.equal(dec?.newJobRevenue, 2750);

  // Recharged portion present: gross £3,450 = £3,250 fee + £200 recharged -> updated to £3,950 => new fee = £3,750
  const withRech = buildInvoiceRevenueMatchPrompt_({
    ...baseArgs,
    currentInvoiceAmount: 3450,
    newInvoiceAmount: 3950,
    currentOfWhichRechgd: 200,
  });
  assert.equal(withRech?.currentJobRevenue, 3250);
  assert.equal(withRech?.newJobRevenue, 3750);
  assert.equal(withRech?.currentOfWhichRechgd, 200);

  // Exclusions
  assert.equal(
    buildInvoiceRevenueMatchPrompt_({ ...baseArgs, isFixedRetainer: true }),
    null,
    "Fixed-schedule retainers must be excluded"
  );
  assert.equal(
    buildInvoiceRevenueMatchPrompt_({ ...baseArgs, isOnlyInvoiceOnJob: false }),
    null,
    "Jobs with other real invoices must be excluded"
  );
  assert.equal(
    buildInvoiceRevenueMatchPrompt_({ ...baseArgs, otherNonAutoInvoiceTotal: 500 }),
    null,
    "Multi-invoice jobs (manual placeholder/other amount) must be excluded"
  );
  assert.equal(
    buildInvoiceRevenueMatchPrompt_({ ...baseArgs, currentInvoiceAmount: 1625 }),
    null,
    "Partial invoices (currentFee !== currentJobRevenue) must be excluded"
  );
  assert.equal(
    buildInvoiceRevenueMatchPrompt_({ ...baseArgs, updatesInvoiceAmount: false }),
    null,
    "Options not updating invoice amount must be excluded"
  );
});

test("Cat41.2: applyTriageCellUpdatesDirect updates invoice + job revenue when updateJobRevenue=true (increase & decrease without bogus placeholder)", async () => {
  const f = makePureRelFixture();
  const jobId = makeSyntheticUuid(41001);
  const invId = makeSyntheticUuid(41002);
  f.tables.pulse_jobs.push(makeJobRow(f, { id: jobId, rowNum: 100, revenue: 3250 }));
  f.tables.pulse_job_invoices.push(makeInvoiceRow(f, { id: invId, jobId, invoiceRef: "2007", amount: 3250 }));

  const h = makeStrictHarness(f);

  // 1) Increase 3250 -> 3750 with updateJobRevenue: true
  const resInc = await applyTriageCellUpdatesDirect({
    clientSheetId: f.clientSheetId,
    masterSheetId: f.masterSheetId,
    clientName: f.clientName,
    updateJobRevenue: true,
    option: {
      optionId: 1,
      matchType: "existing_job",
      jobRow: 100,
      jobName: "Klaviyo Support",
      recommendedActions: ["write 3750.00 to AP100"],
    },
    alert: {
      type: "invoice",
      sheetName: "InvComp",
      clientName: f.clientName,
      summary: { invoiceNo: "2007", amount: 3750, client: "Poppin Candy Limited" },
    },
  });

  assert.equal(resInc.success, true);
  assert.equal(resInc.clientSheetId, f.clientSheetId);
  assert.equal(resInc.updatedJobRevenue, true);
  let jobRow = h.supabase.__getRows("pulse_jobs").find((j) => j.id === jobId);
  let invRows = h.supabase.__getRows("pulse_job_invoices").filter((i) => i.job_id === jobId);
  assert.equal(Number(jobRow.revenue), 3750);
  assert.equal(Number(invRows.find((i) => i.id === invId)?.amount), 3750);
  assert.equal(invRows.some((i) => i.is_placeholder), false, "No placeholder created when revenue increases to match");

  // 2) Decrease 3750 -> 2750 with updateJobRevenue: true -> must NOT create PLACE-INV placeholder!
  const resDec = await applyTriageCellUpdatesDirect({
    clientSheetId: f.clientSheetId,
    masterSheetId: f.masterSheetId,
    clientName: f.clientName,
    updateJobRevenue: true,
    option: {
      optionId: 1,
      matchType: "existing_job",
      jobRow: 100,
      jobName: "Klaviyo Support",
      recommendedActions: ["write 2750.00 to AP100"],
    },
    alert: {
      type: "invoice",
      sheetName: "InvComp",
      clientName: f.clientName,
      summary: { invoiceNo: "2007", amount: 2750, client: "Poppin Candy Limited" },
    },
  });

  assert.equal(resDec.success, true);
  assert.equal(resDec.updatedJobRevenue, true);
  jobRow = h.supabase.__getRows("pulse_jobs").find((j) => j.id === jobId);
  invRows = h.supabase.__getRows("pulse_job_invoices").filter((i) => i.job_id === jobId);
  assert.equal(Number(jobRow.revenue), 2750);
  assert.equal(Number(invRows.find((i) => i.id === invId)?.amount), 2750);
  assert.equal(invRows.some((i) => i.is_placeholder), false, "Updating job revenue to match decreased invoice must suppress placeholder generation");
});

test("Cat41.3: applyTriageCellUpdatesDirect keeps job revenue (and blocks variable retainer auto-adjust) when keepJobRevenue=true, and guards multi-invoice jobs", async () => {
  const f = makePureRelFixture();
  const jobId = makeSyntheticUuid(41011);
  const invId = makeSyntheticUuid(41012);
  f.tables.pulse_jobs.push(makeJobRow(f, { id: jobId, rowNum: 101, revenue: 3250, fixedVariable: "Variable" }));
  f.tables.pulse_job_invoices.push(makeInvoiceRow(f, { id: invId, jobId, invoiceRef: "2008", amount: 3250 }));

  const h = makeStrictHarness(f);

  const resKeep = await applyTriageCellUpdatesDirect({
    clientSheetId: f.clientSheetId,
    masterSheetId: f.masterSheetId,
    clientName: f.clientName,
    keepJobRevenue: true,
    option: {
      optionId: 1,
      matchType: "existing_job",
      jobRow: 101,
      jobName: "Klaviyo Support",
      recommendedActions: ["write 2750.00 to AP101"],
    },
    alert: {
      type: "invoice",
      sheetName: "InvComp",
      clientName: f.clientName,
      summary: { invoiceNo: "2008", amount: 2750, client: "Poppin Candy Limited" },
    },
  });

  assert.equal(resKeep.success, true);
  assert.equal(resKeep.updatedJobRevenue, false);
  const jobRow = h.supabase.__getRows("pulse_jobs").find((j) => j.id === jobId);
  const invRow = h.supabase.__getRows("pulse_job_invoices").find((i) => i.id === invId);
  assert.equal(Number(jobRow.revenue), 3250, "Job revenue must remain 3250 when keepJobRevenue=true");
  assert.equal(Number(invRow.amount), 2750);

  // Server-side multi-invoice guard: even with updateJobRevenue=true, do not overwrite revenue when a second real invoice exists
  const fMulti = makePureRelFixture();
  const mJobId = makeSyntheticUuid(41013);
  const mInv1 = makeSyntheticUuid(41014);
  const mInv2 = makeSyntheticUuid(41015);
  fMulti.tables.pulse_jobs.push(makeJobRow(fMulti, { id: mJobId, rowNum: 103, revenue: 4000 }));
  fMulti.tables.pulse_job_invoices.push(
    makeInvoiceRow(fMulti, { id: mInv1, jobId: mJobId, invoiceRef: "2010", amount: 2000, slotIndex: 0 }),
    makeInvoiceRow(fMulti, { id: mInv2, jobId: mJobId, invoiceRef: "2011", amount: 2000, slotIndex: 1 })
  );
  const hMulti = makeStrictHarness(fMulti);
  const resMulti = await applyTriageCellUpdatesDirect({
    clientSheetId: fMulti.clientSheetId,
    masterSheetId: fMulti.masterSheetId,
    clientName: fMulti.clientName,
    updateJobRevenue: true,
    option: {
      optionId: 1,
      matchType: "existing_job",
      jobRow: 103,
      jobName: "Klaviyo Support",
      recommendedActions: ["write 2500.00 to AP103"],
    },
    alert: {
      type: "invoice",
      sheetName: "InvComp",
      clientName: fMulti.clientName,
      summary: { invoiceNo: "2010", amount: 2500, client: "Poppin Candy Limited" },
    },
  });
  assert.equal(resMulti.success, true);
  assert.equal(resMulti.updatedJobRevenue, false);
  const mJobAfter = hMulti.supabase.__getRows("pulse_jobs").find((j) => j.id === mJobId);
  assert.equal(Number(mJobAfter.revenue), 4000, "Multi-invoice job revenue must not be overwritten server-side");
});

test("Cat41.4: applyTriageCellUpdatesDirect updates jc_job_revenue and preserves =if(I2=0,\"\",I2) on Job Costing jobs", async () => {
  const f = makePureRelFixture();
  const jobId = makeSyntheticUuid(41021);
  const invId = makeSyntheticUuid(41022);
  f.tables.pulse_jobs.push(makeJobRow(f, { id: jobId, rowNum: 102, revenue: 3250, isJobCosting: true }));
  f.tables.pulse_job_invoices.push(makeInvoiceRow(f, { id: invId, jobId, invoiceRef: "2009", amount: 3250 }));

  const h = makeStrictHarness(f);

  const res = await applyTriageCellUpdatesDirect({
    clientSheetId: f.clientSheetId,
    masterSheetId: f.masterSheetId,
    clientName: f.clientName,
    updateJobRevenue: true,
    option: {
      optionId: 1,
      matchType: "existing_job",
      jobRow: 102,
      jobName: "Klaviyo Support",
      recommendedActions: ["write 3750.00 to AP102"],
    },
    alert: {
      type: "invoice",
      sheetName: "InvComp",
      clientName: f.clientName,
      summary: { invoiceNo: "2009", amount: 3750, client: "Poppin Candy Limited" },
    },
  });

  assert.equal(res.success, true);
  assert.equal(res.updatedJobRevenue, true);
  const jobRow = h.supabase.__getRows("pulse_jobs").find((j) => j.id === jobId);
  assert.equal(Number(jobRow.jc_job_revenue), 3750);
  assert.equal(Number(jobRow.revenue), 3750);
});

test("Cat41.5: resolveLiveInvoiceSlot_ normalizes leading # on invoice refs", async () => {
  const rows = [
    Array(65).fill(""),
    Array(65).fill(""),
  ];
  rows[0][0] = "Client";
  rows[0][1] = "Job";
  rows[1][0] = "Poppin Candy Limited";
  rows[1][1] = "Klaviyo Support";
  rows[1][41] = 3250;
  rows[1][42] = "2007";
  rows[1][48] = 500;
  rows[1][49] = "2099";

  const resolved = await resolveLiveInvoiceSlot_(
    null,
    "sheet-id",
    "Confirmed",
    [2],
    2,
    2,
    { invoiceNo: "#2007", amount: 3250, status: "Sent" },
    { cachedAllRows: rows, inMemoryOnly: true }
  );

  assert.equal(resolved.rowNum, 2);
  assert.equal(resolved.slotNum, 1);
});

test("Cat41.6: Structural guard verifies Alert and Task revenue-match modals read currentInvoiceAmount, newInvoiceAmount, and invoiceNo", () => {
  const triageView = fs.readFileSync(
    path.join(process.cwd(), "components/TriageAnalysisView.jsx"),
    "utf8"
  );
  const tasksView = fs.readFileSync(
    path.join(process.cwd(), "components/TasksView.jsx"),
    "utf8"
  );

  for (const [label, src] of [
    ["TriageAnalysisView.jsx", triageView],
    ["TasksView.jsx", tasksView],
  ]) {
    assert.match(src, /prompt\?\.currentInvoiceAmount/, `${label} must read prompt?.currentInvoiceAmount`);
    assert.match(src, /prompt\?\.newInvoiceAmount/, `${label} must read prompt?.newInvoiceAmount`);
    assert.match(src, /prompt\?\.invoiceNo/, `${label} must read prompt?.invoiceNo`);
  }
});
