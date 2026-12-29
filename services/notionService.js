/**
 * ============================================================================
 * NOTION OAUTH 2.0 & API SERVICE
 * ============================================================================
 *
 * Handles Notion public OAuth 2.0 authorization code flow (Basic Auth token
 * exchange), token refreshes, and workspace verification.
 */

const NOTION_AUTH_URL = "https://api.notion.com/v1/oauth/authorize";
const NOTION_TOKEN_URL = "https://api.notion.com/v1/oauth/token";
const NOTION_API_BASE = "https://api.notion.com/v1";
export const NOTION_API_VERSION = "2022-06-28";

export function getNotionCredentials(customClientId, customClientSecret) {
  const clientId = customClientId || process.env.NOTION_CLIENT_ID;
  const clientSecret = customClientSecret || process.env.NOTION_CLIENT_SECRET;

  return { clientId: clientId || "", clientSecret: clientSecret || "" };
}

export function buildNotionAuthUrl({ redirectUri, state, customClientId = undefined }) {
  const { clientId } = getNotionCredentials(customClientId);
  if (!clientId) {
    throw new Error("Notion OAuth client ID missing (NOTION_CLIENT_ID not set).");
  }

  const url = new URL(NOTION_AUTH_URL);
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("owner", "user");
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("state", state);

  return url.toString();
}

export async function exchangeNotionCodeForTokens({ code, redirectUri, customClientId = undefined, customClientSecret = undefined }) {
  const { clientId, clientSecret } = getNotionCredentials(customClientId, customClientSecret);
  if (!clientId || !clientSecret) {
    throw new Error("Notion OAuth credentials missing (NOTION_CLIENT_ID / NOTION_CLIENT_SECRET not set).");
  }

  const basicAuth = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");
  const res = await fetch(NOTION_TOKEN_URL, {
    method: "POST",
    headers: {
      Authorization: `Basic ${basicAuth}`,
      "Content-Type": "application/json",
      Accept: "application/json",
      "Notion-Version": NOTION_API_VERSION,
    },
    body: JSON.stringify({
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
    }),
    redirect: "manual",
  });
  if (res.status >= 300 && res.status < 400) {
    throw new Error("Notion OAuth endpoint returned an unexpected redirect.");
  }

  const data = await res.json();
  if (!res.ok) {
    const errorMsg = data.message || data.error_description || data.error || JSON.stringify(data);
    throw new Error(`Notion token exchange failed: ${errorMsg}`);
  }

  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token || "",
    tokenType: data.token_type || "Bearer",
    expiresIn: Number(data.expires_in) || (data.refresh_token ? 3600 : 315360000),
    workspaceId: data.workspace_id || "",
    workspaceName: data.workspace_name || "",
    botId: data.bot_id || "",
    userName: data.owner?.user?.name || "",
    userEmail: data.owner?.user?.person?.email || "",
  };
}

export async function refreshNotionTokens(refreshToken, customClientId = undefined, customClientSecret = undefined) {
  const { clientId, clientSecret } = getNotionCredentials(customClientId, customClientSecret);
  if (!clientId || !clientSecret) {
    throw new Error("Notion OAuth credentials missing for refresh (NOTION_CLIENT_ID / NOTION_CLIENT_SECRET not set).");
  }

  const basicAuth = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");
  const res = await fetch(NOTION_TOKEN_URL, {
    method: "POST",
    headers: {
      Authorization: `Basic ${basicAuth}`,
      "Content-Type": "application/json",
      Accept: "application/json",
      "Notion-Version": NOTION_API_VERSION,
    },
    body: JSON.stringify({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
    }),
    redirect: "manual",
  });
  if (res.status >= 300 && res.status < 400) {
    throw new Error("Notion OAuth endpoint returned an unexpected redirect.");
  }

  const data = await res.json();
  if (!res.ok) {
    const errorMsg = data.message || data.error_description || data.error || JSON.stringify(data);
    throw new Error(`Notion token refresh failed: ${errorMsg}`);
  }

  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token || refreshToken,
    expiresIn: Number(data.expires_in) || 3600,
  };
}

export async function getNotionWorkspaceInfo(accessToken, initialMeta = null) {
  if (!accessToken) return null;

  try {
    const cleanToken = accessToken.startsWith("Bearer ") ? accessToken : `Bearer ${accessToken}`;
    const res = await fetch(`${NOTION_API_BASE}/users/me`, {
      headers: {
        Authorization: cleanToken,
        Accept: "application/json",
        "Notion-Version": NOTION_API_VERSION,
      },
      redirect: "manual",
    });
    if (res.status >= 300 && res.status < 400) {
      throw new Error("Notion API returned an unexpected redirect.");
    }
    if (!res.ok) return null;

    const me = await res.json();
    const ownerUser = me?.bot?.owner?.user || null;

    return {
      workspaceId: initialMeta?.workspaceId || "",
      workspaceName: me?.bot?.workspace_name || initialMeta?.workspaceName || "",
      botId: me?.id || initialMeta?.botId || "",
      userName: ownerUser?.name || initialMeta?.userName || me?.name || "",
      userEmail: ownerUser?.person?.email || initialMeta?.userEmail || "",
    };
  } catch (err) {
    console.warn("getNotionWorkspaceInfo warning:", err.message);
    return null;
  }
}
