/**
 * ============================================================================
 * CONTRACTOR CATEGORIES SCHEMA PROBE (`services/contractorCategoriesSchemaStatus.js`)
 * ============================================================================
 * Pre-`0048` cutover safe: probes `public.pulse_outgoing_items.row_type` and
 * `public.pulse_outgoing_items.category_name` with a 30-second cache so runtime
 * reads/writes degrade cleanly if Migration 0048 has not yet been executed.
 *
 * Strictly server-only (`AGENTS.md` Rules 13, 15).
 * ============================================================================
 */

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/contractorCategoriesSchemaStatus.js must never run in browser code.");
}

const SCHEMA_PROBE_TTL_MS = 30_000;

let _cachedStatus = null;
let _cachedAt = 0;
let _cachedSb = null;

export function invalidateContractorCategoriesSchemaStatusCache() {
  _cachedStatus = null;
  _cachedAt = 0;
  _cachedSb = null;
}

if (typeof globalThis !== "undefined") {
  globalThis.__pulseInvalidateContractorCategoriesSchemaStatus = invalidateContractorCategoriesSchemaStatusCache;
}

export function isMissingContractorCategoriesSchemaError(err) {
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
 * Probes Supabase for Migration `0048` (`pulse_outgoing_items.row_type` and
 * `pulse_outgoing_items.category_name`).
 */
export async function checkContractorCategoriesSchemaStatus(supabase, { forceRefresh = false } = {}) {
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
      .select("id, row_type, category_name")
      .limit(1);
    if (!res?.error) {
      schemaReady = true;
    } else if (!isMissingContractorCategoriesSchemaError(res.error)) {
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
