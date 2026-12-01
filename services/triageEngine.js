import { createHash, randomUUID } from "crypto";
import { waitUntil } from "@vercel/functions";
import { invalidatePmaClientCache } from "./cacheService.js";
import { flushImmediateAndScheduleBackgroundClientRecomputes } from "./masterEngineService.js";
import { extractSheetIdFromUrl, withRetry, getSheetsClient, getSheetId, colIndexToLetter, applySheetFontFormat, sanitizeFormulaInput } from "./sheetsClient.js";
import {
  buildAlertFingerprint, buildAlertFingerprintLegacy, ensureAlertMemoryTab, readAlertMemory, queryAlertMemoryTargeted,
  readHandledAlertHashes, findMemoryRow, appendAlertMemoryRow, updateAlertMemoryRow,
  deleteAlertMemoryRows, purgeOldAlertMemoryRows, compactAlertMemory, updateHandledAlertHash,
  replaceHandledAlertHashesCache, getHandledFingerprintHashes_, findPreviousIgnoreReason,
  normaliseArrayForFingerprint
} from "./alertMemory.js";
import {
  handleFireOutgoingsPull, handleMarkExpenseAssigned, getAllClients,
  resolveLiveInvoiceSlot_, resolveLiveExpenseSlot_,
  runAdjustAndNormalizeJobSlots_, mergeSlotBatchWrites_,
  applySlotNoteAndFormattingRelocations_, resolveFullJobRowGroup_,
  resolveMasterSheetIdForClient_,
  fetchInvoiceDetailsForClient,
  isAutoInvoicePlaceholderRef_, isAutoExpensePlaceholderId_,
  cleanNoteBlockField_, buildUpdatedCosNote_, sanitizeOutgNotesVal_,
} from "./workspaces.js";
import { provisionRetainerScheduleInBackground } from "./retainers.js";
import { applyAlertRemovalToTriageData, prunePrecomputedInBackground_, scheduleWaitUntil_ } from "./alertState.js";
import {
  checkRetainerInvoices_, checkCRMWipe_, checkCrmSyncBlocked_, checkRevenueMismatch_, checkDirectCostsMismatch_,
  checkPipelineConfirmedOverlap_, checkRetainerShrinkBlocked_, checkUninvoicedNewJobs_,
  checkUninvoicedRevenue_, checkDeletedInvoices_, checkJobStructureErrors_,
  checkDeletedExpenses_, checkUnreceivedExpenses_, checkAutoLogErrors_, checkAutoLogInfiniteLoops_,
  checkStaleUnreconGapExpenses_, checkRetroactiveOutgoingsChanges_, checkQuarantinedPLCategories_,
  checkPartPaidBalances_, checkSalaryForecastInActualMonth_, checkExternalSheetSyncErrors_, isAutoLogTimestampNewer_
} from "./proactiveChecks.js";
import {
  checkAllGASLocks, setCRMMode, getToleranceValues,
  getCRMMatchingMode, fetchJobRowsForDisplay,
  buildInvFromAppMetaMap, lookupInvFromAppMeta,
  matchInvoiceRowByNumberAndRule, normalizeAccountingInvoiceDbRow
} from "./sharedHelpers.js";
import { redisClient, ensureRedisConnected } from "./redisClient.js";
import { anthropic } from "./claudeClient.js";
import { logPmaActivity } from "./pmaLogger.js";
import { logPrecomputeRun, logFlagSweepRun, logBuildOptionsRun } from "./systemLogs.js";
import { getSystemHealthSummary, recordSweepRunTelemetry } from "./systemHealthWatchdog.js";
import { isPlaceholderInvoice, isDraftInvoice, isPlaceholderExpense, parseYearMonth, parseStaleExpenseDetail, isPipelineJobSuppressed, toSheetDateFormat, hasActiveCrmIntegration, ADMIN_ONLY_ALERT_TYPES, isNoEndDateSentinel, isJobCostingStyle, getJobCostingRowFormulasMap, buildJobRowClearAndRestorePlan, resolveCanonicalOAuthHost, parseVariableRetainerTag, isVariableRetainerRow, isFixedScheduleRetainer, sanitizeSpreadsheetTerms, computeInclusiveRetainerMonths } from "../utils/helpers.js";
import { getSessionUser, safeCompareSecret } from "./authService.js";
import { matchesClientName, getClientManagerClientMap, isUserAuthorizedForClient, verifyUserAuthorizedForSheet, getCanonicalAcSheetId, canViewSalariesAndDividends } from "./userPermissions.js";
import { toSerialOrNull, edateSerial } from "./gasRuntime/masterFormulaEngine.js";
import { formatCellForDisplay } from "./gasRuntime/sheetValueUtils.js";
import { getSupabaseAdmin, isSupabaseControlPlaneActive, shouldDualWriteLegacyControlPlaneSheets } from "./supabaseClient.js";
import { resolveSupabaseSheetContext, isVirtualSupabaseSheetId } from "./masterEngineService.js";
import { runNativeMasterSync, ensureFreshMasterComparisons, isClientRecordInSetupMode } from "./masterSyncEngine.js";
import { logClaudeUsage_ } from "./systemConfig.js";
export { logClaudeUsage_ };
import { loadRelationalDiscrepancies } from "./relationalComparisonEngine.js";
import {
  preloadClientRelationalProactiveBundle,
  isInvoicePlaceholderActiveFromBundle,
  isExpensePlaceholderActiveFromBundle,
  runRelationalProactiveChecksForClient,
} from "./relationalProactiveService.js";
import { deleteJobDirect, checkOutgoingsCellDirect, writeOutgoingsExpenseDirect } from "./relationalWorkspaceService.js";
import {
  deleteExtraJobAndAdjustInvoiceDirect,
  createTriageJobDirect,
  applyTriageCellUpdatesDirect,
  formulaAddsCellRef_,
  applyFormulaPreservingUpdates_,
} from "./relationalTriageService.js";
export { formulaAddsCellRef_, applyFormulaPreservingUpdates_ };

function hasNonZeroMoney_(val) {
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
export const PRECOMPUTED_MAX_AGE_MS = 24 * 60 * 60 * 1000; // 24 hours 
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
    return { status: "idle" };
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

async function syncRefreshedAlertOptionsToRedis_(alert, fingerprintHash, options, pipelineChecked = false) {
  if (!alert || !Array.isArray(options)) return;
  try {
    if (!redisClient?.isOpen) await redisClient.connect();
    const preRaw = await redisClient.get(PRECOMPUTED_KEY);
    if (!preRaw) return;
    const pre = JSON.parse(preRaw);
    let updated = false;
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

function isAllowedInternalChainHost_(hostname) {
  const host = String(hostname || "").toLowerCase();
  if (!host) return false;
  if (host === "app.pulsedashboard.co.uk" || host === "pulsedashboard.co.uk" || host === "pma.pulsedashboard.co.uk") {
    return true;
  }
  const prodHost = String(process.env.VERCEL_PROJECT_PRODUCTION_URL || "").trim().toLowerCase().replace(/^https?:\/\//, "").split("/")[0];
  if (prodHost && host === prodHost) return true;
  if (process.env.VERCEL_ENV === "preview" && process.env.VERCEL_URL) {
    const prevHost = String(process.env.VERCEL_URL).trim().toLowerCase().replace(/^https?:\/\//, "").split("/")[0];
    if (prevHost && host === prevHost) return true;
  }
  if (process.env.NODE_ENV !== "production" && (host === "localhost" || host === "127.0.0.1")) {
    return true;
  }
  return false;
}

/**
 * Resolves the canonical base URL for internal API callbacks/chain dispatches.
 * Strictly ignores caller-supplied baseUrl overrides and untrusted forwarded hosts.
 */
export function getBaseUrlFromReq(req, _ignoredFallbackUrl = "") {
  const { host, proto } = resolveCanonicalOAuthHost(req);
  const cleanUrl = (url) => (url ? (url.startsWith("http") ? url : `https://${url}`) : null);
  const prodUrl = cleanUrl(process.env.VERCEL_PROJECT_PRODUCTION_URL);
  if (prodUrl && prodUrl.includes("pulsedashboard.co.uk")) {
    try {
      const parsed = new URL(prodUrl);
      if (
        isAllowedInternalChainHost_(parsed.hostname) &&
        (parsed.hostname === "app.pulsedashboard.co.uk" || parsed.hostname === "pma.pulsedashboard.co.uk" || parsed.hostname === host)
      ) {
        return prodUrl;
      }
    } catch (_) { }
  }
  return `${proto}://${host}`;
}

/**
 * Dispatches an asynchronous HTTP step in the triage continuation chain.
 * Uses Vercel Pro's waitUntil() so the parent lambda can terminate immediately
 * while guaranteeing the next container is triggered.
 */
export function dispatchAsyncChainStep(baseUrl, payload, bypassToken = "") {
  const { host: fallbackHost, proto: fallbackProto } = resolveCanonicalOAuthHost(null);
  const candidateBase = (baseUrl && typeof baseUrl === "string" && baseUrl.trim())
    ? (baseUrl.trim().startsWith("http") ? baseUrl.trim() : `https://${baseUrl.trim()}`)
    : `${fallbackProto}://${fallbackHost}`;
  const parsedUrl = new URL(`${candidateBase.replace(/\/+$/, "")}/api/triage`);
  if (!isAllowedInternalChainHost_(parsedUrl.hostname)) {
    throw new Error(`Blocked untrusted triage chain target host: ${parsedUrl.hostname}`);
  }
  const url = parsedUrl.toString();
  const effectiveBypass = String(
    bypassToken || process.env.VERCEL_BYPASS_TOKEN || process.env.VERCEL_AUTOMATION_BYPASS_SECRET || ""
  ).trim();
  const cronSecret = String(payload.secret || process.env.CRON_SECRET || "").trim();

  const headers = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${cronSecret}`,
    "x-cron-secret": cronSecret,
    ...(effectiveBypass ? { "x-vercel-protection-bypass": effectiveBypass } : {}),
  };

  const effectivePayload =
    (payload?.action === "run_flag_sweep" || payload?.action === "build_cached_alert_options") &&
      payload.asyncChainAck === undefined
      ? { ...payload, asyncChainAck: true }
      : payload;

  const dispatchPromise = fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(effectivePayload),
    redirect: "manual",
  })
    .then(async (res) => {
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get("location") || "";
        if (loc) {
          const redirUrl = new URL(loc, url);
          if (isAllowedInternalChainHost_(redirUrl.hostname)) {
            const redirRes = await fetch(redirUrl.toString(), {
              method: "POST",
              headers,
              body: JSON.stringify(effectivePayload),
              redirect: "manual",
            });
            if (!redirRes.ok) {
              const rText = await redirRes.text().catch(() => "");
              console.error(`❌ [Triage Chain] Step '${payload.action}' redirect HTTP error ${redirRes.status} (${redirUrl.toString()}): ${rText}`);
              return { ok: false, status: redirRes.status, error: rText || `HTTP ${redirRes.status}` };
            }
            console.log(`🔗 [Triage Chain] Dispatched step '${payload.action}' via canonical redirect (status ${redirRes.status})`);
            return { ok: true, status: redirRes.status };
          }
        }
      }
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        console.error(`❌ [Triage Chain] Step '${payload.action}' HTTP error ${res.status}: ${text}`);
        return { ok: false, status: res.status, error: text || `HTTP ${res.status}` };
      }
      console.log(`🔗 [Triage Chain] Dispatched step '${payload.action}' successfully (status ${res.status})`);
      return { ok: true, status: res.status };
    })
    .catch((err) => {
      console.error(`❌ [Triage Chain] Network dispatch failure for step '${payload.action}':`, err.message);
      return { ok: false, status: 0, error: err.message };
    });

  try {
    if (typeof waitUntil === "function") {
      waitUntil(dispatchPromise);
    }
  } catch (_) {
    // Non-Vercel environment fallback
  }

  return dispatchPromise;
}

async function flushAsyncChainDispatch_(dispatchPromise, waitMs = 1500) {
  if (!dispatchPromise) return { settled: false };
  return await Promise.race([
    dispatchPromise.then(
      (result) => ({ settled: true, ...(result || { ok: true }) }),
      (err) => ({ settled: true, ok: false, status: 0, error: err?.message || "Dispatch failed" })
    ),
    new Promise(resolve => setTimeout(() => resolve({ settled: false }), waitMs)),
  ]);
}

async function invokeInProcessHandler_(handlerFn, sheets, body, sweepShared = null) {
  let statusCode = 200;
  let responsePayload = null;
  const mockReq = {
    method: "POST",
    body,
    query: {},
    headers: {},
    isSystemAuthorized: true,
    _sweepShared: sweepShared,
  };
  const mockRes = {
    statusCode: 200,
    setHeader() { },
    status(code) {
      statusCode = code;
      this.statusCode = code;
      return this;
    },
    json(data) {
      responsePayload = data;
      return this;
    },
    end() {
      return this;
    },
  };
  await handlerFn(mockReq, mockRes, sheets);
  return { statusCode, data: responsePayload || { success: false, error: `Empty response (HTTP ${statusCode})` } };
}

export async function runBackgroundTriageRefresh({
  baseUrl,
  cronSecret,
  automationCommanderSheetId,
  forceProactive = false,
  forceAll = false,
  bypassToken = "",
  chain = true,
}) {
  const startTime = Date.now();
  const effectiveBypass = String(
    bypassToken || process.env.VERCEL_BYPASS_TOKEN || process.env.VERCEL_AUTOMATION_BYPASS_SECRET || ""
  ).trim();
  const internalHeaders = {
    "Content-Type": "application/json",
    ...(effectiveBypass ? { "x-vercel-protection-bypass": effectiveBypass } : {}),
  };

  if (chain) {
    console.log(`\n🔗 [Background Refresh] Launching daisy-chained triage pipeline (baseUrl: ${baseUrl}, forceProactive: ${forceProactive}, forceAll: ${forceAll})...`);
    await setTriageRefreshStatus({
      status: "running",
      step: "sweep",
      progress: "Starting daisy-chained scan (batch 1)...",
      startedAt: startTime,
      updatedAt: Date.now(),
    });

    const stepPromise = dispatchAsyncChainStep(baseUrl, {
      action: "run_flag_sweep",
      secret: cronSecret,
      automationCommanderSheetId,
      startIdx: 0,
      chunkSize: (forceProactive || forceAll) ? 2 : 4,
      forceProactive,
      forceAll,
      baseUrl,
      chain: true,
      bypassToken: effectiveBypass,
    }, effectiveBypass);
    const dispatchOutcome = await flushAsyncChainDispatch_(stepPromise, 1500);
    if (dispatchOutcome.settled && dispatchOutcome.ok === false) {
      const msg = `Failed to dispatch sweep batch 1 (HTTP ${dispatchOutcome.status || "network"}): ${dispatchOutcome.error || "Unknown error"}`;
      await setTriageRefreshStatus({
        status: "error",
        error: msg,
        completedAt: Date.now(),
        updatedAt: Date.now(),
      }, 300).catch(() => { });
      return { success: false, chained: true, error: msg };
    }

    return { success: true, chained: true, startedAt: startTime };
  }

  console.log(`\n🔄 [Background Refresh] Starting synchronous triage pipeline (baseUrl: ${baseUrl}, forceProactive: ${forceProactive}, forceAll: ${forceAll})...`);

  // Serverless execution budget: Vercel maxDuration is 300s.
  // Step 1: Sweep chunks up to 150s from start
  // Step 2: Build options up to 230s from start
  // Step 3: Store precomputed ALWAYS executes (remaining budget)
  const SWEEP_TIME_BUDGET_MS = 150000;
  const BUILD_TIME_BUDGET_MS = 230000;

  let step1Error = null;
  let step2Error = null;

  try {
    await setTriageRefreshStatus({
      status: "running",
      step: "sweep",
      progress: "Scanning clients (batch 1)...",
      startedAt: startTime,
      updatedAt: Date.now(),
    });

    // Step 1: Sweep all clients in chunks
    try {
      let sweepHasMore = true;
      let sweepIdx = 0;
      while (sweepHasMore) {
        if (Date.now() - startTime > SWEEP_TIME_BUDGET_MS) {
          console.log(`  ⏳ [Background Refresh] Sweep time budget reached (${Math.round((Date.now() - startTime) / 1000)}s). Yielding sweep to proceed to build & store precomputed.`);
          break;
        }

        const batchNum = Math.floor(sweepIdx / 4) + 1;
        await setTriageRefreshStatus({
          status: "running",
          step: "sweep",
          progress: `Scanning clients (batch ${batchNum})...`,
          startedAt: startTime,
          updatedAt: Date.now(),
        });

        console.log(`  [Background Refresh] Sweep batch ${batchNum} from index ${sweepIdx}...`);
        const sweepResp = await fetch(`${baseUrl}/api/triage`, {
          method: "POST",
          headers: internalHeaders,
          body: JSON.stringify({
            action: "run_flag_sweep",
            secret: cronSecret,
            automationCommanderSheetId,
            startIdx: sweepIdx,
            forceProactive,
            forceAll,
          }),
        });
        const sweepData = await sweepResp.json();
        if (!sweepResp.ok || !sweepData.success) {
          throw new Error(sweepData.error || `Sweep failed on batch ${batchNum}`);
        }
        sweepHasMore = sweepData.hasMore;
        sweepIdx = sweepData.nextIdx;
      }
    } catch (s1Err) {
      console.warn("⚠️ [Background Refresh] Non-fatal warning during Step 1 (sweep):", s1Err.message);
      step1Error = s1Err.message;
    }

    // Step 2: Build Options in chunks
    try {
      let hasMore = true;
      let buildCount = 1;
      while (hasMore) {
        if (Date.now() - startTime > BUILD_TIME_BUDGET_MS) {
          console.log(`  ⏳ [Background Refresh] Options build time budget reached (${Math.round((Date.now() - startTime) / 1000)}s). Yielding build to proceed to store precomputed.`);
          break;
        }

        await setTriageRefreshStatus({
          status: "running",
          step: "build",
          progress: `Generating options (batch ${buildCount})...`,
          startedAt: startTime,
          updatedAt: Date.now(),
        });

        console.log(`  [Background Refresh] Build batch ${buildCount}...`);
        const buildResp = await fetch(`${baseUrl}/api/triage`, {
          method: "POST",
          headers: internalHeaders,
          body: JSON.stringify({
            action: "build_cached_alert_options",
            baseUrl,
            secret: cronSecret,
            automationCommanderSheetId,
            isContinuation: buildCount > 1,
          }),
        });
        const buildData = await buildResp.json();
        if (!buildResp.ok || !buildData.success) {
          throw new Error(buildData.error || `Build options failed on batch ${buildCount}`);
        }
        hasMore = buildData.hasMore;
        buildCount++;
      }
    } catch (s2Err) {
      console.warn("⚠️ [Background Refresh] Non-fatal warning during Step 2 (build options):", s2Err.message);
      step2Error = s2Err.message;
    }

    // Step 3: Store Precomputed Data (ALWAYS runs to guarantee Redis is fresh)
    await setTriageRefreshStatus({
      status: "running",
      step: "store",
      progress: "Finalising data...",
      startedAt: startTime,
      updatedAt: Date.now(),
    });

    console.log(`  [Background Refresh] Finalising precomputed data in Redis...`);
    let existingNoActionAnalysis = {};
    try {
      if (!redisClient?.isOpen) await redisClient.connect();
      const existingRaw = await redisClient.get(PRECOMPUTED_KEY);
      if (existingRaw) existingNoActionAnalysis = JSON.parse(existingRaw).noActionAnalysisResults || {};
    } catch (e) { /* fine */ }

    const storeResp = await fetch(`${baseUrl}/api/triage`, {
      method: "POST",
      headers: internalHeaders,
      body: JSON.stringify({
        action: "store_precomputed",
        secret: cronSecret,
        automationCommanderSheetId,
        noActionAnalysisResults: existingNoActionAnalysis,
      }),
    });
    const storeData = await storeResp.json();
    if (!storeResp.ok || !storeData.success) {
      throw new Error(storeData.error || "Store precomputed failed");
    }

    const elapsedS = Math.round((Date.now() - startTime) / 1000);
    console.log(`✅ [Background Refresh] Complete in ${elapsedS}s`);

    await setTriageRefreshStatus({
      status: "completed",
      step: "complete",
      progress: "Refresh complete",
      startedAt: startTime,
      completedAt: Date.now(),
      updatedAt: Date.now(),
      step1Error,
      step2Error,
    }, 300);

    return { success: true, elapsedSeconds: elapsedS, step1Error, step2Error };
  } catch (err) {
    console.error("❌ [Background Refresh] Pipeline error:", err);
    await setTriageRefreshStatus({
      status: "error",
      error: err.message || "Refresh failed",
      startedAt: startTime,
      completedAt: Date.now(),
      updatedAt: Date.now(),
    }, 300);
    throw err;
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
 * Persists `triage_precomputed` to Redis, bumps the shared version key, and refreshes local RAM cache.
 */
export async function writePrecomputedCache(preObjOrStr) {
  const serialized = typeof preObjOrStr === "string" ? preObjOrStr : JSON.stringify(preObjOrStr);
  await ensureRedisConnected(2000).catch(() => false);
  if (redisClient?.isOpen) {
    await redisClient.set(PRECOMPUTED_KEY, serialized, { EX: 86400 * 7 });
    const verStr = await bumpPrecomputedCacheVersion();
    _precomputedMemoryCache = serialized;
    _precomputedMemoryVer = verStr || _precomputedMemoryVer;
    _precomputedCachedAt = Date.now();
  }
  return serialized;
}

/**
 * Surgically removes a single deleted fingerprintHash from the Redis `triage_precomputed`
 * payload and updates affected per-client counts/flags/noActionAnalysisResults in place,
 * avoiding a full AlertMemory table scan and compaction.
 */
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

    const raw = await redisClient.get(PRECOMPUTED_KEY);
    if (!raw) {
      return { updated: false, removedAlerts: 0, removedNoAction: 0, removedProactive: 0 };
    }

    const pre = JSON.parse(raw);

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
    const { data: statusRows, error } = await sb
      .from("clients")
      .select("client_name, status, metadata");
    if (error || !Array.isArray(statusRows)) {
      console.warn("⚠️ getExcludedClientNamesSet Supabase query warning:", error?.message || "no rows returned");
      return _excludedClientsMemoryCache || new Set();
    }
    const excluded = new Set();
    for (const c of statusRows) {
      const eff = String(c?.metadata?.statusOverride || c?.status || "live").trim().toLowerCase();
      if (c.client_name && (eff === "inactive" || eff === "archived" || eff === "suspended")) {
        excluded.add(String(c.client_name).trim().toLowerCase());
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
    autoLastRun = clientMeta.invAutoLastRunMs;
  } else if (alertType.startsWith("crm")) {
    autoLastRun = clientMeta.crmAutoLastRunMs;
  } else if (alertType.startsWith("expense") || alertType === "contractorsDashboardDiscr" || alertType === "passThroughDashboardDiscr" || expenseDependent.includes(alertType)) {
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
      const [{ data: dbClients, error: cErr }, { data: schedRows }, { data: nativeSyncCfgRows }, { data: setupStateRows }] = await Promise.all([
        sb
          .from("clients")
          .select("client_name, normalized_key, status, metadata, client_mode, master_mode, master_compute_mode, client_sheet_id, master_sheet_id, client_sheet_url, master_sheet_url, web_app_url, master_deployment_url, client_script_id, auto_updates_row_index")
          .order("client_name", { ascending: true }),
        sb.from("sync_schedules").select("*"),
        sb.from("pulse_master_sync_configs").select("client_name, data_chg_alert_grid"),
        sb.from("client_setup_state").select("client_name, setup_status"),
      ]);
      const nativeDcaClients = new Set(
        (nativeSyncCfgRows || [])
          .filter((n) => n.client_name && Array.isArray(n.data_chg_alert_grid) && n.data_chg_alert_grid.length > 0)
          .map((n) => String(n.client_name).trim().toLowerCase())
      );
      const nonNativeDcaClients = (dbClients || [])
        .filter((c) => c.master_mode === "supabase" && !nativeDcaClients.has(String(c.client_name || "").trim().toLowerCase()))
        .map((c) => c.client_name);
      const dcaRows = nonNativeDcaClients.length > 0
        ? (await sb.from("master_sheet_grids").select("client_name, values_grid").eq("sheet_role", "master").eq("tab_name", "DataChgAlert").in("client_name", nonNativeDcaClients))?.data || []
        : [];

      if (!cErr && Array.isArray(dbClients) && dbClients.length > 0) {
        const schedByClient = new Map();
        for (const s of (schedRows || [])) {
          if (s.client_name) schedByClient.set(String(s.client_name).trim().toLowerCase(), s);
        }
        const dcaByClient = new Map();
        for (const d of (dcaRows || [])) {
          if (d.client_name && Array.isArray(d.values_grid)) {
            dcaByClient.set(String(d.client_name).trim().toLowerCase(), d.values_grid);
          }
        }
        const nativeDcaByClient = new Map();
        for (const n of (nativeSyncCfgRows || [])) {
          if (n.client_name && Array.isArray(n.data_chg_alert_grid) && n.data_chg_alert_grid.length > 0) {
            nativeDcaByClient.set(String(n.client_name).trim().toLowerCase(), n.data_chg_alert_grid);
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

          const clientName = String(c.client_name || "").trim();
          const normKey = String(
            c.normalized_key || clientName.toLowerCase().replace(/[^a-z0-9_-]/g, "_")
          ).trim();
          const clientSheetUrl = c.client_sheet_url || (c.client_sheet_id ? `https://docs.google.com/spreadsheets/d/${c.client_sheet_id}` : "");
          const masterSheetUrl = c.master_sheet_url || (c.master_sheet_id ? `https://docs.google.com/spreadsheets/d/${c.master_sheet_id}` : "");
          const clientId =
            extractSheetIdFromUrl(clientSheetUrl || c.client_sheet_id) ||
            String(c.client_sheet_id || "").trim() ||
            (c.client_mode === "supabase" && normKey ? `sb-client-${normKey}` : "");
          const masterId =
            extractSheetIdFromUrl(masterSheetUrl || c.master_sheet_id) ||
            String(c.master_sheet_id || "").trim() ||
            (c.master_mode === "supabase" && normKey ? `sb-master-${normKey}` : "");

          if (!clientName || !clientId || !masterId) continue;

          const cKey = clientName.toLowerCase();
          const sched = schedByClient.get(cKey) || {};
          const dcaGrid =
            (c.master_compute_mode === "native" ? nativeDcaByClient.get(cKey) : null) ||
            dcaByClient.get(cKey) ||
            null;

          const invFreq = (dcaGrid ? String(dcaGrid[1]?.[24] ?? "").trim() : "") || String(sched.inv_freq || "").trim();
          const crmFreq = (dcaGrid ? String(dcaGrid[2]?.[24] ?? "").trim() : "") || String(sched.crm_freq || "").trim();
          const expFreq = (dcaGrid ? String(dcaGrid[3]?.[24] ?? "").trim() : "") || String(sched.exp_freq || "").trim();
          const webAppUrl = String(c.master_deployment_url || c.web_app_url || "").trim();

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
            sheetRowNum: Number(c.auto_updates_row_index) || (rowIndex + 3),
            clientName,
            clientSheetId: clientId,
            masterSheetId: masterId,
            masterMode: String(c.master_mode || "sheet").toLowerCase(),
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

  const amount = totalExclVAT > 0 ? totalExclVAT : invoiceAmount;
  let vatSuffix = '';
  if (vatIncluded && vatIncluded > 0) vatSuffix = ' + VAT';

  const formattedAmount = amount > 0
    ? `${currency}${amount.toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}${vatSuffix}`
    : 'unknown amount';

  let summary = `Invoice ${invoiceNo} • ${formattedAmount} • ${client}`;
  if (job) summary += ` • ${job}`;
  if (sentDate) summary += ` • Sent ${sentDate}`;
  if (status) summary += ` • ${status}`;

  return { invoiceNo, amount, vatIncluded, currency, client, job, sentDate, datePaid, status, summary };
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

  const formattedAmount = amount > 0
    ? `£${amount.toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
    : '£0.00';

  let summary = `Expense ${reference || date} • ${formattedAmount}`;
  if (description) summary += ` • ${description}`;
  if (accountName) summary += ` • ${accountName}`;
  if (date) summary += ` • ${date}`;

  return { reference, amount, description, date, accountName, status, transactionId, datePaid, vatAmount, summary };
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
  ],
  crmCopiedConfUnchecked: ["Copied Status: 'Yes' -> 'No' (Reverted by Source)"],
  crmCopiedConfDelete: ["Deleted Confirmed Job: Row"],
};

export async function readRecentAutoLogEntries_(sheets, masterSheetId, limit = 30, cachedData = null) {
  try {
    let rows = [];
    if (cachedData) {
      rows = cachedData.slice(0, limit);
    } else {
      const resp = await withRetry(() => sheets.spreadsheets.values.get({
        spreadsheetId: masterSheetId,
        range: `AutoLog!A2:D${limit + 1}`,
      }));
      rows = resp.data.values || [];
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

export async function readInvCompAlerts(sheets, spreadsheetId, cachedData = null, cachedInvFromApp = null, cachedInvFormatRule = "", cachedTrackerStart = undefined) {
  try {
    console.log(`\n📖 Reading InvComp alerts from ${spreadsheetId}...`);
    const sbCtx = await resolveSupabaseSheetContext({ spreadsheetId }).catch(() => null);
    if (!cachedData && sbCtx?.clientId && sbCtx.masterMode === "supabase" && sbCtx.comparisonExecMode === "relational") {
      try {
        const supabase = getSupabaseAdmin();
        if (supabase) {
          const [invDisc, cfgRes, dbInvRes] = await Promise.all([
            loadRelationalDiscrepancies(sbCtx, { domain: "inv", side: "app_vs_pulse", onlyFlagged: true }),
            supabase
              .from("pulse_master_sync_configs")
              .select("master_key_info_grid, inv_app_list_meta, inv_comp_controls")
              .eq("client_id", sbCtx.clientId)
              .maybeSingle(),
            !Array.isArray(cachedInvFromApp)
              ? (async () => {
                const rows = [];
                const PAGE_SIZE = 1000;
                for (let from = 0; ; from += PAGE_SIZE) {
                  const { data, error } = await supabase
                    .from("accounting_invoices")
                    .select("id, invoice_number, currency_code, currency_rate, recharged_amount, line_items, raw_row")
                    .eq("client_id", sbCtx.clientId)
                    .eq("record_kind", "invoice")
                    .order("sheet_row_num", { ascending: true })
                    .order("id", { ascending: true })
                    .range(from, from + PAGE_SIZE - 1);
                  if (error) return { data: rows, error };
                  if (Array.isArray(data) && data.length > 0) rows.push(...data);
                  if (!Array.isArray(data) || data.length < PAGE_SIZE) break;
                }
                return { data: rows, error: null };
              })()
              : Promise.resolve({ data: null }),
          ]);
          const invFormatRuleRel = String(cachedInvFormatRule || cfgRes?.data?.inv_app_list_meta?.headerRows?.[0]?.[5] || "").trim();
          const trackerStartRawRel = cachedTrackerStart !== undefined
            ? cachedTrackerStart
            : (cfgRes?.data?.master_key_info_grid?.[1]?.[1] ?? "");
          const trackerStartSerRel = toSerialOrNull(trackerStartRawRel);
          const preStartCut = trackerStartSerRel !== null ? edateSerial(trackerStartSerRel, -3) : null;
          const flagCols = cfgRes?.data?.inv_comp_controls?.headerRows?.[4]?.slice(18, 25) || [
            "Missing invoice?",
            "Client mismatch?",
            "Amount mismatch?",
            "Sent date mismatch?",
            "Duplicate inv no?",
            "Pay date mismatch?",
            "Status mismatch?",
          ];

          const invMetaIndexRel = Array.isArray(cachedInvFromApp)
            ? buildInvFromAppMetaMap(cachedInvFromApp, invFormatRuleRel)
            : null;
          const dbInvById = new Map();
          const exactDbInvMap = new Map();
          if (!invMetaIndexRel && Array.isArray(dbInvRes?.data)) {
            for (const dbRow of dbInvRes.data) {
              if (dbRow?.id) dbInvById.set(dbRow.id, dbRow);
              const rawNo = String(dbRow?.invoice_number ?? "").replace(/^'/, "").trim().toLowerCase();
              if (!rawNo) continue;
              if (!exactDbInvMap.has(rawNo)) exactDbInvMap.set(rawNo, dbRow);
              const noHash = rawNo.replace(/^#/, "");
              if (noHash && !exactDbInvMap.has(noHash)) exactDbInvMap.set(noHash, dbRow);
            }
          }

          const relAlerts = [];
          for (const dRow of invDisc?.rows || []) {
            const f = dRow.discrepancy_flags || {};
            if (!f.missing && !f.clientMismatch && !f.amountMismatch && !f.sentDateMismatch && !f.payDateMismatch && !f.statusMismatch) {
              continue;
            }
            const app = dRow.app_snapshot || {};
            const p = dRow.pulse_snapshot || {};
            const row0 = 5 + (Number(dRow.row_index) || 0);
            if (typeof preStartCut === "number") {
              const sentSer = toSerialOrNull(app.sentDate);
              if (sentSer !== null && sentSer < preStartCut) continue;
            }
            const accounting = [
              app.client ?? "", app.job ?? "", app.gross ?? "", app.net ?? "", app.vat ?? "",
              app.invNo ?? "", app.sentDate ?? "", app.dueDate ?? "", app.paidDate ?? "", app.status ?? "", app.type ?? "",
            ].map((val, colIdx) => String(formatCellForDisplay("master", "InvComp", row0, colIdx, val) ?? ""));
            const confirmed = [p.invNo ?? "", p.client ?? "", p.gross ?? "", p.sentDate ?? "", p.paidDate ?? "", p.status ?? ""]
              .map((val, idx) => String(formatCellForDisplay("master", "InvComp", row0, 12 + idx, val) ?? ""));
            const flags = [
              f.missing ? "1" : "", f.clientMismatch ? "1" : "", f.amountMismatch ? "1" : "",
              f.sentDateMismatch ? "1" : "", f.duplicateInvNo ? "1" : "", f.payDateMismatch ? "1" : "", f.statusMismatch ? "1" : "",
            ];
            const alert = {
              type: "invoice",
              sheetName: "InvComp",
              rowNumber: row0 + 1,
              data: { accounting, confirmed, flags },
              flagColumns: flagCols,
            };
            alert.summary = buildInvCompSummary(alert);
            const invNo = String(alert.summary?.invoiceNo || accounting[5] || confirmed[0] || "").trim();
            const items = Array.isArray(p.matchedDashRows)
              ? p.matchedDashRows.map((mr) => ({
                invCompRow: Number(mr.invCompRow) || (row0 + 1),
                client: String(mr.client || "").trim(),
                job: String(mr.job || "").trim(),
                grossAmount: parseFloat(String(mr.gross || "0").replace(/,/g, "")) || 0,
                netAmount: parseFloat(String(mr.net || "0").replace(/,/g, "")) || 0,
                vatAmount: parseFloat(String(mr.vat || "0").replace(/,/g, "")) || 0,
                invoiceNo: String(mr.invNo || invNo).trim(),
                sentDate: String(formatCellForDisplay("master", "InvComp", row0, 51, mr.sentDate ?? "") ?? "").trim(),
                payDate: String(formatCellForDisplay("master", "InvComp", row0, 52, mr.paidDate ?? "") ?? "").trim(),
                status: String(mr.status || "").trim(),
                invSeq: String(mr.invSeq ?? "").trim(),
                cellRef: String(mr.cellRef ?? "").trim(),
              }))
              : [];
            alert.spreadsheetItems = items;
            if (items.length > 0) {
              alert.pulseAmounts = {
                gross: items.reduce((s, it) => s + (Number(it.grossAmount) || 0), 0),
                net: items.reduce((s, it) => s + (Number(it.netAmount) || 0), 0),
                vat: items.reduce((s, it) => s + (Number(it.vatAmount) || 0), 0),
              };
            }
            alert.isDuplicateInvoice = Boolean(f.duplicateInvNo) || items.length > 1;
            let invMeta = invMetaIndexRel ? lookupInvFromAppMeta(invMetaIndexRel, invNo) : null;
            if (!invMeta && Array.isArray(dbInvRes?.data)) {
              const cleanK = invNo.toLowerCase().replace(/^#/, "");
              const matchedDb =
                (dRow.accounting_id ? dbInvById.get(dRow.accounting_id) : null) ||
                exactDbInvMap.get(cleanK) ||
                exactDbInvMap.get(invNo.toLowerCase()) ||
                matchInvoiceRowByNumberAndRule(dbInvRes.data, invFormatRuleRel, invNo);
              if (matchedDb) {
                const detail = normalizeAccountingInvoiceDbRow(matchedDb);
                invMeta = {
                  rechargedAmountGbp: detail?.rechargedAmountGbp || 0,
                  lineItems: (detail?.lineItems || []).map((li) => ({
                    description: li.description,
                    amountGbp: li.amountGbp,
                    accountCode: li.accountCode,
                    accountName: li.accountName,
                    isRecharged: li.isRecharged,
                    reason: li.reason,
                  })),
                };
              }
            }
            alert.summary.rechargedAmount = invMeta?.rechargedAmountGbp || 0;
            alert.summary.lineItems = invMeta?.lineItems || [];
            alert.detectedRechargedAmount = invMeta?.rechargedAmountGbp || 0;
            alert.invoiceLineItems = invMeta?.lineItems || [];
            relAlerts.push(alert);
          }
          return relAlerts;
        }
      } catch (relInvErr) {
        console.warn(`readInvCompAlerts Phase7A fallback (${sbCtx.clientName}):`, relInvErr?.message);
      }
    }
    if (!cachedData) {
      await ensureFreshMasterComparisons(sheets, { spreadsheetId });
    }
    let allRows = [];
    let invFromAppRows = Array.isArray(cachedInvFromApp) ? cachedInvFromApp : null;
    let invFormatRule = String(cachedInvFormatRule || "").trim();
    let trackerStartRaw = cachedTrackerStart;
    if (cachedData && cachedData.length > 0) {
      allRows = cachedData;
      // If cachedData only had columns A to Y, fetch right-hand columns AT to BD
      if (allRows[0] && allRows[0].length < 51) {
        try {
          const rightResp = await withRetry(() => sheets.spreadsheets.values.get({
            spreadsheetId, range: "InvComp!AT5:BD1000",
          }));
          const rightRows = rightResp.data.values || [];
          for (let i = 0; i < allRows.length; i++) {
            const rRow = rightRows[i] || [];
            while (allRows[i].length < 45) allRows[i].push("");
            for (let j = 0; j < rRow.length; j++) {
              allRows[i][45 + j] = rRow[j];
            }
          }
        } catch (e) {
          console.warn("Could not fetch right columns for InvComp cachedData:", e.message);
        }
      }
      if (!invFromAppRows || trackerStartRaw === undefined) {
        try {
          const metaResp = await withRetry(() => sheets.spreadsheets.values.batchGet({
            spreadsheetId,
            ranges: ["InvFromApp!A1:S5000", "InvAppList!F1", "KeyInfo!B2"],
          }));
          if (!invFromAppRows) invFromAppRows = metaResp.data.valueRanges?.[0]?.values || [];
          if (!invFormatRule) invFormatRule = String(metaResp.data.valueRanges?.[1]?.values?.[0]?.[0] || "").trim();
          if (trackerStartRaw === undefined) trackerStartRaw = metaResp.data.valueRanges?.[2]?.values?.[0]?.[0] ?? "";
        } catch (_) {
          if (!invFromAppRows) invFromAppRows = [];
          if (trackerStartRaw === undefined) trackerStartRaw = "";
        }
      }
    } else {
      try {
        const batchResp = await withRetry(() => sheets.spreadsheets.values.batchGet({
          spreadsheetId,
          ranges: ["InvComp!A5:BD1000", "InvFromApp!A1:S5000", "InvAppList!F1", "KeyInfo!B2"],
        }));
        const vRanges = batchResp.data.valueRanges || [];
        allRows = vRanges[0]?.values || [];
        invFromAppRows = vRanges[1]?.values || [];
        invFormatRule = String(vRanges[2]?.values?.[0]?.[0] || "").trim();
        if (trackerStartRaw === undefined) trackerStartRaw = vRanges[3]?.values?.[0]?.[0] ?? "";
      } catch (_) {
        const dataResponse = await withRetry(() => sheets.spreadsheets.values.get({
          spreadsheetId, range: "InvComp!A5:BD1000",
        }));
        allRows = dataResponse.data.values || [];
        invFromAppRows = [];
        if (trackerStartRaw === undefined) trackerStartRaw = "";
      }
    }
    const trackerStartSerial = toSerialOrNull(trackerStartRaw);
    const invPreStartCutoff = trackerStartSerial !== null ? edateSerial(trackerStartSerial, -3) : null;
    const invMetaIndex = buildInvFromAppMetaMap(invFromAppRows || [], invFormatRule);
    const headers = allRows[0] || [];
    const rows = allRows.slice(1);

    // Index all spreadsheet items from columns AT through BD (col 45 to 55)
    // AT: Client (45), AU: Job (46), AV: Invoice amount gross (47), AW: Total excl VAT net (48),
    // AX: VAT included (49), AY: Invoice no (50), AZ: Sent date (51), BA: Pay date (52),
    // BB: Status (53), BC: InvSeq (54), BD: CellRef (55)
    const spreadsheetItemsByInv = {};
    for (let rIdx = 0; rIdx < rows.length; rIdx++) {
      const row = rows[rIdx];
      if (!row || row.length <= 50) continue;
      const sInvNo = String(row[50] || "").trim();
      if (!sInvNo || sInvNo === "(blank)" || sInvNo === "-") continue;
      const key = sInvNo.toLowerCase();
      const strippedKey = key.replace(/^#/, "");
      const itemData = {
        invCompRow: 6 + rIdx,
        client: String(row[45] || "").trim(),
        job: String(row[46] || "").trim(),
        grossAmount: parseFloat(String(row[47] || "0").replace(/,/g, "")) || 0,
        netAmount: parseFloat(String(row[48] || "0").replace(/,/g, "")) || 0,
        vatAmount: parseFloat(String(row[49] || "0").replace(/,/g, "")) || 0,
        invoiceNo: sInvNo,
        sentDate: String(row[51] || "").trim(),
        payDate: String(row[52] || "").trim(),
        status: String(row[53] || "").trim(),
        invSeq: String(row[54] || "").trim(),
        cellRef: String(row[55] || "").trim(),
      };
      if (!spreadsheetItemsByInv[key]) spreadsheetItemsByInv[key] = [];
      spreadsheetItemsByInv[key].push(itemData);
      if (strippedKey !== key) {
        if (!spreadsheetItemsByInv[strippedKey]) spreadsheetItemsByInv[strippedKey] = [];
        spreadsheetItemsByInv[strippedKey].push(itemData);
      }
    }

    const alerts = [];
    for (let rowIdx = 0; rowIdx < rows.length; rowIdx++) {
      const row = rows[rowIdx];
      if (!row || row.length === 0) continue;
      if (typeof invPreStartCutoff === "number") {
        const sentSerial = toSerialOrNull(row[6]);
        if (sentSerial !== null && sentSerial < invPreStartCutoff) continue;
      }
      const hasDiscrepancy = [18, 19, 20, 21, 23, 24].some((idx) => String(row[idx] || "").trim() === "1");
      if (hasDiscrepancy) {
        const alert = {
          type: "invoice",
          sheetName: "InvComp",
          rowNumber: 6 + rowIdx,
          data: {
            accounting: (() => { const s = row.slice(0, 11); while (s.length < 11) s.push(""); return s; })(),
            confirmed: (() => { const s = row.slice(12, 18); while (s.length < 6) s.push(""); return s; })(),
            flags: (() => { const s = row.slice(18, 25); while (s.length < 7) s.push(""); return s; })(),
          },
          flagColumns: headers.slice(18, 25),
        };
        alert.summary = buildInvCompSummary(alert);

        const invNo = String(alert.summary?.invoiceNo || alert.data.accounting?.[5] || alert.data.confirmed?.[0] || "").trim();
        const cleanInvKey = invNo.toLowerCase().replace(/^#/, "");
        let items = (cleanInvKey && cleanInvKey !== "(no reference)" && cleanInvKey !== "(unknown)")
          ? (spreadsheetItemsByInv[cleanInvKey] || spreadsheetItemsByInv[invNo.toLowerCase()] || [])
          : [];
        if (items.length === 0 && alert.data.confirmed?.[0]) {
          const confKey = String(alert.data.confirmed[0]).trim().toLowerCase().replace(/^#/, "");
          if (confKey && confKey !== cleanInvKey) {
            items = spreadsheetItemsByInv[confKey] || spreadsheetItemsByInv[String(alert.data.confirmed[0]).trim().toLowerCase()] || [];
          }
        }
        alert.spreadsheetItems = items;
        if (items.length > 0) {
          alert.pulseAmounts = {
            gross: items.reduce((s, it) => s + (Number(it.grossAmount) || 0), 0),
            net: items.reduce((s, it) => s + (Number(it.netAmount) || 0), 0),
            vat: items.reduce((s, it) => s + (Number(it.vatAmount) || 0), 0),
          };
        }
        const isDuplicate = String(alert.data.flags[4] || "").trim() === "1" || items.length > 1;
        alert.isDuplicateInvoice = isDuplicate;

        const invMeta = lookupInvFromAppMeta(invMetaIndex, invNo);
        if (invMeta) {
          alert.summary.rechargedAmount = invMeta.rechargedAmountGbp || 0;
          alert.summary.lineItems = invMeta.lineItems || [];
          alert.detectedRechargedAmount = invMeta.rechargedAmountGbp || 0;
          alert.invoiceLineItems = invMeta.lineItems || [];
        } else {
          alert.summary.rechargedAmount = 0;
          alert.summary.lineItems = [];
          alert.detectedRechargedAmount = 0;
          alert.invoiceLineItems = [];
        }

        alerts.push(alert);
      }
    }
    return alerts;
  } catch (error) {
    console.error(`❌ Error reading InvComp alerts:`, error);
    throw error;
  }
}

export async function readDirCompAlerts(sheets, spreadsheetId, cachedData = null, categoryConfig = null) {
  try {
    console.log(`\n📖 Reading DirComp alerts from ${spreadsheetId}...`);
    const sbCtx = await resolveSupabaseSheetContext({ spreadsheetId }).catch(() => null);
    if (!cachedData && sbCtx?.clientId && sbCtx.masterMode === "supabase" && sbCtx.comparisonExecMode === "relational") {
      try {
        const supabase = getSupabaseAdmin();
        if (supabase) {
          const [dirDisc, cfgRes] = await Promise.all([
            loadRelationalDiscrepancies(sbCtx, { domain: "dir", side: "app_vs_pulse", onlyFlagged: true }),
            supabase
              .from("pulse_master_sync_configs")
              .select("master_key_info_grid, dir_comp_controls")
              .eq("client_id", sbCtx.clientId)
              .maybeSingle(),
          ]);
          const ki = cfgRes?.data?.master_key_info_grid || [];
          let cfgRel = categoryConfig;
          if (!cfgRel) {
            const revFocus = String(ki[14]?.[1] || "Revenue").trim();
            const rawDcMode = String(ki[7]?.[3] || "Contractors").trim();
            cfgRel = {
              directCostsMode: revFocus.toLowerCase() === "income" ? "Pass-through" : (rawDcMode === "Pass-through" ? "Pass-through" : "Contractors"),
              contractorsList: ki.slice(3, 22).map((r) => String(r?.[45] || "").trim()).filter(Boolean),
              passThroughList: ki.slice(23, 40).map((r) => String(r?.[45] || "").trim()).filter(Boolean),
              trackerStartRaw: ki[1]?.[1] ?? "",
            };
          } else if (cfgRel.trackerStartRaw === undefined) {
            cfgRel = { ...cfgRel, trackerStartRaw: ki[1]?.[1] ?? "" };
          }
          const dirTrackerStartSerial = toSerialOrNull(cfgRel?.trackerStartRaw);
          const dirPassThroughCutoff = dirTrackerStartSerial !== null ? edateSerial(dirTrackerStartSerial, -3) : null;
          const flagCols = cfgRes?.data?.dir_comp_controls?.headerRows?.[4]?.slice(40, 48) || [
            "Missing cost?", "Duplicate app ID?", "Description mismatch?", "Net mismatch?",
            "VAT mismatch?", "Rec date mismatch?", "Pay date mismatch?", "Status mismatch?",
          ];

          const relAlerts = [];
          for (const dRow of dirDisc?.rows || []) {
            const f = dRow.discrepancy_flags || {};
            if (!f.missing && !f.descMismatch && !f.netMismatch && !f.vatMismatch && !f.recDateMismatch && !f.payDateMismatch && !f.statusMismatch) {
              continue;
            }
            const app = dRow.app_snapshot || {};
            const p = dRow.pulse_snapshot || {};
            const row0 = 6 + (Number(dRow.row_index) || 0);
            const accounting = [
              app.recDate ?? "", app.desc ?? "", app.net ?? "", app.ref ?? "", app.account ?? "",
              app.status ?? "", app.txId ?? "", app.paidDate ?? "", app.vat ?? "", app.gross ?? "",
            ].map((val, colIdx) => String(formatCellForDisplay("master", "DirComp", row0, colIdx, val) ?? ""));
            const { flagType, expenseCategoryType } = classifyExpenseCategory(
              accounting[4],
              cfgRel?.contractorsList || [],
              cfgRel?.passThroughList || [],
              cfgRel?.directCostsMode || "Contractors"
            );
            if (dirTrackerStartSerial !== null) {
              const expSerial = toSerialOrNull(accounting[0]);
              const matchedAppId = String(p.appId || "").trim();
              const matchedSource = String(p.source || "").trim().toUpperCase();
              const isMatchedConfirmedSlot = Boolean(matchedAppId && matchedSource && !matchedSource.startsWith("OG-"));
              const usePassThroughWindow =
                (expenseCategoryType === "passthrough" || isMatchedConfirmedSlot) &&
                typeof dirPassThroughCutoff === "number";
              const rowCutoff = usePassThroughWindow ? dirPassThroughCutoff : dirTrackerStartSerial;
              if (expSerial !== null && expSerial < rowCutoff) continue;
            }
            const confirmed = [
              p.appId ?? "", p.client ?? "", p.job ?? "", p.desc ?? "", p.gross ?? "",
              p.net ?? "", p.vat ?? "", p.recDate ?? "", p.paidDate ?? "", p.status ?? "", p.source ?? "",
            ].map((val, idx) => String(formatCellForDisplay("master", "DirComp", row0, 23 + idx, val) ?? ""));
            const flags = [
              f.missing ? "1" : "", f.duplicateAppId ? "1" : "", f.descMismatch ? "1" : "", f.netMismatch ? "1" : "",
              f.vatMismatch ? "1" : "", f.recDateMismatch ? "1" : "", f.payDateMismatch ? "1" : "", f.statusMismatch ? "1" : "",
            ];
            const alert = {
              type: "expense",
              flagType,
              alertType: flagType,
              expenseCategoryType,
              directCostsMode: cfgRel?.directCostsMode || "Contractors",
              sheetName: "DirComp",
              rowNumber: 7 + (Number(dRow.row_index) || 0),
              data: { accounting, confirmed, flags },
              flagColumns: flagCols,
            };
            alert.isDuplicateExpense = Boolean(f.duplicateAppId);
            alert.summary = buildDirCompSummary(alert);
            relAlerts.push(alert);
          }
          return relAlerts;
        }
      } catch (relDirErr) {
        console.warn(`readDirCompAlerts Phase7A fallback (${sbCtx.clientName}):`, relDirErr?.message);
      }
    }
    if (!cachedData) {
      await ensureFreshMasterComparisons(sheets, { spreadsheetId });
    }
    let allRows = [];
    let resolvedCategoryConfig = categoryConfig;
    if (cachedData && resolvedCategoryConfig) {
      allRows = cachedData;
      if (resolvedCategoryConfig.trackerStartRaw === undefined) {
        try {
          const b2Resp = await withRetry(() => sheets.spreadsheets.values.get({
            spreadsheetId, range: "KeyInfo!B2",
          }));
          resolvedCategoryConfig = {
            ...resolvedCategoryConfig,
            trackerStartRaw: b2Resp.data.values?.[0]?.[0] ?? "",
          };
        } catch (_) {
          resolvedCategoryConfig = { ...resolvedCategoryConfig, trackerStartRaw: "" };
        }
      }
    } else if (cachedData && !resolvedCategoryConfig) {
      allRows = cachedData;
      try {
        const cfgResp = await withRetry(() => sheets.spreadsheets.values.batchGet({
          spreadsheetId,
          ranges: ["KeyInfo!B15", "KeyInfo!D8", "KeyInfo!AT4:AT22", "KeyInfo!AT24:AT40", "KeyInfo!B2"],
        }));
        const cfgRanges = cfgResp.data.valueRanges || [];
        const revFocus = String(cfgRanges[0]?.values?.[0]?.[0] || "Revenue").trim();
        const rawDcMode = String(cfgRanges[1]?.values?.[0]?.[0] || "Contractors").trim();
        resolvedCategoryConfig = {
          directCostsMode: revFocus.toLowerCase() === "income" ? "Pass-through" : (rawDcMode === "Pass-through" ? "Pass-through" : "Contractors"),
          contractorsList: (cfgRanges[2]?.values || []).map(r => String(r?.[0] || "").trim()).filter(Boolean),
          passThroughList: (cfgRanges[3]?.values || []).map(r => String(r?.[0] || "").trim()).filter(Boolean),
          trackerStartRaw: cfgRanges[4]?.values?.[0]?.[0] ?? "",
        };
      } catch (e) {
        resolvedCategoryConfig = { directCostsMode: "Contractors", contractorsList: [], passThroughList: [], trackerStartRaw: "" };
      }
    } else {
      const dataResponse = await withRetry(() => sheets.spreadsheets.values.batchGet({
        spreadsheetId,
        ranges: ["DirComp!A5:AV1000", "KeyInfo!B15", "KeyInfo!D8", "KeyInfo!AT4:AT22", "KeyInfo!AT24:AT40", "KeyInfo!B2"],
      }));
      const valueRanges = dataResponse.data.valueRanges || [];
      allRows = valueRanges[0]?.values || [];
      const revFocus = String(valueRanges[1]?.values?.[0]?.[0] || "Revenue").trim();
      const rawDcMode = String(valueRanges[2]?.values?.[0]?.[0] || "Contractors").trim();
      resolvedCategoryConfig = {
        directCostsMode: revFocus.toLowerCase() === "income" ? "Pass-through" : (rawDcMode === "Pass-through" ? "Pass-through" : "Contractors"),
        contractorsList: (valueRanges[3]?.values || []).map(r => String(r?.[0] || "").trim()).filter(Boolean),
        passThroughList: (valueRanges[4]?.values || []).map(r => String(r?.[0] || "").trim()).filter(Boolean),
        trackerStartRaw: valueRanges[5]?.values?.[0]?.[0] ?? "",
      };
    }
    const dirTrackerStartSerial = toSerialOrNull(resolvedCategoryConfig?.trackerStartRaw);
    const dirPassThroughCutoff = dirTrackerStartSerial !== null ? edateSerial(dirTrackerStartSerial, -3) : null;
    const headers = allRows[0] || [];
    const rows = allRows.slice(1);
    const alerts = [];
    for (let rowIdx = 0; rowIdx < rows.length; rowIdx++) {
      const row = rows[rowIdx];
      if (!row || row.length === 0) continue;
      const hasDiscrepancy = [40, 42, 43, 44, 45, 46, 47].some((idx) => String(row[idx] || "").trim() === "1");
      if (hasDiscrepancy) {
        const accounting = (() => { const s = row.slice(0, 10); while (s.length < 10) s.push(""); return s; })();
        const { flagType, expenseCategoryType } = classifyExpenseCategory(
          accounting[4],
          resolvedCategoryConfig?.contractorsList || [],
          resolvedCategoryConfig?.passThroughList || [],
          resolvedCategoryConfig?.directCostsMode || "Contractors"
        );
        if (dirTrackerStartSerial !== null) {
          const expSerial = toSerialOrNull(accounting[0]);
          const matchedAppId = String(row[23] || "").trim();
          const matchedSource = String(row[33] || "").trim().toUpperCase();
          const isMatchedConfirmedSlot = Boolean(
            matchedAppId && matchedSource && !matchedSource.startsWith("OG-")
          );
          const usePassThroughWindow =
            (expenseCategoryType === "passthrough" || isMatchedConfirmedSlot) &&
            typeof dirPassThroughCutoff === "number";
          const rowCutoff = usePassThroughWindow ? dirPassThroughCutoff : dirTrackerStartSerial;
          if (expSerial !== null && expSerial < rowCutoff) continue;
        }
        const alert = {
          type: "expense",
          flagType,
          alertType: flagType,
          expenseCategoryType,
          directCostsMode: resolvedCategoryConfig?.directCostsMode || "Contractors",
          sheetName: "DirComp",
          rowNumber: 7 + rowIdx,
          data: {
            accounting,
            confirmed: (() => { const s = row.slice(23, 34); while (s.length < 11) s.push(""); return s; })(),
            flags: (() => { const s = row.slice(40, 48); while (s.length < 8) s.push(""); return s; })(),
          },
          flagColumns: headers.slice(40, 48),
        };
        alert.isDuplicateExpense = String(alert.data.flags[1] || "").trim() === "1";
        alert.summary = buildDirCompSummary(alert);
        alerts.push(alert);
      }
    }
    return alerts;
  } catch (error) {
    console.error(`❌ Error reading DirComp alerts:`, error);
    throw error;
  }
}

export async function readCRMCompAlerts(sheets, spreadsheetId, mode, alertTypes, masterSheetId) {
  try {
    console.log(`\n📖 Reading CRMComp alerts (${mode} mode) for ${alertTypes.join(", ")}...`);
    const sbCtx = await resolveSupabaseSheetContext({ spreadsheetId: masterSheetId || spreadsheetId }).catch(() => null);
    if (sbCtx?.clientId && sbCtx.masterMode === "supabase" && sbCtx.comparisonExecMode === "relational") {
      try {
        const supabase = getSupabaseAdmin();
        if (supabase) {
          const { data: cfgRow } = await supabase
            .from("pulse_master_sync_configs")
            .select("master_key_info_grid, data_chg_alert_grid")
            .eq("client_id", sbCtx.clientId)
            .maybeSingle();
          const ki = cfgRow?.master_key_info_grid || [];
          const dca = cfgRow?.data_chg_alert_grid || [];
          const crmToolVal = String(ki[7]?.[16] || "").trim();
          const crmModeVal = String(ki[8]?.[16] || "").trim();
          if (!hasActiveCrmIntegration(crmToolVal)) return [];
          if (mode === "Confirmed" && crmModeVal.toLowerCase() !== "pipeandconf" && crmModeVal.toLowerCase() !== "confirmed") {
            return [];
          }
          const liveLocks = await checkAllGASLocks(sheets, masterSheetId || spreadsheetId, dca?.[3]?.slice(1, 9) || []);
          if (liveLocks.crm?.locked) return [];

          const SETTING_ROWS = ["missing_job", "client_mismatch", "job_name_mismatch", "revenue_mismatch",
            "direct_costs_mismatch", "start_date_mismatch", "end_date_mismatch", "likelihood_mismatch"];
          const parseSettingsRowSlice = (startR0, col0) => {
            const s = {};
            SETTING_ROWS.forEach((k, i) => {
              const v = String(dca?.[startR0 + i]?.[col0] || "").trim().toLowerCase();
              s[k] = v !== "ignore";
            });
            return s;
          };
          const triageSettingsRel = {
            dashPipe: parseSettingsRowSlice(58, 2),
            dashConf: parseSettingsRowSlice(58, 5),
            crmPipe: parseSettingsRowSlice(71, 2),
            crmConf: parseSettingsRowSlice(71, 5),
          };

          const [crmDisc, auxRes] = await Promise.all([
            loadRelationalDiscrepancies(sbCtx, { domain: "crm", crmMode: mode, onlyFlagged: true }),
            mode === "Pipeline"
              ? (async () => {
                const rows = [];
                const PAGE_SIZE = 1000;
                for (let from = 0; ; from += PAGE_SIZE) {
                  const { data, error } = await supabase
                    .from("pulse_jobs")
                    .select("customer_name, job_name, project_code, likelihood_pct, copied_to_confirmed")
                    .eq("client_id", sbCtx.clientId)
                    .eq("tab_type", "pipeline")
                    .order("id", { ascending: true })
                    .range(from, from + PAGE_SIZE - 1);
                  if (error) return { data: rows, error };
                  if (Array.isArray(data) && data.length > 0) rows.push(...data);
                  if (!Array.isArray(data) || data.length < PAGE_SIZE) break;
                }
                return { data: rows, error: null };
              })()
              : Promise.all([
                (async () => {
                  const rows = [];
                  const PAGE_SIZE = 1000;
                  for (let from = 0; ; from += PAGE_SIZE) {
                    const { data, error } = await supabase
                      .from("pulse_jobs")
                      .select("id, customer_name, job_name, project_code")
                      .eq("client_id", sbCtx.clientId)
                      .eq("tab_type", "confirmed")
                      .order("id", { ascending: true })
                      .range(from, from + PAGE_SIZE - 1);
                    if (error) return { data: rows, error };
                    if (Array.isArray(data) && data.length > 0) rows.push(...data);
                    if (!Array.isArray(data) || data.length < PAGE_SIZE) break;
                  }
                  return { data: rows, error: null };
                })(),
                (async () => {
                  const rows = [];
                  const PAGE_SIZE = 1000;
                  for (let from = 0; ; from += PAGE_SIZE) {
                    const { data, error } = await supabase
                      .from("pulse_job_invoices")
                      .select("job_id, invoice_ref")
                      .eq("client_id", sbCtx.clientId)
                      .order("id", { ascending: true })
                      .range(from, from + PAGE_SIZE - 1);
                    if (error) return { data: rows, error };
                    if (Array.isArray(data) && data.length > 0) rows.push(...data);
                    if (!Array.isArray(data) || data.length < PAGE_SIZE) break;
                  }
                  return { data: rows, error: null };
                })(),
              ]),
          ]);

          const pipelineJobMapRel = new Map();
          const confirmedInvoicedJobsRel = new Set();
          if (mode === "Pipeline") {
            for (const j of auxRes?.data || []) {
              const code = String(j.project_code || "").trim().toLowerCase();
              const client = String(j.customer_name || "").trim().toLowerCase();
              const job = String(j.job_name || "").trim().toLowerCase();
              const info = { likely: j.likelihood_pct, copiedToConf: j.copied_to_confirmed };
              if (code) pipelineJobMapRel.set(`code:${code}`, info);
              if (client && job) pipelineJobMapRel.set(`name:${client}|${job}`, info);
            }
          } else if (Array.isArray(auxRes)) {
            const jobById = new Map((auxRes[0]?.data || []).map((j) => [j.id, j]));
            for (const inv of auxRes[1]?.data || []) {
              const ref = String(inv.invoice_ref || "").trim();
              if (!ref || ref === "0" || /PLACE-INV|MANUAL-INV/i.test(ref)) continue;
              const j = jobById.get(inv.job_id);
              if (!j) continue;
              const cCode = String(j.project_code || "").trim().toLowerCase();
              const cClient = String(j.customer_name || "").trim().toLowerCase();
              const cJob = String(j.job_name || "").trim().toLowerCase();
              if (cCode) confirmedInvoicedJobsRel.add(`code:${cCode}`);
              if (cClient && cJob) confirmedInvoicedJobsRel.add(`name:${cClient}|${cJob}`);
            }
          }

          const relAlerts = [];
          const SETTING_KEYS = ["missing_job", "client_mismatch", "job_name_mismatch", "revenue_mismatch", "direct_costs_mismatch", "start_date_mismatch", "end_date_mismatch", "likelihood_mismatch"];
          const MISMATCH_FIELD_NAMES = ["Client name", "Job name", "Revenue", "Direct costs", "Start date", "End date", "% Likelihood"];

          for (const alertType of alertTypes) {
            const isDash = alertType === "crmPipeDashDiscr" || alertType === "crmConfDashDiscr";
            const isPipe = alertType === "crmPipeDashDiscr" || alertType === "crmPipeAppDiscr";
            if ((mode === "Pipeline") !== isPipe) continue;
            const targetSide = isDash ? "app_vs_pulse" : "pulse_vs_app";
            const settingsBlock = isDash ? (isPipe ? triageSettingsRel.dashPipe : triageSettingsRel.dashConf) : (isPipe ? triageSettingsRel.crmPipe : triageSettingsRel.crmConf);

            for (const dRow of crmDisc?.rows || []) {
              if (dRow.side !== targetSide) continue;
              const f = dRow.discrepancy_flags || {};
              const app = dRow.app_snapshot || {};
              const p = dRow.pulse_snapshot || {};
              const flagValues = isDash
                ? [f.missingInDash, f.clientMismatch, f.jobNameMismatch, f.revenueMismatch, f.directCostsMismatch, f.startDateMismatch, f.endDateMismatch, f.likelihoodMismatch].map((b) => (b ? "1" : ""))
                : [f.missingInCrm, f.clientMismatch, f.jobNameMismatch, f.revenueMismatch, f.directCostsMismatch, f.startDateMismatch, f.endDateMismatch, f.statusOrLikelMismatch].map((b) => (b ? "1" : ""));

              if (!flagValues.some((v) => v === "1")) continue;
              const filteredFlags = settingsBlock
                ? flagValues.map((v, fi) => (v === "1" && settingsBlock[SETTING_KEYS[fi]] === false ? "0" : v))
                : flagValues;

              if (mode === "Confirmed") {
                filteredFlags[7] = "0";
                if (filteredFlags[1] === "1" && confirmedInvoicedJobsRel.size > 0) {
                  const shtCode = String(p.projectCode || "").trim().toLowerCase();
                  const shtClient = String(p.client || "").trim().toLowerCase();
                  const shtJob = String(p.job || "").trim().toLowerCase();
                  const crmCode = String(app.projectCode || "").trim().toLowerCase();
                  const crmClient = String(app.client || "").trim().toLowerCase();
                  const crmJob = String(app.job || "").trim().toLowerCase();
                  const isInvoiced =
                    (shtCode && confirmedInvoicedJobsRel.has(`code:${shtCode}`)) ||
                    (crmCode && confirmedInvoicedJobsRel.has(`code:${crmCode}`)) ||
                    (shtClient && shtJob && confirmedInvoicedJobsRel.has(`name:${shtClient}|${shtJob}`)) ||
                    (crmClient && crmJob && confirmedInvoicedJobsRel.has(`name:${crmClient}|${crmJob}`));
                  if (isInvoiced) filteredFlags[1] = "0";
                }
              }
              if (!filteredFlags.some((v) => v === "1")) continue;

              if (mode === "Pipeline") {
                const shtCode = String(p.projectCode || "").trim().toLowerCase();
                const shtClient = String(p.client || "").trim().toLowerCase();
                const shtJob = String(p.job || "").trim().toLowerCase();
                const crmCode = String(app.projectCode || "").trim().toLowerCase();
                const crmClient = String(app.client || "").trim().toLowerCase();
                const crmJob = String(app.job || "").trim().toLowerCase();
                const meta =
                  (shtCode ? pipelineJobMapRel.get(`code:${shtCode}`) : null) ||
                  (shtClient && shtJob ? pipelineJobMapRel.get(`name:${shtClient}|${shtJob}`) : null) ||
                  (!isDash ? null : (crmCode ? pipelineJobMapRel.get(`code:${crmCode}`) : null) || (crmClient && crmJob ? pipelineJobMapRel.get(`name:${crmClient}|${crmJob}`) : null));
                const shtLikely = p.likelihood !== undefined && String(p.likelihood).trim() !== "" ? p.likelihood : meta?.likely;
                const shtCopied = p.copiedToConfirmed !== undefined && String(p.copiedToConfirmed).trim() !== "" ? p.copiedToConfirmed : meta?.copiedToConf;
                if (isPipelineJobSuppressed(shtLikely, shtCopied)) continue;
              }

              const isNotFound = filteredFlags[0] === "1";
              const subType = isNotFound ? "not_found" : "field_mismatch";
              const mismatchFields = filteredFlags.slice(1).map((v, i) => (v === "1" ? MISMATCH_FIELD_NAMES[i] : null)).filter(Boolean);
              const row0 = 5 + (Number(dRow.row_index) || 0);
              const crmData = (isDash
                ? [app.client ?? "", app.job ?? "", app.projectCode ?? "", app.revenue ?? "", app.directCosts ?? "", app.startDate ?? "", app.endDate ?? "", app.likelihood ?? "", app.status ?? "", app.projOrRet ?? "", app.leadSource ?? "", app.dateAdded ?? "", app.productLine ?? ""]
                : [app.projectCode ?? "", app.client ?? "", app.job ?? "", app.revenue ?? "", app.directCosts ?? "", app.startDate ?? "", app.endDate ?? "", app.likelihood ?? "", app.status ?? "", app.projOrRet ?? ""]
              ).map((val, idx) => String(formatCellForDisplay("master", "CRMComp", row0, (isDash ? 23 : 150) + idx, val) ?? ""));
              const sheetData = (isDash
                ? [p.projectCode ?? "", p.client ?? "", p.job ?? "", p.revenue ?? "", p.directCosts ?? "", p.startDate ?? "", p.endDate ?? "", p.likelihood ?? "", p.copiedToConfirmed ?? ""]
                : [p.client ?? "", p.job ?? "", p.projectCode ?? "", p.revenue ?? "", p.directCosts ?? "", p.startDate ?? "", p.endDate ?? "", p.likelihood ?? "", p.copiedToConfirmed ?? "", p.dateAdded ?? "", p.leadSource ?? "", p.productLine ?? "", p.vat ?? ""]
              ).map((val, idx) => String(formatCellForDisplay("master", "CRMComp", row0, (isDash ? 40 : 135) + idx, val) ?? ""));

              relAlerts.push({
                type: "crm",
                alertType,
                subType,
                mismatchFields,
                mode,
                sheetName: "CRMComp",
                rowNumber: 7 + (Number(dRow.row_index) || 0),
                data: { crmData, sheetData, flags: filteredFlags },
              });
            }
          }

          const dashAlerts = relAlerts.filter((a) => a.alertType.endsWith("DashDiscr"));
          const getIdentityKey = (a) => {
            const isDashA = a.alertType.endsWith("DashDiscr");
            const code = String((isDashA ? a.data?.crmData?.[2] || a.data?.sheetData?.[0] : a.data?.crmData?.[0] || a.data?.sheetData?.[2]) || "").trim().toLowerCase();
            const client = String((isDashA ? a.data?.crmData?.[0] || a.data?.sheetData?.[1] : a.data?.crmData?.[1] || a.data?.sheetData?.[0]) || "").trim().toLowerCase();
            const job = String((isDashA ? a.data?.crmData?.[1] || a.data?.sheetData?.[2] : a.data?.crmData?.[2] || a.data?.sheetData?.[1]) || "").trim().toLowerCase();
            return code ? `code:${code}` : `name:${client}|${job}`;
          };
          const dashMismatchKeys = new Set(dashAlerts.filter((a) => a.subType === "field_mismatch").map(getIdentityKey));
          return relAlerts.filter((a) => !(a.alertType.endsWith("AppDiscr") && a.subType === "field_mismatch" && dashMismatchKeys.has(getIdentityKey(a))));
        }
      } catch (relCrmErr) {
        console.warn(`readCRMCompAlerts Phase7A fallback (${sbCtx.clientName}):`, relCrmErr?.message);
      }
    }
    await ensureFreshMasterComparisons(sheets, { spreadsheetId: masterSheetId || spreadsheetId });
    let triageSettings = null;
    let currentB2 = null;
    const dcaSheetId = masterSheetId || spreadsheetId;
    try {
      const batchResp = await withRetry(() => sheets.spreadsheets.values.batchGet({
        spreadsheetId: dcaSheetId,
        ranges: ["DataChgAlert!C59:C66", "DataChgAlert!F59:F66", "DataChgAlert!C72:C79", "DataChgAlert!F72:F79", "KeyInfo!Q8:Q9", "DataChgAlert!B4:I4", "CRMComp!B2"]
      }));
      const ranges = batchResp.data.valueRanges || [];
      const crmToolVal = String(ranges[4]?.values?.[0]?.[0] || "").trim();
      const crmModeVal = String(ranges[4]?.values?.[1]?.[0] || "").trim();
      currentB2 = String(ranges[6]?.values?.[0]?.[0] || "").trim();
      if (!hasActiveCrmIntegration(crmToolVal)) {
        console.log(`  ⏭ Client has no active CRM integration ("${crmToolVal || "None"}") - skipping CRMComp alerts.`);
        return [];
      }
      if (mode === "Confirmed" && crmModeVal.toLowerCase() !== "pipeandconf" && crmModeVal.toLowerCase() !== "confirmed") {
        console.log(`  ⏭ Client CRM scope is "${crmModeVal || "Pipeline"}" (Pipeline-only) - skipping Confirmed CRMComp alerts.`);
        return [];
      }
      const liveLocks = await checkAllGASLocks(sheets, dcaSheetId, ranges[5]?.values || []);
      if (liveLocks.crm?.locked) {
        console.log(`  ⏭ GAS CRM sequence is currently active - skipping CRMComp alert read (${mode}) to avoid mutating CRMComp!B2.`);
        return [];
      }
      const SETTING_ROWS = ["missing_job", "client_mismatch", "job_name_mismatch", "revenue_mismatch",
        "direct_costs_mismatch", "start_date_mismatch", "end_date_mismatch", "likelihood_mismatch"];
      const parseSettings = (vals) => {
        const s = {};
        SETTING_ROWS.forEach((k, i) => { const v = String((vals[i] || [])[0] || "").trim().toLowerCase(); s[k] = v !== "ignore"; });
        return s;
      };
      triageSettings = { dashPipe: parseSettings(ranges[0]?.values || []), dashConf: parseSettings(ranges[1]?.values || []), crmPipe: parseSettings(ranges[2]?.values || []), crmConf: parseSettings(ranges[3]?.values || []) };
    } catch (e) { }

    await setCRMMode(sheets, spreadsheetId, mode, currentB2);
    const alerts = [];
    let dashData = [];
    let appData = [];
    let pipelineCalcsData = [];
    let confCalcsData = [];
    try {
      const rangesToFetch = ["CRMComp!X6:BF1000", "CRMComp!EF6:FL1000"];
      if (mode === "Pipeline") {
        rangesToFetch.push("CRMComp!DM6:DU1000");
      } else if (mode === "Confirmed") {
        rangesToFetch.push("ConfCalcs!A1:BE5000");
      }
      const batchResp = await withRetry(() => sheets.spreadsheets.values.batchGet({
        spreadsheetId, ranges: rangesToFetch, valueRenderOption: "FORMATTED_VALUE"
      }));
      dashData = batchResp.data.valueRanges[0]?.values || [];
      appData = batchResp.data.valueRanges[1]?.values || [];
      if (mode === "Pipeline") {
        pipelineCalcsData = batchResp.data.valueRanges[2]?.values || [];
      } else if (mode === "Confirmed") {
        confCalcsData = batchResp.data.valueRanges[2]?.values || [];
      }
    } catch (e) { }

    const pipelineJobMap = new Map();
    if (mode === "Pipeline") {
      const addRowToMap = (row) => {
        if (!row || row.length === 0) return;
        const pClient = String(row[0] || "").trim().toLowerCase();
        const pJob = String(row[1] || "").trim().toLowerCase();
        const pCode = String(row[2] || "").trim().toLowerCase();
        const pLikely = row[7];
        const pCopied = row[8];
        const info = { likely: pLikely, copiedToConf: pCopied };
        if (pCode) pipelineJobMap.set(`code:${pCode}`, info);
        if (pClient && pJob) pipelineJobMap.set(`name:${pClient}|${pJob}`, info);
      };
      pipelineCalcsData.forEach(addRowToMap);
      appData.forEach(addRowToMap);
    }

    const confirmedInvoicedJobs = new Set();
    if (mode === "Confirmed" && confCalcsData.length > 1) {
      const ccHeaders = (confCalcsData[0] || []).map(h => String(h ?? "").replace(/\s+/g, " ").trim().toLowerCase());
      const findCcHdr = (candidates, fallbackIdx) => {
        for (const c of candidates) {
          const idx = ccHeaders.indexOf(c);
          if (idx >= 0) return idx;
        }
        return fallbackIdx;
      };
      const colClient = findCcHdr(["client"], 0);
      const colJob = findCcHdr(["job name", "job"], 1);
      const colCode = findCcHdr(["project code", "code"], 2);
      const colRev = findCcHdr(["revenue (proj total / ongoing pm) - excl vat", "job revenue", "revenue"], 32);
      const colStart = findCcHdr(["start date", "date job will start"], 37);
      const colInv1 = findCcHdr(["inv 1 ref"], 42);
      const colInv2 = findCcHdr(["inv 2 ref"], 49);
      const colInv3 = findCcHdr(["inv 3 ref"], 56);

      let activeBlock = null;
      for (let r = 1; r < confCalcsData.length; r++) {
        const ccRow = confCalcsData[r];
        if (!ccRow || ccRow.length === 0) continue;
        const ccClient = String(ccRow[colClient] ?? "").trim().toLowerCase();
        const ccJob = String(ccRow[colJob] ?? "").trim().toLowerCase();
        const ccCode = String(ccRow[colCode] ?? "").trim().toLowerCase();
        if (!ccClient && !ccJob && !ccCode) continue;

        const ccRev = parseFloat(String(ccRow[colRev] ?? "").replace(/[^0-9.-]/g, "")) || 0;
        const ccStart = String(ccRow[colStart] ?? "").trim();
        const isChildRow = Boolean(
          activeBlock &&
          ccClient === activeBlock.client &&
          ccJob === activeBlock.job &&
          ccRev === 0 &&
          ccStart === ""
        );
        if (!isChildRow) {
          activeBlock = { client: ccClient, job: ccJob, code: ccCode };
        } else if (!activeBlock.code && ccCode) {
          activeBlock.code = ccCode;
        }

        const hasRealInvoice = [colInv1, colInv2, colInv3].some((cIdx) => {
          const ref = String(ccRow[cIdx] ?? "").trim();
          return ref !== "" && ref !== "0" && !/PLACE-INV|MANUAL-INV/i.test(ref);
        });
        if (hasRealInvoice) {
          if (activeBlock.code) confirmedInvoicedJobs.add(`code:${activeBlock.code}`);
          if (activeBlock.client && activeBlock.job) {
            confirmedInvoicedJobs.add(`name:${activeBlock.client}|${activeBlock.job}`);
          }
        }
      }
    }

    for (const alertType of alertTypes) {
      let dataRange, crmDataCols, sheetDataCols, flagCols, flagStartIdx;
      const isDash = alertType === "crmPipeDashDiscr" || alertType === "crmConfDashDiscr";
      const isPipe = alertType === "crmPipeDashDiscr" || alertType === "crmPipeAppDiscr";
      const settingsBlock = triageSettings ? (isDash ? (isPipe ? triageSettings.dashPipe : triageSettings.dashConf) : (isPipe ? triageSettings.crmPipe : triageSettings.crmConf)) : null;

      if (mode === "Pipeline") {
        if (alertType === "crmPipeDashDiscr") {
          dataRange = "CRMComp!X6:BF1000"; crmDataCols = [0, 13]; sheetDataCols = [17, 26]; flagCols = [27, 35]; flagStartIdx = 27;
        } else if (alertType === "crmPipeAppDiscr") {
          dataRange = "CRMComp!EF6:FL1000"; sheetDataCols = [0, 13]; crmDataCols = [15, 25]; flagCols = [25, 33]; flagStartIdx = 25;
        }
      } else if (mode === "Confirmed") {
        if (alertType === "crmConfDashDiscr") {
          dataRange = "CRMComp!X6:BF1000"; crmDataCols = [0, 13]; sheetDataCols = [17, 26]; flagCols = [27, 35]; flagStartIdx = 27;
        } else if (alertType === "crmConfAppDiscr") {
          dataRange = "CRMComp!EF6:FL1000"; sheetDataCols = [0, 13]; crmDataCols = [15, 25]; flagCols = [25, 33]; flagStartIdx = 25;
        }
      }

      if (!dataRange) continue;
      let rows = [];
      if (dataRange.includes("X6:BF")) rows = dashData;
      else if (dataRange.includes("EF6:FL")) rows = appData;

      if (rows.length === 0) {
        try {
          const dataResponse = await withRetry(() => sheets.spreadsheets.values.get({ spreadsheetId, range: dataRange, valueRenderOption: "FORMATTED_VALUE" }));
          rows = dataResponse.data.values || [];
        } catch (e) { continue; }
      }

      for (let rowIdx = 0; rowIdx < rows.length; rowIdx++) {
        const row = rows[rowIdx];
        if (!row || row.length === 0) continue;
        const flagValues = [0, 1, 2, 3, 4, 5, 6, 7].map(i => String(row[flagStartIdx + i] || "").trim());
        if (!flagValues.some(v => v === "1")) continue;
        const SETTING_KEYS = ["missing_job", "client_mismatch", "job_name_mismatch", "revenue_mismatch", "direct_costs_mismatch", "start_date_mismatch", "end_date_mismatch", "likelihood_mismatch"];
        const filteredFlags = settingsBlock ? flagValues.map((v, fi) => {
          if (v !== "1") return v;
          const sk = SETTING_KEYS[fi];
          return (sk && settingsBlock[sk] === false) ? "0" : v;
        }) : flagValues;
        // Confirmed mode suppression rule:
        // Confirmed jobs are already won and do not track likelihood in Confirmed tab;
        // also suppress CRM client_mismatch when the Confirmed job block already has a real linked invoice (Xero client name takes precedence).
        if (mode === "Confirmed") {
          filteredFlags[7] = "0";
          if (filteredFlags[1] === "1" && confirmedInvoicedJobs.size > 0) {
            let shtCode = "", shtClient = "", shtJob = "", crmCode = "", crmClient = "", crmJob = "";
            if (alertType === "crmConfAppDiscr") {
              shtClient = String(row[0] || "").trim().toLowerCase();
              shtJob = String(row[1] || "").trim().toLowerCase();
              shtCode = String(row[2] || "").trim().toLowerCase();
              crmCode = String(row[15] || "").trim().toLowerCase();
              crmClient = String(row[16] || "").trim().toLowerCase();
              crmJob = String(row[17] || "").trim().toLowerCase();
            } else if (alertType === "crmConfDashDiscr") {
              crmClient = String(row[0] || "").trim().toLowerCase();
              crmJob = String(row[1] || "").trim().toLowerCase();
              crmCode = String(row[2] || "").trim().toLowerCase();
              shtCode = String(row[17] || "").trim().toLowerCase();
              shtClient = String(row[18] || "").trim().toLowerCase();
              shtJob = String(row[19] || "").trim().toLowerCase();
            }
            const isInvoiced =
              (shtCode && confirmedInvoicedJobs.has(`code:${shtCode}`)) ||
              (crmCode && confirmedInvoicedJobs.has(`code:${crmCode}`)) ||
              (shtClient && shtJob && confirmedInvoicedJobs.has(`name:${shtClient}|${shtJob}`)) ||
              (crmClient && crmJob && confirmedInvoicedJobs.has(`name:${crmClient}|${crmJob}`));
            if (isInvoiced) {
              filteredFlags[1] = "0";
            }
          }
        }
        if (!filteredFlags.some(v => v === "1")) continue;

        // Pipeline CRM suppression rule:
        // Do not raise any alert if the job in the Pipeline tab has:
        // a) 0% likelihood, or
        // b) "copied to confirmed tab" says "Yes" (regardless of % likelihood)
        if (mode === "Pipeline") {
          if (alertType === "crmPipeAppDiscr") {
            const shtCode = String(row[2] || "").trim().toLowerCase();
            const shtClient = String(row[0] || "").trim().toLowerCase();
            const shtJob = String(row[1] || "").trim().toLowerCase();
            const meta = (shtCode ? pipelineJobMap.get(`code:${shtCode}`) : null)
              || (shtClient && shtJob ? pipelineJobMap.get(`name:${shtClient}|${shtJob}`) : null);
            const shtLikely = (row[7] !== undefined && String(row[7]).trim() !== "") ? row[7] : meta?.likely;
            const shtCopied = (row[8] !== undefined && String(row[8]).trim() !== "") ? row[8] : meta?.copiedToConf;
            if (isPipelineJobSuppressed(shtLikely, shtCopied)) {
              continue;
            }
          } else if (alertType === "crmPipeDashDiscr") {
            const shtCode = String(row[17] || "").trim().toLowerCase();
            const shtClient = String(row[18] || "").trim().toLowerCase();
            const shtJob = String(row[19] || "").trim().toLowerCase();
            const crmCode = String(row[2] || "").trim().toLowerCase();
            const crmClient = String(row[0] || "").trim().toLowerCase();
            const crmJob = String(row[1] || "").trim().toLowerCase();

            const meta = (shtCode ? pipelineJobMap.get(`code:${shtCode}`) : null)
              || (shtClient && shtJob ? pipelineJobMap.get(`name:${shtClient}|${shtJob}`) : null)
              || (crmCode ? pipelineJobMap.get(`code:${crmCode}`) : null)
              || (crmClient && crmJob ? pipelineJobMap.get(`name:${crmClient}|${crmJob}`) : null);

            const shtLikely = (row[24] !== undefined && String(row[24]).trim() !== "") ? row[24] : meta?.likely;
            const shtCopied = meta?.copiedToConf;
            if (isPipelineJobSuppressed(shtLikely, shtCopied)) {
              continue;
            }
          }
        }

        const isNotFound = filteredFlags[0] === "1";
        const mismatchFlags = filteredFlags.slice(1);
        const subType = isNotFound ? "not_found" : "field_mismatch";
        const MISMATCH_FIELD_NAMES = ["Client name", "Job name", "Revenue", "Direct costs", "Start date", "End date", "% Likelihood"];
        const mismatchFields = mismatchFlags.map((v, i) => v === "1" ? MISMATCH_FIELD_NAMES[i] : null).filter(Boolean);
        const padSlice = (arr, start, end) => {
          const slice = arr.slice(start, end);
          const len = end - start;
          while (slice.length < len) slice.push("");
          return slice;
        };
        alerts.push({
          type: "crm", alertType, subType, mismatchFields, mode, sheetName: "CRMComp", rowNumber: 7 + rowIdx,
          data: { crmData: padSlice(row, crmDataCols[0], crmDataCols[1]), sheetData: padSlice(row, sheetDataCols[0], sheetDataCols[1]), flags: filteredFlags },
        });
      }
    }

    const dashAlerts = alerts.filter(a => a.alertType.endsWith("DashDiscr"));
    const getIdentityKey = (a) => {
      let code = "", client = "", job = "";
      if (a.alertType.endsWith("DashDiscr")) {
        code = String(a.data?.crmData?.[2] || a.data?.sheetData?.[0] || "").trim().toLowerCase();
        client = String(a.data?.crmData?.[0] || a.data?.sheetData?.[1] || "").trim().toLowerCase();
        job = String(a.data?.crmData?.[1] || a.data?.sheetData?.[2] || "").trim().toLowerCase();
      } else {
        code = String(a.data?.crmData?.[0] || a.data?.sheetData?.[2] || "").trim().toLowerCase();
        client = String(a.data?.crmData?.[1] || a.data?.sheetData?.[0] || "").trim().toLowerCase();
        job = String(a.data?.crmData?.[2] || a.data?.sheetData?.[1] || "").trim().toLowerCase();
      }
      return code ? `code:${code}` : `name:${client}|${job}`;
    };

    const dashMismatchKeys = new Set(dashAlerts.filter(a => a.subType === "field_mismatch").map(getIdentityKey));
    const filteredAlerts = alerts.filter(a => {
      if (a.alertType.endsWith("AppDiscr") && a.subType === "field_mismatch") {
        if (dashMismatchKeys.has(getIdentityKey(a))) return false;
      }
      return true;
    });

    return filteredAlerts;
  } catch (error) {
    throw error;
  }
}

export async function handleDebugCompareTriage(req, res, sheets) {
  const { clientSheetId, masterSheetId, clientName: debugClientName, automationCommanderSheetId } = req.body;
  if (!clientSheetId || !masterSheetId || !debugClientName || !automationCommanderSheetId) {
    return res.status(400).json({ success: false, error: "Missing required fields" });
  }
  try {
    const debugSheetIdClean = extractSheetIdFromUrl(masterSheetId) || masterSheetId;
    const clientFlags = req.body.clientFlags || {};

    const invAlerts = clientFlags.invoiceDashboardDiscr
      ? await readInvCompAlerts(sheets, debugSheetIdClean).catch(e => { console.log(`  ⚠ InvComp read error: ${e.message}`); return []; })
      : [];
    const dirAlerts = (clientFlags.contractorsDashboardDiscr || clientFlags.passThroughDashboardDiscr || clientFlags.expenseDashboardDiscr)
      ? await readDirCompAlerts(sheets, debugSheetIdClean).catch(e => { console.log(`  ⚠ DirComp read error: ${e.message}`); return []; })
      : [];

    const pipeFlags = ["crmPipeDashDiscr", "crmPipeAppDiscr"].filter(f => clientFlags[f]);
    const crmPipeAlerts = pipeFlags.length > 0
      ? await readCRMCompAlerts(sheets, debugSheetIdClean, "Pipeline", pipeFlags, debugSheetIdClean)
        .catch(e => { console.log(`  ⚠ CRMComp Pipeline read error: ${e.message}`); return []; })
      : [];

    const confFlags = ["crmConfDashDiscr", "crmConfAppDiscr"].filter(f => clientFlags[f]);
    const crmConfAlerts = confFlags.length > 0
      ? await readCRMCompAlerts(sheets, debugSheetIdClean, "Confirmed", confFlags, debugSheetIdClean)
        .catch(e => { console.log(`  ⚠ CRMComp Confirmed read error: ${e.message}`); return []; })
      : [];

    invAlerts.forEach(a => { a.clientName = debugClientName; a.clientId = clientSheetId; a.flagType = a.flagType || "invoiceDashboardDiscr"; });
    dirAlerts.forEach(a => { a.clientName = debugClientName; a.clientId = clientSheetId; a.flagType = a.flagType || "contractorsDashboardDiscr"; });
    crmPipeAlerts.forEach(a => { a.clientName = debugClientName; a.clientId = clientSheetId; if (!a.flagType) a.flagType = a.alertType || "crmPipeAppDiscr"; });
    crmConfAlerts.forEach(a => { a.clientName = debugClientName; a.clientId = clientSheetId; a.masterSheetId; if (!a.flagType) a.flagType = a.alertType || "crmConfAppDiscr"; });

    const allDebugAlerts = [...invAlerts, ...dirAlerts, ...crmPipeAlerts, ...crmConfAlerts];
    allDebugAlerts.forEach(a => { a.fingerprintHash = buildAlertFingerprint(a); });

    await ensureAlertMemoryTab(sheets, automationCommanderSheetId);
    const memoryRows = await readAlertMemory(sheets, automationCommanderSheetId);
    const clientMemory = memoryRows.filter(r => r.clientName === debugClientName);

    const handledStatuses = new Set(["ignored", "task", "superseded", "accepted"]);
    const handledHashes = new Set(clientMemory.filter(r => handledStatuses.has(r.status)).map(r => r.fingerprintHash).filter(Boolean));
    const cachedHashes = new Set(clientMemory.filter(r => r.status === "cached").map(r => r.fingerprintHash).filter(Boolean));

    const report = allDebugAlerts.map(a => {
      const fp = a.fingerprintHash;
      const memRow = clientMemory.find(r => r.fingerprintHash === fp);
      const parts = [a.type || "", a.flagType || a.alertType || ""];
      if (a.data?.accounting) parts.push(JSON.stringify(normaliseArrayForFingerprint(a.data.accounting)));
      if (a.data?.confirmed) parts.push(JSON.stringify(normaliseArrayForFingerprint(a.data.confirmed)));
      if (a.data?.crmData) parts.push(JSON.stringify(normaliseArrayForFingerprint(a.data.crmData)));
      if (a.data?.sheetData) parts.push(JSON.stringify(normaliseArrayForFingerprint(a.data.sheetData)));
      if (a.data?.flags) parts.push(JSON.stringify(normaliseArrayForFingerprint(a.data.flags)));
      const rawFp = parts.join("|");
      return {
        type: a.type,
        flagType: a.flagType || a.alertType,
        summary: a.summary?.summary || JSON.stringify(a.summary || {}).slice(0, 100),
        fingerprintHash: fp,
        amStatus: memRow ? memRow.status : "NOT_IN_AM",
        wouldBeFiltered: handledHashes.has(fp),
        rawFingerprint: rawFp.slice(0, 400),
      };
    });

    const generatedHashes = new Set(allDebugAlerts.map(a => a.fingerprintHash));
    const unmatchedMemory = clientMemory
      .filter(r => r.fingerprintHash && !generatedHashes.has(r.fingerprintHash))
      .map(r => ({
        fingerprintHash: r.fingerprintHash,
        status: r.status,
        alertType: r.alertType,
        alertSummary: (r.alertSummary || "").slice(0, 100),
      }));

    const allMemoryHashes = new Set(memoryRows.map(r => r.fingerprintHash).filter(Boolean));
    const notInAnyAM = allDebugAlerts
      .filter(a => !allMemoryHashes.has(a.fingerprintHash))
      .map(a => a.fingerprintHash);
    const inOtherClient = allDebugAlerts
      .filter(a => allMemoryHashes.has(a.fingerprintHash) && !clientMemory.find(r => r.fingerprintHash === a.fingerprintHash))
      .map(a => {
        const amRow = memoryRows.find(r => r.fingerprintHash === a.fingerprintHash);
        return { hash: a.fingerprintHash, flagType: a.flagType, storedClientName: amRow?.clientName, status: amRow?.status };
      });

    console.log(`  🔬 debug_compare_triage: ${allDebugAlerts.length} generated, ${clientMemory.length} in AM, ${unmatchedMemory.length} unmatched AM entries`);

    return res.status(200).json({
      success: true,
      clientName: debugClientName,
      summary: {
        generated: allDebugAlerts.length,
        inv: invAlerts.length,
        dir: dirAlerts.length,
        crmPipe: crmPipeAlerts.length,
        crmConf: crmConfAlerts.length,
        alertMemoryTotal: clientMemory.length,
        wouldBeFiltered: report.filter(r => r.wouldBeFiltered).length,
        wouldPassThrough: report.filter(r => !r.wouldBeFiltered).length,
        notInAlertMemory: report.filter(r => r.amStatus === "NOT_IN_AM").length,
        unmatchedAlertMemoryEntries: unmatchedMemory.length,
        notInAnyAlertMemory: notInAnyAM.length,
        foundUnderDifferentClient: inOtherClient.length,
      },
      generatedAlerts: report,
      unmatchedAlertMemoryEntries: unmatchedMemory,
      notInAnyAlertMemory: notInAnyAM,
      foundUnderDifferentClient: inOtherClient,
    });
  } catch (err) {
    console.error("❌ debug_compare_triage error:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
}

export async function handleDebugTriageState(req, res, sheets) {
  const { clientName, automationCommanderSheetId: acId } = req.body;
  if (!acId) return res.status(400).json({ success: false, error: "Missing automationCommanderSheetId" });
  try {
    await ensureAlertMemoryTab(sheets, acId);
    const allMemoryRows = await readAlertMemory(sheets, acId);
    const clientMemory = clientName ? allMemoryRows.filter(r => r.clientName === clientName) : allMemoryRows;
    const memorySummary = clientMemory
      .filter(r => r.alertType !== "flag_cleared")
      .map(r => ({
        hash: r.fingerprintHash,
        alertType: r.alertType,
        status: r.status,
        category: r.category || "MISSING",
        hasOptions: !!r.cachedOptionsJSON,
        summary: r.alertSummary?.slice(0, 60),
        ignoreReason: r.ignoreReason || "",
      }));

    const flagClearedRows = allMemoryRows
      .filter(r => r.alertType === "flag_cleared" && (!clientName || r.clientName === clientName))
      .sort((a, b) => new Date(b.lastSeen || 0) - new Date(a.lastSeen || 0))
      .slice(0, 5)
      .map(r => {
        let snap = {};
        try { snap = JSON.parse(r.dataSnapshot || "{}"); } catch (e) { }
        return {
          clientName: r.clientName,
          clearedAt: snap.clearedAt || r.lastSeen,
          clearedGroups: snap.clearedGroups,
          clearedCols: snap.clearedCols,
        };
      });

    const preRaw = await redisClient.get(PRECOMPUTED_KEY);
    let precompSummary = null;
    if (preRaw) {
      const pre = JSON.parse(preRaw);
      const preAlerts = (pre.alerts || []).filter(a => !clientName || a.clientName === clientName);
      const preClients = (pre.clientsWithFlags || []).filter(c => !clientName || c.clientName === clientName);
      const preNoAction = (pre.noActionAlerts || []).filter(na => !clientName || na.clientName === clientName || na.clientId === preClients[0]?.masterSheetId);
      precompSummary = {
        computedAt: pre.computedAt,
        totalAlerts: pre.totalAlerts,
        clientAlerts: preAlerts.map(a => ({
          type: a.type,
          flagType: a.flagType || a.alertType,
          subType: a.subType,
          fingerprint: a.fingerprintHash,
          rowNumber: a.rowNumber,
        })),
        clientNoAction: preNoAction.map(na => ({
          flagType: na.flagType,
          hash: na.fingerprintHash,
          hasAnalysis: !!na.analysisResult,
        })),
        clientFlags: preClients.map(c => ({
          clientName: c.clientName,
          flags: Object.entries(c.flags || {}).filter(([, v]) => v).map(([k]) => k),
        })),
      };
    }

    console.log(`debug_triage_state: ${clientMemory.length} AlertMemory rows, precomp=${!!preRaw}`);
    return res.status(200).json({
      success: true,
      clientName,
      alertMemory: {
        totalRows: allMemoryRows.length,
        clientRows: memorySummary,
        flagClearedRecords: flagClearedRows,
        statusCounts: allMemoryRows.reduce((acc, r) => { acc[r.status] = (acc[r.status] || 0) + 1; return acc; }, {}),
      },
      precomputed: precompSummary,
    });
  } catch (err) {
    console.error("❌ debug_triage_state error:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
}

export async function handleCleanupAlertMemory(req, res, sheets) {
  const { automationCommanderSheetId: acId, force = false } = req.body;
  if (!acId) return res.status(400).json({ success: false, error: "Missing automationCommanderSheetId" });
  try {
    await ensureAlertMemoryTab(sheets, acId);
    console.log(`cleanup_alert_memory: Triggering compactAlertMemory for ${acId} (force=${force})`);
    const result = await compactAlertMemory(sheets, acId, { force });
    return res.status(200).json({
      success: true,
      ...result
    });
  } catch (err) {
    console.error("❌ cleanup_alert_memory error:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
}

export async function handleRehashAlertMemory(req, res, sheets) {
  const { automationCommanderSheetId: acId } = req.body;
  if (!acId) return res.status(400).json({ success: false, error: "Missing automationCommanderSheetId" });
  try {
    await ensureAlertMemoryTab(sheets, acId);
    const memoryRows = await readAlertMemory(sheets, acId);

    const supersededWithReason = memoryRows.filter(r => r.status === "superseded" && r.ignoreReason);
    const sigKey = (r) => `${r.clientName}|${r.alertType}|${(r.alertSummary || "").slice(0, 40)}`;
    const now = new Date().toISOString();

    const reasonBySig = {};
    for (const sup of supersededWithReason) {
      const sig = sigKey(sup);
      if (!reasonBySig[sig]) reasonBySig[sig] = sup.ignoreReason;
    }

    const promotions = [];
    for (const row of memoryRows) {
      if (row.status !== "cached") continue;
      const sig = sigKey(row);
      if (reasonBySig[sig]) {
        promotions.push({ row, ignoreReason: reasonBySig[sig] });
      }
    }

    let promoted = 0;
    if (promotions.length > 0) {
      for (const { row, ignoreReason } of promotions) {
        await updateAlertMemoryRow(sheets, acId, row.rowIndex, {
          ...row,
          status: "ignored",
          ignoreReason,
          lastSeen: now,
          lastRechecked: row.lastRechecked || now,
        });
        promoted++;
      }
    }

    const priority = (status) => {
      if (status === "ignored" || status === "accepted" || status === "task") return 3;
      if (status === "cached") return 2;
      return 1;
    };
    const freshRows = await readAlertMemory(sheets, acId);
    const byHash = {};
    for (const row of freshRows) {
      if (!row.fingerprintHash) continue;
      if (!byHash[row.fingerprintHash]) byHash[row.fingerprintHash] = [];
      byHash[row.fingerprintHash].push(row);
    }
    const toDelete = [];
    for (const rows of Object.values(byHash)) {
      if (rows.length <= 1) continue;
      rows.sort((a, b) => {
        const pd = priority(b.status) - priority(a.status);
        if (pd !== 0) return pd;
        return new Date(b.lastSeen || 0) - new Date(a.lastSeen || 0);
      });
      for (let i = 1; i < rows.length; i++) toDelete.push(rows[i].rowIndex);
    }
    if (toDelete.length > 0) await deleteAlertMemoryRows(sheets, acId, toDelete);

    console.log(`rehash_alert_memory: promoted ${promoted} cached→ignored, deleted ${toDelete.length} duplicates`);
    return res.status(200).json({
      success: true,
      promoted,
      duplicatesRemoved: toDelete.length,
      totalRows: memoryRows.length,
    });
  } catch (err) {
    console.error("❌ rehash_alert_memory error:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
}

export async function handleRehashIgnoredAlerts(req, res, sheets) {
  const { automationCommanderSheetId: rawAcId } = req.body || {};
  const acId = rawAcId || getCanonicalAcSheetId();
  const supaControlPlane = await isSupabaseControlPlaneActive().catch(() => false);
  const sb = getSupabaseAdmin();
  if (!acId && !supaControlPlane) return res.status(400).json({ success: false, error: "Missing automationCommanderSheetId" });
  try {
    const memoryRows = await readAlertMemory(sheets, acId);
    const ignoredRows = memoryRows.filter(r => r.status === "ignored");
    if (ignoredRows.length === 0) return res.status(200).json({ success: true, updated: 0, message: "No ignored rows to update" });

    // Get all clients so we can read their comparison tabs (Supabase primary, AC sheet fallback)
    let clientTargets = [];
    if (supaControlPlane && sb) {
      const { data: dbClients } = await sb
        .from("clients")
        .select("client_name, normalized_key, status, metadata, client_sheet_id, master_sheet_id, master_mode")
        .order("client_name", { ascending: true });
      clientTargets = (dbClients || [])
        .filter((c) => {
          const st = String(c?.metadata?.statusOverride || c?.status || "live").trim().toLowerCase();
          return c.client_name && st !== "inactive" && st !== "archived" && st !== "suspended" && (c.client_sheet_id || c.master_sheet_id);
        })
        .map((c) => {
          const clientNameVal = String(c.client_name).trim();
          const normKey = String(c.normalized_key || clientNameVal.toLowerCase().replace(/[^a-z0-9_-]/g, "_")).trim();
          return {
            clientName: clientNameVal,
            clientSheetId: extractSheetIdFromUrl(c.client_sheet_id) || String(c.client_sheet_id || "").trim(),
            masterSheetId:
              extractSheetIdFromUrl(c.master_sheet_id) ||
              String(c.master_sheet_id || "").trim() ||
              (c.master_mode === "supabase" && normKey ? `sb-master-${normKey}` : ""),
          };
        });
    }

    if (clientTargets.length === 0 && sheets && acId) {
      const flagResp = await sheets.spreadsheets.values.get({
        spreadsheetId: acId,
        range: "AutoUpdates!A2:M100",
        valueRenderOption: "UNFORMATTED_VALUE",
      });
      clientTargets = (flagResp.data.values || [])
        .slice(1)
        .filter(r => r[0] && (r[11] || r[12]))
        .map(r => ({
          clientName: String(r[0] || "").trim(),
          clientSheetId: extractSheetIdFromUrl(String(r[11] || "")) || String(r[11] || ""),
          masterSheetId: extractSheetIdFromUrl(String(r[12] || "")) || String(r[12] || ""),
        }));
    }

    // Build map of alertSummary → fresh fingerprint by reading each client's InvComp
    const freshHashByInvNo = {}; // invoiceNo → { hash, clientName }
    for (const cr of clientTargets) {
      const { clientName, masterSheetId, clientSheetId } = cr;
      const targetMasterId = masterSheetId || clientSheetId;
      if (!targetMasterId) continue;
      try {
        const alerts = await readInvCompAlerts(sheets, targetMasterId);
        for (const alert of alerts) {
          alert.fingerprintHash = buildAlertFingerprint(alert);
          const invNo = alert.summary?.invoiceNo || "";
          if (invNo) freshHashByInvNo[`${clientName}|${invNo}`] = alert.fingerprintHash;
        }
      } catch (e) { /* skip client on error */ }
    }

    // Match ignored rows to fresh hashes and update
    let updated = 0;
    for (const row of ignoredRows) {
      const invMatch = (row.alertSummary || "").match(/Invoice\s+#?(\S+)/i);
      if (!invMatch) continue;
      const key = `${row.clientName}|${invMatch[1]}`;
      const freshHash = freshHashByInvNo[key];
      if (freshHash && freshHash !== row.fingerprintHash) {
        console.log(`  Rehashing "${row.clientName}" inv ${invMatch[1]}: ${row.fingerprintHash} → ${freshHash}`);
        await updateAlertMemoryRow(sheets, acId, row.rowIndex, {
          ...row,
          fingerprintHash: freshHash,
        });
        updated++;
      }
    }
    console.log(`  ✅ rehash_ignored_alerts: ${updated} updated of ${ignoredRows.length} ignored rows`);
    return res.status(200).json({ success: true, updated, total: ignoredRows.length });
  } catch (err) {
    console.error("❌ rehash_ignored_alerts:", err);
    return res.status(500).json({ success: false, error: err.message });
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
    let raw = null;
    let tRedis = 0;
    if (redisClient && !redisClient.isOpen) {
      await ensureRedisConnected(1000).catch(() => false);
    }
    if (!bustCache && _precomputedMemoryCache && (Date.now() - _precomputedCachedAt < 60000)) {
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
        raw = _precomputedMemoryCache;
      } else {
        _precomputedMemoryCache = null;
        _precomputedMemoryVer = null;
      }
    }
    if (raw === null && redisClient?.isOpen) {
      const t0 = Date.now();
      const [fetchedRaw, remoteVer] = await redisClient.mGet([PRECOMPUTED_KEY, PRECOMPUTED_VER_KEY]);
      raw = fetchedRaw;
      tRedis = Date.now() - t0;
      if (raw) {
        _precomputedMemoryCache = raw;
        _precomputedMemoryVer = remoteVer ? String(remoteVer) : "0";
        _precomputedCachedAt = Date.now();
      }
    }
    if (!raw) {
      console.log(`  No precomputed data found (${tRedis}ms)`);
      const systemHealth = isAdminSession ? await getSystemHealthSummary().catch(() => null) : null;
      return res.status(200).json({
        success: true,
        available: false,
        ...(isAdminSession && systemHealth ? { systemHealth } : {}),
      });
    }

    const data = JSON.parse(raw);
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
      const status = handledMap[hash];
      if (!status) return true;
      return status === "cached" || status === "pending_automation";
    });

    const filteredProactive = (data.proactiveAlerts || []).filter(alert => {
      if (isClientExcluded(alert.clientName)) return false;
      const hash = alert.fingerprintHash || createHash("sha256").update(alert.alertKey || "").digest("hex").substring(0, 16);
      let status = handledMap[hash];
      if (!status && alert.legacyAlertKey) {
        const legacyHash = createHash("sha256").update(alert.legacyAlertKey).digest("hex").substring(0, 16);
        status = handledMap[legacyHash];
      }
      if (!status) return true;
      return status === "cached" || status === "pending_automation";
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
      return status === "cached" || status === "pending_automation";
    });

    let scopedAlerts = filteredAlerts;
    let scopedProactive = filteredProactive;
    let scopedNoAction = filteredNoAction;

    if (sessionUser && !sessionUser.isAdmin) {
      const assignedList = Array.isArray(sessionUser.assignedClients) ? sessionUser.assignedClients : [];
      const allowSalaries = canViewSalariesAndDividends(sessionUser);
      const isAllowedAlert = a => {
        const aType = a.alertType || a.flagType || a.type;
        if (!allowSalaries && aType === "salary_forecast_in_actual_month") return false;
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
        const txId = alert.summary?.transactionId || alert.summary?.appId || alert.summary?.reference || alert.summary?.id;
        if (txId !== undefined && txId !== null && txId !== "") {
          if (!activeExpenseIdsByClient[key]) activeExpenseIdsByClient[key] = [];
          const s = String(txId).trim();
          const clean = s.replace(/^#/, "");
          activeExpenseIdsByClient[key].push(s);
          if (clean !== s) activeExpenseIdsByClient[key].push(clean);
          if (flagKey === "passThroughDashboardDiscr") {
            if (!activePassThroughExpenseIdsByClient[key]) activePassThroughExpenseIdsByClient[key] = [];
            activePassThroughExpenseIdsByClient[key].push(s);
            if (clean !== s) activePassThroughExpenseIdsByClient[key].push(clean);
          } else {
            if (!activeContractorExpenseIdsByClient[key]) activeContractorExpenseIdsByClient[key] = [];
            activeContractorExpenseIdsByClient[key].push(s);
            if (clean !== s) activeContractorExpenseIdsByClient[key].push(clean);
          }
        }
      }
      if (flagKey === "invoiceDashboardDiscr") {
        const isMissing = alert.data?.flags?.[0] === "1" || (alert.flagColumns?.[0] === "Missing invoice?" && alert.data?.flags?.[0] === "1");
        if (isMissing) {
          const invNo = alert.summary?.invoiceNo || alert.summary?.reference || alert.summary?.id || alert.data?.accounting?.[5];
          if (invNo !== undefined && invNo !== null && invNo !== "") {
            if (!activeInvoiceIdsByClient[key]) activeInvoiceIdsByClient[key] = [];
            const s = String(invNo).trim();
            const clean = s.replace(/^#/, "");
            activeInvoiceIdsByClient[key].push(s);
            if (clean !== s) activeInvoiceIdsByClient[key].push(clean);
          }
        }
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
      return {
        ...c,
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
        { EX: 3600 }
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
      proactiveAlerts: scopedProactive,
      clientsWithFlags: clientsWithUpdatedCounts.map(c => ({
        clientName: c.clientName,
        clientSheetId: c.clientSheetId,
        masterSheetId: c.masterSheetId,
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
      noActionAnalysisResults: aggregatedNoActionResults,
      ...(isAdminSession && systemHealth ? { systemHealth } : {}),
      _timing: { totalMs, tRedis, tMem, tFilt, tCm },
    });
  } catch (err) {
    console.error("❌ Error retrieving precomputed data:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
}

export async function handleStorePrecomputed(req, res, sheets) {
  const { secret, computedAt, noActionAnalysisResults, automationCommanderSheetId } = req.body;

  const expectedCronSecret = (process.env.CRON_SECRET || "").trim();
  const incomingSecret = (secret || req.headers.authorization?.replace(/^Bearer\s+/i, "") || req.headers["x-cron-secret"] || "").trim();
  if (!expectedCronSecret || !incomingSecret || !safeCompareSecret(incomingSecret, expectedCronSecret)) {
    return res.status(401).json({ success: false, error: "Unauthorised" });
  }

  try {
    let mergedAlerts = [];
    let mergedNoActionAlerts = [];
    let reconciledClients = [];

    let finalAlerts = mergedAlerts;
    let finalClientsWithFlags = reconciledClients;
    let finalNoActionAlerts = mergedNoActionAlerts;
    let finalProactiveAlerts = [];

    const acIdForMerge = extractSheetIdFromUrl(automationCommanderSheetId) || automationCommanderSheetId;
    let memoryRowsForMerge = null;
    let existingHandledMap = {};

    try {
      await ensureAlertMemoryTab(sheets, acIdForMerge);
      existingHandledMap = await readHandledAlertHashes(sheets, acIdForMerge, false);

      const currentMemoryRows = await readAlertMemory(sheets, acIdForMerge, { bypassCache: true });
      if (currentMemoryRows.length > 2000) {
        console.log(`[store_precomputed] AlertMemory row count (${currentMemoryRows.length}) exceeds 2,000 threshold. Triggering compaction...`);
        await compactAlertMemory(sheets, acIdForMerge);
        memoryRowsForMerge = await readAlertMemory(sheets, acIdForMerge, { bypassCache: true });
      } else {
        memoryRowsForMerge = currentMemoryRows;
      }

      if (req.body?.chain) {
        await setTriageRefreshStatus({
          status: "running",
          step: "store",
          progress: "Finalising alert cache...",
          updatedAt: Date.now(),
        }).catch(() => { });
      }

      const oldPathFingerprints = new Set(mergedAlerts.map(a => buildAlertFingerprint(a)));
      const oldPathNoActionKeys = new Set(mergedNoActionAlerts.map(na => `${na.clientId}|||${na.flagType}`));

      const newAlertsFromMemory = [];
      const newNoActionFromMemory = [];
      const newProactiveFromMemory = [];
      const extraFlagsByClient = new Map();
      const newClientMeta = new Map();

      const [{ clientRows }, excludedClientNamesSet] = await Promise.all([
        readAutoUpdatesClientRows_(sheets, acIdForMerge),
        getExcludedClientNamesSet({ bypassCache: true }),
      ]);
      const clientNameToMeta = new Map(clientRows.map(c => [c.clientName, c]));
      const clientNameToMetaLower = new Map(
        clientRows
          .filter(c => c.clientName)
          .map(c => [String(c.clientName).trim().toLowerCase(), c])
      );
      const getLiveClientMeta = (name) => {
        if (!name) return null;
        return clientNameToMeta.get(name) || clientNameToMetaLower.get(String(name).trim().toLowerCase()) || null;
      };

      for (const row of memoryRowsForMerge) {
        if (row.status !== "cached" && row.status !== "pending_automation") continue;
        if (row.fingerprintHash) {
          const hStatus = existingHandledMap[row.fingerprintHash];
          if (hStatus === "accepted" || hStatus === "ignored" || hStatus === "task") continue;
        }
        const rowClientNorm = String(row.clientName || "").trim().toLowerCase();
        if (rowClientNorm && excludedClientNamesSet.has(rowClientNorm)) continue;

        if (Object.prototype.hasOwnProperty.call(AUTOLOG_TYPE_PATTERNS, row.alertType)) {
          row.category = "info";
        }

        if (row.category === "discrepancy") {
          if (!row.cachedOptionsJSON) continue;
          if (oldPathFingerprints.has(row.fingerprintHash)) continue;

          let alertObj = null;
          try { alertObj = JSON.parse(row.dataSnapshot); } catch (e) { continue; }

          const isCrmAlert = (row.alertType.startsWith("crm") || row.alertType === "crm" || alertObj?.type === "crm");
          if (isCrmAlert) {
            const clientMeta = clientNameToMeta.get(row.clientName);
            if (!clientMeta || !isValidFrequency(clientMeta.crmFreq)) {
              continue;
            }
          }

          const isPipeAlert = (alertObj?.mode === "Pipeline" || alertObj?.alertType === "crmPipeAppDiscr" || alertObj?.alertType === "crmPipeDashDiscr" || alertObj?.flagType === "crmPipeAppDiscr" || alertObj?.flagType === "crmPipeDashDiscr" || row.alertType === "crmPipeAppDiscr" || row.alertType === "crmPipeDashDiscr");
          if (isPipeAlert) {
            const sd = alertObj?.data?.sheetData || [];
            const shtLikely = sd[7];
            const shtCopied = sd[8] || sd[10];
            if (isPipelineJobSuppressed(shtLikely, shtCopied)) {
              continue;
            }
          }
          let options = [];
          try { options = JSON.parse(row.cachedOptionsJSON); } catch (e) { continue; }

          const sharedRows = {};
          for (const opt of options) {
            if (opt.jobRowsData) sharedRows[opt.jobRow] = opt.jobRowsData;
          }
          for (const opt of options) {
            if (!opt.jobRowsData && sharedRows[opt.jobRow]) {
              opt.jobRowsData = JSON.parse(JSON.stringify(sharedRows[opt.jobRow]));
              if (opt.targetSlotType && opt.targetSlotNum && opt.targetRowNum) {
                for (const r of opt.jobRowsData) {
                  if (r.rowNum === opt.targetRowNum) {
                    if (opt.targetSlotType === "invoice" && r.invoiceSlots) r.invoiceSlots.forEach(s => s.highlighted = (s.slotNum === opt.targetSlotNum));
                    else if (opt.targetSlotType === "expense" && r.expenseSlots) r.expenseSlots.forEach(s => s.highlighted = (s.slotNum === opt.targetSlotNum));
                  } else {
                    if (r.invoiceSlots) r.invoiceSlots.forEach(s => s.highlighted = false);
                    if (r.expenseSlots) r.expenseSlots.forEach(s => s.highlighted = false);
                  }
                }
              }
            }
          }

          const liveMeta = getLiveClientMeta(row.clientName) || {};

          if (row.fingerprintHash) oldPathFingerprints.add(row.fingerprintHash);

          let mappedFlagType = row.alertType;
          if (mappedFlagType === "invoice") mappedFlagType = alertObj.flagType || "invoiceDashboardDiscr";
          if (mappedFlagType === "expense" || mappedFlagType === "expenseDashboardDiscr") {
            mappedFlagType = (alertObj.flagType && alertObj.flagType !== "expenseDashboardDiscr")
              ? alertObj.flagType
              : (alertObj.expenseCategoryType === "passthrough" ? "passThroughDashboardDiscr" : "contractorsDashboardDiscr");
          }
          if (mappedFlagType === "crm") mappedFlagType = alertObj.flagType || alertObj.alertType || "crmPipeAppDiscr";

          let resolvedPreviousIgnore = alertObj.previousIgnoreReason || null;
          if (!resolvedPreviousIgnore && memoryRowsForMerge) {
            resolvedPreviousIgnore = await findPreviousIgnoreReason(memoryRowsForMerge, {
              ...alertObj,
              clientName: row.clientName,
              alertType: mappedFlagType,
              fingerprintHash: row.fingerprintHash,
            });
          }

          newAlertsFromMemory.push({
            ...alertObj,
            flagType: mappedFlagType,
            alertType: mappedFlagType,
            fingerprintHash: row.fingerprintHash,
            clientName: row.clientName,
            clientId: liveMeta.clientSheetId || alertObj.clientId || alertObj.clientSheetId || "",
            masterSheetId: liveMeta.masterSheetId || alertObj.masterSheetId || "",
            options,
            previousIgnoreReason: resolvedPreviousIgnore,
            firstSeen: row.firstSeen,
            lastSeen: row.lastSeen
          });

          if (!extraFlagsByClient.has(row.clientName)) extraFlagsByClient.set(row.clientName, {});

          extraFlagsByClient.get(row.clientName)[mappedFlagType] = true;

          if (!finalClientsWithFlags.some(c => c.clientName === row.clientName) && !newClientMeta.has(row.clientName)) {
            newClientMeta.set(row.clientName, {
              clientSheetId: liveMeta.clientSheetId || alertObj.clientId || alertObj.clientSheetId || "",
              masterSheetId: liveMeta.masterSheetId || alertObj.masterSheetId || "",
            });
          }
        } else if (String(row.category).toLowerCase() === "info" || row.category === "proactive") {
          if (row.fingerprintHash && oldPathFingerprints.has(row.fingerprintHash)) continue;
          if (!Object.prototype.hasOwnProperty.call(AUTOLOG_TYPE_PATTERNS, row.alertType)) {
            if (row.category === "proactive") {
              let alertObj = {};
              try { alertObj = JSON.parse(row.dataSnapshot || "{}"); } catch (e) { alertObj = {}; }
              const effProactiveClient = String(alertObj.clientName || row.clientName || "").trim().toLowerCase();
              if (effProactiveClient && excludedClientNamesSet.has(effProactiveClient)) continue;
              if (row.fingerprintHash) oldPathFingerprints.add(row.fingerprintHash);
              const metaFields = ["jobName", "endClientName", "confirmedRow", "revenue", "startDate", "endDate",
                "frequencyDays", "lastInvoiceDate", "expectedByDate", "timestamp", "sequenceType", "summary", "jobInfo", "detailsSnippet",
                "childRowNum", "clientJobStr", "pipelineRow", "likelihood", "copiedToConf", "jobType",
                "possibleMatchInvoiceNo", "possibleMatchAmount", "possibleMatchSentDate", "possibleMatchConfidence", "possibleMatchConfirmedRow", "possibleMatchVatAmount", "possibleMatchStatus", "possibleMatchCase",
                "uninvoicedAmount", "projectCode", "draftCount", "draftTotal", "stableJobKey", "isRetainer", "tab",
                "directCosts", "unreceivedAmount", "placeholderCount", "placeholderTotal",
                "feeRevenue", "rechargedExpenses", "billableBudget", "feeInvoiced", "rechargedInvoiced", "uninvoicedFee", "uninvoicedRecharged", "rechargedDiff",
                "totalInvoiced", "totalExpenses", "diff", "childExp", "expectedForRow",
                "errorSnippet", "occurrenceCount", "category", "entityKey", "fieldName", "transition1", "transition2", "conflictType", "suggestion", "rawLogSnippet", "invoiceNo", "rawSnippet",
                "crmTool", "existingCount", "incomingCount", "delta", "pctChange", "thresholdPct", "direction", "blockedAt"];
              const metadata = { ...(alertObj.metadata || {}) };
              for (const f of metaFields) { if (alertObj[f] !== undefined) metadata[f] = alertObj[f]; }
              const liveProactiveMeta = getLiveClientMeta(alertObj.clientName || row.clientName) || {};
              newProactiveFromMemory.push({
                ...alertObj,
                clientSheetId: alertObj.clientSheetId || liveProactiveMeta.clientSheetId || "",
                masterSheetId: alertObj.masterSheetId || liveProactiveMeta.masterSheetId || "",
                fingerprintHash: row.fingerprintHash, rowIndex: row.rowIndex, clientName: alertObj.clientName || row.clientName, alertType: alertObj.alertType || row.alertType, metadata, firstSeen: row.firstSeen, lastSeen: row.lastSeen
              });
              if (!finalClientsWithFlags.some(c => c.clientName === row.clientName) && !newClientMeta.has(row.clientName)) {
                newClientMeta.set(row.clientName, {
                  clientSheetId: liveProactiveMeta.clientSheetId || alertObj.clientId || alertObj.clientSheetId || "",
                  masterSheetId: liveProactiveMeta.masterSheetId || alertObj.masterSheetId || "",
                });
              }
            }
            continue;
          }

          const clientMeta = clientNameToMeta.get(row.clientName);
          if (!clientMeta) continue;

          if (oldPathNoActionKeys.has(`${clientMeta.masterSheetId}|||${row.alertType}`)) continue;
          if (row.alertType === "expenseUnreconGaps") {
            const summary = String(row.alertSummary || "");
            if (summary.includes("Manual Gap") || summary.includes("Placeholder Gap")) continue;
          }
          if (row.alertType === "crmCopiedConfChecked") {
            const summary = String(row.alertSummary || "");
            if (summary.includes("Skipped Copy: Job with Project Code") || summary.includes("already exists in Confirmed")) continue;
          }

          let analysisResult = null;
          if (row.cachedOptionsJSON) {
            try { analysisResult = JSON.parse(row.cachedOptionsJSON); } catch (e) { analysisResult = null; }
          }
          if (row.fingerprintHash) oldPathFingerprints.add(row.fingerprintHash);
          newNoActionFromMemory.push({
            clientId: clientMeta.masterSheetId,
            clientSheetId: clientMeta.clientSheetId,
            masterSheetId: clientMeta.masterSheetId,
            clientName: row.clientName,
            type: "info",
            alertType: row.alertType,
            id: row.fingerprintHash,
            flagType: row.alertType,
            flagName: FLAG_NAMES[row.alertType] || row.alertType,
            flagDetail: row.alertSummary,
            fingerprintHash: row.fingerprintHash,
            analysisResult,
            firstSeen: row.firstSeen,
            lastSeen: row.lastSeen,
          });

          if (!extraFlagsByClient.has(row.clientName)) extraFlagsByClient.set(row.clientName, {});
          extraFlagsByClient.get(row.clientName)[row.alertType] = true;

          if (!finalClientsWithFlags.some(c => c.clientName === row.clientName) && !newClientMeta.has(row.clientName)) {
            newClientMeta.set(row.clientName, {
              clientSheetId: clientMeta.clientSheetId,
              masterSheetId: clientMeta.masterSheetId,
            });
          }
        }
      }

      if (newAlertsFromMemory.length > 0 || newNoActionFromMemory.length > 0 || newProactiveFromMemory.length > 0) {
        finalAlerts = [...mergedAlerts, ...newAlertsFromMemory];
        finalNoActionAlerts = [...mergedNoActionAlerts, ...newNoActionFromMemory];

        // Precedence rule: "uninvoiced_revenue" takes precedence over "uninvoiced_new_job" for the same job
        const completedRevenueKeys = new Set(
          newProactiveFromMemory
            .filter(a => a.alertType === "uninvoiced_revenue")
            .map(a => `${a.clientName}:::${a.stableJobKey || a.metadata?.stableJobKey}`)
            .filter(k => !k.endsWith(":::undefined"))
        );
        finalProactiveAlerts = completedRevenueKeys.size > 0
          ? newProactiveFromMemory.filter(a => {
            if (a.alertType === "uninvoiced_new_job") {
              const k = `${a.clientName}:::${a.stableJobKey || a.metadata?.stableJobKey}`;
              if (completedRevenueKeys.has(k)) return false;
            }
            return true;
          })
          : newProactiveFromMemory;

        finalClientsWithFlags = reconciledClients.map(c => {
          const extra = extraFlagsByClient.get(c.clientName);
          const live = getLiveClientMeta(c.clientName);
          const patched = (live && (!c.clientSheetId || !c.masterSheetId))
            ? {
              ...c,
              clientSheetId: c.clientSheetId || live.clientSheetId || "",
              masterSheetId: c.masterSheetId || live.masterSheetId || "",
            }
            : c;
          return extra ? { ...patched, flags: { ...patched.flags, ...extra } } : patched;
        });
        for (const [clientName, meta] of newClientMeta.entries()) {
          finalClientsWithFlags.push({
            clientName,
            clientSheetId: meta.clientSheetId,
            masterSheetId: meta.masterSheetId,
            flags: extraFlagsByClient.get(clientName) || {},
          });
        }

        // Populate alertCounts and active*Ids on finalClientsWithFlags so triage_precomputed
        // always matches the exact structure produced by handleGetPrecomputed.
        const storeCountsByClient = {};
        const storeCrmSubTypesByClient = {};
        const storeExpIdsByClient = {};
        const storeContrIdsByClient = {};
        const storePassIdsByClient = {};
        const storeInvIdsByClient = {};
        for (const a of finalAlerts) {
          const k = a.clientName;
          const fKey = a.flagType || a.alertType || a.type;
          if (!storeCountsByClient[k]) storeCountsByClient[k] = {};
          storeCountsByClient[k][fKey] = (storeCountsByClient[k][fKey] || 0) + 1;
          if (fKey === "crmPipeAppDiscr" || fKey === "crmConfAppDiscr" || fKey === "crmPipeDashDiscr" || fKey === "crmConfDashDiscr") {
            if (!storeCrmSubTypesByClient[k]) storeCrmSubTypesByClient[k] = {};
            if (!storeCrmSubTypesByClient[k][fKey]) storeCrmSubTypesByClient[k][fKey] = { notFound: 0, fieldMismatch: 0 };
            if (a.subType === "field_mismatch") storeCrmSubTypesByClient[k][fKey].fieldMismatch += 1;
            else storeCrmSubTypesByClient[k][fKey].notFound += 1;
          }
          if (fKey === "contractorsDashboardDiscr" || fKey === "passThroughDashboardDiscr" || fKey === "expenseDashboardDiscr") {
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
          if (fKey === "invoiceDashboardDiscr") {
            const isMissing = a.data?.flags?.[0] === "1" || (a.flagColumns?.[0] === "Missing invoice?" && a.data?.flags?.[0] === "1");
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
        for (const na of finalNoActionAlerts) {
          const k = na.clientName;
          const fKey = na.flagType;
          if (k && fKey) {
            if (!storeCountsByClient[k]) storeCountsByClient[k] = {};
            storeCountsByClient[k][fKey] = (storeCountsByClient[k][fKey] || 0) + 1;
          }
        }
        finalClientsWithFlags = finalClientsWithFlags.map(c => ({
          ...c,
          alertCounts: storeCountsByClient[c.clientName] || {},
          crmAlertSubTypes: storeCrmSubTypesByClient[c.clientName] || {},
          activeExpenseIds: storeExpIdsByClient[c.clientName] || [],
          activeContractorExpenseIds: storeContrIdsByClient[c.clientName] || [],
          activePassThroughExpenseIds: storePassIdsByClient[c.clientName] || [],
          activeInvoiceIds: storeInvIdsByClient[c.clientName] || [],
        }));

        console.log(`  store_precomputed: merged ${newAlertsFromMemory.length} discrepancy + ${newNoActionFromMemory.length} proactive AlertMemory-sourced item(s) across ${newClientMeta.size} new + ${extraFlagsByClient.size - newClientMeta.size} existing client(s)`);
      }
    } catch (mergeErr) {
      console.log(`  ⚠️ Could not merge AlertMemory-sourced alerts: ${mergeErr.message}`);
    }

    let aggregatedNoActionResults = { ...(noActionAnalysisResults || {}) };

    const keysToRebuild = new Set();
    for (const na of finalNoActionAlerts) {
      if (na.analysisResult && na.analysisResult.results) {
        keysToRebuild.add(`${na.clientName}___${na.flagType}`);
      }
    }
    for (const key of keysToRebuild) {
      aggregatedNoActionResults[key] = { success: true, flagType: key.split("___")[1], results: [], overallOk: true };
    }

    for (const na of finalNoActionAlerts) {
      if (na.analysisResult && na.analysisResult.results) {
        if (na.fingerprintHash) {
          aggregatedNoActionResults[`${na.clientName}___${na.fingerprintHash}`] = na.analysisResult;
        }
        const key = `${na.clientName}___${na.flagType}`;
        aggregatedNoActionResults[key].results.push(...na.analysisResult.results);
        if (na.analysisResult.overallOk === false) {
          aggregatedNoActionResults[key].overallOk = false;
        }
      }
    }

    const precomputedData = {
      computedAt: computedAt || Date.now(),
      totalAlerts: finalAlerts.length,
      noActionCount: finalNoActionAlerts.length,
      alerts: finalAlerts,
      noActionAlerts: finalNoActionAlerts,
      proactiveAlerts: finalProactiveAlerts,
      clientsWithFlags: finalClientsWithFlags,
      noActionAnalysisResults: aggregatedNoActionResults,
    };

    if (req.body?.chain) {
      await setTriageRefreshStatus({
        status: "running",
        step: "store",
        progress: "Finalising alert cache...",
        updatedAt: Date.now(),
      }).catch(() => { });
    }

    const serializedPrecomputed = JSON.stringify(precomputedData);
    await writePrecomputedCache(serializedPrecomputed);

    // Warm up handled hashes map and tasks cache in Redis using rows already in memory!
    if (redisClient?.isOpen && acIdForMerge && memoryRowsForMerge) {
      try {
        const handledMap = { ...existingHandledMap };
        for (const r of memoryRowsForMerge) {
          if (r.status && r.status !== "cached" && r.status !== "pending_automation") {
            handledMap[r.fingerprintHash] = r.status;
          }
        }
        await replaceHandledAlertHashesCache(acIdForMerge, handledMap);
        console.log(`  ✅ store_precomputed: warmed handledMap (${Object.keys(handledMap).length} hashes) in Redis`);

        const tasksList = memoryRowsForMerge.filter(r => r.status === "task" || r.status === "task_resolved");
        await redisClient.set("triage_tasks_cache", JSON.stringify(tasksList), { EX: 86400 * 7 });
        console.log(`  ✅ store_precomputed: warmed triage_tasks_cache (${tasksList.length} tasks) in Redis`);
      } catch (warmErr) {
        console.warn("⚠️ Error warming Redis caches in store_precomputed:", warmErr.message);
      }
    }

    const analysisCount = Object.keys(precomputedData.noActionAnalysisResults).length;
    console.log(`✅ store_precomputed: ${precomputedData.totalAlerts} alerts, ${analysisCount} pre-analysed flags saved to Redis`);

    try {
      const clientDetail = (finalClientsWithFlags || []).map(c => ({
        clientName: c.clientName,
        alertCount: finalAlerts.filter(a => a.clientName === c.clientName).length,
        noActionCount: finalNoActionAlerts.filter(na => {
          const naClient = (finalClientsWithFlags || []).find(rc => rc.masterSheetId === na.clientId);
          return naClient && naClient.clientName === c.clientName;
        }).length,
        proactiveCount: (precomputedData.proactiveAlerts || []).filter(pa => pa.clientName === c.clientName).length,
      })).filter(c => c.alertCount > 0 || c.noActionCount > 0 || c.proactiveCount > 0);

      await logPrecomputeRun(sheets, extractSheetIdFromUrl(automationCommanderSheetId) || automationCommanderSheetId, {
        clientsWithFlags: (finalClientsWithFlags || []).length,
        totalAlerts: precomputedData.totalAlerts,
        noActionCount: precomputedData.noActionCount,
        analysisCount,
        proactiveCount: (precomputedData.proactiveAlerts || []).length,
        clientDetail,
      });
    } catch (logErr) {
      console.log(`⚠️ Could not log precompute run: ${logErr.message}`);
    }

    if (req.body?.chain) {
      console.log(`🔗 [Triage Chain] Step 3 complete: stored precomputed alerts in Redis. Setting status to completed!`);
      await setTriageRefreshStatus({
        status: "completed",
        step: "complete",
        progress: "Refresh complete",
        completedAt: Date.now(),
        updatedAt: Date.now(),
      }, 300).catch(() => { });
    }

    return res.status(200).json({ success: true, stored: precomputedData.totalAlerts });
  } catch (err) {
    console.error("❌ Error storing precomputed data:", err);
    if (req.body?.chain) {
      await setTriageRefreshStatus({
        status: "error",
        error: `Store precomputed failed: ${err.message}`,
        completedAt: Date.now(),
        updatedAt: Date.now(),
      }, 300).catch(() => { });
    }
    return res.status(500).json({ success: false, error: err.message });
  }
}

export async function isInvoicePlaceholderStillActive_(line, clientSheetId, sharedData, sheets) {
  if (!line || !clientSheetId) return true;

  if (line.includes("[Confirmed]")) {
    const cMatch = line.match(/\[Confirmed\]\s*(?:Stale Invoice\s*[-–]\s*)?(?:Row\s*(\d+),\s*)?([^|]+)\|\s*(.+?),\s*Slot\s*(\d+)/i);
    if (!cMatch) return true;
    const rowNum = cMatch[1] ? parseInt(cMatch[1], 10) : 0;
    const clientName = cMatch[2].trim().toLowerCase();
    const jobName = cMatch[3].trim().toLowerCase();
    const slotNum = parseInt(cMatch[4], 10);
    if (!slotNum || slotNum < 1 || slotNum > 3) return true;

    let confirmedRows = sharedData?.confirmedData || [];
    if (!confirmedRows || confirmedRows.length < 2) {
      try {
        const resp = await withRetry(() => sheets.spreadsheets.values.get({
          spreadsheetId: clientSheetId, range: "Confirmed!A1:CR5000", valueRenderOption: "UNFORMATTED_VALUE"
        }));
        confirmedRows = resp.data.values || [];
        if (sharedData) sharedData.confirmedData = confirmedRows;
      } catch (e) {
        return true;
      }
    }
    if (confirmedRows.length < 2) return true;

    let targetRow = null;
    if (rowNum > 0 && rowNum <= confirmedRows.length) {
      const r = confirmedRows[rowNum - 1] || [];
      if (String(r[0] || "").trim().toLowerCase() === clientName && (String(r[1] || "").trim().toLowerCase() === jobName || String(r[1] || "").trim().toLowerCase().includes(jobName))) {
        targetRow = r;
      }
    }
    if (!targetRow) {
      for (let i = 1; i < confirmedRows.length; i++) {
        const r = confirmedRows[i] || [];
        if (String(r[0] || "").trim().toLowerCase() === clientName && (String(r[1] || "").trim().toLowerCase() === jobName || String(r[1] || "").trim().toLowerCase().includes(jobName))) {
          targetRow = r;
          break;
        }
      }
    }
    if (!targetRow) return false; // Job gone from Confirmed -> resolved!

    const headers = (confirmedRows[0] || []).map(h => String(h || "").toLowerCase().trim());
    const findHeaderIdx = (patterns) => {
      for (const pat of patterns) {
        const idx = headers.indexOf(pat.toLowerCase().trim());
        if (idx !== -1) return idx;
      }
      return -1;
    };

    let colInvNo = findHeaderIdx([`inv ${slotNum} no`, `inv. ${slotNum} no`, `inv ${slotNum} ref`, `inv. ${slotNum} ref`, `invoice ${slotNum} no`, `invoice ${slotNum} ref`]);
    let colAmt = findHeaderIdx([`inv ${slotNum} amt`, `inv. ${slotNum} amt`, `inv ${slotNum} amount`, `invoice ${slotNum} amt`, `invoice ${slotNum} amount`]);
    let colStat = findHeaderIdx([`inv ${slotNum} status`, `inv. ${slotNum} status`, `invoice ${slotNum} status`]);

    const defaultCols = {
      1: { amt: 41, ref: 42, stat: 45 },
      2: { amt: 48, ref: 49, stat: 52 },
      3: { amt: 55, ref: 56, stat: 59 },
    }[slotNum];

    if (colInvNo === -1 && defaultCols) colInvNo = defaultCols.ref;
    if (colAmt === -1 && defaultCols) colAmt = defaultCols.amt;
    if (colStat === -1 && defaultCols) colStat = defaultCols.stat;

    const currentRef = colInvNo !== -1 ? String(targetRow[colInvNo] || "").trim() : "";
    const currentAmt = colAmt !== -1 ? String(targetRow[colAmt] || "").trim() : "";
    const currentStatus = colStat !== -1 ? String(targetRow[colStat] || "").trim().toLowerCase() : "";

    if (currentRef && !isPlaceholderInvoice(currentRef)) return false; // Real invoice matched -> resolved!
    if (currentStatus === "paid" || currentStatus === "sent") return false; // Marked sent or paid -> resolved!
    if (!currentRef && (!currentAmt || currentAmt === "0" || currentAmt === "£0.00")) return false; // Placeholder removed -> resolved!

    return true; // Still active placeholder
  }

  return true;
}

export async function isExpensePlaceholderStillActive_(line, clientSheetId, sharedData, sheets) {
  if (!line || !clientSheetId) return true;

  // 1. Confirmed tab check:
  if (line.includes("[Confirmed]")) {
    const cMatch = line.match(/\[Confirmed\]\s*(?:Stale Expense\s*[-–]\s*)?(?:Row\s*(\d+),\s*)?([^|]+)\|\s*(.+?),\s*Slot\s*(\d+)/i);
    if (!cMatch) return true;
    const rowNum = cMatch[1] ? parseInt(cMatch[1], 10) : 0;
    const clientName = cMatch[2].trim().toLowerCase();
    const jobName = cMatch[3].trim().toLowerCase();
    const slotNum = parseInt(cMatch[4], 10);
    if (!slotNum || slotNum < 1 || slotNum > 3) return true;

    let confirmedRows = sharedData?.confirmedData || [];
    if (!confirmedRows || confirmedRows.length < 2) {
      try {
        const resp = await withRetry(() => sheets.spreadsheets.values.get({
          spreadsheetId: clientSheetId, range: "Confirmed!A1:CR5000", valueRenderOption: "UNFORMATTED_VALUE"
        }));
        confirmedRows = resp.data.values || [];
        if (sharedData) sharedData.confirmedData = confirmedRows;
      } catch (e) {
        return true;
      }
    }
    if (confirmedRows.length < 2) return true;

    let targetRow = null;
    if (rowNum > 0 && rowNum <= confirmedRows.length) {
      const r = confirmedRows[rowNum - 1] || [];
      if (String(r[0] || "").trim().toLowerCase() === clientName && String(r[1] || "").trim().toLowerCase() === jobName) {
        targetRow = r;
      }
    }
    if (!targetRow) {
      for (let i = 1; i < confirmedRows.length; i++) {
        const r = confirmedRows[i] || [];
        if (String(r[0] || "").trim().toLowerCase() === clientName && String(r[1] || "").trim().toLowerCase() === jobName) {
          targetRow = r;
          break;
        }
      }
    }
    if (!targetRow) return false; // Job gone from Confirmed -> resolved!

    const headers = (confirmedRows[0] || []).map(h => String(h || "").toLowerCase().trim());
    const findHeaderIdx = (patterns) => {
      for (const pat of patterns) {
        const idx = headers.indexOf(pat.toLowerCase().trim());
        if (idx !== -1) return idx;
      }
      return -1;
    };

    const colAppId = findHeaderIdx([`dir inv ${slotNum} app id`, `dir inv. ${slotNum} app id`, `direct inv ${slotNum} app id`]);
    const colAmt = findHeaderIdx([`direct inv ${slotNum} amt`, `direct inv ${slotNum} amount`, `dir inv ${slotNum} amt`]);
    const colStat = findHeaderIdx([`dir inv ${slotNum} status`, `direct inv ${slotNum} status`]);

    const currentId = colAppId !== -1 ? String(targetRow[colAppId] || "").trim() : "";
    const currentAmt = colAmt !== -1 ? String(targetRow[colAmt] || "").trim() : "";
    const currentStatus = colStat !== -1 ? String(targetRow[colStat] || "").trim().toLowerCase() : "";

    if (currentId && !isPlaceholderExpense(currentId)) return false; // Real expense received -> resolved!
    if (currentStatus === "received" || currentStatus === "paid") return false; // Marked received/paid -> resolved!
    if (!currentId && (!currentAmt || currentAmt === "0")) return false; // Placeholder removed -> resolved!

    return true; // Still active placeholder
  }

  // 2. Outgoings tab check:
  if (line.includes("[Outgoings]")) {
    const oMatch = line.match(/\[Outgoings\]\s*(?:(?:([A-Za-z]{3}\s*\d{2,4})\s*[-–]\s*)?(.+?)(?:\s*\((?:Row\s*)?(\d+)\))?:\s*(?:£[0-9.,]+\s*[-–]\s*)?Updated stale placeholder date|(?:Row\s*(\d+),\s*)?([^:]+):\s*Updated stale Placeholder\/Gap date)/i);
    if (!oMatch) return true;
    const monthLabel = (oMatch[1] || "").trim();
    const contractor = (oMatch[2] || oMatch[5] || "").trim().toLowerCase();
    const rowNum = parseInt(oMatch[3] || oMatch[4] || "0", 10);
    if (!contractor) return true;

    // Ignore initial blank-date backfills (e.g. "Rec: ->5-Dec-26, Pay: ->28-Dec-26" with no previous date before "->")
    const hasPriorRec = /Rec:\s*[\d\-A-Za-z]+\s*->/i.test(line);
    const hasPriorPay = /Pay:\s*[\d\-A-Za-z]+\s*->/i.test(line);
    if ((/Rec:\s*->/i.test(line) || /Pay:\s*->/i.test(line)) && !hasPriorRec && !hasPriorPay) {
      return false;
    }

    const normMonthKey = (mStr) => {
      const m = String(mStr || "").trim().match(/^([A-Za-z]{3})[\s\-]*(\d{2,4})$/);
      if (!m) return String(mStr || "").replace(/[^a-zA-Z0-9]/g, "").toLowerCase();
      return `${m[1].toLowerCase()}${m[2].slice(-2)}`;
    };

    try {
      let actualRowNum = rowNum;
      if (!actualRowNum) {
        const outResp = await withRetry(() => sheets.spreadsheets.values.get({
          spreadsheetId: clientSheetId, range: "Outgoings!A1:A300"
        }));
        const outRows = outResp.data.values || [];
        for (let i = 0; i < outRows.length; i++) {
          if (String(outRows[i]?.[0] || "").trim().toLowerCase() === contractor) {
            actualRowNum = i + 1;
            break;
          }
        }
      }
      if (!actualRowNum) return false; // Contractor no longer in Outgoings -> resolved!

      const noteResp = await withRetry(() => sheets.spreadsheets.get({
        spreadsheetId: clientSheetId,
        ranges: ["Outgoings!A1:AZ1", `Outgoings!A${actualRowNum}:AZ${actualRowNum}`],
        fields: "sheets(data(rowData(values(note,formattedValue))))",
      }));
      const gridData = noteResp?.data?.sheets?.[0]?.data || [];
      const headerCells = gridData[0]?.rowData?.[0]?.values || [];
      const rowCells = gridData[1]?.rowData?.[0]?.values || [];

      let targetColIdx = -1;
      if (monthLabel) {
        const targetKey = normMonthKey(monthLabel);
        for (let c = 0; c < headerCells.length; c++) {
          const hVal = String(headerCells[c]?.formattedValue || "").trim();
          if (hVal && normMonthKey(hVal) === targetKey) {
            targetColIdx = c;
            break;
          }
        }
      }

      const cellsToInspect = targetColIdx !== -1 ? [rowCells[targetColIdx] || {}] : rowCells;
      let hasUnresolved = false;
      for (const cell of cellsToInspect) {
        const valNum = parseFloat(String(cell?.formattedValue || "").replace(/[^0-9.-]/g, ""));
        if (isNaN(valNum) || Math.abs(valNum) < 0.001) continue;
        const note = String(cell?.note || "");
        if (note.includes("PLACE-EXP") || note.includes("MANUAL-ENTRY") || note.includes("UNRECON-GAP") || note.includes("PLACE-GAP") || note.includes("MANUAL-GAP")) {
          const rawBlocks = note.split(/(?=\{App ID:)/i);
          for (const blk of rawBlocks) {
            if (blk.includes("PLACE-EXP") || blk.includes("MANUAL-ENTRY") || blk.includes("UNRECON-GAP") || blk.includes("PLACE-GAP") || blk.includes("MANUAL-GAP")) {
              const statusMatch = blk.match(/\{Status:\s*(.*?)\}/i);
              const st = statusMatch ? statusMatch[1].trim().toLowerCase() : "";
              if (st !== "paid" && st !== "complete") {
                hasUnresolved = true;
                break;
              }
            }
          }
          if (hasUnresolved) break;
        }
      }
      return hasUnresolved; // If no unresolved placeholders in the target month cell, it is resolved!
    } catch (e) {
      return true;
    }
  }

  return true;
}

export async function handleRunFlagSweep(req, res, sheets) {
  const { secret: sweepSecret, automationCommanderSheetId: acIdSweep, startIdx = 0 } = req.body;
  const expectedCronSecret = (process.env.CRON_SECRET || "").trim();
  const incomingSweepSecret = String(
    sweepSecret || req.headers?.authorization?.replace(/^Bearer\s+/i, "") || req.headers?.["x-cron-secret"] || ""
  ).trim();
  if (!expectedCronSecret || !incomingSweepSecret || !safeCompareSecret(incomingSweepSecret, expectedCronSecret)) {
    return res.status(401).json({ success: false, error: "Unauthorised" });
  }
  if (!acIdSweep) return res.status(400).json({ success: false, error: "Missing automationCommanderSheetId" });

  const sweepStart = Date.now();
  const lambdaStartMs = Number(req.body?._lambdaStartMs) || sweepStart;
  const IN_LAMBDA_SWEEP_BUDGET_MS = 140000;
  const IN_LAMBDA_BUILD_HANDOFF_BUDGET_MS = 160000;
  const IN_LAMBDA_MAX_RSS_BYTES = 550 * 1024 * 1024;
  let clientsChecked = 0, flagsRaised = 0, errors = 0;
  let alertsDelayed = 0, alertsWoken = 0;
  let raisedDetail = [];
  let sweepErrorDetails = Array.isArray(req.body?.priorErrorDetails) ? [...req.body.priorErrorDetails] : [];
  const priorErrors = Number(req.body?.priorErrors) || 0;
  const priorClientsChecked = Number(req.body?.priorClientsChecked) || 0;
  let activeLiveClientCount = 0;
  let categoriesRunStr = "";
  const sweepShared = req._sweepShared || {
    clientRows: null,
    activeLiveClientCount: 0,
    schedule: null,
    scheduleEnsured: false,
    freqRows: undefined,
    memoryEnsured: false,
    memoryRows: null,
  };
  try {
    if (!sweepShared.clientRows) {
      const readRes = await readAutoUpdatesClientRows_(sheets, acIdSweep);
      sweepShared.clientRows = readRes.clientRows;
      sweepShared.activeLiveClientCount = readRes.clientRows.filter(c => !c.setupMode).length;
    }
    const clientRows = sweepShared.clientRows;
    activeLiveClientCount = sweepShared.activeLiveClientCount;

    if (!sweepShared.scheduleEnsured) {
      await ensureSweepScheduleTab(sheets, acIdSweep);
      sweepShared.scheduleEnsured = true;
    }
    if (!sweepShared.schedule) {
      sweepShared.schedule = await readSweepSchedule_(sheets, acIdSweep);
    }
    const schedule = sweepShared.schedule;
    const isForced = req.body.forceProactive === true || req.body.forceAll === true;
    const actionableDue = isForced || req.body.actionableDue === true || isCategoryDue_(schedule.actionable);
    const infoDue = isForced || req.body.infoDue === true || isCategoryDue_(schedule.info);
    const proactiveDue = isForced || req.body.proactiveDue === true || isCategoryDue_(schedule.proactive);
    categoriesRunStr = [actionableDue ? "act" : "", infoDue ? "info" : "", proactiveDue ? "pro" : ""].filter(Boolean).join(",");
    console.log(`run_flag_sweep: actionableDue=${actionableDue}, infoDue=${infoDue}, proactiveDue=${proactiveDue}`);

    const CHUNK_SIZE = Number(req.body.chunkSize) || 4;
    const clientChunk = clientRows.slice(startIdx, startIdx + CHUNK_SIZE);
    const hasMore = startIdx + CHUNK_SIZE < clientRows.length;
    const nextIdx = startIdx + CHUNK_SIZE;

    console.log(`run_flag_sweep: processing clients ${startIdx + 1} to ${Math.min(startIdx + CHUNK_SIZE, clientRows.length)} of ${clientRows.length}`);

    if (sweepShared.freqRows === undefined) {
      const supaControlPlaneSweep = await isSupabaseControlPlaneActive().catch(() => false);
      let loadedFreqRows = null;
      if (!supaControlPlaneSweep && sheets && acIdSweep) {
        const freqResponse = await sheets.spreadsheets.values.get({
          spreadsheetId: acIdSweep,
          range: "AutoUpdates!O2:Q1000",
        });
        loadedFreqRows = freqResponse.data.values || [];
      }
      sweepShared.freqRows = loadedFreqRows;
    }
    const freqRows = sweepShared.freqRows;

    const sweepItems = [];

    for (let chunkClientIdx = 0; chunkClientIdx < clientChunk.length; chunkClientIdx++) {
      const client = clientChunk[chunkClientIdx];
      if (client.setupMode) {
        console.log(`  ⏭️ Skipping ${client.clientName} during automated flag sweep (client is in setup mode).`);
        continue;
      }
      if (req.body?.chain) {
        await setTriageRefreshStatus({
          status: "running",
          step: "sweep",
          progress: `Scanning ${client.clientName} (${startIdx + chunkClientIdx + 1}/${clientRows.length})...`,
          updatedAt: Date.now(),
        }).catch(() => { });
      }
      let relProactiveBundle = null;
      let batchData = {};
      try {
        const freqRow = Array.isArray(freqRows)
          ? (freqRows[client.rowIndex] || [])
          : [client.invFreq, client.crmFreq, client.expFreq];
        let hasInvoice = isValidFrequency(freqRow[0]);
        let hasCRM = isValidFrequency(freqRow[1]);
        let hasExpense = isValidFrequency(freqRow[2]);

        // If client is on the Supabase engine (Stage 2), evaluate sync_schedules and run due native sequences
        let sbCtx = null;
        try {
          sbCtx = await resolveSupabaseSheetContext({
            clientName: client.clientName,
            spreadsheetId: client.masterSheetId,
          });
          if (sbCtx && sbCtx.masterMode === "supabase") {
            const supaCtx = sbCtx;
            const sb = getSupabaseAdmin();
            const [{ data: sched }, { data: dcaRow }] = sb
              ? await Promise.all([
                sb.from("sync_schedules").select("*").eq("client_name", supaCtx.clientName).maybeSingle(),
                supaCtx.masterComputeMode === "native"
                  ? sb
                    .from("pulse_master_sync_configs")
                    .select("data_chg_alert_grid")
                    .eq("client_id", supaCtx.clientId)
                    .maybeSingle()
                    .then(async (r) => {
                      if (Array.isArray(r?.data?.data_chg_alert_grid) && r.data.data_chg_alert_grid.length > 0) {
                        return { data: { values_grid: r.data.data_chg_alert_grid } };
                      }
                      return sb
                        .from("master_sheet_grids")
                        .select("values_grid")
                        .eq("client_name", supaCtx.clientName)
                        .eq("sheet_role", "master")
                        .eq("tab_name", "DataChgAlert")
                        .maybeSingle();
                    })
                  : sb
                    .from("master_sheet_grids")
                    .select("values_grid")
                    .eq("client_name", supaCtx.clientName)
                    .eq("sheet_role", "master")
                    .eq("tab_name", "DataChgAlert")
                    .maybeSingle(),
              ])
              : [{ data: null }, { data: null }];

            // DataChgAlert!Y2:Y4 is the canonical source of truth edited in PMA Client Settings -> Main -> Automation frequencies
            const dcaGrid = dcaRow?.values_grid || null;
            const effectiveInvFreq = dcaGrid ? String(dcaGrid[1]?.[24] ?? "").trim() : String(sched?.inv_freq ?? "").trim();
            const effectiveCrmFreq = dcaGrid ? String(dcaGrid[2]?.[24] ?? "").trim() : String(sched?.crm_freq ?? "").trim();
            const effectiveExpFreq = dcaGrid ? String(dcaGrid[3]?.[24] ?? "").trim() : String(sched?.exp_freq ?? "").trim();

            if (
              sb &&
              sched &&
              (String(sched.inv_freq ?? "").trim() !== effectiveInvFreq ||
                String(sched.crm_freq ?? "").trim() !== effectiveCrmFreq ||
                String(sched.exp_freq ?? "").trim() !== effectiveExpFreq)
            ) {
              await sb
                .from("sync_schedules")
                .update({
                  inv_freq: effectiveInvFreq,
                  crm_freq: effectiveCrmFreq,
                  exp_freq: effectiveExpFreq,
                  updated_at: new Date().toISOString(),
                })
                .eq("client_name", supaCtx.clientName);
            }

            hasInvoice = isValidFrequency(effectiveInvFreq);
            hasCRM = isValidFrequency(effectiveCrmFreq);
            hasExpense = isValidFrequency(effectiveExpFreq);

            if (sched?.last_inv_run) client.invAutoLastRunMs = new Date(sched.last_inv_run).getTime();
            if (sched?.last_crm_run) client.crmAutoLastRunMs = new Date(sched.last_crm_run).getTime();
            if (sched?.last_exp_run) client.expAutoLastRunMs = new Date(sched.last_exp_run).getTime();

            if (actionableDue && (hasInvoice || hasCRM || hasExpense)) {
              await ensureFreshMasterComparisons(sheets, { clientName: supaCtx.clientName });
            }
          }
        } catch (syncErr) {
          console.warn(`  ⚠️ Native Supabase sync warning for ${client.clientName}: ${syncErr.message}`);
        }

        const isPhase7aRelSweep = Boolean(
          sbCtx?.clientId &&
          sbCtx.masterMode === "supabase" &&
          sbCtx.comparisonExecMode === "relational"
        );
        const isPhase7cRelSweep = Boolean(
          sbCtx?.clientId &&
          sbCtx.masterMode === "supabase" &&
          sbCtx.clientMode === "supabase" &&
          sbCtx.jobsMode === "relational" &&
          sbCtx.inputsMode === "relational" &&
          sbCtx.proactiveExecMode === "relational"
        );

        relProactiveBundle = null;
        batchData = {};
        let masterBatchSuccess = false;
        if (isPhase7cRelSweep) {
          console.log(`  ⚡ Preloading Phase 7C relational proactive bundle for ${client.clientName}...`);
          try {
            relProactiveBundle = await preloadClientRelationalProactiveBundle(sbCtx, {
              includeMasterMeta: true,
              includeJobs: Boolean(proactiveDue || infoDue),
              includeInputs: Boolean(proactiveDue || infoDue),
              includeFinancials: Boolean(proactiveDue),
              includeInvoices: Boolean(proactiveDue),
              includePl: Boolean(proactiveDue),
            });
            batchData = {
              ...(relProactiveBundle.masterMeta || {}),
              invComp: [],
              dirComp: [],
              invFromApp: [],
              invFormatRule: "",
            };
            masterBatchSuccess = true;
          } catch (relLoadErr) {
            console.error(`  ❌ Phase 7C preload failed for ${client.clientName}: ${relLoadErr.message}`);
            client._sweepFetchFailed = true;
            errors++;
            sweepErrorDetails.push({
              clientName: client.clientName,
              step: "phase7c_relational_preload",
              error: String(relLoadErr.message || "Relational preload failed").slice(0, 200),
            });
            continue;
          }
        } else {
          console.log(`  📦 Batch fetching static data for ${client.clientName}...`);
          try {
            const batchResp = await sheets.spreadsheets.values.batchGet({
              spreadsheetId: client.masterSheetId,
              ranges: [
                "DataChgAlert!B4:I4",
                "KeyInfo!Q8:Q9",
                (hasInvoice && actionableDue && !isPhase7aRelSweep) ? "InvComp!A5:BD1000" : "DataChgAlert!A1",
                (hasExpense && actionableDue && !isPhase7aRelSweep) ? "DirComp!A5:AV1000" : "DataChgAlert!A1",
                (actionableDue || infoDue || proactiveDue) ? "AutoLog!A2:D200" : "DataChgAlert!A1",
                "KeyInfo!B15",
                "KeyInfo!D8",
                (hasExpense && actionableDue) ? "KeyInfo!AT4:AT22" : "DataChgAlert!A1",
                (hasExpense && actionableDue) ? "KeyInfo!AT24:AT40" : "DataChgAlert!A1",
                (hasInvoice && actionableDue && !isPhase7aRelSweep) ? "InvFromApp!A1:S5000" : "DataChgAlert!A1",
                (hasInvoice && actionableDue && !isPhase7aRelSweep) ? "InvAppList!F1" : "DataChgAlert!A1",
                (actionableDue && (hasInvoice || hasExpense)) ? "KeyInfo!B2" : "DataChgAlert!A1",
                ((actionableDue || infoDue || proactiveDue) && (client.masterMode === "supabase" || isVirtualSupabaseSheetId(client.masterSheetId))) ? "GasScriptProps!A1:B100" : "DataChgAlert!A1",
                proactiveDue ? "KeyInfo!F18" : "DataChgAlert!A1"
              ]
            });
            const ranges = batchResp.data.valueRanges || [];
            batchData.gasLocks = ranges[0]?.values || [];
            batchData.crmTool = String(ranges[1]?.values?.[0]?.[0] || "").trim();
            batchData.crmMode = String(ranges[1]?.values?.[1]?.[0] || "").trim();
            batchData.invComp = isPhase7aRelSweep ? [] : (ranges[2]?.values || []);
            batchData.dirComp = isPhase7aRelSweep ? [] : (ranges[3]?.values || []);
            batchData.autoLog = ranges[4]?.values || [];
            const revFocus = String(ranges[5]?.values?.[0]?.[0] || "Revenue").trim();
            const rawDcMode = String(ranges[6]?.values?.[0]?.[0] || "Contractors").trim();
            batchData.trackerStartRaw = (actionableDue && (hasInvoice || hasExpense))
              ? (ranges[11]?.values?.[0]?.[0] ?? "")
              : undefined;
            batchData.expenseCategoryConfig = {
              directCostsMode: revFocus.toLowerCase() === "income" ? "Pass-through" : (rawDcMode === "Pass-through" ? "Pass-through" : "Contractors"),
              contractorsList: (ranges[7]?.values || []).map(r => String(r?.[0] || "").trim()).filter(Boolean),
              passThroughList: (ranges[8]?.values || []).map(r => String(r?.[0] || "").trim()).filter(Boolean),
              trackerStartRaw: batchData.trackerStartRaw,
            };
            batchData.invFromApp = isPhase7aRelSweep ? [] : (ranges[9]?.values || []);
            batchData.invFormatRule = isPhase7aRelSweep ? "" : String(ranges[10]?.values?.[0]?.[0] || "").trim();
            batchData.gasScriptProps = (client.masterMode === "supabase" || isVirtualSupabaseSheetId(client.masterSheetId)) ? (ranges[12]?.values || []) : [];
            batchData.retainerDurationMode = proactiveDue ? (String(ranges[13]?.values?.[0]?.[0] || "Raw date rounding").trim() || "Raw date rounding") : "Raw date rounding";
            masterBatchSuccess = true;
          } catch (e) {
            console.error(`  ❌ Batch fetch failed for ${client.clientName}: ${e.message}`);
            client._sweepFetchFailed = true;
            errors++;
            sweepErrorDetails.push({
              clientName: client.clientName,
              step: "master_batch_get",
              error: String(e.message || "Batch fetch failed").slice(0, 200),
            });
            continue;
          }
        }

        const hasActiveCrm = hasActiveCrmIntegration(batchData.crmTool);
        client._hasActiveCrm = hasActiveCrm;
        hasCRM = hasCRM && hasActiveCrm;

        const gasLocks = await checkAllGASLocks(sheets, client.masterSheetId, batchData.gasLocks);

        if (hasInvoice && actionableDue) {
          const invLock = gasLocks.invoice;
          if (!invLock.locked) {
            const invAlerts = await readInvCompAlerts(
              sheets,
              client.masterSheetId,
              isPhase7aRelSweep ? null : batchData.invComp,
              isPhase7aRelSweep ? null : batchData.invFromApp,
              isPhase7aRelSweep ? null : batchData.invFormatRule,
              batchData.trackerStartRaw
            );
            invAlerts.forEach(a => {
              a.clientName = client.clientName;
              a.clientId = client.clientSheetId;
              a.masterSheetId = client.masterSheetId;
              a.flagType = "invoiceDashboardDiscr";
              a._fingerprint = buildAlertFingerprint(a);
              a._legacyFingerprint = buildAlertFingerprintLegacy(a);
            });
            sweepItems.push({
              clientName: client.clientName, alertType: "invoiceDashboardDiscr",
              alerts: invAlerts,
              autoUpdatesRow: client.sheetRowNum,
              category: "discrepancy",
            });
          }
        }

        console.log(`\n🔍 DIRCOMP GATES FOR ${client.clientName}: hasExpense=${hasExpense}, actionableDue=${actionableDue}, expLock=${gasLocks.expense?.locked}`);

        if (hasExpense && actionableDue) {
          const expLock = gasLocks.expense;
          if (!expLock.locked) {
            console.log(`  -> Passing to readDirCompAlerts for ${client.clientName}`);
            const expAlerts = await readDirCompAlerts(
              sheets,
              client.masterSheetId,
              isPhase7aRelSweep ? null : batchData.dirComp,
              batchData.expenseCategoryConfig
            );
            expAlerts.forEach(a => {
              a.clientName = client.clientName;
              a.clientId = client.clientSheetId;
              a.masterSheetId = client.masterSheetId;
              a.flagType = a.flagType || "contractorsDashboardDiscr";
              a._fingerprint = buildAlertFingerprint(a);
              a._legacyFingerprint = buildAlertFingerprintLegacy(a);
            });
            const contractorAlerts = expAlerts.filter(a => a.flagType !== "passThroughDashboardDiscr");
            const passThroughAlerts = expAlerts.filter(a => a.flagType === "passThroughDashboardDiscr");
            sweepItems.push({
              clientName: client.clientName, alertType: "contractorsDashboardDiscr",
              alerts: contractorAlerts,
              autoUpdatesRow: client.sheetRowNum,
              category: "discrepancy",
            });
            sweepItems.push({
              clientName: client.clientName, alertType: "passThroughDashboardDiscr",
              alerts: passThroughAlerts,
              autoUpdatesRow: client.sheetRowNum,
              category: "discrepancy",
            });
          }
        }

        if (hasCRM && actionableDue) {
          const crmLock = gasLocks.crm;
          if (!crmLock.locked) {
            const crmScopeLower = String(batchData.crmMode || "Pipeline").trim().toLowerCase();
            const includeConfirmedCrm = crmScopeLower === "pipeandconf" || crmScopeLower === "confirmed";
            for (const [mode, dashKey, appKey] of [["Pipeline", "crmPipeDashDiscr", "crmPipeAppDiscr"], ["Confirmed", "crmConfDashDiscr", "crmConfAppDiscr"]]) {
              if (mode === "Confirmed" && !includeConfirmedCrm) {
                sweepItems.push({ clientName: client.clientName, alertType: dashKey, alerts: [], autoUpdatesRow: client.sheetRowNum, category: "discrepancy" });
                sweepItems.push({ clientName: client.clientName, alertType: appKey, alerts: [], autoUpdatesRow: client.sheetRowNum, category: "discrepancy" });
                continue;
              }
              const crmAlerts = await readCRMCompAlerts(sheets, client.masterSheetId, mode, [dashKey, appKey], client.masterSheetId);
              crmAlerts.forEach(a => {
                a.clientName = client.clientName;
                a.clientId = client.clientSheetId;
                a.masterSheetId = client.masterSheetId;
                a._fingerprint = buildAlertFingerprint(a);
                a._legacyFingerprint = buildAlertFingerprintLegacy(a);
              });
              const dashAlerts = crmAlerts.filter(a => (a.flagType || a.alertType) === dashKey);
              const appAlerts = crmAlerts.filter(a => (a.flagType || a.alertType) === appKey);
              sweepItems.push({ clientName: client.clientName, alertType: dashKey, alerts: dashAlerts, autoUpdatesRow: client.sheetRowNum, category: "discrepancy" });
              sweepItems.push({ clientName: client.clientName, alertType: appKey, alerts: appAlerts, autoUpdatesRow: client.sheetRowNum, category: "discrepancy" });
            }
          }
        }

        if (infoDue) {
          const logEntries = await readRecentAutoLogEntries_(sheets, client.masterSheetId, 200, batchData.autoLog);
          for (const [autoLogType, patterns] of Object.entries(AUTOLOG_TYPE_PATTERNS)) {
            const matchedAlerts = [];
            const seenFingerprints = new Set();
            const isTimestampFreeType = autoLogType === "expenseUnreconGaps" || autoLogType === "invoiceStaleUnsentChanges";
            for (const entry of logEntries) {
              const lines = (entry.details || "").split(/\n+/);
              const ts = entry.timestamp ? (entry.timestamp instanceof Date ? entry.timestamp.toISOString() : String(entry.timestamp).trim()) : "";
              for (const line of lines) {
                if (!patterns.some(p => line.includes(p))) continue;
                if (autoLogType === "crmCopiedConfChecked") {
                  if (line.includes("Skipped Copy: Job with Project Code") || line.includes("already exists in Confirmed")) continue;
                }
                if (autoLogType === "expenseUnreconGaps") {
                  const isActive = relProactiveBundle
                    ? isExpensePlaceholderActiveFromBundle(line, relProactiveBundle)
                    : await isExpensePlaceholderStillActive_(line, client.clientSheetId, null, sheets);
                  if (!isActive) continue; // Skip: underlying expense already resolved in sheet
                }
                if (autoLogType === "invoiceStaleUnsentChanges") {
                  const isActive = relProactiveBundle
                    ? isInvoicePlaceholderActiveFromBundle(line, relProactiveBundle)
                    : await isInvoicePlaceholderStillActive_(line, client.clientSheetId, null, sheets);
                  if (!isActive) continue; // Skip: underlying invoice already resolved in sheet
                }
                const legacyFingerprintInput = `${client.clientName}|${autoLogType}|${line}`;
                const fingerprintInput = isTimestampFreeType
                  ? legacyFingerprintInput
                  : `${client.clientName}|${autoLogType}|${ts}|${line}`;
                const fp = createHash("sha256").update(fingerprintInput).digest("hex").substring(0, 16);
                if (isTimestampFreeType && seenFingerprints.has(fp)) continue;
                seenFingerprints.add(fp);
                matchedAlerts.push({
                  clientName: client.clientName,
                  alertType: autoLogType,
                  summary: line,
                  timestamp: ts,
                  _fingerprint: fp,
                  _legacyFingerprint: createHash("sha256").update(legacyFingerprintInput).digest("hex").substring(0, 16),
                });
              }
            }
            if (matchedAlerts.length > 0 || autoLogType === "expenseUnreconGaps" || autoLogType === "invoiceStaleUnsentChanges") {
              sweepItems.push({ clientName: client.clientName, alertType: autoLogType, alerts: matchedAlerts, autoUpdatesRow: client.sheetRowNum, category: "info" });
            }
          }
        }

        if ((actionableDue || infoDue || proactiveDue) && masterBatchSuccess) {
          const autoLogSharedData = {
            autoLogData: batchData.autoLog || [],
            gasScriptProps: batchData.gasScriptProps || [],
            scriptProperties: batchData.scriptProperties || undefined,
            gasLocks,
          };
          const [autoLogErrAlerts, infiniteLoopAlerts, crmSyncBlockedAlerts] = await Promise.all([
            checkAutoLogErrors_(client.clientName, client.masterSheetId, autoLogSharedData),
            checkAutoLogInfiniteLoops_(client.clientName, client.masterSheetId, autoLogSharedData),
            hasCRM ? checkCrmSyncBlocked_(client.clientName, client.masterSheetId, autoLogSharedData) : Promise.resolve([]),
          ]);
          const fastProactiveByType = {
            autolog_error: autoLogErrAlerts || [],
            infinite_loop: infiniteLoopAlerts || [],
            crm_sync_blocked: crmSyncBlockedAlerts || [],
          };
          for (const [fastType, fastAlerts] of Object.entries(fastProactiveByType)) {
            fastAlerts.forEach(a => {
              const fpInput = a.alertKey;
              a._fingerprint = createHash("sha256").update(fpInput).digest("hex").substring(0, 16);
              if (a.legacyAlertKey) {
                a._legacyFingerprint = createHash("sha256").update(a.legacyAlertKey).digest("hex").substring(0, 16);
              }
              a.summary = a.heading || a.detail || a.alertType;
            });
            sweepItems.push({
              clientName: client.clientName,
              alertType: fastType,
              alerts: fastAlerts,
              autoUpdatesRow: client.sheetRowNum,
              category: "proactive",
            });
          }
        }

        if (proactiveDue) {
          let activeProAlerts = [];
          let fetchSuccess = false;

          if (isPhase7cRelSweep && relProactiveBundle) {
            console.log(`  ⚡ Running Phase 7C relational proactive checks for ${client.clientName}...`);
            try {
              const relProRes = await runRelationalProactiveChecksForClient(sbCtx, {
                hasCRM,
                hasInvoice,
                hasExpense,
                gasLocks,
                bundle: relProactiveBundle,
                sheets,
              });
              activeProAlerts = relProRes.standardAlerts || [];
              fetchSuccess = true;
            } catch (relProErr) {
              console.error(`  ❌ Phase 7C proactive checks failed (${client.clientName}): ${relProErr.message}`);
              errors++;
              sweepErrorDetails.push({
                clientName: client.clientName,
                step: "phase7c_proactive_checks",
                error: String(relProErr.message || "Phase 7C proactive checks failed").slice(0, 200),
              });
            }
          } else {
            console.log(`  🔍 Running proactive checks for ${client.clientName}...`);
            let sharedData = {
              confirmedData: null,
              pipelineData: null,
              autoLogData: batchData.autoLog || null,
              gasLocks,
              retainerDurationMode: batchData.retainerDurationMode || "Raw date rounding",
              _phase8Meta: sbCtx
                ? {
                  clientMode: sbCtx.clientMode,
                  sheetBridgeMode: sbCtx.sheetBridgeMode,
                  phase8Mode: sbCtx.phase8Mode,
                }
                : null,
            };

            try {
              const clientBatchResp = await withRetry(() => sheets.spreadsheets.values.batchGet({
                spreadsheetId: client.clientSheetId,
                ranges: [
                  "Confirmed!A1:CR5000",
                  "Pipeline!A1:DD5000"
                ],
                valueRenderOption: "UNFORMATTED_VALUE"
              }));
              sharedData.confirmedData = clientBatchResp.data.valueRanges[0]?.values || [];
              sharedData.pipelineData = clientBatchResp.data.valueRanges[1]?.values || [];
              fetchSuccess = true;
            } catch (e) {
              console.error(`  ❌ Failed to fetch Confirmed/Pipeline for proactive checks (${client.clientName}): ${e.message}`);
              errors++;
              sweepErrorDetails.push({
                clientName: client.clientName,
                step: "proactive_batch_get",
                error: String(e.message || "Client tabs fetch failed").slice(0, 200),
              });
            }

            if (fetchSuccess) {
              const proChecks = [
                checkRetainerInvoices_(client.clientName, client.clientSheetId, client.masterSheetId, sharedData, sheets),
                hasCRM ? checkCRMWipe_(client.clientName, client.masterSheetId, sharedData) : Promise.resolve([]),
                checkRevenueMismatch_(client.clientName, client.clientSheetId, sharedData),
                checkDirectCostsMismatch_(client.clientName, client.clientSheetId, sharedData),
                checkPipelineConfirmedOverlap_(client.clientName, client.clientSheetId, sharedData),
                checkRetainerShrinkBlocked_(client.clientName, client.masterSheetId, sharedData),
                checkUninvoicedNewJobs_(client.clientName, client.clientSheetId, sharedData),
                checkUninvoicedRevenue_(client.clientName, client.clientSheetId, sharedData),
                hasInvoice ? checkDeletedInvoices_(client.clientName, client.clientSheetId, client.masterSheetId, sharedData, sheets) : Promise.resolve([]),
                checkJobStructureErrors_(client.clientName, client.clientSheetId, sharedData),
                hasExpense ? checkDeletedExpenses_(client.clientName, client.clientSheetId, client.masterSheetId, sharedData, sheets) : Promise.resolve([]),
                checkUnreceivedExpenses_(client.clientName, client.clientSheetId, sharedData),
                hasExpense ? checkStaleUnreconGapExpenses_(client.clientName, client.clientSheetId, sharedData, sheets) : Promise.resolve([]),
                checkRetroactiveOutgoingsChanges_(client.clientName, client.masterSheetId, sharedData),
                checkQuarantinedPLCategories_(client.clientName, client.masterSheetId, sharedData, sheets),
                hasInvoice ? checkPartPaidBalances_(client.clientName, client.clientSheetId, client.masterSheetId, sharedData, sheets) : Promise.resolve([]),
                checkSalaryForecastInActualMonth_(client.clientName, client.clientSheetId, client.masterSheetId, sharedData, sheets),
                checkExternalSheetSyncErrors_(sbCtx?.clientId || null, client.clientName, client.clientSheetId, client.masterSheetId)
              ];

              const proResults = await Promise.all(proChecks);
              const proAlerts = proResults.flat();

              // Precedence rule: "uninvoiced_revenue" takes precedence over "uninvoiced_new_job" for the same job
              const completedJobKeys = new Set(
                proAlerts
                  .filter(a => a.alertType === "uninvoiced_revenue" && a.stableJobKey)
                  .map(a => a.stableJobKey)
              );
              activeProAlerts = completedJobKeys.size > 0
                ? proAlerts.filter(a => {
                  if (a.alertType === "uninvoiced_new_job" && a.stableJobKey && completedJobKeys.has(a.stableJobKey)) {
                    console.log(`  Superseding uninvoiced_new_job alert for ${client.clientName} [${a.stableJobKey}] in favour of uninvoiced_revenue`);
                    return false;
                  }
                  return true;
                })
                : proAlerts;

              if (sbCtx?.proactiveExecMode === "shadow") {
                try {
                  const shadowRes = await runRelationalProactiveChecksForClient(sbCtx, {
                    hasCRM,
                    hasInvoice,
                    hasExpense,
                    gasLocks,
                    sheets,
                  });
                  const sCount = (shadowRes.standardAlerts || []).length;
                  if (sCount !== activeProAlerts.length) {
                    console.warn(`  ⚠️ [Phase 7C Shadow] ${client.clientName}: legacy=${activeProAlerts.length} vs relational=${sCount}`);
                  }
                } catch (shadowErr) {
                  console.warn(`  ⚠️ [Phase 7C Shadow] ${client.clientName} check skipped:`, shadowErr?.message);
                }
              }
            }
          }

          if (fetchSuccess) {
            const proactiveTypes = [
              "retainer_invoice", "crm_wipe", "revenue_mismatch", "direct_costs_mismatch",
              "pipeline_confirmed_overlap", "retainer_shrink_blocked", "uninvoiced_new_job", "uninvoiced_revenue",
              "deleted_invoice", "job_structure_error", "deleted_expense", "unreceived_expenses",
              "stale_unrecon_gap", "retroactive_outgoings_update",
              "unmapped_pl_category", "part_paid_balance",
              "salary_forecast_in_actual_month", "external_sheet_sync_error"
            ];

            const groupedProactive = {};
            proactiveTypes.forEach(t => groupedProactive[t] = []);

            activeProAlerts.forEach(a => {
              const fpInput = a.alertKey;
              a._fingerprint = createHash("sha256").update(fpInput).digest("hex").substring(0, 16);
              if (a.legacyAlertKey) {
                a._legacyFingerprint = createHash("sha256").update(a.legacyAlertKey).digest("hex").substring(0, 16);
              }
              a.summary = a.heading || a.detail || a.alertType;
              if (groupedProactive[a.alertType]) groupedProactive[a.alertType].push(a);
            });

            proactiveTypes.forEach(type => {
              sweepItems.push({
                clientName: client.clientName,
                alertType: type,
                alerts: groupedProactive[type],
                autoUpdatesRow: client.sheetRowNum,
                category: "proactive"
              });
            });

            if (activeProAlerts.length > 0) {
              console.log(`  ✓ Proactive checks found ${activeProAlerts.length} alerts for ${client.clientName}`);
            }
          } else {
            console.log(`  ⏭ Skipping proactive checks for ${client.clientName} due to fetch failure to prevent false auto-resolves.`);
          }
        }

        clientsChecked++;
      } catch (clientErr) {
        errors++;
        client._sweepFetchFailed = true;
        sweepErrorDetails.push({
          clientName: client.clientName,
          step: "client_sweep",
          error: String(clientErr.message || "Sweep error").slice(0, 200),
        });
        console.error(`  run_flag_sweep: error for ${client.clientName}: ${clientErr.message}`);
      } finally {
        relProactiveBundle = null;
        batchData = null;
      }

      if (client.masterMode !== "supabase" && !isVirtualSupabaseSheetId(client.masterSheetId)) {
        await new Promise(r => setTimeout(r, 1200));
      }
    }

    if (sweepItems.length > 0) {
      if (!sweepShared.memoryEnsured) {
        await ensureAlertMemoryTab(sheets, acIdSweep);
        sweepShared.memoryEnsured = true;
      }
      if (!sweepShared.memoryRows) {
        sweepShared.memoryRows = await readAlertMemory(sheets, acIdSweep, { bypassCache: true });
      }
      const memoryRows = sweepShared.memoryRows;
      const handledHashes = getHandledFingerprintHashes_(memoryRows);
      const existingHashes = new Set(memoryRows.map(r => r.fingerprintHash).filter(Boolean));
      console.log(`  run_flag_sweep: ${sweepItems.length} fingerprint items to resolve, ${handledHashes.size} handled hashes, ${existingHashes.size} existing hashes`);

      const clientMetaMap = new Map(clientChunk.map(c => [c.clientName, c]));

      // Auto-resolve any legacy/cached CRM discrepancy rows for clients without active CRM integration
      for (const client of clientChunk) {
        if (!client._sweepFetchFailed && !client._hasActiveCrm) {
          const clientCrmDiscrepancyRows = memoryRows.filter(r =>
            r.clientName === client.clientName &&
            (r.alertType.startsWith("crm") || r.alertType === "crm") &&
            (r.status === "cached" || r.status === "pending_automation")
          );
          for (const crmRow of clientCrmDiscrepancyRows) {
            try {
              let updatedSnapshot = crmRow.dataSnapshot;
              try {
                const snap = JSON.parse(crmRow.dataSnapshot || "{}");
                snap.autoResolvedReason = `Client ${client.clientName} has no active CRM integration`;
                snap.resolvedAt = new Date().toISOString();
                updatedSnapshot = JSON.stringify(snap);
              } catch (e) { }
              await updateAlertMemoryRow(sheets, acIdSweep, crmRow.rowIndex, {
                ...crmRow,
                status: "auto_resolved",
                lastRechecked: new Date().toISOString(),
                dataSnapshot: updatedSnapshot
              });
              crmRow.status = "auto_resolved";
              console.log(`  🩹 AUTO-RESOLVED inactive CRM alert for ${client.clientName}: ${crmRow.fingerprintHash}`);
            } catch (e) {
              console.log(`  ⚠️ Failed to auto-resolve inactive CRM alert: ${e.message}`);
            }
          }
        }
      }

      // Auto-resolve any legacy/cached "crmCopiedConfChecked" rows triggered by skipped duplicate copies
      const invalidCrmRows = memoryRows.filter(r =>
        r.alertType === "crmCopiedConfChecked" &&
        (r.status === "cached" || r.status === "pending_automation") &&
        (String(r.alertSummary || "").includes("Skipped Copy: Job with Project Code") ||
          String(r.alertSummary || "").includes("already exists in Confirmed"))
      );
      for (const invRow of invalidCrmRows) {
        try {
          await updateAlertMemoryRow(sheets, acIdSweep, invRow.rowIndex, {
            ...invRow,
            status: "auto_resolved",
            lastRechecked: new Date().toISOString()
          });
          invRow.status = "auto_resolved";
          console.log(`  🩹 AUTO-RESOLVED skipped duplicate crmCopiedConfChecked row for ${invRow.clientName}: ${invRow.fingerprintHash}`);
        } catch (e) {
          console.log(`  ⚠️ Failed to auto-resolve invalid crmCopiedConfChecked row: ${e.message}`);
        }
      }

      // Auto-resolve any legacy/cached "uninvoiced_new_job" rows superseded by "uninvoiced_revenue" for the same job
      const revenueJobKeys = new Set();
      memoryRows.forEach(r => {
        if (r.alertType === "uninvoiced_revenue" && (r.status === "cached" || r.status === "task" || r.status === "accepted" || r.status === "pending_automation")) {
          try {
            const snap = JSON.parse(r.dataSnapshot || "{}");
            const jobKey = snap.stableJobKey || snap.metadata?.stableJobKey;
            if (jobKey) revenueJobKeys.add(`${r.clientName}:::${jobKey}`);
          } catch (e) { }
        }
      });
      sweepItems.forEach(item => {
        if (item.alertType === "uninvoiced_revenue") {
          (item.alerts || []).forEach(a => {
            const jobKey = a.stableJobKey || a.metadata?.stableJobKey;
            if (jobKey) revenueJobKeys.add(`${item.clientName}:::${jobKey}`);
          });
        }
      });

      if (revenueJobKeys.size > 0) {
        const supersededNewJobRows = memoryRows.filter(r =>
          r.alertType === "uninvoiced_new_job" &&
          (r.status === "cached" || r.status === "pending_automation") &&
          (() => {
            try {
              const snap = JSON.parse(r.dataSnapshot || "{}");
              const jobKey = snap.stableJobKey || snap.metadata?.stableJobKey;
              return jobKey && revenueJobKeys.has(`${r.clientName}:::${jobKey}`);
            } catch (e) { return false; }
          })()
        );
        for (const sRow of supersededNewJobRows) {
          try {
            let updatedSnapshot = sRow.dataSnapshot;
            try {
              const snap = JSON.parse(sRow.dataSnapshot || "{}");
              snap.autoResolvedReason = "Superseded by completed job uninvoiced revenue alert";
              updatedSnapshot = JSON.stringify(snap);
            } catch (e) { }
            await updateAlertMemoryRow(sheets, acIdSweep, sRow.rowIndex, {
              ...sRow,
              status: "auto_resolved",
              lastRechecked: new Date().toISOString(),
              dataSnapshot: updatedSnapshot
            });
            sRow.status = "auto_resolved";
            console.log(`  Auto-resolved superseded uninvoiced_new_job row for ${sRow.clientName} (Row ${sRow.rowIndex}) in favour of uninvoiced_revenue`);
          } catch (e) {
            console.log(`  Failed to auto-resolve superseded uninvoiced_new_job row: ${e.message}`);
          }
        }
      }

      const allExpenseFreshHashesByClient = new Map();
      for (const item of sweepItems) {
        if (item.alertType === "contractorsDashboardDiscr" || item.alertType === "passThroughDashboardDiscr") {
          if (!allExpenseFreshHashesByClient.has(item.clientName)) {
            allExpenseFreshHashesByClient.set(item.clientName, new Set());
          }
          const s = allExpenseFreshHashesByClient.get(item.clientName);
          (item.alerts || []).forEach(a => {
            if (a._fingerprint) s.add(a._fingerprint);
            if (a._legacyFingerprint) s.add(a._legacyFingerprint);
          });
        }
      }

      const proactiveLegacyDatesMatch_ = (a, snap) => {
        const aEnd = a?.endDate || a?.metadata?.endDate;
        const sEnd = snap?.endDate || snap?.metadata?.endDate;
        if (aEnd && sEnd && String(aEnd).trim() !== String(sEnd).trim()) return false;
        const aStart = a?.startDate || a?.metadata?.startDate;
        const sStart = snap?.startDate || snap?.metadata?.startDate;
        if (aStart && sStart && String(aStart).trim() !== String(sStart).trim()) return false;
        return true;
      };

      let lastSweepHeartbeatMs = Date.now();
      for (const item of sweepItems) {
        if (req.body?.chain && Date.now() - lastSweepHeartbeatMs > 20000) {
          lastSweepHeartbeatMs = Date.now();
          await setTriageRefreshStatus({
            status: "running",
            step: "sweep",
            progress: `Reconciling alerts (${item.clientName})...`,
            updatedAt: lastSweepHeartbeatMs,
          }).catch(() => { });
        }
        if (item.category === "discrepancy" || item.category === "proactive" || item.alertType === "expenseUnreconGaps" || item.alertType === "invoiceStaleUnsentChanges") {
          const freshHashes = new Set();
          (item.alerts || []).forEach(a => {
            if (a._fingerprint) freshHashes.add(a._fingerprint);
            if (a._legacyFingerprint) freshHashes.add(a._legacyFingerprint);
            if (item.category === "proactive") {
              memoryRows.forEach(r => {
                if (r.clientName === item.clientName && r.alertType === item.alertType) {
                  try {
                    const snap = JSON.parse(r.dataSnapshot || "{}");
                    const snapKey = snap.alertKey || "";
                    const snapLegacy = snap.legacyAlertKey || "";
                    if (
                      (a.alertKey && (snapLegacy === a.alertKey || snapKey === a.alertKey)) ||
                      (a.legacyAlertKey && (snapLegacy === a.legacyAlertKey || snapKey === a.legacyAlertKey) && proactiveLegacyDatesMatch_(a, snap)) ||
                      ((item.alertType === "autolog_error" || item.alertType === "infinite_loop") && a.alertKey && snapKey.startsWith(a.alertKey + "|"))
                    ) {
                      freshHashes.add(r.fingerprintHash);
                    }
                  } catch (e) { }
                }
              });
            }
          });
          const clientExpHashes = allExpenseFreshHashesByClient.get(item.clientName);
          const staleRows = memoryRows.filter(r => {
            if (r.clientName !== item.clientName) return false;
            const isEligibleStatus = (r.status === "cached" || r.status === "pending_automation" || (item.category === "proactive" && r.status === "task"));
            if (!isEligibleStatus) return false;
            if (r.alertType === item.alertType) {
              return !freshHashes.has(r.fingerprintHash);
            }
            if ((item.alertType === "contractorsDashboardDiscr" || item.alertType === "passThroughDashboardDiscr") && (r.alertType === "expenseDashboardDiscr" || r.alertType === "expense")) {
              return !(clientExpHashes && clientExpHashes.has(r.fingerprintHash));
            }
            return false;
          });

          for (const stale of staleRows) {
            try {
              let updatedSnapshot = stale.dataSnapshot;
              let wasTask = false;
              if (stale.status === "task") {
                wasTask = true;
                try {
                  const snap = JSON.parse(stale.dataSnapshot || "{}");
                  snap.resolvedAt = new Date().toISOString();
                  snap.autoResolvedReason = "Underlying proactive alert condition no longer detected";
                  updatedSnapshot = JSON.stringify(snap);
                } catch (e) { }
              }

              const newStatus = stale.status === "task" ? "task_resolved" : "auto_resolved";

              await updateAlertMemoryRow(sheets, acIdSweep, stale.rowIndex, {
                ...stale,
                status: newStatus,
                lastRechecked: new Date().toISOString(),
                dataSnapshot: updatedSnapshot
              });
              console.log(`  🩹 AUTO-RESOLVED stale ${item.alertType} ${stale.status} for ${item.clientName}: ${stale.fingerprintHash} -> ${newStatus}`);
              stale.status = newStatus;

              if (wasTask) {
                await redisClient.del("triage_tasks_cache").catch(() => { });
              }
            } catch (e) {
              console.log(`  ⚠️ Failed to auto-resolve stale alert: ${e.message}`);
            }
          }

          const clientMeta = clientMetaMap.get(item.clientName);
          const pendingAutoRows = memoryRows.filter(r =>
            r.clientName === item.clientName &&
            (r.alertType === item.alertType || ((item.alertType === "contractorsDashboardDiscr" || item.alertType === "passThroughDashboardDiscr") && (r.alertType === "expenseDashboardDiscr" || r.alertType === "expense"))) &&
            r.status === "pending_automation" &&
            freshHashes.has(r.fingerprintHash)
          );

          for (const pRow of pendingAutoRows) {
            let snap = {};
            try { snap = JSON.parse(pRow.dataSnapshot || "{}"); } catch (e) { }
            const detectedAt = snap.detectedAt ? new Date(snap.detectedAt).getTime() : Date.now();
            const firstSeen = pRow.firstSeen ? new Date(pRow.firstSeen).getTime() : null;
            const newStatus = evaluateAutomationStatus_(item.alertType, item.category, clientMeta, detectedAt, firstSeen);

            if (newStatus === "cached") {
              try {
                await updateAlertMemoryRow(sheets, acIdSweep, pRow.rowIndex, {
                  ...pRow,
                  alertType: item.alertType,
                  status: "cached",
                  lastRechecked: new Date().toISOString(),
                  preserveHandledStatus: true,
                });
                console.log(`  ⏰ Woke up pending_automation alert for ${item.clientName}: ${pRow.fingerprintHash}`);
                pRow.status = "cached";
                pRow.alertType = item.alertType;
                alertsWoken++;
                raisedDetail.push({ clientName: item.clientName, flagKey: item.alertType, status: "woken" });
              } catch (e) {
                console.log(`  ⚠️ Failed to wake up alert: ${e.message}`);
              }
            }
          }
        }

        if (!item.alerts || item.alerts.length === 0) continue;

        const currentItemFingerprints = new Set((item.alerts || []).map(a => a._fingerprint).filter(Boolean));
        const currentItemAlertKeys = new Set((item.alerts || []).map(a => a.alertKey).filter(Boolean));
        const claimedMemoryRowIndices = new Set();
        const getMemoryClaimKey = (r) => r?.fingerprintHash || (r?.rowIndex != null ? `row:${r.rowIndex}` : null);

        for (const alert of item.alerts) {
          if (req.body?.chain && Date.now() - lastSweepHeartbeatMs > 20000) {
            lastSweepHeartbeatMs = Date.now();
            await setTriageRefreshStatus({
              status: "running",
              step: "sweep",
              progress: `Reconciling alerts (${item.clientName})...`,
              updatedAt: lastSweepHeartbeatMs,
            }).catch(() => { });
          }
          try {
            let summary = alert.summary;
            if (typeof summary === "object" && summary !== null) {
              summary = summary.summary;
            }
            if (!summary && (item.alertType.startsWith("crmPipe") || item.alertType.startsWith("crmConf"))) {
              const crmArr = alert.data?.crmData || [];
              const shtArr = alert.data?.sheetData || [];
              const client = crmArr[0] || shtArr[1] || "";
              const job = crmArr[1] || shtArr[2] || "";
              const code = crmArr[2] || shtArr[0] || "";
              const jobDesc = [client, job, code].filter(Boolean).join(" - ");
              summary = `CRM ${item.alertType} ${jobDesc}`.trim();
            }
            summary = summary || `${item.alertType} - ${item.clientName} (row ${alert.rowNumber})`;

            // Priority candidate match: find all matching rows across modern hash, legacy hash, and snapshot alertKey
            const parsedSnapCache = new Map();
            const getSnap = (row) => {
              if (!parsedSnapCache.has(row)) {
                let s = {};
                try { s = JSON.parse(row.dataSnapshot || "{}"); } catch (e) { }
                parsedSnapCache.set(row, s);
              }
              return parsedSnapCache.get(row);
            };
            const candidateMatches = memoryRows.filter(r => {
              if (r.clientName !== item.clientName) return false;
              const claimKey = getMemoryClaimKey(r);
              if (claimKey && claimedMemoryRowIndices.has(claimKey)) return false;
              if (r.fingerprintHash === alert._fingerprint) return true;
              if (r.fingerprintHash && currentItemFingerprints.has(r.fingerprintHash)) return false;
              if (alert._legacyFingerprint && r.fingerprintHash === alert._legacyFingerprint) {
                if (item.category === "proactive" && !proactiveLegacyDatesMatch_(alert, getSnap(r))) return false;
                return true;
              }
              if (item.category === "proactive" && r.alertType === item.alertType) {
                const snap = getSnap(r);
                const snapKey = snap.alertKey || "";
                const snapLegacy = snap.legacyAlertKey || "";
                if (snapKey && currentItemAlertKeys.has(snapKey) && snapKey !== alert.alertKey) return false;
                if (alert.alertKey && (snapKey === alert.alertKey || snapLegacy === alert.alertKey)) return true;
                if (alert.legacyAlertKey && (snapKey === alert.legacyAlertKey || snapLegacy === alert.legacyAlertKey)) {
                  return proactiveLegacyDatesMatch_(alert, snap);
                }
                if ((item.alertType === "autolog_error" || item.alertType === "infinite_loop") && alert.alertKey && snapKey.startsWith(alert.alertKey + "|")) return true;
              }
              return false;
            });

            // Priority: Exact fingerprint/alertKey match > fallback legacy match, then
            // Handled (accepted/ignored/task/pending_automation) > Active (cached) > Inactive (auto_resolved/superseded/task_resolved)
            // Tie-break: if both are active ("cached"), prefer the row that already has cachedOptionsJSON and earliest firstSeen
            const isExactMemoryMatch = (r) => {
              if (r.fingerprintHash === alert._fingerprint) return true;
              if (item.category === "proactive" && alert.alertKey) {
                const snap = getSnap(r);
                if (snap.alertKey && snap.alertKey === alert.alertKey) return true;
              }
              return false;
            };
            const statusPriority = (s) => {
              if (s === "accepted" || s === "ignored" || s === "task" || s === "pending_automation") return 3;
              if (s === "cached") return 2;
              return 1;
            };
            candidateMatches.sort((a, b) => {
              const exactDiff = (isExactMemoryMatch(b) ? 1 : 0) - (isExactMemoryMatch(a) ? 1 : 0);
              if (exactDiff !== 0) return exactDiff;
              const pd = statusPriority(b.status) - statusPriority(a.status);
              if (pd !== 0) return pd;
              if (a.status === "cached" && b.status === "cached") {
                const aHasOpts = a.cachedOptionsJSON ? 1 : 0;
                const bHasOpts = b.cachedOptionsJSON ? 1 : 0;
                if (bHasOpts !== aHasOpts) return bHasOpts - aHasOpts;
                const aFirst = a.firstSeen ? new Date(a.firstSeen).getTime() : Infinity;
                const bFirst = b.firstSeen ? new Date(b.firstSeen).getTime() : Infinity;
                if (Number.isFinite(aFirst) && Number.isFinite(bFirst) && aFirst !== bFirst) {
                  return aFirst - bFirst;
                }
              }
              return (b.rowIndex || 0) - (a.rowIndex || 0);
            });

            let exRow = candidateMatches[0] || null;
            const exClaimKey = getMemoryClaimKey(exRow);
            if (exClaimKey) claimedMemoryRowIndices.add(exClaimKey);
            const detectedAtIso = new Date().toISOString();

            // If there are duplicate rows and the winning row is handled or active, suppress any duplicate cached/pending rows so they don't appear in PMA or revive
            if (candidateMatches.length > 1 && exRow && (exRow.status === "accepted" || exRow.status === "ignored" || exRow.status === "task" || exRow.status === "cached" || exRow.status === "pending_automation")) {
              for (const dup of candidateMatches.slice(1)) {
                const dupClaimKey = getMemoryClaimKey(dup);
                if (dupClaimKey) claimedMemoryRowIndices.add(dupClaimKey);
                if (dup.status === "cached" || dup.status === "pending_automation") {
                  try {
                    await updateAlertMemoryRow(sheets, acIdSweep, dup.rowIndex, {
                      ...dup,
                      status: "superseded",
                      lastRechecked: detectedAtIso
                    });
                    dup.status = "superseded";
                    console.log(`  🧹 SUPPRESSED duplicate cached row ${dup.rowIndex} for ${item.clientName} (authoritative row is ${exRow.rowIndex} ${exRow.status})`);
                  } catch (e) { }
                }
              }
            }

            const { _fingerprint, _legacyFingerprint, ...alertForSnapshot } = alert;
            alertForSnapshot.detectedAt = detectedAtIso;
            if (item.category === "discrepancy") {
              alertForSnapshot.flagType = item.alertType;
              alertForSnapshot.alertType = item.alertType;
            }

            if (exRow) {
              // Case 1: Auto-resolved Task that returned
              if (exRow.status === "task_resolved") {
                let snap = {};
                try { snap = JSON.parse(exRow.dataSnapshot || "{}"); } catch (e) { }
                if (snap.autoResolvedReason) {
                  delete snap.resolvedAt;
                  delete snap.autoResolvedReason;
                  const furtherNotes = Array.isArray(snap.furtherNotes) ? snap.furtherNotes : [];
                  furtherNotes.push({
                    date: detectedAtIso,
                    note: "[Auto-Reopened] Underlying alert condition detected again on sheet"
                  });
                  snap.furtherNotes = furtherNotes;
                  snap.detectedAt = detectedAtIso;

                  await updateAlertMemoryRow(sheets, acIdSweep, exRow.rowIndex, {
                    ...exRow,
                    fingerprintHash: alert._fingerprint,
                    status: "task",
                    alertSummary: summary,
                    lastRechecked: detectedAtIso,
                    dataSnapshot: JSON.stringify(snap)
                  });
                  exRow.status = "task";
                  exRow.fingerprintHash = alert._fingerprint;
                  await redisClient.del("triage_tasks_cache").catch(() => { });
                  flagsRaised++;
                  console.log(`  🔄 REVIVED auto-resolved task for ${item.clientName}: ${summary}`);
                  raisedDetail.push({ clientName: item.clientName, flagKey: item.alertType, status: "task_reopened" });
                  continue;
                }
              }

              // Case 2: Auto-resolved regular alert that returned (never revive alerts that have an ignore reason)
              if ((exRow.status === "auto_resolved" || exRow.status === "superseded") && !exRow.ignoreReason) {
                const clientMeta = clientMetaMap.get(item.clientName);
                const newStatus = evaluateAutomationStatus_(item.alertType, item.category, clientMeta, new Date(detectedAtIso).getTime(), null);

                await updateAlertMemoryRow(sheets, acIdSweep, exRow.rowIndex, {
                  ...exRow,
                  fingerprintHash: alert._fingerprint,
                  status: newStatus,
                  alertSummary: summary,
                  lastRechecked: detectedAtIso,
                  dataSnapshot: JSON.stringify(alertForSnapshot)
                });
                exRow.status = newStatus;
                exRow.fingerprintHash = alert._fingerprint;

                if (newStatus === "pending_automation") {
                  alertsDelayed++;
                  raisedDetail.push({ clientName: item.clientName, flagKey: item.alertType, status: "delayed" });
                } else {
                  flagsRaised++;
                  raisedDetail.push({ clientName: item.clientName, flagKey: item.alertType, status: "revived" });
                }
                console.log(`  🔄 REVIVED auto-resolved alert for ${item.clientName} (${item.alertType}): ${alert._fingerprint} -> ${newStatus}`);
                continue;
              }

              // Case 3: Previously ignored or accepted (including any alert that has an ignore reason)
              if (exRow.status === "ignored" || exRow.status === "accepted" || exRow.ignoreReason) {
                let oldSnap = {};
                try { oldSnap = JSON.parse(exRow.dataSnapshot || "{}"); } catch (e) { }

                // Determine whether the underlying situation has genuinely changed since acknowledgment:
                let situationChanged = false;
                const isLegacyMatch = exRow.fingerprintHash !== alert._fingerprint && exRow.fingerprintHash === alert._legacyFingerprint;

                // 1. autolog_error: newer timestamp or higher occurrence count (or unverified legacy snapshot)
                if (item.alertType === "autolog_error") {
                  if (isLegacyMatch && !oldSnap.timestamp && !oldSnap.occurrenceCount) {
                    situationChanged = true;
                  } else {
                    const hasNewTimestamp = isAutoLogTimestampNewer_(alert.timestamp, oldSnap.timestamp);
                    const hasMoreOccurrences = alert.occurrenceCount && oldSnap.occurrenceCount && Number(alert.occurrenceCount) > Number(oldSnap.occurrenceCount);
                    if (hasNewTimestamp || hasMoreOccurrences) situationChanged = true;
                  }
                }
                // 2. infinite_loop: newer oscillation timestamp or higher count (or unverified legacy snapshot)
                else if (item.alertType === "infinite_loop") {
                  if (isLegacyMatch && !oldSnap.timestamp && !oldSnap.occurrenceCount) {
                    situationChanged = true;
                  } else {
                    if (isAutoLogTimestampNewer_(alert.timestamp, oldSnap.timestamp)) situationChanged = true;
                    if (alert.occurrenceCount && oldSnap.occurrenceCount && Number(alert.occurrenceCount) > Number(oldSnap.occurrenceCount)) situationChanged = true;
                  }
                }
                // 3. Informational alerts: new AutoLog entry timestamp (or unverified legacy snapshot)
                else if (item.category === "info") {
                  if (isLegacyMatch && !oldSnap.timestamp) {
                    situationChanged = true;
                  } else {
                    if (isAutoLogTimestampNewer_(alert.timestamp, oldSnap.timestamp)) situationChanged = true;
                  }
                }
                // 4. Proactive state alerts: key figures changed compared to acknowledged snapshot (evaluated for accepted state)
                else if (item.category === "proactive" && exRow.status === "accepted") {
                  const hasFiguresInSnapshot = oldSnap.revenue !== undefined ||
                    oldSnap.totalInvoiced !== undefined ||
                    oldSnap.directCosts !== undefined ||
                    oldSnap.totalExpenses !== undefined ||
                    oldSnap.uninvoicedAmount !== undefined ||
                    oldSnap.unreceivedAmount !== undefined ||
                    oldSnap.childExp !== undefined ||
                    oldSnap.expectedForRow !== undefined;

                  if (isLegacyMatch && !hasFiguresInSnapshot) {
                    // Safety-First: Legacy row has no snapshot figures to verify against.
                    // Revive so the user can verify rather than silently suppressing a potentially changed issue.
                    situationChanged = true;
                  } else {
                    if (alert.revenue !== undefined && oldSnap.revenue !== undefined && String(alert.revenue) !== String(oldSnap.revenue)) situationChanged = true;
                    if (alert.totalInvoiced !== undefined && oldSnap.totalInvoiced !== undefined && String(alert.totalInvoiced) !== String(oldSnap.totalInvoiced)) situationChanged = true;
                    if (alert.directCosts !== undefined && oldSnap.directCosts !== undefined && String(alert.directCosts) !== String(oldSnap.directCosts)) situationChanged = true;
                    if (alert.totalExpenses !== undefined && oldSnap.totalExpenses !== undefined && String(alert.totalExpenses) !== String(oldSnap.totalExpenses)) situationChanged = true;
                    if (alert.uninvoicedAmount !== undefined && oldSnap.uninvoicedAmount !== undefined && String(alert.uninvoicedAmount) !== String(oldSnap.uninvoicedAmount)) situationChanged = true;
                    if (alert.unreceivedAmount !== undefined && oldSnap.unreceivedAmount !== undefined && String(alert.unreceivedAmount) !== String(oldSnap.unreceivedAmount)) situationChanged = true;
                    if (alert.childExp !== undefined && oldSnap.childExp !== undefined && String(alert.childExp) !== String(oldSnap.childExp)) situationChanged = true;
                    if (alert.expectedForRow !== undefined && oldSnap.expectedForRow !== undefined && String(alert.expectedForRow) !== String(oldSnap.expectedForRow)) situationChanged = true;
                  }
                }

                if (situationChanged) {
                  const clientMeta = clientMetaMap.get(item.clientName);
                  const newStatus = evaluateAutomationStatus_(item.alertType, item.category, clientMeta, new Date(detectedAtIso).getTime(), null);
                  const prevIgnore = await findPreviousIgnoreReason(memoryRows, alert);
                  alertForSnapshot.previousIgnoreReason = prevIgnore || (exRow.ignoreReason ? { ignoreReason: exRow.ignoreReason, changeReason: "underlying data updated" } : null);
                  await updateAlertMemoryRow(sheets, acIdSweep, exRow.rowIndex, {
                    ...exRow,
                    fingerprintHash: alert._fingerprint,
                    status: newStatus,
                    alertSummary: summary,
                    lastRechecked: detectedAtIso,
                    dataSnapshot: JSON.stringify(alertForSnapshot)
                  });
                  exRow.status = newStatus;
                  exRow.fingerprintHash = alert._fingerprint;
                  flagsRaised++;
                  raisedDetail.push({ clientName: item.clientName, flagKey: item.alertType, status: "revived" });
                  console.log(`  🔄 REVIVED accepted alert for ${item.clientName} (${item.alertType}) due to changed or unverified situation: ${alert._fingerprint} -> ${newStatus}`);
                  continue;
                }

                if (exRow.fingerprintHash !== alert._fingerprint) {
                  let mergedSnap = alertForSnapshot;
                  try {
                    const existingSnap = JSON.parse(exRow.dataSnapshot || "{}");
                    mergedSnap = { ...existingSnap, ...alertForSnapshot };
                  } catch (e) { }
                  await updateAlertMemoryRow(sheets, acIdSweep, exRow.rowIndex, {
                    ...exRow,
                    fingerprintHash: alert._fingerprint,
                    lastRechecked: detectedAtIso,
                    dataSnapshot: JSON.stringify(mergedSnap)
                  });
                  exRow.fingerprintHash = alert._fingerprint;
                  exRow.dataSnapshot = JSON.stringify(mergedSnap);
                  console.log(`  🏷️ Migrated ${exRow.status} alert hash for ${item.clientName}: ${alert._fingerprint}`);
                }
                continue;
              }

              // Case 4: Already active (cached, task, pending_automation)
              let oldSnap = {};
              try { oldSnap = JSON.parse(exRow.dataSnapshot || "{}"); } catch (e) { }
              const preservedDetectedAt = oldSnap.detectedAt || detectedAtIso;
              const snapshotToSave = { ...alertForSnapshot, detectedAt: preservedDetectedAt };
              if (oldSnap._pipelineChecked) snapshotToSave._pipelineChecked = true;

              let newSnapshotStr;
              if (exRow.status === "task") {
                newSnapshotStr = JSON.stringify({ ...oldSnap, ...snapshotToSave });
              } else {
                newSnapshotStr = JSON.stringify(snapshotToSave);
              }

              const hashNeedsMigration = exRow.fingerprintHash !== alert._fingerprint;
              const typeNeedsMigration = exRow.alertType !== item.alertType;
              if (exRow.dataSnapshot !== newSnapshotStr || exRow.alertSummary !== summary || hashNeedsMigration || typeNeedsMigration) {
                try {
                  await updateAlertMemoryRow(sheets, acIdSweep, exRow.rowIndex, {
                    ...exRow,
                    alertType: item.alertType,
                    fingerprintHash: alert._fingerprint,
                    alertSummary: summary,
                    dataSnapshot: newSnapshotStr,
                    lastRechecked: detectedAtIso,
                    preserveHandledStatus: true,
                  });
                  exRow.alertType = item.alertType;
                  exRow.fingerprintHash = alert._fingerprint;
                  exRow.dataSnapshot = newSnapshotStr;
                  console.log(`  🔄 Updated active alert for ${item.clientName}: ${exRow.fingerprintHash}`);
                } catch (e) {
                  console.log(`  ⚠️ Failed to update snapshot: ${e.message}`);
                }
              }
              continue;
            }

            // Case 5: Brand new alert!
            const clientMeta = clientMetaMap.get(item.clientName);
            const status = evaluateAutomationStatus_(item.alertType, item.category, clientMeta, new Date(detectedAtIso).getTime(), null);

            const prevIgnore = await findPreviousIgnoreReason(memoryRows, alert);
            if (prevIgnore) {
              alertForSnapshot.previousIgnoreReason = prevIgnore;
            }

            const newRow = {
              fingerprintHash: alert._fingerprint,
              alertType: item.alertType,
              clientName: item.clientName,
              alertSummary: summary,
              cachedOptionsJSON: "",
              status: status,
              category: item.category || "discrepancy",
              dataSnapshot: JSON.stringify(alertForSnapshot),
            };
            const appendedRow = await appendAlertMemoryRow(sheets, acIdSweep, newRow);
            memoryRows.push(appendedRow || newRow);
            const appendedClaimKey = getMemoryClaimKey(appendedRow || newRow);
            if (appendedClaimKey) claimedMemoryRowIndices.add(appendedClaimKey);

            if (appendedRow?.status && appendedRow.status !== status && (appendedRow.status === "accepted" || appendedRow.status === "ignored" || appendedRow.status === "task")) {
              console.log(`  🛡️ Skipped raising ${item.clientName} / ${item.alertType} (${alert._fingerprint}) — already handled (${appendedRow.status})`);
              continue;
            }

            flagsRaised++;
            if (status === "pending_automation") {
              console.log(`  💤 Alert ${alert._fingerprint} is pending automation run`);
              alertsDelayed++;
              raisedDetail.push({ clientName: item.clientName, flagKey: item.alertType, status: "delayed" });
            } else {
              raisedDetail.push({ clientName: item.clientName, flagKey: item.alertType, status: "raised" });
            }
            console.log(`  ✅ NEW alert for ${item.clientName} / ${item.alertType}: ${alert._fingerprint}`);
          } catch (memErr) {
            console.log(`  ⚠️ Could not process AlertMemory row for ${item.clientName}/${item.alertType}: ${memErr.message}`);
          }
        }
      }
    }

    const cumulativeErrors = priorErrors + errors;
    const cumulativeChecked = priorClientsChecked + clientsChecked;

    if (!hasMore) {
      try {
        if (!isForced && cumulativeErrors === 0) {
          if (actionableDue) await markCategoryChecked_(sheets, acIdSweep, "actionable", schedule);
          if (infoDue) await markCategoryChecked_(sheets, acIdSweep, "info", schedule);
          if (proactiveDue) await markCategoryChecked_(sheets, acIdSweep, "proactive", schedule);
        } else if (!isForced && cumulativeErrors > 0) {
          console.warn(`  ⚠️ Skipping SweepSchedule timestamp advance because ${cumulativeErrors} client error(s) occurred.`);
        }
      } catch (scheduleErr) {
        console.log(`  ⚠️ Could not update SweepSchedule: ${scheduleErr.message}`);
      }
      await recordSweepRunTelemetry({
        startedAt: sweepStart,
        completedFullSweep: true,
        clientsChecked: cumulativeChecked,
        expectedClients: activeLiveClientCount,
        errorsCount: cumulativeErrors,
        errorDetails: sweepErrorDetails,
        categoriesRun: categoriesRunStr,
      });
    }

    const elapsedS = Math.round((Date.now() - sweepStart) / 1000);
    console.log(`run_flag_sweep chunk complete in ${elapsedS}s: ${clientsChecked} clients checked, ${flagsRaised} flags raised, ${errors} errors, delayed: ${alertsDelayed}, woken: ${alertsWoken}, hasMore: ${hasMore}`);
    await logFlagSweepRun(sheets, acIdSweep, { clientsChecked, flagsRaised, errors, alertsDelayed, alertsWoken, elapsedSeconds: elapsedS, raisedDetail, isContinuation: startIdx > 0, categoriesRun: categoriesRunStr });

    if (req.body?.chain) {
      const effectiveBaseUrl = getBaseUrlFromReq(req);
      const effectiveBypass = String(
        req.body?.bypassToken || req.headers["x-vercel-protection-bypass"] || process.env.VERCEL_BYPASS_TOKEN || process.env.VERCEL_AUTOMATION_BYPASS_SECRET || ""
      ).trim();

      if (hasMore) {
        const nextBatchNum = Math.floor(nextIdx / (Number(req.body?.chunkSize) || 4)) + 1;
        await setTriageRefreshStatus({
          status: "running",
          step: "sweep",
          progress: `Scanning clients (batch ${nextBatchNum})...`,
          updatedAt: Date.now(),
        }).catch(() => { });

        const lambdaElapsedMs = Date.now() - lambdaStartMs;
        const nextSweepPayload = {
          action: "run_flag_sweep",
          secret: incomingSweepSecret,
          automationCommanderSheetId: acIdSweep,
          startIdx: nextIdx,
          chunkSize: Number(req.body?.chunkSize) || 4,
          forceProactive: Boolean(req.body?.forceProactive),
          forceAll: Boolean(req.body?.forceAll),
          actionableDue,
          infoDue,
          proactiveDue,
          chain: true,
          bypassToken: effectiveBypass,
          priorErrors: cumulativeErrors,
          priorClientsChecked: cumulativeChecked,
          priorErrorDetails: sweepErrorDetails.slice(0, 15),
        };

        const currentRssBytes = process.memoryUsage().rss;
        const currentRssMb = Math.round(currentRssBytes / (1024 * 1024));
        if (lambdaElapsedMs < IN_LAMBDA_SWEEP_BUDGET_MS && currentRssBytes < IN_LAMBDA_MAX_RSS_BYTES) {
          console.log(`🔗 [Triage Chain] Sweep chunk finished (${Math.round(lambdaElapsedMs / 1000)}s elapsed, rss=${currentRssMb}MB). Continuing batch ${nextBatchNum} at index ${nextIdx} in-process...`);
          const nextRes = await invokeInProcessHandler_(handleRunFlagSweep, sheets, {
            ...nextSweepPayload,
            _lambdaStartMs: lambdaStartMs,
          }, sweepShared);
          if (!nextRes.data?.success) {
            return res.status(nextRes.statusCode || 500).json(nextRes.data || { success: false, error: `Sweep continuation failed at index ${nextIdx}` });
          }
        } else {
          console.log(`🔗 [Triage Chain] Sweep chunk finished (${Math.round(lambdaElapsedMs / 1000)}s elapsed, rss=${currentRssMb}MB). Chaining via HTTP to batch ${nextBatchNum} at index ${nextIdx}...`);
          const stepPromise = dispatchAsyncChainStep(effectiveBaseUrl, nextSweepPayload, effectiveBypass);
          const dispatchOutcome = await flushAsyncChainDispatch_(stepPromise, 1500);
          if (dispatchOutcome.settled && dispatchOutcome.ok === false) {
            const msg = `Failed to dispatch sweep batch ${nextBatchNum} (HTTP ${dispatchOutcome.status || "network"}): ${dispatchOutcome.error || "Unknown error"}`;
            await setTriageRefreshStatus({
              status: "error",
              error: msg,
              completedAt: Date.now(),
              updatedAt: Date.now(),
            }, 300).catch(() => { });
            return res.status(502).json({ success: false, error: msg });
          }
        }
      } else {
        const lambdaElapsedMs = Date.now() - lambdaStartMs;
        const currentRssBytes = process.memoryUsage().rss;
        const currentRssMb = Math.round(currentRssBytes / (1024 * 1024));
        if (lambdaElapsedMs < IN_LAMBDA_BUILD_HANDOFF_BUDGET_MS && currentRssBytes < IN_LAMBDA_MAX_RSS_BYTES) {
          console.log(`🔗 [Triage Chain] Sweep complete across all clients (${Math.round(lambdaElapsedMs / 1000)}s elapsed, rss=${currentRssMb}MB). Running Step 2 (build cached alert options) in-process...`);
          await setTriageRefreshStatus({
            status: "running",
            step: "build",
            progress: "Generating options (batch 1)...",
            updatedAt: Date.now(),
          }).catch(() => { });

          const remainingBuildMs = Math.max(45000, 210000 - lambdaElapsedMs);
          const buildRes = await invokeInProcessHandler_(handleBuildCachedAlertOptions, sheets, {
            action: "build_cached_alert_options",
            secret: incomingSweepSecret,
            automationCommanderSheetId: acIdSweep,
            chain: true,
            buildBatch: 1,
            bypassToken: effectiveBypass,
            maxDurationMs: remainingBuildMs,
          });
          if (!buildRes.data?.success) {
            console.error(`❌ [Triage Chain] In-process build_cached_alert_options failed: ${buildRes.data?.error || "unknown error"}`);
          }
        } else {
          console.log(`🔗 [Triage Chain] Sweep complete across all clients (${Math.round(lambdaElapsedMs / 1000)}s elapsed, rss=${currentRssMb}MB). Chaining to Step 2 (build cached alert options)...`);
          await setTriageRefreshStatus({
            status: "running",
            step: "build",
            progress: "Generating options (batch 1)...",
            updatedAt: Date.now(),
          }).catch(() => { });

          const stepPromise = dispatchAsyncChainStep(effectiveBaseUrl, {
            action: "build_cached_alert_options",
            secret: incomingSweepSecret,
            automationCommanderSheetId: acIdSweep,
            chain: true,
            buildBatch: 1,
            bypassToken: effectiveBypass,
          }, effectiveBypass);
          const dispatchOutcome = await flushAsyncChainDispatch_(stepPromise, 1500);
          if (dispatchOutcome.settled && dispatchOutcome.ok === false) {
            console.warn(`⚠️ [Triage Chain] HTTP dispatch for build_cached_alert_options failed (${dispatchOutcome.status}); running store_precomputed in-process as fallback...`);
            await invokeInProcessHandler_(handleStorePrecomputed, sheets, {
              action: "store_precomputed",
              secret: incomingSweepSecret,
              automationCommanderSheetId: acIdSweep,
              chain: true,
              computedAt: new Date().toISOString(),
            }).catch((storeErr) => {
              console.error("❌ [Triage Chain] Fallback store_precomputed failed:", storeErr.message);
            });
          }
        }
      }
    }

    return res.status(200).json({ success: true, clientsChecked, flagsRaised, errors, alertsDelayed, alertsWoken, elapsedSeconds: elapsedS, raisedDetail, hasMore, nextIdx });
  } catch (err) {
    console.error("❌ run_flag_sweep error:", err);
    if (req.body?.chain) {
      console.error(`❌ [Triage Chain] Sweep chunk failed at index ${startIdx}:`, err.message);
      await setTriageRefreshStatus({
        status: "error",
        error: `Sweep failed at index ${startIdx}: ${err.message}`,
        completedAt: Date.now(),
        updatedAt: Date.now(),
      }, 300).catch(() => { });
    }
    const elapsedS = Math.round((Date.now() - sweepStart) / 1000);
    await recordSweepRunTelemetry({
      startedAt: sweepStart,
      completedFullSweep: false,
      clientsChecked: priorClientsChecked + (clientsChecked || 0),
      expectedClients: activeLiveClientCount,
      errorsCount: priorErrors + (errors || 0) + 1,
      errorDetails: [
        ...sweepErrorDetails,
        { clientName: `Batch ${startIdx}`, step: "sweep_fatal", error: String(err.message || "Sweep failed").slice(0, 200) },
      ].slice(0, 15),
      categoriesRun: categoriesRunStr || "",
    });
    await logFlagSweepRun(sheets, acIdSweep, { clientsChecked: clientsChecked || 0, flagsRaised: flagsRaised || 0, errors: (errors || 0) + 1, alertsDelayed: alertsDelayed || 0, alertsWoken: alertsWoken || 0, elapsedSeconds: elapsedS, raisedDetail: raisedDetail || [], isContinuation: startIdx > 0, categoriesRun: categoriesRunStr || "" }).catch(() => { });
    return res.status(500).json({ success: false, error: err.message });
  }
}

export async function handleBuildCachedAlertOptions(req, res, sheets) {
  const { secret: buildSecret, automationCommanderSheetId: acIdBuild } = req.body;
  const expectedCronSecret = (process.env.CRON_SECRET || "").trim();
  const incomingBuildSecret = String(
    buildSecret || req.headers?.authorization?.replace(/^Bearer\s+/i, "") || req.headers?.["x-cron-secret"] || ""
  ).trim();
  if (!expectedCronSecret || !incomingBuildSecret || !safeCompareSecret(incomingBuildSecret, expectedCronSecret)) {
    return res.status(401).json({ success: false, error: "Unauthorised" });
  }
  if (!acIdBuild) return res.status(400).json({ success: false, error: "Missing automationCommanderSheetId" });

  const buildStart = Date.now();
  try {
    await ensureAlertMemoryTab(sheets, acIdBuild);
    const memoryRows = await readAlertMemory(sheets, acIdBuild, { bypassCache: true });

    const pending = memoryRows.filter(r => {
      if ((r.status !== "cached" && r.status !== "pending_automation") || r.category !== "discrepancy") return false;
      if (Object.prototype.hasOwnProperty.call(AUTOLOG_TYPE_PATTERNS, r.alertType)) return false;
      if (!r.cachedOptionsJSON) return true;
      try {
        const parsed = JSON.parse(r.cachedOptionsJSON);
        if (!Array.isArray(parsed)) return true;
        if (isMissingItemAlertForPipelineCheck_(r) && hasPipelineOrEmptyMissingOptions_(parsed)) {
          return true;
        }
        const isStale = parsed.some(opt => {
          const title = String(opt.title || "").toLowerCase();
          if (title.includes("no confident automatic match") || (title.includes("manual investigation") && (title.includes("no confident") || title.includes("automatic match")))) return true;
          const isInv = r.alertType?.startsWith("invoice") || r.alertType === "invoice";
          if (isInv && opt.title && opt.title.includes("CREATE NEW")) return true;
          if (opt.title && (title.includes("321 - subcontractors") || (title.includes("outgoings vendor") && (/"\s*\d+\s*-/.test(title) || /outgoings vendor "[^"]*[\(\[]/i.test(opt.title))))) return true;
          if (r.alertType === "passThroughDashboardDiscr" && opt.matchType === "category") return true;
          if (opt.matchType === "existing_job" || opt.matchType === "job") {
            if (opt.jobRowsData && opt.jobRowsData.length > 0) {
              const r0 = opt.jobRowsData[0] || {};
              const hasRev = r0.revenue && String(r0.revenue).trim() !== "" && String(r0.revenue).trim() !== "0";
              const hasDates = Boolean(r0.startDate || r0.endDate);
              const hasType = Boolean(r0.projectRetainer);
              if (!hasRev && !hasDates && !hasType) return true;
            }
          }
          return false;
        });
        return isStale;
      } catch (e) {
        return true;
      }
    });
    console.log(`build_cached_alert_options: ${pending.length} rows pending options`);

    const groups = new Map();
    for (const row of pending) {
      const key = `${row.clientName}::${row.alertType}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(row);
    }

    const { clientRows } = await readAutoUpdatesClientRows_(sheets, acIdBuild);
    const clientByName = new Map(clientRows.map(c => [c.clientName, c]));

    let built = 0, notFound = 0, errors = 0;
    let hasMore = false;
    let builtDetail = [];
    const gasLocksByClient = new Map();
    const TIME_LIMIT_MS = Math.max(30000, Number(req.body?.maxDurationMs) || 150000);
    let lastHeartbeatMs = Date.now();
    let groupIdx = 0;

    for (const [key, rows] of groups.entries()) {
      groupIdx++;
      if (Date.now() - buildStart > TIME_LIMIT_MS) {
        console.log(`  ⏳ Time limit reached (${Math.round((Date.now() - buildStart) / 1000)}s). Exiting cleanly to avoid 300s timeout.`);
        hasMore = true;
        break;
      }

      const [clientName, alertType] = key.split("::");
      if (req.body?.chain && Date.now() - lastHeartbeatMs > 10000) {
        lastHeartbeatMs = Date.now();
        await setTriageRefreshStatus({
          status: "running",
          step: "build",
          progress: `Generating options (${groupIdx}/${groups.size}: ${clientName})...`,
          updatedAt: lastHeartbeatMs,
        }).catch(() => { });
      }
      const client = clientByName.get(clientName);
      if (!client) {
        console.log(`  ⚠️ ${clientName}: not found in current client list - skipping ${rows.length} row(s)`);
        notFound += rows.length;
        continue;
      }

      try {
        let gasLocks = gasLocksByClient.get(clientName);
        if (!gasLocks) {
          gasLocks = await checkAllGASLocks(sheets, client.masterSheetId);
          gasLocksByClient.set(clientName, gasLocks);
        }
        const isInvType = alertType === "invoiceDashboardDiscr" || alertType === "invoice";
        const isExpType = alertType === "contractorsDashboardDiscr" || alertType === "passThroughDashboardDiscr" || alertType === "expenseDashboardDiscr" || alertType === "expense";
        const isCrmType = ["crmPipeDashDiscr", "crmPipeAppDiscr", "crmConfDashDiscr", "crmConfAppDiscr", "crm"].includes(alertType);
        if ((isInvType && gasLocks.invoice?.locked) || (isExpType && gasLocks.expense?.locked) || (isCrmType && gasLocks.crm?.locked)) {
          console.log(`  ⏭ ${clientName}/${alertType}: automation lock active - deferring ${rows.length} row(s) without marking resolved`);
          errors += rows.length;
          continue;
        }

        console.log(`  📊 Fetching shared sheet data for ${clientName} to prevent 429 errors...`);
        let sharedData = {};
        try {
          const optSbCtx = await resolveSupabaseSheetContext({
            clientName,
            spreadsheetId: client.clientSheetId || client.masterSheetId,
          }).catch(() => null);
          if (
            optSbCtx?.clientId &&
            optSbCtx.clientMode === "supabase" &&
            optSbCtx.jobsMode === "relational" &&
            optSbCtx.proactiveExecMode === "relational"
          ) {
            const relJobsBundle = await preloadClientRelationalProactiveBundle(optSbCtx, {
              includeMasterMeta: false,
              includeJobs: true,
              includeInputs: false,
              includeFinancials: false,
              includeInvoices: false,
              includePl: false,
            });
            sharedData.confirmedDataWide = relJobsBundle.confirmedData || [];
            sharedData.pipelineData = relJobsBundle.pipelineData || [];
            console.log(`  ⚡ Loaded Phase 7C relational job options data for ${clientName}`);
          } else {
            const [confResp, pipeResp] = await Promise.all([
              withRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: client.clientSheetId, range: "Confirmed!A1:CR5000", valueRenderOption: "FORMATTED_VALUE" })).catch(() => null),
              withRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: client.clientSheetId, range: "Pipeline!A1:DD5000", valueRenderOption: "FORMATTED_VALUE" })).catch(() => null)
            ]);
            if (confResp) sharedData.confirmedDataWide = confResp.data.values || [];
            if (pipeResp) sharedData.pipelineData = pipeResp.data.values || [];
            console.log(`  ✓ Shared data loaded for ${clientName}`);
          }
        } catch (e) {
          console.log(`  ⚠️ Failed to fetch shared data for ${clientName}: ${e.message}`);
        }

        let currentAlerts = [];
        if (alertType === "invoiceDashboardDiscr" || alertType === "invoice") {
          currentAlerts = await readInvCompAlerts(sheets, client.masterSheetId);
          currentAlerts.forEach(a => {
            a.clientName = client.clientName;
            a.flagType = "invoiceDashboardDiscr";
            a._fingerprint = buildAlertFingerprint(a);
            a._legacyFingerprint = buildAlertFingerprintLegacy(a);
          });
        } else if (alertType === "contractorsDashboardDiscr" || alertType === "passThroughDashboardDiscr" || alertType === "expenseDashboardDiscr" || alertType === "expense") {
          currentAlerts = await readDirCompAlerts(sheets, client.masterSheetId);
          currentAlerts.forEach(a => {
            a.clientName = client.clientName;
            a.flagType = a.flagType || "contractorsDashboardDiscr";
            a._fingerprint = buildAlertFingerprint(a);
            a._legacyFingerprint = buildAlertFingerprintLegacy(a);
          });
        } else if (["crmPipeDashDiscr", "crmPipeAppDiscr", "crmConfDashDiscr", "crmConfAppDiscr", "crm"].includes(alertType)) {
          if (!isValidFrequency(client.crmFreq)) {
            console.log(`  ⏭ ${clientName} has no CRM auto-update frequency configured - skipping options build for ${alertType}`);
            notFound += rows.length;
            continue;
          }
          if (alertType === "crm") {
            const pipeAlerts = await readCRMCompAlerts(sheets, client.masterSheetId, "Pipeline", ["crmPipeDashDiscr", "crmPipeAppDiscr"], client.masterSheetId);
            const confAlerts = await readCRMCompAlerts(sheets, client.masterSheetId, "Confirmed", ["crmConfDashDiscr", "crmConfAppDiscr"], client.masterSheetId);
            currentAlerts = [...pipeAlerts, ...confAlerts];
            currentAlerts.forEach(a => {
              a.clientName = client.clientName;
              a._fingerprint = buildAlertFingerprint(a);
              a._legacyFingerprint = buildAlertFingerprintLegacy(a);
            });
          } else {
            const mode = alertType.startsWith("crmPipe") ? "Pipeline" : "Confirmed";
            const pairKey = alertType.endsWith("DashDiscr")
              ? [alertType, alertType.replace("DashDiscr", "AppDiscr")]
              : [alertType.replace("AppDiscr", "DashDiscr"), alertType];
            currentAlerts = await readCRMCompAlerts(sheets, client.masterSheetId, mode, pairKey, client.masterSheetId);
            currentAlerts.forEach(a => {
              a.clientName = client.clientName;
              a._fingerprint = buildAlertFingerprint(a);
              a._legacyFingerprint = buildAlertFingerprintLegacy(a);
            });
            currentAlerts = currentAlerts.filter(a => (a.flagType || a.alertType) === alertType);
          }
        } else {
          console.log(`  ⚠️ Unknown alertType "${alertType}" for ${clientName} - skipping`);
          notFound += rows.length;
          continue;
        }

        for (const row of rows) {
          if (Date.now() - buildStart > TIME_LIMIT_MS) {
            console.log(`  ⏳ Time limit reached inside ${clientName}/${alertType} (${Math.round((Date.now() - buildStart) / 1000)}s). Exiting cleanly to avoid 300s timeout.`);
            hasMore = true;
            break;
          }
          if (req.body?.chain && Date.now() - lastHeartbeatMs > 20000) {
            lastHeartbeatMs = Date.now();
            await setTriageRefreshStatus({
              status: "running",
              step: "build",
              progress: `Generating options (${groupIdx}/${groups.size}: ${clientName})...`,
              updatedAt: lastHeartbeatMs,
            }).catch(() => { });
          }
          const match = currentAlerts.find(a => a._fingerprint === row.fingerprintHash || a._legacyFingerprint === row.fingerprintHash);
          if (!match) {
            console.log(`  ⏭ ${clientName}/${alertType}: fingerprint ${row.fingerprintHash.slice(0, 8)}… no longer found - marking auto_resolved`);
            try {
              await updateAlertMemoryRow(sheets, acIdBuild, row.rowIndex, {
                ...row, status: "auto_resolved"
              });
            } catch (e) {
              console.log(`  ⚠️ Failed to mark ghost row resolved: ${e.message}`);
            }
            notFound++;
            continue;
          }

          if (row.fingerprintHash !== match._fingerprint) {
            try {
              await updateAlertMemoryRow(sheets, acIdBuild, row.rowIndex, {
                ...row, fingerprintHash: match._fingerprint, preserveHandledStatus: true
              });
              row.fingerprintHash = match._fingerprint;
            } catch (e) { }
          }

          match.clientId = client.clientSheetId;
          match.masterSheetId = client.masterSheetId;
          match.clientName = client.clientName;
          match.flagType = match.flagType || alertType;
          match.fingerprintHash = row.fingerprintHash;

          try {
            const cronSecret = (buildSecret || process.env.CRON_SECRET || "").trim();
            const { data: analyzeData } = await invokeInProcessHandler_(handleAnalyzeAlert, sheets, {
              action: "analyze_alert",
              secret: cronSecret,
              alert: match,
              memoryRow: row,
              automationCommanderSheetId: acIdBuild,
              sharedData,
              forceFresh: true,
            });
            if (analyzeData.success) {
              if (analyzeData.options) {
                let updatedSnapshot = row.dataSnapshot;
                try {
                  const snapObj = JSON.parse(updatedSnapshot || "{}");
                  if (analyzeData.previousIgnoreReason) {
                    snapObj.previousIgnoreReason = analyzeData.previousIgnoreReason;
                  }
                  if (match.flagType) {
                    snapObj.flagType = match.flagType;
                    snapObj.alertType = match.flagType;
                  }
                  if (analyzeData.pipelineChecked) {
                    snapObj._pipelineChecked = true;
                  }
                  updatedSnapshot = JSON.stringify(snapObj);
                } catch (e) { }
                await updateAlertMemoryRow(sheets, acIdBuild, row.rowIndex, {
                  ...row,
                  alertType: match.flagType || row.alertType,
                  cachedOptionsJSON: JSON.stringify(analyzeData.options),
                  dataSnapshot: updatedSnapshot,
                  preserveHandledStatus: true,
                });
              }
              built++;
              builtDetail.push({ clientName, flagKey: alertType, fromCache: !!analyzeData.fromCache });
              console.log(`  ✅ ${clientName}/${alertType}: options built`);
            } else {
              errors++;
              console.log(`  ❌ ${clientName}/${alertType}: analyze_alert failed - ${analyzeData.error || "unknown"}`);
            }
          } catch (fetchErr) {
            errors++;
            console.log(`  ❌ ${clientName}/${alertType}: analyze_alert call failed - ${fetchErr.message}`);
          }

          if (client?.masterMode !== "supabase" && !isVirtualSupabaseSheetId(client?.masterSheetId)) {
            await new Promise(r => setTimeout(r, 1200));
          }
        }
      } catch (groupErr) {
        errors += rows.length;
        console.log(`  ❌ ${clientName}/${alertType}: group processing failed - ${groupErr.message}`);
      }
      if (hasMore) break;
    }

    const elapsedS = Math.round((Date.now() - buildStart) / 1000);
    console.log(`build_cached_alert_options complete in ${elapsedS}s: ${built} built, ${notFound} not found, ${errors} errors, hasMore: ${hasMore}`);

    const RICH_INFO_TYPES = ["crmCopiedConfChecked", "crmCopiedConfUnchecked", "crmCopiedConfDelete",
      "retainerInvoicesCreated", "retainerInvoicesDeleted", "invoiceStaleUnsentChanges"];
    const pendingRich = memoryRows.filter(r => {
      if (r.status !== "cached" || !RICH_INFO_TYPES.includes(r.alertType)) return false;
      if (r.alertType === "crmCopiedConfChecked" && (
        String(r.alertSummary || "").includes("Skipped Copy: Job with Project Code") ||
        String(r.alertSummary || "").includes("already exists in Confirmed")
      )) return false;
      if (!r.cachedOptionsJSON) return true;
      if (r.alertType === "crmCopiedConfChecked" || r.alertType === "crmCopiedConfUnchecked" || r.alertType === "invoiceStaleUnsentChanges") {
        try {
          const parsed = JSON.parse(r.cachedOptionsJSON);
          if (Array.isArray(parsed?.results) && parsed.results.length > 0) {
            if (r.alertType === "invoiceStaleUnsentChanges" && parsed.results[0].jobType === undefined) {
              return true;
            }
            if ((r.alertType === "crmCopiedConfChecked" || r.alertType === "crmCopiedConfUnchecked") && parsed.results[0].revenue === undefined) {
              return true;
            }
          }
        } catch (_) {
          return true;
        }
      }
      return false;
    });
    let richAnalyzed = 0, richErrors = 0;
    if (pendingRich.length > 0 && !hasMore) {
      console.log(`build_cached_alert_options: ${pendingRich.length} rich informational row(s) pending analysis`);
      for (const row of pendingRich) {
        if (Date.now() - buildStart > TIME_LIMIT_MS) {
          console.log(`  ⏳ Time limit reached during rich-type analysis - remaining rows will be picked up next run.`);
          hasMore = true;
          break;
        }
        const client = clientByName.get(row.clientName);
        if (!client) { richErrors++; continue; }
        try {
          const cronSecret = (buildSecret || process.env.CRON_SECRET || "").trim();
          const { data: analyzeData } = await invokeInProcessHandler_(handleAnalyzeNoActionFlag, sheets, {
            action: "analyze_noaction_flag",
            secret: cronSecret,
            clientSheetId: client.clientSheetId,
            masterSheetId: client.masterSheetId,
            automationCommanderSheetId: acIdBuild,
            flagType: row.alertType,
            clientName: row.clientName,
            targetLine: row.alertSummary,
          });
          if (analyzeData.success) {
            await updateAlertMemoryRow(sheets, acIdBuild, row.rowIndex, {
              ...row, cachedOptionsJSON: JSON.stringify(analyzeData), preserveHandledStatus: true,
            });
            richAnalyzed++;
            builtDetail.push({ clientName: row.clientName, flagKey: row.alertType, fromCache: false });
            console.log(`  ✅ ${row.clientName}/${row.alertType}: targeted analysis stored`);
          } else {
            richErrors++;
            console.log(`  ❌ ${row.clientName}/${row.alertType}: analyze_noaction_flag failed - ${analyzeData.error || "unknown"}`);
          }
        } catch (richErr) {
          richErrors++;
          console.log(`  ❌ ${row.clientName}/${row.alertType}: analyze_noaction_flag call failed - ${richErr.message}`);
        }
        if (client?.masterMode !== "supabase" && !isVirtualSupabaseSheetId(client?.masterSheetId)) {
          await new Promise(r => setTimeout(r, 1200));
        }
      }
      console.log(`build_cached_alert_options: rich informational analysis - ${richAnalyzed} analyzed, ${richErrors} errors`);
    }

    await logBuildOptionsRun(sheets, acIdBuild, {
      processed: pending.length + pendingRich.length,
      built: built + richAnalyzed,
      notFound,
      errors: errors + richErrors,
      elapsedSeconds: elapsedS,
      builtDetail,
      isContinuation: req.body.isContinuation,
    });

    if (req.body?.chain) {
      const effectiveBaseUrl = getBaseUrlFromReq(req);
      const effectiveBypass = String(
        req.body?.bypassToken || req.headers["x-vercel-protection-bypass"] || process.env.VERCEL_BYPASS_TOKEN || process.env.VERCEL_AUTOMATION_BYPASS_SECRET || ""
      ).trim();

      if (hasMore) {
        const nextBatch = (Number(req.body?.buildBatch) || 1) + 1;
        console.log(`🔗 [Triage Chain] Options batch finished with more pending. Chaining to batch ${nextBatch}...`);
        await setTriageRefreshStatus({
          status: "running",
          step: "build",
          progress: `Generating options (batch ${nextBatch})...`,
          updatedAt: Date.now(),
        }).catch(() => { });

        const stepPromise = dispatchAsyncChainStep(effectiveBaseUrl, {
          action: "build_cached_alert_options",
          secret: incomingBuildSecret,
          automationCommanderSheetId: acIdBuild,
          chain: true,
          isContinuation: true,
          buildBatch: nextBatch,
          bypassToken: effectiveBypass,
        }, effectiveBypass);
        const dispatchOutcome = await flushAsyncChainDispatch_(stepPromise, 1500);
        if (dispatchOutcome.settled && dispatchOutcome.ok === false) {
          console.warn(`⚠️ [Triage Chain] Options batch ${nextBatch} HTTP dispatch failed (${dispatchOutcome.status}); running store_precomputed in-process with partial builds...`);
          await invokeInProcessHandler_(handleStorePrecomputed, sheets, {
            action: "store_precomputed",
            secret: (buildSecret || process.env.CRON_SECRET || "").trim(),
            automationCommanderSheetId: acIdBuild,
            chain: true,
            computedAt: new Date().toISOString(),
          }).catch(storeErr => {
            console.error("❌ [Triage Chain] Fallback store_precomputed failed:", storeErr.message);
          });
        }
      } else {
        console.log(`🔗 [Triage Chain] Options build complete. Running Step 3 (store_precomputed) in-process...`);
        await setTriageRefreshStatus({
          status: "running",
          step: "store",
          progress: "Finalising data...",
          updatedAt: Date.now(),
        }).catch(() => { });

        const storeResult = await invokeInProcessHandler_(handleStorePrecomputed, sheets, {
          action: "store_precomputed",
          secret: (buildSecret || process.env.CRON_SECRET || "").trim(),
          automationCommanderSheetId: acIdBuild,
          chain: true,
          computedAt: new Date().toISOString(),
        });
        if (!storeResult.data?.success) {
          console.error(`❌ [Triage Chain] In-process store_precomputed failed: ${storeResult.data?.error || "unknown error"}`);
        }
      }
    }

    return res.status(200).json({ success: true, processed: pending.length, built, notFound, errors, elapsedSeconds: elapsedS, hasMore, richAnalyzed, richErrors });
  } catch (err) {
    console.error("❌ build_cached_alert_options error:", err);
    if (req.body?.chain) {
      console.warn("⚠️ [Triage Chain] Non-fatal error during build options; running store_precomputed in-process so Redis is updated:", err.message);
      await invokeInProcessHandler_(handleStorePrecomputed, sheets, {
        action: "store_precomputed",
        secret: (buildSecret || process.env.CRON_SECRET || "").trim(),
        automationCommanderSheetId: acIdBuild,
        chain: true,
        computedAt: new Date().toISOString(),
      }).catch(storeErr => {
        console.error("❌ [Triage Chain] In-process store_precomputed fallback failed:", storeErr.message);
      });
    }
    return res.status(500).json({ success: false, error: err.message });
  }
}

// Apply bold + italic formatting to a range of cells via batchUpdate
async function applyBoldItalic(sheets, spreadsheetId, sheetId, startRowIndex, endRowIndex, startColIndex, endColIndex) {
  await sheets.spreadsheets.batchUpdate({
    spreadsheetId,
    requestBody: {
      requests: [{
        repeatCell: {
          range: { sheetId, startRowIndex, endRowIndex, startColumnIndex: startColIndex, endColumnIndex: endColIndex },
          cell: { userEnteredFormat: { textFormat: { bold: true, italic: true } } },
          fields: "userEnteredFormat.textFormat.bold,userEnteredFormat.textFormat.italic",
        },
      }],
    },
  });
}

async function writeOutgoingsExpense(sheets, clientSheetId, outgoingsData) {
  const { categoryName, expenseMonth, transactionId, amount, description, status, recDate, payDate, vatCharged, mode = "add_alongside" } = outgoingsData;
  const directRes = await writeOutgoingsExpenseDirect({
    clientSheetId,
    clientName: outgoingsData?.clientName || "",
    outgoingsData,
  });
  if (directRes?.handled) {
    return directRes;
  }

  console.log(`  📝 Writing Outgoings expense: ${categoryName} / ${expenseMonth} / £${amount} (mode: ${mode})`);

  const sheetIdClean = extractSheetIdFromUrl(clientSheetId) || clientSheetId;
  const sheetRange = "Outgoings!A1:AX500";
  const valuesResp = await sheets.spreadsheets.values.get({
    spreadsheetId: sheetIdClean,
    range: sheetRange,
    valueRenderOption: "UNFORMATTED_VALUE",
  });
  const rows = valuesResp.data.values || [];
  if (rows.length === 0) throw new Error("Outgoings tab is empty");

  // Parse target month using robust parseYearMonth
  const ym = parseYearMonth(expenseMonth || recDate);
  if (!ym) throw new Error(`Could not parse month from "${expenseMonth || recDate}"`);
  const targetYear = ym.year;
  const targetMonth = ym.month;

  // Find the column index whose header date matches the target month.
  const headerRow = rows[0];
  let targetColIndex = -1;
  for (let c = 0; c < headerRow.length; c++) {
    const headerVal = headerRow[c];
    if (headerVal === null || headerVal === undefined || headerVal === "") continue;
    let parsedYM = null;
    if (typeof headerVal === "number") {
      const d = new Date((headerVal - 25569) * 86400 * 1000);
      if (!isNaN(d.getTime())) {
        parsedYM = { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1 };
      }
    } else {
      parsedYM = parseYearMonth(headerVal);
    }
    if (parsedYM && parsedYM.year === targetYear && parsedYM.month === targetMonth) {
      targetColIndex = c;
      break;
    }
  }

  if (targetColIndex === -1) {
    throw new Error(`Could not find column for month ${expenseMonth} in Outgoings header row`);
  }

  // Find the vendor row in the contractor section (rows 13-110, 0-indexed 12-109)
  const categoryLower = categoryName.toLowerCase().trim();
  let targetRowIndex = -1;
  let lastFilledRowIndex = -1; // track last row with a vendor name

  for (let r = 12; r <= Math.min(109, rows.length - 1); r++) {
    const rowVendorName = String(rows[r][0] || "").toLowerCase().trim();
    if (rowVendorName === categoryLower) {
      targetRowIndex = r;
      break;
    }
    if (rowVendorName) lastFilledRowIndex = r;
  }

  let isNewVendor = false;
  if (targetRowIndex === -1) {
    // Vendor not found - use the first blank row AFTER the last existing vendor
    const nextBlankIndex = lastFilledRowIndex + 1;
    if (lastFilledRowIndex === -1 || nextBlankIndex > 109) {
      throw new Error(`No existing row for "${categoryName}" and no blank rows available in contractor section (rows 13-110)`);
    }
    targetRowIndex = nextBlankIndex;
    isNewVendor = true;
    console.log(`  New vendor - using blank row ${targetRowIndex + 1} (after last vendor at row ${lastFilledRowIndex + 1})`);
  }

  const sheetRow = targetRowIndex + 1; // 1-indexed
  const sheetCol = targetColIndex + 1;

  // Convert column index to A1 letter notation
  const colLetter = (() => {
    let col = sheetCol;
    let letter = "";
    while (col > 0) {
      const r = (col - 1) % 26;
      letter = String.fromCharCode(65 + r) + letter;
      col = Math.floor((col - 1) / 26);
    }
    return letter;
  })();

  const cellA1 = `Outgoings!${colLetter}${sheetRow}`;
  console.log(`  Target: row ${sheetRow} ("${categoryName}"), col ${colLetter} (month ${expenseMonth}), newVendor=${isNewVendor}`);

  // If new vendor, write the fixed fields first (A=name, B=VAT, C=Next, D=Next, E=100%, F=100%)
  if (isNewVendor) {
    await sheets.spreadsheets.values.update({
      spreadsheetId: sheetIdClean,
      range: `Outgoings!A${sheetRow}:F${sheetRow}`,
      valueInputOption: "USER_ENTERED",
      requestBody: { values: [[sanitizeFormulaInput(String(categoryName || "")), sanitizeFormulaInput(String(vatCharged || "No")), "Next", "Next", "100%", "100%"]] },
      _skipFormulaRecompute: true,
    });
    await applySheetFontFormat(sheets, sheetIdClean, "Outgoings", sheetRow - 1, sheetRow, 0, 50, "Arial", 9);
    console.log(`  ✅ New vendor row written: ${categoryName}`);
  }

  // Read existing cell value and note
  const cellResp = await sheets.spreadsheets.get({
    spreadsheetId: sheetIdClean,
    ranges: [cellA1],
    fields: "sheets(data(rowData(values(userEnteredValue,note))))",
  });

  const cellData = cellResp.data.sheets?.[0]?.data?.[0]?.rowData?.[0]?.values?.[0];
  const existingValueRaw = cellData?.userEnteredValue?.numberValue
    ?? cellData?.userEnteredValue?.stringValue
    ?? 0;
  const existingNote = cellData?.note || "";
  const existingValue = parseFloat(existingValueRaw) || 0;

  console.log(`  Existing cell value: ${existingValue}, note length: ${existingNote.length}`);

  // Parse note parts
  const parseNoteParts = (note) => {
    if (!note) return { topNote: "", blocks: [] };
    const firstBlockIdx = note.indexOf("{App ID:");
    let topNote = "";
    let blockText = "";
    if (firstBlockIdx !== -1) {
      topNote = note.substring(0, firstBlockIdx).trim();
      blockText = note.substring(firstBlockIdx);
    } else if (note.includes("{") && note.includes("}")) {
      blockText = note;
    } else {
      topNote = note.trim();
    }

    const blocks = [];
    const blockRegex = /\{App ID:\s*([^}]+)\}\{Amt:\s*([^}]+)\}(?:\{Status:\s*([^}]*)\})?(?:\{Rec date:\s*([^}]*)\})?(?:\{Pay date:\s*([^}]*)\})?(?:\{Description:\s*([^}]*)\})?/g;
    let match;
    while ((match = blockRegex.exec(blockText)) !== null) {
      blocks.push({
        appId: match[1]?.trim() || "",
        amount: parseFloat(String(match[2] || "").replace(/[£$€,\s]/g, "")) || 0,
        status: match[3]?.trim() || "",
        recDate: match[4]?.trim() || "",
        payDate: match[5]?.trim() || "",
        description: match[6]?.trim() || "",
      });
    }
    return { topNote, blocks };
  };

  const { topNote, blocks: existingBlocks } = parseNoteParts(existingNote);
  const placeholderBlocks = existingBlocks.filter(b => isPlaceholderExpense(b.appId, b.description, b.status));
  const nonPlaceholderBlocks = existingBlocks.filter(b => !isPlaceholderExpense(b.appId, b.description, b.status));

  const placedAmount = parseFloat(amount) || 0;
  const newBlock = {
    appId: transactionId || `EXP-${Date.now()}`,
    amount: placedAmount,
    status: status ? String(status).trim() : "",
    recDate: recDate ? String(recDate).trim() : "",
    payDate: payDate ? String(payDate).trim() : "",
    description: description ? String(description).trim() : ""
  };

  let resultingBlocks = [];
  const placementMode = mode || "add_alongside";

  if (placementMode === "replace") {
    // Strip all placeholder blocks, keep real expense blocks, append new block
    resultingBlocks = [...nonPlaceholderBlocks, newBlock];
  } else if (placementMode === "use_up") {
    // Reduce placeholder blocks by placedAmount
    let remainingToDeduct = placedAmount;
    const reducedPlaceholders = [];
    for (const pb of placeholderBlocks) {
      const pbAmount = parseFloat(pb.amount) || 0;
      const used = Math.min(remainingToDeduct, pbAmount);
      const newAmount = Math.round((pbAmount - used) * 100) / 100;
      remainingToDeduct -= used;
      if (newAmount > 0.004) {
        reducedPlaceholders.push({ ...pb, amount: newAmount });
      }
    }
    resultingBlocks = [...nonPlaceholderBlocks, ...reducedPlaceholders, newBlock];
  } else {
    // "add_alongside": keep all existing blocks, append new block (or update if same appId)
    const existingIndex = existingBlocks.findIndex(b => b.appId && b.appId === newBlock.appId);
    if (existingIndex >= 0) {
      resultingBlocks = [...existingBlocks];
      resultingBlocks[existingIndex] = newBlock;
    } else {
      resultingBlocks = [...existingBlocks, newBlock];
    }
  }

  const newValue = Math.round(resultingBlocks.reduce((sum, b) => sum + (parseFloat(b.amount) || 0), 0) * 100) / 100;

  const blockStr = resultingBlocks.map(b => {
    const safeId = cleanNoteBlockField_(b.appId);
    const safeAmt = Number.isFinite(Number(b.amount)) ? Number(b.amount) : cleanNoteBlockField_(b.amount);
    const safeStatus = cleanNoteBlockField_(b.status);
    const safeRec = cleanNoteBlockField_(b.recDate);
    const safePay = cleanNoteBlockField_(b.payDate);
    const safeDesc = cleanNoteBlockField_(b.description);
    return `{App ID: ${safeId}}{Amt: ${safeAmt}}{Status:${safeStatus ? " " + safeStatus : ""}}{Rec date:${safeRec ? " " + safeRec : ""}}{Pay date:${safePay ? " " + safePay : ""}}{Description:${safeDesc ? " " + safeDesc : ""}}`;
  }).join("\n");

  const newNote = topNote ? `${topNote}\n\n${blockStr}` : blockStr;

  // Write value
  await sheets.spreadsheets.values.update({
    spreadsheetId: sheetIdClean,
    range: cellA1,
    valueInputOption: "USER_ENTERED",
    requestBody: { values: [[newValue]] },
  });
  console.log(`  ✅ Value written: ${existingValue} → ${newValue} (${placementMode})`);

  let newCosNote = null;
  if (sheetRow >= 13 && sheetRow <= 110) {
    try {
      const cosCellResp = await withRetry(() =>
        sheets.spreadsheets.get({
          spreadsheetId: sheetIdClean,
          ranges: [`Outgoings!${colLetter}1`, `Outgoings!C111:D111`, `Outgoings!${colLetter}111`],
          includeGridData: true,
          fields: "sheets.data.rowData.values(effectiveValue,formattedValue,note)",
        })
      );
      const gridArr = cosCellResp.data.sheets?.[0]?.data || [];
      const hCellStr = gridArr[0]?.rowData?.[0]?.values?.[0]?.formattedValue || "";
      const cosTimingsRow = gridArr[1]?.rowData?.[0]?.values || [];
      const cosInvTiming = cosTimingsRow[0]?.formattedValue || "Curr";
      const cosPayTiming = cosTimingsRow[1]?.formattedValue || "Curr";
      const cosCell = gridArr[2]?.rowData?.[0]?.values?.[0];
      newCosNote = buildUpdatedCosNote_(cosCell, hCellStr, cosInvTiming, cosPayTiming, colLetter);
    } catch (cosErr) {
      console.warn("Could not inspect Row 111 Making up CoS (writeOutgoingsExpense):", cosErr.message);
    }
  }

  // Write note + apply bold/italic formatting in one batchUpdate
  const outgoingsSheetId = await getSheetId(sheets, sheetIdClean, "Outgoings");
  const formatRequests = [
    {
      repeatCell: {
        range: {
          sheetId: outgoingsSheetId,
          startRowIndex: sheetRow - 1, endRowIndex: sheetRow,
          startColumnIndex: sheetCol - 1, endColumnIndex: sheetCol,
        },
        cell: { userEnteredFormat: { textFormat: { bold: true, italic: true } } },
        fields: "userEnteredFormat.textFormat.bold,userEnteredFormat.textFormat.italic",
      },
    },
    {
      updateCells: {
        range: {
          sheetId: outgoingsSheetId,
          startRowIndex: sheetRow - 1, endRowIndex: sheetRow,
          startColumnIndex: sheetCol - 1, endColumnIndex: sheetCol,
        },
        rows: [{ values: [{ note: newNote }] }],
        fields: "note",
      },
    },
  ];

  if (newCosNote !== null) {
    formatRequests.push({
      updateCells: {
        range: {
          sheetId: outgoingsSheetId,
          startRowIndex: 110, endRowIndex: 111,
          startColumnIndex: sheetCol - 1, endColumnIndex: sheetCol,
        },
        rows: [{ values: [{ note: newCosNote }] }],
        fields: "note",
      },
    });
  }

  if (isNewVendor) {
    formatRequests.push({
      repeatCell: {
        range: {
          sheetId: outgoingsSheetId,
          startRowIndex: sheetRow - 1, endRowIndex: sheetRow,
          startColumnIndex: 0, endColumnIndex: 6,
        },
        cell: { userEnteredFormat: { textFormat: { bold: true, italic: true } } },
        fields: "userEnteredFormat.textFormat.bold,userEnteredFormat.textFormat.italic",
      },
    });
  }

  await sheets.spreadsheets.batchUpdate({
    spreadsheetId: sheetIdClean,
    requestBody: { requests: formatRequests },
  });
  const outgMirrorUpdates = [];
  if (sheetRow >= 13 && sheetRow <= 111) {
    outgMirrorUpdates.push({
      range: `OutgNotes!${colLetter}${sheetRow}`,
      values: [[sanitizeOutgNotesVal_(newNote)]],
    });
  }
  if (newCosNote !== null) {
    outgMirrorUpdates.push({
      range: `OutgNotes!${colLetter}111`,
      values: [[sanitizeOutgNotesVal_(newCosNote)]],
    });
  }
  if (outgMirrorUpdates.length > 0) {
    await sheets.spreadsheets.values.batchUpdate({
      spreadsheetId: sheetIdClean,
      requestBody: { valueInputOption: "RAW", data: outgMirrorUpdates },
    }).catch((err) => console.warn("⚠️ OutgNotes mirror warning (writeOutgoingsExpense):", err.message));
  }
  console.log(`  ✅ Note written and formatting applied`);

  return { sheetRow, colLetter, newValue, prevValue: existingValue, isNewVendor, mode: placementMode, resultingBlocks };
}

/**
 * Live-scans Confirmed rows for all slots matching `invoiceNo` and builds updated
 * duplicate-invoice / spreadsheetItems / pulseAmounts metadata directly from live sheet state.
 */
export function scanLiveConfirmedMatchesForInvoice_(invConfirmedRows, invoiceNo, { vatIncluded = 0, totalExclVAT = 0 } = {}) {
  const normTarget = String(invoiceNo || "").replace(/^#/, "").trim().toLowerCase();
  if (!Array.isArray(invConfirmedRows) || invConfirmedRows.length < 2 || !normTarget) {
    return {
      matchedJobs: [],
      liveSpreadsheetItems: [],
      livePulseAmounts: { net: 0, vat: 0, gross: 0 },
    };
  }

  const parseAmt = (v) => parseFloat(String(v ?? "0").replace(/[£$€,\s]/g, "")) || 0;
  const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
  const isRealRef = (ref) => {
    const r = String(ref || "").trim();
    return Boolean(r && !isPlaceholderInvoice(r));
  };
  const vatRate = totalExclVAT > 0 && vatIncluded > 0 ? vatIncluded / totalExclVAT : 0.2;

  const matchedJobs = [];
  for (let ri = 1; ri < invConfirmedRows.length; ri++) {
    const r = invConfirmedRows[ri] || [];
    const slotDefs = [
      { slotNum: 1, refIdx: 42, amtIdx: 41, sentIdx: 43, daysIdx: 44, stIdx: 45, rechIdx: 46, cmIdx: 47, colLetter: "AQ" },
      { slotNum: 2, refIdx: 49, amtIdx: 48, sentIdx: 50, daysIdx: 51, stIdx: 52, rechIdx: 53, cmIdx: 54, colLetter: "AX" },
      { slotNum: 3, refIdx: 56, amtIdx: 55, sentIdx: 57, daysIdx: 58, stIdx: 59, rechIdx: 60, cmIdx: 61, colLetter: "BE" },
    ];
    const rowNum = ri + 1;

    for (const sd of slotDefs) {
      const rawSlotRef = String(r[sd.refIdx] || "").trim();
      const normSlotRef = rawSlotRef.replace(/^#/, "").toLowerCase();
      if (!normSlotRef || normSlotRef !== normTarget) continue;

      // Walk up to parent row for retainer / multi-row jobs using canonical parent-row detection
      const groupInfo = resolveInvoiceJobRowsForVat_(invConfirmedRows, rowNum);
      const parentRi = groupInfo?.parentRowNum ? groupInfo.parentRowNum - 1 : ri;

      const parentRowArr = invConfirmedRows[parentRi] || r;
      const parentClientLower = String(parentRowArr[0] || "").trim().toLowerCase();
      const parentJobLower = String(parentRowArr[1] || "").trim().toLowerCase();
      let otherRealInvoicesCount = 0;
      let otherSlotsRechargedNum = 0;

      for (let pi = parentRi; pi < invConfirmedRows.length; pi++) {
        const cr = invConfirmedRows[pi] || [];
        const crClient = String(cr[0] || "").trim().toLowerCase();
        const crJob = String(cr[1] || "").trim().toLowerCase();
        if (pi !== parentRi && (crClient || crJob) && (crClient !== parentClientLower || crJob !== parentJobLower)) break;
        if (
          pi !== parentRi &&
          (hasNonZeroMoney_(cr[17]) || hasNonZeroMoney_(cr[32]) || hasNonZeroMoney_(cr[33]) || String(cr[37] || "").trim())
        ) {
          break;
        }

        const crRefs = [
          { ref: String(cr[42] || "").trim(), rech: parseAmt(cr[46]), rNum: pi + 1, sNum: 1 },
          { ref: String(cr[49] || "").trim(), rech: parseAmt(cr[53]), rNum: pi + 1, sNum: 2 },
          { ref: String(cr[56] || "").trim(), rech: parseAmt(cr[60]), rNum: pi + 1, sNum: 3 },
        ];
        for (const item of crRefs) {
          if (item.rNum === rowNum && item.sNum === sd.slotNum) continue;
          if (!isAutoInvoicePlaceholderRef_(item.ref) && item.rech > 0) {
            otherSlotsRechargedNum = round2(otherSlotsRechargedNum + item.rech);
          }
          if (isRealRef(item.ref) && item.ref.replace(/^#/, "").toLowerCase() !== normTarget) {
            otherRealInvoicesCount++;
          }
        }
      }

      const effectiveJobName = String(r[1] || parentRowArr[1] || "").trim();
      const effectiveClientName = String(r[0] || parentRowArr[0] || "").trim();
      const projectCode = String(r[2] || parentRowArr[2] || "").trim();
      const isRetainer = Boolean(
        isFixedScheduleRetainer(parentRowArr) ||
        isVariableRetainerRow(parentRowArr) ||
        /retainer/i.test(String(parentRowArr[35] || ""))
      );
      const jobVATYes = String(r[34] || parentRowArr[34] || "").trim().toLowerCase() === "yes";
      const slotAmtNum = round2(parseAmt(r[sd.amtIdx]));
      const ofWhichRechgdNum = Math.max(0, round2(parseAmt(r[sd.rechIdx])));
      const costMonth = String(r[sd.cmIdx] || "").trim();
      const jobRechargedNum = Math.max(0, round2(parseAmt(parentRowArr[17])));
      const jobRevenueNum = round2(parseAmt(parentRowArr[32]));
      const vatAmount = jobVATYes ? round2(slotAmtNum * vatRate) : 0;
      const grossAmount = round2(slotAmtNum + vatAmount);
      const sentDate = String(r[sd.sentIdx] || "").trim();
      const status = String(r[sd.stIdx] || "").trim();
      const daysToPay = parseInt(r[sd.daysIdx], 10);

      matchedJobs.push({
        rowNum,
        parentRowNum: parentRi + 1,
        slotNum: sd.slotNum,
        row: r,
        parentRow: parentRowArr,
        jobName: effectiveJobName,
        clientName: effectiveClientName,
        projectCode,
        isRetainer,
        jobVATYes,
        isOnlyInvoiceOnJob: otherRealInvoicesCount === 0,
        otherSlotsRechargedNum,
        slotCols:
          sd.slotNum === 1
            ? { ref: `AQ${rowNum}`, amt: `AP${rowNum}`, sent: `AR${rowNum}`, days: `AS${rowNum}`, status: `AT${rowNum}`, rech: `AU${rowNum}`, cm: `AV${rowNum}` }
            : sd.slotNum === 2
              ? { ref: `AX${rowNum}`, amt: `AW${rowNum}`, sent: `AY${rowNum}`, days: `AZ${rowNum}`, status: `BA${rowNum}`, rech: `BB${rowNum}`, cm: `BC${rowNum}` }
              : { ref: `BE${rowNum}`, amt: `BD${rowNum}`, sent: `BF${rowNum}`, days: `BG${rowNum}`, status: `BH${rowNum}`, rech: `BI${rowNum}`, cm: `BJ${rowNum}` },
        slotAmt: String(r[sd.amtIdx] || "0"),
        slotAmtNum,
        ofWhichRechgdNum,
        costMonth,
        jobRechargedNum,
        jobRevenueNum,
        vatAmount,
        grossAmount,
        sentDate,
        status,
        daysToPay,
        cellRef: `${sd.colLetter}${rowNum}`,
      });
    }
  }

  const liveSpreadsheetItems = matchedJobs.map((m) => ({
    job: m.jobName,
    jobName: m.jobName,
    client: m.clientName,
    clientName: m.clientName,
    netAmount: m.slotAmtNum,
    vatAmount: m.vatAmount,
    grossAmount: m.grossAmount,
    rechargedAmount: m.ofWhichRechgdNum,
    feeAmount: round2(m.slotAmtNum - m.ofWhichRechgdNum),
    sentDate: m.sentDate,
    status: m.status,
    cellRef: m.cellRef,
  }));

  const livePulseAmounts = {
    net: round2(liveSpreadsheetItems.reduce((s, it) => s + (Number(it.netAmount) || 0), 0)),
    vat: round2(liveSpreadsheetItems.reduce((s, it) => s + (Number(it.vatAmount) || 0), 0)),
    gross: round2(liveSpreadsheetItems.reduce((s, it) => s + (Number(it.grossAmount) || 0), 0)),
  };

  return { matchedJobs, liveSpreadsheetItems, livePulseAmounts };
}

/**
 * Live-scans Outgoings cell notes and Confirmed direct cost slots for all placements
 * matching `transactionId` (App ID) to power the duplicate contractor/expense breakdown UI.
 */
export async function scanLiveExpenseMatchesForAppId_(sheets, clientSheetId, transactionId, { vatAmount = 0, netAmount = 0 } = {}) {
  const normTxId = String(transactionId || "").trim().toLowerCase();
  if (!clientSheetId || !normTxId) {
    return {
      liveExpenseItems: [],
      livePulseAmounts: { net: 0, vat: 0, gross: 0 },
      liveIsDuplicateExpense: false,
      isPartPaidSplit: false,
    };
  }

  const parseAmt = (v) => parseFloat(String(v ?? "0").replace(/[£$€,\s]/g, "")) || 0;
  const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
  const colIdx1ToLetter = (col1) => {
    let n = col1;
    let s = "";
    while (n > 0) {
      const rem = (n - 1) % 26;
      s = String.fromCharCode(65 + rem) + s;
      n = Math.floor((n - 1) / 26);
    }
    return s;
  };
  const vatRate = netAmount > 0 && vatAmount > 0 ? vatAmount / netAmount : 0.2;

  const [outgoingsResp, confirmedResp] = await Promise.all([
    sheets.spreadsheets.get({
      spreadsheetId: clientSheetId,
      ranges: ["Outgoings!A1:AZ1", "Outgoings!A13:AZ110"],
      fields: "sheets(data(rowData(values(formattedValue,note))))",
    }).catch(() => null),
    sheets.spreadsheets.values.get({
      spreadsheetId: clientSheetId,
      range: "Confirmed!A2:CR5000",
    }).catch(() => null),
  ]);

  const liveExpenseItems = [];

  // 1. Scan Outgoings cell notes (rows 13..110)
  const outHeaderCells = outgoingsResp?.data?.sheets?.[0]?.data?.[0]?.rowData?.[0]?.values || [];
  const colHeaders = outHeaderCells.map((c) => String(c?.formattedValue || "").trim());
  const outRows = outgoingsResp?.data?.sheets?.[0]?.data?.[1]?.rowData || [];
  for (let rIdx = 0; rIdx < outRows.length; rIdx++) {
    const rowCells = outRows[rIdx]?.values || [];
    const contractor = String(rowCells[0]?.formattedValue || "").trim();
    const vatApplicable = String(rowCells[1]?.formattedValue || "").trim().toLowerCase() === "yes";
    const rowNum = 13 + rIdx;

    for (let cIdx = 5; cIdx < rowCells.length; cIdx++) {
      const note = String(rowCells[cIdx]?.note || "");
      if (!note || !note.toLowerCase().includes(normTxId)) continue;

      const blocks = note.split(/(?=\{App ID:)/i).map((b) => b.trim()).filter(Boolean);
      for (const block of blocks) {
        const blockAppId = block.match(/\{App ID:\s*([^}]+)\}/i)?.[1]?.trim() || "";
        const blockLower = blockAppId.toLowerCase();
        if (
          blockLower !== normTxId &&
          blockLower !== `${normTxId}-p1` &&
          blockLower !== `${normTxId}-bal`
        ) {
          continue;
        }
        const amt = round2(parseAmt(block.match(/\{Amt:\s*([^}]+)\}/i)?.[1]));
        const status = block.match(/\{Status:\s*([^}]*)\}/i)?.[1]?.trim() || "";
        const recDate = block.match(/\{Rec date:\s*([^}]*)\}/i)?.[1]?.trim() || "";
        const payDate = block.match(/\{Pay date:\s*([^}]*)\}/i)?.[1]?.trim() || "";
        const description = block.match(/\{Description:\s*([^}]*)\}/i)?.[1]?.trim() || "";
        const itemVat = vatApplicable ? round2(amt * vatRate) : 0;
        const itemGross = round2(amt + itemVat);

        liveExpenseItems.push({
          source: "Outgoings",
          contractor: contractor || "Contractor",
          month: colHeaders[cIdx] || "",
          rowNum,
          cellRef: `${colIdx1ToLetter(cIdx + 1)}${rowNum}`,
          appId: blockAppId,
          netAmount: amt,
          vatAmount: itemVat,
          grossAmount: itemGross,
          recDate,
          payDate,
          status,
          description,
          isPartPaidTranche: /part-paid/i.test(status),
        });
      }
    }
  }

  // 2. Scan Confirmed direct cost slots (BX..CR)
  const confRows = confirmedResp?.data?.values || [];
  const slotDefs = [
    { slotNum: 1, descIdx: 75, amtIdx: 76, vatIdx: 77, recIdx: 78, daysIdx: 79, stIdx: 80, idIdx: 81, colLetter: "CD" },
    { slotNum: 2, descIdx: 82, amtIdx: 83, vatIdx: 84, recIdx: 85, daysIdx: 86, stIdx: 87, idIdx: 88, colLetter: "CK" },
    { slotNum: 3, descIdx: 89, amtIdx: 90, vatIdx: 91, recIdx: 92, daysIdx: 93, stIdx: 94, idIdx: 95, colLetter: "CR" },
  ];
  let lastParentClient = "";
  let lastParentJob = "";
  for (let i = 0; i < confRows.length; i++) {
    const r = confRows[i] || [];
    const cName = String(r[0] || "").trim();
    const jName = String(r[1] || "").trim();
    if (cName) lastParentClient = cName;
    if (jName) lastParentJob = jName;

    const rowNum = i + 2;
    for (const sd of slotDefs) {
      const slotId = String(r[sd.idIdx] || "").trim();
      if (!slotId) continue;
      const slotLower = slotId.toLowerCase();
      if (
        slotLower !== normTxId &&
        slotLower !== `${normTxId}-p1` &&
        slotLower !== `${normTxId}-bal`
      ) {
        continue;
      }
      const amt = round2(parseAmt(r[sd.amtIdx]));
      const vatYes = String(r[sd.vatIdx] || "").trim().toLowerCase() === "yes";
      const itemVat = vatYes ? round2(amt * vatRate) : 0;
      const itemGross = round2(amt + itemVat);
      const status = String(r[sd.stIdx] || "").trim();
      const recDate = String(r[sd.recIdx] || "").trim();
      const description = String(r[sd.descIdx] || "").trim();

      liveExpenseItems.push({
        source: "Confirmed",
        client: cName || lastParentClient,
        job: jName || lastParentJob,
        slotNum: sd.slotNum,
        rowNum,
        cellRef: `${sd.colLetter}${rowNum}`,
        appId: slotId,
        netAmount: amt,
        vatAmount: itemVat,
        grossAmount: itemGross,
        recDate,
        payDate: "",
        status,
        description,
        isPartPaidTranche: /part-paid/i.test(status),
      });
    }
  }

  const livePulseAmounts = {
    net: round2(liveExpenseItems.reduce((s, it) => s + (Number(it.netAmount) || 0), 0)),
    vat: round2(liveExpenseItems.reduce((s, it) => s + (Number(it.vatAmount) || 0), 0)),
    gross: round2(liveExpenseItems.reduce((s, it) => s + (Number(it.grossAmount) || 0), 0)),
  };
  const liveIsDuplicateExpense = liveExpenseItems.length > 1;
  const isPartPaidSplit = liveExpenseItems.length > 1 && liveExpenseItems.every((it) => it.isPartPaidTranche);

  return { liveExpenseItems, livePulseAmounts, liveIsDuplicateExpense, isPartPaidSplit };
}

/**
 * When a duplicate invoice spans 2 distinct jobs (e.g. a retainer job + a standalone extra-revenue job)
 * and removing the extra job leaves the kept job needing an amount adjustment to match accounting,
 * generates compound "Delete extra job and adjust invoice amount" option(s).
 */
export function buildDeleteExtraJobAndAdjustAmountOptions_({ matchedJobs, invoiceNo, correctAmount, grossAmount }) {
  if (!Array.isArray(matchedJobs) || matchedJobs.length !== 2 || !(correctAmount > 0)) {
    return [];
  }
  const totalSheetNet = matchedJobs.reduce((sum, j) => sum + (Number(j.slotAmtNum) || 0), 0);
  const totalSheetGross = matchedJobs.reduce((sum, j) => sum + (Number(j.grossAmount) || 0), 0);
  if (
    (grossAmount > 0 && Math.abs(totalSheetGross - grossAmount) < 0.1) ||
    Math.abs(totalSheetNet - correctAmount) < 0.1
  ) {
    return [];
  }

  const candidatePairs = [];
  for (let i = 0; i < matchedJobs.length; i++) {
    const extraJob = matchedJobs[i];
    const keepJob = matchedJobs[1 - i];
    if (!extraJob.isOnlyInvoiceOnJob) continue;
    if (extraJob.parentRowNum === keepJob.parentRowNum) continue;
    if (Math.abs((Number(keepJob.slotAmtNum) || 0) - correctAmount) < 0.01) continue;
    // Only offer deleting the extra job when the kept job is a retainer or holds multiple invoices
    if (!keepJob.isRetainer && keepJob.isOnlyInvoiceOnJob) continue;
    candidatePairs.push({ extraJob, keepJob });
  }

  if (candidatePairs.length === 0) return [];

  const roundedNewAmount = Math.round(correctAmount * 100) / 100;

  return candidatePairs.map(({ extraJob, keepJob }) => ({
    title: `Delete extra job "${extraJob.jobName || 'Row ' + extraJob.parentRowNum}" and adjust invoice #${invoiceNo} on "${keepJob.jobName || 'Row ' + keepJob.rowNum}" to £${roundedNewAmount.toFixed(2)}`,
    actionButtonText: "Delete extra job and adjust invoice amount",
    matchType: "delete_and_update",
    jobRow: keepJob.rowNum,
    jobName: keepJob.jobName,
    clientName: keepJob.clientName,
    deleteExtraJob: {
      parentRowNum: extraJob.parentRowNum,
      jobName: extraJob.jobName,
      clientName: extraJob.clientName,
      projectCode: extraJob.projectCode || "",
    },
    keepInvoiceTarget: {
      rowNum: keepJob.rowNum,
      slotNum: keepJob.slotNum,
      invoiceNo,
      amtCell: keepJob.slotCols.amt,
      refCell: keepJob.slotCols.ref,
      newAmount: roundedNewAmount,
    },
    explanation: `Deletes "${extraJob.jobName || 'Row ' + extraJob.parentRowNum}" (where invoice #${invoiceNo} is the only invoice) and adjusts invoice #${invoiceNo} on "${keepJob.jobName || 'Row ' + keepJob.rowNum}" from £${Number(keepJob.slotAmtNum || 0).toFixed(2)} to £${roundedNewAmount.toFixed(2)} (excl. VAT) to reflect the actual accounting invoice amount.`,
    recommendedActions: [
      `Delete extra job "${extraJob.jobName || 'Row ' + extraJob.parentRowNum}" (Row ${extraJob.parentRowNum}) from Confirmed tab`,
      `write ${roundedNewAmount.toFixed(2)} to ${keepJob.slotCols.amt}`,
    ],
  }));
}

/**
 * Deterministically detects when an invoice amount discrepancy (single-job or split across multiple jobs)
 * is explained by differing recharged expenses while non-recharged fee revenue matches accounting.
 * Returns { diagnosis, options } or null.
 */
export function analyzeRechargedExpenseDiscrepancy_({
  matchedJobs,
  invoiceNo,
  correctAmount,
  accountingRechargedAmount = 0,
  lineItems = [],
  extraWriteActions = [],
  extraMismatchNames = [],
  extraExplanationParts = [],
}) {
  if (!Array.isArray(matchedJobs) || matchedJobs.length === 0 || !(correctAmount > 0)) {
    return null;
  }

  const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
  const totalPulseNet = round2(matchedJobs.reduce((s, j) => s + (Number(j.slotAmtNum) || 0), 0));
  const totalPulseRecharged = round2(matchedJobs.reduce((s, j) => s + (Number(j.ofWhichRechgdNum) || 0), 0));
  const totalPulseFee = round2(totalPulseNet - totalPulseRecharged);

  const acctRecharged = Math.max(0, round2(accountingRechargedAmount));
  const acctFee = round2(correctAmount - acctRecharged);
  const netDiff = round2(correctAmount - totalPulseNet);
  const rechargedDiff = round2(acctRecharged - totalPulseRecharged);

  if (Math.abs(netDiff) < 0.01) return null;
  if (acctRecharged <= 0 && totalPulseRecharged <= 0) return null;
  if (Math.abs(netDiff - rechargedDiff) > 0.05 || Math.abs(totalPulseFee - acctFee) > 0.05) {
    return null;
  }

  let targetJobs = [];
  let isAmbiguous = false;

  if (matchedJobs.length === 1) {
    if (round2((Number(matchedJobs[0].ofWhichRechgdNum) || 0) + rechargedDiff) < -0.005) {
      return null;
    }
    targetJobs = [matchedJobs[0]];
  } else {
    const jobsWithSlotRech = matchedJobs.filter((j) => (Number(j.ofWhichRechgdNum) || 0) > 0.005);
    const jobsWithJobRech = jobsWithSlotRech.length > 0
      ? jobsWithSlotRech
      : matchedJobs.filter((j) => (Number(j.jobRechargedNum) || 0) > 0.005);

    if (
      jobsWithJobRech.length === 1 &&
      round2((Number(jobsWithJobRech[0].ofWhichRechgdNum) || 0) + rechargedDiff) >= -0.005
    ) {
      targetJobs = [jobsWithJobRech[0]];
      isAmbiguous = false;
    } else {
      const eligible = matchedJobs.filter(
        (j) => round2((Number(j.ofWhichRechgdNum) || 0) + rechargedDiff) >= -0.005
      );
      if (eligible.length === 0) return null;
      targetJobs = eligible;
      isAmbiguous = eligible.length > 1;
    }
  }

  const rechargedLines = Array.isArray(lineItems)
    ? lineItems
      .filter((li) => Boolean(li?.isRecharged))
      .map((li) => ({
        description: String(li.description || "").trim(),
        amountGbp: round2(Number(li.amountGbp ?? li.amount) || 0),
        accountName: String(li.accountName || "").trim(),
      }))
    : [];

  const signedDelta = `${rechargedDiff >= 0 ? "+" : "-"}£${Math.abs(rechargedDiff).toFixed(2)}`;
  const leadJob = !isAmbiguous && targetJobs[0] ? targetJobs[0] : null;
  const curTargetRech = leadJob ? Number(leadJob.ofWhichRechgdNum) || 0 : totalPulseRecharged;
  const newTargetRech = Math.max(0, round2(curTargetRech + rechargedDiff));
  const hasSplitCostMonth = Boolean(
    leadJob && String(leadJob.costMonth || "").trim().toLowerCase().startsWith("[split]")
  );

  let summary = "";
  if (matchedJobs.length > 1) {
    if (leadJob) {
      summary = `Non-recharged fee revenue across the ${matchedJobs.length} jobs matches accounting (£${acctFee.toFixed(2)}). The ${signedDelta} discrepancy comes from recharged expenses on "${leadJob.jobName || `Row ${leadJob.rowNum}`}" (£${curTargetRech.toFixed(2)} in Pulse vs £${newTargetRech.toFixed(2)} on the invoice).`;
    } else {
      summary = `Non-recharged fee revenue across the ${matchedJobs.length} jobs matches accounting (£${acctFee.toFixed(2)}), while accounting shows £${acctRecharged.toFixed(2)} in recharged expenses vs £${totalPulseRecharged.toFixed(2)} in Pulse (${signedDelta}). Select which job should carry the recharged expense update.`;
    }
  } else {
    summary = `Non-recharged fee revenue on "${leadJob.jobName || `Row ${leadJob.rowNum}`}" matches accounting (£${acctFee.toFixed(2)}). The ${signedDelta} discrepancy comes from recharged expenses (£${curTargetRech.toFixed(2)} in Pulse vs £${acctRecharged.toFixed(2)} on the invoice).`;
  }

  const diagnosis = {
    kind: "recharged_expenses_mismatch",
    isSplitInvoice: matchedJobs.length > 1,
    isAmbiguous,
    invoiceNo,
    netDiff,
    rechargedDiff,
    accountingNet: correctAmount,
    accountingRecharged: acctRecharged,
    accountingFee: acctFee,
    pulseNet: totalPulseNet,
    pulseRecharged: totalPulseRecharged,
    pulseFee: totalPulseFee,
    targetJobName: leadJob ? leadJob.jobName : "",
    targetRowNum: leadJob ? leadJob.rowNum : null,
    currentTargetRecharged: leadJob ? curTargetRech : null,
    newTargetRecharged: leadJob ? newTargetRech : null,
    hasSplitCostMonth,
    rechargedLines,
    summary,
  };

  const options = [];
  const filteredExtraWrites = (extraWriteActions || []).filter((w) => {
    const s = String(w || "").toLowerCase();
    return !targetJobs.some((t) => s.endsWith(`to ${String(t.slotCols.amt || "").toLowerCase()}`));
  });
  const filteredExtraMismatchNames = (extraMismatchNames || []).filter((n) => n !== "amount");
  const filteredExtraExplanation = (extraExplanationParts || []).filter(
    (p) => !String(p || "").toLowerCase().startsWith("amount:")
  );
  const extraSuffixText =
    filteredExtraExplanation.length > 0 ? ` Also updates: ${filteredExtraExplanation.join("; ")}.` : "";

  for (const target of targetJobs) {
    const curSlotAmt = Number(target.slotAmtNum) || 0;
    const curSlotRech = Number(target.ofWhichRechgdNum) || 0;
    const curJobRech = Number(target.jobRechargedNum) || 0;
    const newSlotAmount = round2(curSlotAmt + rechargedDiff);
    const newSlotRecharged = Math.max(0, round2(curSlotRech + rechargedDiff));
    const newJobRecharged = Math.max(0, round2(curJobRech + rechargedDiff));
    const expectedTotalJobRecharged = round2((Number(target.otherSlotsRechargedNum) || 0) + newSlotRecharged);
    const jobRechargedAlreadyCovers = Math.abs(curJobRech - expectedTotalJobRecharged) <= 0.05;
    const targetLabel = target.jobName || `Row ${target.rowNum}`;
    const jobHasSplitCostMonth = String(target.costMonth || "").trim().toLowerCase().startsWith("[split]");
    const splitCostNote = jobHasSplitCostMonth
      ? " Note: this invoice uses split cost months — please review the monthly split after updating."
      : "";

    const baseMatchingDetails = {
      unmatchedJobSummary: {
        clientName: target.clientName,
        jobName: target.jobName,
        revenue: String(target.jobRevenueNum || ""),
      },
    };

    const invoiceOnlyWrites = [
      `write ${newSlotAmount.toFixed(2)} to ${target.slotCols.amt}`,
      `write ${newSlotRecharged > 0 ? newSlotRecharged.toFixed(2) : '""'} to ${target.slotCols.rech}`,
      ...filteredExtraWrites,
    ];

    if (!jobRechargedAlreadyCovers) {
      const bothWrites = [
        ...invoiceOnlyWrites,
        `write ${newJobRecharged > 0 ? newJobRecharged.toFixed(2) : '""'} to R${target.parentRowNum}`,
      ];
      options.push({
        title: `Update recharged expenses and invoice amount on "${targetLabel}" (Row ${target.rowNum})`,
        actionButtonText: isAmbiguous
          ? `Apply to "${targetLabel}"`
          : "Update recharged expenses and invoice amount",
        matchType: "existing_job",
        rechargedFix: true,
        jobRow: target.rowNum,
        parentJobRow: target.parentRowNum,
        jobName: target.jobName,
        clientName: target.clientName,
        matchingDetails: baseMatchingDetails,
        matchAnalysis: {
          matchConfidence: isAmbiguous ? "Medium" : "High",
          reasonForChoice: `Recharged expenses discrepancy (${signedDelta}) with matching fee revenue (£${acctFee.toFixed(2)}).`,
          discrepancies: ["Recharged expenses", ...filteredExtraMismatchNames].join(", "),
        },
        explanation: `Updates invoice #${invoiceNo} on "${targetLabel}" from £${curSlotAmt.toFixed(2)} to £${newSlotAmount.toFixed(2)} (excl. VAT), updates invoice "of which recharged" from £${curSlotRech.toFixed(2)} to £${newSlotRecharged.toFixed(2)}, and updates job recharged expenses from £${curJobRech.toFixed(2)} to £${newJobRecharged.toFixed(2)} (keeping fee revenue unchanged).${extraSuffixText}${splitCostNote}`,
        recommendedActions: [
          `Update recharged expenses (${signedDelta}) and invoice #${invoiceNo} amount on "${targetLabel}"`,
          ...bothWrites,
        ],
      });

      if (!isAmbiguous) {
        options.push({
          title: `Update invoice amount and "of which recharged" only on "${targetLabel}" (Row ${target.rowNum})`,
          actionButtonText: "Update invoice only",
          matchType: "existing_job",
          rechargedFix: true,
          jobRow: target.rowNum,
          parentJobRow: target.parentRowNum,
          jobName: target.jobName,
          clientName: target.clientName,
          matchingDetails: baseMatchingDetails,
          explanation: `Updates invoice #${invoiceNo} from £${curSlotAmt.toFixed(2)} to £${newSlotAmount.toFixed(2)} (excl. VAT) and "of which recharged" from £${curSlotRech.toFixed(2)} to £${newSlotRecharged.toFixed(2)}, leaving job recharged expenses at £${curJobRech.toFixed(2)}.${extraSuffixText}${splitCostNote}`,
          recommendedActions: [
            `Update invoice #${invoiceNo} amount and recharged portion only on "${targetLabel}"`,
            ...invoiceOnlyWrites,
          ],
        });
      }
    } else {
      options.push({
        title: `Update invoice #${invoiceNo} recharged amount and total on "${targetLabel}" (Row ${target.rowNum})`,
        actionButtonText: isAmbiguous
          ? `Apply to "${targetLabel}"`
          : "Update invoice recharged amount",
        matchType: "existing_job",
        rechargedFix: true,
        jobRow: target.rowNum,
        parentJobRow: target.parentRowNum,
        jobName: target.jobName,
        clientName: target.clientName,
        matchingDetails: baseMatchingDetails,
        explanation: `Job recharged expenses (£${curJobRech.toFixed(2)}) already cover the updated total. Updates invoice #${invoiceNo} on "${targetLabel}" from £${curSlotAmt.toFixed(2)} to £${newSlotAmount.toFixed(2)} (excl. VAT) and "of which recharged" from £${curSlotRech.toFixed(2)} to £${newSlotRecharged.toFixed(2)}.${extraSuffixText}${splitCostNote}`,
        recommendedActions: [
          `Update invoice #${invoiceNo} recharged portion and amount on "${targetLabel}"`,
          ...invoiceOnlyWrites,
        ],
      });
    }
  }

  return { diagnosis, options };
}

/**
 * Formula preservation helpers moved to `services/relationalTriageService.js`
 * and re-exported at top of this module to eliminate duplicate logic.
 */

export async function handleAnalyzeAlert(req, res, sheets) {
  // Generate matching options for an alert
  const { alert, sharedData, automationCommanderSheetId = req.body.automationCommanderSheetId } = req.body;

  if (!alert) {
    res.status(400).json({ success: false, error: "Missing alert data" });
    return;
  }

  // Proactive alerts (revenue_mismatch, direct_costs_mismatch, retainer_invoice etc.)
  // don't have automation options to generate - they have heading/detail only.
  // Return empty options gracefully rather than crashing on missing alert.type/clientId.
  if (!alert.type && !alert.data && alert.alertKey) {
    return res.status(200).json({ success: true, options: [], isProactive: true });
  }

  try {
    console.log(`\n🤖 Generating options for ${alert.type || alert.flagType} alert (${alert.clientName})`);

    const sheets = await getSheetsClient();

    // ── AlertMemory cache check ──────────────────────────────────────────
    // Compute fingerprint (may already be set from start_triage, but
    // recompute here in case alert came from a stale Redis session)
    const fingerprintHash = alert.fingerprintHash || buildAlertFingerprint(alert);
    await ensureAlertMemoryTab(sheets, automationCommanderSheetId);
    const memoryRows = await queryAlertMemoryTargeted(sheets, automationCommanderSheetId, {
      hashes: [fingerprintHash],
    });

    // NEVER trust client-supplied req.body.memoryRow; always look up from AlertMemory and verify tenant match
    const foundMemoryRow = findMemoryRow(memoryRows, fingerprintHash);
    const memoryRow = (
      foundMemoryRow &&
      (!foundMemoryRow.clientName || !alert.clientName || matchesClientName(alert.clientName, foundMemoryRow.clientName))
    ) ? foundMemoryRow : null;

    if (memoryRow) {
      if (memoryRow.status === "ignored") {
        // Shouldn't reach here (filtered at start_triage), but handle gracefully
        console.log(`  ⏭ Alert is ignored - returning ignored status`);
        return res.status(200).json({ success: true, ignored: true });
      }
      if (!req.body.forceFresh && !req.body.forceRefresh && memoryRow.status === "cached" && memoryRow.cachedOptionsJSON) {
        console.log(`  ✅ Cache HIT for ${fingerprintHash} - returning stored options`);
        // Update lastSeen
        await updateAlertMemoryRow(sheets, automationCommanderSheetId, memoryRow.rowIndex, {
          ...memoryRow,
        });
        let cachedOptions = [];
        try {
          cachedOptions = JSON.parse(memoryRow.cachedOptionsJSON);
        } catch (e) {
          console.log(`  ⚠️ Could not parse cached options JSON - will re-fetch from Claude`);
        }
        // Only use cache if options have valid structure (title field present)
        // If cached options are the fallback { summary: ... } format from a failed
        // Claude parse, discard them and re-call Claude for a fresh result
        const validCachedOptions = cachedOptions.filter(o => o.title);
        const isCacheStale = validCachedOptions.some(opt => {
          const title = String(opt.title || "").toLowerCase();
          if (title.includes("no confident automatic match") || (title.includes("manual investigation") && (title.includes("no confident") || title.includes("automatic match")))) return true;
          const isInvAlert = alert.type === "invoice" || alert.sheetName === "InvComp" || alert.flagType === "invoiceDashboardDiscr" || alert.alertType === "invoiceDashboardDiscr";
          const isInvMismatch = isInvAlert && String(alert.data?.flags?.[0] || "").trim() !== "1";
          const isDupInvoice = Boolean(alert.isDuplicateInvoice || String(alert.data?.flags?.[4] || "").trim() === "1" || (alert.spreadsheetItems && alert.spreadsheetItems.length > 1));
          if (isInvMismatch && (!opt.actionButtonText || String(opt.actionButtonText).includes("Mark as reviewed") || String(opt.actionButtonText).includes("Mark as resolved") || opt.matchType === "info")) return true;
          if (isInvMismatch && !isDupInvoice && (validCachedOptions.length < 2 || validCachedOptions.length > 3 || !validCachedOptions.some(o => o.matchType === "ignore"))) return true;
          const isCachedVatOption = isInvMismatch && !isDupInvoice && validCachedOptions.some(o =>
            /\bvat\b/i.test(String(o.title || "")) ||
            (Array.isArray(o.recommendedActions) && o.recommendedActions.some(a => /\bwrite\s+(?:yes|no)\s+to\s+AI\d+\b/i.test(String(a))))
          );
          if (isCachedVatOption && !validCachedOptions.some(o => o.vatScopeChecked === true)) return true;
          if (isDupInvoice && (!validCachedOptions.some(o => o.matchType === "delete" || o.matchType === "delete_and_update" || o.rechargedFix === true || String(o.title || "").includes("Clear invoice")) || !validCachedOptions.some(o => o.matchType === "ignore"))) return true;
          const isCrmAlert = alert.type === "crm" || alert.sheetName === "CRMComp" || Boolean(alert.alertType?.startsWith("crm")) || Boolean(alert.flagType?.startsWith("crm"));
          const isCrmMismatch = isCrmAlert && alert.subType === "field_mismatch";
          if (isCrmMismatch && (!opt.actionButtonText || validCachedOptions.length !== 2 || String(opt.actionButtonText).includes("Mark as reviewed") || opt.matchType === "info")) return true;
          const isExpAlert = alert.type === "expense" || alert.sheetName === "DirComp" || alert.flagType === "expenseDashboardDiscr" || alert.alertType === "expenseDashboardDiscr" || alert.flagType === "contractorsDashboardDiscr" || alert.alertType === "contractorsDashboardDiscr" || alert.flagType === "passThroughDashboardDiscr" || alert.alertType === "passThroughDashboardDiscr";
          const isExpMismatch = isExpAlert && String(alert.data?.flags?.[0] || "").trim() !== "1";
          if (isExpMismatch && (!opt.actionButtonText || String(opt.actionButtonText).includes("Mark as reviewed") || opt.matchType === "info" || validCachedOptions.length > 2)) return true;
          if (opt.matchType === "existing_job" || opt.matchType === "job") {
            if (opt.jobRowsData && opt.jobRowsData.length > 0) {
              const row0 = opt.jobRowsData[0] || {};
              const hasRev = row0.revenue && String(row0.revenue).trim() !== "" && String(row0.revenue).trim() !== "0";
              const hasDates = Boolean(row0.startDate || row0.endDate);
              const hasType = Boolean(row0.projectRetainer);
              if (!hasRev && !hasDates && !hasType) return true;
            }
          }
          return false;
        });

        const isMissingInvOrExp = (
          (alert.type === "invoice" || alert.sheetName === "InvComp" || alert.flagType === "invoiceDashboardDiscr" || alert.alertType === "invoiceDashboardDiscr") ||
          (alert.type === "expense" || alert.sheetName === "DirComp" || alert.flagType === "expenseDashboardDiscr" || alert.flagType === "contractorsDashboardDiscr" || alert.flagType === "passThroughDashboardDiscr" || alert.alertType === "expenseDashboardDiscr" || alert.alertType === "contractorsDashboardDiscr" || alert.alertType === "passThroughDashboardDiscr")
        ) && String(alert.data?.flags?.[0] || "").trim() === "1";
        const needsMissingItemLiveRecheck = isMissingInvOrExp && hasPipelineOrEmptyMissingOptions_(cachedOptions);
        const needsPipelineFallbackCheck = isMissingInvOrExp && !hasPipelineCheckedFlag_(memoryRow.dataSnapshot) && !alert._pipelineChecked;
        const isLegitimatelyEmpty = Array.isArray(cachedOptions) && cachedOptions.length === 0 && !needsPipelineFallbackCheck && !needsMissingItemLiveRecheck;
        if ((validCachedOptions.length > 0 && !isCacheStale && !needsMissingItemLiveRecheck) || isLegitimatelyEmpty) {
          // For crmPipeAppDiscr Pipeline alerts, re-fetch copiedToConf live
          // since it can change in the sheet independently of the cached options
          let liveCopiedToConf = null;
          if ((alert.alertType === "crmPipeAppDiscr") && alert.clientId) {
            try {
              // Find jobRow from cached option
              const cachedJobRow = validCachedOptions[0]?.jobRow;
              if (cachedJobRow) {
                const ddResp = await sheets.spreadsheets.values.get({
                  spreadsheetId: alert.clientId,
                  range: `Pipeline!DD${cachedJobRow}`,
                });
                liveCopiedToConf = String(ddResp.data.values?.[0]?.[0] || "").trim();
                console.log(`  📋 Live copiedToConf for row ${cachedJobRow}: "${liveCopiedToConf}"`);
              }
            } catch (e) {
              console.log(`  copiedToConf live fetch failed: ${e.message}`);
            }
          }
          // Inject live copiedToConf into cached options if fetched
          let optionsToReturn = liveCopiedToConf !== null
            ? validCachedOptions.map(o => ({ ...o, copiedToConf: liveCopiedToConf }))
            : validCachedOptions;

          // Regenerate jobRowsData fresh for cached options - this data may be
          // missing entirely (cached before this feature existed) or stale (sheet
          // has changed since the options were cached). Determine the correct tab:
          // CRM alerts use Pipeline/Confirmed per their mode; invoice/expense options
          // reference Confirmed (or Pipeline for pipeline_info informational matches).
          try {
            const jrdTabName = (alert.type === "crm" || alert.sheetName === "CRMComp")
              ? (alert.mode === "Pipeline" || alert.alertType === "crmPipeAppDiscr" || alert.alertType === "crmPipeDashDiscr" ? "Pipeline" : "Confirmed")
              : "Confirmed";
            const jrdSheetId = alert.clientId;
            const jrdCache = new Map();
            optionsToReturn = await Promise.all(optionsToReturn.map(async (opt) => {
              if (!opt.jobRow || (opt.matchType !== "existing_job" && opt.matchType !== "job" && opt.matchType !== "pipeline_info")) return opt;
              if (opt.jobRowsData && opt.jobRowsData.length > 0) return opt;
              const optTabName = opt.tabName || opt.jobDetails?.tabName || (opt.matchType === "pipeline_info" ? "Pipeline" : jrdTabName);
              // Prefer explicit target fields (set at generation time) over parsing
              // recommendedActions text - explicit fields can't be mismatched.
              let highlightSlot = null;
              if (opt.targetSlotType && opt.targetSlotNum && opt.targetRowNum) {
                highlightSlot = { type: opt.targetSlotType, rowNum: opt.targetRowNum, slotNum: opt.targetSlotNum };
              } else {
                // Fallback for options cached before explicit fields existed
                const actionsText = Array.isArray(opt.recommendedActions) ? opt.recommendedActions.join(" ") : "";
                const expSlotMatch = actionsText.match(/ExpSlot(\d)/i);
                const invSlotMatch = actionsText.match(/\bslot (\d)\b/i) || actionsText.match(/invoice slot (\d)/i);
                if (expSlotMatch) highlightSlot = { type: "expense", rowNum: opt.jobRow, slotNum: parseInt(expSlotMatch[1]) };
                else if (invSlotMatch) highlightSlot = { type: "invoice", rowNum: opt.jobRow, slotNum: parseInt(invSlotMatch[1]) };
              }
              const cacheKey = `${optTabName}-${opt.jobRow}-${highlightSlot?.slotNum ?? "none"}`;
              if (!jrdCache.has(cacheKey)) {
                jrdCache.set(cacheKey, await fetchJobRowsForDisplay(sheets, jrdSheetId, optTabName, opt.jobRow, highlightSlot, sharedData));
              }
              return { ...opt, jobRowsData: jrdCache.get(cacheKey) };
            }));
          } catch (jrdErr) {
            console.log(`  ⚠ jobRowsData regeneration on cache hit failed (non-fatal): ${jrdErr.message}`);
          }

          const isExpCacheHit = (
            alert.type === "expense" ||
            alert.sheetName === "DirComp" ||
            alert.flagType === "expenseDashboardDiscr" ||
            alert.alertType === "expenseDashboardDiscr" ||
            alert.flagType === "contractorsDashboardDiscr" ||
            alert.alertType === "contractorsDashboardDiscr" ||
            alert.flagType === "passThroughDashboardDiscr" ||
            alert.alertType === "passThroughDashboardDiscr"
          ) && String(alert.data?.flags?.[0] || "").trim() !== "1";
          let cacheUpdatedAlertPatch = null;
          if (isExpCacheHit && alert.clientId) {
            const expTxId = String(alert.data?.confirmed?.[0] || alert.data?.accounting?.[6] || alert.summary?.transactionId || "").trim();
            const hasDupOrAmtFlag =
              Boolean(alert.isDuplicateExpense) ||
              String(alert.data?.flags?.[1] || "").trim() === "1" ||
              String(alert.data?.flags?.[3] || "").trim() === "1";
            if (expTxId && hasDupOrAmtFlag) {
              try {
                const expAccNet = parseFloat(String(alert.data?.accounting?.[2] || "0").replace(/[£$€,\s]/g, "")) || 0;
                const expAccVat = parseFloat(String(alert.data?.accounting?.[8] || "0").replace(/[£$€,\s]/g, "")) || 0;
                const expLive = await scanLiveExpenseMatchesForAppId_(sheets, alert.clientId, expTxId, {
                  vatAmount: expAccVat,
                  netAmount: expAccNet,
                });
                cacheUpdatedAlertPatch = {
                  isDuplicateExpense: expLive.liveIsDuplicateExpense || String(alert.data?.flags?.[1] || "").trim() === "1",
                  expenseSpreadsheetItems: expLive.liveExpenseItems,
                  ...(expLive.liveExpenseItems.length > 0 ? { pulseAmounts: expLive.livePulseAmounts } : {}),
                  isPartPaidSplit: expLive.isPartPaidSplit,
                };
              } catch (expScanErr) {
                console.log(`  ⚠ Cache-hit expense duplicate scan failed (non-fatal): ${expScanErr.message}`);
              }
            }
          }

          return res.status(200).json({
            success: true,
            options: optionsToReturn,
            alertId: alert.rowNumber,
            fromCache: true,
            pipelineChecked: hasPipelineCheckedFlag_(memoryRow.dataSnapshot) || Boolean(alert._pipelineChecked),
            previousIgnoreReason: await findPreviousIgnoreReason(memoryRows, alert),
            ...(cacheUpdatedAlertPatch ? { updatedAlertPatch: cacheUpdatedAlertPatch } : {}),
          });
        }
        console.log(`  ⚠️ Cached options have no valid title - treating as cache miss`);
      }
    }

    console.log(`  Cache MISS for ${fingerprintHash} - calling Claude`);

    // Check if this alert was previously ignored (superseded) - surface the old reason
    const previousIgnoreReason = await findPreviousIgnoreReason(memoryRows, alert);
    if (previousIgnoreReason) {
      console.log(`  ℹ️ Found previous ignore reason for this alert`);
      if (memoryRow) {
        try {
          const snapObj = JSON.parse(memoryRow.dataSnapshot || "{}");
          snapObj.previousIgnoreReason = previousIgnoreReason;
          memoryRow.dataSnapshot = JSON.stringify(snapObj);
        } catch (e) { }
      }
    }
    // ────────────────────────────────────────────────────────────────────

    // Handle expense alerts (DirComp)
    if (alert.type === "expense" || alert.sheetName === "DirComp") {

      // ── Determine discrepancy type from flags ──────────────────────────
      // flags = alert.data.flags (AO:AV, indices 0-7)
      // 0=AO Missing cost, 1=AP Duplicate app ID, 2=AQ Descr mismatch,
      // 3=AR Amount mismatch, 4=AS VAT mismatch, 5=AT Rec date mismatch,
      // 6=AU Pay date mismatch, 7=AV Status mismatch
      const flags = alert.data?.flags || [];
      const isMissingCost = String(flags[0] || "").trim() === "1";
      const isVATMismatch = String(flags[4] || "").trim() === "1";
      const flagNames = ["Missing cost", "Duplicate app ID", "Description mismatch",
        "Amount mismatch", "VAT mismatch", "Rec date mismatch", "Pay date mismatch", "Status mismatch"];
      const activeFlags = flags.map((v, i) => String(v || "").trim() === "1" ? flagNames[i] : null).filter(Boolean);


      // Extract key fields from alert data
      // confirmed slice = cols X:AH (indices 23-33 of raw row), so:
      //   index 3 within confirmed = AA (vendor description)
      //   index 10 within confirmed = AH (source)
      // accounting slice = cols A:J (indices 0-9), index 8 = col I (VAT amount)
      const confirmed = alert.data?.confirmed || [];
      const accounting = alert.data?.accounting || [];
      const vendorDesc = String(confirmed[3] || "").trim();   // AA
      let source = String(confirmed[10] || "").trim();  // AH
      const vatAmount = parseFloat(String(accounting[8] || "0").replace(/[£$€,]/g, "")) || 0;
      const expDescription = String(accounting[1] || "").trim();
      const expAmount = parseFloat(String(accounting[2] || "0").replace(/[£$€,]/g, "")) || 0;
      const expDate = String(accounting[0] || "").trim();

      // Extract vendor name = part before first "(" in vendorDesc, trimmed
      const vendorName = (vendorDesc.includes("(")
        ? vendorDesc.slice(0, vendorDesc.indexOf("("))
        : vendorDesc).trim();

      console.log(`  Discrepancy type(s): ${activeFlags.join(", ") || "unknown"}`);
      console.log(`  Source: ${source}, Vendor: "${vendorName}", VAT amount: ${vatAmount}`);

      const expStatus = String(accounting[5] || "").trim() || "Paid";
      const expDatePaid = String(accounting[7] || "").trim();
      const transactionId = String(confirmed[0] || accounting[6] || "").trim();
      const jobName = String(confirmed[2] || "").trim();
      const clientName = String(confirmed[1] || "").trim();

      // ── Data mismatch handling (Amount, Description, VAT, Dates, Status) ──
      // For any expense data mismatch (!isMissingCost), strictly offer two options:
      // 1. Update Pulse (write updated values into Pulse)
      // 2. Ignore discrepancy (keep Pulse value)
      // NEVER offer "Mark as reviewed" for expense data mismatches.
      if (!isMissingCost) {
        console.log(`  📊 Expense data mismatch for "${vendorName || vendorDesc || expDescription}"`);
        console.log(`  Discrepancy type(s): ${activeFlags.join(", ") || "Data mismatch"}`);
        console.log(`  Source: ${source}, TransactionID: ${transactionId}, Job: ${jobName}`);

        let expenseDuplicatePatch = null;
        const hasDupOrAmtFlag =
          Boolean(alert.isDuplicateExpense) ||
          String(flags[1] || "").trim() === "1" ||
          String(flags[3] || "").trim() === "1";
        if (transactionId && alert.clientId && hasDupOrAmtFlag) {
          try {
            const expLive = await scanLiveExpenseMatchesForAppId_(sheets, alert.clientId, transactionId, {
              vatAmount,
              netAmount: expAmount,
            });
            expenseDuplicatePatch = {
              isDuplicateExpense: expLive.liveIsDuplicateExpense || String(flags[1] || "").trim() === "1",
              expenseSpreadsheetItems: expLive.liveExpenseItems,
              ...(expLive.liveExpenseItems.length > 0 ? { pulseAmounts: expLive.livePulseAmounts } : {}),
              isPartPaidSplit: expLive.isPartPaidSplit,
            };
          } catch (expScanErr) {
            console.log(`  ⚠ Live expense duplicate scan failed (non-fatal): ${expScanErr.message}`);
          }
        }

        let slotNum = source === "Slot1" ? 1 : source === "Slot2" ? 2 : source === "Slot3" ? 3 : null;
        const slotColMapExp = {
          1: { d: "BX", a: "BY", v: "BZ", dt: "CA", dp: "CB", st: "CC", id: "CD" },
          2: { d: "CE", a: "CF", v: "CG", dt: "CH", dp: "CI", st: "CJ", id: "CK" },
          3: { d: "CL", a: "CM", v: "CN", dt: "CO", dp: "CP", st: "CQ", id: "CR" },
        };

        // ── Branch 1: Confirmed tab Slot expense ──────────────────────────
        if (slotNum) {
          let cols = slotColMapExp[slotNum];
          let confirmedRow = -1;

          // 1. Search Confirmed tab across all 3 direct cost slots (BX:CR) so multi-tranche/part-paid expenses target the balance/latest slot
          if (transactionId) {
            try {
              const confirmedResp = await sheets.spreadsheets.values.get({
                spreadsheetId: alert.clientId,
                range: `Confirmed!BX2:CR5000`,
              });
              const expRows = confirmedResp.data.values || [];
              const matchingSlots = [];
              for (let i = 0; i < expRows.length; i++) {
                const r = expRows[i] || [];
                // Slot 1: BX(0)..CD(6), Slot 2: CE(7)..CK(13), Slot 3: CL(14)..CR(20)
                if (String(r[6] || "").trim() === transactionId) {
                  matchingSlots.push({ row: i + 2, slot: 1, days: parseInt(r[4], 10), status: String(r[5] || "").trim() });
                }
                if (String(r[13] || "").trim() === transactionId) {
                  matchingSlots.push({ row: i + 2, slot: 2, days: parseInt(r[11], 10), status: String(r[12] || "").trim() });
                }
                if (String(r[20] || "").trim() === transactionId) {
                  matchingSlots.push({ row: i + 2, slot: 3, days: parseInt(r[18], 10), status: String(r[19] || "").trim() });
                }
              }
              if (matchingSlots.length > 0) {
                let chosen = matchingSlots.find(m => m.slot === slotNum) || matchingSlots[0];
                if (matchingSlots.length > 1 && String(flags[6] || "").trim() === "1") {
                  const balMatch = matchingSlots.find(m => m.status.toLowerCase().includes("balance"));
                  if (balMatch) {
                    chosen = balMatch;
                  } else {
                    let maxDays = -Infinity;
                    for (const m of matchingSlots) {
                      if (m.status.toLowerCase().includes("part-paid") && !m.status.toLowerCase().includes("balance")) continue;
                      const dVal = isNaN(m.days) ? -1 : m.days;
                      if (dVal >= maxDays) {
                        maxDays = dVal;
                        chosen = m;
                      }
                    }
                  }
                }
                confirmedRow = chosen.row;
                slotNum = chosen.slot;
                cols = slotColMapExp[slotNum];
                source = `Slot${slotNum}`;
              }
              console.log(`  Confirmed slot txId search: row=${confirmedRow}, slot=${slotNum}`);
            } catch (e) {
              console.log(`  ⚠ Error searching Confirmed tab for txId: ${e.message}`);
            }
          }

          // 2. If not found by txId, search by job name + client name in Confirmed A:B
          if (confirmedRow === -1 && jobName) {
            try {
              const confJobResp = await sheets.spreadsheets.values.get({
                spreadsheetId: alert.clientId,
                range: `Confirmed!A2:B5000`,
              });
              const jobRows = confJobResp.data.values || [];
              const normJob = jobName.toLowerCase().trim();
              const normClient = clientName.toLowerCase().trim();
              for (let i = 0; i < jobRows.length; i++) {
                const rowClient = String(jobRows[i]?.[0] || "").toLowerCase().trim();
                const rowJob = String(jobRows[i]?.[1] || "").toLowerCase().trim();
                if (rowJob === normJob && (!normClient || rowClient === normClient)) {
                  confirmedRow = i + 2;
                  break;
                }
              }
              console.log(`  Confirmed slot jobName search: row=${confirmedRow}`);
            } catch (e) {
              console.log(`  ⚠ Error searching Confirmed tab for jobName: ${e.message}`);
            }
          }

          // 3. If still not found, search by vendor/description in this slot's description column
          if (confirmedRow === -1 && (vendorDesc || expDescription)) {
            try {
              const confDescResp = await sheets.spreadsheets.values.get({
                spreadsheetId: alert.clientId,
                range: `Confirmed!${cols.d}2:${cols.d}2000`,
              });
              const descRows = confDescResp.data.values || [];
              const searchDesc = (vendorDesc || expDescription).toLowerCase().trim();
              for (let i = 0; i < descRows.length; i++) {
                if (String(descRows[i]?.[0] || "").toLowerCase().trim() === searchDesc) {
                  confirmedRow = i + 2;
                  break;
                }
              }
              console.log(`  Confirmed slot description search: row=${confirmedRow}`);
            } catch (e) {
              console.log(`  ⚠ Error searching Confirmed tab for description: ${e.message}`);
            }
          }

          // Build write actions and explanation parts based on active flags
          const writeActions = [];
          const explanationParts = [];
          const mismatchNames = [];

          // Description mismatch (flag 2)
          if (String(flags[2] || "").trim() === "1") {
            if (expDescription) {
              mismatchNames.push("description");
              explanationParts.push(`Description: "${expDescription}"`);
              if (confirmedRow !== -1) writeActions.push(`write "${expDescription}" to ${cols.d}${confirmedRow}`);
            }
          }

          // Amount mismatch (flag 3)
          if (String(flags[3] || "").trim() === "1" || (!activeFlags.length && expAmount > 0)) {
            mismatchNames.push("amount");
            explanationParts.push(`Amount: £${expAmount.toFixed(2)}`);
            if (confirmedRow !== -1) writeActions.push(`write ${expAmount.toFixed(2)} to ${cols.a}${confirmedRow}`);
          }

          // VAT mismatch (flag 4)
          if (String(flags[4] || "").trim() === "1") {
            const newVATValue = vatAmount > 0 ? "Yes" : "No";
            mismatchNames.push("VAT setting");
            explanationParts.push(`VAT: "${newVATValue}" (accounting VAT: £${vatAmount.toFixed(2)})`);
            if (confirmedRow !== -1) writeActions.push(`write ${newVATValue} to ${cols.v}${confirmedRow}`);
          }

          // Rec date mismatch (flag 5)
          if (String(flags[5] || "").trim() === "1") {
            if (expDate) {
              mismatchNames.push("rec date");
              explanationParts.push(`Rec Date: ${expDate}`);
              if (confirmedRow !== -1) writeActions.push(`write ${expDate} to ${cols.dt}${confirmedRow}`);
            }
          }

          // Pay date mismatch (flag 6)
          if (String(flags[6] || "").trim() === "1") {
            const payDateVal = expDatePaid || expDate;
            if (payDateVal) {
              mismatchNames.push("pay date");
              explanationParts.push(`Pay Date: ${payDateVal}`);
              if (confirmedRow !== -1) writeActions.push(`write ${payDateVal} to ${cols.dp}${confirmedRow}`);
            }
          }

          // Status mismatch (flag 7)
          if (String(flags[7] || "").trim() === "1") {
            mismatchNames.push("status");
            explanationParts.push(`Status: ${expStatus}`);
            if (confirmedRow !== -1) writeActions.push(`write ${expStatus} to ${cols.st}${confirmedRow}`);
          }

          // If no specific flag matched but it's a data mismatch, update amount & description
          if (mismatchNames.length === 0) {
            mismatchNames.push("expense details");
            if (expAmount > 0) {
              explanationParts.push(`Amount: £${expAmount.toFixed(2)}`);
              if (confirmedRow !== -1) writeActions.push(`write ${expAmount.toFixed(2)} to ${cols.a}${confirmedRow}`);
            }
            if (expDescription) {
              explanationParts.push(`Description: "${expDescription}"`);
              if (confirmedRow !== -1) writeActions.push(`write "${expDescription}" to ${cols.d}${confirmedRow}`);
            }
          }

          const displayName = vendorDesc || jobName || expDescription || "expense";
          const titleSuffix = confirmedRow !== -1 ? ` in Confirmed tab ${source} (Row ${confirmedRow})` : ` in Confirmed tab ${source}`;

          const options = [
            {
              optionId: 1,
              title: `Update ${mismatchNames.join(", ")} to match accounting for "${displayName}"${titleSuffix}`,
              actionButtonText: `Update Pulse`,
              matchType: "existing_job",
              jobRow: confirmedRow !== -1 ? confirmedRow : alert.rowNumber,
              jobName: displayName,
              explanation: `Accounting system shows: ${explanationParts.join("; ")}. Updating Pulse to match.`,
              matchingDetails: {
                unmatchedJobSummary: {
                  clientName: clientName || alert.clientName,
                  jobName: displayName,
                  revenue: String(expAmount),
                  startDate: expDate,
                },
              },
              matchAnalysis: {
                matchConfidence: confirmedRow !== -1 ? "High" : "Medium",
                reasonForChoice: `Discrepancy: ${activeFlags.join(", ") || mismatchNames.join(", ")}. Accounting system: ${explanationParts.join("; ")}. Updating ${source}${confirmedRow !== -1 ? ` (Row ${confirmedRow})` : ""} to match.`,
                discrepancies: activeFlags.join(", ") || mismatchNames.join(", "),
              },
              recommendedActions: [
                `Update ${mismatchNames.join(", ")} for "${displayName}" in Confirmed tab ${source} to match accounting: ${explanationParts.join(", ")}`,
                ...writeActions
              ],
            },
            {
              optionId: 2,
              title: `Ignore discrepancy (keep Pulse value)`,
              actionButtonText: `Ignore discrepancy`,
              matchType: "ignore",
              jobRow: confirmedRow !== -1 ? confirmedRow : alert.rowNumber,
              jobName: displayName,
              explanation: `Mark this discrepancy as ignored. No changes will be made to either Pulse or the accounting system.`,
              recommendedActions: [
                `Mark this discrepancy as ignored - no changes will be made to either system`,
              ],
            }
          ];

          return res.status(200).json({
            success: true,
            options,
            alertId: alert.rowNumber,
            previousIgnoreReason,
            ...(expenseDuplicatePatch ? { updatedAlertPatch: expenseDuplicatePatch } : {}),
          });
        }

        // ── Branch 2: Outgoings tab expense (OG-) ──────────────────────────
        if (source.startsWith("OG-")) {
          // Clean vendor name: strip parentheses content, and strip multiple spaces with trailing tags (e.g. "Maryann W         ANRPR inv1")
          let cleanVendorName = vendorName;
          if (cleanVendorName.includes("(")) {
            cleanVendorName = cleanVendorName.slice(0, cleanVendorName.indexOf("(")).trim();
          }
          if (/\s{2,}/.test(cleanVendorName)) {
            cleanVendorName = cleanVendorName.split(/\s{2,}/)[0].trim();
          }

          let outgoingsVendorRow = -1;
          let resolvedVendorName = cleanVendorName || vendorName;

          try {
            // 1. Search Outgoings tab (A13:AV110) with cell notes to match by transactionId / App ID
            // Every Outgoings expense cell has a note containing {App ID: <transactionId>}
            const outgoingsResp = await sheets.spreadsheets.get({
              spreadsheetId: alert.clientId,
              ranges: ["Outgoings!A13:AV110"],
              fields: "sheets(data(rowData(values(note,formattedValue))))",
            });
            const rowData = outgoingsResp?.data?.sheets?.[0]?.data?.[0]?.rowData || [];

            if (transactionId) {
              for (let i = 0; i < rowData.length; i++) {
                const values = rowData[i]?.values || [];
                const hasMatchingNote = values.some(cell => {
                  const note = cell?.note || "";
                  return note && (note.includes(`{App ID: ${transactionId}}`) || note.includes(transactionId));
                });
                if (hasMatchingNote) {
                  outgoingsVendorRow = i + 13; // 1-indexed sheet row
                  const sheetVendor = String(values[0]?.formattedValue || "").trim();
                  if (sheetVendor) resolvedVendorName = sheetVendor;
                  break;
                }
              }
            }

            // 2. If not found by note/App ID, search by vendor name in Column A
            if (outgoingsVendorRow === -1) {
              const normalise = s => String(s || "").trim().toLowerCase().replace(/[^a-z0-9]/g, "");
              const cleanNorm = normalise(cleanVendorName);
              const rawNorm = normalise(vendorName);

              // 2a. Exact normalized match
              for (let i = 0; i < rowData.length; i++) {
                const sheetVendor = String(rowData[i]?.values?.[0]?.formattedValue || "").trim();
                const sheetNorm = normalise(sheetVendor);
                if (!sheetNorm) continue;

                if (sheetNorm === cleanNorm || sheetNorm === rawNorm) {
                  outgoingsVendorRow = i + 13;
                  resolvedVendorName = sheetVendor;
                  break;
                }
              }

              // 2b. Fuzzy / substring / token match if still not found
              if (outgoingsVendorRow === -1 && (cleanNorm || rawNorm)) {
                for (let i = 0; i < rowData.length; i++) {
                  const sheetVendor = String(rowData[i]?.values?.[0]?.formattedValue || "").trim();
                  const sheetNorm = normalise(sheetVendor);
                  if (!sheetNorm) continue;

                  if (cleanNorm.includes(sheetNorm) || sheetNorm.includes(cleanNorm) ||
                    rawNorm.includes(sheetNorm) || sheetNorm.includes(rawNorm)) {
                    outgoingsVendorRow = i + 13;
                    resolvedVendorName = sheetVendor;
                    break;
                  }

                  const tokens1 = cleanVendorName.toLowerCase().split(/\s+/).filter(Boolean);
                  const tokens2 = sheetVendor.toLowerCase().split(/\s+/).filter(Boolean);
                  if (tokens1.length > 0 && tokens2.length > 0) {
                    const first1 = tokens1[0];
                    const first2 = tokens2[0];
                    const last1 = tokens1[tokens1.length - 1];
                    const last2 = tokens2[tokens2.length - 1];
                    if (last1 === last2 && (first1.startsWith(first2.slice(0, 4)) || first2.startsWith(first1.slice(0, 4)))) {
                      outgoingsVendorRow = i + 13;
                      resolvedVendorName = sheetVendor;
                      break;
                    }
                  }
                }
              }
            }
          } catch (e) {
            console.log(`  ⚠ Error reading Outgoings tab: ${e.message}`);
          }

          // Sub-case: VAT mismatch
          if (isVATMismatch) {
            const newVATValue = vatAmount > 0 ? "Yes" : "No";
            const writeActions = outgoingsVendorRow !== -1 ? [`write ${newVATValue} to B${outgoingsVendorRow}`] : [];
            const rowSuffix = outgoingsVendorRow !== -1 ? ` (Row ${outgoingsVendorRow})` : "";

            const options = [
              {
                optionId: 1,
                title: `Update VAT setting to "${newVATValue}" for "${resolvedVendorName}" in Outgoings tab${rowSuffix}`,
                actionButtonText: `Update Pulse`,
                matchType: "existing_job",
                jobRow: outgoingsVendorRow !== -1 ? outgoingsVendorRow : alert.rowNumber,
                jobName: resolvedVendorName,
                tabName: "Outgoings",
                vatUpdate: outgoingsVendorRow !== -1 ? { cells: [`B${outgoingsVendorRow}`], newValue: newVATValue } : null,
                explanation: `Accounting system shows VAT ${vatAmount > 0 ? `of £${vatAmount.toFixed(2)}` : "not applied"} for this expense. Updating vendor VAT setting in Outgoings tab to "${newVATValue}".`,
                matchingDetails: {
                  unmatchedJobSummary: {
                    clientName: alert.clientName,
                    jobName: vendorDesc,
                    revenue: String(expAmount),
                    startDate: expDate,
                  },
                },
                matchAnalysis: {
                  matchConfidence: outgoingsVendorRow !== -1 ? "High" : "Medium",
                  reasonForChoice: `Accounting system shows VAT ${vatAmount > 0 ? `of £${vatAmount.toFixed(2)}` : "not applied"}. Setting Outgoings column B to "${newVATValue}".`,
                  discrepancies: `VAT mismatch - accounting system has VAT ${vatAmount > 0 ? "applied" : "not applied"}, Pulse shows opposite`,
                },
                recommendedActions: [
                  `Update Outgoings VAT setting for "${resolvedVendorName}" to "${newVATValue}"`,
                  ...writeActions
                ],
              },
              {
                optionId: 2,
                title: `Ignore discrepancy (keep Pulse VAT setting)`,
                actionButtonText: `Ignore discrepancy`,
                matchType: "ignore",
                jobRow: outgoingsVendorRow !== -1 ? outgoingsVendorRow : alert.rowNumber,
                jobName: resolvedVendorName,
                explanation: `Mark this discrepancy as ignored. No changes will be made to either Pulse or the accounting system.`,
                recommendedActions: [
                  `Mark this discrepancy as ignored - no changes will be made to either system`,
                ],
              }
            ];

            return res.status(200).json({
              success: true,
              options,
              alertId: alert.rowNumber,
              previousIgnoreReason,
              ...(expenseDuplicatePatch ? { updatedAlertPatch: expenseDuplicatePatch } : {}),
            });
          }

          // Sub-case: Other Outgoings discrepancies (Amount, Date, Description, Status)
          const rowSuffix = outgoingsVendorRow !== -1 ? ` (Row ${outgoingsVendorRow})` : "";
          const options = [
            {
              optionId: 1,
              title: `Update ${activeFlags.join(", ") || "expense details"} in Pulse for "${resolvedVendorName}" (${source})${rowSuffix}`,
              actionButtonText: `Update Pulse`,
              matchType: "existing_job",
              jobRow: outgoingsVendorRow !== -1 ? outgoingsVendorRow : alert.rowNumber,
              jobName: resolvedVendorName,
              tabName: "Outgoings",
              explanation: `Accounting system shows: Amount £${expAmount.toFixed(2)}, Date: ${expDate}, Description: "${expDescription}". Updating Outgoings entry in Pulse to match.`,
              matchingDetails: {
                unmatchedJobSummary: {
                  clientName: alert.clientName,
                  jobName: vendorDesc,
                  revenue: String(expAmount),
                  startDate: expDate,
                },
              },
              matchAnalysis: {
                matchConfidence: outgoingsVendorRow !== -1 ? "High" : "Medium",
                reasonForChoice: `Discrepancy: ${activeFlags.join(", ") || "Data mismatch"}. Accounting system shows Amount: £${expAmount.toFixed(2)}, Date: ${expDate}. Updating Outgoings entry in Pulse to match.`,
                discrepancies: activeFlags.join(", ") || "Data mismatch",
              },
              recommendedActions: [
                `Update Outgoings ${source} entry for "${resolvedVendorName}" to match accounting: Amount £${expAmount.toFixed(2)}, Date ${expDate}`,
              ],
            },
            {
              optionId: 2,
              title: `Ignore discrepancy (keep Pulse value)`,
              actionButtonText: `Ignore discrepancy`,
              matchType: "ignore",
              jobRow: outgoingsVendorRow !== -1 ? outgoingsVendorRow : alert.rowNumber,
              jobName: resolvedVendorName,
              explanation: `Mark this discrepancy as ignored. No changes will be made to either Pulse or the accounting system.`,
              recommendedActions: [
                `Mark this discrepancy as ignored - no changes will be made to either system`,
              ],
            }
          ];

          return res.status(200).json({
            success: true,
            options,
            alertId: alert.rowNumber,
            previousIgnoreReason,
            ...(expenseDuplicatePatch ? { updatedAlertPatch: expenseDuplicatePatch } : {}),
          });
        }

        // ── Branch 3: Fallback for any other source when !isMissingCost ────
        const options = [
          {
            optionId: 1,
            title: `Update ${activeFlags.join(", ") || "expense details"} in Pulse for "${vendorDesc || expDescription}"`,
            actionButtonText: `Update Pulse`,
            matchType: "existing_job",
            jobRow: alert.rowNumber,
            jobName: vendorDesc || expDescription,
            explanation: `Accounting system shows: Amount £${expAmount.toFixed(2)}, Date: ${expDate}, Description: "${expDescription}". Updating Pulse to match.`,
            matchingDetails: {
              unmatchedJobSummary: {
                clientName: alert.clientName,
                jobName: vendorDesc || expDescription,
                revenue: String(expAmount),
                startDate: expDate,
              },
            },
            matchAnalysis: {
              matchConfidence: "Medium",
              reasonForChoice: `Discrepancy: ${activeFlags.join(", ") || "Data mismatch"}. Updating Pulse to match accounting data.`,
              discrepancies: activeFlags.join(", ") || "Data mismatch",
            },
            recommendedActions: [
              `Update ${activeFlags.join(", ") || "expense"} in Pulse to match accounting: Amount £${expAmount.toFixed(2)}, Date ${expDate}, Description "${expDescription}"`,
            ],
          },
          {
            optionId: 2,
            title: `Ignore discrepancy (keep Pulse value)`,
            actionButtonText: `Ignore discrepancy`,
            matchType: "ignore",
            jobRow: alert.rowNumber,
            jobName: vendorDesc || expDescription,
            explanation: `Mark this discrepancy as ignored. No changes will be made to either Pulse or the accounting system.`,
            recommendedActions: [
              `Mark this discrepancy as ignored - no changes will be made to either system`,
            ],
          }
        ];

        return res.status(200).json({
          success: true,
          options,
          alertId: alert.rowNumber,
          previousIgnoreReason,
          ...(expenseDuplicatePatch ? { updatedAlertPatch: expenseDuplicatePatch } : {}),
        });
      }

      // ── Missing cost - existing Claude path follows ────────────────────
      let expDirectCostsMode = alert.directCostsMode || "";
      let expCategoryType = alert.expenseCategoryType || (alert.flagType === "passThroughDashboardDiscr" ? "passthrough" : "");
      if (!expDirectCostsMode || !expCategoryType) {
        try {
          const cfgSheetId = alert.masterSheetId || alert.clientId;
          const cfgResp = await sheets.spreadsheets.values.batchGet({
            spreadsheetId: cfgSheetId,
            ranges: ["KeyInfo!B15", "KeyInfo!D8", "KeyInfo!AT4:AT22", "KeyInfo!AT24:AT40"],
          });
          const cfgRanges = cfgResp.data.valueRanges || [];
          const revFocus = String(cfgRanges[0]?.values?.[0]?.[0] || "Revenue").trim();
          const rawDcMode = String(cfgRanges[1]?.values?.[0]?.[0] || "Contractors").trim();
          expDirectCostsMode = revFocus.toLowerCase() === "income" ? "Contractors" : (rawDcMode === "Pass-through" ? "Pass-through" : "Contractors");
          const contractorsList = (cfgRanges[2]?.values || []).map(r => String(r?.[0] || "").trim()).filter(Boolean);
          const passThroughList = (cfgRanges[3]?.values || []).map(r => String(r?.[0] || "").trim()).filter(Boolean);
          const classified = classifyExpenseCategory(alert.data?.accounting?.[4] || alert.summary?.accountName || "", contractorsList, passThroughList, expDirectCostsMode);
          expCategoryType = classified.expenseCategoryType;
          if (!alert.flagType || alert.flagType === "expenseDashboardDiscr" || alert.flagType === "expense") {
            alert.flagType = classified.flagType;
          }
        } catch (e) {
          expDirectCostsMode = expDirectCostsMode || "Contractors";
          expCategoryType = expCategoryType || "contractor";
        }
      }
      const resolvedExpAlertType = expCategoryType === "passthrough" ? "passThroughDashboardDiscr" : "contractorsDashboardDiscr";
      const allowJobOptions = expDirectCostsMode === "Pass-through" ? (expCategoryType === "passthrough") : true;
      const allowVendorOptions = expDirectCostsMode === "Pass-through" ? (expCategoryType !== "passthrough") : true;
      console.log(`  📊 Expense mode: directCostsMode=${expDirectCostsMode}, categoryType=${expCategoryType}, allowJobOptions=${allowJobOptions}, allowVendorOptions=${allowVendorOptions}`);

      console.log(`  📊 Fetching Outgoings tab for expense matching...`);

      const outgoingsResponse = await sheets.spreadsheets.values.get({
        spreadsheetId: alert.clientId,
        range: "Outgoings!A1:F112",
      });
      const outgoingsRows = outgoingsResponse.data.values || [];
      console.log(`  ✓ Loaded ${outgoingsRows.length} rows from Outgoings (rows 1-112)`);

      // Build vendor list for Claude - rows 13-110 are the contractor section
      // Each row: A=vendorName, B=chargesVAT, C-F=defaults
      // Find the LAST blank row after all existing vendors (i.e. next available slot at the bottom)
      const outgoingsVendorList = [];
      let lastVendorRowIndex = -1; // 0-indexed
      for (let i = 12; i <= Math.min(outgoingsRows.length - 1, 109); i++) { // 0-indexed rows 12-109 = sheet rows 13-110
        const vendorName = String(outgoingsRows[i]?.[0] || '').trim();
        const chargesVAT = String(outgoingsRows[i]?.[1] || '').trim();
        if (vendorName) {
          outgoingsVendorList.push(`Row ${i + 1}: ${vendorName} (VAT: ${chargesVAT || 'unknown'})`);
          lastVendorRowIndex = i;
        }
      }
      // First blank row after all existing vendors
      const firstBlankOutgoingsRow = lastVendorRowIndex < 109 ? lastVendorRowIndex + 2 : null; // +2: +1 for 0→1 index, +1 for next row
      console.log(`  ✓ Found ${outgoingsVendorList.length} existing vendors, next blank row: ${firstBlankOutgoingsRow}`);

      // ALSO fetch Confirmed tab for job-based expense matching
      console.log(`  📊 Fetching Confirmed tab for job-based expense matching...`);
      let confirmedData = [];
      if (sharedData && sharedData.confirmedDataWide) {
        confirmedData = sharedData.confirmedDataWide;
        console.log(`  ✓ Used cached Confirmed data (${confirmedData.length} rows)`);
      } else {
        const confirmedResponse = await withRetry(() => sheets.spreadsheets.values.get({
          spreadsheetId: alert.clientId,
          range: "Confirmed!A1:CR5000",
        }));
        confirmedData = confirmedResponse.data.values || [];
      }

      console.log(`  ✓ Loaded ${confirmedData.length} rows from Confirmed`);

      // Find last non-blank row (checking all relevant columns)
      let lastDataRow = 1;
      for (let row = confirmedData.length - 1; row > 0; row--) {
        const rowData = confirmedData[row] || [];
        // A:G (0-6), AG:AM (32-38), AP:BH (41-59), BX:CR (75-94)
        const colsToCheck = [
          0, 1, 2, 3, 4, 5, 6,
          32, 33, 34, 35, 36, 37, 38,
          41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59,
          75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89, 90, 91, 92, 93, 94
        ];
        const hasData = colsToCheck.some(col => rowData[col]);

        if (hasData) {
          lastDataRow = row;
          break;
        }
      }

      const activeConfirmedData = confirmedData.slice(0, lastDataRow + 1);
      console.log(`  ✓ Found ${activeConfirmedData.length} non-blank rows in Confirmed`);

      // Read tolerance values for expenses
      const tolerances = await getToleranceValues(sheets, alert.masterSheetId || alert.clientId);

      // Extract expense details
      const expenseAmount = parseFloat(alert.summary?.amount) || 0;
      const expenseRef = alert.summary?.reference || "(unknown)";
      const expenseDescription = alert.summary?.description || "";
      const expenseDate = alert.summary?.date || "";
      const expenseAccountName = alert.summary?.accountName || "";

      // Compute VAT flag from actual data - don't let Claude guess
      const vatAmountRaw = parseFloat(String(alert.summary?.vatAmount || '0').replace(/[£$€,]/g, '')) || 0;
      const vatYesNo = vatAmountRaw > 0 ? 'Yes' : 'No';
      console.log(`  VAT amount: ${vatAmountRaw}, vatYesNo: ${vatYesNo}`);

      // Backend pre-analysis: identify candidate jobs with DirectCostBudget > £0.
      // Claude cannot reliably scan 250 rows - we compute candidates in code
      // and pass only those to Claude for qualitative ranking.

      const slotColDefs = [
        { d: 75, a: 76, dt: 78, s: 80, id: 81 },
        { d: 82, a: 83, dt: 85, s: 87, id: 88 },
        { d: 89, a: 90, dt: 92, s: 94, id: 95 },
      ];

      const candidateJobs = [];
      let ci = 1;
      while (ci < activeConfirmedData.length) {
        const row = activeConfirmedData[ci] || [];
        const budgetRaw = String(row[33] || '').replace(/[£$€,\s]/g, '');
        const budget = parseFloat(budgetRaw) || 0;

        if (budget > 0) {
          const parentIdx = ci;
          const parentClient = String(row[0] || '').trim();
          const parentJob = String(row[1] || '').trim();
          const projType = String(row[35] || '').trim();
          const isRetainer = isFixedScheduleRetainer(row);

          // Collect parent + child rows for this job
          const jobRows = [{ row, sheetRow: ci + 1, isParent: true }];
          let cj = ci + 1;
          while (cj < activeConfirmedData.length) {
            const next = activeConfirmedData[cj] || [];
            const nc = String(next[0] || '').trim();
            const nj = String(next[1] || '').trim();
            const nb = String(next[33] || '').replace(/[£$€,\s]/g, '');
            if (nc === parentClient && nj === parentJob && !next[32] && !String(next[17] || '').trim() && !parseFloat(nb) && !next[37]) {
              jobRows.push({ row: next, sheetRow: cj + 1, isParent: false });
              cj++;
            } else { break; }
          }
          ci = cj;

          if (isRetainer) {
            // For retainers: each child row is an independent budget unit.
            // The period covered by each child row is determined by comparing
            // the child row's invoice amount (excluding recharged expenses) to the parent's monthly revenue.
            // e.g. if monthly revenue = £3,456 and child invoice = £10,368 → quarterly (×3)
            const parentMonthlyRevenue = parseFloat(String(row[32] || '0').replace(/[£$€,\s]/g, '')) || 0;
            const parentMonthlyBudget = budget; // budget on parent row = per-month direct cost

            for (const { row: cr, sheetRow: childSheetRow } of jobRows.filter(r => !r.isParent)) {
              // Child invoice fee amount is slot 1 amount (index 41 = AP) minus of which rechgd (index 46 = AU)
              const childGrossAmt = parseFloat(String(cr[41] || '0').replace(/[£$€,\s]/g, '')) || 0;
              const childRechAmt = parseFloat(String(cr[46] || '0').replace(/[£$€,\s]/g, '')) || 0;
              const childInvoiceAmt = Math.max(0, childGrossAmt - childRechAmt);
              // Determine period multiplier: how many months does this child row cover?
              let periodMultiplier = 1;
              if (parentMonthlyRevenue > 0 && childInvoiceAmt > 0) {
                const ratio = childInvoiceAmt / parentMonthlyRevenue;
                // Round to nearest integer - handles minor rounding differences
                periodMultiplier = Math.max(1, Math.round(ratio));
              }
              const childBudget = parentMonthlyBudget * periodMultiplier;
              const periodLabel = periodMultiplier === 1 ? 'monthly' :
                periodMultiplier === 3 ? 'quarterly' :
                  periodMultiplier === 6 ? 'bi-annual' :
                    periodMultiplier === 12 ? 'annual' :
                      `${periodMultiplier}-month`;

              let childAllocated = 0;
              const childSlots = [];
              for (let s = 0; s < slotColDefs.length; s++) {
                const { d, a, dt, id } = slotColDefs[s];
                const descr = String(cr[d] || '').trim();
                const amt = cr[a] !== undefined ? cr[a] : '';
                const date = cr[dt] || '';
                const appId = String(cr[id] || '').trim();
                if (!descr && !appId && !amt) {
                  childSlots.push({ label: `Row ${childSheetRow} ExpSlot${s + 1}`, empty: true, isAutoPlaceholder: false, isManualPlaceholder: false, date, sheetRow: childSheetRow, slotNum: s + 1 });
                  continue;
                }
                const amtNum = parseFloat(String(amt).replace(/[£$€,]/g, '')) || 0;
                const isAutoPlaceholder = isAutoExpensePlaceholderId_(appId) || (!appId && /^placeholder/i.test(descr));
                const isManualPlaceholder = !appId && !isAutoPlaceholder && amtNum > 0;
                const isAllocated = !!(appId && !isAutoPlaceholder && !isPlaceholderExpense(appId));
                if (isAllocated) childAllocated += amtNum;
                childSlots.push({ label: `Row ${childSheetRow} ExpSlot${s + 1}`, descr, amt, amtNum, date, appId, isAllocated, isAutoPlaceholder, isManualPlaceholder, empty: false, sheetRow: childSheetRow, slotNum: s + 1 });
              }
              const remainingBudget = childBudget - childAllocated;
              // Universal gate: exclude jobs whose direct costs are already fully received
              if (remainingBudget <= 0.01) continue;

              candidateJobs.push({
                parentRow: parentIdx + 1, parentClient, parentJob,
                projectCode: row[2] || '',
                revenue: row[32] !== undefined ? row[32] : '',
                projType, isRetainer: true,
                startDate: row[37] || '', endDate: row[38] || '',
                budget: childBudget, totalBudget: childBudget,
                periodMultiplier, periodLabel,
                totalAllocated: childAllocated,
                remaining: remainingBudget,
                childSheetRow, slots: childSlots,
              });
            }
          } else {
            // Project jobs: pool all slots across parent + child rows
            let totalAllocated = 0;
            const slots = [];
            for (const { row: r, sheetRow } of jobRows) {
              for (let s = 0; s < slotColDefs.length; s++) {
                const { d, a, dt, id } = slotColDefs[s];
                const descr = String(r[d] || '').trim();
                const amt = r[a] !== undefined ? r[a] : '';
                const date = r[dt] || '';
                const appId = String(r[id] || '').trim();
                if (!descr && !appId && !amt) {
                  slots.push({ label: `Row ${sheetRow} ExpSlot${s + 1}`, empty: true, isAutoPlaceholder: false, isManualPlaceholder: false, date, sheetRow, slotNum: s + 1 });
                  continue;
                }
                const amtNum = parseFloat(String(amt).replace(/[£$€,]/g, '')) || 0;
                const isAutoPlaceholder = isAutoExpensePlaceholderId_(appId) || (!appId && /^placeholder/i.test(descr));
                const isManualPlaceholder = !appId && !isAutoPlaceholder && amtNum > 0;
                const isAllocated = !!(appId && !isAutoPlaceholder && !isPlaceholderExpense(appId));
                if (isAllocated) totalAllocated += amtNum;
                slots.push({ label: `Row ${sheetRow} ExpSlot${s + 1}`, descr, amt, amtNum, date, appId, isAllocated, isAutoPlaceholder, isManualPlaceholder, empty: false, sheetRow, slotNum: s + 1 });
              }
            }
            const remainingBudget = budget - totalAllocated;
            // Universal gate: exclude jobs whose direct costs are already fully received
            if (remainingBudget > 0.01) {
              candidateJobs.push({
                parentRow: parentIdx + 1, parentClient, parentJob,
                projectCode: row[2] || '',
                revenue: row[32] !== undefined ? row[32] : '',
                projType, isRetainer: false,
                startDate: row[37] || '', endDate: row[38] || '',
                budget, totalBudget: budget,
                totalAllocated, remaining: remainingBudget,
                slots,
              });
            }
          }
        } else { ci++; }
      }

      console.log(`  ✓ Found ${candidateJobs.length} jobs with unreceived DirectCostBudget > £0`);

      // ── TIER 1: Single job with £5 tolerance manual placeholder match - skip Claude ──
      // If exactly one candidate job has a manual placeholder slot whose amount matches
      // within £5 (and supplier description overlaps), generate the option directly.
      const expAmtTolFn = (slotAmt) => Math.abs(Math.round((slotAmt || 0) * 100) - Math.round(expenseAmount * 100)) <= 500;
      const exactMatches = allowJobOptions
        ? candidateJobs.flatMap(job =>
          job.slots.filter(s => {
            if (s.empty || s.isAllocated || !expAmtTolFn(s.amtNum)) return false;
            if (s.isManualPlaceholder && s.descr && !/^placeholder/i.test(s.descr)) {
              const d1 = String(expenseDescription || "").toLowerCase();
              const d2 = String(s.descr || "").toLowerCase();
              return d1.includes(d2) || d2.includes(d1);
            }
            return false;
          }).map(s => ({ job, slot: s }))
        )
        : [];
      if (exactMatches.length === 1) {
        const { job: emJob, slot: emSlot } = exactMatches[0];
        const slotColMap = {
          1: { d: "BX", a: "BY", v: "BZ", dt: "CA", dp: "CB", st: "CC", id: "CD" },
          2: { d: "CE", a: "CF", v: "CG", dt: "CH", dp: "CI", st: "CJ", id: "CK" },
          3: { d: "CL", a: "CM", v: "CN", dt: "CO", dp: "CP", st: "CQ", id: "CR" },
        };
        const row = emSlot.sheetRow;
        const cols = slotColMap[emSlot.slotNum];
        const parentRow = emJob.parentRow || row;
        const expTxnId = alert.summary?.transactionId || alert.summary?.appId || "";
        console.log(`  ✅ Expense Tier 1 - placeholder match (within £5): ${emJob.parentJob} Row ${row} ExpSlot${emSlot.slotNum}`);
        const tier1ExpOption = {
          optionId: 1,
          title: `Allocate to ${emJob.parentJob} (Row ${row}, ExpSlot${emSlot.slotNum}) - placeholder match`,
          matchType: "job",
          jobRow: parentRow,
          targetRowNum: row,
          targetSlotType: "expense",
          targetSlotNum: emSlot.slotNum,
          jobName: emJob.parentJob,
          jobRevenue: emJob.revenue,
          jobDetails: {
            clientName: emJob.parentClient,
            jobName: emJob.parentJob,
            projectCode: emJob.projectCode,
            revenue: emJob.revenue,
            directCosts: emJob.budget || emJob.totalBudget || "£0",
            projectRetainer: emJob.projType,
            startDate: emJob.startDate,
            endDate: emJob.endDate,
            rowNum: parentRow,
          },
          matchAnalysis: {
            matchConfidence: "High",
            placeholderMatch: `YES - Row ${row} ExpSlot${emSlot.slotNum} has placeholder (£${emSlot.amtNum}) matching amount £${expenseAmount}`,
            budgetFit: "YES",
            reasonForChoice: `Placeholder match (£${emSlot.amtNum} vs £${expenseAmount}) with manual placeholder in ${emJob.parentJob}.`,
            discrepancies: "None",
          },
          recommendedActions: [
            `Allocate expense to ${emJob.parentJob} (Row ${row}), ExpSlot${emSlot.slotNum}`,
            `write ${expenseDescription} to ${cols.d}${row}, write ${expenseAmount} to ${cols.a}${row}, write ${vatYesNo} to ${cols.v}${row}, write ${expenseDate} to ${cols.dt}${row}, write 30 to ${cols.dp}${row}, write ${alert.summary?.status || ""} to ${cols.st}${row}${expTxnId ? `, write ${expTxnId} to ${cols.id}${row}` : ""}`,
          ],
        };
        tier1ExpOption.jobRowsData = await fetchJobRowsForDisplay(
          sheets, alert.clientId, "Confirmed", parentRow,
          { type: "expense", rowNum: row, slotNum: emSlot.slotNum },
          sharedData
        );
        const expSummary1 = `Expense ${expenseDescription} £${expenseAmount} - ${alert.clientName}`;
        await ensureAlertMemoryTab(sheets, automationCommanderSheetId);
        const expMemRows1 = await readAlertMemory(sheets, automationCommanderSheetId);
        const expMemRow1 = findMemoryRow(expMemRows1, fingerprintHash);
        if (expMemRow1) {
          await updateAlertMemoryRow(sheets, automationCommanderSheetId, expMemRow1.rowIndex, { ...expMemRow1, alertType: resolvedExpAlertType, cachedOptionsJSON: JSON.stringify([tier1ExpOption]) });
        } else {
          await appendAlertMemoryRow(sheets, automationCommanderSheetId, { fingerprintHash, alertType: resolvedExpAlertType, clientName: alert.clientName || "", alertSummary: expSummary1, cachedOptionsJSON: JSON.stringify([tier1ExpOption]), status: "cached" });
        }
        await syncRefreshedAlertOptionsToRedis_(alert, fingerprintHash, [tier1ExpOption]);
        return res.status(200).json({ success: true, options: [tier1ExpOption], alertId: alert.rowNumber, previousIgnoreReason });
      }

      // ── TIER 2: System-generated options (ambiguous or no exact match) ──────
      // If forceAI flag is set, skip system options and use Claude directly.
      const forceAI = req.body.forceAI === true;
      if (forceAI) {
        console.log("  🤖 forceAI=true - using Claude for expense options");
        // Rebuild expense Claude prompt and call Claude
        const vatAmountRaw2 = parseFloat(String(alert.summary?.vatAmount || "0").replace(/[£$€,]/g, "")) || 0;
        const vatYesNo2 = vatAmountRaw2 > 0 ? "Yes" : "No";
        const expAmount2 = parseFloat(alert.summary?.amount) || 0;
        const expRef2 = alert.summary?.reference || "(unknown)";
        const expDesc2 = alert.summary?.description || "";
        const expDate2 = alert.summary?.date || "";
        const expAcctName2 = alert.summary?.accountName || "";
        const aiExpPrompt = `You are a financial reconciliation assistant. Match this expense to an Outgoings vendor or Confirmed job slot.
Expense: £${expAmount2} | Ref: ${expRef2} | Description: ${expDesc2} | Date: ${expDate2} | Account: ${expAcctName2} | VAT: ${vatYesNo2}
Client: ${alert.clientName}
Return a JSON array of options with fields: optionId, title, matchType (job|category|info), jobRow, jobName, matchAnalysis, outgoingsData (for category matches), recommendedActions.`;
        const aiMsg2 = await anthropic.messages.create({ model: "claude-sonnet-4-6", max_tokens: 3000, messages: [{ role: "user", content: aiExpPrompt }] });
        await logClaudeUsage_(sheets, automationCommanderSheetId, alert.clientName || "", "expense", aiMsg2.usage?.input_tokens || 0, aiMsg2.usage?.output_tokens || 0).catch(() => { });
        let aiExpOptions = [];
        try {
          const raw2 = aiMsg2.content[0].type === "text" ? aiMsg2.content[0].text : "";
          const clean2 = raw2.replace(/```json/g, "").replace(/```/g, "").trim();
          const arr2 = clean2.slice(clean2.indexOf("["), clean2.lastIndexOf("]") + 1);
          aiExpOptions = JSON.parse(arr2);
          if (!Array.isArray(aiExpOptions)) aiExpOptions = [aiExpOptions];
        } catch (e) { aiExpOptions = [{ optionId: 1, title: "AI response could not be parsed", matchType: "info", recommendedActions: [] }]; }
        const aiExpSummary = alert.summary?.summary || `Expense ${expRef2} £${expAmount2}`;
        if (memoryRow) { await updateAlertMemoryRow(sheets, automationCommanderSheetId, memoryRow.rowIndex, { ...memoryRow, cachedOptionsJSON: JSON.stringify(aiExpOptions) }); }
        else { await appendAlertMemoryRow(sheets, automationCommanderSheetId, { fingerprintHash, alertType: "expense", clientName: alert.clientName || "", alertSummary: aiExpSummary, cachedOptionsJSON: JSON.stringify(aiExpOptions), status: "cached" }); }
        return res.status(200).json({ success: true, options: aiExpOptions, alertId: alert.rowNumber, previousIgnoreReason });
      }
      // Noise-word stripping for fuzzy matching
      const EXP_NOISE = new Set(["ltd", "limited", "plc", "inc", "llc", "llp", "the", "and", "&",
        "group", "co", "corp", "corporation", "holdings", "international", "uk", "us",
        "solutions", "services", "consulting", "consultancy"]);
      const normExpWords = s => String(s || "").toLowerCase()
        .replace(/['"\-.,()]/g, " ").replace(/\s+/g, " ").trim()
        .split(" ").filter(w => w.length > 1 && !EXP_NOISE.has(w));

      const expDescWords = normExpWords(expenseDescription || expenseRef);

      // Build job matches first (prioritised), then vendor matches, new vendor, fallback
      const jobSysOptions = [];
      const vendorSysOptions = [];

      // ── Option type A: Match to existing Outgoings vendor ────────────────
      // Fuzzy word overlap between expense description and vendor name
      const slotColMapExp = {
        1: { d: "BX", a: "BY", v: "BZ", dt: "CA", dp: "CB", st: "CC", id: "CD" },
        2: { d: "CE", a: "CF", v: "CG", dt: "CH", dp: "CI", st: "CJ", id: "CK" },
        3: { d: "CL", a: "CM", v: "CN", dt: "CO", dp: "CP", st: "CQ", id: "CR" },
      };
      const outgoingsResp2 = await sheets.spreadsheets.values.get({
        spreadsheetId: alert.clientId,
        range: "Outgoings!A1:F112",
      });
      const ogRows2 = outgoingsResp2.data.values || [];
      const vendorMatches = [];
      let lastVendorRow2 = 12;
      for (let i = 12; i <= Math.min(ogRows2.length - 1, 109); i++) {
        const vName = String(ogRows2[i]?.[0] || "").trim();
        const vVAT = String(ogRows2[i]?.[1] || "").trim();
        if (!vName) continue;
        lastVendorRow2 = i;
        const vWords = normExpWords(vName);
        const overlap = expDescWords.some(w => vWords.includes(w)) || vWords.some(w => expDescWords.includes(w));
        if (overlap) vendorMatches.push({ sheetRow: i + 1, vendorName: vName, chargesVAT: vVAT });
      }
      const nextBlankOGRow2 = lastVendorRow2 < 109 ? lastVendorRow2 + 2 : null;
      console.log(`  Outgoings vendor matches: ${vendorMatches.length}`);

      for (const vm of vendorMatches.slice(0, 2)) {
        // Find the best available expense slot for this vendor across candidateJobs
        // For outgoings match, we use outgoingsData block - no slot write needed
        vendorSysOptions.push({
          optionId: vendorSysOptions.length + 1,
          title: `Assign to Outgoings vendor "${vm.vendorName}" (Row ${vm.sheetRow})`,
          matchType: "category",
          jobRow: vm.sheetRow,
          jobName: vm.vendorName,
          matchingDetails: {
            unmatchedJobSummary: {
              clientName: alert.clientName,
              jobName: expenseDescription || expenseRef,
              revenue: String(expenseAmount),
              startDate: expenseDate,
            },
          },
          matchAnalysis: {
            matchConfidence: "Medium",
            placeholderMatch: "N/A - Outgoings vendor assignment",
            budgetFit: "YES",
            reasonForChoice: `Vendor name "${vm.vendorName}" matches expense description word(s). VAT: ${vm.chargesVAT}.`,
            discrepancies: "None",
          },
          outgoingsData: {
            categoryName: vm.vendorName,
            expenseMonth: (() => {
              const ym = parseYearMonth(expenseDate);
              return ym ? `${ym.year}-${String(ym.month).padStart(2, "0")}` : (expenseDate ? expenseDate.slice(3) : "");
            })(),
            transactionId: alert.summary?.transactionId || "",
            amount: expenseAmount,
            description: expenseDescription || expenseRef,
            status: alert.summary?.status || "",
            recDate: expenseDate,
            payDate: "",
            vatCharged: vatYesNo,
          },
          recommendedActions: [`Assign expense to Outgoings vendor "${vm.vendorName}" (row ${vm.sheetRow})`],
        });
      }

      // ── Option type B: Match to Confirmed job (by description word overlap) ─
      const jobDescMatches = [];
      // Format is typically "Vendor name (outline of expense, may include end client name)".
      // Extract the bracketed portion to check for a client-name match - vendor name alone
      // (before the bracket) is not a reliable client signal.
      const expBracketMatch = (expenseDescription || "").match(/\(([^)]*)\)/);
      const expBracketWords = expBracketMatch ? normExpWords(expBracketMatch[1]) : [];

      // Date tolerance: ±expenseMonthsTolerance months from expense date -
      // added 20 Aug 2026, prompted by Paul after the invoice-side date
      // fix. expenseMonthsTolerance was already a configured tolerance
      // value (default 1 month) but was never actually used in this
      // matching logic at all - nothing here previously compared dates.
      // Confirmed with Paul that empty expense placeholder slots DO
      // carry a real expected date the same way invoice placeholders
      // do, which is what makes this comparison meaningful (the empty-
      // slot date was also being silently dropped before this same
      // change - see candidateJobs construction above). Reuses the
      // same parseSheetOrJsDate_/monthsWithinTolerance_ helpers as the
      // invoice side, not a second, separate definition.
      const expMonthsTol = Number(tolerances.expenseMonthsTolerance) || 1;
      const expDateParsed = parseSheetOrJsDate_(expenseDate);
      const dateWithinToleranceExp = (slotDateStr, jobStartStr, jobEndStr, isAutoBuffer = false) => {
        if (!expDateParsed) return null;
        if (slotDateStr) {
          const slotDate = parseSheetOrJsDate_(slotDateStr);
          if (slotDate && monthsWithinTolerance_(expDateParsed, slotDate, expMonthsTol)) return true;
        }
        if (isAutoBuffer && (jobStartStr || jobEndStr)) {
          const sDate = parseSheetOrJsDate_(jobStartStr);
          const eDate = parseSheetOrJsDate_(jobEndStr);
          if (sDate || eDate) {
            const targetM = expDateParsed.getFullYear() * 12 + expDateParsed.getMonth();
            const startM = sDate ? (sDate.getFullYear() * 12 + sDate.getMonth() - expMonthsTol) : targetM;
            const endM = eDate ? (eDate.getFullYear() * 12 + eDate.getMonth() + expMonthsTol) : targetM;
            if (targetM >= Math.min(startM, endM) && targetM <= Math.max(startM, endM)) return true;
          }
        }
        if (!slotDateStr) return null;
        return false;
      };

      for (const job of candidateJobs) {
        const jobWords = normExpWords(job.parentJob);
        const clientWords = normExpWords(job.parentClient);
        const jobOverlap = expDescWords.some(w => jobWords.includes(w));
        // Client match: bracketed text or description overlaps with the job's client name
        const clientOverlap = (expBracketWords.length > 0 &&
          (expBracketWords.some(w => clientWords.includes(w)) || clientWords.some(w => expBracketWords.includes(w)))) ||
          (clientWords.length > 0 && expDescWords.some(w => clientWords.includes(w)));
        // Also check if any manual placeholder on the job has a supplier description matching the expense
        const manualSupplierSlot = job.slots.find(s =>
          s.isManualPlaceholder && s.descr && normExpWords(s.descr).some(w => expDescWords.includes(w))
        );
        if (!jobOverlap && !clientOverlap && !manualSupplierSlot) continue;

        // Select best available slot using strict priority order:
        // 1. Manual placeholder matching within £5
        // 2. Automatic placeholder (PLACE-EXP-...) buffer
        // 3. Any remaining Manual placeholder outside £5
        // 4. Completely Empty slot
        const availSlot =
          job.slots.find(s => s.isManualPlaceholder && expAmtTolFn(s.amtNum)) ||
          job.slots.find(s => s.isAutoPlaceholder) ||
          job.slots.find(s => s.isManualPlaceholder) ||
          job.slots.find(s => s.empty) ||
          job.slots.find(s => !s.isAllocated);
        if (!availSlot) continue;
        const cols = slotColMapExp[availSlot.slotNum];
        const row = availSlot.sheetRow;
        // Total allocated (real only) + this expense
        const realAllocated = job.slots.filter(s => !s.empty && s.isAllocated).reduce((sum, s) => sum + s.amtNum, 0);
        const newTotal = realAllocated + expenseAmount;
        const budgetNum = parseFloat(String(job.totalBudget || "0").replace(/[£$€,]/g, "")) || 0;
        const budgetFit = budgetNum > 0 ? (newTotal <= budgetNum ? "YES" : `OVER by £${(newTotal - budgetNum).toFixed(2)}`) : "UNKNOWN";
        const budgetFits = budgetNum === 0 || newTotal <= budgetNum; // no known budget = don't penalise
        // Exact client match: bracketed text exactly equals the job's client name
        const bracketText = expBracketMatch ? expBracketMatch[1].trim().toLowerCase() : "";
        const isExactClient = !!bracketText && bracketText === String(job.parentClient || "").trim().toLowerCase();
        const dateMatch = dateWithinToleranceExp(availSlot.date, job.startDate, job.endDate, availSlot.isAutoPlaceholder);
        const isAmtMatch = !availSlot.empty && expAmtTolFn(availSlot.amtNum);
        jobDescMatches.push({ job, availSlot, cols, row, realAllocated, newTotal, budgetFit, budgetFits, isExactClient, clientOverlap, dateMatch, isAmtMatch });
      }
      console.log(`  Confirmed job description matches: ${jobDescMatches.length}`);

      // Rank: budget fit → exact client match → partial client overlap → most recent job first
      const parseRankDateExp = (d) => {
        if (!d) return null;
        const MONTHS_MAP = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
        const m = String(d).match(/^(\d{1,2})-([A-Za-z]{3})-(\d{2,4})$/);
        if (!m) return null;
        const mIdx = MONTHS_MAP[m[2].toLowerCase()];
        if (mIdx === undefined) return null;
        const yr = m[3].length === 2 ? 2000 + parseInt(m[3]) : parseInt(m[3]);
        return new Date(yr, mIdx, parseInt(m[1])).getTime();
      };
      jobDescMatches.sort((a, b) => {
        if (a.budgetFits !== b.budgetFits) return a.budgetFits ? -1 : 1;
        if (a.isExactClient !== b.isExactClient) return a.isExactClient ? -1 : 1;
        // clientOverlap (bracketed end-client text overlapping the job's
        // client name) was already computed per candidate above but
        // never actually used here - added 20 Aug 2026, prompted by
        // Paul asking whether partial client matches are considered on
        // the invoice side. This was sitting right there, unused.
        if (a.clientOverlap !== b.clientOverlap) return a.clientOverlap ? -1 : 1;
        // Expense date within tolerance of the slot's expected date -
        // added 20 Aug 2026, mirroring the same fix and priority
        // position on the invoice side (a direct match signal, ranked
        // above the much weaker/indirect job-recency tie-breaker below).
        const aDateMatch = a.dateMatch === true;
        const bDateMatch = b.dateMatch === true;
        if (aDateMatch !== bDateMatch) return aDateMatch ? -1 : 1;
        const da = parseRankDateExp(a.job.startDate);
        const db = parseRankDateExp(b.job.startDate);
        if (da === null && db === null) return 0;
        if (da === null) return 1;
        if (db === null) return -1;
        return db - da;
      });

      for (const jm of jobDescMatches.slice(0, 2)) {
        const { job, availSlot, cols, row, realAllocated, newTotal, budgetFit, dateMatch } = jm;
        const jobClientLabel = job.parentClient ? `${job.parentClient} - ${job.parentJob}` : job.parentJob;
        const parentRow = job.parentRow || row;
        jobSysOptions.push({
          optionId: jobSysOptions.length + 1,
          title: `Allocate to ${jobClientLabel} - job name match`,
          matchType: "job",
          jobRow: parentRow,
          jobName: job.parentJob,
          jobRevenue: job.revenue,
          targetRowNum: row,
          targetSlotType: "expense",
          targetSlotNum: availSlot.slotNum,
          jobDetails: {
            clientName: job.parentClient,
            jobName: job.parentJob,
            projectCode: job.projectCode,
            revenue: String(job.revenue || ""),
            directCosts: job.budget || job.totalBudget || "£0",
            projectRetainer: job.projType,
            startDate: job.startDate,
            endDate: job.endDate,
            rowNum: parentRow,
          },
          matchingDetails: {
            // Same bug as the invoice side (fixed 20 Aug 2026, confirmed
            // during Paul's review of expense-matching for parity) -
            // unmatchedJobSummary must hold the JOB's own true
            // revenue/start date for row-verification to work (it
            // compares this against what's actually in the sheet
            // before writing), not the expense's own amount/date. This
            // previously used expenseAmount/expenseDate here, which
            // structurally can never match the job row's actual
            // revenue/start date, silently blocking every write through
            // this path. job.revenue/job.startDate are the job's real
            // values (already correctly used below in matchedJobDetails,
            // which row-verification never reads).
            unmatchedJobSummary: {
              clientName: job.parentClient,
              jobName: job.parentJob,
              revenue: String(job.revenue || ""),
              startDate: job.startDate || "",
            },
            matchedJobDetails: {
              clientName: job.parentClient,
              jobName: job.parentJob,
              projectCode: job.projectCode,
              revenue: String(job.revenue || ""),
              startDate: job.startDate,
              endDate: job.endDate,
            },
          },
          matchAnalysis: {
            // Upgraded to High when the expense date falls within
            // tolerance of the slot's expected date - added 20 Aug
            // 2026, mirroring the invoice side's confidence logic
            // exactly (previously hardcoded "Medium" regardless of date
            // proximity, since no date comparison existed at all).
            matchConfidence: dateMatch ? "High" : "Medium",
            placeholderMatch: availSlot.empty ? `YES - Row ${row} ExpSlot${availSlot.slotNum} is empty` : `PARTIAL - unallocated slot available`,
            budgetFit,
            dateRangeMatch: dateMatch === null ? "UNKNOWN" : (dateMatch ? "YES" : "PARTIAL - outside date tolerance"),
            reasonForChoice: `Job name "${job.parentJob}" matches expense description word(s). Currently allocated: £${realAllocated.toFixed(2)}, this expense adds £${expenseAmount.toFixed(2)} → new total £${newTotal.toFixed(2)} vs budget £${job.totalBudget}.`,
            discrepancies: budgetFit.startsWith("OVER") ? `Budget would be exceeded by £${(newTotal - (parseFloat(String(job.totalBudget || "0").replace(/[£$€,]/g, "")) || 0)).toFixed(2)}` : "None",
          },
          recommendedActions: [
            `Allocate expense to "${job.parentJob}" (Row ${row}), ExpSlot${availSlot.slotNum}`,
            `write ${expenseDescription || expenseRef} to ${cols.d}${row}, write ${expenseAmount} to ${cols.a}${row}, write ${vatYesNo} to ${cols.v}${row}, write ${expenseDate} to ${cols.dt}${row}, write 30 to ${cols.dp}${row}, write ${alert.summary?.status || ""} to ${cols.st}${row}${(alert.summary?.transactionId || alert.summary?.appId) ? `, write ${alert.summary?.transactionId || alert.summary?.appId} to ${cols.id}${row}` : ""}`,
          ],
        });
      }

      // ── Option type C: Create new Outgoings vendor ───────────────────────
      // Parse actual vendor name from expenseDescription (strip parenthetical notes like "(Design work)")
      // Falling back to expenseRef if description is absent. Never use expenseAccountName (GL category like "321 - Subcontractors").
      let extractedVendor = "";
      if (expenseDescription) {
        const parenIdx = expenseDescription.search(/[\(\[]/);
        if (parenIdx > 0) {
          extractedVendor = expenseDescription.slice(0, parenIdx).trim();
        } else {
          extractedVendor = expenseDescription.trim();
        }
      }
      if (!extractedVendor && expenseRef && expenseRef !== "(unknown)") {
        const refParenIdx = expenseRef.search(/[\(\[]/);
        if (refParenIdx > 0) {
          extractedVendor = expenseRef.slice(0, refParenIdx).trim();
        } else {
          extractedVendor = expenseRef.trim();
        }
      }
      const guessedVendorName = (extractedVendor || "Unknown vendor").trim();
      if (nextBlankOGRow2) {
        vendorSysOptions.push({
          optionId: vendorSysOptions.length + 1,
          title: `Create new Outgoings vendor "${guessedVendorName}" at row ${nextBlankOGRow2}`,
          matchType: "category",
          jobRow: nextBlankOGRow2,
          jobName: guessedVendorName,
          matchingDetails: {
            unmatchedJobSummary: {
              clientName: alert.clientName,
              jobName: expenseDescription || expenseRef,
              revenue: String(expenseAmount),
              startDate: expenseDate,
            },
          },
          matchAnalysis: {
            matchConfidence: "Low",
            placeholderMatch: "N/A - new vendor row",
            budgetFit: "YES",
            reasonForChoice: `No existing Outgoings vendor matched this expense. A new vendor row will be created at row ${nextBlankOGRow2} using the expense description as the vendor name. Review the vendor name before accepting.`,
            discrepancies: "New vendor - confirm name and VAT setting are correct",
          },
          outgoingsData: {
            categoryName: guessedVendorName,
            expenseMonth: (() => {
              const ym = parseYearMonth(expenseDate);
              return ym ? `${ym.year}-${String(ym.month).padStart(2, "0")}` : (expenseDate ? expenseDate.slice(3) : "");
            })(),
            transactionId: alert.summary?.transactionId || "",
            amount: expenseAmount,
            description: expenseDescription || expenseRef,
            status: alert.summary?.status || "",
            recDate: expenseDate,
            payDate: "",
            vatCharged: vatYesNo,
          },
          recommendedActions: [
            `Create new Outgoings vendor "${guessedVendorName}" at row ${nextBlankOGRow2} (cols A:D)`,
            `Assign this expense to the new vendor row`,
          ],
          isNewVendor: true,
          newVendorRow: nextBlankOGRow2,
          newVendorName: guessedVendorName,
        });
      }

      // ── Option type D: Manual investigation fallback removed: covered by Ignore button

      // Assemble: job matches first (1-2), vendor matches (1-2), new vendor, capped at up to 4 options
      const filteredJobSysOptions = allowJobOptions ? jobSysOptions : [];
      const filteredVendorSysOptions = allowVendorOptions ? vendorSysOptions : [];
      const sysOptions = [...filteredJobSysOptions, ...filteredVendorSysOptions].slice(0, 4);

      // If no Confirmed job matches were found for this expense, scan Pipeline jobs for informational matches
      let pipelineInfoExpOptions = [];
      if (allowJobOptions && filteredJobSysOptions.length === 0) {
        try {
          let pipelineData = [];
          if (sharedData && Array.isArray(sharedData.pipelineData)) {
            pipelineData = sharedData.pipelineData;
          } else if (alert.clientId) {
            const pipeResp = await withRetry(() => sheets.spreadsheets.values.get({
              spreadsheetId: alert.clientId,
              range: "Pipeline!A1:DD5000",
            }));
            pipelineData = pipeResp.data.values || [];
          }
          if (pipelineData.length > 0) {
            pipelineInfoExpOptions = findPipelineExpenseInfoMatches_({
              pipelineData,
              expenseDescription,
              expenseRef,
              expenseAmount,
              expDateParsed,
              expAmtTolFn,
              dateWithinToleranceExp,
              normExpWords,
              expDescWords,
              expBracketMatch,
              expBracketWords,
            });
          }
        } catch (pipeExpErr) {
          console.log(`  ⚠️ Pipeline informational check (expense) failed (non-fatal): ${pipeExpErr.message}`);
        }
      }

      // Renumber optionIds
      const options = [...sysOptions, ...pipelineInfoExpOptions].map((o, i) => ({ ...o, optionId: i + 1 }));
      console.log(`  ✅ System-generated ${options.length} expense options (${pipelineInfoExpOptions.length} pipeline info)`);

      // Attach jobRowsData for spreadsheet-style display - for job matches and informational pipeline matches
      // (Outgoings vendor/category matches don't have a Confirmed/Pipeline job row to show)
      const expJobRowCache = new Map();
      for (const opt of options) {
        if ((opt.matchType !== "job" && opt.matchType !== "pipeline_info") || !opt.jobRow) continue;
        const optTab = opt.tabName || opt.jobDetails?.tabName || (opt.matchType === "pipeline_info" ? "Pipeline" : "Confirmed");
        const highlightSlot = (opt.targetSlotType && opt.targetSlotNum)
          ? { type: opt.targetSlotType, rowNum: opt.targetRowNum || opt.jobRow, slotNum: opt.targetSlotNum }
          : null;
        const cacheKey = `${optTab}-${opt.jobRow}-${highlightSlot?.rowNum ?? "same"}-${highlightSlot?.slotNum ?? "none"}`;
        if (!expJobRowCache.has(cacheKey)) {
          expJobRowCache.set(cacheKey, await fetchJobRowsForDisplay(sheets, alert.clientId, optTab, opt.jobRow, highlightSlot, sharedData));
        }
        opt.jobRowsData = expJobRowCache.get(cacheKey);
      }

      // Cache in AlertMemory
      const alertSummary = alert.summary?.summary || `Expense ${alert.summary?.reference || ""} £${alert.summary?.amount || ""}`;
      const expPipelineChecked = Boolean(allowJobOptions);
      if (memoryRow) {
        const updatedExpSnapshot = expPipelineChecked ? withPipelineCheckedSnapshot_(memoryRow.dataSnapshot) : memoryRow.dataSnapshot;
        await updateAlertMemoryRow(sheets, automationCommanderSheetId, memoryRow.rowIndex, {
          ...memoryRow,
          alertType: resolvedExpAlertType,
          cachedOptionsJSON: JSON.stringify(options),
          dataSnapshot: updatedExpSnapshot,
        });
      } else {
        await appendAlertMemoryRow(sheets, automationCommanderSheetId, {
          fingerprintHash,
          alertType: resolvedExpAlertType,
          clientName: alert.clientName || "",
          alertSummary,
          cachedOptionsJSON: JSON.stringify(options),
          dataSnapshot: expPipelineChecked ? withPipelineCheckedSnapshot_(JSON.stringify(alert)) : JSON.stringify(alert),
          status: "cached",
        });
      }
      await syncRefreshedAlertOptionsToRedis_(alert, fingerprintHash, options, expPipelineChecked);
      console.log(`  💾 Options cached in AlertMemory`);

      return res.status(200).json({
        success: true,
        options,
        alertId: alert.rowNumber,
        pipelineChecked: expPipelineChecked,
        previousIgnoreReason
      });
    }

    // Handle CRM alerts        // Handle CRM alerts
    if (alert.type === "crm" || alert.sheetName === "CRMComp") {
      console.log(`  📊 Analyzing CRM alert...`);

      const alertType = alert.alertType || alert.flagType || "";

      // App discrepancy: job exists in sheet (Confirmed/Pipeline) but not in CRM.
      // The only valid actions are: ignore the discrepancy, or delete the job from the sheet.
      // We never suggest creating a job - Claude is not needed here.
      if (alertType === "crmConfAppDiscr" || alertType === "crmPipeAppDiscr") {
        const tabName = alertType === "crmPipeAppDiscr" ? "Pipeline" : "Confirmed";
        const src = alert.data?.sheetData || [];
        // sheetData: EF=client[0], EG=job[1], EH=code[2], EI=revenue[3], EJ=dirCosts[4], EK=start[5], EL=end[6], EM=likelihood[7]
        let client = String(src[0] || "").trim();
        const jobName = src[1] || "";
        const projectCode = src[2] || "";
        const revenue = src[3] || "";
        const dirCosts = src[4] || "";
        const startDate = src[5] || "";
        const endDate = src[6] || "";
        const likelihood = src[7] || "";
        let jobDesc = [client, jobName, projectCode].filter(Boolean).join(" - ");

        let options = [];
        let jobRow = null;      // declared here so both branches can set it and the DD read below can use it
        let copiedToConf = "";

        if (alert.subType === "field_mismatch") {
          // Job exists in both sheet and CRM but fields differ
          // crmData: EU=code[0], EV=client[1], EW=job[2], EX=revenue[3], EY=dirCosts[4], EZ=start[5], FA=end[6], FB=likelihood[7]
          const crmSrc = alert.data?.crmData || [];
          const crmCode = crmSrc[0] || "";
          const crmClient = crmSrc[1] || "";
          const crmJob = crmSrc[2] || "";
          const crmRevenue = crmSrc[3] || "";
          const crmDirCosts = crmSrc[4] || "";
          const crmStart = crmSrc[5] || "";
          const crmEnd = crmSrc[6] || "";
          const crmLikely = crmSrc[7] || "";

          // Look up job row in tab for precise cell writes
          let tabRows = [];
          if (sharedData && tabName === "Confirmed" && sharedData.confirmedDataWide) {
            tabRows = sharedData.confirmedDataWide;
          } else if (sharedData && tabName === "Pipeline" && sharedData.pipelineData) {
            tabRows = sharedData.pipelineData;
          } else {
            const tabResp = await sheets.spreadsheets.values.get({
              spreadsheetId: alert.clientId,
              range: `${tabName}!A1:AM5000`,
            });
            tabRows = tabResp.data.values || [];
          }
          const codeToFindRaw = (projectCode || crmCode).trim().toLowerCase();
          const codeToFind = ["-", "n/a", "none"].includes(codeToFindRaw) ? "" : codeToFindRaw;
          const clientToFind = (client || crmClient).trim().toLowerCase();
          const jobToFind = (jobName || crmJob).trim().toLowerCase();
          if (codeToFind) {
            for (let tr = 1; tr < tabRows.length; tr++) {
              const rCode = String(tabRows[tr]?.[2] || "").trim().toLowerCase();
              if (rCode === codeToFind) { jobRow = tr + 1; break; }
            }
          }
          if (!jobRow && (clientToFind || jobToFind)) {
            for (let tr = 1; tr < tabRows.length; tr++) {
              const r = tabRows[tr] || [];
              const rClient = String(r[0] || "").trim().toLowerCase();
              const rJob = String(r[1] || "").trim().toLowerCase();
              if (jobToFind && rJob === jobToFind && (rClient === clientToFind || !rClient)) {
                jobRow = tr + 1;
                break;
              }
            }
          }

          const mismatchFields = alert.mismatchFields || [];
          const isJobCostingTab = isJobCostingStyle({ headers: tabRows[0] || [] });
          const APP_FIELD_CONFIG = isJobCostingTab
            ? [
              { name: "Client name", sheet: client, crm: crmClient, col: "A", writable: true },
              { name: "Job name", sheet: jobName, crm: crmJob, col: "B", writable: true },
              { name: "Revenue", sheet: revenue, crm: crmRevenue, col: "I", writable: true },
              { name: "Direct costs", sheet: dirCosts, crm: crmDirCosts, col: "AH", writable: false },
              { name: "Start date", sheet: startDate, crm: crmStart, col: "F", writable: true },
              { name: "End date", sheet: endDate, crm: crmEnd, col: "G", writable: true },
              { name: "% Likelihood", sheet: likelihood, crm: crmLikely, col: "AN", writable: tabName === "Pipeline" },
            ]
            : [
              { name: "Client name", sheet: client, crm: crmClient, col: "A", writable: true },
              { name: "Job name", sheet: jobName, crm: crmJob, col: "B", writable: true },
              { name: "Revenue", sheet: revenue, crm: crmRevenue, col: "AG", writable: true },
              { name: "Direct costs", sheet: dirCosts, crm: crmDirCosts, col: "AH", writable: true },
              { name: "Start date", sheet: startDate, crm: crmStart, col: "AL", writable: true },
              { name: "End date", sheet: endDate, crm: crmEnd, col: "AM", writable: true },
              { name: "% Likelihood", sheet: likelihood, crm: crmLikely, col: "AN", writable: tabName === "Pipeline" },
            ];

          if (jobRow) {
            // Collect child rows to safely batch structural updates (Client/Job names)
            const jobRowsToUpdate = [jobRow];
            for (let i = jobRow; i < tabRows.length; i++) {
              const r = tabRows[i] || [];
              const rClient = String(r[0] || "").trim().toLowerCase();
              const rJob = String(r[1] || "").trim().toLowerCase();
              if (rClient === clientToFind && rJob === jobToFind && !String(r[32] || "").trim() && !String(r[37] || "").trim()) {
                jobRowsToUpdate.push(i + 1);
              } else {
                break;
              }
            }

            const actions = [];
            const explanations = [];

            for (const fc of APP_FIELD_CONFIG) {
              if (!mismatchFields.includes(fc.name)) continue;
              if (fc.writable) {
                explanations.push(`${fc.name} (${tabName}: "${fc.sheet}" → CRM: "${fc.crm}")`);
                if (fc.name === "Client name" || fc.name === "Job name") {
                  jobRowsToUpdate.forEach(r => actions.push(`Write "${fc.crm}" to ${fc.col}${r}`));
                } else {
                  actions.push(`Write "${fc.crm}" to ${fc.col}${jobRow}`);
                }
              }
            }

            if (actions.length > 0) {
              let titleStr = "";
              let btnText = "";
              if (explanations.length === 1) {
                const singleField = mismatchFields[0] || "field";
                const fc = APP_FIELD_CONFIG.find(f => f.name === singleField);
                titleStr = `Update ${singleField.toLowerCase()} in Pulse to "${fc?.crm || ''}"`;
                btnText = `Update ${singleField.toLowerCase()} in Pulse`;
              } else {
                titleStr = `Update all ${explanations.length} mismatched fields in Pulse to match CRM`;
                btnText = `Update fields in Pulse`;
              }

              const summaryClient = client || crmClient || String(tabRows[jobRow - 1]?.[0] || "").trim() || "(No client)";
              options.push({
                optionId: 1,
                title: titleStr,
                actionButtonText: btnText,
                matchType: "existing_job",
                jobRow,
                jobName: jobName || crmJob,
                explanation: `Update ${tabName} to match CRM data: ${explanations.join("; ")}`,
                matchingDetails: {
                  unmatchedJobSummary: { clientName: summaryClient, jobName: jobName || crmJob, projectCode: projectCode || crmCode },
                },
                matchAnalysis: {
                  matchConfidence: "High",
                  reasonForChoice: `Mismatched fields: ${explanations.join("; ")}. Updating ${tabName} to match CRM data.`,
                  discrepancies: `Mismatch fields: ${mismatchFields.join(", ")}`,
                },
                recommendedActions: [
                  `Update all writable mismatched fields in ${tabName} tab to match CRM values`,
                  ...actions
                ],
              });
            }
          }

          // Always add Option 2: Ignore discrepancy
          const ignoreSummaryClient = client || crmClient || (jobRow ? String(tabRows[jobRow - 1]?.[0] || "").trim() : "") || "(No client)";
          options.push({
            optionId: options.length + 1,
            title: `Ignore discrepancy (keep Pulse value)`,
            actionButtonText: `Ignore discrepancy`,
            matchType: "ignore",
            jobRow: jobRow || null,
            jobName: jobName || crmJob,
            matchingDetails: {
              unmatchedJobSummary: { clientName: ignoreSummaryClient, jobName: jobName || crmJob, projectCode: projectCode || crmCode },
            },
            explanation: `Mark this discrepancy as ignored. No changes will be made to either Pulse or CRM.`,
            recommendedActions: [`Mark this field mismatch as ignored - no changes will be made`],
          });

        } else {
          // not_found: job in sheet but not in CRM
          // Search the tab to find the actual Pipeline/Confirmed row number
          let resolvedNotFoundClient = client;
          if (client || jobName || projectCode) {
            try {
              let tabSearchRows = [];
              if (sharedData && tabName === "Confirmed" && sharedData.confirmedDataWide) {
                tabSearchRows = sharedData.confirmedDataWide;
              } else if (sharedData && tabName === "Pipeline" && sharedData.pipelineData) {
                tabSearchRows = sharedData.pipelineData;
              } else {
                const tabSearchResp = await sheets.spreadsheets.values.get({
                  spreadsheetId: alert.clientId,
                  range: `${tabName}!A1:C5000`,
                });
                tabSearchRows = tabSearchResp.data.values || [];
              }
              const codeToFindRaw2 = (projectCode || "").trim().toLowerCase();
              const codeToFind2 = ["-", "n/a", "none"].includes(codeToFindRaw2) ? "" : codeToFindRaw2;
              const clientToFind2 = (src[0] || "").trim().toLowerCase();
              const jobToFind2 = (jobName || "").trim().toLowerCase();
              if (codeToFind2) {
                for (let tr2 = 1; tr2 < tabSearchRows.length; tr2++) {
                  const rCode2 = String(tabSearchRows[tr2]?.[2] || "").trim().toLowerCase();
                  if (rCode2 === codeToFind2) { jobRow = tr2 + 1; break; }
                }
              }
              if (!jobRow && (clientToFind2 || jobToFind2)) {
                for (let tr2 = 1; tr2 < tabSearchRows.length; tr2++) {
                  const r2 = tabSearchRows[tr2] || [];
                  const rClient2 = String(r2[0] || "").trim().toLowerCase();
                  const rJob2 = String(r2[1] || "").trim().toLowerCase();
                  if (jobToFind2 && rJob2 === jobToFind2 && (rClient2 === clientToFind2 || (!clientToFind2 && !rClient2))) {
                    jobRow = tr2 + 1;
                    break;
                  }
                }
              }
              if (!resolvedNotFoundClient && jobRow) {
                resolvedNotFoundClient = String(tabSearchRows[jobRow - 1]?.[0] || "").trim();
              }
            } catch (e) { console.log("  not_found tab search failed:", e.message); }
          }

          const displayClient = resolvedNotFoundClient || "(No client)";
          jobDesc = [displayClient, jobName, projectCode].filter(Boolean).join(" - ");

          options = [
            {
              optionId: 1,
              title: `Ignore discrepancy — "${jobDesc}" is legitimate and intentional`,
              actionButtonText: `Ignore discrepancy`,
              matchType: "ignore",
              jobRow: jobRow || null,
              jobName,
              explanation: `Mark this CRM discrepancy as ignored to prevent it recurring. "${jobDesc}" will remain in the ${tabName} tab with no changes made to CRM.`,
              matchingDetails: { unmatchedJobSummary: { clientName: displayClient, jobName, projectCode, revenue, startDate, endDate, likelihood } },
              recommendedActions: [
                `Verify that "${jobDesc}" is intentionally absent from the CRM`,
                `If confirmed, mark this alert as ignored to prevent it recurring`,
              ],
            },
            {
              optionId: 2,
              title: `Delete "${jobDesc}" from ${tabName} tab`,
              actionButtonText: `Delete job from ${tabName}`,
              matchType: "delete",
              jobRow: jobRow || null,
              ...(alert.jobUuid || alert.meta?.jobUuid ? { jobUuid: alert.jobUuid || alert.meta?.jobUuid } : {}),
              jobName,
              explanation: `Remove "${jobDesc}" and all of its associated rows from the ${tabName} tab. Please verify that no real invoices or expenses are linked before accepting.`,
              matchingDetails: { unmatchedJobSummary: { clientName: displayClient, jobName, projectCode, revenue, startDate, endDate, likelihood } },
              recommendedActions: [
                `Blank all cells for "${jobDesc}" and its child rows in the ${tabName} tab`,
                `All columns ${tabName === "Confirmed" ? "A:G, R, AG:AM, AN, AP:BJ, BX:CR, DD" : "A:G, AG:AM, AN, AP:BH, BX:CR, DD"} will be cleared across the parent row and all child rows`,
                `Verify no invoices or expenses are linked to this job before accepting`,
              ],
            },
          ];
        }

        // For Pipeline tab: fetch Copied to Confirmed? (col DD, index 107) for matched row
        if (tabName === "Pipeline" && jobRow) {
          try {
            const ddResp = await sheets.spreadsheets.values.get({
              spreadsheetId: alert.clientId,
              range: `Pipeline!DD${jobRow}`,
            });
            copiedToConf = String(ddResp.data.values?.[0]?.[0] || "").trim();
          } catch (e) { console.log("  copiedToConf read failed:", e.message); }
        }

        console.log(`  ✅ App discr (${alert.subType || "not_found"}) - ${options.length} options for ${jobDesc}`);

        // Inject Pipeline-specific fields onto options
        if (tabName === "Pipeline" && copiedToConf !== undefined) {
          options = options.map(o => ({ ...o, copiedToConf }));
        }

        // Attach jobRowsData for spreadsheet-style display
        if (jobRow) {
          const notFoundJobRows = await fetchJobRowsForDisplay(sheets, alert.clientId, tabName, jobRow, null, sharedData);
          options = options.map(o => ({ ...o, jobRowsData: notFoundJobRows }));
        }

        // Cache these options
        const crmSummary = `CRM ${alertType} ${jobDesc}`.trim();
        if (memoryRow) {
          await updateAlertMemoryRow(sheets, automationCommanderSheetId, memoryRow.rowIndex, {
            ...memoryRow,
            cachedOptionsJSON: JSON.stringify(options),
          });
        } else {
          await appendAlertMemoryRow(sheets, automationCommanderSheetId, {
            fingerprintHash,
            alertType: "crm",
            clientName: alert.clientName || "",
            alertSummary: crmSummary,
            cachedOptionsJSON: JSON.stringify(options),
            status: "cached",
          });
        }

        return res.status(200).json({ success: true, options, alertId: alert.rowNumber, previousIgnoreReason });
      }

      // ── Field mismatch handler (no Claude needed) ──────────────────────
      // subType === "field_mismatch": job exists in both CRM and sheet,
      // but one or more fields differ. Generate hardcoded options per field.
      if (alert.subType === "field_mismatch") {
        const tabName = alert.alertType === "crmPipeDashDiscr" ? "Pipeline" : "Confirmed";
        const crmArr = alert.data?.crmData || [];
        const shtArr = alert.data?.sheetData || [];

        // CRM layout: [0]=client, [1]=job, [2]=code, [3]=revenue, [4]=dirCosts, [5]=start, [6]=end, [7]=likelihood
        // Sheet layout: [0]=code, [1]=client, [2]=job, [3]=revenue, [4]=dirCosts, [5]=start, [6]=end, [7]=likelihood
        const crmClient = crmArr[0] || "";
        const crmJob = crmArr[1] || "";
        const crmCode = crmArr[2] || "";
        const crmRevenue = crmArr[3] || "";
        const crmDirCosts = crmArr[4] || "";
        const crmStart = crmArr[5] || "";
        const crmEnd = crmArr[6] || "";
        const crmLikely = crmArr[7] || "";

        const shtCode = shtArr[0] || "";
        const shtClient = shtArr[1] || "";
        const shtJob = shtArr[2] || "";
        const shtRevenue = shtArr[3] || "";
        const shtDirCosts = shtArr[4] || "";
        const shtStart = shtArr[5] || "";
        const shtEnd = shtArr[6] || "";
        const shtLikely = shtArr[7] || "";

        // Find the job row in Pipeline/Confirmed by project code (or client+job fallback)
        let tabRows = [];
        if (sharedData && tabName === "Confirmed" && sharedData.confirmedDataWide) {
          tabRows = sharedData.confirmedDataWide;
        } else if (sharedData && tabName === "Pipeline" && sharedData.pipelineData) {
          tabRows = sharedData.pipelineData;
        } else {
          const tabResp = await sheets.spreadsheets.values.get({
            spreadsheetId: alert.clientId,
            range: `${tabName}!A1:BJ5000`,
          });
          tabRows = tabResp.data.values || [];
        }
        let jobRow = null;
        let copiedToConf = "";
        const codeToFindRaw = (shtCode || crmCode).trim().toLowerCase();
        const codeToFind = ["-", "n/a", "none"].includes(codeToFindRaw) ? "" : codeToFindRaw;
        const clientToFind = (shtClient || crmClient).trim().toLowerCase();
        const jobToFind = (shtJob || crmJob).trim().toLowerCase();

        if (codeToFind) {
          for (let tr = 1; tr < tabRows.length; tr++) {
            const r = tabRows[tr] || [];
            const rCode = String(r[2] || "").trim().toLowerCase();
            if (rCode === codeToFind) { jobRow = tr + 1; copiedToConf = String(r[107] || "").trim(); break; }
          }
        }
        if (!jobRow && (clientToFind || jobToFind)) {
          for (let tr = 1; tr < tabRows.length; tr++) {
            const r = tabRows[tr] || [];
            const rClient = String(r[0] || "").trim().toLowerCase();
            const rJob = String(r[1] || "").trim().toLowerCase();
            if (jobToFind && rJob === jobToFind && (rClient === clientToFind || !rClient)) {
              jobRow = tr + 1;
              copiedToConf = String(r[107] || "").trim();
              break;
            }
          }
        }

        const rowRef = jobRow ? ` (${tabName} row ${jobRow})` : "";
        const jobLabel = `${shtClient || crmClient} - ${shtJob || crmJob}${crmCode ? ` (${crmCode})` : ""}`;

        // Consolidated mismatch handler
        const mismatchFields = alert.mismatchFields || [];
        let options = [];

        // Field config: [flagName, crmValue, sheetValue, tabCol, isWritable, note]
        const isJobCostingTab = isJobCostingStyle({ headers: tabRows[0] || [] });
        const FIELD_CONFIG = isJobCostingTab
          ? [
            { name: "Client name", crm: crmClient, sheet: shtClient, col: "A", writable: true },
            { name: "Job name", crm: crmJob, sheet: shtJob, col: "B", writable: true },
            { name: "Revenue", crm: crmRevenue, sheet: shtRevenue, col: "I", writable: true },
            { name: "Direct costs", crm: crmDirCosts, sheet: shtDirCosts, col: "AH", writable: false },
            { name: "Start date", crm: crmStart, sheet: shtStart, col: "F", writable: true },
            { name: "End date", crm: crmEnd, sheet: shtEnd, col: "G", writable: true },
            { name: "% Likelihood", crm: crmLikely, sheet: shtLikely, col: "AN", writable: tabName === "Pipeline" },
          ]
          : [
            { name: "Client name", crm: crmClient, sheet: shtClient, col: "A", writable: true },
            { name: "Job name", crm: crmJob, sheet: shtJob, col: "B", writable: true },
            { name: "Revenue", crm: crmRevenue, sheet: shtRevenue, col: "AG", writable: true },
            { name: "Direct costs", crm: crmDirCosts, sheet: shtDirCosts, col: "AH", writable: true },
            { name: "Start date", crm: crmStart, sheet: shtStart, col: "AL", writable: true },
            { name: "End date", crm: crmEnd, sheet: shtEnd, col: "AM", writable: true },
            { name: "% Likelihood", crm: crmLikely, sheet: shtLikely, col: "AN", writable: tabName === "Pipeline" },
          ];

        if (jobRow) {
          // Collect child rows to safely batch structural updates (Client/Job names)
          const jobRowsToUpdate = [jobRow];
          for (let i = jobRow; i < tabRows.length; i++) { // jobRow is 1-indexed, so tabRows[jobRow] targets the next row down
            const r = tabRows[i] || [];
            const rClient = String(r[0] || "").trim().toLowerCase();
            const rJob = String(r[1] || "").trim().toLowerCase();
            // If it shares the identity but has no revenue/dates/recharged expenses of its own, it's a child row
            if (rClient === clientToFind && rJob === jobToFind && !String(r[32] || "").trim() && !(tabName === "Confirmed" && hasNonZeroMoney_(r[17])) && !String(r[37] || "").trim()) {
              jobRowsToUpdate.push(i + 1);
            } else {
              break;
            }
          }

          const actions = [];
          const explanations = [];
          const unWritable = [];

          for (const fc of FIELD_CONFIG) {
            if (!mismatchFields.includes(fc.name)) continue;
            if (fc.writable) {
              explanations.push(`${fc.name} (${tabName}: "${fc.sheet}" → CRM: "${fc.crm}")`);
              // Structural fields map to every row in the block; scalar fields map only to the parent
              if (fc.name === "Client name" || fc.name === "Job name") {
                jobRowsToUpdate.forEach(r => actions.push(`Write "${fc.crm}" to ${fc.col}${r}`));
              } else {
                actions.push(`Write "${fc.crm}" to ${fc.col}${jobRow}`);
              }
            } else {
              unWritable.push(fc.name);
            }
          }

          if (actions.length > 0) {
            const shtRechargedRaw = tabName === "Confirmed" ? String(tabRows[jobRow - 1]?.[17] || "").trim() : "";
            const shtRechargedVal = parseFloat(shtRechargedRaw.replace(/[£$€,\s]/g, "")) || 0;
            const rechMismatchNote = (tabName === "Confirmed" && shtRechargedVal > 0 && mismatchFields.includes("Revenue"))
              ? ` Note: Confirmed stores pure fee revenue (Col AG) separately from recharged expenses (Col R: ${shtRechargedRaw}).`
              : "";
            let titleStr = "";
            let btnText = "";
            if (explanations.length === 1) {
              const singleField = mismatchFields[0] || "field";
              const fc = FIELD_CONFIG.find(f => f.name === singleField);
              titleStr = `Update ${singleField.toLowerCase()} in Pulse to "${fc?.crm || ''}"`;
              btnText = `Update ${singleField.toLowerCase()} in Pulse`;
            } else {
              titleStr = unWritable.length > 0
                ? `Update writable fields (${explanations.length}) to match CRM`
                : `Update all ${explanations.length} mismatched fields in Pulse to match CRM`;
              btnText = `Update fields in Pulse`;
            }

            options.push({
              optionId: options.length + 1,
              title: titleStr,
              actionButtonText: btnText,
              matchType: "existing_job",
              jobRow,
              jobName: shtJob || crmJob,
              explanation: `Update ${tabName} to match CRM data: ${explanations.join("; ")}.${rechMismatchNote}`,
              matchingDetails: {
                unmatchedJobSummary: { clientName: shtClient || crmClient, jobName: shtJob || crmJob, projectCode: shtCode || crmCode },
              },
              matchAnalysis: {
                matchConfidence: "High",
                reasonForChoice: `Mismatched fields: ${explanations.join("; ")}. Updating ${tabName} to match CRM data.${rechMismatchNote}`,
                discrepancies: `Mismatch fields: ${mismatchFields.join(", ")}`,
              },
              recommendedActions: [
                `Update all writable mismatched fields in ${tabName} tab to match CRM values`,
                ...actions
              ],
            });
          }

          // Catch un-writable fields (e.g., Likelihood mismatch on the Confirmed tab)
          if (unWritable.length > 0 && actions.length === 0) {
            options.push({
              optionId: options.length + 1,
              title: `Update ${mismatchFields.join(", ")} in Pulse`,
              actionButtonText: `Update Pulse`,
              matchType: "existing_job",
              jobName: shtJob || crmJob,
              explanation: `${unWritable.join(", ")} cannot be updated automatically in ${tabName} tab. Review and update manually.`,
              matchAnalysis: {
                matchConfidence: "Medium",
                reasonForChoice: `Mismatched fields (${unWritable.join(", ")}). Updating Pulse to match CRM data.`,
                discrepancies: `Mismatched fields: ${unWritable.join(", ")}`,
              },
              recommendedActions: [
                `Review and update ${unWritable.join(", ")} in ${tabName} tab manually to match CRM`,
              ],
            });
          }
        } else {
          // Fallback if the job row cannot be found
          options.push({
            optionId: options.length + 1,
            title: `Update ${mismatchFields.join(", ")} in Pulse (${shtJob || crmJob})`,
            actionButtonText: `Update Pulse`,
            matchType: "existing_job",
            jobName: shtJob || crmJob,
            explanation: `Job row could not be located automatically in ${tabName} tab. Update ${mismatchFields.join(", ")} to match CRM data.`,
            matchAnalysis: {
              matchConfidence: "Low",
              reasonForChoice: `Mismatch detected in ${mismatchFields.join(", ")}. Locate job in ${tabName} tab and update to match CRM.`,
              discrepancies: `Mismatched fields: ${mismatchFields.join(", ")}`,
            },
            recommendedActions: [
              `Locate job in ${tabName} tab and update ${mismatchFields.join(", ")} to match CRM`,
            ],
          });
        }

        // Always add an ignore option as option 2
        options.push({
          optionId: options.length + 1,
          title: `Ignore discrepancy (keep Pulse value)`,
          actionButtonText: `Ignore discrepancy`,
          matchType: "ignore",
          jobRow: jobRow || alert.rowNumber,
          jobName: shtJob || crmJob,
          explanation: `Mark this discrepancy as ignored. No changes will be made to either Pulse or CRM.`,
          matchingDetails: {
            unmatchedJobSummary: { clientName: shtClient || crmClient, jobName: shtJob || crmJob, projectCode: shtCode || crmCode },
          },
          recommendedActions: [
            `Mark this discrepancy as ignored - no changes will be made to either system`,
          ],
        });

        // For Pipeline tab: fetch Copied to Confirmed? (col DD, index 107) for matched row
        if (tabName === "Pipeline" && jobRow) {
          try {
            const ddResp = await sheets.spreadsheets.values.get({
              spreadsheetId: alert.clientId,
              range: `Pipeline!DD${jobRow}`,
            });
            copiedToConf = String(ddResp.data.values?.[0]?.[0] || "").trim();
          } catch (e) { console.log("  copiedToConf read failed:", e.message); }
        }

        if (jobRow && alert.clientId) {
          try {
            const jrd = await fetchJobRowsForDisplay(sheets, alert.clientId, tabName, jobRow, null, sharedData);
            if (jrd && jrd.length > 0 && options[0]) {
              options[0].jobRowsData = jrd;
            }
          } catch (jrdErr) {
            console.log("  ⚠️ Failed to fetch jobRowsData for CRM field mismatch:", jrdErr.message);
          }
        }

        console.log(`  ✅ Field mismatch - ${mismatchFields.join(", ")} - returning ${options.length} options for ${jobLabel}`);

        // Inject Pipeline-specific fields onto options
        if (tabName === "Pipeline" && copiedToConf !== undefined) {
          options = options.map(o => ({ ...o, copiedToConf }));
        }

        const crmSummaryMismatch = `CRM mismatch ${jobLabel} [${mismatchFields.join(", ")}]`.trim();
        if (memoryRow) {
          await updateAlertMemoryRow(sheets, automationCommanderSheetId, memoryRow.rowIndex, {
            ...memoryRow, cachedOptionsJSON: JSON.stringify(options),
          });
        } else {
          await appendAlertMemoryRow(sheets, automationCommanderSheetId, {
            fingerprintHash, alertType: "crm", clientName: alert.clientName || "",
            alertSummary: crmSummaryMismatch, cachedOptionsJSON: JSON.stringify(options), status: "cached",
          });
        }

        return res.status(200).json({ success: true, options, alertId: alert.rowNumber, previousIgnoreReason });
      }

      // ── System-generated options for CRM dashboard not_found ──────────────
      // If forceAI is set, skip system options - return a simple AI-generated response
      if (req.body.forceAI === true) {
        console.log("  🤖 forceAI=true - using Claude for CRM dashboard options");
        const crmModeAI = await getCRMMatchingMode(sheets, alert.masterSheetId || alert.clientId);
        const crmTabAI = crmModeAI === "Pipeline" ? "Pipeline" : "Confirmed";
        const crmSrcAI = alert.data?.crmData || [];
        const aiCrmPrompt = `You are a financial reconciliation assistant. A CRM job is missing from the ${crmTabAI} tab. Generate options: IGNORE or CREATE NEW job. CRM data: Client=${crmSrcAI[0] || ""}, Job=${crmSrcAI[1] || ""}, Code=${crmSrcAI[2] || ""}, Revenue=${crmSrcAI[3] || ""}, Start=${crmSrcAI[5] || ""}, End=${crmSrcAI[6] || ""}. Return JSON array with optionId, title, matchType (ignore|create_new), matchingDetails, newJobData (for create_new), recommendedActions.`;
        const aiCrmMsg = await anthropic.messages.create({ model: "claude-sonnet-4-6", max_tokens: 2000, messages: [{ role: "user", content: aiCrmPrompt }] });
        await logClaudeUsage_(sheets, automationCommanderSheetId, alert.clientName || "", "crm", aiCrmMsg.usage?.input_tokens || 0, aiCrmMsg.usage?.output_tokens || 0).catch(() => { });
        let aiCrmOptions = [];
        try {
          const rawCrm = aiCrmMsg.content[0].type === "text" ? aiCrmMsg.content[0].text : "";
          const cleanCrm = rawCrm.replace(/```json/g, "").replace(/```/g, "").trim();
          const arrCrm = cleanCrm.slice(cleanCrm.indexOf("["), cleanCrm.lastIndexOf("]") + 1);
          aiCrmOptions = JSON.parse(arrCrm);
          if (!Array.isArray(aiCrmOptions)) aiCrmOptions = [aiCrmOptions];
        } catch (e) { aiCrmOptions = [{ optionId: 1, title: "AI response could not be parsed", matchType: "info", recommendedActions: [] }]; }
        const aiCrmSummary = `CRM ${alert.alertType || ""} ${crmSrcAI[0] || ""} ${crmSrcAI[1] || ""}`.trim();
        if (memoryRow) { await updateAlertMemoryRow(sheets, automationCommanderSheetId, memoryRow.rowIndex, { ...memoryRow, cachedOptionsJSON: JSON.stringify(aiCrmOptions) }); }
        else { await appendAlertMemoryRow(sheets, automationCommanderSheetId, { fingerprintHash, alertType: alert.alertType || "crm", clientName: alert.clientName || "", alertSummary: aiCrmSummary, cachedOptionsJSON: JSON.stringify(aiCrmOptions), status: "cached" }); }
        return res.status(200).json({ success: true, options: aiCrmOptions, alertId: alert.rowNumber, previousIgnoreReason });
      }
      // A job exists in CRM but is absent from Pipeline/Confirmed.
      // Options: Ignore, or Create new job in the sheet.
      const crmMode = await getCRMMatchingMode(sheets, alert.masterSheetId || alert.clientId);
      console.log(`  Mode: ${crmMode}`);
      const dashTabName = crmMode === "Pipeline" ? "Pipeline" : "Confirmed";

      // Extract CRM data - layout: [0]=client,[1]=job,[2]=code,[3]=revenue,[4]=dirCosts,[5]=start,[6]=end,[7]=likelihood
      const dashCrmArr = alert.data?.crmData || [];
      const dashShtArr = alert.data?.sheetData || [];
      const dashClient = dashCrmArr[0] || dashShtArr[1] || "";
      const dashJob = dashCrmArr[1] || dashShtArr[2] || "";
      const dashCode = dashCrmArr[2] || dashShtArr[0] || "";
      const dashRevenue = dashCrmArr[3] || dashShtArr[3] || "";
      const dashDirCosts = dashCrmArr[4] || dashShtArr[4] || "";
      const dashStart = dashCrmArr[5] || dashShtArr[5] || "";
      const dashEnd = dashCrmArr[6] || dashShtArr[6] || "";
      const dashLikely = dashCrmArr[7] || dashShtArr[7] || "";
      const dashJobDesc = [dashClient, dashJob, dashCode].filter(Boolean).join(" - ");

      const dashOptions = [
        {
          optionId: 1,
          title: `Ignore discrepancy — "${dashJobDesc || "unknown"}" can be disregarded`,
          actionButtonText: `Ignore discrepancy`,
          matchType: "ignore",
          jobRow: alert.rowNumber,
          jobName: dashJob,
          explanation: `Mark this CRM discrepancy as ignored to prevent it recurring. "${dashJobDesc || "This job"}" will remain in CRM and will not be added to ${dashTabName}.`,
          matchingDetails: {
            unmatchedJobSummary: {
              clientName: dashClient,
              jobName: dashJob,
              projectCode: dashCode,
              revenue: dashRevenue,
              startDate: dashStart,
              endDate: dashEnd,
              likelihood: dashLikely,
            },
          },
          matchAnalysis: {
            matchConfidence: "N/A",
            reasonForChoice: `Job "${dashJobDesc}" exists in CRM but not in ${dashTabName}. If this is intentional, mark as ignored.`,
            discrepancies: `Job present in CRM but absent from ${dashTabName}`,
          },
          recommendedActions: [
            `Verify that "${dashJobDesc}" is intentionally absent from ${dashTabName}`,
            `If confirmed, mark this alert as ignored to prevent it recurring`,
          ],
        },
        {
          optionId: 2,
          title: `Create new job "${dashJobDesc || "unknown"}" in ${dashTabName} tab from CRM data`,
          actionButtonText: `Create job in ${dashTabName}`,
          matchType: "create_new",
          jobRow: null,
          jobName: dashJob,
          explanation: `Create a new job row in the ${dashTabName} tab using the pre-filled revenue, dates, and client information from CRM.`,
          matchingDetails: {
            unmatchedJobSummary: {
              clientName: dashClient,
              jobName: dashJob,
              projectCode: dashCode,
              revenue: dashRevenue,
              startDate: dashStart,
              endDate: dashEnd,
              likelihood: dashLikely,
            },
          },
          matchAnalysis: {
            matchConfidence: "Medium",
            reasonForChoice: `Create a new job row in ${dashTabName} using the CRM data. Review all fields before accepting.`,
            discrepancies: "New job - confirm all fields before accepting",
          },
          newJobData: {
            clientName: dashClient,
            jobName: dashJob,
            projectCode: dashCode,
            revenue: dashRevenue,
            directCostBudget: dashDirCosts,
            startDate: dashStart,
            endDate: dashEnd,
            likelihood: dashLikely,
            inv1Amount: "", inv1Ref: "", inv1SentDate: "", inv1DaysToPay: "", inv1Status: "",
            inv2Amount: "", inv2Ref: "", inv2SentDate: "", inv2DaysToPay: "", inv2Status: "",
            inv3Amount: "", inv3Ref: "", inv3SentDate: "", inv3DaysToPay: "", inv3Status: "",
          },
          recommendedActions: [
            `Create new job in ${dashTabName} tab: "${dashJobDesc}"`,
            `Write client name "${dashClient}" to col A, job name "${dashJob}" to col B, code "${dashCode}" to col C`,
            `Write revenue "${dashRevenue}" to col AG, direct costs "${dashDirCosts}" to col AH`,
            `Write start date "${dashStart}" to col AL, end date "${dashEnd}" to col AM`,
          ],
        },
      ];

      const dashSummary = `CRM ${alert.alertType || ""} ${dashJobDesc}`.trim();
      if (memoryRow) {
        await updateAlertMemoryRow(sheets, automationCommanderSheetId, memoryRow.rowIndex, {
          ...memoryRow, cachedOptionsJSON: JSON.stringify(dashOptions),
        });
      } else {
        await appendAlertMemoryRow(sheets, automationCommanderSheetId, {
          fingerprintHash, alertType: alert.alertType || "crm",
          clientName: alert.clientName || "", alertSummary: dashSummary,
          cachedOptionsJSON: JSON.stringify(dashOptions), status: "cached",
        });
      }
      console.log(`  💾 Options cached in AlertMemory`);

      return res.status(200).json({
        success: true,
        options: dashOptions,
        alertId: alert.rowNumber,
        previousIgnoreReason
      });
    }

    // Default: Handle invoice alerts        // Default: Handle invoice alerts with flag-based branching
    // flags slice = row.slice(18, 25) = cols S:Y (indices 0-6 within slice)
    // S(0)=Missing invoice, T(1)=Client mismatch, U(2)=Inv amt mismatch,
    // V(3)=Sent date mismatch, W(4)=Duplicate inv no (skip), X(5)=Fully paid on mismatch,
    // Y(6)=Status mismatch
    // flags slice = row.slice(18, 25) = cols S:Y (indices 0-6 within slice)
    // S(0)=Missing invoice, T(1)=Client mismatch, U(2)=Inv amt mismatch,
    // V(3)=Sent date mismatch, W(4)=Duplicate inv no, X(5)=Fully paid on mismatch,
    // Y(6)=Status mismatch
    const invFlags = alert.data?.flags || [];
    const isMissingInvoice = String(invFlags[0] || "").trim() === "1";
    const isDuplicateInvoice = Boolean(alert.isDuplicateInvoice || String(invFlags[4] || "").trim() === "1" || (alert.spreadsheetItems && alert.spreadsheetItems.length > 1));
    const isInvAmtMismatch = String(invFlags[2] || "").trim() === "1";
    const isSentDateMismatch = String(invFlags[3] || "").trim() === "1";
    const isPayDateMismatch = String(invFlags[5] || "").trim() === "1";
    const isStatusMismatch = String(invFlags[6] || "").trim() === "1";
    const isClientMismatch = String(invFlags[1] || "").trim() === "1";
    const invFlagNames = ["Missing invoice", "Client mismatch", "Inv amt mismatch",
      "Sent date mismatch", "Duplicate invoice in sheet", "Fully paid on mismatch", "Status mismatch"];
    const activeInvFlags = invFlags.map((v, i) => String(v || "").trim() === "1" && invFlagNames[i] ? invFlagNames[i] : null).filter(Boolean);

    // accounting slice = cols A:K (indices 0-10)
    const invAccounting = alert.data?.accounting || [];
    const invConfirmed = alert.data?.confirmed || [];
    const invoiceNo = String(invAccounting[5] || "").trim();   // F
    const grossAmount = parseFloat(String(invAccounting[2] || "0").replace(/[£$€,]/g, "")) || 0; // C
    const totalExclVAT = parseFloat(String(invAccounting[3] || "0").replace(/[£$€,]/g, "")) || 0; // D
    const vatIncluded = parseFloat(String(invAccounting[4] || "0").replace(/[£$€,]/g, "")) || 0; // E
    const invClient = String(invAccounting[0] || "").trim();   // A
    const invJob = String(invAccounting[1] || "").trim();   // B
    const invSentDate = String(invAccounting[6] || "").trim();   // G
    const invStatus = String(invAccounting[9] || "").trim();   // J
    const dashboardTotal = parseFloat(String(invConfirmed[2] || "0").replace(/[£$€,]/g, "")) || 0; // O

    console.log(`  Invoice flags: ${activeInvFlags.join(", ") || "unknown"}`);
    console.log(`  Invoice #${invoiceNo}, gross=£${grossAmount}, exclVAT=£${totalExclVAT}, VAT=£${vatIncluded}, dashboardTotal=£${dashboardTotal}`);

    // Helper to check for real invoice reference vs placeholders
    const isRealSlotRef = (ref) => {
      const r = String(ref || "").trim();
      return r && !isPlaceholderInvoice(r);
    };

    // ═════════════════════════════════════════════════════════════════════
    // DATA MISMATCH DISPATCHER (Invoice already exists in spreadsheet)
    // ═════════════════════════════════════════════════════════════════════
    if (!isMissingInvoice) {
      let invConfirmedRows = [];
      if (sharedData && sharedData.confirmedDataWide) {
        invConfirmedRows = sharedData.confirmedDataWide;
        console.log(`  ✓ Used cached Confirmed data (${invConfirmedRows.length} rows)`);
      } else {
        console.log(`  Fetching Confirmed tab to find invoice #${invoiceNo}...`);
        const invConfirmedResp = await withRetry(() => sheets.spreadsheets.values.get({
          spreadsheetId: alert.clientId,
          range: "Confirmed!A1:BJ5000",
        }));
        invConfirmedRows = invConfirmedResp.data.values || [];
      }

      const correctAmount = totalExclVAT > 0 ? totalExclVAT : grossAmount;
      const {
        matchedJobs: liveMatchedJobs,
        liveSpreadsheetItems,
        livePulseAmounts,
      } = scanLiveConfirmedMatchesForInvoice_(invConfirmedRows, invoiceNo, { vatIncluded, totalExclVAT });

      const liveIsDuplicateInvoice =
        invConfirmedRows.length > 1 ? liveMatchedJobs.length > 1 : isDuplicateInvoice;

      const liveFlags = [...invFlags];
      if (invConfirmedRows.length > 1) {
        liveFlags[4] = liveIsDuplicateInvoice ? "1" : "0";
        if (liveMatchedJobs.length > 0) {
          const liveAmtDiff =
            Math.abs(livePulseAmounts.net - correctAmount) >= 0.01 &&
            Math.abs(livePulseAmounts.gross - grossAmount) >= 0.01;
          liveFlags[2] = liveAmtDiff ? "1" : "0";
        }
      }

      let accountingRechargedAmount = Number(alert.summary?.rechargedAmount ?? alert.detectedRechargedAmount ?? 0) || 0;
      let invoiceLineItems = Array.isArray(alert.summary?.lineItems)
        ? alert.summary.lineItems
        : (Array.isArray(alert.invoiceLineItems) ? alert.invoiceLineItems : []);

      if (
        liveMatchedJobs.length > 0 &&
        (liveIsDuplicateInvoice || isInvAmtMismatch) &&
        (invoiceLineItems.length === 0 || accountingRechargedAmount <= 0)
      ) {
        try {
          const invDetailRes = await fetchInvoiceDetailsForClient({
            sheets,
            masterSheetId: alert.masterSheetId || alert.masterId || req.body?.masterSheetId || "",
            clientSheetId: alert.clientId,
            clientName: alert.clientName || "",
            invoiceNo,
          });
          if (invDetailRes?.success && invDetailRes?.detail) {
            if (accountingRechargedAmount <= 0 && (Number(invDetailRes.detail.rechargedAmountGbp) || 0) > 0) {
              accountingRechargedAmount = Number(invDetailRes.detail.rechargedAmountGbp) || 0;
            }
            if (invoiceLineItems.length === 0 && Array.isArray(invDetailRes.detail.lineItems)) {
              invoiceLineItems = invDetailRes.detail.lineItems;
            }
          }
        } catch (invDetErr) {
          console.warn(`  ⚠ Could not enrich invoice #${invoiceNo} recharged breakdown:`, invDetErr.message);
        }
      }

      const rechargedAnalysis = analyzeRechargedExpenseDiscrepancy_({
        matchedJobs: liveMatchedJobs,
        invoiceNo,
        correctAmount,
        accountingRechargedAmount,
        lineItems: invoiceLineItems,
      });

      const updatedAlertPatch = invConfirmedRows.length > 1
        ? {
          isDuplicateInvoice: liveIsDuplicateInvoice,
          spreadsheetItems: liveSpreadsheetItems,
          pulseAmounts: livePulseAmounts,
          liveFlags,
          rechargedDiagnosis: rechargedAnalysis?.diagnosis || null,
        }
        : null;

      // ── Branch 1: Duplicate invoice in spreadsheet ──────────────────────
      // Only route to duplicate-removal options if there is an amount conflict or no field-level date/status/client mismatch.
      // When a split or part-paid invoice's tranches already sum to the accounting total (!isInvAmtMismatch)
      // and the alert is for a pay date, status, sent date, or client mismatch, route to Branch 2 so the final/balance tranche is updated.
      if (liveIsDuplicateInvoice && (isInvAmtMismatch || (!isPayDateMismatch && !isStatusMismatch && !isSentDateMismatch && !isClientMismatch))) {
        console.log(`  ⚠️ Duplicate invoice in spreadsheet detected for invoice #${invoiceNo} (${liveMatchedJobs.length} live matches)`);
        const matchedJobs = liveMatchedJobs;
        const dupOptions = [];
        let optId = 1;

        if (rechargedAnalysis && Array.isArray(rechargedAnalysis.options) && rechargedAnalysis.options.length > 0) {
          for (const rOpt of rechargedAnalysis.options) {
            dupOptions.push({
              optionId: optId++,
              ...rOpt,
            });
          }
        } else {
          // Check if Split Invoice: sum across spreadsheet jobs ≈ gross or net accounting amount
          const totalSheetGross = matchedJobs.reduce((sum, j) => sum + (Number(j.grossAmount) || 0), 0);
          const totalSheetNet = matchedJobs.reduce((sum, j) => sum + (Number(j.slotAmtNum) || 0), 0);
          if (
            matchedJobs.length > 1 &&
            ((grossAmount > 0 && Math.abs(totalSheetGross - grossAmount) < 0.1) ||
              (correctAmount > 0 && Math.abs(totalSheetNet - correctAmount) < 0.1))
          ) {
            dupOptions.push({
              optionId: optId++,
              title: `Accept as split invoice across ${matchedJobs.length} jobs (£${totalSheetGross.toFixed(2)} total)`,
              matchType: "info",
              explanation: `The sum of invoice #${invoiceNo} across all ${matchedJobs.length} spreadsheet jobs (£${totalSheetGross.toFixed(2)}) matches the accounting total (£${grossAmount.toFixed(2)}). Accepting this marks the split as valid and resolved.`,
              actionButtonText: "Accept split invoice",
            });
          }

          // Compound option: Delete extra standalone job + adjust kept (e.g. retainer) job invoice amount
          const deleteAndAdjustOptions = buildDeleteExtraJobAndAdjustAmountOptions_({
            matchedJobs,
            invoiceNo,
            correctAmount,
            grossAmount,
          });
          for (const compoundOpt of deleteAndAdjustOptions) {
            dupOptions.push({
              optionId: optId++,
              ...compoundOpt,
            });
          }

          // Options for each matched job
          for (const j of matchedJobs) {
            dupOptions.push({
              optionId: optId++,
              title: `Clear invoice #${invoiceNo} from "${j.jobName || 'Row ' + j.rowNum}" (Row ${j.rowNum})`,
              matchType: "existing_job",
              jobRow: j.rowNum,
              jobName: j.jobName,
              explanation: `Removes invoice #${invoiceNo} and its amount from slot ${j.slotNum} on "${j.jobName}". Use this if this invoice was assigned to this job in error.`,
              actionButtonText: `Clear invoice from "${j.jobName || 'Row ' + j.rowNum}"`,
              recommendedActions: [
                `write "" to ${j.slotCols.ref}`,
                `write "" to ${j.slotCols.amt}`,
                `write "" to ${j.slotCols.sent}`,
                `write "" to ${j.slotCols.days}`,
                `write "" to ${j.slotCols.status}`,
                `write "" to ${j.slotCols.rech}`,
                `write "" to ${j.slotCols.cm}`,
              ],
            });

            if (j.isOnlyInvoiceOnJob) {
              dupOptions.push({
                optionId: optId++,
                title: `Delete entire job "${j.jobName || 'Row ' + j.parentRowNum}" (Row ${j.parentRowNum})`,
                matchType: "delete",
                jobRow: j.parentRowNum,
                ...(j.jobUuid ? { jobUuid: j.jobUuid } : {}),
                jobName: j.jobName,
                clientName: j.clientName,
                matchingDetails: { unmatchedJobSummary: { clientName: j.clientName, jobName: j.jobName } },
                explanation: `Invoice #${invoiceNo} is the ONLY invoice attached to "${j.jobName}". If this entire job was created by mistake or as an accidental duplicate, deleting it will completely remove the job from the Confirmed tab.`,
                actionButtonText: `Delete job "${j.jobName || 'Row ' + j.parentRowNum}"`,
              });
            }
          }
        }

        // Always include Option: Ignore discrepancy
        dupOptions.push({
          optionId: optId++,
          title: "Ignore discrepancy (keep Pulse invoices as is)",
          matchType: "ignore",
          actionButtonText: "Ignore discrepancy",
          jobRow: matchedJobs[0]?.rowNum || alert.rowNumber,
          jobName: matchedJobs[0]?.jobName || alert.summary?.job || "",
          explanation: "Mark this duplicate invoice alert as ignored. Both entries will remain in Pulse and no changes will be made to either system.",
          recommendedActions: [
            "Mark this discrepancy as ignored - no changes will be made to either system",
          ],
        });

        const dupSummary = alert.summary?.summary || `Invoice ${invoiceNo} (Duplicate in sheet)`;
        if (memoryRow) {
          await updateAlertMemoryRow(sheets, automationCommanderSheetId, memoryRow.rowIndex, {
            ...memoryRow, cachedOptionsJSON: JSON.stringify(dupOptions),
          });
        } else {
          await appendAlertMemoryRow(sheets, automationCommanderSheetId, {
            fingerprintHash, alertType: "invoice", clientName: alert.clientName || "",
            alertSummary: dupSummary, cachedOptionsJSON: JSON.stringify(dupOptions), status: "cached",
          });
        }
        return res.status(200).json({ success: true, options: dupOptions, alertId: alert.rowNumber, previousIgnoreReason, updatedAlertPatch });
      }

      // ── Branch 2: Single job search for data mismatches (Amount, VAT, Dates, Status, Client) ──
      let matchedJob = null;
      let matchedParentJob = null;
      let matchedSlot = null;
      let matchedRowNum = null; // 1-indexed sheet row

      if (liveMatchedJobs.length > 0) {
        let chosen = liveMatchedJobs[0];
        if (liveMatchedJobs.length > 1) {
          const balMatch = liveMatchedJobs.find(m => m.status.toLowerCase().includes("balance"));
          if (balMatch) {
            chosen = balMatch;
          } else {
            let maxDays = -Infinity;
            for (const m of liveMatchedJobs) {
              if (m.status.toLowerCase().includes("part-paid") && !m.status.toLowerCase().includes("balance")) continue;
              const dVal = isNaN(m.daysToPay) ? -1 : m.daysToPay;
              if (dVal >= maxDays) {
                maxDays = dVal;
                chosen = m;
              }
            }
          }
        }
        matchedJob = chosen.row;
        matchedParentJob = chosen.parentRow || chosen.row;
        matchedSlot = chosen.slotNum;
        matchedRowNum = chosen.rowNum;
      }

      // If not found by invoice number match in AQ/AX/BE, try finding via (updated) spreadsheetItems
      const fallbackItems = updatedAlertPatch ? liveSpreadsheetItems : (alert.spreadsheetItems || []);
      if (!matchedJob && fallbackItems.length > 0) {
        const targetItem = fallbackItems.length > 1 ? fallbackItems[fallbackItems.length - 1] : fallbackItems[0];
        const cellRef = String(targetItem.cellRef || "").trim().toUpperCase();
        const m = cellRef.match(/^([A-Z]+)(\d+)$/);
        if (m) {
          const colLetter = m[1];
          const rNum = parseInt(m[2], 10);
          if (rNum > 0 && rNum <= invConfirmedRows.length) {
            matchedRowNum = rNum;
            matchedJob = invConfirmedRows[rNum - 1];
            matchedParentJob = matchedJob;
            if (colLetter === "AP" || colLetter === "AQ") matchedSlot = 1;
            else if (colLetter === "AW" || colLetter === "AX") matchedSlot = 2;
            else if (colLetter === "BD" || colLetter === "BE") matchedSlot = 3;
            else matchedSlot = 1;
          }
        }
      }

      if (matchedJob) {
        const parseAmt = (v) => parseFloat(String(v || "0").replace(/[£$€,\s]/g, "")) || 0;
        const jobClient = String(matchedJob[0] || matchedParentJob?.[0] || "").trim();  // A
        const jobName = String(matchedJob[1] || matchedParentJob?.[1] || "").trim();  // B
        const jobCode = String(matchedJob[2] || matchedParentJob?.[2] || "").trim();  // C
        const jobRevenue = String(matchedJob[32] || matchedParentJob?.[32] || "").trim();  // AG
        const jobVAT = String(matchedJob[34] || matchedParentJob?.[34] || "").trim();  // AI - "Yes" or "No"
        const jobType = String(matchedJob[35] || matchedParentJob?.[35] || "").trim();  // AJ - Project / Retainer
        const jobStart = String(matchedJob[37] || matchedParentJob?.[37] || "").trim();  // AL
        const jobEnd = String(matchedJob[38] || matchedParentJob?.[38] || "").trim();  // AM
        const jobVATYes = jobVAT.toLowerCase() === "yes";

        // Slot columns
        const slotCols = matchedSlot === 1
          ? { amt: "AP", ref: "AQ", sent: "AR", days: "AS", status: "AT" }
          : matchedSlot === 2
            ? { amt: "AW", ref: "AX", sent: "AY", days: "AZ", status: "BA" }
            : { amt: "BD", ref: "BE", sent: "BF", days: "BG", status: "BH" };

        const curSlotAmt = parseAmt(matchedSlot === 1 ? matchedJob[41] : matchedSlot === 2 ? matchedJob[48] : matchedJob[55]);
        const curSlotSent = String(matchedSlot === 1 ? matchedJob[43] : matchedSlot === 2 ? matchedJob[50] : matchedJob[57] || "").trim();
        const curSlotDays = String(matchedSlot === 1 ? matchedJob[44] : matchedSlot === 2 ? matchedJob[51] : matchedJob[58] || "").trim();
        const curSlotStatus = String(matchedSlot === 1 ? matchedJob[45] : matchedSlot === 2 ? matchedJob[52] : matchedJob[59] || "").trim();

        const correctAmount = totalExclVAT > 0 ? totalExclVAT : grossAmount;

        const nonVatWriteActions = [];
        const nonVatMismatchNames = [];
        const nonVatExplanationParts = [];

        // 1. VAT Mismatch scenario check (with dynamic VAT rate & full-job invoice inspection)
        const vatEpsilon = 0.02;
        const vatPlausible = (vatIncluded > 0 && !jobVATYes) || (vatIncluded === 0 && jobVATYes);
        let vatRate = 0.2;
        let invAppRowsForVat = [];
        if (vatPlausible) {
          try {
            const masterIdForVat =
              alert.masterSheetId ||
              alert.masterId ||
              req.body?.masterSheetId ||
              (await resolveMasterSheetIdForClient_(sheets, alert.clientId, alert.clientName).catch(() => ""));
            if (masterIdForVat) {
              const vatMetaResp = await withRetry(() => sheets.spreadsheets.values.batchGet({
                spreadsheetId: masterIdForVat,
                ranges: ["KeyInfo!B9", "InvAppList!A4:K5000"],
              }));
              const rawRateStr = String(vatMetaResp.data.valueRanges?.[0]?.values?.[0]?.[0] ?? "").trim();
              if (rawRateStr) {
                const hadPct = rawRateStr.includes("%");
                let parsedRate = parseFloat(rawRateStr.replace(/[%£$€,\s]/g, ""));
                if (!isNaN(parsedRate) && parsedRate > 0) {
                  if (hadPct || parsedRate > 1) parsedRate = parsedRate / 100;
                  vatRate = parsedRate;
                }
              }
              invAppRowsForVat = vatMetaResp.data.valueRanges?.[1]?.values || [];
            }
          } catch (vatMetaErr) {
            console.warn(`  ⚠ Could not fetch KeyInfo!B9 / InvAppList for VAT scope check: ${vatMetaErr.message}`);
          }
        }

        // Scenario A: Invoice sent WITH VAT, job marked NO VAT
        const isVatScenarioA = vatIncluded > 0 && !jobVATYes && Math.abs(totalExclVAT - dashboardTotal) <= vatEpsilon;
        // Scenario B: Invoice sent WITHOUT VAT, job marked YES VAT
        const expectedGrossWithVat = grossAmount * (1 + vatRate);
        const isVatScenarioB =
          vatIncluded === 0 &&
          jobVATYes &&
          (Math.abs(expectedGrossWithVat - dashboardTotal) <= vatEpsilon ||
            Math.abs(Math.round(expectedGrossWithVat * 100) / 100 - dashboardTotal) <= vatEpsilon);

        let vatScopeRes = null;
        let vatGroupInfo = null;
        if (isVatScenarioA || isVatScenarioB) {
          vatGroupInfo = resolveInvoiceJobRowsForVat_(invConfirmedRows, matchedRowNum);
          vatScopeRes = evaluateJobVatScope_({
            groupInfo: vatGroupInfo,
            matchedRowNum,
            invoiceNo,
            invSentDate,
            targetHasVat: isVatScenarioA,
            invAppRows: invAppRowsForVat,
            isRealSlotRef,
          });
        }

        // 2. Amount mismatch check (never overwrite individual tranche amounts on live duplicate/split invoices unless Inv amt mismatch? is flagged)
        if (isInvAmtMismatch || (!liveIsDuplicateInvoice && Math.abs(curSlotAmt - correctAmount) >= 0.01)) {
          if (Math.abs(curSlotAmt - correctAmount) >= 0.01) {
            nonVatMismatchNames.push("amount");
            nonVatExplanationParts.push(`Amount: £${correctAmount.toFixed(2)} (excl VAT)`);
            nonVatWriteActions.push(`write ${correctAmount.toFixed(2)} to ${slotCols.amt}${matchedRowNum}`);
          } else if (!isVatScenarioA && !isVatScenarioB) {
            nonVatExplanationParts.push(`Amount: £${curSlotAmt.toFixed(2)} excl VAT matches accounting`);
          }
        }

        // 3. Sent date mismatch
        if ((isSentDateMismatch || (invSentDate && curSlotSent !== invSentDate)) && invSentDate) {
          nonVatMismatchNames.push("sent date");
          nonVatExplanationParts.push(`Sent date: "${invSentDate}"`);
          nonVatWriteActions.push(`write ${invSentDate} to ${slotCols.sent}${matchedRowNum}`);
        }

        // 4. Status mismatch
        if ((isStatusMismatch || (invStatus && curSlotStatus.toLowerCase() !== invStatus.toLowerCase())) && invStatus) {
          nonVatMismatchNames.push("status");
          nonVatExplanationParts.push(`Status: "${invStatus}"`);
          nonVatWriteActions.push(`write ${invStatus} to ${slotCols.status}${matchedRowNum}`);
        }

        // 5. Pay date mismatch
        const invPayDate = String(invAccounting[8] || "").trim();
        if ((isPayDateMismatch || (invPayDate && curSlotDays !== invPayDate)) && invPayDate) {
          nonVatMismatchNames.push("pay date");
          nonVatExplanationParts.push(`Pay date: "${invPayDate}"`);
          nonVatWriteActions.push(`write ${invPayDate} to ${slotCols.days}${matchedRowNum}`);
        }

        // 6. Client mismatch (update parent row and any explicit child continuation rows with Col A populated)
        if ((isClientMismatch || (invClient && jobClient.toLowerCase() !== invClient.toLowerCase())) && invClient) {
          nonVatMismatchNames.push("client");
          nonVatExplanationParts.push(`Client: "${invClient}"`);
          const jcLower = jobClient.toLowerCase();
          const jnLower = jobName.toLowerCase();
          let parentRowForClient = matchedRowNum;
          if (!jcLower && !jnLower) {
            for (let pi = matchedRowNum - 2; pi >= 1; pi--) {
              const pr = invConfirmedRows[pi] || [];
              if (String(pr[0] || "").trim() || String(pr[1] || "").trim()) {
                parentRowForClient = pi + 1;
                break;
              }
            }
          }
          const parentClientLower = String(invConfirmedRows[parentRowForClient - 1]?.[0] || "").trim().toLowerCase();
          const parentJobLower = String(invConfirmedRows[parentRowForClient - 1]?.[1] || "").trim().toLowerCase();
          const clientWriteRows = [parentRowForClient];
          for (let ri = parentRowForClient; ri < invConfirmedRows.length; ri++) {
            const r = invConfirmedRows[ri] || [];
            const rClient = String(r[0] || "").trim();
            const rJob = String(r[1] || "").trim();
            if (!rClient && !rJob) {
              if (!r.some(cell => String(cell || "").trim() !== "")) break;
              continue;
            }
            if (rClient.toLowerCase() !== parentClientLower || rJob.toLowerCase() !== parentJobLower) break;
            if (hasNonZeroMoney_(r[17]) || String(r[32] || "").trim()) break;
            clientWriteRows.push(ri + 1);
          }
          for (const rNum of clientWriteRows) {
            nonVatWriteActions.push(`write "${invClient.replace(/"/g, "'")}" to A${rNum}`);
          }
        }

        const buildVatUpdateOption = ({ optionId, title, explanation, targetVatRows, vatScopeTag, reasonSuffix }) => {
          const targetVatStr = isVatScenarioA ? "Yes" : "No";
          const vatOnlyParts = [
            `VAT setting: "${targetVatStr}" (${isVatScenarioA ? `invoice sent with £${vatIncluded.toFixed(2)} VAT` : "invoice sent without VAT"})`,
            ...nonVatExplanationParts,
          ];
          const optionMismatchNames = ["VAT setting", ...nonVatMismatchNames];
          const vatWriteActions = (targetVatRows || []).map((rNum) => `write ${targetVatStr} to AI${rNum}`);
          const allActions = [...vatWriteActions, ...nonVatWriteActions];
          const firstRow = targetVatRows?.[0] || matchedRowNum;
          const summaryRowArr = (vatGroupInfo && firstRow === vatGroupInfo.parentRowNum && vatGroupInfo.parentRow)
            ? vatGroupInfo.parentRow
            : matchedJob;
          const summaryClient = String(summaryRowArr[0] || jobClient || invClient || "").trim();
          const summaryJobName = String(summaryRowArr[1] || jobName || "").trim();
          const summaryRev = String(summaryRowArr[32] || "").trim();
          const summaryStart = String(summaryRowArr[37] || "").trim();

          return {
            optionId,
            title,
            actionButtonText: "Update Pulse",
            matchType: "existing_job",
            jobRow: firstRow,
            jobName: summaryJobName || jobName,
            explanation,
            vatScopeChecked: true,
            vatScope: vatScopeTag,
            matchingDetails: {
              unmatchedJobSummary: {
                clientName: summaryClient,
                jobName: summaryJobName || jobName,
                revenue: summaryRev,
                startDate: summaryStart,
              },
            },
            matchAnalysis: {
              matchConfidence: "High",
              reasonForChoice: `Discrepancy: ${activeInvFlags.join(", ") || optionMismatchNames.join(", ")}. Accounting shows: ${vatOnlyParts.join("; ")}. ${reasonSuffix}`,
              discrepancies: activeInvFlags.join(", ") || optionMismatchNames.join(", "),
            },
            recommendedActions: [
              `Update ${optionMismatchNames.join(", ")} for invoice #${invoiceNo} on "${jobName}" in Confirmed tab: ${vatOnlyParts.join(", ")}`,
              ...allActions,
            ],
          };
        };

        let options = [];
        if (isVatScenarioA || isVatScenarioB) {
          const targetVatStr = isVatScenarioA ? "Yes" : "No";
          const nonVatSuffix = nonVatExplanationParts.length > 0 ? `; also updating ${nonVatExplanationParts.join(", ")}` : "";
          const entityNoun = vatGroupInfo?.isVarRetainerSeries ? "retainer series" : "job";
          const sentVatPhrase = isVatScenarioA ? `with VAT (£${vatIncluded.toFixed(2)})` : "without VAT";

          if (vatScopeRes?.mode === "all_job_rows") {
            const invCount = vatScopeRes.totalCheckedInvoices;
            options.push(
              buildVatUpdateOption({
                optionId: 1,
                title: `Update ${["VAT setting", ...nonVatMismatchNames].join(", ")} for the whole job "${jobName}" (Row ${vatGroupInfo.parentRowNum})`,
                explanation: `All ${invCount} invoice${invCount === 1 ? "" : "s"} on this ${entityNoun} were sent ${sentVatPhrase}. Updating the VAT setting to "${targetVatStr}" across the whole ${entityNoun} (including future scheduled invoices)${nonVatSuffix}.`,
                targetVatRows: vatScopeRes.targetRows,
                vatScopeTag: "all_job_rows",
                reasonSuffix: `Updating VAT across all ${vatScopeRes.targetRows.length} row(s) of the ${entityNoun} (including parent row ${vatGroupInfo.parentRowNum}).`,
              })
            );
          } else if (vatScopeRes?.mode === "regime_switch") {
            const oppCount = vatScopeRes.oppositeCount;
            options.push(
              buildVatUpdateOption({
                optionId: 1,
                title: `Update VAT setting from invoice #${invoiceNo} onward on "${jobName}" (Row ${matchedRowNum})`,
                explanation: `${oppCount} earlier invoice${oppCount === 1 ? " had" : "s had"} the previous VAT setting, while invoice #${invoiceNo} was sent ${sentVatPhrase}. Updating this invoice, future scheduled invoices, and the job default to "${targetVatStr}" while keeping earlier invoiced months unchanged${nonVatSuffix}.`,
                targetVatRows: vatScopeRes.forwardRows,
                vatScopeTag: "current_and_future_and_parent",
                reasonSuffix: `Updating VAT from invoice #${invoiceNo} onward across ${vatScopeRes.forwardRows.length} row(s) while preserving earlier invoiced rows.`,
              }),
              buildVatUpdateOption({
                optionId: 2,
                title: `Update VAT setting for invoice #${invoiceNo} only on "${jobName}" (Row ${matchedRowNum})`,
                explanation: `Update only this invoice's VAT setting to "${targetVatStr}" without changing the job default or future scheduled invoices${nonVatSuffix}.`,
                targetVatRows: vatScopeRes.singleRows,
                vatScopeTag: "single_row",
                reasonSuffix: `Updating VAT on Confirmed tab row ${matchedRowNum} only.`,
              })
            );
          } else {
            const oppCount = vatScopeRes?.oppositeCount || 0;
            const sameRowNote = vatScopeRes?.hasSameRowConflict
              ? " Note: another invoice shares this same entry with the opposite VAT setting in accounting, so updating this setting will affect both."
              : "";
            options.push(
              buildVatUpdateOption({
                optionId: 1,
                title: `Update ${["VAT setting", ...nonVatMismatchNames].join(", ")} for invoice #${invoiceNo} only on "${jobName}" (Row ${matchedRowNum})`,
                explanation: `Invoice #${invoiceNo} was sent ${sentVatPhrase}, while ${oppCount} other invoice${oppCount === 1 ? "" : "s"} on this ${entityNoun} had the opposite VAT setting. Updating only this invoice to "${targetVatStr}" so other invoices are unaffected${nonVatSuffix}.${sameRowNote}`,
                targetVatRows: vatScopeRes?.singleRows || [matchedRowNum],
                vatScopeTag: "single_row",
                reasonSuffix: `Updating VAT on Confirmed tab row ${matchedRowNum} only due to mixed VAT across job invoices.`,
              })
            );
          }

          options.push({
            optionId: options.length + 1,
            title: "Ignore discrepancy (keep Pulse value)",
            actionButtonText: "Ignore discrepancy",
            matchType: "ignore",
            jobRow: matchedRowNum,
            jobName,
            explanation: "Mark this discrepancy as ignored. No changes will be made to either Pulse or the accounting system.",
            recommendedActions: [
              "Mark this discrepancy as ignored - no changes will be made to either system",
            ],
          });
        } else if (rechargedAnalysis && liveMatchedJobs.length === 1) {
          const singleRechargedRes = analyzeRechargedExpenseDiscrepancy_({
            matchedJobs: liveMatchedJobs,
            invoiceNo,
            correctAmount,
            accountingRechargedAmount,
            lineItems: invoiceLineItems,
            extraWriteActions: nonVatWriteActions,
            extraMismatchNames: nonVatMismatchNames,
            extraExplanationParts: nonVatExplanationParts,
          });
          if (singleRechargedRes && Array.isArray(singleRechargedRes.options) && singleRechargedRes.options.length > 0) {
            options = [
              ...singleRechargedRes.options.map((rOpt, rIdx) => ({
                optionId: rIdx + 1,
                ...rOpt,
              })),
              {
                optionId: singleRechargedRes.options.length + 1,
                title: "Ignore discrepancy (keep Pulse value)",
                actionButtonText: "Ignore discrepancy",
                matchType: "ignore",
                jobRow: matchedRowNum,
                jobName,
                explanation: "Mark this discrepancy as ignored. No changes will be made to either Pulse or the accounting system.",
                recommendedActions: [
                  "Mark this discrepancy as ignored - no changes will be made to either system",
                ],
              },
            ];
          }
        }
        if (!Array.isArray(options) || options.length === 0) {
          const writeActions = [...nonVatWriteActions];
          const mismatchNames = [...nonVatMismatchNames];
          const explanationParts = [...nonVatExplanationParts];

          // Fallback if no specific fields identified but it's a data mismatch
          if (mismatchNames.length === 0) {
            mismatchNames.push("invoice details");
            if (correctAmount > 0) {
              explanationParts.push(`Amount: £${correctAmount.toFixed(2)}`);
              writeActions.push(`write ${correctAmount.toFixed(2)} to ${slotCols.amt}${matchedRowNum}`);
            }
            if (invSentDate) {
              explanationParts.push(`Sent date: "${invSentDate}"`);
              writeActions.push(`write ${invSentDate} to ${slotCols.sent}${matchedRowNum}`);
            }
            if (invStatus) {
              explanationParts.push(`Status: "${invStatus}"`);
              writeActions.push(`write ${invStatus} to ${slotCols.status}${matchedRowNum}`);
            }
          }

          const isPureAmountUpdate = mismatchNames.length === 1 && mismatchNames[0] === "amount";
          options = [
            {
              optionId: 1,
              title: isPureAmountUpdate
                ? `Update invoice amount in Pulse to £${correctAmount.toFixed(2)} for invoice #${invoiceNo} on "${jobName}" (Row ${matchedRowNum})`
                : `Update ${mismatchNames.join(", ")} in Pulse for invoice #${invoiceNo} on "${jobName}" (Row ${matchedRowNum})`,
              actionButtonText: isPureAmountUpdate ? "Update invoice amount" : "Update Pulse",
              matchType: "existing_job",
              jobRow: matchedRowNum,
              jobName,
              explanation: `Accounting system shows: ${explanationParts.join("; ")}. Updating Pulse to match.`,
              matchingDetails: {
                unmatchedJobSummary: {
                  clientName: jobClient || invClient,
                  jobName,
                  revenue: jobRevenue,
                  startDate: jobStart,
                },
              },
              matchAnalysis: {
                matchConfidence: "High",
                reasonForChoice: `Discrepancy: ${activeInvFlags.join(", ") || mismatchNames.join(", ")}. Accounting shows: ${explanationParts.join("; ")}. Updating Confirmed tab slot ${matchedSlot} (Row ${matchedRowNum}) to match.`,
                discrepancies: activeInvFlags.join(", ") || mismatchNames.join(", "),
              },
              recommendedActions: [
                `Update ${mismatchNames.join(", ")} for invoice #${invoiceNo} on "${jobName}" in Confirmed tab: ${explanationParts.join(", ")}`,
                ...writeActions,
              ],
            },
            {
              optionId: 2,
              title: "Ignore discrepancy (keep Pulse value)",
              actionButtonText: "Ignore discrepancy",
              matchType: "ignore",
              jobRow: matchedRowNum,
              jobName,
              explanation: "Mark this discrepancy as ignored. No changes will be made to either Pulse or the accounting system.",
              recommendedActions: [
                "Mark this discrepancy as ignored - no changes will be made to either system",
              ],
            },
          ];
        }

        const mismatchSummary = alert.summary?.summary || `Invoice ${invoiceNo} (£${grossAmount.toFixed(2)})`;
        if (memoryRow) {
          await updateAlertMemoryRow(sheets, automationCommanderSheetId, memoryRow.rowIndex, {
            ...memoryRow, cachedOptionsJSON: JSON.stringify(options),
          });
        } else {
          await appendAlertMemoryRow(sheets, automationCommanderSheetId, {
            fingerprintHash, alertType: "invoice", clientName: alert.clientName || "",
            alertSummary: mismatchSummary, cachedOptionsJSON: JSON.stringify(options), status: "cached",
          });
        }
        return res.status(200).json({ success: true, options, alertId: alert.rowNumber, previousIgnoreReason, updatedAlertPatch });
      }

      // ── Branch 3: Fallback when invoice row not found in Confirmed tab ──
      console.log(`  📊 Invoice #${invoiceNo} data mismatch without direct single-job resolution: ${activeInvFlags.join(", ")}`);
      const fallbackOptions = [
        {
          optionId: 1,
          title: `Update ${activeInvFlags.join(", ") || "invoice details"} in Pulse for invoice #${invoiceNo} (${invClient}${invJob ? " - " + invJob : ""})`,
          actionButtonText: "Update Pulse",
          matchType: "existing_job",
          jobRow: alert.rowNumber,
          jobName: invJob || invoiceNo,
          explanation: `Accounting system shows: Amount £${grossAmount.toFixed(2)}${vatIncluded > 0 ? ` (incl. £${vatIncluded.toFixed(2)} VAT)` : ""}, Sent: ${invSentDate || "(blank)"}, Status: ${invStatus || "(blank)"}. Updating Pulse to match.`,
          matchingDetails: {
            unmatchedJobSummary: {
              clientName: invClient,
              jobName: invJob || invoiceNo,
              revenue: String(grossAmount),
              startDate: invSentDate,
            },
          },
          matchAnalysis: {
            matchConfidence: "Medium",
            reasonForChoice: `Discrepancy: ${activeInvFlags.join(", ") || "Data mismatch"}. Accounting system shows Amount: £${grossAmount.toFixed(2)}, Sent: ${invSentDate}. Updating Pulse to match.`,
            discrepancies: activeInvFlags.join(", ") || "Data mismatch",
          },
          recommendedActions: [
            `Update invoice #${invoiceNo} in Pulse to match accounting: Amount £${grossAmount.toFixed(2)}, Sent ${invSentDate || "(blank)"}, Status ${invStatus || "(blank)"}`,
          ],
        },
        {
          optionId: 2,
          title: "Ignore discrepancy (keep Pulse value)",
          actionButtonText: "Ignore discrepancy",
          matchType: "ignore",
          jobRow: alert.rowNumber,
          jobName: invJob || invoiceNo,
          explanation: "Mark this discrepancy as ignored. No changes will be made to either Pulse or the accounting system.",
          recommendedActions: [
            "Mark this discrepancy as ignored - no changes will be made to either system",
          ],
        },
      ];

      const fallbackSummary = alert.summary?.summary || `Invoice ${invoiceNo} (£${grossAmount.toFixed(2)})`;
      if (memoryRow) {
        await updateAlertMemoryRow(sheets, automationCommanderSheetId, memoryRow.rowIndex, {
          ...memoryRow, cachedOptionsJSON: JSON.stringify(fallbackOptions),
        });
      } else {
        await appendAlertMemoryRow(sheets, automationCommanderSheetId, {
          fingerprintHash, alertType: "invoice", clientName: alert.clientName || "",
          alertSummary: fallbackSummary, cachedOptionsJSON: JSON.stringify(fallbackOptions), status: "cached",
        });
      }
      return res.status(200).json({ success: true, options: fallbackOptions, alertId: alert.rowNumber, previousIgnoreReason });
    }

    // ── Missing invoice - existing Claude path ─────────────────────────
    console.log(`  Fetching Confirmed tab from CLIENT sheet ${alert.clientId.substring(0, 16)}...`);

    let confirmedData = [];
    if (sharedData && sharedData.confirmedDataWide) {
      confirmedData = sharedData.confirmedDataWide;
      console.log(`  ✓ Used cached Confirmed data (${confirmedData.length} rows)`);
    } else {
      const confirmedResponse = await withRetry(() => sheets.spreadsheets.values.get({
        spreadsheetId: alert.clientId,
        range: "Confirmed!A1:CR5000",
      }));
      confirmedData = confirmedResponse.data.values || [];
    }

    console.log(`  📊 Loaded ${confirmedData.length} rows of job data`);

    // Find last non-blank row
    let lastDataRow = 1;
    for (let row = confirmedData.length - 1; row > 0; row--) {
      const rowData = confirmedData[row] || [];
      // A:G (0-6), R (17), AG:AM (32-38), AP:BJ (41-61), BX:CR (75-94)
      const colsToCheck = [
        0, 1, 2, 3, 4, 5, 6, 17,
        32, 33, 34, 35, 36, 37, 38,
        41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61,
        75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89, 90, 91, 92, 93, 94
      ];
      const hasData = colsToCheck.some(col => rowData[col]);

      if (hasData) {
        lastDataRow = row;
        break;
      }
    }

    const activeData = confirmedData.slice(0, lastDataRow + 1);
    console.log(`  📊 Using ${activeData.length} non-blank rows for Claude analysis`);

    // Fetch tolerances here - needed by both the pre-check and the prompt builder below
    const tolerances = await getToleranceValues(sheets, alert.masterSheetId || alert.clientId);

    // Extract invoice details - declared here so they're available to both the
    // pre-check block and the prompt builder below (avoids temporal dead zone in prod build)
    const invoiceAmount = parseFloat(alert.summary?.amount) || 0;
    const invoiceRef = alert.summary?.invoiceNo || '(unmatched)';
    const invoiceClient = alert.summary?.client || '';
    const invoiceJob = alert.summary?.job || '';
    const sentDate = alert.summary?.sentDate || '';
    const invoiceStatus = alert.summary?.status || '';
    // invoiceAmtForMatch declared here (uses totalExclVAT from Confirmed pre-check
    // if available, else falls back to invoiceAmount) so Tier 1/Tier 2 can access it
    // regardless of whether isMissingInvoice's block executes.
    let invoiceAmtForMatch = invoiceAmount;
    const datePaid = alert.summary?.datePaid || '';

    // Date tolerance: ±invoiceMonthsTolerance months from invoice sent date.
    // Same reasoning as invoiceAmtForMatch above - moved here 20 Aug 2026 from
    // inside the isMissingInvoice block below, which Tier 1/2 (further down,
    // a SIBLING scope, not a child of that block) also needs this for. The
    // original placement meant every accept-option call touching the
    // "name match" Tier 2 path threw a ReferenceError at runtime (confirmed via
    // Babel's own scope resolution during a full-codebase sweep, not just an
    // ESLint guess) - a plain syntax check can't catch an undefined-reference
    // error since it's runtime-only, so this had been silently broken since it
    // was first added.
    const invMonthsTol = Number(tolerances.invoiceMonthsTolerance) || 2;
    const invSentDateParsed = parseSheetOrJsDate_(sentDate);
    const dateWithinTolerance = (slotDateStr) => {
          recommendedActions: [
            "Mark this discrepancy as ignored - no changes will be made to either system",
          ],
        },
      ];

      const fallbackSummary = alert.summary?.summary || `Invoice ${invoiceNo} (£${grossAmount.toFixed(2)})`;
      if (memoryRow) {
        await updateAlertMemoryRow(sheets, automationCommanderSheetId, memoryRow.rowIndex, {
          ...memoryRow, cachedOptionsJSON: JSON.stringify(fallbackOptions),
        });
      } else {
        await appendAlertMemoryRow(sheets, automationCommanderSheetId, {
          fingerprintHash, alertType: "invoice", clientName: alert.clientName || "",
          alertSummary: fallbackSummary, cachedOptionsJSON: JSON.stringify(fallbackOptions), status: "cached",
        });
      }
      return res.status(200).json({ success: true, options: fallbackOptions, alertId: alert.rowNumber, previousIgnoreReason });
    }

    // ── Missing invoice - existing Claude path ─────────────────────────
    console.log(`  Fetching Confirmed tab from CLIENT sheet ${alert.clientId.substring(0, 16)}...`);

    let confirmedData = [];
    if (sharedData && sharedData.confirmedDataWide) {
      confirmedData = sharedData.confirmedDataWide;
      console.log(`  ✓ Used cached Confirmed data (${confirmedData.length} rows)`);
    } else {
      const confirmedResponse = await withRetry(() => sheets.spreadsheets.values.get({
        spreadsheetId: alert.clientId,
        range: "Confirmed!A1:CR5000",
      }));
      confirmedData = confirmedResponse.data.values || [];
    }

    console.log(`  📊 Loaded ${confirmedData.length} rows of job data`);

    // Find last non-blank row
    let lastDataRow = 1;
    for (let row = confirmedData.length - 1; row > 0; row--) {
      const rowData = confirmedData[row] || [];
      // A:G (0-6), R (17), AG:AM (32-38), AP:BJ (41-61), BX:CR (75-94)
      const colsToCheck = [
        0, 1, 2, 3, 4, 5, 6, 17,
        32, 33, 34, 35, 36, 37, 38,
        41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61,
        75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89, 90, 91, 92, 93, 94
      ];
      const hasData = colsToCheck.some(col => rowData[col]);

      if (hasData) {
        lastDataRow = row;
        break;
      }
    }

    const activeData = confirmedData.slice(0, lastDataRow + 1);
    console.log(`  📊 Using ${activeData.length} non-blank rows for Claude analysis`);

    // Fetch tolerances here - needed by both the pre-check and the prompt builder below
    const tolerances = await getToleranceValues(sheets, alert.masterSheetId || alert.clientId);

    // Extract invoice details - declared here so they're available to both the
    // pre-check block and the prompt builder below (avoids temporal dead zone in prod build)
    const invoiceAmount = parseFloat(alert.summary?.amount) || 0;
    const invoiceRef = alert.summary?.invoiceNo || '(unmatched)';
    const invoiceClient = alert.summary?.client || '';
    const invoiceJob = alert.summary?.job || '';
    const sentDate = alert.summary?.sentDate || '';
    const invoiceStatus = alert.summary?.status || '';
    // invoiceAmtForMatch declared here (uses totalExclVAT from Confirmed pre-check
    // if available, else falls back to invoiceAmount) so Tier 1/Tier 2 can access it
    // regardless of whether isMissingInvoice's block executes.
    let invoiceAmtForMatch = invoiceAmount;
    const datePaid = alert.summary?.datePaid || '';

    // Date tolerance: ±invoiceMonthsTolerance months from invoice sent date.
    // Same reasoning as invoiceAmtForMatch above - moved here 20 Aug 2026 from
    // inside the isMissingInvoice block below, which Tier 1/2 (further down,
    // a SIBLING scope, not a child of that block) also needs this for. The
    // original placement meant every accept-option call touching the
    // "name match" Tier 2 path threw a ReferenceError at runtime (confirmed via
    // Babel's own scope resolution during a full-codebase sweep, not just an
    // ESLint guess) - a plain syntax check can't catch an undefined-reference
    // error since it's runtime-only, so this had been silently broken since it
    // was first added.
    const invMonthsTol = Number(tolerances.invoiceMonthsTolerance) || 2;
    const invSentDateParsed = parseSheetOrJsDate_(sentDate);
    const dateWithinTolerance = (slotDateStr) => {
      if (!invSentDateParsed || !slotDateStr) return null; // null = unknown (no date to compare)
      const slotDate = parseSheetOrJsDate_(slotDateStr);
      if (!slotDate) return null;
      return monthsWithinTolerance_(invSentDateParsed, slotDate, invMonthsTol);
    };

    // Days to pay: if Paid, calculate from sentDate → datePaid; otherwise use DataChgAlert!B52
    let daysToPayValue = tolerances.defaultDaysToPay;
    if (invoiceStatus.toLowerCase() === 'paid' && sentDate && datePaid) {
      try {
        const parseDate = (d) => {
          const months = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
          const parts = d.split(/[-\/]/);
          if (parts.length === 3) {
            const monthNum = months[parts[1]?.toLowerCase()?.substring(0, 3)];
            if (monthNum !== undefined) {
              const year = parts[2].length === 2 ? 2000 + parseInt(parts[2]) : parseInt(parts[2]);
              return new Date(year, monthNum, parseInt(parts[0]));
            }
            if (parts[0].length === 4) return new Date(parseInt(parts[0]), parseInt(parts[1]) - 1, parseInt(parts[2]));
            return new Date(parseInt(parts[2]), parseInt(parts[1]) - 1, parseInt(parts[0]));
          }
          return new Date(d);
        };
        const sent = parseDate(sentDate);
        const paid = parseDate(datePaid);
        const diffDays = Math.round((paid - sent) / (1000 * 60 * 60 * 24));
        if (diffDays > 0) daysToPayValue = diffDays;
      } catch (e) {
        console.log(`  ⚠️ Could not calculate days to pay from dates: ${e.message}`);
      }
    }

    // ── Pre-check: fuzzy client matching + amount/date slot sweep ─────────
    // Two independent matching signals are computed before sending to Claude:
    //
    // Signal A - Fuzzy client name match: checks whether any Confirmed tab client
    //   name is plausibly the same entity as the invoice client name, using:
    //   - noise-word stripping (ltd, limited, plc, inc, llc, the, and, &, group, co)
    //   - normalisation (punctuation, whitespace, case)
    //   - word-overlap: any single meaningful word shared between names
    //   - abbreviation detection: initials of one name spell the other
    //
    // Signal B - Amount + date sweep of non-real slots (blank ref OR MANUAL-INV):
    //   - Amount tolerance: max(£5, 1%) domestic, 10% foreign (mirrors GAS automation)
    //   - Date tolerance: ±invoiceMonthsTolerance months
    //   - Only considers slots with no real invoice reference (available placeholders)
    //
    // Outcomes:
    //   - Signal A found, Signal B found → Claude receives full table + slot match candidates
    //   - Signal A found only           → Claude receives full table (existing flow)
    //   - Signal A NOT found, Signal B found → Claude receives slot match candidates only
    //   - Neither found                 → hardcoded create_new (no Claude call)

    // Fetch primary currency (KeyInfo!B17) and retainer duration setting (KeyInfo!F18)
    let primaryCurrency = "GBP";
    let retainerDurationMode = "Raw date rounding";
    try {
      const keyInfoResp = await sheets.spreadsheets.values.batchGet({
        spreadsheetId: alert.clientId,
        ranges: ["KeyInfo!B17", "KeyInfo!F18"],
      });
      const vRanges = keyInfoResp.data?.valueRanges || [];
      primaryCurrency = String(vRanges[0]?.values?.[0]?.[0] || "GBP").trim().toUpperCase();
      retainerDurationMode = String(vRanges[1]?.values?.[0]?.[0] || "Raw date rounding").trim() || "Raw date rounding";
    } catch (e) {
      console.log(`  ⚠️ Could not read KeyInfo!B17/F18 - defaulting to GBP / Raw date rounding`);
    }

    const invoiceCurrency = String(alert.summary?.currency || "GBP").trim().toUpperCase();
    const isForeignCurrency = invoiceCurrency && invoiceCurrency !== primaryCurrency;
    console.log(`  Currency: invoice=${invoiceCurrency}, primary=${primaryCurrency}, foreign=${isForeignCurrency}`);

    // Amount tolerance: max(£5.00, 1%) domestic, 10% of invoice amount for foreign
    invoiceAmtForMatch = totalExclVAT > 0 ? totalExclVAT : invoiceAmount;
    const amtToleranceFn = (slotAmt) => {
      if (isForeignCurrency) {
        return Math.abs(slotAmt - invoiceAmtForMatch) <= invoiceAmtForMatch * 0.10;
      }
      // Domestic: max(£5.00, 1% of invoice amount) tolerance (compare in pennies to avoid float errors)
      const limitPence = Math.max(500, Math.round(Math.abs(invoiceAmtForMatch) * 100 * 0.01));
      return Math.abs(Math.round(slotAmt * 100) - Math.round(invoiceAmtForMatch * 100)) <= limitPence;
    };

    // Slot column definitions
    const INV_SLOT_DEFS = [
      { amtIdx: 41, refIdx: 42, sentIdx: 43, slotNum: 1, amtCol: "AP", refCol: "AQ", sentCol: "AR", daysCol: "AS", statusCol: "AT", rechCol: "AU", cmCol: "AV" },
      { amtIdx: 48, refIdx: 49, sentIdx: 50, slotNum: 2, amtCol: "AW", refCol: "AX", sentCol: "AY", daysCol: "AZ", statusCol: "BA", rechCol: "BB", cmCol: "BC" },
      { amtIdx: 55, refIdx: 56, sentIdx: 57, slotNum: 3, amtCol: "BD", refCol: "BE", sentCol: "BF", daysCol: "BG", statusCol: "BH", rechCol: "BI", cmCol: "BJ" },
    ];

    // slotMatches and candidateJobs declared here so Tier 1 and Tier 2 can access them regardless of isMissingInvoice
    let slotMatches = [];
    let clientFound = false;
    let candidateJobs = [];

    if (isMissingInvoice) {

      const alertClientStr = alert.summary?.client || invoiceClient;
      clientFound = alertClientStr && activeData.some(row =>
        fuzzyClientMatch_(alertClientStr, String(row[0] || ""))
      );
      console.log(`  Fuzzy client match for "${alertClientStr}": ${clientFound}`);

      // Group activeData into candidate jobs with parent + child rows
      // Universal Gate: Exclude any job whose revenue is fully invoiced by real invoices
      let cji = 1;
      while (cji < activeData.length) {
        const row = activeData[cji] || [];
        const client = String(row[0] || "").trim();
        const jobName = String(row[1] || "").trim();
        const code = String(row[2] || "").trim();
        const revRaw = String(row[32] || "").trim();
        const directCostsRaw = String(row[33] || "").trim();
        const vatYesNo = String(row[34] || "").trim();
        const projType = String(row[35] || "").trim();
        const startDate = String(row[37] || "").trim();
        const endDate = String(row[38] || "").trim();

        if (!client && !jobName) {
          cji++;
          continue;
        }

        const parentIdx = cji;
        const isRetainer = projType.toLowerCase().includes("retainer");
        const isVarRetainer = isVariableRetainerRow(row);
        const isFixedRetainer = isRetainer && !isVarRetainer;
        const jobRows = [{ row, sheetRow: cji + 1, isParent: true }];

        let cjNext = cji + 1;
        while (cjNext < activeData.length) {
          const nextRow = activeData[cjNext] || [];
          const nc = String(nextRow[0] || "").trim();
          const nj = String(nextRow[1] || "").trim();
          const nRev = String(nextRow[32] || "").trim();
          const nCode = String(nextRow[2] || "").trim();
          const nStart = String(nextRow[37] || "").trim();
          const nType = String(nextRow[35] || "").trim();

          const isExplicitChild = (nc.toLowerCase() === client.toLowerCase() && nj.toLowerCase() === jobName.toLowerCase()) && !nRev && !hasNonZeroMoney_(nextRow[17]) && !nCode && !nStart && !nType;
          const isInheritedChild = (!nc && !nj) && nextRow.some(cell => String(cell || "").trim() !== "");
          if (isExplicitChild || isInheritedChild) {
            jobRows.push({ row: nextRow, sheetRow: cjNext + 1, isParent: false });
            cjNext++;
          } else {
            break;
          }
        }
        cji = cjNext;

        let totalRealInvoiced = 0;
        let totalPlaceholderAmts = 0;
        const slots = [];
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

            const slotObj = {
              sheetRow: rNum,
              slotNum: sd.slotNum,
              amtCol: sd.amtCol,
              refCol: sd.refCol,
              sentCol: sd.sentCol,
              daysCol: sd.daysCol,
              statusCol: sd.statusCol,
              rechCol: sd.rechCol,
              cmCol: sd.cmCol,
              rawAmt,
              amt,
              ref,
              slotDate,
              isAuto,
              isManualPlaceholder,
              isManual,
              isReal,
              isEmpty,
            };
            slots.push(slotObj);
            if (!isReal) {
              nonRealSlots.push(slotObj);
            }
          }
        }

        const revParsed = parseFloat(revRaw.replace(/[£$€,\s]/g, "")) || 0;
        const rechargedParsed = parseFloat(String(row[17] || "").replace(/[£$€,\s]/g, "")) || 0;
        let jobRevenue = revParsed;
        if (isFixedRetainer) {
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
        const totalBillable = jobRevenue + rechargedParsed;
        const effectiveBillable = (totalBillable === 0 && (totalRealInvoiced + totalPlaceholderAmts) > 0)
          ? (totalRealInvoiced + totalPlaceholderAmts)
          : totalBillable;

        const uninvoicedRevenue = effectiveBillable - totalRealInvoiced;

        // Universal gate: exclude any job that does not have uninvoiced revenue
        // (for retainers, slight real-invoice variances must not block matching open placeholder slots)
        if (uninvoicedRevenue <= 0.01 && !isVarRetainer && !(isFixedRetainer && nonRealSlots.length > 0)) {
          continue;
        }

        // Must have at least one non-real slot available
        if (nonRealSlots.length === 0) {
          continue;
        }

        // Prioritise available slots:
        // 1. Manual placeholder matching within max(£5, 1%)
        // 2. Automatic placeholder (PLACE-INV-...) buffer
        // 3. Any remaining Manual placeholder outside max(£5, 1%)
        // 4. Completely Empty slot
        const prioritisedAvailSlot =
          nonRealSlots.find(s => s.isManualPlaceholder && amtToleranceFn(s.amt)) ||
          nonRealSlots.find(s => s.isAuto) ||
          nonRealSlots.find(s => s.isManualPlaceholder) ||
          nonRealSlots.find(s => s.isEmpty) ||
          nonRealSlots[0];

        candidateJobs.push({
          parentRowNum: parentIdx + 1,
          client,
          jobName,
          projectCode: code,
          revenue: revRaw || String(jobRevenue),
          revenueNum: effectiveBillable,
          feeRevenueNum: jobRevenue,
          rechargedExpensesNum: rechargedParsed,
          totalRealInvoiced,
          uninvoicedRevenue,
          directCosts: directCostsRaw,
          vatYesNo,
          projectRetainer: projType,
          startDate,
          endDate,
          isRetainer,
          isVariableRetainer: isVarRetainer,
          jobRows,
          slots,
          nonRealSlots,
          firstAvailSlot: prioritisedAvailSlot,
        });
      }

      console.log(`  ✓ Found ${candidateJobs.length} candidate job(s) with uninvoiced revenue > £0`);

      const checkInvJobDateWindow = (jobStartStr, jobEndStr) => {
        if (!invSentDateParsed || (!jobStartStr && !jobEndStr)) return false;
        const sDate = parseSheetOrJsDate_(jobStartStr);
        const eDate = parseSheetOrJsDate_(jobEndStr);
        if (!sDate && !eDate) return false;
        const targetM = invSentDateParsed.getFullYear() * 12 + invSentDateParsed.getMonth();
        const startM = sDate ? (sDate.getFullYear() * 12 + sDate.getMonth() - invMonthsTol) : targetM;
        const endM = eDate ? (eDate.getFullYear() * 12 + eDate.getMonth() + invMonthsTol) : targetM;
        return targetM >= Math.min(startM, endM) && targetM <= Math.max(startM, endM);
      };

      // Sweep amount-matched slots across candidateJobs (respects universal gate)
      // Order per job: Manual placeholders matching within max(£5, 1%) first, then Automatic placeholders (PLACE-INV)
      for (const job of candidateJobs) {
        const orderedSlotsForMatch = [
          ...job.nonRealSlots.filter(s => s.isManualPlaceholder),
          ...job.nonRealSlots.filter(s => !s.isManualPlaceholder),
        ];
        for (const slot of orderedSlotsForMatch) {
          if (slot.amt === 0) continue;
          const amtMatch = amtToleranceFn(slot.amt);
          if (!amtMatch) continue;
          const dateOk = slot.isAuto
            ? (dateWithinTolerance(slot.slotDate) || checkInvJobDateWindow(job.startDate, job.endDate))
            : dateWithinTolerance(slot.slotDate);
          slotMatches.push({
            rowNum: slot.sheetRow,
            parentRowNum: job.parentRowNum,
            jobRowNums: job.jobRows
              .filter(jr => jr.isParent || String(jr.row?.[0] || "").trim() !== "")
              .map(jr => jr.sheetRow),
            client: job.client,
            jobName: job.jobName,
            projectCode: job.projectCode,
            revenue: job.revenue,
            directCosts: job.directCosts,
            projectRetainer: job.projectRetainer,
            startDate: job.startDate,
            endDate: job.endDate,
            slotNum: slot.slotNum,
            slotAmt: slot.amt,
            slotDate: slot.slotDate,
            amtMatch: true,
            dateMatch: dateOk,
            amtCol: slot.amtCol,
            refCol: slot.refCol,
            sentCol: slot.sentCol,
            daysCol: slot.daysCol,
            statusCol: slot.statusCol,
            isManual: slot.isManual,
            isAuto: slot.isAuto,
            isManualPlaceholder: slot.isManualPlaceholder,
          });
        }
      }

      // Check job-level MANUAL-INV total matches across candidateJobs
      for (const job of candidateJobs) {
        const manualSlots = job.nonRealSlots.filter(s => s.isManual && s.amt > 0);
        if (manualSlots.length > 1) {
          const totalManual = manualSlots.reduce((s, sl) => s + sl.amt, 0);
          if (amtToleranceFn(totalManual)) {
            const firstSlot = manualSlots[0];
            const alreadyMatched = slotMatches.some(m => m.rowNum === firstSlot.sheetRow && m.slotNum === firstSlot.slotNum);
            if (!alreadyMatched) {
              const dateOk = dateWithinTolerance(firstSlot.slotDate);
              slotMatches.push({
                rowNum: firstSlot.sheetRow,
                parentRowNum: job.parentRowNum,
                jobRowNums: job.jobRows
                  .filter(jr => jr.isParent || String(jr.row?.[0] || "").trim() !== "")
                  .map(jr => jr.sheetRow),
                client: job.client,
                jobName: job.jobName,
                projectCode: job.projectCode,
                revenue: job.revenue,
                directCosts: job.directCosts,
                projectRetainer: job.projectRetainer,
                startDate: job.startDate,
                endDate: job.endDate,
                slotNum: firstSlot.slotNum,
                slotAmt: totalManual,
                slotDate: firstSlot.slotDate,
                amtMatch: true,
                dateMatch: dateOk,
                amtCol: firstSlot.amtCol,
                refCol: firstSlot.refCol,
                sentCol: firstSlot.sentCol,
                daysCol: firstSlot.daysCol,
                statusCol: firstSlot.statusCol,
                isManual: true,
                isJobTotalMatch: true,
                manualSlotsToClear: manualSlots.length,
              });
              console.log(`  Job-level MANUAL-INV total match: ${job.client} | ${job.jobName} - total £${totalManual} matches invoice £${invoiceAmtForMatch}`);
            }
          }
        }
      }

      const hasSlotMatches = slotMatches.length > 0;

      // ── Neither signal found → still send to Claude - it may find non-obvious matches
      // (e.g. different client name spelling, amount = fraction of job revenue, etc.)
      if (!clientFound && !hasSlotMatches) {
        console.log(`  No client match and no slot match - sending to Claude for non-obvious match detection`);
      }

      // ── Build slot match context block for Claude (if Signal B found) ──
      // Group matches by job (client + jobName) so Claude sees the COMPLETE picture
      // for each candidate job - all matching slots AND all other slots on the same job.
      // This prevents Claude treating parent and child rows as separate jobs.
      let slotMatchContext = "";
      if (hasSlotMatches) {
        // Group all slot matches by job key
        const jobGroups = new Map(); // key = "client||jobName"
        for (const m of slotMatches) {
          const key = `${m.client}||${m.jobName}`;
          if (!jobGroups.has(key)) {
            jobGroups.set(key, {
              client: m.client, jobName: m.jobName,
              projectCode: m.projectCode, revenue: m.revenue,
              matchingSlots: [], parentRow: null,
            });
          }
          jobGroups.get(key).matchingSlots.push(m);
        }

        // For each matched job, also collect ALL slots across ALL rows of that job
        // (parent + children) from activeData so Claude sees the full invoice picture
        const jobContextLines = [];
        for (const [key, group] of jobGroups) {
          const clientNorm = group.client.toLowerCase();
          const jobNorm = group.jobName.toLowerCase();

          // Find parent row (has revenue) and all child rows for this job
          const allJobRows = [];
          let parentRevenue = group.revenue;
          let parentStart = '', parentEnd = '', parentVAT = '', parentType = '';
          let parentRowNum = null;
          let lastCollectedRi = -1; // track last collected row index for contiguity check
          for (let ri = 1; ri < activeData.length; ri++) {
            const r = activeData[ri] || [];
            const rc = String(r[0] || "").trim().toLowerCase();
            const rj = String(r[1] || "").trim().toLowerCase();
            const directMatch = rc === clientNorm && rj === jobNorm;
            const hasAnyContent = r.some(cell => String(cell || "").trim() !== "");
            // Child row: blank client/job, has content, AND is contiguous with last collected row
            const childInherited = allJobRows.length > 0
              && !r[0] && !r[1]
              && hasAnyContent
              && ri === lastCollectedRi + 1; // must be immediately after last collected row
            if (!directMatch && !childInherited) {
              // If we've already found the parent and hit a non-matching, non-child row, stop
              if (parentRowNum !== null && !directMatch) break;
              continue;
            }
            const sheetRow = ri + 1; // activeData[0]=header=row1, ri=1→row2
            const hasRevenue = !!(String(r[32] || "").trim());
            if (directMatch && hasRevenue && parentRowNum === null) {
              parentRowNum = sheetRow;
              parentRevenue = String(r[32] || "").trim();
              parentStart = String(r[37] || "").trim();
              parentEnd = String(r[38] || "").trim();
              parentVAT = String(r[34] || "").trim();
              parentType = String(r[35] || "").trim();
            }
            allJobRows.push({ row: r, sheetRow, isParent: directMatch && hasRevenue });
            lastCollectedRi = ri;
          }

          // Build complete slot picture across all job rows
          const allSlotLines = [];
          for (const { row: r, sheetRow, isParent } of allJobRows) {
            const rowLabel = isParent ? "parent" : "child";
            const slotDefs = [
              { amtIdx: 41, refIdx: 42, sentIdx: 43, slotNum: 1 },
              { amtIdx: 48, refIdx: 49, sentIdx: 50, slotNum: 2 },
              { amtIdx: 55, refIdx: 56, sentIdx: 57, slotNum: 3 },
            ];
            for (const sd of slotDefs) {
              const ref = String(r[sd.refIdx] || "").trim();
              const rawAmt = r[sd.amtIdx];
              const slotDate = String(r[sd.sentIdx] || "").trim();
              const amt = rawAmt !== undefined && rawAmt !== "" ? parseFloat(String(rawAmt).replace(/[£$€,]/g, "")) || 0 : null;
              const isManual = isPlaceholderInvoice(ref);
              const isReal = ref && !isManual;
              const isEmpty = !ref && (amt === null || amt === 0);

              // Is this one of the backend-matched slots?
              const isMatched = group.matchingSlots.some(m => m.rowNum === sheetRow && m.slotNum === sd.slotNum);

              let slotDesc;
              if (isEmpty) {
                slotDesc = "(empty)";
              } else if (isReal) {
                slotDesc = `${ref} £${amt?.toFixed(2) || "?"} sent:${slotDate || "?"} [REAL - do not overwrite]`;
              } else if (isManual) {
                const manualAmtMatch = amt && Math.abs(amt - invoiceAmount) < 0.01;
                // Check if this is part of a job-total match (invoice covers full job revenue via multiple placeholder slots)
                const isJobTotalMatch = group.matchingSlots.some(m => m.isJobTotalMatch && m.rowNum === sheetRow && m.slotNum === sd.slotNum);
                const jobTotalNote = isJobTotalMatch ? ` ← INVOICE COVERS FULL JOB REVENUE - PLACE HERE AND CLEAR ALL OTHER PLACEHOLDER SLOTS` : (manualAmtMatch ? " ← AMOUNT MATCHES THIS INVOICE" : "");
                slotDesc = `${ref} £${amt?.toFixed(2) || "?"} sent:${slotDate || "?"} [placeholder${jobTotalNote}]`;
              } else {
                // Blank-ref placeholder - show explicit date comparison vs invoice sent date
                const dateResult = dateWithinTolerance(slotDate);
                let dateTag;
                if (!slotDate) {
                  dateTag = "no date recorded";
                } else if (invSentDateParsed && parseSheetOrJsDate_(slotDate)) {
                  const diffMonths = Math.abs((parseSheetOrJsDate_(slotDate) - invSentDateParsed) / (1000 * 60 * 60 * 24 * 30.4));
                  const direction = parseSheetOrJsDate_(slotDate) > invSentDateParsed ? "after" : "before";
                  if (diffMonths < 0.1) {
                    dateTag = `slot date ${slotDate} vs invoice ${sentDate} = EXACT MATCH`;
                  } else {
                    dateTag = `slot date ${slotDate} vs invoice ${sentDate} = ${diffMonths.toFixed(1)} months ${direction} invoice ${dateResult ? "✓ within tolerance" : "✗ outside tolerance"}`;
                  }
                } else {
                  dateTag = `slot date ${slotDate} (invoice sent: ${sentDate || "unknown"})`;
                }
                slotDesc = `[blank-ref placeholder] £${amt?.toFixed(2) || "?"} | ${dateTag}${isMatched ? " ← AMOUNT MATCHES THIS INVOICE" : ""}`;
              }
              allSlotLines.push(`    Row ${sheetRow} (${rowLabel}) Inv${sd.slotNum}: ${slotDesc}`);
            }
          }

          const matchCount = group.matchingSlots.length;
          const bestDateMatch = group.matchingSlots.some(m => m.dateMatch === true);
          const toleranceNote = isForeignCurrency
            ? `10% foreign currency tolerance`
            : `max(£5, 1%) domestic tolerance`;

          jobContextLines.push(
            `JOB: ${group.client} | ${group.jobName}${group.projectCode ? ` (${group.projectCode})` : ""} | Revenue: ${parentRevenue}${parentType ? ` | Type: ${parentType}` : ""}${parentStart ? ` | ${parentStart}→${parentEnd}` : ""}
  Dashboard client name: "${group.client}" | Invoice client name: "${alertClientStr}"${group.client.toLowerCase() !== alertClientStr.toLowerCase() ? ` ← NAMES DIFFER - if you recommend this job, also write "${alertClientStr}" to col A of ALL rows for this job (rows: ${allJobRows.map(r => r.sheetRow).join(", ")})` : " ← names match"}
  ${matchCount} slot(s) with amount matching invoice £${invoiceAmtForMatch.toFixed(2)} (${toleranceNote}) - date ${bestDateMatch ? "✓ at least one slot within tolerance" : "✗ no slot within date tolerance"}
  ALL SLOTS FOR THIS JOB (${allJobRows.length} row${allJobRows.length > 1 ? "s" : ""} = ${allJobRows.length * 3} slots total - parent + child rows combined):
${allSlotLines.join("\n")}`
          );
        }

        const toleranceHeader = isForeignCurrency
          ? `(Foreign currency - ${invoiceCurrency} vs primary ${primaryCurrency} - amount tolerance 10%)`
          : `(Domestic currency - amount tolerance max(£5, 1%), date tolerance ±${invMonthsTol} months)`;

        slotMatchContext = `
PLACEHOLDER SLOT MATCHES - PRE-COMPUTED BY BACKEND ${toleranceHeader}:
The backend found non-real invoice slots whose amounts match this invoice within tolerance.
CRITICAL: Parent and child rows below belong to the SAME JOB - treat them as a single unit with up to ${3 * (slotMatches[0] ? (jobGroups.get(`${slotMatches[0].client}||${slotMatches[0].jobName}`)?.matchingSlots?.length || 1) : 1)} slots total.
Invoice amount to place: £${invoiceAmtForMatch.toFixed(2)}, sent date: ${sentDate || "unknown"}

${jobContextLines.join("\n\n")}

INSTRUCTIONS FOR USING THESE MATCHES:
- Slots marked "← AMOUNT MATCHES THIS INVOICE" are the backend-confirmed candidates
- Slots marked "← INVOICE COVERS FULL JOB REVENUE - PLACE HERE AND CLEAR ALL OTHER PLACEHOLDER SLOTS" mean the invoice amount equals the total of all placeholders on this job. In this case: place the invoice in that slot (slot 1), write all 5 invoice fields to it, and clear ALL other placeholder slots on this job (write blank to all 5 fields of each remaining placeholder slot).
- A slot with both amount match AND date match (✓) is the most likely target
- A slot with amount match but date mismatch (✗) is still a valid option, with lower confidence - state the actual date difference
- NEVER describe a date-tolerance match as "exact" - state the actual difference in months
- The job's total revenue is split across ALL slots (parent + child rows combined)
- When recommending a slot, use the actual sheet row number shown (e.g. Row 263 or Row 264)
- CLIENT NAME MISMATCH: If the dashboard client name and invoice client name differ (marked "← NAMES DIFFER"), you MUST include writes of the invoice client name to column A of ALL rows for that job as part of recommendedActions - the accounting system name is authoritative`;
      }

      // Inject both signals into the prompt via a pre-analysis block that Claude receives
      // alongside (or instead of) the full confirmed tab table.
      // Store on a variable that the prompt builder below will pick up.
      // We set a flag so the prompt knows to include the slot match section.
      alert._preAnalysis = {
        clientFound,
        hasSlotMatches,
        slotMatchContext,
        isForeignCurrency,
        invoiceCurrency,
        primaryCurrency,
      };
    }

    // ── TIER 1: Single slot match within tolerance - generate option without Claude ─
    // Conditions: exactly one slot match, amount within tolerance (max(£5, 1%)), date within
    // tolerance, not a job-total MANUAL-INV scenario (those need clearing logic).
    // Client name must match (clientFound). If any condition fails → Tier 2 (Claude).
    const tier1PreAnalysis = alert._preAnalysis || {};
    const tier1Eligible = (
      tier1PreAnalysis.hasSlotMatches &&
      tier1PreAnalysis.clientFound &&
      slotMatches.length === 1 &&
      slotMatches[0].dateMatch &&
      !slotMatches[0].isJobTotalMatch &&
      !tier1PreAnalysis.isForeignCurrency
    );

    if (tier1Eligible) {
      const m = slotMatches[0];
      const slotColLetter = m.amtCol; // e.g. "AP"
      const refColLetter = m.refCol;
      const sentColLetter = m.sentCol;
      const daysColLetter = m.daysCol;
      const statColLetter = m.statusCol;
      const rowNum = m.rowNum;
      const slotNum = m.slotNum;
      const isManual = m.isManual;
      const slotLabel = `${m.client} - ${m.jobName} (Row ${rowNum} Slot ${slotNum})`;
      const slotDesc = isManual ? "replacing placeholder" : "replacing the blank placeholder";
      console.log(`  ✅ Tier 1 match - generating option without Claude: ${slotLabel}`);

      const parentRow = m.parentRowNum || rowNum;
      const tier1InvClient = String(alert.summary?.client || invoiceClient || alert.data?.accounting?.[0] || "").trim();
      const tier1RecActions = [
        `Place invoice ${invoiceRef} (£${invoiceAmtForMatch.toFixed(2)}) in invoice slot ${slotNum} of the ${m.client} ${m.jobName} ${isManual ? "project, " + slotDesc : "job"}`,
        [
          `write ${invoiceAmtForMatch.toFixed(2)} to ${slotColLetter}${rowNum} (invoice ${slotNum} amount)`,
          `write ${invoiceRef} to ${refColLetter}${rowNum} (invoice ${slotNum} reference)`,
          `write ${sentDate || ""} to ${sentColLetter}${rowNum} (invoice ${slotNum} sent date)`,
          `write ${daysToPayValue || 30} to ${daysColLetter}${rowNum} (invoice ${slotNum} days to pay)`,
          `write ${invoiceStatus || "Sent"} to ${statColLetter}${rowNum} (invoice ${slotNum} status)`,
        ].join(", "),
      ];
      if (tier1InvClient && tier1InvClient.toLowerCase() !== String(m.client || "").trim().toLowerCase()) {
        const targetClientRows = m.jobRowNums?.length ? m.jobRowNums : [parentRow];
        tier1RecActions.push(
          targetClientRows.map(r => `write "${tier1InvClient.replace(/"/g, "'")}" to A${r}`).join(", ")
        );
      }

      const isExactTier1Amt = Math.abs(Math.round((m.slotAmt || 0) * 100) - Math.round(invoiceAmtForMatch * 100)) <= 5;
      const tier1Option = {
        optionId: 1,
        title: `Place in ${m.client} - ${m.jobName} - ${isExactTier1Amt ? "exact amount match" : "amount match"}, ${isManual ? "replacing placeholder" : "date match"}`,
        matchType: "existing_job",
        jobRow: parentRow,
        jobName: m.jobName,
        jobRevenue: m.revenue,
        targetRowNum: rowNum,
        targetSlotType: "invoice",
        targetSlotNum: slotNum,
        jobDetails: {
          clientName: m.client,
          jobName: m.jobName,
          projectCode: m.projectCode,
          revenue: m.revenue,
          directCosts: m.directCosts || "£0",
          projectRetainer: m.projectRetainer,
          startDate: m.startDate,
          endDate: m.endDate,
          rowNum: parentRow,
        },
        matchAnalysis: {
          matchConfidence: "High",
          reasonForChoice: `${isExactTier1Amt ? `Amount exact match (£${invoiceAmtForMatch.toFixed(2)})` : `Amount match within tolerance (invoice £${invoiceAmtForMatch.toFixed(2)} vs slot £${Number(m.slotAmt || 0).toFixed(2)})`}. Client name match (${m.client}). Invoice sent ${sentDate} vs slot date ${m.slotDate} - within tolerance.`,
          discrepancies: "None",
        },
        recommendedActions: tier1RecActions,
        slotBreakdown: { lines: [`Row ${rowNum} Slot ${slotNum}: ${invoiceRef} £${invoiceAmtForMatch.toFixed(2)} ← this invoice`], correctedTotal: `£${invoiceAmtForMatch.toFixed(2)}`, currentRevenue: `£${m.revenue || 0}` },
      };

      tier1Option.jobRowsData = await fetchJobRowsForDisplay(
        sheets, alert.clientId, "Confirmed", parentRow,
        { type: "invoice", rowNum, slotNum },
        sharedData
      );

      const tier1Summary = `Invoice ${invoiceRef} ${m.client} - ${m.jobName}`;
      await ensureAlertMemoryTab(sheets, automationCommanderSheetId);
      const memRowsTier1 = await readAlertMemory(sheets, automationCommanderSheetId);
      const memRowTier1 = findMemoryRow(memRowsTier1, fingerprintHash);
      if (memRowTier1) {
        await updateAlertMemoryRow(sheets, automationCommanderSheetId, memRowTier1.rowIndex, { ...memRowTier1, cachedOptionsJSON: JSON.stringify([tier1Option]) });
      } else {
        await appendAlertMemoryRow(sheets, automationCommanderSheetId, { fingerprintHash, alertType: "invoice", clientName: alert.clientName || "", alertSummary: tier1Summary, cachedOptionsJSON: JSON.stringify([tier1Option]), status: "cached" });
      }
      await syncRefreshedAlertOptionsToRedis_(alert, fingerprintHash, [tier1Option]);
      return res.status(200).json({ success: true, options: [tier1Option], alertId: alert.rowNumber, previousIgnoreReason });
    }

    // ── TIER 2: System-generated options (ambiguous, no match, or foreign currency) ─
    // If forceAI is set, send the full Confirmed tab to Claude as before.
    if (req.body.forceAI === true) {
      console.log("  🤖 forceAI=true - using Claude for invoice options");
      // Build compact confirmed tab summary for Claude
      const aiInvRows = activeData.slice(0, Math.min(activeData.length, 200)).map((row, ridx) => {
        const inv1 = `${row[42] || "(empty)"} £${row[41] || "?"} sent:${row[43] || "?"}`;
        const inv2 = `${row[49] || "(empty)"} £${row[48] || "?"} sent:${row[50] || "?"}`;
        const inv3 = `${row[56] || "(empty)"} £${row[55] || "?"} sent:${row[57] || "?"}`;
        return `Row ${ridx + 1} | ${row[0] || ""} | ${row[1] || ""} | Rev:${row[32] || ""} | Inv1:${inv1} | Inv2:${inv2} | Inv3:${inv3}`;
      }).join("\n");
      const aiInvPrompt = `You are a financial reconciliation assistant. Place this invoice into the correct slot in the Confirmed tab.
Invoice: #${invoiceNo}, Amount excl VAT: £${totalExclVAT}, Gross: £${grossAmount}, Sent: ${invSentDate}, Status: ${invStatus}
Client: ${invClient}, Job description: ${invJob}
${alert._preAnalysis?.slotMatchContext || "No pre-computed slot matches."}
Confirmed tab (first 200 rows):
${aiInvRows}
Return a JSON array of options. Each option: optionId, title, matchType (existing_job|info), jobRow, jobName, jobRevenue, matchAnalysis (matchConfidence, amountMatch, dateRangeMatch, reasonForChoice, discrepancies), recommendedActions (array of strings), slotBreakdown.`;
      const aiInvMsg = await anthropic.messages.create({ model: "claude-sonnet-4-6", max_tokens: 4000, messages: [{ role: "user", content: aiInvPrompt }] });
      await logClaudeUsage_(sheets, automationCommanderSheetId, alert.clientName || "", "invoice", aiInvMsg.usage?.input_tokens || 0, aiInvMsg.usage?.output_tokens || 0).catch(() => { });
      let aiInvOptions = [];
      try {
        const rawInv = aiInvMsg.content[0].type === "text" ? aiInvMsg.content[0].text : "";
        const cleanInv = rawInv.replace(/```json/g, "").replace(/```/g, "").trim();
        const arrInv = cleanInv.slice(cleanInv.indexOf("["), cleanInv.lastIndexOf("]") + 1);
        aiInvOptions = JSON.parse(arrInv);
        if (!Array.isArray(aiInvOptions)) aiInvOptions = [aiInvOptions];
      } catch (e) { aiInvOptions = [{ optionId: 1, title: "AI response could not be parsed", matchType: "info", recommendedActions: [] }]; }
      const aiInvSummary = `Invoice ${invoiceRef} ${invClient} - ${invJob}`;
      if (memoryRow) { await updateAlertMemoryRow(sheets, automationCommanderSheetId, memoryRow.rowIndex, { ...memoryRow, cachedOptionsJSON: JSON.stringify(aiInvOptions) }); }
      else { await appendAlertMemoryRow(sheets, automationCommanderSheetId, { fingerprintHash, alertType: "invoice", clientName: alert.clientName || "", alertSummary: aiInvSummary, cachedOptionsJSON: JSON.stringify(aiInvOptions), status: "cached" }); }
      return res.status(200).json({ success: true, options: aiInvOptions, alertId: alert.rowNumber, previousIgnoreReason });
    }
    // ── Tier 2 (System candidate ranking) ────────────────────────────────
    // Signals:
    // - Signal A: Client/job name fuzzy overlap, with amount-matched placeholder slots (or job-level total match)
    // - Signal B: Client name match for a job that has uninvoiced revenue (targeting the first available non-real slot)
    // - Signal C: Amount-matched placeholder slots (or job-level total match) without client/job name match
    // Priority order: Exact/partial client match -> Budget fit -> Date proximity -> Job recency
    // Limit: strictly top 2 options maximum

    // Noise-word stripping for job name matching
    const INV_NOISE = new Set(["ltd", "limited", "plc", "inc", "llc", "llp", "the", "and", "&",
      "group", "co", "corp", "corporation", "holdings", "international", "uk", "us",
      "solutions", "services", "consulting", "consultancy", "project", "projects"]);
    const normInvWords = s => String(s || "").toLowerCase()
      .replace(/['"\-.,()/#]/g, " ").replace(/\s+/g, " ").trim()
      .split(" ").filter(w => w.length > 1 && !INV_NOISE.has(w));

    const effectiveInvClient = alert.summary?.client || invoiceClient || invClient || "";
    const effectiveInvJob = alert.summary?.job || invoiceJob || invJob || "";

    const invJobWords = normInvWords(effectiveInvJob);
    const invClientWords = normInvWords(effectiveInvClient);

    const tier2Options = [];
    const seenJobKeys = new Set();

    for (const job of candidateJobs) {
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

      // Preference is given to Manual placeholders matching within max(£5, 1%) first, then Automatic placeholders matching within max(£5, 1%)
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

      // Classify signal
      let signalType = null;
      let targetSlot = null;

      if (isAmountMatch && hasNameOverlap) {
        signalType = "Signal A";
        targetSlot = matchingSlot;
      } else if (!isAmountMatch && hasClientMatch) {
        signalType = "Signal B";
        targetSlot = job.firstAvailSlot; // First available non-real slot
      } else if (isAmountMatch && !hasNameOverlap) {
        signalType = "Signal C";
        targetSlot = matchingSlot;
      } else {
        // Disqualified: neither amount match nor client name match
        continue;
      }

      const jobKey = `${job.parentRowNum}-${job.client}-${job.jobName}`;
      if (seenJobKeys.has(jobKey)) continue;
      seenJobKeys.add(jobKey);

      // Budget fit check: new total <= job revenue
      const newTotal = job.totalRealInvoiced + invoiceAmtForMatch;
      const budgetFits = job.revenueNum === 0 || newTotal <= (job.revenueNum + 0.01);

      // Date proximity check
      const targetDate = targetSlot.slotDate;
      const dateMatch = dateWithinTolerance(targetDate);
      let dateDiffMs = null;
      if (invSentDateParsed && targetDate) {
        const parsedTargetDate = parseSheetOrJsDate_(targetDate);
        if (parsedTargetDate) {
          dateDiffMs = Math.abs(parsedTargetDate.getTime() - invSentDateParsed.getTime());
        }
      }

      const isManual = targetSlot.isManual;
      const slotDesc = isManual ? "replacing placeholder" : (targetSlot.isEmpty ? "empty slot" : "replacing blank placeholder");
      const dateNote = dateMatch === true
        ? `Invoice sent ${sentDate}, slot date ${targetDate} - within tolerance`
        : (targetDate ? `Invoice sent ${sentDate}, slot date ${targetDate} - outside date tolerance` : "No slot date recorded");

      let optTitle = "";
      let optExplanation = "";
      let confidence = "Medium";

      if (job.isVariableRetainer && (signalType === "Signal A" || signalType === "Signal B")) {
        confidence = dateMatch ? "High" : "Medium";
        if (job.totalRealInvoiced === 0) {
          optTitle = `Attach to ${job.client} - ${job.jobName} and update monthly revenue (£${job.feeRevenueNum.toFixed(2)} → £${invoiceAmtForMatch.toFixed(2)})`;
          optExplanation = `Variable retainer month matches client and period. Attaching invoice replaces the base forecast and updates monthly revenue to £${invoiceAmtForMatch.toFixed(2)}.`;
        } else {
          optTitle = `Add as extra invoice on ${job.client} - ${job.jobName} and increase monthly revenue (+£${invoiceAmtForMatch.toFixed(2)})`;
          optExplanation = `Month already has £${job.totalRealInvoiced.toFixed(2)} invoiced. Adding this invoice increases monthly revenue to £${newTotal.toFixed(2)}.`;
        }
      } else if (signalType === "Signal A") {
        confidence = dateMatch ? "High" : "Medium";
        if (isJobTotalMatch) {
          optTitle = `Place in ${job.client} - ${job.jobName} - covers full job revenue, replacing placeholders`;
          optExplanation = `Invoice amount (£${invoiceAmtForMatch.toFixed(2)}) matches total placeholder slots across job. Placing in slot ${targetSlot.slotNum} (Row ${targetSlot.sheetRow}) and clearing other placeholders.`;
        } else {
          optTitle = `Place in ${job.client} - ${job.jobName} - amount match, ${slotDesc}`;
          optExplanation = `Invoice amount £${invoiceAmtForMatch.toFixed(2)} matches slot £${targetSlot.amt.toFixed(2)}. ${dateNote}.`;
        }
      } else if (signalType === "Signal B") {
        confidence = dateMatch ? "Medium" : "Low";
        const amtDiffNote = targetSlot.amt > 0 ? `, slot is £${targetSlot.amt.toFixed(2)}` : "";
        optTitle = `Place in ${job.client} - ${job.jobName} - client match, ${targetSlot.isManual ? "placeholder" : "blank placeholder"}${amtDiffNote}`;
        optExplanation = `Client name matches invoice. Job has £${job.uninvoicedRevenue.toFixed(2)} uninvoiced revenue. Placing in first available slot ${targetSlot.slotNum} (Row ${targetSlot.sheetRow}).`;
      } else {
        // Signal C
        confidence = "Low";
        optTitle = `Place in ${job.client} - ${job.jobName} - amount match (unmatched client name), ${slotDesc}`;
        optExplanation = `Invoice amount £${invoiceAmtForMatch.toFixed(2)} matches slot £${targetSlot.amt.toFixed(2)}, but client name differs (${job.client} vs ${effectiveInvClient || "invoice client"}).`;
      }

      const slotLines = [`Row ${targetSlot.sheetRow} Slot ${targetSlot.slotNum}: ${invoiceRef} £${invoiceAmtForMatch.toFixed(2)} ← this invoice`];
      const revPrefix = job.rechargedExpensesNum > 0
        ? `Billable budget: £${job.revenueNum.toFixed(2)} (£${job.feeRevenueNum.toFixed(2)} fee + £${job.rechargedExpensesNum.toFixed(2)} recharged)`
        : `Revenue: £${job.revenueNum.toFixed(2)}`;
      const revLine = job.revenueNum > 0
        ? `${revPrefix} | Invoiced to date (real): £${job.totalRealInvoiced.toFixed(2)} | New total: £${newTotal.toFixed(2)} | Remaining: £${(job.revenueNum - newTotal).toFixed(2)}`
        : `Revenue: unknown`;

      const recActions = [
        `Place invoice ${invoiceRef} (£${invoiceAmtForMatch.toFixed(2)}) in ${job.client} - ${job.jobName} slot ${targetSlot.slotNum} (Row ${targetSlot.sheetRow}), ${slotDesc}`,
        [
          `write ${invoiceAmtForMatch.toFixed(2)} to ${targetSlot.amtCol}${targetSlot.sheetRow}`,
          `write ${invoiceRef} to ${targetSlot.refCol}${targetSlot.sheetRow}`,
          `write ${sentDate || ""} to ${targetSlot.sentCol}${targetSlot.sheetRow}`,
          `write ${daysToPayValue || 30} to ${targetSlot.daysCol}${targetSlot.sheetRow}`,
          `write ${invoiceStatus || "Sent"} to ${targetSlot.statusCol}${targetSlot.sheetRow}`,
        ].join(", "),
      ];

      if (isJobTotalMatch) {
        for (const s of job.nonRealSlots) {
          if (s.sheetRow === targetSlot.sheetRow && s.slotNum === targetSlot.slotNum) continue;
          if (s.isManual || s.amt > 0) {
            recActions.push([
              `write "" to ${s.amtCol}${s.sheetRow}`,
              `write "" to ${s.refCol}${s.sheetRow}`,
              `write "" to ${s.sentCol}${s.sheetRow}`,
              `write "" to ${s.daysCol}${s.sheetRow}`,
              `write "" to ${s.statusCol}${s.sheetRow}`,
              `write "" to ${s.rechCol}${s.sheetRow}`,
              `write "" to ${s.cmCol}${s.sheetRow}`,
            ].join(", "));
          }
        }
      }

      const tier2InvClient = String(effectiveInvClient || "").trim();
      if (tier2InvClient && tier2InvClient.toLowerCase() !== String(job.client || "").trim().toLowerCase()) {
        const targetClientRows = (job.jobRows || [])
          .filter(jr => jr.isParent || String(jr.row?.[0] || "").trim() !== "")
          .map(jr => jr.sheetRow);
        if (targetClientRows.length > 0) {
          recActions.push(
            targetClientRows.map(r => `write "${tier2InvClient.replace(/"/g, "'")}" to A${r}`).join(", ")
          );
        }
      }

      tier2Options.push({
        optionId: tier2Options.length + 1,
        title: optTitle,
        actionButtonText: "Place invoice in job",
        matchType: "existing_job",
        jobRow: job.parentRowNum,
        jobName: job.jobName,
        jobRevenue: job.revenue,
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
          rowNum: job.parentRowNum,
        },
        matchingDetails: {
          unmatchedJobSummary: {
            clientName: effectiveInvClient,
            jobName: job.jobName,
            projectCode: "",
            revenue: String(job.revenue || ""),
            startDate: job.startDate || "",
            endDate: "",
            likelihood: "",
          },
          matchedJobDetails: {
            clientName: job.client,
            jobName: job.jobName,
            projectCode: job.projectCode,
            revenue: job.revenue,
            startDate: job.startDate || "",
            endDate: "",
          },
        },
        matchAnalysis: {
          matchConfidence: confidence,
          amountMatch: isAmountMatch ? `YES - invoice £${invoiceAmtForMatch.toFixed(2)} matches slot £${targetSlot.amt.toFixed(2)} (within tolerance)` : `NO - invoice is £${invoiceAmtForMatch.toFixed(2)}${targetSlot.amt > 0 ? `, slot is £${targetSlot.amt.toFixed(2)}` : ""}`,
          dateRangeMatch: dateMatch === null ? (targetDate ? "UNKNOWN" : "N/A") : (dateMatch ? "YES" : "PARTIAL - outside date tolerance"),
          projectCodeMatch: "N/A",
          reasonForChoice: optExplanation,
          discrepancies: dateMatch ? "None" : `Date outside tolerance: ${dateNote}`,
          whyItDidntAutoMatch: "Multiple slot matches, client mismatch, or foreign currency - system presented candidate options",
        },
        recommendedActions: recActions,
        slotBreakdown: { lines: slotLines, correctedTotal: `£${newTotal.toFixed(2)}`, currentRevenue: `£${job.revenueNum.toFixed(2)}`, revLine },
        _signalType: signalType,
        _clientRank: clientRank,
        _rankStartDate: job.startDate || "",
        _rankBudgetFits: budgetFits,
        _rankDateMatch: dateMatch === true,
        _dateDiffMs: dateDiffMs,
      });
    }

    // Rank options: Exact/partial client match -> Budget fit -> Date proximity -> Job recency
    const parseRankDate = (d) => {
      if (!d) return null;
      const MONTHS_MAP = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
      const m = String(d).match(/^(\d{1,2})-([A-Za-z]{3})-(\d{2,4})$/);
      if (!m) return null;
      const mIdx = MONTHS_MAP[m[2].toLowerCase()];
      if (mIdx === undefined) return null;
      const yr = m[3].length === 2 ? 2000 + parseInt(m[3]) : parseInt(m[3]);
      return new Date(yr, mIdx, parseInt(m[1])).getTime();
    };

    tier2Options.sort((a, b) => {
      // 1. Exact or partial client match (highest priority)
      if (a._clientRank !== b._clientRank) {
        return b._clientRank - a._clientRank;
      }
      // 2. Budget fit - options that don't exceed job revenue come first
      if (a._rankBudgetFits !== b._rankBudgetFits) {
        return a._rankBudgetFits ? -1 : 1;
      }
      // 3. Date proximity
      if (a._rankDateMatch !== b._rankDateMatch) {
        return a._rankDateMatch ? -1 : 1;
      }
      if (a._dateDiffMs !== null && b._dateDiffMs !== null && a._dateDiffMs !== b._dateDiffMs) {
        return a._dateDiffMs - b._dateDiffMs;
      }
      // 4. Job recency (more recent job start date first)
      const da = parseRankDate(a._rankStartDate);
      const db = parseRankDate(b._rankStartDate);
      if (da !== null && db !== null && da !== db) {
        return db - da;
      }
      if (da !== null && db === null) return -1;
      if (da === null && db !== null) return 1;

      // Tie-breaker: earlier row number
      return (a.jobRow || 0) - (b.jobRow || 0);
    });

    // Strictly top 2 options maximum
    const top2Tier2Options = tier2Options.slice(0, 2);

    // Renumber and cache
    let options = top2Tier2Options.map((o, i) => {
      const { _signalType, _clientRank, _rankStartDate, _rankBudgetFits, _rankDateMatch, _dateDiffMs, ...clean } = o;
      return { ...clean, optionId: i + 1 };
    });
    console.log(`  ✅ System-generated ${options.length} invoice options (capped at top 2)`);

    // If no Confirmed job matches were found for this missing invoice, scan Pipeline jobs
    // to provide informational matches only (user cannot place directly onto Pipeline).
    if (isMissingInvoice && options.length === 0) {
      try {
        let pipelineData = [];
        if (sharedData && Array.isArray(sharedData.pipelineData)) {
          pipelineData = sharedData.pipelineData;
        } else if (alert.clientId) {
          const pipeResp = await withRetry(() => sheets.spreadsheets.values.get({
            spreadsheetId: alert.clientId,
            range: "Pipeline!A1:DD5000",
          }));
          pipelineData = pipeResp.data.values || [];
        }
        if (pipelineData.length > 0) {
          options = findPipelineInvoiceInfoMatches_({
            pipelineData,
            effectiveInvClient,
            effectiveInvJob,
            invoiceAmtForMatch,
            invSentDateParsed,
            sentDate,
            amtToleranceFn,
            dateWithinTolerance,
            normInvWords,
            invClientWords,
            invJobWords,
            retainerDurationMode,
          });
          console.log(`  ℹ️ Pipeline informational scan found ${options.length} potential match(es)`);
        }
      } catch (pipeErr) {
        console.log(`  ⚠️ Pipeline informational check (invoice) failed (non-fatal): ${pipeErr.message}`);
      }
    }

    // Attach jobRowsData for spreadsheet-style display - cache by tab+row+slot since
    // different options can target different tabs or slots
    const invJobRowCache = new Map();
    for (const opt of options) {
      if (!opt.jobRow) continue;
      const optTab = opt.tabName || opt.jobDetails?.tabName || (opt.matchType === "pipeline_info" ? "Pipeline" : "Confirmed");
      const highlightSlot = (opt.targetSlotType && opt.targetSlotNum)
        ? { type: opt.targetSlotType, rowNum: opt.targetRowNum || opt.jobRow, slotNum: opt.targetSlotNum }
        : null;
      const cacheKey = `${optTab}-${opt.jobRow}-${highlightSlot?.rowNum ?? "same"}-${highlightSlot?.slotNum ?? "none"}`;
      if (!invJobRowCache.has(cacheKey)) {
        invJobRowCache.set(cacheKey, await fetchJobRowsForDisplay(sheets, alert.clientId, optTab, opt.jobRow, highlightSlot, sharedData));
      }
      opt.jobRowsData = invJobRowCache.get(cacheKey);
    }

    const invSummary = `Invoice ${invoiceRef} ${effectiveInvClient} - ${effectiveInvJob}`;
    const invPipelineChecked = Boolean(isMissingInvoice);
    if (memoryRow) {
      const updatedInvSnapshot = invPipelineChecked ? withPipelineCheckedSnapshot_(memoryRow.dataSnapshot) : memoryRow.dataSnapshot;
      await updateAlertMemoryRow(sheets, automationCommanderSheetId, memoryRow.rowIndex, {
        ...memoryRow,
        cachedOptionsJSON: JSON.stringify(options),
        dataSnapshot: updatedInvSnapshot,
      });
    } else {
      await appendAlertMemoryRow(sheets, automationCommanderSheetId, {
        fingerprintHash, alertType: "invoice", clientName: alert.clientName || "",
        alertSummary: invSummary, cachedOptionsJSON: JSON.stringify(options),
        dataSnapshot: invPipelineChecked ? withPipelineCheckedSnapshot_(JSON.stringify(alert)) : JSON.stringify(alert),
        status: "cached",
      });
    }
    await syncRefreshedAlertOptionsToRedis_(alert, fingerprintHash, options, invPipelineChecked);
    console.log(`  💾 Options cached in AlertMemory`);

    res.status(200).json({
      success: true,
      options,
      alertId: alert.rowNumber,
      pipelineChecked: invPipelineChecked,
      previousIgnoreReason
    });
  } catch (err) {
    console.error("❌ Error generating options:", err);
    res.status(500).json({ success: false, error: err.message });
  }
}

function appendTriageLogBackground_(sheets, automationCommanderSheetId, rowValues) {
  if (!sheets || !automationCommanderSheetId || !Array.isArray(rowValues)) return;
  const p = (async () => {
    const supabaseActive = await isSupabaseControlPlaneActive().catch(() => false);
    if (supabaseActive && !shouldDualWriteLegacyControlPlaneSheets()) return;
    await sheets.spreadsheets.values.append({
      spreadsheetId: automationCommanderSheetId,
      range: "TriageLog!A:H",
      valueInputOption: "USER_ENTERED",
      requestBody: { values: [rowValues] },
    });
  })().catch((e) => console.warn("⚠️ Background TriageLog append warning:", e.message));
  try {
    if (typeof waitUntil === "function") waitUntil(p);
  } catch { }
}

export function resolveVerifiedDeleteParentRowIdx_(tabRows, {
  optJobRow,
  targetCode = "",
  targetClient = "",
  targetJob = "",
  tenantName = "",
  minJobRow = 2,
} = {}) {
  if (!Array.isArray(tabRows) || tabRows.length < minJobRow) return -1;
  const rawCode = String(targetCode || "").trim().toLowerCase();
  const cleanCode = ["-", "n/a", "none"].includes(rawCode) ? "" : rawCode;
  const normClient = String(targetClient || "").trim().toLowerCase();
  const normJob = String(targetJob || "").trim().toLowerCase();
  const normTenant = String(tenantName || "").trim().toLowerCase();

  const isBlankRow = (r) => {
    if (!Array.isArray(r)) return true;
    return (
      !String(r[0] || "").trim() &&
      !String(r[1] || "").trim() &&
      !String(r[2] || "").trim()
    );
  };

  const rowMatches = (r, { allowCodeFallbackToName = false, effectiveClient = "" } = {}) => {
    if (isBlankRow(r)) return false;
    const rClient = String(r[0] || "").trim().toLowerCase();
    const rJob = String(r[1] || "").trim().toLowerCase();
    const rCode = String(r[2] || "").trim().toLowerCase();
    if (cleanCode && rCode) return rCode === cleanCode;
    if (cleanCode && !rCode && !allowCodeFallbackToName) return false;
    if (normJob) {
      if (normClient) {
        return rJob === normJob && (rClient === normClient || (!rClient && effectiveClient === normClient));
      }
      return rJob === normJob && !rClient;
    }
    if (normClient && !normJob) {
      return rClient === normClient && !rJob;
    }
    if (!cleanCode && !normJob && !normClient) return true;
    return false;
  };

  // Step 1: Verify optJobRow hint against row identity
  if (Number.isInteger(optJobRow) && optJobRow >= minJobRow && optJobRow <= tabRows.length) {
    const row = tabRows[optJobRow - 1] || [];
    let effectiveClient = "";
    if (normClient && !String(row[0] || "").trim()) {
      for (let k = optJobRow - 2; k >= minJobRow - 1; k--) {
        const c = String(tabRows[k]?.[0] || "").trim();
        if (c) {
          effectiveClient = c.toLowerCase();
          break;
        }
      }
    }
    if (rowMatches(row, { allowCodeFallbackToName: true, effectiveClient })) {
      return optJobRow - 1;
    }
  }

  // Step 2: Full-tab Pass 1 — exact project code
  if (cleanCode) {
    for (let i = minJobRow - 1; i < tabRows.length; i++) {
      const rCode = String(tabRows[i]?.[2] || "").trim().toLowerCase();
      if (rCode === cleanCode) return i;
    }
  }

  // Step 3: Full-tab Pass 2 — trimmed client + job name
  if (normJob || normClient) {
    let lastSeenClient = "";
    for (let i = minJobRow - 1; i < tabRows.length; i++) {
      const r = tabRows[i] || [];
      const rClientRaw = String(r[0] || "").trim();
      if (rClientRaw) lastSeenClient = rClientRaw.toLowerCase();
      if (rowMatches(r, { allowCodeFallbackToName: true, effectiveClient: lastSeenClient })) {
        return i;
      }
    }
    if (normJob && !normClient) {
      const jobOnlyMatches = [];
      for (let i = minJobRow - 1; i < tabRows.length; i++) {
        if (String(tabRows[i]?.[1] || "").trim().toLowerCase() === normJob) {
          jobOnlyMatches.push(i);
        }
      }
      if (jobOnlyMatches.length === 1) return jobOnlyMatches[0];
    }
    if (normJob && normClient && normTenant && normClient === normTenant) {
      const blankClientMatches = [];
      for (let i = minJobRow - 1; i < tabRows.length; i++) {
        const r = tabRows[i] || [];
        if (!String(r[0] || "").trim() && String(r[1] || "").trim().toLowerCase() === normJob) {
          blankClientMatches.push(i);
        }
      }
      if (blankClientMatches.length === 1) return blankClientMatches[0];
    }
  }

  return -1;
}

export async function handleAcceptOption(req, res, sheets, sessionUserArg = null) {
  const { alert, option, automationCommanderSheetId } = req.body;

  if (!alert || !option || !automationCommanderSheetId) {
    return res.status(400).json({
      success: false,
      error: "Missing alert, option, or automationCommanderSheetId"
    });
  }

  try {
    console.log(`\n✅ ACCEPTING OPTION for alert:`, alert.clientName);
    console.log(`   Option: ${option.title}, matchType: ${option.matchType}`);
    console.log(`   recommendedActions:`, JSON.stringify(option.recommendedActions));

    const sheets = await getSheetsClient();

    // ── IGNORE - mark alert as ignored in AlertMemory ────────────────────
    if (option.matchType === "ignore") {
      console.log(`  → Ignoring alert (${alert.clientName} - ${option.title || "discrepancy ignored"})`);
      await ensureAlertMemoryTab(sheets, automationCommanderSheetId);
      const fp = alert.fingerprintHash || buildAlertFingerprint(alert);
      const memRows = await queryAlertMemoryTargeted(sheets, automationCommanderSheetId, { hashes: [fp] });
      const mr = findMemoryRow(memRows, fp);
      const alertSummary = alert.summary?.summary || alert.summary || mr?.alertSummary || `${alert.type || alert.flagType || "Alert"} - ${alert.clientName || ""}`.trim();
      const ignoreReason = option.title || "Accepted IGNORE option";

      let dataSnapshot = mr?.dataSnapshot || "";
      try {
        const existingSnap = JSON.parse(dataSnapshot || "{}");
        dataSnapshot = JSON.stringify({
          ...existingSnap,
          alertType: alert.type || alert.flagType || existingSnap.alertType || "",
          flagType: alert.flagType || existingSnap.flagType || "",
          masterSheetId: alert.masterSheetId || existingSnap.masterSheetId || "",
          ignoredAt: new Date().toISOString(),
          ignoreOptionTitle: option.title || ""
        });
      } catch (e) {
        dataSnapshot = JSON.stringify({ alertType: alert.type || alert.flagType || "", flagType: alert.flagType || "", masterSheetId: alert.masterSheetId || "" });
      }

      const callerUser = sessionUserArg || getSessionUser(req);
      if (
        mr?.clientName &&
        !req.isSystemAuthorized &&
        callerUser &&
        !callerUser.isAdmin &&
        !isUserAuthorizedForClient(callerUser, mr.clientName)
      ) {
        return res.status(403).json({
          success: false,
          error: "Forbidden: Not authorized to modify alerts for this client.",
        });
      }

      if (mr && (!mr.clientName || !alert.clientName || matchesClientName(alert.clientName, mr.clientName))) {
        await updateAlertMemoryRow(sheets, automationCommanderSheetId, mr.rowIndex, { ...mr, status: "ignored", ignoreReason, dataSnapshot });
      } else {
        await appendAlertMemoryRow(sheets, automationCommanderSheetId, {
          fingerprintHash: fp, alertType: alert.type || alert.flagType || "discrepancy",
          clientName: alert.clientName || "", alertSummary,
          cachedOptionsJSON: "", status: "ignored",
          ignoreReason, dataSnapshot,
        });
      }
      appendTriageLogBackground_(sheets, automationCommanderSheetId, [
        new Date().toISOString(),
        sanitizeFormulaInput(String(alert.type || alert.flagType || "")),
        sanitizeFormulaInput(`${alert.sheetName}-${alert.rowNumber}`),
        sanitizeFormulaInput(String(alert.clientName || "")),
        "",
        sanitizeFormulaInput(JSON.stringify({ jobName: option.jobName })),
        "IGNORED",
        sanitizeFormulaInput(String(option.title || ""))
      ]);

      // Clear RAM cache immediately and prune shared precomputed cache in background via waitUntil
      try {
        const canRemoveClient = (cName) => req.isSystemAuthorized || !callerUser || callerUser.isAdmin || isUserAuthorizedForClient(callerUser, cName);
        const targetIds = [fp, `${alert.flagType || alert.type}-${alert.sheetName}-${alert.rowNumber}`].filter(Boolean);
        invalidatePrecomputedMemoryCache();
        prunePrecomputedInBackground_({
          targetIds,
          canRemoveClient,
          label: "handleAcceptOption(ignore)",
        });
      } catch (rErr) { }

      return res.status(200).json({ success: true, message: "Alert marked as ignored", cellsWritten: 0 });
    }

    // ── DELETE - blank all cells for the job in Pipeline/Confirmed tab ──
    if (option.matchType === "delete") {
      const isPipelineDelete =
        alert.mode === "Pipeline" ||
        alert.alertType === "crmPipeAppDiscr" ||
        alert.flagType === "crmPipeAppDiscr" ||
        alert.alertType === "crmPipeDashDiscr" ||
        alert.flagType === "crmPipeDashDiscr";
      const tabName = isPipelineDelete ? "Pipeline" : "Confirmed";
      const minJobRow = 2;
      const optJobRow = parseInt(option.jobRow, 10);
      const sheetData = Array.isArray(alert.data?.sheetData) ? alert.data.sheetData : [];
      const isDashDiscr = String(alert.alertType || alert.flagType || "").endsWith("DashDiscr");
      const targetClient = String(
        option.clientName ||
        option.matchingDetails?.unmatchedJobSummary?.clientName ||
        (isDashDiscr ? sheetData[1] : sheetData[0]) ||
        ""
      ).trim();
      const targetJob = String(
        option.jobName ||
        option.matchingDetails?.unmatchedJobSummary?.jobName ||
        (isDashDiscr ? sheetData[2] : sheetData[1]) ||
        ""
      ).trim();
      const targetCode = String(
        option.matchingDetails?.unmatchedJobSummary?.projectCode ||
        (isDashDiscr ? sheetData[0] : sheetData[2]) ||
        ""
      ).trim();

      const directDelRes = await deleteJobDirect({
        clientSheetId: alert.clientId,
        clientName: alert.clientName || "",
        targetTab: tabName,
        jobUuid: option.jobUuid || alert.jobUuid || alert.meta?.jobUuid || null,
        rowNum: !isNaN(optJobRow) && optJobRow >= 2 ? optJobRow : null,
        checkCrmGuard: false,
        expectedEndClientName: targetClient,
        expectedJobName: targetJob,
        expectedProjectCode: targetCode,
      }).catch((directErr) => {
        if (directErr?.statusCode === 409) return { handled: false };
        throw directErr;
      });
      if (directDelRes?.handled) {
        const rowsToClear = directDelRes.rowsToClear || [];
        await ensureAlertMemoryTab(sheets, automationCommanderSheetId);
        const fp2 = alert.fingerprintHash || buildAlertFingerprint(alert);
        const memRows2 = await queryAlertMemoryTargeted(sheets, automationCommanderSheetId, { hashes: [fp2] });
        const mr2 = findMemoryRow(memRows2, fp2);
        const summary2 = `CRM ${alert.alertType} ${alert.clientName} - ${option.jobName || ""}`.trim();
        if (mr2) {
          await updateAlertMemoryRow(sheets, automationCommanderSheetId, mr2.rowIndex, { ...mr2, status: "accepted" });
        } else {
          await appendAlertMemoryRow(sheets, automationCommanderSheetId, {
            fingerprintHash: fp2, alertType: alert.type || alert.flagType || "crm",
            clientName: alert.clientName || "", alertSummary: summary2,
            cachedOptionsJSON: "", status: "accepted", ignoreReason: "", dataSnapshot: "",
          });
        }
        appendTriageLogBackground_(sheets, automationCommanderSheetId, [
          new Date().toISOString(),
          sanitizeFormulaInput(String(alert.type || alert.flagType || "")),
          sanitizeFormulaInput(`${alert.sheetName}-${alert.rowNumber}`),
          sanitizeFormulaInput(String(alert.clientName || "")),
          "",
          sanitizeFormulaInput(JSON.stringify({ jobName: option.jobName, rowsCleared: rowsToClear })),
          "ACCEPTED",
          sanitizeFormulaInput(String(option.title || ""))
        ]);
        try {
          const sessionUser = getSessionUser(req);
          const canRemoveClient = (cName) => req.isSystemAuthorized || !sessionUser || sessionUser.isAdmin || isUserAuthorizedForClient(sessionUser, cName);
          const targetIds = [fp2, `${alert.sheetName}-${alert.rowNumber}`, `${alert.flagType || alert.type}-${alert.sheetName}-${alert.rowNumber}`].filter(Boolean);
          invalidatePrecomputedMemoryCache();
          prunePrecomputedInBackground_({
            targetIds,
            canRemoveClient,
            label: "handleAcceptOption(delete:direct)",
          });
        } catch (rErr) { }
        if (tabName === "Confirmed" && alert?.clientName) {
          scheduleWaitUntil_(
            import("./masterSyncEngine.js")
              .then(({ recomputeClientComparisonsInSupabase }) => recomputeClientComparisonsInSupabase(sheets, alert.clientName))
              .catch(() => { }),
            25
          );
        }
        await invalidatePmaClientCache(
          alert.clientId,
          directDelRes.masterSheetId || alert.masterSheetId || alert.masterId || null,
          ["jobs", "invoices", "outgoings", "retainers", "cash", "views"]
        ).catch(() => { });
        return res.status(200).json({ success: true, message: `Cleared ${rowsToClear.length} row(s) from ${tabName} tab`, cellsWritten: directDelRes.clearedRowsCount || rowsToClear.length });
      }

      const tabResp = await sheets.spreadsheets.values.get({
        spreadsheetId: alert.clientId,
        range: `${tabName}!A1:AM5000`,
        valueRenderOption: "UNFORMATTED_VALUE",
      });
      const tabRows = tabResp.data.values || [];
      const parentRowIdx = resolveVerifiedDeleteParentRowIdx_(tabRows, {
        optJobRow,
        targetCode,
        targetClient,
        targetJob,
        tenantName: alert.clientName || "",
        minJobRow,
      });

      if (parentRowIdx === -1) {
        return res.status(404).json({
          success: false,
          error: `Job "${option.jobName || targetCode || "Job"}" was not found in ${tabName} tab — it may have already been deleted or moved.`,
        });
      }

      const jobRowNum = parentRowIdx + 1;
      if (!isNaN(optJobRow) && optJobRow !== jobRowNum) {
        console.log(`  ↪ Stale option.jobRow ${optJobRow} did not match "${targetJob || targetCode}"; verified at ${tabName} row ${jobRowNum}`);
      } else {
        console.log(`  → Deleting job row(s) from ${tabName} tab, starting at row ${jobRowNum}`);
      }

      const isJobCosting = isJobCostingStyle({ headers: tabRows[0] || [] });
      const parentRowArr = tabRows[parentRowIdx] || [];
      const parentClientLower = String(parentRowArr[0] || "").trim().toLowerCase();
      const parentJobLower = String(parentRowArr[1] || "").trim().toLowerCase();

      // Collect parent row + contiguous child rows
      const rowsToClear = [jobRowNum];
      for (let ri = parentRowIdx + 1; ri < tabRows.length; ri++) {
        const r = tabRows[ri] || [];
        const rc = String(r[0] || "").trim().toLowerCase();
        const rj = String(r[1] || "").trim().toLowerCase();
        const hasContent = r.some(c => String(c || "").trim() !== "");
        const isChild =
          (!rc && !rj && hasContent) ||
          (parentClientLower && rc === parentClientLower && rj === parentJobLower);
        if (!isChild) break;
        if (!r[32] && !(tabName === "Confirmed" && r[17]) && !r[33] && !r[37]) {
          rowsToClear.push(ri + 1);
        } else {
          break;
        }
      }
      console.log(`  Clearing ${rowsToClear.length} rows: ${rowsToClear.join(", ")}`);

      const { clearRanges, restoreData } = buildJobRowClearAndRestorePlan({
        sheetName: tabName,
        rowNums: rowsToClear,
        isJobCosting,
        includeCopiedCol: true,
      });
      await sheets.spreadsheets.values.batchClear({
        spreadsheetId: alert.clientId,
        requestBody: { ranges: clearRanges },
        _skipFormulaRecompute: restoreData.length > 0,
        _deferBackgroundRecompute: restoreData.length === 0,
      });
      if (restoreData.length > 0) {
        await sheets.spreadsheets.values.batchUpdate({
          spreadsheetId: alert.clientId,
          _deferBackgroundRecompute: true,
          requestBody: {
            valueInputOption: "USER_ENTERED",
            data: restoreData,
          },
        });
      }

      // Mark alert as accepted in AlertMemory
      await ensureAlertMemoryTab(sheets, automationCommanderSheetId);
      const fp2 = alert.fingerprintHash || buildAlertFingerprint(alert);
      const memRows2 = await queryAlertMemoryTargeted(sheets, automationCommanderSheetId, { hashes: [fp2] });
      const mr2 = findMemoryRow(memRows2, fp2);
      const summary2 = `CRM ${alert.alertType} ${alert.clientName} - ${option.jobName || ""}`.trim();
      if (mr2) {
        await updateAlertMemoryRow(sheets, automationCommanderSheetId, mr2.rowIndex, { ...mr2, status: "accepted" });
      } else {
        await appendAlertMemoryRow(sheets, automationCommanderSheetId, {
          fingerprintHash: fp2, alertType: alert.type || alert.flagType || "crm",
          clientName: alert.clientName || "", alertSummary: summary2,
          cachedOptionsJSON: "", status: "accepted", ignoreReason: "", dataSnapshot: "",
        });
      }
      appendTriageLogBackground_(sheets, automationCommanderSheetId, [
        new Date().toISOString(),
        sanitizeFormulaInput(String(alert.type || alert.flagType || "")),
        sanitizeFormulaInput(`${alert.sheetName}-${alert.rowNumber}`),
        sanitizeFormulaInput(String(alert.clientName || "")),
        "",
        sanitizeFormulaInput(JSON.stringify({ jobName: option.jobName, rowsCleared: rowsToClear })),
        "ACCEPTED",
        sanitizeFormulaInput(String(option.title || ""))
      ]);

      try {
        const sessionUser = getSessionUser(req);
        const canRemoveClient = (cName) => req.isSystemAuthorized || !sessionUser || sessionUser.isAdmin || isUserAuthorizedForClient(sessionUser, cName);
        const targetIds = [fp2, `${alert.sheetName}-${alert.rowNumber}`, `${alert.flagType || alert.type}-${alert.sheetName}-${alert.rowNumber}`].filter(Boolean);
        invalidatePrecomputedMemoryCache();
        prunePrecomputedInBackground_({
          targetIds,
          canRemoveClient,
          label: "handleAcceptOption(delete)",
        });
      } catch (rErr) { }

      await flushImmediateAndScheduleBackgroundClientRecomputes(sheets, alert?.clientName || "").catch(() => { });
      await invalidatePmaClientCache(
        alert.clientId,
        alert.masterSheetId || alert.masterId || null,
        ["jobs", "invoices", "outgoings", "retainers", "cash", "views"]
      ).catch(() => { });

      return res.status(200).json({ success: true, message: `Cleared ${rowsToClear.length} row(s) from ${tabName} tab`, cellsWritten: clearRanges.length });
    }

    // ── DELETE EXTRA JOB + ADJUST KEPT INVOICE AMOUNT ──────────────────────
    if (option.matchType === "delete_and_update" && option.deleteExtraJob && option.keepInvoiceTarget) {
      const delExtra = option.deleteExtraJob;
      const keepInv = option.keepInvoiceTarget;
      const directDelUpd = await deleteExtraJobAndAdjustInvoiceDirect({
        clientSheetId: alert.clientId,
        clientName: alert.clientName || "",
        delExtra,
        keepInv,
      });
      if (directDelUpd?.handled) {
        if (directDelUpd.notFound || directDelUpd.statusCode === 404) {
          return res.status(404).json({ success: false, error: directDelUpd.error });
        }
        await ensureAlertMemoryTab(sheets, automationCommanderSheetId);
        const fp2 = alert.fingerprintHash || buildAlertFingerprint(alert);
        const memRows2 = await queryAlertMemoryTargeted(sheets, automationCommanderSheetId, { hashes: [fp2] });
        const mr2 = findMemoryRow(memRows2, fp2);
        const summary2 = alert.summary?.summary || `Invoice ${keepInv.invoiceNo} (Deleted extra job and adjusted amount)`;
        if (mr2) {
          await updateAlertMemoryRow(sheets, automationCommanderSheetId, mr2.rowIndex, { ...mr2, status: "accepted" });
        } else {
          await appendAlertMemoryRow(sheets, automationCommanderSheetId, {
            fingerprintHash: fp2, alertType: alert.type || alert.flagType || "invoice",
            clientName: alert.clientName || "", alertSummary: summary2,
            cachedOptionsJSON: "", status: "accepted", ignoreReason: "", dataSnapshot: "",
          });
        }
        appendTriageLogBackground_(sheets, automationCommanderSheetId, [
          new Date().toISOString(),
          sanitizeFormulaInput(String(alert.type || alert.flagType || "")),
          sanitizeFormulaInput(`${alert.sheetName}-${alert.rowNumber}`),
          sanitizeFormulaInput(String(alert.clientName || "")),
          "",
          sanitizeFormulaInput(JSON.stringify({ deletedExtraJob: delExtra.jobName, rowsCleared: directDelUpd.rowsToClear, adjustedCell: directDelUpd.verifiedAmtCell, newAmount: directDelUpd.newAmountNum })),
          "ACCEPTED",
          sanitizeFormulaInput(String(option.title || ""))
        ]);
        try {
          const sessionUser = getSessionUser(req);
          const canRemoveClient = (cName) => req.isSystemAuthorized || !sessionUser || sessionUser.isAdmin || isUserAuthorizedForClient(sessionUser, cName);
          const targetIds = [fp2, `${alert.sheetName}-${alert.rowNumber}`, `${alert.flagType || alert.type}-${alert.sheetName}-${alert.rowNumber}`].filter(Boolean);
          invalidatePrecomputedMemoryCache();
          prunePrecomputedInBackground_({
            targetIds,
            canRemoveClient,
            label: "handleAcceptOption(delete_and_update:direct)",
          });
        } catch (rErr) { }
        await invalidatePmaClientCache(
          alert.clientId,
          directDelUpd.masterSheetId || alert.masterSheetId || alert.masterId || null,
          ["jobs", "invoices", "outgoings", "retainers", "cash", "views"]
        ).catch(() => { });
        return res.status(200).json({
          success: true,
          message: `Deleted extra job "${delExtra.jobName || 'Row ' + directDelUpd.rowsToClear[0]}" and adjusted invoice #${keepInv.invoiceNo} to £${directDelUpd.newAmountNum.toFixed(2)}`,
          cellsWritten: (directDelUpd.rowsToClear?.length || 1) + 1,
        });
      }

      const tabResp = await sheets.spreadsheets.values.get({
        spreadsheetId: alert.clientId,
        range: "Confirmed!A1:BJ5000",
        valueRenderOption: "UNFORMATTED_VALUE",
      });
      const tabRows = tabResp.data.values || [];

      const extraParentIdx = resolveVerifiedDeleteParentRowIdx_(tabRows, {
        optJobRow: parseInt(delExtra.parentRowNum, 10),
        targetCode: String(delExtra.projectCode || "").trim(),
        targetClient: String(delExtra.clientName || "").trim(),
        targetJob: String(delExtra.jobName || "").trim(),
        tenantName: alert.clientName || "",
        minJobRow: 2,
      });
      if (extraParentIdx === -1) {
        return res.status(404).json({
          success: false,
          error: `Extra job "${delExtra.jobName || "Job"}" was not found in Confirmed tab — it may have already been deleted.`,
        });
      }

      const extraParentArr = tabRows[extraParentIdx] || [];
      const extraClientLower = String(extraParentArr[0] || "").trim().toLowerCase();
      const extraJobLower = String(extraParentArr[1] || "").trim().toLowerCase();
      const rowsToClear = [extraParentIdx + 1];
      for (let ri = extraParentIdx + 1; ri < tabRows.length; ri++) {
        const r = tabRows[ri] || [];
        const rc = String(r[0] || "").trim().toLowerCase();
        const rj = String(r[1] || "").trim().toLowerCase();
        const hasContent = r.some(c => String(c || "").trim() !== "");
        const isChild =
          (!rc && !rj && hasContent) ||
          (extraClientLower && rc === extraClientLower && rj === extraJobLower);
        if (!isChild) break;
        if (!r[32] && !r[17] && !r[33] && !r[37]) {
          rowsToClear.push(ri + 1);
        } else {
          break;
        }
      }
      const rowsToClearSet = new Set(rowsToClear);

      // Verify kept invoice slot outside rowsToClear
      const normKeepInvNo = String(keepInv.invoiceNo || "").replace(/^#/, "").trim().toLowerCase();
      const amtColBySlot = { 1: "AP", 2: "AW", 3: "BD" };
      const refColIdxBySlot = { 1: 42, 2: 49, 3: 56 };
      let verifiedKeepRow = null;
      let verifiedKeepSlot = null;

      const prefRow = parseInt(keepInv.rowNum, 10);
      const prefSlot = parseInt(keepInv.slotNum, 10);
      if (
        !isNaN(prefRow) &&
        prefRow >= 2 &&
        prefRow <= tabRows.length &&
        !rowsToClearSet.has(prefRow) &&
        refColIdxBySlot[prefSlot] !== undefined
      ) {
        const cellRef = String(tabRows[prefRow - 1]?.[refColIdxBySlot[prefSlot]] || "").replace(/^#/, "").trim().toLowerCase();
        if (cellRef === normKeepInvNo) {
          verifiedKeepRow = prefRow;
          verifiedKeepSlot = prefSlot;
        }
      }
      if (!verifiedKeepRow) {
        for (let ri = 1; ri < tabRows.length; ri++) {
          const rNum = ri + 1;
          if (rowsToClearSet.has(rNum)) continue;
          const r = tabRows[ri] || [];
          for (const sNum of [1, 2, 3]) {
            const cRef = String(r[refColIdxBySlot[sNum]] || "").replace(/^#/, "").trim().toLowerCase();
            if (cRef === normKeepInvNo) {
              verifiedKeepRow = rNum;
              verifiedKeepSlot = sNum;
              break;
            }
          }
          if (verifiedKeepRow) break;
        }
      }
      if (!verifiedKeepRow || !verifiedKeepSlot) {
        return res.status(404).json({
          success: false,
          error: `Could not locate invoice #${keepInv.invoiceNo} on the kept job in Confirmed tab.`,
        });
      }

      const verifiedAmtCell = `${amtColBySlot[verifiedKeepSlot]}${verifiedKeepRow}`;
      const newAmountNum = Math.round((Number(keepInv.newAmount) || 0) * 100) / 100;
      const isJobCosting = isJobCostingStyle({ headers: tabRows[0] || [] });
      const { clearRanges, restoreData } = buildJobRowClearAndRestorePlan({
        sheetName: "Confirmed",
        rowNums: rowsToClear,
        isJobCosting,
        includeCopiedCol: true,
      });

      await sheets.spreadsheets.values.batchClear({
        spreadsheetId: alert.clientId,
        requestBody: { ranges: clearRanges },
        _skipFormulaRecompute: true,
        _deferBackgroundRecompute: true,
      });
      await sheets.spreadsheets.values.batchUpdate({
        spreadsheetId: alert.clientId,
        _deferBackgroundRecompute: false,
        requestBody: {
          valueInputOption: "USER_ENTERED",
          data: [
            ...restoreData,
            { range: `Confirmed!${verifiedAmtCell}`, values: [[newAmountNum]] },
          ],
        },
      });

      await ensureAlertMemoryTab(sheets, automationCommanderSheetId);
      const fp2 = alert.fingerprintHash || buildAlertFingerprint(alert);
      const memRows2 = await queryAlertMemoryTargeted(sheets, automationCommanderSheetId, { hashes: [fp2] });
      const mr2 = findMemoryRow(memRows2, fp2);
      const summary2 = alert.summary?.summary || `Invoice ${keepInv.invoiceNo} (Deleted extra job and adjusted amount)`;
      if (mr2) {
        await updateAlertMemoryRow(sheets, automationCommanderSheetId, mr2.rowIndex, { ...mr2, status: "accepted" });
      } else {
        await appendAlertMemoryRow(sheets, automationCommanderSheetId, {
          fingerprintHash: fp2, alertType: alert.type || alert.flagType || "invoice",
          clientName: alert.clientName || "", alertSummary: summary2,
          cachedOptionsJSON: "", status: "accepted", ignoreReason: "", dataSnapshot: "",
        });
      }
      appendTriageLogBackground_(sheets, automationCommanderSheetId, [
        new Date().toISOString(),
        sanitizeFormulaInput(String(alert.type || alert.flagType || "")),
        sanitizeFormulaInput(`${alert.sheetName}-${alert.rowNumber}`),
        sanitizeFormulaInput(String(alert.clientName || "")),
        "",
        sanitizeFormulaInput(JSON.stringify({ deletedExtraJob: delExtra.jobName, rowsCleared: rowsToClear, adjustedCell: verifiedAmtCell, newAmount: newAmountNum })),
        "ACCEPTED",
        sanitizeFormulaInput(String(option.title || ""))
      ]);

      try {
        const sessionUser = getSessionUser(req);
        const canRemoveClient = (cName) => req.isSystemAuthorized || !sessionUser || sessionUser.isAdmin || isUserAuthorizedForClient(sessionUser, cName);
        const targetIds = [fp2, `${alert.sheetName}-${alert.rowNumber}`, `${alert.flagType || alert.type}-${alert.sheetName}-${alert.rowNumber}`].filter(Boolean);
        invalidatePrecomputedMemoryCache();
        prunePrecomputedInBackground_({
          targetIds,
          canRemoveClient,
          label: "handleAcceptOption(delete_and_update)",
        });
      } catch (rErr) { }

      await flushImmediateAndScheduleBackgroundClientRecomputes(sheets, alert?.clientName || "").catch(() => { });
      await invalidatePmaClientCache(
        alert.clientId,
        alert.masterSheetId || alert.masterId || null,
        ["jobs", "invoices", "outgoings", "retainers", "cash", "views"]
      ).catch(() => { });

      return res.status(200).json({
        success: true,
        message: `Deleted extra job "${delExtra.jobName || 'Row ' + rowsToClear[0]}" and adjusted invoice #${keepInv.invoiceNo} to £${newAmountNum.toFixed(2)}`,
        cellsWritten: clearRanges.length + 1,
      });
    }

    // ── OUTGOINGS WRITE (expense category match) ─────────────────────────
    // When an expense is matched to an Outgoings category (not a Confirmed job),
    // we use structured outgoingsData from the option rather than cell references.
    if (
      (alert.type === "expense" || alert.sheetName === "DirComp") &&
      option.matchType === "category" &&
      option.outgoingsData
    ) {
      console.log(`  → Outgoings category write`);

      const rawPayDate = option.outgoingsData.payDate
        || alert.summary?.datePaid
        || alert.summary?.payDate
        || alert.data?.accounting?.[7]
        || (option.outgoingsData.status === "Paid" ? (option.outgoingsData.recDate || alert.summary?.date) : "");
      const rawTxnId = option.outgoingsData.transactionId
        || alert.summary?.transactionId
        || alert.summary?.appId
        || alert.data?.accounting?.[6]
        || alert.data?.accounting?.[11]
        || "";

      const outgoingsData = {
        ...option.outgoingsData,
        clientName: alert.clientName || "",
        payDate: rawPayDate ? String(rawPayDate).trim() : "",
        transactionId: rawTxnId ? String(rawTxnId).trim() : "",
        mode: req.body.mode || option.outgoingsData.mode || "add_alongside",
      };
      const result = await writeOutgoingsExpense(sheets, alert.clientId, outgoingsData);
      console.log(`  ✅ Outgoings write complete: row ${result.sheetRow}, col ${result.colLetter}, £${result.prevValue} → £${result.newValue} (mode: ${result.mode})`);

      // Mark alert as accepted in AlertMemory
      const fp = alert.fingerprintHash || buildAlertFingerprint(alert);
      const alertSummary = alert.summary?.summary || `Expense ${alert.summary?.date || outgoingsData.recDate || ""} • £${alert.summary?.amount || outgoingsData.amount || ""} • ${alert.summary?.description || outgoingsData.description || ""}`.trim();
      try {
        await ensureAlertMemoryTab(sheets, automationCommanderSheetId);
        const memRows = await queryAlertMemoryTargeted(sheets, automationCommanderSheetId, {
          hashes: [fp],
          clientName: alert.clientName || "",
        });
        const mr = findMemoryRow(memRows, fp);
        if (mr) {
          await updateAlertMemoryRow(sheets, automationCommanderSheetId, mr.rowIndex, { ...mr, status: "accepted" });
        } else {
          await appendAlertMemoryRow(sheets, automationCommanderSheetId, {
            fingerprintHash: fp,
            alertType: (alert.flagType && alert.flagType !== "expenseDashboardDiscr")
              ? alert.flagType
              : (alert.expenseCategoryType === "passthrough" ? "passThroughDashboardDiscr" : "contractorsDashboardDiscr"),
            clientName: alert.clientName || "",
            alertSummary,
            cachedOptionsJSON: "",
            status: "accepted",
            ignoreReason: "",
            dataSnapshot: "",
          });
        }
      } catch (memErr) {
        console.warn(`  ⚠️ Could not update AlertMemory on outgoings accept: ${memErr.message}`);
      }

      // Record as assigned expense to suppress on frontend by transactionId/appId
      if (rawTxnId && alert.clientName) {
        try {
          await handleMarkExpenseAssigned({
            body: {
              automationCommanderSheetId,
              clientName: alert.clientName,
              appId: String(rawTxnId).trim()
            }
          }, { status: () => ({ json: () => { } }) }, sheets);
        } catch (aeErr) {
          console.warn(`  ⚠️ Could not mark expense assigned: ${aeErr.message}`);
        }
      }

      // Remove alert from caller Redis session synchronously; prune shared precomputed cache in background
      const alertId = `${alert.sheetName}-${alert.rowNumber}`;
      const targetIds = [alertId, fp, `${alert.flagType || alert.type}-${alert.sheetName}-${alert.rowNumber}`, String(rawTxnId).trim()].filter(Boolean);
      try {
        const sessionUser = getSessionUser(req);
        const canRemoveClient = (cName) => req.isSystemAuthorized || !sessionUser || sessionUser.isAdmin || isUserAuthorizedForClient(sessionUser, cName);
        if (req.body.sessionId) {
          const sRaw = await redisClient?.get(`triage_alerts:${req.body.sessionId}`);
          if (sRaw) {
            const sData = JSON.parse(sRaw);
            applyAlertRemovalToTriageData(sData, targetIds, canRemoveClient);
            await redisClient?.set(`triage_alerts:${req.body.sessionId}`, JSON.stringify(sData), { EX: 86400 * 7 });
          }
        }
        invalidatePrecomputedMemoryCache();
        prunePrecomputedInBackground_({
          targetIds,
          canRemoveClient,
          label: "handleAcceptOption(outgoings)",
        });
      } catch (rErr) {
        console.warn(`  ⚠️ Could not sync Redis on outgoings accept: ${rErr.message}`);
      }

      // Fire GAS outgoings pull non-blockingly via waitUntil so Master Sheet syncs notes and clears DirComp
      if (alert.masterSheetId) {
        const pullPromise = handleFireOutgoingsPull({
          body: { clientSheetId: alert.clientId, masterSheetId: alert.masterSheetId }
        }, { status: () => ({ json: () => { } }) }, sheets).catch(() => { });
        try { waitUntil(pullPromise); } catch (_) { }
      }

      // Log to TriageLog in background (gated to legacy/dual-write) and invalidate caches
      const timestamp = new Date().toISOString();
      const logRow = [
        timestamp,
        sanitizeFormulaInput(String(alert.type || alert.flagType || "")),
        sanitizeFormulaInput(`${alert.sheetName}-${alert.rowNumber}`),
        sanitizeFormulaInput(String(alert.clientName || "")),
        sanitizeFormulaInput(String(alert.summary?.amount || "")),
        sanitizeFormulaInput(JSON.stringify({ matchAnalysis: option.matchAnalysis, outgoingsData })),
        "ACCEPTED",
        sanitizeFormulaInput(`Option: ${option.title}`),
      ];
      appendTriageLogBackground_(sheets, automationCommanderSheetId, logRow);

      await flushImmediateAndScheduleBackgroundClientRecomputes(sheets, alert?.clientName || "").catch(() => { });
      await invalidatePmaClientCache(
        alert.clientId,
        alert.masterSheetId || alert.masterId || null,
        ["outgoings", "expenses", "cash", "views"]
      ).catch(() => { });

      return res.status(200).json({
        success: true,
        message: `Outgoings write complete: £${result.newValue} in ${option.outgoingsData.categoryName} for ${option.outgoingsData.expenseMonth}`,
        cellsWritten: 1,
      });
    }

    // ── CREATE NEW JOB ────────────────────────────────────────────────────
    // Detect create_new either from matchType field OR from recommendedActions content
    // (Claude sometimes puts matchType inside the action string rather than as a JSON field)
    const isCreateNew = option.matchType === "create_new" ||
      (option.recommendedActions || []).some(a =>
        /create.new|new.row|new.job|add.new.row/i.test(a) || /matchType:\s*create_new/i.test(a)
      );

    if (isCreateNew) {
      console.log(`  → Create new job in Confirmed tab`);
      console.log(`  newJobData present: ${!!option.newJobData}`);
      console.log(`  option keys: ${Object.keys(option).join(", ")}`);
      if (option.newJobData) console.log(`  newJobData: ${JSON.stringify(option.newJobData)}`);

      // If Claude didn't return newJobData, reconstruct it from facts + alert summary
      if (!option.newJobData && option.facts) {
        const f = option.facts;
        const parseAmt = (v) => String(v ?? "").replace(/[£,]/g, "").trim();
        option.newJobData = {
          clientName: String(f.clientName || alert.summary?.client || "").trim(),
          jobName: String(f.jobName || f.jobDescription || option.jobName || "").trim(),
          projectCode: String(f.projectCode || "").trim(),
          revenue: parseAmt(f.totalRevenue || f.revenue || alert.summary?.amount || ""),
          directCosts: "0",
          vatYesNo: String(f.vatYesNo || f.vat || f.vatStatus || "No").trim(),
          projectType: String(f.jobType || f.projectType || "Project").trim(),
          startDate: String(f.startDate || alert.summary?.sentDate || "").trim(),
          endDate: String(f.endDate || "").trim(),
          inv1Ref: String(alert.summary?.invoiceNo || "").trim(),
          inv1Amount: parseAmt(alert.summary?.amount || ""),
          inv1SentDate: String(alert.summary?.sentDate || "").trim(),
          inv1DaysToPay: String(f.daysToPayValue || "30").trim(),
          inv1Status: String(alert.summary?.status || "").trim(),
        };
        console.log(`  Reconstructed newJobData from facts: ${JSON.stringify(option.newJobData)}`);
      }

      // Read client's default days to pay from DataChgAlert!B52 (Master Sheet)
      let clientDefaultDays = 30;
      let targetMasterId = alert.masterSheetId ? (extractSheetIdFromUrl(alert.masterSheetId) || alert.masterSheetId) : null;
      if (!targetMasterId && (alert.clientId || alert.clientName)) {
        try {
          const { clientsArray } = await getAllClients(sheets, { isAdmin: true }, false);
          const found = clientsArray?.find(c =>
            (alert.clientId && (extractSheetIdFromUrl(c.clientSheetId) === alert.clientId || extractSheetIdFromUrl(c.masterSheetId) === alert.clientId)) ||
            (alert.clientName && c.clientName?.toLowerCase() === alert.clientName.toLowerCase())
          );
          if (found?.masterSheetId) {
            targetMasterId = extractSheetIdFromUrl(found.masterSheetId) || found.masterSheetId;
          }
        } catch (e) { }
      }
      try {
        const tols = await getToleranceValues(sheets, targetMasterId || alert.clientId);
        const b52Val = parseInt(tols?.defaultDaysToPay, 10);
        if (!isNaN(b52Val) && b52Val >= 0 && b52Val <= 365) {
          clientDefaultDays = b52Val;
        }
      } catch (e) { }

      if (option.newJobData && (!option.newJobData.inv1DaysToPay || option.newJobData.inv1DaysToPay === "30")) {
        option.newJobData.inv1DaysToPay = String(clientDefaultDays);
      }

      const directCreateTriage = await createTriageJobDirect({
        clientSheetId: alert.clientId,
        masterSheetId: targetMasterId || alert.masterSheetId || alert.masterId || "",
        clientName: alert.clientName || "",
        option,
        alert,
        clientDefaultDays,
      });
      if (directCreateTriage?.handled) {
        if (directCreateTriage.statusCode && !directCreateTriage.success) {
          return res.status(directCreateTriage.statusCode).json({ success: false, error: directCreateTriage.error });
        }
        const fingerprintHash2 = alert.fingerprintHash || buildAlertFingerprint(alert);
        await updateHandledAlertHash(automationCommanderSheetId, fingerprintHash2, "accepted").catch(() => { });
        try {
          const sessionUser = getSessionUser(req);
          const canRemoveClient = (cName) => req.isSystemAuthorized || !sessionUser || sessionUser.isAdmin || isUserAuthorizedForClient(sessionUser, cName);
          const targetIds = [fingerprintHash2, `${alert.sheetName}-${alert.rowNumber}`, `${alert.flagType || alert.type}-${alert.sheetName}-${alert.rowNumber}`].filter(Boolean);
          invalidatePrecomputedMemoryCache();
          prunePrecomputedInBackground_({
            targetIds,
            canRemoveClient,
            label: "handleAcceptOption(isCreateNew:direct)",
          });
        } catch (rErr) { }
        await invalidatePmaClientCache(
          alert.clientId,
          directCreateTriage.masterSheetId || alert.masterSheetId || alert.masterId || null,
          ["jobs", "invoices", "outgoings", "retainers", "cash", "views"]
        ).catch(() => { });
        appendTriageLogBackground_(sheets, automationCommanderSheetId, [
          new Date().toISOString(),
          sanitizeFormulaInput(String(alert.type || alert.flagType || "")),
          sanitizeFormulaInput(`${alert.sheetName}-${alert.rowNumber}`),
          sanitizeFormulaInput(String(alert.clientName || "")),
          sanitizeFormulaInput(String(alert.summary?.amount || "")),
          sanitizeFormulaInput(JSON.stringify({ matchAnalysis: option.matchAnalysis })),
          "ACCEPTED",
          sanitizeFormulaInput(`Created new job at row ${directCreateTriage.newRow}: ${option.title}`),
        ]);
        const postLogPromise = (async () => {
          try {
            await ensureAlertMemoryTab(sheets, automationCommanderSheetId);
            const memoryRows2 = await queryAlertMemoryTargeted(sheets, automationCommanderSheetId, {
              hashes: [fingerprintHash2],
              clientName: alert.clientName || "",
            });
            const memoryRow2 = findMemoryRow(memoryRows2, fingerprintHash2);
            const alertSummary2 = alert.summary?.summary || `${alert.type} ${fingerprintHash2}`;
            if (memoryRow2 && (!memoryRow2.clientName || !alert.clientName || matchesClientName(alert.clientName, memoryRow2.clientName))) {
              await updateAlertMemoryRow(sheets, automationCommanderSheetId, memoryRow2.rowIndex, { ...memoryRow2, status: "accepted" });
            } else {
              await appendAlertMemoryRow(sheets, automationCommanderSheetId, {
                fingerprintHash: fingerprintHash2, alertType: alert.type || alert.flagType || "unknown",
                clientName: alert.clientName || "", alertSummary: alertSummary2,
                cachedOptionsJSON: "", status: "accepted", ignoreReason: "",
              });
            }
          } catch (postWriteErr) {
            console.log(`  ⚠️ Post-write logging failed (job was still created): ${postWriteErr.message}`);
          }
        })();
        if (typeof waitUntil === "function") waitUntil(postLogPromise);
        else await postLogPromise;
        const isAdminCallerCreate = Boolean(req.isSystemAuthorized || getSessionUser(req)?.isAdmin);
        return res.status(200).json({
          success: true,
          message: isAdminCallerCreate
            ? `Created new job at row ${directCreateTriage.newRow} in ${directCreateTriage.writeTab} tab`
            : `Created new job "${option.jobName || option.clientName || "Job"}"`,
          cellsWritten: directCreateTriage.cellsWritten,
          ...(isAdminCallerCreate ? { newRow: directCreateTriage.newRow } : {}),
        });
      }

      const writeTab = (alert.type === "crm" || alert.sheetName === "CRMComp")
        ? (alert.mode === "Pipeline" ? "Pipeline" : "Confirmed")
        : "Confirmed";
      const startRow = 2;

      // Read target tab across full width A1:CR5000 to find next available row safely
      const tabResp = await sheets.spreadsheets.values.get({
        spreadsheetId: alert.clientId,
        range: `${writeTab}!A1:CR5000`,
      });
      const allRows = tabResp.data.values || [];

      // Step 1: Find the last row with active job or slot data
      let lastJobRow = startRow - 1;
      const maxSlotCheckCol = writeTab === "Confirmed" ? 61 : 59;
      for (let i = startRow - 1; i < allRows.length; i++) {
        const row = allRows[i] || [];
        const hasA = row[0] !== undefined && String(row[0]).trim() !== "";
        const hasB = row[1] !== undefined && String(row[1]).trim() !== "";
        const hasRev = row[32] !== undefined && String(row[32]).trim() !== "";
        const hasRech = writeTab === "Confirmed" && hasNonZeroMoney_(row[17]);
        const hasDates = (row[37] !== undefined && String(row[37]).trim() !== "") || (row[38] !== undefined && String(row[38]).trim() !== "");

        let hasSlotData = false;
        for (let c = 41; c <= maxSlotCheckCol; c++) {
          if (row[c] !== undefined && String(row[c]).trim() !== "") { hasSlotData = true; break; }
        }
        if (!hasSlotData) {
          for (let c = 75; c <= 95; c++) {
            if (row[c] !== undefined && String(row[c]).trim() !== "") { hasSlotData = true; break; }
          }
        }

        if (hasA || hasB || hasRev || hasRech || hasDates || hasSlotData) {
          lastJobRow = i + 1; // 1-indexed
        }
      }

      // Step 2: Find the FIRST blank row beneath all existing jobs
      let newRow = Math.max(startRow, lastJobRow + 1);
      const blankIndices = [
        0, 1, 2, 3, 4,
        ...(writeTab === "Confirmed" ? [17, 46, 53, 60] : []),
        32, 33, 34, 35, 36, 37, 38, 39, 41, 42, 48, 55, 75, 82, 89
      ];
      for (let r = lastJobRow; r < allRows.length; r++) {
        const row = allRows[r] || [];
        const isBlank = blankIndices.every(idx => {
          const v = row[idx];
          if (idx === 17) return !hasNonZeroMoney_(v);
          return v === undefined || v === null || String(v).trim() === "";
        });
        if (isBlank) {
          newRow = r + 1; // 1-indexed
          break;
        }
      }
      console.log(`  Next available row on ${writeTab}: ${newRow}`);

      // Days to pay resolution: strictly integer number (0 to 365), never a date string, defaults to DataChgAlert!B52
      const daysVal = (v) => {
        if (v === undefined || v === null || v === "") return String(clientDefaultDays);
        const s = String(v).trim();
        if (/^[0-9]{4}[-/]/.test(s) || /[A-Za-z]{3}/.test(s) || /^[0-9]{1,2}\/[0-9]{1,2}\/[0-9]{2,4}/.test(s)) {
          return String(clientDefaultDays);
        }
        const p = parseInt(s.replace(/[^\d-]/g, ""), 10);
        return !isNaN(p) && p >= 0 && p <= 365 ? String(p) : String(clientDefaultDays);
      };

      // Parse cell updates from newJobData (structured) or fall back to text parsing
      const isJobCostingTabForCreate = isJobCostingStyle({ headers: allRows[0] || [] });
      const createCellUpdates = [];
      const jobCostingFormulaUpdates = [];

      if (option.newJobData && typeof option.newJobData === "object") {
        // Primary path: Claude returned structured newJobData - map fields to columns
        const d = option.newJobData;
        const strVal = (v) => String(v ?? "").trim();
        const numVal = (v) => String(v ?? "").replace(/[£,]/g, "").trim();

        const isJobCosting = isJobCostingTabForCreate;
        const confRechargedPairs = writeTab === "Confirmed"
          ? [
            ["R", numVal(d.rechargedExpenses)],
            ["AU", numVal(d.inv1OfWhichRechgd)],
            ["AV", strVal(d.inv1CostMonth)],
            ["BB", numVal(d.inv2OfWhichRechgd)],
            ["BC", strVal(d.inv2CostMonth)],
            ["BI", numVal(d.inv3OfWhichRechgd)],
            ["BJ", strVal(d.inv3CostMonth)],
          ]
          : [];
        const fieldMap = isJobCosting
          ? [
            ["A", strVal(d.clientName)],
            ["B", strVal(d.jobName)],
            ["C", strVal(d.projectCode)],
            ["D", toSheetDateFormat(new Date())],
            ["F", strVal(d.startDate)],
            ["G", strVal(d.endDate)],
            ["I", numVal(d.revenue)],
            ["AI", strVal(d.vatYesNo || "No")],
            ["AJ", strVal(d.projectType || "Project")],
            // Inv1
            ["AP", numVal(d.inv1Amount)],
            ["AQ", strVal(d.inv1Ref)],
            ["AR", strVal(d.inv1SentDate)],
            ["AS", daysVal(d.inv1DaysToPay)],
            ["AT", strVal(d.inv1Status || (d.inv1Amount ? "Sent" : ""))],
            // Inv2 (if present)
            ["AW", numVal(d.inv2Amount || "")],
            ["AX", strVal(d.inv2Ref || "")],
            ["AY", strVal(d.inv2SentDate || "")],
            ["AZ", d.inv2Amount ? daysVal(d.inv2DaysToPay) : ""],
            ["BA", strVal(d.inv2Status || "")],
            // Inv3 (if present)
            ["BD", numVal(d.inv3Amount || "")],
            ["BE", strVal(d.inv3Ref || "")],
            ["BF", strVal(d.inv3SentDate || "")],
            ["BG", d.inv3Amount ? daysVal(d.inv3DaysToPay) : ""],
            ["BH", strVal(d.inv3Status || "")],
            ...confRechargedPairs,
          ]
          : [
            ["A", strVal(d.clientName)],
            ["B", strVal(d.jobName)],
            ["C", strVal(d.projectCode)],
            ["D", toSheetDateFormat(new Date())],
            ["AG", numVal(d.revenue)],
            ["AH", numVal(d.directCosts || "0")],
            ["AI", strVal(d.vatYesNo || "No")],
            ["AJ", strVal(d.projectType || "Project")],
            ["AL", strVal(d.startDate)],
            ["AM", strVal(d.endDate)],
            // Inv1
            ["AP", numVal(d.inv1Amount)],
            ["AQ", strVal(d.inv1Ref)],
            ["AR", strVal(d.inv1SentDate)],
            ["AS", daysVal(d.inv1DaysToPay)],
            ["AT", strVal(d.inv1Status || (d.inv1Amount ? "Sent" : ""))],
            // Inv2 (if present)
            ["AW", numVal(d.inv2Amount || "")],
            ["AX", strVal(d.inv2Ref || "")],
            ["AY", strVal(d.inv2SentDate || "")],
            ["AZ", d.inv2Amount ? daysVal(d.inv2DaysToPay) : ""],
            ["BA", strVal(d.inv2Status || "")],
            // Inv3 (if present)
            ["BD", numVal(d.inv3Amount || "")],
            ["BE", strVal(d.inv3Ref || "")],
            ["BF", strVal(d.inv3SentDate || "")],
            ["BG", d.inv3Amount ? daysVal(d.inv3DaysToPay) : ""],
            ["BH", strVal(d.inv3Status || "")],
            ...confRechargedPairs,
          ];

        for (const [col, val] of fieldMap) {
          if (val !== "") createCellUpdates.push({ cell: `${col}${newRow}`, value: val });
        }

        if (isJobCosting) {
          const formulasMap = getJobCostingRowFormulasMap(writeTab, newRow);
          const colIdxToColLetter = (idx) => {
            let temp = idx + 1;
            let letter = "";
            while (temp > 0) {
              let mod = (temp - 1) % 26;
              letter = String.fromCharCode(65 + mod) + letter;
              temp = Math.floor((temp - mod) / 26);
            }
            return letter;
          };
          for (const [colIdxStr, formula] of Object.entries(formulasMap)) {
            const colLetter = colIdxToColLetter(parseInt(colIdxStr, 10));
            jobCostingFormulaUpdates.push({ cell: `${colLetter}${newRow}`, value: formula });
          }
        }
        console.log(`  newJobData parsed: ${createCellUpdates.length} fields (+${jobCostingFormulaUpdates.length} formulas)`);

      } else {
        // Fallback: try to parse from recommendedActions text
        for (const actionString of (option.recommendedActions || [])) {
          // Format 1: "write VALUE to Col X"
          const regex1 = /write\s+(.+?)\s+to\s+Col(?:umn)?\s+([A-Z]{1,3})(?:\s*[,.()\n]|$)/gi;
          let match1;
          while ((match1 = regex1.exec(actionString)) !== null) {
            const rawVal1 = match1[1].trim();
            const val1 = rawVal1.replace(/^["']|["']$/g, '').trim();
            if (val1 && (rawVal1.startsWith('"') || rawVal1.startsWith("'") || !/\bto\s+[A-Z]{1,3}\d+/i.test(rawVal1))) {
              createCellUpdates.push({ cell: `${match1[2]}${newRow}`, value: val1 });
            }
          }
        }
        if (createCellUpdates.length === 0) {
          // Format 2: "write VALUE to A251"
          for (const actionString of (option.recommendedActions || [])) {
            const regex2 = /write\s+(.+?)\s+to\s+([A-Z]{1,3}\d+)(?:\s*[,(]|$)/gi;
            let match2;
            while ((match2 = regex2.exec(actionString)) !== null) {
              const rawVal2 = match2[1].trim();
              const val2 = rawVal2.replace(/^["']|["']$/g, '').trim();
              if (val2 && (rawVal2.startsWith('"') || rawVal2.startsWith("'") || !/\bto\s+[A-Z]{1,3}\d+/i.test(rawVal2))) {
                createCellUpdates.push({ cell: match2[2], value: val2 });
              }
            }
          }
        }
        console.log(`  Text fallback parsed: ${createCellUpdates.length} fields`);
      }

      if (createCellUpdates.length === 0 && jobCostingFormulaUpdates.length === 0) {
        return res.status(400).json({ success: false, error: "Could not parse any cell writes from create_new recommendedActions. Check the Claude output format." });
      }

      // Sanitise and write
      const MONTHS_NEW = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
      const DAYS_TO_PAY_COLS = new Set(["AS", "AZ", "BG", "CB", "CI", "CP"]);

      const sanitiseNew = (cell, val) => {
        const colLetters = String(cell || "").replace(/[0-9]/g, "").toUpperCase();
        if (DAYS_TO_PAY_COLS.has(colLetters)) {
          return daysVal(val);
        }
        let v = String(val ?? "");
        if (v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1);
        const jsDateMatch = v.match(/^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)\s+(\w{3})\s+(\d{1,2})\s+(\d{4})/);
        if (jsDateMatch) {
          const day = jsDateMatch[2].padStart(2, "0");
          const yr = jsDateMatch[3].slice(-2);
          return `${day}-${jsDateMatch[1]}-${yr}`;
        }
        const isoMatch = v.match(/^(\d{4})-(\d{2})-(\d{2})(?:T|$)/);
        if (isoMatch) {
          const month = MONTHS_NEW[parseInt(isoMatch[2], 10) - 1] || isoMatch[2];
          return `${isoMatch[3]}-${month}-${isoMatch[1].slice(-2)}`;
        }
        return sanitizeFormulaInput(v);
      };

      const isProtectedJobCol = (colLetters) => {
        const colIdx0 = colLetters.split("").reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1;
        const revFormulaProtected = colIdx0 >= (writeTab === "Confirmed" ? 62 : 60) && colIdx0 <= 74;
        const dirCostTotalProtected = (colIdx0 >= 96 && colIdx0 <= 106) || colIdx0 === 40;
        if (revFormulaProtected || dirCostTotalProtected) return true;
        if (isJobCostingTabForCreate) {
          return (
            colIdx0 === 10 ||
            (colIdx0 >= 12 && colIdx0 <= 14) ||
            colIdx0 === 20 ||
            colIdx0 === 24 ||
            colIdx0 === 32 ||
            colIdx0 === 33 ||
            colIdx0 === 37 ||
            colIdx0 === 38
          );
        }
        return (colIdx0 >= 5 && colIdx0 <= 29 && !(writeTab === "Confirmed" && colIdx0 === 17)) || colIdx0 === 31;
      };
      const safeCreateUpdates = createCellUpdates.filter(({ cell }) => {
        const m = String(cell || "").match(/^([A-Z]{1,3})(\d+)$/);
        if (!m) return false;
        const rowNum = parseInt(m[2], 10);
        const colIdx0 = m[1].split("").reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1;
        if (rowNum < 2 || rowNum > 5000 || colIdx0 < 0 || colIdx0 >= 200) return false;
        if ((writeTab === "Confirmed" || writeTab === "Pipeline") && isProtectedJobCol(m[1])) return false;
        return true;
      });

      const createdTypeCell = safeCreateUpdates.find(u => String(u.cell || "").toUpperCase() === `AJ${newRow}`);
      const isCreatedRetainer =
        writeTab === "Confirmed" &&
        (String(option?.newJobData?.projectType || "").trim().toLowerCase() === "retainer" ||
          String(createdTypeCell?.value || "").trim().toLowerCase() === "retainer");

      await sheets.spreadsheets.values.batchUpdate({
        spreadsheetId: alert.clientId,
        _deferBackgroundRecompute: !isCreatedRetainer,
        requestBody: {
          data: [
            ...safeCreateUpdates.map(({ cell, value }) => ({
              range: `${writeTab}!${cell}`,
              values: [[sanitiseNew(cell, value)]],
            })),
            ...jobCostingFormulaUpdates.map(({ cell, value }) => ({
              range: `${writeTab}!${cell}`,
              values: [[value]],
            })),
          ],
          valueInputOption: "USER_ENTERED",
        },
      });

      console.log(`  ✅ Created new job at row ${newRow} with ${safeCreateUpdates.length + jobCostingFormulaUpdates.length} fields`);

      if (isCreatedRetainer) {
        provisionRetainerScheduleInBackground(sheets, {
          clientSheetId: alert.clientId,
          masterSheetId: alert.masterSheetId || alert.masterId,
          clientName: alert.clientName || "",
          parentRowNum: newRow,
          client: option?.newJobData?.clientName || "",
          jobName: option?.newJobData?.jobName || "",
        });
      }

      // Update handled hash & caches synchronously before returning so immediate reloads don't flash this alert
      const fingerprintHash2 = alert.fingerprintHash || buildAlertFingerprint(alert);
      await updateHandledAlertHash(automationCommanderSheetId, fingerprintHash2, "accepted").catch(() => { });
      try {
        const sessionUser = getSessionUser(req);
        const canRemoveClient = (cName) => req.isSystemAuthorized || !sessionUser || sessionUser.isAdmin || isUserAuthorizedForClient(sessionUser, cName);
        const targetIds = [fingerprintHash2, `${alert.sheetName}-${alert.rowNumber}`, `${alert.flagType || alert.type}-${alert.sheetName}-${alert.rowNumber}`].filter(Boolean);
        invalidatePrecomputedMemoryCache();
        prunePrecomputedInBackground_({
          targetIds,
          canRemoveClient,
          label: "handleAcceptOption(isCreateNew)",
        });
      } catch (rErr) { }
      await flushImmediateAndScheduleBackgroundClientRecomputes(sheets, alert?.clientName || "").catch(() => { });
      await invalidatePmaClientCache(
        alert.clientId,
        alert.masterSheetId || alert.masterId || null,
        ["jobs", "invoices", "outgoings", "retainers", "cash", "views"]
      ).catch(() => { });

      appendTriageLogBackground_(sheets, automationCommanderSheetId, [
        new Date().toISOString(),
        sanitizeFormulaInput(String(alert.type || alert.flagType || "")),
        sanitizeFormulaInput(`${alert.sheetName}-${alert.rowNumber}`),
        sanitizeFormulaInput(String(alert.clientName || "")),
        sanitizeFormulaInput(String(alert.summary?.amount || "")),
        sanitizeFormulaInput(JSON.stringify({ matchAnalysis: option.matchAnalysis })),
        "ACCEPTED",
        sanitizeFormulaInput(`Created new job at row ${newRow}: ${option.title}`),
      ]);

      // Sync full AlertMemory row in background via waitUntil
      const postLogPromise = (async () => {
        try {
          await ensureAlertMemoryTab(sheets, automationCommanderSheetId);
          const memoryRows2 = await queryAlertMemoryTargeted(sheets, automationCommanderSheetId, {
            hashes: [fingerprintHash2],
            clientName: alert.clientName || "",
          });
          const memoryRow2 = findMemoryRow(memoryRows2, fingerprintHash2);
          const alertSummary2 = alert.summary?.summary || `${alert.type} ${fingerprintHash2}`;
          if (memoryRow2 && (!memoryRow2.clientName || !alert.clientName || matchesClientName(alert.clientName, memoryRow2.clientName))) {
            await updateAlertMemoryRow(sheets, automationCommanderSheetId, memoryRow2.rowIndex, { ...memoryRow2, status: "accepted" });
          } else {
            await appendAlertMemoryRow(sheets, automationCommanderSheetId, {
              fingerprintHash: fingerprintHash2, alertType: alert.type || alert.flagType || "unknown",
              clientName: alert.clientName || "", alertSummary: alertSummary2,
              cachedOptionsJSON: "", status: "accepted", ignoreReason: "",
            });
          }
        } catch (postWriteErr) {
          console.log(`  ⚠️ Post-write logging failed (job was still created): ${postWriteErr.message}`);
        }
      })();
      if (typeof waitUntil === "function") {
        waitUntil(postLogPromise);
      } else {
        await postLogPromise;
      }

      const isAdminCallerCreate = Boolean(req.isSystemAuthorized || getSessionUser(req)?.isAdmin);
      return res.status(200).json({
        success: true,
        message: isAdminCallerCreate
          ? `Created new job at row ${newRow} in ${writeTab} tab`
          : `Created new job "${option.jobName || option.clientName || "Job"}"`,
        cellsWritten: createCellUpdates.length,
        ...(isAdminCallerCreate ? { newRow } : {}),
      });
    }
    const acceptDirectSessionUser = req?._liveSessionUser || sessionUserArg || getSessionUser(req);
    const directCellRes = await applyTriageCellUpdatesDirect({
      clientSheetId: alert.clientId,
      masterSheetId: alert.masterSheetId || alert.masterId || "",
      clientName: alert.clientName || "",
      option,
      alert,
      sessionUser: acceptDirectSessionUser,
      isSystemAuthorized: Boolean(req?.isSystemAuthorized),
    });
    if (directCellRes?.handled) {
      if (directCellRes.statusCode && !directCellRes.success) {
        return res.status(directCellRes.statusCode).json({ success: false, error: directCellRes.error });
      }
      if (directCellRes.writeTab === "Outgoings" && alert.masterSheetId) {
        const pullPromise = handleFireOutgoingsPull({
          body: {
            clientSheetId: alert.clientId,
            masterSheetId: alert.masterSheetId,
            clientName: alert.clientName,
          }
        }, { status: () => ({ json: () => { } }) }, sheets).catch(() => { });
        try { waitUntil(pullPromise); } catch (_) { }
      }
      const timestamp = new Date().toISOString();
      const alertAmount = alert.summary?.amount || alert.data?.amount || alert.data?.revenue || "";
      appendTriageLogBackground_(sheets, automationCommanderSheetId, [
        timestamp,
        sanitizeFormulaInput(String(alert.type || alert.flagType || "")),
        sanitizeFormulaInput(`${alert.sheetName}-${alert.rowNumber}`),
        sanitizeFormulaInput(String(alert.clientName || "")),
        sanitizeFormulaInput(String(alertAmount)),
        sanitizeFormulaInput(JSON.stringify({
          matchAnalysis: option.matchAnalysis,
          allocationBreakdown: option.allocationBreakdown,
        })),
        "ACCEPTED",
        sanitizeFormulaInput(`Option: ${option.title}`),
      ]);
      const fpHashFinal = alert.fingerprintHash || buildAlertFingerprint(alert);
      try {
        await ensureAlertMemoryTab(sheets, automationCommanderSheetId);
        const memoryRowsFinal = await queryAlertMemoryTargeted(sheets, automationCommanderSheetId, { hashes: [fpHashFinal] });
        const memRowFinal = findMemoryRow(memoryRowsFinal, fpHashFinal);
        const alertSummaryFinal = alert.summary?.summary || `${alert.type || alert.flagType} ${fpHashFinal}`;
        if (memRowFinal && (!memRowFinal.clientName || !alert.clientName || matchesClientName(alert.clientName, memRowFinal.clientName))) {
          await updateAlertMemoryRow(sheets, automationCommanderSheetId, memRowFinal.rowIndex, {
            ...memRowFinal, status: "accepted",
          });
        } else {
          await appendAlertMemoryRow(sheets, automationCommanderSheetId, {
            fingerprintHash: fpHashFinal,
            alertType: alert.type || alert.flagType || "unknown",
            clientName: alert.clientName || "",
            alertSummary: alertSummaryFinal,
            cachedOptionsJSON: "", status: "accepted", ignoreReason: "",
          });
        }
      } catch (memErr) {
        console.log(`  ⚠ AlertMemory update failed (non-fatal): ${memErr.message}`);
      }
      try {
        const canRemoveClient = (cName) => req.isSystemAuthorized || !acceptDirectSessionUser || acceptDirectSessionUser.isAdmin || isUserAuthorizedForClient(acceptDirectSessionUser, cName);
        const targetIds = [fpHashFinal, `${alert.sheetName}-${alert.rowNumber}`, `${alert.flagType || alert.type}-${alert.sheetName}-${alert.rowNumber}`].filter(Boolean);
        invalidatePrecomputedMemoryCache();
        prunePrecomputedInBackground_({
          targetIds,
          canRemoveClient,
          label: "handleAcceptOption(final:direct)",
        });
      } catch (rErr) { }
      const alertCat = (() => {
        const t = String(alert.type || alert.alertType || alert.flagType || "").toLowerCase();
        if (t.includes("inv")) return "INVOICES";
        if (t.includes("exp") || t.includes("dir") || t.includes("cost") || t.includes("vendor")) return "EXPENSES";
        if (t.includes("crm")) return "CRM";
        if (t.includes("ret")) return "RETAINER";
        return "TRIAGE";
      })();
      logPmaActivity(sheets, {
        automationCommanderSheetId,
        clientName: alert.clientName || "",
        category: alertCat,
        action: "Alert Option Accepted",
        summary: `Accepted option for ${alert.clientName || "Client"} (${alert.type || alert.flagType || "alert"}): "${option.title || option.label || "Option"}"`,
        details: {
          alertType: alert.type || alert.alertType || alert.flagType,
          optionTitle: option.title || option.label,
          matchType: option.matchType,
          clientName: alert.clientName,
          cellsWritten: directCellRes.cellsWritten,
        }
      }).catch(e => console.error("PMA log failed:", e));
      await invalidatePmaClientCache(
        alert?.clientId || alert?.clientSheetId || null,
        directCellRes.masterSheetId || alert?.masterSheetId || alert?.masterId || null,
        ["jobs", "invoices", "outgoings", "retainers", "cash", "views"]
      ).catch(() => { });
      const isAdminCallerFinal = Boolean(req.isSystemAuthorized || acceptDirectSessionUser?.isAdmin);
      return res.status(200).json({
        success: true,
        message: isAdminCallerFinal ? "Option accepted and applied" : "Option accepted and applied",
        cellsWritten: directCellRes.cellsWritten,
      });
    }

    const cellUpdates = [];
    if (option.recommendedActions && Array.isArray(option.recommendedActions)) {
      for (const actionString of option.recommendedActions) {
        if (actionString.includes("Write") || actionString.includes("write")) {
          const regex = /write\s+(.+?)\s+to\s+([A-Z]{1,3}\d+)(?:\s*[,(]|$)/gi;
          let match;
          while ((match = regex.exec(actionString)) !== null) {
            let value = match[1].trim();
            const cell = match[2];
            // Reject malformed captures where an unquoted value itself contains a cell reference
            // e.g. "to CI51, write Received" - allow quoted values like "Studio A1" or "B2B Ltd"
            const isQuotedValue = (value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"));
            if (!isQuotedValue && /\bto\s+[A-Z]{1,3}\d+/i.test(value)) {
              console.log(`  ⚠ Skipping malformed write action - value "${value}" contains cell reference`);
              continue;
            }
            if (!isQuotedValue && /[A-Z]{1,3}\d+/.test(value) && value.includes(",")) {
              console.log(`  ⚠ Skipping malformed write action - value "${value}" contains cell reference`);
              continue;
            }
            // Strip surrounding quotes if Claude wrapped the value in them
            value = value.replace(/^["']|["']$/g, '').trim();
            // Allow empty string writes - these are intentional slot clears (e.g. clearing a MANUAL-INV placeholder)
            if (cell && value !== undefined) cellUpdates.push({ cell, value });
          }
        }
      }
    }

    if (option.vatUpdate && Array.isArray(option.vatUpdate.cells)) {
      for (const cell of option.vatUpdate.cells) {
        if (!cellUpdates.some(u => u.cell === cell)) {
          cellUpdates.push({ cell, value: option.vatUpdate.newValue });
        }
      }
    }

    // Safety fallback: if this is an Outgoings tab update but no cells were parsed from recommendedActions,
    // resolve the vendor row directly in handleAcceptOption!
    if (cellUpdates.length === 0 && (option.tabName === "Outgoings" || alert.sheetName === "DirComp" || alert.type === "expense")) {
      const isVatAction = (option.title && /vat/i.test(option.title)) || (option.recommendedActions && option.recommendedActions.some(a => /vat/i.test(a)));
      if (isVatAction) {
        const newVatVal = (option.title && /to\s+["']?no["']?/i.test(option.title)) ? "No" : "Yes";
        const txId = String(alert.data?.confirmed?.[0] || alert.data?.accounting?.[6] || alert.summary?.appId || alert.summary?.transactionId || "").trim();
        const expectedVendor = String(option.jobName || alert.summary?.job || alert.data?.confirmed?.[3] || "").trim().toLowerCase();

        let resolvedRow = -1;
        try {
          const ogResp = await sheets.spreadsheets.get({
            spreadsheetId: alert.clientId,
            ranges: ["Outgoings!A13:AV110"],
            fields: "sheets(data(rowData(values(note,formattedValue))))",
          });
          const ogRows = ogResp?.data?.sheets?.[0]?.data?.[0]?.rowData || [];

          if (txId) {
            for (let i = 0; i < ogRows.length; i++) {
              const vals = ogRows[i]?.values || [];
              if (vals.some(c => (c?.note || "").includes(txId))) {
                resolvedRow = i + 13;
                break;
              }
            }
          }
          if (resolvedRow === -1 && expectedVendor) {
            const cleanExpected = expectedVendor.replace(/[^a-z0-9]/g, "");
            for (let i = 0; i < ogRows.length; i++) {
              const rowV = String(ogRows[i]?.values?.[0]?.formattedValue || "").toLowerCase().replace(/[^a-z0-9]/g, "");
              if (rowV && (rowV === cleanExpected || rowV.includes(cleanExpected) || cleanExpected.includes(rowV))) {
                resolvedRow = i + 13;
                break;
              }
            }
          }
          if (resolvedRow !== -1) {
            console.log(`  ✅ Safety fallback resolved Outgoings vendor row: B${resolvedRow} = "${newVatVal}"`);
            cellUpdates.push({ cell: `B${resolvedRow}`, value: newVatVal });
          }
        } catch (fbErr) {
          console.warn("Outgoings safety fallback resolution error:", fbErr.message);
        }
      }
    }

    console.log(`  Parsed ${cellUpdates.length} cell updates`);

    if (cellUpdates.length === 0) {
      console.error(`  ❌ No cell updates could be parsed or resolved for option: "${option.title}"`);
      return res.status(400).json({
        success: false,
        error: `Could not identify any cells to update in the spreadsheet for "${option.jobName || option.title}". No changes were written.`,
      });
    }

    // ── ROW RE-VERIFICATION ──────────────────────────────────────────────
    // Cell references were generated at analysis time pointing to Confirmed tab rows.
    // Before writing, verify the job is still at the expected row by matching
    // client + job name. If rows have shifted, remap all cell references.
    if (cellUpdates.length > 0) {
      const alertType = alert.type || alert.sheetName;

      if (alertType === "invoice" || alert.sheetName === "InvComp" ||
        alertType === "expense" || alert.sheetName === "DirComp" ||
        alertType === "crm" || alert.sheetName === "CRMComp") {

        // Determine which tab the cell references point to
        const verifyTab = option.tabName || ((alertType === "crm" || alert.sheetName === "CRMComp")
          ? (alert.mode === "Pipeline" ? "Pipeline" : "Confirmed")
          : "Confirmed");

        // Extract the expected row number from the first cell reference
        // e.g. "AP52" → row 52
        const firstCell = cellUpdates[0]?.cell || "";
        const firstRowMatch = firstCell.match(/^[A-Z]+(\d+)$/);
        if (firstRowMatch) {
          const expectedRow = parseInt(firstRowMatch[1], 10);

          // Determine the expected job name from the option
          const expectedJobName = (option.jobName || option.matchingDetails?.unmatchedJobSummary?.jobName || "").trim().toLowerCase();
          const expectedClient = (option.matchingDetails?.unmatchedJobSummary?.clientName || alert.clientName || "").trim().toLowerCase();

          if (verifyTab === "Outgoings") {
            try {
              const outgoingsResp = await sheets.spreadsheets.values.get({
                spreadsheetId: alert.clientId,
                range: "Outgoings!A13:B110",
              });
              const ogRows = outgoingsResp.data.values || [];
              const expectedVendor = expectedJobName.toLowerCase().trim();
              let foundRow = -1;
              for (let i = 0; i < ogRows.length; i++) {
                const v = String(ogRows[i]?.[0] || "").toLowerCase().trim();
                if (!v) continue;
                if (v === expectedVendor || (expectedVendor && (v.includes(expectedVendor) || expectedVendor.includes(v)))) {
                  foundRow = i + 13;
                  break;
                }
              }
              if (foundRow !== -1 && foundRow !== expectedRow) {
                const rowShift = foundRow - expectedRow;
                console.log(`  ⚠️ Vendor row shift in Outgoings: was ${expectedRow}, now ${foundRow}`);
                for (const update of cellUpdates) {
                  update.cell = update.cell.replace(/^([A-Z]+)(\d+)$/, (_, col, row) =>
                    `${col}${parseInt(row, 10) + rowShift}`
                  );
                }
              }
            } catch (ogErr) {
              console.log(`  ⚠ Outgoings row verification error: ${ogErr.message}`);
            }
          } else if (expectedJobName) {
            // Re-read the Confirmed/Pipeline tab fresh - cols A:AM covers client, job, revenue (AG), start date (AL)
            const verifyResp = await sheets.spreadsheets.values.get({
              spreadsheetId: alert.clientId,
              range: `${verifyTab}!A1:AM5000`,
            });
            const verifyRows = verifyResp.data.values || [];

            // Check if the expected row still has the right job
            const currentRow = verifyRows[expectedRow - 1] || [];
            const currentClient = String(currentRow[0] || "").trim().toLowerCase();
            const currentJob = String(currentRow[1] || "").trim().toLowerCase();
            const currentRevenue = String(currentRow[32] || "").trim(); // AG = index 32
            const currentStart = String(currentRow[37] || "").trim(); // AL = index 37

            // Expected revenue and start date from the option
            const expectedRevenue = String(option.matchingDetails?.unmatchedJobSummary?.revenue || "").trim();
            const expectedStart = String(option.matchingDetails?.unmatchedJobSummary?.startDate || "").trim();
            const parseRevNum = (v) => {
              const s = String(v ?? "").replace(/[£$€,\s]/g, "").trim();
              if (!s) return null;
              const n = parseFloat(s);
              return Number.isFinite(n) ? n : null;
            };
            const expectedRevNum = parseRevNum(expectedRevenue);

            const jobMatches = (r, { requireParentFields = false } = {}) => {
              const rJob = String(r[1] || "").trim().toLowerCase();
              const rRevenue = String(r[32] || "").trim();
              const rStart = String(r[37] || "").trim();
              if (rJob !== expectedJobName) return false;
              if (expectedRevNum !== null && Math.abs(expectedRevNum) > 0.001) {
                const rRevNum = parseRevNum(rRevenue);
                if (rRevNum !== null) {
                  if (Math.abs(rRevNum - expectedRevNum) > 0.01) return false;
                } else if (requireParentFields) {
                  return false;
                }
              } else if (expectedRevenue) {
                if (rRevenue && rRevenue.toLowerCase() !== expectedRevenue.toLowerCase()) return false;
                if (requireParentFields && !rRevenue) return false;
              }
              if (expectedStart && rStart && rStart !== expectedStart) return false;
              if (requireParentFields && expectedStart && !rStart) return false;
              return true;
            };

            if (!jobMatches(currentRow, { requireParentFields: false })) {
              // Row has shifted - find the job parent row first by name + revenue + start date
              console.log(`  ⚠️ Job not at expected row ${expectedRow}.`);
              console.log(`  Expected: job="${expectedJobName}" revenue="${expectedRevenue}" start="${expectedStart}"`);
              console.log(`  Found at row ${expectedRow}: job="${String(currentRow[1] || "").trim()}" revenue="${String(currentRow[32] || "").trim()}" start="${String(currentRow[37] || "").trim()}"`);
              let foundRow = -1;
              for (let i = 0; i < verifyRows.length; i++) {
                if (jobMatches(verifyRows[i], { requireParentFields: true })) {
                  foundRow = i + 1; // 1-indexed
                  break;
                }
              }
              if (foundRow === -1) {
                for (let i = 0; i < verifyRows.length; i++) {
                  if (jobMatches(verifyRows[i], { requireParentFields: false })) {
                    foundRow = i + 1; // 1-indexed
                    break;
                  }
                }
              }
              if (foundRow === -1) {
                // Log nearby rows to help diagnose format mismatches
                for (let i = Math.max(0, expectedRow - 3); i < Math.min(verifyRows.length, expectedRow + 3); i++) {
                  const r = verifyRows[i] || [];
                  console.log(`  Nearby row ${i + 1}: client="${String(r[0] || "").trim()}" job="${String(r[1] || "").trim()}" revenue="${String(r[32] || "").trim()}" start="${String(r[37] || "").trim()}"`);
                }
                return res.status(409).json({
                  success: false,
                  error: `Job "${option.jobName || expectedJobName}" could not be found in the ${verifyTab} tab. Please go back to the alert list and click this alert again to refresh the analysis before accepting.`,
                });
              }
              const rowShift = foundRow - expectedRow;
              console.log(`  ⚠️ Row shift detected for "${expectedJobName}": was row ${expectedRow}, now row ${foundRow} (shift: ${rowShift > 0 ? "+" : ""}${rowShift})`);
              for (const update of cellUpdates) {
                update.cell = update.cell.replace(/^([A-Z]+)(\d+)$/, (_, col, row) =>
                  `${col}${parseInt(row, 10) + rowShift}`
                );
              }
            } else {
              console.log(`  ✓ Job "${expectedJobName}" confirmed at row ${expectedRow} in ${verifyTab}`);
            }
          }
        }
      }
    }

    // Determine which tab to write to based on alert type (strictly allowlisted)
    const ALLOWED_WRITE_TABS = new Set(["Confirmed", "Pipeline", "Outgoings"]);
    const defaultWriteTab = (alert.type === "crm" || alert.sheetName === "CRMComp")
      ? (alert.mode === "Pipeline" ? "Pipeline" : "Confirmed")
      : "Confirmed";
    const writeTab = ALLOWED_WRITE_TABS.has(option.tabName) ? option.tabName : defaultWriteTab;

    // ── LIVE SLOT RESOLUTION (for Confirmed/Pipeline invoice & expense placements) ──
    let liveResolvedSlotInfo = null;
    if ((writeTab === "Confirmed" || writeTab === "Pipeline") && cellUpdates.length > 0) {
      const invColToSlot = writeTab === "Confirmed"
        ? {
          AP: { s: 1, f: "a" }, AQ: { s: 1, f: "ref" }, AR: { s: 1, f: "sent" }, AS: { s: 1, f: "days" }, AT: { s: 1, f: "st" }, AU: { s: 1, f: "rech" }, AV: { s: 1, f: "cm" },
          AW: { s: 2, f: "a" }, AX: { s: 2, f: "ref" }, AY: { s: 2, f: "sent" }, AZ: { s: 2, f: "days" }, BA: { s: 2, f: "st" }, BB: { s: 2, f: "rech" }, BC: { s: 2, f: "cm" },
          BD: { s: 3, f: "a" }, BE: { s: 3, f: "ref" }, BF: { s: 3, f: "sent" }, BG: { s: 3, f: "days" }, BH: { s: 3, f: "st" }, BI: { s: 3, f: "rech" }, BJ: { s: 3, f: "cm" },
        }
        : {
          AP: { s: 1, f: "a" }, AQ: { s: 1, f: "ref" }, AR: { s: 1, f: "sent" }, AS: { s: 1, f: "days" }, AT: { s: 1, f: "st" },
          AW: { s: 2, f: "a" }, AX: { s: 2, f: "ref" }, AY: { s: 2, f: "sent" }, AZ: { s: 2, f: "days" }, BA: { s: 2, f: "st" },
          BD: { s: 3, f: "a" }, BE: { s: 3, f: "ref" }, BF: { s: 3, f: "sent" }, BG: { s: 3, f: "days" }, BH: { s: 3, f: "st" },
        };
      const invSlotToCol = writeTab === "Confirmed"
        ? {
          1: { a: "AP", ref: "AQ", sent: "AR", days: "AS", st: "AT", rech: "AU", cm: "AV" },
          2: { a: "AW", ref: "AX", sent: "AY", days: "AZ", st: "BA", rech: "BB", cm: "BC" },
          3: { a: "BD", ref: "BE", sent: "BF", days: "BG", st: "BH", rech: "BI", cm: "BJ" },
        }
        : {
          1: { a: "AP", ref: "AQ", sent: "AR", days: "AS", st: "AT" },
          2: { a: "AW", ref: "AX", sent: "AY", days: "AZ", st: "BA" },
          3: { a: "BD", ref: "BE", sent: "BF", days: "BG", st: "BH" },
        };
      const expColToSlot = {
        BX: { s: 1, f: "d" }, BY: { s: 1, f: "a" }, BZ: { s: 1, f: "v" }, CA: { s: 1, f: "dt" }, CB: { s: 1, f: "dp" }, CC: { s: 1, f: "st" }, CD: { s: 1, f: "id" },
        CE: { s: 2, f: "d" }, CF: { s: 2, f: "a" }, CG: { s: 2, f: "v" }, CH: { s: 2, f: "dt" }, CI: { s: 2, f: "dp" }, CJ: { s: 2, f: "st" }, CK: { s: 2, f: "id" },
        CL: { s: 3, f: "d" }, CM: { s: 3, f: "a" }, CN: { s: 3, f: "v" }, CO: { s: 3, f: "dt" }, CP: { s: 3, f: "dp" }, CQ: { s: 3, f: "st" }, CR: { s: 3, f: "id" },
      };
      const expSlotToCol = {
        1: { d: "BX", a: "BY", v: "BZ", dt: "CA", dp: "CB", st: "CC", id: "CD" },
        2: { d: "CE", a: "CF", v: "CG", dt: "CH", dp: "CI", st: "CJ", id: "CK" },
        3: { d: "CL", a: "CM", v: "CN", dt: "CO", dp: "CP", st: "CQ", id: "CR" },
      };

      const nonBlankSlotWrites = cellUpdates.filter(u => String(u.value ?? "").trim() !== "");
      const firstInvWrite = nonBlankSlotWrites.find(u => {
        const m = String(u.cell || "").match(/^([A-Z]+)(\d+)$/);
        return m && invColToSlot[m[1]];
      });
      const firstExpWrite = !firstInvWrite && nonBlankSlotWrites.find(u => {
        const m = String(u.cell || "").match(/^([A-Z]+)(\d+)$/);
        return m && expColToSlot[m[1]];
      });

      if (firstInvWrite) {
        const m = String(firstInvWrite.cell).match(/^([A-Z]+)(\d+)$/);
        const origSlot = invColToSlot[m[1]].s;
        const origRow = parseInt(m[2], 10);
        const seedRows = [option.parentJobRow, option.jobRow, origRow].filter(Boolean);
        try {
          const resolved = await resolveLiveInvoiceSlot_(
            sheets,
            alert.clientId,
            writeTab,
            seedRows,
            origRow,
            origSlot,
            {
              amount: alert.summary?.amount || 0,
              invoiceNo: alert.summary?.invoiceNo || "",
              status: alert.summary?.status || "Sent"
            },
            {
              preferRequestedIfValid: false,
              jobClient: option.jobDetails?.clientName || alert.summary?.client || "",
              jobName: option.jobName || option.jobDetails?.jobName || ""
            }
          );
          if (resolved?.rowNum && resolved?.slotNum) {
            liveResolvedSlotInfo = { type: "invoice", rowNum: resolved.rowNum, slotNum: resolved.slotNum, allRowNums: resolved.allRowNums || [resolved.rowNum], group: resolved.group || null };
            if (resolved.rowNum !== origRow || resolved.slotNum !== origSlot) {
              console.log(`  🔄 Live invoice slot remapped from Row ${origRow} Slot ${origSlot} -> Row ${resolved.rowNum} Slot ${resolved.slotNum}`);
              for (const u of cellUpdates) {
                const um = String(u.cell || "").match(/^([A-Z]+)(\d+)$/);
                if (um && parseInt(um[2], 10) === origRow && invColToSlot[um[1]]?.s === origSlot && String(u.value ?? "").trim() !== "") {
                  const fieldKey = invColToSlot[um[1]].f;
                  u.cell = `${invSlotToCol[resolved.slotNum][fieldKey]}${resolved.rowNum}`;
                }
              }
            }
            if (writeTab === "Confirmed" && resolved.parentRowNum) {
              for (const u of cellUpdates) {
                const rm = String(u.cell || "").match(/^R(\d+)$/i);
                if (rm && parseInt(rm[1], 10) !== resolved.parentRowNum) {
                  console.log(`  🔄 Anchored job recharged cell ${u.cell} -> R${resolved.parentRowNum}`);
                  u.cell = `R${resolved.parentRowNum}`;
                }
              }
            }
            if (alert.type === "invoice" || alert.sheetName === "InvComp") {
              const authInvClient = String(alert.summary?.client || alert.data?.accounting?.[0] || "").trim();
              const existingParentClient = String(resolved.parentClient || "").trim();
              if (authInvClient && authInvClient.toLowerCase() !== existingParentClient.toLowerCase()) {
                const clientRowsToSync = resolved.explicitClientRowNums?.length
                  ? resolved.explicitClientRowNums
                  : [resolved.parentRowNum || origRow];
                for (const r of clientRowsToSync) {
                  const targetCell = `A${r}`;
                  if (!cellUpdates.some(u => String(u.cell || "").toUpperCase() === targetCell)) {
                    cellUpdates.push({ cell: targetCell, value: authInvClient });
                  }
                }
              }
            }
          }
        } catch (liveInvErr) {
          console.warn("handleAcceptOption live invoice slot check skipped:", liveInvErr.message);
        }
      } else if (firstExpWrite) {
        const m = String(firstExpWrite.cell).match(/^([A-Z]+)(\d+)$/);
        const origSlot = expColToSlot[m[1]].s;
        const origRow = parseInt(m[2], 10);
        const seedRows = [option.jobRow, origRow].filter(Boolean);
        try {
          const resolved = await resolveLiveExpenseSlot_(
            sheets,
            alert.clientId,
            writeTab,
            seedRows,
            origRow,
            origSlot,
            {
              amount: alert.summary?.amount || 0,
              description: alert.summary?.description || alert.summary?.reference || "",
              appId: alert.summary?.transactionId || alert.summary?.appId || "",
              status: alert.summary?.status || ""
            },
            {
              preferRequestedIfValid: false,
              jobClient: option.jobDetails?.clientName || alert.clientName || "",
              jobName: option.jobName || option.jobDetails?.jobName || ""
            }
          );
          if (resolved?.rowNum && resolved?.slotNum) {
            liveResolvedSlotInfo = { type: "expense", rowNum: resolved.rowNum, slotNum: resolved.slotNum, allRowNums: resolved.allRowNums || [resolved.rowNum], group: resolved.group || null };
            if (resolved.rowNum !== origRow || resolved.slotNum !== origSlot) {
              console.log(`  🔄 Live expense slot remapped from Row ${origRow} Slot ${origSlot} -> Row ${resolved.rowNum} Slot ${resolved.slotNum}`);
              for (const u of cellUpdates) {
                const um = String(u.cell || "").match(/^([A-Z]+)(\d+)$/);
                if (um && parseInt(um[2], 10) === origRow && expColToSlot[um[1]]?.s === origSlot && String(u.value ?? "").trim() !== "") {
                  const fieldKey = expColToSlot[um[1]].f;
                  u.cell = `${expSlotToCol[resolved.slotNum][fieldKey]}${resolved.rowNum}`;
                }
              }
            }
          }
        } catch (liveExpErr) {
          console.warn("handleAcceptOption live expense slot check skipped:", liveExpErr.message);
        }
      }
    }

    // Batch write all cells, always prefixed with the tab name
    if (cellUpdates.length > 0) {

      // Sanitise values before writing:
      // 1. Strip surrounding quotes - Claude sometimes writes "" for empty, which would
      //    appear as literal quote characters in the sheet rather than a blank cell.
      // 2. Reformat JS date strings (e.g. "Mon Mar 23 2026 00:00:00 GMT+0000") to "23-Mar-26"
      const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
      const sanitiseValue = (val) => {
        let v = String(val ?? "");
        // Strip surrounding double quotes (e.g. "" → empty, "foo" → foo)
        if (v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1);
        // Strip leading currency symbols so numbers are stored as numeric values
        v = v.replace(/^[£$€]/, "");
        // Detect JS Date toString format: "Mon Mar 23 2026 00:00:00 GMT..."
        const jsDateMatch = v.match(/^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)\s+(\w{3})\s+(\d{1,2})\s+(\d{4})/);
        if (jsDateMatch) {
          const month = jsDateMatch[1];
          const day = jsDateMatch[2].padStart(2, "0");
          const year = jsDateMatch[3].slice(-2);
          return `${day}-${month}-${year}`;
        }
        // Also handle ISO date strings (e.g. "2026-03-23T00:00:00.000Z")
        const isoDateMatch = v.match(/^(\d{4})-(\d{2})-(\d{2})(?:T|$)/);
        if (isoDateMatch) {
          const year = isoDateMatch[1].slice(-2);
          const month = MONTHS[parseInt(isoDateMatch[2], 10) - 1] || isoDateMatch[2];
          const day = isoDateMatch[3];
          return `${day}-${month}-${year}`;
        }
        return sanitizeFormulaInput(v);
      };

      // Columns that must always be stored as text, never as numbers.
      // Invoice references (AQ/AX/BE), App IDs (BX/CF/CN), project codes (AC),
      // client name (A), job name (B), VAT setting (AI).
      const TEXT_ONLY_COLS = new Set(["A", "B", "AC", "AI", "AQ", "AX", "BE", "BX", "CF", "CN"]);
      const forceText = (cell, val) => {
        // Extract column letters from cell reference e.g. "AQ65" → "AQ"
        const colMatch = cell.match(/^([A-Z]+)/);
        const col = colMatch ? colMatch[1] : "";
        if (TEXT_ONLY_COLS.has(col) && /^\d+$/.test(String(val).trim())) {
          // Prefix with apostrophe to force Sheets to treat as text
          return `'${val}`;
        }
        return sanitizeFormulaInput(String(val ?? ""));
      };

      let isJobCostingWriteTab = false;
      if (writeTab === "Confirmed" || writeTab === "Pipeline") {
        const touchesRange5to38 = cellUpdates.some(({ cell }) => {
          const m = String(cell || "").match(/^([A-Z]{1,3})(\d+)$/);
          if (!m) return false;
          const idx0 = m[1].split("").reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1;
          return idx0 >= 5 && idx0 <= 38;
        });
        if (touchesRange5to38) {
          try {
            const hdrResp = await sheets.spreadsheets.values.get({
              spreadsheetId: alert.clientId,
              range: `${writeTab}!A1:AZ1`,
            });
            const hdrRow = hdrResp.data?.values?.[0] || [];
            isJobCostingWriteTab = isJobCostingStyle({ headers: hdrRow });
          } catch (hdrErr) {
            console.warn(`Header lookup skipped for ${writeTab}:`, hdrErr.message);
          }
        }
      }

      const protectedOutgoingsRows = new Set();
      if (writeTab === "Outgoings") {
        const touchesRechRowRange = cellUpdates.some(({ cell }) => {
          const m = String(cell || "").match(/^([A-Z]{1,3})(\d+)$/);
          if (!m) return false;
          const rn = parseInt(m[2], 10);
          return rn >= 220 && rn <= 235;
        });
        if (touchesRechRowRange) {
          try {
            const ogSysResp = await sheets.spreadsheets.values.get({
              spreadsheetId: alert.clientId,
              range: "Outgoings!A220:A235",
            });
            const ogSysRows = ogSysResp.data?.values || [];
            ogSysRows.forEach((r, idx) => {
              const label = String(r?.[0] || "").trim().toLowerCase();
              if (label === "recharged expenses (forecast)" || label === "recharged expenses recovery") {
                protectedOutgoingsRows.add(220 + idx);
              }
            });
          } catch (ogSysErr) {
            console.warn("Outgoings protected row check skipped:", ogSysErr.message);
          }
        }
      }

      const isProtectedJobCol2 = (colLetters) => {
        const colIdx0 = colLetters.split("").reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1;
        const revFormulaProtected = colIdx0 >= (writeTab === "Confirmed" ? 62 : 60) && colIdx0 <= 74;
        const dirCostTotalProtected = (colIdx0 >= 96 && colIdx0 <= 106) || colIdx0 === 40;
        if (revFormulaProtected || dirCostTotalProtected) return true;
        if (isJobCostingWriteTab) {
          return (
            colIdx0 === 10 ||
            (colIdx0 >= 12 && colIdx0 <= 14) ||
            colIdx0 === 20 ||
            colIdx0 === 24 ||
            colIdx0 === 32 ||
            colIdx0 === 33 ||
            colIdx0 === 37 ||
            colIdx0 === 38
          );
        }
        return (colIdx0 >= 5 && colIdx0 <= 29 && !(writeTab === "Confirmed" && colIdx0 === 17)) || colIdx0 === 31;
      };
      const acceptSessionUser = req?._liveSessionUser || sessionUserArg || getSessionUser(req);
      const callerCanViewSalaries = Boolean(req?.isSystemAuthorized || canViewSalariesAndDividends(acceptSessionUser));
      const minAllowedRow = writeTab === "Outgoings" ? 13 : 2;
      const maxAllowedRow = writeTab === "Outgoings" ? 238 : 5000;
      const isEditableOutgoingsCol_ = (colIdx0) =>
        (colIdx0 >= 0 && colIdx0 <= 5) ||
        (colIdx0 >= 6 && colIdx0 <= 17) ||
        (colIdx0 >= 21 && colIdx0 <= 32) ||
        (colIdx0 >= 36 && colIdx0 <= 47);
      const safeCellUpdates = cellUpdates.filter(({ cell }) => {
        const m = String(cell || "").match(/^([A-Z]{1,3})(\d+)$/);
        if (!m) return false;
        const rowNum = parseInt(m[2], 10);
        const colIdx0 = m[1].split("").reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1;
        if (rowNum < minAllowedRow || rowNum > maxAllowedRow) return false;
        if (colIdx0 < 0 || colIdx0 >= 200) return false;
        if (writeTab === "Outgoings") {
          if (protectedOutgoingsRows.has(rowNum)) return false;
          if (!isEditableOutgoingsCol_(colIdx0)) return false;
          const isAllowedOutgRow =
            (rowNum >= 13 && rowNum <= 110) ||
            (rowNum >= 126 && rowNum <= 224) ||
            (callerCanViewSalaries && ((rowNum >= 115 && rowNum <= 123) || (rowNum >= 230 && rowNum <= 238)));
          if (!isAllowedOutgRow) return false;
        }
        if ((writeTab === "Confirmed" || writeTab === "Pipeline") && isProtectedJobCol2(m[1])) return false;
        return true;
      });

      const baseUpdates = safeCellUpdates.map((u) => ({
        ...u,
        sanitisedValue: sanitiseValue(u.value),
      }));

      let liveFormulasByCell = {};
      let liveValuesByCell = {};
      const formulaInspectCells = [
        ...new Set(
          baseUpdates
            .map((u) => String(u.cell || "").trim().toUpperCase())
            .filter((c) => /^(?:R|AP|AW|BD|AU|BB|BI)\d+$/.test(c))
        ),
      ];

      if (writeTab === "Confirmed" && formulaInspectCells.length > 0) {
        try {
          const inspectRanges = formulaInspectCells.map((c) => `${writeTab}!${c}`);
          const [fBatchResp, uBatchResp] = await Promise.all([
            sheets.spreadsheets.values.batchGet({
              spreadsheetId: alert.clientId,
              ranges: inspectRanges,
              valueRenderOption: "FORMULA",
            }),
            sheets.spreadsheets.values.batchGet({
              spreadsheetId: alert.clientId,
              ranges: inspectRanges,
              valueRenderOption: "UNFORMATTED_VALUE",
            }),
          ]);
          const fRanges = fBatchResp?.data?.valueRanges || [];
          const uRanges = uBatchResp?.data?.valueRanges || [];
          formulaInspectCells.forEach((cellKey, idx) => {
            liveFormulasByCell[cellKey] = fRanges[idx]?.values?.[0]?.[0] ?? "";
            liveValuesByCell[cellKey] = uRanges[idx]?.values?.[0]?.[0] ?? "";
          });
        } catch (formulaReadErr) {
          console.warn("handleAcceptOption live formula lookup skipped:", formulaReadErr.message);
        }
      }

      const preparedUpdates = applyFormulaPreservingUpdates_({
        updates: baseUpdates,
        liveFormulasByCell,
        liveValuesByCell,
      });

      const sanitisedMap = new Map();
      for (const u of preparedUpdates) {
        const cellKey = String(u.cell || "").toUpperCase();
        sanitisedMap.set(
          cellKey,
          u.numericValue !== null && u.numericValue !== undefined ? String(u.numericValue) : u.writeValue
        );
      }

      const writtenCellUpdates = preparedUpdates.filter((u) => !u.skipWrite);
      let finalBatchData = writtenCellUpdates.map((u) => ({
        range: `${writeTab}!${u.cell}`,
        values: [[u.isFormulaWrite ? u.writeValue : forceText(u.cell, u.writeValue)]],
      }));
      let acceptNormGroup = null;
      let acceptRelocations = [];

      const willAdjustPlaceholders = Boolean(
        liveResolvedSlotInfo && (writeTab === "Confirmed" || writeTab === "Pipeline")
      );
      if (willAdjustPlaceholders) {
        try {
          acceptNormGroup =
            liveResolvedSlotInfo.group ||
            (await resolveFullJobRowGroup_(sheets, alert.clientId, writeTab, liveResolvedSlotInfo.allRowNums).catch(() => null));
          if (acceptNormGroup?.allRows) {
            for (const u of safeCellUpdates) {
              const um = String(u.cell || "").match(/^([A-Z]{1,3})(\d+)$/);
              if (!um) continue;
              const rn = parseInt(um[2], 10);
              const ci0 = um[1].split("").reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1;
              if (!acceptNormGroup.allRows[rn - 1]) acceptNormGroup.allRows[rn - 1] = [];
              acceptNormGroup.allRows[rn - 1][ci0] = sanitisedMap.get(String(u.cell || "").toUpperCase()) ?? "";
            }
            const normRes = await runAdjustAndNormalizeJobSlots_(
              sheets,
              alert.clientId,
              writeTab,
              acceptNormGroup,
              liveResolvedSlotInfo.type,
              { masterSheetId: alert.masterSheetId }
            );
            if (Array.isArray(normRes?.batchData) && normRes.batchData.length > 0) {
              finalBatchData = mergeSlotBatchWrites_(finalBatchData, normRes.batchData);
            }

            // Variable retainer auto-adjustment on Triage acceptance (AG for invoices, AH upward-only for expenses)
            if (writeTab === "Confirmed" && acceptNormGroup?.parentRow && isVariableRetainerRow(acceptNormGroup.parentRow)) {
              const pRowNum = acceptNormGroup.parentRowNum;
              if (liveResolvedSlotInfo.type === "invoice") {
                let realFee = 0;
                let hasReal = false;
                for (const rNum of acceptNormGroup.allRowNums || []) {
                  const rArr = acceptNormGroup.allRows?.[rNum - 1] || [];
                  for (const base of [41, 48, 55]) {
                    const amt = parseFloat(String(rArr[base] || "0").replace(/[£$€,\s]/g, "")) || 0;
                    const ref = String(rArr[base + 1] || "").trim();
                    const rech = parseFloat(String(rArr[base + 5] || "0").replace(/[£$€,\s]/g, "")) || 0;
                    if (ref && !isAutoInvoicePlaceholderRef_(ref) && !isPlaceholderInvoice(ref)) {
                      realFee += Math.max(0, amt - rech);
                      hasReal = true;
                    }
                  }
                }
                realFee = Math.round(realFee * 100) / 100;
                if (hasReal && !isJobCostingWriteTab) {
                  const fResp = await sheets.spreadsheets.values.get({
                    spreadsheetId: alert.clientId,
                    range: `Confirmed!AG${pRowNum}`,
                    valueRenderOption: "FORMULA",
                  }).catch(() => null);
                  const agForm = String(fResp?.data?.values?.[0]?.[0] ?? "").trim();
                  if (!agForm.startsWith("=")) {
                    finalBatchData = mergeSlotBatchWrites_(finalBatchData, [{ range: `Confirmed!AG${pRowNum}`, values: [[realFee]] }]);
                  }
                }
              } else if (liveResolvedSlotInfo.type === "expense") {
                let realExp = 0;
                for (const rNum of acceptNormGroup.allRowNums || []) {
                  const rArr = acceptNormGroup.allRows?.[rNum - 1] || [];
                  for (const base of [75, 82, 89]) {
                    const desc = String(rArr[base] || "").trim();
                    const amt = parseFloat(String(rArr[base + 1] || "0").replace(/[£$€,\s]/g, "")) || 0;
                    const id = String(rArr[base + 6] || "").trim();
                    if (amt > 0 && !isAutoExpensePlaceholderId_(id) && !isPlaceholderExpense(id, desc)) {
                      realExp += amt;
                    }
                  }
                }
                realExp = Math.round(realExp * 100) / 100;
                const curAH = parseFloat(String(acceptNormGroup.parentRow?.[33] || "0").replace(/[£$€,\s]/g, "")) || 0;
                if (realExp > curAH + 0.01 && !isJobCostingWriteTab) {
                  const fResp = await sheets.spreadsheets.values.get({
                    spreadsheetId: alert.clientId,
                    range: `Confirmed!AH${pRowNum}`,
                    valueRenderOption: "FORMULA",
                  }).catch(() => null);
                  const ahForm = String(fResp?.data?.values?.[0]?.[0] ?? "").trim();
                  if (!ahForm.startsWith("=")) {
                    finalBatchData = mergeSlotBatchWrites_(finalBatchData, [{ range: `Confirmed!AH${pRowNum}`, values: [[realExp]] }]);
                  }
                }
              }
            }
            if (Array.isArray(normRes?.relocations) && normRes.relocations.length > 0) {
              acceptRelocations = normRes.relocations;
            }
          }
        } catch (adjErr) {
          console.warn("handleAcceptOption pre-write placeholder/normalization skipped:", adjErr.message);
        }
      }

      if (finalBatchData.length > 0) {
        console.log(`  Writing ${finalBatchData.length} ranges to ${writeTab} tab of Client Sheet...`);
        console.log(`  Cell updates: ${safeCellUpdates.map(u => `${u.cell}=${JSON.stringify(u.value)}`).join(", ")}`);
        await sheets.spreadsheets.values.batchUpdate({
          spreadsheetId: alert.clientId,
          requestBody: {
            data: finalBatchData,
            valueInputOption: "USER_ENTERED",
          },
          _deferBackgroundRecompute: true,
        });
        console.log(`  ✅ Cells written successfully`);
      }

      // Apply slot note/formatting relocations + bold + italic formatting in background via waitUntil
      scheduleWaitUntil_(async () => {
        try {
          if (acceptNormGroup && acceptRelocations.length > 0) {
            await applySlotNoteAndFormattingRelocations_(
              sheets,
              alert.clientId,
              writeTab,
              acceptNormGroup,
              liveResolvedSlotInfo.type,
              acceptRelocations
            );
          }

          const writeTabSheetId = await getSheetId(sheets, alert.clientId, writeTab);
          const slotBases = liveResolvedSlotInfo?.type === "invoice" ? [41, 48, 55] : [75, 82, 89];
          const slotWidth = liveResolvedSlotInfo?.type === "invoice" ? (writeTab === "Confirmed" ? 7 : 5) : 7;
          const formatReqs = writtenCellUpdates.map(({ cell }) => {
            // Parse cell reference e.g. "B23" → row 22, col 1 (0-indexed)
            const colMatch = cell.match(/^([A-Z]+)(\d+)$/);
            if (!colMatch) return null;
            let row1 = parseInt(colMatch[2], 10);
            let colNum = colMatch[1].split("").reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1;
            if (willAdjustPlaceholders && acceptRelocations.length > 0) {
              const sIdx = slotBases.findIndex((b) => colNum >= b && colNum < b + slotWidth);
              if (sIdx !== -1) {
                const rel = acceptRelocations.find((r) => !r.isEmpty && r.fromRow === row1 && r.fromSlot === sIdx + 1);
                if (rel) {
                  row1 = rel.toRow;
                  colNum = slotBases[rel.toSlot - 1] + (colNum - slotBases[sIdx]);
                }
              }
            }
            const rowNum = row1 - 1;
            if (rowNum < 0 || colNum < 0) return null;
            return {
              repeatCell: {
                range: { sheetId: writeTabSheetId, startRowIndex: rowNum, endRowIndex: rowNum + 1, startColumnIndex: colNum, endColumnIndex: colNum + 1 },
                cell: { userEnteredFormat: { textFormat: { bold: true, italic: true } } },
                fields: "userEnteredFormat.textFormat.bold,userEnteredFormat.textFormat.italic",
              },
            };
          }).filter(Boolean);

          if (formatReqs.length > 0) {
            await sheets.spreadsheets.batchUpdate({
              spreadsheetId: alert.clientId,
              requestBody: { requests: formatReqs },
              _skipFormulaRecompute: true,
            });
            console.log(`  ✅ Formatting applied (bold+italic) to ${formatReqs.length} cells`);
          }
        } catch (fmtErr) {
          console.warn("handleAcceptOption formatting warning:", fmtErr.message);
        }
      }, 50);

      if (writeTab === "Outgoings" && alert.masterSheetId) {
        const pullPromise = handleFireOutgoingsPull({
          body: {
            clientSheetId: alert.clientId,
            masterSheetId: alert.masterSheetId,
            clientName: alert.clientName,
          }
        }, { status: () => ({ json: () => { } }) }, sheets).catch(() => { });
        try { waitUntil(pullPromise); } catch (_) { }
      }
    }

    // Record decision to TriageLog
    const timestamp = new Date().toISOString();
    const alertAmount = alert.summary?.amount || alert.data?.amount || alert.data?.revenue || "";

    const logRow = [
      timestamp,
      sanitizeFormulaInput(String(alert.type || alert.flagType || "")),
      sanitizeFormulaInput(`${alert.sheetName}-${alert.rowNumber}`),
      sanitizeFormulaInput(String(alert.clientName || "")),
      sanitizeFormulaInput(String(alertAmount)),
      sanitizeFormulaInput(JSON.stringify({
        matchAnalysis: option.matchAnalysis,
        allocationBreakdown: option.allocationBreakdown,
      })),
      "ACCEPTED",
      sanitizeFormulaInput(`Option: ${option.title}`),
    ];

    appendTriageLogBackground_(sheets, automationCommanderSheetId, logRow);

    // Update AlertMemory to "accepted" so runFullSweep doesn't re-raise this flag
    let fpHashFinal = alert.fingerprintHash || buildAlertFingerprint(alert);
    try {
      await ensureAlertMemoryTab(sheets, automationCommanderSheetId);
      const memoryRowsFinal = await queryAlertMemoryTargeted(sheets, automationCommanderSheetId, { hashes: [fpHashFinal] });
      const memRowFinal = findMemoryRow(memoryRowsFinal, fpHashFinal);
      const alertSummaryFinal = alert.summary?.summary || `${alert.type || alert.flagType} ${fpHashFinal}`;
      if (memRowFinal && (!memRowFinal.clientName || !alert.clientName || matchesClientName(alert.clientName, memRowFinal.clientName))) {
        await updateAlertMemoryRow(sheets, automationCommanderSheetId, memRowFinal.rowIndex, {
          ...memRowFinal, status: "accepted",
        });
      } else {
        await appendAlertMemoryRow(sheets, automationCommanderSheetId, {
          fingerprintHash: fpHashFinal,
          alertType: alert.type || alert.flagType || "unknown",
          clientName: alert.clientName || "",
          alertSummary: alertSummaryFinal,
          cachedOptionsJSON: "", status: "accepted", ignoreReason: "",
        });
      }
      console.log(`  ✅ AlertMemory updated to accepted`);
    } catch (memErr) {
      console.log(`  ⚠ AlertMemory update failed (non-fatal): ${memErr.message}`);
    }

    try {
      const sessionUser = getSessionUser(req);
      const canRemoveClient = (cName) => req.isSystemAuthorized || !sessionUser || sessionUser.isAdmin || isUserAuthorizedForClient(sessionUser, cName);
      const targetIds = [fpHashFinal, `${alert.sheetName}-${alert.rowNumber}`, `${alert.flagType || alert.type}-${alert.sheetName}-${alert.rowNumber}`].filter(Boolean);
      invalidatePrecomputedMemoryCache();
      prunePrecomputedInBackground_({
        targetIds,
        canRemoveClient,
        label: "handleAcceptOption(final)",
      });
    } catch (rErr) { }

    const alertCat = (() => {
      const t = String(alert.type || alert.alertType || alert.flagType || "").toLowerCase();
      if (t.includes("inv")) return "INVOICES";
      if (t.includes("exp") || t.includes("dir") || t.includes("cost") || t.includes("vendor")) return "EXPENSES";
      if (t.includes("crm")) return "CRM";
      if (t.includes("ret")) return "RETAINER";
      return "TRIAGE";
    })();

    logPmaActivity(sheets, {
      automationCommanderSheetId,
      clientName: alert.clientName || "",
      category: alertCat,
      action: "Alert Option Accepted",
      summary: `Accepted option for ${alert.clientName || "Client"} (${alert.type || alert.flagType || "alert"}): "${option.title || option.label || "Option"}"`,
      details: {
        alertType: alert.type || alert.alertType || alert.flagType,
        optionTitle: option.title || option.label,
        matchType: option.matchType,
        clientName: alert.clientName,
        cellsWritten: cellUpdates.length
      }
    }).catch(e => console.error("PMA log failed:", e));

    await flushImmediateAndScheduleBackgroundClientRecomputes(sheets, alert?.clientName || "").catch(() => { });
    await invalidatePmaClientCache(
      alert?.clientId || alert?.clientSheetId || null,
      alert?.masterSheetId || alert?.masterId || null,
      ["jobs", "invoices", "outgoings", "retainers", "cash", "views"]
    ).catch(() => { });

    const isAdminCallerFinal = Boolean(req.isSystemAuthorized || getSessionUser(req)?.isAdmin);
    return res.status(200).json({
      success: true,
      message: isAdminCallerFinal ? "Option accepted and written to sheet" : "Option accepted and applied",
      cellsWritten: cellUpdates.length,
    });
  } catch (err) {
    console.error(`❌ Error accepting option:`, err);
    const isAdminCallerErr = Boolean(req.isSystemAuthorized || getSessionUser(req)?.isAdmin);
    const rawMsg = `Failed to apply option: ${err.message}`;
    return res.status(500).json({
      success: false,
      error: isAdminCallerErr ? `Failed to write to sheet: ${err.message}` : sanitizeSpreadsheetTerms(rawMsg),
      ...(isAdminCallerErr ? { details: err.toString() } : {}),
    });
  }
}

export async function handleDeleteJob(req, res, sheets) {
  // Blank out all cells for a job (parent + child rows) in the Confirmed or Pipeline tab.
  // NEVER deletes rows - only clears cell content.
  // Child rows: same client (col A) + same job name (col B) + no revenue (AG=32) + no direct costs (AH=33) + no start date (AL=37)
  // Blanked columns: A:G (0-6), AG:AM (32-38), AP:BH (41-59), BX:CR (75-94)
  const { alert, option, automationCommanderSheetId } = req.body;
  if (!alert || !option || !automationCommanderSheetId) {
    return res.status(400).json({ success: false, error: "Missing alert, option, or automationCommanderSheetId" });
  }

  try {
    console.log(`\n🗑️ DELETE_JOB for ${alert.clientName}: ${option.jobName}`);
    const sheets = await getSheetsClient();

    const isPipelineDelete =
      alert.mode === "Pipeline" ||
      alert.alertType === "crmPipeAppDiscr" ||
      alert.flagType === "crmPipeAppDiscr" ||
      alert.alertType === "crmPipeDashDiscr" ||
      alert.flagType === "crmPipeDashDiscr";
    const tabName = isPipelineDelete ? "Pipeline" : "Confirmed";
    const clientSheetId = alert.clientId;

    if (!clientSheetId) {
      console.error("  ❌ clientSheetId missing from alert");
      return res.status(400).json({ success: false, error: "Cannot delete: clientSheetId missing from alert - please re-analyse this alert and try again." });
    }

    const sheetData = Array.isArray(alert.data?.sheetData) ? alert.data.sheetData : [];
    const isDashDiscr = String(alert.alertType || alert.flagType || "").endsWith("DashDiscr");
    const targetClient = (
      option.clientName ||
      option.matchingDetails?.unmatchedJobSummary?.clientName ||
      (isDashDiscr ? sheetData[1] : sheetData[0]) ||
      ""
    ).trim().toLowerCase();
    const targetJob = (
      option.jobName ||
      option.matchingDetails?.unmatchedJobSummary?.jobName ||
      (isDashDiscr ? sheetData[2] : sheetData[1]) ||
      ""
    ).trim().toLowerCase();
    const targetCode = (
      option.matchingDetails?.unmatchedJobSummary?.projectCode ||
      (isDashDiscr ? sheetData[0] : sheetData[2]) ||
      ""
    ).trim().toLowerCase();

    const minJobRow = 2;
    const optJobRow = parseInt(option.jobRow, 10);
    const candJobUuid = option.jobUuid || alert.jobUuid || alert.meta?.jobUuid || null;

    if (candJobUuid || (!isNaN(optJobRow) && optJobRow >= 2 && (targetClient || targetJob || targetCode)) || (targetClient && targetJob) || targetCode) {
      let directDel = { handled: false };
      try {
        directDel = await deleteJobDirect({
          clientSheetId,
          clientName: alert.clientName || "",
          targetTab: tabName,
          jobUuid: candJobUuid,
          rowNum: !isNaN(optJobRow) && optJobRow >= 2 ? optJobRow : null,
          checkCrmGuard: false,
          expectedEndClientName: candJobUuid ? "" : targetClient,
          expectedJobName: candJobUuid ? "" : targetJob,
          expectedProjectCode: candJobUuid ? "" : targetCode,
        });
      } catch (directErr) {
        if (directErr?.statusCode !== 409) throw directErr;
      }
      if (directDel?.handled) {
        const deletedLabel = option.jobName || directDel.jobName || "Job";
        appendTriageLogBackground_(sheets, automationCommanderSheetId, [
          new Date().toISOString(),
          sanitizeFormulaInput(String(alert.alertType || alert.type || "crm")),
          sanitizeFormulaInput(`${alert.sheetName}-${alert.rowNumber}`),
          sanitizeFormulaInput(String(alert.clientName || "")),
          "",
          sanitizeFormulaInput(JSON.stringify({ deletedJob: deletedLabel, tabName, rowsBlank: directDel.rowsToClear })),
          "ACCEPTED",
          sanitizeFormulaInput(`Deleted job: ${deletedLabel} from ${tabName} tab`),
        ]);

        const delFpHash = alert.fingerprintHash || buildAlertFingerprint(alert);
        try {
          await ensureAlertMemoryTab(sheets, automationCommanderSheetId);
          const memoryRows = await queryAlertMemoryTargeted(sheets, automationCommanderSheetId, { hashes: [delFpHash] });
          const memoryRow = findMemoryRow(memoryRows, delFpHash);
          if (memoryRow && (!memoryRow.clientName || !alert.clientName || matchesClientName(alert.clientName, memoryRow.clientName))) {
            await updateAlertMemoryRow(sheets, automationCommanderSheetId, memoryRow.rowIndex, {
              ...memoryRow, status: "accepted",
            });
          } else {
            await appendAlertMemoryRow(sheets, automationCommanderSheetId, {
              fingerprintHash: delFpHash,
              alertType: alert.alertType || alert.type || "crm",
              clientName: alert.clientName || "",
              alertSummary: `Deleted: ${deletedLabel}`,
              cachedOptionsJSON: "", status: "accepted", ignoreReason: "",
            });
          }
        } catch (memErr) {
          console.log(`  ⚠ AlertMemory update failed (non-fatal): ${memErr.message}`);
        }

        try {
          const sessionUser = getSessionUser(req);
          const canRemoveClient = (cName) => req.isSystemAuthorized || !sessionUser || sessionUser.isAdmin || isUserAuthorizedForClient(sessionUser, cName);
          const targetIds = [delFpHash, `${alert.sheetName}-${alert.rowNumber}`, `${alert.flagType || alert.type}-${alert.sheetName}-${alert.rowNumber}`].filter(Boolean);
          invalidatePrecomputedMemoryCache();
          prunePrecomputedInBackground_({
            targetIds,
            canRemoveClient,
            label: "handleDeleteJob",
          });
        } catch (rErr) { }

        logPmaActivity(sheets, {
          automationCommanderSheetId,
          clientName: alert.clientName || "",
          category: "JOB",
          action: "Job Deleted via Triage",
          summary: `Deleted job '${deletedLabel}' for ${alert.clientName || "Client"} from ${tabName}`,
          details: {
            jobName: deletedLabel,
            tabName,
            clientName: alert.clientName,
            rowsBlanked: directDel.clearedRowsCount,
            rowsBlank: directDel.rowsToClear,
            jobUuid: directDel.jobUuid,
          },
        }).catch((e) => console.error("PMA log failed:", e));

        await flushImmediateAndScheduleBackgroundClientRecomputes(sheets, alert?.clientName || "").catch(() => { });
        if (tabName === "Confirmed" && alert?.clientName) {
          scheduleWaitUntil_(
            import("./masterSyncEngine.js")
              .then(({ recomputeClientComparisonsInSupabase }) =>
                recomputeClientComparisonsInSupabase(sheets, alert.clientName)
              )
              .catch(() => { }),
            25
          );
        }
        await invalidatePmaClientCache(
          clientSheetId || null,
          directDel.masterSheetId || alert?.masterSheetId || alert?.masterId || null,
          ["jobs", "invoices", "outgoings", "retainers", "cash", "views"]
        ).catch(() => { });

        const isAdminCallerDelOk = Boolean(req.isSystemAuthorized || getSessionUser(req)?.isAdmin);
        return res.status(200).json({
          success: true,
          message: isAdminCallerDelOk
            ? `Job "${deletedLabel}" blanked across ${directDel.clearedRowsCount} row(s) in ${tabName} tab`
            : `Removed job "${deletedLabel}"`,
          ...(isAdminCallerDelOk ? { rowsBlank: directDel.rowsToClear } : {}),
        });
      }
    }

    // Read A1:AM5000 so rows beyond 2000 and moved rows are always found reliably
    const tabResp = await sheets.spreadsheets.values.get({
      spreadsheetId: clientSheetId,
      range: `${tabName}!A1:AM5000`,
      valueRenderOption: "UNFORMATTED_VALUE",
    });
    const tabRows = tabResp.data.values || [];
    console.log(`  Tab read complete, ${tabRows.length} rows`);
    const parentRowIdx = resolveVerifiedDeleteParentRowIdx_(tabRows, {
      optJobRow,
      targetCode,
      targetClient,
      targetJob,
      tenantName: alert.clientName || "",
      minJobRow,
    });

    if (parentRowIdx === -1) {
      const isAdminCallerDel = Boolean(req.isSystemAuthorized || getSessionUser(req)?.isAdmin);
      const sample = tabRows.slice(1, 4).map(r => `"${r[0] || ""}/${r[1] || ""}"`).join(", ");
      return res.status(404).json({
        success: false,
        error: isAdminCallerDel
          ? `Job "${option.jobName || targetCode || "Job"}" not found in ${tabName} tab - it may have already been deleted or moved. Nearby rows: ${sample}`
          : `Job "${option.jobName || targetCode || "Job"}" not found - it may have already been deleted or moved.`,
      });
    }

    const parentSheetRow = parentRowIdx + 1;
    if (!isNaN(optJobRow) && optJobRow !== parentSheetRow) {
      console.log(`  ↪ Stale option.jobRow ${optJobRow} did not match "${option.jobName || targetCode}"; resolved via full-tab search to row ${parentSheetRow}`);
    } else {
      console.log(`  Found verified parent at row ${parentSheetRow}`);
    }

    // Collect child rows using verified parent row's actual client + job
    const parentRowArr = tabRows[parentRowIdx] || [];
    const parentClient = String(parentRowArr[0] || "").trim().toLowerCase();
    const parentJob = String(parentRowArr[1] || "").trim().toLowerCase();
    const rowsToBlank = [parentRowIdx];
    let ci = parentRowIdx + 1;
    while (ci < tabRows.length) {
      const next = tabRows[ci] || [];
      const nc = String(next[0] || "").trim().toLowerCase();
      const nj = String(next[1] || "").trim().toLowerCase();
      const hasContent = next.some(c => String(c || "").trim() !== "");
      const isChild = (!nc && !nj && hasContent) || (parentClient && nc === parentClient && nj === parentJob);
      if (isChild && !next[32] && !(tabName === "Confirmed" && next[17]) && !next[33] && !next[37]) {
        rowsToBlank.push(ci);
        ci++;
      } else { break; }
    }
    console.log(`  Rows to blank: ${rowsToBlank.map(r => r + 1).join(", ")} (${rowsToBlank.length} rows)`);

    const isJobCosting = isJobCostingStyle({ headers: tabRows[0] || [] });
    const rowNumsToClear = rowsToBlank.map(r => r + 1);
    const { clearRanges, restoreData } = buildJobRowClearAndRestorePlan({
      sheetName: tabName,
      rowNums: rowNumsToClear,
      isJobCosting,
      includeCopiedCol: true,
    });

    // Use batchClear (not batchUpdate with "") - batchClear truly empties cells,
    // preserving formatting and not leaving empty-string values that would
    // trigger conditional formatting rules checking <>0 or <>"".
    await sheets.spreadsheets.values.batchClear({
      spreadsheetId: clientSheetId,
      requestBody: { ranges: clearRanges },
      _skipFormulaRecompute: restoreData.length > 0,
      _deferBackgroundRecompute: restoreData.length === 0,
    });
    if (restoreData.length > 0) {
      await sheets.spreadsheets.values.batchUpdate({
        spreadsheetId: clientSheetId,
        _deferBackgroundRecompute: true,
        requestBody: {
          valueInputOption: "USER_ENTERED",
          data: restoreData,
        },
      });
    }
    console.log(`  ✅ Cleared ${rowsToBlank.length} rows (${clearRanges.length} ranges)`);

    // Log to TriageLog
    appendTriageLogBackground_(sheets, automationCommanderSheetId, [
      new Date().toISOString(),
      sanitizeFormulaInput(String(alert.alertType || alert.type || "crm")),
      sanitizeFormulaInput(`${alert.sheetName}-${alert.rowNumber}`),
      sanitizeFormulaInput(String(alert.clientName || "")),
      "",
      sanitizeFormulaInput(JSON.stringify({ deletedJob: option.jobName, tabName, rowsBlank: rowsToBlank.map(r => r + 1) })),
      "ACCEPTED",
      sanitizeFormulaInput(`Deleted job: ${option.jobName} from ${tabName} tab`),
    ]);

    // Update AlertMemory so runFullSweep doesn't re-raise this flag
    let delFpHash = alert.fingerprintHash || buildAlertFingerprint(alert);
    try {
      await ensureAlertMemoryTab(sheets, automationCommanderSheetId);
      const memoryRows = await queryAlertMemoryTargeted(sheets, automationCommanderSheetId, { hashes: [delFpHash] });
      const memoryRow = findMemoryRow(memoryRows, delFpHash);
      if (memoryRow && (!memoryRow.clientName || !alert.clientName || matchesClientName(alert.clientName, memoryRow.clientName))) {
        await updateAlertMemoryRow(sheets, automationCommanderSheetId, memoryRow.rowIndex, {
          ...memoryRow, status: "accepted",
        });
      } else {
        await appendAlertMemoryRow(sheets, automationCommanderSheetId, {
          fingerprintHash: delFpHash,
          alertType: alert.alertType || alert.type || "crm",
          clientName: alert.clientName || "",
          alertSummary: `Deleted: ${option.jobName}`,
          cachedOptionsJSON: "", status: "accepted", ignoreReason: "",
        });
      }
    } catch (memErr) {
      console.log(`  ⚠ AlertMemory update failed (non-fatal): ${memErr.message}`);
    }

    try {
      const sessionUser = getSessionUser(req);
      const canRemoveClient = (cName) => req.isSystemAuthorized || !sessionUser || sessionUser.isAdmin || isUserAuthorizedForClient(sessionUser, cName);
      const targetIds = [delFpHash, `${alert.sheetName}-${alert.rowNumber}`, `${alert.flagType || alert.type}-${alert.sheetName}-${alert.rowNumber}`].filter(Boolean);
      invalidatePrecomputedMemoryCache();
      prunePrecomputedInBackground_({
        targetIds,
        canRemoveClient,
        label: "handleDeleteJob",
      });
    } catch (rErr) { }

    logPmaActivity(sheets, {
      automationCommanderSheetId,
      clientName: alert.clientName || "",
      category: "JOB",
      action: "Job Deleted via Triage",
      summary: `Deleted job '${option.jobName || "Job"}' for ${alert.clientName || "Client"} from ${tabName}`,
      details: {
        jobName: option.jobName,
        tabName,
        clientName: alert.clientName,
        rowsBlanked: rowsToBlank.length,
        rowsBlank: rowNumsToClear,
      }
    }).catch(e => console.error("PMA log failed:", e));

    await flushImmediateAndScheduleBackgroundClientRecomputes(sheets, alert?.clientName || "").catch(() => { });
    await invalidatePmaClientCache(
      clientSheetId || null,
      alert?.masterSheetId || alert?.masterId || null,
      ["jobs", "invoices", "outgoings", "retainers", "cash", "views"]
    ).catch(() => { });

    const isAdminCallerDelOk = Boolean(req.isSystemAuthorized || getSessionUser(req)?.isAdmin);
    return res.status(200).json({
      success: true,
      message: isAdminCallerDelOk
        ? `Job "${option.jobName}" blanked across ${rowsToBlank.length} row(s) in ${tabName} tab`
        : `Removed job "${option.jobName}"`,
      ...(isAdminCallerDelOk ? { rowsBlank: rowsToBlank.map(r => r + 1) } : {}),
    });
  } catch (err) {
    console.error(`❌ Error in delete_job:`, err);
    const isAdminCallerDelErr = Boolean(req.isSystemAuthorized || getSessionUser(req)?.isAdmin);
    const rawMsg = `Failed to delete job: ${err.message}`;
    return res.status(500).json({
      success: false,
      error: isAdminCallerDelErr ? rawMsg : sanitizeSpreadsheetTerms(rawMsg),
    });
  }
}

const AUTOLOG_LOGICAL_LINE_START_RE = /^(?:\[|•|Updated\b|Created\b|Copied\b|Converted\b|Deleted\b|Removed\b|Skipped\b|Matched\b|Adjusted\b|No\s+(?:new|updates|changes))/i;

/**
 * Splits an AutoLog Details string into logical entries, rejoining continuation
 * lines (from multi-line job names or descriptions) onto the preceding entry.
 */
function splitAutoLogLogicalLines_(details) {
  const rawLines = String(details || "").split(/\r?\n/);
  const logical = [];
  for (const raw of rawLines) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (logical.length > 0 && !AUTOLOG_LOGICAL_LINE_START_RE.test(trimmed)) {
      logical[logical.length - 1] = `${logical[logical.length - 1]} ${trimmed}`;
    } else {
      logical.push(trimmed);
    }
  }
  return logical;
}

function normalizeJobText_(val) {
  return String(val || "").replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim().toLowerCase();
}

function normalizeProjectCode_(val) {
  const s = String(val || "").trim().toLowerCase();
  if (!s) return "";
  // Handle accidental currency/thousand-separator formatting on numeric IDs (e.g. "£20,793,453" -> "20793453")
  const stripped = s.replace(/^[£$€]\s*/, "").replace(/,/g, "");
  return /^\d+(\.\d+)?$/.test(stripped) ? stripped : s;
}

function jobNamesMatch_(sheetJobName, logJobName) {
  const lNorm = normalizeJobText_(logJobName);
  if (!lNorm || lNorm === "-") return true;
  const sNorm = normalizeJobText_(sheetJobName);
  if (!sNorm) return false;
  if (sNorm === lNorm) return true;
  // Support legacy cached alerts where AutoLog split a multi-line job name at the first newline
  return sNorm.startsWith(`${lNorm} `);
}

export async function handleAnalyzeNoActionFlag(req, res, initialSheets) {
  // Analyze a non-actionable flag by reading the client's AutoLog tab (master sheet)
  // to identify exactly which jobs were affected, then verify them.
  // Supported flagTypes: crmCopiedConfChecked, crmCopiedConfUnchecked, retainerInvoicesCreated
  //
  // targetLine (26 Aug 2026, Paul's direction - proposal 2): when provided
  // (the exact AutoLog line text, already stored as the AlertMemory row's
  // alertSummary since that's how detection fingerprinted it), restricts
  // analysis to that one specific instance instead of scanning the whole
  // window for every possibly-relevant entry. Every one of the 6 rich
  // types' parsing/verification logic below is completely unchanged -
  // each already naturally produces a single-job result when only one
  // line is present to match, so narrowing the input alone is sufficient
  // and carries none of the risk a rewrite of that logic would.
  let { clientSheetId, masterSheetId, flagType, clientName, targetLine } = req.body;
  const acId = getCanonicalAcSheetId();

  if (!flagType) {
    flagType = req.body.alertType;
  }
  if (!targetLine) {
    targetLine = req.body.flagDetail || req.body.detail || req.body.alertSummary;
  }

  try {
    const sheets = initialSheets || await getSheetsClient();
    let masterSheetIdClean = extractSheetIdFromUrl(masterSheetId) || masterSheetId;
    let clientSheetIdClean = extractSheetIdFromUrl(clientSheetId) || clientSheetId;
    const acIdClean = extractSheetIdFromUrl(acId) || acId;

    // Auto-resolve missing sheet IDs using clientName from Automation Commander
    if ((!masterSheetIdClean || !clientSheetIdClean) && (clientName || acIdClean)) {
      try {
        const { clientRows } = await readAutoUpdatesClientRows_(sheets, acIdClean);
        let matchedClient = null;
        if (clientName) {
          matchedClient = clientRows.find(c => c.clientName?.toLowerCase().trim() === clientName.toLowerCase().trim());
        }
        if (!matchedClient && masterSheetIdClean) {
          matchedClient = clientRows.find(c => c.masterSheetId === masterSheetIdClean);
        }
        if (!matchedClient && clientSheetIdClean) {
          matchedClient = clientRows.find(c => c.clientSheetId === clientSheetIdClean);
        }
        if (matchedClient) {
          if (!clientSheetIdClean) clientSheetIdClean = matchedClient.clientSheetId;
          if (!masterSheetIdClean) masterSheetIdClean = matchedClient.masterSheetId;
          if (!clientName) clientName = matchedClient.clientName;
        }
      } catch (lookupErr) {
        console.warn("⚠️ Failed to lookup client sheet IDs in handleAnalyzeNoActionFlag:", lookupErr.message);
      }
    }

    const sessionUser = getSessionUser(req);
    if (!req.isSystemAuthorized && sessionUser && !sessionUser.isAdmin) {
      let boundClient = clientName || "";
      for (const sid of [clientSheetIdClean, masterSheetIdClean].filter(Boolean)) {
        const auth = await verifyUserAuthorizedForSheet(sessionUser, sid, boundClient, sheets);
        if (!auth.authorized) {
          return res.status(auth.status || 403).json({ success: false, error: auth.error || "Forbidden" });
        }
        boundClient = auth.clientName || boundClient;
      }
      if (boundClient) clientName = boundClient;
    }

    if (!clientSheetIdClean || !masterSheetIdClean || !acIdClean || !flagType) {
      const missing = [
        !clientSheetIdClean && "clientSheetId",
        !masterSheetIdClean && "masterSheetId",
        !acIdClean && "automationCommanderSheetId",
        !flagType && "flagType"
      ].filter(Boolean);
      return res.status(400).json({ success: false, error: `Missing required fields: ${missing.join(", ")}` });
    }

    console.log(`\n🔍 Analyzing non-actionable flag: ${flagType} for ${clientName}${targetLine ? " (targeted instance)" : ""}`);

    // ── Step 1: Find when this flag type was last resolved for this client ────
    // Skipped entirely when targetLine is provided - a lookback window is
    // meaningless once we're targeting one already-known, specific line;
    // it either exists in AutoLog or it doesn't. Saves the extra
    // AlertMemory read too.
    let windowStart = new Date(0); // epoch - no-op filter, overridden below when not targeted

    if (!targetLine) {
      windowStart = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000); // default: 90 days ago
      let foundClear = false;

      try {
        const memoryRows = await queryAlertMemoryTargeted(sheets, acIdClean, {
          clientName,
          alertType: flagType,
        });
        const resolvedRows = memoryRows
          .filter(r => r.clientName === clientName && r.alertType === flagType && r.status !== "cached")
          .sort((a, b) => new Date(b.lastSeen || 0).getTime() - new Date(a.lastSeen || 0).getTime());
        if (resolvedRows.length > 0) {
          const resolvedAt = new Date(resolvedRows[0].lastSeen || resolvedRows[0].firstSeen);
          if (!isNaN(resolvedAt.getTime())) {
            windowStart = resolvedAt;
            foundClear = true;
            console.log(`  ✓ ${flagType} last resolved for ${clientName} at ${resolvedAt.toISOString()} (AlertMemory)`);
          }
        }
      } catch (e) {
        console.log(`  ⚠ Could not read AlertMemory for last-resolved timestamp: ${e.message}`);
      }

      if (!foundClear) {
        console.log(`  ℹ No prior resolution found in AlertMemory - using 90-day window from ${windowStart.toISOString()}`);
      }
    }

    // ── Step 2: Read AutoLog and filter to entries after windowStart ──────────
    // AutoLog col A=Timestamp, B=Category, C=Summary, D=Details
    console.log(`  📖 Reading AutoLog from master sheet...`);
    const autoLogResp = await withRetry(() => sheets.spreadsheets.values.get({
      spreadsheetId: masterSheetIdClean,
      range: "AutoLog!A2:D5000",
      valueRenderOption: "UNFORMATTED_VALUE",
    }));
    const allAutoLogRows = autoLogResp.data.values || [];
    // Convert serial numbers to JS Dates (same approach as log tab reading)
    const autoLogSerialToDate = (val) => {
      if (!val) return null;
      if (typeof val === "number") return new Date((val - 25569) * 86400 * 1000);
      // Fallback: try direct parse for string timestamps
      const d = new Date(val);
      return isNaN(d.getTime()) ? null : d;
    };
    // Filter to entries after windowStart
    let autoLogRows = allAutoLogRows.filter(row => {
      const ts = autoLogSerialToDate(row[0]);
      return ts && ts > windowStart;
    });
    console.log(`  ✓ ${autoLogRows.length} AutoLog entries after window start (${allAutoLogRows.length} total)`);

    // Narrow to the one specific instance (26 Aug 2026, proposal 2) - every
    // branch below still scans/matches within autoLogRows exactly as
    // before, but now only one row (at most) is ever present to match,
    // since only rows whose Details genuinely contain this exact line
    // survive this filter. This is the entire mechanism that turns a
    // whole-window scan into a single-instance check, without touching
    // any of that per-type logic itself.
    if (targetLine) {
      autoLogRows = allAutoLogRows
        .filter(row => String(row[3] || "").includes(targetLine));
      console.log(`  ✓ Narrowed to ${autoLogRows.length} AutoLog row(s) containing the target line`);
    }

    const results = [];

    if (flagType === "crmCopiedConfChecked" || flagType === "crmCopiedConfUnchecked") {
      const expectCopied = flagType === "crmCopiedConfChecked";

      // Read all CRM AutoLog entries - the Details field contains the full structured log
      // The flag is raised when Pipeline col DD changes to 'Yes'.
      // The GAS code writes this at line 293: "Copied Status: 'X' -> 'Yes'"
      // as part of an "Updated Pipeline: Row N, Client | Job - ... Copied Status: ..." entry.
      // "Copied Pipeline Project to Confirmed:" is only written if B82="yes" (auto-copy enabled).
      // "Created New Confirmed Job:" is a direct Confirmed creation, unrelated to this flag.
      const allCRMEntries = autoLogRows.filter(row => {
        const cat = String(row[1] || "").toLowerCase();
        return cat.includes("crm") || cat.includes("pipeline") || cat.includes("confirmed");
      });
      console.log(`  ✓ ${allCRMEntries.length} CRM AutoLog entries total`);

      const relevantEntries = allCRMEntries.filter(row => {
        const details = String(row[3] || "");
        if (expectCopied) {
          // Pipeline DD changed to Yes, or job copied/converted from Pipeline to Confirmed
          return (details.includes("Copied Status:") && (
            details.includes("-> 'Yes'") || details.includes("-> \"Yes\"")
          )) || details.includes("Copied Pipeline Project") || details.includes("Converted Pipeline Job to Confirmed Retainer");
        } else {
          // Pipeline DD changed away from Yes
          return details.includes("Copied Status:") && (
            details.includes("-> 'No'") || details.includes("-> \"No\"") ||
            details.includes("Removed Confirmed Job:") || details.includes("Deleted Confirmed Job:")
          );
        }
      });
      console.log(`  ✓ Found ${relevantEntries.length} relevant entries for ${flagType}`);

      const affectedJobs = [];

      if (expectCopied) {
        for (const entry of relevantEntries) {
          const details = String(entry[3] || "");
          // Format: "Updated Pipeline: Row N, ClientName | JobName - ... Copied Status: 'X' -> 'Yes'"
          // Or direct copy line: "Copied Pipeline Project to Confirmed: ClientName | JobName [ProjectCode]"
          const lines = splitAutoLogLogicalLines_(details);
          for (const line of lines) {
            if (line.includes("Skipped Copy: Job with Project Code") || line.includes("already exists in Confirmed")) {
              continue;
            }
            if (line.includes("Copied Status:") && (line.includes("-> 'Yes'") || line.includes("-> \"Yes\""))) {
              const pipeIdx = line.indexOf("|");
              if (pipeIdx !== -1) {
                const rowMatch = line.match(/Row\s*(\d+),\s*([^|]*)/);
                const pipelineRowFromLog = rowMatch ? parseInt(rowMatch[1], 10) : null;
                const clientParsed = rowMatch ? rowMatch[2].trim() : "";
                const afterPipe = line.slice(pipeIdx + 1).trim();
                const knownFields = ["Start date:", "End date:", "Job name:", "Date originally",
                  "Direct costs:", "Prod. line:", "% likel.", "Copied Status:", "Revenue:", "Type:", "VAT"];
                let firstFieldPos = afterPipe.length;
                for (const field of knownFields) {
                  const idx = afterPipe.indexOf(field);
                  if (idx !== -1 && idx < firstFieldPos) firstFieldPos = idx;
                }
                const chunk = afterPipe.slice(0, firstFieldPos);
                const lastSep = chunk.lastIndexOf(" - ");
                const jobName = (lastSep !== -1 ? chunk.slice(0, lastSep) : chunk).trim();
                if (jobName) affectedJobs.push({ jobName, clientParsed, pipelineRowFromLog, logTimestamp: String(entry[0] || "") });
              }
              continue;
            }
            const copyMatch = line.match(/(?:Copied Pipeline Project(?:\s*\(with[^)]*\))?(?:\s+to Confirmed)?|Converted Pipeline Job to Confirmed Retainer):\s*([^|]+)\|\s*([\s\S]+?)(?:\s*\[([^\]]+)\])?(?:\s*\(Pipeline\s+row\s+(\d+)\s*->\s*Confirmed\s+row\s+(\d+)\))?\s*$/i);
            if (copyMatch) {
              const clientParsed = copyMatch[1] ? copyMatch[1].trim() : "";
              const jobName = copyMatch[2] ? copyMatch[2].trim() : "";
              const projectCodeFromLog = copyMatch[3] ? copyMatch[3].trim() : undefined;
              const pipelineRowFromLog = copyMatch[4] ? parseInt(copyMatch[4], 10) : null;
              if (jobName) {
                affectedJobs.push({ jobName, clientParsed, projectCodeFromLog, pipelineRowFromLog, logTimestamp: String(entry[0] || "") });
              }
            }
          }
        }
        // Deduplicate by clientParsed + jobName (preferring entries with pipelineRowFromLog / projectCodeFromLog)
        const byKey = new Map();
        for (const j of affectedJobs) {
          const key = `${normalizeJobText_(j.clientParsed)}|||${normalizeJobText_(j.jobName)}`;
          if (!byKey.has(key)) {
            byKey.set(key, j);
          } else {
            const existing = byKey.get(key);
            if (!existing.pipelineRowFromLog && j.pipelineRowFromLog) existing.pipelineRowFromLog = j.pipelineRowFromLog;
            if (!existing.projectCodeFromLog && j.projectCodeFromLog) existing.projectCodeFromLog = j.projectCodeFromLog;
          }
        }
        affectedJobs.length = 0;
        affectedJobs.push(...byKey.values());
        if (targetLine && affectedJobs.length > 1) {
          const targetNorm = normalizeJobText_(targetLine);
          const narrowed = affectedJobs.filter(j => {
            const jNorm = normalizeJobText_(j.jobName);
            const cNorm = normalizeJobText_(j.clientParsed);
            const codeNorm = normalizeProjectCode_(j.projectCodeFromLog);
            if (codeNorm && targetNorm.includes(`[${codeNorm}]`)) return true;
            return jNorm && targetNorm.includes(jNorm) && (!cNorm || targetNorm.includes(cNorm));
          });
          if (narrowed.length > 0) {
            affectedJobs.length = 0;
            affectedJobs.push(...narrowed);
          }
        }
        console.log(`  ✓ Parsed ${affectedJobs.length} affected jobs: ${JSON.stringify(affectedJobs)}`);
      } else {
        // UNchecked: parse all relevant entries, same line-by-line approach as checked branch.
        // Only match lines that are genuine Pipeline field update entries:
        // Format: "Updated Pipeline: Row N, ClientName | JobName - ... Copied Status: 'Yes' -> 'No'"
        for (const entry of relevantEntries) {
          const details = String(entry[3] || "");
          const lines = splitAutoLogLogicalLines_(details);
          for (const line of lines) {
            // Must be a Pipeline update line
            if (!line.includes("Updated Pipeline:")) continue;
            if (!line.includes("Copied Status:")) continue;
            if (!line.includes("-> 'No'") && !line.includes("-> \"No\"")) continue;
            const pipeIdx = line.indexOf("|");
            if (pipeIdx !== -1) {
              const rowMatch = line.match(/Row\s*(\d+),\s*([^|]*)/);
              const pipelineRowFromLog = rowMatch ? parseInt(rowMatch[1], 10) : null;
              const clientParsed = rowMatch ? rowMatch[2].trim() : "";
              const afterPipe = line.slice(pipeIdx + 1).trim();
              const knownFields = ["Start date:", "End date:", "Job name:", "Date originally",
                "Direct costs:", "Prod. line:", "% likel.", "Copied Status:", "Revenue:", "Type:", "VAT"];
              let firstFieldPos = afterPipe.length;
              for (const field of knownFields) {
                const idx = afterPipe.indexOf(field);
                if (idx !== -1 && idx < firstFieldPos) firstFieldPos = idx;
              }
              const chunk = afterPipe.slice(0, firstFieldPos);
              const lastSep = chunk.lastIndexOf(" - ");
              const jobName = (lastSep !== -1 ? chunk.slice(0, lastSep) : chunk).trim();
              affectedJobs.push({ jobName: jobName || "-", clientParsed, pipelineRowFromLog, logTimestamp: String(entry[0] || "") });
            }
          }
        }
        // Deduplicate by clientParsed + jobName
        const seenU = new Set();
        const dedupedU = affectedJobs.filter(j => {
          const k = `${normalizeJobText_(j.clientParsed)}|||${normalizeJobText_(j.jobName)}`;
          if (seenU.has(k)) return false;
          seenU.add(k); return true;
        });
        affectedJobs.length = 0;
        affectedJobs.push(...dedupedU);
      }

      console.log(`  ✓ Parsed ${affectedJobs.length} affected jobs: ${JSON.stringify(affectedJobs)}`);

      if (affectedJobs.length === 0) {
        const recentDetails = allCRMEntries.slice(0, 3).map(r => `[${r[0]}] ${String(r[3] || "").slice(0, 200)}`).join("\n");
        results.push({
          status: "info",
          message: `No specific jobs identified in AutoLog for this flag. ${relevantEntries.length} potentially relevant CRM entries found.`,
          detail: recentDetails || "No CRM entries in AutoLog.",
        });
      } else {
        // Read Pipeline and Confirmed tabs to verify
        const pipelineResp = await withRetry(() => sheets.spreadsheets.values.get({
          spreadsheetId: clientSheetIdClean,
          range: "Pipeline!A1:DE5000",
        }));
        const pipelineRows = pipelineResp.data.values || [];

        const confirmedResp = await withRetry(() => sheets.spreadsheets.values.get({
          spreadsheetId: clientSheetIdClean,
          range: "Confirmed!A1:AN5000",
        }));
        const confirmedRows = confirmedResp.data.values || [];

        const extractJobExtras = (row) => {
          if (!row) return {};
          return {
            rawRevenue: String(row[32] ?? "").trim(),
            rawRechargedExpenses: String(row[17] ?? "").trim(),
            rawDirectCosts: String(row[33] ?? "").trim(),
            jobType: String(row[35] ?? "").trim(),
            startDate: row[37] ? toSheetDateFormat(String(row[37]).trim()) : "",
            endDate: row[38] ? toSheetDateFormat(String(row[38]).trim()) : "",
          };
        };

        const formatJobCurrency = (val, defaultToZero = false) => {
          const s = String(val ?? "").trim();
          if (!s || s === "-") return defaultToZero ? "£0" : "";
          const symMatch = s.match(/^([£$€])/);
          const sym = symMatch ? symMatch[1] : "£";
          const num = parseFloat(s.replace(/[£$€,\s]/g, ""));
          if (isNaN(num)) return s;
          const isInt = Math.abs(num - Math.round(num)) < 0.005;
          return `${num < 0 ? "-" : ""}${sym}${Math.abs(num).toLocaleString("en-GB", {
            minimumFractionDigits: isInt ? 0 : 2,
            maximumFractionDigits: isInt ? 0 : 2,
          })}`;
        };

        for (const job of affectedJobs) {
          const checks = [];
          let allOk = true;
          let pipelineJob = null;    // hoisted so accessible at results.push
          let confirmedMatch = null; // hoisted so accessible at results.push

          if (expectCopied) {
            // CRITICAL CHECK: Pipeline col DD must be "Yes"
            // Pipeline data: col A(0)=Client, B(1)=JobName, C(2)=ProjectCode, DD(107)=CopiedToConf?
            // Pipeline rows start at row 2 in the sheet; our slice starts at A1 so index 1 = row 2
            const jobNameLower = normalizeJobText_(job.jobName);
            const clientParsedLower = job.clientParsed ? job.clientParsed.toLowerCase() : "";
            const logCodeNorm = normalizeProjectCode_(job.projectCodeFromLog);

            // Primary: use the row number from the AutoLog (most reliable)
            if (job.pipelineRowFromLog) {
              const prIdx = job.pipelineRowFromLog - 1; // Pipeline slice starts at row 1, index 0 = row 1
              const pr = prIdx >= 1 ? pipelineRows[prIdx] : null;
              if (pr) {
                const prJobName = String(pr[1] || "").trim();
                const prClientName = String(pr[0] || "").trim();
                const prProjectCode = String(pr[2] || "").trim();
                // When job name is blank or a placeholder "-", skip name validation and trust the row number
                const jobNameIsBlank = !jobNameLower || jobNameLower === "-";
                const codeMatches = Boolean(logCodeNorm && prProjectCode && normalizeProjectCode_(prProjectCode) === logCodeNorm);
                const jobNameMatches = jobNameIsBlank || codeMatches || jobNamesMatch_(prJobName, job.jobName);
                const clientNameMatches = !clientParsedLower || !prClientName ||
                  prClientName.toLowerCase().includes(clientParsedLower) ||
                  clientParsedLower.includes(prClientName.toLowerCase());
                if (jobNameMatches && clientNameMatches) {
                  pipelineJob = {
                    clientName: prClientName,
                    jobName: prJobName,
                    projectCode: prProjectCode,
                    copiedToConf: String(pr[107] || "").trim(),
                    rowNumber: job.pipelineRowFromLog,
                    ...extractJobExtras(pr),
                  };
                } else {
                  console.log(`  ⚠️ Pipeline row ${job.pipelineRowFromLog} has "${prJobName}" / "${prClientName}" - expected "${job.jobName}" / "${job.clientParsed}". Row may have shifted - falling back to name search.`);
                }
              }
            }

            // Fallback 1: match by project code from AutoLog
            if (!pipelineJob && logCodeNorm) {
              for (let pri = 1; pri < pipelineRows.length; pri++) {
                const pr = pipelineRows[pri];
                const pProjectCode = String(pr[2] || "").trim();
                if (pProjectCode && normalizeProjectCode_(pProjectCode) === logCodeNorm) {
                  pipelineJob = {
                    clientName: String(pr[0] || "").trim(),
                    jobName: String(pr[1] || "").trim(),
                    projectCode: pProjectCode,
                    copiedToConf: String(pr[107] || "").trim(),
                    rowNumber: pri + 1,
                    ...extractJobExtras(pr),
                  };
                  break;
                }
              }
            }

            // Fallback 2: search by job name + client name (skipped when job name is blank/placeholder)
            if (!pipelineJob) {
              const jobNameIsBlank = !jobNameLower || jobNameLower === "-";
              for (let pri = 1; pri < pipelineRows.length; pri++) {
                const pr = pipelineRows[pri];
                const pJobName = String(pr[1] || "").trim();
                const pClientName = String(pr[0] || "").trim();

                // If job name is blank/placeholder, match on client name only (less reliable - only use as last resort)
                if (!jobNameIsBlank && (!pJobName || !jobNamesMatch_(pJobName, job.jobName))) continue;
                if (clientParsedLower && pClientName && !pClientName.toLowerCase().includes(clientParsedLower) && !clientParsedLower.includes(pClientName.toLowerCase())) continue;
                pipelineJob = {
                  clientName: pClientName,
                  jobName: pJobName,
                  projectCode: String(pr[2] || "").trim(),
                  copiedToConf: String(pr[107] || "").trim(),
                  rowNumber: pri + 1,
                  ...extractJobExtras(pr),
                };
                break;
              }
            }

            if (!pipelineJob) {
              checks.push({ ok: false, message: `✗ CRITICAL: Job "${job.jobName}" not found in Pipeline - cannot verify DD was set to Yes` });
              allOk = false;
            } else {
              const ddVal = pipelineJob.copiedToConf.toLowerCase();
              const ddOk = ddVal === "yes" || ddVal === "true";
              const pRowStr = pipelineJob.rowNumber ? ` (Pipeline row ${pipelineJob.rowNumber})` : "";
              const cliStr = pipelineJob.clientName ? ` - ${pipelineJob.clientName}` : "";
              checks.push({
                ok: ddOk,
                message: ddOk
                  ? `✓ Pipeline col DD ("Copied to confirmed?"): Yes${pRowStr}${cliStr}`
                  : `✗ CRITICAL: Pipeline col DD is "${pipelineJob.copiedToConf}" - expected Yes${pRowStr}${cliStr}. The copy may not have registered correctly.`,
              });
              if (!ddOk) allOk = false;
            }

            // Secondary check: job exists in Confirmed - search by project code first, then job+client name
            // Row numbers are unreliable (rows can shift), so we match on col C (project code) or cols A+B
            const pipelineProjectCode = pipelineJob?.projectCode || job.projectCodeFromLog || "";
            const pipelineCodeNorm = normalizeProjectCode_(pipelineProjectCode);
            // Use the resolved client name from pipelineJob (more reliable than AutoLog-parsed clientParsed)
            const resolvedClientLower = (pipelineJob?.clientName || "").toLowerCase() || clientParsedLower;
            const targetJobNameForConf = pipelineJob?.jobName || job.jobName;
            for (let cri = 0; cri < confirmedRows.length; cri++) {
              const cr = confirmedRows[cri];
              const crJobName = String(cr[1] || "").trim();
              const crClientName = String(cr[0] || "").trim();
              const crProjectCode = String(cr[2] || "").trim();
              // Primary match: project code (most reliable, unique per job)
              if (pipelineCodeNorm && crProjectCode && normalizeProjectCode_(crProjectCode) === pipelineCodeNorm) {
                confirmedMatch = {
                  jobName: crJobName,
                  projectCode: crProjectCode,
                  clientName: crClientName,
                  rowNumber: cri + 1,
                  ...extractJobExtras(cr),
                };
                break;
              }
              // Fallback: job name + client name (skip if job name is blank/placeholder)
              const jobNameIsBlankConf = !jobNameLower || jobNameLower === "-";
              if (jobNameIsBlankConf) continue; // can't match on blank name - project code is the only key
              if (!jobNamesMatch_(crJobName, targetJobNameForConf) && !jobNamesMatch_(crJobName, job.jobName)) continue;
              // Use resolvedClientLower (from pipelineJob) for a more accurate client match
              if (resolvedClientLower && crClientName && !crClientName.toLowerCase().includes(resolvedClientLower) && !resolvedClientLower.includes(crClientName.toLowerCase())) continue;
              confirmedMatch = {
                jobName: crJobName,
                projectCode: crProjectCode,
                clientName: crClientName,
                rowNumber: cri + 1,
                ...extractJobExtras(cr),
              };
              break;
            }
            const confExists = confirmedMatch !== null;

            // Include client name and row numbers in check messages
            const pipelineRowStr = pipelineJob?.rowNumber ? ` (Pipeline row ${pipelineJob.rowNumber})` : "";
            const confirmedRowStr = confirmedMatch?.rowNumber ? ` (Confirmed row ${confirmedMatch.rowNumber})` : "";
            const clientStr = pipelineJob?.clientName ? ` - ${pipelineJob.clientName}` : "";

            checks.push({
              ok: confExists,
              message: confExists
                ? `✓ Confirmed tab: "${confirmedMatch.jobName}"${confirmedMatch.projectCode ? ` (${confirmedMatch.projectCode})` : ""}${confirmedRowStr}${pipelineRowStr}${clientStr} found`
                : pipelineProjectCode
                  ? `✗ Confirmed tab: job "${job.jobName}" not found by project code (${pipelineProjectCode}) or name - Confirmed col C may be blank for this job, or copy may have failed`
                  : `✗ Confirmed tab: job "${job.jobName}" not found - copy may have failed`,
            });
            if (!confExists) allOk = false;

          } else {
            // UNchecked: Pipeline DD should be No/blank, job should NOT be in Confirmed
            const jobNameLower = job.jobName ? normalizeJobText_(job.jobName) : "";
            const clientParsedLower = job.clientParsed ? job.clientParsed.toLowerCase() : "";
            const jobNameIsBlank = !jobNameLower || jobNameLower === "-";

            // Look up Pipeline row - use log row number first, then name search
            if (job.pipelineRowFromLog) {
              const prIdx = job.pipelineRowFromLog - 1;
              const pr = prIdx >= 1 ? pipelineRows[prIdx] : null;
              if (pr) {
                const prJobName = String(pr[1] || "").trim();
                const prClientName = String(pr[0] || "").trim();
                const nameOk = jobNameIsBlank || jobNamesMatch_(prJobName, job.jobName);
                const clientOk = !clientParsedLower || !prClientName ||
                  prClientName.toLowerCase().includes(clientParsedLower) ||
                  clientParsedLower.includes(prClientName.toLowerCase());
                if (nameOk && clientOk) {
                  pipelineJob = {
                    copiedToConf: String(pr[107] || "").trim(),
                    rowNumber: job.pipelineRowFromLog,
                    clientName: prClientName,
                    jobName: prJobName,
                    projectCode: String(pr[2] || "").trim(),
                    ...extractJobExtras(pr),
                  };
                }
              }
            }
            if (!pipelineJob) {
              for (let pri = 1; pri < pipelineRows.length; pri++) {
                const pr = pipelineRows[pri];
                const pJobName = String(pr[1] || "").trim();
                const pClientName = String(pr[0] || "").trim();
                if (!jobNameIsBlank && (!pJobName || !jobNamesMatch_(pJobName, job.jobName))) continue;
                if (clientParsedLower && pClientName &&
                  !pClientName.toLowerCase().includes(clientParsedLower) &&
                  !clientParsedLower.includes(pClientName.toLowerCase())) continue;
                pipelineJob = {
                  copiedToConf: String(pr[107] || "").trim(),
                  rowNumber: pri + 1,
                  clientName: pClientName,
                  jobName: pJobName,
                  projectCode: String(pr[2] || "").trim(),
                  ...extractJobExtras(pr),
                };
                break;
              }
            }

            if (pipelineJob) {
              const ddVal = pipelineJob.copiedToConf.toLowerCase();
              const ddOk = ddVal === "no" || ddVal === "" || ddVal === "false";
              const pRowStr = pipelineJob.rowNumber ? ` (Pipeline row ${pipelineJob.rowNumber})` : "";
              const cliStr = pipelineJob.clientName ? ` - ${pipelineJob.clientName}` : "";
              checks.push({
                ok: ddOk,
                message: ddOk
                  ? `✓ Pipeline col DD: "${pipelineJob.copiedToConf || "blank"}" - No/blank (correct)${pRowStr}${cliStr}`
                  : `✗ CRITICAL: Pipeline col DD is "${pipelineJob.copiedToConf}" - expected No or blank${pRowStr}${cliStr}`,
              });
              if (!ddOk) allOk = false;
            } else {
              checks.push({ ok: false, message: `✗ Job "${job.jobName}" not found in Pipeline tab` });
              allOk = false;
            }

            // Check Confirmed - search by project code first, then job+client name
            const uncheckedProjectCode = pipelineJob?.projectCode || "";
            const uncheckedCodeNorm = normalizeProjectCode_(uncheckedProjectCode);
            for (let cri = 0; cri < confirmedRows.length; cri++) {
              const cr = confirmedRows[cri];
              const crJobName = String(cr[1] || "").trim();
              const crClientName = String(cr[0] || "").trim();
              const crProjectCode = String(cr[2] || "").trim();
              if (uncheckedCodeNorm && crProjectCode &&
                normalizeProjectCode_(crProjectCode) === uncheckedCodeNorm) {
                confirmedMatch = {
                  jobName: crJobName,
                  projectCode: crProjectCode,
                  clientName: crClientName,
                  rowNumber: cri + 1,
                  ...extractJobExtras(cr),
                };
                break;
              }
              if (!jobNameIsBlank && jobNamesMatch_(crJobName, job.jobName)) {
                const clientOk = !clientParsedLower || !crClientName ||
                  crClientName.toLowerCase().includes(clientParsedLower) ||
                  clientParsedLower.includes(crClientName.toLowerCase());
                if (clientOk) {
                  confirmedMatch = {
                    jobName: crJobName,
                    projectCode: crProjectCode,
                    clientName: crClientName,
                    rowNumber: cri + 1,
                    ...extractJobExtras(cr),
                  };
                  break;
                }
              }
            }
            const inConfirmed = confirmedMatch !== null;
            const confRowStr = confirmedMatch?.rowNumber ? ` (Confirmed row ${confirmedMatch.rowNumber})` : "";
            const confCliStr = confirmedMatch?.clientName ? ` - ${confirmedMatch.clientName}` : "";
            checks.push({
              ok: !inConfirmed,
              message: !inConfirmed
                ? `✓ Confirmed tab: job not present (correct)`
                : `✗ "${confirmedMatch.jobName || job.jobName}"${confirmedMatch.projectCode ? ` (${confirmedMatch.projectCode})` : ""}${confRowStr}${confCliStr} still exists in Confirmed - should have been removed`,
            });
            if (inConfirmed) allOk = false;
          }

          const hasJobRow = Boolean(confirmedMatch || pipelineJob);
          const rawRev = confirmedMatch?.rawRevenue || pipelineJob?.rawRevenue || "";
          const rawDC = confirmedMatch?.rawDirectCosts || pipelineJob?.rawDirectCosts || "";

          results.push({
            jobName: (job.jobName && job.jobName !== "-") ? job.jobName
              : pipelineJob?.jobName || confirmedMatch?.jobName || "-",
            projectCode: pipelineJob?.projectCode || confirmedMatch?.projectCode || job.projectCodeFromLog || "",
            clientName: job.clientParsed || pipelineJob?.clientName || confirmedMatch?.clientName || "",
            pipelineRow: pipelineJob?.rowNumber || null,
            confirmedRow: confirmedMatch?.rowNumber || null,
            revenue: formatJobCurrency(rawRev, hasJobRow),
            directCosts: formatJobCurrency(rawDC, hasJobRow),
            jobType: confirmedMatch?.jobType || pipelineJob?.jobType || "",
            startDate: confirmedMatch?.startDate || pipelineJob?.startDate || "",
            endDate: confirmedMatch?.endDate || pipelineJob?.endDate || "",
            clientParsed: job.clientParsed,
            logTimestamp: job.logTimestamp,
            status: allOk ? "ok" : "issue",
            checks,
          });
        }
      }

    } else if (flagType === "retainerInvoicesCreated") {
      // All retainer creation entries in the window since the flag was last cleared
      const retainerLogEntries = autoLogRows.filter(row => {
        const details = String(row[3] || "");
        return details.includes("Retainer") && details.includes("Added") &&
          (details.includes("child row") || details.includes("invoice rows"));
      });
      console.log(`  ✓ Found ${retainerLogEntries.length} retainer creation entries in window`);

      // If nothing found in window, fall back to full AutoLog (last 90 days)
      // This handles timing edge cases where the automation ran just before the window start
      const retainerLogEntriesToUse = retainerLogEntries.length > 0 ? retainerLogEntries :
        allAutoLogRows.filter(row => {
          const details = String(row[3] || "");
          return details.includes("Retainer") && details.includes("Added") &&
            (details.includes("child row") || details.includes("invoice rows"));
        });
      if (retainerLogEntries.length === 0 && retainerLogEntriesToUse.length > 0) {
        console.log(`  ↩ Fell back to full AutoLog - found ${retainerLogEntriesToUse.length} entries`);
      }
      for (const entry of retainerLogEntriesToUse) {
        console.log(`    [${entry[0]}] Details="${String(entry[3] || "").slice(0, 400)}"`);
      }

      if (retainerLogEntriesToUse.length === 0) {
        results.push({
          status: "info",
          message: `No retainer invoice creation entries found in AutoLog since flag was last cleared. If invoices were recently created, click Re-run to refresh.`,
        });
      } else {
        // Parse all entries in the window
        const affectedRetainerJobs = [];
        for (const entry of retainerLogEntriesToUse) {
          const details = String(entry[3] || "");

          // Format A (new): "[Retainers - Confirmed] Added N child row(s) (Parent Row: N) for CLIENT | JOB"
          //                 "[Retainers - Pipeline] Added N child row(s) (Parent Row: N) for CLIENT | JOB"
          const newPattern = /\[Retainers\s*-\s*(Confirmed|Pipeline)\]\s*Added\s+(\d+)\s+child\s+rows?\(s?\)\s*\(Parent\s+Row:\s*(\d+)\)\s+for\s+([^|]+)\s*\|\s*([^\[\n]+)/gi;
          let m;
          while ((m = newPattern.exec(details)) !== null) {
            if (targetLine) {
              const normMatch = m[0].replace(/\s+/g, " ").trim().toLowerCase();
              const normTarget = targetLine.replace(/\s+/g, " ").trim().toLowerCase();
              const clientLower = m[4].trim().toLowerCase();
              const jobLower = m[5].trim().toLowerCase();
              const isMatch = normMatch.includes(normTarget) || normTarget.includes(normMatch) ||
                (normTarget.includes(jobLower) && (normTarget.includes(clientLower) || !clientLower));
              if (!isMatch) continue;
            }
            affectedRetainerJobs.push({
              tab: m[1].trim(),   // "Confirmed" or "Pipeline"
              childRowsCreated: parseInt(m[2], 10),
              logSheetRow: parseInt(m[3], 10),
              clientNameFromLog: m[4].trim(),
              jobName: m[5].trim(),
              logTimestamp: String(entry[0] || "")
            });
          }

          // Format B (old): "Row N, ClientName, JobName: Added N invoice rows"
          if (affectedRetainerJobs.length === 0) {
            const oldPattern = /Row\s+(\d+),\s+([^,]+),\s+([^:]+):\s+Added\s+\d+\s+invoice rows/gi;
            while ((m = oldPattern.exec(details)) !== null) {
              if (targetLine) {
                const normMatch = m[0].replace(/\s+/g, " ").trim().toLowerCase();
                const normTarget = targetLine.replace(/\s+/g, " ").trim().toLowerCase();
                const clientLower = m[2].trim().toLowerCase();
                const jobLower = m[3].trim().toLowerCase();
                const isMatch = normMatch.includes(normTarget) || normTarget.includes(normMatch) ||
                  (normTarget.includes(jobLower) && (normTarget.includes(clientLower) || !clientLower));
                if (!isMatch) continue;
              }
              affectedRetainerJobs.push({
                logSheetRow: parseInt(m[1], 10),
                clientNameFromLog: m[2].trim(),
                jobName: m[3].trim(),
                logTimestamp: String(entry[0] || "")
              });
            }
          }
        }

        if (affectedRetainerJobs.length === 0 && targetLine) {
          const targetNewPattern = /\[Retainers\s*-\s*(Confirmed|Pipeline)\]\s*Added\s+(\d+)\s+child\s+rows?\(s?\)\s*(?:\(Parent\s+Row:\s*(\d+)\)\s*)?for\s+([^|]+)\s*\|\s*([^\[\n]+)/i;
          const tm = targetNewPattern.exec(targetLine);
          if (tm) {
            affectedRetainerJobs.push({
              tab: tm[1].trim(),
              childRowsCreated: parseInt(tm[2], 10),
              logSheetRow: tm[3] ? parseInt(tm[3], 10) : null,
              clientNameFromLog: tm[4].trim(),
              jobName: tm[5].trim(),
              logTimestamp: "",
            });
          } else {
            const targetOldPattern = /Row\s+(\d+),\s+([^,]+),\s+([^:]+):\s+Added\s+(\d+)\s+invoice rows/i;
            const om = targetOldPattern.exec(targetLine);
            if (om) {
              affectedRetainerJobs.push({
                logSheetRow: parseInt(om[1], 10),
                clientNameFromLog: om[2].trim(),
                jobName: om[3].trim(),
                logTimestamp: "",
              });
            }
          }
        }

        // Deduplicate by jobName (row numbers are unreliable after row shifts)
        const seenJobs = new Set();
        let dedupedJobs = affectedRetainerJobs.filter(j => {
          const key = `${j.clientNameFromLog}___${j.jobName}`;
          if (seenJobs.has(key)) return false;
          seenJobs.add(key);
          return true;
        });

        if (targetLine && dedupedJobs.length > 1) {
          const normTarget = targetLine.replace(/\s+/g, " ").trim().toLowerCase();
          const matched = dedupedJobs.filter(j => {
            const jobLower = (j.jobName || "").trim().toLowerCase();
            const clientLower = (j.clientNameFromLog || "").trim().toLowerCase();
            return normTarget.includes(jobLower) && (normTarget.includes(clientLower) || !clientLower);
          });
          if (matched.length > 0) dedupedJobs = matched;
        }
        console.log(`  ✓ Parsed ${dedupedJobs.length} affected retainer jobs: ${JSON.stringify(dedupedJobs)}`);

        // Read Confirmed, Pipeline, and KeyInfo!F18
        const retBatchResp = await withRetry(() => sheets.spreadsheets.values.batchGet({
          spreadsheetId: clientSheetIdClean,
          ranges: ["Confirmed!A1:BJ5000", "Pipeline!A1:BH5000", "KeyInfo!F18"],
        }));
        const retConfirmedRows = retBatchResp.data.valueRanges?.[0]?.values || [];
        const retPipelineRows = retBatchResp.data.valueRanges?.[1]?.values || [];
        const createdRetainerDurMode = String(retBatchResp.data.valueRanges?.[2]?.values?.[0]?.[0] || "Raw date rounding").trim() || "Raw date rounding";

        const retainerChecks = [];

        for (const job of dedupedJobs) {
          const targetTab = job.tab || "Confirmed"; // default to Confirmed for old-format entries
          const tabRows = targetTab === "Pipeline" ? retPipelineRows : retConfirmedRows;
          const tabStartRow = 1;

          // Find the parent row by matching client name AND job name.
          // If the AutoLog has a row number, try that first (most reliable).
          // If multiple rows match the same client+job name, warn rather than
          // silently picking the wrong one.
          const jobNameLower = job.jobName.toLowerCase();
          const clientLower = job.clientNameFromLog.toLowerCase();
          let parentRowIdx = -1;
          const allMatchingIdxs = [];

          // First try: use row number from AutoLog if available
          if (job.logSheetRow) {
            const logIdx = job.logSheetRow - tabStartRow;
            if (logIdx >= 0 && logIdx < tabRows.length) {
              const r = tabRows[logIdx];
              const rClient = String(r[0] || "").trim().toLowerCase();
              const rJob = String(r[1] || "").trim().toLowerCase();
              if (rClient === clientLower && rJob === jobNameLower) {
                parentRowIdx = logIdx;
                console.log(`  ✓ Matched by row number: ${job.logSheetRow}`);
              } else {
                console.log(`  ⚠ Row ${job.logSheetRow} has "${r[1]}"/"${r[0]}" - expected "${job.jobName}"/"${job.clientNameFromLog}" - row may have shifted, falling back to name search`);
              }
            }
          }

          // Second: name search - collect ALL matches to detect duplicates
          if (parentRowIdx === -1) {
            for (let ri = 0; ri < tabRows.length; ri++) {
              const r = tabRows[ri];
              const rClient = String(r[0] || "").trim().toLowerCase();
              const rJob = String(r[1] || "").trim().toLowerCase();
              const hasRevenue = !!(r[32]) || (targetTab === "Confirmed" && hasNonZeroMoney_(r[17]));
              if (rClient === clientLower && rJob === jobNameLower && hasRevenue) {
                allMatchingIdxs.push(ri);
              }
            }
            if (allMatchingIdxs.length === 1) {
              parentRowIdx = allMatchingIdxs[0];
            } else if (allMatchingIdxs.length > 1) {
              retainerChecks.push({
                jobName: job.jobName,
                clientName: job.clientNameFromLog,
                status: "issue",
                checks: [{
                  ok: false,
                  message: `✗ Found ${allMatchingIdxs.length} rows matching "${job.clientNameFromLog} | ${job.jobName}" in ${targetTab} (rows ${allMatchingIdxs.map(i => i + tabStartRow).join(", ")}) - cannot reliably identify which row the automation acted on. Ensure jobs have unique names within the same client.`,
                }],
              });
              continue;
            }
          }

          if (parentRowIdx === -1) {
            // Not found in target tab - check the other tab as fallback
            const fallbackTab = targetTab === "Pipeline" ? "Confirmed" : "Pipeline";
            const fallbackRows = targetTab === "Pipeline" ? retConfirmedRows : retPipelineRows;
            let fallbackIdx = -1;
            for (let ri = 0; ri < fallbackRows.length; ri++) {
              const r = fallbackRows[ri];
              const rClient = String(r[0] || "").trim().toLowerCase();
              const rJob = String(r[1] || "").trim().toLowerCase();
              if (rClient === clientLower && rJob === jobNameLower) {
                fallbackIdx = ri;
                break;
              }
            }
            if (fallbackIdx !== -1) {
              const fallbackStartRow = 1;
              retainerChecks.push({
                jobName: job.jobName,
                clientName: job.clientNameFromLog,
                status: "info",
                checks: [{ ok: true, message: `✓ Job "${job.jobName}" (${job.clientNameFromLog}) moved to ${fallbackTab} tab (row ${fallbackIdx + fallbackStartRow}) - originally created in ${targetTab}` }],
              });
            } else {
              retainerChecks.push({
                jobName: job.jobName,
                clientName: job.clientNameFromLog,
                status: "issue",
                checks: [{ ok: false, message: `✗ Job "${job.jobName}" (${job.clientNameFromLog}) not found in ${targetTab} or ${targetTab === "Pipeline" ? "Confirmed" : "Pipeline"} tabs` }],
              });
            }
            continue;
          }

          const parentRow = tabRows[parentRowIdx];
          const clientN = String(parentRow[0] || "").trim();
          const jobName = String(parentRow[1] || "").trim();
          const projectCode = String(parentRow[2] || "").trim();
          const revenue = parentRow[32];
          const startRaw = parentRow[37];
          const endRaw = parentRow[38];
          const confirmedSheetRow = parentRowIdx + tabStartRow;
          console.log(`  Found "${jobName}" (${clientN}) at ${targetTab} row ${confirmedSheetRow}: start="${startRaw}", end="${endRaw}"`);

          // Collect child rows - same tab, immediately after parent
          // Child row: same client+job, no revenue, no start date
          const childRows = [];
          let ci = parentRowIdx + 1;
          while (ci < tabRows.length) {
            const next = tabRows[ci] || [];
            const nClient = String(next[0] || "").trim().toLowerCase();
            const nJob = String(next[1] || "").trim().toLowerCase();
            if (nClient !== clientLower || nJob !== jobNameLower) break;
            if (next[32] || (targetTab === "Confirmed" && next[17]) || next[37] || next[38]) break; // has revenue/recharged/start/end = another parent
            childRows.push({ row: next, sheetRow: ci + tabStartRow });
            ci++;
          }

          const monthlyRevenue = parseFloat(String(revenue || "0").replace(/[£$€,\s]/g, "")) || 0;
          const parseDate = (v) => {
            if (!v) return null;
            if (v instanceof Date) {
              if (isNaN(v.getTime())) return null;
              // JS Date treats 2-digit years as 1900s - correct to 2000s for years < 100
              if (v.getFullYear() < 100) v.setFullYear(v.getFullYear() + 2000);
              return v;
            }
            // Handle DD-Mon-YY or DD-Mon-YYYY strings e.g. "31-Jul-50", "1-May-2026"
            const monMap = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };
            const monMatch = String(v).trim().match(/^(\d{1,2})-([A-Za-z]{3})-(\d{2,4})$/);
            if (monMatch) {
              const yr = monMatch[3].length === 2 ? 2000 + parseInt(monMatch[3], 10) : parseInt(monMatch[3], 10);
              return new Date(yr, monMap[monMatch[2]], parseInt(monMatch[1], 10));
            }
            const d = new Date(v);
            if (!isNaN(d.getTime())) {
              if (d.getFullYear() < 100) d.setFullYear(d.getFullYear() + 2000);
              return d;
            }
            const serial = parseFloat(v);
            if (!isNaN(serial)) return new Date((serial - 25569) * 86400 * 1000);
            return null;
          };
          const startDate = parseDate(startRaw);
          const endDate = parseDate(endRaw);
          const checks = [];

          if (!startDate || !endDate) {
            retainerChecks.push({
              jobName, clientName: clientN, projectCode, status: "info",
              message: `No start/end dates set on this retainer - cannot verify invoice coverage`,
              checks: [],
            });
            continue;
          }

          let periodMonths = 1;
          let periodLabel = "monthly";
          if (childRows.length > 0 && monthlyRevenue > 0) {
            const firstGross = parseFloat(String(childRows[0].row[41] || "").replace(/[£$€,\s]/g, "")) || 0;
            const firstRech = targetTab === "Confirmed" ? (parseFloat(String(childRows[0].row[46] || "").replace(/[£$€,\s]/g, "")) || 0) : 0;
            const firstInv = Math.max(0, firstGross - firstRech);
            if (firstInv > 0) {
              const ratio = Math.round(firstInv / monthlyRevenue);
              if (ratio >= 2) {
                periodMonths = ratio;
                if (ratio === 3) periodLabel = "quarterly";
                else if (ratio === 6) periodLabel = "6-monthly";
                else if (ratio === 12) periodLabel = "annual";
                else periodLabel = `every ${ratio} months`;
              }
            }
          }

          // Variable retainer monthly row check (single-month row with [VarRetainer] in Col AE)
          if (isVariableRetainerRow(parentRow)) {
            const fmt = (d) => d.toLocaleDateString("en-GB", { month: "short", year: "2-digit" });
            checks.push({ ok: true, message: `Variable retainer monthly row: ${fmt(startDate)} → ${fmt(endDate)}` });
            const invAmt = parseFloat(String(parentRow[41] || "").replace(/[£$€,\s]/g, "")) || 0;
            const invRef = String(parentRow[42] || "").trim();
            if (invAmt > 0 || invRef) {
              checks.push({ ok: true, message: `✓ Slot 1 has invoice amount £${invAmt.toFixed(2)}${invRef ? ` (ref: ${invRef})` : ""}` });
            } else {
              checks.push({ ok: false, message: `✗ Slot 1 has no invoice amount` });
            }
            retainerChecks.push({
              jobName, clientName: clientN, projectCode,
              parentSheetRow: confirmedSheetRow,
              tab: targetTab,
              status: (invAmt > 0 || invRef) ? "ok" : "issue",
              periodLabel: "variable monthly",
              checks,
            });
            continue;
          }

          // ── Single-row retainer check ────────────────────────────────────
          let isSingleMonth = false;
          if (startDate && endDate && !isNoEndDateSentinel(endDate)) {
            const monthsDiff = computeInclusiveRetainerMonths(startDate, endDate, createdRetainerDurMode);
            isSingleMonth = (monthsDiff === 1);
          }

          const parentInvAmt = parseFloat(String(parentRow[41] || "").replace(/[£$€,\s]/g, "")) || 0;
          const parentInvRef = String(parentRow[42] || "").trim();

          if (childRows.length === 0 && (parentInvAmt > 0 || parentInvRef)) {
            if (isSingleMonth) {
              const hasInvoice = parentInvAmt > 0;
              const fmt = (d) => d.toLocaleDateString("en-GB", { month: "short", year: "2-digit" });
              checks.push({ ok: true, message: `Duration: ${fmt(startDate)} → ${fmt(endDate)} (1 month total, single invoice)` });
              checks.push({ ok: true, message: `Single-row retainer (1-month exception) - invoice sits on parent row, no child rows expected` });
              if (hasInvoice) {
                checks.push({ ok: true, message: `✓ Parent row slot 1 has invoice amount £${parentInvAmt.toFixed(2)}${parentInvRef ? ` (ref: ${parentInvRef})` : ""}` });
              } else {
                checks.push({ ok: false, message: `✗ Parent row slot 1 has no invoice amount - invoice not yet created` });
              }
              retainerChecks.push({
                jobName, clientName: clientN, projectCode,
                parentSheetRow: confirmedSheetRow,
                tab: targetTab,
                status: hasInvoice ? "ok" : "issue",
                periodLabel: "single invoice", checks,
              });
              continue;
            } else {
              checks.push({ ok: false, message: `✗ Parent row has an invoice (amount/ref) but no child rows exist - single-row retainers are not allowed for multi-month jobs` });
            }
          }

          // Count child rows whose scheduled invoice date (Inv1 sent-date slot) falls
          // in or before the current calendar month - these are "past + current" rows.
          // Expected = that count + 18 future rows (adjusted for period frequency).
          const parseConfirmedDate = (val) => {
            if (!val) return null;
            if (val instanceof Date) return val;
            const s = String(val).trim();
            // Handle DD-Mon-YY format e.g. "1-Apr-26"
            const m = s.match(/^(\d{1,2})-([A-Za-z]{3})-(\d{2})$/);
            if (m) {
              const months = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };
              const yr = 2000 + parseInt(m[3], 10);
              return new Date(yr, months[m[2]], parseInt(m[1], 10));
            }
            const d = new Date(val);
            return isNaN(d.getTime()) ? null : d;
          };

          const today = new Date();
          const endOfCurrentMonth = new Date(today.getFullYear(), today.getMonth() + 1, 0);
          endOfCurrentMonth.setHours(23, 59, 59, 999);

          const pastAndCurrentRows = childRows.filter(({ row: cr }) => {
            const sentDate = parseConfirmedDate(cr[43]); // AR = Inv1 sent date
            return sentDate && sentDate <= endOfCurrentMonth;
          }).length;

          const monthsDiff = computeInclusiveRetainerMonths(startDate, endDate, createdRetainerDurMode);

          const totalPeriods = Math.ceil(monthsDiff / periodMonths);
          const futurePeriodsInContract = Math.max(0, totalPeriods - pastAndCurrentRows);
          const futureRows = Math.min(Math.ceil(18 / periodMonths), futurePeriodsInContract);
          const expectedChildRows = pastAndCurrentRows + futureRows;

          const actualChildRows = childRows.length;
          const fmt = (d) => d.toLocaleDateString("en-GB", { month: "short", year: "2-digit" });
          const durationOk = actualChildRows >= expectedChildRows;
          const isNoEnd = isNoEndDateSentinel(parentRow[38]) || isNoEndDateSentinel(endDate);
          checks.push({
            ok: true,
            message: isNoEnd
              ? `Duration: ${fmt(startDate)} → No end date (ongoing, ${periodLabel})`
              : `Duration: ${fmt(startDate)} → ${fmt(endDate)} (${monthsDiff} months total, ${periodLabel})`
          });
          checks.push({
            ok: durationOk,
            message: `Child rows: ${actualChildRows} found, ${expectedChildRows} expected (${pastAndCurrentRows} past/current + ${futureRows} forward) - ` + (durationOk ? "✓ full coverage" : `✗ ${expectedChildRows - actualChildRows} row(s) missing`),
          });

          let allHaveInvoice = true;
          for (const { row: cr, sheetRow: sr } of childRows) {
            if (!cr[41]) {
              checks.push({ ok: false, message: `✗ Row ${sr}: invoice slot 1 is empty` });
              allHaveInvoice = false;
            }
          }
          if (allHaveInvoice && childRows.length > 0) {
            checks.push({ ok: true, message: `✓ All ${childRows.length} child rows have invoice amounts` });
          }

          retainerChecks.push({
            jobName, clientName: clientN, projectCode,
            parentSheetRow: confirmedSheetRow,
            tab: targetTab,
            status: durationOk && allHaveInvoice ? "ok" : "issue",
            periodLabel, checks,
          });
        }

        results.push(...retainerChecks);
      }

    } else if (flagType === "retainerInvoicesDeleted") {

      // Find AutoLog entries where retainer child rows were trimmed
      const deletedLogEntries = autoLogRows.filter(row => {
        const details = String(row[3] || "");
        return details.includes("Retainer") && details.includes("Trimmed") &&
          (details.includes("child row") || details.includes("excess"));
      });
      console.log(`  ✓ Found ${deletedLogEntries.length} retainer deletion entries in window`);

      // Fall back to full AutoLog if nothing found in window
      const deletedLogEntriesToUse = deletedLogEntries.length > 0 ? deletedLogEntries :
        allAutoLogRows.filter(row => {
          const details = String(row[3] || "");
          return details.includes("Retainer") && details.includes("Trimmed") &&
            (details.includes("child row") || details.includes("excess"));
        });
      if (deletedLogEntries.length === 0 && deletedLogEntriesToUse.length > 0) {
        console.log(`  ↩ Fell back to full AutoLog - found ${deletedLogEntriesToUse.length} entries`);
      }
      for (const entry of deletedLogEntriesToUse) {
        console.log(`    [${entry[0]}] Details="${String(entry[3] || "").slice(0, 400)}"`);
      }

      if (deletedLogEntriesToUse.length === 0) {
        results.push({
          status: "info",
          message: `No retainer invoice deletion entries found in AutoLog since flag was last cleared. If invoices were recently deleted, click Re-run to refresh.`,
        });
      } else {
        const affectedRetainerJobs = [];
        for (const entry of deletedLogEntriesToUse) {
          const details = String(entry[3] || "");
          // Format: "[Retainers] Trimmed N excess child row(s) (Parent Row: N) for CLIENT | JOB"
          const pattern = /Trimmed\s+\d+\s+excess\s+child\s+rows?\(s?\)(?:\s*\(Parent\s+Row:\s*\d+\))?\s*for\s+([^|]+)\s*\|\s*([^\[\n]+)/gi;
          let m;
          while ((m = pattern.exec(details)) !== null) {
            if (targetLine) {
              const normMatch = m[0].replace(/\s+/g, " ").trim().toLowerCase();
              const normTarget = targetLine.replace(/\s+/g, " ").trim().toLowerCase();
              const clientLower = m[1].trim().toLowerCase();
              const jobLower = m[2].trim().toLowerCase();
              const isMatch = normMatch.includes(normTarget) || normTarget.includes(normMatch) ||
                (normTarget.includes(jobLower) && (normTarget.includes(clientLower) || !clientLower));
              if (!isMatch) continue;
            }
            affectedRetainerJobs.push({
              clientNameFromLog: m[1].trim(),
              jobName: m[2].trim(),
              logTimestamp: String(entry[0] || "")
            });
          }
        }

        if (affectedRetainerJobs.length === 0 && targetLine) {
          const targetPattern = /Trimmed\s+\d+\s+excess\s+child\s+rows?\(s?\)(?:\s*\(Parent\s+Row:\s*\d+\))?\s*for\s+([^|]+)\s*\|\s*([^\[\n]+)/i;
          const tm = targetPattern.exec(targetLine);
          if (tm) {
            affectedRetainerJobs.push({
              clientNameFromLog: tm[1].trim(),
              jobName: tm[2].trim(),
              logTimestamp: "",
            });
          }
        }

        // Deduplicate by client + job
        const seenJobs = new Set();
        let dedupedJobs = affectedRetainerJobs.filter(j => {
          const key = `${j.clientNameFromLog}|||${j.jobName}`;
          if (seenJobs.has(key)) return false;
          seenJobs.add(key);
          return true;
        });

        if (targetLine && dedupedJobs.length > 1) {
          const normTarget = targetLine.replace(/\s+/g, " ").trim().toLowerCase();
          const matched = dedupedJobs.filter(j => {
            const jobLower = (j.jobName || "").trim().toLowerCase();
            const clientLower = (j.clientNameFromLog || "").trim().toLowerCase();
            return normTarget.includes(jobLower) && (normTarget.includes(clientLower) || !clientLower);
          });
          if (matched.length > 0) dedupedJobs = matched;
        }
        console.log(`  ✓ Parsed ${dedupedJobs.length} affected retainer jobs: ${JSON.stringify(dedupedJobs)}`);

        // Read Confirmed tab and KeyInfo!F18
        const delBatchResp = await withRetry(() => sheets.spreadsheets.values.batchGet({
          spreadsheetId: clientSheetIdClean,
          ranges: ["Confirmed!A1:BJ5000", "KeyInfo!F18"],
        }));
        const delConfirmedRows = delBatchResp.data.valueRanges?.[0]?.values || [];
        const deletedRetainerDurMode = String(delBatchResp.data.valueRanges?.[1]?.values?.[0]?.[0] || "Raw date rounding").trim() || "Raw date rounding";
        const retainerChecks = [];

        for (const job of dedupedJobs) {
          const jobNameLower = job.jobName.toLowerCase();
          const clientLower = job.clientNameFromLog.toLowerCase();

          // Find parent row by client + job name
          let parentRowIdx = -1;
          for (let ri = 0; ri < delConfirmedRows.length; ri++) {
            const r = delConfirmedRows[ri];
            const rClient = String(r[0] || "").trim().toLowerCase();
            const rJob = String(r[1] || "").trim().toLowerCase();
            if (rClient === clientLower && rJob === jobNameLower) {
              parentRowIdx = ri;
              break;
            }
          }

          if (parentRowIdx === -1) {
            retainerChecks.push({
              jobName: job.jobName,
              clientName: job.clientNameFromLog,
              status: "issue",
              message: `✗ Job "${job.jobName}" (${job.clientNameFromLog}) not found in Confirmed tab`,
              checks: [],
            });
            continue;
          }

          const parentRow = delConfirmedRows[parentRowIdx];
          const parentSheetRow = parentRowIdx + 1;
          const jobClient = String(parentRow[0] || "").trim();
          const jobName2 = String(parentRow[1] || "").trim();
          const projectCode = String(parentRow[2] || "").trim();
          const monthlyRevenue = parseFloat(String(parentRow[32] || "0").replace(/[£$€,\s]/g, "")) || 0;
          const jobStart = String(parentRow[37] || "").trim();
          const jobEnd = String(parentRow[38] || "").trim();

          console.log(`  Found "${job.jobName}" (${job.clientNameFromLog}) at Confirmed row ${parentSheetRow}: start="${jobStart}", end="${jobEnd}"`);

          // Collect child rows (same client + job, no revenue/recharged/start/end)
          const childRows = [];
          for (let ri = parentRowIdx + 1; ri < delConfirmedRows.length; ri++) {
            const r = delConfirmedRows[ri];
            const rClient = String(r[0] || "").trim().toLowerCase();
            const rJob = String(r[1] || "").trim().toLowerCase();
            if (rClient !== clientLower || rJob !== jobNameLower) break;
            if (r[32] || hasNonZeroMoney_(r[17]) || r[37] || r[38]) break; // has revenue/recharged/start/end = another parent
            childRows.push({ row: r, sheetRow: ri + 1 });
          }

          const checks = [];

          // Parse dates
          const parseDate = (s) => {
            if (!s) return null;
            const months = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };
            const m2 = String(s).match(/^(\d{1,2})-([A-Za-z]{3})-(\d{2,4})$/);
            if (m2) {
              const yr = m2[3].length === 2 ? 2000 + parseInt(m2[3], 10) : parseInt(m2[3], 10);
              return new Date(yr, months[m2[2]], parseInt(m2[1], 10));
            }
            if (s instanceof Date) {
              if (isNaN(s.getTime())) return null;
              if (s.getFullYear() < 100) s.setFullYear(s.getFullYear() + 2000);
              return s;
            }
            const d = new Date(s);
            if (!isNaN(d.getTime())) {
              if (d.getFullYear() < 100) d.setFullYear(d.getFullYear() + 2000);
              return d;
            }
            return null;
          };

          const startDate = parseDate(jobStart);
          const endDate = parseDate(jobEnd);

          if (!startDate || !endDate) {
            retainerChecks.push({
              jobName: jobName2, clientName: jobClient, projectCode,
              parentSheetRow, status: "info",
              message: `No start/end dates set on this retainer - cannot verify row coverage`,
              checks: [],
            });
            continue;
          }

          // Determine period (monthly by default, infer from child row amounts excl. recharged expenses)
          let periodMonths = 1;
          let periodLabel = "monthly";
          if (childRows.length > 0 && monthlyRevenue > 0) {
            const firstGross = parseFloat(String(childRows[0].row[41] || "").replace(/[£$€,\s]/g, "")) || 0;
            const firstRech = parseFloat(String(childRows[0].row[46] || "").replace(/[£$€,\s]/g, "")) || 0;
            const firstInv = Math.max(0, firstGross - firstRech);
            if (firstInv > 0) {
              const ratio = Math.round(firstInv / monthlyRevenue);
              if (ratio >= 2) {
                periodMonths = ratio;
                if (ratio === 3) periodLabel = "quarterly";
                else if (ratio === 6) periodLabel = "6-monthly";
                else if (ratio === 12) periodLabel = "annual";
                else periodLabel = `every ${ratio} months`;
              }
            }
          }

          const parentInvAmt2 = parseFloat(String(parentRow[41] || "").replace(/[£$€,\s]/g, "")) || 0;

          // Rolling 18-month runway: count rows with scheduled date ≤ end of current month
          const parseConfDate = (val) => {
            if (!val) return null;
            if (val instanceof Date) return val;
            const s2 = String(val).trim();
            const months2 = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };
            const m3 = s2.match(/^(\d{1,2})-([A-Za-z]{3})-(\d{2})$/);
            if (m3) return new Date(2000 + parseInt(m3[3], 10), months2[m3[2]], parseInt(m3[1], 10));
            const d = new Date(val); return isNaN(d.getTime()) ? null : d;
          };
          const today2 = new Date();
          const endOfCurrentMonth = new Date(today2.getFullYear(), today2.getMonth() + 1, 0);
          endOfCurrentMonth.setHours(23, 59, 59, 999);
          const pastAndCurrentRows = childRows.filter(({ row: cr }) => {
            const sentDate = parseConfDate(cr[43]);
            return sentDate && sentDate <= endOfCurrentMonth;
          }).length;
          const monthsDiff = computeInclusiveRetainerMonths(startDate, endDate, deletedRetainerDurMode);

          const totalPeriods = Math.ceil(monthsDiff / periodMonths);
          const futurePeriodsInContract = Math.max(0, totalPeriods - pastAndCurrentRows);
          const futureRows = Math.min(Math.ceil(18 / periodMonths), futurePeriodsInContract);
          const expectedChildRows = pastAndCurrentRows + futureRows;

          const actualChildRows = childRows.length;
          const fmt = (d) => d.toLocaleDateString("en-GB", { month: "short", year: "2-digit" });

          const durationOk = actualChildRows === expectedChildRows;
          checks.push({ ok: true, message: `Duration: ${fmt(startDate)} → ${fmt(endDate)} (${monthsDiff} months total, ${periodLabel})` });
          checks.push({
            ok: durationOk,
            message: durationOk
              ? `✓ Child rows: ${actualChildRows} found, ${expectedChildRows} expected (${pastAndCurrentRows} past/current + ${futureRows} forward) - correct count`
              : `${actualChildRows > expectedChildRows ? "✗ Too many" : "✗ Too few"} child rows: ${actualChildRows} found, ${expectedChildRows} expected (${pastAndCurrentRows} past/current + ${futureRows} forward)`,
          });

          retainerChecks.push({
            jobName: jobName2, clientName: jobClient, projectCode,
            parentSheetRow, status: durationOk ? "ok" : "issue",
            periodLabel, checks,
          });
        }

        results.push(...retainerChecks);
      }

    } // end retainerInvoicesDeleted

    // ── invoiceStaleUnsentChanges ──────────────────────────────────────
    // Parse AutoLog entries where GAS moved stale unsent invoice dates.
    // Format: "[Confirmed] Stale Invoice - Row N, CLIENT | JOB, Slot N: Date moved X -> Y"
    // Returns one result per stale invoice entry found in the window.
    if (flagType === "invoiceStaleUnsentChanges") {

      const staleLogEntries = autoLogRows.filter(row => {
        const details = String(row[3] || "");
        return details.includes("Stale Invoice");
      });
      console.log(`  ✓ Found ${staleLogEntries.length} stale invoice entries in window`);

      // Fall back to full AutoLog if nothing found in window
      const staleEntriesToUse = staleLogEntries.length > 0 ? staleLogEntries :
        allAutoLogRows.filter(row => String(row[3] || "").includes("Stale Invoice"));
      if (staleLogEntries.length === 0 && staleEntriesToUse.length > 0) {
        console.log(`  ↩ Fell back to full AutoLog - found ${staleEntriesToUse.length} stale entries`);
      }

      if (staleEntriesToUse.length === 0) {
        results.push({
          status: "info",
          message: "No stale invoice entries found in AutoLog since flag was last cleared.",
        });
      } else {
        // Read Confirmed tab for live sheet verification
        const confirmedResp = await withRetry(() => sheets.spreadsheets.values.get({
          spreadsheetId: clientSheetIdClean,
          range: "Confirmed!A1:CR5000",
        }));
        const confirmedRows = confirmedResp.data.values || [];

        // Each AutoLog row may contain multiple stale invoice lines in col D (details)
        // Parse each line of the form:
        // "[Confirmed] Stale Invoice - Row N, CLIENT | JOB, Slot N: Date moved DD-Mon-YY -> DD-Mon-YY"
        const stalePattern = /\[([^\]]+)\]\s*Stale Invoice\s*[-–]\s*Row\s*(\d+),\s*([^|]+)\|\s*(.+?),\s*Slot\s*(\d+):\s*Date moved\s*([\d\-A-Za-z]+)\s*->\s*([\d\-A-Za-z]+)/gi;

        for (const entry of staleEntriesToUse) {
          const details = String(entry[3] || "");
          const timestamp = String(entry[0] || "");
          let match;
          while ((match = stalePattern.exec(details)) !== null) {
            if (targetLine) {
              const normMatch = match[0].replace(/\s+/g, " ").trim();
              const normTarget = targetLine.replace(/\s+/g, " ").trim();
              if (!normMatch.includes(normTarget) && !normTarget.includes(normMatch)) continue;
            }

            const tab = match[1].trim();   // "Confirmed"
            const rowNum = parseInt(match[2].trim(), 10);
            const jobClient = match[3].trim();
            const jobName = match[4].trim();
            const slotNum = parseInt(match[5].trim(), 10);
            const oldDate = match[6].trim();
            const newDate = match[7].trim();

            let isResolved = false;
            let resolutionMsg = "Slot is empty or contains a placeholder.";
            const checks = [];
            let targetSheetRow = null;
            let actualRowNum = rowNum;

            const targetClient = jobClient.trim().toLowerCase();
            const targetJob = jobName.trim().toLowerCase();

            // 1. Try original row
            if (tab === "Confirmed" && rowNum > 0 && rowNum <= confirmedRows.length) {
              const r = confirmedRows[rowNum - 1] || [];
              const rClient = String(r[0] || "").trim().toLowerCase();
              const rJob = String(r[1] || "").trim().toLowerCase();
              if (rClient === targetClient && (rJob === targetJob || rJob.includes(targetJob))) {
                targetSheetRow = r;
              }
            }

            // 2. Fallback search (job moved)
            if (!targetSheetRow && tab === "Confirmed") {
              const matchingRows = [];
              for (let i = 0; i < confirmedRows.length; i++) {
                const r = confirmedRows[i] || [];
                const rClient = String(r[0] || "").trim().toLowerCase();
                const rJob = String(r[1] || "").trim().toLowerCase();
                if (rClient === targetClient && (rJob === targetJob || rJob.includes(targetJob))) {
                  matchingRows.push({ row: r, index: i + 1 });
                }
              }

              if (matchingRows.length === 1) {
                targetSheetRow = matchingRows[0].row;
                actualRowNum = matchingRows[0].index;
              } else if (matchingRows.length > 1) {
                // For multi-row retainers, find the specific child row by checking the date
                const slotCols = { 1: { sent: 43 }, 2: { sent: 50 }, 3: { sent: 57 } }[slotNum];
                let found = false;
                if (slotCols) {
                  const dateMatch = matchingRows.find(m => {
                    const d = String(m.row[slotCols.sent] || "").trim();
                    return d === oldDate || d === newDate;
                  });
                  if (dateMatch) {
                    targetSheetRow = dateMatch.row;
                    actualRowNum = dateMatch.index;
                    found = true;
                  }
                }
                if (!found) {
                  targetSheetRow = matchingRows[0].row;
                  actualRowNum = matchingRows[0].index;
                }
              }
            }

            let resolvedJobType = "";
            let resolvedInvoiceAmount = "";
            let resolvedProjectCode = "";

            if (targetSheetRow) {
              // Determine whether job is Project or Retainer (check parent row col 35 or multi-row group)
              let parentRowForType = targetSheetRow;
              if (!targetSheetRow[32] && !targetSheetRow[35] && !targetSheetRow[37]) {
                for (let pi = actualRowNum - 2; pi >= 1; pi--) {
                  const pr = confirmedRows[pi] || [];
                  const prClient = String(pr[0] || "").trim().toLowerCase();
                  const prJob = String(pr[1] || "").trim().toLowerCase();
                  if (prClient === targetClient && (prJob === targetJob || prJob.includes(targetJob)) && (pr[32] || pr[35] || pr[37])) {
                    parentRowForType = pr;
                    break;
                  }
                }
              }
              const rawTypeStr = String(parentRowForType[35] || targetSheetRow[35] || "").trim().toLowerCase();
              const isMultiRowRetainer = !isVariableRetainerRow(parentRowForType) && (parentRowForType !== targetSheetRow || (actualRowNum < confirmedRows.length && (() => {
                const nextRow = confirmedRows[actualRowNum] || [];
                return String(nextRow[0] || "").trim().toLowerCase() === targetClient &&
                  String(nextRow[1] || "").trim().toLowerCase() === targetJob &&
                  !nextRow[32] && !nextRow[37];
              })()));
              resolvedJobType = (rawTypeStr.includes("retainer") || isMultiRowRetainer) ? "Retainer" : "Project";
              resolvedProjectCode = String(parentRowForType[2] || targetSheetRow[2] || "").trim();

              const slotCols = {
                1: { ref: 42, sent: 43, status: 45, amt: 41 },
                2: { ref: 49, sent: 50, status: 52, amt: 48 },
                3: { ref: 56, sent: 57, status: 59, amt: 55 },
              }[slotNum];

              if (slotCols) {
                const currentRef = String(targetSheetRow[slotCols.ref] || "").trim();
                const currentSent = String(targetSheetRow[slotCols.sent] || "").trim();
                const currentStatus = String(targetSheetRow[slotCols.status] || "").trim();
                const currentAmt = String(targetSheetRow[slotCols.amt] || "").trim();
                if (currentAmt) {
                  const amtNum = parseFloat(currentAmt.replace(/[£$€,\s]/g, ""));
                  resolvedInvoiceAmount = !isNaN(amtNum)
                    ? `£${amtNum.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
                    : currentAmt;
                }

                if (currentRef && !isPlaceholderInvoice(currentRef)) {
                  isResolved = true;
                  resolutionMsg = `Slot ${slotNum} now contains a real invoice: #${currentRef} (Sent: ${currentSent || "unknown"}, Status: ${currentStatus || "unknown"}).`;
                  checks.push({ ok: true, message: `✓ Resolved: ${resolutionMsg}` });
                } else if (!currentRef && !currentAmt) {
                  isResolved = true;
                  resolutionMsg = `Slot ${slotNum} is now completely empty (stale placeholder was removed).`;
                  checks.push({ ok: true, message: `✓ Resolved: ${resolutionMsg}` });

                  const otherInvoices = [];
                  [{ s: 1, ref: 42 }, { s: 2, ref: 49 }, { s: 3, ref: 56 }].forEach(idx => {
                    if (idx.s !== slotNum) {
                      const r = String(targetSheetRow[idx.ref] || "").trim();
                      if (r && !isPlaceholderInvoice(r)) {
                        otherInvoices.push(`Slot ${idx.s} (#${r})`);
                      }
                    }
                  });
                  if (otherInvoices.length > 0) {
                    checks.push({ ok: true, message: `ℹ️ Note: Real invoice(s) found in ${otherInvoices.join(" and ")}.` });
                  }
                } else {
                  checks.push({ ok: false, message: `✗ Slot ${slotNum} still contains a placeholder (Ref: ${currentRef || "(blank)"}, Amount: ${currentAmt || "(blank)"}).` });
                }
              } else {
                checks.push({ ok: false, message: `✗ Invalid slot number parsed from log: ${slotNum}` });
              }

              if (actualRowNum !== rowNum) {
                checks.push({ ok: true, message: `ℹ️ Job safely located at row ${actualRowNum} (moved from original row ${rowNum})` });
              }
            } else {
              checks.push({ ok: false, message: `✗ Could not locate job "${jobClient} | ${jobName}" anywhere in the Confirmed tab.` });
            }

            results.push({
              status: isResolved ? "ok" : "issue",
              stale: true,
              tab,
              rowNum: actualRowNum,
              jobClient,
              clientName: jobClient,
              jobName,
              projectCode: resolvedProjectCode,
              jobType: resolvedJobType,
              invoiceAmount: resolvedInvoiceAmount,
              slotNum: slotNum,
              oldDate,
              newDate,
              logTimestamp: timestamp,
              checks,
              message: isResolved
                ? `[${tab}] Row ${actualRowNum} - ${jobClient} | ${jobName}, Slot ${slotNum}: Alert resolved.`
                : `[${tab}] Row ${actualRowNum} - ${jobClient} | ${jobName}, Slot ${slotNum}: date moved ${oldDate} → ${newDate}.`,
            });
          }
        }

        if (results.length === 0) {
          results.push({
            status: "info",
            message: "Stale invoice entries found in AutoLog but could not be parsed. Check the AutoLog tab manually.",
          });
        } else {
          console.log(`  ✓ Parsed ${results.length} stale invoice entries`);
        }
      }

    } // end invoiceStaleUnsentChanges

    // ── expenseAdded ───────────────────────────────────────────────────
    else if (flagType === "expenseAdded") {
      const addedLogEntries = autoLogRows.filter(row => String(row[3] || "").includes("Created New Row:"));
      const entriesToUse = addedLogEntries.length > 0 ? addedLogEntries : allAutoLogRows.filter(row => String(row[3] || "").includes("Created New Row:"));

      if (entriesToUse.length === 0) {
        results.push({ status: "info", message: "No expense added entries found in AutoLog." });
      } else {
        const outgoingsResp = await withRetry(() => sheets.spreadsheets.values.get({
          spreadsheetId: clientSheetIdClean,
          range: "Outgoings!A13:A110",
        }));
        const outgoingsVendors = (outgoingsResp.data.values || []).map(r => String(r[0] || "").trim().toLowerCase());

        // Regex matches: [Outgoings] Created New Row: {Vendor Name} (£{Amount})
        const pattern = /\[Outgoings\] Created New Row:\s+(.+?)\s+\(£([0-9.,]+)\)/gi;

        for (const entry of entriesToUse) {
          const details = String(entry[3] || "");
          const timestamp = String(entry[0] || "");
          let match;
          while ((match = pattern.exec(details)) !== null) {
            if (targetLine) {
              const normMatch = match[0].replace(/\s+/g, " ").trim();
              const normTarget = targetLine.replace(/\s+/g, " ").trim();
              if (!normMatch.includes(normTarget) && !normTarget.includes(normMatch)) continue;
            }

            const desc = match[1].trim();
            const amt = match[2].trim();
            const descLower = desc.toLowerCase();

            const isStillPresent = outgoingsVendors.includes(descLower);
            const isResolved = !isStillPresent;

            results.push({
              status: isResolved ? "ok" : "issue",
              logTimestamp: timestamp,
              checks: [
                {
                  ok: isResolved,
                  message: isResolved
                    ? `✓ Resolved: The vendor "${desc}" is no longer present in the Outgoings tab (Rows 13-110).`
                    : `✗ Issue: The vendor "${desc}" is still present in the Outgoings tab.`
                }
              ],
              message: isResolved
                ? `Vendor "${desc}" no longer exists in Outgoings.`
                : `Vendor "${desc}" remains in Outgoings.`
            });
          }
        }
      }

    } // end expenseAdded

    // ── expenseUnreconGaps ─────────────────────────────────────────────
    // "Stale unreceived expense received date changed"
    // Equivalent to invoiceStaleUnsentChanges, but for expenses.
    // Alerted when stale unreceived expense dates are moved forward by automation.
    // Handles both:
    //   1. Confirmed tab direct expenses:
    //      "[Confirmed] (Stale Expense - )?Row N, CLIENT | JOB, Slot N: Rec Date updated DD-Mon-YY -> DD-Mon-YY"
    //   2. Outgoings tab expenses:
    //      "[Outgoings] (Stale Expense - )?Row N, CONTRACTOR: Updated stale Placeholder/Gap date (Rec: X->Y, Pay: A->B)"
    else if (flagType === "expenseUnreconGaps") {
      const staleLogEntries = autoLogRows.filter(row => {
        const d = String(row[3] || "");
        return d.includes("Rec Date updated") || d.includes("Updated stale Placeholder/Gap date") || d.includes("Stale Expense");
      });

      const entriesToUse = staleLogEntries.length > 0 ? staleLogEntries : allAutoLogRows.filter(row => {
        const d = String(row[3] || "");
        return d.includes("Rec Date updated") || d.includes("Updated stale Placeholder/Gap date") || d.includes("Stale Expense");
      });

      if (entriesToUse.length === 0) {
        results.push({
          status: "info",
          message: "No stale unreceived expense date change entries found in AutoLog.",
        });
      } else {
        let confirmedRows = null;
        let outgoingsRows = null;

        // Pattern for Confirmed direct expenses:
        // "[Confirmed] Row 15, Client | Job, Slot 1: Rec Date updated 05-Jan-26 -> 05-Feb-26"
        // or "[Confirmed] Stale Expense - Row 15, Client | Job, Slot 1: Rec Date updated 05-Jan-26 -> 05-Feb-26"
        const confirmedPattern = /\[Confirmed\]\s*(?:Stale Expense\s*[-–]\s*)?(?:Row\s*(\d+),\s*)?([^|]+)\|\s*([^,\n]+),\s*Slot\s*(\d+):\s*(?:£[0-9.,]+\s*[-–]\s*)?Rec Date updated\s*([\d\-A-Za-z]+)\s*->\s*([\d\-A-Za-z]+)/gi;

        // Pattern for Outgoings tab expenses:
        const outgoingsPattern = /\[Outgoings\]\s*(?:(?:[A-Za-z]{3}\s*\d{2}\s*[-–]\s*)?([^:(]+?)(?:\s*\((?:Row\s*)?(\d+)\))?:\s*(?:£[0-9.,]+\s*[-–]\s*)?Updated stale placeholder date(?:\s*[-–]\s*(.+))?|(?:Stale Expense\s*[-–]\s*)?Row\s*(\d+),\s*([^:]+):\s*Updated stale Placeholder\/Gap date\s*\(Rec:\s*([\d\-A-Za-z]+)\s*->\s*([\d\-A-Za-z]+),\s*Pay:\s*([\d\-A-Za-z]+)\s*->\s*([\d\-A-Za-z]+)\))/gi;

        for (const entry of entriesToUse) {
          const details = String(entry[3] || "");
          const timestamp = String(entry[0] || "");

          // Check Confirmed matches
          let cMatch;
          while ((cMatch = confirmedPattern.exec(details)) !== null) {
            if (targetLine) {
              const normMatch = cMatch[0].replace(/\s+/g, " ").trim();
              const normTarget = targetLine.replace(/\s+/g, " ").trim();
              if (!normMatch.includes(normTarget) && !normTarget.includes(normMatch)) continue;
            }

            const tab = "Confirmed";
            const rowNum = parseInt(cMatch[1].trim(), 10);
            const jobClient = cMatch[2].trim();
            const jobName = cMatch[3].trim();
            const slotNum = parseInt(cMatch[4].trim(), 10);
            const oldDate = cMatch[5].trim();
            const newDate = cMatch[6].trim();

            if (!confirmedRows) {
              const confirmedResp = await withRetry(() => sheets.spreadsheets.values.get({
                spreadsheetId: clientSheetIdClean,
                range: "Confirmed!A1:CR5000",
              }));
              confirmedRows = confirmedResp.data.values || [];
            }

            let isResolved = false;
            let resolutionMsg = "Slot is empty or contains an unreceived placeholder.";
            const checks = [];
            let targetSheetRow = null;
            let actualRowNum = rowNum;

            // 1. Try original row
            if (rowNum > 0 && rowNum <= confirmedRows.length) {
              const r = confirmedRows[rowNum - 1] || [];
              if (String(r[0] || "").trim().toLowerCase() === jobClient.toLowerCase() &&
                String(r[1] || "").trim().toLowerCase() === jobName.toLowerCase()) {
                targetSheetRow = r;
              }
            }

            // 2. Fallback search (job moved)
            if (!targetSheetRow) {
              const matchingRows = [];
              for (let i = 0; i < confirmedRows.length; i++) {
                const r = confirmedRows[i] || [];
                if (String(r[0] || "").trim().toLowerCase() === jobClient.toLowerCase() &&
                  String(r[1] || "").trim().toLowerCase() === jobName.toLowerCase()) {
                  matchingRows.push({ row: r, index: i + 1 });
                }
              }
              if (matchingRows.length === 1) {
                targetSheetRow = matchingRows[0].row;
                actualRowNum = matchingRows[0].index;
              } else if (matchingRows.length > 1) {
                targetSheetRow = matchingRows[0].row;
                actualRowNum = matchingRows[0].index;
              }
            }

            if (targetSheetRow) {
              const headers = (confirmedRows[0] || []).map(h => String(h || "").toLowerCase().trim());
              const findHeaderIdx = (patterns) => {
                for (const pat of patterns) {
                  const idx = headers.indexOf(pat.toLowerCase().trim());
                  if (idx !== -1) return idx;
                }
                return -1;
              };

              const colAppId = findHeaderIdx([`dir inv ${slotNum} app id`, `dir inv. ${slotNum} app id`, `direct inv ${slotNum} app id`]);
              const colAmt = findHeaderIdx([`direct inv ${slotNum} amt`, `direct inv ${slotNum} amount`, `dir inv ${slotNum} amt`]);
              const colRec = findHeaderIdx([`direct inv ${slotNum} rec date`, `dir inv. ${slotNum} rec date`, `dir inv ${slotNum} rec date`]);
              const colStat = findHeaderIdx([`dir inv ${slotNum} status`, `direct inv ${slotNum} status`]);

              const currentId = colAppId !== -1 ? String(targetSheetRow[colAppId] || "").trim() : "";
              const currentAmt = colAmt !== -1 ? String(targetSheetRow[colAmt] || "").trim() : "";
              const currentRec = colRec !== -1 ? String(targetSheetRow[colRec] || "").trim() : "";
              const currentStatus = colStat !== -1 ? String(targetSheetRow[colStat] || "").trim() : "";

              if (currentId && !isPlaceholderExpense(currentId)) {
                isResolved = true;
                resolutionMsg = `Slot ${slotNum} now contains a real expense reference (App ID: ${currentId}${currentStatus ? `, Status: ${currentStatus}` : ""}).`;
                checks.push({ ok: true, message: `✓ Resolved: ${resolutionMsg}` });
              } else if (currentStatus.toLowerCase() === "received" || currentStatus.toLowerCase() === "paid") {
                isResolved = true;
                resolutionMsg = `Slot ${slotNum} is now marked as ${currentStatus}.`;
                checks.push({ ok: true, message: `✓ Resolved: ${resolutionMsg}` });
              } else if (!currentId && !currentAmt) {
                isResolved = true;
                resolutionMsg = `Slot ${slotNum} is now completely empty (stale placeholder was removed).`;
                checks.push({ ok: true, message: `✓ Resolved: ${resolutionMsg}` });
              } else {
                checks.push({
                  ok: false,
                  message: `✗ Slot ${slotNum} still contains an unreceived expense placeholder (Amount: £${currentAmt || "0"}, Rec Date: ${currentRec || newDate}${currentStatus ? `, Status: ${currentStatus}` : ""}).`
                });
              }

              if (actualRowNum !== rowNum) {
                checks.push({ ok: true, message: `ℹ️ Job safely located at row ${actualRowNum} (moved from original row ${rowNum})` });
              }
            } else {
              checks.push({ ok: false, message: `✗ Could not locate job "${jobClient} | ${jobName}" in the Confirmed tab.` });
            }

            results.push({
              status: isResolved ? "ok" : "issue",
              stale: true,
              tab,
              rowNum: actualRowNum,
              jobClient,
              jobName,
              slotNum,
              oldDate,
              newDate,
              logTimestamp: timestamp,
              checks,
              message: isResolved
                ? `[${tab}] Row ${actualRowNum} - ${jobClient} | ${jobName}, Slot ${slotNum}: Alert resolved.`
                : `[${tab}] Row ${actualRowNum} - ${jobClient} | ${jobName}, Slot ${slotNum}: receive date moved ${oldDate} → ${newDate}.`
            });
          }

          // Check Outgoings matches
          let oMatch;
          while ((oMatch = outgoingsPattern.exec(details)) !== null) {
            if (targetLine) {
              const normMatch = oMatch[0].replace(/\s+/g, " ").trim();
              const normTarget = targetLine.replace(/\s+/g, " ").trim();
              if (!normMatch.includes(normTarget) && !normTarget.includes(normMatch)) continue;
            }

            const tab = "Outgoings";
            const parsed = parseStaleExpenseDetail(oMatch[0]);
            const contractor = parsed?.contractor || oMatch[2]?.trim() || "";
            const rowNum = parsed?.rowNum || (oMatch[1] ? parseInt(oMatch[1], 10) : 0);
            let oldRec = "";
            let newRec = "";
            let oldPay = "";
            let newPay = "";
            const changeText = parsed?.changeText || "";
            const recM = changeText.match(/Rec:\s*([\d\-A-Za-z]+)\s*->\s*([\d\-A-Za-z]+)/i);
            if (recM) {
              oldRec = recM[1].trim();
              newRec = recM[2].trim();
            }
            const payM = changeText.match(/Pay:\s*([\d\-A-Za-z]+)\s*->\s*([\d\-A-Za-z]+)/i);
            if (payM) {
              oldPay = payM[1].trim();
              newPay = payM[2].trim();
            }

            if (!outgoingsRows) {
              const outgoingsResp = await withRetry(() => sheets.spreadsheets.values.get({
                spreadsheetId: clientSheetIdClean,
                range: "Outgoings!A1:AZ300",
              }));
              outgoingsRows = outgoingsResp.data.values || [];
            }

            let isResolved = false;
            const checks = [];
            let actualRowNum = rowNum;
            let targetRow = null;

            // 1. Try original row
            if (rowNum > 0 && rowNum <= outgoingsRows.length) {
              const r = outgoingsRows[rowNum - 1] || [];
              if (String(r[0] || "").trim().toLowerCase() === contractor.toLowerCase()) {
                targetRow = r;
              }
            }

            // 2. Fallback search (contractor moved)
            if (!targetRow) {
              for (let i = 0; i < outgoingsRows.length; i++) {
                const r = outgoingsRows[i] || [];
                if (String(r[0] || "").trim().toLowerCase() === contractor.toLowerCase()) {
                  targetRow = r;
                  actualRowNum = i + 1;
                  break;
                }
              }
            }

            if (targetRow) {
              // Inspect cell notes in that row (scoped to the alert's month column when present) to check if placeholder is still active
              try {
                const isBlankDateBackfill = (!oldRec && !oldPay) && (/Rec:\s*->/i.test(changeText) || /Pay:\s*->/i.test(changeText));
                const noteResp = await withRetry(() => sheets.spreadsheets.get({
                  spreadsheetId: clientSheetIdClean,
                  ranges: [`Outgoings!A${actualRowNum}:AZ${actualRowNum}`],
                  fields: "sheets(data(rowData(values(note,formattedValue))))",
                }));
                const rowData = noteResp?.data?.sheets?.[0]?.data?.[0]?.rowData?.[0]?.values || [];
                const headerRow = outgoingsRows[0] || [];
                const normMonthKey = (mStr) => {
                  const m = String(mStr || "").trim().match(/^([A-Za-z]{3})[\s\-]*(\d{2,4})$/);
                  if (!m) return String(mStr || "").replace(/[^a-zA-Z0-9]/g, "").toLowerCase();
                  return `${m[1].toLowerCase()}${m[2].slice(-2)}`;
                };

                let targetColIdx = -1;
                if (parsed?.month) {
                  const targetKey = normMonthKey(parsed.month);
                  for (let c = 0; c < headerRow.length; c++) {
                    const hVal = String(headerRow[c] || "").trim();
                    if (hVal && normMonthKey(hVal) === targetKey) {
                      targetColIdx = c;
                      break;
                    }
                  }
                }

                const cellsToInspect = targetColIdx !== -1 ? [rowData[targetColIdx] || {}] : rowData;
                let hasUnresolvedPlaceholder = false;
                let foundPlaceholderCount = 0;

                for (const cell of cellsToInspect) {
                  const valNum = parseFloat(String(cell?.formattedValue || "").replace(/[^0-9.-]/g, ""));
                  if (isNaN(valNum) || Math.abs(valNum) < 0.001) continue;
                  const note = String(cell?.note || "");
                  if (note.includes("PLACE-EXP") || note.includes("MANUAL-ENTRY") || note.includes("UNRECON-GAP") || note.includes("PLACE-GAP") || note.includes("MANUAL-GAP")) {
                    const rawBlocks = note.split(/(?=\{App ID:)/i);
                    for (const blk of rawBlocks) {
                      if (blk.includes("PLACE-EXP") || blk.includes("MANUAL-ENTRY") || blk.includes("UNRECON-GAP") || blk.includes("PLACE-GAP") || blk.includes("MANUAL-GAP")) {
                        foundPlaceholderCount++;
                        const statusMatch = blk.match(/\{Status:\s*(.*?)\}/i);
                        const status = statusMatch ? statusMatch[1].trim().toLowerCase() : "";
                        if (status !== "paid" && status !== "complete") {
                          hasUnresolvedPlaceholder = true;
                        }
                      }
                    }
                  }
                }

                if (isBlankDateBackfill) {
                  isResolved = true;
                  checks.push({ ok: true, message: `✓ Resolved: Initial placeholder dates populated.` });
                } else if (foundPlaceholderCount === 0) {
                  isResolved = true;
                  checks.push({ ok: true, message: `✓ Resolved: Placeholder${parsed?.month ? ` in ${parsed.month}` : ""} was replaced with a real expense or removed.` });
                } else if (!hasUnresolvedPlaceholder) {
                  isResolved = true;
                  checks.push({ ok: true, message: `✓ Resolved: All expense entries for ${contractor}${parsed?.month ? ` in ${parsed.month}` : ""} are marked as Paid/Complete.` });
                } else {
                  checks.push({
                    ok: false,
                    message: `✗ Row ${actualRowNum} (${contractor}${parsed?.month ? ` - ${parsed.month}` : ""}) still contains unreceived placeholder expense(s) (Rec date moved to ${newRec}, Pay date to ${newPay}).`
                  });
                }
              } catch (e) {
                // Fallback if cell notes call failed
                checks.push({
                  ok: false,
                  message: `ℹ️ Stale date moved: Rec date ${oldRec} → ${newRec}, Pay date ${oldPay} → ${newPay}.`
                });
              }

              if (actualRowNum !== rowNum) {
                checks.push({ ok: true, message: `ℹ️ Contractor located at row ${actualRowNum} (moved from original row ${rowNum})` });
              }
            } else {
              checks.push({ ok: false, message: `✗ Could not locate contractor "${contractor}" in the Outgoings tab.` });
            }

            let msgDates = "";
            if (oldRec && newRec && oldPay && newPay) {
              msgDates = `dates moved (Rec: ${oldRec} → ${newRec}, Pay: ${oldPay} → ${newPay})`;
            } else if (oldRec && newRec) {
              msgDates = `receive date moved ${oldRec} → ${newRec}`;
            } else if (oldPay && newPay) {
              msgDates = `pay date moved ${oldPay} → ${newPay}`;
            } else {
              msgDates = `dates updated`;
            }

            results.push({
              status: isResolved ? "ok" : "issue",
              stale: true,
              tab,
              rowNum: actualRowNum,
              contractor,
              oldRec,
              newRec,
              oldPay,
              newPay,
              logTimestamp: timestamp,
              checks,
              message: isResolved
                ? `[${tab}] Row ${actualRowNum} - ${contractor}: Alert resolved.`
                : `[${tab}] Row ${actualRowNum} - ${contractor}: ${msgDates}.`
            });
          }
        }

        if (results.length === 0) {
          results.push({
            status: "info",
            message: "Stale expense date change entries found in AutoLog but could not be parsed.",
          });
        } else {
          console.log(`  ✓ Parsed ${results.length} stale expense entries`);
        }
      }

    } // end expenseUnreconGaps

    // ── crmCopiedConfDelete ────────────────────────────────────────────────
    // Parse AutoLog entries where jobs were deleted from Confirmed via the
    // "copied to conf box DELETE" action. Then verify:
    //   1. Job is no longer present in Confirmed tab (by project code)
    //   2. Job status in Pipeline tab (% likelihood, copied-to-conf column)
    if (flagType === "crmCopiedConfDelete") {

      // Find AutoLog entries containing deletion records
      const deleteLogEntries = autoLogRows.filter(row => {
        const details = String(row[3] || "");
        return details.includes("Deleted Job:") && details.includes("[Confirmed]");
      });
      console.log(`  ✓ Found ${deleteLogEntries.length} delete log entries in window`);

      // Fall back to full AutoLog if nothing in window
      const deleteEntriesToUse = deleteLogEntries.length > 0 ? deleteLogEntries :
        allAutoLogRows.filter(row => {
          const details = String(row[3] || "");
          return details.includes("Deleted Job:") && details.includes("[Confirmed]");
        });
      if (deleteLogEntries.length === 0 && deleteEntriesToUse.length > 0) {
        console.log(`  ↩ Fell back to full AutoLog - found ${deleteEntriesToUse.length} entries`);
      }

      if (deleteEntriesToUse.length === 0) {
        results.push({
          status: "info",
          message: "No deletion entries found in AutoLog since flag was last cleared.",
        });
      } else {
        // Parse each deletion entry
        // Format: "[Confirmed] Deleted Job: Row N, CLIENT | JOB (ID: CRM-XXXX)"
        const deletedJobs = [];
        const deletePattern = /\[Confirmed\]\s*Deleted Job:\s*Row\s*(\d+),\s*([^|]+)\|\s*([^(\n]+)\(ID:\s*([^)]+)\)/gi;

        for (const entry of deleteEntriesToUse) {
          const details = splitAutoLogLogicalLines_(String(entry[3] || "")).join("\n");
          const timestamp = String(entry[0] || "");
          let match;
          while ((match = deletePattern.exec(details)) !== null) {
            const rowNum = match[1].trim();
            const clientName = match[2].trim();
            const jobName = match[3].trim();
            const projectCode = match[4].trim(); // e.g. "CRM-1576"
            // Deduplicate by project code
            if (!deletedJobs.find(j => j.projectCode === projectCode)) {
              deletedJobs.push({ rowNum, clientName, jobName, projectCode, logTimestamp: timestamp });
            }
          }
        }

        if (deletedJobs.length === 0) {
          results.push({
            status: "info",
            message: "Deletion entries found in AutoLog but could not be parsed. Check the AutoLog tab manually.",
          });
        } else {
          console.log(`  ✓ Parsed ${deletedJobs.length} deleted job(s): ${JSON.stringify(deletedJobs.map(j => j.projectCode))}`);

          // Read Confirmed tab (cols A:C = client, job, project code)
          const confirmedResp = await withRetry(() => sheets.spreadsheets.values.get({
            spreadsheetId: clientSheetIdClean,
            range: "Confirmed!A1:C5000",
          }));
          const confirmedRows = confirmedResp.data.values || [];

          // Read Pipeline tab (cols A:C for lookup, AN for % likelihood, DD for copied status)
          // DD = col 110 (0-indexed), AN = col 39 (0-indexed)
          const pipelineResp = await withRetry(() => sheets.spreadsheets.values.get({
            spreadsheetId: clientSheetIdClean,
            range: "Pipeline!A1:DD5000",
          }));
          const pipelineRows = pipelineResp.data.values || [];

          for (const job of deletedJobs) {
            const checks = [];
            const jobClientLower = job.clientName.toLowerCase();
            const projectCodeNorm = normalizeProjectCode_(job.projectCode);

            // ── Check 1: Confirmed tab ──────────────────────────────────
            // Search by project code (col C = index 2), fallback client+job (cols A+B)
            let confirmedRowIdx = -1;
            for (let ri = 1; ri < confirmedRows.length; ri++) {
              const r = confirmedRows[ri] || [];
              if (projectCodeNorm && normalizeProjectCode_(r[2]) === projectCodeNorm) { confirmedRowIdx = ri; break; }
            }
            // Fallback: client + job name
            if (confirmedRowIdx === -1) {
              for (let ri = 1; ri < confirmedRows.length; ri++) {
                const r = confirmedRows[ri] || [];
                const rc = String(r[0] || "").trim().toLowerCase();
                if (rc === jobClientLower && jobNamesMatch_(r[1], job.jobName)) { confirmedRowIdx = ri; break; }
              }
            }

            if (confirmedRowIdx === -1) {
              checks.push({ ok: true, message: `✓ Not found in Confirmed tab - job successfully removed` });
            } else {
              checks.push({ ok: false, message: `✗ Job still exists in Confirmed tab at row ${confirmedRowIdx + 1} - deletion may have failed` });
            }

            // ── Check 2: Pipeline tab ───────────────────────────────────
            // Search by project code (col C = index 2), fallback client+job
            let pipelineRowIdx = -1;
            for (let ri = 1; ri < pipelineRows.length; ri++) {
              const r = pipelineRows[ri] || [];
              if (projectCodeNorm && normalizeProjectCode_(r[2]) === projectCodeNorm) { pipelineRowIdx = ri; break; }
            }
            if (pipelineRowIdx === -1) {
              for (let ri = 1; ri < pipelineRows.length; ri++) {
                const r = pipelineRows[ri] || [];
                const rc = String(r[0] || "").trim().toLowerCase();
                if (rc === jobClientLower && jobNamesMatch_(r[1], job.jobName)) { pipelineRowIdx = ri; break; }
              }
            }

            if (pipelineRowIdx === -1) {
              checks.push({ ok: false, message: `⚠ Job not found in Pipeline tab - notable, as deleted Confirmed jobs are usually still in Pipeline` });
            } else {
              const pipeRow = pipelineRows[pipelineRowIdx];
              // AN = col 39 (0-indexed), DD = col 109 (0-indexed)
              // DD is col 110 in 1-indexed: D=4, D=4 → 4*26+4=108? Let me recalculate:
              // A=1...Z=26, AA=27...AZ=52, BA=53...DD=?
              // D=4, D=4: (4-1)*26 + 4 = 82? No: col letter to number:
              // DD: first D=4, second D=4 → (4)*26 + 4 = 108 (1-indexed) → index 107
              // AN: A=1, N=14 → 1*26+14 = 40 (1-indexed) → index 39
              const likelihood = String(pipeRow[39] || "").trim();   // AN
              const copiedStatus = String(pipeRow[107] || "").trim(); // DD
              checks.push({
                ok: true,
                message: `Job found in Pipeline tab at row ${pipelineRowIdx + 1}` +
                  ` - likelihood: ${likelihood || "(blank)"}` +
                  `, "Copied to conf?" = ${copiedStatus || "(blank)"}`,
              });
            }

            results.push({
              status: checks.every(c => c.ok) ? "ok" : "issue",
              jobName: job.jobName,
              clientName: job.clientName,
              projectCode: job.projectCode,
              confirmedRow: parseInt(job.rowNum, 10),
              logTimestamp: job.logTimestamp,
              checks,
              message: `${job.clientName} | ${job.jobName} (${job.projectCode}) - deleted from Confirmed row ${job.rowNum}`,
            });
          }
        }
      }

    } // end crmCopiedConfDelete

    const overallOk = results.every(r => r.status === "ok" || r.status === "info");
    console.log(`  ✅ Analysis complete: ${results.length} items, overall ${overallOk ? "OK" : "ISSUES FOUND"}`);
    const responsePayload = { success: true, flagType, results, overallOk };

    if (targetLine && acIdClean && clientName && !req.body.secret) {
      scheduleWaitUntil_(async () => {
        try {
          const memoryRows = await queryAlertMemoryTargeted(sheets, acIdClean, {
            clientName,
            alertType: flagType,
            status: "cached",
          });
          const matchRow = memoryRows.find(r =>
            r.clientName === clientName &&
            r.alertType === flagType &&
            r.status === "cached" &&
            String(r.alertSummary || "").trim() === String(targetLine).trim()
          );
          if (matchRow) {
            await updateAlertMemoryRow(sheets, acIdClean, matchRow.rowIndex, {
              ...matchRow,
              cachedOptionsJSON: JSON.stringify(responsePayload),
            });
          }
          if (!redisClient?.isOpen) await redisClient.connect();
          const rawPrecomputed = await redisClient.get(PRECOMPUTED_KEY);
          const precomputed = rawPrecomputed ? JSON.parse(rawPrecomputed) : null;
          if (precomputed && Array.isArray(precomputed.noActionAlerts)) {
            let updatedCache = false;
            precomputed.noActionAlerts = precomputed.noActionAlerts.map(na => {
              if (na.clientName === clientName && na.flagType === flagType && String(na.flagDetail || "").trim() === String(targetLine).trim()) {
                updatedCache = true;
                return { ...na, analysisResult: responsePayload };
              }
              return na;
            });
            if (updatedCache) {
              if (matchRow?.fingerprintHash && precomputed.noActionAnalysisResults) {
                precomputed.noActionAnalysisResults[`${clientName}___${matchRow.fingerprintHash}`] = responsePayload;
              }
              await writePrecomputedCache(precomputed);
            }
          }
        } catch (cacheUpdateErr) {
          console.warn(`  ⚠ Could not persist updated no-action analysis to cache: ${cacheUpdateErr.message}`);
        }
      }, 25);
    }

    return res.status(200).json(responsePayload);

  } catch (err) {
    console.error(`❌ Error analyzing non-actionable flag:`, err);
    return res.status(500).json({ success: false, error: `Analysis failed: ${err.message}` });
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

function hasPipelineCheckedFlag_(dataSnapshot) {
  if (!dataSnapshot) return false;
  try {
    const snap = typeof dataSnapshot === "string" ? JSON.parse(dataSnapshot) : dataSnapshot;
    return snap?._pipelineChecked === true;
  } catch (_) {
    return false;
  }
}

function withPipelineCheckedSnapshot_(dataSnapshot) {
  try {
    const snap = dataSnapshot ? (typeof dataSnapshot === "string" ? JSON.parse(dataSnapshot) : { ...dataSnapshot }) : {};
    if (snap && typeof snap === "object") {
      snap._pipelineChecked = true;
      return JSON.stringify(snap);
    }
  } catch (_) { }
  return JSON.stringify({ _pipelineChecked: true });
}

function isMissingItemAlertForPipelineCheck_(row) {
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

function hasPipelineOrEmptyMissingOptions_(parsedOptions) {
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
  const num = Number(val) || 0;
  return `£${num.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function findPipelineInvoiceInfoMatches_({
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

    let confidence = "Medium";
    let optExplanation = "";
    if (signalType === "Signal A") {
      confidence = dateMatch ? "High" : "Medium";
      optExplanation = isJobTotalMatch
        ? `Invoice amount (${formatGbpAmount_(invoiceAmtForMatch)}) matches total expected invoices on this pipeline job. Move or copy this job to confirmed jobs first if you want to place this invoice on it.`
        : `Invoice amount ${formatGbpAmount_(invoiceAmtForMatch)} matches expected invoice of ${formatGbpAmount_(targetSlot.amt)} on this pipeline job. Move or copy this job to confirmed jobs first if you want to place this invoice on it.`;
    } else if (signalType === "Signal B") {
      confidence = dateMatch ? "Medium" : "Low";
      optExplanation = `Client name matches this pipeline job, which has ${formatGbpAmount_(job.uninvoicedRevenue)} uninvoiced revenue. Move or copy this job to confirmed jobs first if you want to place this invoice on it.`;
    } else {
      confidence = "Low";
      optExplanation = `Invoice amount ${formatGbpAmount_(invoiceAmtForMatch)} matches expected invoice of ${formatGbpAmount_(targetSlot.amt)} on this pipeline job (under client "${job.client}"). Move or copy this job to confirmed jobs first if you want to place this invoice on it.`;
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

function findPipelineExpenseInfoMatches_({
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

// ============================================================================
// SWEEP & LOGGING HELPER FUNCTIONS
// ============================================================================

const SWEEP_SCHEDULE_TAB = "SweepSchedule";
const SWEEP_SCHEDULE_DEFAULTS = { actionable: 30, info: 60, proactive: 1440 };

async function ensureSweepScheduleTab(sheets, automationCommanderSheetId) {
  return;
}

// Returns { actionable: { rowIndex, frequencyMinutes, lastCheckedAt }, info: {...}, proactive: {...} }
// Missing categories (e.g. a row deleted by hand) fall back to defaults with
// no rowIndex - isCategoryDue_ below treats that as "always due" rather than
// throwing, and the caller can decide whether to also re-create the row.
async function readSweepSchedule_(sheets, automationCommanderSheetId) {
  const resp = await sheets.spreadsheets.values.get({
    spreadsheetId: automationCommanderSheetId,
    range: `${SWEEP_SCHEDULE_TAB}!A2:C10`,
  });
  const rows = resp.data.values || [];
  const schedule = {};
  rows.forEach((row, i) => {
    const category = String(row[0] || "").trim().toLowerCase();
    if (!category) return;
    schedule[category] = {
      rowIndex: i + 2,
      frequencyMinutes: parseInt(row[1], 10) || SWEEP_SCHEDULE_DEFAULTS[category] || 30,
      lastCheckedAt: row[2] || "",
    };
  });
  for (const category of Object.keys(SWEEP_SCHEDULE_DEFAULTS)) {
    if (!schedule[category]) {
      schedule[category] = { rowIndex: null, frequencyMinutes: SWEEP_SCHEDULE_DEFAULTS[category], lastCheckedAt: "" };
    }
  }
  return schedule;
}

// True if this category's configured interval has elapsed since it was last
// checked (or has never been checked at all). A missing/unparseable
// lastCheckedAt is treated as "always due" - safer than silently never
// running a category because of a malformed timestamp.
function isCategoryDue_(categoryEntry) {
  if (!categoryEntry.lastCheckedAt) return true;
  const last = new Date(categoryEntry.lastCheckedAt);
  if (isNaN(last.getTime())) return true;
  const elapsedMinutes = (Date.now() - last.getTime()) / 60000;
  return elapsedMinutes >= categoryEntry.frequencyMinutes;
}

// Updates lastCheckedAt for one category - creates the row if it doesn't
// exist yet (e.g. schedule tab was just created, or a row was deleted by
// hand), rather than silently failing to persist the timestamp.
async function markCategoryChecked_(sheets, automationCommanderSheetId, category, schedule) {
  const nowISO = new Date().toISOString();
  const entry = schedule[category];
  if (entry && entry.rowIndex) {
    await withRetry(() => sheets.spreadsheets.values.update({
      spreadsheetId: automationCommanderSheetId,
      range: `${SWEEP_SCHEDULE_TAB}!C${entry.rowIndex}`,
      valueInputOption: "RAW",
      requestBody: { values: [[nowISO]] },
    }));
  } else {
    await withRetry(() => sheets.spreadsheets.values.append({
      spreadsheetId: automationCommanderSheetId,
      range: `${SWEEP_SCHEDULE_TAB}!A:C`,
      valueInputOption: "RAW",
      requestBody: { values: [[category, (entry && entry.frequencyMinutes) || SWEEP_SCHEDULE_DEFAULTS[category] || 30, nowISO]] },
    }));
  }
}

export async function handleCheckOutgoingsCell(req, res, sheets) {
  const { clientSheetId, categoryName, expenseMonth, expenseDate, amount } = req.body;
  if (!clientSheetId || !categoryName) {
    return res.status(400).json({ success: false, error: "Missing clientSheetId or categoryName" });
  }

  try {
    const sheetIdClean = extractSheetIdFromUrl(clientSheetId) || clientSheetId;
    const directChk = await checkOutgoingsCellDirect({
      clientSheetId: sheetIdClean,
      clientName: req.body.clientName || "",
      categoryName,
      expenseMonth,
      expenseDate,
      amount,
    });
    if (directChk?.handled) {
      if (directChk.success === false) {
        return res.status(400).json({ success: false, error: directChk.error });
      }
      const { handled: _h, ...restChk } = directChk;
      return res.status(200).json(restChk);
    }

    const ym = parseYearMonth(expenseMonth || expenseDate);
    if (!ym) {
      return res.status(400).json({ success: false, error: `Could not parse expense month: "${expenseMonth || expenseDate}"` });
    }

    const resp = await sheets.spreadsheets.values.get({
      spreadsheetId: sheetIdClean,
      range: "Outgoings!A1:AX115",
      valueRenderOption: "UNFORMATTED_VALUE",
    });
    const rows = resp.data.values || [];
    if (rows.length === 0) return res.status(200).json({ success: false, error: "Outgoings tab is empty" });

    const headerRow = rows[0] || [];
    let targetColIndex = -1;
    for (let c = 0; c < headerRow.length; c++) {
      const headerVal = headerRow[c];
      if (headerVal === null || headerVal === undefined || headerVal === "") continue;
      let parsedYM = null;
      if (typeof headerVal === "number") {
        const d = new Date((headerVal - 25569) * 86400 * 1000);
        if (!isNaN(d.getTime())) {
          parsedYM = { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1 };
        }
      } else {
        parsedYM = parseYearMonth(headerVal);
      }
      if (parsedYM && parsedYM.year === ym.year && parsedYM.month === ym.month) {
        targetColIndex = c;
        break;
      }
    }

    if (targetColIndex === -1) {
      return res.status(200).json({ success: true, found: false, error: `Month column not found for ${ym.year}-${String(ym.month).padStart(2, "0")}` });
    }

    const categoryLower = categoryName.toLowerCase().trim();
    let targetRowIndex = -1;
    for (let r = 12; r <= Math.min(109, rows.length - 1); r++) {
      const rowVendorName = String(rows[r][0] || "").toLowerCase().trim();
      if (rowVendorName === categoryLower) {
        targetRowIndex = r;
        break;
      }
    }

    if (targetRowIndex === -1) {
      return res.status(200).json({ success: true, found: false, isNewVendor: true });
    }

    const sheetRow = targetRowIndex + 1;
    const sheetCol = targetColIndex + 1;
    const colLetter = (() => {
      let col = sheetCol;
      let letter = "";
      while (col > 0) {
        const r = (col - 1) % 26;
        letter = String.fromCharCode(65 + r) + letter;
        col = Math.floor((col - 1) / 26);
      }
      return letter;
    })();

    const cellA1 = `Outgoings!${colLetter}${sheetRow}`;
    const cellResp = await sheets.spreadsheets.get({
      spreadsheetId: sheetIdClean,
      ranges: [cellA1],
      fields: "sheets(data(rowData(values(userEnteredValue,note))))",
    });

    const cellData = cellResp.data.sheets?.[0]?.data?.[0]?.rowData?.[0]?.values?.[0];
    const existingValueRaw = cellData?.userEnteredValue?.numberValue
      ?? cellData?.userEnteredValue?.stringValue
      ?? 0;
    const existingNote = cellData?.note || "";
    const existingValue = parseFloat(existingValueRaw) || 0;

    const parseNoteParts = (note) => {
      if (!note) return { topNote: "", blocks: [] };
      const firstBlockIdx = note.indexOf("{App ID:");
      let topNote = "";
      let blockText = "";
      if (firstBlockIdx !== -1) {
        topNote = note.substring(0, firstBlockIdx).trim();
        blockText = note.substring(firstBlockIdx);
      } else if (note.includes("{") && note.includes("}")) {
        blockText = note;
      } else {
        topNote = note.trim();
      }

      const blocks = [];
      const blockRegex = /\{App ID:\s*([^}]+)\}\{Amt:\s*([^}]+)\}(?:\{Status:\s*([^}]*)\})?(?:\{Rec date:\s*([^}]*)\})?(?:\{Pay date:\s*([^}]*)\})?(?:\{Description:\s*([^}]*)\})?/g;
      let match;
      while ((match = blockRegex.exec(blockText)) !== null) {
        blocks.push({
          appId: match[1]?.trim() || "",
          amount: parseFloat(String(match[2] || "").replace(/[£$€,\s]/g, "")) || 0,
          status: match[3]?.trim() || "",
          recDate: match[4]?.trim() || "",
          payDate: match[5]?.trim() || "",
          description: match[6]?.trim() || "",
        });
      }
      return { topNote, blocks };
    };

    const { topNote, blocks } = parseNoteParts(existingNote);
    const placeholderBlocks = blocks.filter(b => isPlaceholderExpense(b.appId, b.description, b.status));
    const totalManual = placeholderBlocks.reduce((sum, b) => sum + (parseFloat(b.amount) || 0), 0);
    const expenseAmt = parseFloat(amount) || 0;
    const canUseUp = totalManual > 0 && expenseAmt <= totalManual + 0.001;

    const monthDateObj = new Date(ym.year, ym.month - 1, 1);
    const monthLabel = monthDateObj.toLocaleString("en-GB", { month: "short", year: "2-digit" });

    return res.status(200).json({
      success: true,
      found: true,
      sheetRow,
      colLetter,
      monthLabel,
      existingValue,
      topNote,
      allBlocks: blocks,
      placeholderBlocks,
      totalManual,
      canUseUp
    });
  } catch (err) {
    console.error("❌ check_outgoings_cell error:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
}