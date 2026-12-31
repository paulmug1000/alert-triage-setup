/**
 * ============================================================================
 * CUSTOMER PAYMENT-BEHAVIOUR STATS & UNSCHEDULED JOBS WARNING SERVICE
 * (`services/customerPaymentStatsService.js`)
 * ============================================================================
 * Phase 3.3 of the Cashflow Forecasting overhaul:
 *   1. Aggregates settled sales invoices (`accounting_invoices`,
 *      `record_kind = 'invoice'`, `status = 'PAID'`, trailing 18 months) per
 *      normalized `contact_name` to compute median/p75 days to pay and
 *      contractual slippage.
 *   2. Identifies active Confirmed / Pipeline jobs with unscheduled billable
 *      revenue excluded from cashflow timing due to missing start or end dates
 *      (excluding valid `no_end_date` open-ended retainers that have a start date).
 *
 * Strictly server-only (`AGENTS.md` Rules 13, 15). Always paginates high-volume
 * tables via `fetchAllPagedRows`.
 * ============================================================================
 */

import { fetchAllPagedRows } from "./supabaseClient.js";
import { createBoundedMap } from "../utils/boundedLruMap.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/customerPaymentStatsService.js must never run in browser code."
  );
}

const STATS_CACHE_TTL_MS = 60_000;
const STATS_CACHE_PREFIX = "cust_pay_stats_v2:";
const _statsCache = createBoundedMap(100, {
  isExpired: (e) => !e || Date.now() - e.ts >= STATS_CACHE_TTL_MS,
});
const MS_PER_DAY = 86_400_000;
const CORPORATE_SUFFIX_TOKENS = new Set([
  "limited",
  "ltd",
  "llp",
  "plc",
  "inc",
  "incorporated",
  "corp",
  "corporation",
  "co",
  "company",
  "llc",
  "gmbh",
  "pty",
]);

export function invalidateCustomerPaymentStatsCache(clientId = "") {
  if (!clientId) {
    _statsCache.clear();
    return;
  }
  _statsCache.delete(`${STATS_CACHE_PREFIX}${String(clientId)}`);
}

export function normalizeCustomerStatsKey(name) {
  const cleaned = String(name || "")
    .trim()
    .toLowerCase()
    .replace(/\((?:uk|us|usa|eu|gb|group|holdings)\)/gi, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
  if (!cleaned) return "";
  const tokens = cleaned.split(/\s+/).filter(Boolean);
  while (tokens.length > 1 && CORPORATE_SUFFIX_TOKENS.has(tokens[tokens.length - 1])) {
    tokens.pop();
  }
  return tokens.join(" ");
}

function parseIsoDateUtcMs(raw) {
  if (raw === null || raw === undefined || raw === "") return NaN;
  if (typeof raw === "number" && Number.isFinite(raw)) {
    if (raw >= 25000 && raw <= 80000) {
      return Math.round((Math.floor(raw) - 25569) * MS_PER_DAY);
    }
    return NaN;
  }
  const s = String(raw).trim();
  if (!s) return NaN;

  // Microsoft / Xero JSON epoch format: /Date(1796947200000+0000)/ or /Date(1796947200000)/
  const msJson = /^\/Date\((-?\d+)(?:[+-]\d{4})?\)\/$/.exec(s);
  if (msJson) {
    const epochMs = Number(msJson[1]);
    if (!Number.isFinite(epochMs)) return NaN;
    const d = new Date(epochMs);
    if (Number.isNaN(d.getTime())) return NaN;
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  }

  // Excel serial date string (4-5 digits, e.g. "46342" -> 2026-11-16)
  if (/^\d{4,5}(?:\.\d+)?$/.test(s)) {
    const serial = Number(s);
    if (Number.isFinite(serial) && serial >= 25000 && serial <= 80000) {
      return Math.round((Math.floor(serial) - 25569) * MS_PER_DAY);
    }
    return NaN;
  }

  const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (iso) {
    const y = Number(iso[1]);
    const mo = Number(iso[2]);
    const d = Number(iso[3]);
    if (y >= 1990 && y <= 2100 && mo >= 1 && mo <= 12 && d >= 1 && d <= 31) {
      return Date.UTC(y, mo - 1, d);
    }
    return NaN;
  }
  const uk = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s);
  if (uk) {
    const d = Number(uk[1]);
    const mo = Number(uk[2]);
    const y = Number(uk[3]);
    if (y >= 1990 && y <= 2100 && mo >= 1 && mo <= 12 && d >= 1 && d <= 31) {
      return Date.UTC(y, mo - 1, d);
    }
    return NaN;
  }
  const dmy = /^(\d{1,2})[-\s]([a-zA-Z]{3})[-\s](\d{2,4})$/.exec(s);
  if (dmy) {
    const months = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
    const mo = months[dmy[2].toLowerCase()];
    let y = Number(dmy[3]);
    if (y < 100) y += 2000;
    const d = Number(dmy[1]);
    if (mo !== undefined && y >= 1990 && y <= 2100 && d >= 1 && d <= 31) {
      return Date.UTC(y, mo, d);
    }
    return NaN;
  }
  const parsed = Date.parse(s);
  if (!Number.isFinite(parsed)) return NaN;
  const dt = new Date(parsed);
  return Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth(), dt.getUTCDate());
}

