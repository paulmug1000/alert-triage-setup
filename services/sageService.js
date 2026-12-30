/**
 * ============================================================================
 * SAGE BUSINESS CLOUD ACCOUNTING SERVICE - OAUTH 2.0 & API v3.1 WRAPPER
 * ============================================================================
 *
 * Server-only module handling Sage Business Cloud Accounting (API v3.1)
 * per-client OAuth 2.0 Authorization Code flow, short-lived 5-minute access
 * tokens (`SAGE_TOKEN_BUFFER_SECONDS = 60` + mandatory refresh-token rotation),
 * `X-Business` multi-business scoping, `$items`/`$next` pagination, resilient
 * `Retry-After` backoff with `redirect: "manual"` SSRF protection, and
 * normalized Business / Ledger Accounts / Bank Accounts / Bank Transactions /
 * Tax Reserve Inflows helpers.
 * ============================================================================
 */

import { defaultSleepMs } from "./nativeConnectorUtils.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/sageService.js must never run in browser code."
  );
}

export const SAGE_API_BASE_URL = "https://api.accounting.sage.com/v3.1";
export const SAGE_AUTH_URL = "https://www.sageone.com/oauth2/auth/central";
export const SAGE_TOKEN_URL = "https://oauth.accounting.sage.com/token";
/** Sage issues 300s (5 min) access tokens — buffer MUST stay < 300s to avoid thrashing. */
export const SAGE_TOKEN_BUFFER_SECONDS = 60;

const SAGE_BUSINESS_ID_RE = /^[a-zA-Z0-9_-]{4,64}$/;
const SAGE_RESOURCE_ID_RE = /^[a-zA-Z0-9_-]{1,80}$/;
const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;

function round2_(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

/**
 * Resolves Sage Business Cloud OAuth client credentials from environment variables.
 * @param {string} [customClientId]
 * @param {string} [customClientSecret]
 * @returns {{ clientId: string, clientSecret: string }}
 */
export function getSageCredentials(customClientId, customClientSecret) {
  const clientId = customClientId || process.env.SAGE_CLIENT_ID;
  const clientSecret = customClientSecret || process.env.SAGE_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    throw new Error(
      "Sage OAuth credentials missing (SAGE_CLIENT_ID / SAGE_CLIENT_SECRET not set)."
    );
  }
  return { clientId, clientSecret };
}

/**
 * Validates a Sage `X-Business` identifier (`Rule 15`).
 * @param {any} businessId
 * @returns {string}
 */
export function assertValidSageBusinessId(businessId) {
  const clean = String(businessId || "").trim();
  if (!SAGE_BUSINESS_ID_RE.test(clean)) {
    throw new Error("Invalid Sage business ID.");
  }
  return clean;
}

/**
 * Validates a Sage resource identifier (`Rule 15`).
 * @param {any} id
 * @returns {string}
 */
export function assertValidSageResourceId(id) {
  const clean = String(id || "").trim();
  if (!SAGE_RESOURCE_ID_RE.test(clean)) {
    throw new Error("Invalid Sage resource ID.");
  }
  return clean;
}

const SAGE_API_ORIGIN = "https://api.accounting.sage.com";

function buildSageUrl_(pathOrUrl) {
  const raw = String(pathOrUrl || "").trim();
  if (/^https:\/\//i.test(raw)) {
    let parsed;
    try {
      parsed = new URL(raw);
    } catch {
      throw new Error("Invalid Sage API URL.");
    }
    if (parsed.origin !== SAGE_API_ORIGIN || parsed.username || parsed.password) {
      throw new Error("Refusing Sage API request to untrusted origin.");
    }
    return parsed.toString();
  }
  const base = SAGE_API_BASE_URL.replace(/\/+$/, "");
  const rel = raw.startsWith("/") ? raw : `/${raw}`;
  return `${base}${rel}`;
}

function headersToPlainObject_(headersObj) {
  const out = Object.create(null);
  if (!headersObj) return out;
  if (typeof headersObj.forEach === "function") {
    headersObj.forEach((v, k) => {
      const low = String(k).toLowerCase();
      if (low === "__proto__" || low === "constructor" || low === "prototype") return;
      out[low] = String(v);
    });
  } else if (typeof headersObj === "object") {
    for (const [k, v] of Object.entries(headersObj)) {
      const low = String(k).toLowerCase();
      if (low === "__proto__" || low === "constructor" || low === "prototype") continue;
      out[low] = String(v);
    }
  }
  return out;
}

/**
 * Resilient Sage Business Cloud Accounting API v3.1 fetch wrapper.
 * Attaches `Accept: application/json`, optional `X-Business`, and `redirect: "manual"`.
 */
