import test from "node:test";
import assert from "node:assert/strict";
import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import { computeFyCalendar } from "../../services/tenantKeyInfoService.js";
import { utcYmdToSerial } from "../../services/calcEngine/jobVectors.js";
import { computeBudgetModel } from "../../services/calcEngine/outgoingsCalc.js";
import { buildPortalBudgetPayloadFromSeries } from "../../services/metricSeriesService.js";
import { sanitizeViewDataForUser } from "../../services/viewsService.js";
import {
  assertBudgetFyEditableFromRollups,
  mapSalaryIncreaseRulesToEmployees,
} from "../../services/budgetSalarySyncService.js";
import {
  buildPublicBudgetLocksByFy,
  normalizeBudgetLocksByFy,
  normalizeBudgetSalarySyncByFy,
} from "../../utils/budgetCalcHelper.js";

resetOfflineHarness();

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

const UK_TAX_TABLES_A = {
  "26": {
    erNicSecondaryThreshold: 417,
    erNicRateAboveSt: 0.15,
    pensionMinThreshold: 520,
    pensionMaxThreshold: 4189,
    pensionErRate: 0.03,
  },
  "27": {
    erNicSecondaryThreshold: 417,
    erNicRateAboveSt: 0.15,
    pensionMinThreshold: 520,
    pensionMaxThreshold: 4189,
    pensionErRate: 0.03,
  },
};

const UK_TAX_TABLES_B = {
  "26": {
    erNicSecondaryThreshold: 300,
    erNicRateAboveSt: 0.2,
    pensionMinThreshold: 400,
    pensionMaxThreshold: 5000,
    pensionErRate: 0.05,
  },
  "27": {
    erNicSecondaryThreshold: 300,
    erNicRateAboveSt: 0.2,
    pensionMinThreshold: 400,
    pensionMaxThreshold: 5000,
    pensionErRate: 0.05,
  },
};

test("Cat144-1: Normalization & public redaction strip approvedSnapshot and guard prototype keys", () => {
  const rawLocks = JSON.parse(
    '{"__proto__":{"locked":true},"2026-04":{"locked":true,"lockedAt":"2026-05-01T10:00:00.000Z","lockedBy":"admin@pulse.test","note":"Board signed off","frozenConfig":{"profitSharePct":0.1},"approvedSnapshot":{"perFyRows":[1,2,3]}},"2027-04":{"locked":false,"lastLockedAt":"2026-04-15T09:00:00.000Z","approvedSnapshot":{"perFyRows":[4]}}}'
  );
  const norm = normalizeBudgetLocksByFy(rawLocks);
  assert.equal(Object.prototype.hasOwnProperty.call(norm, "__proto__"), false);
  assert.equal(norm["2026-04"].locked, true);
  assert.equal(norm["2026-04"].frozenConfig.profitSharePct, 0.1);
  assert.ok(norm["2026-04"].approvedSnapshot);

  const pubAdmin = buildPublicBudgetLocksByFy(rawLocks, { includeFrozenConfig: true, includeStaffIdentity: true });
  assert.equal("approvedSnapshot" in pubAdmin["2026-04"], false);
  assert.equal(pubAdmin["2026-04"].frozenConfig.profitSharePct, 0.1);
  assert.equal(pubAdmin["2026-04"].hasRevertSnapshot, false);
  assert.equal(pubAdmin["2027-04"].hasRevertSnapshot, true);

  const pubPortal = buildPublicBudgetLocksByFy(rawLocks, { includeFrozenConfig: false, includeStaffIdentity: false });
  assert.equal("frozenConfig" in pubPortal["2026-04"], false);
  assert.equal("lockedBy" in pubPortal["2026-04"], false);
  assert.equal(pubPortal["2026-04"].locked, true);

  const normSync = normalizeBudgetSalarySyncByFy(
    JSON.parse('{"constructor":{"enabled":true},"2026-04":{"enabled":true,"lastSyncedBy":"mgr@pulse.test"},"badkey":{"enabled":true}}')
  );
  assert.equal(Object.keys(normSync).length, 1);
  assert.equal(normSync["2026-04"].enabled, true);
});

