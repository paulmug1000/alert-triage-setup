import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import { computeFyCalendar } from "../../services/tenantKeyInfoService.js";
import { utcYmdToSerial } from "../../services/calcEngine/jobVectors.js";
import { computeBudgetModel } from "../../services/calcEngine/outgoingsCalc.js";
import { buildPortalBudgetPayloadFromSeries } from "../../services/metricSeriesService.js";
import { buildClientTaxObligationPeriods } from "../../services/taxBillsService.js";
import { mutateFYDataForScenarios } from "../../services/deepDiveHelper.js";
import { computeScenarioCashRunway } from "../../services/scenarioCashRunwayHelper.js";
import { computeBudgetCommissionSuggestionsByFy } from "../../utils/budgetCalcHelper.js";
import {
  redactPortalPayloadForUser,
  redactPortalPerformanceForUser,
} from "../../utils/helpers.js";
import {
  computeUkCorporationTaxAnnual,
  normalizeCorpTaxConfig,
  computeFyBelowOperatingProfit,
  computeMultiYearBelowOperatingProfit,
  redactBelowOperatingProfitForRestrictedUser,
  recomputeScenarioBelowOperatingProfit,
  buildCorpTaxDeepDiveData,
  buildUnifiedCorpTaxByFyFromSeries,
} from "../../utils/corpTaxCalcHelper.js";

resetOfflineHarness();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PMS_ROOT = path.resolve(__dirname, "../..");

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const sumArr = (arr = []) => round2(arr.reduce((s, v) => s + (Number(v) || 0), 0));

test("Cat130-1: UK Corporation Tax marginal relief tiers, associated companies & manual rate override", () => {
  // Small profits rate (<= £50k -> 19%)
  const small = computeUkCorporationTaxAnnual(50000);
  assert.equal(small.tax, 9500);
  assert.equal(round2(small.effectiveRate), 0.19);
  assert.equal(small.band, "small_profits");

  // Main rate (>= £250k -> 25%)
  const main = computeUkCorporationTaxAnnual(250000);
  assert.equal(main.tax, 62500);
  assert.equal(round2(main.effectiveRate), 0.25);
  assert.equal(main.band, "main_rate");

  // Marginal relief band: £150,000 -> £150k * 0.25 - (£100k * 3) / 200 = £37,500 - £1,500 = £36,000 (24.0%)
  const marginal = computeUkCorporationTaxAnnual(150000);
  assert.equal(marginal.tax, 36000);
  assert.equal(round2(marginal.effectiveRate), 0.24);
  assert.equal(marginal.band, "marginal_relief");

  // Associated companies = 1 divides £50k/£250k thresholds by 2 -> £25k/£125k (so £150k hits 25% main rate)
  const withAssoc = computeUkCorporationTaxAnnual(150000, { associatedCompaniesCount: 1 });
  assert.equal(withAssoc.lowerLimit, 25000);
  assert.equal(withAssoc.upperLimit, 125000);
  assert.equal(withAssoc.tax, 37500);
  assert.equal(round2(withAssoc.effectiveRate), 0.25);
  assert.equal(withAssoc.band, "main_rate");

  // Losses / zero taxable profit -> £0 & 0%
  const loss = computeUkCorporationTaxAnnual(-45000);
  assert.equal(loss.tax, 0);
  assert.equal(loss.effectiveRate, 0);
  assert.equal(loss.band, "loss_or_zero");

  // Manual rate override per-FY
  const cfg = normalizeCorpTaxConfig({
    defaultMode: "auto_uk",
    byFy: {
      "2026-04": { rateMode: "manual", manualRatePct: 21.5, associatedCompaniesCount: 2 },
    },
  });
  const bopManual = computeFyBelowOperatingProfit({
    fyStartYm: "2026-04",
    fyEndYm: "2027-03",
    revenueMonths: new Array(12).fill(20000),
    operatingProfitMonths: new Array(12).fill(10000),
    monthStatuses: new Array(12).fill("Budget"),
    corpTaxConfig: cfg,
  });
  assert.equal(bopManual.rateMode, "manual");
  assert.equal(round2(bopManual.effectiveRatePct), 21.5);
  assert.equal(bopManual.modelledTaxTotal, 25800); // 120,000 * 21.5%
  assert.equal(bopManual.postTaxProfitTotal, 94200);
});

