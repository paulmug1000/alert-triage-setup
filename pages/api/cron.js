/**
 * /api/cron.js
 * Background pre-computation endpoint for the Alert Triage System.
 *
 * Called by a Vercel cron trigger.
 * Re-written to use the unified 3-step alert pipeline.
 */

import { waitUntil } from "@vercel/functions";
import { runBackgroundTriageRefresh, getTriageRefreshStatus, getBaseUrlFromReq } from "../../services/triageEngine";
import { safeCompareSecret } from "../../services/authService";
import { getSupabaseAdmin } from "../../services/supabaseClient";
import { redisClient, ensureRedisConnected } from "../../services/redisClient";
import { getCanonicalAcSheetId } from "../../services/userPermissions";
import { runDailyAutoBackupSweep, getBackupPolicy } from "../../services/supabaseBackupService";
import { dispatchDueNativeMasterSyncs } from "../../services/masterSyncEngine";
import { getSheetsClient } from "../../services/sheetsClient";
import { sendDailyAlertsSummary, checkAndNotifyTabErrors, checkAndNotifyClientParity, runParityMonitorWorkerSuite } from "../../services/dailyAlertsNotifier";
import { warmAllClientsPortalHomeCache } from "../../services/portalDataService";
import { compactAlertMemory } from "../../services/alertMemory";
import { runScheduledSheetBridgeSweep } from "../../services/clientSheetBridgeService";
import { checkAndNotifySystemHealth, collectAndPersistSystemIntegrityTelemetry } from "../../services/systemHealthWatchdog";
import { collectAndPersistPhase9BurnInTelemetry, PHASE9_BURNIN_TELEMETRY_KEY } from "../../services/phase9BurnInWatchdogService";
import { collectAndPersistAlertsBurnInTelemetry } from "../../services/alertsParityWatchdogService";
import { syncAllExternalSheetLinks } from "../../services/externalSheetLinksService";
import { getGlobalExecutionControls } from "../../services/globalExecutionControlsService";
import { installApi500TelemetryHook } from "../../services/apiErrorTelemetryService";
import { checkPipelineSnapshotsSchemaStatus } from "../../services/pipelineSnapshotsSchemaStatus";
import {
  evaluateWeeklySnapshotDue,
  getLondonDateTimeParts,
  runWeeklyPipelineSnapshotSweep,
} from "../../services/pipelineSnapshotsService";
import { checkCashflowSnapshotsSchemaStatus } from "../../services/cashflowSnapshotsSchemaStatus";
import {
  evaluateMonthlyCashflowSnapshotDue,
  runMonthlyCashflowSnapshotSweep,
} from "../../services/cashflowSnapshotsService";
import {
  DEMO_CLIENTS_CONFIG_KEY,
  DEMO_CLIENTS_STATE_KEY,
  evaluateDemoRefreshDue,
  runScheduledDemoClientsCronSweep,
} from "../../services/demoClients/demoClientRefreshService";

export const config = {
  maxDuration: 300,
};

const ACTIVITY_CRON_LAST_KEY = "pulse:activity_feed:last_cron_refresh";
const TEN_MIN_HOUSEKEEPING_KEY = "pulse:cron:ten_min_housekeeping_last";
const PARITY_MONITOR_CRON_LAST_KEY = "pulse:cron:parity_monitor_last";
const PARITY_MONITOR_INFLIGHT_KEY = "pulse:cron:parity_monitor_inflight";
const PARITY_MONITOR_RETRY_COOLDOWN_KEY = "pulse:cron:parity_monitor_retry_cooldown";
const PARITY_MONITOR_DEFER_COUNT_KEY = "pulse:cron:parity_monitor_defer_count";
const PARITY_MONITOR_ISOLATED_QUIET_WAIT_MS = 90_000;
const PARITY_MONITOR_INLINE_QUIET_WAIT_MS = 20_000;
const PARITY_MONITOR_MAX_CONSECUTIVE_DEFERS = 2;
const PARITY_MONITOR_OVERDUE_PROCEED_MS = 110 * 60 * 1000;
const MASTER_SYNC_INFLIGHT_KEY = "pulse:cron:master_sync_inflight";
const SHEET_BRIDGE_INFLIGHT_KEY = "pulse:cron:sheet_bridge_inflight";
const INTEGRITY_CHECK_CRON_LAST_KEY = "pulse:cron:integrity_check_last";
const INTEGRITY_CHECK_INFLIGHT_KEY = "pulse:cron:integrity_check_inflight";
const PHASE9_BURNIN_CRON_LAST_KEY = "pulse:cron:phase9_burnin_last";
const PHASE9_BURNIN_INFLIGHT_KEY = "pulse:cron:phase9_burnin_inflight";
const EXTERNAL_SHEET_LINKS_CRON_LAST_KEY = "pulse:cron:external_sheet_links_last";
const EXTERNAL_SHEET_LINKS_INFLIGHT_KEY = "pulse:cron:external_sheet_links_inflight";
const DAILY_BACKUP_INFLIGHT_KEY = "pulse:cron:daily_backup_inflight";
const PIPELINE_SNAPSHOTS_INFLIGHT_KEY = "pulse:cron:pipeline_snapshots_inflight";
const PIPELINE_SNAPSHOTS_STATE_KEY = "weekly_pipeline_snapshot_state";
const CASHFLOW_SNAPSHOTS_INFLIGHT_KEY = "pulse:cron:cashflow_snapshots_inflight";
const CASHFLOW_SNAPSHOTS_STATE_KEY = "monthly_cashflow_snapshot_state";
const DEMO_REFRESH_INFLIGHT_KEY = "pulse:cron:demo_refresh_inflight";
const ALERTS_BURNIN_CRON_LAST_KEY = "pulse:cron:alerts_burnin_last";

function makeCronLockToken_(prefix = "cron") {
  return `${prefix}:${Date.now()}:${Math.random().toString(36).slice(2, 10)}`;
}

async function acquireCronInflightLock_(key, ttlSecs, tokenOverride = "") {
  await ensureRedisConnected().catch(() => { });
  if (!redisClient?.isOpen) return { acquired: true, token: "" };
  const token = tokenOverride || makeCronLockToken_();
  const res = await redisClient.set(key, token, { NX: true, EX: ttlSecs }).catch(() => null);
  return { acquired: res === "OK", token: res === "OK" ? token : "" };
}

async function releaseCronInflightLock_(key, token) {
  if (!key || !token) return;
  await ensureRedisConnected().catch(() => { });
  if (!redisClient?.isOpen) return;
  try {
    if (typeof redisClient.eval === "function") {
      await redisClient.eval(
        "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
        { keys: [key], arguments: [token] }
      );
    } else {
      const cur = await redisClient.get(key).catch(() => null);
      if (cur === token) {
        await redisClient.del(key).catch(() => { });
      }
    }
  } catch (_) { }
}

async function waitForMasterSyncQuietWindow_({ maxWaitMs = 25_000, pollMs = 2500 } = {}) {
  await ensureRedisConnected().catch(() => { });
  if (!redisClient?.isOpen) return;
  const deadline = Date.now() + Math.max(0, Number(maxWaitMs) || 25_000);
  while (Date.now() < deadline) {
    const syncActive = await redisClient.get(MASTER_SYNC_INFLIGHT_KEY).catch(() => null);
    if (!syncActive) break;
    const sleepMs = Math.min(Math.max(250, Number(pollMs) || 2500), Math.max(250, deadline - Date.now()));
    await new Promise((resolve) => setTimeout(resolve, sleepMs));
  }
}

async function waitForQuietWindowBeforeIntegrity_({ maxWaitMs = 15_000 } = {}) {
  await ensureRedisConnected().catch(() => { });
  if (!redisClient?.isOpen) return;
  const deadline = Date.now() + Math.max(0, Number(maxWaitMs) || 15_000);
  while (Date.now() < deadline) {
    const [syncActive, bridgeActive, parityActive] = await Promise.all([
      redisClient.get(MASTER_SYNC_INFLIGHT_KEY).catch(() => null),
      redisClient.get(SHEET_BRIDGE_INFLIGHT_KEY).catch(() => null),
      redisClient.get(PARITY_MONITOR_INFLIGHT_KEY).catch(() => null),
    ]);
    if (!syncActive && !bridgeActive && !parityActive) break;
    const sleepMs = Math.min(5000, Math.max(500, deadline - Date.now()));
    await new Promise((resolve) => setTimeout(resolve, sleepMs));
  }
}

export async function waitForQuietWindowBeforeParity_({
  startMs = Date.now(),
  skipWait = false,
  maxWaitMs = 20_000,
  initialSettleMs = 1500,
  postLockSettleMs = 2000,
  pollIntervalMs = 5000,
} = {}) {
  if (skipWait) return { quiet: true, waitedMs: 0, skippedWait: true };
  const safeStartMs = Number.isFinite(Number(startMs)) && Number(startMs) > 0 ? Number(startMs) : Date.now();
  const maxWaitCutoffMs = safeStartMs + Math.max(0, Number(maxWaitMs) || 20_000);
  const safeInitialSettleMs = Math.max(0, Number(initialSettleMs) || 0);
  const safePostLockSettleMs = Math.max(0, Number(postLockSettleMs) || 0);
  const safePollIntervalMs = Math.max(50, Number(pollIntervalMs) || 5000);
  const remainingInitial = safeInitialSettleMs - Math.max(0, Date.now() - safeStartMs);
  if (remainingInitial > 0) {
    await new Promise((resolve) => setTimeout(resolve, remainingInitial));
  }
  const sbSettle = getSupabaseAdmin();
  await ensureRedisConnected().catch(() => { });
  let sawActiveWork = false;
  let isQuiet = false;
  while (Date.now() < maxWaitCutoffMs) {
    const [syncActive, bridgeActive, activeSchedRes] = await Promise.all([
      redisClient?.isOpen ? redisClient.get(MASTER_SYNC_INFLIGHT_KEY).catch(() => null) : Promise.resolve(null),
      redisClient?.isOpen ? redisClient.get(SHEET_BRIDGE_INFLIGHT_KEY).catch(() => null) : Promise.resolve(null),
      sbSettle
        ? Promise.resolve(sbSettle.from("sync_schedules").select("client_name, flags")).catch(() => ({ data: [] }))
        : Promise.resolve({ data: [] }),
    ]);
    const nowPollMs = Date.now();
    const hasActiveTenantSeq = (activeSchedRes?.data || []).some((row) => {
      const since = row?.flags?.in_flight_since;
      if (!since) return false;
      const ms = Date.parse(String(since));
      return Number.isFinite(ms) && nowPollMs - ms >= 0 && nowPollMs - ms <= 300_000;
    });
    if (!syncActive && !bridgeActive && !hasActiveTenantSeq) {
      isQuiet = true;
      break;
    }
    sawActiveWork = true;
    const sleepMs = Math.min(safePollIntervalMs, Math.max(50, maxWaitCutoffMs - Date.now()));
    if (sleepMs <= 0) break;
    await new Promise((resolve) => setTimeout(resolve, sleepMs));
  }
  if (isQuiet && sawActiveWork && safePostLockSettleMs > 0 && Date.now() < maxWaitCutoffMs - safePostLockSettleMs) {
    await new Promise((resolve) => setTimeout(resolve, safePostLockSettleMs));
  }
  return { quiet: isQuiet, waitedMs: Math.max(0, Date.now() - safeStartMs) };
}

/**
 * Decide whether to defer an active-window parity monitor run or proceed under
 * anti-starvation safeguards (prevents indefinite deferral across busy 10-min ticks).
 * @param {{ quiet?: boolean, skipWait?: boolean, maxConsecutiveDefers?: number, overdueProceedMs?: number }} [opts]
 * @returns {Promise<{ shouldDefer: boolean, deferCount: number, forcedByAntiStarvation: boolean, reason: string }>}
 */
