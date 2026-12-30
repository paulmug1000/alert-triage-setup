/**
 * ============================================================================
 * SAGE OAUTH CALLBACK ROUTE: /api/integrations/sage/callback
 * ============================================================================
 *
 * Receives the redirect from Sage Business Cloud Accounting with authorization
 * code and signed state token. Validates nonce & initiator session, exchanges
 * tokens, verifies business metadata fail-closed, encrypts tokens into the
 * Central Vault (storing `availableTenants`), persists `sageBusinessId` in
 * `tenant_key_info.key_info_extra`, and notifies staff.
 */

import {
  exchangeSageCodeForTokens,
  getSageBusinessInfo,
  assertValidSageBusinessId,
} from "../../../../services/sageService.js";
import { getIntegrationTokens, saveIntegrationTokens } from "../../../../services/vaultService.js";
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
import { getSupabaseAdmin } from "../../../../services/supabaseClient.js";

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
  const savedNonce = cookies.pulse_sage_nonce;

  const isProd = process.env.NODE_ENV === "production";
  const clearCookieOptions = `Path=/api/integrations/sage; HttpOnly; SameSite=Lax; Max-Age=0${isProd ? "; Secure" : ""}`;
  res.setHeader("Set-Cookie", [`pulse_sage_nonce=; ${clearCookieOptions}`]);

  const isNonceValid = Boolean(
    savedNonce && statePayload?.nonce && safeCompareSecret(String(statePayload.nonce), String(savedNonce))
  );

  if (error) {
    const sep = returnUrl.includes("?") ? "&" : "?";
    if (!isNonceValid) {
      return res.redirect(`${returnUrl}${sep}integration=sage&status=denied&error=oauth_cancelled`);
    }
    const clientParam = clientName && !returnUrl.includes("client=") ? `&client=${encodeURIComponent(clientName)}` : "";
    return res.redirect(
      `${returnUrl}${sep}integration=sage&status=denied&error=${encodeURIComponent(String(error_description || error).slice(0, 200))}${clientParam}`
    );
  }

  if (!code || !state) {
    return res.status(400).json({ error: "Missing authorization code or state parameter." });
  }

  if (!isNonceValid) {
    return res.status(403).json({ error: "State nonce verification failed (potential CSRF attempt)." });
  }

  const initiatorCheck = await verifyCallbackSessionInitiator(req, res, statePayload, { tool: "sage" });
  if (!initiatorCheck.ok) {
    return res.status(403).json({ error: initiatorCheck.error });
  }

  try {
    const { host, proto } = resolveCanonicalOAuthHost(req);
    const redirectUri = `${proto}://${host}/api/integrations/sage/callback`;

    const tokens = await exchangeSageCodeForTokens({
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
        console.warn("Sage callback: note resolving masterSheetId:", lookupErr.message);
      }
    }

    let sbCtx = null;
    try {
      sbCtx = await resolveSupabaseSheetContext({
        clientName,
        spreadsheetId: masterSheetId,
      }).catch(() => null);
    } catch (_) {
      sbCtx = null;
    }

    let existingBizId = "";
    try {
      const existingRec = await getIntegrationTokens({ clientKey, masterSheetId, tool: "sage" }).catch(() => null);
      if (existingRec?.metadata?.businessId || existingRec?.tenantId) {
        existingBizId = String(existingRec.metadata?.businessId || existingRec.tenantId).trim();
      }
    } catch (_) {}
    if (!existingBizId && sbCtx?.clientId) {
      try {
        const sb = getSupabaseAdmin();
        if (sb) {
          const { data: tkiRow } = await sb
            .from("tenant_key_info")
            .select("key_info_extra")
            .eq("client_id", sbCtx.clientId)
            .maybeSingle();
          if (tkiRow?.key_info_extra?.sageBusinessId) {
            existingBizId = String(tkiRow.key_info_extra.sageBusinessId).trim();
          }
        }
      } catch (_) {}
    }

    const bizInfo = await getSageBusinessInfo(tokens.accessToken, existingBizId ? { businessId: existingBizId } : {});
    const sageBizErrorStatus = bizInfo && "errorStatus" in bizInfo ? bizInfo.errorStatus : undefined;
    const sageBizErrorMessage = bizInfo && "errorMessage" in bizInfo ? bizInfo.errorMessage : undefined;
    if (!bizInfo || bizInfo.authErrorStatus || sageBizErrorStatus || !bizInfo.businessId) {
      const separator = returnUrl.includes("?") ? "&" : "?";
      const clientParam = clientName && !returnUrl.includes("client=") ? `&client=${encodeURIComponent(clientName)}` : "";
      const rawErrMsg = bizInfo?.authErrorStatus
        ? `Sage authorization failed verification (HTTP ${bizInfo.authErrorStatus}). Please reconnect.`
        : (sageBizErrorMessage || "Sage business verification failed. Please reconnect and try again.");
      const safeMsg = initiatorCheck?.user?.isAdmin
        ? sanitizeSpreadsheetTerms(rawErrMsg)
        : "Sage business verification failed. Please reconnect and try again.";
      return res.redirect(
        `${returnUrl}${separator}integration=sage&status=error&error=verification_failed&message=${encodeURIComponent(safeMsg)}${clientParam}`
      );
    }

    const availableBusinesses = Array.isArray(bizInfo.availableBusinesses) && bizInfo.availableBusinesses.length > 0
      ? bizInfo.availableBusinesses
      : [{ tenantId: bizInfo.businessId, tenantName: bizInfo.companyName || clientName || bizInfo.businessId }];
    const matchedExistingBiz = existingBizId
      ? availableBusinesses.find((b) => String(b.tenantId || "").trim() === existingBizId)
      : null;

    if (availableBusinesses.length > 1 && !matchedExistingBiz) {
      await saveIntegrationTokens({
        clientKey,
        clientName,
        masterSheetId,
        tool: "sage",
        tokens,
        metadata: {
          tenantId: "",
          tenantName: "",
          companyName: "",
          businessId: "",
          status: "tenant_selection_required",
          awaitingTenantSelection: true,
          availableTenants: availableBusinesses,
          currency: bizInfo.currency || "GBP",
          countryCode: bizInfo.countryCode || "",
          scope: tokens.scope || "",
        },
      });
      const separator = returnUrl.includes("?") ? "&" : "?";
      const clientParam = clientName && !returnUrl.includes("client=") ? `&client=${encodeURIComponent(clientName)}` : "";
      return res.redirect(
        `${returnUrl}${separator}integration=sage&status=tenant_selection_required${clientParam}`
      );
    }

    const businessId = assertValidSageBusinessId(matchedExistingBiz?.tenantId || bizInfo.businessId);
    const effectiveCompanyName = matchedExistingBiz?.tenantName || bizInfo.companyName || clientName || businessId;

    await saveIntegrationTokens({
      clientKey,
      clientName,
      masterSheetId,
      tool: "sage",
      tokens,
      metadata: {
        tenantId: businessId,
        tenantName: effectiveCompanyName,
        companyName: effectiveCompanyName,
        businessId,
        availableTenants: availableBusinesses,
        currency: bizInfo.currency || "GBP",
        countryCode: bizInfo.countryCode || "",
        scope: tokens.scope || "",
      },
    });

    try {
      if (sbCtx?.clientId) {
        await persistMasterAccountingOrgIdDirect(sbCtx, { sageBusinessId: businessId });
        const nowStr = new Date().toISOString().replace("T", " ").substring(0, 19);
        await insertAutomationLogEntries(
          sbCtx,
          [[nowStr, "CLIENT_AUTH", "Sage Connected", `Sage authorized via Pulse App. Business: ${effectiveCompanyName} (${businessId})`]],
          { source: "oauth_callback" }
        ).catch(() => {});
      }
    } catch (persistErr) {
      console.warn("Sage callback: failed to persist businessId:", persistErr.message);
    }

    notifyStaffOnClientConnection({
      clientName,
      tool: "sage",
      tenantName: effectiveCompanyName,
      masterSheetId,
    }).catch((err) => console.error("Notification email error:", err.message));

    const separator = returnUrl.includes("?") ? "&" : "?";
    const clientParam = clientName && !returnUrl.includes("client=") ? `&client=${encodeURIComponent(clientName)}` : "";
    return res.redirect(
      `${returnUrl}${separator}integration=sage&status=success&company=${encodeURIComponent(effectiveCompanyName)}${clientParam}`
    );
  } catch (err) {
    console.error("Sage OAuth callback processing error:", err);
    await recordApi500Event({
      status: 500,
      method: req.method || "GET",
      route: req.url || "/api/integrations/sage/callback",
      action: "oauth_callback",
      error: err?.message || "OAuth callback failed",
      role: "OAuthCallback",
    }).catch(() => {});
    const separator = returnUrl.includes("?") ? "&" : "?";
    const clientParam = clientName && !returnUrl.includes("client=") ? `&client=${encodeURIComponent(clientName)}` : "";
    const safeErr = initiatorCheck?.user?.isAdmin
      ? sanitizeSpreadsheetTerms(err.message || "Sage authorization failed")
      : "Connection failed. Please try again.";
    return res.redirect(
      `${returnUrl}${separator}integration=sage&status=error&message=${encodeURIComponent(safeErr)}${clientParam}`
    );
  }
}