test("Cat130-2: In-progress FY annualised-YTD anchor, £0 forecast-loss floor, Dividends add-back & prior-FY rate floor", () => {
  // 4 Actual months averaging £25k taxable (20k op profit + 5k dividends as salary) => YTD = £100k -> annualised £300k (>= 25% main rate!)
  // 8 Forecast months with unbooked -£40k op profit each (-£320k) dragging full-year taxable into a loss (-£220k).
  // Without annualised-YTD anchor & £0 forecast loss floor, FY tax would wrongly collapse to £0!
  const statuses = [
    "Actual", "Actual", "Actual", "Actual",
    "Forecast", "Forecast", "Forecast", "Forecast",
    "Forecast", "Forecast", "Forecast", "Forecast",
  ];
  const rev = new Array(12).fill(50000);
  const op = [20000, 20000, 20000, 20000, -40000, -40000, -40000, -40000, -40000, -40000, -40000, -40000];
  const div = [5000, 5000, 5000, 5000, 0, 0, 0, 0, 0, 0, 0, 0];

  const multi = computeMultiYearBelowOperatingProfit({
    isBudget: false,
    yearsInput: [
      {
        fyStartYm: "2026-04",
        fyEndYm: "2027-03",
        fyId: "fy1",
        revenueMonths: rev,
        operatingProfitMonths: op,
        dividendsAsSalaryMonths: div,
        monthStatuses: statuses,
      },
      {
        // Future FY with 0 Actuals & zero/loss forecast -> inherits 25% prior-FY floor rate, floored at £0 on loss months
        fyStartYm: "2027-04",
        fyEndYm: "2028-03",
        fyId: "fy2",
        revenueMonths: new Array(12).fill(30000),
        operatingProfitMonths: [10000, -20000, ...new Array(10).fill(0)],
        dividendsAsSalaryMonths: new Array(12).fill(0),
        monthStatuses: new Array(12).fill("Forecast"),
      },
    ],
  });

  const fy1 = multi[0];
  assert.equal(fy1.actualMonthsCount, 4);
  assert.equal(fy1.anchorTaxableProfit, 300000);
  assert.equal(fy1.rateBasis, "annualised_ytd");
  assert.equal(round2(fy1.effectiveRate), 0.25);

  // Months 0..3 taxable = £25k each -> £6,250 tax/mo = £25,000 YTD tax; forecast loss months 4..11 floored at £0
  for (let m = 0; m < 4; m++) {
    assert.equal(fy1.taxableProfitMonths[m], 25000);
    assert.equal(fy1.modelledTaxMonths[m], 6250);
    assert.equal(fy1.postTaxProfitMonths[m], 13750); // 20k op - 6,250 tax (dividends are add-back only, not deducted again)
  }
  for (let m = 4; m < 12; m++) {
    assert.equal(fy1.modelledTaxMonths[m], 0);
    assert.equal(fy1.postTaxProfitMonths[m], -40000);
  }
  assert.equal(fy1.modelledTaxTotal, 25000);
  assert.equal(sumArr(fy1.modelledTaxMonths), fy1.modelledTaxTotal);

  const fy2 = multi[1];
  assert.equal(fy2.rateBasis, "prior_fy_rate");
  assert.equal(round2(fy2.effectiveRate), 0.25);
  assert.equal(fy2.modelledTaxMonths[0], 2500); // profitable forecast month uses 25% floor
  assert.equal(fy2.modelledTaxMonths[1], 0); // loss-making forecast month floored at £0
});

