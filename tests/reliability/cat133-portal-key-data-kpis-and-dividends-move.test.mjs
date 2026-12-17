import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { resetOfflineHarness } from "./helpers/offline-harness.mjs";

resetOfflineHarness();

const ROOT = process.cwd();
const readRel = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

const {
  hasAnyDividendsData,
  computeExpensesOverheadsKpis,
  computeSalariesAndDividendsKpis,
  computeNbToFindKpis,
} = await import("../../utils/portalKeyDataKpis.js");

const {
  VIEW_ALLOWED_PARAM_KEYS,
  normalizePortalViewSlug,
} = await import("../../utils/portalUrlState.js");

test("Cat133.1: computeExpensesOverheadsKpis excludes delivery & system rows, splits actuals vs forecast, and finds largest overhead category", () => {
  const monthYms = {
    1: [
      "2026-04", "2026-05", "2026-06", "2026-07", "2026-08", "2026-09",
      "2026-10", "2026-11", "2026-12", "2027-01", "2027-02", "2027-03",
    ],
  };
  const headers = {
    1: [
      "Apr 26", "May 26", "Jun 26", "Jul 26", "Aug 26", "Sep 26",
      "Oct 26", "Nov 26", "Dec 26", "Jan 27", "Feb 27", "Mar 27",
    ],
  };
  const reconciledMonths = {
    1: [
      true, true, true, true, true, true,
      true, true, true, false, false, false,
    ],
  };

  const makeMonthly = (val) => new Array(12).fill(val);
  const rentAllocs = makeMonthly(2000);
  rentAllocs[7] = 2000; // Nov 26
  rentAllocs[8] = 2500; // Dec 26
  rentAllocs[9] = 2200; // Jan 27

  const softwareAllocs = makeMonthly(500);
  softwareAllocs[8] = 600; // Dec 26

  const expenses = [
    {
      name: "Delivery Hosting",
      isDelivery: true,
      vat: "Yes",
      allocations: { 1: makeMonthly(10000) },
    },
    {
      name: "Recharged expenses recovery",
      isDelivery: false,
      isSystemRow: true,
      vat: "No",
      allocations: { 1: makeMonthly(5000) },
    },
    {
      name: "Office rent",
      isDelivery: false,
      vat: "No", // Exempt / No VAT
      allocations: { 1: rentAllocs },
    },
    {
      name: "Software & SaaS",
      isDelivery: false,
      vat: "Yes", // +20% VAT
      allocations: { 1: softwareAllocs },
    },
    {
      name: "Inactive Overhead",
      isDelivery: false,
      vat: "Yes",
      allocations: { 1: makeMonthly(0) },
    },
  ];

  const kpis = computeExpensesOverheadsKpis({
    expenses,
    monthYms,
    headers,
    reconciledMonths,
    selectedYear: 1,
    fyLabel: "FY27",
    vatRate: 0.2,
    todayYmd: "2026-12-17",
  });

  // This month (Dec 26, index 8, reconciled): 2500 (No VAT) + 600 (20% VAT -> 720) = 3100 net, 3220 gross
  // Prev month (Nov 26, index 7): 2000 + 500 = 2500 net -> delta +600 (+24%)
  assert.equal(kpis.thisMonth.inWindow, true);
  assert.equal(kpis.thisMonth.isReconciled, true);
  assert.equal(kpis.thisMonth.netAmount, 3100);
  assert.equal(kpis.thisMonth.grossAmount, 3220);
  assert.equal(kpis.thisMonth.activeCount, 2);
  assert.equal(kpis.thisMonth.deltaVsPrevNet, 600);
  assert.equal(kpis.thisMonth.deltaVsPrevPct, 24);

  // Next month (Jan 27, index 9): 2200 + 500 = 2700 net -> delta vs Dec -400 (-13%)
  assert.equal(kpis.nextMonth.inWindow, true);
  assert.equal(kpis.nextMonth.netAmount, 2700);
  assert.equal(kpis.nextMonth.grossAmount, 2800);
  assert.equal(kpis.nextMonth.activeCount, 2);
  assert.equal(kpis.nextMonth.deltaNet, -400);
  assert.equal(kpis.nextMonth.deltaPct, -13);

  // Selected FY overheads:
  // Office rent = 9*2000 + 2500 + 2200 + 2000*2? Wait: idx 0..6 = 7*2000=14000, idx 7=2000, idx 8=2500, idx 9=2200, idx 10..11=4000 => 24700
  // Software = 11*500 + 600 = 6100 net (7320 gross)
  // Total FY net = 30800, gross = 24700 + 7320 = 32020
  assert.equal(kpis.selectedFy.netAmount, 30800);
  assert.equal(kpis.selectedFy.grossAmount, 32020);
  assert.equal(kpis.selectedFy.activeCount, 2);
  // Reconciled actuals (idx 0..8): rent 8*2000 + 2500 = 18500; software 8*500 + 600 = 4600 => 23100
  // Forecast remaining (idx 9..11): rent 2200 + 2000 + 2000 = 6200; software 3*500 = 1500 => 7700
  assert.equal(kpis.selectedFy.actualsNet, 23100);
  assert.equal(kpis.selectedFy.forecastNet, 7700);

  // Largest overhead category: Office rent (24700 / 30800 = 80%)
  assert.equal(kpis.largestCategory.hasData, true);
  assert.equal(kpis.largestCategory.name, "Office rent");
  assert.equal(kpis.largestCategory.netAmount, 24700);
  assert.equal(kpis.largestCategory.sharePct, 80);
  assert.equal(kpis.largestCategory.activeCategoryCount, 2);
});

