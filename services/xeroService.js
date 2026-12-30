/**
 * ============================================================================
 * XERO SERVICE - OAUTH 2.0 PROTOCOL & API WRAPPER
 * ============================================================================
 * 
 * Handles Xero's official OAuth 2.0 Authorization Code flow with PKCE,
 * token exchange, tenant resolution (/connections), automated token refresh,
 * and token revocation.
 */

import crypto from "crypto";
import { isBankInterestInflow } from "../utils/taxesKpiHelper.js";

const XERO_AUTH_URL = "https://login.xero.com/identity/connect/authorize";
const XERO_TOKEN_URL = "https://identity.xero.com/connect/token";
const XERO_CONNECTIONS_URL = "https://api.xero.com/connections";
const XERO_REVOCATION_URL = "https://identity.xero.com/connect/revocation";

// Full required scopes for Pulse invoice, tracking, P&L, and attachment sync
export const XERO_SCOPES = [
  "openid",
  "profile",
  "email",
  "accounting.transactions",
  "accounting.settings",
  "accounting.reports.read",
  "accounting.journals.read",
  "accounting.attachments.read",
  "offline_access"
].join(" ");

/**
 * Checks whether an OAuth scope string grants read access to Xero attachments.
 */
export function hasXeroAttachmentScope(scopeStr) {
  return /\baccounting\.attachments(?:\.read)?\b/i.test(String(scopeStr || ""));
}

/**
 * Fetches a Xero REST API URL with automatic Retry-After and exponential backoff
 * on HTTP 429 rate limits and transient 5xx responses.
 */
async function fetchXeroWithRetry_(url, init = {}, label = "Xero API", maxRetries = 4) {
  let lastRes = null;
  /** @type {RequestInit} */
  const reqInit = { redirect: "manual", ...init };
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    lastRes = await fetch(url, reqInit);
    const status = lastRes.status;
    if (status !== 429 && status !== 502 && status !== 503 && status !== 504) {
      return lastRes;
    }
    if (attempt === maxRetries) {
      return lastRes;
    }
    const retryAfterRaw = lastRes.headers?.get?.("retry-after");
    const retryAfterSec = parseFloat(String(retryAfterRaw || "").trim());
    const waitMs = (Number.isFinite(retryAfterSec) && retryAfterSec > 0)
      ? Math.min(60000, Math.max(1000, Math.round(retryAfterSec * 1000) + 500))
      : Math.min(60000, 1500 * Math.pow(2, attempt) + Math.floor(Math.random() * 500));
    console.warn(`[${label}] HTTP ${status} rate-limited/transient (attempt ${attempt + 1}/${maxRetries}). Waiting ${waitMs}ms before retry...`);
    await new Promise(resolve => setTimeout(resolve, waitMs));
  }
  return lastRes;
}

/**
 * Returns configured Xero credentials from environment.
 */
export function getXeroCredentials() {
  const clientId = process.env.XERO_CLIENT_ID;
  const clientSecret = process.env.XERO_CLIENT_SECRET;

  if (!clientId || !clientSecret) {
    throw new Error("Missing XERO_CLIENT_ID or XERO_CLIENT_SECRET environment variable.");
  }

  return { clientId, clientSecret };
}

/**
 * Generates the Xero authorization consent URL with PKCE (RFC 7636).
 * 
 * @param {Object} params
 * @param {string} params.redirectUri
 * @param {string} params.state
 * @param {string} [params.codeChallenge]
 * @returns {string} Fully qualified authorization URL
 */
export function buildXeroAuthUrl({ redirectUri, state, codeChallenge }) {
  const { clientId } = getXeroCredentials();

  const url = new URL(XERO_AUTH_URL);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("scope", XERO_SCOPES);
  url.searchParams.set("state", state);

  if (codeChallenge) {
    url.searchParams.set("code_challenge", codeChallenge);
    url.searchParams.set("code_challenge_method", "S256");
  }

  return url.toString();
}

/**
 * Exchanges the authorization code for tokens.
 * 
 * @param {Object} params
 * @param {string} params.code
 * @param {string} params.redirectUri
 * @param {string} [params.codeVerifier]
 * @returns {Promise<Object>} { accessToken, refreshToken, idToken, expiresIn, tokenType, scope }
 */
export async function exchangeCodeForTokens({ code, redirectUri, codeVerifier }) {
  const { clientId, clientSecret } = getXeroCredentials();

  const bodyParams = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: redirectUri
  });

  if (codeVerifier) {
    bodyParams.set("code_verifier", codeVerifier);
  }

  const basicAuth = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");

  const res = await fetch(XERO_TOKEN_URL, {
    method: "POST",
    headers: {
      "Authorization": `Basic ${basicAuth}`,
      "Content-Type": "application/x-www-form-urlencoded"
    },
    body: bodyParams.toString(),
    redirect: "manual",
  });

  if (res.status >= 300 && res.status < 400) {
    throw new Error(`Xero token exchange failed: unexpected redirect (HTTP ${res.status}).`);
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
    throw new Error(`Xero token exchange failed: ${errorMsg}`);
  }
  if (!data.access_token) {
    throw new Error("Xero token exchange failed: missing access token in response.");
  }

  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    idToken: data.id_token || "",
    expiresIn: data.expires_in || 1800,
    tokenType: data.token_type || "Bearer",
    scope: data.scope || ""
  };
}

/**
 * Fetches authorized Xero organisations (tenants) for this token.
 * 
 * @param {string} accessToken
 * @returns {Promise<Array<{ id: string, tenantId: string, tenantType: string, tenantName: string, createdDateUtc: string }>>}
 */
export async function getXeroConnections(accessToken) {
  const res = await fetch(XERO_CONNECTIONS_URL, {
    method: "GET",
    headers: {
      "Authorization": `Bearer ${accessToken}`,
      "Content-Type": "application/json"
    },
    redirect: "manual",
  });

  if (res.status >= 300 && res.status < 400) {
    throw new Error(`Failed to fetch Xero connections: unexpected redirect (HTTP ${res.status}).`);
  }
  if (!res.ok) {
    const errorText = await res.text();
    throw new Error(`Failed to fetch Xero connections (${res.status}): ${errorText}`);
  }

  const connections = await res.json();
  return connections.map(conn => ({
    id: conn.id,
    tenantId: conn.tenantId,
    tenantType: conn.tenantType,
    tenantName: conn.tenantName,
    createdDateUtc: conn.createdDateUtc,
    updatedDateUtc: conn.updatedDateUtc || "",
    authEventId: conn.authEventId || "",
  }));
}

/**
 * Refreshes an expired or expiring access token using the rolling refresh token.
 * Xero returns a new access token AND a new rolling refresh token.
 * 
 * @param {string} refreshToken
 * @returns {Promise<Object>} { accessToken, refreshToken, expiresIn }
 */
export async function refreshXeroTokens(refreshToken) {
  const { clientId, clientSecret } = getXeroCredentials();

  const bodyParams = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: refreshToken
  });

  const basicAuth = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");

  const res = await fetch(XERO_TOKEN_URL, {
    method: "POST",
    headers: {
      "Authorization": `Basic ${basicAuth}`,
      "Content-Type": "application/x-www-form-urlencoded"
    },
    body: bodyParams.toString(),
    redirect: "manual",
  });

  if (res.status >= 300 && res.status < 400) {
    throw new Error(`Xero token refresh failed: unexpected redirect (HTTP ${res.status}).`);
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
    throw new Error(`Xero token refresh failed: ${errorMsg}`);
  }
  if (!data.access_token) {
    throw new Error("Xero token refresh failed: missing access token in response.");
  }

  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    expiresIn: data.expires_in || 1800,
    tokenType: data.token_type || "Bearer",
    scope: data.scope || ""
  };
}

