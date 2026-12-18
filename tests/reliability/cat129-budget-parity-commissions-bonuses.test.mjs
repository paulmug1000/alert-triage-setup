import test from "node:test";
import assert from "node:assert/strict";
import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import { computeFyCalendar } from "../../services/tenantKeyInfoService.js";
import { computeBudgetModel } from "../../services/calcEngine/outgoingsCalc.js";
import {
  solveMakingUpCosMonth,
  normalizeAssumedDirectCostsByFy,
  normalizeBudgetCommissionsByFy,
  normalizeBudgetPlannedBonuses,
  isExternalCommissionExpenseCategoryName,
  computeBudgetCommissionMonth,
} from "../../utils/budgetCalcHelper.js";
import { buildBudgetExpansionNodes } from "../../services/performanceExpansionHelper.js";
import { buildBudgetDeepDiveData } from "../../services/deepDiveHelper.js";
import { sanitizeViewDataForUser } from "../../services/viewsService.js";

resetOfflineHarness();

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

const UK_TAX_TABLES = {
  "27": {
    erNicSecondaryThreshold: 417,
    erNicRateAboveSt: 0.15,
    pensionMinThreshold: 520,
    pensionMaxThreshold: 4189,
    pensionErRate: 0.03,
    eeNicPrimaryThreshold: 1048,
    eeNicUel: 4189,
    eeNicMaxMain: 251.28,
    eeNicRateMain: 0.08,
    eeNicRateAboveUel: 0.02,
    payePersonalAllowance: 1048,
    payeBasicLimit: 4189,
    payeHigherLimit: 10428,
    payeBasicRate: 0.2,
    payeHigherRate: 0.4,
    payeAdditionalRate: 0.45,
    payeBasicTaxMax: 628.2,
    payeHigherTaxMax: 2495.6,
    payeTaperStart: 8333,
    payeTaperEnd: 10428,
    payeTaperRate: 0.5,
    payeTaperMaxReduction: 1047.5,
  },
  "28": {
    erNicSecondaryThreshold: 417,
    erNicRateAboveSt: 0.15,
    pensionMinThreshold: 520,
    pensionMaxThreshold: 4189,
    pensionErRate: 0.03,
    eeNicPrimaryThreshold: 1048,
    eeNicUel: 4189,
    eeNicMaxMain: 251.28,
    eeNicRateMain: 0.08,
    eeNicRateAboveUel: 0.02,
    payePersonalAllowance: 1048,
    payeBasicLimit: 4189,
    payeHigherLimit: 10428,
    payeBasicRate: 0.2,
    payeHigherRate: 0.4,
    payeAdditionalRate: 0.45,
    payeBasicTaxMax: 628.2,
    payeHigherTaxMax: 2495.6,
    payeTaperStart: 8333,
    payeTaperEnd: 10428,
    payeTaperRate: 0.5,
    payeTaperMaxReduction: 1047.5,
  },
};

function buildBaseFyCal() {
  return computeFyCalendar("2026-04-01", { fyCount: 3 });
}

function makeBudgetMonthsMap(fyCal, mIndices, val) {
  const ymMap = {};
  for (const idx of mIndices) {
    const ym = fyCal.months[idx]?.ym;
    if (ym) ymMap[ym] = val;
  }
  return ymMap;
}