export async function evaluateParityDeferral_({
  quiet = true,
  skipWait = false,
  maxConsecutiveDefers = PARITY_MONITOR_MAX_CONSECUTIVE_DEFERS,
  overdueProceedMs = PARITY_MONITOR_OVERDUE_PROCEED_MS,
} = {}) {
  await ensureRedisConnected().catch(() => { });
  if (skipWait || quiet) {
    if (redisClient?.isOpen) {
      await redisClient.del(PARITY_MONITOR_DEFER_COUNT_KEY).catch(() => { });
    }
    return { shouldDefer: false, deferCount: 0, forcedByAntiStarvation: false, reason: skipWait ? "skip_wait" : "quiet" };
  }

  let overdueByTelemetry = false;
  try {
    const sb = getSupabaseAdmin();
    if (sb) {
      const { data: telRow } = await sb
        .from("system_config")
        .select("value")
        .eq("key", "parity_monitor_telemetry")
        .maybeSingle();
      const lastIso = telRow?.value?.lastCompletedAt || telRow?.value?.lastSuccessAt || null;
      const lastMs = lastIso ? Date.parse(String(lastIso)) : NaN;
      if (Number.isFinite(lastMs) && Date.now() - lastMs >= overdueProceedMs) {
        overdueByTelemetry = true;
      }
    }
  } catch {
    // Non-fatal: fall through to deferral counter
  }

  if (overdueByTelemetry) {
    if (redisClient?.isOpen) {
      await redisClient.del(PARITY_MONITOR_DEFER_COUNT_KEY).catch(() => { });
    }
    return { shouldDefer: false, deferCount: 0, forcedByAntiStarvation: true, reason: "overdue_telemetry" };
  }

  let deferCount = 0;
  if (redisClient?.isOpen) {
    try {
      const prevRaw = await redisClient.get(PARITY_MONITOR_DEFER_COUNT_KEY);
      const prevCount = Math.max(0, Number.parseInt(String(prevRaw || "0"), 10) || 0);
      deferCount = prevCount + 1;
      if (deferCount > maxConsecutiveDefers) {
        await redisClient.del(PARITY_MONITOR_DEFER_COUNT_KEY).catch(() => { });
        return { shouldDefer: false, deferCount, forcedByAntiStarvation: true, reason: "max_consecutive_defers" };
      }
      await redisClient.set(PARITY_MONITOR_DEFER_COUNT_KEY, String(deferCount), { EX: 7200 });
      return { shouldDefer: true, deferCount, forcedByAntiStarvation: false, reason: "busy_deferred" };
    } catch {
      return { shouldDefer: false, deferCount: 0, forcedByAntiStarvation: true, reason: "redis_error_proceed" };
    }
  }

  return { shouldDefer: false, deferCount: 0, forcedByAntiStarvation: true, reason: "redis_unavailable_proceed" };
}

