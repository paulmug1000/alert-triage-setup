/**
 * ============================================================================
 * PULSE SYSTEM HEALTH WATCHDOG (services/systemHealthWatchdog.js)
 * ============================================================================
 * Lightweight dead-man's switch & pipeline failure detector.
 * Evaluates Redis + Supabase telemetry across:
 *   1. Alert cache freshness (`triage_precomputed.computedAt` <= 90m)
 *   2. Flag sweep errors / incomplete sweeps / stalled refresh status
 *   3. Failed `pulse_execution_logs` runs & overdue `sync_schedules`
 *   4. Scheduled `pg_cron` webhook heartbeat (`<= 75m`)
 *   5. Hourly parity monitor freshness (`<= 180m`)
 *   6. Daily 05:00 UK digest & daily Supabase snapshot completion
 *   7-17. Data integrity, circuit breakers, Stage 5 DAG, bridge capacity
 *   18. Interactive & backend API HTTP 5xx server error ring buffer (`<= 2h`)
 *
 * Emails `WATCHDOG_ALERT_EMAIL` / `DAILY_ALERTS_RECIPIENT` on new or resolved
 * incidents with incident deduplication in `system_config`, and exposes fast
 * cached status to PMA Admins (`getSystemHealthSummary`).
 */

import { getSupabaseAdmin, fetchAllPagedRows } from "./supabaseClient.js";
import { redisClient, ensureRedisConnected } from "./redisClient.js";
import { isClientRecordInSetupMode } from "./masterSyncEngine.js";
import { isEmptyGhostFormulaSlot_ } from "./phase8BridgeLayoutService.js";
import { PHASE9_BURNIN_TELEMETRY_KEY } from "./phase9BurnInWatchdogService.js";
import { ALERTS_BURNIN_TELEMETRY_KEY } from "./alertsParityWatchdogService.js";
import { checkPulseAlertsSchemaStatus } from "./pulseAlertsSchemaStatus.js";
import { checkPhase12Stage2SchemaStatus } from "./phase12SchemaStatus.js";
import { checkStage7SchemaStatus } from "./stage7SchemaStatus.js";
import { getClientAlertsExecMode } from "./relationalAlertsService.js";
import { readSequenceLocksFromFlags, parseSequenceLockTimestampMs, SEQUENCE_LOCK_FORCE_CLEAR_MS } from "./automators/sequenceLockService.js";
import { computeDualFyCalendars } from "./tenantKeyInfoService.js";
import { isVirtualSupabaseSheetId, yieldIfInteractiveTrafficActive_ } from "./masterEngineService.js";
import { GLOBAL_EXECUTION_CONTROLS_KEY, normalizeGlobalExecutionControls } from "./globalExecutionControlsService.js";
import { buildJobContentSignature } from "./crmWriteCircuitBreaker.js";
import { readApi500TelemetryState, evaluateApi500Events_, readUiCrashTelemetryState, evaluateUiCrashEvents_ } from "./apiErrorTelemetryService.js";
import { fetchPaginatedMetricSeriesByScopes } from "./calcEngine/pureRelationalCalcEngine.js";
import {
  countPersistedStatementsVsCalcDrift,
  verifyClientCashflowInvariants,
  verifyClientMetricSeriesVsBridgeTablesParity,
} from "./cashflowInvariantsService.js";
import { auditPhase12Stage4InputsAndBudgetIntegrity, auditPhase12Stage5MasterAndAutomatorsIntegrity, auditPhase12Stage6ReconIntegrity, auditPhase12Stage7EomAndSetupIntegrity, auditPhase12Stage8FirewallAndBridgeHealth } from "./systemHealthNotifierAndStageAudits.js";
import { isActiveClientRow } from "../utils/helpers.js";

if (typeof window !== "undefined") {
  throw new Error("systemHealthWatchdog is server-only.");
}

/**
 * ============================================================================
 * PULSE SYSTEM HEALTH WATCHDOG (services/systemHealthWatchdog.js)
 * ============================================================================
 * Lightweight dead-man's switch & pipeline failure detector.
 * Evaluates Redis + Supabase telemetry across:
 *   1. Alert cache freshness (`triage_precomputed.computedAt` <= 90m)
 *   2. Flag sweep errors / incomplete sweeps / stalled refresh status
 *   3. Failed `pulse_execution_logs` runs & overdue `sync_schedules`
 *   4. Scheduled `pg_cron` webhook heartbeat (`<= 75m`)
 *   5. Hourly parity monitor freshness (`<= 180m`)
 *   6. Daily 05:00 UK digest & daily Supabase snapshot completion
 *   7-17. Data integrity, circuit breakers, Stage 5 DAG, bridge capacity
 *   18. Interactive & backend API HTTP 5xx server error ring buffer (`<= 2h`)
 *
 * Emails `WATCHDOG_ALERT_EMAIL` / `DAILY_ALERTS_RECIPIENT` on new or resolved
 * incidents with incident deduplication in `system_config`, and exposes fast
 * cached status to PMA Admins (`getSystemHealthSummary`).
 */



const PRECOMPUTED_KEY = "triage_precomputed";
const PRECOMPUTED_META_KEY = "triage_precomputed:meta";
const HEALTH_SUMMARY_REDIS_KEY = "pulse:watchdog:health_summary_cache";
const PMA_TRIAGE_REFRESH_STATUS_KEY = "pulse:triage_refresh_status";
const SWEEP_TELEMETRY_KEY = "system_watchdog_sweep_telemetry";
const PARITY_TELEMETRY_KEY = "parity_monitor_telemetry";
const WATCHDOG_STATE_KEY = "system_watchdog_state";
const INTEGRITY_TELEMETRY_KEY = "system_integrity_telemetry";
const CIRCUIT_BREAKER_TELEMETRY_KEY = "system_circuit_breaker_telemetry";
const HEALTH_CACHE_TTL_MS = 25000;
const INTEGRITY_TELEMETRY_MAX_AGE_MS = 180 * 60 * 1000;
const DRIVE_LAG_GRACE_MS = 10 * 60 * 1000; // 10 minutes (one bridge sweep interval)
const BLOAT_WARN_ROWS = 1000;
const BLOAT_CRIT_ROWS = 4000;
export const CRITICAL_FORMULA_ERROR_RE =
  /^#(?:REF!|ERROR!|NAME\?|VALUE!|NUM!|N\/A|DIV\/0!|NULL!|CALC!|SPILL!|GETTING_DATA)(?:$|[^A-Za-z0-9_])/i;
const NON_CORE_LEGACY_ERROR_TABS = new Set(["DataForReport", "Report", "Monthly", "Welcome"]);

let _healthSummaryCache = { value: null, expiresAt: 0 };
let _healthCacheInvalidatedAtMs = 0;

async function readPrecomputedTimestampFromRedis_() {
  if (!redisClient?.isOpen) return 0;
  try {
    const metaRaw = await redisClient.get(PRECOMPUTED_META_KEY).catch(() => null);
    if (metaRaw) {
      const metaObj = JSON.parse(metaRaw);
      const ms = parseTimestampMs_(metaObj?.computedAt);
      if (ms > 0) return ms;
    }
  } catch (_) { }
  try {
    const preRaw = await redisClient.get(PRECOMPUTED_KEY).catch(() => null);
    if (preRaw) {
      const preObj = JSON.parse(preRaw);
      return parseTimestampMs_(preObj?.computedAt);
    }
  } catch (_) { }
  return 0;
}

async function runWatchdogWithConcurrency_(items, limit, fn) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const results = new Array(items.length);
  let cursor = 0;
  const worker = async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      await yieldIfInteractiveTrafficActive_();
      results[idx] = await fn(items[idx], idx);
    }
  };
  const nWorkers = Math.max(1, Math.min(limit, items.length));
  await Promise.all(Array.from({ length: nWorkers }, worker));
  return results;
}

function parseTimestampMs_(val) {
  if (typeof val === "number") return Number.isFinite(val) ? val : 0;
  if (!val) return 0;
  const parsed = Date.parse(String(val));
  return Number.isFinite(parsed) ? parsed : 0;
}

const PENDING_EPISODE_EVENTS = new Set([
  "revived",
  "resurfaced",
  "created",
  "backfilled_from_alert_memory",
]);

/**
 * Resolves the start timestamp of a `pending_automation` alert's current
 * episode so revived alerts are measured from their revival/detection time
 * (`payload.detectedAt` / latest `pending_automation` transition) rather than
 * an earlier auto-resolved episode's `first_seen_at`.
 */
export function resolvePendingAutomationEpisodeStartMs_(pa) {
  const detectedAtMs = parseTimestampMs_(pa?.payload?.detectedAt);
  let latestPendingTransitionMs = 0;
  if (Array.isArray(pa?.history)) {
    for (const entry of pa.history) {
      if (
        String(entry?.status || "") === "pending_automation" &&
        PENDING_EPISODE_EVENTS.has(String(entry?.event || ""))
      ) {
        const atMs = parseTimestampMs_(entry?.at);
        if (atMs > latestPendingTransitionMs) latestPendingTransitionMs = atMs;
      }
    }
  }
  return (
    Math.max(detectedAtMs, latestPendingTransitionMs) ||
    parseTimestampMs_(pa?.first_seen_at) ||
    parseTimestampMs_(pa?.last_rechecked_at)
  );
}

function escapeHtml_(str) {
  if (!str) return "";
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function getUkClockParts_(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/London",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return {
    dateStr: `${map.year}-${map.month}-${map.day}`,
    hour: Number(map.hour),
    minute: Number(map.minute),
  };
}

function parseScheduleIntervalMs_(freqStr) {
  const freq = String(freqStr || "").trim().toLowerCase();
  if (!freq) return null;
  if (freq.includes("week") || freq.includes("month")) return null;
  if (freq.includes("24")) return { intervalMs: 24 * 3600 * 1000, isDaily: true };
  if (freq.includes("hr")) {
    const n = parseFloat(freq);
    if (!n || n <= 0) return null;
    return { intervalMs: n * 3600 * 1000, isDaily: n >= 24 };
  }
  if (freq.includes("min")) {
    const n = parseFloat(freq);
    if (!n || n <= 0) return null;
    return { intervalMs: n * 60 * 1000, isDaily: false };
  }
  return null;
}

export function invalidateSystemHealthCache() {
  _healthSummaryCache = { value: null, expiresAt: 0 };
  _healthCacheInvalidatedAtMs = Date.now();
  if (redisClient?.isOpen) {
    redisClient.del(HEALTH_SUMMARY_REDIS_KEY).catch(() => { });
  }
}

async function fetchPagedWatchdogRows_(sb, table, columns, buildFilters = null) {
  const PAGE_SIZE = 1000;
  const rows = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    let q = sb.from(table).select(columns);
    if (typeof buildFilters === "function") q = buildFilters(q);
    const { data, error } = await q.order("id", { ascending: true }).range(from, from + PAGE_SIZE - 1);
    if (error) throw new Error(`${table} paginated query failed: ${error.message}`);
    if (Array.isArray(data) && data.length > 0) rows.push(...data);
    if (!Array.isArray(data) || data.length < PAGE_SIZE) break;
  }
  return rows;
}

function isBlankTemplatePulseJob_(j) {
  if (!j) return false;
  if (
    String(j.customer_name || "").trim() ||
    String(j.job_name || "").trim() ||
    String(j.project_code || "").trim() ||
    String(j.start_date || "").trim() ||
    String(j.end_date || "").trim() ||
    String(j.date_confirmed || "").trim() ||
    j.retainer_series_id ||
    Number(j.revenue || 0) !== 0 ||
    Number(j.direct_costs || 0) !== 0 ||
    Number(j.recharged_expenses || 0) !== 0 ||
    j.jc_job_revenue != null
  ) {
    return false;
  }
  return true;
}

/**
 * Records a pre-write circuit-breaker trip or fail-closed abort into `system_config`
 * so `systemHealthWatchdog` surfaces breaker trips without requiring log tailing.
 */
export async function recordCircuitBreakerTripTelemetry({
  clientName = "",
  subsystem = "",
  tabName = "",
  reason = "",
} = {}) {
  try {
    const sb = getSupabaseAdmin();
    if (!sb) return null;
    const { data: existingRow } = await sb
      .from("system_config")
      .select("value")
      .eq("key", CIRCUIT_BREAKER_TELEMETRY_KEY)
      .maybeSingle();
    const prev = existingRow?.value && typeof existingRow.value === "object" ? existingRow.value : {};
    const prevEvents = Array.isArray(prev.recentTrips) ? prev.recentTrips : [];
    const nowIso = new Date().toISOString();
    const nextEvent = {
      at: nowIso,
      clientName: String(clientName || "").trim(),
      subsystem: String(subsystem || "").trim(),
      tabName: String(tabName || "").trim(),
      reason: String(reason || "").trim().slice(0, 220),
    };
    const nextValue = {
      lastTripAt: nowIso,
      totalTrips: (Number(prev.totalTrips) || 0) + 1,
      recentTrips: [nextEvent, ...prevEvents].slice(0, 25),
    };
    const { error: cbErr } = await sb.from("system_config").upsert({
      key: CIRCUIT_BREAKER_TELEMETRY_KEY,
      value: nextValue,
      description: "Tracks pre-write circuit-breaker trips and fail-closed automator/bridge aborts",
      updated_by: "System (Watchdog)",
    });
    if (cbErr) {
      console.warn("[SystemHealthWatchdog] Failed recording circuit-breaker telemetry:", cbErr.message);
      return null;
    }
    invalidateSystemHealthCache();
    return nextValue;
  } catch (err) {
    console.warn("[SystemHealthWatchdog] Failed recording circuit-breaker telemetry:", err?.message || err);
    return null;
  }
}

/**
 * Evaluates the 5 structural & blueprint data-integrity checks across all active
 * live clients using paginated Supabase queries (no live Google Sheets API calls)
 * and persists cached telemetry to `system_config[key="system_integrity_telemetry"]`.
 */
export function isSafetyAbortExecLogSummary(summary) {
  const s = String(summary || "");
  if (/circuit breaker|collapsed|fail-closed|row-shift/i.test(s)) return true;
  if (/\baborted\s+due\s+to\s+timeout\b|\boperation\s+was\s+aborted\b|\bsignal\s+is\s+aborted\b/i.test(s)) {
    return false;
  }
  return /\baborted\s+safely\b|\b(?:write|sync|automator)\s+aborted\b/i.test(s);
}

const CIRCUIT_BREAKER_LOOKBACK_MS = 24 * 3600 * 1000;
const NON_CLEAN_EXEC_SUMMARY_RE =
  /(?:^|[\s|:;(])(?:error\s*[:\-]|failed\b|sync paused\b|paused\b|blocked\b|abort(?:ed|ing)?\b|circuit breaker\b|collapsed\b|fail-closed\b)|\bwith\s+errors?\b|\berror\s+during\s+run\b/i;
const TRANSIENT_BRIDGE_NON_TRANSIENT_RE =
  /circuit breaker|row-shift|permission|unauthorized|forbidden|\b40[0134]\b/i;
const TRANSIENT_BRIDGE_NETWORK_RE =
  /getaddrinfo|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EPIPE|socket hang up|network timeout|timed out|connection timed out|bad gateway|gateway timeout|cloudflare|fetch failed|rate limit|quota exceeded|\b(?:429|500|502|503|504|520|521|522|523|524|525|526)\b|backendError|service unavailable|<!doctype html|<html\b[^>]*\bie6 oldie\b/i;

/**
 * Returns true when a bridge error string represents a transient network, DNS,
 * timeout, or upstream 429/5xx glitch rather than a permanent permission, config,
 * or structural integrity error.
 */
export function isTransientBridgeNetworkError_(errMsg) {
  const s = String(errMsg || "").trim();
  if (!s) return false;
  if (TRANSIENT_BRIDGE_NON_TRANSIENT_RE.test(s)) return false;
  return TRANSIENT_BRIDGE_NETWORK_RE.test(s);
}

export function isTestWatchdogClient_(clientName) {
  return /^(?:apptest|ayefour\s+design)$/i.test(String(clientName || "").trim());
}

function getLatestCleanBridgeMs_(bridgeState) {
  if (!bridgeState || typeof bridgeState !== "object") return 0;
  if (String(bridgeState.lastError || "").trim()) return 0;

  let maxMs = Math.max(
    parseTimestampMs_(bridgeState.lastSuccessAt),
    parseTimestampMs_(bridgeState.lastOutboundAt),
    parseTimestampMs_(bridgeState.lastInboundAt)
  );
  const recentLogs = Array.isArray(bridgeState.recentLogs) ? bridgeState.recentLogs : [];
  for (const entry of recentLogs) {
    if (!entry || entry.error) continue;
    const summary = String(entry.summary || "").trim();
    if (/^bridge error:/i.test(summary)) continue;
    const tsMs = parseTimestampMs_(entry.timestamp);
    if (tsMs > maxMs) maxMs = tsMs;
  }
  return maxMs;
}

const KNOWN_EXEC_RECOVERABLE_SUBSYSTEMS = new Set([
  "accounting_invoices",
  "accounting_direct_costs",
  "accounting_pl",
  "crm_pull",
  "invoice_inputs",
  "outgoings_push",
  "outgoings_breakdown",
]);

function matchesCircuitBreakerSubsystemExecLog_(subsystem, functionName) {
  const sub = String(subsystem || "").trim().toLowerCase();
  const fn = String(functionName || "").trim();
  if (!sub || !fn) return false;

  const isAutomator = /^runAgencyAutomator\b/i.test(fn);
  const seqMatch = isAutomator ? fn.match(/\(([^)]*)\)/) : null;
  const seqText = seqMatch ? seqMatch[1] : "";
  const isAllAutomator = isAutomator && (!seqMatch || /\bAll\b/i.test(seqText));

  switch (sub) {
    case "accounting_invoices":
      return /^PullInvoicesBasedOn$/i.test(fn) || (isAutomator && (isAllAutomator || /\bInvoice\b/i.test(seqText)));
    case "accounting_direct_costs":
      return /^syncAccountingDataToSheet$/i.test(fn) || (isAutomator && (isAllAutomator || /\bExpense\b/i.test(seqText)));
    case "accounting_pl":
      return (
        /^(?:PullPLBasedOn|syncExpenseTransactionBreakdownToClientSheet_)$/i.test(fn) ||
        /syncExpenseBreakdown/i.test(fn) ||
        (isAutomator && (isAllAutomator || /\bExpense\b/i.test(seqText)))
      );
    case "crm_pull":
      return /^PullCRMBasedOn$/i.test(fn) || (isAutomator && (isAllAutomator || /\bCRM\b/i.test(seqText)));
    case "invoice_inputs":
      return (
        (isAutomator && (isAllAutomator || /\bInvoice\b/i.test(seqText))) ||
        /^(?:RetainerInvoiceFix|PushInvDetailsToConfirmed|runManualInvoiceGapScan|processPartPaidInvoices|updateStaleUnsentInvoices|updateOverdueInvoicesInConfirmed)$/i.test(
          fn
        )
      );
    case "outgoings_push":
      return (
        /^pushOutgoings(?:WithPLAdds)?ToClientSheet(?:\s*\+\s*syncExpenseBreakdown)?$/i.test(fn) ||
        (isAutomator && (isAllAutomator || /\bExpense\b/i.test(seqText)))
      );
    case "outgoings_breakdown":
      return (
        /^syncExpenseTransactionBreakdownToClientSheet_$/i.test(fn) ||
        /syncExpenseBreakdown/i.test(fn) ||
        (isAutomator && (isAllAutomator || /\bExpense\b/i.test(seqText)))
      );
    default:
      return false;
  }
}

function extractSubsystemExecSummarySection_(subsystem, summary) {
  const raw = String(summary || "");
  const sub = String(subsystem || "").trim().toLowerCase();
  let prefix = "";
  if (sub === "accounting_invoices" || sub === "invoice_inputs") {
    prefix = "INVOICES:";
  } else if (sub === "crm_pull") {
    prefix = "CRM:";
  } else if (sub === "accounting_direct_costs" || sub === "accounting_pl" || sub === "outgoings_breakdown") {
    prefix = "EXPENSES:";
  }
  if (!prefix) return raw;
  const sections = raw.split("|").map((s) => s.trim());
  const matched = sections.find((s) => s.toUpperCase().startsWith(prefix));
  return matched || raw;
}

function isCleanSubsystemExecLog_(subsystem, log) {
  if (!log || typeof log !== "object") return false;
  if (String(log.status || "").trim().toLowerCase() !== "completed") return false;
  if (isSafetyAbortExecLogSummary(log.summary)) return false;
  const section = extractSubsystemExecSummarySection_(subsystem, log.summary);
  if (NON_CLEAN_EXEC_SUMMARY_RE.test(section)) return false;
  return true;
}

/**
 * Filters Check #11 `system_circuit_breaker_telemetry.recentTrips` to unresolved
 * trips for live non-test clients, auto-recovering any client/subsystem whose
 * subsequent clean run completed strictly after the trip timestamp.
 */
export function filterActiveCircuitBreakerTrips_({
  recentTrips = [],
  now = Date.now(),
  liveClientNames = null,
  bridgeStateByClient = new Map(),
  execLogs = [],
  lookbackMs = CIRCUIT_BREAKER_LOOKBACK_MS,
} = {}) {
  const candidates = [];
  for (const trip of Array.isArray(recentTrips) ? recentTrips : []) {
    const tripMs = parseTimestampMs_(trip?.at);
    if (!tripMs || now - tripMs > lookbackMs) continue;
    const clientName = String(trip?.clientName || "").trim();
    const clientKey = clientName.toLowerCase();
    if (clientKey) {
      if (isTestWatchdogClient_(clientName)) continue;
      if (liveClientNames instanceof Set && !liveClientNames.has(clientKey)) continue;
    }
    const subsystemKey = String(trip?.subsystem || "").trim().toLowerCase();
    candidates.push({ trip, tripMs, clientKey, subsystemKey });
  }

  if (candidates.length === 0) return [];

  // Keep only the newest trip per (clientKey, subsystemKey) so repeated trips don't duplicate or crowd out other clients.
  candidates.sort((a, b) => b.tripMs - a.tripMs);
  const deduped = [];
  const seenKeys = new Set();
  for (const item of candidates) {
    const dedupKey = `${item.clientKey || "__global__"}::${item.subsystemKey}`;
    if (seenKeys.has(dedupKey)) continue;
    seenKeys.add(dedupKey);
    deduped.push(item);
  }

  const sortedExecLogs = Array.isArray(execLogs)
    ? [...execLogs].sort((a, b) => parseTimestampMs_(b?.executed_at) - parseTimestampMs_(a?.executed_at))
    : [];

  const active = [];
  for (const { trip, tripMs, clientKey, subsystemKey } of deduped) {
    if (subsystemKey === "sheet_bridge" && clientKey) {
      const bridgeState =
        bridgeStateByClient instanceof Map
          ? bridgeStateByClient.get(clientKey)
          : bridgeStateByClient && typeof bridgeStateByClient === "object"
            ? bridgeStateByClient[clientKey]
            : null;
      if (getLatestCleanBridgeMs_(bridgeState) > tripMs) {
        continue;
      }
    } else if (clientKey && KNOWN_EXEC_RECOVERABLE_SUBSYSTEMS.has(subsystemKey)) {
      const latestPostTripLog = sortedExecLogs.find((log) => {
        const logClient = String(log?.client_name || "").trim().toLowerCase();
        if (logClient !== clientKey) return false;
        const execMs = parseTimestampMs_(log?.executed_at);
        if (!execMs || execMs <= tripMs) return false;
        return matchesCircuitBreakerSubsystemExecLog_(subsystemKey, log?.function_name);
      });
      if (latestPostTripLog && isCleanSubsystemExecLog_(subsystemKey, latestPostTripLog)) {
        continue;
      }
    }
    active.push(trip);
  }

  return active;
}

/**
 * Deduplicates `pulse_execution_logs` to the latest run per `(client_name, function_name)`
 * for live non-test clients and retains only rows whose latest run aborted safely
 * and has not subsequently recovered via a clean matching subsystem run.
 */
export function filterActiveSafetyAbortExecLogs_({ execLogs = [], liveClientNames = null } = {}) {
  const sorted = Array.isArray(execLogs)
    ? [...execLogs].sort((a, b) => parseTimestampMs_(b?.executed_at) - parseTimestampMs_(a?.executed_at))
    : [];
  const seenLatest = new Set();
  const active = [];
  for (const log of sorted) {
    const clientName = String(log?.client_name || "").trim();
    const clientKey = clientName.toLowerCase();
    if (!clientKey || isTestWatchdogClient_(clientName)) continue;
    if (liveClientNames instanceof Set && !liveClientNames.has(clientKey)) continue;
    const funcKey = String(log?.function_name || "").trim().toLowerCase();
    const dedupKey = `${clientKey}::${funcKey}`;
    if (seenLatest.has(dedupKey)) continue;
    seenLatest.add(dedupKey);
    if (isSafetyAbortExecLogSummary(log?.summary)) {
      if (isExecFailureRecoveredBySubsequentRuns_(log, sorted)) continue;
      active.push(log);
    }
  }
  return active;
}

