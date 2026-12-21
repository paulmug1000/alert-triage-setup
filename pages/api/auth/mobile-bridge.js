import {
  createSessionForVerifiedEmail,
  getTrustedClientIp,
  checkRateLimit,
} from "../../../services/authService";
import { consumeMobileBrowserBridgeTicket } from "../../../services/mobileAuthService";
import { installApi500TelemetryHook } from "../../../services/apiErrorTelemetryService";

/**
 * Authenticated External Integration OAuth Bridge for Capacitor Mobile
 * GET /api/auth/mobile-bridge?ticket=...
 *
 * Redeems a single-use 60-second ticket inside the OS system browser
 * (ASWebAuthenticationSession / Chrome Custom Tab), sets the HttpOnly session
 * cookie for that browser context, and redirects to the validated
 * `/api/integrations/{tool}/connect` endpoint.
 */
export default async function handler(req, res) {
  installApi500TelemetryHook(req, res);
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");

  if (req.method !== "GET") {
    return res.status(405).json({ success: false, error: "Method not allowed" });
  }

  const clientIp = getTrustedClientIp(req);
  const rl = await checkRateLimit("mobile-bridge", clientIp, 30, 60);
  if (!rl.allowed) {
    return res.status(429).json({ success: false, error: "Too many requests. Please retry shortly." });
  }

  const ticket = typeof req.query?.ticket === "string" ? req.query.ticket : "";
  const consumed = await consumeMobileBrowserBridgeTicket({ ticket });
  if (!consumed.valid) {
    res.redirect("/mobile-auth-callback?auth_error=bridge_expired");
    return;
  }

  const result = await createSessionForVerifiedEmail(
    consumed.email,
    res,
    consumed.authProvider,
    undefined,
    clientIp
  );
  if (!result.success) {
    res.redirect("/mobile-auth-callback?auth_error=unauthorized");
    return;
  }

  res.redirect(consumed.targetPath);
}
