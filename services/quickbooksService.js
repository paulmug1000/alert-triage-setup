/**
 * ============================================================================
 * QUICKBOOKS (INTUIT) OAUTH 2.0 & API SERVICE
 * ============================================================================
 * 
 * Handles QuickBooks Online OAuth 2.0 with PKCE (RFC 7636), token exchanges,
 * rolling token refreshes, and company metadata resolution via Intuit API.
 */

import { fetchQuickBooksWithRetry_ } from "./nativeConnectorUtils.js";
import { isBankInterestInflow } from "../utils/taxesKpiHelper.js";

const QB_AUTH_URL = "https://appcenter.intuit.com/connect/oauth2";
const QB_TOKEN_URL = "https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer";
const QB_REVOKE_URL = "https://developer.api.intuit.com/v2/oauth2/tokens/revoke";
const QB_SCOPES = "com.intuit.quickbooks.accounting openid profile email";

export function assertValidQBRealmId(realmId) {
  const clean = String(realmId || "").trim();
  if (!/^\d{1,30}$/.test(clean)) {
    throw new Error("Invalid QuickBooks company ID (realmId).");
  }
  return clean;
}

/**
 * Resolves QuickBooks Client credentials from environment or sheet parameters.
 */
export function getQBCredentials(customClientId, customClientSecret) {
  const clientId = customClientId || process.env.QB_CLIENT_ID;
  const clientSecret = customClientSecret || process.env.QB_CLIENT_SECRET;

  if (!clientId || !clientSecret) {
    throw new Error("QuickBooks OAuth credentials missing (QB_CLIENT_ID / QB_CLIENT_SECRET not set).");
  }

  return { clientId, clientSecret };
}

/**
 * Builds the Intuit authorization consent URL with PKCE.
 * 
 * @param {Object} params
 * @param {string} params.redirectUri
 * @param {string} params.state
 * @param {string} [params.codeChallenge]
 * @returns {string} Fully qualified authorization URL
 */
export function buildQBAuthUrl({ redirectUri, state, codeChallenge }) {
  const { clientId } = getQBCredentials();

  const url = new URL(QB_AUTH_URL);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("scope", QB_SCOPES);
  url.searchParams.set("state", state);

  if (codeChallenge) {
    url.searchParams.set("code_challenge", codeChallenge);
    url.searchParams.set("code_challenge_method", "S256");
  }

  return url.toString();
}

/**
 * Exchanges authorization code for access & refresh tokens.
 */
export function exchangeQBCodeForTokens({ code, redirectUri, codeVerifier, customClientId = undefined, customClientSecret = undefined }) {
  const { clientId, clientSecret } = getQBCredentials(customClientId, customClientSecret);

  const bodyParams = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: redirectUri
  });

  if (codeVerifier) {
    bodyParams.set("code_verifier", codeVerifier);
  }

  const basicAuth = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");

  return fetch(QB_TOKEN_URL, {
    method: "POST",
    headers: {
      "Authorization": `Basic ${basicAuth}`,
      "Content-Type": "application/x-www-form-urlencoded",
      "Accept": "application/json"
    },
    body: bodyParams.toString(),
    redirect: "manual",
  }).then(async (res) => {
    if (res.status >= 300 && res.status < 400) {
      throw new Error(`QuickBooks token exchange failed: unexpected redirect (HTTP ${res.status}).`);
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
      throw new Error(`QuickBooks token exchange failed: ${errorMsg}`);
    }
    if (!data.access_token) {
      throw new Error("QuickBooks token exchange failed: missing access token in response.");
    }

    return {
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      expiresIn: data.expires_in, // typically 3600s
      refreshTokenExpiresIn: data.x_refresh_token_expires_in, // typically ~100 days
      scope: data.scope || ""
    };
  });
}

/**
 * Refreshes an expired or expiring QuickBooks access token using the rolling refresh token.
 */
export function refreshQBTokens(refreshToken, customClientId, customClientSecret) {
  const { clientId, clientSecret } = getQBCredentials(customClientId, customClientSecret);

  const bodyParams = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: refreshToken
  });

  const basicAuth = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");

  return fetch(QB_TOKEN_URL, {
    method: "POST",
    headers: {
      "Authorization": `Basic ${basicAuth}`,
      "Content-Type": "application/x-www-form-urlencoded",
      "Accept": "application/json"
    },
    body: bodyParams.toString(),
    redirect: "manual",
  }).then(async (res) => {
    if (res.status >= 300 && res.status < 400) {
      throw new Error(`QuickBooks token refresh failed: unexpected redirect (HTTP ${res.status}).`);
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
      throw new Error(`QuickBooks token refresh failed: ${errorMsg}`);
    }
    if (!data.access_token) {
      throw new Error("QuickBooks token refresh failed: missing access token in response.");
    }

    return {
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      expiresIn: data.expires_in
    };
  });
}

/**
 * Resolves the Company Info (Name, etc.) from QuickBooks Online API.
 */
export async function getQBCompanyInfo(accessToken, realmId, { fetchImpl = null, sleepImpl = null } = {}) {
  if (!realmId || !accessToken) return null;

  try {
    const safeRealmId = assertValidQBRealmId(realmId);
    const url = `https://quickbooks.api.intuit.com/v3/company/${safeRealmId}/companyinfo/${safeRealmId}?minorversion=73`;
    const res = await fetchQuickBooksWithRetry_(
      url,
      {
        method: "GET",
        headers: {
          "Authorization": `Bearer ${accessToken}`,
          "Accept": "application/json"
        },
      },
      { label: "QB CompanyInfo", maxRetries: 2, fetchImpl, sleepImpl }
    );

    if (res.status === 401 || res.status === 403) {
      return { authErrorStatus: res.status };
    }
    if (!res.ok) {
      console.warn(`⚠️ getQBCompanyInfo returned HTTP ${res.status}`);
      return {
        errorStatus: res.status || 502,
        errorMessage: `QuickBooks company verification failed (HTTP ${res.status}).`,
      };
    }

    const data = res.json;
    const info = data?.CompanyInfo;
    return {
      companyName: info?.CompanyName || info?.LegalName || "",
      fiscalYearStartMonth: info?.FiscalYearStartMonth || "",
      country: info?.Country || ""
    };
  } catch (err) {
    console.warn("⚠️ getQBCompanyInfo fetch error:", err.message);
    return {
      errorStatus: 502,
      errorMessage: err?.message || "QuickBooks company verification failed.",
    };
  }
}

/**
 * Revokes an access or refresh token with Intuit.
 */
export async function revokeQBToken(token, customClientId, customClientSecret) {
  if (!token) return true;
  try {
    const { clientId, clientSecret } = getQBCredentials(customClientId, customClientSecret);
    const basicAuth = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");

    const bodyParams = new URLSearchParams({ token });
    const res = await fetch(QB_REVOKE_URL, {
      method: "POST",
      headers: {
        "Authorization": `Basic ${basicAuth}`,
        "Content-Type": "application/x-www-form-urlencoded"
      },
      body: bodyParams.toString(),
      redirect: "manual",
    });

    return res.ok;
  } catch (err) {
    console.warn("⚠️ revokeQBToken error:", err.message);
    return false;
  }
}

