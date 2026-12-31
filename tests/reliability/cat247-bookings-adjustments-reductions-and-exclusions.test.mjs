import { readModuleFamilySource } from "./helpers/readSplitSource.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_STRETCH_LEAD_SOURCE,
  computeConfirmedBookingEditDelta,
  computeScheduledBookedTotalsForJob,
  estimateModalBookingsDeltaPreview,
  resolveDefaultStretchLeadSource,
} from "../../utils/bookingAdjustmentsEngine.js";
import { buildReductionsWindowView } from "../../utils/leadSourceAnalysisMath.js";
import { computeBookingsAndPipelineItemsFromJobs } from "../../services/leadSourceAnalysisService.js";
import { computeCalcsRollups, computeJobVectors } from "../../services/calcEngine/jobVectors.js";
import { computeFyCalendar } from "../../services/tenantKeyInfoService.js";
import {
  formatBookingReductionsFootnote_,
  renderPie3DSvg,
  renderStackedColumnSvg,
} from "../../services/mgmtRepChartRenderer.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "../..");

test("Cat247: bookingAdjustmentsEngine computes scheduled retainer totals with tiers, pauses, overrides & rolling N", () => {
  const tki = { no_end_date_retainer_months: 18, revenue_or_income_mode: "Revenue" };

  // Rolling ("No end date") retainer with rate tier uplift + pause inside first 18 months
  const rollingJob = {
    id: "j-rolling-1",
    job_type: "Retainer",
    revenue: 2000,
    direct_costs: 400,
    start_date: "2026-01-01",
    end_date: "2050-12-31",
    no_end_date: true,
  };
  const tiers = [
    { effective_from_ym: "2026-01", monthly_revenue: 2000, monthly_direct_costs: 400, tier_status: "active" },
    { effective_from_ym: "2026-07", monthly_revenue: 2500, monthly_direct_costs: 500, tier_status: "active" },
  ];
  const periods = [
    { period_ym: "2026-04", period_status: "paused", revenue: 0, direct_costs: 0 },
  ];
  const res = computeScheduledBookedTotalsForJob({ job: rollingJob, periods, rateTiers: tiers, tenantKeyInfo: tki });
  assert.equal(res.isNoEnd, true);
  assert.equal(res.months, 18);
  // First 18 months: Jan 2026 .. Jun 2027 (5 active @ 2000, 1 paused Apr @ 0, 12 @ 2500) = 10000 + 30000 = 40000
  assert.equal(res.revenue, 40000);
  // Income: 5 @ 1600 + 0 + 12 @ 2000 = 8000 + 24000 = 32000
  assert.equal(res.income, 32000);

  // Finite -> Rolling conversion books +N additional months
  const beforeFinite = {
    ...computeScheduledBookedTotalsForJob({
      job: { job_type: "Retainer", revenue: 3000, direct_costs: 0, start_date: "2026-01-01", end_date: "2026-12-31" },
      tenantKeyInfo: tki,
    }),
    dateConfirmed: "2026-01-10",
    excludeFromBookings: false,
  };
  const afterRolling = {
    ...computeScheduledBookedTotalsForJob({
      job: { job_type: "Retainer", revenue: 3000, direct_costs: 0, start_date: "2026-01-01", end_date: "2050-12-31", no_end_date: true },
      tenantKeyInfo: tki,
    }),
    dateConfirmed: "2026-01-10",
    excludeFromBookings: false,
  };
  const convDelta = computeConfirmedBookingEditDelta({
    beforeSnapshot: beforeFinite,
    afterSnapshot: afterRolling,
    tenantKeyInfo: tki,
    todayYmd: "2026-06-15",
  });
  assert.equal(convDelta.mode, "record_adjustment");
  assert.equal(convDelta.kind, "addition");
  assert.equal(convDelta.reasonCode, "retainer_rolling_conversion");
  assert.equal(convDelta.revenueDelta, 18 * 3000);
  assert.equal(convDelta.monthsDelta, 18);

  // Same-month edit updates baseline directly
  const sameMonth = computeConfirmedBookingEditDelta({
    beforeSnapshot: beforeFinite,
    afterSnapshot: { ...beforeFinite, revenue: 42000, income: 42000 },
    tenantKeyInfo: tki,
    todayYmd: "2026-01-20",
  });
  assert.equal(sameMonth.mode, "update_baseline");

  // Later-month edit with treatAsCorrection updates baseline directly
  const correction = computeConfirmedBookingEditDelta({
    beforeSnapshot: beforeFinite,
    afterSnapshot: { ...beforeFinite, revenue: 42000, income: 42000 },
    tenantKeyInfo: tki,
    treatAsCorrection: true,
    todayYmd: "2026-06-15",
  });
  assert.equal(correction.mode, "update_baseline");

  // Project reduction records negative reduction delta
  const projBefore = {
    ...computeScheduledBookedTotalsForJob({
      job: { job_type: "Project", revenue: 15000, direct_costs: 3000, start_date: "2026-01-01", end_date: "2026-03-31" },
      tenantKeyInfo: tki,
    }),
    dateConfirmed: "2026-01-05",
    excludeFromBookings: false,
  };
  const projAfter = {
    ...computeScheduledBookedTotalsForJob({
      job: { job_type: "Project", revenue: 10000, direct_costs: 2000, start_date: "2026-01-01", end_date: "2026-03-31" },
      tenantKeyInfo: tki,
    }),
    dateConfirmed: "2026-01-05",
    excludeFromBookings: false,
  };
  const projRed = computeConfirmedBookingEditDelta({
    beforeSnapshot: projBefore,
    afterSnapshot: projAfter,
    tenantKeyInfo: tki,
    todayYmd: "2026-05-10",
  });
  assert.equal(projRed.mode, "record_adjustment");
  assert.equal(projRed.kind, "reduction");
  assert.equal(projRed.reasonCode, "project_reduction");
  assert.equal(projRed.revenueDelta, -5000);
  assert.equal(projRed.incomeDelta, -4000);

  // Rolling shortening below N months records cancelled months delta
  const shortAfter = {
    ...computeScheduledBookedTotalsForJob({
      job: { job_type: "Retainer", revenue: 3000, direct_costs: 0, start_date: "2026-01-01", end_date: "2026-10-31" },
      tenantKeyInfo: tki,
    }),
    dateConfirmed: "2026-01-10",
    excludeFromBookings: false,
  };
  const shortDelta = computeConfirmedBookingEditDelta({
    beforeSnapshot: afterRolling,
    afterSnapshot: shortAfter,
    tenantKeyInfo: tki,
    todayYmd: "2026-06-15",
  });
  assert.equal(shortDelta.mode, "record_adjustment");
  assert.equal(shortDelta.kind, "reduction");
  assert.equal(shortDelta.revenueDelta, -24000);

  // Default stretch lead source resolution + live modal delta preview
  assert.equal(
    resolveDefaultStretchLeadSource(["REF - Referral", DEFAULT_STRETCH_LEAD_SOURCE]),
    DEFAULT_STRETCH_LEAD_SOURCE
  );
  const preview = estimateModalBookingsDeltaPreview({
    editingJob: {
      id: "confirmed-1",
      jobUuid: "uuid-1",
      type: "Confirmed",
      originalType: "Confirmed",
      projectRetainer: "Project",
      revenue: "18000",
      originalRevenue: "12000",
      directCosts: "0",
      originalDirectCosts: "0",
      dateConfirmed: "2026-01-10",
      originalDateConfirmed: "2026-01-10",
      leadSource: "REF - Referral",
    },
    revenueOrIncomeMode: "Revenue",
    noEndDateRetainerMonths: 18,
    configuredSources: ["REF - Referral", DEFAULT_STRETCH_LEAD_SOURCE],
    todayYmd: "2026-05-10",
  });
  assert.equal(preview?.requiresAdjustment, true);
  assert.equal(preview?.kind, "addition");
  assert.equal(preview?.primaryDelta, 6000);
  assert.equal(preview?.defaultLeadSource, DEFAULT_STRETCH_LEAD_SOURCE);
});

