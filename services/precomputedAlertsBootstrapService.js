import { createHash, randomUUID } from "crypto";
import { redisClient, ensureRedisConnected } from "./redisClient.js";
import { getSupabaseAdmin, fetchAllPagedRows, isSupabaseControlPlaneActive } from "./supabaseClient.js";
import {
  matchesClientName,
  getClientManagerClientMap,
  getCanonicalAcSheetId,
  canViewSalariesAndDividends,
} from "./userPermissions.js";
import { buildAlertFingerprint, buildCrmLegacyCompatFingerprints } from "./alertFingerprint.js";
import { isFinishedUninvoicedNewJobAlert } from "./utils/proactiveJobAlertSuperseding.js";
import {
  ADMIN_ONLY_ALERT_TYPES,
  isRetiredAlertType,
  detectCrmCopiedDeleteSourceTab,
  resolveCrmCopiedDeleteLabel,
  sanitizeSpreadsheetTerms,
  sanitizeTriageAlertCollectionForNonAdmin_,
  sanitizeNoActionResultsMapForNonAdmin_,
} from "../utils/helpers.js";

export const TRIAGE_SESSION_TTL_SECONDS = 3600;
export const PRECOMPUTED_KEY = "triage_precomputed";
export const PRECOMPUTED_META_KEY = "triage_precomputed:meta";
export const PRECOMPUTED_INDEX_KEY = "pulse:triage_precomputed:index";
export const PRECOMPUTED_CLIENT_PREFIX = "pulse:triage_precomputed:client:";
export const PRECOMPUTED_VER_KEY = "triage_precomputed_ver";
export const PRECOMPUTED_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const PMA_TRIAGE_REFRESH_STATUS_KEY = "pulse:triage_refresh_status";
const PRECOMPUTED_MIRROR_MAX_BYTES = 2 * 1024 * 1024;
const PRECOMPUTED_TTL_SECS = 86400 * 7;
const CLIENTS_META_REDIS_KEY = "pulse:triage:clients_meta_v1";
const CLIENTS_META_REDIS_TTL_SECS = 60;
const CLIENTS_META_L1_TTL_MS = 30 * 1000;
const FAST_HANDLED_MEMORY_TTL_MS = 30 * 1000;

export const FLAG_NAMES = {
  invoiceDashboardDiscr: "Invoice dashboard discr",
  crmPipeDashDiscr: "CRM pipe dash discr",
  crmPipeAppDiscr: "CRM pipe app discr",
  crmConfDashDiscr: "CRM conf dash discr",
  crmConfAppDiscr: "CRM conf app discr",
  crmCopiedConfChecked: "Pipeline job promoted to confirmed",
  crmCopiedConfUnchecked: "Confirmed job demoted back to pipeline",
  crmCopiedConfDelete: "Confirmed job automatically removed via CRM sync",
  retainerInvoicesCreated: "Retainer invoices created",
  retainerInvoicesDeleted: "Retainer invoices deleted",
  contractorsDashboardDiscr: "Contractors discrepancies",
  passThroughDashboardDiscr: "Pass-through discrepancies",
  expenseDashboardDiscr: "Contractors discrepancies",
  expenseAdded: "Expense added",
  expenseUnreconGaps: "Stale unreceived expense date changed",
  invoiceStaleUnsentChanges: "Stale unsent invoice send date changed",
};

function isClientRecordInSetupMode_(clientRow, setupStateRow) {
  if (clientRow?.metadata?.setupMode === true) return true;
  if (clientRow?.metadata?.pulseLive === true || clientRow?.metadata?.setupMode === false) return false;
  return String(setupStateRow?.setup_status || "").trim().toUpperCase() === "IN_PROGRESS";
}

export function normalizePrecomputedClientSlug(clientName) {
  return encodeURIComponent(String(clientName || "__unassigned__").trim().toLowerCase());
}

export function getPrecomputedClientShardKey(clientName) {
  return `${PRECOMPUTED_CLIENT_PREFIX}${normalizePrecomputedClientSlug(clientName)}`;
}

function isSafePrecompKey_(k) {
  return Boolean(k) && k !== "__proto__" && k !== "constructor" && k !== "prototype";
}

function createEmptyClientShard_(clientName = "") {
  return {
    clientName: String(clientName || "").trim(),
    alerts: [],
    noActionAlerts: [],
    proactiveAlerts: [],
    clientFlagEntry: null,
    noActionAnalysisResults: Object.create(null),
  };
}

function partitionPrecomputedByClient_(preObj) {
  const shardsBySlug = new Map();
  const clientSlugs = Object.create(null);
  const ensureShard = (rawName) => {
    const cleanName = String(rawName || "").trim();
    const slug = normalizePrecomputedClientSlug(cleanName);
    if (!shardsBySlug.has(slug)) {
      shardsBySlug.set(slug, createEmptyClientShard_(cleanName));
      clientSlugs[slug] = cleanName;
    } else if (!shardsBySlug.get(slug).clientName && cleanName) {
      shardsBySlug.get(slug).clientName = cleanName;
      clientSlugs[slug] = cleanName;
    }
    return shardsBySlug.get(slug);
  };

  for (const a of Array.isArray(preObj?.alerts) ? preObj.alerts : []) {
    ensureShard(a?.clientName).alerts.push(a);
  }
  for (const na of Array.isArray(preObj?.noActionAlerts) ? preObj.noActionAlerts : []) {
    ensureShard(na?.clientName).noActionAlerts.push(na);
  }
  for (const pa of Array.isArray(preObj?.proactiveAlerts) ? preObj.proactiveAlerts : []) {
    ensureShard(pa?.clientName).proactiveAlerts.push(pa);
  }
  for (const cf of Array.isArray(preObj?.clientsWithFlags) ? preObj.clientsWithFlags : []) {
    const sh = ensureShard(cf?.clientName);
    sh.clientFlagEntry = cf;
  }
  const analysisMap =
    preObj?.noActionAnalysisResults && typeof preObj.noActionAnalysisResults === "object"
      ? preObj.noActionAnalysisResults
      : {};
  for (const [k, v] of Object.entries(analysisMap)) {
    if (!isSafePrecompKey_(k)) continue;
    const sepIdx = k.indexOf("___");
    const cName = sepIdx > 0 ? k.slice(0, sepIdx) : "";
    const sh = ensureShard(cName);
    sh.noActionAnalysisResults[k] = v;
  }

  return { shardsBySlug, clientSlugs };
}

function assemblePrecomputedFromShards_(indexObj, shardObjs = []) {
  const alerts = [];
  const noActionAlerts = [];
  const proactiveAlerts = [];
  const clientsWithFlags = [];
  const noActionAnalysisResults = {};

  for (const sh of shardObjs) {
    if (!sh || typeof sh !== "object") continue;
    if (Array.isArray(sh.alerts)) alerts.push(...sh.alerts);
    if (Array.isArray(sh.noActionAlerts)) noActionAlerts.push(...sh.noActionAlerts);
    if (Array.isArray(sh.proactiveAlerts)) proactiveAlerts.push(...sh.proactiveAlerts);
    if (sh.clientFlagEntry && typeof sh.clientFlagEntry === "object") {
      clientsWithFlags.push(sh.clientFlagEntry);
    }
    if (sh.noActionAnalysisResults && typeof sh.noActionAnalysisResults === "object") {
      for (const [k, v] of Object.entries(sh.noActionAnalysisResults)) {
        if (isSafePrecompKey_(k)) noActionAnalysisResults[k] = v;
      }
    }
  }

  return {
    computedAt: indexObj?.computedAt ?? null,
    ...(indexObj?.lastSingleClientRefreshAt ? { lastSingleClientRefreshAt: indexObj.lastSingleClientRefreshAt } : {}),
    ...(indexObj?.lastSingleClientRefreshed ? { lastSingleClientRefreshed: indexObj.lastSingleClientRefreshed } : {}),
    totalAlerts: alerts.length,
    noActionCount: noActionAlerts.length,
    alerts,
    noActionAlerts,
    proactiveAlerts,
    clientsWithFlags,
    noActionAnalysisResults,
  };
}

