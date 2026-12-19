import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { computeFyCalendar } from "../../services/tenantKeyInfoService.js";
import { computeJobVectors, utcYmdToSerial } from "../../services/calcEngine/jobVectors.js";
import { computeSalariesRollups } from "../../services/calcEngine/salariesCalc.js";
import {
  evalSafeArithmeticFormula_,
  computeBudgetModel,
  computeNbToFind,
  computeOutgoingsRollups,
} from "../../services/calcEngine/outgoingsCalc.js";
import {
  computePerformance,
  computeDashboard,
  computeGpByPl,
  computeVatQuarterIndex,
  computeVat,
  computeCash,
  computeYear0,
} from "../../services/calcEngine/statementsCalc.js";

function makeBaseTenantKeyInfo(overrides = {}) {
  const taxBand25a = {
    eeNicPrimaryThreshold: 1048,
    eeNicUel: 4189,
    eeNicRateMain: 0.08,
    eeNicMaxMain: (4189 - 1048) * 0.08,
    eeNicRateAboveUel: 0.02,
    erNicSecondaryThreshold: 417,
    erNicRateAboveSt: 0.15,
    studentLoanThreshold: 2172,
    studentLoanRate: 0.09,
    pensionMinThreshold: 520,
    pensionMaxThreshold: 4189,
    pensionEeRate: 0.05,
    pensionErRate: 0.03,
    payePersonalAllowance: 1047.5,
    payeBasicLimit: 4189,
    payeBasicRate: 0.2,
    payeBasicTaxMax: (4189 - 1047.5) * 0.2,
    payeHigherLimit: 10428.33,
    payeHigherRate: 0.4,
    payeHigherTaxMax: (10428.33 - 4189) * 0.4,
    payeAdditionalRate: 0.45,
    payeTaperStart: 8333.33,
    payeTaperEnd: 10428.33,
    payeTaperMaxReduction: 1047.5,
    payeTaperRate: 0.5,
  };
  return {
    fy_start_date: utcYmdToSerial(2025, 4, 1),
    revenue_or_income_mode: "Revenue",
    direct_costs_mode: "Contractors",
    use_gross_profit_method: "Yes",
    vat_payment_scheme: "Accrual",
    vat_quarters: "Jan-Mar, Apr-Jun, Jul-Sep, Oct-Dec",
    vat_rate: 0.2,
    tax_payment_method: "Transfers",
    paye_cycle: "Monthly",
    employment_allowance_eligible: "Yes",
    employment_allowance_amount: 10500,
    cashflow_contractors_method: "Notes metadata",
    profit_share_pct: 0,
    profit_share_accrual: "None",
    profit_share_payment: "None",
    payroll_tax_tables: {
      "25a": taxBand25a,
      "26a": { ...taxBand25a },
      "27a": { ...taxBand25a },
      "28a": { ...taxBand25a },
    },
    ...overrides,
  };
}

