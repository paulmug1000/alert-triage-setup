/**
 * ============================================================================
 * FLEET CLIENT SETTINGS MATRIX API: /api/pma/fleet-client-settings
 * ============================================================================
 * GET:  Returns every non-archived client's current value and read-only summary
 *       across all Pulse settings (zero Google Sheets API calls).
 * POST: Validates and applies staged individual or bulk setting edits across
 *       one or more clients.
 *
 * Strictly Admin-only (`AGENTS.md` Rule 15).
 * ============================================================================
 */

import { installSheetIdBoundary } from "../../../services/sheetTokenService.js";
import {
  checkRateLimit,
  getTrustedClientIp,
  resolveLiveSessionUser,
} from "../../../services/authService.js";
import { isReadOnlySession } from "../../../services/userPermissions.js";
import { assertTrustedOrigin } from "../../../utils/helpers.js";
import {
  applyFleetClientSettingsUpdates,
  getFleetClientSettingsMatrix,
} from "../../../services/fleetClientSettingsService.js";

export const config = {
  maxDuration: 300,
};

export default async function handler(req, res) {
  const sessionUser = await resolveLiveSessionUser(req, res);
  if (!sessionUser) {
    return res.status(401).json({ success: false, error: "Active session required." });
  }

  installSheetIdBoundary(req, res, sessionUser);
  if (!sessionUser.isAdmin) {
    return res.status(403).json({
      success: false,
      error: "Forbidden: Admin privileges required to manage fleet client settings.",
    });
  }

  const rl = await checkRateLimit(
    "pma-fleet-client-settings",
    sessionUser.email || getTrustedClientIp(req),
    30,
    60
  );
  if (!rl.allowed) {
    return res.status(429).json({
      success: false,
      error: "Too many requests. Please slow down.",
    });
  }

  if (req.method === "GET") {
    try {
      const payload = await getFleetClientSettingsMatrix();
      return res.status(200).json({ success: true, ...payload });
    } catch (err) {
      console.error("GET /api/pma/fleet-client-settings error:", err);
      return res.status(500).json({
        success: false,
        error: err?.message || "Failed to load client settings matrix.",
      });
    }
  }

  if (req.method === "POST") {
    if (!assertTrustedOrigin(req, res)) return;
    if (isReadOnlySession(sessionUser)) {
      return res.status(403).json({
        success: false,
        error: "Forbidden: Read-only session cannot modify fleet client settings.",
      });
    }

    const { updatesByClient, templateUpdates } = req.body || {};

    try {
      const result = await applyFleetClientSettingsUpdates({
        updatesByClient,
        templateUpdates,
        updatedBy: sessionUser.email || "Admin",
      });
      return res.status(200).json(result);
    } catch (err) {
      const status = Number(err?.statusCode) || 500;
      if (status >= 500) {
        console.error("POST /api/pma/fleet-client-settings error:", err);
      }
      return res.status(status).json({
        success: false,
        error: err?.message || "Failed to save client settings updates.",
      });
    }
  }

  res.setHeader("Allow", "GET, POST");
  return res.status(405).json({ success: false, error: "Method not allowed." });
}