test("Cat129-1: Profit Share & Making up CoS parity matches across Contractors DC, Pass-through & Income modes without dcConf double-subtraction", () => {
  const fyCal = buildBaseFyCal();
  const revMonths = makeBudgetMonthsMap(fyCal, [0], 50000);
  const dcMonths = makeBudgetMonthsMap(fyCal, [0], 5000);
  const expMonths = makeBudgetMonthsMap(fyCal, [0], 3000);

  for (const [revMode, dcMode] of [
    ["Revenue", "Contractors"],
    ["Revenue", "Pass-through"],
    ["Income", "Pass-through"],
  ]) {
    const budgetItems = [
      { id: "rev5", section: "revenue", sheet_row_num: 5, name: "Confirmed revenue", monthly_ym_values: revMonths },
      { id: "dc13", section: "direct_cost", sheet_row_num: 13, name: "Confirmed direct costs", monthly_ym_values: dcMonths },
      {
        id: "sal58",
        section: "salary",
        sheet_row_num: 58,
        name: "Alice",
        equiv_salary: 60000,
        start_date: "01/04/2026",
        end_date: "",
        delivery_pct: 0.5,
        fy_start_ym: "2026-04",
        raw_scalars: { _fteSalary: 60000, _fte: 1, _pensionOptIn: true },
      },
      { id: "exp149", section: "expense", sheet_row_num: 149, name: "Software", delivery_pct: 1, fy_start_ym: "2026-04", monthly_ym_values: expMonths },
      { id: "cos142", section: "making_up_cos", sheet_row_num: 142, name: "Making up CoS", making_up_cos_pct: 0.5, delivery_pct: 1 },
    ];

    const res = computeBudgetModel({
      budgetItems,
      tenantKeyInfo: {
        revenue_or_income_mode: revMode,
        direct_costs_mode: dcMode,
        use_gross_profit_method: "Yes",
        profit_share_pct: 0.1,
        profit_share_accrual: "Quarterly",
        payroll_tax_tables: UK_TAX_TABLES,
      },
      fyCalendar: fyCal,
      perFyListsEnabled: true,
    });

    // Verify canonical solveMakingUpCosMonth inputs produce 100% identical R142, R259, R260
    const isIncome = revMode === "Income";
    const isContrDC = isIncome || dcMode === "Contractors";
    const r252 = res.rows.R252[0];
    const r253 = res.rows.R253[0] || 0;
    const r30 = isIncome || isContrDC ? r252 : res.rows.R18[0];
    const r31 = isIncome || isContrDC ? 0 : r252;
    const solved = solveMakingUpCosMonth({
      totalRev10: res.rows.R10[0],
      totalRev26: res.rows.R26[0],
      r18: res.rows.R18[0],
      r30,
      r31,
      r41: r253,
      r113: res.rows.R113[0],
      r114: res.rows.R114[0],
      b142: 0.5,
      del142: 1,
      isIncome,
      isContrDC,
      profitSharePct: 0.1,
      profitShareNone: false,
    });

    assert.ok(Math.abs(res.rows.R142[0] - solved.r142) < 0.01, `R142 parity failed for ${revMode}/${dcMode}`);
    assert.ok(Math.abs(res.rows.R259[0] - solved.r259) < 0.01, `R259 parity failed for ${revMode}/${dcMode}`);
    assert.ok(Math.abs(res.rows.R260[0] - solved.r260) < 0.01, `R260 parity failed for ${revMode}/${dcMode}`);
    assert.ok(res.rows.R258[0] > 0, `Expected non-zero Profit share for ${revMode}/${dcMode}`);
    assert.ok(res.breakdown.profitShare, `Expected breakdown.profitShare for ${revMode}/${dcMode}`);
  }
});