/**
 * Fetches bank accounts and non-cash financial accounts (e.g. credit cards, line of credit)
 * from QuickBooks Online API for a specific company (realmId).
 * 
 * @param {string} accessToken Active access token
 * @param {string} realmId Intuit company ID
 * @returns {Promise<Array<{ id: string, name: string, code: string, subType: string, currency: string, status: string, type: string, accountType: string }>>}
 */
export async function fetchQuickBooksBankAccounts(accessToken, realmId, { fetchImpl = null, sleepImpl = null } = {}) {
  if (!accessToken || !realmId) {
    throw new Error("Missing accessToken or realmId for fetchQuickBooksBankAccounts");
  }
  const safeRealmId = assertValidQBRealmId(realmId);

  // Fetch Bank, Credit Card, and potential financial liability/asset accounts
  const query = "SELECT * FROM Account WHERE AccountType IN ('Bank', 'Credit Card', 'Other Current Liability', 'Other Current Asset') MAXRESULTS 1000";
  const url = `https://quickbooks.api.intuit.com/v3/company/${safeRealmId}/query?query=${encodeURIComponent(query)}&minorversion=73`;
  const res = await fetchQuickBooksWithRetry_(
    url,
    {
      method: "GET",
      headers: {
        "Authorization": `Bearer ${accessToken}`,
        "Accept": "application/json"
      },
    },
    { label: "QB BankAccounts", maxRetries: 2, fetchImpl, sleepImpl }
  );

  if (!res.ok) {
    const errorText = res.text;
    throw new Error(`QuickBooks API error (${res.status}): ${errorText}`);
  }

  const data = res.json;
  const rawAccounts = data?.QueryResponse?.Account || [];

  const relevantSubTypes = new Set(["LineOfCredit", "LoanPayable", "CashOnHand"]);
  const relevantKeywords = /credit|card|amex|loan|borrow|overdraft|line of credit|capital on tap|barclaycard/i;
  const excludedKeywords = /tax|vat|paye|nic|pension|wages|salary|salaries|accrual|depreciation|dividend|debtor|prepayment|stock|provision/i;

  const filteredAccounts = rawAccounts.filter(acc => {
    // 1. All Bank and Credit Card accounts are always included
    if (acc.AccountType === "Bank" || acc.AccountType === "Credit Card") {
      return true;
    }

    const name = String(acc.Name || "").trim();
    const subType = String(acc.AccountSubType || "").trim();

    // 2. Specific financial subtypes under Other Current Liability / Asset
    if (relevantSubTypes.has(subType)) {
      return true;
    }

    // 3. Bank or savings accounts misclassified under other asset types
    if (/(?:savings|bank)\s*account/i.test(name)) {
      return true;
    }

    // 4. Accounts matching card, loan, or credit keywords that are NOT general ledger control/tax accounts
    if (relevantKeywords.test(name) && !excludedKeywords.test(name)) {
      return true;
    }

    return false;
  });

  return filteredAccounts.map(acc => {
    const rawBal = acc.CurrentBalance;
    const parsedBal = rawBal !== undefined && rawBal !== null && rawBal !== "" ? Number(rawBal) : NaN;
    const hasBal = Number.isFinite(parsedBal);
    return {
      id: acc.Id || "",
      name: acc.Name || "",
      code: acc.AcctNum || "",
      subType: acc.AccountSubType || "",
      currency: acc.CurrencyRef?.value || "",
      status: acc.Active ? "ACTIVE" : "INACTIVE",
      type: acc.AccountType === "Credit Card" ? "CREDIT_CARD" : (acc.AccountType || "BANK"),
      accountType: acc.AccountType === "Credit Card" ? "Credit card" : (acc.AccountType === "Bank" ? "Bank" : (acc.AccountType || "Bank")),
      currentBalance: hasBal ? Math.round(parsedBal * 100) / 100 : null,
      balanceSource: hasBal ? "ledger" : "",
    };
  });
}

/**
 * Resolves a QuickBooks transaction amount in the company's home currency.
 */
function resolveQbHomeAmount_(obj, amountField = "TotalAmt") {
  if (obj?.HomeTotalAmt != null && obj.HomeTotalAmt !== "") {
    return Math.round(Math.abs(parseFloat(obj.HomeTotalAmt) || 0) * 100) / 100;
  }
  const raw = Math.abs(parseFloat(obj?.[amountField]) || 0);
  const exRate = parseFloat(obj?.ExchangeRate);
  if (Number.isFinite(exRate) && exRate > 0 && exRate !== 1) {
    return Math.round((raw * exRate) * 100) / 100;
  }
  return Math.round(raw * 100) / 100;
}

/**
 * Returns true if all provided account names represent sub-accounts/pots
 * belonging to the same parent bank account (QuickBooks `:` separator).
 */
function isInternalPotHierarchy_(accountNames = []) {
  const clean = (accountNames || []).map(n => String(n || "").trim()).filter(Boolean);
  if (clean.length < 2) return false;
  if (!clean.some(n => n.includes(":"))) return false;
  const parents = clean.map(n => (n.includes(":") ? n.split(":")[0].trim().toLowerCase() : n.toLowerCase()));
  const firstParent = parents[0];
  return Boolean(firstParent) && parents.every(p => p === firstParent);
}

/**
 * Fetches reconciled bank transactions for a specific bank account from QuickBooks Online API.
 * 
 * @param {Object} params
 * @param {string} params.accessToken
 * @param {string} params.realmId
 * @param {string} params.accountId
 * @param {string} params.startDate YYYY-MM-DD
 * @param {string} params.endDate YYYY-MM-DD
 * @param {any} [params.fetchImpl]
 * @param {any} [params.sleepImpl]
 * @returns {Promise<Array<Object>>}
 */
