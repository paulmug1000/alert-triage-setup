/**
 * ============================================================================
 * DEMO CLIENT REFRESH & SCHEDULE ORCHESTRATION SERVICE
 * ============================================================================
 * Orchestrates automated & on-demand demo maintenance for allowlisted demo
 * clients (`APPTEST` and `Ayefour Design`):
 *   - 1st of month (02:30 UK + catch-up): Actual closing bank balance (Row 36)
 *   - 4th of month (02:30 UK + catch-up): Finalise previous month as Actual,
 *     backfill Row 300 transactions, refresh Confirmed/Pipeline/Salaries/Outgoings/
 *     Budgets/NBtoFind/Snapshots, recalc pure relational engine, sync APPTEST CRM
 *     Google Sheet, and push Google Sheet Bridge.
 *   - Never auto-rolls Financial Year: instead surfaces an actionable FY rollover
 *     warning when Current FY / Next FY nears or exceeds the 3-FY window.
 *   - 1-click Reset to clean demo state using saved Format v2 baseline snapshots.
 * ============================================================================
 */

import { getSupabaseAdmin, fetchAllPagedRows } from "../supabaseClient.js";
import { computeDualFyCalendars, loadTenantKeyInfo } from "../tenantKeyInfoService.js";
import { resolveSupabaseSheetContext, invalidateMasterEngineCache } from "../masterEngineService.js";
import {
  loadPureRelationalInputs,
  recalculateClientPureRelational,
  withClientReconcileRedisLock,
} from "../calcEngine/pureRelationalCalcEngine.js";
import { createClientSnapshot, restoreClientSnapshot, listClientSnapshots } from "../supabaseBackupService.js";
import { pushSupabaseClientToSheet } from "../clientSheetBridgeService.js";
import { invalidatePmaClientCache } from "../cacheService.js";
import { invalidateClientMatchingLearningCache } from "../matchingLearningService.js";
import { logPmaActivity } from "../pmaLogger.js";
import { escapeIlikeExact } from "../../utils/helpers.js";
import {
  DEMO_CLIENT_ALLOWLIST,
  DEFAULT_DEMO_CLIENT_PROFILES,
  isAllowedDemoClientName,
  getCanonicalDemoClientName,
  generateDemoClientDataset,
} from "./demoClientDataGenerator.js";
import {
  APPTEST_CRM_SHEET_ID,
  buildApptestCrmSheetRows,
  syncApptestDemoCrmSheet,
} from "./demoClientCrmSheetService.js";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/demoClients/demoClientRefreshService.js must never run in browser code.");
}

export const DEMO_CLIENTS_CONFIG_KEY = "demo_clients_manager_config";
export const DEMO_CLIENTS_STATE_KEY = "demo_clients_manager_state";
const PARITY_MONITOR_STATE_KEY = "client_parity_monitor_state";

export const DEFAULT_DEMO_CLIENTS_CONFIG = Object.freeze({
  enabled: true,
  closingBalanceDay: 1,
  rollforwardDay: 4,
  runHourUk: 2,
  runMinuteUk: 30,
  syncSheetBridgeOnRefresh: true,
  clients: {
    APPTEST: {
      enabled: true,
      syncExternalCrmSheet: true,
      useMakingUpCosFuture: false,
    },
    "Ayefour Design": {
      enabled: true,
      syncExternalCrmSheet: false,
      useMakingUpCosFuture: true,
    },
  },
  baselineSnapshotIds: {},
});

const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function getYmFromDate(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/London",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return `${map.year}-${map.month}`;
}

