/**
 * ============================================================================
 * BANK TRANSACTIONS SERVICE (services/bankTransactionsService.js)
 * ============================================================================
 * 
 * Orchestrates:
 * 1. Fetching reconciled bank transactions from accounting tool APIs (Xero, QBO)
 *    for the accounts tracked for cash in KeyInfo!H12:H21 and non-cash in KeyInfo!H23:I28.
 * 2. Parsing and month-boundary validation of user-pasted / uploaded unreconciled
 *    statement lines.
 * 3. Intelligent auto-categorization model (TF-IDF word probabilities + rule fallbacks).
 * 4. Merging and writing the complete monthly transaction register back to the
 *    client's Google Recon Sheet (columns A:J, Q, CD:CI, CM:CN).
 */

import { getSheetsClient, withRetry, extractSheetIdFromUrl } from "./sheetsClient.js";
import { getIntegrationTokens, getSharedXeroGrant, refreshStoredIntegrationToken } from "./vaultService.js";
import { fetchXeroBankAccounts, fetchXeroAccountTransactions, refreshXeroTokens, fetchXeroBankSummaryReport, parseXeroBankSummaryReport } from "./xeroService.js";
import { fetchQuickBooksBankAccounts, fetchQuickBooksAccountTransactions, refreshQBTokens } from "./quickbooksService.js";
import { fetchFreeAgentBankAccounts, fetchFreeAgentAccountTransactions, fetchFreeAgentCategories, fetchFreeAgentContactsMap, refreshFreeAgentTokens } from "./freeagentService.js";
import { fetchSageBankAccounts, fetchSageAccountTransactions, fetchSageLedgerAccounts, refreshSageTokens, SAGE_TOKEN_BUFFER_SECONDS } from "./sageService.js";
import { syncReconBankTransactions, syncReconUnreconciledItems } from "./cashflowReconService.js";
import { logPmaActivity } from "./pmaLogger.js";
import { getSupabaseAdmin, isSupabaseConfigured, isSupabaseControlPlaneActive } from "./supabaseClient.js";
import { fetchClientBankReconciliationStatus } from "./bankReconciliationStatusService.js";
import { loadTenantReconMeta } from "./stage6SchemaStatus.js";
import { unwrapSheetId } from "./sheetTokenService.js";
import { waitUntil } from "@vercel/functions";
import { normalizeBankAccountKey } from "../utils/bankAccountMatchHelpers.js";
import {
  VALID_RECON_CATEGORIES,
  parseAmount,
  normalizeDateStr,
  matchAndRemoveFromUnreconPool,
  performTransactionsUpdate
} from "./reconTransactionsMerge.js";
import {
  evaluateBankReconRules,
  detectHmrcTaxReference,
  lookupContextualLearningMatch,
  isSplitReconCategory,
} from "../utils/bankReconRulesAndLearningEngine.js";

export {
  VALID_RECON_CATEGORIES,
  parseAmount,
  normalizeDateStr,
  matchAndRemoveFromUnreconPool,
  performTransactionsUpdate
};

function sortReconMonthTabsNewestFirst_(tabs) {
  return [...(tabs || [])].sort((a, b) => String(b).localeCompare(String(a)));
}

function isHistoricalReconMonthTab_(tabName, nowDate = new Date()) {
  const clean = String(tabName || "").trim();
  if (!/^\d{4}$/.test(clean)) return false;
  const yy = Number(clean.slice(0, 2));
  const mm = Number(clean.slice(2, 4));
  if (mm < 1 || mm > 12) return false;
  const nextMonth = new Date(Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth() + 1, 1));
  const maxAllowed = (nextMonth.getUTCFullYear() % 100) * 100 + (nextMonth.getUTCMonth() + 1);
  return yy * 100 + mm <= maxAllowed;
}

function normalizeReconDateKey_(val) {
  const s = String(val || "").trim();
  if (!s) return "";
  return normalizeDateStr(s) || s;
}

function toReconCents_(val) {
  return Math.round(parseAmount(val) * 100);
}

function isCr2ReadyValue_(val) {
  if (val === true) return true;
  return String(val ?? "").trim().toUpperCase() === "TRUE";
}

function refsEqualRecon_(txRef, sheetRef) {
  const a = String(txRef || "").trim();
  const b = String(sheetRef || "").trim();
  if (a === b) return true;
  // Legacy rows written before literal-text quoting may store date-like refs (e.g. "30/09/2026") as Excel serials ("46295")
  const aNorm = normalizeReconDateKey_(a);
  const bNorm = normalizeReconDateKey_(b);
  if (/^\d{4}-\d{2}-\d{2}$/.test(aNorm) && aNorm === bNorm) return true;
  return false;
}

function isGreenShadedReconRgb_(rgb) {
  if (!rgb || typeof rgb !== "object") return false;
  const r = rgb.red ?? 0;
  const g = rgb.green ?? 0;
  const b = rgb.blue ?? 0;
  return g > 0.85 && r < 0.92 && b < 0.92 && g > r && g > b;
}

/**
 * Compares existing sheet rows (`A3:Q200`) against the serialized values that
 * `syncReconBankTransactions` would write, so unchanged historical months skip
 * redundant Google Sheet + Postgres Recon writes and Master comparison rebuilds.
 */
export function didPersistedBankTxnsChange(rawTxRows = [], nextBankTxns = [], options = {}) {
  const bankOnlyNext = (nextBankTxns || []).filter(
    (tx) => tx && tx.isReconciled !== false && !tx.unreconRowNum && tx.source !== "unreconciled_pasted"
  );
  const existingNewRowNums = options?.existingNewRowNums instanceof Set ? options.existingNewRowNums : null;

  const existingEntries = [];
  (rawTxRows || []).forEach((r, idx) => {
    if (Array.isArray(r) && (r[1] || r[0] || r[3] || r[4] || r[8] || r[9])) {
      existingEntries.push({ row: r, rowNum: idx + 3 });
    }
  });
  if (bankOnlyNext.length !== existingEntries.length) return true;

  for (let i = 0; i < bankOnlyNext.length; i++) {
    const tx = bankOnlyNext[i];
    const { row: r, rowNum } = existingEntries[i];
    const prevIsNew = existingNewRowNums ? existingNewRowNums.has(rowNum) : false;
    if (Boolean(tx.isNew) !== prevIsNew) return true;

    const nextInCents = toReconCents_(tx.inAmount);
    const nextCat = String(
      tx.category || tx.suggestedCategory || (nextInCents > 0 ? "Revenue" : "Outgoings")
    ).trim();

    if (normalizeReconDateKey_(tx.date) !== normalizeReconDateKey_(r[1] || r[0])) return true;
    if (String(tx.accountName || "").trim() !== String(r[2] || "").trim()) return true;
    if (String(tx.payee || "").trim() !== String(r[3] || r[4] || "").trim()) return true;
    if (String(tx.particulars || "").trim() !== String(r[4] || "").trim()) return true;
    if (!refsEqualRecon_(tx.reference, r[6] || r[5])) return true;
    if (toReconCents_(tx.outAmount) !== toReconCents_(r[8])) return true;
    if (nextInCents !== toReconCents_(r[9])) return true;
    if (nextCat !== String(r[16] || "").trim()) return true;
  }

  return false;
}

/**
 * Compares existing sheet unreconciled rows (`CD4:CN60`) against the serialized
 * values that `syncReconUnreconciledItems` would write.
 */
export function didPersistedUnreconItemsChange(rawUnreconRows = [], nextUnreconItems = [], isQbDa1 = false) {
  const existingRows = (rawUnreconRows || []).filter(
    (r) => Array.isArray(r) && (r[2] || r[3] || r[5])
  );
  const nextList = Array.isArray(nextUnreconItems) ? nextUnreconItems : [];
  if (nextList.length !== existingRows.length) return true;

  for (let i = 0; i < nextList.length; i++) {
    const u = nextList[i] || {};
    const r = existingRows[i];

    const rawCd = String(r[0] || "").trim();
    const rawCe = String(r[1] || "").trim();
    const hasCfDate = r[2] !== "" && r[2] !== undefined && r[2] !== null && String(r[2]).trim() !== "";
    const cdLooksLikeLegacyDate =
      !hasCfDate &&
      rawCd !== "" &&
      (/^\d{5}$/.test(rawCd) ||
        /^\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}$|^\d{4}-\d{2}-\d{2}$|^\d{1,2}[\s-][A-Za-z]{3}[\s-]\d{2,4}$/.test(rawCd));
    const existingAccount = cdLooksLikeLegacyDate ? "" : rawCd;
    const existingIsNonCash = rawCe.toLowerCase() === "non-cash";
    const existingDate = hasCfDate ? r[2] : (cdLooksLikeLegacyDate ? rawCd : "");

    const rawCents = Math.abs(toReconCents_(u.amount || u.outAmount || u.inAmount));
    const isOutflow =
      u.isNegative !== undefined
        ? Boolean(u.isNegative)
        : (toReconCents_(u.outAmount) > 0 || toReconCents_(u.amount) < 0);
    const nextSignedCents =
      rawCents === 0 ? 0 : (isQbDa1 ? (isOutflow ? rawCents : -rawCents) : (isOutflow ? -rawCents : rawCents));

    const rawPl = String(u.plCategory || "").trim();
    const rawCat = String(u.category || u.cashflowCategory || "").trim();
    let nextCat = rawPl || rawCat || "";
    if (nextCat === "Outgoings" || nextCat === "Revenue") {
      nextCat = rawPl && rawPl !== "Outgoings" && rawPl !== "Revenue" ? rawPl : "";
    }
    const nextVat = String(u.vatApplies || "No").trim();

    if (String(u.accountName || "").trim() !== existingAccount) return true;
    if (Boolean(u.isNonCash) !== existingIsNonCash) return true;
    if (normalizeReconDateKey_(u.date) !== normalizeReconDateKey_(existingDate)) return true;
    if (String(u.payee || "").trim() !== String(r[3] || "").trim()) return true;
    if (String(u.particulars || "").trim() !== String(r[4] || "").trim()) return true;
    if (nextSignedCents !== toReconCents_(r[5])) return true;
    if (nextCat !== String(r[9] || "").trim()) return true;
    if (nextVat !== (String(r[10] || "").trim() || "No")) return true;
  }

  return false;
}

const STOP_WORDS = new Set([
  "debit", "credit", "ref", "inv", "invoice", "invoices", "bill", "bills", "voided",
  "payment", "expense", "fee", "fees", "bank", "transfer", "ltd", "limited", "inc",
  "the", "and", "to", "for", "from"
]);

/**
 * Helper to compute first and last day of a month string (e.g. "2026-10")
 */
export function getMonthDateRange(monthKey) {
  let year, month; // 1-indexed
  if (monthKey && /^\d{4}-\d{2}$/.test(monthKey)) {
    const parts = monthKey.split("-").map(Number);
    year = parts[0];
    month = parts[1];
  } else {
    const now = new Date();
    year = now.getFullYear();
    month = now.getMonth() + 1;
  }

  const startDate = `${year}-${String(month).padStart(2, "0")}-01`;
  const lastDayNum = new Date(year, month, 0).getDate();
  const endDate = `${year}-${String(month).padStart(2, "0")}-${String(lastDayNum).padStart(2, "0")}`;

  return { year, month, startDate, endDate, lastDayNum };
}

/**
 * Normalizes text for keyword tokenization
 */
export function tokenizeText(text = "") {
  const clean = String(text || "")
    .toLowerCase()
    .replace(/\b\d{1,2}[\/\-]\d{1,2}[\/\-]\d{2,4}\b/g, " ")
    .replace(/[^a-z\s]/g, " ")
    .replace(/\b\d+\b/g, " ");

  const words = clean.split(/\s+/).filter(w => w.length > 2 && !STOP_WORDS.has(w));
  return [...new Set(words)];
}

/**
 * Fetches reconciled bank transactions from connected accounting tool (Xero or QuickBooks)
 * for the tracked bank accounts configured in Master Sheet KeyInfo!H12:H21 (Cash) and KeyInfo!H23:I28 (Non-Cash).
 */
