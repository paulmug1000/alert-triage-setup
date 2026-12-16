/**
 * ============================================================================
 * EMPLOYEE ADJUSTMENTS SCHEMA PROBE (`services/employeeAdjustmentsSchemaStatus.js`)
 * ============================================================================
 * Pre-`0055` cutover safe: probes `public.pulse_employee_adjustments` with a
 * TTL cache (60s when ready, 15s when missing) so runtime reads/writes degrade
 * cleanly if Migration `0055` has not yet been executed in Supabase.
 *
 * Strictly server-only (`AGENTS.md` Rules 13, 15).
 * ============================================================================
 */

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/employeeAdjustmentsSchemaStatus.js must never run in browser code."
  );
}

const SCHEMA_READY_TTL_MS = 60_000;
const SCHEMA_MISSING_TTL_MS = 15_000;

let _cachedStatus = null;
let _cachedAt = 0;
let _cachedSb = null;

export function resetEmployeeAdjustmentsSchemaStatusCache() {
  _cachedStatus = null;
  _cachedAt = 0;
  _cachedSb = null;
}

if (typeof globalThis !== "undefined") {
  globalThis.__pulseInvalidateEmployeeAdjustmentsSchemaStatus =
    resetEmployeeAdjustmentsSchemaStatusCache;
}

export function isMissingEmployeeAdjustmentsSchemaError(err) {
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
 * Probes Supabase for Migration `0055` (`public.pulse_employee_adjustments`).
 */
export async function checkEmployeeAdjustmentsSchemaStatus(supabase, { forceRefresh = false } = {}) {
  if (!supabase) {
    return { schemaReady: false, adjustmentsTableReady: false };
  }
  const now = Date.now();
  const ttl = _cachedStatus?.schemaReady ? SCHEMA_READY_TTL_MS : SCHEMA_MISSING_TTL_MS;
  if (!forceRefresh && _cachedStatus && _cachedSb === supabase && now - _cachedAt < ttl) {
    return _cachedStatus;
  }

  let adjustmentsTableReady = false;
  try {
    const res = await supabase.from("pulse_employee_adjustments").select("id").limit(1);
    adjustmentsTableReady = !res?.error;
  } catch {
    adjustmentsTableReady = false;
  }

  const status = {
    schemaReady: Boolean(adjustmentsTableReady),
    adjustmentsTableReady,
  };
  _cachedStatus = status;
  _cachedAt = now;
  _cachedSb = supabase;
  return status;
}
