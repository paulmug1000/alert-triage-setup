/**
 * ============================================================================
 * CAT237: UNIFIED DUAL DIRECT COSTS (WAVE 10 / MIGRATION 0096)
 * ============================================================================
 */
import test from "node:test";
import assert from "node:assert/strict";
import { computeJobVectors, computeCalcsRollups } from "../../services/calcEngine/jobVectors.js";
import { computeOutgoingsRollups, computeNbToFind } from "../../services/calcEngine/outgoingsCalc.js";
import { computePerformance } from "../../services/calcEngine/statementsCalc.js";
import { computeFyCalendar } from "../../services/tenantKeyInfoService.js";
import { computeJobFeeAndMarginForCommission, computeCommissionAgreementTotal } from "../../services/commissionsScheduleEngine.js";
import { computeDualBucketExpenseSummary, classifyExpenseCostCategoryFromCoa } from "../../utils/directCostCategoryHelper.js";
import { BUILTIN_STANDARD_NEW_CLIENT_DEFAULTS, BUILTIN_SELF_SERVE_NEW_CLIENT_DEFAULTS } from "../../utils/newClientDefaultsConfig.js";
import {
  resolveWave10JobColumnVisibility,
  buildWave10JobRowFormulas,
  rewriteCalcsIncomeFormulaToPassthroughColQ,
  buildWave10CalcsContractorRollupFormula,
  buildWave10OutgoingsR9Formula,
} from "../../services/sheetBridge/wave10SheetFormulas.js";
import {
  normalizeCrmFieldMappingsPayload,
  buildCrmFieldMappingsForSettingsResponse,
  extractDualDirectCostsFromCrmDeal,
} from "../../services/crmDirectCostsV2Helper.js";
import { projectPhase8ModelToTabGrid } from "../../services/relationalJobsService.js";
import { buildCanonicalJobTabHeaderRow } from "../../services/relationalJobsReadAndParityService.js";
import { normalizeAssumedDirectCostsByFy } from "../../utils/budgetCalcHelper.js";

function baseFyCalendar() {
  return computeFyCalendar("2026-01-01", { fyCount: 3 });
}

test("Cat237.1 — Dual costs under Revenue focus route contractor costs to Delivery staff/ratio and pass-through to R30", () => {
  const fyCalendar = baseFyCalendar();
  const tki = {
    revenue_or_income_mode: "Revenue",
    use_gross_profit_method: "Yes",
    use_direct_contractor_costs: "Yes",
    use_direct_passthrough_costs: "Yes",
    job_costing_pct: 0,
    uneven_split: "No",
    profit_share_accrual: "None",
    making_up_cos_pct: 0,
    key_info_extra: { wave10DirectCostsMigrated: true, templateVersion: "v10.0" },
  };
  const jobs = [
    {
      id: "j-dual-1",
      tab_type: "confirmed",
      customer_name: "Transform UK",
      job_name: "Dual Cost Project",
      job_type: "Project",
      start_date: "2026-01-01",
      end_date: "2026-01-31",
      revenue: 10000,
      direct_costs: 4840,
      jc_contractor_costs: 3300,
      jc_external_costs: 1540,
      vat_applicable: "Yes",
      product_line: "PL1",
    },
  ];
  const confVec = computeJobVectors({ jobs, invoices: [], expenses: [], tenantKeyInfo: tki, tabType: "confirmed" });
  const calcs = computeCalcsRollups({ confirmedVectors: confVec, pipelineVectors: [], tenantKeyInfo: tki, fyCalendar });
  assert.equal(calcs[0].confirmed_revenue, 10000);
  assert.equal(calcs[0].confirmed_contractor_costs, 3300);
  assert.equal(calcs[0].confirmed_passthrough_costs, 1540);
  assert.equal(calcs[0].confirmed_direct_costs, 4840);
  assert.equal(calcs[0].confirmed_net_income, 8460);

  const nb = computeNbToFind({ calcsRollups: calcs, tenantKeyInfo: tki, fyCalendar });
  const outg = computeOutgoingsRollups({ outgoingItems: [], calcsRollups: calcs, nbToFindResult: nb, tenantKeyInfo: tki, fyCalendar });
  assert.equal(outg.R9[0], 3300);
  assert.equal(outg.R122[0], 3300);

  const perf = computePerformance({ calcsRollups: calcs, outgoingsResult: outg, nbToFindResult: nb, tenantKeyInfo: tki, fyCalendar });
  assert.equal(perf.rows.R29[0], 3300); // Delivery staff costs includes contractor costs
  assert.equal(perf.rows.R30[0], 1540); // Direct pass-through costs
  assert.equal(perf.rows.R35[0], 5160); // Gross profit = 10000 - 3300 - 1540
  assert.equal(perf.rows.R51[0], 0.33); // Staff costs ratio excludes pass-through!
});

test("Cat237.2 — Dual costs under Income focus deduct pass-through above Income and keep contractor costs in Delivery staff", () => {
  const fyCalendar = baseFyCalendar();
  const tki = {
    revenue_or_income_mode: "Income",
    use_gross_profit_method: "Yes",
    use_direct_contractor_costs: "Yes",
    use_direct_passthrough_costs: "Yes",
    job_costing_pct: 0,
    uneven_split: "No",
    profit_share_accrual: "None",
    making_up_cos_pct: 0,
    key_info_extra: { wave10DirectCostsMigrated: true, templateVersion: "v10.0" },
  };
  const jobs = [
    {
      id: "j-inc-1",
      tab_type: "confirmed",
      customer_name: "Client A",
      job_name: "Income Dual",
      job_type: "Project",
      start_date: "2026-01-01",
      end_date: "2026-01-31",
      revenue: 10000,
      direct_costs: 4840,
      jc_contractor_costs: 3300,
      jc_external_costs: 1540,
      vat_applicable: "Yes",
      product_line: "PL1",
    },
  ];
  const confVec = computeJobVectors({ jobs, invoices: [], expenses: [], tenantKeyInfo: tki, tabType: "confirmed" });
  const calcs = computeCalcsRollups({ confirmedVectors: confVec, pipelineVectors: [], tenantKeyInfo: tki, fyCalendar });
  const nb = computeNbToFind({ calcsRollups: calcs, tenantKeyInfo: tki, fyCalendar });
  const outg = computeOutgoingsRollups({ outgoingItems: [], calcsRollups: calcs, nbToFindResult: nb, tenantKeyInfo: tki, fyCalendar });
  const perf = computePerformance({ calcsRollups: calcs, outgoingsResult: outg, nbToFindResult: nb, tenantKeyInfo: tki, fyCalendar });

  assert.equal(perf.rows.R26[0], 8460); // Income = 10000 - 1540
  assert.equal(perf.rows.R29[0], 3300); // Contractor costs still in Delivery staff
  assert.equal(perf.rows.R30[0], 0); // Other delivery expenses
  assert.equal(perf.rows.R35[0], 5160); // Gross profit = 8460 - 3300
});

test("Cat237.3 — job_costing_pct applies to both Projects and Retainers with opt-out and £0 manual override", () => {
  const ratio = 2000 / 2750;
  const tki = {
    revenue_or_income_mode: "Revenue",
    use_direct_contractor_costs: "Yes",
    use_direct_passthrough_costs: "Yes",
    job_costing_pct: ratio,
    key_info_extra: { wave10DirectCostsMigrated: true, templateVersion: "v10.0" },
  };
  const jobs = [
    { id: "p1", tab_type: "confirmed", customer_name: "C1", job_name: "Auto Proj", job_type: "Project", start_date: "2026-01-01", end_date: "2026-01-31", revenue: 2750, jc_contractor_costs: null, jc_external_costs: 0 },
    { id: "r1", tab_type: "confirmed", customer_name: "C2", job_name: "Auto Ret", job_type: "Retainer", start_date: "2026-01-01", end_date: "2026-03-31", revenue: 2750, jc_contractor_costs: null, jc_external_costs: 0 },
    { id: "p2", tab_type: "confirmed", customer_name: "C3", job_name: "Opt Out", job_type: "Project", start_date: "2026-01-01", end_date: "2026-01-31", revenue: 2750, jc_contractor_costs: null, job_costing_opt_out: true },
    { id: "p3", tab_type: "confirmed", customer_name: "C4", job_name: "Zero Manual", job_type: "Project", start_date: "2026-01-01", end_date: "2026-01-31", revenue: 2750, jc_contractor_costs: 0 },
  ];
  const vecs = computeJobVectors({ jobs, invoices: [], expenses: [], tenantKeyInfo: tki, tabType: "confirmed" });
  assert.ok(Math.abs(vecs.find((v) => v.jobId === "p1").contractorCosts - 2000) < 0.01);
  assert.ok(Math.abs(vecs.find((v) => v.jobId === "r1").contractorCosts - 2000) < 0.01);
  assert.equal(vecs.find((v) => v.jobId === "p2").contractorCosts, 0);
  assert.equal(vecs.find((v) => v.jobId === "p3").contractorCosts, 0);
});

