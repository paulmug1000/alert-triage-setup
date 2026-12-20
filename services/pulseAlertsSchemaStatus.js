/**
 * ============================================================================
 * RELATIONAL PULSE ALERTS SCHEMA PROBE
 * (`services/pulseAlertsSchemaStatus.js`)
 * ============================================================================
 * Pre-`0061` cutover safe: probes `public.pulse_alerts`,
 * `public.clients.alerts_exec_mode`, and `public.pma_tasks.{client_id,alert_id,
 * subject_key,snoozed_until_ts}` with a 30-second cache so runtime code
 * degrades cleanly when Migration 0061 has not yet been applied in Supabase.
 *
 * Strictly server-only (`AGENTS.md` Rules 13, 15).
 * ============================================================================
 */

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/pulseAlertsSchemaStatus.js must never run in browser code."
  );
}

const SCHEMA_PROBE_TTL_MS = 30_000;

let _cachedStatus = null;
let _cachedAt = 0;
let _cachedSb = null;

export function resetPulseAlertsSchemaStatusCache() {
  _cachedStatus = null;
  _cachedAt = 0;
  _cachedSb = null;
  if (typeof globalThis !== "undefined" && typeof globalThis.__pulseInvalidateAlertsModeCache === "function") {
    globalThis.__pulseInvalidateAlertsModeCache();
  }
}

if (typeof globalThis !== "undefined") {
  globalThis.__pulseResetPulseAlertsSchemaStatus =
    resetPulseAlertsSchemaStatusCache;
}

export function isMissingPulseAlertsSchemaError(err) {
  const code = String(err?.code || "").trim();
  const msg = String(err?.message || err || "");
  return (
    code === "42P01" ||
    code === "42703" ||
    code === "PGRST204" ||
    code === "PGRST205" ||
    /does not exist|schema cache|could not find the column|could not find the table/i.test(msg)
  );
}

/**
 * Probes Supabase for Migration `0061` (`pulse_alerts`, `clients.alerts_exec_mode`,
 * and `pma_tasks` relational link columns).
 */
export async function checkPulseAlertsSchemaStatus(
  supabase,
  { forceRefresh = false } = {}
) {
  if (!supabase) {
    return {
      schemaReady: false,
      alertsTableReady: false,
      clientsModeColReady: false,
      tasksFkReady: false,
      cachedOptionsReady: false,
    };
  }
  const now = Date.now();
  if (
    !forceRefresh &&
    _cachedStatus &&
    _cachedSb === supabase &&
    now - _cachedAt < SCHEMA_PROBE_TTL_MS
  ) {
    return _cachedStatus;
  }

  let alertsTableReady = false;
  let clientsModeColReady = false;
  let tasksFkReady = false;
  let cachedOptionsReady = false;

  try {
    const [alertsRes, modeRes, tasksRes, optsRes] = await Promise.all([
      supabase
        .from("pulse_alerts")
        .select("id, client_id, alert_type, subject_key, condition_hash, status")
        .limit(1),
      supabase
        .from("clients")
        .select("id, alerts_exec_mode")
        .limit(1),
      supabase
        .from("pma_tasks")
        .select("id, client_id, alert_id, subject_key, snoozed_until_ts")
        .limit(1),
      supabase
        .from("pulse_alerts")
        .select("id, cached_options_json")
        .limit(1),
    ]);
    alertsTableReady = !alertsRes?.error;
    clientsModeColReady = !modeRes?.error;
    tasksFkReady = !tasksRes?.error;
    cachedOptionsReady = !optsRes?.error;
  } catch {
    alertsTableReady = false;
    clientsModeColReady = false;
    tasksFkReady = false;
    cachedOptionsReady = false;
  }

  const status = {
    schemaReady: alertsTableReady && clientsModeColReady && tasksFkReady,
    alertsTableReady,
    clientsModeColReady,
    tasksFkReady,
    cachedOptionsReady,
  };
  _cachedStatus = status;
  _cachedAt = now;
  _cachedSb = supabase;
  return status;
}