async function mGetKeysChunked_(keys = [], chunkSize = 50) {
  if (!redisClient?.isOpen || !Array.isArray(keys) || keys.length === 0) return [];
  const out = [];
  for (let i = 0; i < keys.length; i += chunkSize) {
    const slice = keys.slice(i, i + chunkSize);
    if (typeof redisClient.mGet === "function") {
      const vals = await redisClient.mGet(slice);
      out.push(...(Array.isArray(vals) ? vals : slice.map(() => null)));
    } else {
      const vals = await Promise.all(slice.map((k) => redisClient.get(k).catch(() => null)));
      out.push(...vals);
    }
  }
  return out;
}

let _precomputedMemoryCache = null;
let _precomputedMemoryVer = null;
let _precomputedCachedAt = 0;
let _clientsMetaMemoryCache = null;
let _clientsMetaCachedAt = 0;
let _fastHandledHashesCache = null;
let _fastHandledHashesAcId = null;
let _fastHandledHashesVer = null;
let _fastHandledHashesCachedAt = 0;

export function invalidateFastHandledHashesMemoryCache() {
  _fastHandledHashesCache = null;
  _fastHandledHashesAcId = null;
  _fastHandledHashesVer = null;
  _fastHandledHashesCachedAt = 0;
}

export function invalidatePrecomputedMemoryCache() {
  _precomputedMemoryCache = null;
  _precomputedMemoryVer = null;
  _precomputedCachedAt = 0;
  _clientsMetaMemoryCache = null;
  _clientsMetaCachedAt = 0;
}

export async function bumpPrecomputedCacheVersion() {
  if (!redisClient?.isOpen) return null;
  try {
    const nextVer = await redisClient.incr(PRECOMPUTED_VER_KEY);
    redisClient.expire(PRECOMPUTED_VER_KEY, 86400 * 7).catch(() => { });
    return String(nextVer);
  } catch {
    return null;
  }
}

export async function writePrecomputedMetaKey_(preObj) {
  if (!redisClient?.isOpen || !preObj || typeof preObj !== "object" || !preObj.computedAt) return;
  try {
    const metaPayload = JSON.stringify({
      computedAt: preObj.computedAt,
      alertsCount: Array.isArray(preObj.alerts) ? preObj.alerts.length : (Number(preObj.totalAlerts) || 0),
      noActionCount: Array.isArray(preObj.noActionAlerts) ? preObj.noActionAlerts.length : (Number(preObj.noActionCount) || 0),
      updatedAt: new Date().toISOString(),
    });
    await redisClient.set(PRECOMPUTED_META_KEY, metaPayload, { EX: 86400 * 7 });
  } catch { }
}

export async function readPrecomputedCache({ onlyClientNames = null, bypassMemory = false } = {}) {
  await ensureRedisConnected(1000).catch(() => false);
  const filterList =
    Array.isArray(onlyClientNames) || onlyClientNames instanceof Set
      ? [...onlyClientNames].map((n) => String(n || "").trim()).filter(Boolean)
      : null;
  const hasFilter = filterList !== null;

  if (!hasFilter && !bypassMemory && _precomputedMemoryCache && Date.now() - _precomputedCachedAt < 60000) {
    let memValid = true;
    if (redisClient?.isOpen) {
      try {
        const remoteVer = await redisClient.get(PRECOMPUTED_VER_KEY);
        if (remoteVer && remoteVer !== _precomputedMemoryVer) {
          memValid = false;
        }
      } catch { }
    }
    if (memValid) {
      try {
        return JSON.parse(_precomputedMemoryCache);
      } catch {
        _precomputedMemoryCache = null;
        _precomputedMemoryVer = null;
      }
    } else {
      _precomputedMemoryCache = null;
      _precomputedMemoryVer = null;
    }
  }

  if (!redisClient?.isOpen) return null;

  let indexRaw = null;
  let remoteVer = null;
  if (typeof redisClient.mGet === "function") {
    [indexRaw, remoteVer] = await redisClient.mGet([PRECOMPUTED_INDEX_KEY, PRECOMPUTED_VER_KEY]).catch(() => [null, null]);
  } else {
    [indexRaw, remoteVer] = await Promise.all([
      redisClient.get(PRECOMPUTED_INDEX_KEY).catch(() => null),
      redisClient.get(PRECOMPUTED_VER_KEY).catch(() => null),
    ]);
  }

  if (indexRaw) {
    try {
      const indexObj = JSON.parse(indexRaw);
      if (indexObj && indexObj.schemaVersion === 2 && indexObj.clientSlugs && typeof indexObj.clientSlugs === "object") {
        const allSlugs = Object.keys(indexObj.clientSlugs).filter(isSafePrecompKey_);
        let targetSlugs = allSlugs;
        if (hasFilter) {
          if (filterList.length === 0) {
            return assemblePrecomputedFromShards_(indexObj, []);
          }
          const lowerSet = new Set(filterList.map((n) => n.toLowerCase()));
          targetSlugs = allSlugs.filter((slug) => {
            const cName = String(indexObj.clientSlugs[slug] || "").trim();
            if (!cName) return false;
            if (lowerSet.has(cName.toLowerCase())) return true;
            return filterList.some((assigned) => matchesClientName(assigned, cName));
          });
        }
        const shardKeys = targetSlugs.map((slug) => `${PRECOMPUTED_CLIENT_PREFIX}${slug}`);
        const shardRaws = await mGetKeysChunked_(shardKeys, 50);
        const shardObjs = [];
        for (const sr of shardRaws) {
          if (!sr) continue;
          try {
            shardObjs.push(JSON.parse(sr));
          } catch { }
        }
        const assembled = assemblePrecomputedFromShards_(indexObj, shardObjs);
        if (!hasFilter) {
          _precomputedMemoryCache = JSON.stringify(assembled);
          _precomputedMemoryVer = remoteVer ? String(remoteVer) : "0";
          _precomputedCachedAt = Date.now();
        }
        return assembled;
      }
    } catch { }
  }

  const legacyRaw = await redisClient.get(PRECOMPUTED_KEY).catch(() => null);
  if (!legacyRaw) return null;
  try {
    const parsed = JSON.parse(legacyRaw);
    if (!parsed || typeof parsed !== "object" || parsed.sharded === true) return null;
    if (!hasFilter) {
      _precomputedMemoryCache = legacyRaw;
      _precomputedMemoryVer = remoteVer ? String(remoteVer) : "0";
      _precomputedCachedAt = Date.now();
      return parsed;
    }
    const keep = (item) =>
      filterList.some((assigned) => matchesClientName(assigned, item?.clientName));
    const filteredAlerts = Array.isArray(parsed.alerts) ? parsed.alerts.filter(keep) : [];
    const filteredNoAction = Array.isArray(parsed.noActionAlerts) ? parsed.noActionAlerts.filter(keep) : [];
    const filteredProactive = Array.isArray(parsed.proactiveAlerts) ? parsed.proactiveAlerts.filter(keep) : [];
    const filteredClients = Array.isArray(parsed.clientsWithFlags) ? parsed.clientsWithFlags.filter(keep) : [];
    const filteredAnalysis = {};
    if (parsed.noActionAnalysisResults && typeof parsed.noActionAnalysisResults === "object") {
      for (const [k, v] of Object.entries(parsed.noActionAnalysisResults)) {
        if (!isSafePrecompKey_(k)) continue;
        const sepIdx = k.indexOf("___");
        const cName = sepIdx > 0 ? k.slice(0, sepIdx) : "";
        if (filterList.some((assigned) => matchesClientName(assigned, cName))) {
          filteredAnalysis[k] = v;
        }
      }
    }
    return {
      ...parsed,
      alerts: filteredAlerts,
      noActionAlerts: filteredNoAction,
      proactiveAlerts: filteredProactive,
      clientsWithFlags: filteredClients,
      noActionAnalysisResults: filteredAnalysis,
      totalAlerts: filteredAlerts.length,
      noActionCount: filteredNoAction.length,
    };
  } catch {
    return null;
  }
}

