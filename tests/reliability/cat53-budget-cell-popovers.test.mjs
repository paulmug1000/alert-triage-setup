import { readModuleFamilySource } from "./helpers/readSplitSource.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resetOfflineHarness } from "./helpers/offline-harness.mjs";

resetOfflineHarness();

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function readRel(relPath) { return readModuleFamilySource(ROOT, relPath); }

const { computeBudgetModel } = await import("../../services/calcEngine/outgoingsCalc.js");
const { computeFyCalendar } = await import("../../services/tenantKeyInfoService.js");
const { buildPortalBudgetPayloadFromSeries } = await import("../../services/metricSeriesService.js");
const { buildBudgetDeepDiveData } = await import("../../services/deepDiveHelper.js");
const { computeEmployerMonthlyCost } = await import("../../utils/budgetCalcHelper.js");

function assertNoSpreadsheetCoordinates(obj, pStr = "$") {
  const forbiddenKeys = new Set(["sheetRow", "sheet_row_num", "rowIndex", "colIdx", "tabName"]);
  if (Array.isArray(obj)) {
    obj.forEach((v, i) => assertNoSpreadsheetCoordinates(v, `${pStr}[${i}]`));
    return;
  }
  if (obj && typeof obj === "object") {
    for (const [k, v] of Object.entries(obj)) {
      assert.equal(forbiddenKeys.has(k), false, `Unexpected spreadsheet coordinate key ${pStr}.${k}`);
      assertNoSpreadsheetCoordinates(v, `${pStr}.${k}`);
    }
  }
}

function buildMultiYearBudgetFixture({ fyCount = 4, useGp = "Yes", directCostsMode = "Contractors" } = {}) {
  const fyCalendar = computeFyCalendar("2025-04-01", { fyCount });
  const months = fyCalendar.months;
  const makeYmMap = (valFn) => {
    const out = {};
    months.forEach((m, idx) => {
      out[m.ym] = valFn(m, idx);
    });
    return out;
  };

  const budgetItems = [
    {
      id: "rev-conf",
      section: "revenue",
      sheet_row_num: 5,
      name: "Confirmed revenue",
      monthly_ym_values: makeYmMap(() => 50000),
    },
    {
      id: "dc-conf",
      section: "direct_cost",
      sheet_row_num: 13,
      name: "Confirmed direct costs",
      monthly_ym_values: makeYmMap(() => 2000),
    },
    {
      id: "sal-1",
      section: "salary",
      sheet_row_num: 58,
      name: "Alice Delivery",
      equiv_salary: 60000,
      start_date: "2025-04-01",
      end_date: "",
      delivery_pct: 0.75,
      monthly_ym_values: {},
    },
    {
      id: "sal-overflow",
      section: "salary",
      sheet_row_num: null,
      name: "Bob Overflow",
      equiv_salary: 48000,
      start_date: "2025-04-01",
      end_date: "",
      delivery_pct: 0.5,
      monthly_ym_values: {},
    },
    {
      id: "div-1",
      section: "dividend",
      sheet_row_num: 119,
      name: "Div in lieu of salary",
      delivery_pct: 0.4,
      monthly_ym_values: makeYmMap(() => 1000),
    },
    {
      id: "con-1",
      section: "contractor",
      sheet_row_num: 126,
      name: "Freelance Dev",
      delivery_pct: 1,
      monthly_ym_values: makeYmMap(() => 1500),
    },
    {
      id: "con-143",
      section: "contractor",
      sheet_row_num: 143,
      name: "Retained Contractor",
      delivery_pct: 0.5,
      monthly_ym_values: makeYmMap(() => 800),
    },
    {
      id: "mcos-142",
      section: "making_up_cos",
      sheet_row_num: 142,
      name: "Making up CoS",
      making_up_cos_pct: 0.4,
      delivery_pct: 1,
      monthly_ym_values: {},
    },
    {
      id: "exp-1",
      section: "expense",
      sheet_row_num: 149,
      name: "Software",
      delivery_pct: 0.6,
      monthly_ym_values: makeYmMap(() => 1000),
    },
    {
      id: "exp-2",
      section: "expense",
      sheet_row_num: 150,
      name: "Rent",
      delivery_pct: 0,
      monthly_ym_values: makeYmMap(() => 2500),
    },
  ];

  const salaryIncreaseRules = [
    {
      id: "rule-alice-fy2",
      enabled: true,
      scope: "employee",
      employeeId: "sal-1",
      effectiveDate: "2026-04-01",
      adjustmentType: "pct",
      value: 10,
    },
  ];

  const tenantKeyInfo = {
    fy_start_date: "2025-04-01",
    revenue_or_income_mode: "Revenue",
    direct_costs_mode: directCostsMode,
    use_gross_profit_method: useGp,
    profit_share_pct: 0.1,
    profit_share_accrual: "Monthly",
  };

  return { fyCalendar, budgetItems, salaryIncreaseRules, tenantKeyInfo };
}