test("Cat237.4 — Commissions bases, bill auto-classification, and dual bucket summaries", () => {
  const job = { revenue: 10000, direct_costs: 4840, jc_contractor_costs: 3300, jc_external_costs: 1540 };
  const bases = computeJobFeeAndMarginForCommission(job, []);
  assert.equal(bases.grossMargin, 8460); // Revenue - pass-through
  assert.equal(bases.allDirectMargin, 5160); // Revenue - all direct costs
  assert.equal(computeCommissionAgreementTotal({ agreement: { calc_basis: "pct_gross_margin", rate_pct: 0.1 }, ...bases }), 846);
  assert.equal(computeCommissionAgreementTotal({ agreement: { calc_basis: "pct_fee_revenue", rate_pct: 0.1 }, ...bases }), 1000);
  assert.equal(computeCommissionAgreementTotal({ agreement: { calc_basis: "pct_all_direct_margin", rate_pct: 0.1 }, ...bases }), 516);

  assert.equal(classifyExpenseCostCategoryFromCoa({ accountName: "320 - Freelancers", contractorCategories: ["320 - Freelancers"], passthroughCategories: ["327 - Location"] }), "contractor");
  assert.equal(classifyExpenseCostCategoryFromCoa({ accountName: "327 - Location", contractorCategories: ["320 - Freelancers"], passthroughCategories: ["327 - Location"] }), "passthrough");

  const sum = computeDualBucketExpenseSummary({
    expenses: [
      { amount: 1000, cost_category: "contractor", status: "Paid" },
      { amount: 500, cost_category: "passthrough", status: "Paid" },
      { amount: 300, cost_category: "contractor", is_placeholder: true },
    ],
    contractorBudget: 3300,
    passthroughBudget: 1540,
  });
  assert.equal(sum.billedContractor, 1000);
  assert.equal(sum.leftToReceiveContractor, 2300);
  assert.equal(sum.billedPassthrough, 500);
  assert.equal(sum.leftToReceivePassthrough, 1040);
});

test("Cat237.5 — New clients default to No/No and Sheet Bridge Wave 10 column visibility retires Col M", () => {
  assert.equal(BUILTIN_STANDARD_NEW_CLIENT_DEFAULTS.main.useDirectContractorCosts, "No");
  assert.equal(BUILTIN_STANDARD_NEW_CLIENT_DEFAULTS.main.useDirectPassthroughCosts, "No");
  assert.equal(BUILTIN_SELF_SERVE_NEW_CLIENT_DEFAULTS.main.useDirectContractorCosts, "No");
  assert.equal(BUILTIN_SELF_SERVE_NEW_CLIENT_DEFAULTS.main.useDirectPassthroughCosts, "No");

  const visNoNo = resolveWave10JobColumnVisibility({ useDirectContractorCosts: false, useDirectPassthroughCosts: false, jobCostingPct: 0 });
  assert.ok(visNoNo.hideCols0.includes(12)); // Col M always hidden
  assert.ok(visNoNo.hideCols0.includes(10)); // Col K hidden
  assert.ok(visNoNo.hideCols0.includes(13)); // Col N hidden
  assert.ok(visNoNo.hideCols0.includes(14)); // Col O hidden
  assert.ok(visNoNo.hideCols0.includes(16)); // Col Q hidden

  const visDual = resolveWave10JobColumnVisibility({ useDirectContractorCosts: true, useDirectPassthroughCosts: true, jobCostingPct: 0.72727273 });
  assert.ok(visDual.hideCols0.includes(12)); // Col M still always hidden!
  assert.ok(visDual.showCols0.includes(10));
  assert.ok(visDual.showCols0.includes(13));
  assert.ok(visDual.showCols0.includes(14));
  assert.ok(visDual.showCols0.includes(16));
  assert.equal(buildWave10JobRowFormulas(5).totalDirectCostsFormula, '=IF(N(K5)+N(Q5)=0,"",N(K5)+N(Q5))');
});

test("Cat237.6 — Wave 10 plBreakdowns deduct only pass-through costs from PL income", () => {
  const fyCalendar = baseFyCalendar();
  const tki = {
    revenue_or_income_mode: "Income",
    use_gross_profit_method: "Yes",
    use_direct_contractor_costs: "Yes",
    use_direct_passthrough_costs: "Yes",
    job_costing_pct: 0,
    key_info_extra: { wave10DirectCostsMigrated: true, templateVersion: "v10.0" },
  };
  const jobs = [
    {
      id: "j-pl-1",
      tab_type: "confirmed",
      customer_name: "Acme",
      job_name: "PL1 Dual",
      job_type: "Project",
      start_date: "2026-01-01",
      end_date: "2026-01-31",
      revenue: 10000,
      direct_costs: 4840,
      jc_contractor_costs: 3300,
      jc_external_costs: 1540,
      product_line: "PL1",
    },
  ];
  const confVec = computeJobVectors({ jobs, invoices: [], expenses: [], tenantKeyInfo: tki, tabType: "confirmed" });
  const calcs = computeCalcsRollups({ confirmedVectors: confVec, pipelineVectors: [], tenantKeyInfo: tki, fyCalendar });
  const pl1 = calcs[0].plBreakdowns.confirmed.PL1;
  assert.equal(pl1.projectRevenue, 10000);
  assert.equal(pl1.projectIncome, 8460); // Revenue - pass-through only (1540), NOT contractor (3300)
  assert.equal(pl1.totalIncome, 8460);
  assert.equal(pl1.totalDirectCosts, 4840);
});

test("Cat237.7 — CRM 14-field dual direct cost mappings round-trip and extract values", () => {
  const tki = {
    use_direct_contractor_costs: "Yes",
    use_direct_passthrough_costs: "Yes",
    key_info_extra: { wave10DirectCostsMigrated: true, templateVersion: "v10.0" },
  };
  const headerRows = [[], new Array(45).fill("")];
  const input14 = [
    { key: "client", crmField: "Org", formatRule: "Other" },
    { key: "job", crmField: "Deal", formatRule: "" },
    { key: "projectCode", crmField: "ID", formatRule: "" },
    { key: "revenue", crmField: "Value", formatRule: "Actual" },
    { key: "directContractorCosts", crmField: "Freelance Cost", formatRule: "" },
    { key: "directPassthroughCosts", crmField: "Media Spend", formatRule: "" },
    { key: "startDate", crmField: "Start", formatRule: "Actual" },
    { key: "endDate", crmField: "End", formatRule: "Actual" },
    { key: "likelihood", crmField: "Prob", formatRule: "Actual" },
    { key: "status", crmField: "Stage", formatRule: "" },
    { key: "projectRetainer", crmField: "Type", formatRule: "From CRM" },
    { key: "leadSource", crmField: "Source", formatRule: "Mapped" },
    { key: "dateAddedToPipeline", crmField: "Created", formatRule: "" },
    { key: "productLine", crmField: "PL", formatRule: "Mapped" },
  ];
  const savedMap = normalizeCrmFieldMappingsPayload(input14, [], headerRows);
  assert.equal(savedMap.directContractorCosts.crmField, "Freelance Cost");
  assert.equal(savedMap.directPassthroughCosts.crmField, "Media Spend");
  assert.equal(headerRows[1][31], "Freelance Cost");

  const resp14 = buildCrmFieldMappingsForSettingsResponse({ typedCrmFields: savedMap, tenantKeyInfo: tki });
  assert.equal(resp14.length, 14);
  assert.equal(resp14[4].key, "directContractorCosts");
  assert.equal(resp14[5].key, "directPassthroughCosts");

  const extracted = extractDualDirectCostsFromCrmDeal({
    rawHeaders: ["Org", "Freelance Cost", "Media Spend"],
    dealRow: ["Acme", "3300", "1540"],
    tki: { ...tki, crm_field_mappings: savedMap },
  });
  assert.equal(extracted.contractorVal, 3300);
  assert.equal(extracted.passthroughVal, 1540);
  assert.equal(extracted.totalDirectCosts, 4840);
});

