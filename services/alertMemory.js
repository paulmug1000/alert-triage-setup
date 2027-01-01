import { createHash } from "crypto";
import { withRetry } from "./sheetsClient.js";
import { redisClient, scanRedisKeys } from "./redisClient.js";
import { escapeIlikeExact } from "../utils/helpers.js";
import { compileSearchQuery, matchesCompiledSearchQuery } from "../utils/searchHelpers.js";
import {
  normaliseForFingerprint,
  normaliseArrayForFingerprint,
  buildAlertFingerprint,
  buildAlertFingerprintLegacy,
  extractCrmComparisonSnapshot,
} from "./alertFingerprint.js";
import { invalidateFastHandledHashesMemoryCache } from "./precomputedAlertsBootstrapService.js";
import {
  getSupabaseAdmin,
  isSupabaseConfigured,
  isSupabaseControlPlaneActive,
  shouldDualWriteLegacyControlPlaneSheets,
} from "./supabaseClient.js";

export {
  normaliseForFingerprint,
  normaliseArrayForFingerprint,
  buildAlertFingerprint,
  buildAlertFingerprintLegacy,
  extractCrmComparisonSnapshot,
};

export const ALERT_MEMORY_TAB = "AlertMemory";
export const ALERT_MEMORY_RANGE = `${ALERT_MEMORY_TAB}!A:L`;
export const ALERT_MEMORY_MAX_AGE_MONTHS = 12;

let _handledHashesMemoryCache = null;
let _handledHashesMemoryAcId = null;
let _handledHashesMemoryVer = null;
let _handledHashesCachedAt = 0;
let _alertMemoryMemoryCache = null;
let _alertMemoryCachedAt = 0;

function getHandledHashesVerKey_(automationCommanderSheetId) {
  return `pulse:alert_memory_handled_ver:${automationCommanderSheetId}`;
}

async function bumpHandledHashesVersion_(automationCommanderSheetId) {
  if (!redisClient?.isOpen || !automationCommanderSheetId) return null;
  try {
    const verKey = getHandledHashesVerKey_(automationCommanderSheetId);
    const nextVer = await redisClient.incr(verKey);
    redisClient.expire(verKey, 86400 * 7).catch(() => { });
    const verStr = String(nextVer);
    if (_handledHashesMemoryAcId === automationCommanderSheetId) {
      _handledHashesMemoryVer = verStr;
    }
    return verStr;
  } catch {
    return null;
  }
}

/**
 * Replaces the Redis handled-hashes map and bumps its cross-instance version key.
 */
export async function replaceHandledAlertHashesCache(automationCommanderSheetId, handledMap) {
  if (!automationCommanderSheetId || !handledMap || typeof handledMap !== "object") return;
  invalidateFastHandledHashesMemoryCache();
  const now = Date.now();
  _handledHashesMemoryCache = handledMap;
  _handledHashesMemoryAcId = automationCommanderSheetId;
  _handledHashesCachedAt = now;
  try {
    if (redisClient?.isOpen) {
      const cacheKey = `pulse:alert_memory_handled:${automationCommanderSheetId}`;
      await redisClient.set(cacheKey, JSON.stringify(handledMap), { EX: 86400 * 7 });
      const verStr = await bumpHandledHashesVersion_(automationCommanderSheetId);
      _handledHashesMemoryVer = verStr || _handledHashesMemoryVer;
    }
  } catch (err) {
    console.warn("⚠️ Redis replaceHandledAlertHashesCache error:", err.message);
  }
}

export async function updateHandledAlertHash(automationCommanderSheetId, fingerprintHash, status) {
  if (!fingerprintHash) return;
  return updateHandledAlertHashesBatch(automationCommanderSheetId, { [fingerprintHash]: status });
}

export async function updateHandledAlertHashesBatch(automationCommanderSheetId, statusByHash) {
  if (!statusByHash || Object.keys(statusByHash).length === 0) return;
  invalidateFastHandledHashesMemoryCache();
  const now = Date.now();
  if (_handledHashesMemoryCache && _handledHashesMemoryAcId === automationCommanderSheetId) {
    for (const [hash, status] of Object.entries(statusByHash)) {
      if (status === "cached" || status === "pending_automation") {
        delete _handledHashesMemoryCache[hash];
      } else {
        _handledHashesMemoryCache[hash] = status;
      }
    }
    _handledHashesCachedAt = now;
  }
  const cacheKey = `pulse:alert_memory_handled:${automationCommanderSheetId}`;
  try {
    if (redisClient?.isOpen && automationCommanderSheetId) {
      const cached = await redisClient.get(cacheKey);
      let map = null;
      if (cached) {
        try {
          const parsed = JSON.parse(cached);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            map = parsed;
          }
        } catch (e) { }
      }
      if (map) {
        for (const [hash, status] of Object.entries(statusByHash)) {
          if (status === "cached" || status === "pending_automation") {
            delete map[hash];
          } else {
            map[hash] = status;
          }
        }
        await redisClient.set(cacheKey, JSON.stringify(map), { EX: 86400 * 7 });
        const nextVer = await bumpHandledHashesVersion_(automationCommanderSheetId);
        _handledHashesMemoryCache = map;
        _handledHashesMemoryAcId = automationCommanderSheetId;
        _handledHashesMemoryVer = nextVer || _handledHashesMemoryVer;
        _handledHashesCachedAt = now;
      } else {
        // Cache miss or corrupt payload: never overwrite Redis with a partial 1-entry map!
        // Invalidate L1 & bump version so the next read rebuilds the full authoritative map.
        _handledHashesMemoryCache = null;
        _handledHashesMemoryVer = null;
        _handledHashesCachedAt = 0;
        await bumpHandledHashesVersion_(automationCommanderSheetId);
      }
    }
  } catch (err) {
    console.warn("⚠️ Redis updateHandledAlertHashesBatch error:", err.message);
  }
}

export async function invalidateAlertMemoryCache(automationCommanderSheetId) {
  _alertMemoryMemoryCache = null;
  _alertMemoryCachedAt = 0;
  if (typeof globalThis !== "undefined" && typeof globalThis.__pulseInvalidateAlertsModeCache === "function") {
    globalThis.__pulseInvalidateAlertsModeCache();
  }
  try {
    if (redisClient?.isOpen && automationCommanderSheetId) {
      await redisClient.del(`pulse:alert_memory:${automationCommanderSheetId}`);
      // NOTE: We deliberately do NOT delete pulse:alert_memory_handled, as that key
      // is updated directly by updateHandledAlertHash and prevents 9MB Google Sheet pulls!
    }
  } catch (err) {
    console.warn("⚠️ Redis cache invalidate error:", err.message);
  }
}

export async function flushAllAlertMemoryCaches(automationCommanderSheetId = undefined) {
  invalidateFastHandledHashesMemoryCache();
  _handledHashesMemoryCache = null;
  _handledHashesMemoryAcId = null;
  _handledHashesMemoryVer = null;
  _handledHashesCachedAt = 0;
  _alertMemoryMemoryCache = null;
  _alertMemoryCachedAt = 0;
  if (typeof globalThis !== "undefined" && typeof globalThis.__pulseInvalidateAlertsModeCache === "function") {
    globalThis.__pulseInvalidateAlertsModeCache();
  }
  try {
    if (redisClient?.isOpen) {
      const keysToDel = ["triage_tasks_cache", "triage_precomputed", "triage_precomputed:meta", "triage_precomputed_ver"];
      if (automationCommanderSheetId) {
        keysToDel.push(
          `pulse:alert_memory:${automationCommanderSheetId}`,
          `pulse:alert_memory_handled:${automationCommanderSheetId}`
        );
      }
      const [wildcardKeys, precompKeys] = await Promise.all([
        scanRedisKeys("pulse:alert_memory*"),
        scanRedisKeys("pulse:triage_precomputed:*"),
      ]);
      const allKeys = [...new Set([...keysToDel, ...wildcardKeys, ...precompKeys])];
      if (allKeys.length > 0) {
        await redisClient.del(allKeys);
      }
    }
  } catch (err) {
    console.warn("⚠️ flushAllAlertMemoryCaches error:", err.message);
  }
}

async function fetchAllSupabaseRows_(buildQueryFn, pageSize = 1000) {
  const allRows = [];
  let offset = 0;
  while (true) {
    const { data, error } = await buildQueryFn().range(offset, offset + pageSize - 1);
    if (error) throw error;
    if (!Array.isArray(data) || data.length === 0) break;
    allRows.push(...data);
    if (data.length < pageSize) break;
    offset += pageSize;
  }
  return allRows;
}

/**
 * Returns a compact map { [fingerprintHash]: status } for handled (non-cached) alerts.
 * Checks L1 memory and L2 Redis first (<5ms), falling back to indexed Supabase / Sheet queries on cache miss.
 * Mutations (ignore, accept, task, delete) update or flush both L1 and Redis immediately via updateHandledAlertHashesBatch.
 */
export async function readHandledAlertHashes(sheets, automationCommanderSheetId, allowFallback = true) {
  const now = Date.now();
  const memoryTtlMs = 30000;
  const cacheKey = `pulse:alert_memory_handled:${automationCommanderSheetId}`;
  const verKey = getHandledHashesVerKey_(automationCommanderSheetId);

  if (
    _handledHashesMemoryCache &&
    _handledHashesMemoryAcId === automationCommanderSheetId &&
    (now - _handledHashesCachedAt < memoryTtlMs)
  ) {
    let memValid = true;
    if (redisClient?.isOpen && automationCommanderSheetId) {
      try {
        const remoteVer = await redisClient.get(verKey);
        if (remoteVer && remoteVer !== String(_handledHashesMemoryVer || "")) {
          memValid = false;
        }
      } catch { }
    }
    if (memValid) {
      return _handledHashesMemoryCache;
    }
    _handledHashesMemoryCache = null;
    _handledHashesMemoryVer = null;
  }

  // 1. Check Redis cache first (<5ms) so interactive page loads never paginate thousands of Supabase rows
  try {
    if (redisClient?.isOpen && automationCommanderSheetId) {
      const [cached, remoteVer] = await redisClient.mGet([cacheKey, verKey]);
      if (cached) {
        const parsed = JSON.parse(cached);
        _handledHashesMemoryCache = parsed;
        _handledHashesMemoryAcId = automationCommanderSheetId;
        _handledHashesMemoryVer = remoteVer ? String(remoteVer) : "0";
        _handledHashesCachedAt = now;
        return parsed;
      }
    }
  } catch (err) {
    console.warn("⚠️ Redis read error in readHandledAlertHashes:", err.message);
  }

  // 2. On Redis cache miss, if Supabase Control Plane is active, query indexed handled hashes directly
  const supabaseActive = await isSupabaseControlPlaneActive();
  if (supabaseActive) {
    try {
      const sb = getSupabaseAdmin();
      const { loadClientsAlertsExecModeMap, readHandledPulseAlertHashes } = await import("./relationalAlertsService.js");
      const modeMap = await loadClientsAlertsExecModeMap(sb);
      const hasRelRead = modeMap.relationalReadClients.length > 0;
      const handledMap = {};

      if (hasRelRead) {
        const relClientIds = modeMap.relationalReadClients.map((c) => c.id);
        const relClientNamesLower = new Set(
          modeMap.relationalReadClients.map((c) => String(c.clientName || "").trim().toLowerCase()).filter(Boolean)
        );
        if (!modeMap.allActiveRelationalRead) {
          const rows = await fetchAllSupabaseRows_(() =>
            sb
              .from("alert_memory")
              .select("fingerprint_hash, status, client_name")
              .not("status", "in", '("cached","pending_automation")')
              .order("sheet_row_index", { ascending: true })
              .order("id", { ascending: true })
          );
          for (const r of rows || []) {
            const cn = String(r.client_name || "").trim().toLowerCase();
            if (cn && relClientNamesLower.has(cn)) continue;
            if (r.fingerprint_hash && r.status) handledMap[r.fingerprint_hash] = r.status;
          }
        }
        const pulseHandled = await readHandledPulseAlertHashes(sb, { clientIds: relClientIds });
        Object.assign(handledMap, pulseHandled);
        await replaceHandledAlertHashesCache(automationCommanderSheetId, handledMap);
        return handledMap;
      }

      const rows = await fetchAllSupabaseRows_(() =>
        sb
          .from("alert_memory")
          .select("fingerprint_hash, status")
          .not("status", "in", '("cached","pending_automation")')
          .order("sheet_row_index", { ascending: true })
          .order("id", { ascending: true })
      );
      if (Array.isArray(rows)) {
        for (const r of rows) {
          if (r.fingerprint_hash && r.status) {
            handledMap[r.fingerprint_hash] = r.status;
          }
        }
        await replaceHandledAlertHashesCache(automationCommanderSheetId, handledMap);
        return handledMap;
      }
    } catch (sbErr) {
      console.warn("⚠️ Supabase readHandledAlertHashes fallback:", sbErr.message);
    }
  }

  // During interactive loads, if Redis has not yet populated, return empty map rather than blocking 45s for 9MB
  if (!allowFallback) {
    console.log(`[readHandledAlertHashes] Cache miss on ${cacheKey}, returning empty map to avoid blocking interactive load.`);
    return (_handledHashesMemoryAcId === automationCommanderSheetId ? _handledHashesMemoryCache : null) || {};
  }

  const fullRows = await readAlertMemory(sheets, automationCommanderSheetId);
  const handledMap = {};
  for (const r of fullRows) {
    if (r.status && r.status !== "cached" && r.status !== "pending_automation") {
      handledMap[r.fingerprintHash] = r.status;
    }
  }

  await replaceHandledAlertHashesCache(automationCommanderSheetId, handledMap);
  return handledMap;
}

function mapSupabaseAlertMemoryRow_(r) {
  return {
    rowIndex: r.sheet_row_index ?? null,
    fingerprintHash: r.fingerprint_hash || "",
    alertType: r.alert_type || "",
    clientName: r.client_name || "",
    alertSummary: r.alert_summary || "",
    cachedOptionsJSON: r.cached_options_json || "",
    status: r.status || "cached",
    ignoreReason: r.ignore_reason || "",
    firstSeen: r.first_seen || "",
    lastSeen: r.last_seen || "",
    lastRechecked: r.last_rechecked || "",
    dataSnapshot: r.data_snapshot || "",
    category: normalizeCategoryForType(r.alert_type || "", r.category || "discrepancy"),
  };
}

/**
 * Targeted alert_memory lookup when Supabase Control Plane is active, avoiding full-table
 * scans on interactive single-alert or client-scoped actions. Falls back to readAlertMemory
 * in Sheets mode or on query error.
 */
