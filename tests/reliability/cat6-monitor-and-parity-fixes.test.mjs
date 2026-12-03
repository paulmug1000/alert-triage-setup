import "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";

const { computeFyCalendar } = await import("../../services/tenantKeyInfoService.js");
const { utcYmdToSerial } = await import("../../services/calcEngine/jobVectors.js");
const { computeSalariesRollups } = await import("../../services/calcEngine/salariesCalc.js");
const { computeNbToFind, computeOutgoingsRollups } = await import("../../services/calcEngine/outgoingsCalc.js");
const {
  computePerformance,
  computeDashboard,
  computeVat,
  computeCash,
  computeYear0,
} = await import("../../services/calcEngine/statementsCalc.js");
const { projectCashAdjustmentsToGrid } = await import("../../services/relationalInputsService.js");
const { diffNativeCalcGridsForTest } = await import("../../services/nativeClientCalcService.js");
const { isSafetyAbortExecLogSummary } = await import("../../services/systemHealthWatchdog.js");
const { isTestParityClient } = await import("../../services/dailyAlertsNotifier.js");

function makeTki(overrides = {}) {
  return {
    fy_start_date: utcYmdToSerial(2025, 4, 1),
    revenue_or_income_mode: "Revenue",
    direct_costs_mode: "Contractors",
    use_gross_profit_method: "Yes",
    vat_payment_scheme: "Accrual",
    vat_quarters: "Jan-Mar, Apr-Jun, Jul-Sep, Oct-Dec",
    vat_rate: 0.2,
    tax_payment_method: "Standard",
    paye_cycle: "Monthly",
    employment_allowance_eligible: "Yes",
    employment_allowance_amount: 10500,
    cashflow_contractors_method: "Notes metadata",
    profit_share_accrual: "None",
    profit_share_pct: 0,
    making_up_cos_pct: 0,
    payroll_tax_tables: { 25: {}, 26: {} },
    ...overrides,
  };
}

function makeCalcs(fyCalendar, confRev = 10000) {
  return fyCalendar.months.map((m, idx) => ({
    month_idx: idx,
    period_ym: m.ym,
    confirmed_revenue: confRev,
    pipeline_revenue: 0,
    confirmed_income: confRev,
    confirmed_net_income: confRev,
    pipeline_income: 0,
    confirmed_direct_costs: 0,
    pipeline_direct_costs: 0,
    confirmed_direct_costs_out: 0,
    pipeline_direct_costs_out: 0,
    confirmed_cash_in: confRev * 1.2,
    pipeline_cash_in: 0,
  }));
}