export async function fetchClientReconciledBankTransactions({
  clientName,
  masterSheetId,
  reconSheetId,
  monthKey, // "YYYY-MM"
  prefetchedContext = null,
}) {
  if (!clientName && !masterSheetId) {
    throw new Error("Missing clientName or masterSheetId");
  }

  let sheets = null;
  const ensureSheets = async () => {
    if (!sheets) sheets = await getSheetsClient();
    return sheets;
  };
  const cleanMasterId = masterSheetId ? unwrapSheetId(extractSheetIdFromUrl(masterSheetId) || masterSheetId) : null;
  const cleanReconId = reconSheetId ? unwrapSheetId(extractSheetIdFromUrl(reconSheetId) || reconSheetId) : null;
  if (cleanMasterId === "__INVALID_WS_TOKEN__" || cleanReconId === "__INVALID_WS_TOKEN__") {
    throw new Error("Invalid workspace token");
  }

  let sbCtx = null;
  if (isSupabaseConfigured()) {
    try {
      const { resolveSupabaseSheetContext } = await import("./masterEngineService.js");
      sbCtx = await resolveSupabaseSheetContext({
        spreadsheetId: cleanMasterId || cleanReconId || undefined,
        clientName: clientName ? String(clientName).trim() : undefined,
      });
    } catch (_) { }
  }

  // Defensive fallback: resolve clientName from sbCtx or KeyInfo!B1 if missing
  let resolvedClient = clientName ? String(clientName).trim() : (sbCtx?.clientName ? String(sbCtx.clientName).trim() : "");
  if (!resolvedClient && cleanMasterId && !cleanMasterId.startsWith("sb-")) {
    try {
      const activeSheets = await ensureSheets();
      const b1Resp = await withRetry(() => activeSheets.spreadsheets.values.get({
        spreadsheetId: cleanMasterId,
        range: "KeyInfo!B1"
      }));
      const b1Val = b1Resp.data.values?.[0]?.[0];
      if (b1Val) resolvedClient = String(b1Val).trim();
    } catch (e) {
      console.warn("⚠️ Could not read KeyInfo!B1 in fetchClientReconciledBankTransactions:", e.message);
    }
  }

  if (!resolvedClient) {
    throw new Error("Missing clientName or masterSheetId");
  }

  const { startDate, endDate } = getMonthDateRange(monthKey);

  // 1. Read tracked bank accounts from TenantKeyInfo / pulse_recon_configs (relational) or KeyInfo!H12:H21 + H23:I28
  let trackedAccountNames = prefetchedContext?.trackedAccountNames;
  let trackedNonCashAccountNames = prefetchedContext?.trackedNonCashAccountNames;
  let taxReserveAccountNames = prefetchedContext?.taxReserveAccountNames instanceof Set ? prefetchedContext.taxReserveAccountNames : new Set();
  let xeroBaseCurrencyLocal = prefetchedContext?.baseCurrency || "GBP";
  if (!Array.isArray(trackedAccountNames) || !Array.isArray(trackedNonCashAccountNames)) {
    const useRelationalKeyInfo = Boolean(
      sbCtx?.clientId &&
      (sbCtx.reconReadMode === "relational" ||
        sbCtx.masterMode === "supabase" ||
        sbCtx.gridStorageRetired ||
        sbCtx.phase9CalcMode === "pure_relational")
    );

    if (useRelationalKeyInfo) {
      let relCash = [];
      let relNonCash = [];
      try {
        const { loadTenantKeyInfo } = await import("./tenantKeyInfoService.js");
        const tki = await loadTenantKeyInfo(sbCtx.clientId);
        if (tki) {
          const baseCurrency = String(tki?.primary_currency || "GBP").trim().toUpperCase() || "GBP";
          if (prefetchedContext) prefetchedContext.baseCurrency = baseCurrency;
          xeroBaseCurrencyLocal = baseCurrency;
          const taxReserveExcl = Array.isArray(tki?.key_info_extra?.trackedTaxReserveAccounts)
            ? tki.key_info_extra.trackedTaxReserveAccounts
            : [];
          const bankDetailsList = Array.isArray(tki.bank_account_details) ? tki.bank_account_details : [];
          taxReserveAccountNames = new Set(
            [
              ...taxReserveExcl.map((a) => String(typeof a === "string" ? a : (a?.name || "")).trim().toLowerCase()),
              ...bankDetailsList
                .filter((a) => String(a?.accountRole || "").trim().toLowerCase() === "tax_reserve")
                .map((a) => String(a?.name || "").trim().toLowerCase()),
            ].filter(Boolean)
          );
          if (prefetchedContext) prefetchedContext.taxReserveAccountNames = taxReserveAccountNames;
          const taxReserveNames = taxReserveAccountNames;
          const rawCash = Array.isArray(tki.tracked_bank_accounts) && tki.tracked_bank_accounts.length > 0
            ? tki.tracked_bank_accounts
            : bankDetailsList;
          relCash = rawCash
            .map(a => String(typeof a === "string" ? a : (a?.name || "")).trim())
            .filter(name =>
              name &&
              !name.toLowerCase().includes("non-cash") &&
              !name.endsWith(":") &&
              !taxReserveNames.has(name.toLowerCase())
            );
          relNonCash = (Array.isArray(tki.tracked_non_cash_accounts) ? tki.tracked_non_cash_accounts : [])
            .map(a => String(typeof a === "string" ? a : (a?.name || "")).trim())
            .filter(name => name && !name.toLowerCase().includes("non-cash bank accounts") && !name.endsWith(":"));
        }
      } catch (tkiErr) {
        console.warn("⚠️ Could not load tenant_key_info bank accounts:", tkiErr?.message);
      }

      if (relCash.length === 0 && relNonCash.length === 0) {
        try {
          const sb = getSupabaseAdmin();
          const reconMeta = await loadTenantReconMeta(sbCtx, { supabase: sb }).catch(() => ({}));
          const kiGrid = Array.isArray(reconMeta?.key_info_grid) ? reconMeta.key_info_grid : [];
          for (let r = 11; r <= 20 && r < kiGrid.length; r++) {
            const name = String(kiGrid[r]?.[7] || "").trim();
            if (name && !name.toLowerCase().includes("non-cash") && !name.endsWith(":")) {
              relCash.push(name);
            }
          }
          for (let r = 22; r <= 27 && r < kiGrid.length; r++) {
            const name = String(kiGrid[r]?.[7] || "").trim();
            if (name && !name.toLowerCase().includes("non-cash bank accounts") && !name.endsWith(":")) {
              relNonCash.push(name);
            }
          }
        } catch (cfgErr) {
          console.warn("⚠️ Could not load recon key_info_grid bank accounts:", cfgErr?.message);
        }
      }

      trackedAccountNames = relCash;
      trackedNonCashAccountNames = relNonCash;
    } else {
      const activeSheets = await ensureSheets();
      const [cashKeyResp, nonCashKeyResp] = await Promise.all([
        withRetry(() => activeSheets.spreadsheets.values.get({
          spreadsheetId: cleanMasterId,
          range: "KeyInfo!H12:H21"
        })),
        withRetry(() => activeSheets.spreadsheets.values.get({
          spreadsheetId: cleanMasterId,
          range: "KeyInfo!H23:I28"
        })).catch(() => ({ data: { values: [] } }))
      ]);

      trackedAccountNames = (cashKeyResp.data.values || [])
        .map(r => String(r[0] || "").trim())
        .filter(name => name && !name.toLowerCase().includes("non-cash") && !name.endsWith(":"));

      trackedNonCashAccountNames = (nonCashKeyResp.data.values || [])
        .map(r => String(r[0] || "").trim())
        .filter(name => name && !name.toLowerCase().includes("non-cash bank accounts") && !name.endsWith(":"));
    }

    if (prefetchedContext) {
      prefetchedContext.trackedAccountNames = trackedAccountNames;
      prefetchedContext.trackedNonCashAccountNames = trackedNonCashAccountNames;
    }
  }

  if (trackedAccountNames.length === 0 && trackedNonCashAccountNames.length === 0) {
    return {
      success: true,
      hasTrackedAccounts: false,
      message: "No bank accounts currently configured in Client Settings > Bank Accounts.",
      trackedAccountNames: [],
      trackedNonCashAccountNames: [],
      transactions: [],
      nonCashTransactions: []
    };
  }

  // 2. Resolve Accounting Tool Tokens (Xero priority, then QuickBooks, FreeAgent, Sage)
  let activeTool = null;
  let activeTokens = null;

  for (const candidateTool of ["xero", "quickbooks", "freeagent", "sage"]) {
    const record = await getIntegrationTokens({ clientKey: resolvedClient, masterSheetId: cleanMasterId, tool: candidateTool });
    if (record && record.tokens?.accessToken) {
      activeTool = candidateTool;
      activeTokens = record;
      break;
    }
  }

  if (!activeTool) {
    return {
      success: true,
      hasTrackedAccounts: true,
      hasIntegration: false,
      message: `No connected accounting tool found for ${resolvedClient}. Please connect Xero, QuickBooks, FreeAgent, or Sage in PMA > Integrations.`,
      trackedAccountNames,
      transactions: []
    };
  }

  let transactions = [];
  let nonCashTransactions = [];

  // 3. Ingestion: Xero
  if (activeTool === "xero") {
    let accessToken = activeTokens.tokens?.accessToken;
    let tenantId = activeTokens.tenantId;
    const isShared = Boolean(activeTokens.isSharedGrant);

    const doRefreshXero = async (forceRefresh = true) => {
      console.log(`🔄 Bank Recon: Refreshing Xero access token for ${resolvedClient}...`);
      const refreshed = await refreshStoredIntegrationToken({
        clientKey: activeTokens.clientKey || resolvedClient,
        masterSheetId: cleanMasterId,
        tool: "xero",
        bufferSeconds: 300,
        forceRefresh,
        refreshFn: (latest) => refreshXeroTokens(latest.tokens.refreshToken),
      });
      accessToken = refreshed.accessToken;
      return refreshed.accessToken;
    };

    // Check expiration timestamp
    const nowMs = Date.now();
    let expiresAtMs = activeTokens.expiresAt || 0;
    if (!expiresAtMs && activeTokens.tokens?.expiresAt) {
      expiresAtMs = activeTokens.tokens.expiresAt < 10000000000 ? activeTokens.tokens.expiresAt * 1000 : activeTokens.tokens.expiresAt;
    }
    const isExpiringSoon = !expiresAtMs || (expiresAtMs - nowMs) < 300000;

    if (isExpiringSoon && activeTokens.tokens?.refreshToken) {
      try {
        await doRefreshXero(false);
      } catch (refErr) {
        console.warn("⚠️ Xero proactive refresh warning:", refErr.message);
      }
    }

    // Wrap API calls with auto-refresh retry if 401 / TokenExpired is returned
    const withXeroRetry = async (fn) => {
      try {
        return await fn(accessToken);
      } catch (err) {
        const msg = String(err.message || "");
        if ((msg.includes("401") || msg.includes("TokenExpired") || msg.includes("Unauthorized")) && activeTokens.tokens?.refreshToken) {
          console.log(`🔄 Xero 401 TokenExpired caught. Refreshing token and retrying request...`);
          const newTok = await doRefreshXero();
          return await fn(newTok);
        }
        throw err;
      }
    };

    // Fetch tenant accounts (hoisted across months when prefetchedContext is shared)
    let allXeroAccounts = prefetchedContext?.xeroAccounts;
    if (!Array.isArray(allXeroAccounts)) {
      allXeroAccounts = await withXeroRetry((tok) => fetchXeroBankAccounts(tok, tenantId));
      if (prefetchedContext) prefetchedContext.xeroAccounts = allXeroAccounts;
    }

    // Match tracked non-cash account names strictly (exact normalized name or code)
    const matchAccountListStrict_ = (acc, nameList) => {
      const aNameKey = normalizeBankAccountKey(acc?.name || "");
      const aIdKey = String(acc?.id || "").trim().toLowerCase();
      const aCodeKey = String(acc?.code || "").trim().toLowerCase();
      return nameList.some((tracked) => {
        const tRaw = String(tracked || "").trim().toLowerCase();
        if (!tRaw) return false;
        if (aIdKey && tRaw === aIdKey) return true;
        if (aCodeKey && tRaw === aCodeKey) return true;
        const tNameKey = normalizeBankAccountKey(tRaw);
        return Boolean(aNameKey && tNameKey && aNameKey === tNameKey);
      });
    };
    const isTaxReserveAccount_ = (acc) => {
      const aLower = String(acc?.name || "").trim().toLowerCase();
      const aNorm = normalizeBankAccountKey(aLower);
      if (taxReserveAccountNames.has(aLower)) return true;
      for (const tr of taxReserveAccountNames) {
        if (aNorm && normalizeBankAccountKey(tr) === aNorm) return true;
      }
      return false;
    };

    const matchedNonCashAccounts = allXeroAccounts.filter((acc) => matchAccountListStrict_(acc, trackedNonCashAccountNames));
    const nonCashIdSet = new Set(matchedNonCashAccounts.map((a) => String(a?.id || a?.name || "").toLowerCase()));
    const matchedAccounts = allXeroAccounts.filter((acc) => {
      if (isTaxReserveAccount_(acc)) return false;
      if (nonCashIdSet.has(String(acc?.id || acc?.name || "").toLowerCase())) return false;
      return matchAccountListStrict_(acc, trackedAccountNames);
    });

    const xeroCurrencyById = new Map((allXeroAccounts || []).map((a) => [String(a?.id || "").trim(), String(a?.currency || "").trim().toUpperCase()]));
    const baseCurrency = prefetchedContext?.baseCurrency || xeroBaseCurrencyLocal || "GBP";
    // Query transactions for each matched cash account
    for (const acc of matchedAccounts) {
      const accTxns = await withXeroRetry((tok) => fetchXeroAccountTransactions({
        accessToken: tok,
        tenantId,
        accountId: acc.id,
        accountCurrency: acc.currency,
        baseCurrency,
        accountCurrencyById: xeroCurrencyById,
        startDate,
        endDate
      }));

      accTxns.forEach(tx => {
        transactions.push({
          ...tx,
          accountName: acc.name,
          bankAccountCode: acc.code,
          accountCode: tx.accountCode || acc.code,
          isReconciled: true,
          isNonCash: false,
          source: "xero"
        });
      });
    }

    // Query transactions for each matched non-cash account
    for (const acc of matchedNonCashAccounts) {
      const accTxns = await withXeroRetry((tok) => fetchXeroAccountTransactions({
        accessToken: tok,
        tenantId,
        accountId: acc.id,
        accountCurrency: acc.currency,
        baseCurrency,
        accountCurrencyById: xeroCurrencyById,
        startDate,
        endDate
      }));

      accTxns.forEach(tx => {
        nonCashTransactions.push({
          ...tx,
          accountName: acc.name,
          bankAccountCode: acc.code,
          accountCode: tx.accountCode || acc.code,
          isReconciled: true,
          isNonCash: true,
          source: "xero"
        });
      });
    }
  }

  // 4. Ingestion: QuickBooks Online
  if (activeTool === "quickbooks") {
    let accessToken = activeTokens.tokens?.accessToken;
    const realmId = activeTokens.realmId;

    const doRefreshQB = async (forceRefresh = true) => {
      console.log(`🔄 Bank Recon: Refreshing QuickBooks access token for ${resolvedClient}...`);
      const refreshed = await refreshStoredIntegrationToken({
        clientKey: activeTokens.clientKey || resolvedClient,
        masterSheetId: cleanMasterId,
        tool: "quickbooks",
        bufferSeconds: 300,
        forceRefresh,
        refreshFn: (latest) => refreshQBTokens(latest.tokens.refreshToken),
      });
      accessToken = refreshed.accessToken;
      return refreshed.accessToken;
    };

    const nowMs = Date.now();
    let expiresAtMs = activeTokens.expiresAt || 0;
    if (!expiresAtMs && activeTokens.tokens?.expiresAt) {
      expiresAtMs = activeTokens.tokens.expiresAt < 10000000000 ? activeTokens.tokens.expiresAt * 1000 : activeTokens.tokens.expiresAt;
    }
    const isExpiringSoon = !expiresAtMs || (expiresAtMs - nowMs) < 300000;

    if (isExpiringSoon && activeTokens.tokens?.refreshToken) {
      try {
        await doRefreshQB(false);
      } catch (refErr) {
        console.warn("⚠️ QuickBooks proactive refresh warning:", refErr.message);
      }
    }

    const withQBRetry = async (fn) => {
      try {
        return await fn(accessToken);
      } catch (err) {
        const msg = String(err.message || "");
        if ((msg.includes("401") || msg.includes("TokenExpired") || msg.includes("Unauthorized")) && activeTokens.tokens?.refreshToken) {
          console.log(`🔄 QuickBooks 401 caught. Refreshing token and retrying request...`);
          const newTok = await doRefreshQB();
          return await fn(newTok);
        }
        throw err;
      }
    };

    let allQBAccounts = prefetchedContext?.qbAccounts;
    if (!Array.isArray(allQBAccounts)) {
      allQBAccounts = await withQBRetry((tok) => fetchQuickBooksBankAccounts(tok, realmId));
      if (prefetchedContext) prefetchedContext.qbAccounts = allQBAccounts;
    }
    const matchQbAccountStrict_ = (acc, nameList) => {
      const aNameKey = normalizeBankAccountKey(acc?.name || "");
      const aIdKey = String(acc?.id || "").trim().toLowerCase();
      const aCodeKey = String(acc?.code || "").trim().toLowerCase();
      return nameList.some((tracked) => {
        const tRaw = String(tracked || "").trim().toLowerCase();
        if (!tRaw) return false;
        if (aIdKey && tRaw === aIdKey) return true;
        if (aCodeKey && tRaw === aCodeKey) return true;
        const tNameKey = normalizeBankAccountKey(tRaw);
        return Boolean(aNameKey && tNameKey && aNameKey === tNameKey);
      });
    };
    const isQbTaxReserve_ = (acc) => {
      const aLower = String(acc?.name || "").trim().toLowerCase();
      const aNorm = normalizeBankAccountKey(aLower);
      if (taxReserveAccountNames.has(aLower)) return true;
      for (const tr of taxReserveAccountNames) {
        if (aNorm && normalizeBankAccountKey(tr) === aNorm) return true;
      }
      return false;
    };
    const matchedNonCashAccounts = allQBAccounts.filter((acc) => matchQbAccountStrict_(acc, trackedNonCashAccountNames));
    const qbNonCashIds = new Set(matchedNonCashAccounts.map((a) => String(a?.id || a?.name || "").toLowerCase()));
    const matchedAccounts = allQBAccounts.filter((acc) => {
      if (isQbTaxReserve_(acc)) return false;
      if (qbNonCashIds.has(String(acc?.id || acc?.name || "").toLowerCase())) return false;
      return matchQbAccountStrict_(acc, trackedAccountNames);
    });

    for (const acc of matchedAccounts) {
      const accTxns = await withQBRetry((tok) => fetchQuickBooksAccountTransactions({
        accessToken: tok,
        realmId,
        accountId: acc.id,
        startDate,
        endDate
      }));

      accTxns.forEach(tx => {
        transactions.push({
          ...tx,
          accountName: acc.name,
          accountCode: acc.code,
          isReconciled: true,
          isNonCash: false,
          source: "quickbooks"
        });
      });
    }

    for (const acc of matchedNonCashAccounts) {
      const accTxns = await withQBRetry((tok) => fetchQuickBooksAccountTransactions({
        accessToken: tok,
        realmId,
        accountId: acc.id,
        startDate,
        endDate
      }));

      accTxns.forEach(tx => {
        nonCashTransactions.push({
          ...tx,
          accountName: acc.name,
          accountCode: acc.code,
          isReconciled: true,
          isNonCash: true,
          source: "quickbooks"
        });
      });
    }
  }

  // 5. Ingestion: FreeAgent
  if (activeTool === "freeagent") {
    let accessToken = activeTokens.tokens?.accessToken;

    const doRefreshFreeAgent = async (forceRefresh = true) => {
      console.log(`Bank Recon: Refreshing FreeAgent access token for ${resolvedClient}...`);
      const refreshed = await refreshStoredIntegrationToken({
        clientKey: activeTokens.clientKey || resolvedClient,
        masterSheetId: cleanMasterId,
        tool: "freeagent",
        bufferSeconds: 300,
        forceRefresh,
        refreshFn: (latest) => refreshFreeAgentTokens(latest.tokens.refreshToken),
      });
      accessToken = refreshed.accessToken;
      return refreshed.accessToken;
    };

    const nowMs = Date.now();
    let expiresAtMs = activeTokens.expiresAt || 0;
    if (!expiresAtMs && activeTokens.tokens?.expiresAt) {
      expiresAtMs = activeTokens.tokens.expiresAt < 10000000000 ? activeTokens.tokens.expiresAt * 1000 : activeTokens.tokens.expiresAt;
    }
    const isExpiringSoon = !expiresAtMs || (expiresAtMs - nowMs) < 300000;

    if (isExpiringSoon && activeTokens.tokens?.refreshToken) {
      try {
        await doRefreshFreeAgent(false);
      } catch (refErr) {
        console.warn("FreeAgent proactive refresh warning:", refErr.message);
      }
    }

    const withFreeAgentRetry = async (fn) => {
      try {
        return await fn(accessToken);
      } catch (err) {
        const msg = String(err.message || "");
        if ((msg.includes("401") || msg.includes("TokenExpired") || msg.includes("Unauthorized")) && activeTokens.tokens?.refreshToken) {
          console.log("FreeAgent 401 caught. Refreshing token and retrying request...");
          const newTok = await doRefreshFreeAgent();
          return await fn(newTok);
        }
        throw err;
      }
    };

    let allFaAccounts = prefetchedContext?.freeagentAccounts;
    if (!Array.isArray(allFaAccounts)) {
      allFaAccounts = await withFreeAgentRetry((tok) => fetchFreeAgentBankAccounts(tok));
      if (prefetchedContext) prefetchedContext.freeagentAccounts = allFaAccounts;
    }

    let faCategoriesMap = prefetchedContext?.freeagentCategoriesMap;
    let faContactsMap = prefetchedContext?.freeagentContactsMap;
    if (!(faCategoriesMap instanceof Map) || !(faContactsMap instanceof Map)) {
      const [catRes, conRes] = await Promise.all([
        withFreeAgentRetry((tok) => fetchFreeAgentCategories(tok)).catch(() => null),
        withFreeAgentRetry((tok) => fetchFreeAgentContactsMap(tok)).catch(() => null),
      ]);
      faCategoriesMap = catRes?.byUrl instanceof Map ? catRes.byUrl : new Map();
      faContactsMap = conRes instanceof Map ? conRes : new Map();
      if (prefetchedContext) {
        prefetchedContext.freeagentCategoriesMap = faCategoriesMap;
        prefetchedContext.freeagentContactsMap = faContactsMap;
      }
    }

    const matchFaAccountStrict_ = (acc, nameList) => {
      const aNameKey = normalizeBankAccountKey(acc?.name || "");
      const aIdKey = String(acc?.id || "").trim().toLowerCase();
      const aCodeKey = String(acc?.code || "").trim().toLowerCase();
      return nameList.some((tracked) => {
        const tRaw = String(tracked || "").trim().toLowerCase();
        if (!tRaw) return false;
        if (aIdKey && tRaw === aIdKey) return true;
        if (aCodeKey && tRaw === aCodeKey) return true;
        const tNameKey = normalizeBankAccountKey(tRaw);
        return Boolean(aNameKey && tNameKey && aNameKey === tNameKey);
      });
    };
    const isFaTaxReserve_ = (acc) => {
      const aLower = String(acc?.name || "").trim().toLowerCase();
      const aNorm = normalizeBankAccountKey(aLower);
      if (taxReserveAccountNames.has(aLower)) return true;
      for (const tr of taxReserveAccountNames) {
        if (aNorm && normalizeBankAccountKey(tr) === aNorm) return true;
      }
      return false;
    };

    const matchedNonCashAccounts = allFaAccounts.filter((acc) => matchFaAccountStrict_(acc, trackedNonCashAccountNames));
    const faNonCashIds = new Set(matchedNonCashAccounts.map((a) => String(a?.id || a?.name || "").toLowerCase()));
    const matchedAccounts = allFaAccounts.filter((acc) => {
      if (isFaTaxReserve_(acc)) return false;
      if (faNonCashIds.has(String(acc?.id || acc?.name || "").toLowerCase())) return false;
      return matchFaAccountStrict_(acc, trackedAccountNames);
    });

    for (const acc of matchedAccounts) {
      const accTxns = await withFreeAgentRetry((tok) => fetchFreeAgentAccountTransactions({
        accessToken: tok,
        accountId: acc.id,
        startDate,
        endDate,
        categoriesMap: faCategoriesMap,
        contactsMap: faContactsMap,
      }));

      accTxns.forEach(tx => {
        transactions.push({
          ...tx,
          accountName: acc.name,
          bankAccountCode: acc.code,
          accountCode: tx.accountCode || acc.code,
          isReconciled: true,
          isNonCash: false,
          source: "freeagent"
        });
      });
    }

    for (const acc of matchedNonCashAccounts) {
      const accTxns = await withFreeAgentRetry((tok) => fetchFreeAgentAccountTransactions({
        accessToken: tok,
        accountId: acc.id,
        startDate,
        endDate,
        categoriesMap: faCategoriesMap,
        contactsMap: faContactsMap,
      }));

      accTxns.forEach(tx => {
        nonCashTransactions.push({
          ...tx,
          accountName: acc.name,
          bankAccountCode: acc.code,
          accountCode: tx.accountCode || acc.code,
          isReconciled: true,
          isNonCash: true,
          source: "freeagent"
        });
      });
    }
  }

  // 6. Ingestion: Sage Business Cloud Accounting (v3.1)
  if (activeTool === "sage") {
    let accessToken = activeTokens.tokens?.accessToken;
    const businessId = activeTokens.businessId || activeTokens.tenantId || "";

    const doRefreshSage = async (forceRefresh = true) => {
      console.log(`Bank Recon: Refreshing Sage access token for ${resolvedClient}...`);
      const refreshed = await refreshStoredIntegrationToken({
        clientKey: activeTokens.clientKey || resolvedClient,
        masterSheetId: cleanMasterId,
        tool: "sage",
        bufferSeconds: SAGE_TOKEN_BUFFER_SECONDS,
        forceRefresh,
        refreshFn: (latest) => refreshSageTokens(latest.tokens.refreshToken),
      });
      accessToken = refreshed.accessToken;
      return refreshed.accessToken;
    };

    const nowMs = Date.now();
    let expiresAtMs = activeTokens.expiresAt || 0;
    if (!expiresAtMs && activeTokens.tokens?.expiresAt) {
      expiresAtMs = activeTokens.tokens.expiresAt < 10000000000 ? activeTokens.tokens.expiresAt * 1000 : activeTokens.tokens.expiresAt;
    }
    const isExpiringSoon = !expiresAtMs || (expiresAtMs - nowMs) < SAGE_TOKEN_BUFFER_SECONDS * 1000;

    if (isExpiringSoon && activeTokens.tokens?.refreshToken) {
      try {
        await doRefreshSage(false);
      } catch (refErr) {
        console.warn("Sage proactive refresh warning:", refErr.message);
      }
    }

    const withSageRetry = async (fn) => {
      try {
        return await fn(accessToken);
      } catch (err) {
        const msg = String(err.message || "");
        if ((msg.includes("401") || msg.includes("TokenExpired") || msg.includes("Unauthorized")) && activeTokens.tokens?.refreshToken) {
          console.log("Sage 401 caught. Refreshing token and retrying request...");
          const newTok = await doRefreshSage();
          return await fn(newTok);
        }
        throw err;
      }
    };

    let allSageAccounts = prefetchedContext?.sageAccounts;
    if (!Array.isArray(allSageAccounts)) {
      allSageAccounts = await withSageRetry((tok) => fetchSageBankAccounts(tok, { businessId }));
      if (prefetchedContext) prefetchedContext.sageAccounts = allSageAccounts;
    }

    let sageLedgerMap = prefetchedContext?.sageLedgerMap;
    if (!(sageLedgerMap instanceof Map)) {
      const laRes = await withSageRetry((tok) => fetchSageLedgerAccounts(tok, { businessId })).catch(() => null);
      sageLedgerMap = laRes?.byId instanceof Map ? laRes.byId : new Map();
      if (prefetchedContext) prefetchedContext.sageLedgerMap = sageLedgerMap;
    }

    const matchSageAccountStrict_ = (acc, nameList) => {
      const aNameKey = normalizeBankAccountKey(acc?.name || "");
      const aIdKey = String(acc?.id || "").trim().toLowerCase();
      const aCodeKey = String(acc?.code || "").trim().toLowerCase();
      return nameList.some((tracked) => {
        const tRaw = String(tracked || "").trim().toLowerCase();
        if (!tRaw) return false;
        if (aIdKey && tRaw === aIdKey) return true;
        if (aCodeKey && tRaw === aCodeKey) return true;
        const tNameKey = normalizeBankAccountKey(tRaw);
        return Boolean(aNameKey && tNameKey && aNameKey === tNameKey);
      });
    };
    const isSageTaxReserve_ = (acc) => {
      const aLower = String(acc?.name || "").trim().toLowerCase();
      const aNorm = normalizeBankAccountKey(aLower);
      if (taxReserveAccountNames.has(aLower)) return true;
      for (const tr of taxReserveAccountNames) {
        if (aNorm && normalizeBankAccountKey(tr) === aNorm) return true;
      }
      return false;
    };

    const matchedNonCashAccounts = allSageAccounts.filter((acc) => matchSageAccountStrict_(acc, trackedNonCashAccountNames));
    const sageNonCashIds = new Set(matchedNonCashAccounts.map((a) => String(a?.id || a?.name || "").toLowerCase()));
    const matchedAccounts = allSageAccounts.filter((acc) => {
      if (isSageTaxReserve_(acc)) return false;
      if (sageNonCashIds.has(String(acc?.id || acc?.name || "").toLowerCase())) return false;
      return matchSageAccountStrict_(acc, trackedAccountNames);
    });

    for (const acc of matchedAccounts) {
      const accTxns = await withSageRetry((tok) => fetchSageAccountTransactions({
        accessToken: tok,
        businessId,
        accountId: acc.id,
        accountName: acc.name,
        startDate,
        endDate,
        ledgerAccountsMap: sageLedgerMap,
      }));
      accTxns.forEach((tx) => {
        transactions.push({
          ...tx,
          accountName: acc.name,
          bankAccountCode: acc.code,
          accountCode: tx.accountCode || acc.code,
          isReconciled: true,
          isNonCash: false,
          source: "sage",
        });
      });
    }

    for (const acc of matchedNonCashAccounts) {
      const accTxns = await withSageRetry((tok) => fetchSageAccountTransactions({
        accessToken: tok,
        businessId,
        accountId: acc.id,
        accountName: acc.name,
        startDate,
        endDate,
        ledgerAccountsMap: sageLedgerMap,
      }));
      accTxns.forEach((tx) => {
        nonCashTransactions.push({
          ...tx,
          accountName: acc.name,
          bankAccountCode: acc.code,
          accountCode: tx.accountCode || acc.code,
          isReconciled: true,
          isNonCash: true,
          source: "sage",
        });
      });
    }
  }

  // Sort by date descending (matching performTransactionsUpdate and historical Recon tabs)
  const sortDescByDate = (a, b) => {
    const bNorm = normalizeDateStr(b.date) || String(b.date || "");
    const aNorm = normalizeDateStr(a.date) || String(a.date || "");
    return bNorm.localeCompare(aNorm);
  };
  transactions.sort(sortDescByDate);
  nonCashTransactions.sort(sortDescByDate);

  // Helper: Detect internal pot transfers within the same bank account (ALL pot transfers are excluded)
  const isInternalPotTransfer = (tx) => {
    const acc = (tx.accountName || "").trim().toLowerCase();
    const payee = (tx.payee || "").trim().toLowerCase();
    const part = (tx.particulars || "").trim().toLowerCase();

    const isSubOfAccount = acc && (
      payee.startsWith(acc + ":") ||
      part.startsWith(acc + ":") ||
      (acc.includes(" ") && (payee.startsWith(acc + " - ") || part.startsWith(acc + " - ")))
    );

    return Boolean(isSubOfAccount);
  };

  // Strictly filter transactions to target month date range and exclude internal pot transfers
  const filteredTxns = transactions.filter(tx => {
    if (!tx.date) return false;
    if (tx.date < startDate || tx.date > endDate) return false;
    if (isInternalPotTransfer(tx)) return false;
    return true;
  });

  const filteredNonCashTxns = nonCashTransactions.filter(tx => {
    if (!tx.date) return false;
    if (tx.date < startDate || tx.date > endDate) return false;
    if (isInternalPotTransfer(tx)) return false;
    return true;
  });

  // Train learning map from historical recon tabs once and share across months
  let learningMap = prefetchedContext?.learningMap || null;
  if (!learningMap) {
    learningMap = new Map();
    const effectiveReconKey = reconSheetId
      ? (extractSheetIdFromUrl(reconSheetId) || reconSheetId)
      : (sbCtx?.reconSheetId || resolvedClient || "");
    if (effectiveReconKey) {
      try {
        learningMap = await buildLearningMapFromReconSheet(effectiveReconKey, sheets);
      } catch (learnErr) {
        console.warn("⚠️ Could not build historical learning map:", learnErr.message);
      }
    }
    if (prefetchedContext) prefetchedContext.learningMap = learningMap;
  }

  // Assign unique IDs and predict categories for every transaction
  const categorizedTxns = filteredTxns.map((tx, idx) => {
    const prediction = autoCategorizeTransaction(tx, learningMap);
    return {
      ...tx,
      id: tx.id || `api_${Date.now()}_${idx}_${Math.random().toString(36).substring(2, 6)}`,
      category: prediction.category,
      suggestedCategory: prediction.category,
      confidence: prediction.confidence,
      reason: prediction.reason,
      ...(prediction.provenance ? { provenance: prediction.provenance } : {}),
      ...(prediction.plCategory ? { plCategory: prediction.plCategory } : {}),
      ...(prediction.vatApplies ? { vatApplies: prediction.vatApplies } : {}),
      ...(prediction.ruleId ? { ruleId: prediction.ruleId, ruleName: prediction.ruleName } : {}),
      ...(Array.isArray(prediction.splits) ? { splits: prediction.splits } : {}),
    };
  });

  const categorizedNonCashTxns = filteredNonCashTxns.map((tx, idx) => {
    const prediction = autoCategorizeTransaction(tx, learningMap);
    return {
      ...tx,
      id: tx.id || `api_nc_${Date.now()}_${idx}_${Math.random().toString(36).substring(2, 6)}`,
      category: prediction.category,
      suggestedCategory: prediction.category,
      confidence: prediction.confidence,
      reason: prediction.reason,
      ...(prediction.provenance ? { provenance: prediction.provenance } : {}),
      ...(prediction.plCategory ? { plCategory: prediction.plCategory } : {}),
      ...(prediction.vatApplies ? { vatApplies: prediction.vatApplies } : {}),
      ...(prediction.ruleId ? { ruleId: prediction.ruleId, ruleName: prediction.ruleName } : {}),
      ...(Array.isArray(prediction.splits) ? { splits: prediction.splits } : {}),
    };
  });

  // Fire-and-forget telemetry for explicit bank recon rule hits (`times_matched` / `last_matched_at`)
  const matchedRuleCounts = new Map();
  for (const row of [...categorizedTxns, ...categorizedNonCashTxns]) {
    if (row?.ruleId) {
      const rid = String(row.ruleId);
      matchedRuleCounts.set(rid, (matchedRuleCounts.get(rid) || 0) + 1);
    }
  }
  if (matchedRuleCounts.size > 0 && isSupabaseConfigured() && (sbCtx?.clientId || resolvedClient)) {
    const telemetryTask = (async () => {
      const sb = getSupabaseAdmin();
      if (!sb) return;
      let targetClientId = sbCtx?.clientId || null;
      if (!targetClientId) {
        const escName = String(resolvedClient || "").replace(/[%_\\]/g, "\\$&");
        const { data: clRow } = await sb
          .from("clients")
          .select("id")
          .ilike("client_name", escName)
          .maybeSingle();
        targetClientId = clRow?.id || null;
      }
      if (!targetClientId) return;
      const ruleIds = [...matchedRuleCounts.keys()].slice(0, 500);
      const { data: curRules } = await sb
        .from("pulse_bank_recon_rules")
        .select("id, times_matched")
        .eq("client_id", targetClientId)
        .in("id", ruleIds)
        .limit(500);
      const nowIso = new Date().toISOString();
      for (const r of Array.isArray(curRules) ? curRules : []) {
        const hitCount = matchedRuleCounts.get(String(r.id)) || 0;
        if (hitCount <= 0) continue;
        const { error: ruleTelErr } = await sb
          .from("pulse_bank_recon_rules")
          .update({
            times_matched: (Number(r.times_matched) || 0) + hitCount,
            last_matched_at: nowIso,
          })
          .eq("client_id", targetClientId)
          .eq("id", r.id)
          .eq("times_matched", Number(r.times_matched) || 0);
        if (ruleTelErr) {
          console.warn("[bankTransactionsService] rule telemetry update warning:", ruleTelErr.message);
        }
      }
    })().catch(() => {});
    try {
      waitUntil(telemetryTask);
    } catch {
      // Fallback outside Vercel runtime
    }
  }

  return {
    success: true,
    hasTrackedAccounts: true,
    hasIntegration: true,
    tool: activeTool,
    trackedAccountNames,
    trackedNonCashAccountNames,
    totalTransactions: categorizedTxns.length,
    totalNonCashTransactions: categorizedNonCashTxns.length,
    startDate,
    endDate,
    transactions: categorizedTxns,
    nonCashTransactions: categorizedNonCashTxns
  };
}