const HEAL_TIMEOUT_SUBSYSTEM_MAP = {
  invoice: "accounting_invoices",
  crm: "crm_pull",
  expense: "accounting_direct_costs",
  outgoings: "outgoings_push",
};

/**
 * Extracts the timed-out sequence key (`"invoice"`, `"crm"`, `"expense"`, or `"outgoings"`)
 * from a `healStaleAutomatorLocks_` summary string.
 */
export function extractHealTimeoutSeq_(summary) {
  const s = String(summary || "");
  if (/\bInvoice\s+Sequence\s+Timeout\b/i.test(s)) return "invoice";
  if (/\bCRM\s+Sequence\s+Timeout\b/i.test(s)) return "crm";
  if (/\bExpenses?\s+Sequence\s+Timeout\b/i.test(s)) return "expense";
  if (/\bOutgoings?\s+Sequence\s+Timeout\b/i.test(s)) return "outgoings";
  return "";
}

function isAutomatorSeqErrorSummary_(funcName, summary) {
  if (!/^runAgencyAutomator\b/i.test(String(funcName || "").trim())) return false;
  return /(?:^|\|\s*)(?:INVOICES|CRM|EXPENSES):\s*(?:Error\b|[^\n|]*\bwith errors\b)/i.test(
    String(summary || "")
  );
}

/**
 * Resolves the circuit-breaker subsystem key(s) affected by an execution log
 * entry (`healStaleAutomatorLocks_`, `runAgencyAutomator (...)`, or standalone
 * pull/push/breakdown functions). Returns `[]` for unknown/unmapped functions.
 */
export function extractExecLogSubsystems_(functionName, summary = "") {
  const fn = String(functionName || "").trim();
  const fnLower = fn.toLowerCase();
  if (!fn) return [];

  if (fnLower === "healstaleautomatorlocks_") {
    const seqKey = extractHealTimeoutSeq_(summary);
    const mapped = seqKey ? HEAL_TIMEOUT_SUBSYSTEM_MAP[seqKey] : "";
    return mapped ? [mapped] : [];
  }

  if (/^runAgencyAutomator\b/i.test(fn)) {
    const seqMatch = fn.match(/\(([^)]*)\)/);
    const seqText = seqMatch ? seqMatch[1] : "";
    const listed = [];
    if (!seqMatch || /\bAll\b/i.test(seqText)) {
      listed.push("accounting_invoices", "crm_pull", "accounting_direct_costs");
    } else {
      if (/\bInvoice\b/i.test(seqText)) listed.push("accounting_invoices");
      if (/\bCRM\b/i.test(seqText)) listed.push("crm_pull");
      if (/\bExpense\b/i.test(seqText)) listed.push("accounting_direct_costs");
    }

    const rawSummary = String(summary || "");
    const failingFromSections = [];
    for (const secRaw of rawSummary.split("|")) {
      const sec = secRaw.trim();
      if (!sec) continue;
      let secSub = "";
      if (/^INVOICES:/i.test(sec)) secSub = "accounting_invoices";
      else if (/^CRM:/i.test(sec)) secSub = "crm_pull";
      else if (/^EXPENSES:/i.test(sec)) secSub = "accounting_direct_costs";
      if (!secSub) continue;
      const secErr =
        isSafetyAbortExecLogSummary(sec) ||
        NON_CLEAN_EXEC_SUMMARY_RE.test(sec) ||
        /^(?:INVOICES|CRM|EXPENSES):\s*(?:Error\b|[^\n|]*\bwith errors\b)/i.test(sec);
      if (secErr && !failingFromSections.includes(secSub)) {
        failingFromSections.push(secSub);
      }
    }
    if (failingFromSections.length > 0) return failingFromSections;
    return [...new Set(listed)];
  }

  if (/^PullInvoicesBasedOn$/i.test(fn)) return ["accounting_invoices"];
  if (/^PullCRMBasedOn$/i.test(fn)) return ["crm_pull"];
  if (/^syncAccountingDataToSheet$/i.test(fn)) return ["accounting_direct_costs"];
  if (/^PullPLBasedOn$/i.test(fn)) return ["accounting_pl"];
  if (/^pushOutgoings(?:WithPLAdds)?ToClientSheet(?:\s*\+\s*syncExpenseBreakdown)?$/i.test(fn)) {
    return /syncExpenseBreakdown/i.test(fn) ? ["outgoings_push", "outgoings_breakdown"] : ["outgoings_push"];
  }
  if (/^syncExpenseTransactionBreakdownToClientSheet_$/i.test(fn)) return ["outgoings_breakdown"];
  if (
    /^(?:RetainerInvoiceFix|PushInvDetailsToConfirmed|runManualInvoiceGapScan|processPartPaidInvoices|updateStaleUnsentInvoices|updateOverdueInvoicesInConfirmed)$/i.test(
      fn
    )
  ) {
    return ["invoice_inputs"];
  }

  return [];
}

/**
 * Returns true when every subsystem implicated by a failed/timed-out/aborted
 * execution log has a strictly newer matching run whose latest execution
 * completed cleanly.
 */
export function isExecFailureRecoveredBySubsequentRuns_(log, execLogs = []) {
  const clientKey = String(log?.client_name || "").trim().toLowerCase();
  const failMs = parseTimestampMs_(log?.executed_at);
  const subsystems = extractExecLogSubsystems_(log?.function_name, log?.summary);
  if (!clientKey || !failMs || subsystems.length === 0) return false;

  for (const sub of subsystems) {
    let newestRun = null;
    let newestMs = failMs;
    for (const other of Array.isArray(execLogs) ? execLogs : []) {
      const otherClient = String(other?.client_name || "").trim().toLowerCase();
      if (otherClient !== clientKey) continue;
      const otherMs = parseTimestampMs_(other?.executed_at);
      if (!otherMs || otherMs <= newestMs) continue;
      if (!matchesCircuitBreakerSubsystemExecLog_(sub, other?.function_name)) continue;
      newestRun = other;
      newestMs = otherMs;
    }
    if (!newestRun || !isCleanSubsystemExecLog_(sub, newestRun)) {
      return false;
    }
  }
  return true;
}

/**
 * Evaluates Watchdog Check #3 `pulse_execution_logs` rows for live non-test clients,
 * auto-recovering `healStaleAutomatorLocks_` timeouts and cross-function sync failures
 * once every affected sequence completes cleanly.
 */
export function filterActiveSyncFailures_({ execLogs = [], liveClientNames = null } = {}) {
  const sorted = Array.isArray(execLogs)
    ? [...execLogs].sort((a, b) => parseTimestampMs_(b?.executed_at) - parseTimestampMs_(a?.executed_at))
    : [];
  const seenLatest = new Set();
  const failures = [];

  for (const log of sorted) {
    const clientName = String(log?.client_name || "").trim();
    const clientKey = clientName.toLowerCase();
    if (!clientKey || isTestWatchdogClient_(clientName)) continue;
    if (liveClientNames instanceof Set && !liveClientNames.has(clientKey)) continue;

    const funcName = String(log?.function_name || "").trim();
    const funcKey = funcName.toLowerCase();
    const statusLower = String(log?.status || "").trim().toLowerCase();

    if (funcKey === "healstaleautomatorlocks_") {
      const seqKey = extractHealTimeoutSeq_(log?.summary);
      const dedupKey = `${clientKey}::healstaleautomatorlocks_::${seqKey || "generic"}`;
      if (seenLatest.has(dedupKey)) continue;
      seenLatest.add(dedupKey);
      if (statusLower !== "failed") continue;

      if (isExecFailureRecoveredBySubsequentRuns_(log, sorted)) {
        continue;
      }

      failures.push(`${clientName} (${funcName}: ${String(log?.summary || "Failed").slice(0, 100)})`);
      continue;
    }

    const dedupKey = `${clientKey}::${funcKey}`;
    if (seenLatest.has(dedupKey)) continue;
    seenLatest.add(dedupKey);

    const hasSeqErrorSummary =
      statusLower === "completed" && isAutomatorSeqErrorSummary_(funcName, log?.summary);
    if (statusLower === "failed" || hasSeqErrorSummary) {
      if (isExecFailureRecoveredBySubsequentRuns_(log, sorted)) {
        continue;
      }
      failures.push(`${clientName} (${funcName || "sync"}: ${String(log?.summary || "Failed").slice(0, 100)})`);
    }
  }

  return failures;
}

/**
 * Filters Check #24b CRM automation logs (`pulse_automation_logs`, category="CRM")
 * for repeated conveyor-belt mutations on unchanged CRM pulls.
 * Automatically clears a client as soon as a strictly newer CRM automator run
 * completes cleanly without suspicious bulk/promotion mutations.
 */
export function filterActiveCrmUnchangedPullMutationLoops_({
  crmAutoLogs = [],
  liveClientNames = null,
} = {}) {
  const sorted = (Array.isArray(crmAutoLogs) ? crmAutoLogs : [])
    .map((row, idx) => ({
      row,
      idx,
      tsMs: parseTimestampMs_(row?.logged_at || row?.created_at),
    }))
    .sort((a, b) => (b.tsMs - a.tsMs) || (a.idx - b.idx));

  const resolvedClients = new Set();
  const loopCountsByClient = new Map();
  const canonicalNameByKey = new Map();

  for (const { row: logRow } of sorted) {
    const cName = String(logRow?.client_name || "").trim();
    const cKey = cName.toLowerCase();
    if (!cKey || isTestWatchdogClient_(cName)) continue;
    if (liveClientNames instanceof Set && !liveClientNames.has(cKey)) continue;
    if (resolvedClients.has(cKey)) continue;

    const summary = String(logRow?.summary || "");
    const details = String(logRow?.details || "");
    if (/^Error\b/i.test(summary.trim()) || /(?:^|\n)\s*Error:/i.test(details)) {
      continue;
    }

    const isUnchangedPull = /No new or updated opportunities/i.test(details);
    const promotedOrCreatedConf = /(?:Created New Confirmed Job|Copied Pipeline Project to Confirmed):/i.test(details);
    const updatedPipeCount = (details.match(/(?:Updated Pipeline|\[Pipeline\] Updated):/gi) || []).length;
    const isSuspiciousLoopMutation = promotedOrCreatedConf || updatedPipeCount >= 3;

    if (!isSuspiciousLoopMutation) {
      resolvedClients.add(cKey);
      continue;
    }

    if (isUnchangedPull) {
      loopCountsByClient.set(cKey, (loopCountsByClient.get(cKey) || 0) + 1);
      if (!canonicalNameByKey.has(cKey)) {
        canonicalNameByKey.set(cKey, cName);
      }
    }
  }

  return [...loopCountsByClient.entries()]
    .filter(([, cnt]) => cnt >= 2)
    .map(([cKey, cnt]) => [canonicalNameByKey.get(cKey) || cKey, cnt]);
}

/**
 * Detects (a) >= 3 active `pulse_jobs` sharing an identical normalized content signature
 * across >= 3 distinct non-empty `project_code`s, and (b) abnormal 24-hour CRM creation
 * bursts (>= 15 CRM-sourced logical deals AND >= 25% of pre-existing deals when baseline >= 4).
 */
export function detectClientDuplicateJobsAndCrmBurst({
  clientName = "",
  jobs = [],
  nowMs = Date.now(),
} = {}) {
  const groupsBySig = new Map();
  const recentCrmDealKeys = new Set();
  const preExistingDealKeys = new Set();
  const window24hStart = nowMs - 24 * 3600 * 1000;
  const futureGuardMs = nowMs + 5 * 60 * 1000;

  for (const j of jobs || []) {
    if (!j || isBlankTemplatePulseJob_(j)) continue;
    const customerName = String(j.customer_name || "").trim();
    const jobName = String(j.job_name || "").trim();
    if (!customerName && !jobName) continue;

    const projectCode = String(j.project_code || "").trim().toUpperCase();
    const tabType = String(j.tab_type || "confirmed").trim().toLowerCase() === "pipeline" ? "pipeline" : "confirmed";
    const useJcRev = Boolean(j.is_job_costing) && j.jc_job_revenue !== null && j.jc_job_revenue !== undefined && j.jc_job_revenue !== "";
    const revenue = useJcRev ? j.jc_job_revenue : j.revenue;
    const startDate = Boolean(j.is_job_costing) && String(j.jc_start_date || "").trim() ? j.jc_start_date : j.start_date;
    const endDate = Boolean(j.is_job_costing) && String(j.jc_end_date || "").trim() ? j.jc_end_date : j.end_date;

    const sig = buildJobContentSignature({
      tabType,
      customerName,
      jobName,
      revenue,
      startDate,
      endDate,
    });
    if (sig && projectCode) {
      let bucket = groupsBySig.get(sig);
      if (!bucket) {
        bucket = { rowsCount: 0, codes: new Set(), sampleLabel: `${customerName || "?"} — ${jobName || "?"} [${tabType}]` };
        groupsBySig.set(sig, bucket);
      }
      bucket.rowsCount++;
      bucket.codes.add(projectCode);
    }

    const dealKey = String(j.retainer_series_id || "").trim() || projectCode || String(j.id || "");
    if (!dealKey) continue;
    const createdMs = parseTimestampMs_(j.created_at);
    const crmSource = String(j?.extra_fields?._addedMeta?.source || "").trim().toLowerCase();
    const isCrmSourced = crmSource === "crm" || crmSource === "crm_promoted";

    if (createdMs > 0 && createdMs >= window24hStart && createdMs <= futureGuardMs) {
      if (isCrmSourced) recentCrmDealKeys.add(dealKey);
    } else {
      preExistingDealKeys.add(dealKey);
    }
  }

  let duplicateGroupsCount = 0;
  let maxDuplicateCopies = 0;
  const duplicateSamples = [];
  for (const bucket of groupsBySig.values()) {
    if (bucket.rowsCount >= 3 && bucket.codes.size >= 3) {
      duplicateGroupsCount++;
      if (bucket.codes.size > maxDuplicateCopies) maxDuplicateCopies = bucket.codes.size;
      if (duplicateSamples.length < 4) {
        duplicateSamples.push(`${bucket.sampleLabel} (${bucket.codes.size} UUID codes)`);
      }
    }
  }

  const recentCrmDealCount = recentCrmDealKeys.size;
  const preExistingDealCount = preExistingDealKeys.size;
  const hasCrmBurst =
    recentCrmDealCount >= 15 &&
    preExistingDealCount >= 4 &&
    recentCrmDealCount >= Math.ceil(0.25 * preExistingDealCount);

  return {
    clientName,
    hasDuplicates: duplicateGroupsCount > 0,
    duplicateGroupsCount,
    maxDuplicateCopies,
    duplicateSamples,
    hasCrmBurst,
    recentCrmDealCount,
    preExistingDealCount,
  };
}

export const SEQUENCE_LOCK_WATCHDOG_MAX_AGE_MS = SEQUENCE_LOCK_FORCE_CLEAR_MS + 5 * 60 * 1000;

export function findStuckSequenceLocks_({
  schedules = [],
  now = Date.now(),
  liveClientNames = null,
  maxAgeMs = SEQUENCE_LOCK_WATCHDOG_MAX_AGE_MS,
} = {}) {
  const stuck = [];
  for (const s of Array.isArray(schedules) ? schedules : []) {
    if (s?.automation_enabled === false) continue;
    const clientName = String(s?.client_name || "").trim();
    const key = clientName.toLowerCase();
    if (!key || isTestWatchdogClient_(clientName)) continue;
    if (liveClientNames instanceof Set && !liveClientNames.has(key)) continue;

    const locks = readSequenceLocksFromFlags(s?.flags);
    for (const domain of ["invoice", "outgoings", "expense", "crm"]) {
      const slot = locks?.[domain];
      if (!slot?.locked) continue;
      const lockedMs = parseSequenceLockTimestampMs(slot.locked_at);
      if (!Number.isFinite(lockedMs) || now - lockedMs > maxAgeMs) {
        stuck.push({
          clientName,
          domain,
          lockedAt: slot.locked_at || "",
          ageMinutes: Number.isFinite(lockedMs) ? Math.max(0, Math.round((now - lockedMs) / 60000)) : null,
        });
      }
    }
  }
  return stuck;
}

export function evaluateBridgeCapacityOverflow_({
  clientName = "",
  bridgeMode = "off",
  hasRealClientSheet = false,
  unpinnedJobs = 0,
  unpinnedEmployees = 0,
  overflowEmployees = 0,
  unpinnedOutgoings = 0,
  overflowContractors = 0,
  overflowExpenses = 0,
  overflowNonOpIn = 0,
  overflowNonOpEx = 0,
  unpinnedBudget = 0,
} = {}) {
  if (isTestWatchdogClient_(clientName)) return null;
  if (String(bridgeMode || "").trim().toLowerCase() !== "live" || !hasRealClientSheet) return null;

  const reasons = [];
  let totalOverflowItems = 0;
  const add = (count, label) => {
    const n = Number(count) || 0;
    if (n > 0) {
      totalOverflowItems += n;
      reasons.push(label);
    }
  };
  add(unpinnedJobs, `unpinnedJobs=${unpinnedJobs}`);
  add(unpinnedEmployees, `unpinnedEmployees=${unpinnedEmployees}`);
  add(overflowEmployees, `employees>50 (${overflowEmployees})`);
  add(unpinnedOutgoings, `unpinnedOutgoings=${unpinnedOutgoings}`);
  add(overflowContractors, `contractors>98 (${overflowContractors})`);
  add(overflowExpenses, `expenses>99 (${overflowExpenses})`);
  add(overflowNonOpIn, `nonOpIncome>10 (${overflowNonOpIn})`);
  add(overflowNonOpEx, `nonOpExpense>10 (${overflowNonOpEx})`);
  add(unpinnedBudget, `unpinnedBudget=${unpinnedBudget}`);

  if (reasons.length === 0) return null;
  return { clientName, reasons, totalOverflowItems };
}

export function compareStage5SeriesParity_({
  clientName = "",
  yms = [],
  cash76Row = null,
  msCash76Rows = [],
  dashStmtRows = [],
  msDashRows = [],
  tolerance = 0.05,
} = {}) {
  if (!Array.isArray(yms) || yms.length === 0) return null;

  let diffCount = 0;
  let maxDiff = 0;
  let firstDiff = "";

  const msCfMap = new Map();
  for (const r of Array.isArray(msCash76Rows) ? msCash76Rows : []) {
    if (r?.period_ym) msCfMap.set(r.period_ym, Number(r.numeric_value ?? 0));
  }
  const cashVals = Array.isArray(cash76Row?.monthly_values) ? cash76Row.monthly_values : [];
  for (let i = 0; i < Math.min(yms.length, cashVals.length); i++) {
    const a = Number(cashVals[i] || 0);
    const b = msCfMap.get(yms[i]);
    if (b === undefined || !Number.isFinite(a) || !Number.isFinite(b) || Math.abs(a - b) > tolerance) {
      diffCount++;
      const d = b === undefined || !Number.isFinite(b) ? Math.abs(a) : Math.abs(a - b);
      if (d > maxDiff) maxDiff = d;
      if (!firstDiff) firstDiff = `Cash!R76@${yms[i]} stmt=${a} ms=${b ?? "missing"}`;
    }
  }

  const msDashMap = new Map();
  for (const r of Array.isArray(msDashRows) ? msDashRows : []) {
    if (r?.period_ym && r?.row_index != null) {
      msDashMap.set(`${r.row_index}:${r.period_ym}`, Number(r.numeric_value ?? 0));
    }
  }
  for (const dr of Array.isArray(dashStmtRows) ? dashStmtRows : []) {
    const vals = [
      ...(Array.isArray(dr?.fy1_months) ? dr.fy1_months : []),
      ...(Array.isArray(dr?.fy2_months) ? dr.fy2_months : []),
      ...(Array.isArray(dr?.fy3_months) ? dr.fy3_months : []),
    ];
    for (let i = 0; i < Math.min(yms.length, vals.length); i++) {
      const a = Number(vals[i] || 0);
      const b = msDashMap.get(`${dr.row_index}:${yms[i]}`);
      if (b === undefined || !Number.isFinite(a) || !Number.isFinite(b) || Math.abs(a - b) > tolerance) {
        diffCount++;
        const d = b === undefined || !Number.isFinite(b) ? Math.abs(a) : Math.abs(a - b);
        if (d > maxDiff) maxDiff = d;
        if (!firstDiff) firstDiff = `Dash!R${dr.row_index}@${yms[i]} stmt=${a} ms=${b ?? "missing"}`;
      }
    }
  }

  if (diffCount === 0) return null;
  return {
    clientName,
    diffCount,
    maxDiff: Number(maxDiff.toFixed(2)),
    firstDiff,
  };
}

/**
 * Evaluates pure-relational forensic invariants for a single client:
 *   1. Orphaned foreign keys (`accounting_invoice_id`, `accounting_direct_cost_id`, `retainer_period_id`)
 *   2. Stale `pulse_jobs` scalar columns vs `semantic_formulas._computed` (> 0.05)
 */
export function evaluateClientForensicInvariants_({
  clientName = "",
  jobs = [],
  jobInvoices = [],
  jobExpenses = [],
  accountingInvoiceIds = new Set(),
  accountingDirectCostIds = new Set(),
  retainerPeriodIds = new Set(),
} = {}) {
  let orphanAccountingInvIds = 0;
  let orphanRetainerPeriodIds = 0;
  let orphanDirectCostIds = 0;
  let formulaDriftCount = 0;
  const samples = [];
  const pushSample = (msg) => {
    if (samples.length < 8) samples.push(msg);
  };

  for (const inv of jobInvoices || []) {
    if (!inv) continue;
    if (inv.accounting_invoice_id && !accountingInvoiceIds.has(inv.accounting_invoice_id)) {
      orphanAccountingInvIds++;
      pushSample(`inv(${String(inv.id || "").slice(0, 8)}): missing accounting_invoice_id ${inv.accounting_invoice_id}`);
    }
    if (inv.retainer_period_id && !retainerPeriodIds.has(inv.retainer_period_id)) {
      orphanRetainerPeriodIds++;
      pushSample(`inv(${String(inv.id || "").slice(0, 8)}): missing retainer_period_id ${inv.retainer_period_id}`);
    }
  }

  for (const exp of jobExpenses || []) {
    if (!exp) continue;
    if (exp.accounting_direct_cost_id && !accountingDirectCostIds.has(exp.accounting_direct_cost_id)) {
      orphanDirectCostIds++;
      pushSample(`exp(${String(exp.id || "").slice(0, 8)}): missing accounting_direct_cost_id ${exp.accounting_direct_cost_id}`);
    }
  }

  for (const j of jobs || []) {
    if (!j || isBlankTemplatePulseJob_(j)) continue;
    const computed =
      j.semantic_formulas && typeof j.semantic_formulas === "object" && j.semantic_formulas._computed && typeof j.semantic_formulas._computed === "object"
        ? j.semantic_formulas._computed
        : null;
    if (!computed) continue;
    for (const field of ["revenue", "direct_costs", "recharged_expenses"]) {
      const fStr = j.semantic_formulas?.[field] ?? j.field_formulas?.[field];
      if (!fStr || (typeof fStr === "string" && fStr.trim() === "")) continue;
      const rawComp = computed[field];
      if (rawComp === undefined || rawComp === null || rawComp === "") continue;
      const compNum = Number(rawComp);
      if (!Number.isFinite(compNum)) continue;
      const storedNum = Number(j[field] || 0);
      if (Math.abs(storedNum - compNum) > 0.05) {
        formulaDriftCount++;
        const label = [j.customer_name, j.job_name].filter(Boolean).join(" — ") || String(j.id || "").slice(0, 8);
        pushSample(`job(${label}).${field}: stored=${storedNum} vs _computed=${compNum}`);
      }
    }
  }

  const totalIssues =
    orphanAccountingInvIds + orphanRetainerPeriodIds + orphanDirectCostIds + formulaDriftCount;
  if (totalIssues === 0) return null;
  return {
    clientName,
    orphanAccountingInvIds,
    orphanRetainerPeriodIds,
    orphanDirectCostIds,
    formulaDriftCount,
    totalIssues,
    samples,
  };
}

function isBenignOptionalSchemaErr_(err) {
  if (!err) return false;
  const code = String(err.code || "");
  if (code === "42P01" || code === "PGRST205" || code === "42703") return true;
  const msg = String(err.message || err);
  return /does not exist|schema cache|could not find the (?:table|column)/i.test(msg);
}