test("Cat133.2: hasAnyDividendsData detects empty vs populated dividends across FYs and ignores total rows", () => {
  assert.equal(hasAnyDividendsData(null), false);
  assert.equal(hasAnyDividendsData([]), false);
  assert.equal(
    hasAnyDividendsData([
      {
        name: "Dividends as salary",
        allocations: { 1: new Array(12).fill("£0"), 2: new Array(12).fill("£0") },
      },
      {
        name: "Dividends total",
        allocations: { 1: new Array(12).fill("£5,000") },
      },
    ]),
    false
  );
  assert.equal(
    hasAnyDividendsData([
      {
        name: "Dividends as salary",
        allocations: { 1: new Array(12).fill("£0"), 2: [0, 0, "£1,500"] },
      },
    ]),
    true
  );
});

test("Cat133.3: computeSalariesAndDividendsKpis fails closed for Senior (Restricted), uses employer cost, and folds in dividends", () => {
  const monthYms = {
    1: [
      "2026-04", "2026-05", "2026-06", "2026-07", "2026-08", "2026-09",
      "2026-10", "2026-11", "2026-12", "2027-01", "2027-02", "2027-03",
    ],
  };
  const headers = {
    1: [
      "Apr 26", "May 26", "Jun 26", "Jul 26", "Aug 26", "Sep 26",
      "Oct 26", "Nov 26", "Dec 26", "Jan 27", "Feb 27", "Mar 27",
    ],
  };

  const employees = [
    {
      name: "Alice Director",
      fteSalaryNum: 60000,
      fte: "1.00",
      startDate: "01-Jan-22",
      endDate: "",
      deliveryPct: "50%",
      isFormer: false,
    },
    {
      name: "Bob Delivery",
      fteSalaryNum: 40000,
      fte: "0.80",
      startDate: "01-May-24",
      endDate: "31-Jan-27", // upcoming leaver relative to 2026-12-17
      deliveryPct: "100%",
      isFormer: false,
    },
    {
      name: "Charlie Future",
      fteSalaryNum: 50000,
      fte: "1.00",
      startDate: "01-Feb-27", // future starter
      endDate: "",
      deliveryPct: "100%",
      isFormer: false,
    },
    {
      name: "Dana Former",
      fteSalaryNum: 35000,
      fte: "1.00",
      startDate: "01-Jan-20",
      endDate: "30-Jun-26",
      deliveryPct: "0%",
      isFormer: true,
    },
    {
      name: "Commission Pool",
      isSystemCommissionRow: true,
      fteSalaryNum: 12000,
      fte: "1.00",
      deliveryPct: "0%",
      isFormer: false,
    },
  ];

  // outgoingsMeta.salariesDel / salariesNonDel are 0-indexed by FY
  const salDel = new Array(12).fill(5000);
  const salNonDel = new Array(12).fill(3000);
  salDel[8] = 5200; // Dec 26
  salDel[9] = 5600; // Jan 27

  const outgoingsMeta = {
    salariesDel: [salDel],
    salariesNonDel: [salNonDel],
  };

  // dividends are 1-indexed by FY
  const divAllocs = new Array(12).fill(1000);
  divAllocs[8] = 2000; // Dec 26
  const dividends = [
    {
      name: "Dividends as salary",
      deliveryPct: "50%",
      allocations: { 1: divAllocs },
    },
  ];

  // Fail-closed for Senior (Restricted)
  assert.equal(
    computeSalariesAndDividendsKpis({
      employees,
      outgoingsMeta,
      dividends,
      monthYms,
      headers,
      selectedYear: 1,
      fyLabel: "FY27",
      todayYmd: "2026-12-17",
      isSeniorRestricted: true,
    }),
    null
  );

  const kpis = computeSalariesAndDividendsKpis({
    employees,
    outgoingsMeta,
    dividends,
    monthYms,
    headers,
    selectedYear: 1,
    fyLabel: "FY27",
    salaryIncreaseRuleCount: 2,
    tempAdjustmentCount: 1,
    todayYmd: "2026-12-17",
    isSeniorRestricted: false,
  });

  // Active team: Alice (1.0 FTE, 50% del) + Bob (0.8 FTE, 100% del) = 2 active, 1.8 FTE, 1.3 del FTE, 0.5 non-del FTE
  assert.equal(kpis.activeTeam.activeCount, 2);
  assert.equal(kpis.activeTeam.totalFte, 1.8);
  assert.equal(kpis.activeTeam.deliveryFte, 1.3);
  assert.equal(kpis.activeTeam.nonDeliveryFte, 0.5);
  assert.equal(kpis.activeTeam.upcomingStarterCount, 1);
  assert.equal(kpis.activeTeam.upcomingLeaverCount, 1);
  assert.equal(kpis.activeTeam.formerCount, 1);

  // Dec 26: sal = 5200 + 3000 = 8200, div = 2000 => 10200
  // Jan 27: sal = 5600 + 3000 = 8600, div = 1000 => 9600 (delta -600, -6%)
  assert.equal(kpis.thisMonth.inWindow, true);
  assert.equal(kpis.thisMonth.salariesTotal, 8200);
  assert.equal(kpis.thisMonth.dividendsTotal, 2000);
  assert.equal(kpis.thisMonth.total, 10200);
  assert.equal(kpis.thisMonth.nextMonthTotal, 9600);
  assert.equal(kpis.thisMonth.deltaToNext, -600);
  assert.equal(kpis.thisMonth.deltaToNextPct, -6);

  // Selected FY:
  // salDel = 10*5000 + 5200 + 5600 = 60800; salNonDel = 12*3000 = 36000 => salTotal = 96800
  // div = 11*1000 + 2000 = 13000 (50% del => 6500 del, 6500 non-del)
  // Total = 109800; del = 67300 (61%), non-del = 42500 (39%)
  assert.equal(kpis.selectedFy.salariesTotal, 96800);
  assert.equal(kpis.selectedFy.dividendsTotal, 13000);
  assert.equal(kpis.selectedFy.total, 109800);
  assert.equal(kpis.selectedFy.salaryIncreaseRuleCount, 2);
  assert.equal(kpis.selectedFy.tempAdjustmentCount, 1);
  assert.equal(kpis.deliverySplit.deliveryTotal, 67300);
  assert.equal(kpis.deliverySplit.nonDeliveryTotal, 42500);
  assert.equal(kpis.deliverySplit.deliverySharePct, 61);
  assert.equal(kpis.deliverySplit.nonDeliverySharePct, 39);
});

