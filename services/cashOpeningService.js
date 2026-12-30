/**
 * ============================================================================
 * CASH OPENING FIGURE SERVICE (services/cashOpeningService.js)
 * ============================================================================
 *
 * Automatically detects month-end bank balances for the previous and current
 * calendar months' opening figures (handling Xero Statement vs Ledger balance
 * for unreconciled items, and QuickBooks Balance Sheet cash accounts), and
 * writes confirmed figures directly into Client!Cash Row 36 (Actual closing balance).
 */

import {
  getSheetsClient,
  withRetry,
  extractSheetIdFromUrl,
  colIndexToLetter,
} from "./sheetsClient.js";
import { unwrapSheetId } from "./sheetTokenService.js";
import { resolveAccountingToolAuth } from "./accountingSuggestionsService.js";
import {
  fetchXeroBankAccounts,
  fetchXeroBankSummaryReport,
  parseXeroBankSummaryReport,
} from "./xeroService.js";
import {
  assertValidQBRealmId,
  fetchQuickBooksBankAccounts,
  parseQuickBooksBalanceSheetBankAccounts,
} from "./quickbooksService.js";
import { fetchQuickBooksWithRetry_ } from "./nativeConnectorUtils.js";
import { fetchFreeAgentBankAccounts, fetchFreeAgentWithRetry_ } from "./freeagentService.js";
import { extractSageTrialBalanceItems_, fetchSageBankAccounts, fetchSageWithRetry_ } from "./sageService.js";
import { fetchClientBankReconciliationStatus } from "./bankReconciliationStatusService.js";
import { parseYear0Date, parseYear0Number } from "./year0SetupService.js";
import { parseHeaderMonthMeta_ } from "./salariesService.js";
import { invalidatePmaClientCache } from "./cacheService.js";
import {
  flushImmediateAndScheduleBackgroundClientRecomputes,
  resolveClientSheetIdFromMaster,
  resolveSupabaseSheetContext,
} from "./masterEngineService.js";
import { logPmaActivity } from "./pmaLogger.js";
import { sanitizeFormulaInput } from "./userPermissions.js";
import { redisClient } from "./redisClient.js";
import { getSettingsRedisKey } from "./clientSettingsService.js";
import {
  saveClientCashBankBreakdownMonth,
  deleteClientCashBankBreakdownMonth,
  sanitizeBreakdownAccounts,
  buildRow36FormulaFromAccounts,
} from "./cashBankBreakdownService.js";
import { getSupabaseAdmin, isSupabaseConfigured } from "./supabaseClient.js";
import { invalidateTenantKeyInfoCache, loadTenantKeyInfo, upsertTenantKeyInfo } from "./tenantKeyInfoService.js";
import {
  invalidateClientRelationalReconCache,
  syncBankAccountsToReconKeyInfoGrid,
} from "./relationalReconService.js";
import { loadRelationalFinancialGrids } from "./relationalFinancialViewHelper.js";
import { isDirectRelationalWriteEnabled, saveCashBatchDirect } from "./relationalWorkspaceService.js";
import { syncEomCachedBankAccountsForClient } from "./eomToolsCore.js";
import { resolveOperatingCashAccounts } from "../utils/cashflowHorizonAndBasisHelper.js";
import { enrichAccountingBankAccounts } from "./bankAccountsEnrichmentService.js";

const SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function resolveCleanId(rawId) {
  if (!rawId) return "";
  const unwrapped = unwrapSheetId(String(rawId).trim());
  return extractSheetIdFromUrl(unwrapped) || unwrapped;
}

