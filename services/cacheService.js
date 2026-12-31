/**
 * ============================================================================
 * PULSE IN-MEMORY L1 CACHE SERVICE
 * ============================================================================
 * Ultra-fast in-memory cache for API responses and sheet metadata.
 * Reduces latency on repeated queries and client switching from ~2-5s to <1ms.
 * Designed to work seamlessly in standalone dev and as an L1 layer in production.
 * ============================================================================
 */

import { safeCloneCacheValue } from "../utils/boundedLruMap.js";

/**
 * Linear-time glob matcher supporting `*` wildcards without RegExp backtracking (ReDoS-safe).
 * @param {string} text
 * @param {string} pattern
 * @returns {boolean}
 */
export function matchesWildcardPattern_(text, pattern) {
  const s = String(text ?? "");
  const p = String(pattern ?? "");
  let si = 0;
  let pi = 0;
  let starIdx = -1;
  let matchIdx = 0;
  while (si < s.length) {
    if (pi < p.length && p[pi] === s[si]) {
      si++;
      pi++;
    } else if (pi < p.length && p[pi] === "*") {
      starIdx = pi;
      matchIdx = si;
      pi++;
    } else if (starIdx !== -1) {
      pi = starIdx + 1;
      matchIdx++;
      si = matchIdx;
    } else {
      return false;
    }
  }
  while (pi < p.length && p[pi] === "*") pi++;
  return pi === p.length;
}

export class MemoryCache {
  constructor(defaultTtlSeconds = 60, maxEntries = 250) {
    this.defaultTtlSeconds = defaultTtlSeconds;
    this.maxEntries = Math.max(10, Math.trunc(Number(maxEntries) || 250));
    this._writesSinceSweep = 0;
    this.cache = new Map();
  }

  _sweepExpired(now = Date.now()) {
    for (const [k, entry] of this.cache) {
      if (!entry || now > entry.expiry) {
        this.cache.delete(k);
      }
    }
  }

  get(key) {
    const entry = this.getWithMeta(key);
    return entry ? entry.value : null;
  }

  getWithMeta(key) {
    if (!key) return null;
    const entry = this.cache.get(key);
    if (!entry) return null;

    if (Date.now() > entry.expiry) {
      this.cache.delete(key);
      return null;
    }
    // Promote hit to most-recently-used tail
    this.cache.delete(key);
    this.cache.set(key, entry);
    return {
      value: safeCloneCacheValue(entry.value),
      storedAt: entry.storedAt || 0,
      expiry: entry.expiry,
    };
  }

  set(key, value, ttlSeconds = this.defaultTtlSeconds, minStoredAt = 0) {
    if (!key) return;
    const now = Date.now();
    if (this.cache.has(key)) {
      this.cache.delete(key);
    }
    this._writesSinceSweep += 1;
    if (this._writesSinceSweep >= 32 || this.cache.size >= this.maxEntries) {
      this._writesSinceSweep = 0;
      this._sweepExpired(now);
    }
    while (this.cache.size >= this.maxEntries) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey === undefined) break;
      this.cache.delete(oldestKey);
    }
    const storedAt = minStoredAt > 0 ? Math.max(now, minStoredAt + 1) : now;
    this.cache.set(key, {
      value: safeCloneCacheValue(value),
      storedAt,
      expiry: now + Math.max(1, ttlSeconds) * 1000,
    });
  }

  del(keyOrPattern) {
    if (!keyOrPattern) return;
    if (keyOrPattern.includes("*")) {
      for (const k of this.cache.keys()) {
        if (matchesWildcardPattern_(k, keyOrPattern)) {
          this.cache.delete(k);
        }
      }
    } else {
      this.cache.delete(keyOrPattern);
    }
  }

  clear() {
    this.cache.clear();
  }

  size() {
    return this.cache.size;
  }
}

// Global singleton to persist across Next.js API route re-invocations in local dev
export const memoryCache = global._pulseMemoryCache || new MemoryCache(60);

if (!global._pulseMemoryCache) {
  global._pulseMemoryCache = memoryCache;
}

import zlib from "node:zlib";
import { promisify } from "node:util";
import { waitUntil } from "@vercel/functions";
import { redisClient, ensureRedisConnected, scanRedisKeys } from "./redisClient.js";
import { unwrapSheetId, isUuidString } from "./sheetTokenService.js";
import { getSupabaseAdmin, isSupabaseConfigured } from "./supabaseClient.js";

const gzipAsync = promisify(zlib.gzip);
const gunzipAsync = promisify(zlib.gunzip);
const REDIS_GZIP_PREFIX = "gz64:";
const REDIS_GZIP_MIN_BYTES = 16384;
const REDIS_GUNZIP_MAX_BYTES = 32 * 1024 * 1024;

/**
 * Encodes a JS value for Redis storage, transparently gzip-compressing payloads >= 16 KB.
 */
export async function encodeRedisPayload(value) {
  const json = JSON.stringify(value);
  if (json.length < REDIS_GZIP_MIN_BYTES) {
    return json;
  }
  const compressed = await gzipAsync(Buffer.from(json, "utf8"), { level: 1 });
  return `${REDIS_GZIP_PREFIX}${compressed.toString("base64")}`;
}

/**
 * Decodes a Redis string payload written by `encodeRedisPayload` or legacy plain JSON.
 */
export async function decodeRedisPayload(rawStr) {
  if (typeof rawStr !== "string" || !rawStr) return null;
  if (rawStr.startsWith(REDIS_GZIP_PREFIX)) {
    const buf = await gunzipAsync(Buffer.from(rawStr.slice(REDIS_GZIP_PREFIX.length), "base64"), {
      maxOutputLength: REDIS_GUNZIP_MAX_BYTES,
    });
    return JSON.parse(buf.toString("utf8"));
  }
  return JSON.parse(rawStr);
}

const CACHE_IDX_PREFIX = "pulse:cache_idx:";
const CACHE_INV_TS_PREFIX = "pulse:cache_inv_ts:";
const CACHE_KEY_INV_TS_PREFIX = "pulse:key_inv_ts:";
const _localInvTsByTarget = new Map();
const _localInvTsByKey = new Map();

function recordLocalInvTs_(map, key, tsMs) {
  if (!key) return;
  const prev = map.get(key) || 0;
  const next = Math.max(prev, tsMs);
  map.set(key, next);
  if (map.size > 500) {
    const oldestKey = map.keys().next().value;
    if (oldestKey !== undefined) map.delete(oldestKey);
  }
}

const CACHE_KEY_INV_TS_TTL_SECS = 3600;
const BG_BRIDGE_REFRESH_COOLDOWN_MS = 5000;
const _inFlightInvTsProbes = new Map();
const _lastBgBridgeRefreshByTarget = new Map();

function readLocalInvTs_(cleanTargetSheetId, cacheKey = null) {
  let invTs = 0;
  if (cleanTargetSheetId) {
    invTs = Math.max(invTs, _localInvTsByTarget.get(cleanTargetSheetId) || 0);
  }
  if (cacheKey) {
    invTs = Math.max(invTs, _localInvTsByKey.get(cacheKey) || 0);
  }
  return invTs;
}