export async function writePrecomputedClientShard(
  clientName,
  shardData = {},
  { preserveExistingComputedAt = true, computedAt = undefined } = {}
) {
  const cleanName = String(clientName || "").trim();
  if (!cleanName) return null;
  await ensureRedisConnected(2000).catch(() => false);
  if (!redisClient?.isOpen) return null;

  const slug = normalizePrecomputedClientSlug(cleanName);
  const shardKey = `${PRECOMPUTED_CLIENT_PREFIX}${slug}`;
  const idxLockKey = "pulse:lock:triage_precomputed_index";
  const idxLockToken = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  let idxLockHeld = false;
  const lockDeadline = Date.now() + 2500;
  while (Date.now() < lockDeadline) {
    try {
      const ok = await redisClient.set(idxLockKey, idxLockToken, { NX: true, EX: 5 });
      if (ok) {
        idxLockHeld = true;
        break;
      }
    } catch {
      break;
    }
    await new Promise((r) => setTimeout(r, 80));
  }

  try {
    let indexObj = null;
    const indexRaw = await redisClient.get(PRECOMPUTED_INDEX_KEY).catch(() => null);
    if (indexRaw) {
      try {
        const parsed = JSON.parse(indexRaw);
        if (parsed && parsed.schemaVersion === 2 && parsed.clientSlugs && typeof parsed.clientSlugs === "object") {
          indexObj = parsed;
        }
      } catch { }
    }

    let legacyMirrorObj = null;
    const legacyRaw = await redisClient.get(PRECOMPUTED_KEY).catch(() => null);
    if (legacyRaw) {
      try {
        const parsed = JSON.parse(legacyRaw);
        if (parsed && typeof parsed === "object" && parsed.sharded !== true) {
          legacyMirrorObj = parsed;
        }
      } catch { }
    }

    if (!indexObj && legacyMirrorObj) {
      await writePrecomputedCache(legacyMirrorObj);
      const reReadIdx = await redisClient.get(PRECOMPUTED_INDEX_KEY).catch(() => null);
      if (reReadIdx) {
        try {
          indexObj = JSON.parse(reReadIdx);
        } catch { }
      }
    }

    const prevShardRaw = await redisClient.get(shardKey).catch(() => null);
    let prevShard = null;
    if (prevShardRaw) {
      try {
        prevShard = JSON.parse(prevShardRaw);
      } catch { }
    }

    const nextShard = {
      clientName: cleanName,
      alerts: Array.isArray(shardData?.alerts) ? shardData.alerts : [],
      noActionAlerts: Array.isArray(shardData?.noActionAlerts) ? shardData.noActionAlerts : [],
      proactiveAlerts: Array.isArray(shardData?.proactiveAlerts) ? shardData.proactiveAlerts : [],
      clientFlagEntry: shardData?.clientFlagEntry ?? null,
      noActionAnalysisResults:
        shardData?.noActionAnalysisResults && typeof shardData.noActionAnalysisResults === "object"
          ? shardData.noActionAnalysisResults
          : {},
    };

    const prevAlertsLen = Array.isArray(prevShard?.alerts) ? prevShard.alerts.length : 0;
    const prevNoActionLen = Array.isArray(prevShard?.noActionAlerts) ? prevShard.noActionAlerts.length : 0;
    const hasAnyData =
      nextShard.alerts.length > 0 ||
      nextShard.noActionAlerts.length > 0 ||
      nextShard.proactiveAlerts.length > 0 ||
      Boolean(nextShard.clientFlagEntry) ||
      Object.keys(nextShard.noActionAnalysisResults).length > 0;

    const nextClientSlugs = { ...(indexObj?.clientSlugs || {}) };
    if (hasAnyData) {
      nextClientSlugs[slug] = cleanName;
    } else {
      delete nextClientSlugs[slug];
    }

    const effectiveComputedAt = preserveExistingComputedAt
      ? (indexObj?.computedAt || legacyMirrorObj?.computedAt || computedAt || Date.now())
      : (computedAt || Date.now());

    const nextTotalAlerts = Math.max(0, (Number(indexObj?.totalAlerts) || 0) - prevAlertsLen + nextShard.alerts.length);
    const nextNoActionCount = Math.max(
      0,
      (Number(indexObj?.noActionCount) || 0) - prevNoActionLen + nextShard.noActionAlerts.length
    );

    const nextIndex = {
      schemaVersion: 2,
      computedAt: effectiveComputedAt,
      lastSingleClientRefreshAt: new Date().toISOString(),
      lastSingleClientRefreshed: cleanName,
      totalAlerts: nextTotalAlerts,
      noActionCount: nextNoActionCount,
      clientSlugs: nextClientSlugs,
    };

    if (hasAnyData) {
      await redisClient.set(shardKey, JSON.stringify(nextShard), { EX: PRECOMPUTED_TTL_SECS });
    } else {
      await redisClient.del(shardKey).catch(() => { });
    }
    await redisClient.set(PRECOMPUTED_INDEX_KEY, JSON.stringify(nextIndex), { EX: PRECOMPUTED_TTL_SECS });

    if (legacyMirrorObj) {
      const isOther = (item) => !matchesClientName(cleanName, item?.clientName);
      const mergedAlerts = [
        ...(Array.isArray(legacyMirrorObj.alerts) ? legacyMirrorObj.alerts.filter(isOther) : []),
        ...nextShard.alerts,
      ];
      const mergedNoAction = [
        ...(Array.isArray(legacyMirrorObj.noActionAlerts) ? legacyMirrorObj.noActionAlerts.filter(isOther) : []),
        ...nextShard.noActionAlerts,
      ];
      const mergedProactive = [
        ...(Array.isArray(legacyMirrorObj.proactiveAlerts) ? legacyMirrorObj.proactiveAlerts.filter(isOther) : []),
        ...nextShard.proactiveAlerts,
      ];
      const mergedClients = [
        ...(Array.isArray(legacyMirrorObj.clientsWithFlags) ? legacyMirrorObj.clientsWithFlags.filter(isOther) : []),
        ...(nextShard.clientFlagEntry ? [nextShard.clientFlagEntry] : []),
      ];
      const mergedAnalysis = {};
      if (legacyMirrorObj.noActionAnalysisResults && typeof legacyMirrorObj.noActionAnalysisResults === "object") {
        for (const [k, v] of Object.entries(legacyMirrorObj.noActionAnalysisResults)) {
          if (!isSafePrecompKey_(k)) continue;
          const sepIdx = k.indexOf("___");
          const cName = sepIdx > 0 ? k.slice(0, sepIdx) : "";
          if (!matchesClientName(cleanName, cName)) mergedAnalysis[k] = v;
        }
      }
      for (const [k, v] of Object.entries(nextShard.noActionAnalysisResults)) {
        if (isSafePrecompKey_(k)) mergedAnalysis[k] = v;
      }
      const patchedLegacy = {
        ...legacyMirrorObj,
        computedAt: effectiveComputedAt,
        lastSingleClientRefreshAt: nextIndex.lastSingleClientRefreshAt,
        lastSingleClientRefreshed: cleanName,
        alerts: mergedAlerts,
        noActionAlerts: mergedNoAction,
        proactiveAlerts: mergedProactive,
        clientsWithFlags: mergedClients,
        noActionAnalysisResults: mergedAnalysis,
        totalAlerts: mergedAlerts.length,
        noActionCount: mergedNoAction.length,
      };
      nextIndex.totalAlerts = patchedLegacy.totalAlerts;
      nextIndex.noActionCount = patchedLegacy.noActionCount;
      await redisClient.set(PRECOMPUTED_INDEX_KEY, JSON.stringify(nextIndex), { EX: PRECOMPUTED_TTL_SECS });
      const serialized = JSON.stringify(patchedLegacy);
      if (serialized.length <= PRECOMPUTED_MIRROR_MAX_BYTES) {
        await redisClient.set(PRECOMPUTED_KEY, serialized, { EX: PRECOMPUTED_TTL_SECS });
      } else {
        await redisClient.set(
          PRECOMPUTED_KEY,
          JSON.stringify({
            computedAt: effectiveComputedAt,
            sharded: true,
            totalAlerts: patchedLegacy.totalAlerts,
            noActionCount: patchedLegacy.noActionCount,
          }),
          { EX: PRECOMPUTED_TTL_SECS }
        );
      }
    } else {
      await redisClient.set(
        PRECOMPUTED_KEY,
        JSON.stringify({
          computedAt: effectiveComputedAt,
          sharded: true,
          totalAlerts: nextIndex.totalAlerts,
          noActionCount: nextIndex.noActionCount,
        }),
        { EX: PRECOMPUTED_TTL_SECS }
      );
    }

    await writePrecomputedMetaKey_(nextIndex);
    await bumpPrecomputedCacheVersion();
    invalidatePrecomputedMemoryCache();
    return nextIndex;
  } finally {
    if (idxLockHeld && redisClient?.isOpen) {
      try {
        if (typeof redisClient.eval === "function") {
          await redisClient.eval(
            "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
            { keys: [idxLockKey], arguments: [idxLockToken] }
          );
        } else {
          const cur = await redisClient.get(idxLockKey);
          if (cur === idxLockToken) await redisClient.del(idxLockKey);
        }
      } catch { }
    }
  }
}