function isBeyondLegacyGridCapRow_(rowOrPayload, dataSnapshotStr = "") {
  if (rowOrPayload && Boolean(rowOrPayload.beyondLegacyGridCap)) return true;
  const raw = typeof dataSnapshotStr === "string" ? dataSnapshotStr : (typeof rowOrPayload?.dataSnapshot === "string" ? rowOrPayload.dataSnapshot : "");
  return Boolean(raw && /"beyondLegacyGridCap"\s*:\s*true/.test(raw));
}

export async function queryAlertMemoryTargeted(
  sheets,
  automationCommanderSheetId,
  {
    hashes = [],
    clientName = "",
    clientNames = [],
    alertType = "",
    alertTypes = [],
    status = "",
    statuses = [],
    category = "",
    includeJson = true,
    rawLegacyOnly = false,
  } = {}
) {
  const supabaseActive = await isSupabaseControlPlaneActive();
  const sb = supabaseActive ? getSupabaseAdmin() : null;
  if (!sb) {
    return readAlertMemory(sheets, automationCommanderSheetId, { rawLegacyOnly });
  }

  const cleanHashes = [...new Set((Array.isArray(hashes) ? hashes : [hashes]).filter(Boolean))];
  const cleanClients = [...new Set([clientName, ...(Array.isArray(clientNames) ? clientNames : [])].filter(Boolean))];
  const cleanTypes = [...new Set([alertType, ...(Array.isArray(alertTypes) ? alertTypes : [])].filter(Boolean))];
  const cleanStatuses = [...new Set([status, ...(Array.isArray(statuses) ? statuses : [])].filter(Boolean))];
  const hasSecondaryFilters = Boolean(cleanClients.length > 0 || cleanTypes.length > 0 || cleanStatuses.length > 0 || category);

  if (cleanHashes.length === 0 && !hasSecondaryFilters) {
    return readAlertMemory(sheets, automationCommanderSheetId, { rawLegacyOnly });
  }

  const selectCols = includeJson
    ? "*"
    : "fingerprint_hash, alert_type, client_name, alert_summary, status, ignore_reason, first_seen, last_seen, last_rechecked, category, sheet_row_index";

  const applySecondaryFilters = (q) => {
    let outQ = q;
    if (cleanClients.length === 1) outQ = outQ.eq("client_name", cleanClients[0]);
    else if (cleanClients.length > 1) outQ = outQ.in("client_name", cleanClients);
    if (cleanTypes.length === 1) outQ = outQ.eq("alert_type", cleanTypes[0]);
    else if (cleanTypes.length > 1) outQ = outQ.in("alert_type", cleanTypes);
    if (cleanStatuses.length === 1) outQ = outQ.eq("status", cleanStatuses[0]);
    else if (cleanStatuses.length > 1) outQ = outQ.in("status", cleanStatuses);
    if (category) outQ = outQ.eq("category", category);
    return outQ;
  };

  try {
    const { loadClientsAlertsExecModeMap, queryPulseAlertsAsCompatMemoryRows } = await import("./relationalAlertsService.js");
    const modeMap = await loadClientsAlertsExecModeMap(sb);
    const hasRelRead = !rawLegacyOnly && modeMap.relationalReadClients.length > 0;

    if (hasRelRead) {
      const relClientNamesLower = new Set(
        modeMap.relationalReadClients.map((c) => String(c.clientName || "").trim().toLowerCase()).filter(Boolean)
      );
      let targetRelClientIds = [];
      let targetLegacyClients = [];
      let queryLegacyAll = false;

      if (cleanClients.length > 0) {
        for (const cn of cleanClients) {
          const entry = modeMap.byClientNameLower.get(String(cn).trim().toLowerCase());
          if (entry && (entry.mode === "relational_read" || entry.mode === "relational_only")) {
            targetRelClientIds.push(entry.id);
          } else {
            targetLegacyClients.push(cn);
          }
        }
      } else {
        targetRelClientIds = modeMap.relationalReadClients.map((c) => c.id);
        queryLegacyAll = !modeMap.allActiveRelationalRead;
      }

      const seen = new Set();
      const out = [];

      const [pulseRows, legacyRows] = await Promise.all([
        targetRelClientIds.length > 0
          ? queryPulseAlertsAsCompatMemoryRows(sb, {
              clientIds: targetRelClientIds,
              hashes: cleanHashes,
              alertTypes: cleanTypes,
              statuses: cleanStatuses,
              category,
              includeJson,
            })
          : Promise.resolve([]),
        targetLegacyClients.length > 0 || queryLegacyAll
          ? (async () => {
              const lQueries = [];
              const applyLegacyFilters = (q) => {
                let outQ = q;
                if (targetLegacyClients.length === 1) outQ = outQ.eq("client_name", targetLegacyClients[0]);
                else if (targetLegacyClients.length > 1) outQ = outQ.in("client_name", targetLegacyClients);
                if (cleanTypes.length === 1) outQ = outQ.eq("alert_type", cleanTypes[0]);
                else if (cleanTypes.length > 1) outQ = outQ.in("alert_type", cleanTypes);
                if (cleanStatuses.length === 1) outQ = outQ.eq("status", cleanStatuses[0]);
                else if (cleanStatuses.length > 1) outQ = outQ.in("status", cleanStatuses);
                if (category) outQ = outQ.eq("category", category);
                return outQ;
              };
              if (cleanHashes.length > 0) {
                for (let i = 0; i < cleanHashes.length; i += 200) {
                  const chunk = cleanHashes.slice(i, i + 200);
                  lQueries.push(
                    fetchAllSupabaseRows_(() =>
                      sb
                        .from("alert_memory")
                        .select(selectCols)
                        .in("fingerprint_hash", chunk)
                        .order("sheet_row_index", { ascending: true })
                        .order("id", { ascending: true })
                    )
                  );
                }
              }
              if (hasSecondaryFilters) {
                lQueries.push(
                  fetchAllSupabaseRows_(() =>
                    applyLegacyFilters(sb.from("alert_memory").select(selectCols))
                      .order("sheet_row_index", { ascending: true })
                      .order("id", { ascending: true })
                  )
                );
              }
              const sets = await Promise.all(lQueries);
              const collected = [];
              for (const rows of sets) {
                for (const r of rows || []) {
                  const cnLower = String(r.client_name || "").trim().toLowerCase();
                  if (cnLower && relClientNamesLower.has(cnLower)) continue;
                  collected.push(mapSupabaseAlertMemoryRow_(r));
                }
              }
              return collected;
            })()
          : Promise.resolve([]),
      ]);

      for (const r of pulseRows || []) {
        const dedupKey = `${r.clientName.toLowerCase()}|${r.fingerprintHash || r.alertId}`;
        if (seen.has(dedupKey)) continue;
        seen.add(dedupKey);
        out.push(r);
      }
      for (const r of legacyRows || []) {
        const dedupKey = `${String(r.clientName || "").toLowerCase()}|${r.fingerprintHash || `row:${r.rowIndex}`}`;
        if (seen.has(dedupKey)) continue;
        seen.add(dedupKey);
        out.push(r);
      }
      return out;
    }

    const queries = [];
    if (cleanHashes.length > 0) {
      for (let i = 0; i < cleanHashes.length; i += 200) {
        const chunk = cleanHashes.slice(i, i + 200);
        queries.push(
          fetchAllSupabaseRows_(() =>
            sb
              .from("alert_memory")
              .select(selectCols)
              .in("fingerprint_hash", chunk)
              .order("sheet_row_index", { ascending: true })
              .order("id", { ascending: true })
          )
        );
      }
    }
    if (hasSecondaryFilters) {
      queries.push(
        fetchAllSupabaseRows_(() =>
          applySecondaryFilters(sb.from("alert_memory").select(selectCols))
            .order("sheet_row_index", { ascending: true })
            .order("id", { ascending: true })
        )
      );
    }

    const resultSets = await Promise.all(queries);
    const seen = new Set();
    const out = [];
    for (const rows of resultSets) {
      for (const r of rows || []) {
        if (rawLegacyOnly && modeMap.relationalOnlyClientNamesLower.has(String(r.client_name || "").trim().toLowerCase())) continue;
        const dedupKey = r.fingerprint_hash || `row:${r.sheet_row_index}`;
        if (seen.has(dedupKey)) continue;
        seen.add(dedupKey);
        out.push(mapSupabaseAlertMemoryRow_(r));
      }
    }
    return out;
  } catch (sbErr) {
    console.warn("⚠️ Supabase queryAlertMemoryTargeted fallback:", sbErr.message);
    return readAlertMemory(sheets, automationCommanderSheetId, { rawLegacyOnly });
  }
}

export async function readAlertMemory(sheets, automationCommanderSheetId, options = {}) {
  const bypassCache = Boolean(options?.bypassCache);
  const rawLegacyOnly = Boolean(options?.rawLegacyOnly);
  const now = Date.now();
  const supabaseActive = await isSupabaseControlPlaneActive();
  const memoryTtlMs = supabaseActive ? 5000 : 60000;

  if (!bypassCache && !rawLegacyOnly && _alertMemoryMemoryCache && (now - _alertMemoryCachedAt < memoryTtlMs)) {
    return [..._alertMemoryMemoryCache];
  }

  const cacheKey = `pulse:alert_memory:${automationCommanderSheetId}`;

  // If Supabase Control Plane is active, read directly from Supabase alert_memory (or pulse_alerts for relational_read/only clients)
  if (supabaseActive) {
    try {
      const sb = getSupabaseAdmin();
      const { loadClientsAlertsExecModeMap, queryPulseAlertsAsCompatMemoryRows } = await import("./relationalAlertsService.js");
      const modeMap = await loadClientsAlertsExecModeMap(sb);
      if (!rawLegacyOnly && modeMap.relationalReadClients.length > 0) {
        const relClientIds = modeMap.relationalReadClients.map((c) => c.id);
        const relClientNamesLower = new Set(
          modeMap.relationalReadClients.map((c) => String(c.clientName || "").trim().toLowerCase()).filter(Boolean)
        );
        const [pulseRows, legacyRows] = await Promise.all([
          queryPulseAlertsAsCompatMemoryRows(sb, { clientIds: relClientIds, includeJson: true }),
          modeMap.allActiveRelationalRead
            ? Promise.resolve([])
            : fetchAllSupabaseRows_(() =>
                sb
                  .from("alert_memory")
                  .select("*")
                  .order("sheet_row_index", { ascending: true, nullsFirst: false })
                  .order("fingerprint_hash", { ascending: true })
              ),
        ]);
        const merged = [
          ...(legacyRows || [])
            .filter((r) => !relClientNamesLower.has(String(r.client_name || "").trim().toLowerCase()))
            .map((r) => mapSupabaseAlertMemoryRow_(r)),
          ...(pulseRows || []),
        ];
        _alertMemoryMemoryCache = merged;
        _alertMemoryCachedAt = now;
        return [...merged];
      }

      const dbRows = await fetchAllSupabaseRows_(() =>
        sb
          .from("alert_memory")
          .select("*")
          .order("sheet_row_index", { ascending: true, nullsFirst: false })
          .order("fingerprint_hash", { ascending: true })
      );
      if (Array.isArray(dbRows)) {
        const parsed = (rawLegacyOnly
          ? dbRows.filter((r) => !modeMap.relationalOnlyClientNamesLower.has(String(r.client_name || "").trim().toLowerCase()))
          : dbRows
        ).map((r) => mapSupabaseAlertMemoryRow_(r));
        if (!rawLegacyOnly) {
          _alertMemoryMemoryCache = parsed;
          _alertMemoryCachedAt = now;
        }
        return [...parsed];
      }
    } catch (sbErr) {
      console.warn("⚠️ Supabase readAlertMemory fallback to sheet:", sbErr.message);
    }
  }

  if (!bypassCache) {
    try {
      if (redisClient?.isOpen && automationCommanderSheetId) {
        const cached = await redisClient.get(cacheKey);
        if (cached) {
          console.log(`[AlertMemory Cache HIT] read ${cached.length} chars from Redis key ${cacheKey}`);
          const parsed = JSON.parse(cached);
          _alertMemoryMemoryCache = parsed;
          _alertMemoryCachedAt = now;
          return [...parsed];
        } else {
          console.log(`[AlertMemory Cache MISS] Redis key ${cacheKey} is null/empty`);
        }
      } else {
        console.log(`[AlertMemory Cache SKIP] redisClient.isOpen=${redisClient?.isOpen}, acId=${automationCommanderSheetId}`);
      }
    } catch (err) {
      console.warn("⚠️ Redis read error in readAlertMemory:", err.message);
    }
  }

  const response = await withRetry(() => sheets.spreadsheets.values.get({
    spreadsheetId: automationCommanderSheetId,
    range: ALERT_MEMORY_RANGE,
  }));
  const rows = response.data.values || [];
  if (rows.length < 2) return [];

  const parsed = rows.slice(1).map((row, i) => ({
    rowIndex: i + 2,
    fingerprintHash: row[0] || "",
    alertType: row[1] || "",
    clientName: row[2] || "",
    alertSummary: row[3] || "",
    cachedOptionsJSON: row[4] || "",
    status: row[5] || "cached",
    ignoreReason: row[6] || "",
    firstSeen: row[7] || "",
    lastSeen: row[8] || "",
    lastRechecked: row[9] || "",
    dataSnapshot: row[10] || "",
    category: normalizeCategoryForType(row[1] || "", row[11] || "discrepancy"),
  }));

  try {
    if (redisClient?.isOpen && automationCommanderSheetId && parsed.length > 0) {
      const serialized = JSON.stringify(parsed);
      await redisClient.set(cacheKey, serialized, { EX: 86400 * 7 });
      console.log(`[AlertMemory Cache SET] Saved ${parsed.length} rows (${serialized.length} chars) to Redis key ${cacheKey}`);
    } else {
      console.log(`[AlertMemory Cache SET SKIP] redisClient.isOpen=${redisClient?.isOpen}, acId=${automationCommanderSheetId}, rows=${parsed.length}`);
    }
  } catch (err) {
    console.warn("⚠️ Redis write error in readAlertMemory:", err.message);
  }

  _alertMemoryMemoryCache = parsed;
  _alertMemoryCachedAt = now;
  return [...parsed];
}

export function getHandledFingerprintHashes_(memoryRows) {
  return new Set(
    memoryRows
      .filter(r => r.status === "ignored" || r.status === "task" || r.status === "task_resolved" || r.status === "superseded" || r.status === "accepted" || r.status === "pending_automation")
      .map(r => r.fingerprintHash)
      .filter(Boolean)
  );
}

