/**
 * ============================================================================
 * ZOHO CRM OAUTH CALLBACK ROUTE: /api/integrations/zoho/callback
 * ============================================================================
 */

import { exchangeZohoCodeForTokens, getZohoAccountInfo } from "../../../../services/zohoService.js";
import { saveIntegrationTokens } from "../../../../services/vaultService.js";
import { prepareCrmOAuthCallbackMetadata } from "../../../../services/crmSourcePickerService.js";
import { verifySignedOAuthState, safeCompareSecret, verifyCallbackSessionInitiator, getTrustedClientIp, checkRateLimit } from "../../../../services/authService.js";
import { notifyStaffOnClientConnection } from "../../../../services/connectionNotifier.js";
import { sanitizeRedirectUrl, resolveCanonicalOAuthHost, sanitizeSpreadsheetTerms } from "../../../../utils/helpers.js";
import { recordApi500Event } from "../../../../services/apiErrorTelemetryService.js";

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
  const accountsServerParam = String(req.query["accounts-server"] || "").trim();

  const statePayload = state ? verifySignedOAuthState(String(state)) : null;

  let returnUrl = sanitizeRedirectUrl(statePayload?.redirectBack, "/pulse");
  if (returnUrl.startsWith("/pma") && !returnUrl.includes("nav=")) {
    const sep = returnUrl.includes("?") ? "&" : "?";
    returnUrl = `${returnUrl}${sep}nav=integrations`;
  }
  const clientKey = statePayload?.clientKey || statePayload?.clientName || "";
  const clientName = statePayload?.clientName || clientKey;
  const masterSheetId = statePayload?.masterSheetId;

  if (error) {
    console.warn("Zoho CRM OAuth cancelled or denied by user:", error, error_description);
    const sep = returnUrl.includes("?") ? "&" : "?";
    const clientParam = clientName && !returnUrl.includes("client=") ? `&client=${encodeURIComponent(clientName)}` : "";
    return res.redirect(`${returnUrl}${sep}integration=zoho&status=denied&error=${encodeURIComponent(error_description || error)}${clientParam}`);
  }

  if (!code || !state) {
    return res.status(400).json({ error: "Missing authorization code or state parameter." });
  }

  const cookies = parseCookies(req.headers.cookie);
  const savedNonce = cookies.pulse_zoho_nonce;

  const isProd = process.env.NODE_ENV === "production";
  const clearCookieOptions = `Path=/api/integrations/zoho; HttpOnly; SameSite=Lax; Max-Age=0${isProd ? "; Secure" : ""}`;
  res.setHeader("Set-Cookie", `pulse_zoho_nonce=; ${clearCookieOptions}`);

  if (!savedNonce || !statePayload?.nonce || !safeCompareSecret(String(statePayload.nonce), String(savedNonce))) {
    return res.status(403).json({ error: "State nonce verification failed (potential CSRF attempt)." });
  }

  const initiatorCheck = await verifyCallbackSessionInitiator(req, res, statePayload, { tool: "zoho" });
  if (!initiatorCheck.ok) {
    return res.status(403).json({ error: initiatorCheck.error });
  }

  try {
    const { host, proto } = resolveCanonicalOAuthHost(req);
    const redirectUri = `${proto}://${host}/api/integrations/zoho/callback`;

    const tokens = await exchangeZohoCodeForTokens({
      code,
      redirectUri,
      accountsServer: accountsServerParam,
    });

    const accountInfo = await getZohoAccountInfo(tokens.accessToken, tokens.apiDomain);
    if (!accountInfo || (!accountInfo.organizationName && !accountInfo.organizationId && !accountInfo.userEmail)) {
      throw new Error("Zoho CRM verification failed: unable to read authenticated organisation profile.");
    }
    const organizationName = accountInfo.organizationName || clientName;

    const { metadata: mergedMetadata, openPicker } = await prepareCrmOAuthCallbackMetadata({
      clientKey,
      masterSheetId,
      tool: "zoho",
      initiatorEmail: initiatorCheck?.user?.email || statePayload?.initiatorEmail || "",
      newMetadata: {
        organizationName,
        organizationId: accountInfo.organizationId || "",
        userName: accountInfo.userName || "",
        userEmail: accountInfo.userEmail || "",
        apiDomain: tokens.apiDomain || "",
        accountsServer: tokens.accountsServer || "",
      },
    });

    await saveIntegrationTokens({
      clientKey,
      clientName,
      masterSheetId,
      tool: "zoho",
      tokens,
      metadata: mergedMetadata,
    });

    if (!openPicker) {
      notifyStaffOnClientConnection({
        clientName,
        tool: "zoho",
        tenantName: organizationName || "",
        masterSheetId,
      }).catch((err) => console.error("Notification email error:", err.message));
    }

    const separator = returnUrl.includes("?") ? "&" : "?";
    const clientParam = clientName && !returnUrl.includes("client=") ? `&client=${encodeURIComponent(clientName)}` : "";
    const statusParams = openPicker ? "status=oauth_authorized&modal=picker" : "status=success";
    return res.redirect(`${returnUrl}${separator}integration=zoho&${statusParams}&org=${encodeURIComponent(organizationName)}${clientParam}`);
  } catch (err) {
    console.error("Zoho CRM OAuth callback processing error:", err);
    await recordApi500Event({
      status: 500,
      method: req.method || "GET",
      route: req.url || "/api/integrations/zoho/callback",
      action: "oauth_callback",
      error: err?.message || "OAuth callback failed",
      role: "OAuthCallback",
    }).catch(() => {});
    const separator = returnUrl.includes("?") ? "&" : "?";
    const clientParam = clientName && !returnUrl.includes("client=") ? `&client=${encodeURIComponent(clientName)}` : "";
    return res.redirect(`${returnUrl}${separator}integration=zoho&status=error&message=${encodeURIComponent(initiatorCheck?.user?.isAdmin ? sanitizeSpreadsheetTerms(err.message || "Connection failed") : "Connection failed. Please try again.")}${clientParam}`);
  }
}
