import { resolveLiveSessionUser, checkRateLimit, getTrustedClientIp } from "../../../services/authService.js";
import { installApi500TelemetryHook } from "../../../services/apiErrorTelemetryService.js";
import { installSheetIdBoundary } from "../../../services/sheetTokenService.js";
import { isReadOnlySession } from "../../../services/userPermissions.js";
import { canUserManageSelfServeOnboarding } from "../../../services/workspaceMembershipService.js";
import { inspectSelfServeCrm, applySelfServeCrm } from "../../../services/selfServeOnboardingService.js";
import { getSupabaseAdmin } from "../../../services/supabaseClient.js";
import { invalidateTenantKeyInfoCache } from "../../../services/tenantKeyInfoService.js";
import { invalidateClientRelationalMasterCache } from "../../../services/relationalMasterService.js";
import { redisClient } from "../../../services/redisClient.js";
import { assertTrustedOrigin, sanitizeSpreadsheetTerms } from "../../../utils/helpers.js";

export const config = {
  maxDuration: 180,
};

export default async function handler(req, res) {
  installApi500TelemetryHook(req, res);
  res.setHeader("Cache-Control", "private, no-store");

  if (req.method !== "GET" && req.method !== "POST") {
    return res.status(405).json({ success: false, error: "Method not allowed." });
  }
  if (req.method === "POST" && !assertTrustedOrigin(req, res)) return;

  const sessionUser = await resolveLiveSessionUser(req, res);
  if (!sessionUser) return res.status(401).json({ success: false, error: "Active session required." });
  installSheetIdBoundary(req, res, sessionUser);

  if (req.method === "POST" && isReadOnlySession(sessionUser)) {
    return res.status(403).json({ success: false, error: "Read-only sessions cannot modify CRM setup." });
  }

  const rl = await checkRateLimit("onboarding-crm-setup", sessionUser.email || getTrustedClientIp(req), 25, 60);
  if (!rl.allowed) return res.status(429).json({ success: false, error: "Too many CRM setup requests. Please retry shortly." });

  const src = req.method === "GET" ? req.query || {} : req.body || {};
  const clientId = String(src.clientId || "").trim();
  if (!clientId) return res.status(400).json({ success: false, error: "clientId is required." });

  const access = await canUserManageSelfServeOnboarding(sessionUser, clientId, {
    allowReadOnly: req.method === "GET",
    requiredScope: "crm",
  });
  if (!access.allowed || !access.clientRow) {
    return res.status(access.status || 403).json({ success: false, error: "Access denied for this workspace." });
  }

  try {
    if (req.method === "GET") {
      const inspection = await inspectSelfServeCrm({ clientRow: access.clientRow });
      return res.status(200).json({ success: true, ...inspection });
    }

    const { action = "apply", fieldMappings = {}, jobDefinitions = {}, crmDrives = "Pipeline" } = req.body || {};

    if (action === "skip") {
      const sb = getSupabaseAdmin();
      if (!sb) return res.status(503).json({ success: false, error: "Database unavailable." });
      const { data: freshCl } = await sb.from("clients").select("metadata").eq("id", clientId).maybeSingle();
      const baseMeta = freshCl?.metadata && typeof freshCl.metadata === "object" ? freshCl.metadata : (access.clientRow.metadata || {});
      const nowIso = new Date().toISOString();
      const nextMeta = {
        ...baseMeta,
        crmTool: "None",
        crmDrives: "NA",
        crmSkipped: true,
        crmSetupCompletedAt: null,
      };
      const { error: clErr } = await sb
        .from("clients")
        .update({ metadata: nextMeta, updated_at: nowIso })
        .eq("id", clientId);
      if (clErr) throw new Error(clErr.message);
      const { data: existingTkiRow } = await sb
        .from("tenant_key_info")
        .select("automation_config")
        .eq("client_id", clientId)
        .maybeSingle();
      const prevAuto = existingTkiRow?.automation_config && typeof existingTkiRow.automation_config === "object" ? existingTkiRow.automation_config : {};
      const prevFreqs = prevAuto.frequencies && typeof prevAuto.frequencies === "object" ? prevAuto.frequencies : {};
      const { error: tkiErr } = await sb
        .from("tenant_key_info")
        .update({
          crm_tool: "None",
          crm_drives: "NA",
          automation_config: { ...prevAuto, frequencies: { ...prevFreqs, crm: "" } },
          updated_at: nowIso,
        })
        .eq("client_id", clientId);
      if (tkiErr) console.warn("[onboarding/crm-setup] skip tki warning:", tkiErr.message);
      const { error: schedErr } = await sb
        .from("sync_schedules")
        .update({ crm_freq: "", updated_at: nowIso })
        .eq("client_id", clientId);
      if (schedErr) console.warn("[onboarding/crm-setup] skip sync_schedules warning:", schedErr.message);
      if (access.isSandboxTest) {
        const { error: delCrmErr } = await sb.from("crm_deals_raw").delete().eq("client_id", clientId);
        if (delCrmErr) console.warn("[onboarding/crm-setup] sandbox crm_deals_raw cleanup warning:", delCrmErr.message);
        invalidateClientRelationalMasterCache(access.clientRow.client_name);
      }
      invalidateTenantKeyInfoCache(access.clientRow.client_name, clientId);
      if (redisClient?.isOpen && access.clientRow.normalized_key) {
        await redisClient.del(`pulse:setup:${access.clientRow.normalized_key}`).catch(() => { });
      }
      return res.status(200).json({ success: true, skipped: true });
    }

    const boundedMappings = Array.isArray(fieldMappings)
      ? fieldMappings.slice(0, 50)
      : fieldMappings && typeof fieldMappings === "object"
        ? Object.fromEntries(Object.entries(fieldMappings).slice(0, 50))
        : {};
    const boundedJobDefs = jobDefinitions && typeof jobDefinitions === "object" && !Array.isArray(jobDefinitions)
      ? Object.fromEntries(
          Object.entries(jobDefinitions)
            .slice(0, 30)
            .map(([k, v]) => [k, typeof v === "string" ? v.slice(0, 4000) : v])
        )
      : {};

    const applied = await applySelfServeCrm({
      clientRow: access.clientRow,
      fieldMappings: boundedMappings,
      jobDefinitions: boundedJobDefs,
      crmDrives,
      userEmail: sessionUser.email,
    });
    return res.status(200).json({ success: true, ...applied });
  } catch (err) {
    return res.status(500).json({
      success: false,
      error: sessionUser.isAdmin
        ? sanitizeSpreadsheetTerms(err?.message || "Could not complete CRM setup.")
        : "Could not complete CRM setup. Please try again.",
    });
  }
}
