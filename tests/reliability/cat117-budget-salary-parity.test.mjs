import test from "node:test";
import assert from "node:assert/strict";

import {
  DEFAULT_PAYROLL_TAX_TABLE,
  DEFAULT_SALARY_PARITY_MIN_FY_START_YM,
  isBudgetSalaryParityFy,
  ukTaxYearCodeForYm,
  buildMonthMetaFromYm,
  resolvePayrollTaxTableForMonth,
  isEmployeeActiveInMonthSerial,
  prorateMonthlySalary,
  computeEmployerPayrollComponents,
  decomposeEmployerCostOverride,
  resolveEaAnnualCapForTaxYear,
  computeEmploymentAllowanceSchedule,
  resolveBudgetSalaryFields,
} from "../../utils/payrollCalcCore.js";
import { computeBudgetModel } from "../../services/calcEngine/outgoingsCalc.js";
import { computeSalariesRollups } from "../../services/calcEngine/salariesCalc.js";
import { computeFyCalendar } from "../../services/tenantKeyInfoService.js";
import { buildBudgetDeepDiveData } from "../../services/deepDiveHelper.js";
import { isCellAllowedForOutboundBridgeWrite, computeThreeWayTabMerge } from "../../services/clientSheetBridgeService.js";
import { sanitizeViewDataForUser } from "../../services/viewsService.js";
import { parseBudgetDateToSerial } from "../../utils/budgetCalcHelper.js";

const TAX_TABLE_26 = {
  ...DEFAULT_PAYROLL_TAX_TABLE,
  erNicSecondaryThreshold: 417,
  erNicRateAboveSt: 0.15,
  erNicThresholdMonthly: 417,
  erNicRate: 0.15,
  pensionMinThreshold: 520,
  pensionMaxThreshold: 4189,
  pensionErRate: 0.03,
  pensionLowerMonthly: 520,
  pensionUpperMonthly: 4189,
  erPensionRate: 0.03,
  eeNicPrimaryThreshold: 1048,
  eeNicUel: 4189,
  eeNicMaxMain: 251.28,
  eeNicRateMain: 0.08,
  eeNicRateAboveUel: 0.02,
  studentLoanThreshold: 2274,
  studentLoanRate: 0.09,
  pensionEeRate: 0.05,
  payePersonalAllowance: 1047.5,
  payeBasicLimit: 4189.17,
  payeHigherLimit: 10428.33,
  payeBasicRate: 0.2,
  payeHigherRate: 0.4,
  payeAdditionalRate: 0.45,
  payeBasicTaxMax: 628.33,
  payeHigherTaxMax: 3124,
  payeTaperStart: 8333.33,
  payeTaperEnd: 10428.33,
  payeTaperRate: 0.5,
  payeTaperMaxReduction: 1047.5,
};

const TAX_TABLE_27 = {
  ...TAX_TABLE_26,
};

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

test("Cat117-1: payrollCalcCore tax table selection skips zero placeholders and preserves custom 0% tables", () => {
  const tables = {
    26: TAX_TABLE_26,
    27: { ...TAX_TABLE_27, erNicSecondaryThreshold: 430 },
    28: { erNicSecondaryThreshold: 0, erNicRateAboveSt: 0, pensionMinThreshold: 0, pensionMaxThreshold: 0, pensionErRate: 0 },
    29: { erNicSecondaryThreshold: 0, erNicRateAboveSt: 0, pensionMinThreshold: 0, pensionMaxThreshold: 0, pensionErRate: 0 },
  };
  const m27 = resolvePayrollTaxTableForMonth(tables, "27");
  assert.equal(m27.erNicSecondaryThreshold, 430);
  // Tax year 28 is all-zero placeholder -> falls back to highest valid earlier year (27)
  const m28 = resolvePayrollTaxTableForMonth(tables, "28");
  assert.equal(m28.erNicSecondaryThreshold, 430);

  // Custom 0% Er NIC table with non-zero threshold MUST be respected (not treated as placeholder)
  const customZeroRate = resolvePayrollTaxTableForMonth(
    { 27: { erNicSecondaryThreshold: 758, erNicRateAboveSt: 0, pensionMinThreshold: 520, pensionMaxThreshold: 4189, pensionErRate: 0 } },
    "27"
  );
  assert.equal(customZeroRate.erNicSecondaryThreshold, 758);
  assert.equal(customZeroRate.erNicRateAboveSt, 0);
});