test("Cat53.1: computeBudgetModel emits breakdown across 4 FYs with deduplicated R143, overflow salary, rules, profit share, and zero coordinates", () => {
  const { fyCalendar, budgetItems, salaryIncreaseRules, tenantKeyInfo } = buildMultiYearBudgetFixture({ fyCount: 4 });

  const res = computeBudgetModel({
    budgetItems,
    tenantKeyInfo,
    fyCalendar,
    salaryIncreaseRules,
  });

  assert.ok(res.breakdown, "Expected breakdown object on computeBudgetModel result");
  assertNoSpreadsheetCoordinates(res.breakdown);

  // Deduplicated R143 contractor: only 2 contractors total (Freelance Dev + Retained Contractor)
  assert.equal(res.breakdown.contractors.length, 2);
  assert.deepEqual(
    res.breakdown.contractors.map((c) => c.name).sort(),
    ["Freelance Dev", "Retained Contractor"]
  );

  // Overflow employee (sheet_row_num = null) is included alongside Alice
  assert.equal(res.breakdown.salaries.length, 2);
  const alice = res.breakdown.salaries.find((s) => s.name === "Alice Delivery");
  const bob = res.breakdown.salaries.find((s) => s.name === "Bob Overflow");
  assert.ok(alice && bob);
  assert.equal(alice.months.length, 48);
  assert.equal(bob.months.length, 48);

  // Alice's FY1 cost vs FY2 (10% increase from 2026-04-01 = month 12)
  const expectedAliceM0 = Math.round(computeEmployerMonthlyCost(60000) * 100) / 100;
  const expectedAliceM12 = Math.round(computeEmployerMonthlyCost(66000) * 100) / 100;
  assert.ok(Math.abs(alice.months[0] - expectedAliceM0) < 0.02);
  assert.ok(Math.abs(alice.months[12] - expectedAliceM12) < 0.02);

  // Direct costs in Contractors mode
  assert.equal(res.breakdown.directCosts.length, 1);
  assert.equal(res.breakdown.directCosts[0].name, "Confirmed direct costs");
  assert.equal(res.breakdown.directCosts[0].months[0], 2000);

  // Profit share & Making up CoS present
  assert.ok(res.breakdown.profitShare);
  assert.ok(res.breakdown.makingUpCos);
  assert.equal(res.breakdown.expenses.length, 2);
});

