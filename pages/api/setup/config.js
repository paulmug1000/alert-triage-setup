/**
 * ============================================================================
 * SETUP CONFIG API: /api/setup/config
 * ============================================================================
 * 
 * GET: Retrieves setup configuration, tool choices, and live connection status.
 * POST: Saves setup configuration, toggles setup mode, and updates KeyInfo Q4/Q8/Q9.
 * 
 * Access restricted to Admins and assigned ClientManagers.
 */

import { resolveLiveSessionUser, checkRateLimit, getTrustedClientIp } from "../../../services/authService.js";
import { assertSetupClientSheetBinding, canAccessPma, isReadOnlySession } from "../../../services/userPermissions.js";
import { getSheetsClient } from "../../../services/sheetsClient.js";
import { isSupabaseControlPlaneActive } from "../../../services/supabaseClient.js";
import { getClientSetupConfig, saveClientSetupConfig } from "../../../services/setupService.js";
import { installSheetIdBoundary } from "../../../services/sheetTokenService.js";
import { assertTrustedOrigin } from "../../../utils/helpers.js";

export default async function handler(req, res) {
  const sessionUser = await resolveLiveSessionUser(req, res);
  if (!sessionUser) {
    return res.status(401).json({ success: false, error: "Active session required." });
  }
  installSheetIdBoundary(req, res, sessionUser);

  if (!canAccessPma(sessionUser)) {
    return res.status(403).json({ success: false, error: "Access denied: PMA configuration requires staff privileges." });
  }

  const rl = await checkRateLimit("setup-config", sessionUser.email || getTrustedClientIp(req), 120, 60);
  if (!rl.allowed) {
    return res.status(429).json({ success: false, error: "Too many requests. Please slow down." });
  }

  if (req.method === "GET") {
    const reqClientId = String(req.query.clientId || "").trim();
    let { clientName = "", masterSheetId = "" } = req.query;
    if (!reqClientId && !clientName) {
      return res.status(400).json({ success: false, error: "Missing required clientId or clientName parameter." });
    }

    let resolvedClientId = reqClientId;
    try {
      const sheets = (await isSupabaseControlPlaneActive()) ? null : await getSheetsClient();
      const bindAuth = await assertSetupClientSheetBinding(sessionUser, {
        clientId: reqClientId,
        clientName,
        masterSheetId: masterSheetId || "",
        sheets,
      });
      if (!bindAuth.authorized) {
        return res.status(bindAuth.status || 403).json({ success: false, error: bindAuth.error || "Access denied to this client." });
      }
      resolvedClientId = bindAuth.clientId || resolvedClientId;
      clientName = bindAuth.clientName || clientName;
      masterSheetId = masterSheetId || bindAuth.masterSheetId || "";
    } catch (_) {
      return res.status(403).json({ success: false, error: "Access denied to this client." });
    }

    try {
      const rawConfig = await getClientSetupConfig({ clientName, masterSheetId });
      let config = rawConfig && typeof rawConfig === "object"
        ? { ...rawConfig, clientId: resolvedClientId || rawConfig.clientId || "" }
        : rawConfig;
      if (!sessionUser.isAdmin && config && typeof config === "object") {
        delete config.masterSheetId;
        delete config.clientSheetId;
        if (config.integrations?.xero) {
          config.integrations = { ...config.integrations, xero: { ...config.integrations.xero } };
          delete config.integrations.xero.availableTenants;
          delete config.integrations.xero.suggestedTenant;
          if (config.integrations.xero.metadata) {
            config.integrations.xero.metadata = { ...config.integrations.xero.metadata };
            delete config.integrations.xero.metadata.availableTenants;
            delete config.integrations.xero.metadata.suggestedTenant;
          }
        }
        if (config.accountingStatus) {
          config.accountingStatus = { ...config.accountingStatus };
          delete config.accountingStatus.availableTenants;
          delete config.accountingStatus.suggestedTenant;
          if (config.accountingStatus.metadata) {
            config.accountingStatus.metadata = { ...config.accountingStatus.metadata };
            delete config.accountingStatus.metadata.availableTenants;
            delete config.accountingStatus.metadata.suggestedTenant;
          }
        }
      }
      return res.status(200).json({ success: true, config });
    } catch (err) {
      console.error("GET /api/setup/config error:", err);
      return res.status(500).json({ success: false, error: sessionUser.isAdmin ? err.message : "Request failed." });
    }
  }

  if (req.method === "POST") {
    if (!assertTrustedOrigin(req, res)) return;
    if (isReadOnlySession(sessionUser)) {
      return res.status(403).json({ success: false, error: "Read-only session cannot modify setup configuration." });
    }
    let {
      clientId: reqClientId = "",
      clientName = "",
      masterSheetId = "",
      setupMode,
      pulseLive,
      requestConnections,
      accountingTool,
      crmTool,
      crmDrives
    } = req.body || {};

    if (!String(reqClientId || "").trim() && !clientName) {
      return res.status(400).json({ success: false, error: "Missing required clientId or clientName parameter." });
    }

    let resolvedPostClientId = String(reqClientId || "").trim();
    try {
      const sheets = (await isSupabaseControlPlaneActive()) ? null : await getSheetsClient();
      const bindAuth = await assertSetupClientSheetBinding(sessionUser, {
        clientId: reqClientId,
        clientName,
        masterSheetId: masterSheetId || "",
        sheets,
      });
      if (!bindAuth.authorized) {
        return res.status(bindAuth.status || 403).json({ success: false, error: bindAuth.error || "Access denied to modify this client." });
      }
      resolvedPostClientId = bindAuth.clientId || resolvedPostClientId;
      clientName = bindAuth.clientName || clientName;
      masterSheetId = masterSheetId || bindAuth.masterSheetId || "";
    } catch (_) {
      return res.status(403).json({ success: false, error: "Access denied to modify this client." });
    }

    try {
      const rawUpdatedConfig = await saveClientSetupConfig({
        clientName,
        masterSheetId,
        setupMode,
        pulseLive,
        requestConnections,
        accountingTool,
        crmTool,
        crmDrives,
        updatedBy: sessionUser.name || sessionUser.email
      });
      let updatedConfig = rawUpdatedConfig && typeof rawUpdatedConfig === "object"
        ? { ...rawUpdatedConfig, clientId: resolvedPostClientId || rawUpdatedConfig.clientId || "" }
        : rawUpdatedConfig;
      if (!sessionUser.isAdmin && updatedConfig && typeof updatedConfig === "object") {
        delete updatedConfig.masterSheetId;
        delete updatedConfig.clientSheetId;
        if (updatedConfig.integrations?.xero) {
          updatedConfig.integrations = { ...updatedConfig.integrations, xero: { ...updatedConfig.integrations.xero } };
          delete updatedConfig.integrations.xero.availableTenants;
          delete updatedConfig.integrations.xero.suggestedTenant;
          if (updatedConfig.integrations.xero.metadata) {
            updatedConfig.integrations.xero.metadata = { ...updatedConfig.integrations.xero.metadata };
            delete updatedConfig.integrations.xero.metadata.availableTenants;
            delete updatedConfig.integrations.xero.metadata.suggestedTenant;
          }
        }
        if (updatedConfig.accountingStatus) {
          updatedConfig.accountingStatus = { ...updatedConfig.accountingStatus };
          delete updatedConfig.accountingStatus.availableTenants;
          delete updatedConfig.accountingStatus.suggestedTenant;
          if (updatedConfig.accountingStatus.metadata) {
            updatedConfig.accountingStatus.metadata = { ...updatedConfig.accountingStatus.metadata };
            delete updatedConfig.accountingStatus.metadata.availableTenants;
            delete updatedConfig.accountingStatus.metadata.suggestedTenant;
          }
        }
      }

      return res.status(200).json({ success: true, config: updatedConfig });
    } catch (err) {
      console.error("POST /api/setup/config error:", err);
      return res.status(500).json({ success: false, error: sessionUser.isAdmin ? err.message : "Request failed." });
    }
  }

  return res.status(405).json({ success: false, error: "Method not allowed" });
}