test("Cat133.4: computeNbToFindKpis computes total, remaining, share of FY plan (skipping Year 0), and peak month", () => {
  const nbData = {
    isRevenueMode: true,
    headers: {
      1: [
        "Apr 26", "May 26", "Jun 26", "Jul 26", "Aug 26", "Sep 26",
        "Oct 26", "Nov 26", "Dec 26", "Jan 27", "Feb 27", "Mar 27",
      ],
    },
    monthYms: {
      1: [
        "2026-04", "2026-05", "2026-06", "2026-07", "2026-08", "2026-09",
        "2026-10", "2026-11", "2026-12", "2027-01", "2027-02", "2027-03",
      ],
    },
    allocations: {
      1: [0, 0, 0, 0, 0, 0, 0, 0, 5000, 10000, 15000, 20000],
    },
    directCosts: {
      1: [0, 0, 0, 0, 0, 0, 0, 0, 1000, 2000, 3000, 4000],
    },
  };

  const performanceData = {
    years: [
      {
        id: "year0",
        yearIndex: 0,
        fyLabel: "Year 0",
        months: ["Apr 25"],
        rows: [{ label: "Total revenue", total: "£999,999" }],
      },
      {
        id: "year1",
        yearIndex: 1,
        fyLabel: "FY27",
        months: ["Apr 26", "May 26", "Mar 27"],
        rows: [
          { label: "Confirmed revenue", total: "£120,000" },
          { label: "Total revenue", total: "£250,000" },
        ],
      },
    ],
  };

  const kpis = computeNbToFindKpis({
    nbData,
    performanceData,
    selectedYear: 1,
    fyLabel: "FY27",
    todayYmd: "2026-12-17",
  });

  assert.equal(kpis.totalToFind.amount, 50000);
  assert.equal(kpis.totalToFind.directCosts, 10000);
  assert.equal(kpis.totalToFind.netContribution, 40000);
  assert.equal(kpis.totalToFind.activeMonthCount, 4);
  assert.equal(kpis.totalToFind.avgPerActiveMonth, 12500);

  // Remaining (Dec 26..Mar 27) = 50000, 4 months remaining
  assert.equal(kpis.remaining.amount, 50000);
  assert.equal(kpis.remaining.windowBadge, "Dec 26 – Mar 27");
  assert.equal(kpis.remaining.thisMonthAmount, 5000);
  assert.equal(kpis.remaining.nextMonthAmount, 10000);
  assert.equal(kpis.remaining.remainingMonthCount, 4);
  assert.equal(kpis.remaining.isCurrentFy, true);

  // Share of FY plan: 50000 / 250000 = 20%, secured & pipeline = 200000
  assert.equal(kpis.shareOfPlan.hasPlanData, true);
  assert.equal(kpis.shareOfPlan.sharePct, 20);
  assert.equal(kpis.shareOfPlan.totalPlanRevenue, 250000);
  assert.equal(kpis.shareOfPlan.securedAndPipeline, 200000);

  // Peak month: Mar 27 = 20000; next 3 months (Dec, Jan, Feb) = 30000
  assert.equal(kpis.peakMonth.amount, 20000);
  assert.equal(kpis.peakMonth.monthLabel, "Mar 27");
  assert.equal(kpis.peakMonth.next3MonthsTotal, 30000);
});