test("Cat130-3: Confirmed actual CT bill bridge exposes both Modelled & Actual CT and bridges into buildClientTaxObligationPeriods", () => {
  const op = new Array(12).fill(10000); // 120k op profit
  const bop = computeFyBelowOperatingProfit({
    fyStartYm: "2026-04",
    fyEndYm: "2027-03",
    fyId: "fy1",
    revenueMonths: new Array(12).fill(30000),
    operatingProfitMonths: op,
    monthStatuses: new Array(12).fill("Actual"),
    confirmedActualBill: {
      actualAmount: 24500.05,
      status: "confirmed",
      reference: "CT600-26",
      periodKey: "ct_2026-04_2027-03",
    },
  });

  assert.equal(bop.hasActualBill, true);
  assert.equal(bop.actualTaxTotal, 24500.05);
  assert.equal(sumArr(bop.actualTaxMonths), 24500.05);
  assert.ok(bop.modelledTaxTotal > 20000);
  // Post-tax profit uses actual bill when confirmed
  assert.equal(bop.postTaxProfitTotal, round2(120000 - 24500.05));

  // Verify buildUnifiedCorpTaxByFyFromSeries + buildClientTaxObligationPeriods Transfers-mode set-aside pot bridge
  const fyCal = computeFyCalendar("2026-04-01", { fyCount: 3 });
  const totalMonths = fyCal.months.length;
  const r9 = new Array(totalMonths).fill(30000);
  const r30 = new Array(totalMonths).fill(10000);
  const r2 = new Array(totalMonths).fill("Actual");
  const series = {
    fyCalendar: fyCal,
    fyCount: 3,
    year0Yms: fyCal.months.slice(0, 12).map((m, i) => `2025-${String(((3 + i) % 12) + 1).padStart(2, "0")}`),
    tenantKeyInfo: {
      vat_quarters: "Dec-Feb, Mar-May, Jun-Aug, Sep-Nov",
      vat_payment_scheme: "Accrual",
      tax_payment_method: "Transfers",
      corp_tax_rate_fy1: 0.25,
      corp_tax_rate_fy2: 0.25,
      corp_tax_rate_fy3: 0.25,
      key_info_extra: { corpTaxConfig: { defaultMode: "auto_uk" } },
    },
    outgoingsResult: { R118: new Array(totalMonths).fill(0) },
    scopes: {
      year0: { rowsByKey: { R9: new Array(12).fill(0), R30: new Array(12).fill(0), R37: new Array(12).fill(0), R38: new Array(12).fill(0) } },
      dashboard: { rowsByKey: { R2: r2, R9: r9, R30: r30, R37: new Array(totalMonths).fill(0), R38: new Array(totalMonths).fill(0) } },
      performance: { rowsByKey: {} },
    },
  };

  const unified = buildUnifiedCorpTaxByFyFromSeries({ series });
  assert.ok(unified.byKey["2026-04"]);

  const perfValues = Array.from({ length: 70 }, () => new Array(50).fill(0));
  for (let m = 0; m < 12; m++) {
    perfValues[62][6 + m] = 1500; // Row 63 Transfers monthly set-aside override (£1,500/mo = £18,000)
    perfValues[65][6 + m] = 1800; // Legacy modelled CT row
  }
  perfValues[62][19] = 18000; // FY1 Total col (19) read by readStmtFyTotal
  perfValues[65][19] = 21600;
  const periods = buildClientTaxObligationPeriods({
    fyCalendar: fyCal,
    bridgeFyCalendar: fyCal,
    tenantKeyInfo: series.tenantKeyInfo,
    vatValues: Array.from({ length: 40 }, () => new Array(50).fill(0)),
    perfValues,
    cashValues: Array.from({ length: 76 }, () => new Array(50).fill(0)),
    unifiedCorpTaxByFy: unified.byKey,
    taxBills: [
      {
        id: "bill_ct_1",
        tax_type: "corp_tax",
        period_key: "2026-04..2027-03",
        period_start_ym: "2026-04",
        period_end_ym: "2027-03",
        actual_amount: 24500.05,
        status: "confirmed",
        payment_schedule: [{ id: "inst_1", payment_ym: "2028-01", amount: 24500.05 }],
      },
    ],
  });

  const fy1Ct = periods.corpTaxBills.find((p) => p.periodKey === "2026-04..2027-03");
  assert.ok(fy1Ct);
  assert.equal(fy1Ct.modelledAmount, unified.byKey["2026-04"].modelledTaxTotal);
  assert.equal(fy1Ct.transfersSetAside, 18000);
  assert.equal(fy1Ct.potVariance, round2(24500.05 - 18000));
});

test("Cat130-4: Budget nonOperatingByFy + corpTaxConfig propagate into computeBudgetModel and buildPortalBudgetPayloadFromSeries", () => {
  const fyCal = computeFyCalendar("2026-04-01", { fyCount: 3 });
  const totalMonths = fyCal.months.length;
  const revMonths = {};
  for (let m = 0; m < 12; m++) revMonths[fyCal.months[m].ym] = 25000;

  const nonOperatingByFy = {
    "2026-04": {
      enabled: true,
      nonOpIncomeMonths: [2000, ...new Array(11).fill(0)],
      nonOpExpenseMonths: [500, ...new Array(11).fill(0)],
    },
  };
  const corpTaxConfig = {
    defaultMode: "manual",
    byFy: {
      "2026-04": { rateMode: "manual", manualRatePct: 20, associatedCompaniesCount: 0 },
    },
  };
  const budgetItems = [
    { id: "rev5", section: "revenue", sheet_row_num: 5, name: "Confirmed revenue", monthly_ym_values: revMonths },
    { id: "exp149", section: "expense", sheet_row_num: 149, name: "Rent", delivery_pct: 0, fy_start_ym: "2026-04", monthly_ym_values: { [fyCal.months[0].ym]: 5000 } },
  ];

  const tki = {
    revenue_or_income_mode: "Revenue",
    direct_costs_mode: "Contractors",
    use_gross_profit_method: "Yes",
    start_date_serial: utcYmdToSerial(2026, 4, 1),
    currency_symbol: "£",
    thousands_separator: ",",
    key_info_extra: { corpTaxConfig },
  };

  const budModel = computeBudgetModel({
    budgetItems,
    tenantKeyInfo: tki,
    fyCalendar: fyCal,
    nonOperatingByFy,
    corpTaxConfig,
  });

  const bopFy1 = budModel.belowOperatingProfitByFy[0];
  assert.ok(bopFy1);
  assert.equal(bopFy1.hasNonOpIncome, true);
  assert.equal(bopFy1.hasNonOpExpense, true);
  assert.equal(bopFy1.nonOpIncomeTotal, 2000);
  assert.equal(bopFy1.nonOpExpenseTotal, 500);
  assert.equal(bopFy1.operatingProfitTotal, 295000);
  // Taxable = 295,000 + 2,000 - 500 = 296,500 at 20% = 59,300
  assert.equal(bopFy1.taxableProfitTotal, 296500);
  assert.equal(bopFy1.modelledTaxTotal, 59300);
  assert.equal(bopFy1.postTaxProfitTotal, 237200);

  const series = {
    fyCalendar: fyCal,
    fyCount: 3,
    bridgeOffsetYears: 0,
    tenantKeyInfo: tki,
    scopes: {
      budget: {
        rowsByKey: budModel.rows,
        labelsByKey: Object.create(null),
        fyTotalsByFy: budModel.fyTotals,
      },
      performance: {
        rowsByKey: Object.create(null),
        labelsByKey: Object.create(null),
        fyTotalsByFy: Array.from({ length: 3 }, () => ({})),
      },
    },
  };
  const portalBud = buildPortalBudgetPayloadFromSeries({
    series,
    budgetItems,
    nonOperatingByFy,
  });
  assert.ok(Array.isArray(portalBud.belowOperatingProfitByYear));
  assert.equal(portalBud.belowOperatingProfitByYear[0].modelledTaxTotal, 59300);
  assert.equal(portalBud.belowOperatingProfitByYear[0].postTaxProfitTotal, 237200);
});

