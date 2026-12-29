import {
  createSessionForVerifiedEmail,
  mintSignupTicketCookie,
  verifySignedOAuthState,
  safeCompareSecret,
  getTrustedClientIp,
  checkRateLimit,
} from "../../../../../services/authService";
import { getUserByEmail, getCanonicalAcSheetId } from "../../../../../services/userPermissions";
import {
  completeOnboardingInviteOAuthCallback,
  findInProgressSelfServeWorkspaceForUser,
} from "../../../../../services/workspaceMembershipService";
import { issueMobileOAuthTicket } from "../../../../../services/mobileAuthService";
import { resolveCanonicalOAuthHost } from "../../../../../utils/helpers";
import { sanitizeAuthReturnTo } from "../../../../../utils/portalUrlState";
import { recordApi500Event } from "../../../../../services/apiErrorTelemetryService";

function parseCookies(cookieHeader) {
  if (!cookieHeader) return {};
  return cookieHeader.split(";").reduce((acc, pair) => {
    const idx = pair.indexOf("=");
    if (idx === -1) return acc;
    const key = pair.slice(0, idx).trim();
    const val = pair.slice(idx + 1).trim();
    try {
      acc[decodeURIComponent(key)] = decodeURIComponent(val);
    } catch {
      acc[key] = val;
    }
    return acc;
  }, {});
}