export async function fetchQuickBooksAccountTransactions({ accessToken, realmId, accountId, startDate, endDate, fetchImpl = null, sleepImpl = null }) {
  if (!accessToken || !realmId || !accountId) {
    throw new Error("Missing accessToken, realmId, or accountId for fetchQuickBooksAccountTransactions");
  }
  const cleanAccountId = String(accountId).trim();
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(cleanAccountId)) {
    throw new Error("Invalid QuickBooks accountId format.");
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(startDate || "")) || !/^\d{4}-\d{2}-\d{2}$/.test(String(endDate || ""))) {
    throw new Error("Invalid startDate or endDate format (expected YYYY-MM-DD).");
  }
  const safeRealmId = assertValidQBRealmId(realmId);

  const headers = {
    "Authorization": `Bearer ${accessToken}`,
    "Accept": "application/json"
  };

  const runQbQuery = (sql, entityLabel) => {
    const url = `https://quickbooks.api.intuit.com/v3/company/${safeRealmId}/query?query=${encodeURIComponent(sql)}&minorversion=73`;
    return fetchQuickBooksWithRetry_(
      url,
      { method: "GET", headers },
      { label: `QB ${entityLabel}`, maxRetries: 2, fetchImpl, sleepImpl }
    );
  };

  const runQbQueryPaged = async (baseSql, entityKey, { allow400 = false, maxPages = 20 } = {}) => {
    const allItems = [];
    const pageSize = 1000;
    for (let page = 0; page < maxPages; page++) {
      const startPos = page * pageSize + 1;
      const res = await runQbQuery(`${baseSql} startposition ${startPos} maxresults ${pageSize}`, entityKey);
      if (!res.ok) {
        if (allow400 && res.status === 400) return { ok: true, items: [], skipped400: true };
        return { ok: false, status: res.status, items: allItems };
      }
      const batch = Array.isArray(res.json?.QueryResponse?.[entityKey]) ? res.json.QueryResponse[entityKey] : [];
      allItems.push(...batch);
      if (batch.length < pageSize) break;
    }
    return { ok: true, items: allItems };
  };

  const results = [];

  // 1. Customer Payments (Money In on sales invoices)
  try {
    const payRes = await runQbQueryPaged(`select * from Payment where TxnDate >= '${startDate}' and TxnDate <= '${endDate}'`, "Payment");
    if (payRes.ok) {
      payRes.items.forEach(p => {
        if (p.DepositToAccountRef?.value !== String(accountId)) return;
        const total = Math.abs(parseFloat(p.HomeTotalAmt != null && p.HomeTotalAmt !== "" ? p.HomeTotalAmt : p.TotalAmt) || 0);
        const payee = p.CustomerRef?.name || "";
        const memo = p.PrivateNote || `Payment from ${payee}`;

        results.push({
          sourceId: p.Id,
          sourceType: "qb_payment",
          date: p.TxnDate,
          payee,
          particulars: memo,
          reference: p.PaymentRefNum || p.DocNumber || "",
          outAmount: 0,
          inAmount: total,
          rawType: "Payment",
          isReconciled: true,
          suggestedCategory: "Revenue",
          category: "Revenue"
        });
      });
    } else if (payRes.status !== 400) {
      console.warn(`⚠️ QB Payment query returned HTTP ${payRes.status} after retries`);
    }
  } catch (err) {
    console.warn("⚠️ Error fetching QB Payments:", err.message);
  }

  // 2. Sales Receipts (Money In on direct sales)
  try {
    const srRes = await runQbQueryPaged(`select * from SalesReceipt where TxnDate >= '${startDate}' and TxnDate <= '${endDate}'`, "SalesReceipt");
    if (srRes.ok) {
      srRes.items.forEach(sr => {
        if (sr.DepositToAccountRef?.value !== String(accountId)) return;
        const total = Math.abs(parseFloat(sr.HomeTotalAmt != null && sr.HomeTotalAmt !== "" ? sr.HomeTotalAmt : sr.TotalAmt) || 0);
        const payee = sr.CustomerRef?.name || "";
        const memo = sr.PrivateNote || sr.Line?.[0]?.Description || `Sales receipt from ${payee}`;

        results.push({
          sourceId: sr.Id,
          sourceType: "qb_sales_receipt",
          date: sr.TxnDate,
          payee,
          particulars: memo,
          reference: sr.DocNumber || "",
          outAmount: 0,
          inAmount: total,
          rawType: "SalesReceipt",
          isReconciled: true,
          suggestedCategory: "Revenue",
          category: "Revenue"
        });
      });
    } else if (srRes.status !== 400) {
      console.warn(`⚠️ QB SalesReceipt query returned HTTP ${srRes.status} after retries`);
    }
  } catch (err) {
    console.warn("⚠️ Error fetching QB SalesReceipts:", err.message);
  }

  // 3. Deposits (Money In)
  try {
    const depRes = await runQbQueryPaged(`select * from Deposit where TxnDate >= '${startDate}' and TxnDate <= '${endDate}'`, "Deposit");
    if (depRes.ok) {
      depRes.items.forEach(dep => {
        if (dep.DepositToAccountRef?.value !== String(accountId)) return;
        const total = Math.abs(parseFloat(dep.HomeTotalAmt != null && dep.HomeTotalAmt !== "" ? dep.HomeTotalAmt : dep.TotalAmt) || 0);
        const payee = dep.Line?.[0]?.DepositLineDetail?.Entity?.DisplayName || "";
        const memo = dep.PrivateNote || dep.Line?.[0]?.Description || payee;

        results.push({
          sourceId: dep.Id,
          sourceType: "qb_deposit",
          date: dep.TxnDate,
          payee,
          particulars: memo,
          reference: dep.DocNumber || "",
          outAmount: 0,
          inAmount: total,
          rawType: "Deposit",
          isReconciled: true,
          suggestedCategory: "Revenue",
          category: "Revenue"
        });
      });
    } else if (depRes.status !== 400) {
      console.warn(`⚠️ QB Deposit query returned HTTP ${depRes.status} after retries`);
    }
  } catch (err) {
    console.warn("⚠️ Error fetching QB Deposits:", err.message);
  }

  // 4. Transfers (Money between accounts)
  try {
    const trRes = await runQbQueryPaged(`select * from Transfer where TxnDate >= '${startDate}' and TxnDate <= '${endDate}'`, "Transfer");
    if (trRes.ok) {
      trRes.items.forEach(tr => {
        const toAcc = tr.ToAccountRef?.value;
        const fromAcc = tr.FromAccountRef?.value;
        const toName = (tr.ToAccountRef?.name || "").trim();
        const fromName = (tr.FromAccountRef?.name || "").trim();
        const amount = Math.abs(parseFloat(tr.Amount) || 0);

        // Safe exclusion of internal pot/space transfers within the same bank account:
        // The transfers setting is designed to work with EXTERNAL bank accounts.
        // ALL "pot" / "space" transfers within the same bank account (e.g. "Starling Bank" and "Starling Bank:Marketing",
        // "Starling Bank:Tax", or between two pots of the same parent) MUST be excluded completely.
        const isFromSub = fromName.includes(":");
        const isToSub = toName.includes(":");
        const fromParent = isFromSub ? fromName.split(":")[0].trim().toLowerCase() : fromName.toLowerCase();
        const toParent = isToSub ? toName.split(":")[0].trim().toLowerCase() : toName.toLowerCase();

        const isSameParentHierarchy = (isFromSub || isToSub) && (
          fromParent === toParent ||
          fromName.toLowerCase().startsWith(toName.toLowerCase() + ":") ||
          toName.toLowerCase().startsWith(fromName.toLowerCase() + ":")
        );

        if (isSameParentHierarchy) {
          // Skip ALL pot transfers within the same bank account
          return;
        }

        if (toAcc === String(accountId)) {
          results.push({
            sourceId: tr.Id,
            sourceType: "qb_transfer",
            date: tr.TxnDate,
            payee: tr.FromAccountRef?.name || "Bank transfer",
            particulars: tr.PrivateNote || `Transfer from ${tr.FromAccountRef?.name || "account"}`,
            reference: "",
            outAmount: 0,
            inAmount: amount,
            rawType: "Transfer",
            isReconciled: true,
            suggestedCategory: "Transfer",
            category: "Transfer"
          });
        } else if (fromAcc === String(accountId)) {
          results.push({
            sourceId: tr.Id,
            sourceType: "qb_transfer",
            date: tr.TxnDate,
            payee: tr.ToAccountRef?.name || "Bank transfer",
            particulars: tr.PrivateNote || `Transfer to ${tr.ToAccountRef?.name || "account"}`,
            reference: "",
            outAmount: amount,
            inAmount: 0,
            rawType: "Transfer",
            isReconciled: true,
            suggestedCategory: "Transfer",
            category: "Transfer"
          });
        }
      });
    } else if (trRes.status !== 400) {
      console.warn(`⚠️ QB Transfer query returned HTTP ${trRes.status} after retries`);
    }
  } catch (err) {
    console.warn("⚠️ Error fetching QB Transfers:", err.message);
  }

  // 5. Purchases (Money Out, or Money In when Credit === true e.g. CreditCardCredit refunds)
  try {
    const purRes = await runQbQueryPaged(`select * from Purchase where TxnDate >= '${startDate}' and TxnDate <= '${endDate}'`, "Purchase");
    if (purRes.ok) {
      purRes.items.forEach(pur => {
        if (pur.AccountRef?.value !== String(cleanAccountId)) return;
        const total = Math.abs(parseFloat(pur.HomeTotalAmt != null && pur.HomeTotalAmt !== "" ? pur.HomeTotalAmt : pur.TotalAmt) || 0);
        const payee = pur.EntityRef?.name || "";
        const memo = pur.PrivateNote || pur.Line?.[0]?.Description || payee;
        const isCreditRefund = Boolean(pur.Credit === true || String(pur.Credit || "").toLowerCase() === "true");

        results.push({
          sourceId: pur.Id,
          sourceType: isCreditRefund ? "qb_purchase_credit" : "qb_purchase",
          date: pur.TxnDate,
          payee,
          particulars: memo,
          reference: pur.DocNumber || "",
          outAmount: isCreditRefund ? 0 : total,
          inAmount: isCreditRefund ? total : 0,
          rawType: isCreditRefund ? "CreditCardCredit" : (pur.PaymentType || "Expense"),
          isReconciled: true,
          suggestedCategory: isCreditRefund ? "Outgoings" : null
        });
      });
    } else if (purRes.status !== 400) {
      console.warn(`⚠️ QB Purchase query returned HTTP ${purRes.status} after retries`);
    }
  } catch (err) {
    console.warn("⚠️ Error fetching QB Purchases:", err.message);
  }

  // 6. Bill Payments (Money Out)
  try {
    const bpRes = await runQbQueryPaged(`select * from BillPayment where TxnDate >= '${startDate}' and TxnDate <= '${endDate}'`, "BillPayment");
    if (bpRes.ok) {
      bpRes.items.forEach(bp => {
        const bankRef = bp.CheckPayment?.BankAccountRef?.value || bp.CreditCardPayment?.CCAccountRef?.value;
        if (bankRef !== String(accountId)) return;
        const total = Math.abs(parseFloat(bp.HomeTotalAmt != null && bp.HomeTotalAmt !== "" ? bp.HomeTotalAmt : bp.TotalAmt) || 0);
        const payee = bp.VendorRef?.name || "";

        results.push({
          sourceId: bp.Id,
          sourceType: "qb_bill_payment",
          date: bp.TxnDate,
          payee,
          particulars: `Bill payment to ${payee}`,
          reference: bp.DocNumber || "",
          outAmount: total,
          inAmount: 0,
          rawType: "BillPayment",
          isReconciled: true
        });
      });
    } else if (bpRes.status !== 400) {
      console.warn(`⚠️ QB BillPayment query returned HTTP ${bpRes.status} after retries`);
    }
  } catch (err) {
    console.warn("⚠️ Error fetching QB BillPayments:", err.message);
  }

  // 7. Tax Payments & Refunds (VAT / Sales Tax payments and refunds)
  try {
    const tpRes = await runQbQueryPaged(`select * from TaxPayment where PaymentDate >= '${startDate}' and PaymentDate <= '${endDate}'`, "TaxPayment", { allow400: true });
    if (tpRes.ok) {
      tpRes.items.forEach(tp => {
        if (String(tp.PaymentAccountRef?.value || "").trim() !== cleanAccountId) return;
        const txnDate = tp.PaymentDate || tp.TxnDate || "";
        const amountField = tp.PaymentAmount != null && tp.PaymentAmount !== "" ? "PaymentAmount" : "TotalAmt";
        const total = resolveQbHomeAmount_(tp, amountField);
        if (!(total > 0)) return;
        const isRefund = Boolean(tp.Refund === true || String(tp.Refund || "").toLowerCase() === "true");
        const desc = String(tp.Description || tp.PrivateNote || "").trim();
        const label = isRefund ? "VAT refund" : "VAT payment";

        results.push({
          sourceId: tp.Id,
          sourceType: isRefund ? "qb_tax_refund" : "qb_tax_payment",
          date: txnDate,
          payee: "HMRC VAT",
          particulars: desc ? `${label} - ${desc}` : label,
          reference: tp.DocNumber || "",
          outAmount: isRefund ? 0 : total,
          inAmount: isRefund ? total : 0,
          rawType: isRefund ? "VAT Refund" : "VAT Payment",
          isReconciled: true,
          suggestedCategory: "VAT",
          category: "VAT"
        });
      });
    } else if (tpRes.status !== 400) {
      console.warn(`⚠️ QB TaxPayment query returned HTTP ${tpRes.status} after retries`);
    }
  } catch (err) {
    console.warn("⚠️ Error fetching QB TaxPayments:", err.message);
  }

  // 8. Customer Refund Receipts (Money Out from bank/CC)
  try {
    const rrRes = await runQbQueryPaged(`select * from RefundReceipt where TxnDate >= '${startDate}' and TxnDate <= '${endDate}'`, "RefundReceipt");
    if (rrRes.ok) {
      rrRes.items.forEach(rr => {
        if (String(rr.DepositToAccountRef?.value || "").trim() !== cleanAccountId) return;
        const total = resolveQbHomeAmount_(rr, "TotalAmt");
        if (!(total > 0)) return;
        const payee = rr.CustomerRef?.name || "";
        const lineDesc = (rr.Line || []).map(l => l.Description).filter(Boolean).join("; ");
        const memo = rr.PrivateNote || lineDesc || (payee ? `Refund to ${payee}` : "Customer refund");

        results.push({
          sourceId: rr.Id,
          sourceType: "qb_refund_receipt",
          date: rr.TxnDate,
          payee,
          particulars: memo,
          reference: rr.DocNumber || "",
          outAmount: total,
          inAmount: 0,
          rawType: "RefundReceipt",
          isReconciled: true,
          suggestedCategory: null
        });
      });
    } else if (rrRes.status !== 400) {
      console.warn(`⚠️ QB RefundReceipt query returned HTTP ${rrRes.status} after retries`);
    }
  } catch (err) {
    console.warn("⚠️ Error fetching QB RefundReceipts:", err.message);
  }

  // 9. Bank-Posted Journal Entries (JournalEntry lines hitting this bank/CC account)
  try {
    const jeRes = await runQbQueryPaged(`select * from JournalEntry where TxnDate >= '${startDate}' and TxnDate <= '${endDate}'`, "JournalEntry");
    if (jeRes.ok) {
      jeRes.items.forEach(je => {
        const allLines = Array.isArray(je.Line) ? je.Line : [];
        const detailLines = allLines.filter(
          l => l?.JournalEntryLineDetail && (l.DetailType === "JournalEntryLineDetail" || !l.DetailType)
        );
        const matchingLines = detailLines.filter(
          l => String(l.JournalEntryLineDetail?.AccountRef?.value || "").trim() === cleanAccountId
        );
        if (matchingLines.length === 0) return;

        const allAccountNames = detailLines
          .map(l => String(l.JournalEntryLineDetail?.AccountRef?.name || "").trim())
          .filter(Boolean);
        if (isInternalPotHierarchy_(allAccountNames)) return;

        const contraAccounts = [...new Set(
          detailLines
            .filter(l => String(l.JournalEntryLineDetail?.AccountRef?.value || "").trim() !== cleanAccountId)
            .map(l => String(l.JournalEntryLineDetail?.AccountRef?.name || "").trim())
            .filter(Boolean)
        )];

        const exRate = parseFloat(je.ExchangeRate);
        const isHomeCurrencyAdj = Boolean(
          je.HomeCurrencyAdjustment === true || String(je.HomeCurrencyAdjustment || "").toLowerCase() === "true"
        );

        matchingLines.forEach((line, idx) => {
          const detail = line.JournalEntryLineDetail || {};
          const rawAmt = parseFloat(line.Amount);
          if (isNaN(rawAmt) || Math.abs(rawAmt) < 0.005) return;
          const posting = String(detail.PostingType || "").trim().toLowerCase();
          if (posting !== "debit" && posting !== "credit") return;

          const isInflow = rawAmt < 0 ? (posting === "credit") : (posting === "debit");
          const absAmt = Math.abs(rawAmt);
          const total = (!isHomeCurrencyAdj && Number.isFinite(exRate) && exRate > 0 && exRate !== 1)
            ? Math.round((absAmt * exRate) * 100) / 100
            : Math.round(absAmt * 100) / 100;

          const entityName = String(detail.Entity?.EntityRef?.name || "").trim();
          const payee = entityName || (contraAccounts.length === 1 ? contraAccounts[0] : "") || "Journal entry";
          const desc = String(line.Description || je.PrivateNote || "").trim();
          const particulars = desc || (contraAccounts.length > 0 ? `Journal entry (${contraAccounts.join(", ")})` : "Journal entry");
          const sourceId = matchingLines.length === 1 ? je.Id : `${je.Id}_${line.Id ?? idx}`;

          results.push({
            sourceId,
            sourceType: "qb_journal_entry",
            date: je.TxnDate,
            payee,
            particulars,
            reference: je.DocNumber || "",
            outAmount: isInflow ? 0 : total,
            inAmount: isInflow ? total : 0,
            rawType: "JournalEntry",
            isReconciled: true,
            suggestedCategory: null
          });
        });
      });
    } else if (jeRes.status !== 400) {
      console.warn(`⚠️ QB JournalEntry query returned HTTP ${jeRes.status} after retries`);
    }
  } catch (err) {
    console.warn("⚠️ Error fetching QB JournalEntries:", err.message);
  }

  // 10. Credit Card Payments ("Pay down credit card": BankAccountRef -> CreditCardAccountRef)
  try {
    const ccpQuery = `select * from CreditCardPayment where TxnDate >= '${startDate}' and TxnDate <= '${endDate}' maxresults 1000`;
    const ccpRes = await runQbQuery(ccpQuery, "CreditCardPayment");
    if (ccpRes.ok) {
      const ccpData = ccpRes.json;
      const ccpList = ccpData?.QueryResponse?.CreditCardPaymentTxn || ccpData?.QueryResponse?.CreditCardPayment || [];
      ccpList.forEach(ccp => {
        const bankAccId = String(ccp.BankAccountRef?.value || "").trim();
        const ccAccId = String(ccp.CreditCardAccountRef?.value || "").trim();
        const bankAccName = String(ccp.BankAccountRef?.name || "").trim();
        const ccAccName = String(ccp.CreditCardAccountRef?.name || "").trim();
        if (bankAccId !== cleanAccountId && ccAccId !== cleanAccountId) return;
        if (isInternalPotHierarchy_([bankAccName, ccAccName])) return;

        const amountField = ccp.Amount != null && ccp.Amount !== "" ? "Amount" : "TotalAmt";
        const total = resolveQbHomeAmount_(ccp, amountField);
        if (!(total > 0)) return;

        const memo = String(ccp.PrivateNote || ccp.Memo || "").trim();
        if (bankAccId === cleanAccountId) {
          results.push({
            sourceId: ccp.Id,
            sourceType: "qb_credit_card_payment",
            date: ccp.TxnDate,
            payee: ccAccName || "Credit card payment",
            particulars: memo || `Credit card payment to ${ccAccName || "credit card"}`,
            reference: String(ccp.DocNumber || "").trim(),
            outAmount: total,
            inAmount: 0,
            rawType: "CreditCardPayment",
            isReconciled: true,
            suggestedCategory: "Outgoings",
            category: "Outgoings"
          });
        } else if (ccAccId === cleanAccountId) {
          results.push({
            sourceId: ccp.Id,
            sourceType: "qb_credit_card_payment_in",
            date: ccp.TxnDate,
            payee: bankAccName || "Credit card payment",
            particulars: memo || `Credit card payment from ${bankAccName || "bank account"}`,
            reference: String(ccp.DocNumber || "").trim(),
            outAmount: 0,
            inAmount: total,
            rawType: "CreditCardPayment",
            isReconciled: true,
            suggestedCategory: "Transfer",
            category: "Transfer"
          });
        }
      });
    } else if (ccpRes.status !== 400) {
      console.warn(`⚠️ QB CreditCardPayment query returned HTTP ${ccpRes.status} after retries`);
    }
  } catch (err) {
    console.warn("⚠️ Error fetching QB CreditCardPayments:", err.message);
  }

  return results;
}

