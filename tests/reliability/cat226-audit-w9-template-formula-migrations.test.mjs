import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { isWave9FormulaV2Active, WAVE9_TEMPLATE_VERSION } from "../../services/calcEngine/wave9FormulaVersion.js";
import {
  computePerformance,
  computeDashboard,
  computeGpByPl,
  computeVat,
  computeCash,
  isCanonicalCashBlueprintFormula,
} from "../../services/calcEngine/statementsCalc.js";
import { computeSalariesRollups } from "../../services/calcEngine/salariesCalc.js";
import { computeBudgetModel, computeOutgoingsRollups } from "../../services/calcEngine/outgoingsCalc.js";
import { computeNbToFindCashflowSeries } from "../../services/calcEngine/nbCashSeriesCalc.js";
import { computeFyCalendar } from "../../services/tenantKeyInfoService.js";
import { buildOutboundMultiRowDividendFormulaRanges } from "../../services/sheetBridge/employeeTermsBridgeCodec.js";
import { mutateFYDataForScenarios } from "../../services/deepDiveBuilderAndScenariosHelper.js";
import {
  assertWave9FormulasValid,
  buildGpByPlR33Formula,
  buildSalariesL73Formula,
  buildVatJFormula,
  buildPerformanceT66Formula,
  transformCashTaxFloorFormula,
  buildCashR23VatMarkerFormula,
  buildBudgetR40Formula,
  buildOutgoingsR111Formula,
} from "../../scripts/migrate-wave9-sheet-formulas.mjs";

const ROOT = path.resolve(process.cwd());

function makeDummyCalcs(fyCalendar, { confRev = 10000, confDc = 0, pipeRev = 0, pipeDc = 0 } = {}) {
  return fyCalendar.months.map((m, idx) => ({
    monthIndex: idx + 1,
    ym: m.ym,
    confirmed_revenue: confRev,
    confirmed_income: confRev - confDc,
    confirmed_direct_costs: confDc,
    pipeline_revenue: pipeRev,
    pipeline_income: pipeRev - pipeDc,
    pipeline_direct_costs: pipeDc,
    confirmed_cash_in: confRev * 1.2,
    pipeline_cash_in: pipeRev * 1.2,
    confirmed_direct_costs_out: confDc * 1.2,
    pipeline_direct_costs_out: pipeDc * 1.2,
    confirmed_output_vat_on_inv_sent: confRev * 0.2,
    confirmed_output_vat_on_cash_in: confRev * 0.2,
    confirmed_input_vat_on_cost_rec: confDc * 0.2,
    confirmed_input_vat_on_cost_paid: confDc * 0.2,
    pipeline_output_vat_on_inv_sent: pipeRev * 0.2,
    pipeline_output_vat_on_cash_in: pipeRev * 0.2,
    pipeline_input_vat_on_cost_rec: pipeDc * 0.2,
    pipeline_input_vat_on_cost_paid: pipeDc * 0.2,
    plBreakdowns: { confirmed: {}, pipeline: {} },
  }));
}

function makeEmptyOutgoings(n = 36, overrides = {}) {
  const z = () => new Array(n).fill(0);
  const b = () => new Array(n).fill("");
  return {
    R6: z(), R7: z(), R8: z(), R9: z(), R111: z(), R113: z(), R114: z(),
    R118: z(), R120: z(), R121: z(), R122: z(), R123: z(),
    R225: z(), R226: z(), R227: z(), R228: z(),
    R233: z(), R234: z(), R235: z(), R236: z(), R237: b(),
    R242: z(), R243: z(), R246: z(), R247: z(), R250: z(), R273: z(), R293: z(),
    R304: b(), R305: b(),
    contr12_111ForCash: [], exp125_226ForCash: [],
    del118: 0.5, del111: 1,
    ...overrides,
  };
}

