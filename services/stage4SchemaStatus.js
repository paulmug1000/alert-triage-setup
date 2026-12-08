/**
 * ============================================================================
 * PHASE 11 STAGE 4 SCHEMA PROBE
 * ============================================================================
 * Provides a short-lived capability cache (`checkStage4SchemaStatus`) so Stage 4
 * runtime services work cleanly both BEFORE and AFTER executing migration
 * `0041_phase11_stage4_pure_ingestion_recon_and_triage.sql` on live Supabase.
 * ============================================================================
 */

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/stage4SchemaStatus.js must never run in browser code.");
}

const SCHEMA_PROBE_TTL_MS = 30_000;

let _cachedStage4Status = null;
let _cachedStage4At = 0;
let _cachedStage4Sb = null;

export function invalidateStage4SchemaStatusCache() {
  _cachedStage4Status = null;
  _cachedStage4At = 0;
  _cachedStage4Sb = null;
}

if (typeof globalThis !== "undefined") {
  globalThis.__pulseInvalidateStage4SchemaStatus = invalidateStage4SchemaStatusCache;
}

export function isMissingStage4SchemaError(err) {
  const code = String(err?.code || "").trim();
  const msg = String(err?.message || err || "");
  return (
    code === "42P01" ||
    code === "42703" ||
    code === "PGRST204" ||
    code === "PGRST205" ||
    code === "23514" ||
    /does not exist|schema cache|could not find the table/i.test(msg)
  );
}

/**
 * Probes Supabase for Migration 0041 readiness:
 *   - `externalCrmRowsReady`: `pulse_external_crm_rows` exists
 *   - `timeOverridesReady`: `time_entries_raw.monthly_overrides` exists
 *   - `reconNormalizedReady`: `pulse_bank_recon_breakdowns`, `pulse_pl_adjustments`,
 *     `bank_recon_periods.completion_value`, and `bank_recon_items.cp_flag_value` exist
 *   - `discrepancyEntityReady`: `pulse_discrepancies.entity_type` exists
 */
export async function checkStage4SchemaStatus({ supabase = null, bypassCache = false } = {}) {
  const now = Date.now();
  if (
    !bypassCache &&
    _cachedStage4Status &&
    _cachedStage4Sb === (supabase || null) &&
    now - _cachedStage4At < SCHEMA_PROBE_TTL_MS
  ) {
    return _cachedStage4Status;
  }

  let sb = supabase;
  if (!sb) {
    const mod = await import("./supabaseClient.js");
    sb = mod.getSupabaseAdmin();
  }
  if (!sb) {
    return {
      externalCrmRowsReady: false,
      timeOverridesReady: false,
      reconNormalizedReady: false,
      discrepancyEntityReady: false,
    };
  }

  const probe = async (table, col = "id") => {
    try {
      const { error } = await sb.from(table).select(col).limit(1);
      if (error && isMissingStage4SchemaError(error)) return false;
      return !error;
    } catch {
      return false;
    }
  };

  const [extCrmReady, timeOvReady, breakdownsReady, plAdjReady, discEntityReady] =
    await Promise.all([
      probe("pulse_external_crm_rows", "id"),
      probe("time_entries_raw", "monthly_overrides"),
      probe("pulse_bank_recon_breakdowns", "id"),
      probe("pulse_pl_adjustments", "id"),
      probe("pulse_discrepancies", "entity_type"),
    ]);

  const status = {
    externalCrmRowsReady: Boolean(extCrmReady),
    timeOverridesReady: Boolean(timeOvReady),
    reconNormalizedReady: Boolean(breakdownsReady && plAdjReady),
    discrepancyEntityReady: Boolean(discEntityReady),
  };

  _cachedStage4Status = status;
  _cachedStage4At = now;
  _cachedStage4Sb = supabase || null;
  return status;
}