test("1. projectCashAdjustmentsToGrid with preferComputedFormulaValues preserves fresh formula rollups over stale adjustment snapshots", () => {
  const baseValues = Array.from({ length: 76 }, () => new Array(37).fill(""));
  const baseFormulas = Array.from({ length: 76 }, () => new Array(37).fill(""));
  baseValues[0][1] = 45658; // 2025-01
  baseValues[0][2] = 45689; // 2025-02
  baseValues[0][3] = 45717; // 2025-03
  baseValues[12][0] = "Contractors adjustment";
  baseValues[13][0] = "Direct costs outgoing";
  baseValues[20][0] = "VAT";
  baseValues[21][0] = "VAT adjustment";

  // Freshly computed relational values in pulse_cashflow_lines
  baseValues[12][1] = 11.82;     // Eleven R13 custom formula `=-9780-B12`
  baseValues[13][1] = -1200;     // APPTEST R14 `=-Calcs!$AB$2`
  baseValues[13][2] = -1500;     // Fresh core cell with no adjustment row
  baseFormulas[13][2] = "=-Calcs!$AC$2";
  baseValues[20][2] = -4449.25;  // Incredibble R21 VAT canonical formula

  // Cleared core cell tombstone (e.g. ANRPR Cash!H21: raw_value: "", formula: "", blueprint had template formula)
  baseValues[0][4] = 45748; // 2025-04
  baseValues[20][4] = "";
  baseFormulas[20][4] = '=if(KeyInfo!$B$10="Transfers",-VAT!I$22,VAT!J$34)';

  const adjustments = [
    {
      sheet_row_num: 21,
      sheet_col_idx: 4,
      period_ym: "2025-04",
      line_key: "VAT",
      raw_value: "",
      formula: "",
      cell_note: "Actual bill, paid",
    },
    {
      sheet_row_num: 13,
      sheet_col_idx: 1,
      period_ym: "2025-01",
      line_key: "Contractors adjustment",
      raw_value: -9780, // stale
      formula: "=-9780-B12",
      cell_note: "Contr note",
    },
    {
      sheet_row_num: 14,
      sheet_col_idx: 1,
      period_ym: "2025-01",
      line_key: "Direct costs outgoing",
      raw_value: 0, // stale
      formula: "=-Calcs!$AB$2",
    },
    {
      sheet_row_num: 21,
      sheet_col_idx: 2,
      period_ym: "2025-02",
      line_key: "VAT",
      raw_value: -4045.056, // stale
      formula: '=if(KeyInfo!$B$10="Transfers",-VAT!G$22,VAT!H$34)',
      cell_note: "VAT note",
    },
    {
      sheet_row_num: 22,
      sheet_col_idx: 3,
      period_ym: "2025-03",
      line_key: "VAT adjustment",
      raw_value: 3022, // static non-formula override must still win
      formula: "",
    },
  ];

  const projected = projectCashAdjustmentsToGrid({
    adjustments,
    baseValuesGrid: baseValues,
    baseFormulasGrid: baseFormulas,
    baseNotesGrid: {},
    preferComputedFormulaValues: true,
  });

  assert.equal(projected.valuesGrid[12][1], 11.82, "Custom formula cell keeps freshly computed value over stale raw_value");
  assert.equal(projected.formulasGrid[12][1], "=-9780-B12");
  assert.equal(projected.notesGrid["12:1"], "Contr note");
  assert.equal(projected.valuesGrid[13][1], -1200, "Canonical R14 keeps freshly computed -1200 over stale 0");
  assert.equal(projected.valuesGrid[13][2], -1500, "Core cell without adjustment row stays intact");
  assert.equal(projected.formulasGrid[13][2], "=-Calcs!$AC$2");
  assert.equal(projected.valuesGrid[20][2], -4449.25, "Incredibble VAT R21 keeps freshly computed -4449.25 over stale -4045.056");
  assert.equal(projected.notesGrid["20:2"], "VAT note");
  assert.equal(projected.valuesGrid[20][4] ?? "", "", "Cleared core tombstone keeps value blank");
  assert.equal(projected.formulasGrid[20][4] ?? "", "", "Cleared core tombstone clears blueprint formula");
  assert.equal(projected.notesGrid["20:4"], "Actual bill, paid");
  assert.equal(projected.valuesGrid[21][2], "", "Cleared/unpresent adj cell stays blank");
  assert.equal(projected.valuesGrid[21][3], 3022, "Static override without formula still writes raw_value");

  // Default legacy behavior (preferComputedFormulaValues: false) stays unchanged
  const legacyProjected = projectCashAdjustmentsToGrid({
    adjustments,
    baseValuesGrid: baseValues,
    baseFormulasGrid: baseFormulas,
    baseNotesGrid: {},
  });
  assert.equal(legacyProjected.valuesGrid[20][2], -4045.056);
});