function percentileSorted(sorted, p) {
  if (!sorted.length) return 0;
  if (sorted.length === 1) return sorted[0];
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  const weight = idx - lo;
  return sorted[lo] * (1 - weight) + sorted[hi] * weight;
}

function round1(n) {
  return Math.round((Number(n) || 0) * 10) / 10;
}

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

/**
 * Pure aggregator over invoice rows — safe for deterministic unit testing.
 */
export function aggregateCustomerPaymentStats(
  invoiceRows = [],
  { referenceDate = new Date(), lookbackMonths = 18 } = {}
) {
  const refMs =
    referenceDate instanceof Date && !Number.isNaN(referenceDate.getTime())
      ? referenceDate.getTime()
      : Date.now();
  const refDate = new Date(refMs);
  const cutoffDate = new Date(
    Date.UTC(refDate.getUTCFullYear(), refDate.getUTCMonth() - Math.max(1, Number(lookbackMonths) || 18), refDate.getUTCDate())
  );
  const cutoffMs = cutoffDate.getTime();

  const buckets = new Map();

  for (const row of invoiceRows || []) {
    if (!row || typeof row !== "object") continue;
    const status = String(row.status || "").trim().toUpperCase();
    if (status !== "PAID") continue;
    const invType = String(row.invoice_type || "ACCREC").trim().toUpperCase();
    if (invType === "ACCPAY") continue;
    const recKind = String(row.record_kind || "invoice").trim().toLowerCase();
    if (recKind && recKind !== "invoice" && recKind !== "credit_note") continue;
    const total = Number(row.total);
    if (!Number.isFinite(total) || (recKind === "invoice" ? total <= 0 : total === 0)) continue;

    const displayContact = String(row.contact_name || "").trim();
    const key = normalizeCustomerStatsKey(displayContact);
    if (!key) continue;

    const issueMs = parseIsoDateUtcMs(row.issue_date);
    const paidMs = parseIsoDateUtcMs(row.fully_paid_date);
    if (!Number.isFinite(issueMs) || !Number.isFinite(paidMs)) continue;
    if (issueMs < cutoffMs) continue;

    const actualDays = Math.round((paidMs - issueMs) / MS_PER_DAY);
    if (!Number.isFinite(actualDays) || actualDays < 0 || actualDays > 365) continue;

    let entry = buckets.get(key);
    if (!entry) {
      entry = {
        customerName: displayContact,
        actualDaysList: [],
        contractualDaysList: [],
        slippageList: [],
      };
      buckets.set(key, entry);
    }
    entry.actualDaysList.push(actualDays);

    const dueMs = parseIsoDateUtcMs(row.due_date);
    if (Number.isFinite(dueMs)) {
      const contractualDays = Math.round((dueMs - issueMs) / MS_PER_DAY);
      if (contractualDays >= 0 && contractualDays <= 365) {
        entry.contractualDaysList.push(contractualDays);
        entry.slippageList.push(actualDays - contractualDays);
      }
    }
  }

  const out = Object.create(null);
  for (const [key, entry] of buckets.entries()) {
    const sorted = [...entry.actualDaysList].sort((a, b) => a - b);
    const sampleCount = sorted.length;
    const medianDaysToPay = Math.round(percentileSorted(sorted, 0.5));
    const p75DaysToPay = Math.round(percentileSorted(sorted, 0.75));
    const contractualAvgDays =
      entry.contractualDaysList.length > 0
        ? Math.round(
            entry.contractualDaysList.reduce((acc, v) => acc + v, 0) /
              entry.contractualDaysList.length
          )
        : null;
    const sortedSlippage = [...entry.slippageList].sort((a, b) => a - b);
    const slippageSampleCount = sortedSlippage.length;
    const medianSlippageDays =
      slippageSampleCount > 0 ? Math.round(percentileSorted(sortedSlippage, 0.5)) : null;
    const p75SlippageDays =
      slippageSampleCount > 0 ? Math.round(percentileSorted(sortedSlippage, 0.75)) : null;
    const avgSlippageDays =
      slippageSampleCount > 0
        ? round1(
            entry.slippageList.reduce((acc, v) => acc + v, 0) / slippageSampleCount
          )
        : null;

    out[key] = {
      key,
      customerName: entry.customerName,
      sampleCount,
      medianDaysToPay,
      p75DaysToPay,
      contractualAvgDays,
      avgSlippageDays,
      slippageSampleCount,
      medianSlippageDays,
      p75SlippageDays,
    };
  }

  return out;
}