function roundQb2_(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function normalizeQbNameStr_(s) {
  return String(s || "").trim().toLowerCase().replace(/[^a-z0-9]/g, "");
}

/**
 * Extracts cash/bank account rows from a QuickBooks BalanceSheet report JSON.
 */
export function parseQuickBooksBalanceSheetBankAccounts(reportJson) {
  const accounts = [];
  const rootRows = reportJson?.Rows?.Row || [];

  const walk = (row, inBankSection = false) => {
    if (!row) return;
    const hdrTitle = String(row.Header?.ColData?.[0]?.value || "").trim().toLowerCase();
    const isBankGroup =
      inBankSection ||
      row.group === "BankAccounts" ||
      /\bbank\b|\bcash\b|\bcash at bank\b|\bchecking\b|\bsavings\b/i.test(hdrTitle);

    if (row.type === "Section" && Array.isArray(row.Rows?.Row)) {
      if (inBankSection && Array.isArray(row.Header?.ColData) && row.Header.ColData.length >= 2) {
        const hdrId = String(row.Header.ColData[0]?.id || "").trim();
        const hdrName = String(row.Header.ColData[0]?.value || "").trim();
        const rawHdrVal = row.Header.ColData[row.Header.ColData.length - 1]?.value;
        const hdrNum = parseFloat(String(rawHdrVal ?? "").replace(/,/g, ""));
        if (hdrId && hdrName && !/^total\b/i.test(hdrName) && Number.isFinite(hdrNum)) {
          accounts.push({
            accountId: hdrId,
            accountName: hdrName,
            statementBalance: null,
            closingXeroBalance: roundQb2_(hdrNum),
            difference: 0,
            hasStatementBalance: false,
            isReconciled: false,
            included: true,
          });
        }
      }
      row.Rows.Row.forEach((child) => walk(child, isBankGroup));
      return;
    }

    if (inBankSection && Array.isArray(row.ColData) && row.ColData.length >= 2) {
      const name = String(row.ColData[0]?.value || "").trim();
      const id = String(row.ColData[0]?.id || "").trim();
      const rawVal = row.ColData[row.ColData.length - 1]?.value;
      const num = parseFloat(String(rawVal ?? "").replace(/,/g, ""));
      if (name && !/^total\b/i.test(name) && Number.isFinite(num)) {
        accounts.push({
          accountId: id || normalizeQbNameStr_(name),
          accountName: name,
          statementBalance: null,
          closingXeroBalance: roundQb2_(num),
          difference: 0,
          hasStatementBalance: false,
          isReconciled: false,
          included: true,
        });
      }
    }
  };

  rootRows.forEach((r) => walk(r, false));
  return accounts;
}

function parseQbReportAmount_(raw) {
  if (raw === null || raw === undefined || raw === "") return NaN;
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : NaN;
  let s = String(raw).trim();
  if (!s) return NaN;
  const isParen = /^\(.*\)$/.test(s);
  s = s.replace(/[(),£$€\s]/g, "");
  const n = Number(s);
  if (!Number.isFinite(n)) return NaN;
  return isParen ? -Math.abs(n) : n;
}

/**
 * Fetches the QuickBooks company book close date from Preferences.
 *
 * @param {string} accessToken
 * @param {string} realmId
 * @returns {Promise<{ bookCloseDate: string|null }>}
 */
export async function fetchQuickBooksPreferencesLockDate(accessToken, realmId, { fetchImpl = null, sleepImpl = null } = {}) {
  if (!accessToken || !realmId) {
    throw new Error("Missing accessToken or realmId for fetchQuickBooksPreferencesLockDate");
  }
  const safeRealmId = assertValidQBRealmId(realmId);
  const url = `https://quickbooks.api.intuit.com/v3/company/${encodeURIComponent(safeRealmId)}/preferences?minorversion=73`;
  const res = await fetchQuickBooksWithRetry_(
    url,
    {
      method: "GET",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: "application/json",
      },
    },
    { label: "QuickBooks Preferences", maxRetries: 3, fetchImpl, sleepImpl }
  );

  if (!res.ok) {
    const errorText = res.text;
    throw new Error(`QuickBooks Preferences API error (${res.status}): ${errorText}`);
  }

  const data = res.json;
  const rawClose = String(data?.Preferences?.AccountingInfoPrefs?.BookCloseDate || "").trim();
  const m = rawClose.match(/^(\d{4}-\d{2}-\d{2})/);
  return {
    bookCloseDate: m ? m[1] : null,
  };
}