test("Cat53.2: buildBudgetDeepDiveData handles staffDel/staffNonDel/expDel/expNonDel, FY totals, useGpMethod=false, rounding, Senior redaction, and unsupported types", () => {
  const { fyCalendar, budgetItems, salaryIncreaseRules, tenantKeyInfo } = buildMultiYearBudgetFixture({ fyCount: 4 });
  const res = computeBudgetModel({
    budgetItems,
    tenantKeyInfo,
    fyCalendar,
    salaryIncreaseRules,
  });

  // 1) Staff delivery month 0 matches R29
  const ddStaffDelM0 = buildBudgetDeepDiveData({
    ddType: "staffDel",
    periodLabel: "Apr 25",
    yearIndex: 0,
    monthIndex: 0,
    cellValue: res.rows.R29[0],
    breakdown: res.breakdown,
  });
  assert.equal(ddStaffDelM0.title, "Delivery staff costs");
  assert.equal(ddStaffDelM0.period, "Apr 25");
  assert.ok(Math.abs(ddStaffDelM0.total - res.rows.R29[0]) < 0.05);
  assert.ok(ddStaffDelM0.sections.some((s) => s.key === "salaries" && s.isAccordion));
  assert.ok(ddStaffDelM0.sections.some((s) => s.key === "dividends" && !s.isAccordion));
  assert.ok(ddStaffDelM0.sections.some((s) => s.key === "contractors" && s.isAccordion));
  assert.ok(ddStaffDelM0.sections.some((s) => s.key === "profitShare" && !s.isAccordion));

  // 2) Staff non-delivery FY4 (yearIndex = 3) total matches sum of R40[36..47]
  const fy4StaffNonDelTot = res.rows.R40.slice(36, 48).reduce((a, b) => a + b, 0);
  const ddStaffNonDelFy4 = buildBudgetDeepDiveData({
    ddType: "staffNonDel",
    periodLabel: "FY29 total",
    yearIndex: 3,
    monthIndex: -1,
    cellValue: fy4StaffNonDelTot,
    breakdown: res.breakdown,
  });
  assert.equal(ddStaffNonDelFy4.title, "Non-delivery staff costs");
  assert.ok(Math.abs(ddStaffNonDelFy4.total - fy4StaffNonDelTot) < 0.1);

  // 3) Expenses delivery & non-delivery split accurately (Software 60% del -> 600 del / 400 non-del; Rent 0% del -> 2500 non-del)
  const ddExpDel = buildBudgetDeepDiveData({
    ddType: "expDel",
    periodLabel: "Apr 25",
    yearIndex: 0,
    monthIndex: 0,
    cellValue: 600,
    breakdown: res.breakdown,
  });
  assert.equal(ddExpDel.title, "Delivery expenses");
  assert.equal(ddExpDel.sections, null);
  assert.deepEqual(
    ddExpDel.items.map((i) => ({ name: i.name, amount: i.amount })),
    [{ name: "Software", amount: 600 }]
  );

  const ddExpNonDel = buildBudgetDeepDiveData({
    ddType: "expNonDel",
    periodLabel: "Apr 25",
    yearIndex: 0,
    monthIndex: 0,
    cellValue: 2900,
    breakdown: res.breakdown,
  });
  assert.equal(ddExpNonDel.title, "Non-delivery expenses");
  assert.deepEqual(
    ddExpNonDel.items.map((i) => ({ name: i.name, amount: i.amount })),
    [
      { name: "Rent", amount: 2500 },
      { name: "Software", amount: 400 },
    ]
  );

  // 4) Rounding adjustment added when |drift| > 2
  const ddWithDrift = buildBudgetDeepDiveData({
    ddType: "expDel",
    periodLabel: "Apr 25",
    yearIndex: 0,
    monthIndex: 0,
    cellValue: 625,
    breakdown: res.breakdown,
  });
  assert.equal(ddWithDrift.total, 625);
  assert.equal(ddWithDrift.items[ddWithDrift.items.length - 1].name, "Rounding adjustment");
  assert.equal(ddWithDrift.items[ddWithDrift.items.length - 1].amount, 25);

  // 5) Restricted user: staff types return null, expense types still work
  assert.equal(
    buildBudgetDeepDiveData({
      ddType: "staffDel",
      periodLabel: "Apr 25",
      yearIndex: 0,
      monthIndex: 0,
      cellValue: 1000,
      breakdown: res.breakdown,
      isRestricted: true,
    }),
    null
  );
  assert.equal(
    buildBudgetDeepDiveData({
      ddType: "staffNonDel",
      periodLabel: "Apr 25",
      yearIndex: 0,
      monthIndex: 0,
      cellValue: 1000,
      breakdown: res.breakdown,
      isRestricted: true,
    }),
    null
  );
  const restrictedExp = buildBudgetDeepDiveData({
    ddType: "expNonDel",
    periodLabel: "Apr 25",
    yearIndex: 0,
    monthIndex: 0,
    cellValue: 2900,
    breakdown: res.breakdown,
    isRestricted: true,
  });
  assert.equal(restrictedExp.total, 2900);

  // 6) Unsupported ddTypes return null
  for (const badType of ["confRev", "pipeRev", "dirCosts", "totalRev", "grossProfit", ""]) {
    assert.equal(
      buildBudgetDeepDiveData({
        ddType: badType,
        periodLabel: "Apr 25",
        yearIndex: 0,
        monthIndex: 0,
        cellValue: 5000,
        breakdown: res.breakdown,
      }),
      null
    );
  }

  // 7) useGpMethod = false folds everything into non-delivery
  const noGpFix = buildMultiYearBudgetFixture({ fyCount: 3, useGp: "No", directCostsMode: "Pass-through" });
  const noGpRes = computeBudgetModel({
    budgetItems: noGpFix.budgetItems,
    tenantKeyInfo: noGpFix.tenantKeyInfo,
    fyCalendar: noGpFix.fyCalendar,
    salaryIncreaseRules: noGpFix.salaryIncreaseRules,
  });
  const noGpExp = buildBudgetDeepDiveData({
    ddType: "expNonDel",
    periodLabel: "Apr 25",
    yearIndex: 0,
    monthIndex: 0,
    cellValue: noGpRes.rows.R41[0],
    breakdown: noGpRes.breakdown,
  });
  assert.ok(noGpExp.items.some((i) => i.name === "Confirmed direct costs" && i.amount === 2000));
  assert.ok(noGpExp.items.some((i) => i.name === "Software" && i.amount === 1000));
  assert.ok(noGpExp.items.some((i) => i.name === "Rent" && i.amount === 2500));
  assert.ok(Math.abs(noGpExp.total - noGpRes.rows.R41[0]) < 0.05);
});