test("2. computeCash Row 23 and Row 65 emit verbatim 'VAT' markers regardless of Standard/Transfers or Cash/Accrual VAT", () => {
  for (const combo of [
    { tax_payment_method: "Standard", vat_payment_scheme: "Accrual", expectVat: true },
    { tax_payment_method: "Transfers", vat_payment_scheme: "Accrual", expectVat: true },
    { tax_payment_method: "Standard", vat_payment_scheme: "Cash", expectVat: true },
    { tax_payment_method: "Transfers", vat_payment_scheme: "Cash", expectVat: true },
    { tax_payment_method: "Accrual", vat_payment_scheme: "Accrual", expectVat: false },
  ]) {
    const tki = makeTki(combo);
    const fyCalendar = computeFyCalendar(tki.fy_start_date);
    const calcs = makeCalcs(fyCalendar, 10000);
    const sal = computeSalariesRollups({ employees: [], tenantKeyInfo: tki, fyCalendar });
    const nb = computeNbToFind({ calcsRollups: calcs, tenantKeyInfo: tki, fyCalendar });
    const outg = computeOutgoingsRollups({
      outgoingItems: [],
      salariesResult: sal,
      calcsRollups: calcs,
      nbToFindResult: nb,
      rechargedByMonth: Array(36).fill(0),
      tenantKeyInfo: tki,
      fyCalendar,
    });
    const perf = computePerformance({ calcsRollups: calcs, nbToFindResult: nb, outgoingsResult: outg, tenantKeyInfo: tki, fyCalendar });
    const vat = computeVat({ calcsRollups: calcs, outgoingsResult: outg, tenantKeyInfo: tki, fyCalendar });
    const cash = computeCash({ calcsRollups: calcs, outgoingsResult: outg, performanceResult: perf, vatResult: vat, tenantKeyInfo: tki, fyCalendar });

    // For fy_start=Apr & Jan-Mar quarters, vatQuarterIndex === 2 => m=1,4,7... get "VAT"
    assert.equal(cash.rows.R23[1], combo.expectVat ? "VAT" : "", `R23 mismatch for ${JSON.stringify(combo)}`);
    assert.equal(cash.rows.R65[1], combo.expectVat ? "VAT" : "", `R65 mismatch for ${JSON.stringify(combo)}`);
    assert.equal(cash.rows.R23[0], "");
  }

  // Cleared Row 23 cell is honored cleanly
  const tkiCleared = makeTki({ tax_payment_method: "Transfers", vat_payment_scheme: "Cash" });
  const fyCal = computeFyCalendar(tkiCleared.fy_start_date);
  const calcs = makeCalcs(fyCal, 10000);
  const sal = computeSalariesRollups({ employees: [], tenantKeyInfo: tkiCleared, fyCalendar: fyCal });
  const nb = computeNbToFind({ calcsRollups: calcs, tenantKeyInfo: tkiCleared, fyCalendar: fyCal });
  const outg = computeOutgoingsRollups({
    outgoingItems: [],
    salariesResult: sal,
    calcsRollups: calcs,
    nbToFindResult: nb,
    rechargedByMonth: Array(36).fill(0),
    tenantKeyInfo: tkiCleared,
    fyCalendar: fyCal,
  });
  const perf = computePerformance({ calcsRollups: calcs, nbToFindResult: nb, outgoingsResult: outg, tenantKeyInfo: tkiCleared, fyCalendar: fyCal });
  const vat = computeVat({ calcsRollups: calcs, outgoingsResult: outg, tenantKeyInfo: tkiCleared, fyCalendar: fyCal });
  const cashCleared = computeCash({
    calcsRollups: calcs,
    outgoingsResult: outg,
    performanceResult: perf,
    vatResult: vat,
    cashStaticMeta: { clearedCells: new Set(["23:1"]) },
    tenantKeyInfo: tkiCleared,
    fyCalendar: fyCal,
  });
  assert.equal(cashCleared.rows.R23[1], "");
  assert.equal(cashCleared.rows.R65[1], "");
});