function makeDummyCalcs(fyCalendar, { confRev = 50000, pipeRev = 10000, confDc = 10000, pipeDc = 2000 } = {}) {
  return fyCalendar.months.map((mInfo, idx) => ({
    monthIndex: idx,
    fyIndex: mInfo.fyIndex,
    monthInFy: mInfo.monthInFy,
    ym: mInfo.ym,
    confirmed_revenue: confRev,
    confirmed_net_income: confRev - confDc,
    confirmed_direct_costs: confDc,
    pipeline_revenue: pipeRev,
    pipeline_income: pipeRev - pipeDc,
    pipeline_direct_costs: pipeDc,
    confirmed_cash_in: confRev * 1.2,
    pipeline_cash_in: pipeRev * 1.2,
    confirmed_direct_costs_out: confDc * 1.2,
    pipeline_direct_costs_out: pipeDc * 1.2,
    confirmed_output_vat_on_inv_sent: confRev * 0.2,
    pipeline_output_vat_on_inv_sent: pipeRev * 0.2,
    confirmed_input_vat_on_cost_rec: confDc * 0.2,
    pipeline_input_vat_on_cost_rec: pipeDc * 0.2,
    confirmed_output_vat_on_cash_in: confRev * 0.2,
    pipeline_output_vat_on_cash_in: pipeRev * 0.2,
    confirmed_input_vat_on_cost_paid: confDc * 0.2,
    pipeline_input_vat_on_cost_paid: pipeDc * 0.2,
    confirmed_income_booked: confRev - confDc,
    confirmed_retainer_revenue: confRev * 0.6,
    confirmed_project_revenue: confRev * 0.4,
    confirmed_retainer_income: (confRev - confDc) * 0.6,
    confirmed_project_income: (confRev - confDc) * 0.4,
    pipeline_retainer_revenue: pipeRev,
    pipeline_project_revenue: 0,
    pipeline_retainer_income: pipeRev - pipeDc,
    pipeline_project_income: 0,
    plBreakdowns: {
      confirmed: {
        PL1: { retainerRevenue: confRev * 0.6, projectRevenue: confRev * 0.4, retainerIncome: (confRev - confDc) * 0.6, projectIncome: (confRev - confDc) * 0.4 },
      },
      pipeline: {
        PL1: { retainerRevenue: pipeRev, projectRevenue: 0, retainerIncome: pipeRev - pipeDc, projectIncome: 0 },
      },
    },
  }));
}

test("evalSafeArithmeticFormula_ evaluates numeric expressions and rejects unsafe tokens", () => {
  assert.equal(evalSafeArithmeticFormula_("=3300/12"), 275);
  assert.equal(evalSafeArithmeticFormula_("=588/1.2"), 490);
  assert.equal(evalSafeArithmeticFormula_("=(48000/12)+500"), 4500);
  assert.equal(evalSafeArithmeticFormula_("=2*300*4.2"), 2520);
  assert.equal(evalSafeArithmeticFormula_("=-12199.55"), -12199.55);
  assert.equal(evalSafeArithmeticFormula_("=1/0"), null);
  assert.equal(evalSafeArithmeticFormula_("=process.exit(1)"), null);
  assert.equal(evalSafeArithmeticFormula_("=A1+B2"), null);
  assert.equal(evalSafeArithmeticFormula_("275"), null);
});

test("computeVatQuarterIndex matches all 3 VAT quarter patterns & FY starts verbatim", () => {
  const fyApr = computeFyCalendar(utcYmdToSerial(2025, 4, 1));
  const fyJan = computeFyCalendar(utcYmdToSerial(2025, 1, 1));
  const fyFeb = computeFyCalendar(utcYmdToSerial(2025, 2, 1));
  const fyDec = computeFyCalendar(utcYmdToSerial(2025, 12, 1));

  assert.equal(computeVatQuarterIndex({ vat_quarters: "Jan-Mar, Apr-Jun, Jul-Sep, Oct-Dec" }, fyApr), 2);
  assert.equal(computeVatQuarterIndex({ vat_quarters: "Jan-Mar, Apr-Jun, Jul-Sep, Oct-Dec" }, fyJan), 2);
  assert.equal(computeVatQuarterIndex({ vat_quarters: "Feb-Apr, May-Jul, Aug-Oct, Nov-Jan" }, fyFeb), 2);
  assert.equal(computeVatQuarterIndex({ vat_quarters: "Mar-May, Jun-Aug, Sep-Nov, Dec-Feb" }, fyApr), 1);
  assert.equal(computeVatQuarterIndex({ vat_quarters: "Mar-May, Jun-Aug, Sep-Nov, Dec-Feb" }, fyDec), 2);
});

