/**
 * ============================================================================
 * PROACTIVE JOB ALERT SUPERSEDING HELPERS (`v3.244`)
 * ============================================================================
 * Keeps legacy `alert_memory` deduplication and sweep reconciliation 100%
 * aligned with relational `pulse_alerts` precedence rules:
 *   1. `uninvoiced_revenue` and `retainer_invoice` supersede `uninvoiced_new_job`
 *      using conflict-safe identity matching across `jobUuid` / `entityFks.job_id`,
 *      exact `stableJobKey` (case-insensitive), `confirmedRow`, and (for
 *      retainer/undated alerts) normalized `client|job` base key.
 *   2. `uninvoiced_revenue` (never `retainer_invoice`) suppresses shortfall
 *      `revenue_mismatch` for the same job.
 * ============================================================================
 */

import { stripCurrency, isNoEndDateSentinel, parseSheetDate } from "../../utils/helpers.js";

const UUID_EXTRACT_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SUBJECT_JOB_UUID_RE = /^job(?:_period)?:([0-9a-f-]{36})(?::|$)/i;
const DATED_KEY_SUFFIX_RE = /\|(?:dates|period):/i;
const ACTIVE_SUPERSEDING_STATUSES = new Set(["cached", "task", "accepted", "pending_automation"]);

function normUuid_(val) {
  const s = String(val || "").trim().toLowerCase();
  return UUID_EXTRACT_RE.test(s) ? s : "";
}

function normConfirmedRow_(val) {
  const n = Number(val);
  return Number.isInteger(n) && n >= 2 ? n : 0;
}

/**
 * Extracts normalized, conflict-safe job identity metadata from a proactive
 * alert object or parsed `alert_memory.data_snapshot`.
 */
export function extractProactiveAlertJobIdentity(
  clientName,
  alertOrSnap,
  { subjectKey = "", resolvedJobId = "", isRetainerSeriesAlert = false } = {}
) {
  const src = alertOrSnap && typeof alertOrSnap === "object" ? alertOrSnap : {};
  const meta = src.metadata && typeof src.metadata === "object" ? src.metadata : {};
  const clientLower = String(clientName || src.clientName || "").trim().toLowerCase();

  const subjMatch = String(subjectKey || "").match(SUBJECT_JOB_UUID_RE);
  const jobUuid =
    normUuid_(resolvedJobId) ||
    normUuid_(src.jobUuid) ||
    normUuid_(meta.jobUuid) ||
    (subjMatch ? normUuid_(subjMatch[1]) : "");
  const retainerSeriesId =
    normUuid_(src.retainerSeriesId) ||
    normUuid_(meta.retainerSeriesId) ||
    normUuid_(src.entityMeta?.retainerSeriesId);

  const confirmedRow = normConfirmedRow_(src.confirmedRow ?? meta.confirmedRow);
  const stableJobKeyLower = String(src.stableJobKey || meta.stableJobKey || "").trim().toLowerCase();
  const hasDatedKey = Boolean(stableJobKeyLower && DATED_KEY_SUFFIX_RE.test(stableJobKeyLower));

  let baseJobKeyLower = stableJobKeyLower
    ? stableJobKeyLower.replace(/\|(?:dates|period):.*$/i, "").trim()
    : "";
  if (!baseJobKeyLower) {
    const endClient = String(src.endClientName || meta.endClientName || src.jobClient || meta.jobClient || "")
      .trim()
      .toLowerCase();
    const jobName = String(src.jobName || meta.jobName || "").trim().toLowerCase();
    if (endClient && jobName) {
      baseJobKeyLower = `${endClient}|${jobName}`;
    }
  }

  return {
    clientLower,
    jobUuid,
    retainerSeriesId,
    confirmedRow,
    stableJobKeyLower,
    baseJobKeyLower,
    hasDatedKey,
    isRetainerSeriesAlert: Boolean(isRetainerSeriesAlert),
  };
}

/**
 * Per-client superseding index with hard UUID conflict protection so distinct
 * dated projects sharing a `client|job` name never falsely suppress each other.
 */