export async function ensureAlertMemoryTab(sheets, automationCommanderSheetId) {
  return;
}

export function findMemoryRow(memoryRows, fingerprintHash) {
  const matches = memoryRows.filter(r => r.fingerprintHash === fingerprintHash);
  if (matches.length === 0) return null;
  if (matches.length === 1) return matches[0];
  const priority = (status) => {
    if (status === "ignored" || status === "accepted" || status === "task" || status === "task_resolved" || status === "pending_automation") return 3;
    if (status === "cached") return 2;
    return 1;
  };
  return matches.sort((a, b) => {
    const pd = priority(b.status) - priority(a.status);
    if (pd !== 0) return pd;
    const dateDiff = new Date(b.lastSeen || 0).getTime() - new Date(a.lastSeen || 0).getTime();
    if (dateDiff !== 0) return dateDiff;
    return (b.rowIndex || 0) - (a.rowIndex || 0);
  })[0];
}

export const DISCREPANCY_ALERT_TYPES = new Set([
  "invoiceDashboardDiscr", "contractorsDashboardDiscr", "passThroughDashboardDiscr",
  "crmPipeDashDiscr", "crmPipeAppDiscr", "crmConfDashDiscr", "crmConfAppDiscr",
  "invoiceStaleUnsentChanges", "expenseUnreconGaps", "invoice", "expense", "crm"
]);

export function normalizeCategoryForType(alertType, category) {
  if (alertType && DISCREPANCY_ALERT_TYPES.has(alertType)) {
    return "discrepancy";
  }
  return category || "discrepancy";
}

function pickCrmDiscrepancyVariant_(...candidates) {
  for (const c of candidates) {
    const v = String(c || "").trim();
    if (
      v === "crmPipeDashDiscr" ||
      v === "crmConfDashDiscr" ||
      v === "crmPipeAppDiscr" ||
      v === "crmConfAppDiscr"
    ) {
      return v;
    }
  }
  return "";
}

function resolveCrmSnapshotIdentity_(src, fallbackVariant = "") {
  if (!src || typeof src !== "object") return null;
  const variant = pickCrmDiscrepancyVariant_(src.flagType, src.alertType, fallbackVariant);
  if (!variant) return null;
  const isApp = variant === "crmPipeAppDiscr" || variant === "crmConfAppDiscr";
  const extracted = src.data
    ? extractCrmComparisonSnapshot({ ...src, type: "crm", alertType: variant, flagType: variant })
    : null;
  const jobName = String(src.crmJobName || extracted?.jobName || "").trim();
  const clientName = String(src.crmEndClient || extracted?.clientName || "").trim();
  const fields = src.crmFields && typeof src.crmFields === "object"
    ? src.crmFields
    : (extracted?.fields || null);
  const em = src.entityMeta && typeof src.entityMeta === "object" ? src.entityMeta : null;
  const subjectJobId = String(src.subjectKey || "").match(/^job_crm:(?:conf|pipe):([0-9a-f-]{36})$/i)?.[1] || "";
  const jobId = String(em?.jobId || src.jobId || src.jobUuid || src.summary?.jobUuid || src.metadata?.jobUuid || subjectJobId || "").trim().toLowerCase();
  const crmDealId = String(em?.crmDealId || src.crmDealId || "").trim().toLowerCase();
  const crmDealExternalId = String(em?.crmDealExternalId || src.crmDealExternalId || "").trim().toLowerCase();
  const rawDashStart = String(fields?.startDate?.dashboard || src.data?.sheetData?.[5] || "").trim();
  const dashboardStartNorm = rawDashStart ? normaliseForFingerprint(rawDashStart) : "";
  const crmDealName = String(isApp ? (src.data?.crmData?.[2] || "") : (src.data?.crmData?.[1] || "")).trim();
  if (!jobName && !jobId && !crmDealId && !crmDealExternalId) return null;
  return {
    variant,
    isApp,
    jobName,
    jobNameLower: jobName.toLowerCase(),
    clientName,
    clientNameLower: clientName.toLowerCase(),
    fields,
    jobId,
    crmDealId,
    crmDealExternalId,
    dashboardStartNorm,
    crmDealName,
  };
}

function collectActiveCrmAppStartNorms_(memoryRows, alertClientLower, variant) {
  /** @type {Map<string, Map<string, { hasActiveNonIgnored: boolean, jobIds: Set<string>, rowTokens: Set<string> }>>} */
  const activeStartsMap = new Map();
  if (!Array.isArray(memoryRows) || !alertClientLower || !variant) return activeStartsMap;
  for (const r of memoryRows) {
    if (!r) continue;
    const status = r.status;
    if (status !== "cached" && status !== "pending_automation" && status !== "task" && status !== "ignored") continue;
    if ((r.clientName || "").toLowerCase().trim() !== alertClientLower) continue;
    if (!r.dataSnapshot) continue;
    let snap = null;
    try {
      snap = JSON.parse(r.dataSnapshot);
    } catch {
      snap = null;
    }
    if (!snap) continue;
    const ident = resolveCrmSnapshotIdentity_(snap, r.alertType);
    if (!ident || !ident.isApp || ident.variant !== variant) continue;
    if (!ident.jobNameLower || !ident.dashboardStartNorm) continue;
    const k = `${ident.clientNameLower}|${ident.jobNameLower}`;
    let startMap = activeStartsMap.get(k);
    if (!startMap) {
      startMap = new Map();
      activeStartsMap.set(k, startMap);
    }
    let claim = startMap.get(ident.dashboardStartNorm);
    if (!claim) {
      claim = { hasActiveNonIgnored: false, jobIds: new Set(), rowTokens: new Set() };
      startMap.set(ident.dashboardStartNorm, claim);
    }
    if (status !== "ignored") claim.hasActiveNonIgnored = true;
    if (ident.jobId) claim.jobIds.add(ident.jobId);
    const tok = String(r.fingerprintHash || r.id || r.rowIndex || "");
    if (tok) claim.rowTokens.add(tok);
  }
  return activeStartsMap;
}

function matchCrmSnapshotIdentities_(curr, prev, activeStartsMap = null, prevRowToken = "") {
  if (!curr || !prev || curr.variant !== prev.variant) return { matched: false, score: 0 };
  if (curr.isApp) {
    if (curr.jobId && prev.jobId) {
      return curr.jobId === prev.jobId ? { matched: true, score: 3 } : { matched: false, score: 0 };
    }
    if (!curr.jobNameLower || !prev.jobNameLower || curr.jobNameLower !== prev.jobNameLower) {
      return { matched: false, score: 0 };
    }
    if (curr.clientNameLower && prev.clientNameLower && curr.clientNameLower !== prev.clientNameLower) {
      return { matched: false, score: 0 };
    }
    if (curr.dashboardStartNorm && prev.dashboardStartNorm) {
      if (curr.dashboardStartNorm === prev.dashboardStartNorm) {
        return { matched: true, score: 2 };
      }
      const claim = activeStartsMap?.get(`${curr.clientNameLower}|${curr.jobNameLower}`)?.get(prev.dashboardStartNorm);
      if (
        claim &&
        (claim.hasActiveNonIgnored ||
          (curr.jobId && [...claim.jobIds].some((jid) => jid !== curr.jobId)) ||
          (prevRowToken && [...claim.rowTokens].some((tok) => tok !== prevRowToken)))
      ) {
        return { matched: false, score: 0 };
      }
    }
    return { matched: true, score: 1 };
  }
  if (curr.crmDealExternalId && prev.crmDealExternalId) {
    return curr.crmDealExternalId === prev.crmDealExternalId ? { matched: true, score: 3 } : { matched: false, score: 0 };
  }
  if (curr.crmDealId && prev.crmDealId) {
    return curr.crmDealId === prev.crmDealId ? { matched: true, score: 3 } : { matched: false, score: 0 };
  }
  if (!curr.jobNameLower || !prev.jobNameLower || curr.jobNameLower !== prev.jobNameLower) {
    return { matched: false, score: 0 };
  }
  if (curr.clientNameLower && prev.clientNameLower && curr.clientNameLower !== prev.clientNameLower) {
    return { matched: false, score: 0 };
  }
  return { matched: true, score: 1 };
}

export async function findPreviousIgnoreReason(memoryRows, alert) {
  try {
    if (!Array.isArray(memoryRows) || memoryRows.length === 0 || !alert) return null;

    const alertFp = alert.fingerprintHash || (alert._fingerprint ? alert._fingerprint : null);
    const candidateRows = memoryRows
      .filter(r => (r.status === "superseded" || r.status === "ignored") && r.ignoreReason && (!alertFp || r.fingerprintHash !== alertFp))
      .sort((a, b) => new Date(b.lastSeen || b.firstSeen || 0).getTime() - new Date(a.lastSeen || a.firstSeen || 0).getTime());
    if (candidateRows.length === 0) return null;

    const alertClient = (alert.clientName || "").toLowerCase().trim();
    const alertType = (alert.type || alert.flagType || alert.alertType || "").toLowerCase();
    const alertInvNo = String(alert.summary?.invoiceNo || alert.invoiceNo || "").trim();
    const alertRef = String(alert.summary?.reference || alert.reference || "").trim();
    const alertFlagType = (alert.flagType || alert.alertType || "").trim();
    const isCrmAlert = alertType === "crm" || alertFlagType.startsWith("crm");
    const crmIdentity = isCrmAlert ? resolveCrmSnapshotIdentity_(alert, alertFlagType) : null;
    const activeStartsMap = crmIdentity?.isApp
      ? collectActiveCrmAppStartNorms_(memoryRows, alertClient, crmIdentity.variant)
      : null;

    /** @type {{ row: any, snap: any, snapCrm: any, score: number } | null} */
    let bestMatch = null;

    for (const row of candidateRows) {
      if ((row.clientName || "").toLowerCase().trim() !== alertClient) continue;

      const rowType = (row.alertType || "").toLowerCase().trim();
      if (rowType !== alertType && rowType !== alertFlagType.toLowerCase()) {
        const isRowInv = rowType.includes("inv");
        const isAlertInv = alertType.includes("inv") || alertFlagType.toLowerCase().includes("inv");
        const isRowExp = rowType.includes("exp") || rowType.includes("dir") || rowType.includes("cost") || rowType.includes("contractor") || rowType.includes("passthrough");
        const isAlertExp = alertType.includes("exp") || alertFlagType.toLowerCase().includes("exp") || alertFlagType.toLowerCase().includes("contractor") || alertFlagType.toLowerCase().includes("passthrough");
        const isRowCrm = rowType.includes("crm");
        const isAlertCrm = alertType.includes("crm") || alertFlagType.toLowerCase().includes("crm");
        if (!(isRowInv && isAlertInv) && !(isRowExp && isAlertExp) && !(isRowCrm && isAlertCrm)) continue;
      }

      let matched = false;
      let matchScore = 1;
      let snap = null;
      let snapCrm = null;

      if (row.dataSnapshot) {
        try {
          snap = JSON.parse(row.dataSnapshot);
          const snapData = snap.summary || snap;
          const snapInvNo = String(snapData.invoiceNo || snapData.ref || "").trim();
          const snapRef = String(snapData.reference || snapData.ref || "").trim();
          if (alertInvNo && snapInvNo && snapInvNo.toLowerCase() === alertInvNo.toLowerCase()) matched = true;
          if (alertRef && snapRef && snapRef.toLowerCase() === alertRef.toLowerCase()) matched = true;

          if (!matched && isCrmAlert && crmIdentity) {
            snapCrm = resolveCrmSnapshotIdentity_(snap, row.alertType);
            const crmMatch = matchCrmSnapshotIdentities_(crmIdentity, snapCrm, activeStartsMap, String(row.fingerprintHash || row.id || row.rowIndex || ""));
            if (crmMatch.matched) {
              matched = true;
              matchScore = crmMatch.score;
            }
          }
        } catch (e) { }
      }

      if (!matched) {
        if (alertInvNo && (row.alertSummary || "").includes(alertInvNo)) matched = true;
        if (alertRef && (row.alertSummary || "").includes(alertRef)) matched = true;
      }

      if (!matched) continue;

      if (isCrmAlert && crmIdentity) {
        if (!bestMatch || matchScore > bestMatch.score) {
          bestMatch = { row, snap, snapCrm, score: matchScore };
          if (matchScore === 3) break;
        }
        continue;
      }

      bestMatch = { row, snap, snapCrm, score: matchScore };
      break;
    }

    if (!bestMatch) return null;

    const { row, snap, snapCrm } = bestMatch;
    let changeReason = null;
    try {
      if (snap && Object.keys(snap).length > 0) {
        const snapData = snap.summary || snap;
        const changes = [];
        const parseFiniteMoneyOrNull_ = (v) => {
          const s = String(v ?? "").replace(/[£$€,]/g, "").trim();
          if (!s) return null;
          const n = parseFloat(s);
          return Number.isFinite(n) ? n : null;
        };
        const snapAmt = parseFiniteMoneyOrNull_(snapData.amount);
        const currentAmt = parseFiniteMoneyOrNull_(alert.summary?.amount ?? alert.amount);
        if (snapAmt !== null && currentAmt !== null && Math.abs(snapAmt - currentAmt) > 0.005) {
          changes.push(`amount changed from £${snapAmt.toFixed(2)} to £${currentAmt.toFixed(2)}`);
        }

        const snapVAT = parseFiniteMoneyOrNull_(snapData.vatIncluded ?? snapData.vatAmount);
        const currentVAT = parseFiniteMoneyOrNull_(alert.summary?.vatIncluded ?? alert.summary?.vatAmount ?? alert.vatIncluded);
        if (snapVAT !== null && currentVAT !== null && Math.abs(snapVAT - currentVAT) > 0.005) {
          changes.push(`VAT changed from £${snapVAT.toFixed(2)} to £${currentVAT.toFixed(2)}`);
        }

        const snapStatus = (snapData.status || "").trim();
        const currentStatus = (alert.summary?.status || alert.status || "").trim();
        if (snapStatus && currentStatus && snapStatus !== currentStatus) {
          changes.push(`status changed from "${snapStatus}" to "${currentStatus}"`);
        }

        const snapSent = (snapData.sentDate || "").trim();
        const currentSent = (alert.summary?.sentDate || alert.sentDate || "").trim();
        if (snapSent && currentSent && snapSent !== currentSent) {
          changes.push(`sent date changed from "${snapSent}" to "${currentSent}"`);
        }

        const snapPaid = (snapData.datePaid || "").trim();
        const currentPaid = (alert.summary?.datePaid || alert.datePaid || "").trim();
        if (snapPaid !== currentPaid) {
          changes.push(`date paid changed from "${snapPaid || 'none'}" to "${currentPaid || 'none'}"`);
        }

        const snapClient = (snapData.client || snapData.clientName || "").trim();
        const currentClient = (alert.summary?.client || alert.summary?.contactName || alert.clientName || "").trim();
        if (snapClient && currentClient && snapClient !== currentClient) {
          changes.push(`client changed from "${snapClient}" to "${currentClient}"`);
        }

        const snapJob = (snapData.job || snapData.jobName || "").trim();
        const currentJob = (alert.summary?.job || alert.summary?.jobName || "").trim();
        if (snapJob && currentJob && snapJob !== currentJob) {
          changes.push(`job changed from "${snapJob}" to "${currentJob}"`);
        }

        const prevCrmFields = snapCrm?.fields || snap?.crmFields || null;
        if (isCrmAlert && crmIdentity) {
          if (crmIdentity.isApp && snapCrm?.crmDealName && crmIdentity.crmDealName && snapCrm.crmDealName !== crmIdentity.crmDealName) {
            changes.push(`Job name (CRM) changed from "${snapCrm.crmDealName}" to "${crmIdentity.crmDealName}"`);
          }
          if (prevCrmFields && crmIdentity.fields) {
            const FIELD_LABELS = {
              revenue: "Revenue", directCosts: "Direct costs", startDate: "Start date",
              endDate: "End date", likelihood: "% Likelihood",
            };
            for (const key of Object.keys(FIELD_LABELS)) {
              const before = prevCrmFields[key];
              const after = crmIdentity.fields[key];
              if (!before || !after) continue;
              if (before.crm && after.crm && before.crm !== after.crm) {
                changes.push(`${FIELD_LABELS[key]} (CRM) changed from "${before.crm}" to "${after.crm}"`);
              }
              if (before.dashboard && after.dashboard && before.dashboard !== after.dashboard) {
                changes.push(`${FIELD_LABELS[key]} (Pulse) changed from "${before.dashboard}" to "${after.dashboard}"`);
              }
            }
          }
        }

        if (changes.length > 0) {
          changeReason = changes.join("; ");
        } else {
          changeReason = "underlying data updated";
        }
      } else {
        changeReason = "alert re-raised with updated data";
      }
    } catch (e) { }

    return { ignoreReason: row.ignoreReason, changeReason };
  } catch (e) {
    return null;
  }
}