test("computeOutgoingsRollups solves Making up CoS <-> Profit Share fixed point & confirmed-only R245/R246/R250", () => {
  const tki = makeBaseTenantKeyInfo({
    cashflow_contractors_method: "Cell values",
    profit_share_pct: 0.1,
    profit_share_accrual: "Monthly",
    profit_share_payment: "YearlyM13",
  });
  const fyCalendar = computeFyCalendar(tki.fy_start_date);
  const m0Ym = fyCalendar.months[0].ym;
  const m1Ym = fyCalendar.months[1].ym;

  const employees = [
    {
      employee_name: "Lead",
      fte_salary: 60000,
      fte: 1,
      start_date: "2024-01-01",
      end_date: "",
      delivery_pct: 0.8,
      student_loan_plan: "No",
      pension_pct: 0.03,
      monthly_ym_overrides: {},
    },
  ];
  const salariesRes = computeSalariesRollups({ employees, tenantKeyInfo: tki, fyCalendar });
  const calcs = makeDummyCalcs(fyCalendar, { confRev: 50000, pipeRev: 10000, confDc: 0, pipeDc: 0 });
  const nb = computeNbToFind({ calcsRollups: calcs, tenantKeyInfo: tki, fyCalendar });

  const outgoingItems = [
    { sheet_row_num: 13, section: "contractor", name: "Freelancer", vat_applicable: "Yes", invoice_timing: "Curr", payment_timing: "Next", delivery_pct: 1, monthly_ym_amounts: { [m0Ym]: 2000, [m1Ym]: 2000 } },
    { sheet_row_num: 111, section: "making_up_cos", is_system_row: true, name: "Making up CoS", vat_applicable: "Yes", invoice_timing: "Curr", payment_timing: "Next", delivery_pct: 1, monthly_ym_amounts: {} },
    { sheet_row_num: 112, section: "making_up_cos", name: "0.5", raw_scalars: { "0": 0.5 }, monthly_ym_amounts: {} },
    { sheet_row_num: 118, section: "dividend", name: "Div", vat_applicable: "-", invoice_timing: "-", payment_timing: "-", delivery_pct: 0.5, monthly_ym_amounts: { [m0Ym]: 1000, [m1Ym]: 1000 } },
    { sheet_row_num: 126, section: "expense", name: "Software", vat_applicable: "Yes", invoice_timing: "Curr", payment_timing: "Curr", delivery_pct: 0, monthly_ym_amounts: { [m0Ym]: 1000, [m1Ym]: 1000 } },
    { sheet_row_num: 127, section: "expense", name: "Depreciation expenses", vat_applicable: "No", invoice_timing: "Curr", payment_timing: "Curr", delivery_pct: 0, monthly_ym_amounts: { [m0Ym]: 500, [m1Ym]: 500 } },
  ];

  const outg = computeOutgoingsRollups({
    outgoingItems,
    salariesResult: salariesRes,
    calcsRollups: calcs,
    nbToFindResult: nb,
    rechargedByMonth: Array(36).fill(0),
    tenantKeyInfo: tki,
    fyCalendar,
  });

  // Check exact fixed-point equilibrium at M0 between R111, R233, R234, R235
  const targetCoS = 60000 * 0.5; // Total revenue 50k+10k = 60k * 0.5 = 30k
  const actualDelCoS = outg.R6[0] + outg.R113[0] + outg.R120[0] + outg.R235[0];
  assert.ok(Math.abs(actualDelCoS - targetCoS) < 1e-8, `Expected delivery CoS 30000, got ${actualDelCoS}`);
  assert.ok(outg.R111[0] > 0);
  assert.ok(outg.R234[0] > 0);

  // YearlyM13 adds FY1 sum(R234) into M12 (month index 12) R8 cash leaving bank
  const fy1Ps = outg.R234.slice(0, 12).reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(outg.R8[12] - (salariesRes.monthlyRollups[12].totalSalariesCash + fy1Ps)) < 1e-6);

  // Depreciation row MUST be excluded from Outgoings R250 cashflow (only Software 1000 * 1.2 = 1200 enters R250)
  assert.ok(Math.abs(outg.R250[0] - 1200) < 1e-6);

  // R242 M0 has 0 because both Freelancer & Making up CoS have Pay="Next"; M1 includes M0 * 1.2 VAT
  assert.equal(outg.R242[0], 0);
  assert.ok(Math.abs(outg.R242[1] - (2000 + outg.R111[0]) * 1.2) < 1e-6);
  // R246 M1 replaces M0 R111 with confirmed-only M0 R245
  assert.ok(Math.abs(outg.R246[1] - (2000 + outg.R245[0]) * 1.2) < 1e-6);
});

