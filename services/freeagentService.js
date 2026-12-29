/**
 * ============================================================================
 * FREEAGENT SERVICE - OAUTH 2.0 PROTOCOL & API v2 WRAPPER
 * ============================================================================
 *
 * Server-only module handling FreeAgent per-client OAuth 2.0 Authorization
 * Code flow, resilient API v2 requests (with mandatory User-Agent header,
 * Retry-After 429 backoff, and manual redirect SSRF guard), and normalized
 * Company / Categories / Contacts / Bank Accounts / Bank Transactions /
 * Tax Reserve Inflows helpers.
 * ============================================================================
 */

import { defaultSleepMs } from "./nativeConnectorUtils.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/freeagentService.js must never run in browser code."
  );
}

export const FREEAGENT_USER_AGENT = "PulseDashboard/3.0 (+https://app.pulsedashboard.co.uk)";
const FREEAGENT_PROD_BASE_URL = "https://api.freeagent.com/v2";
const FREEAGENT_SANDBOX_BASE_URL = "https://api.sandbox.freeagent.com/v2";

const FREEAGENT_SUBDOMAIN_RE = /^[a-z0-9][a-z0-9-]{0,62}$/i;
const FREEAGENT_RESOURCE_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;

function round2_(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

/**
 * Returns the FreeAgent API v2 base URL (supports sandbox toggle via env).
 * @returns {string}
 */
export function getFreeAgentBaseUrl() {
  const flag = String(process.env.FREEAGENT_USE_SANDBOX || "").trim().toLowerCase();
  return flag === "true" || flag === "1" ? FREEAGENT_SANDBOX_BASE_URL : FREEAGENT_PROD_BASE_URL;
}

/**
 * Resolves FreeAgent OAuth client credentials from environment variables.
 * @param {string} [customClientId]
 * @param {string} [customClientSecret]
 * @returns {{ clientId: string, clientSecret: string }}
 */
export function getFreeAgentCredentials(customClientId, customClientSecret) {
  const clientId = customClientId || process.env.FREEAGENT_CLIENT_ID;
  const clientSecret = customClientSecret || process.env.FREEAGENT_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    throw new Error(
      "FreeAgent OAuth credentials missing (FREEAGENT_CLIENT_ID / FREEAGENT_CLIENT_SECRET not set)."
    );
  }
  return { clientId, clientSecret };
}

/**
 * Validates a FreeAgent company subdomain (`Rule 15`).
 * @param {any} subdomain
 * @returns {string}
 */
export function assertValidFreeAgentSubdomain(subdomain) {
  const clean = String(subdomain || "").trim();
  if (!FREEAGENT_SUBDOMAIN_RE.test(clean)) {
    throw new Error("Invalid FreeAgent company subdomain.");
  }
  return clean;
}

/**
 * Validates a FreeAgent resource identifier (`Rule 15`).
 * @param {any} id
 * @returns {string}
 */
export function assertValidFreeAgentResourceId(id) {
  const clean = String(id || "").trim();
  if (!FREEAGENT_RESOURCE_ID_RE.test(clean)) {
    throw new Error("Invalid FreeAgent resource ID.");
  }
  return clean;
}

