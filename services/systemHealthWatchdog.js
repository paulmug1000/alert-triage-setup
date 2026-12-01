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
import { expandClientTabFromStorage_ } from "./masterEngineService.js";
import { getCanonicalAcSheetId } from "./userPermissions.js";
import { getSheetsClient } from "./sheetsClient.js";
import { logPmaActivity } from "./pmaLogger.js";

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
const BLOAT_WARN_ROWS = 1000;
const BLOAT_CRIT_ROWS = 4000;
const CRITICAL_FORMULA_ERROR_RE = /^#(REF!|ERROR!|NAME\?|VALUE!|NUM!)(?:\b|\s|\(|$)/i;
const CORE_NON_DERIVED_INPUT_TABS = ["Confirmed", "Pipeline", "Outgoings", "Salaries", "Budget", "NBtoFind"];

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

function expandWatchdogBlueprint_(bp) {
  if (!bp) return null;
  const tabName = bp.tab_name;
  const hasFormulasPayload = Array.isArray(bp.formulas_blueprint) && bp.formulas_blueprint.length > 0;
  const rec = {
    tab_name: tabName,
    sheet_role: "client",
    row_count: Number(bp.row_count) || 0,
    col_count: Number(bp.col_count) || 0,
    values_grid: Array.isArray(bp.base_values_grid) ? bp.base_values_grid : [],
    formulas_grid: hasFormulasPayload ? bp.formulas_blueprint : [],
    notes_grid: bp.notes_meta && typeof bp.notes_meta === "object" ? { ...bp.notes_meta } : {},
  };
  expandClientTabFromStorage_(rec, tabName, { valuesOnly: !hasFormulasPayload });
  return {
    ...bp,
    hasFormulasPayload,
    expandedValues: Array.isArray(rec.values_grid) ? rec.values_grid : [],
    expandedFormulas: hasFormulasPayload && Array.isArray(rec.formulas_grid) ? rec.formulas_grid : [],
  };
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
export async function collectAndPersistSystemIntegrityTelemetry({ sb = null } = {}) {
  const client = sb || getSupabaseAdmin();
  if (!client) return null;

  const [clientsRes, setupRes] = await Promise.all([
    client.from("clients").select("id, client_name, status, metadata"),
    client.from("client_setup_state").select("client_name, setup_status"),
  ]);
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
  const activeIds = new Set(activeClients.map((c) => c.id));
  const clientById = new Map(activeClients.map((c) => [c.id, c]));

  const [jobsRows, layoutRows, baselineRows, blueprintRows, masterCompRows, masterCfgRows] = await Promise.all([
    fetchPagedWatchdogRows_(
      client,
      "pulse_jobs",
      "id, client_id, tab_type, retainer_series_id, sheet_row_num, sheet_child_row_count, customer_name, job_name, project_code, revenue, direct_costs, recharged_expenses, jc_job_revenue, start_date, end_date, date_confirmed, is_job_costing, custom_formulas"
    ),
    fetchPagedWatchdogRows_(
      client,
      "pulse_sheet_bridge_layout_map",
      "id, client_id, tab_name, entity_type, entity_id, sheet_row_num"
    ).catch(() => []),
    client.from("pulse_sheet_bridge_baselines").select("client_id, drive_version, updated_at").then((r) => r.data || []).catch(() => []),
    fetchPagedWatchdogRows_(
      client,
      "pulse_client_tab_blueprints",
      "id, client_id, tab_name, row_count, col_count, base_values_grid, formulas_blueprint, notes_meta, blueprint_format_version"
    ).catch(() => []),
    client.from("pulse_master_comparisons").select("client_id, comparison_type, grid_data").then((r) => r.data || []).catch(() => []),
    client.from("pulse_master_sync_configs").select("client_id, master_key_info_grid, pl_comp_grid").then((r) => r.data || []).catch(() => []),
  ]);

  // 1 & 2. Bloat & Alignment Drift per client
  const jobsByClient = new Map();
  for (const j of jobsRows) {
    if (!activeIds.has(j.client_id)) continue;
    if (!jobsByClient.has(j.client_id)) jobsByClient.set(j.client_id, []);
    jobsByClient.get(j.client_id).push(j);
  }
  const layoutByClient = new Map();
  for (const lm of layoutRows) {
    if (!activeIds.has(lm.client_id)) continue;
    if (!layoutByClient.has(lm.client_id)) layoutByClient.set(lm.client_id, []);
    layoutByClient.get(lm.client_id).push(lm);
  }
  const baselineByClient = new Map((baselineRows || []).map((b) => [b.client_id, b]));

  const bloatedClients = [];
  const driftClients = [];
  for (const c of activeClients) {
    const cJobs = jobsByClient.get(c.id) || [];
    const cLayout = layoutByClient.get(c.id) || [];
    const blankCount = cJobs.filter(isBlankTemplatePulseJob_).length;
    if (cJobs.length > BLOAT_WARN_ROWS || cLayout.length > BLOAT_WARN_ROWS) {
      bloatedClients.push({
        clientName: c.client_name,
        pulseJobsTotal: cJobs.length,
        blankRows: blankCount,
        layoutMapTotal: cLayout.length,
        severity: cJobs.length >= BLOAT_CRIT_ROWS || blankCount >= 1000 ? "critical" : "warning",
      });
    }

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
    const baseRec = baselineByClient.get(c.id);
    const hasDriveLag =
      Boolean(bridgeState.lastSyncedDriveVersion && baseRec?.drive_version) &&
      String(bridgeState.lastSyncedDriveVersion) !== String(baseRec.drive_version);
    if (dupCoords > 0 || orphanCount > 0 || layoutMismatchCount > 0 || hasDriveLag) {
      driftClients.push({
        clientName: c.client_name,
        dupCoords,
        orphanCount,
        layoutMismatchCount,
        hasDriveLag,
      });
    }
  }

  // 3 & 4. Critical Formula Errors Across All Tabs + Wiped Formulas / Unhydrated Derived Tabs
  const errorClientsMap = new Map();
  const addErrorSample = (clientName, loc) => {
    const cur = errorClientsMap.get(clientName) || { clientName, criticalCount: 0, samples: [], hasCoreCalcOrSalary: false };
    cur.criticalCount++;
    if (cur.samples.length < 5) cur.samples.push(loc);
    if (/^(Salaries|KeyInfo|Dashboard|ConfCalcs|PipeCalcs|Confirmed|Pipeline)!/i.test(loc)) {
      cur.hasCoreCalcOrSalary = true;
    }
    errorClientsMap.set(clientName, cur);
  };

  const scanGridForCriticalErrors = (clientName, tabLabel, grid) => {
    if (!Array.isArray(grid)) return;
    for (let r = 0; r < grid.length; r++) {
      const row = grid[r];
      if (!Array.isArray(row)) continue;
      for (let c = 0; c < row.length; c++) {
        const v = row[c];
        if (typeof v === "string" && CRITICAL_FORMULA_ERROR_RE.test(v.trim())) {
          addErrorSample(clientName, `${tabLabel}!R${r + 1}C${c + 1}`);
        }
      }
    }
  };

  const wipedFormulaIssues = [];
  const bpByClientTab = new Map();
  for (const rawBp of blueprintRows) {
    if (!activeIds.has(rawBp.client_id)) continue;
    const bp = expandWatchdogBlueprint_(rawBp);
    if (!bp) continue;
    const c = clientById.get(bp.client_id);
    const cName = c.client_name;
    bpByClientTab.set(`${bp.client_id}::${bp.tab_name}`, bp);
    scanGridForCriticalErrors(cName, bp.tab_name, bp.expandedValues);

    if (CORE_NON_DERIVED_INPUT_TABS.includes(bp.tab_name) && bp.notes_meta?.__derived_values_stripped) {
      wipedFormulaIssues.push({ clientName: cName, kind: "core_tab_values_stripped", tab: bp.tab_name });
    }
    if (bp.tab_name === "OutgNotes" && bp.hasFormulasPayload && bp.expandedFormulas.length > 0) {
      let chHgFormulas = 0;
      for (let r = 0; r < Math.min(120, bp.expandedFormulas.length); r++) {
        const row = bp.expandedFormulas[r];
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

  for (const c of activeClients) {
    const cJobs = jobsByClient.get(c.id) || [];
    const hasConfJobs = cJobs.some((j) => String(j.tab_type || "confirmed").toLowerCase() === "confirmed" && !isBlankTemplatePulseJob_(j));
    const hasPipeJobs = cJobs.some((j) => String(j.tab_type || "").toLowerCase() === "pipeline" && !isBlankTemplatePulseJob_(j));
    const confCalcsBp = bpByClientTab.get(`${c.id}::ConfCalcs`);
    const pipeCalcsBp = bpByClientTab.get(`${c.id}::PipeCalcs`);
    if (hasConfJobs && confCalcsBp) {
      const f00 = String(confCalcsBp.expandedFormulas?.[0]?.[0] || "").trim();
      if (!f00.startsWith("=")) {
        wipedFormulaIssues.push({ clientName: c.client_name, kind: "unhydrated_calcs_formula", tab: "ConfCalcs" });
      }
    }
    if (hasPipeJobs && pipeCalcsBp) {
      const f00 = String(pipeCalcsBp.expandedFormulas?.[0]?.[0] || "").trim();
      if (!f00.startsWith("=")) {
        wipedFormulaIssues.push({ clientName: c.client_name, kind: "unhydrated_calcs_formula", tab: "PipeCalcs" });
      }
    }

    // Distinguish Confirmed!AP regressions vs intentional manual static overrides:
    // Flag when retainer_series_id != null AND AP formula does not start with "=" AND either:
    //   (a) notes_meta.__confirmedApFormulaRows[row] was recorded as a formula, OR
    //   (b) AG > 0.05 and AP value collapsed to blank/0/error (no non-zero static override).
    const confBp = bpByClientTab.get(`${c.id}::Confirmed`);
    if (confBp && confBp.hasFormulasPayload && confBp.expandedFormulas.length > 0) {
      let apRegressions = 0;
      let manualStaticOverrides = 0;
      const parseLocalMoney_ = (v) => {
        if (typeof v === "number") return v;
        return parseFloat(String(v ?? "").replace(/[£$€,\s]/g, ""));
      };
      for (const j of cJobs) {
        if (String(j.tab_type || "confirmed").toLowerCase() !== "confirmed" || !j.retainer_series_id) continue;
        const r0 = Number(j.sheet_row_num || 0) - 1;
        if (r0 < 1 || r0 >= confBp.expandedFormulas.length) continue;
        const apF = String(confBp.expandedFormulas[r0]?.[41] ?? "").trim();
        if (!apF.startsWith("=")) {
          const prevWasFormula = Boolean(confBp.notes_meta?.__confirmedApFormulaRows?.[String(r0 + 1)]);
          const agNum = parseLocalMoney_(confBp.expandedValues?.[r0]?.[32]);
          const apVal = confBp.expandedValues?.[r0]?.[41];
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
          if (prevWasFormula || collapsedBlankOrZero) apRegressions++;
          else manualStaticOverrides++;
        }
      }
      if (apRegressions > 0) {
        wipedFormulaIssues.push({
          clientName: c.client_name,
          kind: "confirmed_ap_formula_regression",
          tab: "Confirmed",
          count: apRegressions,
          manualStaticOverrides,
        });
      }
    }
  }

  for (const mc of masterCompRows || []) {
    if (!activeIds.has(mc.client_id)) continue;
    scanGridForCriticalErrors(clientById.get(mc.client_id).client_name, mc.comparison_type || "MasterComp", mc.grid_data);
  }
  for (const mcfg of masterCfgRows || []) {
    if (!activeIds.has(mcfg.client_id)) continue;
    const cName = clientById.get(mcfg.client_id).client_name;
    scanGridForCriticalErrors(cName, "MasterKeyInfo", mcfg.master_key_info_grid);
    scanGridForCriticalErrors(cName, "PLComp", mcfg.pl_comp_grid);
  }

  const nextValue = {
    checkedAt: new Date().toISOString(),
    clientsEvaluated: activeClients.length,
    bloatedClients,
    driftClients,
    criticalErrorClients: [...errorClientsMap.values()],
    wipedFormulaIssues,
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
        ])
      : Promise.resolve({ data: [] }),
    sb ? sb.from("clients").select("id, client_name, status, metadata") : Promise.resolve({ data: [] }),
    sb ? sb.from("client_setup_state").select("client_name, setup_status") : Promise.resolve({ data: [] }),
    sb
      ? sb
        .from("sync_schedules")
        .select("client_name, automation_enabled, inv_freq, crm_freq, exp_freq, last_inv_run, last_crm_run, last_exp_run")
      : Promise.resolve({ data: [] }),
    sb ? sb.from("pulse_master_sync_configs").select("client_name, data_chg_alert_grid") : Promise.resolve({ data: [] }),
    sb
      ? sb
        .from("pulse_execution_logs")
        .select("client_name, function_name, status, summary, executed_at")
        .gte("executed_at", new Date(now - 2 * 3600 * 1000).toISOString())
        .order("executed_at", { ascending: false })
        .limit(80)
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
  for (const c of clientsRes?.data || []) {
    const effStatus = String(c?.metadata?.statusOverride || c?.status || "live").trim().toLowerCase();
    if (effStatus !== "live") continue;
    const key = String(c.client_name || "").trim().toLowerCase();
    if (!key) continue;
    if (isClientRecordInSetupMode(c, setupByName.get(key))) continue;
    liveClientNames.add(key);
  }

  const dcaByName = new Map();
  for (const row of masterCfgRes?.data || []) {
    if (row?.client_name && Array.isArray(row.data_chg_alert_grid) && row.data_chg_alert_grid.length > 0) {
      dcaByName.set(String(row.client_name).trim().toLowerCase(), row.data_chg_alert_grid);
    }
  }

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
  if (!precomputedMs) {
    issues.push({
      id: "alert_cache_stale",
      severity: "critical",
      immediateEmail: true,
      needsEmail: true,
      title: "Alert cache is missing",
      detail: "Precomputed alert data is not available in cache. Background alert sweeps may be failing.",
    });
  } else {
    precomputedMinutesAgo = Math.max(0, Math.round((now - precomputedMs) / 60000));
    if (now - precomputedMs > 90 * 60 * 1000) {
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
    issues.push({
      id: "flag_sweep_health",
      severity: "warning",
      immediateEmail: false,
      needsEmail: false,
      title: "Background alert refresh appears stalled",
      detail: "An in-progress alert refresh has stopped sending progress updates for over 3 minutes.",
    });
  }

  // 3. Master sync failures (`pulse_execution_logs`) & overdue `sync_schedules`
  const syncFailures = [];
  const seenLatestExec = new Set();
  for (const log of execLogRes?.data || []) {
    const clientName = String(log.client_name || "").trim();
    const funcName = String(log.function_name || "").trim();
    if (!clientName || !liveClientNames.has(clientName.toLowerCase())) continue;
    const dedupKey = `${clientName.toLowerCase()}::${funcName.toLowerCase()}`;
    if (seenLatestExec.has(dedupKey)) continue;
    seenLatestExec.add(dedupKey);
    if (String(log.status || "").trim().toLowerCase() === "failed") {
      syncFailures.push(`${clientName} (${funcName || "sync"}: ${String(log.summary || "Failed").slice(0, 100)})`);
    }
  }

  const overdueSyncs = [];
  for (const s of schedRes?.data || []) {
    if (s?.automation_enabled === false) continue;
    const name = String(s?.client_name || "").trim();
    const key = name.toLowerCase();
    if (!key || !liveClientNames.has(key)) continue;

    const dcaGrid = dcaByName.get(key) || null;
    const pairs = [
      ["Invoices", dcaGrid ? String(dcaGrid[1]?.[24] ?? "").trim() : s.inv_freq, s.last_inv_run],
      ["CRM", dcaGrid ? String(dcaGrid[2]?.[24] ?? "").trim() : s.crm_freq, s.last_crm_run],
      ["Expenses", dcaGrid ? String(dcaGrid[3]?.[24] ?? "").trim() : s.exp_freq, s.last_exp_run],
    ];
    for (const [label, freqVal, lastIso] of pairs) {
      const parsedFreq = parseScheduleIntervalMs_(freqVal);
      if (!parsedFreq) continue;
      const lastMs = parseTimestampMs_(lastIso);
      if (!lastMs) continue;
      const ageMs = now - lastMs;
      const maxAllowedMs = parsedFreq.isDaily
        ? 36 * 3600 * 1000
        : Math.max(3 * 3600 * 1000, Math.round(parsedFreq.intervalMs * 2.5));
      if (ageMs > maxAllowedMs) {
        const hrsAgo = Math.round(ageMs / 3600000);
        overdueSyncs.push(`${name} (${label}, ${hrsAgo}h ago)`);
      }
    }
  }

  if (syncFailures.length > 0 || overdueSyncs.length > 0) {
    const parts = [];
    if (syncFailures.length > 0) {
      parts.push(`Failed runs: ${syncFailures.slice(0, 4).join("; ")}${syncFailures.length > 4 ? ` (+${syncFailures.length - 4} more)` : ""}`);
    }
    if (overdueSyncs.length > 0) {
      parts.push(`Overdue schedules: ${overdueSyncs.slice(0, 4).join("; ")}${overdueSyncs.length > 4 ? ` (+${overdueSyncs.length - 4} more)` : ""}`);
    }
    issues.push({
      id: "master_sync_failures",
      severity: syncFailures.length > 0 ? "critical" : "warning",
      immediateEmail: syncFailures.length > 0,
      needsEmail: true,
      title: syncFailures.length > 0 ? "Data sync failures detected" : "Scheduled data syncs are overdue",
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

  // 7. pulse_jobs & layout_map blank-row bloat (>1,000 rows)
  const bloatedClients = Array.isArray(integrityTelemetry?.bloatedClients) ? integrityTelemetry.bloatedClients : [];
  if (bloatedClients.length > 0) {
    const hasCritBloat = bloatedClients.some((b) => b.severity === "critical");
    const maxRows = Math.max(...bloatedClients.map((b) => Number(b.pulseJobsTotal) || 0));
    issues.push({
      id: "pulse_jobs_bloat",
      severity: hasCritBloat ? "critical" : "warning",
      immediateEmail: maxRows >= BLOAT_CRIT_ROWS,
      needsEmail: true,
      title: `Database job table bloat (>1,000 rows) across ${bloatedClients.length} client(s)`,
      detail: bloatedClients
        .slice(0, 5)
        .map((b) => `${b.clientName}: jobs=${b.pulseJobsTotal} (blank=${b.blankRows}), layout=${b.layoutMapTotal}`)
        .join("; "),
    });
  }

  // 8. Row-alignment drift, orphan child rows & Drive version lag
  const driftClients = Array.isArray(integrityTelemetry?.driftClients) ? integrityTelemetry.driftClients : [];
  const liveBridgeErrors = [];
  for (const c of clientsRes?.data || []) {
    const key = String(c?.client_name || "").trim().toLowerCase();
    if (!key || !liveClientNames.has(key)) continue;
    const lastErr = String(c?.metadata?.sheet_bridge_state?.lastError || "").trim();
    if (lastErr) liveBridgeErrors.push(`${c.client_name}: ${lastErr.slice(0, 120)}`);
  }
  if (driftClients.length > 0 || liveBridgeErrors.length > 0) {
    const hasCritDrift =
      liveBridgeErrors.some((e) => /circuit breaker|row-shift/i.test(e)) ||
      driftClients.some((d) => d.dupCoords > 0 || d.orphanCount > 0);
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
      needsEmail: true,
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
  const recentTrips = (Array.isArray(breakerTelemetry?.recentTrips) ? breakerTelemetry.recentTrips : []).filter(
    (t) => t?.at && now - parseTimestampMs_(t.at) <= 24 * 3600 * 1000
  );
  const abortedExecLogs = (execLogRes?.data || []).filter((log) =>
    /circuit breaker|collapsed|aborted|fail-closed|row-shift/i.test(String(log?.summary || ""))
  );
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

  const summary = {
    healthy: issues.length === 0,
    checkedAt: new Date(now).toISOString(),
    precomputedMinutesAgo,
    lastWebhookAt,
    lastParityCheckAt,
    integrityCheckedAt: integrityTelemetry?.checkedAt || null,
    integrityStale: !integrityTelemetry || integrityAgeMs > INTEGRITY_TELEMETRY_MAX_AGE_MS,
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
} = {}) {
  const sb = getSupabaseAdmin();
  if (sb) {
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
