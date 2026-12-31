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

import { getSharedMailTransporter } from "./mailTransport.js";
import { createHash } from "crypto";
import { SYSTEM_VERSION } from "../config/version.js";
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
import { isClientRecordInSetupMode } from "./masterSyncEngine.js";
import { logPmaActivity } from "./pmaLogger.js";
import { yieldIfInteractiveTrafficActive_ } from "./masterEngineRecomputeService.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/alertsParityWatchdogService.js must never run in browser code."
  );
}

export const ALERTS_BURNIN_TELEMETRY_KEY = "pulse_alerts_burnin_telemetry";
export { ALERTS_SHADOW_BURNIN_REQUIRED_DAYS };

const PARITY_EMAIL_REMINDER_COOLDOWN_MS = 6 * 3600 * 1000;
const RUNTIME_ERROR_EMAIL_COOLDOWN_MS = 30 * 60 * 1000;

function escapeHtml_(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function sha16_(str) {
  return createHash("sha256").update(String(str || "")).digest("hex").slice(0, 16);
}

function buildAlertsParityIncidentFingerprint_(sampleMismatches = []) {
  if (!Array.isArray(sampleMismatches) || sampleMismatches.length === 0) return "";
  const normalized = sampleMismatches
    .map((m) => ({
      clientName: String(m?.clientName || ""),
      error: m?.error ? String(m.error).slice(0, 200) : "",
      mismatchCount: Number(m?.mismatchCount || 0),
      samples: (Array.isArray(m?.samples) ? m.samples : [])
        .map((s) => `${s?.kind || ""}|${s?.key || ""}|${s?.legacyStatus || ""}|${s?.relationalStatus || ""}`)
        .sort(),
    }))
    .sort((a, b) => a.clientName.localeCompare(b.clientName));
  return sha16_(JSON.stringify(normalized));
}

function buildAlertsParityEmailHtml_({ title, intro, items = [], triggerSource = "", checkedAt = "", appUrl = "" }) {
  const rowsHtml = items.length > 0
    ? items
      .map((item) => {
        const heading = escapeHtml_(item.heading || "");
        const detail = escapeHtml_(item.detail || "");
        const accent = item.severity === "ok" ? "#059669" : "#b91c1c";
        return `
          <div style="background:#ffffff;border:1px solid #e5e7eb;border-left:4px solid ${accent};border-radius:6px;padding:12px 14px;margin-bottom:10px;">
            <div style="font-size:13px;font-weight:700;color:#111827;margin-bottom:4px;">${heading}</div>
            <div style="font-size:12px;color:#374151;line-height:1.45;white-space:pre-wrap;">${detail}</div>
          </div>`;
      })
      .join("")
    : "";

  const metaParts = [];
  if (triggerSource) metaParts.push(`Trigger: ${triggerSource}`);
  if (checkedAt) metaParts.push(checkedAt);

  return `
    <div style="font-family:'Kumbh Sans',-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;max-width:640px;margin:0 auto;background:#f9fafb;padding:24px;border-radius:10px;color:#1f2937;">
      <div style="background:#1a1a2e;color:#ffffff;padding:18px 24px;border-radius:8px 8px 0 0;">
        <div style="font-size:16px;font-weight:700;">${escapeHtml_(title)}</div>
        <div style="font-size:12px;color:#94a3b8;">${escapeHtml_(metaParts.join(" · "))}</div>
      </div>
      <div style="background:#f3f4f6;padding:20px 24px;border:1px solid #e5e7eb;border-top:none;">
        <p style="font-size:14px;color:#374151;line-height:1.5;margin-top:0;">${escapeHtml_(intro)}</p>
        ${rowsHtml}
        <div style="text-align:center;margin:24px 0 8px 0;">
          <a href="${escapeHtml_(appUrl)}/pma" target="_blank" style="background:#0066cc;color:#ffffff;text-decoration:none;font-weight:600;font-size:14px;padding:11px 24px;border-radius:6px;display:inline-block;">
            Open Pulse Management Area
          </a>
        </div>
      </div>
    </div>`;
}

async function sendAlertsParityEmail_({
  subject,
  text,
  html,
  recipientOverride = "",
  dryRunEmail = false,
  sendMailFn = null,
}) {
  if (dryRunEmail) return { emailed: false, reason: "dry_run" };
  const emailUser = process.env.PMA_EMAIL_USER || "pulse@pulsedashboard.co.uk";
  const emailPass = process.env.PMA_EMAIL_APP_PASSWORD;
  const recipient = String(
    recipientOverride || process.env.WATCHDOG_ALERT_EMAIL || process.env.DAILY_ALERTS_RECIPIENT || ""
  ).trim();

  if (typeof sendMailFn === "function") {
    await sendMailFn({
      from: `"Pulse" <${emailUser}>`,
      to: recipient || "watchdog@example.com",
      subject,
      text,
      html,
    });
    return { emailed: true };
  }

  if (!recipient || !emailPass) {
    console.warn("[alertsParityWatchdog] Skipping parity alert email (WATCHDOG_ALERT_EMAIL/DAILY_ALERTS_RECIPIENT or PMA_EMAIL_APP_PASSWORD not configured).");
    return { emailed: false, reason: "missing_config" };
  }

  const transporter = getSharedMailTransporter({ user: emailUser, pass: emailPass });
  await transporter.sendMail({
    from: `"Pulse" <${emailUser}>`,
    to: recipient,
    subject,
    text,
    html,
  });
  return { emailed: true };
}

function getAppBaseUrl_() {
  return String(process.env.APP_BASE_URL || "https://app.pulsedashboard.co.uk").replace(/\/+$/, "");
}

function formatMismatchSamplesText_(samples = []) {
  if (!Array.isArray(samples) || samples.length === 0) return "";
  return samples
    .slice(0, 5)
    .map((s) => {
      if (s?.kind === "status_mismatch" || s?.kind === "missing_in_relational" || s?.kind === "extra_in_relational") {
        return `  - ${s.kind}: ${s.key} (legacy=${s.legacyStatus}, relational=${s.relationalStatus})`;
      }
      if (s?.kind === "ignore_metadata_mismatch") {
        return `  - ${s.kind}: ${s.key} (legacy=${JSON.stringify(s.legacy)}, relational=${JSON.stringify(s.relational)})`;
      }
      if (s?.kind === "snooze_metadata_mismatch") {
        return `  - ${s.kind}: ${s.key} (tsMismatch=${Boolean(s.tsMismatch)}, legacyNotes=${s.legacyNotes}, relationalNotes=${s.relationalNotes})`;
      }
      return `  - ${s?.kind || "mismatch"}: ${s?.key || s?.alertType || ""}`;
    })
    .join("\n");
}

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

function shouldReplaceCanonicalAlert_(prev, next) {
  const isRevivedOverIgnored_ = (candidate, ignoredRow) =>
    ignoredRow.status === "ignored" &&
    (candidate.status === "active" ||
      candidate.status === "pending_automation" ||
      candidate.status === "snoozed") &&
    Boolean(candidate.hasPreviousIgnoreReason) &&
    Boolean(candidate.fingerprintHash && ignoredRow.fingerprintHash) &&
    candidate.fingerprintHash !== ignoredRow.fingerprintHash &&
    (candidate.lastSeenMs || 0) > (ignoredRow.lastSeenMs || 0);

  if (isRevivedOverIgnored_(next, prev)) return true;
  if (isRevivedOverIgnored_(prev, next)) return false;

  const isSticky = (x) =>
    x.status === "ignored" ||
    x.status === "snoozed" ||
    (x.status === "accepted" && Boolean(x.ignoreReason));
  const prevSticky = isSticky(prev);
  const nextSticky = isSticky(next);
  if (nextSticky !== prevSticky) return nextSticky;

  // Only allow newer auto_resolved to override an older orphaned v1 generic
  // ('invoice'/'crm'/'expense') accepted row; modern/proactive accepted rows
  // keep priority over auto_resolved per triageSweepService.js:4762.
  const isResolvedStatus = (x) =>
    x.status === "auto_resolved" || x.status === "snoozed_resolved";
  if (
    (prev.isLegacyGenericV1Accepted && isResolvedStatus(next)) ||
    (next.isLegacyGenericV1Accepted && isResolvedStatus(prev))
  ) {
    return (next.lastSeenMs || 0) >= (prev.lastSeenMs || 0);
  }

  const pDiff = statusPriority_(next.status) - statusPriority_(prev.status);
  return pDiff > 0 || (pDiff === 0 && (next.lastSeenMs || 0) >= (prev.lastSeenMs || 0));
}

function buildCanonicalLegacyProjection_(clientRow, memRows = [], lookups = null, pulseRows = []) {
  const pulseSubjectByTypeAndFp = new Map();
  const explicitAccInvNoKeys = new Set();
  const pulseSubjectByTypeAndInvNo = new Map();
  const registerFallbackInvNo_ = (alertType, rawRef, subjectKey) => {
    const cleanRef = String(rawRef ?? "").replace(/^'/, "").trim().toLowerCase().replace(/^#/, "");
    if (!cleanRef) return;
    const candidates = new Set([cleanRef]);
    const stripped = cleanRef.replace(/^[a-z]+-/i, "");
    if (stripped && stripped !== cleanRef) candidates.add(stripped);
    for (const c of candidates) {
      const k = `${alertType}|acc_inv_no:${c}`;
      if (explicitAccInvNoKeys.has(k)) continue;
      if (!pulseSubjectByTypeAndInvNo.has(k)) {
        pulseSubjectByTypeAndInvNo.set(k, subjectKey);
      } else if (pulseSubjectByTypeAndInvNo.get(k) !== subjectKey) {
        pulseSubjectByTypeAndInvNo.set(k, null);
      }
    }
  };
  for (const p of pulseRows || []) {
    if (p?.alert_type && p?.subject_key && String(p.subject_key).startsWith("acc_inv_no:")) {
      explicitAccInvNoKeys.add(`${p.alert_type}|${p.subject_key}`);
    }
  }
  for (const p of pulseRows || []) {
    if (p?.alert_type && p?.legacy_fingerprint_hash && p?.subject_key) {
      pulseSubjectByTypeAndFp.set(`${p.alert_type}|${p.legacy_fingerprint_hash}`, p.subject_key);
    }
    if (p?.alert_type && p?.subject_key && String(p.subject_key).startsWith("acc_inv:")) {
      const pl = p.payload && typeof p.payload === "object" ? p.payload : {};
      registerFallbackInvNo_(p.alert_type, pl.invoiceNo, p.subject_key);
      registerFallbackInvNo_(p.alert_type, pl.summary?.invoiceNo, p.subject_key);
      registerFallbackInvNo_(p.alert_type, pl.data?.accounting?.[5], p.subject_key);
      const sm = String(p.alert_summary || "").match(/^Invoice\s+([^\s•]+)\s+•/i);
      if (sm) registerFallbackInvNo_(p.alert_type, sm[1], p.subject_key);
    }
  }

  const byKey = new Map();
  for (const r of memRows) {
    if (r.alert_type === "flag_cleared") continue;
    const snap = safeJsonParse_(r.data_snapshot, {});
    if (snap?.beyondLegacyGridCap) continue;
    const status = mapLegacyStatusToPulseAlertStatus(r.status || "cached");
    const ignoreReason = String(r.ignore_reason || "").trim();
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
    let bridgedSubjectKey = r.fingerprint_hash
      ? pulseSubjectByTypeAndFp.get(`${derived.alertType}|${r.fingerprint_hash}`)
      : null;
    if (!bridgedSubjectKey && String(derived.subjectKey || "").startsWith("acc_inv_no:")) {
      bridgedSubjectKey = pulseSubjectByTypeAndInvNo.get(`${derived.alertType}|${derived.subjectKey}`) || null;
    }
    const effectiveSubjectKey = bridgedSubjectKey || derived.subjectKey;
    const key = `${derived.alertType}|${effectiveSubjectKey}`;
    const item = {
      key,
      alertType: derived.alertType,
      subjectKey: effectiveSubjectKey,
      status,
      ignoreReason,
      fingerprintHash: String(r.fingerprint_hash || "").trim(),
      hasPreviousIgnoreReason: Boolean(snap && typeof snap === "object" && snap.previousIgnoreReason),
      isLegacyGenericV1Accepted:
        ["invoice", "crm", "expense"].includes(String(r.alert_type || "").trim()) &&
        status === "accepted" &&
        !ignoreReason,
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
    if (!prev || shouldReplaceCanonicalAlert_(prev, item)) {
      byKey.set(key, item);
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
      wasAccepted: Boolean(r.was_accepted),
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
      // Orphaned v1 generic 'invoice'/'crm'/'expense' accepted rows cleanly auto-resolved in pulse_alerts
      if (leg.isLegacyGenericV1Accepted && rel?.status === "auto_resolved" && rel?.wasAccepted) {
        continue;
      }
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

  const [{ data: allClients, error: clErr }, { data: setupStateRows }] = await Promise.all([
    fetchAllPagedRows(() =>
      sb
        .from("clients")
        .select("id, client_name, normalized_key, status, metadata")
        .order("client_name", { ascending: true })
    ),
    sb.from("client_setup_state").select("normalized_key, setup_status"),
  ]);
  if (clErr) throw new Error(`Failed loading clients: ${clErr.message}`);
  const setupByKey = new Map();
  for (const s of setupStateRows || []) {
    const k = String(s?.normalized_key || "").trim().toLowerCase();
    if (k) setupByKey.set(k, s);
  }

  let targets = allClients || [];
  if (clientName) {
    targets = targets.filter(
      (c) => String(c.client_name || "").trim().toLowerCase() === String(clientName).trim().toLowerCase()
    );
  } else if (onlyActive) {
    targets = targets.filter((c) => {
      if (!isActiveClientRow(c)) return false;
      const nk = String(c?.normalized_key || c?.client_name || "").trim().toLowerCase();
      const altNk = nk.replace(/[^a-z0-9_-]/g, "_");
      return !isClientRecordInSetupMode(c, setupByKey.get(nk) || setupByKey.get(altNk) || null);
    });
  }

  const results = [];
  for (const cl of targets) {
    if (!clientName) {
      await yieldIfInteractiveTrafficActive_();
    }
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

      if (!schema.alertsTableReady) {
        const legacyMap = buildCanonicalLegacyProjection_(cl, memRows || [], lookups, []);
        results.push({
          clientId: cl.id,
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
            "id, alert_type, subject_key, legacy_fingerprint_hash, status, alert_summary, payload, ignore_reason, review_after_date, snoozed_until, task_note, further_notes, beyond_legacy_grid_cap, was_accepted"
          )
          .eq("client_id", cl.id)
          .order("id", { ascending: true })
      );
      const legacyMap = buildCanonicalLegacyProjection_(cl, memRows || [], lookups, pulseRows || []);

      // Clients still in 'legacy' mode with 0 rows backfilled are reported as clean/pending rather than drifted
      if (mode === "legacy" && (!pulseRows || pulseRows.length === 0)) {
        results.push({
          clientId: cl.id,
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
        clientId: cl.id,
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
        clientId: cl.id,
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
  recipientOverride = "",
  dryRunEmail = false,
  sendMailFn = null,
  precomputedReport = null,
} = {}) {
  const sb = injectedSb || getSupabaseAdmin();
  if (!sb) throw new Error("Supabase is not configured.");

  const schema = await checkPulseAlertsSchemaStatus(sb);
  if (!schema.alertsTableReady) {
    return { skipped: true, reason: "schema_not_ready" };
  }

  const report =
    precomputedReport && precomputedReport.parityReport
      ? precomputedReport
      : await verifyRelationalAlertsParity({ onlyActive: true, supabase: sb });
  const isTestParityClient_ = (name) => {
    const low = String(name || "").trim().toLowerCase();
    return low === "apptest" || low === "ayefour design" || low === "ayefour" || low.startsWith("apptest ");
  };
  const prodResults = (report.parityReport.results || []).filter((r) => !isTestParityClient_(r?.clientName));
  const shadowProdResults = prodResults.filter((r) => !r.preMigration && !r.pendingShadowActivation);
  const prodMismatchCount = shadowProdResults.filter((r) => !r.matched && !r.error).length;
  const prodErrorCount = shadowProdResults.filter((r) => Boolean(r.error)).length;
  const sampleMismatches = [];
  for (const r of shadowProdResults) {
    if (!r.matched || r.error) {
      sampleMismatches.push({
        clientName: r.clientName,
        error: r.error || null,
        mismatchCount: r.mismatchCount,
        samples: (r.sampleMismatches || []).slice(0, 5),
      });
    }
  }

  const { data: prevRow } = await sb
    .from("system_config")
    .select("value")
    .eq("key", ALERTS_BURNIN_TELEMETRY_KEY)
    .maybeSingle();
  const prevTelemetry = prevRow?.value && typeof prevRow.value === "object" ? prevRow.value : null;

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const appUrl = getAppBaseUrl_();

  const nextTelemetry = computeBurnInStreakSummary_(prevTelemetry, {
    evaluatedAt: nowIso,
    shadowClientsChecked: shadowProdResults.length,
    mismatchClientsCount: prodMismatchCount,
    errorClientsCount: prodErrorCount,
    sampleMismatches,
  });

  const failedCount = prodMismatchCount + prodErrorCount;
  const uncappedAdditionsTotal = shadowProdResults.reduce(
    (sum, r) => sum + (Number(r?.uncappedAdditionsCount) || 0),
    0
  );
  const schemaStatus = {
    alertsTableReady: Boolean(schema.alertsTableReady),
    clientsModeColReady: Boolean(schema.clientsModeColReady),
    cachedOptionsReady: Boolean(schema.cachedOptionsReady),
  };
  let cachedOptionsRowsTotal = 0;
  let semanticOptionRowsTotal = 0;
  if (schema.alertsTableReady && schema.cachedOptionsReady && shadowProdResults.length > 0) {
    try {
      const checkedClientIds = shadowProdResults
        .map((r) => r?.clientId)
        .filter(Boolean);
      const selectOpts = "cached_options_json";
      const pageSize = 1000;
      const rows = [];
      for (let from = 0; ; from += pageSize) {
        let q = sb
          .from("pulse_alerts")
          .select(selectOpts)
          .in("status", ["active", "pending_automation", "snoozed"]);
        if (checkedClientIds.length > 0) {
          q = q.in("client_id", checkedClientIds);
        }
        const { data, error } = await q.order("id", { ascending: true }).range(from, from + pageSize - 1);
        if (error || !Array.isArray(data) || data.length === 0) break;
        rows.push(...data);
        if (data.length < pageSize) break;
      }
      for (const r of rows) {
        const raw = typeof r?.cached_options_json === "string" ? r.cached_options_json.trim() : "";
        if (!raw) continue;
        cachedOptionsRowsTotal++;
        try {
          const parsed = JSON.parse(raw);
          if (Array.isArray(parsed) && parsed.some((o) => o && typeof o.semanticAction === "object" && o.semanticAction !== null)) {
            semanticOptionRowsTotal++;
          }
        } catch {
          // Corrupt cached_options_json is reported by systemHealthWatchdog Check 2d / #20
        }
      }
    } catch {
      // Non-fatal telemetry enrichment
    }
  }
  const incidentFingerprint =
    failedCount > 0 ? buildAlertsParityIncidentFingerprint_(sampleMismatches) : "";
  const prevFp = String(prevTelemetry?.activeIncidentFingerprint || "");
  const prevEmailAt = prevTelemetry?.lastAlertEmailSentAt || null;
  const prevEmailMs = prevEmailAt ? Date.parse(String(prevEmailAt)) : 0;

  let emailed = false;
  let emailSubject = "";
  let activeIncidentFingerprint = prevFp;
  let lastAlertEmailSentAt = prevEmailAt;

  if (failedCount > 0 && incidentFingerprint) {
    const isNewIncident = prevFp !== incidentFingerprint;
    const cooldownElapsed =
      !prevEmailMs || !Number.isFinite(prevEmailMs) || nowMs - prevEmailMs >= PARITY_EMAIL_REMINDER_COOLDOWN_MS;

    activeIncidentFingerprint = incidentFingerprint;
    if (isNewIncident || cooldownElapsed) {
      const hasRelReadChecked = shadowProdResults.some((r) => r.mode === "relational_read" || r.mode === "relational_only");
      const readModeNote = hasRelReadChecked
        ? "Live reads are served from relational pulse_alerts while legacy alert_memory continues running in parallel for discrepancy monitoring."
        : "The 21-day burn-in streak has been reset to 0. Live reads remain on legacy.";
      emailSubject = `Pulse alerts ${hasRelReadChecked ? "parity" : "shadow parity"}: ${failedCount} client ${failedCount === 1 ? "issue" : "issues"} detected`;
      const intro = `Parity verification between legacy alert memory and relational pulse_alerts reported issues for ${failedCount} client${failedCount === 1 ? "" : "s"}. ${readModeNote}`;
      const items = sampleMismatches.slice(0, 10).map((m) => ({
        severity: "error",
        heading: m.error
          ? `${m.clientName}: parity read error`
          : `${m.clientName}: ${m.mismatchCount} parity ${m.mismatchCount === 1 ? "mismatch" : "mismatches"}`,
        detail: m.error
          ? String(m.error)
          : formatMismatchSamplesText_(m.samples) || `${m.mismatchCount} mismatch(es) detected.`,
      }));
      const emailText =
        `${intro}\n\n` +
        items.map((it) => `- ${it.heading}\n${it.detail}`).join("\n\n") +
        `\n\nTrigger: ${triggerSource}\nChecked at: ${nowIso}\nOpen Pulse Management Area: ${appUrl}/pma`;
      const emailHtml = buildAlertsParityEmailHtml_({
        title: "Pulse alerts shadow parity alert",
        intro,
        items,
        triggerSource,
        checkedAt: nowIso,
        appUrl,
      });

      const sendRes = await sendAlertsParityEmail_({
        subject: emailSubject,
        text: emailText,
        html: emailHtml,
        recipientOverride,
        dryRunEmail,
        sendMailFn,
      }).catch((err) => {
        console.warn("[alertsParityWatchdog] Failed sending parity alert email:", err?.message || err);
        return { emailed: false, error: err?.message || String(err) };
      });

      if (sendRes.emailed) {
        emailed = true;
        lastAlertEmailSentAt = nowIso;
        await logPmaActivity({
          user: "Pulse System",
          action: "Alerts Shadow Parity Alert",
          summary: emailSubject,
          details: { triggerSource, checkedAt: nowIso, sampleMismatches: sampleMismatches.slice(0, 5) },
        }).catch(() => {});
      }
    }
  } else if (failedCount === 0 && shadowProdResults.length > 0) {
    if (prevFp && prevEmailAt) {
      const hasRelReadChecked = shadowProdResults.some((r) => r.mode === "relational_read" || r.mode === "relational_only");
      const recoveryNote = hasRelReadChecked
        ? "Live reads continue on relational pulse_alerts with legacy alert_memory running in parallel for discrepancy monitoring."
        : `The 21-day burn-in streak is now ${nextTelemetry.consecutiveCleanDays}/${nextTelemetry.requiredCleanDays} clean day(s).`;
      emailSubject = `Pulse alerts ${hasRelReadChecked ? "parity" : "shadow parity"}: all parity issues resolved`;
      const intro = `All ${shadowProdResults.length} active client(s) now match between legacy alert memory and relational pulse_alerts. ${recoveryNote}`;
      const emailText = `${intro}\n\nTrigger: ${triggerSource}\nChecked at: ${nowIso}\nOpen Pulse Management Area: ${appUrl}/pma`;
      const emailHtml = buildAlertsParityEmailHtml_({
        title: "Pulse alerts shadow parity recovered",
        intro,
        items: [
          {
            severity: "ok",
            heading: "All active shadow clients matched",
            detail: `Clients checked: ${shadowProdResults.length}. Mismatches: 0. Errors: 0. Schema 0062 cached options: ${schema.cachedOptionsReady ? "ready" : "fallback"}.`,
          },
        ],
        triggerSource,
        checkedAt: nowIso,
        appUrl,
      });

      const sendRes = await sendAlertsParityEmail_({
        subject: emailSubject,
        text: emailText,
        html: emailHtml,
        recipientOverride,
        dryRunEmail,
        sendMailFn,
      }).catch((err) => {
        console.warn("[alertsParityWatchdog] Failed sending parity recovery email:", err?.message || err);
        return { emailed: false, error: err?.message || String(err) };
      });
      if (sendRes.emailed) {
        emailed = true;
        await logPmaActivity({
          user: "Pulse System",
          action: "Alerts Shadow Parity Resolved",
          summary: emailSubject,
          details: { triggerSource, checkedAt: nowIso, shadowClientsChecked: shadowProdResults.length },
        }).catch(() => {});
      }
    }
    activeIncidentFingerprint = "";
    lastAlertEmailSentAt = null;
  }

  const { error: telErr } = await sb.from("system_config").upsert(
    {
      key: ALERTS_BURNIN_TELEMETRY_KEY,
      value: {
        ...nextTelemetry,
        triggerSource,
        shadowClientsChecked: shadowProdResults.length,
        uncappedAdditionsTotal,
        cachedOptionsRowsTotal,
        semanticOptionRowsTotal,
        schemaStatus,
        systemVersion: SYSTEM_VERSION,
        activeIncidentFingerprint,
        lastAlertEmailSentAt,
        lastRuntimeErrorFp: prevTelemetry?.lastRuntimeErrorFp || "",
        lastRuntimeErrorEmailAt: prevTelemetry?.lastRuntimeErrorEmailAt || null,
      },
      description: "Tracks consecutive clean days for the 21-day relational pulse_alerts shadow burn-in",
      updated_by: "System (Alerts Watchdog)",
    },
    { onConflict: "key" }
  );
  if (telErr) {
    throw new Error(`Failed persisting alerts burn-in telemetry: ${telErr.message}`);
  }

  return {
    skipped: false,
    ...nextTelemetry,
    shadowClientsChecked: shadowProdResults.length,
    uncappedAdditionsTotal,
    cachedOptionsRowsTotal,
    semanticOptionRowsTotal,
    schemaStatus,
    systemVersion: SYSTEM_VERSION,
    mismatchClientsCount: prodMismatchCount,
    errorClientsCount: prodErrorCount,
    emailed,
    emailSubject,
  };
}

/**
 * Records a shadow reconciliation or dual-write runtime error, resets the
 * 21-day burn-in streak, and sends a deduplicated immediate alert email
 * (30-minute cooldown per unique source/client/error).
 */
export async function notifyShadowAlertsRuntimeError({
  clientName = "",
  source = "shadow_sync",
  errorMessage = "",
  supabase: injectedSb = null,
  recipientOverride = "",
  dryRunEmail = false,
  sendMailFn = null,
} = {}) {
  try {
    const sb = injectedSb || getSupabaseAdmin();
    if (!sb) return { skipped: true, reason: "no_supabase" };

    const cleanClient = String(clientName || "").trim();
    const cleanSource = String(source || "shadow_sync").trim();
    const cleanError = String(errorMessage || "Unknown shadow alerts error").trim().slice(0, 500);
    const errFp = sha16_(`${cleanSource}|${cleanClient.toLowerCase()}|${cleanError}`);
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const appUrl = getAppBaseUrl_();

    const { data: prevRow } = await sb
      .from("system_config")
      .select("value")
      .eq("key", ALERTS_BURNIN_TELEMETRY_KEY)
      .maybeSingle();
    const prevTelemetry = prevRow?.value && typeof prevRow.value === "object" ? prevRow.value : null;

    const prevFp = String(prevTelemetry?.lastRuntimeErrorFp || "");
    const prevEmailMs = prevTelemetry?.lastRuntimeErrorEmailAt
      ? Date.parse(String(prevTelemetry.lastRuntimeErrorEmailAt))
      : 0;
    const cooldownElapsed =
      !prevEmailMs || !Number.isFinite(prevEmailMs) || nowMs - prevEmailMs >= RUNTIME_ERROR_EMAIL_COOLDOWN_MS;
    const shouldEmail = prevFp !== errFp || cooldownElapsed;

    const resetTelemetry = computeBurnInStreakSummary_(prevTelemetry, {
      evaluatedAt: nowIso,
      shadowClientsChecked: Math.max(1, Number(prevTelemetry?.shadowClientsChecked || 0)),
      mismatchClientsCount: 0,
      errorClientsCount: 1,
      sampleMismatches: [
        {
          clientName: cleanClient || "unknown",
          error: `[${cleanSource}] ${cleanError}`,
          mismatchCount: 1,
          samples: [],
        },
      ],
    });

    let emailed = false;
    let emailSubject = "";
    let lastRuntimeErrorEmailAt = prevTelemetry?.lastRuntimeErrorEmailAt || null;

    if (shouldEmail) {
      emailSubject = `Pulse alerts shadow sync error: ${cleanClient || cleanSource}`;
      const intro = `A shadow write or reconciliation error occurred while mirroring alert state into relational pulse_alerts. Live reads and legacy writes were not blocked, and the 21-day burn-in streak has been reset to 0.`;
      const emailText =
        `${intro}\n\n` +
        `Client: ${cleanClient || "N/A"}\n` +
        `Source: ${cleanSource}\n` +
        `Error: ${cleanError}\n` +
        `Time: ${nowIso}\n\n` +
        `Open Pulse Management Area: ${appUrl}/pma`;
      const emailHtml = buildAlertsParityEmailHtml_({
        title: "Pulse alerts shadow sync error",
        intro,
        items: [
          {
            severity: "error",
            heading: `${cleanClient || "Global"} (${cleanSource})`,
            detail: cleanError,
          },
        ],
        triggerSource: cleanSource,
        checkedAt: nowIso,
        appUrl,
      });

      const sendRes = await sendAlertsParityEmail_({
        subject: emailSubject,
        text: emailText,
        html: emailHtml,
        recipientOverride,
        dryRunEmail,
        sendMailFn,
      }).catch((err) => {
        console.warn("[notifyShadowAlertsRuntimeError] Failed sending email:", err?.message || err);
        return { emailed: false, error: err?.message || String(err) };
      });
      if (sendRes.emailed) {
        emailed = true;
        lastRuntimeErrorEmailAt = nowIso;
        await logPmaActivity({
          user: "Pulse System",
          action: "Alerts Shadow Sync Error",
          summary: emailSubject,
          details: { clientName: cleanClient, source: cleanSource, error: cleanError, at: nowIso },
        }).catch(() => {});
      }
    }

    const { error: telErr } = await sb.from("system_config").upsert(
      {
        key: ALERTS_BURNIN_TELEMETRY_KEY,
        value: {
          ...prevTelemetry,
          ...resetTelemetry,
          triggerSource: cleanSource,
          shadowClientsChecked: Number(prevTelemetry?.shadowClientsChecked || 0),
          activeIncidentFingerprint: prevTelemetry?.activeIncidentFingerprint || "",
          lastAlertEmailSentAt: prevTelemetry?.lastAlertEmailSentAt || null,
          lastRuntimeErrorFp: errFp,
          lastRuntimeErrorEmailAt,
        },
        description: "Tracks consecutive clean days for the 21-day relational pulse_alerts shadow burn-in",
        updated_by: "System (Alerts Watchdog)",
      },
      { onConflict: "key" }
    );
    if (telErr) {
      throw new Error(`Failed persisting alerts burn-in telemetry: ${telErr.message}`);
    }

    return { skipped: false, emailed, emailSubject };
  } catch (err) {
    console.warn("[notifyShadowAlertsRuntimeError] warning:", err?.message || err);
    return { skipped: true, error: err?.message || String(err) };
  }
}