test("cat226.1: wave9FormulaVersion gate (v9.1 vs v9.0 vs v2.458 vs explicit boolean)", () => {
  assert.equal(WAVE9_TEMPLATE_VERSION, "v9.1");
  assert.equal(isWave9FormulaV2Active(null), true);
  assert.equal(isWave9FormulaV2Active({}), true);
  assert.equal(isWave9FormulaV2Active({ key_info_extra: { templateVersion: "v9.1" } }), true);
  assert.equal(isWave9FormulaV2Active({ key_info_extra: { templateVersion: "v9.0" } }), false);
  assert.equal(isWave9FormulaV2Active({ key_info_extra: { templateVersion: "v2.458" } }), false);
  assert.equal(isWave9FormulaV2Active({ templateVersion: "v9.0" }), false);
  assert.equal(
    isWave9FormulaV2Active({ key_info_extra: { templateVersion: "v9.0", wave9FormulasMigrated: true } }),
    true
  );
  assert.equal(
    isWave9FormulaV2Active({ key_info_extra: { templateVersion: "v9.1", wave9FormulasMigrated: false } }),
    false
  );
});

test("cat226.2: Item 9.1 (B01-01) GPbyPL!R33 includes delivery expenses under Revenue + Contractors in v9.1", () => {
  const fyCalendar = computeFyCalendar("2025-04-01");
  const calcs = makeDummyCalcs(fyCalendar, { confRev: 20000, confDc: 2000 });
  const outg = makeEmptyOutgoings(36, { R227: new Array(36).fill(5000) });

  const tkiV91 = {
    fy_start_date: "2025-04-01",
    revenue_or_income_mode: "Revenue",
    direct_costs_mode: "Contractors",
    use_gross_profit_method: "Yes",
    key_info_extra: { templateVersion: "v9.1" },
  };
  const perf91 = computePerformance({ calcsRollups: calcs, outgoingsResult: outg, tenantKeyInfo: tkiV91, fyCalendar });
  const dash91 = computeDashboard({ performanceResult: perf91, calcsRollups: calcs, outgoingsResult: outg, tenantKeyInfo: tkiV91 });
  const gp91 = computeGpByPl({ calcsRollups: calcs, outgoingsResult: outg, dashboardResult: dash91, tenantKeyInfo: tkiV91 });
  assert.equal(gp91.rows.R33[0], 5000);
  assert.equal(gp91.rows.R38[0], 5000);

  const tkiV90 = { ...tkiV91, key_info_extra: { templateVersion: "v9.0" } };
  const gp90 = computeGpByPl({ calcsRollups: calcs, outgoingsResult: outg, dashboardResult: dash91, tenantKeyInfo: tkiV90 });
  assert.equal(gp90.rows.R33[0], 0);
});

test("cat226.3: Item 9.2 (B01-03) Salaries!R73 M0 deducts student_loan & ee_pension (not er_pension) in v9.1", () => {
  const fyCalendar = computeFyCalendar("2025-04-01");
  const emp = {
    id: "emp-1",
    employee_name: "Alice",
    fte_salary: 48000,
    fte: 1,
    delivery_pct: 1,
    has_pension: "Yes",
    has_student_loan: "Yes",
    start_date: "2024-01-01",
    monthly_ym_overrides: {
      "2025-04:salary": 4000,
      "2025-04:ee_nic": 250,
      "2025-04:er_nic": 350,
      "2025-04:student_loan": 120,
      "2025-04:ee_pension": 200,
      "2025-04:er_pension": 120,
      "2025-04:paye": 550,
    },
    actual_ym_months: ["2025-04"],
  };
  const r91 = computeSalariesRollups({
    employees: [emp],
    tenantKeyInfo: { fy_start_date: "2025-04-01", key_info_extra: { templateVersion: "v9.1" } },
    fyCalendar,
  });
  assert.equal(r91.monthlyRollups[0].netPayCash, 2880);

  const r90 = computeSalariesRollups({
    employees: [emp],
    tenantKeyInfo: { fy_start_date: "2025-04-01", key_info_extra: { templateVersion: "v9.0" } },
    fyCalendar,
  });
  assert.equal(r90.monthlyRollups[0].netPayCash, 3080);
});