export function createSupersedingJobIndex() {
  /** @type {Map<string, Array<ReturnType<typeof extractProactiveAlertJobIdentity>>>} */
  const byClient = new Map();
  let count = 0;

  return {
    get size() {
      return count;
    },
    add(identity) {
      if (!identity || !identity.clientLower) return;
      if (!identity.jobUuid && !identity.stableJobKeyLower && !identity.confirmedRow && !identity.baseJobKeyLower) {
        return;
      }
      let list = byClient.get(identity.clientLower);
      if (!list) {
        list = [];
        byClient.set(identity.clientLower, list);
      }
      list.push(identity);
      count++;
    },
    matches(cand) {
      if (!cand || !cand.clientLower) return false;
      const list = byClient.get(cand.clientLower);
      if (!list || list.length === 0) return false;
      for (const sup of list) {
        if (sup.isRetainerSeriesAlert && sup.retainerSeriesId && cand.retainerSeriesId && sup.retainerSeriesId === cand.retainerSeriesId) {
          return true;
        }
        // Hard conflict guard: two distinct known job UUIDs are never the same job
        if (sup.jobUuid && cand.jobUuid && sup.jobUuid !== cand.jobUuid) continue;
        if (sup.jobUuid && cand.jobUuid && sup.jobUuid === cand.jobUuid) return true;
        if (sup.stableJobKeyLower && cand.stableJobKeyLower && sup.stableJobKeyLower === cand.stableJobKeyLower) {
          return true;
        }
        if (sup.confirmedRow && cand.confirmedRow && sup.confirmedRow === cand.confirmedRow) {
          return true;
        }
        if (
          (sup.isRetainerSeriesAlert || !sup.hasDatedKey) &&
          sup.baseJobKeyLower &&
          cand.baseJobKeyLower &&
          sup.baseJobKeyLower === cand.baseJobKeyLower
        ) {
          return true;
        }
      }
      return false;
    },
  };
}

/**
 * Deduplicates proactive job alerts for the same job:
 * 1. `uninvoiced_revenue` and `retainer_invoice` supersede `uninvoiced_new_job`.
 * 2. `uninvoiced_revenue` supersedes under-invoiced `revenue_mismatch` (never
 *    over-invoiced and never recharged-only split discrepancies).
 */
export function deduplicateProactiveJobAlerts_(alerts = []) {
  const completedRevenueIndex = createSupersedingJobIndex();
  const retainerInvoiceIndex = createSupersedingJobIndex();
  for (const a of alerts || []) {
    if (!a) continue;
    if (a.alertType === "uninvoiced_revenue") {
      completedRevenueIndex.add(extractProactiveAlertJobIdentity(a.clientName, a, { isRetainerSeriesAlert: false }));
    } else if (a.alertType === "retainer_invoice") {
      retainerInvoiceIndex.add(extractProactiveAlertJobIdentity(a.clientName, a, { isRetainerSeriesAlert: true }));
    }
  }
  if (completedRevenueIndex.size === 0 && retainerInvoiceIndex.size === 0) return alerts || [];
  return (alerts || []).filter((a) => {
    if (!a) return true;
    if (a.alertType !== "uninvoiced_new_job" && a.alertType !== "revenue_mismatch") return true;
    const cand = extractProactiveAlertJobIdentity(a.clientName, a);
    if (a.alertType === "uninvoiced_new_job") {
      return !completedRevenueIndex.matches(cand) && !retainerInvoiceIndex.matches(cand);
    }
    if (!completedRevenueIndex.matches(cand)) return true;
    if (a.rechargedOnlyMismatch) return true;
    const totalInv = parseFloat(stripCurrency(String(a.totalInvoiced ?? "0")));
    const budget = parseFloat(stripCurrency(String(a.billableBudget ?? a.revenue ?? "0")));
    if (Number.isFinite(totalInv) && Number.isFinite(budget) && budget > 0 && totalInv < budget - 0.01) {
      return false;
    }
    return true;
  });
}

/**
 * Collects active `uninvoiced_revenue` and `retainer_invoice` job identities
 * across `memoryRows` and `sweepItems` so legacy `alert_memory` sweeps match
 * relational `pulse_alerts` superseding verbatim.
 * @param {{ memoryRows?: any[], sweepItems?: any[], proactiveSubjMatcher?: any }} [options]
 */
