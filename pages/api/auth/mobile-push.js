import {
  resolveLiveSessionUser,
  checkRateLimit,
  getTrustedClientIp,
} from "../../../services/authService";
import {
  registerMobilePushDevice,
  unregisterMobilePushDevice,
  unregisterMobilePushDeviceByToken,
  setMobilePushDeviceEnabled,
  getMobilePushStatusForUser,
} from "../../../services/mobilePushService";
import { assertTrustedOrigin } from "../../../utils/helpers";
import { installApi500TelemetryHook } from "../../../services/apiErrorTelemetryService";

/**
 * Native Push Notification Device Registration Endpoint
 * GET / POST /api/portal/mobile-push
 *
 * Scoped strictly to `sessionUser.email` (works for all authenticated roles:
 * Admin, ClientManager, ClientUser, Senior (Restricted), including read-only OTP).
 */
export default async function handler(req, res) {
  installApi500TelemetryHook(req, res);
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");

  if (req.method !== "GET" && req.method !== "POST") {
    return res.status(405).json({ success: false, error: "Method not allowed" });
  }
  if (req.method === "POST" && !assertTrustedOrigin(req, res)) return;

  const sessionUser = await resolveLiveSessionUser(req, res);
  if (!sessionUser) {
    if (req.method === "POST" && req.body?.action === "unregister") {
      const unregRl = await checkRateLimit("mobile-push-unreg", getTrustedClientIp(req), 20, 60);
      if (!unregRl.allowed) {
        return res.status(429).json({ success: false, error: "Too many notification requests. Please retry shortly." });
      }
      const result = await unregisterMobilePushDeviceByToken({ pushToken: req.body?.pushToken });
      return res.status(200).json({ success: true, ...result });
    }
    return res.status(401).json({ success: false, error: "Active session required." });
  }

  const rl = await checkRateLimit(
    "mobile-push",
    sessionUser.email || getTrustedClientIp(req),
    60,
    60
  );
  if (!rl.allowed) {
    return res.status(429).json({
      success: false,
      error: "Too many notification requests. Please retry shortly.",
    });
  }

  try {
    if (req.method === "GET") {
      const status = await getMobilePushStatusForUser({ email: sessionUser.email });
      return res.status(200).json({ success: true, ...status });
    }

    const { action, pushToken, platform, appVersion, enabled } = req.body || {};

    if (action === "register") {
      const result = await registerMobilePushDevice({
        email: sessionUser.email,
        pushToken,
        platform,
        appVersion,
        enabled: enabled === undefined ? true : Boolean(enabled),
      });
      return res.status(200).json({ success: true, ...result });
    }

    if (action === "unregister") {
      const result = await unregisterMobilePushDevice({
        email: sessionUser.email,
        pushToken,
      });
      return res.status(200).json({ success: true, ...result });
    }

    if (action === "set_enabled") {
      const result = await setMobilePushDeviceEnabled({
        email: sessionUser.email,
        pushToken,
        enabled: Boolean(enabled),
      });
      return res.status(200).json({ success: true, ...result });
    }

    return res.status(400).json({ success: false, error: "Unknown push notification action." });
  } catch (err) {
    console.error("❌ /api/portal/mobile-push error:", err?.message || err);
    return res.status(400).json({
      success: false,
      error: "Unable to update notification settings. Please try again.",
    });
  }
}
