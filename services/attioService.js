/**
 * ============================================================================
 * ATTIO CRM OAUTH 2.0 & API SERVICE
 * ============================================================================
 *
 * Handles Attio OAuth 2.0 authorization code flow, token refreshes, and workspace resolution.
 */

const ATTIO_AUTH_URL = "https://app.attio.com/authorize";
const ATTIO_TOKEN_URL = "https://app.attio.com/oauth/token";
const ATTIO_API_BASE = "https://api.attio.com/v2";

export function getAttioCredentials(customClientId, customClientSecret) {
  const clientId = customClientId || process.env.ATTIO_CLIENT_ID;
  const clientSecret = customClientSecret || process.env.ATTIO_CLIENT_SECRET;

  return { clientId: clientId || "", clientSecret: clientSecret || "" };
}

export function buildAttioAuthUrl({ redirectUri, state, customClientId = undefined }) {
  const { clientId } = getAttioCredentials(customClientId);
  if (!clientId) {
    throw new Error("Attio OAuth client ID missing (ATTIO_CLIENT_ID not set).");
  }

  const url = new URL(ATTIO_AUTH_URL);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("state", state);

  const scopes = String(process.env.ATTIO_OAUTH_SCOPES || "").trim();
  if (scopes) {
    url.searchParams.set("scope", scopes);
  }

  return url.toString();
}

export async function exchangeAttioCodeForTokens({ code, redirectUri, customClientId = undefined, customClientSecret = undefined }) {
  const { clientId, clientSecret } = getAttioCredentials(customClientId, customClientSecret);
  if (!clientId || !clientSecret) {
    throw new Error("Attio OAuth credentials missing (ATTIO_CLIENT_ID / ATTIO_CLIENT_SECRET not set).");
  }

  const bodyParams = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: clientId,
    client_secret: clientSecret,
    code,
    redirect_uri: redirectUri,
  });

  const res = await fetch(ATTIO_TOKEN_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: bodyParams.toString(),
    redirect: "manual",
  });
  if (res.status >= 300 && res.status < 400) {
    throw new Error("Attio OAuth endpoint returned an unexpected redirect.");
  }

  const rawText = await res.text();
  let data = {};
  try {
    data = rawText ? JSON.parse(rawText) : {};
  } catch {
    data = {};
  }
  if (!res.ok) {
    const errorMsg = data.message || data.error_description || data.error || rawText.slice(0, 200) || `HTTP ${res.status}`;
    const err = new Error(`Attio token exchange failed (HTTP ${res.status}): ${errorMsg}`);
    err.status = res.status;
    throw err;
  }

  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token || "",
    tokenType: data.token_type || "Bearer",
    expiresIn: Number(data.expires_in) || 315360000,
    scope: data.scope || "",
  };
}

export async function refreshAttioTokens(refreshToken, customClientId = undefined, customClientSecret = undefined) {
  const { clientId, clientSecret } = getAttioCredentials(customClientId, customClientSecret);
  if (!clientId || !clientSecret) {
    throw new Error("Attio OAuth credentials missing for refresh (ATTIO_CLIENT_ID / ATTIO_CLIENT_SECRET not set).");
  }

  const bodyParams = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    client_id: clientId,
    client_secret: clientSecret,
  });

  const res = await fetch(ATTIO_TOKEN_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: bodyParams.toString(),
    redirect: "manual",
  });
  if (res.status >= 300 && res.status < 400) {
    throw new Error("Attio OAuth endpoint returned an unexpected redirect.");
  }

  const rawText = await res.text();
  let data = {};
  try {
    data = rawText ? JSON.parse(rawText) : {};
  } catch {
    data = {};
  }
  if (!res.ok) {
    const errorMsg = data.message || data.error_description || data.error || rawText.slice(0, 200) || `HTTP ${res.status}`;
    const err = new Error(`Attio token refresh failed (HTTP ${res.status}): ${errorMsg}`);
    err.status = res.status;
    throw err;
  }

  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token || refreshToken,
    expiresIn: Number(data.expires_in) || 315360000,
  };
}

export async function getAttioWorkspaceInfo(accessToken) {
  if (!accessToken) return null;

  try {
    const cleanToken = accessToken.startsWith("Bearer ") ? accessToken : `Bearer ${accessToken}`;
    const res = await fetch(`${ATTIO_API_BASE}/self`, {
      headers: {
        Authorization: cleanToken,
        Accept: "application/json",
      },
      redirect: "manual",
    });
    if (res.status >= 300 && res.status < 400) {
      throw new Error("Attio API returned an unexpected redirect.");
    }
    if (!res.ok) return null;

    const data = await res.json();
    if (data?.active === false) return null;

    return {
      workspaceId: data?.workspace_id || "",
      workspaceName: data?.workspace_name || "",
      workspaceSlug: data?.workspace_slug || "",
      authorizedByMemberId: data?.authorized_by_workspace_member_id || "",
    };
  } catch (err) {
    console.warn("getAttioWorkspaceInfo warning:", err.message);
    return null;
  }
}
