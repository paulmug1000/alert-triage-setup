/**
 * ============================================================================
 * ALERTS SHADOW PARITY & 21-DAY BURN-IN WATCHDOG SERVICE
 * (`services/alertsParityWatchdogService.js`)
 * ============================================================================
 * Strictly read-only verifier comparing legacy `alert_memory` / `pma_tasks`
 * state against relational `public.pulse_alerts` across all 51 alert types:
 *   - Active alerts (`discrepancy`, `info`, `proactive`) — separating
 *     `beyond_legacy_grid_cap = true` additions so uncapped overflow/multi-year
 *     coverage is tracked without causing false parity drift.
 *   - Snoozed alerts (`task` vs `snoozed`, `snoozed_until`, note count).
 *   - Ignored alerts (`ignored`, `ignore_reason`, `review_after_date`).
 *   - Actioned alerts (`accepted`).
 *
 * Persists a 21-day consecutive clean Europe/London day streak in
 * `system_config['pulse_alerts_burnin_telemetry']` to gate Stage 5 read cutover.
 *
 * Strictly server-only (`AGENTS.md` Rules 13, 15, 16).
 * ============================================================================
 */

import { getSupabaseAdmin, fetchAllPagedRows } from "./supabaseClient.js";
import { checkPulseAlertsSchemaStatus } from "./pulseAlertsSchemaStatus.js";
import {
  ALERTS_SHADOW_BURNIN_REQUIRED_DAYS,
  deriveAlertSubjectAndCondition,
} from "./relationalAlertsIdentityService.js";
import {
  getClientAlertsExecMode,
  loadClientAlertEntityLookups,
  mapLegacyStatusToPulseAlertStatus,
} from "./relationalAlertsService.js";
import { isActiveClientRow } from "../utils/helpers.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/alertsParityWatchdogService.js must never run in browser code."
  );
}

export const ALERTS_BURNIN_TELEMETRY_KEY = "pulse_alerts_burnin_telemetry";
export { ALERTS_SHADOW_BURNIN_REQUIRED_DAYS };

function getLondonDateStr_(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/London",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const m = Object.create(null);
  for (const p of parts) m[p.type] = p.value;
  return `${m.year}-${m.month}-${m.day}`;
}

function safeJsonParse_(raw, fallback = {}) {
  if (!raw) return fallback;
  if (typeof raw === "object") return raw;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function statusPriority_(pulseStatus) {
  if (pulseStatus === "ignored" || pulseStatus === "accepted" || pulseStatus === "snoozed") return 3;
  if (pulseStatus === "active" || pulseStatus === "pending_automation") return 2;
  return 1;
}

/**
 * Computes consecutive clean calendar days ending at the most recent recorded
 * clean date (resetting to 0 if the latest run had mismatches/errors).
 */
export function computeBurnInStreakSummary_(prevTelemetry = null, runOutcome = null, todayStr = getLondonDateStr_()) {
  const prevHistory = Array.isArray(prevTelemetry?.cleanDaysHistory)
    ? [...new Set(prevTelemetry.cleanDaysHistory.filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)))].sort()
    : [];

  let history = prevHistory;
  let lastRunStatus = prevTelemetry?.lastRunStatus || "never";
  let lastRunAt = prevTelemetry?.lastRunAt || null;
  let lastMismatches = Array.isArray(prevTelemetry?.lastMismatches) ? prevTelemetry.lastMismatches : [];

  if (runOutcome) {
    lastRunAt = runOutcome.evaluatedAt || new Date().toISOString();
    const hasShadowClients = Number(runOutcome.shadowClientsChecked || 0) > 0;
    const isClean =
      hasShadowClients &&
      Number(runOutcome.mismatchClientsCount || 0) === 0 &&
      Number(runOutcome.errorClientsCount || 0) === 0;

    if (!hasShadowClients) {
      lastRunStatus = "awaiting_shadow_clients";
      lastMismatches = [];
    } else if (isClean) {
      lastRunStatus = "clean";
      lastMismatches = [];
      if (!history.includes(todayStr)) {
        history = [...history, todayStr].sort();
      }
      if (history.length > 60) {
        history = history.slice(history.length - 60);
      }
    } else {
      lastRunStatus = "mismatch";
      lastMismatches = Array.isArray(runOutcome.sampleMismatches)
        ? runOutcome.sampleMismatches.slice(0, 10)
        : [];
      // Reset streak on any parity drift or runtime error
      history = [];
    }
  }

  let consecutiveCleanDays = 0;
  if (history.length > 0) {
    consecutiveCleanDays = 1;
    for (let i = history.length - 1; i > 0; i--) {
      const curMs = Date.parse(`${history[i]}T00:00:00Z`);
      const prevMs = Date.parse(`${history[i - 1]}T00:00:00Z`);
      const dayGap = Math.round((curMs - prevMs) / 86_400_000);
      if (dayGap === 1) consecutiveCleanDays++;
      else break;
    }
  }

  return {
    requiredCleanDays: ALERTS_SHADOW_BURNIN_REQUIRED_DAYS,
    consecutiveCleanDays,
    daysRemaining: Math.max(0, ALERTS_SHADOW_BURNIN_REQUIRED_DAYS - consecutiveCleanDays),
    readyForReadCutover: consecutiveCleanDays >= ALERTS_SHADOW_BURNIN_REQUIRED_DAYS,
    cleanDaysHistory: history,
    lastRunStatus,
    lastRunAt,
    lastMismatches,
  };
}

