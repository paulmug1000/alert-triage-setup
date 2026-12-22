// Split module from triageEngine.js (triageSweepService.js)
import { createHash } from "crypto";
import { waitUntil } from "@vercel/functions";
import { extractSheetIdFromUrl, getSheetsClient, withRetry } from "./sheetsClient.js";
import {
  buildAlertFingerprint,
  buildAlertFingerprintLegacy,
  ensureAlertMemoryTab,
  readAlertMemory,
  readHandledAlertHashes,
  appendAlertMemoryRow,
  updateAlertMemoryRow,
  deleteAlertMemoryRows,
  compactAlertMemory,
  replaceHandledAlertHashesCache,
  getHandledFingerprintHashes_,
  findPreviousIgnoreReason,
  findSupersededIgnoredMemoryRows,
  normaliseArrayForFingerprint,
} from "./alertMemory.js";
import { loadIgnoredAccountingItemsForClient } from "./ignoredAccountingItemsService.js";
import { buildIgnoredItemsLookup, findIgnoredAccountingItemMatch } from "../utils/ignoredAccountingItemsHelpers.js";
import {
  checkRetainerInvoices_,
  checkCRMWipe_,
  checkCrmSyncBlocked_,
  checkCrmIllegalDataCorrections_,
  checkCrmOverrides_,
  checkRevenueMismatch_,
  checkDirectCostsMismatch_,
  checkPipelineConfirmedOverlap_,
  checkRetainerShrinkBlocked_,
  checkRetainerScheduleAnomalies_,
  checkSheetBridgeRetainerEdits_,
  checkDuplicateConfirmedJobs_,
  checkUninvoicedNewJobs_,
  checkUninvoicedRevenue_,
  checkDeletedInvoices_,
  checkJobStructureErrors_,
  checkDeletedExpenses_,
  checkUnreceivedExpenses_,
  checkAutoLogErrors_,
  checkAutoLogInfiniteLoops_,
  checkStaleUnreconGapExpenses_,
  checkRetroactiveOutgoingsChanges_,
  checkQuarantinedPLCategories_,
  checkPartPaidBalances_,
  checkSalaryForecastInActualMonth_,
  checkExternalSheetSyncErrors_,
  checkAccountingCrossCheckDrift_,
  checkUnallocatedCreditNotes_,
  checkUnlinkedCommissionPayees_,
  checkPayableCommissionsOnClientPayment_,
  checkStaleCashReconCarryovers_,
  checkUnconfiguredInitialTaxPlaceholders_,
  checkSubZeroCashDips_,
  checkTaxPotShortfalls_,
  checkPendingYeJournals_,
  checkFixedDepreciationActuals_,
  isAutoLogTimestampNewer_,
  parseAutoLogTimestampMs_,
  deduplicateProactiveJobAlerts_,
} from "./proactiveChecks.js";
import {
  checkAllGASLocks,
  setCRMMode,
  buildInvFromAppMetaMap,
  lookupInvFromAppMeta,
  matchInvoiceRowByNumberAndRule,
  normalizeAccountingInvoiceDbRow,
} from "./sharedHelpers.js";
import { redisClient } from "./redisClient.js";
import { logPrecomputeRun, logFlagSweepRun, logBuildOptionsRun } from "./systemLogs.js";
import { recordSweepRunTelemetry } from "./systemHealthWatchdog.js";
import {
  isPlaceholderInvoice,
  isPlaceholderExpense,
  isPipelineJobSuppressed,
  hasActiveCrmIntegration,
  resolveCanonicalOAuthHost,
  DEFAULT_STALE_PUSH_DAYS,
  parseStalePushDays,
  DEFAULT_POST_MONTH_END_ALERT_DAYS,
  parsePostMonthEndAlertDays,
  normalizeAlertNotesFromSnapshot,
  isCreditNoteAlert,
} from "../utils/helpers.js";
import { safeCompareSecret } from "./authService.js";
import { getCanonicalAcSheetId } from "./userPermissions.js";
import { toSerialOrNull, edateSerial } from "./utils/sheetPrimitives.js";
import { formatCellForDisplay } from "./utils/sheetValueUtils.js";
import { getSupabaseAdmin, isSupabaseControlPlaneActive } from "./supabaseClient.js";
import { loadClientCrmOverrides } from "./crmOverridesService.js";
import {
  normalizeOverrideProjectCode,
  resolveEffectiveCrmRuleList,
} from "../utils/crmSyncPermissions.js";
import { getGlobalExecutionControls } from "./globalExecutionControlsService.js";
import { loadTenantKeyInfo } from "./tenantKeyInfoService.js";
import { loadTenantConnectorConfig } from "./stage6SchemaStatus.js";
import { readRelationalSequenceLocksForClient } from "./automators/sequenceLockService.js";
import { resolveSupabaseSheetContext, isVirtualSupabaseSheetId } from "./masterEngineService.js";
import { ensureFreshMasterComparisons } from "./masterSyncEngine.js";
import { loadRelationalDiscrepancies } from "./relationalComparisonEngine.js";
import {
  preloadClientRelationalProactiveBundle,
  isInvoicePlaceholderActiveFromBundle,
  isExpensePlaceholderActiveFromBundle,
  runRelationalProactiveChecksForClient,
} from "./relationalProactiveService.js";
import {
  preloadClientRelationalJobsBundle,
  buildRelationalFormattedTabRowsFromBundle,
} from "./relationalJobsService.js";
import {
  setTriageRefreshStatus,
  PRECOMPUTED_KEY,
  buildInvCompSummary,
  classifyExpenseCategory,
  buildDirCompSummary,
  readAutoUpdatesClientRows_,
  getExcludedClientNamesSet,
  AUTOLOG_TYPE_PATTERNS,
  isValidFrequency,
  FLAG_NAMES,
  writePrecomputedCache,
  readRecentAutoLogEntries_,
  evaluateAutomationStatus_,
  isMissingItemAlertForPipelineCheck_,
  hasPipelineOrEmptyMissingOptions_,
  isMissingExpenseDiscrepancyAlert,
} from "./triageShared.js";
import { handleAnalyzeAlert } from "./triageAnalyzerService.js";
import { handleAnalyzeNoActionFlag, NO_ACTION_ANALYSIS_VERSION } from "./triageNoActionService.js";
import {
  ensureSweepScheduleTab,
  readSweepSchedule_,
  isCategoryDue_,
  markCategoryChecked_,
} from "./systemConfig.js";

export const PROACTIVE_REVIVAL_NUMERIC_TOLERANCE = 1.00;

const PROACTIVE_NUMERIC_REVIVAL_FIELDS = [
  { key: "revenue", label: "revenue" },
  { key: "totalInvoiced", label: "invoiced total" },
  { key: "directCosts", label: "direct cost budget" },
  { key: "totalExpenses", label: "recorded expenses" },
  { key: "uninvoicedAmount", label: "uninvoiced amount" },
  { key: "unreceivedAmount", label: "unreceived amount" },
  { key: "childExp", label: "child expenses" },
  { key: "expectedForRow", label: "expected total" },
];

function parseProactiveNumericVal_(val) {
  if (val === undefined || val === null) return NaN;
  const cleaned = String(val).replace(/[£$€,\s]/g, "").trim();
  if (!cleaned) return NaN;
  const num = Number(cleaned);
  return Number.isFinite(num) ? num : NaN;
}

function fmtProactiveGbp_(num) {
  const abs = Math.abs(num).toLocaleString("en-GB", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return num < 0 ? `-£${abs}` : `£${abs}`;
}

export function evaluateProactiveAcceptedSituationChange_(
  alert,
  oldSnap,
  { isLegacyMatch = false, tolerance = PROACTIVE_REVIVAL_NUMERIC_TOLERANCE } = {}
) {
  const safeAlert = alert && typeof alert === "object" ? alert : {};
  const safeOld = oldSnap && typeof oldSnap === "object" ? oldSnap : {};
  const changes = [];

  const hasFiguresInSnapshot = PROACTIVE_NUMERIC_REVIVAL_FIELDS.some(({ key }) => {
    const v = safeOld[key] ?? safeOld.metadata?.[key];
    return v !== undefined && v !== null && String(v).trim() !== "";
  });

  if (isLegacyMatch && !hasFiguresInSnapshot) {
    return {
      situationChanged: true,
      changes: ["Previous acknowledgement did not record saved figures"],
    };
  }

  for (const { key, label } of PROACTIVE_NUMERIC_REVIVAL_FIELDS) {
    const newRaw = safeAlert[key] ?? safeAlert.metadata?.[key];
    const oldRaw = safeOld[key] ?? safeOld.metadata?.[key];
    if (newRaw === undefined || newRaw === null || oldRaw === undefined || oldRaw === null) continue;
    const newTrim = String(newRaw).trim();
    const oldTrim = String(oldRaw).trim();
    if (!newTrim || !oldTrim) continue;

    const newNum = parseProactiveNumericVal_(newRaw);
    const oldNum = parseProactiveNumericVal_(oldRaw);
    if (Number.isFinite(newNum) && Number.isFinite(oldNum)) {
      if (Math.abs(newNum - oldNum) > tolerance) {
        changes.push(`${label} changed from ${fmtProactiveGbp_(oldNum)} to ${fmtProactiveGbp_(newNum)}`);
      }
    } else if (newTrim !== oldTrim) {
      changes.push(`${label} changed from ${oldTrim} to ${newTrim}`);
    }
  }

  const newDate = String(safeAlert.expectedByDate ?? safeAlert.metadata?.expectedByDate ?? "").trim();
  const oldDate = String(safeOld.expectedByDate ?? safeOld.metadata?.expectedByDate ?? "").trim();
  if (newDate && oldDate && newDate !== oldDate) {
    changes.push(`expected invoice date changed from ${oldDate} to ${newDate}`);
  }

  return {
    situationChanged: changes.length > 0,
    changes,
  };
}

function normOutgoingsMonthKey_(mStr) {
  const m = String(mStr || "").trim().match(/^([A-Za-z]{3})[\s\-]*(\d{2,4})$/);
  if (!m) return String(mStr || "").replace(/[^a-zA-Z0-9]/g, "").toLowerCase();
  return `${m[1].toLowerCase()}${m[2].slice(-2)}`;
}

export function extractStaleAlertSlotKey_(autoLogType, line) {
  const clean = String(line || "").trim();
  if (autoLogType === "invoiceStaleUnsentChanges") {
    const m = clean.match(/\[([^\]]+)\]\s*(?:Stale Invoice\s*[-–:]\s*)?Row\s*(\d+),\s*([^|]+)\|\s*(.+?),\s*Slot\s*(\d+)/i);
    if (m) {
      const tab = m[1].trim().toLowerCase();
      const rowNum = m[2].trim();
      const client = m[3].trim().toLowerCase();
      const job = m[4].trim().replace(/\s*\((?:project|retainer)\)\s*$/i, "").trim().toLowerCase();
      const slot = m[5].trim();
      return `${tab}|row:${rowNum}|${client}|${job}|slot:${slot}`;
    }
  } else if (autoLogType === "expenseUnreconGaps") {
    if (clean.includes("[Confirmed]")) {
      const m = clean.match(/\[Confirmed\]\s*(?:Stale Expense\s*[-–:]\s*)?Row\s*(\d+),\s*([^|]+)\|\s*(.+?),\s*Slot\s*(\d+)/i);
      if (m) {
        const rowNum = m[1].trim();
        const client = m[2].trim().toLowerCase();
        const job = m[3].trim().replace(/\s*\((?:project|retainer)\)\s*$/i, "").trim().toLowerCase();
        const slot = m[4].trim();
        return `confirmed|row:${rowNum}|${client}|${job}|slot:${slot}`;
      }
    }
    if (clean.includes("[Outgoings]")) {
      const m = clean.match(/\[Outgoings\]\s*(?:(?:([A-Za-z]{3}\s*\d{2,4})\s*[-–]\s*)?(.+?)(?:\s*\((?:Row\s*)?(\d+)\))?:\s*(?:£[0-9.,]+\s*[-–]\s*)?Updated stale placeholder date|(?:Stale Expense\s*[-–]\s*)?(?:Row\s*(\d+),\s*)?([^:]+):\s*Updated stale Placeholder\/Gap date)/i);
      if (m) {
        const normMonth = m[1] ? normOutgoingsMonthKey_(m[1]) : "";
        const contractor = (m[2] || m[5] || "").trim().toLowerCase();
        const rowNum = (m[3] || m[4] || "").trim();
        return `outgoings|${normMonth}|${contractor}|row:${rowNum}`;
      }
    }
  }
  return `raw|${clean}`;
}

export function calendarDaysElapsedUk_(fromMs, nowMs = Date.now()) {
  if (!Number.isFinite(fromMs) || !Number.isFinite(nowMs)) return Infinity;
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/London",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const toUtcDayMs = (ms) => {
    const parts = fmt.format(new Date(ms)).split("-");
    if (parts.length !== 3) return NaN;
    return Date.UTC(parseInt(parts[0], 10), parseInt(parts[1], 10) - 1, parseInt(parts[2], 10));
  };
  const fromDay = toUtcDayMs(fromMs);
  const nowDay = toUtcDayMs(nowMs);
  if (!Number.isFinite(fromDay) || !Number.isFinite(nowDay)) return Infinity;
  return Math.floor((nowDay - fromDay) / 86400000);
}

