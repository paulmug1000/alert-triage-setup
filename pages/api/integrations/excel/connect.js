/**
 * ============================================================================
 * MICROSOFT EXCEL CRM OAUTH INITIATION ROUTE: /api/integrations/excel/connect
 * ============================================================================
 */

import crypto from "crypto";
import { buildExcelAuthUrl, discoverSharePointTenantId } from "../../../../services/excelIntegrationService.js";
import { getIntegrationTokens } from "../../../../services/vaultService.js";
import { resolveLiveSessionUser, createSignedOAuthState, getTrustedClientIp, checkRateLimit, appendResponseCookies } from "../../../../services/authService.js";
import { getSheetsClient } from "../../../../services/sheetsClient.js";
import { isUserAuthorizedForClient, isReadOnlySession, assertSetupClientSheetBinding, matchesClientName, canAccessPma } from "../../../../services/userPermissions.js";
import { sanitizeRedirectUrl, resolveCanonicalOAuthHost, assertTrustedOrigin, assertTrustedOAuthConnectNavigation, sanitizeSpreadsheetTerms } from "../../../../utils/helpers.js";
import { assertPortalClientIntegrationConnectAllowed } from "../../../../services/setupService.js";
import { resolveSupabaseSheetContext, isVirtualSupabaseSheetId } from "../../../../services/masterEngineService.js";

