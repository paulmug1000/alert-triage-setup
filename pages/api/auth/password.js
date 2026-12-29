import { getTrustedClientIp, checkRateLimit } from "../../../services/authService.js";
import { installSheetIdBoundary } from "../../../services/userPermissions.js";
import {
  loginWithPassword,
  verifyPasswordMfa,
  requestPasswordSetupOrReset,
  inspectPasswordResetToken,
  completePasswordReset,
  startMfaEnrollment,
  confirmMfaEnrollment,
  enrichAuthenticatedUserWithInitialSetup,
} from "../../../services/passwordAuthService.js";
import { assertTrustedOrigin } from "../../../utils/helpers.js";
import { installApi500TelemetryHook } from "../../../services/apiErrorTelemetryService.js";

/**
 * Unauthenticated Password & Authenticator 2FA Sign-In / Setup / Reset API
 * POST /api/auth/password
 */
export default async function handler(req, res) {
  installApi500TelemetryHook(req, res);
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");

  if (req.method !== "POST") {
    return res.status(405).json({ success: false, error: "Method not allowed" });
  }
  if (!assertTrustedOrigin(req, res)) return;

  const clientIp = getTrustedClientIp(req);
  const rl = await checkRateLimit("auth_password_api", clientIp, 40, 60);
  if (!rl.allowed) {
    const msg = "Too many authentication requests. Please try again shortly.";
    return res.status(429).json({ success: false, message: msg, error: msg });
  }

  const {
    action,
    email,
    password,
    newPassword,
    token,
    setupToken,
    challengeToken,
    code,
    useRecoveryCode,
    rememberDevice,
  } = req.body || {};

  try {
    /** @type {any} */
    let result = null;

    if (action === "login") {
      result = await loginWithPassword({ email, password, req, res, clientIp });
    } else if (action === "verify_mfa") {
      result = await verifyPasswordMfa({
        challengeToken,
        code,
        useRecoveryCode: Boolean(useRecoveryCode),
        rememberDevice: Boolean(rememberDevice),
        res,
        clientIp,
      });
    } else if (action === "request_reset") {
      result = await requestPasswordSetupOrReset({
        email,
        clientIp,
        purpose: "setup_or_reset",
      });
    } else if (action === "inspect_reset_token") {
      result = await inspectPasswordResetToken({ token, clientIp });
    } else if (action === "complete_reset") {
      result = await completePasswordReset({ token, newPassword, clientIp });
    } else if (action === "start_mfa_setup") {
      result = await startMfaEnrollment({ setupToken });
    } else if (action === "confirm_mfa_setup") {
      result = await confirmMfaEnrollment({
        setupToken,
        code,
        res,
        clientIp,
      });
    } else {
      return res.status(400).json({
        success: false,
        message: "Unknown authentication action.",
        error: "Unknown authentication action.",
      });
    }

    if (result?.success && result?.user) {
      installSheetIdBoundary(req, res, result.user);
      result.user = await enrichAuthenticatedUserWithInitialSetup(req, res, result.user);
    }

    const statusCode = Number(result?.status) || (result?.success ? 200 : 400);
    const { status: _ignoredStatus, ...publicPayload } = result || {};
    if (!publicPayload.success && publicPayload.message && !publicPayload.error) {
      publicPayload.error = publicPayload.message;
    }
    return res.status(statusCode).json(publicPayload);
  } catch (err) {
    console.error("❌ /api/auth/password error:", err?.message || err);
    const msg = "Authentication request failed. Please try again.";
    return res.status(500).json({ success: false, message: msg, error: msg });
  }
}
