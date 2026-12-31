// @ts-check
/**
 * ============================================================================
 * PHASE 4 (MIGRATION 0076) SCHEMA PROBE & PRE-MIGRATION FALLBACK ADAPTER
 * (`services/retainerLifecycleSchemaStatus.js`)
 * ============================================================================
 * Probes whether `pulse_retainer_rate_tiers` and the 4 new columns on
 * `pulse_retainer_periods` (`rate_tier_id`, `period_status`,
 * `is_manual_override`, `billing_group_key`) exist in Supabase.
 *
 * Pre-migration safe: degrades cleanly to
 * `pulse_retainer_series.metadata._rateTiers` and
 * `pulse_retainer_periods.metadata._lifecycle` until `0076` DDL executes.
 *
 * Strictly server-only (`AGENTS.md` Rules 15, 20). Zero `sheetsClient` imports.
 * ============================================================================
 */

import { fetchAllPagedRows, getSupabaseAdmin } from "./supabaseClient.js";
import { readRetainerPeriodLifecycle } from "../utils/retainerLifecycleEngine.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/retainerLifecycleSchemaStatus.js must never run in browser code."
  );
}

const CACHE_TTL_MS = 60_000;
let _cache = {
  checkedAt: 0,
  status: /** @type {{ schemaReady: boolean, rateTiersTableReady: boolean, periodColsReady: boolean } | null} */ (null),
};

export function invalidateRetainerLifecycleSchemaStatusCache() {
  _cache = { checkedAt: 0, status: null };
}

/**
 * Returns `true` if a PostgREST/Postgres error indicates Migration `0076` DDL
 * has not been executed yet.
 * @param {any} err
 * @returns {boolean}
 */
export function isMissingRetainerLifecycleSchemaError(err) {
  if (!err) return false;
  const code = String(err?.code || "").trim();
  const msg = String(err?.message || err?.details || "").toLowerCase();
  if (code === "42P01" || code === "PGRST205" || code === "42703" || code === "PGRST204") return true;
  if (msg.includes("pulse_retainer_rate_tiers") && (msg.includes("does not exist") || msg.includes("schema cache"))) {
    return true;
  }
  if (
    (msg.includes("rate_tier_id") ||
      msg.includes("period_status") ||
      msg.includes("is_manual_override") ||
      msg.includes("billing_group_key")) &&
    (msg.includes("does not exist") || msg.includes("schema cache"))
  ) {
    return true;
  }
  return false;
}

/**
 * Probes Supabase for Migration `0076` table & columns with a 60s cache.
 * @param {{ supabase: any, bypassCache?: boolean }} params
 * @returns {Promise<{ schemaReady: boolean, rateTiersTableReady: boolean, periodColsReady: boolean }>}
 */
export async function checkRetainerLifecycleSchemaStatus({ supabase, bypassCache = false }) {
  const now = Date.now();
  if (!bypassCache && _cache.status && now - _cache.checkedAt < CACHE_TTL_MS) {
    return _cache.status;
  }
  if (!supabase) {
    return { schemaReady: false, rateTiersTableReady: false, periodColsReady: false };
  }

  let rateTiersTableReady = false;
  let periodColsReady = false;

  try {
    const [tierRes, periodRes] = await Promise.all([
      supabase.from("pulse_retainer_rate_tiers").select("id, effective_from_ym").limit(1),
      supabase
        .from("pulse_retainer_periods")
        .select("id, rate_tier_id, period_status, is_manual_override, billing_group_key")
        .limit(1),
    ]);
    rateTiersTableReady = !tierRes.error;
    periodColsReady = !periodRes.error;
  } catch {
    rateTiersTableReady = false;
    periodColsReady = false;
  }

  const status = {
    schemaReady: rateTiersTableReady && periodColsReady,
    rateTiersTableReady,
    periodColsReady,
  };
  if (supabase === getSupabaseAdmin()) {
    _cache = { checkedAt: now, status };
  }
  return status;
}

/**
 * Extracts fallback rate tiers from `pulse_retainer_series.metadata._rateTiers`.
 * @param {any} seriesRow
 * @returns {any[]}
 */
export function extractFallbackSeriesRateTiers(seriesRow) {
  const raw = seriesRow?.metadata?._rateTiers;
  return Array.isArray(raw) ? raw : [];
}

/**
 * Builds a patched `metadata` object storing fallback rate tiers when `0076` is not live yet.
 * @param {any} existingMeta
 * @param {any[]} tiers
 */
export function buildFallbackSeriesRateTiersMetadata(existingMeta, tiers) {
  const base = existingMeta && typeof existingMeta === "object" && !Array.isArray(existingMeta)
    ? { ...existingMeta }
    : {};
  if (Array.isArray(tiers) && tiers.length > 0) {
    base._rateTiers = tiers;
  } else {
    delete base._rateTiers;
  }
  return base;
}

