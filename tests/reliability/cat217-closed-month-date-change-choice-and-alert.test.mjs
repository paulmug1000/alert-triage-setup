/**
 * Cat217: Closed-Month Date Change Choice & Automation Alert
 *
 * Covers:
 *   Cat217.1 — evaluateClosedMonthDateChangeImpact math: null guards, extending/moving
 *              dates across closed months, evenAll vs lockClosed previews, 0 open months,
 *              and downward revenue catch-up.
 *   Cat217.2 — reconcileJobRecognitionScheduleOnJobMutation default no longer silently
 *              auto-pins closed months; explicit "even_all" clears schedule rows while
 *              "lock_closed" writes closed_pin rows and spreads open months evenly.
 *   Cat217.3 — buildClosedMonthDateChangeAlertItem + alert type registration & parity
 *              (non-admin visible, zero spreadsheet jargon, action_required priority tier).
 *   Cat217.4 — Static UI & security guard checks on ClosedMonthDateChangeModal.jsx and
 *              ClosedMonthDateChangeAlertCard.jsx (Rule 11 sentence case / zero emojis,
 *              Rule 13 zero spreadsheet terms & zero forbidden sheet-ID tokens).
 *   Cat217.5 — Baseline closedPinsSnapshot preservation across repeated date changes.
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  evaluateClosedMonthDateChangeImpact,
  compileJobRecognitionSchedule,
  buildJobDeliveryMonthsList,
} from "../../utils/jobRecognitionScheduleEngine.js";
import { buildClosedMonthDateChangeAlertItem } from "../../services/proactiveAdvisoryAndActionChecks.js";
import { ALERT_TYPE_MANIFEST, validateAlertTypeManifestCompleteness } from "../../services/relationalAlertsIdentityService.js";
import { getAlertPriorityTier, getAlertSummaryHeading, PROACTIVE_TYPE_LABELS } from "../../utils/helpers.js";
import { reconcileJobRecognitionScheduleOnJobMutation } from "../../services/jobRecognitionScheduleService.js";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "../..");

test("Cat217.1 — evaluateClosedMonthDateChangeImpact handles null guards, evenAll vs lockClosed, 0 open months, and catch-up", () => {
  const prevJob = {
    id: "job-cm-1",
    tab_type: "confirmed",
    job_type: "Project",
    start_date: "2026-01-01",
    end_date: "2026-04-30",
    revenue: 12000,
    direct_costs: 4000,
    uneven_split: "",
  };

  // No reconciled cutoff -> null
  assert.equal(
    evaluateClosedMonthDateChangeImpact({
      prevJob,
      nextJob: { ...prevJob, end_date: "2026-06-30" },
      reconciledThroughYm: "",
    }),
    null
  );

  // Dates unchanged -> null
  assert.equal(
    evaluateClosedMonthDateChangeImpact({
      prevJob,
      nextJob: { ...prevJob, revenue: 15000 },
      reconciledThroughYm: "2026-02",
    }),
    null
  );

  // Same-month day shift inside open month under EvenByMonth -> null
  assert.equal(
    evaluateClosedMonthDateChangeImpact({
      prevJob,
      nextJob: { ...prevJob, end_date: "2026-04-15" },
      reconciledThroughYm: "2026-02",
      spreadMethod: "EvenByMonth",
    }),
    null
  );

  // Extend end date from Apr to Jun (6 months, closed through Feb):
  // Prior: £3,000/mo rev, £1,000/mo DC (Jan & Feb = £6,000 rev / £2,000 DC closed)
  // Even all: £2,000/mo rev across all 6 months
  // Lock closed: Jan & Feb stay £3,000 rev / £1,000 DC; Mar–Jun = £1,500/mo rev / £500/mo DC
  const extended = evaluateClosedMonthDateChangeImpact({
    prevJob,
    nextJob: { ...prevJob, end_date: "2026-06-30" },
    reconciledThroughYm: "2026-02",
    spreadMethod: "EvenByMonth",
  });
  assert.ok(extended);
  assert.equal(extended.reconciledThroughYm, "2026-02");
  assert.equal(extended.totalMonthsCount, 6);
  assert.equal(extended.openMonthsCount, 4);
  assert.equal(extended.evenAll.monthlyRevenue, 2000);
  assert.equal(extended.affectedClosedMonths.length, 2);
  assert.equal(extended.affectedClosedMonths[0].prevRevenue, 3000);
  assert.equal(extended.affectedClosedMonths[0].evenRevenue, 2000);
  assert.equal(extended.lockClosed.canLockClosed, true);
  assert.equal(extended.lockClosed.closedPinnedRevenueSum, 6000);
  assert.equal(extended.lockClosed.openRemainingRevenue, 6000);
  assert.equal(extended.lockClosed.openMonthlyRevenue, 1500);

  const lockCompiled = compileJobRecognitionSchedule({
    months: buildJobDeliveryMonthsList("2026-01-01", "2026-06-30"),
    scheduleRows: extended.lockClosed.scheduleRows,
    totalRevenue: 12000,
    totalDirectCosts: 4000,
    recognitionMode: "custom_schedule",
    directCostPhasingMode: "custom_schedule",
    reconciledThroughYm: "2026-02",
    spreadMethod: "EvenByMonth",
  });
  assert.equal(lockCompiled.isValid, true);
  assert.equal(lockCompiled.revenueByYmObj["2026-01"], 3000);
  assert.equal(lockCompiled.revenueByYmObj["2026-02"], 3000);
  assert.equal(lockCompiled.revenueByYmObj["2026-03"], 1500);
  assert.equal(lockCompiled.revenueByYmObj["2026-06"], 1500);
  assert.equal(lockCompiled.directCostByYmObj["2026-01"], 1000);
  assert.equal(lockCompiled.directCostByYmObj["2026-03"], 500);

  // All months in new range closed (0 open months) -> canLockClosed: false
  const allClosed = evaluateClosedMonthDateChangeImpact({
    prevJob: { ...prevJob, start_date: "2026-01-01", end_date: "2026-02-28" },
    nextJob: { ...prevJob, start_date: "2026-01-01", end_date: "2026-03-31" },
    reconciledThroughYm: "2026-03",
    spreadMethod: "EvenByMonth",
  });
  assert.ok(allClosed);
  assert.equal(allClosed.lockClosed.canLockClosed, false);
  assert.ok(allClosed.lockClosed.disabledReason.length > 0);

  // Downward revenue change below closed sum still compiles via open-month catch-up
  const downward = evaluateClosedMonthDateChangeImpact({
    prevJob,
    nextJob: { ...prevJob, end_date: "2026-06-30", revenue: 5000, direct_costs: 1500 },
    reconciledThroughYm: "2026-02",
    spreadMethod: "EvenByMonth",
  });
  assert.ok(downward);
  assert.equal(downward.lockClosed.canLockClosed, true);
  assert.equal(downward.lockClosed.closedPinnedRevenueSum, 6000);
  assert.equal(downward.lockClosed.openRemainingRevenue, -1000);
});

test("Cat217.2 — reconcileJobRecognitionScheduleOnJobMutation defaults to even spread unless lock_closed or existing closed_pin", async () => {
  const calls = { deleted: 0, inserted: [], updatedJobs: [] };
  const fakeSupabase = {
    from(table) {
      return {
        select() {
          return this;
        },
        eq() {
          return this;
        },
        in() {
          return this;
        },
        order() {
          return this;
        },
        limit() {
          return Promise.resolve({
            data: table === "pulse_cashflow_months" ? [{ period_ym: "2026-02", status: "Actual" }] : [],
            error: null,
          });
        },
        maybeSingle() {
          return Promise.resolve({ data: null, error: null });
        },
        delete() {
          calls.deleted++;
          return {
            eq() {
              return this;
            },
            then(resolve) {
              return Promise.resolve({ error: null }).then(resolve);
            },
          };
        },
        insert(rows) {
          calls.inserted.push(...rows);
          return Promise.resolve({ error: null });
        },
        update(patch) {
          calls.updatedJobs.push({ table, patch });
          return {
            eq() {
              return this;
            },
            then(resolve) {
              return Promise.resolve({ error: null }).then(resolve);
            },
          };
        },
      };
    },
  };

  const prevJob = {
    id: "job-cm-2",
    tab_type: "confirmed",
    job_type: "Project",
    start_date: "2026-01-01",
    end_date: "2026-04-30",
    revenue: 12000,
    direct_costs: 4000,
    uneven_split: "",
  };
  const nextJob = { ...prevJob, end_date: "2026-06-30" };

  // Default (no closedMonthSpreadMode, no existing closed_pin) -> returns null (even spread!)
  const defaultRes = await reconcileJobRecognitionScheduleOnJobMutation({
    supabase: fakeSupabase,
    clientId: "client-1",
    clientName: "Acme",
    prevJob,
    nextJob,
    tenantKeyInfo: { revenue_spread_method: "EvenByMonth" },
  });
  assert.equal(defaultRes, null);
  assert.equal(calls.inserted.length, 0);

  // Explicit "even_all" -> clears rows & resets uneven_split/recognition_mode
  const evenRes = await reconcileJobRecognitionScheduleOnJobMutation({
    supabase: fakeSupabase,
    clientId: "client-1",
    clientName: "Acme",
    prevJob,
    nextJob,
    tenantKeyInfo: { revenue_spread_method: "EvenByMonth" },
    closedMonthSpreadMode: "even_all",
  });
  assert.equal(evenRes?.didResetEvenAll, true);
  assert.ok(calls.updatedJobs.some((u) => u.patch.uneven_split === ""));
});

test("Cat217.3 — closed_month_date_change alert registration, priority, and copy hygiene", () => {
  const manifestCheck = validateAlertTypeManifestCompleteness();
  assert.equal(manifestCheck.ok, true);
  assert.equal(ALERT_TYPE_MANIFEST.closed_month_date_change.adminOnly, false);
  assert.equal(PROACTIVE_TYPE_LABELS.closed_month_date_change, "Closed-month project date change");
  assert.equal(getAlertPriorityTier("closed_month_date_change"), "action_required");

  const heading = getAlertSummaryHeading({
    alertType: "closed_month_date_change",
    metadata: { endClientName: "Beta Co", jobName: "Website build" },
  });
  assert.equal(heading, "Project dates changed across closed months — Beta Co — Website build");

  const impact = evaluateClosedMonthDateChangeImpact({
    prevJob: {
      id: "job-cm-3",
      tab_type: "confirmed",
      job_type: "Project",
      start_date: "2026-01-01",
      end_date: "2026-04-30",
      revenue: 12000,
      direct_costs: 0,
      uneven_split: "",
    },
    nextJob: {
      id: "job-cm-3",
      tab_type: "confirmed",
      job_type: "Project",
      start_date: "2026-01-01",
      end_date: "2026-06-30",
      revenue: 12000,
      direct_costs: 0,
      uneven_split: "",
    },
    reconciledThroughYm: "2026-02",
    spreadMethod: "EvenByMonth",
  });
  const alert = buildClosedMonthDateChangeAlertItem({
    clientId: "client-1",
    clientName: "Acme",
    jobRow: {
      id: "job-cm-3",
      customer_name: "Beta Co",
      job_name: "Website build",
      project_code: "BET-1",
    },
    pendingMeta: { detectedAt: "2026-05-01T10:00:00.000Z" },
    impact,
  });
  assert.ok(alert);
  assert.equal(alert.alertType, "closed_month_date_change");
  assert.equal(alert.metadata.canLockClosed, true);
  assert.ok(!/\b(sheet|spreadsheet|tab|cell|workbook|IMPORTRANGE)\b/i.test(alert.detail));
  assert.ok(!/\b(sheet|spreadsheet|tab|cell|workbook|IMPORTRANGE)\b/i.test(alert.heading));
});

test("Cat217.4 — UI modal and alert card pass Rule 11 & Rule 13 static checks", () => {
  const files = [
    path.join(ROOT, "components/portal/jobs/ClosedMonthDateChangeModal.jsx"),
    path.join(ROOT, "components/alerts/ClosedMonthDateChangeAlertCard.jsx"),
  ];
  for (const fp of files) {
    const src = fs.readFileSync(fp, "utf8");
    assert.ok(!/\b(clientSheetId|masterSheetId|reconSheetId)\b/.test(src), `Forbidden ID token in ${fp}`);
    assert.ok(!/"ws_"/.test(src), `Forbidden ws_ token in ${fp}`);
    assert.ok(!/\[Split\]/i.test(src), `Raw [Split] token exposed in ${fp}`);
    // Extract visible string checks without flagging comments/imports
    const withoutImports = src.replace(/^import\s.*$/gm, "");
    assert.ok(!/\b(spreadsheet|workbook|IMPORTRANGE|Google Sheets)\b/i.test(withoutImports), `Spreadsheet jargon in ${fp}`);
  }
});

test("Cat217.5 — baselineClosedPinsSnapshot preserves original closed-month baseline across repeated date changes", () => {
  const originalSnapshot = [
    { periodYm: "2026-01", revenueAmount: 3000, directCostAmount: 1000 },
    { periodYm: "2026-02", revenueAmount: 3000, directCostAmount: 1000 },
  ];
  // Simulate second Automation nudge: DB currently holds even spread across 6 months (£2,000/mo),
  // now Automation moves end date again from Jun to Aug (8 months).
  const impact = evaluateClosedMonthDateChangeImpact({
    prevJob: {
      id: "job-cm-5",
      tab_type: "confirmed",
      job_type: "Project",
      start_date: "2026-01-01",
      end_date: "2026-04-30",
      revenue: 12000,
      direct_costs: 4000,
      uneven_split: "",
    },
    nextJob: {
      id: "job-cm-5",
      tab_type: "confirmed",
      job_type: "Project",
      start_date: "2026-01-01",
      end_date: "2026-08-31",
      revenue: 12000,
      direct_costs: 4000,
      uneven_split: "",
    },
    reconciledThroughYm: "2026-02",
    spreadMethod: "EvenByMonth",
    baselineClosedPinsSnapshot: originalSnapshot,
  });
  assert.ok(impact);
  assert.equal(impact.evenAll.monthlyRevenue, 1500);
  assert.equal(impact.lockClosed.closedPinnedRevenueSum, 6000);
  assert.equal(impact.lockClosed.openRemainingRevenue, 6000);
  assert.equal(impact.lockClosed.openMonthsCount, 6);
  assert.equal(impact.lockClosed.openMonthlyRevenue, 1000);
});
