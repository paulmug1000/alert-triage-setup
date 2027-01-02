// Split module from triageEngine.js (triageShared.js)
import { createHash, randomUUID } from "crypto";
import { extractSheetIdFromUrl, withRetry, getSheetsClient } from "./sheetsClient.js";
import { buildAlertFingerprint, readHandledAlertHashes } from "./alertMemory.js";
import { NON_UNIQUE_CRM_EXT_ID_RE } from "./relationalAlertsIdentityService.js";
import { isAutoInvoicePlaceholderRef_, isAutoExpensePlaceholderId_ } from "./workspaces.js";
import { redisClient, ensureRedisConnected } from "./redisClient.js";
import { getSystemHealthSummary } from "./systemHealthWatchdog.js";
import { getCompilerJobColToFieldMap } from "./sheetBridge/sheetBridgeFormulaCompiler.js";
import { colLetterToNum } from "./sheetUtils.js";
import {
  evaluateLearnedSupplierContractorMatch,
  evaluateLearnedExpenseJobMatch,
  evaluateLearnedExpenseDestination,
  evaluateLearnedPartyVatDefault,
  extractSupplierStemAndContext,
} from "../utils/matchingLearningEngine.js";
import {
  TRIAGE_SESSION_TTL_SECONDS,
  PRECOMPUTED_KEY,
  PRECOMPUTED_META_KEY,
  PRECOMPUTED_INDEX_KEY,
  PRECOMPUTED_CLIENT_PREFIX,
  PRECOMPUTED_VER_KEY,
  PRECOMPUTED_MAX_AGE_MS,
  PMA_TRIAGE_REFRESH_STATUS_KEY,
  FLAG_NAMES,
  normalizePrecomputedClientSlug,
  getPrecomputedClientShardKey,
  invalidatePrecomputedMemoryCache,
  bumpPrecomputedCacheVersion,
  writePrecomputedMetaKey_,
  readPrecomputedCache,
  writePrecomputedClientShard,
  writePrecomputedCache,
  getTriageRefreshStatus,
  setTriageRefreshStatus,
  isMissingExpenseDiscrepancyAlert,
  getPrecomputedClientsMeta,
  getExcludedClientNamesSet,
  hydrateExpenseAlertSourceTypes_,
  hydrateRevenueMismatchPlaceholderInfo_,
  buildScopedPrecomputedAlertsPayload,
} from "./precomputedAlertsBootstrapService.js";

export {
  TRIAGE_SESSION_TTL_SECONDS,
  PRECOMPUTED_KEY,
  PRECOMPUTED_META_KEY,
  PRECOMPUTED_INDEX_KEY,
  PRECOMPUTED_CLIENT_PREFIX,
  PRECOMPUTED_VER_KEY,
  PRECOMPUTED_MAX_AGE_MS,
  PMA_TRIAGE_REFRESH_STATUS_KEY,
  FLAG_NAMES,
  normalizePrecomputedClientSlug,
  getPrecomputedClientShardKey,
  invalidatePrecomputedMemoryCache,
  bumpPrecomputedCacheVersion,
  writePrecomputedMetaKey_,
  readPrecomputedCache,
  writePrecomputedClientShard,
  writePrecomputedCache,
  getTriageRefreshStatus,
  setTriageRefreshStatus,
  isMissingExpenseDiscrepancyAlert,
  getPrecomputedClientsMeta,
  getExcludedClientNamesSet,
  hydrateExpenseAlertSourceTypes_,
  hydrateRevenueMismatchPlaceholderInfo_,
  buildScopedPrecomputedAlertsPayload,
};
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
  sanitizeNonAdminServerErrorMessage,
  formatSignedGbp,
} from "../utils/helpers.js";
import { resolveLiveSessionUser } from "./authService.js";
import {
  matchesClientName,
  getClientManagerClientMap,
  getCanonicalAcSheetId,
  canViewSalariesAndDividends,
  canAccessPma,
  isReadOnlySession,
} from "./userPermissions.js";
import { toSerialOrNull } from "./utils/sheetPrimitives.js";
import { getSupabaseAdmin, fetchAllPagedRows, isSupabaseControlPlaneActive } from "./supabaseClient.js";
import { isClientRecordInSetupMode } from "./masterSyncEngine.js";
import { resolveSupabaseSheetContext } from "./masterEngineService.js";
import { loadClientAutomationLogGrid } from "./nativeSyncOrchestratorService.js";
import { computeFixedRetainerPeriodRecognitionSnapshot_ } from "../utils/proactiveFinancialImpact.js";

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

