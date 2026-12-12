/**
 * ============================================================================
 * XERO OAUTH INITIATION ROUTE: /api/integrations/xero/connect
 * ============================================================================
 * 
 * Initiates the OAuth 2.0 authorization code flow with PKCE for Xero.
 * Generates cryptographic state and PKCE challenge, stores them in secure
 * HttpOnly cookies, and redirects the user to the Xero consent screen.
 */

import crypto from "crypto";
import { buildXeroAuthUrl } from "../../../../services/xeroService.js";
import { getSheetsClient, extractSheetIdFromUrl } from "../../../../services/sheetsClient.js";
import { DEFAULT_AC_SHEET_ID, matchesClientName, isUserAuthorizedForClient, isReadOnlySession, assertSetupClientSheetBinding } from "../../../../services/userPermissions.js";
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

  const { clientId: rawClientId = "", clientKey, clientName, masterSheetId, clientSheetId, redirectBack, mode } = req.method === "POST" ? req.body : req.query;
  const reqClientId = String(rawClientId || "").trim();

  if (!reqClientId && !clientKey && !masterSheetId && !clientName) {
    return res.status(400).json({ error: "Missing required clientId, clientKey, clientName, or masterSheetId parameter." });
  }

  const isAdvisorKey = ["advisor", "advisor account", "central advisor", "central advisor account"].includes(String(clientKey || "").trim().toLowerCase());
  const isAdvisorName = ["advisor", "advisor account", "central advisor", "central advisor account"].includes(String(clientName || "").trim().toLowerCase());
  const isAdvisorTarget = isAdvisorKey || isAdvisorName || (mode === "advisor" && (!clientKey || isAdvisorKey));

  if (clientKey && clientName) {
    const isAdvisorMatch = isAdvisorKey && isAdvisorName;
    if (!isAdvisorMatch && !matchesClientName(clientKey, clientName)) {
      return res.status(403).json({ error: "Access denied: Mismatched clientKey and clientName." });
    }
  }

  const targetName = isAdvisorTarget ? "advisor" : (clientName || clientKey);

  if (!sessionUser.isAdmin) {
    if (isAdvisorTarget) {
      return res.status(403).json({ error: "Only administrators can connect or modify the central Xero advisor grant." });
    }
    if (targetName && !isUserAuthorizedForClient(sessionUser, targetName)) {
      return res.status(403).json({ error: "Access denied to this client." });
    }
    if (clientKey && !isUserAuthorizedForClient(sessionUser, clientKey)) {
      return res.status(403).json({ error: "Access denied to this client." });
    }
  }
  if (isAdvisorTarget && (masterSheetId || clientSheetId || reqClientId)) {
    return res.status(400).json({ error: "Central Xero advisor grant connection must not specify a client workspace ID." });
  }
  let resolvedClientName = isAdvisorTarget ? "advisor" : (targetName || "");
  let resolvedClientUuid = "";
  let preResolvedMasterId = masterSheetId || "";
  let preResolvedClientSheetId = clientSheetId || "";
  if (!isAdvisorTarget && (reqClientId || masterSheetId || clientSheetId)) {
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
    preResolvedMasterId = preResolvedMasterId || bindAuth.masterSheetId || "";
    preResolvedClientSheetId = preResolvedClientSheetId || bindAuth.clientSheetId || "";
  }

  // Determine connection mode:
  // - "advisor": powers Central Advisor Shared Grant (accumulates orgs)
  // - "dedicated": isolated per-client dedicated grant (e.g. client self-service in setup)
  const isExplicitAdvisor = mode === "advisor" || clientKey === "advisor" || isAdvisorTarget;
  const isClientPortal = !mode && (redirectBack?.startsWith("/pulse") || redirectBack?.startsWith("/portal"));
  const effectiveMode = isExplicitAdvisor ? "advisor" : (isClientPortal ? "dedicated" : (mode || "advisor"));
  if ((effectiveMode === "advisor" || isAdvisorTarget) && !sessionUser.isAdmin) {
    return res.status(403).json({ error: "Only administrators can connect or modify the central Xero advisor grant." });
  }
  if (!isAdvisorTarget) {
    const connectGate = await assertPortalClientIntegrationConnectAllowed(sessionUser, {
      clientName: resolvedClientName,
      masterSheetId: preResolvedMasterId,
      clientSheetId: preResolvedClientSheetId,
      tool: "xero",
    });
    if (!connectGate.allowed) {
      return res.status(connectGate.status || 403).json({ error: connectGate.error });
    }
  }
  const sanitizedRedirectBack = sanitizeRedirectUrl(redirectBack, isClientPortal ? "/pulse" : "/pma");

  try {
    let resolvedMasterSheetId = preResolvedMasterId || "";
    let resolvedClientSheetId = preResolvedClientSheetId || "";

    if ((!resolvedMasterSheetId || !resolvedClientSheetId) && resolvedClientName && !isAdvisorTarget) {
      try {
        const supaCtx = await resolveSupabaseSheetContext({ clientName: resolvedClientName }).catch(() => null);
        if (supaCtx) {
          if (!resolvedClientSheetId && supaCtx.clientSheetId) resolvedClientSheetId = supaCtx.clientSheetId;
          if (!resolvedMasterSheetId && supaCtx.masterSheetId) resolvedMasterSheetId = supaCtx.masterSheetId;
        }
      } catch (lookupErr) {
        console.warn("⚠️ Xero Connect: Note resolving sheet IDs:", lookupErr.message);
      }
    }

    // Canonical Host Resolution
    const { host, proto } = resolveCanonicalOAuthHost(req);
    const redirectUri = `${proto}://${host}/api/integrations/xero/callback`;

    // PKCE Generation (RFC 7636)
    const nonce = crypto.randomBytes(16).toString("hex");
    const codeVerifier = crypto.randomBytes(32).toString("base64url");
    const codeChallenge = crypto.createHash("sha256").update(codeVerifier).digest("base64url");

    // State payload carrying client identification and return path
    const statePayload = {
      nonce,
      ...(resolvedClientUuid ? { clientId: resolvedClientUuid } : {}),
      clientKey: isAdvisorTarget ? "advisor" : (clientKey || resolvedClientName),
      clientName: isAdvisorTarget ? "Advisor Account" : (clientName || resolvedClientName),
      masterSheetId: resolvedMasterSheetId,
      clientSheetId: resolvedClientSheetId,
      redirectBack: sanitizedRedirectBack,
      mode: effectiveMode,
      tool: "xero",
      initiatedBy: sessionUser.email
    };

    const stateToken = createSignedOAuthState(statePayload);

    // Secure HttpOnly state cookie
    const isProd = process.env.NODE_ENV === "production";
    const cookieOptions = `Path=/api/integrations/xero; HttpOnly; SameSite=Lax; Max-Age=900${isProd ? "; Secure" : ""}`;

    appendResponseCookies(res, [
      `pulse_xero_nonce=${nonce}; ${cookieOptions}`,
      `pulse_xero_verifier=${codeVerifier}; ${cookieOptions}`
    ]);

    const authUrl = buildXeroAuthUrl({
      redirectUri,
      state: stateToken,
      codeChallenge
    });

    return res.redirect(authUrl);
  } catch (err) {
    console.error("Xero Connect initiation error:", err);
    return res.status(500).json({
      error: sessionUser?.isAdmin ? (err.message || "Failed to initiate Xero connection.") : "Failed to initiate Xero connection."
    });
  }
}
