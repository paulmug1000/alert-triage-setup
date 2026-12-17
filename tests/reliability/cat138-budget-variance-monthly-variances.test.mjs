import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resetOfflineHarness } from "./helpers/offline-harness.mjs";

resetOfflineHarness();

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function readRel(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), "utf8");
}

const {
  ALL_VIEW_STATE_PARAM_KEYS,
  VIEW_ALLOWED_PARAM_KEYS,
  buildPortalViewSwitchUrl,
} = await import("../../utils/portalUrlState.js");

const {
  buildBudgetExpansionNodes,
  buildBudgetVarianceExpansionNodes,
} = await import("../../services/performanceExpansionHelper.js");

const {
  findPerformanceRowForBudgetVariance,
} = await import("../../utils/budgetCalcHelper.js");

const HEADER_MONTHS_12 = [
  "Apr 25", "May 25", "Jun 25", "Jul 25", "Aug 25", "Sep 25",
  "Oct 25", "Nov 25", "Dec 25", "Jan 26", "Feb 26", "Mar 26",
];

function buildSampleKeyData() {
  const mk12 = (fn) => Array.from({ length: 12 }, (_, m) => fn(m));
  return {
    currencySymbol: "£",
    thousandsSeparator: ",",
    vatRate: 0.2,
    splitEnabled: true,
    jobs: {
      all: [
        {
          id: 1,
          jobUuid: "job-1",
          client: "Acme Ltd",
          jobName: "Retainer A",
          type: "confirmed",
          projectRetainer: "Retainer",
          startDate: "2025-04-01",
          endDate: "2025-06-30",
          revenue: 3000,
          directCosts: 300,
        },
        {
          id: 2,
          jobUuid: "job-2",
          client: "Gamma PLC",
          jobName: "Discovery Sprint",
          type: "pipeline",
          projectRetainer: "Project",
          startDate: "2025-07-01",
          endDate: "2025-08-31",
          revenue: 4000,
          directCosts: 0,
          likelihood: "50%",
        },
      ],
    },
    salaries: {
      staff: [
        { name: "Alice Smith", role: "Lead", deliveryPct: "100%", actualAnnualCost: 48000 },
      ],
    },
    outgoings: {
      headers: { 1: HEADER_MONTHS_12 },
      contractors: [
        {
          name: "Named Dev",
          deliveryPct: "100%",
          rawAllocations: { 1: mk12((m) => (m === 0 ? 1500 : m === 1 ? 2000 : 0)) },
        },
        {
          name: "Unbudgeted Freelancer",
          deliveryPct: "100%",
          rawAllocations: { 1: mk12((m) => (m === 0 ? 500 : 0)) },
        },
      ],
      expenses: [
        {
          name: "Software",
          isDelivery: false,
          rawAllocations: { 1: mk12((m) => (m === 0 ? 1000 : m === 1 ? 500 : 0)) },
        },
      ],
      transactionsByMonth: {
        1: {
          0: [
            { c: "Software", d: "05 Apr 25", s: "Figma", r: "F-1", n: 600 },
            { c: "Software", d: "08 Apr 25", s: "Zoom", r: "Z-1", n: 400 },
          ],
          1: [{ c: "Software", d: "05 May 25", s: "Figma", r: "F-2", n: 500 }],
        },
      },
      reconciledMonths: { 1: { 0: true }, 2: { 0: true } },
    },
    outgoingsMeta: {
      mode: "Revenue",
      directCostsMode: "Contractors",
      makingUpCosDeliveryPct: 1,
      makingUpCosBase: { 0: mk12((m) => (m === 0 ? 400 : 0)) },
    },
  };
}

test("Cat138.1: URL state allowlist includes monthVars & varDisplay on budgetVariance and strips on view switch", () => {
  assert.ok(ALL_VIEW_STATE_PARAM_KEYS.includes("monthVars"));
  assert.ok(ALL_VIEW_STATE_PARAM_KEYS.includes("varDisplay"));
  assert.ok(VIEW_ALLOWED_PARAM_KEYS.budgetVariance.includes("monthVars"));
  assert.ok(VIEW_ALLOWED_PARAM_KEYS.budgetVariance.includes("varDisplay"));

  const switched = buildPortalViewSwitchUrl(
    "/pulse",
    "?client=Acme&view=budgetVariance&mode=ytd&fy=FY26&month=2026-03&monthVars=1&varDisplay=columns",
    "viewBudget"
  );
  assert.equal(switched, "/pulse?client=Acme&view=viewBudget");

  const preserved = buildPortalViewSwitchUrl(
    "/pulse",
    "?view=budgetVariance&mode=ytd&fy=FY26&monthVars=1&varDisplay=pct",
    "budgetVariance",
    { stripViewParams: false }
  );
  assert.equal(preserved, "/pulse?view=budgetVariance&mode=ytd&fy=FY26&monthVars=1&varDisplay=pct");
});

