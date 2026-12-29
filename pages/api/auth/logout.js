import { clearSessionCookie, clearSignupTicketCookie, revokeRequestSessionJti, revokeRequestSignupTicketJti, getTrustedClientIp, checkRateLimit } from "../../../services/authService.js";
import { clearMfaTrustCookie } from "../../../services/passwordAuthService.js";
import { assertTrustedOrigin } from "../../../utils/helpers.js";
import { installApi500TelemetryHook } from "../../../services/apiErrorTelemetryService.js";

export default async function handler(req, res) {
  installApi500TelemetryHook(req, res);
  if (req.method !== "POST") {
    return res.status(405).json({ success: false, error: "Method not allowed" });
  }
  if (!assertTrustedOrigin(req, res)) return;
  const rl = await checkRateLimit("auth-logout", getTrustedClientIp(req), 60, 60);
  if (!rl.allowed) {
    return res.status(429).json({ success: false, error: "Too many logout requests. Please retry shortly." });
  }
  try {
    await Promise.all([
      revokeRequestSessionJti(req),
      revokeRequestSignupTicketJti(req),
    ]);
    clearSessionCookie(res);
    clearSignupTicketCookie(res);
    clearMfaTrustCookie(res);
    return res.status(200).json({ success: true, message: "Logged out successfully" });
  } catch (error) {
    console.error("❌ /api/auth/logout error:", error);
    return res.status(500).json({ success: false, error: "Failed to log out" });
  }
}
