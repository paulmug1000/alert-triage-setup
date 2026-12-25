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

function redactSetupConfigForNonAdmin_(config, isAdmin) {
  if (isAdmin || !config || typeof config !== "object") return config;
  const copy = { ...config };
  delete copy.masterSheetId;
  delete copy.clientSheetId;
  delete copy.lastError;
  if (copy.integrations && typeof copy.integrations === "object") {
    const nextInts = { ...copy.integrations };
    for (const [k, v] of Object.entries(nextInts)) {
      if (!v || typeof v !== "object") continue;
      const { availableTenants: _at, suggestedTenant: _st, lastError: _le, metadata: iMeta, ...iRest } = v;
      const nextMeta = iMeta && typeof iMeta === "object"
        ? (({ availableTenants: _mat, suggestedTenant: _mst, azureTenantId: _azT, azureClientId: _azC, lastError: _mle, ...mRest }) => mRest)(iMeta)
        : iMeta;
      nextInts[k] = { ...iRest, ...(nextMeta !== undefined ? { metadata: nextMeta } : {}) };
    }
    copy.integrations = nextInts;
  }
  if (copy.accountingStatus && typeof copy.accountingStatus === "object") {
    const { availableTenants: _aat, suggestedTenant: _ast, lastError: _ale, metadata: aMeta, ...aRest } = copy.accountingStatus;
    const nextMeta = aMeta && typeof aMeta === "object"
      ? (({ availableTenants: _maat, suggestedTenant: _mast, azureTenantId: _aazT, azureClientId: _aazC, lastError: _amle, ...mRest }) => mRest)(aMeta)
      : aMeta;
    copy.accountingStatus = { ...aRest, ...(nextMeta !== undefined ? { metadata: nextMeta } : {}) };
  }
  if (copy.crmStatus && typeof copy.crmStatus === "object") {
    const { availableTenants: _cat, suggestedTenant: _cst, lastError: _cle, metadata: cMeta, ...cRest } = copy.crmStatus;
    const nextMeta = cMeta && typeof cMeta === "object"
      ? (({ availableTenants: _mcat, suggestedTenant: _mcst, azureTenantId: _cazT, azureClientId: _cazC, lastError: _cmle, ...mRest }) => mRest)(cMeta)
      : cMeta;
    copy.crmStatus = { ...cRest, ...(nextMeta !== undefined ? { metadata: nextMeta } : {}) };
  }
  return copy;
}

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
      if (!sessionUser.isAdmin) {
        config = redactSetupConfigForNonAdmin_(config, false);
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
      if (!sessionUser.isAdmin) {
        updatedConfig = redactSetupConfigForNonAdmin_(updatedConfig, false);
      }

      return res.status(200).json({ success: true, config: updatedConfig });
    } catch (err) {
      console.error("POST /api/setup/config error:", err);
      return res.status(500).json({ success: false, error: sessionUser.isAdmin ? err.message : "Request failed." });
    }
  }

  return res.status(405).json({ success: false, error: "Method not allowed" });
}
