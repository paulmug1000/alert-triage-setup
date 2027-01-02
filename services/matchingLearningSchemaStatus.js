// @ts-check
/**
 * ============================================================================
 * MATCHING LEARNING SCHEMA PROBE (`services/matchingLearningSchemaStatus.js`)
 * ============================================================================
 * Safely detects whether Migration 0099 (`public.pulse_matching_affinities`)
 * is live in Supabase so code paths degrade cleanly pre-migration.
 *
 * Strictly server-only.
 * ============================================================================
 */

import { getSupabaseAdmin, isSupabaseConfigured } from "./supabaseClient.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/matchingLearningSchemaStatus.js must never run in browser code."
  );
}

const POSITIVE_TTL_MS = 60_000;
const NEGATIVE_TTL_MS = 5_000;

let _cache = {
  checkedAt: 0,
  schemaReady: false,
  affinitiesTableReady: false,
};

export function invalidateMatchingLearningSchemaCache() {
  _cache = {
    checkedAt: 0,
    schemaReady: false,
    affinitiesTableReady: false,
  };
}

function isMissingSchemaError_(err) {
  const code = String(err?.code || "").trim().toUpperCase();
  if (code === "42P01" || code === "42703" || code === "PGRST204" || code === "PGRST205") return true;
  const msg = String(err?.message || err || "");
  return /does not exist|could not find the table|schema cache/i.test(msg);
}

/**
 * @param {{ supabase?: any, forceRefresh?: boolean }} [opts]
 * @returns {Promise<{ schemaReady: boolean, affinitiesTableReady: boolean, transientError?: string }>}
 */
export async function checkMatchingLearningSchemaStatus({
  supabase = null,
  forceRefresh = false,
} = {}) {
  const adminSb = isSupabaseConfigured() ? getSupabaseAdmin() : null;
  const sb = supabase || adminSb;
  if (!sb) {
    return { schemaReady: false, affinitiesTableReady: false };
  }

  const canUseCache = !supabase || (Boolean(adminSb) && supabase === adminSb);
  if (canUseCache && !forceRefresh && _cache.checkedAt > 0) {
    const ttl = _cache.schemaReady ? POSITIVE_TTL_MS : NEGATIVE_TTL_MS;
    if (Date.now() - _cache.checkedAt < ttl) {
      return {
        schemaReady: _cache.schemaReady,
        affinitiesTableReady: _cache.affinitiesTableReady,
      };
    }
  }

  let affinitiesTableReady = false;
  let transientError = "";
  try {
    const { error } = await sb
      .from("pulse_matching_affinities")
      .select("id, affinity_kind, is_pinned")
      .limit(1);
    if (!error) {
      affinitiesTableReady = true;
    } else if (!isMissingSchemaError_(error)) {
      transientError = String(error.message || "Transient database error.");
      console.warn("[matchingLearningSchemaStatus] transient probe warning:", transientError);
    }
  } catch (err) {
    if (!isMissingSchemaError_(err)) {
      transientError = String(err?.message || "Transient database error.");
      console.warn("[matchingLearningSchemaStatus] transient probe error:", transientError);
    }
  }

  const result = {
    schemaReady: affinitiesTableReady,
    affinitiesTableReady,
    ...(transientError ? { transientError } : {}),
  };

  if (canUseCache && !transientError) {
    _cache = {
      checkedAt: Date.now(),
      schemaReady: affinitiesTableReady,
      affinitiesTableReady,
    };
  }

  return result;
}