test("Cat138.2: Option 1A folds Making up CoS into Level-1 Contractors in BudgetVariance while keeping Budget Overview untouched", () => {
  const keyData = buildSampleKeyData();
  const mk12 = (fn) => Array.from({ length: 12 }, (_, m) => fn(m));
  const breakdownWithNamedCon = {
    useGpMethod: true,
    isIncomeMode: false,
    directCostsMode: "Contractors",
    salaries: [{ name: "Alice Smith", delPct: 1, months: mk12(() => 4000) }],
    contractors: [{ name: "Named Dev", delPct: 1, months: mk12((m) => (m === 0 ? 1000 : m === 1 ? 1200 : 0)) }],
    makingUpCos: { delPct: 1, months: mk12((m) => (m === 0 ? 1500 : m === 1 ? 800 : 0)) },
    expenses: [{ name: "Software", delPct: 0, months: mk12(() => 300) }],
  };

  // Budget Overview expansion helper remains untouched (Making up CoS stays Level 1)
  const budStaffNodes = buildBudgetExpansionNodes({
    ddType: "staffDel",
    selectedYearIdx: 0,
    breakdown: breakdownWithNamedCon,
    isRestricted: false,
  });
  assert.ok(budStaffNodes.some((n) => n.label === "Making up CoS" && n.depth === 1));

  // BudgetVariance expansion folds Making up CoS into Level-1 Contractors
  const bvStaffWithNamed = buildBudgetVarianceExpansionNodes({
    metricKey: "staffDel",
    viewMode: "ytd",
    limit: 2,
    selectedYearIdx: 0,
    headerMonths: HEADER_MONTHS_12,
    actParentMonthly: [6400, 6000, ...Array(10).fill(0)],
    budParentMonthly: [6500, 6000, ...Array(10).fill(0)],
    keyData,
    budgetBreakdown: breakdownWithNamedCon,
  });

  assert.equal(bvStaffWithNamed.some((n) => n.label === "Making up CoS"), false, "Making up CoS must not appear at Level 1");
  const conNode = bvStaffWithNamed.find((n) => n.label === "Contractors");
  assert.ok(conNode, "Expected Level-1 Contractors pool");
  assert.equal(conNode.depth, 1);
  assert.equal(conNode.hideVariance, false);
  // Budget: Named Dev (1000, 1200) + Making up CoS (1500, 800) => [2500, 2000], total 4500
  assert.deepEqual(conNode.budMonthlyValues, [2500, 2000]);
  assert.equal(conNode.budTotal, 4500);
  // Actual: Named Dev (1500, 2000) + Unbudgeted Freelancer (500, 0) + Making up CoS actual (400, 0) + Job Direct costs (300, 300) => [2700, 2300]
  assert.deepEqual(conNode.actMonthlyValues, [2700, 2300]);
  assert.equal(conNode.actTotal, 5000);

  // Level-2 children under Contractors have hideVariance = true, Making up CoS preserves budget values, unbudgeted freelancer has null budget
  const namedChild = conNode.children.find((c) => c.label === "Named Dev");
  const unbudChild = conNode.children.find((c) => c.label === "Unbudgeted Freelancer");
  const cosChild = conNode.children.find((c) => c.label === "Making up CoS");
  assert.ok(namedChild && unbudChild && cosChild);
  assert.equal(namedChild.depth, 2);
  assert.equal(namedChild.hideVariance, true);
  assert.deepEqual(namedChild.budMonthlyValues, [1000, 1200]);
  assert.equal(unbudChild.hideVariance, true);
  assert.equal(unbudChild.budMonthlyValues, null);
  assert.equal(unbudChild.budTotal, null);
  assert.equal(cosChild.depth, 2);
  assert.equal(cosChild.hideVariance, true);
  assert.deepEqual(cosChild.budMonthlyValues, [1500, 800]);
  assert.equal(cosChild.budTotal, 2300);

  // Making up CoS placed after named contractors (and before any isAdjustment rows)
  const nonAdjChildren = conNode.children.filter((c) => !c.isAdjustment);
  assert.equal(nonAdjChildren[nonAdjChildren.length - 1].label, "Making up CoS");

  // Also test when budget has ZERO named contractors (only Making up CoS) and actuals have contractor spend
  const breakdownCosOnly = {
    ...breakdownWithNamedCon,
    contractors: [],
  };
  const bvStaffCosOnly = buildBudgetVarianceExpansionNodes({
    metricKey: "staffDel",
    viewMode: "ytd",
    limit: 2,
    selectedYearIdx: 0,
    headerMonths: HEADER_MONTHS_12,
    actParentMonthly: [6400, 6000, ...Array(10).fill(0)],
    budParentMonthly: [5500, 4800, ...Array(10).fill(0)],
    keyData,
    budgetBreakdown: breakdownCosOnly,
  });
  assert.equal(bvStaffCosOnly.some((n) => n.label === "Making up CoS"), false);
  const conCosOnly = bvStaffCosOnly.find((n) => n.label === "Contractors");
  assert.ok(conCosOnly);
  assert.deepEqual(conCosOnly.budMonthlyValues, [1500, 800]);
  assert.equal(conCosOnly.budTotal, 2300);
});

