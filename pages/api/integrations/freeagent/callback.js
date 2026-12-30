/**
 * ============================================================================
 * FREEAGENT OAUTH CALLBACK ROUTE: /api/integrations/freeagent/callback
 * ============================================================================
 *
 * Receives the redirect from FreeAgent with the authorization code and signed
 * state token. Validates nonce and initiator session, exchanges tokens, verifies
 * company metadata via `/v2/company`, encrypts tokens into the Central Vault,
 * persists `freeagentSubdomain` in `tenant_key_info.key_info_extra`, and
 * notifies staff.
 */

import {
  exchangeFreeAgentCodeForTokens,
  getFreeAgentCompanyInfo,
  assertValidFreeAgentSubdomain,
} from "../../../../services/freeagentService.js";
import { saveIntegrationTokens } from "../../../../services/vaultService.js";
import {
  verifySignedOAuthState,
  safeCompareSecret,
  verifyCallbackSessionInitiator,
  getTrustedClientIp,
  checkRateLimit,
} from "../../../../services/authService.js";
import { notifyStaffOnClientConnection } from "../../../../services/connectionNotifier.js";
import {
  sanitizeRedirectUrl,
  resolveCanonicalOAuthHost,
  sanitizeSpreadsheetTerms,
} from "../../../../utils/helpers.js";
import { resolveSupabaseSheetContext } from "../../../../services/masterEngineService.js";
import { persistMasterAccountingOrgIdDirect } from "../../../../services/tenantKeyInfoService.js";
import { insertAutomationLogEntries } from "../../../../services/nativeSyncOrchestratorService.js";
import { recordApi500Event } from "../../../../services/apiErrorTelemetryService.js";