test("3. computeDashboard R172/R210 and computeYear0 R13 match verbatim sheet blanks when denominators or source rows are empty", () => {
  const tki = makeTki({ profit_share_accrual: "None", profit_share_pct: 0 });
  const fyCalendar = computeFyCalendar(tki.fy_start_date);
  const calcs = makeCalcs(fyCalendar, 0);
  const sal = computeSalariesRollups({ employees: [], tenantKeyInfo: tki, fyCalendar });
  const nb = computeNbToFind({ calcsRollups: calcs, tenantKeyInfo: tki, fyCalendar });
  const outg = computeOutgoingsRollups({
    outgoingItems: [],
    salariesResult: sal,
    calcsRollups: calcs,
    nbToFindResult: nb,
    rechargedByMonth: Array(36).fill(0),
    tenantKeyInfo: tki,
    fyCalendar,
  });
  const perf = computePerformance({ calcsRollups: calcs, nbToFindResult: nb, outgoingsResult: outg, tenantKeyInfo: tki, fyCalendar });
  const dash = computeDashboard({
    performanceResult: perf,
    calcsRollups: calcs,
    outgoingsResult: outg,
    tenantKeyInfo: tki,
    dashboardMeta: {
      scenarios: [
        { pipelToggleByFy: ["Pipel on", "Pipel on", "Pipel on"], nbToggleByFy: ["NB on", "NB on", "NB on"], legacyStaffRatioRow: false },
        { pipelToggleByFy: ["Pipel on", "Pipel on", "Pipel on"], nbToggleByFy: ["NB on", "NB on", "NB on"], legacyStaffRatioRow: true },
        { pipelToggleByFy: ["Pipel off", "Pipel off", "Pipel off"], nbToggleByFy: ["NB off", "NB off", "NB off"], legacyStaffRatioRow: true },
      ],
    },
  });

  // Zero salaries + profitShareNone -> R172/R192/R212 are "" (iferror(x * (0/(0+0)))), not 0
  assert.equal(dash.rows.R172[0], "");
  assert.equal(dash.rows.R192[0], "");
  assert.equal(dash.rows.R212[0], "");
  // legacyStaffRatioRow with rRev === 0 -> "" (iferror(.../0)), not 0
  assert.equal(dash.rows.R190[0], "");
  assert.equal(dash.rows.R210[0], "");

  // When Year0Data row 73 does not exist and BE73 sum is 0, R13 matches sheet "" (Rascal Ventures)
  const y0NoR73 = computeYear0({
    tenantKeyInfo: tki,
    year0Lines: [{ row_index: 4, fy0_months: [100, 100, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }],
  });
  assert.equal(y0NoR73.rows.R13[0], "");

  // When Year0Data row 73 exists with zero values, R13 stays 0
  const y0WithR73 = computeYear0({
    tenantKeyInfo: tki,
    year0Lines: [
      { row_index: 4, fy0_months: [100, 100, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
      { row_index: 73, fy0_months: new Array(12).fill(0) },
    ],
  });
  assert.equal(y0WithR73.rows.R13[0], 0);
});

test("4. diffNativeCalcGridsForTest applies 0.005 currency tolerance, keeps tight <1 ratio tolerance, and treats legacy #DIV/0! as blank", () => {
  const persisted = [
    [26461.503333333334, 0.25, ""],
  ];
  const recomputedPass = [
    [26461.503322466666, 0.25, "#DIV/0! (Evaluation caused divide by zero error.)"],
  ];
  const resPass = diffNativeCalcGridsForTest("Dashboard", persisted, recomputedPass, 8, 0.005, {
    adaptiveCurrencyTol: true,
    allowLegacyDivZeroAsBlank: true,
  });
  assert.equal(resPass.mismatchCount, 0);

  const recomputedFail = [
    [26461.52, 0.251, "#REF!"],
  ];
  const resFail = diffNativeCalcGridsForTest("Dashboard", persisted, recomputedFail, 8, 0.005, {
    adaptiveCurrencyTol: true,
    allowLegacyDivZeroAsBlank: true,
  });
  assert.equal(resFail.mismatchCount, 3, "0.017 currency diff, 0.001 ratio diff, and #REF! must all still fail");
});

test("5. Watchdog isSafetyAbortExecLogSummary and parity isTestParityClient filter timeout false-positives and APPTEST", () => {
  assert.equal(
    isSafetyAbortExecLogSummary("CRM: Error: CRM Download - The operation was aborted due to timeout"),
    false
  );
  assert.equal(
    isSafetyAbortExecLogSummary("Network fetch aborted due to timeout after 30000ms"),
    false
  );
  assert.equal(isSafetyAbortExecLogSummary("Row-shift circuit breaker tripped on Pipeline"), true);
  assert.equal(isSafetyAbortExecLogSummary("Confirmed invoice formula collapsed to blank"), true);
  assert.equal(isSafetyAbortExecLogSummary("Write aborted safely (fail-closed guard)"), true);

  assert.equal(isTestParityClient("APPTEST"), true);
  assert.equal(isTestParityClient(" apptest "), true);
  assert.equal(isTestParityClient("Incredibble"), false);
  assert.equal(isTestParityClient("ANRPR"), false);
});