test("Cat138.3: Level-1 expense categories expose budMonthlyValues & variances while Level-2/3 and revenue/direct-cost breakdowns hide variances", () => {
  const keyData = buildSampleKeyData();
  const mk12 = (fn) => Array.from({ length: 12 }, (_, m) => fn(m));
  const breakdown = {
    useGpMethod: true,
    isIncomeMode: false,
    directCostsMode: "Contractors",
    expenses: [{ name: "Software", delPct: 0, months: mk12((m) => (m === 0 ? 700 : m === 1 ? 600 : 0)) }],
  };

  const expNodes = buildBudgetVarianceExpansionNodes({
    metricKey: "expNonDel",
    viewMode: "ytd",
    limit: 2,
    selectedYearIdx: 0,
    headerMonths: HEADER_MONTHS_12,
    actParentMonthly: [1000, 500, ...Array(10).fill(0)],
    budParentMonthly: [700, 600, ...Array(10).fill(0)],
    keyData,
    budgetBreakdown: breakdown,
  });

  const sw = expNodes.find((n) => n.label === "Software");
  assert.ok(sw);
  assert.equal(sw.hideVariance, false);
  assert.deepEqual(sw.budMonthlyValues, [700, 600]);
  assert.equal(sw.budTotal, 1300);
  assert.ok(sw.children.length > 0);
  for (const sup of sw.children) {
    assert.equal(sup.hideVariance, true);
    assert.equal(sup.budMonthlyValues, null);
    assert.equal(sup.budTotal, null);
    for (const tx of sup.children || []) {
      assert.equal(tx.hideVariance, true);
      assert.equal(tx.budMonthlyValues, null);
    }
  }

  // Revenue grouped by line keeps budMonthlyValues for Confirmed/Pipeline/NB but sets hideVariance = true
  const revLineNodes = buildBudgetVarianceExpansionNodes({
    metricKey: "totalRev",
    groupBy: "line",
    viewMode: "ytd",
    limit: 2,
    selectedYearIdx: 0,
    headerMonths: HEADER_MONTHS_12,
    actParentMonthly: [1000, 1000, ...Array(10).fill(0)],
    budParentMonthly: [2000, 2000, ...Array(10).fill(0)],
    actConfMonthly: [1000, 1000, ...Array(10).fill(0)],
    budConfMonthly: [1500, 1500, ...Array(10).fill(0)],
    budPipeMonthly: [500, 500, ...Array(10).fill(0)],
    budNbMonthly: Array(12).fill(0),
    keyData,
  });
  for (const n of revLineNodes) {
    assert.equal(n.hideVariance, true);
  }
  const confLine = revLineNodes.find((n) => n.label.toLowerCase().includes("confirmed"));
  assert.ok(confLine);
  assert.deepEqual(confLine.budMonthlyValues, [1500, 1500]);
});