test("cat226.4: Item 9.3 (B01-04) VAT!R32..R35 & nbCashSeriesCalc settle m=3 when vatQIdx=1 in v9.1", () => {
  const fyCalendar = computeFyCalendar("2026-02-01");
  const calcs = makeDummyCalcs(fyCalendar, { confRev: 20000, confDc: 0 });
  const outg = makeEmptyOutgoings(36);
  const tkiV91 = {
    fy_start_date: "2026-02-01",
    vat_quarters: "Jan-Mar, Apr-Jun, Jul-Sep, Oct-Dec",
    vat_payment_scheme: "Accrual",
    tax_payment_method: "Standard",
    vat_rate: 0.2,
    key_info_extra: { templateVersion: "v9.1" },
  };
  const vat91 = computeVat({ calcsRollups: calcs, outgoingsResult: outg, tenantKeyInfo: tkiV91, fyCalendar });
  assert.equal(vat91.vatQuarterIndex, 1);
  assert.equal(vat91.rows.R32[3], -8000);

  const tkiV90 = { ...tkiV91, key_info_extra: { templateVersion: "v9.0" } };
  const vat90 = computeVat({ calcsRollups: calcs, outgoingsResult: outg, tenantKeyInfo: tkiV90, fyCalendar });
  assert.equal(vat90.rows.R32[3], 0);

  const nbRes91 = computeNbToFindCashflowSeries({
    nbToFindResult: { R18: new Array(36).fill(10000), R23: new Array(36).fill(0) },
    calcsRollups: calcs,
    outgoingsResult: outg,
    tenantKeyInfo: tkiV91,
    fyCalendar,
  });
  assert.ok(nbRes91.series.nb_vat_delta[3] < -1000);

  const engSrc = fs.readFileSync(path.join(ROOT, "services/calcEngine/pureRelationalCalcEngine.js"), "utf8");
  assert.match(engSrc, /const autoM3 = Boolean\(v91 && vatQIdx === 1\);/);
  assert.match(engSrc, /const maxFy0Scan = autoM3 \? 3 : 4;/);
});

