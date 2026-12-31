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
  assert.equal(projected.formulasGrid[1][10], "=IF(AG2=\"\",\"\",AG2*KeyInfo!$D$12)");
  assert.equal(projected.formulasGrid[1][12] ?? "", "");
  assert.equal(projected.formulasGrid[1][13], '=IF(OR(AG2="",KeyInfo!$D$12=0),"",AG2*KeyInfo!$D$12)');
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