/**
 * Loads per-customer payment stats from `accounting_invoices` (cached 60s).
 */
export async function loadClientCustomerPaymentStats(
  supabase,
  { clientId = "", bypassCache = false, referenceDate = new Date(), lookbackMonths = 18 } = {}
) {
  const cid = String(clientId || "").trim();
  if (!supabase || !cid) return Object.create(null);

  const cacheKey = `${STATS_CACHE_PREFIX}${cid}`;
  const now = Date.now();
  if (!bypassCache) {
    const cached = _statsCache.get(cacheKey);
    if (cached && now - cached.ts < STATS_CACHE_TTL_MS) {
      return cached.stats;
    }
  }

  const res = await fetchAllPagedRows((from, to) =>
    supabase
      .from("accounting_invoices")
      .select("id, contact_name, issue_date, due_date, fully_paid_date, status, invoice_type, record_kind, total, currency_code, currency_rate")
      .eq("client_id", cid)
      .in("record_kind", ["invoice", "credit_note"])
      .order("id", { ascending: true })
      .range(from, to)
  );

  if (res?.error) {
    throw new Error(`Failed loading invoice payment history: ${res.error.message}`);
  }

  const stats = aggregateCustomerPaymentStats(res?.data || [], {
    referenceDate,
    lookbackMonths,
  });
  _statsCache.set(cacheKey, { ts: now, stats });
  return stats;
}

/**
 * Looks up customer payment stats for a display customer name.
 */