export async function writePrecomputedCache(preObjOrStr) {
  let preObj = null;
  if (typeof preObjOrStr === "string") {
    try {
      const parsed = JSON.parse(preObjOrStr);
      if (parsed && typeof parsed === "object") preObj = parsed;
    } catch { }
  } else if (preObjOrStr && typeof preObjOrStr === "object") {
    preObj = preObjOrStr;
  }
  const serialized = typeof preObjOrStr === "string" ? preObjOrStr : JSON.stringify(preObjOrStr);
  await ensureRedisConnected(2000).catch(() => false);
  if (redisClient?.isOpen) {
    let prevSlugs = [];
    try {
      const prevIdxRaw = await redisClient.get(PRECOMPUTED_INDEX_KEY).catch(() => null);
      if (prevIdxRaw) {
        const prevIdx = JSON.parse(prevIdxRaw);
        if (prevIdx?.clientSlugs && typeof prevIdx.clientSlugs === "object") {
          prevSlugs = Object.keys(prevIdx.clientSlugs).filter(isSafePrecompKey_);
        }
      }
    } catch { }

    if (preObj && typeof preObj === "object" && preObj.sharded !== true) {
      const { shardsBySlug, clientSlugs } = partitionPrecomputedByClient_(preObj);
      const shardEntries = [...shardsBySlug.entries()];
      for (let i = 0; i < shardEntries.length; i += 25) {
        await Promise.all(
          shardEntries.slice(i, i + 25).map(([slug, shard]) =>
            redisClient
              .set(`${PRECOMPUTED_CLIENT_PREFIX}${slug}`, JSON.stringify(shard), { EX: PRECOMPUTED_TTL_SECS })
              .catch(() => { })
          )
        );
      }
      const nextSlugSet = new Set(Object.keys(clientSlugs));
      const staleShardKeys = prevSlugs
        .filter((s) => !nextSlugSet.has(s))
        .map((s) => `${PRECOMPUTED_CLIENT_PREFIX}${s}`);
      if (staleShardKeys.length > 0) {
        await redisClient.del(staleShardKeys).catch(() => { });
      }
      const indexPayload = {
        schemaVersion: 2,
        computedAt: preObj.computedAt ?? null,
        ...(preObj.lastSingleClientRefreshAt ? { lastSingleClientRefreshAt: preObj.lastSingleClientRefreshAt } : {}),
        ...(preObj.lastSingleClientRefreshed ? { lastSingleClientRefreshed: preObj.lastSingleClientRefreshed } : {}),
        totalAlerts: Array.isArray(preObj.alerts) ? preObj.alerts.length : (Number(preObj.totalAlerts) || 0),
        noActionCount: Array.isArray(preObj.noActionAlerts) ? preObj.noActionAlerts.length : (Number(preObj.noActionCount) || 0),
        clientSlugs,
      };
      await redisClient.set(PRECOMPUTED_INDEX_KEY, JSON.stringify(indexPayload), { EX: PRECOMPUTED_TTL_SECS });

      if (serialized.length <= PRECOMPUTED_MIRROR_MAX_BYTES) {
        await redisClient.set(PRECOMPUTED_KEY, serialized, { EX: PRECOMPUTED_TTL_SECS });
      } else {
        await redisClient.set(
          PRECOMPUTED_KEY,
          JSON.stringify({
            computedAt: preObj.computedAt ?? null,
            sharded: true,
            totalAlerts: indexPayload.totalAlerts,
            noActionCount: indexPayload.noActionCount,
          }),
          { EX: PRECOMPUTED_TTL_SECS }
        );
      }
    } else {
      await redisClient.set(PRECOMPUTED_KEY, serialized, { EX: PRECOMPUTED_TTL_SECS });
    }

    if (preObj?.computedAt) {
      await writePrecomputedMetaKey_(preObj);
    }
    const verStr = await bumpPrecomputedCacheVersion();
    _precomputedMemoryCache = serialized.length <= PRECOMPUTED_MIRROR_MAX_BYTES ? serialized : null;
    _precomputedMemoryVer = verStr || _precomputedMemoryVer;
    _precomputedCachedAt = _precomputedMemoryCache ? Date.now() : 0;
  }
  return serialized;
}

export async function getTriageRefreshStatus() {
  try {
    if (!redisClient?.isOpen) await ensureRedisConnected(1000).catch(() => false);
    if (!redisClient?.isOpen) return { status: "idle" };
    const raw = await redisClient.get(PMA_TRIAGE_REFRESH_STATUS_KEY);
    if (!raw) return { status: "idle" };
    const parsed = JSON.parse(raw);
    if (parsed.status === "running" && Date.now() - (parsed.updatedAt || 0) > 180000) {
      return { status: "stalled", error: "Previous refresh timed out", updatedAt: parsed.updatedAt };
    }
    return parsed;
  } catch (err) {
    console.error("Error reading triage refresh status:", err);
    return { status: "transient_error", error: err.message || "Transient status read error" };
  }
}

export async function setTriageRefreshStatus(statusObj, ttlSecs = 300) {
  try {
    if (!redisClient?.isOpen) await redisClient.connect();
    await redisClient.set(PMA_TRIAGE_REFRESH_STATUS_KEY, JSON.stringify(statusObj), { EX: ttlSecs });
  } catch (err) {
    console.error("Error setting triage refresh status:", err);
  }
}

export function isMissingExpenseDiscrepancyAlert(alert) {
  if (!alert) return false;
  return String(alert.data?.flags?.[0] ?? "").trim() === "1";
}

/**
 * Single deduplicated + cached lookup returning both:
 *   - excludedClientNamesSet: lowercase Set of inactive/archived/suspended/setup/sandbox clients
 *   - clientUuidByLower: Map<lowercaseClientName, clientUuid>
 */
