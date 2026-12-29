import { getTrustedClientIp, checkRateLimit } from "../../../services/authService.js";
import { assertTrustedOrigin } from "../../../utils/helpers.js";
import { installApi500TelemetryHook } from "../../../services/apiErrorTelemetryService.js";

const RETIRED_MSG =
  "One-time email code sign-in has been retired. Please sign in with Microsoft, Google, or your email and password.";

export default async function handler(req, res) {
  installApi500TelemetryHook(req, res);
  if (req.method !== "POST") {
    return res.status(405).json({ success: false, error: "Method not allowed" });
  }
  if (!assertTrustedOrigin(req, res)) return;
  const rl = await checkRateLimit("auth_otp_retired", getTrustedClientIp(req), 20, 60);
  if (!rl.allowed) {
    return res.status(429).json({ success: false, message: RETIRED_MSG, error: RETIRED_MSG });
  }
  return res.status(410).json({
    success: false,
    retired: true,
    message: RETIRED_MSG,
    error: RETIRED_MSG,
  });
}
