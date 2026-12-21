import { resolveLiveSessionUser, checkRateLimit, getTrustedClientIp } from "../../../services/authService.js";
import { getSheetsClient } from "../../../services/sheetsClient.js";
import { isSupabaseControlPlaneActive } from "../../../services/supabaseClient.js";
import {
  resolveAuthorizedApiTenant,
  isReadOnlySession,
  installSheetIdBoundary,
} from "../../../services/userPermissions.js";
import { assertClientPortalLive } from "../../../services/setupService.js";
import { setOutgoingItemsFyVisibilityDirect } from "../../../services/outgoingFyVisibilityService.js";
import { assertTrustedOrigin, sanitizeSpreadsheetTerms } from "../../../utils/helpers.js";

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ success: false, error: "Method not allowed. Use POST." });
  }
  if (!assertTrustedOrigin(req, res)) return;

  const sessionUser = await resolveLiveSessionUser(req, res);
  if (!sessionUser) {
    return res.status(401).json({ success: false, error: "Unauthorized: Active session required" });
  }
  if (isReadOnlySession(sessionUser)) {
    return res.status(403).json({
      success: false,
      error: "Pulse is read-only when logged in with a one-time password.",
    });
  }

  installSheetIdBoundary(req, res, sessionUser);

  const rl = await checkRateLimit("portal-outgoing-fy-vis", sessionUser.email || getTrustedClientIp(req), 60, 60);
  if (!rl.allowed) {
    return res.status(429).json({ success: false, error: "Too many requests. Please wait a moment and try again." });
  }

  const isPortalAdmin = Boolean(!sessionUser?.isReadOnly && (sessionUser?.isAdmin || sessionUser?.role === "Admin"));
  const {
    clientId: reqClientId = "",
    clientSheetId = "",
    clientName = "",
    fyStartYm = "",
    fyStartYms = [],
    visibility = "pinned",
    items = [],
  } = req.body || {};

  if (!String(reqClientId || "").trim() && !String(clientSheetId || "").trim()) {
    return res.status(400).json({
      success: false,
      error: isPortalAdmin ? "Missing required clientId/clientSheetId." : "Missing required workspace identifier.",
    });
  }
  if (!Array.isArray(items) || items.length === 0 || items.length > 250) {
    return res.status(400).json({
      success: false,
      error: "Please select between 1 and 250 items to update.",
    });
  }

  try {
    let sheets = null;
    let tenantAuth = await resolveAuthorizedApiTenant(sessionUser, {
      clientId: reqClientId,
      clientSheetId,
      clientName,
      sheets: null,
    });
    if (!tenantAuth.authorized && tenantAuth.status === 403 && !(await isSupabaseControlPlaneActive().catch(() => false))) {
      sheets = await getSheetsClient();
      tenantAuth = await resolveAuthorizedApiTenant(sessionUser, {
        clientId: reqClientId,
        clientSheetId,
        clientName,
        sheets,
      });
    }
    if (!tenantAuth.authorized) {
      return res.status(tenantAuth.status || 403).json({
        success: false,
        error: isPortalAdmin ? tenantAuth.error : sanitizeSpreadsheetTerms(tenantAuth.error || "Access denied."),
      });
    }

    const resolvedClientSheetId = tenantAuth.clientSheetId;
    const verifiedClientName = tenantAuth.clientName || clientName || "";
    const liveGate = await assertClientPortalLive(sessionUser, verifiedClientName, res);
    if (!liveGate.allowed) return;

    const isSenior = Boolean(
      sessionUser.isSenior ||
        sessionUser.role === "Senior (Restricted)" ||
        String(sessionUser.role || "").toLowerCase().includes("senior")
    );

    const result = await setOutgoingItemsFyVisibilityDirect({
      clientId: tenantAuth.clientId || reqClientId,
      clientSheetId: resolvedClientSheetId,
      clientName: verifiedClientName,
      fyStartYm,
      fyStartYms,
      visibility,
      items,
      rejectRestrictedForSenior: isSenior,
    });

    return res.status(200).json(result);
  } catch (err) {
    console.error("Error in POST /api/portal/outgoing-fy-visibility:", err);
    const status = Number.isInteger(err?.statusCode) ? err.statusCode : 500;
    const rawMsg = err?.message || "Failed to update visibility.";
    return res.status(status).json({
      success: false,
      error: isPortalAdmin ? rawMsg : sanitizeSpreadsheetTerms(rawMsg),
    });
  }
}
