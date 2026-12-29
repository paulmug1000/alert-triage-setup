import crypto from "crypto";
import { createSignedOAuthState, getTrustedClientIp, checkRateLimit } from "../../../../services/authService";
import { resolveCanonicalOAuthHost } from "../../../../utils/helpers";
import { sanitizeAuthReturnTo } from "../../../../utils/portalUrlState";
import { installApi500TelemetryHook } from "../../../../services/apiErrorTelemetryService";

export default async function handler(req, res) {
  installApi500TelemetryHook(req, res);
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return res.status(405).json({ error: "Method not allowed" });
  }
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
  const rl = await checkRateLimit("oauth-init", getTrustedClientIp(req), 30, 60);
  if (!rl.allowed) {
    return res.status(429).json({ error: "Too many sign-in attempts. Please retry shortly." });
  }

  const clientId = process.env.AZURE_CLIENT_ID;
  if (!clientId) {
    console.error("Microsoft OAuth SSO error: Missing AZURE_CLIENT_ID environment variable");
    return res.status(500).json({ error: "Single sign-on is temporarily unavailable." });
  }

  const { host, proto } = resolveCanonicalOAuthHost(req);
  const redirectUri = `${proto}://${host}/api/auth/oauth/microsoft/callback`;

  // Standard Microsoft Entra ID OpenID Connect & Graph user identity scopes
  const scopes = ["openid", "email", "profile", "User.Read"].join(" ");

  // Generate cryptographic anti-CSRF nonce and PKCE verifier (RFC 7636)
  const nonce = crypto.randomBytes(16).toString("hex");
  const codeVerifier = crypto.randomBytes(32).toString("base64url");
  const codeChallenge = crypto
    .createHash("sha256")
    .update(codeVerifier)
    .digest("base64url");

  const returnTo = sanitizeAuthReturnTo(typeof req.query?.next === "string" ? req.query.next : "", { allowPma: true });
  const isMobile = req.query?.mobile === "1";
  const isDirect = req.query?.direct === "1";
  const mc =
    typeof req.query?.mc === "string" && /^[A-Za-z0-9_-]{43,128}$/.test(req.query.mc)
      ? req.query.mc
      : "";
  const rawIntent = typeof req.query?.intent === "string" ? req.query.intent.trim().toLowerCase() : "";
  const intent = rawIntent === "signup" || rawIntent === "invite" ? rawIntent : "";
  const rawInviteToken = typeof req.query?.invite_token === "string" ? req.query.invite_token.trim().toLowerCase() : "";
  if (intent === "invite" && !isMobile && !/^[a-f0-9]{64}$/.test(rawInviteToken)) {
    res.redirect("/signup/invite?invite_error=invalid_token");
    return;
  }
  const inviteTokenHash =
    intent === "invite" && /^[a-f0-9]{64}$/.test(rawInviteToken)
      ? crypto.createHash("sha256").update(rawInviteToken, "utf8").digest("hex")
      : "";
  const signedState = createSignedOAuthState({
    nonce,
    ...(returnTo ? { returnTo } : {}),
    ...(intent && !isMobile ? { intent } : {}),
    ...(inviteTokenHash && !isMobile ? { inviteTokenHash, inviteRawToken: rawInviteToken } : {}),
    ...(isMobile && mc ? { mobile: true, mc, ...(isDirect ? { direct: true } : {}) } : {}),
  });

  const useSecureCookie = proto === "https";
  res.setHeader("Set-Cookie", [
    `pma_oauth_nonce=${nonce}; Path=/api/auth/oauth; HttpOnly; SameSite=Lax; Max-Age=900${useSecureCookie ? "; Secure" : ""}`,
    `pma_oauth_verifier=${codeVerifier}; Path=/api/auth/oauth; HttpOnly; SameSite=Lax; Max-Age=900${useSecureCookie ? "; Secure" : ""}`
  ]);

  const authUrl = new URL("https://login.microsoftonline.com/common/oauth2/v2.0/authorize");
  authUrl.searchParams.set("client_id", clientId);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("redirect_uri", redirectUri);
  authUrl.searchParams.set("response_mode", "query");
  authUrl.searchParams.set("scope", scopes);
  authUrl.searchParams.set("prompt", "select_account");
  authUrl.searchParams.set("nonce", nonce);
  authUrl.searchParams.set("code_challenge", codeChallenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  authUrl.searchParams.set("state", signedState);

  res.redirect(authUrl.toString());
  return;
}