test("Cat130-5: Senior (Restricted) dividend redaction & live Scenario belowOperatingProfit recalculation", () => {
  const baseBop = computeFyBelowOperatingProfit({
    fyStartYm: "2026-04",
    fyEndYm: "2027-03",
    fyId: "fy1",
    revenueMonths: new Array(12).fill(40000),
    operatingProfitMonths: new Array(12).fill(10000),
    dividendsAsSalaryMonths: new Array(12).fill(3000),
    nonOpIncomeMonths: [1000, ...new Array(11).fill(0)],
    monthStatuses: new Array(12).fill("Forecast"),
  });

  // Direct helper redaction removes dividend & taxable profit vectors while keeping tax & post-tax profit
  const redactedBop = redactBelowOperatingProfitForRestrictedUser(baseBop);
  assert.equal(redactedBop.dividendsRedacted, true);
  assert.equal(redactedBop.dividendsAsSalaryMonths, null);
  assert.equal(redactedBop.dividendsAsSalaryTotal, null);
  assert.equal(redactedBop.taxableProfitMonths, null);
  assert.equal(redactedBop.taxableProfitTotal, null);
  assert.equal(redactedBop.modelledTaxTotal, baseBop.modelledTaxTotal);
  assert.equal(redactedBop.postTaxProfitTotal, baseBop.postTaxProfitTotal);
  // Original cached object must NOT be mutated
  assert.equal(Array.isArray(baseBop.dividendsAsSalaryMonths), true);
  assert.equal(baseBop.dividendsAsSalaryTotal, 36000);

  // Popover hides dividends & taxable profit with "—" for restricted users
  const restrictedDd = buildCorpTaxDeepDiveData({
    bop: redactedBop,
    monthIndex: -1,
    periodLabel: "FY27 total",
    taxKind: "modelled",
    isRestricted: true,
  });
  const taxProfitLine = restrictedDd.items.find((it) => it.name === "Taxable profit");
  assert.equal(taxProfitLine?.amount, "—");

  // Portal payload & performance redaction wrappers preserve cache immutability & redact nested BOP
  const seniorUser = { isAdmin: false, role: "Senior", isRestrictedSenior: true };
  const perfRedacted = redactPortalPerformanceForUser(
    { years: [{ fyLabel: "FY27", rows: [{ label: "Operating profit", monthlyValues: ["£10,000"], monthlyMath: [10000], totalVal: "£120,000", totalMath: 120000 }], belowOperatingProfit: baseBop }] },
    seniorUser
  );
  assert.equal(perfRedacted.years[0].belowOperatingProfit.dividendsRedacted, true);
  assert.equal(perfRedacted.years[0].belowOperatingProfit.taxableProfitTotal, null);
  assert.equal(perfRedacted.years[0].belowOperatingProfit.postTaxProfitTotal, baseBop.postTaxProfitTotal);

  const homeRedacted = redactPortalPayloadForUser(
    { currMonth: { rows: [], belowOperatingProfit: { ...baseBop, dividendsAsSalary: 3000, taxableProfit: 14000, hasDividendAdjustment: true } } },
    seniorUser
  );
  assert.equal(homeRedacted.currMonth.belowOperatingProfit.dividendsAsSalary, null);
  assert.equal(homeRedacted.currMonth.belowOperatingProfit.taxableProfit, null);

  // Restricted scenario recalculation preserves redaction and reacts to operating profit delta
  const scenBopRestricted = recomputeScenarioBelowOperatingProfit(redactedBop, {
    revenueMonths: new Array(12).fill(50000),
    operatingProfitMonths: new Array(12).fill(20000),
  });
  assert.equal(scenBopRestricted.dividendsRedacted, true);
  assert.equal(scenBopRestricted.taxableProfitMonths, null);
  assert.ok(scenBopRestricted.modelledTaxTotal > redactedBop.modelledTaxTotal);
  assert.ok(scenBopRestricted.postTaxProfitTotal > redactedBop.postTaxProfitTotal);

  // Unrestricted mutateFYDataForScenarios attaches live belowOperatingProfit
  const hdrMonths = ["Apr 26", "May 26", "Jun 26", "Jul 26", "Aug 26", "Sep 26", "Oct 26", "Nov 26", "Dec 26", "Jan 27", "Feb 27", "Mar 27"];
  const mkRow = (label, v) => ({ label, monthlyValues: new Array(12).fill(String(v)), monthlyMath: new Array(12).fill(v), totalVal: String(v * 12), totalMath: v * 12 });
  const scenRows = Array.from({ length: 34 }, (_, idx) => ({ label: `Row ${idx}`, monthlyValues: new Array(12).fill("0"), monthlyMath: new Array(12).fill(0), totalVal: "0", totalMath: 0 }));
  scenRows[3] = mkRow("Confirmed revenue", 40000);
  scenRows[4] = mkRow("Pipeline revenue", 0);
  scenRows[5] = mkRow("New business to find revenue", 0);
  scenRows[8] = mkRow("Total revenue", 40000);
  scenRows[11] = mkRow("Staff costs - delivery", 10000);
  scenRows[13] = mkRow("Other expenses - delivery", 5000);
  scenRows[15] = mkRow("Total costs of sale", 15000);
  scenRows[17] = mkRow("Gross profit", 25000);
  scenRows[22] = mkRow("Staff costs - non-delivery", 10000);
  scenRows[23] = mkRow("Other expenses - non-delivery", 5000);
  scenRows[25] = mkRow("Total overheads", 15000);
  scenRows[29] = mkRow("Operating profit", 10000);
  const scenYr = {
    fyLabel: "FY27",
    headerMonths: hdrMonths,
    statusValues: new Array(12).fill("Forecast"),
    belowOperatingProfit: baseBop,
    rows: scenRows,
  };
  const mutated = mutateFYDataForScenarios(scenYr, {
    confirmedJobs: new Set(),
    disabledJobs: new Set(),
    adjs: {
      rev: [10000, ...new Array(11).fill(0)],
      delStaff: new Array(12).fill(0),
      delExp: new Array(12).fill(0),
      nonDelStaff: new Array(12).fill(0),
      nonDelExp: new Array(12).fill(0),
      nbChecked: new Array(12).fill(true),
    },
    jobs: [],
    mode: "Revenue",
  });
  assert.ok(mutated.belowOperatingProfit);
  assert.equal(mutated.belowOperatingProfit.operatingProfitTotal, 130000);
  assert.ok(mutated.belowOperatingProfit.modelledTaxTotal > baseBop.modelledTaxTotal);
});

