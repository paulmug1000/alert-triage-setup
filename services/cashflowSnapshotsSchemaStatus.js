/**
 * ============================================================================
 * CASHFLOW FORECAST SNAPSHOTS SCHEMA PROBE (`services/cashflowSnapshotsSchemaStatus.js`)
 * ============================================================================
 * Pre-`0057` cutover safe: probes `public.pulse_cashflow_snapshots` with a
 * 30-second cache so runtime reads, cron sweeps, and EoM recon hooks degrade
 * cleanly before Migration 0057 has been executed in Supabase.
 *
 * Strictly server-only (`AGENTS.md` Rules 13, 15).
 * ============================================================================
 */

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/cashflowSnapshotsSchemaStatus.js must never run in browser code."
  );
}

const SCHEMA_PROBE_TTL_MS = 30_000;

let _cachedStatus = null;
let _cachedAt = 0;
let _cachedSb = null;

export function resetCashflowSnapshotsSchemaStatusCache() {
  _cachedStatus = null;
  _cachedAt = 0;
  _cachedSb = null;
}

if (typeof globalThis !== "undefined") {
  globalThis.__pulseResetCashflowSnapshotsSchemaStatus = resetCashflowSnapshotsSchemaStatusCache;
}

export function isMissingCashflowSnapshotsSchemaError(err) {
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
 * Probes Supabase for Migration `0057` (`public.pulse_cashflow_snapshots`).
 */
export async function checkCashflowSnapshotsSchemaStatus(supabase, { forceRefresh = false } = {}) {
  if (!supabase) {
    return {
      schemaReady: false,
      snapshotsTableReady: false,
    };
  }
  const now = Date.now();
  if (!forceRefresh && _cachedStatus && _cachedSb === supabase && now - _cachedAt < SCHEMA_PROBE_TTL_MS) {
    return _cachedStatus;
  }

  let snapshotsTableReady = false;
  try {
    const res = await supabase
      .from("pulse_cashflow_snapshots")
      .select("id, period_ym, snapshot_kind")
      .limit(1);
    if (!res?.error) {
      snapshotsTableReady = true;
    } else if (!isMissingCashflowSnapshotsSchemaError(res.error)) {
      snapshotsTableReady = false;
    }
  } catch {
    snapshotsTableReady = false;
  }

  const status = {
    schemaReady: snapshotsTableReady,
    snapshotsTableReady,
  };
  _cachedStatus = status;
  _cachedAt = now;
  _cachedSb = supabase;
  return status;
}