test("Cat129-2: Portal buildBudgetExpansionNodes emits negative Employment allowance node (zero drift) & Outgoings mode collapses P&L", () => {
  const fyCal = buildBaseFyCal();
  // FY2 is 2027-04 (parity mode >= 2027-01), index 12..23
  const m12 = makeBudgetMonthsMap(fyCal, [12], 80000);
  const exp12 = makeBudgetMonthsMap(fyCal, [12], 2000);
  const res = computeBudgetModel({
    budgetItems: [
      { id: "rev5", section: "revenue", sheet_row_num: 5, name: "Confirmed revenue", monthly_ym_values: m12 },
      {
        id: "sal58",
        section: "salary",
        sheet_row_num: 58,
        name: "Alice",
        equiv_salary: 60000,
        start_date: "01/04/2026",
        end_date: "",
        delivery_pct: 1,
        fy_start_ym: "2027-04",
        raw_scalars: { _fteSalary: 60000, _fte: 1, _pensionOptIn: true },
      },
      { id: "exp149", section: "expense", sheet_row_num: 149, name: "Software", delivery_pct: 1, fy_start_ym: "2027-04", monthly_ym_values: exp12 },
    ],
    tenantKeyInfo: {
      revenue_or_income_mode: "Revenue",
      direct_costs_mode: "Contractors",
      use_gross_profit_method: "Yes",
      employment_allowance_eligible: "Yes",
      employment_allowance_amount: 10500,
      payroll_tax_tables: UK_TAX_TABLES,
    },
    fyCalendar: fyCal,
    perFyListsEnabled: true,
    salaryParityMinFyStartYm: "2027-01",
  });

  const fy2StaffDel = res.rows.R29.slice(12, 24);
  const nodes = buildBudgetExpansionNodes({
    ddType: "staffDel",
    selectedYearIdx: 1,
    parentMonthlyValues: fy2StaffDel,
    parentTotalValue: fy2StaffDel.reduce((s, n) => s + Number(n || 0), 0),
    breakdown: res.breakdown,
  });

  const eaNode = nodes.find((n) => n.label === "Employment allowance");
  assert.ok(eaNode, "Expected Employment allowance credit node in Portal Budget expansion");
  assert.ok(eaNode.monthlyValues[0] < 0, "Expected Employment allowance node to be negative credit");
  const adjNode = nodes.find((n) => /rounding|adjustment/i.test(n.label));
  assert.equal(adjNode, undefined, "Expected zero spurious Rounding/adjustment node after adding EA");

  // Test use_gross_profit_method = No (Outgoings mode)
  const outgModeRes = computeBudgetModel({
    budgetItems: [
      { id: "rev5", section: "revenue", sheet_row_num: 5, name: "Confirmed revenue", monthly_ym_values: m12 },
      {
        id: "sal58",
        section: "salary",
        sheet_row_num: 58,
        name: "Alice",
        equiv_salary: 60000,
        start_date: "01/04/2026",
        end_date: "",
        delivery_pct: 1,
        fy_start_ym: "2027-04",
        raw_scalars: { _fteSalary: 60000, _fte: 1, _pensionOptIn: true },
      },
      { id: "exp149", section: "expense", sheet_row_num: 149, name: "Software", delivery_pct: 1, fy_start_ym: "2027-04", monthly_ym_values: exp12 },
    ],
    tenantKeyInfo: {
      revenue_or_income_mode: "Revenue",
      direct_costs_mode: "Contractors",
      use_gross_profit_method: "No",
      employment_allowance_eligible: "Yes",
      employment_allowance_amount: 10500,
      payroll_tax_tables: UK_TAX_TABLES,
    },
    fyCalendar: fyCal,
    perFyListsEnabled: true,
    salaryParityMinFyStartYm: "2027-01",
  });

  assert.equal(outgModeRes.breakdown.useGpMethod, false);
  assert.equal(outgModeRes.rows.R29[12], "");
  assert.equal(outgModeRes.rows.R33[12], "");
  assert.equal(outgModeRes.rows.R35[12], "");
  assert.ok(outgModeRes.rows.R40[12] > 0, "Expected combined staff costs under Outgoings R40");
  assert.equal(round2(outgModeRes.rows.R41[12]), 2000, "Expected combined other expenses under Outgoings R41");
});