function addMonthsYm(ym, delta) {
  const [y, m] = String(ym || "").split("-").map(Number);
  if (!y || !m) return "";
  const dt = new Date(Date.UTC(y, m - 1 + delta, 1));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}`;
}

function clampInt(val, min, max, fallback) {
  const n = Math.trunc(Number(val));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

export function normalizeDemoClientsConfig(rawConfig) {
  const raw = rawConfig && typeof rawConfig === "object" && !Array.isArray(rawConfig) ? rawConfig : {};
  const clientsRaw = raw.clients && typeof raw.clients === "object" && !Array.isArray(raw.clients) ? raw.clients : {};
  const baselinesRaw =
    raw.baselineSnapshotIds && typeof raw.baselineSnapshotIds === "object" && !Array.isArray(raw.baselineSnapshotIds)
      ? raw.baselineSnapshotIds
      : {};

  const normalizedClients = {};
  for (const name of DEMO_CLIENT_ALLOWLIST) {
    const def = DEFAULT_DEMO_CLIENTS_CONFIG.clients[name];
    const src = clientsRaw[name] && typeof clientsRaw[name] === "object" ? clientsRaw[name] : {};
    normalizedClients[name] = {
      enabled: src.enabled !== undefined ? Boolean(src.enabled) : def.enabled,
      syncExternalCrmSheet:
        name === "APPTEST"
          ? src.syncExternalCrmSheet !== undefined
            ? Boolean(src.syncExternalCrmSheet)
            : def.syncExternalCrmSheet
          : false,
      useMakingUpCosFuture:
        name === "Ayefour Design"
          ? src.useMakingUpCosFuture !== undefined
            ? Boolean(src.useMakingUpCosFuture)
            : def.useMakingUpCosFuture
          : false,
    };
  }

  const normalizedBaselines = {};
  for (const name of DEMO_CLIENT_ALLOWLIST) {
    if (!PROTOTYPE_KEYS.has(name) && typeof baselinesRaw[name] === "string" && baselinesRaw[name].trim()) {
      normalizedBaselines[name] = baselinesRaw[name].trim();
    }
  }

  return {
    enabled: raw.enabled !== undefined ? Boolean(raw.enabled) : DEFAULT_DEMO_CLIENTS_CONFIG.enabled,
    closingBalanceDay: clampInt(raw.closingBalanceDay, 1, 15, DEFAULT_DEMO_CLIENTS_CONFIG.closingBalanceDay),
    rollforwardDay: clampInt(raw.rollforwardDay, 1, 20, DEFAULT_DEMO_CLIENTS_CONFIG.rollforwardDay),
    runHourUk: clampInt(raw.runHourUk, 0, 23, DEFAULT_DEMO_CLIENTS_CONFIG.runHourUk),
    runMinuteUk: clampInt(raw.runMinuteUk, 0, 59, DEFAULT_DEMO_CLIENTS_CONFIG.runMinuteUk),
    syncSheetBridgeOnRefresh:
      raw.syncSheetBridgeOnRefresh !== undefined
        ? Boolean(raw.syncSheetBridgeOnRefresh)
        : DEFAULT_DEMO_CLIENTS_CONFIG.syncSheetBridgeOnRefresh,
    clients: normalizedClients,
    baselineSnapshotIds: normalizedBaselines,
  };
}

/**
 * Evaluates whether the client's 3-FY window still supports Current FY & Next FY.
 * Never mutates FY automatically — returns warning metadata for the PMA Tools UI.
 */
export function evaluateFyRolloverWarning({ tenantKeyInfo = {}, nowDate = new Date() } = {}) {
  const currentYm = getYmFromDate(nowDate);
  const dual = computeDualFyCalendars(tenantKeyInfo || {}, { now: nowDate });
  const months = dual?.bridgeFyCalendar?.months || dual?.pulseFyCalendar?.months || [];
  const totalMonths = months.length;
  const windowStartYm = months[0]?.ym || "";
  const windowEndYm = months[totalMonths - 1]?.ym || "";

  let currentMonthIdx = months.findIndex((m) => m.ym === currentYm);
  const outOfWindowPast = currentMonthIdx === -1 && windowStartYm && currentYm < windowStartYm;
  const outOfWindowFuture = currentMonthIdx === -1 && windowEndYm && currentYm > windowEndYm;
  if (currentMonthIdx === -1) {
    currentMonthIdx = outOfWindowPast ? 0 : Math.max(0, totalMonths - 1);
  }

  const currentFy0 = Math.floor(currentMonthIdx / 12);
  const nextFy0 = currentFy0 + 1;
  const fyCount = Math.max(1, Math.floor(totalMonths / 12));
  const nextFyMissing = nextFy0 >= fyCount;
  const monthsLeftInCurrentFy = (currentFy0 + 1) * 12 - 1 - currentMonthIdx;
  const fyEndM = months[currentFy0 * 12 + 11];
  const nextFyEndM = months[nextFy0 * 12 + 11];
  const currentFyLabel = fyEndM ? `FY${String(fyEndM.year).slice(-2)}` : "";
  const nextFyLabel = nextFyEndM ? `FY${String(nextFyEndM.year).slice(-2)}` : "";

  let status = "ok";
  let requiresManualRollover = false;
  let message = `3-FY window (${windowStartYm} to ${windowEndYm}) comfortably covers ${currentFyLabel} and ${nextFyLabel || "Next FY"}.`;

  if (outOfWindowFuture || nextFyMissing) {
    status = "action_required";
    requiresManualRollover = true;
    message = `Manual financial year rollover required in PMA Settings: current month (${currentYm}) falls in the final FY of the workbook, so Next FY is outside the active 3-FY window (${windowStartYm} to ${windowEndYm}). Automatic FY changes are disabled by policy.`;
  } else if (monthsLeftInCurrentFy <= 2 && nextFy0 >= fyCount - 1) {
    status = "warning_approaching";
    requiresManualRollover = true;
    message = `Approaching financial year end (${currentFyLabel} ends in ${monthsLeftInCurrentFy + 1} month(s)): plan a manual financial year rollover in PMA Settings before rolling into the next financial year.`;
  }

  return {
    status,
    requiresManualRollover,
    message,
    currentYm,
    windowStartYm,
    windowEndYm,
    currentFy0,
    nextFy0: Math.min(fyCount - 1, nextFy0),
    currentFyLabel,
    nextFyLabel,
    monthsLeftInCurrentFy,
  };
}

function getCurrentLondonParts(nowDate = new Date()) {
  const p = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/London",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(nowDate);
  const m = Object.fromEntries(p.map((x) => [x.type, x.value]));
  return {
    year: Number(m.year),
    month: Number(m.month),
    day: Number(m.day),
    hour: Number(m.hour) === 24 ? 0 : Number(m.hour),
    minute: Number(m.minute),
  };
}

function formatLondonDateYmd(lp = {}) {
  const y = Number(lp.year) || new Date().getUTCFullYear();
  const m = Number(lp.month) || new Date().getUTCMonth() + 1;
  const d = Number(lp.day) || new Date().getUTCDate();
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

/**
 * Evaluates whether the 1st-of-month closing balance task and/or 4th-of-month
 * monthly roll-forward task are due now in Europe/London UK time (with automatic
 * catch-up on later days of the same month). Tracks completion per client when
 * `state.clients` is present while keeping legacy top-level state compatibility.
 */
export function evaluateDemoRefreshDue({ config = undefined, state = undefined, londonParts = undefined, force = false, clientName = null } = {}) {
  const cfg = normalizeDemoClientsConfig(config);
  const st = state && typeof state === "object" ? state : {};
  const lp = londonParts || {};
  const year = Number(lp.year) || new Date().getUTCFullYear();
  const month = Number(lp.month) || new Date().getUTCMonth() + 1;
  const day = Number(lp.day) || new Date().getUTCDate();
  const hour = Number(lp.hour) || 0;
  const minute = Number(lp.minute) || 0;
  const currentYm = `${year}-${String(month).padStart(2, "0")}`;
  const currentDateUk = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;

  if (!cfg.enabled && !force) {
    return {
      closingBalanceDue: false,
      rollforwardDue: false,
      anyDue: false,
      dueClosingBalanceClients: [],
      dueRollforwardClients: [],
      currentYm,
      reason: "disabled",
    };
  }

  const pastScheduledMinuteToday =
    hour > cfg.runHourUk || (hour === cfg.runHourUk && minute >= cfg.runMinuteUk);

  const closingWindowReached =
    day > cfg.closingBalanceDay || (day === cfg.closingBalanceDay && pastScheduledMinuteToday);
  const rollforwardWindowReached =
    day > cfg.rollforwardDay || (day === cfg.rollforwardDay && pastScheduledMinuteToday);

  const targetClients = clientName
    ? [getCanonicalDemoClientName(clientName)].filter(Boolean)
    : DEMO_CLIENT_ALLOWLIST.filter((name) => cfg.clients[name]?.enabled);

  if (force && targetClients.length === 0) {
    return {
      closingBalanceDue: true,
      rollforwardDue: true,
      anyDue: true,
      dueClosingBalanceClients: [],
      dueRollforwardClients: [],
      currentYm,
      reason: "forced",
    };
  }

  const hasPerClientState = Boolean(st.clients && typeof st.clients === "object" && !Array.isArray(st.clients));
  const dueClosingBalanceClients = [];
  const dueRollforwardClients = [];

  for (const name of targetClients) {
    if (force) {
      dueClosingBalanceClients.push(name);
      dueRollforwardClients.push(name);
      continue;
    }

    const cs =
      hasPerClientState && !PROTOTYPE_KEYS.has(name)
        ? (st.clients[name] && typeof st.clients[name] === "object" ? st.clients[name] : {})
        : st;
    const lastClosingYm = String(cs.lastClosingBalanceYm || "").trim();
    const lastRollforwardYm = String(cs.lastRollforwardYm || "").trim();

    const onDailyFailCooldown = (actionName) =>
      cs.lastAttemptOk === false &&
      String(cs.lastAttemptAction || "") === actionName &&
      String(cs.lastAttemptPeriodYm || "") === currentYm &&
      String(cs.lastAttemptDateUk || "") === currentDateUk;

    if (rollforwardWindowReached && lastRollforwardYm !== currentYm) {
      if (!onDailyFailCooldown("monthly_rollforward")) {
        dueRollforwardClients.push(name);
      }
    } else if (
      closingWindowReached &&
      lastClosingYm !== currentYm &&
      lastRollforwardYm !== currentYm &&
      !onDailyFailCooldown("closing_balance_update")
    ) {
      dueClosingBalanceClients.push(name);
    }
  }

  const rollforwardDue = dueRollforwardClients.length > 0;
  const closingBalanceDue = dueClosingBalanceClients.length > 0;

  return {
    closingBalanceDue,
    rollforwardDue,
    anyDue: closingBalanceDue || rollforwardDue,
    dueClosingBalanceClients,
    dueRollforwardClients,
    currentYm,
    reason: force
      ? "forced"
      : rollforwardDue
        ? day === cfg.rollforwardDay
          ? "scheduled_4th_uk"
          : "catchup_rollforward"
        : closingBalanceDue
          ? day === cfg.closingBalanceDay
            ? "scheduled_1st_uk"
            : "catchup_closing_balance"
          : "up_to_date",
  };
}

async function readSystemConfigJson(supabase, key, fallback = null) {
  const { data, error } = await supabase
    .from("system_config")
    .select("key, value, updated_by, updated_at")
    .eq("key", key)
    .maybeSingle();
  if (error) {
    throw new Error(`Failed loading system_config "${key}": ${error.message}`);
  }
  return data ? { value: data.value, updatedBy: data.updated_by, updatedAt: data.updated_at } : { value: fallback };
}

async function writeSystemConfigJson(supabase, key, value, description, updatedBy = "Admin") {
  const { error } = await supabase.from("system_config").upsert(
    {
      key,
      value,
      description,
      updated_by: updatedBy,
    },
    { onConflict: "key" }
  );
  if (error) {
    throw new Error(`Failed saving system_config "${key}": ${error.message}`);
  }
}

async function fetchAllPaginated(supabase, tableName, selectCols, clientId, orderCol = "id") {
  const rows = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabase
      .from(tableName)
      .select(selectCols)
      .eq("client_id", clientId)
      .order(orderCol, { ascending: true })
      .range(from, from + 999);
    if (error) throw new Error(`Read failed on ${tableName}: ${error.message}`);
    if (!Array.isArray(data) || data.length === 0) break;
    rows.push(...data);
    if (data.length < 1000) break;
  }
  return rows;
}

async function deleteClientScopedRows(supabase, tableName, clientId) {
  const { error } = await supabase.from(tableName).delete().eq("client_id", clientId);
  if (error) throw new Error(`Failed clearing ${tableName}: ${error.message}`);
}

function groupCleanRowsByKeySignature(rows) {
  const groups = new Map();
  for (const row of rows || []) {
    if (!row || typeof row !== "object") continue;
    const clean = { ...row };
    delete clean.created_at;
    delete clean.updated_at;
    const sig = Object.keys(clean).sort().join("\0");
    if (!groups.has(sig)) groups.set(sig, []);
    groups.get(sig).push(clean);
  }
  return [...groups.values()];
}

async function insertInChunks(supabase, tableName, rows, chunkSize = 250) {
  if (!Array.isArray(rows) || rows.length === 0) return;
  for (const group of groupCleanRowsByKeySignature(rows)) {
    for (let i = 0; i < group.length; i += chunkSize) {
      const batch = group.slice(i, i + chunkSize);
      const { error } = await supabase.from(tableName).insert(batch);
      if (error) {
        throw new Error(`Failed inserting batch into ${tableName}: ${error.message}`);
      }
    }
  }
}

async function upsertInChunks(supabase, tableName, rows, onConflict, chunkSize = 250) {
  if (!Array.isArray(rows) || rows.length === 0) return;
  for (const group of groupCleanRowsByKeySignature(rows)) {
    for (let i = 0; i < group.length; i += chunkSize) {
      const batch = group.slice(i, i + chunkSize);
      const { error } = await supabase.from(tableName).upsert(batch, { onConflict });
      if (error) {
        throw new Error(`Failed upserting batch into ${tableName}: ${error.message}`);
      }
    }
  }
}

async function recordDemoRunHistory(supabase, prevState, entry, extraStateFields = {}) {
  const base = prevState && typeof prevState === "object" && !Array.isArray(prevState) ? prevState : {};
  const existingHistory = Array.isArray(base.history) ? base.history : [];
  const nextHistory = [entry, ...existingHistory].slice(0, 30);
  const nextState = {
    ...base,
    ...extraStateFields,
    history: nextHistory,
    updatedAt: new Date().toISOString(),
  };
  await writeSystemConfigJson(
    supabase,
    DEMO_CLIENTS_STATE_KEY,
    nextState,
    "Tracks Demo Clients automated 1st/4th monthly maintenance schedule and run history",
    entry.actor || "Admin"
  );
  return nextState;
}

function buildPerClientStatePatch(
  prevState,
  config,
  canonicalName,
  patchFields,
  { markRollforwardYm = "", markClosingBalanceYm = "", nowIso = new Date().toISOString() } = {}
) {
  const base = prevState && typeof prevState === "object" && !Array.isArray(prevState) ? prevState : {};
  const rawClients =
    base.clients && typeof base.clients === "object" && !Array.isArray(base.clients) ? base.clients : {};
  const nextClients = {};
  for (const name of DEMO_CLIENT_ALLOWLIST) {
    if (PROTOTYPE_KEYS.has(name)) continue;
    const prevEntry = rawClients[name] && typeof rawClients[name] === "object" ? rawClients[name] : {};
    nextClients[name] = { ...prevEntry };
  }
  if (canonicalName && !PROTOTYPE_KEYS.has(canonicalName)) {
    nextClients[canonicalName] = {
      ...(nextClients[canonicalName] || {}),
      ...(patchFields || {}),
    };
  }

  const cfg = normalizeDemoClientsConfig(config);
  const enabledClients = DEMO_CLIENT_ALLOWLIST.filter((n) => cfg.clients[n]?.enabled);
  const extra = { clients: nextClients };

  if (markRollforwardYm && enabledClients.length > 0) {
    const allRolled = enabledClients.every(
      (n) => String(nextClients[n]?.lastRollforwardYm || "").trim() === markRollforwardYm
    );
    if (allRolled) {
      extra.lastRollforwardYm = markRollforwardYm;
      extra.lastRollforwardAt = nowIso;
    }
  }

  if (markClosingBalanceYm && enabledClients.length > 0) {
    const allClosed = enabledClients.every((n) => {
      const lc = String(nextClients[n]?.lastClosingBalanceYm || "").trim();
      const lr = String(nextClients[n]?.lastRollforwardYm || "").trim();
      return lc === markClosingBalanceYm || lr === markClosingBalanceYm;
    });
    if (allClosed) {
      extra.lastClosingBalanceYm = markClosingBalanceYm;
      extra.lastClosingBalanceAt = nowIso;
    }
  }

  return extra;
}

async function clearParityMonitorBaselineForClient(supabase, canonicalName, actor = "Admin") {
  if (!supabase || !canonicalName || PROTOTYPE_KEYS.has(canonicalName)) return false;
  try {
    const res = await readSystemConfigJson(supabase, PARITY_MONITOR_STATE_KEY, null);
    const cur = res?.value;
    if (!cur || typeof cur !== "object" || Array.isArray(cur)) return false;
    const hasBase =
      cur.baselines &&
      typeof cur.baselines === "object" &&
      Object.prototype.hasOwnProperty.call(cur.baselines, canonicalName);
    const hasPending =
      cur.pendingMismatches &&
      typeof cur.pendingMismatches === "object" &&
      Object.prototype.hasOwnProperty.call(cur.pendingMismatches, canonicalName);
    if (!hasBase && !hasPending) return false;

    const nextBaselines = cur.baselines && typeof cur.baselines === "object" ? { ...cur.baselines } : {};
    const nextPending =
      cur.pendingMismatches && typeof cur.pendingMismatches === "object" ? { ...cur.pendingMismatches } : {};
    delete nextBaselines[canonicalName];
    delete nextPending[canonicalName];

    await writeSystemConfigJson(
      supabase,
      PARITY_MONITOR_STATE_KEY,
      { ...cur, baselines: nextBaselines, pendingMismatches: nextPending },
      "Cached client parity monitor status and baseline anomaly counts",
      actor
    );
    return true;
  } catch (err) {
    console.warn(`[demoClientRefresh] Failed clearing parity baseline for ${canonicalName}: ${err?.message || err}`);
    return false;
  }
}

function extract36FromStmtRow(row, fyCalendar, windowOffsetMonths = 0) {
  const total = fyCalendar?.months?.length || 36;
  const out = new Array(total).fill(0);
  if (!row) return out;
  const byIdx =
    row.fy_months_by_index && typeof row.fy_months_by_index === "object" && !Array.isArray(row.fy_months_by_index)
      ? row.fy_months_by_index
      : null;
  if (byIdx) {
    for (let fy = 0; fy < Math.ceil(total / 12); fy++) {
      const arr = Array.isArray(byIdx[String(fy)]) ? byIdx[String(fy)] : null;
      if (arr) {
        for (let i = 0; i < 12; i++) {
          const m = fy * 12 + i;
          if (m < total) out[m] = Number(arr[i]) || 0;
        }
      }
    }
    return out;
  }
  const bands = [row.fy1_months, row.fy2_months, row.fy3_months];
  const baseFy = Math.floor((Number(windowOffsetMonths) || 0) / 12);
  for (let b = 0; b < 3; b++) {
    const arr = Array.isArray(bands[b]) ? bands[b] : [];
    for (let i = 0; i < 12; i++) {
      const m = (baseFy + b) * 12 + i;
      if (m < total) out[m] = Number(arr[i]) || 0;
    }
  }
  return out;
}

function extract36FromCashRow(row, fyCalendar) {
  const total = fyCalendar?.months?.length || 36;
  const out = new Array(total).fill(0);
  if (!row) return out;
  const byIdx =
    row.fy_months_by_index && typeof row.fy_months_by_index === "object" && !Array.isArray(row.fy_months_by_index)
      ? row.fy_months_by_index
      : null;
  if (byIdx) {
    for (let fy = 0; fy < Math.ceil(total / 12); fy++) {
      const arr = Array.isArray(byIdx[String(fy)]) ? byIdx[String(fy)] : null;
      if (arr) {
        for (let i = 0; i < 12; i++) {
          const m = fy * 12 + i;
          if (m < total) out[m] = Number(arr[i]) || 0;
        }
      }
    }
    return out;
  }
  const mv = Array.isArray(row.monthly_values) ? row.monthly_values : [];
  for (let i = 0; i < Math.min(total, mv.length); i++) {
    out[i] = Number(mv[i]) || 0;
  }
  return out;
}

/**
 * Updates Performance Row 2 (`Actual` / `Forecast` flags) and clears stale
 * DAG vector cache so `recalculateClientPureRelational` recalculates with exact flags.
 */
async function syncPerformanceRow2AndDagActualFlags(supabase, { ctx, fyCalendar, windowOffsetMonths, actualMonthFlags }) {
  const fy1 = actualMonthFlags.slice(windowOffsetMonths, windowOffsetMonths + 12);
  const fy2 = actualMonthFlags.slice(windowOffsetMonths + 12, windowOffsetMonths + 24);
  const fy3 = actualMonthFlags.slice(windowOffsetMonths + 24, windowOffsetMonths + 36);
  const fyMonthsByIdx = {};
  const numFys = Math.max(1, Math.ceil(actualMonthFlags.length / 12));
  for (let fy = 0; fy < numFys; fy++) {
    fyMonthsByIdx[String(fy)] = actualMonthFlags.slice(fy * 12, (fy + 1) * 12);
  }

  const { data: existingRow2, error: readErr } = await supabase
    .from("pulse_financial_statements")
    .select("id, section, line_label")
    .eq("client_id", ctx.clientId)
    .eq("statement_type", "performance")
    .eq("row_index", 2)
    .maybeSingle();
  if (readErr) throw new Error(`Failed reading Performance row 2: ${readErr.message}`);

  const row2Payload = {
    client_id: ctx.clientId,
    client_name: ctx.clientName,
    statement_type: "performance",
    row_index: 2,
    section: existingRow2?.section || "header",
    line_label: existingRow2?.line_label || "Period Type",
    fy1_months: fy1,
    fy2_months: fy2,
    fy3_months: fy3,
    fy_months_by_index: fyMonthsByIdx,
  };
  const { error: upsertErr } = await supabase
    .from("pulse_financial_statements")
    .upsert([row2Payload], { onConflict: "client_id,statement_type,row_index" });
  if (upsertErr) throw new Error(`Failed updating Performance row 2: ${upsertErr.message}`);

  // Update pulse_calc_dag_states actualMonths and reset cached domain_vectors so recalc runs cold
  const actualMonthsMap = {};
  (fyCalendar?.months || []).forEach((m, idx) => {
    if (m?.ym) actualMonthsMap[m.ym] = actualMonthFlags[idx] === "Actual" ? "Actual" : "Forecast";
  });
  const { data: existingDag, error: dagReadErr } = await supabase
    .from("pulse_calc_dag_states")
    .select("id, statement_inputs")
    .eq("client_id", ctx.clientId)
    .eq("scenario_id", "base")
    .maybeSingle();
  if (dagReadErr) throw new Error(`Failed reading pulse_calc_dag_states: ${dagReadErr.message}`);

  if (existingDag) {
    const prevInputs =
      existingDag.statement_inputs && typeof existingDag.statement_inputs === "object"
        ? existingDag.statement_inputs
        : {};
    const { error: dagUpdErr } = await supabase
      .from("pulse_calc_dag_states")
      .update({
        statement_inputs: { ...prevInputs, actualMonths: actualMonthsMap },
        domain_vectors: {},
      })
      .eq("client_id", ctx.clientId)
      .eq("id", existingDag.id);
    if (dagUpdErr) throw new Error(`Failed resetting pulse_calc_dag_states: ${dagUpdErr.message}`);
  }
}

/**
 * Returns read-only overview for APPTEST and Ayefour Design in PMA Tools -> Demo clients.
 */
export async function getDemoClientsOverview({ supabase = null, nowDate = new Date() } = {}) {
  const sb = supabase || getSupabaseAdmin();
  if (!sb) throw new Error("Supabase admin client is unavailable.");

  const [cfgRes, stateRes, snapshotsRes] = await Promise.all([
    readSystemConfigJson(sb, DEMO_CLIENTS_CONFIG_KEY, DEFAULT_DEMO_CLIENTS_CONFIG),
    readSystemConfigJson(sb, DEMO_CLIENTS_STATE_KEY, {}),
    listClientSnapshots().catch(() => ({ snapshots: [] })),
  ]);
  const snapshotsList = Array.isArray(snapshotsRes)
    ? snapshotsRes
    : Array.isArray(snapshotsRes?.snapshots)
      ? snapshotsRes.snapshots
      : [];
  const config = normalizeDemoClientsConfig(cfgRes.value);
  const state = stateRes.value && typeof stateRes.value === "object" ? stateRes.value : {};

  const nowLondonParts = getCurrentLondonParts(nowDate);
  const scheduleStatus = evaluateDemoRefreshDue({ config, state, londonParts: nowLondonParts });

  const clients = [];
  for (const name of DEMO_CLIENT_ALLOWLIST) {
    const { data: clientRow, error: clErr } = await sb
      .from("clients")
      .select("id, client_name, status, metadata")
      .ilike("client_name", escapeIlikeExact(name))
      .maybeSingle();
    if (clErr) throw new Error(`Failed loading demo client "${name}": ${clErr.message}`);
    if (!clientRow) {
      clients.push({
        clientName: name,
        found: false,
        config: config.clients[name],
      });
      continue;
    }

    const clientId = clientRow.id;
    const [keyInfo, perfRowsRes, cashRowsRes, outgRowsRes, nbRes, adjRes, snapsRes, txCountRes, jobRows] =
      await Promise.all([
        loadTenantKeyInfo(clientId, { bypassCache: true, supabase: sb }),
        sb
          .from("pulse_financial_statements")
          .select("row_index, fy1_months, fy1_total, fy2_months, fy2_total, fy3_months, fy3_total, fy_months_by_index")
          .eq("client_id", clientId)
          .eq("statement_type", "performance")
          .in("row_index", [2, 6, 26, 35, 47]),
        sb
          .from("pulse_cashflow_lines")
          .select("row_index, monthly_values, fy_months_by_index")
          .eq("client_id", clientId)
          .in("row_index", [34, 76]),
        fetchAllPagedRows((from, to) =>
          sb
            .from("pulse_outgoing_items")
            .select("id, section, sheet_row_num, monthly_ym_amounts")
            .eq("client_id", clientId)
            .in("section", ["making_up_cos", "expense"])
            .order("id", { ascending: true })
            .range(from, to)
        ),
        sb
          .from("pulse_nb_to_find")
          .select("id, use_targets, use_budget_for_targets")
          .eq("client_id", clientId)
          .limit(1)
          .maybeSingle(),
        sb
          .from("pulse_cash_adjustments")
          .select("period_ym, numeric_value")
          .eq("client_id", clientId)
          .eq("sheet_row_num", 36),
        sb
          .from("pulse_pipeline_snapshots")
          .select("id, week_start_date, deal_count, unweighted_revenue")
          .eq("client_id", clientId)
          .order("week_start_date", { ascending: false })
          .limit(20),
        sb
          .from("pulse_outgoing_period_transactions")
          .select("period_ym", { count: "exact", head: true })
          .eq("client_id", clientId),
        fetchAllPaginated(sb, "pulse_jobs", "id, tab_type, copied_to_confirmed, lead_source, date_confirmed, revenue, likelihood_pct, start_date", clientId),
      ]);

    const dual = computeDualFyCalendars(keyInfo || {}, { now: nowDate });
    const fyCalendar = dual.pulseFyCalendar;
    const windowOffsetMonths = (Number(dual.bridgeOffsetYears) || 0) * 12;
    const months = fyCalendar?.months || [];
    const fyRollover = evaluateFyRolloverWarning({ tenantKeyInfo: keyInfo || {}, nowDate });
    const currentFy0 = fyRollover.currentFy0;
    const nextFy0 = fyRollover.nextFy0;
    const currentMonthIdx = months.findIndex((m) => m.ym === fyRollover.currentYm);

    const perfMap = new Map((perfRowsRes.data || []).map((r) => [Number(r.row_index), r]));
    const cashMap = new Map((cashRowsRes.data || []).map((r) => [Number(r.row_index), r]));
    const revArr = extract36FromStmtRow(perfMap.get(26), fyCalendar, windowOffsetMonths);
    const gpArr = extract36FromStmtRow(perfMap.get(35), fyCalendar, windowOffsetMonths);
    const opArr = extract36FromStmtRow(perfMap.get(47), fyCalendar, windowOffsetMonths);
    const flagRow = perfMap.get(2);
    const flagsArr = (() => {
      const len = months.length || 36;
      const out = new Array(len).fill("Forecast");
      const byIdx = flagRow?.fy_months_by_index;
      if (byIdx && typeof byIdx === "object" && !Array.isArray(byIdx)) {
        for (let fy = 0; fy < Math.ceil(len / 12); fy++) {
          const arr = Array.isArray(byIdx[String(fy)]) ? byIdx[String(fy)] : [];
          for (let i = 0; i < 12; i++) {
            if (fy * 12 + i < len && arr[i]) out[fy * 12 + i] = String(arr[i]);
          }
        }
        return out;
      }
      const bands = [flagRow?.fy1_months, flagRow?.fy2_months, flagRow?.fy3_months];
      const baseFy = Math.floor(windowOffsetMonths / 12);
      for (let b = 0; b < 3; b++) {
        const arr = Array.isArray(bands[b]) ? bands[b] : [];
        for (let i = 0; i < 12; i++) {
          if ((baseFy + b) * 12 + i < len && arr[i]) out[(baseFy + b) * 12 + i] = String(arr[i]);
        }
      }
      return out;
    })();

    const cashExclArr = extract36FromCashRow(cashMap.get(34), fyCalendar);
    const cashInclArr = extract36FromCashRow(cashMap.get(76), fyCalendar);

    const sumSlice = (arr, fy0) =>
      round2(arr.slice(fy0 * 12, fy0 * 12 + 12).reduce((a, b) => a + (Number(b) || 0), 0));
    const curRev = sumSlice(revArr, currentFy0);
    const curGp = sumSlice(gpArr, currentFy0);
    const curOp = sumSlice(opArr, currentFy0);
    const nextRev = sumSlice(revArr, nextFy0);
    const nextGp = sumSlice(gpArr, nextFy0);
    const nextOp = sumSlice(opArr, nextFy0);

    const confirmedJobs = jobRows.filter((j) => String(j.tab_type || "").toLowerCase() === "confirmed");
    const openPipelineJobs = jobRows.filter(
      (j) =>
        String(j.tab_type || "").toLowerCase() === "pipeline" &&
        String(j.copied_to_confirmed || "").trim().toLowerCase() !== "yes"
    );
    const weightedPipeline = round2(
      openPipelineJobs.reduce((acc, j) => acc + (Number(j.revenue) || 0) * (Number(j.likelihood_pct) || 0), 0)
    );
    const jobsMissingBookingsMeta = [...confirmedJobs, ...openPipelineJobs].filter(
      (j) => !String(j.lead_source || "").trim() || !String(j.date_confirmed || "").trim()
    ).length;

    let actualThroughYm = "";
    for (let i = 0; i < months.length; i++) {
      if (String(flagsArr[i] || "").toLowerCase() === "actual" && months[i]?.ym > actualThroughYm) {
        actualThroughYm = months[i].ym;
      }
    }

    const r36Map = new Map(
      (adjRes.data || [])
        .filter((a) => /^\d{4}-\d{2}$/.test(String(a.period_ym || "")))
        .map((a) => [a.period_ym, Number(a.numeric_value)])
    );
    const prevYm = addMonthsYm(fyRollover.currentYm, -1);
    const prevClosingBankBalance = r36Map.has(prevYm) ? r36Map.get(prevYm) : null;

    const r112Row = (outgRowsRes.data || []).find((o) => Number(o.sheet_row_num) === 112);
    const baselineId = config.baselineSnapshotIds?.[name] || "";
    const clientSnaps = (snapshotsList || []).filter(
      (s) => String(s.clientName || "").trim().toLowerCase() === name.toLowerCase()
    );
    const baselineSnap = baselineId ? clientSnaps.find((s) => s.id === baselineId) || null : null;

    const mStartChart = currentFy0 * 12;
    const mEndChart = Math.min(months.length, (nextFy0 + 1) * 12);
    const cashStartIdx = currentMonthIdx >= 0 ? currentMonthIdx : currentFy0 * 12;

    clients.push({
      clientId,
      clientName: name,
      found: true,
      modeSummary: {
        revenueMode: keyInfo?.revenue_or_income_mode || "Revenue",
        directCostsMode: keyInfo?.direct_costs_mode || "Contractors",
        cashflowContractorsMethod: keyInfo?.cashflow_contractors_method || "Notes metadata",
        sheetBridgeMode: String(clientRow.metadata?.sheet_bridge_mode || "off"),
        crmTool: keyInfo?.crm_tool || "None",
        externalCrmConfigured: name === "APPTEST" && String(keyInfo?.crm_tool || "").toLowerCase().includes("google"),
        makingUpCosPct: Number(keyInfo?.making_up_cos_pct) || 0,
        makingUpCosActiveInFuture: name === "Ayefour Design" && Boolean(config.clients[name]?.useMakingUpCosFuture),
        row112PastZeroCount: Object.keys(r112Row?.monthly_ym_amounts || {}).length,
      },
      config: config.clients[name],
      fyRollover,
      kpis: {
        actualThroughYm,
        prevYm,
        prevClosingBankBalance,
        currentFyLabel: fyRollover.currentFyLabel,
        nextFyLabel: fyRollover.nextFyLabel,
        currentFy: { revenueOrIncome: curRev, grossProfit: curGp, operatingProfit: curOp },
        nextFy: { revenueOrIncome: nextRev, grossProfit: nextGp, operatingProfit: nextOp },
        confirmedCount: confirmedJobs.length,
        openPipelineCount: openPipelineJobs.length,
        openPipelineWeightedGbp: weightedPipeline,
        jobsMissingBookingsMeta,
        expenseTransactionCount: txCountRes.count || 0,
        pipelineSnapshotWeeks: (snapsRes.data || []).length,
        nbTargetsLinked:
          String(nbRes.data?.use_targets || "").toLowerCase() === "yes" &&
          String(nbRes.data?.use_budget_for_targets || "").toLowerCase() === "yes",
        cashStartBalance: cashExclArr[cashStartIdx] ?? null,
        cashEndExcl: mEndChart > 0 ? (cashExclArr[mEndChart - 1] ?? null) : null,
        cashEndIncl: mEndChart > 0 ? (cashInclArr[mEndChart - 1] ?? null) : null,
      },
      charts: {
        pnlLabels: months.slice(mStartChart, mEndChart).map((m) => m.ym),
        revenueSeries: revArr.slice(mStartChart, mEndChart).map(round2),
        gpSeries: gpArr.slice(mStartChart, mEndChart).map(round2),
        opSeries: opArr.slice(mStartChart, mEndChart).map(round2),
        cashLabels: months.slice(cashStartIdx, mEndChart).map((m) => m.ym),
        cashExclSeries: cashExclArr.slice(cashStartIdx, mEndChart).map(round2),
        cashInclSeries: cashInclArr.slice(cashStartIdx, mEndChart).map(round2),
      },
      baseline: baselineSnap
        ? {
            snapshotId: baselineSnap.id,
            createdAt: baselineSnap.createdAt,
            label: baselineSnap.label || "Clean demo baseline",
          }
        : baselineId
          ? { snapshotId: baselineId, createdAt: "", label: "Saved baseline" }
          : null,
    });
  }

  return {
    config,
    state: {
      lastClosingBalanceYm: state.lastClosingBalanceYm || "",
      lastClosingBalanceAt: state.lastClosingBalanceAt || "",
      lastRollforwardYm: state.lastRollforwardYm || "",
      lastRollforwardAt: state.lastRollforwardAt || "",
      lastScheduledSource: state.lastScheduledSource || "",
      clients: state.clients && typeof state.clients === "object" ? state.clients : {},
      history: Array.isArray(state.history) ? state.history.slice(0, 20) : [],
    },
    scheduleStatus,
    clients,
  };
}

/**
 * Persists validated schedule/per-client configuration in `system_config`.
 */
export async function saveDemoClientsConfig({
  supabase = null,
  patch = /** @type {Record<string, any>} */ ({}),
  updatedBy = "Admin",
} = {}) {
  const sb = supabase || getSupabaseAdmin();
  if (!sb) throw new Error("Supabase admin client is unavailable.");
  const { value: existingRaw } = await readSystemConfigJson(sb, DEMO_CLIENTS_CONFIG_KEY, DEFAULT_DEMO_CLIENTS_CONFIG);
  const current = normalizeDemoClientsConfig(existingRaw);
  const merged = normalizeDemoClientsConfig({
    ...current,
    ...(patch && typeof patch === "object" ? patch : {}),
    clients: {
      ...current.clients,
      ...(patch?.clients && typeof patch.clients === "object" ? patch.clients : {}),
    },
    baselineSnapshotIds: current.baselineSnapshotIds,
  });
  await writeSystemConfigJson(
    sb,
    DEMO_CLIENTS_CONFIG_KEY,
    merged,
    "Configuration for Demo Clients automated monthly maintenance (APPTEST & Ayefour Design)",
    updatedBy
  );
  return merged;
}

/**
 * 1st-of-month task: Records previous month's actual closing bank balance
 * in `pulse_cash_adjustments` (Row 36) without touching future Forecast months.
 */
export async function runDemoClientClosingBalanceUpdate({
  supabase = null,
  clientName = undefined,
  dryRun = true,
  syncSheetBridge = true,
  actor = "Admin",
  nowDate = new Date(),
} = {}) {
  if (!isAllowedDemoClientName(clientName)) {
    throw new Error(`Client "${clientName}" is not an allowlisted demo client.`);
  }
  const canonicalName = getCanonicalDemoClientName(clientName);
  const sb = supabase || getSupabaseAdmin();
  if (!sb) throw new Error("Supabase admin client is unavailable.");

  const ctx = await resolveSupabaseSheetContext({ clientName: canonicalName });
  if (!ctx?.clientId) throw new Error(`Demo client "${canonicalName}" could not be resolved.`);

  return await withClientReconcileRedisLock(ctx.clientId, "demo_refresh", async () => {
  const inputs = await loadPureRelationalInputs(sb, ctx.clientId);
  const dual = computeDualFyCalendars(inputs.tenantKeyInfo || {}, { now: nowDate });
  const fyCalendar = dual.pulseFyCalendar;
  const windowOffsetMonths = (Number(dual.bridgeOffsetYears) || 0) * 12;
  const currentYm = getYmFromDate(nowDate);
  const prevYm = addMonthsYm(currentYm, -1);
  const prevIdx = fyCalendar.months.findIndex((m) => m.ym === prevYm);
  if (prevIdx < 0) {
    return {
      ok: false,
      clientName: canonicalName,
      dryRun,
      reason: `Previous month (${prevYm}) falls outside active FY window.`,
    };
  }

  // Compute simulated calculated R34 closing balance if no Row 36 is already overriding it cleanly
  const cashRes = await sb
    .from("pulse_cashflow_lines")
    .select("row_index, monthly_values, fy_months_by_index")
    .eq("client_id", ctx.clientId)
    .eq("row_index", 34)
    .maybeSingle();
  if (cashRes.error) throw new Error(`Failed reading cashflow closing line: ${cashRes.error.message}`);
  const r34Arr = extract36FromCashRow(cashRes.data, fyCalendar);
  const calculatedPrevClosing = Number(r34Arr[prevIdx]) || 125000;
  const closingBalanceValue = round2(Math.max(45000, calculatedPrevClosing));
  const bm = prevIdx - windowOffsetMonths;
  const sheetCol = bm >= 0 && bm < 36 ? bm + 1 : null;

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      action: "update_closing_balance",
      clientName: canonicalName,
      periodYm: prevYm,
      closingBalanceValue,
    };
  }

  await createClientSnapshot({
    clientName: canonicalName,
    triggerType: "auto_pre_write",
    label: `Pre-closing balance update (${prevYm})`,
    createdBy: actor,
  });

  const existingAdj = (inputs.cashAdjustments || []).find(
    (a) => Number(a.sheet_row_num) === 36 && String(a.period_ym || "").trim() === prevYm
  );
  if (existingAdj?.id) {
    const { error: updErr } = await sb
      .from("pulse_cash_adjustments")
      .update({
        sheet_col_idx: sheetCol,
        numeric_value: closingBalanceValue,
        raw_value: String(closingBalanceValue),
        formula: "",
        cell_note: `Automated demo actual closing bank balance (${prevYm})`,
      })
      .eq("client_id", ctx.clientId)
      .eq("id", existingAdj.id);
    if (updErr) throw new Error(`Failed updating Row 36 closing balance: ${updErr.message}`);
  } else {
    const { error: insErr } = await sb.from("pulse_cash_adjustments").insert([
      {
        client_id: ctx.clientId,
        client_name: canonicalName,
        sheet_row_num: 36,
        sheet_col_idx: sheetCol,
        period_ym: prevYm,
        section_key: "primary",
        line_key: "Actual closing balance",
        semantic_line_key: "Actual closing balance",
        numeric_value: closingBalanceValue,
        raw_value: String(closingBalanceValue),
        formula: "",
        cell_note: `Automated demo actual closing bank balance (${prevYm})`,
        semantic_formula: "",
        managed_by_tax_bills: false,
        managed_tax_bill_ids: [],
      },
    ]);
    if (insErr) throw new Error(`Failed inserting Row 36 closing balance: ${insErr.message}`);
  }

  await recalculateClientPureRelational({
    clientId: ctx.clientId,
    clientName: canonicalName,
    persist: true,
    dirtyDomains: ["cash"],
  });

  invalidateMasterEngineCache(canonicalName, null, null, { invalidateSheetContext: false });
  await invalidatePmaClientCache(ctx.clientSheetId || ctx.clientId, ctx.masterSheetId || null, ["all"]);

  let bridgeSynced = false;
  let bridgeError = "";
  if (syncSheetBridge && ctx.sheetBridgeMode === "live") {
    try {
      await pushSupabaseClientToSheet(canonicalName);
      bridgeSynced = true;
    } catch (err) {
      bridgeError = err?.message || String(err);
      console.warn(`[demoClientRefresh] Sheet bridge push skipped after closing balance (${canonicalName}): ${bridgeError}`);
    }
  }

  const [cfgRes, stateRes] = await Promise.all([
    readSystemConfigJson(sb, DEMO_CLIENTS_CONFIG_KEY, DEFAULT_DEMO_CLIENTS_CONFIG),
    readSystemConfigJson(sb, DEMO_CLIENTS_STATE_KEY, {}),
  ]);
  const nowIso = new Date().toISOString();
  const attemptDateUk = formatLondonDateYmd(getCurrentLondonParts(nowDate));
  const perClientExtra = buildPerClientStatePatch(
    stateRes.value,
    cfgRes.value,
    canonicalName,
    {
      lastClosingBalanceYm: currentYm,
      lastClosingBalanceAt: nowIso,
      lastAttemptAction: "closing_balance_update",
      lastAttemptPeriodYm: currentYm,
      lastAttemptDateUk: attemptDateUk,
      lastAttemptOk: true,
      lastError: "",
    },
    { markClosingBalanceYm: currentYm, nowIso }
  );
  await recordDemoRunHistory(
    sb,
    stateRes.value,
    {
      timestamp: nowIso,
      clientName: canonicalName,
      action: "closing_balance_update",
      periodYm: prevYm,
      closingBalanceValue,
      bridgeSynced,
      ...(bridgeError ? { bridgeError } : {}),
      actor,
      ok: true,
    },
    perClientExtra
  );

  await logPmaActivity({
    clientName: canonicalName,
    action: "demo_closing_balance_update",
    details: `Recorded ${prevYm} actual closing bank balance (£${closingBalanceValue.toLocaleString("en-GB")}).`,
    actor,
  });

  return {
    ok: true,
    dryRun: false,
    action: "update_closing_balance",
    clientName: canonicalName,
    periodYm: prevYm,
    closingBalanceValue,
    bridgeSynced,
    ...(bridgeError ? { bridgeError } : {}),
  };
  });
}

/**
 * Full or 4th-of-month roll-forward refresh for a single demo client.
 */
export async function runDemoClientRefresh({
  supabase = null,
  clientName = undefined,
  mode = "monthly_rollforward",
  dryRun = true,
  syncCrmSheet = true,
  syncSheetBridge = true,
  saveAsBaseline = false,
  actor = "Admin",
  nowDate = new Date(),
} = {}) {
  if (!isAllowedDemoClientName(clientName)) {
    throw new Error(`Client "${clientName}" is not an allowlisted demo client.`);
  }
  const canonicalName = getCanonicalDemoClientName(clientName);
  const safeMode = mode === "full_rebuild" ? "full_rebuild" : "monthly_rollforward";
  const sb = supabase || getSupabaseAdmin();
  if (!sb) throw new Error("Supabase admin client is unavailable.");

  const cfgRes = await readSystemConfigJson(sb, DEMO_CLIENTS_CONFIG_KEY, DEFAULT_DEMO_CLIENTS_CONFIG);
  const config = normalizeDemoClientsConfig(cfgRes.value);
  const clientCfg = config.clients[canonicalName] || DEFAULT_DEMO_CLIENTS_CONFIG.clients[canonicalName];

  const ctx = await resolveSupabaseSheetContext({ clientName: canonicalName });
  if (!ctx?.clientId) throw new Error(`Demo client "${canonicalName}" could not be resolved.`);

  return await withClientReconcileRedisLock(ctx.clientId, "demo_refresh", async () => {
  const inputs = await loadPureRelationalInputs(sb, ctx.clientId);
  const profile = {
    ...DEFAULT_DEMO_CLIENT_PROFILES[canonicalName],
    useMakingUpCosFuture:
      canonicalName === "Ayefour Design" ? Boolean(clientCfg?.useMakingUpCosFuture) : false,
  };

  const dataset = generateDemoClientDataset({
    clientId: ctx.clientId,
    clientName: canonicalName,
    tenantKeyInfo: inputs.tenantKeyInfo || {},
    existingJobs: inputs.jobs || [],
    existingInvoices: inputs.invoices || [],
    existingExpenses: inputs.expenses || [],
    existingRetainerPeriods: inputs.retainerPeriods || [],
    existingEmployees: inputs.employees || [],
    existingOutgoingItems: inputs.outgoingItems || [],
    existingTransactions: inputs.outgoingPeriodTransactions || [],
    existingVatActuals: inputs.vatPeriodActuals || [],
    existingCashAdjustments: inputs.cashAdjustments || [],
    nowDate,
    mode: safeMode,
    profileOverride: profile,
  });

  const fyRollover = evaluateFyRolloverWarning({ tenantKeyInfo: inputs.tenantKeyInfo || {}, nowDate });
  const pipelineJobs = dataset.jobs.filter(
    (j) => j.tab_type === "pipeline" && String(j.copied_to_confirmed || "").toLowerCase() !== "yes"
  );
  const crmPreview =
    canonicalName === "APPTEST" && syncCrmSheet && clientCfg?.syncExternalCrmSheet
      ? buildApptestCrmSheetRows(pipelineJobs)
      : [];

  if (dryRun) {
    return {
      ok: dataset.validation.allPassed,
      dryRun: true,
      clientName: canonicalName,
      mode: safeMode,
      fyRollover,
      validation: dataset.validation,
      counts: {
        employees: dataset.employees.length,
        outgoingItems: dataset.outgoingItems.length,
        contractorEntries: dataset.contractorEntries.length,
        periodTransactions: dataset.periodTransactions.length,
        vatActuals: dataset.vatActuals.length,
        jobs: dataset.jobs.length,
        invoices: dataset.invoices.length,
        jobExpenses: dataset.jobExpenses.length,
        budgetItems: dataset.budgetItems.length,
        cashAdjustments: dataset.cashAdjustments.length,
        pipelineSnapshots: dataset.pipelineSnapshots.length,
        pipelineSnapshotItems: dataset.pipelineSnapshotItems.length,
        crmSheetRows: crmPreview.length,
      },
      crmPreviewRows: crmPreview.slice(0, 10),
    };
  }

  if (!dataset.validation.allPassed) {
    const failedChecks = Object.entries(dataset.validation.checks)
      .filter(([, passed]) => !passed)
      .map(([k]) => k);
    throw new Error(
      `Aborted live write for ${canonicalName}: simulated validation failed checks [${failedChecks.join(", ")}].`
    );
  }

  // 1. Pre-write Format v2 snapshot safety net
  const preBackup = await createClientSnapshot({
    clientName: canonicalName,
    triggerType: "auto_pre_write",
    label: `Pre-demo refresh (${dataset.currentYm}, ${safeMode})`,
    createdBy: actor,
  });

  // 2. Replace normalized entity tables cleanly in FK-safe child->parent then parent->child order
  //    Roll back to preBackup automatically if any mid-write delete/insert fails so a demo tenant is never left empty.
  try {
    const deleteOptionalTable = async (tbl) => {
      try {
        await deleteClientScopedRows(sb, tbl, ctx.clientId);
      } catch (e) {
        if (!String(e?.message || "").includes("42P01") && !String(e?.message || "").toLowerCase().includes("does not exist")) {
          throw e;
        }
      }
    };
    await deleteOptionalTable("pulse_bank_recon_item_splits");
    await deleteOptionalTable("pulse_bank_recon_rules");
    await deleteOptionalTable("pulse_director_dividend_items");
    await deleteOptionalTable("pulse_director_dividend_schedules");
    await deleteOptionalTable("pulse_employee_terms");
    await deleteOptionalTable("pulse_payment_tranches");
    await deleteOptionalTable("pulse_job_recognition_schedules");
    await deleteOptionalTable("pulse_direct_cost_allocations");
    await deleteOptionalTable("pulse_contractor_commitments");
    await deleteOptionalTable("pulse_retainer_rate_tiers");
    await deleteClientScopedRows(sb, "pulse_pipeline_snapshot_items", ctx.clientId);
    await deleteClientScopedRows(sb, "pulse_pipeline_snapshots", ctx.clientId);
    await deleteClientScopedRows(sb, "pulse_job_invoices", ctx.clientId);
    await deleteClientScopedRows(sb, "pulse_job_expenses", ctx.clientId);
    await deleteClientScopedRows(sb, "pulse_retainer_periods", ctx.clientId);
    await deleteClientScopedRows(sb, "pulse_jobs", ctx.clientId);
    // Clear stale Confirmed/Pipeline layout pins because pulse_jobs are reinserted with fresh sequential sheet_row_num values.
    // Preserve Budget/Outgoings/Salaries/NBtoFind layout rows (which store formula metadata such as Budget sheet_cell_formulas).
    const { error: layoutDelErr } = await sb
      .from("pulse_sheet_bridge_layout_map")
      .delete()
      .eq("client_id", ctx.clientId)
      .in("tab_name", ["Confirmed", "Pipeline"]);
    if (layoutDelErr) throw new Error(`Failed clearing pulse_sheet_bridge_layout_map: ${layoutDelErr.message}`);
    await deleteClientScopedRows(sb, "pulse_employees", ctx.clientId);
    await deleteClientScopedRows(sb, "pulse_contractor_entries", ctx.clientId);
    await deleteClientScopedRows(sb, "pulse_outgoing_items", ctx.clientId);
    await deleteClientScopedRows(sb, "pulse_outgoing_period_transactions", ctx.clientId);
    await deleteClientScopedRows(sb, "pulse_vat_period_actuals", ctx.clientId);
    await deleteClientScopedRows(sb, "pulse_budget_items", ctx.clientId);
    await deleteClientScopedRows(sb, "pulse_nb_to_find", ctx.clientId);
    await deleteClientScopedRows(sb, "pulse_cash_adjustments", ctx.clientId);
    for (const extraTbl of [
      "pulse_retainer_series",
      "pulse_employee_adjustments",
      "pulse_employee_bonuses",
      "pulse_job_commissions",
      "pulse_commission_payee_aliases",
      "pulse_tax_bills",
      "pulse_tax_pot_transfers",
      "pulse_cash_bank_balances",
      "pulse_matching_affinities",
    ]) {
      await deleteClientScopedRows(sb, extraTbl, ctx.clientId).catch(() => {});
    }
    invalidateClientMatchingLearningCache(ctx.clientId);

    await insertInChunks(sb, "pulse_employees", dataset.employees);
    await insertInChunks(sb, "pulse_outgoing_items", dataset.outgoingItems);
    await insertInChunks(sb, "pulse_contractor_entries", dataset.contractorEntries);
    await insertInChunks(sb, "pulse_outgoing_period_transactions", dataset.periodTransactions);
    await upsertInChunks(sb, "pulse_vat_period_actuals", dataset.vatActuals, "client_id,period_ym");
    await insertInChunks(sb, "pulse_budget_items", dataset.budgetItems);
    await insertInChunks(sb, "pulse_nb_to_find", [dataset.nbToFindRecord]);
    await insertInChunks(sb, "pulse_cash_adjustments", dataset.cashAdjustments);
    await insertInChunks(sb, "pulse_jobs", dataset.jobs);
    await insertInChunks(sb, "pulse_retainer_periods", dataset.retainerPeriods || []);
    await insertInChunks(sb, "pulse_job_invoices", dataset.invoices);
    await insertInChunks(sb, "pulse_job_expenses", dataset.jobExpenses);
    await insertInChunks(sb, "pulse_pipeline_snapshots", dataset.pipelineSnapshots);
    await insertInChunks(sb, "pulse_pipeline_snapshot_items", dataset.pipelineSnapshotItems);
  } catch (writeErr) {
    if (preBackup?.id) {
      await restoreClientSnapshot({
        snapshotId: preBackup.id,
        clientNameOverride: canonicalName,
        scope: "all",
        createPreRestoreBackup: false,
        restoredBy: actor,
        skipSheetBridgeSync: true,
      }).catch((rbErr) => {
        console.warn(`[demoClientRefresh] Rollback from ${preBackup.id} failed (${canonicalName}): ${rbErr?.message || rbErr}`);
      });
    }
    throw writeErr;
  }

  // 3. Persist Performance Row 2 Actual/Forecast flags & reset stale DAG vector cache
  await syncPerformanceRow2AndDagActualFlags(sb, {
    ctx,
    fyCalendar: dataset.fyCalendar,
    windowOffsetMonths: dataset.windowOffsetMonths,
    actualMonthFlags: dataset.actualMonthFlags,
  });

  // 4. Optional APPTEST External Google Sheet CRM write & pull (BEFORE recalc so project_code changes are reflected)
  let crmSyncResult = null;
  if (canonicalName === "APPTEST" && syncCrmSheet && clientCfg?.syncExternalCrmSheet) {
    crmSyncResult = await syncApptestDemoCrmSheet({
      ctx,
      pipelineJobs,
      dryRun: false,
      runPull: true,
    });
  }

  // 5. Full pure-relational recalculation
  await recalculateClientPureRelational({
    clientId: ctx.clientId,
    clientName: canonicalName,
    persist: true,
    dirtyDomains: null,
  });

  // 6. Optional Google Sheet Bridge push
  let bridgeSynced = false;
  let bridgeError = "";
  if (syncSheetBridge && config.syncSheetBridgeOnRefresh && ctx.sheetBridgeMode === "live") {
    try {
      await pushSupabaseClientToSheet(canonicalName);
      bridgeSynced = true;
    } catch (err) {
      bridgeError = err?.message || String(err);
      console.warn(`[demoClientRefresh] Sheet bridge push skipped (${canonicalName}): ${bridgeError}`);
    }
  }

  invalidateMasterEngineCache(canonicalName, null, null, { invalidateSheetContext: false });
  await invalidatePmaClientCache(ctx.clientSheetId || ctx.clientId, ctx.masterSheetId || null, ["all"]);
  await clearParityMonitorBaselineForClient(sb, canonicalName, actor);

  // 7. Save post-write clean baseline snapshot if requested or none exists
  let baselineSnapshotId = config.baselineSnapshotIds?.[canonicalName] || "";
  if (saveAsBaseline || !baselineSnapshotId) {
    const baselineSnap = await createClientSnapshot({
      clientName: canonicalName,
      triggerType: "manual",
      label: `Clean demo baseline (${dataset.currentYm})`,
      createdBy: actor,
    });
    baselineSnapshotId = baselineSnap.id;
    const nextCfg = {
      ...config,
      baselineSnapshotIds: {
        ...config.baselineSnapshotIds,
        [canonicalName]: baselineSnapshotId,
      },
    };
    await writeSystemConfigJson(
      sb,
      DEMO_CLIENTS_CONFIG_KEY,
      nextCfg,
      "Configuration for Demo Clients automated monthly maintenance (APPTEST & Ayefour Design)",
      actor
    );
  }

  const stateRes = await readSystemConfigJson(sb, DEMO_CLIENTS_STATE_KEY, {});
  const nowIso = new Date().toISOString();
  const actionName = safeMode === "full_rebuild" ? "full_rebuild" : "monthly_rollforward";
  const attemptDateUk = formatLondonDateYmd(getCurrentLondonParts(nowDate));
  const perClientExtra = buildPerClientStatePatch(
    stateRes.value,
    config,
    canonicalName,
    {
      lastRollforwardYm: dataset.currentYm,
      lastRollforwardAt: nowIso,
      lastAttemptAction: actionName,
      lastAttemptPeriodYm: dataset.currentYm,
      lastAttemptDateUk: attemptDateUk,
      lastAttemptOk: true,
      lastError: "",
    },
    { markRollforwardYm: dataset.currentYm, nowIso }
  );
  await recordDemoRunHistory(
    sb,
    stateRes.value,
    {
      timestamp: nowIso,
      clientName: canonicalName,
      action: actionName,
      periodYm: dataset.currentYm,
      preBackupSnapshotId: preBackup?.id || "",
      baselineSnapshotId,
      crmRowsWritten: crmSyncResult?.writtenRows || 0,
      bridgeSynced,
      ...(bridgeError ? { bridgeError } : {}),
      actor,
      ok: true,
    },
    perClientExtra
  );

  await logPmaActivity({
    clientName: canonicalName,
    action: "demo_client_refresh",
    details: `Executed ${safeMode} for ${canonicalName} (${dataset.currentYm}). Validation passed; pre-backup=${preBackup?.id || "none"}.`,
    actor,
  });

  return {
    ok: true,
    dryRun: false,
    clientName: canonicalName,
    mode: safeMode,
    currentYm: dataset.currentYm,
    fyRollover,
    validation: dataset.validation,
    preBackupSnapshotId: preBackup?.id || "",
    baselineSnapshotId,
    crmSyncResult,
    bridgeSynced,
    ...(bridgeError ? { bridgeError } : {}),
  };
  });
}

/**
 * 1-click Reset to clean demo state using saved Format v2 baseline snapshot.
 */
export async function resetDemoClientToBaseline({
  supabase = null,
  clientName = undefined,
  snapshotId = null,
  actor = "Admin",
} = {}) {
  if (!isAllowedDemoClientName(clientName)) {
    throw new Error(`Client "${clientName}" is not an allowlisted demo client.`);
  }
  const canonicalName = getCanonicalDemoClientName(clientName);
  const sb = supabase || getSupabaseAdmin();
  if (!sb) throw new Error("Supabase admin client is unavailable.");

  const cfgRes = await readSystemConfigJson(sb, DEMO_CLIENTS_CONFIG_KEY, DEFAULT_DEMO_CLIENTS_CONFIG);
  const config = normalizeDemoClientsConfig(cfgRes.value);
  const targetSnapshotId = String(snapshotId || config.baselineSnapshotIds?.[canonicalName] || "").trim();
  if (!targetSnapshotId) {
    throw new Error(`No clean demo baseline snapshot saved for "${canonicalName}". Run "Rebuild & save baseline" first.`);
  }

  const ctx = await resolveSupabaseSheetContext({ clientName: canonicalName });
  if (ctx?.clientId) {
    return await withClientReconcileRedisLock(ctx.clientId, "demo_refresh", async () => {
      const restoreRes = await restoreClientSnapshot({
        snapshotId: targetSnapshotId,
        clientNameOverride: canonicalName,
        scope: "all",
        createPreRestoreBackup: true,
        restoredBy: actor,
        skipSheetBridgeSync: false,
      });

      await recalculateClientPureRelational({
        clientId: ctx.clientId,
        clientName: canonicalName,
        persist: true,
        dirtyDomains: null,
      });
      invalidateMasterEngineCache(canonicalName, null, null, { invalidateSheetContext: false });
      await invalidatePmaClientCache(ctx.clientSheetId || ctx.clientId, ctx.masterSheetId || null, ["all"]);
      await clearParityMonitorBaselineForClient(sb, canonicalName, actor);

      const stateRes = await readSystemConfigJson(sb, DEMO_CLIENTS_STATE_KEY, {});
      await recordDemoRunHistory(sb, stateRes.value, {
        timestamp: new Date().toISOString(),
        clientName: canonicalName,
        action: "reset_to_baseline",
        baselineSnapshotId: targetSnapshotId,
        actor,
        ok: true,
      });

      await logPmaActivity({
        clientName: canonicalName,
        action: "demo_client_reset_baseline",
        details: `Reset ${canonicalName} to clean baseline snapshot ${targetSnapshotId}.`,
        actor,
      });

      return {
        ok: true,
        clientName: canonicalName,
        baselineSnapshotId: targetSnapshotId,
        restoreRes,
      };
    });
  }

  const restoreRes = await restoreClientSnapshot({
    snapshotId: targetSnapshotId,
    clientNameOverride: canonicalName,
    scope: "all",
    createPreRestoreBackup: true,
    restoredBy: actor,
    skipSheetBridgeSync: false,
  });

  const stateRes = await readSystemConfigJson(sb, DEMO_CLIENTS_STATE_KEY, {});
  await recordDemoRunHistory(sb, stateRes.value, {
    timestamp: new Date().toISOString(),
    clientName: canonicalName,
    action: "reset_to_baseline",
    baselineSnapshotId: targetSnapshotId,
    actor,
    ok: true,
  });

  await logPmaActivity({
    clientName: canonicalName,
    action: "demo_client_reset_baseline",
    details: `Reset ${canonicalName} to clean baseline snapshot ${targetSnapshotId}.`,
    actor,
  });

  return {
    ok: true,
    clientName: canonicalName,
    baselineSnapshotId: targetSnapshotId,
    restoreRes,
  };
}

/**
 * Scheduled cron entry point invoked from `/api/cron` (`onlyDemoRefresh=true`).
 * Handles both the 1st-of-month closing balance task and the 4th-of-month roll-forward task.
 */
export async function runScheduledDemoClientsCronSweep({
  supabase = null,
  londonParts = null,
  force = false,
} = {}) {
  const sb = supabase || getSupabaseAdmin();
  if (!sb) throw new Error("Supabase admin client is unavailable.");

  const resolvedLondonParts = londonParts || getCurrentLondonParts();
  const [cfgRes, stateRes] = await Promise.all([
    readSystemConfigJson(sb, DEMO_CLIENTS_CONFIG_KEY, DEFAULT_DEMO_CLIENTS_CONFIG),
    readSystemConfigJson(sb, DEMO_CLIENTS_STATE_KEY, {}),
  ]);
  const config = normalizeDemoClientsConfig(cfgRes.value);
  const state = stateRes.value && typeof stateRes.value === "object" ? stateRes.value : {};
  const due = evaluateDemoRefreshDue({ config, state, londonParts: resolvedLondonParts, force });

  if (!due.anyDue) {
    return { skipped: true, reason: due.reason, currentYm: due.currentYm, results: [] };
  }

  const results = [];
  const errors = [];
  const activeClients = DEMO_CLIENT_ALLOWLIST.filter((name) => config.clients[name]?.enabled);
  const attemptDateUk = formatLondonDateYmd(resolvedLondonParts);

  // Run 4th-of-month rollforward first when due (it already sets Row 36 + recalculates everything);
  // otherwise run 1st-of-month closing balance update.
  for (const clientName of activeClients) {
    const runRollforward = due.dueRollforwardClients.includes(clientName);
    const runClosing = !runRollforward && due.dueClosingBalanceClients.includes(clientName);
    if (!runRollforward && !runClosing) continue;

    const taskAction = runRollforward ? "monthly_rollforward" : "closing_balance_update";
    try {
      if (runRollforward) {
        const res = await runDemoClientRefresh({
          supabase: sb,
          clientName,
          mode: "monthly_rollforward",
          dryRun: false,
          syncCrmSheet: true,
          syncSheetBridge: true,
          saveAsBaseline: false,
          actor: "System (Cron)",
        });
        results.push({ clientName, task: "monthly_rollforward", ok: res.ok });
      } else {
        const res = await runDemoClientClosingBalanceUpdate({
          supabase: sb,
          clientName,
          dryRun: false,
          syncSheetBridge: true,
          actor: "System (Cron)",
        });
        results.push({ clientName, task: "closing_balance_update", ok: res.ok });
      }
    } catch (err) {
      const errMsg = err?.message || String(err);
      errors.push({ clientName, task: taskAction, error: errMsg });
      try {
        const latestStateRes = await readSystemConfigJson(sb, DEMO_CLIENTS_STATE_KEY, {});
        const failPatch = buildPerClientStatePatch(latestStateRes.value, config, clientName, {
          lastAttemptAction: taskAction,
          lastAttemptPeriodYm: due.currentYm,
          lastAttemptDateUk: attemptDateUk,
          lastAttemptOk: false,
          lastError: errMsg.slice(0, 500),
        });
        await recordDemoRunHistory(
          sb,
          latestStateRes.value,
          {
            timestamp: new Date().toISOString(),
            clientName,
            action: taskAction,
            periodYm: due.currentYm,
            bridgeSynced: false,
            actor: "System (Cron)",
            ok: false,
            error: errMsg.slice(0, 500),
          },
          failPatch
        );
      } catch (recErr) {
        console.warn(`[demoClientRefresh] Failed recording error state for ${clientName}: ${recErr?.message || recErr}`);
      }
      await logPmaActivity({
        clientName,
        action: "demo_client_refresh_failed",
        details: `Scheduled ${taskAction} failed for ${clientName} (${due.currentYm}): ${errMsg.slice(0, 300)}`,
        actor: "System (Cron)",
      }).catch(() => {});
    }
  }

  return {
    skipped: false,
    reason: due.reason,
    currentYm: due.currentYm,
    results,
    errors,
  };
}

/**
 * On-demand action to sync APPTEST's current DB open pipeline jobs to its linked Google Sheet CRM.
 */
export async function runApptestCrmSheetSyncAction({ supabase = null, dryRun = true, actor = "Admin" } = {}) {
  const sb = supabase || getSupabaseAdmin();
  if (!sb) throw new Error("Supabase admin client is unavailable.");
  const ctx = await resolveSupabaseSheetContext({ clientName: "APPTEST" });
  if (!ctx?.clientId) throw new Error('Demo client "APPTEST" could not be resolved.');
  const jobRows = await fetchAllPaginated(
    sb,
    "pulse_jobs",
    "id, tab_type, copied_to_confirmed, customer_name, job_name, job_type, revenue, direct_costs, start_date, end_date, likelihood_pct, lead_source, date_confirmed, product_line, project_code",
    ctx.clientId
  );
  const res = await syncApptestDemoCrmSheet({
    ctx,
    pipelineJobs: jobRows,
    dryRun: Boolean(dryRun),
    runPull: true,
  });
  if (!dryRun) {
    await recalculateClientPureRelational({
      clientId: ctx.clientId,
      clientName: "APPTEST",
      persist: true,
      dirtyDomains: ["pipeline", "confirmed"],
    }).catch(() => {});
    invalidateMasterEngineCache("APPTEST", null, null, { invalidateSheetContext: false });
    await invalidatePmaClientCache(ctx.clientSheetId || ctx.clientId, ctx.masterSheetId || null, ["all"]);
    const stateRes = await readSystemConfigJson(sb, DEMO_CLIENTS_STATE_KEY, {});
    await recordDemoRunHistory(sb, stateRes.value, {
      timestamp: new Date().toISOString(),
      clientName: "APPTEST",
      action: "sync_crm_sheet",
      crmRowsWritten: res.writtenRows || 0,
      actor,
      ok: Boolean(res.ok),
    });
    await logPmaActivity({
      clientName: "APPTEST",
      action: "demo_crm_sheet_sync",
      details: `Synced ${res.writtenRows || 0} open pipeline deal(s) to APPTEST CRM sheet and pulled updates.`,
      actor,
    });
  }
  return res;
}

export { APPTEST_CRM_SHEET_ID };
