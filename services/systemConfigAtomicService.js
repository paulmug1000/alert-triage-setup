/**
 * ============================================================================
 * ATOMIC `public.system_config` JSONB PATCH & MUTATION SERVICE
 * ============================================================================
 * Uses Postgres advisory-locked RPC `public.patch_system_config_jsonb_tx`
 * (Migration 0087) with a Redis mutex + JS merge fallback so concurrent
 * writers to shared JSONB config rows (`eom_revenue_checks_state`,
 * `eom_reporting_control_state`, `user_session_revocations`) never clobber
 * sibling entries pre- or post-migration.
 * ============================================================================
 */

import { getSupabaseAdmin } from "./supabaseClient.js";
import { redisClient, ensureRedisConnected } from "./redisClient.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/systemConfigAtomicService.js must never run in browser code."
  );
}

const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const LUA_RELEASE_LOCK =
  "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";

function isMissingPatchRpcError_(err) {
  if (!err) return false;
  const code = String(err.code || "").trim();
  const msg = String(err.message || "").toLowerCase();
  return (
    code === "PGRST202" ||
    code === "42883" ||
    /could not find the function|function .*patch_system_config_jsonb_tx.* does not exist/i.test(msg)
  );
}

function isPlainObject_(v) {
  return Boolean(v && typeof v === "object" && !Array.isArray(v));
}

async function acquireSysCfgMutex_(key, ttlSecs = 15, maxWaitMs = 5000) {
  const lockKey = `pulse:sys_cfg_lock:${String(key || "").trim()}`;
  const token = `${Date.now()}:${Math.random().toString(36).slice(2, 10)}`;
  await ensureRedisConnected(400).catch(() => {});
  if (!redisClient?.isOpen) {
    return { lockKey, token: "", held: false };
  }
  const deadline = Date.now() + Math.max(0, Number(maxWaitMs) || 5000);
  while (Date.now() <= deadline) {
    const res = await redisClient.set(lockKey, token, { NX: true, EX: ttlSecs }).catch(() => null);
    if (res === "OK") {
      return { lockKey, token, held: true };
    }
    if (Date.now() >= deadline) break;
    await new Promise((r) => setTimeout(r, 75));
  }
  return { lockKey, token: "", held: false };
}

async function releaseSysCfgMutex_(handle) {
  if (!handle?.held || !handle.token || !redisClient?.isOpen) return;
  try {
    if (typeof redisClient.eval === "function") {
      await redisClient.eval(LUA_RELEASE_LOCK, {
        keys: [handle.lockKey],
        arguments: [handle.token],
      });
    } else {
      const cur = await redisClient.get(handle.lockKey).catch(() => null);
      if (cur === handle.token) {
        await redisClient.del(handle.lockKey).catch(() => {});
      }
    }
  } catch {
    // Non-fatal unlock failure; TTL bounds lifetime.
  }
}

export function applySystemConfigJsonbPatchInJs_(
  curVal,
  {
    topPatch = null,
    nestedPatches = null,
    nestedDeletes = null,
    preserveSubNotes = false,
    minNumericCutoff = null,
  } = {}
) {
  let nextVal = {};
  if (isPlainObject_(curVal)) {
    for (const [k, v] of Object.entries(curVal)) {
      if (PROTOTYPE_KEYS.has(k)) continue;
      if (minNumericCutoff !== null && minNumericCutoff !== undefined) {
        const num = Number(v);
        if (!Number.isFinite(num) || num < Number(minNumericCutoff)) continue;
      }
      nextVal[k] = v;
    }
  }

  if (isPlainObject_(topPatch)) {
    for (const [k, v] of Object.entries(topPatch)) {
      if (PROTOTYPE_KEYS.has(k)) continue;
      nextVal[k] = v;
    }
  }

  if (isPlainObject_(nestedPatches)) {
    for (const [mapKey, entries] of Object.entries(nestedPatches)) {
      if (PROTOTYPE_KEYS.has(mapKey) || !isPlainObject_(entries)) continue;
      const existingSub = isPlainObject_(nextVal[mapKey]) ? { ...nextVal[mapKey] } : {};
      for (const [entryKey, entryValRaw] of Object.entries(entries)) {
        if (PROTOTYPE_KEYS.has(entryKey)) continue;
        let entryVal = entryValRaw;
        if (
          preserveSubNotes &&
          isPlainObject_(existingSub[entryKey]) &&
          isPlainObject_(entryVal) &&
          isPlainObject_(existingSub[entryKey].notes)
        ) {
          entryVal = {
            ...entryVal,
            notes: {
              ...existingSub[entryKey].notes,
              ...(isPlainObject_(entryVal.notes) ? entryVal.notes : {}),
            },
          };
        }
        existingSub[entryKey] = entryVal;
      }
      nextVal[mapKey] = existingSub;
    }
  }

  if (isPlainObject_(nestedDeletes)) {
    for (const [delMap, delKeys] of Object.entries(nestedDeletes)) {
      if (!Array.isArray(delKeys)) continue;
      if (delMap === "") {
        for (const k of delKeys) {
          if (typeof k === "string" && !PROTOTYPE_KEYS.has(k)) {
            delete nextVal[k];
          }
        }
      } else if (!PROTOTYPE_KEYS.has(delMap) && isPlainObject_(nextVal[delMap])) {
        const subCopy = { ...nextVal[delMap] };
        for (const k of delKeys) {
          if (typeof k === "string" && !PROTOTYPE_KEYS.has(k)) {
            delete subCopy[k];
          }
        }
        nextVal[delMap] = subCopy;
      }
    }
  }

  return nextVal;
}