test("Cat247: Gross Bookings purity, separate Reductions stream & excluded job hides its adjustments", () => {
  const tki = {
    revenue_or_income_mode: "Revenue",
    no_end_date_retainer_months: 18,
    lead_sources: ["REF - Referral", DEFAULT_STRETCH_LEAD_SOURCE],
  };
  const confirmedJobs = [
    {
      id: "job-active",
      job_type: "Project",
      customer_name: "Acme",
      job_name: "Brand",
      revenue: 10000,
      direct_costs: 0,
      date_confirmed: "2026-02-10",
      start_date: "2026-02-01",
      end_date: "2026-03-31",
      lead_source: "REF - Referral",
      bookings_baseline_revenue: 20000,
      bookings_baseline_income: 20000,
      bookings_baseline_months: 1,
    },
    {
      id: "job-excl",
      job_type: "Project",
      customer_name: "HiddenCo",
      job_name: "Internal",
      revenue: 50000,
      direct_costs: 0,
      date_confirmed: "2026-02-10",
      start_date: "2026-02-01",
      end_date: "2026-03-31",
      lead_source: "REF - Referral",
      exclude_from_bookings: true,
    },
  ];
  const bookingAdjustments = [
    {
      id: "adj-add",
      job_id: "job-active",
      adjustment_kind: "addition",
      reason_code: "project_scope_increase",
      effective_date: "2026-04-05",
      effective_ym: "2026-04",
      revenue_delta: 5000,
      income_delta: 5000,
      lead_source: DEFAULT_STRETCH_LEAD_SOURCE,
      is_ignored: false,
    },
    {
      id: "adj-red",
      job_id: "job-active",
      adjustment_kind: "reduction",
      reason_code: "project_reduction",
      effective_date: "2026-05-05",
      effective_ym: "2026-05",
      revenue_delta: -3000,
      income_delta: -3000,
      lead_source: "REF - Referral",
      original_lead_source: "REF - Referral",
      is_ignored: false,
    },
    {
      id: "adj-for-excl",
      job_id: "job-excl",
      adjustment_kind: "reduction",
      reason_code: "project_cancelled",
      effective_date: "2026-05-10",
      effective_ym: "2026-05",
      revenue_delta: -50000,
      income_delta: -50000,
      lead_source: "REF - Referral",
      is_ignored: false,
    },
  ];

  const out = computeBookingsAndPipelineItemsFromJobs({
    confirmedJobs,
    pipelineJobs: [],
    bookingAdjustments,
    tenantKeyInfo: tki,
    asOfDate: "2026-06-01",
  });

  // Gross Bookings = baseline 20k + addition 5k = 25k (never reduced by -3k; excluded job hidden)
  const grossBookingsTotal = out.bookings.items.reduce((s, it) => s + it.amount, 0);
  assert.equal(grossBookingsTotal, 25000);
  assert.equal(out.bookings.excludedItems.length, 1);

  // Reductions stream contains only the 3k reduction (the 50k adjustment for excluded job is routed to excludedItems)
  assert.equal(out.reductions.items.length, 1);
  assert.equal(out.reductions.items[0].amount, 3000);
  assert.equal(out.reductions.excludedItems.length, 1);

  const redView = buildReductionsWindowView({
    items: out.reductions.items,
    excludedItems: out.reductions.excludedItems,
    grossBookingsTotal,
    endYm: "2026-05",
    periodMonths: 6,
  });
  assert.equal(redView.grandTotal, 3000);
  assert.equal(redView.netBookings, 22000);
  assert.equal(redView.topSource?.key, "project_reduction");
  assert.equal(redView.excludedCount, 1);
});

