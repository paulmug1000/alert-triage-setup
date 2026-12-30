/**
 * ============================================================================
 * GLOBAL SETTINGS API: /api/pma/global-settings
 * ============================================================================
 * GET:  Loads global defaults (UK payroll tax tables, standard lead sources,
 *       default KPI colouring rules, new client defaults) and fleet comparison counts.
 * POST: Saves global defaults to `public.system_config` and propagates updates
 *       across non-archived tenants.
 *
 * Strictly Admin-only (`AGENTS.md` Rule 15).
 * ============================================================================
 */

import { installSheetIdBoundary } from "../../../services/sheetTokenService.js";
import { resolveLiveSessionUser, checkRateLimit, getTrustedClientIp } from "../../../services/authService.js";
import { isReadOnlySession } from "../../../services/userPermissions.js";
import { assertTrustedOrigin } from "../../../utils/helpers.js";
import { getGlobalSettings, saveGlobalSettings } from "../../../services/globalSettingsService.js";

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
      error: "Forbidden: Admin privileges required to manage global settings.",
    });
  }

  const rl = await checkRateLimit(
    "pma-global-settings",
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
      const payload = await getGlobalSettings();
      return res.status(200).json({ success: true, ...payload });
    } catch (err) {
      console.error("GET /api/pma/global-settings error:", err);
      return res.status(500).json({
        success: false,
        error: err.message || "Failed to load global settings.",
      });
    }
  }

  if (req.method === "POST") {
    if (!assertTrustedOrigin(req, res)) return;
    if (isReadOnlySession(sessionUser)) {
      return res.status(403).json({
        success: false,
        error: "Forbidden: Read-only session cannot modify global settings.",
      });
    }

    const {
      payrollTaxTables,
      standardLeadSources,
      defaultKpiColourRules,
      newClientDefaults,
      propagateToClients = true,
      applyKpiToMatchingDefaults = true,
      overwriteCustomKpiOverrides = false,
    } = req.body || {};

    try {
      const result = await saveGlobalSettings({
        payrollTaxTables,
        standardLeadSources,
        defaultKpiColourRules,
        newClientDefaults,
        propagateToClients: Boolean(propagateToClients),
        applyKpiToMatchingDefaults: Boolean(applyKpiToMatchingDefaults),
        overwriteCustomKpiOverrides: Boolean(overwriteCustomKpiOverrides),
        deferFleetRecalc: true,
        updatedBy: sessionUser.email || "Admin",
      });
      return res.status(200).json(result);
    } catch (err) {
      console.error("POST /api/pma/global-settings error:", err);
      return res.status(500).json({
        success: false,
        error: err.message || "Failed to save global settings.",
      });
    }
  }

  res.setHeader("Allow", "GET, POST");
  return res.status(405).json({ success: false, error: "Method not allowed." });
}
