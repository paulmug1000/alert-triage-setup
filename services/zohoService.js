/**
 * ============================================================================
 * ZOHO CRM OAUTH 2.0 & API SERVICE
 * ============================================================================
 *
 * Handles Zoho CRM multi-datacenter OAuth 2.0 authorization code flow,
 * token refreshes, SSRF domain validation, and organisation/user resolution.
 */

const DEFAULT_ZOHO_ACCOUNTS_URL = "https://accounts.zoho.com";
const DEFAULT_ZOHO_API_DOMAIN = "https://www.zohoapis.com";
const ZOHO_ACCOUNTS_HOST_RE = /^https:\/\/accounts\.(?:zoho\.(?:com|eu|in|com\.au|jp|ca|sa|uk|ae|sg|com\.cn)|zohocloud\.ca)$/i;
const ZOHO_API_HOST_RE = /^https:\/\/(?:www\.)?(?:zohoapis\.(?:com|eu|in|com\.au|jp|ca|sa|uk|co\.uk|ae|sg|com\.cn)|zohocloud\.ca)$/i;
const ZOHO_OAUTH_SCOPES =
  "ZohoCRM.modules.deals.READ,ZohoCRM.modules.accounts.READ,ZohoCRM.settings.fields.READ,ZohoCRM.settings.layouts.READ,ZohoCRM.settings.pipeline.READ,ZohoCRM.org.READ,ZohoCRM.users.READ";

export const ZOHO_DATACENTER_SERVERS = Object.freeze({
  uk: "https://accounts.zoho.uk",
  eu: "https://accounts.zoho.eu",
  us: "https://accounts.zoho.com",
  com: "https://accounts.zoho.com",
  au: "https://accounts.zoho.com.au",
  ca: "https://accounts.zohocloud.ca",
  in: "https://accounts.zoho.in",
  ae: "https://accounts.zoho.ae",
  sg: "https://accounts.zoho.sg",
  jp: "https://accounts.zoho.jp",
  sa: "https://accounts.zoho.sa",
  cn: "https://accounts.zoho.com.cn",
});

const ZOHO_PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export function resolveZohoAccountsServerFromRegion(dcOrUrl = "") {
  const raw = String(dcOrUrl || "").trim();
  if (!raw) {
    return assertValidZohoAccountsServer("");
  }
  const key = raw.toLowerCase();
  if (ZOHO_PROTO_KEYS.has(key)) {
    throw new Error("Invalid Zoho region.");
  }
  if (Object.prototype.hasOwnProperty.call(ZOHO_DATACENTER_SERVERS, key)) {
    return ZOHO_DATACENTER_SERVERS[key];
  }
  return assertValidZohoAccountsServer(raw);
}

export function assertValidZohoAccountsServer(url = "") {
  const clean = String(url || "").trim().replace(/\/+$/, "");
  if (!clean) {
    const envClean = String(process.env.ZOHO_ACCOUNTS_URL || "").trim().replace(/\/+$/, "");
    if (envClean) {
      if (!ZOHO_ACCOUNTS_HOST_RE.test(envClean)) {
        throw new Error("Invalid Zoho accounts server domain.");
      }
      return envClean;
    }
    return DEFAULT_ZOHO_ACCOUNTS_URL;
  }
  if (!ZOHO_ACCOUNTS_HOST_RE.test(clean)) {
    throw new Error("Invalid Zoho accounts server domain.");
  }
  return clean;
}

export function assertValidZohoApiDomain(url = "") {
  const clean = String(url || "").trim().replace(/\/+$/, "");
  if (!clean) return DEFAULT_ZOHO_API_DOMAIN;
  if (!ZOHO_API_HOST_RE.test(clean)) {
    throw new Error("Invalid Zoho API domain.");
  }
  return clean;
}

export function getZohoCredentials(customClientId, customClientSecret) {
  const clientId = customClientId || process.env.ZOHO_CLIENT_ID;
  const clientSecret = customClientSecret || process.env.ZOHO_CLIENT_SECRET;

  return { clientId: clientId || "", clientSecret: clientSecret || "" };
}

export function buildZohoAuthUrl({ redirectUri, state, dc = "", accountsServer = "", customClientId = undefined }) {
  const { clientId } = getZohoCredentials(customClientId);
  if (!clientId) {
    throw new Error("Zoho CRM OAuth client ID missing (ZOHO_CLIENT_ID not set).");
  }

  const accountsBase = resolveZohoAccountsServerFromRegion(dc || accountsServer);
  const url = new URL(`${accountsBase}/oauth/v2/auth`);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("scope", ZOHO_OAUTH_SCOPES);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("access_type", "offline");
  url.searchParams.set("prompt", "consent");
  url.searchParams.set("state", state);

  return url.toString();
}