/**
 * Revokes a Xero token when a user clicks "Disconnect" (required for security audit).
 * 
 * @param {string} token Can be either access_token or refresh_token
 * @returns {Promise<boolean>}
 */
export async function revokeXeroToken(token) {
  const { clientId, clientSecret } = getXeroCredentials();

  const bodyParams = new URLSearchParams({
    token
  });

  const basicAuth = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");

  try {
    const res = await fetch(XERO_REVOCATION_URL, {
      method: "POST",
      headers: {
        "Authorization": `Basic ${basicAuth}`,
        "Content-Type": "application/x-www-form-urlencoded"
      },
      body: bodyParams.toString(),
      redirect: "manual",
    });

    return res.ok || res.status === 200;
  } catch (err) {
    console.warn("⚠️ Xero revocation call failed:", err.message);
    return false;
  }
}

/**
 * Fetches bank accounts from Xero Accounting API for a specific tenant.
 * 
 * @param {string} accessToken Active access token
 * @param {string} tenantId Authorized Xero tenant/organisation ID
 * @returns {Promise<Array<{ id: string, name: string, code: string, accountNumber: string, currency: string, status: string, type: string }>>}
 */
export async function fetchXeroBankAccounts(accessToken, tenantId) {
  if (!accessToken || !tenantId) {
    throw new Error("Missing accessToken or tenantId for fetchXeroBankAccounts");
  }

  const url = "https://api.xero.com/api.xro/2.0/Accounts?where=Type%3D%3D%22BANK%22";
  const res = await fetchXeroWithRetry_(url, {
    method: "GET",
    headers: {
      "Authorization": `Bearer ${accessToken}`,
      "Xero-tenant-id": tenantId,
      "Accept": "application/json"
    }
  }, "Xero Bank Accounts");

  if (!res.ok) {
    const errorText = await res.text();
    throw new Error(`Xero API error (${res.status}): ${errorText}`);
  }

  const data = await res.json();
  const rawAccounts = data?.Accounts || [];

  return rawAccounts.map(acc => {
    const isCc = acc.BankAccountType === "CREDITCARD" || String(acc.Name || "").toLowerCase().includes("credit card");
    return {
      id: acc.AccountID || "",
      name: acc.Name || "",
      code: acc.Code || "",
      accountNumber: acc.BankAccountNumber || "",
      currency: acc.CurrencyCode || "",
      status: acc.Status || "ACTIVE",
      type: isCc ? "CREDIT_CARD" : (acc.Type || "BANK"),
      subType: isCc ? "Credit card" : (acc.BankAccountType || acc.Type || "Bank account"),
      accountType: isCc ? "Credit card" : "Bank"
    };
  });
}