/**
 * Atomically merges partial top-level and nested JSONB patches into `public.system_config`
 * without clobbering sibling keys written concurrently by other requests or Lambdas.
 */
export async function patchSystemConfigJsonb({
  supabase = null,
  key,
  topPatch = null,
  nestedPatches = null,
  nestedDeletes = null,
  preserveSubNotes = false,
  minNumericCutoff = null,
  description = null,
  updatedBy = null,
}) {
  const cleanKey = String(key || "").trim();
  if (!cleanKey) {
    throw new Error("patchSystemConfigJsonb requires a non-empty key.");
  }
  const sb = supabase || getSupabaseAdmin();
  if (!sb) {
    return { ok: false, value: null, viaRpc: false, error: new Error("Supabase not configured") };
  }

  if (typeof sb.rpc === "function") {
    try {
      const { data, error } = await sb.rpc("patch_system_config_jsonb_tx", {
        p_key: cleanKey,
        p_top_patch: isPlainObject_(topPatch) ? topPatch : {},
        p_nested_patches: isPlainObject_(nestedPatches) ? nestedPatches : {},
        p_nested_deletes: isPlainObject_(nestedDeletes) ? nestedDeletes : {},
        p_preserve_sub_notes: Boolean(preserveSubNotes),
        p_min_numeric_cutoff:
          minNumericCutoff !== null && minNumericCutoff !== undefined
            ? Number(minNumericCutoff)
            : null,
        p_description: description || null,
        p_updated_by: updatedBy || null,
      });
      if (!error && data?.ok) {
        return { ok: true, value: data.value, viaRpc: true };
      }
      if (error && !isMissingPatchRpcError_(error)) {
        return { ok: false, value: null, viaRpc: true, error };
      }
    } catch (rpcErr) {
      if (!isMissingPatchRpcError_(rpcErr)) {
        return { ok: false, value: null, viaRpc: true, error: rpcErr };
      }
    }
  }

  const mutex = await acquireSysCfgMutex_(cleanKey, 15, 5000);
  if (redisClient?.isOpen && !mutex.held) {
    return {
      ok: false,
      value: null,
      viaRpc: false,
      error: new Error("System config mutex busy; please retry."),
    };
  }
  try {
    const { data: existingRow, error: readErr } = await sb
      .from("system_config")
      .select("value, description")
      .eq("key", cleanKey)
      .maybeSingle();
    if (readErr) {
      return { ok: false, value: null, viaRpc: false, error: readErr };
    }
    const nextVal = applySystemConfigJsonbPatchInJs_(existingRow?.value, {
      topPatch,
      nestedPatches,
      nestedDeletes,
      preserveSubNotes,
      minNumericCutoff,
    });
    const upsertRow = {
      key: cleanKey,
      value: nextVal,
      ...(description || existingRow?.description
        ? { description: description || existingRow.description }
        : {}),
      ...(updatedBy ? { updated_by: updatedBy } : {}),
    };
    const { error: upErr } = await sb
      .from("system_config")
      .upsert(upsertRow, { onConflict: "key" });
    if (upErr) {
      return { ok: false, value: null, viaRpc: false, error: upErr };
    }
    return { ok: true, value: nextVal, viaRpc: false };
  } finally {
    await releaseSysCfgMutex_(mutex);
  }
}

