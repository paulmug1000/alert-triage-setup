import { readModuleFamilySource } from "./helpers/readSplitSource.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  normalizeTargetsConfig,
  resolveFyStartYmForMonth,
  resolveFyUseBudgetMode,
  resolveEffectiveMonthlyTargets,
  hasAnyBudgetTargetFy,
  computeDerivedNbA12Flag,
} from "../../utils/clientTargetsHelper.js";
import { computeNbToFind } from "../../services/calcEngine/outgoingsCalc.js";
import {
  expandDirtyDagClosure_,
  runPureRelationalCalculation,
} from "../../services/calcEngine/pureRelationalCalcEngine.js";
import { computeFyCalendar } from "../../services/tenantKeyInfoService.js";
import { utcYmdToSerial } from "../../services/calcEngine/jobVectors.js";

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

test("Cat88.1: clientTargetsHelper preserves Day-1 legacy parity, supports new-client defaults, and blocks prototype keys", () => {
  const fyCalendar = computeFyCalendar(utcYmdToSerial(2025, 4, 1), { fyCount: 3 });
  const fyMonths = fyCalendar.months;
  const fy1 = fyMonths[0].ym; // "2025-04"
  const fy2 = fyMonths[12].ym; // "2026-04"
  const fy3 = fyMonths[24].ym; // "2027-04"
  assert.equal(resolveFyStartYmForMonth(fyMonths, 15), fy2);

  const budgetR26 = fyMonths.map((_, m) => 100000 + m * 1000);
  const existingDashR88 = fyMonths.map((_, m) => 25000 + m * 500);

  // Legacy client with targetsConfig: null and legacyNbUseBudget: true must keep existing Dashboard R88
  // untouched in dashboard scope while keeping legacy NB behavior in nbtofind scope.
  const dashLegacy = resolveEffectiveMonthlyTargets({
    fyMonths,
    targetsConfig: null,
    budgetR26,
    existingDashR88,
    legacyNbTargetsByYm: {},
    legacyNbUseBudget: true,
    scope: "dashboard",
  });
  assert.deepEqual(dashLegacy.useBudgetByFy, { [fy1]: false, [fy2]: false, [fy3]: false });
  assert.deepEqual(dashLegacy.targetValues, existingDashR88);

  const nbLegacy = resolveEffectiveMonthlyTargets({
    fyMonths,
    targetsConfig: null,
    budgetR26,
    existingDashR88,
    legacyNbTargetsByYm: {},
    legacyNbUseBudget: true,
    scope: "nbtofind",
  });
  assert.deepEqual(nbLegacy.useBudgetByFy, { [fy1]: true, [fy2]: true, [fy3]: true });
  assert.deepEqual(nbLegacy.targetValues, budgetR26);

  // Newly onboarded client (defaultUseBudget: true) tracks Budget R26 across all 3 FYs,
  // while an explicit per-FY override uses customTargetsByYm on FY2 only.
  const newClientCfg = {
    defaultUseBudget: true,
    useBudgetByFy: { [fy2]: false },
    customTargetsByYm: Object.fromEntries(fyMonths.slice(12, 24).map((mObj) => [mObj.ym, 77000])),
  };
  const newResolved = resolveEffectiveMonthlyTargets({
    fyMonths,
    targetsConfig: newClientCfg,
    budgetR26,
    existingDashR88,
    scope: "dashboard",
  });
  assert.deepEqual(newResolved.useBudgetByFy, { [fy1]: true, [fy2]: false, [fy3]: true });
  assert.equal(newResolved.targetValues[0], budgetR26[0]);
  assert.equal(newResolved.targetValues[12], 77000);
  assert.equal(newResolved.targetValues[23], 77000);
  assert.equal(newResolved.targetValues[24], budgetR26[24]);

  // Bug regression: freezing defaultUseBudget = false when enabling budget mode on FY3 keeps FY1/FY2
  // custom even though derived legacy A12 flag flips to "Yes".
  const singleFyFrozen = {
    defaultUseBudget: false,
    useBudgetByFy: { [fy3]: true },
    customTargetsByYm: {},
  };
  const derivedA12 = computeDerivedNbA12Flag({
    targetsConfig: singleFyFrozen,
    fyStartYms: [fy1, fy2, fy3],
    prevLegacyUseBudget: "No",
  });
  assert.equal(derivedA12, "Yes");
  assert.equal(resolveFyUseBudgetMode({ targetsConfig: singleFyFrozen, fyStartYm: fy1, legacyNbUseBudget: true, scope: "nbtofind" }).useBudget, false);
  assert.equal(resolveFyUseBudgetMode({ targetsConfig: singleFyFrozen, fyStartYm: fy2, legacyNbUseBudget: true, scope: "nbtofind" }).useBudget, false);
  assert.equal(resolveFyUseBudgetMode({ targetsConfig: singleFyFrozen, fyStartYm: fy3, legacyNbUseBudget: true, scope: "nbtofind" }).useBudget, true);

  // Prototype pollution and malformed key sanitization
  const dirtyRaw = JSON.parse('{"defaultUseBudget":true,"useBudgetByFy":{"__proto__":false,"2025-13":false,"2025-04":false},"customTargetsByYm":{"constructor":999,"bad-ym":123,"2025-04":"£12,500"}}');
  const normalized = normalizeTargetsConfig(dirtyRaw);
  assert.equal(normalized.defaultUseBudget, true);
  assert.deepEqual(normalized.useBudgetByFy, { "2025-04": false });
  assert.deepEqual(normalized.customTargetsByYm, { "2025-04": 12500 });
});

