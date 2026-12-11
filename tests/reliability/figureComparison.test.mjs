import test from "node:test";
import assert from "node:assert/strict";
import {
  normalizeComparisonMetric,
  createFigureSnapshot,
  buildCompositeRowDeepDiveData,
  buildQuickComparePresets,
  analyzeFigureComparison,
  formatComparisonSummaryText,
} from "../../services/figureComparisonHelper.js";

const FORBIDDEN_SPREADSHEET_WORDS_RE = /\b(cell|row|column|spreadsheet|workbook|tab)\b/i;

function makeSampleKeyData() {
  return {
    currencySymbol: "£",
    thousandsSeparator: ",",
    outgoingsMeta: { mode: "Revenue", directCostsMode: "Contractors" },
    jobs: {
      confirmed: [
        {
          id: "j1",
          jobName: "Ongoing retainer",
          client: "Alpha Ltd",
          type: "Confirmed",
          projectRetainer: "Retainer",
          startDate: "2026-01-01",
          endDate: "2026-12-31",
          revenue: 50000,
          directCosts: 0,
        },
        {
          id: "j2",
          jobName: "Acme rebrand",
          client: "Acme Co",
          type: "Confirmed",
          projectRetainer: "Project",
          startDate: "2026-06-01",
          endDate: "2026-06-30",
          revenue: 18000,
          directCosts: 0,
        },
        {
          id: "j3",
          jobName: "Beta discovery",
          client: "Beta Inc",
          type: "Confirmed",
          projectRetainer: "Project",
          startDate: "2026-05-01",
          endDate: "2026-05-31",
          revenue: 8000,
          directCosts: 0,
        },
      ],
      pipeline: [
        {
          id: "p1",
          jobName: "Gamma pitch",
          client: "Gamma PLC",
          type: "Pipeline",
          projectRetainer: "Project",
          startDate: "2026-05-01",
          endDate: "2026-06-30",
          revenue: 24000,
          likelihood: "50%",
          likelihoodNum: 0.5,
          directCosts: 0,
        },
      ],
    },
    salaries: [
      { name: "Alice Smith", role: "Director", deliveryPct: "50%", monthlyCost: 6000 },
      { name: "Bob Jones", role: "Designer", deliveryPct: "100%", monthlyCost: 4000 },
    ],
    outgoings: {
      headers: {
        1: [
          "Apr 26", "May 26", "Jun 26", "Jul 26", "Aug 26", "Sep 26",
          "Oct 26", "Nov 26", "Dec 26", "Jan 27", "Feb 27", "Mar 27",
        ],
      },
      expenses: [
        {
          name: "Software",
          isDelivery: false,
          allocations: { 1: [1000, 1000, 3500, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000] },
          rawAllocations: { 1: [1000, 1000, 3500, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000] },
        },
      ],
      contractors: [],
      dividends: [
        {
          name: "Director dividend",
          deliveryPct: "0%",
          allocations: { 1: new Array(12).fill(2000) },
          rawAllocations: { 1: new Array(12).fill(2000) },
        },
      ],
    },
  };
}

