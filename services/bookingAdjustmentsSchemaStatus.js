// @ts-check
/**
 * ============================================================================
 * MIGRATION 0088 SCHEMA PROBE & PRE-MIGRATION FALLBACK ADAPTER
 * (`services/bookingAdjustmentsSchemaStatus.js`)
 * ============================================================================
 * Probes whether `public.pulse_booking_adjustments` and the 5 new columns on
 * `public.pulse_jobs` (`exclude_from_bookings`, `exclude_from_bookings_reason`,
 * `bookings_baseline_revenue`, `bookings_baseline_income`,
 * `bookings_baseline_months`) exist in Supabase.
 *
 * Pre-migration safe: degrades cleanly to `pulse_jobs.extra_fields._bookingsMeta`
 * and `pulse_jobs.extra_fields._bookingAdjustments` until `0088` DDL executes.
 *
 * Strictly server-only (`AGENTS.md` Rules 15, 20). Zero `sheetsClient` imports.
 * ============================================================================
 */

import { fetchAllPagedRows, getSupabaseAdmin } from "./supabaseClient.js";
import { extractJobBookingsMeta } from "../utils/bookingAdjustmentsEngine.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/bookingAdjustmentsSchemaStatus.js must never run in browser code."
  );
}

const CACHE_TTL_MS = 60_000;
let _cache = {
  checkedAt: 0,
  status: /** @type {{ schemaReady: boolean, adjustmentsTableReady: boolean, jobColsReady: boolean } | null} */ (null),
};

export function invalidateBookingAdjustmentsSchemaStatusCache() {
  _cache = { checkedAt: 0, status: null };
}

/**
 * Returns `true` if a PostgREST/Postgres error indicates Migration `0088` DDL
 * has not been executed yet.
 * @param {any} err
 * @returns {boolean}
 */
export function isMissingBookingAdjustmentsSchemaError(err) {
  if (!err) return false;
  const code = String(err?.code || "").trim();
  const msg = String(err?.message || err?.details || "").toLowerCase();
  if (code === "42P01" || code === "PGRST205" || code === "42703" || code === "PGRST204") return true;
  if (msg.includes("pulse_booking_adjustments") && (msg.includes("does not exist") || msg.includes("schema cache"))) {
    return true;
  }
  if (
    (msg.includes("exclude_from_bookings") ||
      msg.includes("bookings_baseline_revenue") ||
      msg.includes("bookings_baseline_income") ||
      msg.includes("bookings_baseline_months")) &&
    (msg.includes("does not exist") || msg.includes("schema cache"))
  ) {
    return true;
  }
  return false;
}

/**
 * Probes Supabase for Migration `0088` table & columns with a 60s cache.
 * @param {{ supabase: any, bypassCache?: boolean }} params
 * @returns {Promise<{ schemaReady: boolean, adjustmentsTableReady: boolean, jobColsReady: boolean, transientError?: boolean }>}
 */
export async function checkBookingAdjustmentsSchemaStatus({ supabase, bypassCache = false }) {
  const now = Date.now();
  if (!bypassCache && _cache.status && now - _cache.checkedAt < CACHE_TTL_MS) {
    return _cache.status;
  }
  if (!supabase) {
    return { schemaReady: false, adjustmentsTableReady: false, jobColsReady: false };
  }

  let adjustmentsTableReady = false;
  let jobColsReady = false;
  let transientError = false;

  try {
    const [adjRes, jobRes] = await Promise.all([
      supabase.from("pulse_booking_adjustments").select("id, effective_ym").limit(1),
      supabase
        .from("pulse_jobs")
        .select(
          "id, exclude_from_bookings, exclude_from_bookings_reason, bookings_baseline_revenue, bookings_baseline_income, bookings_baseline_months"
        )
        .limit(1),
    ]);
    if (adjRes.error) {
      if (!isMissingBookingAdjustmentsSchemaError(adjRes.error)) transientError = true;
    } else {
      adjustmentsTableReady = true;
    }
    if (jobRes.error) {
      if (!isMissingBookingAdjustmentsSchemaError(jobRes.error)) transientError = true;
    } else {
      jobColsReady = true;
    }
  } catch (err) {
    if (!isMissingBookingAdjustmentsSchemaError(err)) transientError = true;
    adjustmentsTableReady = false;
    jobColsReady = false;
  }

  const status = {
    schemaReady: adjustmentsTableReady && jobColsReady,
    adjustmentsTableReady,
    jobColsReady,
    ...(transientError ? { transientError: true } : {}),
  };
  if (!transientError && supabase === getSupabaseAdmin()) {
    _cache = { checkedAt: now, status };
  }
  return status;
}

