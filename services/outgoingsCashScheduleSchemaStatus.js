/**
 * ============================================================================
 * OUTGOINGS CASH SCHEDULE SCHEMA PROBE
 * (`services/outgoingsCashScheduleSchemaStatus.js`)
 * ============================================================================
 * Pre-`0058` cutover safe: probes `public.pulse_outgoing_items` for
 * `cash_schedule_mode`, `cash_schedule_config`, and `effective_vat_rate`
 * with a 30-second cache so runtime reads/writes degrade cleanly to
 * `raw_scalars._cashSchedule` if Migration 0058 has not yet been executed.
 *
 * Strictly server-only (`AGENTS.md` Rules 13, 15).
 * ============================================================================
 */

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/outgoingsCashScheduleSchemaStatus.js must never run in browser code."
  );
}

const SCHEMA_PROBE_TTL_MS = 30_000;

let _cachedStatus = null;
let _cachedAt = 0;
let _cachedSb = null;

export function invalidateOutgoingsCashScheduleSchemaStatusCache() {
  _cachedStatus = null;
  _cachedAt = 0;
  _cachedSb = null;
}

if (typeof globalThis !== "undefined") {
  globalThis.__pulseInvalidateOutgoingsCashScheduleSchemaStatus =
    invalidateOutgoingsCashScheduleSchemaStatusCache;
}

export function isMissingOutgoingsCashScheduleSchemaError(err) {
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
 * Probes Supabase for Migration `0058` columns on `public.pulse_outgoing_items`.
 */
export async function checkOutgoingsCashScheduleSchemaStatus(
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
      .from("pulse_outgoing_items")
      .select("id, cash_schedule_mode, cash_schedule_config, effective_vat_rate")
      .limit(1);
    if (!res?.error) {
      schemaReady = true;
    } else if (!isMissingOutgoingsCashScheduleSchemaError(res.error)) {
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
