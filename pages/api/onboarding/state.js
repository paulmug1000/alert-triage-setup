import { resolveLiveSessionUser, checkRateLimit, getTrustedClientIp } from "../../../services/authService.js";
import { installApi500TelemetryHook } from "../../../services/apiErrorTelemetryService.js";
import { installSheetIdBoundary } from "../../../services/sheetTokenService.js";
import { resolveClientRecordByName, isReadOnlySession, matchesClientName } from "../../../services/userPermissions.js";
import { canUserManageSelfServeOnboarding } from "../../../services/workspaceMembershipService.js";
import { getSanitizedOnboardingState } from "../../../services/selfServeOnboardingService.js";
import { getSupabaseAdmin } from "../../../services/supabaseClient.js";
import { invalidateTenantKeyInfoCache } from "../../../services/tenantKeyInfoService.js";
import { redisClient } from "../../../services/redisClient.js";
import { assertTrustedOrigin, sanitizeSpreadsheetTerms } from "../../../utils/helpers.js";

const ALLOWED_ACC_TOOLS = new Set(["None", "Xero", "QuickBooks", "FreeAgent", "Sage"]);
const ALLOWED_CRM_TOOLS = new Set([
  "None",
  "HubSpot",
  "Pipedrive",
  "Monday",
  "Capsule",
  "Close",
  "ClickUp",
  "Zoho",
  "Attio",
  "Notion",
  "Airtable",
  "Asana",
  "Google Sheet",
  "Excel",
]);

