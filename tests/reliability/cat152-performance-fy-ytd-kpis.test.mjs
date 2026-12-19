import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import {
  computeDefaultYtdMonthCount,
  classifyPerformanceFyPhase,
  isTargetBasedNbActiveForFy,
  resolvePerformanceFyKpiMode,
  computePerformanceYtdKpis,
  computePerformanceFyKpis,
} from "../../utils/performanceKpisHelper.js";
import { redactPortalPerformanceForUser } from "../../utils/helpers.js";
import { buildPortalHomeAndPerformanceFromSeries } from "../../services/metricSeriesService.js";
import { computeFyCalendar } from "../../services/tenantKeyInfoService.js";

resetOfflineHarness();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PMS_ROOT = path.resolve(__dirname, "../..");
const readRel = (rel) => fs.readFileSync(path.join(PMS_ROOT, rel), "utf8");

function buildMonthLabels(startYear, startMonth0, count = 12) {
  const names = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const out = [];
  for (let i = 0; i < count; i++) {
    const d = new Date(Date.UTC(startYear, startMonth0 + i, 1));
    out.push(`${names[d.getUTCMonth()]} ${String(d.getUTCFullYear()).slice(-2)}`);
  }
  return out;
}

function makePerfYear({
  id = "year1",
  yearIndex = 1,
  fyLabel = "FY26",
  startYear = 2025,
  startMonth0 = 3, // Apr
  statuses = Array(12).fill("Forecast"),
  confirmed = Array(12).fill(50000),
  pipeline = Array(12).fill(10000),
  nb = Array(12).fill(0),
  cos = Array(12).fill(25000),
  overheads = Array(12).fill(15000),
  isIncomeMode = false,
  isNoGrossProfitMode = false,
  nbToFindMeta = { mode: "manual", usesTargets: false, hasActiveTargets: false },
  staffRedacted = false,
} = {}) {
  const headerMonths = buildMonthLabels(startYear, startMonth0, 12);
  const totalRev = confirmed.map((c, i) => c + (pipeline[i] || 0) + (nb[i] || 0));
  const gp = totalRev.map((r, i) => r - (cos[i] || 0));
  const op = isNoGrossProfitMode
    ? totalRev.map((r, i) => r - (overheads[i] || 0))
    : gp.map((g, i) => g - (overheads[i] || 0));
  const sum = (arr) => arr.reduce((a, b) => a + (Number(b) || 0), 0);
  const fmt = (n) => (n < 0 ? `-£${Math.abs(Math.round(n)).toLocaleString("en-GB")}` : `£${Math.round(n).toLocaleString("en-GB")}`);

  const mkRow = (label, arr, isPct = false) => ({
    label,
    monthlyValues: arr.map((v) => (isPct ? `${Math.round(v * 100)}%` : fmt(v))),
    monthlyMath: arr,
    totalVal: isPct ? `${Math.round((arr[0] || 0) * 100)}%` : fmt(sum(arr)),
    totalMath: isPct ? arr[0] || 0 : sum(arr),
  });

  const revTerm = isIncomeMode ? "income" : "revenue";
  const rows = [
    mkRow(isIncomeMode ? "Confirmed income" : "Confirmed revenue", confirmed),
    mkRow(isIncomeMode ? "Pipeline income" : "Pipeline revenue", pipeline),
    mkRow(isIncomeMode ? "New business to find income" : "New business to find revenue", nb),
    mkRow(isIncomeMode ? "Total income" : "Total revenue", totalRev),
  ];

  if (isNoGrossProfitMode) {
    rows.push(
      {
        label: "Staff costs",
        monthlyValues: Array(12).fill(staffRedacted ? "—" : "£8,000"),
        monthlyMath: Array(12).fill(staffRedacted ? null : 8000),
        totalVal: staffRedacted ? "—" : "£96,000",
        totalMath: staffRedacted ? null : 96000,
      },
      mkRow("Total outgoings", overheads),
      mkRow(`Outgoings as % of ${revTerm}`, overheads.map((o, i) => (totalRev[i] ? o / totalRev[i] : 0)), true),
      mkRow("Operating profit", op),
      mkRow("Operating profit %", op.map((p, i) => (totalRev[i] ? p / totalRev[i] : 0)), true)
    );
  } else {
    rows.push(
      {
        label: "Staff costs - delivery",
        monthlyValues: Array(12).fill(staffRedacted ? "—" : "£15,000"),
        monthlyMath: Array(12).fill(staffRedacted ? null : 15000),
        totalVal: staffRedacted ? "—" : "£180,000",
        totalMath: staffRedacted ? null : 180000,
      },
      mkRow("Total costs of sale", cos),
      mkRow("Gross profit", gp),
      mkRow("Gross profit margin %", gp.map((g, i) => (totalRev[i] ? g / totalRev[i] : 0)), true),
      {
        label: "Staff costs - non-delivery",
        monthlyValues: Array(12).fill(staffRedacted ? "—" : "£8,000"),
        monthlyMath: Array(12).fill(staffRedacted ? null : 8000),
        totalVal: staffRedacted ? "—" : "£96,000",
        totalMath: staffRedacted ? null : 96000,
      },
      mkRow("Total overheads", overheads),
      mkRow(`Overheads as % of ${revTerm}`, overheads.map((o, i) => (totalRev[i] ? o / totalRev[i] : 0)), true),
      mkRow("Operating profit", op),
      mkRow("Operating profit %", op.map((p, i) => (totalRev[i] ? p / totalRev[i] : 0)), true)
    );
  }

  return {
    id,
    yearIndex,
    name: yearIndex === 0 ? "Historical Year" : `Year ${yearIndex}`,
    fyLabel,
    headerMonths,
    monthStatuses: statuses,
    statusValues: statuses,
    rows,
    nbToFindMeta,
  };
}

