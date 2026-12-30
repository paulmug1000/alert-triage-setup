/**
 * ============================================================================
 * BANK RECONCILIATION STATUS SERVICE (services/bankReconciliationStatusService.js)
 * ============================================================================
 * Unified server-only service implementing Option 1: Automated Bank
 * Reconciliation Status for both Xero and QuickBooks Online.
 *
 * Combines three authoritative signals per client & month (`YYYY-MM`):
 *   1. Unreconciled ledger transactions:
 *      - Xero: `BankTransactions` (`IsReconciled==false`), `Payments`
 *        (`IsReconciled==false` filtered strictly to BANK accounts), and
 *        `BankTransfers` (`FromIsReconciled==false` / `ToIsReconciled==false`).
 *      - QuickBooks: `reports/TransactionList` per bank account with
 *        `is_cleared` (`Uncleared` / `Cleared` / `Reconciled`).
 *   2. Period lock / book close date:
 *      - Xero: `GET /Organisation` -> `PeriodLockDate` / `EndOfYearLockDate`.
 *      - QuickBooks: `GET /preferences` -> `AccountingInfoPrefs.BookCloseDate`.
 *   3. Closing bank balance vs accounting ledger balance:
 *      - Compares Pulse's saved month-end closing cash balance
 *        (`pulse_cash_bank_balances` with `pulse_cash_adjustments` Row 36
 *        fallback) against Xero `Reports/BankSummary` / QuickBooks
 *        `reports/BalanceSheet` closing ledger balance.
 * ============================================================================
 */

import { getSheetsClient, withRetry, extractSheetIdFromUrl } from "./sheetsClient.js";
import { unwrapSheetId } from "./sheetTokenService.js";
import { resolveAccountingToolAuth } from "./accountingSuggestionsService.js";
import { refreshStoredIntegrationToken } from "./vaultService.js";
import {
  fetchXeroBankAccounts,
  fetchXeroBankSummaryReport,
  parseXeroBankSummaryReport,
  fetchXeroOrganisationLockDates,
  fetchXeroUnreconciledLedgerItems,
  refreshXeroTokens,
} from "./xeroService.js";
import {
  assertValidQBRealmId,
  refreshQBTokens,
  parseQuickBooksBalanceSheetBankAccounts,
  fetchQuickBooksPreferencesLockDate,
  fetchQuickBooksBankReconciliation,
} from "./quickbooksService.js";
import { fetchQuickBooksWithRetry_ } from "./nativeConnectorUtils.js";
import { fetchFreeAgentWithRetry_, refreshFreeAgentTokens } from "./freeagentService.js";
import { fetchFreeAgentUnexplainedBankItems_ } from "./freeagentAccountingPullService.js";
import { extractSageTrialBalanceItems_, fetchSageWithRetry_, refreshSageTokens, SAGE_TOKEN_BUFFER_SECONDS } from "./sageService.js";
import { fetchSageUnreconciledBankItems_ } from "./sageAccountingPullService.js";
import { getSupabaseAdmin, isSupabaseConfigured } from "./supabaseClient.js";
import { resolveSupabaseSheetContext } from "./masterEngineService.js";
import { loadTenantKeyInfo } from "./tenantKeyInfoService.js";
import { getClientCashBankBreakdowns } from "./cashBankBreakdownService.js";
import { evalSafeArithmeticFormula_ } from "./calcEngine/outgoingsCalc.js";
import { reconcileConfiguredAndSavedBankAccounts } from "../utils/bankAccountMatchHelpers.js";
import { createBoundedMap } from "../utils/boundedLruMap.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/bankReconciliationStatusService.js must never be imported in browser code."
  );
}

const SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_UNRECONCILED_ITEMS_RETURNED = 200;
const MONTH_KEY_RE = /^(\d{4})-(0[1-9]|1[0-2])$/;

const _reconStatusCache = createBoundedMap(100, {
  isExpired: (e) => !e || Date.now() - e.cachedAt >= CACHE_TTL_MS,
});

