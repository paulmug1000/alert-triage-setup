/**
 * ============================================================================
 * QUICKBOOKS OAUTH CALLBACK ROUTE: /api/integrations/quickbooks/callback
 * ============================================================================
 * 
 * Receives the redirect from Intuit with the authorization code, realmId, and state token.
 * Validates PKCE and state nonces, exchanges the code for OAuth tokens,
 * resolves company metadata via QuickBooks API, encrypts credentials into the Vault,
 * and updates the Master Sheet's KeyInfo!X3 cell with the realmId.
 */

import { exchangeQBCodeForTokens, getQBCompanyInfo, assertValidQBRealmId } from "../../../../services/quickbooksService.js";
import { saveIntegrationTokens } from "../../../../services/vaultService.js";
import { getSheetsClient, withRetry, extractSheetIdFromUrl } from "../../../../services/sheetsClient.js";
import { DEFAULT_AC_SHEET_ID, matchesClientName } from "../../../../services/userPermissions.js";
import { verifySignedOAuthState, safeCompareSecret, verifyCallbackSessionInitiator, getTrustedClientIp, checkRateLimit } from "../../../../services/authService.js";
import { notifyStaffOnClientConnection } from "../../../../services/connectionNotifier.js";
import { sanitizeRedirectUrl, resolveCanonicalOAuthHost, sanitizeSpreadsheetTerms, sanitizeFormulaInput } from "../../../../utils/helpers.js";
import { unwrapSheetId } from "../../../../services/sheetTokenService.js";
import { resolveSupabaseSheetContext } from "../../../../services/masterEngineService.js";
import { persistMasterAccountingOrgIdDirect } from "../../../../services/tenantKeyInfoService.js";
import { insertAutomationLogEntries } from "../../../../services/nativeSyncOrchestratorService.js";
import { isSupabaseControlPlaneActive } from "../../../../services/supabaseClient.js";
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

  const { code, state, realmId, error, error_description } = req.query;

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
  const savedNonce = cookies.pulse_qb_nonce;
  const codeVerifier = cookies.pulse_qb_verifier;

  // Clear state cookies immediately
  const isProd = process.env.NODE_ENV === "production";
  const clearCookieOptions = `Path=/api/integrations/quickbooks; HttpOnly; SameSite=Lax; Max-Age=0${isProd ? "; Secure" : ""}`;
  res.setHeader("Set-Cookie", [
    `pulse_qb_nonce=; ${clearCookieOptions}`,
    `pulse_qb_verifier=; ${clearCookieOptions}`
  ]);

  const isNonceValid = Boolean(
    savedNonce && statePayload?.nonce && safeCompareSecret(String(statePayload.nonce), String(savedNonce))
  );

  // 2. Handle user cancellation or denial gracefully
  if (error) {
    console.warn("⚠️ QuickBooks OAuth cancelled or denied by user:", error, error_description);
    const sep = returnUrl.includes("?") ? "&" : "?";
    if (!isNonceValid) {
      return res.redirect(`${returnUrl}${sep}integration=quickbooks&status=denied&error=oauth_cancelled`);
    }
    const clientParam = clientName && !returnUrl.includes("client=") ? `&client=${encodeURIComponent(clientName)}` : "";
    return res.redirect(`${returnUrl}${sep}integration=quickbooks&status=denied&error=${encodeURIComponent(String(error_description || error).slice(0, 200))}${clientParam}`);
  }

  if (!code || !state) {
    return res.status(400).json({ error: "Missing authorization code or state parameter." });
  }

  if (!isNonceValid) {
    return res.status(403).json({ error: "State nonce verification failed (potential CSRF attempt)." });
  }

  const initiatorCheck = await verifyCallbackSessionInitiator(req, res, statePayload, { tool: "quickbooks" });
  if (!initiatorCheck.ok) {
    return res.status(403).json({ error: initiatorCheck.error });
  }

  try {
    const { host, proto } = resolveCanonicalOAuthHost(req);
    const redirectUri = `${proto}://${host}/api/integrations/quickbooks/callback`;

    const activeRealmId = realmId ? assertValidQBRealmId(realmId) : "";
    if (!activeRealmId) {
      const separator = returnUrl.includes("?") ? "&" : "?";
      const clientParam = statePayload.clientName && !returnUrl.includes("client=") ? `&client=${encodeURIComponent(statePayload.clientName)}` : "";
      const errMsg = "QuickBooks authorization did not include a valid Company ID (realmId). Please reconnect and select a company.";
      return res.redirect(`${returnUrl}${separator}integration=quickbooks&status=error&error=missing_realm_id&message=${encodeURIComponent(errMsg)}${clientParam}`);
    }

    // 1. Exchange authorization code for tokens
    const tokens = await exchangeQBCodeForTokens({
      code,
      redirectUri,
      codeVerifier
    });

    const clientKey = statePayload.clientKey || statePayload.clientName;
    const clientName = statePayload.clientName || clientKey;
    let masterSheetId = unwrapSheetId(statePayload.masterSheetId);

    // Fallback: If masterSheetId wasn't passed in statePayload, resolve it from Supabase or legacy AutoUpdates
    if (!masterSheetId && clientName) {
      try {
        const supaCtx = await resolveSupabaseSheetContext({ clientName }).catch(() => null);
        if (supaCtx?.masterSheetId) {
          masterSheetId = supaCtx.masterSheetId;
          console.log(`🔗 QB Callback: Auto-resolved masterSheetId for "${clientName}" -> ${masterSheetId}`);
        }
      } catch (lookupErr) {
        console.warn("⚠️ QB Callback: Note resolving masterSheetId:", lookupErr.message);
      }
    }

    // 2. Fetch company metadata from QuickBooks API (fail closed on verification error)
    let companyName = "";
    if (activeRealmId) {
      const companyInfo = await getQBCompanyInfo(tokens.accessToken, activeRealmId);
      if (!companyInfo || companyInfo.authErrorStatus || companyInfo.errorStatus) {
        const separator = returnUrl.includes("?") ? "&" : "?";
        const clientParam = clientName && !returnUrl.includes("client=") ? `&client=${encodeURIComponent(clientName)}` : "";
        const rawErrMsg = companyInfo?.authErrorStatus
          ? `QuickBooks authorization failed verification (HTTP ${companyInfo.authErrorStatus}). Please reconnect and authorize access to your company.`
          : (companyInfo?.errorMessage || "QuickBooks company verification failed. Please reconnect and try again.");
        const safeMsg = initiatorCheck?.user?.isAdmin
          ? sanitizeSpreadsheetTerms(rawErrMsg)
          : "QuickBooks company verification failed. Please reconnect and try again.";
        return res.redirect(`${returnUrl}${separator}integration=quickbooks&status=error&error=verification_failed&message=${encodeURIComponent(safeMsg)}${clientParam}`);
      }
      if (companyInfo?.companyName) {
        companyName = companyInfo.companyName;
      }
    }

    const effectiveCompanyName = companyName || clientName;

    // 3. Encrypt and store tokens in Central Vault (Redis)
    await saveIntegrationTokens({
      clientKey,
      clientName,
      masterSheetId,
      tool: "quickbooks",
      tokens,
      metadata: {
        realmId: activeRealmId,
        companyName: effectiveCompanyName,
        scope: /** @type {any} */ (tokens).scope
      }
    });

    // 4. Update KeyInfo!X3 in Master Sheet / Supabase if masterSheetId is known and activeRealmId is present
    if ((masterSheetId || clientName) && activeRealmId) {
      try {
        const sbCtx = await resolveSupabaseSheetContext({ clientName, spreadsheetId: masterSheetId }).catch(() => null);
        const nowStr = new Date().toISOString().replace("T", " ").substring(0, 19);
        if (sbCtx && sbCtx.masterMode === "supabase") {
          await persistMasterAccountingOrgIdDirect(sbCtx, { qbRealmId: activeRealmId });
          console.log(`✅ Updated QuickBooks Realm ID (${activeRealmId}) in Supabase for "${sbCtx.clientName}".`);
          try {
            await insertAutomationLogEntries(
              sbCtx,
              [[nowStr, "CLIENT_AUTH", "QuickBooks Connected", `QuickBooks authorized via Pulse App. Company: ${effectiveCompanyName} (${activeRealmId})`]],
              { source: "oauth_callback" }
            );
          } catch (logErr) {
            console.log("AutoLog append note:", logErr.message);
          }
        } else if (masterSheetId) {
          const sheets = await getSheetsClient();
          await withRetry(() =>
            sheets.spreadsheets.values.update({
              spreadsheetId: masterSheetId,
              range: "KeyInfo!X3",
              valueInputOption: "RAW",
              requestBody: { values: [[activeRealmId]] }
            })
          );
          console.log(`✅ Updated KeyInfo!X3 with Realm ID (${activeRealmId}) in Master Sheet (${masterSheetId}).`);

          // Log to AutoLog if present
          try {
            await withRetry(() =>
              sheets.spreadsheets.values.append({
                spreadsheetId: masterSheetId,
                range: "AutoLog!A:D",
                valueInputOption: "RAW",
                insertDataOption: "INSERT_ROWS",
                requestBody: {
                  values: [[
                    sanitizeFormulaInput(nowStr),
                    "CLIENT_AUTH",
                    "QuickBooks Connected",
                    sanitizeFormulaInput(`QuickBooks authorized via Pulse App. Company: ${effectiveCompanyName} (${activeRealmId})`),
                  ]]
                }
              })
            );
          } catch (logErr) {
            console.log("AutoLog append note:", logErr.message);
          }
        }
      } catch (sheetErr) {
        console.warn("⚠️ Failed to update KeyInfo!X3:", sheetErr.message);
      }
    }

    // Notify all Admins and assigned Client Manager
    notifyStaffOnClientConnection({
      clientName,
      tool: "quickbooks",
      tenantName: effectiveCompanyName || activeRealmId || "",
      masterSheetId
    }).catch(err => console.error("Notification email error:", err.message));

    const separator = returnUrl.includes("?") ? "&" : "?";
    const clientParam = clientName && !returnUrl.includes("client=") ? `&client=${encodeURIComponent(clientName)}` : "";
    return res.redirect(`${returnUrl}${separator}integration=quickbooks&status=success&company=${encodeURIComponent(effectiveCompanyName)}${clientParam}`);

  } catch (err) {
    console.error("QuickBooks OAuth callback processing error:", err);
    await recordApi500Event({
      status: 500,
      method: req.method || "GET",
      route: req.url || "/api/integrations/quickbooks/callback",
      action: "oauth_callback",
      error: err?.message || "OAuth callback failed",
      role: "OAuthCallback",
    }).catch(() => {});
    const separator = returnUrl.includes("?") ? "&" : "?";
    const clientParam = clientName && !returnUrl.includes("client=") ? `&client=${encodeURIComponent(clientName)}` : "";
    const safeErr = initiatorCheck?.user?.isAdmin ? sanitizeSpreadsheetTerms(err.message || "QuickBooks authorization failed") : "Connection failed. Please try again.";
    return res.redirect(`${returnUrl}${separator}integration=quickbooks&status=error&message=${encodeURIComponent(safeErr)}${clientParam}`);
  }
}