test("Cat237.8 — Wave 10 Sheet Bridge projection and physical sheet parity formulas", () => {
  const tki = {
    use_direct_contractor_costs: "Yes",
    use_direct_passthrough_costs: "Yes",
    job_costing_pct: 0.72727273,
    key_info_extra: { wave10DirectCostsMigrated: true, templateVersion: "v10.0" },
  };
  const header = buildCanonicalJobTabHeaderRow("Confirmed", { isJobCosting: true, isWave10V2: true });
  assert.equal(header[10], "Direct contractor costs");
  assert.equal(header[12], "");
  assert.equal(header[16], "Direct pass-through costs");
  assert.equal(header[33], "Total direct costs");

  const projected = projectPhase8ModelToTabGrid({
    tabName: "Confirmed",
    jobs: [
      { id: "j-auto", customer_name: "C1", job_name: "Auto", job_type: "Project", revenue: 2750, jc_contractor_costs: null, jc_external_costs: 500, sheet_row_num: 2 },
      { id: "j-optout", customer_name: "C2", job_name: "OptOut", job_type: "Project", revenue: 2750, jc_contractor_costs: null, jc_external_costs: 0, job_costing_opt_out: true, sheet_row_num: 3 },
    ],
    baseValuesGrid: [header],
    baseFormulasGrid: [header],
    tenantKeyInfo: tki,
  });
  assert.equal(projected.formulasGrid[1][10], '=IF(AG2="","",MAX(0,AG2-MAX(0,N(Q2)))*KeyInfo!$D$12)');
  assert.equal(projected.formulasGrid[1][12] ?? "", "");
  assert.equal(projected.formulasGrid[1][13], '=IF(OR(AG2="",KeyInfo!$D$12=0),"",MAX(0,AG2-MAX(0,N(Q2)))*KeyInfo!$D$12)');
  assert.equal(projected.formulasGrid[1][33], '=IF(N(K2)+N(Q2)=0,"",N(K2)+N(Q2))');
  assert.equal(projected.formulasGrid[2][10] ?? "", ""); // Opt-out skips auto Col K formula

  assert.equal(rewriteCalcsIncomeFormulaToPassthroughColQ("=AG2-AH2"), "=AG2-Q2");
  assert.ok(buildWave10CalcsContractorRollupFormula("", { row1: 2, isPipeline: false }).includes("ConfCalcs!$K$2:$K$5002"));
  assert.ok(buildWave10CalcsContractorRollupFormula("", { row1: 2, isPipeline: true }).includes("PipeCalcs!$K$2:$K$1000"));
  assert.equal(buildWave10OutgoingsR9Formula(1), '=IF(KeyInfo!$D$8="Yes",N(Calcs!JZ2)+N(Calcs!KA2),0)');
});

test("Cat237.9 — Budget assumed direct costs supports split contractor + pass-through percentages", () => {
  const norm = normalizeAssumedDirectCostsByFy({
    "2026-01": { enabled: true, contractorPctOfRevenue: 20, passthroughPctOfRevenue: 15, monthlyPctOverrides: {} },
    "2027-01": { enabled: true, pctOfRevenue: 25, monthlyPctOverrides: {} },
  });
  assert.equal(norm["2026-01"].contractorPctOfRevenue, 20);
  assert.equal(norm["2026-01"].passthroughPctOfRevenue, 15);
  assert.equal(norm["2026-01"].pctOfRevenue, 35);
  assert.equal(norm["2027-01"].pctOfRevenue, 25);
  assert.equal(norm["2027-01"].contractorPctOfRevenue, undefined);
});

test("Cat237.10 — Unified retainer Sheet Bridge codec projects per-period dual costs and blanks overflow rows", async () => {
  const { expandUnifiedRetainersForSheetBridge, collapseInboundUnifiedRetainersFromSheetBridge } = await import(
    "../../services/sheetBridge/unifiedRetainerBridgeCodec.js"
  );
  const tki = {
    use_direct_contractor_costs: "Yes",
    use_direct_passthrough_costs: "No",
    job_costing_pct: 0,
    key_info_extra: { wave10DirectCostsMigrated: true, templateVersion: "v10.0" },
  };
  const job = {
    id: "2d24fa06-5c3f-4c84-b726-f451b85e30c0",
    customer_name: "Yondr",
    job_name: "Editorial",
    job_type: "Retainer",
    revenue: 4170,
    direct_costs: 2250,
    jc_contractor_costs: 2250,
    jc_external_costs: 0,
    job_costing_opt_out: false,
    sheet_row_num: 40,
    sheet_child_row_count: 1,
    retainer_series_id: "70d04366-1a6c-45dc-a8a8-fa8e78678c2f",
  };
  const periods = [
    { id: "p-1", job_id: job.id, retainer_series_id: job.retainer_series_id, period_ym: "2026-02", revenue: 2963.51, direct_costs: 800, metadata: { unifiedPeriodAnchor: true } },
    { id: "p-2", job_id: job.id, retainer_series_id: job.retainer_series_id, period_ym: "2026-03", revenue: 7420.8, direct_costs: 4022, metadata: { unifiedPeriodAnchor: true, sheetCellFormulas: { 33: "=Yondr!I202" } } },
  ];
  const exps = [
    { id: "e-1", job_id: job.id, retainer_period_id: "p-1", amount: 800, cost_category: "contractor" },
    { id: "e-2", job_id: job.id, retainer_period_id: "p-2", amount: 1000, cost_category: "contractor" },
    { id: "e-3", job_id: job.id, retainer_period_id: "p-2", amount: 1000, cost_category: "contractor" },
    { id: "e-4", job_id: job.id, retainer_period_id: "p-2", amount: 1000, cost_category: "contractor" },
    { id: "e-5", job_id: job.id, retainer_period_id: "p-2", amount: 1022, cost_category: "contractor" },
  ];
  const expanded = expandUnifiedRetainersForSheetBridge({
    jobs: [job],
    invoicesByJobId: new Map([[job.id, []]]),
    expensesByJobId: new Map([[job.id, exps]]),
    retainerPeriodsByJobId: new Map([[job.id, periods]]),
    seriesById: new Map([[job.retainer_series_id, { id: job.retainer_series_id, base_revenue: 4170, base_direct_costs: 2250, base_contractor_costs: 2250 }]]),
    retainerRateTiersBySeriesId: new Map(),
    tenantKeyInfo: tki,
  });
  assert.equal(expanded.jobs.length, 3); // Feb + Mar + Mar (cont. 2)
  assert.equal(expanded.jobs[0].jc_contractor_costs, 800);
  assert.equal(expanded.jobs[0].jc_external_costs, null);
  assert.equal(expanded.jobs[1].jc_contractor_costs, 4022);
  assert.equal(expanded.jobs[1].custom_formulas["0:10"], "=Yondr!I202");
  assert.equal(expanded.jobs[1].custom_formulas["0:33"], undefined);
  assert.equal(expanded.jobs[2].jc_contractor_costs, null);
  assert.equal(expanded.jobs[2].jc_external_costs, null);
  assert.equal(expanded.jobs[2].job_costing_opt_out, true);

  const collapsed = collapseInboundUnifiedRetainersFromSheetBridge({
    parsedJobs: expanded.jobs.map((pj) => ({ ...pj, invoices: [], expenses: [] })),
    existingJobs: [job],
    existingPeriods: periods,
    existingSeries: [{ id: job.retainer_series_id, series_key: "yondr" }],
    tenantKeyInfo: tki,
  });
  assert.equal(collapsed.length, 1);
  assert.equal(collapsed[0].jc_contractor_costs, 2250);
  assert.equal(collapsed[0].jc_external_costs, 0);
  assert.equal(collapsed[0].job_costing_opt_out, false);
});