export default async function handler(req, res) {
  installApi500TelemetryHook(req, res);
  res.setHeader("Cache-Control", "private, no-store");

  if (req.method !== "GET" && req.method !== "POST") {
    return res.status(405).json({ success: false, error: "Method not allowed." });
  }
  if (req.method === "POST" && !assertTrustedOrigin(req, res)) return;

  const sessionUser = await resolveLiveSessionUser(req, res);
  if (!sessionUser) {
    return res.status(401).json({ success: false, error: "Active session required." });
  }
  installSheetIdBoundary(req, res, sessionUser);

  const rl = await checkRateLimit("onboarding-state", sessionUser.email || getTrustedClientIp(req), 90, 60);
  if (!rl.allowed) {
    return res.status(429).json({ success: false, error: "Too many requests. Please retry shortly." });
  }

  const src = req.method === "GET" ? req.query || {} : req.body || {};
  let clientId = String(src.clientId || "").trim();
  const clientName = String(src.clientName || src.client || "").trim();
  if (!clientId && clientName) {
    const rec = await resolveClientRecordByName(clientName).catch(() => null);
    clientId = rec?.clientId || "";
  }
  if (!clientId) {
    return res.status(400).json({ success: false, error: "Workspace identifier is required." });
  }

  const access = await canUserManageSelfServeOnboarding(sessionUser, clientId, {
    allowReadOnly: req.method === "GET",
  });
  if (!access.allowed || !access.clientRow) {
    return res.status(access.status || 403).json({
      success: false,
      error: "You do not have permission to manage onboarding for this workspace.",
    });
  }
  if (clientName && !matchesClientName(clientName, access.clientRow.client_name)) {
    return res.status(403).json({
      success: false,
      error: "Workspace identifier mismatch.",
    });
  }

  if (req.method === "GET") {
    try {
      const state = await getSanitizedOnboardingState(access.clientRow, access.membershipRole);
      return res.status(200).json({
        success: true,
        state,
        isAdmin: Boolean(sessionUser.isAdmin && !isReadOnlySession(sessionUser)),
        isSandboxTester: String(sessionUser.email || "").endsWith("@sandbox.pulsedashboard.local"),
      });
    } catch (err) {
      return res.status(500).json({
        success: false,
        error: sessionUser.isAdmin
          ? sanitizeSpreadsheetTerms(err?.message || "Could not load onboarding status.")
          : "Could not load onboarding status. Please try again.",
      });
    }
  }

  if (isReadOnlySession(sessionUser)) {
    return res.status(403).json({ success: false, error: "Read-only sessions cannot update onboarding settings." });
  }

  const { accountingTool, crmTool, crmDrives, tier2Dismissed } = req.body || {};
  if (accountingTool !== undefined) {
    const accAccess = await canUserManageSelfServeOnboarding(sessionUser, clientId, { requiredScope: "accounting" });
    if (!accAccess.allowed) {
      return res.status(403).json({ success: false, error: "You do not have permission to change accounting settings." });
    }
  }
  if (crmTool !== undefined || crmDrives !== undefined) {
    const crmAccess = await canUserManageSelfServeOnboarding(sessionUser, clientId, { requiredScope: "crm" });
    if (!crmAccess.allowed) {
      return res.status(403).json({ success: false, error: "You do not have permission to change CRM settings." });
    }
  }

  const sb = getSupabaseAdmin();
  if (!sb) {
    return res.status(503).json({ success: false, error: "Database unavailable." });
  }

  try {
    const { data: freshRow } = await sb.from("clients").select("metadata").eq("id", clientId).maybeSingle();
    const nextMeta = {
      ...(freshRow?.metadata && typeof freshRow.metadata === "object"
        ? freshRow.metadata
        : access.clientRow.metadata && typeof access.clientRow.metadata === "object"
          ? access.clientRow.metadata
          : {}),
    };
    const tkiPatch = {};

    if (accountingTool !== undefined && ALLOWED_ACC_TOOLS.has(String(accountingTool))) {
      nextMeta.accountingTool = String(accountingTool);
      tkiPatch.accounting_tool = String(accountingTool);
    }
    if (crmTool !== undefined && ALLOWED_CRM_TOOLS.has(String(crmTool))) {
      nextMeta.crmTool = String(crmTool);
      tkiPatch.crm_tool = String(crmTool);
    }
    if (crmDrives !== undefined) {
      const safeDrives = crmDrives === "PipeAndConf" ? "PipeAndConf" : crmDrives === "NA" ? "NA" : "Pipeline";
      nextMeta.crmDrives = safeDrives;
      tkiPatch.crm_drives = safeDrives;
    }
    if (typeof tier2Dismissed === "boolean") {
      nextMeta.tier2Dismissed = tier2Dismissed;
    }

    const nowIso = new Date().toISOString();
    const { error: clErr } = await sb
      .from("clients")
      .update({ metadata: nextMeta, updated_at: nowIso })
      .eq("id", clientId);
    if (clErr) {
      return res.status(500).json({ success: false, error: "Could not save onboarding selection." });
    }

    if (Object.keys(tkiPatch).length > 0) {
      const { error: tkiErr } = await sb
        .from("tenant_key_info")
        .update({ ...tkiPatch, updated_at: nowIso })
        .eq("client_id", clientId);
      if (tkiErr) console.warn("[api/onboarding/state] tki update warning:", tkiErr.message);
    }

    invalidateTenantKeyInfoCache(access.clientRow.client_name, clientId);
    if (redisClient?.isOpen && access.clientRow.normalized_key) {
      await redisClient.set(
        `pulse:setup:${access.clientRow.normalized_key}`,
        JSON.stringify({
          clientName: access.clientRow.client_name,
          masterSheetId: access.clientRow.master_sheet_id || "",
          clientSheetId: access.clientRow.client_sheet_id || "",
          setupMode: Boolean(nextMeta.setupMode),
          pulseLive: Boolean(nextMeta.pulseLive),
          accountingTool: nextMeta.accountingTool || "None",
          crmTool: nextMeta.crmTool || "None",
          crmDrives: nextMeta.crmDrives || "Pipeline",
          updatedAt: nowIso,
        })
      ).catch(() => { });
    }

    const state = await getSanitizedOnboardingState({ ...access.clientRow, metadata: nextMeta }, access.membershipRole);
    return res.status(200).json({ success: true, state });
  } catch (err) {
    return res.status(500).json({
      success: false,
      error: sessionUser.isAdmin
        ? sanitizeSpreadsheetTerms(err?.message || "Could not save onboarding selection.")
        : "Could not save onboarding selection. Please try again.",
    });
  }
}