test("computePerformance, computeDashboard, computeGpByPl handle Revenue/Contractors vs Income/Pass-through & useGP=No", () => {
  const tkiInc = makeBaseTenantKeyInfo({
    revenue_or_income_mode: "Income",
    direct_costs_mode: "Pass-through",
    use_gross_profit_method: "Yes",
  });
  const fyCalendar = computeFyCalendar(tkiInc.fy_start_date);
  const calcs = makeDummyCalcs(fyCalendar, { confRev: 50000, pipeRev: 10000, confDc: 10000, pipeDc: 2000 });
  const sal = computeSalariesRollups({ employees: [], tenantKeyInfo: tkiInc, fyCalendar });
  const nb = computeNbToFind({ calcsRollups: calcs, tenantKeyInfo: tkiInc, fyCalendar });
  const outg = computeOutgoingsRollups({ outgoingItems: [], salariesResult: sal, calcsRollups: calcs, nbToFindResult: nb, rechargedByMonth: Array(36).fill(0), tenantKeyInfo: tkiInc, fyCalendar });

  const perf = computePerformance({ calcsRollups: calcs, nbToFindResult: nb, outgoingsResult: outg, tenantKeyInfo: tkiInc, fyCalendar });
  assert.equal(perf.rows.R21[0], 40000);
  assert.equal(perf.rows.R22[0], 8000);
  assert.equal(perf.rows.R26[0], 48000);
  assert.equal(perf.fyTotals[0].R66, 48000 * 12 >= 250000 ? 48000 * 12 * 0.25 : 48000 * 12 * 0.19);

  const dash = computeDashboard({ performanceResult: perf, calcsRollups: calcs, outgoingsResult: outg, tenantKeyInfo: tkiInc });
  assert.equal(dash.rows.R4[0], 40000);
  assert.equal(dash.rows.R9[0], 48000);

  const gp = computeGpByPl({ calcsRollups: calcs, outgoingsResult: outg, dashboardResult: dash, tenantKeyInfo: tkiInc });
  assert.equal(gp.rows.R45[0], 24000);
  assert.equal(gp.rows.R46[0], 16000);
  assert.equal(gp.rows.R52[0], "");

  // Negative margin sign-flip check: num = -1000, denom = -2000 -> -0.5
  const perfLoss = computePerformance({
    calcsRollups: makeDummyCalcs(fyCalendar, { confRev: -2000, pipeRev: 0, confDc: 0, pipeDc: 0 }),
    nbToFindResult: computeNbToFind({ calcsRollups: [], tenantKeyInfo: makeBaseTenantKeyInfo(), fyCalendar }),
    outgoingsResult: { R118: Array(36).fill(0), R122: Array(36).fill(-1000), R123: Array(36).fill(0), R227: Array(36).fill(0), R228: Array(36).fill(0) },
    tenantKeyInfo: makeBaseTenantKeyInfo({ use_gross_profit_method: "No" }),
    fyCalendar,
  });
  assert.equal(perfLoss.rows.R47[0], -1000);
  assert.equal(perfLoss.rows.R49[0], -0.5);
});