/**
 * Pure parser for a QuickBooks `TransactionList` report queried with `is_cleared`.
 * Separates transactions into Uncleared, Cleared, and Reconciled buckets while
 * skipping zero-amount rows and summary/total rows.
 *
 * @param {Object} reportJson
 * @param {Object} [opts]
 * @param {string} [opts.accountId]
 * @param {string} [opts.accountName]
 * @returns {Object}
 */
export function parseQuickBooksTransactionListReconciliation(
  reportJson,
  { accountId = "", accountName = "" } = {}
) {
  const columns = Array.isArray(reportJson?.Columns?.Column) ? reportJson.Columns.Column : [];
  const getColKey = (col) =>
    String(
      (Array.isArray(col?.MetaData) ? col.MetaData : []).find((m) => m?.Name === "ColKey")?.Value || ""
    )
      .trim()
      .toLowerCase();
  const getColTitle = (col) => String(col?.ColTitle || "").trim().toLowerCase();

  const findColIdx = (keys, titles) => {
    const byKey = columns.findIndex((c) => keys.includes(getColKey(c)));
    if (byKey !== -1) return byKey;
    return columns.findIndex((c) => titles.some((t) => getColTitle(c) === t || getColTitle(c).includes(t)));
  };

  const colDate = findColIdx(["tx_date"], ["date"]);
  const colType = findColIdx(["txn_type"], ["transaction type", "type"]);
  const colNum = findColIdx(["doc_num"], ["num", "number", "no."]);
  const colName = findColIdx(["name"], ["name"]);
  const colMemo = findColIdx(["memo"], ["memo/description", "memo", "description"]);
  const colClr = findColIdx(["is_cleared"], ["clr", "cleared"]);
  const colAmt = findColIdx(["subt_nat_amount", "amount"], ["amount"]);

  let unclearedCount = 0;
  let unclearedAbsTotal = 0;
  let unclearedNetTotal = 0;
  let clearedCount = 0;
  let clearedAbsTotal = 0;
  let clearedNetTotal = 0;
  let reconciledCount = 0;
  let reconciledAbsTotal = 0;
  let totalTxnCount = 0;
  const unclearedItems = [];

  const walkRows = (rows) => {
    for (const row of Array.isArray(rows) ? rows : []) {
      if (!row || typeof row !== "object") continue;
      if (Array.isArray(row?.Rows?.Row)) {
        walkRows(row.Rows.Row);
        continue;
      }
      if (row.type === "Section" || row.Summary || !Array.isArray(row.ColData)) continue;

      const firstVal = String(row.ColData[0]?.value || "").trim();
      if (/^total\b/i.test(firstVal)) continue;

      const rawAmt = colAmt !== -1 ? row.ColData[colAmt]?.value : row.ColData[row.ColData.length - 1]?.value;
      const signedAmt = parseQbReportAmount_(rawAmt);
      if (!Number.isFinite(signedAmt) || Math.abs(signedAmt) < 0.005) continue;

      const absAmt = roundQb2_(Math.abs(signedAmt));
      const clrRaw = String((colClr !== -1 ? row.ColData[colClr]?.value : "") || "")
        .trim()
        .toLowerCase();

      totalTxnCount += 1;
      if (clrRaw === "reconciled" || clrRaw === "r") {
        reconciledCount += 1;
        reconciledAbsTotal = roundQb2_(reconciledAbsTotal + absAmt);
        continue;
      }
      if (clrRaw === "cleared" || clrRaw === "c") {
        clearedCount += 1;
        clearedAbsTotal = roundQb2_(clearedAbsTotal + absAmt);
        clearedNetTotal = roundQb2_(clearedNetTotal + signedAmt);
        continue;
      }

      unclearedCount += 1;
      unclearedAbsTotal = roundQb2_(unclearedAbsTotal + absAmt);
      unclearedNetTotal = roundQb2_(unclearedNetTotal + signedAmt);

      const date = String((colDate !== -1 ? row.ColData[colDate]?.value : "") || "").trim();
      const txnType = String((colType !== -1 ? row.ColData[colType]?.value : "") || "").trim();
      const docNum = String((colNum !== -1 ? row.ColData[colNum]?.value : "") || "").trim();
      const contact = String((colName !== -1 ? row.ColData[colName]?.value : "") || "").trim();
      const memo = String((colMemo !== -1 ? row.ColData[colMemo]?.value : "") || "").trim();
      const direction = signedAmt < 0 ? "out" : "in";

      unclearedItems.push({
        id: `${accountId || accountName}_${date}_${docNum || txnType}_${unclearedItems.length}`,
        sourceType: "qb_transaction",
        typeLabel: txnType || "Transaction",
        date,
        accountId: String(accountId || ""),
        accountName: String(accountName || ""),
        contact,
        description: memo || txnType || "Transaction",
        reference: docNum,
        direction,
        amount: absAmt,
        signedAmount: roundQb2_(signedAmt),
      });
    }
  };

  walkRows(reportJson?.Rows?.Row || []);

  return {
    accountId: String(accountId || ""),
    accountName: String(accountName || ""),
    unclearedCount,
    unclearedAbsTotal: roundQb2_(unclearedAbsTotal),
    unclearedNetTotal: roundQb2_(unclearedNetTotal),
    clearedCount,
    clearedAbsTotal: roundQb2_(clearedAbsTotal),
    clearedNetTotal: roundQb2_(clearedNetTotal),
    reconciledCount,
    reconciledAbsTotal: roundQb2_(reconciledAbsTotal),
    totalTxnCount,
    unclearedItems,
  };
}