async function readRemoteTargetInvTsCoalesced_(cleanTargetSheetId) {
  if (!cleanTargetSheetId || !redisClient?.isOpen) return 0;
  const inflight = _inFlightInvTsProbes.get(cleanTargetSheetId);
  if (inflight) return inflight;
  const p = redisClient
    .get(`${CACHE_INV_TS_PREFIX}${cleanTargetSheetId}`)
    .then((raw) => Number(raw) || 0)
    .catch(() => 0)
    .finally(() => {
      if (_inFlightInvTsProbes.get(cleanTargetSheetId) === p) {
        _inFlightInvTsProbes.delete(cleanTargetSheetId);
      }
    });
  _inFlightInvTsProbes.set(cleanTargetSheetId, p);
  return p;
}

async function readEffectiveInvTs_(cleanTargetSheetId, cacheKey = null) {
  let invTs = readLocalInvTs_(cleanTargetSheetId, cacheKey);
  if (redisClient?.isOpen) {
    const redisKeys = [];
    if (cleanTargetSheetId) redisKeys.push(`${CACHE_INV_TS_PREFIX}${cleanTargetSheetId}`);
    if (cacheKey) redisKeys.push(`${CACHE_KEY_INV_TS_PREFIX}${cacheKey}`);
    if (redisKeys.length === 1) {
      const parsedTs = cleanTargetSheetId
        ? await readRemoteTargetInvTsCoalesced_(cleanTargetSheetId)
        : Number(await redisClient.get(redisKeys[0]).catch(() => null)) || 0;
      if (parsedTs > invTs) invTs = parsedTs;
    } else if (redisKeys.length > 1) {
      const raws = await redisClient.mGet(redisKeys).catch(() => []);
      for (const r of Array.isArray(raws) ? raws : []) {
        const parsedTs = Number(r) || 0;
        if (parsedTs > invTs) invTs = parsedTs;
      }
    }
  }
  return invTs;
}

export async function readEffectiveCacheKeyInvalidationTs(cleanTargetSheetId, cacheKey = null) {
  return readEffectiveInvTs_(cleanTargetSheetId, cacheKey);
}

function extractSheetIdFromCacheKey_(key) {
  const s = String(key || "");
  if (s.startsWith("pulse:view_data:")) {
    const rest = s.slice("pulse:view_data:".length);
    const sep = rest.indexOf(":");
    return sep >= 0 ? rest.slice(0, sep) : rest;
  }
  if (s.startsWith("pulse:portal:keydata:")) {
    const rest = s.slice("pulse:portal:keydata:".length);
    const sep = rest.indexOf(":");
    return sep >= 0 ? rest.slice(0, sep) : rest;
  }
  if (s.startsWith("pulse:portal:")) {
    const parts = s.split(":");
    return parts[3] || null;
  }
  if (s.startsWith("pulse:pma:")) {
    const parts = s.split(":");
    return parts[3] || null;
  }
  if (s.startsWith("pma_expenses_budget_")) return s.slice("pma_expenses_budget_".length);
  if (s.startsWith("pma_expenses_")) return s.slice("pma_expenses_".length);
  if (s.startsWith("pma_nbtofind_")) return s.slice("pma_nbtofind_".length);
  if (s.startsWith("pma_vat_")) return s.slice("pma_vat_".length);
  if (s.startsWith("pma_cash_")) return s.slice("pma_cash_".length);
  if (s.startsWith("portal_cash_")) return s.slice("portal_cash_".length);
  if (s.startsWith("salaries_data:")) return s.slice("salaries_data:".length);
  return null;
}

function trackRedisKeyForClient_(cacheKey) {
  try {
    if (!redisClient?.isOpen) return;
    const rawId = extractSheetIdFromCacheKey_(cacheKey);
    const id = rawId ? unwrapSheetId(rawId) || rawId : null;
    if (!id) return;
    const idxKey = `${CACHE_IDX_PREFIX}${id}`;
    redisClient.sAdd(idxKey, cacheKey).catch(() => { });
    redisClient.expire(idxKey, 90000).catch(() => { });
  } catch { }
}

/**
 * Registers a dynamic Redis cache key in the client's per-client index set (`pulse:cache_idx:<sheetId>`)
 * so targeted invalidation clears it without scanning Redis keys.
 */
export async function trackRedisKeyForClient(cacheKey) {
  trackRedisKeyForClient_(cacheKey);
}

export const REDIS_CLIENTS_REGISTRY_KEY = "pma:control_plane:clients_registry";

/**
 * Deletes known all-clients, portal all-clients, and control-plane clients-registry Redis keys without running SCAN.
 */
export async function invalidateAllClientsRedisKeys(extraAcIds = []) {
  const nowMs = Date.now();
  memoryCache.del(REDIS_CLIENTS_REGISTRY_KEY);
  recordLocalInvTs_(_localInvTsByKey, REDIS_CLIENTS_REGISTRY_KEY, nowMs);
  const defaultAc = process.env.AUTOMATION_COMMANDER_SHEET_ID || "12B2zv_2GVqFvjCECIPTF-CMzSwTAD3dZU-R5INy0X9M";
  const acIds = new Set([defaultAc, process.env.AUTOMATION_COMMANDER_SHEET_ID, ...extraAcIds].filter(Boolean));
  const keys = [REDIS_CLIENTS_REGISTRY_KEY];
  for (const id of acIds) {
    const allKey = `pulse:all_clients:${id}`;
    const portalKey = `pulse:portal:allClients:${id}`;
    keys.push(allKey, portalKey);
    memoryCache.del(allKey);
    memoryCache.del(portalKey);
  }
  for (const k of keys) recordLocalInvTs_(_localInvTsByKey, k, nowMs);
  try {
    if (!redisClient?.isOpen) await ensureRedisConnected(500).catch(() => { });
    if (!redisClient?.isOpen) return;
    if (keys.length > 0) {
      await Promise.all([
        redisClient.del(keys),
        ...keys.map((k) =>
          redisClient.set(`${CACHE_KEY_INV_TS_PREFIX}${k}`, String(nowMs), { EX: 180 }).catch(() => { })
        ),
      ]);
    }
  } catch (err) {
    console.warn("[invalidateAllClientsRedisKeys] Redis delete error:", err?.message);
  }
}

/**
 * Get item from 2-tier cache: checks L1 in-memory first (<1ms), then L2 Redis (~3-5ms).
 * Validates L1 freshness against cross-instance Redis invalidation epochs when Redis is open.
 */
