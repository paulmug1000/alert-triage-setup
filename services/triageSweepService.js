// Split module from triageEngine.js (triageSweepService.js)

import { createHash } from "crypto";
import { waitUntil } from "@vercel/functions";
import { extractSheetIdFromUrl, getSheetsClient, withRetry } from "./sheetsClient.js";
import { buildAlertFingerprint, ensureAlertMemoryTab, readAlertMemory, queryAlertMemoryTargeted, readHandledAlertHashes, updateAlertMemoryRow, deleteAlertMemoryRows, compactAlertMemory, replaceHandledAlertHashesCache, findPreviousIgnoreReason } from "./alertMemory.js";
import { loadIgnoredAccountingItemsForClient } from "./ignoredAccountingItemsService.js";
import { buildIgnoredItemsLookup, findIgnoredAccountingItemMatch } from "../utils/ignoredAccountingItemsHelpers.js";
import { parseAutoLogTimestampMs_ } from "./proactiveChecks.js";
import { checkAllGASLocks, setCRMMode, buildInvFromAppMetaMap, lookupInvFromAppMeta, matchInvoiceRowByNumberAndRule, normalizeAccountingInvoiceDbRow } from "./sharedHelpers.js";
import { redisClient } from "./redisClient.js";
import { logPrecomputeRun } from "./systemLogs.js";
import { matchesClientName, isPipelineJobSuppressed, hasActiveCrmIntegration, resolveCanonicalOAuthHost, DEFAULT_STALE_PUSH_DAYS, parseStalePushDays, normalizeAlertNotesFromSnapshot, isRetiredAlertType, detectCrmCopiedDeleteSourceTab } from "../utils/helpers.js";
import { safeCompareSecret } from "./authService.js";
import { getCanonicalAcSheetId } from "./userPermissions.js";
import { toSerialOrNull, edateSerial } from "./utils/sheetPrimitives.js";
import { formatCellForDisplay } from "./utils/sheetValueUtils.js";
import { getSupabaseAdmin, isSupabaseControlPlaneActive } from "./supabaseClient.js";
import { loadClientCrmOverrides } from "./crmOverridesService.js";
import { normalizeOverrideProjectCode, resolveEffectiveCrmRuleList } from "../utils/crmSyncPermissions.js";
import { getGlobalExecutionControls } from "./globalExecutionControlsService.js";
import { loadTenantKeyInfo } from "./tenantKeyInfoService.js";
import { loadTenantConnectorConfig } from "./stage6SchemaStatus.js";
import { readRelationalSequenceLocksForClient } from "./automators/sequenceLockService.js";
import { resolveSupabaseSheetContext } from "./masterEngineService.js";
import { ensureFreshMasterComparisons } from "./masterSyncEngine.js";
import { loadRelationalDiscrepancies } from "./relationalComparisonEngine.js";
import { setTriageRefreshStatus, PRECOMPUTED_KEY, readPrecomputedCache, writePrecomputedClientShard, buildInvCompSummary, classifyExpenseCategory, buildDirCompSummary, readAutoUpdatesClientRows_, getExcludedClientNamesSet, AUTOLOG_TYPE_PATTERNS, isValidFrequency, FLAG_NAMES, writePrecomputedCache, isMissingExpenseDiscrepancyAlert } from "./triageShared.js";
import { handleRunFlagSweep } from "./triageFlagSweepRunnerService.js";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/triageSweepService.js must never run in browser code.");
}

// Split module from triageEngine.js (triageSweepService.js)

export const PROACTIVE_REVIVAL_NUMERIC_TOLERANCE = 1.00;
export const SUB_ZERO_REVIVAL_MIN_WORSENING_ABS = 2500;
export const SUB_ZERO_REVIVAL_MIN_WORSENING_PCT = 0.20;