export function collectSupersedingUninvoicedJobKeys({ memoryRows = [], sweepItems = [], proactiveSubjMatcher = null } = {}) {
  const revenueIndex = createSupersedingJobIndex();
  const retainerIndex = createSupersedingJobIndex();
  const revenueJobKeys = new Set();
  const retainerJobKeys = new Set();

  const recordKeySets = (targetSet, clientName, jobKey, subject) => {
    if (jobKey) targetSet.add(`${clientName}:::${jobKey}`);
    const subj = proactiveSubjMatcher ? proactiveSubjMatcher.normalizeJobSubject(subject) : "";
    if (subj) targetSet.add(`${clientName}:::subj:${subj}`);
  };

  for (const r of memoryRows || []) {
    if (!r || !ACTIVE_SUPERSEDING_STATUSES.has(r.status)) continue;
    if (r.alertType !== "uninvoiced_revenue" && r.alertType !== "retainer_invoice") continue;
    try {
      const snap = JSON.parse(r.dataSnapshot || "{}");
      const rawSubj = proactiveSubjMatcher ? proactiveSubjMatcher.getMemoryRowSubject(r, snap) : "";
      const resolvedJobId = proactiveSubjMatcher?.getMemoryRowJobId ? proactiveSubjMatcher.getMemoryRowJobId(r, snap) : "";
      const isRet = r.alertType === "retainer_invoice";
      const id = extractProactiveAlertJobIdentity(r.clientName, snap, {
        subjectKey: rawSubj,
        resolvedJobId,
        isRetainerSeriesAlert: isRet,
      });
      (isRet ? retainerIndex : revenueIndex).add(id);
      recordKeySets(isRet ? retainerJobKeys : revenueJobKeys, r.clientName, snap.stableJobKey || snap.metadata?.stableJobKey, rawSubj);
    } catch (_) { }
  }

  for (const item of sweepItems || []) {
    if (!item) continue;
    if (item.alertType !== "uninvoiced_revenue" && item.alertType !== "retainer_invoice") continue;
    const isRet = item.alertType === "retainer_invoice";
    for (const a of item.alerts || []) {
      const rawSubj = proactiveSubjMatcher ? proactiveSubjMatcher.getAlertSubject(item.clientName, item.alertType, a) : "";
      const resolvedJobId = proactiveSubjMatcher?.getAlertJobId
        ? proactiveSubjMatcher.getAlertJobId(item.clientName, item.alertType, a)
        : "";
      const id = extractProactiveAlertJobIdentity(item.clientName, a, {
        subjectKey: rawSubj,
        resolvedJobId,
        isRetainerSeriesAlert: isRet,
      });
      (isRet ? retainerIndex : revenueIndex).add(id);
      recordKeySets(isRet ? retainerJobKeys : revenueJobKeys, item.clientName, a.stableJobKey || a.metadata?.stableJobKey, rawSubj);
    }
  }

  return {
    revenueIndex,
    retainerIndex,
    revenueJobKeys,
    retainerJobKeys,
    hasAny: revenueIndex.size > 0 || retainerIndex.size > 0,
    matchesRevenue(clientName, alertOrSnap, opts = {}) {
      return revenueIndex.matches(extractProactiveAlertJobIdentity(clientName, alertOrSnap, opts));
    },
    matchesRetainer(clientName, alertOrSnap, opts = {}) {
      return retainerIndex.matches(extractProactiveAlertJobIdentity(clientName, alertOrSnap, opts));
    },
  };
}

/**
 * Strips superseded `uninvoiced_new_job` alerts out of `sweepItems` before
 * legacy `alert_memory` reconciliation so resolved rows cannot be re-opened.
 * @param {any[]} sweepItems
 * @param {any} superseding
 * @param {any} [proactiveSubjMatcher]
 */
export function filterSupersededUninvoicedNewJobSweepItems(sweepItems = [], superseding, proactiveSubjMatcher = null) {
  if (!superseding?.hasAny || !Array.isArray(sweepItems)) return sweepItems || [];
  return sweepItems.map((item) => {
    if (!item || item.alertType !== "uninvoiced_new_job") return item;
    const filtered = (item.alerts || []).filter((a) => {
      const subjectKey = proactiveSubjMatcher ? proactiveSubjMatcher.getAlertSubject(item.clientName, item.alertType, a) : "";
      const resolvedJobId = proactiveSubjMatcher?.getAlertJobId
        ? proactiveSubjMatcher.getAlertJobId(item.clientName, item.alertType, a)
        : "";
      const opts = { subjectKey, resolvedJobId };
      return !superseding.matchesRevenue(item.clientName, a, opts) && !superseding.matchesRetainer(item.clientName, a, opts);
    });
    return filtered.length === (item.alerts || []).length ? item : { ...item, alerts: filtered };
  });
}

/**
 * Returns true when an `uninvoiced_new_job` alert belongs to a finite-end
 * non-retainer project whose end date has already passed (`endDate < today`).
 * Completed projects are covered by `uninvoiced_revenue` once
 * `postMonthEndAlertDays` elapses.
 */
export function isFinishedUninvoicedNewJobAlert(alert, now = new Date()) {
  if (!alert || typeof alert !== "object") return false;
  const aType = alert.alertType || alert.flagType || alert.type || "";
  if (aType !== "uninvoiced_new_job") return false;
  const meta = alert.metadata && typeof alert.metadata === "object" ? alert.metadata : {};
  const rawIsRet = alert.isRetainer ?? meta.isRetainer;
  const rawJobType = String(alert.jobType || meta.jobType || "").trim().toLowerCase();
  const isRetainer =
    rawIsRet === true ||
    String(rawIsRet).toLowerCase() === "true" ||
    String(rawIsRet).toLowerCase() === "yes" ||
    rawJobType.includes("retainer");
  if (isRetainer) return false;
  const rawEnd = alert.endDate ?? meta.endDate ?? "";
  if (!rawEnd || isNoEndDateSentinel(rawEnd)) return false;
  const endDate = parseSheetDate(rawEnd);
  if (!endDate || endDate.getFullYear() >= 2035) return false;
  const today = now instanceof Date ? new Date(now) : new Date();
  today.setHours(0, 0, 0, 0);
  return Math.round((today.getTime() - endDate.getTime()) / 86400000) > 0;
}
