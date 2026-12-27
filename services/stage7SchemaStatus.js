// @ts-check
/**
 * ============================================================================
 * STAGE 7 SCHEMA STATUS & RPC FALLBACK HELPERS
 * (`services/stage7SchemaStatus.js`)
 * ============================================================================
 * Probes whether Migration `0081_atomic_mutations_and_dag_sequences.sql`
 * has been applied (durable DAG sequence columns on `pulse_calc_dag_states`
 * and atomic multi-table mutation RPCs), with safe TTL caching so live
 * pre-migration runs degrade cleanly without errors.
 * ============================================================================
 */

import { getSupabaseAdmin } from "./supabaseClient.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/stage7SchemaStatus.js must never run in browser code."
  );
}

const CACHE_TTL_READY_MS = 10 * 60 * 1000;
const CACHE_TTL_MISSING_MS = 60 * 1000;

let _cachedStatus = null;
let _cachedAtMs = 0;

/**
 * Detects whether a Supabase RPC error indicates the SQL function from
 * Migration `0081` has not yet been applied to the connected database.
 * @param {any} err
 * @returns {boolean}
 */
export function isMissingStage7RpcError(err) {
  if (!err) return false;
  const code = String(err?.code || "").trim();
  const msg = String(err?.message || err || "");
  return (
    code === "PGRST202" ||
    code === "42883" ||
    /schema cache|could not find the function|does not exist/i.test(msg)
  );
}

/**
 * Detects whether a Supabase column error indicates Migration `0081`
 * DAG sequence columns are not yet present on `pulse_calc_dag_states`.
 * @param {any} err
 * @returns {boolean}
 */
export function isMissingStage7ColumnError(err) {
  if (!err) return false;
  const code = String(err?.code || "").trim();
  const msg = String(err?.message || err || "");
  return (
    code === "42703" ||
    code === "PGRST204" ||
    /inputs_dirty_seq|calc_clean_seq|dirty_marked_at|does not exist/i.test(msg)
  );
}

/**
 * Clears the cached Stage 7 schema status (used in tests and post-DDL hooks).
 */
export function resetStage7SchemaStatusCache() {
  _cachedStatus = null;
  _cachedAtMs = 0;
}

/**
 * Probes `pulse_calc_dag_states` for Migration `0081` durable sequence columns.
 * Never uses `.select("*")` (`WIDE_JSONB_TABLES` rule).
 * @param {{ supabase?: any }} [opts]
 * @returns {Promise<{ dagSeqColsReady: boolean, stage7Ready: boolean }>}
 */
export async function checkStage7SchemaStatus({ supabase = undefined } = {}) {
  const now = Date.now();
  if (_cachedStatus) {
    const ttl = _cachedStatus.dagSeqColsReady ? CACHE_TTL_READY_MS : CACHE_TTL_MISSING_MS;
    if (now - _cachedAtMs < ttl) {
      return _cachedStatus;
    }
  }

  const sb = supabase || getSupabaseAdmin();
  if (!sb || typeof sb.from !== "function") {
    return { dagSeqColsReady: false, stage7Ready: false };
  }

  try {
    const { error } = await sb
      .from("pulse_calc_dag_states")
      .select("inputs_dirty_seq, calc_clean_seq, dirty_marked_at")
      .limit(1);

    if (!error) {
      const status = { dagSeqColsReady: true, stage7Ready: true };
      _cachedStatus = status;
      _cachedAtMs = now;
      return status;
    }
    if (isMissingStage7ColumnError(error)) {
      const status = { dagSeqColsReady: false, stage7Ready: false };
      _cachedStatus = status;
      _cachedAtMs = now;
      return status;
    }
    return { dagSeqColsReady: false, stage7Ready: false };
  } catch {
    return { dagSeqColsReady: false, stage7Ready: false };
  }
}