test("Cat247: jobVectors and computeCalcsRollups apply locked baselines, exclusions & Gross additions only", () => {
  const tki = {
    fy_start_date: "2026-01-01",
    no_end_date_retainer_months: 18,
    lead_sources: ["REF - Referral", DEFAULT_STRETCH_LEAD_SOURCE],
  };
  const fyCalendar = computeFyCalendar("2026-01-01", { fyCount: 1 });
  const confirmedJobs = [
    {
      id: "j-1",
      tab_type: "confirmed",
      job_type: "Project",
      customer_name: "Alpha",
      job_name: "Build",
      revenue: 8000,
      direct_costs: 1000,
      date_confirmed: "2026-01-15",
      start_date: "2026-01-01",
      end_date: "2026-02-28",
      lead_source: "REF - Referral",
      bookings_baseline_revenue: 12000,
      bookings_baseline_income: 10000,
      bookings_baseline_months: 1,
    },
    {
      id: "j-2",
      tab_type: "confirmed",
      job_type: "Project",
      customer_name: "Beta",
      job_name: "Ignored",
      revenue: 9000,
      direct_costs: 0,
      date_confirmed: "2026-01-15",
      start_date: "2026-01-01",
      end_date: "2026-02-28",
      lead_source: "REF - Referral",
      exclude_from_bookings: true,
    },
  ];
  const vecs = computeJobVectors({ jobs: confirmedJobs, tenantKeyInfo: tki, tabType: "confirmed" });
  const v1 = vecs.find((v) => v.jobId === "j-1");
  const v2 = vecs.find((v) => v.jobId === "j-2");
  assert.equal(v1?.hnRevBooked, 12000);
  assert.equal(v1?.hmIncBooked, 10000);
  assert.equal(v2?.hnRevBooked, 0);
  assert.equal(v2?.hmIncBooked, 0);
  assert.equal(v2?.excludeFromBookings, true);

  const rollups = computeCalcsRollups({
    confirmedVectors: vecs,
    pipelineVectors: [],
    tenantKeyInfo: tki,
    fyCalendar,
    bookingAdjustments: [
      { job_id: "j-1", adjustment_kind: "addition", effective_ym: "2026-03", revenue_delta: 4000, income_delta: 3000, lead_source: DEFAULT_STRETCH_LEAD_SOURCE, is_ignored: false },
      { job_id: "j-1", adjustment_kind: "reduction", effective_ym: "2026-03", revenue_delta: -2000, income_delta: -1500, lead_source: "REF - Referral", is_ignored: false },
      { job_id: "j-2", adjustment_kind: "addition", effective_ym: "2026-03", revenue_delta: 9999, income_delta: 9999, lead_source: DEFAULT_STRETCH_LEAD_SOURCE, is_ignored: false },
    ],
  });
  const jan = rollups.find((m) => m.ym === "2026-01");
  const mar = rollups.find((m) => m.ym === "2026-03");
  assert.equal(jan?.confirmed_revenue_booked, 12000);
  assert.equal(jan?.confirmed_income_booked, 10000);
  assert.equal(mar?.confirmed_revenue_booked, 4000);
  assert.equal(mar?.confirmed_income_booked, 3000);
});