test("Cat130-6: Static UI contracts verify collapsed-by-default toggle across all 7 views, BudgetNonOperatingSection & VATView CT card", () => {
  const sevenViews = [
    "components/BudgetView.jsx",
    "components/portal/MonthView.jsx",
    "components/portal/PerformanceYTDView.jsx",
    "components/portal/PerformanceFYView.jsx",
    "components/portal/ScenariosView.jsx",
    "components/portal/BudgetView.jsx",
    "components/portal/BudgetVarianceView.jsx",
  ];
  for (const rel of sevenViews) {
    const src = rel === "components/portal/BudgetView.jsx"
      ? fs.readFileSync(path.join(PMS_ROOT, rel), "utf8") + "\n" + fs.readFileSync(path.join(PMS_ROOT, "components/BudgetView.jsx"), "utf8")
      : fs.readFileSync(path.join(PMS_ROOT, rel), "utf8");
    assert.ok(src.includes("BelowOperatingProfitToggle"), `${rel} must import & render BelowOperatingProfitToggle`);
    assert.match(src, /const \[showBelowOpProfit,\s*setShowBelowOpProfit\]\s*=\s*useState\(false\)/, `${rel} must collapse Below operating profit by default`);
  }

  const pmaBudSrc = (fs.readFileSync(path.join(process.cwd(), "components/BudgetView.jsx"), "utf8") + "\n" + fs.readFileSync(path.join(process.cwd(), "components/budget/BudgetLowerSectionsAndModals.jsx"), "utf8") + "\n" + fs.readFileSync(path.join(process.cwd(), "components/budget/BudgetEditableCells.jsx"), "utf8"));
  assert.ok(pmaBudSrc.includes("BudgetNonOperatingSection"), "PMA BudgetView must wire BudgetNonOperatingSection");

  const vatSrc = fs.readFileSync(path.join(PMS_ROOT, "components/VATView.jsx"), "utf8");
  assert.ok(vatSrc.includes("renderUnifiedCorpTaxCard"), "VATView must include unified Corporation Tax card");
  assert.ok(vatSrc.includes("isTransfersMode"), "VATView must preserve separate Transfers set-aside override");
  assert.ok(vatSrc.includes("setShowAllVatBillFys(false)"), "VATView must reset showAllVatBillFys on client switch");
});