export async function get2TierCache(key) {
  if (!key) return null;
  const rawTargetId = extractSheetIdFromCacheKey_(key);
  const cleanTargetId = rawTargetId ? unwrapSheetId(rawTargetId) || rawTargetId : null;
  // 1. Try L1 Memory Cache (verified against local & cross-instance invalidation timestamps)
  const memEntry = memoryCache.getWithMeta(key);
  if (memEntry && memEntry.value !== null && memEntry.value !== undefined) {
    let l1Valid = true;
    const localTs = Math.max(
      _localInvTsByKey.get(key) || 0,
      cleanTargetId ? _localInvTsByTarget.get(cleanTargetId) || 0 : 0
    );
    if (localTs > 0 && (memEntry.storedAt || 0) <= localTs) {
      memoryCache.del(key);
      l1Valid = false;
    } else if (redisClient?.isOpen) {
      try {
        const remoteTs = await readEffectiveInvTs_(cleanTargetId, key);
        if (remoteTs > 0 && (memEntry.storedAt || 0) <= remoteTs) {
          memoryCache.del(key);
          l1Valid = false;
        }
      } catch { }
    }
    if (l1Valid) {
      return memEntry.value;
    }
  }
  // 2. Try L2 Redis Cache
  try {
    if (!redisClient?.isOpen) {
      await ensureRedisConnected(500);
    }
    if (redisClient?.isOpen) {
      const redisVal = await redisClient.get(key);
      if (redisVal) {
        const parsed = await decodeRedisPayload(redisVal);
        if (parsed !== null && parsed !== undefined) {
          memoryCache.set(key, parsed, 60);
          return parsed;
        }
      }
    }
  } catch (err) {
    console.warn(`[get2TierCache] Redis error for key ${key}:`, err?.message);
  }
  return null;
}

/**
 * Set item in both L1 memory cache and L2 Redis cache (non-blocking Redis write).
 */
export async function set2TierCache(key, value, ttlSeconds = 60) {
  if (!key || value === undefined) return;
  const ttl = Math.max(1, ttlSeconds);
  memoryCache.set(key, value, ttl);
  try {
    if (redisClient?.isOpen) {
      encodeRedisPayload(value)
        .then((encoded) => redisClient.set(key, encoded, { EX: ttl }))
        .then(() => trackRedisKeyForClient_(key))
        .catch((err) => console.warn(`[set2TierCache] Redis error for key ${key}:`, err?.message));
    }
  } catch (err) {
    console.warn(`[set2TierCache] Redis error for key ${key}:`, err?.message);
  }
}

/**
 * Delete key or wildcard pattern from both L1 memory cache and L2 Redis cache.
 */
export async function del2TierCache(keyOrPattern) {
  if (!keyOrPattern) return;
  const nowMs = Date.now();
  memoryCache.del(keyOrPattern);
  if (!keyOrPattern.includes("*")) {
    recordLocalInvTs_(_localInvTsByKey, keyOrPattern, nowMs);
  }
  try {
    if (!redisClient?.isOpen) await ensureRedisConnected(500).catch(() => { });
    if (redisClient?.isOpen) {
      if (keyOrPattern.includes("*")) {
        const keys = await scanRedisKeys(keyOrPattern);
        if (keys && keys.length > 0) {
          for (const k of keys) recordLocalInvTs_(_localInvTsByKey, k, nowMs);
          await Promise.all([
            redisClient.del(keys),
            ...keys.map((k) =>
              redisClient.set(`${CACHE_KEY_INV_TS_PREFIX}${k}`, String(nowMs), { EX: CACHE_KEY_INV_TS_TTL_SECS }).catch(() => { })
            ),
          ]);
        }
      } else {
        await Promise.all([
          redisClient.del(keyOrPattern),
          redisClient.set(`${CACHE_KEY_INV_TS_PREFIX}${keyOrPattern}`, String(nowMs), { EX: CACHE_KEY_INV_TS_TTL_SECS }).catch(() => { }),
        ]);
      }
    }
  } catch (err) {
    console.warn(`[del2TierCache] Redis delete error for ${keyOrPattern}:`, err?.message);
  }
}

const _inFlightSwrKeys = new Set();

/**
 * Two-stage cache resolver for Portal & Dashboard endpoints:
 * - L1 Memory Cache: 60s fresh window (<1ms)
 * - L2 Redis Cache: 15m retention (<15ms) with background Stale-While-Revalidate after 60s
 * - Auto-Refresh Coalescing: deduplicates multi-user/multi-tab 60s background polls within a 45s window
 */