test("Cat133.5: Navigation, URL routing, Senior (Restricted) isolation, and component contracts are enforced", () => {
  const shellSrc = readRel("components/portal/PortalShell.jsx");
  const portalIdxSrc = readRel("pages/portal/index.jsx");
  const salariesSrc = readRel("components/portal/PortalSalariesView.jsx");
  const outgoingsSrc = readRel("components/portal/PortalOutgoingsView.jsx");
  const nbSrc = readRel("components/portal/PortalNBToFindView.jsx");

  // PortalShell removes standalone Dividends nav link and keeps Salaries behind !isSeniorRestricted
  assert.ok(!shellSrc.includes('getPortalViewHref("dividends")'), "PortalShell must not render standalone Dividends nav links");
  assert.ok(shellSrc.includes("{!isSeniorRestricted && ("), "PortalShell must gate Salaries behind !isSeniorRestricted");

  // pages/portal/index.jsx blocks Senior (Restricted) before redirecting ?view=dividends -> salaries
  const seniorGuardIdx = portalIdxSrc.indexOf('if (isSeniorRestricted && (activeView === "salaries" || activeView === "dividends"');
  const redirectIdx = portalIdxSrc.indexOf('if (!isSeniorRestricted && activeView === "dividends")');
  assert.ok(seniorGuardIdx > -1 && redirectIdx > seniorGuardIdx, "Senior guard must run before dividends -> salaries redirect");
  assert.ok(!portalIdxSrc.includes('category="dividends"'), "pages/portal/index.jsx must not mount standalone Dividends view");
  assert.match(portalIdxSrc, /<PortalSalariesView[\s\S]*?isSeniorRestricted=\{isSeniorRestricted\}/);
  assert.match(portalIdxSrc, /<PortalNBToFindView[\s\S]*?performanceData=\{performanceData\}/);
  assert.ok(portalIdxSrc.includes('"nbtofind"') && portalIdxSrc.includes("fetchPerformance"), "nbtofind view must trigger performanceData fetch for Share of FY plan KPI");

  // PortalSalariesView embeds Dividends below employee list, fails closed for Senior (Restricted), and starts collapsed when empty
  assert.ok(salariesSrc.includes("if (isSeniorRestricted) {\n    return null;\n  }"), "PortalSalariesView must fail closed for Senior (Restricted)");
  assert.ok(salariesSrc.includes("!isSeniorRestricted && outgoingsData && outgoingsData.dividends !== null"), "Dividends section must check !isSeniorRestricted and non-null dividends");
  assert.ok(salariesSrc.includes('category="dividends"') && salariesSrc.includes("embedded={true}"), "PortalSalariesView must embed PortalOutgoingsView for dividends");
  assert.ok(salariesSrc.includes("hasAnyDividendsData"), "PortalSalariesView must use hasAnyDividendsData to collapse empty dividends by default");
  assert.ok(salariesSrc.includes("computeSalariesAndDividendsKpis"), "PortalSalariesView must compute Salaries KPI cards");

  // PortalOutgoingsView fails closed for null dividends and renders Expenses overhead KPI cards
  assert.ok(outgoingsSrc.includes('if (category === "dividends" && outgoingsData?.dividends === null)'), "PortalOutgoingsView must fail closed when dividends === null");
  assert.ok(outgoingsSrc.includes("computeExpensesOverheadsKpis"), "PortalOutgoingsView must compute Expenses overhead KPI cards");

  // PortalNBToFindView renders NB to find KPI cards
  assert.ok(nbSrc.includes("computeNbToFindKpis"), "PortalNBToFindView must compute NB to find KPI cards");

  // portalUrlState keeps legacy alias/section compatibility and adds fy & section to salaries
  assert.equal(normalizePortalViewSlug("dividends"), "dividends");
  assert.ok(VIEW_ALLOWED_PARAM_KEYS.salaries.includes("fy"));
  assert.ok(VIEW_ALLOWED_PARAM_KEYS.salaries.includes("section"));
});