test("Cat53.3: buildPortalBudgetPayloadFromSeries emits _horizonV: 3 and breakdown (populated and empty)", () => {
  const { fyCalendar, budgetItems, salaryIncreaseRules, tenantKeyInfo } = buildMultiYearBudgetFixture({ fyCount: 4 });
  const budScope = {
    rowsByKey: {},
    labelsByKey: {},
    fyTotalsByFy: {},
  };
  const series = {
    fyCount: 4,
    bridgeOffsetYears: 0,
    fyCalendar,
    tenantKeyInfo,
    scopes: { budget: budScope, performance: { rowsByKey: {}, fyTotalsByFy: {} } },
  };

  const payload = buildPortalBudgetPayloadFromSeries({
    series,
    kiCtx: { revenueFocus: "Revenue", directCostsMode: "Contractors", currencySymbol: "£", thousandsSeparator: "," },
    budgetItems,
    salaryIncreaseRules,
  });
  assert.equal(payload._horizonV, 3);
  assert.ok(payload.breakdown);
  assert.equal(payload.breakdown.salaries.length, 2);
  assert.equal(payload.breakdown.expenses.length, 2);

  const emptyPayload = buildPortalBudgetPayloadFromSeries({
    series,
    kiCtx: { revenueFocus: "Revenue", directCostsMode: "Contractors" },
    budgetItems: [],
  });
  assert.equal(emptyPayload._horizonV, 3);
  assert.deepEqual(emptyPayload.breakdown.salaries, []);
  assert.deepEqual(emptyPayload.breakdown.expenses, []);
  assert.equal(emptyPayload.breakdown.dividends, null);
});

test("Cat53.4: Security, cache version, and UI contracts for Pulse & PMA Budget popovers", () => {
  const budgetApiSrc = readRel("pages/api/portal/budget.js");
  assert.match(budgetApiSrc, /_horizonV:\s*3/);
  assert.match(budgetApiSrc, /p\._horizonV\s*===\s*3/);
  assert.match(budgetApiSrc, /responseData\.breakdown\s*=\s*\{[\s\S]*salaries:\s*\[\][\s\S]*dividends:\s*null/);

  const portalBudgetSrc = readRel("components/portal/BudgetView.jsx") + "\n" + readRel("components/BudgetView.jsx");
  assert.match(portalBudgetSrc, /import DeepDivePopover from "\.\/(portal\/)?DeepDivePopover"/);
  assert.match(portalBudgetSrc, /buildBudgetDeepDiveData/);
  const portalDdMatches = [...portalBudgetSrc.matchAll(/addDataRow\([^;]+?"(staffDel|expDel|staffNonDel|expNonDel)"/g)].map(
    (m) => m[1]
  );
  assert.deepEqual([...new Set(portalDdMatches)], ["staffDel", "expDel", "staffNonDel", "expNonDel"]);
  assert.equal(portalDdMatches.length, 6);
  const emptyIdx = portalBudgetSrc.indexOf("data.hasBudget === false");
  const skelIdx = portalBudgetSrc.indexOf("return <BudgetSkeleton />;");
  assert.ok(emptyIdx !== -1 && skelIdx !== -1 && emptyIdx < skelIdx);

  const pmaBudgetSrc = (readModuleFamilySource(process.cwd(), "components/BudgetView.jsx") + "\n" + fs.readFileSync(path.join(process.cwd(), "components/budget/BudgetLowerSectionsAndModals.jsx"), "utf8") + "\n" + fs.readFileSync(path.join(process.cwd(), "components/budget/BudgetEditableCells.jsx"), "utf8"));
  assert.match(pmaBudgetSrc, /import DeepDivePopover from "\.\.?\/portal\/DeepDivePopover"/);
  assert.match(pmaBudgetSrc, /buildBudgetDeepDiveData/);
  const pmaDdMatches = [...pmaBudgetSrc.matchAll(/addDataRow\([^;]+?"(staffDel|expDel|staffNonDel|expNonDel)"/g)].map(
    (m) => m[1]
  );
  assert.deepEqual([...new Set(pmaDdMatches)], ["staffDel", "expDel", "staffNonDel", "expNonDel"]);
  assert.equal(pmaDdMatches.length, 6);
  assert.match(pmaBudgetSrc, /\(!isStaffType \|\| canViewSalaries\)/);
  assert.match(pmaBudgetSrc, /!activePopover\?\.isOpen/);
});
