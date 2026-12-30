import { waitUntil } from "@vercel/functions";
import { resolveLiveSessionUser, checkRateLimit, getTrustedClientIp } from "../../../services/authService.js";
import { installApi500TelemetryHook } from "../../../services/apiErrorTelemetryService.js";
import { installSheetIdBoundary } from "../../../services/sheetTokenService.js";
import { isReadOnlySession } from "../../../services/userPermissions.js";
import { canUserManageSelfServeOnboarding } from "../../../services/workspaceMembershipService.js";
import { runSelfServeAccountingSetup } from "../../../services/selfServeOnboardingService.js";
import { getSupabaseAdmin } from "../../../services/supabaseClient.js";
import { redisClient } from "../../../services/redisClient.js";
import { assertTrustedOrigin, sanitizeSpreadsheetTerms } from "../../../utils/helpers.js";

export const config = {
  maxDuration: 300,
};

export default async function handler(req, res) {
  installApi500TelemetryHook(req, res);
  res.setHeader("Cache-Control", "private, no-store");
  if (req.method !== "POST") {
    return res.status(405).json({ success: false, error: "Method not allowed." });
  }
  if (!assertTrustedOrigin(req, res)) return;

  const sessionUser = await resolveLiveSessionUser(req, res);
  if (!sessionUser) return res.status(401).json({ success: false, error: "Active session required." });
  installSheetIdBoundary(req, res, sessionUser);

  if (isReadOnlySession(sessionUser)) {
    return res.status(403).json({ success: false, error: "Read-only sessions cannot run accounting setup." });
  }

  const rl = await checkRateLimit("onboarding-accounting-run", sessionUser.email || getTrustedClientIp(req), 12, 300);
  if (!rl.allowed) return res.status(429).json({ success: false, error: "Too many setup runs. Please wait a moment." });

  const { clientId = "", sandboxPreset = "", manualRevenueAccounts = [] } = req.body || {};
  if (!String(clientId || "").trim()) {
    return res.status(400).json({ success: false, error: "clientId is required." });
  }

  const access = await canUserManageSelfServeOnboarding(sessionUser, String(clientId).trim(), {
    requiredScope: "accounting",
  });
  if (!access.allowed || !access.clientRow) {
    return res.status(access.status || 403).json({ success: false, error: "Access denied for this workspace." });
  }

  const effectiveSandboxPreset = access.isSandboxTest ? String(sandboxPreset || access.clientRow.metadata?.sandboxAccountingPreset || "clean_uk_agency").trim() : "";

  try {
    // Sandbox preset executes fast (~1-2s), return synchronously for crisp testing feedback
    if (effectiveSandboxPreset) {
      const runResult = await runSelfServeAccountingSetup({
        clientRow: access.clientRow,
        sandboxPreset: effectiveSandboxPreset,
        manualRevenueAccounts: Array.isArray(manualRevenueAccounts) ? manualRevenueAccounts.slice(0, 50) : [],
      });
      return res.status(200).json({ success: true, run: runResult });
    }

    // Live accounting backfill uses a single-flight lock + background waitUntil so refreshes or double-submits never duplicate jobs
    const lockKey = `pulse:lock:onboarding:acc-run:${access.clientRow.id}`;
    let acquiredRedisLock = false;
    try {
      if (redisClient?.isOpen) {
        const setRes = await redisClient.set(lockKey, "1", { NX: true, EX: 330 });
        if (setRes !== "OK") {
          return res.status(202).json({
            success: true,
            started: false,
            alreadyRunning: true,
            run: { status: "running", current_stage: "Checking your organisation settings" },
          });
        }
        acquiredRedisLock = true;
      }
    } catch { }

    const releaseLock_ = async () => {
      if (acquiredRedisLock && redisClient?.isOpen) {
        await redisClient.del(lockKey).catch(() => {});
      }
    };

    const sb = getSupabaseAdmin();
    let placeholderRun = null;
    if (sb) {
      const { data: runningRows, error: checkRunErr } = await sb
        .from("onboarding_ingestion_runs")
        .select("*")
        .eq("client_id", access.clientRow.id)
        .eq("phase", "accounting_backfill")
        .eq("status", "running")
        .order("created_at", { ascending: false })
        .limit(1);
      if (checkRunErr) {
        console.warn("[onboarding/accounting-run] running check warning:", checkRunErr.message);
      }
      const existingRunning = Array.isArray(runningRows) ? runningRows[0] : null;
      if (existingRunning) {
        const startedMs = Date.parse(existingRunning.started_at || existingRunning.created_at || "");
        const ageMs = Number.isFinite(startedMs) ? Date.now() - startedMs : 0;
        if (ageMs < 6 * 60 * 1000) {
          await releaseLock_();
          return res.status(202).json({
            success: true,
            started: false,
            alreadyRunning: true,
            run: existingRunning,
          });
        }
        const { error: staleErr } = await sb
          .from("onboarding_ingestion_runs")
          .update({
            status: "failed",
            error_code: "RUN_TIMEOUT",
            error_message_safe: "Previous import timed out. Retrying now.",
            completed_at: new Date().toISOString(),
          })
          .eq("id", existingRunning.id)
          .eq("client_id", access.clientRow.id);
        if (staleErr) {
          console.warn("[onboarding/accounting-run] stale mark failed warning:", staleErr.message);
        }
      }

      const { data: insRun, error: insRunErr } = await sb
        .from("onboarding_ingestion_runs")
        .insert({
          client_id: access.clientRow.id,
          phase: "accounting_backfill",
          status: "running",
          current_stage: "Checking your organisation settings",
          checkpoints_json: {},
          summary_json: {},
          started_at: new Date().toISOString(),
        })
        .select("*")
        .maybeSingle();
      if (insRunErr) {
        if (insRunErr.code === "23505") {
          await releaseLock_();
          return res.status(202).json({
            success: true,
            started: false,
            alreadyRunning: true,
            run: { status: "running", current_stage: "Checking your organisation settings" },
          });
        }
        console.warn("[onboarding/accounting-run] insert placeholder warning:", insRunErr.message);
      }
      placeholderRun = insRun || null;
    }

    const bgPromise = runSelfServeAccountingSetup({
      clientRow: access.clientRow,
      manualRevenueAccounts: Array.isArray(manualRevenueAccounts) ? manualRevenueAccounts.slice(0, 50) : [],
      existingRunId: placeholderRun?.id || null,
    }).finally(() => releaseLock_());
    try {
      waitUntil(bgPromise);
    } catch {
      await bgPromise;
    }

    return res.status(202).json({
      success: true,
      started: true,
      run: placeholderRun || { status: "running", current_stage: "Checking your organisation settings" },
    });
  } catch (err) {
    return res.status(500).json({
      success: false,
      error: sessionUser.isAdmin
        ? sanitizeSpreadsheetTerms(err?.message || "Could not start accounting setup.")
        : "Could not start accounting setup. Please try again.",
    });
  }
}