test("Cat144-2: Locked Budget FY produces £0.00 drift from frozenConfig while unlocked FYs reflect global KeyInfo updates", () => {
  const fyCal = computeFyCalendar("2026-04-01", { fyCount: 3 });
  const revYm = {};
  for (let m = 0; m < 24; m++) revYm[fyCal.months[m].ym] = 60000;

  const budgetItems = [
    { id: "rev5", section: "revenue", sheet_row_num: 5, name: "Confirmed revenue", monthly_ym_values: revYm },
    {
      id: "sal_fy1",
      section: "salary",
      sheet_row_num: 58,
      name: "Alice",
      fy_start_ym: "2026-04",
      equiv_salary: 60000,
      delivery_pct: 1,
      raw_scalars: { _fteSalary: 60000, _fte: 1, _pensionOptIn: true },
    },
    {
      id: "sal_fy2",
      section: "salary",
      sheet_row_num: 58,
      name: "Alice",
      fy_start_ym: "2027-04",
      equiv_salary: 60000,
      delivery_pct: 1,
      raw_scalars: { _fteSalary: 60000, _fte: 1, _pensionOptIn: true },
    },
    {
      id: "div119",
      section: "dividend",
      sheet_row_num: 119,
      name: "Dividends",
      delivery_pct: 0.5,
      monthly_ym_values: { [fyCal.months[0].ym]: 4000, [fyCal.months[12].ym]: 4000 },
    },
    {
      id: "cos142",
      section: "making_up_cos",
      sheet_row_num: 142,
      name: "Making up CoS",
      making_up_cos_pct: 0.5,
      delivery_pct: 1,
      raw_scalars: { _pctByFy: { "2026-04": 0.5, "2027-04": 0.5 } },
    },
  ];

  const baseCorpTax = {
    defaultMode: "manual",
    byFy: {
      "2026-04": { rateMode: "manual", manualRatePct: 20, associatedCompaniesCount: 0 },
      "2027-04": { rateMode: "manual", manualRatePct: 20, associatedCompaniesCount: 0 },
    },
  };

  const baseTki = {
    revenue_or_income_mode: "Revenue",
    direct_costs_mode: "Contractors",
    use_gross_profit_method: "Yes",
    start_date_serial: utcYmdToSerial(2026, 4, 1),
    payroll_tax_tables: UK_TAX_TABLES_A,
    employment_allowance_eligible: "Yes",
    employment_allowance_amount: 5000,
    profit_share_pct: 0.1,
    profit_share_accrual: "Monthly",
    key_info_extra: { corpTaxConfig: baseCorpTax },
  };

  const baseline = computeBudgetModel({
    budgetItems,
    tenantKeyInfo: baseTki,
    fyCalendar: fyCal,
    perFyListsEnabled: true,
    corpTaxConfig: baseCorpTax,
  });

  // Global KeyInfo changes substantially (higher NIC rate, higher EA, higher profit share, 25% CT rate)
  const changedCorpTax = {
    defaultMode: "manual",
    byFy: {
      "2026-04": { rateMode: "manual", manualRatePct: 25, associatedCompaniesCount: 0 },
      "2027-04": { rateMode: "manual", manualRatePct: 25, associatedCompaniesCount: 0 },
    },
  };
  const changedTki = {
    ...baseTki,
    payroll_tax_tables: UK_TAX_TABLES_B,
    employment_allowance_amount: 10500,
    profit_share_pct: 0.25,
    key_info_extra: { corpTaxConfig: changedCorpTax },
  };

  const lockedModel = computeBudgetModel({
    budgetItems,
    tenantKeyInfo: changedTki,
    fyCalendar: fyCal,
    perFyListsEnabled: true,
    corpTaxConfig: changedCorpTax,
    budgetLocksByFy: {
      "2026-04": {
        locked: true,
        frozenConfig: {
          payrollTaxTables: UK_TAX_TABLES_A,
          eaEligible: true,
          eaAmount: 5000,
          eaOpeningBalance: null,
          smallEmployersReliefEligible: false,
          profitSharePct: 0.1,
          profitShareNone: false,
          dividendDeliveryPct: 0.5,
          makingUpCosPct: 0.5,
          makingUpCosDeliveryPct: 1,
          corpTaxFyConfig: baseCorpTax.byFy["2026-04"],
        },
      },
    },
  });

  // FY1 (months 0..11) has ZERO drift despite changed global KeyInfo
  assert.equal(round2(lockedModel.rows.R113[0]), round2(baseline.rows.R113[0]));
  assert.equal(round2(lockedModel.rows.R258[0]), round2(baseline.rows.R258[0]));
  assert.equal(round2(lockedModel.rows.R142[0]), round2(baseline.rows.R142[0]));
  assert.equal(
    lockedModel.belowOperatingProfitByFy[0].modelledTaxTotal,
    baseline.belowOperatingProfitByFy[0].modelledTaxTotal
  );
  assert.equal(
    lockedModel.belowOperatingProfitByFy[0].postTaxProfitTotal,
    baseline.belowOperatingProfitByFy[0].postTaxProfitTotal
  );

  // Unlocked FY2 (months 12..23) reflects the new global tax tables, profit share, and 25% CT rate
  assert.notEqual(round2(lockedModel.rows.R258[12]), round2(baseline.rows.R258[12]));
  assert.notEqual(
    lockedModel.belowOperatingProfitByFy[1].modelledTaxTotal,
    baseline.belowOperatingProfitByFy[1].modelledTaxTotal
  );
});

