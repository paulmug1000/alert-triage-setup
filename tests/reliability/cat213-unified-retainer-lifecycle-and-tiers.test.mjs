/**
 * Cat213: Unified Retainer Lifecycle, Effective-Dated Rate Tiers, Pause Months,
 *         Decoupled Billing Cadences & [VarRetainer] Consolidation
 * (Phase 4 / Migration 0076 / DAG_VECTORS_VERSION = 8)
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  normalizeRateTiers,
  resolveEffectiveTierForYm,
  compileRetainerContractTimeline,
} from "../../utils/retainerLifecycleEngine.js";
import {
  computeJobVectors,
  computeCalcsRollups,
  computeJobPeriodRecognitions,
  computeMonthlyClientBreakdown,
} from "../../services/calcEngine/jobVectors.js";
import { DAG_VECTORS_VERSION } from "../../services/calcEngine/pureRelationalCalcEngine.js";
import { computeFyCalendar } from "../../services/tenantKeyInfoService.js";
import { checkRetainerInvoicesFromEntities_ } from "../../services/proactiveEntityChecks.js";
import { extractFixedRetainerPeriodsForJob } from "../../services/phase8BridgeLayoutService.js";
import {
  buildCanonicalJobTabHeaderRow,
  parseTabGridToRelationalModel,
  projectPhase8ModelToTabGrid,
} from "../../services/relationalJobsService.js";
import {
  collapseInboundUnifiedRetainersFromSheetBridge,
} from "../../services/sheetBridge/unifiedRetainerBridgeCodec.js";
import { synthesizeJobCalcsGrid } from "../../services/sheetBridge/sheetBridgeCalcsSynthesizer.js";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "../..");
const ROUND2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

test("Cat213.1 — normalizeRateTiers, resolveEffectiveTierForYm & compileRetainerContractTimeline", () => {
  const tiers = normalizeRateTiers([
    { id: "t1", effective_from_ym: "2026-04", monthly_revenue: 2000, monthly_direct_costs: 400, billing_interval_months: 1, billing_timing: "upfront", invoice_send_day: 28 },
    { id: "t2", effective_from_ym: "2026-07", monthly_revenue: 3000, monthly_direct_costs: 600, billing_interval_months: 3, billing_timing: "upfront", invoice_send_day: 1 },
  ]);
  assert.equal(tiers.length, 2);
  assert.equal(tiers[0].effectiveToYm, "2026-06");
  assert.equal(tiers[1].effectiveToYm, null);
  assert.equal(resolveEffectiveTierForYm(tiers, "2026-05").id, "t1");
  assert.equal(resolveEffectiveTierForYm(tiers, "2026-08").id, "t2");

  const compiled = compileRetainerContractTimeline({
    series: { id: "s1", start_date: "1-Apr-26", end_date: "31-Dec-26", no_end_date: false, base_revenue: 2000, base_direct_costs: 400 },
    job: { id: "j1", start_date: "1-Apr-26", end_date: "31-Dec-26", revenue: 2000, direct_costs: 400 },
    rateTiers: tiers,
    existingPeriods: [
      { id: "p-may", period_index: 1, period_ym: "2026-05", period_status: "paused", revenue: 0, direct_costs: 0 },
    ],
    todayYm: "2026-04",
  });
  assert.equal(compiled.shouldUseUnifiedPeriodAnchor, true);
  assert.equal(compiled.hasPausedPeriods, true);
  assert.equal(compiled.hasDecoupledBilling, true);
  assert.equal(compiled.periods.length, 9);
  assert.equal(compiled.periods[1].periodStatus, "paused");
  assert.equal(compiled.periods[1].monthlyRevenue, 0);
  assert.equal(compiled.periods[1].expectsInvoice, false);
  // Jul–Sep quarterly group anchored in Jul
  assert.equal(compiled.periods[3].billingGroupKey, "bg:2026-07:3m");
  assert.equal(compiled.periods[3].isBillingAnchorMonth, true);
  assert.equal(compiled.periods[3].expectedGroupInvoiceNet, 9000);
  assert.equal(compiled.periods[4].billingGroupKey, "bg:2026-07:3m");
  assert.equal(compiled.periods[4].isBillingAnchorMonth, false);
  assert.equal(compiled.periods[4].expectsInvoice, false);
});

test("Cat213.2 — mid-contract 2x uplift + 2-month pause + PL switch on single parent job (DAG_VECTORS_VERSION >= 8)", () => {
  assert.ok(DAG_VECTORS_VERSION >= 8, `Expected DAG_VECTORS_VERSION >= 8, got ${DAG_VECTORS_VERSION}`);

  const tki = { fy_start_date: "2026-04-01", vat_rate: 0.2, uneven_split: "Yes" };
  const fyCalendar = computeFyCalendar("2026-04-01", { fyCount: 1 });
  const series = [
    { id: "ser-1", series_type: "fixed", start_date: "1-Apr-26", end_date: "30-Sep-26", base_revenue: 2000, base_direct_costs: 500, product_line: "PL1" },
  ];
  const tiers = [
    { id: "tier-1", retainer_series_id: "ser-1", effective_from_ym: "2026-04", effective_to_ym: "2026-06", monthly_revenue: 2000, monthly_direct_costs: 500, product_line: "PL1", tier_status: "active" },
    { id: "tier-2", retainer_series_id: "ser-1", effective_from_ym: "2026-07", effective_to_ym: null, monthly_revenue: 4000, monthly_direct_costs: 800, product_line: "PL2", tier_status: "active" },
  ];
  const job = {
    id: "job-ret-1",
    tab_type: "confirmed",
    job_type: "Retainer",
    retainer_series_id: "ser-1",
    customer_name: "Acme",
    job_name: "Growth retainer",
    product_line: "PL1",
    start_date: "1-Apr-26",
    end_date: "30-Sep-26",
    date_confirmed: "1-Apr-26",
    revenue: 2000,
    direct_costs: 500,
    vat_applicable: "Yes",
  };
  const periods = [
    { id: "p0", job_id: "job-ret-1", retainer_series_id: "ser-1", period_index: 0, period_ym: "2026-04", revenue: 2000, direct_costs: 500, period_status: "active", rate_tier_id: "tier-1", vat_applicable: "Yes" },
    { id: "p1", job_id: "job-ret-1", retainer_series_id: "ser-1", period_index: 1, period_ym: "2026-05", revenue: 0, direct_costs: 0, period_status: "paused", rate_tier_id: "tier-1", vat_applicable: "Yes" },
    { id: "p2", job_id: "job-ret-1", retainer_series_id: "ser-1", period_index: 2, period_ym: "2026-06", revenue: 0, direct_costs: 0, period_status: "paused", rate_tier_id: "tier-1", vat_applicable: "Yes" },
    { id: "p3", job_id: "job-ret-1", retainer_series_id: "ser-1", period_index: 3, period_ym: "2026-07", revenue: 4000, direct_costs: 800, period_status: "active", rate_tier_id: "tier-2", vat_applicable: "Yes" },
    { id: "p4", job_id: "job-ret-1", retainer_series_id: "ser-1", period_index: 4, period_ym: "2026-08", revenue: 4000, direct_costs: 800, period_status: "active", rate_tier_id: "tier-2", vat_applicable: "Yes" },
    { id: "p5", job_id: "job-ret-1", retainer_series_id: "ser-1", period_index: 5, period_ym: "2026-09", revenue: 4000, direct_costs: 800, period_status: "active", rate_tier_id: "tier-2", vat_applicable: "Yes" },
  ];

  const vecs = computeJobVectors({
    jobs: [job],
    invoices: [],
    expenses: [],
    retainerPeriods: periods,
    retainerSeries: series,
    retainerRateTiers: tiers,
    tenantKeyInfo: tki,
    tabType: "confirmed",
  });
  const rollups = computeCalcsRollups({ confirmedVectors: vecs, pipelineVectors: [], tenantKeyInfo: tki, fyCalendar });
  assert.deepEqual(
    rollups.slice(0, 6).map((r) => ROUND2(r.confirmed_revenue)),
    [2000, 0, 0, 4000, 4000, 4000]
  );
  assert.deepEqual(
    rollups.slice(0, 6).map((r) => ROUND2(r.confirmed_direct_costs)),
    [500, 0, 0, 800, 800, 800]
  );
  // Zero double-counting across PL buckets (PL1 = Apr only, PL2 = Jul–Sep only)
  assert.equal(ROUND2(rollups[0].plBreakdowns.confirmed.PL1.retainerRevenue), 2000);
  assert.equal(ROUND2(rollups[3].plBreakdowns.confirmed.PL2.retainerRevenue), 4000);
  assert.equal(ROUND2(rollups[3].plBreakdowns.confirmed.PL1.retainerRevenue), 0);
});

test("Cat213.3 — decoupled quarterly billing recognizes monthly while cash/VAT land on invoice month", () => {
  const tki = { fy_start_date: "2026-04-01", vat_rate: 0.2, uneven_split: "Yes" };
  const fyCalendar = computeFyCalendar("2026-04-01", { fyCount: 1 });
  const series = [
    { id: "ser-q", series_type: "fixed", start_date: "1-Apr-26", end_date: "30-Jun-26", base_revenue: 2000, base_direct_costs: 0, billing_interval_months: 3 },
  ];
  const tiers = [
    { id: "tier-q", retainer_series_id: "ser-q", effective_from_ym: "2026-04", monthly_revenue: 2000, monthly_direct_costs: 0, billing_interval_months: 3, billing_timing: "upfront", tier_status: "active" },
  ];
  const job = {
    id: "job-q",
    tab_type: "confirmed",
    job_type: "Retainer",
    retainer_series_id: "ser-q",
    customer_name: "Beta",
    job_name: "Quarterly advisory",
    start_date: "1-Apr-26",
    end_date: "30-Jun-26",
    date_confirmed: "1-Apr-26",
    revenue: 2000,
    direct_costs: 0,
    vat_applicable: "Yes",
  };
  const periods = [
    { id: "pq0", job_id: "job-q", retainer_series_id: "ser-q", period_index: 0, period_ym: "2026-04", revenue: 2000, direct_costs: 0, period_status: "active", billing_group_key: "bg:2026-04:3m", vat_applicable: "Yes" },
    { id: "pq1", job_id: "job-q", retainer_series_id: "ser-q", period_index: 1, period_ym: "2026-05", revenue: 2000, direct_costs: 0, period_status: "active", billing_group_key: "bg:2026-04:3m", vat_applicable: "Yes" },
    { id: "pq2", job_id: "job-q", retainer_series_id: "ser-q", period_index: 2, period_ym: "2026-06", revenue: 2000, direct_costs: 0, period_status: "active", billing_group_key: "bg:2026-04:3m", vat_applicable: "Yes" },
  ];
  const invoices = [
    { id: "inv-q1", job_id: "job-q", retainer_period_id: "pq0", row_offset: 1, slot_index: 0, invoice_ref: "INV-Q1", amount: 6000, of_which_recharged: 0, send_date: "1-Apr-26", days_to_pay: 0, status: "Paid" },
  ];
  const vecs = computeJobVectors({ jobs: [job], invoices, expenses: [], retainerPeriods: periods, retainerSeries: series, retainerRateTiers: tiers, tenantKeyInfo: tki, tabType: "confirmed" });
  const rollups = computeCalcsRollups({ confirmedVectors: vecs, pipelineVectors: [], tenantKeyInfo: tki, fyCalendar });
  assert.deepEqual(rollups.slice(0, 3).map((r) => ROUND2(r.confirmed_revenue)), [2000, 2000, 2000]);
  assert.equal(ROUND2(rollups[0].confirmed_cash_in), 7200);
  assert.equal(ROUND2(rollups[1].confirmed_cash_in), 0);
  assert.equal(ROUND2(rollups[2].confirmed_cash_in), 0);

  // Pausing May adjusts group fee recognition to £2,000, £0, £2,000
  const pausedPeriods = periods.map((p) => (p.id === "pq1" ? { ...p, period_status: "paused", revenue: 0 } : p));
  const pausedInvs = [{ ...invoices[0], amount: 4000 }];
  const vecsPaused = computeJobVectors({ jobs: [job], invoices: pausedInvs, expenses: [], retainerPeriods: pausedPeriods, retainerSeries: series, retainerRateTiers: tiers, tenantKeyInfo: tki, tabType: "confirmed" });
  const rollPaused = computeCalcsRollups({ confirmedVectors: vecsPaused, pipelineVectors: [], tenantKeyInfo: tki, fyCalendar });
  assert.deepEqual(rollPaused.slice(0, 3).map((r) => ROUND2(r.confirmed_revenue)), [2000, 0, 2000]);
});

test("Cat213.4 — zero-drift [VarRetainer] consolidation equivalence (Incredibble shape with >1.5x override & >3 expenses)", () => {
  const tki = { fy_start_date: "2026-01-01", vat_rate: 0.2, uneven_split: "Yes" };
  const fyCalendar = computeFyCalendar("2026-01-01", { fyCount: 1 });
  const legacySeries = [{ id: "vs-1", series_type: "variable", base_revenue: 4170, base_direct_costs: 2250, start_date: "1-Feb-26", end_date: "31-Dec-50", no_end_date: true }];
  const monthsData = [
    { ym: "2026-02", s: "1-Feb-26", e: "28-Feb-26", rev: 2963.51, dc: 800, exps: [800] },
    { ym: "2026-03", s: "1-Mar-26", e: "31-Mar-26", rev: 7420.80, dc: 4022, exps: [1000, 1000, 1000, 1022] },
    { ym: "2026-04", s: "1-Apr-26", e: "30-Apr-26", rev: 4170, dc: 2250, exps: [2250] },
  ];

  const legacyJobs = monthsData.map((m, idx) => ({
    id: `vj-${idx}`,
    tab_type: "confirmed",
    job_type: "Retainer",
    retainer_series_id: "vs-1",
    customer_name: "Yondr",
    job_name: `Editorial - ${m.ym}`,
    start_date: m.s,
    end_date: m.e,
    revenue: m.rev,
    direct_costs: m.dc,
    vat_applicable: "Yes",
    uneven_split: "[VarRetainer] Editorial | baseRev:4170 | baseDC:2250 | end:31-Dec-2050 | day:28",
  }));
  const legacyInvs = monthsData.map((m, idx) => ({ id: `vi-${idx}`, job_id: `vj-${idx}`, invoice_ref: `INV-${idx}`, amount: m.rev, send_date: m.e, days_to_pay: 30, status: "Sent" }));
  const legacyExps = monthsData.flatMap((m, idx) =>
    m.exps.map((ea, ei) => ({ id: `ve-${idx}-${ei}`, job_id: `vj-${idx}`, amount: ea, vat_applicable: "Yes", received_date: m.e, days_to_pay: 30, status: "Sent" }))
  );

  const consSeries = [{ id: "vs-1", series_type: "fixed", base_revenue: 4170, base_direct_costs: 2250, start_date: "1-Feb-26", end_date: "30-Apr-26", no_end_date: false }];
  const consJob = { id: "vj-0", tab_type: "confirmed", job_type: "Retainer", retainer_series_id: "vs-1", customer_name: "Yondr", job_name: "Editorial", start_date: "1-Feb-26", end_date: "30-Apr-26", revenue: 4170, direct_costs: 2250, vat_applicable: "Yes", uneven_split: "" };
  const consPeriods = monthsData.map((m, idx) => ({
    id: `cp-${idx}`,
    job_id: "vj-0",
    retainer_series_id: "vs-1",
    period_index: idx,
    period_ym: m.ym,
    revenue: m.rev,
    direct_costs: m.dc,
    vat_applicable: "Yes",
    is_manual_override: idx < 2,
    metadata: { sourceRowOffset: idx + 1, unifiedPeriodAnchor: true },
  }));
  const consInvs = legacyInvs.map((inv, idx) => ({ ...inv, job_id: "vj-0", retainer_period_id: `cp-${idx}`, row_offset: idx + 1, slot_index: 0 }));
  const consExps = monthsData.flatMap((m, idx) =>
    m.exps.map((ea, ei) => ({ id: `ve-${idx}-${ei}`, job_id: "vj-0", retainer_period_id: `cp-${idx}`, row_offset: idx + 1 + Math.floor(ei / 3), slot_index: ei % 3, amount: ea, vat_applicable: "Yes", received_date: m.e, days_to_pay: 30, status: "Sent" }))
  );

  const legV = computeJobVectors({ jobs: legacyJobs, invoices: legacyInvs, expenses: legacyExps, retainerSeries: legacySeries, tenantKeyInfo: tki, tabType: "confirmed" });
  const conV = computeJobVectors({ jobs: [consJob], invoices: consInvs, expenses: consExps, retainerPeriods: consPeriods, retainerSeries: consSeries, tenantKeyInfo: tki, tabType: "confirmed" });
  const legR = computeCalcsRollups({ confirmedVectors: legV, pipelineVectors: [], tenantKeyInfo: tki, fyCalendar });
  const conR = computeCalcsRollups({ confirmedVectors: conV, pipelineVectors: [], tenantKeyInfo: tki, fyCalendar });

  for (let i = 0; i < 6; i++) {
    assert.equal(ROUND2(conR[i].confirmed_revenue), ROUND2(legR[i].confirmed_revenue), `month ${i} rev`);
    assert.equal(ROUND2(conR[i].confirmed_direct_costs), ROUND2(legR[i].confirmed_direct_costs), `month ${i} dc`);
    assert.equal(ROUND2(conR[i].confirmed_cash_in), ROUND2(legR[i].confirmed_cash_in), `month ${i} cash in`);
  }

  const legPr = computeJobPeriodRecognitions({ confirmedVectors: legV, tenantKeyInfo: tki, fyCalendar });
  const conPr = computeJobPeriodRecognitions({ confirmedVectors: conV, tenantKeyInfo: tki, fyCalendar });
  const sumByYm = (arr) => Object.fromEntries(arr.reduce((m, x) => m.set(x.period_ym, ROUND2((m.get(x.period_ym) || 0) + x.recognised_revenue)), new Map()));
  assert.deepEqual(sumByYm(conPr), sumByYm(legPr));

  const legMb = computeMonthlyClientBreakdown({ confirmedVectors: legV, tenantKeyInfo: tki, fyCalendar });
  const conMb = computeMonthlyClientBreakdown({ confirmedVectors: conV, tenantKeyInfo: tki, fyCalendar });
  assert.deepEqual(
    conMb.slice(0, 6).map((m) => ROUND2(m.confirmedItems.reduce((s, it) => s + (Number(it.revenue) || 0), 0))),
    legMb.slice(0, 6).map((m) => ROUND2(m.confirmedItems.reduce((s, it) => s + (Number(it.revenue) || 0), 0)))
  );
});

test("Cat213.5 — proactive alert suppression on paused months & inbound Sheet Bridge lifecycle preservation", async () => {
  const job = {
    id: "job-pa-1",
    client_id: "c-1",
    client_name: "Demo",
    tab_type: "confirmed",
    job_type: "Retainer",
    retainer_series_id: "s-1",
    sheet_row_num: 3,
    sheet_child_row_count: 2,
    customer_name: "Acme",
    job_name: "Retainer",
    revenue: 2000,
    direct_costs: 0,
    vat_applicable: "Yes",
    start_date: "1-Jan-26",
    end_date: "28-Feb-26",
    extra_fields: {},
  };
  const periods = [
    { id: "p-jan", job_id: "job-pa-1", period_index: 0, period_ym: "2026-01", start_date: "1-Jan-26", end_date: "31-Jan-26", revenue: 0, direct_costs: 0, rate_tier_id: "t-1", period_status: "paused", is_manual_override: false, billing_group_key: "", metadata: { sourceRowOffset: 1, unifiedPeriodAnchor: true } },
    { id: "p-feb", job_id: "job-pa-1", period_index: 1, period_ym: "2026-02", start_date: "1-Feb-26", end_date: "28-Feb-26", revenue: 2000, direct_costs: 0, rate_tier_id: "t-1", period_status: "active", is_manual_override: false, billing_group_key: "", metadata: { sourceRowOffset: 2, unifiedPeriodAnchor: true } },
  ];
  const invFeb = { id: "i-feb", job_id: "job-pa-1", retainer_period_id: "p-feb", row_offset: 2, slot_index: 0, invoice_ref: "INV-FEB", amount: 2000, send_date: "1-Feb-26", days_to_pay: 30, status: "Sent" };

  const alerts = await checkRetainerInvoicesFromEntities_("Demo", {
    now: new Date(2026, 3, 15),
    relationalBundle: {
      confirmedJobs: [job],
      pipelineJobs: [],
      invoicesByJobId: new Map([["job-pa-1", [invFeb]]]),
      expensesByJobId: new Map(),
      retainerPeriodsByJobId: new Map([["job-pa-1", periods]]),
      seriesById: new Map([["s-1", { id: "s-1", series_type: "fixed" }]]),
      bridgeLayoutByTab: {},
    },
  });
  assert.equal(alerts.length, 0, "Paused Jan + sent Feb must emit zero retainer invoice alerts");

  // Sheet Bridge inbound extraction preserves lifecycle metadata when child row dates/amounts are blank
  const seriesById = new Map([["s-1", { id: "s-1", series_type: "fixed" }]]);
  const extracted = extractFixedRetainerPeriodsForJob({
    job: { ...job, extra_fields: { "1:0": "Acme", "1:1": "Retainer", "1:34": "Yes" } },
    seriesById,
    invoicesForJob: [],
    expensesForJob: [],
    existingPeriods: [periods[0]],
  });
  assert.equal(extracted.periods.length, 2);
  assert.equal(extracted.periods[0].period_ym, "2026-01");
  assert.equal(extracted.periods[0].period_status, "paused");
  assert.equal(extracted.periods[0].rate_tier_id, "t-1");
  assert.equal(extracted.periods[0].metadata.unifiedPeriodAnchor, true);
});

test("Cat213.7 — extractFixedRetainerPeriodsForJob preserves multi-expense overflow & paused months", () => {
  const seriesById = new Map([["s-ov", { id: "s-ov", series_type: "fixed" }]]);
  const baseJob = {
    id: "job-ov-1",
    client_id: "c-1",
    client_name: "Demo",
    tab_type: "confirmed",
    job_type: "Retainer",
    retainer_series_id: "s-ov",
    sheet_row_num: 10,
    sheet_child_row_count: 5,
    customer_name: "Yondr",
    job_name: "Editorial work",
    revenue: 4170,
    direct_costs: 2250,
    vat_applicable: "Yes",
    start_date: "1-Feb-26",
    end_date: "31-May-26",
    extra_fields: {
      "1:0": "Yondr", "1:1": "Editorial work", "1:34": "Yes",
      "2:0": "Yondr", "2:1": "Editorial work", "2:34": "Yes",
      "3:0": "Yondr", "3:1": "Editorial work", "3:34": "Yes",
      "4:0": "Yondr", "4:1": "Editorial work", "4:34": "Yes",
      "5:0": "Yondr", "5:1": "Editorial work", "5:34": "Yes",
    },
  };
  const existingPeriods = [
    {
      id: "p-m1", job_id: "job-ov-1", period_index: 0, period_ym: "2026-02",
      start_date: "1-Feb-26", end_date: "28-Feb-26", revenue: 5000, direct_costs: 2400,
      rate_tier_id: "t-base", period_status: "active", is_manual_override: true, billing_group_key: "",
      metadata: { sourceRowOffset: 1, unifiedPeriodAnchor: true, revenueOverridden: true },
    },
    {
      id: "p-m2", job_id: "job-ov-1", period_index: 1, period_ym: "2026-03",
      start_date: "1-Mar-26", end_date: "31-Mar-26", revenue: 4170, direct_costs: 2250,
      rate_tier_id: "t-base", period_status: "active", is_manual_override: false, billing_group_key: "grp-q1",
      metadata: { sourceRowOffset: 3, unifiedPeriodAnchor: true },
    },
    {
      id: "p-m3", job_id: "job-ov-1", period_index: 2, period_ym: "2026-04",
      start_date: "1-Apr-26", end_date: "30-Apr-26", revenue: 0, direct_costs: 0,
      rate_tier_id: "t-base", period_status: "paused", is_manual_override: false, billing_group_key: "",
      metadata: { sourceRowOffset: 4, unifiedPeriodAnchor: true },
    },
    {
      id: "p-m4", job_id: "job-ov-1", period_index: 3, period_ym: "2026-05",
      start_date: "1-May-26", end_date: "31-May-26", revenue: 4170, direct_costs: 2250,
      rate_tier_id: "t-base", period_status: "active", is_manual_override: false, billing_group_key: "",
      metadata: { sourceRowOffset: 5, unifiedPeriodAnchor: true },
    },
  ];
  const invoicesForJob = [
    { id: "i-1", job_id: "job-ov-1", retainer_period_id: "p-m1", row_offset: 1, slot_index: 0, send_date: "28-Feb-26", amount: 5000 },
    { id: "i-2", job_id: "job-ov-1", retainer_period_id: "p-m2", row_offset: 3, slot_index: 0, send_date: "28-Mar-26", amount: 4170 },
    { id: "i-3", job_id: "job-ov-1", retainer_period_id: "p-m4", row_offset: 5, slot_index: 0, send_date: "28-May-26", amount: 4170 },
  ];
  const expensesForJob = [
    { id: "e-1", job_id: "job-ov-1", retainer_period_id: "p-m1", row_offset: 1, slot_index: 0, amount: 600 },
    { id: "e-2", job_id: "job-ov-1", retainer_period_id: "p-m1", row_offset: 1, slot_index: 1, amount: 600 },
    { id: "e-3", job_id: "job-ov-1", retainer_period_id: "p-m1", row_offset: 1, slot_index: 2, amount: 600 },
    { id: "e-4", job_id: "job-ov-1", retainer_period_id: "p-m1", row_offset: 2, slot_index: 0, amount: 600 },
    { id: "e-5", job_id: "job-ov-1", retainer_period_id: "p-m2", row_offset: 3, slot_index: 0, amount: 750 },
    { id: "e-6", job_id: "job-ov-1", retainer_period_id: "p-m2", row_offset: 3, slot_index: 1, amount: 750 },
    { id: "e-7", job_id: "job-ov-1", retainer_period_id: "p-m2", row_offset: 3, slot_index: 2, amount: 750 },
  ];

  const extracted = extractFixedRetainerPeriodsForJob({
    job: baseJob,
    seriesById,
    invoicesForJob,
    expensesForJob,
    existingPeriods,
  });
  assert.equal(extracted.periods.length, 4, "Must preserve all 4 periods without swallowing months after >=3 expense buckets");
  assert.deepEqual(
    extracted.periods.map((p) => p.period_ym),
    ["2026-02", "2026-03", "2026-04", "2026-05"]
  );
  assert.equal(extracted.periods[0].is_manual_override, true);
  assert.equal(extracted.periods[0].revenue, 5000);
  assert.equal(extracted.periods[1].billing_group_key, "grp-q1");
  assert.equal(extracted.periods[2].period_status, "paused");
  assert.equal(extracted.periods[2].revenue, 0);
  for (const p of extracted.periods) {
    assert.equal(p.rate_tier_id, "t-base");
    assert.equal(p.metadata.unifiedPeriodAnchor, true);
  }
  const expLinkById = new Map(extracted.expensePeriodLinks.map((l) => [l.expenseId, l.periodIndex]));
  assert.equal(expLinkById.get("e-4"), 0, "Overflow 4th expense on row_offset=2 must stay linked to period 0");
  assert.equal(expLinkById.get("e-5"), 1, "Month 2 expenses on row_offset=3 must stay linked to period 1");
});

test("Cat213.6 — static security, Stage 7B forbidden tokens, emoji & zero-jargon checks", () => {
  const apiSrc = fs.readFileSync(path.join(ROOT, "pages/api/portal/retainer-lifecycle.js"), "utf8");
  for (const reqToken of ["resolveLiveSessionUser", "assertTrustedOrigin", "isReadOnlySession", "checkRateLimit", "assertClientPortalLive", "sanitizeSpreadsheetTerms"]) {
    assert.ok(apiSrc.includes(reqToken), `API route must include ${reqToken}`);
  }
  const uiSrc = fs
    .readFileSync(path.join(ROOT, "components/portal/jobs/RetainerLifecycleSection.jsx"), "utf8")
    .replaceAll("sanitizeSpreadsheetTerms", "");
  assert.equal(
    /\b(parentRowNum|sheetRow|rowIndex|colLetter|colIndex|clientSheetId|masterSheetId|reconSheetId)\b/.test(uiSrc),
    false,
    "RetainerLifecycleSection must contain zero Stage 7B forbidden tokens"
  );
  assert.equal(/[\u{1F300}-\u{1FAFF}]/u.test(uiSrc), false, "RetainerLifecycleSection must contain zero emojis");
  for (const banned of ["spreadsheet", "google sheet", "importrange", "cellref", "keyinfo", "confcalcs"]) {
    assert.equal(uiSrc.toLowerCase().includes(banned), false, `UI must not contain jargon: ${banned}`);
  }
});

test("Cat213.8 — bidirectional [UnifiedRetainer] Sheet Bridge codec eliminates ConfCalcs smearing & collapses inbound", () => {
  const jobId = "2d24fa06-5c3f-4c84-b726-f451b85e30c0";
  const seriesId = "70d04366-1a6c-45dc-a8a8-fa8e78678c2f";
  const job = {
    id: jobId,
    client_id: "c-1",
    client_name: "Incredibble",
    tab_type: "confirmed",
    job_type: "Retainer",
    customer_name: "Yondr | Editorial",
    job_name: "Editorial work",
    project_code: "",
    product_line: "PL1",
    vat_applicable: "Yes",
    revenue: 4170,
    direct_costs: 2250,
    start_date: "1-Feb-26",
    end_date: "31-Dec-50",
    no_end_date: true,
    date_confirmed: "1-Feb-26",
    uneven_split: "",
    sheet_row_num: 2,
    sheet_child_row_count: 5,
    retainer_series_id: seriesId,
    raw_scalars: {},
  };
  const seriesRecord = { id: seriesId, series_type: "fixed", base_revenue: 4170, base_direct_costs: 2250, product_line: "PL1", start_date: "1-Feb-26" };
  const rateTiers = [
    { id: "t-1", retainer_series_id: seriesId, effective_from_ym: "2026-02", effective_to_ym: "2026-04", monthly_revenue: 4170, monthly_direct_costs: 2250, billing_interval_months: 1, billing_timing: "upfront", invoice_send_day: 28, tier_status: "active", product_line: "PL1" },
    { id: "t-2", retainer_series_id: seriesId, effective_from_ym: "2026-05", effective_to_ym: null, monthly_revenue: 8000, monthly_direct_costs: 3000, billing_interval_months: 1, billing_timing: "upfront", invoice_send_day: 28, tier_status: "active", product_line: "PL2" },
  ];
  const periods = [
    { id: "p-mar", job_id: jobId, retainer_series_id: seriesId, period_index: 0, period_ym: "2026-03", start_date: "1-Mar-26", end_date: "31-Mar-26", revenue: 7420.8, direct_costs: 4022, vat_applicable: "Yes", product_line: "PL1", rate_tier_id: "t-1", period_status: "active", is_manual_override: true, billing_group_key: "", metadata: { sourceRowOffset: 1, unifiedPeriodAnchor: true, revenueOverridden: true } },
    { id: "p-apr", job_id: jobId, retainer_series_id: seriesId, period_index: 1, period_ym: "2026-04", start_date: "1-Apr-26", end_date: "30-Apr-26", revenue: 0, direct_costs: 0, vat_applicable: "Yes", product_line: "PL1", rate_tier_id: "t-1", period_status: "paused", is_manual_override: false, billing_group_key: "", metadata: { sourceRowOffset: 3, unifiedPeriodAnchor: true } },
    { id: "p-may", job_id: jobId, retainer_series_id: seriesId, period_index: 2, period_ym: "2026-05", start_date: "1-May-26", end_date: "31-May-26", revenue: 8000, direct_costs: 3000, vat_applicable: "Yes", product_line: "PL2", rate_tier_id: "t-2", period_status: "active", is_manual_override: false, billing_group_key: "", metadata: { sourceRowOffset: 4, unifiedPeriodAnchor: true } },
  ];
  const invoices = [
    { id: "i-mar", job_id: jobId, retainer_period_id: "p-mar", row_offset: 1, slot_index: 0, invoice_ref: "INV-MAR", amount: 7420.8, send_date: "28-Mar-26", days_to_pay: 30, status: "Sent" },
    { id: "i-may", job_id: jobId, retainer_period_id: "p-may", row_offset: 4, slot_index: 0, invoice_ref: "PLACE-INV-1", amount: 8000, send_date: "28-May-26", days_to_pay: 30, status: "Placeholder" },
  ];
  const expenses = [
    { id: "e-1", job_id: jobId, retainer_period_id: "p-mar", row_offset: 1, slot_index: 0, description: "C1", amount: 1000, vat_applicable: "Yes", received_date: "31-Mar-26", days_to_pay: 30, status: "Paid" },
    { id: "e-2", job_id: jobId, retainer_period_id: "p-mar", row_offset: 1, slot_index: 1, description: "C2", amount: 1000, vat_applicable: "Yes", received_date: "31-Mar-26", days_to_pay: 30, status: "Paid" },
    { id: "e-3", job_id: jobId, retainer_period_id: "p-mar", row_offset: 1, slot_index: 2, description: "C3", amount: 1000, vat_applicable: "Yes", received_date: "31-Mar-26", days_to_pay: 30, status: "Paid" },
    { id: "e-4", job_id: jobId, retainer_period_id: "p-mar", row_offset: 2, slot_index: 0, description: "C4", amount: 1022, vat_applicable: "Yes", received_date: "31-Mar-26", days_to_pay: 30, status: "Paid" },
  ];

  const header = [buildCanonicalJobTabHeaderRow("Confirmed", { isJobCosting: false })];
  const projected = projectPhase8ModelToTabGrid({
    tabName: "Confirmed",
    jobs: [job],
    invoicesByJobId: new Map([[jobId, invoices]]),
    expensesByJobId: new Map([[jobId, expenses]]),
    retainerPeriodsByJobId: new Map([[jobId, periods]]),
    seriesById: new Map([[seriesId, seriesRecord]]),
    retainerRateTiersBySeriesId: new Map([[seriesId, rateTiers]]),
    baseValuesGrid: header,
    baseFormulasGrid: header,
    expandUnifiedRetainersForBridge: true,
    tenantKeyInfo: { no_end_date_retainer_months: 18, vat_rate: 0.2 },
  });

  const calcsGrid = synthesizeJobCalcsGrid({
    tabName: "ConfCalcs",
    sourceValuesGrid: projected.valuesGrid,
    tenantKeyInfo: { vat_rate: 0.2, no_end_date_retainer_months: 18 },
  });
  // Row 1 (Mar 2026 primary): esMonths === 1, etRevPm === 7420.80, NOT smeared across 2 months!
  assert.equal(calcsGrid[1][148], 1, "Mar 2026 >1.5x override must recognize in 1 month");
  assert.equal(ROUND2(calcsGrid[1][149]), 7420.8);
  // Row 2 (Mar 2026 overflow): 4th expense preserved with valid cash/VAT col 196
  assert.equal(ROUND2(calcsGrid[2][149]), 0);
  assert.equal(ROUND2(calcsGrid[2][196]), 1226.4);
  // Row 3 (Apr 2026 paused): £0 rev / £0 cost
  assert.equal(ROUND2(calcsGrid[3][149]), 0);
  assert.equal(ROUND2(calcsGrid[3][150]), 0);
  // Row 4 (May 2026 tier uplift to PL2): £8,000 rev on PL2
  assert.equal(ROUND2(calcsGrid[4][149]), 8000);
  assert.equal(calcsGrid[4][228], "PL2");

  // Inbound round-trip collapses back into 1 canonical parent job with all 2 invoices & 4 expenses intact
  const parsed = parseTabGridToRelationalModel({
    clientId: "c-1",
    clientName: "Incredibble",
    tabName: "Confirmed",
    valuesGrid: projected.valuesGrid,
    formulasGrid: projected.formulasGrid,
    notesGrid: projected.notesGrid,
  });
  const collapsed = collapseInboundUnifiedRetainersFromSheetBridge({
    parsedJobs: parsed.jobs,
    existingJobs: [job],
    existingPeriods: periods,
  });
  assert.equal(collapsed.length, 1);
  assert.equal(collapsed[0].id, jobId);
  assert.equal(collapsed[0].job_name, "Editorial work");
  assert.equal(collapsed[0].uneven_split, "");
  assert.equal(collapsed[0].revenue, 4170);
  assert.equal(collapsed[0].invoices.length, 2);
  assert.equal(collapsed[0].expenses.length, 4);
  assert.equal(collapsed[0].expenses.filter((e) => e.retainer_period_id === "p-mar").length, 4);
});