export async function syncRefreshedAlertOptionsToRedis_(alert, fingerprintHash, options, pipelineChecked = false) {
  if (!alert || !Array.isArray(options)) return;
  try {
    await ensureRedisConnected(1000).catch(() => false);
    if (!redisClient?.isOpen) return;
    const matchAlert = (a) => {
      if (!a) return false;
      if (fingerprintHash && a.fingerprintHash && a.fingerprintHash === fingerprintHash) return true;
      if (alert.id && a.id && alert.id === a.id) return true;
      const alertRow = Number(alert.rowNumber);
      const aRow = Number(a.rowNumber);
      const rawAlertEntityId = String(alert.jobUuid || alert.entityId || alert.entityMeta?.entityId || alert.entityMeta?.entityKey || "").trim();
      const rawAEntityId = String(a.jobUuid || a.entityId || a.entityMeta?.entityId || a.entityMeta?.entityKey || "").trim();
      const alertEntityId = rawAlertEntityId && !NON_UNIQUE_CRM_EXT_ID_RE.test(rawAlertEntityId) ? rawAlertEntityId : "";
      const aEntityId = rawAEntityId && !NON_UNIQUE_CRM_EXT_ID_RE.test(rawAEntityId) ? rawAEntityId : "";
      const sameRowOrEntity =
        alertRow > 0 && aRow > 0
          ? aRow === alertRow
          : Boolean(alertEntityId && aEntityId && alertEntityId === aEntityId);
      return (
        sameRowOrEntity &&
        a.sheetName === alert.sheetName &&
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

export const AUTOLOG_TYPE_PATTERNS = {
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
  const { automationCommanderSheetId, bustCache, includeSystemHealth } = req.body || {};
  try {
    const sessionUser = req._liveSessionUser || (await resolveLiveSessionUser(req, res));
    if (!sessionUser) {
      return res.status(401).json({ success: false, error: "Unauthorized" });
    }
    if (!canAccessPma(sessionUser) || isReadOnlySession(sessionUser)) {
      return res.status(403).json({ success: false, error: "Forbidden" });
    }
    const isAdminSession = Boolean(
      sessionUser && !sessionUser.isReadOnly && (sessionUser.isAdmin || sessionUser.role === "Admin")
    );
    const wantSystemHealth = Boolean(isAdminSession && includeSystemHealth === true);

    const resolveMissingSheetIdsFn = async (clientsSource, acIdRaw, activeSheetsArg) => {
      const acId = extractSheetIdFromUrl(acIdRaw) || acIdRaw || getCanonicalAcSheetId();
      const activeSheets = activeSheetsArg || (await getSheetsClient().catch(() => null));
      const { clientRows = [] } = await readAutoUpdatesClientRows_(activeSheets, acId).catch(() => ({ clientRows: [] }));
      const metaByLower = new Map();
      for (const cr of clientRows) {
        const k = String(cr.clientName || "").trim().toLowerCase();
        if (k) metaByLower.set(k, cr);
      }
      return clientsSource.map(c => {
        if (c.clientSheetId && c.masterSheetId) return c;
        const live = metaByLower.get(String(c.clientName || "").trim().toLowerCase());
        if (!live) return c;
        return {
          ...c,
          clientSheetId: c.clientSheetId || live.clientSheetId || "",
          masterSheetId: c.masterSheetId || live.masterSheetId || "",
        };
      });
    };

    const payload = await buildScopedPrecomputedAlertsPayload({
      sessionUser,
      automationCommanderSheetId,
      bustCache: Boolean(bustCache),
      sheets,
      persistSession: true,
      hydrateAlerts: true,
      allowSupabaseFallbacks: true,
      // Pass allowFallback = false so we NEVER download the 8.5MB AlertMemory sheet during user page load
      readHandledHashesFn: (acId) => readHandledAlertHashes(sheets, acId, false),
      resolveMissingSheetIdsFn,
    });

    if (!payload.available) {
      console.log(`  No precomputed data found (${payload._timing?.tRedis || 0}ms)`);
      const systemHealth = wantSystemHealth ? await getSystemHealthSummary().catch(() => null) : null;
      return res.status(200).json({
        success: true,
        available: false,
        ...(systemHealth ? { systemHealth } : {}),
      });
    }

    if (payload.isStale) {
      console.log(`  Precomputed data is ${payload.computedMinutesAgo} mins old (serving optimistically, background refresh needed)`);
    }

    const systemHealth = wantSystemHealth ? await getSystemHealthSummary().catch(() => null) : null;
    const t = /** @type {Record<string, any>} */ (payload._timing || {});
    console.log(`⏱️ [handleGetPrecomputed]: total=${t.totalMs || 0}ms (redisGet=${t.tRedis || 0}ms, mem=${t.tMem || 0}ms, filt=${t.tFilt || 0}ms, cm=${t.tCm || 0}ms)`);

    return res.status(200).json({
      ...payload,
      ...(systemHealth ? { systemHealth } : {}),
    });
  } catch (err) {
    console.error("❌ Error retrieving precomputed data:", err);
    const safeUser = req._liveSessionUser || null;
    const isAdminErr = Boolean(safeUser && !safeUser.isReadOnly && (safeUser.isAdmin || safeUser.role === "Admin"));
    return res.status(500).json({
      success: false,
      error: isAdminErr ? err.message : sanitizeNonAdminServerErrorMessage(err?.message, "Failed to load alerts."),
    });
  }
}

// ============================================================================
// LOCAL HELPER FUNCTIONS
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

/**
 * Attaches typed semantic action specs (`option.semanticAction`) to generated
 * triage options while preserving legacy `cellUpdates` / `recommendedActions`.
 */
export async function attachSemanticActionsToOptions_(options, { defaultTabName = "Confirmed", isJobCosting = false, relLoader = null } = {}) {
  if (!Array.isArray(options) || options.length === 0) return options;
  const colToField = getCompilerJobColToFieldMap(Boolean(isJobCosting));
  const getFieldForCol_ = (colIdx0) =>
    colToField instanceof Map ? colToField.get(colIdx0) : colToField?.[colIdx0];
  const invColMap = {
    41: "amount", 42: "invoice_ref", 43: "send_date", 44: "days_to_pay", 45: "status", 46: "of_which_recharged", 47: "cost_month",
    48: "amount", 49: "invoice_ref", 50: "send_date", 51: "days_to_pay", 52: "status", 53: "of_which_recharged", 54: "cost_month",
    55: "amount", 56: "invoice_ref", 57: "send_date", 58: "days_to_pay", 59: "status", 60: "of_which_recharged", 61: "cost_month",
  };
  const expColMap = {
    75: "description", 76: "amount", 77: "vat_applicable", 78: "received_date", 79: "days_to_pay", 80: "status", 81: "external_app_id",
    82: "description", 83: "amount", 84: "vat_applicable", 85: "received_date", 86: "days_to_pay", 87: "status", 88: "external_app_id",
    89: "description", 90: "amount", 91: "vat_applicable", 92: "received_date", 93: "days_to_pay", 94: "status", 95: "external_app_id",
  };

  for (const opt of options) {
    if (!opt || typeof opt !== "object" || opt.semanticAction) continue;
    if (opt.matchType === "ignore" || opt.matchType === "info" || opt.matchType === "pipeline_info") continue;
    const tabName = opt.tabName || defaultTabName;
    if (opt.isCreateNew || opt.matchType === "create_new") {
      opt.semanticAction = {
        kind: "create_job",
        tabName,
        newJobData: opt.newJobData || null,
        cellUpdates: Array.isArray(opt.cellUpdates) ? opt.cellUpdates : [],
      };
      continue;
    }
    if (opt.outgoingsData) {
      opt.semanticAction = {
        kind: opt.isNewVendor ? "create_outgoing_vendor_and_assign" : "assign_outgoing_expense",
        outgoingItemId: opt.outgoingsData.outgoingItemId || opt.outgoingItemUuid || null,
        categoryName: opt.outgoingsData.categoryName || opt.newVendorName || opt.jobName || "",
        periodYm: opt.outgoingsData.expenseMonth || "",
      };
      continue;
    }
    if (tabName === "Outgoings" && (opt.outgoingItemUuid || opt.vatUpdate || opt.cellUpdates?.length)) {
      const fields = {};
      if (opt.vatUpdate?.newValue !== undefined) fields.vatApplicable = opt.vatUpdate.newValue;
      for (const u of opt.cellUpdates || []) {
        const m = String(u?.cell || "").match(/^([A-Z]{1,3})(\d+)$/);
        if (m && m[1] === "B") fields.vatApplicable = u.value;
      }
      opt.semanticAction = {
        kind: "update_outgoing_item",
        outgoingItemId: opt.outgoingItemUuid || null,
        vendorName: opt.jobName || "",
        fields,
      };
      continue;
    }
    if (Array.isArray(opt.cellUpdates) && opt.cellUpdates.length > 0) {
      const jobFields = {};
      const childUpdates = [];
      for (const u of opt.cellUpdates) {
        const m = String(u?.cell || "").match(/^([A-Z]{1,3})(\d+)$/);
        if (!m) continue;
        const colIdx0 = colLetterToNum(m[1]) - 1;
        const rowNum = parseInt(m[2], 10);
        if (invColMap[colIdx0]) {
          const slotIndex = colIdx0 < 48 ? 0 : colIdx0 < 55 ? 1 : 2;
          childUpdates.push({ kind: "invoice", field: invColMap[colIdx0], slotIndex, rowNum, value: u.value });
        } else if (expColMap[colIdx0]) {
          const slotIndex = colIdx0 < 82 ? 0 : colIdx0 < 89 ? 1 : 2;
          childUpdates.push({ kind: "expense", field: expColMap[colIdx0], slotIndex, rowNum, value: u.value });
        } else {
          const fieldName = getFieldForCol_(colIdx0);
          if (fieldName) jobFields[fieldName] = u.value;
        }
      }
      const resolvedJobId =
        opt.jobUuid ||
        (relLoader && opt.jobRow ? await relLoader.getJobUuidForRow(tabName, opt.jobRow).catch(() => null) : null);
      if (resolvedJobId && !opt.jobUuid) opt.jobUuid = resolvedJobId;
      opt.semanticAction = {
        kind: "update_job_and_child",
        tabName,
        jobId: resolvedJobId || null,
        targetSlotType: opt.targetSlotType || null,
        targetSlotNum: opt.targetSlotNum || null,
        jobFields,
        childUpdates,
      };
    }
  }
  return options;
}

export function resolveExpenseLearnedSignals_(learnedBundle, alert, expenseDescription, expenseRef, fallbackVat) {
  // Never read `alert.data.accounting[0]` as supplier on DirComp alerts — col 0 is the expense date!
  const explicitSupplier = String(alert?.summary?.supplier || "").trim();
  const learnedBillObj = {
    supplierName: explicitSupplier,
    description: expenseDescription || "",
    reference: expenseRef || "",
  };
  const vatParty = explicitSupplier || extractSupplierStemAndContext("", expenseDescription || "", expenseRef || "").supplierDisplay || "";
  const learnedExpVat = learnedBundle?.enabled && vatParty
    ? evaluateLearnedPartyVatDefault(learnedBundle, "exp_supplier", vatParty)
    : null;
  const learnedExpDest = learnedBundle?.enabled
    ? evaluateLearnedExpenseDestination(learnedBundle, learnedBillObj)
    : null;
  return {
    learnedBillObj,
    // Preserve actual bill VAT for Confirmed job slots; expose learned default separately for new vendor guesses
    effectiveExpVatDefault: fallbackVat,
    learnedVatApplicable: learnedExpVat?.vatApplicable || "",
    learnedExpDest,
  };
}

export function matchExpenseLearnedVendor_(learnedBundle, learnedBillObj, outgoingItemUuid, vendorName) {
  if (!learnedBundle?.enabled) return null;
  const res = evaluateLearnedSupplierContractorMatch(learnedBundle, learnedBillObj, {
    outgoingItemUuid: outgoingItemUuid || null,
    name: vendorName,
  });
  return res.matched ? res : null;
}

export function matchExpenseLearnedJob_(learnedBundle, learnedBillObj, job) {
  if (!learnedBundle?.enabled || !job) return null;
  const j = /** @type {any} */ (job);
  const res = evaluateLearnedExpenseJobMatch(learnedBundle, learnedBillObj, {
    id: j.jobUuid || null,
    client: j.parentClient,
    jobName: j.parentJob,
    projectCode: j.projectCode,
    retainerSeriesId: j.retainerSeriesId || null,
    unevenSplit: j.unevenSplit || "",
    uneven_split: j.unevenSplit || "",
    job_type: j.projType || "",
    projectRetainer: j.projType || "",
  });
  return res.matched ? res : null;
}

export function parseRankDateExp_(d) {
  if (!d) return null;
  const MONTHS_MAP = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
  const m = String(d).match(/^(\d{1,2})-([A-Za-z]{3})-(\d{2,4})$/);
  if (!m) return null;
  const mIdx = MONTHS_MAP[m[2].toLowerCase()];
  if (mIdx === undefined) return null;
  const yr = m[3].length === 2 ? 2000 + parseInt(m[3], 10) : parseInt(m[3], 10);
  return new Date(yr, mIdx, parseInt(m[1], 10)).getTime();
}
