import { readModuleFamilySource } from "./helpers/readSplitSource.mjs";
import "./helpers/offline-harness.mjs";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const { computeFyCalendar, computeDualFyCalendars } = await import("../../services/tenantKeyInfoService.js");
const {
  computeJobVectors,
  computeCalcsRollups,
  computeJobPeriodRecognitions,
  computeRechargedExpensesByMonth,
  computeMonthlyClientBreakdown,
} = await import("../../services/calcEngine/jobVectors.js");
const { computeSalariesRollups, isEmployeeActiveInMonth } = await import("../../services/calcEngine/salariesCalc.js");
const { computeBudgetModel, computeNbToFind, computeOutgoingsRollups } = await import("../../services/calcEngine/outgoingsCalc.js");
const { computeCash } = await import("../../services/calcEngine/statementsCalc.js");
const { evaluateSemanticFormula } = await import("../../services/semanticFormulaService.js");
import {
  expandDirtyDagClosure_,
  runPureRelationalCalculation,
  serializeDomainVectorsForDag_,
  markClientRelationalInputsDirty,
  recalculateClientPureRelational,
  _resetLocalRecalcSeqsForTest,
} from "../../services/calcEngine/pureRelationalCalcEngine.js";
const {
  resolveSemanticMonthlyColMap_,
  resolveSemanticSalariesColMap_,
} = await import("../../services/relationalWorkspaceInputsService.js");
const { reconstructBridgeInputsTabFromBundle } = await import("../../services/sheetBridge/sheetBridgeTabReconstructor.js");
const { projectBudgetItemsToGrid } = await import("../../services/relationalInputsService.js");
const { isCellAllowedForOutboundBridgeWrite } = await import("../../services/clientSheetBridgeService.js");

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");