export function lookupCustomerPaymentStat(statsByCustomer, customerName) {
  if (!statsByCustomer || typeof statsByCustomer !== "object") return null;
  const key = normalizeCustomerStatsKey(customerName);
  if (key && Object.prototype.hasOwnProperty.call(statsByCustomer, key)) {
    return statsByCustomer[key];
  }
  const rawKey = String(customerName || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
  if (rawKey && rawKey !== key && Object.prototype.hasOwnProperty.call(statsByCustomer, rawKey)) {
    return statsByCustomer[rawKey];
  }
  return null;
}

/**
 * Pure detector for active Confirmed & Pipeline jobs with unscheduled billable
 * revenue missing start or end dates (excluding valid open-ended `no_end_date`
 * retainers that have a start date).
 */
export function computeUnscheduledCashJobsSummary(jobs = [], invoices = []) {
  const invTotalByJobId = new Map();
  for (const inv of invoices || []) {
    if (!inv || !inv.job_id) continue;
    const isPlaceholder =
      Boolean(inv.is_placeholder) ||
      /^PLACE-/i.test(String(inv.invoice_ref || "").trim());
    if (isPlaceholder) continue;
    const amt = Number(inv.amount) || 0;
    if (amt <= 0) continue;
    invTotalByJobId.set(inv.job_id, (invTotalByJobId.get(inv.job_id) || 0) + amt);
  }

  let confirmedCount = 0;
  let pipelineCount = 0;
  let totalUnscheduledRevenue = 0;
  const sampleJobs = [];

  for (const job of jobs || []) {
    if (!job) continue;
    const sec = String(job.tab_type || job.section || "").trim().toLowerCase();
    if (sec !== "confirmed" && sec !== "pipeline") continue;
    const jobName = String(job.job_name || "").trim();
    const custName = String(job.customer_name || "").trim();
    if (!jobName && !custName) continue;
    if (/^hide$/i.test(custName) || /^hide$/i.test(jobName)) continue;

    if (sec === "pipeline") {
      const copiedRaw = String(job.copied_to_confirmed || "").trim().toLowerCase();
      if (copiedRaw === "yes") continue;
      if (
        job.likelihood_pct !== null &&
        job.likelihood_pct !== undefined &&
        String(job.likelihood_pct).trim() !== "" &&
        Number(job.likelihood_pct) === 0
      ) {
        continue;
      }
    }

    const recharged = sec === "confirmed" ? Math.max(0, Number(job.recharged_expenses) || 0) : 0;
    const baseRev =
      job.is_job_costing && job.jc_job_revenue !== null && job.jc_job_revenue !== undefined && String(job.jc_job_revenue).trim() !== ""
        ? (Number(job.jc_job_revenue) || 0)
        : (Number(job.revenue) || 0);
    const billable = Math.max(0, baseRev + recharged);
    if (billable <= 0.01) continue;

    const startDate = String((job.is_job_costing && job.jc_start_date ? job.jc_start_date : job.start_date) || "").trim();
    const endDate = String((job.is_job_costing && job.jc_end_date ? job.jc_end_date : job.end_date) || "").trim();
    const noEndDate = Boolean(job.no_end_date);

    const missingStart = !startDate;
    const missingEnd = !endDate && !noEndDate;
    if (!missingStart && !missingEnd) continue;

    const invoiced = invTotalByJobId.get(job.id) || 0;
    const unscheduledAmt = round2(Math.max(0, billable - invoiced));
    if (unscheduledAmt <= 0.05) continue;

    if (sec === "confirmed") confirmedCount++;
    else pipelineCount++;
    totalUnscheduledRevenue = round2(totalUnscheduledRevenue + unscheduledAmt);

    if (sampleJobs.length < 10) {
      sampleJobs.push({
        jobId: job.id,
        section: sec,
        customerName: custName,
        jobName,
        missingField: missingStart && missingEnd ? "start and end dates" : missingStart ? "start date" : "end date",
        unscheduledAmount: unscheduledAmt,
      });
    }
  }

  return {
    totalCount: confirmedCount + pipelineCount,
    confirmedCount,
    pipelineCount,
    totalUnscheduledRevenue,
    sampleJobs,
  };
}

/**
 * Loads active Confirmed / Pipeline jobs missing dates that exclude revenue
 * from cashflow timing. Paginates both `HIGH_VOLUME_TABLES`.
 */
export async function loadUnscheduledCashJobsSummary(supabase, clientId) {
  const cid = String(clientId || "").trim();
  if (!supabase || !cid) {
    return {
      totalCount: 0,
      confirmedCount: 0,
      pipelineCount: 0,
      totalUnscheduledRevenue: 0,
      sampleJobs: [],
    };
  }

  const [jobsRes, invsRes] = await Promise.all([
    fetchAllPagedRows((from, to) =>
      supabase
        .from("pulse_jobs")
        .select("id, tab_type, customer_name, job_name, revenue, recharged_expenses, start_date, end_date, no_end_date, likelihood_pct, copied_to_confirmed, is_job_costing, jc_job_revenue, jc_start_date, jc_end_date")
        .eq("client_id", cid)
        .in("tab_type", ["confirmed", "pipeline"])
        .order("id", { ascending: true })
        .range(from, to)
    ),
    fetchAllPagedRows((from, to) =>
      supabase
        .from("pulse_job_invoices")
        .select("id, job_id, amount, invoice_ref, is_placeholder")
        .eq("client_id", cid)
        .order("id", { ascending: true })
        .range(from, to)
    ),
  ]);

  if (jobsRes?.error || invsRes?.error) {
    return {
      totalCount: 0,
      confirmedCount: 0,
      pipelineCount: 0,
      totalUnscheduledRevenue: 0,
      sampleJobs: [],
    };
  }

  return computeUnscheduledCashJobsSummary(jobsRes?.data || [], invsRes?.data || []);
}