test("Cat117-2: mid-month joiner/leaver calendar-day proration matches Salaries!L154", () => {
  const aprMeta = buildMonthMetaFromYm("2027-04");
  const startFull = parseBudgetDateToSerial("01/04/2027");
  const startMid = parseBudgetDateToSerial("15/04/2027");
  const endMid = parseBudgetDateToSerial("20/04/2027");

  assert.equal(isEmployeeActiveInMonthSerial(startFull, null, aprMeta.startSerial, aprMeta.endSerial), true);
  assert.equal(isEmployeeActiveInMonthSerial(parseBudgetDateToSerial("01/05/2027"), null, aprMeta.startSerial, aprMeta.endSerial), false);
  assert.equal(isEmployeeActiveInMonthSerial(startMid, endMid, aprMeta.startSerial, aprMeta.endSerial), true);

  // Full month
  assert.equal(round2(prorateMonthlySalary(3000, startFull, null, aprMeta.startSerial, aprMeta.endSerial, 30)), 3000);
  // Joiner on 15 Apr -> 16 days (15..30 inclusive)
  assert.equal(round2(prorateMonthlySalary(3000, startMid, null, aprMeta.startSerial, aprMeta.endSerial, 30)), 1600);
  // Leaver on 20 Apr -> 20 days (1..20 inclusive)
  assert.equal(round2(prorateMonthlySalary(3000, startFull, endMid, aprMeta.startSerial, aprMeta.endSerial, 30)), 2000);
  // Joined 15 Apr & left 20 Apr -> 6 days (15..20 inclusive)
  assert.equal(round2(prorateMonthlySalary(3000, startMid, endMid, aprMeta.startSerial, aprMeta.endSerial, 30)), 600);
});

test("Cat117-3: decomposeEmployerCostOverride exactly inverts computeEmployerPayrollComponents across brackets", () => {
  for (const hasPension of [true, false]) {
    for (const monthlyGross of [350, 480, 1500, 3500, 7500]) {
      const forward = computeEmployerPayrollComponents(monthlyGross, { hasPension }, TAX_TABLE_26);
      const inverse = decomposeEmployerCostOverride(forward.totalCost, { hasPension }, TAX_TABLE_26);
      assert.ok(Math.abs(inverse.gross - forward.gross) < 0.01, `gross mismatch at ${monthlyGross} pen=${hasPension}`);
      assert.ok(Math.abs(inverse.erNic - forward.erNic) < 0.01, `erNic mismatch at ${monthlyGross} pen=${hasPension}`);
      assert.ok(Math.abs(inverse.erPension - forward.erPension) < 0.01, `erPension mismatch at ${monthlyGross} pen=${hasPension}`);
    }
  }
});

test("Cat117-4: Employment Allowance schedule resets in April, respects £5k/£10.5k caps, carries forward, and splits pro-rata", () => {
  assert.equal(resolveEaAnnualCapForTaxYear("25", 10500, true), 5000);
  assert.equal(resolveEaAnnualCapForTaxYear("26", 10500, true), 10500);
  assert.equal(resolveEaAnnualCapForTaxYear("27", 10500, true), 10500);

  // Non-April start (Jan 2027 -> Mar 2027 uses opening balance, Apr 2027 resets to £10,500)
  const months = ["2027-01", "2027-02", "2027-03", "2027-04"].map((ym) => ({
    ...buildMonthMetaFromYm(ym),
  }));
  const schedule = computeEmploymentAllowanceSchedule({
    months,
    totalErNicByMonth: [1000, 1000, 1000, 4000],
    deliveryGrossByMonth: [3000, 3000, 3000, 9000],
    nonDeliveryGrossByMonth: [1000, 1000, 1000, 3000],
    eaEligible: true,
    eaAmount: 10500,
    eaOpeningBalance: 1500,
    applyByMonth: [true, true, true, true],
  });

  // Jan consumes 1000 from 1500 opening -> 500 left
  assert.equal(round2(schedule[0].eaClaimed), 1000);
  assert.equal(round2(schedule[0].eaRemaining), 500);
  assert.equal(round2(schedule[0].eaDel), 750);
  assert.equal(round2(schedule[0].eaNonDel), 250);
  // Feb consumes remaining 500
  assert.equal(round2(schedule[1].eaClaimed), 500);
  assert.equal(round2(schedule[1].eaRemaining), 0);
  // Mar has 0 remaining
  assert.equal(round2(schedule[2].eaClaimed), 0);
  // Apr resets to 10,500 -> claims 4,000, 6,500 left
  assert.equal(round2(schedule[3].eaAvailable), 10500);
  assert.equal(round2(schedule[3].eaClaimed), 4000);
  assert.equal(round2(schedule[3].eaRemaining), 6500);
});

