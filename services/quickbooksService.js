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

  // 7. Tax Payments & Refunds (VAT / Sales Tax payments and refunds)
  try {
    const tpQuery = `select * from TaxPayment where PaymentDate >= '${startDate}' and PaymentDate <= '${endDate}' maxresults 1000`;
    const tpUrl = `https://quickbooks.api.intuit.com/v3/company/${safeRealmId}/query?query=${encodeURIComponent(tpQuery)}&minorversion=73`;
    const tpRes = await fetch(tpUrl, { method: "GET", headers, redirect: "manual" });
    if (tpRes.ok) {
      const tpData = await tpRes.json();
      (tpData?.QueryResponse?.TaxPayment || []).forEach(tp => {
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
    }
  } catch (err) {
    console.warn("⚠️ Error fetching QB TaxPayments:", err.message);
  }

  // 8. Customer Refund Receipts (Money Out from bank/CC)
  try {
    const rrQuery = `select * from RefundReceipt where TxnDate >= '${startDate}' and TxnDate <= '${endDate}' maxresults 1000`;
    const rrUrl = `https://quickbooks.api.intuit.com/v3/company/${safeRealmId}/query?query=${encodeURIComponent(rrQuery)}&minorversion=73`;
    const rrRes = await fetch(rrUrl, { method: "GET", headers, redirect: "manual" });
    if (rrRes.ok) {
      const rrData = await rrRes.json();
      (rrData?.QueryResponse?.RefundReceipt || []).forEach(rr => {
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
    }
  } catch (err) {
    console.warn("⚠️ Error fetching QB RefundReceipts:", err.message);
  }

  // 9. Bank-Posted Journal Entries (JournalEntry lines hitting this bank/CC account)
  try {
    const jeQuery = `select * from JournalEntry where TxnDate >= '${startDate}' and TxnDate <= '${endDate}' maxresults 1000`;
    const jeUrl = `https://quickbooks.api.intuit.com/v3/company/${safeRealmId}/query?query=${encodeURIComponent(jeQuery)}&minorversion=73`;
    const jeRes = await fetch(jeUrl, { method: "GET", headers, redirect: "manual" });
    if (jeRes.ok) {
      const jeData = await jeRes.json();
      (jeData?.QueryResponse?.JournalEntry || []).forEach(je => {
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
    }
  } catch (err) {
    console.warn("⚠️ Error fetching QB JournalEntries:", err.message);
  }

  // 10. Credit Card Payments ("Pay down credit card": BankAccountRef -> CreditCardAccountRef)
  try {
    const ccpQuery = `select * from CreditCardPayment where TxnDate >= '${startDate}' and TxnDate <= '${endDate}' maxresults 1000`;
    const ccpUrl = `https://quickbooks.api.intuit.com/v3/company/${safeRealmId}/query?query=${encodeURIComponent(ccpQuery)}&minorversion=73`;
    const ccpRes = await fetch(ccpUrl, { method: "GET", headers, redirect: "manual" });
    if (ccpRes.ok) {
      const ccpData = await ccpRes.json();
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
    }
  } catch (err) {
    console.warn("⚠️ Error fetching QB CreditCardPayments:", err.message);
  }

  return results;
}

async function fetchQuickBooksWithRetry_(url, init = {}, label = "QuickBooks API", maxRetries = 4) {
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
    await new Promise((resolve) => setTimeout(resolve, waitMs));
  }
  return lastRes;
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
export async function fetchQuickBooksPreferencesLockDate(accessToken, realmId) {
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
    "QuickBooks Preferences"
  );

  if (!res.ok) {
    const errorText = await res.text();
    throw new Error(`QuickBooks Preferences API error (${res.status}): ${errorText}`);
  }

  const data = await res.json();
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
 * @returns {Promise<{ byAccountId: Object, items: Array<Object>, qbBreakdown: Object, warnings: Array<string> }>}
 */
export async function fetchQuickBooksBankReconciliation({
  accessToken,
  realmId,
  accounts = [],
  startDate,
  endDate,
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
          `QuickBooks TransactionList (${acctName || cleanAcctId})`
        );

        if (res.status === 401) {
          throw new Error("QuickBooks API error (401): Unauthorized");
        }
        if (!res.ok) {
          warnings.push(`Could not read QuickBooks cleared status for ${acctName || cleanAcctId} (HTTP ${res.status}).`);
          continue;
        }

        const reportJson = await res.json();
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