export default async function handler(req, res) {
  installApi500TelemetryHook(req, res);
  if (req.method !== "POST" && req.method !== "GET") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  // Verify cron secret
  const cronSecret = process.env.CRON_SECRET?.trim();
  if (!cronSecret) {
    console.error("❌ Cron: CRON_SECRET is not configured on server");
    return res.status(500).json({ error: "Cron secret not configured on server" });
  }

  const authHeader = String(req.headers.authorization || "").trim();
  const headerSecret = String(req.headers["x-cron-secret"] || "").trim();
  const expectedBearer = `Bearer ${cronSecret}`;
  const providedSecret = String(req.body?.secret || headerSecret || authHeader || "").trim();

  if (
    !providedSecret ||
    (!safeCompareSecret(providedSecret, cronSecret) &&
      !safeCompareSecret(providedSecret, expectedBearer) &&
      (!headerSecret || !safeCompareSecret(headerSecret, cronSecret)))
  ) {
    console.error("❌ Cron: invalid or missing secret");
    return res.status(401).json({ error: "Unauthorised" });
  }

  const forceProactive = Boolean(req.body?.forceProactive === true || req.query?.forceProactive === "true");
  const forceAll = Boolean(req.body?.forceAll === true || req.query?.forceAll === "true");
  const triggerSource = String(req.body?.source || req.query?.source || "cron").trim();
  const bypassToken = String(
    req.headers["x-vercel-protection-bypass"] ||
    process.env.VERCEL_BYPASS_TOKEN ||
    process.env.VERCEL_AUTOMATION_BYPASS_SECRET ||
    ""
  ).trim();

  const onlyParityWorker = Boolean(
    req.body?.onlyParityWorker === true || req.query?.onlyParityWorker === "true"
  );
  if (onlyParityWorker) {
    const ALLOWED_GROUPS = new Set(["client_calc_part", "bridged_and_health", "relational_and_master"]);
    const suiteGroup = String(req.body?.suiteGroup || req.query?.suiteGroup || "").trim();
    if (!ALLOWED_GROUPS.has(suiteGroup)) {
      return res.status(400).json({ success: false, error: "Invalid parity suiteGroup" });
    }
    const rawClientNames = req.body?.clientNames ?? null;
    if (
      rawClientNames !== null &&
      (!Array.isArray(rawClientNames) ||
        rawClientNames.length > 50 ||
        rawClientNames.some((n) => typeof n !== "string" || n.length > 150))
    ) {
      return res.status(400).json({ success: false, error: "Invalid clientNames parameter" });
    }
    try {
      const data = await runParityMonitorWorkerSuite({
        suiteGroup,
        clientNames: rawClientNames,
        hasUnretiredClients: Boolean(req.body?.hasUnretiredClients),
        healStaleSheetRecalc: Boolean(req.body?.healStaleSheetRecalc),
        phaseFlags:
          req.body?.phaseFlags && typeof req.body.phaseFlags === "object" && !Array.isArray(req.body.phaseFlags)
            ? req.body.phaseFlags
            : {},
      });
      return res.status(200).json({ success: true, data });
    } catch (workerErr) {
      console.error(`❌ CRON (parity worker ${suiteGroup}) failed:`, workerErr?.message || workerErr);
      return res.status(500).json({ success: false, error: workerErr?.message || "Parity worker failed" });
    }
  }

  // Respond immediately so pg_net / cron never times out
  res.status(200).json({
    success: true,
    message: "Cron job started",
    source: triggerSource,
    forceProactive,
    forceAll,
  });

  const baseUrl = getBaseUrlFromReq(req);
  const acId = getCanonicalAcSheetId() || "12B2zv_2GVqFvjCECIPTF-CMzSwTAD3dZU-R5INy0X9M";
  const onlyParityMonitor = Boolean(
    req.body?.onlyParityMonitor === true || req.query?.onlyParityMonitor === "true"
  );
  const onlyMasterSync = Boolean(
    req.body?.onlyMasterSync === true || req.query?.onlyMasterSync === "true"
  );
  const onlySheetBridge = Boolean(
    req.body?.onlySheetBridge === true || req.query?.onlySheetBridge === "true"
  );
  const onlyIntegrityCheck = Boolean(
    req.body?.onlyIntegrityCheck === true || req.query?.onlyIntegrityCheck === "true"
  );
  const onlyPhase9BurnIn = Boolean(
    req.body?.onlyPhase9BurnIn === true || req.query?.onlyPhase9BurnIn === "true"
  );
  const onlyPipelineSnapshots = Boolean(
    req.body?.onlyPipelineSnapshots === true || req.query?.onlyPipelineSnapshots === "true"
  );
  const onlyCashflowSnapshots = Boolean(
    req.body?.onlyCashflowSnapshots === true || req.query?.onlyCashflowSnapshots === "true"
  );
  const onlyDemoRefresh = Boolean(
    req.body?.onlyDemoRefresh === true || req.query?.onlyDemoRefresh === "true"
  );
  const onlyAlertsParity = Boolean(
    req.body?.onlyAlertsParity === true || req.query?.onlyAlertsParity === "true"
  );
  const onlyDailyBackup = Boolean(
    req.body?.onlyDailyBackup === true || req.query?.onlyDailyBackup === "true"
  );
  const onlyExternalSheetLinks = Boolean(
    req.body?.onlyExternalSheetLinks === true || req.query?.onlyExternalSheetLinks === "true"
  );

  if (onlyDailyBackup) {
    let inflightLockToken = typeof req.body?.inflightLockToken === "string" ? req.body.inflightLockToken.trim() : "";
    const isolatedBackupTask = (async () => {
      try {
        if (!inflightLockToken && !forceAll) {
          const ownLock = await acquireCronInflightLock_(DAILY_BACKUP_INFLIGHT_KEY, 900);
          if (!ownLock.acquired) {
            console.log("CRON (isolated): Skipping daily backup sweep (another worker already holds DAILY_BACKUP_INFLIGHT_KEY).");
            return;
          }
          inflightLockToken = ownLock.token;
        }
        const backupRes = await runDailyAutoBackupSweep({
          force: forceAll,
          triggeredBy: `System (cron_isolated)`,
        });
        if (!backupRes?.skipped) {
          console.log(
            `CRON (isolated): Completed daily Supabase backup sweep (${backupRes.snapshotsCreated} created, ${backupRes.expiredSnapshotsPruned} expired pruned)`
          );
        }
      } catch (bkErr) {
        console.warn("CRON (isolated daily backup) warning:", bkErr?.message || bkErr);
      } finally {
        await releaseCronInflightLock_(DAILY_BACKUP_INFLIGHT_KEY, inflightLockToken);
      }
    })();
    waitUntil(isolatedBackupTask);
    return;
  }

  if (onlyExternalSheetLinks) {
    const skipExtWait = Boolean(
      forceAll ||
      req.body?.forceExternalSheetLinks === true ||
      req.query?.forceExternalSheetLinks === "true"
    );
    let inflightLockToken = typeof req.body?.inflightLockToken === "string" ? req.body.inflightLockToken.trim() : "";
    const isolatedExtTask = (async () => {
      try {
        if (!inflightLockToken && !skipExtWait) {
          const ownLock = await acquireCronInflightLock_(EXTERNAL_SHEET_LINKS_INFLIGHT_KEY, 240);
          if (!ownLock.acquired) {
            console.log("CRON (isolated): Skipping external Google Sheet links sync (another worker already holds EXTERNAL_SHEET_LINKS_INFLIGHT_KEY).");
            return;
          }
          inflightLockToken = ownLock.token;
        }
        const extControls = await getGlobalExecutionControls({ bypassCache: true });
        if (!extControls.automationsEnabled) {
          console.log("CRON (isolated): Skipping external Google Sheet links sync (global Automations toggle is off).");
          return;
        }
        if (!skipExtWait) {
          await waitForMasterSyncQuietWindow_({ maxWaitMs: 20_000 });
        }
        const extRes = await syncAllExternalSheetLinks();
        await ensureRedisConnected().catch(() => { });
        if (redisClient?.isOpen) {
          await redisClient
            .set(EXTERNAL_SHEET_LINKS_CRON_LAST_KEY, new Date().toISOString(), { EX: 3300 })
            .catch(() => { });
        }
        if ((extRes?.checked || 0) > 0) {
          console.log(
            `CRON (isolated): External Google Sheet links sync checked ${extRes.checked} field(s) (updated=${extRes.updated || 0}, errors=${extRes.errors || 0}).`
          );
        }
      } catch (extErr) {
        console.warn("CRON (isolated external sheet links) warning:", extErr?.message || extErr);
      } finally {
        await releaseCronInflightLock_(EXTERNAL_SHEET_LINKS_INFLIGHT_KEY, inflightLockToken);
      }
    })();
    waitUntil(isolatedExtTask);
    return;
  }

  if (onlyAlertsParity) {
    const skipAlertsParityWait = Boolean(
      req.body?.forceAlertsParity === true || req.query?.forceAlertsParity === "true"
    );
    const isolatedAlertsParityTask = (async () => {
      let alertsLockToken = "";
      let alertsLockHeld = false;
      try {
        const lockRes = await acquireCronInflightLock_("pma:cron:inflight:alerts_burnin", 330);
        if (!lockRes.acquired) {
          console.log("CRON (isolated): Skipping alerts shadow burn-in (another worker already holds lock).");
          return;
        }
        alertsLockHeld = Boolean(lockRes.token);
        alertsLockToken = lockRes.token;
        if (!skipAlertsParityWait) {
          await waitForQuietWindowBeforeIntegrity_({ maxWaitMs: 15_000 });
        }
        const resAlerts = /** @type {any} */ (await collectAndPersistAlertsBurnInTelemetry({ triggerSource: "cron_isolated" }));
        if (!resAlerts?.skipped) {
          await ensureRedisConnected().catch(() => { });
          if (redisClient?.isOpen) {
            await redisClient.set(ALERTS_BURNIN_CRON_LAST_KEY, new Date().toISOString(), { EX: 1800 }).catch(() => { });
          }
        }
        console.log(
          `CRON (isolated): Alerts shadow burn-in skipped=${Boolean(resAlerts?.skipped)} cleanDays=${resAlerts?.consecutiveCleanDays || 0}/${resAlerts?.requiredCleanDays || 21} shadowClients=${resAlerts?.shadowClientsChecked || 0} mismatches=${resAlerts?.mismatchClientsCount || 0}.`
        );
      } catch (apErr) {
        console.warn("⚠️ CRON (isolated alerts parity) warning:", apErr?.message || apErr);
      } finally {
        if (alertsLockHeld && alertsLockToken) {
          await releaseCronInflightLock_("pma:cron:inflight:alerts_burnin", alertsLockToken);
        }
      }
    })();
    waitUntil(isolatedAlertsParityTask);
    return;
  }

  if (onlyParityMonitor) {
    const parityStartMs = Number(req.body?.cronStartMs || req.query?.cronStartMs || 0) || Date.now();
    const skipWait = Boolean(req.body?.forceParityCheck === true || req.query?.forceParityCheck === "true");
    let inflightLockToken = typeof req.body?.inflightLockToken === "string" ? req.body.inflightLockToken.trim() : "";
    const isolatedParityTask = (async () => {
      try {
        if (!inflightLockToken && !skipWait) {
          const ownLock = await acquireCronInflightLock_(PARITY_MONITOR_INFLIGHT_KEY, 480);
          if (!ownLock.acquired) {
            console.log("CRON (isolated): Skipping parity monitor (another worker already holds PARITY_MONITOR_INFLIGHT_KEY).");
            return;
          }
          inflightLockToken = ownLock.token;
        }
        const quietRes = await waitForQuietWindowBeforeParity_({
          startMs: parityStartMs,
          skipWait,
          maxWaitMs: PARITY_MONITOR_ISOLATED_QUIET_WAIT_MS,
        });
        const deferDecision = await evaluateParityDeferral_({
          quiet: Boolean(quietRes?.quiet),
          skipWait,
        });
        if (deferDecision.shouldDefer) {
          console.log(
            `⏭️ CRON: Deferring parity monitor to next tick (sync/bridge remained active past 90s quiet window; deferral ${deferDecision.deferCount}/${PARITY_MONITOR_MAX_CONSECUTIVE_DEFERS}).`
          );
          return;
        }
        if (deferDecision.forcedByAntiStarvation) {
          console.log(
            `CRON (isolated): Proceeding with parity monitor despite active sync/bridge (anti-starvation: ${deferDecision.reason}).`
          );
        }
        const parityRes = await checkAndNotifyClientParity({
          triggerSource: "cron_isolated",
          baseUrl,
          cronSecret,
          bypassToken,
        });
        await ensureRedisConnected().catch(() => { });
        if (redisClient?.isOpen) {
          await redisClient
            .set(PARITY_MONITOR_CRON_LAST_KEY, new Date().toISOString(), { EX: 3300 })
            .catch(() => { });
        }
        console.log(
          `CRON (isolated): Parity monitor checked ${parityRes?.clientsChecked || 0} client(s) (mismatches=${parityRes?.mismatchClientsCount || 0}, errors=${parityRes?.errorClientsCount || 0}, emailed=${Boolean(parityRes?.emailed)}).`
        );
      } catch (err) {
        console.error("❌ CRON (isolated parity monitor) failed:", err.message);
        await ensureRedisConnected().catch(() => { });
        if (redisClient?.isOpen) {
          await redisClient
            .set(PARITY_MONITOR_RETRY_COOLDOWN_KEY, new Date().toISOString(), { EX: 900 })
            .catch(() => { });
        }
      } finally {
        await releaseCronInflightLock_(PARITY_MONITOR_INFLIGHT_KEY, inflightLockToken);
      }
    })();
    waitUntil(isolatedParityTask);
    return;
  }

  if (onlyMasterSync) {
    const isolatedMasterSyncTask = (async () => {
      let lockToken = "";
      let heldLock = false;
      try {
        const execControls = await getGlobalExecutionControls({ bypassCache: true });
        if (!execControls.automationsEnabled) {
          console.log("CRON (isolated): Skipping native master syncs (global Automations toggle is off).");
          return;
        }
        const lockRes = await acquireCronInflightLock_(MASTER_SYNC_INFLIGHT_KEY, 330);
        if (!lockRes.acquired) {
          console.log("CRON (isolated): Skipping native master syncs (another worker already holds MASTER_SYNC_INFLIGHT_KEY).");
          return;
        }
        heldLock = Boolean(lockRes.token);
        lockToken = lockRes.token;
        console.log("CRON (isolated): Checking and dispatching due native master syncs across all tenants...");
        const syncDispatchRes = await dispatchDueNativeMasterSyncs({
          baseUrl,
          cronSecret,
          bypassToken,
          maxConcurrency: 8,
        });
        console.log(`CRON (isolated): Completed dispatch of ${syncDispatchRes.dispatched} native sync sequence(s).`);
        if ((syncDispatchRes?.syncedClientNames?.length || 0) > 0) {
          await warmAllClientsPortalHomeCache({
            maxClientsPerRun: 150,
            minStaleAgeMs: 60 * 1000,
            onlyClientNames: syncDispatchRes.syncedClientNames,
          }).catch((wErr) => {
            console.warn("CRON (isolated master sync): Home cache re-warm warning:", wErr?.message || wErr);
          });
        }
      } catch (syncErr) {
        console.error("❌ CRON (isolated master sync) failed:", syncErr.message);
      } finally {
        if (heldLock && lockToken) {
          await releaseCronInflightLock_(MASTER_SYNC_INFLIGHT_KEY, lockToken);
        }
      }
    })();
    waitUntil(isolatedMasterSyncTask);
    return;
  }

  if (onlySheetBridge) {
    const isolatedBridgeTask = (async () => {
      let lockToken = "";
      let heldLock = false;
      try {
        const execControls = await getGlobalExecutionControls({ bypassCache: true });
        if (!execControls.automationsEnabled) {
          console.log("CRON (isolated): Skipping sheet bridge sweep (global Automations toggle is off).");
          return;
        }
        const lockRes = await acquireCronInflightLock_(SHEET_BRIDGE_INFLIGHT_KEY, 330);
        if (!lockRes.acquired) {
          console.log("CRON (isolated): Skipping sheet bridge sweep (another worker already holds SHEET_BRIDGE_INFLIGHT_KEY).");
          return;
        }
        heldLock = Boolean(lockRes.token);
        lockToken = lockRes.token;
        if (!forceAll) {
          await waitForMasterSyncQuietWindow_({ maxWaitMs: 20_000 });
        }
        const bridgeRes = await runScheduledSheetBridgeSweep();
        if (bridgeRes?.checked > 0) {
          console.log(`CRON (isolated): Checked ${bridgeRes.checked} synced client sheet bridge(s) (${bridgeRes.synced} synced).`);
        }
        if ((bridgeRes?.syncedClientNames?.length || 0) > 0) {
          await warmAllClientsPortalHomeCache({
            maxClientsPerRun: 150,
            minStaleAgeMs: 60 * 1000,
            onlyClientNames: bridgeRes.syncedClientNames,
          }).catch((wErr) => {
            console.warn("CRON (isolated sheet bridge): Home cache re-warm warning:", wErr?.message || wErr);
          });
        }
      } catch (bridgeErr) {
        console.warn("⚠️ CRON (isolated sheet bridge) warning:", bridgeErr.message);
      } finally {
        if (heldLock && lockToken) {
          await releaseCronInflightLock_(SHEET_BRIDGE_INFLIGHT_KEY, lockToken);
        }
      }
    })();
    waitUntil(isolatedBridgeTask);
    return;
  }

  if (onlyIntegrityCheck) {
    const skipIntegrityWait = Boolean(req.body?.forceIntegrityCheck === true || req.query?.forceIntegrityCheck === "true");
    let inflightLockToken = typeof req.body?.inflightLockToken === "string" ? req.body.inflightLockToken.trim() : "";
    const isolatedIntegrityTask = (async () => {
      try {
        if (!inflightLockToken && !skipIntegrityWait) {
          const ownLock = await acquireCronInflightLock_(INTEGRITY_CHECK_INFLIGHT_KEY, 300);
          if (!ownLock.acquired) {
            console.log("CRON (isolated): Skipping integrity check (another worker already holds INTEGRITY_CHECK_INFLIGHT_KEY).");
            return;
          }
          inflightLockToken = ownLock.token;
        }
        if (!skipIntegrityWait) {
          await waitForQuietWindowBeforeIntegrity_({ maxWaitMs: 15_000 });
        }
        const integrityRes = await collectAndPersistSystemIntegrityTelemetry();
        await ensureRedisConnected().catch(() => { });
        if (redisClient?.isOpen) {
          await redisClient
            .set(INTEGRITY_CHECK_CRON_LAST_KEY, new Date().toISOString(), { EX: 3300 })
            .catch(() => { });
        }
        console.log(
          `CRON (isolated): Integrity check evaluated ${integrityRes?.clientsEvaluated || 0} client(s) (bloated=${integrityRes?.bloatedClients?.length || 0}, drift=${integrityRes?.driftClients?.length || 0}, formulaErrors=${integrityRes?.criticalErrorClients?.length || 0}, wiped=${integrityRes?.wipedFormulaIssues?.length || 0}).`
        );
      } catch (intErr) {
        console.warn("⚠️ CRON (isolated integrity check) warning:", intErr?.message || intErr);
      } finally {
        await releaseCronInflightLock_(INTEGRITY_CHECK_INFLIGHT_KEY, inflightLockToken);
      }
    })();
    waitUntil(isolatedIntegrityTask);
    return;
  }

  if (onlyPhase9BurnIn) {
    const skipPhase9Wait = Boolean(
      req.body?.forcePhase9BurnIn === true || req.query?.forcePhase9BurnIn === "true"
    );
    let inflightLockToken = typeof req.body?.inflightLockToken === "string" ? req.body.inflightLockToken.trim() : "";
    const isolatedBurnInTask = (async () => {
      try {
        if (!inflightLockToken && !skipPhase9Wait) {
          const ownLock = await acquireCronInflightLock_(PHASE9_BURNIN_INFLIGHT_KEY, 1200);
          if (!ownLock.acquired) {
            console.log("CRON (isolated): Skipping Phase 9 burn-in parity (another worker already holds PHASE9_BURNIN_INFLIGHT_KEY).");
            return;
          }
          inflightLockToken = ownLock.token;
        }
        if (!skipPhase9Wait) {
          await waitForQuietWindowBeforeIntegrity_({ maxWaitMs: 15_000 });
        }
        const burnInRes = await collectAndPersistPhase9BurnInTelemetry();
        await ensureRedisConnected().catch(() => { });
        if (redisClient?.isOpen) {
          await redisClient
            .set(PHASE9_BURNIN_CRON_LAST_KEY, new Date().toISOString(), { EX: 72000 })
            .catch(() => { });
        }
        console.log(
          `CRON (isolated): Phase 9 burn-in parity completed in ${burnInRes?.durationMs || 0}ms (liveSheetsChecked=${burnInRes?.liveSheets?.clientsChecked || 0}, astShadowChecked=${burnInRes?.astShadow?.clientsChecked || 0}, productionDrifts=${burnInRes?.totalProductionDrifts || 0}).`
        );
      } catch (burnInErr) {
        console.warn("⚠️ CRON (isolated Phase 9 burn-in) warning:", burnInErr?.message || burnInErr);
      } finally {
        await releaseCronInflightLock_(PHASE9_BURNIN_INFLIGHT_KEY, inflightLockToken);
      }
    })();
    waitUntil(isolatedBurnInTask);
    return;
  }

  if (onlyPipelineSnapshots) {
    const captureSource = String(req.body?.captureSource || req.query?.captureSource || "weekly_cron").trim();
    const targetWeekStart = String(req.body?.weekStartDate || req.query?.weekStartDate || "").trim() || null;
    let inflightLockToken = typeof req.body?.inflightLockToken === "string" ? req.body.inflightLockToken.trim() : "";
    const isolatedSnapTask = (async () => {
      try {
        if (!inflightLockToken && !forceAll) {
          const ownLock = await acquireCronInflightLock_(PIPELINE_SNAPSHOTS_INFLIGHT_KEY, 900);
          if (!ownLock.acquired) {
            console.log("CRON (isolated): Skipping weekly pipeline snapshots (another worker already holds PIPELINE_SNAPSHOTS_INFLIGHT_KEY).");
            return;
          }
          inflightLockToken = ownLock.token;
        }
        const execControls = await getGlobalExecutionControls({ bypassCache: true });
        if (!execControls.automationsEnabled) {
          console.log("CRON (isolated): Skipping weekly pipeline snapshots (global Automations toggle is off).");
          return;
        }
        const sbSnap = getSupabaseAdmin();
        const snapRes = await runWeeklyPipelineSnapshotSweep({
          supabase: sbSnap,
          weekStartDate: targetWeekStart,
          captureSource,
          force: forceAll,
        });
        if (sbSnap && !snapRes?.skipped && (snapRes?.errors?.length || 0) === 0) {
          const { error: snapCfgErr } = await sbSnap.from("system_config").upsert({
            key: PIPELINE_SNAPSHOTS_STATE_KEY,
            value: {
              lastCapturedWeekStart: snapRes.weekStartDate,
              lastCapturedAt: new Date().toISOString(),
              clientsChecked: snapRes.clientsChecked || 0,
              snapshotsCaptured: snapRes.snapshotsCaptured || 0,
              skippedExisting: snapRes.skippedExisting || 0,
              source: captureSource,
            },
            description: "Tracks once-per-week Monday 02:00-04:00 UK open pipeline snapshot capture",
            updated_by: "System (Cron)",
          });
          if (snapCfgErr) console.warn("⚠️ CRON (isolated): Failed persisting pipeline snapshots state:", snapCfgErr.message);
        }
        console.log(
          `CRON (isolated): Weekly pipeline snapshot sweep week=${snapRes?.weekStartDate || ""} checked=${snapRes?.clientsChecked || 0} captured=${snapRes?.snapshotsCaptured || 0} skipped=${snapRes?.skippedExisting || 0} errors=${snapRes?.errors?.length || 0}.`
        );
      } catch (snapErr) {
        console.warn("⚠️ CRON (isolated pipeline snapshots) warning:", snapErr?.message || snapErr);
      } finally {
        await releaseCronInflightLock_(PIPELINE_SNAPSHOTS_INFLIGHT_KEY, inflightLockToken);
      }
    })();
    waitUntil(isolatedSnapTask);
    return;
  }

  if (onlyCashflowSnapshots) {
    const targetYm = String(req.body?.targetYm || req.query?.targetYm || "").trim();
    let inflightLockToken = typeof req.body?.inflightLockToken === "string" ? req.body.inflightLockToken.trim() : "";
    const isolatedCashSnapTask = (async () => {
      try {
        if (!inflightLockToken && !forceAll) {
          const ownLock = await acquireCronInflightLock_(CASHFLOW_SNAPSHOTS_INFLIGHT_KEY, 900);
          if (!ownLock.acquired) {
            console.log("CRON (isolated): Skipping monthly cashflow snapshots (another worker already holds CASHFLOW_SNAPSHOTS_INFLIGHT_KEY).");
            return;
          }
          inflightLockToken = ownLock.token;
        }
        const execControls = await getGlobalExecutionControls({ bypassCache: true });
        if (!execControls.automationsEnabled) {
          console.log("CRON (isolated): Skipping monthly cashflow snapshots (global Automations toggle is off).");
          return;
        }
        const sbCf = getSupabaseAdmin();
        const cfRes = await runMonthlyCashflowSnapshotSweep({
          supabase: sbCf,
          targetYm,
          capturedBy: "cron_month_start",
          force: forceAll,
        });
        if (sbCf && !cfRes?.skipped && (cfRes?.errors?.length || 0) === 0) {
          const { error: cfCfgErr } = await sbCf.from("system_config").upsert({
            key: CASHFLOW_SNAPSHOTS_STATE_KEY,
            value: {
              lastCapturedYm: cfRes.periodYm,
              lastCapturedAt: new Date().toISOString(),
              clientsChecked: cfRes.clientsChecked || 0,
              snapshotsCaptured: cfRes.snapshotsCaptured || 0,
              skippedExisting: cfRes.skippedExisting || 0,
              source: "cron_month_start",
            },
            description: "Tracks monthly start-of-month cashflow forecast snapshot capture (days 1-5 UK time)",
            updated_by: "System (Cron)",
          });
          if (cfCfgErr) console.warn("⚠️ CRON (isolated): Failed persisting cashflow snapshots state:", cfCfgErr.message);
        }
        console.log(
          `CRON (isolated): Monthly cashflow snapshot sweep ym=${cfRes?.periodYm || ""} checked=${cfRes?.clientsChecked || 0} captured=${cfRes?.snapshotsCaptured || 0} skipped=${cfRes?.skippedExisting || 0} errors=${cfRes?.errors?.length || 0}.`
        );
      } catch (cfErr) {
        console.warn("⚠️ CRON (isolated cashflow snapshots) warning:", cfErr?.message || cfErr);
      } finally {
        await releaseCronInflightLock_(CASHFLOW_SNAPSHOTS_INFLIGHT_KEY, inflightLockToken);
      }
    })();
    waitUntil(isolatedCashSnapTask);
    return;
  }

  if (onlyDemoRefresh) {
    let inflightLockToken = typeof req.body?.inflightLockToken === "string" ? req.body.inflightLockToken.trim() : "";
    const isolatedDemoTask = (async () => {
      try {
        if (!inflightLockToken && !forceAll) {
          const ownLock = await acquireCronInflightLock_(DEMO_REFRESH_INFLIGHT_KEY, 900);
          if (!ownLock.acquired) {
            console.log("CRON (isolated): Skipping demo client refresh (another worker already holds DEMO_REFRESH_INFLIGHT_KEY).");
            return;
          }
          inflightLockToken = ownLock.token;
        }
        const execControls = await getGlobalExecutionControls({ bypassCache: true });
        if (!execControls.automationsEnabled) {
          console.log("CRON (isolated): Skipping demo client refresh (global Automations toggle is off).");
          return;
        }
        const sbDemo = getSupabaseAdmin();
        const londonParts = getLondonDateTimeParts();
        const demoRes = await runScheduledDemoClientsCronSweep({
          supabase: sbDemo,
          londonParts,
          force: forceAll,
        });
        console.log(
          `CRON (isolated): Demo client refresh sweep reason=${demoRes?.reason || ""} ym=${demoRes?.currentYm || ""} results=${(demoRes?.results || []).length} errors=${(demoRes?.errors || []).length}.`
        );
      } catch (demoErr) {
        console.warn("⚠️ CRON (isolated demo client refresh) warning:", demoErr?.message || demoErr);
      } finally {
        await releaseCronInflightLock_(DEMO_REFRESH_INFLIGHT_KEY, inflightLockToken);
      }
    })();
    waitUntil(isolatedDemoTask);
    return;
  }

  // Run the pipeline in the background using Vercel Pro waitUntil
  const backgroundTask = (async () => {
    const cronStartMs = Date.now();
    console.log(`\n🕐 CRON (${triggerSource}): Starting background triage pipeline via runBackgroundTriageRefresh...`);
    try {
      // Fail-safe watchdog check runs FIRST (before recording the new webhook heartbeat)
      // so stalled cron gaps (>75m) are observed accurately before updating lastWebhookReceivedAt.
      try {
        const watchdogRes = await checkAndNotifySystemHealth();
        if (!watchdogRes.healthy) {
          console.warn(
            `⚠️ CRON Watchdog: ${watchdogRes.issues.length} active system issue(s) (emailed=${Boolean(watchdogRes.emailed)}).`
          );
        }
      } catch (wdErr) {
        console.warn("⚠️ CRON: Non-fatal error in checkAndNotifySystemHealth:", wdErr.message);
      }

      // Record webhook reception in Supabase system_config if configured
      try {
        const sb = getSupabaseAdmin();
        if (sb) {
          const { data: cfgRow } = await sb
            .from("system_config")
            .select("value, description")
            .eq("key", "supabase_cron_clock")
            .maybeSingle();
          if (cfgRow) {
            const { error: clockErr } = await sb.from("system_config").upsert({
              key: "supabase_cron_clock",
              value: {
                ...(cfgRow.value || {}),
                previousWebhookReceivedAt: cfgRow.value?.lastWebhookReceivedAt || null,
                lastWebhookReceivedAt: new Date().toISOString(),
                lastWebhookSource: triggerSource,
              },
              description: cfgRow.description || "Supabase pg_cron 30-minute wake-up clock configuration and telemetry",
              updated_by: "System (Cron)",
            });
            if (clockErr) console.warn("⚠️ CRON: Failed updating supabase_cron_clock:", clockErr.message);
          }
        }
      } catch (_) { }

      const execControls = await getGlobalExecutionControls({ bypassCache: true });

      const cronHeaders = {
        "Content-Type": "application/json",
        Authorization: `Bearer ${cronSecret}`,
        "x-cron-secret": cronSecret,
        ...(bypassToken ? { "x-vercel-protection-bypass": bypassToken } : {}),
      };

      // Dispatch due native master syncs in an isolated Lambda so slow bank reconciliations
      // never starve downstream alert sweeps, parity checks, or daily digests.
      if (!execControls.automationsEnabled) {
        console.log("CRON: Skipping scheduled automations (global Automations toggle is off).");
      } else {
        try {
          await ensureRedisConnected().catch(() => { });
          const alreadyInFlight = redisClient?.isOpen
            ? await redisClient.get(MASTER_SYNC_INFLIGHT_KEY).catch(() => null)
            : null;
          if (alreadyInFlight) {
            console.log("CRON: Skipping native master sync dispatch (isolated worker already in flight).");
          } else {
            let dispatchedIsolatedSync = false;
            try {
              const syncSelfRes = await fetch(`${baseUrl}/api/cron?onlyMasterSync=true`, {
                method: "POST",
                headers: cronHeaders,
                redirect: "manual",
                body: JSON.stringify({ onlyMasterSync: true, secret: cronSecret }),
              });
              if (syncSelfRes && syncSelfRes.ok) {
                dispatchedIsolatedSync = true;
                console.log("CRON: Dispatched isolated native master sync worker.");
              } else {
                console.warn(`⚠️ CRON: Isolated master sync dispatch returned HTTP ${syncSelfRes?.status}; falling back inline.`);
              }
            } catch (dispSyncErr) {
              console.warn(`⚠️ CRON: Isolated master sync self-dispatch failed (${dispSyncErr.message}); falling back inline.`);
            }
            if (!dispatchedIsolatedSync) {
              console.log("CRON: Running due native master sync dispatch inline...");
              const syncDispatchRes = await dispatchDueNativeMasterSyncs({
                baseUrl,
                cronSecret,
                bypassToken,
                maxConcurrency: 8,
              });
              console.log(`CRON: Completed inline dispatch of ${syncDispatchRes.dispatched} native sync sequence(s).`);
            }
          }
        } catch (syncErr) {
          console.warn("⚠️ CRON: Error in dispatchDueNativeMasterSyncs:", syncErr.message);
        }
      }

      let shouldRunTenMinHousekeeping = Boolean(
        forceProactive || forceAll || triggerSource === "supabase_manual_test"
      );
      if (!shouldRunTenMinHousekeeping) {
        try {
          if (!redisClient?.isOpen) await redisClient.connect().catch(() => { });
          if (redisClient?.isOpen) {
            const setRes = await redisClient.set(
              TEN_MIN_HOUSEKEEPING_KEY,
              new Date().toISOString(),
              { NX: true, EX: 555 }
            );
            shouldRunTenMinHousekeeping = setRes === "OK";
          } else {
            shouldRunTenMinHousekeeping = true;
          }
        } catch (_) {
          shouldRunTenMinHousekeeping = true;
        }
      }

      if (shouldRunTenMinHousekeeping) {
        const tenMinControls = await getGlobalExecutionControls({ bypassCache: true });

        // Dispatch sheet bridge sweep in an isolated Lambda so slow Google Sheet syncs never block alerts
        let bridgeFallbackNeeded = false;
        if (!tenMinControls.automationsEnabled) {
          console.log("CRON: Skipping sheet bridge sweep (global Automations toggle is off).");
        } else {
          try {
            const bridgeSelfRes = await fetch(`${baseUrl}/api/cron?onlySheetBridge=true`, {
              method: "POST",
              headers: cronHeaders,
              redirect: "manual",
              body: JSON.stringify({ onlySheetBridge: true, secret: cronSecret }),
            });
            if (!bridgeSelfRes || !bridgeSelfRes.ok) {
              console.warn(`⚠️ CRON: Isolated sheet bridge dispatch returned HTTP ${bridgeSelfRes?.status}; will fall back after alerts.`);
              bridgeFallbackNeeded = true;
            } else {
              console.log("CRON: Dispatched isolated sheet bridge sweep worker.");
            }
          } catch (dispBridgeErr) {
            console.warn(`⚠️ CRON: Isolated sheet bridge dispatch failed (${dispBridgeErr.message}); will fall back after alerts.`);
            bridgeFallbackNeeded = true;
          }
        }

        if (!tenMinControls.alertSweepsEnabled) {
          console.log("CRON: Skipping alert sweep pipeline (global Alert sweeps toggle is off).");
        } else {
          const currentStatus = await getTriageRefreshStatus().catch(() => null);
          const statusUpdatedMs = currentStatus?.updatedAt ? new Date(currentStatus.updatedAt).getTime() : NaN;
          const triageAlreadyRunning = Boolean(
            currentStatus &&
            currentStatus.status === "running" &&
            Number.isFinite(statusUpdatedMs) &&
            Date.now() - statusUpdatedMs <= 210_000
          );
          if (triageAlreadyRunning) {
            console.log("⏭️ CRON: Triage refresh is actively running; skipping overlapping triage run.");
          } else {
            if (!forceAll && !forceProactive) {
              await waitForMasterSyncQuietWindow_({ maxWaitMs: 25_000 });
            }
            await runBackgroundTriageRefresh({
              baseUrl,
              cronSecret,
              automationCommanderSheetId: acId,
              forceProactive,
              forceAll,
              bypassToken,
              chain: true,
            });
          }
        }

        if (bridgeFallbackNeeded && (await getGlobalExecutionControls({ bypassCache: true })).automationsEnabled) {
          let fallbackBridgeLock = { acquired: true, token: "" };
          try {
            fallbackBridgeLock = await acquireCronInflightLock_(SHEET_BRIDGE_INFLIGHT_KEY, 330);
            if (!fallbackBridgeLock.acquired) {
              console.log("CRON: Skipping sheet bridge fallback (another worker already holds SHEET_BRIDGE_INFLIGHT_KEY).");
            } else {
              const bridgeRes = await runScheduledSheetBridgeSweep();
              if (bridgeRes?.checked > 0) {
                console.log(`CRON: Fallback checked ${bridgeRes.checked} synced client sheet bridge(s) (${bridgeRes.synced} synced).`);
              }
            }
          } catch (bridgeErr) {
            console.warn("⚠️ CRON: Non-fatal error in runScheduledSheetBridgeSweep fallback:", bridgeErr.message);
          } finally {
            if (fallbackBridgeLock.token) {
              await releaseCronInflightLock_(SHEET_BRIDGE_INFLIGHT_KEY, fallbackBridgeLock.token);
            }
          }
        }
      } else {
        console.log("⏭️ CRON: Skipping 10-minute triage housekeeping (within cooldown window).");
      }

      // Refresh 30-day Activity Feed cache approximately once per hour
      try {
        if (!redisClient?.isOpen) await redisClient.connect().catch(() => { });
        const lastActRefresh = redisClient?.isOpen ? await redisClient.get(ACTIVITY_CRON_LAST_KEY).catch(() => null) : null;
        if (!lastActRefresh) {
          if (redisClient?.isOpen) {
            await redisClient.set(ACTIVITY_CRON_LAST_KEY, new Date().toISOString(), { EX: 3000 }).catch(() => { });
          }
          console.log("CRON: Refreshing hourly 30-day activity feed cache...");
          const actRes = await fetch(`${baseUrl}/api/triage`, {
            method: "POST",
            headers: cronHeaders,
            redirect: "manual",
            body: JSON.stringify({
              action: "get_activity",
              forceRefresh: true,
              includeRoutine: false,
              automationCommanderSheetId: acId,
              secret: cronSecret,
            }),
          });
          if (!actRes.ok) {
            console.warn(`⚠️ CRON: Activity feed refresh returned HTTP ${actRes.status}.`);
          }
        }
      } catch (actErr) {
        console.warn("⚠️ CRON: Non-fatal error refreshing activity feed:", actErr.message);
      }

      // Run hourly Supabase integrity telemetry check in an isolated Lambda (once per 55m)
      try {
        if (!redisClient?.isOpen) await redisClient.connect().catch(() => { });
        const forceIntegrityCheck = Boolean(req.body?.forceIntegrityCheck === true || req.query?.forceIntegrityCheck === "true");
        let shouldRunIntegrityCheck = forceIntegrityCheck;
        if (!shouldRunIntegrityCheck) {
          if (redisClient?.isOpen) {
            const lastIntegrityRun = await redisClient.get(INTEGRITY_CHECK_CRON_LAST_KEY).catch(() => null);
            shouldRunIntegrityCheck = !lastIntegrityRun;
          } else {
            shouldRunIntegrityCheck = true;
          }
        }
        if (shouldRunIntegrityCheck) {
          let integrityInflightAcquired = true;
          let integrityLockToken = "";
          if (!forceIntegrityCheck) {
            const lockRes = await acquireCronInflightLock_(INTEGRITY_CHECK_INFLIGHT_KEY, 300);
            integrityInflightAcquired = lockRes.acquired;
            integrityLockToken = lockRes.token;
          }
          if (integrityInflightAcquired) {
            let dispatchedIsolatedIntegrity = false;
            try {
              const dispRes = await fetch(`${baseUrl}/api/cron?onlyIntegrityCheck=true`, {
                method: "POST",
                headers: cronHeaders,
                redirect: "manual",
                body: JSON.stringify({
                  onlyIntegrityCheck: true,
                  forceIntegrityCheck,
                  ...(integrityLockToken ? { inflightLockToken: integrityLockToken } : {}),
                  secret: cronSecret,
                }),
              });
              if (dispRes && dispRes.ok) {
                dispatchedIsolatedIntegrity = true;
                console.log("CRON: Dispatched isolated hourly integrity check invocation.");
              } else {
                console.warn(`⚠️ CRON: Isolated integrity check dispatch returned HTTP ${dispRes?.status}; falling back inline.`);
              }
            } catch (dispErr) {
              console.warn(`⚠️ CRON: Isolated integrity check self-dispatch failed (${dispErr.message}); falling back inline.`);
            }
            if (!dispatchedIsolatedIntegrity) {
              try {
                if (!forceIntegrityCheck) {
                  await waitForQuietWindowBeforeIntegrity_({ maxWaitMs: 15_000 });
                }
                const integrityRes = await collectAndPersistSystemIntegrityTelemetry();
                if (redisClient?.isOpen) {
                  await redisClient
                    .set(INTEGRITY_CHECK_CRON_LAST_KEY, new Date().toISOString(), { EX: 3300 })
                    .catch(() => { });
                }
                console.log(
                  `CRON: Integrity check evaluated ${integrityRes?.clientsEvaluated || 0} client(s) (bloated=${integrityRes?.bloatedClients?.length || 0}, drift=${integrityRes?.driftClients?.length || 0}, formulaErrors=${integrityRes?.criticalErrorClients?.length || 0}, wiped=${integrityRes?.wipedFormulaIssues?.length || 0}).`
                );
              } finally {
                await releaseCronInflightLock_(INTEGRITY_CHECK_INFLIGHT_KEY, integrityLockToken);
              }
            }
          } else {
            console.log("⏭️ CRON: Hourly integrity check already in-flight; skipping overlapping trigger.");
          }
        }
      } catch (integrityErr) {
        console.warn("⚠️ CRON: Non-fatal error in hourly integrity check:", integrityErr.message);
      }

      // Auto-provision monthly Recon tabs once per day on or after 20th of the month (UK time)
      const currentDay = Number(
        new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", day: "numeric" }).format(new Date())
      );
      if (currentDay >= 20) {
        const reconControls = await getGlobalExecutionControls({ bypassCache: true });
        if (!reconControls.automationsEnabled) {
          console.log("CRON: Skipping daily Recon tabs auto-provisioning check (global Automations toggle is off).");
        } else {
          const ukDateStr = new Intl.DateTimeFormat("en-CA", {
            timeZone: "Europe/London",
            year: "numeric",
            month: "2-digit",
            day: "2-digit",
          }).format(new Date());
          let shouldProvisionToday = true;
          if (redisClient?.isOpen) {
            try {
              const setRes = await redisClient.set(`pulse:cron:recon_provision:${ukDateStr}`, "1", {
                NX: true,
                EX: 86400,
              });
              shouldProvisionToday = setRes === "OK";
            } catch (_) { }
          }
          if (shouldProvisionToday) {
            console.log(`CRON: Today is ${currentDay}th (>= 20th) - Running daily Recon tabs auto-provisioning check...`);
            try {
              const provRes = await fetch(`${baseUrl}/api/triage`, {
                method: "POST",
                headers: cronHeaders,
                redirect: "manual",
                body: JSON.stringify({ action: "auto_provision_recon_tabs", secret: cronSecret, automationCommanderSheetId: acId }),
              });
              if (!provRes.ok) {
                console.warn(`⚠️ CRON: Recon auto-provisioning returned HTTP ${provRes.status}.`);
              }
            } catch (tabErr) {
              console.warn("⚠️ CRON: Non-fatal error in auto_provision_recon_tabs:", tabErr.message);
            }
          }
        }
      }

      // Lazy-load Google Sheets client once for any remaining sheet-mode checks below
      const sheets = await getSheetsClient().catch(() => null);

      if (shouldRunTenMinHousekeeping) {
        // Pre-warm Pulse Home Page (payload + performance) caches across active clients in Redis
        try {
          const bgSheets = await getSheetsClient({ pool: "background" }).catch(() => sheets);
          const warmRes = await warmAllClientsPortalHomeCache({
            sheets: bgSheets,
            maxClientsPerRun: 150,
            minStaleAgeMs: 20 * 60 * 1000,
          });
          if (warmRes?.warmed > 0) {
            console.log(`CRON: Pre-warmed Pulse home cache for ${warmRes.warmed} client(s) (${warmRes.skipped} already fresh).`);
          }
        } catch (warmErr) {
          console.warn("⚠️ CRON: Non-fatal error pre-warming Pulse home cache:", warmErr.message);
        }

        // Check Confirmed/Pipeline (ErrorCheck!B3:B4) across active clients and notify once per incident window
        const tabErrControls = await getGlobalExecutionControls({ bypassCache: true });
        if (!tabErrControls.alertSweepsEnabled) {
          console.log("CRON: Skipping tab error alert check (global Alert sweeps toggle is off).");
        } else {
          try {
            const tabErrRes = await checkAndNotifyTabErrors({
              sheets,
              automationCommanderSheetId: acId,
            });
            if (tabErrRes?.emailed) {
              console.log(
                `📧 CRON: Sent tab error notification email for ${tabErrRes.errorDetails?.length || 0} client(s) across ${tabErrRes.checked} checked.`
              );
            }
          } catch (tabErrCheckErr) {
            console.warn("⚠️ CRON: Non-fatal error in checkAndNotifyTabErrors:", tabErrCheckErr.message);
          }
        }
      }

      // Send 5:00 AM UK daily alerts email digest once per UK calendar day
      try {
        const ukParts = new Intl.DateTimeFormat("en-GB", {
          timeZone: "Europe/London",
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
          hour: "2-digit",
          hourCycle: "h23",
        }).formatToParts(new Date());
        const ukMap = Object.fromEntries(ukParts.map((p) => [p.type, p.value]));
        const ukDateStr = `${ukMap.year}-${ukMap.month}-${ukMap.day}`;
        const ukHour = Number(ukMap.hour);

        if (ukHour >= 5) {
          const sbDaily = getSupabaseAdmin();
          let alreadySentToday = false;

          if (sbDaily) {
            const { data: stateRow } = await sbDaily
              .from("system_config")
              .select("value")
              .eq("key", "daily_alerts_email_state")
              .maybeSingle();
            if (stateRow?.value?.lastSentDate === ukDateStr) {
              alreadySentToday = true;
            }
          }

          if (!alreadySentToday) {
            let lockAcquired = true;
            const dailyLockKey = `pulse:cron:daily_alerts_lock:${ukDateStr}`;
            if (redisClient?.isOpen) {
              try {
                const locked = await redisClient.set(dailyLockKey, triggerSource, { NX: true, EX: 300 });
                if (!locked) lockAcquired = false;
              } catch (_) { }
            }

            if (lockAcquired) {
              const digestRes = await sendDailyAlertsSummary({
                sheets,
                automationCommanderSheetId: acId,
              });
              console.log(
                `📧 CRON: Daily alerts digest processed (sent: ${digestRes?.sentCount || 0}, skippedZero: ${digestRes?.skippedCount || 0})`
              );

              if (sbDaily && digestRes?.success) {
                const { error: dailyStateErr } = await sbDaily.from("system_config").upsert({
                  key: "daily_alerts_email_state",
                  value: {
                    lastSentDate: ukDateStr,
                    lastSentAt: new Date().toISOString(),
                    sentCount: digestRes.sentCount || 0,
                    skippedCount: digestRes.skippedCount || 0,
                    source: triggerSource,
                  },
                  description: "Tracks once-per-day 05:00 UK daily alerts summary email delivery",
                  updated_by: "System (Cron)",
                });
                if (dailyStateErr) console.error("❌ CRON: Failed persisting daily_alerts_email_state:", dailyStateErr.message);
              }
            }
          }
        }
      } catch (dailyErr) {
        console.warn("⚠️ CRON: Non-fatal error in daily alerts summary email:", dailyErr.message);
      }

      // Run automated daily Supabase workbook snapshot sweep in an isolated worker (once per UK calendar day)
      try {
        const ukDateBackupStr = new Intl.DateTimeFormat("en-CA", {
          timeZone: "Europe/London",
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
        }).format(new Date());
        const backupPolicy = await getBackupPolicy().catch(() => ({ autoDailyEnabled: true, lastDailyBackupDate: null }));
        const backupDue = Boolean(
          forceAll ||
          (backupPolicy?.autoDailyEnabled !== false && backupPolicy?.lastDailyBackupDate !== ukDateBackupStr)
        );
        if (backupDue) {
          let backupLockAcquired = true;
          let backupLockToken = "";
          if (!forceAll) {
            const lockRes = await acquireCronInflightLock_(DAILY_BACKUP_INFLIGHT_KEY, 900);
            backupLockAcquired = lockRes.acquired;
            backupLockToken = lockRes.token;
          }
          if (backupLockAcquired) {
            let dispatchedBackup = false;
            try {
              const bkDispRes = await fetch(`${baseUrl}/api/cron?onlyDailyBackup=true`, {
                method: "POST",
                headers: cronHeaders,
                redirect: "manual",
                body: JSON.stringify({
                  onlyDailyBackup: true,
                  forceAll,
                  ...(backupLockToken ? { inflightLockToken: backupLockToken } : {}),
                  secret: cronSecret,
                }),
              });
              if (bkDispRes && bkDispRes.ok) {
                dispatchedBackup = true;
                console.log(`CRON: Dispatched isolated daily Supabase backup sweep (${ukDateBackupStr}).`);
              } else {
                console.warn(`CRON: Isolated daily backup dispatch returned HTTP ${bkDispRes?.status}; falling back inline.`);
              }
            } catch (bkDispErr) {
              console.warn(`CRON: Isolated daily backup self-dispatch failed (${bkDispErr.message}); falling back inline.`);
            }
            if (!dispatchedBackup) {
              try {
                const backupRes = await runDailyAutoBackupSweep({
                  force: forceAll,
                  triggeredBy: `System (${triggerSource})`,
                });
                if (!backupRes?.skipped) {
                  console.log(
                    `CRON: Completed inline daily Supabase backup sweep (${backupRes.snapshotsCreated} created, ${backupRes.expiredSnapshotsPruned} expired pruned)`
                  );
                }
              } finally {
                await releaseCronInflightLock_(DAILY_BACKUP_INFLIGHT_KEY, backupLockToken);
              }
            }
          } else {
            console.log("CRON: Daily backup sweep already in-flight; skipping overlapping trigger.");
          }
        }
      } catch (bkErr) {
        console.warn("CRON: Non-fatal error in daily Supabase backup sweep:", bkErr.message);
      }

      // Dispatch isolated daily Phase 9 burn-in parity check (once per UK calendar day after 04:00 UK)
      try {
        const ukPartsBurnIn = new Intl.DateTimeFormat("en-GB", {
          timeZone: "Europe/London",
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
          hour: "2-digit",
          hourCycle: "h23",
        }).formatToParts(new Date());
        const ukMapBurnIn = Object.fromEntries(ukPartsBurnIn.map((p) => [p.type, p.value]));
        const ukDateBurnInStr = `${ukMapBurnIn.year}-${ukMapBurnIn.month}-${ukMapBurnIn.day}`;
        const ukHourBurnIn = Number(ukMapBurnIn.hour);

        if (ukHourBurnIn >= 4 || forceAll) {
          const sbBurnIn = getSupabaseAdmin();
          let alreadyRanToday = false;
          let allowPendingRetry = false;
          if (!forceAll && sbBurnIn) {
            const { data: burnInRow } = await sbBurnIn
              .from("system_config")
              .select("value")
              .eq("key", PHASE9_BURNIN_TELEMETRY_KEY)
              .maybeSingle();
            if (burnInRow?.value?.ukDateStr === ukDateBurnInStr) {
              const pendingCount = Number(burnInRow?.value?.liveSheets?.pendingBridgeClientsCount || 0);
              const retriesToday = Number(burnInRow?.value?.retryCountToday || 0);
              const checkedAtMs = Date.parse(burnInRow?.value?.checkedAt || "") || 0;
              if (pendingCount > 0 && retriesToday < 4 && Date.now() - checkedAtMs >= 30 * 60 * 1000) {
                allowPendingRetry = true;
              } else {
                alreadyRanToday = true;
              }
            }
          }
          if (!alreadyRanToday) {
            await ensureRedisConnected().catch(() => { });
            let burnInLockAcquired = true;
            let burnInLockToken = "";
            if (!forceAll) {
              const lastRunRedis = allowPendingRetry || !redisClient?.isOpen
                ? null
                : await redisClient.get(PHASE9_BURNIN_CRON_LAST_KEY).catch(() => null);
              if (lastRunRedis) {
                burnInLockAcquired = false;
              } else {
                const lockRes = await acquireCronInflightLock_(PHASE9_BURNIN_INFLIGHT_KEY, 1200);
                burnInLockAcquired = lockRes.acquired;
                burnInLockToken = lockRes.token;
              }
            }
            if (burnInLockAcquired) {
              try {
                const burnRes = await fetch(`${baseUrl}/api/cron?onlyPhase9BurnIn=true`, {
                  method: "POST",
                  headers: cronHeaders,
                  redirect: "manual",
                  body: JSON.stringify({
                    onlyPhase9BurnIn: true,
                    ...(burnInLockToken ? { inflightLockToken: burnInLockToken } : {}),
                    secret: cronSecret,
                  }),
                });
                if (burnRes && burnRes.ok) {
                  console.log(`CRON: Dispatched isolated daily Phase 9 burn-in parity worker (${ukDateBurnInStr}).`);
                } else {
                  console.warn(`⚠️ CRON: Isolated Phase 9 burn-in dispatch returned HTTP ${burnRes?.status}.`);
                  await releaseCronInflightLock_(PHASE9_BURNIN_INFLIGHT_KEY, burnInLockToken);
                }
              } catch (burnFetchErr) {
                await releaseCronInflightLock_(PHASE9_BURNIN_INFLIGHT_KEY, burnInLockToken);
                throw burnFetchErr;
              }
            }
          }
        }
      } catch (burnDispErr) {
        console.warn("⚠️ CRON: Non-fatal error dispatching Phase 9 burn-in worker:", burnDispErr.message);
      }

      // Weekly open pipeline snapshots: initial seed on first run after Migration 0049,
      // then every Monday 02:00-04:00 UK time (Europe/London) with automatic catch-up.
      try {
        const snapControls = await getGlobalExecutionControls({ bypassCache: true });
        if (!snapControls.automationsEnabled) {
          console.log("CRON: Skipping weekly pipeline snapshot sweep (global Automations toggle is off).");
        } else {
          const sbSnap = getSupabaseAdmin();
          const snapSchema = sbSnap ? await checkPipelineSnapshotsSchemaStatus(sbSnap) : { schemaReady: false };
          if (snapSchema.schemaReady) {
            const londonParts = getLondonDateTimeParts();
            const { data: stateRow } = await sbSnap
              .from("system_config")
              .select("value")
              .eq("key", PIPELINE_SNAPSHOTS_STATE_KEY)
              .maybeSingle();
            const dueCheck = evaluateWeeklySnapshotDue({
              londonParts,
              lastCapturedWeekStart: stateRow?.value?.lastCapturedWeekStart || "",
              force: forceAll,
            });
            if (dueCheck.due) {
              let snapLockAcquired = true;
              let snapLockToken = "";
              if (!forceAll) {
                const lockRes = await acquireCronInflightLock_(PIPELINE_SNAPSHOTS_INFLIGHT_KEY, 900);
                snapLockAcquired = lockRes.acquired;
                snapLockToken = lockRes.token;
              }
              if (snapLockAcquired) {
                let dispatchedSnap = false;
                try {
                  const snapRes = await fetch(`${baseUrl}/api/cron?onlyPipelineSnapshots=true`, {
                    method: "POST",
                    headers: cronHeaders,
                    redirect: "manual",
                    body: JSON.stringify({
                      onlyPipelineSnapshots: true,
                      weekStartDate: dueCheck.currentWeekMondayYmd,
                      captureSource: dueCheck.captureSource,
                      forceAll,
                      ...(snapLockToken ? { inflightLockToken: snapLockToken } : {}),
                      secret: cronSecret,
                    }),
                  });
                  if (snapRes && snapRes.ok) {
                    dispatchedSnap = true;
                    console.log(
                      `CRON: Dispatched isolated weekly pipeline snapshot sweep (week=${dueCheck.currentWeekMondayYmd}, reason=${dueCheck.reason}).`
                    );
                  } else {
                    console.warn(`⚠️ CRON: Isolated weekly pipeline snapshot dispatch returned HTTP ${snapRes?.status}; falling back inline.`);
                  }
                } catch (dispSnapErr) {
                  console.warn(`⚠️ CRON: Isolated weekly pipeline snapshot dispatch failed (${dispSnapErr.message}); falling back inline.`);
                }
                if (!dispatchedSnap) {
                  try {
                    const inlineSnapRes = await runWeeklyPipelineSnapshotSweep({
                      supabase: sbSnap,
                      weekStartDate: dueCheck.currentWeekMondayYmd,
                      captureSource: dueCheck.captureSource,
                      force: forceAll,
                    });
                    if (!inlineSnapRes?.skipped && (inlineSnapRes?.errors?.length || 0) === 0) {
                      const { error: snapCfgErr } = await sbSnap.from("system_config").upsert({
                        key: PIPELINE_SNAPSHOTS_STATE_KEY,
                        value: {
                          lastCapturedWeekStart: inlineSnapRes.weekStartDate,
                          lastCapturedAt: new Date().toISOString(),
                          clientsChecked: inlineSnapRes.clientsChecked || 0,
                          snapshotsCaptured: inlineSnapRes.snapshotsCaptured || 0,
                          skippedExisting: inlineSnapRes.skippedExisting || 0,
                          source: dueCheck.captureSource,
                        },
                        description: "Tracks once-per-week Monday 02:00-04:00 UK open pipeline snapshot capture",
                        updated_by: "System (Cron)",
                      });
                      if (snapCfgErr) console.warn("⚠️ CRON (inline): Failed persisting pipeline snapshots state:", snapCfgErr.message);
                    }
                  } finally {
                    await releaseCronInflightLock_(PIPELINE_SNAPSHOTS_INFLIGHT_KEY, snapLockToken);
                  }
                }
              }
            }
          }
        }
      } catch (snapDispErr) {
        console.warn("⚠️ CRON: Non-fatal error in weekly pipeline snapshot check:", snapDispErr.message);
      }

      // Monthly start-of-month cashflow forecast snapshots (days 1-5 UK time after 02:00)
      try {
        const cfSnapControls = await getGlobalExecutionControls({ bypassCache: true });
        if (!cfSnapControls.automationsEnabled) {
          console.log("CRON: Skipping monthly cashflow snapshot sweep (global Automations toggle is off).");
        } else {
          const sbCfSnap = getSupabaseAdmin();
          const cfSchema = sbCfSnap ? await checkCashflowSnapshotsSchemaStatus(sbCfSnap) : { schemaReady: false };
          if (cfSchema.schemaReady) {
            const londonParts = getLondonDateTimeParts();
            const { data: cfStateRow } = await sbCfSnap
              .from("system_config")
              .select("value")
              .eq("key", CASHFLOW_SNAPSHOTS_STATE_KEY)
              .maybeSingle();
            const cfDue = evaluateMonthlyCashflowSnapshotDue({
              londonParts,
              lastCapturedYm: cfStateRow?.value?.lastCapturedYm || "",
              force: forceAll,
            });
            if (cfDue.due) {
              let cfLockAcquired = true;
              let cfLockToken = "";
              if (!forceAll) {
                const lockRes = await acquireCronInflightLock_(CASHFLOW_SNAPSHOTS_INFLIGHT_KEY, 900);
                cfLockAcquired = lockRes.acquired;
                cfLockToken = lockRes.token;
              }
              if (cfLockAcquired) {
                let dispatchedCf = false;
                try {
                  const cfRes = await fetch(`${baseUrl}/api/cron?onlyCashflowSnapshots=true`, {
                    method: "POST",
                    headers: cronHeaders,
                    redirect: "manual",
                    body: JSON.stringify({
                      onlyCashflowSnapshots: true,
                      targetYm: cfDue.currentYm,
                      forceAll,
                      ...(cfLockToken ? { inflightLockToken: cfLockToken } : {}),
                      secret: cronSecret,
                    }),
                  });
                  if (cfRes && cfRes.ok) {
                    dispatchedCf = true;
                    console.log(
                      `CRON: Dispatched isolated monthly cashflow snapshot sweep (ym=${cfDue.currentYm}, reason=${cfDue.reason}).`
                    );
                  } else {
                    console.warn(`⚠️ CRON: Isolated monthly cashflow snapshot dispatch returned HTTP ${cfRes?.status}; falling back inline.`);
                  }
                } catch (dispCfErr) {
                  console.warn(`⚠️ CRON: Isolated monthly cashflow snapshot dispatch failed (${dispCfErr.message}); falling back inline.`);
                }
                if (!dispatchedCf) {
                  try {
                    const inlineCfRes = await runMonthlyCashflowSnapshotSweep({
                      supabase: sbCfSnap,
                      targetYm: cfDue.currentYm,
                      capturedBy: "cron_month_start",
                      force: forceAll,
                    });
                    if (!inlineCfRes?.skipped && (inlineCfRes?.errors?.length || 0) === 0) {
                      const { error: cfCfgErr } = await sbCfSnap.from("system_config").upsert({
                        key: CASHFLOW_SNAPSHOTS_STATE_KEY,
                        value: {
                          lastCapturedYm: inlineCfRes.periodYm,
                          lastCapturedAt: new Date().toISOString(),
                          clientsChecked: inlineCfRes.clientsChecked || 0,
                          snapshotsCaptured: inlineCfRes.snapshotsCaptured || 0,
                          skippedExisting: inlineCfRes.skippedExisting || 0,
                          source: "cron_month_start",
                        },
                        description: "Tracks monthly start-of-month cashflow forecast snapshot capture (days 1-5 UK time)",
                        updated_by: "System (Cron)",
                      });
                      if (cfCfgErr) console.warn("⚠️ CRON (inline): Failed persisting cashflow snapshots state:", cfCfgErr.message);
                    }
                  } finally {
                    await releaseCronInflightLock_(CASHFLOW_SNAPSHOTS_INFLIGHT_KEY, cfLockToken);
                  }
                }
              }
            }
          }
        }
      } catch (cfDispErr) {
        console.warn("⚠️ CRON: Non-fatal error in monthly cashflow snapshot check:", cfDispErr.message);
      }

      // Automated Demo Clients maintenance (1st of month closing balance, 4th of month roll-forward + catch-up)
      try {
        const demoControls = await getGlobalExecutionControls({ bypassCache: true });
        if (!demoControls.automationsEnabled) {
          console.log("CRON: Skipping demo clients scheduled refresh (global Automations toggle is off).");
        } else {
          const sbDemo = getSupabaseAdmin();
          if (sbDemo) {
            const londonParts = getLondonDateTimeParts();
            const [{ data: cfgRow }, { data: stateRow }] = await Promise.all([
              sbDemo.from("system_config").select("value").eq("key", DEMO_CLIENTS_CONFIG_KEY).maybeSingle(),
              sbDemo.from("system_config").select("value").eq("key", DEMO_CLIENTS_STATE_KEY).maybeSingle(),
            ]);
            const demoDue = evaluateDemoRefreshDue({
              config: cfgRow?.value,
              state: stateRow?.value,
              londonParts,
              force: forceAll,
            });
            if (demoDue.anyDue) {
              let demoLockAcquired = true;
              let demoLockToken = "";
              if (!forceAll) {
                const lockRes = await acquireCronInflightLock_(DEMO_REFRESH_INFLIGHT_KEY, 900);
                demoLockAcquired = lockRes.acquired;
                demoLockToken = lockRes.token;
              }
              if (demoLockAcquired) {
                let dispatchedDemo = false;
                try {
                  const demoRes = await fetch(`${baseUrl}/api/cron?onlyDemoRefresh=true`, {
                    method: "POST",
                    headers: cronHeaders,
                    redirect: "manual",
                    body: JSON.stringify({
                      onlyDemoRefresh: true,
                      forceAll,
                      ...(demoLockToken ? { inflightLockToken: demoLockToken } : {}),
                      secret: cronSecret,
                    }),
                  });
                  if (demoRes && demoRes.ok) {
                    dispatchedDemo = true;
                    console.log(
                      `CRON: Dispatched isolated demo client refresh (ym=${demoDue.currentYm}, reason=${demoDue.reason}).`
                    );
                  } else {
                    console.warn(`⚠️ CRON: Isolated demo client refresh dispatch returned HTTP ${demoRes?.status}; falling back inline.`);
                  }
                } catch (dispDemoErr) {
                  console.warn(`⚠️ CRON: Isolated demo client refresh dispatch failed (${dispDemoErr.message}); falling back inline.`);
                }
                if (!dispatchedDemo) {
                  try {
                    await runScheduledDemoClientsCronSweep({
                      supabase: sbDemo,
                      londonParts,
                      force: forceAll,
                    });
                  } finally {
                    await releaseCronInflightLock_(DEMO_REFRESH_INFLIGHT_KEY, demoLockToken);
                  }
                }
              }
            }
          }
        }
      } catch (demoDispErr) {
        console.warn("⚠️ CRON: Non-fatal error in demo clients scheduled refresh check:", demoDispErr.message);
      }

      // Run automated daily retention sweep once per UK calendar day (after 03:00 UK):
      // - Prunes `activity_logs` older than 180 days (UI feeds read 30 days)
      // - Compacts `alert_memory` (prunes stale cached/resolved/superseded fingerprints & strips old options JSON)
      try {
        const ukPartsRet = new Intl.DateTimeFormat("en-GB", {
          timeZone: "Europe/London",
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
          hour: "2-digit",
          hourCycle: "h23",
        }).formatToParts(new Date());
        const ukMapRet = Object.fromEntries(ukPartsRet.map((p) => [p.type, p.value]));
        const ukDateRetStr = `${ukMapRet.year}-${ukMapRet.month}-${ukMapRet.day}`;
        const ukHourRet = Number(ukMapRet.hour);

        if (ukHourRet >= 3) {
          const sbRetention = getSupabaseAdmin();
          let alreadyCleanedToday = false;

          if (sbRetention) {
            const { data: retRow } = await sbRetention
              .from("system_config")
              .select("value")
              .eq("key", "daily_log_retention_state")
              .maybeSingle();
            if (retRow?.value?.lastRunDate === ukDateRetStr) {
              alreadyCleanedToday = true;
            }
          }

          if (!alreadyCleanedToday) {
            let retLockAcquired = true;
            const retLockKey = `pulse:cron:daily_retention_lock:${ukDateRetStr}`;
            if (redisClient?.isOpen) {
              try {
                const locked = await redisClient.set(retLockKey, triggerSource, { NX: true, EX: 300 });
                if (!locked) retLockAcquired = false;
              } catch (_) { }
            }

            if (retLockAcquired) {
              let prunedActivityLogs = 0;
              let prunedAutomationLogs = 0;
              let prunedAiUsageLogs = 0;
              if (sbRetention) {
                const cutoff180d = new Date(Date.now() - 180 * 86400000).toISOString();
                const { count, error: actDelErr } = await sbRetention
                  .from("activity_logs")
                  .delete({ count: "exact" })
                  .lt("logged_at", cutoff180d);
                if (actDelErr) {
                  console.warn("CRON: activity_logs retention prune warning:", actDelErr.message);
                } else {
                  prunedActivityLogs = count || 0;
                }

                const { count: autoLogCount, error: autoDelErr } = await sbRetention
                  .from("pulse_automation_logs")
                  .delete({ count: "exact" })
                  .lt("logged_at", cutoff180d);
                if (autoDelErr) {
                  const msg = String(autoDelErr.message || "");
                  const code = String(autoDelErr.code || "");
                  if (code !== "42P01" && code !== "PGRST205" && !/does not exist|schema cache/i.test(msg)) {
                    console.warn("CRON: pulse_automation_logs retention prune warning:", autoDelErr.message);
                  }
                } else {
                  prunedAutomationLogs = autoLogCount || 0;
                }

                const cutoff365d = new Date(Date.now() - 365 * 86400000).toISOString();
                const { count: aiCount, error: aiDelErr } = await sbRetention
                  .from("ai_usage_logs")
                  .delete({ count: "exact" })
                  .lt("created_at", cutoff365d);
                if (aiDelErr) {
                  const msg = String(aiDelErr.message || "");
                  const code = String(aiDelErr.code || "");
                  if (code !== "42P01" && code !== "PGRST205" && !/does not exist|schema cache/i.test(msg)) {
                    console.warn("CRON: ai_usage_logs retention prune warning:", aiDelErr.message);
                  }
                } else {
                  prunedAiUsageLogs = aiCount || 0;
                }
              }

              const compactRes = /** @type {any} */ (await compactAlertMemory(sheets, acId).catch((err) => {
                console.warn("CRON: compactAlertMemory retention warning:", err.message);
                return { originalRows: 0, keptRows: 0, prunedRows: 0, optionsClearedCount: 0 };
              }));

              if (sbRetention) {
                const { error: retStateErr } = await sbRetention.from("system_config").upsert({
                  key: "daily_log_retention_state",
                  value: {
                    lastRunDate: ukDateRetStr,
                    lastRunAt: new Date().toISOString(),
                    prunedActivityLogs,
                    prunedAutomationLogs,
                    prunedAiUsageLogs,
                    alertMemoryOriginalRows: compactRes?.originalRows || 0,
                    alertMemoryKeptRows: compactRes?.keptRows || 0,
                    alertMemoryPrunedRows: compactRes?.prunedRows || 0,
                    alertMemoryOptionsCleared: compactRes?.optionsClearedCount || 0,
                    pulseAlertsPrunedRows: compactRes?.pulseAlertsCompact?.prunedRows || 0,
                    pulseAlertsOptionsCleared: compactRes?.pulseAlertsCompact?.optionsClearedCount || 0,
                    source: triggerSource,
                  },
                  description: "Tracks once-per-day activity_logs (180d), pulse_automation_logs (180d), alert_memory, and pulse_alerts retention sweep",
                  updated_by: "System (Cron)",
                });
                if (retStateErr) console.warn("⚠️ CRON: Failed persisting daily_log_retention_state:", retStateErr.message);
              }

              console.log(
                `🧹 CRON: Daily retention sweep completed (${prunedActivityLogs} activity_logs >180d pruned; ${prunedAutomationLogs} pulse_automation_logs >180d pruned; alert_memory ${compactRes?.prunedRows || 0} pruned / ${compactRes?.keptRows || 0} kept; pulse_alerts ${compactRes?.pulseAlertsCompact?.prunedRows || 0} pruned / ${compactRes?.pulseAlertsCompact?.optionsClearedCount || 0} opts cleared)`
              );
            }
          }
        }
      } catch (retErr) {
        console.warn("⚠️ CRON: Non-fatal error in daily retention sweep:", retErr.message);
      }

      // Run hourly External Google Sheet links sync across active clients (once per 55m)
      try {
        const extControls = await getGlobalExecutionControls({ bypassCache: true });
        if (!extControls.automationsEnabled) {
          console.log("CRON: Skipping external Google Sheet links sync (global Automations toggle is off).");
        } else {
          await ensureRedisConnected().catch(() => { });
          let shouldRunExtSheetSync = Boolean(forceAll);
          if (!shouldRunExtSheetSync) {
            if (redisClient?.isOpen) {
              const lastExtRun = await redisClient.get(EXTERNAL_SHEET_LINKS_CRON_LAST_KEY).catch(() => null);
              shouldRunExtSheetSync = !lastExtRun;
            } else {
              shouldRunExtSheetSync = true;
            }
          }
          if (shouldRunExtSheetSync) {
            let extLockAcquired = true;
            let extLockToken = "";
            if (!forceAll) {
              const lockRes = await acquireCronInflightLock_(EXTERNAL_SHEET_LINKS_INFLIGHT_KEY, 240);
              extLockAcquired = lockRes.acquired;
              extLockToken = lockRes.token;
            }
            if (extLockAcquired) {
              let dispatchedExt = false;
              try {
                const extDispRes = await fetch(`${baseUrl}/api/cron?onlyExternalSheetLinks=true`, {
                  method: "POST",
                  headers: cronHeaders,
                  redirect: "manual",
                  body: JSON.stringify({
                    onlyExternalSheetLinks: true,
                    ...(extLockToken ? { inflightLockToken: extLockToken } : {}),
                    secret: cronSecret,
                  }),
                });
                if (extDispRes && extDispRes.ok) {
                  dispatchedExt = true;
                  console.log("CRON: Dispatched isolated external Google Sheet links sync worker.");
                } else {
                  console.warn(`CRON: Isolated external sheet links dispatch returned HTTP ${extDispRes?.status}; falling back inline.`);
                }
              } catch (extDispErr) {
                console.warn(`CRON: Isolated external sheet links self-dispatch failed (${extDispErr.message}); falling back inline.`);
              }
              if (!dispatchedExt) {
                try {
                  const extRes = await syncAllExternalSheetLinks();
                  if (redisClient?.isOpen) {
                    await redisClient
                      .set(EXTERNAL_SHEET_LINKS_CRON_LAST_KEY, new Date().toISOString(), { EX: 3300 })
                      .catch(() => { });
                  }
                  if ((extRes?.checked || 0) > 0) {
                    console.log(
                      `CRON: External Google Sheet links sync checked ${extRes.checked} field(s) (updated=${extRes.updated || 0}, errors=${extRes.errors || 0}).`
                    );
                  }
                } finally {
                  await releaseCronInflightLock_(EXTERNAL_SHEET_LINKS_INFLIGHT_KEY, extLockToken);
                }
              }
            }
          }
        }
      } catch (extErr) {
        console.warn("⚠️ CRON: Non-fatal error in external Google Sheet links sync:", extErr.message);
      }

      // Run hourly Dashboard + Year0Data + Cashflow + Zero-Grid health/parity check LAST, after waiting
      // for the 10-minute automators and sheet bridges to settle into a quiet window.
      try {
        if (!redisClient?.isOpen) await redisClient.connect().catch(() => { });
        const forceParityCheck = Boolean(req.body?.forceParityCheck === true || req.query?.forceParityCheck === "true");
        let shouldRunParityCheck = forceParityCheck;
        if (!shouldRunParityCheck) {
          if (redisClient?.isOpen) {
            const [lastParityRun, retryCooldown] = await Promise.all([
              redisClient.get(PARITY_MONITOR_CRON_LAST_KEY).catch(() => null),
              redisClient.get(PARITY_MONITOR_RETRY_COOLDOWN_KEY).catch(() => null),
            ]);
            shouldRunParityCheck = !lastParityRun && !retryCooldown;
          } else {
            shouldRunParityCheck = true;
          }
        }
        if (shouldRunParityCheck) {
          let inflightAcquired = true;
          let parityLockToken = "";
          if (!forceParityCheck) {
            const lockRes = await acquireCronInflightLock_(PARITY_MONITOR_INFLIGHT_KEY, 480);
            inflightAcquired = lockRes.acquired;
            parityLockToken = lockRes.token;
          }
          if (inflightAcquired) {
            let dispatchedIsolated = false;
            try {
              const dispatchRes = await fetch(`${baseUrl}/api/cron?onlyParityMonitor=true`, {
                method: "POST",
                headers: cronHeaders,
                redirect: "manual",
                body: JSON.stringify({
                  onlyParityMonitor: true,
                  cronStartMs,
                  forceParityCheck,
                  ...(parityLockToken ? { inflightLockToken: parityLockToken } : {}),
                  secret: cronSecret,
                }),
              });
              if (dispatchRes && dispatchRes.ok) {
                dispatchedIsolated = true;
                console.log("CRON: Dispatched isolated hourly health & parity monitor invocation.");
              } else {
                console.warn(`⚠️ CRON: Isolated parity dispatch returned HTTP ${dispatchRes?.status}; falling back inline.`);
              }
            } catch (dispErr) {
              console.warn(`⚠️ CRON: Isolated parity self-dispatch failed (${dispErr.message}); falling back inline.`);
            }
            if (!dispatchedIsolated) {
              try {
                const quietRes = await waitForQuietWindowBeforeParity_({
                  startMs: cronStartMs,
                  skipWait: forceParityCheck,
                  maxWaitMs: PARITY_MONITOR_INLINE_QUIET_WAIT_MS,
                });
                const deferDecision = await evaluateParityDeferral_({
                  quiet: Boolean(quietRes?.quiet),
                  skipWait: forceParityCheck,
                });
                if (deferDecision.shouldDefer) {
                  console.log(
                    `⏭️ CRON: Deferring parity monitor to next tick (sync/bridge remained active past 20s quiet window; deferral ${deferDecision.deferCount}/${PARITY_MONITOR_MAX_CONSECUTIVE_DEFERS}).`
                  );
                } else {
                  const parityRes = await checkAndNotifyClientParity({
                    triggerSource: "cron_fallback",
                    baseUrl,
                    cronSecret,
                    bypassToken,
                  });
                  if (redisClient?.isOpen) {
                    await redisClient
                      .set(PARITY_MONITOR_CRON_LAST_KEY, new Date().toISOString(), { EX: 3300 })
                      .catch(() => { });
                  }
                  console.log(
                    `CRON: Parity monitor checked ${parityRes?.clientsChecked || 0} client(s) (mismatches=${parityRes?.mismatchClientsCount || 0}, errors=${parityRes?.errorClientsCount || 0}, emailed=${Boolean(parityRes?.emailed)}).`
                  );
                }
              } catch (inlineErr) {
                if (redisClient?.isOpen) {
                  await redisClient
                    .set(PARITY_MONITOR_RETRY_COOLDOWN_KEY, new Date().toISOString(), { EX: 900 })
                    .catch(() => { });
                }
                throw inlineErr;
              } finally {
                await releaseCronInflightLock_(PARITY_MONITOR_INFLIGHT_KEY, parityLockToken);
              }
            }
          } else {
            console.log("⏭️ CRON: Hourly parity monitor already in-flight; skipping overlapping trigger.");
          }
        }
      } catch (parityErr) {
        console.warn("⚠️ CRON: Non-fatal error in hourly parity monitor:", parityErr.message);
      }

      try {
        let shouldRunAlertsBurnIn = false;
        if (redisClient?.isOpen) {
          const lastAlertsIso = await redisClient.get(ALERTS_BURNIN_CRON_LAST_KEY).catch(() => null);
          shouldRunAlertsBurnIn = !lastAlertsIso;
        }
        if (shouldRunAlertsBurnIn) {
          let dispatchedAlertsIsolated = false;
          try {
            const dispatchRes = await fetch(`${baseUrl}/api/cron?onlyAlertsParity=true`, {
              method: "POST",
              headers: cronHeaders,
              redirect: "manual",
              body: JSON.stringify({ onlyAlertsParity: true, secret: cronSecret }),
            });
            if (dispatchRes && dispatchRes.ok) {
              dispatchedAlertsIsolated = true;
              console.log("CRON: Dispatched isolated alerts shadow burn-in telemetry invocation.");
            } else {
              console.warn(`⚠️ CRON: Isolated alerts parity dispatch returned HTTP ${dispatchRes?.status}; falling back inline.`);
            }
          } catch (dispErr) {
            console.warn(`⚠️ CRON: Isolated alerts parity self-dispatch failed (${dispErr?.message || dispErr}); falling back inline.`);
          }
          if (!dispatchedAlertsIsolated) {
            const resAlerts = /** @type {any} */ (await collectAndPersistAlertsBurnInTelemetry({ triggerSource: "cron_housekeeping_fallback" }));
            if (redisClient?.isOpen && !resAlerts?.skipped) {
              await redisClient.set(ALERTS_BURNIN_CRON_LAST_KEY, new Date().toISOString(), { EX: 1800 }).catch(() => { });
            }
            if (!resAlerts?.skipped) {
              console.log(
                `CRON: Alerts shadow burn-in cleanDays=${resAlerts.consecutiveCleanDays}/${resAlerts.requiredCleanDays} shadowClients=${resAlerts.shadowClientsChecked} mismatches=${resAlerts.mismatchClientsCount}.`
              );
            }
          }
        }
      } catch (abErr) {
        console.warn("⚠️ CRON: Non-fatal error in alerts burn-in telemetry:", abErr?.message || abErr);
      }

      const pingUrl = String(process.env.WATCHDOG_HEARTBEAT_PING_URL || "").trim();
      if (/^https:\/\//i.test(pingUrl)) {
        await fetch(pingUrl, {
          method: "GET",
          redirect: "manual",
          signal: AbortSignal.timeout(5000),
        }).catch((e) => console.warn("[CRON] Heartbeat ping warning:", e?.message || e));
      }

      console.log(`✅ CRON: Pipeline complete`);
    } catch (err) {
      console.error(`❌ CRON failed: ${err.message}`, err);
    }
  })();

  waitUntil(backgroundTask);
}