/**
 * Serializes complex JSONB read-modify-write operations (such as array splice/replace
 * on `chartRefs`) behind a per-key Redis mutex and a fresh Supabase read.
 */
export async function mutateSystemConfigJsonbWithLock({
  supabase = null,
  key,
  mutatorFn,
  description = null,
  updatedBy = null,
}) {
  const cleanKey = String(key || "").trim();
  if (!cleanKey || typeof mutatorFn !== "function") {
    throw new Error("mutateSystemConfigJsonbWithLock requires key and mutatorFn.");
  }
  const sb = supabase || getSupabaseAdmin();
  if (!sb) {
    return { ok: false, value: null, error: new Error("Supabase not configured") };
  }
  const mutex = await acquireSysCfgMutex_(cleanKey, 15, 5000);
  if (redisClient?.isOpen && !mutex.held) {
    return {
      ok: false,
      value: null,
      error: new Error("System config mutex busy; please retry."),
    };
  }
  try {
    const { data: existingRow, error: readErr } = await sb
      .from("system_config")
      .select("value, description")
      .eq("key", cleanKey)
      .maybeSingle();
    if (readErr) {
      return { ok: false, value: null, error: readErr };
    }
    const rawBase = isPlainObject_(existingRow?.value) ? existingRow.value : {};
    const snapshotBefore = structuredClone(rawBase);
    const mutableCopy = structuredClone(rawBase);
    const mutated = await mutatorFn(mutableCopy);
    if (mutated && mutated.__abort === true) {
      return { ok: true, aborted: true, value: snapshotBefore, result: mutated.result };
    }
    const nextVal = isPlainObject_(mutated?.nextValue) ? mutated.nextValue : mutated;
    const safeNext = isPlainObject_(nextVal) ? nextVal : {};

    if (typeof sb.rpc === "function") {
      const topPatch = {};
      for (const [k, v] of Object.entries(safeNext)) {
        if (PROTOTYPE_KEYS.has(k)) continue;
        if (JSON.stringify(v) !== JSON.stringify(snapshotBefore[k])) topPatch[k] = v;
      }
      const deletedKeys = [];
      for (const k of Object.keys(snapshotBefore)) {
        if (PROTOTYPE_KEYS.has(k)) continue;
        if (!Object.prototype.hasOwnProperty.call(safeNext, k)) deletedKeys.push(k);
      }
      const nestedDeletes = deletedKeys.length > 0 ? { "": deletedKeys } : {};
      try {
        const { data: rpcData, error: rpcErr } = await sb.rpc("patch_system_config_jsonb_tx", {
          p_key: cleanKey,
          p_top_patch: topPatch,
          p_nested_patches: {},
          p_nested_deletes: nestedDeletes,
          p_preserve_sub_notes: false,
          p_min_numeric_cutoff: null,
          p_description: description || null,
          p_updated_by: updatedBy || null,
        });
        if (!rpcErr && rpcData?.ok) {
          return { ok: true, aborted: false, value: rpcData.value, result: mutated?.result };
        }
        if (rpcErr && !isMissingPatchRpcError_(rpcErr)) {
          return { ok: false, value: null, error: rpcErr };
        }
      } catch (rpcErr) {
        if (!isMissingPatchRpcError_(rpcErr)) {
          return { ok: false, value: null, error: rpcErr };
        }
      }
    }

    const upsertRow = {
      key: cleanKey,
      value: safeNext,
      ...(description || existingRow?.description
        ? { description: description || existingRow.description }
        : {}),
      ...(updatedBy ? { updated_by: updatedBy } : {}),
    };
    const { error: upErr } = await sb
      .from("system_config")
      .upsert(upsertRow, { onConflict: "key" });
    if (upErr) {
      return { ok: false, value: null, error: upErr };
    }
    return { ok: true, aborted: false, value: safeNext, result: mutated?.result };
  } finally {
    await releaseSysCfgMutex_(mutex);
  }
}
