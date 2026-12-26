/**
 * ============================================================================
 * SETUP KEYINFO API: /api/setup/keyinfo
 * ============================================================================
 * 
 * GET: Reads KeyInfo financial parameters directly from Master Sheet.
 * POST: Saves KeyInfo financial parameters to Master Sheet and marks task complete.
 */

import { resolveLiveSessionUser, checkRateLimit, getTrustedClientIp } from "../../../services/authService.js";
import { installSheetIdBoundary } from "../../../services/sheetTokenService.js";
import { assertSetupClientSheetBinding, canAccessPma, isReadOnlySession } from "../../../services/userPermissions.js";
import { getMasterKeyInfoSettings, saveMasterKeyInfoSettings } from "../../../services/setupService.js";
import { assertTrustedOrigin } from "../../../utils/helpers.js";

export default async function handler(req, res) {
  const sessionUser = await resolveLiveSessionUser(req, res);
  installSheetIdBoundary(req, res, sessionUser);
  if (!sessionUser) {
    return res.status(401).json({ success: false, error: "Active session required." });
  }

  if (!canAccessPma(sessionUser)) {
    return res.status(403).json({ success: false, error: "Access denied." });
  }

  const rl = await checkRateLimit("setup-keyinfo", sessionUser.email || getTrustedClientIp(req), 120, 60);
  if (!rl.allowed) {
    return res.status(429).json({ success: false, error: "Too many requests. Please slow down." });
  }

  if (req.method === "GET") {
    const reqClientId = String(req.query.clientId || "").trim();
    let { masterSheetId = "", clientName = "" } = req.query;
    if (!reqClientId && !masterSheetId && !clientName) {
      return res.status(400).json({ success: false, error: "Missing clientId, clientName, or masterSheetId" });
    }

    const bindAuth = await assertSetupClientSheetBinding(sessionUser, {
      clientId: reqClientId,
      clientName: clientName || "",
      masterSheetId,
    });
    if (!bindAuth.authorized) {
      return res.status(bindAuth.status || 403).json({ success: false, error: bindAuth.error || "Access denied to this client." });
    }
    masterSheetId = masterSheetId || bindAuth.masterSheetId || (bindAuth.clientId ? `ws_${bindAuth.clientId}` : "");
    clientName = bindAuth.clientName || clientName;

    try {
      const settings = await getMasterKeyInfoSettings(null, masterSheetId);
      if (!sessionUser.isAdmin && settings && typeof settings === "object") {
        const { masterDeploymentUrl: _mdu, ...safeSettings } = settings;
        return res.status(200).json({ success: true, settings: safeSettings });
      }
      return res.status(200).json({ success: true, settings });
    } catch (err) {
      console.error("GET /api/setup/keyinfo error:", err);
      return res.status(500).json({ success: false, error: sessionUser.isAdmin ? err.message : "Request failed." });
    }
  }

  if (req.method === "POST") {
    if (!assertTrustedOrigin(req, res)) return;
    if (isReadOnlySession(sessionUser) || !sessionUser.isAdmin) {
      return res.status(403).json({ success: false, error: "Forbidden: Admin privileges required to modify KeyInfo financial settings." });
    }
    const reqClientId = String(req.body?.clientId || "").trim();
    let { masterSheetId = "", clientName = "", settings } = req.body || {};
    if ((!reqClientId && !masterSheetId && !clientName) || !settings) {
      return res.status(400).json({ success: false, error: "Missing clientId/clientName/masterSheetId or settings." });
    }

    const bindAuth = await assertSetupClientSheetBinding(sessionUser, {
      clientId: reqClientId,
      clientName: clientName || "",
      masterSheetId,
    });
    if (!bindAuth.authorized) {
      return res.status(bindAuth.status || 403).json({ success: false, error: bindAuth.error || "Access denied to this client." });
    }
    masterSheetId = masterSheetId || bindAuth.masterSheetId || (bindAuth.clientId ? `ws_${bindAuth.clientId}` : "");
    clientName = bindAuth.clientName || clientName;

    try {
      const updated = await saveMasterKeyInfoSettings(null, {
        masterSheetId,
        clientName: bindAuth.clientName || clientName,
        settings,
        userEmail: sessionUser.email
      });
      return res.status(200).json({ success: true, settings: updated });
    } catch (err) {
      console.error("POST /api/setup/keyinfo error:", err);
      return res.status(500).json({ success: false, error: sessionUser.isAdmin ? err.message : "Request failed." });
    }
  }

  return res.status(405).json({ success: false, error: "Method not allowed." });
}