test("Cat138.4: BudgetVarianceView and PerformanceExpandedRows wire checkbox, 3-way switcher, Making up CoS note, CSV, and static guards", () => {
  const varSrc = readRel("components/portal/BudgetVarianceView.jsx");
  const expSrc = readRel("components/portal/PerformanceExpandedRows.jsx");

  // Checkbox copy & gating (hidden in month view, sentence case)
  assert.ok(varSrc.includes("Show individual month variances"));
  const subbarIdx = varSrc.indexOf("Individual month variances checkbox");
  assert.ok(subbarIdx !== -1);
  const subbarSnippet = varSrc.slice(subbarIdx, subbarIdx + 2500);
  assert.ok(subbarSnippet.includes('viewMode !== "month"'));
  assert.ok(subbarSnippet.includes("Show individual month variances"));

  // 3-way switcher modes
  assert.match(varSrc, /const \[monthVarMode, setMonthVarMode\] = useState\("amount"\)/);
  assert.ok(varSrc.includes('"amount"'));
  assert.ok(varSrc.includes('"pct"'));
  assert.ok(varSrc.includes('"columns"'));
  assert.ok(varSrc.includes("Unbudg."));

  // Per-month explain variance click wiring
  assert.match(varSrc, /const handleExplainVariance = \(e, r, explicitMonthIdx = null\)/);
  assert.match(varSrc, /handleExplainVariance\(e, r, m\)/);

  // Option 2A Making up CoS note gated by !isStaffRedacted && !isNoGrossProfitMode
  assert.match(varSrc, /if \(isStaffRedacted \|\| isNoGrossProfitMode \|\| !data\?\.breakdown\?\.makingUpCos\)/);
  assert.ok(varSrc.includes("of unallocated Making up CoS allowance across total costs of sale."));

  // CSV 4-column per-month expansion
  assert.match(varSrc, /\$\{m\} \(Act\)/);
  assert.match(varSrc, /\$\{m\} \(Bud\)/);
  assert.match(varSrc, /\$\{m\} \(Var \$\{currencySymbol\}\)/);
  assert.match(varSrc, /\$\{m\} \(Var %\)/);

  // PerformanceExpandedRows accepts new props and preserves Cat63 color/token constraints
  assert.ok(expSrc.includes("showMonthVariances = false"));
  assert.ok(expSrc.includes('monthVarMode = "amount"'));
  for (const bannedHex of ["#1e293b", "#334155", "#475569"]) {
    assert.equal(expSrc.includes(bannedHex), false, `PerformanceExpandedRows must not contain ${bannedHex}`);
  }
});