export async function fetchSageWithRetry_(
  pathOrUrl,
  init = {},
  {
    businessId = "",
    label = "Sage API",
    maxRetries = 3,
    maxTotalSleepMs = 65_000,
    fetchImpl = null,
    sleepImpl = null,
  } = {}
) {
  const doFetch = typeof fetchImpl === "function" ? fetchImpl : fetch;
  const sleep = typeof sleepImpl === "function" ? sleepImpl : defaultSleepMs;
  const maxBudgetMs = Math.max(0, Number(maxTotalSleepMs) || 65_000);
  const fullUrl = buildSageUrl_(pathOrUrl);

  const reqHeaders = {
    Accept: "application/json",
    ...(init.headers && typeof init.headers === "object" ? init.headers : {}),
  };
  const cleanBiz = String(businessId || "").trim();
  if (cleanBiz) {
    assertValidSageBusinessId(cleanBiz);
    if (!reqHeaders["X-Business"] && !reqHeaders["x-business"]) {
      reqHeaders["X-Business"] = cleanBiz;
    }
  }

  /** @type {RequestInit} */
  const reqInit = {
    method: init.method || "GET",
    ...init,
    headers: reqHeaders,
    redirect: "manual",
  };

  let totalSleptMs = 0;
  let lastResp = null;
  let lastErr = null;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    lastErr = null;
    try {
      const res = await doFetch(fullUrl, reqInit);
      const status = Number(res?.status || 0);
      const statusText = String(res?.statusText || "");
      const hdrObj = headersToPlainObject_(res?.headers);
      let rawText = "";
      let parsedJson = null;

      if (typeof res?.text === "function") {
        rawText = await res.text();
        if (rawText) {
          try {
            parsedJson = JSON.parse(rawText);
          } catch {
            parsedJson = null;
          }
        }
      } else if (typeof res?.json === "function") {
        parsedJson = await res.json().catch(() => null);
        rawText = parsedJson ? JSON.stringify(parsedJson) : "";
      }

      lastResp = {
        ok: Boolean(res?.ok ?? (status >= 200 && status < 300)),
        status,
        statusText,
        headers: hdrObj,
        text: rawText,
        json: parsedJson,
      };

      // Never follow 3xx redirects when carrying Bearer authorization
      if (status >= 300 && status < 400) {
        return lastResp;
      }
      if (status !== 429 && status !== 502 && status !== 503 && status !== 504) {
        return lastResp;
      }
      if (attempt === maxRetries) {
        return lastResp;
      }

      let waitMs = Math.min(20_000, 1500 * Math.pow(2, attempt) + Math.floor(Math.random() * 500));
      const retryAfterSec = parseFloat(String(hdrObj["retry-after"] || "").trim());
      if (Number.isFinite(retryAfterSec) && retryAfterSec > 0) {
        waitMs = Math.min(62_000, Math.max(1000, Math.round(retryAfterSec * 1000) + 500));
      }
      if (totalSleptMs >= maxBudgetMs || waitMs > maxBudgetMs - totalSleptMs) {
        console.warn(`[${label}] Retry sleep budget (${maxBudgetMs}ms) exhausted after HTTP ${status}.`);
        return lastResp;
      }
      console.warn(`[${label}] HTTP ${status} rate-limited/transient (attempt ${attempt + 1}/${maxRetries}). Waiting ${waitMs}ms...`);
      await sleep(waitMs);
      totalSleptMs += waitMs;
    } catch (err) {
      lastErr = err;
      if (attempt === maxRetries) throw err;
      const waitMs = Math.min(15_000, 1000 * Math.pow(2, attempt) + Math.floor(Math.random() * 300));
      if (totalSleptMs >= maxBudgetMs || waitMs > maxBudgetMs - totalSleptMs) {
        throw err;
      }
      await sleep(waitMs);
      totalSleptMs += waitMs;
    }
  }

  if (lastErr) throw lastErr;
  return lastResp;
}

/**
 * Fetches all pages of a Sage v3.1 collection endpoint (`$items`, `$total`, `$next`).
 * Throws if `maxPages` is hit while `$next` is still truthy to prevent silent truncation.
 */