export async function resolvePortalCache({
  cacheKey,
  bypassCache = false,
  isAutoRefresh = false,
  isReadOnly = false,
  minBypassAgeMs: customMinBypassAgeMs = 0,
  l1TtlSecs = 60,
  redisTtlSecs = 1800,
  isValidPayload = null,
  fetchFreshFn,
}) {
  const rawTargetSheetId = extractSheetIdFromCacheKey_(cacheKey);
  const cleanTargetSheetId = rawTargetSheetId ? unwrapSheetId(rawTargetSheetId) || rawTargetSheetId : null;
  let observedInvTs = 0;

  const checkValid = (val) => {
    if (!val || typeof val !== "object") return false;
    return typeof isValidPayload === "function" ? isValidPayload(val) : true;
  };

  const saveToCaches = async (data, fetchStartMs = Date.now(), preInvTs = 0) => {
    if (!data || data._skipCache) return;
    if (cleanTargetSheetId || cacheKey) {
      try {
        const postInvTs = await readEffectiveInvTs_(cleanTargetSheetId, cacheKey);
        if (postInvTs > preInvTs || (preInvTs === 0 && postInvTs > 0 && postInvTs >= fetchStartMs)) {
          return;
        }
      } catch { }
    }
    if (typeof data === "object" && !data._cachedAt) {
      data._cachedAt = new Date().toISOString();
    }
    memoryCache.set(cacheKey, data, l1TtlSecs, Math.max(observedInvTs, preInvTs));
    try {
      if (redisClient?.isOpen) {
        const encoded = await encodeRedisPayload(data);
        await redisClient.set(cacheKey, encoded, { EX: redisTtlSecs });
        trackRedisKeyForClient_(cacheKey);
      }
    } catch (err) {
      console.warn(`[resolvePortalCache] Redis write warning for ${cacheKey}:`, err?.message);
    }
  };

  const triggerBridgeRefresh_ = ({ background = true } = {}) => {
    if (!rawTargetSheetId) return Promise.resolve();
    return (async () => {
      try {
        const { resolveSupabaseSheetContext } = await import("./masterEngineService.js");
        const sbCtx = await resolveSupabaseSheetContext({ spreadsheetId: rawTargetSheetId });
        if (sbCtx?.sheetRole === "client" && sbCtx?.clientMode === "supabase" && sbCtx?.sheetBridgeMode === "live") {
          const { ensureClientSheetBridgeFreshOnRead } = await import("./clientSheetBridgeService.js");
          await ensureClientSheetBridgeFreshOnRead(sbCtx, { background });
        }
      } catch (bridgeErr) {
        console.warn(`[resolvePortalCache] Bridge read check warning for ${cacheKey}:`, bridgeErr?.message);
      }
    })();
  };

  // 1. Check L1 Memory Cache first (before resolveSupabaseSheetContext) when not bypassing,
  // checking local invalidation epochs synchronously before coalescing remote Redis probes.
  if (!bypassCache) {
    const memEntry = memoryCache.getWithMeta(cacheKey);
    if (memEntry && checkValid(memEntry.value)) {
      let l1StillValid = true;
      const localInvTs = readLocalInvTs_(cleanTargetSheetId, cacheKey);
      if (localInvTs > 0 && (memEntry.storedAt || 0) <= localInvTs) {
        memoryCache.del(cacheKey);
        observedInvTs = localInvTs;
        l1StillValid = false;
      } else if (cleanTargetSheetId) {
        try {
          if (!redisClient?.isOpen) {
            await ensureRedisConnected(250).catch(() => { });
          }
          if (redisClient?.isOpen) {
            observedInvTs = await readRemoteTargetInvTsCoalesced_(cleanTargetSheetId);
            if (observedInvTs > 0 && (memEntry.storedAt || 0) <= observedInvTs) {
              memoryCache.del(cacheKey);
              l1StillValid = false;
            }
          }
        } catch (_) { }
      }
      if (l1StillValid) {
        if (!isAutoRefresh && rawTargetSheetId) {
          const cooldownKey = cleanTargetSheetId || rawTargetSheetId;
          const nowBridgeMs = Date.now();
          const lastBridgeMs = _lastBgBridgeRefreshByTarget.get(cooldownKey) || 0;
          if (nowBridgeMs - lastBridgeMs >= BG_BRIDGE_REFRESH_COOLDOWN_MS) {
            if (_lastBgBridgeRefreshByTarget.size > 500) {
              const oldest = _lastBgBridgeRefreshByTarget.keys().next().value;
              if (oldest !== undefined) _lastBgBridgeRefreshByTarget.delete(oldest);
            }
            _lastBgBridgeRefreshByTarget.set(cooldownKey, nowBridgeMs);
            const bgBridge = triggerBridgeRefresh_({ background: true });
            if (typeof waitUntil === "function") {
              try {
                waitUntil(bgBridge);
              } catch (_) { }
            }
          }
        }
        return {
          data: memEntry.value,
          fromCache: true,
          fromMemory: true,
          cachedAt: memEntry.value._cachedAt || null,
        };
      }
    }
  }

  if (!isAutoRefresh && rawTargetSheetId) {
    await triggerBridgeRefresh_({ background: !bypassCache });
  }

  // 2. Check L2 Redis Cache
  try {
    if (!redisClient?.isOpen) {
      await ensureRedisConnected(500);
    }
    if (redisClient?.isOpen) {
      const currentInvTs = await readEffectiveInvTs_(cleanTargetSheetId, cacheKey).catch(() => observedInvTs);
      if (currentInvTs > observedInvTs) observedInvTs = currentInvTs;
      const cachedRaw = await redisClient.get(cacheKey);
      if (cachedRaw) {
        const parsed = await decodeRedisPayload(cachedRaw);
        if (checkValid(parsed)) {
          const rawCachedAtMs =
            typeof parsed._cachedAt === "string" || typeof parsed._cachedAt === "number"
              ? Date.parse(String(parsed._cachedAt))
              : NaN;
          const hasValidCachedAt = Number.isFinite(rawCachedAtMs) && rawCachedAtMs > 0;

          if (hasValidCachedAt) {
            const ageMs = Math.max(0, Date.now() - rawCachedAtMs);
            if (!bypassCache) {
            if (ageMs <= l1TtlSecs * 1000) {
              const remSecs = Math.max(5, Math.ceil((l1TtlSecs * 1000 - ageMs) / 1000));
              memoryCache.set(cacheKey, parsed, remSecs, observedInvTs);
            } else if (!_inFlightSwrKeys.has(cacheKey)) {
              // Stale-while-revalidate: serve immediately (<15ms) and refresh in background
              _inFlightSwrKeys.add(cacheKey);
              const swrStartMs = Date.now();
              const swrPreInvTs = observedInvTs;
              const bgPromise = Promise.resolve()
                .then(() => fetchFreshFn())
                .then((freshData) => saveToCaches(freshData, swrStartMs, swrPreInvTs))
                .catch((err) => {
                  console.warn(`[resolvePortalCache] Background SWR warning for ${cacheKey}:`, err?.message);
                })
                .finally(() => {
                  _inFlightSwrKeys.delete(cacheKey);
                });

              if (typeof waitUntil === "function") {
                try {
                  waitUntil(bgPromise);
                } catch (_) { }
              }
            }
            return {
              data: parsed,
              fromCache: true,
              fromRedis: true,
              staleRevalidating: ageMs > l1TtlSecs * 1000,
              cachedAt: parsed._cachedAt || null,
            };
          }

          // When bypassCache=true: coalesce if another tab/user already refreshed within the window
          const minBypassAgeMs = Math.max(
            Number(customMinBypassAgeMs) || 0,
            isAutoRefresh ? 120000 : isReadOnly ? 15000 : 0
          );
          if (minBypassAgeMs > 0 && ageMs < minBypassAgeMs) {
            memoryCache.set(cacheKey, parsed, l1TtlSecs, observedInvTs);
            return {
              data: parsed,
              fromCache: true,
              fromRedis: true,
              coalescedRefresh: true,
              cachedAt: parsed._cachedAt || null,
            };
          }
          }
        }
      }
    }
  } catch (cacheErr) {
    console.warn(`[resolvePortalCache] Redis read warning for ${cacheKey}:`, cacheErr?.message);
  }

  // 3. Explicit bypass or cache miss: fetch fresh from data source
  if (bypassCache) {
    memoryCache.del(cacheKey);
  }

  const fetchStartMs = Date.now();
  const preFetchInvTs = Math.max(
    observedInvTs,
    await readEffectiveInvTs_(cleanTargetSheetId, cacheKey).catch(() => observedInvTs)
  );
  const freshData = await fetchFreshFn();
  await saveToCaches(freshData, fetchStartMs, preFetchInvTs);
  return {
    data: freshData,
    fromCache: false,
    cachedAt: freshData?._cachedAt || null,
  };
}

/**
 * Granular PMA & Portal client cache invalidation across L1 memory & L2 Redis
 * using deterministic exact keys + per-client Redis Set index (0 SCAN roundtrips).
 */
const _sheetIdClientMetaCache = new Map();
const SHEET_META_CACHE_TTL_MS = 5 * 60 * 1000;

/**
 * Evicts entries from the in-memory sheet/client metadata lookup cache.
 * Clears all entries when `keys` is omitted or empty; otherwise removes any
 * entry matching a candidate key or whose cached id/name/sheet ID matches.
 */