function monthKeyFromDate(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

function shortMonthLabel(d) {
  return `${SHORT_MONTHS[d.getMonth()]} ${String(d.getFullYear()).slice(-2)}`;
}

function lastDayStr(d) {
  const last = new Date(d.getFullYear(), d.getMonth() + 1, 0);
  return {
    fromDate: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-01`,
    toDate: `${last.getFullYear()}-${String(last.getMonth() + 1).padStart(2, "0")}-${String(last.getDate()).padStart(2, "0")}`,
    asOfLabel: `${last.getDate()} ${SHORT_MONTHS[last.getMonth()]} ${last.getFullYear()}`,
  };
}

function normalizeStr(s) {
  return String(s || "").trim().toLowerCase().replace(/[^a-z0-9]/g, "");
}

export { parseQuickBooksBalanceSheetBankAccounts };

/**
 * Fetches closing bank balances for a single client and calendar month (`YYYY-MM`)
 * from Xero or QuickBooks along with Option 1 reconciliation status, unreconciled
 * ledger items, lock dates, and Pulse closing balance comparison.
 */
export async function fetchAccountingBankBalancesForMonth({
  clientId = "",
  clientName = "",
  masterSheetId = "",
  monthKey = "",
  forceRefresh = false,
}) {
  return fetchClientBankReconciliationStatus({
    clientId,
    clientName,
    masterSheetId,
    monthKey,
    forceRefresh,
  });
}

/**
 * Detects Cash opening balances for the previous and current calendar months
 * (mapped to their prior month's Row 36 Actual closing balance cell on Client!Cash).
 */
export async function detectCashOpeningBalances({ clientName, masterSheetId }) {
  const cleanMasterId = resolveCleanId(masterSheetId);
  if (!cleanMasterId) throw new Error("Master workspace ID is required.");

  const sbCtx = await resolveSupabaseSheetContext({
    spreadsheetId: cleanMasterId,
    clientName: clientName || "",
  }).catch(() => null);
  const usePureRelReads = Boolean(
    sbCtx?.clientId &&
    (sbCtx.phase9CalcMode === "pure_relational" ||
      sbCtx.gridStorageRetired ||
      (sbCtx.inputsReadMode === "relational" && sbCtx.financialsReadMode === "relational"))
  );

  let startDate = null;
  let currency = "GBP";
  let cleanClientId = sbCtx?.clientSheetId ? resolveCleanId(sbCtx.clientSheetId) : "";
  let cashAcctPairs = [];
  let taxReserveAcctPairs = [];
  let nonCashAcctPairs = [];
  let isTransfersMode = false;
  let cashHdrRow = [];
  let cashRow4 = [];
  let cashRow36 = [];

  if (usePureRelReads) {
    const sb = isSupabaseConfigured() ? getSupabaseAdmin() : null;
    const [tki, finRes, adjRows] = await Promise.all([
      loadTenantKeyInfo(sbCtx.clientId),
      loadRelationalFinancialGrids(sbCtx, ["Cash"]),
      sb
        ? sb
            .from("pulse_cash_adjustments")
            .select("sheet_row_num, sheet_col_idx, period_ym, raw_value, numeric_value, formula")
            .eq("client_id", sbCtx.clientId)
            .in("sheet_row_num", [4, 36])
            .then((r) => (r.error ? [] : r.data || []))
        : Promise.resolve([]),
    ]);

    startDate = parseYear0Date(tki?.fy_start_date);
    currency = String(tki?.primary_currency || "GBP").trim() || "GBP";
    isTransfersMode = String(tki?.tax_payment_method || "Standard").trim().toLowerCase().startsWith("transfer");
    if (!cleanClientId) cleanClientId = `sb-client-${sbCtx.normalizedKey || sbCtx.clientId}`;

    cashAcctPairs = (Array.isArray(tki?.bank_account_details) ? tki.bank_account_details : [])
      .map((a) => ({ name: String(a?.name || "").trim(), id: String(a?.id || "").trim(), accountRole: String(a?.accountRole || "").trim().toLowerCase() }))
      .filter((p) => (p.name || p.id) && p.accountRole !== "tax_reserve");
    taxReserveAcctPairs = (Array.isArray(tki?.key_info_extra?.trackedTaxReserveAccounts) ? tki.key_info_extra.trackedTaxReserveAccounts : [])
      .map((a) => ({ name: String(a?.name || "").trim(), id: String(a?.id || "").trim(), accountRole: "tax_reserve" }))
      .filter((p) => p.name || p.id);
    nonCashAcctPairs = (Array.isArray(tki?.tracked_non_cash_accounts) ? tki.tracked_non_cash_accounts : [])
      .map((a) => ({ name: String(a?.name || "").trim(), id: String(a?.id || "").trim() }))
      .filter((p) => p.name || p.id);

    const cashValues = Array.isArray(finRes?.tabs?.Cash?.values) ? finRes.tabs.Cash.values : [];
    cashHdrRow = Array.isArray(cashValues[0]) ? [...cashValues[0]] : [];
    if (!cashHdrRow.slice(1).some((v) => String(v || "").trim())) {
      const fyMonths = tki?.fyCalendar?.months || tki?.bridgeFyCalendar?.months || [];
      cashHdrRow = [""];
      for (let m = 0; m < Math.min(260, fyMonths.length); m++) {
        cashHdrRow[1 + m] = fyMonths[m]?.label || fyMonths[m]?.ym || "";
      }
    }
    cashRow4 = Array.isArray(cashValues[3]) ? [...cashValues[3]] : [];
    cashRow36 = Array.isArray(cashValues[35]) ? [...cashValues[35]] : [];
    const ymToCol = new Map();
    for (let c = 1; c < cashHdrRow.length && c <= 260; c++) {
      const parsed = parseHeaderMonthMeta_(cashHdrRow[c]);
      if (parsed) ymToCol.set(monthKeyFromDate(new Date(parsed.year, parsed.monthIdx, 1)), c);
    }
    for (const adj of adjRows || []) {
      const rn = Number(adj.sheet_row_num);
      const rawYm = String(adj.period_ym || "").trim();
      const hasValidYm = /^\d{4}-\d{2}$/.test(rawYm);
      if (hasValidYm && !ymToCol.has(rawYm)) continue;
      const col = hasValidYm
        ? ymToCol.get(rawYm)
        : Number(adj.sheet_col_idx);
      if (!Number.isInteger(col) || col < 1 || col > 260) continue;
      const val = adj.numeric_value ?? adj.raw_value;
      if (val === null || val === undefined || val === "") continue;
      if (rn === 4) cashRow4[col] = val;
      if (rn === 36) cashRow36[col] = val;
    }
  } else {
    const sheets = await getSheetsClient();
    const kiResp = await withRetry(() =>
      sheets.spreadsheets.values.batchGet({
        spreadsheetId: cleanMasterId,
        ranges: [
          "KeyInfo!B2",
          "KeyInfo!B17",
          "KeyInfo!X28",
          "KeyInfo!H12:I21",
          "KeyInfo!H23:I29",
        ],
        valueRenderOption: "UNFORMATTED_VALUE",
      })
    );
    const vr = kiResp.data?.valueRanges || [];
    startDate = parseYear0Date(vr[0]?.values?.[0]?.[0]);
    currency = String(vr[1]?.values?.[0]?.[0] || "GBP").trim() || "GBP";
    cleanClientId = await resolveClientSheetIdFromMaster({
      clientName,
      masterSheetId: cleanMasterId,
      rawKeyInfoX28: vr[2]?.values?.[0]?.[0] || "",
    });
    if (!cleanClientId) throw new Error("Client workspace sheet ID is not configured.");

    cashAcctPairs = (vr[3]?.values || [])
      .map((r) => ({ name: String(r?.[0] || "").trim(), id: String(r?.[1] || "").trim() }))
      .filter((p) => p.name || p.id);
    nonCashAcctPairs = (vr[4]?.values || [])
      .map((r) => ({ name: String(r?.[0] || "").trim(), id: String(r?.[1] || "").trim() }))
      .filter((p) => p.name || p.id);

    // Read Client!Cash headers (Row 1), Opening row (Row 4), and Actual closing row (Row 36)
    const cashResp = await withRetry(() =>
      sheets.spreadsheets.values.batchGet({
        spreadsheetId: cleanClientId,
        ranges: ["Cash!A1:AK1", "Cash!A4:AK4", "Cash!A36:AK36"],
        valueRenderOption: "UNFORMATTED_VALUE",
      })
    );
    cashHdrRow = cashResp.data?.valueRanges?.[0]?.values?.[0] || [];
    cashRow4 = cashResp.data?.valueRanges?.[1]?.values?.[0] || [];
    cashRow36 = cashResp.data?.valueRanges?.[2]?.values?.[0] || [];
  }

  const cashColsByKey = new Map();
  for (let c = 1; c < cashHdrRow.length; c++) {
    const parsed = parseHeaderMonthMeta_(cashHdrRow[c]);
    if (!parsed) continue;
    const dObj = new Date(parsed.year, parsed.monthIdx, 1);
    cashColsByKey.set(monthKeyFromDate(dObj), {
      col0: c,
      colLetter: colIndexToLetter(c + 1),
      monthKey: monthKeyFromDate(dObj),
      shortLabel: shortMonthLabel(dObj),
      dateObj: dObj,
      existingRow4: cashRow4[c] === "" || cashRow4[c] === undefined ? null : round2(parseYear0Number(cashRow4[c])),
      existingRow36: cashRow36[c] === "" || cashRow36[c] === undefined ? null : round2(parseYear0Number(cashRow36[c])),
    });
  }

  // Build target opening months: previous calendar month & current calendar month
  const now = new Date();
  const prevCalMonth = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  const currCalMonth = new Date(now.getFullYear(), now.getMonth(), 1);

  const rawTargets = [
    { role: "previous_month", title: `Previous month (${shortMonthLabel(prevCalMonth)})`, openingMonthDate: prevCalMonth },
    { role: "current_month", title: `Current month (${shortMonthLabel(currCalMonth)})`, openingMonthDate: currCalMonth },
  ];

  // For each opening month M, its opening balance comes from the closing balance of M-1 (written in M-1 Row 36)
  // If M happens to be Month 1 (Col B, no prior column in Cash), map to B4 Opening balance cleanly.
  const entries = rawTargets.map((t) => {
    const openKey = monthKeyFromDate(t.openingMonthDate);
    const prevDate = new Date(t.openingMonthDate.getFullYear(), t.openingMonthDate.getMonth() - 1, 1);
    const prevKey = monthKeyFromDate(prevDate);
    const prevColInfo = cashColsByKey.get(prevKey);
    const openColInfo = cashColsByKey.get(openKey);
    const dates = lastDayStr(prevDate);

    if (prevColInfo) {
      return {
        role: t.role,
        title: t.title,
        openingMonthKey: openKey,
        openingMonthLabel: shortMonthLabel(t.openingMonthDate),
        closingMonthKey: prevKey,
        closingMonthLabel: shortMonthLabel(prevDate),
        asOfLabel: dates.asOfLabel,
        fromDate: dates.fromDate,
        toDate: dates.toDate,
        targetRow: 36,
        targetCol0: prevColInfo.col0,
        targetColLetter: prevColInfo.colLetter,
        targetCellRef: `Cash!${prevColInfo.colLetter}36`,
        existingValue: prevColInfo.existingRow36,
      };
    }

    return {
      role: t.role,
      title: t.title,
      openingMonthKey: openKey,
      openingMonthLabel: shortMonthLabel(t.openingMonthDate),
      closingMonthKey: prevKey,
      closingMonthLabel: shortMonthLabel(prevDate),
      asOfLabel: dates.asOfLabel,
      fromDate: dates.fromDate,
      toDate: dates.toDate,
      targetRow: 4,
      targetCol0: openColInfo ? openColInfo.col0 : 1,
      targetColLetter: openColInfo ? openColInfo.colLetter : "B",
      targetCellRef: `Cash!${openColInfo ? openColInfo.colLetter : "B"}4`,
      existingValue: openColInfo?.existingRow4 ?? null,
    };
  });

  // Fetch balances from connected accounting tool (Xero BankSummary or QBO BalanceSheet)
  let auth = null;
  try {
    auth = await resolveAccountingToolAuth(clientName, cleanMasterId);
  } catch {
    auth = null;
  }

  let accountingTool = auth?.tool || "None";
  let integrationNote = "";
  let bankAccountsMeta = [];

  if (auth?.tool === "Xero") {
    bankAccountsMeta = await fetchXeroBankAccounts(auth.accessToken, auth.tenantId).catch(() => []);
  } else if (auth?.tool === "FreeAgent") {
    bankAccountsMeta = await fetchFreeAgentBankAccounts(auth.accessToken).catch(() => []);
  } else if (auth?.tool === "Sage") {
    bankAccountsMeta = await fetchSageBankAccounts(auth.accessToken, { businessId: auth.tenantId || "" }).catch(() => []);
  }

  const nonCashIds = new Set(nonCashAcctPairs.map((p) => p.id.toLowerCase()).filter(Boolean));
  const nonCashNames = new Set(nonCashAcctPairs.map((p) => normalizeStr(p.name)).filter(Boolean));
  const taxReserveIds = new Set(taxReserveAcctPairs.map((p) => p.id.toLowerCase()).filter(Boolean));
  const taxReserveNames = new Set(taxReserveAcctPairs.map((p) => normalizeStr(p.name)).filter(Boolean));
  const cashIds = new Set(cashAcctPairs.map((p) => p.id.toLowerCase()).filter(Boolean));
  const cashNames = new Set(cashAcctPairs.map((p) => normalizeStr(p.name)).filter(Boolean));

  const isTaxReserveAccount = (acc) => {
    const idL = String(acc.accountId || "").trim().toLowerCase();
    const nameN = normalizeStr(acc.accountName);
    return (idL && taxReserveIds.has(idL)) || (nameN && taxReserveNames.has(nameN));
  };

  const isAccountIncludedByDefault = (acc) => {
    const idL = String(acc.accountId || "").trim().toLowerCase();
    const nameN = normalizeStr(acc.accountName);
    if ((idL && nonCashIds.has(idL)) || (nameN && nonCashNames.has(nameN))) return false;
    if (isTaxReserveAccount(acc)) return !isTransfersMode;
    if (cashIds.size > 0 || cashNames.size > 0) {
      return (idL && cashIds.has(idL)) || (nameN && cashNames.has(nameN));
    }
    return true;
  };

  for (let i = 0; i < entries.length; i++) {
    /** @type {Record<string, any>} */
    const entry = entries[i];
    if (i > 0 && auth) await new Promise((r) => setTimeout(r, 250));

    let accounts = [];
    if (auth?.tool === "Xero") {
      try {
        const rep = await fetchXeroBankSummaryReport({
          accessToken: auth.accessToken,
          tenantId: auth.tenantId,
          fromDate: entry.fromDate,
          toDate: entry.toDate,
        });
        const parsed = parseXeroBankSummaryReport(rep);
        accounts = parsed.map((a) => {
          const metaMatch = bankAccountsMeta.find(
            (m) =>
              (a.accountId && m.id === a.accountId) ||
              normalizeStr(m.name) === normalizeStr(a.accountName)
          );
          const isArchived = String(metaMatch?.status || "").toUpperCase() === "ARCHIVED";
          const isTaxRes = isTaxReserveAccount(a);
          const included = !isArchived && isAccountIncludedByDefault(a);
          return {
            accountId: a.accountId || normalizeStr(a.accountName),
            accountName: a.accountName,
            accountRole: isTaxRes ? "tax_reserve" : "operating",
            statementBalance: a.statementBalance,
            closingXeroBalance: a.closingXeroBalance,
            difference: a.difference,
            hasStatementBalance: a.hasStatementBalance,
            isReconciled: a.isReconciled,
            included,
          };
        });
      } catch (err) {
        integrationNote = err?.message || "Could not fetch Xero Bank Summary.";
      }
    } else if (auth?.tool === "QuickBooks") {
      try {
        const safeRealmId = assertValidQBRealmId(auth.realmId);
        const url = `https://quickbooks.api.intuit.com/v3/company/${encodeURIComponent(safeRealmId)}/reports/BalanceSheet?start_date=${encodeURIComponent(entry.fromDate)}&end_date=${encodeURIComponent(entry.toDate)}&minorversion=73`;
        const res = await fetchQuickBooksWithRetry_(
          url,
          {
            method: "GET",
            headers: { Authorization: `Bearer ${auth.accessToken}`, Accept: "application/json" },
          },
          { label: "QB CashOpening BalanceSheet", maxRetries: 2 }
        );
        if (res.ok) {
          const json = res.json;
          const parsed = parseQuickBooksBalanceSheetBankAccounts(json);
          accounts = parsed.map((a) => ({
            ...a,
            accountRole: isTaxReserveAccount(a) ? "tax_reserve" : "operating",
            included: isAccountIncludedByDefault(a),
          }));
        }
      } catch (err) {
        integrationNote = err?.message || "Could not fetch QuickBooks Balance Sheet.";
      }
    } else if (auth?.tool === "FreeAgent") {
      try {
        const bsRes = await fetchFreeAgentWithRetry_(
          `/accounting/balance_sheet?as_at_date=${encodeURIComponent(entry.toDate)}`,
          { method: "GET", headers: { Authorization: `Bearer ${auth.accessToken}` } },
          { label: "FreeAgent CashOpening BS", maxRetries: 2 }
        ).catch(() => null);
        const bsByCode = new Map();
        const bsByName = new Map();
        if (bsRes?.ok && bsRes?.json?.balance_sheet) {
          const bs = bsRes.json.balance_sheet;
          const rows = [
            ...(Array.isArray(bs.current_assets?.accounts) ? bs.current_assets.accounts : []),
            ...(Array.isArray(bs.current_liabilities?.accounts) ? bs.current_liabilities.accounts : []),
          ];
          for (const row of rows) {
            const nom = String(row?.nominal_code || "").trim();
            if (!/^750(?:-|$)/.test(nom)) continue;
            const val = Number(row?.total_debit_value);
            if (!Number.isFinite(val)) continue;
            bsByCode.set(nom, round2(val));
            const nk = normalizeStr(row?.name || "");
            if (nk) bsByName.set(nk, round2(val));
          }
        }
        accounts = (bankAccountsMeta || []).map((meta) => {
          const codeKey = String(meta?.code || "").trim();
          const nameKey = normalizeStr(meta?.name || "");
          const hasBs = (codeKey && bsByCode.has(codeKey)) || (nameKey && bsByName.has(nameKey));
          const bal = codeKey && bsByCode.has(codeKey)
            ? bsByCode.get(codeKey)
            : nameKey && bsByName.has(nameKey)
              ? bsByName.get(nameKey)
              : (Number.isFinite(Number(meta?.currentBalance)) ? round2(Number(meta.currentBalance)) : 0);
          const isArchived = String(meta?.status || "").toUpperCase() === "ARCHIVED";
          const row = { accountId: String(meta?.id || "").trim() || nameKey, accountName: String(meta?.name || "").trim() };
          return {
            accountId: row.accountId,
            accountName: row.accountName,
            accountRole: isTaxReserveAccount(row) ? "tax_reserve" : "operating",
            statementBalance: hasBs ? bal : bal,
            closingXeroBalance: bal,
            difference: 0,
            hasStatementBalance: false,
            isReconciled: true,
            included: !isArchived && isAccountIncludedByDefault(row),
          };
        });
      } catch (err) {
        integrationNote = err?.message || "Could not fetch FreeAgent Balance Sheet.";
      }
    } else if (auth?.tool === "Sage") {
      try {
        const tbRes = await fetchSageWithRetry_(
          `/trial_balance?from_date=1900-01-01&to_date=${encodeURIComponent(entry.toDate)}&items_per_page=200`,
          { method: "GET", headers: { Authorization: `Bearer ${auth.accessToken}` } },
          { businessId: auth.tenantId || "", label: "Sage CashOpening TrialBalance", maxRetries: 2 }
        ).catch(() => null);
        const tbById = new Map();
        const tbByCode = new Map();
        if (tbRes?.ok) {
          const tbItems = extractSageTrialBalanceItems_(tbRes.json);
          for (const ln of tbItems) {
            const closeD = Number(ln?.closing_balance?.debit ?? ln?.debit ?? 0) || 0;
            const closeC = Number(ln?.closing_balance?.credit ?? ln?.credit ?? 0) || 0;
            const net = round2(closeD - closeC);
            const idKey = String(ln?.id || ln?.ledger_account?.id || "").trim();
            const codeKey = String(ln?.nominal_code ?? "").trim();
            if (idKey) tbById.set(idKey, net);
            if (codeKey) tbByCode.set(codeKey, net);
          }
        }
        accounts = (bankAccountsMeta || []).map((meta) => {
          const lid = String(meta?.ledgerAccountId || "").trim();
          const codeKey = String(meta?.code || "").trim();
          const bal = lid && tbById.has(lid)
            ? tbById.get(lid)
            : codeKey && tbByCode.has(codeKey)
              ? tbByCode.get(codeKey)
              : (Number.isFinite(Number(meta?.currentBalance)) ? round2(Number(meta.currentBalance)) : 0);
          const isArchived = String(meta?.status || "").toUpperCase() === "ARCHIVED";
          const row = { accountId: String(meta?.id || "").trim() || normalizeStr(meta?.name || ""), accountName: String(meta?.name || "").trim() };
          return {
            accountId: row.accountId,
            accountName: row.accountName,
            accountRole: isTaxReserveAccount(row) ? "tax_reserve" : "operating",
            statementBalance: bal,
            closingXeroBalance: bal,
            difference: 0,
            hasStatementBalance: false,
            isReconciled: true,
            included: !isArchived && isAccountIncludedByDefault(row),
          };
        });
      } catch (err) {
        integrationNote = err?.message || "Could not fetch Sage Balance Sheet.";
      }
    }

    const activeAccounts = accounts.filter((a) => a.included && !(isTransfersMode && a.accountRole === "tax_reserve"));
    const hasAnyStatement = activeAccounts.some((a) => a.hasStatementBalance);
    const statementTotal = round2(
      activeAccounts.reduce(
        (s, a) => s + (a.hasStatementBalance ? Number(a.statementBalance || 0) : Number(a.closingXeroBalance || 0)),
        0
      )
    );
    const ledgerTotal = round2(
      activeAccounts.reduce((s, a) => s + Number(a.closingXeroBalance || 0), 0)
    );
    const unreconciledTotal = round2(statementTotal - ledgerTotal);

    entry.accounts = accounts;
    entry.preferredBasis = auth?.tool === "Xero" && hasAnyStatement ? "statement" : "ledger";
    entry.statementTotal = statementTotal;
    entry.ledgerTotal = ledgerTotal;
    entry.unreconciledTotal = unreconciledTotal;
    entry.suggestedAmount =
      activeAccounts.length > 0
        ? (entry.preferredBasis === "statement" ? statementTotal : ledgerTotal)
        : (entry.existingValue ?? 0);
  }

  return {
    clientName: clientName || "",
    currency,
    accountingTool,
    integrationNote,
    isTransfersMode,
    hasConfiguredCashAccounts: cashAcctPairs.length > 0,
    configuredCashAccountNames: cashAcctPairs.map((p) => p.name).filter(Boolean),
    configuredTaxReserveAccountNames: taxReserveAcctPairs.map((p) => p.name).filter(Boolean),
    startDateFormatted: startDate ? shortMonthLabel(startDate) : "",
    entries,
  };
}