export async function fetchSagePaginated_({
  pathOrUrl,
  accessToken,
  businessId = "",
  perPage = 100,
  maxPages = 200,
  interPageDelayMs = 120,
  label = "Sage list",
  fetchImpl = null,
  sleepImpl = null,
}) {
  const sleep = typeof sleepImpl === "function" ? sleepImpl : defaultSleepMs;
  const safePerPage = Math.max(1, Math.min(200, Number(perPage) || 100));
  const items = [];

  for (let page = 1; page <= maxPages; page++) {
    if (page > 1 && interPageDelayMs > 0) {
      await sleep(interPageDelayMs);
    }
    const base = buildSageUrl_(pathOrUrl);
    const sep = base.includes("?") ? "&" : "?";
    const pageUrl = `${base}${sep}page=${page}&items_per_page=${safePerPage}`;

    const res = await fetchSageWithRetry_(
      pageUrl,
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${accessToken}`,
        },
      },
      { businessId, label: `${label} p${page}`, fetchImpl, sleepImpl: sleep }
    );

    if (res.status >= 300 && res.status < 400) {
      throw new Error(`${label} failed: unexpected redirect (HTTP ${res.status}).`);
    }
    if (!res.ok) {
      const err = new Error(
        `${label} failed (HTTP ${res.status}): ${String(res.text || "").slice(0, 200)}`
      );
      err.status = res.status;
      throw err;
    }

    const body = res.json || {};
    const batch = Array.isArray(body.$items)
      ? body.$items
      : Array.isArray(body.items)
        ? body.items
        : [];
    items.push(...batch);

    const hasNext = Boolean(body.$next);
    if (!hasNext && batch.length < safePerPage) {
      return items;
    }
    if (!hasNext && body.$next !== undefined) {
      return items;
    }
    if (batch.length === 0) {
      return items;
    }
    if (page === maxPages && hasNext) {
      throw new Error(
        `${label} pagination exceeded ${maxPages}-page safety limit; aborting to prevent partial truncation.`
      );
    }
  }

  return items;
}

/**
 * Fetches all rows of Sage v3.1 `/trial_balance` (handling both single-envelope
 * `{ ledger_accounts: [...] }` responses and paginated `{ $items, $next }` responses).
 */
export async function fetchSageTrialBalanceItems({
  accessToken,
  businessId = "",
  fromDate,
  toDate,
  itemsPerPage = 200,
  maxPages = 25,
  label = "Sage TrialBalance",
  fetchImpl = null,
  sleepImpl = null,
}) {
  const safePerPage = Math.max(1, Math.min(200, Number(itemsPerPage) || 200));
  const items = [];

  for (let page = 1; page <= maxPages; page++) {
    const qs = `from_date=${encodeURIComponent(String(fromDate || ""))}&to_date=${encodeURIComponent(String(toDate || ""))}&page=${page}&items_per_page=${safePerPage}`;
    const res = await fetchSageWithRetry_(
      `/trial_balance?${qs}`,
      { method: "GET", headers: { Authorization: `Bearer ${accessToken}` } },
      { businessId, label: `${label} p${page}`, maxRetries: 2, fetchImpl, sleepImpl }
    );
    if (!res.ok) {
      const err = new Error(
        `${label} failed for ${fromDate}..${toDate} (HTTP ${res.status}): ${String(res.text || "").slice(0, 200)}`
      );
      err.status = res.status;
      throw err;
    }
    const body = res.json || {};
    const batch = extractSageTrialBalanceItems_(body);
    items.push(...batch);
    if (Array.isArray(body.ledger_accounts) && !body.$next) {
      return items;
    }
    if (!body.$next || batch.length === 0) {
      return items;
    }
    if (page === maxPages && body.$next) {
      throw new Error(`${label} pagination exceeded ${maxPages}-page safety limit.`);
    }
  }
  return items;
}

/**
 * Generates the Sage Business Cloud Accounting API v3.1 OAuth consent URL.
 * @param {{ redirectUri: string, state: string, scope?: string }} params
 * @returns {string}
 */
export function buildSageAuthUrl({ redirectUri, state, scope = "full_access" }) {
  const { clientId } = getSageCredentials();
  const url = new URL(SAGE_AUTH_URL);
  url.searchParams.set("filter", "apiv3.1");
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("scope", scope);
  url.searchParams.set("state", state);
  return url.toString();
}

/**
 * Exchanges an OAuth 2.0 authorization code for Sage tokens (`expires_in: 300`).
 * @param {{ code: string, redirectUri: string, customClientId?: string, customClientSecret?: string, fetchImpl?: Function | null }} params
 */
export async function exchangeSageCodeForTokens({
  code,
  redirectUri,
  customClientId = undefined,
  customClientSecret = undefined,
  fetchImpl = null,
}) {
  const { clientId, clientSecret } = getSageCredentials(customClientId, customClientSecret);
  const doFetch = typeof fetchImpl === "function" ? fetchImpl : fetch;

  const bodyParams = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: clientId,
    client_secret: clientSecret,
    code: String(code || ""),
    redirect_uri: String(redirectUri || ""),
  });

  const res = await doFetch(SAGE_TOKEN_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: bodyParams.toString(),
    redirect: "manual",
  });

  if (res.status >= 300 && res.status < 400) {
    throw new Error(`Sage token exchange failed: unexpected redirect (HTTP ${res.status}).`);
  }
  const rawText = await res.text();
  let data = {};
  try {
    data = rawText ? JSON.parse(rawText) : {};
  } catch {
    data = {};
  }
  if (!res.ok) {
    const errorMsg = data.error_description || data.error || rawText.slice(0, 200) || `HTTP ${res.status}`;
    throw new Error(`Sage token exchange failed: ${errorMsg}`);
  }
  if (!data.access_token) {
    throw new Error("Sage token exchange failed: missing access token in response.");
  }

  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token || "",
    expiresIn: Number(data.expires_in) || 300,
    refreshTokenExpiresIn: Number(data.refresh_token_expires_in) || 2678400,
    tokenType: data.token_type || "Bearer",
    scope: data.scope || "",
    resourceOwnerId: String(data.requested_by_id || data.resource_owner_id || "").trim(),
  };
}

/**
 * Refreshes an expired or expiring Sage access token.
 * Always captures the newly rotated `refresh_token`.
 * @param {string} refreshToken
 * @param {{ customClientId?: string, customClientSecret?: string, fetchImpl?: Function | null }} [opts]
 */
export async function refreshSageTokens(refreshToken, opts = {}) {
  const { customClientId = undefined, customClientSecret = undefined, fetchImpl = null } = opts || {};
  const { clientId, clientSecret } = getSageCredentials(customClientId, customClientSecret);
  const doFetch = typeof fetchImpl === "function" ? fetchImpl : fetch;

  const bodyParams = new URLSearchParams({
    grant_type: "refresh_token",
    client_id: clientId,
    client_secret: clientSecret,
    refresh_token: String(refreshToken || ""),
  });

  const res = await doFetch(SAGE_TOKEN_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: bodyParams.toString(),
    redirect: "manual",
  });

  if (res.status >= 300 && res.status < 400) {
    throw new Error(`Sage token refresh failed: unexpected redirect (HTTP ${res.status}).`);
  }
  const rawText = await res.text();
  let data = {};
  try {
    data = rawText ? JSON.parse(rawText) : {};
  } catch {
    data = {};
  }
  if (!res.ok) {
    const errorMsg = data.error_description || data.error || rawText.slice(0, 200) || `HTTP ${res.status}`;
    throw new Error(`Sage token refresh failed: ${errorMsg}`);
  }
  if (!data.access_token) {
    throw new Error("Sage token refresh failed: missing access token in response.");
  }

  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token || refreshToken,
    expiresIn: Number(data.expires_in) || 300,
    refreshTokenExpiresIn: Number(data.refresh_token_expires_in) || 2678400,
    tokenType: data.token_type || "Bearer",
    scope: data.scope || "",
  };
}

/**
 * Fetches Sage businesses list, active business metadata, and financial settings.
 * Returns `{ authErrorStatus }` on 401/403 or `{ errorStatus, errorMessage }` on error.
 */
export async function getSageBusinessInfo(
  accessToken,
  { businessId = "", fetchImpl = null, sleepImpl = null } = {}
) {
  if (!accessToken) {
    return { authErrorStatus: 401 };
  }
  try {
    const headers = { Authorization: `Bearer ${accessToken}` };
    const listRes = await fetchSageWithRetry_(
      "/businesses",
      { method: "GET", headers },
      { label: "Sage Businesses", maxRetries: 2, fetchImpl, sleepImpl }
    );
    if (listRes.status === 401 || listRes.status === 403) {
      return { authErrorStatus: listRes.status };
    }
    if (listRes.status >= 300 && listRes.status < 400) {
      return {
        errorStatus: listRes.status,
        errorMessage: `Sage business verification failed: unexpected redirect (HTTP ${listRes.status}).`,
      };
    }

    if (!listRes.ok) {
      return {
        errorStatus: listRes.status || 502,
        errorMessage: `Sage business verification failed (HTTP ${listRes.status}).`,
      };
    }

    const rawBizList = Array.isArray(listRes.json?.$items)
      ? listRes.json.$items
      : Array.isArray(listRes.json)
        ? listRes.json
        : [];
    const availableBusinesses = rawBizList
      .map((b) => ({
        tenantId: String(b?.id || "").trim(),
        tenantName: String(b?.name || b?.displayed_as || b?.id || "").trim(),
      }))
      .filter((b) => b.tenantId);

    const requestedBiz = String(businessId || "").trim();
    const matchedBiz = requestedBiz
      ? availableBusinesses.find((b) => b.tenantId === requestedBiz)
      : null;
    if (requestedBiz && !matchedBiz) {
      const mismatchErr = new Error(
        `Requested Sage business "${requestedBiz}" is not accessible under this authorization.`
      );
      mismatchErr.status = 403;
      throw mismatchErr;
    }
    const matchedRaw = matchedBiz
      ? rawBizList.find((b) => String(b?.id || "").trim() === matchedBiz.tenantId)
      : rawBizList[0] || null;
    const selectedBizId = matchedBiz?.tenantId || availableBusinesses[0]?.tenantId || requestedBiz;

    // Sage API v3.1 exposes `/businesses/{id}` (or `/businesses/lead`), NOT singular `/business` (404).
    const bizPath = selectedBizId ? `/businesses/${encodeURIComponent(selectedBizId)}` : "/businesses/lead";
    const bizRes = await fetchSageWithRetry_(
      bizPath,
      { method: "GET", headers },
      { businessId: selectedBizId, label: "Sage Business", maxRetries: 2, fetchImpl, sleepImpl }
    );
    if (bizRes.status === 401 || bizRes.status === 403) {
      return { authErrorStatus: bizRes.status };
    }
    if (!bizRes.ok && !matchedRaw) {
      return {
        errorStatus: bizRes.status || 502,
        errorMessage: `Sage business verification failed (HTTP ${bizRes.status}).`,
      };
    }

    const b = bizRes.ok && bizRes.json ? bizRes.json : (matchedRaw || {});
    const resolvedBizId = String(b.id || selectedBizId || "").trim();
    const finRes = await fetchSageWithRetry_(
      "/financial_settings",
      { method: "GET", headers },
      { businessId: resolvedBizId, label: "Sage FinancialSettings", maxRetries: 1, fetchImpl, sleepImpl }
    ).catch(() => null);
    const fs = finRes?.ok ? (finRes.json || {}) : {};

    return {
      businessId: resolvedBizId,
      companyName: String(b.name || b.displayed_as || matchedBiz?.tenantName || "").trim(),
      availableBusinesses: availableBusinesses.length > 0
        ? availableBusinesses
        : resolvedBizId
          ? [{ tenantId: resolvedBizId, tenantName: String(b.name || b.displayed_as || resolvedBizId).trim() }]
          : [],
      currency: String(fs.base_currency?.id || b.currency?.id || "GBP").trim().toUpperCase() || "GBP",
      countryCode: String(b.country?.id || fs.country?.id || "").trim().toUpperCase(),
      yearEndDate: String(fs.year_end_date || "").trim().slice(0, 10),
      taxSchemeId: String(fs.tax_scheme?.id || "").trim().toUpperCase(),
      taxSchemeName: String(fs.tax_scheme?.displayed_as || "").trim(),
      accountingType: String(fs.accounting_type || "").trim(),
    };
  } catch (err) {
    const status = err?.status || 502;
    return {
      ...(status === 401 || status === 403 ? { authErrorStatus: status } : {}),
      errorStatus: status,
      errorMessage: err?.message || "Sage business verification failed.",
    };
  }
}

function mapSageLedgerTypeToGroup_(typeIdRaw, classIdRaw) {
  const t = String(typeIdRaw || "").trim().toUpperCase();
  const c = String(classIdRaw || "").trim().toUpperCase();
  if (t === "SALES" || t === "OTHER_INCOME" || c === "REVENUE" || c === "INCOME") {
    return { group: "INCOME", isOtherIncome: t === "OTHER_INCOME" };
  }
  if (t === "DIRECT_EXPENSES" || t === "COST_OF_SALES") {
    return { group: "COST_OF_SALES", isOtherIncome: false };
  }
  if (t === "OVERHEADS" || t === "DEPRECIATION" || t === "OTHER_EXPENSES" || c === "EXPENSE") {
    return { group: "ADMIN_EXPENSES", isOtherIncome: false };
  }
  if (t === "BANK" || t === "BANK_ACCOUNT") {
    return { group: "BANK", isOtherIncome: false };
  }
  if (t === "CURRENT_ASSETS" || t === "FIXED_ASSETS" || t === "FUTURE_ASSETS" || c === "ASSET") {
    return { group: "ASSET", isOtherIncome: false };
  }
  if (t === "CURRENT_LIABILITIES" || t === "NON_CURRENT_LIABILITIES" || c === "LIABILITY") {
    return { group: "LIABILITY", isOtherIncome: false };
  }
  if (t === "EQUITY" || t === "CAPITAL" || c === "EQUITY") {
    return { group: "EQUITY", isOtherIncome: false };
  }
  return { group: "OTHER", isOtherIncome: false };
}

/**
 * Fetches Sage v3.1 chart of accounts (`/ledger_accounts?items_per_page=200`).
 */
export async function fetchSageLedgerAccounts(
  accessToken,
  { businessId = "", fetchImpl = null, sleepImpl = null } = {}
) {
  const rawList = await fetchSagePaginated_({
    pathOrUrl: "/ledger_accounts?attributes=all",
    accessToken,
    businessId,
    perPage: 200,
    maxPages: 50,
    label: "Sage LedgerAccounts",
    fetchImpl,
    sleepImpl,
  });

  const all = [];
  const byId = new Map();
  const byCode = new Map();

  for (const raw of rawList) {
    if (!raw || typeof raw !== "object") continue;
    const id = String(raw.id || "").trim();
    const code = String(raw.nominal_code ?? "").trim();
    const name = String(raw.display_name || raw.name || raw.displayed_as || code || id).trim();
    const typeId = String(raw.ledger_account_type_id || raw.ledger_account_type?.id || "").trim().toUpperCase();
    const classificationId = String(
      raw.ledger_account_classification_id || raw.ledger_account_classification?.id || ""
    ).trim().toUpperCase();
    const { group, isOtherIncome } = mapSageLedgerTypeToGroup_(typeId, classificationId);
    const displayName = code && name && !name.startsWith(`${code} `) ? `${code} - ${name}` : name;

    const entry = {
      id,
      code,
      displayCode: code,
      name,
      displayName,
      typeId,
      classificationId,
      group,
      isOtherIncome,
      includedInChart: raw.included_in_chart !== false,
    };
    all.push(entry);
    if (id) byId.set(id, entry);
    if (code && !byCode.has(code)) byCode.set(code, entry);
  }

  return { all, byId, byCode };
}

/**
 * Extracts trial balance ledger rows from Sage API v3.1 responses.
 * Live v3.1 wraps rows under `ledger_accounts` (not `$items`).
 * @param {any} json
 * @returns {any[]}
 */
export function extractSageTrialBalanceItems_(json) {
  if (Array.isArray(json)) return json;
  if (Array.isArray(json?.ledger_accounts)) return json.ledger_accounts;
  if (Array.isArray(json?.$items)) return json.$items;
  if (Array.isArray(json?.items)) return json.items;
  return [];
}

/**
 * Maps Pulse Sage expense entity types to Sage v3.1 `attachment_context_type_id`.
 * Sage returns HTTP 422 on `/attachments` unless both context ID and type ID are supplied.
 * @param {any} entityType
 * @returns {string}
 */
export function mapSageEntityToAttachmentContextType_(entityType) {
  const et = String(entityType || "").trim().toUpperCase();
  if (et === "SAGE_PCN") return "PURCHASE_CREDIT_NOTE";
  if (et === "SAGE_BANK_SPEND" || et === "SAGE_OPAY") return "OTHER_PAYMENT";
  return "PURCHASE_INVOICE";
}

/**
 * Fetches Sage v3.1 bank & credit card accounts (`/bank_accounts?show_balance=true`).
 */
export async function fetchSageBankAccounts(
  accessToken,
  { businessId = "", fetchImpl = null, sleepImpl = null } = {}
) {
  if (!accessToken) {
    throw new Error("Missing accessToken for fetchSageBankAccounts");
  }
  const list = await fetchSagePaginated_({
    pathOrUrl: "/bank_accounts?show_balance=true&attributes=all",
    accessToken,
    businessId,
    perPage: 100,
    maxPages: 20,
    label: "Sage BankAccounts",
    fetchImpl,
    sleepImpl,
  });

  return list.map((acc) => {
    const typeId = String(acc?.bank_account_type?.id || acc?.bank_account_type_id || "").trim().toUpperCase();
    const nameStr = String(acc?.account_name || acc?.displayed_as || acc?.bank_account_details?.account_name || "").trim();
    const isCc = typeId.includes("CREDIT") || /credit\s*card/i.test(nameStr);
    const rawBal = acc?.balance;
    const parsedBal = rawBal !== undefined && rawBal !== null && rawBal !== "" ? Number(rawBal) : NaN;
    const hasBal = Number.isFinite(parsedBal);
    const ledgerId = String(acc?.ledger_account?.id || acc?.ledger_account_id || "").trim();
    const ledgerDisp = String(acc?.ledger_account?.displayed_as || "").trim();
    const nomMatch = /^(\d{3,6})\b/.exec(ledgerDisp) || /\((\d{3,6})\)\s*$/.exec(ledgerDisp);
    const nominalCode = String(acc?.nominal_code || acc?.ledger_account?.nominal_code || (nomMatch ? nomMatch[1] : "")).trim();

    return {
      id: String(acc?.id || "").trim(),
      ledgerAccountId: ledgerId,
      name: nameStr,
      code: nominalCode,
      accountNumber: String(acc?.bank_account_details?.account_number || "").trim(),
      currency: String(acc?.currency?.id || "GBP").trim().toUpperCase() || "GBP",
      status: acc?.is_active === false ? "ARCHIVED" : "ACTIVE",
      type: isCc ? "CREDIT_CARD" : "BANK",
      subType: isCc ? "Credit card" : (acc?.bank_account_type?.displayed_as || "Current account"),
      accountType: isCc ? "Credit card" : "Bank",
      currentBalance: hasBal ? round2_(parsedBal) : null,
      balanceSource: hasBal ? "ledger" : "",
    };
  });
}

function isInternalSagePotTransfer_(accountNameRaw, descriptionRaw) {
  const acc = String(accountNameRaw || "").trim().toLowerCase();
  const desc = String(descriptionRaw || "").trim().toLowerCase();
  if (!acc || !desc) return false;
  return (
    desc.startsWith(`${acc}:`) ||
    (acc.includes(" ") && desc.startsWith(`${acc} - `))
  );
}

/**
 * Fetches transactions for a specific Sage bank account in `[startDate, endDate]`.
 * Combines `/other_payments`, `/contact_payments`, and `/bank_transfers`.
 */
export async function fetchSageAccountTransactions({
  accessToken,
  businessId = "",
  accountId,
  accountName = "",
  startDate,
  endDate,
  ledgerAccountsMap = null,
  includeUnreconciled = false,
  fetchImpl = null,
  sleepImpl = null,
}) {
  if (!accessToken || !accountId) {
    throw new Error("Missing accessToken or accountId for fetchSageAccountTransactions");
  }
  const cleanId = assertValidSageResourceId(accountId);
  if (!YMD_RE.test(String(startDate || "")) || !YMD_RE.test(String(endDate || ""))) {
    throw new Error("Invalid startDate or endDate format (expected YYYY-MM-DD).");
  }

  const shouldRethrowSageTxnErr_ = (err) => {
    const status = Number(err?.status || 0);
    if (status === 401 || status === 429 || status >= 500) return true;
    const msg = String(err?.message || "");
    if (/exceeded\s+\d+-page\s+safety\s+limit/i.test(msg)) return true;
    return false;
  };
  const qs = `bank_account_id=${encodeURIComponent(cleanId)}&from_date=${encodeURIComponent(startDate)}&to_date=${encodeURIComponent(endDate)}&attributes=all`;
  const [otherPayments, contactPayments, bankTransfers] = await Promise.all([
    fetchSagePaginated_({
      pathOrUrl: `/other_payments?${qs}`,
      accessToken,
      businessId,
      perPage: 100,
      maxPages: 50,
      label: `Sage OtherPayments (${cleanId})`,
      fetchImpl,
      sleepImpl,
    }).catch((err) => {
      if (shouldRethrowSageTxnErr_(err)) throw err;
      return [];
    }),
    fetchSagePaginated_({
      pathOrUrl: `/contact_payments?${qs}`,
      accessToken,
      businessId,
      perPage: 100,
      maxPages: 50,
      label: `Sage ContactPayments (${cleanId})`,
      fetchImpl,
      sleepImpl,
    }).catch((err) => {
      if (shouldRethrowSageTxnErr_(err)) throw err;
      return [];
    }),
    fetchSagePaginated_({
      pathOrUrl: `/bank_transfers?from_date=${encodeURIComponent(startDate)}&to_date=${encodeURIComponent(endDate)}&attributes=all`,
      accessToken,
      businessId,
      perPage: 100,
      maxPages: 25,
      label: `Sage BankTransfers (${cleanId})`,
      fetchImpl,
      sleepImpl,
    }).catch((err) => {
      if (shouldRethrowSageTxnErr_(err)) throw err;
      return [];
    }),
  ]);

  const results = [];

  for (const op of otherPayments) {
    const isRecon = op?.reconciled !== false;
    if (!includeUnreconciled && !isRecon) continue;
    const typeId = String(op?.transaction_type_id || op?.transaction_type?.id || "OTHER_PAYMENT").toUpperCase();
    const isIn = typeId === "OTHER_RECEIPT" || typeId === "OTHER_PAYMENT_REFUND";
    const absAmt = round2_(Math.abs(Number(op?.base_currency_total_amount ?? op?.total_amount ?? 0)));
    if (absAmt < 0.005) continue;
    const firstLine = Array.isArray(op?.payment_lines) ? op.payment_lines[0] : null;
    const laId = String(firstLine?.ledger_account?.id || firstLine?.ledger_account_id || "").trim();
    const laEntry = laId && ledgerAccountsMap instanceof Map ? ledgerAccountsMap.get(laId) : null;
    const ref = String(op?.reference || "").trim();
    const desc = String(firstLine?.details || op?.displayed_as || ref).trim();
    const payee = String(op?.contact?.displayed_as || desc || ref).trim();

    results.push({
      sourceId: String(op?.id || ""),
      sourceType: "sage_other_payment",
      date: String(op?.date || "").slice(0, 10),
      payee,
      particulars: desc,
      reference: ref,
      outAmount: isIn ? 0 : absAmt,
      inAmount: isIn ? absAmt : 0,
      rawType: typeId,
      accountCode: laEntry?.displayCode || "",
      isReconciled: isRecon,
      accountingReconciled: isRecon,
      suggestedCategory: isIn ? null : "Outgoings",
    });
  }

  for (const cp of contactPayments) {
    const isRecon = cp?.reconciled !== false;
    if (!includeUnreconciled && !isRecon) continue;
    const typeId = String(cp?.transaction_type_id || cp?.transaction_type?.id || "CUSTOMER_RECEIPT").toUpperCase();
    const isIn = typeId === "CUSTOMER_RECEIPT" || typeId === "VENDOR_REFUND" || typeId === "SUPPLIER_REFUND";
    const absAmt = round2_(Math.abs(Number(cp?.base_currency_total_amount ?? cp?.total_amount ?? 0)));
    if (absAmt < 0.005) continue;
    const contactName = String(cp?.contact?.displayed_as || "").trim();
    const ref = String(cp?.reference || "").trim();
    const desc = String(cp?.displayed_as || ref || contactName).trim();

    results.push({
      sourceId: String(cp?.id || ""),
      sourceType: isIn ? "sage_customer_receipt" : "sage_supplier_payment",
      date: String(cp?.date || "").slice(0, 10),
      payee: contactName || desc,
      particulars: desc,
      reference: ref,
      outAmount: isIn ? 0 : absAmt,
      inAmount: isIn ? absAmt : 0,
      rawType: typeId,
      accountCode: "",
      isReconciled: isRecon,
      accountingReconciled: isRecon,
      suggestedCategory: isIn ? "Revenue" : "Outgoings",
    });
  }

  for (const tr of bankTransfers) {
    const fromId = String(tr?.from_bank_account?.id || tr?.from_bank_account_id || "").trim();
    const toId = String(tr?.to_bank_account?.id || tr?.to_bank_account_id || "").trim();
    if (fromId !== cleanId && toId !== cleanId) continue;
    const isIn = toId === cleanId && fromId !== cleanId;
    const isRecon = tr?.reconciled !== false;
    if (!includeUnreconciled && !isRecon) continue;
    const desc = String(tr?.description || tr?.reference || tr?.displayed_as || "Bank transfer").trim();
    if (isInternalSagePotTransfer_(accountName, desc)) continue;
    const absAmt = round2_(Math.abs(Number(tr?.base_currency_amount ?? tr?.amount ?? 0)));
    if (absAmt < 0.005) continue;

    results.push({
      sourceId: String(tr?.id || ""),
      sourceType: "sage_bank_transfer",
      date: String(tr?.date || "").slice(0, 10),
      payee: isIn
        ? String(tr?.from_bank_account?.displayed_as || "Bank transfer").trim()
        : String(tr?.to_bank_account?.displayed_as || "Bank transfer").trim(),
      particulars: desc,
      reference: String(tr?.reference || "").trim(),
      outAmount: isIn ? 0 : absAmt,
      inAmount: isIn ? absAmt : 0,
      rawType: "BANK_TRANSFER",
      accountCode: "",
      isReconciled: isRecon,
      accountingReconciled: isRecon,
      suggestedCategory: "Transfer",
    });
  }

  return results;
}

/**
 * Fetches inflows/transfers into designated Sage `tax_reserve` bank accounts
 * for `services/taxTransfersService.js` (`0066`).
 */
export async function fetchSageTaxReserveInflows({
  accessToken,
  businessId = "",
  taxAccountIds = [],
  taxAccountNames = [],
  fromDate,
  toDate,
  fetchImpl = null,
  sleepImpl = null,
}) {
  const allAccounts = await fetchSageBankAccounts(accessToken, { businessId, fetchImpl, sleepImpl });
  const idSet = new Set((taxAccountIds || []).map((x) => String(x || "").trim().toLowerCase()).filter(Boolean));
  const nameSet = new Set((taxAccountNames || []).map((x) => String(x || "").trim().toLowerCase()).filter(Boolean));

  const targetAccounts = allAccounts.filter((acc) => {
    const idLow = String(acc.id || "").toLowerCase();
    const nameLow = String(acc.name || "").toLowerCase();
    return Boolean((idLow && idSet.has(idLow)) || (nameLow && nameSet.has(nameLow)));
  });

  const inflows = [];
  for (const acc of targetAccounts) {
    const txns = await fetchSageAccountTransactions({
      accessToken,
      businessId,
      accountId: acc.id,
      accountName: acc.name,
      startDate: fromDate,
      endDate: toDate,
      includeUnreconciled: true,
      fetchImpl,
      sleepImpl,
    });
    for (const tx of txns) {
      if (!(Number(tx.inAmount) > 0.005)) continue;
      inflows.push({
        externalId: `sage_tax_${acc.id}_${tx.sourceId}`,
        date: tx.date,
        monthKey: String(tx.date || "").slice(0, 7),
        amount: round2_(tx.inAmount),
        accountId: acc.id,
        accountName: acc.name,
        description: tx.particulars || tx.payee || "Tax reserve transfer",
        source: "sage",
      });
    }
  }

  return inflows;
}
