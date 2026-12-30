// Split module from triageEngine.js (triageShared.js)
import { createHash, randomUUID } from "crypto";
import { extractSheetIdFromUrl, withRetry, getSheetsClient } from "./sheetsClient.js";
import { buildAlertFingerprint, readHandledAlertHashes } from "./alertMemory.js";
import { isAutoInvoicePlaceholderRef_, isAutoExpensePlaceholderId_ } from "./workspaces.js";
import { redisClient, ensureRedisConnected } from "./redisClient.js";
import { getSystemHealthSummary } from "./systemHealthWatchdog.js";
import {
  isPlaceholderInvoice,
  classifyRevenueMismatchInvoiceSlot,
  isDraftInvoice,
  isPlaceholderExpense,
  isPipelineJobSuppressed,
  ADMIN_ONLY_ALERT_TYPES,
  isNoEndDateSentinel,
  parseVariableRetainerTag,
  computeInclusiveRetainerMonths,
  sanitizeTriageAlertCollectionForNonAdmin_,
  sanitizeNoActionResultsMapForNonAdmin_,
  formatSignedGbp,
} from "../utils/helpers.js";
import { getSessionUser } from "./authService.js";
import {
  matchesClientName,
  getClientManagerClientMap,
  getCanonicalAcSheetId,
  canViewSalariesAndDividends,
} from "./userPermissions.js";
import { toSerialOrNull } from "./utils/sheetPrimitives.js";
import { getSupabaseAdmin, fetchAllPagedRows, isSupabaseControlPlaneActive } from "./supabaseClient.js";
import { isClientRecordInSetupMode } from "./masterSyncEngine.js";
import { resolveSupabaseSheetContext } from "./masterEngineService.js";
import { loadClientAutomationLogGrid } from "./nativeSyncOrchestratorService.js";
import { computeFixedRetainerPeriodRecognitionSnapshot_ } from "../utils/proactiveFinancialImpact.js";

export const TRIAGE_SESSION_TTL_SECONDS = 3600;

export function hasNonZeroMoney_(val) {
  if (val === undefined || val === null || val === "") return false;
  if (typeof val === "number") return Math.abs(val) > 0.001;
  const s = String(val).trim();
  if (!s) return false;
  const n = parseFloat(s.replace(/[£$€,\s]/g, ""));
  return !isNaN(n) && Math.abs(n) > 0.001;
}

/**
 * Resolves the full parent + contiguous child row group (or full [VarRetainer] series)
 * for an invoice row in Confirmed. Walks upward to the parent row and downward through
 * all child rows so VAT updates never skip the parent or earlier/later child rows.
 */
export function resolveInvoiceJobRowsForVat_(invConfirmedRows, matchedRowNum) {
  if (!Array.isArray(invConfirmedRows) || !matchedRowNum || matchedRowNum < 2 || matchedRowNum > invConfirmedRows.length) {
    return null;
  }
  const norm = (s) => String(s || "").trim().toLowerCase();
  const isParentRowAt = (r) => Boolean(
    r && (hasNonZeroMoney_(r[17]) || hasNonZeroMoney_(r[32]) || hasNonZeroMoney_(r[33]) || String(r[37] || "").trim())
  );
  const rowHasSlotData = (r) => {
    if (!r) return false;
    for (let c = 41; c <= 61; c++) {
      if (r[c] !== undefined && r[c] !== null && String(r[c]).trim() !== "") return true;
    }
    for (let c = 75; c <= 95; c++) {
      if (r[c] !== undefined && r[c] !== null && String(r[c]).trim() !== "") return true;
    }
    return false;
  };

  let parentIdx0 = matchedRowNum - 1;
  const seedRow = invConfirmedRows[parentIdx0] || [];
  let curClient = norm(seedRow[0]);
  let curJob = norm(seedRow[1]);

  // Walk upward if matchedRowNum is a child row
  while (parentIdx0 > 1 && !isParentRowAt(invConfirmedRows[parentIdx0])) {
    const prev = invConfirmedRows[parentIdx0 - 1] || [];
    const pClient = norm(prev[0]);
    const pJob = norm(prev[1]);
    if ((curClient || curJob) && (pClient || pJob) && (pClient !== curClient || pJob !== curJob)) break;
    if (!curClient && !curJob && (pClient || pJob)) {
      curClient = pClient;
      curJob = pJob;
    }
    parentIdx0--;
  }

  const parentRowNum = parentIdx0 + 1;
  const parentRow = invConfirmedRows[parentIdx0] || [];
  const parentClient = norm(parentRow[0]) || curClient;
  const parentJob = norm(parentRow[1]) || curJob;

  const collectContiguousGroupFromParent = (pIdx0) => {
    const pRow = invConfirmedRows[pIdx0] || [];
    const pClient = norm(pRow[0]) || parentClient;
    const pJob = norm(pRow[1]) || parentJob;
    const rows = [{ row: pRow, rowNum: pIdx0 + 1, isParent: true }];
    for (let nextIdx0 = pIdx0 + 1; nextIdx0 < invConfirmedRows.length; nextIdx0++) {
      const r = invConfirmedRows[nextIdx0] || [];
      if (isParentRowAt(r)) break;
      const rClient = norm(r[0]);
      const rJob = norm(r[1]);
      const hasIdentity = Boolean(rClient || rJob);
      const matchesParent = (rClient === pClient && rJob === pJob) || (!hasIdentity && rowHasSlotData(r));
      if (!matchesParent) break;
      rows.push({ row: r, rowNum: nextIdx0 + 1, isParent: false });
    }
    return rows;
  };

  const varTag = parseVariableRetainerTag(parentRow[30]);
  if (varTag?.seriesName) {
    const targetSeriesLower = varTag.seriesName.toLowerCase();
    const seenRowNums = new Set();
    const seriesRows = [];
    for (let ri = 1; ri < invConfirmedRows.length; ri++) {
      const r = invConfirmedRows[ri] || [];
      const rTag = parseVariableRetainerTag(r[30]);
      if (!rTag?.seriesName) continue;
      if (rTag.seriesName.toLowerCase() !== targetSeriesLower) continue;
      if (parentClient && norm(r[0]) !== parentClient) continue;
      for (const item of collectContiguousGroupFromParent(ri)) {
        if (!seenRowNums.has(item.rowNum)) {
          seenRowNums.add(item.rowNum);
          seriesRows.push(item);
        }
      }
    }
    seriesRows.sort((a, b) => a.rowNum - b.rowNum);
    return {
      parentRowNum,
      parentRow,
      isVarRetainerSeries: true,
      seriesName: varTag.seriesName,
      groupRows: seriesRows.length > 0 ? seriesRows : collectContiguousGroupFromParent(parentIdx0),
    };
  }

  return {
    parentRowNum,
    parentRow,
    isVarRetainerSeries: false,
    seriesName: "",
    groupRows: collectContiguousGroupFromParent(parentIdx0),
  };
}

/**
 * Inspects all real invoices across a job (or [VarRetainer] series) against InvAppList
 * to decide whether to update VAT across the whole job, from this invoice forward, or on a single row.
 */