test("Cat138.5: findPerformanceRowForBudgetVariance prevents non-delivery staff/expenses from matching delivery rows in GP and No-GP modes", () => {
  // 1. Gross Profit mode: Costs of sale rows sit above Overheads rows
  const gpRows = [
    { label: "Confirmed revenue", monthlyMath: [10000] },
    { label: "Total revenue", monthlyMath: [10000] },
    { label: "Staff costs - delivery", monthlyMath: [12000] },
    { label: "Other expenses - delivery", monthlyMath: [1800] },
    { label: "Total costs of sale", monthlyMath: [13800] },
    { label: "Gross profit", monthlyMath: [-3800] },
    { label: "Staff costs - non-delivery", monthlyMath: [5000] },
    { label: "Other expenses - non-delivery", monthlyMath: [4200] },
    { label: "Total overheads", monthlyMath: [9200] },
    { label: "Operating profit", monthlyMath: [-13000] },
    { label: "Staff costs to revenue ratio", monthlyMath: [0.25] },
  ];

  assert.equal(findPerformanceRowForBudgetVariance(gpRows, "staff costs - delivery")?.monthlyMath?.[0], 12000);
  assert.equal(findPerformanceRowForBudgetVariance(gpRows, "staff costs - non-delivery")?.monthlyMath?.[0], 5000);
  assert.equal(findPerformanceRowForBudgetVariance(gpRows, "other expenses - delivery")?.monthlyMath?.[0], 1800);
  assert.equal(findPerformanceRowForBudgetVariance(gpRows, "other expenses - non-delivery")?.monthlyMath?.[0], 4200);

  // Even a broad "staff costs" or "other expenses" lookup must NEVER match delivery or ratio rows
  assert.equal(findPerformanceRowForBudgetVariance(gpRows, "staff costs")?.monthlyMath?.[0], 5000);
  assert.equal(findPerformanceRowForBudgetVariance(gpRows, "other expenses")?.monthlyMath?.[0], 4200);

  // 2. No-GP mode with "Staff costs" / "Other expenses" labels
  const noGpRows = [
    { label: "Total revenue", monthlyMath: [20000] },
    { label: "Hide", monthlyMath: [999] },
    { label: "Staff costs", monthlyMath: [6100] },
    { label: "Other expenses", monthlyMath: [2900] },
    { label: "Total outgoings", monthlyMath: [9000] },
    { label: "Staff costs to revenue ratio", monthlyMath: [0.305] },
  ];
  assert.equal(findPerformanceRowForBudgetVariance(noGpRows, "staff costs")?.monthlyMath?.[0], 6100);
  assert.equal(findPerformanceRowForBudgetVariance(noGpRows, "other expenses")?.monthlyMath?.[0], 2900);

  // 3. No-GP mode where dashboard rows still use canonical fallback labels alongside a blank delivery row
  const noGpCanonicalRows = [
    { label: "Total revenue", monthlyMath: [20000] },
    { label: "Staff costs - delivery", monthlyMath: [null] },
    { label: "Other expenses - delivery", monthlyMath: [null] },
    { label: "Staff costs - non-delivery", monthlyMath: [7300] },
    { label: "Other expenses - non-delivery", monthlyMath: [3100] },
    { label: "Total outgoings", monthlyMath: [10400] },
  ];
  assert.equal(
    findPerformanceRowForBudgetVariance(noGpCanonicalRows, "staff costs", ["staff costs - delivery", "delivery staff", "%", "ratio", "to "])?.monthlyMath?.[0],
    7300
  );
  assert.equal(
    findPerformanceRowForBudgetVariance(noGpCanonicalRows, "other expenses", ["other expenses - delivery", "delivery expenses", "%"])?.monthlyMath?.[0],
    3100
  );

  // 4. No-GP mode breakdown expansions aggregate full combined staff & expenses
  const keyDataNoGp = buildSampleKeyData();
  keyDataNoGp.salaries = {
    staff: [
      { name: "Alice Smith", role: "Lead", deliveryPct: "100%", actualAnnualCost: 48000 },
      { name: "Bob Ops", role: "Ops", deliveryPct: "0%", actualAnnualCost: 24000 },
    ],
  };
  keyDataNoGp.outgoingsMeta = {
    ...keyDataNoGp.outgoingsMeta,
    useGrossProfitMethod: "No",
    salariesDel: { 0: Array(12).fill(4000) },
    salariesNonDel: { 0: Array(12).fill(2000) },
  };
  const breakdownNoGp = {
    useGpMethod: false,
    isIncomeMode: false,
    directCostsMode: "Contractors",
    salaries: [
      { name: "Alice Smith", delPct: 1, months: Array(12).fill(4000) },
      { name: "Bob Ops", delPct: 0, months: Array(12).fill(2000) },
    ],
    expenses: [{ name: "Software", delPct: 1, months: Array(12).fill(500) }],
  };
  const bvCombinedStaff = buildBudgetVarianceExpansionNodes({
    metricKey: "staffNonDel",
    viewMode: "ytd",
    limit: 2,
    selectedYearIdx: 0,
    headerMonths: HEADER_MONTHS_12,
    actParentMonthly: Array(12).fill(8000),
    budParentMonthly: Array(12).fill(6000),
    keyData: keyDataNoGp,
    budgetBreakdown: breakdownNoGp,
  });
  const salCombined = bvCombinedStaff.find((n) => n.label === "Salaries");
  assert.ok(salCombined);
  assert.deepEqual(salCombined.actMonthlyValues, [6000, 6000]);
  assert.deepEqual(salCombined.budMonthlyValues, [6000, 6000]);

  const bvCombinedExp = buildBudgetVarianceExpansionNodes({
    metricKey: "expNonDel",
    viewMode: "ytd",
    limit: 2,
    selectedYearIdx: 0,
    headerMonths: HEADER_MONTHS_12,
    actParentMonthly: [1000, 500, ...Array(10).fill(0)],
    budParentMonthly: Array(12).fill(500),
    keyData: keyDataNoGp,
    budgetBreakdown: breakdownNoGp,
  });
  const swCombined = bvCombinedExp.find((n) => n.label === "Software");
  assert.ok(swCombined);
  assert.deepEqual(swCombined.actMonthlyValues, [1000, 500]);
  assert.deepEqual(swCombined.budMonthlyValues, [500, 500]);

  // 5. BudgetVarianceView declares isNoGrossProfitMode before mapMetrics and queries non-delivery explicitly in GP mode
  const varSrc = readRel("components/portal/BudgetVarianceView.jsx");
  const noGpIdx = varSrc.indexOf("const isNoGrossProfitMode");
  const mapMetricsIdx = varSrc.indexOf("const mapMetrics");
  assert.ok(noGpIdx !== -1 && mapMetricsIdx !== -1 && noGpIdx < mapMetricsIdx, "isNoGrossProfitMode must be declared before mapMetrics");
  assert.ok(varSrc.includes('getAct("staff costs - non-delivery")'));
  assert.ok(varSrc.includes('getAct("other expenses - non-delivery")'));
});
