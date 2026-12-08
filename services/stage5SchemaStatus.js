/**
 * ============================================================================
 * PHASE 11 STAGE 5 SCHEMA PROBE
 * ============================================================================
 * Provides a short-lived capability cache (`checkStage5SchemaStatus`) so Stage 5
 * runtime services work cleanly both BEFORE and AFTER executing migration
 * `0042_phase11_stage5_continuous_timeseries.sql` on live Supabase.
 *
 * Probes ONLY new `0042` tables (`pulse_metric_series`,
 * `pulse_job_period_recognitions`, `pulse_calc_dag_states`) AFTER core table
 * reads complete so fault-injection tests (`__failNext`) fail closed cleanly.
 * ============================================================================
 */

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/stage5SchemaStatus.js must never run in browser code.");
}

const SCHEMA_PROBE_TTL_MS = 30_000;

let _cachedStage5Status = null;
let _cachedStage5At = 0;
let _cachedStage5Sb = null;

export function invalidateStage5SchemaStatusCache() {
  _cachedStage5Status = null;
  _cachedStage5At = 0;
  _cachedStage5Sb = null;
}

if (typeof globalThis !== "undefined") {
  globalThis.__pulseInvalidateStage5SchemaStatus = invalidateStage5SchemaStatusCache;
}

export function isMissingStage5SchemaError(err) {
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
 * Probes Supabase for Migration 0042 readiness:
 *   - `metricSeriesReady`: `pulse_metric_series` exists
 *   - `jobRecognitionsReady`: `pulse_job_period_recognitions` exists
 *   - `dagStatesReady`: `pulse_calc_dag_states` exists
 *   - `stage5Ready`: all 3 tables exist
 */
export async function checkStage5SchemaStatus({ supabase = null, bypassCache = false } = {}) {
  const now = Date.now();
  if (
    !bypassCache &&
    _cachedStage5Status &&
    _cachedStage5Sb === (supabase || null) &&
    now - _cachedStage5At < SCHEMA_PROBE_TTL_MS
  ) {
    return _cachedStage5Status;
  }

  let sb = supabase;
  if (!sb) {
    const mod = await import("./supabaseClient.js");
    sb = mod.getSupabaseAdmin();
  }
  if (!sb) {
    return {
      metricSeriesReady: false,
      jobRecognitionsReady: false,
      dagStatesReady: false,
      stage5Ready: false,
    };
  }

  const probe = async (table, col = "id") => {
    try {
      const { error } = await sb.from(table).select(col).limit(1);
      if (error && isMissingStage5SchemaError(error)) return false;
      return !error;
    } catch {
      return false;
    }
  };

  const [metricSeriesReady, jobRecognitionsReady, dagStatesReady] = await Promise.all([
    probe("pulse_metric_series", "id"),
    probe("pulse_job_period_recognitions", "id"),
    probe("pulse_calc_dag_states", "id"),
  ]);

  const status = {
    metricSeriesReady: Boolean(metricSeriesReady),
    jobRecognitionsReady: Boolean(jobRecognitionsReady),
    dagStatesReady: Boolean(dagStatesReady),
    stage5Ready: Boolean(metricSeriesReady && jobRecognitionsReady && dagStatesReady),
  };

  _cachedStage5Status = status;
  _cachedStage5At = now;
  _cachedStage5Sb = supabase || null;
  return status;
}

