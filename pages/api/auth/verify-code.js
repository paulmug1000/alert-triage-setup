import { verifyOtp, getTrustedClientIp } from "../../../services/authService";
import { getClientSetupStatusForPortal } from "../../../services/setupService";
import { redisClient } from "../../../services/redisClient";
import { installSheetIdBoundary, maskResponseSheetIdsForUser } from "../../../services/userPermissions";
import { assertTrustedOrigin } from "../../../utils/helpers";
import { installApi500TelemetryHook } from "../../../services/apiErrorTelemetryService";

export default async function handler(req, res) {
  installApi500TelemetryHook(req, res);
  if (req.method !== "POST") {
    return res.status(405).json({ success: false, error: "Method not allowed" });
  }
  if (!assertTrustedOrigin(req, res)) return;

  try {
    const { email, code } = req.body || {};
    if (!email || !code) {
      return res.status(400).json({ success: false, message: "Email and code are required", error: "Email and code are required" });
    }

    const clientIp = getTrustedClientIp(req);

    const result = await verifyOtp(email, code, null, res, clientIp);
    if (result.success && result.user) {
      installSheetIdBoundary(req, res, result.user);
      try {
        const assigned = Array.isArray(result.user.assignedClients) ? result.user.assignedClients : [];
        if (assigned.length === 1 && assigned[0] && assigned[0] !== "*") {
          const singleClient = String(assigned[0]).trim();
          const normKey = `pulse:setup:${singleClient.toLowerCase().replace(/[^a-z0-9_-]/g, "_")}`;
          const rawSetup = redisClient?.isOpen ? await redisClient.get(normKey) : null;
          const parsedSetup = rawSetup ? JSON.parse(rawSetup) : null;
          if (parsedSetup?.setupMode === true && parsedSetup?.pulseLive !== true) {
            const initialSetupStatus = await getClientSetupStatusForPortal({
              clientName: singleClient,
              masterSheetId: parsedSetup.masterSheetId || ""
            });
            if (initialSetupStatus?.setupMode === true && initialSetupStatus?.pulseLive !== true) {
              const maskedStatus = maskResponseSheetIdsForUser(initialSetupStatus, result.user);
              result.user = /** @type {any} */ ({
                ...result.user,
                initialSetupClient: {
                  clientName: singleClient,
                  setupMode: true,
                  pulseLive: false,
                  setupStatus: maskedStatus
                },
                initialSetupStatus: maskedStatus
              });
            }
          }
        }
      } catch (_) {}
    }
    const payload = result && !result.success && result.message && !result.error
      ? { ...result, error: result.message }
      : result;
    return res.status(result.success ? 200 : 401).json(payload);
  } catch (error) {
    console.error("❌ /api/auth/verify-code error:", error);
    const msg = "An error occurred verifying code. Please try again.";
    return res.status(500).json({ success: false, message: msg, error: msg });
  }
}