test("Cat129-3: Assumed Direct Costs % computes R13..R15 from revenue (with monthly overrides) across Income, Contractors & Pass-through modes", () => {
  const fyCal = buildBaseFyCal();
  const revConf = makeBudgetMonthsMap(fyCal, [0, 1], 40000);
  const revPipe = makeBudgetMonthsMap(fyCal, [0, 1], 10000);
  const assumed = normalizeAssumedDirectCostsByFy({
    "2026-04": {
      enabled: true,
      pctOfRevenue: 15,
      monthlyPctOverrides: { "1": 25 }, // May 2026 overridden to 25%
    },
  });

  const incomeRes = computeBudgetModel({
    budgetItems: [
      { id: "r5", section: "revenue", sheet_row_num: 5, name: "Confirmed revenue", monthly_ym_values: revConf },
      { id: "r6", section: "revenue", sheet_row_num: 6, name: "Pipeline revenue", monthly_ym_values: revPipe },
    ],
    tenantKeyInfo: {
      revenue_or_income_mode: "Income",
      direct_costs_mode: "Pass-through",
      use_gross_profit_method: "Yes",
    },
    fyCalendar: fyCal,
    assumedDirectCostsByFy: assumed,
  });

  // Apr 2026 (m=0): 15% of 40000 = 6000; 15% of 10000 = 1500 => R21=34000, R22=8500, R26=42500
  assert.equal(incomeRes.rows.R13[0], 6000);
  assert.equal(incomeRes.rows.R14[0], 1500);
  assert.equal(incomeRes.rows.R21[0], 34000);
  assert.equal(incomeRes.rows.R26[0], 42500);

  // May 2026 (m=1): override 25% => 10000 + 2500 = 12500 => R26 = 50000 - 12500 = 37500
  assert.equal(incomeRes.rows.R13[1], 10000);
  assert.equal(incomeRes.rows.R26[1], 37500);

  // Pass-through mode places R18 into R30
  const ptRes = computeBudgetModel({
    budgetItems: [
      { id: "r5", section: "revenue", sheet_row_num: 5, name: "Confirmed revenue", monthly_ym_values: revConf },
    ],
    tenantKeyInfo: {
      revenue_or_income_mode: "Revenue",
      direct_costs_mode: "Pass-through",
      use_gross_profit_method: "Yes",
    },
    fyCalendar: fyCal,
    assumedDirectCostsByFy: assumed,
  });
  assert.equal(ptRes.rows.R18[0], 6000);
  assert.equal(ptRes.rows.R30[0], 6000);
});

