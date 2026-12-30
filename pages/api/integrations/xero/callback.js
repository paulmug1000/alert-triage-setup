/**
 * ============================================================================
 * XERO OAUTH CALLBACK ROUTE: /api/integrations/xero/callback
 * ============================================================================
 * 
 * Receives the redirect from Xero with the authorization code and state token.
 * Validates PKCE and state nonces, exchanges the code for OAuth tokens,
 * resolves authorized tenant organisations, encrypts credentials into the Vault,
 * and updates the Master Sheet's KeyInfo!X2 cell.
 */

import { exchangeCodeForTokens, getXeroConnections } from "../../../../services/xeroService.js";
import {
  saveIntegrationTokens,
  saveSharedXeroGrant,
  getIntegrationTokens
} from "../../../../services/vaultService.js";
import { unwrapSheetId } from "../../../../services/sheetTokenService.js";
import { getSheetsClient, withRetry, extractSheetIdFromUrl } from "../../../../services/sheetsClient.js";
import { DEFAULT_AC_SHEET_ID, matchesClientName } from "../../../../services/userPermissions.js";
import { verifySignedOAuthState, safeCompareSecret, verifyCallbackSessionInitiator, getTrustedClientIp, checkRateLimit } from "../../../../services/authService.js";
import { notifyStaffOnClientConnection } from "../../../../services/connectionNotifier.js";
import { sanitizeRedirectUrl, resolveCanonicalOAuthHost, sanitizeSpreadsheetTerms } from "../../../../utils/helpers.js";
import { recordApi500Event } from "../../../../services/apiErrorTelemetryService.js";
import { resolveSupabaseSheetContext } from "../../../../services/masterEngineService.js";
import { persistMasterAccountingOrgIdDirect } from "../../../../services/tenantKeyInfoService.js";
import { insertAutomationLogEntries } from "../../../../services/nativeSyncOrchestratorService.js";
import { getSupabaseAdmin, isSupabaseConfigured, isSupabaseControlPlaneActive } from "../../../../services/supabaseClient.js";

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

function decodeJwtAuthEventId_(accessToken) {
  try {
    const parts = String(accessToken || "").split(".");
    if (parts.length < 2) return "";
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    return String(payload?.authentication_event_id || "").trim();
  } catch {
    return "";
  }
}

