/**
 * ============================================================================
 * OUTGOING FY VISIBILITY SCHEMA PROBE (`services/outgoingFyVisibilitySchemaStatus.js`)
 * ============================================================================
 * Pre-`0053` cutover safe: probes `public.pulse_outgoing_items.fy_visibility`
 * with a 30-second cache so runtime reads/writes degrade cleanly to
 * `raw_scalars._fyVisibility` if Migration 0053 has not yet been executed.
 *
 * Strictly server-only (`AGENTS.md` Rules 13, 15).
 * ============================================================================
 */

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/outgoingFyVisibilitySchemaStatus.js must never run in browser code."
  );
}

const SCHEMA_PROBE_TTL_MS = 30_000;

let _cachedStatus = null;
let _cachedAt = 0;
let _cachedSb = null;

export function invalidateOutgoingFyVisibilitySchemaStatusCache() {
  _cachedStatus = null;
  _cachedAt = 0;
  _cachedSb = null;
}

if (typeof globalThis !== "undefined") {
  globalThis.__pulseInvalidateOutgoingFyVisibilitySchemaStatus = invalidateOutgoingFyVisibilitySchemaStatusCache;
}

export function isMissingOutgoingFyVisibilitySchemaError(err) {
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
 * Probes Supabase for Migration `0053` (`public.pulse_outgoing_items.fy_visibility`).
 */
export async function checkOutgoingFyVisibilitySchemaStatus(supabase, { forceRefresh = false } = {}) {
  if (!supabase) {
    return { schemaReady: false };
  }
  const now = Date.now();
  if (!forceRefresh && _cachedStatus && _cachedSb === supabase && now - _cachedAt < SCHEMA_PROBE_TTL_MS) {
    return _cachedStatus;
  }

  let schemaReady = false;
  try {
    const res = await supabase
      .from("pulse_outgoing_items")
      .select("id, fy_visibility")
      .limit(1);
    if (!res?.error) {
      schemaReady = true;
    } else if (!isMissingOutgoingFyVisibilitySchemaError(res.error)) {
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