/**
 * Robust date parser supporting Excel serial numbers, UK formats (DD/MM/YYYY, DD-MM-YYYY),
 * ISO (YYYY-MM-DD), and textual dates ("14 Oct 2026", "Oct 14, 2026").
 * Stricter parser: never evaluates unstructured arbitrary sentences with native Date().
 */
export function parseBankDate(dateStr) {
  if (dateStr == null || dateStr === "") return null;

  // 1. Excel serial number: e.g. 46308, 45280
  if (typeof dateStr === "number" || (/^\d{5}$/.test(String(dateStr).trim()))) {
    const num = Number(dateStr);
    if (num >= 35000 && num <= 60000) {
      const utcDays = num - 25569;
      const date = new Date(utcDays * 86400 * 1000);
      const y = date.getUTCFullYear();
      const m = date.getUTCMonth() + 1;
      const d = date.getUTCDate();
      return {
        year: y,
        month: m,
        day: d,
        iso: `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`
      };
    }
  }

  const s = String(dateStr).trim();

  // 2. UK format: DD/MM/YYYY or DD-MM-YYYY or DD.MM.YYYY
  const ukMatch = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})$/);
  if (ukMatch) {
    const d = parseInt(ukMatch[1], 10);
    const m = parseInt(ukMatch[2], 10);
    let y = parseInt(ukMatch[3], 10);
    if (y < 100) y += 2000;
    if (m >= 1 && m <= 12 && d >= 1 && d <= 31) {
      return {
        year: y,
        month: m,
        day: d,
        iso: `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`
      };
    }
  }

  // 3. ISO format: YYYY-MM-DD or YYYY/MM/DD
  const isoMatch = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/);
  if (isoMatch) {
    const y = parseInt(isoMatch[1], 10);
    const m = parseInt(isoMatch[2], 10);
    const d = parseInt(isoMatch[3], 10);
    if (m >= 1 && m <= 12 && d >= 1 && d <= 31) {
      return {
        year: y,
        month: m,
        day: d,
        iso: `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`
      };
    }
  }

  // 4. Textual month format: "15 Oct 2026", "5 October 2026", "15-Oct-26", "Oct 15, 2026"
  const monthNames = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
  const textMonthMatch = s.match(/^(\d{1,2})[\s\-/.]([a-zA-Z]{3,})[\s\-/.](?:'?)(\d{2,4})$/);
  if (textMonthMatch) {
    const d = parseInt(textMonthMatch[1], 10);
    const monthStr = textMonthMatch[2].toLowerCase();
    let y = parseInt(textMonthMatch[3], 10);
    if (y < 100) y += 2000;
    const mIdx = monthNames.findIndex(mn => monthStr.startsWith(mn));
    if (mIdx !== -1 && d >= 1 && d <= 31) {
      const m = mIdx + 1;
      return {
        year: y,
        month: m,
        day: d,
        iso: `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`
      };
    }
  }

  // 5. Month-first textual format: "Nov 14, 2026", "November 14 2026"
  const monthFirstMatch = s.match(/^([a-zA-Z]{3,})\s+(\d{1,2}),?\s+(\d{2,4})$/);
  if (monthFirstMatch) {
    const monthStr = monthFirstMatch[1].toLowerCase();
    const d = parseInt(monthFirstMatch[2], 10);
    let y = parseInt(monthFirstMatch[3], 10);
    if (y < 100) y += 2000;
    const mIdx = monthNames.findIndex(mn => monthStr.startsWith(mn));
    if (mIdx !== -1 && d >= 1 && d <= 31) {
      const m = mIdx + 1;
      return {
        year: y,
        month: m,
        day: d,
        iso: `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`
      };
    }
  }

  return null;
}

const MONTH_NAMES_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * Formats a parsed bank date object into strict d-Mmm-yy format (e.g. "24-Oct-26", "4-Nov-26").
 */
export function formatBankDateDMmmYy(dateObj) {
  if (!dateObj || !dateObj.year || !dateObj.month || !dateObj.day) return "";
  const d = dateObj.day;
  const m = MONTH_NAMES_SHORT[dateObj.month - 1] || "";
  const yy = String(dateObj.year).slice(-2);
  return `${d}-${m}-${yy}`;
}

/**
 * Splits a CSV line while respecting double-quoted fields (e.g. "£2,000.00")
 */
function splitCsvLine(line) {
  const result = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === "," && !inQuotes) {
      result.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  result.push(current.trim());
  return result.map(c => c.replace(/^["']|["']$/g, "").trim());
}

/**
 * Parses a numeric currency cell string (returns null if empty or non-numeric)
 */
function parseCellNumber(rawCell) {
  if (rawCell == null) return null;
  const str = String(rawCell).trim();
  if (!str) return null;
  const withoutCurr = str.replace(/^[£$€\s]+|[£$€\s]+$/g, "");
  const isParenNeg = /^\(.*\)$/.test(withoutCurr);
  const numStr = withoutCurr.replace(/[()£$€,\s]/g, "");
  if (numStr === "" || isNaN(Number(numStr))) return null;
  const val = parseFloat(numStr);
  return isParenNeg ? -Math.abs(val) : val;
}

/**
 * Determines whether a VAT column cell indicates VAT applies ("Yes" vs "No")
 */
function parseVatAppliesCell(rawVat) {
  if (!rawVat) return "No";
  const v = String(rawVat).trim().toLowerCase();
  if (!v || v.includes("no vat") || v.includes("exempt") || v.includes("zero") || v.includes("out of scope") || /^0(?:\.0+)?%/.test(v) || v === "no" || v === "none") {
    return "No";
  }
  if (v === "yes" || v.includes("20%") || v.includes("20.0%") || v.includes("standard") || /[1-9]\d*(?:\.\d+)?%/.test(v)) {
    return "Yes";
  }
  return "No";
}

/**
 * Splits raw pasted text into logical lines, preserving embedded newlines inside
 * quoted CSV/TSV cells and preserving leading/trailing tab delimiters.
 */
function splitRawTextLines_(rawText) {
  const s = String(rawText || "");
  const lines = [];
  let current = "";
  let inQuotes = false;

  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '"') {
      if (inQuotes && s[i + 1] === '"') {
        current += '""';
        i++;
      } else if (inQuotes) {
        const nextCh = s[i + 1];
        if (nextCh === undefined || nextCh === "\t" || nextCh === "," || nextCh === "\n" || nextCh === "\r") {
          inQuotes = false;
        }
        current += '"';
      } else {
        const prevCh = i === 0 ? "\n" : s[i - 1];
        if (prevCh === "\t" || prevCh === "," || prevCh === "\n" || prevCh === "\r") {
          inQuotes = true;
        }
        current += '"';
      }
    } else if (ch === "\r") {
      if (s[i + 1] === "\n") i++;
      if (inQuotes) {
        current += " ";
      } else {
        lines.push(current);
        current = "";
      }
    } else if (ch === "\n") {
      if (inQuotes) {
        current += " ";
      } else {
        lines.push(current);
        current = "";
      }
    } else {
      current += ch;
    }
  }
  if (current !== "") {
    lines.push(current);
  }
  return lines;
}

function normalizeHeaderCell_(rawHeader) {
  return String(rawHeader || "")
    .replace(/[▲▼↑↓↕ⓘℹ*]/g, " ")
    .replace(/\s*\((?:gbp|usd|eur|aud|nzd|cad|£|\$|€)\)\s*/gi, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function isVatToken_(val) {
  const v = String(val || "").trim();
  if (!v) return false;
  return /^(?:\d{1,2}(?:\.\d+)?%\s*[a-z]{0,4}|no\s*vat|zero[- ]rated|exempt|out\s*of\s*scope)$/i.test(v);
}

function isUiNoiseOrPlaceholder_(val) {
  const v = String(val || "").replace(/\s+/g, " ").trim().toLowerCase();
  if (!v) return true;
  return (
    v === "-" ||
    v === "--" ||
    v === "—" ||
    v === "n/a" ||
    v === "none" ||
    v === "select payee" ||
    v === "add payee" ||
    v === "select a payee" ||
    v === "optional" ||
    v === "select..." ||
    v === "select category" ||
    v === "categorise" ||
    v === "categorize" ||
    v === "uncategorised" ||
    v === "uncategorized" ||
    v === "uncategorised expense" ||
    v === "uncategorized expense" ||
    v === "uncategorised income" ||
    v === "uncategorized income" ||
    v === "add" ||
    v === "confirm" ||
    v === "match" ||
    v === "review" ||
    v === "exclude" ||
    v === "view" ||
    v === "split" ||
    v === "undo" ||
    v === "unreconciled" ||
    v === "pending" ||
    v === "for review" ||
    v === "posted" ||
    v === "excluded"
  );
}

function cleanDescriptiveCell_(val) {
  const s = String(val ?? "").replace(/\s+/g, " ").trim();
  if (!s || isUiNoiseOrPlaceholder_(s)) return "";
  return s;
}

const DATE_HEADER_EXACT = new Set([
  "date", "txn date", "trans date", "transaction date", "statement date",
  "posting date", "posted date", "value date", "completed date", "started date", "payment date"
]);

const PAYEE_HEADER_EXACT = new Set([
  "payee", "payee name", "contact", "contact name", "name",
  "vendor", "vendor name", "supplier", "supplier name", "customer", "customer name",
  "from/to", "from / to", "to/from", "to / from", "who",
  "merchant", "merchant name", "counterparty", "counter party",
  "payee/payer", "payer/payee", "paid to", "received from",
  "vendor/customer", "customer/vendor", "supplier/customer", "customer/supplier",
  "supplier / customer", "customer / supplier", "payee / vendor", "vendor / payee"
]);

const DESC_HEADER_PRIMARY = new Set([
  "description", "bank detail", "bank details", "bank description", "bank text",
  "particulars", "details", "detail", "memo", "memo/description", "memo / description",
  "description/memo", "description / memo", "transaction description", "line description",
  "statement description", "original description", "payment description", "statement line",
  "transaction details", "transaction detail", "narrative", "narration",
  "payee / particulars", "payee/particulars", "payee / description", "payee/description",
  "payee & description", "item details"
]);

const DESC_HEADER_SECONDARY = new Set(["notes", "your comments"]);

const REF_HEADER_EXACT = new Set([
  "reference", "ref", "ref.", "ref no", "ref no.", "reference no", "reference number",
  "payment ref", "payment reference", "bank reference", "code", "analysis code"
]);

const VAT_HEADER_EXACT = new Set([
  "vat", "vat rate", "vat code", "vat?", "tax", "tax rate", "tax code", "gst", "vat / tax", "tax / vat"
]);

const SPENT_HEADER_BASE = new Set([
  "spent", "out", "money out", "debit", "debits", "debit amount",
  "paid out", "withdrawal", "withdrawals", "outflow", "charge", "charges"
]);

const RECEIVED_HEADER_BASE = new Set([
  "received", "in", "money in", "credit", "credits", "credit amount",
  "deposit", "deposits", "receipt", "receipts", "paid in", "inflow", "refund", "refunds"
]);

const AMOUNT_HEADER_EXACT = new Set([
  "amount", "total", "value", "net amount", "gross amount", "transaction amount", "statement amount"
]);

const IGNORE_CATEGORY_OR_META_EXACT = new Set([
  "balance", "running balance", "statement balance",
  "category", "categorise", "categorize", "match", "category or match",
  "match/categorise", "match / categorise", "match/categorize", "categorise or match",
  "account", "gl account", "nominal code",
  "action", "actions", "status", "state", "reconciled", "reviewed",
  "type", "transaction type", "txn type", "payment type", "select", "select all"
]);

function buildColumnMapFromHeaderRow_(cols, lowerJoined = "") {
  const normalizedCols = cols.map(normalizeHeaderCell_);
  const hasChargeCol = normalizedCols.some(hl => hl === "charge" || hl === "charges");
  const hasAnyDateOrNum = cols.some(c => parseBankDate(c) || parseCellNumber(c) !== null);

  const colMap = {
    dateCol: -1,
    descCol: -1,
    extraDescCols: [],
    payeeCol: -1,
    refCol: -1,
    vatCol: -1,
    spentCol: -1,
    receivedCol: -1,
    amountCol: -1,
    balanceCol: -1,
    ignoreCols: new Set(),
    headerLength: cols.length
  };

  let matchedCount = 0;
  let secondaryDescCol = -1;
  let codeRefCol = -1;

  normalizedCols.forEach((hl, cIdx) => {
    if (!hl) return;

    if (colMap.dateCol === -1 && (DATE_HEADER_EXACT.has(hl) || hl.includes("transaction date") || hl.includes("statement date"))) {
      colMap.dateCol = cIdx;
      matchedCount++;
    } else if (colMap.payeeCol === -1 && PAYEE_HEADER_EXACT.has(hl)) {
      colMap.payeeCol = cIdx;
      matchedCount++;
    } else if (DESC_HEADER_PRIMARY.has(hl)) {
      if (colMap.descCol === -1) {
        colMap.descCol = cIdx;
      } else {
        colMap.extraDescCols.push(cIdx);
      }
      matchedCount++;
    } else if (DESC_HEADER_SECONDARY.has(hl)) {
      if (secondaryDescCol === -1) {
        secondaryDescCol = cIdx;
      } else {
        colMap.extraDescCols.push(cIdx);
      }
      matchedCount++;
    } else if (hl === "code" || hl === "analysis code") {
      if (codeRefCol === -1) codeRefCol = cIdx;
      matchedCount++;
    } else if (colMap.refCol === -1 && (REF_HEADER_EXACT.has(hl) || hl.includes("cheque") || hl.includes("check no") || hl.includes("check number"))) {
      colMap.refCol = cIdx;
      matchedCount++;
    } else if (colMap.vatCol === -1 && VAT_HEADER_EXACT.has(hl)) {
      colMap.vatCol = cIdx;
      matchedCount++;
    } else if (
      colMap.spentCol === -1 &&
      (SPENT_HEADER_BASE.has(hl) ||
        (!hasChargeCol && (hl === "payment" || hl === "payments")) ||
        hl.startsWith("spent ") ||
        hl.startsWith("money out ") ||
        hl.startsWith("debit "))
    ) {
      colMap.spentCol = cIdx;
      matchedCount++;
    } else if (
      colMap.receivedCol === -1 &&
      (RECEIVED_HEADER_BASE.has(hl) ||
        (hasChargeCol && (hl === "payment" || hl === "payments")) ||
        hl.startsWith("received ") ||
        hl.startsWith("money in ") ||
        hl.startsWith("credit "))
    ) {
      colMap.receivedCol = cIdx;
      matchedCount++;
    } else if (colMap.amountCol === -1 && (AMOUNT_HEADER_EXACT.has(hl) || hl.startsWith("amount "))) {
      colMap.amountCol = cIdx;
      matchedCount++;
    } else if (IGNORE_CATEGORY_OR_META_EXACT.has(hl) || hl.includes("balance")) {
      if (hl.includes("balance") && colMap.balanceCol === -1) {
        colMap.balanceCol = cIdx;
      }
      colMap.ignoreCols.add(cIdx);
      matchedCount++;
    }
  });

  if (secondaryDescCol !== -1) {
    if (colMap.descCol === -1) {
      colMap.descCol = secondaryDescCol;
    } else {
      colMap.extraDescCols.push(secondaryDescCol);
    }
  }
  if (colMap.refCol === -1 && codeRefCol !== -1) {
    colMap.refCol = codeRefCol;
  }

  const lower = lowerJoined || cols.join(" ").trim().toLowerCase();
  const hasCoreCol =
    colMap.dateCol !== -1 ||
    colMap.spentCol !== -1 ||
    colMap.receivedCol !== -1 ||
    colMap.amountCol !== -1 ||
    colMap.descCol !== -1 ||
    colMap.payeeCol !== -1;
  const legacyPrefix =
    lower.startsWith("date") ||
    lower.startsWith("cheque no") ||
    lower.startsWith("description") ||
    lower.startsWith("reference") ||
    lower.startsWith("status");

  const isHeaderRow = !hasAnyDateOrNum && ((matchedCount >= 2 && hasCoreCol) || legacyPrefix);

  return { isHeaderRow, colMap, matchedCount };
}

/**
 * Parses user-pasted text (tab-separated from Xero/QB reports) or CSV/Excel rows
 * and applies strict month-boundary filtering.
 */
export function parseUnreconciledItems({
  rawText = "",
  rows = null, // Optional 2D array of strings from Excel
  monthKey = "" // "YYYY-MM", "YYMM", etc.
}) {
  let targetYear = null;
  let targetMonth = null;
  if (monthKey) {
    const mk = String(monthKey).trim();
    if (/^\d{4}-\d{2}$/.test(mk)) {
      const [y, m] = mk.split("-").map(Number);
      targetYear = y; targetMonth = m;
    } else if (/^\d{2}\d{2}$/.test(mk)) {
      targetYear = 2000 + parseInt(mk.slice(0, 2), 10);
      targetMonth = parseInt(mk.slice(2, 4), 10);
    } else if (/^\d{4}\/\d{2}$/.test(mk)) {
      const [y, m] = mk.split("/").map(Number);
      targetYear = y; targetMonth = m;
    } else if (/^\d{6}$/.test(mk)) {
      targetYear = parseInt(mk.slice(0, 4), 10);
      targetMonth = parseInt(mk.slice(4, 6), 10);
    }
  }

  const targetMonthLabel = targetYear && targetMonth
    ? new Date(targetYear, targetMonth - 1, 1).toLocaleDateString("en-GB", { month: "long", year: "numeric" })
    : (monthKey || "Target Month");

  let inputRows = [];
  const spaceSplitRows = new Set();
  if (Array.isArray(rows) && rows.length > 0) {
    inputRows = rows.map(r => Array.isArray(r) ? r.map(c => String(c ?? "").trim()) : [String(r)]);
  } else if (rawText && typeof rawText === "string") {
    const rawLines = splitRawTextLines_(rawText).filter(l => l.trim() !== "");
    inputRows = rawLines.map((line, rIdx) => {
      if (line.includes("\t")) {
        return line.replace(/\r$/, "").split("\t").map(c => {
          const t = c.trim();
          if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) {
            return t.slice(1, -1).replace(/""/g, '"').trim();
          }
          return t;
        });
      }
      const trimmed = line.trim();
      if (trimmed.includes(",")) {
        return splitCsvLine(trimmed);
      } else if (/\s{2,}/.test(trimmed)) {
        spaceSplitRows.add(rIdx);
        return trimmed.split(/\s{2,}/).map(c => c.trim());
      } else {
        const m = trimmed.match(/^(\d{1,2}[/-]\d{1,2}[/-]\d{2,4}|\d{1,2}\s+[A-Za-z]{3}\s+\d{2,4})\s+(.+?)\s+([£$€]?\(?-?\d[\d,.]*\)?)$/);
        if (m) {
          return [m[1], m[2], m[3]];
        }
        return [trimmed];
      }
    });
  }

  if (inputRows.length === 0) {
    return {
      success: true,
      items: [],
      validItems: [],
      hasUnreconSection: false,
      unreconSectionCount: 0,
      otherSectionCount: 0,
      totalLinesProcessed: 0,
      inMonthCount: 0,
      otherMonthCount: 0,
      skippedSummaryCount: 0,
      skippedLines: [],
      targetMonth: { year: targetYear, month: targetMonth, label: targetMonthLabel }
    };
  }

  const hasUnreconSection = inputRows.some(r => {
    const txt = (Array.isArray(r) ? r.join(" ") : String(r)).toLowerCase();
    return (txt.includes("unreconciled statement lines") || txt.includes("unreconciled bank statement lines")) && !txt.includes("total");
  });

  const isStructuredReport = inputRows.some(r => {
    const txt = (Array.isArray(r) ? r.join(" ") : String(r)).toLowerCase();
    return txt.includes("reconciliation summary") ||
      txt.includes("totals summary") ||
      txt.includes("statement balances") ||
      txt.includes("plus outstanding") ||
      txt.includes("plus unreconciled") ||
      txt.includes("balance in xero");
  });

  const SUMMARY_REGEX = /\b(statement balance|balance in xero|balance as per|calculated balance out by|imported statement balance|total outstanding|total payments|total receipts|total unreconciled|closing balance|opening balance|bank account:|account number:|page \d+ of \d+|reconciliation summary|reconciliation report|bank reconciliation|totals summary)\b/i;

  let currentSection = null;
  let activeColumnMap = null;
  const items = [];
  const skippedLines = [];

  // Detect headerless QuickBooks formats when first non-empty row is not a header row
  const firstNonEmptyRow = inputRows.find(r => r.some(c => String(c || "").trim() !== "")) || [];
  const firstRowHeaderCheck = buildColumnMapFromHeaderRow_(firstNonEmptyRow);
  if (!firstRowHeaderCheck.isHeaderRow && firstNonEmptyRow.length >= 6) {
    const nonEmptyRows = inputRows.filter(r => r.some(c => String(c || "").trim() !== ""));
    const dIdx = nonEmptyRows.length > 0 && nonEmptyRows.every(r => String(r[0] || "").trim() === "") ? 1 : 0;

    // Variant 1: 7-column QuickBooks (Date, Bank detail/Desc, Payee, Categorise, VAT, Spent, Received)
    // including trailing empty Received omitted (dIdx + 6) or trailing Action column (dIdx + 8)
    const looksLikeQb7Col =
      nonEmptyRows.length > 0 &&
      nonEmptyRows.every(r => {
        if (r.length < dIdx + 6 || r.length > dIdx + 8) return false;
        if (!parseBankDate(r[dIdx])) return false;
        const vatCell = String(r[dIdx + 4] || "").trim();
        if (vatCell && !isVatToken_(vatCell)) return false;
        const col5Num = parseCellNumber(r[dIdx + 5]);
        const col6Num = r.length >= dIdx + 7 ? parseCellNumber(r[dIdx + 6]) : null;
        return (col5Num !== null && col6Num === null) || (col5Num === null && col6Num !== null);
      });

    if (looksLikeQb7Col) {
      activeColumnMap = {
        dateCol: dIdx,
        descCol: dIdx + 1,
        extraDescCols: [],
        payeeCol: dIdx + 2,
        refCol: -1,
        vatCol: dIdx + 4,
        spentCol: dIdx + 5,
        receivedCol: dIdx + 6,
        amountCol: -1,
        balanceCol: -1,
        ignoreCols: new Set([dIdx + 3, dIdx + 7]),
        headerLength: dIdx + 7
      };
    } else {
      // Variant 2: 6-column QuickBooks without Payee (Date, Bank detail, Categorise, VAT, Spent, Received [| Action])
      const hasVatInCol3 = nonEmptyRows.some(r => r.length >= dIdx + 6 && isVatToken_(r[dIdx + 3]));
      const looksLikeQb6ColNoPayee =
        hasVatInCol3 &&
        nonEmptyRows.every(r => {
          if (r.length < dIdx + 5 || r.length > dIdx + 7) return false;
          if (!parseBankDate(r[dIdx])) return false;
          const vatCell = String(r[dIdx + 3] || "").trim();
          if (vatCell && !isVatToken_(vatCell)) return false;
          const col4Num = parseCellNumber(r[dIdx + 4]);
          const col5Num = r.length >= dIdx + 6 ? parseCellNumber(r[dIdx + 5]) : null;
          return (col4Num !== null && col5Num === null) || (col4Num === null && col5Num !== null);
        });

      if (looksLikeQb6ColNoPayee) {
        activeColumnMap = {
          dateCol: dIdx,
          descCol: dIdx + 1,
          extraDescCols: [],
          payeeCol: -1,
          refCol: -1,
          vatCol: dIdx + 3,
          spentCol: dIdx + 4,
          receivedCol: dIdx + 5,
          amountCol: -1,
          balanceCol: -1,
          ignoreCols: new Set([dIdx + 2, dIdx + 6]),
          headerLength: dIdx + 6
        };
      }
    }
  }

  inputRows.forEach((cols, idx) => {
    const joinedLine = cols.join(" ").trim();
    if (!joinedLine) return;

    const lower = joinedLine.toLowerCase();

    // Section headings in Xero statement
    if (lower.includes("outstanding payments") && !lower.includes("total")) {
      currentSection = "payments";
      skippedLines.push({ line: joinedLine, reason: "Section heading (Payments)" });
      return;
    }
    if ((lower.includes("outstanding receipts") || lower.includes("outstanding deposits")) && !lower.includes("total")) {
      currentSection = "receipts";
      skippedLines.push({ line: joinedLine, reason: "Section heading (Receipts)" });
      return;
    }
    if (lower.includes("unreconciled statement lines") && !lower.includes("total")) {
      currentSection = "unreconciled";
      skippedLines.push({ line: joinedLine, reason: "Section heading (Unreconciled statement lines)" });
      return;
    }
    if (lower.includes("statement lines") && !lower.includes("total") && !lower.includes("unreconciled")) {
      currentSection = "statement_lines";
      skippedLines.push({ line: joinedLine, reason: "Section heading (Statement lines)" });
      return;
    }

    // Section end boundaries / summary footers
    if (lower.includes("total outstanding") ||
      lower.includes("total unreconciled") ||
      lower.includes("statement balance") ||
      lower.includes("totals summary") ||
      lower.includes("balance in xero") ||
      lower.includes("statement balances") ||
      lower.includes("calculated balance out by") ||
      lower.includes("imported statement balance") ||
      lower.includes("closing balance") ||
      lower.includes("opening balance")) {
      currentSection = null;
      skippedLines.push({ line: joinedLine, reason: "Summary/Balance boundary row" });
      return;
    }

    // In a structured report, ignore any lines outside active transaction sections
    if (isStructuredReport && !currentSection) {
      skippedLines.push({ line: joinedLine, reason: "Outside transaction sections" });
      return;
    }

    // Skip summary, totals, and report metadata lines
    if (SUMMARY_REGEX.test(lower)) {
      skippedLines.push({ line: joinedLine, reason: "Summary/Balance row" });
      return;
    }

    // Detect and record table column headers before skipping header row
    const headerCheck = buildColumnMapFromHeaderRow_(cols, lower);
    if (headerCheck.isHeaderRow) {
      const { colMap } = headerCheck;
      if (colMap.spentCol !== -1 || colMap.receivedCol !== -1 || colMap.amountCol !== -1) {
        activeColumnMap = colMap;
      }
      skippedLines.push({ line: joinedLine, reason: "Column headers" });
      return;
    }

    let dateObj = null;
    let displayDateFallback = "";
    let amount = 0;
    let isNegative = false;
    let payee = "Unreconciled item";
    let particulars = "";
    let reference = "";
    let vatApplies = "No";
    let hasExplicitVat = false;

    // Path A: Header-mapped format (QuickBooks/Xero Spent/Received or single Amount export)
    if (activeColumnMap && (activeColumnMap.spentCol !== -1 || activeColumnMap.receivedCol !== -1 || activeColumnMap.amountCol !== -1)) {
      let foundDateCol = -1;
      if (activeColumnMap.dateCol !== -1 && cols[activeColumnMap.dateCol]) {
        const d = parseBankDate(cols[activeColumnMap.dateCol]);
        if (d) {
          dateObj = d;
          foundDateCol = activeColumnMap.dateCol;
          displayDateFallback = cols[activeColumnMap.dateCol];
        }
      }
      if (!dateObj) {
        for (let c = 0; c < Math.min(cols.length, 6); c++) {
          const d = parseBankDate(cols[c]);
          if (d) {
            dateObj = d;
            foundDateCol = c;
            displayDateFallback = cols[c];
            break;
          }
        }
      }
      if (!dateObj) {
        skippedLines.push({ line: joinedLine, reason: "No date found" });
        return;
      }

      let colOffset = 0;
      if (activeColumnMap.dateCol !== -1 && foundDateCol !== -1 && foundDateCol !== activeColumnMap.dateCol) {
        const candidateOffset = foundDateCol - activeColumnMap.dateCol;
        const prefixEmptyOrCheck = cols.slice(0, foundDateCol).every(c => {
          const t = String(c || "").trim();
          return !t || t === "☐" || t === "☑" || t === "✓";
        });
        const shiftedSpentOk = activeColumnMap.spentCol !== -1 && parseCellNumber(cols[activeColumnMap.spentCol + candidateOffset]) !== null;
        const shiftedRecOk = activeColumnMap.receivedCol !== -1 && parseCellNumber(cols[activeColumnMap.receivedCol + candidateOffset]) !== null;
        const shiftedAmtOk = activeColumnMap.amountCol !== -1 && parseCellNumber(cols[activeColumnMap.amountCol + candidateOffset]) !== null;
        if (prefixEmptyOrCheck && (shiftedSpentOk || shiftedRecOk || shiftedAmtOk)) {
          colOffset = candidateOffset;
        }
      }

      const cellAt = (cIdx) => (cIdx != null && cIdx >= 0 ? cols[cIdx + colOffset] : undefined);

      const spentVal = activeColumnMap.spentCol !== -1 ? parseCellNumber(cellAt(activeColumnMap.spentCol)) : null;
      const receivedVal = activeColumnMap.receivedCol !== -1 ? parseCellNumber(cellAt(activeColumnMap.receivedCol)) : null;
      let singleAmtVal = activeColumnMap.amountCol !== -1 ? parseCellNumber(cellAt(activeColumnMap.amountCol)) : null;

      // Fallback for multi-space pasted single-amount rows where blank middle columns collapsed
      const isShortSpaceSplit =
        activeColumnMap.spentCol === -1 &&
        activeColumnMap.receivedCol === -1 &&
        activeColumnMap.amountCol !== -1 &&
        singleAmtVal === null &&
        cols.length < (activeColumnMap.headerLength || 0) &&
        (spaceSplitRows.has(idx) || cols.length >= 2);
      if (isShortSpaceSplit) {
        for (let c = cols.length - 1; c > foundDateCol; c--) {
          if (activeColumnMap.balanceCol !== -1 && c === activeColumnMap.balanceCol + colOffset && c > foundDateCol + 1) {
            continue;
          }
          const n = parseCellNumber(cols[c]);
          if (n !== null && Math.abs(n) > 0) {
            singleAmtVal = n;
            break;
          }
        }
      }

      if (spentVal !== null && Math.abs(spentVal) > 0) {
        amount = Math.abs(spentVal);
        isNegative = true;
      } else if (receivedVal !== null && Math.abs(receivedVal) > 0) {
        amount = Math.abs(receivedVal);
        isNegative = false;
      } else if (singleAmtVal !== null && Math.abs(singleAmtVal) > 0) {
        amount = Math.abs(singleAmtVal);
        isNegative = singleAmtVal < 0;
        if (currentSection === "payments") isNegative = true;
        else if (currentSection === "receipts") isNegative = false;
      } else {
        skippedLines.push({ line: joinedLine, reason: "No amount found" });
        return;
      }

      let rawDesc = cleanDescriptiveCell_(cellAt(activeColumnMap.descCol));
      let rawPayee = cleanDescriptiveCell_(cellAt(activeColumnMap.payeeCol));
      let extraDesc = "";
      for (const extraIdx of activeColumnMap.extraDescCols || []) {
        const candidate = cleanDescriptiveCell_(cellAt(extraIdx));
        if (candidate && candidate !== rawDesc && candidate !== rawPayee) {
          extraDesc = candidate;
          break;
        }
      }
      if (!rawDesc && extraDesc) {
        rawDesc = extraDesc;
        extraDesc = "";
      }
      reference = cleanDescriptiveCell_(cellAt(activeColumnMap.refCol));

      // Defensive fallback if header-mapped payee & description were both unmapped/blank
      if (!rawPayee && !rawDesc) {
        const usedOrIgnoredCols = new Set();
        [
          foundDateCol,
          activeColumnMap.dateCol + colOffset,
          activeColumnMap.spentCol + colOffset,
          activeColumnMap.receivedCol + colOffset,
          activeColumnMap.amountCol + colOffset,
          activeColumnMap.vatCol + colOffset,
          activeColumnMap.refCol + colOffset,
          activeColumnMap.balanceCol + colOffset,
        ].forEach(c => {
          if (Number.isInteger(c) && c >= 0) usedOrIgnoredCols.add(c);
        });
        for (const ig of activeColumnMap.ignoreCols || []) {
          if (Number.isInteger(ig) && ig >= 0) usedOrIgnoredCols.add(ig + colOffset);
        }

        const fallbackCandidates = [];
        cols.forEach((rawCell, cIdx) => {
          if (usedOrIgnoredCols.has(cIdx)) return;
          const cleaned = cleanDescriptiveCell_(rawCell);
          if (!cleaned) return;
          if (parseCellNumber(cleaned) !== null) return;
          if (parseBankDate(cleaned)) return;
          if (isVatToken_(cleaned)) return;
          fallbackCandidates.push(cleaned);
        });
        if (fallbackCandidates.length > 0) {
          rawDesc = fallbackCandidates[0];
          if (fallbackCandidates.length >= 2 && fallbackCandidates[1] !== rawDesc) {
            extraDesc = fallbackCandidates[1];
          }
        }
      }

      payee = rawPayee || rawDesc || reference || "Unreconciled item";
      if (rawPayee && rawDesc) {
        particulars = rawDesc;
      } else if (rawPayee && !rawDesc) {
        particulars = extraDesc || reference || rawPayee;
      } else if (!rawPayee && rawDesc) {
        particulars = extraDesc || reference || rawDesc;
      } else {
        particulars = reference || payee;
      }

      const mappedVatCell = cellAt(activeColumnMap.vatCol);
      if (activeColumnMap.vatCol !== -1 && String(mappedVatCell || "").trim() !== "") {
        vatApplies = parseVatAppliesCell(mappedVatCell);
        hasExplicitVat = true;
      } else if (activeColumnMap.vatCol === -1) {
        const vatMatchCell = cols.find((c, cIdx) => cIdx !== foundDateCol && isVatToken_(c));
        if (vatMatchCell) {
          vatApplies = parseVatAppliesCell(vatMatchCell);
          hasExplicitVat = true;
        }
      }
    } else {
      // Path B: Standard single-amount format (e.g. Xero Reconciliation Summary or generic CSV/paste)
      const cleanCols = cols.filter(c => c !== "");
      if (cleanCols.length < 2) {
        skippedLines.push({ line: joinedLine, reason: "Not enough columns" });
        return;
      }

      let dateColIdx = -1;
      for (let c = 0; c < Math.min(cleanCols.length, 5); c++) {
        const d = parseBankDate(cleanCols[c]);
        if (d) {
          dateObj = d;
          dateColIdx = c;
          displayDateFallback = cleanCols[c];
          break;
        }
      }

      if (!dateObj) {
        skippedLines.push({ line: joinedLine, reason: "No date found" });
        return;
      }

      let amountColIdx = -1;
      let isParenNeg = false;
      for (let c = cleanCols.length - 1; c > dateColIdx; c--) {
        const raw = cleanCols[c].replace(/^[£$€]/, "").trim();
        isParenNeg = /^\(.*\)$/.test(raw);
        const numStr = raw.replace(/[()£$€,\s]/g, "");
        if (numStr !== "" && !isNaN(Number(numStr))) {
          amount = parseFloat(numStr);
          if (isParenNeg) amount = -Math.abs(amount);
          amountColIdx = c;
          break;
        }
      }

      if (amountColIdx === -1) {
        skippedLines.push({ line: joinedLine, reason: "No amount found" });
        return;
      }

      const rawTextCols = cleanCols.filter((_, cIdx) => cIdx !== dateColIdx && cIdx !== amountColIdx);
      const nonVatCols = [];
      rawTextCols.forEach(tc => {
        if (isVatToken_(tc)) {
          vatApplies = parseVatAppliesCell(tc);
          hasExplicitVat = true;
        } else {
          nonVatCols.push(tc);
        }
      });

      const filteredTextCols = nonVatCols.map(cleanDescriptiveCell_).filter(Boolean);
      const textCols = filteredTextCols.length > 0 ? filteredTextCols : nonVatCols;

      payee = textCols[0] || "Unreconciled item";
      particulars = textCols.length >= 2 ? textCols[1] : payee;
      reference = textCols.length >= 3 ? textCols[2] : "";

      isNegative = amount < 0 || isParenNeg;
      if (currentSection === "payments") isNegative = true;
      else if (currentSection === "receipts") isNegative = false;
    }

    const absAmt = Math.abs(amount);

    // Month boundary check
    const isInTargetMonth = Boolean(targetYear && targetMonth && dateObj.year === targetYear && dateObj.month === targetMonth);
    const rowMonthLabel = new Date(dateObj.year, dateObj.month - 1, 1).toLocaleDateString("en-GB", { month: "short", year: "numeric" });

    const formattedDate = formatBankDateDMmmYy(dateObj);
    const isUnreconSection = hasUnreconSection ? currentSection === "unreconciled" : true;

    items.push({
      id: `unrecon_${Date.now()}_${idx}`,
      date: formattedDate || dateObj.iso,
      displayDate: formattedDate || displayDateFallback,
      isoDate: dateObj.iso,
      payee,
      particulars: particulars || payee,
      reference,
      outAmount: isNegative ? absAmt : 0,
      inAmount: !isNegative ? absAmt : 0,
      amount: absAmt,
      isNegative,
      isInTargetMonth,
      rowMonthLabel,
      targetMonthLabel,
      section: currentSection || "unreconciled",
      sectionLabel: currentSection === "payments" ? "Outstanding Payments" : (currentSection === "receipts" ? "Outstanding Receipts" : "Plus Unreconciled Statement Lines"),
      isUnreconSection,
      selected: isInTargetMonth && isUnreconSection,
      isReconciled: false,
      source: "unreconciled_pasted",
      suggestedCategory: isNegative ? "Outgoings" : "Revenue",
      vatApplies,
      hasExplicitVat,
      plCategory: "",
      category: "",
      rawLine: joinedLine
    });
  });

  // Sort items: checked items for the month FIRST, then unchecked items, sorted by date within groups
  items.sort((a, b) => {
    if (a.selected !== b.selected) {
      return b.selected ? 1 : -1;
    }
    return (a.isoDate || a.date || "").localeCompare(b.isoDate || b.date || "");
  });

  return {
    success: true,
    items,
    validItems: items.filter(it => it.isInTargetMonth && it.isUnreconSection !== false),
    hasUnreconSection,
    unreconSectionCount: items.filter(i => i.isUnreconSection).length,
    otherSectionCount: items.filter(i => !i.isUnreconSection).length,
    totalLinesProcessed: inputRows.length,
    inMonthCount: items.filter(it => it.isInTargetMonth && (!hasUnreconSection || it.isUnreconSection)).length,
    otherMonthCount: items.filter(it => !it.isInTargetMonth && (!hasUnreconSection || it.isUnreconSection)).length,
    skippedSummaryCount: skippedLines.length,
    skippedLines,
    targetMonth: { year: targetYear, month: targetMonth, label: targetMonthLabel }
  };
}

/**
 * 4-tier categorization cascade:
 *   1. Accounting GL certainty (sales invoice receipt, transfer, QB tax payment/refund)
 *   2. Explicit priority rules (`pulse_bank_recon_rules`, single or split)
 *   3. Built-in UK HMRC reference disambiguator (PAYE AO ref / CT600 UTR / 9-digit VRN)
 *   4. Contextual phrase learning (payee+account+dir > payee+ref+dir > payee+dir)
 *      falling back to single-word token probabilities, keyword heuristics, and direction.
 */
export function autoCategorizeTransaction(tx, learningMap = new Map(), options = {}) {
  const combinedText = `${tx.payee || ""} ${tx.particulars || ""} ${tx.reference || ""}`.toLowerCase();
  const outAmount = parseFloat(tx.outAmount) || 0;
  const inAmount = parseFloat(tx.inAmount) || 0;
  const isOutflow = outAmount > 0 && inAmount === 0;
  const isInflow = inAmount > 0 && outAmount === 0;

  // Tier 1: Accounting GL certainty
  if (tx.sourceType === "qb_tax_payment" || tx.sourceType === "qb_tax_refund") {
    return { category: "VAT", confidence: 1.0, reason: "GL Mapped", provenance: "gl" };
  }

  if (
    tx.suggestedCategory &&
    (
      tx.suggestedCategory === "Revenue" ||
      tx.suggestedCategory === "Transfer" ||
      (tx.suggestedCategory === "Outgoings" && (
        tx.sourceType === "xero_supplier_refund" ||
        tx.sourceType === "qb_purchase_credit" ||
        tx.sourceType === "qb_credit_card_payment"
      ))
    )
  ) {
    if (!(isOutflow && tx.suggestedCategory === "Revenue")) {
      return { category: tx.suggestedCategory, confidence: 1.0, reason: "GL Mapped", provenance: "gl" };
    }
  }

  // Tier 2: Explicit priority multi-condition rules
  const isMap = learningMap instanceof Map;
  const learnExtra = isMap ? /** @type {any} */ (Object.getOwnPropertyDescriptor(learningMap, "__explicitRules")?.value) : null;
  const explicitRules =
    Array.isArray(options?.rules) && options.rules.length > 0
      ? options.rules
      : (Array.isArray(learnExtra) ? learnExtra : []);
  if (explicitRules.length > 0) {
    const ruleHit = evaluateBankReconRules(tx, explicitRules);
    if (ruleHit?.matched) {
      return {
        category: ruleHit.category,
        plCategory: ruleHit.plCategory || "",
        vatApplies: ruleHit.vatApplies || "",
        splits: ruleHit.splits || null,
        confidence: 1.0,
        reason: ruleHit.reason,
        provenance: ruleHit.provenance,
        ruleId: ruleHit.ruleId || null,
        ruleName: ruleHit.ruleName || "",
      };
    }
  }

  // Tier 3: Built-in HMRC UK tax reference disambiguator (before generic token/payee history)
  const hmrcHit = detectHmrcTaxReference(tx);
  if (hmrcHit && (!isInflow || (hmrcHit.taxKind === "hmrc_vat" && hmrcHit.isRefundLike))) {
    return {
      category: hmrcHit.category,
      confidence: hmrcHit.confidence,
      reason: hmrcHit.reason,
      provenance: hmrcHit.provenance,
    };
  }

  // Tier 4A: Contextual phrase learning (payee+account+dir > payee+ref+dir > payee+dir)
  if (isMap && Boolean(Object.getOwnPropertyDescriptor(learningMap, "__hasContextual")?.value)) {
    const ctxHit = lookupContextualLearningMatch(tx, learningMap);
    if (ctxHit) {
      return {
        category: ctxHit.category,
        plCategory: ctxHit.plCategory || "",
        vatApplies: ctxHit.vatApplies || "",
        confidence: ctxHit.confidence,
        reason: ctxHit.reason,
        provenance: ctxHit.provenance,
      };
    }
  }

  // Tier 4B: Learned Word Probability Match (strictly respecting cash direction)
  const tokens = tokenizeText(combinedText);
  let bestLearnedCat = null;
  let highestProb = 0;

  tokens.forEach(word => {
    if (learningMap.has(word)) {
      const match = learningMap.get(word);
      if (isOutflow && match.category === "Revenue") return;
      if (isInflow && !["Revenue", "Transfer", "Non-operating income", "Other"].includes(match.category)) return;
      if (match.probability > highestProb && match.probability >= 0.65) {
        highestProb = match.probability;
        bestLearnedCat = match.category;
      }
    }
  });

  if (bestLearnedCat && highestProb >= 0.65) {
    return {
      category: bestLearnedCat,
      confidence: highestProb,
      reason: `Learned (${Math.round(highestProb * 100)}%)`,
      provenance: "learned_token",
    };
  }

  // Tier 4C: Fallback hardcoded keyword rules (only for outflows/transfers)
  if (!isInflow) {
    if (/\b(sdds|hmrc paye|paye|hmrc Cumbernauld)\b/i.test(combinedText)) {
      return { category: "PAYE", confidence: 0.99, reason: "Rule: PAYE/SDDS", provenance: "keyword_rule" };
    }
    if (/\b(dividend|dividends)\b/i.test(combinedText)) {
      return { category: "Dividends", confidence: 0.99, reason: "Rule: Dividend", provenance: "keyword_rule" };
    }
    if (/\b(salary|salaries|payroll|wage|wages)\b/i.test(combinedText)) {
      return { category: "Salaries", confidence: 0.98, reason: "Rule: Salary", provenance: "keyword_rule" };
    }
    if (/\b(nest|nest pension|pension|peoples pension)\b/i.test(combinedText)) {
      return { category: "Pension", confidence: 0.98, reason: "Rule: Pension", provenance: "keyword_rule" };
    }
    if (/\b(vat|hmrc vat)\b/i.test(combinedText)) {
      return { category: "VAT", confidence: 0.98, reason: "Rule: VAT", provenance: "keyword_rule" };
    }
    if (/\b(corp tax|corporation tax|hmrc ct)\b/i.test(combinedText)) {
      return { category: "Corp tax", confidence: 0.98, reason: "Rule: Corp Tax", provenance: "keyword_rule" };
    }
  }

  // Direction fallback
  if (inAmount > 0) {
    return { category: "Revenue", confidence: 0.60, reason: "Direction: Inflow", provenance: "direction" };
  }
  if (outAmount > 0) {
    return { category: "Outgoings", confidence: 0.60, reason: "Direction: Outflow", provenance: "direction" };
  }

  return { category: "Outgoings", confidence: 0.50, reason: "Default", provenance: "direction" };
}

/**
 * Builds learning maps from historical monthly tabs in the Recon Sheet
 */
export async function buildLearningMapFromReconSheet(reconSheetId, sheetsClient = null) {
  const learningMap = new Map();
  if (!reconSheetId) return learningMap;

  const cleanReconId = unwrapSheetId(extractSheetIdFromUrl(reconSheetId) || reconSheetId);
  if (!cleanReconId || cleanReconId === "__INVALID_WS_TOKEN__") return learningMap;

  let ctx = null;
  try {
    const { resolveSupabaseSheetContext } = await import("./masterEngineService.js");
    ctx = await resolveSupabaseSheetContext({ spreadsheetId: cleanReconId });
    if (ctx && ctx.reconReadMode === "relational") {
      try {
        const { loadRelationalLearningMap } = await import("./relationalReconService.js");
        const relMap = await loadRelationalLearningMap(ctx, { source: "db" });
        if (relMap instanceof Map) return relMap;
      } catch (relErr) {
        console.warn(`[bankTransactionsService] Relational learning map warning (${ctx.clientName}):`, relErr?.message);
        if (ctx.gridStorageRetired || ctx.phase9CalcMode === "pure_relational" || ctx.reconMode === "relational") {
          return learningMap;
        }
      }
    }
  } catch (_) { }

  if (ctx && (ctx.gridStorageRetired || ctx.phase9CalcMode === "pure_relational")) {
    return learningMap;
  }

  try {
    const activeSheets = sheetsClient || await getSheetsClient();
    const meta = await withRetry(() => activeSheets.spreadsheets.get({
      spreadsheetId: cleanReconId,
      fields: "sheets.properties.title"
    }));

    const candidateTabs = sortReconMonthTabsNewestFirst_(
      (meta.data.sheets || [])
        .map(s => s.properties.title)
        .filter(t => isHistoricalReconMonthTab_(t))
    );

    if (candidateTabs.length === 0) return learningMap;

    const cr2Resp = await withRetry(() => activeSheets.spreadsheets.values.batchGet({
      spreadsheetId: cleanReconId,
      ranges: candidateTabs.map(t => `'${t}'!CR2`),
      valueRenderOption: "FORMATTED_VALUE"
    }));
    const validTabs = candidateTabs
      .filter((_, idx) => isCr2ReadyValue_(cr2Resp.data?.valueRanges?.[idx]?.values?.[0]?.[0]))
      .slice(0, 6); // Take the latest 6 completed (CR2 = TRUE) historical tabs

    if (validTabs.length === 0) return learningMap;

    const ranges = validTabs.map(t => `'${t}'!A3:Q150`);
    const batchResp = await withRetry(() => activeSheets.spreadsheets.values.batchGet({
      spreadsheetId: cleanReconId,
      ranges,
      valueRenderOption: "UNFORMATTED_VALUE"
    }));

    const wordCategoryCounts = new Map();
    const wordTotalCounts = new Map();

    (batchResp.data.valueRanges || []).forEach(vr => {
      const rows = vr.values || [];
      rows.forEach(r => {
        const cat = String(r[16] || "").trim(); // Col Q is index 16
        if (!cat || !VALID_RECON_CATEGORIES.includes(cat)) return;
        const outVal = parseFloat(r[8]) || 0;
        const inVal = parseFloat(r[9]) || 0;
        // Skip £0.00 / Voided rows and direction-mismatched historical rows
        if (outVal === 0 && inVal === 0) return;
        if (outVal > 0 && inVal === 0 && cat === "Revenue") return;
        if (inVal > 0 && outVal === 0 && !["Revenue", "Transfer", "Non-operating income", "Other"].includes(cat)) return;

        const text = `${r[1] || ""} ${r[3] || ""} ${r[4] || ""} ${r[5] || ""} ${r[6] || ""}`;
        const tokens = tokenizeText(text);

        tokens.forEach(word => {
          wordTotalCounts.set(word, (wordTotalCounts.get(word) || 0) + 1);
          if (!wordCategoryCounts.has(word)) wordCategoryCounts.set(word, new Map());
          const catMap = wordCategoryCounts.get(word);
          catMap.set(cat, (catMap.get(cat) || 0) + 1);
        });
      });
    });

    for (const [word, totalCount] of wordTotalCounts.entries()) {
      if (totalCount < 2) continue; // Minimum occurrence
      const catMap = wordCategoryCounts.get(word);
      let bestCat = null;
      let maxCatCount = 0;

      for (const [cat, count] of catMap.entries()) {
        if (count > maxCatCount) {
          maxCatCount = count;
          bestCat = cat;
        }
      }

      const probability = maxCatCount / totalCount;
      if (probability >= 0.70) {
        learningMap.set(word, { category: bestCat, probability });
      }
    }
  } catch (err) {
    console.warn("⚠️ Failed to build learning map from recon sheet:", err.message);
  }

  return learningMap;
}

/**
 * Re-categorizes a list of bank transactions using historical learning from past Recon Sheet tabs
 * and rule-based heuristics.
 */
export async function recategoriseTransactions({
  reconSheetId,
  transactions = []
}) {
  let learningMap = new Map();
  if (reconSheetId) {
    try {
      const cleanReconId = unwrapSheetId(extractSheetIdFromUrl(reconSheetId) || reconSheetId);
      if (cleanReconId && cleanReconId !== "__INVALID_WS_TOKEN__") {
        learningMap = await buildLearningMapFromReconSheet(cleanReconId, null);
      }
    } catch (e) {
      console.warn("⚠️ Could not build learning map for recategorisation:", e.message);
    }
  }

  const updated = transactions.map((tx, idx) => {
    // Clear suggestedCategory so autoCategorizeTransaction doesn't skip re-evaluation
    const txForEval = { ...tx, suggestedCategory: "" };
    const prediction = autoCategorizeTransaction(txForEval, learningMap);
    return {
      ...tx,
      id: tx.id || `recat_${Date.now()}_${idx}`,
      category: prediction.category,
      suggestedCategory: prediction.category,
      confidence: prediction.confidence,
      reason: prediction.reason,
      ...(prediction.provenance ? { provenance: prediction.provenance } : {}),
      ...(prediction.plCategory ? { plCategory: prediction.plCategory } : {}),
      ...(prediction.vatApplies ? { vatApplies: prediction.vatApplies } : {}),
      ...(prediction.ruleId ? { ruleId: prediction.ruleId, ruleName: prediction.ruleName } : {}),
      ...(Array.isArray(prediction.splits) ? { splits: prediction.splits } : {}),
    };
  });

  return {
    success: true,
    total: updated.length,
    transactions: updated
  };
}

/**
 * Enriches parsed unreconciled items with intelligent predictions for:
 * 1. Primary cashflow category (Outgoings, Salaries, PAYE, Pension, Contractors, Direct costs, VAT, Corp tax, Transfer, Revenue, Other)
 * 2. Secondary P&L category (when Primary is "Outgoings") & VAT status ("Yes" / "No"),
 *    learned from the last 6 months of Recon Sheet tabs (A3:Q150 & CD4:CN60),
 *    current month's reconciled transactions, and Client Sheet Outgoings Row 300 JSON breakdown.
 */
export async function enrichUnreconciledItemPredictions({
  items = [],
  reconSheetId = "",
  clientSheetId = "",
  plAccountOptions = [],
  existingTransactions = [],
  knownContractors = [],
  knownCustomers = [],
  isNonCash = false
}) {
  if (!Array.isArray(items) || items.length === 0) return items;

  const normalizeKey = (s) => String(s || "")
    .toLowerCase()
    .replace(/\b(ltd|limited|inc|plc|llp|uk|co|company|corp|corporation|the)\b/g, " ")
    .replace(/[^a-z0-9]/g, "")
    .trim();

  const normalizePlCat = (s) => String(s || "")
    .replace(/^\d+\s*[-–:]\s*/, "")
    .toLowerCase()
    .trim();

  // Build map of valid P&L options for canonical resolution
  const validPlMap = new Map();
  validPlMap.set("not an expense", "Not an expense");
  (plAccountOptions || []).forEach(opt => {
    const clean = String(opt || "").trim();
    if (!clean || clean.toLowerCase().includes("p&l account") || clean.toLowerCase() === "outgoings") return;
    validPlMap.set(clean.toLowerCase(), clean);
    validPlMap.set(normalizePlCat(clean), clean);
  });

  const resolveCanonicalPlCategory = (rawCat) => {
    if (!rawCat) return "";
    const trimmed = String(rawCat).trim();
    if (!trimmed || trimmed.toLowerCase() === "outgoings" || trimmed.toLowerCase().includes("p&l account")) return "";
    const lower = trimmed.toLowerCase();
    if (validPlMap.has(lower)) return validPlMap.get(lower);
    const norm = normalizePlCat(trimmed);
    if (validPlMap.has(norm)) return validPlMap.get(norm);
    // If plAccountOptions wasn't provided yet, still allow valid non-generic strings
    if (!plAccountOptions || plAccountOptions.length === 0) return trimmed;
    return "";
  };

  // Primary category maps: exact payee -> Map<cat, count>, word -> Map<cat, count>
  const payeePrimaryCounts = new Map();
  const wordPrimaryCounts = new Map();
  const wordPrimaryTotals = new Map();

  // Secondary P&L category maps: exact supplier -> Map<plCat, { count, vatYes, vatNo }>
  const supplierPlCounts = new Map();
  const wordPlCounts = new Map();
  const wordPlTotals = new Map();

  const recordPrimaryObservation = (payeeStr, descStr, refStr, cat, weight = 1) => {
    const cleanCat = String(cat || "").trim();
    if (!cleanCat || !VALID_RECON_CATEGORIES.includes(cleanCat)) return;
    const pKey = normalizeKey(payeeStr || descStr);
    if (pKey && pKey.length >= 3) {
      if (!payeePrimaryCounts.has(pKey)) payeePrimaryCounts.set(pKey, new Map());
      const m = payeePrimaryCounts.get(pKey);
      m.set(cleanCat, (m.get(cleanCat) || 0) + weight);
    }
    const tokens = tokenizeText(`${payeeStr || ""} ${descStr || ""} ${refStr || ""}`);
    tokens.forEach(w => {
      wordPrimaryTotals.set(w, (wordPrimaryTotals.get(w) || 0) + weight);
      if (!wordPrimaryCounts.has(w)) wordPrimaryCounts.set(w, new Map());
      const cm = wordPrimaryCounts.get(w);
      cm.set(cleanCat, (cm.get(cleanCat) || 0) + weight);
    });
  };

  const recordPlObservation = (supplierStr, descStr, rawPlCat, vatBool, weight = 1) => {
    const canonicalPl = resolveCanonicalPlCategory(rawPlCat);
    if (!canonicalPl) return;
    const sKey = normalizeKey(supplierStr || descStr);
    if (sKey && sKey.length >= 3) {
      if (!supplierPlCounts.has(sKey)) supplierPlCounts.set(sKey, new Map());
      const m = supplierPlCounts.get(sKey);
      const cur = m.get(canonicalPl) || { count: 0, vatYes: 0, vatNo: 0 };
      cur.count += weight;
      if (vatBool === true) cur.vatYes += weight;
      else if (vatBool === false) cur.vatNo += weight;
      m.set(canonicalPl, cur);
    }
    const tokens = tokenizeText(`${supplierStr || ""} ${descStr || ""}`);
    tokens.forEach(w => {
      wordPlTotals.set(w, (wordPlTotals.get(w) || 0) + weight);
      if (!wordPlCounts.has(w)) wordPlCounts.set(w, new Map());
      const cm = wordPlCounts.get(w);
      const cur = cm.get(canonicalPl) || { count: 0, vatYes: 0, vatNo: 0 };
      cur.count += weight;
      if (vatBool === true) cur.vatYes += weight;
      else if (vatBool === false) cur.vatNo += weight;
      cm.set(canonicalPl, cur);
    });
  };

  // 1. Seed from current month's existing reconciled transactions & known contractors/customers
  (existingTransactions || []).forEach(tx => {
    const cat = tx.category || tx.suggestedCategory;
    if (cat) {
      recordPrimaryObservation(tx.payee, tx.particulars, tx.reference, cat, 2);
    }
    if (tx.plCategory) {
      recordPlObservation(tx.payee, tx.particulars, tx.plCategory, tx.vatApplies === "Yes", 2);
    }
  });

  (knownContractors || []).forEach(c => {
    const name = typeof c === "string" ? c : (c?.vendor || c?.client || c?.job || c?.description || "");
    if (name) recordPrimaryObservation(name, "", "", "Contractors", 3);
  });

  (knownCustomers || []).forEach(c => {
    const name = typeof c === "string" ? c : (c?.client || "");
    if (name) recordPrimaryObservation(name, "", "", "Revenue", 3);
  });

  const cleanReconId = reconSheetId ? unwrapSheetId(extractSheetIdFromUrl(reconSheetId) || reconSheetId) : "";
  const cleanClientId = clientSheetId ? unwrapSheetId(extractSheetIdFromUrl(clientSheetId) || clientSheetId) : "";
  let sbCtx = null;
  if ((cleanReconId || cleanClientId) && isSupabaseConfigured()) {
    try {
      const { resolveSupabaseSheetContext } = await import("./masterEngineService.js");
      sbCtx = await resolveSupabaseSheetContext({
        spreadsheetId: (cleanReconId && cleanReconId !== "__INVALID_WS_TOKEN__" ? cleanReconId : cleanClientId) || undefined,
      });
    } catch (_) { }
  }

  const useRelRecon = Boolean(
    sbCtx?.clientId &&
    ((sbCtx.reconMode === "relational" && sbCtx.reconReadMode === "relational") ||
      sbCtx.gridStorageRetired ||
      sbCtx.phase9CalcMode === "pure_relational")
  );
  const useRelInputs = Boolean(
    sbCtx?.clientId &&
    ((sbCtx.inputsMode === "relational" && sbCtx.inputsReadMode === "relational") ||
      sbCtx.gridStorageRetired ||
      sbCtx.phase9CalcMode === "pure_relational")
  );

  let sheets = null;
  const needsSheetsRecon = Boolean(cleanReconId && cleanReconId !== "__INVALID_WS_TOKEN__" && !cleanReconId.startsWith("sb-") && !useRelRecon);
  const needsSheetsClient = Boolean(cleanClientId && cleanClientId !== "__INVALID_WS_TOKEN__" && !cleanClientId.startsWith("sb-") && !useRelInputs);
  if (needsSheetsRecon || needsSheetsClient) {
    try {
      sheets = await getSheetsClient();
    } catch (e) {
      console.warn("⚠️ Could not init sheets client for unreconciled predictions:", e.message);
    }
  }

  // 2. Fetch last 6-12 monthly tabs from Recon + Client Outgoings Row 300 + Phase 6 rules/contextual learning
  const tasks = [];
  let relationalLearningMap = null;

  if (cleanReconId && cleanReconId !== "__INVALID_WS_TOKEN__") {
    if (useRelRecon) {
      tasks.push((async () => {
        try {
          const {
            preloadClientRelationalReconBundle,
            reconstructRelationalReconTabFromBundle,
            getAvailableReconTabsFromBundle,
            isHistoricalReconMonthTab,
            isReconPeriodComplete,
            sliceReconTabValues,
            loadRelationalLearningMap,
          } = await import("./relationalReconService.js");
          const [reconBundle, loadedLearnMap] = await Promise.all([
            preloadClientRelationalReconBundle(sbCtx, { source: "db" }),
            loadRelationalLearningMap(sbCtx, { source: "db" }).catch(() => null),
          ]);
          if (loadedLearnMap instanceof Map) relationalLearningMap = loadedLearnMap;
          if (!reconBundle) return;
          const candidateTabs = sortReconMonthTabsNewestFirst_(
            getAvailableReconTabsFromBundle(reconBundle).filter(t => isHistoricalReconMonthTab(t))
          );
          const validTabs = candidateTabs
            .filter(t => isReconPeriodComplete(reconBundle.periodByMonth?.get(t)))
            .slice(0, 12);
          for (const t of validTabs) {
            const monthItems = [...(reconBundle.itemsByMonth?.get(t) || [])].sort(
              (a, b) => (Number(a?.row_index) || 0) - (Number(b?.row_index) || 0)
            );
            for (const it of monthItems) {
              const r = Array.isArray(it?.raw_row) ? it.raw_row : [];
              if (it?.item_type === "reconciled") {
                const cat = String(it.category || (r.length > 16 ? r[16] : "") || "").trim();
                if (!cat || isSplitReconCategory(cat) || !VALID_RECON_CATEGORIES.includes(cat)) continue;
                const outVal = it.out_amount !== undefined && it.out_amount !== null && Number(it.out_amount) !== 0
                  ? Number(it.out_amount)
                  : parseFloat(r[8]) || 0;
                const inVal = it.in_amount !== undefined && it.in_amount !== null && Number(it.in_amount) !== 0
                  ? Number(it.in_amount)
                  : parseFloat(r[9]) || 0;
                if (outVal === 0 && inVal === 0) continue;
                if (outVal > 0 && inVal === 0 && cat === "Revenue") continue;
                if (inVal > 0 && outVal === 0 && !["Revenue", "Transfer", "Non-operating income", "Other"].includes(cat)) continue;
                const payee = String(it.payee || r[3] || "");
                const particulars = String(it.particulars || r[4] || "");
                const ref = `${r[5] || ""} ${it.reference || r[6] || ""}`.trim();
                recordPrimaryObservation(payee, particulars, ref, cat, 1);
              } else if (it?.item_type === "unreconciled") {
                const payee = String(it.payee || r[3] || "").trim();
                const particulars = String(it.particulars || r[4] || "").trim();
                const plCat = String(it.category || r[9] || "").trim();
                const vatStr = String(it.vat_applies || r[10] || "").trim().toLowerCase();
                if (plCat) {
                  const vatBool = vatStr === "yes" ? true : (vatStr === "no" ? false : null);
                  recordPlObservation(payee, particulars, plCat, vatBool, 2);
                }
              }
            }
          }
        } catch (err) {
          console.warn("⚠️ Relational recon history lookup warning:", err.message);
        }
      })());
    } else if (sheets) {
      tasks.push((async () => {
        try {
          const meta = await withRetry(() => sheets.spreadsheets.get({
            spreadsheetId: cleanReconId,
            fields: "sheets.properties.title"
          }));
          const candidateTabs = sortReconMonthTabsNewestFirst_(
            (meta.data.sheets || [])
              .map(s => s.properties.title)
              .filter(t => isHistoricalReconMonthTab_(t))
          );

          if (candidateTabs.length === 0) return;

          const cr2Resp = await withRetry(() => sheets.spreadsheets.values.batchGet({
            spreadsheetId: cleanReconId,
            ranges: candidateTabs.map(t => `'${t}'!CR2`),
            valueRenderOption: "FORMATTED_VALUE"
          }));
          const validTabs = candidateTabs
            .filter((_, idx) => isCr2ReadyValue_(cr2Resp.data?.valueRanges?.[idx]?.values?.[0]?.[0]))
            .slice(0, 6);

          if (validTabs.length === 0) return;

          const ranges = [
            ...validTabs.map(t => `'${t}'!A3:Q150`),
            ...validTabs.map(t => `'${t}'!CD4:CN60`)
          ];
          const batchResp = await withRetry(() => sheets.spreadsheets.values.batchGet({
            spreadsheetId: cleanReconId,
            ranges,
            valueRenderOption: "UNFORMATTED_VALUE"
          }));
          const vRanges = batchResp.data.valueRanges || [];
          const tabCount = validTabs.length;

          // Process A3:Q150
          for (let i = 0; i < tabCount; i++) {
            const rows = vRanges[i]?.values || [];
            rows.forEach(r => {
              const cat = String(r[16] || "").trim();
              if (!cat || !VALID_RECON_CATEGORIES.includes(cat)) return;
              const outVal = parseFloat(r[8]) || 0;
              const inVal = parseFloat(r[9]) || 0;
              if (outVal === 0 && inVal === 0) return;
              if (outVal > 0 && inVal === 0 && cat === "Revenue") return;
              if (inVal > 0 && outVal === 0 && !["Revenue", "Transfer", "Non-operating income", "Other"].includes(cat)) return;
              recordPrimaryObservation(r[3], r[4], `${r[5] || ""} ${r[6] || ""}`.trim(), cat, 1);
            });
          }

          // Process CD4:CN60 (historical unreconciled items -> Col CM is r[9], Col CN is r[10])
          for (let i = 0; i < tabCount; i++) {
            const rows = vRanges[tabCount + i]?.values || [];
            rows.forEach(r => {
              const payee = String(r[3] || "").trim();
              const particulars = String(r[4] || "").trim();
              const plCat = String(r[9] || "").trim();
              const vatStr = String(r[10] || "").trim().toLowerCase();
              if (plCat) {
                const vatBool = vatStr === "yes" ? true : (vatStr === "no" ? false : null);
                recordPlObservation(payee, particulars, plCat, vatBool, 2);
              }
            });
          }
        } catch (err) {
          console.warn("⚠️ Recon sheet history lookup warning:", err.message);
        }
      })());
    }
  }

  if (cleanClientId && cleanClientId !== "__INVALID_WS_TOKEN__") {
    if (useRelInputs) {
      tasks.push((async () => {
        try {
          const sb = getSupabaseAdmin();
          let loadedTxns = [];
          if (sb && sbCtx?.clientId) {
            for (let from = 0; ; from += 1000) {
              const { data, error } = await sb
                .from("pulse_outgoing_period_transactions")
                .select("period_ym, supplier_desc, reference, category, vat_amount")
                .eq("client_id", sbCtx.clientId)
                .order("period_ym", { ascending: true })
                .order("id", { ascending: true })
                .range(from, from + 999);
              if (error) break;
              if (!Array.isArray(data) || data.length === 0) break;
              loadedTxns.push(...data);
              if (data.length < 1000) break;
            }
          }
          if (loadedTxns.length > 0) {
            const recentYms = new Set([...new Set(loadedTxns.map((x) => String(x?.period_ym || "")))].filter(Boolean).sort().slice(-8));
            for (const entry of loadedTxns) {
              if (!recentYms.has(String(entry?.period_ym || ""))) continue;
              const supplier = String(entry?.supplier_desc || "").trim();
              const catName = String(entry?.category || "").trim();
              if (!supplier || !catName || supplier.toLowerCase().includes("journal / adjustment")) continue;
              const vatAmt = parseFloat(entry?.vat_amount) || 0;
              recordPlObservation(supplier, entry?.reference || "", catName, Math.abs(vatAmt) > 0.005, 1.5);
            }
          } else {
            const { preloadClientRelationalInputsBundle } = await import("./relationalInputsService.js");
            const inputsBundle = await preloadClientRelationalInputsBundle(sbCtx, { includeOutgoings: true });
            const r300Obj =
              inputsBundle?.nbRecord?.outgoings_rollups?.rows?.["299"] ||
              inputsBundle?.rollups?._outgoingsRollups?.rows?.["299"] ||
              {};
            const populatedCells = Object.keys(r300Obj)
              .map((k) => ({ c: Number(k), v: r300Obj[k] }))
              .filter((x) => Number.isInteger(x.c) && x.c >= 6 && x.c <= 51 && typeof x.v === "string" && x.v.trim().startsWith("["))
              .sort((a, b) => a.c - b.c)
              .slice(-8)
              .map((x) => x.v);
            populatedCells.forEach(cellStr => {
              try {
                const txList = JSON.parse(cellStr);
                if (!Array.isArray(txList)) return;
                txList.forEach(entry => {
                  const supplier = String(entry?.s || "").trim();
                  const catName = String(entry?.c || "").trim();
                  if (!supplier || !catName || supplier.toLowerCase().includes("journal / adjustment")) return;
                  const vatAmt = parseFloat(entry?.v) || 0;
                  recordPlObservation(supplier, entry?.r || "", catName, Math.abs(vatAmt) > 0.005, 1.5);
                });
              } catch (_) { }
            });
          }
        } catch (err) {
          console.warn("⚠️ Relational Outgoings period transactions lookup warning:", err.message);
        }
      })());
    } else if (sheets) {
      tasks.push((async () => {
        try {
          const outResp = await withRetry(() => sheets.spreadsheets.values.get({
            spreadsheetId: cleanClientSheetIdSafe(cleanClientId),
            range: "Outgoings!G300:AZ300",
            valueRenderOption: "UNFORMATTED_VALUE"
          }));
          const row300 = outResp.data.values?.[0] || [];
          // Parse the most recent 8 populated month columns
          const populatedCells = row300.filter(cell => typeof cell === "string" && cell.trim().startsWith("[")).slice(-8);
          populatedCells.forEach(cellStr => {
            try {
              const txList = JSON.parse(cellStr);
              if (!Array.isArray(txList)) return;
              txList.forEach(entry => {
                const supplier = String(entry?.s || "").trim();
                const catName = String(entry?.c || "").trim();
                if (!supplier || !catName || supplier.toLowerCase().includes("journal / adjustment")) return;
                const vatAmt = parseFloat(entry?.v) || 0;
                const hasVat = Math.abs(vatAmt) > 0.005;
                recordPlObservation(supplier, entry?.r || "", catName, hasVat, 1.5);
              });
            } catch (_) { }
          });
        } catch (err) {
          console.warn("⚠️ Outgoings Row 300 lookup warning:", err.message);
        }
      })());
    }
  }

  if (tasks.length > 0) {
    await Promise.all(tasks);
  }

  function cleanClientSheetIdSafe(id) {
    return id;
  }

  // Build word learningMap compatible with autoCategorizeTransaction (preserving Phase 6 rules & contextual map)
  const learningMap = relationalLearningMap ? /** @type {Map<string, any>} */ (relationalLearningMap) : new Map();
  for (const [word, totalCount] of wordPrimaryTotals.entries()) {
    if (learningMap.has(word)) continue;
    if (totalCount < 2) continue;
    const catMap = wordPrimaryCounts.get(word);
    let bestCat = null;
    let maxCatCount = 0;
    for (const [cat, count] of catMap.entries()) {
      if (count > maxCatCount) {
        maxCatCount = count;
        bestCat = cat;
      }
    }
    const probability = maxCatCount / totalCount;
    if (probability >= 0.65) {
      learningMap.set(word, { category: bestCat, probability });
    }
  }

  // Helper to predict Primary Category for an item
  const predictPrimary = (it) => {
    const isOutflow = (parseFloat(it.outAmount) || 0) > 0 || Boolean(it.isNegative);
    const isInflow = (parseFloat(it.inAmount) || 0) > 0 && !isOutflow;

    // 1. Check GL certainty, explicit rules, HMRC ref disambiguator, contextual learning & tokens
    const evalTx = {
      accountName: it.accountName || "",
      date: it.date || "",
      payee: it.payee,
      particulars: it.particulars,
      reference: it.reference,
      outAmount: it.outAmount,
      inAmount: it.inAmount,
      suggestedCategory: ""
    };
    const ruleOrWordPred = autoCategorizeTransaction(evalTx, learningMap);
    if (
      ruleOrWordPred.provenance === "rule" ||
      ruleOrWordPred.provenance === "rule_split" ||
      ruleOrWordPred.provenance === "hmrc_ref" ||
      (ruleOrWordPred.reason && ruleOrWordPred.reason.startsWith("Rule:"))
    ) {
      return {
        category: ruleOrWordPred.category,
        plCategory: ruleOrWordPred.plCategory || "",
        vatApplies: ruleOrWordPred.vatApplies || "",
        splits: ruleOrWordPred.splits || null,
        confidence: ruleOrWordPred.confidence,
        reason: ruleOrWordPred.reason,
        provenance: ruleOrWordPred.provenance || "",
        isSuggested: true,
      };
    }
    if (
      ruleOrWordPred.provenance === "learned_payee_account" ||
      ruleOrWordPred.provenance === "learned_payee_ref" ||
      ruleOrWordPred.provenance === "learned_payee"
    ) {
      return {
        category: ruleOrWordPred.category,
        plCategory: ruleOrWordPred.plCategory || "",
        vatApplies: ruleOrWordPred.vatApplies || "",
        confidence: ruleOrWordPred.confidence,
        reason: ruleOrWordPred.reason,
        provenance: ruleOrWordPred.provenance,
        isSuggested: true,
      };
    }

    // 2. Check exact or substring Payee match in payeePrimaryCounts
    const pKey = normalizeKey(it.payee || it.particulars);
    if (pKey && pKey.length >= 3) {
      let matchedMap = payeePrimaryCounts.get(pKey);
      if (!matchedMap) {
        for (const [knownKey, m] of payeePrimaryCounts.entries()) {
          if (knownKey.length >= 4 && (pKey.includes(knownKey) || knownKey.includes(pKey))) {
            matchedMap = m;
            break;
          }
        }
      }
      if (matchedMap) {
        let bestCat = null;
        let bestScore = 0;
        let totalScore = 0;
        for (const [cat, score] of matchedMap.entries()) {
          // Ensure direction compatibility (don't categorize an outflow as Revenue, or inflow as Salaries)
          if (isInflow && !["Revenue", "Transfer", "Non-operating income", "Other"].includes(cat)) continue;
          if (isOutflow && cat === "Revenue") continue;
          totalScore += score;
          if (score > bestScore) {
            bestScore = score;
            bestCat = cat;
          }
        }
        if (bestCat && totalScore > 0 && (bestScore / totalScore) >= 0.60) {
          return {
            category: bestCat,
            confidence: Math.min(0.95, bestScore / totalScore),
            reason: "Payee history",
            isSuggested: true
          };
        }
      }
    }

    // 3. Token-level learned match
    if (ruleOrWordPred.confidence >= 0.70) {
      const cat = ruleOrWordPred.category;
      if (
        (!isInflow || ["Revenue", "Transfer", "Non-operating income", "Other"].includes(cat)) &&
        !(isOutflow && cat === "Revenue")
      ) {
        return {
          category: cat,
          confidence: ruleOrWordPred.confidence,
          reason: ruleOrWordPred.reason,
          isSuggested: true
        };
      }
    }

    // 4. Default direction fallback
    return {
      category: isOutflow ? "Outgoings" : "Revenue",
      confidence: 0.55,
      reason: isOutflow ? "Direction: Outflow" : "Direction: Inflow",
      isSuggested: false
    };
  };

  // Helper to predict Secondary P&L Category & VAT for "Outgoings" items
  const predictPlAndVat = (it) => {
    const sKey = normalizeKey(it.payee || it.particulars);
    let bestPl = "";
    let bestStats = null;
    let bestConfidence = 0;

    // 1. Exact or substring supplier match
    if (sKey && sKey.length >= 3) {
      let matchedMap = supplierPlCounts.get(sKey);
      if (!matchedMap) {
        for (const [knownKey, m] of supplierPlCounts.entries()) {
          if (knownKey.length >= 4 && (sKey.includes(knownKey) || knownKey.includes(sKey))) {
            matchedMap = m;
            break;
          }
        }
      }
      if (matchedMap) {
        let total = 0;
        let topCount = 0;
        for (const [plCat, stats] of matchedMap.entries()) {
          total += stats.count;
          if (stats.count > topCount) {
            topCount = stats.count;
            bestPl = plCat;
            bestStats = stats;
          }
        }
        if (bestPl && total > 0) {
          bestConfidence = topCount / total;
        }
      }
    }

    // 2. Fallback to token-level P&L category match
    if (!bestPl || bestConfidence < 0.60) {
      const tokens = tokenizeText(`${it.payee || ""} ${it.particulars || ""}`);
      let bestWordPl = "";
      let bestWordProb = 0;
      let bestWordStats = null;

      tokens.forEach(w => {
        const total = wordPlTotals.get(w) || 0;
        if (total < 1.5) return;
        const cm = wordPlCounts.get(w);
        if (!cm) return;
        for (const [plCat, stats] of cm.entries()) {
          const prob = stats.count / total;
          if (prob >= 0.70 && prob > bestWordProb) {
            bestWordProb = prob;
            bestWordPl = plCat;
            bestWordStats = stats;
          }
        }
      });

      if (bestWordPl && bestWordProb >= 0.70) {
        bestPl = bestWordPl;
        bestStats = bestWordStats;
        bestConfidence = bestWordProb;
      }
    }

    if (!bestPl || bestConfidence < 0.60) {
      return { plCategory: "", vatApplies: null, isPlSuggested: false };
    }

    let learnedVat = null;
    if (bestPl === "Not an expense") {
      learnedVat = "No";
    } else if (bestStats) {
      if (bestStats.vatYes > bestStats.vatNo) learnedVat = "Yes";
      else if (bestStats.vatNo > bestStats.vatYes) learnedVat = "No";
    }

    return {
      plCategory: bestPl,
      vatApplies: learnedVat,
      isPlSuggested: true,
      plConfidence: bestConfidence
    };
  };

  return items.map(it => {
    let plCategory = it.plCategory || "";
    let vatApplies = it.vatApplies || "No";
    let isPlSuggested = false;

    if (isNonCash) {
      const plPred = predictPlAndVat(it);
      if (plPred.plCategory) {
        plCategory = plPred.plCategory;
        isPlSuggested = true;
        if (!it.hasExplicitVat && plPred.vatApplies) {
          vatApplies = plPred.vatApplies;
        }
      }
      return {
        ...it,
        isNonCash: true,
        category: "",
        suggestedCategory: "",
        cashflowCategory: "",
        isCategorySuggested: false,
        categoryReason: "",
        plCategory,
        suggestedPlCategory: plCategory,
        isPlSuggested,
        vatApplies
      };
    }

    const primary = predictPrimary(it);
    const assignedCat = primary.category;

    if (primary.plCategory && !plCategory) {
      plCategory = resolveCanonicalPlCategory(primary.plCategory) || primary.plCategory;
      isPlSuggested = true;
    }
    if (!it.hasExplicitVat && primary.vatApplies) {
      vatApplies = primary.vatApplies;
    }

    if (assignedCat === "Outgoings" && !plCategory) {
      const plPred = predictPlAndVat(it);
      if (plPred.plCategory) {
        plCategory = plPred.plCategory;
        isPlSuggested = true;
        if (!it.hasExplicitVat && plPred.vatApplies) {
          vatApplies = plPred.vatApplies;
        }
      }
    }

    return {
      ...it,
      category: assignedCat,
      suggestedCategory: assignedCat,
      ...(primary.provenance ? { provenance: primary.provenance } : {}),
      ...(Array.isArray(primary.splits) ? { splits: primary.splits } : {}),
      isCategorySuggested: Boolean(primary.isSuggested),
      categoryReason: primary.reason || "",
      plCategory,
      suggestedPlCategory: plCategory,
      isPlSuggested,
      vatApplies
    };
  });
}

// Merge helpers imported and re-exported at top of file


/**
 * Automatically reconciles client bank transactions against the Recon Sheet:
 * 1. Resolves Master Sheet and Recon Sheet IDs.
 * 2. Identifies target month tabs (e.g. "2609").
 * 3. Fetches reconciled bank transactions from QuickBooks or Xero.
 * 4. Reads existing transactions (A3:Q) and unreconciled items (CD4:CN) for each target month.
 * 5. Executes performTransactionsUpdate to gradually clear reconciled items from CD4:CN.
 * 6. Saves updated bank transactions and updated unreconciled items back to the Recon Sheet.
 */
export async function autoReconcileClientBankTransactions({
  clientName,
  masterSheetId,
  reconSheetId,
  monthKey = undefined, // optional: "YYYY-MM" or array of monthKeys
  automationCommanderSheetId = undefined,
  skipSheetWrite = false,
  requireMonthReady = true,
  sheets: sheetsOverride = null,
  fetchApiTransactionsFn = null,
}) {
  if (!clientName && !masterSheetId) {
    throw new Error("Missing clientName or masterSheetId");
  }

  let sheets = sheetsOverride || null;
  const ensureSheets = async () => {
    if (!sheets) sheets = await getSheetsClient();
    return sheets;
  };
  let cleanMasterId = masterSheetId ? unwrapSheetId(extractSheetIdFromUrl(masterSheetId) || masterSheetId) : null;
  let cleanReconId = reconSheetId ? unwrapSheetId(extractSheetIdFromUrl(reconSheetId) || reconSheetId) : null;
  if (cleanMasterId === "__INVALID_WS_TOKEN__" || cleanReconId === "__INVALID_WS_TOKEN__") {
    throw new Error("Invalid workspace token");
  }
  let resolvedClient = clientName ? String(clientName).trim() : "";

  let sbCtx = null;
  if (isSupabaseConfigured()) {
    try {
      const { resolveSupabaseSheetContext } = await import("./masterEngineService.js");
      sbCtx = await resolveSupabaseSheetContext({
        spreadsheetId: cleanMasterId || cleanReconId || undefined,
        clientName: resolvedClient || undefined,
      });
      if (sbCtx) {
        if (!resolvedClient && sbCtx.clientName) resolvedClient = String(sbCtx.clientName).trim();
        if (!cleanMasterId && sbCtx.masterSheetId) cleanMasterId = sbCtx.masterSheetId;
        if (!cleanReconId && sbCtx.reconSheetId) cleanReconId = sbCtx.reconSheetId;
      }
    } catch (_) { }
  }

  // 1. Resolve missing clientName from Master Sheet KeyInfo!B1
  if (!resolvedClient && cleanMasterId && !cleanMasterId.startsWith("sb-")) {
    try {
      const activeSheets = await ensureSheets();
      const b1Resp = await withRetry(() => activeSheets.spreadsheets.values.get({
        spreadsheetId: cleanMasterId,
        range: "KeyInfo!B1"
      }));
      const b1Val = b1Resp.data.values?.[0]?.[0];
      if (b1Val) resolvedClient = String(b1Val).trim();
    } catch (e) {
      console.warn("⚠️ Could not read KeyInfo!B1 from master sheet:", e.message);
    }
  }

  // 2. Resolve missing clientName, masterSheetId, or reconSheetId from Supabase (or legacy AutoUpdates)
  if ((!resolvedClient || !cleanMasterId || !cleanReconId) && (resolvedClient || cleanMasterId)) {
    let resolvedFromSupa = false;
    if (isSupabaseConfigured() && await isSupabaseControlPlaneActive()) {
      try {
        const sb = getSupabaseAdmin();
        const { data: sbClients, error: sbErr } = await sb
          .from("clients")
          .select("client_name, normalized_key, master_sheet_id, recon_sheet_id");
        if (!sbErr && Array.isArray(sbClients)) {
          const match = sbClients.find(c => {
            const cName = String(c.client_name || "").trim().toLowerCase();
            const nKey = String(c.normalized_key || cName.replace(/[^a-z0-9_-]/g, "_")).trim();
            const mId =
              extractSheetIdFromUrl(c.master_sheet_id) ||
              String(c.master_sheet_id || "").trim() ||
              (nKey ? `sb-master-${nKey}` : "");
            if (cleanMasterId && mId === cleanMasterId) return true;
            if (resolvedClient && cName === resolvedClient.toLowerCase().trim()) return true;
            return false;
          });
          if (match) {
            const nKey = String(match.normalized_key || String(match.client_name || "").trim().toLowerCase().replace(/[^a-z0-9_-]/g, "_")).trim();
            if (!resolvedClient) resolvedClient = String(match.client_name || "").trim();
            if (!cleanMasterId) {
              cleanMasterId =
                extractSheetIdFromUrl(match.master_sheet_id) ||
                String(match.master_sheet_id || "").trim() ||
                (nKey ? `sb-master-${nKey}` : "");
            }
            if (!cleanReconId) {
              cleanReconId =
                extractSheetIdFromUrl(match.recon_sheet_id) ||
                String(match.recon_sheet_id || "").trim() ||
                (nKey ? `sb-recon-${nKey}` : "");
            }
            resolvedFromSupa = Boolean(resolvedClient && cleanMasterId);
          }
        }
      } catch (e) {
        console.warn("⚠️ Could not lookup client in Supabase:", e.message);
      }
    }

    if (!resolvedFromSupa) {
      try {
        const activeSheets = await ensureSheets();
        const acId = automationCommanderSheetId || process.env.AUTOMATION_COMMANDER_SHEET_ID || "12B2zv_2GVqFvjCECIPTF-CMzSwTAD3dZU-R5INy0X9M";
        const resp = await withRetry(() => activeSheets.spreadsheets.values.get({
          spreadsheetId: acId,
          range: "AutoUpdates!A2:M500"
        }));
        const rows = resp.data.values || [];
        const match = rows.find(r => {
          const cName = String(r[0] || "").trim().toLowerCase();
          const mUrl = String(r[12] || "").trim();
          const mId = extractSheetIdFromUrl(mUrl) || mUrl;
          if (cleanMasterId && mId === cleanMasterId) return true;
          if (resolvedClient && cName === resolvedClient.toLowerCase().trim()) return true;
          return false;
        });
        if (match) {
          if (!resolvedClient) resolvedClient = String(match[0] || "").trim();
          if (!cleanMasterId) cleanMasterId = extractSheetIdFromUrl(match[12]) || String(match[12] || "").trim();
          if (!cleanReconId && match[9]) cleanReconId = extractSheetIdFromUrl(match[9]) || String(match[9] || "").trim();
        }
      } catch (e) {
        console.warn("⚠️ Could not lookup client in AutoUpdates:", e.message);
      }
    }
  }

  // Fallback: Read Recon Sheet URL from KeyInfo!G1 on Master Sheet
  if (!cleanReconId && cleanMasterId && !cleanMasterId.startsWith("sb-")) {
    try {
      const activeSheets = await ensureSheets();
      const g1Resp = await withRetry(() => activeSheets.spreadsheets.values.get({
        spreadsheetId: cleanMasterId,
        range: "KeyInfo!G1"
      }));
      const g1Val = g1Resp.data.values?.[0]?.[0];
      if (g1Val) cleanReconId = extractSheetIdFromUrl(g1Val) || g1Val;
    } catch (e) {
      console.warn("⚠️ Could not read KeyInfo!G1 from master sheet:", e.message);
    }
  }

  if (!cleanReconId) {
    throw new Error(`Recon Sheet ID not configured for client: ${resolvedClient || masterSheetId}`);
  }

  if (!sbCtx && isSupabaseConfigured()) {
    try {
      const { resolveSupabaseSheetContext } = await import("./masterEngineService.js");
      sbCtx = await resolveSupabaseSheetContext({
        spreadsheetId: cleanReconId || cleanMasterId || undefined,
        clientName: resolvedClient || undefined,
      });
    } catch (_) { }
  }

  const useRelationalRecon = Boolean(
    !sheetsOverride &&
    sbCtx?.clientId &&
    sbCtx.reconMode === "relational" &&
    sbCtx.reconReadMode === "relational"
  );

  let reconBundle = null;
  let reconHelpers = null;
  let allTabs = [];
  if (useRelationalRecon) {
    reconHelpers = await import("./relationalReconService.js");
    reconBundle = await reconHelpers.preloadClientRelationalReconBundle(sbCtx, { source: "db" });
    allTabs = reconHelpers.getAvailableReconTabsFromBundle(reconBundle || {});
  } else {
    const activeSheets = await ensureSheets();
    // 2. Determine target tabs in the Recon Sheet
    const reconMeta = await withRetry(() => activeSheets.spreadsheets.get({
      spreadsheetId: cleanReconId,
      fields: "sheets.properties.title"
    }));
    allTabs = (reconMeta.data.sheets || []).map(s => s.properties.title);
  }
  const monthlyTabs = sortReconMonthTabsNewestFirst_(allTabs.filter(t => isHistoricalReconMonthTab_(t)));

  // Gate auto-reconcile to periods marked ready (CR2 = TRUE / bank_recon_periods.is_complete = true)
  const readyTabs = new Set();
  if (requireMonthReady && monthlyTabs.length > 0) {
    let readyTabsLoaded = false;
    if (useRelationalRecon && reconBundle && reconHelpers) {
      for (const tab of monthlyTabs) {
        const p = reconBundle.periodByMonth?.get(tab);
        if (reconHelpers.isReconPeriodComplete(p)) {
          readyTabs.add(tab);
        }
      }
      readyTabsLoaded = true;
    } else if (!sheetsOverride && isSupabaseConfigured() && await isSupabaseControlPlaneActive()) {
      try {
        const ctxForReady = sbCtx || await (async () => {
          const { resolveSupabaseSheetContext } = await import("./masterEngineService.js");
          return resolveSupabaseSheetContext({
            spreadsheetId: cleanReconId,
            clientName: resolvedClient,
          }).catch(() => null);
        })();
        if (ctxForReady?.reconReadMode === "relational" && ctxForReady?.clientId) {
          const sb = getSupabaseAdmin();
          const { checkStage4SchemaStatus } = await import("./stage4SchemaStatus.js");
          const s4 = await checkStage4SchemaStatus({ supabase: sb });
          const selCols = s4?.reconNormalizedReady
            ? "month_key, is_complete, raw_cr2, completion_value"
            : "month_key, is_complete, raw_cr2";
          const { data: perRows, error: perErr } = await sb
            .from("bank_recon_periods")
            .select(selCols)
            .eq("client_id", ctxForReady.clientId);
          if (!perErr && Array.isArray(perRows)) {
            for (const p of perRows) {
              const mk = String(p?.month_key || "").trim();
              if (!mk) continue;
              const rawCr2Val = p?.raw_cr2 && typeof p.raw_cr2 === "object" ? p.raw_cr2.value : p?.raw_cr2;
              if (p?.is_complete === true || isCr2ReadyValue_(p?.completion_value) || isCr2ReadyValue_(rawCr2Val)) {
                readyTabs.add(mk);
              }
            }
            readyTabsLoaded = true;
          }
        }
      } catch (relErr) {
        console.warn("⚠️ Could not load relational recon CR2/is_complete flags, falling back to CR2 read:", relErr.message);
      }
    }

    if (!readyTabsLoaded) {
      try {
        const activeSheets = await ensureSheets();
        const cr2Batch = await withRetry(() => activeSheets.spreadsheets.values.batchGet({
          spreadsheetId: cleanReconId,
          ranges: monthlyTabs.map(t => `'${t}'!CR2`),
          valueRenderOption: "FORMATTED_VALUE"
        }));
        (cr2Batch.data?.valueRanges || []).forEach((vr, idx) => {
          const cr2Val = vr?.values?.[0]?.[0];
          if (isCr2ReadyValue_(cr2Val)) {
            readyTabs.add(monthlyTabs[idx]);
          }
        });
      } catch (cr2Err) {
        console.warn("⚠️ Could not read CR2 readiness flags for auto-reconcile (fail-closed):", cr2Err.message);
      }
    }
  }

  let targetTabs = [];

  if (monthKey) {
    const keys = Array.isArray(monthKey) ? monthKey : [monthKey];
    keys.forEach(k => {
      if (/^\d{4}-\d{2}$/.test(k)) {
        const tab = `${k.slice(2, 4)}${k.slice(5, 7)}`;
        if (monthlyTabs.includes(tab) && (!requireMonthReady || readyTabs.has(tab)) && !targetTabs.includes(tab)) {
          targetTabs.push(tab);
        }
      } else if (/^\d{4}$/.test(k)) {
        if (monthlyTabs.includes(k) && (!requireMonthReady || readyTabs.has(k)) && !targetTabs.includes(k)) {
          targetTabs.push(k);
        }
      }
    });
  } else {
    const eligibleTabs = requireMonthReady
      ? monthlyTabs.filter(t => readyTabs.has(t))
      : monthlyTabs;

    if (eligibleTabs.length === 0) {
      return {
        success: true,
        clientName: resolvedClient,
        message: "No completed reconciliation periods found to reconcile.",
        reconciledMonths: []
      };
    }

    // Auto-detect: inspect which eligible tabs have unreconciled items in CD4:CN, plus the latest 2 monthly tabs (if completed)
    const tabsWithUnrecon = new Set();
    if (useRelationalRecon && reconBundle && reconHelpers) {
      for (const tabName of eligibleTabs) {
        const tabRec = reconHelpers.reconstructRelationalReconTabFromBundle(reconBundle, tabName);
        if (!tabRec) continue;
        const rows = reconHelpers.sliceReconTabValues(tabRec, tabName, {
          startRow0: 3,
          endRow0: 9,
          startCol0: 81,
          endCol0: 86,
          formatted: true,
        });
        if (rows.some(row => (row[2] || row[3] || row[5]))) {
          tabsWithUnrecon.add(tabName);
        }
      }
    } else {
      const checkRanges = eligibleTabs.map(t => `'${t}'!CD4:CI10`);
      if (checkRanges.length > 0) {
        try {
          const activeSheets = await ensureSheets();
          const batchCheck = await withRetry(() => activeSheets.spreadsheets.values.batchGet({
            spreadsheetId: cleanReconId,
            ranges: checkRanges,
            valueRenderOption: "FORMATTED_VALUE"
          }));
          (batchCheck.data.valueRanges || []).forEach((vr, idx) => {
            const tabName = eligibleTabs[idx];
            const hasRows = (vr.values || []).some(row => (row[2] || row[3] || row[5]));
            if (hasRows) {
              tabsWithUnrecon.add(tabName);
            }
          });
        } catch (err) {
          console.warn("⚠️ Could not batch check unreconciled ranges:", err.message);
        }
      }
    }

    // Always include any completed tab with unreconciled items, plus the latest 2 monthly tabs (if completed)
    eligibleTabs.forEach(t => {
      if (tabsWithUnrecon.has(t) || monthlyTabs.indexOf(t) < 2) {
        if (!targetTabs.includes(t)) targetTabs.push(t);
      }
    });
  }

  if (targetTabs.length === 0) {
    return {
      success: true,
      clientName: resolvedClient,
      message: "No completed reconciliation periods found to reconcile.",
      reconciledMonths: []
    };
  }

  const results = [];
  const sharedReconcileContext = {};

  for (const tabName of targetTabs) {
    const yy = parseInt(tabName.slice(0, 2), 10);
    const mm = parseInt(tabName.slice(2, 4), 10);
    const fullYear = yy < 100 ? 2000 + yy : yy;
    const tabMonthKey = `${fullYear}-${String(mm).padStart(2, "0")}`;

    let rawTx = [];
    let rawUnrecon = [];
    let trackedBankAccounts = sharedReconcileContext.loopTrackedAccounts;
    let da1Raw = "";
    const existingNewRowNums = new Set();

    if (useRelationalRecon && reconBundle && reconHelpers) {
      const { formatCellForDisplay } = await import("./utils/sheetValueUtils.js");
      const { pickTypedOverRawValue } = await import("./utils/sheetPrimitives.js");
      const period = reconBundle.periodByMonth?.get(tabName) || null;
      const monthItems = reconBundle.itemsByMonth?.get(tabName) || [];
      da1Raw = String(period?.platform_tag || period?.raw_da1 || period?.accounting_platform || "").trim();
      const isQbPeriod = /quickbooks/i.test(da1Raw);

      const recItems = monthItems.filter((it) => it?.item_type === "reconciled");
      const maxRecRow = recItems.reduce((mx, it) => Math.max(mx, Number(it.row_index) || 0), 0);
      rawTx = maxRecRow >= 3 ? Array.from({ length: maxRecRow - 2 }, () => new Array(17).fill("")) : [];
      for (const it of recItems) {
        const r0 = (Number(it.row_index) || 0) - 1;
        if (r0 < 2) continue;
        const hasRaw = Array.isArray(it.raw_row) && it.raw_row.length > 0;
        const raw = hasRaw ? [...it.raw_row] : new Array(17).fill("");
        while (raw.length < 17) raw.push("");
        const merge = (idx, typedVal, isDateCol = false) => {
          if (typedVal !== undefined && typedVal !== null && typedVal !== "") {
            raw[idx] = pickTypedOverRawValue({ typedVal, rawVal: raw[idx], hasRaw: raw[idx] !== "" && raw[idx] != null, isDateCol });
          }
        };
        merge(1, it.txn_date, true);
        merge(2, it.account_name);
        merge(3, it.payee);
        merge(4, it.particulars);
        merge(6, it.reference);
        if (it.out_amount !== undefined && it.out_amount !== null && Number(it.out_amount) !== 0) raw[8] = Number(it.out_amount);
        else if (!hasRaw) raw[8] = "";
        if (it.in_amount !== undefined && it.in_amount !== null && Number(it.in_amount) !== 0) raw[9] = Number(it.in_amount);
        else if (!hasRaw) raw[9] = "";
        merge(16, it.category);
        rawTx[r0 - 2] = raw.slice(0, 17).map((v, c0) => formatCellForDisplay("recon", tabName, r0, c0, v));
        if (Boolean(it?.is_new)) existingNewRowNums.add(r0 + 1);
      }

      const unrecItems = monthItems.filter((it) => it?.item_type === "unreconciled");
      const maxUnrecRow = unrecItems.reduce((mx, it) => Math.max(mx, Number(it.row_index) || 0), 0);
      rawUnrecon = maxUnrecRow >= 4 ? Array.from({ length: maxUnrecRow - 3 }, () => new Array(11).fill("")) : [];
      for (const it of unrecItems) {
        const r0 = (Number(it.row_index) || 0) - 1;
        if (r0 < 3) continue;
        const hasRaw = Array.isArray(it.raw_row) && it.raw_row.length > 0;
        const raw = hasRaw ? [...it.raw_row] : new Array(11).fill("");
        while (raw.length < 11) raw.push("");
        const merge = (idx, typedVal, isDateCol = false) => {
          if (typedVal !== undefined && typedVal !== null && typedVal !== "") {
            raw[idx] = pickTypedOverRawValue({ typedVal, rawVal: raw[idx], hasRaw: raw[idx] !== "" && raw[idx] != null, isDateCol });
          }
        };
        merge(0, it.account_name);
        if (it.is_non_cash || it.metadata?.isNonCash) raw[1] = "Non-cash";
        merge(2, it.txn_date, true);
        merge(3, it.payee);
        merge(4, it.particulars);
        if (
          (it.in_amount !== undefined && it.in_amount !== null && Number(it.in_amount) !== 0) ||
          (it.out_amount !== undefined && it.out_amount !== null && Number(it.out_amount) !== 0) ||
          !hasRaw
        ) {
          raw[5] = isQbPeriod
            ? (Number(it.out_amount) || 0) - (Number(it.in_amount) || 0)
            : (Number(it.in_amount) || 0) - (Number(it.out_amount) || 0);
        }
        merge(9, it.category);
        merge(10, it.vat_applies || (!hasRaw ? "No" : ""));
        rawUnrecon[r0 - 3] = raw.slice(0, 11).map((v, c0) => formatCellForDisplay("recon", tabName, r0, 81 + c0, v));
      }

      const bgColors = period?.notes_grid?.__bg_colors;
      if (bgColors && typeof bgColors === "object") {
        for (const [k, v] of Object.entries(bgColors)) {
          const m = /^(\d+):1$/.exec(k);
          if (!m) continue;
          const r0 = Number(m[1]);
          if (r0 >= 2 && isGreenShadedReconRgb_(v)) {
            existingNewRowNums.add(r0 + 1);
          }
        }
      }
      if (!Array.isArray(trackedBankAccounts)) {
        let relCash = [];
        try {
          const { loadTenantKeyInfo } = await import("./tenantKeyInfoService.js");
          const tki = await loadTenantKeyInfo(sbCtx.clientId);
          if (tki) {
            const taxReserveExcl = Array.isArray(tki?.key_info_extra?.trackedTaxReserveAccounts)
              ? tki.key_info_extra.trackedTaxReserveAccounts
              : [];
            const bankDetailsList = Array.isArray(tki.bank_account_details) ? tki.bank_account_details : [];
            const taxReserveNames = new Set(
              [
                ...taxReserveExcl.map((a) => String(typeof a === "string" ? a : (a?.name || "")).trim().toLowerCase()),
                ...bankDetailsList
                  .filter((a) => String(a?.accountRole || "").trim().toLowerCase() === "tax_reserve")
                  .map((a) => String(a?.name || "").trim().toLowerCase()),
              ].filter(Boolean)
            );
            const rawCash = Array.isArray(tki.tracked_bank_accounts) && tki.tracked_bank_accounts.length > 0
              ? tki.tracked_bank_accounts
              : bankDetailsList;
            relCash = rawCash
              .map(a => String(typeof a === "string" ? a : (a?.name || "")).trim())
              .filter(acc =>
                acc &&
                !acc.toLowerCase().includes("non-cash") &&
                !acc.endsWith(":") &&
                !taxReserveNames.has(acc.toLowerCase())
              );
          }
        } catch (_) { }
        if (relCash.length === 0) {
          const kiGrid = Array.isArray(reconBundle.config?.key_info_grid) ? reconBundle.config.key_info_grid : [];
          for (let r = 11; r <= 20 && r < kiGrid.length; r++) {
            const acc = String(kiGrid[r]?.[7] || "").trim();
            if (acc && !acc.toLowerCase().includes("non-cash") && !acc.endsWith(":")) {
              relCash.push(acc);
            }
          }
        }
        trackedBankAccounts = relCash;
        sharedReconcileContext.loopTrackedAccounts = trackedBankAccounts;
      }
    } else {
      const activeSheets = await ensureSheets();
      // Read existing bank transactions, unreconciled items, tracked bank accounts (cached after iteration 1), and DA1 platform
      const rangesToFetch = [
        `'${tabName}'!A3:Q200`,
        `'${tabName}'!CD4:CN60`,
        ...(Array.isArray(sharedReconcileContext.loopTrackedAccounts) ? [] : [`'KeyInfo'!H12:H21`]),
        `'${tabName}'!DA1`
      ];

      const batchRes = await withRetry(() => activeSheets.spreadsheets.values.batchGet({
        spreadsheetId: cleanReconId,
        ranges: rangesToFetch,
        valueRenderOption: "FORMATTED_VALUE"
      }));

      const vRanges = batchRes.data.valueRanges || [];
      rawTx = vRanges[0]?.values || [];
      rawUnrecon = vRanges[1]?.values || [];
      if (!Array.isArray(trackedBankAccounts)) {
        const rawAccounts = vRanges[2]?.values || [];
        trackedBankAccounts = rawAccounts
          .map(r => String(r[0] || "").trim())
          .filter(acc => acc && !acc.toLowerCase().includes("non-cash") && !acc.endsWith(":"));
        sharedReconcileContext.loopTrackedAccounts = trackedBankAccounts;
        da1Raw = String(vRanges[3]?.values?.[0]?.[0] || "").trim();
      } else {
        da1Raw = String(vRanges[2]?.values?.[0]?.[0] || "").trim();
      }
    }
    const isQbDa1 = da1Raw.toLowerCase().includes("quick");

    const defaultAccount = trackedBankAccounts[0] || "";

    const monthRecByRow = new Map();
    if (typeof reconBundle !== "undefined" && reconBundle?.itemsByMonth?.get) {
      const mList = reconBundle.itemsByMonth.get(tabName) || [];
      for (const it of mList) {
        if (it?.item_type === "reconciled" && Number.isInteger(Number(it.row_index))) {
          monthRecByRow.set(Number(it.row_index), it);
        }
      }
    }
    const currentBankTxns = rawTx.map((r, i) => {
      const rowNum = i + 3;
      const metaIt = monthRecByRow.get(rowNum) || null;
      const date = r[1] || r[0] || "";
      const accountName = String(r[2] || "").trim();
      const payee = r[3] || r[4] || "";
      const particulars = r[4] || "";
      const ref = r[6] || r[5] || "";
      const outAmt = r[8] || "";
      const inAmt = r[9] || "";
      const category = String(r[16] || "").trim();
      return {
        rowNum,
        ...(metaIt?.id ? { id: metaIt.id } : {}),
        ...(metaIt?.source_id || metaIt?.metadata?.sourceId ? { sourceId: metaIt.source_id || metaIt.metadata?.sourceId } : {}),
        ...(Array.isArray(metaIt?.splits) && metaIt.splits.length > 0 ? { splits: metaIt.splits } : {}),
        date,
        accountName: accountName || defaultAccount,
        payee,
        particulars,
        reference: ref,
        outAmount: outAmt,
        inAmount: inAmt,
        category,
        suggestedCategory: category,
        isNew: existingNewRowNums.has(rowNum)
      };
    }).filter(t => t.date || t.payee || t.outAmount || t.inAmount);

    const currentUnreconItems = rawUnrecon.map((r, i) => {
      const rawCd = String(r[0] || "").trim();
      const rawCe = String(r[1] || "").trim();
      const hasCfDate = r[2] !== "" && r[2] !== undefined && r[2] !== null && String(r[2]).trim() !== "";
      const cdLooksLikeLegacyDate =
        !hasCfDate &&
        rawCd !== "" &&
        (/^\d{5}$/.test(rawCd) ||
          /^\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}$|^\d{4}-\d{2}-\d{2}$|^\d{1,2}[\s-][A-Za-z]{3}[\s-]\d{2,4}$/.test(rawCd));
      const date = hasCfDate ? r[2] : (cdLooksLikeLegacyDate ? rawCd : "");
      const accountName = cdLooksLikeLegacyDate ? "" : rawCd;
      const isNonCash = rawCe.toLowerCase() === "non-cash";
      const payee = r[3] || "";
      const particulars = r[4] || "";
      const amount = r[5] || "";
      const rawCmCat = String(r[9] || "").trim();
      const plCategory = rawCmCat === "Outgoings" || rawCmCat === "Revenue" ? "" : rawCmCat;
      const vatApplies = String(r[10] || "").trim() || "No";
      const numAmt = parseCellNumber(amount) ?? 0;
      const absAmt = Math.abs(numAmt);
      const isNegative = isQbDa1 ? numAmt > 0 : numAmt < 0;
      return {
        rowNum: i + 4,
        date,
        accountName,
        isNonCash,
        payee,
        particulars,
        amount: absAmt || amount,
        outAmount: isNegative ? absAmt : 0,
        inAmount: !isNegative ? absAmt : 0,
        isNegative,
        category: plCategory,
        plCategory,
        vatApplies
      };
    }).filter(u => u.date || u.payee || u.amount);

    // Fetch live API transactions
    let apiData = null;
    try {
      const fetchApiTxns = typeof fetchApiTransactionsFn === "function"
        ? fetchApiTransactionsFn
        : fetchClientReconciledBankTransactions;
      apiData = await fetchApiTxns({
        clientName: resolvedClient,
        masterSheetId: cleanMasterId,
        reconSheetId: cleanReconId,
        monthKey: tabMonthKey,
        prefetchedContext: sharedReconcileContext
      });
    } catch (apiErr) {
      console.warn(`⚠️ Failed to fetch API bank transactions for ${resolvedClient} (${tabMonthKey}):`, apiErr.message);
      results.push({
        tabName,
        monthKey: tabMonthKey,
        success: false,
        error: apiErr.message
      });
      continue;
    }

    const incomingApiTxns = apiData.transactions || [];
    const incomingNonCashTxns = apiData.nonCashTransactions || [];
    const nonCashNamesSet = new Set(
      (apiData.trackedNonCashAccountNames || [])
        .map(n => String(n || "").trim().toLowerCase())
        .filter(Boolean)
    );
    if (nonCashNamesSet.size > 0) {
      currentUnreconItems.forEach(u => {
        if (u.accountName && nonCashNamesSet.has(u.accountName.toLowerCase())) {
          u.isNonCash = true;
        }
      });
    }

    // Perform intelligent delta reconciliation update
    const updateResult = performTransactionsUpdate({
      currentBankTxns,
      currentUnreconItems,
      incomingApiTxns,
      incomingNonCashTxns,
      defaultAccount
    });

    // Safety guard: if nextBankTxns is empty while incoming or existing transactions exist, DO NOT overwrite!
    if ((!updateResult.nextBankTxns || updateResult.nextBankTxns.length === 0) && (currentBankTxns.length > 0 || incomingApiTxns.length > 0)) {
      console.warn(`[Bank Recon Auto] Safety: refused to overwrite with 0 transactions when existing=${currentBankTxns.length} and incoming=${incomingApiTxns.length} for ${resolvedClient} (${tabName})`);
      results.push({
        tabName,
        monthKey: tabMonthKey,
        success: true,
        count: currentBankTxns.length,
        skipped: true,
        warning: "Zero transactions produced from merge; existing transactions preserved"
      });
      continue;
    }

    const hasBankCounterMutation = Boolean(
      updateResult.matchedFromUnreconCount > 0 ||
      updateResult.newAddedCount > 0 ||
      updateResult.updatedCount > 0 ||
      updateResult.deletedCount > 0 ||
      (updateResult.fallbackAddedTxns && updateResult.fallbackAddedTxns.length > 0)
    );
    const hasUnreconCounterMutation = Boolean(
      updateResult.matchedFromUnreconCount > 0 ||
      updateResult.matchedNonCashCount > 0 ||
      (updateResult.fallbackAddedTxns && updateResult.fallbackAddedTxns.length > 0)
    );
    const bankChanged = hasBankCounterMutation || didPersistedBankTxnsChange(rawTx, updateResult.nextBankTxns, { existingNewRowNums });
    const unreconChanged = hasUnreconCounterMutation || didPersistedUnreconItemsChange(rawUnrecon, updateResult.nextUnreconItems, isQbDa1);

    if (!bankChanged && !unreconChanged) {
      results.push({
        tabName,
        monthKey: tabMonthKey,
        success: true,
        skippedUnchanged: true,
        matchedFromUnreconCount: 0,
        matchedNonCashCount: 0,
        newAddedCount: 0,
        updatedCount: 0,
        deletedCount: 0,
        remainingUnreconCount: updateResult.nextUnreconItems.length
      });
      continue;
    }

    // Save only sections that actually changed on the YYMM tab unless caller requested dry-run/skipSheetWrite
    if (!skipSheetWrite) {
      if (bankChanged) {
        await syncReconBankTransactions({
          reconSheetId: cleanReconId,
          tabName,
          transactions: updateResult.nextBankTxns,
          clientName: resolvedClient,
        });
      }
      if (unreconChanged) {
        await syncReconUnreconciledItems({
          reconSheetId: cleanReconId,
          tabName,
          unreconciledItems: updateResult.nextUnreconItems,
          clientName: resolvedClient,
        });
      }
    }

    results.push({
      tabName,
      monthKey: tabMonthKey,
      success: true,
      matchedFromUnreconCount: updateResult.matchedFromUnreconCount,
      matchedNonCashCount: updateResult.matchedNonCashCount,
      newAddedCount: updateResult.newAddedCount,
      updatedCount: updateResult.updatedCount,
      deletedCount: updateResult.deletedCount,
      remainingUnreconCount: updateResult.nextUnreconItems.length
    });

    if (!skipSheetWrite) {
      logPmaActivity(sheets, {
        automationCommanderSheetId,
        clientName: resolvedClient,
        category: "CASH_RECON",
        action: "Auto Reconcile Bank Feeds",
        summary: `Auto-reconciled ${tabName}: ${updateResult.matchedFromUnreconCount} cash unreconciled cleared, ${updateResult.matchedNonCashCount} non-cash cleared, ${updateResult.newAddedCount} new added`,
        details: {
          tabName,
          monthKey: tabMonthKey,
          matchedFromUnrecon: updateResult.matchedFromUnreconCount,
          matchedNonCash: updateResult.matchedNonCashCount,
          remainingUnrecon: updateResult.nextUnreconItems.length,
          fallbackAddedCount: (updateResult.fallbackAddedTxns || []).length,
          clientName: resolvedClient
        }
      }).catch(e => console.error("PMA log failed:", e));
    }

    // If transactions were added via the high-bar safety fallback, log to Master AutoLog to raise PMA alert
    if (!skipSheetWrite && updateResult.fallbackAddedTxns && updateResult.fallbackAddedTxns.length > 0 && (cleanMasterId || sbCtx?.clientId)) {
      try {
        const nowStr = new Date().toISOString().replace("T", " ").substring(0, 19);
        const txListStr = updateResult.fallbackAddedTxns.map(t =>
          `• ${t.date || ""} ${t.payee || t.unreconPayee || "Transaction"} (£${t.outAmount || t.inAmount || t.unreconAmount || "0"}) -> Added to bank transactions as ${t.category}`
        ).join("\n");

        const fallbackTotal = Math.round(
          updateResult.fallbackAddedTxns.reduce((sum, t) => {
            const rawAmt = parseFloat(String(t.outAmount || t.inAmount || t.unreconAmount || "0").replace(/[£$€,\s]/g, "")) || 0;
            return sum + rawAmt;
          }, 0) * 100
        ) / 100;
        const fallbackTotalFmt = fallbackTotal < 0 ? `-£${Math.abs(fallbackTotal).toFixed(2)}` : `£${fallbackTotal.toFixed(2)}`;

        const summary = `P&L Outgoings updated: Bank transaction added from unreconciled item (${tabName})`;
        const details = `Added ${updateResult.fallbackAddedTxns.length} transaction(s) totalling ${fallbackTotalFmt} to bank transactions list from unreconciled items as a fallback:\n${txListStr}\nCleared from unreconciled list to prevent double counting.`;

        const useRelAutoLog = Boolean(
          !sheetsOverride &&
          sbCtx?.clientId &&
          (sbCtx.syncOrchestratorMode === "native" ||
            sbCtx.syncOrchestratorMode === "relational" ||
            sbCtx.gridStorageRetired ||
            sbCtx.phase9CalcMode === "pure_relational")
        );

        if (useRelAutoLog) {
          const { insertAutomationLogEntries } = await import("./nativeSyncOrchestratorService.js");
          await insertAutomationLogEntries(
            sbCtx,
            [[nowStr, "EXPENSES", summary, details]],
            { source: "bank_recon" }
          );
          console.log(`[Bank Recon] Logged fallback bank transaction alert to pulse_automation_logs for ${resolvedClient} (${tabName})`);
        } else {
          const activeSheets = await ensureSheets();
          await withRetry(() =>
            activeSheets.spreadsheets.values.append({
              spreadsheetId: cleanMasterId,
              range: "AutoLog!A:D",
              valueInputOption: "USER_ENTERED",
              insertDataOption: "INSERT_ROWS",
              requestBody: {
                values: [[nowStr, "EXPENSES", summary, details]]
              }
            })
          );
          console.log(`[Bank Recon] Logged fallback bank transaction alert to Master AutoLog for ${resolvedClient} (${tabName})`);
        }
      } catch (logErr) {
        console.warn("⚠️ Could not write fallback bank transaction to AutoLog:", logErr.message);
      }
    }
  }

  return {
    success: true,
    clientName: resolvedClient,
    reconciledMonths: results
  };
}

/**
 * Checks month-end bank reconciliation health from connected accounting tool (Xero BankSummary).
 * For Xero: Fetches BankSummary report for the target month, compares Statement Balance vs Ledger Balance
 * across tracked bank accounts, and determines if accounts are 100% reconciled to the penny.
 * For QuickBooks Online: Reports that bank statement feeds are not exposed via API by Intuit.
 * 
 * @param {Object} params
 * @param {string} [params.clientId]
 * @param {string} params.clientName
 * @param {string} [params.masterSheetId]
 * @param {string} params.targetMonthKey "YYYY-MM" e.g. "2026-10"
 * @param {Array<string>} [params.trackedAccountNames] List of tracked bank account names from KeyInfo
 * @param {boolean} [params.forceRefresh]
 * @returns {Promise<Object>} Reconciliation health check result
 */
export async function checkClientBankReconciliationStatus({
  clientId = "",
  clientName,
  masterSheetId,
  targetMonthKey,
  trackedAccountNames = [],
  forceRefresh = false,
}) {
  if (!clientName && !clientId) throw new Error("Missing clientName for checkClientBankReconciliationStatus");
  if (!targetMonthKey || !/^\d{4}-\d{2}$/.test(targetMonthKey)) {
    throw new Error(`Invalid targetMonthKey '${targetMonthKey}'. Expected YYYY-MM.`);
  }

  const [targetYear, targetMonth] = targetMonthKey.split("-").map(Number);
  const fromDate = `${targetYear}-${String(targetMonth).padStart(2, "0")}-01`;
  const lastDay = new Date(targetYear, targetMonth, 0).getDate();
  const toDate = `${targetYear}-${String(targetMonth).padStart(2, "0")}-${String(lastDay).padStart(2, "0")}`;

  const result = await fetchClientBankReconciliationStatus({
    clientId,
    clientName,
    masterSheetId,
    monthKey: targetMonthKey,
    trackedAccountNames,
    forceRefresh,
  });

  if (result.reconStatus === "no_integration") {
    return {
      ...result,
      success: true,
      hasIntegration: false,
      tool: null,
      isSupported: false,
      message: result.note || `No connected accounting tool found for ${clientName}.`,
    };
  }

  const toolSlug = String(result.accountingTool || "").toLowerCase();
  const activeAccounts = (result.accounts || []).filter((a) => a.included);
  const allAccountsReconciled = result.reconStatus === "reconciled" || result.reconStatus === "ledger_clean";
  const totalDifference = Math.round(
    Math.abs(
      result.hasBankVsLedgerDiff && result.bankVsLedgerDiff !== null
        ? result.bankVsLedgerDiff
        : (result.unreconciledAbsTotal || 0)
    ) * 100
  ) / 100;

  return {
    ...result,
    success: true,
    hasIntegration: true,
    tool: toolSlug,
    isSupported: true,
    fromDate,
    toDate,
    targetMonthKey,
    allAccountsReconciled,
    totalDifference,
    accounts: activeAccounts,
    allReportAccounts: result.accounts || [],
    statusMessage: result.statusSummary || result.note || "",
  };
}