export function resolveDeterministicXeroTenant_({
  tenants = [],
  accessToken = "",
  existingTenantId = "",
  clientName = "",
}) {
  if (!Array.isArray(tenants) || tenants.length === 0) return null;
  if (tenants.length === 1) return tenants[0];

  const authEventId = decodeJwtAuthEventId_(accessToken);
  if (authEventId) {
    const byEvent = tenants.filter((t) => String(t?.authEventId || "").trim() === authEventId);
    if (byEvent.length === 1) return byEvent[0];
  }

  const cleanExisting = String(existingTenantId || "").trim().toLowerCase();
  if (cleanExisting) {
    const byExisting = tenants.find((t) => String(t?.tenantId || "").trim().toLowerCase() === cleanExisting);
    if (byExisting) return byExisting;
  }

  const cleanClient = String(clientName || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  if (cleanClient.length >= 3 && cleanClient !== "client" && cleanClient !== "apptest") {
    const exactMatches = tenants.filter((t) => {
      const tClean = String(t?.tenantName || "").toLowerCase().replace(/[^a-z0-9]/g, "");
      return tClean === cleanClient;
    });
    if (exactMatches.length === 1) return exactMatches[0];
  }

  return null;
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

  // Parse cookies
  const cookies = parseCookies(req.headers.cookie);
  const savedNonce = cookies.pulse_xero_nonce;
  const codeVerifier = cookies.pulse_xero_verifier;

  // Clear state cookies immediately
  const isProd = process.env.NODE_ENV === "production";
  const clearCookieOptions = `Path=/api/integrations/xero; HttpOnly; SameSite=Lax; Max-Age=0${isProd ? "; Secure" : ""}`;
  res.setHeader("Set-Cookie", [
    `pulse_xero_nonce=; ${clearCookieOptions}`,
    `pulse_xero_verifier=; ${clearCookieOptions}`
  ]);

  const isNonceValid = Boolean(
    savedNonce && statePayload?.nonce && safeCompareSecret(String(statePayload.nonce), String(savedNonce))
  );

  // 2. Handle user cancellation or denial gracefully
  if (error) {
    console.warn("⚠️ Xero OAuth cancelled or denied by user:", error, error_description);
    const sep = returnUrl.includes("?") ? "&" : "?";
    if (!isNonceValid) {
      return res.redirect(`${returnUrl}${sep}integration=xero&status=denied&error=oauth_cancelled`);
    }
    const clientParam = clientName && !returnUrl.includes("client=") ? `&client=${encodeURIComponent(clientName)}` : "";
    return res.redirect(`${returnUrl}${sep}integration=xero&status=denied&error=${encodeURIComponent(String(error_description || error).slice(0, 200))}${clientParam}`);
  }

  if (!code || !state) {
    return res.status(400).json({ error: "Missing authorization code or state parameter." });
  }

  if (!isNonceValid) {
    return res.status(403).json({ error: "State nonce verification failed (potential CSRF attempt)." });
  }

  const initiatorCheck = await verifyCallbackSessionInitiator(req, res, statePayload, { tool: "xero" });
  if (!initiatorCheck.ok) {
    return res.status(403).json({ error: initiatorCheck.error });
  }

  try {
    // Canonical Host Resolution
    const { host, proto } = resolveCanonicalOAuthHost(req);
    const redirectUri = `${proto}://${host}/api/integrations/xero/callback`;

    // 1. Exchange authorization code for tokens
    const tokens = await exchangeCodeForTokens({
      code,
      redirectUri,
      codeVerifier
    });

    // 2. Fetch authorized Xero organisations (tenants)
    const tenants = await getXeroConnections(tokens.accessToken);
    if (!tenants || tenants.length === 0) {
      throw new Error("No Xero organisations found for this account.");
    }

    const clientKey = statePayload.clientKey || statePayload.clientName;
    const clientName = statePayload.clientName || clientKey;
    const rawMasterSheetId = statePayload.masterSheetId ? String(statePayload.masterSheetId).trim() : "";
    const unwrappedMasterSheetId = rawMasterSheetId ? unwrapSheetId(rawMasterSheetId) : "";
    let masterSheetId =
      unwrappedMasterSheetId &&
      unwrappedMasterSheetId !== "__INVALID_WS_TOKEN__" &&
      unwrappedMasterSheetId !== "__RAW_SHEET_ID_FORBIDDEN__"
        ? (extractSheetIdFromUrl(unwrappedMasterSheetId) || unwrappedMasterSheetId)
        : "";

    // CRITICAL: The Central Advisor Shared Grant should ONLY ever be updated when the connection
    // was initiated explicitly for the central advisor account (clientKey === "advisor" or mode === "advisor" with no specific client).
    // Any per-client connection MUST ALWAYS be stored as an isolated dedicated connection to prevent corrupting practice tokens.
    const isAdvisorKey = ["advisor", "advisor account", "central advisor", "central advisor account"].includes(String(statePayload?.clientKey || "").trim().toLowerCase());
    const isAdvisorName = ["advisor", "advisor account", "central advisor", "central advisor account"].includes(String(statePayload?.clientName || "").trim().toLowerCase());
    const isAdvisorConnection = (isAdvisorKey || isAdvisorName) && statePayload?.mode === "advisor";
    const isDedicated = !isAdvisorConnection;

    let sbCtx = null;
    if ((clientName || masterSheetId) && !isAdvisorConnection) {
      try {
        sbCtx = await resolveSupabaseSheetContext({
          clientName,
          ...(masterSheetId ? { spreadsheetId: masterSheetId } : {}),
        }).catch(() => null);
        if (!masterSheetId && sbCtx?.masterSheetId) {
          masterSheetId = sbCtx.masterSheetId;
          console.log(`🔗 Xero Callback: Auto-resolved masterSheetId for "${clientName}" -> ${masterSheetId}`);
        }
      } catch (lookupErr) {
        console.warn("⚠️ Xero Callback: Note resolving masterSheetId:", lookupErr.message);
      }
    }

    let matchedTenant = null;
    let tenantId = "";
    let tenantName = "";

    if (isDedicated) {
      // =========================================================================
      // DEDICATED CLIENT CONNECTION FLOW
      // =========================================================================
      // Resolve deterministically (single org, JWT authEventId, existing bound tenantId,
      // or unique exact normalized name match). Never fall back to fuzzy or newest-org guessing.
      let existingTenantId = "";
      try {
        const existingRec = await getIntegrationTokens({ clientKey, masterSheetId, tool: "xero" }).catch(() => null);
        if (existingRec && !existingRec.isSharedGrant && existingRec.tenantId) {
          existingTenantId = String(existingRec.tenantId).trim();
        }
      } catch (_) { }
      if (!existingTenantId && sbCtx?.clientId) {
        try {
          const sb = getSupabaseAdmin();
          if (sb) {
            const { data: tkiRow } = await sb
              .from("tenant_key_info")
              .select("key_info_extra")
              .eq("client_id", sbCtx.clientId)
              .maybeSingle();
            if (tkiRow?.key_info_extra?.xeroTenantId) {
              existingTenantId = String(tkiRow.key_info_extra.xeroTenantId).trim();
            }
          }
        } catch (_) { }
      }

      matchedTenant = resolveDeterministicXeroTenant_({
        tenants,
        accessToken: tokens.accessToken,
        existingTenantId,
        clientName,
      });

      if (matchedTenant) {
        tenantId = matchedTenant.tenantId;
        tenantName = matchedTenant.tenantName;
        await saveIntegrationTokens({
          clientKey,
          clientName,
          masterSheetId,
          tool: "xero",
          tokens,
          metadata: {
            isSharedGrant: false,
            tenantId,
            tenantName,
            availableTenants: tenants
          }
        });
        console.log(`🔒 Vault: Successfully stored DEDICATED Xero connection for client "${clientName}" (Org: ${tenantName}).`);
      } else {
        await saveIntegrationTokens({
          clientKey,
          clientName,
          masterSheetId,
          tool: "xero",
          tokens,
          metadata: {
            isSharedGrant: false,
            tenantId: "",
            tenantName: "",
            status: "tenant_selection_required",
            availableTenants: tenants
          }
        });
        console.log(`🔒 Vault: Stored DEDICATED Xero connection for client "${clientName}" pending explicit org selection (${tenants.length} orgs).`);
      }
    } else {
      // =========================================================================
      // CENTRAL ADVISOR SHARED CONNECTION FLOW
      // =========================================================================
      // The advisor connected via PMA. Store tokens in the Central Shared Grant only;
      // individual clients must be explicitly linked via PMA > Integrations (/api/integrations/set-tenant).
      await saveSharedXeroGrant({
        tokens,
        availableTenants: tenants,
        connectedBy: clientName || "advisor"
      });
    }

    // 5. Update KeyInfo!X2 and AutoLog ONLY for dedicated connections with a deterministically resolved tenant
    if (isDedicated && matchedTenant && (masterSheetId || clientName)) {
      try {
        const writeSbCtx = sbCtx || await resolveSupabaseSheetContext({ clientName, spreadsheetId: masterSheetId }).catch(() => null);
        const nowStr = new Date().toISOString().replace("T", " ").substring(0, 19);
        if (writeSbCtx && writeSbCtx.masterMode === "supabase") {
          await persistMasterAccountingOrgIdDirect(writeSbCtx, { xeroTenantId: tenantId });
          try {
            await insertAutomationLogEntries(
              writeSbCtx,
              [[nowStr, "CLIENT_AUTH", "Xero Connected", `Xero authorized via Pulse App (Dedicated connection). Org: ${tenantName}`]],
              { source: "oauth_callback" }
            );
          } catch (_) { }
        } else if (masterSheetId) {
          const sheets = await getSheetsClient();
          await withRetry(() =>
            sheets.spreadsheets.values.update({
              spreadsheetId: masterSheetId,
              range: "KeyInfo!X2",
              valueInputOption: "RAW",
              requestBody: { values: [[tenantId]] }
            })
          );

          try {
            await withRetry(() =>
              sheets.spreadsheets.values.append({
                spreadsheetId: masterSheetId,
                range: "AutoLog!A:D",
                valueInputOption: "RAW",
                insertDataOption: "INSERT_ROWS",
                requestBody: {
                  values: [[nowStr, "CLIENT_AUTH", "Xero Connected", `Xero authorized via Pulse App (Dedicated connection). Org: ${tenantName}`]]
                }
              })
            );
          } catch (_) { }
        }
      } catch (sheetErr) {
        console.warn("⚠️ Failed to update initiating Master Sheet:", sheetErr.message);
      }
    }

    // Notify all Admins and assigned Client Manager
    notifyStaffOnClientConnection({
      clientName,
      tool: "xero",
      tenantName: tenantName || "",
      masterSheetId,
      mode: isDedicated ? "dedicated" : "shared"
    }).catch(err => console.error("Notification email error:", err.message));

    const separator = returnUrl.includes("?") ? "&" : "?";
    const clientParam = clientName && !returnUrl.includes("client=") ? `&client=${encodeURIComponent(clientName)}` : "";
    const redirectParams = new URLSearchParams({
      integration: "xero",
    });
    if (isDedicated && !matchedTenant) {
      redirectParams.set("status", "tenant_selection_required");
      redirectParams.set("mode", "dedicated");
      redirectParams.set("linkedCount", String(tenants.length));
    } else if (isDedicated) {
      redirectParams.set("status", "success");
      redirectParams.set("tenant", tenantName || "");
      redirectParams.set("mode", "dedicated");
    } else {
      redirectParams.set("status", "success");
      redirectParams.set("shared", "true");
      redirectParams.set("linkedCount", String(tenants.length));
    }
    return res.redirect(`${returnUrl}${separator}${redirectParams.toString()}${clientParam}`);

  } catch (err) {
    console.error("Xero OAuth callback processing error:", err);
    await recordApi500Event({
      status: 500,
      method: req.method || "GET",
      route: req.url || "/api/integrations/xero/callback",
      action: "oauth_callback",
      error: err?.message || "OAuth callback failed",
      role: "OAuthCallback",
    }).catch(() => {});
    const separator = returnUrl.includes("?") ? "&" : "?";
    const clientParam = clientName && !returnUrl.includes("client=") ? `&client=${encodeURIComponent(clientName)}` : "";
    return res.redirect(`${returnUrl}${separator}integration=xero&status=error&message=${encodeURIComponent(initiatorCheck?.user?.isAdmin ? sanitizeSpreadsheetTerms(err.message || "Connection failed") : "Connection failed. Please try again.")}${clientParam}`);
  }
}