const DEFAULT_THRESHOLDS = [0.5, 0.45, 0, 0, 0, 0.309, 0, 0, 0, 0, 0.15, 0.05];

test("Cat152.1: YTD default cutoff and FY phase / mode resolution decision tree", () => {
  const fy26StatusesQ2 = [
    ...Array(5).fill("Actual"),
    ...Array(7).fill("Forecast"),
  ];
  const fy26CurrentQ2 = makePerfYear({
    id: "year1",
    yearIndex: 1,
    fyLabel: "FY26",
    startYear: 2025,
    startMonth0: 3, // Apr 25 – Mar 26
    statuses: fy26StatusesQ2,
    nbToFindMeta: { mode: "manual", usesTargets: false, hasActiveTargets: false },
  });

  // Sep 2025 -> month index 5 (M6 = Q2), previous calendar month is Aug 25 -> 5 months YTD
  const sep25 = new Date(2025, 8, 15);
  assert.equal(computeDefaultYtdMonthCount(fy26CurrentQ2, sep25), 5);
  assert.deepEqual(classifyPerformanceFyPhase(fy26CurrentQ2, sep25, 1), {
    phase: "current",
    currentMonthIdx0: 5,
    actualMonthsCount: 5,
    isFinalQuarter: false,
  });
  // Condition (c): current Q1-Q3 without targets -> fy_ytd_option1
  assert.equal(resolvePerformanceFyKpiMode(fy26CurrentQ2, sep25, 1), "fy_ytd_option1");

  // First month of FY (Apr 2025) -> fallback to 1 month YTD
  const apr25 = new Date(2025, 3, 10);
  assert.equal(computeDefaultYtdMonthCount(fy26CurrentQ2, apr25), 1);

  // Condition (b): current Q4 (Jan 2026 = month index 9) without targets -> fy_option1
  const jan26 = new Date(2026, 0, 10);
  const fy26Q4 = makePerfYear({
    id: "year1",
    yearIndex: 1,
    fyLabel: "FY26",
    startYear: 2025,
    startMonth0: 3,
    statuses: [...Array(9).fill("Actual"), ...Array(3).fill("Forecast")],
    nbToFindMeta: { mode: "manual", usesTargets: false, hasActiveTargets: false },
  });
  assert.equal(classifyPerformanceFyPhase(fy26Q4, jan26, 1).isFinalQuarter, true);
  assert.equal(resolvePerformanceFyKpiMode(fy26Q4, jan26, 1), "fy_option1");

  // Completed past FY & Historical Year 0 always -> fy_option1 even if nbToFindMeta says budget
  const pastFy = makePerfYear({
    id: "year1",
    yearIndex: 1,
    fyLabel: "FY25",
    startYear: 2024,
    startMonth0: 3,
    statuses: Array(12).fill("Actual"),
    nbToFindMeta: { mode: "budget", usesTargets: true, hasActiveTargets: true },
  });
  assert.equal(classifyPerformanceFyPhase(pastFy, sep25, 1).phase, "past");
  assert.equal(resolvePerformanceFyKpiMode(pastFy, sep25, 1), "fy_option1");

  const year0 = makePerfYear({
    id: "hist",
    yearIndex: 0,
    fyLabel: "Year 0",
    startYear: 2024,
    startMonth0: 3,
    statuses: Array(12).fill("Actual"),
    nbToFindMeta: { mode: "none", usesTargets: false, hasActiveTargets: false },
  });
  assert.equal(resolvePerformanceFyKpiMode(year0, sep25, 0), "fy_option1");

  // Condition (a): Gap to budget OR custom targets with active targets -> fy_option2
  const fy26BudgetNb = {
    ...fy26CurrentQ2,
    nbToFindMeta: { mode: "budget", usesTargets: true, hasActiveTargets: true },
  };
  assert.equal(isTargetBasedNbActiveForFy(fy26BudgetNb), true);
  assert.equal(resolvePerformanceFyKpiMode(fy26BudgetNb, sep25, 1), "fy_option2");

  const fy26CustomNb = {
    ...fy26CurrentQ2,
    nbToFindMeta: { mode: "custom", usesTargets: true, hasActiveTargets: true },
  };
  assert.equal(resolvePerformanceFyKpiMode(fy26CustomNb, sep25, 1), "fy_option2");

  // Target-based mode with NO active targets (e.g. £0 targets or all months closed) does NOT trigger fy_option2
  const fy26InactiveNb = {
    ...fy26CurrentQ2,
    nbToFindMeta: { mode: "budget", usesTargets: true, hasActiveTargets: false },
  };
  assert.equal(isTargetBasedNbActiveForFy(fy26InactiveNb), false);
  assert.equal(resolvePerformanceFyKpiMode(fy26InactiveNb, sep25, 1), "fy_ytd_option1");

  // Future FY without active targets -> future_booked (Option ii)
  const fy27Future = makePerfYear({
    id: "year2",
    yearIndex: 2,
    fyLabel: "FY27",
    startYear: 2026,
    startMonth0: 3,
    statuses: Array(12).fill("Forecast"),
    nbToFindMeta: { mode: "manual", usesTargets: false, hasActiveTargets: false },
  });
  assert.equal(classifyPerformanceFyPhase(fy27Future, sep25, 2).phase, "future");
  assert.equal(resolvePerformanceFyKpiMode(fy27Future, sep25, 2), "future_booked");

  // Future FY WITH active target-based NB -> fy_option2
  const fy27FutureBudget = {
    ...fy27Future,
    nbToFindMeta: { mode: "budget", usesTargets: true, hasActiveTargets: true },
  };
  assert.equal(resolvePerformanceFyKpiMode(fy27FutureBudget, sep25, 2), "fy_option2");
});