/**
 * Builds a DB update patch for `pulse_jobs` bookings metadata, using typed `0088`
 * columns when live and degrading cleanly to `extra_fields._bookingsMeta` otherwise.
 * @param {{
 *   excludeFromBookings?: boolean,
 *   excludeFromBookingsReason?: string,
 *   baselineRevenue?: number | null,
 *   baselineIncome?: number | null,
 *   baselineMonths?: number | null,
 * }} meta
 * @param {{ jobColsReady?: boolean, existingExtraFields?: any }} opts
 */
export function buildJobBookingsMetaDbPatch(
  meta,
  { jobColsReady = false, existingExtraFields = null } = {}
) {
  const nextExtra =
    existingExtraFields && typeof existingExtraFields === "object" && !Array.isArray(existingExtraFields)
      ? { ...existingExtraFields }
      : {};

  /** @type {Record<string, any>} */
  const patch = {};

  if (jobColsReady) {
    if (meta.excludeFromBookings !== undefined) {
      patch.exclude_from_bookings = Boolean(meta.excludeFromBookings);
    }
    if (meta.excludeFromBookingsReason !== undefined) {
      patch.exclude_from_bookings_reason = String(meta.excludeFromBookingsReason || "").trim().slice(0, 300);
    }
    if (meta.baselineRevenue !== undefined) {
      patch.bookings_baseline_revenue = meta.baselineRevenue === null ? null : Number(meta.baselineRevenue);
    }
    if (meta.baselineIncome !== undefined) {
      patch.bookings_baseline_income = meta.baselineIncome === null ? null : Number(meta.baselineIncome);
    }
    if (meta.baselineMonths !== undefined) {
      patch.bookings_baseline_months = meta.baselineMonths === null ? null : Math.trunc(Number(meta.baselineMonths));
    }
    return patch;
  }

  const prev =
    nextExtra._bookingsMeta && typeof nextExtra._bookingsMeta === "object" && !Array.isArray(nextExtra._bookingsMeta)
      ? { ...nextExtra._bookingsMeta }
      : {};
  if (meta.excludeFromBookings !== undefined) prev.excludeFromBookings = Boolean(meta.excludeFromBookings);
  if (meta.excludeFromBookingsReason !== undefined) {
    prev.excludeFromBookingsReason = String(meta.excludeFromBookingsReason || "").trim().slice(0, 300);
  }
  if (meta.baselineRevenue !== undefined) prev.baselineRevenue = meta.baselineRevenue;
  if (meta.baselineIncome !== undefined) prev.baselineIncome = meta.baselineIncome;
  if (meta.baselineMonths !== undefined) prev.baselineMonths = meta.baselineMonths;
  nextExtra._bookingsMeta = prev;
  patch.extra_fields = nextExtra;
  return patch;
}

/**
 * Re-exports `extractJobBookingsMeta` for convenient server-side usage.
 */
export { extractJobBookingsMeta };

/**
 * Loads all booking adjustment ledger rows for a client (paginated when `0088` is live,
 * degrading cleanly to `pulse_jobs.extra_fields._bookingAdjustments` pre-migration).
 *
 * @param {any} supabase
 * @param {string} clientId
 * @param {{ jobs?: any[], bypassCache?: boolean }} [opts]
 * @returns {Promise<{
 *   schemaReady: boolean,
 *   adjustmentsTableReady: boolean,
 *   jobColsReady: boolean,
 *   transientError?: boolean,
 *   adjustments: any[],
 *   adjustmentsByJobId: Map<string, any[]>,
 *   adjustmentsBySeriesId: Map<string, any[]>,
 * }>}
 */