test("Cat237.11 — Wave 10 Confirmed!AH formula protection in computeThreeWayTabMerge & verifyInboundBridgePersistenceDirect", async () => {
  const { resetOfflineHarness } = await import("./helpers/offline-harness.mjs");
  const { buildPureRelationalPhase9TenantFixture, makeSyntheticUuid } = await import("./fixtures/format-v2-snapshots.mjs");
  const {
    computeThreeWayTabMerge,
    isCellInEditableBridgePosition,
    areBridgeCellsEquivalent,
    isBridgeTextOnlyCell_,
  } = await import("../../services/clientSheetBridgeService.js");
  const { verifyInboundBridgePersistenceDirect } = await import("../../services/sheetBridge/sheetBridgeInboundCommitter.js");

  const wave10Header = buildCanonicalJobTabHeaderRow("Confirmed", { isWave10V2: true });
  const preWave10Header = [...wave10Header];
  preWave10Header[10] = "";
  preWave10Header[16] = "";
  preWave10Header[33] = "Direct costs";

  const baseRow = new Array(40).fill("");
  baseRow[0] = "Acme";
  baseRow[1] = "Build";
  baseRow[32] = 5000;
  baseRow[33] = 0;
  baseRow[35] = "Project";
  const supaFormRow = new Array(40).fill("");
  supaFormRow[33] = '=IF(N(K3)+N(Q3)=0,"",N(K3)+N(Q3))';
  const sheetRow = [...baseRow];
  sheetRow[33] = 0;

  // 1. Stale pre-Wave-10 sheet headers still recognise Wave 10 supaValues[0] so AH3 is non-editable
  const merge = computeThreeWayTabMerge({
    tabName: "Confirmed",
    baselineValues: [preWave10Header, [], baseRow],
    sheetValues: [preWave10Header, [], sheetRow],
    sheetFormulas: [preWave10Header, [], sheetRow],
    supaValues: [wave10Header, [], baseRow],
    supaFormulas: [wave10Header, [], supaFormRow],
    applyOutboundToBaseline: true,
    allowInbound: true,
    directRelationalProjection: true,
  });
  assert.equal(
    merge.inboundCellChanges.some((c) => c.row0 === 2 && c.col0 === 33),
    false,
    "Confirmed!AH3 must NOT be treated as an inbound static edit when supaValues[0] carries Wave 10 headers"
  );

  // 2. verifyInboundBridgePersistenceDirect passes { headerRow } so AH3 does not throw, while AG3 still enforces formula-clear
  const clientId = makeSyntheticUuid(23708);
  const jobId = makeSyntheticUuid(23709);
  const f = buildPureRelationalPhase9TenantFixture({
    clientId,
    clientName: "Wave10 Verify Co",
    clientSheetId: "real-sheet-w10-verify",
    masterSheetId: "sb-master-w10-verify",
    reconSheetId: "sb-recon-w10-verify",
  });
  f.tables.tenant_key_info[0].use_direct_contractor_costs = "Yes";
  f.tables.tenant_key_info[0].use_direct_passthrough_costs = "No";
  f.tables.pulse_jobs = [
    {
      id: jobId,
      client_id: clientId,
      client_name: f.clientName,
      tab_type: "confirmed",
      sheet_row_num: 3,
      sheet_child_row_count: 0,
      customer_name: "Acme",
      job_name: "Build",
      revenue: 5000,
      direct_costs: 0,
      vat_applicable: "Yes",
      job_type: "Project",
      start_date: "2026-01-01",
      end_date: "2026-01-31",
      is_job_costing: true,
      jc_contractor_costs: 0,
      jc_external_costs: 0,
      custom_formulas: {
        "0:32": "=5000",
        "0:33": '=IF(N(K3)+N(Q3)=0,"",N(K3)+N(Q3))',
      },
      extra_fields: {},
      cell_notes: {},
    },
  ];
  resetOfflineHarness({
    supabaseSeed: f.tables,
    supabaseOptions: { strictSchema: true },
  });
  const ctx = { clientId, clientName: f.clientName, normalizedKey: f.tables.clients[0].normalized_key };

  await verifyInboundBridgePersistenceDirect({
    ctx,
    inboundAppliedTabs: ["Confirmed"],
    mergeResults: [
      {
        tabName: "Confirmed",
        merge: {
          inboundCellChanges: [{ tabName: "Confirmed", row0: 2, col0: 33, cellA1: "AH3", from: "", to: 0 }],
          inboundNoteChanges: [],
          mergedValues: [wave10Header, [], baseRow],
          mergedFormulas: [wave10Header, [], baseRow],
        },
      },
    ],
    areBridgeCellsEquivalent,
    isBridgeTextOnlyCell: isBridgeTextOnlyCell_,
    isCellInEditableBridgePosition,
  });

  await assert.rejects(
    () =>
      verifyInboundBridgePersistenceDirect({
        ctx,
        inboundAppliedTabs: ["Confirmed"],
        mergeResults: [
          {
            tabName: "Confirmed",
            merge: {
              inboundCellChanges: [{ tabName: "Confirmed", row0: 2, col0: 32, cellA1: "AG3", from: "", to: 4200 }],
              inboundNoteChanges: [],
              mergedValues: [wave10Header, [], baseRow],
              mergedFormulas: [wave10Header, [], baseRow],
            },
          },
        ],
        areBridgeCellsEquivalent,
        isBridgeTextOnlyCell: isBridgeTextOnlyCell_,
        isCellInEditableBridgePosition,
      }),
    /Inbound formula-clear persistence verification failed/
  );
});