test("Cat152.2: Performance YTD Option 1 computes exact cards, RAG pills, YoY guards, and No-GP Monthly average fallback", () => {
  const prior = makePerfYear({
    id: "hist",
    yearIndex: 0,
    fyLabel: "FY25",
    startYear: 2024,
    startMonth0: 3,
    statuses: Array(12).fill("Actual"),
    confirmed: Array(12).fill(50000),
    pipeline: Array(12).fill(0),
    cos: Array(12).fill(25000), // 50% GP
    overheads: Array(12).fill(15000), // 30% OVH
  });
  const curr = makePerfYear({
    id: "year1",
    yearIndex: 1,
    fyLabel: "FY26",
    startYear: 2025,
    startMonth0: 3,
    statuses: [...Array(6).fill("Actual"), ...Array(6).fill("Forecast")],
    confirmed: Array(12).fill(60000),
    pipeline: Array(12).fill(0),
    cos: Array(12).fill(24000), // 60% GP
    overheads: Array(12).fill(18000), // 30% OVH -> 30% OP
    nbToFindMeta: { mode: "manual", usesTargets: false, hasActiveTargets: false },
  });

  const sep25 = new Date(2025, 8, 15);
  const res = computePerformanceYtdKpis({
    years: [prior, curr],
    activeYearIdx: 1,
    endMonthIdx: 6,
    data: { thresholds: DEFAULT_THRESHOLDS, mode: "Revenue" },
    thresholds: DEFAULT_THRESHOLDS,
    currencySymbol: "£",
    thousandsSeparator: ",",
    now: sep25,
  });

  assert.equal(res.cards.length, 4);
  assert.equal(res.periodBadge, "YTD · Apr–Sep 25");
  assert.equal(res.cards[0].title, "YTD revenue");
  assert.equal(res.cards[0].value, "£360,000");
  // Incomplete untargeted FY in Q2 -> must NOT show misleading "% of FY"
  assert.ok(!res.cards[0].subtitle.includes("% of FY"), "Must omit % of FY on incomplete untargeted FY");
  assert.ok(res.cards[0].subtitle.includes("+20% vs prior YTD"));

  assert.equal(res.cards[1].title, "YTD gross profit");
  assert.equal(res.cards[1].value, "£216,000");
  assert.equal(res.cards[1].inlinePill.text, "60%");
  assert.equal(res.cards[1].inlinePill.bg, "#d9ead3"); // >= 50%
  assert.ok(res.cards[1].subtitle.includes("+10pp vs prior YTD"));

  assert.equal(res.cards[2].title, "YTD overheads");
  assert.equal(res.cards[2].value, "£108,000");
  assert.equal(res.cards[2].inlinePill.text, "30%");

  assert.equal(res.cards[3].title, "YTD operating profit");
  assert.equal(res.cards[3].value, "£108,000");
  assert.equal(res.cards[3].valueColor, "#15803d");
  assert.equal(res.cards[3].inlinePill.text, "30%");

  // Negative prior profit guard (no bogus % YoY)
  const negPrior = makePerfYear({
    id: "hist",
    yearIndex: 0,
    fyLabel: "FY25",
    startYear: 2024,
    startMonth0: 3,
    statuses: Array(12).fill("Actual"),
    confirmed: Array(12).fill(20000),
    pipeline: Array(12).fill(0),
    cos: Array(12).fill(10000),
    overheads: Array(12).fill(15000), // -5000/mo OP
  });
  const negRes = computePerformanceYtdKpis({
    years: [negPrior, curr],
    activeYearIdx: 1,
    endMonthIdx: 6,
    data: { thresholds: DEFAULT_THRESHOLDS, mode: "Revenue" },
    thresholds: DEFAULT_THRESHOLDS,
    currencySymbol: "£",
    thousandsSeparator: ",",
    now: sep25,
  });
  assert.ok(negRes.cards[3].subtitle.includes("vs -£30,000 (prior YTD)"));

  // No-GP mode -> Card 2 is Monthly average, Card 3 is YTD outgoings
  const noGpCurr = makePerfYear({
    id: "year1",
    yearIndex: 1,
    fyLabel: "FY26",
    startYear: 2025,
    startMonth0: 3,
    statuses: Array(12).fill("Forecast"),
    confirmed: Array(12).fill(40000),
    pipeline: Array(12).fill(0),
    cos: Array(12).fill(0),
    overheads: Array(12).fill(25000),
    isNoGrossProfitMode: true,
    isIncomeMode: true,
  });
  const noGpRes = computePerformanceYtdKpis({
    years: [noGpCurr],
    activeYearIdx: 0,
    endMonthIdx: 4,
    data: { thresholds: DEFAULT_THRESHOLDS, mode: "Income" },
    thresholds: DEFAULT_THRESHOLDS,
    currencySymbol: "£",
    thousandsSeparator: ",",
    now: sep25,
  });
  assert.equal(noGpRes.cards[0].title, "YTD income");
  assert.equal(noGpRes.cards[1].title, "Monthly average");
  assert.equal(noGpRes.cards[1].value, "£40,000");
  assert.equal(noGpRes.cards[1].inlineSuffix, "/ mo");
  assert.equal(noGpRes.cards[2].title, "YTD outgoings");
});

