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

  const data = await res.json();
  if (!res.ok) {
    const errorMsg = data.error_description || data.error || JSON.stringify(data);
    throw new Error(`Xero token exchange failed: ${errorMsg}`);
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
    createdDateUtc: conn.createdDateUtc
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

  const data = await res.json();
  if (!res.ok) {
    const errorMsg = data.error_description || data.error || JSON.stringify(data);
    throw new Error(`Xero token refresh failed: ${errorMsg}`);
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
 * @param {string} params.startDate YYYY-MM-DD
 * @param {string} params.endDate YYYY-MM-DD
 * @returns {Promise<Array<Object>>} Normalized bank transaction objects
 */
export async function fetchXeroAccountTransactions({ accessToken, tenantId, accountId, accountCurrency = "GBP", startDate, endDate }) {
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

  // 1. Fetch direct Spend/Receive Bank Transactions (paginated so Xero returns full LineItems)
  try {
    for (let page = 1; page <= MAX_XERO_PAGES; page++) {
      const btUrl = `https://api.xero.com/api.xro/2.0/BankTransactions?where=BankAccount.AccountID%3D%3Dguid(%22${cleanAccountId}%22)%20AND%20${encodeURIComponent(dateClause)}&page=${page}`;
      const btRes = await fetchXeroWithRetry_(btUrl, { method: "GET", headers }, `Xero BankTransactions (page ${page})`);
      if (!btRes.ok) break;
      const btData = await btRes.json();
      const batch = btData?.BankTransactions || [];
      batch.forEach(tx => {
        if (tx.Status === "DELETED") return;
        // Skip transfer transactions: they are retrieved with full from/to account context by BankTransfers below
        if (String(tx.Type || "").toUpperCase().includes("TRANSFER")) return;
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
          isReconciled: true
        });
      });
      if (batch.length < XERO_PAGE_SIZE) break;
    }
  } catch (err) {
    console.warn("⚠️ Error fetching Xero BankTransactions:", err.message);
  }

  // 2. Fetch Invoice & Bill Payments (and Credit Note / Overpayment / Prepayment Refunds) tied to this Bank Account
  try {
    for (let page = 1; page <= MAX_XERO_PAGES; page++) {
      const payUrl = `https://api.xero.com/api.xro/2.0/Payments?where=Account.AccountID%3D%3Dguid(%22${cleanAccountId}%22)%20AND%20${encodeURIComponent(dateClause)}&page=${page}`;
      const payRes = await fetchXeroWithRetry_(payUrl, { method: "GET", headers }, `Xero Payments (page ${page})`);
      if (!payRes.ok) break;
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

        // Convert multi-currency payments to correct equivalent GBP amount:
        // 1. In Xero, p.BankAmount is the actual monetary impact in the bank account's currency (read-only).
        //    p.Amount is in the currency of the invoice being paid.
        // 2. If the bank account is GBP (base currency), p.BankAmount is the exact GBP cash received/paid.
        // 3. If the bank account itself is foreign, convert using p.CurrencyRate (Foreign / Rate = Base).
        const isBaseAccount = !accountCurrency || String(accountCurrency).toUpperCase() === "GBP";
        const rawBankAmt = p.BankAmount != null && p.BankAmount !== "" ? parseFloat(p.BankAmount) : null;
        const rawInvAmt = parseFloat(p.Amount) || 0;
        const fxRate = parseFloat(p.CurrencyRate);
        let total = 0;

        if (rawBankAmt != null && !isNaN(rawBankAmt)) {
          if (isBaseAccount) {
            total = Math.abs(rawBankAmt);
          } else if (fxRate && !isNaN(fxRate) && fxRate > 0 && fxRate !== 1) {
            total = Math.round((Math.abs(rawBankAmt) / fxRate) * 100) / 100;
          } else {
            total = Math.abs(rawBankAmt);
          }
        } else if (fxRate && !isNaN(fxRate) && fxRate > 0 && fxRate !== 1) {
          total = Math.round((Math.abs(rawInvAmt) / fxRate) * 100) / 100;
        } else {
          total = Math.abs(rawInvAmt);
        }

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
          // Customer invoice payments are Revenue; supplier credit-note refunds offset Outgoings (never Revenue)
          suggestedCategory: isCustomerInvoicePayment ? "Revenue" : (isSupplierRefund ? "Outgoings" : null)
        });
      });
      if (batch.length < XERO_PAGE_SIZE) break;
    }
  } catch (err) {
    console.warn("⚠️ Error fetching Xero Payments:", err.message);
  }

  // 3. Fetch Bank Transfers
  try {
    const xferUrl = `https://api.xero.com/api.xro/2.0/BankTransfers?where=${encodeURIComponent(dateClause)}`;
    const xferRes = await fetchXeroWithRetry_(xferUrl, { method: "GET", headers }, "Xero BankTransfers");
    if (xferRes.ok) {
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
        let total = Math.abs(parseFloat(xf.Amount) || 0);
        const fxRate = parseFloat(xf.CurrencyRate);
        if (isTo && fxRate && !isNaN(fxRate) && fxRate > 0 && fxRate !== 1) {
          // In Xero BankTransfers, Amount is in FromBankAccount currency, and CurrencyRate is From -> To conversion rate
          total = Math.round((total * fxRate) * 100) / 100;
        }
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
          suggestedCategory: "Transfer"
        });
      });
    }
  } catch (err) {
    console.warn("⚠️ Error fetching Xero BankTransfers:", err.message);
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

