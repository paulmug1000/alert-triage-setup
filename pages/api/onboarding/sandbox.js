import crypto from "crypto";
import {
  resolveLiveSessionUser,
  mintSignupTicketCookie,
  checkRateLimit,
  getTrustedClientIp,
} from "../../../services/authService.js";
import { installApi500TelemetryHook } from "../../../services/apiErrorTelemetryService.js";
import { isReadOnlySession, getAllUsers, getCanonicalAcSheetId, canAccessPma } from "../../../services/userPermissions.js";
import { installSheetIdBoundary } from "../../../services/sheetTokenService.js";
import {
  canUserManageSelfServeOnboarding,
  isValidRawInviteToken,
  hashOnboardingInviteToken,
  completeOnboardingInviteOAuthCallback,
} from "../../../services/workspaceMembershipService.js";
import {
  SANDBOX_ACCOUNTING_PRESETS,
  SANDBOX_CRM_PRESETS,
  SANDBOX_MULTI_ORGS,
  SANDBOX_MONDAY_BOARDS,
  SANDBOX_CLICKUP_VIEWS,
  seedSandboxCrmDeals,
  resetAndDeleteSelfServeTestWorkspace,
} from "../../../services/onboardingSandboxSimulatorService.js";
import { getSupabaseAdmin } from "../../../services/supabaseClient.js";
import { assertTrustedOrigin } from "../../../utils/helpers.js";

/**
 * Strictly Admin-gated sandbox test harness for self-serve onboarding.
 * Public unauthenticated visitors can never mint test personas or invoke simulations.
 */