export function parseXeroDate(val, dateString) {
  // If dateString is already ISO-like "YYYY-MM-DD...", slice first 10 characters directly to avoid UTC shift
  if (dateString && typeof dateString === "string") {
    const m = dateString.match(/^(\d{4}-\d{2}-\d{2})/);
    if (m) return m[1];
  }
  if (!val) return "";
  if (typeof val === "string") {
    const isoMatch = val.match(/^(\d{4}-\d{2}-\d{2})/);
    if (isoMatch) return isoMatch[1];

    if (val.includes("/Date(")) {
      const match = val.match(/\/Date\((\d+)([+-]\d{4})?\)\//);
      if (match) {
        const ms = parseInt(match[1], 10);
        let offsetMs = 0;
        if (match[2]) {
          const sign = match[2][0] === "+" ? 1 : -1;
          const hours = parseInt(match[2].slice(1, 3), 10);
          const mins = parseInt(match[2].slice(3, 5), 10);
          offsetMs = sign * (hours * 60 + mins) * 60 * 1000;
        }
        const localD = new Date(ms + offsetMs);
        return localD.toISOString().split("T")[0];
      }
    }
  }
  const d = new Date(val);
  if (!isNaN(d.getTime())) {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
  }
  return String(val);
}


/**
 * Fetches reconciled bank transactions, invoice/bill payments, and transfers for a specific bank account.
 * 
 * @param {Object} params
 * @param {string} params.accessToken
 * @param {string} params.tenantId
 * @param {string} params.accountId Xero Bank Account ID (GUID)
 * @param {string} [params.accountCurrency]
 * @param {string} [params.baseCurrency]
 * @param {Map<string, string>|Record<string, string>|null} [params.accountCurrencyById]
 * @param {string} params.startDate YYYY-MM-DD
 * @param {string} params.endDate YYYY-MM-DD
 * @returns {Promise<Array<Object>>} Normalized bank transaction objects
 */
export async function fetchXeroAccountTransactions({ accessToken, tenantId, accountId, accountCurrency = "GBP", baseCurrency = "GBP", accountCurrencyById = null, startDate, endDate }) {
  if (!accessToken || !tenantId || !accountId) {
    throw new Error("Missing accessToken, tenantId, or accountId for fetchXeroAccountTransactions");
  }
  const cleanAccountId = String(accountId).trim();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(cleanAccountId)) {
    throw new Error("Invalid Xero accountId format.");
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(startDate || "")) || !/^\d{4}-\d{2}-\d{2}$/.test(String(endDate || ""))) {
    throw new Error("Invalid startDate or endDate format (expected YYYY-MM-DD).");
  }

  const [startY, startM, startD] = startDate.split("-").map(Number);
  const [endY, endM, endD] = endDate.split("-").map(Number);
  const dateClause = `Date>=DateTime(${startY},${startM},${startD}) AND Date<=DateTime(${endY},${endM},${endD})`;

  const headers = {
    "Authorization": `Bearer ${accessToken}`,
    "Xero-tenant-id": tenantId,
    "Accept": "application/json"
  };

  const results = [];
  const XERO_PAGE_SIZE = 100;
  const MAX_XERO_PAGES = 20;
  const seenSourceIds = new Set();
  const transferBaseRateByBtId = new Map();

  // 1. Fetch direct Spend/Receive Bank Transactions (paginated so Xero returns full LineItems)
  try {
    for (let page = 1; page <= MAX_XERO_PAGES; page++) {
      const btUrl = `https://api.xero.com/api.xro/2.0/BankTransactions?where=BankAccount.AccountID%3D%3Dguid(%22${cleanAccountId}%22)%20AND%20${encodeURIComponent(dateClause)}&page=${page}`;
      const btRes = await fetchXeroWithRetry_(btUrl, { method: "GET", headers }, `Xero BankTransactions (page ${page})`);
      if (!btRes.ok) {
        const errText = await btRes.text().catch(() => "");
        throw new Error(`Xero BankTransactions HTTP ${btRes.status}: ${errText.slice(0, 200)}`);
      }
      const btData = await btRes.json();
      const batch = btData?.BankTransactions || [];
      batch.forEach(tx => {
        if (tx.Status === "DELETED") return;
        if (String(tx.Type || "").toUpperCase().includes("TRANSFER")) {
          const xfBtRate = parseFloat(tx.CurrencyRate);
          if (tx.BankTransactionID && Number.isFinite(xfBtRate) && xfBtRate > 0) transferBaseRateByBtId.set(String(tx.BankTransactionID), xfBtRate);
          return;
        }
        if (tx.BankTransactionID) {
          if (seenSourceIds.has(tx.BankTransactionID)) return;
          seenSourceIds.add(tx.BankTransactionID);
        }

        const rawDate = parseXeroDate(tx.Date, tx.DateString);
        const isSpend = String(tx.Type || "").toUpperCase().startsWith("SPEND");
        let total = Math.abs(parseFloat(tx.Total) || 0);
        const fxRate = parseFloat(tx.CurrencyRate);
        if (fxRate && !isNaN(fxRate) && fxRate > 0 && fxRate !== 1) {
          total = Math.round((total / fxRate) * 100) / 100;
        }
        const contactName = tx.Contact?.Name || "";
        const dedupedDescs = [];
        const seenDescs = new Set();
        for (const li of tx.LineItems || []) {
          const d = String(li?.Description || "").trim();
          if (d && !seenDescs.has(d)) {
            seenDescs.add(d);
            dedupedDescs.push(d);
          }
        }
        const lineDesc = dedupedDescs.join("; ") || String(tx.Reference || "").trim() || "";
        const accountCode = tx.LineItems?.[0]?.AccountCode || "";

        results.push({
          sourceId: tx.BankTransactionID,
          sourceType: "xero_bank_transaction",
          date: rawDate,
          payee: contactName,
          particulars: lineDesc || contactName,
          reference: tx.Reference || "",
          outAmount: isSpend ? total : 0,
          inAmount: !isSpend ? total : 0,
          rawType: tx.Type,
          accountCode,
          isReconciled: true,
          accountingReconciled: tx.IsReconciled !== false
        });
      });
      if (batch.length < XERO_PAGE_SIZE) break;
    }
  } catch (err) {
    console.warn("⚠️ Error fetching Xero BankTransactions:", err.message);
    throw err;
  }

  // 2. Fetch Invoice & Bill Payments (and Credit Note / Overpayment / Prepayment Refunds) tied to this Bank Account
  try {
    for (let page = 1; page <= MAX_XERO_PAGES; page++) {
      const payUrl = `https://api.xero.com/api.xro/2.0/Payments?where=Account.AccountID%3D%3Dguid(%22${cleanAccountId}%22)%20AND%20${encodeURIComponent(dateClause)}&page=${page}`;
      const payRes = await fetchXeroWithRetry_(payUrl, { method: "GET", headers }, `Xero Payments (page ${page})`);
      if (!payRes.ok) {
        const errText = await payRes.text().catch(() => "");
        throw new Error(`Xero Payments HTTP ${payRes.status}: ${errText.slice(0, 200)}`);
      }
      const payData = await payRes.json();
      const batch = payData?.Payments || [];
      batch.forEach(p => {
        if (p.Status === "DELETED") return;
        if (p.PaymentID) {
          if (seenSourceIds.has(p.PaymentID)) return;
          seenSourceIds.add(p.PaymentID);
        }
        const rawDate = parseXeroDate(p.Date, p.DateString);
        const payType = String(p.PaymentType || "").toUpperCase();
        // Money IN: customer invoice payments AND refunds received on supplier credit notes/overpayments/prepayments.
        // Money OUT: supplier bill payments AND refunds paid out on customer credit notes/overpayments/prepayments.
        const isCustomerInvoicePayment = payType === "ACCRECPAYMENT";
        const isSupplierRefund = payType === "APCREDITPAYMENT" || payType === "APOVERPAYMENTPAYMENT" || payType === "APPREPAYMENTPAYMENT";
        const isCustomerRefund = payType === "ARCREDITPAYMENT" || payType === "AROVERPAYMENTPAYMENT" || payType === "ARPREPAYMENTPAYMENT";
        const isReceive = isCustomerInvoicePayment || isSupplierRefund;

        const docObj = p.CreditNote || p.Invoice || p.Prepayment || p.Overpayment || null;
        const contactName = docObj?.Contact?.Name || "";
        const invoiceNum = p.CreditNote?.CreditNoteNumber || p.Invoice?.InvoiceNumber || p.Reference || "";
        let particulars = p.Reference || "Payment";
        if (isSupplierRefund) {
          const kindLabel = payType === "APOVERPAYMENTPAYMENT" ? "overpayment" : (payType === "APPREPAYMENTPAYMENT" ? "prepayment" : "credit");
          particulars = invoiceNum ? `Supplier ${kindLabel} ${invoiceNum} refund` : `Supplier ${kindLabel} refund`;
        } else if (isCustomerRefund) {
          const kindLabel = payType === "AROVERPAYMENTPAYMENT" ? "overpayment" : (payType === "ARPREPAYMENTPAYMENT" ? "prepayment" : "credit");
          particulars = invoiceNum ? `Customer ${kindLabel} ${invoiceNum} refund` : `Customer ${kindLabel} refund`;
        } else if (p.Invoice) {
          particulars = `${p.Invoice.Type === "ACCREC" ? "Invoice" : "Bill"} ${invoiceNum} payment`;
        } else if (p.CreditNote) {
          particulars = `Credit note ${invoiceNum} payment`;
        }

        const total = computeXeroPaymentBaseAmount_(p, accountCurrency, baseCurrency);

        let sourceType = "xero_supplier_payment";
        if (isCustomerInvoicePayment) sourceType = "xero_customer_payment";
        else if (isSupplierRefund) sourceType = "xero_supplier_refund";
        else if (isCustomerRefund) sourceType = "xero_customer_refund";

        results.push({
          sourceId: p.PaymentID,
          sourceType,
          date: rawDate,
          payee: contactName,
          particulars,
          reference: invoiceNum,
          outAmount: isReceive ? 0 : total,
          inAmount: isReceive ? total : 0,
          rawType: p.PaymentType,
          invoiceNumber: invoiceNum,
          isReconciled: true,
          accountingReconciled: p.IsReconciled !== false,
          // Customer invoice payments are Revenue; supplier credit-note refunds offset Outgoings (never Revenue)
          suggestedCategory: isCustomerInvoicePayment ? "Revenue" : (isSupplierRefund ? "Outgoings" : null)
        });
      });
      if (batch.length < XERO_PAGE_SIZE) break;
    }
  } catch (err) {
    console.warn("⚠️ Error fetching Xero Payments:", err.message);
    throw err;
  }

  // 3. Fetch Bank Transfers
  try {
    const xferUrl = `https://api.xero.com/api.xro/2.0/BankTransfers?where=${encodeURIComponent(dateClause)}`;
    const xferRes = await fetchXeroWithRetry_(xferUrl, { method: "GET", headers }, "Xero BankTransfers");
    if (!xferRes.ok) {
      const errText = await xferRes.text().catch(() => "");
      throw new Error(`Xero BankTransfers HTTP ${xferRes.status}: ${errText.slice(0, 200)}`);
    }
    {
      const xferData = await xferRes.json();
      (xferData?.BankTransfers || []).forEach(xf => {
        const fromId = xf.FromBankAccount?.AccountID;
        const toId = xf.ToBankAccount?.AccountID;
        const isFrom = fromId === cleanAccountId;
        const isTo = toId === cleanAccountId;
        if (!isFrom && !isTo) return;

        const fromName = (xf.FromBankAccount?.Name || "").trim();
        const toName = (xf.ToBankAccount?.Name || "").trim();

        // Safe exclusion of internal pot/space transfers within the same bank account:
        // The transfers setting is designed to work with EXTERNAL bank accounts.
        // ALL "pot" / "space" transfers within the same bank account MUST be excluded completely.
        const isFromSub = fromName.includes(":") || fromName.includes(" - ");
        const isToSub = toName.includes(":") || toName.includes(" - ");
        const getParent = (n) => {
          if (n.includes(":")) return n.split(":")[0].trim().toLowerCase();
          if (n.includes(" - ")) return n.split(" - ")[0].trim().toLowerCase();
          return n.toLowerCase();
        };
        const fromParent = getParent(fromName);
        const toParent = getParent(toName);

        const isSameParentHierarchy = (isFromSub || isToSub) && (
          fromParent === toParent ||
          fromName.toLowerCase().startsWith(toName.toLowerCase() + ":") ||
          toName.toLowerCase().startsWith(fromName.toLowerCase() + ":") ||
          fromName.toLowerCase().startsWith(toName.toLowerCase() + " - ") ||
          toName.toLowerCase().startsWith(fromName.toLowerCase() + " - ")
        );

        if (isSameParentHierarchy) {
          // Skip ALL pot transfers within the same bank account
          return;
        }

        const rawDate = parseXeroDate(xf.Date, xf.DateString);
        const lookupCurr = (id) => (accountCurrencyById instanceof Map ? accountCurrencyById.get(id) : accountCurrencyById?.[id]) || "";
        const total = computeXeroBankTransferBaseAmount_(xf, {
          baseCurrency,
          fromCurrency: lookupCurr(fromId) || (isFrom ? accountCurrency : ""),
          toCurrency: lookupCurr(toId) || (isTo ? accountCurrency : ""),
          transferBaseRateByBtId,
          isToFallback: isTo,
        });
        const otherAccountName = isFrom ? (xf.ToBankAccount?.Name || "Other Account") : (xf.FromBankAccount?.Name || "Other Account");

        results.push({
          sourceId: xf.BankTransferID,
          sourceType: "xero_bank_transfer",
          date: rawDate,
          payee: `Transfer ${isFrom ? "to" : "from"} ${otherAccountName}`,
          particulars: `Bank Transfer: ${xf.FromBankAccount?.Name || ""} -> ${xf.ToBankAccount?.Name || ""}`,
          reference: xf.Reference || "Transfer",
          outAmount: isFrom ? total : 0,
          inAmount: isTo ? total : 0,
          rawType: "TRANSFER",
          isReconciled: true,
          accountingReconciled: isFrom ? xf.FromIsReconciled !== false : xf.ToIsReconciled !== false,
          suggestedCategory: "Transfer"
        });
      });
    }
  } catch (err) {
    console.warn("⚠️ Error fetching Xero BankTransfers:", err.message);
    throw err;
  }

  return results;
}