describe("Cat66 — Phase 7–10 Forensic Audit Wave A (Calc Engine, DAG, Semantics & Rollover)", () => {
  it("C01 & H02: DAG serialization preserves Map/Set across partial recomputes & expands aliases / unknown tokens / vat actuals", () => {
    const partialPipe = expandDirtyDagClosure_(["pipeline"]);
    assert.equal(partialPipe.runConfirmed, false);
    assert.equal(partialPipe.runPipeline, true);
    assert.equal(partialPipe.runCalcs, true);

    const aliasJobs = expandDirtyDagClosure_(["jobs", "cash"]);
    assert.equal(aliasJobs.runConfirmed, true);
    assert.equal(aliasJobs.runPipeline, true);
    assert.equal(aliasJobs.runCash, true);

    const mixedUnknown = expandDirtyDagClosure_(["cash", "unknown_domain_typo"]);
    assert.equal(mixedUnknown.runConfirmed, true);
    assert.equal(mixedUnknown.runPipeline, true);
    assert.equal(mixedUnknown.runOutgoings, true);
    assert.equal(mixedUnknown.runCash, true);

    const fyCalendar = computeFyCalendar("2025-04-01", { fyCount: 3 });
    const confirmedJobs = [
      {
        id: "j-split-1",
        tab_type: "confirmed",
        customer_name: "Split Co",
        job_name: "Build",
        job_type: "Project",
        product_line: "PL1",
        revenue: 3000,
        direct_costs: 600,
        start_date: "2025-04-01",
        end_date: "2025-06-30",
        uneven_split: "[Split] Apr-25: 500, May-25: 1500, Jun-25: 1000",
      },
    ];
    const pipelineJobs = [
      {
        id: "j-pipe-1",
        tab_type: "pipeline",
        customer_name: "Pipe Co",
        job_name: "Pitch",
        job_type: "Project",
        product_line: "PL1",
        likelihood_pct: 0.5,
        revenue: 2000,
        direct_costs: 0,
        start_date: "2025-04-01",
        end_date: "2025-05-31",
        uneven_split: "[Split] Apr-25: 800, May-25: 1200",
      },
    ];
    const outgoingItems = [
      {
        id: "exp-1",
        section: "expense",
        sheet_row_num: 126,
        name: "Rent",
        vat_applicable: "Yes",
        invoice_timing: "Curr",
        payment_timing: "Curr",
        monthly_ym_amounts: { "2025-04": 1000 },
      },
    ];
    const baseInputs = {
      tenantKeyInfo: {
        fy_start_date: "2025-04-01",
        vat_rate: 0.2,
        uneven_split: "Yes",
        revenue_spread_method: "EvenByMonth",
      },
      fyCalendar,
      jobs: [...confirmedJobs, ...pipelineJobs],
      invoices: [],
      expenses: [],
      retainerPeriods: [],
      employees: [],
      outgoingItems,
      contractorEntries: [],
      budgetItems: [],
      nbToFindRow: null,
      statementInputs: {},
      cashAdjustments: [],
      vatPeriodActuals: [],
    };
    const fullRun = runPureRelationalCalculation(baseInputs);
    assert.ok(fullRun.confirmedVectors[0].splitMap instanceof Map);
    assert.ok(fullRun.outgoingsResult.rowValuesByItemId instanceof Map);
    assert.ok(fullRun.budgetResult.salaryItemMonthlyById instanceof Map);
    assert.ok(fullRun.meta.cashStaticMeta.clearedCells instanceof Set);

    // Simulate JSONB round-trip in pulse_calc_dag_states + partial pipeline-only & confirmed-only runs
    const serializedDv = serializeDomainVectorsForDag_({ inputs: baseInputs, result: fullRun });
    const roundTrippedDv = JSON.parse(JSON.stringify(serializedDv));
    const partialRunPipe = runPureRelationalCalculation(
      { ...baseInputs, _dagState: { domain_vectors: roundTrippedDv } },
      { dirtyDomains: ["pipeline"] }
    );
    assert.equal(Math.round(partialRunPipe.calcsRollups[0].confirmed_revenue), 500);
    assert.ok(partialRunPipe.confirmedVectors[0].splitMap instanceof Map);
    assert.ok(partialRunPipe.outgoingsResult.rowValuesByItemId instanceof Map);
    assert.ok(partialRunPipe.budgetResult.salaryItemMonthlyById instanceof Map);

    const partialDv2 = serializeDomainVectorsForDag_({ inputs: baseInputs, result: partialRunPipe });
    const partialRunConf = runPureRelationalCalculation(
      { ...baseInputs, _dagState: { domain_vectors: JSON.parse(JSON.stringify(partialDv2)) } },
      { dirtyDomains: ["confirmed"] }
    );
    assert.equal(Math.round(partialRunConf.calcsRollups[0].pipeline_revenue), 400);

    // Dirty ["vat"] refreshes R304/R305 from updated pulse_vat_period_actuals even without runOutgoings
    const vatActualRun = runPureRelationalCalculation(
      {
        ...baseInputs,
        _dagState: { domain_vectors: roundTrippedDv },
        vatPeriodActuals: [
          {
            period_ym: "2025-04",
            cash_vat_actual: 4321,
            accrual_vat_actual: 1234,
          },
        ],
      },
      { dirtyDomains: ["vat"] }
    );
    assert.equal(vatActualRun.outgoingsResult.R304[0], 4321);
    assert.equal(vatActualRun.outgoingsResult.R305[0], 1234);

    // Recon bank mutations trigger Cash recomputation
    const reconSrc = fs.readFileSync(path.join(REPO_ROOT, "services/relationalReconService.js"), "utf8");
    assert.ok(reconSrc.includes("recomputeCashIfReconReferenced_"));
  });

  it("C02 & L01: EvenByDay & EvenByDayFlatMonths spread + full-precision recharged & Slot-1 child check", () => {
    const fyCalendar = computeFyCalendar("2025-04-01", { fyCount: 1 });
    // Apr 2025 = 30 days (16..30 = 15 days), May 2025 = 31 days (1..15 = 15 days), totalDays = 30
    const job = [
      {
        id: "j-day-1",
        tab_type: "confirmed",
        customer_name: "Day Co",
        job_name: "Sprint",
        job_type: "Project",
        product_line: "PL1",
        revenue: 3000,
        direct_costs: 600,
        start_date: "2025-04-16",
        end_date: "2025-05-15",
      },
    ];

    const byDayTki = { fy_start_date: "2025-04-01", revenue_spread_method: "EvenByDay", uneven_split: "No" };
    const vecDay = computeJobVectors({ jobs: job, tenantKeyInfo: byDayTki, tabType: "confirmed" });
    const rollDay = computeCalcsRollups({ confirmedVectors: vecDay, tenantKeyInfo: byDayTki, fyCalendar });
    assert.ok(Math.abs(rollDay[0].confirmed_revenue - 1500) < 1e-6);
    assert.ok(Math.abs(rollDay[1].confirmed_revenue - 1500) < 1e-6);

    const recDay = computeJobPeriodRecognitions({
      confirmedVectors: vecDay,
      confirmedJobs: job,
      confirmedInvoices: [
        {
          job_id: "j-day-1",
          cost_month: "2025-04-15",
          of_which_recharged: 333.33,
          raw_cells: { 5: 333.3333333333333 },
        },
      ],
      tenantKeyInfo: byDayTki,
      fyCalendar,
    });
    const aprRec = recDay.find((r) => r.period_ym === "2025-04");
    assert.ok(Math.abs(aprRec.recognised_revenue - 1500) < 1e-6);
    assert.ok(Math.abs(aprRec.recharged_amount - -333.3333333333333) < 1e-9);

    const flatTki = { fy_start_date: "2025-04-01", revenue_spread_method: "EvenByDayFlatMonths", uneven_split: "No" };
    const vecFlat = computeJobVectors({ jobs: job, tenantKeyInfo: flatTki, tabType: "confirmed" });
    const rollFlat = computeCalcsRollups({ confirmedVectors: vecFlat, tenantKeyInfo: flatTki, fyCalendar });
    // Apr fraction = 15/30 = 0.5, May fraction = 15/31; sum = 0.5 + 15/31
    const totalFlat = 0.5 + 15 / 31;
    assert.ok(Math.abs(rollFlat[0].confirmed_revenue - 3000 * (0.5 / totalFlat)) < 1e-6);
    assert.ok(Math.abs(rollFlat[1].confirmed_revenue - 3000 * ((15 / 31) / totalFlat)) < 1e-6);

    const mbFlat = computeMonthlyClientBreakdown({ confirmedVectors: vecFlat, tenantKeyInfo: flatTki, fyCalendar });
    assert.ok(Math.abs(mbFlat[0].confirmedItems[0].revenue - rollFlat[0].confirmed_revenue) < 1e-6);

    // L01: computeRechargedExpensesByMonth preserves full-precision raw_cells[5] / _exact
    const rech = computeRechargedExpensesByMonth({
      confirmedJobs: job,
      confirmedInvoices: [
        { job_id: "j-day-1", cost_month: "2025-04-15", of_which_recharged: 333.33, raw_cells: { 5: 1000 / 3 } },
        { job_id: "j-day-1", cost_month: "2025-04-15", of_which_recharged: 333.33, raw_cells: { 5: 1000 / 3 } },
        { job_id: "j-day-1", cost_month: "2025-04-15", of_which_recharged: 333.33, raw_cells: { 5: 1000 / 3 } },
      ],
      fyCalendar,
    });
    assert.ok(Math.abs(rech.rechargedPositiveByMonth[0] - 1000) < 1e-9);

    // L01: child row with only Slot 2 (slot_index = 1) does not falsely activate slot1InvAmount
    const childVecs = computeJobVectors({
      jobs: [{ id: "ret-1", tab_type: "confirmed", customer_name: "RetCo", job_name: "Monthly", job_type: "Retainer", revenue: 1000 }],
      retainerPeriods: [{ id: "rp-1", job_id: "ret-1", row_offset: 1, start_date: "2025-04-01", end_date: "2025-04-30" }],
      invoices: [{ job_id: "ret-1", row_offset: 1, slot_index: 1, amount: 1000, send_date: "2025-04-15" }],
      tenantKeyInfo: { fy_start_date: "2025-04-01" },
    });
    const childRow = childVecs.find((v) => v.isChildRow);
    assert.equal(childRow.slot1InvAmount, 0);
  });

  it("C03, C05 & C04: Rollover skips covered fy_months_by_index bands & strips stale in-window positional cols", () => {
    // C03: Rolling window (sheet_fy_start_date +1 yr while fy1_months still holds pre-roll FY0)
    const dual = computeDualFyCalendars({ fy_start_date: "2025-04-01", sheet_fy_start_date: "2026-04-01", fy_count: 4 });
    const fyCalendar = dual.pulseFyCalendar;
    const preRollRun = runPureRelationalCalculation({
      tenantKeyInfo: { fy_start_date: "2025-04-01", sheet_fy_start_date: "2026-04-01", fy_count: 4 },
      fyCalendar,
      statementInputs: {
        performance: [
          {
            row_index: 2,
            fy_months_by_index: {
              0: Array(12).fill("Actual"),
              1: Array(12).fill("Forecast"),
              2: Array(12).fill("Forecast"),
              3: Array(12).fill("Forecast"),
            },
            // Old pre-roll fy1..fy3 still present on row before persistence
            fy1_months: Array(12).fill("Actual"),
            fy2_months: Array(12).fill("Forecast"),
            fy3_months: Array(12).fill("Forecast"),
          },
        ],
      },
      confirmedJobs: [],
      pipelineJobs: [],
      retainerPeriods: [],
      employees: [],
      outgoingItems: [],
      contractorEntries: [],
      budgetItems: [],
      cashAdjustments: [],
    });
    // Month 12 (FY2 / 2026-04) must remain "Forecast" (not overwritten by old fy1_months "Actual")
    assert.equal(preRollRun.performanceResult.rows.R2[12], "Forecast");

    // C05: resolveSemanticMonthlyColMap_ / resolveSemanticSalariesColMap_ / Reconstructor strip stale in-window cols after rollover
    const ymToCol = new Map([["2026-04", 6], ["2027-04", 21], ["2028-04", 36]]);
    const outItem = {
      monthly_amounts: { 6: 500, 36: 999 }, // stale pre-roll values shifted under old window
      monthly_ym_amounts: { "2025-04": 500, "2026-04": 1200 },
    };
    const resolvedOut = resolveSemanticMonthlyColMap_(outItem, "monthly_ym_amounts", "monthly_amounts", ymToCol);
    assert.equal(resolvedOut["6"], 1200);
    assert.equal(resolvedOut["36"], undefined);

    const salLookup = {
      colToKey: new Map([[11, "2026-04:salary"], [95, "2027-04:salary"]]),
      keyToCol: new Map([["2026-04:salary", 11], ["2027-04:salary", 95]]),
    };
    const resolvedSal = resolveSemanticSalariesColMap_(
      { monthly_overrides: { 11: 100, 95: 777 }, monthly_ym_overrides: { "2025-04:salary": 100, "2026-04:salary": 2500 } },
      "monthly_ym_overrides",
      "monthly_overrides",
      salLookup
    );
    assert.equal(resolvedSal["11"], 2500);
    assert.equal(resolvedSal["95"], undefined);

    const reconGrid = reconstructBridgeInputsTabFromBundle(
      {
        rollups: {
          _outgoingsRollups: { rows: { 0: { 6: "2026-04-01", 21: "2027-04-01", 36: "2028-04-01" } } },
        },
        outgoingItems: [{ id: "o1", section: "expense", sheet_row_num: 126, name: "Host", ...outItem }],
      },
      "Outgoings"
    );
    assert.equal(reconGrid.valuesGrid[125][36], undefined);

    // C04: Pure relational engine refreshes Row-1 headers & invalidates YM cache
    const engineSrc = readModuleFamilySource(REPO_ROOT, "services/calcEngine/pureRelationalCalcEngine.js");
    assert.ok(engineSrc.includes("invalidateClientYmLookupsCache(clientId)"));
    assert.ok(engineSrc.includes("refreshRow1MonthHeaders_"));
  });

  it("H01: JobCosting in-memory semantic formulas + KeyInfo rate changes trigger sync", () => {
    const jcTki = {
      fy_start_date: "2025-04-01",
      job_costing_style: "JobCosting",
      standard_charge_out_rate: 1000,
      contractor_day_rate: 400,
    };
    const vecs = computeJobVectors({
      jobs: [
        {
          id: "jc-1",
          tab_type: "confirmed",
          customer_name: "JC Client",
          job_name: "Consult",
          job_type: "Project",
          start_date: "2025-04-01",
          end_date: "2025-04-30",
          jc_job_revenue: 10000,
          jc_external_costs: 500,
          revenue: 10000,
          direct_costs: 999, // stale stored cost
          semantic_formulas: {
            direct_costs: "=(@{job.jc_job_revenue}/@{keyinfo.standard_charge_out_rate})*@{keyinfo.contractor_day_rate}+@{job.jc_external_costs}",
          },
        },
      ],
      tenantKeyInfo: jcTki,
    });
    // Expected: (10000 / 1000) * 400 + 500 = 4500
    assert.equal(vecs[0].directCosts, 4500);

    const settingsSrc = fs.readFileSync(path.join(REPO_ROOT, "services/clientSettingsService.js"), "utf8");
    assert.ok(settingsSrc.includes("syncRelationalJobCustomFormulasDirect_"));
    const committerSrc = fs.readFileSync(path.join(REPO_ROOT, "services/sheetBridge/sheetBridgeInboundCommitter.js"), "utf8");
    assert.ok(committerSrc.includes('inboundSet.has("KeyInfo")') && committerSrc.includes("syncRelationalJobCustomFormulasDirect_"));
  });

  it("H03 & H05: Semantic formula blank equality / ROUND(-1.5) / AVERAGE / ^ / IF & multi-horizon Cash overrides", () => {
    const env = (k) => (k === "keyinfo.blank_pct" ? null : k === "keyinfo.rate" ? 10 : null);
    assert.equal(evaluateSemanticFormula('=IF(@{keyinfo.blank_pct}="", 1, @{keyinfo.blank_pct})', env).value, 1);
    assert.equal(evaluateSemanticFormula('=ISBLANK(@{keyinfo.blank_pct})', env).value, true);
    assert.equal(evaluateSemanticFormula('=IF(@{keyinfo.blank_pct}=0, 1, 0)', env).value, 1);
    assert.equal(evaluateSemanticFormula("=ROUND(-1.5, 0)", env).value, -2);
    assert.equal(evaluateSemanticFormula("=ROUND(1.005, 2)", env).value, 1.01);
    assert.equal(evaluateSemanticFormula("=AVERAGE(100, @{keyinfo.blank_pct}, 200)", env).value, 150);
    assert.equal(evaluateSemanticFormula("=2^3^2", env).value, 64);
    assert.equal(evaluateSemanticFormula('=IF(@{keyinfo.blank_pct}="", , @{keyinfo.rate})', env).value, 0);

    // H03: windowOffsetMonths = 12 Cash R4, R45, uncompiled A1 formula against bridgeCal, and @{outgoings.row_13:<ym>}
    const dual = computeDualFyCalendars({ fy_start_date: "2025-04-01", sheet_fy_start_date: "2026-04-01", fy_count: 4 });
    const rowValuesBySheetNum = new Map([[13, Array(48).fill(250)]]);
    const cash = computeCash({
      calcsRollups: Array.from({ length: 48 }, () => ({})),
      outgoingsResult: { rowValuesBySheetNum },
      performanceResult: { rows: {} },
      vatResult: { rows: {} },
      cashAdjustments: [
        // Month 12 = 2026-04 (Bridge Col B, m = 12): static R4 & R45 carryovers + uncompiled =Outgoings!B13+50 (stale raw_value=999)
        { sheet_row_num: 4, period_ym: "2026-04", sheet_col_idx: 1, numeric_value: 5000, raw_value: 5000, formula: "" },
        { sheet_row_num: 45, period_ym: "2026-04", sheet_col_idx: 1, numeric_value: 8000, raw_value: 8000, formula: "" },
        { sheet_row_num: 7, period_ym: "2026-04", sheet_col_idx: 1, numeric_value: 999, raw_value: 999, formula: "=Outgoings!G13+50" },
        { sheet_row_num: 10, period_ym: "2026-04", sheet_col_idx: 1, formula: "=@{outgoings.row_13:2026-04}", semantic_formula: "=@{outgoings.row_13:2026-04}" },
      ],
      cashStaticMeta: {},
      tenantKeyInfo: { fy_start_date: "2025-04-01", sheet_fy_start_date: "2026-04-01" },
      fyCalendar: dual.pulseFyCalendar,
      windowOffsetMonths: 12,
    });
    assert.equal(cash.rows.R4[12], 5000);
    assert.equal(cash.rows.R45[12], 8000);
    assert.equal(cash.rows.R7[12], 300); // 250 + 50, NOT stale 999
    assert.equal(cash.rows.R10[12], 250);
  });

  it("H04, M01, M02 & M03: Budget unpinned revenue/DC, Outgoings R8 bridge offset, NBtoFind overrides, & Salaries end<start / sub-col formula", () => {
    const fyCalendar = computeFyCalendar("2025-04-01", { fyCount: 2 });
    const bud = computeBudgetModel({
      budgetItems: [
        { id: "rev-unpinned", section: "revenue", sheet_row_num: null, monthly_ym_values: { "2025-04": 4000 } },
        { id: "dc-unpinned", section: "direct_cost", sheet_row_num: null, monthly_ym_values: { "2025-04": 1000 } },
        { id: "inc-unpinned", section: "income", sheet_row_num: null, monthly_ym_values: { "2025-04": 500 } },
      ],
      tenantKeyInfo: { fy_start_date: "2025-04-01", revenue_or_income_mode: "Income" },
      fyCalendar,
    });
    assert.equal(bud.rows.R10[0], 4000);
    assert.equal(bud.rows.R18[0], 1000);
    assert.equal(bud.rows.R26[0], 3500);

    // Budget Grid unpinned placement bounds check + Outgoings dividend col bounds
    const budGrid = projectBudgetItemsToGrid({
      items: [
        { id: "rev-1", section: "revenue", name: "Rev", monthly_ym_values: { "2025-04": 100 } },
        { id: "dc-1", section: "direct_cost", name: "DC", monthly_ym_values: { "2025-04": 50 } },
        { id: "inc-1", section: "manual_income", name: "Inc", monthly_ym_values: { "2025-04": 25 } },
      ],
      ymLookups: { Budget: { ymToCol: new Map([["2025-04", 6]]), colToYm: new Map([[6, "2025-04"]]) } },
      strictYmWindow: true,
    });
    assert.equal(budGrid.placedRowByItemId.get("rev-1"), 8);
    assert.equal(budGrid.placedRowByItemId.get("dc-1"), 13);
    assert.equal(budGrid.placedRowByItemId.get("inc-1"), 24);
    assert.equal(isCellAllowedForOutboundBridgeWrite("Outgoings", 118, 6, "", 10), true);

    // M02: NBtoFind @{budget.total_rev} when A12="No" + custom R12/R20 overrides
    const nb = computeNbToFind({
      nbToFindRow: {
        use_targets: "Yes",
        use_budget_for_targets: "No",
        direct_costs_pct: 0.25,
        field_formulas: {
          "total_income_targets:2025-04": "=Budget!G26",
          "ym_dc_calc_row:2025-04": "=999",
        },
        custom_formulas: {
          "11:6": '=IF($A$12="Yes",Budget!G26,"")', // canonical R12 should NOT mask default
          "19:6": "=999",
        },
      },
      budgetResult: { rows: { R26: [6000] } },
      calcsRollups: [{ confirmed_revenue: 1000, pipeline_revenue: 500 }],
      tenantKeyInfo: { fy_start_date: "2025-04-01", revenue_or_income_mode: "Revenue" },
      fyCalendar,
    });
    assert.equal(nb.R10[0], 6000);
    assert.equal(nb.R12[0], "");
    assert.equal(nb.R20[0], 999);
    assert.equal(nb.R23[0], 999);

    // M01: Outgoings R8 Profit Share aligns with windowOffsetMonths when sheet_bridge_mode = 'live'
    const dual4 = computeDualFyCalendars({ fy_start_date: "2025-04-01", sheet_fy_start_date: "2026-04-01", fy_count: 4 });
    const outg = computeOutgoingsRollups({
      calcsRollups: dual4.pulseFyCalendar.months.map(() => ({ confirmed_revenue: 10000, pipeline_revenue: 0, dashboardR9: 10000 })),
      salariesResult: { monthlyRollups: dual4.pulseFyCalendar.months.map(() => ({ grossStaffCost: 0, totalSalariesCash: 0 })) },
      tenantKeyInfo: {
        fy_start_date: "2025-04-01",
        sheet_fy_start_date: "2026-04-01",
        fy_count: 4,
        sheet_bridge_mode: "live",
        profit_share_pct: 0.1,
        profit_share_accrual: "Accrual",
        profit_share_payment: "YearlyM16",
        use_gross_profit_method: "No",
      },
      fyCalendar: dual4.pulseFyCalendar,
      windowOffsetMonths: 12,
    });
    // m=27 is bm=15 (Sheet FY2 Month 4, Col Y -> DOES have YearlyM16 for winFy1 = FY1); m=39 is bm=27 (Sheet FY3 Month 4 -> lacks YearlyM16!)
    assert.ok(outg.R8[27] > 0);
    assert.equal(outg.R8[39], 0);

    // M03: end_date < start_date never active & never negative; same-row monthly salary col L overrides evaluate cleanly
    const aprMonth = fyCalendar.months[0];
    assert.equal(
      isEmployeeActiveInMonth({ start_date: "2025-04-20", end_date: "2025-04-05" }, aprMonth),
      false
    );
    const salRes = computeSalariesRollups({
      employees: [
        {
          id: "e1",
          sheet_row_num: 4,
          employee_name: "Alice",
          fte_salary: 60000,
          fte: 1,
          start_date: "2025-04-01",
          has_pension: "Yes",
          field_formulas: { "ym:2025-04:er_pension": "=L4*0.05" },
          custom_formulas: { 16: "=L4*0.05" },
        },
        {
          id: "e2",
          sheet_row_num: 5,
          employee_name: "BadDates",
          fte_salary: 48000,
          fte: 1,
          start_date: "2025-04-20",
          end_date: "2025-04-10",
        },
      ],
      tenantKeyInfo: { fy_start_date: "2025-04-01" },
      fyCalendar,
    });
    assert.equal(salRes.employeeBreakdowns[0].months[0].effective.er_pension, 250);
    assert.equal(salRes.employeeBreakdowns[1].months[0].forecast.salary, 0);
  });

  it("Pinned Budget Income rows 21..25 (section=revenue) are never double-counted into unpinnedRevItems / R10 / R26 / NBtoFind", () => {
    const fyCalendar = computeFyCalendar("2025-04-01", { fyCount: 1 });

    // Revenue mode: pinned row 5 + pinned rows 21..25 (stored with section='revenue' by BUDGET_ROW_SECTIONS)
    const revBud = computeBudgetModel({
      budgetItems: [
        { id: "r5", section: "revenue", sheet_row_num: 5, monthly_ym_values: { "2025-04": 112880 } },
        { id: "r21", section: "revenue", sheet_row_num: 21, monthly_ym_values: { "2025-04": 112880 }, field_formulas: { "ym:2025-04": "=G5-G13" } },
        { id: "r22", section: "revenue", sheet_row_num: 22, monthly_ym_values: { "2025-04": 0 } },
        { id: "r23", section: "revenue", sheet_row_num: 23, monthly_ym_values: { "2025-04": 0 } },
        { id: "r24", section: "revenue", sheet_row_num: 24, monthly_ym_values: { "2025-04": 0 } },
        { id: "r25", section: "revenue", sheet_row_num: 25, monthly_ym_values: { "2025-04": 0 } },
      ],
      tenantKeyInfo: { fy_start_date: "2025-04-01", revenue_or_income_mode: "Revenue" },
      fyCalendar,
    });
    assert.equal(revBud.rows.R5[0], 112880);
    assert.equal(revBud.rows.R10[0], 112880);
    assert.equal(revBud.rows.R21[0], 112880);
    assert.equal(revBud.rows.R26[0], 112880);

    const nb = computeNbToFind({
      nbToFindRow: {
        use_targets: "Yes",
        use_budget_for_targets: "Yes",
        direct_costs_pct: 0,
        ym_use_nb_flags: { "2025-04": "Yes" },
      },
      budgetResult: revBud,
      calcsRollups: [{ confirmed_revenue: 116146.29, pipeline_revenue: 14215 }],
      tenantKeyInfo: { fy_start_date: "2025-04-01", revenue_or_income_mode: "Revenue" },
      fyCalendar,
    });
    assert.equal(nb.R12[0], 112880);
    assert.ok(Math.abs(nb.R14[0] - (-17481.29)) < 1e-6);
    assert.equal(nb.R18[0], 0);

    // Income mode: pinned rows 5, 13, 21..25 (section='revenue') + genuine unpinned items (sheet_row_num=null)
    const incBud = computeBudgetModel({
      budgetItems: [
        { id: "r5", section: "revenue", sheet_row_num: 5, monthly_ym_values: { "2025-04": 10000 } },
        { id: "r13", section: "direct_cost", sheet_row_num: 13, monthly_ym_values: { "2025-04": 2000 } },
        { id: "r21", section: "revenue", sheet_row_num: 21, monthly_ym_values: { "2025-04": 8000 } },
        { id: "r24", section: "revenue", sheet_row_num: 24, monthly_ym_values: { "2025-04": 500 } },
        { id: "u-rev", section: "revenue", sheet_row_num: null, monthly_ym_values: { "2025-04": 1000 } },
        { id: "u-dc", section: "direct_cost", sheet_row_num: null, monthly_ym_values: { "2025-04": 200 } },
        { id: "u-inc", section: "income", sheet_row_num: null, monthly_ym_values: { "2025-04": 300 } },
      ],
      tenantKeyInfo: { fy_start_date: "2025-04-01", revenue_or_income_mode: "Income" },
      fyCalendar,
    });
    assert.equal(incBud.rows.R10[0], 11000);
    assert.equal(incBud.rows.R18[0], 2200);
    assert.equal(incBud.rows.R21[0], 8000);
    assert.equal(incBud.rows.R24[0], 500);
    assert.equal(incBud.rows.R26[0], 9600);
  });

  it("markClientRelationalInputsDirty advances strictly past lingering Redis clean_seq when dirty_seq expires, and split_invoice updates raw_scalars['32']", async () => {
    const { resetOfflineHarness } = await import("./helpers/offline-harness.mjs");
    const { buildPureRelationalPhase9TenantFixture, makeSyntheticUuid } = await import("./fixtures/format-v2-snapshots.mjs");
    const f = buildPureRelationalPhase9TenantFixture({
      clientId: makeSyntheticUuid(66099),
      clientName: "Recalc Seq Test Co",
      clientSheetId: "sb-client-recalc-seq",
      masterSheetId: "sb-master-recalc-seq",
      reconSheetId: "sb-recon-recalc-seq",
    });
    const h = resetOfflineHarness({
      supabaseSeed: f.tables,
      supabaseOptions: { strictSchema: true },
    });

    // Simulate 24h TTL expiry of dirty_seq while clean_seq=5 remains in Redis
    _resetLocalRecalcSeqsForTest(f.clientId);
    await h.redis.del(`pulse:recalc_dirty_seq:${f.clientId}`);
    await h.redis.set(`pulse:recalc_clean_seq:${f.clientId}`, "5", { EX: 86400 });

    const dirtySeq = await markClientRelationalInputsDirty(f.clientId);
    assert.equal(dirtySeq, 6, "markClientRelationalInputsDirty must seed from lingering clean_seq=5 and advance to 6");
    assert.equal(await h.redis.get(`pulse:recalc_dirty_seq:${f.clientId}`), "6");

    const recalcRes = await recalculateClientPureRelational({
      clientId: f.clientId,
      clientName: f.clientName,
      persist: true,
    });
    assert.equal(recalcRes.persisted, true, "Recalc must persist rather than aborting as skippedSuperseded");
    assert.equal(Boolean(recalcRes.skippedSuperseded), false);
    assert.equal(await h.redis.get(`pulse:recalc_clean_seq:${f.clientId}`), "6");

    // Also verify applyTriageSplitInvoiceDirect uses applyTypedJobFieldWrite_ so raw_scalars['32'] stays synced
    const rtSrc = readModuleFamilySource(REPO_ROOT, "services/relationalTriageService.js");
    const splitStart = rtSrc.indexOf("export async function applyTriageSplitInvoiceDirect");
    assert.ok(splitStart > 0);
    const splitBody = rtSrc.slice(splitStart);
    assert.ok(
      splitBody.includes('applyTypedJobFieldWrite_(draftJob, "revenue", nextRevNum'),
      "applyTriageSplitInvoiceDirect must update revenue via applyTypedJobFieldWrite_ to keep raw_scalars['32'] in sync"
    );
    assert.ok(
      splitBody.includes('applyTypedJobFieldWrite_(draftJob, "recharged_expenses", newRechNum'),
      "applyTriageSplitInvoiceDirect must update recharged_expenses via applyTypedJobFieldWrite_"
    );
  });
});
