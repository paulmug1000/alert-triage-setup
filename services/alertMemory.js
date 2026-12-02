import { createHash } from "crypto";
import { withRetry } from "./sheetsClient.js";
import { redisClient, scanRedisKeys } from "./redisClient.js";
import { escapeIlikeExact } from "../utils/helpers.js";
import {
  getSupabaseAdmin,
  isSupabaseConfigured,
  isSupabaseControlPlaneActive,
  shouldDualWriteLegacyControlPlaneSheets,
} from "./supabaseClient.js";

export const ALERT_MEMORY_TAB = "AlertMemory";
export const ALERT_MEMORY_RANGE = `${ALERT_MEMORY_TAB}!A:L`;
export const ALERT_MEMORY_MAX_AGE_MONTHS = 12;

export function normaliseForFingerprint(val) {
  if (typeof val !== "string") return String(val ?? "");
  const m = val.match(/^(\d{1,2})-([A-Za-z]{3})-(\d{2}|\d{4})$/);
  if (m) {
    const day = m[1].padStart(2, "0");
    const mon = m[2];
    const year = m[3].length === 4 ? m[3].slice(-2) : m[3];
    return `${day}-${mon}-${year}`;
  }
  if (/^\d+(\.\d+)?%$/.test(val)) {
    return String(Number(val.slice(0, -1)) / 100);
  }
  const stripped = val.replace(/^[£$€]/, "").replace(/,/g, "").trim();
  if (stripped !== "" && !isNaN(Number(stripped))) {
    return String(Number(stripped));
  }
  return val;
}

export function normaliseArrayForFingerprint(arr) {
  return (arr || []).map(v => normaliseForFingerprint(String(v ?? "")));
}

export function buildAlertFingerprint(alert) {
  if (alert.alertKey) {
    return createHash("sha256").update(alert.alertKey).digest("hex").substring(0, 16);
  }
  const rawFlagType = alert.flagType || alert.alertType || "";
  const canonicalFlagType = (alert.type === "expense" && (rawFlagType === "contractorsDashboardDiscr" || rawFlagType === "passThroughDashboardDiscr" || rawFlagType === "expenseDashboardDiscr"))
    ? "expenseDashboardDiscr"
    : rawFlagType;
  const parts = [];
  parts.push(alert.clientName || "");
  parts.push(alert.type || "");
  parts.push(canonicalFlagType);

  if (alert.data) {
    if (alert.data.accounting) parts.push(JSON.stringify(normaliseArrayForFingerprint(alert.data.accounting)));
    if (alert.data.confirmed) parts.push(JSON.stringify(normaliseArrayForFingerprint(alert.data.confirmed)));
    if (alert.data.crmData) parts.push(JSON.stringify(normaliseArrayForFingerprint(alert.data.crmData)));
    if (alert.data.sheetData) parts.push(JSON.stringify(normaliseArrayForFingerprint(alert.data.sheetData)));
    if (alert.data.flags) parts.push(JSON.stringify(normaliseArrayForFingerprint(alert.data.flags)));
  }

  const raw = parts.join("|");
  return createHash("sha256").update(raw).digest("hex").substring(0, 16);
}

export function buildAlertFingerprintLegacy(alert) {
  if (alert.legacyAlertKey) {
    return createHash("sha256").update(alert.legacyAlertKey).digest("hex").substring(0, 16);
  }
  const rawFlagType = alert.flagType || alert.alertType || "";
  const canonicalFlagType = (alert.type === "expense" && (rawFlagType === "contractorsDashboardDiscr" || rawFlagType === "passThroughDashboardDiscr" || rawFlagType === "expenseDashboardDiscr"))
    ? "expenseDashboardDiscr"
    : rawFlagType;
  const parts = [];
  parts.push(alert.type || "");
  parts.push(canonicalFlagType);

  if (alert.data) {
    if (alert.data.accounting) parts.push(JSON.stringify(normaliseArrayForFingerprint(alert.data.accounting)));
    if (alert.data.confirmed) parts.push(JSON.stringify(normaliseArrayForFingerprint(alert.data.confirmed)));
    if (alert.data.crmData) parts.push(JSON.stringify(normaliseArrayForFingerprint(alert.data.crmData)));
    if (alert.data.sheetData) parts.push(JSON.stringify(normaliseArrayForFingerprint(alert.data.sheetData)));
    if (alert.data.flags) parts.push(JSON.stringify(normaliseArrayForFingerprint(alert.data.flags)));
  }

  const raw = parts.join("|");
  return createHash("sha256").update(raw).digest("hex").substring(0, 16);
}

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