test("Cat88.2: computeNbToFind resolves mixed per-FY Budget vs Custom targets cleanly", () => {
  const tenantKeyInfo = makeBaseTenantKeyInfo();
  const fyCalendar = computeFyCalendar(tenantKeyInfo.fy_start_date, { fyCount: 3 });
  const fyMonths = fyCalendar.months;
  const fy1 = fyMonths[0].ym;
  const fy2 = fyMonths[12].ym;
  const fy3 = fyMonths[24].ym;

  const calcsRollups = makeDummyCalcs(fyCalendar, { confRev: 50000, pipeRev: 10000 }); // existing = 60,000
  const budgetR26 = fyMonths.map((_, idx) => (idx < 12 ? 90000 : idx < 24 ? 110000 : 120000));
  const customFy2 = Object.fromEntries(fyMonths.slice(12, 24).map((m) => [m.ym, 85000]));

  const nbToFindRow = {
    use_targets: "Yes",
    use_budget_for_targets: "Yes",
    direct_costs_pct: "0%",
    ym_total_income_targets: customFy2,
    budget_rollups: {
      targetsConfig: {
        defaultUseBudget: false,
        useBudgetByFy: { [fy1]: true, [fy2]: false, [fy3]: true },
        customTargetsByYm: customFy2,
      },
    },
  };

  const res = computeNbToFind({
    nbToFindRow,
    budgetResult: { rows: { R26: budgetR26 } },
    calcsRollups,
    tenantKeyInfo,
    fyCalendar,
    windowOffsetMonths: 0,
  });

  // FY1 uses Budget (90,000), R10 blank, R14 = 90k - 60k = 30k
  assert.equal(res.R12[0], 90000);
  assert.equal(res.R10[0], "");
  assert.equal(res.R14[0], 30000);

  // FY2 uses Custom (85,000), R12 blank, R14 = 85k - 60k = 25k
  assert.equal(res.R10[12], 85000);
  assert.equal(res.R12[12], "");
  assert.equal(res.R14[12], 25000);

  // FY3 uses Budget (120,000), R10 blank, R14 = 120k - 60k = 60k
  assert.equal(res.R12[24], 120000);
  assert.equal(res.R10[24], "");
  assert.equal(res.R14[24], 60000);
});

test("Cat88.3: expandDirtyDagClosure_ propagates budget edits to NB and Dashboard whenever any FY uses budget targets", () => {
  const nbLinkedOffA9 = {
    use_targets: "No",
    use_budget_for_targets: "Yes",
    budget_rollups: {
      targetsConfig: { defaultUseBudget: true, useBudgetByFy: {}, customTargetsByYm: {} },
    },
  };
  const linkedClosure = expandDirtyDagClosure_(["budget"], { nbToFindRow: nbLinkedOffA9 });
  assert.equal(linkedClosure.runBudget, true);
  assert.equal(linkedClosure.runNb, true);
  assert.equal(linkedClosure.runDash, true);

  const nbCustomOnly = {
    use_targets: "No",
    use_budget_for_targets: "No",
    budget_rollups: {
      targetsConfig: { defaultUseBudget: false, useBudgetByFy: {}, customTargetsByYm: {} },
    },
  };
  const customClosure = expandDirtyDagClosure_(["budget"], { nbToFindRow: nbCustomOnly });
  assert.equal(customClosure.runBudget, true);
  assert.equal(customClosure.runDash, false);

  assert.equal(
    hasAnyBudgetTargetFy({ targetsConfig: nbLinkedOffA9.budget_rollups.targetsConfig }),
    true
  );
  assert.equal(
    hasAnyBudgetTargetFy({ targetsConfig: nbCustomOnly.budget_rollups.targetsConfig }),
    false
  );
});

