/**
 * ============================================================================
 * NOTION OAUTH CALLBACK ROUTE: /api/integrations/notion/callback
 * ============================================================================
 */

import { exchangeNotionCodeForTokens, getNotionWorkspaceInfo } from "../../../../services/notionService.js";
import { getIntegrationTokens, saveIntegrationTokens } from "../../../../services/vaultService.js";
import { prepareCrmOAuthCallbackMetadata } from "../../../../services/crmSourcePickerService.js";
import { verifySignedOAuthState, safeCompareSecret, verifyCallbackSessionInitiator, getTrustedClientIp, checkRateLimit } from "../../../../services/authService.js";
import { notifyStaffOnClientConnection } from "../../../../services/connectionNotifier.js";
import { sanitizeRedirectUrl, resolveCanonicalOAuthHost, sanitizeSpreadsheetTerms } from "../../../../utils/helpers.js";
import { recordApi500Event } from "../../../../services/apiErrorTelemetryService.js";
import { resolveSupabaseSheetContext } from "../../../../services/masterEngineService.js";

function parseCookies(cookieHeader) {
  if (!cookieHeader) return {};
  return cookieHeader.split(";").reduce((acc, pair) => {
    const idx = pair.indexOf("=");
    if (idx === -1) return acc;
    const k = pair.slice(0, idx).trim();
    const v = pair.slice(idx + 1).trim();
    if (k && v) {
      try { acc[k] = decodeURIComponent(v); } catch { acc[k] = v; }
    }
    return acc;
  }, {});
}

