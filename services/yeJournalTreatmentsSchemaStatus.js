/**
 * ============================================================================
 * YEAR-END JOURNAL TREATMENTS SCHEMA PROBE
 * (`services/yeJournalTreatmentsSchemaStatus.js`)
 * ============================================================================
 * Pre-`0059` cutover safe: probes `public.pulse_ye_journal_treatments` with a
 * 30-second cache so runtime reads/writes degrade cleanly to
 * `tenant_key_info.connector_state.ye_journal_treatments` if Migration 0059
 * has not yet been applied in Supabase.
 *
 * Strictly server-only (`AGENTS.md` Rules 13, 15).
 * ============================================================================
 */

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/yeJournalTreatmentsSchemaStatus.js must never run in browser code."
  );
}

const SCHEMA_PROBE_TTL_MS = 30_000;

let _cachedStatus = null;
let _cachedAt = 0;
let _cachedSb = null;

export function resetYeJournalTreatmentsSchemaStatusCache() {
  _cachedStatus = null;
  _cachedAt = 0;
  _cachedSb = null;
}

if (typeof globalThis !== "undefined") {
  globalThis.__pulseResetYeJournalTreatmentsSchemaStatus =
    resetYeJournalTreatmentsSchemaStatusCache;
}

export function isMissingYeJournalTreatmentsSchemaError(err) {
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
 * Probes Supabase for Migration `0059` (`public.pulse_ye_journal_treatments`).
 */
export async function checkYeJournalTreatmentsSchemaStatus(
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
      .from("pulse_ye_journal_treatments")
      .select("id, client_id, period_ym, line_key, treatment")
      .limit(1);
    if (!res?.error) {
      schemaReady = true;
    } else if (!isMissingYeJournalTreatmentsSchemaError(res.error)) {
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
