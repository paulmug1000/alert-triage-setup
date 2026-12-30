/**
 * ============================================================================
 * ATTIO CRM OAUTH CALLBACK ROUTE: /api/integrations/attio/callback
 * ============================================================================
 */

import { exchangeAttioCodeForTokens, getAttioWorkspaceInfo } from "../../../../services/attioService.js";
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
  const savedNonce = cookies.pulse_attio_nonce;

  const isProd = process.env.NODE_ENV === "production";
  const clearCookieOptions = `Path=/api/integrations/attio; HttpOnly; SameSite=Lax; Max-Age=0${isProd ? "; Secure" : ""}`;
  res.setHeader("Set-Cookie", `pulse_attio_nonce=; ${clearCookieOptions}`);

  const isNonceValid = Boolean(
    savedNonce && statePayload?.nonce && safeCompareSecret(String(statePayload.nonce), String(savedNonce))
  );

  if (error) {
    console.warn("Attio OAuth cancelled or denied by user:", error, error_description);
    const sep = returnUrl.includes("?") ? "&" : "?";
    if (!isNonceValid) {
      return res.redirect(`${returnUrl}${sep}integration=attio&status=denied&error=oauth_cancelled`);
    }
    const clientParam = clientName && !returnUrl.includes("client=") ? `&client=${encodeURIComponent(clientName)}` : "";
    return res.redirect(`${returnUrl}${sep}integration=attio&status=denied&error=${encodeURIComponent(String(error_description || error).slice(0, 200))}${clientParam}`);
  }

  if (!code || !state) {
    return res.status(400).json({ error: "Missing authorization code or state parameter." });
  }

  if (!isNonceValid) {
    return res.status(403).json({ error: "State nonce verification failed (potential CSRF attempt)." });
  }

  const initiatorCheck = await verifyCallbackSessionInitiator(req, res, statePayload, { tool: "attio" });
  if (!initiatorCheck.ok) {
    return res.status(403).json({ error: initiatorCheck.error });
  }

  try {
    const { host, proto } = resolveCanonicalOAuthHost(req);
    const redirectUri = `${proto}://${host}/api/integrations/attio/callback`;

    const tokens = await exchangeAttioCodeForTokens({
      code,
      redirectUri,
    });

    if (!masterSheetId && clientName) {
      const supaCtx = await resolveSupabaseSheetContext({ clientName }).catch(() => null);
      if (supaCtx?.masterSheetId) masterSheetId = supaCtx.masterSheetId;
    }

    const existingGrant = await getIntegrationTokens({ clientKey, masterSheetId, tool: "attio", bypassL1: true }).catch(() => null);
    const mergedTokens = {
      ...tokens,
      refreshToken: tokens.refreshToken || existingGrant?.tokens?.refreshToken || "",
    };

    const workspaceInfo = await getAttioWorkspaceInfo(mergedTokens.accessToken);
    if (!workspaceInfo || (!workspaceInfo.workspaceId && !workspaceInfo.workspaceName)) {
      throw new Error("Attio verification failed: unable to read authenticated workspace profile.");
    }
    const workspaceName = workspaceInfo.workspaceName || workspaceInfo.workspaceSlug || clientName;

    const { metadata: mergedMetadata, openPicker } = await prepareCrmOAuthCallbackMetadata({
      clientKey,
      masterSheetId,
      tool: "attio",
      initiatorEmail: initiatorCheck?.user?.email || statePayload?.initiatedBy || statePayload?.initiatorEmail || "",
      newMetadata: {
        workspaceName,
        workspaceId: workspaceInfo.workspaceId || "",
        workspaceSlug: workspaceInfo.workspaceSlug || "",
      },
    });

    await saveIntegrationTokens({
      clientKey,
      clientName,
      masterSheetId,
      tool: "attio",
      tokens: mergedTokens,
      metadata: mergedMetadata,
    });

    if (!openPicker) {
      notifyStaffOnClientConnection({
        clientName,
        tool: "attio",
        tenantName: workspaceName || "",
        masterSheetId,
      }).catch((err) => console.error("Notification email error:", err.message));
    }

    const separator = returnUrl.includes("?") ? "&" : "?";
    const clientParam = clientName && !returnUrl.includes("client=") ? `&client=${encodeURIComponent(clientName)}` : "";
    const clientIdParam = statePayload?.clientId && !returnUrl.includes("clientId=") ? `&clientId=${encodeURIComponent(statePayload.clientId)}` : "";
    const statusParams = openPicker ? "status=oauth_authorized&modal=picker" : "status=success";
    return res.redirect(`${returnUrl}${separator}integration=attio&${statusParams}&workspace=${encodeURIComponent(workspaceName)}${clientParam}${clientIdParam}`);
  } catch (err) {
    console.error("Attio OAuth callback processing error:", err);
    await recordApi500Event({
      status: 500,
      method: req.method || "GET",
      route: req.url || "/api/integrations/attio/callback",
      action: "oauth_callback",
      error: err?.message || "OAuth callback failed",
      role: "OAuthCallback",
    }).catch(() => {});
    const separator = returnUrl.includes("?") ? "&" : "?";
    const clientParam = clientName && !returnUrl.includes("client=") ? `&client=${encodeURIComponent(clientName)}` : "";
    return res.redirect(`${returnUrl}${separator}integration=attio&status=error&message=${encodeURIComponent(initiatorCheck?.user?.isAdmin ? sanitizeSpreadsheetTerms(err.message || "Connection failed") : "Connection failed. Please try again.")}${clientParam}`);
  }
}