test("Cat152.3: Performance FY modes (Option 2, Condition c YTD with note, Option ii future booked, Senior redaction)", () => {
  const sep25 = new Date(2025, 8, 15);

  // Option 2 (Gap to custom targets)
  const opt2Year = makePerfYear({
    id: "year1",
    yearIndex: 1,
    fyLabel: "FY26",
    startYear: 2025,
    startMonth0: 3,
    statuses: [...Array(5).fill("Actual"), ...Array(7).fill("Forecast")],
    confirmed: [50000, 50000, 50000, 50000, 50000, 40000, 40000, 30000, 20000, 10000, 0, 0],
    pipeline: [0, 0, 0, 0, 0, 10000, 10000, 10000, 10000, 10000, 10000, 10000],
    nb: [0, 0, 0, 0, 0, 0, 0, 10000, 20000, 30000, 40000, 40000],
    cos: Array(12).fill(20000),
    overheads: Array(12).fill(15000),
    nbToFindMeta: { mode: "custom", usesTargets: true, hasActiveTargets: true },
  });
  const opt2 = computePerformanceFyKpis({
    years: [opt2Year],
    activeYearIdx: 0,
    data: { thresholds: DEFAULT_THRESHOLDS, hasNBToFind: true },
    currencySymbol: "£",
    thousandsSeparator: ",",
    now: sep25,
  });
  assert.equal(opt2.mode, "fy_option2");
  assert.equal(opt2.contextNote, null);
  assert.equal(opt2.cards[1].title, "Revenue secured");
  assert.equal(opt2.cards[1].periodBadge, "Target: custom");
  assert.equal(opt2.cards[1].value, "65%"); // 390k / 600k = 65%
  assert.ok(opt2.cards[1].subtitle.includes("£70,000 pipeline"));
  assert.ok(opt2.cards[1].subtitle.includes("£140,000 to find"));
  assert.ok(opt2.cards[2].subtitle.includes("Overheads 30% of revenue (£180,000)"));
  assert.ok(opt2.cards[3].subtitle.includes("actual (5 mo)"));
  assert.ok(opt2.cards[3].subtitle.includes("forecast (7 mo)"));

  // Condition (c) YTD fallback with context note
  const condCYear = makePerfYear({
    id: "year1",
    yearIndex: 1,
    fyLabel: "FY26",
    startYear: 2025,
    startMonth0: 3,
    statuses: [...Array(5).fill("Actual"), ...Array(7).fill("Forecast")],
    confirmed: [50000, 50000, 50000, 50000, 50000, 0, 0, 0, 0, 0, 0, 0],
    pipeline: Array(12).fill(0),
    cos: Array(12).fill(20000),
    overheads: Array(12).fill(15000),
    nbToFindMeta: { mode: "manual", usesTargets: false, hasActiveTargets: false },
  });
  const condC = computePerformanceFyKpis({
    years: [condCYear],
    activeYearIdx: 0,
    data: { thresholds: DEFAULT_THRESHOLDS },
    currencySymbol: "£",
    thousandsSeparator: ",",
    now: sep25,
  });
  assert.equal(condC.mode, "fy_ytd_option1");
  assert.ok(condC.contextNote.includes("5 of 12 months through Aug 25"));
  assert.equal(condC.cards[0].periodBadge, "YTD · Apr–Aug 25");
  assert.equal(condC.cards[0].value, "£250,000");

  // Option ii: Future FY without active targets -> Booked so far (below break-even)
  const futureYear = makePerfYear({
    id: "year2",
    yearIndex: 2,
    fyLabel: "FY27",
    startYear: 2026,
    startMonth0: 3,
    statuses: Array(12).fill("Forecast"),
    confirmed: [10000, 10000, 10000, 0, 0, 0, 0, 0, 0, 0, 0, 0], // 30k
    pipeline: Array(12).fill(5000), // 60k
    cos: Array(12).fill(10000), // 120k
    overheads: Array(12).fill(15000), // 180k -> 300k forecast costs
    nbToFindMeta: { mode: "manual", usesTargets: false, hasActiveTargets: false },
  });
  const futureRes = computePerformanceFyKpis({
    years: [condCYear, futureYear],
    activeYearIdx: 1,
    data: { thresholds: DEFAULT_THRESHOLDS },
    currencySymbol: "£",
    thousandsSeparator: ",",
    now: sep25,
  });
  assert.equal(futureRes.mode, "future_booked");
  assert.ok(futureRes.contextNote.includes("FY27"));
  assert.equal(futureRes.cards[0].title, "Confirmed revenue");
  assert.equal(futureRes.cards[0].value, "£30,000");
  assert.equal(futureRes.cards[1].title, "Weighted pipeline");
  assert.equal(futureRes.cards[1].value, "£60,000");
  assert.equal(futureRes.cards[2].title, "Forecast costs");
  assert.equal(futureRes.cards[2].value, "£300,000");
  assert.equal(futureRes.cards[3].title, "Cost cover");
  assert.equal(futureRes.cards[3].value, "30%");
  assert.ok(futureRes.cards[3].subtitle.includes("£210,000 more needed to break even"));

  // Future FY above break-even
  const futureStrong = makePerfYear({
    id: "year2",
    yearIndex: 2,
    fyLabel: "FY27",
    startYear: 2026,
    startMonth0: 3,
    statuses: Array(12).fill("Forecast"),
    confirmed: Array(12).fill(20000), // 240k
    pipeline: Array(12).fill(10000), // 120k -> 360k combined
    cos: Array(12).fill(10000), // 120k
    overheads: Array(12).fill(15000), // 180k -> 300k forecast costs
    nbToFindMeta: { mode: "manual", usesTargets: false, hasActiveTargets: false },
  });
  const strongRes = computePerformanceFyKpis({
    years: [futureStrong],
    activeYearIdx: 0,
    data: { thresholds: DEFAULT_THRESHOLDS },
    currencySymbol: "£",
    thousandsSeparator: ",",
    now: sep25,
  });
  assert.equal(strongRes.cards[3].value, "120%");
  assert.equal(strongRes.cards[3].valueColor, "#15803d");
  assert.ok(strongRes.cards[3].subtitle.includes("£60,000 above break-even"));

  // Senior (Restricted) redaction preserves nbToFindMeta and never exposes staff costs
  const redacted = redactPortalPerformanceForUser(
    { years: [opt2Year] },
    { role: "Senior (Restricted)", isSenior: true }
  );
  assert.deepEqual(redacted.years[0].nbToFindMeta, opt2Year.nbToFindMeta);
  const redactedKpis = computePerformanceFyKpis({
    years: redacted.years,
    activeYearIdx: 0,
    data: { thresholds: DEFAULT_THRESHOLDS, hasNBToFind: true },
    currencySymbol: "£",
    thousandsSeparator: ",",
    now: sep25,
  });
  assert.equal(redactedKpis.mode, "fy_option2");
  for (const c of redactedKpis.cards) {
    assert.ok(!String(c.title).toLowerCase().includes("staff"));
    assert.ok(!String(c.subtitle).toLowerCase().includes("staff"));
  }
});

