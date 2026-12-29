/**
 * ============================================================================
 * QUICKBOOKS OAUTH INITIATION ROUTE: /api/integrations/quickbooks/connect
 * ============================================================================
 * 
 * Initiates the OAuth 2.0 authorization code flow with PKCE for QuickBooks Online.
 * Generates cryptographic state and PKCE challenge, stores them in secure
 * HttpOnly cookies, and redirects the user to the Intuit consent screen.
 */

import crypto from "crypto";
import { buildQBAuthUrl } from "../../../../services/quickbooksService.js";
import { getSheetsClient, extractSheetIdFromUrl } from "../../../../services/sheetsClient.js";
import { DEFAULT_AC_SHEET_ID, matchesClientName, isUserAuthorizedForClient, isReadOnlySession, assertSetupClientSheetBinding, canAccessPma } from "../../../../services/userPermissions.js";
import { resolveLiveSessionUser, createSignedOAuthState, getTrustedClientIp, checkRateLimit, appendResponseCookies } from "../../../../services/authService.js";
import { sanitizeRedirectUrl, resolveCanonicalOAuthHost, assertTrustedOrigin, assertTrustedOAuthConnectNavigation, sanitizeSpreadsheetTerms } from "../../../../utils/helpers.js";
import { assertPortalClientIntegrationConnectAllowed } from "../../../../services/setupService.js";
import { resolveSupabaseSheetContext } from "../../../../services/masterEngineService.js";
import { isSupabaseControlPlaneActive } from "../../../../services/supabaseClient.js";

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

  const { clientId: rawClientId = "", clientKey, clientName, masterSheetId, clientSheetId, redirectBack } = req.method === "POST" ? req.body : req.query;
  const reqClientId = String(rawClientId || "").trim();

  if (!reqClientId && !clientKey && !masterSheetId && !clientName) {
    return res.status(400).json({ error: "Missing required clientId, clientKey, clientName, or masterSheetId parameter." });
  }

  if (clientKey && clientName && !matchesClientName(clientKey, clientName)) {
    return res.status(403).json({ error: "Access denied: Mismatched clientKey and clientName." });
  }

  const targetName = clientName || clientKey;
  if (!sessionUser.isAdmin) {
    if (targetName && !isUserAuthorizedForClient(sessionUser, targetName)) {
      return res.status(403).json({ error: "Access denied to this client." });
    }
    if (clientKey && !isUserAuthorizedForClient(sessionUser, clientKey)) {
      return res.status(403).json({ error: "Access denied to this client." });
    }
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

  const connectGate = await assertPortalClientIntegrationConnectAllowed(sessionUser, {
    clientName: resolvedClientName,
    masterSheetId: resolvedMasterSheetId,
    clientSheetId: resolvedClientSheetId,
    tool: "quickbooks",
  });
  if (!connectGate.allowed) {
    return res.status(connectGate.status || 403).json({ error: connectGate.error });
  }

  const sanitizedRedirectBack = sanitizeRedirectUrl(redirectBack, canAccessPma(sessionUser) ? "/pma" : "/pulse");

  try {

    if ((!resolvedMasterSheetId || !resolvedClientSheetId) && resolvedClientName) {
      try {
        const supaCtx = await resolveSupabaseSheetContext({ clientName: resolvedClientName }).catch(() => null);
        if (supaCtx) {
          if (!resolvedClientSheetId && supaCtx.clientSheetId) resolvedClientSheetId = supaCtx.clientSheetId;
          if (!resolvedMasterSheetId && supaCtx.masterSheetId) resolvedMasterSheetId = supaCtx.masterSheetId;
        }
      } catch (lookupErr) {
        console.warn("⚠️ QuickBooks Connect: Note resolving sheet IDs:", lookupErr.message);
      }
    }

    // Canonical Host Resolution
    const { host, proto } = resolveCanonicalOAuthHost(req);
    const redirectUri = `${proto}://${host}/api/integrations/quickbooks/callback`;

    // PKCE Generation (RFC 7636)
    const nonce = crypto.randomBytes(16).toString("hex");
    const codeVerifier = crypto.randomBytes(32).toString("base64url");
    const codeChallenge = crypto.createHash("sha256").update(codeVerifier).digest("base64url");

    // State payload carrying client identification and return path
    const statePayload = {
      nonce,
      ...(resolvedClientUuid ? { clientId: resolvedClientUuid } : {}),
      clientKey: clientKey || resolvedClientName,
      clientName: clientName || resolvedClientName,
      masterSheetId: resolvedMasterSheetId,
      clientSheetId: resolvedClientSheetId,
      redirectBack: sanitizedRedirectBack,
      tool: "quickbooks",
      initiatedBy: sessionUser.email
    };

    const stateToken = createSignedOAuthState(statePayload);

    // Secure HttpOnly state cookie
    const isProd = process.env.NODE_ENV === "production";
    const cookieOptions = `Path=/api/integrations/quickbooks; HttpOnly; SameSite=Lax; Max-Age=900${isProd ? "; Secure" : ""}`;

    appendResponseCookies(res, [
      `pulse_qb_nonce=${nonce}; ${cookieOptions}`,
      `pulse_qb_verifier=${codeVerifier}; ${cookieOptions}`
    ]);

    const authUrl = buildQBAuthUrl({
      redirectUri,
      state: stateToken,
      codeChallenge
    });

    return res.redirect(authUrl);
  } catch (err) {
    console.error("QuickBooks Connect initiation error:", err);
    return res.status(500).json({
      error: sessionUser?.isAdmin ? (err.message || "Failed to initiate QuickBooks connection.") : "Failed to initiate QuickBooks connection."
    });
  }
}