test("Cat130-7: Home Page (MonthView) and Scenario Planner (ScenariosView) place BelowOperatingProfitToggle directly beneath their P&L tables", () => {
  const monthSrc = fs.readFileSync(path.join(PMS_ROOT, "components/portal/MonthView.jsx"), "utf8");
  const monthWrapIdx = monthSrc.indexOf('className="month-table-wrapper"');
  const monthTableCloseIdx = monthSrc.indexOf("</table>", monthWrapIdx);
  const monthToggleIdx = monthSrc.indexOf("<BelowOperatingProfitToggle", monthTableCloseIdx);
  const monthRightColIdx = monthSrc.indexOf('className="home-col-right"', monthTableCloseIdx);
  assert.ok(monthWrapIdx !== -1 && monthTableCloseIdx !== -1 && monthToggleIdx !== -1 && monthRightColIdx !== -1);
  // Two closing </div>s end `.month-table-wrapper` and `.home-table-container` right before `.home-col-right`
  const betweenToggleAndRightCol = monthSrc.slice(monthToggleIdx, monthRightColIdx);
  assert.match(betweenToggleAndRightCol, /<\/div>\s*<\/div>\s*<\/div>/, "MonthView toggle must sit inside .month-table-wrapper beneath </table>");
  assert.ok(monthSrc.includes('className="month-bop-toggle-anchor"'), "MonthView toggle must use month-bop-toggle-anchor to avoid stretching table height");
  assert.match(
    monthSrc,
    /\.month-bop-toggle-anchor\s*\{\s*position:\s*absolute;\s*top:\s*100%;/,
    "Desktop MonthView must anchor the + toggle cleanly outside layout flow below the table"
  );
  assert.match(
    monthSrc,
    /\.month-bop-toggle-anchor\s*\{\s*position:\s*static\s*!important;/,
    "Stacked mobile MonthView must keep + toggle in normal flow above At a glance"
  );
  assert.ok(monthSrc.includes('className="month-bop-tbody"'), "MonthView must isolate expanded below-operating-profit rows in .month-bop-tbody");
  assert.ok(monthSrc.includes("--home-right-locked-h"), "MonthView must lock right column height when below-operating-profit rows expand");
  assert.ok(monthSrc.includes('.home-col-right[data-bop-expanded="true"]'), "Expanded MonthView right column must not stretch vertically beyond collapsed table height");

  const scenSrc = fs.readFileSync(path.join(PMS_ROOT, "components/portal/ScenariosView.jsx"), "utf8");
  const scenToggleIdx = scenSrc.indexOf("<BelowOperatingProfitToggle");
  const scenAdjDividerIdx = scenSrc.indexOf("Scenario adjustments", scenSrc.indexOf("scenarios-main-table"));
  assert.ok(scenToggleIdx !== -1 && scenAdjDividerIdx !== -1);
  assert.ok(scenToggleIdx < scenAdjDividerIdx, "ScenariosView toggle must render inside the P&L rows above Scenario adjustments");
});

test("Cat130-8: Scenario Planning preserves penny-exact math & wires unified UK CT + confirmed bill lock into Cash Runway Month-9 settlement", () => {
  const hdrMonths = ["Apr 26", "May 26", "Jun 26", "Jul 26", "Aug 26", "Sep 26", "Oct 26", "Nov 26", "Dec 26", "Jan 27", "Feb 27", "Mar 27"];
  const hdrMonthsY2 = ["Apr 27", "May 27", "Jun 27", "Jul 27", "Aug 27", "Sep 27", "Oct 27", "Nov 27", "Dec 27", "Jan 28", "Feb 28", "Mar 28"];
  const mkRowFrac = (label, vFrac) => ({
    label,
    monthlyValues: new Array(12).fill(`£${Math.round(vFrac).toLocaleString("en-GB")}`),
    monthlyMath: new Array(12).fill(vFrac),
    totalVal: `£${Math.round(vFrac * 12).toLocaleString("en-GB")}`,
    totalMath: vFrac * 12,
  });

  // Base OP = 12 * 10,345.67 = 124,148.04 (inside UK marginal relief band 50k..250k)
  const baseRevArr = new Array(12).fill(30000);
  const baseOpArr = new Array(12).fill(10345.67);
  const baseBop = computeFyBelowOperatingProfit({
    fyStartYm: "2026-04",
    fyEndYm: "2027-03",
    fyId: "fy1",
    revenueMonths: baseRevArr,
    operatingProfitMonths: baseOpArr,
    dividendsAsSalaryMonths: new Array(12).fill(1000),
    nonOpIncomeMonths: [500, ...new Array(11).fill(0)],
    monthStatuses: new Array(12).fill("Forecast"),
  });

  const baseRows = Array.from({ length: 34 }, (_, idx) => ({
    label: `Row ${idx}`,
    monthlyValues: new Array(12).fill("£0"),
    monthlyMath: new Array(12).fill(0),
    totalVal: "£0",
    totalMath: 0,
  }));
  baseRows[3] = mkRowFrac("Confirmed revenue", 30000);
  baseRows[4] = mkRowFrac("Pipeline revenue", 0);
  baseRows[5] = mkRowFrac("New business to find revenue", 0);
  baseRows[8] = mkRowFrac("Total revenue", 30000);
  baseRows[11] = mkRowFrac("Staff costs - delivery", 10000);
  baseRows[13] = mkRowFrac("Other expenses - delivery", 4000);
  baseRows[15] = mkRowFrac("Total costs of sale", 14000);
  baseRows[17] = mkRowFrac("Gross profit", 16000);
  baseRows[22] = mkRowFrac("Staff costs - non-delivery", 4000);
  baseRows[23] = mkRowFrac("Other expenses - non-delivery", 1654.33);
  baseRows[25] = mkRowFrac("Total overheads", 5654.33);
  baseRows[29] = mkRowFrac("Operating profit", 10345.67);

  const y1 = {
    id: "year1",
    fyLabel: "FY27",
    headerMonths: hdrMonths,
    statusValues: new Array(12).fill("Forecast"),
    belowOperatingProfit: baseBop,
    rows: baseRows,
  };
  const y2 = {
    id: "year2",
    fyLabel: "FY28",
    headerMonths: hdrMonthsY2,
    statusValues: new Array(12).fill("Forecast"),
    belowOperatingProfit: computeFyBelowOperatingProfit({
      fyStartYm: "2027-04",
      fyEndYm: "2028-03",
      fyId: "fy2",
      revenueMonths: baseRevArr,
      operatingProfitMonths: baseOpArr,
      monthStatuses: new Array(12).fill("Forecast"),
    }),
    rows: JSON.parse(JSON.stringify(baseRows)),
  };

  // Zero-delta baseline scenario must keep exact fractional penny totals without £1 rounding drift
  const zeroMutY1 = mutateFYDataForScenarios(y1, {
    confirmedJobs: new Set(),
    disabledJobs: new Set(),
    adjs: {
      rev: new Array(12).fill(0),
      delStaff: new Array(12).fill(0),
      delExp: new Array(12).fill(0),
      nonDelStaff: new Array(12).fill(0),
      nonDelExp: new Array(12).fill(0),
      nbChecked: new Array(12).fill(true),
    },
    jobs: [],
    mode: "Revenue",
  });
  assert.equal(zeroMutY1.belowOperatingProfit.operatingProfitTotal, baseBop.operatingProfitTotal);
  assert.equal(zeroMutY1.belowOperatingProfit.modelledTaxTotal, baseBop.modelledTaxTotal);

  // Add +£10,000 revenue in month 0 -> UK marginal relief band jumps CT delta correctly in Cash Runway Month 9 (idx 20)
  const mutY1 = mutateFYDataForScenarios(y1, {
    confirmedJobs: new Set(),
    disabledJobs: new Set(),
    adjs: {
      rev: [10000, ...new Array(11).fill(0)],
      delStaff: new Array(12).fill(0),
      delExp: new Array(12).fill(0),
      nonDelStaff: new Array(12).fill(0),
      nonDelExp: new Array(12).fill(0),
      nbChecked: new Array(12).fill(true),
    },
    jobs: [],
    mode: "Revenue",
  });
  const expectedCtDelta = mutY1.belowOperatingProfit.modelledTaxTotal - baseBop.modelledTaxTotal;
  // +£10k inside the 26.5% UK marginal relief band yields ~£2,650 incremental tax
  assert.ok(expectedCtDelta >= 2600 && expectedCtDelta <= 2700, `Expected ~£2,650 marginal CT delta, got ${expectedCtDelta}`);

  const runway = computeScenarioCashRunway({
    years: [y1, y2],
    mutatedYearsByIdx: { 0: mutY1, 1: y2 },
    cashData: { allMonths: [...hdrMonths, ...hdrMonthsY2], excludingPipeline: [] },
    keyData: { taxMeta: { vatRate: 0.2, corpTaxRate: 0.19, corpTaxPaymentMonthOffset: 9 } },
  });
  // Without unified BOP wiring, flat 19% would have produced £1,900; unified BOP marginal band yields ~£2,650!
  assert.equal(runway.months[20].corpTaxCashDelta, -Math.round(expectedCtDelta));

  // If FY27 has a confirmed actual CT bill on PMA Taxes, Month-9 Cash settlement is locked (ctDelta = 0)
  const lockedY1 = {
    ...y1,
    belowOperatingProfit: { ...baseBop, hasActualBill: true, actualBill: { actualAmount: 30000 }, actualTaxTotal: 30000 },
  };
  const runwayLocked = computeScenarioCashRunway({
    years: [lockedY1, y2],
    mutatedYearsByIdx: { 0: mutY1, 1: y2 },
    cashData: { allMonths: [...hdrMonths, ...hdrMonthsY2], excludingPipeline: [] },
    keyData: { taxMeta: { vatRate: 0.2, corpTaxRate: 0.25, corpTaxPaymentMonthOffset: 9 } },
  });
  assert.equal(runwayLocked.months[20].corpTaxCashDelta, 0);
});

test("Cat130-9: Budget Commission Modeller suggests rates from previous-FY actuals (instalments & Outgoings fallback)", () => {
  const fyStartYms = ["2026-04", "2027-04", "2028-04"];
  const fyLabels = ["FY27", "FY28", "FY29"];
  const y0Rev = new Array(12).fill(50000); // £600,000 FY26 actual revenue

  // Scenario A: Confirmed instalments (employee 10% on £200k + external 10% on £100k = £30k base commission on £600k rev = 5% effective, 50% commissioned @ 10%, 66.7% emp)
  const suggestions = computeBudgetCommissionSuggestionsByFy({
    fyStartYms,
    fyLabels,
    year0Label: "FY26",
    year0RevenueMonths: y0Rev,
    dashRevenueByFy: [new Array(12).fill(60000), new Array(12).fill(70000), new Array(12).fill(80000)],
    dashStatusByFy: [
      ["Actual", "Actual", "Actual", ...new Array(9).fill("Forecast")],
      new Array(12).fill("Forecast"),
      new Array(12).fill("Forecast"),
    ],
    confirmedAgreements: [
      { id: "agr1", job_id: "j1", tab_type: "confirmed", payee_type: "employee", calc_basis: "pct_fee_revenue", rate_pct: 10 },
      { id: "agr2", job_id: "j2", tab_type: "confirmed", payee_type: "contractor", calc_basis: "pct_fee_revenue", rate_pct: 10 },
    ],
    confirmedInstalments: [
      { id: "i1", commission_id: "agr1", job_id: "j1", status: "paid", scheduled_ym: "2025-05", effective_amount: 20000 },
      { id: "i2", commission_id: "agr2", job_id: "j2", status: "paid", scheduled_ym: "2025-06", effective_amount: 10000 },
      // Current FY27 YTD (3 actual months = £180k actual rev, £9k commission = 5%)
      { id: "i3", commission_id: "agr1", job_id: "j3", status: "paid", scheduled_ym: "2026-04", effective_amount: 9000 },
    ],
  });

  const fy27Sug = suggestions["2026-04"];
  assert.ok(fy27Sug?.hasCommissionActuals);
  assert.equal(fy27Sug.fyLabel, "FY26");
  assert.equal(fy27Sug.actualMonthsCount, 12);
  assert.equal(fy27Sug.actualRevenueTotal, 600000);
  assert.equal(fy27Sug.totalBaseCommission, 30000);
  assert.equal(fy27Sug.effectivePctOfRevenue, 5);
  assert.equal(fy27Sug.commissionRatePct, 10);
  assert.equal(fy27Sug.pctRevenueWithCommission, 50);
  assert.equal(fy27Sug.employeeSharePct, 66.7);

  // FY28 inherits from FY27's 3 closed YTD actual months (£9k / £180k = 5% effective)
  const fy28Sug = suggestions["2027-04"];
  assert.equal(fy28Sug.fyLabel, "FY27");
  assert.equal(fy28Sug.actualMonthsCount, 3);
  assert.equal(fy28Sug.actualRevenueTotal, 180000);
  assert.equal(fy28Sug.effectivePctOfRevenue, 5);
  assert.equal(fy28Sug.sourceKind, "prev_fy_ytd");

  // FY29's immediate prior FY (FY28) has 0 actual months -> walks back to latest actual FY (FY27 YTD)
  const fy29Sug = suggestions["2028-04"];
  assert.equal(fy29Sug.sourceKind, "latest_actual_fy");
  assert.equal(fy29Sug.fyLabel, "FY27");

  // Scenario B: No instalments recorded, falls back to Outgoings commission expense rows & backs out 15% ER NIC + 3% pension (1.18x) on Employee commissions
  const fallbackSug = computeBudgetCommissionSuggestionsByFy({
    fyStartYms,
    fyLabels,
    year0Label: "FY26",
    year0RevenueMonths: y0Rev,
    outgoingItems: [
      {
        id: "exp_emp",
        section: "expense",
        sheet_row_num: 205,
        name: "Employee commissions (delivery)",
        delivery_pct: 1,
        monthly_ym_amounts: { "2025-05": 11800 }, // 11,800 / 1.18 = 10,000 base commission
      },
      {
        id: "exp_ext",
        section: "expense",
        sheet_row_num: 206,
        name: "Commissions",
        delivery_pct: 0,
        monthly_ym_amounts: { "2025-06": 2000 }, // £2,000 external base
      },
    ],
  });
  const fb27 = fallbackSug["2026-04"];
  assert.ok(fb27?.hasCommissionActuals);
  assert.equal(fb27.usedFallbackOutgoings, true);
  assert.equal(fb27.totalBaseCommission, 12000); // 10,000 + 2,000
  assert.equal(fb27.effectivePctOfRevenue, 2); // 12,000 / 600,000 = 2%
  assert.equal(fb27.employeeSharePct, 83.3); // 10,000 / 12,000
  assert.equal(fb27.deliveryPct, 85.5); // 11,800 / 13,800 = 85.5%
});