test("pairwise same-metric entity diff reconciles added, removed, changed, and unchanged items without spreadsheet jargon", () => {
  const keyData = makeSampleKeyData();

  const maySnap = createFigureSnapshot({
    sourceType: "performance_fy",
    sourceBadge: "Performance",
    label: "Total revenue",
    fyLabel: "FY27",
    periodLabel: "May 26",
    periodKey: "FY27::m_1",
    rawValue: 64000,
    displayValue: "£64,000",
    periodStatus: "actual",
    yearIdx: 1,
    monthIdx: 1,
    keyData,
    targetDate: new Date(2026, 4, 1),
    subLines: [
      { key: "confirmed_revenue", label: "Confirmed revenue", amount: 58000, ddType: "confRev" },
      { key: "pipeline_revenue", label: "Pipeline revenue", amount: 6000, ddType: "pipeRev" },
    ],
  });

  const junSnap = createFigureSnapshot({
    sourceType: "performance_fy",
    sourceBadge: "Performance",
    label: "Total revenue",
    fyLabel: "FY27",
    periodLabel: "Jun 26",
    periodKey: "FY27::m_2",
    rawValue: 74000,
    displayValue: "£74,000",
    periodStatus: "forecast",
    yearIdx: 1,
    monthIdx: 2,
    keyData,
    targetDate: new Date(2026, 5, 1),
    subLines: [
      { key: "confirmed_revenue", label: "Confirmed revenue", amount: 68000, ddType: "confRev" },
      { key: "pipeline_revenue", label: "Pipeline revenue", amount: 6000, ddType: "pipeRev" },
    ],
  });

  const analysis = analyzeFigureComparison([maySnap, junSnap], {
    currencySymbol: "£",
    thousandsSeparator: ",",
    isSenior: false,
  });

  assert.equal(analysis.mode, "pair_same_metric");
  assert.equal(analysis.delta, 10000);
  assert.equal(analysis.isFavorable, true);
  assert.ok(analysis.drivers.added.some((x) => x.name === "Acme rebrand" && x.amountB === 18000));
  assert.ok(analysis.drivers.removed.some((x) => x.name === "Beta discovery" && x.amountA === 8000));
  assert.ok(analysis.drivers.unchanged.some((x) => x.name === "Ongoing retainer"));
  assert.equal(analysis.drivers.residualDelta, 0);
  assert.match(analysis.narrative, /Acme rebrand/);
  assert.match(analysis.narrative, /reconciled actuals/i);
  assert.equal(FORBIDDEN_SPREADSHEET_WORDS_RE.test(analysis.narrative), false);

  const clipText = formatComparisonSummaryText(analysis);
  assert.equal(FORBIDDEN_SPREADSHEET_WORDS_RE.test(clipText), false);
});

test("multi-figure sequence omits sumTotal for point-in-time and ratio metrics but includes it for flow metrics", () => {
  const flowSnaps = ["Apr 26", "May 26", "Jun 26"].map((m, idx) =>
    createFigureSnapshot({
      sourceType: "performance_fy",
      label: "Total revenue",
      fyLabel: "FY27",
      periodLabel: m,
      periodKey: `FY27::m_${idx}`,
      rawValue: [50000, 60000, 70000][idx],
      periodStatus: "forecast",
    })
  );
  const flowRes = analyzeFigureComparison(flowSnaps);
  assert.equal(flowRes.mode, "multi_same_metric");
  assert.equal(flowRes.sumTotal, 180000);
  assert.equal(flowRes.average, 60000);
  assert.equal(flowRes.stepTransitions.length, 2);

  const cashSnaps = ["Apr 26", "May 26", "Jun 26"].map((m, idx) =>
    createFigureSnapshot({
      sourceType: "cash_excl",
      label: "Closing balance",
      isCash: true,
      periodLabel: m,
      periodKey: `cash_excl::m_${idx}`,
      rawValue: [100000, 115000, 108000][idx],
      periodStatus: "forecast",
    })
  );
  const cashRes = analyzeFigureComparison(cashSnaps);
  assert.equal(cashRes.mode, "multi_same_metric");
  assert.equal(cashRes.sumTotal, null);
  assert.equal(cashRes.minSnap.periodLabel, "Apr 26");
  assert.equal(cashRes.maxSnap.periodLabel, "May 26");

  const marginSnaps = ["Apr 26", "May 26", "Jun 26"].map((m, idx) =>
    createFigureSnapshot({
      sourceType: "performance_fy",
      label: "Gross profit margin",
      fyLabel: "FY27",
      periodLabel: m,
      periodKey: `FY27::m_${idx}`,
      rawValue: [0.5, 0.55, 0.6][idx],
      displayValue: ["50%", "55%", "60%"][idx],
      periodStatus: "forecast",
    })
  );
  const marginRes = analyzeFigureComparison(marginSnaps);
  assert.equal(marginRes.mode, "multi_same_metric");
  assert.equal(marginRes.sumTotal, null);
  assert.equal(marginRes.average, 55);
});