function normDiscrepancyRef_(v) {
  return String(v || "").trim().toLowerCase().replace(/^['#]+/, "").replace(/\s+/g, "");
}

function stripDiscrepancyPrefix_(r) {
  return String(r || "").replace(/^[a-z]+[-_/]+/i, "");
}

function escapeRegexForSuperseded_(s) {
  return String(s || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Finds previously ignored discrepancy rows in `alert_memory` that represent the
 * exact same underlying entity as a newly raised changed discrepancy alert so
 * the sweep can transition them to `status = "superseded"` (preserving
 * `ignore_reason` history) instead of leaving stale `ignored` duplicates.
 */
export function findSupersededIgnoredMemoryRows(memoryRows, alert, { excludeFingerprints = null } = {}) {
  try {
    if (!Array.isArray(memoryRows) || memoryRows.length === 0 || !alert) return [];

    const alertFp = alert.fingerprintHash || (alert._fingerprint ? alert._fingerprint : null);
    const alertClient = (alert.clientName || "").toLowerCase().trim();
    const alertType = (alert.type || alert.flagType || alert.alertType || "").toLowerCase().trim();
    const alertFlagType = (alert.flagType || alert.alertType || "").trim();
    const alertFlagLower = alertFlagType.toLowerCase();

    const isAlertInv = alertType.includes("inv") || alertFlagLower.includes("inv");
    const isAlertExp =
      alertType.includes("exp") ||
      alertType.includes("dir") ||
      alertType.includes("cost") ||
      alertType.includes("contractor") ||
      alertType.includes("passthrough") ||
      alertFlagLower.includes("exp") ||
      alertFlagLower.includes("contractor") ||
      alertFlagLower.includes("passthrough");
    const isAlertCrm = alertType.includes("crm") || alertFlagLower.includes("crm");
    if (!isAlertInv && !isAlertExp && !isAlertCrm) return [];

    const alertInvNo = isAlertInv
      ? normDiscrepancyRef_(alert.summary?.invoiceNo || alert.invoiceNo || alert.data?.accounting?.[5] || "")
      : "";
    const alertInvStripped = stripDiscrepancyPrefix_(alertInvNo);
    const alertTxId = isAlertExp
      ? normDiscrepancyRef_(
          alert.summary?.transactionId ||
          alert.summary?.appId ||
          alert.transactionId ||
          alert.appId ||
          alert.data?.accounting?.[6] ||
          ""
        )
      : "";
    const alertRef = isAlertExp
      ? normDiscrepancyRef_(alert.summary?.reference || alert.reference || alert.data?.accounting?.[3] || "")
      : "";
    const alertSupplier = isAlertExp
      ? String(alert.summary?.supplier || alert.summary?.client || alert.supplier || alert.data?.accounting?.[1] || "")
          .toLowerCase()
          .trim()
      : "";
    const crmIdentity = isAlertCrm ? resolveCrmSnapshotIdentity_(alert, alertFlagType) : null;
    const activeStartsMap = crmIdentity?.isApp
      ? collectActiveCrmAppStartNorms_(memoryRows, alertClient, crmIdentity.variant)
      : null;

    const matched = [];
    for (const row of memoryRows) {
      if (!row || row.status !== "ignored") continue;
      if ((row.clientName || "").toLowerCase().trim() !== alertClient) continue;
      const rowFp = String(row.fingerprintHash || "").trim();
      if (!rowFp || (alertFp && rowFp === alertFp)) continue;
      if (excludeFingerprints instanceof Set && excludeFingerprints.has(rowFp)) continue;

      const rowType = (row.alertType || "").toLowerCase().trim();
      const isRowInv = rowType.includes("inv");
      const isRowExp =
        rowType.includes("exp") ||
        rowType.includes("dir") ||
        rowType.includes("cost") ||
        rowType.includes("contractor") ||
        rowType.includes("passthrough");
      const isRowCrm = rowType.includes("crm");
      if (
        rowType !== alertFlagLower &&
        !(isRowInv && isAlertInv) &&
        !(isRowExp && isAlertExp) &&
        !(isRowCrm && isAlertCrm)
      ) {
        continue;
      }

      let snap = null;
      if (row.dataSnapshot) {
        try {
          snap = JSON.parse(row.dataSnapshot);
        } catch {
          snap = null;
        }
      }
      const snapData = snap?.summary || snap || {};

      let isMatch = false;
      if (isAlertInv && isRowInv) {
        const snapInvNo = normDiscrepancyRef_(
          snapData?.invoiceNo || snapData?.ref || snap?.data?.accounting?.[5] || ""
        );
        const snapInvStripped = stripDiscrepancyPrefix_(snapInvNo);
        if (alertInvNo && snapInvNo) {
          if (
            alertInvNo === snapInvNo ||
            (alertInvStripped.length >= 3 &&
              /\d/.test(alertInvStripped) &&
              alertInvStripped === snapInvStripped)
          ) {
            isMatch = true;
          }
        } else if (!snapInvNo && alertInvNo) {
          const token = alertInvStripped.length >= 3 ? alertInvStripped : alertInvNo;
          if (token.length >= 3) {
            const re = new RegExp(
              `(?:^|\\b)(?:invoice|credit\\s+note|inv)\\s+#?(?:[a-z]+[-_/]+)?${escapeRegexForSuperseded_(token)}\\b`,
              "i"
            );
            if (re.test(String(row.alertSummary || ""))) {
              isMatch = true;
            }
          }
        }
      } else if (isAlertExp && isRowExp) {
        const snapTxId = normDiscrepancyRef_(
          snapData?.transactionId ||
          snapData?.appId ||
          snap?.transactionId ||
          snap?.appId ||
          snap?.data?.accounting?.[6] ||
          ""
        );
        if (alertTxId && snapTxId) {
          if (alertTxId === snapTxId) isMatch = true;
        } else if (!alertTxId && !snapTxId && alertRef) {
          const snapRef = normDiscrepancyRef_(
            snapData?.reference || snapData?.ref || snap?.reference || snap?.data?.accounting?.[3] || ""
          );
          const snapSupplier = String(
            snapData?.supplier || snapData?.client || snapData?.clientName || snap?.data?.accounting?.[1] || ""
          )
            .toLowerCase()
            .trim();
          if (snapRef && snapRef === alertRef && alertSupplier && snapSupplier && alertSupplier === snapSupplier) {
            isMatch = true;
          }
        }
      } else if (isAlertCrm && isRowCrm && crmIdentity) {
        const snapCrm = snap ? resolveCrmSnapshotIdentity_(snap, row.alertType) : null;
        if (matchCrmSnapshotIdentities_(crmIdentity, snapCrm, activeStartsMap, String(row.fingerprintHash || row.id || row.rowIndex || "")).matched) {
          isMatch = true;
        }
      }

      if (isMatch) matched.push(row);
    }

    return matched;
  } catch {
    return [];
  }
}

export function compressOptionsJSON_(jsonStr) {
  if (!jsonStr) return jsonStr;
  try {
    const options = JSON.parse(jsonStr);
    if (!Array.isArray(options)) return jsonStr;

    const seenJobs = new Set();
    const compressed = options.map(opt => {
      if (!opt.jobRow || !opt.jobRowsData) return opt;
      if (seenJobs.has(opt.jobRow)) {
        const { jobRowsData, ...rest } = opt;
        return rest;
      }
      seenJobs.add(opt.jobRow);
      return opt;
    });

    return JSON.stringify(compressed, (k, v) => (v === "" || v === null) ? undefined : v);
  } catch (e) {
    return jsonStr;
  }
}

export async function updateAlertMemoryCacheInPlace(automationCommanderSheetId, updateFn) {
  const now = Date.now();
  let cache = _alertMemoryMemoryCache;
  if (cache) {
    updateFn(cache);
    _alertMemoryMemoryCache = cache;
    _alertMemoryCachedAt = now;
  }
}

function parseAppendedStartRow_(updatedRange, cache) {
  if (typeof updatedRange === "string") {
    const match = updatedRange.match(/![A-Z]+(\d+)/i);
    if (match && match[1]) {
      const parsedRow = parseInt(match[1], 10);
      if (Number.isFinite(parsedRow) && parsedRow >= 2) {
        return parsedRow;
      }
    }
  }
  if (Array.isArray(cache) && cache.length > 0) {
    const maxRow = cache.reduce((max, r) => Math.max(max, Number(r?.rowIndex) || 0), 1);
    return Math.max(maxRow + 1, cache.length + 2);
  }
  return 2;
}

function shouldSyncPmaTasksMirror_() {
  const v = String(process.env.PULSE_SYNC_NORMALIZED_MIRROR_TABLES || "").trim().toLowerCase();
  return v === "true" || v === "1";
}

async function syncPmaTaskRowsToSupabase_(sb, sbRows) {
  if (!shouldSyncPmaTasksMirror_() || !sb || !Array.isArray(sbRows) || sbRows.length === 0) return;
  try {
    const tasksToUpsert = [];
    const hashesToRemoveFromTasks = [];
    for (const r of sbRows) {
      const fp = r.fingerprint_hash;
      if (!fp) continue;
      if (r.status === "task") {
        let parsedSnap = {};
        try {
          if (r.data_snapshot) parsedSnap = JSON.parse(r.data_snapshot);
        } catch (_) { }
        tasksToUpsert.push({
          fingerprint_hash: fp,
          task_key: parsedSnap.taskKey || `${r.client_name || ""}||${r.alert_type || ""}||${fp}`,
          client_name: r.client_name || "",
          alert_type: r.alert_type || "",
          alert_summary: r.alert_summary || "",
          task_note: parsedSnap.taskNote || r.ignore_reason || "",
          status: "task",
          snoozed_until: parsedSnap.snoozedUntil || "",
          created_by_email: parsedSnap.createdByEmail || "",
          created_by_name: parsedSnap.createdByName || "",
          is_admin_only: Boolean(parsedSnap.isAdminOnly),
          data_snapshot: parsedSnap,
        });
      } else {
        hashesToRemoveFromTasks.push(fp);
      }
    }
    if (tasksToUpsert.length > 0) {
      for (let i = 0; i < tasksToUpsert.length; i += 200) {
        const { error: upErr } = await sb.from("pma_tasks").upsert(tasksToUpsert.slice(i, i + 200), { onConflict: "fingerprint_hash" });
        if (upErr) console.warn("[syncPmaTaskRowsToSupabase_] pma_tasks upsert warning:", upErr.message);
      }
    }
    if (hashesToRemoveFromTasks.length > 0) {
      for (let i = 0; i < hashesToRemoveFromTasks.length; i += 200) {
        const { error: delErr } = await sb.from("pma_tasks").delete().in("fingerprint_hash", hashesToRemoveFromTasks.slice(i, i + 200));
        if (delErr) console.warn("[syncPmaTaskRowsToSupabase_] pma_tasks delete warning:", delErr.message);
      }
    }
  } catch (err) {
    console.warn("⚠️ syncPmaTaskRowsToSupabase_ warning:", err.message);
  }
}

export async function appendAlertMemoryRow(sheets, automationCommanderSheetId, payload, options = {}) {
  const skipPulseAlertsMirror = Boolean(options?.skipPulseAlertsMirror || payload?._skipPulseAlertsMirror);
  let {
    fingerprintHash, alertType, clientName, alertSummary,
    cachedOptionsJSON, status, ignoreReason, dataSnapshot, category,
  } = payload;

  const targetStatus = status || "cached";
  if ((targetStatus === "cached" || targetStatus === "pending_automation") && fingerprintHash) {
    const handledMap = await readHandledAlertHashes(sheets, automationCommanderSheetId, false);
    const existingHandled = handledMap[fingerprintHash];
    if (existingHandled === "accepted" || existingHandled === "ignored" || existingHandled === "task" || existingHandled === "task_resolved") {
      console.log(`  🛡️ [appendAlertMemoryRow] Skipping append for ${fingerprintHash} — already handled with status "${existingHandled}"`);
      return {
        ...payload,
        fingerprintHash,
        status: existingHandled,
      };
    }
  }

  cachedOptionsJSON = compressOptionsJSON_(cachedOptionsJSON);

  if (alertType === "expense" || alertType === "expenseDashboardDiscr") {
    alertType = payload.expenseCategoryType === "passthrough" ? "passThroughDashboardDiscr" : "contractorsDashboardDiscr";
  }
  if (alertType === "crm") alertType = "crmPipeAppDiscr";

  const now = new Date().toISOString();
  const firstSeen = payload.firstSeen || now;
  const lastSeen = payload.lastSeen || now;
  const lastRechecked = payload.lastRechecked || now;
  const normalizedCategory = normalizeCategoryForType(alertType, category);

  const supabaseActive = await isSupabaseControlPlaneActive();

  if (isSupabaseConfigured() && fingerprintHash) {
    try {
      const sb = getSupabaseAdmin();
      if (sb) {
        const { loadClientsAlertsExecModeMap, syncAlertMemoryRowsToPulseAlerts } = await import("./relationalAlertsService.js");
        const modeMap = await loadClientsAlertsExecModeMap(sb);
        const isRelOnly = modeMap.relationalOnlyClientNamesLower.has(String(clientName || "").trim().toLowerCase());
        const skipLegacyWrite = isRelOnly || isBeyondLegacyGridCapRow_(payload, dataSnapshot);

        if (!skipLegacyWrite && (targetStatus === "cached" || targetStatus === "pending_automation")) {
          const { data: existingRow } = await sb
            .from("alert_memory")
            .select("status, ignore_reason, first_seen, sheet_row_index")
            .eq("fingerprint_hash", fingerprintHash)
            .maybeSingle();
          if (existingRow && ["accepted", "ignored", "task", "task_resolved"].includes(existingRow.status)) {
            console.log(`  🛡️ [appendAlertMemoryRow] Supabase guard: preserving handled status "${existingRow.status}" for ${fingerprintHash}`);
            await updateHandledAlertHash(automationCommanderSheetId, fingerprintHash, existingRow.status);
            return {
              ...payload,
              rowIndex: existingRow.sheet_row_index ?? null,
              fingerprintHash,
              status: existingRow.status,
              ignoreReason: existingRow.ignore_reason || ignoreReason || "",
              firstSeen: existingRow.first_seen || firstSeen,
            };
          }
        }
        const sbRow = {
          fingerprint_hash: fingerprintHash,
          alert_type: alertType || "",
          client_name: clientName || "",
          alert_summary: alertSummary || "",
          cached_options_json: cachedOptionsJSON || "",
          status: targetStatus,
          ignore_reason: ignoreReason || "",
          first_seen: firstSeen,
          last_seen: lastSeen,
          last_rechecked: lastRechecked,
          data_snapshot: dataSnapshot || "",
          category: normalizedCategory,
        };
        if (!skipLegacyWrite) {
          const [{ error: upsertErr }] = await Promise.all([
            sb.from("alert_memory").upsert(sbRow, { onConflict: "fingerprint_hash" }),
            syncPmaTaskRowsToSupabase_(sb, [sbRow]),
          ]);
          if (upsertErr) {
            throw new Error(upsertErr.message || "alert_memory upsert failed");
          }
        } else {
          await syncPmaTaskRowsToSupabase_(sb, [sbRow]);
        }
        if (!skipPulseAlertsMirror) {
          await syncAlertMemoryRowsToPulseAlerts({ sb, rows: [sbRow] });
        }
      }
    } catch (sbErr) {
      console.warn("⚠️ Supabase appendAlertMemoryRow upsert warning:", sbErr.message);
      throw sbErr;
    }
  }

  const isHandledStatus = Boolean(
    fingerprintHash &&
    (targetStatus === "accepted" || targetStatus === "ignored" || targetStatus === "task" || targetStatus === "superseded" || targetStatus === "task_resolved")
  );
  const constructedRow = {
    ...payload,
    rowIndex: payload?.rowIndex ?? null,
    fingerprintHash: fingerprintHash || "",
    alertType: alertType || "",
    clientName: clientName || "",
    alertSummary: alertSummary || "",
    cachedOptionsJSON: cachedOptionsJSON || "",
    status: targetStatus,
    ignoreReason: ignoreReason || "",
    firstSeen,
    lastSeen,
    lastRechecked,
    dataSnapshot: dataSnapshot || "",
    category: normalizedCategory,
  };
  await Promise.all([
    isHandledStatus
      ? updateHandledAlertHash(automationCommanderSheetId, fingerprintHash, targetStatus)
      : Promise.resolve(),
    updateAlertMemoryCacheInPlace(automationCommanderSheetId, (cache) => {
      const existingIdx = fingerprintHash ? cache.findIndex(r => r.fingerprintHash === fingerprintHash) : -1;
      if (existingIdx !== -1) {
        cache[existingIdx] = { ...cache[existingIdx], ...constructedRow };
      } else {
        cache.push(constructedRow);
      }
    }),
  ]);
  return constructedRow;
}

export async function appendAlertMemoryRowsBatch(sheets, automationCommanderSheetId, items, options = {}) {
  const skipPulseAlertsMirror = Boolean(options?.skipPulseAlertsMirror);
  if (!items || items.length === 0) return [];
  const handledMap = await readHandledAlertHashes(sheets, automationCommanderSheetId, false);
  let filteredInputItems = items.filter(item => {
    const st = item.status || "cached";
    if ((st === "cached" || st === "pending_automation") && item.fingerprintHash) {
      const existingHandled = handledMap[item.fingerprintHash];
      if (existingHandled === "accepted" || existingHandled === "ignored" || existingHandled === "task" || existingHandled === "task_resolved") {
        console.log(`  🛡️ [appendAlertMemoryRowsBatch] Skipping append for ${item.fingerprintHash} — already handled with status "${existingHandled}"`);
        return false;
      }
    }
    return true;
  });

  if (isSupabaseConfigured() && filteredInputItems.length > 0) {
    try {
      const sb = getSupabaseAdmin();
      if (sb) {
        const candidateHashes = filteredInputItems
          .filter(x => (!x.status || x.status === "cached" || x.status === "pending_automation") && x.fingerprintHash)
          .map(x => x.fingerprintHash);
        if (candidateHashes.length > 0) {
          const existingRows = [];
          for (let i = 0; i < candidateHashes.length; i += 200) {
            const chunk = candidateHashes.slice(i, i + 200);
            const { data: chunkRows } = await sb
              .from("alert_memory")
              .select("fingerprint_hash, status")
              .in("fingerprint_hash", chunk)
              .in("status", ["accepted", "ignored", "task", "task_resolved"]);
            if (Array.isArray(chunkRows) && chunkRows.length > 0) {
              existingRows.push(...chunkRows);
            }
          }
          if (existingRows.length > 0) {
            const sbHandledSet = new Set(existingRows.map(r => r.fingerprint_hash));
            filteredInputItems = filteredInputItems.filter(item => {
              if (sbHandledSet.has(item.fingerprintHash)) {
                console.log(`  🛡️ [appendAlertMemoryRowsBatch] Supabase guard: skipping append for handled hash ${item.fingerprintHash}`);
                return false;
              }
              return true;
            });
          }
        }
      }
    } catch (sbGuardErr) {
      console.warn("⚠️ Supabase appendAlertMemoryRowsBatch guard warning:", sbGuardErr.message);
    }
  }

  if (filteredInputItems.length === 0) return [];

  const now = new Date().toISOString();
  const normalizedItems = filteredInputItems.map(payload => {
    let {
      fingerprintHash, alertType, clientName, alertSummary,
      cachedOptionsJSON, status, ignoreReason, dataSnapshot, category,
    } = payload;

    cachedOptionsJSON = compressOptionsJSON_(cachedOptionsJSON);

    if (alertType === "expense" || alertType === "expenseDashboardDiscr") {
      alertType = payload.expenseCategoryType === "passthrough" ? "passThroughDashboardDiscr" : "contractorsDashboardDiscr";
    }
    if (alertType === "crm") alertType = "crmPipeAppDiscr";

    const firstSeen = payload.firstSeen || now;
    const lastSeen = payload.lastSeen || now;
    const lastRechecked = payload.lastRechecked || now;
    const normalizedCategory = normalizeCategoryForType(alertType, category);

    return {
      rowValues: [
        fingerprintHash, alertType, clientName, alertSummary,
        cachedOptionsJSON, status, ignoreReason || "", firstSeen, lastSeen,
        lastRechecked,
        dataSnapshot || "",
        normalizedCategory,
      ],
      rowObj: {
        ...payload,
        fingerprintHash: fingerprintHash || "",
        alertType: alertType || "",
        clientName: clientName || "",
        alertSummary: alertSummary || "",
        cachedOptionsJSON: cachedOptionsJSON || "",
        status: status || "cached",
        ignoreReason: ignoreReason || "",
        firstSeen,
        lastSeen,
        lastRechecked,
        dataSnapshot: dataSnapshot || "",
        category: normalizedCategory,
      },
    };
  });

  let sbRowsByHash = {};
  if (isSupabaseConfigured()) {
    try {
      const sb = getSupabaseAdmin();
      if (sb) {
        const sbRows = normalizedItems
          .filter(x => x.rowObj.fingerprintHash)
          .map(({ rowObj }) => {
            const row = {
              fingerprint_hash: rowObj.fingerprintHash,
              alert_type: rowObj.alertType,
              client_name: rowObj.clientName,
              alert_summary: rowObj.alertSummary,
              cached_options_json: rowObj.cachedOptionsJSON,
              status: rowObj.status,
              ignore_reason: rowObj.ignoreReason,
              first_seen: rowObj.firstSeen,
              last_seen: rowObj.lastSeen,
              last_rechecked: rowObj.lastRechecked,
              data_snapshot: rowObj.dataSnapshot,
              category: rowObj.category,
            };
            sbRowsByHash[rowObj.fingerprintHash] = row;
            return row;
          });
        if (sbRows.length > 0) {
          const { loadClientsAlertsExecModeMap, syncAlertMemoryRowsToPulseAlerts } = await import("./relationalAlertsService.js");
          const modeMap = await loadClientsAlertsExecModeMap(sb);
          const legacyWriteRows = sbRows.filter(
            (r) => !modeMap.relationalOnlyClientNamesLower.has(String(r.client_name || "").trim().toLowerCase()) && !isBeyondLegacyGridCapRow_(null, r.data_snapshot)
          );
          if (legacyWriteRows.length > 0) {
            const { error: sbUpsertErr } = await sb.from("alert_memory").upsert(legacyWriteRows, { onConflict: "fingerprint_hash" });
            if (sbUpsertErr) {
              throw new Error(sbUpsertErr.message || "alert_memory batch upsert failed");
            }
          }
          await syncPmaTaskRowsToSupabase_(sb, sbRows);
          if (!skipPulseAlertsMirror) {
            await syncAlertMemoryRowsToPulseAlerts({ sb, rows: sbRows });
          }
        }
      }
    } catch (sbErr) {
      console.warn("⚠️ Supabase appendAlertMemoryRowsBatch warning:", sbErr.message);
      throw sbErr;
    }
  }

  const handledStatusByHashEarly = {};
  for (const item of normalizedItems) {
    const fp = item.rowObj.fingerprintHash;
    const st = item.rowObj.status;
    if (fp && st && st !== "cached" && st !== "pending_automation") {
      handledStatusByHashEarly[fp] = st;
    }
  }
  if (Object.keys(handledStatusByHashEarly).length > 0) {
    await updateHandledAlertHashesBatch(automationCommanderSheetId, handledStatusByHashEarly);
  }

  const constructedRows = normalizedItems.map(({ rowObj }) => ({
    ...rowObj,
    rowIndex: rowObj.rowIndex ?? null,
  }));
  await updateAlertMemoryCacheInPlace(automationCommanderSheetId, (cache) => {
    for (const fullRow of constructedRows) {
      const existingIdx = fullRow.fingerprintHash
        ? cache.findIndex(r => r.fingerprintHash === fullRow.fingerprintHash)
        : -1;
      if (existingIdx !== -1) {
        cache[existingIdx] = { ...cache[existingIdx], ...fullRow };
      } else {
        cache.push(fullRow);
      }
    }
  });
  return constructedRows;
}

export function resolveAlertMemoryLastSeen_({ preserveLastSeen = false, preservedHandled = false, existingLastSeen = "", now = "" } = {}) {
  if ((preserveLastSeen || preservedHandled) && existingLastSeen) {
    return existingLastSeen;
  }
  return now || new Date().toISOString();
}

export async function updateAlertMemoryRow(sheets, automationCommanderSheetId, rowIndex, updates, options = {}) {
  const { preserveHandledStatus, preserveLastSeen, _previousFingerprintHash, _skipPulseAlertsMirror, ...cleanUpdates } = updates || {};
  const skipPulseAlertsMirror = Boolean(options?.skipPulseAlertsMirror || _skipPulseAlertsMirror);
  let effectiveStatus = cleanUpdates.status;
  let preservedHandled = false;
  if (preserveHandledStatus && (effectiveStatus === "cached" || effectiveStatus === "pending_automation") && cleanUpdates.fingerprintHash) {
    const handledMap = await readHandledAlertHashes(sheets, automationCommanderSheetId, false);
    const existingHandled = handledMap[cleanUpdates.fingerprintHash] || (_previousFingerprintHash ? handledMap[_previousFingerprintHash] : undefined);
    if (existingHandled === "accepted" || existingHandled === "ignored" || existingHandled === "task" || existingHandled === "task_resolved") {
      console.log(`  🛡️ [updateAlertMemoryRow] Preserving handled status "${existingHandled}" for ${cleanUpdates.fingerprintHash} (row ${rowIndex}) instead of overwriting to "${effectiveStatus}"`);
      effectiveStatus = existingHandled;
      preservedHandled = true;
    }
  }
  const compressedOptions = compressOptionsJSON_(cleanUpdates.cachedOptionsJSON);
  const now = new Date().toISOString();
  const firstSeenVal = cleanUpdates.firstSeen || now;
  const shouldPreserveLastSeen = Boolean(preserveLastSeen || preservedHandled);
  const lastSeenVal = resolveAlertMemoryLastSeen_({
    preserveLastSeen,
    preservedHandled,
    existingLastSeen: cleanUpdates.lastSeen,
    now,
  });
  const lastRecheckedVal = cleanUpdates.lastRechecked || now;
  const targetCategory = normalizeCategoryForType(cleanUpdates.alertType, cleanUpdates.category);
  const values = [
    cleanUpdates.fingerprintHash,
    cleanUpdates.alertType,
    cleanUpdates.clientName,
    cleanUpdates.alertSummary,
    compressedOptions,
    effectiveStatus,
    cleanUpdates.ignoreReason || "",
    firstSeenVal,
    lastSeenVal,
    lastRecheckedVal,
    cleanUpdates.dataSnapshot || "",
    targetCategory,
  ];

  // Update in-memory and Redis caches immediately (before slow Supabase/Sheets network I/O)
  const targetFp = cleanUpdates.fingerprintHash || _previousFingerprintHash || "";
  let detectedOldHash = _previousFingerprintHash || (_alertMemoryMemoryCache ? (_alertMemoryMemoryCache.find(r => (targetFp && r.fingerprintHash === targetFp) || (rowIndex != null && r.rowIndex === rowIndex))?.fingerprintHash || "") : "");
  await updateAlertMemoryCacheInPlace(automationCommanderSheetId, (cache) => {
    let idx = targetFp ? cache.findIndex(r => r.fingerprintHash === targetFp) : -1;
    if (idx === -1 && rowIndex != null) {
      idx = cache.findIndex(r => r.rowIndex === rowIndex);
    }
    if (idx !== -1) {
      if (!detectedOldHash && cache[idx]?.fingerprintHash) {
        detectedOldHash = cache[idx].fingerprintHash;
      }
      cache[idx] = {
        ...cache[idx],
        ...cleanUpdates,
        status: effectiveStatus,
        cachedOptionsJSON: compressedOptions !== undefined ? compressedOptions : cache[idx].cachedOptionsJSON,
        firstSeen: cleanUpdates.firstSeen || cache[idx].firstSeen || firstSeenVal,
        lastSeen: shouldPreserveLastSeen ? (cleanUpdates.lastSeen || cache[idx].lastSeen || now) : now,
        lastRechecked: lastRecheckedVal,
        category: targetCategory || cache[idx].category || "discrepancy",
        rowIndex: rowIndex ?? cache[idx].rowIndex ?? null,
      };
    } else if (cleanUpdates.fingerprintHash) {
      cache.push({
        ...cleanUpdates,
        status: effectiveStatus,
        cachedOptionsJSON: compressedOptions || "",
        firstSeen: firstSeenVal,
        lastSeen: lastSeenVal,
        lastRechecked: lastRecheckedVal,
        category: targetCategory || "discrepancy",
        rowIndex: rowIndex ?? null,
      });
    }
  });
  const oldHash = (detectedOldHash && cleanUpdates.fingerprintHash && detectedOldHash !== cleanUpdates.fingerprintHash) ? detectedOldHash : "";
  const oldStatus = "superseded";
  const supabaseActive = await isSupabaseControlPlaneActive();
  const rowIoTasks = [];

  if (cleanUpdates.fingerprintHash || oldHash) {
    const statusByHash = {};
    if (cleanUpdates.fingerprintHash) statusByHash[cleanUpdates.fingerprintHash] = effectiveStatus;
    if (oldHash) statusByHash[oldHash] = oldStatus;
    rowIoTasks.push(updateHandledAlertHashesBatch(automationCommanderSheetId, statusByHash));
  }

  if (isSupabaseConfigured() && (cleanUpdates.fingerprintHash || oldHash)) {
    rowIoTasks.push((async () => {
      try {
        const sb = getSupabaseAdmin();
        if (sb) {
          const { loadClientsAlertsExecModeMap, syncAlertMemoryRowsToPulseAlerts } = await import("./relationalAlertsService.js");
          const modeMap = await loadClientsAlertsExecModeMap(sb);
          const isRelOnly = modeMap.relationalOnlyClientNamesLower.has(String(cleanUpdates.clientName || "").trim().toLowerCase());
          const skipLegacyWrite = isRelOnly || isBeyondLegacyGridCapRow_(cleanUpdates, cleanUpdates.dataSnapshot);
          const subTasks = [];
          let sbRow = null;
          if (cleanUpdates.fingerprintHash) {
            sbRow = {
              fingerprint_hash: cleanUpdates.fingerprintHash,
              alert_type: cleanUpdates.alertType || "",
              client_name: cleanUpdates.clientName || "",
              alert_summary: cleanUpdates.alertSummary || "",
              cached_options_json: compressedOptions || "",
              status: effectiveStatus || "cached",
              ignore_reason: cleanUpdates.ignoreReason || "",
              first_seen: firstSeenVal,
              last_seen: lastSeenVal,
              last_rechecked: lastRecheckedVal,
              data_snapshot: cleanUpdates.dataSnapshot || "",
              category: targetCategory,
              ...(rowIndex != null ? { sheet_row_index: rowIndex } : {}),
            };
            if (!skipLegacyWrite) {
              subTasks.push(sb.from("alert_memory").upsert(sbRow, { onConflict: "fingerprint_hash" }));
            }
            subTasks.push(syncPmaTaskRowsToSupabase_(sb, [sbRow]));
          }
          if (oldHash) {
            if (!skipLegacyWrite) {
              subTasks.push(
                sb
                  .from("alert_memory")
                  .update({
                    status: oldStatus || "superseded",
                    ignore_reason: cleanUpdates.ignoreReason || "",
                    last_seen: lastSeenVal,
                    last_rechecked: lastRecheckedVal,
                  })
                  .eq("fingerprint_hash", oldHash)
              );
            }
            if (shouldSyncPmaTasksMirror_()) {
              subTasks.push(sb.from("pma_tasks").delete().eq("fingerprint_hash", oldHash));
            }
          }
          if (subTasks.length > 0) {
            const results = await Promise.all(subTasks);
            for (const r of results) {
              if (r?.error) {
                throw new Error(r.error.message || "alert_memory update failed");
              }
            }
          }
          if (!skipPulseAlertsMirror) {
            await syncAlertMemoryRowsToPulseAlerts({
              sb,
              rows: sbRow ? [sbRow] : [],
              supersededHashes: oldHash ? [oldHash] : [],
            });
          }
        }
      } catch (sbErr) {
        console.warn("⚠️ Supabase updateAlertMemoryRow warning:", sbErr.message);
        throw sbErr;
      }
    })());
  }

  if (rowIoTasks.length > 0) {
    await Promise.all(rowIoTasks);
  }
}

export async function updateAlertMemoryRowsBatch(sheets, automationCommanderSheetId, updateItems, options = {}) {
  const skipPulseAlertsMirror = Boolean(options?.skipPulseAlertsMirror);
  if (!updateItems || updateItems.length === 0) return;
  const handledMap = await readHandledAlertHashes(sheets, automationCommanderSheetId, false);
  const now = new Date().toISOString();
  const normalizedUpdateItems = updateItems.map(({ rowIndex, updates }) => {
    const { preserveHandledStatus, preserveLastSeen, _previousFingerprintHash, ...cleanUpdates } = updates || {};
    let effectiveStatus = cleanUpdates.status;
    let preservedHandled = false;
    if (preserveHandledStatus !== false && (preserveHandledStatus || effectiveStatus === "cached" || effectiveStatus === "pending_automation") && cleanUpdates.fingerprintHash) {
      const existingHandled = handledMap[cleanUpdates.fingerprintHash] || (_previousFingerprintHash ? handledMap[_previousFingerprintHash] : undefined);
      if ((effectiveStatus === "cached" || effectiveStatus === "pending_automation") && (existingHandled === "accepted" || existingHandled === "ignored" || existingHandled === "task" || existingHandled === "task_resolved")) {
        console.log(`  🛡️ [updateAlertMemoryRowsBatch] Preserving handled status "${existingHandled}" for ${cleanUpdates.fingerprintHash} (row ${rowIndex}) instead of overwriting to "${effectiveStatus}"`);
        effectiveStatus = existingHandled;
        preservedHandled = true;
      }
    }
    const shouldPreserveLastSeen = Boolean(preserveLastSeen || preservedHandled);
    const effectiveLastSeen = resolveAlertMemoryLastSeen_({
      preserveLastSeen,
      preservedHandled,
      existingLastSeen: cleanUpdates.lastSeen,
      now,
    });
    return {
      rowIndex,
      previousFingerprintHash: _previousFingerprintHash || "",
      shouldPreserveLastSeen,
      effectiveLastSeen,
      updates: {
        ...cleanUpdates,
        status: effectiveStatus,
      },
    };
  });
  const data = normalizedUpdateItems.map(({ rowIndex, updates, effectiveLastSeen }) => {
    const compressedOptions = compressOptionsJSON_(updates.cachedOptionsJSON);
    const targetCategory = normalizeCategoryForType(updates.alertType, updates.category);
    const values = [
      updates.fingerprintHash,
      updates.alertType,
      updates.clientName,
      updates.alertSummary,
      compressedOptions,
      updates.status,
      updates.ignoreReason || "",
      updates.firstSeen || now,
      effectiveLastSeen,
      updates.lastRechecked || now,
      updates.dataSnapshot || "",
      targetCategory,
    ];
    return {
      range: `${ALERT_MEMORY_TAB}!A${rowIndex}:L${rowIndex}`,
      values: [values],
    };
  });

  // Update in-memory and Redis caches immediately (before slow Supabase/Sheets network I/O)
  const oldHashToStatus = {};
  const statusByHash = {};
  for (const item of normalizedUpdateItems) {
    const newHash = item.updates?.fingerprintHash;
    if (newHash) {
      statusByHash[newHash] = item.updates.status;
    }
    if (item.previousFingerprintHash && newHash && item.previousFingerprintHash !== newHash) {
      oldHashToStatus[item.previousFingerprintHash] = item.updates.status === "cached" ? "superseded" : item.updates.status;
    }
  }
  await updateAlertMemoryCacheInPlace(automationCommanderSheetId, (cache) => {
    for (const item of normalizedUpdateItems) {
      const targetFp = item.updates?.fingerprintHash || item.previousFingerprintHash || "";
      let idx = targetFp ? cache.findIndex(r => r.fingerprintHash === targetFp) : -1;
      if (idx === -1 && item.rowIndex != null) {
        idx = cache.findIndex(r => r.rowIndex === item.rowIndex);
      }
      if (idx !== -1) {
        const cachedOldHash = cache[idx]?.fingerprintHash;
        if (cachedOldHash && item.updates?.fingerprintHash && cachedOldHash !== item.updates.fingerprintHash) {
          oldHashToStatus[cachedOldHash] = item.updates.status === "cached" ? "superseded" : item.updates.status;
        }
        const compressedOpts = compressOptionsJSON_(item.updates?.cachedOptionsJSON);
        cache[idx] = {
          ...cache[idx],
          ...item.updates,
          cachedOptionsJSON: compressedOpts !== undefined ? compressedOpts : cache[idx].cachedOptionsJSON,
          firstSeen: item.updates?.firstSeen || cache[idx].firstSeen || now,
          lastSeen: item.shouldPreserveLastSeen ? (item.updates?.lastSeen || cache[idx].lastSeen || now) : now,
          lastRechecked: item.updates?.lastRechecked || now,
          rowIndex: item.rowIndex ?? cache[idx].rowIndex ?? null,
        };
      }
    }
  });

  const supabaseActive = await isSupabaseControlPlaneActive();
  const validSheetData = data.filter((_, i) => {
    const rIdx = normalizedUpdateItems[i]?.rowIndex;
    return rIdx != null && rIdx !== "" && Number.isFinite(Number(rIdx)) && Number(rIdx) >= 2;
  });

  const batchIoTasks = [
    updateHandledAlertHashesBatch(automationCommanderSheetId, { ...statusByHash, ...oldHashToStatus }),
  ];

  if (isSupabaseConfigured()) {
    batchIoTasks.push((async () => {
      try {
        const sb = getSupabaseAdmin();
        if (sb) {
          const sbRowsByHash = new Map();
          for (const { rowIndex, updates, effectiveLastSeen } of normalizedUpdateItems) {
            if (!updates?.fingerprintHash) continue;
            sbRowsByHash.set(updates.fingerprintHash, {
              fingerprint_hash: updates.fingerprintHash,
              alert_type: updates.alertType || "",
              client_name: updates.clientName || "",
              alert_summary: updates.alertSummary || "",
              cached_options_json: compressOptionsJSON_(updates.cachedOptionsJSON) || "",
              status: updates.status || "cached",
              ignore_reason: updates.ignoreReason || "",
              first_seen: updates.firstSeen || now,
              last_seen: effectiveLastSeen,
              last_rechecked: updates.lastRechecked || now,
              data_snapshot: updates.dataSnapshot || "",
              category: normalizeCategoryForType(updates.alertType, updates.category),
              ...(rowIndex != null ? { sheet_row_index: rowIndex } : {}),
            });
          }
          const sbRows = [...sbRowsByHash.values()];
          const { loadClientsAlertsExecModeMap, syncAlertMemoryRowsToPulseAlerts } = await import("./relationalAlertsService.js");
          const modeMap = await loadClientsAlertsExecModeMap(sb);
          const legacyWriteRows = sbRows.filter(
            (r) => !modeMap.relationalOnlyClientNamesLower.has(String(r.client_name || "").trim().toLowerCase()) && !isBeyondLegacyGridCapRow_(null, r.data_snapshot)
          );
          const subTasks = [];
          if (legacyWriteRows.length > 0) {
            for (let i = 0; i < legacyWriteRows.length; i += 200) {
              subTasks.push(sb.from("alert_memory").upsert(legacyWriteRows.slice(i, i + 200), { onConflict: "fingerprint_hash" }));
            }
          }
          if (sbRows.length > 0) {
            subTasks.push(syncPmaTaskRowsToSupabase_(sb, sbRows));
          }
          const oldHashesByStatus = {};
          const oldHashesToRemoveFromTasks = [];
          for (const [oldHash] of Object.entries(oldHashToStatus)) {
            const stKey = "superseded";
            if (!oldHashesByStatus[stKey]) oldHashesByStatus[stKey] = [];
            oldHashesByStatus[stKey].push(oldHash);
            oldHashesToRemoveFromTasks.push(oldHash);
          }
          for (const [stKey, hashes] of Object.entries(oldHashesByStatus)) {
            for (let i = 0; i < hashes.length; i += 200) {
              subTasks.push(
                sb
                  .from("alert_memory")
                  .update({ status: stKey, last_seen: now, last_rechecked: now })
                  .in("fingerprint_hash", hashes.slice(i, i + 200))
              );
            }
          }
          if (oldHashesToRemoveFromTasks.length > 0 && shouldSyncPmaTasksMirror_()) {
            for (let i = 0; i < oldHashesToRemoveFromTasks.length; i += 200) {
              subTasks.push(
                sb.from("pma_tasks").delete().in("fingerprint_hash", oldHashesToRemoveFromTasks.slice(i, i + 200))
              );
            }
          }
          if (subTasks.length > 0) {
            const results = await Promise.all(subTasks);
            for (const r of results) {
              if (r?.error) {
                throw new Error(r.error.message || "alert_memory batch update failed");
              }
            }
          }
          if (!skipPulseAlertsMirror) {
            await syncAlertMemoryRowsToPulseAlerts({
              sb,
              rows: sbRows,
              supersededHashes: oldHashesToRemoveFromTasks,
            });
          }
        }
      } catch (sbErr) {
        console.warn("⚠️ Supabase updateAlertMemoryRowsBatch warning:", sbErr.message);
        throw sbErr;
      }
    })());
  }

  await Promise.all(batchIoTasks);
}

export async function compactAlertMemory(sheets, automationCommanderSheetId, options = {}) {
  const { dryRun = false, force = false } = options;
  console.log(`[compactAlertMemory] Starting compaction for Automation Commander ${automationCommanderSheetId} (dryRun=${dryRun})...`);

  const existingRows = await readAlertMemory(sheets, automationCommanderSheetId, { bypassCache: true, rawLegacyOnly: true });

  if (existingRows.length === 0) {
    console.log(`[compactAlertMemory] AlertMemory is empty. Nothing to compact.`);
    return { originalRows: 0, keptRows: 0, prunedRows: 0 };
  }

  const now = Date.now();
  const DAY_MS = 24 * 60 * 60 * 1000;

  const kept = [];
  let prunedCount = 0;
  let optionsClearedCount = 0;

  for (const r of existingRows) {
    const status = r.status || "cached";
    const lastDate = new Date(r.lastRechecked || r.lastSeen || r.firstSeen || 0).getTime();
    const ageDays = (now - lastDate) / DAY_MS;

    let shouldKeep = false;

    if (status === "task" || status === "pending_automation") {
      shouldKeep = true;
    } else if (status === "cached") {
      // Retain active/recent cached fingerprints; prune orphaned cached entries unseen for >90 days
      shouldKeep = !Number.isFinite(ageDays) || ageDays <= 90;
    } else if (status === "accepted" || status === "ignored") {
      // 100% protection against resurrection for accepted or ignored items
      shouldKeep = true;
    } else if (status === "superseded") {
      if (r.ignoreReason) {
        // Preserves historical ignore reason if alert recurs
        shouldKeep = true;
      } else {
        // Transient duplicate fingerprint from sweeps; keep recent 7 days only
        shouldKeep = ageDays <= 7;
      }
    } else if (status === "task_resolved") {
      shouldKeep = ageDays <= 60;
    } else if (status === "auto_resolved") {
      shouldKeep = ageDays <= 30;
    } else {
      shouldKeep = ageDays <= 30;
    }

    if (shouldKeep) {
      const compactRow = { ...r };
      // Strip bulky options dropdown data on inactive rows (keep active cached & pending_automation options)
      if (status !== "cached" && status !== "pending_automation") {
        if (compactRow.cachedOptionsJSON) {
          optionsClearedCount++;
          compactRow.cachedOptionsJSON = "";
        }
      }
      kept.push(compactRow);
    } else {
      prunedCount++;
    }
  }

  // Deduplicate rows that share the exact same fingerprintHash + clientName + alertType
  const statusRank = (s) => {
    if (s === "accepted" || s === "ignored" || s === "task" || s === "task_resolved") return 3;
    if (s === "cached" || s === "pending_automation") return 2;
    return 1;
  };
  const dedupedByKey = new Map();
  const dedupedKept = [];
  for (const row of kept) {
    if (!row.fingerprintHash) {
      dedupedKept.push(row);
      continue;
    }
    const key = `${row.fingerprintHash}:::${row.clientName}:::${row.alertType}`;
    if (!dedupedByKey.has(key)) {
      dedupedByKey.set(key, row);
      dedupedKept.push(row);
      continue;
    }
    prunedCount++;
    const existing = dedupedByKey.get(key);
    const exRank = statusRank(existing.status);
    const newRank = statusRank(row.status);
    let winner = existing;
    let loser = row;
    if (
      newRank > exRank ||
      (newRank === exRank && !existing.ignoreReason && row.ignoreReason) ||
      (newRank === exRank && !existing.cachedOptionsJSON && row.cachedOptionsJSON)
    ) {
      winner = { ...row };
      loser = existing;
    } else {
      winner = { ...existing };
    }
    const exFirst = existing.firstSeen ? new Date(existing.firstSeen).getTime() : Infinity;
    const newFirst = row.firstSeen ? new Date(row.firstSeen).getTime() : Infinity;
    if (Number.isFinite(newFirst) && newFirst < exFirst) {
      winner.firstSeen = row.firstSeen;
    } else if (Number.isFinite(exFirst)) {
      winner.firstSeen = existing.firstSeen;
    }
    const exLast = existing.lastSeen ? new Date(existing.lastSeen).getTime() : 0;
    const newLast = row.lastSeen ? new Date(row.lastSeen).getTime() : 0;
    winner.lastSeen = newLast > exLast ? row.lastSeen : existing.lastSeen;
    const exRecheck = existing.lastRechecked ? new Date(existing.lastRechecked).getTime() : 0;
    const newRecheck = row.lastRechecked ? new Date(row.lastRechecked).getTime() : 0;
    winner.lastRechecked = newRecheck > exRecheck ? row.lastRechecked : existing.lastRechecked;
    if (!winner.ignoreReason && loser.ignoreReason) winner.ignoreReason = loser.ignoreReason;
    if ((winner.status === "cached" || winner.status === "pending_automation") && !winner.cachedOptionsJSON && loser.cachedOptionsJSON) {
      winner.cachedOptionsJSON = loser.cachedOptionsJSON;
    }
    const idxInKept = dedupedKept.indexOf(existing);
    if (idxInKept !== -1) dedupedKept[idxInKept] = winner;
    dedupedByKey.set(key, winner);
  }
  kept.length = 0;
  kept.push(...dedupedKept);

  console.log(`[compactAlertMemory] Evaluated ${existingRows.length} rows: keeping ${kept.length}, pruning ${prunedCount}, cleared options from ${optionsClearedCount} inactive rows.`);

  if (prunedCount === 0 && optionsClearedCount === 0 && !force) {
    console.log(`[compactAlertMemory] No rows pruned or options cleared. Tab is already compact.`);
    let pulseAlertsCompact = { skipped: true, originalRows: 0, keptRows: 0, prunedRows: 0, optionsClearedCount: 0 };
    if (isSupabaseConfigured()) {
      try {
        const { compactPulseAlerts } = await import("./relationalAlertsService.js");
        pulseAlertsCompact = await compactPulseAlerts({ dryRun, force });
      } catch (paErr) {
        console.warn(`[compactAlertMemory] pulse_alerts compaction warning:`, paErr?.message || paErr);
      }
      if (!dryRun) {
        try {
          const sb = getSupabaseAdmin();
          if (sb) {
            const cutoffIso = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
            const { error: delErr } = await sb.from("mobile_device_sessions").delete().lt("expires_at", cutoffIso);
            if (delErr) console.warn("[compactAlertMemory] mobile_device_sessions cleanup warning:", delErr.message);
          }
        } catch { }
      }
    }
    return { originalRows: existingRows.length, keptRows: kept.length, prunedRows: 0, optionsClearedCount: 0, pulseAlertsCompact };
  }

  if (dryRun) {
    return { originalRows: existingRows.length, keptRows: kept.length, prunedRows: prunedCount, optionsClearedCount };
  }

  // Synchronize Supabase alert_memory table if configured
  if (isSupabaseConfigured()) {
    try {
      const sb = getSupabaseAdmin();
      if (sb) {
        const keptHashSet = new Set(kept.map(r => r.fingerprintHash).filter(Boolean));
        const prunedHashes = existingRows
          .map(r => r.fingerprintHash)
          .filter(h => h && !keptHashSet.has(h));
        if (prunedHashes.length > 0) {
          for (let i = 0; i < prunedHashes.length; i += 200) {
            const { error: pruneErr } = await sb.from("alert_memory").delete().in("fingerprint_hash", prunedHashes.slice(i, i + 200));
            if (pruneErr) throw new Error(`alert_memory prune delete failed: ${pruneErr.message}`);
          }
        }
        const fpCounts = new Map();
        for (const r of existingRows) {
          if (r.fingerprintHash && keptHashSet.has(r.fingerprintHash)) {
            fpCounts.set(r.fingerprintHash, (fpCounts.get(r.fingerprintHash) || 0) + 1);
          }
        }
        const dupHashes = Array.from(fpCounts.entries()).filter(([, c]) => c > 1).map(([fp]) => fp);
        if (dupHashes.length > 0) {
          for (let i = 0; i < dupHashes.length; i += 200) {
            const { error: dupErr } = await sb.from("alert_memory").delete().in("fingerprint_hash", dupHashes.slice(i, i + 200));
            if (dupErr) throw new Error(`alert_memory duplicate delete failed: ${dupErr.message}`);
          }
        }
        const sbRows = kept
          .filter(r => r.fingerprintHash)
          .map(r => ({
            fingerprint_hash: r.fingerprintHash,
            alert_type: r.alertType || "",
            client_name: r.clientName || "",
            alert_summary: r.alertSummary || "",
            cached_options_json: r.cachedOptionsJSON || "",
            status: r.status || "cached",
            ignore_reason: r.ignoreReason || "",
            first_seen: r.firstSeen || "",
            last_seen: r.lastSeen || "",
            last_rechecked: r.lastRechecked || "",
            data_snapshot: r.dataSnapshot || "",
            category: normalizeCategoryForType(r.alertType || "", r.category || "discrepancy"),
            sheet_row_index: r.rowIndex,
          }));
        for (let i = 0; i < sbRows.length; i += 500) {
          const { error: upsertErr } = await sb.from("alert_memory").upsert(sbRows.slice(i, i + 500), { onConflict: "fingerprint_hash" });
          if (upsertErr) throw new Error(`alert_memory upsert failed: ${upsertErr.message}`);
        }
      }
    } catch (sbErr) {
      console.warn(`[compactAlertMemory] Supabase sync warning:`, sbErr.message);
      throw sbErr;
    }
  }

  let hasRelReadClients = false;
  if (isSupabaseConfigured()) {
    try {
      const sb = getSupabaseAdmin();
      if (sb) {
        const { loadClientsAlertsExecModeMap } = await import("./relationalAlertsService.js");
        const modeMap = await loadClientsAlertsExecModeMap(sb);
        hasRelReadClients = modeMap.relationalReadClients.length > 0;
      }
    } catch { }
  }

  if (hasRelReadClients) {
    // Under relational_read/only, do not overwrite live caches with raw alert_memory-only rows.
    await invalidateAlertMemoryCache(automationCommanderSheetId);
    if (redisClient?.isOpen && automationCommanderSheetId) {
      await redisClient.del(`pulse:alert_memory_handled:${automationCommanderSheetId}`).catch(() => {});
      await bumpHandledHashesVersion_(automationCommanderSheetId);
    }
    _handledHashesMemoryCache = null;
    _handledHashesCachedAt = 0;
    await readHandledAlertHashes(sheets, automationCommanderSheetId, true).catch(() => {});
  } else {
    // Synchronize in-memory and Redis caches immediately
    _alertMemoryMemoryCache = kept;
    _alertMemoryCachedAt = Date.now();

    try {
      if (redisClient?.isOpen && automationCommanderSheetId) {
        await redisClient.set(
          `pulse:alert_memory:${automationCommanderSheetId}`,
          JSON.stringify(kept),
          { EX: 86400 * 7 }
        );
        console.log(`[compactAlertMemory] Updated Redis pulse:alert_memory:${automationCommanderSheetId} with ${kept.length} rows.`);
      }
    } catch (rErr) {
      console.warn(`[compactAlertMemory] Redis alert_memory update error:`, rErr.message);
    }

    // Synchronize handled hashes map
    const handledMap = {};
    for (const r of kept) {
      if (r.status && r.status !== "cached" && r.status !== "pending_automation") {
        handledMap[r.fingerprintHash] = r.status;
      }
    }
    _handledHashesMemoryCache = handledMap;
    _handledHashesCachedAt = Date.now();

    try {
      if (redisClient?.isOpen && automationCommanderSheetId) {
        await redisClient.set(
          `pulse:alert_memory_handled:${automationCommanderSheetId}`,
          JSON.stringify(handledMap),
          { EX: 86400 * 7 }
        );
        await bumpHandledHashesVersion_(automationCommanderSheetId);
        console.log(`[compactAlertMemory] Updated Redis handled hashes map with ${Object.keys(handledMap).length} entries.`);
      }
    } catch (rErr) {
      console.warn(`[compactAlertMemory] Redis handled map update error:`, rErr.message);
    }
  }

  let pulseAlertsCompact = { skipped: true, originalRows: 0, keptRows: 0, prunedRows: 0, optionsClearedCount: 0 };
  if (isSupabaseConfigured()) {
    try {
      const { compactPulseAlerts } = await import("./relationalAlertsService.js");
      pulseAlertsCompact = await compactPulseAlerts({ dryRun, force });
    } catch (paErr) {
      console.warn(`[compactAlertMemory] pulse_alerts compaction warning:`, paErr?.message || paErr);
    }
  }

  console.log(`[compactAlertMemory] ✅ Successfully compacted AlertMemory! Kept: ${kept.length}, Pruned: ${prunedCount}.`);
  return { originalRows: existingRows.length, keptRows: kept.length, prunedRows: prunedCount, optionsClearedCount, pulseAlertsCompact };
}

export async function deleteAlertMemoryRows(sheets, automationCommanderSheetId, rowIndices) {
  if (!Array.isArray(rowIndices) || rowIndices.length === 0) return;

  const numericRowIndices = [];
  const directHashes = [];
  for (const entry of rowIndices) {
    if (typeof entry === "number" && Number.isFinite(entry)) {
      numericRowIndices.push(entry);
    } else if (typeof entry === "string" && /^\d+$/.test(entry.trim())) {
      numericRowIndices.push(Number(entry.trim()));
    } else if (typeof entry === "string" && entry.trim()) {
      directHashes.push(entry.trim());
    }
  }

  const supabaseActive = await isSupabaseControlPlaneActive();
  const hashesToEvict = new Set(directHashes);
  const candidateHashesFromRows = new Set();

  if (_alertMemoryMemoryCache && numericRowIndices.length > 0) {
    const rowSet = new Set(numericRowIndices);
    for (const r of _alertMemoryMemoryCache) {
      if (rowSet.has(Number(r?.rowIndex)) && r?.fingerprintHash) {
        candidateHashesFromRows.add(r.fingerprintHash);
      }
    }
  }

  if (isSupabaseConfigured() && (supabaseActive || numericRowIndices.length > 0 || directHashes.length > 0)) {
    try {
      const sb = getSupabaseAdmin();
      if (sb) {
        const { mirrorDeleteAlertToPulseAlerts } = await import("./relationalAlertsService.js");
        for (let i = 0; i < directHashes.length; i += 200) {
          const chunk = directHashes.slice(i, i + 200);
          const { error: amDelErr } = await sb.from("alert_memory").delete().in("fingerprint_hash", chunk);
          if (amDelErr) throw new Error(`alert_memory delete failed: ${amDelErr.message}`);
          if (shouldSyncPmaTasksMirror_()) {
            const { error: taskDelErr } = await sb.from("pma_tasks").delete().in("fingerprint_hash", chunk);
            if (taskDelErr) throw new Error(`pma_tasks delete failed: ${taskDelErr.message}`);
          }
          await Promise.all(
            chunk.map((h) => mirrorDeleteAlertToPulseAlerts({ sb, fingerprintHash: h }).catch(() => {}))
          );
        }

        if (numericRowIndices.length > 0) {
          for (let i = 0; i < numericRowIndices.length; i += 200) {
            const chunk = numericRowIndices.slice(i, i + 200);
            const { data: matched } = await sb
              .from("alert_memory")
              .select("fingerprint_hash")
              .in("sheet_row_index", chunk);
            for (const r of matched || []) {
              if (r?.fingerprint_hash) candidateHashesFromRows.add(r.fingerprint_hash);
            }
            const { error: rowDelErr } = await sb.from("alert_memory").delete().in("sheet_row_index", chunk);
            if (rowDelErr) throw new Error(`alert_memory row delete failed: ${rowDelErr.message}`);
          }

          const rowCandidateList = Array.from(candidateHashesFromRows).filter(h => !hashesToEvict.has(h));
          if (rowCandidateList.length > 0) {
            const remainingSet = new Set();
            for (let i = 0; i < rowCandidateList.length; i += 200) {
              const chunk = rowCandidateList.slice(i, i + 200);
              const { data: stillPresent, error: stillErr } = await sb
                .from("alert_memory")
                .select("fingerprint_hash")
                .in("fingerprint_hash", chunk);
              if (stillErr) throw new Error(`alert_memory orphan verification query failed: ${stillErr.message}`);
              for (const r of stillPresent || []) {
                if (r?.fingerprint_hash) remainingSet.add(r.fingerprint_hash);
              }
            }
            const orphanedHashes = rowCandidateList.filter(h => !remainingSet.has(h));
            if (shouldSyncPmaTasksMirror_()) {
              for (let i = 0; i < orphanedHashes.length; i += 200) {
                const { error: orphanDelErr } = await sb.from("pma_tasks").delete().in("fingerprint_hash", orphanedHashes.slice(i, i + 200));
                if (orphanDelErr) throw new Error(`pma_tasks orphan delete failed: ${orphanDelErr.message}`);
              }
            }
            for (const h of orphanedHashes) {
              hashesToEvict.add(h);
              await mirrorDeleteAlertToPulseAlerts({ sb, fingerprintHash: h }).catch(() => {});
            }
          }
        }
      }
    } catch (sbErr) {
      console.warn("⚠️ Supabase deleteAlertMemoryRows warning:", sbErr.message);
      throw sbErr;
    }
  } else {
    for (const h of candidateHashesFromRows) hashesToEvict.add(h);
  }

  if (hashesToEvict.size > 0) {
    const evictionMap = {};
    for (const h of hashesToEvict) {
      evictionMap[h] = "cached";
      if (_handledHashesMemoryCache) delete _handledHashesMemoryCache[h];
    }
    await updateHandledAlertHashesBatch(automationCommanderSheetId, evictionMap);
  }

  await invalidateAlertMemoryCache(automationCommanderSheetId);
}

export async function purgeOldAlertMemoryRows(sheets, automationCommanderSheetId, memoryRows) {
  // Delegates to the safe, high-speed atomic compactAlertMemory
  return compactAlertMemory(sheets, automationCommanderSheetId);
}

/**
 * Search AlertMemory entries by query, clientName, or status.
 */
export async function searchAlertMemoryEntries(sheets, automationCommanderSheetId, {
  query = "",
  clientName = "",
  status = "all",
  limit = 50,
} = {}) {
  const parsedQ = compileSearchQuery(query);
  const cFilter = String(clientName || "").trim().toLowerCase();
  const sFilter = String(status || "all").trim().toLowerCase();

  if (isSupabaseConfigured()) {
    try {
      const sb = getSupabaseAdmin();
      if (sb) {
        const { loadClientsAlertsExecModeMap } = await import("./relationalAlertsService.js");
        const modeMap = await loadClientsAlertsExecModeMap(sb);
        if (modeMap.relationalReadClients.length === 0) {
          const effLimit = Math.min(Number(limit) || 50, 200);
          const needsPostFilter = !parsedQ.isEmpty && (parsedQ.hasQuotes || parsedQ.terms.length > 1);
          const fetchLimit = needsPostFilter ? Math.min(Math.max(effLimit * 4, 200), 1000) : effLimit;
          let builder = sb
            .from("alert_memory")
            .select("fingerprint_hash, alert_type, client_name, alert_summary, status, ignore_reason, first_seen, last_seen, category, sheet_row_index")
            .order("updated_at", { ascending: false })
            .limit(Math.min(Math.max(effLimit * 4, 200), 1000));
          void fetchLimit;

          if (cFilter && cFilter !== "all") {
            builder = builder.ilike("client_name", escapeIlikeExact(cFilter));
          }
          if (sFilter && sFilter !== "all") {
            if (sFilter === "handled_only") {
              builder = builder.not("status", "in", '("cached","pending_automation")');
            } else {
              builder = builder.eq("status", sFilter);
            }
          }
          if (!parsedQ.isEmpty) {
            const safeTerms = parsedQ.terms.slice(0, 6).flatMap((t) => t.split(/[%_*,()"'\\]+/)).map((t) => t.trim()).filter(Boolean).slice(0, 12);
            for (const safeQ of safeTerms) {
              builder = builder.or(`fingerprint_hash.ilike.%${safeQ}%,alert_summary.ilike.%${safeQ}%,client_name.ilike.%${safeQ}%,alert_type.ilike.%${safeQ}%,ignore_reason.ilike.%${safeQ}%`);
            }
          }
          const { data: rows, error } = await builder;
          if (!error && Array.isArray(rows)) {
            const finalRows = (needsPostFilter
              ? rows.filter((r) => matchesCompiledSearchQuery([r.fingerprint_hash, r.alert_summary, r.client_name, r.alert_type, r.ignore_reason], parsedQ))
              : rows).slice(0, effLimit);
            return finalRows.map(r => ({
              fingerprintHash: r.fingerprint_hash || "",
              alertType: r.alert_type || "",
              clientName: r.client_name || "",
              alertSummary: r.alert_summary || "",
              status: r.status || "cached",
              ignoreReason: r.ignore_reason || "",
              firstSeen: r.first_seen || "",
              lastSeen: r.last_seen || "",
              category: r.category || "discrepancy",
              rowIndex: r.sheet_row_index || null,
            }));
          }
        }
      }
    } catch (sbErr) {
      console.warn("⚠️ searchAlertMemoryEntries Supabase fallback:", sbErr.message);
    }
  }

  const allRows = await readAlertMemory(sheets, automationCommanderSheetId);
  return allRows
    .filter(r => {
      if (cFilter && cFilter !== "all" && String(r.clientName || "").toLowerCase() !== cFilter) return false;
      if (sFilter && sFilter !== "all") {
        if (sFilter === "handled_only") {
          if (r.status === "cached" || r.status === "pending_automation") return false;
        } else if (String(r.status || "").toLowerCase() !== sFilter) {
          return false;
        }
      }
      if (parsedQ.isEmpty) return true;
      return matchesCompiledSearchQuery([r.fingerprintHash, r.subjectKey, r.alertId, r.alertSummary, r.clientName, r.alertType, r.ignoreReason], parsedQ);
    })
    .slice(0, Math.min(Number(limit) || 50, 200));
}

/**
 * Delete an AlertMemory entry by fingerprintHash across:
 * 1. Supabase (public.alert_memory & public.pma_tasks)
 * 2. Google Sheet (Automation Commander!AlertMemory)
 * 3. Upstash Redis & in-memory caches
 */
export async function deleteAlertMemoryEntryByHash(sheets, automationCommanderSheetId, fingerprintHash) {
  const cleanHash = String(fingerprintHash || "").trim();
  if (!cleanHash) throw new Error("fingerprintHash is required");

  let deletedClientName = "";
  let deletedStatus = "";

  // 1. Delete from Supabase
  if (isSupabaseConfigured()) {
    try {
      const sb = getSupabaseAdmin();
      if (sb) {
        const { data: existing } = await sb
          .from("alert_memory")
          .select("client_name, status")
          .eq("fingerprint_hash", cleanHash)
          .maybeSingle();
        if (existing?.client_name) {
          deletedClientName = existing.client_name;
        }
        if (existing?.status) {
          deletedStatus = String(existing.status).trim().toLowerCase();
        }
        if (!deletedClientName || !deletedStatus) {
          const { data: paExisting } = await sb
            .from("pulse_alerts")
            .select("client_name, status")
            .eq("legacy_fingerprint_hash", cleanHash)
            .maybeSingle();
          if (!deletedClientName && paExisting?.client_name) {
            deletedClientName = paExisting.client_name;
          }
          if (!deletedStatus && paExisting?.status) {
            deletedStatus = String(paExisting.status).trim().toLowerCase();
          }
        }
        const [amDelRes, taskDelRes] = await Promise.all([
          sb.from("alert_memory").delete().eq("fingerprint_hash", cleanHash),
          sb.from("pma_tasks").delete().eq("fingerprint_hash", cleanHash),
        ]);
        if (amDelRes?.error) throw new Error(`alert_memory delete failed: ${amDelRes.error.message}`);
        if (taskDelRes?.error) throw new Error(`pma_tasks delete failed: ${taskDelRes.error.message}`);
        const { mirrorDeleteAlertToPulseAlerts } = await import("./relationalAlertsService.js");
        await mirrorDeleteAlertToPulseAlerts({ sb, fingerprintHash: cleanHash, clientName: deletedClientName });
      }
    } catch (sbErr) {
      console.warn("⚠️ Supabase deleteAlertMemoryEntryByHash warning:", sbErr.message);
      throw sbErr;
    }
  }

  let deletedSheetRows = 0;

  // 3. Evict only this unignored/deleted hash from L1 + Redis handled map without flushing unrelated caches or SCANning
  if (cleanHash) {
    await updateHandledAlertHash(automationCommanderSheetId, cleanHash, "cached");
  }
  await invalidateAlertMemoryCache(automationCommanderSheetId);

  return {
    success: true,
    fingerprintHash: cleanHash,
    clientName: deletedClientName,
    deletedStatus,
    deletedSheetRows,
  };
}

/**
 * Marks active ("cached" / "pending_automation") AlertMemory entries for archived, suspended,
 * inactive, or deleted clients as "superseded" without modifying handled ("accepted", "ignored",
 * "task", "task_resolved") history.
 */
export async function archiveClientAlertMemory(sheets, automationCommanderSheetId, clientNames) {
  const rawList = Array.isArray(clientNames) ? clientNames : [clientNames];
  const cleanNames = Array.from(
    new Set(rawList.map((n) => String(n || "").trim()).filter(Boolean))
  );
  if (cleanNames.length === 0) {
    return { success: true, archivedCount: 0, fingerprintHashes: [] };
  }

  const targetLowerSet = new Set(cleanNames.map((n) => n.toLowerCase()));
  const now = new Date().toISOString();
  const archivedHashes = new Set();

  if (isSupabaseConfigured()) {
    try {
      const sb = getSupabaseAdmin();
      if (sb) {
        for (const name of cleanNames) {
          const rows = await fetchAllSupabaseRows_(() =>
            sb
              .from("alert_memory")
              .select("fingerprint_hash")
              .ilike("client_name", escapeIlikeExact(name))
              .in("status", ["cached", "pending_automation"])
              .order("fingerprint_hash", { ascending: true })
          );
          for (const r of rows) {
            if (r?.fingerprint_hash) archivedHashes.add(r.fingerprint_hash);
          }
        }
        const hashesToUpdate = Array.from(archivedHashes);
        for (let i = 0; i < hashesToUpdate.length; i += 200) {
          const chunk = hashesToUpdate.slice(i, i + 200);
          const { error } = await sb
            .from("alert_memory")
            .update({ status: "superseded", last_rechecked: now })
            .in("fingerprint_hash", chunk);
          if (error) {
            console.warn("⚠️ Supabase archiveClientAlertMemory chunk update warning:", error.message);
          }
        }
        const { mirrorArchiveClientsToPulseAlerts } = await import("./relationalAlertsService.js");
        const paArch = await mirrorArchiveClientsToPulseAlerts({ sb, clientNames: cleanNames });
        if (Array.isArray(paArch?.archivedHashes)) {
          for (const h of paArch.archivedHashes) {
            if (h) archivedHashes.add(h);
          }
        }
      }
    } catch (sbErr) {
      console.warn("⚠️ Supabase archiveClientAlertMemory warning:", sbErr.message);
    }
  }

  if (archivedHashes.size > 0) {
    const statusByHash = {};
    for (const h of archivedHashes) {
      statusByHash[h] = "superseded";
    }
    await updateHandledAlertHashesBatch(automationCommanderSheetId, statusByHash);
  }

  await updateAlertMemoryCacheInPlace(automationCommanderSheetId, (cache) => {
    for (let i = 0; i < cache.length; i++) {
      const entry = cache[i];
      if (!entry) continue;
      const entryClient = String(entry.clientName || "").trim().toLowerCase();
      const entryStatus = String(entry.status || "").trim().toLowerCase();
      if (
        (entry.fingerprintHash && archivedHashes.has(entry.fingerprintHash)) ||
        (targetLowerSet.has(entryClient) && (entryStatus === "cached" || entryStatus === "pending_automation"))
      ) {
        cache[i] = { ...entry, status: "superseded", lastRechecked: now };
      }
    }
  });
  await invalidateAlertMemoryCache(automationCommanderSheetId);

  return {
    success: true,
    archivedCount: archivedHashes.size,
    fingerprintHashes: Array.from(archivedHashes),
  };
}

