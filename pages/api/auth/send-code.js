import { sendOtp, getTrustedClientIp } from "../../../services/authService";
import { assertTrustedOrigin } from "../../../utils/helpers";
import { installApi500TelemetryHook } from "../../../services/apiErrorTelemetryService";

export default async function handler(req, res) {
  installApi500TelemetryHook(req, res);
  if (req.method !== "POST") {
    return res.status(405).json({ success: false, error: "Method not allowed" });
  }
  if (!assertTrustedOrigin(req, res)) return;

  try {
    const { email } = req.body || {};
    if (!email) {
      return res.status(400).json({ success: false, message: "Email is required", error: "Email is required" });
    }

    const clientIp = getTrustedClientIp(req);
    const result = await sendOtp(email, null, clientIp);
    const payload = result && !result.success && result.message
      ? { ...result, error: result.message }
      : result;
    return res.status(200).json(payload);
  } catch (error) {
    console.error("❌ /api/auth/send-code error:", error);
    const msg = "Failed to send verification code. Please try again.";
    return res.status(500).json({ success: false, message: msg, error: msg });
  }
}