export async function getAlertsBurnInTelemetryStatus({ supabase: injectedSb = null } = {}) {
  const sb = injectedSb || getSupabaseAdmin();
  if (!sb) {
    return computeBurnInStreakSummary_(null, null);
  }
  try {
    const { data: row } = await sb
      .from("system_config")
      .select("value")
      .eq("key", ALERTS_BURNIN_TELEMETRY_KEY)
      .maybeSingle();
    return computeBurnInStreakSummary_(row?.value || null, null);
  } catch {
    return computeBurnInStreakSummary_(null, null);
  }
}

function buildCanonicalLegacyProjection_(clientRow, memRows = [], lookups = null) {
  const byKey = new Map();
  for (const r of memRows) {
    if (r.alert_type === "flag_cleared") continue;
    const snap = safeJsonParse_(r.data_snapshot, {});
    const status = mapLegacyStatusToPulseAlertStatus(r.status || "cached");
    const derived = deriveAlertSubjectAndCondition(
      {
        ...snap,
        clientName: clientRow.client_name,
        alertType: r.alert_type || snap.alertType || "",
        flagType: snap.flagType || r.alert_type || "",
        fingerprintHash: r.fingerprint_hash || "",
        alertSummary: r.alert_summary || "",
      },
      {
        clientId: clientRow.id,
        clientName: clientRow.client_name,
        alertTypeOverride: r.alert_type || "",
        categoryOverride: r.category || "",
        entityLookups: lookups,
      }
    );
    const key = `${derived.alertType}|${derived.subjectKey}`;
    const item = {
      key,
      alertType: derived.alertType,
      subjectKey: derived.subjectKey,
      status,
      ignoreReason: String(r.ignore_reason || "").trim(),
      reviewAfterDate: /^\d{4}-\d{2}-\d{2}$/.test(String(snap.reviewAfterDate || "").trim())
        ? String(snap.reviewAfterDate).trim()
        : "",
      snoozedUntil: snap.snoozedUntil ? Date.parse(String(snap.snoozedUntil)) : NaN,
      notesCount:
        (snap.taskNote ? 1 : 0) +
        (Array.isArray(snap.furtherNotes) ? snap.furtherNotes.length : 0),
      lastSeenMs: Date.parse(String(r.last_seen || "")) || 0,
    };
    const prev = byKey.get(key);
    if (!prev) {
      byKey.set(key, item);
    } else {
      const pDiff = statusPriority_(item.status) - statusPriority_(prev.status);
      if (pDiff > 0 || (pDiff === 0 && item.lastSeenMs >= prev.lastSeenMs)) {
        byKey.set(key, item);
      }
    }
  }
  return byKey;
}

