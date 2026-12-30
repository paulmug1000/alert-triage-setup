/**
 * ============================================================================
 * ASANA OAUTH 2.0 & API SERVICE
 * ============================================================================
 *
 * Handles Asana OAuth 2.0 authorization code flow, token refreshes, and
 * user/workspace resolution.
 */

const ASANA_AUTH_URL = "https://app.asana.com/-/oauth_authorize";
const ASANA_TOKEN_URL = "https://app.asana.com/-/oauth_token";
const ASANA_API_BASE = "https://app.asana.com/api/1.0";
export const ASANA_OAUTH_SCOPES = "custom_fields:read projects:read tasks:read users:read workspaces:read";

export function getAsanaCredentials(customClientId, customClientSecret) {
  const clientId = customClientId || process.env.ASANA_CLIENT_ID;
  const clientSecret = customClientSecret || process.env.ASANA_CLIENT_SECRET;

  return { clientId: clientId || "", clientSecret: clientSecret || "" };
}

export function buildAsanaAuthUrl({ redirectUri, state, customClientId = undefined }) {
  const { clientId } = getAsanaCredentials(customClientId);
  if (!clientId) {
    throw new Error("Asana OAuth client ID missing (ASANA_CLIENT_ID not set).");
  }

  const url = new URL(ASANA_AUTH_URL);
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("state", state);

  const scopes = String(process.env.ASANA_OAUTH_SCOPES || ASANA_OAUTH_SCOPES).trim();
  if (scopes) {
    url.searchParams.set("scope", scopes);
  }

  return url.toString();
}

export async function exchangeAsanaCodeForTokens({ code, redirectUri, customClientId = undefined, customClientSecret = undefined }) {
  const { clientId, clientSecret } = getAsanaCredentials(customClientId, customClientSecret);
  if (!clientId || !clientSecret) {
    throw new Error("Asana OAuth credentials missing (ASANA_CLIENT_ID / ASANA_CLIENT_SECRET not set).");
  }

  const bodyParams = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: clientId,
    client_secret: clientSecret,
    redirect_uri: redirectUri,
    code,
  });

  const res = await fetch(ASANA_TOKEN_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: bodyParams.toString(),
    redirect: "manual",
  });
  if (res.status >= 300 && res.status < 400) {
    throw new Error("Asana OAuth endpoint returned an unexpected redirect.");
  }

  const rawText = await res.text();
  let data = {};
  try {
    data = rawText ? JSON.parse(rawText) : {};
  } catch {
    data = {};
  }
  if (!res.ok) {
    const errorMsg = data.error_description || data.error || data.message || rawText.slice(0, 200) || `HTTP ${res.status}`;
    const err = new Error(`Asana token exchange failed (HTTP ${res.status}): ${errorMsg}`);
    err.status = res.status;
    throw err;
  }

  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token || "",
    tokenType: data.token_type || "Bearer",
    expiresIn: Number(data.expires_in) || 3600,
  };
}

export async function refreshAsanaTokens(refreshToken, customClientId = undefined, customClientSecret = undefined) {
  const { clientId, clientSecret } = getAsanaCredentials(customClientId, customClientSecret);
  if (!clientId || !clientSecret) {
    throw new Error("Asana OAuth credentials missing for refresh (ASANA_CLIENT_ID / ASANA_CLIENT_SECRET not set).");
  }

  const bodyParams = new URLSearchParams({
    grant_type: "refresh_token",
    client_id: clientId,
    client_secret: clientSecret,
    refresh_token: refreshToken,
  });

  const res = await fetch(ASANA_TOKEN_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: bodyParams.toString(),
    redirect: "manual",
  });
  if (res.status >= 300 && res.status < 400) {
    throw new Error("Asana OAuth endpoint returned an unexpected redirect.");
  }

  const rawText = await res.text();
  let data = {};
  try {
    data = rawText ? JSON.parse(rawText) : {};
  } catch {
    data = {};
  }
  if (!res.ok) {
    const errorMsg = data.error_description || data.error || data.message || rawText.slice(0, 200) || `HTTP ${res.status}`;
    const err = new Error(`Asana token refresh failed (HTTP ${res.status}): ${errorMsg}`);
    err.status = res.status;
    throw err;
  }

  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token || refreshToken,
    expiresIn: Number(data.expires_in) || 3600,
  };
}

export async function getAsanaAccountInfo(accessToken) {
  if (!accessToken) return null;

  try {
    const cleanToken = accessToken.startsWith("Bearer ") ? accessToken : `Bearer ${accessToken}`;
    const res = await fetch(`${ASANA_API_BASE}/users/me`, {
      headers: {
        Authorization: cleanToken,
        Accept: "application/json",
      },
      redirect: "manual",
    });
    if (res.status >= 300 && res.status < 400) {
      throw new Error("Asana API returned an unexpected redirect.");
    }
    if (!res.ok) return null;

    const data = await res.json();
    const me = data?.data;

    return {
      userId: me?.gid || "",
      userName: me?.name || "",
      userEmail: me?.email || "",
      workspaceId: me?.workspaces?.[0]?.gid || "",
      workspaceName: me?.workspaces?.[0]?.name || "",
    };
  } catch (err) {
    console.warn("getAsanaAccountInfo warning:", err.message);
    return null;
  }
}