test("Cat129-4: Budget Commissions Option A grosses up Employee share (15% ErNIC + 3% ErPen), shares EA headroom sequentially without double-claiming, and routes to Other expenses", () => {
  const fyCal = buildBaseFyCal();
  // FY2 parity year (m=12 is Apr 2027, m=13 is May 2027)
  // Employee on £15,000/yr = £1,250/mo => Er NIC = (1250 - 417) * 0.15 = £124.95/mo.
  // EA resets in April to £10,500 => plenty of EA headroom left for commissions in Apr & May!
  const revM = makeBudgetMonthsMap(fyCal, [12, 13], 100000);
  const commCfg = normalizeBudgetCommissionsByFy({
    "2027-04": {
      enabled: true,
      pctRevenueWithCommission: 50, // £50,000 eligible rev
      commissionRatePct: 10, // £5,000 base commission
      employeeSharePct: 60, // £3,000 employee, £2,000 external
      deliveryPct: 80, // 80% delivery, 20% non-delivery
      includeEmployerPension: true,
    },
  });

  const res = computeBudgetModel({
    budgetItems: [
      { id: "r5", section: "revenue", sheet_row_num: 5, name: "Confirmed revenue", monthly_ym_values: revM },
      {
        id: "sal58",
        section: "salary",
        sheet_row_num: 58,
        name: "Sam",
        equiv_salary: 15000,
        start_date: "01/04/2026",
        end_date: "",
        delivery_pct: 1,
        fy_start_ym: "2027-04",
        raw_scalars: { _fteSalary: 15000, _fte: 1, _pensionOptIn: true },
      },
    ],
    tenantKeyInfo: {
      revenue_or_income_mode: "Revenue",
      direct_costs_mode: "Contractors",
      use_gross_profit_method: "Yes",
      employment_allowance_eligible: "Yes",
      employment_allowance_amount: 10500,
      payroll_tax_tables: UK_TAX_TABLES,
    },
    fyCalendar: fyCal,
    perFyListsEnabled: true,
    salaryParityMinFyStartYm: "2027-01",
    commissionsAssumptionsByFy: commCfg,
  });

  // Apr 2027 (m=12):
  // Emp base = £3,000; Emp Er NIC = £450 (absorbed by EA!); Emp Er Pension = £90 -> Emp net cost = £3,090
  // Ext = £2,000 -> Total added to Other expenses = £5,090 (80% del = £4,072, 20% non-del = £1,018)
  const commApr = res.budgetCommissionsByMonth[12];
  assert.equal(commApr.baseCommission, 5000);
  assert.equal(commApr.empBaseCommission, 3000);
  assert.equal(commApr.extCommission, 2000);
  assert.equal(commApr.empErNic, 450);
  assert.equal(commApr.empErPension, 90);
  assert.equal(commApr.empEaUsed, 450);
  assert.equal(commApr.empNetCost, 3090);
  assert.equal(commApr.totalExpense, 5090);
  assert.equal(commApr.expDel, 4072);
  assert.equal(commApr.expNonDel, 1018);

  // Check EA carry-forward was reduced by both staff (£124.95) and commission (£450)
  // Apr start EA = £10,500 -> after staff = 10375.05 -> after comm = 9925.05!
  assert.equal(round2(res.employmentAllowanceSchedule[13].eaAvailable), 9925.05);

  // Routed strictly into Other expenses (R252/R253 -> R30/R41), NOT Staff costs (R113/R114)
  assert.equal(round2(res.rows.R252[12]), 4072);
  assert.equal(round2(res.rows.R253[12]), 1018);

  // Breakdown / Deep dive / Expansion nodes reconcile to £4,072 and £1,018 cleanly
  const ddDel = buildBudgetDeepDiveData({
    ddType: "expDel",
    periodLabel: "Apr 27",
    yearIndex: 1,
    monthIndex: 0,
    cellValue: 4072,
    breakdown: res.breakdown,
  });
  assert.equal(ddDel.total, 4072);
  assert.equal(ddDel.items.find((x) => x.name === "Assumed commissions (employees)")?.amount, 2472);
  assert.equal(ddDel.items.find((x) => x.name === "Assumed commissions (external)")?.amount, 1600);

  const expNodes = buildBudgetExpansionNodes({
    ddType: "expNonDel",
    selectedYearIdx: 1,
    parentMonthlyValues: res.rows.R253.slice(12, 24),
    parentTotalValue: res.rows.R253.slice(12, 24).reduce((s, n) => s + Number(n || 0), 0),
    breakdown: res.breakdown,
  });
  assert.equal(expNodes.find((x) => x.label === "Assumed commissions (employees)")?.monthlyValues[0], 618);
  assert.equal(expNodes.find((x) => x.label === "Assumed commissions (external)")?.monthlyValues[0], 400);

  // Verify small EA cap test: if EA headroom is only £100, commission uses only £100 of £450 Er NIC
  const tightEa = computeBudgetCommissionMonth({
    fyConfig: commCfg["2027-04"],
    mIdxInFy: 0,
    r10Revenue: 100000,
    taxTable: UK_TAX_TABLES["27"],
    eaAvailableAfterStaff: 100,
    eaEligible: true,
    applyEa: true,
  });
  assert.equal(tightEa.empEaUsed, 100);
  assert.equal(tightEa.empNetCost, 3440); // 3000 + 450 + 90 - 100
  assert.equal(tightEa.eaRemainingAfterComm, 0);

  // Duplicate-category guard regex
  assert.equal(isExternalCommissionExpenseCategoryName("Referral fees"), true);
  assert.equal(isExternalCommissionExpenseCategoryName("Commissions"), true);
  assert.equal(isExternalCommissionExpenseCategoryName("Introducer fees"), true);
  assert.equal(isExternalCommissionExpenseCategoryName("Finder's fees"), true);
  assert.equal(isExternalCommissionExpenseCategoryName("Software"), false);
});