test("Cat237.12 — Shifted fixed-retainer period_ym clears collisions before upsert to satisfy uq_pulse_retainer_periods_job_ym", async () => {
  const { resetOfflineHarness } = await import("./helpers/offline-harness.mjs");
  const { buildPureRelationalPhase9TenantFixture, makeSyntheticUuid } = await import("./fixtures/format-v2-snapshots.mjs");
  const { reconcileClientRelationalJobsFromGrids } = await import("../../services/relationalJobsService.js");

  const clientId = makeSyntheticUuid(23710);
  const jobId = makeSyntheticUuid(23711);
  const seriesId = makeSyntheticUuid(23712);
  const p0Id = makeSyntheticUuid(23713);
  const p1Id = makeSyntheticUuid(23714);
  const p2Id = makeSyntheticUuid(23715);

  const f = buildPureRelationalPhase9TenantFixture({
    clientId,
    clientName: "ANRPR Shift Test",
    clientSheetId: "real-sheet-anrpr-shift",
    masterSheetId: "sb-master-anrpr-shift",
    reconSheetId: "sb-recon-anrpr-shift",
  });
  f.tables.pulse_retainer_series = [
    {
      id: seriesId,
      client_id: clientId,
      client_name: f.clientName,
      tab_type: "confirmed",
      series_key: "acme::retainer",
      customer_name: "Acme",
      series_name: "Retainer",
      project_code: "R-1",
      base_revenue: 1000,
      base_direct_costs: 0,
      start_date: "2026-01-01",
      end_date: "2026-03-31",
      billing_interval_months: 1,
    },
  ];
  f.tables.pulse_jobs = [
    {
      id: jobId,
      client_id: clientId,
      client_name: f.clientName,
      tab_type: "confirmed",
      retainer_series_id: seriesId,
      sheet_row_num: 2,
      sheet_child_row_count: 3,
      customer_name: "Acme",
      job_name: "Retainer",
      project_code: "R-1",
      revenue: 1000,
      direct_costs: 0,
      vat_applicable: "Yes",
      job_type: "Retainer",
      start_date: "2026-01-01",
      end_date: "2026-03-31",
      extra_fields: {},
      custom_formulas: {},
      cell_notes: {},
    },
  ];
  f.tables.pulse_retainer_periods = [
    { id: p0Id, client_id: clientId, client_name: f.clientName, tab_type: "confirmed", retainer_series_id: seriesId, job_id: jobId, period_index: 0, period_ym: "2026-01", start_date: "2026-01-01", end_date: "2026-01-31", revenue: 1000, direct_costs: 0, metadata: { sourceRowOffset: 3 } },
    { id: p1Id, client_id: clientId, client_name: f.clientName, tab_type: "confirmed", retainer_series_id: seriesId, job_id: jobId, period_index: 1, period_ym: "2026-02", start_date: "2026-02-01", end_date: "2026-02-28", revenue: 1000, direct_costs: 0, metadata: { sourceRowOffset: 1 } },
    { id: p2Id, client_id: clientId, client_name: f.clientName, tab_type: "confirmed", retainer_series_id: seriesId, job_id: jobId, period_index: 2, period_ym: "2026-03", start_date: "2026-03-01", end_date: "2026-03-31", revenue: 1000, direct_costs: 0, metadata: { sourceRowOffset: 2 } },
  ];

  const h = resetOfflineHarness({
    supabaseSeed: f.tables,
    supabaseOptions: { strictSchema: true },
  });

  // Enforce uq_pulse_retainer_periods_job_ym partial unique index on (job_id, period_ym) WHERE period_ym <> ''
  let clearedYmUpdates = 0;
  const origFrom = h.supabase.from.bind(h.supabase);
  h.supabase.from = (table) => {
    const builder = origFrom(table);
    if (table !== "pulse_retainer_periods") return builder;
    const origUpdate = builder.update.bind(builder);
    builder.update = (patch) => {
      if (patch && patch.period_ym === "") clearedYmUpdates++;
      return origUpdate(patch);
    };
    const origUpsert = builder.upsert.bind(builder);
    builder.upsert = (rows, opts) => {
      const q = origUpsert(rows, opts);
      const origSelect = q.select.bind(q);
      const checkUnique = () => {
        const all = h.supabase.__getRows("pulse_retainer_periods");
        const seen = new Set();
        for (const r of all) {
          const ym = String(r.period_ym || "").trim();
          if (!ym) continue;
          const k = `${r.job_id}::${ym}`;
          if (seen.has(k)) {
            return { data: null, error: { code: "23505", message: 'duplicate key value violates unique constraint "uq_pulse_retainer_periods_job_ym"' } };
          }
          seen.add(k);
        }
        return null;
      };
      const origThen = q.then?.bind(q);
      q.select = (...args) => {
        const sq = origSelect(...args);
        const sThen = sq.then.bind(sq);
        sq.then = (onF, onR) => sThen((res) => {
          const errRes = !res?.error ? checkUnique() : null;
          return onF ? onF(errRes || res) : (errRes || res);
        }, onR);
        return sq;
      };
      if (origThen) {
        q.then = (onF, onR) => origThen((res) => {
          const errRes = !res?.error ? checkUnique() : null;
          return onF ? onF(errRes || res) : (errRes || res);
        }, onR);
      }
      return q;
    };
    return builder;
  };

  // Shift retainer to start Feb 2026 (2 child periods: index 0 -> 2026-02, index 1 -> 2026-03)
  const hdr = buildCanonicalJobTabHeaderRow("Confirmed", { isWave10V2: true });
  const parent = new Array(60).fill("");
  parent[0] = "Acme";
  parent[1] = "Retainer";
  parent[2] = "R-1";
  parent[32] = 1000;
  parent[34] = "Yes";
  parent[35] = "Retainer";
  parent[37] = "2026-02-01";
  parent[38] = "2026-03-31";
  const child1 = new Array(60).fill("");
  child1[0] = "Acme";
  child1[1] = "Retainer";
  child1[41] = 1000;
  child1[42] = "INV-2";
  child1[43] = "2026-02-01";
  const child2 = new Array(60).fill("");
  child2[0] = "Acme";
  child2[1] = "Retainer";
  child2[41] = 1000;
  child2[42] = "INV-3";
  child2[43] = "2026-03-01";
  const grid = [hdr, parent, child1, child2];

  const ctx = { clientId, clientName: f.clientName, normalizedKey: f.tables.clients[0].normalized_key };
  await reconcileClientRelationalJobsFromGrids(ctx, ["Confirmed"], {
    forceFullUpsert: true,
    preloadedGrids: {
      Confirmed: { values_grid: grid, formulas_grid: grid, notes_grid: {} },
    },
  });

  const after = h.supabase.__getRows("pulse_retainer_periods").sort((a, b) => a.period_index - b.period_index);
  assert.ok(clearedYmUpdates > 0, "Pre-upsert period_ym collision clear must run before upsert");
  assert.equal(after.length, 2);
  assert.equal(after[0].id, p0Id, "Surviving period_index=0 UUID must be preserved");
  assert.equal(after[0].period_ym, "2026-02");
  assert.equal(after[1].id, p1Id, "Surviving period_index=1 UUID must be preserved");
  assert.equal(after[1].period_ym, "2026-03");
});

test("Cat237.13 — Wave 10 Confirmed never restores legacy Col M formulas or triggers legacy Col M dependency check", async () => {
  const { computeThreeWayTabMerge } = await import("../../services/clientSheetBridgeService.js");
  const { buildWave10JobRowFormulas } = await import("../../services/sheetBridge/wave10SheetFormulas.js");

  const wave10Header = buildCanonicalJobTabHeaderRow("Confirmed", { isWave10V2: true });

  // Row 2 (idx 1): Occupied Wave 10 row with auto Col K formula evaluating to 0 and blank Col M
  const wf2 = buildWave10JobRowFormulas(2);
  const row2BaseVal = new Array(45).fill("");
  row2BaseVal[0] = "Acme";
  row2BaseVal[1] = "Project Alpha";
  row2BaseVal[10] = 3636.36;
  row2BaseVal[13] = 3636.36;
  row2BaseVal[14] = 0;
  row2BaseVal[32] = 5000;
  row2BaseVal[33] = 3636.36;
  row2BaseVal[35] = "Project";

  const row2SheetVal = [...row2BaseVal];
  row2SheetVal[10] = 0;
  const row2SheetForm = [...row2SheetVal];
  row2SheetForm[10] = wf2.autoContractorFormula;
  row2SheetForm[12] = "";
  row2SheetForm[13] = wf2.equivContractorFormula;
  row2SheetForm[14] = wf2.contractorCheckFormula;
  row2SheetForm[33] = wf2.totalDirectCostsFormula;
  row2SheetForm[40] = '=if(AL2>AM2,"Err","")';

  const row2SupaVal = [...row2BaseVal];
  const row2SupaForm = [...row2SheetForm];

  // Row 3 (idx 2): Newly inserted sheet row with blank M, N, O, AH -> restore N, O, AH only (Col M stays blank)
  const wf3 = buildWave10JobRowFormulas(3);
  const row3Blank = new Array(45).fill("");
  const row3SheetVal = new Array(45).fill("");
  row3SheetVal[0] = "Beta";
  row3SheetVal[1] = "New Build";
  row3SheetVal[32] = 10000;
  row3SheetVal[35] = "Project";
  const row3SheetForm = [...row3SheetVal];

  // Row 4 (idx 3): Unmigrated tail template row containing legacy Col M formula
  const row4SheetVal = new Array(45).fill("");
  row4SheetVal[12] = 0;
  const row4SheetForm = new Array(45).fill("");
  row4SheetForm[12] = "=AG4/KeyInfo!$D$12";
  row4SheetForm[13] = "=M4*KeyInfo!$D$13";
  row4SheetForm[14] = "=N4-K4";
  row4SheetForm[33] = '=if(K4+Q4=0,"",K4+Q4)';
  row4SheetForm[40] = '=if(AL4>AM4,"Err","")';

  const merge = computeThreeWayTabMerge({
    tabName: "Confirmed",
    baselineValues: [wave10Header, row2BaseVal, row3Blank, new Array(45).fill("")],
    baselineFormulas: [wave10Header, row2SheetForm, row3Blank, new Array(45).fill("")],
    sheetValues: [wave10Header, row2SheetVal, row3SheetVal, row4SheetVal],
    sheetFormulas: [wave10Header, row2SheetForm, row3SheetForm, row4SheetForm],
    supaValues: [wave10Header, row2SupaVal, row3Blank, new Array(45).fill("")],
    supaFormulas: [wave10Header, row2SupaForm, row3Blank, new Array(45).fill("")],
    directRelationalProjection: true,
  });

  // 1) Never restore legacy Col M formula onto occupied Wave 10 rows
  const colMHeals = merge.healedFormulaCells.filter((c) => c.col0 === 12);
  assert.equal(colMHeals.length, 0, "Wave 10 Confirmed must never heal Col M formulas");
  assert.equal(merge.mergedFormulas[1][12], "", "Row 2 Col M must remain blank");
  assert.equal(merge.mergedFormulas[2][12], "", "Row 3 Col M must remain blank");

  // 2) Newly inserted sheet row restores Wave 10 formulas onto N (13), O (14), AH (33) only
  const row3Heals = new Map(merge.healedFormulaCells.filter((c) => c.row0 === 2).map((c) => [c.col0, c.to]));
  assert.equal(row3Heals.has(12), false, "Row 3 Col M must not be healed");
  assert.equal(row3Heals.get(13), wf3.equivContractorFormula);
  assert.equal(row3Heals.get(14), wf3.contractorCheckFormula);
  assert.equal(row3Heals.get(33), wf3.totalDirectCostsFormula);

  // 3) Row 2 Col K auto-formula evaluating to 0 with blank Col M must NOT trigger isBrokenJcContractorDependency inbound suppression bypass
  const row2ColKInbound = merge.inboundCellChanges.filter((c) => c.row0 === 1 && c.col0 === 10);
  assert.equal(row2ColKInbound.length, 1, "Wave 10 Row 2 Col K formula stays governed normally (not flagged as broken legacy Col M dependency)");
});