export async function getPrecomputedClientsMeta({ bypassCache = false, allowSupabaseFallback = true } = {}) {
  const nowMs = Date.now();
  if (!bypassCache && _clientsMetaMemoryCache && (nowMs - _clientsMetaCachedAt < CLIENTS_META_L1_TTL_MS)) {
    return _clientsMetaMemoryCache;
  }

  if (bypassCache && redisClient?.isOpen) {
    redisClient.del(CLIENTS_META_REDIS_KEY).catch(() => { });
  } else if (!bypassCache && redisClient?.isOpen) {
    try {
      const raw = await redisClient.get(CLIENTS_META_REDIS_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && Array.isArray(parsed.excludedNames) && Array.isArray(parsed.uuidEntries)) {
          const meta = {
            excludedClientNamesSet: new Set(parsed.excludedNames),
            clientUuidByLower: new Map(parsed.uuidEntries),
          };
          _clientsMetaMemoryCache = meta;
          _clientsMetaCachedAt = nowMs;
          return meta;
        }
      }
    } catch { }
  }

  if (!allowSupabaseFallback) {
    return _clientsMetaMemoryCache || { excludedClientNamesSet: new Set(), clientUuidByLower: new Map() };
  }

  try {
    const sb = getSupabaseAdmin();
    if (!sb) {
      return _clientsMetaMemoryCache || { excludedClientNamesSet: new Set(), clientUuidByLower: new Map() };
    }
    const [{ data: statusRows, error }, { data: setupRows, error: setupErr }] = await Promise.all([
      fetchAllPagedRows(() => sb.from("clients").select("id, client_name, status, metadata").order("id", { ascending: true })),
      fetchAllPagedRows(() => sb.from("client_setup_state").select("normalized_key, setup_status").order("normalized_key", { ascending: true })),
    ]);
    if (error || setupErr || !Array.isArray(statusRows)) {
      console.warn("⚠️ getPrecomputedClientsMeta Supabase query warning:", error?.message || setupErr?.message || "no rows returned");
      return _clientsMetaMemoryCache || { excludedClientNamesSet: new Set(), clientUuidByLower: new Map() };
    }
    const setupByKey = new Map();
    for (const s of setupRows || []) {
      const k = String(s?.normalized_key || "").trim().toLowerCase();
      if (k) setupByKey.set(k, s);
    }
    const excluded = new Set();
    const uuidByLower = new Map();
    for (const c of statusRows) {
      const rawName = String(c?.client_name || "").trim();
      if (!rawName) continue;
      const lowerName = rawName.toLowerCase();
      if (c?.id) uuidByLower.set(lowerName, c.id);
      const normKey = lowerName.replace(/[^a-z0-9_-]/g, "_");
      const eff = String(c?.metadata?.statusOverride || c?.status || "live").trim().toLowerCase();
      const isSetup = isClientRecordInSetupMode_(c, setupByKey.get(normKey) || setupByKey.get(lowerName) || null);
      if (
        eff === "inactive" ||
        eff === "archived" ||
        eff === "suspended" ||
        eff === "setup" ||
        isSetup ||
        c?.metadata?.isSandboxTest === true
      ) {
        excluded.add(lowerName);
      }
    }
    const meta = { excludedClientNamesSet: excluded, clientUuidByLower: uuidByLower };
    _clientsMetaMemoryCache = meta;
    _clientsMetaCachedAt = nowMs;
    if (redisClient?.isOpen) {
      redisClient
        .set(
          CLIENTS_META_REDIS_KEY,
          JSON.stringify({
            excludedNames: [...excluded],
            uuidEntries: [...uuidByLower.entries()],
          }),
          { EX: CLIENTS_META_REDIS_TTL_SECS }
        )
        .catch(() => { });
    }
    return meta;
  } catch (err) {
    console.warn("⚠️ getPrecomputedClientsMeta error:", err?.message || err);
    return _clientsMetaMemoryCache || { excludedClientNamesSet: new Set(), clientUuidByLower: new Map() };
  }
}

export async function getExcludedClientNamesSet({ bypassCache = false } = {}) {
  const { excludedClientNamesSet } = await getPrecomputedClientsMeta({ bypassCache, allowSupabaseFallback: true });
  return excludedClientNamesSet;
}

/**
 * Lightweight handled-hashes reader that avoids importing sheetsClient.js.
 * Reads L1 memory (versioned against Redis) -> Redis `pulse:alert_memory_handled:<acId>`.
 * When `allowSupabaseFallback` is true and Redis misses while Supabase is active,
 * queries indexed Supabase tables (matching readHandledAlertHashes in alertMemory.js verbatim).
 */
export async function readHandledAlertHashesFast(
  automationCommanderSheetId,
  { allowSupabaseFallback = true } = {}
) {
  const now = Date.now();
  const cacheKey = `pulse:alert_memory_handled:${automationCommanderSheetId}`;
  const verKey = `pulse:alert_memory_handled_ver:${automationCommanderSheetId}`;

  if (
    _fastHandledHashesCache &&
    _fastHandledHashesAcId === automationCommanderSheetId &&
    (now - _fastHandledHashesCachedAt < FAST_HANDLED_MEMORY_TTL_MS)
  ) {
    let memValid = true;
    if (redisClient?.isOpen && automationCommanderSheetId) {
      try {
        const remoteVer = await redisClient.get(verKey);
        if (remoteVer && remoteVer !== String(_fastHandledHashesVer || "")) {
          memValid = false;
        }
      } catch { }
    }
    if (memValid) {
      return _fastHandledHashesCache;
    }
    invalidateFastHandledHashesMemoryCache();
  }

  try {
    if (redisClient?.isOpen && automationCommanderSheetId) {
      const [cached, remoteVer] = await redisClient.mGet([cacheKey, verKey]);
      if (cached) {
        const parsed = JSON.parse(cached);
        _fastHandledHashesCache = parsed;
        _fastHandledHashesAcId = automationCommanderSheetId;
        _fastHandledHashesVer = remoteVer ? String(remoteVer) : "0";
        _fastHandledHashesCachedAt = now;
        return parsed;
      }
    }
  } catch (err) {
    console.warn("⚠️ Redis read error in readHandledAlertHashesFast:", err.message);
  }

  if (!allowSupabaseFallback) {
    return (_fastHandledHashesAcId === automationCommanderSheetId ? _fastHandledHashesCache : null) || {};
  }

  const supabaseActive = await isSupabaseControlPlaneActive().catch(() => false);
  if (supabaseActive) {
    try {
      let preReadVer = null;
      if (redisClient?.isOpen && automationCommanderSheetId) {
        try {
          const v = await redisClient.get(verKey);
          preReadVer = v ? String(v) : null;
        } catch { }
      }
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
          const { data: rows, error: rowsErr } = await fetchAllPagedRows(() =>
            sb
              .from("alert_memory")
              .select("fingerprint_hash, status, client_name")
              .not("status", "in", '("cached","pending_automation")')
              .order("sheet_row_index", { ascending: true })
              .order("id", { ascending: true })
          );
          if (rowsErr) throw new Error(rowsErr.message);
          for (const r of rows || []) {
            const cn = String(r.client_name || "").trim().toLowerCase();
            if (cn && relClientNamesLower.has(cn)) continue;
            if (r.fingerprint_hash && r.status) handledMap[r.fingerprint_hash] = r.status;
          }
        }
        const pulseHandled = await readHandledPulseAlertHashes(sb, { clientIds: relClientIds });
        Object.assign(handledMap, pulseHandled);
      } else {
        const { data: rows, error: rowsErr } = await fetchAllPagedRows(() =>
          sb
            .from("alert_memory")
            .select("fingerprint_hash, status")
            .not("status", "in", '("cached","pending_automation")')
            .order("sheet_row_index", { ascending: true })
            .order("id", { ascending: true })
        );
        if (rowsErr) throw new Error(rowsErr.message);
        if (Array.isArray(rows)) {
          for (const r of rows) {
            if (r.fingerprint_hash && r.status) {
              handledMap[r.fingerprint_hash] = r.status;
            }
          }
        }
      }

      let mergedHandledMap = handledMap;
      if (redisClient?.isOpen && automationCommanderSheetId) {
        let shouldWrite = true;
        let existingVer = null;
        try {
          const [latestRaw, latestVer] = await redisClient.mGet([cacheKey, verKey]);
          existingVer = latestVer ? String(latestVer) : null;
          if (latestRaw) {
            const latestObj = JSON.parse(latestRaw);
            if (latestObj && typeof latestObj === "object" && !Array.isArray(latestObj)) {
              if (existingVer) _fastHandledHashesVer = existingVer;
              _fastHandledHashesCache = latestObj;
              _fastHandledHashesAcId = automationCommanderSheetId;
              _fastHandledHashesCachedAt = now;
              return latestObj;
            }
          }
          if (preReadVer !== existingVer) shouldWrite = false;
        } catch { }
        if (shouldWrite) {
          const wroteIfAbsent = await redisClient
            .set(cacheKey, JSON.stringify(mergedHandledMap), { EX: 86400 * 7, NX: true })
            .catch(() => null);
          if (wroteIfAbsent) {
            try {
              const nextVer = await redisClient.incr(verKey);
              redisClient.expire(verKey, 86400 * 7).catch(() => { });
              _fastHandledHashesVer = String(nextVer);
            } catch { }
          } else {
            try {
              const [raceRaw, raceVer] = await redisClient.mGet([cacheKey, verKey]);
              if (raceRaw) {
                const raceObj = JSON.parse(raceRaw);
                if (raceObj && typeof raceObj === "object" && !Array.isArray(raceObj)) {
                  if (raceVer) _fastHandledHashesVer = String(raceVer);
                  else if (existingVer) _fastHandledHashesVer = existingVer;
                  _fastHandledHashesCache = raceObj;
                  _fastHandledHashesAcId = automationCommanderSheetId;
                  _fastHandledHashesCachedAt = now;
                  return raceObj;
                }
              }
              if (raceVer) _fastHandledHashesVer = String(raceVer);
              else if (existingVer) _fastHandledHashesVer = existingVer;
            } catch { }
          }
        }
      }
      _fastHandledHashesCache = mergedHandledMap;
      _fastHandledHashesAcId = automationCommanderSheetId;
      _fastHandledHashesCachedAt = now;
      return mergedHandledMap;
    } catch (sbErr) {
      console.warn("⚠️ Supabase readHandledAlertHashesFast fallback:", sbErr.message);
    }
  }

  return (_fastHandledHashesAcId === automationCommanderSheetId ? _fastHandledHashesCache : null) || {};
}

