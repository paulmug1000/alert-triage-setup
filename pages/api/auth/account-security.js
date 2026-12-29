import {
  resolveLiveSessionUser,
  getTrustedClientIp,
  checkRateLimit,
} from "../../../services/authService.js";
import { isReadOnlySession } from "../../../services/userPermissions.js";
import {
  getAccountSecurityStatus,
  changeAuthenticatedPassword,
  startMfaEnrollment,
  confirmMfaEnrollment,
  regenerateAuthenticatedRecoveryCodes,
} from "../../../services/passwordAuthService.js";
import { assertTrustedOrigin } from "../../../utils/helpers.js";
import { installApi500TelemetryHook } from "../../../services/apiErrorTelemetryService.js";

/**
 * Authenticated Account Security API (Password & Authenticator 2FA management)
 * GET  /api/auth/account-security
 * POST /api/auth/account-security
 */
export default async function handler(req, res) {
  installApi500TelemetryHook(req, res);
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");

  if (req.method !== "GET" && req.method !== "POST") {
    return res.status(405).json({ success: false, error: "Method not allowed" });
  }

  const sessionUser = await resolveLiveSessionUser(req, res);
  if (!sessionUser) {
    return res.status(401).json({ success: false, error: "Authentication required." });
  }
  if (isReadOnlySession(sessionUser)) {
    return res.status(403).json({
      success: false,
      error: "Read-only sessions cannot modify password or 2FA settings.",
    });
  }

  const clientIp = getTrustedClientIp(req);
  const rl = await checkRateLimit("account_security", sessionUser.email || clientIp, 30, 60);
  if (!rl.allowed) {
    return res.status(429).json({
      success: false,
      error: "Too many security requests. Please try again shortly.",
    });
  }

  try {
    if (req.method === "GET") {
      const status = await getAccountSecurityStatus(sessionUser.email);
      return res.status(200).json({
        success: true,
        ...status,
        authProvider: sessionUser.authProvider || "OAuth",
      });
    }

    if (!assertTrustedOrigin(req, res)) return;

    const { action, currentPassword, newPassword, totpCode, code } = req.body || {};
    /** @type {any} */
    let result = null;

    if (action === "change_password") {
      result = await changeAuthenticatedPassword({
        sessionUser,
        currentPassword,
        newPassword,
        totpCode,
        req,
        res,
        clientIp,
      });
    } else if (action === "start_mfa_setup") {
      result = await startMfaEnrollment({
        sessionUser,
        currentPassword,
        totpCode,
      });
    } else if (action === "confirm_mfa_setup") {
      result = await confirmMfaEnrollment({
        sessionUser,
        currentPassword,
        code,
        req,
        res,
        clientIp,
      });
    } else if (action === "regenerate_recovery_codes") {
      result = await regenerateAuthenticatedRecoveryCodes({
        sessionUser,
        currentPassword,
        totpCode,
        clientIp,
      });
    } else {
      return res.status(400).json({
        success: false,
        error: "Unknown account security action.",
      });
    }

    const statusCode = Number(result?.status) || (result?.success ? 200 : 400);
    const { status: _ignoredStatus, ...publicPayload } = result || {};
    if (!publicPayload.success && publicPayload.message && !publicPayload.error) {
      publicPayload.error = publicPayload.message;
    }
    return res.status(statusCode).json(publicPayload);
  } catch (err) {
    console.error("❌ /api/auth/account-security error:", err?.message || err);
    return res.status(500).json({
      success: false,
      error: "Failed to update account security settings. Please try again.",
    });
  }
}
