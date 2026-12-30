/**
 * ============================================================================
 * AIRTABLE OAUTH 2.0 (PKCE) & API SERVICE
 * ============================================================================
 *
 * Handles Airtable OAuth 2.0 PKCE authorization code flow, rotating refresh
 * tokens, and user/base resolution.
 */

const AIRTABLE_AUTH_URL = "https://airtable.com/oauth2/v1/authorize";
const AIRTABLE_TOKEN_URL = "https://airtable.com/oauth2/v1/token";
const AIRTABLE_API_BASE = "https://api.airtable.com/v0";
const AIRTABLE_OAUTH_SCOPES = "data.records:read schema.bases:read user.email:read";

export function getAirtableCredentials(customClientId, customClientSecret) {
  const clientId = customClientId || process.env.AIRTABLE_CLIENT_ID;
  const clientSecret = customClientSecret || process.env.AIRTABLE_CLIENT_SECRET;

  return { clientId: clientId || "", clientSecret: clientSecret || "" };
}

export function buildAirtableAuthUrl({ redirectUri, state, codeChallenge, customClientId = undefined }) {
  const { clientId } = getAirtableCredentials(customClientId);
  if (!clientId) {
    throw new Error("Airtable OAuth client ID missing (AIRTABLE_CLIENT_ID not set).");
  }

  const url = new URL(AIRTABLE_AUTH_URL);
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", AIRTABLE_OAUTH_SCOPES);
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");

  return url.toString();
}

export async function exchangeAirtableCodeForTokens({
  code,
  redirectUri,
  codeVerifier,
  customClientId = undefined,
  customClientSecret = undefined,
}) {
  const { clientId, clientSecret } = getAirtableCredentials(customClientId, customClientSecret);
  if (!clientId || !clientSecret) {
    throw new Error("Airtable OAuth credentials missing (AIRTABLE_CLIENT_ID / AIRTABLE_CLIENT_SECRET not set).");
  }

  const basicAuth = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");
  const bodyParams = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: redirectUri,
    client_id: clientId,
    code_verifier: codeVerifier,
  });

  const res = await fetch(AIRTABLE_TOKEN_URL, {
    method: "POST",
    headers: {
      Authorization: `Basic ${basicAuth}`,
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: bodyParams.toString(),
    redirect: "manual",
  });
  if (res.status >= 300 && res.status < 400) {
    throw new Error("Airtable OAuth endpoint returned an unexpected redirect.");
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
    const err = new Error(`Airtable token exchange failed (HTTP ${res.status}): ${errorMsg}`);
    err.status = res.status;
    throw err;
  }

  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token || "",
    tokenType: data.token_type || "Bearer",
    expiresIn: Number(data.expires_in) || 3600,
    scope: data.scope || "",
  };
}

export async function refreshAirtableTokens(refreshToken, customClientId = undefined, customClientSecret = undefined) {
  const { clientId, clientSecret } = getAirtableCredentials(customClientId, customClientSecret);
  if (!clientId || !clientSecret) {
    throw new Error("Airtable OAuth credentials missing for refresh (AIRTABLE_CLIENT_ID / AIRTABLE_CLIENT_SECRET not set).");
  }

  const basicAuth = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");
  const bodyParams = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    client_id: clientId,
  });

  const res = await fetch(AIRTABLE_TOKEN_URL, {
    method: "POST",
    headers: {
      Authorization: `Basic ${basicAuth}`,
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: bodyParams.toString(),
    redirect: "manual",
  });
  if (res.status >= 300 && res.status < 400) {
    throw new Error("Airtable OAuth endpoint returned an unexpected redirect.");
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
    const err = new Error(`Airtable token refresh failed (HTTP ${res.status}): ${errorMsg}`);
    err.status = res.status;
    throw err;
  }

  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token || refreshToken,
    expiresIn: Number(data.expires_in) || 3600,
  };
}

export async function getAirtableAccountInfo(accessToken) {
  if (!accessToken) return null;

  try {
    const cleanToken = accessToken.startsWith("Bearer ") ? accessToken : `Bearer ${accessToken}`;
    const headers = {
      Authorization: cleanToken,
      Accept: "application/json",
    };

    const whoRes = await fetch(`${AIRTABLE_API_BASE}/meta/whoami`, {
      headers,
      redirect: "manual",
    });
    if (whoRes.status >= 300 && whoRes.status < 400) {
      throw new Error("Airtable API returned an unexpected redirect.");
    }
    if (!whoRes.ok) return null;
    const whoData = await whoRes.json();

    let bases = [];
    const basesRes = await fetch(`${AIRTABLE_API_BASE}/meta/bases`, {
      headers,
      redirect: "manual",
    });
    if (basesRes.status >= 300 && basesRes.status < 400) {
      throw new Error("Airtable API returned an unexpected redirect.");
    }
    if (basesRes.ok) {
      const bJson = await basesRes.json();
      bases = Array.isArray(bJson?.bases) ? bJson.bases : [];
    }

    return {
      userId: whoData?.id || "",
      userEmail: whoData?.email || "",
      baseId: bases[0]?.id || "",
      baseName: bases[0]?.name || "",
      basesCount: bases.length,
    };
  } catch (err) {
    console.warn("getAirtableAccountInfo warning:", err.message);
    return null;
  }
}