import {
  hydrateExpenseAlertSourceTypes_,
  hydrateRevenueMismatchPlaceholderInfo_,
} from "./precomputedAlertHydrationService.js";

export {
  hydrateExpenseAlertSourceTypes_,
  hydrateRevenueMismatchPlaceholderInfo_,
};

/**
 * Shared pure-relational builder for precomputed PMA alerts payload.
 * Used identically by:
 *   - `/api/pma/alerts-bootstrap` (persistSession: true, hydrateAlerts: true, allowSupabaseFallbacks: true)
 *   - `handleGetPrecomputed` in `/api/triage` (persistSession: true, hydrateAlerts: true, allowSupabaseFallbacks: true)
 *   - SSR `getSsrInitialPmaData` (persistSession: false, hydrateAlerts: false, allowSupabaseFallbacks: false)
 * @returns {Promise<Record<string, any>>}
 */
/**
 * @param {any} val
 * @returns {any}
 */
function sanitizePrevIgnoreReason_(val) {
  if (typeof val === "string") return val ? sanitizeSpreadsheetTerms(val) : val;
  if (val && typeof val === "object" && !Array.isArray(val)) {
    const out = { ...val };
    if (typeof out.ignoreReason === "string" && out.ignoreReason) out.ignoreReason = sanitizeSpreadsheetTerms(out.ignoreReason);
    if (typeof out.changeReason === "string" && out.changeReason) out.changeReason = sanitizeSpreadsheetTerms(out.changeReason);
    return out;
  }
  return val;
}
function sanitizeNonAdminPrecomputedAlertFields_(alerts) {
  if (!Array.isArray(alerts)) return alerts;
  return sanitizeTriageAlertCollectionForNonAdmin_(alerts).map((a) => {
    if (!a || typeof a !== "object") return a;
    const copy = { ...a };
    if (typeof copy.sheetName === "string" && copy.sheetName) {
      copy.sheetName = sanitizeSpreadsheetTerms(copy.sheetName);
    }
    if (copy.previousIgnoreReason !== undefined) {
      copy.previousIgnoreReason = sanitizePrevIgnoreReason_(copy.previousIgnoreReason);
    }
    if (copy.metadata && typeof copy.metadata === "object" && !Array.isArray(copy.metadata)) {
      const m = { ...copy.metadata };
      if (m.previousIgnoreReason !== undefined) {
        m.previousIgnoreReason = sanitizePrevIgnoreReason_(m.previousIgnoreReason);
      }
      delete m.clientSheetId;
      delete m.masterSheetId;
      delete m.reconSheetId;
      delete m.cellRef;
      delete m.spreadsheetId;
      delete m.sheetId;
      copy.metadata = m;
    }
    delete copy.clientSheetId;
    delete copy.masterSheetId;
    delete copy.masterId;
    delete copy.reconSheetId;
    delete copy.reconId;
    delete copy.cellRef;
    delete copy.spreadsheetId;
    delete copy.sheetId;
    delete copy.masterSheetUrl;
    delete copy.clientSheetUrl;
    return copy;
  });
}

