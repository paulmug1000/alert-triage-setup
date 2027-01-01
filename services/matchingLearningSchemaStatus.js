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

/**
 * @param {{ supabase?: any, forceRefresh?: boolean }} [opts]
 * @returns {Promise<{ schemaReady: boolean, affinitiesTableReady: boolean }>}
 */
export async function checkMatchingLearningSchemaStatus({
  supabase = null,
  forceRefresh = false,
} = {}) {
  const sb = supabase || (isSupabaseConfigured() ? getSupabaseAdmin() : null);
  if (!sb) {
    return { schemaReady: false, affinitiesTableReady: false };
  }

  if (!supabase && !forceRefresh && _cache.checkedAt > 0) {
    const ttl = _cache.schemaReady ? POSITIVE_TTL_MS : NEGATIVE_TTL_MS;
    if (Date.now() - _cache.checkedAt < ttl) {
      return {
        schemaReady: _cache.schemaReady,
        affinitiesTableReady: _cache.affinitiesTableReady,
      };
    }
  }

  let affinitiesTableReady = false;
  try {
    const { error } = await sb
      .from("pulse_matching_affinities")
      .select("id, affinity_kind, is_pinned")
      .limit(1);
    affinitiesTableReady = !error;
  } catch {
    affinitiesTableReady = false;
  }

  const result = {
    schemaReady: affinitiesTableReady,
    affinitiesTableReady,
  };

  if (!supabase) {
    _cache = {
      checkedAt: Date.now(),
      ...result,
    };
  }

  return result;
}