test("Cat144-3: assertBudgetFyEditableFromRollups blocks locked FYs & live-synced salaries while leaving expenses editable", () => {
  const ymLookups = {
    Budget: {
      colToYm: new Map([
        [6, "2026-04"],
        [21, "2027-04"],
        [36, "2028-04"],
      ]),
      ymToCol: new Map([
        ["2026-04", 6],
        ["2027-04", 21],
        ["2028-04", 36],
      ]),
    },
  };
  const rollups = {
    budgetLocksByFy: { "2026-04": { locked: true } },
    salarySyncByFy: { "2027-04": { enabled: true } },
  };

  assert.throws(
    () =>
      assertBudgetFyEditableFromRollups({
        rollups,
        ymLookups,
        fyStartYm: "2026-04",
        touchesSalariesOrDividends: false,
      }),
    (err) => err?.statusCode === 409
  );

  assert.throws(
    () =>
      assertBudgetFyEditableFromRollups({
        rollups,
        ymLookups,
        fyStartYm: "2027-04",
        touchesSalariesOrDividends: true,
      }),
    (err) => err?.statusCode === 409
  );

  // Unlocked FY2 expenses remain editable when only salary alignment is active
  const okFy2Exp = assertBudgetFyEditableFromRollups({
    rollups,
    ymLookups,
    fyStartYm: "2027-04",
    touchesSalariesOrDividends: false,
  });
  assert.equal(okFy2Exp, "2027-04");

  // Unlocked FY3 salaries & expenses remain fully editable
  const okFy3Sal = assertBudgetFyEditableFromRollups({
    rollups,
    ymLookups,
    colIdx: 36,
    touchesSalariesOrDividends: true,
  });
  assert.equal(okFy3Sal, "2028-04");
});