test("cat226.5: Item 9.4 (B01-08a) Performance!T66 associated companies & loss floor + Cash!R19/R61 floor & canonical check", () => {
  const fyCalendar = computeFyCalendar("2025-04-01");
  const calcsProfit = makeDummyCalcs(fyCalendar, { confRev: 50000 / 12, confDc: 0 });
  const outgZero = makeEmptyOutgoings(36);
  const tkiAssoc91 = {
    fy_start_date: "2025-04-01",
    key_info_extra: { templateVersion: "v9.1", corpTaxConfig: { associatedCompaniesCount: 1 } },
  };
  const perf91 = computePerformance({ calcsRollups: calcsProfit, outgoingsResult: outgZero, tenantKeyInfo: tkiAssoc91, fyCalendar });
  assert.ok(Math.abs(perf91.fyTotals[0].R66 - 11375) < 0.01);

  const calcsLoss = makeDummyCalcs(fyCalendar, { confRev: 0, confDc: 0 });
  const outgLoss = makeEmptyOutgoings(36, { R227: new Array(36).fill(1000) });
  const tkiTrans91 = {
    fy_start_date: "2025-04-01",
    tax_payment_method: "Transfers",
    vat_payment_scheme: "Accrual",
    key_info_extra: { templateVersion: "v9.1" },
  };
  const perfLoss = computePerformance({ calcsRollups: calcsLoss, outgoingsResult: outgLoss, tenantKeyInfo: tkiTrans91, fyCalendar });
  assert.equal(perfLoss.fyTotals[0].R66, 0);
  const cashLoss91 = computeCash({ calcsRollups: calcsLoss, outgoingsResult: outgLoss, performanceResult: perfLoss, vatResult: { vatQuarterIndex: 2, rows: { R8: new Array(36).fill(0), R22: new Array(36).fill(0), R32: new Array(36).fill(0), R33: new Array(36).fill(0), R34: new Array(36).fill(0), R35: new Array(36).fill(0), R15: new Array(36).fill(0), R29: new Array(36).fill(0) } }, tenantKeyInfo: tkiTrans91, fyCalendar });
  assert.equal(cashLoss91.rows.R19[1], 0);
  assert.equal(cashLoss91.rows.R61[1], 0);

  // Item 9.7 check inside same Transfers cash run
  assert.equal(cashLoss91.rows.R23.some((v) => v === "VAT"), false);

  const tkiTrans90 = { ...tkiTrans91, key_info_extra: { templateVersion: "v9.0" } };
  const cashLoss90 = computeCash({ calcsRollups: calcsLoss, outgoingsResult: outgLoss, performanceResult: perfLoss, vatResult: { vatQuarterIndex: 2, rows: { R8: new Array(36).fill(0), R22: new Array(36).fill(0), R32: new Array(36).fill(0), R33: new Array(36).fill(0), R34: new Array(36).fill(0), R35: new Array(36).fill(0), R15: new Array(36).fill(0), R29: new Array(36).fill(0) } }, tenantKeyInfo: tkiTrans90, fyCalendar });
  assert.ok(cashLoss90.rows.R19[1] > 0);
  assert.equal(cashLoss90.rows.R23[1], "VAT");

  assert.equal(isCanonicalCashBlueprintFormula('=if(KeyInfo!$B$10="Transfers",MIN(0,-Performance!G63),0)', 19), true);
  assert.equal(isCanonicalCashBlueprintFormula('=if(KeyInfo!$B$10="Transfers",MIN(0,-Performance!G58),0)', 61), true);
  assert.equal(isCanonicalCashBlueprintFormula('=if(KeyInfo!$B$10="Transfers",-Performance!G63,0)', 19), true);
  assert.equal(
    isCanonicalCashBlueprintFormula('=if(KeyInfo!$B$10="Transfers",MIN(0,-Performance!N63),-20097.63)', 19, { monthIdx: 8, isTransfers: false }),
    false
  );
  assert.equal(
    isCanonicalCashBlueprintFormula('=if(or(KeyInfo!$B$10="Transfers",KeyInfo!$B$10="Accrual"),"",if(KeyInfo!$F$6=1,"VAT",""))', 23),
    true
  );
});

