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
  assert.ok(
    analysis.drivers.added.some(
      (x) =>
        x.name === "Acme rebrand" &&
        x.client === "Acme Co" &&
        x.jobName === "Acme rebrand" &&
        x.displayLabel === "Acme Co — Acme rebrand" &&
        x.amountB === 18000
    )
  );
  assert.ok(
    analysis.drivers.removed.some(
      (x) =>
        x.name === "Beta discovery" &&
        x.client === "Beta Inc" &&
        x.jobName === "Beta discovery" &&
        x.amountA === 8000
    )
  );
  assert.ok(analysis.drivers.unchanged.some((x) => x.name === "Ongoing retainer" && x.client === "Alpha Ltd"));
  assert.equal(analysis.drivers.residualDelta, 0);
  assert.match(analysis.narrative, /Acme Co – Acme rebrand/);
  assert.match(analysis.narrative, /reconciled actuals/i);
  assert.equal(FORBIDDEN_SPREADSHEET_WORDS_RE.test(analysis.narrative), false);

  const clipText = formatComparisonSummaryText(analysis);
  assert.match(clipText, /Acme Co – Acme rebrand/);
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

test("Senior (Restricted) redaction masks payroll and dividend lines into restricted buckets while keeping visible revenue and expense drivers", () => {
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
    monthIdx: 1,
    targetDate: new Date(2026, 4, 1),
    subLines: [
      { key: "staff_non_del", label: "Staff costs - non-delivery", amount: 9000, ddType: "staffNonDel" },
      { key: "exp_non_del", label: "Other expenses - non-delivery", amount: 1000, ddType: "expNonDel" },
      { key: "dividends", label: "Dividends as salary", amount: 2000, ddType: "dividends" },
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
    monthIdx: 2,
    targetDate: new Date(2026, 5, 1),
    subLines: [
      { key: "staff_non_del", label: "Staff costs - non-delivery", amount: 9000, ddType: "staffNonDel" },
      { key: "exp_non_del", label: "Other expenses - non-delivery", amount: 3500, ddType: "expNonDel" },
      { key: "dividends", label: "Dividends as salary", amount: 2000, ddType: "dividends" },
    ],
  });

  // Salaries and dividends must NEVER appear in subLines or entities for Senior users
  assert.equal(ovhMay.subLines.some((s) => s.key === "staff_non_del" || s.key === "dividends"), false);
  assert.ok(ovhMay.subLines.some((s) => s.key === "restricted_overheads" && s.amount === 11000 && s.isRestrictedBucket === true));
  assert.ok(ovhMay.subLines.some((s) => s.key === "exp_non_del" && s.amount === 1000));
  assert.equal(ovhJun.entities.some((e) => e.name === "Alice Smith" || e.name === "Director dividend"), false);
  assert.ok(ovhJun.entities.some((e) => e.name === "Software" && e.amount === 3500));

  const res = analyzeFigureComparison([ovhMay, ovhJun], { isSenior: true });
  assert.equal(res.drivers.bridgeMode, "pnl_line_composite");
  assert.equal(res.drivers.subLineDiffs.some((s) => s.key === "staff_non_del" || s.key === "dividends"), false);
  assert.ok(res.drivers.changed.some((x) => x.name === "Software" && x.delta === 2500));
  assert.match(res.narrative, /Other expenses - non-delivery rose by £2,500/);
  assert.match(res.narrative, /hidden for your access level/i);
  assert.doesNotMatch(res.narrative, /Alice Smith|Director dividend|\b9,000\b|\b2,000\b/);

  // Operating profit under Senior must expand leaf revenue & expense accordions while keeping restricted buckets non-accordion
  const opDd = buildCompositeRowDeepDiveData({
    metricKey: "op_profit",
    rowLabel: "Operating profit",
    periodLabel: "Jun 26",
    cellVal: 57500,
    subLines: [
      { key: "confirmed_revenue", label: "Confirmed revenue", amount: 68000, sign: 1, ddType: "confRev" },
      { key: "staff_non_del", label: "Less: Staff costs - non-delivery", amount: -9000, sign: -1, ddType: "staffNonDel" },
      { key: "exp_non_del", label: "Less: Other expenses - non-delivery", amount: -3500, sign: -1, ddType: "expNonDel" },
      { key: "dividends", label: "Less: Dividends as salary", amount: -2000, sign: -1, ddType: "dividends" },
    ],
    keyData,
    yearIndex: 1,
    monthIndex: 2,
    targetDate: new Date(2026, 5, 1),
    isSenior: true,
  });
  const restrictedSec = opDd.sections.find((s) => s.key === "restricted_overheads");
  assert.ok(restrictedSec);
  assert.equal(restrictedSec.amount, -11000);
  assert.equal(restrictedSec.isAccordion, false);
  assert.equal(restrictedSec.items.length, 0);
  const revSec = opDd.sections.find((s) => s.key === "confirmed_revenue");
  assert.ok(revSec && revSec.isAccordion === true && revSec.items.length > 0);
  const expSec = opDd.sections.find((s) => s.key === "exp_non_del");
  assert.ok(expSec && expSec.isAccordion === true && expSec.items.some((it) => it.name === "Software" && it.amount === -3500));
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

test("job comparison includes end-client in summary and disambiguates identical job names across clients", () => {
  const keyData = {
    currencySymbol: "£",
    thousandsSeparator: ",",
    outgoingsMeta: { mode: "Revenue", directCostsMode: "Contractors" },
    jobs: {
      confirmed: [
        {
          id: "k1",
          jobName: "Klaviyo Support",
          client: "Wild Cosmetics Ltd",
          type: "Confirmed",
          projectRetainer: "Project",
          startDate: "2026-10-01",
          endDate: "2026-10-31",
          revenue: 3396,
          directCosts: 0,
        },
        {
          id: "k1_nov",
          jobName: "Klaviyo Support",
          client: "Wild Cosmetics Ltd",
          type: "Confirmed",
          projectRetainer: "Project",
          startDate: "2026-11-01",
          endDate: "2026-11-30",
          revenue: 9850,
          directCosts: 0,
        },
        {
          id: "k2_nov",
          jobName: "Klaviyo Support",
          client: "Glow Skincare Ltd",
          type: "Confirmed",
          projectRetainer: "Project",
          startDate: "2026-11-01",
          endDate: "2026-11-30",
          revenue: 2600,
          directCosts: 0,
        },
      ],
      pipeline: [],
    },
  };

  const octSnap = createFigureSnapshot({
    sourceType: "performance_fy",
    sourceBadge: "Performance",
    label: "Confirmed revenue",
    fyLabel: "FY27",
    periodLabel: "Oct 26",
    periodKey: "FY27::m_6",
    rawValue: 3396,
    yearIdx: 1,
    monthIdx: 6,
    keyData,
    targetDate: new Date(2026, 9, 1),
  });
  const novSnap = createFigureSnapshot({
    sourceType: "performance_fy",
    sourceBadge: "Performance",
    label: "Confirmed revenue",
    fyLabel: "FY27",
    periodLabel: "Nov 26",
    periodKey: "FY27::m_7",
    rawValue: 12450,
    yearIdx: 1,
    monthIdx: 7,
    keyData,
    targetDate: new Date(2026, 10, 1),
  });

  const res = analyzeFigureComparison([octSnap, novSnap]);
  assert.ok(
    res.drivers.changed.some(
      (x) => x.client === "Wild Cosmetics Ltd" && x.jobName === "Klaviyo Support" && x.delta === 6454
    )
  );
  assert.ok(
    res.drivers.added.some(
      (x) => x.client === "Glow Skincare Ltd" && x.jobName === "Klaviyo Support" && x.amountB === 2600
    )
  );
  assert.match(res.narrative, /Wild Cosmetics Ltd – Klaviyo Support/);
  assert.match(res.narrative, /Glow Skincare Ltd – Klaviyo Support/);
  assert.equal(FORBIDDEN_SPREADSHEET_WORDS_RE.test(res.narrative), false);
});

test("staff cost comparisons tag employees and contractors in summary while leaving non-person lines untagged", () => {
  const keyData = {
    currencySymbol: "£",
    thousandsSeparator: ",",
    outgoingsMeta: {
      mode: "Revenue",
      directCostsMode: "Contractors",
      salariesDel: { 0: new Array(12).fill(0) },
      makingUpCosBase: { 0: [500, 1200, ...new Array(10).fill(0)] },
    },
    salaries: {
      staff: [
        { name: "Jane Doe", role: "Lead", deliveryPct: "100%", actualAnnualCost: 48000 },
        { name: "Sam Lee", role: "Dev", deliveryPct: "100%", actualAnnualCost: 36000 },
      ],
    },
    outgoings: {
      headers: {
        1: ["Apr 26", "May 26", "Jun 26", "Jul 26", "Aug 26", "Sep 26", "Oct 26", "Nov 26", "Dec 26", "Jan 27", "Feb 27", "Mar 27"],
      },
      contractors: [
        {
          name: "Alex Freelance",
          deliveryPct: "100%",
          allocations: { 1: [1000, 3500, ...new Array(10).fill(0)] },
          rawAllocations: { 1: [1000, 3500, ...new Array(10).fill(0)] },
        },
      ],
      dividends: [],
      expenses: [],
    },
    jobs: {
      confirmed: [
        {
          id: "dc1",
          jobName: "Purchase Order #8672",
          client: "Acme Co",
          type: "Confirmed",
          projectRetainer: "Project",
          startDate: "2026-05-01",
          endDate: "2026-05-31",
          revenue: 5000,
          directCosts: 900,
        },
      ],
      pipeline: [],
    },
  };

  // Set salariesDel accurately for May (idx 1) so Employment allowance stays out
  keyData.outgoingsMeta.salariesDel[0][0] = 7000;
  keyData.outgoingsMeta.salariesDel[0][1] = 8500;

  const aprSnap = createFigureSnapshot({
    sourceType: "performance_fy",
    label: "Staff costs - delivery",
    fyLabel: "FY27",
    periodLabel: "Apr 26",
    periodKey: "FY27::m_0",
    rawValue: 8500,
    yearIdx: 1,
    monthIdx: 0,
    keyData,
    targetDate: new Date(2026, 3, 1),
  });

  // Simulate salary bump + contractor increase in May 26 + direct cost job
  keyData.salaries.staff[0].actualAnnualCost = 66000; // +1500/mo in May if separated, wait let's adjust contractor vs employee cleanly via direct items snapshot
  const aprClean = createFigureSnapshot({
    sourceType: "performance_fy",
    label: "Staff costs - delivery",
    fyLabel: "FY27",
    periodLabel: "Apr 26",
    periodKey: "FY27::m_0",
    rawValue: 8500,
    deepDiveData: {
      title: "Delivery staff costs",
      period: "Apr 26",
      total: 8500,
      items: [],
      sections: [
        { key: "salaries", title: "Salaries", amount: 7000, isAccordion: true, items: [{ name: "Jane Doe", role: "Lead", staffKind: "employee", amount: 4000 }, { name: "Employment allowance", role: "", amount: 500 }] },
        { key: "contractors", title: "Contractors", amount: 1000, isAccordion: true, items: [{ name: "Alex Freelance", staffKind: "contractor", amount: 1000 }] },
        { key: "cos", title: "Making up CoS", amount: 500, isAccordion: false, items: [] },
      ],
    },
  });

  const mayClean = createFigureSnapshot({
    sourceType: "performance_fy",
    label: "Staff costs - delivery",
    fyLabel: "FY27",
    periodLabel: "May 26",
    periodKey: "FY27::m_1",
    rawValue: 13400,
    deepDiveData: {
      title: "Delivery staff costs",
      period: "May 26",
      total: 13400,
      items: [],
      sections: [
        { key: "salaries", title: "Salaries", amount: 8500, isAccordion: true, items: [{ name: "Jane Doe", role: "Lead", staffKind: "employee", amount: 6500 }, { name: "Employment allowance", role: "", amount: 500 }] },
        { key: "contractors", title: "Contractors", amount: 4400, isAccordion: true, items: [{ name: "Alex Freelance", staffKind: "contractor", amount: 3500 }, { name: "Acme Co – Purchase Order #8672", client: "Acme Co", jobName: "Purchase Order #8672", isJobDirectCost: true, amount: 900 }] },
        { key: "cos", title: "Making up CoS", amount: 500, isAccordion: false, items: [] },
      ],
    },
  });

  const res = analyzeFigureComparison([aprClean, mayClean]);
  assert.equal(res.drivers.changed.find((x) => x.name === "Jane Doe")?.staffKind, "employee");
  assert.equal(res.drivers.changed.find((x) => x.name === "Alex Freelance")?.staffKind, "contractor");
  assert.equal(res.drivers.added.find((x) => x.jobName === "Purchase Order #8672")?.staffKind, "");
  assert.equal(res.drivers.unchanged.find((x) => x.name === "Employment allowance")?.staffKind, "");
  assert.match(res.narrative, /Jane Doe \(employee\)/);
  assert.match(res.narrative, /Alex Freelance \(contractor\)/);
  assert.match(res.narrative, /Acme Co – Purchase Order #8672/);
  assert.doesNotMatch(res.narrative, /Purchase Order #8672 \(contractor\)/);
  assert.doesNotMatch(res.narrative, /Employment allowance \(employee\)/);

  const clip = formatComparisonSummaryText(res);
  assert.match(clip, /Jane Doe \(employee\)/);
  assert.match(clip, /Alex Freelance \(contractor\)/);

  // Also test inferred section-based tagging when staffKind isn't pre-populated on raw entity
  assert.ok(aprSnap.entities.some((e) => e.name === "Jane Doe" && e.staffKind === "employee"));
  assert.ok(aprSnap.entities.some((e) => e.name === "Alex Freelance" && e.staffKind === "contractor"));
  assert.equal(aprSnap.entities.find((e) => e.name === "Making up CoS")?.staffKind || "", "");
});

test("closing balance comparison explains intervening cash inflows and outflows rather than Net cash movement or Opening balance", () => {
  const buildTimeline = () => ({
    sectionKey: "excl",
    months: [
      {
        monthIdx: 0,
        periodLabel: "Jan 27",
        opening: 5000,
        net: 4798,
        closing: 9798,
        lines: [
          {
            key: "cashConfInflow",
            label: "Confirmed cash incoming",
            ddType: "cashConfInflow",
            amount: 24798,
            entities: [{ name: "Retainer Jan", client: "Alpha Ltd", amount: 24798 }],
          },
          {
            key: "cashSalaries",
            label: "Salaries",
            ddType: "cashSalaries",
            amount: -15000,
            entities: [
              { name: "Net Payroll", amount: -11000 },
              { name: "HMRC (PAYE & NICs)", amount: -4000 },
            ],
          },
          {
            key: "cashOutgoings",
            label: "Other expenses",
            ddType: "cashOutgoings",
            amount: -5000,
            entities: [{ name: "Office rent", amount: -5000 }],
          },
        ],
      },
      {
        monthIdx: 1,
        periodLabel: "Feb 27",
        opening: 9798,
        net: -10341,
        closing: -543,
        lines: [
          {
            key: "cashConfInflow",
            label: "Confirmed cash incoming",
            ddType: "cashConfInflow",
            amount: 22000,
            entities: [
              { name: "Platform build", client: "Beta Co", amount: 15000 },
              { name: "Support retainer", client: "Alpha Ltd", amount: 7000 },
            ],
          },
          {
            key: "cashSalaries",
            label: "Salaries",
            ddType: "cashSalaries",
            amount: -14500,
            entities: [
              { name: "Net Payroll", amount: -10500 },
              { name: "HMRC (PAYE & NICs)", amount: -4000 },
            ],
          },
          {
            key: "cashTaxes",
            label: "Tax payments",
            ddType: "cashTaxes",
            amount: -9800,
            flatBreakdown: { baseItems: [{ title: "VAT", amount: -9800 }], adjTotal: 0 },
            entities: [{ name: "VAT", amount: -9800 }],
          },
          {
            key: "cashOutgoings",
            label: "Other expenses",
            ddType: "cashOutgoings",
            amount: -8041,
            entities: [
              { name: "Software", amount: -3200 },
              { name: "Office rent", amount: -4841 },
            ],
          },
        ],
      },
      {
        monthIdx: 2,
        periodLabel: "Mar 27",
        opening: -543,
        net: 4543,
        closing: 4000,
        lines: [
          {
            key: "cashConfInflow",
            label: "Confirmed cash incoming",
            ddType: "cashConfInflow",
            amount: 26543,
            entities: [{ name: "Q1 milestone", client: "Gamma PLC", amount: 26543 }],
          },
          {
            key: "cashSalaries",
            label: "Salaries",
            ddType: "cashSalaries",
            amount: -14500,
            entities: [{ name: "Net Payroll", amount: -14500 }],
          },
          {
            key: "cashOutgoings",
            label: "Other expenses",
            ddType: "cashOutgoings",
            amount: -7500,
            entities: [{ name: "Software", amount: -7500 }],
          },
        ],
      },
    ],
  });

  const timeline = buildTimeline();
  const janSnap = createFigureSnapshot({
    sourceType: "cash_excl",
    label: "Closing balance",
    isCash: true,
    periodLabel: "Jan 27",
    periodKey: "cash_excl::m_0",
    rawValue: 9798,
    displayValue: "£9,798",
    monthIdx: 0,
    cashBridgeTimeline: timeline,
  });
  const febSnap = createFigureSnapshot({
    sourceType: "cash_excl",
    label: "Closing balance",
    isCash: true,
    periodLabel: "Feb 27",
    periodKey: "cash_excl::m_1",
    rawValue: -543,
    displayValue: "-£543",
    monthIdx: 1,
    cashBridgeTimeline: timeline,
  });
  const marSnap = createFigureSnapshot({
    sourceType: "cash_excl",
    label: "Closing balance",
    isCash: true,
    periodLabel: "Mar 27",
    periodKey: "cash_excl::m_2",
    rawValue: 4000,
    displayValue: "£4,000",
    monthIdx: 2,
    cashBridgeTimeline: timeline,
  });

  // 1. Pairwise Feb vs Jan
  const pairRes = analyzeFigureComparison([janSnap, febSnap]);
  assert.equal(pairRes.drivers.bridgeMode, "cash_balance_window");
  assert.equal(pairRes.drivers.windowLabel, "Feb 27");
  assert.equal(pairRes.drivers.totalInflows, 22000);
  assert.equal(pairRes.drivers.totalOutflows, -32341);
  assert.equal(pairRes.drivers.windowNet, -10341);
  assert.equal(pairRes.drivers.startBalance + pairRes.drivers.windowNet, pairRes.drivers.endBalance);
  assert.doesNotMatch(pairRes.narrative, /The largest drivers were Net cash movement/i);
  assert.doesNotMatch(pairRes.narrative, /\bOpening balance\b/i);
  assert.match(pairRes.narrative, /Salaries/);
  assert.match(pairRes.narrative, /Tax payments.*VAT/);
  assert.match(pairRes.narrative, /Other expenses/);

  const clip = formatComparisonSummaryText(pairRes);
  assert.match(clip, /Cashflow movements \(Feb 27\):/);
  assert.match(clip, /Largest cash outflows:/);

  // 2. Multi-month span Jan -> Mar aggregates Feb + Mar
  const spanRes = analyzeFigureComparison([janSnap, marSnap]);
  assert.equal(spanRes.drivers.bridgeMode, "cash_balance_window");
  assert.equal(spanRes.drivers.windowLabel, "Feb 27 – Mar 27");
  assert.equal(spanRes.drivers.totalInflows, 48543);
  assert.equal(spanRes.drivers.totalOutflows, -54341);
  assert.equal(spanRes.drivers.windowNet, -5798);

  // 3. Senior redaction allows cash inflows & expenses while masking payroll breakdown items
  const seniorRes = analyzeFigureComparison([janSnap, febSnap], { isSenior: true });
  assert.equal(seniorRes.drivers.bridgeMode, "cash_balance_window");
  assert.ok(seniorRes.drivers.bridgeLines.some((l) => l.label === "Salaries" && l.amount === -14500));
  assert.equal(seniorRes.drivers.cashOutflows.some((e) => e.name === "Net Payroll" || e.name === "HMRC (PAYE & NICs)"), false);
  assert.ok(seniorRes.drivers.cashOutflows.some((e) => e.name === "Office rent"));
});

test("cross-series Excl vs Incl Closing balance decomposes cumulative pipeline inflows and net cash movement avoids +2x drift", () => {
  const exclTimeline = {
    sectionKey: "excl",
    months: [
      {
        monthIdx: 0,
        periodLabel: "Jan 27",
        opening: 5000,
        net: 5000,
        closing: 10000,
        lines: [
          {
            key: "cashConfInflow",
            label: "Confirmed cash incoming",
            ddType: "cashConfInflow",
            amount: 15000,
            entities: [{ name: "Core Retainer", client: "Alpha Ltd", amount: 15000 }],
          },
          {
            key: "cashOutgoings",
            label: "Other expenses",
            ddType: "cashOutgoings",
            amount: -10000,
            entities: [{ name: "Software", amount: -10000 }],
          },
        ],
      },
    ],
  };

  const inclTimeline = {
    sectionKey: "incl",
    months: [
      {
        monthIdx: 0,
        periodLabel: "Jan 27",
        opening: 5000,
        net: 12500,
        closing: 17500,
        lines: [
          ...exclTimeline.months[0].lines,
          {
            key: "cashPipeInflow",
            label: "Pipeline cash incoming",
            ddType: "cashPipeInflow",
            amount: 9000,
            entities: [{ name: "New Pitch", client: "Delta Ltd", amount: 9000 }],
          },
          {
            key: "cashDirCosts",
            label: "Direct costs",
            ddType: "cashDirCosts",
            amount: -1500,
            entities: [{ name: "Pass-through Print", client: "Delta Ltd", amount: -1500 }],
          },
        ],
      },
    ],
  };

  const exclClose = createFigureSnapshot({
    sourceType: "cash_excl",
    sourceBadge: "Cashflow (excl. pipeline)",
    label: "Closing balance",
    isCash: true,
    periodLabel: "Jan 27",
    periodKey: "cash_excl::m_0",
    rawValue: 10000,
    monthIdx: 0,
    cashBridgeTimeline: exclTimeline,
  });

  const inclClose = createFigureSnapshot({
    sourceType: "cash_incl",
    sourceBadge: "Cashflow (incl. pipeline)",
    label: "Closing balance",
    isCash: true,
    periodLabel: "Jan 27",
    periodKey: "cash_incl::m_0",
    rawValue: 17500,
    monthIdx: 0,
    cashBridgeTimeline: inclTimeline,
  });

  const crossRes = analyzeFigureComparison([exclClose, inclClose]);
  assert.equal(crossRes.delta, 7500);
  assert.ok(crossRes.drivers.added.some((x) => x.client === "Delta Ltd" && x.jobName === "New Pitch" && x.amountB === 9000));
  assert.match(crossRes.narrative, /Delta Ltd – New Pitch/);

  // Net cash movement single-cell popover decomposition must preserve signed negative cellValue (no +2x Manual adjustment)
  const netDd = buildCompositeRowDeepDiveData({
    metricKey: "cash_net",
    rowLabel: "Net cash movement",
    periodLabel: "Jan 27",
    cellVal: -9800,
    subLines: [
      {
        key: "cashTaxes",
        label: "Tax payments",
        amount: -9800,
        ddType: "cashTaxes",
        flatBreakdown: { baseItems: [{ title: "VAT", amount: -9800 }], adjTotal: 0 },
      },
    ],
    keyData: { vatRate: 0.2 },
    yearIndex: 1,
    monthIndex: 0,
  });
  const taxSec = netDd.sections.find((s) => s.key === "cashTaxes");
  assert.ok(taxSec);
  assert.equal(taxSec.items.some((it) => String(it.name || "").includes("Manual adjustment")), false);
  assert.ok(taxSec.items.some((it) => it.name === "VAT" && it.amount === -9800));
});

function buildPnlSampleRows(valuesMap) {
  return [
    { label: "Confirmed revenue", value: valuesMap.conf || 0 },
    { label: "Pipeline revenue", value: valuesMap.pipe || 0 },
    { label: "Total revenue", value: (valuesMap.conf || 0) + (valuesMap.pipe || 0) },
    { label: "Staff costs - delivery", value: valuesMap.staffDel || 0 },
    { label: "Other expenses - delivery", value: valuesMap.expDel || 0 },
    { label: "Total costs of sale", value: (valuesMap.staffDel || 0) + (valuesMap.expDel || 0) },
    { label: "Gross profit", value: valuesMap.gp || 0 },
    { label: "Staff costs - non-delivery", value: valuesMap.staffNonDel || 0 },
    { label: "Other expenses - non-delivery", value: valuesMap.expNonDel || 0 },
    { label: "Dividends as salary", value: valuesMap.div || 0 },
    { label: "Total overheads", value: (valuesMap.staffNonDel || 0) + (valuesMap.expNonDel || 0) + (valuesMap.div || 0) },
    { label: "Operating profit", value: valuesMap.op || 0 },
  ];
}

test("2-figure Operating profit comparison builds leaf P&L bridge and never cites Gross profit or Total overheads as drivers", () => {
  const keyData = makeSampleKeyData();
  const mayRows = buildPnlSampleRows({
    conf: 58000,
    pipe: 6000,
    staffDel: 7000,
    gp: 57000,
    staffNonDel: 3000,
    expNonDel: 1000,
    div: 2000,
    op: 51000,
  });
  const junRows = buildPnlSampleRows({
    conf: 68000,
    pipe: 6000,
    staffDel: 7000,
    gp: 67000,
    staffNonDel: 3000,
    expNonDel: 3500,
    div: 2000,
    op: 58500,
  });

  const mayOp = createFigureSnapshot({
    sourceType: "performance_fy",
    label: "Operating profit",
    fyLabel: "FY27",
    periodLabel: "May 26",
    periodKey: "FY27::m_1",
    rawValue: 51000,
    periodStatus: "actual",
    yearIdx: 1,
    monthIdx: 1,
    keyData,
    targetDate: new Date(2026, 4, 1),
    rowsForComposite: mayRows,
    readCompositeRowValue: (r) => r.value,
  });
  const junOp = createFigureSnapshot({
    sourceType: "performance_fy",
    label: "Operating profit",
    fyLabel: "FY27",
    periodLabel: "Jun 26",
    periodKey: "FY27::m_2",
    rawValue: 58500,
    periodStatus: "forecast",
    yearIdx: 1,
    monthIdx: 2,
    keyData,
    targetDate: new Date(2026, 5, 1),
    rowsForComposite: junRows,
    readCompositeRowValue: (r) => r.value,
  });

  const res = analyzeFigureComparison([mayOp, junOp]);
  assert.equal(res.drivers.bridgeMode, "pnl_profit_bridge");
  assert.equal(res.delta, 7500);
  assert.ok(res.drivers.pnlGroups.some((g) => g.groupKey === "revenue" && g.movers.some((m) => m.client === "Acme Co" && m.delta === 18000)));
  assert.ok(res.drivers.pnlGroups.some((g) => g.groupKey === "overheads" && g.movers.some((m) => m.name === "Software" && m.lineDelta === 2500 && m.delta === -2500)));

  // Never cite Gross profit or Total overheads as drivers
  assert.doesNotMatch(res.narrative, /Gross profit|Total overheads|Total revenue|Total costs of sale/i);
  assert.match(res.narrative, /Confirmed revenue rose by £10,000/);
  assert.match(res.narrative, /higher Software \(\+£2,500 overhead\)/);
  assert.doesNotMatch(res.narrative, /Software \(-£2,500\)/);
  assert.equal(FORBIDDEN_SPREADSHEET_WORDS_RE.test(res.narrative), false);

  const clip = formatComparisonSummaryText(res);
  assert.match(clip, /Operating profit bridge:/);
  assert.equal(FORBIDDEN_SPREADSHEET_WORDS_RE.test(clip), false);
});

test("2-figure Gross profit and Total overheads comparisons separate revenue/cos movers and keep cost polarity accurate", () => {
  const keyData = makeSampleKeyData();
  const mayRows = buildPnlSampleRows({
    conf: 58000,
    pipe: 6000,
    staffDel: 7000,
    gp: 57000,
    staffNonDel: 3000,
    expNonDel: 1000,
    div: 2000,
    op: 51000,
  });
  const junRows = buildPnlSampleRows({
    conf: 68000,
    pipe: 6000,
    staffDel: 7000,
    gp: 67000,
    staffNonDel: 3000,
    expNonDel: 3500,
    div: 2000,
    op: 58500,
  });

  const mayGp = createFigureSnapshot({
    sourceType: "performance_fy",
    label: "Gross profit",
    fyLabel: "FY27",
    periodLabel: "May 26",
    periodKey: "FY27::m_1",
    rawValue: 57000,
    yearIdx: 1,
    monthIdx: 1,
    keyData,
    targetDate: new Date(2026, 4, 1),
    rowsForComposite: mayRows,
    readCompositeRowValue: (r) => r.value,
  });
  const junGp = createFigureSnapshot({
    sourceType: "performance_fy",
    label: "Gross profit",
    fyLabel: "FY27",
    periodLabel: "Jun 26",
    periodKey: "FY27::m_2",
    rawValue: 67000,
    yearIdx: 1,
    monthIdx: 2,
    keyData,
    targetDate: new Date(2026, 5, 1),
    rowsForComposite: junRows,
    readCompositeRowValue: (r) => r.value,
  });

  const gpRes = analyzeFigureComparison([mayGp, junGp]);
  assert.equal(gpRes.drivers.bridgeMode, "pnl_profit_bridge");
  assert.equal(gpRes.delta, 10000);
  assert.doesNotMatch(gpRes.narrative, /Total revenue|Total costs of sale/i);
  assert.match(gpRes.narrative, /Confirmed revenue rose by £10,000/);

  const mayOvh = createFigureSnapshot({
    sourceType: "performance_fy",
    label: "Total overheads",
    fyLabel: "FY27",
    periodLabel: "May 26",
    periodKey: "FY27::m_1",
    rawValue: 6000,
    yearIdx: 1,
    monthIdx: 1,
    keyData,
    targetDate: new Date(2026, 4, 1),
    rowsForComposite: mayRows,
    readCompositeRowValue: (r) => r.value,
  });
  const junOvh = createFigureSnapshot({
    sourceType: "performance_fy",
    label: "Total overheads",
    fyLabel: "FY27",
    periodLabel: "Jun 26",
    periodKey: "FY27::m_2",
    rawValue: 8500,
    yearIdx: 1,
    monthIdx: 2,
    keyData,
    targetDate: new Date(2026, 5, 1),
    rowsForComposite: junRows,
    readCompositeRowValue: (r) => r.value,
  });

  const ovhRes = analyzeFigureComparison([mayOvh, junOvh]);
  assert.equal(ovhRes.drivers.bridgeMode, "pnl_line_composite");
  assert.equal(ovhRes.isFavorable, false);
  assert.match(ovhRes.narrative, /Other expenses - non-delivery rose by £2,500/);
  assert.match(ovhRes.narrative, /Software \(\+£2,500\)/);
  assert.equal(FORBIDDEN_SPREADSHEET_WORDS_RE.test(ovhRes.narrative), false);
});

test("Budget Operating profit applies negative sign to cost items and excludes unitemised revenue targets from item movers", () => {
  const budgetBreakdown = {
    useGpMethod: true,
    salaries: [
      {
        name: "Alice Smith",
        delPct: 0,
        months: [3000, 3000, ...new Array(10).fill(0)],
      },
    ],
    expenses: [
      {
        name: "Software",
        delPct: 0,
        months: [1000, 4000, ...new Array(10).fill(0)],
      },
    ],
  };

  const makeBudgetSnap = (mIdx, label, rev, exp, op) =>
    createFigureSnapshot({
      sourceType: "budget",
      sourceBadge: "Budget",
      label: "Operating profit",
      fyLabel: "FY27",
      periodLabel: label,
      periodKey: `FY27::m_${mIdx}`,
      rawValue: op,
      periodStatus: "budget",
      yearIdx: 0,
      monthIdx: mIdx,
      budgetBreakdown,
      rowsForComposite: [
        { label: "Confirmed revenue", ddType: "confRev", data: [rev, rev] },
        { label: "Staff costs - non-delivery", ddType: "staffNonDel", data: [3000, 3000] },
        { label: "Other expenses - non-delivery", ddType: "expNonDel", data: [exp, exp] },
        { label: "Operating profit", data: [op, op] },
      ],
      readCompositeRowValue: (r) => r.data[0],
    });

  const apr = makeBudgetSnap(0, "Apr 26", 50000, 1000, 46000);
  const may = makeBudgetSnap(1, "May 26", 62000, 4000, 55000);
  const res = analyzeFigureComparison([apr, may]);

  assert.equal(res.drivers.bridgeMode, "pnl_profit_bridge");
  // Software rose by £3,000 -> profit impact MUST be -3000 (not +3000!)
  const sw = res.drivers.changed.find((x) => x.name === "Software");
  assert.ok(sw);
  assert.equal(sw.lineDelta, 3000);
  assert.equal(sw.delta, -3000);

  // Unitemised Budget Confirmed revenue stays in pnlGroups lines and must NOT appear in entity movers
  assert.equal(res.drivers.added.some((x) => x.name === "Confirmed revenue"), false);
  assert.equal(res.drivers.changed.some((x) => x.name === "Confirmed revenue"), false);
  assert.ok(res.drivers.unitemizedLineLabels.includes("Confirmed revenue"));
  assert.match(res.narrative, /Confirmed revenue rose by £12,000/);
  assert.match(res.narrative, /higher Software \(\+£3,000 overhead\)/);
  assert.match(res.narrative, /tracked at line level/i);
});

test("3+ figure Operating profit selection produces causal summary, P&L line trends, swings with zero-absent min, and split contributors", () => {
  const keyData = makeSampleKeyData();
  const makeOpMonth = (mIdx, label, vals) =>
    createFigureSnapshot({
      sourceType: "performance_fy",
      label: "Operating profit",
      fyLabel: "FY27",
      periodLabel: label,
      periodKey: `FY27::m_${mIdx}`,
      rawValue: vals.op,
      periodStatus: "forecast",
      yearIdx: 1,
      monthIdx: mIdx,
      keyData,
      targetDate: new Date(2026, 3 + mIdx, 1),
      rowsForComposite: buildPnlSampleRows(vals),
      readCompositeRowValue: (r) => r.value,
    });

  // Apr (m=0), May (m=1), Jun (m=2), Jul (m=3) where Jul returns to same profit as Apr to exercise trough->peak causal fallback too!
  const apr = makeOpMonth(0, "Apr 26", { conf: 50000, pipe: 0, staffDel: 7000, gp: 43000, staffNonDel: 3000, expNonDel: 1000, div: 2000, op: 37000 });
  const may = makeOpMonth(1, "May 26", { conf: 58000, pipe: 6000, staffDel: 7000, gp: 57000, staffNonDel: 3000, expNonDel: 1000, div: 2000, op: 51000 });
  const jun = makeOpMonth(2, "Jun 26", { conf: 68000, pipe: 6000, staffDel: 7000, gp: 67000, staffNonDel: 3000, expNonDel: 3500, div: 2000, op: 58500 });
  const jul = makeOpMonth(3, "Jul 26", { conf: 50000, pipe: 0, staffDel: 7000, gp: 43000, staffNonDel: 3000, expNonDel: 1000, div: 2000, op: 37000 });

  const multiRes = analyzeFigureComparison([apr, may, jun, jul]);
  assert.equal(multiRes.mode, "multi_same_metric");
  assert.doesNotMatch(multiRes.narrative, /Gross profit|Total overheads/i);
  assert.match(multiRes.narrative, /Apr 26 to Jun 26 spread reflected/i);
  assert.ok(multiRes.multiSubLineSummary.some((s) => s.key === "confirmed_revenue"));
  assert.ok(multiRes.biggestSwings.some((s) => s.client === "Acme Co" && s.rawMin === 0 && s.rawMax === 18000 && s.spread === 18000));
  assert.equal(multiRes.topContributors.length, 0);
  assert.ok(multiRes.topRevenueContributors.some((c) => c.client === "Alpha Ltd" && c.rawTotal === 200000));
  assert.ok(multiRes.topCostContributors.some((c) => c.name === "Software" && c.total === 6500));
  assert.equal(multiRes.stepTransitions.every((st) => !st.subLineDiffs.some((sl) => /Gross profit|Total overheads/i.test(sl.label))), true);

  const clip = formatComparisonSummaryText(multiRes);
  assert.match(clip, /P&L line trends:/);
  assert.match(clip, /Biggest swings across periods:/);
  assert.equal(FORBIDDEN_SPREADSHEET_WORDS_RE.test(clip), false);
});
