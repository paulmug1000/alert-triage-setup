/**
 * ============================================================================
 * BANK ACCOUNTS ENRICHMENT SERVICE
 * ============================================================================
 * Enriches accounting bank account lists (Xero / QuickBooks) with:
 * - Current balance (statement preferred over ledger for Xero; Account.CurrentBalance
 *   with BalanceSheet fallback for QuickBooks)
 * - Previous calendar month's transaction count (including BankTransfers / Transfers)
 * - Active-first sorting (archived/inactive last)
 */

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/bankAccountsEnrichmentService.js must never be imported in client-side browser code."
  );
}

import {
  fetchXeroBankSummaryReport,
  parseXeroBankSummaryReport,
} from "./xeroService.js";
import {
  assertValidQBRealmId,
  parseQuickBooksBalanceSheetBankAccounts,
} from "./quickbooksService.js";
import { fetchQuickBooksWithRetry_ } from "./nativeConnectorUtils.js";
import { fetchFreeAgentPaginated_, getFreeAgentBaseUrl } from "./freeagentService.js";
import { fetchSageAccountTransactions } from "./sageService.js";

const SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function normalizeStr(s) {
  return String(s || "").trim().toLowerCase().replace(/[^a-z0-9]/g, "");
}

function isInactiveStatus(status) {
  const s = String(status || "").trim().toUpperCase();
  return s === "ARCHIVED" || s === "INACTIVE";
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

export function computeBankEnrichmentDateWindows(nowInput = new Date()) {
  const now = nowInput instanceof Date && !Number.isNaN(nowInput.getTime())
    ? nowInput
    : new Date();
  const currYear = now.getFullYear();
  const currMonth0 = now.getMonth();
  const currDay = now.getDate();

  const currMonthStartIso = `${currYear}-${pad2(currMonth0 + 1)}-01`;
  const todayIso = `${currYear}-${pad2(currMonth0 + 1)}-${pad2(currDay)}`;

  const lastMonthDate = new Date(currYear, currMonth0 - 1, 1);
  const lastYear = lastMonthDate.getFullYear();
  const lastMonth0 = lastMonthDate.getMonth();
  const lastMonth1 = lastMonth0 + 1;
  const lastEndDay = new Date(lastYear, lastMonth1, 0).getDate();

  return {
    currMonthStartIso,
    todayIso,
    lastMonth: {
      fromDate: `${lastYear}-${pad2(lastMonth1)}-01`,
      toDate: `${lastYear}-${pad2(lastMonth1)}-${pad2(lastEndDay)}`,
      year: lastYear,
      month1: lastMonth1,
      endDay: lastEndDay,
      label: `${SHORT_MONTHS[lastMonth0]} ${String(lastYear).slice(-2)}`,
    },
  };
}

export function sortEnrichedBankAccounts(accounts = []) {
  return [...accounts].sort((a, b) => {
    const archA = isInactiveStatus(a?.status) ? 1 : 0;
    const archB = isInactiveStatus(b?.status) ? 1 : 0;
    if (archA !== archB) return archA - archB;

    const txnA =
      typeof a?.lastMonthTxnCount === "number" && Number.isFinite(a.lastMonthTxnCount)
        ? a.lastMonthTxnCount
        : -1;
    const txnB =
      typeof b?.lastMonthTxnCount === "number" && Number.isFinite(b.lastMonthTxnCount)
        ? b.lastMonthTxnCount
        : -1;
    if (txnB !== txnA) return txnB - txnA;

    const balA =
      typeof a?.currentBalance === "number" && Number.isFinite(a.currentBalance)
        ? Math.abs(a.currentBalance)
        : 0;
    const balB =
      typeof b?.currentBalance === "number" && Number.isFinite(b.currentBalance)
        ? Math.abs(b.currentBalance)
        : 0;
    if ((balB > 0.005) !== (balA > 0.005)) return balB > 0.005 ? 1 : -1;

    return String(a?.name || "").localeCompare(String(b?.name || ""));
  });
}

export async function enrichAccountingBankAccounts({
  tool = "",
  accessToken = "",
  tenantId = "",
  realmId = "",
  accounts = [],
  now = new Date(),
  fetchImpl = null,
  sleepImpl = null,
}) {
  const inputAccounts = Array.isArray(accounts) ? accounts : [];
  const normTool = String(tool || "").trim().toLowerCase();
  const windows = computeBankEnrichmentDateWindows(now);
  const { currMonthStartIso, todayIso, lastMonth } = windows;

  const doFetch = fetchImpl || fetch;
  const doSleep = sleepImpl || ((ms) => new Promise((r) => setTimeout(r, ms)));

  const balancesById = new Map();
  const balancesByName = new Map();
  const countsById = new Map();
  const countsByName = new Map();

  let balanceAvailable = false;
  let txnCountAvailable = false;
  let capped = false;

  const incCount = (id, name) => {
    const rawId = id !== undefined && id !== null ? String(id).trim().toLowerCase() : "";
    if (rawId) countsById.set(rawId, (countsById.get(rawId) || 0) + 1);
    const normName = normalizeStr(name);
    if (normName) countsByName.set(normName, (countsByName.get(normName) || 0) + 1);
  };

  if (normTool === "xero" && accessToken && tenantId) {
    const headers = {
      Authorization: `Bearer ${accessToken}`,
      "Xero-tenant-id": tenantId,
      Accept: "application/json",
    };

    const fetchCurrentBankSummary = async () => {
      if (!fetchImpl) {
        return fetchXeroBankSummaryReport({
          accessToken,
          tenantId,
          fromDate: currMonthStartIso,
          toDate: todayIso,
        }).catch(() => null);
      }
      const url = `https://api.xero.com/api.xro/2.0/Reports/BankSummary?fromDate=${encodeURIComponent(currMonthStartIso)}&toDate=${encodeURIComponent(todayIso)}`;
      const res = await doFetch(url, { method: "GET", headers, redirect: "manual" }).catch(() => null);
      if (!res?.ok) return null;
      return res.json().catch(() => null);
    };

    const whereClause = `Date>=DateTime(${lastMonth.year},${lastMonth.month1},1)&&Date<=DateTime(${lastMonth.year},${lastMonth.month1},${lastMonth.endDay})`;

    const fetchXeroPaged = async (endpoint, arrKey) => {
      const all = [];
      let succeeded = false;
      let hitCap = false;
      for (let page = 1; page <= 10; page++) {
        if (page > 1) await doSleep(200);
        let res = null;
        for (let attempt = 0; attempt < 3; attempt++) {
          res = await doFetch(
            `https://api.xero.com/api.xro/2.0/${endpoint}?where=${encodeURIComponent(whereClause)}&page=${page}`,
            { method: "GET", headers, redirect: "manual" }
          ).catch(() => null);
          if (res?.status === 429) {
            await doSleep(2000);
            continue;
          }
          break;
        }
        if (!res?.ok) break;
        const j = await res.json().catch(() => null);
        if (!j || typeof j !== "object") break;
        succeeded = true;
        const rows = Array.isArray(j[arrKey]) ? j[arrKey] : [];
        all.push(...rows);
        if (rows.length < 100) break;
        if (page === 10 && rows.length >= 100) {
          hitCap = true;
        }
      }
      return { rows: all, succeeded, hitCap };
    };

    const [repJson, bankTxnsRes, paymentsRes, transfersRes] = await Promise.all([
      fetchCurrentBankSummary(),
      fetchXeroPaged("BankTransactions", "BankTransactions"),
      fetchXeroPaged("Payments", "Payments"),
      fetchXeroPaged("BankTransfers", "BankTransfers"),
    ]);

    if (repJson) {
      balanceAvailable = true;
      for (const a of parseXeroBankSummaryReport(repJson)) {
        const balance = round2(
          a.hasStatementBalance ? Number(a.statementBalance || 0) : Number(a.closingXeroBalance || 0)
        );
        const balanceSource = a.hasStatementBalance ? "statement" : "ledger";
        const entry = { balance, balanceSource };
        if (a.accountId) balancesById.set(String(a.accountId).trim().toLowerCase(), entry);
        if (a.accountName) balancesByName.set(normalizeStr(a.accountName), entry);
      }
    }

    txnCountAvailable = Boolean(
      bankTxnsRes.succeeded || paymentsRes.succeeded || transfersRes.succeeded
    );
    capped = Boolean(bankTxnsRes.hitCap || paymentsRes.hitCap || transfersRes.hitCap);

    for (const bt of bankTxnsRes.rows) {
      if (String(bt?.Status || "").toUpperCase() === "DELETED") continue;
      incCount(bt?.BankAccount?.AccountID, bt?.BankAccount?.Name);
    }
    for (const p of paymentsRes.rows) {
      if (String(p?.Status || "").toUpperCase() === "DELETED") continue;
      incCount(p?.Account?.AccountID, p?.Account?.Name);
    }
    for (const tr of transfersRes.rows) {
      incCount(tr?.FromBankAccount?.AccountID, tr?.FromBankAccount?.Name);
      incCount(tr?.ToBankAccount?.AccountID, tr?.ToBankAccount?.Name);
    }
  } else if ((normTool === "quickbooks" || normTool === "qb") && accessToken && realmId) {
    const safeRealmId = assertValidQBRealmId(realmId);
    const qbHeaders = {
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/json",
    };

    const qbQuery = async (sql, label) => {
      const u = `https://quickbooks.api.intuit.com/v3/company/${encodeURIComponent(safeRealmId)}/query?query=${encodeURIComponent(sql)}&minorversion=73`;
      const r = await fetchQuickBooksWithRetry_(
        u,
        { method: "GET", headers: qbHeaders },
        { label, maxRetries: 2, fetchImpl: doFetch, sleepImpl: doSleep }
      ).catch(() => null);
      return r?.ok ? (r.json || null) : null;
    };

    const needsBalanceSheetFallback = inputAccounts.some(
      (a) => a?.currentBalance === null || a?.currentBalance === undefined || !Number.isFinite(Number(a.currentBalance))
    );

    const fetchQbBsFallback = async () => {
      if (!needsBalanceSheetFallback) return null;
      const url = `https://quickbooks.api.intuit.com/v3/company/${encodeURIComponent(safeRealmId)}/reports/BalanceSheet?start_date=${encodeURIComponent(currMonthStartIso)}&end_date=${encodeURIComponent(todayIso)}&minorversion=73`;
      const res = await fetchQuickBooksWithRetry_(
        url,
        { method: "GET", headers: qbHeaders },
        { label: "QB BankEnrichment BS", maxRetries: 2, fetchImpl: doFetch, sleepImpl: doSleep }
      ).catch(() => null);
      return res?.ok ? (res.json || null) : null;
    };

    const { fromDate, toDate } = lastMonth;
    const [bsJson, purchJ, depJ, trJ, payJ, srJ, bpJ] = await Promise.all([
      fetchQbBsFallback(),
      qbQuery(`SELECT AccountRef FROM Purchase WHERE TxnDate >= '${fromDate}' AND TxnDate <= '${toDate}' MAXRESULTS 1000`, "QB BankEnrichment Purchase"),
      qbQuery(`SELECT DepositToAccountRef FROM Deposit WHERE TxnDate >= '${fromDate}' AND TxnDate <= '${toDate}' MAXRESULTS 1000`, "QB BankEnrichment Deposit"),
      qbQuery(`SELECT * FROM Transfer WHERE TxnDate >= '${fromDate}' AND TxnDate <= '${toDate}' MAXRESULTS 1000`, "QB BankEnrichment Transfer"),
      qbQuery(`SELECT * FROM Payment WHERE TxnDate >= '${fromDate}' AND TxnDate <= '${toDate}' MAXRESULTS 1000`, "QB BankEnrichment Payment"),
      qbQuery(`SELECT * FROM SalesReceipt WHERE TxnDate >= '${fromDate}' AND TxnDate <= '${toDate}' MAXRESULTS 1000`, "QB BankEnrichment SalesReceipt"),
      qbQuery(`SELECT * FROM BillPayment WHERE TxnDate >= '${fromDate}' AND TxnDate <= '${toDate}' MAXRESULTS 1000`, "QB BankEnrichment BillPayment"),
    ]);

    if (bsJson) {
      balanceAvailable = true;
      for (const a of parseQuickBooksBalanceSheetBankAccounts(bsJson)) {
        const entry = { balance: round2(a.closingXeroBalance), balanceSource: "ledger" };
        if (a.accountId) balancesById.set(String(a.accountId).trim().toLowerCase(), entry);
        if (a.accountName) balancesByName.set(normalizeStr(a.accountName), entry);
      }
    } else if (!needsBalanceSheetFallback && inputAccounts.length > 0) {
      balanceAvailable = true;
    }

    const queryResults = [purchJ, depJ, trJ, payJ, srJ, bpJ];
    txnCountAvailable = queryResults.some((r) => Boolean(r && typeof r === "object"));

    const purchases = purchJ?.QueryResponse?.Purchase || [];
    const deposits = depJ?.QueryResponse?.Deposit || [];
    const transfers = trJ?.QueryResponse?.Transfer || [];
    const payments = payJ?.QueryResponse?.Payment || [];
    const salesReceipts = srJ?.QueryResponse?.SalesReceipt || [];
    const billPayments = bpJ?.QueryResponse?.BillPayment || [];

    if (
      purchases.length >= 1000 ||
      deposits.length >= 1000 ||
      transfers.length >= 1000 ||
      payments.length >= 1000 ||
      salesReceipts.length >= 1000 ||
      billPayments.length >= 1000
    ) {
      capped = true;
    }

    for (const p of purchases) {
      incCount(p?.AccountRef?.value, p?.AccountRef?.name);
    }
    for (const d of deposits) {
      incCount(d?.DepositToAccountRef?.value, d?.DepositToAccountRef?.name);
    }
    for (const tr of transfers) {
      incCount(tr?.FromAccountRef?.value, tr?.FromAccountRef?.name);
      incCount(tr?.ToAccountRef?.value, tr?.ToAccountRef?.name);
    }
    for (const p of payments) {
      incCount(p?.DepositToAccountRef?.value, p?.DepositToAccountRef?.name);
    }
    for (const sr of salesReceipts) {
      incCount(sr?.DepositToAccountRef?.value, sr?.DepositToAccountRef?.name);
    }
    for (const bp of billPayments) {
      const bankRef = bp?.CheckPayment?.BankAccountRef || bp?.CreditCardPayment?.CCAccountRef;
      incCount(bankRef?.value, bankRef?.name);
    }
  } else if (normTool === "freeagent" && accessToken) {
    if (inputAccounts.length > 0) {
      balanceAvailable = true;
      for (const acc of inputAccounts) {
        const hasBal =
          acc?.currentBalance !== null &&
          acc?.currentBalance !== undefined &&
          Number.isFinite(Number(acc.currentBalance));
        if (!hasBal) continue;
        const entry = {
          balance: round2(Number(acc.currentBalance)),
          balanceSource: String(acc?.balanceSource || "ledger"),
        };
        if (acc.id) balancesById.set(String(acc.id).trim().toLowerCase(), entry);
        if (acc.name) balancesByName.set(normalizeStr(acc.name), entry);
      }
    }

    const { fromDate, toDate } = lastMonth;
    const baseUrl = getFreeAgentBaseUrl();
    const activeAccounts = inputAccounts.filter((acc) => !isInactiveStatus(acc?.status) && (acc?.url || acc?.id));
    if (activeAccounts.length > 0) {
      let anySucceeded = false;
      let anyCapped = false;
      const results = await Promise.all(
        activeAccounts.map(async (acc) => {
          const bankAccountUrl = String(acc?.url || `${baseUrl}/bank_accounts/${encodeURIComponent(String(acc.id))}`).trim();
          try {
            const txns = await fetchFreeAgentPaginated_({
              pathOrUrl: `/bank_transactions?bank_account=${encodeURIComponent(bankAccountUrl)}&from_date=${encodeURIComponent(fromDate)}&to_date=${encodeURIComponent(toDate)}`,
              accessToken,
              collectionKey: "bank_transactions",
              perPage: 100,
              maxPages: 10,
              label: `FreeAgent BankEnrichment (${acc.id || acc.name})`,
              fetchImpl: doFetch,
              sleepImpl: doSleep,
            });
            return { acc, txns, ok: true, hitCap: txns.length >= 1000 };
          } catch {
            return { acc, txns: [], ok: false, hitCap: false };
          }
        })
      );

      for (const r of results) {
        if (!r.ok) continue;
        anySucceeded = true;
        if (r.hitCap) anyCapped = true;
        for (let i = 0; i < r.txns.length; i++) {
          incCount(r.acc.id, r.acc.name);
        }
      }
      txnCountAvailable = anySucceeded;
      capped = anyCapped;
    }
  } else if (normTool === "sage" && accessToken) {
    if (inputAccounts.length > 0) {
      balanceAvailable = true;
      for (const acc of inputAccounts) {
        const hasBal =
          acc?.currentBalance !== null &&
          acc?.currentBalance !== undefined &&
          Number.isFinite(Number(acc.currentBalance));
        if (!hasBal) continue;
        const entry = {
          balance: round2(Number(acc.currentBalance)),
          balanceSource: String(acc?.balanceSource || "ledger"),
        };
        if (acc.id) balancesById.set(String(acc.id).trim().toLowerCase(), entry);
        if (acc.name) balancesByName.set(normalizeStr(acc.name), entry);
      }
    }

    const { fromDate, toDate } = lastMonth;
    const activeAccounts = inputAccounts.filter((acc) => !isInactiveStatus(acc?.status) && acc?.id);
    if (activeAccounts.length > 0) {
      let anySucceeded = false;
      const results = await Promise.all(
        activeAccounts.map(async (acc) => {
          try {
            const txns = await fetchSageAccountTransactions({
              accessToken,
              businessId: tenantId || "",
              accountId: String(acc.id),
              accountName: String(acc.name || ""),
              startDate: fromDate,
              endDate: toDate,
              includeUnreconciled: true,
              fetchImpl: doFetch,
              sleepImpl: doSleep,
            });
            return { acc, txns, ok: true };
          } catch {
            return { acc, txns: [], ok: false };
          }
        })
      );
      for (const r of results) {
        if (!r.ok) continue;
        anySucceeded = true;
        for (let i = 0; i < r.txns.length; i++) {
          incCount(r.acc.id, r.acc.name);
        }
      }
      txnCountAvailable = anySucceeded;
    }
  }

  const enriched = inputAccounts.map((acc) => {
    const idKey = String(acc?.id || "").trim().toLowerCase();
    const nameKey = normalizeStr(acc?.name);

    const matchedBal =
      (idKey && balancesById.has(idKey) ? balancesById.get(idKey) : null) ||
      (nameKey && balancesByName.has(nameKey) ? balancesByName.get(nameKey) : null);

    const hasExistingBal =
      acc?.currentBalance !== null &&
      acc?.currentBalance !== undefined &&
      Number.isFinite(Number(acc.currentBalance));

    let currentBalance = null;
    let balanceSource = "";

    if (matchedBal) {
      currentBalance = round2(matchedBal.balance);
      balanceSource = matchedBal.balanceSource || "";
    } else if (hasExistingBal) {
      currentBalance = round2(Number(acc.currentBalance));
      balanceSource = String(acc?.balanceSource || "ledger");
    } else if (balanceAvailable && !isInactiveStatus(acc?.status)) {
      currentBalance = 0;
      balanceSource = "ledger";
    }

    let lastMonthTxnCount = null;
    if (txnCountAvailable) {
      lastMonthTxnCount =
        (idKey && countsById.has(idKey) ? countsById.get(idKey) : undefined) ??
        (nameKey && countsByName.has(nameKey) ? countsByName.get(nameKey) : 0);
    }

    return {
      ...acc,
      currentBalance,
      balanceSource,
      lastMonthTxnCount,
      lastMonthTxnCountCapped: Boolean(capped && lastMonthTxnCount !== null && lastMonthTxnCount > 0),
    };
  });

  return {
    accounts: sortEnrichedBankAccounts(enriched),
    lastMonthLabel: lastMonth.label,
    currentBalanceAsOf: todayIso,
    balanceAvailable,
    txnCountAvailable,
  };
}