test("Cat117-5: computeBudgetModel parity FY matches computeSalariesRollups to £0.00 (with FTE, pension=No, mid-month proration, rule, EA) while keeping FY < 2027-01 legacy", () => {
  // Build a 3-FY scenario: FY1 = 2026-04 (legacy), FY2 = 2027-04 (parity), FY3 = 2028-04 (parity)
  const fyStartDate = "01/04/2026";
  const tenantKeyInfo = {
    fy_start_date: fyStartDate,
    employment_allowance_eligible: "Yes",
    employment_allowance_amount: 10500,
    employment_allowance_opening_balance: 0,
    payroll_tax_table: TAX_TABLE_26,
    payroll_tax_tables: { 26: TAX_TABLE_26, 27: TAX_TABLE_27, 28: TAX_TABLE_27 },
    payroll_paye_frequency: "Monthly",
  };
  const fyCalendar = computeFyCalendar(fyStartDate, { fyCount: 3 });
  assert.equal(DEFAULT_SALARY_PARITY_MIN_FY_START_YM, "2027-01");
  assert.equal(isBudgetSalaryParityFy("2026-04"), false);
  assert.equal(isBudgetSalaryParityFy("2027-04"), true);

  // Employee set modeled identically in pulse_employees (Salaries) and pulse_budget_items (Budget FY 2027-04)
  const empDefs = [
    { id: "e1", name: "Alice FullTime", fteSalary: 60000, fte: 1, pensionOptIn: true, startDate: "01/01/2025", endDate: "", delPct: 1 },
    { id: "e2", name: "Bob PartTime", fteSalary: 50000, fte: 0.6, pensionOptIn: true, startDate: "01/04/2026", endDate: "", delPct: 0.5 },
    { id: "e3", name: "Apprentice NoPen", fteSalary: 24000, fte: 1, pensionOptIn: false, startDate: "01/04/2027", endDate: "", delPct: 1 },
    { id: "e4", name: "Joiner MidMonth", fteSalary: 36000, fte: 1, pensionOptIn: true, startDate: "15/06/2027", endDate: "20/11/2027", delPct: 0 },
  ];

  const employees = empDefs.map((e, idx) => ({
    id: e.id,
    sheet_row_num: 154 + idx,
    sort_order: idx + 1,
    employee_name: e.name,
    fte_salary: e.fteSalary,
    fte: e.fte,
    start_date: e.startDate,
    end_date: e.endDate,
    delivery_pct: e.delPct,
    pension_pct: e.pensionOptIn ? "Yes" : "No",
    student_loan_plan: "No",
    raw_scalars: {},
    monthly_overrides: {},
    custom_formulas: {},
    field_formulas: {},
  }));

  const increaseRule = {
    id: "rule_oct_27",
    fyStartYm: "2027-04",
    scope: "employee",
    employeeId: "e1",
    adjustmentType: "pct",
    value: 10,
    effectiveDate: "01/10/2027",
    enabled: true,
  };

  // Budget items: FY 2026-04 (legacy) uses Alice only; FY 2027-04 (parity) has all 4 matching employees
  const budgetItems = [
    {
      id: "b_legacy_e1",
      section: "salary",
      sheet_row_num: 58,
      sort_order: 58,
      fy_start_ym: "2026-04",
      name: "Alice FullTime",
      equiv_salary: 60000,
      start_date: "01/01/2025",
      end_date: "",
      delivery_pct: 1,
      raw_scalars: { 0: "Alice FullTime", 1: 60000, 2: "01/01/2025", 4: "100%" },
      monthly_values: {},
      monthly_ym_values: {},
      custom_formulas: {},
      field_formulas: {},
    },
    ...empDefs.map((e, idx) => ({
      id: e.id,
      section: "salary",
      sheet_row_num: 58 + idx,
      sort_order: 58 + idx,
      fy_start_ym: "2027-04",
      name: e.name,
      equiv_salary: round2(e.fteSalary * e.fte),
      fte_salary: e.fteSalary,
      fte: e.fte,
      pension_opt_in: e.pensionOptIn,
      start_date: e.startDate,
      end_date: e.endDate,
      delivery_pct: e.delPct,
      raw_scalars: {
        0: e.name,
        1: round2(e.fteSalary * e.fte),
        2: e.startDate,
        3: e.endDate,
        4: `${e.delPct * 100}%`,
        _fteSalary: e.fteSalary,
        _fte: e.fte,
        _pensionOptIn: e.pensionOptIn,
      },
      monthly_values: {},
      monthly_ym_values: {},
      custom_formulas: {},
      field_formulas: {},
    })),
  ];

  const salariesRes = computeSalariesRollups({
    employees,
    salaryIncreaseRules: [increaseRule],
    tenantKeyInfo,
    fyCalendar,
  });

  const budgetRes = computeBudgetModel({
    budgetItems,
    tenantKeyInfo,
    fyCalendar,
    salaryIncreaseRules: [increaseRule],
    perFyListsEnabled: true,
    nbToFindRow: {
      budget_rollups: {
        perFyListsEnabled: true,
        salaryIncreaseRules: [increaseRule],
      },
    },
  });

  // FY1 (months 0..11, 2026-04..2027-03): legacy mode => R115 is blank ("")
  for (let m = 0; m < 12; m++) {
    assert.equal(budgetRes.rows.R115[m], "");
  }

  // FY2 (months 12..23, 2027-04..2028-03): exact £0.00 parity with Salaries across every month!
  for (let m = 12; m < 24; m++) {
    const sr = salariesRes.monthlyRollups[m];
    const bPreEa = Number(budgetRes.rows.R113[m]) + Number(budgetRes.rows.R114[m]) + (Number(budgetRes.rows.R115[m]) || 0);
    assert.ok(Math.abs(bPreEa - sr.grossStaffCost) < 0.01, `Month ${sr.ym} Pre-EA mismatch: budget=${bPreEa}, sal=${sr.grossStaffCost}`);
    assert.ok(Math.abs(Number(budgetRes.rows.R113[m]) - sr.netDeliveryStaffCost) < 0.01, `Month ${sr.ym} Del mismatch`);
    assert.ok(Math.abs(Number(budgetRes.rows.R114[m]) - sr.netNonDeliveryStaffCost) < 0.01, `Month ${sr.ym} Non-Del mismatch`);
    assert.ok(Math.abs((Number(budgetRes.rows.R115[m]) || 0) - sr.eaClaimed) < 0.02, `Month ${sr.ym} EA mismatch`);
  }

  // Manual static override on a parity-FY month must be honored AND contribute decomposed Er NIC to EA
  const withOverride = budgetItems.map((b) =>
    b.id === "e1"
      ? {
          ...b,
          monthly_ym_values: { "2027-05": 8000 },
          custom_formulas: { "fg:22": "" },
        }
      : b
  );
  const overrideRes = computeBudgetModel({
    budgetItems: withOverride,
    tenantKeyInfo,
    fyCalendar,
    nbToFindRow: { budget_rollups: { perFyListsEnabled: true, salaryIncreaseRules: [] } },
  });
  const mMay = 13;
  const mayOverrideItemVal = overrideRes.salaryItemMonthlyById.get("e1")[mMay];
  assert.equal(round2(mayOverrideItemVal), 8000);
  // Check decomposed Er NIC from 8000 flows into totalErNic of EA schedule
  assert.ok(overrideRes.employmentAllowanceSchedule[mMay].eaClaimed > 0);
});

