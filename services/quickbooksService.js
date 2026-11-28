/**
 * ============================================================================
 * QUICKBOOKS (INTUIT) OAUTH 2.0 & API SERVICE
 * ============================================================================
 * 
 * Handles QuickBooks Online OAuth 2.0 with PKCE (RFC 7636), token exchanges,
 * rolling token refreshes, and company metadata resolution via Intuit API.
 */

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
export function exchangeQBCodeForTokens({ code, redirectUri, codeVerifier, customClientId, customClientSecret }) {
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
    const data = await res.json();
    if (!res.ok) {
      const errorMsg = data.error_description || data.error || JSON.stringify(data);
      throw new Error(`QuickBooks token exchange failed: ${errorMsg}`);
    }

    return {
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      expiresIn: data.expires_in, // typically 3600s
      refreshTokenExpiresIn: data.x_refresh_token_expires_in // typically ~100 days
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
    const data = await res.json();
    if (!res.ok) {
      const errorMsg = data.error_description || data.error || JSON.stringify(data);
      throw new Error(`QuickBooks token refresh failed: ${errorMsg}`);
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
export async function getQBCompanyInfo(accessToken, realmId) {
  if (!realmId || !accessToken) return null;

  try {
    const safeRealmId = assertValidQBRealmId(realmId);
    const url = `https://quickbooks.api.intuit.com/v3/company/${safeRealmId}/companyinfo/${safeRealmId}?minorversion=73`;
    const res = await fetch(url, {
      method: "GET",
      headers: {
        "Authorization": `Bearer ${accessToken}`,
        "Accept": "application/json"
      },
      redirect: "manual",
    });

    if (res.status === 401 || res.status === 403) {
      return { authErrorStatus: res.status };
    }
    if (!res.ok) {
      console.warn(`⚠️ getQBCompanyInfo returned HTTP ${res.status}`);
      return null;
    }

    const data = await res.json();
    const info = data?.CompanyInfo;
    return {
      companyName: info?.CompanyName || info?.LegalName || "",
      fiscalYearStartMonth: info?.FiscalYearStartMonth || "",
      country: info?.Country || ""
    };
  } catch (err) {
    console.warn("⚠️ getQBCompanyInfo fetch error:", err.message);
    return null;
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
export async function fetchQuickBooksBankAccounts(accessToken, realmId) {
  if (!accessToken || !realmId) {
    throw new Error("Missing accessToken or realmId for fetchQuickBooksBankAccounts");
  }
  const safeRealmId = assertValidQBRealmId(realmId);

  // Fetch Bank, Credit Card, and potential financial liability/asset accounts
  const query = "SELECT * FROM Account WHERE AccountType IN ('Bank', 'Credit Card', 'Other Current Liability', 'Other Current Asset') MAXRESULTS 1000";
  const url = `https://quickbooks.api.intuit.com/v3/company/${safeRealmId}/query?query=${encodeURIComponent(query)}&minorversion=73`;
  const res = await fetch(url, {
    method: "GET",
    headers: {
      "Authorization": `Bearer ${accessToken}`,
      "Accept": "application/json"
    },
    redirect: "manual",
  });

  if (!res.ok) {
    const errorText = await res.text();
    throw new Error(`QuickBooks API error (${res.status}): ${errorText}`);
  }

  const data = await res.json();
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

  return filteredAccounts.map(acc => ({
    id: acc.Id || "",
    name: acc.Name || "",
    code: acc.AcctNum || "",
    subType: acc.AccountSubType || "",
    currency: acc.CurrencyRef?.value || "",
    status: acc.Active ? "ACTIVE" : "INACTIVE",
    type: acc.AccountType === "Credit Card" ? "CREDIT_CARD" : (acc.AccountType || "BANK"),
    accountType: acc.AccountType === "Credit Card" ? "Credit card" : (acc.AccountType === "Bank" ? "Bank" : (acc.AccountType || "Bank"))
  }));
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
 * @returns {Promise<Array<Object>>}
 */
export async function fetchQuickBooksAccountTransactions({ accessToken, realmId, accountId, startDate, endDate }) {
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

  const results = [];

  // 1. Customer Payments (Money In on sales invoices)
  try {
    const payQuery = `select * from Payment where TxnDate >= '${startDate}' and TxnDate <= '${endDate}' maxresults 1000`;
    const payUrl = `https://quickbooks.api.intuit.com/v3/company/${safeRealmId}/query?query=${encodeURIComponent(payQuery)}&minorversion=73`;
    const payRes = await fetch(payUrl, { method: "GET", headers, redirect: "manual" });
    if (payRes.ok) {
      const payData = await payRes.json();
      (payData?.QueryResponse?.Payment || []).forEach(p => {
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
    }
  } catch (err) {
    console.warn("⚠️ Error fetching QB Payments:", err.message);
  }

  // 2. Sales Receipts (Money In on direct sales)
  try {
    const srQuery = `select * from SalesReceipt where TxnDate >= '${startDate}' and TxnDate <= '${endDate}' maxresults 1000`;
    const srUrl = `https://quickbooks.api.intuit.com/v3/company/${safeRealmId}/query?query=${encodeURIComponent(srQuery)}&minorversion=73`;
    const srRes = await fetch(srUrl, { method: "GET", headers, redirect: "manual" });
    if (srRes.ok) {
      const srData = await srRes.json();
      (srData?.QueryResponse?.SalesReceipt || []).forEach(sr => {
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
    }
  } catch (err) {
    console.warn("⚠️ Error fetching QB SalesReceipts:", err.message);
  }

  // 3. Deposits (Money In)
  try {
    const depQuery = `select * from Deposit where TxnDate >= '${startDate}' and TxnDate <= '${endDate}' maxresults 1000`;
    const depUrl = `https://quickbooks.api.intuit.com/v3/company/${safeRealmId}/query?query=${encodeURIComponent(depQuery)}&minorversion=73`;
    const depRes = await fetch(depUrl, { method: "GET", headers, redirect: "manual" });
    if (depRes.ok) {
      const depData = await depRes.json();
      (depData?.QueryResponse?.Deposit || []).forEach(dep => {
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
    }
  } catch (err) {
    console.warn("⚠️ Error fetching QB Deposits:", err.message);
  }

  // 4. Transfers (Money between accounts)
  try {
    const trQuery = `select * from Transfer where TxnDate >= '${startDate}' and TxnDate <= '${endDate}' maxresults 1000`;
    const trUrl = `https://quickbooks.api.intuit.com/v3/company/${safeRealmId}/query?query=${encodeURIComponent(trQuery)}&minorversion=73`;
    const trRes = await fetch(trUrl, { method: "GET", headers, redirect: "manual" });
    if (trRes.ok) {
      const trData = await trRes.json();
      (trData?.QueryResponse?.Transfer || []).forEach(tr => {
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
    }
  } catch (err) {
    console.warn("⚠️ Error fetching QB Transfers:", err.message);
  }

  // 5. Purchases (Money Out, or Money In when Credit === true e.g. CreditCardCredit refunds)
  try {
    const purQuery = `select * from Purchase where TxnDate >= '${startDate}' and TxnDate <= '${endDate}' maxresults 1000`;
    const purUrl = `https://quickbooks.api.intuit.com/v3/company/${safeRealmId}/query?query=${encodeURIComponent(purQuery)}&minorversion=73`;
    const purRes = await fetch(purUrl, { method: "GET", headers, redirect: "manual" });
    if (purRes.ok) {
      const purData = await purRes.json();
      (purData?.QueryResponse?.Purchase || []).forEach(pur => {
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
    }
  } catch (err) {
    console.warn("⚠️ Error fetching QB Purchases:", err.message);
  }

  // 6. Bill Payments (Money Out)
  try {
    const bpQuery = `select * from BillPayment where TxnDate >= '${startDate}' and TxnDate <= '${endDate}' maxresults 1000`;
    const bpUrl = `https://quickbooks.api.intuit.com/v3/company/${safeRealmId}/query?query=${encodeURIComponent(bpQuery)}&minorversion=73`;
    const bpRes = await fetch(bpUrl, { method: "GET", headers, redirect: "manual" });
    if (bpRes.ok) {
      const bpData = await bpRes.json();
      (bpData?.QueryResponse?.BillPayment || []).forEach(bp => {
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
    }
  } catch (err) {
    console.warn("⚠️ Error fetching QB BillPayments:", err.message);
  }

  return results;
}

