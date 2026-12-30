/**
 * ============================================================================
 * GOOGLE SHEET CRM OAUTH CALLBACK ROUTE: /api/integrations/google-sheet/callback
 * ============================================================================
 */

import {
  exchangeGoogleSheetCodeForTokens
} from "../../../../services/googleSheetService.js";
import { saveIntegrationTokens, getIntegrationTokens } from "../../../../services/vaultService.js";
import { verifySignedOAuthState, safeCompareSecret, verifyCallbackSessionInitiator, getTrustedClientIp, checkRateLimit, appendResponseCookies } from "../../../../services/authService.js";
import { sanitizeRedirectUrl, resolveCanonicalOAuthHost, sanitizeSpreadsheetTerms } from "../../../../utils/helpers.js";
import { recordApi500Event } from "../../../../services/apiErrorTelemetryService.js";
import { resolveSupabaseSheetContext } from "../../../../services/masterEngineService.js";

const COOKIE_PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function parseCookies(cookieHeader) {
  const out = Object.create(null);
  if (!cookieHeader) return out;
  for (const pair of cookieHeader.split(";")) {
    const idx = pair.indexOf("=");
    if (idx === -1) continue;
    const k = pair.slice(0, idx).trim();
    const v = pair.slice(idx + 1).trim();
    if (!k || !v || COOKIE_PROTO_KEYS.has(k)) continue;
    try { out[k] = decodeURIComponent(v); } catch { out[k] = v; }
  }
  return out;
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

  // 1. Verify HMAC-signed state early to extract redirectBack, client, and pending URL context (CRIT-02 & HIGH-06)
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
  const savedNonce = cookies.pulse_gsheet_nonce;

  const isProd = process.env.NODE_ENV === "production";
  const secureFlag = isProd ? "; Secure" : "";
  appendResponseCookies(res, [
    `pulse_gsheet_nonce=; Path=/api/integrations; HttpOnly; SameSite=Lax; Max-Age=0${secureFlag}`,
    `pulse_gsheet_nonce=; Path=/api/integrations/google-sheet; HttpOnly; SameSite=Lax; Max-Age=0${secureFlag}`,
  ]);

  const isNonceValid = Boolean(
    savedNonce && statePayload?.nonce && safeCompareSecret(String(statePayload.nonce), String(savedNonce))
  );

  // 2. Handle user cancellation or denial gracefully
  if (error) {
    console.warn("⚠️ Google Sheet OAuth cancelled or denied by user:", error, error_description);
    const sep = returnUrl.includes("?") ? "&" : "?";
    if (!isNonceValid) {
      return res.redirect(`${returnUrl}${sep}integration=googlesheet&status=denied&error=oauth_cancelled`);
    }
    const clientParam = clientName && !returnUrl.includes("client=") ? `&client=${encodeURIComponent(clientName)}` : "";
    return res.redirect(`${returnUrl}${sep}integration=googlesheet&status=denied&error=${encodeURIComponent(String(error_description || error).slice(0, 200))}${clientParam}`);
  }

  if (!code || !state) {
    return res.status(400).json({ error: "Missing authorization code or state parameter." });
  }

  if (!isNonceValid) {
    return res.status(403).json({ error: "State nonce verification failed (potential CSRF attempt)." });
  }

  const initiatorCheck = await verifyCallbackSessionInitiator(req, res, statePayload, { tool: "googlesheet" });
  if (!initiatorCheck.ok) {
    return res.status(403).json({ error: initiatorCheck.error });
  }

  try {
    const { host, proto } = resolveCanonicalOAuthHost(req);
    const redirectUri = `${proto}://${host}/api/integrations/google-sheet/callback`;

    // 3. Exchange authorization code for tokens
    const tokens = await exchangeGoogleSheetCodeForTokens({
      code,
      redirectUri
    });

    // 4. Fetch user identity to store friendly connected account info (must succeed; fail closed on 3xx/401/403)
    let userEmail = "";
    const userRes = await fetch("https://www.googleapis.com/oauth2/v2/userinfo", {
      headers: { Authorization: `Bearer ${tokens.accessToken}` },
      redirect: "manual",
    });
    if ((userRes.status >= 300 && userRes.status < 400) || userRes.status === 401 || userRes.status === 403 || !userRes.ok) {
      console.warn(`⚠️ Google identity verification failed for ${clientName}: HTTP ${userRes.status}`);
      const separator = returnUrl.includes("?") ? "&" : "?";
      const clientParam = clientName && !returnUrl.includes("client=") ? `&client=${encodeURIComponent(clientName)}` : "";
      const errMsg = "Google authentication verification failed. Please sign in and grant access to continue.";
      return res.redirect(`${returnUrl}${separator}integration=googlesheet&status=error&error=verification_failed&message=${encodeURIComponent(errMsg)}${clientParam}`);
    }
    const uJson = await userRes.json().catch(() => ({}));
    userEmail = uJson.email || "";

    if (!masterSheetId && clientName) {
      const supaCtx = await resolveSupabaseSheetContext({ clientName }).catch(() => null);
      if (supaCtx?.masterSheetId) masterSheetId = supaCtx.masterSheetId;
    }

    // 5. Preserve any existing linked spreadsheet metadata if re-authorizing
    const existingGrant = await getIntegrationTokens({
      clientKey,
      masterSheetId,
      tool: "googlesheet"
    }).catch(() => null);

    // 6. Encrypt and store OAuth tokens in Central Vault (spreadsheet selection occurs via Google Picker in the browser)
    const resolvedMasterId = masterSheetId || existingGrant?.masterSheetId || "";
    const mergedTokens = {
      ...tokens,
      refreshToken: tokens.refreshToken || existingGrant?.tokens?.refreshToken || ""
    };
    await saveIntegrationTokens({
      clientKey,
      clientName,
      masterSheetId: resolvedMasterId,
      tool: "googlesheet",
      tokens: mergedTokens,
      metadata: {
        ...(existingGrant?.metadata || {}),
        userEmail,
        authorizedByPulseEmail: String(initiatorCheck.user?.email || statePayload?.initiatedBy || "").toLowerCase().trim(),
        accountName: userEmail ? `Google Account (${userEmail})` : "Google Account",
        tenantName: userEmail || "Google Account"
      }
    });

    const separator = returnUrl.includes("?") ? "&" : "?";
    const clientParam = clientName && !returnUrl.includes("client=") ? `&client=${encodeURIComponent(clientName)}` : "";
    const hasLinkedSheet = Boolean(existingGrant?.metadata?.spreadsheetId || existingGrant?.metadata?.url);

    if (statePayload?.reconnectOnly && hasLinkedSheet) {
      return res.redirect(`${returnUrl}${separator}integration=googlesheet&status=success&account=${encodeURIComponent(userEmail)}${clientParam}&tenant=${encodeURIComponent(userEmail)}`);
    }

    return res.redirect(`${returnUrl}${separator}integration=googlesheet&status=oauth_authorized&modal=picker&account=${encodeURIComponent(userEmail)}${clientParam}&tenant=${encodeURIComponent(userEmail)}`);

  } catch (err) {
    console.error("Google Sheet OAuth callback error:", err);
    await recordApi500Event({
      status: 500,
      method: req.method || "GET",
      route: req.url || "/api/integrations/google-sheet/callback",
      action: "oauth_callback",
      error: err?.message || "OAuth callback failed",
      role: "OAuthCallback",
    }).catch(() => {});
    const separator = returnUrl.includes("?") ? "&" : "?";
    const clientParam = clientName && !returnUrl.includes("client=") ? `&client=${encodeURIComponent(clientName)}` : "";
    return res.redirect(`${returnUrl}${separator}integration=googlesheet&status=error&message=${encodeURIComponent(initiatorCheck?.user?.isAdmin ? sanitizeSpreadsheetTerms(err.message || "Connection failed") : "Connection failed. Please try again.")}${clientParam}`);
  }
}