test("Cat237.15 — UI visibility helper, Income lock inversion, net-of-passthrough jobCostingPct & R63 Corp Tax", async () => {
  const {
    resolveDirectCostsUiState,
    getVisibleJobSearchScopes,
    getVisibleCommissionBasisOptions,
    resolveDefaultCommissionBasis,
  } = await import("../../utils/directCostsUiVisibility.js");
  const JOB_SEARCH_SCOPES = [
    { id: "all", label: "All fields", placeholder: "Search jobs by client, job name, project code, invoice, or direct cost..." },
    { id: "expenses", label: "Direct costs", placeholder: "Search direct costs..." },
  ];
  const {
    INCOME_MODE_COERCIONS,
    getIncomeModeStageWarning,
    computeFleetMatrixValidationConflicts,
  } = await import("../../utils/fleetMatrixStagingHelpers.js");
  const { resolveDirectCostsSettings } = await import("../../services/calcEngine/wave10DirectCostsVersion.js");
  const { resolveJobDualDirectCostsV2 } = await import("../../services/calcEngine/directCostsV2Helpers.js");
  const { applyWave10JobWriteFields, extractWave10JobModalFieldsFromRelJob } = await import("../../services/directCostsV2JobReadWriteHelpers.js");
  const { computeJobFeeAndMarginForCommission } = await import("../../services/commissionsScheduleEngine.js");
  const { computePerformance } = await import("../../services/calcEngine/statementsCalc.js");
  const {
    buildWave10JobRowFormulas,
    buildWave10PerformanceR63Formula,
    enrichWave10JobForSheetBridgeProjection,
  } = await import("../../services/sheetBridge/wave10SheetFormulas.js");
  const {
    compileJobEntityA1FormulaToSemantic,
    renderJobSemanticFormulaToSheetA1,
  } = await import("../../services/sheetBridge/sheetBridgeFormulaCompiler.js");

  // 5) Wave 10 v2 net-of-passthrough enrichment & semantic formula compiler support on non-legacy-JC Wave 10 tenants
  const upgradedAuto = enrichWave10JobForSheetBridgeProjection(
    { id: "j-old-auto", custom_formulas: { "0:10": '=IF(AG5="","",AG5*KeyInfo!$D$12)' } },
    5,
    { useDirectContractorCosts: true, jobCostingPct: 0.5 },
    { optOut: false }
  );
  assert.equal(upgradedAuto.custom_formulas["0:10"], '=IF(AG5="","",MAX(0,AG5-MAX(0,N(Q5)))*KeyInfo!$D$12)');

  const keptCustom = enrichWave10JobForSheetBridgeProjection(
    { id: "j-custom-k", custom_formulas: { "0:10": "=BY5" } },
    5,
    { useDirectContractorCosts: true, jobCostingPct: 0.5 },
    { optOut: false }
  );
  assert.equal(keptCustom.custom_formulas["0:10"], "=BY5");

  const compiled = compileJobEntityA1FormulaToSemantic(
    '=IF(AG5="","",MAX(0,AG5-MAX(0,N(Q5)))*KeyInfo!$D$12)',
    { tabName: "Confirmed", isJobCosting: false, isWave10V2: true, parentRow1: 5 }
  );
  assert.equal(compiled.kind, "semantic");
  assert.equal(
    compiled.semanticFormula,
    '=IF(@{job.revenue}="","",MAX(0,@{job.revenue}-MAX(0,N(@{job.jc_external_costs})))*@{keyinfo.job_costing_pct})'
  );
  assert.equal(
    renderJobSemanticFormulaToSheetA1(compiled.semanticFormula, {
      tabName: "Confirmed",
      isJobCosting: false,
      isWave10V2: true,
      parentRow1: 5,
    }),
    '=IF(AG5="","",MAX(0,AG5-MAX(0,N(Q5)))*KeyInfo!$D$12)'
  );

  // 1) UI visibility state & labels across all 4 combinations
  const noNo = resolveDirectCostsUiState({ isDualDirectCostsV2: true, useDirectContractorCosts: "No", useDirectPassthroughCosts: "No" });
  assert.equal(noNo.showJobDirectCosts, false);
  assert.equal(getVisibleJobSearchScopes(JOB_SEARCH_SCOPES, noNo).some((s) => s.id === "expenses"), false);
  assert.deepEqual(getVisibleCommissionBasisOptions(noNo).map((o) => o.value), ["pct_fee_revenue", "fixed_amount"]);
  assert.equal(resolveDefaultCommissionBasis(noNo), "pct_fee_revenue");

  const yesNo = resolveDirectCostsUiState({ isDualDirectCostsV2: true, useDirectContractorCosts: "Yes", useDirectPassthroughCosts: "No" });
  assert.equal(yesNo.showJobDirectCosts, true);
  assert.equal(yesNo.jobDirectCostsLabel, "Contractor costs");
  assert.equal(getVisibleJobSearchScopes(JOB_SEARCH_SCOPES, yesNo).find((s) => s.id === "expenses")?.label, "Contractor costs");
  const yesNoComm = getVisibleCommissionBasisOptions(yesNo);
  assert.deepEqual(yesNoComm.map((o) => o.value), ["pct_fee_revenue", "pct_all_direct_margin", "fixed_amount"]);
  assert.equal(yesNoComm.find((o) => o.value === "pct_all_direct_margin")?.label, "Percentage of revenue minus contractor costs");

  const noYes = resolveDirectCostsUiState({ isDualDirectCostsV2: true, useDirectContractorCosts: "No", useDirectPassthroughCosts: "Yes" });
  assert.equal(noYes.showJobDirectCosts, true);
  assert.equal(noYes.jobDirectCostsLabel, "Pass-through costs");
  assert.deepEqual(getVisibleCommissionBasisOptions(noYes).map((o) => o.value), ["pct_gross_margin", "pct_fee_revenue", "fixed_amount"]);
  assert.equal(resolveDefaultCommissionBasis(noYes), "pct_gross_margin");

  const yesYes = resolveDirectCostsUiState({ isDualDirectCostsV2: true, useDirectContractorCosts: "Yes", useDirectPassthroughCosts: "Yes" });
  assert.equal(yesYes.showJobDirectCosts, true);
  assert.equal(yesYes.jobDirectCostsLabel, "Direct costs");
  assert.equal(yesYes.hasBoth, true);
  assert.deepEqual(getVisibleCommissionBasisOptions(yesYes).map((o) => o.value), ["pct_gross_margin", "pct_fee_revenue", "pct_all_direct_margin", "fixed_amount"]);

  // 2) Income mode lock inversion: pass-through locked to Yes; contractor costs & jobCostingPct unlocked
  const incTki = {
    revenue_or_income_mode: "Income",
    use_direct_contractor_costs: "Yes",
    use_direct_passthrough_costs: "No",
    job_costing_pct: 0.5,
    key_info_extra: { wave10DirectCostsMigrated: true, templateVersion: "v10.0" },
  };
  const incCfg = resolveDirectCostsSettings(incTki);
  assert.equal(incCfg.useDirectPassthroughCosts, true);
  assert.equal(incCfg.useDirectContractorCosts, true);
  assert.equal(incCfg.jobCostingPct, 0.5);
  assert.deepEqual(INCOME_MODE_COERCIONS, [
    ["customisation.useDirectPassthroughCosts", "Yes"],
  ]);
  assert.equal(getIncomeModeStageWarning("customisation.useDirectContractorCosts", "Yes", "Income", "TestCo"), "");
  assert.match(getIncomeModeStageWarning("customisation.useDirectPassthroughCosts", "No", "Income", "TestCo"), /pass-through/i);
  assert.equal(
    computeFleetMatrixValidationConflicts(
      [{ clientId: "c1", clientName: "TestCo" }],
      { c1: { "customisation.useDirectContractorCosts": "Yes" } },
      (_c, k) => (k === "customisation.revenueFocus" ? "Income" : k === "customisation.useDirectPassthroughCosts" ? "Yes" : "Yes")
    ).length,
    0
  );

  // 3) job_costing_pct defaults to % of MAX(0, Revenue - Pass-through costs)
  const dualJob = {
    id: "j-net-pct",
    revenue: 10000,
    jc_contractor_costs: null,
    jc_external_costs: 2000,
    job_costing_opt_out: false,
  };
  const resolved = resolveJobDualDirectCostsV2({ job: dualJob, revenue: 10000, tenantKeyInfo: incTki });
  assert.equal(resolved.passthroughCosts, 2000);
  assert.equal(resolved.contractorCosts, 4000);
  assert.equal(resolved.totalDirectCosts, 6000);
  assert.equal(resolved.income, 8000);

  const writePatch = applyWave10JobWriteFields({ jobPayload: {}, nextJob: dualJob, tenantKeyInfo: incTki, jobsReady: true });
  assert.equal(writePatch.direct_costs, 6000);
  assert.equal(writePatch.jc_contractor_costs, null);
  assert.equal(writePatch.jc_external_costs, 2000);

  const readModal = extractWave10JobModalFieldsFromRelJob(dualJob, [], incTki);
  assert.equal(readModal.dcNum, 6000);

  const commMargins = computeJobFeeAndMarginForCommission(dualJob, [], incTki);
  assert.equal(commMargins.directCosts, 6000);
  assert.equal(commMargins.grossMargin, 8000);
  assert.equal(commMargins.allDirectMargin, 4000);

  assert.equal(
    buildWave10JobRowFormulas(5).autoContractorFormula,
    '=IF(AG5="","",MAX(0,AG5-MAX(0,N(Q5)))*KeyInfo!$D$12)'
  );
  assert.equal(
    buildWave10PerformanceR63Formula("G", 1),
    '=(G57-IF(KeyInfo!$B$15="Income",G22-IF(KeyInfo!$D$8="Yes",N(Calcs!KA2),0),G6-(G14+IF(KeyInfo!$D$8="Yes",N(Calcs!KA2),0))))*$G$55'
  );

  // 4) Income mode + Yes/Yes pipeline contractor costs deducted from R63 Corp Tax pipeline profit
  const fyCalendar = baseFyCalendar();
  const calcs = Array.from({ length: 36 }, (_, i) => ({
    ym: fyCalendar.months[i].ym,
    confirmed_revenue: 0,
    confirmed_net_income: 0,
    confirmed_direct_costs: 0,
    confirmed_contractor_costs: 0,
    confirmed_passthrough_costs: 0,
    pipeline_revenue: i === 0 ? 10000 : 0,
    pipeline_income: i === 0 ? 8000 : 0,
    pipeline_direct_costs: i === 0 ? 6000 : 0,
    pipeline_contractor_costs: i === 0 ? 4000 : 0,
    pipeline_passthrough_costs: i === 0 ? 2000 : 0,
  }));
  const nb = computeNbToFind({ calcsRollups: calcs, tenantKeyInfo: incTki, fyCalendar });
  const outg = computeOutgoingsRollups({ outgoingItems: [], calcsRollups: calcs, nbToFindResult: nb, tenantKeyInfo: incTki, fyCalendar });
  const perf = computePerformance({ calcsRollups: calcs, outgoingsResult: outg, nbToFindResult: nb, tenantKeyInfo: incTki, fyCalendar });
  // v57 = 4000 (8000 income - 4000 contr), v22 - pipeContr = 8000 - 4000 = 4000 -> v63 = (4000 - 4000) * 0.2 = 0
  assert.equal(perf.rows.R63[0], 0);
});