const PROACTIVE_NUMERIC_REVIVAL_FIELDS = [
  { key: "revenue", label: "revenue" },
  { key: "totalInvoiced", label: "invoiced total" },
  { key: "directCosts", label: "direct cost budget" },
  { key: "totalExpenses", label: "recorded expenses" },
  { key: "uninvoicedAmount", label: "uninvoiced amount" },
  { key: "unreceivedAmount", label: "unreceived amount" },
  { key: "childExp", label: "child expenses" },
  { key: "expectedForRow", label: "expected total" },
  { key: "shortfall", label: "tax pot shortfall" },
  { key: "worstBalance", label: "lowest projected cash balance" },
  { key: "remainingCredit", label: "unallocated credit balance" },
  { key: "amount", label: "unreconciled gap amount" },
  { key: "balanceAmount", label: "remaining part-paid balance" },
  { key: "forecastEmployerCost", label: "forecast employer cost" },
  { key: "maxAbsVariance", label: "accounting cross-check variance" },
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
    if (key === "worstBalance") {
      if (Number.isFinite(newNum) && Number.isFinite(oldNum)) {
        // Only resurface when the projected trough gets materially MORE negative;
        // never resurface on balance improvements or routine forecast jitter.
        const worsening = oldNum - newNum;
        const minWorsening = Math.max(
          SUB_ZERO_REVIVAL_MIN_WORSENING_ABS,
          Math.abs(oldNum) * SUB_ZERO_REVIVAL_MIN_WORSENING_PCT
        );
        if (worsening >= minWorsening) {
          changes.push(`${label} worsened from ${fmtProactiveGbp_(oldNum)} to ${fmtProactiveGbp_(newNum)}`);
        }
      }
      continue;
    }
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

  const effAlertType = String(
    safeAlert.alertType ?? safeAlert.metadata?.alertType ?? safeOld.alertType ?? safeOld.metadata?.alertType ?? ""
  ).trim();
  const hasSubZeroShape =
    effAlertType === "sub_zero_cash_dip" ||
    safeAlert.dipsEvenWithPipeline !== undefined ||
    safeAlert.metadata?.dipsEvenWithPipeline !== undefined;
  if (hasSubZeroShape) {
    const newIncl = safeAlert.dipsEvenWithPipeline ?? safeAlert.metadata?.dipsEvenWithPipeline;
    const oldIncl = safeOld.dipsEvenWithPipeline ?? safeOld.metadata?.dipsEvenWithPipeline;
    if (oldIncl === false && newIncl === true) {
      changes.push("projected cash balance now dips below zero even including weighted pipeline");
    }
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
  clientName = undefined,
  autoLogType = undefined,
  activeEntries = [],
  delayDays = DEFAULT_STALE_PUSH_DAYS,
  existingMemoryRows = [],
  nowMs = Date.now(),
} = {}) {
  const effectiveDelay = parseStalePushDays(delayDays, DEFAULT_STALE_PUSH_DAYS);
  const stripRowFromSlotKey_ = (k) => String(k || "").replace(/\|row:\d+/g, "");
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

  const strippedGroupCounts = new Map();
  for (const k of groups.keys()) {
    const sk = stripRowFromSlotKey_(k);
    strippedGroupCounts.set(sk, (strippedGroupCounts.get(sk) || 0) + 1);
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

    let matchingRows = (existingMemoryRows || []).filter(
      (r) =>
        r &&
        r.clientName === clientName &&
        r.alertType === autoLogType &&
        (r.fingerprintHash === slotFingerprint || groupLegacyHashes.has(r.fingerprintHash))
    );
    // B06a-04: Row-shift fallback when no exact row-bound match exists, strictly gated
    // to unambiguous single-row groups so multi-row retainer slots (Cat27.6) stay distinct.
    if (matchingRows.length === 0) {
      const strippedKey = stripRowFromSlotKey_(slotKey);
      if (strippedKey !== slotKey && strippedGroupCounts.get(strippedKey) === 1) {
        const candidates = (existingMemoryRows || []).filter((r) => {
          if (!r || r.clientName !== clientName || r.alertType !== autoLogType || !r.alertSummary) return false;
          const memSlotKey = extractStaleAlertSlotKey_(autoLogType, r.alertSummary);
          return stripRowFromSlotKey_(memSlotKey) === strippedKey;
        });
        const distinctMemSlots = new Set(
          candidates.map((r) => extractStaleAlertSlotKey_(autoLogType, r.alertSummary))
        );
        if (candidates.length > 0 && distinctMemSlots.size <= 1) {
          matchingRows = candidates;
        }
      }
    }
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
  reqBody = /** @type {Record<string, any>} */ ({}),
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
      const existingPre = await readPrecomputedCache({ bypassMemory: true }).catch(() => null);
      if (existingPre?.noActionAnalysisResults) existingNoActionAnalysis = existingPre.noActionAnalysisResults;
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
            ? buildInvFromAppMetaMap(cachedInvFromApp, invFormatRuleRel, {
                accountingTool: tki?.accounting_tool || "",
              })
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
          const isMissingInvAutoMatchExcluded = String(invDiscCfg.missingInvoice || "").trim().toLowerCase() === "exclude";
          const ignoredLookupRuleRel = String(tki?.automation_config?.invoiceNumberFormatting || invFormatRuleRel || "").trim();
          const ignoredInvLookup = buildIgnoredItemsLookup(ignoredInvRows, "invoice", ignoredLookupRuleRel);
          const relAlerts = [];
          for (const dRow of invDisc?.rows || []) {
            const f = dRow.discrepancy_flags || {};
            const effMissing = Boolean(f.missing) && !isInvRuleIgnore("missingInvoice");
            const effClient = Boolean(f.clientMismatch) && !isInvRuleIgnore("clientMismatch");
            const effAmount = Boolean(f.amountMismatch) && !isInvRuleIgnore("invAmtMismatch");
            const effSentDate = Boolean(f.sentDateMismatch) && !isInvRuleIgnore("sentDateMismatch");
            const effDupInv = Boolean(f.duplicateInvNo) && !isInvRuleIgnore("duplicateInvNo");
            const effPayDate = Boolean(f.payDateMismatch) && !isInvRuleIgnore("fullyPaidMismatch");
            const effStatus = Boolean(f.statusMismatch) && !isInvRuleIgnore("statusMismatch");
            if (!effMissing && !effClient && !effAmount && !effSentDate && !effDupInv && !effPayDate && !effStatus) {
              continue;
            }
            const app = dRow.app_snapshot || {};
            const p = dRow.pulse_snapshot || {};
            if (effMissing && !effClient && !effAmount && !effSentDate && !effDupInv && !effPayDate && !effStatus) {
              const matchedDbForIgn = dRow.accounting_id ? dbInvById.get(dRow.accounting_id) : null;
              if (
                findIgnoredAccountingItemMatch(
                  ignoredInvLookup,
                  {
                    id: dRow.accounting_id,
                    invoiceNo: app.invNo || dRow.entity_key,
                    externalId: matchedDbForIgn?.external_id || "",
                  },
                  ignoredLookupRuleRel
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
              effSentDate ? "1" : "", effDupInv ? "1" : "", effPayDate ? "1" : "", effStatus ? "1" : "",
            ];
            /** @type {any} */
            const alert = {
              type: "invoice",
              sheetName: "InvComp",
              rowNumber: row0 + 1,
              data: { accounting, confirmed, flags },
              flagColumns: flagCols,
              entityMeta: buildDiscrepancyEntityMeta_(dRow, sbCtx.clientId),
              ...(effMissing && isMissingInvAutoMatchExcluded ? { missingInvoiceAutoMatchExcluded: true } : {}),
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
                const detail = normalizeAccountingInvoiceDbRow(matchedDb, {
                  accountingTool: tki?.accounting_tool || "",
                  baseCurrency: tki?.primary_currency || "GBP",
                });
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
                  invoiceType: detail?.type || "",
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
      const hasDiscrepancy = [18, 19, 20, 21, 22, 23, 24].some((idx) => String(row[idx] || "").trim() === "1");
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
            const effDupAppId = Boolean(f.duplicateAppId) && !isExpRuleIgnore("duplicateAppId");
            const effDesc = Boolean(f.descMismatch) && !isExpRuleIgnore("descrMismatch");
            const effNet = Boolean(f.netMismatch) && !isExpRuleIgnore("amountMismatch");
            const effVat = Boolean(f.vatMismatch) && !isExpRuleIgnore("vatMismatch");
            const effRec = Boolean(f.recDateMismatch) && !isExpRuleIgnore("recDateMismatch");
            const effPay = Boolean(f.payDateMismatch) && !isExpRuleIgnore("payDateMismatch");
            const effStatus = Boolean(f.statusMismatch) && !isExpRuleIgnore("statusMismatch");
            if (!effMissing && !effDupAppId && !effDesc && !effNet && !effVat && !effRec && !effPay && !effStatus) {
              continue;
            }
            const app = dRow.app_snapshot || {};
            const p = dRow.pulse_snapshot || {};
            if (effMissing && !effDupAppId && !effDesc && !effNet && !effVat && !effRec && !effPay && !effStatus) {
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
              effMissing ? "1" : "", effDupAppId ? "1" : "", effDesc ? "1" : "", effNet ? "1" : "",
              effVat ? "1" : "", effRec ? "1" : "", effPay ? "1" : "", effStatus ? "1" : "",
            ];
            const sourceType = String(app.sourceType || "").trim();
            /** @type {any} */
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
      const hasDiscrepancy = [40, 41, 42, 43, 44, 45, 46, 47].some((idx) => String(row[idx] || "").trim() === "1");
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
            for (const j of /** @type {any} */ (auxRes)?.data || []) {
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
                    ...[p.projectCode ?? "", p.client ?? "", p.job ?? "", p.revenue ?? "", p.directCosts ?? "", p.startDate ?? "", p.endDate ?? "", p.likelihood ?? "", p.copiedToConfirmed ?? p.projOrRet ?? ""]
                      .map((val, idx) => String(formatCellForDisplay("master", "CRMComp", row0, 40 + idx, val) ?? "")),
                    fmtTextCell(p.leadSource),
                    fmtDateCell(p.dateAdded),
                    fmtTextCell(p.productLine),
                    fmtTextCell(p.projOrRet),
                    fmtTextCell(p.copiedToConfirmed),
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

export async function handleDebugTriageState(req, res, sheets) {
  const { clientName, automationCommanderSheetId: acId } = req.body;
  if (!acId) return res.status(400).json({ success: false, error: "Missing automationCommanderSheetId" });
  try {
    await ensureAlertMemoryTab(sheets, acId);
    const allMemoryRows = clientName
      ? await queryAlertMemoryTargeted(sheets, acId, { clientName })
      : await readAlertMemory(sheets, acId);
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
      .sort((a, b) => new Date(b.lastSeen || 0).getTime() - new Date(a.lastSeen || 0).getTime())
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

    const pre = await readPrecomputedCache({ bypassMemory: true });
    let precompSummary = null;
    if (pre) {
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

    console.log(`debug_triage_state: ${clientMemory.length} AlertMemory rows, precomp=${!!pre}`);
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
        return new Date(b.lastSeen || 0).getTime() - new Date(a.lastSeen || 0).getTime();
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
    const memoryRows = await queryAlertMemoryTargeted(sheets, acId, { statuses: ["ignored"] });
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
    const isSingleClientPrecompute = Boolean(req.body?.singleClientName || req.body?.preserveExistingComputedAt === true);
    let memoryRowsForMerge = null;
    let previousIgnoreRowsForMerge = null;
    let existingHandledMap = {};

    try {
      await ensureAlertMemoryTab(sheets, acIdForMerge);
      existingHandledMap = await readHandledAlertHashes(sheets, acIdForMerge, false);

      const supaActiveForStore = await isSupabaseControlPlaneActive();
      if (supaActiveForStore) {
        if (!isSingleClientPrecompute) {
          const sbCount = getSupabaseAdmin();
          if (sbCount) {
            const [totRes, transRes] = await Promise.all([
              sbCount.from("alert_memory").select("id", { count: "exact", head: true }),
              sbCount.from("alert_memory").select("id", { count: "exact", head: true }).not("status", "in", '("accepted","ignored","task")'),
            ]);
            const totalCount = Number(totRes?.count) || 0;
            const transientCount = Number(transRes?.count) || 0;
            const overThreshold = transientCount > INLINE_COMPACT_TRANSIENT_THRESHOLD || totalCount > INLINE_COMPACT_TOTAL_CEILING;
            if (overThreshold) {
              let shouldRunInlineCompact = false;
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
              if (shouldRunInlineCompact) {
                _lastInlineCompactAtMs = Date.now();
                console.log(
                  `[store_precomputed] Triggering inline compaction (total=${totalCount}, transient=${transientCount})...`
                );
                await compactAlertMemory(sheets, acIdForMerge);
              }
            }
          }
        }
        const singleTargetName = isSingleClientPrecompute && req.body?.singleClientName
          ? String(req.body.singleClientName).trim()
          : "";
        memoryRowsForMerge = await queryAlertMemoryTargeted(sheets, acIdForMerge, {
          ...(singleTargetName ? { clientNames: [singleTargetName] } : {}),
          statuses: ["cached", "task", "task_resolved"],
        });
        const clientsNeedingIgnoreLookup = new Set();
        for (const r of memoryRowsForMerge) {
          if (r?.status === "cached" && r.category === "discrepancy" && r.cachedOptionsJSON && r.clientName) {
            try {
              const snap = JSON.parse(r.dataSnapshot || "{}");
              if (!snap?.previousIgnoreReason) clientsNeedingIgnoreLookup.add(r.clientName);
            } catch {
              clientsNeedingIgnoreLookup.add(r.clientName);
            }
          }
        }
        if (clientsNeedingIgnoreLookup.size > 0) {
          previousIgnoreRowsForMerge = await queryAlertMemoryTargeted(sheets, acIdForMerge, {
            clientNames: [...clientsNeedingIgnoreLookup],
            statuses: ["ignored", "superseded"],
          });
        } else {
          previousIgnoreRowsForMerge = [];
        }
      } else {
        const currentMemoryRows = await readAlertMemory(sheets, acIdForMerge, { bypassCache: true });
        const compactCheck = shouldTriggerInlineAlertMemoryCompaction(currentMemoryRows);
        let shouldRunInlineCompact = false;
        if (compactCheck.shouldCompact && !isSingleClientPrecompute) {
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
        previousIgnoreRowsForMerge = memoryRowsForMerge;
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
          if (!resolvedPreviousIgnore && previousIgnoreRowsForMerge && previousIgnoreRowsForMerge.length > 0) {
            resolvedPreviousIgnore = await findPreviousIgnoreReason(previousIgnoreRowsForMerge, {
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
                "possibleMatchInvoiceNo", "possibleMatchAmount", "possibleMatchSentDate", "possibleMatchConfidence", "possibleMatchConfirmedRow", "possibleMatchVatAmount", "possibleMatchStatus", "possibleMatchCase", "possibleMatchRetainerFeeAmount", "possibleMatchAdjustmentAmount", "possibleMatchAdjustmentSummary",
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
        finalNoActionAlerts = [...mergedNoActionAlerts, ...newNoActionFromMemory].filter(
          (na) => !isRetiredAlertType(na?.flagType || na?.alertType)
        );

        // Precedence rule: "uninvoiced_revenue" and "retainer_invoice" take precedence over "uninvoiced_new_job" for the same job
        const supersededNewJobKeys = new Set();
        for (const a of newProactiveFromMemory) {
          if (a.alertType !== "uninvoiced_revenue" && a.alertType !== "retainer_invoice") continue;
          const sk = /** @type {any} */ (a).stableJobKey || a.metadata?.stableJobKey;
          const jid = /** @type {any} */ (a).jobUuid || a.metadata?.jobUuid;
          if (sk) supersededNewJobKeys.add(`${a.clientName}:::sk:${sk}`);
          if (jid) supersededNewJobKeys.add(`${a.clientName}:::id:${jid}`);
        }
        finalProactiveAlerts = supersededNewJobKeys.size > 0
          ? newProactiveFromMemory.filter(a => {
            if (a.alertType === "uninvoiced_new_job") {
              const sk = /** @type {any} */ (a).stableJobKey || a.metadata?.stableJobKey;
              const jid = /** @type {any} */ (a).jobUuid || a.metadata?.jobUuid;
              if ((sk && supersededNewJobKeys.has(`${a.clientName}:::sk:${sk}`)) || (jid && supersededNewJobKeys.has(`${a.clientName}:::id:${jid}`))) return false;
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
            if (fKey === "crmCopiedConfDelete") {
              if (!storeCrmSubTypesByClient[k]) storeCrmSubTypesByClient[k] = {};
              if (!storeCrmSubTypesByClient[k].crmCopiedConfDelete) {
                storeCrmSubTypesByClient[k].crmCopiedConfDelete = { confirmedRemoved: 0, pipelineRemoved: 0 };
              }
              if (detectCrmCopiedDeleteSourceTab(na) === "Pipeline") {
                storeCrmSubTypesByClient[k].crmCopiedConfDelete.pipelineRemoved += 1;
              } else {
                storeCrmSubTypesByClient[k].crmCopiedConfDelete.confirmedRemoved += 1;
              }
            }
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

    let effectiveComputedAt = computedAt || Date.now();
    let existingPreMeta = {};
    if (req.body?.preserveExistingComputedAt === true && redisClient?.isOpen) {
      try {
        const prevRaw = await redisClient.get("triage_precomputed");
        if (prevRaw) {
          const prevObj = JSON.parse(prevRaw);
          if (prevObj?.computedAt) {
            effectiveComputedAt = prevObj.computedAt;
          }
        }
      } catch {}
      existingPreMeta = {
        lastSingleClientRefreshAt: new Date().toISOString(),
        ...(req.body?.singleClientName ? { lastSingleClientRefreshed: String(req.body.singleClientName).trim() } : {}),
      };
    }

    const precomputedData = {
      computedAt: effectiveComputedAt,
      ...existingPreMeta,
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

    const singleClientShardName =
      isSingleClientPrecompute && req.body?.singleClientName
        ? String(req.body.singleClientName).trim()
        : "";
    if (singleClientShardName) {
      const shardClientEntry =
        finalClientsWithFlags.find((c) => matchesClientName(singleClientShardName, c?.clientName)) || null;
      await writePrecomputedClientShard(
        singleClientShardName,
        {
          alerts: finalAlerts.filter((a) => matchesClientName(singleClientShardName, a?.clientName)),
          noActionAlerts: finalNoActionAlerts.filter((na) => matchesClientName(singleClientShardName, na?.clientName)),
          proactiveAlerts: finalProactiveAlerts.filter((pa) => matchesClientName(singleClientShardName, pa?.clientName)),
          clientFlagEntry: shardClientEntry,
          noActionAnalysisResults: Object.fromEntries(
            Object.entries(aggregatedNoActionResults).filter(([k]) => {
              const sepIdx = k.indexOf("___");
              const cName = sepIdx > 0 ? k.slice(0, sepIdx) : "";
              return matchesClientName(singleClientShardName, cName);
            })
          ),
        },
        { preserveExistingComputedAt: req.body?.preserveExistingComputedAt === true, computedAt: effectiveComputedAt }
      );
    } else {
      const serializedPrecomputed = JSON.stringify(precomputedData);
      await writePrecomputedCache(serializedPrecomputed);
    }

    // Warm up handled hashes map and tasks cache in Redis using rows already in memory!
    if (redisClient?.isOpen && acIdForMerge && memoryRowsForMerge) {
      try {
        const supaActiveForWarm = await isSupabaseControlPlaneActive();
        if (isSingleClientPrecompute && supaActiveForWarm) {
          // Single-client refreshes keep incremental Redis handledMap untouched and merge only this client's tasks
          const tasksList = memoryRowsForMerge.filter(r => r.status === "task" || r.status === "task_resolved");
          let mergedTasks = tasksList;
          if (singleClientShardName) {
            try {
              const prevTasksRaw = await redisClient.get("triage_tasks_cache").catch(() => null);
              if (prevTasksRaw) {
                const prevTasks = JSON.parse(prevTasksRaw);
                if (Array.isArray(prevTasks)) {
                  mergedTasks = [
                    ...prevTasks.filter((t) => !matchesClientName(singleClientShardName, t?.clientName)),
                    ...tasksList,
                  ];
                }
              }
            } catch { }
          }
          await redisClient.set("triage_tasks_cache", JSON.stringify(mergedTasks), { EX: 86400 * 7 });
          console.log(`  ✅ store_precomputed: warmed triage_tasks_cache (${mergedTasks.length} tasks) in Redis (single-client)`);
        } else {
          let handledMap = { ...existingHandledMap };
          if (supaActiveForWarm) {
            const sbWarm = getSupabaseAdmin();
            if (sbWarm) {
              const fullHandled = {};
              const pageSize = 1000;
              for (let off = 0; ; off += pageSize) {
                // bounded-select-ok: paginated loop in 1000-row range slices
                const { data: hRows, error: hErr } = await sbWarm
                  .from("alert_memory")
                  .select("fingerprint_hash, status")
                  .not("status", "in", '("cached","pending_automation")')
                  .order("sheet_row_index", { ascending: true })
                  .order("id", { ascending: true })
                  .range(off, off + pageSize - 1);
                if (hErr || !Array.isArray(hRows) || hRows.length === 0) break;
                for (const hr of hRows) {
                  if (hr.fingerprint_hash && hr.status) fullHandled[hr.fingerprint_hash] = hr.status;
                }
                if (hRows.length < pageSize) break;
              }
              handledMap = fullHandled;
            }
          }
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
        }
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

export { clearSweepRunProgress_, flushAsyncChainDispatch_, invokeInProcessHandler_, readSweepRunProgress_, writeSweepRunProgress_ };

export {
  handleBuildCachedAlertOptions,
  handleRunFlagSweep,
  isCachedDiscrepancyRowPendingRebuild_,
  isExpensePlaceholderStillActive_,
  isInvoicePlaceholderStillActive_,
} from "./triageFlagSweepRunnerService.js";