function diffLegacyVsRelationalMaps_(legacyMap, pulseRows = []) {
  const relMap = new Map();
  let uncappedAdditionsCount = 0;

  for (const r of pulseRows) {
    if (r.beyond_legacy_grid_cap) {
      if (r.status === "active" || r.status === "snoozed") uncappedAdditionsCount++;
      continue;
    }
    const key = `${r.alert_type}|${r.subject_key}`;
    relMap.set(key, {
      key,
      alertType: r.alert_type,
      subjectKey: r.subject_key,
      status: r.status,
      ignoreReason: String(r.ignore_reason || "").trim(),
      reviewAfterDate: String(r.review_after_date || "").trim(),
      snoozedUntil: r.snoozed_until ? Date.parse(String(r.snoozed_until)) : NaN,
      notesCount:
        (r.task_note ? 1 : 0) +
        (Array.isArray(r.further_notes) ? r.further_notes.length : 0),
    });
  }

  const diffs = [];
  const trackableStatuses = new Set(["active", "pending_automation", "snoozed", "ignored", "accepted"]);

  const allKeys = new Set([...legacyMap.keys(), ...relMap.keys()]);
  for (const key of allKeys) {
    const leg = legacyMap.get(key) || null;
    const rel = relMap.get(key) || null;
    const legTracked = Boolean(leg && trackableStatuses.has(leg.status));
    const relTracked = Boolean(rel && trackableStatuses.has(rel.status));

    if (!legTracked && !relTracked) continue;

    if (legTracked && !relTracked) {
      diffs.push({
        kind: "missing_in_relational",
        key,
        alertType: leg.alertType,
        legacyStatus: leg.status,
        relationalStatus: rel?.status || "absent",
      });
      continue;
    }
    if (!legTracked && relTracked) {
      diffs.push({
        kind: "extra_in_relational",
        key,
        alertType: rel.alertType,
        legacyStatus: leg?.status || "absent",
        relationalStatus: rel.status,
      });
      continue;
    }
    if (leg.status !== rel.status) {
      diffs.push({
        kind: "status_mismatch",
        key,
        alertType: leg.alertType,
        legacyStatus: leg.status,
        relationalStatus: rel.status,
      });
      continue;
    }
    if (leg.status === "ignored" && (leg.ignoreReason !== rel.ignoreReason || leg.reviewAfterDate !== rel.reviewAfterDate)) {
      diffs.push({
        kind: "ignore_metadata_mismatch",
        key,
        alertType: leg.alertType,
        legacy: { ignoreReason: leg.ignoreReason, reviewAfterDate: leg.reviewAfterDate },
        relational: { ignoreReason: rel.ignoreReason, reviewAfterDate: rel.reviewAfterDate },
      });
      continue;
    }
    if (leg.status === "snoozed") {
      const legHasTs = Number.isFinite(leg.snoozedUntil);
      const relHasTs = Number.isFinite(rel.snoozedUntil);
      const tsMismatch =
        legHasTs !== relHasTs ||
        (legHasTs && relHasTs && Math.abs(leg.snoozedUntil - rel.snoozedUntil) > 60_000);
      if (tsMismatch || leg.notesCount !== rel.notesCount) {
        diffs.push({
          kind: "snooze_metadata_mismatch",
          key,
          alertType: leg.alertType,
          tsMismatch,
          legacyNotes: leg.notesCount,
          relationalNotes: rel.notesCount,
        });
      }
    }
  }

  return { diffs, uncappedAdditionsCount };
}

/**
 * Verifies read-only parity between legacy `alert_memory` and `public.pulse_alerts`.
 */