test("computeVat & computeCash support Transfers vs Standard tax, R36 bank reset & @metric semantic formulas", () => {
  const tkiStd = makeBaseTenantKeyInfo({ tax_payment_method: "Standard", vat_payment_scheme: "Cash" });
  const fyCalendar = computeFyCalendar(tkiStd.fy_start_date);
  const calcs = makeDummyCalcs(fyCalendar, { confRev: 10000, pipeRev: 0, confDc: 0, pipeDc: 0 });
  const sal = computeSalariesRollups({ employees: [], tenantKeyInfo: tkiStd, fyCalendar });
  const nb = computeNbToFind({ calcsRollups: calcs, tenantKeyInfo: tkiStd, fyCalendar });
  const outg = computeOutgoingsRollups({ outgoingItems: [], salariesResult: sal, calcsRollups: calcs, nbToFindResult: nb, rechargedByMonth: Array(36).fill(0), tenantKeyInfo: tkiStd, fyCalendar });
  const perf = computePerformance({ calcsRollups: calcs, nbToFindResult: nb, outgoingsResult: outg, tenantKeyInfo: tkiStd, fyCalendar });
  const vat = computeVat({ calcsRollups: calcs, outgoingsResult: outg, tenantKeyInfo: tkiStd, fyCalendar });

  // VAT R34 M1 defaults to 0 (no +50000 sentinel placeholder), M4 = -(2000+2000+2000) = -6000
  assert.equal(vat.rows.R34[1], 0);
  assert.equal(vat.rows.R34[4], -6000);

  const cash = computeCash({
    calcsRollups: calcs,
    outgoingsResult: outg,
    performanceResult: perf,
    vatResult: vat,
    cashAdjustments: [
      { sheet_row_num: 4, period_ym: fyCalendar.months[0].ym, numeric_value: 25000, raw_value: 25000 },
      { sheet_row_num: 36, period_ym: fyCalendar.months[0].ym, numeric_value: 30000, raw_value: 30000 },
      {
        sheet_row_num: 29,
        period_ym: fyCalendar.months[1].ym,
        semantic_formula: `=@{calcs.confirmed_cash_in}*0.1`,
        formula: "=@{calcs.confirmed_cash_in}*0.1",
      },
    ],
    tenantKeyInfo: tkiStd,
    fyCalendar,
  });

  // Actual closing balance at M0 resets BOTH Primary R4[1] and Secondary R45[1] to 30000
  assert.equal(cash.rows.R37[0], 5000);
  assert.equal(cash.rows.R4[1], 30000);
  assert.equal(cash.rows.R45[1], 30000);
  // Semantic formula evaluated in M1: confirmed_cash_in (12000) * 0.1 = 1200
  assert.equal(cash.rows.R29[1], 1200);
  // Standard corp tax M8 defaults to 0 (no -1000000 sentinel placeholder), M20 = -FY1 T63
  assert.equal(cash.rows.R19[8], 0);
  assert.equal(cash.rows.R61[8], 0);
  assert.equal(cash.rows.R19[20], -perf.fyTotals[0].R63);
  assert.equal(cash.rows.R61[20], -perf.fyTotals[0].R63);
});