export default async function handler(req, res) {
  installApi500TelemetryHook(req, res);
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("X-Robots-Tag", "noindex, nofollow");

  if (req.method !== "POST") {
    return res.status(405).json({ success: false, error: "Method not allowed." });
  }
  if (!assertTrustedOrigin(req, res)) return;

  const sessionUser = await resolveLiveSessionUser(req, res);
  if (!sessionUser || isReadOnlySession(sessionUser)) {
    return res.status(401).json({ success: false, error: "Active authenticated session required." });
  }
  installSheetIdBoundary(req, res, sessionUser);

  const isAdmin = Boolean(sessionUser.isAdmin && sessionUser.role === "Admin");
  const isSandboxTester = String(sessionUser.email || "").toLowerCase().endsWith("@sandbox.pulsedashboard.local");

  const rl = await checkRateLimit("onboarding-sandbox", sessionUser.email || getTrustedClientIp(req), 40, 60);
  if (!rl.allowed) return res.status(429).json({ success: false, error: "Too many sandbox requests. Please retry shortly." });

  const { action = "", clientId = "", crmTool = "HubSpot", preset = "clean_uk_agency", boardOrViewId = "" } = req.body || {};

  try {
    if (action === "get_presets") {
      if (!isAdmin && !isSandboxTester) {
        return res.status(403).json({ success: false, error: "Admin or sandbox tester privileges required." });
      }
      return res.status(200).json({
        success: true,
        accountingPresets: SANDBOX_ACCOUNTING_PRESETS,
        crmPresets: SANDBOX_CRM_PRESETS,
        multiOrgs: SANDBOX_MULTI_ORGS,
        mondayBoards: SANDBOX_MONDAY_BOARDS,
        clickUpViews: SANDBOX_CLICKUP_VIEWS,
      });
    }

    if (action === "launch_test_persona") {
      if (!isAdmin) {
        return res.status(403).json({ success: false, error: "Only administrators can launch isolated sandbox test personas." });
      }
      const shortId = crypto.randomBytes(4).toString("hex");
      const personaEmail = `sandbox-founder-${shortId}@sandbox.pulsedashboard.local`;
      mintSignupTicketCookie(res, {
        email: personaEmail,
        name: `Sandbox Founder (${shortId})`,
        provider: "Google",
        isSandboxTester: true,
      });
      return res.status(200).json({
        success: true,
        personaEmail,
        redirectTo: "/signup?step=workspace",
      });
    }

    if (action === "list_test_workspaces") {
      if (!isAdmin) {
        return res.status(403).json({ success: false, error: "Only administrators can list self-serve workspaces." });
      }
      const sb = getSupabaseAdmin();
      if (!sb) return res.status(503).json({ success: false, error: "Database unavailable." });
      const { data: clients, error } = await sb
        .from("clients")
        .select("id, client_name, metadata, created_at")
        .contains("metadata", { selfServeEdition: true })
        .order("created_at", { ascending: false })
        .limit(100);
      if (error) throw new Error(error.message);
      const selfServe = (clients || [])
        .filter((c) => c?.metadata?.selfServeEdition === true)
        .map((c) => ({
          id: c.id,
          clientName: c.client_name,
          isSandboxTest: c.metadata?.isSandboxTest === true,
          setupMode: c.metadata?.setupMode === true,
          pulseLive: c.metadata?.pulseLive === true,
          accountingTool: c.metadata?.accountingTool || "None",
          crmTool: c.metadata?.crmTool || "None",
          createdAt: c.created_at,
        }));
      return res.status(200).json({ success: true, workspaces: selfServe });
    }

    if (action === "simulate_accounting_connect") {
      if (!clientId) return res.status(400).json({ success: false, error: "clientId is required." });
      const access = await canUserManageSelfServeOnboarding(sessionUser, String(clientId));
      if (!access.allowed || !access.clientRow || !access.isSandboxTest) {
        return res.status(403).json({ success: false, error: "Sandbox simulation requires a sandbox test workspace." });
      }
      if (!isAdmin && !isSandboxTester) {
        return res.status(403).json({ success: false, error: "Admin or sandbox tester privileges required." });
      }
      const sb = getSupabaseAdmin();
      if (!sb) return res.status(503).json({ success: false, error: "Database unavailable." });
      const isMultiOrg = preset === "multi_org_xero";
      const nextMeta = {
        ...(access.clientRow.metadata || {}),
        sandboxAccountingPreset: preset,
        sandboxMultiOrgPending: isMultiOrg,
      };
      const { error } = await sb.from("clients").update({ metadata: nextMeta }).eq("id", access.clientRow.id);
      if (error) throw new Error(error.message);
      return res.status(200).json({
        success: true,
        preset,
        multiOrgRequired: isMultiOrg,
        availableTenants: isMultiOrg ? SANDBOX_MULTI_ORGS : [],
      });
    }

    if (action === "simulate_crm_connect") {
      if (!clientId) return res.status(400).json({ success: false, error: "clientId is required." });
      const access = await canUserManageSelfServeOnboarding(sessionUser, String(clientId));
      if (!access.allowed || !access.clientRow || !access.isSandboxTest) {
        return res.status(403).json({ success: false, error: "Sandbox simulation requires a sandbox test workspace." });
      }
      if (!isAdmin && !isSandboxTester) {
        return res.status(403).json({ success: false, error: "Admin or sandbox tester privileges required." });
      }
      const seeded = await seedSandboxCrmDeals({
        clientRow: access.clientRow,
        crmTool: String(crmTool || "HubSpot"),
        boardOrViewId: String(boardOrViewId || ""),
      });
      return res.status(200).json({ success: true, ...seeded });
    }

    if (action === "simulate_accept_invite") {
      if (!isAdmin && !isSandboxTester) {
        return res.status(403).json({ success: false, error: "Admin or sandbox tester privileges required." });
      }
      const rawToken = String(req.body?.token || "").trim();
      if (!isValidRawInviteToken(rawToken)) {
        return res.status(400).json({ success: false, error: "Invalid invitation token." });
      }
      const sb = getSupabaseAdmin();
      if (!sb) return res.status(503).json({ success: false, error: "Database unavailable." });
      const tokenHash = hashOnboardingInviteToken(rawToken);
      const { data: invite, error: invErr } = await sb
        .from("workspace_onboarding_invites")
        .select("id, client_id, invited_email, invited_name, status")
        .eq("token_hash", tokenHash)
        .maybeSingle();
      if (invErr || !invite) {
        return res.status(404).json({ success: false, error: "Invitation not found." });
      }
      if (invite.status !== "pending") {
        return res.status(409).json({ success: false, error: `Invitation is already ${invite.status}.` });
      }
      const { data: clientRow, error: clErr } = await sb
        .from("clients")
        .select("id, metadata")
        .eq("id", invite.client_id)
        .maybeSingle();
      if (clErr || !clientRow) {
        return res.status(404).json({ success: false, error: "Workspace not found." });
      }
      if (clientRow.metadata?.selfServeEdition !== true || clientRow.metadata?.isSandboxTest !== true) {
        return res.status(403).json({ success: false, error: "Simulated invite acceptance is strictly restricted to sandbox test workspaces." });
      }
      const access = await canUserManageSelfServeOnboarding(sessionUser, invite.client_id);
      if (!access.allowed || !access.isSandboxTest) {
        return res.status(403).json({ success: false, error: "Forbidden: you cannot accept invitations for this workspace." });
      }
      const invitedEmailNorm = String(invite.invited_email || "").toLowerCase().trim();
      if (!isAdmin && !invitedEmailNorm.endsWith("@sandbox.pulsedashboard.local")) {
        return res.status(403).json({ success: false, error: "Simulated invite acceptance is restricted to sandbox email addresses." });
      }
      let allUsers;
      try {
        allUsers = await getAllUsers(null, getCanonicalAcSheetId(), true, { throwOnDirectoryError: true });
      } catch {
        return res.status(503).json({ success: false, error: "User directory is temporarily unavailable." });
      }
      const targetUser = (Array.isArray(allUsers) ? allUsers : []).find(
        (u) => String(u?.email || "").toLowerCase().trim() === invitedEmailNorm
      );
      if (targetUser && canAccessPma(targetUser)) {
        return res.status(403).json({ success: false, error: "Simulated invite acceptance cannot target PMA staff accounts." });
      }
      if (!isAdmin && targetUser && !String(targetUser.email || "").toLowerCase().endsWith("@sandbox.pulsedashboard.local")) {
        return res.status(403).json({ success: false, error: "Simulated invite acceptance is restricted to sandbox accounts." });
      }
      const accepted = await completeOnboardingInviteOAuthCallback({
        email: invite.invited_email,
        name: invite.invited_name || "Sandbox Collaborator",
        provider: "Google",
        inviteTokenHash: tokenHash,
        res,
        clientIp: getTrustedClientIp(req),
      });
      return res.status(accepted.ok ? 200 : 400).json({
        success: Boolean(accepted.ok),
        redirectTo: accepted.redirect,
      });
    }

    if (action === "reset_test_workspace") {
      if (!clientId) return res.status(400).json({ success: false, error: "clientId is required." });
      const access = await canUserManageSelfServeOnboarding(sessionUser, String(clientId));
      if (!isAdmin && !(isSandboxTester && access.allowed && access.isSandboxTest)) {
        return res.status(403).json({ success: false, error: "Forbidden: cannot delete this workspace." });
      }
      const result = await resetAndDeleteSelfServeTestWorkspace({ clientId: String(clientId) });
      return res.status(200).json({ success: true, ...result });
    }

    return res.status(400).json({ success: false, error: `Unknown sandbox action: ${action}` });
  } catch (err) {
    const status = Number.isInteger(err?.statusCode) ? err.statusCode : 500;
    const msg = status < 500 || isAdmin
      ? (err?.message || "Sandbox operation failed.")
      : "Sandbox operation failed.";
    return res.status(status).json({ success: false, error: msg });
  }
}