/**
 * Writes confirmed Cash opening / Row 36 Actual closing balances to Client!Cash.
 */
export async function saveCashOpeningBalances({ clientName, masterSheetId, updates = [] }) {
  const cleanMasterId = resolveCleanId(masterSheetId);
  if (!cleanMasterId) throw new Error("Master workspace ID is required.");

  const sbCtx = await resolveSupabaseSheetContext({
    spreadsheetId: cleanMasterId,
    clientName: clientName || "",
  }).catch(() => null);
  const useDirectRel = Boolean(
    sbCtx?.clientId &&
    (sbCtx.phase9CalcMode === "pure_relational" ||
      sbCtx.gridStorageRetired ||
      isDirectRelationalWriteEnabled(sbCtx, "inputs"))
  );

  let sheets = null;
  let cleanClientId = sbCtx?.clientSheetId ? resolveCleanId(sbCtx.clientSheetId) : "";
  let cashHdrRow = [];
  let isTransfersMode = false;
  let configuredBanksForSave = [];

  if (useDirectRel) {
    if (!cleanClientId) cleanClientId = `sb-client-${sbCtx.normalizedKey || sbCtx.clientId}`;
    const [tki, finRes] = await Promise.all([
      loadTenantKeyInfo(sbCtx.clientId).catch(() => null),
      loadRelationalFinancialGrids(sbCtx, ["Cash"]).catch(() => null),
    ]);
    isTransfersMode = String(tki?.tax_payment_method || "Standard").trim().toLowerCase().startsWith("transfer");
    configuredBanksForSave = [
      ...(Array.isArray(tki?.bank_account_details) ? tki.bank_account_details : []),
      ...(Array.isArray(tki?.key_info_extra?.trackedTaxReserveAccounts)
        ? tki.key_info_extra.trackedTaxReserveAccounts.map((a) => ({ ...a, accountRole: "tax_reserve" }))
        : []),
    ];
    const finHdr = Array.isArray(finRes?.tabs?.Cash?.values?.[0]) ? finRes.tabs.Cash.values[0] : [];
    if (finHdr.slice(1).some((v) => String(v || "").trim())) {
      cashHdrRow = finHdr;
    } else {
      const fyMonths = tki?.bridgeFyCalendar?.months || tki?.fyCalendar?.months || [];
      cashHdrRow = [""];
      for (let m = 0; m < Math.min(260, fyMonths.length); m++) {
        cashHdrRow[1 + m] = fyMonths[m]?.label || fyMonths[m]?.ym || "";
      }
    }
  } else {
    sheets = await getSheetsClient();
    const kiResp = await withRetry(() =>
      sheets.spreadsheets.values.get({
        spreadsheetId: cleanMasterId,
        range: "KeyInfo!X28",
        valueRenderOption: "UNFORMATTED_VALUE",
      })
    );
    cleanClientId = await resolveClientSheetIdFromMaster({
      clientName,
      masterSheetId: cleanMasterId,
      rawKeyInfoX28: kiResp.data?.values?.[0]?.[0] || "",
    });
    if (!cleanClientId) throw new Error("Client workspace sheet ID is not configured.");

    // Resolve valid monthly column letters strictly server-side from Client!Cash row 1 headers
    const cashHdrResp = await withRetry(() =>
      sheets.spreadsheets.values.get({
        spreadsheetId: cleanClientId,
        range: "Cash!A1:AK1",
        valueRenderOption: "UNFORMATTED_VALUE",
      })
    );
    cashHdrRow = cashHdrResp.data?.values?.[0] || [];
  }

  const resolvedClientForSave = sbCtx?.clientName || clientName || "";
  const cashColsByOpenKey = new Map();
  const cashColsByCloseKey = new Map();
  const cashColsByColLetter = new Map();
  for (let c = 1; c < cashHdrRow.length && c <= 260; c++) {
    const parsed = parseHeaderMonthMeta_(cashHdrRow[c]);
    if (!parsed) continue;
    const dObj = new Date(parsed.year, parsed.monthIdx, 1);
    const colLetter = colIndexToLetter(c + 1);
    const mKey = monthKeyFromDate(dObj);
    cashColsByOpenKey.set(mKey, { col0: c, colLetter, rowNum: c === 1 ? 4 : 36, monthKey: mKey });
    const nextD = new Date(dObj.getFullYear(), dObj.getMonth() + 1, 1);
    cashColsByCloseKey.set(monthKeyFromDate(nextD), { col0: c, colLetter, rowNum: 36, monthKey: mKey });
    cashColsByColLetter.set(colLetter, mKey);
  }

  const batchData = [];
  const directUpdates = [];
  const breakdownSaves = [];
  for (const item of updates || []) {
    if (!item || item.amount === "" || item.amount === null || item.amount === undefined) continue;
    let colLet = "";
    let rowNum = 36;
    let resolvedClosingMonthKey = "";

    const openKey = String(item.openingMonthKey || "").trim();
    if (/^\d{4}-\d{2}$/.test(openKey) && cashColsByCloseKey.has(openKey)) {
      const resolved = cashColsByCloseKey.get(openKey);
      colLet = resolved.colLetter;
      rowNum = 36;
      resolvedClosingMonthKey = resolved.monthKey;
    } else if (/^\d{4}-\d{2}$/.test(openKey) && cashColsByOpenKey.has(openKey)) {
      const resolved = cashColsByOpenKey.get(openKey);
      colLet = resolved.colLetter;
      rowNum = resolved.rowNum;
      resolvedClosingMonthKey = resolved.monthKey;
    } else {
      colLet = String(item.targetColLetter || "").trim().toUpperCase();
      rowNum = Number(item.targetRow) === 4 ? 4 : 36;
      if (rowNum === 4) {
        if (colLet !== "B") continue;
      } else if (!/^([B-Z]|[A-Z]{2})$/.test(colLet)) {
        continue;
      }
      resolvedClosingMonthKey = cashColsByColLetter.get(colLet) || "";
    }

    const val = round2(parseYear0Number(item.amount));
    /** @type {string | number} */
    let sheetCellVal = val;
    if (rowNum === 36 && resolvedClosingMonthKey && Array.isArray(item.accounts) && item.accounts.length > 0) {
      const cleanAccounts = sanitizeBreakdownAccounts(item.accounts);
      if (cleanAccounts.length > 0) {
        const splitRes = resolveOperatingCashAccounts(cleanAccounts, {
          isTransfersMode,
          configuredBankAccounts: configuredBanksForSave,
        });
        const expectedTotal = isTransfersMode ? splitRes.operatingTotal : splitRes.fullTotal;
        if (Math.abs(expectedTotal - val) <= 0.02) {
          sheetCellVal = buildRow36FormulaFromAccounts(splitRes.allAccounts, {
            excludeTaxReserve: isTransfersMode,
          });
          breakdownSaves.push({
            clientName: resolvedClientForSave,
            monthKey: resolvedClosingMonthKey,
            accounts: splitRes.allAccounts,
            total: expectedTotal,
            source: "setup_cash_opening",
            basis: item.basis || "statement",
            updatedBy: "Setup",
          });
        }
      }
    }

    batchData.push({
      range: `Cash!${colLet}${rowNum}`,
      values: [[sheetCellVal]],
    });
    directUpdates.push({
      sheetRow: rowNum,
      colLetter: colLet,
      monthKey: resolvedClosingMonthKey,
      value: sheetCellVal,
    });
  }

  if (batchData.length === 0) {
    throw new Error("No valid cash opening balances supplied to save.");
  }

  if (useDirectRel) {
    const directRes = await saveCashBatchDirect({
      clientName: resolvedClientForSave,
      clientSheetId: cleanClientId,
      updates: directUpdates,
      isAdmin: true,
      confirmFormulaOverride: true,
      preserveBankBreakdown: breakdownSaves.length > 0,
    });
    if (!directRes?.handled || directRes.success === false) {
      throw new Error(directRes?.error || "Failed to save relational cash opening balances.");
    }
    const breakdownMonthSet = new Set(breakdownSaves.map((b) => String(b?.monthKey || "").trim()).filter(Boolean));
    for (const bd of breakdownSaves) {
      if (bd.clientName) {
        await saveClientCashBankBreakdownMonth(bd).catch((err) => {
          console.warn("Failed to persist setup cash bank breakdown:", err.message);
        });
      }
    }
    for (const u of directUpdates) {
      if (u.sheetRow === 36 && u.monthKey && !breakdownMonthSet.has(String(u.monthKey).trim())) {
        await deleteClientCashBankBreakdownMonth({
          clientName: resolvedClientForSave,
          monthKey: u.monthKey,
        }).catch(() => {});
      }
    }
    await invalidatePmaClientCache(cleanClientId, cleanMasterId, ["cash", "dashboard", "views", "all"]).catch(() => { });
    await logPmaActivity(null, {
      clientName: resolvedClientForSave,
      category: "SETUP",
      action: "CASH_OPENING_SAVED",
      summary: `Updated Cash opening figures (${batchData.map((b) => `${b.range}=${b.values[0][0]}`).join(", ")})`,
      details: { updates: batchData },
    }).catch(() => { });

    return {
      success: true,
      writtenCount: batchData.length,
      rangesWritten: batchData.map((b) => b.range),
    };
  }

  await withRetry(() =>
    sheets.spreadsheets.values.batchUpdate({
      spreadsheetId: cleanClientId,
      requestBody: {
        valueInputOption: "USER_ENTERED",
        data: batchData,
      },
    })
  );

  for (const bd of breakdownSaves) {
    if (bd.clientName) {
      await saveClientCashBankBreakdownMonth(bd).catch((err) =>
        console.warn("Failed to persist setup cash bank breakdown:", err.message)
      );
    }
  }

  const flushCtx = sbCtx || await resolveSupabaseSheetContext({
    clientName: clientName || "",
    spreadsheetId: cleanClientId || cleanMasterId,
  }).catch(() => null);
  const flushTargetClient = flushCtx?.clientName || clientName || "";
  if (flushTargetClient) {
    await flushImmediateAndScheduleBackgroundClientRecomputes(sheets, flushTargetClient).catch(() => { });
  }
  await invalidatePmaClientCache(cleanClientId, cleanMasterId, ["cash", "dashboard", "views", "all"]).catch(() => { });

  await logPmaActivity(sheets, {
    clientName: clientName || "",
    category: "SETUP",
    action: "CASH_OPENING_SAVED",
    summary: `Updated Cash opening figures (${batchData.map((b) => `${b.range}=${b.values[0][0]}`).join(", ")})`,
    details: { updates: batchData },
  }).catch(() => { });

  return {
    success: true,
    writtenCount: batchData.length,
    rangesWritten: batchData.map((b) => b.range),
  };
}