/**
 * Reads normalized lifecycle metadata from a `pulse_retainer_periods` row.
 * @param {any} periodRow
 */
export function extractEffectiveRetainerPeriodLifecycle(periodRow) {
  return readRetainerPeriodLifecycle(periodRow);
}

/**
 * Builds DB columns/metadata patch for a `pulse_retainer_periods` row, degrading
 * cleanly to `metadata._lifecycle` when `0076` columns are not yet deployed.
 * @param {{ rateTierId?: string | null, periodStatus?: string, isManualOverride?: boolean, billingGroupKey?: string }} lifecycle
 * @param {{ periodColsReady?: boolean, existingMetadata?: any }} opts
 */
export function buildRetainerPeriodLifecycleDbFields(
  lifecycle,
  { periodColsReady = false, existingMetadata = null } = {}
) {
  const rateTierId = lifecycle?.rateTierId || null;
  const periodStatus = String(lifecycle?.periodStatus || "active");
  const isManualOverride = Boolean(lifecycle?.isManualOverride);
  const billingGroupKey = String(lifecycle?.billingGroupKey || "");

  const nextMeta = existingMetadata && typeof existingMetadata === "object" && !Array.isArray(existingMetadata)
    ? { ...existingMetadata }
    : {};

  if (periodColsReady) {
    delete nextMeta._lifecycle;
    return {
      rate_tier_id: rateTierId,
      period_status: periodStatus,
      is_manual_override: isManualOverride,
      billing_group_key: billingGroupKey,
      metadata: nextMeta,
    };
  }

  nextMeta._lifecycle = {
    rateTierId,
    periodStatus,
    isManualOverride,
    billingGroupKey,
  };
  return { metadata: nextMeta };
}

/**
 * Loads all rate tiers for a client (paginated via `fetchAllPagedRows` when `0076` is live,
 * falling back to `pulse_retainer_series.metadata._rateTiers` otherwise).
 *
 * @param {any} supabase
 * @param {string} clientId
 * @param {{ retainerSeries?: any[], bypassCache?: boolean }} [opts]
 * @returns {Promise<{ schemaReady: boolean, rateTiersTableReady: boolean, periodColsReady: boolean, tiers: any[], tiersBySeriesId: Map<string, any[]> }>}
 */
export async function loadClientRetainerRateTiersBundle(supabase, clientId, { retainerSeries = [], bypassCache = false } = {}) {
  const tiersBySeriesId = new Map();
  if (!supabase || !clientId) {
    return { schemaReady: false, rateTiersTableReady: false, periodColsReady: false, tiers: [], tiersBySeriesId };
  }

  const status = await checkRetainerLifecycleSchemaStatus({ supabase, bypassCache });
  /** @type {any[]} */
  let tiers = [];

  if (status.rateTiersTableReady) {
    const tierSelectV10 =
      "id, client_id, client_name, retainer_series_id, effective_from_ym, effective_to_ym, monthly_revenue, monthly_direct_costs, monthly_contractor_costs, monthly_passthrough_costs, billing_interval_months, billing_timing, invoice_send_day, tier_status, product_line, change_reason, created_by, updated_at";
    const tierSelectLegacy =
      "id, client_id, client_name, retainer_series_id, effective_from_ym, effective_to_ym, monthly_revenue, monthly_direct_costs, billing_interval_months, billing_timing, invoice_send_day, tier_status, product_line, change_reason, created_by, updated_at";
    const fetchTiers_ = (sel) =>
      fetchAllPagedRows((from, to) =>
        supabase
          .from("pulse_retainer_rate_tiers")
          .select(sel)
          .eq("client_id", clientId)
          .order("retainer_series_id", { ascending: true })
          .order("effective_from_ym", { ascending: true })
          .range(from, to)
      );
    let res = await fetchTiers_(tierSelectV10).catch((err) => ({ data: null, error: err }));
    if (res?.error) {
      res = await fetchTiers_(tierSelectLegacy).catch(() => ({ data: [], error: null }));
    }
    if (Array.isArray(res?.data)) {
      tiers = res.data;
    }
  } else {
    for (const s of Array.isArray(retainerSeries) ? retainerSeries : []) {
      const fb = extractFallbackSeriesRateTiers(s);
      for (const t of fb) {
        tiers.push({
          ...t,
          client_id: clientId,
          retainer_series_id: s.id,
        });
      }
    }
  }

  for (const t of tiers) {
    if (!t?.retainer_series_id) continue;
    if (!tiersBySeriesId.has(t.retainer_series_id)) tiersBySeriesId.set(t.retainer_series_id, []);
    tiersBySeriesId.get(t.retainer_series_id).push(t);
  }

  return {
    schemaReady: status.schemaReady,
    rateTiersTableReady: status.rateTiersTableReady,
    periodColsReady: status.periodColsReady,
    tiers,
    tiersBySeriesId,
  };
}