test("Cat129-5: Planned One-Off Employee Bonuses add exact marginal Er NIC + Er Pension (respecting £4,189 cap) and redact cleanly for restricted users", () => {
  const fyCal = buildBaseFyCal();
  // Two employees in FY2 (2027-04):
  // - Alice earns £60,000/yr (£5,000/mo, ALREADY above £4,189 upper pension threshold -> £0 extra Er Pension on bonus)
  // - Bob earns £30,000/yr (£2,500/mo, below £4,189 cap -> 3% Er Pension on £1,000 bonus = £30)
  const bonuses = normalizeBudgetPlannedBonuses([
    {
      id: "pb_alice",
      fyStartYm: "2027-04",
      periodYm: "2027-05",
      budgetItemId: "sal_alice",
      sheetRow: 58,
      employeeName: "Alice",
      amount: 3000,
      label: "Project bonus",
    },
    {
      id: "pb_bob",
      fyStartYm: "2027-04",
      periodYm: "2027-05",
      budgetItemId: "sal_bob",
      sheetRow: 59,
      employeeName: "Bob",
      amount: 1000,
      label: "Retention bonus",
    },
  ]);

  const budgetItems = [
    {
      id: "sal_alice",
      section: "salary",
      sheet_row_num: 58,
      name: "Alice",
      equiv_salary: 60000,
      start_date: "01/04/2026",
      end_date: "",
      delivery_pct: 1,
      fy_start_ym: "2027-04",
      raw_scalars: { _fteSalary: 60000, _fte: 1, _pensionOptIn: true },
    },
    {
      id: "sal_bob",
      section: "salary",
      sheet_row_num: 59,
      name: "Bob",
      equiv_salary: 30000,
      start_date: "01/04/2026",
      end_date: "",
      delivery_pct: 0,
      fy_start_ym: "2027-04",
      raw_scalars: { _fteSalary: 30000, _fte: 1, _pensionOptIn: true },
    },
  ];

  const baseRes = computeBudgetModel({
    budgetItems,
    tenantKeyInfo: { payroll_tax_tables: UK_TAX_TABLES, employment_allowance_eligible: "No" },
    fyCalendar: fyCal,
    perFyListsEnabled: true,
    salaryParityMinFyStartYm: "2027-01",
    plannedBonuses: [],
  });
  const withBonusRes = computeBudgetModel({
    budgetItems,
    tenantKeyInfo: { payroll_tax_tables: UK_TAX_TABLES, employment_allowance_eligible: "No" },
    fyCalendar: fyCal,
    perFyListsEnabled: true,
    salaryParityMinFyStartYm: "2027-01",
    plannedBonuses: bonuses,
  });

  // May 2027 is index 13; Apr 2027 (index 12) should be completely unchanged
  assert.equal(round2(withBonusRes.rows.R113[12] - baseRes.rows.R113[12]), 0);
  // Alice (£3,000 bonus + £450 Er NIC + £0 extra pension) = +£3,450
  assert.equal(round2(withBonusRes.rows.R113[13] - baseRes.rows.R113[13]), 3450);
  // Bob (£1,000 bonus + £150 Er NIC + £30 Er Pension) = +£1,180
  assert.equal(round2(withBonusRes.rows.R114[13] - baseRes.rows.R114[13]), 1180);

  // Restricted user redaction must strip plannedBonuses & temporaryAdjustments
  const redacted = sanitizeViewDataForUser(
    {
      tab: "budget",
      matrix: Array.from({ length: 130 }, (_, i) => (i === 57 ? [{ v: "Alice" }, { v: "60000" }] : [])),
      plannedBonuses: bonuses,
      temporaryAdjustments: [{ id: "adj1" }],
      statutoryRecoveryConfig: { smallEmployersReliefEligible: true },
      payrollTaxTables: UK_TAX_TABLES,
      employmentAllowanceConfig: { eligible: true, amount: 10500 },
    },
    { role: "Senior", restrictSalaries: true }
  );
  assert.deepEqual(redacted.plannedBonuses, []);
  assert.deepEqual(redacted.temporaryAdjustments, []);
  assert.equal(redacted.statutoryRecoveryConfig, undefined);
  assert.equal(redacted.payrollTaxTables, undefined);
});