export default async function handler(req, res) {
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return res.status(405).json({ error: "Method not allowed" });
  }
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
  const rl = await checkRateLimit("oauth-callback", getTrustedClientIp(req), 30, 60);
  if (!rl.allowed) {
    return res.status(429).json({ error: "Too many authentication requests. Please retry shortly." });
  }

  const { code, error, error_description, state } = req.query;

  const { host, proto } = resolveCanonicalOAuthHost(req);
  const useSecureCookie = proto === "https";
  const cookies = parseCookies(req.headers.cookie);
  const cookieNonce = cookies.pma_oauth_nonce;
  const codeVerifier = cookies.pma_oauth_verifier;
  res.setHeader("Set-Cookie", [
    `pma_oauth_nonce=; Path=/api/auth/oauth; HttpOnly; SameSite=Lax; Max-Age=0${useSecureCookie ? "; Secure" : ""}`,
    `pma_oauth_verifier=; Path=/api/auth/oauth; HttpOnly; SameSite=Lax; Max-Age=0${useSecureCookie ? "; Secure" : ""}`
  ]);

  const statePayload = verifySignedOAuthState(String(state || ""));
  const isMobileFlow = Boolean(statePayload?.mobile === true && statePayload?.mc);
  const isDirectNative = Boolean(isMobileFlow && statePayload?.direct === true);
  const authBasePath = isMobileFlow
    ? (isDirectNative ? "pulsedashboard://auth-callback" : "/mobile-auth-callback")
    : statePayload?.intent === "signup"
      ? "/signup"
      : statePayload?.intent === "invite"
        ? "/signup/invite"
        : "/pulse";
  const rawInviteToken =
    !isMobileFlow && statePayload?.intent === "invite" && /^[a-f0-9]{64}$/i.test(String(statePayload?.inviteRawToken || ""))
      ? String(statePayload.inviteRawToken)
      : "";
  const inviteTokenParam = rawInviteToken ? `token=${encodeURIComponent(rawInviteToken)}&` : "";
  if (
    !statePayload ||
    !statePayload.nonce ||
    !cookieNonce ||
    !safeCompareSecret(String(statePayload.nonce), String(cookieNonce)) ||
    !codeVerifier
  ) {
    console.warn("⚠️ Microsoft OAuth state or PKCE verifier mismatch/missing (potential CSRF attempt)");
    res.redirect(`${authBasePath}?${inviteTokenParam}auth_error=state_mismatch`);
    return;
  }

  if (error) {
    console.warn("⚠️ Microsoft OAuth error:", String(error), String(error_description || ""));
    res.redirect(`${authBasePath}?${inviteTokenParam}auth_error=oauth_denied`);
    return;
  }

  if (!code) {
    res.redirect(`${authBasePath}?${inviteTokenParam}auth_error=missing_code`);
    return;
  }

  const clientId = process.env.AZURE_CLIENT_ID;
  const clientSecret = process.env.AZURE_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    console.error("❌ Missing AZURE_CLIENT_ID or AZURE_CLIENT_SECRET in environment");
    res.redirect(`${authBasePath}?${inviteTokenParam}auth_error=server_configuration_error`);
    return;
  }

  const redirectUri = `${proto}://${host}/api/auth/oauth/microsoft/callback`;

  try {
    const tokenPayload = {
      client_id: clientId,
      client_secret: clientSecret,
      code: String(code),
      redirect_uri: redirectUri,
      grant_type: "authorization_code",
      scope: "openid email profile User.Read",
      code_verifier: codeVerifier
    };

    const tokenRes = await fetch("https://login.microsoftonline.com/common/oauth2/v2.0/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(tokenPayload),
      redirect: "manual",
    });
    if (tokenRes.status >= 300 && tokenRes.status < 400) {
      res.redirect(`${authBasePath}?${inviteTokenParam}auth_error=token_exchange_failed`);
      return;
    }

    const tokenData = await tokenRes.json();
    if (!tokenRes.ok || !tokenData.access_token) {
      console.error("❌ Microsoft token exchange failed:", {
        status: tokenRes.status,
        error: tokenData?.error,
        error_description: tokenData?.error_description
      });
      res.redirect(`${authBasePath}?${inviteTokenParam}auth_error=token_exchange_failed`);
      return;
    }

    if (!tokenData.id_token) {
      console.error("❌ Microsoft token response missing id_token");
      res.redirect(`${authBasePath}?${inviteTokenParam}auth_error=missing_identity_token`);
      return;
    }

    let idClaims = null;
    try {
      const idTokenParts = String(tokenData.id_token).split(".");
      if (idTokenParts.length === 3) {
        idClaims = JSON.parse(Buffer.from(idTokenParts[1], "base64url").toString("utf8"));
      }
    } catch (parseErr) {
      console.error("❌ Failed to parse Microsoft id_token claims:", parseErr?.message);
    }

    if (
      !idClaims ||
      typeof idClaims !== "object" ||
      idClaims.aud !== clientId ||
      typeof idClaims.exp !== "number" ||
      idClaims.exp * 1000 <= Date.now() ||
      typeof idClaims.tid !== "string" ||
      !idClaims.tid.trim() ||
      typeof idClaims.iss !== "string" ||
      idClaims.iss !== `https://login.microsoftonline.com/${idClaims.tid.trim()}/v2.0` ||
      !safeCompareSecret(String(idClaims.nonce || ""), String(cookieNonce))
    ) {
      res.redirect(`${authBasePath}?${inviteTokenParam}auth_error=invalid_identity_token`);
      return;
    }

    // Explicitly reject unverified email domains (prevents consumer MSA alias takeover)
    const explicitlyUnverified =
      idClaims.xms_edov === false ||
      idClaims.xms_edov === "false" ||
      idClaims.xms_edov === 0 ||
      idClaims.email_verified === false;

    if (explicitlyUnverified) {
      console.error("❌ Explicitly unverified Microsoft email domain claim:", { tid: idClaims.tid, xms_edov: idClaims.xms_edov });
      res.redirect(`${authBasePath}?${inviteTokenParam}auth_error=unverified_email_domain`);
      return;
    }

    const MSA_TENANT_ID = "9188040d-6c67-4c5b-b112-36a304b66dad";
    const isDomainVerified =
      idClaims.xms_edov === true ||
      idClaims.xms_edov === "true" ||
      idClaims.xms_edov === 1;

    const graphRes = await fetch("https://graph.microsoft.com/v1.0/me?$select=id,displayName,mail,userPrincipalName,userType", {
      headers: { Authorization: `Bearer ${tokenData.access_token}` },
      redirect: "manual",
    });
    if (graphRes.status >= 300 && graphRes.status < 400) {
      res.redirect(`${authBasePath}?${inviteTokenParam}auth_error=failed_to_fetch_user_profile`);
      return;
    }

    const graphUser = await graphRes.json();
    if (!graphRes.ok) {
      console.error("❌ Failed to fetch Microsoft Graph user:", { status: graphRes.status });
      res.redirect(`${authBasePath}?${inviteTokenParam}auth_error=failed_to_fetch_user_profile`);
      return;
    }

    if (
      idClaims.oid &&
      graphUser.id &&
      String(idClaims.oid).trim().toLowerCase() !== String(graphUser.id).trim().toLowerCase()
    ) {
      console.error("❌ Microsoft identity mismatch between id_token oid and Graph user id");
      res.redirect(`${authBasePath}?${inviteTokenParam}auth_error=invalid_identity_token`);
      return;
    }

    const graphUpn = String(graphUser.userPrincipalName || "").toLowerCase().trim();
    const graphUserType = String(graphUser.userType || "").toLowerCase().trim();
    const preferredUsername = String(idClaims.preferred_username || "").toLowerCase().trim();
    const claimEmail = String(idClaims.email || "").toLowerCase().trim();

    // Always block B2B Guest / external UPNs even if preferred_username shadows a victim domain
    if (graphUserType === "guest" || graphUpn.includes("#ext#") || preferredUsername.includes("#ext#")) {
      console.error("❌ Blocked external or B2B guest Microsoft identity:", { tid: idClaims.tid, userType: graphUserType });
      res.redirect(`${authBasePath}?${inviteTokenParam}auth_error=unverified_email_domain`);
      return;
    }

    // Never allow idClaims.preferred_username to shadow an inconsistent Graph UPN
    const upnEmail = graphUpn || preferredUsername;
    const isNativeMsaDomain = /@(outlook|hotmail|live|msn)\.(com|co\.uk|[a-z]{2,3}(\.[a-z]{2})?)$/i.test(upnEmail);

    let email = "";
    if (isDomainVerified) {
      email = claimEmail || upnEmail;
    } else if (idClaims.tid === MSA_TENANT_ID) {
      if (upnEmail && isNativeMsaDomain) {
        email = upnEmail;
      }
    } else if (
      idClaims.xms_edov === undefined &&
      graphUpn &&
      (!preferredUsername || preferredUsername === graphUpn) &&
      (!claimEmail || claimEmail === graphUpn)
    ) {
      email = graphUpn;
    }

    if (!email || !email.includes("@")) {
      console.error("❌ Unverified or missing email in Microsoft profile:", { tid: idClaims.tid, xms_edov: idClaims.xms_edov });
      res.redirect(`${authBasePath}?${inviteTokenParam}auth_error=unverified_email_domain`);
      return;
    }

    const displayName = String(graphUser.displayName || email.split("@")[0]).trim();
    console.log(`🔑 Verified Microsoft OAuth login attempt for: ${email}`);

    const clientIp = getTrustedClientIp(req);

    // Explicit delegated setup invite handshake (never leaks into closed login flow)
    if (!isMobileFlow && statePayload?.intent === "invite") {
      if (!statePayload?.inviteTokenHash) {
        res.redirect(`/signup/invite?${inviteTokenParam}invite_error=invalid_token`);
        return;
      }
      const inviteRes = await completeOnboardingInviteOAuthCallback({
        email,
        name: displayName,
        provider: "Microsoft",
        inviteTokenHash: String(statePayload.inviteTokenHash),
        rawInviteToken,
        res,
        clientIp,
      });
      res.redirect(inviteRes.redirect || `/signup/invite?${inviteTokenParam}invite_error=failed`);
      return;
    }

    // Explicit self-serve signup handshake (/signup -> intent=signup)
    if (!isMobileFlow && statePayload?.intent === "signup") {
      const signupRl = await checkRateLimit("oauth-signup-ip", clientIp, 10, 3600);
      if (!signupRl.allowed) {
        res.redirect("/signup?auth_error=rate_limited");
        return;
      }
      let existingUser;
      try {
        existingUser = await getUserByEmail(email, null, getCanonicalAcSheetId(), true, { throwOnDirectoryError: true });
      } catch (dirErr) {
        console.warn("[microsoft/callback] signup directory lookup failed:", dirErr?.message || dirErr);
        res.redirect("/signup?auth_error=temporarily_unavailable");
        return;
      }
      if (existingUser) {
        if (existingUser.status === "Suspended") {
          res.redirect("/signup?auth_error=suspended");
          return;
        }
        const existingResult = await createSessionForVerifiedEmail(email, res, "Microsoft", undefined, clientIp);
        if (!existingResult.success) {
          res.redirect(`/signup?auth_error=unauthorized&email=${encodeURIComponent(email)}&provider=Microsoft`);
          return;
        }
        const pendingWs = await findInProgressSelfServeWorkspaceForUser(email).catch(() => null);
        if (pendingWs?.client_name) {
          res.redirect(`/pulse/onboarding?client=${encodeURIComponent(pendingWs.client_name)}`);
          return;
        }
        res.redirect("/signup?step=workspace");
        return;
      }
      mintSignupTicketCookie(res, { email, name: displayName, provider: "Microsoft" });
      res.redirect("/signup?step=workspace");
      return;
    }

    const result = await createSessionForVerifiedEmail(email, res, "Microsoft", undefined, clientIp);

    if (!result.success) {
      console.warn(`⛔ Access denied for Microsoft user ${email}:`, result.message);
      res.redirect(`${authBasePath}?auth_error=unauthorized&email=${encodeURIComponent(email)}&provider=Microsoft`);
      return;
    }

    console.log(`✅ Microsoft OAuth login successful for: ${email}`);

    const userRole = String(result.user?.role || "").trim();
    const isPulseOnly = userRole === "ClientUser" ||
      userRole === "Senior (Restricted)" ||
      Boolean(result.user?.isSenior) ||
      (!result.user?.isAdmin && userRole !== "ClientManager");

    const safeReturnTo = sanitizeAuthReturnTo(statePayload?.returnTo || "", { allowPma: !isPulseOnly });
    const destination = safeReturnTo || (isPulseOnly ? "/pulse" : "/pma");
    if (isMobileFlow) {
      const ticket = await issueMobileOAuthTicket({
        email,
        provider: "Microsoft",
        mobileChallenge: statePayload.mc,
        returnTo: destination,
      });
      res.redirect(
        isDirectNative
          ? `pulsedashboard://auth-callback?ticket=${encodeURIComponent(ticket)}`
          : `/mobile-auth-callback?ticket=${encodeURIComponent(ticket)}`
      );
      return;
    }
    res.redirect(destination);
    return;
  } catch (err) {
    console.error("❌ Microsoft OAuth callback exception:", err?.message || err);
    await recordApi500Event({
      status: 500,
      method: req.method || "GET",
      route: req.url || "/api/auth/oauth/microsoft/callback",
      action: "oauth_callback",
      error: err?.message || "Microsoft OAuth callback failed",
      role: "OAuthCallback",
    }).catch(() => {});
    res.redirect(`${authBasePath}?${inviteTokenParam}auth_error=oauth_callback_failed`);
    return;
  }
}
