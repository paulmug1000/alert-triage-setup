/**
 * ============================================================================
 * HUBSPOT CRM OAUTH CALLBACK ROUTE: /api/integrations/hubspot/callback
 * ============================================================================
 */

import { exchangeHubSpotCodeForTokens, getHubSpotAccountInfo } from "../../../../services/hubspotService.js";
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

  // 1. Verify HMAC-signed state early to extract redirectBack and client context (CRIT-02 & HIGH-06)
  const statePayload = state ? verifySignedOAuthState(String(state)) : null;

  let returnUrl = sanitizeRedirectUrl(statePayload?.redirectBack, "/pulse");
  if (returnUrl.startsWith("/pma") && !returnUrl.includes("nav=")) {
    const sep = returnUrl.includes("?") ? "&" : "?";
    returnUrl = `${returnUrl}${sep}nav=integrations`;
  }
  const clientKey = statePayload?.clientKey || statePayload?.clientName || "";
  const clientName = statePayload?.clientName || clientKey;
  const masterSheetId = statePayload?.masterSheetId;

  const cookies = parseCookies(req.headers.cookie);
  const savedNonce = cookies.pulse_hubspot_nonce;

  const isProd = process.env.NODE_ENV === "production";
  const clearCookieOptions = `Path=/api/integrations/hubspot; HttpOnly; SameSite=Lax; Max-Age=0${isProd ? "; Secure" : ""}`;
  res.setHeader("Set-Cookie", `pulse_hubspot_nonce=; ${clearCookieOptions}`);

  const isNonceValid = Boolean(
    savedNonce && statePayload?.nonce && safeCompareSecret(String(statePayload.nonce), String(savedNonce))
  );

  // 2. Handle user cancellation or denial gracefully
  if (error) {
    console.warn("⚠️ HubSpot OAuth cancelled or denied by user:", error, error_description);
    const sep = returnUrl.includes("?") ? "&" : "?";
    if (!isNonceValid) {
      return res.redirect(`${returnUrl}${sep}integration=hubspot&status=denied&error=oauth_cancelled`);
    }
    const clientParam = clientName && !returnUrl.includes("client=") ? `&client=${encodeURIComponent(clientName)}` : "";
    return res.redirect(`${returnUrl}${sep}integration=hubspot&status=denied&error=${encodeURIComponent(String(error_description || error).slice(0, 200))}${clientParam}`);
  }

  if (!code || !state) {
    return res.status(400).json({ error: "Missing authorization code or state parameter." });
  }

  if (!isNonceValid) {
    return res.status(403).json({ error: "State nonce verification failed (potential CSRF attempt)." });
  }

  const initiatorCheck = await verifyCallbackSessionInitiator(req, res, statePayload, { tool: "hubspot" });
  if (!initiatorCheck.ok) {
    return res.status(403).json({ error: initiatorCheck.error });
  }

  try {
    const { host, proto } = resolveCanonicalOAuthHost(req);
    const redirectUri = `${proto}://${host}/api/integrations/hubspot/callback`;

    // 1. Exchange code
    const tokens = await exchangeHubSpotCodeForTokens({
      code,
      redirectUri
    });

    const clientKey = statePayload.clientKey || statePayload.clientName;
    const clientName = statePayload.clientName || clientKey;
    let masterSheetId = statePayload.masterSheetId;
    if (!masterSheetId && clientName) {
      const supaCtx = await resolveSupabaseSheetContext({ clientName }).catch(() => null);
      if (supaCtx?.masterSheetId) masterSheetId = supaCtx.masterSheetId;
    }

    const existingGrant = await getIntegrationTokens({ clientKey, masterSheetId, tool: "hubspot", bypassL1: true }).catch(() => null);
    const mergedTokens = {
      ...tokens,
      refreshToken: tokens.refreshToken || existingGrant?.tokens?.refreshToken || "",
    };

    // 2. Fetch and strictly verify account metadata before persisting tokens
    const accountInfo = await getHubSpotAccountInfo(mergedTokens.accessToken);
    if (
      !accountInfo ||
      (!accountInfo.portalId && !accountInfo.hubId && !accountInfo.accountName && !accountInfo.userEmail)
    ) {
      throw new Error("HubSpot verification failed: unable to read authenticated portal profile.");
    }
    const portalName = accountInfo.accountName || (accountInfo.portalId ? `HubSpot Portal ${accountInfo.portalId}` : clientName);

    // 3. Preserve existing metadata & determine whether to open post-OAuth source picker
    const { metadata: mergedMetadata, openPicker } = await prepareCrmOAuthCallbackMetadata({
      clientKey,
      masterSheetId,
      tool: "hubspot",
      initiatorEmail: initiatorCheck?.user?.email || statePayload?.initiatedBy || statePayload?.initiatorEmail || "",
      newMetadata: {
        portalId: accountInfo?.portalId || "",
        hubId: accountInfo?.hubId || "",
        accountName: portalName,
        userEmail: accountInfo?.userEmail || "",
        accountType: accountInfo?.accountType || ""
      }
    });

    await saveIntegrationTokens({
      clientKey,
      clientName,
      masterSheetId,
      tool: "hubspot",
      tokens: mergedTokens,
      metadata: mergedMetadata
    });

    if (!openPicker) {
      notifyStaffOnClientConnection({
        clientName,
        tool: "hubspot",
        tenantName: portalName || "",
        masterSheetId
      }).catch(err => console.error("Notification email error:", err.message));
    }

    const separator = returnUrl.includes("?") ? "&" : "?";
    const clientParam = clientName && !returnUrl.includes("client=") ? `&client=${encodeURIComponent(clientName)}` : "";
    const clientIdParam = statePayload?.clientId && !returnUrl.includes("clientId=") ? `&clientId=${encodeURIComponent(statePayload.clientId)}` : "";
    const statusParams = openPicker ? "status=oauth_authorized&modal=picker" : "status=success";
    return res.redirect(`${returnUrl}${separator}integration=hubspot&${statusParams}&portal=${encodeURIComponent(portalName)}${clientParam}${clientIdParam}`);

  } catch (err) {
    console.error("HubSpot OAuth callback processing error:", err);
    await recordApi500Event({
      status: 500,
      method: req.method || "GET",
      route: req.url || "/api/integrations/hubspot/callback",
      action: "oauth_callback",
      error: err?.message || "OAuth callback failed",
      role: "OAuthCallback",
    }).catch(() => {});
    const separator = returnUrl.includes("?") ? "&" : "?";
    const clientParam = clientName && !returnUrl.includes("client=") ? `&client=${encodeURIComponent(clientName)}` : "";
    return res.redirect(`${returnUrl}${separator}integration=hubspot&status=error&message=${encodeURIComponent(initiatorCheck?.user?.isAdmin ? sanitizeSpreadsheetTerms(err.message || "Connection failed") : "Connection failed. Please try again.")}${clientParam}`);
  }
}