test("Cat144-4: Bidirectional salary increase mapping converts FTE <-> equiv cleanly across Live and Budget", () => {
  const liveEmp = { id: "live-1", sheet_row_num: 4, employee_name: "Bob", fte: 0.8 };
  const budEmp = { id: "bud-1", sheet_row_num: 58, name: "Bob", fte: 0.8 };

  // Live -> Non-parity Budget multiplies fixed/target_salary by FTE (e.g. £50,000 * 0.8 = £40,000)
  const { mapped: toBud } = mapSalaryIncreaseRulesToEmployees({
    rules: [
      { id: "r1", scope: "employee", employeeId: "live-1", adjustmentType: "target_salary", value: 50000, effectiveDate: "01/07/2026" },
      { id: "r2", scope: "all", adjustmentType: "pct", value: 5, excludedEmployeeIds: ["live-1"], effectiveDate: "01/07/2026" },
    ],
    targetFyStartYm: "2026-04",
    sourceEmployeesById: new Map([["live-1", liveEmp]]),
    targetEmployees: [budEmp],
    convertFteToEquiv: true,
  });
  assert.equal(toBud.length, 2);
  assert.equal(toBud[0].employeeId, "bud-1");
  assert.equal(toBud[0].value, 40000);
  assert.deepEqual(toBud[1].excludedEmployeeIds, ["bud-1"]);

  // Non-parity Budget -> Live divides fixed/target_salary back by FTE (£40,000 / 0.8 = £50,000)
  const { mapped: toLive } = mapSalaryIncreaseRulesToEmployees({
    rules: [toBud[0]],
    targetFyStartYm: "",
    sourceEmployeesById: new Map([["bud-1", budEmp]]),
    targetEmployees: [liveEmp],
    convertEquivToFte: true,
  });
  assert.equal(toLive.length, 1);
  assert.equal(toLive[0].employeeId, "live-1");
  assert.equal(toLive[0].value, 50000);
});

test("Cat144-5: Portal Budget payload stamps Approved flags and Restricted sanitization hides frozenConfig & sync state", () => {
  const fyCal = computeFyCalendar("2026-04-01", { fyCount: 3 });
  const tki = {
    revenue_or_income_mode: "Revenue",
    direct_costs_mode: "Contractors",
    use_gross_profit_method: "Yes",
    start_date_serial: utcYmdToSerial(2026, 4, 1),
  };
  const budModel = computeBudgetModel({ budgetItems: [], tenantKeyInfo: tki, fyCalendar: fyCal });
  const portalBud = buildPortalBudgetPayloadFromSeries({
    series: {
      fyCalendar: fyCal,
      fyCount: 3,
      bridgeOffsetYears: 0,
      tenantKeyInfo: tki,
      scopes: {
        budget: { rowsByKey: budModel.rows, labelsByKey: Object.create(null), fyTotalsByFy: budModel.fyTotals },
        performance: { rowsByKey: Object.create(null), labelsByKey: Object.create(null), fyTotalsByFy: [{}, {}, {}] },
      },
    },
    budgetItems: [],
    budgetLocksByFy: {
      "2026-04": { locked: true, lockedAt: "2026-05-02T09:00:00.000Z", frozenConfig: { profitSharePct: 0.2 } },
      "2027-04": { locked: false },
    },
  });
  assert.equal(portalBud.years[0].isApproved, true);
  assert.equal(portalBud.years[0].approvedAt, "2026-05-02T09:00:00.000Z");
  assert.deepEqual(portalBud.approvedByFy, [true, false, false]);

  const sampleViewPayload = {
    tab: "budget",
    matrix: [],
    salaryIncreaseRules: [],
    temporaryAdjustments: [],
    plannedBonuses: [],
    budgetLocksByFy: {
      "2026-04": { locked: true, lockedAt: "2026-05-02T09:00:00.000Z", frozenConfig: { eaAmount: 5000 } },
    },
    salarySyncByFy: { "2027-04": { enabled: true } },
    budgetItemMetaByRow: {},
  };
  const restricted = sanitizeViewDataForUser(sampleViewPayload, { role: "Senior", isSenior: true, isAdmin: false });
  assert.equal("frozenConfig" in restricted.budgetLocksByFy["2026-04"], false);
  assert.equal(restricted.budgetLocksByFy["2026-04"].locked, true);
  assert.deepEqual(restricted.salarySyncByFy, {});

  const clientMgr = sanitizeViewDataForUser(sampleViewPayload, { role: "ClientManager", isAdmin: false });
  assert.equal(clientMgr.budgetLocksByFy["2026-04"].frozenConfig.eaAmount, 5000);
  assert.equal(clientMgr.salarySyncByFy["2027-04"].enabled, true);
});
