/**
 * ============================================================================
 * GLOBAL EXECUTION CONTROLS SERVICE
 * ============================================================================
 * Server-only service managing the two global admin pause switches stored in
 * `public.system_config` (`key = "global_execution_controls"`):
 *   1. `automationsEnabled`: Master switch for all automated and manual
 *      automation/sync sequences (Xero/QB/CRM/Expense syncs, Sheet Bridge,
 *      external Google Sheet links, monthly Recon tab auto-provisioning).
 *   2. `alertSweepsEnabled`: Master switch for all alert sweep sequences
 *      (flag sweep, build cached alert options, store precomputed chain,
 *      proactive checks, and tab-error checks).
 *
 * Security invariants (`AGENTS.md` Rule 15):
 *   - Strictly server-only (`typeof window !== "undefined"` throws).
 *   - Never mutates shared L1 cache objects in place.
 *   - Queries only explicit migration-backed columns on `public.system_config`.
 * ============================================================================
 */

import { getSupabaseAdmin } from "./supabaseClient.js";
import { redisClient, ensureRedisConnected } from "./redisClient.js";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/globalExecutionControlsService.js must never run in browser code.");
}

export const GLOBAL_EXECUTION_CONTROLS_KEY = "global_execution_controls";
const REDIS_EXECUTION_CONTROLS_KEY = "pulse:system:global_execution_controls";
const L1_TTL_MS = 5000;

export const DEFAULT_GLOBAL_EXECUTION_CONTROLS = Object.freeze({
  automationsEnabled: true,
  alertSweepsEnabled: true,
  automationsUpdatedAt: null,
  automationsUpdatedBy: null,
  automationsResumedAt: null,
  alertSweepsUpdatedAt: null,
  alertSweepsUpdatedBy: null,
  alertSweepsResumedAt: null,
  updatedAt: null,
  updatedBy: null,
});

let _l1Cache = { value: null, expiresAt: 0 };

function cleanNullableStr_(val) {
  if (val === undefined || val === null) return null;
  const s = String(val).trim();
  return s || null;
}

/**
 * Returns a fresh normalized copy of global execution controls (fail-open to ON
 * when no config row exists yet so fresh/test environments run normally).
 */
export function normalizeGlobalExecutionControls(raw = null) {
  const src = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  return {
    automationsEnabled: src.automationsEnabled !== false,
    alertSweepsEnabled: src.alertSweepsEnabled !== false,
    automationsUpdatedAt: cleanNullableStr_(src.automationsUpdatedAt),
    automationsUpdatedBy: cleanNullableStr_(src.automationsUpdatedBy),
    automationsResumedAt: cleanNullableStr_(src.automationsResumedAt),
    alertSweepsUpdatedAt: cleanNullableStr_(src.alertSweepsUpdatedAt),
    alertSweepsUpdatedBy: cleanNullableStr_(src.alertSweepsUpdatedBy),
    alertSweepsResumedAt: cleanNullableStr_(src.alertSweepsResumedAt),
    updatedAt: cleanNullableStr_(src.updatedAt),
    updatedBy: cleanNullableStr_(src.updatedBy),
  };
}

export function invalidateGlobalExecutionControlsCache() {
  _l1Cache = { value: null, expiresAt: 0 };
}

/**
 * Reads global execution controls from Supabase `public.system_config` (or L1/Redis fallback on DB error).
 * Execution gates should pass `{ bypassCache: true }` so toggles take effect immediately across all Lambdas.
 */
export async function getGlobalExecutionControls({ bypassCache = false, supabase = null } = {}) {
  const now = Date.now();
  if (!bypassCache && !supabase && _l1Cache.value && now < _l1Cache.expiresAt) {
    return { ..._l1Cache.value };
  }

  const sb = supabase || getSupabaseAdmin();
  if (!sb) {
    return { ...DEFAULT_GLOBAL_EXECUTION_CONTROLS };
  }

  try {
    const { data, error } = await sb
      .from("system_config")
      .select("key, value, updated_by, updated_at")
      .eq("key", GLOBAL_EXECUTION_CONTROLS_KEY)
      .maybeSingle();

    if (error) {
      throw new Error(error.message || "system_config lookup failed");
    }

    const normalized = normalizeGlobalExecutionControls(
      data?.value && typeof data.value === "object"
        ? {
            ...data.value,
            updatedAt: data.value.updatedAt ?? data.updated_at ?? null,
            updatedBy: data.value.updatedBy ?? data.updated_by ?? null,
          }
        : null
    );

    if (!supabase) {
      _l1Cache = { value: normalized, expiresAt: Date.now() + L1_TTL_MS };
      try {
        if (!redisClient?.isOpen) {
          await ensureRedisConnected(300).catch(() => false);
        }
        if (redisClient?.isOpen) {
          await redisClient
            .set(REDIS_EXECUTION_CONTROLS_KEY, JSON.stringify(normalized), { EX: 3600 })
            .catch(() => { });
        }
      } catch (_) { }
    }

    return { ...normalized };
  } catch (err) {
    console.warn("⚠️ getGlobalExecutionControls DB lookup warning:", err?.message || err);
    if (!supabase) {
      try {
        if (!redisClient?.isOpen) {
          await ensureRedisConnected(400).catch(() => false);
        }
        if (redisClient?.isOpen) {
          const rawRedis = await redisClient.get(REDIS_EXECUTION_CONTROLS_KEY).catch(() => null);
          if (rawRedis) {
            return normalizeGlobalExecutionControls(JSON.parse(rawRedis));
          }
        }
      } catch (_) { }
      if (_l1Cache.value) {
        return { ..._l1Cache.value };
      }
    }
    return { ...DEFAULT_GLOBAL_EXECUTION_CONTROLS };
  }
}