test("Cat88.4: runPureRelationalCalculation updates Dashboard R88, R90, and quarterly R93 from unified per-FY targets", () => {
  const tenantKeyInfo = makeBaseTenantKeyInfo();
  const fyCalendar = computeFyCalendar(tenantKeyInfo.fy_start_date, { fyCount: 3 });
  const fyMonths = fyCalendar.months;
  const fy1 = fyMonths[0].ym; // "2025-04"

  const monthlyYmValues = {};
  fyMonths.forEach((mObj, idx) => {
    monthlyYmValues[mObj.ym] = idx < 12 ? 40000 : idx < 24 ? 50000 : 60000;
  });

  const budgetItems = [
    {
      id: "bud-rev-5",
      section: "revenue",
      sheet_row_num: 5,
      name: "Confirmed revenue",
      monthly_ym_values: monthlyYmValues,
      monthly_values: {},
      raw_scalars: { 0: "Confirmed revenue" },
      custom_formulas: {},
    },
  ];

  // 1. All FYs linked to budget
  const resAllBudget = runPureRelationalCalculation(
    {
      tenantKeyInfo,
      budgetItems,
      nbToFindRow: {
        use_targets: "No",
        use_budget_for_targets: "Yes",
        direct_costs_pct: "0%",
        budget_rollups: {
          targetsConfig: {
            defaultUseBudget: true,
            useBudgetByFy: {},
            customTargetsByYm: {},
          },
        },
      },
      existingStatements: [],
    },
    { asOfDate: "2025-04-15" }
  );

  for (let m = 0; m < 36; m++) {
    assert.equal(resAllBudget.dashboardResult.rows.R88[m], resAllBudget.budgetResult.rows.R26[m]);
    assert.equal(
      resAllBudget.dashboardResult.rows.R90[m],
      resAllBudget.dashboardResult.rows.R9[m] - resAllBudget.dashboardResult.rows.R88[m]
    );
  }
  // Q1 of FY1 in R93 sits at quarter start columns [0] -> sum of 3 months * 40,000 = 120,000
  assert.equal(resAllBudget.dashboardResult.rows.R93[0], 120000);

  // 2. FY1 switched to custom (55,000/mo), FY2 & FY3 remain linked to budget
  const customFy1 = Object.fromEntries(fyMonths.slice(0, 12).map((mObj) => [mObj.ym, 55000]));
  const resMixed = runPureRelationalCalculation(
    {
      tenantKeyInfo,
      budgetItems,
      nbToFindRow: {
        use_targets: "No",
        use_budget_for_targets: "Yes",
        direct_costs_pct: "0%",
        ym_total_income_targets: customFy1,
        budget_rollups: {
          targetsConfig: {
            defaultUseBudget: true,
            useBudgetByFy: { [fy1]: false },
            customTargetsByYm: customFy1,
          },
        },
      },
      existingStatements: [],
    },
    { asOfDate: "2025-04-15" }
  );

  assert.equal(resMixed.dashboardResult.rows.R88[0], 55000);
  assert.equal(resMixed.dashboardResult.rows.R88[11], 55000);
  assert.equal(resMixed.dashboardResult.rows.R88[12], 50000); // FY2 budget
  assert.equal(resMixed.dashboardResult.rows.R88[24], 60000); // FY3 budget
  assert.equal(resMixed.dashboardResult.rows.R93[0], 165000); // 3 * 55,000
});

test("Cat88.5: static security, onboarding, Bridge, and Rule 11/13 contracts", () => {
  const root = path.resolve(process.cwd());
  const read = (rel) => readModuleFamilySource(root, rel);

  const budgetApi = read("pages/api/pma/budget.js");
  assert.match(budgetApi, /action === "save_targets"/);
  assert.match(budgetApi, /ISO_YM_RE\.test\(fyStartYm\)/);
  assert.match(budgetApi, /TARGET_PROTOTYPE_KEYS/);
  assert.match(budgetApi, /entries\.length > 60/);

  const defaultsCfg = read("utils/newClientDefaultsConfig.js");
  assert.match(defaultsCfg, /useBudgetForTargets:\s*"Yes"/);

  const adminSvc = read("services/masterEngineAdminService.js");
  assert.match(adminSvc, /use_budget_for_targets:\s*pNb\.useBudgetForTargets/);
  assert.match(adminSvc, /defaultUseBudget:\s*pNb\.useBudgetForTargets\s*===\s*"Yes"/);

  const nbView = read("components/portal/PortalNBToFindView.jsx");
  assert.match(nbView, /\.\.\.\(newBudget !== undefined \? \{ useBudgetForIncomeTargets: newBudget \} : \{\}\)/);

  const budgetView = (readModuleFamilySource(process.cwd(), "components/BudgetView.jsx") + "\n" + fs.readFileSync(path.join(process.cwd(), "components/budget/BudgetLowerSectionsAndModals.jsx"), "utf8") + "\n" + fs.readFileSync(path.join(process.cwd(), "components/budget/BudgetEditableCells.jsx"), "utf8"));
  const startIdx = budgetView.indexOf('data-testid="budget-targets-section"');
  const endIdx = budgetView.indexOf("<style jsx>", startIdx);
  assert.ok(startIdx > 0 && endIdx > startIdx, "Targets section should exist before Spread modal");
  const targetsJsx = budgetView.slice(startIdx, endIdx);
  for (const forbidden of ["sheet", "tab", "cell", "Row 88", "NBtoFind", "Dashboard"]) {
    assert.equal(
      new RegExp(`\\b${forbidden}\\b`, "i").test(targetsJsx),
      false,
      `Targets UI copy must not expose spreadsheet term "${forbidden}"`
    );
  }
  assert.match(targetsJsx, /Use budget figures/);
  assert.match(targetsJsx, /Quarterly targets/);

  const budgetPmaSvc = read("services/budgetPmaService.js");
  assert.match(budgetPmaSvc, /commitDirectRelationalProjectionToEngine_\(sbCtx,\s*\["NBtoFind",\s*"Dashboard"\]/);
});