test("Cat237.14 — Proactive checks prefer typed SQL direct_costs over stale Wave 10 raw_scalars while preserving matching float precision", async () => {
  const { getProactiveEntitiesFromBundle, checkDirectCostsMismatchFromEntities_ } = await import("../../services/proactiveEntityChecks.js");
  const { checkUnreceivedExpensesFromEntities_ } = await import("../../services/proactiveEntitySecondaryChecks.js");

  const makeBundle = (rawDc, rawK = rawDc) => ({
    tenantKeyInfo: { job_costing_style: "JobCosting", use_direct_contractor_costs: "Yes", use_direct_passthrough_costs: "Yes", job_costing_pct: 2000 / 2750 },
    confirmedJobs: [
      {
        id: "b7a5f248-04d3-42ba-90dd-a1619972b066",
        tab_type: "confirmed",
        sheet_row_num: 149,
        customer_name: "Transform UK",
        job_name: "Jane Barrett Coaching (Q3/Q4 2026)",
        project_code: "e93d92ef-0731-4a76-abfd-5f0637e65837",
        revenue: 3500,
        direct_costs: 2545.45,
        jc_contractor_costs: 2545.45,
        jc_external_costs: 0,
        is_job_costing: true,
        job_type: "Project",
        start_date: "20-Aug-26",
        end_date: "4-Dec-26",
        no_end_date: false,
        raw_scalars: {
          0: "Transform UK",
          1: "Jane Barrett Coaching (Q3/Q4 2026)",
          2: "e93d92ef-0731-4a76-abfd-5f0637e65837",
          10: rawK,
          32: 3500,
          33: rawDc,
          35: "Project",
          37: "20-Aug-26",
          38: "4-Dec-26",
        },
      },
    ],
    pipelineJobs: [],
    invoicesByJobId: new Map(),
    expensesByJobId: new Map([
      [
        "b7a5f248-04d3-42ba-90dd-a1619972b066",
        [
          {
            id: "exp-real-1",
            job_id: "b7a5f248-04d3-42ba-90dd-a1619972b066",
            row_offset: 0,
            slot_index: 0,
            amount: 1516.67,
            external_app_id: "BILL-1",
            description: "Delivered coaching",
            status: "Received",
            received_date: "1-Nov-26",
          },
          {
            id: "exp-ph-1",
            job_id: "b7a5f248-04d3-42ba-90dd-a1619972b066",
            row_offset: 0,
            slot_index: 1,
            amount: 1028.78,
            external_app_id: "PLACE-EXP-1",
            description: "Estimate remaining",
            status: "Estimate",
            received_date: "1-Dec-26",
          },
        ],
      ],
    ]),
    retainerPeriodsByJobId: new Map(),
    seriesById: new Map(),
    outgoingItems: [],
    contractorEntries: [],
    employees: [],
    bridgeByTab: {},
  });

  // Case 1: Stale £9,625,000 raw_scalars from pre-repair Wave 10 keyinfo bug MUST be ignored in favor of typed SQL direct_costs (£2,545.45)
  const staleBundle = makeBundle(9625000);
  const { confirmedJobs: staleJobs } = getProactiveEntitiesFromBundle(staleBundle);
  assert.equal(staleJobs.length, 1);
  assert.equal(staleJobs[0].directCostsRaw, 2545.45, "Typed SQL direct_costs must beat stale raw_scalars[33]");

  const sharedStale = { relationalBundle: staleBundle, now: new Date("2026-12-31T18:00:00Z") };
  const unrecAlerts = checkUnreceivedExpensesFromEntities_("Beyond the Blueprint", sharedStale);
  assert.equal(unrecAlerts.length, 1);
  assert.equal(unrecAlerts[0].directCosts, "2545.45");
  assert.equal(unrecAlerts[0].unreceivedAmount, "1028.78");

  const mismatchAlerts = checkDirectCostsMismatchFromEntities_("Beyond the Blueprint", sharedStale);
  assert.equal(mismatchAlerts.length, 0, "1516.67 + 1028.78 == 2545.45 must produce zero direct_costs_mismatch alert");

  // Case 2: Matching unrounded float precision (2545.454555 vs typed 2545.45) MUST be preserved
  const preciseBundle = makeBundle(2545.454555);
  const { confirmedJobs: preciseJobs } = getProactiveEntitiesFromBundle(preciseBundle);
  assert.equal(preciseJobs[0].directCostsRaw, 2545.454555, "Matching raw_scalars float precision at 2dp must be preserved");
});