export async function flushAllAlertMemoryCaches(automationCommanderSheetId) {
  _handledHashesMemoryCache = null;
  _handledHashesMemoryAcId = null;
  _handledHashesMemoryVer = null;
  _handledHashesCachedAt = 0;
  _alertMemoryMemoryCache = null;
  _alertMemoryCachedAt = 0;
  try {
    if (redisClient?.isOpen) {
      const keysToDel = ["triage_tasks_cache", "triage_precomputed", "triage_precomputed_ver"];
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
      const rows = await fetchAllSupabaseRows_(() =>
        sb
          .from("alert_memory")
          .select("fingerprint_hash, status")
          .not("status", "in", '("cached","pending_automation")')
          .order("sheet_row_index", { ascending: true })
          .order("id", { ascending: true })
      );
      if (Array.isArray(rows)) {
        const handledMap = {};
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
  } = {}
) {
  const supabaseActive = await isSupabaseControlPlaneActive();
  const sb = supabaseActive ? getSupabaseAdmin() : null;
  if (!sb) {
    return readAlertMemory(sheets, automationCommanderSheetId);
  }

  const cleanHashes = [...new Set((Array.isArray(hashes) ? hashes : [hashes]).filter(Boolean))];
  const cleanClients = [...new Set([clientName, ...(Array.isArray(clientNames) ? clientNames : [])].filter(Boolean))];
  const cleanTypes = [...new Set([alertType, ...(Array.isArray(alertTypes) ? alertTypes : [])].filter(Boolean))];
  const cleanStatuses = [...new Set([status, ...(Array.isArray(statuses) ? statuses : [])].filter(Boolean))];
  const hasSecondaryFilters = Boolean(cleanClients.length > 0 || cleanTypes.length > 0 || cleanStatuses.length > 0 || category);

  if (cleanHashes.length === 0 && !hasSecondaryFilters) {
    return readAlertMemory(sheets, automationCommanderSheetId);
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
        const dedupKey = r.fingerprint_hash || `row:${r.sheet_row_index}`;
        if (seen.has(dedupKey)) continue;
        seen.add(dedupKey);
        out.push(mapSupabaseAlertMemoryRow_(r, out.length));
      }
    }
    return out;
  } catch (sbErr) {
    console.warn("⚠️ Supabase queryAlertMemoryTargeted fallback:", sbErr.message);
    return readAlertMemory(sheets, automationCommanderSheetId);
  }
}