export async function safeWatchdogQuery_(fn, meta = null) {
  try {
    const res = await fn();
    if (res && res.error && res.error !== true && !isBenignOptionalSchemaErr_(res.error)) {
      if (Array.isArray(meta?.telemetryErrors) && meta.telemetryErrors.length < 25) {
        meta.telemetryErrors.push({
          clientName: String(meta.clientName || "ALL"),
          check: String(meta.check || "watchdog_query"),
          error: String(res.error?.message || res.error).slice(0, 200),
        });
      }
    }
    return res;
  } catch (err) {
    if (!isBenignOptionalSchemaErr_(err) && Array.isArray(meta?.telemetryErrors) && meta.telemetryErrors.length < 25) {
      meta.telemetryErrors.push({
        clientName: String(meta.clientName || "ALL"),
        check: String(meta.check || "watchdog_query"),
        error: String(err?.message || err).slice(0, 200),
      });
    }
    return { data: null, error: true };
  }
}

async function selectWatchdogClients_(client) {
  if (!client) return { data: [], error: null };
  const primary = await client
    .from("clients")
    .select("id, client_name, status, client_sheet_id, metadata, alerts_exec_mode");
  if (primary?.error && /alerts_exec_mode/i.test(String(primary.error.message || ""))) {
    return await client
      .from("clients")
      .select("id, client_name, status, client_sheet_id, metadata");
  }
  return primary;
}

const ALL_METRIC_SERIES_ERROR_SCOPES = [
  "performance",
  "pnl",
  "dashboard",
  "cashflow",
  "vat",
  "gp_by_pl",
  "budget",
  "nb_to_find",
  "year0",
  "calcs",
  "outgoings",
  "salaries",
];

export async function probeMetricSeriesErrorsForClient_(client, clientId) {
  const primaryRes = await client
    .from("pulse_metric_series")
    .select("statement_scope, metric_key, period_ym, text_value")
    .eq("client_id", clientId)
    .eq("scenario_id", "base")
    .not("text_value", "is", null)
    .like("text_value", "#%")
    .limit(20);
  if (!primaryRes?.error) return primaryRes;

  const errText = `${primaryRes.error?.code || ""} ${primaryRes.error?.message || primaryRes.error || ""}`;
  if (!/statement timeout|57014/i.test(errText)) return primaryRes;

  const collected = [];
  let firstScopeError = null;
  await runWatchdogWithConcurrency_(ALL_METRIC_SERIES_ERROR_SCOPES, 3, async (scope) => {
    const res = await client
      .from("pulse_metric_series")
      .select("statement_scope, metric_key, period_ym, text_value")
      .eq("client_id", clientId)
      .eq("scenario_id", "base")
      .eq("statement_scope", scope)
      .not("text_value", "is", null)
      .like("text_value", "#%")
      .limit(20);
    if (res?.error && !isBenignOptionalSchemaErr_(res.error)) {
      if (!firstScopeError) firstScopeError = res.error;
      return;
    }
    if (Array.isArray(res?.data) && res.data.length > 0) {
      collected.push(...res.data);
    }
  });
  if (firstScopeError) return { data: collected.slice(0, 20), error: firstScopeError };
  return { data: collected.slice(0, 20), error: null };
}

