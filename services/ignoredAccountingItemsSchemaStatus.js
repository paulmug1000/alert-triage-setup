/**
 * ============================================================================
 * IGNORED ACCOUNTING ITEMS SCHEMA PROBE
 * (`services/ignoredAccountingItemsSchemaStatus.js`)
 * ============================================================================
 * Pre-`0060` cutover safe: probes `public.pulse_ignored_accounting_items` with
 * a 30-second cache so runtime reads/writes degrade cleanly to
 * `tenant_key_info.connector_state.ignored_accounting_items` if Migration 0060
 * has not yet been applied in Supabase.
 *
 * Strictly server-only (`AGENTS.md` Rules 13, 15).
 * ============================================================================
 */

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/ignoredAccountingItemsSchemaStatus.js must never run in browser code."
  );
}

const SCHEMA_PROBE_TTL_MS = 30_000;

let _cachedStatus = null;
let _cachedAt = 0;
let _cachedSb = null;

export function resetIgnoredAccountingItemsSchemaStatusCache() {
  _cachedStatus = null;
  _cachedAt = 0;
  _cachedSb = null;
}

if (typeof globalThis !== "undefined") {
  globalThis.__pulseResetIgnoredAccountingItemsSchemaStatus =
    resetIgnoredAccountingItemsSchemaStatusCache;
}

export function isMissingIgnoredAccountingItemsSchemaError(err) {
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
 * Probes Supabase for Migration `0060` (`public.pulse_ignored_accounting_items`).
 */
export async function checkIgnoredAccountingItemsSchemaStatus(
  supabase,
  { forceRefresh = false } = {}
) {
  if (!supabase) {
    return { schemaReady: false };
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

  let schemaReady = false;
  try {
    const res = await supabase
      .from("pulse_ignored_accounting_items")
      .select("id, client_id, item_type, item_key")
      .limit(1);
    if (!res?.error) {
      schemaReady = true;
    } else if (!isMissingIgnoredAccountingItemsSchemaError(res.error)) {
      schemaReady = false;
    }
  } catch {
    schemaReady = false;
  }

  const status = { schemaReady };
  _cachedStatus = status;
  _cachedAt = now;
  _cachedSb = supabase;
  return status;
}