export async function readAlertMemory(sheets, automationCommanderSheetId, options = {}) {
  const bypassCache = Boolean(options?.bypassCache);
  const now = Date.now();
  const supabaseActive = await isSupabaseControlPlaneActive();
  const memoryTtlMs = supabaseActive ? 5000 : 60000;

  if (!bypassCache && _alertMemoryMemoryCache && (now - _alertMemoryCachedAt < memoryTtlMs)) {
    return [..._alertMemoryMemoryCache];
  }

  const cacheKey = `pulse:alert_memory:${automationCommanderSheetId}`;

  // If Supabase Control Plane is active, read directly from Supabase alert_memory (paginated beyond 1000 rows)
  if (supabaseActive) {
    try {
      const sb = getSupabaseAdmin();
      const dbRows = await fetchAllSupabaseRows_(() =>
        sb
          .from("alert_memory")
          .select("*")
          .order("sheet_row_index", { ascending: true, nullsFirst: false })
          .order("fingerprint_hash", { ascending: true })
      );
      if (Array.isArray(dbRows)) {
        const parsed = dbRows.map((r) => mapSupabaseAlertMemoryRow_(r));
        _alertMemoryMemoryCache = parsed;
        _alertMemoryCachedAt = now;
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
      .filter(r => r.status === "ignored" || r.status === "task" || r.status === "superseded" || r.status === "accepted" || r.status === "pending_automation")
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
    if (status === "ignored" || status === "accepted" || status === "task" || status === "pending_automation") return 3;
    if (status === "cached") return 2;
    return 1;
  };
  return matches.sort((a, b) => {
    const pd = priority(b.status) - priority(a.status);
    if (pd !== 0) return pd;
    const dateDiff = new Date(b.lastSeen || 0) - new Date(a.lastSeen || 0);
    if (dateDiff !== 0) return dateDiff;
    return (b.rowIndex || 0) - (a.rowIndex || 0);
  })[0];
}

export function extractCrmComparisonSnapshot(alert) {
  if (!alert || alert.type !== "crm" || !alert.data) return null;
  const { crmData, sheetData } = alert.data;
  if (!crmData || !sheetData) return null;

  const variant = alert.alertType || alert.flagType || "";
  const isDash = variant === "crmPipeDashDiscr" || variant === "crmConfDashDiscr";
  const isApp = variant === "crmPipeAppDiscr" || variant === "crmConfAppDiscr";
  if (!isDash && !isApp) return null;

  const clean = v => (v === null || v === undefined ? "" : String(v)).trim();

  let primaryClient, primaryJob, fallbackClient, fallbackJob;
  if (isDash) {
    primaryClient = clean(crmData[0]); primaryJob = clean(crmData[1]);
    fallbackClient = clean(sheetData[1]); fallbackJob = clean(sheetData[2]);
  } else {
    primaryClient = clean(sheetData[0]); primaryJob = clean(sheetData[1]);
    fallbackClient = clean(crmData[1]); fallbackJob = clean(crmData[2]);
  }

  const jobName = primaryJob || fallbackJob;
  const clientName = primaryClient || fallbackClient;
  if (!jobName) return null;

  const FIELD_INDEX = [
    { key: "revenue", idx: 3 },
    { key: "directCosts", idx: 4 },
    { key: "startDate", idx: 5 },
    { key: "endDate", idx: 6 },
    { key: "likelihood", idx: 7 },
  ];
  const fields = {};
  for (const f of FIELD_INDEX) {
    fields[f.key] = { crm: clean(crmData[f.idx]), dashboard: clean(sheetData[f.idx]) };
  }

  return { clientName, jobName, fields };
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

export async function findPreviousIgnoreReason(memoryRows, alert) {
  try {
    if (!Array.isArray(memoryRows) || memoryRows.length === 0 || !alert) return null;

    const alertFp = alert.fingerprintHash || (alert._fingerprint ? alert._fingerprint : null);
    const candidateRows = memoryRows
      .filter(r => (r.status === "superseded" || r.status === "ignored") && r.ignoreReason && (!alertFp || r.fingerprintHash !== alertFp))
      .sort((a, b) => new Date(b.lastSeen || b.firstSeen || 0) - new Date(a.lastSeen || a.firstSeen || 0));
    if (candidateRows.length === 0) return null;

    const alertClient = (alert.clientName || "").toLowerCase().trim();
    const alertType = (alert.type || alert.flagType || alert.alertType || "").toLowerCase();
    const alertInvNo = String(alert.summary?.invoiceNo || alert.invoiceNo || "").trim();
    const alertRef = String(alert.summary?.reference || alert.reference || "").trim();
    const alertFlagType = (alert.flagType || alert.alertType || "").trim();
    const crmIdentity = alertType === "crm" || alertFlagType.startsWith("crm") ? extractCrmComparisonSnapshot(alert) : null;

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
      let snap = null;

      if (row.dataSnapshot) {
        try {
          snap = JSON.parse(row.dataSnapshot);
          const snapData = snap.summary || snap;
          const snapInvNo = String(snapData.invoiceNo || snapData.ref || "").trim();
          const snapRef = String(snapData.reference || snapData.ref || "").trim();
          if (alertInvNo && snapInvNo && snapInvNo.toLowerCase() === alertInvNo.toLowerCase()) matched = true;
          if (alertRef && snapRef && snapRef.toLowerCase() === alertRef.toLowerCase()) matched = true;

          if (!matched && (alertType === "crm" || alertFlagType.startsWith("crm")) && crmIdentity && crmIdentity.jobName) {
            const snapFlagType = (snap.flagType || "").trim();
            const snapJobName = (snap.crmJobName || "").toLowerCase().trim();
            const snapEndClient = (snap.crmEndClient || "").toLowerCase().trim();
            const jobMatches = snapJobName && snapJobName === crmIdentity.jobName.toLowerCase().trim();
            const clientMatches = !crmIdentity.clientName || !snapEndClient
              || snapEndClient === crmIdentity.clientName.toLowerCase().trim();
            if (alertFlagType && snapFlagType && alertFlagType === snapFlagType && jobMatches && clientMatches) {
              matched = true;
            }
          }
        } catch (e) { }
      }

      if (!matched) {
        if (alertInvNo && (row.alertSummary || "").includes(alertInvNo)) matched = true;
        if (alertRef && (row.alertSummary || "").includes(alertRef)) matched = true;
      }

      if (!matched) continue;

      let changeReason = null;
      try {
        if (snap && Object.keys(snap).length > 0) {
          const snapData = snap.summary || snap;
          const changes = [];
          const snapAmt = parseFloat(String(snapData.amount || "").replace(/[£$€,]/g, "")) || null;
          const currentAmt = parseFloat(String(alert.summary?.amount || alert.amount || "").replace(/[£$€,]/g, "")) || null;
          if (snapAmt !== null && currentAmt !== null && Math.abs(snapAmt - currentAmt) > 0.005) {
            changes.push(`amount changed from £${snapAmt.toFixed(2)} to £${currentAmt.toFixed(2)}`);
          }

          const snapVAT = parseFloat(String(snapData.vatIncluded || snapData.vatAmount || "").replace(/[£$€,]/g, "")) || null;
          const currentVAT = parseFloat(String(alert.summary?.vatIncluded || alert.summary?.vatAmount || alert.vatIncluded || "").replace(/[£$€,]/g, "")) || null;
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

          if ((alertType === "crm" || alertFlagType.startsWith("crm")) && snap.crmFields && crmIdentity && crmIdentity.fields) {
            const FIELD_LABELS = {
              revenue: "Revenue", directCosts: "Direct costs", startDate: "Start date",
              endDate: "End date", likelihood: "% Likelihood",
            };
            for (const key of Object.keys(FIELD_LABELS)) {
              const before = snap.crmFields[key];
              const after = crmIdentity.fields[key];
              if (!before || !after) continue;
              if (before.crm && after.crm && before.crm !== after.crm) {
                changes.push(`${FIELD_LABELS[key]} (CRM) changed from "${before.crm}" to "${after.crm}"`);
              }
              if (before.dashboard && after.dashboard && before.dashboard !== after.dashboard) {
                changes.push(`${FIELD_LABELS[key]} (dashboard) changed from "${before.dashboard}" to "${after.dashboard}"`);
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
    }
    return null;
  } catch (e) {
    return null;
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
  if (!cache && redisClient?.isOpen && automationCommanderSheetId) {
    const supabaseActive = await isSupabaseControlPlaneActive();
    // In Supabase mode, readAlertMemory/queryAlertMemoryTargeted read Supabase directly and never read this 3.6MB Redis blob.
    if (!supabaseActive || shouldDualWriteLegacyControlPlaneSheets()) {
      try {
        const cached = await redisClient.get(`pulse:alert_memory:${automationCommanderSheetId}`);
        if (cached) cache = JSON.parse(cached);
      } catch (e) { }
    }
  }
  if (cache) {
    updateFn(cache);
    _alertMemoryMemoryCache = cache;
    _alertMemoryCachedAt = now;
    if (redisClient?.isOpen && automationCommanderSheetId) {
      const supabaseActive = await isSupabaseControlPlaneActive();
      if (!supabaseActive || shouldDualWriteLegacyControlPlaneSheets()) {
        redisClient.set(`pulse:alert_memory:${automationCommanderSheetId}`, JSON.stringify(cache), { EX: 86400 * 7 }).catch(() => { });
      }
    }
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
        await sb.from("pma_tasks").upsert(tasksToUpsert.slice(i, i + 200), { onConflict: "fingerprint_hash" });
      }
    }
    if (hashesToRemoveFromTasks.length > 0) {
      for (let i = 0; i < hashesToRemoveFromTasks.length; i += 200) {
        await sb.from("pma_tasks").delete().in("fingerprint_hash", hashesToRemoveFromTasks.slice(i, i + 200));
      }
    }
  } catch (err) {
    console.warn("⚠️ syncPmaTaskRowsToSupabase_ warning:", err.message);
  }
}

export async function appendAlertMemoryRow(sheets, automationCommanderSheetId, payload) {
  let {
    fingerprintHash, alertType, clientName, alertSummary,
    cachedOptionsJSON, status, ignoreReason, dataSnapshot, category,
  } = payload;

  const targetStatus = status || "cached";
  if ((targetStatus === "cached" || targetStatus === "pending_automation") && fingerprintHash) {
    const handledMap = await readHandledAlertHashes(sheets, automationCommanderSheetId, false);
    const existingHandled = handledMap[fingerprintHash];
    if (existingHandled === "accepted" || existingHandled === "ignored" || existingHandled === "task") {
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
        if (targetStatus === "cached" || targetStatus === "pending_automation") {
          const { data: existingRow } = await sb
            .from("alert_memory")
            .select("status, ignore_reason, first_seen, sheet_row_index")
            .eq("fingerprint_hash", fingerprintHash)
            .maybeSingle();
          if (existingRow && ["accepted", "ignored", "task"].includes(existingRow.status)) {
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
        const [upsertRes] = await Promise.all([
          sb.from("alert_memory").upsert(sbRow, { onConflict: "fingerprint_hash" }),
          syncPmaTaskRowsToSupabase_(sb, [sbRow]),
        ]);
        if (upsertRes?.error) {
          throw new Error(upsertRes.error.message || "alert_memory upsert failed");
        }
      }
    } catch (sbErr) {
      console.warn("⚠️ Supabase appendAlertMemoryRow upsert warning:", sbErr.message);
      if (supabaseActive && !shouldDualWriteLegacyControlPlaneSheets()) {
        throw sbErr;
      }
    }
  }

  const isHandledStatus = Boolean(
    fingerprintHash &&
    (targetStatus === "accepted" || targetStatus === "ignored" || targetStatus === "task" || targetStatus === "superseded" || targetStatus === "task_resolved")
  );
  if (supabaseActive && !shouldDualWriteLegacyControlPlaneSheets()) {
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

  if (isHandledStatus) {
    await updateHandledAlertHash(automationCommanderSheetId, fingerprintHash, targetStatus);
  }

  const response = await withRetry(() => sheets.spreadsheets.values.append({
    spreadsheetId: automationCommanderSheetId,
    range: `${ALERT_MEMORY_TAB}!A:L`,
    valueInputOption: "RAW",
    requestBody: {
      values: [[
        fingerprintHash, alertType, clientName, alertSummary,
        cachedOptionsJSON, targetStatus, ignoreReason || "", firstSeen, lastSeen,
        lastRechecked,
        dataSnapshot || "",
        normalizedCategory,
      ]],
    },
  }));
  const updatedRange = response.data?.updates?.updatedRange || "";
  console.log(`  📝 DEBUG: Appended alert ${fingerprintHash} to ${updatedRange || ALERT_MEMORY_TAB} with status "${targetStatus}"`);
  await updateHandledAlertHash(automationCommanderSheetId, fingerprintHash, targetStatus);
  let constructedRow = null;
  let resolvedRowIndex = null;
  await updateAlertMemoryCacheInPlace(automationCommanderSheetId, (cache) => {
    const actualRowIndex = parseAppendedStartRow_(updatedRange, cache);
    resolvedRowIndex = actualRowIndex;
    constructedRow = {
      ...payload,
      rowIndex: actualRowIndex,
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
    const existingIdx = cache.findIndex(r => r.rowIndex === actualRowIndex);
    if (existingIdx !== -1) {
      cache[existingIdx] = constructedRow;
    } else {
      cache.push(constructedRow);
    }
  });
  if (resolvedRowIndex == null) {
    resolvedRowIndex = parseAppendedStartRow_(updatedRange, _alertMemoryMemoryCache);
  }
  if (isSupabaseConfigured() && fingerprintHash && resolvedRowIndex != null) {
    try {
      const sb = getSupabaseAdmin();
      if (sb) {
        await sb
          .from("alert_memory")
          .update({ sheet_row_index: resolvedRowIndex })
          .eq("fingerprint_hash", fingerprintHash);
      }
    } catch (sbIdxErr) {
      console.warn("⚠️ Supabase appendAlertMemoryRow sheet_row_index backfill warning:", sbIdxErr.message);
    }
  }
  if (!constructedRow) {
    const fallbackRowIndex = resolvedRowIndex != null ? resolvedRowIndex : parseAppendedStartRow_(updatedRange, null);
    constructedRow = {
      ...payload,
      rowIndex: fallbackRowIndex,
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
  }
  return constructedRow;
}

export async function appendAlertMemoryRowsBatch(sheets, automationCommanderSheetId, items) {
  if (!items || items.length === 0) return [];
  const handledMap = await readHandledAlertHashes(sheets, automationCommanderSheetId, false);
  let filteredInputItems = items.filter(item => {
    const st = item.status || "cached";
    if ((st === "cached" || st === "pending_automation") && item.fingerprintHash) {
      const existingHandled = handledMap[item.fingerprintHash];
      if (existingHandled === "accepted" || existingHandled === "ignored" || existingHandled === "task") {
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
              .in("status", ["accepted", "ignored", "task"]);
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
          const { error: sbUpsertErr } = await sb.from("alert_memory").upsert(sbRows, { onConflict: "fingerprint_hash" });
          if (sbUpsertErr) {
            throw new Error(sbUpsertErr.message || "alert_memory batch upsert failed");
          }
          await syncPmaTaskRowsToSupabase_(sb, sbRows);
        }
      }
    } catch (sbErr) {
      console.warn("⚠️ Supabase appendAlertMemoryRowsBatch warning:", sbErr.message);
      if (await isSupabaseControlPlaneActive() && !shouldDualWriteLegacyControlPlaneSheets()) {
        throw sbErr;
      }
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

  const supabaseActive = await isSupabaseControlPlaneActive();
  if (supabaseActive && !shouldDualWriteLegacyControlPlaneSheets()) {
    const statusByHash = {};
    for (const item of normalizedItems) {
      const fp = item.rowObj.fingerprintHash;
      const st = item.rowObj.status;
      if (fp && st && st !== "cached" && st !== "pending_automation") {
        statusByHash[fp] = st;
      }
    }
    const pendingEarly = Object.keys(statusByHash).some((fp) => !handledStatusByHashEarly[fp]);
    if (pendingEarly) {
      await updateHandledAlertHashesBatch(automationCommanderSheetId, statusByHash);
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

  const response = await withRetry(() => sheets.spreadsheets.values.append({
    spreadsheetId: automationCommanderSheetId,
    range: `${ALERT_MEMORY_TAB}!A:L`,
    valueInputOption: "RAW",
    requestBody: {
      values: normalizedItems.map(x => x.rowValues),
    },
  }));
  const updatedRange = response.data?.updates?.updatedRange || "";
  console.log(`  📝 DEBUG: Batch appended ${filteredInputItems.length} alerts to ${updatedRange || ALERT_MEMORY_TAB}`);

  const statusByHash = {};
  for (const item of filteredInputItems) {
    if (item.fingerprintHash) {
      statusByHash[item.fingerprintHash] = item.status;
    }
  }
  await updateHandledAlertHashesBatch(automationCommanderSheetId, statusByHash);
  let constructedRows = [];
  await updateAlertMemoryCacheInPlace(automationCommanderSheetId, (cache) => {
    let nextRowIndex = parseAppendedStartRow_(updatedRange, cache);
    constructedRows = normalizedItems.map(({ rowObj }) => {
      const rIdx = nextRowIndex++;
      const fullRow = { ...rowObj, rowIndex: rIdx };
      const existingIdx = cache.findIndex(r => r.rowIndex === rIdx);
      if (existingIdx !== -1) {
        cache[existingIdx] = fullRow;
      } else {
        cache.push(fullRow);
      }
      return fullRow;
    });
  });
  if (constructedRows.length === 0) {
    let nextRowIndex = parseAppendedStartRow_(updatedRange, _alertMemoryMemoryCache);
    constructedRows = normalizedItems.map(({ rowObj }) => ({ ...rowObj, rowIndex: nextRowIndex++ }));
  }
  if (isSupabaseConfigured() && constructedRows.length > 0) {
    try {
      const sb = getSupabaseAdmin();
      if (sb) {
        const sbRowsWithIndex = constructedRows
          .filter(r => r.fingerprintHash && r.rowIndex != null && sbRowsByHash[r.fingerprintHash])
          .map(r => ({
            ...sbRowsByHash[r.fingerprintHash],
            sheet_row_index: r.rowIndex,
          }));
        if (sbRowsWithIndex.length > 0) {
          await sb.from("alert_memory").upsert(sbRowsWithIndex, { onConflict: "fingerprint_hash" });
        }
      }
    } catch (sbIdxErr) {
      console.warn("⚠️ Supabase appendAlertMemoryRowsBatch sheet_row_index backfill warning:", sbIdxErr.message);
    }
  }
  return constructedRows;
}

export async function updateAlertMemoryRow(sheets, automationCommanderSheetId, rowIndex, updates) {
  const { preserveHandledStatus, _previousFingerprintHash, ...cleanUpdates } = updates || {};
  let effectiveStatus = cleanUpdates.status;
  if (preserveHandledStatus && (effectiveStatus === "cached" || effectiveStatus === "pending_automation") && cleanUpdates.fingerprintHash) {
    const handledMap = await readHandledAlertHashes(sheets, automationCommanderSheetId, false);
    const existingHandled = handledMap[cleanUpdates.fingerprintHash] || (_previousFingerprintHash ? handledMap[_previousFingerprintHash] : undefined);
    if (existingHandled === "accepted" || existingHandled === "ignored" || existingHandled === "task") {
      console.log(`  🛡️ [updateAlertMemoryRow] Preserving handled status "${existingHandled}" for ${cleanUpdates.fingerprintHash} (row ${rowIndex}) instead of overwriting to "${effectiveStatus}"`);
      effectiveStatus = existingHandled;
    }
  }
  const compressedOptions = compressOptionsJSON_(cleanUpdates.cachedOptionsJSON);
  const now = new Date().toISOString();
  const firstSeenVal = cleanUpdates.firstSeen || now;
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
    now,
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
        lastSeen: now,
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
        lastSeen: now,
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
          const subTasks = [];
          if (cleanUpdates.fingerprintHash) {
            const sbRow = {
              fingerprint_hash: cleanUpdates.fingerprintHash,
              alert_type: cleanUpdates.alertType || "",
              client_name: cleanUpdates.clientName || "",
              alert_summary: cleanUpdates.alertSummary || "",
              cached_options_json: compressedOptions || "",
              status: effectiveStatus || "cached",
              ignore_reason: cleanUpdates.ignoreReason || "",
              first_seen: firstSeenVal,
              last_seen: now,
              last_rechecked: lastRecheckedVal,
              data_snapshot: cleanUpdates.dataSnapshot || "",
              category: targetCategory,
              ...(rowIndex != null ? { sheet_row_index: rowIndex } : {}),
            };
            subTasks.push(sb.from("alert_memory").upsert(sbRow, { onConflict: "fingerprint_hash" }));
            subTasks.push(syncPmaTaskRowsToSupabase_(sb, [sbRow]));
          }
          if (oldHash) {
            subTasks.push(
              sb
                .from("alert_memory")
                .update({
                  status: oldStatus || "superseded",
                  ignore_reason: cleanUpdates.ignoreReason || "",
                  last_seen: now,
                  last_rechecked: lastRecheckedVal,
                })
                .eq("fingerprint_hash", oldHash)
            );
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
        }
      } catch (sbErr) {
        console.warn("⚠️ Supabase updateAlertMemoryRow warning:", sbErr.message);
        if (supabaseActive && !shouldDualWriteLegacyControlPlaneSheets()) {
          throw sbErr;
        }
      }
    })());
  }

  if ((!supabaseActive || shouldDualWriteLegacyControlPlaneSheets()) && sheets && rowIndex != null) {
    rowIoTasks.push(
      withRetry(() => sheets.spreadsheets.values.update({
        spreadsheetId: automationCommanderSheetId,
        range: `${ALERT_MEMORY_TAB}!A${rowIndex}:L${rowIndex}`,
        valueInputOption: "RAW",
        requestBody: { values: [values] },
      }))
    );
  }

  if (rowIoTasks.length > 0) {
    await Promise.all(rowIoTasks);
  }
}

export async function updateAlertMemoryRowsBatch(sheets, automationCommanderSheetId, updateItems) {
  if (!updateItems || updateItems.length === 0) return;
  const handledMap = await readHandledAlertHashes(sheets, automationCommanderSheetId, false);
  const now = new Date().toISOString();
  const normalizedUpdateItems = updateItems.map(({ rowIndex, updates }) => {
    const { preserveHandledStatus, _previousFingerprintHash, ...cleanUpdates } = updates || {};
    let effectiveStatus = cleanUpdates.status;
    if ((preserveHandledStatus || effectiveStatus === "cached" || effectiveStatus === "pending_automation") && cleanUpdates.fingerprintHash) {
      const existingHandled = handledMap[cleanUpdates.fingerprintHash] || (_previousFingerprintHash ? handledMap[_previousFingerprintHash] : undefined);
      if ((effectiveStatus === "cached" || effectiveStatus === "pending_automation") && (existingHandled === "accepted" || existingHandled === "ignored" || existingHandled === "task")) {
        console.log(`  🛡️ [updateAlertMemoryRowsBatch] Preserving handled status "${existingHandled}" for ${cleanUpdates.fingerprintHash} (row ${rowIndex}) instead of overwriting to "${effectiveStatus}"`);
        effectiveStatus = existingHandled;
      }
    }
    return {
      rowIndex,
      previousFingerprintHash: _previousFingerprintHash || "",
      updates: {
        ...cleanUpdates,
        status: effectiveStatus,
      },
    };
  });
  const data = normalizedUpdateItems.map(({ rowIndex, updates }) => {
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
      now,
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
          lastSeen: now,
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
          for (const { rowIndex, updates } of normalizedUpdateItems) {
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
              last_seen: now,
              last_rechecked: updates.lastRechecked || now,
              data_snapshot: updates.dataSnapshot || "",
              category: normalizeCategoryForType(updates.alertType, updates.category),
              ...(rowIndex != null ? { sheet_row_index: rowIndex } : {}),
            });
          }
          const sbRows = [...sbRowsByHash.values()];
          const subTasks = [];
          if (sbRows.length > 0) {
            for (let i = 0; i < sbRows.length; i += 200) {
              subTasks.push(sb.from("alert_memory").upsert(sbRows.slice(i, i + 200), { onConflict: "fingerprint_hash" }));
            }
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
        }
      } catch (sbErr) {
        console.warn("⚠️ Supabase updateAlertMemoryRowsBatch warning:", sbErr.message);
        if (supabaseActive && !shouldDualWriteLegacyControlPlaneSheets()) {
          throw sbErr;
        }
      }
    })());
  }

  if ((!supabaseActive || shouldDualWriteLegacyControlPlaneSheets()) && sheets && validSheetData.length > 0) {
    batchIoTasks.push(
      withRetry(() => sheets.spreadsheets.values.batchUpdate({
        spreadsheetId: automationCommanderSheetId,
        requestBody: {
          valueInputOption: "RAW",
          data: validSheetData,
        },
      }))
    );
  }

  await Promise.all(batchIoTasks);
}

export async function compactAlertMemory(sheets, automationCommanderSheetId, options = {}) {
  const { dryRun = false, force = false } = options;
  console.log(`[compactAlertMemory] Starting compaction for Automation Commander ${automationCommanderSheetId} (dryRun=${dryRun})...`);

  const supabaseActive = await isSupabaseControlPlaneActive();
  let existingRows = [];

  if (supabaseActive) {
    existingRows = await readAlertMemory(sheets, automationCommanderSheetId);
  } else {
    // Read all existing rows from sheet directly to be 100% authoritative
    const response = await withRetry(() => sheets.spreadsheets.values.get({
      spreadsheetId: automationCommanderSheetId,
      range: ALERT_MEMORY_RANGE,
    }));
    const rawRows = response.data.values || [];
    if (rawRows.length < 2) {
      console.log(`[compactAlertMemory] AlertMemory is empty or header only. Nothing to compact.`);
      return { originalRows: 0, keptRows: 0, prunedRows: 0 };
    }

    existingRows = rawRows.slice(1).map((row, i) => ({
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
  }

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
    if (s === "accepted" || s === "ignored" || s === "task") return 3;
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
    return { originalRows: existingRows.length, keptRows: kept.length, prunedRows: 0, optionsClearedCount: 0 };
  }

  if (dryRun) {
    return { originalRows: existingRows.length, keptRows: kept.length, prunedRows: prunedCount, optionsClearedCount };
  }

  const dualWriteSheets = !supabaseActive || shouldDualWriteLegacyControlPlaneSheets();

  if (dualWriteSheets && sheets) {
    // Re-assign sequential rowIndex for all kept rows (starting at row 2)
    for (let idx = 0; idx < kept.length; idx++) {
      kept[idx].rowIndex = idx + 2;
    }

    const rows2D = kept.map(r => [
      r.fingerprintHash || "",
      r.alertType || "",
      r.clientName || "",
      r.alertSummary || "",
      r.cachedOptionsJSON || "",
      r.status || "cached",
      r.ignoreReason || "",
      r.firstSeen || "",
      r.lastSeen || "",
      r.lastRechecked || "",
      r.dataSnapshot || "",
      normalizeCategoryForType(r.alertType || "", r.category || "discrepancy"),
    ]);

    const targetRange = `${ALERT_MEMORY_TAB}!A2:L${kept.length + 1}`;
    console.log(`[compactAlertMemory] Overwriting ${targetRange} with ${rows2D.length} compacted rows...`);

    await withRetry(() => sheets.spreadsheets.values.update({
      spreadsheetId: automationCommanderSheetId,
      range: targetRange,
      valueInputOption: "RAW",
      requestBody: { values: rows2D },
    }));

    // Clear any leftover rows from the old table
    const oldRowCount = existingRows.length + 1;
    const newRowCount = kept.length + 1;
    if (oldRowCount > newRowCount) {
      const clearRange = `${ALERT_MEMORY_TAB}!A${newRowCount + 1}:L${oldRowCount}`;
      console.log(`[compactAlertMemory] Clearing leftover rows: ${clearRange}...`);
      try {
        await withRetry(() => sheets.spreadsheets.values.clear({
          spreadsheetId: automationCommanderSheetId,
          range: clearRange,
        }));
      } catch (clearErr) {
        console.warn(`[compactAlertMemory] Warning clearing tail rows:`, clearErr.message);
      }
    }

    // Truncate sheet grid height to keep the Google Sheet compact and fast
    try {
      const meta = await withRetry(() => sheets.spreadsheets.get({
        spreadsheetId: automationCommanderSheetId,
        fields: "sheets.properties",
      }));
      const sheetTab = meta.data.sheets?.find(s => s.properties.title === ALERT_MEMORY_TAB);
      if (sheetTab) {
        const sheetId = sheetTab.properties.sheetId;
        const currentGridRows = sheetTab.properties.gridProperties?.rowCount || 0;
        const desiredGridRows = newRowCount + 25; // Keep small 25-row buffer for appends
        if (currentGridRows > desiredGridRows) {
          console.log(`[compactAlertMemory] Truncating grid height from ${currentGridRows} to ${desiredGridRows}...`);
          await withRetry(() => sheets.spreadsheets.batchUpdate({
            spreadsheetId: automationCommanderSheetId,
            requestBody: {
              requests: [
                {
                  deleteDimension: {
                    range: {
                      sheetId,
                      dimension: "ROWS",
                      startIndex: desiredGridRows,
                      endIndex: currentGridRows,
                    },
                  },
                },
              ],
            },
          }));
        }
      }
    } catch (truncateErr) {
      console.warn(`[compactAlertMemory] Warning truncating grid height:`, truncateErr.message);
    }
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
            await sb.from("alert_memory").delete().in("fingerprint_hash", prunedHashes.slice(i, i + 200));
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
          await sb.from("alert_memory").upsert(sbRows.slice(i, i + 500), { onConflict: "fingerprint_hash" });
        }
      }
    } catch (sbErr) {
      console.warn(`[compactAlertMemory] Supabase sync warning:`, sbErr.message);
    }
  }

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

  console.log(`[compactAlertMemory] ✅ Successfully compacted AlertMemory! Kept: ${kept.length}, Pruned: ${prunedCount}.`);
  return { originalRows: existingRows.length, keptRows: kept.length, prunedRows: prunedCount, optionsClearedCount };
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
        for (let i = 0; i < directHashes.length; i += 200) {
          const chunk = directHashes.slice(i, i + 200);
          await sb.from("alert_memory").delete().in("fingerprint_hash", chunk);
          if (shouldSyncPmaTasksMirror_()) {
            await sb.from("pma_tasks").delete().in("fingerprint_hash", chunk);
          }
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
            await sb.from("alert_memory").delete().in("sheet_row_index", chunk);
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
                await sb.from("pma_tasks").delete().in("fingerprint_hash", orphanedHashes.slice(i, i + 200));
              }
            }
            for (const h of orphanedHashes) {
              hashesToEvict.add(h);
            }
          }
        }
      }
    } catch (sbErr) {
      console.warn("⚠️ Supabase deleteAlertMemoryRows warning:", sbErr.message);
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

  if ((!supabaseActive || shouldDualWriteLegacyControlPlaneSheets()) && sheets && numericRowIndices.length > 0) {
    const spreadsheet = await sheets.spreadsheets.get({
      spreadsheetId: automationCommanderSheetId,
    });
    const sheet = spreadsheet.data.sheets.find(
      s => s.properties.title === ALERT_MEMORY_TAB
    );
    if (sheet) {
      const sheetId = sheet.properties.sheetId;
      const sorted = [...numericRowIndices].sort((a, b) => b - a);
      const requests = sorted.map(rowIndex => ({
        deleteDimension: {
          range: {
            sheetId,
            dimension: "ROWS",
            startIndex: rowIndex - 1,
            endIndex: rowIndex,
          },
        },
      }));

      await withRetry(() => sheets.spreadsheets.batchUpdate({
        spreadsheetId: automationCommanderSheetId,
        requestBody: { requests },
      }));
      console.log(`  🗑️ Deleted ${numericRowIndices.length} stale AlertMemory row(s)`);
    }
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
  const q = String(query || "").trim().toLowerCase();
  const cFilter = String(clientName || "").trim().toLowerCase();
  const sFilter = String(status || "all").trim().toLowerCase();

  if (isSupabaseConfigured()) {
    try {
      const sb = getSupabaseAdmin();
      if (sb) {
        let builder = sb
          .from("alert_memory")
          .select("fingerprint_hash, alert_type, client_name, alert_summary, status, ignore_reason, first_seen, last_seen, category, sheet_row_index")
          .order("updated_at", { ascending: false })
          .limit(Math.min(Number(limit) || 50, 200));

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
        if (q) {
          const safeQ = q.replace(/[%_*,()"'\\]/g, "");
          if (safeQ) {
            builder = builder.or(
              `fingerprint_hash.ilike.%${safeQ}%,alert_summary.ilike.%${safeQ}%,client_name.ilike.%${safeQ}%,alert_type.ilike.%${safeQ}%,ignore_reason.ilike.%${safeQ}%`
            );
          }
        }

        const { data: rows, error } = await builder;
        if (!error && Array.isArray(rows)) {
          return rows.map(r => ({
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
      if (!q) return true;
      return (
        String(r.fingerprintHash || "").toLowerCase().includes(q) ||
        String(r.alertSummary || "").toLowerCase().includes(q) ||
        String(r.clientName || "").toLowerCase().includes(q) ||
        String(r.alertType || "").toLowerCase().includes(q) ||
        String(r.ignoreReason || "").toLowerCase().includes(q)
      );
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
        await Promise.all([
          sb.from("alert_memory").delete().eq("fingerprint_hash", cleanHash),
          sb.from("pma_tasks").delete().eq("fingerprint_hash", cleanHash),
        ]);
      }
    } catch (sbErr) {
      console.warn("⚠️ Supabase deleteAlertMemoryEntryByHash warning:", sbErr.message);
    }
  }

  // 2. Delete matching rows from Automation Commander!AlertMemory sheet (only in legacy mode or explicit dual-write)
  let deletedSheetRows = 0;
  const supabaseActive = await isSupabaseControlPlaneActive();
  if ((!supabaseActive || shouldDualWriteLegacyControlPlaneSheets()) && sheets && automationCommanderSheetId) {
    try {
      const colAResp = await withRetry(() =>
        sheets.spreadsheets.values.get({
          spreadsheetId: automationCommanderSheetId,
          range: `${ALERT_MEMORY_TAB}!A2:C50000`,
        })
      );
      const colRows = colAResp.data?.values || [];
      const matchingIndices = [];
      colRows.forEach((r, idx) => {
        if (String(r[0] || "").trim() === cleanHash) {
          matchingIndices.push(idx + 2);
          if (!deletedClientName && r[2]) deletedClientName = String(r[2]).trim();
        }
      });
      if (matchingIndices.length > 0) {
        await deleteAlertMemoryRows(sheets, automationCommanderSheetId, matchingIndices);
        deletedSheetRows = matchingIndices.length;
      }
    } catch (sheetErr) {
      console.warn("⚠️ Sheet deleteAlertMemoryEntryByHash warning:", sheetErr.message);
    }
  }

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
      }
    } catch (sbErr) {
      console.warn("⚠️ Supabase archiveClientAlertMemory warning:", sbErr.message);
    }
  }

  const supabaseActive = await isSupabaseControlPlaneActive();
  if ((!supabaseActive || shouldDualWriteLegacyControlPlaneSheets()) && sheets && automationCommanderSheetId) {
    try {
      const resp = await withRetry(() =>
        sheets.spreadsheets.values.get({
          spreadsheetId: automationCommanderSheetId,
          range: `${ALERT_MEMORY_TAB}!A2:F50000`,
        })
      );
      const sheetRows = resp.data?.values || [];
      const dataUpdates = [];
      sheetRows.forEach((r, idx) => {
        const cName = String(r[2] || "").trim().toLowerCase();
        const st = String(r[5] || "").trim().toLowerCase();
        if (targetLowerSet.has(cName) && (st === "cached" || st === "pending_automation")) {
          if (r[0]) archivedHashes.add(String(r[0]).trim());
          dataUpdates.push({
            range: `${ALERT_MEMORY_TAB}!F${idx + 2}`,
            values: [["superseded"]],
          });
        }
      });
      for (let i = 0; i < dataUpdates.length; i += 200) {
        const chunk = dataUpdates.slice(i, i + 200);
        await withRetry(() =>
          sheets.spreadsheets.values.batchUpdate({
            spreadsheetId: automationCommanderSheetId,
            requestBody: {
              valueInputOption: "RAW",
              data: chunk,
            },
          })
        );
      }
    } catch (sheetErr) {
      console.warn("⚠️ Sheet archiveClientAlertMemory warning:", sheetErr.message);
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