export function invalidateSheetIdClientMetaCache(keys = null) {
  if (!keys) {
    _sheetIdClientMetaCache.clear();
    return;
  }
  const list = Array.isArray(keys) ? keys : [keys];
  const exactSet = new Set();
  const lowerSet = new Set();
  for (const raw of list) {
    const s = String(raw || "").trim();
    if (!s) continue;
    exactSet.add(s);
    lowerSet.add(s.toLowerCase());
    const unwrapped = unwrapSheetId(s);
    if (unwrapped) {
      exactSet.add(unwrapped);
      lowerSet.add(unwrapped.toLowerCase());
    }
  }
  if (exactSet.size === 0) return;
  for (const k of exactSet) {
    _sheetIdClientMetaCache.delete(k);
  }
  for (const [k, entry] of Array.from(_sheetIdClientMetaCache.entries())) {
    if (!entry) {
      _sheetIdClientMetaCache.delete(k);
      continue;
    }
    const candidates = [k, entry.id, entry.client_sheet_id, entry.master_sheet_id, entry.client_name];
    const matched = candidates.some((c) => {
      if (!c) return false;
      const s = String(c).trim();
      return exactSet.has(s) || lowerSet.has(s.toLowerCase());
    });
    if (matched) {
      _sheetIdClientMetaCache.delete(k);
    }
  }
}

