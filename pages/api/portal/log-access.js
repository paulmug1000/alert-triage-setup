import { resolveLiveSessionUser, getTrustedClientIp, checkRateLimit } from "../../../services/authService.js";
import { getSheetsClient } from "../../../services/sheetsClient.js";
import { isSupabaseControlPlaneActive } from "../../../services/supabaseClient.js";
import { resolveAuthorizedApiTenant } from "../../../services/userPermissions.js";
import { assertClientPortalLive } from "../../../services/setupService.js";
import { logPulseActivity } from "../../../services/pulseLogger.js";
import { installSheetIdBoundary } from "../../../services/sheetTokenService.js";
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

  installSheetIdBoundary(req, res, sessionUser);

  const rl = await checkRateLimit("portal-log-access", sessionUser.email || getTrustedClientIp(req), 60, 60);
  if (!rl.allowed) {
    return res.status(429).json({ success: false, error: "Too many requests. Please slow down." });
  }

  const { clientId = "", clientName, clientSheetId, action = "PORTAL_ENTERED" } = req.body || {};

  if (!clientName && !clientSheetId && !clientId) {
    return res.status(400).json({ success: false, error: "clientId or clientName is required" });
  }

  try {
    let sheets = null;
    let auth = await resolveAuthorizedApiTenant(sessionUser, {
      clientId,
      clientSheetId,
      clientName,
      sheets: null,
    });
    if (!auth.authorized && auth.status === 403 && !(await isSupabaseControlPlaneActive().catch(() => false))) {
      sheets = await getSheetsClient();
      auth = await resolveAuthorizedApiTenant(sessionUser, {
        clientId,
        clientSheetId,
        clientName,
        sheets,
      });
    }
    if (!auth.authorized) {
      return res.status(auth.status || 403).json({
        success: false,
        error: sessionUser?.isAdmin ? auth.error : sanitizeSpreadsheetTerms(auth.error || "Access denied."),
      });
    }
    const targetClient = auth.clientName || String(clientName || "").trim();
    const cleanSheetId = auth.clientSheetId || "";
    const liveGate = await assertClientPortalLive(sessionUser, targetClient, res);
    if (!liveGate.allowed) return;
    const clientIp = getTrustedClientIp(req);

    await logPulseActivity(sheets, {
      clientName: targetClient,
      category: "PORTAL",
      action: action === "PORTAL_ENTERED" ? "PORTAL_ENTERED" : "PORTAL_ENTERED",
      summary: `${sessionUser.name || sessionUser.email} accessed ${targetClient} workspace`,
      details: {
        role: sessionUser.role,
        ...(sessionUser.isAdmin && cleanSheetId ? { clientSheetId: cleanSheetId } : {}),
        ip: clientIp,
      },
      user: sessionUser.name || sessionUser.email
    });

    return res.status(200).json({ success: true });
  } catch (err) {
    console.error("❌ /api/portal/log-access error:", err);
    return res.status(500).json({ success: false, error: sessionUser?.isAdmin ? err.message : sanitizeSpreadsheetTerms(err.message || "Request failed.") });
  }
}