/**
 * Fetches the official Bank Summary report from Xero for a date range.
 * 
 * @param {Object} params
 * @param {string} params.accessToken
 * @param {string} params.tenantId
 * @param {string} params.fromDate YYYY-MM-DD
 * @param {string} params.toDate YYYY-MM-DD
 * @returns {Promise<Object>} Raw Xero Bank Summary Report JSON
 */
export async function fetchXeroBankSummaryReport({ accessToken, tenantId, fromDate, toDate }) {
  if (!accessToken || !tenantId) {
    throw new Error("Missing accessToken or tenantId for fetchXeroBankSummaryReport");
  }

  const url = `https://api.xero.com/api.xro/2.0/Reports/BankSummary?fromDate=${encodeURIComponent(fromDate)}&toDate=${encodeURIComponent(toDate)}`;
  const res = await fetchXeroWithRetry_(url, {
    method: "GET",
    headers: {
      "Authorization": `Bearer ${accessToken}`,
      "Xero-tenant-id": tenantId,
      "Accept": "application/json"
    }
  }, "Xero BankSummary");

  if (!res.ok) {
    const errorText = await res.text();
    throw new Error(`Xero Bank Summary API error (${res.status}): ${errorText}`);
  }

  return await res.json();
}

/**
 * Parses a Xero Bank Summary report into structured bank account reconciliation objects.
 * Dynamically resolves header column indices so it is resilient to Xero column ordering.
 * 
 * @param {Object} reportJson
 * @returns {Array<Object>} List of bank accounts with statement balance, ledger balance, and difference
 */
export function parseXeroBankSummaryReport(reportJson) {
  const report = reportJson?.Reports?.[0];
  if (!report || !Array.isArray(report.Rows)) return [];

  // 1. Locate Header row to map column indexes
  let headerCells = [];
  for (const row of report.Rows) {
    if (row.RowType === "Header" && Array.isArray(row.Cells)) {
      headerCells = row.Cells.map(c => String(c?.Value || "").toLowerCase().trim());
      break;
    }
  }

  const colAccount = headerCells.findIndex(h => h.includes("account") || h.includes("bank"));
  const colOpening = headerCells.findIndex(h => h.includes("opening"));
  const colCashIn = headerCells.findIndex(h => h.includes("in") || h.includes("received"));
  const colCashOut = headerCells.findIndex(h => h.includes("out") || h.includes("spent"));
  const colClosingXero = headerCells.findIndex(h => (h.includes("closing") && !h.includes("statement")) || h.includes("balance in xero"));
  const colStatement = headerCells.findIndex(h => h.includes("statement") || h.includes("bank statement"));
  const colDifference = headerCells.findIndex(h => h.includes("diff") || h.includes("unreconciled"));

  const parseNum = (cell) => {
    if (!cell) return 0;
    const valStr = String(cell.Value || "").trim();
    if (!valStr || valStr === "-" || valStr === "—") return 0;
    const clean = valStr.replace(/[£$€,\s]/g, "").replace(/\((.*?)\)/, "-$1");
    const n = parseFloat(clean);
    return isNaN(n) ? 0 : Math.round(n * 100) / 100;
  };

  const accounts = [];

  function processRow(r) {
    if (r.RowType === "Row" && Array.isArray(r.Cells)) {
      const nameCell = r.Cells[colAccount !== -1 ? colAccount : 0];
      const accountName = String(nameCell?.Value || "").trim();
      if (!accountName || accountName.toLowerCase() === "total" || accountName.toLowerCase().startsWith("total ")) {
        return;
      }

      const accountId = (nameCell?.Attributes || []).find(a => a.Id === "account")?.Value || "";
      const statementCell = colStatement !== -1 ? r.Cells[colStatement] : null;
      const statementValStr = String(statementCell?.Value || "").trim();
      const hasStatementBalance = Boolean(statementValStr && statementValStr !== "-" && statementValStr !== "—");

      const closingXeroBalance = parseNum(colClosingXero !== -1 ? r.Cells[colClosingXero] : r.Cells[4]);
      const statementBalance = hasStatementBalance ? parseNum(statementCell) : null;

      let difference = 0;
      if (colDifference !== -1 && r.Cells[colDifference]) {
        difference = parseNum(r.Cells[colDifference]);
      } else if (hasStatementBalance) {
        difference = Math.round(((statementBalance ?? 0) - closingXeroBalance) * 100) / 100;
      }

      // Reconciled: If statement balance is present, difference must be 0
      const isReconciled = hasStatementBalance ? (Math.abs(difference) < 0.005) : false;

      accounts.push({
        accountId,
        accountName,
        openingBalance: parseNum(colOpening !== -1 ? r.Cells[colOpening] : r.Cells[1]),
        cashIn: parseNum(colCashIn !== -1 ? r.Cells[colCashIn] : r.Cells[2]),
        cashOut: parseNum(colCashOut !== -1 ? r.Cells[colCashOut] : r.Cells[3]),
        closingXeroBalance,
        statementBalance,
        difference,
        hasStatementBalance,
        isReconciled
      });
    } else if (Array.isArray(r.Rows)) {
      r.Rows.forEach(processRow);
    }
  }

  report.Rows.forEach(processRow);
  return accounts;
}