export async function invalidatePmaClientCache(clientSheetId, masterSheetId, scopes = []) {
  const rawClient = clientSheetId
    ? String(clientSheetId).replace(/.*\/d\/([a-zA-Z0-9-_]+).*/, "$1")
    : null;
  const rawMaster = masterSheetId
    ? String(masterSheetId).replace(/.*\/d\/([a-zA-Z0-9-_]+).*/, "$1")
    : null;
  let cleanClientId = rawClient ? unwrapSheetId(rawClient) || rawClient : null;
  let cleanMasterId = rawMaster ? unwrapSheetId(rawMaster) || rawMaster : null;
  let resolvedClientUuid = cleanClientId && isUuidString(cleanClientId) ? cleanClientId : null;
  let resolvedClientName = null;

  if ((cleanClientId || cleanMasterId) && isSupabaseConfigured()) {
    const lookupKey = cleanClientId || `master:${cleanMasterId}`;
    const cachedMeta = _sheetIdClientMetaCache.get(lookupKey);
    if (cachedMeta && Date.now() < cachedMeta.expiresAt) {
      resolvedClientUuid = cachedMeta.id || resolvedClientUuid;
      resolvedClientName = cachedMeta.client_name || resolvedClientName;
      if (cachedMeta.client_sheet_id) cleanClientId = cachedMeta.client_sheet_id;
      if (!cleanMasterId && cachedMeta.master_sheet_id) cleanMasterId = cachedMeta.master_sheet_id;
    } else {
      try {
        const sb = getSupabaseAdmin();
        if (sb) {
          let cRow = null;
          if (resolvedClientUuid) {
            const res = await sb
              .from("clients")
              .select("id, client_name, normalized_key, client_sheet_id, master_sheet_id")
              .eq("id", resolvedClientUuid)
              .maybeSingle();
            cRow = res?.data || null;
          } else if (cleanClientId && cleanClientId.startsWith("sb-client-")) {
            const normKey = cleanClientId.slice("sb-client-".length);
            const res = await sb
              .from("clients")
              .select("id, client_name, normalized_key, client_sheet_id, master_sheet_id")
              .eq("normalized_key", normKey)
              .maybeSingle();
            cRow = res?.data || null;
            if (!cRow) {
              const fb = await sb
                .from("clients")
                .select("id, client_name, normalized_key, client_sheet_id, master_sheet_id")
                .eq("client_sheet_id", cleanClientId)
                .maybeSingle();
              cRow = fb?.data || null;
            }
          } else if (cleanClientId) {
            const res = await sb
              .from("clients")
              .select("id, client_name, normalized_key, client_sheet_id, master_sheet_id")
              .eq("client_sheet_id", cleanClientId)
              .maybeSingle();
            cRow = res?.data || null;
            if (!cRow) {
              const byName = await sb
                .from("clients")
                .select("id, client_name, normalized_key, client_sheet_id, master_sheet_id")
                .ilike("client_name", cleanClientId)
                .maybeSingle();
              cRow = byName?.data || null;
            }
          }
          if (!cRow && cleanMasterId) {
            const byMaster = await sb
              .from("clients")
              .select("id, client_name, normalized_key, client_sheet_id, master_sheet_id")
              .eq("master_sheet_id", cleanMasterId)
              .maybeSingle();
            cRow = byMaster?.data || null;
          }
          if (cRow) {
            if (_sheetIdClientMetaCache.size > 500) {
              const oldest = _sheetIdClientMetaCache.keys().next().value;
              if (oldest !== undefined) _sheetIdClientMetaCache.delete(oldest);
            }
            const synthClientId =
              cRow.client_sheet_id ||
              (cRow.normalized_key || cRow.client_name
                ? `sb-client-${String(cRow.normalized_key || cRow.client_name).trim().toLowerCase().replace(/[^a-z0-9_-]/g, "_")}`
                : null);
            const metaEntry = {
              id: cRow.id || null,
              client_name: cRow.client_name || null,
              client_sheet_id: synthClientId || null,
              master_sheet_id: cRow.master_sheet_id || null,
              expiresAt: Date.now() + SHEET_META_CACHE_TTL_MS,
            };
            if (cleanClientId) _sheetIdClientMetaCache.set(cleanClientId, metaEntry);
            _sheetIdClientMetaCache.set(lookupKey, metaEntry);
            if (cRow.id) _sheetIdClientMetaCache.set(cRow.id, metaEntry);
            if (synthClientId) _sheetIdClientMetaCache.set(synthClientId, metaEntry);
            resolvedClientUuid = cRow.id || resolvedClientUuid;
            resolvedClientName = cRow.client_name || null;
            if (synthClientId) cleanClientId = synthClientId;
            if (!cleanMasterId && cRow.master_sheet_id) cleanMasterId = cRow.master_sheet_id;
          }
        }
      } catch { }
    }
  }

  await import("./metricSeriesService.js")
    .then(({ invalidateClientMetricSeriesCache }) => {
      if (cleanClientId) invalidateClientMetricSeriesCache(cleanClientId);
      if (resolvedClientUuid) invalidateClientMetricSeriesCache(resolvedClientUuid);
      if (resolvedClientName) invalidateClientMetricSeriesCache(resolvedClientName);
    })
    .catch(() => {});

  const l1Patterns = [];
  const exactKeys = new Set();
  const normalizedScopes = Array.isArray(scopes) ? scopes.map((s) => String(s || "").trim()) : [];
  const allScopes = normalizedScopes.length === 0 || normalizedScopes.includes("all");
  const hasAnyScope = (...names) => allScopes || names.some((n) => normalizedScopes.includes(n));

  const addPortalKeys = (id) => {
    exactKeys.add(`pulse:portal:payload:${id}`);
    exactKeys.add(`pulse:portal:performance:${id}`);
    exactKeys.add(`pulse:portal:budget:${id}`);
    exactKeys.add(`pulse:portal:cash:${id}`);
    exactKeys.add(`pulse:portal:leadsource:${id}`);
    exactKeys.add(`pulse:portal:invoices:${id}`);
    exactKeys.add(`pulse:portal:directcosts:${id}`);
    exactKeys.add(`pulse:portal:salaries:${id}`);
    exactKeys.add(`pulse:portal:commissions:${id}:full`);
    exactKeys.add(`pulse:portal:commissions:${id}:totals`);
    exactKeys.add(`pulse:portal:cashweekly:${id}:full`);
    exactKeys.add(`pulse:portal:cashweekly:${id}:senior`);
    exactKeys.add(`pulse:portal:scenarios:${id}`);
    exactKeys.add(`portal_cash_${id}`);
    exactKeys.add(`pulse:portal:keydata:${id}`);
    exactKeys.add(`pulse:portal:key-data:${id}`);
    for (const kt of ["all", "jobs", "confirmed", "pipeline", "outgoings", "salaries", "nbtofind", "overview", "budget"]) {
      exactKeys.add(`pulse:portal:keydata:${id}:${kt}`);
      exactKeys.add(`pulse:portal:key-data:${id}:${kt}`);
    }
  };

  const addViewKeys = (id) => {
    for (const tab of ["dashboard", "cash", "contractors", "outgoings", "budget", "fy", "salaries", "nbtofind"]) {
      exactKeys.add(`pulse:view_data:${id}:${tab}`);
    }
  };

  const STAGE1_MODES = ["pure_entity", "legacy_grid"];
  const addJobsExactKeys = (id) => {
    for (const tab of ["All", "Confirmed", "Pipeline"]) {
      exactKeys.add(`pulse:pma:jobs:${id}:${tab}`);
      for (const m of STAGE1_MODES) {
        exactKeys.add(`pulse:pma:jobs:${id}:${m}:${tab}`);
      }
    }
  };
  const addInvoiceJobsExactKeys = (id) => {
    for (const view of ["all", "active"]) {
      exactKeys.add(`pulse:pma:invoice_jobs:${id}:${view}`);
      for (const m of STAGE1_MODES) {
        exactKeys.add(`pulse:pma:invoice_jobs:${id}:${m}:${view}`);
      }
    }
  };
  const addDirectCostsJobsExactKeys = (id) => {
    for (const view of ["all", "active"]) {
      exactKeys.add(`pulse:pma:direct_costs_jobs:${id}:${view}`);
      for (const m of STAGE1_MODES) {
        exactKeys.add(`pulse:pma:direct_costs_jobs:${id}:${m}:${view}`);
      }
    }
  };

  if (resolvedClientName && hasAnyScope("settings", "commissions", "setup", "views", "outgoings", "salaries", "jobs", "mgmtRep")) {
    const nameKeyLower = String(resolvedClientName).trim().toLowerCase();
    const normClientName = nameKeyLower.replace(/[^a-z0-9_-]/g, "_");
    for (const nk of new Set([nameKeyLower, normClientName].filter(Boolean))) {
      exactKeys.add(`pulse:client_settings:${nk}`);
      exactKeys.add(`pulse:client_settings_crm:${nk}`);
      l1Patterns.push(`pulse:client_settings:${nk}`, `pulse:client_settings_crm:${nk}`);
    }
  }
  if (!cleanClientId && resolvedClientUuid) {
    cleanClientId = resolvedClientUuid;
  }

  if (cleanClientId) {
    l1Patterns.push(
      `pulse:pma:shared_jobs_raw:${cleanClientId}*`,
      `pulse:pma:shared_jobs_keyinfo:${cleanClientId}*`,
      `pulse:pma:invoice_detail:${cleanClientId}*`
    );
    exactKeys.add(`pulse:pma:shared_jobs_raw:${cleanClientId}`);
    exactKeys.add(`pulse:pma:shared_jobs_keyinfo:${cleanClientId}`);

    if (hasAnyScope("jobs")) {
      l1Patterns.push(
        `pulse:pma:jobs:${cleanClientId}*`,
        `pulse:pma:invoice_jobs:${cleanClientId}*`,
        `pulse:pma:direct_costs_jobs:${cleanClientId}*`,
        `pulse:portal:*:${cleanClientId}*`,
        `pulse:portal:budget:${cleanClientId}*`,
        `pulse:view_data:${cleanClientId}:*`,
        `pma_nbtofind_${cleanClientId}*`,
        `pma_vat_${cleanClientId}*`
      );
      addJobsExactKeys(cleanClientId);
      addInvoiceJobsExactKeys(cleanClientId);
      addDirectCostsJobsExactKeys(cleanClientId);
      exactKeys.add(`pma_nbtofind_${cleanClientId}`);
      exactKeys.add(`pma_vat_${cleanClientId}`);
      addPortalKeys(cleanClientId);
      if (resolvedClientUuid && resolvedClientUuid !== cleanClientId) {
        addPortalKeys(resolvedClientUuid);
      }
      addViewKeys(cleanClientId);
    }
    if (hasAnyScope("invoices")) {
      l1Patterns.push(
        `pulse:pma:invoice_jobs:${cleanClientId}*`,
        `pulse:pma:jobs:${cleanClientId}*`,
        `pulse:portal:invoices:${cleanClientId}*`,
        `pulse:portal:directcosts:${cleanClientId}*`,
        `pulse:portal:keydata:${cleanClientId}*`,
        `pulse:portal:key-data:${cleanClientId}*`,
        `pulse:portal:payload:${cleanClientId}*`,
        `pulse:portal:performance:${cleanClientId}*`,
        `pulse:portal:budget:${cleanClientId}*`,
        `pma_vat_${cleanClientId}*`
      );
      addInvoiceJobsExactKeys(cleanClientId);
      addJobsExactKeys(cleanClientId);
      exactKeys.add(`pma_vat_${cleanClientId}`);
      addPortalKeys(cleanClientId);
      if (resolvedClientUuid && resolvedClientUuid !== cleanClientId) {
        addPortalKeys(resolvedClientUuid);
      }
    }
    if (hasAnyScope("outgoings", "expenses", "salaries", "commissions", "budget", "nbtofind", "setup", "dashboard", "performance", "mgmtRep")) {
      l1Patterns.push(
        `pulse:pma:outgoings:${cleanClientId}*`,
        `pulse:pma:direct_costs_jobs:${cleanClientId}*`,
        `pulse:pma:jobs:${cleanClientId}*`,
        `pulse:portal:directcosts:${cleanClientId}*`,
        `pulse:portal:salaries:${cleanClientId}*`,
        `pulse:portal:commissions:${cleanClientId}*`,
        `pulse:portal:keydata:${cleanClientId}*`,
        `pulse:portal:key-data:${cleanClientId}*`,
        `pulse:portal:payload:${cleanClientId}*`,
        `pulse:portal:performance:${cleanClientId}*`,
        `pulse:portal:budget:${cleanClientId}*`,
        `pulse:view_data:${cleanClientId}:*`,
        `pma_expenses_budget_${cleanClientId}*`,
        `pma_expenses_${cleanClientId}*`,
        `pma_nbtofind_${cleanClientId}*`,
        `pma_vat_${cleanClientId}*`,
        `salaries_data:${cleanClientId}*`
      );
      if (resolvedClientUuid && resolvedClientUuid !== cleanClientId) {
        l1Patterns.push(
          `pulse:portal:commissions:${resolvedClientUuid}*`,
          `pulse:portal:scenarios:${resolvedClientUuid}*`
        );
      }
      exactKeys.add(`pulse:pma:outgoings:${cleanClientId}`);
      addDirectCostsJobsExactKeys(cleanClientId);
      addJobsExactKeys(cleanClientId);
      exactKeys.add(`pma_expenses_budget_${cleanClientId}`);
      exactKeys.add(`pma_expenses_${cleanClientId}`);
      exactKeys.add(`pma_nbtofind_${cleanClientId}`);
      exactKeys.add(`pma_vat_${cleanClientId}`);
      exactKeys.add(`salaries_data:${cleanClientId}`);
      addPortalKeys(cleanClientId);
      if (resolvedClientUuid && resolvedClientUuid !== cleanClientId) {
        addPortalKeys(resolvedClientUuid);
      }
      addViewKeys(cleanClientId);
    }
    if (hasAnyScope("retainers")) {
      l1Patterns.push(
        `pulse:pma:retainer_jobs:${cleanClientId}*`,
        `pulse:pma:jobs:${cleanClientId}*`,
        `pulse:pma:invoice_jobs:${cleanClientId}*`,
        `pulse:portal:invoices:${cleanClientId}*`,
        `pulse:portal:directcosts:${cleanClientId}*`,
        `pulse:portal:keydata:${cleanClientId}*`,
        `pulse:portal:key-data:${cleanClientId}*`,
        `pulse:portal:payload:${cleanClientId}*`,
        `pulse:portal:performance:${cleanClientId}*`,
        `pulse:portal:budget:${cleanClientId}*`,
        `pma_vat_${cleanClientId}*`
      );
      exactKeys.add(`pulse:pma:retainer_jobs:${cleanClientId}`);
      addJobsExactKeys(cleanClientId);
      addInvoiceJobsExactKeys(cleanClientId);
      exactKeys.add(`pma_vat_${cleanClientId}`);
      addPortalKeys(cleanClientId);
      if (resolvedClientUuid && resolvedClientUuid !== cleanClientId) {
        addPortalKeys(resolvedClientUuid);
      }
    }
    if (hasAnyScope("views")) {
      l1Patterns.push(
        `pulse:view_data:${cleanClientId}:*`,
        `pulse:portal:*:${cleanClientId}*`,
        `pulse:portal:budget:${cleanClientId}*`,
        `pma_expenses_budget_${cleanClientId}*`,
        `pma_expenses_${cleanClientId}*`,
        `pma_nbtofind_${cleanClientId}*`,
        `pma_vat_${cleanClientId}*`,
        `salaries_data:${cleanClientId}*`
      );
      if (resolvedClientUuid && resolvedClientUuid !== cleanClientId) {
        l1Patterns.push(
          `pulse:portal:commissions:${resolvedClientUuid}*`,
          `pulse:portal:scenarios:${resolvedClientUuid}*`
        );
      }
      exactKeys.add(`pma_expenses_budget_${cleanClientId}`);
      exactKeys.add(`pma_expenses_${cleanClientId}`);
      exactKeys.add(`pma_nbtofind_${cleanClientId}`);
      exactKeys.add(`pma_vat_${cleanClientId}`);
      exactKeys.add(`salaries_data:${cleanClientId}`);
      addViewKeys(cleanClientId);
      addPortalKeys(cleanClientId);
      if (resolvedClientUuid && resolvedClientUuid !== cleanClientId) {
        addPortalKeys(resolvedClientUuid);
      }
    }
    if (hasAnyScope("vat", "taxes")) {
      l1Patterns.push(
        `pma_vat_${cleanClientId}*`,
        `pma_cash_${cleanClientId}*`,
        `portal_cash_${cleanClientId}*`,
        `pulse:portal:cash:${cleanClientId}*`,
        `pulse:portal:payload:${cleanClientId}*`,
        `pulse:portal:keydata:${cleanClientId}*`,
        `pulse:view_data:${cleanClientId}:cash*`
      );
      exactKeys.add(`pma_vat_${cleanClientId}`);
      exactKeys.add(`pma_cash_${cleanClientId}`);
      exactKeys.add(`portal_cash_${cleanClientId}`);
      exactKeys.add(`pulse:portal:cash:${cleanClientId}`);
      exactKeys.add(`pulse:portal:payload:${cleanClientId}`);
      exactKeys.add(`pulse:view_data:${cleanClientId}:cash`);
      addPortalKeys(cleanClientId);
      if (resolvedClientUuid && resolvedClientUuid !== cleanClientId) {
        addPortalKeys(resolvedClientUuid);
      }
    }
    if (hasAnyScope("cash")) {
      l1Patterns.push(
        `pma_cash_${cleanClientId}*`,
        `portal_cash_${cleanClientId}*`,
        `pulse:portal:cash:${cleanClientId}*`,
        `pulse:portal:cashweekly:${cleanClientId}*`,
        `pulse:portal:payload:${cleanClientId}*`,
        `pulse:portal:performance:${cleanClientId}*`,
        `pulse:portal:keydata:${cleanClientId}*`,
        `pulse:view_data:${cleanClientId}:cash*`,
        `pulse:view_data:${cleanClientId}:dashboard*`
      );
      exactKeys.add(`pma_cash_${cleanClientId}`);
      exactKeys.add(`portal_cash_${cleanClientId}`);
      exactKeys.add(`pulse:portal:cash:${cleanClientId}`);
      exactKeys.add(`pulse:portal:cashweekly:${cleanClientId}:full`);
      exactKeys.add(`pulse:portal:cashweekly:${cleanClientId}:senior`);
      exactKeys.add(`pulse:portal:payload:${cleanClientId}`);
      exactKeys.add(`pulse:portal:performance:${cleanClientId}`);
      exactKeys.add(`pulse:view_data:${cleanClientId}:cash`);
      exactKeys.add(`pulse:view_data:${cleanClientId}:dashboard`);
      if (resolvedClientUuid && resolvedClientUuid !== cleanClientId) {
        l1Patterns.push(`pulse:portal:cashweekly:${resolvedClientUuid}*`);
        exactKeys.add(`pulse:portal:cashweekly:${resolvedClientUuid}:full`);
        exactKeys.add(`pulse:portal:cashweekly:${resolvedClientUuid}:senior`);
      }
    }
  }

  if (cleanMasterId) {
    l1Patterns.push(`pulse:pma:invoice_detail:${cleanMasterId}*`);
    if (hasAnyScope("setup", "settings", "mgmtRep")) {
      l1Patterns.push(`pulse:client_settings:${cleanMasterId}*`);
      exactKeys.add(`pulse:client_settings:${cleanMasterId}`);
    }
    if (hasAnyScope("invoices")) {
      l1Patterns.push(`pulse:pma:invoices_inbox:${cleanMasterId}*`);
      exactKeys.add(`pulse:pma:invoices_inbox:${cleanMasterId}`);
    }
    if (hasAnyScope("outgoings", "expenses")) {
      l1Patterns.push(`pulse:pma:outgoings_inbox:${cleanMasterId}*`);
      exactKeys.add(`pulse:pma:outgoings_inbox:${cleanMasterId}`);
    }
  }
  if (resolvedClientName && hasAnyScope("setup", "settings", "mgmtRep")) {
    const normClientName = String(resolvedClientName).trim().toLowerCase().replace(/[^a-z0-9_-]/g, "_");
    if (normClientName) {
      l1Patterns.push(`pulse:client_settings:${normClientName}*`, `pulse:client_settings_crm:${normClientName}*`);
      exactKeys.add(`pulse:client_settings:${normClientName}`);
      exactKeys.add(`pulse:client_settings_crm:${normClientName}`);
    }
  }
  if (hasAnyScope("setup", "settings", "keyinfo")) {
    try {
      const { invalidateTenantKeyInfoCache } = await import("./tenantKeyInfoService.js");
      if (resolvedClientName) invalidateTenantKeyInfoCache(resolvedClientName, resolvedClientUuid);
      else if (resolvedClientUuid) invalidateTenantKeyInfoCache(null, resolvedClientUuid);
    } catch { }
    try {
      const { clearAllClientsMemoryCache } = await import("./workspaces.js");
      clearAllClientsMemoryCache();
    } catch { }
  }

  const prevLocalMax = Math.max(
    cleanClientId ? (_localInvTsByTarget.get(cleanClientId) || 0) : 0,
    resolvedClientUuid ? (_localInvTsByTarget.get(resolvedClientUuid) || 0) : 0,
    cleanMasterId ? (_localInvTsByTarget.get(cleanMasterId) || 0) : 0
  );
  const invTsMs = prevLocalMax > 0 ? Math.max(Date.now(), prevLocalMax + 1) : Date.now();
  if (cleanClientId) recordLocalInvTs_(_localInvTsByTarget, cleanClientId, invTsMs);
  if (resolvedClientUuid) recordLocalInvTs_(_localInvTsByTarget, resolvedClientUuid, invTsMs);
  if (cleanMasterId) recordLocalInvTs_(_localInvTsByTarget, cleanMasterId, invTsMs);

  for (const p of new Set(l1Patterns)) {
    memoryCache.del(p);
  }
  for (const k of exactKeys) {
    memoryCache.del(k);
  }

  if (!redisClient?.isOpen) await ensureRedisConnected(500).catch(() => { });
  if (redisClient?.isOpen && (exactKeys.size > 0 || cleanClientId || cleanMasterId)) {
    try {
      const idxKeys = [];
      if (cleanClientId) idxKeys.push(`${CACHE_IDX_PREFIX}${cleanClientId}`);
      if (cleanMasterId) idxKeys.push(`${CACHE_IDX_PREFIX}${cleanMasterId}`);

      if (allScopes && idxKeys.length > 0) {
        const dynamicMembers = await Promise.all(
          idxKeys.map((ik) => redisClient.sMembers(ik).catch(() => []))
        );
        for (const m of dynamicMembers.flat()) {
          if (m) exactKeys.add(m);
        }
        for (const ik of idxKeys) exactKeys.add(ik);
      } else if (idxKeys.length > 0 && exactKeys.size > 0) {
        const dynamicMembers = await Promise.all(
          idxKeys.map((ik) => redisClient.sMembers(ik).catch(() => []))
        );
        const flatDynamic = dynamicMembers.flat().filter(Boolean);
        for (const k of flatDynamic) {
          if (k.startsWith(`pulse:view_data:`) && hasAnyScope("views", "jobs", "outgoings", "expenses", "salaries", "budget", "nbtofind", "setup", "dashboard", "performance", "mgmtRep")) {
            exactKeys.add(k);
          } else if (k.startsWith(`pulse:portal:keydata:`) && hasAnyScope("jobs", "invoices", "outgoings", "expenses", "retainers", "views")) {
            exactKeys.add(k);
          } else if (cleanClientId && k.startsWith(`pulse:pma:jobs:${cleanClientId}:`) && hasAnyScope("jobs", "invoices", "outgoings", "expenses", "retainers")) {
            exactKeys.add(k);
          } else if (cleanClientId && k.startsWith(`pulse:pma:invoice_jobs:${cleanClientId}:`) && hasAnyScope("jobs", "invoices", "retainers")) {
            exactKeys.add(k);
          } else if (cleanClientId && k.startsWith(`pulse:pma:direct_costs_jobs:${cleanClientId}:`) && hasAnyScope("jobs", "outgoings", "expenses")) {
            exactKeys.add(k);
          } else if (cleanClientId && k.startsWith(`pulse:pma:retainer_jobs:${cleanClientId}`) && hasAnyScope("retainers", "jobs")) {
            exactKeys.add(k);
          }
        }
      }

      const allKeysToDel = [...exactKeys].filter(Boolean);
      const invTsNow = String(invTsMs);
      const invTsOps = [];
      if (cleanClientId) {
        invTsOps.push(
          redisClient.set(`${CACHE_INV_TS_PREFIX}${cleanClientId}`, invTsNow, { EX: 86400 }).catch(() => { })
        );
      }
      if (resolvedClientUuid) {
        invTsOps.push(
          redisClient.set(`${CACHE_INV_TS_PREFIX}${resolvedClientUuid}`, invTsNow, { EX: 86400 }).catch(() => { })
        );
      }
      if (cleanMasterId) {
        invTsOps.push(
          redisClient.set(`${CACHE_INV_TS_PREFIX}${cleanMasterId}`, invTsNow, { EX: 86400 }).catch(() => { })
        );
      }
      for (const k of allKeysToDel) recordLocalInvTs_(_localInvTsByKey, k, invTsMs);
      if (typeof redisClient.multi === "function") {
        const multi = redisClient.multi();
        if (allKeysToDel.length > 0) multi.del(allKeysToDel);
        for (const k of allKeysToDel) {
          multi.set(`${CACHE_KEY_INV_TS_PREFIX}${k}`, invTsNow, { EX: CACHE_KEY_INV_TS_TTL_SECS });
        }
        if (cleanClientId) {
          multi.set(`${CACHE_INV_TS_PREFIX}${cleanClientId}`, invTsNow, { EX: 86400 });
        }
        if (resolvedClientUuid) {
          multi.set(`${CACHE_INV_TS_PREFIX}${resolvedClientUuid}`, invTsNow, { EX: 86400 });
        }
        if (cleanMasterId) {
          multi.set(`${CACHE_INV_TS_PREFIX}${cleanMasterId}`, invTsNow, { EX: 86400 });
        }
        await multi.exec();
      } else {
        await Promise.all([
          allKeysToDel.length > 0 ? redisClient.del(allKeysToDel) : Promise.resolve(),
          ...allKeysToDel.map((k) =>
            redisClient.set(`${CACHE_KEY_INV_TS_PREFIX}${k}`, invTsNow, { EX: CACHE_KEY_INV_TS_TTL_SECS }).catch(() => { })
          ),
          ...invTsOps,
        ]);
      }
    } catch (err) {
      console.warn("[invalidatePmaClientCache] Redis delete error:", err?.message);
    }
  }
}