export function selectEligibleStaleAutoLogAlerts_({
  clientName,
  autoLogType,
  activeEntries = [],
  delayDays = DEFAULT_STALE_PUSH_DAYS,
  existingMemoryRows = [],
  nowMs = Date.now(),
} = {}) {
  const effectiveDelay = parseStalePushDays(delayDays, DEFAULT_STALE_PUSH_DAYS);
  const groups = new Map();
  for (const entry of activeEntries) {
    if (!entry || !entry.line) continue;
    const slotKey = extractStaleAlertSlotKey_(autoLogType, entry.line);
    if (!groups.has(slotKey)) groups.set(slotKey, []);
    const tsMs = entry.tsMs !== undefined ? entry.tsMs : parseAutoLogTimestampMs_(entry.ts);
    groups.get(slotKey).push({
      line: entry.line,
      ts: entry.ts || "",
      tsMs: Number.isFinite(tsMs) ? tsMs : null,
      orderIdx: groups.get(slotKey).length,
    });
  }

  const eligibleAlerts = [];
  for (const [slotKey, rawGroup] of groups.entries()) {
    const group = [...rawGroup].sort((a, b) => {
      if (a.tsMs !== null && b.tsMs !== null && a.tsMs !== b.tsMs) return a.tsMs - b.tsMs;
      return b.orderIdx - a.orderIdx; // AutoLog reads newest-first, so invert orderIdx when timestamps are equal/missing
    });
    const firstEntry = group[0];
    const latestEntry = group[group.length - 1];
    const slotFingerprint = createHash("sha256")
      .update(`${clientName}|${autoLogType}|slot|${slotKey}`)
      .digest("hex")
      .substring(0, 16);
    const legacyFingerprint = createHash("sha256")
      .update(`${clientName}|${autoLogType}|${latestEntry.line}`)
      .digest("hex")
      .substring(0, 16);
    const groupLegacyHashes = new Set(
      group.map((e) =>
        createHash("sha256").update(`${clientName}|${autoLogType}|${e.line}`).digest("hex").substring(0, 16)
      )
    );
    const matchedLegacyFingerprints = Array.from(groupLegacyHashes);

    const matchingRows = (existingMemoryRows || []).filter(
      (r) =>
        r &&
        r.clientName === clientName &&
        r.alertType === autoLogType &&
        (r.fingerprintHash === slotFingerprint || groupLegacyHashes.has(r.fingerprintHash))
    );
    const priorityOf = (s) =>
      s === "accepted" || s === "ignored" || s === "task"
        ? 3
        : s === "cached" || s === "pending_automation"
          ? 2
          : 1;
    matchingRows.sort((a, b) => priorityOf(b.status) - priorityOf(a.status));

    const handledRow = matchingRows.find((r) => r.status === "accepted" || r.status === "ignored");
    if (handledRow) {
      let oldSnap = {};
      try { oldSnap = JSON.parse(handledRow.dataSnapshot || "{}"); } catch { }
      const handledTsMs = parseAutoLogTimestampMs_(oldSnap.timestamp);
      const postAck = Number.isFinite(handledTsMs)
        ? group.filter((e) => e.tsMs !== null && e.tsMs > handledTsMs)
        : [];
      if (postAck.length === 0) {
        eligibleAlerts.push({
          clientName,
          alertType: autoLogType,
          summary: handledRow.alertSummary || latestEntry.line,
          timestamp: oldSnap.timestamp || latestEntry.ts,
          firstPushedAt: oldSnap.firstPushedAt || firstEntry.ts,
          pushCount: group.length,
          _fingerprint: slotFingerprint,
          _legacyFingerprint: legacyFingerprint,
          _matchedLegacyFingerprints: matchedLegacyFingerprints,
        });
        continue;
      }
      const postAckFirstMs = postAck[0].tsMs;
      if (effectiveDelay > 0 && Number.isFinite(postAckFirstMs) && calendarDaysElapsedUk_(postAckFirstMs, nowMs) < effectiveDelay) {
        eligibleAlerts.push({
          clientName,
          alertType: autoLogType,
          summary: handledRow.alertSummary || latestEntry.line,
          timestamp: oldSnap.timestamp || latestEntry.ts,
          firstPushedAt: oldSnap.firstPushedAt || firstEntry.ts,
          pushCount: group.length,
          _fingerprint: slotFingerprint,
          _legacyFingerprint: legacyFingerprint,
          _matchedLegacyFingerprints: matchedLegacyFingerprints,
        });
        continue;
      }
      eligibleAlerts.push({
        clientName,
        alertType: autoLogType,
        summary: latestEntry.line,
        timestamp: latestEntry.ts,
        firstPushedAt: oldSnap.firstPushedAt || firstEntry.ts,
        pushCount: group.length,
        _fingerprint: slotFingerprint,
        _legacyFingerprint: legacyFingerprint,
        _matchedLegacyFingerprints: matchedLegacyFingerprints,
      });
      continue;
    }

    const activeRow = matchingRows.find(
      (r) => r.status === "cached" || r.status === "task" || r.status === "pending_automation"
    );
    let activeSnap = {};
    if (activeRow) {
      try { activeSnap = JSON.parse(activeRow.dataSnapshot || "{}"); } catch { }
    }
    const existingActiveFirstPushedAt = activeSnap.firstPushedAt || activeSnap.timestamp || null;
    const existingActiveMs = existingActiveFirstPushedAt ? parseAutoLogTimestampMs_(existingActiveFirstPushedAt) : null;
    const firstEntryMs = Number.isFinite(firstEntry.tsMs) ? firstEntry.tsMs : null;
    const earliestPushMs =
      firstEntryMs !== null && Number.isFinite(existingActiveMs)
        ? Math.min(firstEntryMs, existingActiveMs)
        : (firstEntryMs ?? (Number.isFinite(existingActiveMs) ? existingActiveMs : null));

    if (effectiveDelay > 0 && earliestPushMs !== null && calendarDaysElapsedUk_(earliestPushMs, nowMs) < effectiveDelay) {
      continue;
    }

    eligibleAlerts.push({
      clientName,
      alertType: autoLogType,
      summary: latestEntry.line,
      timestamp: latestEntry.ts,
      firstPushedAt: existingActiveFirstPushedAt || firstEntry.ts,
      pushCount: group.length,
      _fingerprint: slotFingerprint,
      _legacyFingerprint: legacyFingerprint,
      _matchedLegacyFingerprints: matchedLegacyFingerprints,
    });
  }

  return eligibleAlerts;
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

function resolveValidatedInternalTriageUrl_(baseUrl) {
  const { host: fallbackHost, proto: fallbackProto } = resolveCanonicalOAuthHost(null);
  const candidateBase = (baseUrl && typeof baseUrl === "string" && baseUrl.trim())
    ? (baseUrl.trim().startsWith("http") ? baseUrl.trim() : `https://${baseUrl.trim()}`)
    : `${fallbackProto}://${fallbackHost}`;
  const parsedUrl = new URL(`${candidateBase.replace(/\/+$/, "")}/api/triage`);
  if (!isAllowedInternalChainHost_(parsedUrl.hostname)) {
    throw new Error(`Blocked untrusted triage chain target host: ${parsedUrl.hostname}`);
  }
  return parsedUrl.toString();
}

async function postInternalTriageStep_(triageUrl, headers, payloadObj) {
  const body = JSON.stringify(payloadObj);
  let resp = await fetch(triageUrl, {
    method: "POST",
    headers,
    body,
    redirect: "manual",
  });
  if (resp.status >= 300 && resp.status < 400) {
    const loc = resp.headers.get("location") || "";
    if (!loc) {
      throw new Error(`Blocked empty redirect from internal triage endpoint (HTTP ${resp.status})`);
    }
    const redirUrl = new URL(loc, triageUrl);
    if (!isAllowedInternalChainHost_(redirUrl.hostname)) {
      throw new Error(`Blocked untrusted triage redirect host: ${redirUrl.hostname}`);
    }
    resp = await fetch(redirUrl.toString(), {
      method: "POST",
      headers,
      body,
      redirect: "manual",
    });
  }
  return resp;
}

/**
 * Dispatches an asynchronous HTTP step in the triage continuation chain.
 * Uses Vercel Pro's waitUntil() so the parent lambda can terminate immediately
 * while guaranteeing the next container is triggered.
 */
export function dispatchAsyncChainStep(baseUrl, payload, bypassToken = "") {
  const url = resolveValidatedInternalTriageUrl_(baseUrl);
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

export function resolveSweepChunkSize({ forceProactive = false, forceAll = false } = {}) {
  return (forceProactive || forceAll) ? 5 : 6;
}

const FLAG_SWEEP_PROGRESS_KEY_PREFIX = "pulse:flag_sweep_run_progress:";
const FLAG_SWEEP_PROGRESS_TTL_SECS = 600;

function getSweepProgressRedisKey_(acId) {
  return `${FLAG_SWEEP_PROGRESS_KEY_PREFIX}${String(acId || "default").trim() || "default"}`;
}

async function readSweepRunProgress_(acId) {
  try {
    if (!redisClient) return null;
    if (!redisClient.isOpen) await redisClient.connect().catch(() => { });
    if (!redisClient.isOpen) return null;
    const raw = await redisClient.get(getSweepProgressRedisKey_(acId));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch (err) {
    console.warn("⚠️ Could not read sweep run progress from Redis:", err?.message || err);
    return null;
  }
}

async function writeSweepRunProgress_(acId, payload) {
  try {
    if (!redisClient) return;
    if (!redisClient.isOpen) await redisClient.connect().catch(() => { });
    if (!redisClient.isOpen) return;
    await redisClient.set(
      getSweepProgressRedisKey_(acId),
      JSON.stringify({ ...payload, updatedAt: Date.now() }),
      { EX: FLAG_SWEEP_PROGRESS_TTL_SECS }
    );
  } catch (err) {
    console.warn("⚠️ Could not persist sweep run progress to Redis:", err?.message || err);
  }
}

async function clearSweepRunProgress_(acId) {
  try {
    if (!redisClient) return;
    if (!redisClient.isOpen) await redisClient.connect().catch(() => { });
    if (!redisClient.isOpen) return;
    await redisClient.del(getSweepProgressRedisKey_(acId));
  } catch (err) {
    console.warn("⚠️ Could not clear sweep run progress in Redis:", err?.message || err);
  }
}

/**
 * Resolves cumulative prior-batch sweep counters for continuation chunks (`startIdx > 0`),
 * preserving explicit caller counters (e.g. partial failures), recovering omitted counters from
 * Redis run progress, or falling back to counting prior non-setup live clients.
 */
export function resolveSweepPriorProgress_({
  reqBody = {},
  startIdx = 0,
  clientRows = [],
  cachedProgress = null,
  nowMs = Date.now(),
} = {}) {
  const idx = Math.max(0, Number(startIdx) || 0);
  const hasExplicitChecked =
    reqBody?.priorClientsChecked !== undefined &&
    reqBody?.priorClientsChecked !== null &&
    reqBody?.priorClientsChecked !== "";
  const hasExplicitErrors =
    reqBody?.priorErrors !== undefined &&
    reqBody?.priorErrors !== null &&
    reqBody?.priorErrors !== "";
  const hasExplicitErrorDetails = Array.isArray(reqBody?.priorErrorDetails);

  if (idx === 0) {
    return { priorClientsChecked: 0, priorErrors: 0, priorErrorDetails: [], source: "start" };
  }

  if (hasExplicitChecked) {
    return {
      priorClientsChecked: Math.max(0, Number(reqBody.priorClientsChecked) || 0),
      priorErrors: hasExplicitErrors ? Math.max(0, Number(reqBody.priorErrors) || 0) : 0,
      priorErrorDetails: hasExplicitErrorDetails ? [...reqBody.priorErrorDetails].slice(0, 15) : [],
      source: "explicit",
    };
  }

  if (
    cachedProgress &&
    typeof cachedProgress === "object" &&
    Number.isFinite(Number(cachedProgress.updatedAt)) &&
    nowMs - Number(cachedProgress.updatedAt) <= FLAG_SWEEP_PROGRESS_TTL_SECS * 1000 &&
    Number(cachedProgress.nextIdx) === idx
  ) {
    return {
      priorClientsChecked: Math.max(0, Number(cachedProgress.clientsChecked) || 0),
      priorErrors: hasExplicitErrors
        ? Math.max(0, Number(reqBody.priorErrors) || 0)
        : Math.max(0, Number(cachedProgress.errors) || 0),
      priorErrorDetails: hasExplicitErrorDetails
        ? [...reqBody.priorErrorDetails].slice(0, 15)
        : (Array.isArray(cachedProgress.errorDetails) ? [...cachedProgress.errorDetails].slice(0, 15) : []),
      source: "redis",
    };
  }

  const inferredPriorLive = Array.isArray(clientRows)
    ? clientRows.slice(0, idx).filter((c) => c && !c.setupMode).length
    : 0;
  return {
    priorClientsChecked: inferredPriorLive,
    priorErrors: hasExplicitErrors ? Math.max(0, Number(reqBody.priorErrors) || 0) : 0,
    priorErrorDetails: hasExplicitErrorDetails ? [...reqBody.priorErrorDetails].slice(0, 15) : [],
    source: "inferred_slice",
  };
}

export function resolveInLambdaSweepLimits(env = process.env) {
  const lambdaMemMb = Number(env?.AWS_LAMBDA_FUNCTION_MEMORY_SIZE) || 1024;
  const maxRssMb = Math.max(700, Math.floor(lambdaMemMb * 0.75));
  return {
    sweepBudgetMs: 140000,
    buildHandoffBudgetMs: 160000,
    fallbackInProcessMaxMs: 240000,
    maxRssBytes: maxRssMb * 1024 * 1024,
    maxRssMb,
  };
}

export async function runBackgroundTriageRefresh({
  baseUrl,
  cronSecret,
  automationCommanderSheetId,
  forceProactive = false,
  forceAll = false,
  bypassToken = "",
  chain = true,
  sheets = null,
  runFirstBatchInProcess = false,
}) {
  const execControls = await getGlobalExecutionControls({ bypassCache: true });
  if (!execControls.alertSweepsEnabled) {
    console.log("runBackgroundTriageRefresh: Skipping alert sweep pipeline because global Alert sweeps toggle is off.");
    return {
      success: false,
      skipped: true,
      pausedByGlobalControl: true,
      error: "Alert sweeps are currently paused globally.",
    };
  }

  const startTime = Date.now();
  const effectiveBypass = String(
    bypassToken || process.env.VERCEL_BYPASS_TOKEN || process.env.VERCEL_AUTOMATION_BYPASS_SECRET || ""
  ).trim();
  const internalHeaders = {
    "Content-Type": "application/json",
    ...(effectiveBypass ? { "x-vercel-protection-bypass": effectiveBypass } : {}),
  };
  const sweepChunkSize = resolveSweepChunkSize({ forceProactive, forceAll });

  if (chain) {
    console.log(`\n🔗 [Background Refresh] Launching daisy-chained triage pipeline (baseUrl: ${baseUrl}, forceProactive: ${forceProactive}, forceAll: ${forceAll}, chunkSize: ${sweepChunkSize}, inProcessFirst: ${Boolean(runFirstBatchInProcess)})...`);
    await setTriageRefreshStatus({
      status: "running",
      step: "sweep",
      progress: "Starting daisy-chained scan (batch 1)...",
      startedAt: startTime,
      updatedAt: Date.now(),
    });

    const firstBatchPayload = {
      action: "run_flag_sweep",
      secret: cronSecret,
      automationCommanderSheetId,
      startIdx: 0,
      chunkSize: sweepChunkSize,
      forceProactive,
      forceAll,
      baseUrl,
      chain: true,
      bypassToken: effectiveBypass,
    };

    if (runFirstBatchInProcess) {
      const effectiveSheets = sheets || await getSheetsClient();
      const firstRes = await invokeInProcessHandler_(handleRunFlagSweep, effectiveSheets, {
        ...firstBatchPayload,
        _lambdaStartMs: startTime,
      });
      if (!firstRes.data?.success) {
        const msg = firstRes.data?.error || "Sweep batch 1 failed";
        await setTriageRefreshStatus({
          status: "error",
          error: msg,
          completedAt: Date.now(),
          updatedAt: Date.now(),
        }, 300).catch(() => { });
        return { success: false, chained: true, error: msg };
      }
      return { success: true, chained: true, inProcess: true, startedAt: startTime };
    }

    const stepPromise = dispatchAsyncChainStep(baseUrl, firstBatchPayload, effectiveBypass);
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

  const validatedTriageUrl = resolveValidatedInternalTriageUrl_(baseUrl);

  console.log(`\n🔄 [Background Refresh] Starting synchronous triage pipeline (baseUrl: ${validatedTriageUrl}, forceProactive: ${forceProactive}, forceAll: ${forceAll})...`);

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
      let priorClientsChecked = 0;
      let priorErrors = 0;
      let priorErrorDetails = [];
      while (sweepHasMore) {
        if (Date.now() - startTime > SWEEP_TIME_BUDGET_MS) {
          console.log(`  ⏳ [Background Refresh] Sweep time budget reached (${Math.round((Date.now() - startTime) / 1000)}s). Yielding sweep to proceed to build & store precomputed.`);
          break;
        }

        const batchNum = Math.floor(sweepIdx / sweepChunkSize) + 1;
        await setTriageRefreshStatus({
          status: "running",
          step: "sweep",
          progress: `Scanning clients (batch ${batchNum})...`,
          startedAt: startTime,
          updatedAt: Date.now(),
        });

        console.log(`  [Background Refresh] Sweep batch ${batchNum} from index ${sweepIdx}...`);
        const sweepResp = await postInternalTriageStep_(validatedTriageUrl, internalHeaders, {
          action: "run_flag_sweep",
          secret: cronSecret,
          automationCommanderSheetId,
          startIdx: sweepIdx,
          chunkSize: sweepChunkSize,
          forceProactive,
          forceAll,
          priorClientsChecked,
          priorErrors,
          priorErrorDetails: priorErrorDetails.slice(0, 15),
        });
        const sweepData = await sweepResp.json();
        if (!sweepResp.ok || !sweepData.success) {
          throw new Error(sweepData.error || `Sweep failed on batch ${batchNum}`);
        }
        priorClientsChecked += Number(sweepData.clientsChecked) || 0;
        priorErrors += Number(sweepData.errors) || 0;
        if (Array.isArray(sweepData.errorDetails) && sweepData.errorDetails.length > 0) {
          priorErrorDetails = sweepData.errorDetails.slice(0, 15);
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
        const buildResp = await postInternalTriageStep_(validatedTriageUrl, internalHeaders, {
          action: "build_cached_alert_options",
          baseUrl,
          secret: cronSecret,
          automationCommanderSheetId,
          isContinuation: buildCount > 1,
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

    const storeResp = await postInternalTriageStep_(validatedTriageUrl, internalHeaders, {
      action: "store_precomputed",
      secret: cronSecret,
      automationCommanderSheetId,
      noActionAnalysisResults: existingNoActionAnalysis,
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

function buildDiscrepancyEntityMeta_(dRow = {}, clientId = null) {
  return {
    clientId: dRow?.client_id || clientId || null,
    domain: String(dRow?.domain || ""),
    entityType: dRow?.entity_type || null,
    entityKey: String(dRow?.entity_key || ""),
    jobId: dRow?.job_id || null,
    jobInvoiceId: dRow?.job_invoice_id || null,
    jobExpenseId: dRow?.job_expense_id || null,
    outgoingItemId: dRow?.outgoing_item_id || null,
    contractorEntryId: dRow?.contractor_entry_id || null,
    retainerPeriodId: dRow?.retainer_period_id || null,
    crmDealId: dRow?.crm_deal_id || null,
    accountingId: dRow?.accounting_id || null,
    periodYm: dRow?.period_ym || null,
  };
}

export async function readInvCompAlerts(sheets, spreadsheetId, cachedData = null, cachedInvFromApp = null, cachedInvFormatRule = "", cachedTrackerStart = undefined) {
  try {
    console.log(`\n📖 Reading InvComp alerts from ${spreadsheetId}...`);
    const sbCtx = await resolveSupabaseSheetContext({ spreadsheetId }).catch(() => null);
    if (!cachedData && sbCtx?.clientId && sbCtx.masterMode === "supabase" && sbCtx.comparisonExecMode === "relational") {
      try {
        await ensureFreshMasterComparisons(sheets, { spreadsheetId, clientName: sbCtx.clientName });
        const supabase = getSupabaseAdmin();
        if (supabase) {
          const [invDisc, cfgData, tki, ignoredInvRows, dbInvRes] = await Promise.all([
            loadRelationalDiscrepancies(sbCtx, { domain: "inv", side: "app_vs_pulse", onlyFlagged: true }),
            loadTenantConnectorConfig(sbCtx, { supabase }).catch(() => null),
            loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null),
            loadIgnoredAccountingItemsForClient(sbCtx.clientId, { itemType: "invoice", supabase }).catch(() => []),
            !Array.isArray(cachedInvFromApp)
              ? (async () => {
                const rows = [];
                const PAGE_SIZE = 1000;
                for (let from = 0; ; from += PAGE_SIZE) {
                  const { data, error } = await supabase
                    .from("accounting_invoices")
                    .select("id, invoice_number, invoice_type, currency_code, currency_rate, recharged_amount, line_items, raw_row")
                    .eq("client_id", sbCtx.clientId)
                    .eq("record_kind", "invoice")
                    .order("sort_order", { ascending: true, nullsFirst: false })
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
          const invFormatRuleRel = String(cachedInvFormatRule || cfgData?.inv_app_list_meta?.headerRows?.[0]?.[5] || "").trim();
          const trackerStartRawRel = cachedTrackerStart !== undefined
            ? cachedTrackerStart
            : (tki?.fy_start_date ?? "");
          const trackerStartSerRel = toSerialOrNull(trackerStartRawRel);
          const preStartCut = trackerStartSerRel !== null ? edateSerial(trackerStartSerRel, -3) : null;
          const flagCols = cfgData?.inv_comp_controls?.headerRows?.[4]?.slice(18, 25) || [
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

          const invDiscCfg = tki?.automation_config?.invoices?.discrepancies || {};
          const isInvRuleIgnore = (k) => String(invDiscCfg[k] || "").trim().toLowerCase() === "ignore";
          const ignoredInvLookup = buildIgnoredItemsLookup(ignoredInvRows, "invoice", invFormatRuleRel);
          const relAlerts = [];
          for (const dRow of invDisc?.rows || []) {
            const f = dRow.discrepancy_flags || {};
            const effMissing = Boolean(f.missing) && !isInvRuleIgnore("missingInvoice");
            const effClient = Boolean(f.clientMismatch) && !isInvRuleIgnore("clientMismatch");
            const effAmount = Boolean(f.amountMismatch) && !isInvRuleIgnore("invAmtMismatch");
            const effSentDate = Boolean(f.sentDateMismatch) && !isInvRuleIgnore("sentDateMismatch");
            const effPayDate = Boolean(f.payDateMismatch) && !isInvRuleIgnore("fullyPaidMismatch");
            const effStatus = Boolean(f.statusMismatch) && !isInvRuleIgnore("statusMismatch");
            if (!effMissing && !effClient && !effAmount && !effSentDate && !effPayDate && !effStatus) {
              continue;
            }
            const app = dRow.app_snapshot || {};
            const p = dRow.pulse_snapshot || {};
            if (effMissing && !effClient && !effAmount && !effSentDate && !effPayDate && !effStatus) {
              const matchedDbForIgn = dRow.accounting_id ? dbInvById.get(dRow.accounting_id) : null;
              if (
                findIgnoredAccountingItemMatch(
                  ignoredInvLookup,
                  {
                    id: dRow.accounting_id,
                    invoiceNo: app.invNo || dRow.entity_key,
                    externalId: matchedDbForIgn?.external_id || "",
                  },
                  invFormatRuleRel
                )
              ) {
                continue;
              }
            }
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
              effMissing ? "1" : "", effClient ? "1" : "", effAmount ? "1" : "",
              effSentDate ? "1" : "", f.duplicateInvNo ? "1" : "", effPayDate ? "1" : "", effStatus ? "1" : "",
            ];
            const alert = {
              type: "invoice",
              sheetName: "InvComp",
              rowNumber: row0 + 1,
              data: { accounting, confirmed, flags },
              flagColumns: flagCols,
              entityMeta: buildDiscrepancyEntityMeta_(dRow, sbCtx.clientId),
              ...(app.isCreditNote ? { isCreditNote: true } : {}),
              ...(app.invoiceType ? { invoiceType: app.invoiceType } : {}),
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
                  isCreditNote: Boolean(detail?.isCreditNote),
                  invoiceType: detail?.invoiceType || "",
                  allocatedInvoiceNumbers: Array.isArray(detail?.allocatedInvoiceNumbers) ? detail.allocatedInvoiceNumbers : [],
                  hasCashRefund: Boolean(detail?.hasCashRefund),
                  remainingCredit: Number(detail?.remainingCredit) || 0,
                };
              }
            }
            alert.summary.rechargedAmount = invMeta?.rechargedAmountGbp || 0;
            alert.summary.lineItems = invMeta?.lineItems || [];
            alert.detectedRechargedAmount = invMeta?.rechargedAmountGbp || 0;
            alert.invoiceLineItems = invMeta?.lineItems || [];
            if (invMeta?.isCreditNote || app.isCreditNote) {
              alert.isCreditNote = true;
              alert.summary.isCreditNote = true;
            }
            if (invMeta?.invoiceType || app.invoiceType) {
              const effectiveInvType = invMeta?.invoiceType || app.invoiceType || "";
              alert.invoiceType = effectiveInvType;
              alert.summary.invoiceType = effectiveInvType;
            }
            if (Array.isArray(invMeta?.allocatedInvoiceNumbers) && invMeta.allocatedInvoiceNumbers.length > 0) {
              alert.allocatedInvoiceNumbers = invMeta.allocatedInvoiceNumbers;
              alert.summary.allocatedInvoiceNumbers = invMeta.allocatedInvoiceNumbers;
            }
            if (invMeta?.hasCashRefund) {
              alert.hasCashRefund = true;
              alert.summary.hasCashRefund = true;
            }
            if (invMeta?.remainingCredit) {
              alert.remainingCredit = invMeta.remainingCredit;
              alert.summary.remainingCredit = invMeta.remainingCredit;
            }
            const tkiAccTool = String(tki?.accounting_tool ?? "").trim();
            if (tkiAccTool && tkiAccTool.toLowerCase() !== "none") {
              alert.accountingTool = tkiAccTool;
            }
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
          if (invMeta.isCreditNote) {
            alert.isCreditNote = true;
            alert.summary.isCreditNote = true;
          }
          if (invMeta.invoiceType) {
            alert.invoiceType = invMeta.invoiceType;
            alert.summary.invoiceType = invMeta.invoiceType;
          }
          if (Array.isArray(invMeta.allocatedInvoiceNumbers) && invMeta.allocatedInvoiceNumbers.length > 0) {
            alert.allocatedInvoiceNumbers = invMeta.allocatedInvoiceNumbers;
            alert.summary.allocatedInvoiceNumbers = invMeta.allocatedInvoiceNumbers;
          }
          if (invMeta.hasCashRefund) {
            alert.hasCashRefund = true;
            alert.summary.hasCashRefund = true;
          }
          if (invMeta.remainingCredit) {
            alert.remainingCredit = invMeta.remainingCredit;
            alert.summary.remainingCredit = invMeta.remainingCredit;
          }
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
        await ensureFreshMasterComparisons(sheets, { spreadsheetId, clientName: sbCtx.clientName });
        const supabase = getSupabaseAdmin();
        if (supabase) {
          const [dirDisc, cfgData, tki, ignoredDcRows] = await Promise.all([
            loadRelationalDiscrepancies(sbCtx, { domain: "dir", side: "app_vs_pulse", onlyFlagged: true }),
            loadTenantConnectorConfig(sbCtx, { supabase }).catch(() => null),
            loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null),
            loadIgnoredAccountingItemsForClient(sbCtx.clientId, { itemType: "direct_cost", supabase }).catch(() => []),
          ]);
          let cfgRel = categoryConfig;
          if (!cfgRel) {
            const revFocus = String(tki?.revenue_or_income_mode || "Revenue").trim();
            const rawDcMode = String(tki?.direct_costs_mode || "Contractors").trim();
            cfgRel = {
              directCostsMode: revFocus.toLowerCase() === "income" ? "Pass-through" : (rawDcMode === "Pass-through" ? "Pass-through" : "Contractors"),
              contractorsList: (Array.isArray(tki?.contractor_categories) ? tki.contractor_categories : []).map((v) => String(v || "").trim()).filter(Boolean),
              passThroughList: (Array.isArray(tki?.passthrough_categories) ? tki.passthrough_categories : []).map((v) => String(v || "").trim()).filter(Boolean),
              trackerStartRaw: tki?.fy_start_date ?? "",
            };
          } else if (cfgRel.trackerStartRaw === undefined) {
            cfgRel = { ...cfgRel, trackerStartRaw: tki?.fy_start_date ?? "" };
          }
          const dirTrackerStartSerial = toSerialOrNull(cfgRel?.trackerStartRaw);
          const dirPassThroughCutoff = dirTrackerStartSerial !== null ? edateSerial(dirTrackerStartSerial, -3) : null;
          const flagCols = cfgData?.dir_comp_controls?.headerRows?.[4]?.slice(40, 48) || [
            "Missing cost?", "Duplicate app ID?", "Description mismatch?", "Net mismatch?",
            "VAT mismatch?", "Rec date mismatch?", "Pay date mismatch?", "Status mismatch?",
          ];

          const expDiscCfg = tki?.automation_config?.expenses?.discrepancies || {};
          const isExpRuleIgnore = (k) => String(expDiscCfg[k] || "").trim().toLowerCase() === "ignore";
          const ignoredDcLookup = buildIgnoredItemsLookup(ignoredDcRows, "direct_cost");
          const relAlerts = [];
          for (const dRow of dirDisc?.rows || []) {
            const f = dRow.discrepancy_flags || {};
            const effMissing = Boolean(f.missing) && !isExpRuleIgnore("missingCost");
            const effDesc = Boolean(f.descMismatch) && !isExpRuleIgnore("descrMismatch");
            const effNet = Boolean(f.netMismatch) && !isExpRuleIgnore("amountMismatch");
            const effVat = Boolean(f.vatMismatch) && !isExpRuleIgnore("vatMismatch");
            const effRec = Boolean(f.recDateMismatch) && !isExpRuleIgnore("recDateMismatch");
            const effPay = Boolean(f.payDateMismatch) && !isExpRuleIgnore("payDateMismatch");
            const effStatus = Boolean(f.statusMismatch) && !isExpRuleIgnore("statusMismatch");
            if (!effMissing && !effDesc && !effNet && !effVat && !effRec && !effPay && !effStatus) {
              continue;
            }
            const app = dRow.app_snapshot || {};
            const p = dRow.pulse_snapshot || {};
            if (effMissing && !effDesc && !effNet && !effVat && !effRec && !effPay && !effStatus) {
              if (
                findIgnoredAccountingItemMatch(ignoredDcLookup, {
                  id: dRow.accounting_id,
                  externalId: app.txId || dRow.entity_key,
                })
              ) {
                continue;
              }
            }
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
              effMissing ? "1" : "", f.duplicateAppId ? "1" : "", effDesc ? "1" : "", effNet ? "1" : "",
              effVat ? "1" : "", effRec ? "1" : "", effPay ? "1" : "", effStatus ? "1" : "",
            ];
            const sourceType = String(app.sourceType || "").trim();
            const alert = {
              type: "expense",
              flagType,
              alertType: flagType,
              expenseCategoryType,
              directCostsMode: cfgRel?.directCostsMode || "Contractors",
              ...(sourceType ? { sourceType } : {}),
              sheetName: "DirComp",
              rowNumber: 7 + (Number(dRow.row_index) || 0),
              data: { accounting, confirmed, flags },
              flagColumns: flagCols,
              entityMeta: buildDiscrepancyEntityMeta_(dRow, sbCtx.clientId),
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
        await ensureFreshMasterComparisons(sheets, { spreadsheetId: masterSheetId || spreadsheetId, clientName: sbCtx.clientName });
        const supabase = getSupabaseAdmin();
        if (supabase) {
          const [tki, liveLocks] = await Promise.all([
            loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null),
            readRelationalSequenceLocksForClient(sbCtx, { supabase }),
          ]);
          const crmToolVal = String(tki?.crm_tool || "").trim();
          const crmModeVal = String(tki?.crm_drives || "").trim();
          if (!hasActiveCrmIntegration(crmToolVal)) return [];
          if (mode === "Confirmed" && crmModeVal.toLowerCase() !== "pipeandconf" && crmModeVal.toLowerCase() !== "confirmed") {
            return [];
          }
          if (liveLocks.crm?.locked) return null;

          const SETTING_ROWS = [
            "missing_job",
            "client_mismatch",
            "job_name_mismatch",
            "revenue_mismatch",
            "direct_costs_mismatch",
            "start_date_mismatch",
            "end_date_mismatch",
            "likelihood_mismatch",
            "product_line_mismatch",
            "lead_source_mismatch",
            "project_retainer_mismatch",
            "date_added_mismatch",
          ];
          const SETTING_REGEXES = [
            /missing\s*job/i,
            /client/i,
            /job\s*name/i,
            /revenue/i,
            /(?:direct|external)\s*cost/i,
            /start\s*date/i,
            /end\s*date/i,
            /likel/i,
            /product\s*line/i,
            /lead\s*source/i,
            /project\s*\/?\s*retainer/i,
            /date\s*added/i,
          ];
          const parseRuleList = (bucketKey, ruleList) => {
            const s = {};
            const arr = resolveEffectiveCrmRuleList(bucketKey, Array.isArray(ruleList) ? ruleList : [], {
              crmDrives: crmModeVal,
            });
            const hasLabels = arr.some((item) => item && String(item.label || "").trim() !== "");
            SETTING_ROWS.forEach((k, i) => {
              let matched = arr.find((item) => item && SETTING_REGEXES[i].test(String(item.label || "")));
              if (!matched && !hasLabels && i < 8) {
                matched = arr[i];
              }
              const v = String(matched?.pmaAction || "").trim().toLowerCase();
              s[k] = v !== "ignore";
            });
            return s;
          };
          const crmRules = tki?.automation_config?.crm?.rules || {};
          const triageSettingsRel = {
            dashPipe: parseRuleList("dashPipe", crmRules.dashPipe),
            dashConf: parseRuleList("dashConf", crmRules.dashConf),
            crmPipe: parseRuleList("crmPipe", crmRules.crmPipe),
            crmConf: parseRuleList("crmConf", crmRules.crmConf),
          };

          const [crmDisc, auxRes, crmOverridesMap] = await Promise.all([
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
            loadClientCrmOverrides(sbCtx.clientId, { supabase }).catch(() => new Map()),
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

          const isJobCostingCrm =
            Boolean(crmDisc?.meta?.app_snapshot?.isJobCosting) ||
            String(tki?.job_costing_style || "").trim().toLowerCase() === "jobcosting";
          const relAlerts = [];
          const SETTING_KEYS = [
            "missing_job",
            "client_mismatch",
            "job_name_mismatch",
            "revenue_mismatch",
            "direct_costs_mismatch",
            "start_date_mismatch",
            "end_date_mismatch",
            "likelihood_mismatch",
            "product_line_mismatch",
            "lead_source_mismatch",
            "project_retainer_mismatch",
            "date_added_mismatch",
          ];
          const MISMATCH_FIELD_NAMES = [
            "Client name",
            "Job name",
            "Revenue",
            isJobCostingCrm ? "External costs" : "Direct costs",
            "Start date",
            "End date",
            "% Likelihood",
            "Product line",
            "Lead source",
            "Project / retainer",
            "Date added",
          ];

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
                ? [
                    f.missingInDash,
                    f.clientMismatch,
                    f.jobNameMismatch,
                    f.revenueMismatch,
                    f.directCostsMismatch,
                    f.startDateMismatch,
                    f.endDateMismatch,
                    f.likelihoodMismatch,
                    f.productLineMismatch,
                    f.leadSourceMismatch,
                    f.projectRetainerMismatch,
                    f.dateAddedMismatch,
                  ].map((b) => (b ? "1" : ""))
                : [
                    f.missingInCrm,
                    f.clientMismatch,
                    f.jobNameMismatch,
                    f.revenueMismatch,
                    f.directCostsMismatch,
                    f.startDateMismatch,
                    f.endDateMismatch,
                    f.statusOrLikelMismatch,
                    f.productLineMismatch,
                    f.leadSourceMismatch,
                    f.projectRetainerMismatch,
                    f.dateAddedMismatch,
                  ].map((b) => (b ? "1" : ""));

              if (!flagValues.some((v) => v === "1")) continue;
              const filteredFlags = settingsBlock
                ? flagValues.map((v, fi) => (v === "1" && settingsBlock[SETTING_KEYS[fi]] === false ? "0" : v))
                : flagValues;

              if (mode === "Confirmed") {
                filteredFlags[7] = "0";
                filteredFlags[11] = "0";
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
              const rowOvCode = normalizeOverrideProjectCode(p.projectCode || app.projectCode);
              const rowOv = rowOvCode && crmOverridesMap instanceof Map ? crmOverridesMap.get(rowOvCode) : null;
              if (rowOv) {
                const fOv = rowOv.field_overrides || {};
                const sOv = rowOv.stage_override?.forcedStage || null;
                if (fOv.client) filteredFlags[1] = "0";
                if (fOv.jobName) filteredFlags[2] = "0";
                if (fOv.revenue) filteredFlags[3] = "0";
                if (fOv.directCosts || (isJobCostingCrm && fOv.externalCosts)) filteredFlags[4] = "0";
                if (fOv.startDate) filteredFlags[5] = "0";
                if (fOv.endDate) filteredFlags[6] = "0";
                if (fOv.likelihood) filteredFlags[7] = "0";
                if (fOv.prodLine) filteredFlags[8] = "0";
                if (fOv.leadSrc) filteredFlags[9] = "0";
                if (fOv.projectRetainer) filteredFlags[10] = "0";
                if (fOv.dateConf) filteredFlags[11] = "0";
                if (sOv === "confirmed" || sOv === "pipeline") {
                  filteredFlags[7] = "0";
                  if (mode === "Confirmed") filteredFlags[0] = "0";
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
                const shtCopied = isDash
                  ? (meta?.copiedToConf ?? (/^(yes|no)$/i.test(String(p.copiedToConfirmed || "").trim()) ? p.copiedToConfirmed : ""))
                  : (p.copiedToConfirmed !== undefined && String(p.copiedToConfirmed).trim() !== "" ? p.copiedToConfirmed : meta?.copiedToConf);
                if (isPipelineJobSuppressed(shtLikely, shtCopied)) continue;
              }

              const isNotFound = filteredFlags[0] === "1";
              const subType = isNotFound ? "not_found" : "field_mismatch";
              const mismatchFields = filteredFlags.slice(1).map((v, i) => (v === "1" ? MISMATCH_FIELD_NAMES[i] : null)).filter(Boolean);
              const row0 = 5 + (Number(dRow.row_index) || 0);
              const fmtDateCell = (val) => String(formatCellForDisplay("master", "CRMComp", row0, 34, val) ?? "").trim();
              const fmtTextCell = (val) => String(val ?? "").trim();
              const crmData = isDash
                ? [app.client ?? "", app.job ?? "", app.projectCode ?? "", app.revenue ?? "", app.directCosts ?? "", app.startDate ?? "", app.endDate ?? "", app.likelihood ?? "", app.status ?? "", app.projOrRet ?? "", app.leadSource ?? "", app.dateAdded ?? "", app.productLine ?? ""]
                    .map((val, idx) => String(formatCellForDisplay("master", "CRMComp", row0, 23 + idx, val) ?? ""))
                : [
                    ...[app.projectCode ?? "", app.client ?? "", app.job ?? "", app.revenue ?? "", app.directCosts ?? "", app.startDate ?? "", app.endDate ?? "", app.likelihood ?? "", app.status ?? "", app.projOrRet ?? ""]
                      .map((val, idx) => String(formatCellForDisplay("master", "CRMComp", row0, 150 + idx, val) ?? "")),
                    fmtTextCell(app.leadSource),
                    fmtDateCell(app.dateAdded),
                    fmtTextCell(app.productLine),
                  ];
              const sheetData = isDash
                ? [
                    ...[p.projectCode ?? "", p.client ?? "", p.job ?? "", p.revenue ?? "", p.directCosts ?? "", p.startDate ?? "", p.endDate ?? "", p.likelihood ?? "", p.projOrRet ?? p.copiedToConfirmed ?? ""]
                      .map((val, idx) => String(formatCellForDisplay("master", "CRMComp", row0, 40 + idx, val) ?? "")),
                    fmtTextCell(p.leadSource),
                    fmtDateCell(p.dateAdded),
                    fmtTextCell(p.productLine),
                    fmtTextCell(p.projOrRet),
                  ]
                : [
                    ...[p.client ?? "", p.job ?? "", p.projectCode ?? "", p.revenue ?? "", p.directCosts ?? "", p.startDate ?? "", p.endDate ?? "", p.likelihood ?? "", p.copiedToConfirmed ?? "", p.dateAdded ?? "", p.leadSource ?? "", p.productLine ?? "", p.vat ?? ""]
                      .map((val, idx) => String(formatCellForDisplay("master", "CRMComp", row0, 135 + idx, val) ?? "")),
                    fmtTextCell(p.projOrRet),
                  ];

              const unmappedCrmFields = {};
              if (app.unmappedProductLine) {
                unmappedCrmFields["Product line"] = String(app.unmappedProductLine).trim();
              }
              if (app.unmappedLeadSource) {
                unmappedCrmFields["Lead source"] = String(app.unmappedLeadSource).trim();
              }

              relAlerts.push({
                type: "crm",
                alertType,
                subType,
                mismatchFields,
                mode,
                sheetName: "CRMComp",
                rowNumber: 7 + (Number(dRow.row_index) || 0),
                data: {
                  crmData,
                  sheetData,
                  flags: filteredFlags,
                  ...(Object.keys(unmappedCrmFields).length > 0 ? { unmappedCrmFields } : {}),
                },
                entityMeta: buildDiscrepancyEntityMeta_(dRow, sbCtx.clientId),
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
        console.warn(`readCRMCompAlerts Phase7A failed (${sbCtx.clientName}):`, relCrmErr?.message);
        throw relCrmErr;
      }
    }
    await ensureFreshMasterComparisons(sheets, { spreadsheetId: masterSheetId || spreadsheetId });
    let triageSettings = null;
    let currentB2 = null;
    let isJobCostingGrid = false;
    const dcaSheetId = masterSheetId || spreadsheetId;
    try {
      const batchResp = await withRetry(() => sheets.spreadsheets.values.batchGet({
        spreadsheetId: dcaSheetId,
        ranges: ["DataChgAlert!C59:C66", "DataChgAlert!F59:F66", "DataChgAlert!C72:C79", "DataChgAlert!F72:F79", "KeyInfo!Q8:Q9", "DataChgAlert!B4:I4", "CRMComp!B2", "KeyInfo!D11"]
      }));
      const ranges = batchResp.data.valueRanges || [];
      const crmToolVal = String(ranges[4]?.values?.[0]?.[0] || "").trim();
      const crmModeVal = String(ranges[4]?.values?.[1]?.[0] || "").trim();
      currentB2 = String(ranges[6]?.values?.[0]?.[0] || "").trim();
      isJobCostingGrid = String(ranges[7]?.values?.[0]?.[0] || "").trim().toLowerCase() === "jobcosting";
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
        return null;
      }
      const SETTING_ROWS = ["missing_job", "client_mismatch", "job_name_mismatch", "revenue_mismatch",
        "direct_costs_mismatch", "start_date_mismatch", "end_date_mismatch", "likelihood_mismatch"];
      const parseSettings = (vals) => {
        const s = {};
        SETTING_ROWS.forEach((k, i) => { const v = String((vals[i] || [])[0] || "").trim().toLowerCase(); s[k] = v !== "ignore"; });
        return s;
      };
      triageSettings = { dashPipe: parseSettings(ranges[0]?.values || []), dashConf: parseSettings(ranges[1]?.values || []), crmPipe: parseSettings(ranges[2]?.values || []), crmConf: parseSettings(ranges[3]?.values || []) };
    } catch (e) {
      console.error(`❌ Error reading CRMComp metadata/settings (${mode}):`, e.message);
      throw e;
    }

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
    } catch (e) {
      console.error(`❌ Error batch-reading CRMComp data (${mode}):`, e.message);
      throw e;
    }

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
        const dataResponse = await withRetry(() => sheets.spreadsheets.values.get({ spreadsheetId, range: dataRange, valueRenderOption: "FORMATTED_VALUE" }));
        rows = dataResponse.data.values || [];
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
        const MISMATCH_FIELD_NAMES = ["Client name", "Job name", "Revenue", isJobCostingGrid ? "External costs" : "Direct costs", "Start date", "End date", "% Likelihood"];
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
    const crmPipeAlertsRaw = pipeFlags.length > 0
      ? await readCRMCompAlerts(sheets, debugSheetIdClean, "Pipeline", pipeFlags, debugSheetIdClean)
        .catch(e => { console.log(`  ⚠ CRMComp Pipeline read error: ${e.message}`); return []; })
      : [];
    const crmPipeAlerts = Array.isArray(crmPipeAlertsRaw) ? crmPipeAlertsRaw : [];

    const confFlags = ["crmConfDashDiscr", "crmConfAppDiscr"].filter(f => clientFlags[f]);
    const crmConfAlertsRaw = confFlags.length > 0
      ? await readCRMCompAlerts(sheets, debugSheetIdClean, "Confirmed", confFlags, debugSheetIdClean)
        .catch(e => { console.log(`  ⚠ CRMComp Confirmed read error: ${e.message}`); return []; })
      : [];
    const crmConfAlerts = Array.isArray(crmConfAlertsRaw) ? crmConfAlertsRaw : [];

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
        .select("client_name, normalized_key, status, metadata, client_sheet_id, master_sheet_id")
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
              (normKey ? `sb-master-${normKey}` : ""),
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

const INLINE_COMPACT_TRANSIENT_THRESHOLD = 2000;
const INLINE_COMPACT_TOTAL_CEILING = 6000;
const INLINE_COMPACT_COOLDOWN_MS = 6 * 60 * 60 * 1000;
const INLINE_COMPACT_PERMANENT_STATUSES = new Set(["accepted", "ignored", "task"]);
let _lastInlineCompactAtMs = 0;

/**
 * Evaluates whether inline AlertMemory compaction should run inside store_precomputed,
 * ignoring permanently retained rows (`accepted`, `ignored`, `task`) below the total ceiling.
 */
export function shouldTriggerInlineAlertMemoryCompaction(
  rows,
  {
    transientThreshold = INLINE_COMPACT_TRANSIENT_THRESHOLD,
    totalCeiling = INLINE_COMPACT_TOTAL_CEILING,
  } = {}
) {
  if (!Array.isArray(rows) || rows.length === 0) {
    return { shouldCompact: false, totalCount: 0, transientCount: 0, reason: "" };
  }
  let transientCount = 0;
  for (const r of rows) {
    if (!INLINE_COMPACT_PERMANENT_STATUSES.has(r?.status)) {
      transientCount++;
    }
  }
  if (transientCount > transientThreshold) {
    return { shouldCompact: true, totalCount: rows.length, transientCount, reason: "transient_threshold" };
  }
  if (rows.length > totalCeiling) {
    return { shouldCompact: true, totalCount: rows.length, transientCount, reason: "total_ceiling" };
  }
  return { shouldCompact: false, totalCount: rows.length, transientCount, reason: "" };
}

export async function handleStorePrecomputed(req, res, sheets) {
  const { secret, computedAt, noActionAnalysisResults, automationCommanderSheetId } = req.body;

  const expectedCronSecret = (process.env.CRON_SECRET || "").trim();
  const incomingSecret = (secret || req.headers.authorization?.replace(/^Bearer\s+/i, "") || req.headers["x-cron-secret"] || "").trim();
  if (!expectedCronSecret || !incomingSecret || !safeCompareSecret(incomingSecret, expectedCronSecret)) {
    return res.status(401).json({ success: false, error: "Unauthorised" });
  }

  if (req.body?.chain === true) {
    const execControls = await getGlobalExecutionControls({ bypassCache: true });
    if (!execControls.alertSweepsEnabled) {
      await setTriageRefreshStatus({ status: "idle", progress: "", updatedAt: Date.now() }, 60).catch(() => { });
      console.log("store_precomputed (chain): Skipping because global Alert sweeps toggle is off.");
      return res.status(200).json({
        success: true,
        skipped: true,
        pausedByGlobalControl: true,
        stored: 0,
      });
    }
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
      const compactCheck = shouldTriggerInlineAlertMemoryCompaction(currentMemoryRows);
      let shouldRunInlineCompact = false;
      if (compactCheck.shouldCompact) {
        if (redisClient?.isOpen && acIdForMerge) {
          try {
            const acquired = await redisClient.set(
              `pulse:alert_memory:inline_compact_cooldown:${acIdForMerge}`,
              "1",
              { NX: true, EX: Math.floor(INLINE_COMPACT_COOLDOWN_MS / 1000) }
            );
            shouldRunInlineCompact = Boolean(acquired);
          } catch (_) {
            shouldRunInlineCompact = Date.now() - _lastInlineCompactAtMs >= INLINE_COMPACT_COOLDOWN_MS;
          }
        } else {
          shouldRunInlineCompact = Date.now() - _lastInlineCompactAtMs >= INLINE_COMPACT_COOLDOWN_MS;
        }
      }

      if (shouldRunInlineCompact) {
        _lastInlineCompactAtMs = Date.now();
        console.log(
          `[store_precomputed] Triggering inline compaction (reason=${compactCheck.reason}, total=${compactCheck.totalCount}, transient=${compactCheck.transientCount})...`
        );
        const compactRes = await compactAlertMemory(sheets, acIdForMerge);
        if ((compactRes?.prunedRows || 0) > 0 || (compactRes?.optionsClearedCount || 0) > 0) {
          memoryRowsForMerge = await readAlertMemory(sheets, acIdForMerge, { bypassCache: true });
        } else {
          memoryRowsForMerge = currentMemoryRows;
        }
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
        if (row.status !== "cached") continue;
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

          const alertNotes = normalizeAlertNotesFromSnapshot(alertObj, { isAdmin: true });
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
            lastSeen: row.lastSeen,
            ...(alertNotes.length > 0 ? { alertNotes } : {}),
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
                "uninvoicedAmount", "projectCode", "draftCount", "draftTotal", "stableJobKey", "isRetainer", "tab", "jobUuid",
                "isFixedRetainerPeriod", "isVariableRetainer", "periodIndex", "rowOffset", "periodYm", "periodLabel", "rechargedOnlyMismatch",
                "baseMonthlyRevenue", "baseMonthlyDirectCosts", "recognitionSource", "recognisedRevenue", "recognisedDirectCosts",
                "slot1NetFee", "slot1IsPlaceholder", "slot1IsDraft", "placeholderOrDraftFee", "extraRealInvoiceFee", "extraPlaceholderInvoiceFee",
                "spreadMonthMismatch", "recognizedSpreadMonths", "expectedPeriodMonths",
                "directCosts", "unreceivedAmount", "placeholderCount", "placeholderTotal",
                "manualPlaceholderCount", "manualPlaceholderTotal", "manualPlaceholderFee", "manualPlaceholderRecharged",
                "autoPlaceholderCount", "autoPlaceholderTotal", "actualTotalInvoiced", "actualFeeInvoiced", "actualRechargedInvoiced",
                "feeRevenue", "rechargedExpenses", "billableBudget", "feeInvoiced", "rechargedInvoiced", "uninvoicedFee", "uninvoicedRecharged", "rechargedDiff",
                "totalInvoiced", "totalExpenses", "diff", "childExp", "expectedForRow",
                "errorSnippet", "occurrenceCount", "category", "entityKey", "fieldName", "transition1", "transition2", "conflictType", "suggestion", "rawLogSnippet", "invoiceNo", "rawSnippet",
                "crmTool", "existingCount", "incomingCount", "delta", "pctChange", "thresholdPct", "direction", "blockedAt",
                "previousAckInfo"];
              const metadata = { ...(alertObj.metadata || {}) };
              for (const f of metaFields) { if (alertObj[f] !== undefined) metadata[f] = alertObj[f]; }
              const liveProactiveMeta = getLiveClientMeta(alertObj.clientName || row.clientName) || {};
              const proactiveNotes = normalizeAlertNotesFromSnapshot(alertObj, { isAdmin: true });
              newProactiveFromMemory.push({
                ...alertObj,
                clientSheetId: alertObj.clientSheetId || liveProactiveMeta.clientSheetId || "",
                masterSheetId: alertObj.masterSheetId || liveProactiveMeta.masterSheetId || "",
                fingerprintHash: row.fingerprintHash, rowIndex: row.rowIndex, clientName: alertObj.clientName || row.clientName, alertType: alertObj.alertType || row.alertType, metadata, firstSeen: row.firstSeen, lastSeen: row.lastSeen,
                ...(proactiveNotes.length > 0 ? { alertNotes: proactiveNotes } : {}),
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
          let infoSnap = {};
          try { infoSnap = JSON.parse(row.dataSnapshot || "{}"); } catch (e) { infoSnap = {}; }
          const infoNotes = normalizeAlertNotesFromSnapshot(infoSnap, { isAdmin: true });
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
            ...(infoNotes.length > 0 ? { alertNotes: infoNotes } : {}),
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
          if (!r?.fingerprintHash) continue;
          if (r.status && r.status !== "cached" && r.status !== "pending_automation") {
            handledMap[r.fingerprintHash] = r.status;
          } else {
            delete handledMap[r.fingerprintHash];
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
    const rawJobName = cMatch[3].trim().toLowerCase();
    const jobName = rawJobName.replace(/\s*\((?:project|retainer)\)\s*$/i, "").trim();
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

    const jobMatchesRow_ = (r) => {
      if (String(r[0] || "").trim().toLowerCase() !== clientName) return false;
      const cellJob = String(r[1] || "").trim().toLowerCase();
      return cellJob === jobName || cellJob === rawJobName || (jobName && cellJob.includes(jobName)) || (rawJobName && cellJob.includes(rawJobName));
    };

    let targetRow = null;
    if (rowNum > 0 && rowNum <= confirmedRows.length) {
      const r = confirmedRows[rowNum - 1] || [];
      if (jobMatchesRow_(r)) {
        targetRow = r;
      }
    }
    if (!targetRow) {
      for (let i = 1; i < confirmedRows.length; i++) {
        const r = confirmedRows[i] || [];
        if (jobMatchesRow_(r)) {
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
    const rawJobName = cMatch[3].trim().toLowerCase();
    const jobName = rawJobName.replace(/\s*\((?:project|retainer)\)\s*$/i, "").trim();
    const slotNum = parseInt(cMatch[4], 10);
    if (!slotNum || slotNum < 1) return true;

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

    const jobMatchesRow_ = (r) => {
      if (String(r[0] || "").trim().toLowerCase() !== clientName) return false;
      const cellJob = String(r[1] || "").trim().toLowerCase();
      return cellJob === jobName || cellJob === rawJobName || (jobName && cellJob.includes(jobName)) || (rawJobName && cellJob.includes(rawJobName));
    };

    const rowBelongsToJob_ = (idx) => {
      const r = confirmedRows[idx] || [];
      if (jobMatchesRow_(r)) return true;
      for (let up = idx - 1; up >= 1; up--) {
        const upR = confirmedRows[up] || [];
        if (String(upR[0] || "").trim() || String(upR[1] || "").trim()) {
          return jobMatchesRow_(upR);
        }
      }
      return false;
    };

    let targetRowIdx = -1;
    let matchedChildDirectly = false;
    if (rowNum > 0 && rowNum <= confirmedRows.length) {
      const r = confirmedRows[rowNum - 1] || [];
      if (jobMatchesRow_(r)) {
        targetRowIdx = rowNum - 1;
      } else if (!String(r[0] || "").trim() && !String(r[1] || "").trim() && rowBelongsToJob_(rowNum - 1)) {
        targetRowIdx = rowNum - 1;
        matchedChildDirectly = true;
      }
    }
    if (targetRowIdx === -1) {
      for (let i = 1; i < confirmedRows.length; i++) {
        const r = confirmedRows[i] || [];
        if (jobMatchesRow_(r)) {
          targetRowIdx = i;
          break;
        }
      }
    }
    if (targetRowIdx === -1) return false; // Job gone from Confirmed -> resolved!

    const wrapOff = Math.floor((slotNum - 1) / 3);
    const effectiveRowIdx = !matchedChildDirectly && wrapOff > 0 && targetRowIdx + wrapOff < confirmedRows.length
      ? targetRowIdx + wrapOff
      : targetRowIdx;
    const effectiveSlotNum = wrapOff > 0 ? ((slotNum - 1) % 3) + 1 : slotNum;
    const targetRow = confirmedRows[effectiveRowIdx] || [];

    const headers = (confirmedRows[0] || []).map(h => String(h || "").toLowerCase().trim());
    const findHeaderIdx = (patterns) => {
      for (const pat of patterns) {
        const idx = headers.indexOf(pat.toLowerCase().trim());
        if (idx !== -1) return idx;
      }
      return -1;
    };

    let colAppId = findHeaderIdx([`dir inv ${effectiveSlotNum} app id`, `dir inv. ${effectiveSlotNum} app id`, `direct inv ${effectiveSlotNum} app id`]);
    let colAmt = findHeaderIdx([`direct inv ${effectiveSlotNum} amt`, `direct inv ${effectiveSlotNum} amount`, `dir inv ${effectiveSlotNum} amt`]);
    let colStat = findHeaderIdx([`dir inv ${effectiveSlotNum} status`, `direct inv ${effectiveSlotNum} status`]);

    const defaultExpCols = {
      1: { amt: 76, stat: 80, ref: 81 },
      2: { amt: 83, stat: 87, ref: 88 },
      3: { amt: 90, stat: 94, ref: 95 },
    }[effectiveSlotNum];
    if (colAppId === -1 && defaultExpCols) colAppId = defaultExpCols.ref;
    if (colAmt === -1 && defaultExpCols) colAmt = defaultExpCols.amt;
    if (colStat === -1 && defaultExpCols) colStat = defaultExpCols.stat;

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
      const rescanContractorRow_ = async () => {
        const outResp = await withRetry(() => sheets.spreadsheets.values.get({
          spreadsheetId: clientSheetId, range: "Outgoings!A1:A300"
        }));
        const outRows = outResp.data.values || [];
        for (let i = 0; i < outRows.length; i++) {
          if (String(outRows[i]?.[0] || "").trim().toLowerCase() === contractor) {
            return i + 1;
          }
        }
        return 0;
      };

      let actualRowNum = rowNum;
      if (!actualRowNum) {
        actualRowNum = await rescanContractorRow_();
      }
      if (!actualRowNum) return false; // Contractor no longer in Outgoings -> resolved!

      let noteResp = await withRetry(() => sheets.spreadsheets.get({
        spreadsheetId: clientSheetId,
        ranges: ["Outgoings!A1:AZ1", `Outgoings!A${actualRowNum}:AZ${actualRowNum}`],
        fields: "sheets(data(rowData(values(note,formattedValue))))",
      }));
      let gridData = noteResp?.data?.sheets?.[0]?.data || [];
      let headerCells = gridData[0]?.rowData?.[0]?.values || [];
      let rowCells = gridData[1]?.rowData?.[0]?.values || [];

      if (rowNum > 0) {
        const rowContractor = String(rowCells?.[0]?.formattedValue || "").trim().toLowerCase();
        if (rowContractor !== contractor) {
          actualRowNum = await rescanContractorRow_();
          if (!actualRowNum) return false;
          noteResp = await withRetry(() => sheets.spreadsheets.get({
            spreadsheetId: clientSheetId,
            ranges: ["Outgoings!A1:AZ1", `Outgoings!A${actualRowNum}:AZ${actualRowNum}`],
            fields: "sheets(data(rowData(values(note,formattedValue))))",
          }));
          gridData = noteResp?.data?.sheets?.[0]?.data || [];
          headerCells = gridData[0]?.rowData?.[0]?.values || [];
          rowCells = gridData[1]?.rowData?.[0]?.values || [];
        }
      }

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
        if (note.includes("PLACE-EXP") || note.includes("MANUAL-EXP") || note.includes("MANUAL-ENTRY") || note.includes("UNRECON-GAP") || note.includes("PLACE-GAP") || note.includes("MANUAL-GAP")) {
          const rawBlocks = note.split(/(?=\{App ID:)/i);
          for (const blk of rawBlocks) {
            if (blk.includes("PLACE-EXP") || blk.includes("MANUAL-EXP") || blk.includes("MANUAL-ENTRY") || blk.includes("UNRECON-GAP") || blk.includes("PLACE-GAP") || blk.includes("MANUAL-GAP")) {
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

  const execControls = await getGlobalExecutionControls({ bypassCache: true });
  if (!execControls.alertSweepsEnabled) {
    if (req.body?.chain) {
      await setTriageRefreshStatus({ status: "idle", progress: "", updatedAt: Date.now() }, 60).catch(() => { });
    }
    console.log("run_flag_sweep: Skipping because global Alert sweeps toggle is off.");
    return res.status(200).json({
      success: true,
      skipped: true,
      pausedByGlobalControl: true,
      clientsChecked: 0,
      flagsRaised: 0,
      errors: 0,
      alertsDelayed: 0,
      alertsWoken: 0,
      elapsedSeconds: "0.0",
      raisedDetail: [],
      hasMore: false,
      nextIdx: startIdx,
    });
  }

  const sweepStart = Date.now();
  const lambdaStartMs = Number(req.body?._lambdaStartMs) || sweepStart;
  const {
    sweepBudgetMs: IN_LAMBDA_SWEEP_BUDGET_MS,
    buildHandoffBudgetMs: IN_LAMBDA_BUILD_HANDOFF_BUDGET_MS,
    fallbackInProcessMaxMs: IN_LAMBDA_FALLBACK_MAX_MS,
    maxRssBytes: IN_LAMBDA_MAX_RSS_BYTES,
  } = resolveInLambdaSweepLimits();
  let clientsChecked = 0, flagsRaised = 0, errors = 0;
  let alertsDelayed = 0, alertsWoken = 0;
  let raisedDetail = [];
  let sweepErrorDetails = Array.isArray(req.body?.priorErrorDetails) ? [...req.body.priorErrorDetails].slice(0, 15) : [];
  let priorErrors = Number(req.body?.priorErrors) || 0;
  let priorClientsChecked = Number(req.body?.priorClientsChecked) || 0;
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

    const hasExplicitPriorChecked =
      req.body?.priorClientsChecked !== undefined &&
      req.body?.priorClientsChecked !== null &&
      req.body?.priorClientsChecked !== "";
    const cachedProgress =
      Number(startIdx) > 0 && !hasExplicitPriorChecked
        ? await readSweepRunProgress_(acIdSweep)
        : null;
    const resolvedPrior = resolveSweepPriorProgress_({
      reqBody: req.body,
      startIdx,
      clientRows,
      cachedProgress,
    });
    priorClientsChecked = resolvedPrior.priorClientsChecked;
    priorErrors = resolvedPrior.priorErrors;
    sweepErrorDetails = [...resolvedPrior.priorErrorDetails];
    if (resolvedPrior.source === "redis" || resolvedPrior.source === "inferred_slice") {
      console.log(`ℹ️ [run_flag_sweep] Continuation batch startIdx=${startIdx} omitted priorClientsChecked; recovered priorClientsChecked=${priorClientsChecked} via ${resolvedPrior.source}.`);
    }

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

    const defaultChunkSize = resolveSweepChunkSize({
      forceProactive: Boolean(req.body.forceProactive),
      forceAll: Boolean(req.body.forceAll),
    });
    const CHUNK_SIZE = Number(req.body.chunkSize) || defaultChunkSize;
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
            const [{ data: sched }, tki] = sb
              ? await Promise.all([
                sb.from("sync_schedules").select("*").eq("client_name", supaCtx.clientName).maybeSingle(),
                loadTenantKeyInfo(supaCtx.clientId, { supabase: sb }).catch(() => null),
              ])
              : [{ data: null }, null];

            const rawAccTool = String(tki?.accounting_tool ?? "").trim();
            if (rawAccTool && rawAccTool.toLowerCase() !== "none") {
              client.accountingTool = rawAccTool;
            }

            // tenant_key_info.automation_config.frequencies is the canonical source of truth edited in PMA Client Settings -> Main -> Automation frequencies
            const tkiFreqs = tki?.automation_config?.frequencies;
            const effectiveInvFreq = tkiFreqs ? String(tkiFreqs.invoices ?? "").trim() : String(sched?.inv_freq ?? "").trim();
            const effectiveCrmFreq = tkiFreqs ? String(tkiFreqs.crm ?? "").trim() : String(sched?.crm_freq ?? "").trim();
            const effectiveExpFreq = tkiFreqs ? String(tkiFreqs.expenses ?? "").trim() : String(sched?.exp_freq ?? "").trim();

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
                proactiveDue ? "KeyInfo!F18" : "DataChgAlert!A1",
                proactiveDue ? "KeyInfo!Q4" : "DataChgAlert!A1",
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
            batchData.accountingTool = proactiveDue ? String(ranges[14]?.values?.[0]?.[0] || "").trim() : "";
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

        const invLock = gasLocks.invoice;
        const expLock = gasLocks.expense;
        const crmLock = gasLocks.crm;
        const runInvSweep = Boolean(hasInvoice && actionableDue && !invLock.locked);
        const runExpSweep = Boolean(hasExpense && actionableDue && !expLock.locked);
        console.log(`\n🔍 DIRCOMP GATES FOR ${client.clientName}: hasExpense=${hasExpense}, actionableDue=${actionableDue}, expLock=${gasLocks.expense?.locked}`);
        if (runExpSweep) {
          console.log(`  -> Passing to readDirCompAlerts for ${client.clientName}`);
        }
        const runCrmSweep = Boolean(hasCRM && actionableDue && !crmLock.locked);
        const crmScopeLower = String(batchData.crmMode || "Pipeline").trim().toLowerCase();
        const includeConfirmedCrm = crmScopeLower === "pipeandconf" || crmScopeLower === "confirmed";

        const [invAlertsRaw, expAlertsRaw, crmPipeAlertsRaw, crmConfAlertsRaw] = await Promise.all([
          runInvSweep
            ? readInvCompAlerts(
              sheets,
              client.masterSheetId,
              isPhase7aRelSweep ? null : batchData.invComp,
              isPhase7aRelSweep ? null : batchData.invFromApp,
              isPhase7aRelSweep ? null : batchData.invFormatRule,
              batchData.trackerStartRaw
            ).catch(e => {
              console.error(`  ❌ InvComp read failed (${client.clientName}): ${e.message}`);
              errors++;
              sweepErrorDetails.push({ clientName: client.clientName, step: "inv_comp_read", error: String(e.message || "InvComp read failed").slice(0, 200) });
              return null;
            })
            : Promise.resolve(null),
          runExpSweep
            ? readDirCompAlerts(
              sheets,
              client.masterSheetId,
              isPhase7aRelSweep ? null : batchData.dirComp,
              batchData.expenseCategoryConfig
            ).catch(e => {
              console.error(`  ❌ DirComp read failed (${client.clientName}): ${e.message}`);
              errors++;
              sweepErrorDetails.push({ clientName: client.clientName, step: "dir_comp_read", error: String(e.message || "DirComp read failed").slice(0, 200) });
              return null;
            })
            : Promise.resolve(null),
          runCrmSweep
            ? readCRMCompAlerts(sheets, client.masterSheetId, "Pipeline", ["crmPipeDashDiscr", "crmPipeAppDiscr"], client.masterSheetId)
              .catch(e => {
                console.error(`  ❌ CRMComp Pipeline read failed (${client.clientName}): ${e.message}`);
                errors++;
                sweepErrorDetails.push({ clientName: client.clientName, step: "crm_pipe_read", error: String(e.message || "CRMComp Pipeline read failed").slice(0, 200) });
                return null;
              })
            : Promise.resolve(null),
          runCrmSweep && includeConfirmedCrm
            ? readCRMCompAlerts(sheets, client.masterSheetId, "Confirmed", ["crmConfDashDiscr", "crmConfAppDiscr"], client.masterSheetId)
              .catch(e => {
                console.error(`  ❌ CRMComp Confirmed read failed (${client.clientName}): ${e.message}`);
                errors++;
                sweepErrorDetails.push({ clientName: client.clientName, step: "crm_conf_read", error: String(e.message || "CRMComp Confirmed read failed").slice(0, 200) });
                return null;
              })
            : Promise.resolve(null),
        ]);

        if (Array.isArray(invAlertsRaw)) {
          invAlertsRaw.forEach(a => {
            a.clientName = client.clientName;
            a.clientId = client.clientSheetId;
            a.masterSheetId = client.masterSheetId;
            a.flagType = "invoiceDashboardDiscr";
            if (client.accountingTool && !a.accountingTool) a.accountingTool = client.accountingTool;
            a._fingerprint = buildAlertFingerprint(a);
            a._legacyFingerprint = buildAlertFingerprintLegacy(a);
          });
          sweepItems.push({
            clientName: client.clientName, alertType: "invoiceDashboardDiscr",
            alerts: invAlertsRaw,
            autoUpdatesRow: client.sheetRowNum,
            category: "discrepancy",
          });
        }

        if (Array.isArray(expAlertsRaw)) {
          expAlertsRaw.forEach(a => {
            a.clientName = client.clientName;
            a.clientId = client.clientSheetId;
            a.masterSheetId = client.masterSheetId;
            a.flagType = a.flagType || "contractorsDashboardDiscr";
            if (client.accountingTool && !a.accountingTool) a.accountingTool = client.accountingTool;
            a._fingerprint = buildAlertFingerprint(a);
            a._legacyFingerprint = buildAlertFingerprintLegacy(a);
          });
          const contractorAlerts = expAlertsRaw.filter(a => a.flagType !== "passThroughDashboardDiscr");
          const passThroughAlerts = expAlertsRaw.filter(a => a.flagType === "passThroughDashboardDiscr");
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

        if (runCrmSweep) {
          for (const [mode, dashKey, appKey, crmAlerts] of [
            ["Pipeline", "crmPipeDashDiscr", "crmPipeAppDiscr", crmPipeAlertsRaw],
            ["Confirmed", "crmConfDashDiscr", "crmConfAppDiscr", crmConfAlertsRaw],
          ]) {
            if (mode === "Confirmed" && !includeConfirmedCrm) {
              sweepItems.push({ clientName: client.clientName, alertType: dashKey, alerts: [], autoUpdatesRow: client.sheetRowNum, category: "discrepancy" });
              sweepItems.push({ clientName: client.clientName, alertType: appKey, alerts: [], autoUpdatesRow: client.sheetRowNum, category: "discrepancy" });
              continue;
            }
            if (!Array.isArray(crmAlerts)) continue;
            const safeCrmAlerts = crmAlerts;
            safeCrmAlerts.forEach(a => {
              a.clientName = client.clientName;
              a.clientId = client.clientSheetId;
              a.masterSheetId = client.masterSheetId;
              a._fingerprint = buildAlertFingerprint(a);
              a._legacyFingerprint = buildAlertFingerprintLegacy(a);
            });
            const dashAlerts = safeCrmAlerts.filter(a => (a.flagType || a.alertType) === dashKey);
            const appAlerts = safeCrmAlerts.filter(a => (a.flagType || a.alertType) === appKey);
            sweepItems.push({ clientName: client.clientName, alertType: dashKey, alerts: dashAlerts, autoUpdatesRow: client.sheetRowNum, category: "discrepancy" });
            sweepItems.push({ clientName: client.clientName, alertType: appKey, alerts: appAlerts, autoUpdatesRow: client.sheetRowNum, category: "discrepancy" });
          }
        }

        if (infoDue) {
          const logEntries = await readRecentAutoLogEntries_(sheets, client.masterSheetId, 200, batchData.autoLog);
          let clientInvPushDays = batchData.staleInvoicePushDays;
          let clientExpPushDays = batchData.staleExpensePushDays;
          if ((clientInvPushDays === undefined || clientExpPushDays === undefined) && sbCtx?.clientId) {
            const infoTki = await loadTenantKeyInfo(sbCtx.clientId).catch(() => null);
            clientInvPushDays = parseStalePushDays(infoTki?.automation_config?.invoices?.stalePushDays, DEFAULT_STALE_PUSH_DAYS);
            clientExpPushDays = parseStalePushDays(infoTki?.automation_config?.expenses?.stalePushDays, DEFAULT_STALE_PUSH_DAYS);
            if (batchData.postMonthEndAlertDays === undefined) {
              batchData.postMonthEndAlertDays = parsePostMonthEndAlertDays(
                infoTki?.automation_config?.postMonthEndAlertDays,
                DEFAULT_POST_MONTH_END_ALERT_DAYS
              );
            }
          }
          clientInvPushDays = parseStalePushDays(clientInvPushDays, DEFAULT_STALE_PUSH_DAYS);
          clientExpPushDays = parseStalePushDays(clientExpPushDays, DEFAULT_STALE_PUSH_DAYS);

          for (const [autoLogType, patterns] of Object.entries(AUTOLOG_TYPE_PATTERNS)) {
            const matchedAlerts = [];
            const activeStaleEntries = [];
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
                if (isTimestampFreeType) {
                  activeStaleEntries.push({ line, ts, tsMs: parseAutoLogTimestampMs_(ts) });
                  continue;
                }
                const legacyFingerprintInput = `${client.clientName}|${autoLogType}|${line}`;
                const fingerprintInput = `${client.clientName}|${autoLogType}|${ts}|${line}`;
                const fp = createHash("sha256").update(fingerprintInput).digest("hex").substring(0, 16);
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
            if (isTimestampFreeType) {
              if (activeStaleEntries.length > 0) {
                if (!sweepShared.memoryRows && acIdSweep) {
                  sweepShared.memoryRows = await readAlertMemory(sheets, acIdSweep, { bypassCache: true });
                }
                const delayDays = autoLogType === "invoiceStaleUnsentChanges" ? clientInvPushDays : clientExpPushDays;
                const selectedAlerts = selectEligibleStaleAutoLogAlerts_({
                  clientName: client.clientName,
                  autoLogType,
                  activeEntries: activeStaleEntries,
                  delayDays,
                  existingMemoryRows: sweepShared.memoryRows || [],
                  nowMs: Date.now(),
                });
                matchedAlerts.push(...selectedAlerts);
              }
              sweepItems.push({ clientName: client.clientName, alertType: autoLogType, alerts: matchedAlerts, autoUpdatesRow: client.sheetRowNum, category: "info" });
            } else if (matchedAlerts.length > 0) {
              sweepItems.push({ clientName: client.clientName, alertType: autoLogType, alerts: matchedAlerts, autoUpdatesRow: client.sheetRowNum, category: "info" });
            }
          }
        }

        if ((actionableDue || infoDue || proactiveDue) && masterBatchSuccess) {
          const autoLogSharedData = {
            autoLogData: batchData.autoLog || [],
            gasScriptProps: batchData.gasScriptProps || [],
            scriptProperties: batchData.scriptProperties || undefined,
            crmMode: batchData.crmMode || "",
            gasLocks,
          };
          const [autoLogErrAlerts, infiniteLoopAlerts, crmSyncBlockedAlerts, crmCorrectionAlerts, crmOverrideAlerts] = await Promise.all([
            checkAutoLogErrors_(client.clientName, client.masterSheetId, autoLogSharedData),
            checkAutoLogInfiniteLoops_(client.clientName, client.masterSheetId, autoLogSharedData),
            hasCRM ? checkCrmSyncBlocked_(client.clientName, client.masterSheetId, autoLogSharedData) : Promise.resolve([]),
            hasCRM ? checkCrmIllegalDataCorrections_(client.clientName, client.masterSheetId, autoLogSharedData) : Promise.resolve([]),
            hasCRM ? checkCrmOverrides_(client.clientName, client.masterSheetId, { clientId: client.clientId, crmTool: client.crmTool || "" }) : Promise.resolve({ conflict: [], superseded: [], stale: [] }),
          ]);
          const fastProactiveByType = {
            autolog_error: autoLogErrAlerts || [],
            infinite_loop: infiniteLoopAlerts || [],
            crm_sync_blocked: crmSyncBlockedAlerts || [],
            crm_data_auto_corrected: crmCorrectionAlerts || [],
            crm_override_conflict: crmOverrideAlerts?.conflict || [],
            crm_override_superseded: crmOverrideAlerts?.superseded || [],
            crm_override_stale: crmOverrideAlerts?.stale || [],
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
          let failedProactiveTypes = new Set();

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
              if (relProRes.sharedData?._failedProactiveTypes instanceof Set) {
                failedProactiveTypes = relProRes.sharedData._failedProactiveTypes;
              }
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
              postMonthEndAlertDays: parsePostMonthEndAlertDays(
                batchData.postMonthEndAlertDays,
                DEFAULT_POST_MONTH_END_ALERT_DAYS
              ),
              accountingTool: batchData.accountingTool || "",
              _phase8Meta: sbCtx
                ? {
                  clientMode: sbCtx.clientMode,
                  sheetBridgeMode: sbCtx.sheetBridgeMode,
                  phase8Mode: sbCtx.phase8Mode,
                }
                : null,
              _failedProactiveTypes: failedProactiveTypes,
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
                checkRetainerScheduleAnomalies_(client.clientName, client.masterSheetId, sharedData),
                checkSheetBridgeRetainerEdits_(client.clientName, client.masterSheetId, sharedData),
                checkDuplicateConfirmedJobs_(client.clientName, client.masterSheetId, sharedData),
                checkUninvoicedNewJobs_(client.clientName, client.clientSheetId, sharedData),
                checkUninvoicedRevenue_(client.clientName, client.clientSheetId, sharedData),
                hasInvoice ? checkDeletedInvoices_(client.clientName, client.clientSheetId, client.masterSheetId, sharedData, sheets) : Promise.resolve([]),
                checkJobStructureErrors_(client.clientName, client.clientSheetId, sharedData),
                hasExpense ? checkDeletedExpenses_(client.clientName, client.clientSheetId, client.masterSheetId, sharedData, sheets) : Promise.resolve([]),
                checkUnreceivedExpenses_(client.clientName, client.clientSheetId, sharedData),
                hasExpense ? checkStaleUnreconGapExpenses_(client.clientName, client.clientSheetId, sharedData, sheets) : Promise.resolve([]),
                checkRetroactiveOutgoingsChanges_(client.clientName, client.masterSheetId, sharedData),
                checkQuarantinedPLCategories_(client.clientName, client.masterSheetId, sharedData, sheets),
                (hasInvoice || hasExpense) ? checkPartPaidBalances_(client.clientName, client.clientSheetId, client.masterSheetId, sharedData, sheets) : Promise.resolve([]),
                checkSalaryForecastInActualMonth_(client.clientName, client.clientSheetId, client.masterSheetId, sharedData, sheets),
                checkExternalSheetSyncErrors_(sbCtx?.clientId || null, client.clientName, client.clientSheetId, client.masterSheetId),
                checkAccountingCrossCheckDrift_({ clientId: sbCtx?.clientId || null, clientName: client.clientName }),
                hasInvoice ? checkUnallocatedCreditNotes_(client.clientName, client.clientSheetId, client.masterSheetId, sharedData, sheets) : Promise.resolve([]),
                checkUnlinkedCommissionPayees_(sbCtx?.clientId || null, client.clientName),
                checkPayableCommissionsOnClientPayment_(sbCtx?.clientId || null, client.clientName),
                checkStaleCashReconCarryovers_(sbCtx?.clientId || null, client.clientName),
                checkUnconfiguredInitialTaxPlaceholders_({ clientId: sbCtx?.clientId || null, clientName: client.clientName }),
                checkSubZeroCashDips_({ clientId: sbCtx?.clientId || null, clientName: client.clientName }),
                checkTaxPotShortfalls_({ clientId: sbCtx?.clientId || null, clientName: client.clientName }),
                checkPendingYeJournals_({ clientId: sbCtx?.clientId || null, clientName: client.clientName }),
                checkFixedDepreciationActuals_({ clientId: sbCtx?.clientId || null, clientName: client.clientName })
              ];

              const proResults = await Promise.all(proChecks);
              const proAlerts = proResults.flat();

              // Precedence rules: "uninvoiced_revenue" takes precedence over "uninvoiced_new_job" and under-invoiced "revenue_mismatch" for the same job
              activeProAlerts = deduplicateProactiveJobAlerts_(proAlerts);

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
              "salary_forecast_in_actual_month", "external_sheet_sync_error", "accounting_cross_check_drift",
              "unallocated_credit_note", "unlinked_commission_payee", "commission_payable_on_payment",
              "stale_cash_recon_carryover", "unconfigured_initial_tax_placeholder", "sub_zero_cash_dip", "tax_pot_shortfall",
              "ye_journal_review", "fixed_depreciation_actuals_detected"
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
              if (failedProactiveTypes.has(type)) {
                console.log(`  ⏭ Skipping proactive reconciliation for ${client.clientName}/${type} due to transient load error.`);
                return;
              }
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
        if (!client._sweepFetchFailed && !client._hasActiveCrm && !client.setupMode) {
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
              }, { skipPulseAlertsMirror: true });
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
          }, { skipPulseAlertsMirror: true });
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
            }, { skipPulseAlertsMirror: true });
            sRow.status = "auto_resolved";
            console.log(`  Auto-resolved superseded uninvoiced_new_job row for ${sRow.clientName} (Row ${sRow.rowIndex}) in favour of uninvoiced_revenue`);
          } catch (e) {
            console.log(`  Failed to auto-resolve superseded uninvoiced_new_job row: ${e.message}`);
          }
        }
      }

      const allExpenseFreshHashesByClient = new Map();
      const allCrmFreshHashesByClient = new Map();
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
        } else if (
          item.alertType === "crmPipeAppDiscr" ||
          item.alertType === "crmConfAppDiscr" ||
          item.alertType === "crmPipeDashDiscr" ||
          item.alertType === "crmConfDashDiscr"
        ) {
          if (!allCrmFreshHashesByClient.has(item.clientName)) {
            allCrmFreshHashesByClient.set(item.clientName, new Set());
          }
          const s = allCrmFreshHashesByClient.get(item.clientName);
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
        const aExp = a?.expectedByDate || a?.metadata?.expectedByDate;
        const sExp = snap?.expectedByDate || snap?.metadata?.expectedByDate;
        if (aExp && sExp && String(aExp).trim() !== String(sExp).trim()) return false;
        const aEntity = a?.appId || a?.invoiceNo || a?.entityKey || a?.metadata?.appId || a?.metadata?.invoiceNo || a?.metadata?.entityKey;
        const sEntity = snap?.appId || snap?.invoiceNo || snap?.entityKey || snap?.metadata?.appId || snap?.metadata?.invoiceNo || snap?.metadata?.entityKey;
        if (aEntity && sEntity && String(aEntity).trim().toLowerCase() !== String(sEntity).trim().toLowerCase()) return false;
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
            if (Array.isArray(a._matchedLegacyFingerprints)) {
              a._matchedLegacyFingerprints.forEach(h => freshHashes.add(h));
            }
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
          const clientCrmHashes = allCrmFreshHashesByClient.get(item.clientName);
          const staleRows = memoryRows.filter(r => {
            if (r.clientName !== item.clientName) return false;
            const isEligibleStatus = (
              r.status === "cached" ||
              r.status === "pending_automation" ||
              r.status === "task" ||
              (item.category === "discrepancy" && r.status === "accepted" && !String(r.ignoreReason || "").trim())
            );
            if (!isEligibleStatus) return false;
            if (r.alertType === item.alertType) {
              return !freshHashes.has(r.fingerprintHash);
            }
            if ((item.alertType === "contractorsDashboardDiscr" || item.alertType === "passThroughDashboardDiscr") && (r.alertType === "expenseDashboardDiscr" || r.alertType === "expense")) {
              return !(clientExpHashes && clientExpHashes.has(r.fingerprintHash));
            }
            if (item.alertType === "invoiceDashboardDiscr" && r.alertType === "invoice") {
              return !freshHashes.has(r.fingerprintHash);
            }
            if ((item.alertType === "crmPipeAppDiscr" || item.alertType === "crmConfAppDiscr") && r.alertType === "crm") {
              return !(clientCrmHashes && clientCrmHashes.has(r.fingerprintHash));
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
                  snap.autoResolvedReason = "Underlying alert condition no longer detected";
                  updatedSnapshot = JSON.stringify(snap);
                } catch (e) { }
              } else if (stale.status === "accepted") {
                try {
                  const snap = JSON.parse(stale.dataSnapshot || "{}");
                  snap.wasAccepted = true;
                  if (!snap.actionedAt) snap.actionedAt = stale.lastSeen || new Date().toISOString();
                  updatedSnapshot = JSON.stringify(snap);
                } catch (e) { }
              }

              const newStatus = stale.status === "task" ? "task_resolved" : "auto_resolved";

              await updateAlertMemoryRow(sheets, acIdSweep, stale.rowIndex, {
                ...stale,
                status: newStatus,
                lastRechecked: new Date().toISOString(),
                dataSnapshot: updatedSnapshot,
                ...(stale.status === "accepted" ? { preserveLastSeen: true } : {}),
              }, { skipPulseAlertsMirror: true });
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
            const firstSeen = pRow.firstSeen ? new Date(pRow.firstSeen).getTime() : null;
            const detectedAt = snap.detectedAt ? new Date(snap.detectedAt).getTime() : (firstSeen || Date.now());
            const newStatus = evaluateAutomationStatus_(item.alertType, item.category, clientMeta, detectedAt, firstSeen);

            if (newStatus === "cached") {
              try {
                await updateAlertMemoryRow(sheets, acIdSweep, pRow.rowIndex, {
                  ...pRow,
                  alertType: item.alertType,
                  status: "cached",
                  lastRechecked: new Date().toISOString(),
                  preserveHandledStatus: true,
                }, { skipPulseAlertsMirror: true });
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
              if (Array.isArray(alert._matchedLegacyFingerprints) && alert._matchedLegacyFingerprints.includes(r.fingerprintHash)) {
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

            // Priority: Handled (accepted/ignored/task) > Active (cached/pending_automation) > Inactive (auto_resolved/superseded/task_resolved),
            // then exact fingerprint/alertKey match > fallback legacy match.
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
              if (s === "accepted" || s === "ignored" || s === "task") return 3;
              if (s === "cached" || s === "pending_automation") return 2;
              return 1;
            };
            candidateMatches.sort((a, b) => {
              const pd = statusPriority(b.status) - statusPriority(a.status);
              if (pd !== 0) return pd;
              const exactDiff = (isExactMemoryMatch(b) ? 1 : 0) - (isExactMemoryMatch(a) ? 1 : 0);
              if (exactDiff !== 0) return exactDiff;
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
                    }, { skipPulseAlertsMirror: true });
                    dup.status = "superseded";
                    console.log(`  🧹 SUPPRESSED duplicate cached row ${dup.rowIndex} for ${item.clientName} (authoritative row is ${exRow.rowIndex} ${exRow.status})`);
                  } catch (e) { }
                }
              }
            }

            const { _fingerprint, _legacyFingerprint, _matchedLegacyFingerprints, ...alertForSnapshot } = alert;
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
                    timestamp: detectedAtIso,
                    text: "[Auto-reopened] Underlying alert condition detected again.",
                    system: true,
                  });
                  snap.furtherNotes = furtherNotes;
                  snap.detectedAt = detectedAtIso;

                  await updateAlertMemoryRow(sheets, acIdSweep, exRow.rowIndex, {
                    ...exRow,
                    _previousFingerprintHash: exRow.fingerprintHash,
                    fingerprintHash: alert._fingerprint,
                    status: "task",
                    alertSummary: summary,
                    lastRechecked: detectedAtIso,
                    dataSnapshot: JSON.stringify(snap)
                  }, { skipPulseAlertsMirror: true });
                  exRow.status = "task";
                  exRow.fingerprintHash = alert._fingerprint;
                  await redisClient.del("triage_tasks_cache").catch(() => { });
                  flagsRaised++;
                  console.log(`  🔄 REVIVED auto-resolved task for ${item.clientName}: ${summary}`);
                  raisedDetail.push({ clientName: item.clientName, flagKey: item.alertType, status: "task_reopened" });
                  continue;
                } else {
                  // Only write when migrating a changed fingerprint hash; never bump lastSeen on routine sweeps.
                  if (alert._fingerprint && exRow.fingerprintHash !== alert._fingerprint) {
                    let mergedSnap = {};
                    try { mergedSnap = JSON.parse(exRow.dataSnapshot || "{}"); } catch (e) { }
                    if (!mergedSnap.actionedAt && !mergedSnap.resolvedAt && exRow.lastSeen) {
                      mergedSnap.resolvedAt = exRow.lastSeen;
                    }
                    // Preserve manually resolved task status & metadata (taskKey, resolvedAt, taskNotes, etc.)
                    await updateAlertMemoryRow(sheets, acIdSweep, exRow.rowIndex, {
                      ...exRow,
                      _previousFingerprintHash: exRow.fingerprintHash,
                      fingerprintHash: alert._fingerprint,
                      status: "task_resolved",
                      lastRechecked: detectedAtIso,
                      dataSnapshot: JSON.stringify(mergedSnap),
                      preserveLastSeen: true,
                    }, { skipPulseAlertsMirror: true });
                    exRow.fingerprintHash = alert._fingerprint;
                    exRow.dataSnapshot = JSON.stringify(mergedSnap);
                    exRow.lastRechecked = detectedAtIso;
                  }
                  continue;
                }
              }

              // Case 2: Auto-resolved regular alert that returned (never revive alerts that have an ignore reason)
              if ((exRow.status === "auto_resolved" || exRow.status === "superseded") && !exRow.ignoreReason) {
                const clientMeta = clientMetaMap.get(item.clientName);
                const newStatus = evaluateAutomationStatus_(item.alertType, item.category, clientMeta, new Date(detectedAtIso).getTime(), null);
                let prevSnapForNotes = {};
                try { prevSnapForNotes = JSON.parse(exRow.dataSnapshot || "{}"); } catch (e) { }
                const revivedSnapshot = { ...alertForSnapshot };
                if (Array.isArray(prevSnapForNotes.furtherNotes) && prevSnapForNotes.furtherNotes.length > 0) {
                  revivedSnapshot.furtherNotes = prevSnapForNotes.furtherNotes;
                }
                if (prevSnapForNotes.taskNote && !/^Snoozed\s*\(/i.test(String(prevSnapForNotes.taskNote))) {
                  revivedSnapshot.taskNote = prevSnapForNotes.taskNote;
                }

                await updateAlertMemoryRow(sheets, acIdSweep, exRow.rowIndex, {
                  ...exRow,
                  _previousFingerprintHash: exRow.fingerprintHash,
                  fingerprintHash: alert._fingerprint,
                  status: newStatus,
                  alertSummary: summary,
                  lastRechecked: detectedAtIso,
                  dataSnapshot: JSON.stringify(revivedSnapshot)
                }, { skipPulseAlertsMirror: true });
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
                let revivalChanges = [];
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
                  const evalRes = evaluateProactiveAcceptedSituationChange_(alert, oldSnap, { isLegacyMatch });
                  situationChanged = evalRes.situationChanged;
                  revivalChanges = evalRes.changes;
                }

                if (situationChanged) {
                  const clientMeta = clientMetaMap.get(item.clientName);
                  const newStatus = evaluateAutomationStatus_(item.alertType, item.category, clientMeta, new Date(detectedAtIso).getTime(), null);
                  const prevIgnore = await findPreviousIgnoreReason(memoryRows, alert);
                  alertForSnapshot.previousIgnoreReason = prevIgnore || (exRow.ignoreReason ? { ignoreReason: exRow.ignoreReason, changeReason: "underlying data updated" } : null);
                  if (item.category === "proactive" && exRow.status === "accepted") {
                    const prevAckAt = oldSnap.actionedAt || oldSnap.resolvedAt || exRow.lastSeen || "";
                    const prevAckBy = oldSnap.actionedByName || oldSnap.actionedByEmail || "";
                    const rawReason = revivalChanges.length > 0 ? revivalChanges.join("; ") : "Underlying figures changed";
                    const changeReason = rawReason.charAt(0).toUpperCase() + rawReason.slice(1);
                    alertForSnapshot.previousAckInfo = {
                      acknowledgedAt: prevAckAt,
                      acknowledgedBy: prevAckBy,
                      changeReason,
                    };
                  }
                  await updateAlertMemoryRow(sheets, acIdSweep, exRow.rowIndex, {
                    ...exRow,
                    _previousFingerprintHash: exRow.fingerprintHash,
                    fingerprintHash: alert._fingerprint,
                    status: newStatus,
                    alertSummary: summary,
                    lastRechecked: detectedAtIso,
                    dataSnapshot: JSON.stringify(alertForSnapshot)
                  }, { skipPulseAlertsMirror: true });
                  exRow.status = newStatus;
                  exRow.fingerprintHash = alert._fingerprint;
                  flagsRaised++;
                  raisedDetail.push({ clientName: item.clientName, flagKey: item.alertType, status: "revived" });
                  console.log(`  🔄 REVIVED accepted alert for ${item.clientName} (${item.alertType}) due to changed or unverified situation: ${alert._fingerprint} -> ${newStatus}`);
                  continue;
                }

                if (exRow.fingerprintHash !== alert._fingerprint) {
                  let mergedSnap = { ...alertForSnapshot };
                  try {
                    const existingSnap = JSON.parse(exRow.dataSnapshot || "{}");
                    mergedSnap = {
                      ...existingSnap,
                      ...alertForSnapshot,
                      ...(existingSnap.detectedAt ? { detectedAt: existingSnap.detectedAt } : {}),
                      ...(existingSnap.actionedAt ? { actionedAt: existingSnap.actionedAt } : {}),
                      ...(existingSnap.resolvedAt ? { resolvedAt: existingSnap.resolvedAt } : {}),
                      ...(existingSnap.actionedByEmail ? { actionedByEmail: existingSnap.actionedByEmail } : {}),
                      ...(existingSnap.actionedByName ? { actionedByName: existingSnap.actionedByName } : {}),
                      ...(existingSnap.actionKind ? { actionKind: existingSnap.actionKind } : {}),
                      ...(existingSnap.actionTaken ? { actionTaken: existingSnap.actionTaken } : {}),
                      ...(existingSnap.ignoredAt ? { ignoredAt: existingSnap.ignoredAt } : {}),
                      ...(existingSnap.ignoredByEmail ? { ignoredByEmail: existingSnap.ignoredByEmail } : {}),
                      ...(existingSnap.ignoredByName ? { ignoredByName: existingSnap.ignoredByName } : {}),
                      ...(existingSnap.reviewAfterDate ? { reviewAfterDate: existingSnap.reviewAfterDate } : {}),
                      ...(Array.isArray(existingSnap.furtherNotes) && existingSnap.furtherNotes.length > 0 ? { furtherNotes: existingSnap.furtherNotes } : {}),
                      ...(existingSnap.taskNote ? { taskNote: existingSnap.taskNote } : {}),
                    };
                    if (exRow.status === "accepted" && !mergedSnap.actionedAt && !mergedSnap.resolvedAt && exRow.lastSeen) {
                      mergedSnap.actionedAt = exRow.lastSeen;
                    }
                    if (exRow.status === "ignored" && !mergedSnap.ignoredAt && exRow.lastSeen) {
                      mergedSnap.ignoredAt = exRow.lastSeen;
                    }
                  } catch (e) { }
                  await updateAlertMemoryRow(sheets, acIdSweep, exRow.rowIndex, {
                    ...exRow,
                    _previousFingerprintHash: exRow.fingerprintHash,
                    fingerprintHash: alert._fingerprint,
                    lastRechecked: detectedAtIso,
                    dataSnapshot: JSON.stringify(mergedSnap),
                    preserveLastSeen: true,
                  }, { skipPulseAlertsMirror: true });
                  exRow.fingerprintHash = alert._fingerprint;
                  exRow.dataSnapshot = JSON.stringify(mergedSnap);
                  console.log(`  🏷️ Migrated ${exRow.status} alert hash for ${item.clientName}: ${alert._fingerprint}`);
                }
                continue;
              }

              // Case 4: Already active (cached, task/snoozed, pending_automation)
              let oldSnap = {};
              try { oldSnap = JSON.parse(exRow.dataSnapshot || "{}"); } catch (e) { }
              const preservedDetectedAt = oldSnap.detectedAt || detectedAtIso;
              const snapshotToSave = { ...alertForSnapshot, detectedAt: preservedDetectedAt };
              if (oldSnap._pipelineChecked) snapshotToSave._pipelineChecked = true;
              if (Array.isArray(oldSnap.furtherNotes) && oldSnap.furtherNotes.length > 0) {
                snapshotToSave.furtherNotes = oldSnap.furtherNotes;
              }
              if (oldSnap.taskNote && !/^Snoozed\s*\(/i.test(String(oldSnap.taskNote))) {
                snapshotToSave.taskNote = oldSnap.taskNote;
              }
              if (oldSnap.previousAckInfo && !snapshotToSave.previousAckInfo) {
                snapshotToSave.previousAckInfo = oldSnap.previousAckInfo;
              }

              // Check if a snoozed alert ("task") has reached its snooze expiry time (or has no snooze date)
              let nextStatus = exRow.status;
              let preserveHandled = true;
              if (exRow.status === "task") {
                const snoozeMs = oldSnap.snoozedUntil ? Date.parse(oldSnap.snoozedUntil) : NaN;
                const isExpiredSnooze = !oldSnap.snoozedUntil || (Number.isFinite(snoozeMs) && snoozeMs <= Date.now());
                if (isExpiredSnooze) {
                  nextStatus = "cached";
                  preserveHandled = false;
                  const notesArr = Array.isArray(snapshotToSave.furtherNotes) ? [...snapshotToSave.furtherNotes] : [];
                  notesArr.push({
                    timestamp: detectedAtIso,
                    text: "Snooze expired — returned to active alerts.",
                    system: true,
                  });
                  snapshotToSave.furtherNotes = notesArr;
                }
              }

              let newSnapshotStr;
              if (exRow.status === "task" && nextStatus === "task") {
                newSnapshotStr = JSON.stringify({ ...oldSnap, ...snapshotToSave });
              } else {
                newSnapshotStr = JSON.stringify(snapshotToSave);
              }

              const hashNeedsMigration = exRow.fingerprintHash !== alert._fingerprint;
              const typeNeedsMigration = exRow.alertType !== item.alertType;
              const statusNeedsWake = nextStatus !== exRow.status;
              const isStaleSummaryChanged =
                (item.alertType === "invoiceStaleUnsentChanges" || item.alertType === "expenseUnreconGaps") &&
                exRow.alertSummary !== summary;
              if (statusNeedsWake || exRow.dataSnapshot !== newSnapshotStr || exRow.alertSummary !== summary || hashNeedsMigration || typeNeedsMigration) {
                try {
                  await updateAlertMemoryRow(sheets, acIdSweep, exRow.rowIndex, {
                    ...exRow,
                    _previousFingerprintHash: exRow.fingerprintHash,
                    alertType: item.alertType,
                    fingerprintHash: alert._fingerprint,
                    alertSummary: summary,
                    status: nextStatus,
                    ...(isStaleSummaryChanged ? { cachedOptionsJSON: "" } : {}),
                    dataSnapshot: newSnapshotStr,
                    lastRechecked: detectedAtIso,
                    preserveHandledStatus: preserveHandled,
                  }, { skipPulseAlertsMirror: true });
                  exRow.status = nextStatus;
                  exRow.alertType = item.alertType;
                  exRow.fingerprintHash = alert._fingerprint;
                  exRow.alertSummary = summary;
                  if (isStaleSummaryChanged) exRow.cachedOptionsJSON = "";
                  exRow.dataSnapshot = newSnapshotStr;
                  if (statusNeedsWake) {
                    alertsWoken++;
                    await redisClient.del("triage_tasks_cache").catch(() => { });
                    raisedDetail.push({ clientName: item.clientName, flagKey: item.alertType, status: "snooze_expired" });
                    console.log(`  ⏰ Snooze expired — woke alert for ${item.clientName}: ${exRow.fingerprintHash}`);
                  } else {
                    console.log(`  🔄 Updated active alert for ${item.clientName}: ${exRow.fingerprintHash}`);
                  }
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
            const appendedRow = await appendAlertMemoryRow(sheets, acIdSweep, newRow, { skipPulseAlertsMirror: true });
            memoryRows.push(appendedRow || newRow);
            const appendedClaimKey = getMemoryClaimKey(appendedRow || newRow);
            if (appendedClaimKey) claimedMemoryRowIndices.add(appendedClaimKey);

            if (appendedRow?.status && appendedRow.status !== status && (appendedRow.status === "accepted" || appendedRow.status === "ignored" || appendedRow.status === "task")) {
              console.log(`  🛡️ Skipped raising ${item.clientName} / ${item.alertType} (${alert._fingerprint}) — already handled (${appendedRow.status})`);
              continue;
            }

            // Transition any superseded ignored rows for the exact same entity to "superseded"
            // so stale ignored Draft rows do not linger alongside the newly raised alert.
            try {
              const excludeFps = new Set(currentItemFingerprints);
              if (alert._fingerprint) excludeFps.add(alert._fingerprint);
              if (alert._legacyFingerprint) excludeFps.add(alert._legacyFingerprint);
              if (Array.isArray(alert._matchedLegacyFingerprints)) {
                for (const h of alert._matchedLegacyFingerprints) {
                  if (h) excludeFps.add(h);
                }
              }
              const supersededIgnoredRows = findSupersededIgnoredMemoryRows(
                memoryRows,
                {
                  ...alert,
                  clientName: item.clientName,
                  flagType: item.alertType,
                  alertType: item.alertType,
                },
                { excludeFingerprints: excludeFps }
              );
              for (const supRow of supersededIgnoredRows) {
                try {
                  await updateAlertMemoryRow(sheets, acIdSweep, supRow.rowIndex, {
                    ...supRow,
                    status: "superseded",
                    lastRechecked: detectedAtIso,
                    preserveLastSeen: true,
                  }, { skipPulseAlertsMirror: true });
                  supRow.status = "superseded";
                  const supClaimKey = getMemoryClaimKey(supRow);
                  if (supClaimKey) claimedMemoryRowIndices.add(supClaimKey);
                  console.log(`  🧹 SUPERSEDED ignored row ${supRow.rowIndex} (${supRow.fingerprintHash}) for ${item.clientName} in favour of ${alert._fingerprint}`);
                } catch (supErr) {
                  console.log(`  ⚠️ Failed to supersede ignored row ${supRow.fingerprintHash}: ${supErr.message}`);
                }
              }
            } catch (supLookupErr) {
              console.log(`  ⚠️ Superseded ignore lookup warning for ${item.clientName}/${item.alertType}: ${supLookupErr.message}`);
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

      // Parallel shadow/relational reconciliation into public.pulse_alerts (pre-0061 safe, non-throwing)
      try {
        const sbAlerts = getSupabaseAdmin();
        if (sbAlerts) {
          const [{ checkPulseAlertsSchemaStatus }, { getClientAlertsExecMode, reconcileClientPulseAlerts }] = await Promise.all([
            import("./pulseAlertsSchemaStatus.js"),
            import("./relationalAlertsService.js"),
          ]);
          const alertsSchema = await checkPulseAlertsSchemaStatus(sbAlerts);
          if (alertsSchema.alertsTableReady) {
            const itemsByClient = new Map();
            for (const swItem of sweepItems) {
              const cn = String(swItem?.clientName || "").trim();
              if (!cn) continue;
              if (!itemsByClient.has(cn)) itemsByClient.set(cn, []);
              itemsByClient.get(cn).push(swItem);
            }
            for (const cl of clientChunk) {
              if (!cl || cl._sweepFetchFailed) continue;
              const clItems = itemsByClient.get(cl.clientName) || [];
              if (clItems.length === 0 && cl._hasActiveCrm) continue;
              const sbCtxCl = await resolveSupabaseSheetContext({
                clientName: cl.clientName,
                spreadsheetId: cl.masterSheetId,
              }).catch(() => null);
              if (!sbCtxCl?.clientId) continue;
              const mode = getClientAlertsExecMode(sbCtxCl);
              if (mode === "legacy") continue;
              try {
                await reconcileClientPulseAlerts(sbAlerts, {
                  clientId: sbCtxCl.clientId,
                  clientName: sbCtxCl.clientName || cl.clientName,
                  sweepItems: clItems,
                  hasActiveCrm: Boolean(cl._hasActiveCrm),
                  clientMeta: clientMetaMap.get(cl.clientName) || null,
                  includeUncappedAdditions: clItems.some((it) => it?.alertType === "salary_forecast_in_actual_month"),
                });
              } catch (clShadowErr) {
                console.warn(`  ⚠️ [pulse_alerts shadow reconcile: ${cl.clientName}] warning:`, clShadowErr?.message || clShadowErr);
                await import("./alertsParityWatchdogService.js")
                  .then(({ notifyShadowAlertsRuntimeError }) =>
                    notifyShadowAlertsRuntimeError({
                      clientName: sbCtxCl.clientName || cl.clientName,
                      source: "triage_sweep_reconcile",
                      errorMessage: clShadowErr?.message || String(clShadowErr),
                    })
                  )
                  .catch(() => {});
              }
            }
          }
        }
      } catch (shadowAlertErr) {
        console.warn("  ⚠️ [pulse_alerts shadow reconcile] warning:", shadowAlertErr?.message || shadowAlertErr);
      }
    }

    const cumulativeErrors = priorErrors + errors;
    const cumulativeChecked = priorClientsChecked + clientsChecked;

    if (hasMore) {
      await writeSweepRunProgress_(acIdSweep, {
        startedAt: sweepStart,
        nextIdx,
        clientsChecked: cumulativeChecked,
        errors: cumulativeErrors,
        errorDetails: sweepErrorDetails.slice(0, 15),
      });
    } else {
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
      await clearSweepRunProgress_(acIdSweep);
      await recordSweepRunTelemetry({
        startedAt: sweepStart,
        completedFullSweep: true,
        clientsChecked: cumulativeChecked,
        expectedClients: activeLiveClientCount,
        errorsCount: cumulativeErrors,
        errorDetails: sweepErrorDetails,
        categoriesRun: categoriesRunStr,
      });
      try {
        const { collectAndPersistAlertsBurnInTelemetry } = await import("./alertsParityWatchdogService.js");
        await collectAndPersistAlertsBurnInTelemetry({ triggerSource: "post_sweep" });
      } catch (apErr) {
        console.warn("  ⚠️ [post-sweep alerts parity] warning:", apErr?.message || apErr);
      }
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
        const nextBatchNum = Math.floor(nextIdx / CHUNK_SIZE) + 1;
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
          chunkSize: CHUNK_SIZE,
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
            if (dispatchOutcome.status === 508 && lambdaElapsedMs < IN_LAMBDA_FALLBACK_MAX_MS) {
              console.warn(`⚠️ [Triage Chain] Batch ${nextBatchNum} hit HTTP 508 hop limit (${Math.round(lambdaElapsedMs / 1000)}s elapsed); continuing in-process...`);
              const nextRes = await invokeInProcessHandler_(handleRunFlagSweep, sheets, {
                ...nextSweepPayload,
                _lambdaStartMs: lambdaStartMs,
              }, sweepShared);
              if (!nextRes.data?.success) {
                return res.status(nextRes.statusCode || 500).json(nextRes.data || { success: false, error: `Sweep continuation failed at index ${nextIdx}` });
              }
            } else {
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
            let buildRecovered = false;
            if (dispatchOutcome.status === 508 && lambdaElapsedMs < IN_LAMBDA_FALLBACK_MAX_MS) {
              console.warn(`⚠️ [Triage Chain] build_cached_alert_options hit HTTP 508 (${Math.round(lambdaElapsedMs / 1000)}s elapsed); running Step 2 in-process...`);
              const buildRes = await invokeInProcessHandler_(handleBuildCachedAlertOptions, sheets, {
                action: "build_cached_alert_options",
                secret: incomingSweepSecret,
                automationCommanderSheetId: acIdSweep,
                chain: true,
                buildBatch: 1,
                bypassToken: effectiveBypass,
                maxDurationMs: Math.max(30000, IN_LAMBDA_FALLBACK_MAX_MS - lambdaElapsedMs),
              }).catch(() => null);
              buildRecovered = Boolean(buildRes?.data?.success);
            }
            if (!buildRecovered) {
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
    }

    return res.status(200).json({ success: true, clientsChecked, flagsRaised, errors, alertsDelayed, alertsWoken, elapsedSeconds: elapsedS, raisedDetail, errorDetails: sweepErrorDetails.slice(0, 15), hasMore, nextIdx });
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
    await clearSweepRunProgress_(acIdSweep);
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

export function isCachedDiscrepancyRowPendingRebuild_(r) {
  if (!r || (r.status !== "cached" && r.status !== "pending_automation") || r.category !== "discrepancy") {
    return false;
  }
  if (Object.prototype.hasOwnProperty.call(AUTOLOG_TYPE_PATTERNS, r.alertType)) {
    return false;
  }
  if (!r.cachedOptionsJSON) return true;

  let parsed = null;
  try {
    parsed = JSON.parse(r.cachedOptionsJSON);
  } catch (e) {
    return true;
  }
  if (!Array.isArray(parsed)) return true;

  if (isMissingItemAlertForPipelineCheck_(r) && hasPipelineOrEmptyMissingOptions_(parsed)) {
    return true;
  }
  if (parsed.length > 0 && parsed.every(o => !o || !o.title)) {
    return true;
  }

  let snap = {};
  try {
    snap = JSON.parse(r.dataSnapshot || "{}");
  } catch (_) {
    snap = {};
  }

  const at = String(r.alertType || "");
  const isInv = at === "invoiceDashboardDiscr" || at === "invoice" || at.startsWith("invoice");
  const hasSnapFlags = Array.isArray(snap?.data?.flags);
  const isInvMismatch = isInv && hasSnapFlags && String(snap.data.flags[0] || "").trim() !== "1";
  const isDupInvoice = isInv && Boolean(
    snap?.isDuplicateInvoice ||
    String(snap?.data?.flags?.[4] || "").trim() === "1" ||
    (Array.isArray(snap?.spreadsheetItems) && snap.spreadsheetItems.length > 1)
  );
  const isCreditNote = isInv && (isCreditNoteAlert(snap) || /^credit note\b/i.test(String(r.alertSummary || "").trim()));
  const isCrmMismatch = (at.startsWith("crm") || at === "crm" || snap?.type === "crm") && snap?.subType === "field_mismatch";
  const isExp = at === "contractorsDashboardDiscr" || at === "passThroughDashboardDiscr" || at === "expenseDashboardDiscr" || at === "expense";
  const isExpMismatch = isExp && hasSnapFlags && String(snap.data.flags[0] || "").trim() !== "1";

  if (isInvMismatch && !isDupInvoice && (parsed.length < 2 || parsed.length > 3 || !parsed.some(o => o?.matchType === "ignore"))) {
    return true;
  }
  if (isInvMismatch && !isDupInvoice) {
    const isCachedAmtOption = parsed.some(o =>
      o?.matchType === "existing_job" &&
      Array.isArray(o.recommendedActions) &&
      o.recommendedActions.some(a => /\bwrite\s+[\d.,]+\s+to\s+(?:AP|AW|BD)\d+\b/i.test(String(a)))
    );
    if (isCachedAmtOption && !parsed.some(o => o?.revenueMatchChecked === true)) return true;

    const isCachedVatOption = parsed.some(o =>
      /\bvat\b/i.test(String(o?.title || "")) ||
      (Array.isArray(o?.recommendedActions) && o.recommendedActions.some(a => /\bwrite\s+(?:yes|no)\s+to\s+AI\d+\b/i.test(String(a))))
    );
    if (isCachedVatOption && !parsed.some(o => o?.vatScopeChecked === true)) return true;
  }
  if (isDupInvoice && (
    !parsed.some(o =>
      o?.matchType === "delete" ||
      o?.matchType === "delete_and_update" ||
      o?.rechargedFix === true ||
      String(o?.title || "").includes("Clear invoice") ||
      String(o?.title || "").includes("Clear credit note")
    ) ||
    !parsed.some(o => o?.matchType === "ignore")
  )) {
    return true;
  }
  if (isCrmMismatch && parsed.length !== 2) return true;
  if (isExpMismatch && (parsed.length === 0 || parsed.length > 2)) return true;

  const isStale = parsed.some(opt => {
    const cachedStartDate = String(opt?.matchingDetails?.unmatchedJobSummary?.startDate ?? "").trim();
    if (/^\d{5}(?:\.\d+)?$/.test(cachedStartDate)) return true;
    const title = String(opt.title || "").toLowerCase();
    if (title.includes("no confident automatic match") || (title.includes("manual investigation") && (title.includes("no confident") || title.includes("automatic match")))) return true;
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
    if (isCreditNote) {
      const cnText = `${opt.title || ""} ${opt.explanation || ""} ${opt.actionButtonText || ""}`;
      if (/£-\d/.test(cnText) || (!isInvMismatch && /\binvoice\b/i.test(cnText) && !/\bcredit note\b/i.test(cnText))) return true;
    }
    if (isInvMismatch && !isDupInvoice && (!opt.actionButtonText || String(opt.actionButtonText).includes("Mark as reviewed") || String(opt.actionButtonText).includes("Mark as resolved") || opt.matchType === "info")) return true;
    if (isCrmMismatch && (!opt.actionButtonText || String(opt.actionButtonText).includes("Mark as reviewed") || opt.matchType === "info")) return true;
    if (isExpMismatch && (!opt.actionButtonText || String(opt.actionButtonText).includes("Mark as reviewed") || opt.matchType === "info")) return true;
    return false;
  });

  return isStale;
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

  const execControls = await getGlobalExecutionControls({ bypassCache: true });
  if (!execControls.alertSweepsEnabled) {
    if (req.body?.chain) {
      await setTriageRefreshStatus({ status: "idle", progress: "", updatedAt: Date.now() }, 60).catch(() => { });
    }
    console.log("build_cached_alert_options: Skipping because global Alert sweeps toggle is off.");
    return res.status(200).json({
      success: true,
      skipped: true,
      pausedByGlobalControl: true,
      processed: 0,
      built: 0,
      notFound: 0,
      errors: 0,
      elapsedSeconds: "0.0",
      hasMore: false,
    });
  }

  const buildStart = Date.now();
  try {
    await ensureAlertMemoryTab(sheets, acIdBuild);
    const memoryRows = await readAlertMemory(sheets, acIdBuild, { bypassCache: true });

    const pending = memoryRows.filter(isCachedDiscrepancyRowPendingRebuild_);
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
    const sharedDataByClient = new Map();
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

        let sharedData = sharedDataByClient.get(clientName);
        if (!sharedData) {
          console.log(`  📊 Fetching shared sheet data for ${clientName} to prevent 429 errors...`);
          sharedData = {};
          try {
            const optSbCtx = await resolveSupabaseSheetContext({
              clientName,
              spreadsheetId: client.clientSheetId || client.masterSheetId,
            }).catch(() => null);
            if (
              optSbCtx?.clientId &&
              (optSbCtx.phase9CalcMode === "pure_relational" ||
                (optSbCtx.clientMode === "supabase" &&
                  optSbCtx.jobsMode === "relational" &&
                  (optSbCtx.jobsReadMode === "relational" || optSbCtx.proactiveExecMode === "relational")))
            ) {
              const relJobsBundle = await preloadClientRelationalJobsBundle(optSbCtx, {
                includeConfirmed: true,
                includePipeline: true,
              });
              if (optSbCtx.stage1ReadMode === "pure_entity") {
                const { buildTypedJobReadRecordsFromBundle, buildCompatRowArrayFromTypedRecords } = await import("./relationalJobReadService.js");
                sharedData.confirmedDataWide = buildCompatRowArrayFromTypedRecords(
                  buildTypedJobReadRecordsFromBundle(relJobsBundle, "Confirmed", { maxColLimit: 107 })
                );
                sharedData.pipelineData = buildCompatRowArrayFromTypedRecords(
                  buildTypedJobReadRecordsFromBundle(relJobsBundle, "Pipeline", { maxColLimit: 107 })
                );
              } else {
                sharedData.confirmedDataWide = buildRelationalFormattedTabRowsFromBundle(relJobsBundle, "Confirmed")?.rows || [];
                sharedData.pipelineData = buildRelationalFormattedTabRowsFromBundle(relJobsBundle, "Pipeline")?.rows || [];
              }
              sharedData.relLookup = relJobsBundle?.relLookup || null;
              console.log(`  ⚡ Loaded formatted relational job options data for ${clientName}`);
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
          sharedDataByClient.set(clientName, sharedData);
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
            const [pipeAlerts, confAlerts] = await Promise.all([
              readCRMCompAlerts(sheets, client.masterSheetId, "Pipeline", ["crmPipeDashDiscr", "crmPipeAppDiscr"], client.masterSheetId),
              readCRMCompAlerts(sheets, client.masterSheetId, "Confirmed", ["crmConfDashDiscr", "crmConfAppDiscr"], client.masterSheetId),
            ]);
            if (!Array.isArray(pipeAlerts) || !Array.isArray(confAlerts)) {
              console.log(`  ⏭ ${clientName}/${alertType}: CRMComp locked/skipped during options build`);
              continue;
            }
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
            const crmReadRes = await readCRMCompAlerts(sheets, client.masterSheetId, mode, pairKey, client.masterSheetId);
            if (!Array.isArray(crmReadRes)) {
              console.log(`  ⏭ ${clientName}/${alertType}: CRMComp locked/skipped during options build`);
              continue;
            }
            currentAlerts = crmReadRes;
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
                ...row, _previousFingerprintHash: row.fingerprintHash, fingerprintHash: match._fingerprint, preserveHandledStatus: true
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
      try {
        const parsed = JSON.parse(r.cachedOptionsJSON);
        if ((parsed?.analysisVersion || 0) < NO_ACTION_ANALYSIS_VERSION) {
          return true;
        }
        if ((r.alertType === "crmCopiedConfChecked" || r.alertType === "crmCopiedConfUnchecked" || r.alertType === "invoiceStaleUnsentChanges") &&
          Array.isArray(parsed?.results) && parsed.results.length > 0) {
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