export async function buildScopedPrecomputedAlertsPayload({
  sessionUser = null,
  automationCommanderSheetId = null,
  bustCache = false,
  sheets = null,
  persistSession = true,
  hydrateAlerts = true,
  allowSupabaseFallbacks = true,
  readHandledHashesFn = null,
  resolveMissingSheetIdsFn = null,
  preloadedClients = null,
} = {}) {
  const tStart = Date.now();
  const acId = automationCommanderSheetId || getCanonicalAcSheetId();
  const isAdminSession = Boolean(
    sessionUser && !sessionUser.isReadOnly && (sessionUser.isAdmin || sessionUser.role === "Admin")
  );
  if (!sessionUser) {
    return {
      success: true,
      available: false,
      alerts: [],
      proactiveAlerts: [],
      noActionAlerts: [],
      noActionCount: 0,
      clientsWithFlags: [],
      totalAlerts: 0,
      computedAt: null,
      computedMinutesAgo: null,
      isStale: false,
      _timing: { totalMs: Date.now() - tStart, tRedis: 0, tMem: 0, tFilt: 0, tCm: 0 },
    };
  }

  if (redisClient && !redisClient.isOpen) {
    await ensureRedisConnected(allowSupabaseFallbacks ? 1000 : 400).catch(() => false);
  }
  const nonAdminAssigned = !isAdminSession
    ? (Array.isArray(sessionUser.assignedClients) ? sessionUser.assignedClients : [])
    : null;

  const t0 = Date.now();
  const data = await readPrecomputedCache({
    onlyClientNames: nonAdminAssigned,
    bypassMemory: Boolean(bustCache),
  });
  const tRedis = Date.now() - t0;

  if (!data) {
    return {
      success: true,
      available: false,
      _timing: { totalMs: Date.now() - tStart, tRedis, tMem: 0, tFilt: 0, tCm: 0 },
    };
  }

  const computedMs = typeof data.computedAt === "number"
    ? data.computedAt
    : (Date.parse(data.computedAt || "") || 0);
  const ageMs = computedMs > 0 ? Math.max(0, Date.now() - computedMs) : 0;
  const isStale = ageMs > PRECOMPUTED_MAX_AGE_MS;

  const tMem0 = Date.now();
  const [handledMap, clientsMeta, cmMap] = await Promise.all([
    typeof readHandledHashesFn === "function"
      ? readHandledHashesFn(acId)
      : readHandledAlertHashesFast(acId, { allowSupabaseFallback: allowSupabaseFallbacks }),
    getPrecomputedClientsMeta({
      bypassCache: Boolean(bustCache),
      allowSupabaseFallback: allowSupabaseFallbacks,
    }),
    getClientManagerClientMap(sheets, acId),
  ]);
  const tMem = Date.now() - tMem0;

  const excludedClientNamesSet = clientsMeta?.excludedClientNamesSet || new Set();
  const clientUuidByLower = new Map(clientsMeta?.clientUuidByLower || []);
  if (Array.isArray(preloadedClients)) {
    for (const pc of preloadedClients) {
      const lower = String(pc?.clientName || "").trim().toLowerCase();
      if (lower && pc?.clientId && !clientUuidByLower.has(lower)) {
        clientUuidByLower.set(lower, pc.clientId);
      }
    }
  }

  const isClientExcluded = (name) => excludedClientNamesSet.has(String(name || "").trim().toLowerCase());

  const tFilt0 = Date.now();
  const filteredAlerts = (data.alerts || []).filter(alert => {
    if (isClientExcluded(alert.clientName)) return false;
    const hash = alert.fingerprintHash || buildAlertFingerprint(alert);
    let status = handledMap[hash];
    if (!status && (alert.type === "crm" || String(alert.flagType || alert.alertType || "").startsWith("crm"))) {
      const recomputed = buildAlertFingerprint(alert);
      if (recomputed && recomputed !== hash) {
        status = handledMap[recomputed];
      }
      if (!status && alert.legacyFingerprint) {
        status = handledMap[alert.legacyFingerprint];
      }
      if (!status) {
        for (const compatFp of buildCrmLegacyCompatFingerprints(alert)) {
          if (compatFp && handledMap[compatFp]) {
            status = handledMap[compatFp];
            break;
          }
        }
      }
    }
    if (!status) return true;
    return status === "cached";
  });

  const filteredProactive = (data.proactiveAlerts || []).filter(alert => {
    if (isClientExcluded(alert.clientName)) return false;
    if (isFinishedUninvoicedNewJobAlert(alert)) return false;
    const fallbackProactiveKey = (() => {
      if (alert.alertKey) return String(alert.alertKey);
      const eid = String(alert.jobUuid || alert.entityId || alert.metadata?.jobUuid || alert.metadata?.entityId || "").trim();
      const rowN = Number(alert.rowNumber ?? alert.rowNum ?? 0);
      return `${alert.clientName || ""}:${alert.alertType || alert.flagType || ""}:${rowN > 0 ? rowN : (eid || "")}`;
    })();
    const hash = alert.fingerprintHash || createHash("sha256").update(fallbackProactiveKey).digest("hex").substring(0, 16);
    const status = handledMap[hash];
    if (status) {
      return status === "cached";
    }
    if (alert.legacyAlertKey) {
      const legacyHash = createHash("sha256").update(alert.legacyAlertKey).digest("hex").substring(0, 16);
      if (handledMap[legacyHash] === "ignored") return false;
    }
    return true;
  });
  const tFilt = Date.now() - tFilt0;

  const filteredNoAction = (data.noActionAlerts || []).filter(alert => {
    if (isClientExcluded(alert.clientName)) return false;
    if (isRetiredAlertType(alert.flagType || alert.alertType)) return false;
    if (alert.flagType === "expenseUnreconGaps") {
      const detail = String(alert.flagDetail || alert.alertSummary || "");
      if (detail.includes("Manual Gap") || detail.includes("Placeholder Gap")) return false;
    }
    if (!alert.fingerprintHash) return true;
    let status = handledMap[alert.fingerprintHash];
    if (!status && alert.legacyFingerprint) {
      status = handledMap[alert.legacyFingerprint];
    }
    if (!status) return true;
    return status === "cached";
  });

  let scopedAlerts = filteredAlerts;
  let scopedProactive = filteredProactive;
  let scopedNoAction = filteredNoAction;

  if (!isAdminSession) {
    const assignedList = Array.isArray(sessionUser.assignedClients) ? sessionUser.assignedClients : [];
    const allowSalaries = canViewSalariesAndDividends(sessionUser);
    const isAllowedAlert = a => {
      const aType = a.alertType || a.flagType || a.type;
      if (
        !allowSalaries &&
        (aType === "salary_forecast_in_actual_month" ||
          aType === "unlinked_commission_payee" ||
          aType === "commission_payable_on_payment" ||
          (aType === "stale_cash_recon_carryover" &&
            (a.isSensitiveCategory ||
              a.metadata?.isSensitiveCategory ||
              ["salaries_adjustment", "dividends_adjustment"].includes(a.metadata?.targetRowKey))))
      ) {
        return false;
      }
      return assignedList.some(assigned => matchesClientName(assigned, a.clientName)) &&
        !ADMIN_ONLY_ALERT_TYPES.has(aType);
    };
    scopedAlerts = filteredAlerts.filter(isAllowedAlert);
    scopedProactive = filteredProactive.filter(isAllowedAlert);
    scopedNoAction = filteredNoAction.filter(isAllowedAlert);
  }

  const alertCountsByClientAndFlag = {};
  const crmAlertSubTypesByClient = {};
  const activeExpenseIdsByClient = {};
  const activeContractorExpenseIdsByClient = {};
  const activePassThroughExpenseIdsByClient = {};
  const activeInvoiceIdsByClient = {};

  const addUniqueNormalizedId_ = (map, clientKey, rawId) => {
    if (rawId === undefined || rawId === null) return;
    const clean = String(rawId).trim().replace(/^#/, "");
    if (!clean) return;
    if (!map[clientKey]) map[clientKey] = new Set();
    map[clientKey].add(clean);
  };

  const clonedScopedAlerts = [];
  for (const rawAlert of scopedAlerts) {
    const alert = rawAlert && typeof rawAlert === "object" ? { ...rawAlert } : rawAlert;
    clonedScopedAlerts.push(alert);
    const key = alert.clientName;
    let flagKey = alert.flagType || alert.alertType || alert.type;

    if (flagKey === "invoice") flagKey = "invoiceDashboardDiscr";
    if (flagKey === "expense" || flagKey === "expenseDashboardDiscr") {
      flagKey = alert.expenseCategoryType === "passthrough" ? "passThroughDashboardDiscr" : "contractorsDashboardDiscr";
    }
    if (flagKey === "crm") flagKey = alert.flagType || alert.alertType || "crmPipeAppDiscr";

    alert.flagType = flagKey;
    alert.alertType = flagKey;

    if (!alertCountsByClientAndFlag[key]) alertCountsByClientAndFlag[key] = {};
    alertCountsByClientAndFlag[key][flagKey] = (alertCountsByClientAndFlag[key][flagKey] || 0) + 1;

    if (flagKey === "crmPipeAppDiscr" || flagKey === "crmConfAppDiscr" || flagKey === "crmPipeDashDiscr" || flagKey === "crmConfDashDiscr") {
      if (!crmAlertSubTypesByClient[key]) crmAlertSubTypesByClient[key] = {};
      if (!crmAlertSubTypesByClient[key][flagKey]) crmAlertSubTypesByClient[key][flagKey] = { notFound: 0, fieldMismatch: 0 };
      if (alert.subType === "field_mismatch") crmAlertSubTypesByClient[key][flagKey].fieldMismatch += 1;
      else crmAlertSubTypesByClient[key][flagKey].notFound += 1;
    }

    if (flagKey === "contractorsDashboardDiscr" || flagKey === "passThroughDashboardDiscr" || flagKey === "expenseDashboardDiscr") {
      if (isMissingExpenseDiscrepancyAlert(alert)) {
        const txId = alert.summary?.transactionId || alert.summary?.appId || alert.summary?.reference || alert.summary?.id;
        addUniqueNormalizedId_(activeExpenseIdsByClient, key, txId);
        if (flagKey === "passThroughDashboardDiscr") {
          addUniqueNormalizedId_(activePassThroughExpenseIdsByClient, key, txId);
        } else {
          addUniqueNormalizedId_(activeContractorExpenseIdsByClient, key, txId);
        }
      }
    }
    if (flagKey === "invoiceDashboardDiscr") {
      const isMissing = alert.data?.flags?.[0] === "1" || (alert.flagColumns?.[0] === "Missing invoice?" && alert.data?.flags?.[0] === "1");
      if (isMissing) {
        const invNo = alert.summary?.invoiceNo || alert.summary?.reference || alert.summary?.id || alert.data?.accounting?.[5];
        addUniqueNormalizedId_(activeInvoiceIdsByClient, key, invNo);
      }
    }
  }

  scopedAlerts = clonedScopedAlerts;
  for (const map of [
    activeExpenseIdsByClient,
    activeContractorExpenseIdsByClient,
    activePassThroughExpenseIdsByClient,
    activeInvoiceIdsByClient,
  ]) {
    for (const clientKey of Object.keys(map)) {
      map[clientKey] = [...map[clientKey]];
    }
  }

  const clonedScopedNoAction = [];
  for (const rawAlert of scopedNoAction) {
    const alert = rawAlert && typeof rawAlert === "object" ? { ...rawAlert } : rawAlert;
    clonedScopedNoAction.push(alert);
    if (alert.flagType === "crmCopiedConfDelete") {
      alert.flagName = resolveCrmCopiedDeleteLabel(alert);
    } else if (alert.flagType && FLAG_NAMES[alert.flagType]) {
      alert.flagName = FLAG_NAMES[alert.flagType];
    }
    const key = alert.clientName;
    const flagKey = alert.flagType;
    if (key && flagKey) {
      if (!alertCountsByClientAndFlag[key]) alertCountsByClientAndFlag[key] = {};
      alertCountsByClientAndFlag[key][flagKey] = (alertCountsByClientAndFlag[key][flagKey] || 0) + 1;
      if (flagKey === "crmCopiedConfDelete") {
        if (!crmAlertSubTypesByClient[key]) crmAlertSubTypesByClient[key] = {};
        if (!crmAlertSubTypesByClient[key].crmCopiedConfDelete) {
          crmAlertSubTypesByClient[key].crmCopiedConfDelete = { confirmedRemoved: 0, pipelineRemoved: 0 };
        }
        if (detectCrmCopiedDeleteSourceTab(alert) === "Pipeline") {
          crmAlertSubTypesByClient[key].crmCopiedConfDelete.pipelineRemoved += 1;
        } else {
          crmAlertSubTypesByClient[key].crmCopiedConfDelete.confirmedRemoved += 1;
        }
      }
    }
  }
  scopedNoAction = clonedScopedNoAction;

  let clientsSource = (data.clientsWithFlags || []).filter(c => !isClientExcluded(c.clientName));
  if (!isAdminSession && sessionUser.assignedClients !== "*") {
    const assignedList = Array.isArray(sessionUser.assignedClients) ? sessionUser.assignedClients : [];
    clientsSource = clientsSource.filter(c =>
      assignedList.some(assigned => matchesClientName(assigned, c.clientName))
    );
  }

  if (
    typeof resolveMissingSheetIdsFn === "function" &&
    clientsSource.some(c => !c.clientSheetId || !c.masterSheetId)
  ) {
    clientsSource = await resolveMissingSheetIdsFn(clientsSource, acId, sheets);
  }

  const tCm = 0;

  const enrichAlertPulseClientId = (a) => {
    if (!a || typeof a !== "object") return a;
    const lower = String(a.clientName || "").trim().toLowerCase();
    const uuid = a.pulseClientId || clientUuidByLower.get(lower) || null;
    return uuid ? { ...a, pulseClientId: uuid } : a;
  };
  scopedAlerts = scopedAlerts.map(enrichAlertPulseClientId);
  if (hydrateAlerts) {
    scopedAlerts = await hydrateExpenseAlertSourceTypes_(scopedAlerts);
    scopedProactive = await hydrateRevenueMismatchPlaceholderInfo_(scopedProactive);
  }
  scopedNoAction = scopedNoAction.map(enrichAlertPulseClientId);

  const clientsWithUpdatedCounts = clientsSource.map(c => {
    const counts = alertCountsByClientAndFlag[c.clientName] || {};
    const updatedFlags = { ...(c.flags || {}) };
    for (const flagKey of Object.keys(counts)) {
      if (counts[flagKey] > 0) updatedFlags[flagKey] = true;
    }
    for (const flagKey of Object.keys(updatedFlags)) {
      if (!counts[flagKey] || counts[flagKey] <= 0) {
        updatedFlags[flagKey] = false;
      }
    }
    const lower = String(c.clientName || "").trim().toLowerCase();
    const resolvedUuid = c.clientId && !c.clientId.startsWith("sb-") && c.clientId.includes("-")
      ? c.clientId
      : (clientUuidByLower.get(lower) || c.clientId || null);
    return {
      ...c,
      ...(resolvedUuid ? { clientId: resolvedUuid } : {}),
      hasClientManager: cmMap.hasManager(c.clientName),
      flags: updatedFlags,
      alertCounts: counts,
      crmAlertSubTypes: crmAlertSubTypesByClient[c.clientName] || {},
      activeExpenseIds: activeExpenseIdsByClient[c.clientName] || [],
      activeContractorExpenseIds: activeContractorExpenseIdsByClient[c.clientName] || [],
      activePassThroughExpenseIds: activePassThroughExpenseIdsByClient[c.clientName] || [],
      activeInvoiceIds: activeInvoiceIdsByClient[c.clientName] || [],
    };
  });

  const aggregatedNoActionResults = {};
  if (persistSession) {
    for (const na of scopedNoAction) {
      if (na.analysisResult && na.analysisResult.results) {
        if (na.fingerprintHash) {
          aggregatedNoActionResults[`${na.clientName}___${na.fingerprintHash}`] = na.analysisResult;
        }
        const key = `${na.clientName}___${na.flagType}`;
        if (!aggregatedNoActionResults[key]) {
          aggregatedNoActionResults[key] = { success: true, flagType: na.flagType, results: [], overallOk: true };
        }
        aggregatedNoActionResults[key].results.push(...na.analysisResult.results);
        if (na.analysisResult.overallOk === false) {
          aggregatedNoActionResults[key].overallOk = false;
        }
      }
    }
  }

  let sessionId = "";
  if (persistSession) {
    sessionId = randomUUID();
    if (redisClient && !redisClient.isOpen) {
      try { await redisClient.connect(); } catch (_) { }
    }
    if (redisClient?.isOpen) {
      redisClient.set(
        `triage_alerts:${sessionId}`,
        JSON.stringify({
          alerts: scopedAlerts,
          noActionAlerts: scopedNoAction,
          proactiveAlerts: scopedProactive,
          clientsWithFlags: clientsWithUpdatedCounts,
        }),
        { EX: TRIAGE_SESSION_TTL_SECONDS }
      ).catch(e => console.error("Error saving triage session to Redis:", e));
    }
  }

  const totalMs = Date.now() - tStart;

  return {
    success: true,
    available: true,
    ...(persistSession ? { sessionId } : {}),
    totalAlerts: scopedAlerts.length,
    noActionCount: scopedNoAction.length,
    proactiveAlerts: isAdminSession ? scopedProactive : sanitizeNonAdminPrecomputedAlertFields_(scopedProactive),
    clientsWithFlags: clientsWithUpdatedCounts.map(c => ({
      ...(c.clientId ? { clientId: c.clientId } : {}),
      clientName: c.clientName,
      ...(isAdminSession
        ? {
            clientSheetId: c.clientSheetId,
            masterSheetId: c.masterSheetId,
          }
        : {}),
      hasClientManager: c.hasClientManager || false,
      flags: c.flags,
      alertCounts: c.alertCounts || {},
      crmAlertSubTypes: c.crmAlertSubTypes || {},
      activeExpenseIds: c.activeExpenseIds || [],
      activeContractorExpenseIds: c.activeContractorExpenseIds || [],
      activePassThroughExpenseIds: c.activePassThroughExpenseIds || [],
      activeInvoiceIds: c.activeInvoiceIds || [],
    })),
    computedAt: data.computedAt,
    computedMinutesAgo: Math.round(ageMs / 60000),
    isStale,
    ...(persistSession
      ? {
          noActionAnalysisResults: isAdminSession
            ? aggregatedNoActionResults
            : sanitizeNoActionResultsMapForNonAdmin_(aggregatedNoActionResults),
        }
      : {}),
    _timing: { totalMs, tRedis, tMem, tFilt, tCm },
  };
}
