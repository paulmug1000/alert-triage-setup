/**
 * ============================================================================
 * EMPLOYEE BONUSES SCHEMA PROBE (`services/employeeBonusesSchemaStatus.js`)
 * ============================================================================
 * Pre-`0052` cutover safe: probes `public.pulse_employee_bonuses` with a
 * 30-second cache so runtime reads/writes degrade cleanly if Migration `0052`
 * has not yet been executed in Supabase.
 *
 * Strictly server-only (`AGENTS.md` Rules 13, 15).
 * ============================================================================
 */

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/employeeBonusesSchemaStatus.js must never run in browser code."
  );
}

const SCHEMA_PROBE_TTL_MS = 30_000;

let _cachedStatus = null;
let _cachedAt = 0;
let _cachedSb = null;

export function invalidateEmployeeBonusesSchemaStatusCache() {
  _cachedStatus = null;
  _cachedAt = 0;
  _cachedSb = null;
}

if (typeof globalThis !== "undefined") {
  globalThis.__pulseInvalidateEmployeeBonusesSchemaStatus = invalidateEmployeeBonusesSchemaStatusCache;
}

export function isMissingEmployeeBonusesSchemaError(err) {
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
 * Probes Supabase for Migration `0052` (`public.pulse_employee_bonuses`).
 */
export async function checkEmployeeBonusesSchemaStatus(supabase, { forceRefresh = false } = {}) {
  if (!supabase) {
    return { schemaReady: false, bonusesTableReady: false };
  }
  const now = Date.now();
  if (!forceRefresh && _cachedStatus && _cachedSb === supabase && now - _cachedAt < SCHEMA_PROBE_TTL_MS) {
    return _cachedStatus;
  }

  let bonusesTableReady = false;
  try {
    const res = await supabase.from("pulse_employee_bonuses").select("id").limit(1);
    bonusesTableReady = !res?.error;
  } catch {
    bonusesTableReady = false;
  }

  const status = {
    schemaReady: Boolean(bonusesTableReady),
    bonusesTableReady,
  };
  _cachedStatus = status;
  _cachedAt = now;
  _cachedSb = supabase;
  return status;
}