export async function loadClientBookingAdjustmentsBundle(
  supabase,
  clientId,
  { jobs = null, bypassCache = false } = {}
) {
  const adjustmentsByJobId = new Map();
  const adjustmentsBySeriesId = new Map();
  if (!supabase || !clientId) {
    return {
      schemaReady: false,
      adjustmentsTableReady: false,
      jobColsReady: false,
      adjustments: [],
      adjustmentsByJobId,
      adjustmentsBySeriesId,
    };
  }

  const status = await checkBookingAdjustmentsSchemaStatus({ supabase, bypassCache });
  let transientError = Boolean(status.transientError);
  /** @type {any[]} */
  let adjustments = [];

  if (status.adjustmentsTableReady) {
    try {
      const res = await fetchAllPagedRows((from, to) =>
        supabase
          .from("pulse_booking_adjustments")
          .select(
            "id, client_id, client_name, job_id, retainer_series_id, tab_type, customer_name, job_name, job_type, adjustment_kind, reason_code, reason_label, effective_date, effective_ym, revenue_delta, income_delta, lead_source, original_lead_source, months_delta, source_origin, is_ignored, ignore_reason, notes, created_by, updated_by, metadata, created_at, updated_at"
          )
          .eq("client_id", clientId)
          .order("effective_ym", { ascending: true })
          .order("id", { ascending: true })
          .range(from, to)
      );
      if (res?.error) {
        if (!isMissingBookingAdjustmentsSchemaError(res.error)) transientError = true;
      } else if (Array.isArray(res?.data)) {
        adjustments = res.data;
      }
    } catch (err) {
      if (!isMissingBookingAdjustmentsSchemaError(err)) transientError = true;
    }
  } else if (!status.transientError) {
    let sourceJobs = Array.isArray(jobs) ? jobs : null;
    if (sourceJobs === null) {
      try {
        const jobRes = await fetchAllPagedRows((from, to) =>
          supabase
            .from("pulse_jobs")
            .select("id, extra_fields")
            .eq("client_id", clientId)
            .order("id", { ascending: true })
            .range(from, to)
        );
        if (jobRes?.error) {
          if (!isMissingBookingAdjustmentsSchemaError(jobRes.error)) transientError = true;
        } else {
          sourceJobs = Array.isArray(jobRes?.data) ? jobRes.data : [];
        }
      } catch (err) {
        if (!isMissingBookingAdjustmentsSchemaError(err)) transientError = true;
        sourceJobs = [];
      }
    }
    for (const j of sourceJobs || []) {
      const fb = j?.extra_fields?._bookingAdjustments;
      if (Array.isArray(fb)) {
        for (const row of fb) {
          if (row && typeof row === "object") {
            adjustments.push({
              ...row,
              client_id: clientId,
              job_id: row.job_id || j.id || null,
            });
          }
        }
      }
    }
  }

  for (const adj of adjustments) {
    if (!adj) continue;
    if (adj.job_id) {
      if (!adjustmentsByJobId.has(adj.job_id)) adjustmentsByJobId.set(adj.job_id, []);
      adjustmentsByJobId.get(adj.job_id).push(adj);
    }
    if (adj.retainer_series_id) {
      if (!adjustmentsBySeriesId.has(adj.retainer_series_id)) adjustmentsBySeriesId.set(adj.retainer_series_id, []);
      adjustmentsBySeriesId.get(adj.retainer_series_id).push(adj);
    }
  }

  return {
    schemaReady: status.schemaReady,
    adjustmentsTableReady: status.adjustmentsTableReady,
    jobColsReady: status.jobColsReady,
    transientError,
    adjustments,
    adjustmentsByJobId,
    adjustmentsBySeriesId,
  };
}