/**
 * Fetches QuickBooks TransactionList reconciliation status (`Uncleared`, `Cleared`, `Reconciled`)
 * across all included bank accounts for a date range.
 *
 * @param {Object} params
 * @param {string} params.accessToken
 * @param {string} params.realmId
 * @param {Array<Object>} params.accounts
 * @param {string} params.startDate YYYY-MM-DD
 * @param {string} params.endDate YYYY-MM-DD
 * @param {any} [params.fetchImpl]
 * @param {any} [params.sleepImpl]
 * @returns {Promise<{ byAccountId: Object, items: Array<Object>, qbBreakdown: Object, warnings: Array<string> }>}
 */
export async function fetchQuickBooksBankReconciliation({
  accessToken,
  realmId,
  accounts = [],
  startDate,
  endDate,
  fetchImpl = null,
  sleepImpl = null,
}) {
  if (!accessToken || !realmId) {
    throw new Error("Missing accessToken or realmId for fetchQuickBooksBankReconciliation");
  }
  const safeRealmId = assertValidQBRealmId(realmId);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(startDate || "")) || !/^\d{4}-\d{2}-\d{2}$/.test(String(endDate || ""))) {
    throw new Error("Invalid startDate or endDate format (expected YYYY-MM-DD).");
  }

  const headers = {
    Authorization: `Bearer ${accessToken}`,
    Accept: "application/json",
  };

  const validAccounts = (Array.isArray(accounts) ? accounts : []).filter((a) =>
    /^[a-zA-Z0-9_-]{1,64}$/.test(String(a?.accountId || a?.id || "").trim())
  );

  const byAccountId = Object.create(null);
  const items = [];
  const warnings = [];
  const qbBreakdown = {
    unclearedCount: 0,
    unclearedAbsTotal: 0,
    unclearedNetTotal: 0,
    clearedCount: 0,
    clearedAbsTotal: 0,
    reconciledCount: 0,
    reconciledAbsTotal: 0,
    totalTxnCount: 0,
  };

  let nextIdx = 0;
  const workerCount = Math.min(2, Math.max(1, validAccounts.length));

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIdx < validAccounts.length) {
        const acc = validAccounts[nextIdx++];
        const cleanAcctId = String(acc.accountId || acc.id).trim();
        const acctName = String(acc.accountName || acc.name || "").trim();
        const url =
          `https://quickbooks.api.intuit.com/v3/company/${encodeURIComponent(safeRealmId)}/reports/TransactionList` +
          `?start_date=${encodeURIComponent(startDate)}&end_date=${encodeURIComponent(endDate)}` +
          `&account=${encodeURIComponent(cleanAcctId)}` +
          `&columns=tx_date,txn_type,doc_num,name,memo,is_cleared,subt_nat_amount&minorversion=73`;

        const res = await fetchQuickBooksWithRetry_(
          url,
          { method: "GET", headers },
          { label: `QuickBooks TransactionList (${acctName || cleanAcctId})`, maxRetries: 3, fetchImpl, sleepImpl }
        );

        if (res.status === 401) {
          throw new Error("QuickBooks API error (401): Unauthorized");
        }
        if (!res.ok) {
          warnings.push(`Could not read QuickBooks cleared status for ${acctName || cleanAcctId} (HTTP ${res.status}).`);
          continue;
        }

        const reportJson = res.json;
        const parsed = parseQuickBooksTransactionListReconciliation(reportJson, {
          accountId: cleanAcctId,
          accountName: acctName,
        });

        byAccountId[cleanAcctId] = parsed;
        items.push(...parsed.unclearedItems);
        qbBreakdown.unclearedCount += parsed.unclearedCount;
        qbBreakdown.unclearedAbsTotal = roundQb2_(qbBreakdown.unclearedAbsTotal + parsed.unclearedAbsTotal);
        qbBreakdown.unclearedNetTotal = roundQb2_(qbBreakdown.unclearedNetTotal + parsed.unclearedNetTotal);
        qbBreakdown.clearedCount += parsed.clearedCount;
        qbBreakdown.clearedAbsTotal = roundQb2_(qbBreakdown.clearedAbsTotal + parsed.clearedAbsTotal);
        qbBreakdown.reconciledCount += parsed.reconciledCount;
        qbBreakdown.reconciledAbsTotal = roundQb2_(qbBreakdown.reconciledAbsTotal + parsed.reconciledAbsTotal);
        qbBreakdown.totalTxnCount += parsed.totalTxnCount;
      }
    })
  );

  items.sort((a, b) => {
    const dc = String(a.date || "").localeCompare(String(b.date || ""));
    if (dc !== 0) return dc;
    return String(a.accountName || "").localeCompare(String(b.accountName || ""));
  });

  return {
    byAccountId,
    items,
    qbBreakdown,
    warnings,
  };
}

