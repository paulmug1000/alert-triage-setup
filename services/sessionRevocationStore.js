/**
 * Lightweight bounded L1 & Redis/Supabase-backed JWT revocation and user revocation store.
 * Intentionally avoids heavy SDK imports so both API routes and Next.js SSR can share it.
 */

import { redisClient, ensureRedisConnected, withRedisTimeout } from "./redisClient.js";
import { getSupabaseAdmin, isSupabaseConfigured } from "./supabaseClient.js";

const MAX_L1_REVOKED_JTIS = 5000;
const MAX_L1_USER_REVOKED_AT = 2000;
const REVOKED_USER_MAX_AGE_SECS = 8 * 86400;
const SYSTEM_CONFIG_REVOCATIONS_KEY = "user_session_revocations";

const _l1RevokedJtis = globalThis.__PULSE_L1_REVOKED_JTIS__ || new Map();
if (!globalThis.__PULSE_L1_REVOKED_JTIS__) {
  globalThis.__PULSE_L1_REVOKED_JTIS__ = _l1RevokedJtis;
}

const _l1UserRevokedAt = globalThis.__PULSE_L1_USER_REVOKED_AT__ || new Map();
if (!globalThis.__PULSE_L1_USER_REVOKED_AT__) {
  globalThis.__PULSE_L1_USER_REVOKED_AT__ = _l1UserRevokedAt;
}

let _dbRevocationsCache = null;
let _dbRevocationsCachedAt = 0;
const DB_REVOCATIONS_CACHE_MS = 15000;

function setBoundedEntry(map, key, value, maxSize) {
  if (!key) return;
  if (map.has(key)) map.delete(key);
  while (map.size >= maxSize) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
  map.set(key, value);
}

/**
 * Records a revoked session JTI in process-local L1 memory synchronously.
 */
export function recordRevokedJtiLocal(jti, ttlSecs = 7 * 86400) {
  if (!jti) return;
  const expiresAt = Date.now() + Math.max(60, Number(ttlSecs) || 60) * 1000;
  setBoundedEntry(_l1RevokedJtis, String(jti), expiresAt, MAX_L1_REVOKED_JTIS);
}

/**
 * Checks process-local L1 cache for a revoked JTI.
 */
export function isRevokedJtiLocal(jti) {
  if (!jti) return false;
  const key = String(jti);
  const exp = _l1RevokedJtis.get(key);
  if (!exp) return false;
  if (Date.now() >= exp) {
    _l1RevokedJtis.delete(key);
    return false;
  }
  return true;
}

/**
 * Records a per-user session revocation timestamp in L1 memory and persists to
 * Supabase system_config as a durable backup alongside Redis.
 */
export async function recordUserRevokedAt(email, revokedAtSec = Math.floor(Date.now() / 1000)) {
  const norm = String(email || "").toLowerCase().trim();
  if (!norm) return;
  const ts = Math.max(1, Math.trunc(Number(revokedAtSec) || Math.floor(Date.now() / 1000)));
  setBoundedEntry(_l1UserRevokedAt, norm, ts, MAX_L1_USER_REVOKED_AT);
  if (_dbRevocationsCache && typeof _dbRevocationsCache === "object") {
    _dbRevocationsCache[norm] = ts;
  }

  try {
    await ensureRedisConnected(400).catch(() => false);
    if (redisClient?.isOpen) {
      await redisClient
        .set(`pma:user_revoked_at:${norm}`, String(ts), { EX: 7 * 86400 })
        .catch(() => { });
    }
  } catch { }

  if (isSupabaseConfigured()) {
    try {
      const sb = getSupabaseAdmin();
      if (sb) {
        const { data: existingRow } = await sb
          .from("system_config")
          .select("value")
          .eq("key", SYSTEM_CONFIG_REVOCATIONS_KEY)
          .maybeSingle();
        const cutoff = ts - REVOKED_USER_MAX_AGE_SECS;
        const nextMap = {};
        const prevMap = existingRow?.value && typeof existingRow.value === "object" ? existingRow.value : {};
        for (const [k, v] of Object.entries(prevMap)) {
          if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
          const num = Number(v);
          if (Number.isFinite(num) && num >= cutoff) nextMap[k] = num;
        }
        nextMap[norm] = ts;
        const { error: upRevErr } = await sb
          .from("system_config")
          .upsert({ key: SYSTEM_CONFIG_REVOCATIONS_KEY, value: nextMap }, { onConflict: "key" });
        if (upRevErr) {
          console.warn("[sessionRevocationStore] Failed persisting revocation map:", upRevErr.message);
        } else {
          _dbRevocationsCache = nextMap;
          _dbRevocationsCachedAt = Date.now();
        }
      }
    } catch { }
  }
}

async function getDbUserRevokedAt(normEmail) {
  if (!normEmail || !isSupabaseConfigured()) return 0;
  const now = Date.now();
  if (_dbRevocationsCache && now - _dbRevocationsCachedAt < DB_REVOCATIONS_CACHE_MS) {
    return Number(_dbRevocationsCache[normEmail] || 0);
  }
  try {
    const sb = getSupabaseAdmin();
    if (!sb) return 0;
    const { data } = await sb
      .from("system_config")
      .select("value")
      .eq("key", SYSTEM_CONFIG_REVOCATIONS_KEY)
      .maybeSingle();
    _dbRevocationsCache = data?.value && typeof data.value === "object" ? data.value : {};
    _dbRevocationsCachedAt = now;
    return Number(_dbRevocationsCache[normEmail] || 0);
  } catch {
    return 0;
  }
}

/**
 * Resolves the latest per-user session revocation timestamp across L1 memory, Redis,
 * and durable Supabase system_config fallback.
 */
export async function getEffectiveUserRevokedAt(email) {
  const norm = String(email || "").toLowerCase().trim();
  if (!norm) return 0;
  let latest = Number(_l1UserRevokedAt.get(norm) || 0);

  let redisChecked = false;
  try {
    await ensureRedisConnected(400).catch(() => false);
    if (redisClient?.isOpen) {
      const redisRaw = await withRedisTimeout(
        () => redisClient.get(`pma:user_revoked_at:${norm}`),
        1500,
        "session_revoked_at"
      ).catch(() => null);
      redisChecked = true;
      const redisTs = Number(redisRaw || 0);
      if (Number.isFinite(redisTs) && redisTs > latest) {
        latest = redisTs;
        setBoundedEntry(_l1UserRevokedAt, norm, latest, MAX_L1_USER_REVOKED_AT);
      }
    }
  } catch { }

  if (latest === 0 || !redisChecked) {
    const dbTs = await getDbUserRevokedAt(norm);
    if (Number.isFinite(dbTs) && dbTs > latest) {
      latest = dbTs;
      setBoundedEntry(_l1UserRevokedAt, norm, latest, MAX_L1_USER_REVOKED_AT);
    }
  }

  return latest;
}

export function _clearSessionRevocationL1ForTest() {
  _l1RevokedJtis.clear();
  _l1UserRevokedAt.clear();
  _dbRevocationsCache = null;
  _dbRevocationsCachedAt = 0;
}