test("Cat152.4: buildPortalHomeAndPerformanceFromSeries populates nbToFindMeta per FY accurately", () => {
  const fyCalendar = computeFyCalendar("2025-04-01", { fyCount: 3 });
  const totalMonths = fyCalendar.months.length;
  const empty36 = () => Array(totalMonths).fill(0);
  const blank36 = () => Array(totalMonths).fill("");

  const r10 = blank36();
  const r12 = blank36();
  const r14 = blank36();
  const r18 = empty36();
  const r25 = Array(totalMonths).fill("Yes");

  // FY1 (2025-04): budget mode, active target in R12 (even though R18 === 0!)
  for (let m = 0; m < 12; m++) {
    r12[m] = 50000;
    r14[m] = -5000;
    r18[m] = 0;
  }
  // FY2 (2026-04): custom mode with active R10 target
  for (let m = 12; m < 24; m++) {
    r10[m] = 60000;
    r14[m] = 10000;
    r18[m] = 10000;
  }
  // FY3 (2027-04): budget mode explicitly ON, but £0 budget targets -> hasActiveTargets: false
  for (let m = 24; m < 36; m++) {
    r12[m] = 0;
    r18[m] = 0;
  }

  const dashRows = {};
  dashRows.R2 = Array(totalMonths).fill("Forecast");
  dashRows.R9 = Array(totalMonths).fill(50000);
  dashRows.R18 = Array(totalMonths).fill(30000);
  dashRows.R30 = Array(totalMonths).fill(15000);

  const built = buildPortalHomeAndPerformanceFromSeries({
    series: {
      fyCount: 3,
      fyStartIso: "2025-04-01",
      fyCalendar,
      year0Yms: buildMonthLabels(2024, 3, 12).map((_, i) => `2024-${String(((3 + i) % 12) + 1).padStart(2, "0")}`),
      bridgeOffsetYears: 0,
      scopes: {
        dashboard: {
          rowsByKey: dashRows,
          fyTotalsByFy: [{}, {}, {}],
          labelsByKey: {},
        },
        year0: {
          rowsByKey: { R2: Array(12).fill("Actual"), R9: Array(12).fill(40000) },
          fyTotalsByFy: [{}],
          labelsByKey: {},
        },
        nb_to_find: {
          rowsByKey: { R10: r10, R12: r12, R14: r14, R18: r18, R25: r25 },
          fyTotalsByFy: [{}, {}, {}],
          labelsByKey: {},
        },
      },
      nbToFindResult: { R10: r10, R12: r12, R14: r14, R18: r18, R25: r25 },
      tenantKeyInfo: { currency_symbol: "£", thousands_separator: ",", revenue_or_income_mode: "Revenue" },
      inputs: {
        nbToFindRow: {
          use_targets: "Yes",
          use_budget_for_targets: "Yes",
          budget_rollups: {
            targetsConfig: {
              useBudgetByFy: {
                "2025-04": true,
                "2026-04": false,
                "2027-04": true,
              },
            },
          },
        },
      },
    },
    featureFlags: { showStaffCostsRatio: "Yes", showCashMenu: "Yes", showBudget: "Yes" },
  });

  assert.deepEqual(built.performanceData.years[0].nbToFindMeta, {
    mode: "none",
    usesTargets: false,
    hasActiveTargets: false,
  });
  assert.deepEqual(built.performanceData.years[1].nbToFindMeta, {
    mode: "budget",
    usesTargets: true,
    hasActiveTargets: true,
  });
  assert.deepEqual(built.performanceData.years[2].nbToFindMeta, {
    mode: "custom",
    usesTargets: true,
    hasActiveTargets: true,
  });
  assert.deepEqual(built.performanceData.years[3].nbToFindMeta, {
    mode: "budget",
    usesTargets: true,
    hasActiveTargets: false,
  });
});