function parseCookies(cookieHeader) {
  if (!cookieHeader) return {};
  return cookieHeader.split(";").reduce((acc, pair) => {
    const idx = pair.indexOf("=");
    if (idx === -1) return acc;
    const k = pair.slice(0, idx).trim();
    const v = pair.slice(idx + 1).trim();
    if (k && v) {
      try {
        acc[k] = decodeURIComponent(v);
      } catch {
        acc[k] = v;
      }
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

  const cookies = parseCookies(req.headers.cookie);
  const savedNonce = cookies.pulse_fa_nonce;

  const isProd = process.env.NODE_ENV === "production";
  const clearCookieOptions = `Path=/api/integrations/freeagent; HttpOnly; SameSite=Lax; Max-Age=0${isProd ? "; Secure" : ""}`;
  res.setHeader("Set-Cookie", [`pulse_fa_nonce=; ${clearCookieOptions}`]);

  const isNonceValid = Boolean(
    savedNonce && statePayload?.nonce && safeCompareSecret(String(statePayload.nonce), String(savedNonce))
  );

  if (error) {
    const sep = returnUrl.includes("?") ? "&" : "?";
    if (!isNonceValid) {
      return res.redirect(`${returnUrl}${sep}integration=freeagent&status=denied&error=oauth_cancelled`);
    }
    const clientParam = clientName && !returnUrl.includes("client=") ? `&client=${encodeURIComponent(clientName)}` : "";
    return res.redirect(
      `${returnUrl}${sep}integration=freeagent&status=denied&error=${encodeURIComponent(String(error_description || error).slice(0, 200))}${clientParam}`
    );
  }

  if (!code || !state) {
    return res.status(400).json({ error: "Missing authorization code or state parameter." });
  }

  if (!isNonceValid) {
    return res.status(403).json({ error: "State nonce verification failed (potential CSRF attempt)." });
  }

  const initiatorCheck = await verifyCallbackSessionInitiator(req, res, statePayload, { tool: "freeagent" });
  if (!initiatorCheck.ok) {
    return res.status(403).json({ error: initiatorCheck.error });
  }

  try {
    const { host, proto } = resolveCanonicalOAuthHost(req);
    const redirectUri = `${proto}://${host}/api/integrations/freeagent/callback`;

    const tokens = await exchangeFreeAgentCodeForTokens({
      code: String(code),
      redirectUri,
    });

    let masterSheetId = statePayload.masterSheetId;
    if (!masterSheetId && clientName) {
      try {
        const supaCtx = await resolveSupabaseSheetContext({ clientName }).catch(() => null);
        if (supaCtx?.masterSheetId) {
          masterSheetId = supaCtx.masterSheetId;
        }
      } catch (lookupErr) {
        console.warn("FreeAgent callback: note resolving masterSheetId:", lookupErr.message);
      }
    }

    const companyInfo = await getFreeAgentCompanyInfo(tokens.accessToken);
    if (!companyInfo || companyInfo.authErrorStatus || companyInfo.errorStatus || !companyInfo.subdomain) {
      const separator = returnUrl.includes("?") ? "&" : "?";
      const clientParam = clientName && !returnUrl.includes("client=") ? `&client=${encodeURIComponent(clientName)}` : "";
      const rawErrMsg = companyInfo?.authErrorStatus
        ? `FreeAgent authorization failed verification (HTTP ${companyInfo.authErrorStatus}). Please reconnect.`
        : (companyInfo?.errorMessage || "FreeAgent company verification failed. Please reconnect and try again.");
      const safeMsg = initiatorCheck?.user?.isAdmin
        ? sanitizeSpreadsheetTerms(rawErrMsg)
        : "FreeAgent company verification failed. Please reconnect and try again.";
      return res.redirect(
        `${returnUrl}${separator}integration=freeagent&status=error&error=verification_failed&message=${encodeURIComponent(safeMsg)}${clientParam}`
      );
    }

    const subdomain = assertValidFreeAgentSubdomain(companyInfo.subdomain);
    const effectiveCompanyName = companyInfo.companyName || clientName || subdomain;

    await saveIntegrationTokens({
      clientKey,
      clientName,
      masterSheetId,
      tool: "freeagent",
      tokens,
      metadata: {
        tenantId: subdomain,
        tenantName: effectiveCompanyName,
        companyName: effectiveCompanyName,
        subdomain,
        companyId: companyInfo.companyId || "",
        currency: companyInfo.currency || "GBP",
        scope: tokens.scope || "",
      },
    });

    try {
      const sbCtx = await resolveSupabaseSheetContext({
        clientName,
        spreadsheetId: masterSheetId,
      }).catch(() => null);
      if (sbCtx?.clientId) {
        await persistMasterAccountingOrgIdDirect(sbCtx, { freeagentSubdomain: subdomain });
        const nowStr = new Date().toISOString().replace("T", " ").substring(0, 19);
        await insertAutomationLogEntries(
          sbCtx,
          [[nowStr, "CLIENT_AUTH", "FreeAgent Connected", `FreeAgent authorized via Pulse App. Company: ${effectiveCompanyName} (${subdomain})`]],
          { source: "oauth_callback" }
        ).catch(() => {});
      }
    } catch (persistErr) {
      console.warn("FreeAgent callback: failed to persist subdomain:", persistErr.message);
    }

    notifyStaffOnClientConnection({
      clientName,
      tool: "freeagent",
      tenantName: effectiveCompanyName,
      masterSheetId,
    }).catch((err) => console.error("Notification email error:", err.message));

    const separator = returnUrl.includes("?") ? "&" : "?";
    const clientParam = clientName && !returnUrl.includes("client=") ? `&client=${encodeURIComponent(clientName)}` : "";
    return res.redirect(
      `${returnUrl}${separator}integration=freeagent&status=success&company=${encodeURIComponent(effectiveCompanyName)}${clientParam}`
    );
  } catch (err) {
    console.error("FreeAgent OAuth callback processing error:", err);
    await recordApi500Event({
      status: 500,
      method: req.method || "GET",
      route: req.url || "/api/integrations/freeagent/callback",
      action: "oauth_callback",
      error: err?.message || "OAuth callback failed",
      role: "OAuthCallback",
    }).catch(() => {});
    const separator = returnUrl.includes("?") ? "&" : "?";
    const clientParam = clientName && !returnUrl.includes("client=") ? `&client=${encodeURIComponent(clientName)}` : "";
    const safeErr = initiatorCheck?.user?.isAdmin
      ? sanitizeSpreadsheetTerms(err.message || "FreeAgent authorization failed")
      : "Connection failed. Please try again.";
    return res.redirect(
      `${returnUrl}${separator}integration=freeagent&status=error&message=${encodeURIComponent(safeErr)}${clientParam}`
    );
  }
}