/**
 * Persists updates to `automationsEnabled` and/or `alertSweepsEnabled` in `public.system_config`.
 * Also handles pause/resume Redis housekeeping (clearing stuck running UI status on pause,
 * and clearing 10-minute housekeeping cooldown on resume).
 */
export async function updateGlobalExecutionControls({
  automationsEnabled = undefined,
  alertSweepsEnabled = undefined,
  updatedBy = "Admin",
  supabase = null,
} = {}) {
  const sb = supabase || getSupabaseAdmin();
  if (!sb) {
    throw new Error("Supabase admin client is not configured.");
  }

  const { data: existingRow, error: readErr } = await sb
    .from("system_config")
    .select("key, value")
    .eq("key", GLOBAL_EXECUTION_CONTROLS_KEY)
    .maybeSingle();

  if (readErr) {
    throw new Error(`Failed reading global execution controls: ${readErr.message}`);
  }

  const prev = normalizeGlobalExecutionControls(existingRow?.value);
  const nowIso = new Date().toISOString();
  const actor = String(updatedBy || "Admin").trim() || "Admin";

  const next = { ...prev };

  if (typeof automationsEnabled === "boolean") {
    next.automationsEnabled = automationsEnabled;
    if (automationsEnabled !== prev.automationsEnabled) {
      next.automationsUpdatedAt = nowIso;
      next.automationsUpdatedBy = actor;
    }
    if (!prev.automationsEnabled && automationsEnabled) {
      next.automationsResumedAt = nowIso;
    }
  }

  if (typeof alertSweepsEnabled === "boolean") {
    next.alertSweepsEnabled = alertSweepsEnabled;
    if (alertSweepsEnabled !== prev.alertSweepsEnabled) {
      next.alertSweepsUpdatedAt = nowIso;
      next.alertSweepsUpdatedBy = actor;
    }
    if (!prev.alertSweepsEnabled && alertSweepsEnabled) {
      next.alertSweepsResumedAt = nowIso;
    }
  }

  next.updatedAt = nowIso;
  next.updatedBy = actor;

  const { error: upsertErr } = await sb.from("system_config").upsert(
    {
      key: GLOBAL_EXECUTION_CONTROLS_KEY,
      value: next,
      description: "Global PMA execution toggles for automations and alert sweeps",
      updated_by: actor,
      updated_at: nowIso,
    },
    { onConflict: "key" }
  );

  if (upsertErr) {
    throw new Error(`Failed updating global execution controls: ${upsertErr.message}`);
  }

  if (!supabase) {
    _l1Cache = { value: { ...next }, expiresAt: Date.now() + L1_TTL_MS };
    try {
      if (!redisClient?.isOpen) {
        await ensureRedisConnected(400).catch(() => false);
      }
      if (redisClient?.isOpen) {
        await redisClient
          .set(REDIS_EXECUTION_CONTROLS_KEY, JSON.stringify(next), { EX: 3600 })
          .catch(() => { });

        if (prev.alertSweepsEnabled && !next.alertSweepsEnabled) {
          const rawStatus = await redisClient.get("pulse:triage_refresh_status").catch(() => null);
          if (rawStatus) {
            try {
              const parsedStatus = JSON.parse(rawStatus);
              if (parsedStatus?.status === "running") {
                await redisClient
                  .set(
                    "pulse:triage_refresh_status",
                    JSON.stringify({ status: "idle", progress: "", updatedAt: Date.now() }),
                    { EX: 60 }
                  )
                  .catch(() => { });
              }
            } catch (_) { }
          }
        }

        if (
          (!prev.automationsEnabled && next.automationsEnabled) ||
          (!prev.alertSweepsEnabled && next.alertSweepsEnabled)
        ) {
          await redisClient.del("pulse:cron:ten_min_housekeeping_last").catch(() => { });
        }
      }
    } catch (_) { }
  }

  return { ...next };
}