function normalizeXeroIsoDate_(val, dateString = "") {
  if (!val && !dateString) return null;
  const parsed = parseXeroDate(val, dateString);
  return /^\d{4}-\d{2}-\d{2}$/.test(String(parsed || "")) ? parsed : null;
}

function isInternalPotTransfer_(fromNameRaw, toNameRaw) {
  const fromName = String(fromNameRaw || "").trim();
  const toName = String(toNameRaw || "").trim();
  const isFromSub = fromName.includes(":") || fromName.includes(" - ");
  const isToSub = toName.includes(":") || toName.includes(" - ");
  const getParent = (n) => {
    if (n.includes(":")) return n.split(":")[0].trim().toLowerCase();
    if (n.includes(" - ")) return n.split(" - ")[0].trim().toLowerCase();
    return n.toLowerCase();
  };
  const fromParent = getParent(fromName);
  const toParent = getParent(toName);

  return (isFromSub || isToSub) && (
    fromParent === toParent ||
    fromName.toLowerCase().startsWith(toName.toLowerCase() + ":") ||
    toName.toLowerCase().startsWith(fromName.toLowerCase() + ":") ||
    fromName.toLowerCase().startsWith(toName.toLowerCase() + " - ") ||
    toName.toLowerCase().startsWith(fromName.toLowerCase() + " - ")
  );
}

export function computeXeroPaymentBaseAmount_(p, accountCurrency = "GBP", baseCurrency = "GBP") {
  const normBase = String(baseCurrency || "GBP").trim().toUpperCase() || "GBP";
  const normAcct = String(accountCurrency || normBase).trim().toUpperCase() || normBase;
  const isBaseAccount = normAcct === normBase;
  const rawBankAmt = p?.BankAmount != null && p?.BankAmount !== "" ? parseFloat(p.BankAmount) : null;
  const rawInvAmt = parseFloat(p?.Amount) || 0;
  const fxRate = parseFloat(p?.CurrencyRate);
  const docObj = p?.CreditNote || p?.Invoice || p?.Prepayment || p?.Overpayment || null;
  const docCurr = String(docObj?.CurrencyCode || "").trim().toUpperCase();

  if (isBaseAccount && rawBankAmt != null && !Number.isNaN(rawBankAmt)) {
    return Math.round(Math.abs(rawBankAmt) * 100) / 100;
  }
  if (Math.abs(rawInvAmt) > 0) {
    if (docCurr && docCurr === normBase) return Math.round(Math.abs(rawInvAmt) * 100) / 100;
    if (fxRate && !Number.isNaN(fxRate) && fxRate > 0 && fxRate !== 1) {
      return Math.round((Math.abs(rawInvAmt) / fxRate) * 100) / 100;
    }
    return Math.round(Math.abs(rawInvAmt) * 100) / 100;
  }
  if (rawBankAmt != null && !Number.isNaN(rawBankAmt)) {
    if (fxRate && !Number.isNaN(fxRate) && fxRate > 0 && fxRate !== 1) {
      return Math.round((Math.abs(rawBankAmt) / fxRate) * 100) / 100;
    }
    return Math.round(Math.abs(rawBankAmt) * 100) / 100;
  }
  return 0;
}

export function computeXeroBankTransferBaseAmount_(
  xf,
  { baseCurrency = "GBP", fromCurrency = "", toCurrency = "", transferBaseRateByBtId = null, isToFallback = false } = {}
) {
  const normBase = String(baseCurrency || "GBP").trim().toUpperCase() || "GBP";
  const normFrom = String(fromCurrency || xf?.FromBankAccount?.CurrencyCode || "").trim().toUpperCase();
  const normTo = String(toCurrency || xf?.ToBankAccount?.CurrencyCode || "").trim().toUpperCase();
  const rawAmt = Math.abs(parseFloat(xf?.Amount) || 0);
  const fxRate = parseFloat(xf?.CurrencyRate);

  if (normFrom && normFrom === normBase) return Math.round(rawAmt * 100) / 100;
  if (normTo && normTo === normBase) {
    return fxRate && !Number.isNaN(fxRate) && fxRate > 0
      ? Math.round((rawAmt * fxRate) * 100) / 100
      : Math.round(rawAmt * 100) / 100;
  }
  const fromBtId = String(xf?.FromBankTransactionID || "").trim();
  const toBtId = String(xf?.ToBankTransactionID || "").trim();
  const rFrom = fromBtId && transferBaseRateByBtId instanceof Map ? transferBaseRateByBtId.get(fromBtId) : null;
  if (rFrom && Number.isFinite(rFrom) && rFrom > 0) return Math.round((rawAmt / rFrom) * 100) / 100;
  const rTo = toBtId && transferBaseRateByBtId instanceof Map ? transferBaseRateByBtId.get(toBtId) : null;
  if (rTo && Number.isFinite(rTo) && rTo > 0) {
    const toNative = fxRate && !Number.isNaN(fxRate) && fxRate > 0 ? rawAmt * fxRate : rawAmt;
    return Math.round((toNative / rTo) * 100) / 100;
  }
  if (isToFallback && !normFrom && !normTo && fxRate && !Number.isNaN(fxRate) && fxRate > 0 && fxRate !== 1) {
    return Math.round((rawAmt * fxRate) * 100) / 100;
  }
  return Math.round(rawAmt * 100) / 100;
}

/**
 * Fetches Organisation period & year-end lock dates from Xero.
 *
 * @param {string} accessToken
 * @param {string} tenantId
 * @returns {Promise<{ periodLockDate: string|null, endOfYearLockDate: string|null, effectiveLockDate: string|null, financialYearEndMonth: number|null }>}
 */
export async function fetchXeroOrganisationLockDates(accessToken, tenantId) {
  if (!accessToken || !tenantId) {
    throw new Error("Missing accessToken or tenantId for fetchXeroOrganisationLockDates");
  }

  const res = await fetchXeroWithRetry_(
    "https://api.xero.com/api.xro/2.0/Organisation",
    {
      method: "GET",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Xero-tenant-id": tenantId,
        Accept: "application/json",
      },
    },
    "Xero Organisation"
  );

  if (!res.ok) {
    const errorText = await res.text();
    throw new Error(`Xero Organisation API error (${res.status}): ${errorText}`);
  }

  const data = await res.json();
  const org = data?.Organisations?.[0] || {};
  const periodLockDate = normalizeXeroIsoDate_(org.PeriodLockDate);
  const endOfYearLockDate = normalizeXeroIsoDate_(org.EndOfYearLockDate);

  let effectiveLockDate = null;
  if (periodLockDate && endOfYearLockDate) {
    effectiveLockDate = periodLockDate >= endOfYearLockDate ? periodLockDate : endOfYearLockDate;
  } else {
    effectiveLockDate = periodLockDate || endOfYearLockDate || null;
  }

  const fyEndMonthRaw = Number(org.FinancialYearEndMonth);
  const financialYearEndMonth = Number.isInteger(fyEndMonthRaw) && fyEndMonthRaw >= 1 && fyEndMonthRaw <= 12
    ? fyEndMonthRaw
    : null;

  return {
    periodLockDate,
    endOfYearLockDate,
    effectiveLockDate,
    financialYearEndMonth,
  };
}