/**
 * Fetches inflows into a client's dedicated tax savings reserve account(s)
 * between `fromDate` and `toDate` (inclusive) from QuickBooks Online.
 *
 * Unlike `fetchQuickBooksAccountTransactions`, internal sub-account/pot
 * transfers (e.g. `Bank` -> `Bank:Tax`) MUST be included.
 */
export async function fetchQuickBooksTaxReserveInflows({
  accessToken,
  realmId,
  fromDate,
  toDate,
  taxReserveAccounts = [],
  fetchImpl = null,
  sleepImpl = null,
}) {
  if (!accessToken) {
    throw new Error("Missing accessToken for fetchQuickBooksTaxReserveInflows");
  }
  const safeRealmId = assertValidQBRealmId(realmId);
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

  const makeAuthError_ = (status, label) => {
    const err = new Error(`QuickBooks ${label} authentication error (${status})`);
    err.statusCode = status;
    return err;
  };

  const runQuery_ = async (query, label) => {
    const url = `https://quickbooks.api.intuit.com/v3/company/${encodeURIComponent(safeRealmId)}/query?query=${encodeURIComponent(query)}&minorversion=73`;
    return fetchQuickBooksWithRetry_(
      url,
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: "application/json",
        },
        redirect: "manual",
      },
      { label: `QuickBooks Tax Reserve ${label}`, maxRetries: 3, fetchImpl, sleepImpl }
    );
  };

  const queryPaged_ = async (entityName, whereClause, label) => {
    const pageSize = 500;
    const maxPages = 20;
    const collected = [];
    let startPos = 1;
    let firstRes = null;
    for (let pageIdx = 0; pageIdx < maxPages; pageIdx++) {
      const q = `select * from ${entityName} where ${whereClause} startposition ${startPos} maxresults ${pageSize}`;
      const res = await runQuery_(q, label);
      if (pageIdx === 0) firstRes = res;
      if (res.status === 401 || res.status === 403) return { authStatus: res.status, ok: false, rows: [] };
      if (!res.ok) break;
      const rows = res.json?.QueryResponse?.[entityName] || [];
      if (!Array.isArray(rows) || rows.length === 0) break;
      collected.push(...rows);
      startPos += rows.length;
      if (rows.length < pageSize) break;
    }
    return { authStatus: 0, ok: Boolean(firstRes?.ok), rows: collected };
  };

  const inflows = [];
  const [trRes, depRes] = await Promise.all([
    queryPaged_("Transfer", `TxnDate >= '${fromDate}' and TxnDate <= '${toDate}'`, "Transfer"),
    queryPaged_("Deposit", `TxnDate >= '${fromDate}' and TxnDate <= '${toDate}'`, "Deposit"),
  ]);

  if (trRes.authStatus === 401 || trRes.authStatus === 403) throw makeAuthError_(trRes.authStatus, "Transfer");
  if (depRes.authStatus === 401 || depRes.authStatus === 403) throw makeAuthError_(depRes.authStatus, "Deposit");

  if (trRes.ok) {
    for (const tr of trRes.rows) {
      const toId = String(tr?.ToAccountRef?.value || "").trim();
      const toName = String(tr?.ToAccountRef?.name || "").trim();
      const fromId = String(tr?.FromAccountRef?.value || "").trim();
      const fromName = String(tr?.FromAccountRef?.name || "").trim();
      if (!isTaxReserveMatch_(toId, toName)) continue;
      if (isTaxReserveMatch_(fromId, fromName)) continue;

      const amt = round2_(Math.abs(parseFloat(tr?.Amount) || 0));
      if (amt < 0.01) continue;
      const transferDate = String(tr?.TxnDate || "").trim();
      if (!isoRe.test(transferDate) || transferDate < fromDate || transferDate > toDate) continue;

      inflows.push({
        id: String(tr?.Id || `qb_xf_${transferDate}_${amt}`),
        transferDate,
        transferYm: transferDate.slice(0, 7),
        amount: amt,
        accountName: toName || "Tax reserve",
        fromAccountName: fromName,
        reference: String(tr?.PrivateNote || (fromName ? `Transfer from ${fromName}` : "Bank transfer")).trim().slice(0, 160),
        source: "quickbooks",
        isPendingBankFeed: false,
      });
    }
  } else {
    console.warn(`[quickbooksService] Tax reserve Transfer HTTP ${trRes.status}`);
  }

  if (depRes.ok) {
    for (const dep of depRes.rows) {
      const toId = String(dep?.DepositToAccountRef?.value || "").trim();
      const toName = String(dep?.DepositToAccountRef?.name || "").trim();
      if (!isTaxReserveMatch_(toId, toName)) continue;

      const amt = round2_(Math.abs(parseFloat(dep?.TotalAmt) || 0));
      if (amt < 0.01) continue;
      const transferDate = String(dep?.TxnDate || "").trim();
      if (!isoRe.test(transferDate) || transferDate < fromDate || transferDate > toDate) continue;

      const payee = String(dep?.Line?.[0]?.DepositLineDetail?.Entity?.DisplayName || "").trim();
      const descriptions = (Array.isArray(dep?.Line) ? dep.Line : []).map((l) => l?.Description || "");
      const accountNames = (Array.isArray(dep?.Line) ? dep.Line : []).map((l) => l?.DepositLineDetail?.AccountRef?.name || "");
      if (isBankInterestInflow({ contactName: payee, reference: dep?.PrivateNote || "", descriptions, accountNames })) {
        continue;
      }
      inflows.push({
        id: String(dep?.Id || `qb_dep_${transferDate}_${amt}`),
        transferDate,
        transferYm: transferDate.slice(0, 7),
        amount: amt,
        accountName: toName || "Tax reserve",
        fromAccountName: payee,
        reference: String(dep?.PrivateNote || payee || "Bank deposit").trim().slice(0, 160),
        source: "quickbooks",
        isPendingBankFeed: false,
      });
    }
  } else {
    console.warn(`[quickbooksService] Tax reserve Deposit HTTP ${depRes.status}`);
  }

  inflows.sort((a, b) => {
    const dc = String(a.transferDate || "").localeCompare(String(b.transferDate || ""));
    if (dc !== 0) return dc;
    return String(a.id || "").localeCompare(String(b.id || ""));
  });

  return inflows;
}

