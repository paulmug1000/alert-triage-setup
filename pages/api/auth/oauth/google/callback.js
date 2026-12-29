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

  const { code, error, state } = req.query;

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
    console.warn("⚠️ Google OAuth state or PKCE verifier mismatch/missing (potential CSRF attempt)");
    res.redirect(`${authBasePath}?${inviteTokenParam}auth_error=state_mismatch`);
    return;
  }

  if (error) {
    console.warn("⚠️ Google OAuth error:", String(error));
    res.redirect(`${authBasePath}?${inviteTokenParam}auth_error=oauth_denied`);
    return;
  }

  if (!code) {
    res.redirect(`${authBasePath}?${inviteTokenParam}auth_error=missing_code`);
    return;
  }

  const clientId = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    console.error("❌ Missing GOOGLE_CLIENT_ID or GOOGLE_CLIENT_SECRET in environment");
    res.redirect(`${authBasePath}?${inviteTokenParam}auth_error=server_configuration_error`);
    return;
  }

  const redirectUri = `${proto}://${host}/api/auth/oauth/google/callback`;

  try {
    const tokenPayload = {
      code: String(code),
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: redirectUri,
      grant_type: "authorization_code",
      code_verifier: codeVerifier
    };

    const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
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
      console.error("❌ Google token exchange failed:", {
        status: tokenRes.status,
        error: tokenData?.error,
        error_description: tokenData?.error_description
      });
      res.redirect(`${authBasePath}?${inviteTokenParam}auth_error=token_exchange_failed`);
      return;
    }

    // Strictly verify OIDC id_token claims, nonce, and issuer returned by Google
    if (!tokenData.id_token) {
      res.redirect(`${authBasePath}?${inviteTokenParam}auth_error=invalid_identity_token`);
      return;
    }
    let idClaims = null;
    try {
      const parts = String(tokenData.id_token).split(".");
      if (parts.length !== 3) {
        res.redirect(`${authBasePath}?${inviteTokenParam}auth_error=invalid_identity_token`);
        return;
      }
      idClaims = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
      const validIssuer =
        idClaims?.iss === "https://accounts.google.com" ||
        idClaims?.iss === "accounts.google.com";
      if (
        !idClaims ||
        typeof idClaims !== "object" ||
        idClaims.aud !== clientId ||
        !validIssuer ||
        typeof idClaims.exp !== "number" ||
        idClaims.exp * 1000 <= Date.now() ||
        !cookieNonce ||
        !idClaims.nonce ||
        !safeCompareSecret(String(idClaims.nonce), String(cookieNonce))
      ) {
        res.redirect(`${authBasePath}?${inviteTokenParam}auth_error=invalid_identity_token`);
        return;
      }
    } catch {
      res.redirect(`${authBasePath}?${inviteTokenParam}auth_error=invalid_identity_token`);
      return;
    }

    const userRes = await fetch("https://www.googleapis.com/oauth2/v3/userinfo", {
      headers: { Authorization: `Bearer ${tokenData.access_token}` },
      redirect: "manual",
    });
    if (userRes.status >= 300 && userRes.status < 400) {
      res.redirect(`${authBasePath}?${inviteTokenParam}auth_error=failed_to_fetch_user_profile`);
      return;
    }

    const userData = await userRes.json();
    if (
      !userRes.ok ||
      !userData.email ||
      userData.email_verified !== true ||
      (idClaims.sub && userData.sub && idClaims.sub !== userData.sub)
    ) {
      console.error("❌ Failed to fetch verified Google userinfo:", { status: userRes.status, verified: userData?.email_verified });
      res.redirect(`${authBasePath}?${inviteTokenParam}auth_error=failed_to_fetch_user_profile`);
      return;
    }

    const email = userData.email.toLowerCase().trim();
    const displayName = String(userData.name || email.split("@")[0]).trim();
    console.log(`🔑 Verified Google OAuth login attempt for: ${email}`);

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
        provider: "Google",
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
        console.warn("[google/callback] signup directory lookup failed:", dirErr?.message || dirErr);
        res.redirect("/signup?auth_error=temporarily_unavailable");
        return;
      }
      if (existingUser) {
        if (existingUser.status === "Suspended") {
          res.redirect("/signup?auth_error=suspended");
          return;
        }
        const existingResult = await createSessionForVerifiedEmail(email, res, "Google", undefined, clientIp);
        if (!existingResult.success) {
          res.redirect(`/signup?auth_error=unauthorized&email=${encodeURIComponent(email)}&provider=Google`);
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
      mintSignupTicketCookie(res, { email, name: displayName, provider: "Google" });
      res.redirect("/signup?step=workspace");
      return;
    }

    const result = await createSessionForVerifiedEmail(email, res, "Google", undefined, clientIp);

    if (!result.success) {
      console.warn(`⛔ Access denied for Google user ${email}:`, result.message);
      res.redirect(`${authBasePath}?auth_error=unauthorized&email=${encodeURIComponent(email)}&provider=Google`);
      return;
    }

    console.log(`✅ Google OAuth login successful for: ${email}`);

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
        provider: "Google",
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
    console.error("❌ Google OAuth callback exception:", err?.message || err);
    await recordApi500Event({
      status: 500,
      method: req.method || "GET",
      route: req.url || "/api/auth/oauth/google/callback",
      action: "oauth_callback",
      error: err?.message || "Google OAuth callback failed",
      role: "OAuthCallback",
    }).catch(() => {});
    res.redirect(`${authBasePath}?${inviteTokenParam}auth_error=oauth_callback_failed`);
    return;
  }
}