test("margin percentage-point comparison decomposes numerator and revenue movement", () => {
  const a = createFigureSnapshot({
    sourceType: "performance_fy",
    label: "Gross profit margin",
    fyLabel: "FY27",
    periodLabel: "May 26",
    periodKey: "FY27::m_1",
    rawValue: 0.5,
    displayValue: "50%",
    numeratorVal: 40000,
    denominatorVal: 80000,
  });
  const b = createFigureSnapshot({
    sourceType: "performance_fy",
    label: "Gross profit margin",
    fyLabel: "FY27",
    periodLabel: "Jun 26",
    periodKey: "FY27::m_2",
    rawValue: 0.6,
    displayValue: "60%",
    numeratorVal: 60000,
    denominatorVal: 100000,
  });

  const res = analyzeFigureComparison([a, b]);
  assert.equal(res.mode, "pair_same_metric");
  assert.equal(res.delta, 10);
  assert.match(res.narrative, /10\.0 pp higher/);
  assert.match(res.narrative, /total revenue moved/i);
});

test("negative cash outflow polarity describes larger and smaller outflows accurately", () => {
  const a = createFigureSnapshot({
    sourceType: "cash_excl",
    label: "Other expenses",
    ddType: "cashOutgoings",
    isCash: true,
    periodLabel: "May 26",
    periodKey: "cash_excl::m_1",
    rawValue: -40000,
    displayValue: "-£40,000",
  });
  const b = createFigureSnapshot({
    sourceType: "cash_excl",
    label: "Other expenses",
    ddType: "cashOutgoings",
    isCash: true,
    periodLabel: "Jun 26",
    periodKey: "cash_excl::m_2",
    rawValue: -45000,
    displayValue: "-£45,000",
  });

  const res = analyzeFigureComparison([a, b]);
  assert.equal(res.isFavorable, false);
  assert.match(res.narrative, /£5,000.*larger outflow/);
});

test("cross-view Forecast vs Budget and mismatched-metric ratio comparisons work cleanly", () => {
  const perfRev = createFigureSnapshot({
    sourceType: "performance_fy",
    sourceBadge: "Performance",
    label: "Total revenue",
    fyLabel: "FY27",
    periodLabel: "Jun 26",
    periodKey: "FY27::m_2",
    rawValue: 100000,
    displayValue: "£100,000",
    subLines: [
      { key: "confirmed_revenue", label: "Confirmed revenue", amount: 85000 },
      { key: "pipeline_revenue", label: "Pipeline revenue", amount: 15000 },
    ],
  });
  const budRev = createFigureSnapshot({
    sourceType: "budget",
    sourceBadge: "Budget",
    label: "Total revenue",
    fyLabel: "FY27",
    periodLabel: "Jun 26",
    periodKey: "FY27::m_2",
    rawValue: 90000,
    displayValue: "£90,000",
    subLines: [
      { key: "confirmed_revenue", label: "Confirmed revenue", amount: 70000 },
      { key: "pipeline_revenue", label: "Pipeline revenue", amount: 20000 },
    ],
  });

  const vsBud = analyzeFigureComparison([budRev, perfRev]);
  assert.equal(vsBud.mode, "pair_same_metric");
  assert.equal(vsBud.delta, 10000);
  assert.match(vsBud.narrative, /budgeted targets/i);

  const ovh = createFigureSnapshot({
    sourceType: "performance_fy",
    label: "Total overheads",
    fyLabel: "FY27",
    periodLabel: "Jun 26",
    periodKey: "FY27::m_2",
    rawValue: 52000,
    displayValue: "£52,000",
  });
  const gp = createFigureSnapshot({
    sourceType: "performance_fy",
    label: "Gross profit",
    fyLabel: "FY27",
    periodLabel: "Jun 26",
    periodKey: "FY27::m_2",
    rawValue: 80000,
    displayValue: "£80,000",
  });

  const mixed = analyzeFigureComparison([ovh, gp]);
  assert.equal(mixed.mode, "mixed_metrics");
  assert.equal(mixed.pairSharePct, 65);
  assert.match(mixed.narrative, /65\.0%/);
});

