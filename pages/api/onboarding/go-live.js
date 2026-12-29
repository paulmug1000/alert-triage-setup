import { resolveLiveSessionUser, checkRateLimit, getTrustedClientIp } from "../../../services/authService.js";
import { installApi500TelemetryHook } from "../../../services/apiErrorTelemetryService.js";
import { installSheetIdBoundary } from "../../../services/sheetTokenService.js";
import { isReadOnlySession } from "../../../services/userPermissions.js";
import { canUserManageSelfServeOnboarding } from "../../../services/workspaceMembershipService.js";
import { finalizeSelfServeGoLive } from "../../../services/selfServeOnboardingService.js";
import { assertTrustedOrigin, sanitizeSpreadsheetTerms } from "../../../utils/helpers.js";

export const config = {
  maxDuration: 180,
};

export default async function handler(req, res) {
  installApi500TelemetryHook(req, res);
  res.setHeader("Cache-Control", "private, no-store");
  if (req.method !== "POST") {
    return res.status(405).json({ success: false, error: "Method not allowed." });
  }
  if (!assertTrustedOrigin(req, res)) return;

  const sessionUser = await resolveLiveSessionUser(req, res);
  if (!sessionUser) return res.status(401).json({ success: false, error: "Active session required." });
  installSheetIdBoundary(req, res, sessionUser);

  if (isReadOnlySession(sessionUser)) {
    return res.status(403).json({ success: false, error: "Read-only sessions cannot launch workspaces." });
  }

  const rl = await checkRateLimit("onboarding-go-live", sessionUser.email || getTrustedClientIp(req), 15, 60);
  if (!rl.allowed) return res.status(429).json({ success: false, error: "Too many requests. Please wait a moment." });

  const { clientId = "" } = req.body || {};
  if (!String(clientId || "").trim()) {
    return res.status(400).json({ success: false, error: "clientId is required." });
  }

  const access = await canUserManageSelfServeOnboarding(sessionUser, String(clientId).trim(), {
    requiredScope: "accounting",
  });
  if (!access.allowed || !access.clientRow) {
    return res.status(access.status || 403).json({ success: false, error: "Access denied for this workspace." });
  }

  try {
    const result = await finalizeSelfServeGoLive({
      clientRow: access.clientRow,
      userEmail: sessionUser.email,
    });
    return res.status(200).json({ success: true, ...result });
  } catch (err) {
    const status = Number.isInteger(err?.statusCode) && err.statusCode >= 400 && err.statusCode < 600 ? err.statusCode : 500;
    return res.status(status).json({
      success: false,
      error:
        sessionUser.isAdmin || status < 500
          ? sanitizeSpreadsheetTerms(err?.message || "Could not launch workspace.")
          : "Could not launch workspace. Please try again.",
    });
  }
}