export async function verifyRelationalAlertsParity({
  clientName = null,
  onlyActive = true,
  supabase: injectedSb = null,
} = {}) {
  const sb = injectedSb || getSupabaseAdmin();
  if (!sb) throw new Error("Supabase is not configured.");

  const schema = await checkPulseAlertsSchemaStatus(sb);
  const burnInStatus = await getAlertsBurnInTelemetryStatus({ supabase: sb });

  const { data: allClients, error: clErr } = await fetchAllPagedRows(() =>
    sb
      .from("clients")
      .select("id, client_name, status, metadata")
      .order("client_name", { ascending: true })
  );
  if (clErr) throw new Error(`Failed loading clients: ${clErr.message}`);

  let targets = allClients || [];
  if (clientName) {
    targets = targets.filter(
      (c) => String(c.client_name || "").trim().toLowerCase() === String(clientName).trim().toLowerCase()
    );
  } else if (onlyActive) {
    targets = targets.filter(isActiveClientRow);
  }

  const results = [];
  for (const cl of targets) {
    const mode = getClientAlertsExecMode(cl);
    try {
      const { data: memRows } = await fetchAllPagedRows(() =>
        sb
          .from("alert_memory")
          .select(
            "id, fingerprint_hash, alert_type, client_name, alert_summary, status, ignore_reason, last_seen, data_snapshot, category"
          )
          .eq("client_name", cl.client_name)
          .order("id", { ascending: true })
      );
      const lookups = await loadClientAlertEntityLookups(sb, cl.id);
      const legacyMap = buildCanonicalLegacyProjection_(cl, memRows || [], lookups);

      if (!schema.alertsTableReady) {
        results.push({
          clientName: cl.client_name,
          mode,
          matched: true,
          preMigration: true,
          legacyAlertCount: legacyMap.size,
          relationalAlertCount: 0,
          uncappedAdditionsCount: 0,
          mismatchCount: 0,
          sampleMismatches: [],
          error: null,
        });
        continue;
      }

      const { data: pulseRows } = await fetchAllPagedRows(() =>
        sb
          .from("pulse_alerts")
          .select(
            "id, alert_type, subject_key, status, ignore_reason, review_after_date, snoozed_until, task_note, further_notes, beyond_legacy_grid_cap"
          )
          .eq("client_id", cl.id)
          .order("id", { ascending: true })
      );

      // Clients still in 'legacy' mode with 0 rows backfilled are reported as clean/pending rather than drifted
      if (mode === "legacy" && (!pulseRows || pulseRows.length === 0)) {
        results.push({
          clientName: cl.client_name,
          mode,
          matched: true,
          pendingShadowActivation: true,
          legacyAlertCount: legacyMap.size,
          relationalAlertCount: 0,
          uncappedAdditionsCount: 0,
          mismatchCount: 0,
          sampleMismatches: [],
          error: null,
        });
        continue;
      }

      const { diffs, uncappedAdditionsCount } = diffLegacyVsRelationalMaps_(legacyMap, pulseRows || []);
      results.push({
        clientName: cl.client_name,
        mode,
        matched: diffs.length === 0,
        legacyAlertCount: legacyMap.size,
        relationalAlertCount: (pulseRows || []).length,
        uncappedAdditionsCount,
        mismatchCount: diffs.length,
        sampleMismatches: diffs.slice(0, 10),
        error: null,
      });
    } catch (err) {
      results.push({
        clientName: cl.client_name,
        mode,
        matched: false,
        legacyAlertCount: 0,
        relationalAlertCount: 0,
        uncappedAdditionsCount: 0,
        mismatchCount: 1,
        sampleMismatches: [],
        error: err?.message || String(err),
      });
    }
  }

  const matchedClientsCount = results.filter((r) => r.matched && !r.error).length;
  const mismatchClientsCount = results.filter((r) => !r.matched && !r.error).length;
  const errorClientsCount = results.filter((r) => Boolean(r.error)).length;
  const shadowClientsChecked = results.filter(
    (r) => !r.preMigration && !r.pendingShadowActivation
  ).length;

  return {
    success: errorClientsCount === 0,
    schemaReady: schema.schemaReady,
    alertsTableReady: schema.alertsTableReady,
    shadowClientsChecked,
    burnInStatus,
    parityReport: {
      clientsChecked: results.length,
      matchedClientsCount,
      mismatchClientsCount,
      errorClientsCount,
      results,
    },
  };
}

/**
 * Runs read-only parity across active shadow/relational clients and updates the
 * 21-day burn-in streak inside `system_config['pulse_alerts_burnin_telemetry']`.
 */
export async function collectAndPersistAlertsBurnInTelemetry({
  triggerSource = "cron",
  supabase: injectedSb = null,
} = {}) {
  const sb = injectedSb || getSupabaseAdmin();
  if (!sb) throw new Error("Supabase is not configured.");

  const schema = await checkPulseAlertsSchemaStatus(sb);
  if (!schema.alertsTableReady) {
    return { skipped: true, reason: "schema_not_ready" };
  }

  const report = await verifyRelationalAlertsParity({ onlyActive: true, supabase: sb });
  const sampleMismatches = [];
  for (const r of report.parityReport.results || []) {
    if (!r.matched || r.error) {
      sampleMismatches.push({
        clientName: r.clientName,
        error: r.error || null,
        mismatchCount: r.mismatchCount,
        samples: (r.sampleMismatches || []).slice(0, 3),
      });
    }
  }

  const { data: prevRow } = await sb
    .from("system_config")
    .select("value")
    .eq("key", ALERTS_BURNIN_TELEMETRY_KEY)
    .maybeSingle();

  const nextTelemetry = computeBurnInStreakSummary_(prevRow?.value || null, {
    evaluatedAt: new Date().toISOString(),
    shadowClientsChecked: report.shadowClientsChecked,
    mismatchClientsCount: report.parityReport.mismatchClientsCount,
    errorClientsCount: report.parityReport.errorClientsCount,
    sampleMismatches,
  });

  await sb.from("system_config").upsert({
    key: ALERTS_BURNIN_TELEMETRY_KEY,
    value: {
      ...nextTelemetry,
      triggerSource,
      shadowClientsChecked: report.shadowClientsChecked,
    },
    description: "Tracks consecutive clean days for the 21-day relational pulse_alerts shadow burn-in",
    updated_by: "System (Alerts Watchdog)",
  });

  return {
    skipped: false,
    ...nextTelemetry,
    shadowClientsChecked: report.shadowClientsChecked,
    mismatchClientsCount: report.parityReport.mismatchClientsCount,
    errorClientsCount: report.parityReport.errorClientsCount,
  };
}