test("Senior (Restricted) redaction masks payroll and dividend sub-drivers on Total overheads and Operating profit", () => {
  const keyData = makeSampleKeyData();

  const ovhMay = createFigureSnapshot({
    sourceType: "performance_fy",
    label: "Total overheads",
    fyLabel: "FY27",
    periodLabel: "May 26",
    periodKey: "FY27::m_1",
    rawValue: 12000,
    isSenior: true,
    keyData,
    subLines: [
      { key: "staff_non_del", label: "Staff costs - non-delivery", amount: 9000 },
      { key: "exp_non_del", label: "Other expenses - non-delivery", amount: 1000 },
      { key: "dividends", label: "Dividends as salary", amount: 2000 },
    ],
  });
  const ovhJun = createFigureSnapshot({
    sourceType: "performance_fy",
    label: "Total overheads",
    fyLabel: "FY27",
    periodLabel: "Jun 26",
    periodKey: "FY27::m_2",
    rawValue: 14500,
    isSenior: true,
    keyData,
    subLines: [
      { key: "staff_non_del", label: "Staff costs - non-delivery", amount: 9000 },
      { key: "exp_non_del", label: "Other expenses - non-delivery", amount: 3500 },
      { key: "dividends", label: "Dividends as salary", amount: 2000 },
    ],
  });

  // Total overheads must not expose subLines or entity items to Senior users
  assert.equal(ovhMay.subLines.length, 0);
  assert.equal(ovhMay.entities.length, 0);

  const res = analyzeFigureComparison([ovhMay, ovhJun], { isSenior: true });
  assert.equal(res.drivers.blockSensitiveDrivers, true);
  assert.equal(res.drivers.subLineDiffs.length, 0);
  assert.equal(res.drivers.added.length, 0);
  assert.equal(res.drivers.changed.length, 0);
  assert.match(res.narrative, /hidden for your access level/i);

  // buildCompositeRowDeepDiveData for Operating profit under Senior stops at major visible lines
  const opDd = buildCompositeRowDeepDiveData({
    metricKey: "op_profit",
    rowLabel: "Operating profit",
    periodLabel: "Jun 26",
    cellVal: 45000,
    subLines: [
      { key: "gross_profit", label: "Gross profit", amount: 59500 },
      { key: "total_overheads", label: "Less: Total overheads", amount: -14500 },
    ],
    keyData,
    isSenior: true,
  });
  assert.equal(opDd.sections.length, 2);
  assert.equal(opDd.sections.every((s) => s.isAccordion === false), true);
});

test("buildQuickComparePresets generates Previous period, Prior year, and Budget presets", () => {
  const perfData = {
    years: [
      {
        fyLabel: "FY26",
        headerMonths: ["Apr 25", "May 25", "Jun 25", "Jul 25", "Aug 25", "Sep 25", "Oct 25", "Nov 25", "Dec 25", "Jan 26", "Feb 26", "Mar 26"],
        statusValues: new Array(12).fill("Actual"),
        rows: [
          { label: "Total revenue", monthlyMath: new Array(12).fill(50000), monthlyValues: new Array(12).fill("£50,000"), totalMath: 600000, totalVal: "£600,000" },
        ],
      },
      {
        fyLabel: "FY27",
        headerMonths: ["Apr 26", "May 26", "Jun 26", "Jul 26", "Aug 26", "Sep 26", "Oct 26", "Nov 26", "Dec 26", "Jan 27", "Feb 27", "Mar 27"],
        statusValues: ["Actual", "Actual", "Forecast", "Forecast", "Forecast", "Forecast", "Forecast", "Forecast", "Forecast", "Forecast", "Forecast", "Forecast"],
        rows: [
          { label: "Total revenue", monthlyMath: [60000, 64000, 74000, 70000, 70000, 70000, 70000, 70000, 70000, 70000, 70000, 70000], monthlyValues: [], totalMath: 828000, totalVal: "£828,000" },
        ],
      },
    ],
  };

  const anchor = createFigureSnapshot({
    sourceType: "performance_fy",
    sourceBadge: "Performance",
    label: "Total revenue",
    fyLabel: "FY27",
    periodLabel: "Jun 26",
    periodKey: "FY27::m_2",
    rawValue: 74000,
    yearIdx: 1,
    monthIdx: 2,
    spanCount: 1,
  });

  const presets = buildQuickComparePresets(anchor, {
    performanceData: perfData,
    budgetData: null,
    hasBudget: true,
  });

  assert.ok(presets.some((p) => p.id === "prev_period" && p.targetSnapshot.periodLabel === "May 26"));
  assert.ok(presets.some((p) => p.id === "prior_year" && p.targetSnapshot.periodLabel === "Jun 25"));
  assert.ok(presets.some((p) => p.id === "vs_budget_lazy" && p.requiresBudgetFetch === true));
  assert.equal(normalizeComparisonMetric("Total income").metricKey, "total_revenue");
});
