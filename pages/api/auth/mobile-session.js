import {
  createSessionForVerifiedEmail,
  resolveLiveSessionUser,
  getTrustedClientIp,
  checkRateLimit,
} from "../../../services/authService";
import {
  consumeMobileOAuthTicket,
  enrollMobileDeviceSession,
  refreshMobileDeviceSession,
  revokeMobileDeviceSession,
  issueMobileBrowserBridgeTicket,
  isValidMobileIntegrationTarget,
} from "../../../services/mobileAuthService";
import { assertTrustedOrigin } from "../../../utils/helpers";
import { installApi500TelemetryHook } from "../../../services/apiErrorTelemetryService";

/**
 * Mobile App Session Lifecycle Endpoint (multi-role: PMA & Pulse)
 * POST /api/auth/mobile-session
 *
 * Actions:
 *   - exchange_oauth_ticket: redeems PKCE-bound single-use ticket from OS browser OAuth
 *   - enroll_device: issues 90-day rotating Keychain refresh token for current session
 *   - refresh_session: rotates Keychain device token and refreshes HttpOnly session cookie
 *   - revoke_device: revokes a device refresh token on sign-out
 *   - mint_browser_bridge: issues single-use ticket to open external integration OAuth in OS browser
 */
export default async function handler(req, res) {
  installApi500TelemetryHook(req, res);
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");

  if (req.method !== "POST") {
    return res.status(405).json({ success: false, error: "Method not allowed" });
  }
  if (!assertTrustedOrigin(req, res)) return;

  const clientIp = getTrustedClientIp(req);
  const rl = await checkRateLimit("mobile-session", clientIp, 40, 60);
  if (!rl.allowed) {
    return res.status(429).json({
      success: false,
      error: "Too many mobile session requests. Please try again shortly.",
    });
  }

  const {
    action,
    ticket,
    mobileVerifier,
    deviceToken,
    platform,
    deviceName,
    targetPath,
  } = req.body || {};

  try {
    if (action === "exchange_oauth_ticket") {
      const consumed = await consumeMobileOAuthTicket({ ticket, mobileVerifier });
      if (!consumed.valid) {
        return res.status(401).json({ success: false, error: consumed.error });
      }
      const result = await createSessionForVerifiedEmail(
        consumed.email,
        res,
        consumed.provider,
        undefined,
        clientIp
      );
      if (!result.success) {
        return res.status(401).json({
          success: false,
          error: result.message || "Unable to complete mobile sign-in.",
        });
      }
      return res.status(200).json({
        success: true,
        user: result.user,
        returnTo: consumed.returnTo,
      });
    }

    if (action === "refresh_session") {
      const refreshed = await refreshMobileDeviceSession({
        deviceToken,
        res,
        clientIp,
      });
      if (!refreshed.success) {
        const isTransient = Boolean(refreshed.transient || (refreshed.unauthorized === false && !refreshed.adminOtpBlocked));
        return res.status(isTransient ? 503 : 401).json({
          success: false,
          ...(isTransient ? { transient: true } : {}),
          error: refreshed.message || "Unable to refresh device session.",
        });
      }
      return res.status(200).json({
        success: true,
        user: refreshed.user,
        deviceToken: refreshed.deviceToken,
        expiresAt: refreshed.expiresAt,
      });
    }

    if (action === "enroll_device") {
      const sessionUser = await resolveLiveSessionUser(req, res);
      if (!sessionUser) {
        return res.status(401).json({ success: false, error: "Active session required." });
      }
      const enrolled = await enrollMobileDeviceSession({
        email: sessionUser.email,
        authProvider: sessionUser.authProvider || "EmailOTP",
        platform,
        deviceName,
      });
      return res.status(200).json({
        success: true,
        deviceToken: enrolled.deviceToken,
        expiresAt: enrolled.expiresAt,
        authProvider: enrolled.authProvider,
      });
    }

    if (action === "revoke_device") {
      const sessionUser = await resolveLiveSessionUser(req, res);
      await revokeMobileDeviceSession({
        deviceToken,
        expectedEmail: sessionUser?.email || "",
      });
      return res.status(200).json({ success: true });
    }

    if (action === "mint_browser_bridge") {
      const sessionUser = await resolveLiveSessionUser(req, res);
      if (!sessionUser) {
        return res.status(401).json({ success: false, error: "Active session required." });
      }
      if (sessionUser.isReadOnly || sessionUser.authProvider === "EmailOTP") {
        return res.status(403).json({
          success: false,
          error: "External tool connections require Google, Microsoft, or password sign-in.",
        });
      }
      if (!isValidMobileIntegrationTarget(targetPath)) {
        return res.status(400).json({
          success: false,
          error: "Invalid integration destination.",
        });
      }
      const bridgeTicket = await issueMobileBrowserBridgeTicket({
        email: sessionUser.email,
        authProvider: sessionUser.authProvider,
        targetPath,
      });
      return res.status(200).json({
        success: true,
        ticket: bridgeTicket,
        bridgeUrl: `/api/auth/mobile-bridge?ticket=${encodeURIComponent(bridgeTicket)}`,
      });
    }

    return res.status(400).json({ success: false, error: "Unknown mobile session action." });
  } catch (err) {
    console.error("❌ /api/auth/mobile-session error:", err?.message || err);
    return res.status(500).json({
      success: false,
      error: "Unable to process mobile session request. Please try again.",
    });
  }
}
