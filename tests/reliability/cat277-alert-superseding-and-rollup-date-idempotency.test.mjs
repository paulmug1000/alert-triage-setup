/**
 * ============================================================================
 * CAT277: ALERT SUPERSEDING PARITY & `L8` ROLLUP DATE IDEMPOTENCY (`v3.244`)
 * ============================================================================
 * Regression coverage for:
 *   1. Exact `Thrive Recruitment Marketing` (`Linnk Group | Marketing Audit &
 *      Strategy`) payload superseding across `deduplicateProactiveJobAlerts_`,
 *      `collectSupersedingUninvoicedJobKeys`, and
 *      `filterSupersededUninvoicedNewJobSweepItems` — handling mismatched
 *      `stableJobKey` casing/date suffixes, `retainer_inv:` vs `job:` subjects,
 *      `jobUuid`, `confirmedRow`, and `memoryRows`-only retainer rows.
 *   2. Conflict safety: distinct dated projects sharing `client|job` never
 *      suppress each other, distinct UUIDs never match, and `retainer_invoice`
 *      never suppresses `revenue_mismatch`.
 *   3. `resolveLatestStoredCalcDateIso`: picks the latest stored calc date
 *      across `dagStateRow.computed_at` and all `existingRollups` rows instead
 *      of stale `existingRollups[0].updated_at` (`The Anteroom` `L8` fix).
 * ============================================================================
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  deduplicateProactiveJobAlerts_,
  collectSupersedingUninvoicedJobKeys,
  filterSupersededUninvoicedNewJobSweepItems,
} from "../../services/proactiveChecks.js";
import { resolveLatestStoredCalcDateIso } from "../../services/calcEngine/pureRelationalCalcEngine.js";

test("Cat277.1 — verbatim Thrive Linnk Group retainer_invoice supersedes uninvoiced_new_job across all legacy paths", () => {
  const retainerAlert = {
    clientName: "Thrive Recruitment Marketing",
    alertType: "retainer_invoice",
    stableJobKey: "Linnk Group|Marketing Audit & Strategy",
    jobUuid: "21133a1d-218f-498d-a933-0348101b4d6b",
    endClientName: "Linnk Group",
    jobName: "Marketing Audit & Strategy",
  };
  const newJobAlert = {
    clientName: "Thrive Recruitment Marketing",
    alertType: "uninvoiced_new_job",
    stableJobKey: "linnk group|marketing audit & strategy|dates:2026-12-1:2027-2-28",
    jobUuid: "21133a1d-218f-498d-a933-0348101b4d6b",
    confirmedRow: 394,
    endClientName: "Linnk Group",
    jobName: "Marketing Audit & Strategy",
  };

  // 1a. Direct deduplication with mixed-case / undated retainer stableJobKey
  assert.deepEqual(
    deduplicateProactiveJobAlerts_([retainerAlert, newJobAlert]).map((a) => a.alertType),
    ["retainer_invoice"]
  );

  // 1b. Direct deduplication even without jobUuid (retainer base key fallback)
  assert.deepEqual(
    deduplicateProactiveJobAlerts_([
      { ...retainerAlert, jobUuid: "" },
      { ...newJobAlert, jobUuid: "" },
    ]).map((a) => a.alertType),
    ["retainer_invoice"]
  );

  // 1c. Sweep matcher with mismatched subjectKey prefixes (retainer_inv: vs job:)
  const matcher = {
    normalizeJobSubject: (s) => String(s || "").trim().toLowerCase(),
    getMemoryRowSubject: (r) =>
      r.alertType === "retainer_invoice"
        ? "retainer_inv:de2fe5ba-e652-4b5c-b9b1-4020c7eb5019:28-Dec-26"
        : "job:21133a1d-218f-498d-a933-0348101b4d6b",
    getMemoryRowJobId: () => "21133a1d-218f-498d-a933-0348101b4d6b",
    getAlertSubject: (_c, alertType) =>
      alertType === "retainer_invoice"
        ? "retainer_inv:de2fe5ba-e652-4b5c-b9b1-4020c7eb5019:28-Dec-26"
        : "job:21133a1d-218f-498d-a933-0348101b4d6b",
    getAlertJobId: () => "21133a1d-218f-498d-a933-0348101b4d6b",
  };

  // Retainer lives ONLY in memoryRows while uninvoiced_new_job appears in sweepItems
  const superseding = collectSupersedingUninvoicedJobKeys({
    memoryRows: [
      {
        clientName: "Thrive Recruitment Marketing",
        alertType: "retainer_invoice",
        status: "cached",
        dataSnapshot: JSON.stringify(retainerAlert),
      },
    ],
    sweepItems: [],
    proactiveSubjMatcher: matcher,
  });
  assert.equal(superseding.hasAny, true);
  assert.equal(
    superseding.matchesRetainer("Thrive Recruitment Marketing", newJobAlert, {
      subjectKey: "job:21133a1d-218f-498d-a933-0348101b4d6b",
      resolvedJobId: "21133a1d-218f-498d-a933-0348101b4d6b",
    }),
    true
  );

  // filterSupersededUninvoicedNewJobSweepItems strips it out so memoryRows cannot re-open
  const filtered = filterSupersededUninvoicedNewJobSweepItems(
    [
      {
        clientName: "Thrive Recruitment Marketing",
        alertType: "uninvoiced_new_job",
        alerts: [newJobAlert],
      },
    ],
    superseding,
    matcher
  );
  assert.equal(filtered[0].alerts.length, 0);
});

test("Cat277.2 — conflict safety: distinct dated projects and distinct UUIDs never cross-suppress", () => {
  const datedRev = {
    clientName: "Thrive Recruitment Marketing",
    alertType: "uninvoiced_revenue",
    stableJobKey: "clive henry group|rmo outsourcing|dates:2025-5-1:2025-6-30",
    endClientName: "Clive Henry Group",
    jobName: "RMO outsourcing",
  };
  const otherDatedNew = {
    clientName: "Thrive Recruitment Marketing",
    alertType: "uninvoiced_new_job",
    stableJobKey: "clive henry group|rmo outsourcing|dates:2025-7-1:2025-7-31",
    endClientName: "Clive Henry Group",
    jobName: "RMO outsourcing",
  };
  assert.equal(deduplicateProactiveJobAlerts_([datedRev, otherDatedNew]).length, 2);

  // Different job UUIDs must never match even when confirmedRow or baseJobKeyLower happen to overlap
  const retA = {
    clientName: "Thrive",
    alertType: "retainer_invoice",
    jobUuid: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
    confirmedRow: 10,
    stableJobKey: "Client|Retainer",
  };
  const newB = {
    clientName: "Thrive",
    alertType: "uninvoiced_new_job",
    jobUuid: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
    confirmedRow: 10,
    stableJobKey: "client|retainer|dates:2027-1-1:2027-1-31",
  };
  assert.equal(deduplicateProactiveJobAlerts_([retA, newB]).length, 2);

  // retainer_invoice must never suppress revenue_mismatch
  const mismatch = {
    clientName: "Thrive",
    alertType: "revenue_mismatch",
    jobUuid: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
    stableJobKey: "client|retainer|dates:2027-1-1:2027-1-31",
    totalInvoiced: 0,
    billableBudget: 5000,
  };
  assert.equal(deduplicateProactiveJobAlerts_([retA, mismatch]).length, 2);
});

test("Cat277.3 — resolveLatestStoredCalcDateIso returns max timestamp across rollups and dagStateRow", () => {
  assert.equal(
    resolveLatestStoredCalcDateIso(
      [
        { month_index: 1, updated_at: "2026-12-28T06:30:18.406819+00:00" },
        { month_index: 7, updated_at: "2027-01-01T00:50:13.834381+00:00" },
      ],
      { computed_at: "2027-01-01T09:20:14.051+00:00" }
    ),
    "2027-01-01"
  );
  assert.equal(
    resolveLatestStoredCalcDateIso(
      [{ month_index: 1, updated_at: "2026-12-28T06:30:18.406819+00:00" }],
      null
    ),
    "2026-12-28"
  );
  assert.equal(
    resolveLatestStoredCalcDateIso([], null, [{ updated_at: "2026-12-30T10:00:00Z" }]),
    "2026-12-30"
  );
  assert.equal(resolveLatestStoredCalcDateIso([], null, []), null);
  // BST (Europe/London UTC+1) crosses midnight into 2027-07-01
  assert.equal(
    resolveLatestStoredCalcDateIso([{ month_index: 1, updated_at: "2027-06-30T23:30:00.000+00:00" }], null),
    "2027-07-01"
  );
});