test("Cat247: mgmtRepChartRenderer footnotes render only when reductions > 0", () => {
  assert.equal(formatBookingReductionsFootnote_(null, "£"), "");
  assert.equal(formatBookingReductionsFootnote_({ reductionsTotal: 0, netBookings: 100000 }, "£"), "");
  const note = formatBookingReductionsFootnote_({ reductionsTotal: 18000, netBookings: 412000 }, "£");
  assert.match(note, /Booking reductions in period: -£18k/);
  assert.match(note, /Net bookings: £412k/);

  const colNoNote = renderStackedColumnSvg({ categories: ["Jan 26"], series: [{ name: "Ref", values: [10000] }] });
  assert.doesNotMatch(colNoNote, /Booking reductions in period/);
  const colWithNote = renderStackedColumnSvg({ categories: ["Jan 26"], series: [{ name: "Ref", values: [10000] }], footnote: note });
  assert.match(colWithNote, /Booking reductions in period/);

  const pieNoNote = renderPie3DSvg({ items: [{ label: "Ref", value: 10000 }] });
  assert.doesNotMatch(pieNoNote, /Booking reductions in period/);
  const pieWithNote = renderPie3DSvg({ items: [{ label: "Ref", value: 10000 }], footnote: note });
  assert.match(pieWithNote, /Booking reductions in period/);
});

test("Cat247: Security, RBAC, non-admin redaction & Bugs 1-3 regression guards", () => {
  const apiSrc = fs.readFileSync(path.join(ROOT, "pages/api/portal/booking-adjustments.js"), "utf8");
  assert.match(apiSrc, /resolveLiveSessionUser/);
  assert.match(apiSrc, /assertTrustedOrigin/);
  assert.match(apiSrc, /isReadOnlySession/);
  assert.match(apiSrc, /checkRateLimit/);
  assert.match(apiSrc, /isAdminOrClientManager/);
  assert.match(apiSrc, /assertClientPortalLive/);

  const lsApiSrc = fs.readFileSync(path.join(ROOT, "pages/api/portal/lead-source-analysis.js"), "utf8");
  assert.match(lsApiSrc, /schemaVersion === 3/);
  assert.match(lsApiSrc, /canManageExclusions/);

  const unifiedRetSrc = readModuleFamilySource(ROOT, "services/unifiedRetainerService.js");
  assert.match(unifiedRetSrc, /consolidateLegacyVariableRetainerInPlace/);
  assert.match(unifiedRetSrc, /initializeConfirmedJobBookingsBaseline/);

  const relRetSrc = fs.readFileSync(path.join(ROOT, "services/relationalRetainersService.js"), "utf8");
  assert.match(relRetSrc, /baselineRevenue: 0, baselineIncome: 0, baselineMonths: 0/);

  const relVarSrc = fs.readFileSync(path.join(ROOT, "services/relationalVariableRetainersService.js"), "utf8");
  assert.match(relVarSrc, /reconcileVariableRetainerSeriesAfterMutation/);
});
