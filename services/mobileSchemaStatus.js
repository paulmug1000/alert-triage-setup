/**
 * ============================================================================
 * MOBILE DEVICE SESSIONS & PUSH SCHEMA PROBE
 * (`services/mobileSchemaStatus.js`)
 * ============================================================================
 * Pre-`0064` cutover safe: probes `public.mobile_device_sessions` and
 * `public.mobile_push_devices` with a 30-second cache so runtime code
 * degrades cleanly to Redis when Migration 0064 has not yet been applied.
 *
 * Strictly server-only (`AGENTS.md` Rules 13, 15).
 * ============================================================================
 */

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/mobileSchemaStatus.js must never run in browser code."
  );
}

const SCHEMA_PROBE_TTL_MS = 30_000;

let _cachedStatus = null;
let _cachedAt = 0;
let _cachedSb = null;

export function resetMobileSchemaStatusCache() {
  _cachedStatus = null;
  _cachedAt = 0;
  _cachedSb = null;
}

if (typeof globalThis !== "undefined") {
  globalThis.__pulseResetMobileSchemaStatus = resetMobileSchemaStatusCache;
}

export function isMissingMobileSchemaError(err) {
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
 * Probes Supabase for Migration `0064` (`mobile_device_sessions` and
 * `mobile_push_devices`). Never chains `.catch()` onto PostgREST builders.
 */
export async function checkMobileSchemaStatus(
  supabase,
  { forceRefresh = false } = {}
) {
  if (!supabase) {
    return {
      schemaReady: false,
      deviceSessionsReady: false,
      pushDevicesReady: false,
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

  let deviceSessionsReady = false;
  let pushDevicesReady = false;
  let cacheable = true;

  try {
    const [sessRes, pushRes] = await Promise.all([
      supabase
        .from("mobile_device_sessions")
        .select("id, user_email, token_hash, revoked_at")
        .limit(1),
      supabase
        .from("mobile_push_devices")
        .select("id, user_email, push_token, notifications_enabled")
        .limit(1),
    ]);
    deviceSessionsReady = !sessRes?.error;
    pushDevicesReady = !pushRes?.error;
    if ((sessRes?.error && !isMissingMobileSchemaError(sessRes.error)) || (pushRes?.error && !isMissingMobileSchemaError(pushRes.error))) {
      cacheable = false;
    }
  } catch {
    deviceSessionsReady = false;
    pushDevicesReady = false;
    cacheable = false;
  }

  const status = {
    schemaReady: deviceSessionsReady && pushDevicesReady,
    deviceSessionsReady,
    pushDevicesReady,
  };
  if (cacheable) {
    _cachedStatus = status;
    _cachedAt = now;
    _cachedSb = supabase;
  }
  return status;
}