test("Cat117-6: buildBudgetDeepDiveData deducts Employment Allowance, resolves raw_scalars fallback, strips sensitive tax tables for restricted users, and gates Sheet Bridge R115", () => {
  // 1. resolveBudgetSalaryFields falls back cleanly pre-migration 0054 via raw_scalars
  const preMig = resolveBudgetSalaryFields({
    equiv_salary: 30000,
    raw_scalars: { _fteSalary: 50000, _fte: 0.6, _pensionOptIn: false },
  });
  assert.equal(preMig.fteSalary, 50000);
  assert.equal(preMig.fte, 0.6);
  assert.equal(preMig.hasPension, false);
  assert.equal(preMig.equivSalary, 30000);

  // 2. Deep dive deducts pro-rata EA from staffDel section
  const dd = buildBudgetDeepDiveData({
    ddType: "staffDel",
    periodLabel: "Apr 2027",
    monthIndex: 0,
    cellValue: 7554.64,
    breakdown: {
      salaries: [{ name: "Alice", delPct: 1, months: [8462.88] }],
      employmentAllowance: { name: "Employment Allowance", del: [908.24], nonDel: [0], months: [908.24] },
      dividends: null,
      contractors: [],
      directCosts: [],
      makingUpCos: null,
      profitShare: null,
    },
    isRestricted: false,
  });
  const eaSec = dd.sections.find((s) => s.key === "employmentAllowance");
  assert.ok(eaSec, "Expected Employment Allowance deep-dive section");
  assert.equal(eaSec.amount, -908.24);
  assert.equal(dd.total, 7554.64);

  // 3. Security redaction strips payrollTaxTables and employmentAllowanceConfig for restricted users
  const sanitized = sanitizeViewDataForUser(
    {
      tab: "budget",
      matrix: [],
      payrollTaxTable: { erNicRate: 0.15 },
      payrollTaxTables: { 27: TAX_TABLE_27 },
      employmentAllowanceConfig: { eaEligible: true, eaAmount: 10500 },
      salaryIncreaseRules: [{ id: "r1" }],
      budgetItemMetaByRow: { 58: { equivSalary: 50000, fteSalary: 50000, fte: 1, pensionOptIn: true } },
    },
    { email: "viewer@example.com", canViewSalaries: false, isAdmin: false, role: "Senior (Restricted)" }
  );
  assert.equal(sanitized.payrollTaxTable, undefined);
  assert.equal(sanitized.payrollTaxTables, undefined);
  assert.equal(sanitized.employmentAllowanceConfig, undefined);
  assert.deepEqual(sanitized.salaryIncreaseRules, []);
  assert.equal(sanitized.budgetItemMetaByRow[58], undefined);

  // 4. Sheet Bridge computeThreeWayTabMerge allows outbound R115 (index 114) EA row in directRelationalProjection mode
  const mkGrid116 = (valAt114_21 = "") => {
    const g = Array.from({ length: 116 }, () => Array(25).fill(""));
    if (valAt114_21 !== "") g[114][21] = valAt114_21;
    return g;
  };
  const mergeRes = computeThreeWayTabMerge({
    tabName: "Budget",
    supaValues: mkGrid116(1234.56),
    supaFormulas: mkGrid116(""),
    sheetValues: mkGrid116(""),
    sheetFormulas: mkGrid116(""),
    baselineValues: mkGrid116(""),
    baselineFormulas: mkGrid116(""),
    directRelationalProjection: true,
    formulaOverrideCells: new Set(),
  });
  assert.ok(mergeRes);
  const eaOutbound = (mergeRes.outboundCellChanges || []).find((c) => c.row0 === 114 && c.col0 === 21);
  assert.ok(eaOutbound, "Expected outbound write candidate for Budget R115 EA row in computeThreeWayTabMerge");
  assert.equal(eaOutbound.to, 1234.56);
  assert.equal(ukTaxYearCodeForYm("2027-04"), "28");
});
