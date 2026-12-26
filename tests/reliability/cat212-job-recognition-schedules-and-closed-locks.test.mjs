/**
 * Cat212: Per-Job Revenue & Direct-Cost Phasing Schedules + Closed-Month Recognition Locks
 * (Phase 3 / Migration 0075 / DAG_VECTORS_VERSION = 7)
 *
 * Covers:
 *   Cat212.1 — compileJobRecognitionSchedule (locked_amount, milestone_pct, paused, auto spread
 *              for EvenByMonth/EvenByDay, lossless [Split] tag round-trip)
 *   Cat212.2 — reconcileScheduleForJobMutation automatic closed-month lock preserves closed months
 *              at £0.00 variance (closed_pin) when extending end_date or changing revenue/DC, and
 *              unlockClosedMonths: true permits restatement
 *   Cat212.3 — Decoupled direct-cost phasing (follow_revenue vs auto_even vs custom_schedule) in
 *              computeJobVectors & computeCalcsRollups, DAG_VECTORS_VERSION >= 7
 *   Cat212.4 — Zero-drift equivalence for legacy [Split] jobs (ANRPR / Get Better / APPTEST shapes)
 *              evaluated via jobRecognitionSchedules vs legacy uneven_split strings
 *   Cat212.5 — Closed-month lock still applies in computeCalcsRollups when
 *              tenant_key_info.uneven_split === "No"
 *   Cat212.6 — Static security & zero-jargon checks on /api/portal/job-recognition-schedule and
 *              JobPhasingScheduleSection.jsx
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  buildJobDeliveryMonthsList,
  parseLegacySplitStrToScheduleRows,
  compileJobRecognitionSchedule,
  reconcileScheduleForJobMutation,
} from "../../utils/jobRecognitionScheduleEngine.js";
import {
  computeJobVectors,
  computeCalcsRollups,
  computeJobPeriodRecognitions,
  computeMonthlyClientBreakdown,
} from "../../services/calcEngine/jobVectors.js";
import { DAG_VECTORS_VERSION } from "../../services/calcEngine/pureRelationalCalcEngine.js";
import { computeFyCalendar } from "../../services/tenantKeyInfoService.js";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "../..");
const ROUND2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

test("Cat212.1 — compileJobRecognitionSchedule handles locked_amount, milestone_pct, paused, auto spread, and [Split] round-trip", () => {
  const months = buildJobDeliveryMonthsList("2026-01-01", "2026-04-30");
  assert.equal(months.length, 4);

  // Mixed locked_amount + paused + auto spread (EvenByMonth)
  const mixed = compileJobRecognitionSchedule({
    months,
    totalRevenue: 10000,
    totalDirectCosts: 2000,
    recognitionMode: "custom_schedule",
    directCostPhasingMode: "follow_revenue",
    spreadMethod: "EvenByMonth",
    scheduleRows: [
      { periodYm: "2026-01", revenueMode: "locked_amount", revenueAmount: 3000 },
      { periodYm: "2026-02", revenueMode: "paused" },
      { periodYm: "2026-03", revenueMode: "auto" },
      { periodYm: "2026-04", revenueMode: "auto" },
    ],
  });
  assert.equal(mixed.isValid, true);
  assert.equal(mixed.revenueByYmObj["2026-01"], 3000);
  assert.equal(mixed.revenueByYmObj["2026-02"], 0);
  assert.equal(mixed.revenueByYmObj["2026-03"], 3500);
  assert.equal(mixed.revenueByYmObj["2026-04"], 3500);
  assert.equal(mixed.totalAllocatedRevenue, 10000);
  assert.equal(mixed.totalAllocatedDirectCosts, 2000);
  assert.equal(mixed.directCostByYmObj["2026-01"], 600);
  assert.equal(mixed.directCostByYmObj["2026-02"], 0);
  assert.ok(mixed.compiledSplitTagString.startsWith("[Split],"));
  assert.ok(mixed.compiledSplitTagString.includes("Jan-26:3000"));
  assert.ok(mixed.compiledSplitTagString.includes("Feb-26:0"));
  assert.ok(mixed.compiledSplitTagString.includes("Mar-26:3500(auto)"));

  // Round-trip legacy [Split] string back into rows and recompile
  const reparsed = parseLegacySplitStrToScheduleRows({
    splitStr: mixed.compiledSplitTagString,
    startDateRaw: "2026-01-01",
    endDateRaw: "2026-04-30",
    totalRevenue: 10000,
    totalDirectCosts: 2000,
  });
  const recompiled = compileJobRecognitionSchedule({
    months,
    totalRevenue: 10000,
    totalDirectCosts: 2000,
    recognitionMode: "custom_schedule",
    spreadMethod: "EvenByMonth",
    scheduleRows: reparsed,
  });
  assert.deepEqual(recompiled.revenueByYmObj, mixed.revenueByYmObj);

  // EvenByDay auto weighting spreads Jan (31d) > Feb (28d)
  const byDay = compileJobRecognitionSchedule({
    months: buildJobDeliveryMonthsList("2026-01-01", "2026-02-28"),
    totalRevenue: 5900,
    totalDirectCosts: 0,
    recognitionMode: "straight_line",
    spreadMethod: "EvenByDay",
    scheduleRows: [],
  });
  assert.equal(byDay.isValid, true);
  assert.equal(byDay.revenueByYmObj["2026-01"], 3100);
  assert.equal(byDay.revenueByYmObj["2026-02"], 2800);

  // Milestone % mode
  const milestone = compileJobRecognitionSchedule({
    months: buildJobDeliveryMonthsList("2026-01-01", "2026-03-31"),
    totalRevenue: 12000,
    totalDirectCosts: 3000,
    recognitionMode: "milestone_pct",
    directCostPhasingMode: "follow_revenue",
    scheduleRows: [
      { periodYm: "2026-01", revenueMode: "milestone_pct", milestonePct: 25, milestoneLabel: "Kickoff" },
      { periodYm: "2026-02", revenueMode: "milestone_pct", milestonePct: 50, milestoneLabel: "Beta" },
      { periodYm: "2026-03", revenueMode: "milestone_pct", milestonePct: 25, milestoneLabel: "Launch" },
    ],
  });
  assert.equal(milestone.isValid, true);
  assert.equal(milestone.revenueByYmObj["2026-01"], 3000);
  assert.equal(milestone.revenueByYmObj["2026-02"], 6000);
  assert.equal(milestone.revenueByYmObj["2026-03"], 3000);
  assert.equal(milestone.directCostByYmObj["2026-02"], 1500);
});

test("Cat212.2 — reconcileScheduleForJobMutation auto-pins closed months and respects unlockClosedMonths", () => {
  const prevJob = {
    id: "job-lock-1",
    tab_type: "confirmed",
    job_type: "Project",
    start_date: "2026-01-01",
    end_date: "2026-04-30",
    revenue: 10000,
    direct_costs: 2000,
    uneven_split: "",
    recognition_mode: "straight_line",
    direct_cost_phasing_mode: "follow_revenue",
  };
  // Extend end_date by 2 months and increase revenue to £13,000, DC to £2,600
  const nextJob = {
    ...prevJob,
    end_date: "2026-06-30",
    revenue: 13000,
    direct_costs: 2600,
  };

  const locked = reconcileScheduleForJobMutation({
    prevJob,
    nextJob,
    existingScheduleRows: [],
    reconciledThroughYm: "2026-02",
    spreadMethod: "EvenByMonth",
    unlockClosedMonths: false,
  });
  assert.ok(locked);
  assert.equal(locked.didPinClosedMonths, true);
  assert.equal(locked.recognitionMode, "custom_schedule");
  assert.equal(locked.compiled.hasClosedPins, true);
  assert.equal(locked.compiled.isValid, true);

  // Closed months (Jan & Feb) pinned at exact prior £2,500 rev / £500 DC each (£0.00 variance)
  assert.equal(locked.compiled.revenueByYmObj["2026-01"], 2500);
  assert.equal(locked.compiled.revenueByYmObj["2026-02"], 2500);
  assert.equal(locked.compiled.directCostByYmObj["2026-01"], 500);
  assert.equal(locked.compiled.directCostByYmObj["2026-02"], 500);

  // Remaining £8,000 rev / £1,600 DC spread evenly across open months Mar–Jun
  assert.equal(locked.compiled.revenueByYmObj["2026-03"], 2000);
  assert.equal(locked.compiled.revenueByYmObj["2026-04"], 2000);
  assert.equal(locked.compiled.revenueByYmObj["2026-05"], 2000);
  assert.equal(locked.compiled.revenueByYmObj["2026-06"], 2000);
  assert.equal(locked.compiled.directCostByYmObj["2026-03"], 400);
  assert.equal(locked.compiled.totalAllocatedRevenue, 13000);
  assert.equal(locked.compiled.totalAllocatedDirectCosts, 2600);

  const rowJan = locked.scheduleRows.find((r) => r.periodYm === "2026-01");
  const rowMar = locked.scheduleRows.find((r) => r.periodYm === "2026-03");
  assert.equal(rowJan.revenueMode, "closed_pin");
  assert.equal(rowJan.directCostMode, "closed_pin");
  assert.equal(rowMar.revenueMode, "auto");

  // unlockClosedMonths: true bypasses auto-pinning
  const unlocked = reconcileScheduleForJobMutation({
    prevJob,
    nextJob,
    existingScheduleRows: [],
    reconciledThroughYm: "2026-02",
    spreadMethod: "EvenByMonth",
    unlockClosedMonths: true,
  });
  assert.equal(unlocked, null);

  // Empty reconciledThroughYm never guesses/defaults to a cutoff
  const noCutoff = reconcileScheduleForJobMutation({
    prevJob,
    nextJob,
    existingScheduleRows: [],
    reconciledThroughYm: "",
    spreadMethod: "EvenByMonth",
    unlockClosedMonths: false,
  });
  assert.equal(noCutoff, null);

  // Editing revenue when entire delivery span is inside closed months (0 open months)
  // must return null rather than an invalid schedule that drops revenue
  const fullyClosedPrev = {
    ...prevJob,
    start_date: "2026-11-01",
    end_date: "2026-11-30",
    revenue: 5000,
    direct_costs: 1000,
  };
  const fullyClosedNext = { ...fullyClosedPrev, revenue: 6200 };
  const fullyClosedRes = reconcileScheduleForJobMutation({
    prevJob: fullyClosedPrev,
    nextJob: fullyClosedNext,
    existingScheduleRows: [],
    reconciledThroughYm: "2026-11",
    spreadMethod: "EvenByMonth",
    unlockClosedMonths: false,
  });
  assert.equal(fullyClosedRes, null);

  // Changing day-of-month inside the same open month under EvenByMonth when no closed
  // month's share changes must return null
  const sameOpenDayShift = reconcileScheduleForJobMutation({
    prevJob,
    nextJob: { ...prevJob, end_date: "2026-04-20" },
    existingScheduleRows: [],
    reconciledThroughYm: "2026-02",
    spreadMethod: "EvenByMonth",
    unlockClosedMonths: false,
  });
  assert.equal(sameOpenDayShift, null);
});

test("Cat212.3 — decoupled direct-cost phasing (follow_revenue vs auto_even vs custom_schedule) & DAG_VECTORS_VERSION >= 7", () => {
  assert.ok(DAG_VECTORS_VERSION >= 7, `Expected DAG_VECTORS_VERSION >= 7, got ${DAG_VECTORS_VERSION}`);

  const tki = {
    fy_start_date: "2026-01-01",
    vat_rate: 0.2,
    uneven_split: "Yes",
    spread_method: "EvenByMonth",
    use_gross_profit_method: "Yes",
  };
  const fyCalendar = computeFyCalendar("2026-01-01", { fyCount: 1 });
  const baseJob = {
    id: "job-dc-1",
    tab_type: "confirmed",
    job_type: "Project",
    customer_name: "Acme",
    job_name: "Build",
    start_date: "2026-01-01",
    end_date: "2026-03-31",
    date_confirmed: "2025-12-15",
    revenue: 10000,
    direct_costs: 3000,
    vat_applicable: "Yes",
    status: "Confirmed",
    recognition_mode: "custom_schedule",
  };
  const revSchedules = (dcMode) => [
    {
      job_id: "job-dc-1",
      period_ym: "2026-01",
      revenue_mode: "locked_amount",
      revenue_amount: 6000,
      direct_cost_mode: dcMode === "custom_schedule" ? "locked_amount" : dcMode,
      direct_cost_amount: dcMode === "custom_schedule" ? 500 : 0,
    },
    {
      job_id: "job-dc-1",
      period_ym: "2026-02",
      revenue_mode: "locked_amount",
      revenue_amount: 2000,
      direct_cost_mode: dcMode === "custom_schedule" ? "locked_amount" : dcMode,
      direct_cost_amount: dcMode === "custom_schedule" ? 2000 : 0,
    },
    {
      job_id: "job-dc-1",
      period_ym: "2026-03",
      revenue_mode: "locked_amount",
      revenue_amount: 2000,
      direct_cost_mode: dcMode === "custom_schedule" ? "locked_amount" : dcMode,
      direct_cost_amount: dcMode === "custom_schedule" ? 500 : 0,
    },
  ];

  const evalMode = (dcMode) => {
    const job = { ...baseJob, direct_cost_phasing_mode: dcMode };
    const vecs = computeJobVectors({
      jobs: [job],
      invoices: [],
      expenses: [],
      tenantKeyInfo: tki,
      tabType: "confirmed",
      jobRecognitionSchedules: revSchedules(dcMode),
    });
    const rollups = computeCalcsRollups({
      confirmedVectors: vecs,
      pipelineVectors: [],
      tenantKeyInfo: tki,
      fyCalendar,
    });
    return rollups.slice(0, 3).map((r) => ({
      ym: r.ym,
      rev: ROUND2(r.confirmed_revenue),
      dc: ROUND2(r.confirmed_direct_costs),
    }));
  };

  const follow = evalMode("follow_revenue");
  assert.deepEqual(follow.map((x) => x.rev), [6000, 2000, 2000]);
  assert.deepEqual(follow.map((x) => x.dc), [1800, 600, 600]);

  const even = evalMode("auto_even");
  assert.deepEqual(even.map((x) => x.rev), [6000, 2000, 2000]);
  assert.deepEqual(even.map((x) => x.dc), [1000, 1000, 1000]);

  const custom = evalMode("custom_schedule");
  assert.deepEqual(custom.map((x) => x.rev), [6000, 2000, 2000]);
  assert.deepEqual(custom.map((x) => x.dc), [500, 2000, 500]);
});

test("Cat212.4 — zero-drift equivalence for legacy [Split] jobs (ANRPR, Get Better, APPTEST shapes)", () => {
  const cases = [
    {
      name: "APPTEST",
      start_date: "2025-04-01",
      end_date: "2025-05-31",
      fyStart: "2025-01-01",
      revenue: 7800,
      direct_costs: 1560,
      uneven_split: "[split],Apr-25:6000,May-25:1800",
    },
    {
      name: "Get Better",
      start_date: "2026-09-01",
      end_date: "2027-02-28",
      fyStart: "2026-01-01",
      revenue: 10000,
      direct_costs: 2500,
      uneven_split: "[Split],Sep-26:3333.33,Oct-26:3333.33,Nov-26:0,Dec-26:0,Jan-27:3333.34,Feb-27:0",
    },
    {
      name: "ANRPR",
      start_date: "2026-10-01",
      end_date: "2027-07-31",
      fyStart: "2026-01-01",
      revenue: 6000,
      direct_costs: 1200,
      uneven_split:
        "[Split],Oct-26:1000,Nov-26:1000,Dec-26:0,Jan-27:0,Feb-27:0,Mar-27:800(auto),Apr-27:800(auto),May-27:800(auto),Jun-27:800(auto),Jul-27:800(auto)",
    },
  ];

  for (const c of cases) {
    const tki = {
      fy_start_date: c.fyStart,
      vat_rate: 0.2,
      uneven_split: "Yes",
      spread_method: "EvenByMonth",
      use_gross_profit_method: "Yes",
    };
    const fyCalendar = computeFyCalendar(c.fyStart, { fyCount: 2 });
    const legacyJob = {
      id: `job-${c.name}`,
      tab_type: "confirmed",
      job_type: "Project",
      customer_name: c.name,
      job_name: "Phased job",
      start_date: c.start_date,
      end_date: c.end_date,
      date_confirmed: c.start_date,
      revenue: c.revenue,
      direct_costs: c.direct_costs,
      uneven_split: c.uneven_split,
      vat_applicable: "Yes",
      status: "Confirmed",
    };
    const parsedRows = parseLegacySplitStrToScheduleRows({
      splitStr: c.uneven_split,
      startDateRaw: c.start_date,
      endDateRaw: c.end_date,
      totalRevenue: c.revenue,
      totalDirectCosts: c.direct_costs,
    }).map((r) => ({
      job_id: legacyJob.id,
      period_ym: r.periodYm,
      revenue_mode: r.revenueMode,
      revenue_amount: r.revenueAmount,
      milestone_pct: r.milestonePct,
      milestone_label: r.milestoneLabel,
      direct_cost_mode: r.directCostMode,
      direct_cost_amount: r.directCostAmount,
    }));
    const modernJob = {
      ...legacyJob,
      uneven_split: "",
      recognition_mode: "custom_schedule",
      direct_cost_phasing_mode: "follow_revenue",
    };

    const legacyVecs = computeJobVectors({
      jobs: [legacyJob],
      invoices: [],
      expenses: [],
      tenantKeyInfo: tki,
      tabType: "confirmed",
    });
    const modernVecs = computeJobVectors({
      jobs: [modernJob],
      invoices: [],
      expenses: [],
      tenantKeyInfo: tki,
      tabType: "confirmed",
      jobRecognitionSchedules: parsedRows,
    });

    const legRoll = computeCalcsRollups({ confirmedVectors: legacyVecs, pipelineVectors: [], tenantKeyInfo: tki, fyCalendar });
    const modRoll = computeCalcsRollups({ confirmedVectors: modernVecs, pipelineVectors: [], tenantKeyInfo: tki, fyCalendar });
    for (let i = 0; i < legRoll.length; i++) {
      assert.equal(ROUND2(modRoll[i].confirmed_revenue), ROUND2(legRoll[i].confirmed_revenue), `${c.name} ${legRoll[i].ym} rev`);
      assert.equal(ROUND2(modRoll[i].confirmed_direct_costs), ROUND2(legRoll[i].confirmed_direct_costs), `${c.name} ${legRoll[i].ym} dc`);
    }

    // Period recognitions & monthly client breakdown parity
    const legRec = computeJobPeriodRecognitions({ confirmedVectors: legacyVecs, confirmedJobs: [legacyJob], tenantKeyInfo: tki, fyCalendar });
    const modRec = computeJobPeriodRecognitions({ confirmedVectors: modernVecs, confirmedJobs: [modernJob], tenantKeyInfo: tki, fyCalendar });
    const byYm = (arr) => Object.fromEntries(arr.map((x) => [x.period_ym, ROUND2(x.revenue_amount)]).sort());
    assert.deepEqual(byYm(modRec), byYm(legRec), `${c.name} period recognitions rev parity`);

    const legMb = computeMonthlyClientBreakdown({ confirmedVectors: legacyVecs, tenantKeyInfo: tki, fyCalendar });
    const modMb = computeMonthlyClientBreakdown({ confirmedVectors: modernVecs, tenantKeyInfo: tki, fyCalendar });
    assert.deepEqual(
      modMb.map((m) => ROUND2(m.confirmedItems.reduce((s, it) => s + (Number(it.revenue) || 0), 0))),
      legMb.map((m) => ROUND2(m.confirmedItems.reduce((s, it) => s + (Number(it.revenue) || 0), 0))),
      `${c.name} monthly client breakdown parity`
    );
  }
});

test("Cat212.5 — closed-month lock still applies when tenant_key_info.uneven_split === 'No'", () => {
  const tki = {
    fy_start_date: "2026-01-01",
    vat_rate: 0.2,
    uneven_split: "No",
    spread_method: "EvenByMonth",
    use_gross_profit_method: "Yes",
  };
  const fyCalendar = computeFyCalendar("2026-01-01", { fyCount: 1 });
  const job = {
    id: "job-off-flag",
    tab_type: "confirmed",
    job_type: "Project",
    customer_name: "Beta",
    job_name: "Locked",
    start_date: "2026-01-01",
    end_date: "2026-04-30",
    date_confirmed: "2025-12-01",
    revenue: 10000,
    direct_costs: 2000,
    vat_applicable: "Yes",
    status: "Confirmed",
    recognition_mode: "custom_schedule",
    direct_cost_phasing_mode: "custom_schedule",
  };
  const schedules = [
    { job_id: "job-off-flag", period_ym: "2026-01", revenue_mode: "closed_pin", revenue_amount: 4000, direct_cost_mode: "closed_pin", direct_cost_amount: 800 },
    { job_id: "job-off-flag", period_ym: "2026-02", revenue_mode: "auto", revenue_amount: 0, direct_cost_mode: "auto_even", direct_cost_amount: 0 },
    { job_id: "job-off-flag", period_ym: "2026-03", revenue_mode: "auto", revenue_amount: 0, direct_cost_mode: "auto_even", direct_cost_amount: 0 },
    { job_id: "job-off-flag", period_ym: "2026-04", revenue_mode: "auto", revenue_amount: 0, direct_cost_mode: "auto_even", direct_cost_amount: 0 },
  ];

  const vecs = computeJobVectors({
    jobs: [job],
    invoices: [],
    expenses: [],
    tenantKeyInfo: tki,
    tabType: "confirmed",
    jobRecognitionSchedules: schedules,
  });
  const rollups = computeCalcsRollups({ confirmedVectors: vecs, pipelineVectors: [], tenantKeyInfo: tki, fyCalendar });
  assert.equal(ROUND2(rollups[0].confirmed_revenue), 4000);
  assert.equal(ROUND2(rollups[1].confirmed_revenue), 2000);
  assert.equal(ROUND2(rollups[2].confirmed_revenue), 2000);
  assert.equal(ROUND2(rollups[3].confirmed_revenue), 2000);
  assert.equal(ROUND2(rollups[0].confirmed_direct_costs), 800);
  assert.equal(ROUND2(rollups[1].confirmed_direct_costs), 400);
});

test("Cat212.6 — static security & zero-jargon checks on job-recognition-schedule API and JobPhasingScheduleSection UI", () => {
  const apiSrc = fs.readFileSync(path.join(ROOT, "pages/api/portal/job-recognition-schedule.js"), "utf8");
  assert.ok(apiSrc.includes("resolveLiveSessionUser"));
  assert.ok(apiSrc.includes("assertTrustedOrigin"));
  assert.ok(apiSrc.includes("isReadOnlySession"));
  assert.ok(apiSrc.includes("checkRateLimit"));
  assert.ok(apiSrc.includes("assertClientPortalLive"));
  assert.ok(apiSrc.includes("sanitizeSpreadsheetTerms"));

  const uiSrc = fs
    .readFileSync(path.join(ROOT, "components/portal/jobs/JobPhasingScheduleSection.jsx"), "utf8")
    .replaceAll("sanitizeSpreadsheetTerms", "");
  for (const banned of ["spreadsheet", "google sheet", "importrange", "cellref", "clientsheetid", "keyinfo", "confcalcs"]) {
    assert.equal(uiSrc.toLowerCase().includes(banned), false, `UI must not contain jargon or sheet IDs: ${banned}`);
  }
});