export default async function handler(req, res) {
  if (req.method !== "GET" && req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }
  if (req.method === "POST" && !assertTrustedOrigin(req, res)) return;
  if (req.method === "GET" && !assertTrustedOAuthConnectNavigation(req, res)) return;

  const sessionUser = await resolveLiveSessionUser(req, res);
  if (!sessionUser) {
    return res.status(401).json({ error: "Active session required." });
  }

  const rl = await checkRateLimit("oauth-int-connect", sessionUser.email || getTrustedClientIp(req), 30, 60);
  if (!rl.allowed) {
    return res.status(429).json({ error: "Too many connection requests. Please retry shortly." });
  }

  if (isReadOnlySession(sessionUser)) {
    return res.status(403).json({ error: "Read-only session cannot initiate OAuth connections." });
  }
  if (sessionUser.role === "Senior (Restricted)" || sessionUser.isSenior) {
    return res.status(403).json({ error: "Forbidden: Senior (Restricted) users cannot connect integrations." });
  }

  const { clientId: rawClientId = "", pulseClientId: rawPulseClientId = "", clientKey, clientName, masterSheetId, clientSheetId, redirectBack } = req.method === "POST" ? req.body : req.query;
  const reqClientId = String(rawPulseClientId || rawClientId || "").trim();

  if (!reqClientId && !clientKey && !masterSheetId && !clientName) {
    return res.status(400).json({ error: "Missing required clientId, clientKey, clientName, or masterSheetId parameter." });
  }

  if (clientKey && clientName && !matchesClientName(clientKey, clientName)) {
    return res.status(403).json({ error: "Access denied: Mismatched clientKey and clientName." });
  }

  const targetName = clientName || clientKey;
  if (!sessionUser.isAdmin && targetName && !isUserAuthorizedForClient(sessionUser, targetName)) {
    return res.status(403).json({ error: "Access denied to this client." });
  }
  let resolvedClientName = targetName || "";
  let resolvedClientUuid = "";
  let resolvedMasterSheetId = masterSheetId || "";
  let resolvedClientSheetId = clientSheetId || "";
  if (reqClientId || masterSheetId || clientSheetId) {
    const sheets = await getSheetsClient();
    const bindAuth = await assertSetupClientSheetBinding(sessionUser, {
      clientId: reqClientId,
      clientName: resolvedClientName,
      masterSheetId: masterSheetId || "",
      clientSheetId: clientSheetId || "",
      sheets,
    });
    if (!bindAuth.authorized) {
      return res.status(bindAuth.status || 403).json({ error: "Access denied to this client." });
    }
    resolvedClientName = bindAuth.clientName || resolvedClientName;
    resolvedClientUuid = bindAuth.clientId || reqClientId || "";
    resolvedMasterSheetId = resolvedMasterSheetId || bindAuth.masterSheetId || "";
    resolvedClientSheetId = resolvedClientSheetId || bindAuth.clientSheetId || "";
  }
  if ((!resolvedMasterSheetId || isVirtualSupabaseSheetId(resolvedMasterSheetId)) && (resolvedClientName || reqClientId)) {
    const sbCtx = await resolveSupabaseSheetContext({
      clientName: resolvedClientName,
      clientId: reqClientId || "",
      spreadsheetId: resolvedMasterSheetId || resolvedClientSheetId || "",
    }).catch(() => null);
    if (sbCtx) {
      resolvedClientName = resolvedClientName || sbCtx.clientName || "";
      resolvedClientUuid = resolvedClientUuid || sbCtx.clientId || "";
      if (sbCtx.masterSheetId) resolvedMasterSheetId = sbCtx.masterSheetId;
      if (!resolvedClientSheetId && sbCtx.clientSheetId) resolvedClientSheetId = sbCtx.clientSheetId;
    }
  }

  const connectGate = await assertPortalClientIntegrationConnectAllowed(sessionUser, {
    clientName: resolvedClientName,
    masterSheetId: resolvedMasterSheetId,
    clientSheetId: resolvedClientSheetId,
    tool: "excel",
  });
  if (!connectGate.allowed) {
    return res.status(connectGate.status || 403).json({ error: connectGate.error });
  }

  const sanitizedRedirectBack = sanitizeRedirectUrl(redirectBack, canAccessPma(sessionUser) ? "/pma" : "/pulse");

  try {
    const { host, proto } = resolveCanonicalOAuthHost(req);
    const redirectUri = `${proto}://${host}/api/integrations/excel/callback`;

    const nonce = crypto.randomBytes(16).toString("hex");
    const pendingUrl = (req.query?.url || req.body?.url || "").trim();
    let azureTenantId = pendingUrl ? await discoverSharePointTenantId(pendingUrl) : "";
    if (!azureTenantId && !pendingUrl && (clientKey || resolvedClientName || resolvedMasterSheetId)) {
      const existingGrant = await getIntegrationTokens({
        clientKey: clientKey || resolvedClientName,
        masterSheetId: resolvedMasterSheetId,
        tool: "excel"
      }).catch(() => null);
      azureTenantId =
        existingGrant?.metadata?.azureTenantId ||
        (existingGrant?.metadata?.url ? await discoverSharePointTenantId(existingGrant.metadata.url) : "");
    }

    const statePayload = {
      nonce,
      ...(resolvedClientUuid ? { clientId: resolvedClientUuid } : {}),
      clientKey: clientKey || resolvedClientName,
      clientName: clientName || resolvedClientName,
      masterSheetId: resolvedMasterSheetId,
      clientSheetId: resolvedClientSheetId,
      redirectBack: sanitizedRedirectBack,
      url: pendingUrl,
      azureTenantId,
      tool: "excel",
      initiatedBy: sessionUser.email
    };

    const stateToken = createSignedOAuthState(statePayload);

    const isProd = process.env.NODE_ENV === "production";
    const cookieOptions = `Path=/api/integrations/excel; HttpOnly; SameSite=Lax; Max-Age=900${isProd ? "; Secure" : ""}`;

    appendResponseCookies(res, `pulse_excel_nonce=${nonce}; ${cookieOptions}`);

    const authUrl = buildExcelAuthUrl({
      redirectUri,
      state: stateToken,
      tenantId: azureTenantId || "common"
    });

    return res.redirect(authUrl);
  } catch (err) {
    console.error("Excel Connect initiation error:", err);
    return res.status(500).json({
      error: sessionUser?.isAdmin ? (err.message || "Failed to initiate Excel connection.") : "Failed to initiate Excel connection."
    });
  }
}