export function normalizeFreeAgentResourceUrl(rawUrl) {
  const s = String(rawUrl || "").trim();
  if (!s) return "";
  return s
    .split("?")[0]
    .split("#")[0]
    .replace(/\/+$/, "")
    .replace(/^https:\/\/api\.sandbox\.freeagent\.com\//i, "https://api.freeagent.com/");
}

/**
 * Extracts the trailing resource ID from a FreeAgent API URL or raw ID string.
 * Returns `""` if empty or invalid.
 * @param {any} urlOrId
 * @returns {string}
 */
export function extractFreeAgentIdFromUrl(urlOrId) {
  const raw = String(urlOrId || "").trim();
  if (!raw) return "";
  if (FREEAGENT_RESOURCE_ID_RE.test(raw)) return raw;
  const withoutQuery = raw.split("?")[0].split("#")[0].replace(/\/+$/, "");
  const parts = withoutQuery.split("/");
  const last = String(parts[parts.length - 1] || "").trim();
  return FREEAGENT_RESOURCE_ID_RE.test(last) ? last : "";
}

/**
 * Checks whether a signed FreeAgent attachment download URL is safe to fetch
 * server-side (`Rule 15` SSRF guard: HTTPS only, allowlisted hosts, no userinfo).
 * @param {any} rawUrl
 * @returns {boolean}
 */
export function isAllowedFreeAgentDownloadUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || "").trim());
    if (u.protocol !== "https:") return false;
    if (u.username || u.password) return false;
    const host = String(u.hostname || "").toLowerCase();
    if (!host) return false;
    return (
      host.endsWith(".amazonaws.com") ||
      host.endsWith(".freeagent.com") ||
      host.endsWith(".freeagentcentral.com") ||
      host === "api.freeagent.com" ||
      host === "api.sandbox.freeagent.com"
    );
  } catch {
    return false;
  }
}