export function evaluateJobVatScope_({
  groupInfo,
  matchedRowNum,
  invoiceNo,
  invSentDate,
  targetHasVat,
  invAppRows = [],
  isRealSlotRef,
}) {
  if (!groupInfo || !Array.isArray(groupInfo.groupRows) || groupInfo.groupRows.length === 0) {
    return {
      mode: "single_row",
      singleRows: matchedRowNum ? [matchedRowNum] : [],
      totalCheckedInvoices: 1,
      oppositeCount: 0,
      hasSameRowConflict: false,
    };
  }

  const checkRealRef = typeof isRealSlotRef === "function"
    ? isRealSlotRef
    : (ref) => {
      const r = String(ref || "").trim();
      return Boolean(r && !isPlaceholderInvoice(r));
    };

  const invAppByRef = new Map();
  for (const r of (invAppRows || [])) {
    if (!Array.isArray(r)) continue;
    const rawRef = String(r[5] || "").trim().toLowerCase();
    if (!rawRef) continue;
    const cleanRef = rawRef.replace(/^#/, "");
    const vatVal = parseFloat(String(r[4] || "0").replace(/[£$€,\s]/g, "")) || 0;
    const sentSerial = toSerialOrNull(r[6]);
    const entry = { vat: vatVal, sentSerial };
    if (!invAppByRef.has(cleanRef)) invAppByRef.set(cleanRef, entry);
    if (rawRef !== cleanRef && !invAppByRef.has(rawRef)) invAppByRef.set(rawRef, entry);
  }

  const cleanCurrentRef = String(invoiceNo || "").trim().toLowerCase().replace(/^#/, "");
  const currentSentSerial = toSerialOrNull(invSentDate);
  const slotDefs = [
    { refIdx: 42, sentIdx: 43, slotNum: 1 },
    { refIdx: 49, sentIdx: 50, slotNum: 2 },
    { refIdx: 56, sentIdx: 57, slotNum: 3 },
  ];

  const seenInvoices = new Map();
  const oppositeByRow = new Set();
  let hasSameRowConflict = false;

  for (const { row, rowNum } of groupInfo.groupRows) {
    for (const sd of slotDefs) {
      const rawRef = String(row?.[sd.refIdx] || "").trim();
      if (!checkRealRef(rawRef)) continue;
      const cleanRef = rawRef.toLowerCase().replace(/^#/, "");
      const isCurrent = Boolean(cleanCurrentRef && cleanRef === cleanCurrentRef);
      const acct = invAppByRef.get(cleanRef);
      if (!isCurrent && !acct) continue;

      const hasVat = isCurrent ? Boolean(targetHasVat) : (acct.vat > 0);
      const sentSerial = isCurrent
        ? (currentSentSerial ?? toSerialOrNull(row?.[sd.sentIdx]))
        : (acct.sentSerial ?? toSerialOrNull(row?.[sd.sentIdx]));

      if (!isCurrent && rowNum === matchedRowNum && hasVat !== Boolean(targetHasVat)) {
        hasSameRowConflict = true;
      }
      if (hasVat !== Boolean(targetHasVat)) {
        oppositeByRow.add(rowNum);
      }

      if (!seenInvoices.has(cleanRef)) {
        seenInvoices.set(cleanRef, {
          ref: rawRef,
          cleanRef,
          rowNum,
          hasVat,
          sentSerial,
          isCurrent,
        });
      } else if (isCurrent) {
        seenInvoices.get(cleanRef).isCurrent = true;
      }
    }
  }

  if (cleanCurrentRef && !seenInvoices.has(cleanCurrentRef)) {
    seenInvoices.set(cleanCurrentRef, {
      ref: invoiceNo,
      cleanRef: cleanCurrentRef,
      rowNum: matchedRowNum,
      hasVat: Boolean(targetHasVat),
      sentSerial: currentSentSerial,
      isCurrent: true,
    });
  }

  const allChecked = Array.from(seenInvoices.values());
  const oppositeInvoices = allChecked.filter((inv) => inv.hasVat !== Boolean(targetHasVat));
  const matchingInvoices = allChecked.filter((inv) => inv.hasVat === Boolean(targetHasVat) && !inv.isCurrent);
  const totalCheckedInvoices = Math.max(1, allChecked.length);

  if (oppositeInvoices.length === 0) {
    const allNums = groupInfo.groupRows.map((g) => g.rowNum);
    const orderedRows = [
      ...(allNums.includes(groupInfo.parentRowNum) ? [groupInfo.parentRowNum] : []),
      ...allNums.filter((n) => n !== groupInfo.parentRowNum).sort((a, b) => a - b),
    ];
    return {
      mode: "all_job_rows",
      targetRows: [...new Set(orderedRows)],
      totalCheckedInvoices,
      oppositeCount: 0,
      hasSameRowConflict: false,
    };
  }

  if (!hasSameRowConflict) {
    const isBeforeCurrent = (inv) => {
      if (inv.sentSerial !== null && currentSentSerial !== null) {
        return inv.sentSerial < currentSentSerial;
      }
      return inv.rowNum < matchedRowNum;
    };
    const isAtOrAfterCurrent = (inv) => {
      if (inv.sentSerial !== null && currentSentSerial !== null) {
        return inv.sentSerial >= currentSentSerial;
      }
      return inv.rowNum >= matchedRowNum;
    };

    const isCleanSwitch = oppositeInvoices.every(isBeforeCurrent) && matchingInvoices.every(isAtOrAfterCurrent);
    if (isCleanSwitch) {
      const includeParent = !groupInfo.isVarRetainerSeries && !oppositeByRow.has(groupInfo.parentRowNum);
      const laterRows = groupInfo.groupRows
        .map((g) => g.rowNum)
        .filter((rn) => rn >= matchedRowNum && !oppositeByRow.has(rn))
        .sort((a, b) => a - b);
      const forwardRows = [
        ...(includeParent ? [groupInfo.parentRowNum] : []),
        ...laterRows.filter((rn) => !includeParent || rn !== groupInfo.parentRowNum),
      ];
      return {
        mode: "regime_switch",
        forwardRows: [...new Set(forwardRows)],
        singleRows: [matchedRowNum],
        totalCheckedInvoices,
        oppositeCount: oppositeInvoices.length,
        hasSameRowConflict: false,
      };
    }
  }

  return {
    mode: "single_row",
    singleRows: [matchedRowNum],
    totalCheckedInvoices,
    oppositeCount: oppositeInvoices.length,
    hasSameRowConflict,
  };
}

const ALERT_MEMORY_TAB = "AlertMemory";

export const PRECOMPUTED_KEY = "triage_precomputed";
export const PRECOMPUTED_META_KEY = "triage_precomputed:meta";
export const PRECOMPUTED_INDEX_KEY = "pulse:triage_precomputed:index";
export const PRECOMPUTED_CLIENT_PREFIX = "pulse:triage_precomputed:client:";
const PRECOMPUTED_MIRROR_MAX_BYTES = 2 * 1024 * 1024;
const PRECOMPUTED_TTL_SECS = 86400 * 7;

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

export const PRECOMPUTED_MAX_AGE_MS = 24 * 60 * 60 * 1000;

 // 24 hours 
export const PMA_TRIAGE_REFRESH_STATUS_KEY = "pulse:triage_refresh_status";

export async function getTriageRefreshStatus() {
  try {
    if (!redisClient?.isOpen) await redisClient.connect();
    const raw = await redisClient.get(PMA_TRIAGE_REFRESH_STATUS_KEY);
    if (!raw) return { status: "idle" };
    const parsed = JSON.parse(raw);
    // Auto-recover if marked as running but has not updated for > 3 minutes (180s)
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

export async function syncRefreshedAlertOptionsToRedis_(alert, fingerprintHash, options, pipelineChecked = false) {
  if (!alert || !Array.isArray(options)) return;
  try {
    await ensureRedisConnected(1000).catch(() => false);
    if (!redisClient?.isOpen) return;
    const matchAlert = (a) => {
      if (!a) return false;
      if (fingerprintHash && a.fingerprintHash && a.fingerprintHash === fingerprintHash) return true;
      if (alert.id && a.id && alert.id === a.id) return true;
      return (
        a.sheetName === alert.sheetName &&
        Number(a.rowNumber) === Number(alert.rowNumber) &&
        (!alert.clientName || !a.clientName || matchesClientName(alert.clientName, a.clientName))
      );
    };

    if (alert.clientName) {
      const idxRaw = await redisClient.get(PRECOMPUTED_INDEX_KEY).catch(() => null);
      if (idxRaw) {
        const shardKey = getPrecomputedClientShardKey(alert.clientName);
        const shardRaw = await redisClient.get(shardKey).catch(() => null);
        if (shardRaw) {
          const shard = JSON.parse(shardRaw);
          let updatedShard = false;
          if (Array.isArray(shard.alerts)) {
            for (const a of shard.alerts) {
              if (matchAlert(a)) {
                a.options = options;
                if (pipelineChecked) a._pipelineChecked = true;
                updatedShard = true;
              }
            }
          }
          if (updatedShard) {
            await writePrecomputedClientShard(alert.clientName, shard, { preserveExistingComputedAt: true });
          }
          return;
        }
      }
    }

    const pre = await readPrecomputedCache({ bypassMemory: true });
    if (!pre) return;
    let updated = false;
    if (Array.isArray(pre.alerts)) {
      for (const a of pre.alerts) {
        if (matchAlert(a)) {
          a.options = options;
          if (pipelineChecked) a._pipelineChecked = true;
          updated = true;
        }
      }
    }
    if (pre.clientAlerts && typeof pre.clientAlerts === "object") {
      for (const cKey of Object.keys(pre.clientAlerts)) {
        const list = pre.clientAlerts[cKey]?.alerts;
        if (Array.isArray(list)) {
          for (const a of list) {
            if (matchAlert(a)) {
              a.options = options;
              if (pipelineChecked) a._pipelineChecked = true;
              updated = true;
            }
          }
        }
      }
    }
    if (updated) {
      await writePrecomputedCache(pre);
    }
  } catch (err) {
    console.warn("syncRefreshedAlertOptionsToRedis_ error (non-fatal):", err.message);
  }
}

export const PRECOMPUTED_VER_KEY = "triage_precomputed_ver";

let _precomputedMemoryCache = null;

let _precomputedMemoryVer = null;

let _precomputedCachedAt = 0;

let _excludedClientsMemoryCache = null;

let _excludedClientsCachedAt = 0;

export function invalidatePrecomputedMemoryCache() {
  _precomputedMemoryCache = null;
  _precomputedMemoryVer = null;
  _precomputedCachedAt = 0;
  _excludedClientsMemoryCache = null;
  _excludedClientsCachedAt = 0;
}

/**
 * Bumps the shared Redis precomputed version key so other serverless instances invalidate
 * their in-process `_precomputedMemoryCache` on the next read.
 */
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

/**
 * Writes lightweight precomputed metadata (`computedAt`, counts) so the health watchdog
 * can evaluate freshness without fetching and parsing the multi-MB `triage_precomputed` blob.
 */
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

/**
 * Persists `triage_precomputed` to Redis, bumps the shared version key, and refreshes local RAM cache.
 */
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

/**
 * Surgically removes a single deleted fingerprintHash from the Redis `triage_precomputed`
 * payload and updates affected per-client counts/flags/noActionAnalysisResults in place,
 * avoiding a full AlertMemory table scan and compaction.
 */
/**
 * Returns true only when an expense discrepancy alert is for a missing expense
 * (flag column 0 = "Missing cost?" / "Missing expense?" === "1").
 * Active field discrepancies (VAT/amount/date/status mismatch, duplicate app ID)
 * must never be optimistically suppressed just because the expense was assigned.
 */
export function isMissingExpenseDiscrepancyAlert(alert) {
  if (!alert) return false;
  return String(alert.data?.flags?.[0] ?? "").trim() === "1";
}

export async function removeAlertFingerprintFromPrecomputed(fingerprintHash) {
  const cleanHash = String(fingerprintHash || "").trim();
  if (!cleanHash) {
    return { updated: false, removedAlerts: 0, removedNoAction: 0, removedProactive: 0 };
  }

  invalidatePrecomputedMemoryCache();

  try {
    await ensureRedisConnected(2000).catch(() => false);
    if (!redisClient?.isOpen) {
      return { updated: false, removedAlerts: 0, removedNoAction: 0, removedProactive: 0 };
    }

    const pre = await readPrecomputedCache({ bypassMemory: true });
    if (!pre) {
      return { updated: false, removedAlerts: 0, removedNoAction: 0, removedProactive: 0 };
    }

    const origAlerts = Array.isArray(pre.alerts) ? pre.alerts : [];
    const nextAlerts = origAlerts.filter((a) => {
      const fp = a?.fingerprintHash || buildAlertFingerprint(a);
      return fp !== cleanHash;
    });

    const origNoAction = Array.isArray(pre.noActionAlerts) ? pre.noActionAlerts : [];
    const removedNoActionItems = [];
    const nextNoAction = origNoAction.filter((na) => {
      const isMatch =
        na?.fingerprintHash === cleanHash ||
        na?.legacyFingerprint === cleanHash ||
        na?.id === cleanHash;
      if (isMatch) {
        removedNoActionItems.push(na);
        return false;
      }
      return true;
    });

    const origProactive = Array.isArray(pre.proactiveAlerts) ? pre.proactiveAlerts : [];
    const nextProactive = origProactive.filter((pa) => pa?.fingerprintHash !== cleanHash);

    const analysisResults =
      pre.noActionAnalysisResults && typeof pre.noActionAnalysisResults === "object"
        ? pre.noActionAnalysisResults
        : null;
    const matchingAnalysisKeys = analysisResults
      ? Object.keys(analysisResults).filter((k) => k.endsWith(`___${cleanHash}`))
      : [];

    const removedAlerts = origAlerts.length - nextAlerts.length;
    const removedNoAction = origNoAction.length - nextNoAction.length;
    const removedProactive = origProactive.length - nextProactive.length;

    if (
      removedAlerts === 0 &&
      removedNoAction === 0 &&
      removedProactive === 0 &&
      matchingAnalysisKeys.length === 0
    ) {
      return { updated: false, removedAlerts: 0, removedNoAction: 0, removedProactive: 0 };
    }

    pre.alerts = nextAlerts;
    pre.noActionAlerts = nextNoAction;
    pre.proactiveAlerts = nextProactive;
    pre.totalAlerts = nextAlerts.length;
    pre.noActionCount = nextNoAction.length;

    const storeCountsByClient = Object.create(null);
    const storeCrmSubTypesByClient = Object.create(null);
    const storeExpIdsByClient = Object.create(null);
    const storeContrIdsByClient = Object.create(null);
    const storePassIdsByClient = Object.create(null);
    const storeInvIdsByClient = Object.create(null);
    const clientsWithAnyRemaining = new Set();

    const isSafeKey = (k) => Boolean(k) && k !== "__proto__" && k !== "constructor" && k !== "prototype";

    for (const a of nextAlerts) {
      const k = a?.clientName;
      if (!isSafeKey(k)) continue;
      clientsWithAnyRemaining.add(k);
      const fKey = a.flagType || a.alertType || a.type;
      if (isSafeKey(fKey)) {
        if (!storeCountsByClient[k]) storeCountsByClient[k] = Object.create(null);
        storeCountsByClient[k][fKey] = (storeCountsByClient[k][fKey] || 0) + 1;
        if (
          fKey === "crmPipeAppDiscr" ||
          fKey === "crmConfAppDiscr" ||
          fKey === "crmPipeDashDiscr" ||
          fKey === "crmConfDashDiscr"
        ) {
          if (!storeCrmSubTypesByClient[k]) storeCrmSubTypesByClient[k] = Object.create(null);
          if (!storeCrmSubTypesByClient[k][fKey]) {
            storeCrmSubTypesByClient[k][fKey] = { notFound: 0, fieldMismatch: 0 };
          }
          if (a.subType === "field_mismatch") storeCrmSubTypesByClient[k][fKey].fieldMismatch += 1;
          else storeCrmSubTypesByClient[k][fKey].notFound += 1;
        }
        if (
          fKey === "contractorsDashboardDiscr" ||
          fKey === "passThroughDashboardDiscr" ||
          fKey === "expenseDashboardDiscr"
        ) {
          if (isMissingExpenseDiscrepancyAlert(a)) {
            const txId = a.summary?.transactionId || a.summary?.appId || a.summary?.reference || a.summary?.id;
            if (txId !== undefined && txId !== null && txId !== "") {
              const s = String(txId).trim();
              const clean = s.replace(/^#/, "");
              if (!storeExpIdsByClient[k]) storeExpIdsByClient[k] = [];
              storeExpIdsByClient[k].push(s);
              if (clean !== s) storeExpIdsByClient[k].push(clean);
              if (fKey === "passThroughDashboardDiscr") {
                if (!storePassIdsByClient[k]) storePassIdsByClient[k] = [];
                storePassIdsByClient[k].push(s);
                if (clean !== s) storePassIdsByClient[k].push(clean);
              } else {
                if (!storeContrIdsByClient[k]) storeContrIdsByClient[k] = [];
                storeContrIdsByClient[k].push(s);
                if (clean !== s) storeContrIdsByClient[k].push(clean);
              }
            }
          }
        }
        if (fKey === "invoiceDashboardDiscr") {
          const isMissing =
            a.data?.flags?.[0] === "1" ||
            (a.flagColumns?.[0] === "Missing invoice?" && a.data?.flags?.[0] === "1");
          if (isMissing) {
            const invNo = a.summary?.invoiceNo || a.summary?.reference || a.summary?.id || a.data?.accounting?.[5];
            if (invNo !== undefined && invNo !== null && invNo !== "") {
              const s = String(invNo).trim();
              const clean = s.replace(/^#/, "");
              if (!storeInvIdsByClient[k]) storeInvIdsByClient[k] = [];
              storeInvIdsByClient[k].push(s);
              if (clean !== s) storeInvIdsByClient[k].push(clean);
            }
          }
        }
      }
    }

    for (const na of nextNoAction) {
      const k = na?.clientName;
      if (!isSafeKey(k)) continue;
      clientsWithAnyRemaining.add(k);
      const fKey = na.flagType;
      if (isSafeKey(fKey)) {
        if (!storeCountsByClient[k]) storeCountsByClient[k] = Object.create(null);
        storeCountsByClient[k][fKey] = (storeCountsByClient[k][fKey] || 0) + 1;
      }
    }

    for (const pa of nextProactive) {
      const k = pa?.clientName;
      if (isSafeKey(k)) clientsWithAnyRemaining.add(k);
    }

    if (Array.isArray(pre.clientsWithFlags)) {
      pre.clientsWithFlags = pre.clientsWithFlags
        .filter((c) => c?.clientName && clientsWithAnyRemaining.has(c.clientName))
        .map((c) => {
          const counts = storeCountsByClient[c.clientName] ? { ...storeCountsByClient[c.clientName] } : {};
          const updatedFlags = { ...(c.flags || {}) };
          for (const flagKey of Object.keys(counts)) {
            if (counts[flagKey] > 0) updatedFlags[flagKey] = true;
          }
          for (const flagKey of Object.keys(updatedFlags)) {
            if (!counts[flagKey] || counts[flagKey] <= 0) {
              updatedFlags[flagKey] = false;
            }
          }
          return {
            ...c,
            flags: updatedFlags,
            alertCounts: counts,
            crmAlertSubTypes: storeCrmSubTypesByClient[c.clientName]
              ? { ...storeCrmSubTypesByClient[c.clientName] }
              : {},
            activeExpenseIds: storeExpIdsByClient[c.clientName] || [],
            activeContractorExpenseIds: storeContrIdsByClient[c.clientName] || [],
            activePassThroughExpenseIds: storePassIdsByClient[c.clientName] || [],
            activeInvoiceIds: storeInvIdsByClient[c.clientName] || [],
          };
        });
    }

    if (analysisResults) {
      for (const k of matchingAnalysisKeys) {
        delete analysisResults[k];
      }
      const affectedPairs = new Set();
      for (const na of removedNoActionItems) {
        if (na?.clientName && na?.flagType) {
          affectedPairs.add(`${na.clientName}___${na.flagType}`);
        }
      }
      for (const pairKey of affectedPairs) {
        if (!isSafeKey(pairKey)) continue;
        const sepIdx = pairKey.indexOf("___");
        const cName = pairKey.slice(0, sepIdx);
        const fType = pairKey.slice(sepIdx + 3);
        const matchingRemaining = nextNoAction.filter(
          (na) => na?.clientName === cName && na?.flagType === fType && na.analysisResult && na.analysisResult.results
        );
        if (matchingRemaining.length === 0) {
          delete analysisResults[pairKey];
        } else {
          const rebuilt = { success: true, flagType: fType, results: [], overallOk: true };
          for (const na of matchingRemaining) {
            rebuilt.results.push(...na.analysisResult.results);
            if (na.analysisResult.overallOk === false) {
              rebuilt.overallOk = false;
            }
          }
          analysisResults[pairKey] = rebuilt;
        }
      }
    }

    await writePrecomputedCache(pre);

    return { updated: true, removedAlerts, removedNoAction, removedProactive };
  } catch (err) {
    console.warn("⚠️ removeAlertFingerprintFromPrecomputed warning:", err.message);
    return { updated: false, removedAlerts: 0, removedNoAction: 0, removedProactive: 0 };
  }
}

/**
 * Returns a lowercase Set of client names whose effective status is inactive, archived, or suspended.
 * Avoids caching an empty set if the Supabase query errors.
 */
export async function getExcludedClientNamesSet({ bypassCache = false } = {}) {
  const nowMs = Date.now();
  if (!bypassCache && _excludedClientsMemoryCache && (nowMs - _excludedClientsCachedAt < 30000)) {
    return _excludedClientsMemoryCache;
  }
  try {
    const sb = getSupabaseAdmin();
    if (!sb) return _excludedClientsMemoryCache || new Set();
    const [{ data: statusRows, error }, { data: setupRows, error: setupErr }] = await Promise.all([
      fetchAllPagedRows(() => sb.from("clients").select("id, client_name, status, metadata").order("id", { ascending: true })),
      fetchAllPagedRows(() => sb.from("client_setup_state").select("normalized_key, setup_status").order("normalized_key", { ascending: true })),
    ]);
    if (error || setupErr || !Array.isArray(statusRows)) {
      console.warn("⚠️ getExcludedClientNamesSet Supabase query warning:", error?.message || setupErr?.message || "no rows returned");
      return _excludedClientsMemoryCache || new Set();
    }
    const setupByKey = new Map();
    for (const s of setupRows || []) {
      const k = String(s?.normalized_key || "").trim().toLowerCase();
      if (k) setupByKey.set(k, s);
    }
    const excluded = new Set();
    for (const c of statusRows) {
      const rawName = String(c?.client_name || "").trim();
      if (!rawName) continue;
      const lowerName = rawName.toLowerCase();
      const normKey = lowerName.replace(/[^a-z0-9_-]/g, "_");
      const eff = String(c?.metadata?.statusOverride || c?.status || "live").trim().toLowerCase();
      const isSetup = isClientRecordInSetupMode(c, setupByKey.get(normKey) || setupByKey.get(lowerName) || null);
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
    _excludedClientsMemoryCache = excluded;
    _excludedClientsCachedAt = nowMs;
    return excluded;
  } catch (err) {
    console.warn("⚠️ getExcludedClientNamesSet error:", err?.message || err);
    return _excludedClientsMemoryCache || new Set();
  }
}

export const FLAG_NAMES = {
  invoiceDashboardDiscr: "Invoice dashboard discr",
  crmPipeDashDiscr: "CRM pipe dash discr",
  crmPipeAppDiscr: "CRM pipe app discr",
  crmConfDashDiscr: "CRM conf dash discr",
  crmConfAppDiscr: "CRM conf app discr",
  crmCopiedConfChecked: "CRM copied to conf box checked",
  crmCopiedConfUnchecked: "CRM copied to conf box UNchecked",
  crmCopiedConfDelete: "CRM copied to conf box DELETE",
  retainerInvoicesCreated: "Retainer invoices created",
  retainerInvoicesDeleted: "Retainer invoices deleted",
  contractorsDashboardDiscr: "Contractors discrepancies",
  passThroughDashboardDiscr: "Pass-through discrepancies",
  expenseDashboardDiscr: "Contractors discrepancies",
  expenseAdded: "Expense added",
  expenseUnreconGaps: "Stale unreceived expense date changed",
  invoiceStaleUnsentChanges: "Stale unsent invoice send date changed",
};

export function matchesExpenseCategoryEntry(rawAcct, categoryEntry) {
  const acct = String(rawAcct || "").trim().toLowerCase();
  const entry = String(categoryEntry || "").trim().toLowerCase();
  if (!acct || !entry) return false;
  if (acct === entry) return true;
  const acctParts = acct.split(" - ");
  const entryParts = entry.split(" - ");
  const acctCode = acctParts.length > 1 ? acctParts[0].trim() : "";
  const acctName = acctParts.length > 1 ? acctParts.slice(1).join(" - ").trim() : acct;
  const entryCode = entryParts.length > 1 ? entryParts[0].trim() : "";
  const entryName = entryParts.length > 1 ? entryParts.slice(1).join(" - ").trim() : entry;
  if (acctCode && entryCode && acctCode === entryCode) return true;
  if (acctName && entryName && acctName === entryName) return true;
  return false;
}

export function classifyExpenseCategory(accountName, contractorsList = [], passThroughList = [], directCostsMode = "Contractors") {
  const mode = String(directCostsMode || "Contractors").trim() === "Pass-through" ? "Pass-through" : "Contractors";
  if (mode !== "Pass-through") {
    return { flagType: "contractorsDashboardDiscr", expenseCategoryType: "contractor" };
  }
  const isPassThrough = (passThroughList || []).some(entry => matchesExpenseCategoryEntry(accountName, entry));
  if (isPassThrough) {
    return { flagType: "passThroughDashboardDiscr", expenseCategoryType: "passthrough" };
  }
  const isContractor = (contractorsList || []).some(entry => matchesExpenseCategoryEntry(accountName, entry));
  if (isContractor) {
    return { flagType: "contractorsDashboardDiscr", expenseCategoryType: "contractor" };
  }
  if ((contractorsList || []).filter(Boolean).length === 0 && (passThroughList || []).filter(Boolean).length > 0) {
    return { flagType: "passThroughDashboardDiscr", expenseCategoryType: "passthrough" };
  }
  return { flagType: "contractorsDashboardDiscr", expenseCategoryType: "contractor" };
}

export function parseAutomationTime_(str) {
  if (!str) return 0;
  const m = String(str).trim().match(/([A-Za-z]{3})\s+(\d{1,2})-([A-Za-z]{3})\s+(\d{2}):(\d{2})/);
  if (!m) {
    const d = new Date(str);
    return isNaN(d.getTime()) ? 0 : d.getTime();
  }
  const day = parseInt(m[2], 10);
  const monthStr = m[3].toLowerCase();
  const hrs = parseInt(m[4], 10);
  const mins = parseInt(m[5], 10);
  const months = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
  const month = months[monthStr];
  if (month === undefined) return 0;

  const now = new Date();
  let year = now.getFullYear();
  if (month === 11 && now.getMonth() === 0) year--;
  else if (month === 0 && now.getMonth() === 11) year++;

  const guessedUtc = new Date(Date.UTC(year, month, day, hrs, mins, 0));
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Europe/London',
    year: 'numeric', month: 'numeric', day: 'numeric',
    hour: 'numeric', minute: 'numeric', second: 'numeric', hour12: false
  }).formatToParts(guessedUtc);

  const p = {};
  parts.forEach(part => { if (part.type !== 'literal') p[part.type] = parseInt(part.value, 10); });
  const londonTimeMs = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, 0);
  const offsetMs = londonTimeMs - guessedUtc.getTime();

  return guessedUtc.getTime() - offsetMs;
}

export function evaluateAutomationStatus_(alertType, category, clientMeta, detectedAtMs, firstSeenMs) {
  if (category !== "discrepancy" && category !== "proactive") return "cached";
  if (!clientMeta) return "cached";

  const baseTimeMs = detectedAtMs || firstSeenMs;
  const nowMs = Date.now();
  if ((nowMs - baseTimeMs) > 16 * 60 * 60 * 1000) return "cached";

  const invoiceDependent = ["revenue_mismatch", "retainer_invoice", "uninvoiced_revenue", "deleted_invoice"];
  const expenseDependent = ["direct_costs_mismatch", "deleted_expense", "unreceived_expenses", "stale_unrecon_gap"];

  let autoLastRun = 0;
  if (alertType.startsWith("invoice") || invoiceDependent.includes(alertType)) {
    if (clientMeta.invFreq !== undefined && !isValidFrequency(clientMeta.invFreq)) return "cached";
    autoLastRun = clientMeta.invAutoLastRunMs;
  } else if (alertType.startsWith("crm") && alertType !== "crm_sync_blocked" && alertType !== "crm_data_auto_corrected") {
    if (clientMeta.crmFreq !== undefined && !isValidFrequency(clientMeta.crmFreq)) return "cached";
    autoLastRun = clientMeta.crmAutoLastRunMs;
  } else if (alertType.startsWith("expense") || alertType === "contractorsDashboardDiscr" || alertType === "passThroughDashboardDiscr" || expenseDependent.includes(alertType)) {
    if (clientMeta.expFreq !== undefined && !isValidFrequency(clientMeta.expFreq)) return "cached";
    autoLastRun = clientMeta.expAutoLastRunMs;
  } else {
    return "cached";
  }

  if (autoLastRun === 0) return "cached";
  if (autoLastRun >= (baseTimeMs - 60000)) return "cached";

  return "pending_automation";
}

export function isValidFrequency(freq) {
  if (!freq || typeof freq !== "string") return false;
  const s = freq.trim();
  if (s.startsWith("#") || s.toLowerCase().includes("loading") || s.toLowerCase().includes("error") || s.toLowerCase().includes("ref")) return false;
  if (/^daily$/i.test(s)) return true;
  return /^\d+\s*(?:hr|hrs|min|mins|day|days)$/i.test(s);
}

const _autoUpdatesRowsL1 = new Map();

const AUTO_UPDATES_L1_TTL_MS = 10000;

export async function readAutoUpdatesClientRows_(sheets, automationCommanderSheetId, options = {}) {
  const cacheKey = String(automationCommanderSheetId || "default");
  if (!options?.bypassCache) {
    const cached = _autoUpdatesRowsL1.get(cacheKey);
    if (cached && Date.now() < cached.expiresAt) {
      return cached.value;
    }
  }
  const supaControlPlane = await isSupabaseControlPlaneActive().catch(() => false);
  const sb = getSupabaseAdmin();

  if (supaControlPlane && sb) {
    try {
      const [
        { data: dbClients, error: cErr },
        { data: schedRows, error: schedErr },
        { data: tkiRows, error: tkiErr },
        { data: setupStateRows, error: setupErr },
      ] = await Promise.all([
        fetchAllPagedRows(() =>
          sb
            .from("clients")
            .select("client_name, normalized_key, status, metadata, client_sheet_id, master_sheet_id, client_sheet_url, client_script_id")
            .order("client_name", { ascending: true })
        ),
        fetchAllPagedRows(() => sb.from("sync_schedules").select("*").order("client_name", { ascending: true })),
        fetchAllPagedRows(() => sb.from("tenant_key_info").select("client_name, automation_config").order("client_name", { ascending: true })),
        fetchAllPagedRows(() => sb.from("client_setup_state").select("client_name, setup_status").order("client_name", { ascending: true })),
      ]);
      if (schedErr || tkiErr || setupErr) {
        console.warn("⚠️ readAutoUpdatesClientRows_ partial query error:", schedErr?.message || tkiErr?.message || setupErr?.message);
      }
      if (!cErr && !schedErr && !tkiErr && !setupErr && Array.isArray(dbClients) && dbClients.length > 0) {
        const schedByClient = new Map();
        for (const s of (schedRows || [])) {
          if (s.client_name) schedByClient.set(String(s.client_name).trim().toLowerCase(), s);
        }
        const tkiFreqsByClient = new Map();
        for (const n of (tkiRows || [])) {
          if (n.client_name && n.automation_config?.frequencies && typeof n.automation_config.frequencies === "object") {
            tkiFreqsByClient.set(String(n.client_name).trim().toLowerCase(), n.automation_config.frequencies);
          }
        }
        const setupByClient = new Map();
        for (const s of (setupStateRows || [])) {
          if (s.client_name) setupByClient.set(String(s.client_name).trim().toLowerCase(), s);
        }

        const rows = [];
        const clientRows = [];

        for (const c of dbClients) {
          const st = String(c?.metadata?.statusOverride || c?.status || "live").trim().toLowerCase();
          if (st === "inactive" || st === "archived" || st === "suspended") continue;
          if (c?.metadata?.isSandboxTest === true) continue;

          const clientName = String(c.client_name || "").trim();
          const normKey = String(
            c.normalized_key || clientName.toLowerCase().replace(/[^a-z0-9_-]/g, "_")
          ).trim();
          const clientSheetUrl = c.client_sheet_url || (c.client_sheet_id && !String(c.client_sheet_id).startsWith("sb-") ? `https://docs.google.com/spreadsheets/d/${c.client_sheet_id}` : "");
          const masterSheetUrl = c.master_sheet_id && !String(c.master_sheet_id).startsWith("sb-") ? `https://docs.google.com/spreadsheets/d/${c.master_sheet_id}` : "";
          const clientId =
            extractSheetIdFromUrl(clientSheetUrl || c.client_sheet_id) ||
            String(c.client_sheet_id || "").trim() ||
            (normKey ? `sb-client-${normKey}` : "");
          const masterId =
            extractSheetIdFromUrl(c.master_sheet_id) ||
            String(c.master_sheet_id || "").trim() ||
            (normKey ? `sb-master-${normKey}` : "");

          if (!clientName || !clientId || !masterId) continue;

          const cKey = clientName.toLowerCase();
          const sched = schedByClient.get(cKey) || {};
          const freqs = tkiFreqsByClient.get(cKey) || null;

          const invFreq = (freqs ? String(freqs.invoices ?? "").trim() : "") || String(sched.inv_freq || "").trim();
          const crmFreq = (freqs ? String(freqs.crm ?? "").trim() : "") || String(sched.crm_freq || "").trim();
          const expFreq = (freqs ? String(freqs.expenses ?? "").trim() : "") || String(sched.exp_freq || "").trim();
          const webAppUrl = String(c.metadata?.webAppUrl || "").trim();

          const rowIndex = rows.length;
          const syntheticRow = new Array(36).fill("");
          syntheticRow[0] = clientName;
          syntheticRow[10] = String(c.client_script_id || "").trim();
          syntheticRow[11] = String(clientSheetUrl);
          syntheticRow[12] = String(masterSheetUrl);
          syntheticRow[13] = webAppUrl;
          syntheticRow[14] = invFreq;
          syntheticRow[15] = crmFreq;
          syntheticRow[16] = expFreq;
          syntheticRow[24] = sched.last_inv_run || "";
          syntheticRow[29] = sched.last_crm_run || "";
          syntheticRow[34] = sched.last_exp_run || "";
          rows.push(syntheticRow);

          clientRows.push({
            rowIndex,
            sheetRowNum: rowIndex + 3,
            clientName,
            clientSheetId: clientId,
            masterSheetId: masterId,
            masterMode: "supabase",
            clientSheetUrl: String(clientSheetUrl),
            masterSheetUrl: String(masterSheetUrl),
            scriptId: String(c.client_script_id || "").trim(),
            hasWebAppUrl: !!webAppUrl,
            setupMode: isClientRecordInSetupMode(c, setupByClient.get(cKey)),
            invFreq,
            crmFreq,
            expFreq,
            invAutoLastRunMs: parseAutomationTime_(sched.last_inv_run),
            crmAutoLastRunMs: parseAutomationTime_(sched.last_crm_run),
            expAutoLastRunMs: parseAutomationTime_(sched.last_exp_run),
          });
        }

        console.log(`📊 Loaded ${clientRows.length} active client row(s) from Supabase control plane`);
        const resVal = { rows, clientRows };
        _autoUpdatesRowsL1.set(cacheKey, { value: resVal, expiresAt: Date.now() + AUTO_UPDATES_L1_TTL_MS });
        return resVal;
      }
    } catch (sbErr) {
      console.warn("⚠️ readAutoUpdatesClientRows_ Supabase fallback warning:", sbErr.message);
    }
  }

  const mainResponse = await withRetry(() => sheets.spreadsheets.values.get({
    spreadsheetId: automationCommanderSheetId,
    range: "AutoUpdates!A2:AJ1000",
  }));
  const rows = mainResponse.data.values || [];
  console.log(`📊 Total rows: ${rows.length}`);

  const clientRows = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const sheetRowNum = i + 2;

    if (!row || row.length < 13) continue;

    const clientName = String(row[0] || "").trim();
    const scriptId = String(row[10] || "").trim();
    const clientSheetUrl = row[11];
    const masterSheetUrl = row[12];
    const hasWebAppUrl = !!String(row[13] || "").trim();

    if (!clientName || !clientSheetUrl || !masterSheetUrl) continue;
    if (clientName.toLowerCase() === "client" || clientName.toLowerCase() === "client name") continue;

    const clientId = extractSheetIdFromUrl(clientSheetUrl);
    const masterId = extractSheetIdFromUrl(masterSheetUrl);
    if (!clientId || !masterId) continue;

    clientRows.push({
      rowIndex: i,
      sheetRowNum,
      clientName,
      clientSheetId: clientId,
      masterSheetId: masterId,
      clientSheetUrl: String(clientSheetUrl),
      masterSheetUrl: String(masterSheetUrl),
      scriptId,
      hasWebAppUrl,
      invFreq: row[14] || "",
      crmFreq: row[15] || "",
      expFreq: row[16] || "",
      invAutoLastRunMs: parseAutomationTime_(row[24]),
      crmAutoLastRunMs: parseAutomationTime_(row[29]),
      expAutoLastRunMs: parseAutomationTime_(row[34]),
    });
  }
  const resVal = { rows, clientRows };
  _autoUpdatesRowsL1.set(cacheKey, { value: resVal, expiresAt: Date.now() + AUTO_UPDATES_L1_TTL_MS });
  return resVal;
}

export function buildInvCompSummary(alert) {
  const accounting = alert.data.accounting || [];
  const client = accounting[0] || '(unknown)';
  const job = accounting[1] || '';

  const invoiceAmount = parseFloat(String(accounting[2] || '0').replace(/,/g, '')) || 0;
  const totalExclVAT = parseFloat(String(accounting[3] || '0').replace(/,/g, '')) || 0;
  const vatIncluded = parseFloat(String(accounting[4] || '0').replace(/,/g, '')) || 0;

  const invoiceNo = accounting[5] || '(no reference)';
  const sentDate = accounting[6] || '';
  const datePaid = accounting[8] || '';
  const status = accounting[9] || '';
  const currency = accounting[10] || 'GBP';

  const amount = Math.abs(totalExclVAT) > 0.005 ? totalExclVAT : invoiceAmount;
  const rawType = String(alert.invoiceType || '').trim().toUpperCase();
  const isCreditNote = Boolean(
    alert.isCreditNote ||
    rawType === 'ACCRECCREDIT' ||
    rawType === 'CREDITMEMO' ||
    amount < -0.005 ||
    /^(?:CN|CR)(?:[-_\s#]|\d)/i.test(String(invoiceNo || '').trim())
  );
  let vatSuffix = '';
  if (vatIncluded && Math.abs(vatIncluded) > 0.005) vatSuffix = ' + VAT';

  const formattedAmount = Math.abs(amount) > 0.005
    ? `${amount < 0 ? '-' : ''}${currency}${Math.abs(amount).toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}${vatSuffix}`
    : 'unknown amount';

  const docLabel = isCreditNote ? 'Credit note' : 'Invoice';
  let summary = `${docLabel} ${invoiceNo} • ${formattedAmount} • ${client}`;
  if (job) summary += ` • ${job}`;
  if (sentDate) summary += ` • Sent ${sentDate}`;
  if (status) summary += ` • ${status}`;

  return { invoiceNo, amount, vatIncluded, currency, client, job, sentDate, datePaid, status, isCreditNote, summary };
}

export function buildDirCompSummary(alert) {
  const accounting = alert.data.accounting || [];
  const date = accounting[0] || '';
  const description = accounting[1] || '';
  const amount = parseFloat(String(accounting[2] || '0').replace(/,/g, '')) || 0;
  const reference = accounting[3] || '';
  const accountName = accounting[4] || '';
  const status = accounting[5] || '';
  const transactionId = accounting[6] || '';
  const datePaid = accounting[7] || '';
  const vatAmount = accounting[8] || '';
  const sourceType = String(alert.sourceType || alert.summary?.sourceType || '').trim();

  const formattedAmount = amount > 0
    ? `£${amount.toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
    : '£0.00';

  let summary = `Expense ${reference || date} • ${formattedAmount}`;
  if (description) summary += ` • ${description}`;
  if (accountName) summary += ` • ${accountName}`;
  if (date) summary += ` • ${date}`;

  return {
    reference,
    amount,
    description,
    date,
    accountName,
    status,
    transactionId,
    datePaid,
    vatAmount,
    ...(sourceType ? { sourceType } : {}),
    summary,
  };
}

const EXPENSE_ALERT_TYPES_FOR_HYDRATION_ = new Set([
  "contractorsDashboardDiscr",
  "passThroughDashboardDiscr",
  "expenseDashboardDiscr",
]);
const HYDRATION_UUID_RE_ = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isExpenseDiscrepancyAlertForHydration_(alert) {
  if (!alert || typeof alert !== "object") return false;
  if (alert.type === "expense" || alert.sheetName === "DirComp") return true;
  const fType = String(alert.flagType || alert.alertType || "").trim();
  return EXPENSE_ALERT_TYPES_FOR_HYDRATION_.has(fType);
}

/**
 * Hydrates missing `sourceType` on expense discrepancy alerts from
 * `accounting_direct_costs.source_type` (cloning objects, fail-open).
 */
export async function hydrateExpenseAlertSourceTypes_(alerts, { supabase = null } = {}) {
  if (!Array.isArray(alerts) || alerts.length === 0) return alerts;

  const needsHydration = [];
  for (let i = 0; i < alerts.length; i++) {
    const a = alerts[i];
    if (!isExpenseDiscrepancyAlertForHydration_(a)) continue;
    const existing = String(a.sourceType || a.summary?.sourceType || "").trim();
    if (existing) continue;
    needsHydration.push(a);
  }
  if (needsHydration.length === 0) return alerts;

  const sb = supabase || getSupabaseAdmin();
  if (!sb) return alerts;

  try {
    const acctUuids = new Set();
    const extPairs = new Map(); // tenantExtKey -> { clientName, externalId }
    for (const a of needsHydration) {
      const acctId = String(a.entityMeta?.accountingId || "").trim();
      if (acctId && HYDRATION_UUID_RE_.test(acctId)) {
        acctUuids.add(acctId);
      }
      const cName = String(a.clientName || "").trim();
      const extId = String(
        a.summary?.transactionId || a.data?.accounting?.[6] || a.entityMeta?.entityKey || ""
      ).replace(/^'/, "").trim();
      if (cName && extId) {
        const pairKey = `${cName.toLowerCase()}::${extId.toLowerCase()}`;
        if (!extPairs.has(pairKey)) {
          extPairs.set(pairKey, { clientName: cName, externalId: extId });
        }
      }
    }

    const byId = new Map();
    const byTenantExt = new Map();

    const uuidList = [...acctUuids];
    for (let i = 0; i < uuidList.length; i += 200) {
      const chunk = uuidList.slice(i, i + 200);
      const { data, error } = await sb
        .from("accounting_direct_costs")
        .select("id, client_name, external_id, source_type")
        .in("id", chunk)
        .limit(1000);
      if (error || !Array.isArray(data)) continue;
      for (const row of data) {
        const st = String(row?.source_type || "").trim();
        if (!st) continue;
        if (row.id) byId.set(String(row.id), st);
        const cLow = String(row.client_name || "").trim().toLowerCase();
        const eLow = String(row.external_id || "").replace(/^'/, "").trim().toLowerCase();
        if (cLow && eLow) byTenantExt.set(`${cLow}::${eLow}`, st);
      }
    }

    const unresolvedPairs = [];
    for (const a of needsHydration) {
      const acctId = String(a.entityMeta?.accountingId || "").trim();
      if (acctId && byId.has(acctId)) continue;
      const cName = String(a.clientName || "").trim();
      const extId = String(
        a.summary?.transactionId || a.data?.accounting?.[6] || a.entityMeta?.entityKey || ""
      ).replace(/^'/, "").trim();
      if (cName && extId) {
        const k = `${cName.toLowerCase()}::${extId.toLowerCase()}`;
        if (!byTenantExt.has(k) && extPairs.has(k)) {
          unresolvedPairs.push(extPairs.get(k));
        }
      }
    }

    const uniqClients = [...new Set(unresolvedPairs.map((p) => p.clientName))];
    const uniqExts = [...new Set(unresolvedPairs.map((p) => p.externalId))];
    if (uniqClients.length > 0 && uniqExts.length > 0) {
      for (let ci = 0; ci < uniqClients.length; ci += 200) {
        const clientChunk = uniqClients.slice(ci, ci + 200);
        for (let ei = 0; ei < uniqExts.length; ei += 200) {
          const extChunk = uniqExts.slice(ei, ei + 200);
          const { data, error } = await sb
            .from("accounting_direct_costs")
            .select("id, client_name, external_id, source_type")
            .in("client_name", clientChunk)
            .in("external_id", extChunk)
            .limit(1000);
          if (error || !Array.isArray(data)) continue;
          for (const row of data) {
            const st = String(row?.source_type || "").trim();
            if (!st) continue;
            const cLow = String(row.client_name || "").trim().toLowerCase();
            const eLow = String(row.external_id || "").replace(/^'/, "").trim().toLowerCase();
            if (cLow && eLow) byTenantExt.set(`${cLow}::${eLow}`, st);
          }
        }
      }
    }

    return alerts.map((a) => {
      if (!isExpenseDiscrepancyAlertForHydration_(a)) return a;
      const existing = String(a.sourceType || a.summary?.sourceType || "").trim();
      if (existing) {
        if (a.sourceType === existing && (!a.summary || typeof a.summary !== "object" || a.summary.sourceType === existing)) {
          return a;
        }
        return {
          ...a,
          sourceType: existing,
          ...(a.summary && typeof a.summary === "object"
            ? { summary: { ...a.summary, sourceType: existing } }
            : {}),
        };
      }
      const acctId = String(a.entityMeta?.accountingId || "").trim();
      let resolved = acctId ? (byId.get(acctId) || "") : "";
      if (!resolved) {
        const cName = String(a.clientName || "").trim().toLowerCase();
        const extId = String(
          a.summary?.transactionId || a.data?.accounting?.[6] || a.entityMeta?.entityKey || ""
        ).replace(/^'/, "").trim().toLowerCase();
        if (cName && extId) {
          resolved = byTenantExt.get(`${cName}::${extId}`) || "";
        }
      }
      if (!resolved) return a;
      return {
        ...a,
        sourceType: resolved,
        ...(a.summary && typeof a.summary === "object"
          ? { summary: { ...a.summary, sourceType: resolved } }
          : {}),
      };
    });
  } catch (err) {
    console.warn("hydrateExpenseAlertSourceTypes_ warning (non-fatal):", err?.message || err);
    return alerts;
  }
}

const HYDRATE_REV_MISMATCH_UUID_RE_ = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HYDRATE_FIN_ALERT_TYPES_ = new Set([
  "revenue_mismatch",
  "uninvoiced_revenue",
  "unreceived_expenses",
  "direct_costs_mismatch",
  "deleted_invoice",
]);

function alertNeedsFinancialHydration_(a) {
  if (!a || !HYDRATE_FIN_ALERT_TYPES_.has(a.alertType)) return false;
  const m = a.metadata || {};
  if (a.alertType === "revenue_mismatch") {
    const hasTopCount = a.manualPlaceholderCount !== undefined && a.manualPlaceholderCount !== null;
    const hasMetaCount = m.manualPlaceholderCount !== undefined && m.manualPlaceholderCount !== null;
    if (!hasTopCount && !hasMetaCount) return true;
  }
  if (a.alertType === "uninvoiced_revenue") {
    if (!a.jobType && !m.jobType) return true;
  }
  if (a.alertType === "deleted_invoice") {
    return a.isRetainer === undefined && m.isRetainer === undefined;
  }
  return !a.recognitionSource && !m.recognitionSource;
}

/**
 * Hydrates cached financial proactive alerts (`revenue_mismatch`, `uninvoiced_revenue`,
 * `unreceived_expenses`, `direct_costs_mismatch`, `deleted_invoice`) that predate
 * manual-placeholder breakdowns, explicit `jobType`, or recognition impact fields,
 * without mutating the input array or cached objects.
 */
export async function hydrateRevenueMismatchPlaceholderInfo_(alerts, { supabase = null } = {}) {
  if (!Array.isArray(alerts) || alerts.length === 0) return alerts;

  const needsHydration = [];
  for (let i = 0; i < alerts.length; i++) {
    const a = alerts[i];
    if (!alertNeedsFinancialHydration_(a)) continue;
    needsHydration.push(a);
  }
  if (needsHydration.length === 0) return alerts;

  const sb = supabase || getSupabaseAdmin();
  if (!sb) return alerts;

  try {
    const uniqueClientNames = [...new Set(
      needsHydration.map((a) => String(a.clientName || "").trim()).filter(Boolean)
    )];
    if (uniqueClientNames.length === 0) return alerts;

    const clientIdByLower = new Map();
    for (let ci = 0; ci < uniqueClientNames.length; ci += 200) {
      const chunk = uniqueClientNames.slice(ci, ci + 200);
      const { data: clientRows, error: clientErr } = await sb
        .from("clients")
        .select("id, client_name")
        .in("client_name", chunk)
        .limit(1000);
      if (clientErr || !Array.isArray(clientRows)) continue;
      for (const row of clientRows) {
        const lower = String(row?.client_name || "").trim().toLowerCase();
        if (lower && row?.id) clientIdByLower.set(lower, row.id);
      }
    }

    const clientIds = [...new Set([...clientIdByLower.values()])];
    if (clientIds.length === 0) return alerts;

    const jobsByClientId = new Map();
    const jobById = new Map();
    for (let ii = 0; ii < clientIds.length; ii += 200) {
      const idChunk = clientIds.slice(ii, ii + 200);
      const { data: jobRows, error: jobsErr } = await fetchAllPagedRows(() =>
        sb
          .from("pulse_jobs")
          .select("id, client_id, sheet_row_num, customer_name, job_name, project_code, job_type, uneven_split, revenue, direct_costs")
          .eq("tab_type", "confirmed")
          .in("client_id", idChunk)
          .order("id", { ascending: true })
      );
      if (jobsErr || !Array.isArray(jobRows)) continue;
      for (const j of jobRows) {
        if (!j?.id || !j?.client_id) continue;
        jobById.set(j.id, j);
        if (!jobsByClientId.has(j.client_id)) jobsByClientId.set(j.client_id, []);
        jobsByClientId.get(j.client_id).push(j);
      }
    }

    const matchJobForAlert_ = (a) => {
      const cLower = String(a.clientName || "").trim().toLowerCase();
      const cid = clientIdByLower.get(cLower);
      if (!cid) return null;
      const m = a.metadata || {};
      const candUuid = String(a.jobUuid || m.jobUuid || "").trim();
      if (candUuid && HYDRATE_REV_MISMATCH_UUID_RE_.test(candUuid)) {
        const byUuid = jobById.get(candUuid);
        if (byUuid && byUuid.client_id === cid) return byUuid;
      }
      const cJobs = jobsByClientId.get(cid) || [];
      if (cJobs.length === 0) return null;

      const ecNorm = String(m.endClientName || a.endClientName || "").trim().toLowerCase();
      const jnNorm = String(m.jobName || a.jobName || "").trim().toLowerCase();
      const pcNorm = String(m.projectCode || a.projectCode || "").trim().toLowerCase();
      const rowNum = parseInt(m.confirmedRow ?? a.confirmedRow, 10);

      if (Number.isInteger(rowNum) && rowNum >= 2) {
        const byRow = cJobs.find((j) => Number(j.sheet_row_num) === rowNum);
        if (byRow) {
          const rowEc = String(byRow.customer_name || "").trim().toLowerCase();
          const rowJn = String(byRow.job_name || "").trim().toLowerCase();
          if ((!ecNorm || rowEc === ecNorm) && (!jnNorm || rowJn === jnNorm)) {
            return byRow;
          }
        }
      }
      if (ecNorm || jnNorm) {
        const byAll = cJobs.find(
          (j) =>
            String(j.customer_name || "").trim().toLowerCase() === ecNorm &&
            String(j.job_name || "").trim().toLowerCase() === jnNorm &&
            (!pcNorm || String(j.project_code || "").trim().toLowerCase() === pcNorm)
        );
        if (byAll) return byAll;
        const byClientJob = cJobs.find(
          (j) =>
            String(j.customer_name || "").trim().toLowerCase() === ecNorm &&
            String(j.job_name || "").trim().toLowerCase() === jnNorm
        );
        if (byClientJob) return byClientJob;
      }
      return null;
    };

    const matchedJobByAlertIdx = new Map();
    const matchedJobIds = new Set();
    const expenseFetchJobIds = new Set();
    for (let i = 0; i < alerts.length; i++) {
      const a = alerts[i];
      if (!alertNeedsFinancialHydration_(a)) continue;
      const matchedJob = matchJobForAlert_(a);
      if (!matchedJob?.id) continue;
      matchedJobByAlertIdx.set(i, matchedJob);
      matchedJobIds.add(matchedJob.id);

      const isRet = String(matchedJob.job_type || "").toLowerCase().includes("retainer");
      const isVarRet = isRet && Boolean(parseVariableRetainerTag(matchedJob.uneven_split || ""));
      const isFixedRet = isRet && !isVarRet;
      if (
        isFixedRet &&
        (a.alertType === "unreceived_expenses" || a.alertType === "direct_costs_mismatch")
      ) {
        expenseFetchJobIds.add(matchedJob.id);
      }
    }
    if (matchedJobIds.size === 0) return alerts;

    const invoicesByJobId = new Map();
    const jobIdList = [...matchedJobIds];
    for (let ji = 0; ji < jobIdList.length; ji += 200) {
      const jobChunk = jobIdList.slice(ji, ji + 200);
      const { data: invRows, error: invErr } = await fetchAllPagedRows(() =>
        sb
          .from("pulse_job_invoices")
          .select("id, client_id, job_id, retainer_period_id, row_offset, slot_index, invoice_ref, status, amount, of_which_recharged")
          .in("job_id", jobChunk)
          .order("id", { ascending: true })
      );
      if (invErr || !Array.isArray(invRows)) continue;
      for (const inv of invRows) {
        if (!inv?.job_id) continue;
        if (!invoicesByJobId.has(inv.job_id)) invoicesByJobId.set(inv.job_id, []);
        invoicesByJobId.get(inv.job_id).push(inv);
      }
    }

    const expensesByJobId = new Map();
    const expJobIdList = [...expenseFetchJobIds];
    for (let ei = 0; ei < expJobIdList.length; ei += 200) {
      const expChunk = expJobIdList.slice(ei, ei + 200);
      const { data: expRows, error: expErr } = await fetchAllPagedRows(() =>
        sb
          .from("pulse_job_expenses")
          .select("id, client_id, job_id, retainer_period_id, row_offset, slot_index, external_app_id, description, status, amount")
          .in("job_id", expChunk)
          .order("id", { ascending: true })
      );
      if (expErr || !Array.isArray(expRows)) continue;
      for (const exp of expRows) {
        if (!exp?.job_id) continue;
        if (!expensesByJobId.has(exp.job_id)) expensesByJobId.set(exp.job_id, []);
        expensesByJobId.get(exp.job_id).push(exp);
      }
    }

    const r2 = (n) => Math.round(n * 100) / 100;
    const parseAmt_ = (v) => {
      if (v === "" || v === null || v === undefined) return 0;
      if (typeof v === "number") return Number.isFinite(v) ? v : 0;
      const n = parseFloat(String(v).replace(/[£$€,\s]/g, ""));
      return Number.isFinite(n) ? n : 0;
    };

    const revBreakdownByJobId = new Map();
    for (const jobId of jobIdList) {
      const invs = invoicesByJobId.get(jobId) || [];
      let actualTotal = 0;
      let actualRecharged = 0;
      let manualPlaceholderCount = 0;
      let manualPlaceholderTotal = 0;
      let manualPlaceholderRecharged = 0;
      let autoPlaceholderCount = 0;
      let autoPlaceholderTotal = 0;

      for (const inv of invs) {
        const amt = parseAmt_(inv?.amount);
        const rech = parseAmt_(inv?.of_which_recharged);
        if (Math.abs(amt) <= 0.004 && Math.abs(rech) <= 0.004) continue;
        const cls = classifyRevenueMismatchInvoiceSlot(inv?.invoice_ref, inv?.status);
        if (cls.isManualPlaceholder) {
          manualPlaceholderCount++;
          manualPlaceholderTotal += amt;
          manualPlaceholderRecharged += rech;
        } else if (cls.isAutoPlaceholder) {
          autoPlaceholderCount++;
          autoPlaceholderTotal += amt;
        } else {
          actualTotal += amt;
          actualRecharged += rech;
        }
      }

      const actTotal = r2(actualTotal);
      const actRech = r2(actualRecharged);
      const actFee = r2(actTotal - actRech);
      const manTotal = r2(manualPlaceholderTotal);
      const manRech = r2(manualPlaceholderRecharged);
      const manFee = r2(manTotal - manRech);
      const autoTotal = r2(autoPlaceholderTotal);

      revBreakdownByJobId.set(jobId, {
        manualPlaceholderCount,
        manualPlaceholderTotal: manTotal.toFixed(2),
        manualPlaceholderFee: manFee.toFixed(2),
        manualPlaceholderRecharged: manRech.toFixed(2),
        autoPlaceholderCount,
        autoPlaceholderTotal: autoTotal.toFixed(2),
        actualTotalInvoiced: actTotal.toFixed(2),
        actualFeeInvoiced: actFee.toFixed(2),
        actualRechargedInvoiced: actRech.toFixed(2),
      });
    }

    const resolveTargetRowOffset_ = (a, m, matchedJob) => {
      const rawOff = m.rowOffset ?? a.rowOffset;
      if (rawOff !== undefined && rawOff !== null && rawOff !== "" && Number.isInteger(Number(rawOff))) {
        return Number(rawOff);
      }
      const rawIdx = m.periodIndex ?? a.periodIndex;
      if (rawIdx !== undefined && rawIdx !== null && rawIdx !== "" && Number.isInteger(Number(rawIdx))) {
        return Number(rawIdx) + 1;
      }
      const alertRow = parseInt(m.confirmedRow ?? a.confirmedRow, 10);
      const jobRow = parseInt(matchedJob.sheet_row_num, 10);
      if (Number.isInteger(alertRow) && Number.isInteger(jobRow) && alertRow > jobRow) {
        return alertRow - jobRow;
      }
      return null;
    };

    return alerts.map((a, idx) => {
      const matchedJob = matchedJobByAlertIdx.get(idx);
      if (!matchedJob) return a;
      const m = a.metadata && typeof a.metadata === "object" ? a.metadata : {};
      const patch = {};

      const isRet = String(matchedJob.job_type || "").toLowerCase().includes("retainer");
      const isVarRet = isRet && Boolean(parseVariableRetainerTag(matchedJob.uneven_split || ""));
      const isFixedRet = isRet && !isVarRet;
      const jobTypeLabel = isRet ? "Retainer" : "Project";
      const baseMonthlyRev = r2(parseAmt_(matchedJob.revenue));
      const baseMonthlyDc = r2(parseAmt_(matchedJob.direct_costs));
      const jobInvs = invoicesByJobId.get(matchedJob.id) || [];
      const jobExps = expensesByJobId.get(matchedJob.id) || [];

      if (a.alertType === "revenue_mismatch") {
        const hasTopCount = a.manualPlaceholderCount !== undefined && a.manualPlaceholderCount !== null;
        const hasMetaCount = m.manualPlaceholderCount !== undefined && m.manualPlaceholderCount !== null;
        if (!hasTopCount && !hasMetaCount) {
          const bd = revBreakdownByJobId.get(matchedJob.id);
          if (bd) Object.assign(patch, bd);
        }
      }

      if (!a.jobType && !m.jobType) patch.jobType = jobTypeLabel;
      if (a.isRetainer === undefined && m.isRetainer === undefined) patch.isRetainer = isRet;
      if (isVarRet && a.isVariableRetainer === undefined && m.isVariableRetainer === undefined) {
        patch.isVariableRetainer = true;
      }

      if (a.alertType === "deleted_invoice") {
        const refNorm = String(m.invoiceRef || a.invoiceRef || m.stableJobKey || a.stableJobKey || "").trim().toLowerCase();
        const matchedInv = refNorm
          ? jobInvs.find((i) => String(i.invoice_ref || "").trim().toLowerCase() === refNorm)
          : null;
        if (isFixedRet && matchedInv && Number(matchedInv.row_offset) > 0) {
          patch.isFixedRetainerPeriod = true;
        }
      } else if (!a.recognitionSource && !m.recognitionSource) {
        const targetRowOff = resolveTargetRowOffset_(a, m, matchedJob);
        const targetPeriodId = String(m.retainerPeriodId || a.retainerPeriodId || "").trim();
        const hasPeriodFlag =
          Boolean(m.isFixedRetainerPeriod || a.isFixedRetainerPeriod) ||
          Boolean(isFixedRet && (targetPeriodId || (targetRowOff !== null && targetRowOff > 0) || m.periodLabel || a.periodLabel || m.periodYm || a.periodYm));

        if (isFixedRet && hasPeriodFlag) {
          const periodInvs = jobInvs.filter((inv) =>
            targetPeriodId
              ? inv.retainer_period_id === targetPeriodId || (!inv.retainer_period_id && targetRowOff !== null && Number(inv.row_offset) === targetRowOff)
              : targetRowOff !== null && Number(inv.row_offset) === targetRowOff
          );
          const periodExps = jobExps.filter((exp) =>
            targetPeriodId
              ? exp.retainer_period_id === targetPeriodId || (!exp.retainer_period_id && targetRowOff !== null && Number(exp.row_offset) === targetRowOff)
              : targetRowOff !== null && Number(exp.row_offset) === targetRowOff
          );
          const periodNetSum = periodInvs.reduce(
            (sum, inv) => sum + Math.max(0, parseAmt_(inv.amount) - parseAmt_(inv.of_which_recharged)),
            0
          );
          const explicitMonths = Number(m.expectedPeriodMonths || a.expectedPeriodMonths || 0);
          const inferredInterval = explicitMonths >= 1
            ? explicitMonths
            : baseMonthlyRev > 0 && periodNetSum > 0
              ? Math.max(1, Math.round(periodNetSum / baseMonthlyRev))
              : 1;
          const recSnap = computeFixedRetainerPeriodRecognitionSnapshot_({
            periodInvoices: periodInvs,
            periodExpenses: periodExps,
            baseMonthlyRevenue: baseMonthlyRev,
            baseMonthlyDirectCosts: baseMonthlyDc,
            rowInterval: inferredInterval,
          });
          patch.isFixedRetainerPeriod = true;
          Object.assign(patch, recSnap);
        } else {
          patch.recognitionSource = "job_budget";
          if (a.alertType === "uninvoiced_revenue" || a.alertType === "revenue_mismatch") {
            patch.recognisedRevenue = baseMonthlyRev.toFixed(2);
          } else if (a.alertType === "unreceived_expenses" || a.alertType === "direct_costs_mismatch") {
            patch.recognisedDirectCosts = baseMonthlyDc.toFixed(2);
          }
        }
      }

      const nextMeta = {
        ...m,
        ...patch,
        ...(matchedJob.id && !m.jobUuid ? { jobUuid: matchedJob.id } : {}),
      };
      return {
        ...a,
        ...patch,
        ...(matchedJob.id && !a.jobUuid ? { jobUuid: matchedJob.id } : {}),
        metadata: nextMeta,
      };
    });
  } catch (err) {
    console.warn("hydrateRevenueMismatchPlaceholderInfo_ warning (non-fatal):", err?.message || err);
    return alerts;
  }
}

export const AUTOLOG_TYPE_PATTERNS = {
  retainerInvoicesCreated: ["[Retainers - Confirmed] Added"],
  retainerInvoicesDeleted: ["[Retainers - Confirmed] Trimmed"],
  expenseUnreconGaps: [
    "Rec Date updated", "Updated stale placeholder date", "Updated stale Placeholder/Gap date", "Stale Expense - Row"
  ],
  expenseAdded: ["Created New Row:"],
  invoiceStaleUnsentChanges: ["Stale Invoice - Row"],
  crmCopiedConfChecked: [
    "Copied Pipeline Project to Confirmed:",
    "Copied Pipeline Project (with",
    "Converted Pipeline Job to Confirmed Retainer:",
    "Converted Pipeline Variable Retainer",
  ],
  crmCopiedConfUnchecked: ["Copied Status: 'Yes' -> 'No'", "Copied Status: \"Yes\" -> \"No\""],
  crmCopiedConfDelete: [
    "Deleted Confirmed Job: Row",
    "[Confirmed] Deleted Job: Row",
    "[Confirmed] Deleted Job (Missing from CRM): Row",
    "[Pipeline] Deleted Job (Missing from CRM): Row",
  ],
};

export async function readRecentAutoLogEntries_(sheets, masterSheetId, limit = 30, cachedData = null) {
  try {
    let rows = [];
    if (cachedData) {
      rows = cachedData.slice(0, limit);
    } else {
      const sbCtx = masterSheetId
        ? await resolveSupabaseSheetContext({ spreadsheetId: masterSheetId }).catch(() => null)
        : null;
      if (
        sbCtx &&
        (sbCtx.masterMode === "supabase" ||
          sbCtx.syncOrchestratorMode === "native" ||
          sbCtx.syncOrchestratorMode === "relational")
      ) {
        const grid = await loadClientAutomationLogGrid(sbCtx, { limit: limit + 1 });
        rows = Array.isArray(grid) ? grid.slice(1, limit + 1) : [];
      } else {
        const resp = await withRetry(() => sheets.spreadsheets.values.get({
          spreadsheetId: masterSheetId,
          range: `AutoLog!A2:D${limit + 1}`,
        }));
        rows = resp.data.values || [];
      }
    }
    return rows.map(row => ({
      timestamp: row[0] || "",
      category: row[1] || "",
      summary: row[2] || "",
      details: row[3] || "",
    }));
  } catch (err) {
    return [];
  }
}

export async function handleGetPrecomputed(req, res, sheets) {
  const tStart = Date.now();
  const { automationCommanderSheetId, bustCache } = req.body;
  try {
    const sessionUser = getSessionUser(req);
    const isAdminSession = Boolean(
      sessionUser && !sessionUser.isReadOnly && (sessionUser.isAdmin || sessionUser.role === "Admin")
    );
    let data = null;
    let tRedis = 0;
    if (redisClient && !redisClient.isOpen) {
      await ensureRedisConnected(1000).catch(() => false);
    }
    const nonAdminAssigned =
      sessionUser && !sessionUser.isAdmin
        ? (Array.isArray(sessionUser.assignedClients) ? sessionUser.assignedClients : [])
        : null;
    const t0 = Date.now();
    data = await readPrecomputedCache({
      onlyClientNames: nonAdminAssigned,
      bypassMemory: Boolean(bustCache),
    });
    tRedis = Date.now() - t0;
    if (!data) {
      console.log(`  No precomputed data found (${tRedis}ms)`);
      const systemHealth = isAdminSession ? await getSystemHealthSummary().catch(() => null) : null;
      return res.status(200).json({
        success: true,
        available: false,
        ...(isAdminSession && systemHealth ? { systemHealth } : {}),
      });
    }
    const computedMs = typeof data.computedAt === "number"
      ? data.computedAt
      : (Date.parse(data.computedAt || "") || 0);
    const ageMs = computedMs > 0 ? Math.max(0, Date.now() - computedMs) : 0;
    const isStale = ageMs > PRECOMPUTED_MAX_AGE_MS;
    if (isStale) {
      console.log(`  Precomputed data is ${Math.round(ageMs / 60000)} mins old (serving optimistically, background refresh needed)`);
    }

    const tMem0 = Date.now();
    // Pass allowFallback = false so we NEVER download the 8.5MB AlertMemory sheet during user page load
    const [handledMap, excludedClientNamesSet, cmMap] = await Promise.all([
      readHandledAlertHashes(sheets, automationCommanderSheetId, false),
      getExcludedClientNamesSet({ bypassCache: Boolean(bustCache) }),
      getClientManagerClientMap(sheets, automationCommanderSheetId),
    ]);
    const tMem = Date.now() - tMem0;

    const isClientExcluded = (name) => excludedClientNamesSet.has(String(name || "").trim().toLowerCase());

    const tFilt0 = Date.now();
    const filteredAlerts = data.alerts.filter(alert => {
      if (isClientExcluded(alert.clientName)) return false;
      const hash = alert.fingerprintHash || buildAlertFingerprint(alert);
      let status = handledMap[hash];
      if (!status && (alert.type === "crm" || String(alert.flagType || alert.alertType || "").startsWith("crm"))) {
        const recomputed = buildAlertFingerprint(alert);
        if (recomputed && recomputed !== hash) {
          status = handledMap[recomputed];
        }
      }
      if (!status) return true;
      return status === "cached";
    });

    const filteredProactive = (data.proactiveAlerts || []).filter(alert => {
      if (isClientExcluded(alert.clientName)) return false;
      const hash = alert.fingerprintHash || createHash("sha256").update(alert.alertKey || "").digest("hex").substring(0, 16);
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

    if (sessionUser && !sessionUser.isAdmin) {
      const assignedList = Array.isArray(sessionUser.assignedClients) ? sessionUser.assignedClients : [];
      const allowSalaries = canViewSalariesAndDividends(sessionUser);
      const isAllowedAlert = a => {
        const aType = a.alertType || a.flagType || a.type;
        if (!allowSalaries && (aType === "salary_forecast_in_actual_month" || aType === "unlinked_commission_payee" || aType === "commission_payable_on_payment" || (aType === "stale_cash_recon_carryover" && (a.isSensitiveCategory || a.metadata?.isSensitiveCategory || ["salaries_adjustment", "dividends_adjustment"].includes(a.metadata?.targetRowKey))))) return false;
        return assignedList.some(assigned => matchesClientName(assigned, a.clientName)) &&
          !ADMIN_ONLY_ALERT_TYPES.has(aType);
      };
      scopedAlerts = filteredAlerts.filter(isAllowedAlert);
      scopedProactive = filteredProactive.filter(isAllowedAlert);
      scopedNoAction = filteredNoAction.filter(isAllowedAlert);
    }

    if (scopedAlerts.length < data.alerts.length || scopedProactive.length < (data.proactiveAlerts || []).length || scopedNoAction.length < (data.noActionAlerts || []).length) {
      console.log(`  Filtered alerts from precomputed data`);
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

    for (const alert of scopedAlerts) {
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

    for (const alert of scopedNoAction) {
      if (alert.flagType && FLAG_NAMES[alert.flagType]) {
        alert.flagName = FLAG_NAMES[alert.flagType];
      }
      const key = alert.clientName;
      const flagKey = alert.flagType;
      if (key && flagKey) {
        if (!alertCountsByClientAndFlag[key]) alertCountsByClientAndFlag[key] = {};
        alertCountsByClientAndFlag[key][flagKey] = (alertCountsByClientAndFlag[key][flagKey] || 0) + 1;
      }
    }

    let clientsSource = (data.clientsWithFlags || []).filter(c => !isClientExcluded(c.clientName));
    if (sessionUser && !sessionUser.isAdmin && sessionUser.assignedClients !== "*") {
      const assignedList = Array.isArray(sessionUser.assignedClients) ? sessionUser.assignedClients : [];
      clientsSource = clientsSource.filter(c =>
        assignedList.some(assigned => matchesClientName(assigned, c.clientName))
      );
    }

    if (clientsSource.some(c => !c.clientSheetId || !c.masterSheetId)) {
      const acId = extractSheetIdFromUrl(automationCommanderSheetId) || automationCommanderSheetId || getCanonicalAcSheetId();
      const activeSheets = sheets || (await getSheetsClient().catch(() => null));
      const { clientRows = [] } = await readAutoUpdatesClientRows_(activeSheets, acId).catch(() => ({ clientRows: [] }));
      const metaByLower = new Map();
      for (const cr of clientRows) {
        const k = String(cr.clientName || "").trim().toLowerCase();
        if (k) metaByLower.set(k, cr);
      }
      clientsSource = clientsSource.map(c => {
        if (c.clientSheetId && c.masterSheetId) return c;
        const live = metaByLower.get(String(c.clientName || "").trim().toLowerCase());
        if (!live) return c;
        return {
          ...c,
          clientSheetId: c.clientSheetId || live.clientSheetId || "",
          masterSheetId: c.masterSheetId || live.masterSheetId || "",
        };
      });
    }

    const tCm = 0;

    const clientUuidByLower = new Map();
    if (await isSupabaseControlPlaneActive().catch(() => false)) {
      const sb = getSupabaseAdmin();
      if (sb) {
        const { data: sbClients, error: sbClientsErr } = await fetchAllPagedRows(() =>
          sb.from("clients").select("id, client_name").order("id", { ascending: true })
        );
        if (sbClientsErr) {
          console.warn("⚠️ handleGetPrecomputed clients lookup error:", sbClientsErr.message);
        }
        for (const row of sbClients || []) {
          const lower = String(row?.client_name || "").trim().toLowerCase();
          if (lower && row?.id) clientUuidByLower.set(lower, row.id);
        }
      }
    }

    const enrichAlertPulseClientId = (a) => {
      if (!a || typeof a !== "object") return a;
      const lower = String(a.clientName || "").trim().toLowerCase();
      const uuid = a.pulseClientId || clientUuidByLower.get(lower) || null;
      return uuid ? { ...a, pulseClientId: uuid } : a;
    };
    scopedAlerts = scopedAlerts.map(enrichAlertPulseClientId);
    scopedAlerts = await hydrateExpenseAlertSourceTypes_(scopedAlerts);
    scopedProactive = await hydrateRevenueMismatchPlaceholderInfo_(scopedProactive);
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

    let aggregatedNoActionResults = {};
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

    const sessionId = randomUUID();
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
    const systemHealth = isAdminSession ? await getSystemHealthSummary().catch(() => null) : null;
    const totalMs = Date.now() - tStart;

    console.log(`⏱️ [handleGetPrecomputed]: total=${totalMs}ms (redisGet=${tRedis}ms, mem=${tMem}ms, filt=${tFilt}ms, cm=${tCm}ms)`);

    return res.status(200).json({
      success: true,
      available: true,
      sessionId,
      totalAlerts: scopedAlerts.length,
      noActionCount: scopedNoAction.length,
      proactiveAlerts: isAdminSession ? scopedProactive : sanitizeTriageAlertCollectionForNonAdmin_(scopedProactive),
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
      noActionAnalysisResults: isAdminSession
        ? aggregatedNoActionResults
        : sanitizeNoActionResultsMapForNonAdmin_(aggregatedNoActionResults),
      ...(isAdminSession && systemHealth ? { systemHealth } : {}),
      _timing: { totalMs, tRedis, tMem, tFilt, tCm },
    });
  } catch (err) {
    console.error("❌ Error retrieving precomputed data:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
}

// ============================================================================
// LOCAL HELPER FUNCTIONS
// ============================================================================

export function fuzzyClientMatch_(nameA, nameB) {
  if (!nameA || !nameB) return false;
  const clean = s => String(s).toLowerCase().replace(/['"\-.,()/#]/g, " ").replace(/\s+/g, " ").trim();
  const a = clean(nameA);
  const b = clean(nameB);
  if (a === b) return true;
  if (a.includes(b) || b.includes(a)) return true;

  const NOISE = new Set(["ltd", "limited", "plc", "inc", "llc", "llp", "the", "and", "&", "group", "co", "corp", "corporation"]);
  const wordsA = a.split(" ").filter(w => w.length > 1 && !NOISE.has(w));
  const wordsB = b.split(" ").filter(w => w.length > 1 && !NOISE.has(w));

  if (wordsA.length === 0 || wordsB.length === 0) return false;
  return wordsA.some(w => wordsB.includes(w)) || wordsB.some(w => wordsA.includes(w));
}

export function parseSheetOrJsDate_(val) {
  if (!val) return null;
  if (val instanceof Date) return isNaN(val.getTime()) ? null : val;
  const s = String(val).trim();

  const m = s.match(/^(\d{1,2})-([A-Za-z]{3})-(\d{2,4})$/);
  if (m) {
    const months = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
    const mIdx = months[m[2].toLowerCase()];
    if (mIdx === undefined) return null;
    const yr = m[3].length === 2 ? 2000 + parseInt(m[3], 10) : parseInt(m[3], 10);
    return new Date(yr, mIdx, parseInt(m[1], 10));
  }

  const d = new Date(s);
  return isNaN(d.getTime()) ? null : d;
}

export function monthsWithinTolerance_(date1, date2, toleranceMonths) {
  if (!date1 || !date2) return false;
  const m1 = date1.getFullYear() * 12 + date1.getMonth();
  const m2 = date2.getFullYear() * 12 + date2.getMonth();
  return Math.abs(m1 - m2) <= Math.max(0, toleranceMonths);
}

export function hasPipelineCheckedFlag_(dataSnapshot) {
  if (!dataSnapshot) return false;
  try {
    const snap = typeof dataSnapshot === "string" ? JSON.parse(dataSnapshot) : dataSnapshot;
    return snap?._pipelineChecked === true;
  } catch (_) {
    return false;
  }
}

export function withPipelineCheckedSnapshot_(dataSnapshot) {
  try {
    const snap = dataSnapshot ? (typeof dataSnapshot === "string" ? JSON.parse(dataSnapshot) : { ...dataSnapshot }) : {};
    if (snap && typeof snap === "object") {
      snap._pipelineChecked = true;
      return JSON.stringify(snap);
    }
  } catch (_) { }
  return JSON.stringify({ _pipelineChecked: true });
}

export function isMissingItemAlertForPipelineCheck_(row) {
  const at = String(row?.alertType || "");
  const isInv = at === "invoiceDashboardDiscr" || at === "invoice";
  const isExp = at === "contractorsDashboardDiscr" || at === "passThroughDashboardDiscr" || at === "expenseDashboardDiscr" || at === "expense";
  if (!isInv && !isExp) return false;
  try {
    const snap = JSON.parse(row?.dataSnapshot || "{}");
    return String(snap?.data?.flags?.[0] || "").trim() === "1";
  } catch (_) {
    return false;
  }
}

export function hasPipelineOrEmptyMissingOptions_(parsedOptions) {
  if (!Array.isArray(parsedOptions)) return true;
  if (parsedOptions.length === 0) return true;
  return parsedOptions.some(opt => opt && (opt.matchType === "pipeline_info" || opt.isPipelineInfo));
}

function trimPipelineActiveRows_(pipelineData) {
  if (!Array.isArray(pipelineData) || pipelineData.length <= 1) return [];
  const colsToCheck = [
    0, 1, 2, 3, 4, 5, 6, 32, 33, 34, 35, 36, 37, 38, 39,
    41, 42, 43, 44, 45, 48, 49, 50, 51, 52, 55, 56, 57, 58, 59,
    75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89, 90, 91, 92, 93, 94, 95,
    107,
  ];
  let lastRow = 0;
  for (let r = pipelineData.length - 1; r > 0; r--) {
    const rowData = pipelineData[r] || [];
    if (colsToCheck.some(col => rowData[col])) {
      lastRow = r;
      break;
    }
  }
  return pipelineData.slice(0, lastRow + 1);
}

function parsePipelineRankDate_(d) {
  if (!d) return null;
  const MONTHS_MAP = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
  const m = String(d).match(/^(\d{1,2})-([A-Za-z]{3})-(\d{2,4})$/);
  if (!m) return null;
  const mIdx = MONTHS_MAP[m[2].toLowerCase()];
  if (mIdx === undefined) return null;
  const yr = m[3].length === 2 ? 2000 + parseInt(m[3], 10) : parseInt(m[3], 10);
  return new Date(yr, mIdx, parseInt(m[1], 10)).getTime();
}

function formatGbpAmount_(val) {
  return formatSignedGbp(val, { useCommas: true });
}

export function findPipelineInvoiceInfoMatches_({
  pipelineData,
  effectiveInvClient,
  effectiveInvJob,
  invoiceAmtForMatch,
  invSentDateParsed,
  amtToleranceFn,
  dateWithinTolerance,
  normInvWords,
  invClientWords,
  invJobWords,
  retainerDurationMode = "Raw date rounding",
  isCreditNote = false,
}) {
  const activePipeData = trimPipelineActiveRows_(pipelineData);
  if (activePipeData.length <= 1) return [];

  const INV_SLOT_DEFS = [
    { amtIdx: 41, refIdx: 42, sentIdx: 43, slotNum: 1 },
    { amtIdx: 48, refIdx: 49, sentIdx: 50, slotNum: 2 },
    { amtIdx: 55, refIdx: 56, sentIdx: 57, slotNum: 3 },
  ];

  const pipeCandidateJobs = [];
  let cji = 1;
  while (cji < activePipeData.length) {
    const row = activePipeData[cji] || [];
    const client = String(row[0] || "").trim();
    const jobName = String(row[1] || "").trim();
    const code = String(row[2] || "").trim();
    const revRaw = String(row[32] || "").trim();
    const directCostsRaw = String(row[33] || "").trim();
    const vatYesNo = String(row[34] || "").trim();
    const projType = String(row[35] || "").trim();
    const startDate = String(row[37] || "").trim();
    const endDate = String(row[38] || "").trim();
    const likelihood = String(row[39] || "").trim();
    const copiedToConf = String(row[107] || "").trim();

    if ((!client && !jobName) || client.toLowerCase() === "client") {
      cji++;
      continue;
    }

    const parentIdx = cji;
    const isRetainer = projType.toLowerCase().includes("retainer");
    const jobRows = [{ row, sheetRow: cji + 1, isParent: true }];

    let cjNext = cji + 1;
    while (cjNext < activePipeData.length) {
      const nextRow = activePipeData[cjNext] || [];
      const nc = String(nextRow[0] || "").trim();
      const nj = String(nextRow[1] || "").trim();
      const nRev = String(nextRow[32] || "").trim();
      const nCode = String(nextRow[2] || "").trim();
      const nStart = String(nextRow[37] || "").trim();
      const nType = String(nextRow[35] || "").trim();

      const isExplicitChild = (nc.toLowerCase() === client.toLowerCase() && nj.toLowerCase() === jobName.toLowerCase()) && !nRev && !nCode && !nStart && !nType;
      const isInheritedChild = (!nc && !nj) && nextRow.some(cell => String(cell || "").trim() !== "");
      if (isExplicitChild || isInheritedChild) {
        jobRows.push({ row: nextRow, sheetRow: cjNext + 1, isParent: false });
        cjNext++;
      } else {
        break;
      }
    }
    cji = cjNext;

    if (isPipelineJobSuppressed(likelihood, copiedToConf)) {
      continue;
    }

    let totalRealInvoiced = 0;
    let totalPlaceholderAmts = 0;
    const nonRealSlots = [];

    for (const { row: jr, sheetRow: rNum } of jobRows) {
      for (const sd of INV_SLOT_DEFS) {
        const ref = String(jr[sd.refIdx] || "").trim();
        const rawAmt = jr[sd.amtIdx];
        const slotDate = String(jr[sd.sentIdx] || "").trim();
        const amt = (rawAmt !== undefined && rawAmt !== "") ? (parseFloat(String(rawAmt).replace(/[£$€,\s]/g, "")) || 0) : 0;
        const isAuto = isAutoInvoicePlaceholderRef_(ref);
        const isManualPlaceholder = !ref && amt > 0;
        const isManual = isPlaceholderInvoice(ref);
        const isDraft = isDraftInvoice(ref, jr[sd.amtIdx + 4]);
        const isReal = !!(ref && !isManual && !isAuto && !isDraft);
        const isEmpty = !ref && amt === 0;

        if (isReal) {
          totalRealInvoiced += amt;
        } else {
          totalPlaceholderAmts += amt;
        }

        if (!isReal) {
          nonRealSlots.push({
            sheetRow: rNum,
            slotNum: sd.slotNum,
            amt,
            ref,
            slotDate,
            isAuto,
            isManualPlaceholder,
            isManual,
            isEmpty,
          });
        }
      }
    }

    const revParsed = parseFloat(revRaw.replace(/[£$€,\s]/g, "")) || 0;
    let jobRevenue = revParsed;
    if (isRetainer) {
      let contractMonths = jobRows.length;
      if (startDate && endDate && !isNoEndDateSentinel(endDate)) {
        const sDate = parseSheetOrJsDate_(startDate);
        const eDate = parseSheetOrJsDate_(endDate);
        if (sDate && eDate && eDate >= sDate) {
          contractMonths = computeInclusiveRetainerMonths(sDate, eDate, retainerDurationMode);
        }
      }
      jobRevenue = revParsed > 0 ? revParsed * contractMonths : 0;
    }
    const effectiveBillable = (jobRevenue === 0 && (totalRealInvoiced + totalPlaceholderAmts) > 0)
      ? (totalRealInvoiced + totalPlaceholderAmts)
      : jobRevenue;
    const uninvoicedRevenue = effectiveBillable - totalRealInvoiced;

    if ((uninvoicedRevenue <= 0.01 && !(isRetainer && nonRealSlots.length > 0)) || nonRealSlots.length === 0) {
      continue;
    }

    const prioritisedAvailSlot =
      nonRealSlots.find(s => s.isManualPlaceholder && amtToleranceFn(s.amt)) ||
      nonRealSlots.find(s => s.isAuto) ||
      nonRealSlots.find(s => s.isManualPlaceholder) ||
      nonRealSlots.find(s => s.isEmpty) ||
      nonRealSlots[0];

    pipeCandidateJobs.push({
      parentRowNum: parentIdx + 1,
      client,
      jobName,
      projectCode: code,
      revenue: revRaw || String(jobRevenue),
      revenueNum: effectiveBillable,
      totalRealInvoiced,
      uninvoicedRevenue,
      directCosts: directCostsRaw,
      vatYesNo,
      projectRetainer: projType,
      startDate,
      endDate,
      likelihood,
      nonRealSlots,
      firstAvailSlot: prioritisedAvailSlot,
    });
  }

  const pipeMatches = [];
  const seenKeys = new Set();

  for (const job of pipeCandidateJobs) {
    const jClientWords = normInvWords(job.client);
    const jJobWords = normInvWords(job.jobName);

    const isExactClient = !!(effectiveInvClient && job.client.toLowerCase() === effectiveInvClient.toLowerCase());
    const isPartialClient = !isExactClient && (
      fuzzyClientMatch_(effectiveInvClient, job.client) ||
      (invClientWords.length > 0 && invClientWords.some(w => jClientWords.includes(w)))
    );
    const hasClientMatch = isExactClient || isPartialClient;
    const isJobNameMatch = invJobWords.length > 0 && invJobWords.some(w => jJobWords.includes(w));
    const hasNameOverlap = hasClientMatch || isJobNameMatch;
    const clientRank = isExactClient ? 3 : (isPartialClient ? 2 : (isJobNameMatch ? 1 : 0));

    let matchingSlot =
      job.nonRealSlots.find(s => s.isManualPlaceholder && amtToleranceFn(s.amt)) ||
      job.nonRealSlots.find(s => s.amt > 0 && amtToleranceFn(s.amt)) ||
      null;
    let isJobTotalMatch = false;

    if (!matchingSlot) {
      const manualSlots = job.nonRealSlots.filter(s => s.isManual && s.amt > 0);
      if (manualSlots.length > 1) {
        const totalManual = manualSlots.reduce((s, sl) => s + sl.amt, 0);
        if (amtToleranceFn(totalManual)) {
          matchingSlot = job.firstAvailSlot;
          isJobTotalMatch = true;
        }
      }
    }

    const isAmountMatch = !!matchingSlot;
    let signalType = null;
    let targetSlot = null;

    if (isAmountMatch && hasNameOverlap) {
      signalType = "Signal A";
      targetSlot = matchingSlot;
    } else if (!isAmountMatch && hasClientMatch) {
      signalType = "Signal B";
      targetSlot = job.firstAvailSlot;
    } else if (isAmountMatch && !hasNameOverlap) {
      signalType = "Signal C";
      targetSlot = matchingSlot;
    } else {
      continue;
    }

    const jobKey = `${job.parentRowNum}-${job.client}-${job.jobName}`;
    if (seenKeys.has(jobKey)) continue;
    seenKeys.add(jobKey);

    const newTotal = job.totalRealInvoiced + invoiceAmtForMatch;
    const budgetFits = job.revenueNum === 0 || newTotal <= (job.revenueNum + 0.01);
    const targetDate = targetSlot.slotDate;
    const dateMatch = dateWithinTolerance(targetDate);
    let dateDiffMs = null;
    if (invSentDateParsed && targetDate) {
      const parsedTargetDate = parseSheetOrJsDate_(targetDate);
      if (parsedTargetDate) {
        dateDiffMs = Math.abs(parsedTargetDate.getTime() - invSentDateParsed.getTime());
      }
    }

    const isCn = Boolean(isCreditNote || (Number(invoiceAmtForMatch) || 0) < -0.005);
    const docLabel = isCn ? "credit note" : "invoice";
    const DocLabel = isCn ? "Credit note" : "Invoice";

    let confidence = "Medium";
    let optExplanation = "";
    if (signalType === "Signal A") {
      confidence = dateMatch ? "High" : "Medium";
      optExplanation = isJobTotalMatch
        ? `${DocLabel} amount (${formatGbpAmount_(invoiceAmtForMatch)}) matches total expected invoices on this pipeline job. Move or copy this job to confirmed jobs first if you want to place this ${docLabel} on it.`
        : `${DocLabel} amount ${formatGbpAmount_(invoiceAmtForMatch)} matches expected invoice of ${formatGbpAmount_(targetSlot.amt)} on this pipeline job. Move or copy this job to confirmed jobs first if you want to place this ${docLabel} on it.`;
    } else if (signalType === "Signal B") {
      confidence = dateMatch ? "Medium" : "Low";
      optExplanation = `Client name matches this pipeline job, which has ${formatGbpAmount_(job.uninvoicedRevenue)} uninvoiced revenue. Move or copy this job to confirmed jobs first if you want to place this ${docLabel} on it.`;
    } else {
      confidence = "Low";
      optExplanation = `${DocLabel} amount ${formatGbpAmount_(invoiceAmtForMatch)} matches expected invoice of ${formatGbpAmount_(targetSlot.amt)} on this pipeline job (under client "${job.client}"). Move or copy this job to confirmed jobs first if you want to place this ${docLabel} on it.`;
    }

    const label = job.jobName ? `${job.client} - ${job.jobName}` : job.client;
    pipeMatches.push({
      title: `Potential pipeline match: ${label}`,
      matchType: "pipeline_info",
      isPipelineInfo: true,
      tabName: "Pipeline",
      jobRow: job.parentRowNum,
      jobName: job.jobName,
      jobRevenue: job.revenue,
      likelihood: job.likelihood,
      targetRowNum: targetSlot.sheetRow,
      targetSlotType: "invoice",
      targetSlotNum: targetSlot.slotNum,
      explanation: optExplanation,
      jobDetails: {
        clientName: job.client,
        jobName: job.jobName,
        projectCode: job.projectCode,
        revenue: job.revenue,
        directCosts: job.directCosts || "£0",
        projectRetainer: job.projectRetainer,
        startDate: job.startDate,
        endDate: job.endDate,
        likelihood: job.likelihood,
        tabName: "Pipeline",
        rowNum: job.parentRowNum,
      },
      matchAnalysis: {
        matchConfidence: confidence,
        reasonForChoice: optExplanation,
        discrepancies: "Job is currently in pipeline (not confirmed)",
      },
      _clientRank: clientRank,
      _rankStartDate: job.startDate || "",
      _rankBudgetFits: budgetFits,
      _rankDateMatch: dateMatch === true,
      _dateDiffMs: dateDiffMs,
    });
  }

  pipeMatches.sort((a, b) => {
    if (a._clientRank !== b._clientRank) return b._clientRank - a._clientRank;
    if (a._rankBudgetFits !== b._rankBudgetFits) return a._rankBudgetFits ? -1 : 1;
    if (a._rankDateMatch !== b._rankDateMatch) return a._rankDateMatch ? -1 : 1;
    if (a._dateDiffMs !== null && b._dateDiffMs !== null && a._dateDiffMs !== b._dateDiffMs) {
      return a._dateDiffMs - b._dateDiffMs;
    }
    const da = parsePipelineRankDate_(a._rankStartDate);
    const db = parsePipelineRankDate_(b._rankStartDate);
    if (da !== null && db !== null && da !== db) return db - da;
    if (da !== null && db === null) return -1;
    if (da === null && db !== null) return 1;
    return (a.jobRow || 0) - (b.jobRow || 0);
  });

  return pipeMatches.slice(0, 2).map((o, i) => {
    const { _clientRank, _rankStartDate, _rankBudgetFits, _rankDateMatch, _dateDiffMs, ...clean } = o;
    return { ...clean, optionId: i + 1 };
  });
}

export function findPipelineExpenseInfoMatches_({
  pipelineData,
  expenseDescription,
  expenseAmount,
  expAmtTolFn,
  dateWithinToleranceExp,
  normExpWords,
  expDescWords,
  expBracketMatch,
  expBracketWords,
}) {
  const activePipeData = trimPipelineActiveRows_(pipelineData);
  if (activePipeData.length <= 1) return [];

  const slotColDefs = [
    { d: 75, a: 76, dt: 78, s: 80, id: 81 },
    { d: 82, a: 83, dt: 85, s: 87, id: 88 },
    { d: 89, a: 90, dt: 92, s: 94, id: 95 },
  ];

  const pipeCandidateJobs = [];
  let ci = 1;
  while (ci < activePipeData.length) {
    const row = activePipeData[ci] || [];
    const parentClient = String(row[0] || "").trim();
    const parentJob = String(row[1] || "").trim();
    if (parentClient.toLowerCase() === "client") {
      ci++;
      continue;
    }
    const budgetRaw = String(row[33] || "").replace(/[£$€,\s]/g, "");
    const budget = parseFloat(budgetRaw) || 0;

    if (budget > 0) {
      const parentIdx = ci;
      const projType = String(row[35] || "").trim();
      const likelihood = String(row[39] || "").trim();
      const copiedToConf = String(row[107] || "").trim();
      const isRetainer = projType.toLowerCase().includes("retainer");

      const jobRows = [{ row, sheetRow: ci + 1, isParent: true }];
      let cj = ci + 1;
      while (cj < activePipeData.length) {
        const next = activePipeData[cj] || [];
        const nc = String(next[0] || "").trim();
        const nj = String(next[1] || "").trim();
        const nb = String(next[33] || "").replace(/[£$€,\s]/g, "");
        if (nc === parentClient && nj === parentJob && !next[32] && !parseFloat(nb) && !next[37]) {
          jobRows.push({ row: next, sheetRow: cj + 1, isParent: false });
          cj++;
        } else {
          break;
        }
      }
      ci = cj;

      if (isPipelineJobSuppressed(likelihood, copiedToConf)) {
        continue;
      }

      if (isRetainer) {
        const parentMonthlyRevenue = parseFloat(String(row[32] || "0").replace(/[£$€,\s]/g, "")) || 0;
        const parentMonthlyBudget = budget;
        for (const { row: cr, sheetRow: childSheetRow } of jobRows.filter(r => !r.isParent)) {
          const childInvoiceAmt = parseFloat(String(cr[41] || "0").replace(/[£$€,\s]/g, "")) || 0;
          let periodMultiplier = 1;
          if (parentMonthlyRevenue > 0 && childInvoiceAmt > 0) {
            periodMultiplier = Math.max(1, Math.round(childInvoiceAmt / parentMonthlyRevenue));
          }
          const childBudget = parentMonthlyBudget * periodMultiplier;
          let childAllocated = 0;
          const childSlots = [];
          for (let s = 0; s < slotColDefs.length; s++) {
            const { d, a, dt, id } = slotColDefs[s];
            const descr = String(cr[d] || "").trim();
            const amt = cr[a] !== undefined ? cr[a] : "";
            const date = cr[dt] || "";
            const appId = String(cr[id] || "").trim();
            if (!descr && !appId && !amt) {
              childSlots.push({ empty: true, isAutoPlaceholder: false, isManualPlaceholder: false, isAllocated: false, amtNum: 0, date, sheetRow: childSheetRow, slotNum: s + 1 });
              continue;
            }
            const amtNum = parseFloat(String(amt).replace(/[£$€,]/g, "")) || 0;
            const isAutoPlaceholder = isAutoExpensePlaceholderId_(appId) || (!appId && /^placeholder/i.test(descr));
            const isManualPlaceholder = !appId && !isAutoPlaceholder && amtNum > 0;
            const isAllocated = !!(appId && !isAutoPlaceholder && !isPlaceholderExpense(appId));
            if (isAllocated) childAllocated += amtNum;
            childSlots.push({ descr, amt, amtNum, date, appId, isAllocated, isAutoPlaceholder, isManualPlaceholder, empty: false, sheetRow: childSheetRow, slotNum: s + 1 });
          }
          const remainingBudget = childBudget - childAllocated;
          if (remainingBudget <= 0.01) continue;
          pipeCandidateJobs.push({
            parentRow: parentIdx + 1, parentClient, parentJob,
            projectCode: row[2] || "",
            revenue: row[32] !== undefined ? row[32] : "",
            projType, startDate: row[37] || "", endDate: row[38] || "", likelihood,
            budget: childBudget, totalBudget: childBudget,
            slots: childSlots,
          });
        }
      } else {
        let totalAllocated = 0;
        const slots = [];
        for (const { row: r, sheetRow } of jobRows) {
          for (let s = 0; s < slotColDefs.length; s++) {
            const { d, a, dt, id } = slotColDefs[s];
            const descr = String(r[d] || "").trim();
            const amt = r[a] !== undefined ? r[a] : "";
            const date = r[dt] || "";
            const appId = String(r[id] || "").trim();
            if (!descr && !appId && !amt) {
              slots.push({ empty: true, isAutoPlaceholder: false, isManualPlaceholder: false, isAllocated: false, amtNum: 0, date, sheetRow, slotNum: s + 1 });
              continue;
            }
            const amtNum = parseFloat(String(amt).replace(/[£$€,]/g, "")) || 0;
            const isAutoPlaceholder = isAutoExpensePlaceholderId_(appId) || (!appId && /^placeholder/i.test(descr));
            const isManualPlaceholder = !appId && !isAutoPlaceholder && amtNum > 0;
            const isAllocated = !!(appId && !isAutoPlaceholder && !isPlaceholderExpense(appId));
            if (isAllocated) totalAllocated += amtNum;
            slots.push({ descr, amt, amtNum, date, appId, isAllocated, isAutoPlaceholder, isManualPlaceholder, empty: false, sheetRow, slotNum: s + 1 });
          }
        }
        const remainingBudget = budget - totalAllocated;
        if (remainingBudget > 0.01) {
          pipeCandidateJobs.push({
            parentRow: parentIdx + 1, parentClient, parentJob,
            projectCode: row[2] || "",
            revenue: row[32] !== undefined ? row[32] : "",
            projType, startDate: row[37] || "", endDate: row[38] || "", likelihood,
            budget, totalBudget: budget,
            slots,
          });
        }
      }
    } else {
      ci++;
    }
  }

  const pipeMatches = [];
  const d1 = String(expenseDescription || "").toLowerCase();
  for (const job of pipeCandidateJobs) {
    const jobWords = normExpWords(job.parentJob);
    const clientWords = normExpWords(job.parentClient);
    const jobOverlap = expDescWords.some(w => jobWords.includes(w));
    const clientOverlap = (expBracketWords.length > 0 &&
      (expBracketWords.some(w => clientWords.includes(w)) || clientWords.some(w => expBracketWords.includes(w)))) ||
      (clientWords.length > 0 && expDescWords.some(w => clientWords.includes(w)));
    const manualSupplierSlot = job.slots.find(s =>
      s.isManualPlaceholder && s.descr && normExpWords(s.descr).some(w => expDescWords.includes(w))
    );
    const exactPlaceholderSlot = job.slots.find(s => {
      if (s.empty || s.isAllocated || !expAmtTolFn(s.amtNum)) return false;
      if (s.isManualPlaceholder && s.descr && !/^placeholder/i.test(s.descr)) {
        const d2 = String(s.descr || "").toLowerCase();
        return d1.includes(d2) || d2.includes(d1);
      }
      return false;
    });
    if (!jobOverlap && !clientOverlap && !manualSupplierSlot && !exactPlaceholderSlot) continue;

    const availSlot =
      exactPlaceholderSlot ||
      job.slots.find(s => s.isManualPlaceholder && expAmtTolFn(s.amtNum)) ||
      job.slots.find(s => s.isAutoPlaceholder) ||
      job.slots.find(s => s.isManualPlaceholder) ||
      job.slots.find(s => s.empty) ||
      job.slots.find(s => !s.isAllocated);
    if (!availSlot) continue;

    const realAllocated = job.slots.filter(s => !s.empty && s.isAllocated).reduce((sum, s) => sum + s.amtNum, 0);
    const newTotal = realAllocated + expenseAmount;
    const budgetNum = parseFloat(String(job.totalBudget || "0").replace(/[£$€,]/g, "")) || 0;
    const budgetFits = budgetNum === 0 || newTotal <= budgetNum;
    const bracketText = expBracketMatch ? expBracketMatch[1].trim().toLowerCase() : "";
    const isExactClient = !!bracketText && bracketText === String(job.parentClient || "").trim().toLowerCase();
    const dateMatch = dateWithinToleranceExp(availSlot.date, job.startDate, job.endDate, availSlot.isAutoPlaceholder);
    const isAmtMatch = !availSlot.empty && expAmtTolFn(availSlot.amtNum);
    pipeMatches.push({ job, availSlot, budgetFits, isExactClient, clientOverlap, dateMatch, isAmtMatch, isExactPlaceholder: Boolean(exactPlaceholderSlot) });
  }

  pipeMatches.sort((a, b) => {
    if (a.isExactPlaceholder !== b.isExactPlaceholder) return a.isExactPlaceholder ? -1 : 1;
    if (a.budgetFits !== b.budgetFits) return a.budgetFits ? -1 : 1;
    if (a.isExactClient !== b.isExactClient) return a.isExactClient ? -1 : 1;
    if (a.clientOverlap !== b.clientOverlap) return a.clientOverlap ? -1 : 1;
    const aDateMatch = a.dateMatch === true;
    const bDateMatch = b.dateMatch === true;
    if (aDateMatch !== bDateMatch) return aDateMatch ? -1 : 1;
    const da = parsePipelineRankDate_(a.job.startDate);
    const db = parsePipelineRankDate_(b.job.startDate);
    if (da === null && db === null) return 0;
    if (da === null) return 1;
    if (db === null) return -1;
    return db - da;
  });

  return pipeMatches.slice(0, 2).map((jm, i) => {
    const { job, availSlot, dateMatch, isAmtMatch } = jm;
    const jobClientLabel = job.parentClient ? `${job.parentClient} - ${job.parentJob}` : job.parentJob;
    const parentRow = job.parentRow || availSlot.sheetRow;
    const expExplanation = `${job.parentJob || job.parentClient} in pipeline matches this expense (${isAmtMatch ? `expected cost ${formatGbpAmount_(availSlot.amtNum)} matches ${formatGbpAmount_(expenseAmount)}` : "client/job description overlap"}). Move or copy this job to confirmed jobs first if you want to place this expense on it.`;
    return {
      optionId: i + 1,
      title: `Potential pipeline match: ${jobClientLabel}`,
      matchType: "pipeline_info",
      isPipelineInfo: true,
      tabName: "Pipeline",
      jobRow: parentRow,
      jobName: job.parentJob,
      jobRevenue: job.revenue,
      likelihood: job.likelihood,
      targetRowNum: availSlot.sheetRow,
      targetSlotType: "expense",
      targetSlotNum: availSlot.slotNum,
      explanation: expExplanation,
      jobDetails: {
        clientName: job.parentClient,
        jobName: job.parentJob,
        projectCode: job.projectCode,
        revenue: String(job.revenue || ""),
        directCosts: String(job.budget || job.totalBudget || "£0"),
        projectRetainer: job.projType,
        startDate: job.startDate,
        endDate: job.endDate,
        likelihood: job.likelihood,
        tabName: "Pipeline",
        rowNum: parentRow,
      },
      matchAnalysis: {
        matchConfidence: (dateMatch || isAmtMatch) ? "High" : "Medium",
        reasonForChoice: expExplanation,
        discrepancies: "Job is currently in pipeline (not confirmed)",
      },
    };
  });
}