/**
 * Loads all bank accounts from the connected accounting tool alongside currently
 * saved Cash (KeyInfo!H12:I21) and Non-cash (KeyInfo!H23:I28) selections.
 */
export async function getSetupBankAccounts({ clientName, masterSheetId }) {
  const cleanMasterId = resolveCleanId(masterSheetId);
  if (!cleanMasterId) throw new Error("Master workspace ID is required.");

  const sbCtx = await resolveSupabaseSheetContext({
    spreadsheetId: cleanMasterId,
    clientName: clientName || "",
  }).catch(() => null);
  const usePureRelReads = Boolean(
    sbCtx?.clientId &&
    (sbCtx.phase9CalcMode === "pure_relational" ||
      sbCtx.gridStorageRetired ||
      sbCtx.masterMode === "supabase")
  );

  let auth = null;
  let currency = "GBP";
  let taxPaymentMethod = "Standard";
  let cashRows = [];
  let taxReserveRows = [];
  let nonCashRows = [];

  if (usePureRelReads) {
    const [authRes, tki] = await Promise.all([
      resolveAccountingToolAuth(clientName, cleanMasterId),
      loadTenantKeyInfo(sbCtx.clientId).catch(() => null),
    ]);
    auth = authRes;
    currency = String(tki?.primary_currency || "GBP").trim() || "GBP";
    taxPaymentMethod = String(tki?.tax_payment_method || "Standard").trim() || "Standard";
    cashRows = (Array.isArray(tki?.bank_account_details) ? tki.bank_account_details : []).map((a) => [a?.name || "", a?.id || ""]);
    taxReserveRows = (Array.isArray(tki?.key_info_extra?.trackedTaxReserveAccounts) ? tki.key_info_extra.trackedTaxReserveAccounts : []).map((a) => [a?.name || "", a?.id || ""]);
    nonCashRows = (Array.isArray(tki?.tracked_non_cash_accounts) ? tki.tracked_non_cash_accounts : []).map((a) => [a?.name || "", a?.id || ""]);
  } else {
    const sheets = await getSheetsClient();
    const [authRes, kiResp, tkiExtra] = await Promise.all([
      resolveAccountingToolAuth(clientName, cleanMasterId),
      withRetry(() =>
        sheets.spreadsheets.values.batchGet({
          spreadsheetId: cleanMasterId,
          ranges: ["KeyInfo!B17", "KeyInfo!H12:I21", "KeyInfo!H23:I28", "KeyInfo!B10"],
          valueRenderOption: "UNFORMATTED_VALUE",
        })
      ),
      sbCtx?.clientId ? loadTenantKeyInfo(sbCtx.clientId).catch(() => null) : Promise.resolve(null),
    ]);
    auth = authRes;
    currency = String(kiResp.data?.valueRanges?.[0]?.values?.[0]?.[0] || "GBP").trim() || "GBP";
    cashRows = kiResp.data?.valueRanges?.[1]?.values || [];
    nonCashRows = kiResp.data?.valueRanges?.[2]?.values || [];
    taxPaymentMethod = String(kiResp.data?.valueRanges?.[3]?.values?.[0]?.[0] || tkiExtra?.tax_payment_method || "Standard").trim() || "Standard";
    taxReserveRows = (Array.isArray(tkiExtra?.key_info_extra?.trackedTaxReserveAccounts) ? tkiExtra.key_info_extra.trackedTaxReserveAccounts : []).map((a) => [a?.name || "", a?.id || ""]);
  }

  if (!auth) {
    throw new Error("No active Xero or QuickBooks connection (or FreeAgent / Sage) found for this client.");
  }

  const rawAccounts =
    auth.tool === "Xero"
      ? await fetchXeroBankAccounts(auth.accessToken, auth.tenantId)
      : auth.tool === "FreeAgent"
        ? await fetchFreeAgentBankAccounts(auth.accessToken)
        : auth.tool === "Sage"
          ? await fetchSageBankAccounts(auth.accessToken, { businessId: auth.tenantId || "" })
          : await fetchQuickBooksBankAccounts(auth.accessToken, auth.realmId);

  // Compute previous 2 calendar months (m2 = 2 months ago, m1 = previous calendar month)
  const now = new Date();
  const m2Date = new Date(now.getFullYear(), now.getMonth() - 2, 1);
  const m1Date = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  const m2Bounds = lastDayStr(m2Date);
  const m1Bounds = lastDayStr(m1Date);
  const prev2Label = shortMonthLabel(m2Date);
  const prev1Label = shortMonthLabel(m1Date);

  const m2Balances = new Map(); // normalizedName or id -> number
  const m1Balances = new Map();

  const enrichPromise = enrichAccountingBankAccounts({
    tool: auth.tool,
    accessToken: auth.accessToken,
    tenantId: auth.tenantId || "",
    realmId: auth.realmId || "",
    accounts: rawAccounts || [],
    now,
  }).catch(() => null);

  if (auth.tool === "Xero") {
    const [repM2, repM1] = await Promise.all([
      fetchXeroBankSummaryReport({
        accessToken: auth.accessToken,
        tenantId: auth.tenantId,
        fromDate: m2Bounds.fromDate,
        toDate: m2Bounds.toDate,
      }).catch(() => null),
      fetchXeroBankSummaryReport({
        accessToken: auth.accessToken,
        tenantId: auth.tenantId,
        fromDate: m1Bounds.fromDate,
        toDate: m1Bounds.toDate,
      }).catch(() => null),
    ]);

    const recordBalances = (repJson, targetMap) => {
      if (!repJson) return;
      for (const a of parseXeroBankSummaryReport(repJson)) {
        const val = a.hasStatementBalance ? Number(a.statementBalance || 0) : Number(a.closingXeroBalance || 0);
        if (a.accountId) targetMap.set(a.accountId.toLowerCase(), round2(val));
        if (a.accountName) targetMap.set(normalizeStr(a.accountName), round2(val));
      }
    };
    recordBalances(repM2, m2Balances);
    recordBalances(repM1, m1Balances);
  } else if (auth.tool === "QuickBooks") {
    const safeRealmId = assertValidQBRealmId(auth.realmId);
    const qbFetchBs = async (bounds) => {
      const url = `https://quickbooks.api.intuit.com/v3/company/${encodeURIComponent(safeRealmId)}/reports/BalanceSheet?start_date=${encodeURIComponent(bounds.fromDate)}&end_date=${encodeURIComponent(bounds.toDate)}&minorversion=73`;
      const res = await fetchQuickBooksWithRetry_(
        url,
        {
          method: "GET",
          headers: { Authorization: `Bearer ${auth.accessToken}`, Accept: "application/json" },
        },
        { label: "QB CashOpening Monthly BS", maxRetries: 2 }
      ).catch(() => null);
      if (!res?.ok) return [];
      const j = res.json;
      return j ? parseQuickBooksBalanceSheetBankAccounts(j) : [];
    };

    const [bsM2, bsM1] = await Promise.all([qbFetchBs(m2Bounds), qbFetchBs(m1Bounds)]);
    bsM2.forEach((a) => {
      if (a.accountId) m2Balances.set(String(a.accountId).toLowerCase(), round2(a.closingXeroBalance));
      if (a.accountName) m2Balances.set(normalizeStr(a.accountName), round2(a.closingXeroBalance));
    });
    bsM1.forEach((a) => {
      if (a.accountId) m1Balances.set(String(a.accountId).toLowerCase(), round2(a.closingXeroBalance));
      if (a.accountName) m1Balances.set(normalizeStr(a.accountName), round2(a.closingXeroBalance));
    });
  }

  const enrichedMeta = await enrichPromise;
  const enrichedSource = Array.isArray(enrichedMeta?.accounts) ? enrichedMeta.accounts : (rawAccounts || []);

  const enrichedAccounts = enrichedSource.map((acc) => {
    const idKey = String(acc.id || "").toLowerCase();
    const nameKey = normalizeStr(acc.name);
    const closingPrev2 =
      (idKey && m2Balances.has(idKey) ? m2Balances.get(idKey) : undefined) ??
      (nameKey && m2Balances.has(nameKey) ? m2Balances.get(nameKey) : 0);
    const closingPrev1 =
      (idKey && m1Balances.has(idKey) ? m1Balances.get(idKey) : undefined) ??
      (nameKey && m1Balances.has(nameKey) ? m1Balances.get(nameKey) : 0);
    const lastMonthTxnCount =
      typeof acc.lastMonthTxnCount === "number" && Number.isFinite(acc.lastMonthTxnCount)
        ? acc.lastMonthTxnCount
        : 0;

    return {
      ...acc,
      closingPrev2: round2(closingPrev2),
      closingPrev1: round2(closingPrev1),
      currentBalance:
        typeof acc.currentBalance === "number" && Number.isFinite(acc.currentBalance)
          ? round2(acc.currentBalance)
          : null,
      balanceSource: acc.balanceSource || "",
      lastMonthTxnCount,
      lastMonthTxnCountCapped: Boolean(acc.lastMonthTxnCountCapped),
    };
  });

  // Sort active accounts first (by past-month txns desc, then non-zero balances, then name), archived last
  enrichedAccounts.sort((a, b) => {
    const archA = String(a.status || "").toUpperCase() === "ARCHIVED" ? 1 : 0;
    const archB = String(b.status || "").toUpperCase() === "ARCHIVED" ? 1 : 0;
    if (archA !== archB) return archA - archB;
    if (b.lastMonthTxnCount !== a.lastMonthTxnCount) return b.lastMonthTxnCount - a.lastMonthTxnCount;
    const balA = Math.abs(a.closingPrev1) + Math.abs(a.closingPrev2);
    const balB = Math.abs(b.closingPrev1) + Math.abs(b.closingPrev2);
    if ((balB > 0.01) !== (balA > 0.01)) return balB > 0.01 ? 1 : -1;
    return String(a.name || "").localeCompare(String(b.name || ""));
  });

  const parsePairList = (rows) =>
    rows
      .map((r) => ({ name: String(r?.[0] || "").trim(), id: String(r?.[1] || "").trim() }))
      .filter((p) => p.name && !p.name.endsWith(":"));

  const selectedCashAccounts = parsePairList(cashRows);
  const selectedTaxReserveAccounts = parsePairList(taxReserveRows);
  const selectedNonCashAccounts = parsePairList(nonCashRows);

  const taxReserveNameRe = /\b(tax|vat|hmrc|corp(?:oration)?\s*tax)\s*(pot|reserve|saver|savings|account)\b|\btax\s+pot\b/i;
  const accountsWithHints = enrichedAccounts.map((acc) => ({
    ...acc,
    suggestedRole: taxReserveNameRe.test(String(acc.name || "")) ? "tax_reserve" : "",
  }));

  return {
    clientName: clientName || "",
    currency,
    accountingTool: auth.tool,
    taxPaymentMethod,
    isTransfersMode: taxPaymentMethod.toLowerCase().startsWith("transfer"),
    prev2Label,
    prev1Label,
    accounts: accountsWithHints,
    selectedCashAccounts,
    selectedTaxReserveAccounts,
    selectedNonCashAccounts,
  };
}