test("Stage 9A-2 parity fixes: plain-object raw_scalars, R226 R250 exclusion, Dash R173/R190, Cash overrides, Year0 static vs formula", () => {
  const tki = makeBaseTenantKeyInfo({ tax_payment_method: "Standard", vat_payment_scheme: "Cash" });
  const fyCalendar = computeFyCalendar(tki.fy_start_date);

  // 1. Plain-object raw_scalars repeating-fraction precision & post-edit scalar precedence
  const vecs = computeJobVectors({
    jobs: [
      {
        id: "j-prec",
        tab_type: "confirmed",
        customer_name: "Acme",
        job_name: "Prec",
        job_type: "Project",
        revenue: 10000,
        direct_costs: 57018.12,
        raw_scalars: { "32": 10000, "33": 57018.11666666667 },
        start_date: "2025-04-01",
        end_date: "2025-04-30",
        product_line: "PL1",
      },
      {
        id: "j-edit",
        tab_type: "confirmed",
        customer_name: "Acme",
        job_name: "Edited",
        job_type: "Project",
        revenue: 10000,
        direct_costs: 58000,
        raw_scalars: { "32": 10000, "33": 57018.11666666667 },
        start_date: "2025-04-01",
        end_date: "2025-04-30",
        product_line: "PL1",
      },
    ],
    invoices: [],
    expenses: [],
    retainerPeriods: [],
    tenantKeyInfo: tki,
    tabType: "confirmed",
  });
  assert.ok(Math.abs(vecs[0].ewCostPm - 57018.11666666667) < 1e-10);
  assert.equal(vecs[1].ewCostPm, 58000);

  // 2. Outgoings R226 SQL default 'Curr' excluded from R250 unless raw_scalars['3'] === 'Curr'
  const calcs = makeDummyCalcs(fyCalendar, { confRev: 50000, pipeRev: 0, confDc: 0, pipeDc: 0 });
  const sal = computeSalariesRollups({ employees: [], tenantKeyInfo: tki, fyCalendar });
  const nb = computeNbToFind({ calcsRollups: calcs, tenantKeyInfo: tki, fyCalendar });
  const rech = new Array(36).fill(0);
  rech[0] = -237.88;
  const outgExcl = computeOutgoingsRollups({
    outgoingItems: [
      { sheet_row_num: 226, section: "expense", name: "Recharged expenses recovery", vat_applicable: "No", invoice_timing: "Curr", payment_timing: "Curr", raw_scalars: {} },
    ],
    salariesResult: sal,
    calcsRollups: calcs,
    nbToFindResult: nb,
    rechargedByMonth: rech,
    actualMonthFlags: Array(36).fill("Actual"),
    tenantKeyInfo: tki,
    fyCalendar,
  });
  assert.equal(outgExcl.R226[0], -237.88);
  assert.equal(outgExcl.R250[0], 0);

  // 3. Dashboard R173 evaluates verbatim when a112 === 0 and R13 < 0, plus legacyStaffRatioRow (R190/R210)
  const perf = computePerformance({ calcsRollups: calcs, nbToFindResult: nb, outgoingsResult: outgExcl, tenantKeyInfo: tki, fyCalendar });
  const dash = computeDashboard({
    performanceResult: perf,
    calcsRollups: calcs,
    outgoingsResult: outgExcl,
    tenantKeyInfo: tki,
    dashboardMeta: {
      a112: 0,
      targetRow88: new Array(36).fill(0),
      scenarios: [
        { pipelToggleByFy: ["Pipel on", "Pipel on", "Pipel on"], nbToggleByFy: ["NB on", "NB on", "NB on"], legacyStaffRatioRow: false },
        { pipelToggleByFy: ["Pipel on", "Pipel on", "Pipel on"], nbToggleByFy: ["NB on", "NB on", "NB on"], legacyStaffRatioRow: true },
        { pipelToggleByFy: ["Pipel off", "Pipel off", "Pipel off"], nbToggleByFy: ["NB off", "NB off", "NB off"], legacyStaffRatioRow: true },
      ],
    },
  });
  assert.ok(Math.abs(dash.rows.R173[0] - 237.88) < 1e-9);
  assert.ok(Math.abs(dash.rows.R161[0]) < 1e-9);
  assert.equal(dash.rows.R190[0], 0); // salDel + salNonDel = 0

  // 4. Cash M0 canonical vs static, -20097.63) literal, =P19 on R20, IMPORTRANGE, clearedCells vs tombstone
  const vat = computeVat({ calcsRollups: calcs, outgoingsResult: outgExcl, tenantKeyInfo: tki, fyCalendar });
  const cash = computeCash({
    calcsRollups: calcs,
    outgoingsResult: outgExcl,
    performanceResult: perf,
    vatResult: vat,
    cashAdjustments: [
      { sheet_row_num: 19, sheet_col_idx: 9, formula: '=if(KeyInfo!$B$10="Transfers",-Performance!N63,-20097.63)', raw_value: -20097.63, numeric_value: -20097.63 },
      { sheet_row_num: 20, sheet_col_idx: 2, formula: "=C19", raw_value: -555.55, numeric_value: -555.55 },
      { sheet_row_num: 17, sheet_col_idx: 1, formula: '=IMPORTRANGE("https://example.com","A1")', raw_value: -16769.54, numeric_value: -16769.54 },
      { sheet_row_num: 6, sheet_col_idx: 2, formula: "", raw_value: null, numeric_value: null }, // cleared via clearedCells
      { sheet_row_num: 6, sheet_col_idx: 3, formula: "", raw_value: null, numeric_value: null }, // vacuous null tombstone -> keeps default
    ],
    cashStaticMeta: {
      m0HasR6Formula: true,
      clearedCells: new Set(["6:1"]),
      extraStaticOverrides: {},
    },
    tenantKeyInfo: tki,
    fyCalendar,
  });
  assert.equal(cash.rows.R6[0], 60000);
  assert.equal(cash.rows.R6[1], "");
  assert.equal(cash.rows.R6[2], 60000);
  assert.equal(cash.rows.R19[8], -20097.63);
  assert.equal(cash.rows.R20[1], -555.55);
  assert.equal(cash.rows.R17[0], -16769.54);

  // 5. Year0 formula mode vs static pasted summary rows + quarterly aggregation
  const y0Formula = computeYear0({
    tenantKeyInfo: tki,
    year0Lines: [
      { row_index: 4, fy0_months: [100, 100, 100, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
      { row_index: 12, fy0_months: [30, 30, 30, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
      { row_index: 23, fy0_months: [20, 20, 20, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
    ],
  });
  assert.equal(y0Formula.rows.R9[0], 100);
  assert.equal(y0Formula.rows.R18[0], 70);
  assert.equal(y0Formula.rows.R30[0], 50);
  assert.equal(y0Formula.rows.R47[0], 300);

  const y0Static = computeYear0({
    tenantKeyInfo: tki,
    year0Lines: [
      { row_index: 4, fy0_months: [100, 100, 100, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
      { row_index: 9, fy0_months: [250, 250, 250, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
      { row_index: 16, fy0_months: [50, 50, 50, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
      { row_index: 18, fy0_months: [200, 200, 200, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
      { row_index: 26, fy0_months: [40, 40, 40, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
      { row_index: 30, fy0_months: [160, 160, 160, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
    ],
  });
  assert.equal(y0Static.rows.R9[0], 250);
  assert.equal(y0Static.rows.R30[0], 160);
  assert.equal(y0Static.rows.R47[0], 750);
  assert.equal(y0Static.rows.R57[0], 480);
});

test("Outgoings recharged_expenses_delivery_pct (KeyInfo!D21) routes R225/R226 across R227 (CoS) and R228 (Overheads)", () => {
  const fyCalendar = computeFyCalendar(utcYmdToSerial(2025, 4, 1));
  const calcs = makeDummyCalcs(fyCalendar, { confRev: 50000, pipeRev: 0, confDc: 0, pipeDc: 0 });
  const outgoingItems = [
    {
      sheet_row_num: 126,
      section: "expense",
      name: "Delivery Expense",
      delivery_pct: 1,
      monthly_amounts: { "6": 1000, "7": 1000 },
    },
    {
      sheet_row_num: 127,
      section: "expense",
      name: "Overhead Expense",
      delivery_pct: 0,
      monthly_amounts: { "6": 2500, "7": 2500 },
    },
  ];
  const rech = new Array(36).fill(0);
  rech[0] = -500; // Actual month (m=0)
  rech[1] = -500; // Forecast month with blank R300 (m=1)
  const actualFlags = new Array(36).fill("Forecast");
  actualFlags[0] = "Actual";

  const runScenario = (tkiOverrides = {}) => {
    const tki = makeBaseTenantKeyInfo(tkiOverrides);
    const sal = computeSalariesRollups({ employees: [], tenantKeyInfo: tki, fyCalendar });
    const nb = computeNbToFind({ calcsRollups: calcs, tenantKeyInfo: tki, fyCalendar });
    const outg = computeOutgoingsRollups({
      outgoingItems,
      salariesResult: sal,
      calcsRollups: calcs,
      nbToFindResult: nb,
      rechargedByMonth: rech,
      actualMonthFlags: actualFlags,
      tenantKeyInfo: tki,
      fyCalendar,
    });
    const perf = computePerformance({
      calcsRollups: calcs,
      nbToFindResult: nb,
      outgoingsResult: outg,
      tenantKeyInfo: tki,
      fyCalendar,
      perfMeta: { actualMonthFlags: actualFlags },
    });
    const dash = computeDashboard({
      performanceResult: perf,
      calcsRollups: calcs,
      outgoingsResult: outg,
      tenantKeyInfo: tki,
    });
    return { outg, perf, dash };
  };

  // 1. 0% (Overheads): R225/R226 reduce R228 (Overheads), leaving R227 (Delivery) untouched
  const zeroPct = runScenario({ recharged_expenses_delivery_pct: 0 });
  assert.equal(zeroPct.outg.rechargedDelPct, 0);
  assert.equal(zeroPct.outg.R225[0], 0);
  assert.equal(zeroPct.outg.R226[0], -500);
  assert.equal(zeroPct.outg.R227[0], 1000);
  assert.equal(zeroPct.outg.R228[0], 2000);
  assert.equal(zeroPct.perf.rows.R30[0], 1000);
  assert.equal(zeroPct.perf.rows.R41[0], 2000);
  assert.equal(zeroPct.dash.rows.R13[0], 1000);
  assert.equal(zeroPct.dash.rows.R24[0], 2000);
  // Forecast month with blank R300: R225 (+500) + R226 (-500) = 0 -> neither R227 nor R228 altered
  assert.equal(zeroPct.outg.R225[1], 500);
  assert.equal(zeroPct.outg.R226[1], -500);
  assert.equal(zeroPct.outg.R227[1], 1000);
  assert.equal(zeroPct.outg.R228[1], 2500);

  // 2. 100% and blank/null/omitted default to 1 (Cost of sales)
  for (const override of [
    { recharged_expenses_delivery_pct: 1 },
    { recharged_expenses_delivery_pct: "" },
    { recharged_expenses_delivery_pct: null },
    {},
  ]) {
    const res = runScenario(override);
    assert.equal(res.outg.rechargedDelPct, 1);
    assert.equal(res.outg.R227[0], 500);
    assert.equal(res.outg.R228[0], 2500);
  }

  // 3. Fractional (50%) splits R225/R226 evenly across R227 and R228
  const halfPct = runScenario({ recharged_expenses_delivery_pct: 0.5 });
  assert.equal(halfPct.outg.rechargedDelPct, 0.5);
  assert.equal(halfPct.outg.R227[0], 750);
  assert.equal(halfPct.outg.R228[0], 2250);

  // 4. use_gross_profit_method = "No" with 0% still sums all expenses + R225 + R226 into R227
  const noGp = runScenario({ recharged_expenses_delivery_pct: 0, use_gross_profit_method: "No" });
  assert.equal(noGp.outg.R227[0], 3000);
  assert.equal(noGp.outg.R228[0], "");
});

test("Stage 9A-2 calcEngine modules never import 2D grid evaluators or blueprint loaders", () => {
  for (const rel of [
    "services/calcEngine/jobVectors.js",
    "services/calcEngine/salariesCalc.js",
    "services/calcEngine/outgoingsCalc.js",
    "services/calcEngine/statementsCalc.js",
    "services/calcEngine/pureRelationalCalcEngine.js",
  ]) {
    const abs = path.join(process.cwd(), rel);
    const raw = fs.readFileSync(abs, "utf8");
    const codeOnly = raw.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    assert.ok(!codeOnly.includes("clientFormulaEngine"), `${rel} must not import clientFormulaEngine`);
    assert.ok(!codeOnly.includes("pulse_client_tab_blueprints"), `${rel} must not query pulse_client_tab_blueprints`);
    assert.ok(!codeOnly.includes("expandClientTabFromStorage_"), `${rel} must not call expandClientTabFromStorage_`);
    assert.ok(!codeOnly.includes("getOrLoadVirtualTabGrid_"), `${rel} must not call getOrLoadVirtualTabGrid_`);
  }
});