test("Cat152.5: Source contracts for PerformanceFYView, PerformanceYTDView, PerformanceKpiCard, and PMA ViewsScreen", () => {
  const fySrc = readRel("components/portal/PerformanceFYView.jsx");
  const ytdSrc = readRel("components/portal/PerformanceYTDView.jsx");
  const cardSrc = readRel("components/portal/PerformanceKpiCard.jsx");
  const viewsSrc = readRel("components/ViewsScreen.jsx");

  assert.ok(fySrc.includes("computePerformanceFyKpis"), "PerformanceFYView must use computePerformanceFyKpis");
  assert.ok(ytdSrc.includes("computePerformanceYtdKpis"), "PerformanceYTDView must use computePerformanceYtdKpis");
  assert.ok(fySrc.includes("perf-kpi-section") && ytdSrc.includes("perf-kpi-section"), "Both views must wrap KPI strip in .perf-kpi-section");
  assert.ok(fySrc.includes(".perf-kpi-section") && fySrc.includes("display: none !important;"), "PerformanceFYView must hide .perf-kpi-section on mobile");
  assert.ok(ytdSrc.includes(".perf-kpi-section") && ytdSrc.includes("display: none !important;"), "PerformanceYTDView must hide .perf-kpi-section on mobile");
  assert.ok(!cardSrc.includes("portal-kpi-grid"), "PerformanceKpiCard must not contain .portal-kpi-grid");
  assert.ok(viewsSrc.includes("showKpis={false}"), "ViewsScreen must keep showKpis={false} for PMA PerformanceFYView");

  const emojiRe = /[\u{1F300}-\u{1FAFF}]/u;
  for (const [name, src] of [
    ["PerformanceKpiCard.jsx", cardSrc],
    ["performanceKpisHelper.js", readRel("utils/performanceKpisHelper.js")],
  ]) {
    assert.ok(!emojiRe.test(src), `${name} must not contain decorative emojis`);
  }
});
