/**
 * ============================================================================
 * PASSWORD & AUTHENTICATOR 2FA SCHEMA PROBE
 * (`services/passwordAuthSchemaStatus.js`)
 * ============================================================================
 * Pre-`0089` cutover safe: probes `public.user_credentials` and
 * `public.password_reset_tokens` with a 30-second cache so runtime code
 * degrades cleanly to `system_config` + Redis when Migration 0089 has not
 * yet been applied.
 *
 * Strictly server-only (`AGENTS.md` Rules 13, 15).
 * ============================================================================
 */

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/passwordAuthSchemaStatus.js must never run in browser code."
  );
}

const SCHEMA_PROBE_TTL_MS = 30_000;

let _cachedStatus = null;
let _cachedAt = 0;
let _cachedSb = null;

export function resetPasswordAuthSchemaStatusCache() {
  _cachedStatus = null;
  _cachedAt = 0;
  _cachedSb = null;
}

if (typeof globalThis !== "undefined") {
  globalThis.__pulseResetPasswordAuthSchemaStatus = resetPasswordAuthSchemaStatusCache;
}

export function isMissingPasswordAuthSchemaError(err) {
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
 * Probes Supabase for Migration `0089` (`user_credentials` and
 * `password_reset_tokens`). Never chains `.catch()` onto PostgREST builders.
 */
export async function checkPasswordAuthSchemaStatus(
  supabase,
  { forceRefresh = false } = {}
) {
  if (!supabase) {
    return {
      schemaReady: false,
      credentialsReady: false,
      resetTokensReady: false,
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

  let credentialsReady = false;
  let resetTokensReady = false;
  let credTransientErr = false;
  let tokTransientErr = false;

  try {
    const [credRes, tokRes] = await Promise.all([
      supabase
        .from("user_credentials")
        .select("user_email, password_hash, totp_enabled")
        .limit(1),
      supabase
        .from("password_reset_tokens")
        .select("id, user_email, token_hash, used_at")
        .limit(1),
    ]);
    if (!credRes?.error) {
      credentialsReady = true;
    } else if (!isMissingPasswordAuthSchemaError(credRes.error)) {
      credTransientErr = true;
    }
    if (!tokRes?.error) {
      resetTokensReady = true;
    } else if (!isMissingPasswordAuthSchemaError(tokRes.error)) {
      tokTransientErr = true;
    }
  } catch {
    credTransientErr = true;
    tokTransientErr = true;
  }

  if ((credTransientErr || tokTransientErr) && _cachedStatus && _cachedSb === supabase) {
    return _cachedStatus;
  }

  const status = {
    schemaReady: credentialsReady && resetTokensReady,
    credentialsReady: credTransientErr ? true : credentialsReady,
    resetTokensReady: tokTransientErr ? true : resetTokensReady,
  };
  if (!credTransientErr && !tokTransientErr) {
    _cachedStatus = status;
    _cachedAt = now;
    _cachedSb = supabase;
  }
  return status;
}