function buildFreeAgentUrl_(pathOrUrl) {
  const raw = String(pathOrUrl || "").trim();
  if (/^https:\/\//i.test(raw)) return raw;
  const base = getFreeAgentBaseUrl().replace(/\/+$/, "");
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
 * Resilient FreeAgent API v2 fetch wrapper mirroring `fetchXeroWithRetry_` /
 * `fetchQuickBooksWithRetry_` return shape (`{ ok, status, statusText, headers, text, json }`).
 * Always injects `User-Agent`, `Accept: application/json`, and `redirect: "manual"`.
 */
export async function fetchFreeAgentWithRetry_(
  url,
  init = {},
  {
    label = "FreeAgent API",
    maxRetries = 3,
    maxTotalSleepMs = 65_000,
    fetchImpl = null,
    sleepImpl = null,
  } = {}
) {
  const doFetch = typeof fetchImpl === "function" ? fetchImpl : fetch;
  const sleep = typeof sleepImpl === "function" ? sleepImpl : defaultSleepMs;
  const maxBudgetMs = Math.max(0, Number(maxTotalSleepMs) || 65_000);
  const fullUrl = buildFreeAgentUrl_(url);

  const reqHeaders = {
    Accept: "application/json",
    "User-Agent": FREEAGENT_USER_AGENT,
    ...(init.headers && typeof init.headers === "object" ? init.headers : {}),
  };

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
 * Fetches all pages of a FreeAgent v2 collection endpoint (`page` + `per_page`).
 * Throws if `maxPages` is exceeded so partial truncation can never wipe stored rows.
 */
export async function fetchFreeAgentPaginated_({
  pathOrUrl,
  accessToken,
  collectionKey,
  perPage = 100,
  maxPages = 200,
  interPageDelayMs = 150,
  label = "FreeAgent list",
  fetchImpl = null,
  sleepImpl = null,
}) {
  const sleep = typeof sleepImpl === "function" ? sleepImpl : defaultSleepMs;
  const safePerPage = Math.max(1, Math.min(100, Number(perPage) || 100));
  const items = [];

  for (let page = 1; page <= maxPages; page++) {
    if (page > 1 && interPageDelayMs > 0) {
      await sleep(interPageDelayMs);
    }
    const base = buildFreeAgentUrl_(pathOrUrl);
    const sep = base.includes("?") ? "&" : "?";
    const pageUrl = `${base}${sep}page=${page}&per_page=${safePerPage}`;

    const res = await fetchFreeAgentWithRetry_(
      pageUrl,
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${accessToken}`,
        },
      },
      { label: `${label} p${page}`, fetchImpl, sleepImpl: sleep }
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

    const batch = Array.isArray(res.json?.[collectionKey]) ? res.json[collectionKey] : [];
    items.push(...batch);
    if (batch.length < safePerPage) {
      return items;
    }
    if (page === maxPages) {
      throw new Error(
        `${label} pagination exceeded ${maxPages}-page safety limit; aborting to prevent partial truncation.`
      );
    }
  }

  return items;
}

/**
 * Generates the FreeAgent OAuth 2.0 authorization consent URL.
 * @param {{ redirectUri: string, state: string }} params
 * @returns {string}
 */
export function buildFreeAgentAuthUrl({ redirectUri, state }) {
  const { clientId } = getFreeAgentCredentials();
  const url = new URL(`${getFreeAgentBaseUrl()}/approve_app`);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("state", state);
  return url.toString();
}

/**
 * Exchanges an OAuth 2.0 authorization code for FreeAgent tokens.
 * @param {{ code: string, redirectUri: string, customClientId?: string, customClientSecret?: string, fetchImpl?: Function | null }} params
 */
export async function exchangeFreeAgentCodeForTokens({
  code,
  redirectUri,
  customClientId = undefined,
  customClientSecret = undefined,
  fetchImpl = null,
}) {
  const { clientId, clientSecret } = getFreeAgentCredentials(customClientId, customClientSecret);
  const doFetch = typeof fetchImpl === "function" ? fetchImpl : fetch;
  const basicAuth = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");

  const bodyParams = new URLSearchParams({
    grant_type: "authorization_code",
    code: String(code || ""),
    redirect_uri: String(redirectUri || ""),
  });

  const res = await doFetch(`${getFreeAgentBaseUrl()}/token_endpoint`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${basicAuth}`,
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
      "User-Agent": FREEAGENT_USER_AGENT,
    },
    body: bodyParams.toString(),
    redirect: "manual",
  });

  if (res.status >= 300 && res.status < 400) {
    throw new Error(`FreeAgent token exchange failed: unexpected redirect (HTTP ${res.status}).`);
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
    throw new Error(`FreeAgent token exchange failed: ${errorMsg}`);
  }
  if (!data.access_token) {
    throw new Error("FreeAgent token exchange failed: missing access token in response.");
  }

  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token || "",
    expiresIn: Number(data.expires_in) || 3600,
    tokenType: data.token_type || "Bearer",
    scope: data.scope || "",
  };
}

/**
 * Refreshes an expired or expiring FreeAgent access token.
 * Preserves the existing refresh token if FreeAgent omits a rotated one.
 * @param {string} refreshToken
 * @param {{ customClientId?: string, customClientSecret?: string, fetchImpl?: Function | null }} [opts]
 */
export async function refreshFreeAgentTokens(refreshToken, opts = {}) {
  const { customClientId = undefined, customClientSecret = undefined, fetchImpl = null } = opts || {};
  const { clientId, clientSecret } = getFreeAgentCredentials(customClientId, customClientSecret);
  const doFetch = typeof fetchImpl === "function" ? fetchImpl : fetch;
  const basicAuth = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");

  const bodyParams = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: String(refreshToken || ""),
  });

  const res = await doFetch(`${getFreeAgentBaseUrl()}/token_endpoint`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${basicAuth}`,
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
      "User-Agent": FREEAGENT_USER_AGENT,
    },
    body: bodyParams.toString(),
    redirect: "manual",
  });

  if (res.status >= 300 && res.status < 400) {
    throw new Error(`FreeAgent token refresh failed: unexpected redirect (HTTP ${res.status}).`);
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
    throw new Error(`FreeAgent token refresh failed: ${errorMsg}`);
  }
  if (!data.access_token) {
    throw new Error("FreeAgent token refresh failed: missing access token in response.");
  }

  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token || refreshToken,
    expiresIn: Number(data.expires_in) || 3600,
    tokenType: data.token_type || "Bearer",
    scope: data.scope || "",
  };
}

/**
 * Fetches company metadata from `GET /v2/company`.
 * Returns `{ authErrorStatus }` on 401/403 or `{ errorStatus, errorMessage }` on error,
 * matching `getQBCompanyInfo` contract.
 */
export async function getFreeAgentCompanyInfo(accessToken, { fetchImpl = null, sleepImpl = null } = {}) {
  if (!accessToken) {
    return { authErrorStatus: 401 };
  }
  try {
    const res = await fetchFreeAgentWithRetry_(
      "/company",
      {
        method: "GET",
        headers: { Authorization: `Bearer ${accessToken}` },
      },
      { label: "FreeAgent Company", maxRetries: 2, fetchImpl, sleepImpl }
    );
    if (res.status === 401 || res.status === 403) {
      return { authErrorStatus: res.status };
    }
    if (res.status >= 300 && res.status < 400) {
      return {
        errorStatus: res.status,
        errorMessage: `FreeAgent company verification failed: unexpected redirect (HTTP ${res.status}).`,
      };
    }
    if (!res.ok) {
      return {
        errorStatus: res.status || 502,
        errorMessage: `FreeAgent company verification failed (HTTP ${res.status}).`,
      };
    }
    const c = res.json?.company || {};
    return {
      companyId: c.id !== undefined && c.id !== null ? String(c.id) : extractFreeAgentIdFromUrl(c.url),
      companyName: String(c.name || "").trim(),
      subdomain: String(c.subdomain || "").trim(),
      companyUrl: String(c.url || "").trim(),
      currency: String(c.currency || "GBP").trim().toUpperCase() || "GBP",
      companyType: String(c.type || "").trim(),
      companyStartDate: String(c.company_start_date || "").trim(),
      firstAccountingYearEnd: String(c.first_accounting_year_end || "").trim(),
      annualAccountingPeriods: Array.isArray(c.annual_accounting_periods) ? c.annual_accounting_periods : [],
      salesTaxRegistrationStatus: String(c.sales_tax_registration_status || "").trim(),
      initialVatBasis: String(c.initial_vat_basis || "").trim(),
      initiallyOnFrs: Boolean(c.initially_on_frs),
      vatFrsType: String(c.vat_frs_type || c.initial_vat_frs_type || "").trim(),
    };
  } catch (err) {
    return {
      errorStatus: 502,
      errorMessage: err?.message || "FreeAgent company verification failed.",
    };
  }
}

/**
 * Fetches FreeAgent chart of accounts categories (`GET /v2/categories?sub_accounts=true`).
 */
export async function fetchFreeAgentCategories(
  accessToken,
  { subAccounts = true, fetchImpl = null, sleepImpl = null } = {}
) {
  const qs = subAccounts ? "?sub_accounts=true" : "";
  const res = await fetchFreeAgentWithRetry_(
    `/categories${qs}`,
    {
      method: "GET",
      headers: { Authorization: `Bearer ${accessToken}` },
    },
    { label: "FreeAgent Categories", maxRetries: 2, fetchImpl, sleepImpl }
  );
  if (!res.ok) {
    throw new Error(`FreeAgent Categories API error (${res.status}): ${String(res.text || "").slice(0, 200)}`);
  }
  const data = res.json || {};
  const byUrl = new Map();
  const byCode = new Map();
  const byId = new Map();
  const all = [];

  const buckets = [
    ["income_categories", "INCOME"],
    ["cost_of_sales_categories", "COST_OF_SALES"],
    ["admin_expenses_categories", "ADMIN_EXPENSES"],
    ["general_categories", "GENERAL"],
  ];

  for (const [key, group] of buckets) {
    const arr = Array.isArray(data[key]) ? data[key] : [];
    for (const raw of arr) {
      if (!raw || typeof raw !== "object") continue;
      const url = String(raw.url || "").trim();
      const normUrl = normalizeFreeAgentResourceUrl(url);
      const id = extractFreeAgentIdFromUrl(url);
      const rawCode = String(raw.display_nominal_code || raw.nominal_code || id || "").trim();
      const displayCode = String(raw.display_nominal_code || rawCode).trim();
      const name = String(raw.description || raw.name || rawCode || "").trim();
      const entry = {
        url,
        id,
        code: rawCode,
        displayCode,
        name,
        displayName: displayCode && name ? `${displayCode} - ${name}` : (name || displayCode),
        group,
        autoSalesTaxRate: raw.auto_sales_tax_rate ?? null,
        allowableForTax: raw.allowable_for_tax !== false,
      };
      all.push(entry);
      if (url) byUrl.set(url, entry);
      if (normUrl && normUrl !== url) byUrl.set(normUrl, entry);
      if (id && !byId.has(id)) byId.set(id, entry);
      if (rawCode && !byCode.has(rawCode)) byCode.set(rawCode, entry);
      if (displayCode && !byCode.has(displayCode)) byCode.set(displayCode, entry);
    }
  }

  return { all, byUrl, byCode, byId };
}

/**
 * Fetches all FreeAgent contacts indexed by resource URL to avoid N+1 lookups.
 */
export async function fetchFreeAgentContactsMap(accessToken, { fetchImpl = null, sleepImpl = null } = {}) {
  const map = new Map();
  const contacts = await fetchFreeAgentPaginated_({
    pathOrUrl: "/contacts?view=all",
    accessToken,
    collectionKey: "contacts",
    perPage: 100,
    maxPages: 100,
    label: "FreeAgent Contacts",
    fetchImpl,
    sleepImpl,
  });

  for (const c of contacts) {
    if (!c || typeof c !== "object") continue;
    const url = String(c.url || "").trim();
    const id = extractFreeAgentIdFromUrl(url);
    const fullPersonName = [String(c.first_name || "").trim(), String(c.last_name || "").trim()]
      .filter(Boolean)
      .join(" ");
    const name = String(c.organisation_name || fullPersonName || c.email || `Contact ${id}`).trim();
    if (url) {
      const contactRec = {
        id,
        name,
        email: String(c.email || "").trim(),
        currency: String(c.default_currency || "").trim(),
      };
      map.set(url, contactRec);
      const normUrl = normalizeFreeAgentResourceUrl(url);
      if (normUrl && normUrl !== url) map.set(normUrl, contactRec);
      if (id && !map.has(id)) map.set(id, contactRec);
    }
  }

  return map;
}

/**
 * Fetches FreeAgent bank & credit card accounts normalized to Pulse's standard shape.
 */
export async function fetchFreeAgentBankAccounts(accessToken, { fetchImpl = null, sleepImpl = null } = {}) {
  if (!accessToken) {
    throw new Error("Missing accessToken for fetchFreeAgentBankAccounts");
  }
  const accounts = await fetchFreeAgentPaginated_({
    pathOrUrl: "/bank_accounts?view=all",
    accessToken,
    collectionKey: "bank_accounts",
    perPage: 100,
    maxPages: 20,
    label: "FreeAgent BankAccounts",
    fetchImpl,
    sleepImpl,
  });

  return accounts.map((acc) => {
    const typeStr = String(acc?.type || "").trim();
    const nameStr = String(acc?.name || "").trim();
    const isCc =
      /CreditCard/i.test(typeStr) ||
      /credit\s*card/i.test(nameStr);
    const statusStr = String(acc?.status || "Active").trim().toUpperCase();
    const isHidden = statusStr === "HIDDEN" || statusStr === "CLOSED" || statusStr === "ARCHIVED";
    const rawBal = acc?.current_balance;
    const parsedBal = rawBal !== undefined && rawBal !== null && rawBal !== "" ? Number(rawBal) : NaN;
    const hasBal = Number.isFinite(parsedBal);
    const rawOpen = acc?.opening_balance;
    const parsedOpen = rawOpen !== undefined && rawOpen !== null && rawOpen !== "" ? Number(rawOpen) : NaN;
    const id = extractFreeAgentIdFromUrl(acc?.url);

    return {
      id,
      url: String(acc?.url || "").trim(),
      name: nameStr,
      code: String(acc?.nominal_code || acc?.display_nominal_code || "").trim(),
      accountNumber: String(acc?.account_number || "").trim(),
      currency: String(acc?.currency || "GBP").trim().toUpperCase() || "GBP",
      status: isHidden ? "ARCHIVED" : "ACTIVE",
      type: isCc ? "CREDIT_CARD" : "BANK",
      subType: isCc ? "Credit card" : (typeStr || "StandardBankAccount"),
      accountType: isCc ? "Credit card" : "Bank",
      currentBalance: hasBal ? round2_(parsedBal) : null,
      openingBalance: Number.isFinite(parsedOpen) ? round2_(parsedOpen) : null,
      balanceSource: hasBal ? "ledger" : "",
      isPersonal: Boolean(acc?.is_personal),
      isPrimary: Boolean(acc?.is_primary),
    };
  });
}

function isInternalFreeAgentPotTransfer_(accountNameRaw, descriptionRaw) {
  const acc = String(accountNameRaw || "").trim().toLowerCase();
  const desc = String(descriptionRaw || "").trim().toLowerCase();
  if (!acc || !desc) return false;
  return (
    desc.startsWith(`${acc}:`) ||
    (acc.includes(" ") && desc.startsWith(`${acc} - `))
  );
}

/**
 * Fetches reconciled (explained) bank transactions for a specific FreeAgent
 * bank account in `[startDate, endDate]`.
 */
export async function fetchFreeAgentAccountTransactions({
  accessToken,
  accountId,
  startDate,
  endDate,
  categoriesMap = null,
  contactsMap = null,
  fetchImpl = null,
  sleepImpl = null,
}) {
  if (!accessToken || !accountId) {
    throw new Error("Missing accessToken or accountId for fetchFreeAgentAccountTransactions");
  }
  const cleanId = assertValidFreeAgentResourceId(accountId);
  if (!YMD_RE.test(String(startDate || "")) || !YMD_RE.test(String(endDate || ""))) {
    throw new Error("Invalid startDate or endDate format (expected YYYY-MM-DD).");
  }

  const bankAccountUrl = `${getFreeAgentBaseUrl()}/bank_accounts/${encodeURIComponent(cleanId)}`;
  const [txns, explanations] = await Promise.all([
    fetchFreeAgentPaginated_({
      pathOrUrl: `/bank_transactions?bank_account=${encodeURIComponent(bankAccountUrl)}&from_date=${encodeURIComponent(startDate)}&to_date=${encodeURIComponent(endDate)}&view=explained`,
      accessToken,
      collectionKey: "bank_transactions",
      perPage: 100,
      maxPages: 50,
      label: `FreeAgent BankTxns (${cleanId})`,
      fetchImpl,
      sleepImpl,
    }),
    fetchFreeAgentPaginated_({
      pathOrUrl: `/bank_transaction_explanations?bank_account=${encodeURIComponent(bankAccountUrl)}&from_date=${encodeURIComponent(startDate)}&to_date=${encodeURIComponent(endDate)}`,
      accessToken,
      collectionKey: "bank_transaction_explanations",
      perPage: 100,
      maxPages: 50,
      label: `FreeAgent Explanations (${cleanId})`,
      fetchImpl,
      sleepImpl,
    }).catch(() => []),
  ]);

  const explByBankTxnUrl = new Map();
  for (const ex of explanations) {
    const btUrl = String(ex?.bank_transaction || "").trim();
    if (!btUrl) continue;
    if (!explByBankTxnUrl.has(btUrl)) explByBankTxnUrl.set(btUrl, []);
    explByBankTxnUrl.get(btUrl).push(ex);
  }

  const results = [];
  for (const tx of txns) {
    const txUrl = String(tx?.url || "").trim();
    const txId = extractFreeAgentIdFromUrl(txUrl);
    const amount = parseFloat(String(tx?.amount ?? "0")) || 0;
    const isOut = amount < 0;
    const absAmt = round2_(Math.abs(amount));
    const date = String(tx?.dated_on || "").slice(0, 10);
    const linkedExpls = [
      ...(txUrl && explByBankTxnUrl.has(txUrl) ? explByBankTxnUrl.get(txUrl) : []),
      ...(Array.isArray(tx?.bank_transaction_explanations) ? tx.bank_transaction_explanations : []),
    ];
    const firstExpl = linkedExpls[0] || null;

    const isTransfer = Boolean(
      firstExpl?.transfer_bank_account ||
      firstExpl?.type === "Transfer to Another Account" ||
      firstExpl?.type === "Transfer from Another Account"
    );
    const descRaw = String(firstExpl?.description || tx?.description || "").trim();
    if (isTransfer && isInternalFreeAgentPotTransfer_(tx?.bank_account_name || "", descRaw)) {
      continue;
    }

    const paidInv = Boolean(firstExpl?.paid_invoice);
    const paidBill = Boolean(firstExpl?.paid_bill);
    const catEntry = firstExpl?.category && categoriesMap instanceof Map
      ? categoriesMap.get(String(firstExpl.category).trim())
      : null;
    const contactEntry = firstExpl?.contact && contactsMap instanceof Map
      ? contactsMap.get(String(firstExpl.contact).trim())
      : null;

    let suggestedCategory = null;
    if (isTransfer) suggestedCategory = "Transfer";
    else if (paidInv && !isOut) suggestedCategory = "Revenue";
    else if (paidBill && isOut) suggestedCategory = "Outgoings";

    results.push({
      sourceId: txId || String(tx?.id || ""),
      sourceType: isTransfer
        ? "fa_bank_transfer"
        : paidInv
          ? "fa_customer_payment"
          : paidBill
            ? "fa_supplier_payment"
            : "fa_bank_transaction",
      date,
      payee: contactEntry?.name || String(tx?.full_description || descRaw).trim(),
      particulars: descRaw || String(tx?.full_description || tx?.description || "").trim(),
      reference: String(firstExpl?.reference || tx?.reference || "").trim(),
      outAmount: isOut ? absAmt : 0,
      inAmount: !isOut ? absAmt : 0,
      rawType: String(firstExpl?.type || (isTransfer ? "TRANSFER" : isOut ? "DEBIT" : "CREDIT")),
      accountCode: catEntry?.displayCode || "",
      isReconciled: true,
      accountingReconciled: true,
      suggestedCategory,
    });
  }

  return results;
}

/**
 * Fetches inflows/transfers into designated FreeAgent `tax_reserve` bank accounts
 * for `services/taxTransfersService.js` (`0066`).
 */
export async function fetchFreeAgentTaxReserveInflows({
  accessToken,
  taxAccountIds = [],
  taxAccountNames = [],
  fromDate,
  toDate,
  fetchImpl = null,
  sleepImpl = null,
}) {
  const allAccounts = await fetchFreeAgentBankAccounts(accessToken, { fetchImpl, sleepImpl });
  const idSet = new Set((taxAccountIds || []).map((x) => String(x || "").trim().toLowerCase()).filter(Boolean));
  const nameSet = new Set((taxAccountNames || []).map((x) => String(x || "").trim().toLowerCase()).filter(Boolean));

  const targetAccounts = allAccounts.filter((acc) => {
    const idLow = String(acc.id || "").toLowerCase();
    const nameLow = String(acc.name || "").toLowerCase();
    return Boolean((idLow && idSet.has(idLow)) || (nameLow && nameSet.has(nameLow)));
  });

  const inflows = [];
  for (const acc of targetAccounts) {
    const txns = await fetchFreeAgentAccountTransactions({
      accessToken,
      accountId: acc.id,
      startDate: fromDate,
      endDate: toDate,
      fetchImpl,
      sleepImpl,
    });
    for (const tx of txns) {
      if (!(Number(tx.inAmount) > 0.005)) continue;
      inflows.push({
        externalId: `fa_tax_${acc.id}_${tx.sourceId}`,
        date: tx.date,
        monthKey: String(tx.date || "").slice(0, 7),
        amount: round2_(tx.inAmount),
        accountId: acc.id,
        accountName: acc.name,
        description: tx.particulars || tx.payee || "Tax reserve transfer",
        source: "freeagent",
      });
    }
  }

  return inflows;
}

/**
 * Fetches `/v2/bank_transaction_explanations` across all FreeAgent bank accounts.
 * Production FreeAgent API v2 returns HTTP 404 when `bank_account=<url>` is omitted;
 * falls back to an unscoped call only when no bank accounts carry a `url` (e.g. legacy mocks).
 *
 * @param {{
 *   accessToken: string,
 *   bankAccounts?: any[] | null,
 *   fromDate?: string,
 *   toDate?: string,
 *   perPage?: number,
 *   maxPages?: number,
 *   label?: string,
 *   fetchImpl?: any,
 *   sleepImpl?: any,
 * }} params
 */
export async function fetchFreeAgentAllBankExplanations({
  accessToken,
  bankAccounts = null,
  fromDate = "",
  toDate = "",
  perPage = 100,
  maxPages = 25,
  label = "FreeAgent Bank Explanations",
  fetchImpl = null,
  sleepImpl = null,
}) {
  const accounts = Array.isArray(bankAccounts)
    ? bankAccounts
    : await fetchFreeAgentBankAccounts(accessToken, { fetchImpl, sleepImpl }).catch(() => []);
  const withUrls = accounts.filter((a) => a && typeof a.url === "string" && a.url.trim());

  const dateParams = [];
  if (fromDate && YMD_RE.test(String(fromDate).trim())) {
    dateParams.push(`from_date=${encodeURIComponent(String(fromDate).trim())}`);
  }
  if (toDate && YMD_RE.test(String(toDate).trim())) {
    dateParams.push(`to_date=${encodeURIComponent(String(toDate).trim())}`);
  }
  const dateQs = dateParams.length > 0 ? `&${dateParams.join("&")}` : "";

  if (withUrls.length === 0) {
    const bareQs = dateParams.length > 0 ? `?${dateParams.join("&")}` : "";
    return fetchFreeAgentPaginated_({
      pathOrUrl: `/bank_transaction_explanations${bareQs}`,
      accessToken,
      collectionKey: "bank_transaction_explanations",
      perPage,
      maxPages,
      label,
      fetchImpl,
      sleepImpl,
    });
  }

  const results = [];
  const seenUrls = new Set();
  const queue = [...withUrls];
  const workerCount = Math.min(4, queue.length);

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (queue.length > 0) {
        const acc = queue.shift();
        if (!acc?.url) continue;
        const batch = await fetchFreeAgentPaginated_({
          pathOrUrl: `/bank_transaction_explanations?bank_account=${encodeURIComponent(String(acc.url).trim())}${dateQs}`,
          accessToken,
          collectionKey: "bank_transaction_explanations",
          perPage,
          maxPages,
          label: `${label} (${acc.id || acc.name || "bank"})`,
          fetchImpl,
          sleepImpl,
        });
        for (const item of batch) {
          const itemUrl = normalizeFreeAgentResourceUrl(item?.url || "");
          if (itemUrl) {
            if (seenUrls.has(itemUrl)) continue;
            seenUrls.add(itemUrl);
          }
          if (item && typeof item === "object" && acc.currency && !item._bankAccountCurrency) {
            item._bankAccountCurrency = String(acc.currency).trim().toUpperCase();
          }
          results.push(item);
        }
      }
    })
  );

  return results;
}