/**
 * Fetches unreconciled ledger transactions (BankTransactions, Payments on BANK accounts,
 * and BankTransfers) from Xero for a given date range.
 *
 * @param {Object} params
 * @param {string} params.accessToken
 * @param {string} params.tenantId
 * @param {string} params.startDate YYYY-MM-DD
 * @param {string} params.endDate YYYY-MM-DD
 * @param {Array<Object>} [params.accountsMeta] Bank accounts from fetchXeroBankAccounts
 * @returns {Promise<{ items: Array<Object>, warnings: Array<string> }>}
 */
export async function fetchXeroUnreconciledLedgerItems({
  accessToken,
  tenantId,
  startDate,
  endDate,
  accountsMeta = [],
}) {
  if (!accessToken || !tenantId) {
    throw new Error("Missing accessToken or tenantId for fetchXeroUnreconciledLedgerItems");
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(startDate || "")) || !/^\d{4}-\d{2}-\d{2}$/.test(String(endDate || ""))) {
    throw new Error("Invalid startDate or endDate format (expected YYYY-MM-DD).");
  }

  const [startY, startM, startD] = startDate.split("-").map(Number);
  const [endY, endM, endD] = endDate.split("-").map(Number);
  const dateClause = `Date>=DateTime(${startY},${startM},${startD}) AND Date<=DateTime(${endY},${endM},${endD})`;

  const headers = {
    Authorization: `Bearer ${accessToken}`,
    "Xero-tenant-id": tenantId,
    Accept: "application/json",
  };

  const bankMetaById = new Map();
  for (const acc of Array.isArray(accountsMeta) ? accountsMeta : []) {
    const id = String(acc?.id || acc?.AccountID || "").trim().toLowerCase();
    if (!id) continue;
    bankMetaById.set(id, {
      id: acc.id || acc.AccountID,
      name: acc.name || acc.Name || "",
      currency: acc.currency || acc.CurrencyCode || "GBP",
      status: acc.status || acc.Status || "ACTIVE",
    });
  }
  const hasKnownBankMeta = bankMetaById.size > 0;

  const MAX_PAGES = 10;
  const PAGE_SIZE = 100;
  const seenIds = new Set();
  const items = [];
  const warnings = [];

  const fetchBankTransactions = async () => {
    for (let page = 1; page <= MAX_PAGES; page++) {
      const url = `https://api.xero.com/api.xro/2.0/BankTransactions?where=${encodeURIComponent(`IsReconciled==false AND ${dateClause}`)}&page=${page}`;
      const res = await fetchXeroWithRetry_(url, { method: "GET", headers }, `Xero Unreconciled BankTransactions (p${page})`);
      if (res.status === 401) throw new Error("Xero API error (401): Unauthorized");
      if (!res.ok) {
        warnings.push(`Could not read Xero bank transactions (HTTP ${res.status}).`);
        break;
      }
      const data = await res.json();
      const batch = data?.BankTransactions || [];
      for (const tx of batch) {
        const statusUpper = String(tx?.Status || "").toUpperCase();
        if (statusUpper === "DELETED" || statusUpper === "VOIDED") continue;
        if (String(tx?.Type || "").toUpperCase().includes("TRANSFER")) continue;
        const txId = String(tx?.BankTransactionID || "").trim();
        if (txId) {
          if (seenIds.has(txId)) continue;
          seenIds.add(txId);
        }

        let total = Math.abs(parseFloat(tx?.Total) || 0);
        const fxRate = parseFloat(tx?.CurrencyRate);
        if (fxRate && !isNaN(fxRate) && fxRate > 0 && fxRate !== 1) {
          total = Math.round((total / fxRate) * 100) / 100;
        }
        total = Math.round(total * 100) / 100;
        if (total < 0.005) continue;

        const isSpend = String(tx?.Type || "").toUpperCase().startsWith("SPEND");
        const direction = isSpend ? "out" : "in";
        const accountId = String(tx?.BankAccount?.AccountID || "").trim();
        const meta = accountId ? bankMetaById.get(accountId.toLowerCase()) : null;
        const accountName = String(tx?.BankAccount?.Name || meta?.name || "").trim();
        const contact = String(tx?.Contact?.Name || "").trim();
        const firstDesc = (tx?.LineItems || []).map((li) => String(li?.Description || "").trim()).find(Boolean) || "";
        const reference = String(tx?.Reference || "").trim();
        const date = normalizeXeroIsoDate_(tx?.Date, tx?.DateString) || startDate;

        items.push({
          id: txId || `bt_${date}_${total}_${items.length}`,
          sourceType: "bank_transaction",
          typeLabel: isSpend ? "Spend money" : "Receive money",
          date,
          accountId,
          accountName,
          contact,
          description: firstDesc || reference || (isSpend ? "Spend money" : "Receive money"),
          reference,
          direction,
          amount: total,
          signedAmount: direction === "out" ? -total : total,
        });
      }
      if (batch.length < PAGE_SIZE) break;
    }
  };

  const fetchPayments = async () => {
    for (let page = 1; page <= MAX_PAGES; page++) {
      const url = `https://api.xero.com/api.xro/2.0/Payments?where=${encodeURIComponent(`IsReconciled==false AND ${dateClause}`)}&page=${page}`;
      const res = await fetchXeroWithRetry_(url, { method: "GET", headers }, `Xero Unreconciled Payments (p${page})`);
      if (res.status === 401) throw new Error("Xero API error (401): Unauthorized");
      if (!res.ok) {
        warnings.push(`Could not read Xero payments (HTTP ${res.status}).`);
        break;
      }
      const data = await res.json();
      const batch = data?.Payments || [];
      for (const p of batch) {
        if (String(p?.Status || "").toUpperCase() === "DELETED") continue;
        const acctId = String(p?.Account?.AccountID || "").trim();
        const acctKey = acctId.toLowerCase();
        // Filter strictly to BANK accounts when bank metadata is known (skip DLA / clearing accounts)
        if (hasKnownBankMeta && (!acctKey || !bankMetaById.has(acctKey))) {
          continue;
        }
        const payId = String(p?.PaymentID || "").trim();
        if (payId) {
          if (seenIds.has(payId)) continue;
          seenIds.add(payId);
        }

        const meta = acctKey ? bankMetaById.get(acctKey) : null;
        const total = Math.round(computeXeroPaymentBaseAmount_(p, meta?.currency || "GBP") * 100) / 100;
        if (total < 0.005) continue;

        const payType = String(p?.PaymentType || "").toUpperCase();
        const isCustomerInvoicePayment = payType === "ACCRECPAYMENT";
        const isSupplierRefund = payType === "APCREDITPAYMENT" || payType === "APOVERPAYMENTPAYMENT" || payType === "APPREPAYMENTPAYMENT";
        const isCustomerRefund = payType === "ARCREDITPAYMENT" || payType === "AROVERPAYMENTPAYMENT" || payType === "ARPREPAYMENTPAYMENT";
        const isReceive = isCustomerInvoicePayment || isSupplierRefund;
        const direction = isReceive ? "in" : "out";

        const docObj = p?.CreditNote || p?.Invoice || p?.Prepayment || p?.Overpayment || null;
        const contact = String(docObj?.Contact?.Name || "").trim();
        const invoiceNum = String(p?.CreditNote?.CreditNoteNumber || p?.Invoice?.InvoiceNumber || p?.Reference || "").trim();
        let typeLabel = "Bill payment";
        if (isCustomerInvoicePayment) typeLabel = "Invoice payment";
        else if (isSupplierRefund) typeLabel = "Supplier refund";
        else if (isCustomerRefund) typeLabel = "Customer refund";

        let description = String(p?.Reference || "").trim();
        if (!description) {
          description = invoiceNum ? `${typeLabel} (${invoiceNum})` : typeLabel;
        }
        const date = normalizeXeroIsoDate_(p?.Date, p?.DateString) || startDate;

        items.push({
          id: payId || `pay_${date}_${total}_${items.length}`,
          sourceType: "payment",
          typeLabel,
          date,
          accountId: acctId,
          accountName: String(p?.Account?.Name || meta?.name || "").trim(),
          contact,
          description,
          reference: invoiceNum,
          direction,
          amount: total,
          signedAmount: direction === "out" ? -total : total,
        });
      }
      if (batch.length < PAGE_SIZE) break;
    }
  };

  const fetchBankTransfers = async () => {
    const url = `https://api.xero.com/api.xro/2.0/BankTransfers?where=${encodeURIComponent(dateClause)}`;
    const res = await fetchXeroWithRetry_(url, { method: "GET", headers }, "Xero Unreconciled BankTransfers");
    if (res.status === 401) throw new Error("Xero API error (401): Unauthorized");
    if (!res.ok) {
      warnings.push(`Could not read Xero bank transfers (HTTP ${res.status}).`);
      return;
    }
    const data = await res.json();
    for (const xf of data?.BankTransfers || []) {
      const fromName = String(xf?.FromBankAccount?.Name || "").trim();
      const toName = String(xf?.ToBankAccount?.Name || "").trim();
      if (isInternalPotTransfer_(fromName, toName)) continue;

      const baseAmount = Math.round(Math.abs(parseFloat(xf?.Amount) || 0) * 100) / 100;
      const fxRate = parseFloat(xf?.CurrencyRate);
      const date = normalizeXeroIsoDate_(xf?.Date, xf?.DateString) || startDate;
      const reference = String(xf?.Reference || "").trim();
      const xfId = String(xf?.BankTransferID || `xfer_${date}_${baseAmount}`).trim();

      if (xf?.FromIsReconciled === false && baseAmount >= 0.005) {
        const fromId = String(xf?.FromBankAccount?.AccountID || "").trim();
        const meta = fromId ? bankMetaById.get(fromId.toLowerCase()) : null;
        items.push({
          id: `${xfId}:from`,
          sourceType: "bank_transfer",
          typeLabel: "Bank transfer",
          date,
          accountId: fromId,
          accountName: fromName || meta?.name || "",
          contact: toName ? `To ${toName}` : "Bank transfer",
          description: `Transfer to ${toName || "other account"}`,
          reference,
          direction: "out",
          amount: baseAmount,
          signedAmount: -baseAmount,
        });
      }

      if (xf?.ToIsReconciled === false && baseAmount >= 0.005) {
        let toAmount = baseAmount;
        if (fxRate && !isNaN(fxRate) && fxRate > 0 && fxRate !== 1) {
          toAmount = Math.round((baseAmount * fxRate) * 100) / 100;
        }
        const toId = String(xf?.ToBankAccount?.AccountID || "").trim();
        const meta = toId ? bankMetaById.get(toId.toLowerCase()) : null;
        items.push({
          id: `${xfId}:to`,
          sourceType: "bank_transfer",
          typeLabel: "Bank transfer",
          date,
          accountId: toId,
          accountName: toName || meta?.name || "",
          contact: fromName ? `From ${fromName}` : "Bank transfer",
          description: `Transfer from ${fromName || "other account"}`,
          reference,
          direction: "in",
          amount: toAmount,
          signedAmount: toAmount,
        });
      }
    }
  };

  await Promise.all([fetchBankTransactions(), fetchPayments(), fetchBankTransfers()]);

  items.sort((a, b) => {
    const dc = String(a.date || "").localeCompare(String(b.date || ""));
    if (dc !== 0) return dc;
    return String(a.accountName || "").localeCompare(String(b.accountName || ""));
  });

  return { items, warnings };
}

