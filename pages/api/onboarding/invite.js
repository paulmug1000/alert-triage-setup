import { getSharedMailTransporter } from "../../../services/mailTransport.js";
import { resolveLiveSessionUser, checkRateLimit, getTrustedClientIp } from "../../../services/authService.js";
import { installApi500TelemetryHook } from "../../../services/apiErrorTelemetryService.js";
import { installSheetIdBoundary } from "../../../services/sheetTokenService.js";
import { isReadOnlySession, isUuidString } from "../../../services/userPermissions.js";
import {
  canUserManageSelfServeOnboarding,
  generateOnboardingInviteToken,
  getWorkspaceMembership,
} from "../../../services/workspaceMembershipService.js";
import { getSupabaseAdmin } from "../../../services/supabaseClient.js";
import { assertTrustedOrigin, resolveCanonicalOAuthHost, sanitizeSpreadsheetTerms } from "../../../utils/helpers.js";

const EMAIL_RE = /^[^\s@<>",;]+@[^\s@<>",;]+\.[^\s@<>",;]+$/;
const ALLOWED_SCOPES = new Set(["connect_accounting", "connect_crm", "full_setup"]);

function stripHeaderControls_(str) {
  return String(str || "").replace(/[\r\n\t]+/g, " ").trim();
}

function escapeHtml_(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export default async function handler(req, res) {
  installApi500TelemetryHook(req, res);
  res.setHeader("Cache-Control", "private, no-store");

  if (req.method !== "GET" && req.method !== "POST" && req.method !== "DELETE") {
    return res.status(405).json({ success: false, error: "Method not allowed." });
  }
  if ((req.method === "POST" || req.method === "DELETE") && !assertTrustedOrigin(req, res)) return;

  const sessionUser = await resolveLiveSessionUser(req, res);
  if (!sessionUser) return res.status(401).json({ success: false, error: "Active session required." });
  installSheetIdBoundary(req, res, sessionUser);

  if (req.method !== "GET" && isReadOnlySession(sessionUser)) {
    return res.status(403).json({ success: false, error: "Read-only sessions cannot manage invitations." });
  }

  const rl = await checkRateLimit(
    req.method === "POST" ? "onboarding-invite-send" : "onboarding-invite-read",
    sessionUser.email || getTrustedClientIp(req),
    req.method === "POST" ? 15 : 60,
    3600
  );
  if (!rl.allowed) return res.status(429).json({ success: false, error: "Too many invitation requests. Please try again later." });

  const src = req.method === "GET" ? req.query || {} : req.body || {};
  const clientId = String(src.clientId || "").trim();
  if (!clientId) return res.status(400).json({ success: false, error: "clientId is required." });

  const access = await canUserManageSelfServeOnboarding(sessionUser, clientId, {
    requiredScope: req.method === "GET" ? "" : "owner_only",
  });
  if (!access.allowed || !access.clientRow) {
    return res.status(access.status || 403).json({ success: false, error: "Access denied for this workspace." });
  }

  const sb = getSupabaseAdmin();
  if (!sb) return res.status(503).json({ success: false, error: "Database unavailable." });

  try {
    if (req.method === "GET") {
      const { data, error } = await sb
        .from("workspace_onboarding_invites")
        .select("id, invited_email, invited_name, scope, status, expires_at, created_at")
        .eq("client_id", clientId)
        .order("created_at", { ascending: false })
        .limit(30);
      if (error) throw new Error(error.message);
      return res.status(200).json({ success: true, invites: Array.isArray(data) ? data : [] });
    }

    if (req.method === "DELETE") {
      const inviteId = String(req.body?.inviteId || "").trim();
      if (!isUuidString(inviteId)) {
        return res.status(400).json({ success: false, error: "Valid inviteId is required." });
      }
      const { data: revokedRow, error } = await sb
        .from("workspace_onboarding_invites")
        .update({ status: "revoked", updated_at: new Date().toISOString() })
        .eq("id", inviteId)
        .eq("client_id", clientId)
        .eq("status", "pending")
        .select("id")
        .maybeSingle();
      if (error) throw new Error(error.message);
      if (!revokedRow) {
        const { data: existingInv } = await sb
          .from("workspace_onboarding_invites")
          .select("status")
          .eq("id", inviteId)
          .eq("client_id", clientId)
          .maybeSingle();
        if (existingInv?.status === "accepted") {
          return res.status(409).json({
            success: false,
            error: "This invitation has already been accepted and cannot be revoked.",
          });
        }
        return res.status(404).json({ success: false, error: "Pending invitation not found." });
      }
      return res.status(200).json({ success: true });
    }

    const invitedEmail = String(req.body?.invitedEmail || "").toLowerCase().trim();
    const invitedName = String(req.body?.invitedName || "").trim().slice(0, 120);
    const scopeRaw = String(req.body?.scope || "connect_accounting").trim();
    const scope = ALLOWED_SCOPES.has(scopeRaw) ? scopeRaw : "connect_accounting";

    if (!EMAIL_RE.test(invitedEmail) || invitedEmail.length > 254) {
      return res.status(400).json({ success: false, error: "Please enter a valid email address." });
    }
    if (invitedEmail === String(sessionUser.email || "").toLowerCase().trim()) {
      return res.status(409).json({ success: false, error: "You cannot invite your own account to this workspace." });
    }
    const existingMember = await getWorkspaceMembership(clientId, invitedEmail).catch(() => null);
    if (existingMember?.membership_role === "owner") {
      return res.status(409).json({ success: false, error: "That email address is already an owner of this workspace." });
    }

    const { data: pendingRows } = await sb
      .from("workspace_onboarding_invites")
      .select("id, invited_email")
      .eq("client_id", clientId)
      .eq("status", "pending")
      .limit(20);
    const otherPendingCount = (pendingRows || []).filter((r) => String(r.invited_email || "").toLowerCase() !== invitedEmail).length;
    if (otherPendingCount >= 15) {
      return res.status(429).json({ success: false, error: "Too many pending invitations for this workspace. Please revoke unused invitations first." });
    }

    // Revoke any earlier pending invitation for the same (client, email) so revoking the latest cannot be bypassed
    const { error: revOldErr } = await sb
      .from("workspace_onboarding_invites")
      .update({ status: "revoked", updated_at: new Date().toISOString() })
      .eq("client_id", clientId)
      .eq("invited_email", invitedEmail)
      .eq("status", "pending");
    if (revOldErr) console.warn("[onboarding/invite] revoke earlier pending invite warning:", revOldErr.message);

    const { rawToken, tokenHash } = generateOnboardingInviteToken();
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();

    const { data: inserted, error: insErr } = await sb
      .from("workspace_onboarding_invites")
      .insert({
        client_id: clientId,
        invited_email: invitedEmail,
        invited_name: invitedName,
        token_hash: tokenHash,
        scope,
        invited_by_email: String(sessionUser.email || "").toLowerCase().trim(),
        status: "pending",
        expires_at: expiresAt,
      })
      .select("id, invited_email, invited_name, scope, status, expires_at, created_at")
      .maybeSingle();
    if (insErr) throw new Error(insErr.message);

    const { host, proto } = resolveCanonicalOAuthHost(req);
    const acceptUrl = `${proto}://${host}/signup/invite?token=${rawToken}`;
    const workspaceName = access.clientRow.client_name;
    const scopeLabel =
      scope === "connect_crm"
        ? "connect your CRM"
        : scope === "full_setup"
          ? "help complete your Pulse setup"
          : "connect your accounting tool";

    const emailUser = process.env.PMA_EMAIL_USER || "pulse@pulsedashboard.co.uk";
    const emailPass = process.env.PMA_EMAIL_APP_PASSWORD;
    let emailSent = false;
    const isSyntheticRecipient = invitedEmail.endsWith("@sandbox.pulsedashboard.local");

    if (emailPass && !access.isSandboxTest && !isSyntheticRecipient) {
      try {
        const transporter = getSharedMailTransporter({ user: emailUser, pass: emailPass });
        const safeSender = stripHeaderControls_(sessionUser.name || sessionUser.email);
        const safeWorkspace = stripHeaderControls_(workspaceName);
        await transporter.sendMail({
          from: `"Pulse" <${emailUser}>`,
          replyTo: sessionUser.email,
          to: invitedEmail,
          subject: `${safeSender} invited you to ${scopeLabel} for ${safeWorkspace}`,
          text: `Hello${invitedName ? ` ${invitedName}` : ""},\n\n${safeSender} has invited you to ${scopeLabel} for ${safeWorkspace} in Pulse.\n\nAccept your invitation here:\n${acceptUrl}\n\nThis link expires in 7 days and requires signing in with ${invitedEmail} via Google or Microsoft.\n\nThanks,\nThe Pulse team`,
          html: `
            <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 24px; color: #1e293b;">
              <h2 style="color: #0047AB; margin-top: 0;">You have been invited to Pulse</h2>
              <p style="font-size: 14px; line-height: 1.6;">Hello${invitedName ? ` ${escapeHtml_(invitedName)}` : ""},</p>
              <p style="font-size: 14px; line-height: 1.6;"><strong>${escapeHtml_(safeSender)}</strong> has invited you to ${escapeHtml_(scopeLabel)} for <strong>${escapeHtml_(safeWorkspace)}</strong>.</p>
              <p style="margin: 24px 0;">
                <a href="${escapeHtml_(acceptUrl)}" style="display: inline-block; background: #0047AB; color: #ffffff; text-decoration: none; padding: 11px 20px; border-radius: 8px; font-weight: 600; font-size: 14px;">Accept invitation</a>
              </p>
              <p style="font-size: 12.5px; color: #64748b; line-height: 1.5;">Please sign in using <strong>${escapeHtml_(invitedEmail)}</strong> via Google or Microsoft. This invitation expires in 7 days.</p>
            </div>
          `,
        });
        emailSent = true;
      } catch (mailErr) {
        console.warn("[onboarding/invite] email send warning:", mailErr.message);
      }
    }

    const canRevealSandboxLink =
      access.isSandboxTest &&
      (Boolean(sessionUser.isAdmin) || isSyntheticRecipient);

    return res.status(200).json({
      success: true,
      invite: inserted,
      emailSent,
      ...(canRevealSandboxLink ? { sandboxAcceptUrl: acceptUrl } : {}),
    });
  } catch (err) {
    return res.status(500).json({
      success: false,
      error: sessionUser.isAdmin
        ? sanitizeSpreadsheetTerms(err?.message || "Could not process invitation.")
        : "Could not process invitation. Please try again.",
    });
  }
}
