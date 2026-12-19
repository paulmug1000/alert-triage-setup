/**
 * ============================================================================
 * COMPOSABLE CASH ADJUSTMENTS SCHEMA PROBE (`services/cashAdjustmentsSchemaStatus.js`)
 * ============================================================================
 * Pre-`0056` cutover safe: probes `public.pulse_cash_adjustment_schedules` and
 * `public.pulse_cash_adjustment_items` with a 30-second cache so runtime reads
 * and live fleet sweeps degrade cleanly to legacy `pulse_cash_adjustments` if
 * Migration 0056 has not yet been executed in Supabase.
 *
 * Strictly server-only (`AGENTS.md` Rules 13, 15).
 * ============================================================================
 */

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/cashAdjustmentsSchemaStatus.js must never run in browser code."
  );
}

const SCHEMA_PROBE_TTL_MS = 30_000;

let _cachedStatus = null;
let _cachedAt = 0;
let _cachedSb = null;

export function resetCashAdjustmentsSchemaStatusCache() {
  _cachedStatus = null;
  _cachedAt = 0;
  _cachedSb = null;
}

if (typeof globalThis !== "undefined") {
  globalThis.__pulseResetCashAdjustmentsSchemaStatus = resetCashAdjustmentsSchemaStatusCache;
}

export function isMissingCashAdjustmentsSchemaError(err) {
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
 * Probes Supabase for Migration `0056` (`pulse_cash_adjustment_schedules` and
 * `pulse_cash_adjustment_items`).
 */
export async function checkCashAdjustmentsSchemaStatus(supabase, { forceRefresh = false } = {}) {
  if (!supabase) {
    return {
      schemaReady: false,
      schedulesTableReady: false,
      itemsTableReady: false,
      itemsMetadataReady: false,
    };
  }
  const now = Date.now();
  if (!forceRefresh && _cachedStatus && _cachedSb === supabase && now - _cachedAt < SCHEMA_PROBE_TTL_MS) {
    return _cachedStatus;
  }

  let schedulesTableReady = false;
  let itemsTableReady = false;
  let itemsMetadataReady = false;

  try {
    const [schedRes, itemsRes, itemsMetaRes] = await Promise.all([
      supabase.from("pulse_cash_adjustment_schedules").select("id, schedule_type, target_row_key").limit(1),
      supabase.from("pulse_cash_adjustment_items").select("id, target_row_key, period_ym, effect_mode").limit(1),
      supabase.from("pulse_cash_adjustment_items").select("id, metadata").limit(1),
    ]);

    if (!schedRes?.error) {
      schedulesTableReady = true;
    } else if (!isMissingCashAdjustmentsSchemaError(schedRes.error)) {
      schedulesTableReady = false;
    }

    if (!itemsRes?.error) {
      itemsTableReady = true;
    } else if (!isMissingCashAdjustmentsSchemaError(itemsRes.error)) {
      itemsTableReady = false;
    }

    if (!itemsMetaRes?.error) {
      itemsMetadataReady = true;
    } else if (!isMissingCashAdjustmentsSchemaError(itemsMetaRes.error)) {
      itemsMetadataReady = false;
    }
  } catch {
    schedulesTableReady = false;
    itemsTableReady = false;
    itemsMetadataReady = false;
  }

  const status = {
    schemaReady: Boolean(schedulesTableReady && itemsTableReady),
    schedulesTableReady,
    itemsTableReady,
    itemsMetadataReady,
  };
  _cachedStatus = status;
  _cachedAt = now;
  _cachedSb = supabase;
  return status;
}
