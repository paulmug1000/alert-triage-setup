/**
 * ============================================================================
 * PIPELINE SNAPSHOTS SCHEMA PROBE (`services/pipelineSnapshotsSchemaStatus.js`)
 * ============================================================================
 * Pre-`0049` cutover safe: probes `public.pulse_pipeline_snapshots` and
 * `public.pulse_pipeline_snapshot_items` with a 30-second cache so runtime
 * reads and cron sweeps degrade cleanly if Migration 0049 has not yet run.
 *
 * Strictly server-only (`AGENTS.md` Rules 13, 15).
 * ============================================================================
 */

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/pipelineSnapshotsSchemaStatus.js must never run in browser code.");
}

const SCHEMA_PROBE_TTL_MS = 30_000;

let _cachedStatus = null;
let _cachedAt = 0;
let _cachedSb = null;

export function invalidatePipelineSnapshotsSchemaStatusCache() {
  _cachedStatus = null;
  _cachedAt = 0;
  _cachedSb = null;
}

if (typeof globalThis !== "undefined") {
  globalThis.__pulseInvalidatePipelineSnapshotsSchemaStatus = invalidatePipelineSnapshotsSchemaStatusCache;
}

export function isMissingPipelineSnapshotsSchemaError(err) {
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
 * Probes Supabase for Migration `0049` (`pulse_pipeline_snapshots` and
 * `pulse_pipeline_snapshot_items`).
 */
export async function checkPipelineSnapshotsSchemaStatus(supabase, { forceRefresh = false } = {}) {
  if (!supabase) {
    return { schemaReady: false };
  }
  const now = Date.now();
  if (!forceRefresh && _cachedStatus && _cachedSb === supabase && now - _cachedAt < SCHEMA_PROBE_TTL_MS) {
    return _cachedStatus;
  }

  let schemaReady = false;
  try {
    const [snapRes, itemRes] = await Promise.all([
      supabase
        .from("pulse_pipeline_snapshots")
        .select("id, week_start_date")
        .limit(1),
      supabase
        .from("pulse_pipeline_snapshot_items")
        .select("id, snapshot_id")
        .limit(1),
    ]);
    if (!snapRes?.error && !itemRes?.error) {
      schemaReady = true;
    } else if (
      isMissingPipelineSnapshotsSchemaError(snapRes?.error) ||
      isMissingPipelineSnapshotsSchemaError(itemRes?.error)
    ) {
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
