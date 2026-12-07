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
 *
 * Emails `paul@gothrive.uk` (or `DAILY_ALERTS_RECIPIENT`) on new or resolved
 * incidents with incident deduplication in `system_config`, and exposes fast
 * cached status to PMA Admins (`getSystemHealthSummary`).
 */

import nodemailer from "nodemailer";
import { getSupabaseAdmin } from "./supabaseClient.js";
import { redisClient, ensureRedisConnected } from "./redisClient.js";
import { isClientRecordInSetupMode } from "./masterSyncEngine.js";
import { isBlueprintV2FormulasPayload, expandFormulasGridV2_ } from "./masterEngineService.js";
import { getCanonicalAcSheetId } from "./userPermissions.js";
import { getSheetsClient } from "./sheetsClient.js";
import { logPmaActivity } from "./pmaLogger.js";
import { isEmptyGhostFormulaSlot_ } from "./phase8BridgeLayoutService.js";
import { PHASE9_BURNIN_TELEMETRY_KEY } from "./phase9BurnInWatchdogService.js";
import {
  GLOBAL_EXECUTION_CONTROLS_KEY,
  normalizeGlobalExecutionControls,
} from "./globalExecutionControlsService.js";
import { buildJobContentSignature } from "./crmWriteCircuitBreaker.js";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/systemHealthWatchdog.js must never run in browser code.");
}

const PRECOMPUTED_KEY = "triage_precomputed";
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
const CRITICAL_FORMULA_ERROR_RE = /^#(REF!|ERROR!|NAME\?|VALUE!|NUM!)(?:\b|\s|\(|$)/i;
const CORE_NON_DERIVED_INPUT_TABS = ["Confirmed", "Pipeline", "Outgoings", "Salaries", "Budget", "NBtoFind"];
const FORMULA_INSPECTED_TABS = new Set(["Confirmed", "OutgNotes", "ConfCalcs", "PipeCalcs"]);
const NON_CORE_LEGACY_ERROR_TABS = new Set(["DataForReport", "Report", "Monthly", "Welcome"]);

let _healthSummaryCache = { value: null, expiresAt: 0 };