test("cat226.6: Items 9.5 & 9.6 (Budget R40 assumedDirectCosts, Outgoings R111, scenario rOp & d-split)", () => {
  const fyCalendar = computeFyCalendar("2025-04-01");
  const budgetItems = [
    { id: "r5", sheet_row_num: 5, section: "revenue", name: "Rev", monthly_ym_values: { "2025-04": 100000 } },
    { id: "d13", sheet_row_num: 13, section: "direct_cost", name: "DC", monthly_ym_values: { "2025-04": 10000 } },
  ];
  const tkiNoGp91 = {
    fy_start_date: "2025-04-01",
    revenue_or_income_mode: "Revenue",
    direct_costs_mode: "Contractors",
    use_gross_profit_method: "No",
    making_up_cos_pct: 0.4,
    key_info_extra: { templateVersion: "v9.1" },
  };
  const b91 = computeBudgetModel({ budgetItems, tenantKeyInfo: tkiNoGp91, fyCalendar });
  assert.equal(b91.rows.R40[0], 10000);
  const b90 = computeBudgetModel({ budgetItems, tenantKeyInfo: { ...tkiNoGp91, key_info_extra: { templateVersion: "v9.0" } }, fyCalendar });
  assert.equal(b90.rows.R40[0], 0);

  const outg91 = computeOutgoingsRollups({
    outgoingItems: [{ id: "m112", sheet_row_num: 112, name: "Making up", delivery_pct: 1, monthly_values: {}, raw_scalars: { a112: 0.4 } }],
    calcsRollups: makeDummyCalcs(fyCalendar, { confRev: 50000, confDc: 0 }),
    tenantKeyInfo: tkiNoGp91,
    fyCalendar,
  });
  assert.equal(outg91.R111[0] === "" || outg91.R111[0] === 0, true);

  // Dashboard scenario rOp includes dSalNon under useGpNo in v9.1
  const perf = computePerformance({ calcsRollups: makeDummyCalcs(fyCalendar, { confRev: 100000, confDc: 0 }), outgoingsResult: makeEmptyOutgoings(36, { R227: new Array(36).fill(80000) }), tenantKeyInfo: tkiNoGp91, fyCalendar });
  const dash91 = computeDashboard({
    performanceResult: perf,
    calcsRollups: makeDummyCalcs(fyCalendar, { confRev: 100000, confDc: 0 }),
    outgoingsResult: makeEmptyOutgoings(36, { R227: new Array(36).fill(80000) }),
    tenantKeyInfo: tkiNoGp91,
    dashboardMeta: { scenarios: [{ salNonDelDelta: new Array(36).fill(5000) }] },
  });
  assert.equal(dash91.rows.R166[0], 15000);

  // Dividend formula codec v9.1
  const r119Vals = new Array(50).fill(0);
  r119Vals[6] = 1000;
  const outgVals = [];
  outgVals[118] = r119Vals;
  const outgForms = [];
  outgForms[110] = new Array(50).fill("=if($A$112=0,0,0)");
  const patches = buildOutboundMultiRowDividendFormulaRanges({
    outgoingsValues: outgVals,
    outgoingsFormulas: outgForms,
    tenantKeyInfo: tkiNoGp91,
  });
  const r111Patch = patches.find((p) => p.range.includes("111:R111"));
  assert.ok(r111Patch);
  assert.match(r111Patch.values[0][0], /KeyInfo!\$B\$16="No"/);

  // mutateFYDataForScenarios export smoke check (d-split verified statically + contract)
  assert.equal(typeof mutateFYDataForScenarios, "function");
  assert.match(
    fs.readFileSync(path.join(ROOT, "services/deepDiveBuilderAndScenariosHelper.js"), "utf8"),
    /B_del = B \* d;\s*B_nonDel = B \* \(1 - d\);/
  );
});

test("cat226.7: migrate-wave9-sheet-formulas builders are valid, idempotent & default to --dry-run", () => {
  assertWave9FormulasValid();
  assert.equal(buildGpByPlR33Formula("G"), '=if(or(KeyInfo!$B$15="Income",KeyInfo!$D$8="Contractors"),Dashboard!G13,Dashboard!G14)');
  assert.equal(buildSalariesL73Formula(), "=(L355-M355-O355-P355-R355)");
  assert.equal(buildVatJFormula(8), "=if(KeyInfo!$F$6=1,-G8-H8,0)");
  assert.match(buildPerformanceT66Formula("T57"), /LET\(d,1\+MAX\(0,INT\(N\(KeyInfo!\$D\$10\)\)\)/);
  assert.equal(
    transformCashTaxFloorFormula('=if(KeyInfo!$B$10="Transfers",-Performance!G63,0)'),
    '=if(KeyInfo!$B$10="Transfers",MIN(0,-Performance!G63),0)'
  );
  assert.equal(buildCashR23VatMarkerFormula(1), '=if(or(KeyInfo!$B$10="Transfers",KeyInfo!$B$10="Accrual"),"",if(KeyInfo!$F$6=1,"VAT",""))');
  assert.match(buildBudgetR40Formula("G"), /KeyInfo!\$D\$8="Contractors"\),G18,0\)/);
  assert.match(buildOutgoingsR111Formula("G", true), /\$119\*\$E\$119/);
  const scriptSrc = fs.readFileSync(path.join(ROOT, "scripts/migrate-wave9-sheet-formulas.mjs"), "utf8");
  assert.match(scriptSrc, /apply:\s*false/);
});