export async function collectAndPersistSystemIntegrityTelemetry({ sb = null, includePhase12Reports = false } = {}) {
  const client = sb || getSupabaseAdmin();
  if (!client) return null;

  const [clientsRes, setupRes, controlsRes, prevTelemetryRes, repackBaselinesRes, alertsSchema, phase12Stage2Schema] = await Promise.all([
    selectWatchdogClients_(client),
    client.from("client_setup_state").select("client_name, setup_status"),
    (async () => {
      try {
        return await client
          .from("system_config")
          .select("value")
          .eq("key", GLOBAL_EXECUTION_CONTROLS_KEY)
          .maybeSingle();
      } catch (_) {
        return { data: null };
      }
    })(),
    (async () => {
      try {
        return await client
          .from("system_config")
          .select("value")
          .eq("key", INTEGRITY_TELEMETRY_KEY)
          .maybeSingle();
      } catch (_) {
        return { data: null };
      }
    })(),
    (async () => {
      try {
        return {
          data: await fetchPagedWatchdogRows_(
            client,
            "pulse_sheet_bridge_layout_map",
            "client_id, needs_repack, updated_at",
            (q) => q.eq("needs_repack", true)
          ),
        };
      } catch (_) {
        return { data: [] };
      }
    })(),
    checkPulseAlertsSchemaStatus(client).catch(() => ({ alertsTableReady: false })),
    checkPhase12Stage2SchemaStatus({ supabase: client }).catch(() => ({
      configured: false,
      schemaReady: false,
    })),
  ]);
  const prevTelemetry =
    prevTelemetryRes?.data?.value && typeof prevTelemetryRes.data.value === "object"
      ? prevTelemetryRes.data.value
      : {};
  const telemetryErrors = [];
  const integrityGlobalControls = normalizeGlobalExecutionControls(controlsRes?.data?.value);
  if (clientsRes?.error) {
    throw new Error(`clients query failed: ${clientsRes.error.message}`);
  }
  if (setupRes?.error) {
    throw new Error(`client_setup_state query failed: ${setupRes.error.message}`);
  }
  const setupByName = new Map();
  for (const row of setupRes?.data || []) {
    if (row?.client_name) setupByName.set(String(row.client_name).trim().toLowerCase(), row);
  }
  const activeClients = (clientsRes?.data || []).filter((c) => {
    if (!isActiveClientRow(c)) return false;
    const key = String(c.client_name || "").trim().toLowerCase();
    return Boolean(key) && !isClientRecordInSetupMode(c, setupByName.get(key));
  });

  const clientNameById = new Map(activeClients.map((c) => [c.id, String(c.client_name || "").trim()]));
  const stuckRepackClients = [];
  const STUCK_REPACK_THRESHOLD_MS = 6 * 3600 * 1000;
  for (const rb of repackBaselinesRes?.data || []) {
    const rName = clientNameById.get(rb?.client_id);
    if (!rName || rb?.needs_repack !== true) continue;
    const updMs = parseTimestampMs_(rb?.updated_at);
    if (updMs > 0 && Date.now() - updMs > STUCK_REPACK_THRESHOLD_MS) {
      stuckRepackClients.push({
        clientName: rName,
        hrsPending: Math.round((Date.now() - updMs) / 3600000),
      });
    }
  }

  const bloatedClients = [];
  const driftClients = [];
  const errorClientsMap = new Map();
  const legacyErrorClientsMap = new Map();
  const wipedFormulaIssues = [];
  const ghostSlotIssues = [];
  const duplicateJobClients = [];
  const crmBurstClients = [];
  const stage5HealthIssues = [];
  const bridgeCapacityOverflowClients = [];
  const forensicIntegrityIssues = [];
  const pulseAlertsIntegrityIssues = [];
  const telemetryNowMs = Date.now();
  const isCorruptObj_ = (val) => val !== null && val !== undefined && (typeof val !== "object" || Array.isArray(val));
  const phase12Stage2IntegrityIssues = [];
  const issueByClient12 = new Map();
  const ensureClient12_ = (cName) => {
    if (!issueByClient12.has(cName)) {
      issueByClient12.set(cName, {
        clientName: cName,
        corruptMetaCount: 0,
        unmigratedCashMonthsCount: 0,
      });
    }
    return issueByClient12.get(cName);
  };

  const addErrorSampleTo_ = (errMap, legacyMap, clientName, loc, tabLabel = "") => {
    const resolvedTab = tabLabel || String(loc).split("!")[0];
    const isLegacyTab = NON_CORE_LEGACY_ERROR_TABS.has(resolvedTab);
    const targetMap = isLegacyTab ? legacyMap : errMap;
    const cur = targetMap.get(clientName) || {
      clientName,
      criticalCount: 0,
      samples: [],
      ...(isLegacyTab ? {} : { hasCoreCalcOrSalary: false }),
    };
    cur.criticalCount++;
    if (cur.samples.length < 5) cur.samples.push(loc);
    if (
      !isLegacyTab &&
      /^(Salaries|KeyInfo|Dashboard|ConfCalcs|PipeCalcs|Confirmed|Pipeline|Cash|Outgoings|OutgNotes|Budget|NBtoFind|MasterKeyInfo|pl_comp|inv_comp|dir_comp)!/i.test(
        loc
      )
    ) {
      cur.hasCoreCalcOrSalary = true;
    }
    targetMap.set(clientName, cur);
  };

  const scanGridForCriticalErrors = (clientName, tabLabel, grid) => {
    if (!Array.isArray(grid)) return;
    for (let r = 0; r < grid.length; r++) {
      const row = grid[r];
      if (!Array.isArray(row)) continue;
      for (let c = 0; c < row.length; c++) {
        const v = row[c];
        if (typeof v === "string" && CRITICAL_FORMULA_ERROR_RE.test(v.trim())) {
          addErrorSampleTo_(errorClientsMap, legacyErrorClientsMap, clientName, `${tabLabel}!R${r + 1}C${c + 1}`, tabLabel);
        }
      }
    }
  };

  const clientBuckets = await runWatchdogWithConcurrency_(activeClients, 4, async (c) => {
    const cName = c.client_name;
    const b = {
      cName,
      bloatedClients: [],
      driftClients: [],
      errorEntries: new Map(),
      legacyErrorEntries: new Map(),
      wipedFormulaIssues: [],
      ghostSlotIssues: [],
      duplicateJobClients: [],
      crmBurstClients: [],
      stage5HealthIssues: [],
      bridgeCapacityOverflowClients: [],
      forensicIntegrityIssues: [],
      pulseAlertsIntegrityIssues: [],
      telemetryErrors: [],
      corruptMetaCount: 0,
    };
    const addErrorSample = (clientName, loc, tabLabel = "") =>
      addErrorSampleTo_(b.errorEntries, b.legacyErrorEntries, clientName, loc, tabLabel);

    const isNonTest = !isTestWatchdogClient_(cName);
    const bridgeMode = String(c?.metadata?.sheet_bridge_mode || "off").trim().toLowerCase();
    const hasRealClientSheet = Boolean(c.client_sheet_id && !isVirtualSupabaseSheetId(c.client_sheet_id));
    const needsBridgeCap = isNonTest && bridgeMode === "live" && hasRealClientSheet;
    const needsPulseAlertsCheck =
      isNonTest && Boolean(alertsSchema?.alertsTableReady) && getClientAlertsExecMode(c) !== "legacy";
    const needsP12Meta = Boolean(phase12Stage2Schema.schemaReady);

    // 1 & 2. Bloat & Alignment Drift per client (scoped to c.id)
    const cJobs = await fetchPagedWatchdogRows_(
      client,
      "pulse_jobs",
      "id, client_id, tab_type, retainer_series_id, sheet_row_num, sheet_child_row_count, customer_name, job_name, project_code, start_date, end_date, revenue, direct_costs, recharged_expenses, jc_job_revenue, jc_start_date, jc_end_date, date_confirmed, is_job_costing, custom_formulas, field_formulas, semantic_formulas, extra_fields, created_at, updated_at",
      (q) => q.eq("client_id", c.id)
    );
    if (isNonTest) {
      const crmAnomaly = detectClientDuplicateJobsAndCrmBurst({
        clientName: cName,
        jobs: cJobs,
        nowMs: telemetryNowMs,
      });
      if (crmAnomaly.hasDuplicates) {
        b.duplicateJobClients.push({
          clientName: cName,
          duplicateGroupsCount: crmAnomaly.duplicateGroupsCount,
          maxDuplicateCopies: crmAnomaly.maxDuplicateCopies,
          samples: crmAnomaly.duplicateSamples,
        });
      }
      if (crmAnomaly.hasCrmBurst) {
        b.crmBurstClients.push({
          clientName: cName,
          recentCrmDealCount: crmAnomaly.recentCrmDealCount,
          preExistingDealCount: crmAnomaly.preExistingDealCount,
        });
      }
    }
    const cLayout = await fetchPagedWatchdogRows_(
      client,
      "pulse_sheet_bridge_layout_map",
      "id, client_id, tab_name, entity_type, entity_id, sheet_row_num",
      (q) => q.eq("client_id", c.id)
    ).catch(() => []);
    let baseRec = null;
    try {
      const baseRes = await client
        .from("pulse_sheet_bridge_baselines")
        .select("client_id, drive_version, updated_at")
        .eq("client_id", c.id)
        .maybeSingle();
      baseRec = baseRes?.data || null;
    } catch (_) {
      baseRec = null;
    }

    const blankCount = cJobs.filter(isBlankTemplatePulseJob_).length;
    const coordSeen = new Set();
    let dupCoords = 0;
    let orphanCount = 0;
    const jobById = new Map();
    const spansByTab = { confirmed: [], pipeline: [] };
    for (const j of cJobs) {
      jobById.set(j.id, j);
      const tt = String(j.tab_type || "confirmed").toLowerCase() === "pipeline" ? "pipeline" : "confirmed";
      const r1 = Number(j.sheet_row_num || 0);
      if (r1 >= 2) {
        const ck = `${tt}:${r1}`;
        if (coordSeen.has(ck)) dupCoords++;
        else coordSeen.add(ck);
        if (String(j.customer_name || "").trim() || String(j.job_name || "").trim()) {
          spansByTab[tt].push([r1, r1 + Math.max(0, Number(j.sheet_child_row_count || 0))]);
        }
      }
    }
    let jobLayoutTotal = 0;
    let orphanJobLayout = 0;
    for (const lm of cLayout) {
      if (lm.entity_type === "job") {
        jobLayoutTotal++;
        if (!jobById.has(lm.entity_id)) orphanJobLayout++;
      }
    }
    if (
      cJobs.length > BLOAT_WARN_ROWS ||
      blankCount >= 200 ||
      jobLayoutTotal > BLOAT_WARN_ROWS ||
      orphanJobLayout >= 200
    ) {
      b.bloatedClients.push({
        clientName: cName,
        pulseJobsTotal: cJobs.length,
        blankRows: blankCount,
        jobLayoutTotal,
        orphanJobLayout,
        layoutMapTotal: cLayout.length,
        severity:
          cJobs.length >= BLOAT_CRIT_ROWS || blankCount >= 1000 || orphanJobLayout >= 1000
            ? "critical"
            : "warning",
      });
    }
    for (const j of cJobs) {
      if (isBlankTemplatePulseJob_(j)) continue;
      if (String(j.customer_name || "").trim() || String(j.job_name || "").trim() || String(j.project_code || "").trim()) continue;
      if (j.sheet_row_num === null || j.sheet_row_num === undefined) continue;
      const tt = String(j.tab_type || "confirmed").toLowerCase() === "pipeline" ? "pipeline" : "confirmed";
      const r1 = Number(j.sheet_row_num || 0);
      const inSpan = spansByTab[tt].some(([s, e]) => r1 >= s && r1 <= e);
      if (!inSpan) orphanCount++;
    }
    let layoutMismatchCount = 0;
    for (const lm of cLayout) {
      if (lm.entity_type === "job" && jobById.has(lm.entity_id)) {
        const job = jobById.get(lm.entity_id);
        if (job.sheet_row_num == null || lm.sheet_row_num == null) continue;
        if (Number(lm.sheet_row_num) !== Number(job.sheet_row_num)) layoutMismatchCount++;
      }
    }
    const bridgeState = c.metadata?.sheet_bridge_state || {};
    const initialDriveLag =
      integrityGlobalControls.automationsEnabled &&
      Boolean(bridgeState.lastSyncedDriveVersion && baseRec?.drive_version) &&
      String(bridgeState.lastSyncedDriveVersion) !== String(baseRec.drive_version);
    let hasDriveLag = false;
    if (initialDriveLag) {
      let freshClient = c;
      let freshBase = baseRec;
      try {
        const [freshClientRes, freshBaseRes] = await Promise.all([
          client.from("clients").select("metadata").eq("id", c.id).maybeSingle(),
          client
            .from("pulse_sheet_bridge_baselines")
            .select("drive_version, updated_at")
            .eq("client_id", c.id)
            .maybeSingle(),
        ]);
        if (freshClientRes?.data) freshClient = freshClientRes.data;
        if (freshBaseRes?.data) freshBase = freshBaseRes.data;
      } catch (_) {
        freshClient = c;
        freshBase = baseRec;
      }
      const freshSyncedVer = freshClient?.metadata?.sheet_bridge_state?.lastSyncedDriveVersion;
      const freshBaseVer = freshBase?.drive_version;
      const baseUpdatedMs = parseTimestampMs_(freshBase?.updated_at);
      hasDriveLag =
        Boolean(freshSyncedVer && freshBaseVer) &&
        String(freshSyncedVer) !== String(freshBaseVer) &&
        (!baseUpdatedMs || Date.now() - baseUpdatedMs > DRIVE_LAG_GRACE_MS);
    }
    if (dupCoords > 0 || orphanCount > 0 || layoutMismatchCount > 0 || hasDriveLag) {
      b.driftClients.push({
        clientName: cName,
        dupCoords,
        orphanCount,
        layoutMismatchCount,
        hasDriveLag,
      });
    }

    // Single-pass loaders for employees, outgoings, and budget items reused across
    // pulse_alerts FK check, bridge capacity check, and Phase 12 Stage 2 metadata check.
    const needsEmp = needsPulseAlertsCheck || needsBridgeCap || needsP12Meta;
    const needsOutg = needsPulseAlertsCheck || needsBridgeCap || needsP12Meta;
    const needsBud = needsBridgeCap || needsP12Meta;

    const loadSharedInputTables_ = async () => {
      const empCols = needsP12Meta
        ? "id, sheet_row_num, employee_name, metadata, updated_at"
        : "id, sheet_row_num, employee_name, updated_at";
      const outgCols = needsP12Meta
        ? "id, section, sheet_row_num, name, is_system_row, metadata, updated_at"
        : "id, section, sheet_row_num, name, is_system_row, updated_at";
      const budCols = needsP12Meta
        ? "id, sheet_row_num, name, metadata, updated_at"
        : "id, sheet_row_num, name, updated_at";
      const [empRows, outgRows, budRows] = await Promise.all([
        needsEmp
          ? safeWatchdogQuery_(async () => {
            try {
              return { data: await fetchPagedWatchdogRows_(client, "pulse_employees", empCols, (q) => q.eq("client_id", c.id)), error: null };
            } catch (e) {
              if (needsP12Meta && /metadata/i.test(String(e?.message || e))) {
                return { data: await fetchPagedWatchdogRows_(client, "pulse_employees", "id, sheet_row_num, employee_name, updated_at", (q) => q.eq("client_id", c.id)), error: null };
              }
              throw e;
            }
          }, { telemetryErrors: b.telemetryErrors, clientName: cName, check: needsP12Meta ? "p12s2_emp_meta" : "bridge_cap_employees" })
          : Promise.resolve({ data: null, skipped: true }),
        needsOutg
          ? safeWatchdogQuery_(async () => {
            try {
              return { data: await fetchPagedWatchdogRows_(client, "pulse_outgoing_items", outgCols, (q) => q.eq("client_id", c.id)), error: null };
            } catch (e) {
              if (needsP12Meta && /metadata/i.test(String(e?.message || e))) {
                return { data: await fetchPagedWatchdogRows_(client, "pulse_outgoing_items", "id, section, sheet_row_num, name, is_system_row, updated_at", (q) => q.eq("client_id", c.id)), error: null };
              }
              throw e;
            }
          }, { telemetryErrors: b.telemetryErrors, clientName: cName, check: needsP12Meta ? "p12s2_outg_meta" : "bridge_cap_outgoings" })
          : Promise.resolve({ data: null, skipped: true }),
        needsBud
          ? safeWatchdogQuery_(async () => {
            try {
              return { data: await fetchPagedWatchdogRows_(client, "pulse_budget_items", budCols, (q) => q.eq("client_id", c.id)), error: null };
            } catch (e) {
              if (needsP12Meta && /metadata/i.test(String(e?.message || e))) {
                return { data: await fetchPagedWatchdogRows_(client, "pulse_budget_items", "id, sheet_row_num, name, updated_at", (q) => q.eq("client_id", c.id)), error: null };
              }
              throw e;
            }
          }, { telemetryErrors: b.telemetryErrors, clientName: cName, check: needsP12Meta ? "p12s2_bud_meta" : "bridge_cap_budget" })
          : Promise.resolve({ data: null, skipped: true }),
      ]);
      return {
        emps: Array.isArray(empRows?.data) ? empRows.data : null,
        outgs: Array.isArray(outgRows?.data) ? outgRows.data : null,
        buds: Array.isArray(budRows?.data) ? budRows.data : null,
      };
    };

    const sharedInputsPromise = loadSharedInputTables_();

    // 2b. Ghost formula-only slots & duplicate =AG/=AH clones on the same job + 2c. Forensic FK/scalar invariants
    let cInvs = [];
    let cExps = [];
    let slotTablesLoaded = false;
    try {
      const [invsRes, expsRes] = await Promise.all([
        fetchPagedWatchdogRows_(
          client,
          "pulse_job_invoices",
          "id, job_id, row_offset, slot_index, amount, invoice_ref, send_date, status, of_which_recharged, cost_month, is_placeholder, accounting_invoice_id, retainer_period_id, custom_formulas, cell_notes, field_notes, updated_at",
          (q) => q.eq("client_id", c.id)
        ),
        fetchPagedWatchdogRows_(
          client,
          "pulse_job_expenses",
          "id, job_id, row_offset, slot_index, amount, external_app_id, description, received_date, status, is_placeholder, accounting_direct_cost_id, custom_formulas, cell_notes, field_notes, updated_at",
          (q) => q.eq("client_id", c.id)
        ),
      ]);
      cInvs = invsRes;
      cExps = expsRes;
      slotTablesLoaded = true;

      let ghostCount = 0;
      let duplicateCloneCount = 0;
      const sampleSet = new Set();
      const formatJobSample_ = (jobId) => {
        const j = jobById.get(jobId);
        if (!j) return `Job ${String(jobId || "").slice(0, 8)}`;
        const tabLabel = String(j.tab_type || "confirmed").toLowerCase() === "pipeline" ? "Pipeline" : "Confirmed";
        const label = [j.customer_name, j.job_name].filter(Boolean).join(" — ");
        return `${tabLabel} Row ${j.sheet_row_num || "?"}${label ? ` (${label})` : ""}`;
      };

      const invByJobFormula = new Map();
      for (const inv of cInvs) {
        if (isEmptyGhostFormulaSlot_(inv, "invoice")) {
          ghostCount++;
          if (sampleSet.size < 5) sampleSet.add(formatJobSample_(inv.job_id));
        }
        const rawF = String(inv?.custom_formulas?.["0"] || "").trim();
        if (/^=\$?AG\$?\d+$/i.test(rawF)) {
          const k = `${inv.job_id}::${rawF.toUpperCase()}`;
          if (!invByJobFormula.has(k)) invByJobFormula.set(k, []);
          invByJobFormula.get(k).push(inv);
        }
      }
      for (const list of invByJobFormula.values()) {
        if (list.length >= 2 && list.some((i) => !String(i.invoice_ref || "").trim())) {
          duplicateCloneCount += list.length - 1;
          if (sampleSet.size < 5) sampleSet.add(formatJobSample_(list[0].job_id));
        }
      }

      const expByJobFormula = new Map();
      for (const exp of cExps) {
        if (isEmptyGhostFormulaSlot_(exp, "expense")) {
          ghostCount++;
          if (sampleSet.size < 5) sampleSet.add(formatJobSample_(exp.job_id));
        }
        const rawF = String(exp?.custom_formulas?.["1"] || "").trim();
        if (/^=\$?AH\$?\d+$/i.test(rawF)) {
          const k = `${exp.job_id}::${rawF.toUpperCase()}`;
          if (!expByJobFormula.has(k)) expByJobFormula.set(k, []);
          expByJobFormula.get(k).push(exp);
        }
      }
      for (const list of expByJobFormula.values()) {
        if (
          list.length >= 2 &&
          list.some((e) => !String(e.external_app_id || "").trim() && !String(e.description || "").trim())
        ) {
          duplicateCloneCount += list.length - 1;
          if (sampleSet.size < 5) sampleSet.add(formatJobSample_(list[0].job_id));
        }
      }

      if (ghostCount > 0 || duplicateCloneCount > 0) {
        b.ghostSlotIssues.push({
          clientName: cName,
          ghostCount,
          duplicateCloneCount,
          samples: [...sampleSet],
        });
      }
    } catch (subErr) {
      b.telemetryErrors.push({
        clientName: cName,
        check: "ghost_formula_slots",
        error: String(subErr?.message || subErr).slice(0, 200),
      });
      const prevClientIssues = (Array.isArray(prevTelemetry?.ghostSlotIssues) ? prevTelemetry.ghostSlotIssues : [])
        .filter((x) => x?.clientName === cName);
      b.ghostSlotIssues.push(...prevClientIssues);
    }

    // 2c. Forensic relational invariants (orphan FKs + stale job scalar vs semantic_formulas._computed)
    let acctInvsMetaChecked = false;
    try {
      if (!slotTablesLoaded) throw new Error("Skipped forensic FK check because child slot tables failed to load");
      const [acctInvs, acctExps, retPeriods] = await Promise.all([
        (async () => {
          if (needsP12Meta) {
            try {
              const rows = await fetchPagedWatchdogRows_(
                client,
                "accounting_invoices",
                "id, record_kind, credit_note_meta",
                (q) => q.eq("client_id", c.id)
              );
              acctInvsMetaChecked = true;
              return rows;
            } catch (e) {
              if (!/credit_note_meta|record_kind/i.test(String(e?.message || e))) throw e;
            }
          }
          return await fetchPagedWatchdogRows_(client, "accounting_invoices", "id", (q) => q.eq("client_id", c.id));
        })(),
        fetchPagedWatchdogRows_(client, "accounting_direct_costs", "id", (q) => q.eq("client_id", c.id)),
        fetchPagedWatchdogRows_(client, "pulse_retainer_periods", "id", (q) => q.eq("client_id", c.id)),
      ]);
      if (needsP12Meta && acctInvsMetaChecked) {
        for (const r of acctInvs || []) {
          if (String(r?.record_kind || "").toLowerCase() === "invoice" && isCorruptObj_(r?.credit_note_meta)) {
            b.corruptMetaCount++;
          }
        }
      }
      const acctInvIdSet = new Set((acctInvs || []).map((r) => r.id));
      const acctExpIdSet = new Set((acctExps || []).map((r) => r.id));
      const retPeriodIdSet = new Set((retPeriods || []).map((r) => r.id));
      const forensicIssue = evaluateClientForensicInvariants_({
        clientName: cName,
        jobs: cJobs,
        jobInvoices: cInvs,
        jobExpenses: cExps,
        accountingInvoiceIds: acctInvIdSet,
        accountingDirectCostIds: acctExpIdSet,
        retainerPeriodIds: retPeriodIdSet,
      });
      if (forensicIssue) b.forensicIntegrityIssues.push(forensicIssue);

      // 2d. Relational pulse_alerts orphan FK & sweep freshness check
      if (needsPulseAlertsCheck) {
        try {
          const paSelectCols = alertsSchema?.cachedOptionsReady
            ? "id, status, first_seen_at, snoozed_until, last_rechecked_at, job_id, secondary_job_id, job_invoice_id, job_expense_id, retainer_period_id, outgoing_item_id, employee_id, accounting_invoice_id, accounting_direct_cost_id, cached_options_json"
            : "id, status, first_seen_at, snoozed_until, last_rechecked_at, job_id, secondary_job_id, job_invoice_id, job_expense_id, retainer_period_id, outgoing_item_id, employee_id, accounting_invoice_id, accounting_direct_cost_id";
          const [cPulseAlerts, sharedInputs] = await Promise.all([
            fetchPagedWatchdogRows_(client, "pulse_alerts", paSelectCols, (q) => q.eq("client_id", c.id)),
            sharedInputsPromise,
          ]);
          const cOutgIds = sharedInputs.outgs || [];
          const cEmpIds = sharedInputs.emps || [];
          const invIdSet = new Set((cInvs || []).map((r) => r.id));
          const expIdSet = new Set((cExps || []).map((r) => r.id));
          const outgIdSet = new Set(cOutgIds.map((r) => r.id));
          const empIdSet = new Set(cEmpIds.map((r) => r.id));
          let orphanFkCount = 0;
          let overdueSnoozedCount = 0;
          let overduePendingCount = 0;
          let corruptCachedOptionsCount = 0;
          const candidateOverduePendingIds = [];
          for (const pa of cPulseAlerts || []) {
            if (pa?.job_id && !jobById.has(pa.job_id)) orphanFkCount++;
            if (pa?.secondary_job_id && !jobById.has(pa.secondary_job_id)) orphanFkCount++;
            if (pa?.job_invoice_id && !invIdSet.has(pa.job_invoice_id)) orphanFkCount++;
            if (pa?.job_expense_id && !expIdSet.has(pa.job_expense_id)) orphanFkCount++;
            if (pa?.retainer_period_id && !retPeriodIdSet.has(pa.retainer_period_id)) orphanFkCount++;
            if (pa?.outgoing_item_id && !outgIdSet.has(pa.outgoing_item_id)) orphanFkCount++;
            if (pa?.employee_id && !empIdSet.has(pa.employee_id)) orphanFkCount++;
            if (pa?.accounting_invoice_id && !acctInvIdSet.has(pa.accounting_invoice_id)) orphanFkCount++;
            if (pa?.accounting_direct_cost_id && !acctExpIdSet.has(pa.accounting_direct_cost_id)) orphanFkCount++;
            if (typeof pa?.cached_options_json === "string" && pa.cached_options_json.trim()) {
              try {
                JSON.parse(pa.cached_options_json);
              } catch {
                corruptCachedOptionsCount++;
              }
            }
            if (integrityGlobalControls.alertSweepsEnabled) {
              if (pa?.status === "snoozed") {
                const snoozeUntilMs = parseTimestampMs_(pa?.snoozed_until);
                if (snoozeUntilMs > 0 && telemetryNowMs - snoozeUntilMs > 6 * 3600 * 1000) {
                  overdueSnoozedCount++;
                }
              } else if (pa?.status === "pending_automation") {
                const pendingBaseMs =
                  parseTimestampMs_(pa?.first_seen_at) || parseTimestampMs_(pa?.last_rechecked_at);
                if (pendingBaseMs > 0 && telemetryNowMs - pendingBaseMs > 20 * 3600 * 1000) {
                  if (pa?.id) candidateOverduePendingIds.push(pa.id);
                }
              }
            }
          }
          if (candidateOverduePendingIds.length > 0) {
            for (let i = 0; i < candidateOverduePendingIds.length; i += 200) {
              const idChunk = candidateOverduePendingIds.slice(i, i + 200);
              const detailRes = await safeWatchdogQuery_(
                () =>
                  client
                    .from("pulse_alerts")
                    .select("id, first_seen_at, last_rechecked_at, payload, history")
                    .eq("client_id", c.id)
                    .in("id", idChunk),
                { telemetryErrors: b.telemetryErrors, clientName: cName, check: "pulse_alerts_pending_episode" }
              );
              if (!detailRes?.error && Array.isArray(detailRes?.data)) {
                for (const detailRow of detailRes.data) {
                  const episodeStartMs = resolvePendingAutomationEpisodeStartMs_(detailRow);
                  if (episodeStartMs > 0 && telemetryNowMs - episodeStartMs > 20 * 3600 * 1000) {
                    overduePendingCount++;
                  }
                }
              }
            }
          }
          if (orphanFkCount > 0 || overdueSnoozedCount > 0 || overduePendingCount > 0 || corruptCachedOptionsCount > 0) {
            b.pulseAlertsIntegrityIssues.push({
              clientName: cName,
              mode: getClientAlertsExecMode(c),
              orphanFkCount,
              overdueSnoozedCount,
              overduePendingCount,
              corruptCachedOptionsCount,
            });
          }
        } catch (paErr) {
          b.telemetryErrors.push({
            clientName: cName,
            check: "pulse_alerts_integrity",
            error: String(paErr?.message || paErr).slice(0, 200),
          });
          const prevPa = (
            Array.isArray(prevTelemetry?.pulseAlertsIntegrityIssues)
              ? prevTelemetry.pulseAlertsIntegrityIssues
              : []
          ).filter((x) => x?.clientName === cName);
          b.pulseAlertsIntegrityIssues.push(...prevPa);
        }
      }
    } catch (subErr) {
      b.telemetryErrors.push({
        clientName: cName,
        check: "forensic_invariants",
        error: String(subErr?.message || subErr).slice(0, 200),
      });
      const prevForensic = (Array.isArray(prevTelemetry?.forensicIntegrityIssues) ? prevTelemetry.forensicIntegrityIssues : [])
        .filter((x) => x?.clientName === cName);
      b.forensicIntegrityIssues.push(...prevForensic);
      const prevPa = (Array.isArray(prevTelemetry?.pulseAlertsIntegrityIssues) ? prevTelemetry.pulseAlertsIntegrityIssues : [])
        .filter((x) => x?.clientName === cName);
      b.pulseAlertsIntegrityIssues.push(...prevPa);
    }

    // 3 & 4. Critical Formula Errors Across Live Relational Statement & Rollup Tables
    try {
      const [stmtRows, cashRows, vatRows, y0Rows, nbRes] = await Promise.all([
        fetchPagedWatchdogRows_(
          client,
          "pulse_financial_statements",
          "id, statement_type, row_index, fy1_months, fy2_months, fy3_months, raw_row, updated_at",
          (q) => q.eq("client_id", c.id)
        ),
        fetchPagedWatchdogRows_(
          client,
          "pulse_cashflow_lines",
          "id, row_index, monthly_values, raw_row",
          (q) => q.eq("client_id", c.id)
        ),
        fetchPagedWatchdogRows_(
          client,
          "pulse_vat_schedules",
          "id, row_index, fy1_months, fy2_months, fy3_months, raw_row",
          (q) => q.eq("client_id", c.id)
        ),
        fetchPagedWatchdogRows_(
          client,
          "pulse_year0_lines",
          "id, row_index, fy0_months, raw_row",
          (q) => q.eq("client_id", c.id)
        ),
        client
          .from("pulse_nb_to_find")
          .select("reconciled_rollups, salaries_rollups, outgoings_rollups, budget_rollups")
          .eq("client_id", c.id)
          .maybeSingle(),
      ]);
      const scanValList = (tabLabel, rowNum1, arr, colOffset = 0) => {
        if (!Array.isArray(arr)) return;
        for (let i = 0; i < arr.length; i++) {
          const v = arr[i];
          if (typeof v === "string" && CRITICAL_FORMULA_ERROR_RE.test(v.trim())) {
            addErrorSample(cName, `${tabLabel}!R${rowNum1}C${colOffset + i + 1}`, tabLabel);
          }
        }
      };
      for (const r of stmtRows) {
        const st = String(r.statement_type || "").toLowerCase();
        const tabLabel = st === "dashboard" ? "Dashboard" : st === "gp_by_pl" ? "GPbyPL" : "Performance";
        const rn = Number(r.row_index) || 1;
        scanValList(tabLabel, rn, r.raw_row, 0);
        scanValList(tabLabel, rn, r.fy1_months, 6);
        scanValList(tabLabel, rn, r.fy2_months, 21);
        scanValList(tabLabel, rn, r.fy3_months, 36);
      }
      for (const r of cashRows) {
        const rn = Number(r.row_index) || 1;
        scanValList("Cash", rn, r.raw_row, 0);
        scanValList("Cash", rn, r.monthly_values, 1);
      }
      for (const r of vatRows) {
        const rn = Number(r.row_index) || 1;
        scanValList("VAT", rn, r.raw_row, 0);
        scanValList("VAT", rn, r.fy1_months, 1);
        scanValList("VAT", rn, r.fy2_months, 13);
        scanValList("VAT", rn, r.fy3_months, 25);
      }
      for (const r of y0Rows) {
        const rn = Number(r.row_index) || 1;
        scanValList("Year0Data", rn, r.raw_row, 0);
        scanValList("Year0Data", rn, r.fy0_months, 56);
      }
      const nbRec = nbRes?.data;
      for (const [tabLabel, blob] of [
        ["NBtoFind", nbRec?.reconciled_rollups],
        ["Salaries", nbRec?.salaries_rollups],
        ["Outgoings", nbRec?.outgoings_rollups],
        ["Budget", nbRec?.budget_rollups],
      ]) {
        const rowsObj = blob?.rows;
        if (!rowsObj || typeof rowsObj !== "object") continue;
        for (const [rKey, rMap] of Object.entries(rowsObj)) {
          if (!rMap || typeof rMap !== "object") continue;
          const rn = (Number(rKey) || 0) + 1;
          for (const [cKey, v] of Object.entries(rMap)) {
            if (typeof v === "string" && CRITICAL_FORMULA_ERROR_RE.test(v.trim())) {
              addErrorSample(cName, `${tabLabel}!R${rn}C${(Number(cKey) || 0) + 1}`, tabLabel);
            }
          }
        }
      }

      // Check #10 (Post-Stage-4E): Verify pure_relational tenants have hydrated relational core tables
      if (isNonTest) {
        const [tkiRes, discRes] = await Promise.all([
          client
            .from("tenant_key_info")
            .select("client_id, fy_start_date, fy_count, sheet_fy_start_date, key_info_extra, crm_tool")
            .eq("client_id", c.id)
            .maybeSingle(),
          client.from("pulse_discrepancies").select("domain").eq("client_id", c.id).eq("side", "meta").limit(5),
        ]);
        const stmtTypes = new Set(stmtRows.map((r) => String(r.statement_type || "").toLowerCase()));
        if (!tkiRes?.error && !tkiRes?.data) {
          b.wipedFormulaIssues.push({ clientName: cName, tab: "KeyInfo", kind: "unhydrated_relational_table" });
        }
        if (!stmtTypes.has("dashboard")) {
          b.wipedFormulaIssues.push({ clientName: cName, tab: "Dashboard", kind: "unhydrated_relational_table" });
        }
        if (!stmtTypes.has("performance")) {
          b.wipedFormulaIssues.push({ clientName: cName, tab: "Performance", kind: "unhydrated_relational_table" });
        }
        if (cashRows.length === 0) {
          b.wipedFormulaIssues.push({ clientName: cName, tab: "Cash", kind: "unhydrated_relational_table" });
        }
        if (vatRows.length === 0) {
          b.wipedFormulaIssues.push({ clientName: cName, tab: "VAT", kind: "unhydrated_relational_table" });
        }
        if (!discRes?.error && (!Array.isArray(discRes?.data) || discRes.data.length === 0)) {
          b.wipedFormulaIssues.push({ clientName: cName, tab: "Discrepancies", kind: "unhydrated_relational_table" });
        }

        // Stage 5: Time-series hydration, DAG freshness, error tokens & headline parity
        const hasNonBlankJobs = cJobs.some((j) => !isBlankTemplatePulseJob_(j));
        const STAGE5_CORE_SCOPES = ["dashboard", "performance", "cashflow", "vat"];
        const stage7Status = await checkStage7SchemaStatus({ supabase: client }).catch(() => ({ dagSeqColsReady: false }));
        const dagWatchdogCols = stage7Status?.dagSeqColsReady
          ? "id, fy_start_date, fy_count, computed_at, updated_at, inputs_dirty_seq, calc_clean_seq, dirty_marked_at"
          : "id, fy_start_date, fy_count, computed_at, updated_at";
        const [dagRes, msErrRes, jprRes, outgTxnErrRes, plAdjErrRes, ...scopeProbes] = await Promise.all([
          safeWatchdogQuery_(() =>
            client
              .from("pulse_calc_dag_states")
              .select(dagWatchdogCols)
              .eq("client_id", c.id)
              .eq("scenario_id", "base")
              .maybeSingle(),
            { telemetryErrors: b.telemetryErrors, clientName: cName, check: "pulse_calc_dag_states" }
          ),
          safeWatchdogQuery_(() => probeMetricSeriesErrorsForClient_(client, c.id), {
            telemetryErrors: b.telemetryErrors,
            clientName: cName,
            check: "pulse_metric_series_errors",
          }),
          hasNonBlankJobs
            ? safeWatchdogQuery_(() =>
                client
                  .from("pulse_job_period_recognitions")
                  .select("id")
                  .eq("client_id", c.id)
                  .eq("scenario_id", "base")
                  .limit(1),
                { telemetryErrors: b.telemetryErrors, clientName: cName, check: "pulse_job_period_recognitions" }
              )
            : Promise.resolve({ skipped: true }),
          safeWatchdogQuery_(() =>
            client
              .from("pulse_outgoing_period_transactions")
              .select("period_ym, category, supplier_desc")
              .eq("client_id", c.id)
              .or("category.like.#%,supplier_desc.like.#%")
              .limit(10),
            { telemetryErrors: b.telemetryErrors, clientName: cName, check: "pulse_outgoing_period_transactions" }
          ),
          safeWatchdogQuery_(() =>
            client
              .from("pulse_pl_adjustments")
              .select("month_key, account_name, amount")
              .eq("client_id", c.id)
              .not("account_name", "is", null)
              .like("account_name", "#%")
              .limit(20),
            { telemetryErrors: b.telemetryErrors, clientName: cName, check: "pulse_pl_adjustments" }
          ),
          ...STAGE5_CORE_SCOPES.map((scope) =>
            safeWatchdogQuery_(() =>
              client
                .from("pulse_metric_series")
                .select("id")
                .eq("client_id", c.id)
                .eq("scenario_id", "base")
                .eq("statement_scope", scope)
                .limit(1),
              { telemetryErrors: b.telemetryErrors, clientName: cName, check: `pulse_metric_series_${scope}` }
            )
          ),
        ]);

        for (const er of msErrRes?.data || []) {
          const tv = String(er?.text_value || "").trim();
          if (CRITICAL_FORMULA_ERROR_RE.test(tv)) {
            const scopeLabel = String(er?.statement_scope || "MetricSeries").trim();
            addErrorSample(cName, `${scopeLabel}!${er?.metric_key || "?"}@${er?.period_ym || "?"}`, scopeLabel);
          }
        }
        for (const txErr of outgTxnErrRes?.data || []) {
          const cat = String(txErr?.category || "").trim();
          const sup = String(txErr?.supplier_desc || "").trim();
          if (CRITICAL_FORMULA_ERROR_RE.test(cat) || CRITICAL_FORMULA_ERROR_RE.test(sup)) {
            addErrorSample(cName, `OutgoingsTxn!${txErr?.period_ym || "?"}`, "Outgoings");
          }
        }
        for (const adjErr of plAdjErrRes?.data || []) {
          const acct = String(adjErr?.account_name || "").trim();
          // Legacy zero-amount unauthorized IMPORTRANGE lines carry 0 financial impact; flag only non-zero errors
          if (Number(adjErr?.amount || 0) !== 0 && CRITICAL_FORMULA_ERROR_RE.test(acct)) {
            addErrorSample(cName, `PLAdjustments!${adjErr?.month_key || "?"}`, "Outgoings");
          }
        }

        if (stmtRows.length > 0) {
          let pendingInputLagCandidate = null;
          if (!dagRes?.error && !dagRes?.data) {
            b.stage5HealthIssues.push({
              clientName: cName,
              kind: "missing_calc_dag_state",
              detail: "Base calculation DAG state is missing",
            });
          } else if (dagRes?.data) {
            const latestStmtMs = stmtRows.reduce(
              (maxMs, r) => Math.max(maxMs, parseTimestampMs_(r?.updated_at)),
              0
            );
            const dagMs = parseTimestampMs_(dagRes.data.computed_at || dagRes.data.updated_at);
            let latestInputMs = 0;
            let latestInputLabel = "";
            const bumpMaxTs = (rows, label) => {
              for (const r of rows || []) {
                const ms = parseTimestampMs_(r?.updated_at);
                if (ms > latestInputMs) {
                  latestInputMs = ms;
                  latestInputLabel = label;
                }
              }
            };
            bumpMaxTs(cJobs, "pulse_jobs");
            bumpMaxTs(cInvs, "pulse_job_invoices");
            bumpMaxTs(cExps, "pulse_job_expenses");

            const sharedForTs = await sharedInputsPromise;
            const probeLatestUpdatedAt_ = (table) =>
              safeWatchdogQuery_(() =>
                client
                  .from(table)
                  .select("updated_at")
                  .eq("client_id", c.id)
                  .order("updated_at", { ascending: false })
                  .limit(1),
                { telemetryErrors: b.telemetryErrors, clientName: cName, check: `dag_ts_${table}` }
              );
            const [outgLatestRes, empLatestRes, budLatestRes, cashAdjLatestRes, taxBillLatestRes] = await Promise.all([
              Array.isArray(sharedForTs?.outgs) ? Promise.resolve({ data: sharedForTs.outgs }) : probeLatestUpdatedAt_("pulse_outgoing_items"),
              Array.isArray(sharedForTs?.emps) ? Promise.resolve({ data: sharedForTs.emps }) : probeLatestUpdatedAt_("pulse_employees"),
              Array.isArray(sharedForTs?.buds) ? Promise.resolve({ data: sharedForTs.buds }) : probeLatestUpdatedAt_("pulse_budget_items"),
              probeLatestUpdatedAt_("pulse_cash_adjustments"),
              probeLatestUpdatedAt_("pulse_tax_bills"),
            ]);
            bumpMaxTs(outgLatestRes?.data, "pulse_outgoing_items");
            bumpMaxTs(empLatestRes?.data, "pulse_employees");
            bumpMaxTs(budLatestRes?.data, "pulse_budget_items");
            bumpMaxTs(cashAdjLatestRes?.data, "pulse_cash_adjustments");
            bumpMaxTs(taxBillLatestRes?.data, "pulse_tax_bills");

            const dirtySeqVal = Number(dagRes.data.inputs_dirty_seq || 0);
            const cleanSeqVal = Number(dagRes.data.calc_clean_seq || 0);
            const dirtyMarkedMs = parseTimestampMs_(dagRes.data.dirty_marked_at);
            if (
              stage7Status?.dagSeqColsReady &&
              dirtySeqVal > cleanSeqVal &&
              dirtyMarkedMs > 0 &&
              telemetryNowMs - dirtyMarkedMs > 30 * 60 * 1000
            ) {
              b.stage5HealthIssues.push({
                clientName: cName,
                kind: "stale_calc_dag_state",
                detail: `Dirty calc sequence uncleaned for ${Math.round((telemetryNowMs - dirtyMarkedMs) / 60000)} min (dirty=${dirtySeqVal}, clean=${cleanSeqVal})`,
              });
            } else if (latestStmtMs > 0 && dagMs > 0 && latestStmtMs - dagMs > 60 * 60 * 1000) {
              b.stage5HealthIssues.push({
                clientName: cName,
                kind: "stale_calc_dag_state",
                detail: `DAG state lags statements by ${Math.round((latestStmtMs - dagMs) / 60000)} min`,
              });
            } else if (latestInputMs > 0 && dagMs > 0 && latestInputMs - dagMs > 2 * 60 * 60 * 1000) {
              const lagMinutes = Math.round((latestInputMs - dagMs) / 60000);
              const label = latestInputLabel || "inputs";
              if (!stage7Status?.dagSeqColsReady) {
                b.stage5HealthIssues.push({
                  clientName: cName,
                  kind: "stale_calc_dag_state",
                  detail: `DAG state lags ${label} by ${lagMinutes} min`,
                });
              } else {
                pendingInputLagCandidate = { label, lagMinutes };
              }
            }
          }

          const missingScopes = [];
          for (let sIdx = 0; sIdx < STAGE5_CORE_SCOPES.length; sIdx++) {
            const pRes = scopeProbes[sIdx];
            if (!pRes?.error && (!Array.isArray(pRes?.data) || pRes.data.length === 0)) {
              missingScopes.push(STAGE5_CORE_SCOPES[sIdx]);
            }
          }
          if (missingScopes.length > 0) {
            b.stage5HealthIssues.push({
              clientName: cName,
              kind: "missing_metric_series_scope",
              detail: `Missing pulse_metric_series scope(s): ${missingScopes.join(", ")}`,
            });
          }

          if (hasNonBlankJobs && !jprRes?.skipped && !jprRes?.error && (!Array.isArray(jprRes?.data) || jprRes.data.length === 0)) {
            b.stage5HealthIssues.push({
              clientName: cName,
              kind: "missing_job_recognitions",
              detail: "Job period recognitions empty despite active jobs",
            });
          }

          // Stage 5 full-row parity check (3-FY Bridge SQL tables vs Portal pulse_metric_series)
          // Reuses `vatRows` loaded above instead of re-querying `pulse_vat_schedules`.
          if (dagRes?.data && tkiRes?.data) {
            const dual = computeDualFyCalendars(tkiRes.data);
            const bridgeCal = dual?.bridgeFyCalendar || dual?.pulseFyCalendar || null;
            const yms = (bridgeCal?.months || [])
              .slice(0, 36)
              .map((m) => m.ym)
              .filter(Boolean);
            if (yms.length > 0) {
              const msAllRes = await safeWatchdogQuery_(
                async () => ({
                  data: await fetchPaginatedMetricSeriesByScopes(client, c.id, {
                    scenarioId: "base",
                    scopes: ["performance", "dashboard", "gp_by_pl", "vat", "cashflow"],
                    selectCols: "statement_scope, row_index, period_ym, numeric_value",
                    extraFilterFn: (q) => q.in("period_ym", yms),
                  }),
                  error: null,
                }),
                { telemetryErrors: b.telemetryErrors, clientName: cName, check: "metric_series_bridge_parity" }
              );
              if (!msAllRes?.error) {
                const fullParity = verifyClientMetricSeriesVsBridgeTablesParity({
                  clientName: cName,
                  bridgeFyCalendar: bridgeCal,
                  statementsRows: stmtRows,
                  cashflowLineRows: cashRows,
                  vatScheduleRows: vatRows || [],
                  metricSeriesRows: msAllRes?.data || [],
                  tolerance: 0.05,
                });
                if (!fullParity.ok) {
                  b.stage5HealthIssues.push({
                    clientName: cName,
                    kind: "metric_series_statement_drift",
                    detail: `${fullParity.diffCount} cell(s) drifted (max=${fullParity.maxDiff}, e.g. ${fullParity.violations[0] || ""})`,
                  });
                }
              }
            }
          }

          // L10: Cash compiler equivalence, zero-sum timing shifts & multi-FY roll-forward identities
          let cfInvRes = null;
          if (cashRows.length > 0) {
            cfInvRes = await safeWatchdogQuery_(() =>
              verifyClientCashflowInvariants({
                supabase: client,
                clientId: c.id,
                clientName: cName,
                cashflowLineRows: cashRows,
                includeCalcSnapshot: Boolean(pendingInputLagCandidate),
              }),
              { telemetryErrors: b.telemetryErrors, clientName: cName, check: "cashflow_invariants" }
            );
            if (cfInvRes && !cfInvRes.error && cfInvRes.ok === false && Array.isArray(cfInvRes.violations) && cfInvRes.violations.length > 0) {
              b.stage5HealthIssues.push({
                clientName: cName,
                kind: "cashflow_invariant_violation",
                detail: cfInvRes.violations[0],
              });
            }
          }

          // When Stage 7 durable sequences show clean (dirty <= clean), only report input timestamp lag
          // if persisted statements/cashflow actually diverge from a fresh pure-relational calculation.
          if (pendingInputLagCandidate) {
            const calcSnap =
              cfInvRes && (cfInvRes.calcResult || cfInvRes.error)
                ? cfInvRes
                : await safeWatchdogQuery_(
                    () =>
                      verifyClientCashflowInvariants({
                        supabase: client,
                        clientId: c.id,
                        clientName: cName,
                        cashflowLineRows: [],
                        includeCalcSnapshot: true,
                      }),
                    { telemetryErrors: b.telemetryErrors, clientName: cName, check: "dag_input_lag_drift_verify" }
                  );
            if (calcSnap?.error || !calcSnap?.calcResult) {
              b.stage5HealthIssues.push({
                clientName: cName,
                kind: "stale_calc_dag_state",
                detail: `DAG state lags ${pendingInputLagCandidate.label} by ${pendingInputLagCandidate.lagMinutes} min`,
              });
            } else {
              const driftCheck = countPersistedStatementsVsCalcDrift({
                statementsRows: stmtRows,
                cashflowLineRows: cashRows,
                calcResult: calcSnap.calcResult,
                windowOffsetMonths: calcSnap.windowOffsetMonths || 0,
                tolerance: 0.05,
              });
              if (driftCheck.driftCount > 0) {
                b.stage5HealthIssues.push({
                  clientName: cName,
                  kind: "stale_calc_dag_state",
                  detail: `DAG state lags ${pendingInputLagCandidate.label} by ${pendingInputLagCandidate.lagMinutes} min (${driftCheck.driftCount} stale cell(s))`,
                });
              }
            }
          }

          // Stage 4: External CRM bridge table check for Google Sheet / Excel CRM tools
          const crmToolLower = String(tkiRes?.data?.crm_tool || "").trim().toLowerCase();
          if (["excel", "google sheet", "googlesheet"].includes(crmToolLower)) {
            const extCrmRes = await safeWatchdogQuery_(() =>
              client.from("pulse_external_crm_rows").select("id").eq("client_id", c.id).limit(1),
              { telemetryErrors: b.telemetryErrors, clientName: cName, check: "pulse_external_crm_rows" }
            );
            if (!extCrmRes?.error && (!Array.isArray(extCrmRes?.data) || extCrmRes.data.length === 0)) {
              b.wipedFormulaIssues.push({ clientName: cName, tab: "ExternalCRM", kind: "unhydrated_external_crm_rows" });
            }
          }
        }

        // Stage 3/5: Google Sheet Bridge capacity overflow warning (Rule 17 bridged clients only)
        if (needsBridgeCap) {
          const unpinnedJobs = cJobs.filter(
            (j) => !isBlankTemplatePulseJob_(j) && (j.sheet_row_num === null || j.sheet_row_num === undefined)
          ).length;
          const sharedInputs = await sharedInputsPromise;

          let unpinnedEmployees = 0;
          let activeEmployees = 0;
          let outOfBoundsEmployees = 0;
          for (const emp of sharedInputs.emps || []) {
            if (!String(emp?.employee_name || "").trim()) continue;
            activeEmployees++;
            if (emp.sheet_row_num === null || emp.sheet_row_num === undefined) unpinnedEmployees++;
            else if (Number(emp.sheet_row_num) > 53) outOfBoundsEmployees++;
          }
          const overflowEmployees = Math.max(outOfBoundsEmployees, Math.max(0, activeEmployees - 50));

          let unpinnedOutgoings = 0;
          let activeContractors = 0;
          let outOfBoundsContractors = 0;
          let activeExpenses = 0;
          let outOfBoundsExpenses = 0;
          let activeNonOpIn = 0;
          let outOfBoundsNonOpIn = 0;
          let activeNonOpEx = 0;
          let outOfBoundsNonOpEx = 0;
          for (const item of sharedInputs.outgs || []) {
            if (item?.is_system_row || !String(item?.name || "").trim()) continue;
            const sec = String(item?.section || "").trim().toLowerCase();
            const isUnpinned = item.sheet_row_num === null || item.sheet_row_num === undefined;
            const rn = Number(item.sheet_row_num || 0);
            if (isUnpinned && ["contractor", "expense", "non_op_income", "non_op_expense"].includes(sec)) {
              unpinnedOutgoings++;
            }
            if (sec === "contractor") {
              activeContractors++;
              if (!isUnpinned && rn > 110) outOfBoundsContractors++;
            } else if (sec === "expense") {
              activeExpenses++;
              if (!isUnpinned && rn > 224) outOfBoundsExpenses++;
            } else if (sec === "non_op_income") {
              activeNonOpIn++;
              if (!isUnpinned && rn > 271) outOfBoundsNonOpIn++;
            } else if (sec === "non_op_expense") {
              activeNonOpEx++;
              if (!isUnpinned && rn > 291) outOfBoundsNonOpEx++;
            }
          }
          const overflowContractors = Math.max(outOfBoundsContractors, Math.max(0, activeContractors - 98));
          const overflowExpenses = Math.max(outOfBoundsExpenses, Math.max(0, activeExpenses - 99));
          const overflowNonOpIn = Math.max(outOfBoundsNonOpIn, Math.max(0, activeNonOpIn - 10));
          const overflowNonOpEx = Math.max(outOfBoundsNonOpEx, Math.max(0, activeNonOpEx - 10));
          const unpinnedBudget = (sharedInputs.buds || []).filter(
            (row) => (row.sheet_row_num === null || row.sheet_row_num === undefined) && String(row?.name || "").trim() !== ""
          ).length;

          const capOverflow = evaluateBridgeCapacityOverflow_({
            clientName: cName,
            bridgeMode,
            hasRealClientSheet,
            unpinnedJobs,
            unpinnedEmployees,
            overflowEmployees,
            unpinnedOutgoings,
            overflowContractors,
            overflowExpenses,
            overflowNonOpIn,
            overflowNonOpEx,
            unpinnedBudget,
          });
          if (capOverflow) b.bridgeCapacityOverflowClients.push(capOverflow);
        }
      }
    } catch (subErr) {
      b.telemetryErrors.push({
        clientName: cName,
        check: "statement_errors_and_capacity",
        error: String(subErr?.message || subErr).slice(0, 200),
      });
      for (const prevErr of Array.isArray(prevTelemetry?.criticalErrorClients) ? prevTelemetry.criticalErrorClients : []) {
        if (prevErr?.clientName === cName && !b.errorEntries.has(cName)) {
          b.errorEntries.set(cName, prevErr);
        }
      }
      for (const prevWiped of Array.isArray(prevTelemetry?.wipedFormulaIssues) ? prevTelemetry.wipedFormulaIssues : []) {
        if (prevWiped?.clientName === cName) b.wipedFormulaIssues.push(prevWiped);
      }
      for (const prevS5 of Array.isArray(prevTelemetry?.stage5HealthIssues) ? prevTelemetry.stage5HealthIssues : []) {
        if (prevS5?.clientName === cName) b.stage5HealthIssues.push(prevS5);
      }
      for (const prevCap of Array.isArray(prevTelemetry?.bridgeCapacityOverflowClients) ? prevTelemetry.bridgeCapacityOverflowClients : []) {
        if (prevCap?.clientName === cName) b.bridgeCapacityOverflowClients.push(prevCap);
      }
    }

    // Phase 12 Stage 2 corrupt metadata check reuses the already-loaded shared tables
    if (needsP12Meta) {
      try {
        const sharedInputs = await sharedInputsPromise;
        for (const r of sharedInputs.emps || []) if (isCorruptObj_(r?.metadata)) b.corruptMetaCount++;
        for (const r of sharedInputs.outgs || []) if (isCorruptObj_(r?.metadata)) b.corruptMetaCount++;
        for (const r of sharedInputs.buds || []) if (isCorruptObj_(r?.metadata)) b.corruptMetaCount++;
        if (!acctInvsMetaChecked) {
          const cnM = await safeWatchdogQuery_(() =>
            client.from("accounting_invoices").select("id, credit_note_meta").eq("client_id", c.id).eq("record_kind", "invoice").limit(500),
            { telemetryErrors: b.telemetryErrors, clientName: cName, check: "p12s2_cn_meta" }
          );
          for (const r of cnM?.data || []) if (isCorruptObj_(r?.credit_note_meta)) b.corruptMetaCount++;
        }
      } catch (p12cErr) {
        b.telemetryErrors.push({
          clientName: cName,
          check: "phase12_stage2_metadata_integrity",
          error: String(p12cErr?.message || p12cErr).slice(0, 200),
        });
      }
    }

    return b;
  });

  // Merge per-client buckets deterministically in activeClients order
  for (const b of clientBuckets) {
    bloatedClients.push(...b.bloatedClients);
    driftClients.push(...b.driftClients);
    for (const [k, v] of b.errorEntries.entries()) errorClientsMap.set(k, v);
    for (const [k, v] of b.legacyErrorEntries.entries()) legacyErrorClientsMap.set(k, v);
    wipedFormulaIssues.push(...b.wipedFormulaIssues);
    ghostSlotIssues.push(...b.ghostSlotIssues);
    duplicateJobClients.push(...b.duplicateJobClients);
    crmBurstClients.push(...b.crmBurstClients);
    stage5HealthIssues.push(...b.stage5HealthIssues);
    bridgeCapacityOverflowClients.push(...b.bridgeCapacityOverflowClients);
    forensicIntegrityIssues.push(...b.forensicIntegrityIssues);
    pulseAlertsIntegrityIssues.push(...b.pulseAlertsIntegrityIssues);
    telemetryErrors.push(...b.telemetryErrors);
    if (b.corruptMetaCount > 0) {
      ensureClient12_(b.cName).corruptMetaCount += b.corruptMetaCount;
    }
  }

  // Stage 2 (cash_bank_breakdowns:* -> pulse_cash_bank_balances) migration integrity check
  const typedMetaDiffsByClient = new Map();
  try {
    const activeClientByNorm = new Map(
      activeClients.map((c) => [String(c.client_name || "").trim().toLowerCase().replace(/[^a-z0-9_-]/g, "_"), c])
    );
    const [legacyBdRes, relBalRes] = await Promise.all([
      safeWatchdogQuery_(() =>
        client.from("system_config").select("key, value").like("key", "cash_bank_breakdowns:%").limit(200),
        { telemetryErrors, clientName: "ALL", check: "p12s2_legacy_breakdowns" }
      ),
      safeWatchdogQuery_(() =>
        fetchAllPagedRows((from, to) =>
          client.from("pulse_cash_bank_balances").select("client_id, period_ym").order("id", { ascending: true }).range(from, to)
        ),
        { telemetryErrors, clientName: "ALL", check: "p12s2_cash_bank_balances" }
      ),
    ]);
    const existingBalKeys = new Set(
      (relBalRes?.data || []).map((r) => `${r.client_id}::${r.period_ym}`)
    );
    for (const cfg of legacyBdRes?.data || []) {
      const suffix = String(cfg?.key || "").slice("cash_bank_breakdowns:".length);
      const cl = activeClientByNorm.get(suffix);
      if (!cl?.id) continue;
      const months = cfg?.value?.months && typeof cfg.value.months === "object" ? cfg.value.months : {};
      let missing = 0;
      for (const [ym, entry] of Object.entries(months)) {
        if (!/^\d{4}-\d{2}$/.test(ym)) continue;
        if (!Array.isArray(entry?.accounts) || entry.accounts.length === 0) continue;
        if (!existingBalKeys.has(`${cl.id}::${ym}`)) {
          missing++;
          if (includePhase12Reports) {
            if (!typedMetaDiffsByClient.has(cl.client_name)) typedMetaDiffsByClient.set(cl.client_name, []);
            typedMetaDiffsByClient.get(cl.client_name).push({
              tab: "pulse_cash_bank_balances",
              cell: ym,
              field: "total_balance",
              expected: Number(entry.total) || 0,
              actual: "missing",
            });
          }
        }
      }
      if (missing > 0) {
        ensureClient12_(cl.client_name).unmigratedCashMonthsCount += missing;
      }
    }
    for (const rec of issueByClient12.values()) {
      if (rec.corruptMetaCount > 0 || rec.unmigratedCashMonthsCount > 0) {
        phase12Stage2IntegrityIssues.push(rec);
      }
    }
  } catch (p12Err) {
    telemetryErrors.push({
      clientName: "ALL",
      check: "phase12_stage2_metadata_integrity",
      error: String(p12Err?.message || p12Err).slice(0, 200),
    });
  }

  const phase12Stage3JobsFkIssues = [];
  const pipelineBridgeOverflowSummary = [];
  const jobsFkDiffsByClientId = new Map();
  try {
    const fetchAllPaged_ = async (table, cols) => {
      const out = [];
      for (let from = 0; ; from += 1000) {
        const { data, error } = await client
          .from(table)
          .select(cols)
          .order("id", { ascending: true })
          .range(from, from + 999);
        if (error) throw error;
        if (!data || data.length === 0) break;
        out.push(...data);
        if (data.length < 1000) break;
      }
      return out;
    };
    const [allJobs, allSeries, allInvs, allExps, allPeriods] = await Promise.all([
      fetchAllPaged_("pulse_jobs", "id, client_id, tab_type, retainer_series_id, likelihood_pct, copied_to_confirmed, job_name, customer_name"),
      fetchAllPaged_("pulse_retainer_series", "id, client_id"),
      fetchAllPaged_("pulse_job_invoices", "id, client_id, job_id"),
      fetchAllPaged_("pulse_job_expenses", "id, client_id, job_id"),
      fetchAllPaged_("pulse_retainer_periods", "id, client_id, job_id, retainer_series_id"),
    ]);
    const activeById = new Map(activeClients.map((c) => [c.id, c]));
    const jobIdsByClient = new Map();
    const seriesIdsByClient = new Map();
    for (const j of allJobs) {
      if (!activeById.has(j.client_id)) continue;
      if (!jobIdsByClient.has(j.client_id)) jobIdsByClient.set(j.client_id, new Set());
      jobIdsByClient.get(j.client_id).add(j.id);
    }
    for (const s of allSeries) {
      if (!activeById.has(s.client_id)) continue;
      if (!seriesIdsByClient.has(s.client_id)) seriesIdsByClient.set(s.client_id, new Set());
      seriesIdsByClient.get(s.client_id).add(s.id);
    }
    const fkByClient = new Map();
    const ensureFk_ = (cid) => {
      const cName = activeById.get(cid)?.client_name || cid;
      if (!fkByClient.has(cid)) {
        fkByClient.set(cid, {
          clientName: cName,
          orphanInvoiceJobFkCount: 0,
          orphanExpenseJobFkCount: 0,
          orphanPeriodJobFkCount: 0,
          brokenRetainerSeriesFkCount: 0,
        });
      }
      return fkByClient.get(cid);
    };
    const pushFkDiff_ = (cid, tab, cell, field) => {
      if (!includePhase12Reports) return;
      if (!jobsFkDiffsByClientId.has(cid)) jobsFkDiffsByClientId.set(cid, []);
      jobsFkDiffsByClientId.get(cid).push({ tab, cell, field, expected: "valid FK", actual: "orphan/missing" });
    };
    const invCountByJob = new Map();
    for (const inv of allInvs) {
      if (!activeById.has(inv.client_id)) continue;
      if (!inv.job_id || !jobIdsByClient.get(inv.client_id)?.has(inv.job_id)) {
        ensureFk_(inv.client_id).orphanInvoiceJobFkCount++;
        pushFkDiff_(inv.client_id, "pulse_job_invoices", inv.id, "job_id");
      } else {
        invCountByJob.set(inv.job_id, (invCountByJob.get(inv.job_id) || 0) + 1);
      }
    }
    const expCountByJob = new Map();
    for (const exp of allExps) {
      if (!activeById.has(exp.client_id)) continue;
      if (!exp.job_id || !jobIdsByClient.get(exp.client_id)?.has(exp.job_id)) {
        ensureFk_(exp.client_id).orphanExpenseJobFkCount++;
        pushFkDiff_(exp.client_id, "pulse_job_expenses", exp.id, "job_id");
      } else {
        expCountByJob.set(exp.job_id, (expCountByJob.get(exp.job_id) || 0) + 1);
      }
    }
    for (const p of allPeriods) {
      if (!activeById.has(p.client_id)) continue;
      if (!p.job_id || !jobIdsByClient.get(p.client_id)?.has(p.job_id)) {
        ensureFk_(p.client_id).orphanPeriodJobFkCount++;
        pushFkDiff_(p.client_id, "pulse_retainer_periods", p.id, "job_id");
      }
      if (p.retainer_series_id && !seriesIdsByClient.get(p.client_id)?.has(p.retainer_series_id)) {
        ensureFk_(p.client_id).brokenRetainerSeriesFkCount++;
        pushFkDiff_(p.client_id, "pulse_retainer_periods", p.id, "retainer_series_id");
      }
    }
    const overflowByClient = new Map();
    for (const j of allJobs) {
      const cl = activeById.get(j.client_id);
      if (!cl) continue;
      if (j.retainer_series_id && !seriesIdsByClient.get(j.client_id)?.has(j.retainer_series_id)) {
        ensureFk_(j.client_id).brokenRetainerSeriesFkCount++;
        pushFkDiff_(j.client_id, "pulse_jobs", j.id, "retainer_series_id");
      }
      const isLiveBridge = String(cl.metadata?.sheet_bridge_mode || "").trim().toLowerCase() === "live";
      if (
        isLiveBridge &&
        String(j.tab_type || "").toLowerCase() === "pipeline" &&
        String(j.copied_to_confirmed || "").trim().toLowerCase() !== "yes" &&
        (Number(j.likelihood_pct) || 0) > 0
      ) {
        const ic = invCountByJob.get(j.id) || 0;
        const ec = expCountByJob.get(j.id) || 0;
        if (ic > 3 || ec > 3) {
          if (!overflowByClient.has(cl.client_name)) overflowByClient.set(cl.client_name, { clientName: cl.client_name, overflowJobCount: 0, jobs: [] });
          const oRec = overflowByClient.get(cl.client_name);
          oRec.overflowJobCount++;
          if (oRec.jobs.length < 5) oRec.jobs.push({ jobId: j.id, jobName: j.job_name || "", invoiceCount: ic, expenseCount: ec });
        }
      }
    }
    for (const rec of fkByClient.values()) {
      const tot =
        rec.orphanInvoiceJobFkCount +
        rec.orphanExpenseJobFkCount +
        rec.orphanPeriodJobFkCount +
        rec.brokenRetainerSeriesFkCount;
      if (tot > 0) phase12Stage3JobsFkIssues.push(rec);
    }
    for (const rec of overflowByClient.values()) {
      pipelineBridgeOverflowSummary.push(rec);
    }
  } catch (p12s3Err) {
    telemetryErrors.push({
      clientName: "ALL",
      check: "phase12_stage3_jobs_fk_integrity",
      error: String(p12s3Err?.message || p12s3Err).slice(0, 200),
    });
  }

  // Phase 12 Stages 4–8 audits run concurrently (each isolated with its own try/catch)
  const [s4Audit, s5Audit, s6Audit, s7Audit, s8Audit] = await Promise.all([
    auditPhase12Stage4InputsAndBudgetIntegrity({ supabase: client }).catch((p12s4Err) => {
      telemetryErrors.push({
        clientName: "ALL",
        check: "phase12_stage4_inputs_budget_integrity",
        error: String(p12s4Err?.message || p12s4Err).slice(0, 200),
      });
      return null;
    }),
    auditPhase12Stage5MasterAndAutomatorsIntegrity({ supabase: client }).catch((p12s5Err) => {
      telemetryErrors.push({
        clientName: "ALL",
        check: "phase12_stage5_master_automators_integrity",
        error: String(p12s5Err?.message || p12s5Err).slice(0, 200),
      });
      return null;
    }),
    auditPhase12Stage6ReconIntegrity({ supabase: client }).catch((p12s6Err) => {
      telemetryErrors.push({
        clientName: "ALL",
        check: "phase12_stage6_recon_integrity",
        error: String(p12s6Err?.message || p12s6Err).slice(0, 200),
      });
      return null;
    }),
    auditPhase12Stage7EomAndSetupIntegrity({ supabase: client }).catch((p12s7Err) => {
      telemetryErrors.push({
        clientName: "ALL",
        check: "phase12_stage7_eom_setup_integrity",
        error: String(p12s7Err?.message || p12s7Err).slice(0, 200),
      });
      return null;
    }),
    auditPhase12Stage8FirewallAndBridgeHealth({ supabase: client }).catch((p12s8Err) => {
      telemetryErrors.push({
        clientName: "ALL",
        check: "phase12_stage8_bridge_and_firewall_health",
        error: String(p12s8Err?.message || p12s8Err).slice(0, 200),
      });
      return null;
    }),
  ]);

  const phase12Stage4Issues = Array.isArray(s4Audit?.issues) ? s4Audit.issues : [];
  const stage4InputsBudgetSummary = s4Audit?.summary || null;
  const phase12Stage5Issues = Array.isArray(s5Audit?.issues) ? s5Audit.issues : [];
  const stage5MasterAutomatorsSummary = s5Audit?.summary || null;
  const phase12Stage6Issues = Array.isArray(s6Audit?.issues) ? s6Audit.issues : [];
  const stage6ReconSummary = s6Audit?.summary || null;
  const phase12Stage7Issues = Array.isArray(s7Audit?.issues) ? s7Audit.issues : [];
  const stage7EomSetupSummary = s7Audit?.summary || null;
  const phase12Stage8Issues = Array.isArray(s8Audit?.issues) ? s8Audit.issues : [];
  const stage8BridgeFirewallSummary = s8Audit?.summary || null;

  const nextValue = {
    checkedAt: new Date().toISOString(),
    clientsEvaluated: activeClients.length,
    bloatedClients,
    driftClients,
    criticalErrorClients: [...errorClientsMap.values()],
    legacyFormulaErrorClients: [...legacyErrorClientsMap.values()],
    wipedFormulaIssues,
    ghostSlotIssues,
    duplicateJobClients,
    crmBurstClients,
    stage5HealthIssues,
    bridgeCapacityOverflowClients,
    forensicIntegrityIssues,
    pulseAlertsIntegrityIssues,
    phase12Stage2Schema,
    phase12Stage2IntegrityIssues,
    phase12Stage3JobsFkIssues,
    pipelineBridgeOverflowSummary,
    phase12Stage4Issues,
    stage4InputsBudgetSummary,
    phase12Stage5Issues,
    stage5MasterAutomatorsSummary,
    phase12Stage6Issues,
    stage6ReconSummary,
    phase12Stage7Issues,
    stage7EomSetupSummary,
    phase12Stage8Issues,
    stage8BridgeFirewallSummary,
    stuckRepackClients,
    telemetryErrors,
  };

  const { error: intErr } = await client.from("system_config").upsert({
    key: INTEGRITY_TELEMETRY_KEY,
    value: nextValue,
    description: "Cached structural/formula/bloat/drift integrity telemetry for systemHealthWatchdog",
    updated_by: "System (Watchdog)",
  });
  if (intErr) {
    console.warn("[SystemHealthWatchdog] Failed persisting integrity telemetry:", intErr.message);
  }
  invalidateSystemHealthCache();
  if (includePhase12Reports) {
    const _phase12Reports = {
      typedMetaRep: {
        results: activeClients.map((c) => {
          const diffs = typedMetaDiffsByClient.get(c.client_name) || [];
          return {
            clientName: c.client_name,
            matched: diffs.length === 0,
            mismatchCount: diffs.length,
            totalMismatchCount: diffs.length,
            sampleMismatches: diffs.slice(0, 5),
          };
        }),
      },
      jobsFkRep: {
        results: activeClients.map((c) => {
          const diffs = jobsFkDiffsByClientId.get(c.id) || [];
          return {
            clientName: c.client_name,
            matched: diffs.length === 0,
            mismatchCount: diffs.length,
            totalMismatchCount: diffs.length,
            sampleMismatches: diffs.slice(0, 5),
          };
        }),
      },
      stage4InputsBudgetRep: { results: Array.isArray(s4Audit?.results) ? s4Audit.results : [] },
      stage5MasterAutoRep: { results: Array.isArray(s5Audit?.results) ? s5Audit.results : [] },
      stage6ReconRep: { results: Array.isArray(s6Audit?.results) ? s6Audit.results : [] },
      stage7EomSetupRep: { results: Array.isArray(s7Audit?.results) ? s7Audit.results : [] },
      stage8BridgeFirewallRep: { results: Array.isArray(s8Audit?.results) ? s8Audit.results : [] },
    };
    return { ...nextValue, _phase12Reports };
  }
  return nextValue;
}