/**
 * Fetches inflows into a client's dedicated tax savings reserve account(s)
 * between `fromDate` and `toDate` (inclusive) from Xero.
 *
 * Unlike `fetchXeroAccountTransactions`, internal bank pot/space transfers
 * (e.g. `Starling Bank` -> `Starling Bank:Tax`) MUST be included because
 * clients frequently move monthly tax reserves into a linked tax space.
 */
export async function fetchXeroTaxReserveInflows({
  accessToken,
  tenantId,
  fromDate,
  toDate,
  taxReserveAccounts = [],
  baseCurrency = "GBP",
}) {
  if (!accessToken || !tenantId) {
    throw new Error("Missing accessToken or tenantId for fetchXeroTaxReserveInflows");
  }
  const isoRe = /^\d{4}-\d{2}-\d{2}$/;
  if (!isoRe.test(String(fromDate || "")) || !isoRe.test(String(toDate || ""))) {
    return [];
  }
  const normName_ = (s) => String(s || "").trim().toLowerCase().replace(/[^a-z0-9]/g, "");
  const round2_ = (n) => Math.round((Number(n) || 0) * 100) / 100;

  const idSet = new Set();
  const nameSet = new Set();
  for (const a of Array.isArray(taxReserveAccounts) ? taxReserveAccounts : []) {
    const aid = String(a?.id || a?.accountId || "").trim().toLowerCase();
    const nm = normName_(typeof a === "string" ? a : a?.name);
    if (aid) idSet.add(aid);
    if (nm) nameSet.add(nm);
  }
  if (idSet.size === 0 && nameSet.size === 0) return [];

  const isTaxReserveMatch_ = (id, name) => {
    const cid = String(id || "").trim().toLowerCase();
    const cnm = normName_(name);
    return Boolean((cid && idSet.has(cid)) || (cnm && nameSet.has(cnm)));
  };

  const [fy, fm, fd] = fromDate.split("-").map(Number);
  const [ty, tm, td] = toDate.split("-").map(Number);
  const dateClause = `Date>=DateTime(${fy},${fm},${fd})&&Date<=DateTime(${ty},${tm},${td})`;
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    "Xero-tenant-id": tenantId,
    Accept: "application/json",
  };

  const makeAuthError_ = (status, label) => {
    const err = new Error(`Xero ${label} authentication error (${status})`);
    err.statusCode = status;
    return err;
  };

  const postedInflows = [];
  const postedAccountKeys = new Set();
  const markPostedAccount_ = (id, name) => {
    const cid = String(id || "").trim().toLowerCase();
    const cnm = normName_(name);
    if (cid) postedAccountKeys.add(`id:${cid}`);
    if (cnm) postedAccountKeys.add(`nm:${cnm}`);
  };
  const hasPostedForAccount_ = (id, name) => {
    const cid = String(id || "").trim().toLowerCase();
    const cnm = normName_(name);
    return Boolean(
      (cid && postedAccountKeys.has(`id:${cid}`)) ||
      (cnm && postedAccountKeys.has(`nm:${cnm}`))
    );
  };

  const fetchTransfers = async () => {
    const url = `https://api.xero.com/api.xro/2.0/BankTransfers?where=${encodeURIComponent(dateClause)}`;
    const res = await fetchXeroWithRetry_(url, { method: "GET", headers }, "Xero Tax Reserve BankTransfers");
    if (res.status === 401 || res.status === 403) throw makeAuthError_(res.status, "BankTransfers");
    if (!res.ok) {
      console.warn(`[xeroService] Tax reserve BankTransfers HTTP ${res.status}`);
      return;
    }
    const data = await res.json();
    for (const xf of data?.BankTransfers || []) {
      const toId = String(xf?.ToBankAccount?.AccountID || "").trim();
      const toName = String(xf?.ToBankAccount?.Name || "").trim();
      const fromId = String(xf?.FromBankAccount?.AccountID || "").trim();
      const fromName = String(xf?.FromBankAccount?.Name || "").trim();
      if (!isTaxReserveMatch_(toId, toName)) continue;
      if (isTaxReserveMatch_(fromId, fromName)) continue;

      const amt = round2_(computeXeroBankTransferBaseAmount_(xf, {
        baseCurrency,
        fromCurrency: bankCurrencyById.get(fromId) || "",
        toCurrency: bankCurrencyById.get(toId) || "",
        isToFallback: true,
      }));
      if (amt < 0.01) continue;

      const transferDate = normalizeXeroIsoDate_(xf?.Date, xf?.DateString) || fromDate;
      if (transferDate < fromDate || transferDate > toDate) continue;

      postedInflows.push({
        id: String(xf?.BankTransferID || `xero_xf_${transferDate}_${amt}`),
        transferDate,
        transferYm: transferDate.slice(0, 7),
        amount: amt,
        accountName: toName || "Tax reserve",
        fromAccountName: fromName,
        reference: String(xf?.Reference || (fromName ? `Transfer from ${fromName}` : "Bank transfer")).trim().slice(0, 160),
        source: "xero",
        isPendingBankFeed: false,
      });
      markPostedAccount_(toId, toName);
    }
  };

  const interestAccountCodes = new Set();
  const bankCurrencyById = new Map();
  const fetchInterestAccountCodes = async () => {
    try {
      const acctWhere = 'Type=="BANK"||Type=="REVENUE"||Type=="OTHERINCOME"';
      const url = `https://api.xero.com/api.xro/2.0/Accounts?where=${encodeURIComponent(acctWhere)}`;
      const res = await fetchXeroWithRetry_(url, { method: "GET", headers }, "Xero Interest Accounts");
      if (!res.ok) return;
      const data = await res.json();
      for (const acc of data?.Accounts || []) {
        if (String(acc?.Type || "").toUpperCase() === "BANK" && acc?.AccountID && acc?.CurrencyCode) {
          bankCurrencyById.set(String(acc.AccountID).trim(), String(acc.CurrencyCode).trim().toUpperCase());
        } else if (/interest/i.test(String(acc?.Name || ""))) {
          const code = String(acc?.Code || "").trim().toLowerCase();
          if (code) interestAccountCodes.add(code);
        }
      }
    } catch {
      // Non-fatal; regex matching on descriptions/references still applies
    }
  };

  const fetchReceives = async () => {
    const btWhere = `Type=="RECEIVE"&&Status!="DELETED"&&Status!="VOIDED"&&${dateClause}`;
    for (let page = 1; page <= 3; page++) {
      const url = `https://api.xero.com/api.xro/2.0/BankTransactions?where=${encodeURIComponent(btWhere)}&page=${page}`;
      const res = await fetchXeroWithRetry_(url, { method: "GET", headers }, `Xero Tax Reserve BankTransactions (p${page})`);
      if (res.status === 401 || res.status === 403) throw makeAuthError_(res.status, "BankTransactions");
      if (!res.ok) {
        console.warn(`[xeroService] Tax reserve BankTransactions HTTP ${res.status}`);
        break;
      }
      const data = await res.json();
      const batch = Array.isArray(data?.BankTransactions) ? data.BankTransactions : [];
      for (const bt of batch) {
        const rawType = String(bt?.Type || "").toUpperCase();
        if (rawType.includes("TRANSFER")) continue;
        const acctId = String(bt?.BankAccount?.AccountID || "").trim();
        const acctName = String(bt?.BankAccount?.Name || "").trim();
        if (!isTaxReserveMatch_(acctId, acctName)) continue;

        const contactName = String(bt?.Contact?.Name || "").trim();
        const lineItems = Array.isArray(bt?.LineItems) ? bt.LineItems : [];
        const descriptions = lineItems.map((l) => l?.Description || "");
        const accountCodes = lineItems.map((l) => l?.AccountCode || "");
        if (isBankInterestInflow({ contactName, reference: bt?.Reference || "", descriptions, accountCodes, interestAccountCodes })) {
          continue;
        }

        const rawBtAmt = Math.abs(parseFloat(bt?.Total) || 0);
        const btFxRate = parseFloat(bt?.CurrencyRate);
        const amt = round2_(btFxRate && !Number.isNaN(btFxRate) && btFxRate > 0 && btFxRate !== 1 ? rawBtAmt / btFxRate : rawBtAmt);
        if (amt < 0.01) continue;

        const transferDate = normalizeXeroIsoDate_(bt?.Date, bt?.DateString) || fromDate;
        if (transferDate < fromDate || transferDate > toDate) continue;

        const ref = String(bt?.Reference || contactName || "Bank deposit").trim().slice(0, 160);
        postedInflows.push({
          id: String(bt?.BankTransactionID || `xero_bt_${transferDate}_${amt}`),
          transferDate,
          transferYm: transferDate.slice(0, 7),
          amount: amt,
          accountName: acctName || "Tax reserve",
          fromAccountName: contactName,
          reference: ref,
          source: "xero",
          isPendingBankFeed: false,
        });
        markPostedAccount_(acctId, acctName);
      }
      if (batch.length < 100) break;
    }
  };

  let summaryReport = null;
  const fetchSummary = async () => {
    try {
      summaryReport = await fetchXeroBankSummaryReport({
        accessToken,
        tenantId,
        fromDate,
        toDate,
      });
    } catch (err) {
      if (/\(401\)|\(403\)/.test(String(err?.message || ""))) {
        throw makeAuthError_(String(err?.message || "").includes("403") ? 403 : 401, "BankSummary");
      }
      console.warn(`[xeroService] Tax reserve BankSummary warning:`, err?.message || err);
    }
  };

  await fetchInterestAccountCodes();
  const results = await Promise.allSettled([fetchTransfers(), fetchReceives(), fetchSummary()]);
  for (const r of results) {
    if (r.status === "rejected" && (r.reason?.statusCode === 401 || r.reason?.statusCode === 403)) {
      throw r.reason;
    }
  }

  // Fallback for unreconciled bank-feed inflows (statement balance > Xero ledger balance)
  if (summaryReport) {
    const parsedSummary = parseXeroBankSummaryReport(summaryReport);
    for (const acc of parsedSummary) {
      if (!isTaxReserveMatch_(acc.accountId, acc.accountName)) continue;
      if (hasPostedForAccount_(acc.accountId, acc.accountName)) continue;
      if (!acc.hasStatementBalance || acc.statementBalance === null) continue;
      const diff = round2_(Number(acc.statementBalance) - Number(acc.closingXeroBalance || 0));
      if (diff > 0.01) {
        const keyPart = normName_(acc.accountId || acc.accountName) || "tax";
        postedInflows.push({
          id: `xero_feed_${keyPart}_${toDate}`,
          transferDate: toDate,
          transferYm: toDate.slice(0, 7),
          amount: diff,
          accountName: acc.accountName || "Tax reserve",
          fromAccountName: "",
          reference: "Pending bank feed inflow (unreconciled)",
          source: "xero_bank_feed",
          isPendingBankFeed: true,
        });
      }
    }
  }

  postedInflows.sort((a, b) => {
    const dc = String(a.transferDate || "").localeCompare(String(b.transferDate || ""));
    if (dc !== 0) return dc;
    return String(a.id || "").localeCompare(String(b.id || ""));
  });

  return postedInflows;
}