test("Cat237.16 — Scenario Planner dual direct costs flags, Addl. pass-through row, Row 12 unhide & Senior persistence", async () => {
  const {
    resolveScenarioDualFlags,
    buildScenarioManualAdjRows,
    formatScenarioJobDualTooltip,
  } = await import("../../utils/scenarioDualDirectCostsHelper.js");
  const { mutateFYDataForScenarios } = await import("../../services/deepDiveBuilderAndScenariosHelper.js");
  const { sanitizeScenarioConfigInput } = await import("../../services/portalScenariosService.js");
  const { buildScenarioSnapshot } = await import("../../utils/pulseNotesKeys.js");

  const mkFlags = (mode, contr, pt, adjs = undefined, recurringAdjustments = undefined) =>
    resolveScenarioDualFlags({ mode, isDualDirectCostsV2: true, useDirectContractorCosts: contr, useDirectPassthroughCosts: pt, adjs, recurringAdjustments });

  assert.equal(mkFlags("Revenue", "No", "No").showAddlPassthroughRow, false);
  assert.equal(mkFlags("Revenue", "Yes", "No").showAddlPassthroughRow, false);
  assert.equal(mkFlags("Revenue", "No", "Yes").showAddlPassthroughRow, true);
  assert.equal(mkFlags("Revenue", "Yes", "Yes").showAddlPassthroughRow, true);
  assert.equal(mkFlags("Income", "No", "Yes").showAddlPassthroughRow, false);
  assert.equal(mkFlags("Income", "Yes", "Yes").showAddlPassthroughRow, false);
  assert.equal(mkFlags("Revenue", "No", "No", { passthrough: [100, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }).showAddlPassthroughRow, true);

  const gpRows = buildScenarioManualAdjRows({ isIncomeMode: false, isNoGrossProfitMode: false, isSenior: false, showAddlPassthroughRow: true, manualAdjs: { delStaff: [], delExp: [], passthrough: [] } });
  assert.deepEqual(gpRows.map((r) => r.key), ["rev", "delStaff", "passthrough", "delExp", "nonDelStaff", "nonDelExp"]);

  const hiddenPtYear = {
    fyLabel: "FY27",
    headerMonths: ["Jan 27", "Feb 27", "Mar 27", "Apr 27", "May 27", "Jun 27", "Jul 27", "Aug 27", "Sep 27", "Oct 27", "Nov 27", "Dec 27"],
    statusValues: Array(12).fill("Forecast"),
    rows: Array.from({ length: 35 }, (_, i) => ({
      label: i === 3 ? "Confirmed revenue" : i === 4 ? "Pipeline revenue" : i === 5 ? "New business to find" : i === 8 ? "Total revenue" : i === 11 ? "Staff costs - delivery" : i === 12 ? "Hide" : i === 13 ? "Other expenses - delivery" : i === 15 ? "Total costs of sale" : i === 17 ? "Gross profit" : i === 22 ? "Staff costs - non-delivery" : i === 23 ? "Other expenses - non-delivery" : i === 25 ? "Total overheads" : i === 29 ? "Operating profit" : "Hide",
      monthlyValues: Array(12).fill(i === 3 || i === 8 || i === 17 || i === 29 ? "£10,000" : "£0"),
      monthlyMath: Array(12).fill(i === 3 || i === 8 || i === 17 || i === 29 ? 10000 : 0),
      totalVal: i === 3 || i === 8 || i === 17 || i === 29 ? "£120,000" : "£0",
      totalMath: i === 3 || i === 8 || i === 17 || i === 29 ? 120000 : 0,
    })),
  };
  const mut = mutateFYDataForScenarios(hiddenPtYear, {
    yearIndex: 1,
    mode: "Revenue",
    isDualDirectCostsV2: true,
    useDirectContractorCosts: "Yes",
    useDirectPassthroughCosts: "Yes",
    adjs: { nbChecked: Array(12).fill(true), rev: Array(12).fill(0), delStaff: Array(12).fill(0), passthrough: [1500, ...Array(11).fill(0)], delExp: Array(12).fill(0), nonDelStaff: Array(12).fill(0), nonDelExp: Array(12).fill(0) },
    jobs: [],
    outgoingsMeta: { mode: "Revenue", salariesDel: [Array(12).fill(0)], salariesNonDel: [Array(12).fill(0)], directCostsAsContractors: [Array(12).fill(0)] },
  });
  assert.equal(mut.rows[12].label, "Direct pass-through costs");
  assert.equal(mut.rows[12].monthlyMath[0], 1500);
  assert.equal(mut.rows[15].monthlyMath[0], 1500);
  assert.equal(mut.rows[17].monthlyMath[0], 8500);
  assert.equal(mut.rows[29].monthlyMath[0], 8500);

  const sanitized = sanitizeScenarioConfigInput({
    adjsByYear: { 1: { nbChecked: Array(12).fill(true), passthrough: [250, ...Array(11).fill(0)] } },
    recurringAdjustments: [{ id: "r1", label: "Extra media", category: "passthrough", monthlyAmount: 500, startYm: "2027-01", endYm: "2027-03" }],
  });
  assert.equal(sanitized.adjsByYear["1"].passthrough[0], 250);
  assert.equal(sanitized.recurringAdjustments[0].category, "passthrough");

  const snap = buildScenarioSnapshot({
    adjs: { passthrough: [250, ...Array(11).fill(0)], nbChecked: Array(12).fill(true) },
    headerMonths: hiddenPtYear.headerMonths,
  });
  assert.ok(snap.adjustments.some((a) => a.category === "Pass-through costs" && a.amount === 250));

  const tip = formatScenarioJobDualTooltip(
    { isDualDirectCostsV2: true, useDirectContractorCosts: true, useDirectPassthroughCosts: true, contractorCosts: "4000", externalCosts: "2000", directCosts: "6000" },
    (n) => `£${n}`,
    ",",
    true
  );
  assert.equal(tip, "Contractor costs: £4000 · Pass-through costs: £2000");
});