/**
 * Saves Cash (KeyInfo!H12:I21, max 10), Tax reserve (key_info_extra.trackedTaxReserveAccounts, max 6),
 * and Non-cash (KeyInfo!H23:I28, max 6) bank accounts to Master KeyInfo / tenant_key_info.
 */
export async function saveSetupBankAccounts({
  clientName,
  masterSheetId,
  cashAccounts = [],
  taxReserveAccounts = [],
  nonCashAccounts = [],
}) {
  const cleanMasterId = resolveCleanId(masterSheetId);
  if (!cleanMasterId) throw new Error("Master workspace ID is required.");

  const cashRows = [];
  for (let i = 0; i < 10; i++) {
    const item = cashAccounts[i];
    cashRows.push(
      item?.name
        ? [sanitizeFormulaInput(String(item.name).trim()), sanitizeFormulaInput(String(item.id || "").trim())]
        : ["", ""]
    );
  }

  const nonCashRows = [];
  for (let i = 0; i < 6; i++) {
    const item = nonCashAccounts[i];
    nonCashRows.push(
      item?.name
        ? [sanitizeFormulaInput(String(item.name).trim()), sanitizeFormulaInput(String(item.id || "").trim())]
        : ["", ""]
    );
  }

  const flushCtx = await resolveSupabaseSheetContext({
    clientName: clientName || "",
    spreadsheetId: cleanMasterId,
  }).catch(() => null);
  const flushTargetClient = flushCtx?.clientName || clientName || "";
  const skipLegacySheets = Boolean(
    flushCtx?.clientId &&
    (flushCtx.phase9CalcMode === "pure_relational" ||
      flushCtx.gridStorageRetired ||
      flushCtx.masterMode === "supabase")
  );

  let sheets = null;
  if (!skipLegacySheets) {
    sheets = await getSheetsClient();
    await withRetry(() =>
      sheets.spreadsheets.values.batchUpdate({
        spreadsheetId: cleanMasterId,
        requestBody: {
          valueInputOption: "USER_ENTERED",
          data: [
            { range: "KeyInfo!H12:I21", values: cashRows },
            { range: "KeyInfo!H23:I28", values: nonCashRows },
          ],
        },
      })
    );
  }

  if (flushCtx?.clientId && isSupabaseConfigured()) {
    try {
      const sb = getSupabaseAdmin();
      if (sb) {
        const cleanTaxReserveDetails = (taxReserveAccounts || [])
          .filter((a) => a?.name && String(a.name).trim())
          .slice(0, 20)
          .map((a) => ({
            name: String(a.name).trim(),
            id: String(a.id || "").trim(),
            accountRole: "tax_reserve",
          }));
        const taxReserveIdSet = new Set(cleanTaxReserveDetails.map((a) => a.id.toLowerCase()).filter(Boolean));
        const taxReserveNameSet = new Set(cleanTaxReserveDetails.map((a) => normalizeStr(a.name)).filter(Boolean));

        const cleanCashDetails = (cashAccounts || [])
          .filter((a) => a?.name && String(a.name).trim())
          .filter((a) => {
            const aid = String(a.id || "").trim().toLowerCase();
            const an = normalizeStr(a.name);
            return !((aid && taxReserveIdSet.has(aid)) || (an && taxReserveNameSet.has(an)));
          })
          .slice(0, 20)
          .map((a) => ({
            name: String(a.name).trim(),
            id: String(a.id || "").trim(),
            accountRole: a.accountRole === "savings" ? "savings" : "operating",
          }));
        const cleanNonCashDetails = (nonCashAccounts || [])
          .filter((a) => a?.name && String(a.name).trim())
          .slice(0, 20)
          .map((a) => ({ name: String(a.name).trim(), id: String(a.id || "").trim() }));

        const existingTki = await loadTenantKeyInfo(flushCtx.clientId, { bypassCache: true, supabase: sb }).catch(() => null);
        const nextExtra = {
          ...(existingTki?.key_info_extra && typeof existingTki.key_info_extra === "object"
            ? existingTki.key_info_extra
            : {}),
          trackedTaxReserveAccounts: cleanTaxReserveDetails,
        };

        await Promise.all([
          upsertTenantKeyInfo(
            flushCtx,
            {
              tracked_bank_accounts: cleanCashDetails.map((a) => a.name),
              bank_account_details: cleanCashDetails,
              tracked_non_cash_accounts: cleanNonCashDetails,
              key_info_extra: nextExtra,
            },
            { supabase: sb }
          ).catch((tkiErr) => {
            console.warn("⚠️ saveSetupBankAccounts tenant_key_info sync warning:", tkiErr.message);
          }),
          syncBankAccountsToReconKeyInfoGrid(sb, flushCtx.clientId, {
            cashDetails: cleanCashDetails,
            nonCashDetails: cleanNonCashDetails,
            clientName: flushTargetClient,
          }).catch((reconErr) => {
            console.warn("⚠️ saveSetupBankAccounts pulse_recon_configs sync warning:", reconErr.message);
          }),
          syncEomCachedBankAccountsForClient(
            flushTargetClient,
            cleanCashDetails.map((a) => a.name),
            "setup_bank_accounts"
          ).catch(() => {}),
        ]);
        invalidateTenantKeyInfoCache(flushTargetClient, flushCtx.clientId);
        invalidateClientRelationalReconCache(flushTargetClient);
      }
    } catch (sbErr) {
      console.warn("⚠️ saveSetupBankAccounts Supabase mirror warning:", sbErr.message);
    }
  }

  if (flushTargetClient) {
    await flushImmediateAndScheduleBackgroundClientRecomputes(sheets, flushTargetClient).catch(() => { });
  }
  await invalidatePmaClientCache(flushCtx?.clientSheetId || null, cleanMasterId, ["setup", "settings", "cash", "all"]).catch(() => { });
  if (redisClient?.isOpen && clientName) {
    await redisClient.del(getSettingsRedisKey(clientName)).catch(() => { });
  }

  const cashCount = cashAccounts.filter((a) => a?.name).length;
  const taxReserveCount = taxReserveAccounts.filter((a) => a?.name).length;
  const nonCashCount = nonCashAccounts.filter((a) => a?.name).length;

  await logPmaActivity(sheets, {
    clientName: clientName || "",
    category: "SETUP",
    action: "BANK_ACCOUNTS_CONFIGURED",
    summary: `Configured ${cashCount} operating/savings account(s), ${taxReserveCount} tax reserve account(s), and ${nonCashCount} non-cash account(s)`,
    details: { cashAccounts, taxReserveAccounts, nonCashAccounts },
  }).catch(() => { });

  return {
    success: true,
    cashCount,
    taxReserveCount,
    nonCashCount,
  };
}