export default async function handler(req, res) {
  if (req.method !== "GET") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  const rl = await checkRateLimit("oauth-int-callback", getTrustedClientIp(req), 30, 60);
  if (!rl.allowed) {
    return res.status(429).json({ error: "Too many OAuth callback requests. Please retry shortly." });
  }

  const { code, state, error, error_description } = req.query;

  const statePayload = state ? verifySignedOAuthState(String(state)) : null;

  let returnUrl = sanitizeRedirectUrl(statePayload?.redirectBack, "/pulse");
  if (returnUrl.startsWith("/pma") && !returnUrl.includes("nav=")) {
    const sep = returnUrl.includes("?") ? "&" : "?";
    returnUrl = `${returnUrl}${sep}nav=integrations`;
  }
  const clientKey = statePayload?.clientKey || statePayload?.clientName || "";
  const clientName = statePayload?.clientName || clientKey;
  let masterSheetId = statePayload?.masterSheetId;

  const cookies = parseCookies(req.headers.cookie);
  const savedNonce = cookies.pulse_notion_nonce;

  const isProd = process.env.NODE_ENV === "production";
  const clearCookieOptions = `Path=/api/integrations/notion; HttpOnly; SameSite=Lax; Max-Age=0${isProd ? "; Secure" : ""}`;
  res.setHeader("Set-Cookie", `pulse_notion_nonce=; ${clearCookieOptions}`);

  const isNonceValid = Boolean(
    savedNonce && statePayload?.nonce && safeCompareSecret(String(statePayload.nonce), String(savedNonce))
  );

  if (error) {
    console.warn("Notion OAuth cancelled or denied by user:", error, error_description);
    const sep = returnUrl.includes("?") ? "&" : "?";
    if (!isNonceValid) {
      return res.redirect(`${returnUrl}${sep}integration=notion&status=denied&error=oauth_cancelled`);
    }
    const clientParam = clientName && !returnUrl.includes("client=") ? `&client=${encodeURIComponent(clientName)}` : "";
    return res.redirect(`${returnUrl}${sep}integration=notion&status=denied&error=${encodeURIComponent(String(error_description || error).slice(0, 200))}${clientParam}`);
  }

  if (!code || !state) {
    return res.status(400).json({ error: "Missing authorization code or state parameter." });
  }

  if (!isNonceValid) {
    return res.status(403).json({ error: "State nonce verification failed (potential CSRF attempt)." });
  }

  const initiatorCheck = await verifyCallbackSessionInitiator(req, res, statePayload, { tool: "notion" });
  if (!initiatorCheck.ok) {
    return res.status(403).json({ error: initiatorCheck.error });
  }

  try {
    const { host, proto } = resolveCanonicalOAuthHost(req);
    const redirectUri = `${proto}://${host}/api/integrations/notion/callback`;

    const tokens = await exchangeNotionCodeForTokens({
      code,
      redirectUri,
    });

    if (!masterSheetId && clientName) {
      const supaCtx = await resolveSupabaseSheetContext({ clientName }).catch(() => null);
      if (supaCtx?.masterSheetId) masterSheetId = supaCtx.masterSheetId;
    }

    const existingGrant = await getIntegrationTokens({ clientKey, masterSheetId, tool: "notion", bypassL1: true }).catch(() => null);
    const mergedTokens = {
      ...tokens,
      refreshToken: tokens.refreshToken || existingGrant?.tokens?.refreshToken || "",
    };

    const workspaceInfo = await getNotionWorkspaceInfo(mergedTokens.accessToken, mergedTokens);
    if (!workspaceInfo || (!workspaceInfo.workspaceId && !workspaceInfo.workspaceName && !workspaceInfo.botId)) {
      throw new Error("Notion verification failed: unable to read authenticated workspace profile.");
    }
    const workspaceName = workspaceInfo.workspaceName || clientName;

    const { metadata: mergedMetadata, openPicker } = await prepareCrmOAuthCallbackMetadata({
      clientKey,
      masterSheetId,
      tool: "notion",
      initiatorEmail: initiatorCheck?.user?.email || statePayload?.initiatedBy || statePayload?.initiatorEmail || "",
      newMetadata: {
        workspaceName,
        workspaceId: workspaceInfo.workspaceId || "",
        botId: workspaceInfo.botId || "",
        userName: workspaceInfo.userName || "",
        userEmail: workspaceInfo.userEmail || "",
      },
    });

    await saveIntegrationTokens({
      clientKey,
      clientName,
      masterSheetId,
      tool: "notion",
      tokens: mergedTokens,
      metadata: mergedMetadata,
    });

    if (!openPicker) {
      notifyStaffOnClientConnection({
        clientName,
        tool: "notion",
        tenantName: workspaceName || "",
        masterSheetId,
      }).catch((err) => console.error("Notification email error:", err.message));
    }

    const separator = returnUrl.includes("?") ? "&" : "?";
    const clientParam = clientName && !returnUrl.includes("client=") ? `&client=${encodeURIComponent(clientName)}` : "";
    const clientIdParam = statePayload?.clientId && !returnUrl.includes("clientId=") ? `&clientId=${encodeURIComponent(statePayload.clientId)}` : "";
    const statusParams = openPicker ? "status=oauth_authorized&modal=picker" : "status=success";
    return res.redirect(`${returnUrl}${separator}integration=notion&${statusParams}&workspace=${encodeURIComponent(workspaceName)}${clientParam}${clientIdParam}`);
  } catch (err) {
    console.error("Notion OAuth callback processing error:", err);
    await recordApi500Event({
      status: 500,
      method: req.method || "GET",
      route: req.url || "/api/integrations/notion/callback",
      action: "oauth_callback",
      error: err?.message || "OAuth callback failed",
      role: "OAuthCallback",
    }).catch(() => {});
    const separator = returnUrl.includes("?") ? "&" : "?";
    const clientParam = clientName && !returnUrl.includes("client=") ? `&client=${encodeURIComponent(clientName)}` : "";
    return res.redirect(`${returnUrl}${separator}integration=notion&status=error&message=${encodeURIComponent(initiatorCheck?.user?.isAdmin ? sanitizeSpreadsheetTerms(err.message || "Connection failed") : "Connection failed. Please try again.")}${clientParam}`);
  }
}