function parseTimestampMs_(val) {
  if (typeof val === "number") return Number.isFinite(val) ? val : 0;
  if (!val) return 0;
  const parsed = Date.parse(String(val));
  return Number.isFinite(parsed) ? parsed : 0;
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

function resolveWatchdogBlueprintMeta_(rawBp) {
  if (!rawBp) return null;
  const tabName = rawBp.tab_name;
  const storedVals = Array.isArray(rawBp.base_values_grid) ? rawBp.base_values_grid : [];
  const notesMeta = rawBp.notes_meta && typeof rawBp.notes_meta === "object" ? rawBp.notes_meta : {};
  const storedForms =
    Array.isArray(rawBp.formulas_blueprint) && rawBp.formulas_blueprint.length > 0
      ? rawBp.formulas_blueprint
      : Array.isArray(notesMeta.__formulas_grid) && notesMeta.__formulas_grid.length > 0
        ? notesMeta.__formulas_grid
        : null;
  const hasFormulasPayload = Boolean(storedForms);
  const rowCount = Number(rawBp.row_count) || 0;

  let meta = notesMeta.__compact_meta;
  if (
    !meta &&
    rowCount > storedVals.length &&
    storedVals.length >= 2 &&
    (tabName === "Confirmed" || tabName === "ConfCalcs" || tabName === "Pipeline" || tabName === "PipeCalcs")
  ) {
    meta = { totalRows: rowCount, templateRowIdx: storedVals.length - 2 };
  }

  const compactFormRowCount = isBlueprintV2FormulasPayload(storedForms)
    ? Math.max(0, Math.trunc(Number(storedForms[1]?.rows) || 0))
    : Array.isArray(storedForms)
      ? storedForms.length
      : 0;

  const hasCompactExpansion = Boolean(
    meta &&
    meta.totalRows > Math.max(storedVals.length, compactFormRowCount) &&
    (storedVals.length >= 2 || compactFormRowCount >= 2 || (meta.templateRowIdx >= 2 && storedVals.length === 0))
  );

  if (hasCompactExpansion) {
    const totalRows = Math.min(Math.max(0, Math.trunc(Number(meta.totalRows) || 0)), 50000);
    const upperBoundIdx =
      hasFormulasPayload && compactFormRowCount > 0
        ? compactFormRowCount - 1
        : Math.max(storedVals.length - 1, Math.trunc(Number(meta.templateRowIdx) || 0));
    const templateRowIdx = Math.max(0, Math.min(upperBoundIdx, Math.trunc(Number(meta.templateRowIdx) || 0)));
    const tplValRow =
      storedVals.length > templateRowIdx && Array.isArray(storedVals[templateRowIdx]) ? storedVals[templateRowIdx] : [];
    const tailValRow =
      storedVals.length > templateRowIdx + 1 && Array.isArray(storedVals[storedVals.length - 1])
        ? storedVals[storedVals.length - 1]
        : [];
    return {
      tabName,
      storedVals,
      storedForms,
      hasFormulasPayload,
      notesMeta,
      hasCompactExpansion: true,
      totalRows,
      templateRowIdx,
      tplValRow,
      tailValRow,
    };
  }

  return {
    tabName,
    storedVals,
    storedForms,
    hasFormulasPayload,
    notesMeta,
    hasCompactExpansion: false,
    totalRows: storedVals.length,
    templateRowIdx: -1,
    tplValRow: [],
    tailValRow: [],
  };
}

function hasWatchdogFormulaAtA1_(storedForms) {
  if (!Array.isArray(storedForms) || storedForms.length === 0) return false;
  if (isBlueprintV2FormulasPayload(storedForms)) {
    const lits = Array.isArray(storedForms[1]?.lits) ? storedForms[1].lits : [];
    for (const item of lits) {
      if (Array.isArray(item) && item.length >= 3 && item[0] === 0 && item[1] === 0) {
        return typeof item[2] === "string" && item[2].trim().startsWith("=");
      }
    }
    return false;
  }
  const f00 = storedForms[0]?.[0];
  return typeof f00 === "string" && f00.trim().startsWith("=");
}

function expandCompactStoredFormulasOnly_(storedForms, storedVals, tabName) {
  if (!Array.isArray(storedForms) || storedForms.length === 0) return [];
  if (isBlueprintV2FormulasPayload(storedForms)) {
    return expandFormulasGridV2_(storedForms, storedVals, 0, tabName);
  }
  const rowCount = storedForms.length;
  const isCalcsSpillTab = tabName === "ConfCalcs" || tabName === "PipeCalcs";
  const out = new Array(rowCount);
  for (let r = 0; r < rowCount; r++) {
    const fRow = Array.isArray(storedForms[r]) ? storedForms[r] : [];
    const outRow = new Array(fRow.length);
    const prevRow = r > 0 ? out[r - 1] : null;
    const prevBlockRow = r >= 77 ? out[r - 77] : null;
    for (let c = 0; c < fRow.length; c++) {
      const token = fRow[c];
      let resolved = "";
      if (token === "^" && prevRow && prevRow[c]) {
        resolved = prevRow[c];
      } else if (token === "^77" && prevBlockRow && prevBlockRow[c]) {
        resolved = prevBlockRow[c];
      } else if (typeof token === "string" && token.startsWith("=")) {
        resolved = token;
      }
      if (isCalcsSpillTab && c < 108 && !(r === 0 && c === 0)) {
        resolved = "";
      }
      outRow[c] = resolved;
    }
    out[r] = outRow;
  }
  return out;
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
    await sb.from("system_config").upsert({
      key: CIRCUIT_BREAKER_TELEMETRY_KEY,
      value: nextValue,
      description: "Tracks pre-write circuit-breaker trips and fail-closed automator/bridge aborts",
      updated_by: "System (Watchdog)",
    });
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
  /getaddrinfo|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EPIPE|socket hang up|network timeout|timed out|fetch failed|rate limit|quota exceeded|\b(?:429|500|502|503|504)\b|backendError|service unavailable/i;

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

function isTestWatchdogClient_(clientName) {
  return /^apptest$/i.test(String(clientName || "").trim());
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

  switch (sub) {
    case "accounting_invoices":
      return /^PullInvoicesBasedOn$/i.test(fn) || (isAutomator && /\bInvoice\b/i.test(seqText));
    case "accounting_direct_costs":
      return /^syncAccountingDataToSheet$/i.test(fn) || (isAutomator && /\bExpense\b/i.test(seqText));
    case "accounting_pl":
      return (
        /^(?:PullPLBasedOn|syncExpenseTransactionBreakdownToClientSheet_)$/i.test(fn) ||
        /syncExpenseBreakdown/i.test(fn) ||
        (isAutomator && /\bExpense\b/i.test(seqText))
      );
    case "crm_pull":
      return /^PullCRMBasedOn$/i.test(fn) || (isAutomator && /\bCRM\b/i.test(seqText));
    case "invoice_inputs":
      return (
        (isAutomator && /\bInvoice\b/i.test(seqText)) ||
        /^(?:RetainerInvoiceFix|PushInvDetailsToConfirmed|runManualInvoiceGapScan|processPartPaidInvoices|updateStaleUnsentInvoices|updateOverdueInvoicesInConfirmed)$/i.test(
          fn
        )
      );
    case "outgoings_push":
      return /^pushOutgoings(?:WithPLAdds)?ToClientSheet(?:\s*\+\s*syncExpenseBreakdown)?$/i.test(fn);
    case "outgoings_breakdown":
      return (
        /^syncExpenseTransactionBreakdownToClientSheet_$/i.test(fn) ||
        /syncExpenseBreakdown/i.test(fn) ||
        (isAutomator && /\bExpense\b/i.test(seqText))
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
};

/**
 * Extracts the timed-out sequence key (`"invoice"`, `"crm"`, or `"expense"`)
 * from a `healStaleAutomatorLocks_` summary string.
 */
export function extractHealTimeoutSeq_(summary) {
  const s = String(summary || "");
  if (/\bInvoice\s+Sequence\s+Timeout\b/i.test(s)) return "invoice";
  if (/\bCRM\s+Sequence\s+Timeout\b/i.test(s)) return "crm";
  if (/\bExpenses?\s+Sequence\s+Timeout\b/i.test(s)) return "expense";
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
    if (/\bInvoice\b/i.test(seqText)) listed.push("accounting_invoices");
    if (/\bCRM\b/i.test(seqText)) listed.push("crm_pull");
    if (/\bExpense\b/i.test(seqText)) listed.push("accounting_direct_costs");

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

export async function collectAndPersistSystemIntegrityTelemetry({ sb = null } = {}) {
  const client = sb || getSupabaseAdmin();
  if (!client) return null;

  const [clientsRes, setupRes, controlsRes] = await Promise.all([
    client.from("clients").select("id, client_name, status, phase9_calc_mode, metadata"),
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
  ]);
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
    const effStatus = String(c?.metadata?.statusOverride || c?.status || "live").trim().toLowerCase();
    if (effStatus !== "live") return false;
    const key = String(c.client_name || "").trim().toLowerCase();
    return Boolean(key) && !isClientRecordInSetupMode(c, setupByName.get(key));
  });

  const bloatedClients = [];
  const driftClients = [];
  const errorClientsMap = new Map();
  const legacyErrorClientsMap = new Map();
  const wipedFormulaIssues = [];
  const ghostSlotIssues = [];
  const duplicateJobClients = [];
  const crmBurstClients = [];
  const telemetryNowMs = Date.now();

  const addErrorSample = (clientName, loc, tabLabel = "") => {
    const resolvedTab = tabLabel || String(loc).split("!")[0];
    const isLegacyTab = NON_CORE_LEGACY_ERROR_TABS.has(resolvedTab);
    const targetMap = isLegacyTab ? legacyErrorClientsMap : errorClientsMap;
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
          addErrorSample(clientName, `${tabLabel}!R${r + 1}C${c + 1}`, tabLabel);
        }
      }
    }
  };

  const parseLocalMoney_ = (v) => {
    if (typeof v === "number") return v;
    return parseFloat(String(v ?? "").replace(/[£$€,\s]/g, ""));
  };

  for (const c of activeClients) {
    const cName = c.client_name;

    // 1 & 2. Bloat & Alignment Drift per client (scoped to c.id)
    const cJobs = await fetchPagedWatchdogRows_(
      client,
      "pulse_jobs",
      "id, client_id, tab_type, retainer_series_id, sheet_row_num, sheet_child_row_count, customer_name, job_name, project_code, revenue, direct_costs, recharged_expenses, jc_job_revenue, jc_start_date, jc_end_date, start_date, end_date, date_confirmed, is_job_costing, custom_formulas, extra_fields, created_at",
      (q) => q.eq("client_id", c.id)
    );
    if (!isTestWatchdogClient_(cName)) {
      const crmAnomaly = detectClientDuplicateJobsAndCrmBurst({
        clientName: cName,
        jobs: cJobs,
        nowMs: telemetryNowMs,
      });
      if (crmAnomaly.hasDuplicates) {
        duplicateJobClients.push({
          clientName: cName,
          duplicateGroupsCount: crmAnomaly.duplicateGroupsCount,
          maxDuplicateCopies: crmAnomaly.maxDuplicateCopies,
          samples: crmAnomaly.duplicateSamples,
        });
      }
      if (crmAnomaly.hasCrmBurst) {
        crmBurstClients.push({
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
      bloatedClients.push({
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
      const tt = String(j.tab_type || "confirmed").toLowerCase() === "pipeline" ? "pipeline" : "confirmed";
      const r1 = Number(j.sheet_row_num || 0);
      const inSpan = spansByTab[tt].some(([s, e]) => r1 >= s && r1 <= e);
      if (!inSpan) orphanCount++;
    }
    let layoutMismatchCount = 0;
    for (const lm of cLayout) {
      if (lm.entity_type === "job" && jobById.has(lm.entity_id)) {
        const job = jobById.get(lm.entity_id);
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
      driftClients.push({
        clientName: cName,
        dupCoords,
        orphanCount,
        layoutMismatchCount,
        hasDriveLag,
      });
    }

    // 2b. Ghost formula-only slots & duplicate =AG/=AH clones on the same job
    try {
      const [cInvs, cExps] = await Promise.all([
        fetchPagedWatchdogRows_(
          client,
          "pulse_job_invoices",
          "id, job_id, row_offset, slot_index, amount, invoice_ref, send_date, status, of_which_recharged, cost_month, is_placeholder, custom_formulas, cell_notes, field_notes",
          (q) => q.eq("client_id", c.id)
        ).catch(() => []),
        fetchPagedWatchdogRows_(
          client,
          "pulse_job_expenses",
          "id, job_id, row_offset, slot_index, amount, external_app_id, description, received_date, status, is_placeholder, custom_formulas, cell_notes, field_notes",
          (q) => q.eq("client_id", c.id)
        ).catch(() => []),
      ]);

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
        ghostSlotIssues.push({
          clientName: cName,
          ghostCount,
          duplicateCloneCount,
          samples: [...sampleSet],
        });
      }
    } catch (_) { }

    const hasConfJobs = cJobs.some(
      (j) => String(j.tab_type || "confirmed").toLowerCase() === "confirmed" && !isBlankTemplatePulseJob_(j)
    );
    const hasPipeJobs = cJobs.some(
      (j) => String(j.tab_type || "").toLowerCase() === "pipeline" && !isBlankTemplatePulseJob_(j)
    );
    const confRetainerRows = [];
    for (const j of cJobs) {
      if (String(j.tab_type || "confirmed").toLowerCase() !== "confirmed" || !j.retainer_series_id) continue;
      const r0 = Number(j.sheet_row_num || 0) - 1;
      if (r0 >= 1) {
        confRetainerRows.push({
          r0,
          childRowCount: Math.max(0, Number(j.sheet_child_row_count || 0)),
        });
      }
    }

    const isPureRel = String(c.phase9_calc_mode || "").toLowerCase() === "pure_relational";

    // 3 & 4. Critical Formula Errors Across All Tabs + Wiped Formulas / Unhydrated Derived Tabs
    if (isPureRel) {
      // Zero-blueprint path: scan live relational statement & rollup tables for critical error tokens
      try {
        const [stmtRows, cashRows, vatRows, y0Rows, nbRes] = await Promise.all([
          fetchPagedWatchdogRows_(
            client,
            "pulse_financial_statements",
            "id, statement_type, row_index, fy1_months, fy2_months, fy3_months, raw_row",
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
      } catch (_) { }
    } else {
      let tabNames = [];
      try {
        const { data: bpTabRows } = await client
          .from("pulse_client_tab_blueprints")
          .select("tab_name")
          .eq("client_id", c.id);
        tabNames = [...new Set((bpTabRows || []).map((r) => r?.tab_name).filter(Boolean))];
      } catch (_) {
        tabNames = [];
      }

      for (const tabName of tabNames) {
        const needsFormulas = FORMULA_INSPECTED_TABS.has(tabName);
        const bpCols = needsFormulas
          ? "client_id, tab_name, row_count, col_count, base_values_grid, formulas_blueprint, notes_meta, blueprint_format_version"
          : "client_id, tab_name, row_count, col_count, base_values_grid, notes_meta, blueprint_format_version";
        let tabBpRows = [];
        try {
          const res = await client
            .from("pulse_client_tab_blueprints")
            .select(bpCols)
            .eq("client_id", c.id)
            .eq("tab_name", tabName);
          tabBpRows = res?.data || [];
        } catch (_) {
          tabBpRows = [];
        }

        for (const rawBp of tabBpRows) {
          const bp = resolveWatchdogBlueprintMeta_(rawBp);
          if (!bp) continue;

          if (!bp.hasCompactExpansion) {
            scanGridForCriticalErrors(cName, bp.tabName, bp.storedVals);
          } else {
            const isLegacyTab = NON_CORE_LEGACY_ERROR_TABS.has(bp.tabName);
            const targetErrMap = isLegacyTab ? legacyErrorClientsMap : errorClientsMap;
            for (let r = 0; r <= bp.templateRowIdx; r++) {
              const row = bp.storedVals[r];
              if (!Array.isArray(row)) continue;
              for (let col = 0; col < row.length; col++) {
                const v = row[col];
                if (typeof v === "string" && CRITICAL_FORMULA_ERROR_RE.test(v.trim())) {
                  addErrorSample(cName, `${bp.tabName}!R${r + 1}C${col + 1}`, bp.tabName);
                }
              }
            }
            const tplErrCols = [];
            for (let col = 0; col < bp.tplValRow.length; col++) {
              const v = bp.tplValRow[col];
              if (typeof v === "string" && CRITICAL_FORMULA_ERROR_RE.test(v.trim())) {
                tplErrCols.push(col);
              }
            }
            if (tplErrCols.length > 0 && bp.totalRows - 1 > bp.templateRowIdx + 1) {
              let r = bp.templateRowIdx + 1;
              for (; r < bp.totalRows - 1; r++) {
                const cur = targetErrMap.get(cName);
                if (cur && cur.samples.length >= 5) break;
                for (const col of tplErrCols) {
                  addErrorSample(cName, `${bp.tabName}!R${r + 1}C${col + 1}`, bp.tabName);
                }
              }
              const remainingRepeatRows = bp.totalRows - 1 - r;
              if (remainingRepeatRows > 0) {
                const cur = targetErrMap.get(cName);
                if (cur) cur.criticalCount += remainingRepeatRows * tplErrCols.length;
              }
            }
            if (bp.totalRows > bp.templateRowIdx + 1 && Array.isArray(bp.tailValRow)) {
              const tailRowIdx = bp.totalRows - 1;
              for (let col = 0; col < bp.tailValRow.length; col++) {
                const v = bp.tailValRow[col];
                if (typeof v === "string" && CRITICAL_FORMULA_ERROR_RE.test(v.trim())) {
                  addErrorSample(cName, `${bp.tabName}!R${tailRowIdx + 1}C${col + 1}`, bp.tabName);
                }
              }
            }
          }

          if (CORE_NON_DERIVED_INPUT_TABS.includes(bp.tabName) && bp.notesMeta?.__derived_values_stripped) {
            wipedFormulaIssues.push({ clientName: cName, kind: "core_tab_values_stripped", tab: bp.tabName });
          }
          if (bp.tabName === "OutgNotes" && bp.hasFormulasPayload) {
            const outgFormulas = expandCompactStoredFormulasOnly_(bp.storedForms, bp.storedVals, "OutgNotes");
            if (outgFormulas.length > 0) {
              let chHgFormulas = 0;
              for (let r = 0; r < Math.min(120, outgFormulas.length); r++) {
                const row = outgFormulas[r];
                if (!Array.isArray(row)) continue;
                for (let col = 85; col <= 214 && col < row.length; col++) {
                  if (typeof row[col] === "string" && row[col].trim().startsWith("=")) chHgFormulas++;
                }
              }
              if (chHgFormulas === 0) {
                wipedFormulaIssues.push({ clientName: cName, kind: "outgnotes_ch_hg_wiped", tab: "OutgNotes" });
              }
            }
          }
          if (bp.tabName === "ConfCalcs" && hasConfJobs && !hasWatchdogFormulaAtA1_(bp.storedForms)) {
            wipedFormulaIssues.push({ clientName: cName, kind: "unhydrated_calcs_formula", tab: "ConfCalcs" });
          }
          if (bp.tabName === "PipeCalcs" && hasPipeJobs && !hasWatchdogFormulaAtA1_(bp.storedForms)) {
            wipedFormulaIssues.push({ clientName: cName, kind: "unhydrated_calcs_formula", tab: "PipeCalcs" });
          }

          // Distinguish Confirmed!AP regressions vs intentional manual static overrides
          // or multi-row fixed retainer parent rows (where invoices sit on child rows):
          if (bp.tabName === "Confirmed" && bp.hasFormulasPayload && confRetainerRows.length > 0) {
            const confFormulas = expandCompactStoredFormulasOnly_(bp.storedForms, bp.storedVals, "Confirmed");
            if (confFormulas.length > 0) {
              const effectiveTotalRows = bp.hasCompactExpansion
                ? bp.totalRows
                : Math.max(confFormulas.length, bp.storedVals.length);
              const getRowAt_ = (rIdx) => {
                if (!bp.hasCompactExpansion || rIdx <= bp.templateRowIdx) {
                  return { fRow: confFormulas[rIdx], vRow: bp.storedVals[rIdx] };
                }
                if (rIdx < bp.totalRows - 1) {
                  return { fRow: confFormulas[bp.templateRowIdx], vRow: bp.tplValRow };
                }
                return { fRow: confFormulas[confFormulas.length - 1], vRow: bp.tailValRow };
              };
              let apRegressions = 0;
              let manualStaticOverrides = 0;
              for (const { r0, childRowCount } of confRetainerRows) {
                if (r0 < 1 || r0 >= effectiveTotalRows) continue;
                const { fRow, vRow } = getRowAt_(r0);
                const apF = String(fRow?.[41] ?? "").trim();
                if (!apF.startsWith("=")) {
                  const prevWasFormula = Boolean(bp.notesMeta?.__confirmedApFormulaRows?.[String(r0 + 1)]);
                  const agNum = parseLocalMoney_(vRow?.[32]);
                  const apVal = vRow?.[41];
                  const apStr = String(apVal ?? "").trim();
                  const apNum = parseLocalMoney_(apVal);
                  const collapsedBlankOrZero =
                    Number.isFinite(agNum) &&
                    agNum > 0.05 &&
                    (apVal === "" ||
                      apVal === null ||
                      apVal === undefined ||
                      CRITICAL_FORMULA_ERROR_RE.test(apStr) ||
                      !Number.isFinite(apNum) ||
                      Math.abs(apNum) <= 0.01);
                  if (prevWasFormula) {
                    const hasPlacedInvoice =
                      Boolean(String(vRow?.[42] ?? "").trim()) ||
                      Boolean(String(vRow?.[45] ?? "").trim());
                    if (hasPlacedInvoice && !collapsedBlankOrZero) {
                      manualStaticOverrides++;
                    } else {
                      apRegressions++;
                    }
                  } else if (childRowCount > 0) {
                    let childHasAp = false;
                    for (let k = 1; k <= childRowCount && r0 + k < effectiveTotalRows; k++) {
                      const { fRow: cFRow, vRow: cVRow } = getRowAt_(r0 + k);
                      const capF = String(cFRow?.[41] ?? "").trim();
                      const capVal = cVRow?.[41];
                      const capStr = String(capVal ?? "").trim();
                      const capNum = parseLocalMoney_(capVal);
                      if (
                        capF.startsWith("=") ||
                        (capVal !== "" &&
                          capVal !== null &&
                          capVal !== undefined &&
                          !CRITICAL_FORMULA_ERROR_RE.test(capStr) &&
                          (!Number.isFinite(capNum) || Math.abs(capNum) > 0.01))
                      ) {
                        childHasAp = true;
                        break;
                      }
                    }
                    if (!childHasAp && collapsedBlankOrZero) apRegressions++;
                  } else if (collapsedBlankOrZero) {
                    apRegressions++;
                  } else {
                    manualStaticOverrides++;
                  }
                }
              }
              if (apRegressions > 0) {
                wipedFormulaIssues.push({
                  clientName: cName,
                  kind: "confirmed_ap_formula_regression",
                  tab: "Confirmed",
                  count: apRegressions,
                  manualStaticOverrides,
                });
              }
            }
          }
        }
      }
    }

    // Master comparisons (`rows_grid`) and master sync configs (`master_key_info_grid`)
    try {
      const { data: mcRows } = await client
        .from("pulse_master_comparisons")
        .select("client_id, comparison_type, rows_grid")
        .eq("client_id", c.id);
      for (const mc of mcRows || []) {
        scanGridForCriticalErrors(cName, mc.comparison_type || "MasterComp", mc.rows_grid);
      }
    } catch (_) { }

    try {
      const { data: mcfgRows } = await client
        .from("pulse_master_sync_configs")
        .select("client_id, master_key_info_grid")
        .eq("client_id", c.id);
      for (const mcfg of mcfgRows || []) {
        scanGridForCriticalErrors(cName, "MasterKeyInfo", mcfg.master_key_info_grid);
      }
    } catch (_) { }
  }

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
  };

  await client.from("system_config").upsert({
    key: INTEGRITY_TELEMETRY_KEY,
    value: nextValue,
    description: "Cached structural/formula/bloat/drift integrity telemetry for systemHealthWatchdog",
    updated_by: "System (Watchdog)",
  });
  invalidateSystemHealthCache();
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

    await sb.from("system_config").upsert({
      key: SWEEP_TELEMETRY_KEY,
      value: nextValue,
      description: "Tracks alert sweep completion counts, client errors, and consecutive failure streaks",
      updated_by: "System (Sweep)",
    });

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
export async function getSystemHealthSummary({ bypassCache = false } = {}) {
  const now = Date.now();
  if (!bypassCache && _healthSummaryCache.value && _healthSummaryCache.expiresAt > now) {
    return _healthSummaryCache.value;
  }

  const sb = getSupabaseAdmin();
  await ensureRedisConnected().catch(() => { });

  const [preRawRes, statusRawRes, sysCfgRes, clientsRes, setupRes, schedRes, masterCfgRes, execLogRes] = await Promise.all([
    redisClient?.isOpen ? redisClient.get(PRECOMPUTED_KEY).catch(() => null) : Promise.resolve(null),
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
          GLOBAL_EXECUTION_CONTROLS_KEY,
        ])
      : Promise.resolve({ data: [] }),
    sb ? sb.from("clients").select("id, client_name, status, metadata") : Promise.resolve({ data: [] }),
    sb ? sb.from("client_setup_state").select("client_name, setup_status") : Promise.resolve({ data: [] }),
    sb
      ? sb
        .from("sync_schedules")
        .select("client_name, automation_enabled, inv_freq, crm_freq, exp_freq, last_inv_run, last_crm_run, last_exp_run, flags")
      : Promise.resolve({ data: [] }),
    sb ? sb.from("pulse_master_sync_configs").select("client_name, data_chg_alert_grid") : Promise.resolve({ data: [] }),
    sb
      ? sb
        .from("pulse_execution_logs")
        .select("client_name, function_name, status, summary, executed_at")
        .gte("executed_at", new Date(now - 2 * 3600 * 1000).toISOString())
        .order("executed_at", { ascending: false })
        .limit(200)
      : Promise.resolve({ data: [] }),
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

  const dcaByName = new Map();
  for (const row of masterCfgRes?.data || []) {
    if (row?.client_name && Array.isArray(row.data_chg_alert_grid) && row.data_chg_alert_grid.length > 0) {
      dcaByName.set(String(row.client_name).trim().toLowerCase(), row.data_chg_alert_grid);
    }
  }

  const globalControls = normalizeGlobalExecutionControls(sysMap.get(GLOBAL_EXECUTION_CONTROLS_KEY));
  const alertSweepsResumedMs = parseTimestampMs_(globalControls.alertSweepsResumedAt);
  const automationsResumedMs = parseTimestampMs_(globalControls.automationsResumedAt);

  const issues = [];

  // 1. Alert cache freshness (`triage_precomputed`)
  let precomputedMs = 0;
  let precomputedMinutesAgo = null;
  if (preRawRes) {
    try {
      const preObj = JSON.parse(preRawRes);
      precomputedMs = parseTimestampMs_(preObj?.computedAt);
    } catch (_) { }
  }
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
    } else if (refreshStatus?.status === "error") {
      issues.push({
        id: "flag_sweep_health",
        severity: "critical",
        immediateEmail: false,
        needsEmail: false,
        title: "Background alert refresh reported an error",
        detail: String(refreshStatus.error || "Alert refresh failed before completing."),
      });
    } else if (refreshStatus?.status === "running" && (now - parseTimestampMs_(refreshStatus.updatedAt)) > 180000) {
      const stalledMins = Math.max(3, Math.round((now - parseTimestampMs_(refreshStatus.updatedAt)) / 60000));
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
  const syncFailures = filterActiveSyncFailures_({
    execLogs: execLogRes?.data || [],
    liveClientNames,
  });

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
      const dcaGrid = dcaByName.get(key) || null;
      const pairs = [
        ["invoice", "Invoices", dcaGrid ? String(dcaGrid[1]?.[24] ?? "").trim() : s.inv_freq, s.last_inv_run],
        ["crm", "CRM", dcaGrid ? String(dcaGrid[2]?.[24] ?? "").trim() : s.crm_freq, s.last_crm_run],
        ["expense", "Expenses", dcaGrid ? String(dcaGrid[3]?.[24] ?? "").trim() : s.exp_freq, s.last_exp_run],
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
        const parsedFreq = parseScheduleIntervalMs_(freqVal);
        if (!parsedFreq) continue;
        const lastMs = parseTimestampMs_(lastIso);
        if (!lastMs) continue;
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
  if (lastWebhookMs > 0 && (now - lastWebhookMs) > 75 * 60 * 1000) {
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

  // 5. Hourly parity monitor freshness & run telemetry
  const parityState = sysMap.get("client_parity_monitor_state") || null;
  const parityTelemetry = sysMap.get(PARITY_TELEMETRY_KEY) || null;
  const lastParityCheckAt = parityState?.lastCheckedAt || null;
  const lastParityMs = parseTimestampMs_(lastParityCheckAt);
  const attemptMs = parseTimestampMs_(parityTelemetry?.lastAttemptStartedAt);
  const attemptAgeMins = attemptMs > 0 ? Math.max(0, Math.round((now - attemptMs) / 60000)) : null;
  const isOverdue = lastParityMs > 0 && (now - lastParityMs) > 180 * 60 * 1000;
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
  const integrityAgeMs = integrityTelemetry?.checkedAt ? now - parseTimestampMs_(integrityTelemetry.checkedAt) : Infinity;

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
  const liveBridgeErrors = [];
  let hasNonTransientBridgeError = false;
  for (const c of clientsRes?.data || []) {
    const key = String(c?.client_name || "").trim().toLowerCase();
    if (!key || !liveClientNames.has(key)) continue;
    const lastErr = String(c?.metadata?.sheet_bridge_state?.lastError || "").trim();
    if (lastErr) {
      liveBridgeErrors.push(`${c.client_name}: ${lastErr.slice(0, 120)}`);
      if (!isTransientBridgeNetworkError_(lastErr)) {
        hasNonTransientBridgeError = true;
      }
    }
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
      immediateEmail: hasCritDrift,
      needsEmail: hasStructuralDriftOrError,
      title: "Row-alignment drift or sync bridge lag detected",
      detail: parts.join(". "),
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
      title: `Wiped formulas or unhydrated derived views on ${wipedFormulaIssues.length} tab(s)`,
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
      !/^apptest$/i.test(String(d.clientName || "").trim()) &&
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
      title: `Phase 9 burn-in parity drift detected across ${affectedClients.length || burnInDrifts.length} client(s)`,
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
  if (burnInTelemetry && burnInCheckedMs > 0 && now - burnInCheckedMs > 30 * 3600 * 1000) {
    const hrsAgo = Math.round((now - burnInCheckedMs) / 3600000);
    issues.push({
      id: "phase9_burnin_monitor_stale",
      severity: "warning",
      immediateEmail: true,
      needsEmail: true,
      title: "Daily Phase 9 burn-in parity check is overdue",
      detail: `Last Phase 9 burn-in parity telemetry was recorded ${hrsAgo} hours ago (expected every 24 hours).`,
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

  const summary = {
    healthy: issues.length === 0,
    checkedAt: new Date(now).toISOString(),
    precomputedMinutesAgo,
    lastWebhookAt,
    lastParityCheckAt,
    integrityCheckedAt: integrityTelemetry?.checkedAt || null,
    integrityStale: !integrityTelemetry || integrityAgeMs > INTEGRITY_TELEMETRY_MAX_AGE_MS,
    phase9BurnInCheckedAt: burnInTelemetry?.checkedAt || null,
    globalControls,
    issues: issues.map(({ id, severity, title, detail, immediateEmail, needsEmail }) => ({
      id,
      severity,
      title,
      detail,
      immediateEmail: Boolean(immediateEmail),
      needsEmail: Boolean(needsEmail),
    })),
  };

  _healthSummaryCache = { value: summary, expiresAt: now + HEALTH_CACHE_TTL_MS };
  return summary;
}

function buildWatchdogEmailHtml_({ issues = [], resolvedIds = [], checkedAt = "", appUrl = "" }) {
  const isRecoveryOnly = issues.length === 0 && resolvedIds.length > 0;
  const issueCards = issues
    .map((iss) => {
      const isCrit = iss.severity === "critical";
      const badgeBg = isCrit ? "#fef2f2" : "#fffbeb";
      const badgeFg = isCrit ? "#991b1b" : "#92400e";
      const badgeBorder = isCrit ? "#fecaca" : "#fde68a";
      const badgeLabel = isCrit ? "Critical" : "Warning";
      return `
        <div style="background:#ffffff;border:1px solid #e5e7eb;border-left:4px solid ${isCrit ? "#dc2626" : "#d97706"};border-radius:8px;padding:14px 16px;margin-bottom:10px;">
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

  return `
    <div style="font-family:'Kumbh Sans',-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;max-width:640px;margin:0 auto;background:#f9fafb;padding:24px;border-radius:10px;color:#1f2937;">
      <div style="background:#1a1a2e;color:#ffffff;padding:18px 24px;border-radius:8px 8px 0 0;">
        <div style="font-size:16px;font-weight:700;">${isRecoveryOnly ? "Pulse system monitor: issues resolved" : "Pulse system monitor"}</div>
        <div style="font-size:12px;color:#94a3b8;">Automated pipeline health check · ${escapeHtml_(checkedAt)}</div>
      </div>
      <div style="background:#f3f4f6;padding:20px 24px;border:1px solid #e5e7eb;border-top:none;">
        <p style="font-size:14px;color:#374151;line-height:1.5;margin-top:0;">
          ${isRecoveryOnly
      ? "All previously flagged system health issues have now recovered."
      : `The automated system monitor detected ${issues.length} active pipeline ${issues.length === 1 ? "issue" : "issues"} requiring attention:`}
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

/**
 * Runs at the start of `/api/cron`: checks all watchdog health gates, deduplicates
 * incident notifications in `system_config`, and emails the admin on new/reminder
 * or resolved incidents.
 */
export async function checkAndNotifySystemHealth({
  recipientOverride = "",
  dryRunEmail = false,
  persistState = null,
  includeIntegrityCollection = false,
} = {}) {
  const sb = getSupabaseAdmin();
  if (sb && includeIntegrityCollection) {
    await collectAndPersistSystemIntegrityTelemetry({ sb }).catch((err) => {
      console.warn("[checkAndNotifySystemHealth] Integrity telemetry collection warning:", err?.message || err);
      return null;
    });
  }
  const summary = await getSystemHealthSummary({ bypassCache: true });
  const now = Date.now();
  const nowIso = summary.checkedAt || new Date(now).toISOString();
  const REMINDER_COOLDOWN_MS = 6 * 3600 * 1000;

  let prevState = { activeIncidents: {}, transientCounts: {} };
  if (sb) {
    try {
      const { data: cfgRow } = await sb
        .from("system_config")
        .select("value")
        .eq("key", WATCHDOG_STATE_KEY)
        .maybeSingle();
      if (cfgRow?.value && typeof cfgRow.value === "object") {
        prevState = {
          activeIncidents: { ...(cfgRow.value.activeIncidents || {}) },
          transientCounts: { ...(cfgRow.value.transientCounts || {}) },
        };
      }
    } catch (err) {
      console.warn("[checkAndNotifySystemHealth] Failed reading watchdog state:", err.message);
    }
  }

  const nextActiveIncidents = {};
  const nextTransientCounts = {};
  const issuesToNotify = [];
  const currentIssueIds = new Set(summary.issues.map((i) => i.id));

  for (const iss of summary.issues) {
    const count = (Number(prevState.transientCounts?.[iss.id]) || 0) + 1;
    nextTransientCounts[iss.id] = count;
    const prevInc = prevState.activeIncidents?.[iss.id] || null;
    const shouldNotifyByRule = iss.immediateEmail || iss.needsEmail || count >= 2;
    const lastNotifiedMs = parseTimestampMs_(prevInc?.lastNotifiedAt);
    const cooldownElapsed = !lastNotifiedMs || (now - lastNotifiedMs) >= REMINDER_COOLDOWN_MS;

    if (shouldNotifyByRule && cooldownElapsed) {
      issuesToNotify.push(iss);
      nextActiveIncidents[iss.id] = {
        id: iss.id,
        title: iss.title,
        severity: iss.severity,
        firstDetectedAt: prevInc?.firstDetectedAt || nowIso,
        lastNotifiedAt: nowIso,
      };
    } else if (prevInc) {
      nextActiveIncidents[iss.id] = {
        ...prevInc,
        title: iss.title,
        severity: iss.severity,
      };
    } else {
      nextActiveIncidents[iss.id] = {
        id: iss.id,
        title: iss.title,
        severity: iss.severity,
        firstDetectedAt: nowIso,
        lastNotifiedAt: null,
      };
    }
  }

  const resolvedIncidents = [];
  for (const [prevId, prevInc] of Object.entries(prevState.activeIncidents || {})) {
    if (!currentIssueIds.has(prevId) && prevInc?.lastNotifiedAt) {
      resolvedIncidents.push(prevInc.title || prevId);
    }
  }

  const shouldSendEmail = issuesToNotify.length > 0 || (summary.issues.length === 0 && resolvedIncidents.length > 0);
  let emailed = false;
  let emailSubject = "";
  let emailText = "";
  let emailHtml = "";

  if (shouldSendEmail) {
    const emailUser = process.env.PMA_EMAIL_USER || "pulse@pulsedashboard.co.uk";
    const emailPass = process.env.PMA_EMAIL_APP_PASSWORD;
    const appUrl = process.env.APP_BASE_URL || "https://app.pulsedashboard.co.uk";
    const recipient = recipientOverride || process.env.DAILY_ALERTS_RECIPIENT || "paul@gothrive.uk";

    if (issuesToNotify.length > 0) {
      emailSubject = `Pulse system monitor: ${issuesToNotify.length} pipeline ${issuesToNotify.length === 1 ? "issue" : "issues"} detected`;
    } else {
      emailSubject = "Pulse system monitor: all pipeline issues resolved";
    }

    emailHtml = buildWatchdogEmailHtml_({
      issues: issuesToNotify.length > 0 ? issuesToNotify : [],
      resolvedIds: resolvedIncidents,
      checkedAt: nowIso,
      appUrl,
    });
    emailText =
      (issuesToNotify.length > 0
        ? `Pulse system monitor detected ${issuesToNotify.length} issue(s) at ${nowIso}:\n\n` +
        issuesToNotify.map((i) => `- [${i.severity}] ${i.title}: ${i.detail}`).join("\n")
        : `Pulse system monitor: all previously notified issues resolved as of ${nowIso}.`) +
      (resolvedIncidents.length > 0 ? `\n\nResolved: ${resolvedIncidents.join(", ")}` : "") +
      `\n\nOpen Pulse Management Area: ${appUrl}/pma`;

    if (!dryRunEmail && emailPass) {
      const transporter = nodemailer.createTransport({
        host: "smtp.gmail.com",
        port: 465,
        secure: true,
        auth: { user: emailUser, pass: emailPass },
      });
      await transporter.sendMail({
        from: `"Pulse" <${emailUser}>`,
        to: recipient,
        subject: emailSubject,
        text: emailText,
        html: emailHtml,
      });
      emailed = true;
      console.log(`CRON Watchdog: Sent "${emailSubject}" to ${recipient}`);
      const sheets = await getSheetsClient().catch(() => null);
      const acId = getCanonicalAcSheetId();
      await logPmaActivity(sheets, {
        automationCommanderSheetId: acId,
        user: "Pulse System",
        action: "System Health Watchdog Alert",
        summary: emailSubject,
        details: {
          checkedAt: nowIso,
          issues: issuesToNotify.map((i) => ({ id: i.id, severity: i.severity, title: i.title, detail: i.detail })),
          resolved: resolvedIncidents,
        },
      }).catch(() => { });
    }
  }

  const shouldPersist = persistState !== null ? Boolean(persistState) : !dryRunEmail;
  if (sb && shouldPersist) {
    try {
      await sb.from("system_config").upsert({
        key: WATCHDOG_STATE_KEY,
        value: {
          lastCheckedAt: nowIso,
          healthy: summary.healthy,
          activeIncidents: nextActiveIncidents,
          transientCounts: nextTransientCounts,
        },
        description: "Deduplication and cooldown state for Pulse system health watchdog alerts",
        updated_by: "System (Cron)",
      });
    } catch (err) {
      console.warn("[checkAndNotifySystemHealth] Failed persisting watchdog state:", err.message);
    }
  }

  return {
    ...summary,
    notifiedIssuesCount: issuesToNotify.length,
    resolvedIncidents,
    emailed,
    emailSubject,
    emailText,
    emailHtml,
  };
}