function round2_(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function normalizeStr_(s) {
  return String(s || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

function resolveCleanId_(rawId) {
  if (!rawId) return "";
  const unwrapped = unwrapSheetId(String(rawId).trim());
  return extractSheetIdFromUrl(unwrapped) || unwrapped;
}

function getCacheKey_(clientName, monthKey) {
  const norm = normalizeStr_(clientName);
  if (!norm || !monthKey) return "";
  return `${norm}::${monthKey}`;
}

function cloneReconPayload_(payload) {
  if (!payload || typeof payload !== "object") return payload;
  return {
    ...payload,
    accounts: Array.isArray(payload.accounts) ? payload.accounts.map((a) => ({ ...a })) : [],
    unreconciledItems: Array.isArray(payload.unreconciledItems)
      ? payload.unreconciledItems.map((it) => ({ ...it }))
      : [],
    warnings: Array.isArray(payload.warnings) ? payload.warnings.slice() : [],
    qbBreakdown: payload.qbBreakdown && typeof payload.qbBreakdown === "object"
      ? { ...payload.qbBreakdown }
      : payload.qbBreakdown ?? null,
  };
}

/**
 * Invalidates cached bank reconciliation status entries for a client (or specific month).
 */
export function invalidateBankReconStatusCache(clientName, monthKey = null) {
  const norm = normalizeStr_(clientName);
  if (!norm) return;
  if (monthKey) {
    _reconStatusCache.delete(`${norm}::${String(monthKey).trim()}`);
    return;
  }
  const prefix = `${norm}::`;
  for (const key of _reconStatusCache.keys()) {
    if (key.startsWith(prefix)) {
      _reconStatusCache.delete(key);
    }
  }
}

function getMonthBounds_(monthKey) {
  const m = String(monthKey || "").match(MONTH_KEY_RE);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const last = new Date(Date.UTC(year, month, 0));
  const lastDay = last.getUTCDate();
  return {
    fromDate: `${m[1]}-${m[2]}-01`,
    toDate: `${m[1]}-${m[2]}-${String(lastDay).padStart(2, "0")}`,
    asOfLabel: `${lastDay} ${SHORT_MONTHS[month - 1]} ${year}`,
    monthLabel: `${SHORT_MONTHS[month - 1]} ${year}`,
  };
}

/**
 * Pure classifier evaluating reconciliation status from ledger items,
 * closing bank balance comparison, and lock dates.
 *
 * Status values:
 *  - "no_integration": No accounting tool connected
 *  - "error": Integration error or no matching active bank accounts
 *  - "unreconciled": Has unreconciled ledger items (>0) OR closing bank vs ledger diff (>£0.01)
 *  - "reconciled": 0 unreconciled ledger items AND saved closing bank matches ledger (within £0.01)
 *  - "ledger_clean": 0 unreconciled ledger items, awaiting actual closing bank balance confirmation
 */
export function classifyBankReconciliationStatus({
  accountingTool = "None",
  activeAccounts = [],
  hasPulseClosingBalance = false,
  pulseClosingTotal = null,
  ledgerTotal = 0,
  unreconciledItems = [],
  isLockedForMonth = false,
  hasStatementBalance = false,
  statementTotal = 0,
  integrationNote = "",
}) {
  const items = Array.isArray(unreconciledItems) ? unreconciledItems : [];
  const unreconciledCount = items.length;
  const unreconciledAbsTotal = round2_(
    items.reduce((sum, it) => sum + Math.abs(Number(it?.amount) || 0), 0)
  );
  const unreconciledNetTotal = round2_(
    items.reduce((sum, it) => {
      if (Number.isFinite(Number(it?.signedAmount))) return sum + Number(it.signedAmount);
      const amt = Math.abs(Number(it?.amount) || 0);
      return sum + (it?.direction === "out" ? -amt : amt);
    }, 0)
  );

  const hasPulseBal = Boolean(
    hasPulseClosingBalance && pulseClosingTotal !== null && Number.isFinite(Number(pulseClosingTotal))
  );
  const cleanPulseTotal = hasPulseBal ? round2_(Number(pulseClosingTotal)) : null;
  const cleanLedgerTotal = round2_(Number(ledgerTotal) || 0);
  const bankVsLedgerDiff = hasPulseBal ? round2_(cleanPulseTotal - cleanLedgerTotal) : null;
  const hasBankVsLedgerDiff = Boolean(hasPulseBal && Math.abs(bankVsLedgerDiff) > 0.01);
  const hasUnreconciledLedgerItems = unreconciledCount > 0;
  const statementDiff = hasStatementBalance ? round2_((Number(statementTotal) || 0) - cleanLedgerTotal) : 0;
  const hasStatementDiff = Boolean(hasStatementBalance && Math.abs(statementDiff) > 0.01);

  let reconStatus = "ledger_clean";
  if (!accountingTool || accountingTool === "None") {
    reconStatus = "no_integration";
  } else if (integrationNote || !Array.isArray(activeAccounts) || activeAccounts.length === 0) {
    reconStatus = "error";
  } else if (hasUnreconciledLedgerItems || hasBankVsLedgerDiff || hasStatementDiff) {
    reconStatus = "unreconciled";
  } else if ((hasPulseBal && !hasBankVsLedgerDiff) || (hasStatementBalance && !hasStatementDiff)) {
    reconStatus = "reconciled";
  } else {
    reconStatus = "ledger_clean";
  }

  return {
    reconStatus,
    unreconciledCount,
    unreconciledAbsTotal,
    unreconciledNetTotal,
    hasUnreconciledLedgerItems,
    hasPulseClosingBalance: hasPulseBal,
    pulseClosingTotal: cleanPulseTotal,
    bankVsLedgerDiff,
    hasBankVsLedgerDiff,
    isLockedForMonth: Boolean(isLockedForMonth),
  };
}

function buildStatusSummaryText_({
  reconStatus,
  accountingTool,
  asOfLabel,
  currencySymbol = "£",
  unreconciledCount = 0,
  unreconciledAbsTotal = 0,
  hasPulseClosingBalance = false,
  bankVsLedgerDiff = null,
  hasBankVsLedgerDiff = false,
  isLockedForMonth = false,
  integrationNote = "",
}) {
  const fmt = (n) => {
    const abs = Math.abs(Number(n) || 0).toLocaleString("en-GB", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
    return `${Number(n) < 0 ? "-" : ""}${currencySymbol}${abs}`;
  };

  if (reconStatus === "no_integration") {
    return integrationNote || "No accounting integration connected.";
  }
  if (reconStatus === "error") {
    return integrationNote || "Could not verify bank reconciliation status.";
  }
  if (reconStatus === "reconciled") {
    return `0 unreconciled ledger items and closing bank balance matches ${accountingTool} as of ${asOfLabel}${isLockedForMonth ? " (period locked)" : ""}.`;
  }
  if (reconStatus === "ledger_clean") {
    return `0 unreconciled ledger items in ${accountingTool} as of ${asOfLabel}${isLockedForMonth ? " (period locked)" : ""}. Enter actual closing bank balance to verify untouched bank feed lines.`;
  }

  const parts = [];
  if (unreconciledCount > 0) {
    parts.push(`${unreconciledCount} unreconciled ${accountingTool} ledger item${unreconciledCount === 1 ? "" : "s"} (${fmt(unreconciledAbsTotal)})`);
  }
  if (hasPulseClosingBalance && hasBankVsLedgerDiff && bankVsLedgerDiff !== null) {
    parts.push(`closing bank differs from ${accountingTool} ledger by ${fmt(bankVsLedgerDiff)}`);
  }
  if (parts.length > 0) {
    const summary = `${parts.join(" and ")} as of ${asOfLabel}.`;
    return summary.charAt(0).toUpperCase() + summary.slice(1);
  }
  return `Unreconciled items detected in ${accountingTool} as of ${asOfLabel}.`;
}

async function refreshAuthTokenOn401_(auth, clientName, masterSheetId) {
  const toolKey =
    auth?.tool === "Xero"
      ? "xero"
      : auth?.tool === "QuickBooks"
        ? "quickbooks"
        : auth?.tool === "FreeAgent"
          ? "freeagent"
          : auth?.tool === "Sage"
            ? "sage"
            : "";
  if (!toolKey || !auth?.rawRecord?.tokens?.refreshToken) {
    throw new Error(`Unable to refresh ${auth?.tool || "accounting"} token.`);
  }
  const refreshed = await refreshStoredIntegrationToken({
    clientKey: auth.rawRecord.clientKey || clientName,
    masterSheetId: auth.rawRecord.masterSheetId || masterSheetId,
    tool: toolKey,
    bufferSeconds: toolKey === "sage" ? SAGE_TOKEN_BUFFER_SECONDS : 300,
    forceRefresh: true,
    refreshFn: (latest) => {
      if (!latest?.tokens?.refreshToken) {
        throw new Error(`No refresh token available for ${auth.tool}.`);
      }
      if (toolKey === "xero") return refreshXeroTokens(latest.tokens.refreshToken);
      if (toolKey === "quickbooks") return refreshQBTokens(latest.tokens.refreshToken);
      if (toolKey === "sage") return refreshSageTokens(latest.tokens.refreshToken);
      return refreshFreeAgentTokens(latest.tokens.refreshToken);
    },
  });
  return {
    ...auth,
    accessToken: refreshed.accessToken,
  };
}

async function loadPulseSavedClosingBalance_(resolvedClientName, sbCtx, cleanMonthKey) {
  try {
    const breakdowns = await getClientCashBankBreakdowns(resolvedClientName);
    const entry = breakdowns?.months?.[cleanMonthKey] || null;
    if (entry && ((Array.isArray(entry.accounts) && entry.accounts.length > 0) || Number.isFinite(Number(entry.total)))) {
      return {
        hasPulseClosingBalance: true,
        pulseClosingTotal: round2_(Number(entry.total) || 0),
        pulseAccounts: Array.isArray(entry.accounts) ? entry.accounts : [],
        pulseBalanceSource: entry.source || "bank_breakdown",
        pulseBalanceUpdatedAt: entry.updatedAt || null,
      };
    }
  } catch {
    // Non-fatal fallback to pulse_cash_adjustments below
  }

  if (sbCtx?.clientId && isSupabaseConfigured()) {
    const sb = getSupabaseAdmin();
    if (sb) {
      try {
        const { data: adjRows, error } = await sb
          .from("pulse_cash_adjustments")
          .select("sheet_row_num, period_ym, numeric_value, raw_value, formula, updated_at")
          .eq("client_id", sbCtx.clientId)
          .eq("sheet_row_num", 36)
          .eq("period_ym", cleanMonthKey)
          .limit(1);

        if (!error && Array.isArray(adjRows) && adjRows.length > 0) {
          const row = adjRows[0];
          let val = null;
          if (row.numeric_value !== null && row.numeric_value !== undefined && row.numeric_value !== "") {
            const n = Number(row.numeric_value);
            if (Number.isFinite(n)) val = round2_(n);
          }
          if (val === null && typeof row.formula === "string" && row.formula.trim().startsWith("=")) {
            const ev = evalSafeArithmeticFormula_(row.formula.trim());
            if (ev !== null && Number.isFinite(ev)) val = round2_(ev);
          }
          if (val === null && row.raw_value !== null && row.raw_value !== undefined && String(row.raw_value).trim() !== "") {
            const rawStr = String(row.raw_value).trim();
            if (rawStr.startsWith("=")) {
              const ev = evalSafeArithmeticFormula_(rawStr);
              if (ev !== null && Number.isFinite(ev)) val = round2_(ev);
            } else {
              const n = Number(rawStr.replace(/[£$€,\s]/g, ""));
              if (Number.isFinite(n)) val = round2_(n);
            }
          }
          if (val !== null) {
            return {
              hasPulseClosingBalance: true,
              pulseClosingTotal: val,
              pulseAccounts: [],
              pulseBalanceSource: "cash_adjustments",
              pulseBalanceUpdatedAt: row.updated_at || null,
            };
          }
        }
      } catch {
        // Non-fatal
      }
    }
  }

  return {
    hasPulseClosingBalance: false,
    pulseClosingTotal: null,
    pulseAccounts: [],
    pulseBalanceSource: null,
    pulseBalanceUpdatedAt: null,
  };
}

function matchPulseAccountBalance_(acc, pulseAccounts = []) {
  if (!Array.isArray(pulseAccounts) || pulseAccounts.length === 0) return null;
  const idLower = String(acc?.accountId || "").trim().toLowerCase();
  const nameNorm = normalizeStr_(acc?.accountName);
  if (idLower) {
    const byId = pulseAccounts.find(
      (pa) => String(pa?.accountId || "").trim().toLowerCase() === idLower
    );
    if (byId && Number.isFinite(Number(byId.amount))) return round2_(Number(byId.amount));
  }
  if (nameNorm) {
    const byName = pulseAccounts.find((pa) => normalizeStr_(pa?.name) === nameNorm);
    if (byName && Number.isFinite(Number(byName.amount))) return round2_(Number(byName.amount));
  }
  return null;
}

/**
 * Fetches unified bank reconciliation status and closing balances for a single
 * client and calendar month (`YYYY-MM`) across Xero or QuickBooks Online.
 */
export async function fetchClientBankReconciliationStatus({
  clientId = "",
  clientName = "",
  masterSheetId = "",
  monthKey = "",
  trackedAccountNames = [],
  forceRefresh = false,
}) {
  const cleanMasterId = resolveCleanId_(masterSheetId);
  const cleanMonthKey = String(monthKey || "").trim();
  const bounds = getMonthBounds_(cleanMonthKey);

  if (!bounds || (!clientName && !clientId && !cleanMasterId)) {
    return {
      clientId: clientId || "",
      clientName: clientName || "",
      monthKey: cleanMonthKey,
      asOfLabel: bounds?.asOfLabel || "",
      accountingTool: "None",
      currencySymbol: "£",
      status: "error",
      reconStatus: "error",
      accounts: [],
      statementTotal: 0,
      ledgerTotal: 0,
      unreconciledTotal: 0,
      suggestedTotal: 0,
      unreconciledCount: 0,
      unreconciledAbsTotal: 0,
      unreconciledNetTotal: 0,
      unreconciledItems: [],
      unreconciledItemsTruncated: false,
      hasPulseClosingBalance: false,
      pulseClosingTotal: null,
      bankVsLedgerDiff: null,
      hasBankVsLedgerDiff: false,
      lockDate: null,
      periodLockDate: null,
      endOfYearLockDate: null,
      isLockedForMonth: false,
      qbBreakdown: null,
      warnings: [],
      checkedAt: new Date().toISOString(),
      note: !bounds ? "Invalid monthKey (expected YYYY-MM)." : "Client identifier is required.",
    };
  }

  let sbCtx = null;
  try {
    sbCtx = await resolveSupabaseSheetContext({
      ...(clientId ? { clientId } : {}),
      ...(cleanMasterId ? { spreadsheetId: cleanMasterId } : {}),
      ...(clientName ? { clientName } : {}),
    });
  } catch {
    sbCtx = null;
  }

  const resolvedClientId = String(sbCtx?.clientId || clientId || "").trim();
  const resolvedClientName = String(sbCtx?.clientName || clientName || "").trim();
  const effectiveMasterId = resolveCleanId_(cleanMasterId || sbCtx?.masterSheetId || "");

  const cacheKey = getCacheKey_(resolvedClientName || resolvedClientId, cleanMonthKey);
  if (!forceRefresh && cacheKey && _reconStatusCache.has(cacheKey)) {
    const cached = _reconStatusCache.get(cacheKey);
    if (cached && Date.now() - cached.cachedAt < CACHE_TTL_MS) {
      return cloneReconPayload_({ ...cached.payload, fromCache: true });
    }
    _reconStatusCache.delete(cacheKey);
  }

  const usePureRelReads = Boolean(
    sbCtx?.clientId &&
      (sbCtx.phase9CalcMode === "pure_relational" ||
        sbCtx.gridStorageRetired ||
        (sbCtx.inputsReadMode === "relational" && sbCtx.financialsReadMode === "relational"))
  );

  let cashAcctPairs = [];
  let taxReserveAcctPairs = [];
  let nonCashAcctPairs = [];
  let currencySymbol = "£";

  if (sbCtx?.clientId) {
    const tki = await loadTenantKeyInfo(sbCtx.clientId).catch(() => null);
    if (tki) {
      if (tki.currency_symbol) {
        currencySymbol = String(tki.currency_symbol).trim() || "£";
      }
      cashAcctPairs = (Array.isArray(tki.bank_account_details) ? tki.bank_account_details : [])
        .map((a) => ({
          name: String(a?.name || "").trim(),
          id: String(a?.id || "").trim(),
          ...(a?.accountRole === "savings" ? { accountRole: "savings" } : {}),
        }))
        .filter((p) => p.name || p.id);
      if (cashAcctPairs.length === 0 && Array.isArray(tki.tracked_bank_accounts)) {
        cashAcctPairs = tki.tracked_bank_accounts
          .map((n) => ({ name: String(n || "").trim(), id: "" }))
          .filter((p) => p.name);
      }
      taxReserveAcctPairs = (Array.isArray(tki?.key_info_extra?.trackedTaxReserveAccounts) ? tki.key_info_extra.trackedTaxReserveAccounts : [])
        .map((a) => ({
          name: String(typeof a === "string" ? a : a?.name || "").trim(),
          id: String(typeof a === "string" ? "" : a?.id || a?.accountId || "").trim(),
        }))
        .filter((p) => p.name || p.id);
      nonCashAcctPairs = (Array.isArray(tki.tracked_non_cash_accounts) ? tki.tracked_non_cash_accounts : [])
        .map((a) => ({
          name: String(typeof a === "string" ? a : a?.name || "").trim(),
          id: String(typeof a === "string" ? "" : a?.id || "").trim(),
        }))
        .filter((p) => p.name || p.id);
    }
  } else if (!usePureRelReads && effectiveMasterId) {
    try {
      const sheets = await getSheetsClient();
      const kiResp = await withRetry(() =>
        sheets.spreadsheets.values.batchGet({
          spreadsheetId: effectiveMasterId,
          ranges: ["KeyInfo!H12:I21", "KeyInfo!H23:I29"],
          valueRenderOption: "UNFORMATTED_VALUE",
        })
      );
      const vr = kiResp.data?.valueRanges || [];
      cashAcctPairs = (vr[0]?.values || [])
        .map((r) => ({ name: String(r?.[0] || "").trim(), id: String(r?.[1] || "").trim() }))
        .filter((p) => p.name || p.id);
      nonCashAcctPairs = (vr[1]?.values || [])
        .map((r) => ({ name: String(r?.[0] || "").trim(), id: String(r?.[1] || "").trim() }))
        .filter((p) => p.name || p.id);
    } catch {
      // Non-fatal
    }
  }

  if (cashAcctPairs.length === 0 && Array.isArray(trackedAccountNames) && trackedAccountNames.length > 0) {
    cashAcctPairs = trackedAccountNames
      .map((n) => ({ name: String(n || "").trim(), id: "" }))
      .filter((p) => p.name);
  }

  const pulseSaved = await loadPulseSavedClosingBalance_(resolvedClientName, sbCtx, cleanMonthKey);

  let auth = null;
  try {
    auth = await resolveAccountingToolAuth(resolvedClientName, effectiveMasterId);
  } catch {
    auth = null;
  }

  if (!auth?.tool) {
    const basePayload = {
      clientId: resolvedClientId,
      clientName: resolvedClientName,
      monthKey: cleanMonthKey,
      asOfLabel: bounds.asOfLabel,
      monthLabel: bounds.monthLabel,
      accountingTool: "None",
      currencySymbol,
      status: "no_integration",
      reconStatus: "no_integration",
      accounts: [],
      statementTotal: 0,
      ledgerTotal: 0,
      unreconciledTotal: 0,
      suggestedTotal: 0,
      unreconciledCount: 0,
      unreconciledAbsTotal: 0,
      unreconciledNetTotal: 0,
      unreconciledItems: [],
      unreconciledItemsTruncated: false,
      hasPulseClosingBalance: pulseSaved.hasPulseClosingBalance,
      pulseClosingTotal: pulseSaved.pulseClosingTotal,
      pulseAccounts: Array.isArray(pulseSaved.pulseAccounts) ? pulseSaved.pulseAccounts : [],
      pulseBalanceSource: pulseSaved.pulseBalanceSource,
      pulseBalanceUpdatedAt: pulseSaved.pulseBalanceUpdatedAt,
      bankVsLedgerDiff: null,
      hasBankVsLedgerDiff: false,
      lockDate: null,
      periodLockDate: null,
      endOfYearLockDate: null,
      isLockedForMonth: false,
      qbBreakdown: null,
      warnings: [],
      checkedAt: new Date().toISOString(),
      note: "No accounting integration connected.",
      fromCache: false,
    };
    return basePayload;
  }

  const nonCashIds = new Set(nonCashAcctPairs.map((p) => p.id.toLowerCase()).filter(Boolean));
  const nonCashNames = new Set(nonCashAcctPairs.map((p) => normalizeStr_(p.name)).filter(Boolean));
  const taxReserveIds = new Set(taxReserveAcctPairs.map((p) => p.id.toLowerCase()).filter(Boolean));
  const taxReserveNames = new Set(taxReserveAcctPairs.map((p) => normalizeStr_(p.name)).filter(Boolean));
  const savingsIds = new Set(cashAcctPairs.filter((p) => p.accountRole === "savings").map((p) => p.id.toLowerCase()).filter(Boolean));
  const savingsNames = new Set(cashAcctPairs.filter((p) => p.accountRole === "savings").map((p) => normalizeStr_(p.name)).filter(Boolean));
  const cashIds = new Set(cashAcctPairs.map((p) => p.id.toLowerCase()).filter(Boolean));
  const cashNames = new Set(cashAcctPairs.map((p) => normalizeStr_(p.name)).filter(Boolean));

  const isTaxReserveAccount = (acc) => {
    const idL = String(acc.accountId || "").trim().toLowerCase();
    const nameN = normalizeStr_(acc.accountName);
    return Boolean((idL && taxReserveIds.has(idL)) || (nameN && taxReserveNames.has(nameN)));
  };

  const resolveAccountRoleTag = (acc) => {
    if (isTaxReserveAccount(acc)) return "tax_reserve";
    const idL = String(acc.accountId || "").trim().toLowerCase();
    const nameN = normalizeStr_(acc.accountName);
    if ((idL && savingsIds.has(idL)) || (nameN && savingsNames.has(nameN))) return "savings";
    return "operating";
  };

  const isAccountIncludedByDefault = (acc) => {
    const idL = String(acc.accountId || "").trim().toLowerCase();
    const nameN = normalizeStr_(acc.accountName);
    if ((idL && nonCashIds.has(idL)) || (nameN && nonCashNames.has(nameN))) return false;
    if (isTaxReserveAccount(acc)) return false;
    if (cashIds.size > 0 || cashNames.size > 0) {
      return (idL && cashIds.has(idL)) || (nameN && cashNames.has(nameN));
    }
    return true;
  };

  let accounts = [];
  let allUnreconciledItems = [];
  let lockDate = null;
  let periodLockDate = null;
  let endOfYearLockDate = null;
  let qbBreakdown = null;
  const warnings = [];
  let integrationNote = "";

  const runXeroFetch = async (activeAuth) => {
    const [bankAccountsMeta, rep, lockInfo] = await Promise.all([
      fetchXeroBankAccounts(activeAuth.accessToken, activeAuth.tenantId).catch(() => []),
      fetchXeroBankSummaryReport({
        accessToken: activeAuth.accessToken,
        tenantId: activeAuth.tenantId,
        fromDate: bounds.fromDate,
        toDate: bounds.toDate,
      }),
      fetchXeroOrganisationLockDates(activeAuth.accessToken, activeAuth.tenantId).catch(() => ({
        periodLockDate: null,
        endOfYearLockDate: null,
        effectiveLockDate: null,
      })),
    ]);

    const parsed = parseXeroBankSummaryReport(rep);
    const mappedAccounts = parsed.map((a) => {
      const metaMatch = bankAccountsMeta.find(
        (m) =>
          (a.accountId && m.id === a.accountId) ||
          normalizeStr_(m.name) === normalizeStr_(a.accountName)
      );
      const isArchived = String(metaMatch?.status || "").toUpperCase() === "ARCHIVED";
      const included = !isArchived && isAccountIncludedByDefault(a);
      return {
        accountId: a.accountId || metaMatch?.id || normalizeStr_(a.accountName),
        accountName: a.accountName,
        statementBalance: a.statementBalance,
        closingXeroBalance: a.closingXeroBalance,
        difference: a.difference,
        hasStatementBalance: a.hasStatementBalance,
        isReconciled: a.isReconciled,
        included,
        accountRole: resolveAccountRoleTag(a),
      };
    });

    const unreconRes = await fetchXeroUnreconciledLedgerItems({
      accessToken: activeAuth.accessToken,
      tenantId: activeAuth.tenantId,
      startDate: bounds.fromDate,
      endDate: bounds.toDate,
      accountsMeta: bankAccountsMeta,
    });

    return {
      mappedAccounts,
      lockInfo,
      unreconItems: unreconRes.items || [],
      unreconWarnings: unreconRes.warnings || [],
    };
  };

  const runQuickBooksFetch = async (activeAuth) => {
    const safeRealmId = assertValidQBRealmId(activeAuth.realmId);
    const bsUrl =
      `https://quickbooks.api.intuit.com/v3/company/${encodeURIComponent(safeRealmId)}/reports/BalanceSheet` +
      `?start_date=${encodeURIComponent(bounds.fromDate)}&end_date=${encodeURIComponent(bounds.toDate)}&minorversion=73`;

    const [bsRes, lockInfo] = await Promise.all([
      fetchQuickBooksWithRetry_(
        bsUrl,
        {
          method: "GET",
          headers: { Authorization: `Bearer ${activeAuth.accessToken}`, Accept: "application/json" },
        },
        { label: "QB BankRecon BalanceSheet", maxRetries: 2 }
      ),
      fetchQuickBooksPreferencesLockDate(activeAuth.accessToken, safeRealmId).catch(() => ({
        bookCloseDate: null,
      })),
    ]);

    if (bsRes.status === 401) {
      throw new Error("QuickBooks API error (401): Unauthorized");
    }
    if (!bsRes.ok) {
      throw new Error(`QuickBooks returned status ${bsRes.status}.`);
    }

    const bsJson = bsRes.json;
    const parsed = parseQuickBooksBalanceSheetBankAccounts(bsJson);
    const mappedAccounts = parsed.map((a) => ({
      ...a,
      included: isAccountIncludedByDefault(a),
      accountRole: resolveAccountRoleTag(a),
    }));

    const activeQbAccounts = mappedAccounts.filter((a) => a.included);
    const qbRecon = activeQbAccounts.length > 0
      ? await fetchQuickBooksBankReconciliation({
          accessToken: activeAuth.accessToken,
          realmId: safeRealmId,
          accounts: activeQbAccounts,
          startDate: bounds.fromDate,
          endDate: bounds.toDate,
        })
      : { byAccountId: {}, items: [], qbBreakdown: null, warnings: [] };

    return {
      mappedAccounts,
      lockInfo,
      qbRecon,
    };
  };

  const runFreeAgentFetch = async (activeAuth) => {
    const [{ accounts: faAccounts, unreconItems }, bsRes] = await Promise.all([
      fetchFreeAgentUnexplainedBankItems_({
        accessToken: activeAuth.accessToken,
        toDate: bounds.toDate,
      }),
      fetchFreeAgentWithRetry_(
        `/accounting/balance_sheet?as_at_date=${encodeURIComponent(bounds.toDate)}`,
        {
          method: "GET",
          headers: { Authorization: `Bearer ${activeAuth.accessToken}` },
        },
        { label: "FreeAgent BankRecon BalanceSheet", maxRetries: 2 }
      ).catch(() => null),
    ]);

    const bsBalancesByName = new Map();
    const bsBalancesByCode = new Map();
    if (bsRes?.ok && bsRes?.json?.balance_sheet) {
      const bs = bsRes.json.balance_sheet;
      const assetRows = [
        ...(Array.isArray(bs.current_assets?.accounts) ? bs.current_assets.accounts : []),
        ...(Array.isArray(bs.current_liabilities?.accounts) ? bs.current_liabilities.accounts : []),
      ];
      for (const row of assetRows) {
        const nomCode = String(row?.nominal_code || "").trim();
        if (!/^750(?:-|$)/.test(nomCode)) continue;
        const val = Number(row?.total_debit_value);
        if (!Number.isFinite(val)) continue;
        bsBalancesByCode.set(nomCode, round2_(val));
        const nmKey = normalizeStr_(row?.name || "");
        if (nmKey) bsBalancesByName.set(nmKey, round2_(val));
      }
    }

    const todayYmd = new Date().toISOString().slice(0, 10);
    const isCurrentOrFutureBound = Boolean(bounds.toDate && bounds.toDate >= todayYmd);
    const mappedAccounts = (faAccounts || []).map((meta) => {
      const codeKey = String(meta?.code || "").trim();
      const nameKey = normalizeStr_(meta?.name || "");
      const hasBsBal =
        (codeKey && bsBalancesByCode.has(codeKey)) ||
        (nameKey && bsBalancesByName.has(nameKey));
      const bsBal = codeKey && bsBalancesByCode.has(codeKey)
        ? bsBalancesByCode.get(codeKey)
        : (nameKey && bsBalancesByName.has(nameKey) ? bsBalancesByName.get(nameKey) : null);
      const closingBalance = hasBsBal
        ? round2_(bsBal)
        : (isCurrentOrFutureBound && Number.isFinite(Number(meta?.currentBalance)) ? round2_(Number(meta.currentBalance)) : null);
      const ledgerUnavailable = !hasBsBal && closingBalance === null;
      const isArchived = String(meta?.status || "").toUpperCase() === "ARCHIVED";
      const row = {
        accountId: String(meta?.id || "").trim() || nameKey,
        accountName: String(meta?.name || "").trim(),
      };
      const included = !isArchived && isAccountIncludedByDefault(row);
      return {
        accountId: row.accountId,
        accountName: row.accountName,
        statementBalance: null,
        closingXeroBalance: closingBalance,
        ...(ledgerUnavailable ? { ledgerUnavailable: true } : {}),
        difference: 0,
        hasStatementBalance: false,
        isReconciled: true,
        included,
        accountRole: resolveAccountRoleTag(row),
      };
    });

    return {
      mappedAccounts,
      unreconItems: unreconItems || [],
    };
  };

  const runSageFetch = async (activeAuth) => {
    const bizId = activeAuth.businessId || activeAuth.tenantId || "";
    const fetchAllSageTbPages_ = async () => {
      const allItems = [];
      for (let page = 1; page <= 25; page++) {
        const res = await fetchSageWithRetry_(
          `/trial_balance?from_date=1900-01-01&to_date=${encodeURIComponent(bounds.toDate)}&items_per_page=200&page=${page}`,
          { method: "GET", headers: { Authorization: `Bearer ${activeAuth.accessToken}` } },
          { businessId: bizId, label: `Sage BankRecon TrialBalance p${page}`, maxRetries: 2 }
        );
        if (res?.status === 401 || res?.status === 403) {
          const authErr = new Error(`Sage TrialBalance unauthorized (${res.status})`);
          authErr.status = res.status;
          throw authErr;
        }
        if (!res?.ok) break;
        const pageItems = extractSageTrialBalanceItems_(res.json);
        if (!Array.isArray(pageItems) || pageItems.length === 0) break;
        allItems.push(...pageItems);
        const total = Number(res.json?.$total);
        const hasNext = Boolean(res.json?.$next);
        if (!hasNext && (!Number.isFinite(total) || allItems.length >= total)) break;
        if (pageItems.length < 200 && !hasNext) break;
      }
      return allItems;
    };
    const [{ accounts: sageAccounts, unreconItems }, tbItems] = await Promise.all([
      fetchSageUnreconciledBankItems_({
        accessToken: activeAuth.accessToken,
        businessId: bizId,
        toDate: bounds.toDate,
      }),
      fetchAllSageTbPages_().catch((tbErr) => {
        if (tbErr?.status === 401 || tbErr?.status === 403) throw tbErr;
        return [];
      }),
    ]);

    const tbById = new Map();
    const tbByCode = new Map();
    for (const ln of tbItems || []) {
      const closeD = Number(ln?.closing_balance?.debit ?? ln?.debit ?? 0) || 0;
      const closeC = Number(ln?.closing_balance?.credit ?? ln?.credit ?? 0) || 0;
      const net = round2_(closeD - closeC);
      const idKey = String(ln?.id || ln?.ledger_account?.id || "").trim();
      const codeKey = String(ln?.nominal_code ?? "").trim();
      if (idKey) tbById.set(idKey, net);
      if (codeKey) tbByCode.set(codeKey, net);
    }

    const todayYmd = new Date().toISOString().slice(0, 10);
    const isCurrentOrFutureBound = Boolean(bounds.toDate && bounds.toDate >= todayYmd);
    const mappedAccounts = (sageAccounts || []).map((meta) => {
      const lid = String(meta?.ledgerAccountId || "").trim();
      const codeKey = String(meta?.code || "").trim();
      const hasTb = (lid && tbById.has(lid)) || (codeKey && tbByCode.has(codeKey));
      const tbBal = lid && tbById.has(lid) ? tbById.get(lid) : (codeKey && tbByCode.has(codeKey) ? tbByCode.get(codeKey) : null);
      const closingBalance = hasTb
        ? round2_(tbBal)
        : (isCurrentOrFutureBound && Number.isFinite(Number(meta?.currentBalance)) ? round2_(Number(meta.currentBalance)) : null);
      const ledgerUnavailable = !hasTb && closingBalance === null;
      const isArchived = String(meta?.status || "").toUpperCase() === "ARCHIVED";
      const row = {
        accountId: String(meta?.id || "").trim() || normalizeStr_(meta?.name || ""),
        accountName: String(meta?.name || "").trim(),
      };
      return {
        accountId: row.accountId,
        accountName: row.accountName,
        statementBalance: null,
        closingXeroBalance: closingBalance,
        ...(ledgerUnavailable ? { ledgerUnavailable: true } : {}),
        difference: 0,
        hasStatementBalance: false,
        isReconciled: true,
        included: !isArchived && isAccountIncludedByDefault(row),
        accountRole: resolveAccountRoleTag(row),
      };
    });

    return { mappedAccounts, unreconItems: unreconItems || [] };
  };

  if (auth.tool === "Xero") {
    try {
      let xeroData;
      try {
        xeroData = await runXeroFetch(auth);
      } catch (err) {
        if (String(err?.message || "").includes("401")) {
          const freshAuth = await refreshAuthTokenOn401_(auth, resolvedClientName, effectiveMasterId);
          xeroData = await runXeroFetch(freshAuth);
        } else {
          throw err;
        }
      }

      accounts = xeroData.mappedAccounts;
      periodLockDate = xeroData.lockInfo?.periodLockDate || null;
      endOfYearLockDate = xeroData.lockInfo?.endOfYearLockDate || null;
      lockDate = xeroData.lockInfo?.effectiveLockDate || null;
      warnings.push(...(xeroData.unreconWarnings || []));

      const includedIds = new Set(
        accounts.filter((a) => a.included && a.accountId).map((a) => String(a.accountId).toLowerCase())
      );
      const includedNames = new Set(
        accounts.filter((a) => a.included && a.accountName).map((a) => normalizeStr_(a.accountName))
      );

      allUnreconciledItems = (xeroData.unreconItems || []).filter((it) => {
        if (includedIds.size === 0 && includedNames.size === 0) return true;
        const idL = String(it.accountId || "").trim().toLowerCase();
        const nmN = normalizeStr_(it.accountName);
        return (idL && includedIds.has(idL)) || (nmN && includedNames.has(nmN));
      });
    } catch (err) {
      integrationNote = err?.message || "Could not fetch Xero reconciliation status.";
    }
  } else if (auth.tool === "QuickBooks") {
    try {
      let qbData;
      try {
        qbData = await runQuickBooksFetch(auth);
      } catch (err) {
        if (String(err?.message || "").includes("401")) {
          const freshAuth = await refreshAuthTokenOn401_(auth, resolvedClientName, effectiveMasterId);
          qbData = await runQuickBooksFetch(freshAuth);
        } else {
          throw err;
        }
      }

      accounts = qbData.mappedAccounts;
      lockDate = qbData.lockInfo?.bookCloseDate || null;
      qbBreakdown = qbData.qbRecon?.qbBreakdown || null;
      warnings.push(...(qbData.qbRecon?.warnings || []));
      allUnreconciledItems = qbData.qbRecon?.items || [];

      const byAccountId = qbData.qbRecon?.byAccountId || {};
      accounts = accounts.map((acc) => {
        const rec = byAccountId[String(acc.accountId || "").trim()] || null;
        if (!rec) return acc;
        return {
          ...acc,
          qbUnclearedCount: rec.unclearedCount,
          qbClearedCount: rec.clearedCount,
          qbReconciledCount: rec.reconciledCount,
          qbTotalTxnCount: rec.totalTxnCount,
        };
      });
    } catch (err) {
      integrationNote = err?.message || "Could not fetch QuickBooks reconciliation status.";
    }
  } else if (auth.tool === "FreeAgent") {
    try {
      let faData;
      try {
        faData = await runFreeAgentFetch(auth);
      } catch (err) {
        if (String(err?.message || "").includes("401")) {
          const freshAuth = await refreshAuthTokenOn401_(auth, resolvedClientName, effectiveMasterId);
          faData = await runFreeAgentFetch(freshAuth);
        } else {
          throw err;
        }
      }

      accounts = faData.mappedAccounts;
      const includedIds = new Set(
        accounts.filter((a) => a.included && a.accountId).map((a) => String(a.accountId).toLowerCase())
      );
      const includedNames = new Set(
        accounts.filter((a) => a.included && a.accountName).map((a) => normalizeStr_(a.accountName))
      );

      allUnreconciledItems = (faData.unreconItems || []).filter((it) => {
        if (includedIds.size === 0 && includedNames.size === 0) return true;
        const idL = String(it.accountId || "").trim().toLowerCase();
        const nmN = normalizeStr_(it.accountName);
        return (idL && includedIds.has(idL)) || (nmN && includedNames.has(nmN));
      });
    } catch (err) {
      integrationNote = err?.message || "Could not fetch FreeAgent reconciliation status.";
    }
  } else if (auth.tool === "Sage") {
    try {
      let sageData;
      try {
        sageData = await runSageFetch(auth);
      } catch (err) {
        if (String(err?.message || "").includes("401")) {
          const freshAuth = await refreshAuthTokenOn401_(auth, resolvedClientName, effectiveMasterId);
          sageData = await runSageFetch(freshAuth);
        } else {
          throw err;
        }
      }

      accounts = sageData.mappedAccounts;
      const includedIds = new Set(
        accounts.filter((a) => a.included && a.accountId).map((a) => String(a.accountId).toLowerCase())
      );
      const includedNames = new Set(
        accounts.filter((a) => a.included && a.accountName).map((a) => normalizeStr_(a.accountName))
      );
      allUnreconciledItems = (sageData.unreconItems || []).filter((it) => {
        if (includedIds.size === 0 && includedNames.size === 0) return true;
        const idL = String(it.accountId || "").trim().toLowerCase();
        const nmN = normalizeStr_(it.accountName);
        return (idL && includedIds.has(idL)) || (nmN && includedNames.has(nmN));
      });
    } catch (err) {
      integrationNote = err?.message || "Could not fetch Sage reconciliation status.";
    }
  }

  // Enrich each account with per-account unreconciled counts/totals & Pulse closing comparison
  // Match by authoritative Xero/QB accountId first, with legacy blank-ID name/core/single-account fallback.
  const pulseRec = reconcileConfiguredAndSavedBankAccounts({
    configuredAccounts: accounts.map((acc) => ({
      name: acc.accountName,
      accountId: acc.accountId || "",
      accountRole: acc.accountRole || "operating",
    })),
    savedAccounts: pulseSaved.pulseAccounts || [],
  });
  accounts = accounts.map((acc, idx) => {
    const idL = String(acc.accountId || "").trim().toLowerCase();
    const nmN = normalizeStr_(acc.accountName);
    const matchingItems = allUnreconciledItems.filter((it) => {
      const itId = String(it.accountId || "").trim().toLowerCase();
      const itNm = normalizeStr_(it.accountName);
      if (idL && itId) return idL === itId;
      return Boolean(nmN && itNm && nmN === itNm);
    });
    const accUnreconCount = matchingItems.length;
    const accUnreconAbs = round2_(matchingItems.reduce((s, it) => s + Math.abs(Number(it.amount) || 0), 0));
    const accUnreconNet = round2_(matchingItems.reduce((s, it) => s + (Number(it.signedAmount) || 0), 0));
    const matchedPulseRow = pulseRec.matchedByConfigIndex?.[idx] || null;
    const pulseBal = matchedPulseRow?.hasSavedAmount && matchedPulseRow.amount !== null
      ? round2_(Number(matchedPulseRow.amount))
      : matchPulseAccountBalance_(acc, pulseSaved.pulseAccounts);
    const accDiff = pulseBal !== null ? round2_(pulseBal - Number(acc.closingXeroBalance || 0)) : null;

    return {
      ...acc,
      unreconciledCount: accUnreconCount,
      unreconciledAbsTotal: accUnreconAbs,
      unreconciledNetTotal: accUnreconNet,
      pulseBalance: pulseBal,
      bankVsLedgerDiff: accDiff,
    };
  });

  const activeAccounts = accounts.filter((a) => a.included);
  const hasAnyStatement = activeAccounts.some((a) => a.hasStatementBalance);
  const statementTotal = round2_(
    activeAccounts.reduce(
      (s, a) => s + (a.hasStatementBalance ? Number(a.statementBalance || 0) : Number(a.closingXeroBalance || 0)),
      0
    )
  );
  const ledgerTotal = round2_(
    activeAccounts.reduce((s, a) => s + Number(a.closingXeroBalance || 0), 0)
  );
  const suggestedTotal = auth.tool === "Xero" && hasAnyStatement ? statementTotal : ledgerTotal;
  const isLockedForMonth = Boolean(lockDate && lockDate >= bounds.toDate);

  const effectiveNote = integrationNote || (activeAccounts.length === 0 ? "No active bank accounts matched configuration." : "");

  const classification = classifyBankReconciliationStatus({
    accountingTool: auth.tool,
    activeAccounts,
    hasPulseClosingBalance: pulseSaved.hasPulseClosingBalance,
    pulseClosingTotal: pulseSaved.pulseClosingTotal,
    ledgerTotal,
    unreconciledItems: allUnreconciledItems,
    isLockedForMonth,
    hasStatementBalance: hasAnyStatement,
    statementTotal,
    integrationNote: effectiveNote,
  });

  const unreconciledTotal = classification.hasBankVsLedgerDiff && classification.bankVsLedgerDiff !== null
    ? classification.bankVsLedgerDiff
    : (classification.unreconciledCount > 0 ? classification.unreconciledAbsTotal : 0);

  const unreconciledItemsTruncated = allUnreconciledItems.length > MAX_UNRECONCILED_ITEMS_RETURNED;
  const cappedItems = unreconciledItemsTruncated
    ? allUnreconciledItems.slice(0, MAX_UNRECONCILED_ITEMS_RETURNED)
    : allUnreconciledItems;

  const statusSummary = buildStatusSummaryText_({
    reconStatus: classification.reconStatus,
    accountingTool: auth.tool,
    asOfLabel: bounds.asOfLabel,
    currencySymbol,
    unreconciledCount: classification.unreconciledCount,
    unreconciledAbsTotal: classification.unreconciledAbsTotal,
    hasPulseClosingBalance: classification.hasPulseClosingBalance,
    bankVsLedgerDiff: classification.bankVsLedgerDiff,
    hasBankVsLedgerDiff: classification.hasBankVsLedgerDiff,
    isLockedForMonth,
    integrationNote: effectiveNote,
  });

  const payload = {
    clientId: resolvedClientId,
    clientName: resolvedClientName,
    monthKey: cleanMonthKey,
    asOfLabel: bounds.asOfLabel,
    monthLabel: bounds.monthLabel,
    accountingTool: auth.tool,
    currencySymbol,
    status: classification.reconStatus,
    reconStatus: classification.reconStatus,
    accounts,
    statementTotal,
    ledgerTotal,
    unreconciledTotal,
    suggestedTotal,
    unreconciledCount: classification.unreconciledCount,
    unreconciledAbsTotal: classification.unreconciledAbsTotal,
    unreconciledNetTotal: classification.unreconciledNetTotal,
    hasUnreconciledLedgerItems: classification.hasUnreconciledLedgerItems,
    unreconciledItems: cappedItems,
    unreconciledItemsTruncated,
    hasPulseClosingBalance: classification.hasPulseClosingBalance,
    pulseClosingTotal: classification.pulseClosingTotal,
    pulseAccounts: Array.isArray(pulseSaved.pulseAccounts) ? pulseSaved.pulseAccounts : [],
    pulseBalanceSource: pulseSaved.pulseBalanceSource,
    pulseBalanceUpdatedAt: pulseSaved.pulseBalanceUpdatedAt,
    bankVsLedgerDiff: classification.bankVsLedgerDiff,
    hasBankVsLedgerDiff: classification.hasBankVsLedgerDiff,
    lockDate,
    periodLockDate,
    endOfYearLockDate,
    isLockedForMonth,
    qbBreakdown,
    warnings,
    statusSummary,
    checkedAt: new Date().toISOString(),
    note: effectiveNote,
    fromCache: false,
  };

  if (cacheKey && classification.reconStatus !== "error") {
    _reconStatusCache.set(cacheKey, {
      cachedAt: Date.now(),
      payload,
    });
  }

  return cloneReconPayload_(payload);
}