/**
 * Records structured telemetry at the end of a full (or failed) alert sweep run
 * so transient timeouts/errors and partial aborts are never silent.
 */
export async function recordSweepRunTelemetry({
  startedAt = Date.now(),
  completedFullSweep = true,
  clientsChecked = 0,
  expectedClients = 0,
  errorsCount = 0,
  errorDetails = [],
  categoriesRun = "",
} = {}) {
  try {
    const sb = getSupabaseAdmin();
    if (!sb) return null;

    const { data: existingRow } = await sb
      .from("system_config")
      .select("value")
      .eq("key", SWEEP_TELEMETRY_KEY)
      .maybeSingle();

    const prev = existingRow?.value && typeof existingRow.value === "object" ? existingRow.value : {};
    const nowIso = new Date().toISOString();
    const errs = Number(errorsCount) || 0;
    const checked = Number(clientsChecked) || 0;
    const expected = Number(expectedClients) || 0;
    const isFullClean = Boolean(completedFullSweep) && errs === 0 && (expected === 0 || checked >= expected);
    const isIncomplete = Boolean(completedFullSweep) && expected > 0 && checked < expected;

    const nextValue = {
      lastRunAt: nowIso,
      lastRunStartedAt: new Date(parseTimestampMs_(startedAt) || Date.now()).toISOString(),
      lastFullSuccessAt: isFullClean ? nowIso : (prev.lastFullSuccessAt || null),
      lastRunClientsChecked: checked,
      lastRunExpectedClients: expected,
      lastRunCompletedFull: Boolean(completedFullSweep),
      lastRunErrorsCount: errs,
      lastRunErrorDetails: Array.isArray(errorDetails) ? errorDetails.slice(0, 15) : [],
      lastCategoriesRun: String(categoriesRun || ""),
      consecutiveErrorRuns: errs > 0 ? (Number(prev.consecutiveErrorRuns) || 0) + 1 : 0,
      consecutiveIncompleteRuns: isIncomplete
        ? (Number(prev.consecutiveIncompleteRuns) || 0) + 1
        : (completedFullSweep ? 0 : (Number(prev.consecutiveIncompleteRuns) || 0)),
    };

    const { error: swErr } = await sb.from("system_config").upsert({
      key: SWEEP_TELEMETRY_KEY,
      value: nextValue,
      description: "Tracks alert sweep completion counts, client errors, and consecutive failure streaks",
      updated_by: "System (Sweep)",
    });
    if (swErr) {
      console.warn("[SystemHealthWatchdog] Failed recording sweep telemetry:", swErr.message);
      return null;
    }

    invalidateSystemHealthCache();
    return nextValue;
  } catch (err) {
    console.warn("[SystemHealthWatchdog] Failed recording sweep telemetry:", err.message);
    return null;
  }
}