export async function exchangeZohoCodeForTokens({
  code,
  redirectUri,
  accountsServer = "",
  customClientId = undefined,
  customClientSecret = undefined,
}) {
  const { clientId, clientSecret } = getZohoCredentials(customClientId, customClientSecret);
  if (!clientId || !clientSecret) {
    throw new Error("Zoho CRM OAuth credentials missing (ZOHO_CLIENT_ID / ZOHO_CLIENT_SECRET not set).");
  }

  const safeAccounts = assertValidZohoAccountsServer(accountsServer);
  const bodyParams = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: clientId,
    client_secret: clientSecret,
    redirect_uri: redirectUri,
    code,
  });

  const res = await fetch(`${safeAccounts}/oauth/v2/token`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: bodyParams.toString(),
    redirect: "manual",
  });
  if (res.status >= 300 && res.status < 400) {
    throw new Error("Zoho CRM OAuth endpoint returned an unexpected redirect.");
  }

  const data = await res.json();
  if (!res.ok || data?.error || !data?.access_token) {
    const errorMsg = data?.error_description || data?.error || data?.message || JSON.stringify(data);
    throw new Error(`Zoho CRM token exchange failed: ${errorMsg}`);
  }

  const safeApiDomain = assertValidZohoApiDomain(data.api_domain || "");
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token || "",
    tokenType: "Zoho-oauthtoken",
    expiresIn: Number(data.expires_in) || 3600,
    scope: data.scope || "",
    apiDomain: safeApiDomain,
    accountsServer: safeAccounts,
  };
}

export async function refreshZohoTokens(
  refreshToken,
  accountsServer = "",
  customClientId = undefined,
  customClientSecret = undefined
) {
  const { clientId, clientSecret } = getZohoCredentials(customClientId, customClientSecret);
  if (!clientId || !clientSecret) {
    throw new Error("Zoho CRM OAuth credentials missing for refresh (ZOHO_CLIENT_ID / ZOHO_CLIENT_SECRET not set).");
  }

  const safeAccounts = assertValidZohoAccountsServer(accountsServer);
  const bodyParams = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    client_id: clientId,
    client_secret: clientSecret,
  });

  const res = await fetch(`${safeAccounts}/oauth/v2/token`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: bodyParams.toString(),
    redirect: "manual",
  });
  if (res.status >= 300 && res.status < 400) {
    throw new Error("Zoho CRM OAuth endpoint returned an unexpected redirect.");
  }

  const data = await res.json();
  if (!res.ok || data?.error || !data?.access_token) {
    const errorMsg = data?.error_description || data?.error || data?.message || JSON.stringify(data);
    throw new Error(`Zoho CRM token refresh failed: ${errorMsg}`);
  }

  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token || refreshToken,
    expiresIn: Number(data.expires_in) || 3600,
  };
}

export async function getZohoAccountInfo(accessToken, apiDomain = "") {
  if (!accessToken) return null;

  try {
    const safeApiDomain = assertValidZohoApiDomain(apiDomain);
    const cleanToken = String(accessToken).replace(/^(?:Zoho-oauthtoken|Bearer)\s+/i, "");
    const headers = {
      Authorization: `Zoho-oauthtoken ${cleanToken}`,
      Accept: "application/json",
    };

    const orgRes = await fetch(`${safeApiDomain}/crm/v7/org`, {
      headers,
      redirect: "manual",
    });
    if (orgRes.status >= 300 && orgRes.status < 400) {
      throw new Error("Zoho CRM API returned an unexpected redirect.");
    }
    let orgData = null;
    if (orgRes.ok) {
      const oJson = await orgRes.json();
      orgData = Array.isArray(oJson?.org) ? oJson.org[0] : null;
    }

    const userRes = await fetch(`${safeApiDomain}/crm/v7/users?type=CurrentUser`, {
      headers,
      redirect: "manual",
    });
    if (userRes.status >= 300 && userRes.status < 400) {
      throw new Error("Zoho CRM API returned an unexpected redirect.");
    }
    let userData = null;
    if (userRes.ok) {
      const uJson = await userRes.json();
      userData = Array.isArray(uJson?.users) ? uJson.users[0] : null;
    }

    if (!orgRes.ok && !userRes.ok) {
      return null;
    }

    return {
      organizationName: orgData?.company_name || "",
      organizationId: orgData?.id ? String(orgData.id) : "",
      userName: userData?.full_name || "",
      userEmail: userData?.email || "",
      apiDomain: safeApiDomain,
    };
  } catch (err) {
    console.warn("getZohoAccountInfo warning:", err.message);
    return null;
  }
}