/**
 * Evaluates live pipeline health from Redis & Supabase without modifying any state
 * or sending emails. Safe to call on PMA Home load (cached 25s).
 */
export async function getSystemHealthSummary({ bypassCache = false, sb: sbOverride = null } = {}) {
  const now = Date.now();
  if (!bypassCache && !sbOverride && _healthSummaryCache.value && _healthSummaryCache.expiresAt > now) {
    return _healthSummaryCache.value;
  }

  const sb = sbOverride || getSupabaseAdmin();
  if (!sbOverride) await ensureRedisConnected().catch(() => { });
  if (!bypassCache && !sbOverride && redisClient?.isOpen) {
    try {
      const cachedRaw = await redisClient.get(HEALTH_SUMMARY_REDIS_KEY).catch(() => null);
      if (cachedRaw) {
        const parsed = JSON.parse(cachedRaw);
        if (
          parsed?.summary &&
          Number(parsed.expiresAt) > now &&
          Number(parsed.cachedAtMs) >= _healthCacheInvalidatedAtMs
        ) {
          _healthSummaryCache = { value: parsed.summary, expiresAt: Number(parsed.expiresAt) };
          return parsed.summary;
        }
      }
    } catch (_) { }
  }

  const [precomputedMsRes, statusRawRes, sysCfgRes, clientsRes, setupRes, schedRes, masterCfgRes, execLogRes, crmAutoLogRes, api500State, uiCrashState] = await Promise.all([
    readPrecomputedTimestampFromRedis_(),
    redisClient?.isOpen ? redisClient.get(PMA_TRIAGE_REFRESH_STATUS_KEY).catch(() => null) : Promise.resolve(null),
    sb
      ? sb
        .from("system_config")
        .select("key, value, updated_at")
        .in("key", [
          "supabase_cron_clock",
          "client_parity_monitor_state",
          PARITY_TELEMETRY_KEY,
          "daily_alerts_email_state",
          "supabase_backup_policy",
          SWEEP_TELEMETRY_KEY,
          INTEGRITY_TELEMETRY_KEY,
          CIRCUIT_BREAKER_TELEMETRY_KEY,
          PHASE9_BURNIN_TELEMETRY_KEY,
          ALERTS_BURNIN_TELEMETRY_KEY,
          "daily_log_retention_state",
          GLOBAL_EXECUTION_CONTROLS_KEY,
        ])
      : Promise.resolve({ data: [] }),
    sb ? selectWatchdogClients_(sb) : Promise.resolve({ data: [] }),
    sb ? sb.from("client_setup_state").select("client_name, setup_status") : Promise.resolve({ data: [] }),
    sb
      ? sb
        .from("sync_schedules")
        .select("client_name, automation_enabled, inv_freq, crm_freq, exp_freq, last_inv_run, last_crm_run, last_exp_run, flags, updated_at")
      : Promise.resolve({ data: [] }),
    sb ? sb.from("tenant_key_info").select("client_name, automation_config") : Promise.resolve({ data: [] }),
    sb
      ? sb
        .from("pulse_execution_logs")
        .select("client_name, function_name, status, summary, executed_at")
        .gte("executed_at", new Date(now - 2 * 3600 * 1000).toISOString())
        .order("executed_at", { ascending: false })
        .limit(200)
      : Promise.resolve({ data: [] }),
    sb
      ? Promise.resolve(
          sb
            .from("pulse_automation_logs")
            .select("client_name, logged_at, category, summary, details")
            .eq("category", "CRM")
            .gte("logged_at", new Date(now - 12 * 3600 * 1000).toISOString())
            .order("logged_at", { ascending: false })
            .limit(200)
        ).catch(() => ({ data: [] }))
      : Promise.resolve({ data: [] }),
    readApi500TelemetryState().catch(() => ({ events: [], ackedAtMs: 0 })),
    readUiCrashTelemetryState().catch(() => ({ events: [], ackedAtMs: 0 })),
  ]);

  const sysMap = new Map();
  for (const row of sysCfgRes?.data || []) {
    if (row?.key) sysMap.set(row.key, row.value);
  }

  const setupByName = new Map();
  for (const row of setupRes?.data || []) {
    if (row?.client_name) setupByName.set(String(row.client_name).trim().toLowerCase(), row);
  }

  const liveClientNames = new Set();
  const bridgeStateByClient = new Map();
  const canonicalClientNameByKey = new Map();
  for (const c of clientsRes?.data || []) {
    const effStatus = String(c?.metadata?.statusOverride || c?.status || "live").trim().toLowerCase();
    if (effStatus !== "live") continue;
    const cleanName = String(c.client_name || "").trim();
    const key = cleanName.toLowerCase();
    if (!key) continue;
    if (isClientRecordInSetupMode(c, setupByName.get(key))) continue;
    liveClientNames.add(key);
    canonicalClientNameByKey.set(key, cleanName);
    bridgeStateByClient.set(key, c?.metadata?.sheet_bridge_state || null);
  }

  const tkiFreqsByName = new Map();
  for (const row of masterCfgRes?.data || []) {
    if (row?.client_name && row.automation_config?.frequencies && typeof row.automation_config.frequencies === "object") {
      tkiFreqsByName.set(String(row.client_name).trim().toLowerCase(), row.automation_config.frequencies);
    }
  }

  const globalControls = normalizeGlobalExecutionControls(sysMap.get(GLOBAL_EXECUTION_CONTROLS_KEY));
  const alertSweepsResumedMs = parseTimestampMs_(globalControls.alertSweepsResumedAt);
  const automationsResumedMs = parseTimestampMs_(globalControls.automationsResumedAt);

  /** @type {any[]} */
  const issues = [];

  // 1. Alert cache freshness (`triage_precomputed:meta` with fallback to `triage_precomputed`)
  const precomputedMs = Number(precomputedMsRes) || 0;
  let precomputedMinutesAgo = null;
  if (precomputedMs) {
    precomputedMinutesAgo = Math.max(0, Math.round((now - precomputedMs) / 60000));
  }
  const inAlertSweepCacheGrace =
    alertSweepsResumedMs > precomputedMs && now - alertSweepsResumedMs <= 90 * 60 * 1000;
  if (globalControls.alertSweepsEnabled && !inAlertSweepCacheGrace) {
    if (!precomputedMs) {
      issues.push({
        id: "alert_cache_stale",
        severity: "critical",
        immediateEmail: true,
        needsEmail: true,
        title: "Alert cache is missing",
        detail: "Precomputed alert data is not available in cache. Background alert sweeps may be failing.",
      });
    } else if (now - precomputedMs > 90 * 60 * 1000) {
      issues.push({
        id: "alert_cache_stale",
        severity: "critical",
        immediateEmail: true,
        needsEmail: true,
        title: "Alert cache is stale",
        detail: `Precomputed alerts were last updated ${precomputedMinutesAgo} minutes ago (expected within 90 minutes).`,
      });
    }
  }

  // 2. Flag sweep errors / incomplete sweeps / stalled refresh status
  let refreshStatus = null;
  if (statusRawRes) {
    try {
      refreshStatus = JSON.parse(statusRawRes);
    } catch (_) { }
  }
  const sweepTelemetry = sysMap.get(SWEEP_TELEMETRY_KEY) || null;
  const sweepErrorsCount = Number(sweepTelemetry?.lastRunErrorsCount) || 0;
  const consecutiveErrorRuns = Number(sweepTelemetry?.consecutiveErrorRuns) || 0;
  const consecutiveIncompleteRuns = Number(sweepTelemetry?.consecutiveIncompleteRuns) || 0;
  const sweepLastRunMs = parseTimestampMs_(sweepTelemetry?.lastRunAt);
  const inFlagSweepResumeGrace =
    alertSweepsResumedMs > 0 &&
    alertSweepsResumedMs >= sweepLastRunMs &&
    now - alertSweepsResumedMs <= 15 * 60 * 1000;

  const refreshUpdatedMs = parseTimestampMs_(refreshStatus?.updatedAt);
  const latestCleanFullSweepMs = Math.max(
    parseTimestampMs_(sweepTelemetry?.lastFullSuccessAt),
    sweepErrorsCount === 0 ? precomputedMs : 0
  );
  const refreshSupersededByCleanSweep =
    refreshUpdatedMs > 0 && latestCleanFullSweepMs > refreshUpdatedMs;

  if (globalControls.alertSweepsEnabled && !inFlagSweepResumeGrace) {
    if (sweepErrorsCount > 0) {
      const sampleDetails = (sweepTelemetry?.lastRunErrorDetails || [])
        .slice(0, 3)
        .map((d) => `${d.clientName || "Unknown"} (${d.error || d.step || "Error"})`)
        .join("; ");
      issues.push({
        id: "flag_sweep_health",
        severity: "critical",
        immediateEmail: false,
        needsEmail: consecutiveErrorRuns >= 2,
        title: `Alert sweep recorded ${sweepErrorsCount} client ${sweepErrorsCount === 1 ? "error" : "errors"}`,
        detail: sampleDetails || "One or more clients failed during the latest alert sweep.",
      });
    } else if (
      sweepTelemetry?.lastRunCompletedFull &&
      Number(sweepTelemetry?.lastRunExpectedClients) > 0 &&
      Number(sweepTelemetry?.lastRunClientsChecked) < Number(sweepTelemetry?.lastRunExpectedClients)
    ) {
      issues.push({
        id: "flag_sweep_health",
        severity: "warning",
        immediateEmail: false,
        needsEmail: consecutiveIncompleteRuns >= 2,
        title: "Alert sweep finished only a partial client list",
        detail: `Latest sweep checked ${sweepTelemetry.lastRunClientsChecked} of ${sweepTelemetry.lastRunExpectedClients} live clients.`,
      });
    } else if (!refreshSupersededByCleanSweep && refreshStatus?.status === "error") {
      issues.push({
        id: "flag_sweep_health",
        severity: "critical",
        immediateEmail: false,
        needsEmail: false,
        title: "Background alert refresh reported an error",
        detail: String(refreshStatus.error || "Alert refresh failed before completing."),
      });
    } else if (!refreshSupersededByCleanSweep && refreshStatus?.status === "running" && (now - refreshUpdatedMs) > 180000) {
      const stalledMins = Math.max(3, Math.round((now - refreshUpdatedMs) / 60000));
      const lastStage = [refreshStatus.step, refreshStatus.progress].filter(Boolean).join(" — ");
      issues.push({
        id: "flag_sweep_health",
        severity: "warning",
        immediateEmail: false,
        needsEmail: false,
        title: "Background alert refresh appears stalled",
        detail: lastStage
          ? `An in-progress alert refresh stopped sending progress updates ${stalledMins} minutes ago (last stage: ${lastStage}).`
          : `An in-progress alert refresh has stopped sending progress updates for ${stalledMins} minutes.`,
      });
    }
  }

  // 3. Master sync failures (`pulse_execution_logs`) & overdue `sync_schedules`
  const syncFailures = [...filterActiveSyncFailures_({
    execLogs: execLogRes?.data || [],
    liveClientNames,
  })];

  const overdueSyncs = [];
  const autoPausedSyncs = [];
  if (globalControls.automationsEnabled) {
    for (const s of schedRes?.data || []) {
      if (s?.automation_enabled === false) continue;
      const name = String(s?.client_name || "").trim();
      const key = name.toLowerCase();
      if (!key || isTestWatchdogClient_(name) || !liveClientNames.has(key)) continue;

      const autoPausedMap =
        s?.flags?.auto_paused_seqs && typeof s.flags.auto_paused_seqs === "object"
          ? s.flags.auto_paused_seqs
          : {};
      const lastSeqStatusMap =
        s?.flags?.last_seq_status && typeof s.flags.last_seq_status === "object"
          ? s.flags.last_seq_status
          : {};
      const tkiFreqs = tkiFreqsByName.get(key) || null;
      const pairs = [
        ["invoice", "Invoices", String(tkiFreqs?.invoices ?? "").trim() || s.inv_freq, s.last_inv_run],
        ["crm", "CRM", String(tkiFreqs?.crm ?? "").trim() || s.crm_freq, s.last_crm_run],
        ["expense", "Expenses", String(tkiFreqs?.expenses ?? "").trim() || s.exp_freq, s.last_exp_run],
      ];
      for (const [seqKey, label, freqVal, lastIso] of pairs) {
        const pausedInfo = autoPausedMap?.[seqKey];
        if (pausedInfo && typeof pausedInfo === "object") {
          const errs = Number(pausedInfo.consecutiveErrors || 3);
          const errSnippet = String(pausedInfo.lastError || "").trim().slice(0, 80);
          autoPausedSyncs.push(
            errSnippet
              ? `${name} (${label}: auto-paused after ${errs} errors — ${errSnippet})`
              : `${name} (${label}: auto-paused after ${errs} errors)`
          );
          continue;
        }
        const seqStatus = lastSeqStatusMap?.[seqKey];
        if (seqStatus && seqStatus.status === "error") {
          const failedMs = parseTimestampMs_(seqStatus.failedAt);
          const lastRunMs = parseTimestampMs_(lastIso);
          const notAfterResume = !automationsResumedMs || !failedMs || failedMs >= automationsResumedMs;
          const stillLatest = !lastRunMs || !failedMs || lastRunMs <= failedMs + 1000;
          if (notAfterResume && stillLatest) {
            const labelLower = label.toLowerCase();
            const alreadyListed = syncFailures.some(
              (f) => f.startsWith(`${name} (`) && f.toLowerCase().includes(labelLower)
            );
            if (!alreadyListed) {
              syncFailures.push(
                `${name} (${label}: ${String(seqStatus.lastError || "last run failed").trim().slice(0, 80)})`
              );
            }
          }
        }
        const parsedFreq = parseScheduleIntervalMs_(freqVal);
        if (!parsedFreq) continue;
        const lastMs = parseTimestampMs_(lastIso);
        if (!lastMs) {
          const updatedMs = parseTimestampMs_(s?.updated_at);
          if (updatedMs > 0 && now - updatedMs > 24 * 3600 * 1000) {
            overdueSyncs.push(`${name} (${label}, never ran)`);
          }
          continue;
        }
        const effectiveLastMs = automationsResumedMs > lastMs ? automationsResumedMs : lastMs;
        const ageMs = now - effectiveLastMs;
        const maxAllowedMs = parsedFreq.isDaily
          ? 36 * 3600 * 1000
          : Math.max(3 * 3600 * 1000, Math.round(parsedFreq.intervalMs * 2.5));
        if (ageMs > maxAllowedMs) {
          const hrsAgo = Math.round(ageMs / 3600000);
          overdueSyncs.push(`${name} (${label}, ${hrsAgo}h ago)`);
        }
      }
    }
  }

  if (syncFailures.length > 0 || overdueSyncs.length > 0 || autoPausedSyncs.length > 0) {
    const parts = [];
    if (autoPausedSyncs.length > 0) {
      parts.push(
        `Auto-paused after repeated failures: ${autoPausedSyncs.slice(0, 4).join("; ")}${autoPausedSyncs.length > 4 ? ` (+${autoPausedSyncs.length - 4} more)` : ""}`
      );
    }
    if (syncFailures.length > 0) {
      parts.push(`Failed runs: ${syncFailures.slice(0, 4).join("; ")}${syncFailures.length > 4 ? ` (+${syncFailures.length - 4} more)` : ""}`);
    }
    if (overdueSyncs.length > 0) {
      parts.push(`Overdue schedules: ${overdueSyncs.slice(0, 4).join("; ")}${overdueSyncs.length > 4 ? ` (+${overdueSyncs.length - 4} more)` : ""}`);
    }
    const hasCriticalSyncFailure = syncFailures.length > 0 || autoPausedSyncs.length > 0;
    issues.push({
      id: "master_sync_failures",
      severity: hasCriticalSyncFailure ? "critical" : "warning",
      immediateEmail: hasCriticalSyncFailure,
      needsEmail: true,
      title:
        autoPausedSyncs.length > 0
          ? "Data sync failures or auto-paused schedules detected"
          : syncFailures.length > 0
            ? "Data sync failures detected"
            : "Scheduled data syncs are overdue",
      detail: parts.join(". "),
    });
  }

  // 4. Cron webhook heartbeat (`supabase_cron_clock`)
  const cronClock = sysMap.get("supabase_cron_clock") || null;
  const lastWebhookAt = cronClock?.lastWebhookReceivedAt || null;
  const lastWebhookMs = parseTimestampMs_(lastWebhookAt);
  if (cronClock && !lastWebhookMs) {
    issues.push({
      id: "cron_heartbeat",
      severity: "warning",
      immediateEmail: true,
      needsEmail: true,
      title: "Scheduled cron heartbeat missing",
      detail: "Cron telemetry record exists but lastWebhookReceivedAt is missing.",
    });
  } else if (lastWebhookMs > 0 && (now - lastWebhookMs) > 75 * 60 * 1000) {
    const minsAgo = Math.round((now - lastWebhookMs) / 60000);
    issues.push({
      id: "cron_heartbeat",
      severity: "critical",
      immediateEmail: true,
      needsEmail: true,
      title: "Scheduled cron trigger has stalled",
      detail: `Last scheduled cron webhook arrived ${minsAgo} minutes ago (expected every 10 to 30 minutes).`,
    });
  }

  // 5. Hourly parity monitor freshness, run telemetry & active mismatches
  const parityState = sysMap.get("client_parity_monitor_state") || null;
  const parityTelemetry = sysMap.get(PARITY_TELEMETRY_KEY) || null;
  const lastParityCheckAt = parityState?.lastCheckedAt || null;
  const lastParityMs = parseTimestampMs_(lastParityCheckAt);
  const attemptMs = parseTimestampMs_(parityTelemetry?.lastAttemptStartedAt);
  const attemptAgeMins = attemptMs > 0 ? Math.max(0, Math.round((now - attemptMs) / 60000)) : null;
  const hasNullParityWatermark = Boolean(parityState && !lastParityMs && !parityTelemetry);
  const isOverdue = hasNullParityWatermark || (lastParityMs > 0 && (now - lastParityMs) > 180 * 60 * 1000);
  const lastRunFailed =
    parityTelemetry?.lastStatus === "error" && (!lastParityMs || attemptMs >= lastParityMs);
  const lastRunStalled =
    parityTelemetry?.lastStatus === "running" &&
    attemptMs > 0 &&
    (now - attemptMs) > 15 * 60 * 1000 &&
    (!lastParityMs || attemptMs > lastParityMs);

  if (isOverdue || lastRunFailed || lastRunStalled) {
    const completedText =
      lastParityMs > 0
        ? `Data parity monitor last completed ${Math.round((now - lastParityMs) / 60000)} minutes ago (expected hourly).`
        : "Data parity monitor has not recorded a completed run.";
    let telemetryNote = "";
    if (lastRunFailed) {
      telemetryNote = ` Last attempt started ${attemptAgeMins ?? "?"} minutes ago and failed: ${parityTelemetry?.lastError || "unknown error"}.`;
    } else if (lastRunStalled) {
      telemetryNote = ` Last attempt started ${attemptAgeMins ?? "?"} minutes ago and did not finish (possible timeout or worker interruption).`;
    } else if (attemptAgeMins !== null) {
      telemetryNote = ` Last attempt started ${attemptAgeMins} minutes ago (status: ${parityTelemetry?.lastStatus || "unknown"}).`;
    }
    issues.push({
      id: "parity_monitor_stale",
      severity: "warning",
      immediateEmail: true,
      needsEmail: true,
      title: isOverdue
        ? "Hourly parity monitor is overdue"
        : lastRunFailed
          ? "Hourly parity monitor failed on last run"
          : "Hourly parity monitor stalled mid-run",
      detail: `${completedText}${telemetryNote}`,
    });
  }

function formatParityClientDetail_(clientName, entry, { withPeriod = true } = {}) {
  if (!entry || typeof entry !== "object") return withPeriod ? `${clientName} parity drift detected.` : clientName;
  if (entry.error) {
    const errText = `${clientName}: read error (${String(entry.error).slice(0, 120)})`;
    return withPeriod ? `${errText}.` : errText;
  }
  const parts = [];
  if (Number(entry.dashboardMismatchCount) > 0) parts.push(`Dashboard=${entry.dashboardMismatchCount}`);
  if (Number(entry.cashMismatchCount) > 0) parts.push(`Cashflow=${entry.cashMismatchCount}`);
  if (Number(entry.relationalMismatchCount) > 0) parts.push(`Relational=${entry.relationalMismatchCount}`);
  const tabsText = Array.isArray(entry.tabs) && entry.tabs.length > 0 ? entry.tabs.join(", ") : "";
  const totalCount = Number(entry.totalMismatchCount || 0);
  const firstSample = Array.isArray(entry.sampleMismatches) && entry.sampleMismatches.length > 0 ? entry.sampleMismatches[0] : null;
  if (parts.length === 0 && !totalCount && !tabsText && !firstSample) {
    return clientName;
  }
  const sampleText = firstSample
    ? ` (e.g. ${firstSample.tab ? `${firstSample.tab}!` : ""}${firstSample.cell || firstSample.rowLabel || "cell"}: Sheet=${firstSample.sheetValue} vs Pulse=${firstSample.supabaseValue})`
    : "";
  const breakdown = parts.length > 0 ? parts.join(", ") : `${totalCount} cell diff(s)${tabsText ? ` on ${tabsText}` : ""}`;
  return `${clientName} (${breakdown})${sampleText}${withPeriod ? "." : ""}`;
}

  const parityMismatchClientsObj =
    parityState?.clients && typeof parityState.clients === "object" && !Array.isArray(parityState.clients)
      ? parityState.clients
      : {};
  const parityPendingClientsObj =
    parityState?.pendingMismatches && typeof parityState.pendingMismatches === "object" && !Array.isArray(parityState.pendingMismatches)
      ? parityState.pendingMismatches
      : {};
  const parityMismatchClientKeys = Object.keys(parityMismatchClientsObj).filter(
    (k) => !isTestWatchdogClient_(k)
  );
  const parityPendingProdKeys = Object.keys(parityPendingClientsObj).filter(
    (k) => !isTestWatchdogClient_(k) && !parityMismatchClientKeys.includes(k)
  );
  const allProdParityKeys = [...parityMismatchClientKeys, ...parityPendingProdKeys];
  const testParityClientKeys = Object.keys(parityMismatchClientsObj).filter((k) =>
    isTestWatchdogClient_(k)
  );
  const testParityPendingKeys = Object.keys(parityPendingClientsObj).filter(
    (k) => isTestWatchdogClient_(k) && !testParityClientKeys.includes(k)
  );
  const allTestParityKeys = [...testParityClientKeys, ...testParityPendingKeys];

  const hasSplitParityCounts =
    typeof parityState?.productionMismatchClientsCount === "number" ||
    typeof parityState?.testMismatchClientsCount === "number";

  const rawReportedMismatchCount = Number(parityState?.mismatchClientsCount) || 0;
  const parityMismatchCount = hasSplitParityCounts
    ? Math.max(Number(parityState?.productionMismatchClientsCount) || 0, allProdParityKeys.length)
    : allTestParityKeys.length > 0 && allProdParityKeys.length === 0
      ? Math.max(0, rawReportedMismatchCount - allTestParityKeys.length)
      : Math.max(rawReportedMismatchCount, allProdParityKeys.length);

  if (parityMismatchCount > 0) {
    let prodDetail = `Reported mismatchClientsCount=${parityMismatchCount}.`;
    if (allProdParityKeys.length > 0) {
      const formatted =
        allProdParityKeys.length <= 3
          ? allProdParityKeys
              .map((k) =>
                formatParityClientDetail_(k, parityMismatchClientsObj[k] || parityPendingClientsObj[k] || null, {
                  withPeriod: false,
                })
              )
              .join("; ")
          : `${allProdParityKeys.slice(0, 6).join(", ")}${allProdParityKeys.length > 6 ? ` (+${allProdParityKeys.length - 6} more)` : ""}`;
      prodDetail = `Clients with parity mismatches: ${formatted}.`;
    }
    issues.push({
      id: "parity_monitor_mismatch",
      severity: "warning",
      isTestClient: false,
      immediateEmail: true,
      needsEmail: true,
      title: `Hourly parity monitor detected drift across ${parityMismatchCount} client(s)`,
      detail: prodDetail,
    });
  }

  const testParityMismatchCount = hasSplitParityCounts
    ? Math.max(Number(parityState?.testMismatchClientsCount) || 0, allTestParityKeys.length)
    : allTestParityKeys.length;
  if (testParityMismatchCount > 0) {
    const testNames = allTestParityKeys.length > 0 ? allTestParityKeys : ["APPTEST"];
    const details = testNames.map((k) => {
      const entry = parityMismatchClientsObj[k] || parityPendingClientsObj[k] || null;
      return formatParityClientDetail_(k, entry, { withPeriod: true });
    });
    issues.push({
      id: "test_client_parity_mismatch",
      severity: "warning",
      isTestClient: true,
      testClientNames: testNames,
      immediateEmail: true,
      needsEmail: true,
      title: `Test client parity drift detected (${testNames.join(", ")})`,
      detail: `${details.join(" ")} Live production clients are unaffected.`,
    });
  }

  // 6. Daily 05:00 UK digest & daily backup snapshot
  const uk = getUkClockParts_(new Date(now));
  const dailyEmailState = sysMap.get("daily_alerts_email_state") || null;
  const backupPolicy = sysMap.get("supabase_backup_policy") || null;
  const dailyGaps = [];
  if ((uk.hour > 6 || (uk.hour === 6 && uk.minute >= 30)) && dailyEmailState?.lastSentDate && dailyEmailState.lastSentDate !== uk.dateStr) {
    dailyGaps.push(`Daily alerts digest has not completed for ${uk.dateStr} (last sent ${dailyEmailState.lastSentDate})`);
  }
  if (backupPolicy?.autoDailyEnabled !== false && backupPolicy?.lastDailyBackupAt) {
    const lastBackupMs = parseTimestampMs_(backupPolicy.lastDailyBackupAt);
    if (lastBackupMs > 0 && (now - lastBackupMs) > 30 * 3600 * 1000) {
      const hrsAgo = Math.round((now - lastBackupMs) / 3600000);
      dailyGaps.push(`Automated daily database backup ran ${hrsAgo} hours ago (expected every 24 hours)`);
    }
  }
  const retentionState = sysMap.get("daily_log_retention_state") || null;
  if (retentionState?.lastRunAt) {
    const lastRetMs = parseTimestampMs_(retentionState.lastRunAt);
    if (lastRetMs > 0 && (now - lastRetMs) > 36 * 3600 * 1000) {
      const hrsAgo = Math.round((now - lastRetMs) / 3600000);
      dailyGaps.push(`Daily log and alerts retention sweep ran ${hrsAgo} hours ago (expected every 24 hours)`);
    }
  }
  if (dailyGaps.length > 0) {
    issues.push({
      id: "daily_jobs_health",
      severity: "warning",
      immediateEmail: true,
      needsEmail: true,
      title: "Daily maintenance job overdue",
      detail: dailyGaps.join(". "),
    });
  }

  const integrityTelemetry = sysMap.get(INTEGRITY_TELEMETRY_KEY) || null;
  const breakerTelemetry = sysMap.get(CIRCUIT_BREAKER_TELEMETRY_KEY) || null;
  const integrityCheckedMs = parseTimestampMs_(integrityTelemetry?.checkedAt);
  const integrityAgeMs = integrityCheckedMs > 0 ? now - integrityCheckedMs : Infinity;
  if (integrityTelemetry && (!integrityCheckedMs || integrityAgeMs > INTEGRITY_TELEMETRY_MAX_AGE_MS)) {
    issues.push({
      id: "integrity_monitor_stale",
      severity: "warning",
      immediateEmail: true,
      needsEmail: true,
      title: "Hourly database integrity check is overdue",
      detail: integrityCheckedMs > 0
        ? `Last database integrity telemetry was recorded ${Math.round(integrityAgeMs / 60000)} minutes ago (expected hourly, threshold 180 minutes).`
        : "Database integrity telemetry record is missing its checkedAt timestamp.",
    });
  }
  const telemetryErrorsList = Array.isArray(integrityTelemetry?.telemetryErrors) ? integrityTelemetry.telemetryErrors : [];
  if (telemetryErrorsList.length > 0) {
    issues.push({
      id: "integrity_telemetry_errors",
      severity: "warning",
      immediateEmail: false,
      needsEmail: true,
      title: `Integrity telemetry sub-check recorded ${telemetryErrorsList.length} error(s)`,
      detail: telemetryErrorsList
        .slice(0, 4)
        .map((e) => `${e.clientName || "Global"} (${e.check}: ${e.error})`)
        .join("; "),
    });
  }

  // 7. pulse_jobs & job layout_map bloat (>1,000 rows or >=200 blank/orphan rows)
  const bloatedClients = Array.isArray(integrityTelemetry?.bloatedClients) ? integrityTelemetry.bloatedClients : [];
  if (bloatedClients.length > 0) {
    const hasCritBloat = bloatedClients.some((b) => b.severity === "critical");
    const maxRows = Math.max(...bloatedClients.map((b) => Number(b.pulseJobsTotal) || 0));
    issues.push({
      id: "pulse_jobs_bloat",
      severity: hasCritBloat ? "critical" : "warning",
      immediateEmail: maxRows >= BLOAT_CRIT_ROWS,
      needsEmail: true,
      title: `Database job table bloat across ${bloatedClients.length} client(s)`,
      detail: bloatedClients
        .slice(0, 5)
        .map(
          (b) =>
            `${b.clientName}: jobs=${b.pulseJobsTotal} (blank=${b.blankRows}), jobLayout=${b.jobLayoutTotal ?? b.layoutMapTotal}${b.orphanJobLayout ? ` (orphans=${b.orphanJobLayout})` : ""}`
        )
        .join("; "),
    });
  }

  // 8. Row-alignment drift, orphan child rows & Drive version lag
  const driftClients = Array.isArray(integrityTelemetry?.driftClients) ? integrityTelemetry.driftClients : [];
  const stuckRepackClients = Array.isArray(integrityTelemetry?.stuckRepackClients) ? integrityTelemetry.stuckRepackClients : [];
  const liveBridgeErrors = [];
  const testBridgeErrors = [];
  let hasNonTransientBridgeError = false;
  const testBridgeClientNames = [];
  for (const c of clientsRes?.data || []) {
    const key = String(c?.client_name || "").trim().toLowerCase();
    if (!key || !liveClientNames.has(key)) continue;
    const isTestClient = isTestWatchdogClient_(c?.client_name);
    const bridgeState = c?.metadata?.sheet_bridge_state || {};
    const lastErr = String(bridgeState?.lastError || "").trim();
    if (isTestClient) {
      if (lastErr) {
        testBridgeErrors.push(`${c.client_name}: ${lastErr.slice(0, 120)}`);
        if (!testBridgeClientNames.includes(c.client_name)) {
          testBridgeClientNames.push(c.client_name);
        }
      }
      continue;
    }
    if (lastErr) {
      liveBridgeErrors.push(`${c.client_name}: ${lastErr.slice(0, 120)}`);
      if (!isTransientBridgeNetworkError_(lastErr)) {
        hasNonTransientBridgeError = true;
      }
    }
    const bridgeMode = String(c?.metadata?.sheet_bridge_mode || "off").trim().toLowerCase();
    const hasLiveGoogleBridge =
      bridgeMode === "live" &&
      c?.client_sheet_id &&
      !isVirtualSupabaseSheetId(c.client_sheet_id);
    if (hasLiveGoogleBridge) {
      const lastSuccessMs = parseTimestampMs_(bridgeState?.lastSuccessAt);
      const hasExplicitNullSuccess =
        Object.prototype.hasOwnProperty.call(bridgeState, "lastSuccessAt") ||
        Boolean(bridgeState?.lastOutboundAt || bridgeState?.lastInboundAt || bridgeState?.lastOutboundCheckedAt);
      if (!lastSuccessMs && hasExplicitNullSuccess) {
        liveBridgeErrors.push(`${c.client_name}: live Google Sheet bridge has never recorded lastSuccessAt`);
        hasNonTransientBridgeError = true;
      } else if (lastSuccessMs > 0 && now - lastSuccessMs > 24 * 3600 * 1000) {
        const hrsStale = Math.round((now - lastSuccessMs) / 3600000);
        liveBridgeErrors.push(`${c.client_name}: live Google Sheet bridge stale (${hrsStale}h since lastSuccessAt)`);
        hasNonTransientBridgeError = true;
      }
    }
  }
  for (const sr of stuckRepackClients) {
    if (!sr?.clientName) continue;
    if (isTestWatchdogClient_(sr.clientName)) {
      testBridgeErrors.push(`${sr.clientName}: bridge repack pending for ${sr.hrsPending ?? "?"}h (needs_repack=true)`);
      if (!testBridgeClientNames.includes(sr.clientName)) {
        testBridgeClientNames.push(sr.clientName);
      }
      continue;
    }
    liveBridgeErrors.push(`${sr.clientName}: bridge repack pending for ${sr.hrsPending ?? "?"}h (needs_repack=true)`);
    hasNonTransientBridgeError = true;
  }
  if (driftClients.length > 0 || liveBridgeErrors.length > 0) {
    const hasCritDrift =
      liveBridgeErrors.some((e) => /circuit breaker|row-shift/i.test(e)) ||
      driftClients.some((d) => d.dupCoords > 0 || d.orphanCount > 0);
    const hasStructuralDriftOrError =
      hasNonTransientBridgeError ||
      driftClients.some((d) => d.dupCoords > 0 || d.orphanCount > 0 || d.layoutMismatchCount > 0);
    const parts = [];
    if (driftClients.length > 0) {
      parts.push(
        driftClients
          .slice(0, 4)
          .map((d) => `${d.clientName} (dups=${d.dupCoords}, orphans=${d.orphanCount}, mapDiff=${d.layoutMismatchCount}, driveLag=${d.hasDriveLag ? "yes" : "no"})`)
          .join("; ")
      );
    }
    if (liveBridgeErrors.length > 0) {
      parts.push(`Bridge errors: ${liveBridgeErrors.slice(0, 3).join("; ")}`);
    }
    issues.push({
      id: "bridge_alignment_drift",
      severity: hasCritDrift ? "critical" : "warning",
      isTestClient: false,
      immediateEmail: hasCritDrift,
      needsEmail: hasStructuralDriftOrError,
      title: "Row-alignment drift or sync bridge lag detected",
      detail: parts.join(". "),
    });
  }
  if (testBridgeErrors.length > 0) {
    const bridgeLabelNames = testBridgeClientNames.length > 0 ? testBridgeClientNames : ["APPTEST"];
    issues.push({
      id: "test_client_bridge_drift",
      severity: "warning",
      isTestClient: true,
      testClientNames: bridgeLabelNames,
      immediateEmail: false,
      needsEmail: true,
      title: `Test client bridge sync error detected (${bridgeLabelNames.join(", ")})`,
      detail: `${testBridgeErrors.slice(0, 3).join("; ")}. Live production clients are unaffected.`,
    });
  }

  // 9. Critical formula errors (#REF!, #ERROR!, #NAME?, #VALUE!, #NUM!) across ALL tabs
  const critErrClients = Array.isArray(integrityTelemetry?.criticalErrorClients) ? integrityTelemetry.criticalErrorClients : [];
  if (critErrClients.length > 0) {
    const hasCoreCalcOrSalary = critErrClients.some((e) => e.hasCoreCalcOrSalary);
    const totalCrit = critErrClients.reduce((a, e) => a + (Number(e.criticalCount) || 0), 0);
    issues.push({
      id: "critical_formula_errors",
      severity: "critical",
      immediateEmail: hasCoreCalcOrSalary,
      needsEmail: true,
      title: `${totalCrit} critical formula error cell(s) detected across ${critErrClients.length} client(s)`,
      detail: critErrClients
        .slice(0, 4)
        .map((e) => `${e.clientName}: ${e.criticalCount} (${(e.samples || []).slice(0, 2).join(", ")})`)
        .join("; "),
    });
  }

  // 10. Wiped formula definitions & unhydrated derived tabs
  const wipedFormulaIssues = Array.isArray(integrityTelemetry?.wipedFormulaIssues) ? integrityTelemetry.wipedFormulaIssues : [];
  if (wipedFormulaIssues.length > 0) {
    issues.push({
      id: "wiped_formulas_and_hydration",
      severity: "critical",
      immediateEmail: true,
      needsEmail: true,
      title: `Unhydrated relational views or wiped formulas on ${wipedFormulaIssues.length} tab(s)`,
      detail: wipedFormulaIssues
        .slice(0, 5)
        .map((w) => `${w.clientName}/${w.tab}: ${w.kind}`)
        .join("; "),
    });
  }

  // 11. Pre-write circuit-breaker trips & fail-closed automator aborts
  const rawRecentTrips = Array.isArray(breakerTelemetry?.recentTrips) ? breakerTelemetry.recentTrips : [];
  const nonBridgeTripClientNames = [];
  const seenNonBridgeClients = new Set();
  for (const t of rawRecentTrips) {
    const tripMs = parseTimestampMs_(t?.at);
    if (!tripMs || now - tripMs > CIRCUIT_BREAKER_LOOKBACK_MS) continue;
    const cName = String(t?.clientName || "").trim();
    const cKey = cName.toLowerCase();
    const subKey = String(t?.subsystem || "").trim().toLowerCase();
    if (!cKey || subKey === "sheet_bridge" || isTestWatchdogClient_(cName)) continue;
    if (!liveClientNames.has(cKey) || seenNonBridgeClients.has(cKey)) continue;
    seenNonBridgeClients.add(cKey);
    nonBridgeTripClientNames.push(canonicalClientNameByKey.get(cKey) || cName);
  }
  let breakerRecoveryLogs = execLogRes?.data || [];
  if (sb && nonBridgeTripClientNames.length > 0) {
    try {
      const { data: extExecLogs, error: extExecErr } = await sb
        .from("pulse_execution_logs")
        .select("client_name, function_name, status, summary, executed_at")
        .gte("executed_at", new Date(now - CIRCUIT_BREAKER_LOOKBACK_MS).toISOString())
        .in("client_name", nonBridgeTripClientNames)
        .order("executed_at", { ascending: false })
        .limit(200);
      if (!extExecErr && Array.isArray(extExecLogs)) {
        breakerRecoveryLogs = extExecLogs;
      }
    } catch (_) {
      breakerRecoveryLogs = execLogRes?.data || [];
    }
  }
  const recentTrips = filterActiveCircuitBreakerTrips_({
    recentTrips: rawRecentTrips,
    now,
    liveClientNames,
    bridgeStateByClient,
    execLogs: breakerRecoveryLogs,
  });
  const abortedExecLogs = filterActiveSafetyAbortExecLogs_({
    execLogs: execLogRes?.data || [],
    liveClientNames,
  });
  if (recentTrips.length > 0 || abortedExecLogs.length > 0) {
    const samples = [
      ...recentTrips.slice(0, 3).map((t) => `${t.clientName || "Global"} [${t.subsystem || "breaker"}]: ${t.reason}`),
      ...abortedExecLogs.slice(0, 2).map((l) => `${l.client_name || "Unknown"} (${l.function_name}): ${String(l.summary || "").slice(0, 100)}`),
    ];
    issues.push({
      id: "circuit_breaker_and_automator_aborts",
      severity: "critical",
      immediateEmail: true,
      needsEmail: true,
      title: "Pre-write circuit breaker tripped or automator aborted safely",
      detail: samples.join("; "),
    });
  }

  // 12. Ghost formula-only slots & duplicate =AG/=AH clones
  const ghostSlotIssues = Array.isArray(integrityTelemetry?.ghostSlotIssues) ? integrityTelemetry.ghostSlotIssues : [];
  if (ghostSlotIssues.length > 0) {
    const hasClones = ghostSlotIssues.some((g) => Number(g.duplicateCloneCount || 0) > 0);
    issues.push({
      id: "ghost_formula_slots",
      severity: hasClones ? "critical" : "warning",
      immediateEmail: hasClones,
      needsEmail: true,
      title: `Ghost or cloned formula slot(s) detected across ${ghostSlotIssues.length} client(s)`,
      detail: ghostSlotIssues
        .slice(0, 5)
        .map(
          (g) =>
            `${g.clientName} (ghosts=${g.ghostCount}, clones=${g.duplicateCloneCount}${Array.isArray(g.samples) && g.samples.length > 0 ? `: ${g.samples.slice(0, 2).join(", ")}` : ""
            })`
        )
        .join("; "),
    });
  }

  // 13. Daily Phase 9 multi-week burn-in parity (Live Google Sheets + AST shadow)
  const burnInTelemetry = sysMap.get(PHASE9_BURNIN_TELEMETRY_KEY) || null;
  const burnInDrifts = (Array.isArray(burnInTelemetry?.productionDrifts) ? burnInTelemetry.productionDrifts : []).filter(
    (d) =>
      d &&
      !d.isTestClient &&
      !isTestWatchdogClient_(d.clientName) &&
      !d.bridgePendingSync
  );
  if (burnInDrifts.length > 0) {
    const hasCritBurnIn = burnInDrifts.some(
      (d) => d.track === "ast_shadow" || Number(d.maxDiff || 0) > 10 || Boolean(d.error)
    );
    const affectedClients = [...new Set(burnInDrifts.map((d) => d.clientName).filter(Boolean))];
    issues.push({
      id: "phase9_burnin_parity_drift",
      severity: hasCritBurnIn ? "critical" : "warning",
      immediateEmail: true,
      needsEmail: true,
      title: `Live Google Sheet parity drift detected across ${affectedClients.length || burnInDrifts.length} client(s)`,
      detail: burnInDrifts
        .slice(0, 5)
        .map((d) =>
          d.error
            ? `${d.clientName} [${d.track}]: ${d.error}`
            : `${d.clientName} [${d.track}]: ${d.totalMismatchCount || 0} diff(s) (maxDiff=${d.maxDiff ?? "?"})`
        )
        .join("; "),
    });
  }
  const burnInCheckedMs = parseTimestampMs_(burnInTelemetry?.checkedAt);
  if (burnInTelemetry && (!burnInCheckedMs || now - burnInCheckedMs > 30 * 3600 * 1000)) {
    const hrsAgo = burnInCheckedMs > 0 ? Math.round((now - burnInCheckedMs) / 3600000) : null;
    issues.push({
      id: "phase9_burnin_monitor_stale",
      severity: "warning",
      immediateEmail: true,
      needsEmail: true,
      title: "Daily Google Sheet parity check is overdue",
      detail: hrsAgo !== null
        ? `Last live Google Sheet parity telemetry was recorded ${hrsAgo} hours ago (expected every 24 hours).`
        : "Daily Google Sheet parity telemetry is missing its checkedAt timestamp.",
    });
  }

  // 13b. Relational pulse_alerts 21-day shadow parity & freshness
  const alertsBurnIn = sysMap.get(ALERTS_BURNIN_TELEMETRY_KEY) || null;
  if (alertsBurnIn?.lastRunStatus === "mismatch") {
    const directEmailed = Boolean(alertsBurnIn?.lastAlertEmailSentAt);
    const mismatchList = Array.isArray(alertsBurnIn?.lastMismatches) ? alertsBurnIn.lastMismatches : [];
    const formatAlertMismatch_ = (m) =>
      m?.error
        ? `${m.clientName || "Unknown"}: ${m.error}`
        : `${m?.clientName || "Unknown"} (${m?.mismatchCount || 0} mismatch(es))`;
    const prodAlertMismatches = mismatchList.filter((m) => !isTestWatchdogClient_(m?.clientName));
    const testAlertMismatches = mismatchList.filter((m) => isTestWatchdogClient_(m?.clientName));

    if (prodAlertMismatches.length > 0 || mismatchList.length === 0) {
      const mismatchSummary = prodAlertMismatches.length > 0
        ? prodAlertMismatches.slice(0, 5).map(formatAlertMismatch_).join("; ")
        : "One or more clients reported alerts shadow parity drift or a sync error.";
      issues.push({
        id: "alerts_shadow_parity_drift",
        severity: "critical",
        isTestClient: false,
        immediateEmail: !directEmailed,
        needsEmail: !directEmailed,
        title: "Alerts shadow parity drift or error detected",
        detail: mismatchSummary,
      });
    }

    if (testAlertMismatches.length > 0) {
      const testNames = [...new Set(testAlertMismatches.map((m) => String(m?.clientName || "").trim()).filter(Boolean))];
      const effectiveTestNames = testNames.length > 0 ? testNames : ["APPTEST"];
      const testSummary = testAlertMismatches.slice(0, 5).map(formatAlertMismatch_).join("; ");
      issues.push({
        id: "test_client_alerts_shadow_parity_drift",
        severity: "warning",
        isTestClient: true,
        testClientNames: effectiveTestNames,
        immediateEmail: !directEmailed,
        needsEmail: !directEmailed,
        title: `Test client alerts parity drift detected (${effectiveTestNames.join(", ")})`,
        detail: `${testSummary}. Live production clients are unaffected.`,
      });
    }
  }
  let explicitRelationalAlertClients = 0;
  for (const c of clientsRes?.data || []) {
    const key = String(c?.client_name || "").trim().toLowerCase();
    if (!key || !liveClientNames.has(key) || isTestWatchdogClient_(c?.client_name)) continue;
    if (typeof c?.alerts_exec_mode === "string") {
      const m = c.alerts_exec_mode.trim().toLowerCase();
      if (m && m !== "legacy") explicitRelationalAlertClients++;
    }
  }
  const alertsCheckedMs = parseTimestampMs_(alertsBurnIn?.lastRunAt);
  const effectiveShadowClientsCount = Math.max(
    Number(alertsBurnIn?.shadowClientsChecked || 0),
    alertsBurnIn ? explicitRelationalAlertClients : 0
  );
  if (
    (effectiveShadowClientsCount > 0 && (!alertsCheckedMs || now - alertsCheckedMs > 6 * 3600 * 1000)) ||
    (!alertsBurnIn && explicitRelationalAlertClients > 0 && sweepLastRunMs > 0 && globalControls.alertSweepsEnabled)
  ) {
    const hrsAgo = alertsCheckedMs > 0 ? Math.round((now - alertsCheckedMs) / 3600000) : null;
    issues.push({
      id: "alerts_shadow_monitor_stale",
      severity: "warning",
      immediateEmail: true,
      needsEmail: true,
      title: "Alerts shadow parity check is overdue",
      detail: !alertsBurnIn
        ? `Found ${explicitRelationalAlertClients} active relational alert client(s), but relational alerts shadow parity telemetry has not been recorded yet.`
        : hrsAgo !== null
          ? `Last relational alerts shadow parity check ran ${hrsAgo} hours ago (expected every 30 minutes).`
          : "Relational alerts shadow parity telemetry is missing its lastRunAt timestamp.",
    });
  }

  // 14. Multi-UUID duplicate job signatures & 24h CRM creation burst anomalies
  const duplicateJobClients = (
    Array.isArray(integrityTelemetry?.duplicateJobClients) ? integrityTelemetry.duplicateJobClients : []
  ).filter((d) => d?.clientName && !isTestWatchdogClient_(d.clientName));
  const crmBurstClients = (
    Array.isArray(integrityTelemetry?.crmBurstClients) ? integrityTelemetry.crmBurstClients : []
  ).filter((d) => d?.clientName && !isTestWatchdogClient_(d.clientName));
  if (duplicateJobClients.length > 0 || crmBurstClients.length > 0) {
    const anomalyParts = [];
    if (duplicateJobClients.length > 0) {
      anomalyParts.push(
        `Duplicate job groups: ${duplicateJobClients
          .slice(0, 4)
          .map(
            (d) =>
              `${d.clientName} (${d.duplicateGroupsCount} group(s), max=${d.maxDuplicateCopies}x${Array.isArray(d.samples) && d.samples[0] ? `: ${d.samples[0]}` : ""})`
          )
          .join("; ")}`
      );
    }
    if (crmBurstClients.length > 0) {
      anomalyParts.push(
        `24h CRM creation bursts: ${crmBurstClients
          .slice(0, 4)
          .map((d) => `${d.clientName} (+${d.recentCrmDealCount} CRM deals vs ${d.preExistingDealCount} pre-existing)`)
          .join("; ")}`
      );
    }
    issues.push({
      id: "crm_duplicate_or_burst_anomaly",
      severity: "critical",
      immediateEmail: true,
      needsEmail: true,
      title: "Duplicate jobs or rapid CRM job growth detected",
      detail: anomalyParts.join(". "),
    });
  }

  // 15. Stuck relational automator sequence locks (`sync_schedules.flags.sequence_locks` > 35m)
  if (globalControls.automationsEnabled) {
    const stuckLocks = findStuckSequenceLocks_({
      schedules: schedRes?.data || [],
      now,
      liveClientNames,
    });
    if (stuckLocks.length > 0) {
      issues.push({
        id: "stuck_sequence_locks",
        severity: "critical",
        immediateEmail: true,
        needsEmail: true,
        title: `Automator sequence lock(s) stuck across ${stuckLocks.length} sequence(s)`,
        detail: stuckLocks
          .slice(0, 5)
          .map(
            (l) =>
              `${l.clientName} (${l.domain}: locked ${l.ageMinutes !== null ? `${l.ageMinutes}m ago` : "with invalid timestamp"})`
          )
          .join("; "),
      });
    }
  }

  // 16. Stage 5 time-series & DAG integrity / parity
  const stage5Issues = (
    Array.isArray(integrityTelemetry?.stage5HealthIssues) ? integrityTelemetry.stage5HealthIssues : []
  ).filter((s) => s?.clientName && !isTestWatchdogClient_(s.clientName));
  if (stage5Issues.length > 0) {
    const affectedClients = [...new Set(stage5Issues.map((s) => s.clientName))];
    issues.push({
      id: "stage5_timeseries_integrity",
      severity: "critical",
      immediateEmail: true,
      needsEmail: true,
      title: `Time-series or DAG integrity issue across ${affectedClients.length} client(s)`,
      detail: stage5Issues
        .slice(0, 5)
        .map((s) => `${s.clientName}: ${s.detail || s.kind}`)
        .join("; "),
    });
  }

  // 17. Stage 3/5 Google Sheet Bridge capacity overflow warnings
  const bridgeOverflowClients = (
    Array.isArray(integrityTelemetry?.bridgeCapacityOverflowClients)
      ? integrityTelemetry.bridgeCapacityOverflowClients
      : []
  ).filter((b) => b?.clientName && !isTestWatchdogClient_(b.clientName));
  if (bridgeOverflowClients.length > 0) {
    issues.push({
      id: "bridge_capacity_overflow",
      severity: "warning",
      immediateEmail: false,
      needsEmail: true,
      title: `Google Sheet Bridge capacity limit reached for ${bridgeOverflowClients.length} client(s)`,
      detail: bridgeOverflowClients
        .slice(0, 5)
        .map((b) => `${b.clientName} (${(b.reasons || []).slice(0, 3).join(", ")})`)
        .join("; "),
    });
  }

  // 18. Recent interactive & backend API HTTP 5xx server errors (2h rolling window)
  const api500Issue = evaluateApi500Events_({
    events: api500State?.events || [],
    now,
    ackedAtMs: api500State?.ackedAtMs || 0,
  });
  if (api500Issue) {
    issues.push(api500Issue);
  }

  // 18b. Recent browser UI ErrorBoundary crashes (2h rolling window)
  const uiCrashIssue = evaluateUiCrashEvents_({
    events: uiCrashState?.events || [],
    now,
    ackedAtMs: uiCrashState?.ackedAtMs || 0,
  });
  if (uiCrashIssue) {
    issues.push(uiCrashIssue);
  }

  // 19. Relational forensic invariants (orphan accounting/retainer FKs & scalar vs _computed drift)
  const forensicIssues = (
    Array.isArray(integrityTelemetry?.forensicIntegrityIssues)
      ? integrityTelemetry.forensicIntegrityIssues
      : []
  ).filter((f) => f?.clientName && !isTestWatchdogClient_(f.clientName));
  if (forensicIssues.length > 0) {
    issues.push({
      id: "relational_forensic_integrity",
      severity: "critical",
      immediateEmail: true,
      needsEmail: true,
      title: `Relational FK or formula drift detected across ${forensicIssues.length} client(s)`,
      detail: forensicIssues
        .slice(0, 5)
        .map(
          (f) =>
            `${f.clientName} (${f.totalIssues} issue(s): invFK=${f.orphanAccountingInvIds}, retFK=${f.orphanRetainerPeriodIds}, expFK=${f.orphanDirectCostIds}, formulaDrift=${f.formulaDriftCount})`
        )
        .join("; "),
    });
  }

  // 20. Relational pulse_alerts orphan FK & sweep freshness check
  const pulseAlertsIssues = (
    Array.isArray(integrityTelemetry?.pulseAlertsIntegrityIssues)
      ? integrityTelemetry.pulseAlertsIntegrityIssues
      : []
  ).filter((p) => p?.clientName && !isTestWatchdogClient_(p.clientName));
  if (pulseAlertsIssues.length > 0) {
    issues.push({
      id: "pulse_alerts_integrity",
      severity: "critical",
      immediateEmail: true,
      needsEmail: true,
      title: "Relational alerts integrity or sweep freshness issue detected",
      detail: pulseAlertsIssues
        .slice(0, 5)
        .map((p) => {
          const parts = [];
          if (Number(p.orphanFkCount) > 0) parts.push(`orphanFK=${p.orphanFkCount}`);
          if (Number(p.overdueSnoozedCount) > 0) parts.push(`overdueSnoozed=${p.overdueSnoozedCount}`);
          if (Number(p.overduePendingCount) > 0) parts.push(`overduePending=${p.overduePendingCount}`);
          if (Number(p.corruptCachedOptionsCount) > 0) parts.push(`corruptOpts=${p.corruptCachedOptionsCount}`);
          return `${p.clientName} [${p.mode || "shadow"}]: ${parts.join(", ")}`;
        })
        .join("; "),
    });
  }

  // 21. Phase 12 Stage 2 typed metadata JSON & cash_bank_breakdowns migration integrity
  const p12Issues = (
    Array.isArray(integrityTelemetry?.phase12Stage2IntegrityIssues)
      ? integrityTelemetry.phase12Stage2IntegrityIssues
      : []
  ).filter((p) => p?.clientName && !isTestWatchdogClient_(p.clientName));
  if (p12Issues.length > 0) {
    const hasCorrupt = p12Issues.some((p) => Number(p.corruptMetaCount) > 0);
    issues.push({
      id: "phase12_stage2_metadata_integrity",
      severity: hasCorrupt ? "critical" : "warning",
      immediateEmail: hasCorrupt,
      needsEmail: true,
      title: "Typed metadata or bank balance storage drift detected",
      detail: p12Issues
        .slice(0, 5)
        .map((p) => {
          const parts = [];
          if (Number(p.corruptMetaCount) > 0) parts.push(`corruptMeta=${p.corruptMetaCount}`);
          if (Number(p.unmigratedCashMonthsCount) > 0) parts.push(`unmigratedCashMonths=${p.unmigratedCashMonthsCount}`);
          return `${p.clientName}: ${parts.join(", ")}`;
        })
        .join("; "),
    });
  }

  // 22. Phase 12 Stage 3 jobs & retainers relational FK integrity
  const p12s3Issues = (
    Array.isArray(integrityTelemetry?.phase12Stage3JobsFkIssues)
      ? integrityTelemetry.phase12Stage3JobsFkIssues
      : []
  ).filter((p) => p?.clientName && !isTestWatchdogClient_(p.clientName));
  if (p12s3Issues.length > 0) {
    issues.push({
      id: "phase12_stage3_jobs_fk_integrity",
      severity: "critical",
      immediateEmail: true,
      needsEmail: true,
      title: "Jobs and retainers relational foreign key mismatch",
      detail: p12s3Issues
        .slice(0, 5)
        .map((p) => {
          const parts = [];
          if (Number(p.orphanInvoiceJobFkCount) > 0) parts.push(`orphanInv=${p.orphanInvoiceJobFkCount}`);
          if (Number(p.orphanExpenseJobFkCount) > 0) parts.push(`orphanExp=${p.orphanExpenseJobFkCount}`);
          if (Number(p.orphanPeriodJobFkCount) > 0) parts.push(`orphanPeriod=${p.orphanPeriodJobFkCount}`);
          if (Number(p.brokenRetainerSeriesFkCount) > 0) parts.push(`brokenSeries=${p.brokenRetainerSeriesFkCount}`);
          return `${p.clientName}: ${parts.join(", ")}`;
        })
        .join("; "),
    });
  }

  // 23. Phase 12 Stage 4 inputs, multi-dividends & N-FY budget integrity
  const p12s4Issues = (
    Array.isArray(integrityTelemetry?.phase12Stage4Issues)
      ? integrityTelemetry.phase12Stage4Issues
      : []
  ).filter((p) => p?.clientName && !isTestWatchdogClient_(p.clientName));
  if (p12s4Issues.length > 0) {
    issues.push({
      id: "phase12_stage4_inputs_budget_integrity",
      severity: "critical",
      immediateEmail: true,
      needsEmail: true,
      title: "Operating inputs, dividends or budget integrity mismatch",
      detail: p12s4Issues
        .slice(0, 5)
        .map((p) => {
          const parts = [];
          if (Number(p.orphanContractorOutgoingFkCount) > 0) {
            parts.push(`orphanContrEntry=${p.orphanContractorOutgoingFkCount}`);
          }
          if (Number(p.invalidDividendDeliveryPctCount) > 0) {
            parts.push(`badDivPct=${p.invalidDividendDeliveryPctCount}`);
          }
          return `${p.clientName}: ${parts.join(", ")}`;
        })
        .join("; "),
    });
  }

  // 24. Phase 12 Stage 5 master ingestion, comparisons, TimeComp & automators integrity
  const p12s5Issues = (
    Array.isArray(integrityTelemetry?.phase12Stage5Issues)
      ? integrityTelemetry.phase12Stage5Issues
      : []
  ).filter((p) => p?.clientName && !isTestWatchdogClient_(p.clientName));
  if (p12s5Issues.length > 0) {
    issues.push({
      id: "phase12_stage5_master_automators_integrity",
      severity: "critical",
      immediateEmail: true,
      needsEmail: true,
      title: "Master ingestion, comparisons or automators integrity mismatch",
      detail: p12s5Issues
        .slice(0, 5)
        .map((p) => {
          const parts = [];
          if (Number(p.missingTypedCreditNoteMetaCount) > 0) {
            parts.push(`missingCreditNoteMeta=${p.missingTypedCreditNoteMetaCount}`);
          }
          if (Number(p.invalidDiscrepancyCount) > 0) {
            parts.push(`invalidDisc=${p.invalidDiscrepancyCount}`);
          }
          if (Number(p.synthesizerDriftCount) > 0) {
            parts.push(`synthDrift=${p.synthesizerDriftCount}`);
          }
          if (Number(p.misalignedCrmDealsCount) > 0) {
            parts.push(`crmAlignDrift=${p.misalignedCrmDealsCount}`);
          }
          return `${p.clientName}: ${parts.join(", ")}`;
        })
        .join("; "),
    });
  }

  // 24b. Unchanged-pull CRM mutation loop guard (detects row-shift conveyor-belt loops)
  if (globalControls.automationsEnabled && Array.isArray(crmAutoLogRes?.data) && crmAutoLogRes.data.length > 0) {
    const loopingClients = filterActiveCrmUnchangedPullMutationLoops_({
      crmAutoLogs: crmAutoLogRes.data,
      liveClientNames,
    });
    if (loopingClients.length > 0) {
      issues.push({
        id: "crm_unchanged_pull_mutation_loop",
        severity: "critical",
        immediateEmail: true,
        needsEmail: true,
        title: `Repeated CRM mutations on unchanged pulls (${loopingClients.length} client(s))`,
        detail: loopingClients
          .slice(0, 5)
          .map(([cName, cnt]) => `${cName} (${cnt} runs in 12h)`)
          .join("; "),
      });
    }
  }

  // 25. Phase 12 Stage 6 bank recon & cashflow recon integrity
  const p12s6Issues = (
    Array.isArray(integrityTelemetry?.phase12Stage6Issues)
      ? integrityTelemetry.phase12Stage6Issues
      : []
  ).filter((p) => p?.clientName && !isTestWatchdogClient_(p.clientName));
  if (p12s6Issues.length > 0) {
    issues.push({
      id: "phase12_stage6_recon_integrity",
      severity: "critical",
      immediateEmail: true,
      needsEmail: true,
      title: "Bank reconciliation or P&L adjustments integrity mismatch",
      detail: p12s6Issues
        .slice(0, 5)
        .map((p) => {
          const parts = [];
          if (Number(p.orphanReconItemFkCount) > 0) {
            parts.push(`orphanReconItem=${p.orphanReconItemFkCount}`);
          }
          if (Number(p.invalidReconItemTypeCount) > 0) {
            parts.push(`invalidType=${p.invalidReconItemTypeCount}`);
          }
          if (Number(p.driftedPlAdjustmentsPeriodsCount) > 0) {
            parts.push(`plAdjDrift=${p.driftedPlAdjustmentsPeriodsCount}`);
          }
          return `${p.clientName}: ${parts.join(", ")}`;
        })
        .join("; "),
    });
  }

  // 26. Phase 12 Stage 7 EoM reporting & client setup integrity
  const p12s7Issues = (
    Array.isArray(integrityTelemetry?.phase12Stage7Issues)
      ? integrityTelemetry.phase12Stage7Issues
      : []
  ).filter((p) => p?.clientName && !isTestWatchdogClient_(p.clientName));
  if (p12s7Issues.length > 0) {
    issues.push({
      id: "phase12_stage7_eom_setup_integrity",
      severity: "critical",
      immediateEmail: true,
      needsEmail: true,
      title: "EoM reporting or client setup metadata integrity mismatch",
      detail: p12s7Issues
        .slice(0, 5)
        .map((p) => {
          const parts = [];
          if (Number(p.missingTypedYear0BreakdownCount) > 0) {
            parts.push(`missingYear0Bd=${p.missingTypedYear0BreakdownCount}`);
          }
          if (Number(p.mismatchedBankAccountDetailsCount) > 0) {
            parts.push(`bankDetailsTrunc=${p.mismatchedBankAccountDetailsCount}`);
          }
          return `${p.clientName}: ${parts.join(", ")}`;
        })
        .join("; "),
    });
  }

  // 27. Phase 12 Stage 8 relational firewall & live Sheet Bridge health
  const p12s8Issues = (
    Array.isArray(integrityTelemetry?.phase12Stage8Issues)
      ? integrityTelemetry.phase12Stage8Issues
      : []
  ).filter((p) => p?.clientName && !isTestWatchdogClient_(p.clientName));
  if (p12s8Issues.length > 0) {
    issues.push({
      id: "phase12_stage8_bridge_and_firewall_health",
      severity: "warning",
      immediateEmail: false,
      needsEmail: true,
      title: "Phase 12 relational firewall or live Sheet Bridge health warning",
      detail: p12s8Issues
        .slice(0, 5)
        .map((p) => {
          const parts = [];
          if (Number(p.nonTransientBridgeErrorCount) > 0) {
            parts.push(`bridgeError=${String(p.lastError || "").slice(0, 100)}`);
          }
          if (Number(p.staleLiveBridgeCount) > 0) {
            parts.push(
              p.staleHours != null
                ? `staleBridge=${p.staleHours}h`
                : "staleBridge=missingLastSuccessAt"
            );
          }
          return `${p.clientName}: ${parts.join(", ")}`;
        })
        .join("; "),
    });
  }

  const summary = {
    healthy: issues.length === 0,
    checkedAt: new Date(now).toISOString(),
    precomputedMinutesAgo,
    lastWebhookAt,
    lastParityCheckAt,
    integrityCheckedAt: integrityTelemetry?.checkedAt || null,
    integrityStale: !integrityTelemetry || integrityAgeMs > INTEGRITY_TELEMETRY_MAX_AGE_MS,
    phase9BurnInCheckedAt: burnInTelemetry?.checkedAt || null,
    stage4InputsBudgetSummary: integrityTelemetry?.stage4InputsBudgetSummary || null,
    stage5MasterAutomatorsSummary: integrityTelemetry?.stage5MasterAutomatorsSummary || null,
    stage6ReconSummary: integrityTelemetry?.stage6ReconSummary || null,
    stage7EomSetupSummary: integrityTelemetry?.stage7EomSetupSummary || null,
    stage8BridgeFirewallSummary: integrityTelemetry?.stage8BridgeFirewallSummary || null,
    api500Count: api500Issue ? api500Issue.totalCount : 0,
    api500LatestAt: api500Issue ? api500Issue.latestAt : null,
    globalControls,
    hasProductionIssues: issues.some((i) => !i.isTestClient),
    hasTestClientIssues: issues.some((i) => Boolean(i.isTestClient)),
    issues: issues.map(({ id, severity, title, detail, immediateEmail, needsEmail, isTestClient, testClientNames }) => ({
      id,
      severity,
      title,
      detail,
      immediateEmail: Boolean(immediateEmail),
      needsEmail: Boolean(needsEmail),
      isTestClient: Boolean(isTestClient),
      ...(Array.isArray(testClientNames) && testClientNames.length > 0 ? { testClientNames } : {}),
    })),
  };

  const cacheExpiresAt = now + HEALTH_CACHE_TTL_MS;
  _healthSummaryCache = { value: summary, expiresAt: cacheExpiresAt };
  if (!sbOverride && redisClient?.isOpen) {
    redisClient
      .set(
        HEALTH_SUMMARY_REDIS_KEY,
        JSON.stringify({ summary, cachedAtMs: now, expiresAt: cacheExpiresAt }),
        { EX: Math.max(1, Math.ceil(HEALTH_CACHE_TTL_MS / 1000)) }
      )
      .catch(() => { });
  }
  return summary;
}

function buildWatchdogEmailHtml_({ issues = [], resolvedIds = [], checkedAt = "", appUrl = "" }) {
  const isRecoveryOnly = issues.length === 0 && resolvedIds.length > 0;
  const prodIssues = issues.filter((i) => !i?.isTestClient);
  const testIssues = issues.filter((i) => Boolean(i?.isTestClient));
  const isTestOnly = !isRecoveryOnly && prodIssues.length === 0 && testIssues.length > 0;
  const orderedIssues = [...prodIssues, ...testIssues];

  const issueCards = orderedIssues
    .map((iss) => {
      const isTest = Boolean(iss?.isTestClient);
      const isCrit = !isTest && iss.severity === "critical";
      const borderLeftColor = isTest ? "#4f46e5" : isCrit ? "#dc2626" : "#d97706";
      const badgeBg = isTest ? "#eef2ff" : isCrit ? "#fef2f2" : "#fffbeb";
      const badgeFg = isTest ? "#3730a3" : isCrit ? "#991b1b" : "#92400e";
      const badgeBorder = isTest ? "#c7d2fe" : isCrit ? "#fecaca" : "#fde68a";
      const badgeLabel = isTest ? "Test client" : isCrit ? "Critical" : "Warning";
      return `
        <div style="background:#ffffff;border:1px solid #e5e7eb;border-left:4px solid ${borderLeftColor};border-radius:8px;padding:14px 16px;margin-bottom:10px;">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:6px;">
            <strong style="font-size:14px;color:#111827;">${escapeHtml_(iss.title)}</strong>
            <span style="background:${badgeBg};color:${badgeFg};border:1px solid ${badgeBorder};border-radius:12px;padding:2px 8px;font-size:11px;font-weight:700;">${badgeLabel}</span>
          </div>
          <div style="font-size:13px;color:#4b5563;line-height:1.45;">${escapeHtml_(iss.detail)}</div>
        </div>`;
    })
    .join("");

  const resolvedSection = resolvedIds.length > 0
    ? `<div style="background:#f0fdf4;border:1px solid #bbf7d0;border-radius:8px;padding:12px 14px;margin-top:12px;font-size:13px;color:#166534;">
         <strong>Resolved since last check:</strong> ${escapeHtml_(resolvedIds.join(", "))}
       </div>`
    : "";

  const headerTitle = isRecoveryOnly
    ? "Pulse system monitor: issues resolved"
    : isTestOnly
      ? "Pulse system monitor (test client)"
      : "Pulse system monitor";

  const introParagraph = isRecoveryOnly
    ? "All previously flagged system health issues have now recovered."
    : isTestOnly
      ? `All live production clients are healthy. The automated system monitor detected ${testIssues.length} test client ${testIssues.length === 1 ? "issue" : "issues"}:`
      : `The automated system monitor detected ${prodIssues.length} active pipeline ${prodIssues.length === 1 ? "issue" : "issues"}${testIssues.length > 0 ? ` and ${testIssues.length} test client ${testIssues.length === 1 ? "issue" : "issues"}` : ""} requiring attention:`;

  return `
    <div style="font-family:'Kumbh Sans',-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;max-width:640px;margin:0 auto;background:#f9fafb;padding:24px;border-radius:10px;color:#1f2937;">
      <div style="background:#1a1a2e;color:#ffffff;padding:18px 24px;border-radius:8px 8px 0 0;">
        <div style="font-size:16px;font-weight:700;">${headerTitle}</div>
        <div style="font-size:12px;color:#94a3b8;">Automated pipeline health check · ${escapeHtml_(checkedAt)}</div>
      </div>
      <div style="background:#f3f4f6;padding:20px 24px;border:1px solid #e5e7eb;border-top:none;">
        <p style="font-size:14px;color:#374151;line-height:1.5;margin-top:0;">
          ${introParagraph}
        </p>
        ${issueCards}
        ${resolvedSection}
        <div style="text-align:center;margin:24px 0 8px 0;">
          <a href="${appUrl}/pma" target="_blank" style="background:#0066cc;color:#ffffff;text-decoration:none;font-weight:600;font-size:14px;padding:11px 24px;border-radius:6px;display:inline-block;">
            Open Pulse Management Area
          </a>
        </div>
      </div>
    </div>`;
}

export { WATCHDOG_STATE_KEY, buildWatchdogEmailHtml_, parseTimestampMs_ };

export {
  auditPhase12Stage4InputsAndBudgetIntegrity,
  auditPhase12Stage5MasterAndAutomatorsIntegrity,
  auditPhase12Stage6ReconIntegrity,
  auditPhase12Stage7EomAndSetupIntegrity,
  auditPhase12Stage8FirewallAndBridgeHealth,
  checkAndNotifySystemHealth,
} from "./systemHealthNotifierAndStageAudits.js";
