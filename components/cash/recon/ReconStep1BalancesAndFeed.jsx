import React, { useState, useEffect, useMemo, useRef, useCallback } from "react";
import Spinner from "../../Spinner";
import { performTransactionsUpdate } from "../../../services/reconTransactionsMerge";
import { formatDateDMmmYy } from "../../../utils/cashflowComparisonHelpers";
import { sanitizeSpreadsheetTerms } from "../../../utils/helpers";
import { broadcastClientDataChanged } from "../../../utils/clientDataSync";
import { toast } from "../../../utils/toastManager";
import {
  formatReconGBP,
  formatSignedReconGBP,
  getTxSignedAmount,
  getResolvedTxCategory,
  parseReconMoney,
  round2,
  isNonCashAccountName,
  assignReconciledRowNums,
  normalizeLoadedUnreconItems,
  serializeUnreconItemsForSave,
  isSplitTx,
  VALID_RECON_CATEGORIES,
} from "./reconWorkflowUtils";

function normalizeAccMatchKey(s) {
  return String(s || "").trim().toLowerCase().replace(/[^a-z0-9]/g, "");
}

export default function ReconStep1BalancesAndFeed({
  clientId,
  clientName,
  reconData,
  targetCol = null,
  bankReconStatus = null,
  cashMeta,
  bankTxns,
  unreconItems,
  isAdmin = false,
  isReadOnly = false,
  canViewSalaries = true,
  onTxnsUpdated,
  onReconRefresh,
  onCashMetaReload,
  onJumpToTransactions,
  onContinue,
}) {
  const targetMonthKey = reconData?.targetMonthKey || "";
  const targetMonthLabel = reconData?.targetMonthLabel || targetMonthKey || "this month";
  const tabName = reconData?.reconTabName || "";
  const hasTargetTab = Boolean(reconData?.hasTargetTab);

  const [initializingTab, setInitializingTab] = useState(false);
  const [initError, setInitError] = useState("");
  const autoInitRef = useRef("");

  const [fetchingBalances, setFetchingBalances] = useState(false);
  const [fetchedBalanceResult, setFetchedBalanceResult] = useState(null);
  const [savingBalances, setSavingBalances] = useState(false);
  const [balanceInputs, setBalanceInputs] = useState({});
  const [balanceError, setBalanceError] = useState("");

  const [syncingFeed, setSyncingFeed] = useState(false);
  const [feedSummary, setFeedSummary] = useState("");
  const [showTxPreview, setShowTxPreview] = useState(false);

  // Unreconciled statement lines account-by-account stepper
  const cashAccounts = useMemo(
    () => (Array.isArray(reconData?.trackedBankAccounts) ? reconData.trackedBankAccounts : []),
    [reconData?.trackedBankAccounts]
  );
  const nonCashAccounts = useMemo(
    () => (Array.isArray(reconData?.trackedNonCashBankAccounts) ? reconData.trackedNonCashBankAccounts : []),
    [reconData?.trackedNonCashBankAccounts]
  );

  const configuredAccounts = useMemo(() => {
    const fromMeta = Array.isArray(cashMeta?.configuredBankAccounts)
      ? cashMeta.configuredBankAccounts
      : [];
    if (fromMeta.length > 0) {
      return fromMeta
        .map((a) => ({
          name: String(a.accountName || a.name || "").trim(),
          accountId: String(a.accountId || a.id || "").trim(),
          role: a.accountRole || "operating",
        }))
        .filter((a) => a.name);
    }
    return cashAccounts
      .map((a) => ({
        name: String(a?.name || a || "").trim(),
        accountId: String(a?.accountId || a?.id || "").trim(),
        role: "operating",
      }))
      .filter((a) => a.name);
  }, [cashMeta?.configuredBankAccounts, cashAccounts]);

  const guidedAccounts = useMemo(() => {
    const list = [];
    const seen = new Set();
    const pushAcc = (raw, isNonCash) => {
      const name = String(raw?.name || raw?.accountName || raw || "").trim();
      if (!name) return;
      const key = name.toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      list.push({ name, isNonCash });
    };
    cashAccounts.forEach((a) => pushAcc(a, false));
    nonCashAccounts.forEach((a) => pushAcc(a, true));
    if (list.length === 0) {
      configuredAccounts.forEach((a) => pushAcc(a, false));
    }
    return list;
  }, [cashAccounts, nonCashAccounts, configuredAccounts]);

  const allImportAccounts = useMemo(() => guidedAccounts.map((a) => a.name), [guidedAccounts]);

  const [activeAccountIdx, setActiveAccountIdx] = useState(0);
  const [checkedAccounts, setCheckedAccounts] = useState(() => new Set());
  const [pasteText, setPasteText] = useState("");
  const [parsingImport, setParsingImport] = useState(false);
  const [previewItems, setPreviewItems] = useState([]);
  const [importWarnings, setImportWarnings] = useState([]);
  const [importError, setImportError] = useState("");
  const [addingUnrecon, setAddingUnrecon] = useState(false);
  const [removingUnreconIdx, setRemovingUnreconIdx] = useState(-1);
  const fileInputRef = useRef(null);

  useEffect(() => {
    setActiveAccountIdx(0);
    setCheckedAccounts(new Set());
    setPasteText("");
    setPreviewItems([]);
    setImportError("");
    setImportWarnings([]);
    setShowTxPreview(false);
    setFeedSummary("");
    setInitError("");
  }, [clientName, tabName]);

  useEffect(() => {
    if (guidedAccounts.length > 0 && activeAccountIdx >= guidedAccounts.length) {
      setActiveAccountIdx(0);
    }
  }, [guidedAccounts.length, activeAccountIdx]);

  const currentAcc = guidedAccounts[activeAccountIdx] || { name: "", isNonCash: false };
  const uploadAccount = currentAcc.name;

  const savedBreakdown = useMemo(
    () => (targetMonthKey ? cashMeta?.bankBreakdownsByMonth?.[targetMonthKey] || null : null),
    [cashMeta?.bankBreakdownsByMonth, targetMonthKey]
  );
  const savedClosingInfo = useMemo(
    () => (targetMonthKey ? cashMeta?.actualClosingByMonth?.[targetMonthKey] || null : null),
    [cashMeta?.actualClosingByMonth, targetMonthKey]
  );

  const reconClosingNumeric = useMemo(() => {
    if (!reconData?.rows || !targetCol) return null;
    const tIdx = (reconData.selectedCols || []).findIndex((c) => c.colIdx === targetCol.colIdx);
    if (tIdx === -1) return null;
    const actualRow = reconData.rows.find((r) =>
      String(r?.label || "").toLowerCase().includes("actual closing balance")
    );
    const cell = actualRow?.cells?.[tIdx];
    if (!cell) return null;
    if (cell.numVal !== null && cell.numVal !== undefined && Number.isFinite(Number(cell.numVal))) {
      return round2(Number(cell.numVal));
    }
    const rawStr = String(cell.v ?? "").trim();
    if (rawStr !== "") return round2(parseReconMoney(rawStr));
    return null;
  }, [reconData, targetCol]);

  const effectiveSavedClosingTotal = useMemo(() => {
    if (
      savedClosingInfo?.hasActualValue &&
      savedClosingInfo?.numericValue !== null &&
      savedClosingInfo?.numericValue !== undefined &&
      Number.isFinite(Number(savedClosingInfo.numericValue))
    ) {
      return round2(Number(savedClosingInfo.numericValue));
    }
    if (
      savedBreakdown &&
      Array.isArray(savedBreakdown.accounts) &&
      savedBreakdown.accounts.length > 0 &&
      Number.isFinite(Number(savedBreakdown.total))
    ) {
      return round2(Number(savedBreakdown.total));
    }
    return reconClosingNumeric;
  }, [savedClosingInfo, savedBreakdown, reconClosingNumeric]);

  useEffect(() => {
    const next = {};
    const savedAccts = Array.isArray(savedBreakdown?.accounts) ? savedBreakdown.accounts : [];
    const usedSavedIdx = new Set();
    const allInferredPositional =
      savedAccts.length > 0 &&
      savedAccts.length === configuredAccounts.length &&
      savedAccts.every((a) => a?.labelsInferred || /^account\s+\d+$/i.test(String(a?.name || "").trim()));

    configuredAccounts.forEach((acc, cfgIdx) => {
      let matchIdx = -1;
      if (allInferredPositional) {
        matchIdx = cfgIdx;
      } else {
        const cfgId = String(acc.accountId || "").trim().toLowerCase();
        const cfgNorm = normalizeAccMatchKey(acc.name);
        savedAccts.forEach((s, sIdx) => {
          if (matchIdx !== -1 || usedSavedIdx.has(sIdx)) return;
          const sId = String(s?.accountId || s?.id || "").trim().toLowerCase();
          const sNorm = normalizeAccMatchKey(s?.name || s?.accountName || "");
          if ((cfgId && sId && cfgId === sId) || (cfgNorm && sNorm && cfgNorm === sNorm)) {
            matchIdx = sIdx;
          }
        });
      }

      if (matchIdx !== -1 && savedAccts[matchIdx]) {
        usedSavedIdx.add(matchIdx);
        const amt = Number(savedAccts[matchIdx].amount);
        next[acc.name] = Number.isFinite(amt) ? amt.toFixed(2) : "";
      } else if (
        savedAccts.length === 0 &&
        configuredAccounts.length === 1 &&
        effectiveSavedClosingTotal !== null
      ) {
        next[acc.name] = effectiveSavedClosingTotal.toFixed(2);
      } else {
        next[acc.name] = "";
      }
    });

    savedAccts.forEach((s, sIdx) => {
      if (usedSavedIdx.has(sIdx)) return;
      const nm = String(s?.name || s?.accountName || "").trim();
      if (nm && !(nm in next)) {
        const amt = Number(s.amount);
        next[nm] = Number.isFinite(amt) ? amt.toFixed(2) : "";
      }
    });

    setBalanceInputs(next);
  }, [configuredAccounts, savedBreakdown, targetMonthKey, effectiveSavedClosingTotal]);

  const displayAccountNames = useMemo(() => {
    const names = [];
    for (const a of configuredAccounts) {
      if (!names.includes(a.name)) names.push(a.name);
    }
    for (const nm of Object.keys(balanceInputs)) {
      if (nm && !names.includes(nm)) names.push(nm);
    }
    return names;
  }, [configuredAccounts, balanceInputs]);

  const liveClosingTotal = useMemo(() => {
    let sum = 0;
    let hasAny = false;
    for (const nm of displayAccountNames) {
      const raw = String(balanceInputs[nm] ?? "").trim();
      if (raw !== "") {
        hasAny = true;
        sum += parseReconMoney(raw);
      }
    }
    return { total: round2(sum), hasAny };
  }, [displayAccountNames, balanceInputs]);

  const hasCombinedOnlySaved = Boolean(
    effectiveSavedClosingTotal !== null &&
      !liveClosingTotal.hasAny &&
      displayAccountNames.length > 1
  );

  const fmtErr = useCallback(
    (msg, fallback) => {
      const raw = msg || fallback;
      return isAdmin ? raw : sanitizeSpreadsheetTerms(raw);
    },
    [isAdmin]
  );

  const handleInitMonth = useCallback(async () => {
    if (isReadOnly || !clientId || !tabName) return;
    setInitializingTab(true);
    setInitError("");
    try {
      const resp = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "ensure_recon_tab",
          clientId,
          clientName,
          tabName,
          targetMonthKey,
          targetDateInput: targetMonthKey ? `${targetMonthKey}-01` : new Date().toISOString(),
        }),
      });
      const json = await resp.json().catch(() => ({}));
      if (!resp.ok || !json.success) {
        throw new Error(json.error || "Could not initialise month workspace.");
      }
      await onReconRefresh?.();
    } catch (err) {
      setInitError(fmtErr(err?.message, "Could not initialise month workspace."));
    } finally {
      setInitializingTab(false);
    }
  }, [isReadOnly, clientId, clientName, tabName, targetMonthKey, onReconRefresh, fmtErr]);

  useEffect(() => {
    const key = `${clientId || ""}::${tabName || ""}`;
    if (
      reconData &&
      !hasTargetTab &&
      !initializingTab &&
      !isReadOnly &&
      clientId &&
      tabName &&
      autoInitRef.current !== key
    ) {
      autoInitRef.current = key;
      handleInitMonth();
    }
  }, [reconData, hasTargetTab, initializingTab, isReadOnly, clientId, tabName, handleInitMonth]);

  const handleAutofetchBalances = async () => {
    if (isReadOnly || !clientName || !targetMonthKey) return;
    setFetchingBalances(true);
    setBalanceError("");
    try {
      const resp = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "eom_autofetch_cash_balances",
          monthKey: targetMonthKey,
          forceRefresh: true,
          clients: [{ ...(clientId ? { clientId } : {}), clientName }],
        }),
      });
      const json = await resp.json().catch(() => ({}));
      if (!resp.ok || !json.success) {
        throw new Error(json.error || "Could not fetch closing bank balances.");
      }
      const match =
        (json.results || []).find(
          (r) => r?.clientName?.toLowerCase() === clientName.toLowerCase()
        ) ||
        json.results?.[0] ||
        null;
      setFetchedBalanceResult(match);
      if (!match) {
        setBalanceError("No closing balance data returned from accounting.");
      } else if (match.status === "no_integration") {
        setBalanceError("No accounting integration is connected for this client.");
      }
    } catch (err) {
      setBalanceError(fmtErr(err?.message, "Could not fetch closing bank balances."));
    } finally {
      setFetchingBalances(false);
    }
  };

  const handleApplyFetchedBalances = () => {
    const accounts = Array.isArray(fetchedBalanceResult?.accounts)
      ? fetchedBalanceResult.accounts
      : [];
    if (accounts.length === 0) return;
    const next = { ...balanceInputs };
    for (const acc of accounts) {
      if (!acc?.included && acc?.included !== undefined) continue;
      const val = acc.hasStatementBalance ? acc.statementBalance : acc.closingXeroBalance;
      if (val !== null && val !== undefined && Number.isFinite(Number(val))) {
        const accNorm = normalizeAccMatchKey(acc.accountName || "");
        const matchName =
          displayAccountNames.find((n) => normalizeAccMatchKey(n) === accNorm) ||
          String(acc.accountName || "").trim();
        if (matchName) {
          next[matchName] = round2(Number(val)).toFixed(2);
        }
      }
    }
    setBalanceInputs(next);
    toast.success("Loaded closing balances from accounting. Review and save to confirm.");
  };

  const handleSaveClosingBalances = async () => {
    if (isReadOnly || !clientName || !targetMonthKey) return;
    setSavingBalances(true);
    setBalanceError("");
    try {
      const bankBreakdown = [];
      for (const nm of displayAccountNames) {
        const raw = String(balanceInputs[nm] ?? "").trim();
        if (raw === "") continue;
        bankBreakdown.push({
          name: nm,
          amount: round2(parseReconMoney(raw)),
        });
      }
      if (bankBreakdown.length === 0) {
        throw new Error("Enter at least one closing bank balance before saving.");
      }
      const amounts = bankBreakdown.map((b) => b.amount);
      const resp = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "eom_save_cash_balance",
          ...(clientId ? { clientId } : {}),
          clientName,
          monthKey: targetMonthKey,
          amounts,
          bankBreakdown,
        }),
      });
      const json = await resp.json().catch(() => ({}));
      if (!resp.ok || !json.success) {
        throw new Error(json.error || "Failed to save closing bank balances.");
      }
      broadcastClientDataChanged({
        clientId,
        clientName,
        scopes: ["cash"],
        source: "guided_recon_closing_balance",
      });
      toast.success(`Saved ${targetMonthLabel} closing bank balance (${formatReconGBP(liveClosingTotal.total)}).`);
      await Promise.all([onCashMetaReload?.(), onReconRefresh?.()]);
    } catch (err) {
      setBalanceError(fmtErr(err?.message, "Failed to save closing bank balances."));
    } finally {
      setSavingBalances(false);
    }
  };

  const accountingToolLabel =
    String(reconData?.da1Platform || bankReconStatus?.accountingTool || "").trim() || "accounting";

  const handleSyncBankFeed = async () => {
    if (isReadOnly || !clientId || !tabName) return;
    setSyncingFeed(true);
    setFeedSummary("");
    try {
      const resp = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "fetch_api_bank_transactions",
          clientId,
          clientName,
          monthKey: targetMonthKey,
        }),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok || !data.success) {
        throw new Error(data.error || "Failed to sync reconciled transactions.");
      }

      const detectedTool = String(data.tool || "").toLowerCase().includes("quick")
        ? "QuickBooks"
        : "Xero";
      const currentDa1 = String(reconData?.da1Platform || "").trim();
      if (data.tool && currentDa1 !== detectedTool) {
        await fetch("/api/triage", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "set_recon_da1_platform",
            clientId,
            clientName,
            tabName,
            platform: detectedTool,
          }),
        }).catch(() => {});
      }

      const incomingTxns = Array.isArray(data.transactions) ? data.transactions : [];
      const defaultCashAcct = String(
        cashAccounts[0]?.name || cashAccounts[0] || configuredAccounts[0]?.name || ""
      ).trim();
      let nextBank = [];
      let nextUnrecon = unreconItems || [];
      let summaryText = "";
      let didMergeRun = false;

      if ((bankTxns || []).length === 0 && (unreconItems || []).length === 0) {
        nextBank = assignReconciledRowNums(
          incomingTxns.map((tx, idx) => ({
            ...tx,
            id: tx.id || `api_${Date.now()}_${idx}`,
            accountName: tx.accountName || defaultCashAcct,
            category:
              tx.category ||
              tx.suggestedCategory ||
              (parseReconMoney(tx.inAmount) > 0 ? "Revenue" : "Outgoings"),
            suggestedCategory:
              tx.suggestedCategory ||
              tx.category ||
              (parseReconMoney(tx.inAmount) > 0 ? "Revenue" : "Outgoings"),
            isReconciled: true,
          }))
        );
        summaryText = `Imported ${nextBank.length} reconciled transactions from ${detectedTool}.`;
      } else {
        didMergeRun = true;
        const merged = performTransactionsUpdate({
          currentBankTxns: bankTxns || [],
          currentUnreconItems: unreconItems || [],
          incomingApiTxns: incomingTxns,
          incomingNonCashTxns: data.nonCashTransactions || [],
        });
        nextBank = assignReconciledRowNums(merged.nextBankTxns || []);
        nextUnrecon = normalizeLoadedUnreconItems(merged.nextUnreconItems || [], {
          nonCashAccounts,
          defaultAccount: defaultCashAcct,
        });
        summaryText = `Checked ${detectedTool}: ${merged.newAddedCount || 0} new, ${merged.matchedFromUnreconCount || 0} unreconciled cleared, ${merged.updatedCount || 0} updated.`;
      }

      const reconciledOnly = nextBank.filter(
        (t) => t && t.isReconciled !== false && !t.unreconRowNum && t.source !== "unreconciled_pasted"
      );
      const saveTxResp = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "sync_recon_bank_transactions",
          clientId,
          clientName,
          tabName,
          transactions: reconciledOnly,
        }),
      });
      const saveTxJson = await saveTxResp.json().catch(() => ({}));
      if (!saveTxResp.ok || !saveTxJson.success) {
        throw new Error(saveTxJson.error || "Failed to save synced transactions.");
      }

      if (didMergeRun && (nextUnrecon.length > 0 || (unreconItems || []).length > 0)) {
        await fetch("/api/triage", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "sync_recon_unreconciled_items",
            clientId,
            clientName,
            tabName,
            unreconciledItems: serializeUnreconItemsForSave(nextUnrecon),
          }),
        }).catch(() => {});
      }

      const reconciledOnlyNext = (nextBank || []).filter(
        (t) => t && t.isReconciled !== false && !t.unreconRowNum && t.source !== "unreconciled_pasted"
      );
      onTxnsUpdated?.(reconciledOnlyNext, nextUnrecon);
      setFeedSummary(summaryText);
      toast.success(summaryText);
      await onReconRefresh?.();
    } catch (err) {
      toast.error(fmtErr(err?.message, "Failed to sync reconciled transactions."));
    } finally {
      setSyncingFeed(false);
    }
  };

  const getItemsForAccount = useCallback(
    (accName) => {
      const target = String(accName || "").trim().toLowerCase();
      const firstCash = String(cashAccounts[0]?.name || cashAccounts[0] || configuredAccounts[0]?.name || "").trim().toLowerCase();
      const firstNonCash = String(nonCashAccounts[0]?.name || nonCashAccounts[0] || "").trim().toLowerCase();
      return (unreconItems || [])
        .map((it, idx) => ({ it, idx }))
        .filter(({ it }) => {
          if (!it) return false;
          const explicit = String(it.accountName || "").trim().toLowerCase();
          if (explicit) return explicit === target;
          const fallback = it.isNonCash ? firstNonCash : firstCash;
          return Boolean(fallback && fallback === target);
        });
    },
    [unreconItems, cashAccounts, nonCashAccounts, configuredAccounts]
  );

  const findNextUncheckedIdx = useCallback(
    (fromIdx, updatedChecked) => {
      for (let i = fromIdx + 1; i < guidedAccounts.length; i++) {
        const nm = guidedAccounts[i].name;
        if (!updatedChecked.has(nm) && getItemsForAccount(nm, guidedAccounts[i].isNonCash).length === 0) {
          return i;
        }
      }
      if (fromIdx + 1 < guidedAccounts.length) return fromIdx + 1;
      return -1;
    },
    [guidedAccounts, getItemsForAccount]
  );

  const handleMarkAccountNone = () => {
    if (!currentAcc.name) return;
    const nextChecked = new Set(checkedAccounts);
    nextChecked.add(currentAcc.name);
    setCheckedAccounts(nextChecked);
    setPasteText("");
    setPreviewItems([]);
    setImportError("");
    setImportWarnings([]);
    const nextIdx = findNextUncheckedIdx(activeAccountIdx, nextChecked);
    if (nextIdx !== -1) {
      setActiveAccountIdx(nextIdx);
      toast.info(`Marked ${currentAcc.name} as having no unreconciled lines. Next: ${guidedAccounts[nextIdx].name}.`);
    } else {
      toast.success("All tracked accounts checked for unreconciled statement lines.");
    }
  };

  const runParseUnreconciled = async (payload) => {
    setParsingImport(true);
    setImportError("");
    setImportWarnings([]);
    try {
      const resp = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "parse_unreconciled_items",
          ...payload,
          monthKey: targetMonthKey,
          clientName,
          clientId,
          plAccountOptions: reconData?.plAccountOptions || [],
          existingTransactions: bankTxns || [],
          knownContractors: reconData?.contractorsBreakdown?.pulseContractors || [],
          knownCustomers: reconData?.revenueBreakdown?.pulseInvoices || [],
          isNonCash: currentAcc.isNonCash || isNonCashAccountName(uploadAccount, nonCashAccounts),
        }),
      });
      const json = await resp.json().catch(() => ({}));
      if (!resp.ok || !json.success) {
        throw new Error(json.error || "Could not parse statement lines.");
      }
      const parsed = (json.validItems || json.items || []).map((it, idx) => ({
        ...it,
        _previewId: `prev_${Date.now()}_${idx}`,
        _selected: it.isInTargetMonth !== false && it.isUnreconSection !== false,
        accountName: uploadAccount || it.accountName || "",
        isNonCash: currentAcc.isNonCash || isNonCashAccountName(uploadAccount, nonCashAccounts),
        category:
          it.category ||
          it.suggestedCategory ||
          (parseReconMoney(it.inAmount) > 0 ? "Revenue" : "Outgoings"),
        vatApplies: it.vatApplies || "No",
      }));
      setPreviewItems(parsed);
      if (Array.isArray(json.warnings)) {
        setImportWarnings(json.warnings.map((w) => fmtErr(String(w || ""), "")).filter(Boolean));
      }
      if (parsed.length === 0) {
        setImportError(`No unreconciled statement lines in ${targetMonthLabel} were detected for ${uploadAccount || "this account"}.`);
      }
    } catch (err) {
      setImportError(fmtErr(err?.message, "Could not parse statement lines."));
    } finally {
      setParsingImport(false);
    }
  };

  const handleFileChange = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    try {
      const XLSX = /** @type {any} */ (await import("xlsx"));
      const buf = await file.arrayBuffer();
      const wb = XLSX.read(buf, { type: "array", raw: false, dateNF: "yyyy-mm-dd" });
      const firstSheet = wb.SheetNames[0];
      const rows = XLSX.utils.sheet_to_json(wb.Sheets[firstSheet], { header: 1, raw: false, defval: "" });
      await runParseUnreconciled({ rows });
    } catch (err) {
      setImportError(fmtErr(err?.message, "Could not read uploaded file."));
    }
  };

  const handleAddPreviewItems = async () => {
    const chosen = previewItems.filter((it) => it._selected);
    if (chosen.length === 0) return;
    setAddingUnrecon(true);
    setImportError("");
    try {
      const cleaned = normalizeLoadedUnreconItems(
        chosen.map((it) => {
          const { _previewId, _selected, ...rest } = it;
          return {
            ...rest,
            accountName: uploadAccount || rest.accountName || "",
            isNonCash: currentAcc.isNonCash || isNonCashAccountName(uploadAccount || rest.accountName, nonCashAccounts),
            source: "unreconciled_pasted",
            isReconciled: false,
          };
        }),
        { nonCashAccounts, defaultAccount: allImportAccounts[0] || "" }
      );
      const nextUnrecon = [...(unreconItems || []), ...cleaned];
      const resp = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "sync_recon_unreconciled_items",
          clientId,
          clientName,
          tabName,
          unreconciledItems: serializeUnreconItemsForSave(nextUnrecon),
        }),
      });
      const json = await resp.json().catch(() => ({}));
      if (!resp.ok || !json.success) {
        throw new Error(json.error || "Failed to save unreconciled statement lines.");
      }
      onTxnsUpdated?.(reconciledTxns, nextUnrecon);
      setPreviewItems([]);
      setPasteText("");

      const nextChecked = new Set(checkedAccounts);
      if (uploadAccount) nextChecked.add(uploadAccount);
      setCheckedAccounts(nextChecked);
      const nextIdx = findNextUncheckedIdx(activeAccountIdx, nextChecked);
      if (nextIdx !== -1 && nextIdx !== activeAccountIdx) {
        setActiveAccountIdx(nextIdx);
        toast.success(`Saved ${cleaned.length} line${cleaned.length === 1 ? "" : "s"} for ${uploadAccount}. Now checking ${guidedAccounts[nextIdx].name}.`);
      } else {
        toast.success(`Added ${cleaned.length} unreconciled line${cleaned.length === 1 ? "" : "s"} for ${uploadAccount || "this account"}.`);
      }
      await onReconRefresh?.();
    } catch (err) {
      setImportError(fmtErr(err?.message, "Failed to save unreconciled statement lines."));
    } finally {
      setAddingUnrecon(false);
    }
  };

  const handleRemoveSavedUnrecon = async (origIdx) => {
    if (isReadOnly) return;
    setRemovingUnreconIdx(origIdx);
    try {
      const nextUnrecon = (unreconItems || []).filter((_, idx) => idx !== origIdx);
      const resp = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "sync_recon_unreconciled_items",
          clientId,
          clientName,
          tabName,
          unreconciledItems: serializeUnreconItemsForSave(nextUnrecon),
        }),
      });
      const json = await resp.json().catch(() => ({}));
      if (!resp.ok || !json.success) {
        throw new Error(json.error || "Failed to remove unreconciled line.");
      }
      onTxnsUpdated?.(reconciledTxns, nextUnrecon);
      toast.success("Removed unreconciled statement line.");
      await onReconRefresh?.();
    } catch (err) {
      toast.error(fmtErr(err?.message, "Failed to remove unreconciled line."));
    } finally {
      setRemovingUnreconIdx(-1);
    }
  };

  const reconciledTxns = useMemo(
    () =>
      (bankTxns || []).filter(
        (t) => t && t.isReconciled !== false && !t.unreconRowNum && t.source !== "unreconciled_pasted"
      ),
    [bankTxns]
  );
  const reconciledCount = reconciledTxns.length;
  const unreconciledCount = (unreconItems || []).length;
  const hasExistingTransactions = reconciledCount > 0 || unreconciledCount > 0;
  const currentAccSavedItems = useMemo(
    () => (currentAcc.name ? getItemsForAccount(currentAcc.name, currentAcc.isNonCash) : []),
    [currentAcc.name, currentAcc.isNonCash, getItemsForAccount]
  );

  const bankReconAccountDiffSet = useMemo(() => {
    const s = new Set();
    for (const acc of bankReconStatus?.accounts || []) {
      const hasDiff =
        Boolean(acc?.hasDiff) ||
        Math.abs(Number(acc?.diff || 0)) >= 0.05 ||
        Number(acc?.unreconciledCount || 0) > 0;
      if (hasDiff) {
        const key = normalizeAccMatchKey(acc?.accountName || acc?.name || "");
        if (key) s.add(key);
      }
    }
    return s;
  }, [bankReconStatus]);

  if (!hasTargetTab) {
    return (
      <div style={{
        background: "#ffffff",
        border: "1px solid #e2e8f0",
        borderRadius: "12px",
        padding: "32px",
        textAlign: "center",
      }}>
        {initializingTab ? (
          <div style={{ display: "inline-flex", alignItems: "center", gap: "10px", fontSize: "13.5px", color: "#334155" }}>
            <Spinner size={16} />
            <span>Preparing {targetMonthLabel} reconciliation workspace...</span>
          </div>
        ) : (
          <>
            <h3 style={{ margin: "0 0 8px", fontSize: "16px", fontWeight: "700", color: "#0f172a" }}>
              Ready to start {targetMonthLabel} reconciliation
            </h3>
            <p style={{ margin: "0 auto 14px", maxWidth: "520px", fontSize: "13px", color: "#64748b", lineHeight: 1.5 }}>
              {initError || `No reconciliation workspace exists for ${targetMonthLabel} yet. Initialise it below to begin.`}
            </p>
            <button
              type="button"
              disabled={isReadOnly}
              onClick={handleInitMonth}
              style={{
                padding: "9px 18px",
                background: "#0047AB",
                color: "#ffffff",
                border: "none",
                borderRadius: "8px",
                fontSize: "13px",
                fontWeight: "600",
                cursor: isReadOnly ? "not-allowed" : "pointer",
              }}
            >
              Initialise month workspace
            </button>
          </>
        )}
      </div>
    );
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "18px" }}>
      {/* Card 1: Closing bank balances */}
      <div style={{
        background: "#ffffff",
        border: "1px solid #e2e8f0",
        borderRadius: "12px",
        padding: "18px 20px",
      }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "12px", flexWrap: "wrap", marginBottom: "14px" }}>
          <div>
            <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
              <h3 style={{ margin: 0, fontSize: "15px", fontWeight: "700", color: "#0f172a" }}>
                Closing bank balances
              </h3>
              {effectiveSavedClosingTotal !== null && (
                <span style={{
                  padding: "2px 9px",
                  borderRadius: "999px",
                  background: "#dcfce7",
                  border: "1px solid #86efac",
                  color: "#166534",
                  fontSize: "11.5px",
                  fontWeight: "700",
                }}>
                  Saved: {formatReconGBP(effectiveSavedClosingTotal)}
                </span>
              )}
            </div>
            <p style={{ margin: "4px 0 0", fontSize: "12.5px", color: "#64748b" }}>
              Verify month-end statement balances as of the end of {targetMonthLabel}.
            </p>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
            <button
              type="button"
              disabled={fetchingBalances || isReadOnly}
              onClick={handleAutofetchBalances}
              style={{
                padding: "6px 12px",
                background: "#f8fafc",
                border: "1px solid #cbd5e1",
                borderRadius: "7px",
                color: "#0f172a",
                fontSize: "12px",
                fontWeight: "600",
                cursor: fetchingBalances || isReadOnly ? "not-allowed" : "pointer",
                display: "inline-flex",
                alignItems: "center",
                gap: "6px",
              }}
            >
              {fetchingBalances && <Spinner size={12} />}
              <span>Fetch from accounting</span>
            </button>
            {fetchedBalanceResult?.accounts?.length > 0 && (
              <button
                type="button"
                disabled={isReadOnly}
                onClick={handleApplyFetchedBalances}
                style={{
                  padding: "6px 12px",
                  background: "#eff6ff",
                  border: "1px solid #bfdbfe",
                  borderRadius: "7px",
                  color: "#1d4ed8",
                  fontSize: "12px",
                  fontWeight: "600",
                  cursor: isReadOnly ? "not-allowed" : "pointer",
                }}
              >
                Use fetched balances
              </button>
            )}
          </div>
        </div>

        {hasCombinedOnlySaved && (
          <div style={{
            padding: "9px 12px",
            marginBottom: "12px",
            background: "#eff6ff",
            border: "1px solid #bfdbfe",
            borderRadius: "7px",
            color: "#1e40af",
            fontSize: "12px",
          }}>
            A combined closing balance of <strong>{formatReconGBP(effectiveSavedClosingTotal)}</strong> is already saved for {targetMonthLabel}. Enter or fetch individual account balances below only if you want to update the per-account split.
          </div>
        )}

        {balanceError && (
          <div style={{
            padding: "8px 12px",
            marginBottom: "12px",
            background: "#fef2f2",
            border: "1px solid #fecaca",
            borderRadius: "7px",
            color: "#991b1b",
            fontSize: "12px",
          }}>
            {balanceError}
          </div>
        )}

        <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
          {displayAccountNames.length === 0 ? (
            <div style={{ fontSize: "12.5px", color: "#64748b", padding: "10px 0" }}>
              No bank accounts configured yet. Click Fetch from accounting to discover active accounts.
            </div>
          ) : (
            displayAccountNames.map((name) => {
              const cfg = configuredAccounts.find((a) => a.name === name);
              const fetchedAcct = (fetchedBalanceResult?.accounts || []).find(
                (a) => normalizeAccMatchKey(a?.accountName || "") === normalizeAccMatchKey(name)
              );
              const isTaxReserve = cfg?.role === "tax_reserve";
              return (
                <div
                  key={name}
                  style={{
                    display: "grid",
                    gridTemplateColumns: "minmax(180px, 1.5fr) minmax(140px, 1fr) 160px",
                    alignItems: "center",
                    gap: "12px",
                    padding: "8px 10px",
                    background: "#f8fafc",
                    border: "1px solid #e2e8f0",
                    borderRadius: "8px",
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: "8px", minWidth: 0 }}>
                    <span style={{ fontSize: "13px", fontWeight: "600", color: "#0f172a", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {name}
                    </span>
                    {isTaxReserve && (
                      <span style={{
                        padding: "1px 6px",
                        borderRadius: "999px",
                        background: "#fef3c7",
                        color: "#92400e",
                        fontSize: "10px",
                        fontWeight: "600",
                        whiteSpace: "nowrap",
                      }}>
                        Tax reserve
                      </span>
                    )}
                  </div>
                  <div style={{ fontSize: "11.5px", color: "#64748b" }}>
                    {fetchedAcct ? (
                      <>
                        {fetchedAcct.hasStatementBalance
                          ? `Statement: ${formatReconGBP(fetchedAcct.statementBalance)}`
                          : `Ledger: ${formatReconGBP(fetchedAcct.closingXeroBalance)}`}
                      </>
                    ) : (
                      <span>Not fetched</span>
                    )}
                  </div>
                  <input
                    type="text"
                    disabled={isReadOnly}
                    value={balanceInputs[name] ?? ""}
                    onChange={(e) => setBalanceInputs((prev) => ({ ...prev, [name]: e.target.value }))}
                    placeholder="0.00"
                    style={{
                      width: "100%",
                      padding: "6px 10px",
                      border: "1px solid #cbd5e1",
                      borderRadius: "6px",
                      fontSize: "13px",
                      textAlign: "right",
                      fontVariantNumeric: "tabular-nums",
                      background: "#ffffff",
                      boxSizing: "border-box",
                    }}
                  />
                </div>
              );
            })
          )}
        </div>

        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "12px", marginTop: "14px", flexWrap: "wrap" }}>
          <div style={{ display: "flex", alignItems: "center", gap: "16px", fontSize: "12.5px", color: "#334155", flexWrap: "wrap" }}>
            <span>
              Entered total: <strong>{liveClosingTotal.hasAny ? formatReconGBP(liveClosingTotal.total) : "—"}</strong>
            </span>
            <span>
              Saved closing balance:{" "}
              <strong>
                {effectiveSavedClosingTotal !== null
                  ? formatReconGBP(effectiveSavedClosingTotal)
                  : "Not saved"}
              </strong>
            </span>
          </div>
          <button
            type="button"
            disabled={savingBalances || isReadOnly || !liveClosingTotal.hasAny}
            onClick={handleSaveClosingBalances}
            style={{
              padding: "7px 14px",
              background: "#0047AB",
              color: "#ffffff",
              border: "none",
              borderRadius: "7px",
              fontSize: "12.5px",
              fontWeight: "600",
              cursor: savingBalances || isReadOnly || !liveClosingTotal.hasAny ? "not-allowed" : "pointer",
              opacity: savingBalances || !liveClosingTotal.hasAny ? 0.65 : 1,
              display: "inline-flex",
              alignItems: "center",
              gap: "6px",
            }}
          >
            {savingBalances && <Spinner size={12} color="#ffffff" />}
            <span>Save closing balances</span>
          </button>
        </div>
      </div>

      {/* Card 2: Reconciled bank transactions */}
      <div style={{
        background: "#ffffff",
        border: "1px solid #e2e8f0",
        borderRadius: "12px",
        padding: "18px 20px",
      }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "12px", flexWrap: "wrap", marginBottom: "12px" }}>
          <div>
            <h3 style={{ margin: "0 0 4px", fontSize: "15px", fontWeight: "700", color: "#0f172a" }}>
              Reconciled bank transactions
            </h3>
            <p style={{ margin: 0, fontSize: "12.5px", color: "#64748b", maxWidth: "660px", lineHeight: 1.45 }}>
              {hasExistingTransactions
                ? `Checks ${accountingToolLabel} for any transactions reconciled since your last import, automatically clears unreconciled lines that have now reconciled, and preserves all categories you have already assigned.`
                : `Pulls all reconciled bank transactions for ${targetMonthLabel} from your connected accounting tool and auto-suggests categories from past rules.`}
            </p>
          </div>
          <button
            type="button"
            disabled={syncingFeed || isReadOnly}
            onClick={handleSyncBankFeed}
            style={{
              padding: "7px 14px",
              background: hasExistingTransactions ? "#f8fafc" : "#0f766e",
              color: hasExistingTransactions ? "#0f172a" : "#ffffff",
              border: hasExistingTransactions ? "1px solid #cbd5e1" : "none",
              borderRadius: "7px",
              fontSize: "12px",
              fontWeight: "600",
              cursor: syncingFeed || isReadOnly ? "not-allowed" : "pointer",
              display: "inline-flex",
              alignItems: "center",
              gap: "6px",
              whiteSpace: "nowrap",
            }}
          >
            {syncingFeed && <Spinner size={12} color={hasExistingTransactions ? "#0f172a" : "#ffffff"} />}
            <span>
              {hasExistingTransactions
                ? "Check for newly reconciled transactions"
                : "Import reconciled transactions from accounting"}
            </span>
          </button>
        </div>

        {hasExistingTransactions ? (
          <div style={{
            padding: "11px 14px",
            background: "#f0fdf4",
            border: "1px solid #bbf7d0",
            borderRadius: "8px",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            gap: "12px",
            flexWrap: "wrap",
          }}>
            <div style={{ fontSize: "12.5px", color: "#166534" }}>
              <strong>
                {reconciledCount} reconciled transaction{reconciledCount === 1 ? "" : "s"}
                {unreconciledCount > 0 ? ` and ${unreconciledCount} unreconciled line${unreconciledCount === 1 ? "" : "s"}` : ""}
              </strong>{" "}
              already loaded for {targetMonthLabel}.
              {feedSummary ? <span style={{ marginLeft: "8px", color: "#0f766e" }}>{feedSummary}</span> : null}
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
              <button
                type="button"
                onClick={() => setShowTxPreview((p) => !p)}
                style={{
                  padding: "5px 10px",
                  borderRadius: "6px",
                  border: "1px solid #86efac",
                  background: "#ffffff",
                  color: "#166534",
                  fontSize: "12px",
                  fontWeight: "600",
                  cursor: "pointer",
                }}
              >
                {showTxPreview ? "Hide preview" : "Show preview"}
              </button>
              <button
                type="button"
                onClick={onJumpToTransactions || onContinue}
                style={{
                  padding: "5px 12px",
                  borderRadius: "6px",
                  border: "none",
                  background: "#15803d",
                  color: "#ffffff",
                  fontSize: "12px",
                  fontWeight: "600",
                  cursor: "pointer",
                }}
              >
                View &amp; categorise transactions (Step 2) →
              </button>
            </div>
          </div>
        ) : (
          <div style={{ display: "flex", gap: "10px", flexWrap: "wrap", alignItems: "center" }}>
            <span style={{ padding: "4px 10px", borderRadius: "999px", background: "#f1f5f9", color: "#475569", fontSize: "12px", fontWeight: "600" }}>
              0 reconciled transactions loaded for {targetMonthLabel}
            </span>
            {feedSummary && (
              <span style={{ fontSize: "12px", color: "#0f766e" }}>{feedSummary}</span>
            )}
          </div>
        )}

        {showTxPreview && reconciledTxns.length > 0 && (
          <div style={{ marginTop: "12px", border: "1px solid #e2e8f0", borderRadius: "8px", overflow: "hidden" }}>
            <div style={{ maxHeight: "230px", overflowY: "auto" }}>
              <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "12px" }}>
                <thead>
                  <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0", textAlign: "left", color: "#475569" }}>
                    <th style={{ padding: "6px 10px", whiteSpace: "nowrap" }}>Date</th>
                    <th style={{ padding: "6px 10px" }}>Payee</th>
                    <th style={{ padding: "6px 10px" }}>Account</th>
                    <th style={{ padding: "6px 10px" }}>Category</th>
                    <th style={{ padding: "6px 10px", textAlign: "right" }}>Amount</th>
                  </tr>
                </thead>
                <tbody>
                  {reconciledTxns.slice(0, 50).map((tx, idx) => (
                    <tr key={tx.id || idx} style={{ borderBottom: "1px solid #f1f5f9" }}>
                      <td style={{ padding: "6px 10px", whiteSpace: "nowrap", color: "#475569" }}>
                        {formatDateDMmmYy(tx.date) || "—"}
                      </td>
                      <td style={{ padding: "6px 10px", color: "#0f172a", fontWeight: "500" }}>
                        {tx.payee || tx.particulars || "Transaction"}
                      </td>
                      <td style={{ padding: "6px 10px", color: "#64748b" }}>{tx.accountName || "—"}</td>
                      <td style={{ padding: "6px 10px", color: "#334155" }}>{getResolvedTxCategory(tx) || "—"}</td>
                      <td style={{ padding: "6px 10px", textAlign: "right", fontVariantNumeric: "tabular-nums", fontWeight: "600" }}>
                        {formatSignedReconGBP(getTxSignedAmount(tx))}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {reconciledTxns.length > 50 && (
              <div style={{ padding: "6px 10px", background: "#f8fafc", fontSize: "11.5px", color: "#64748b", textAlign: "center" }}>
                Showing first 50 of {reconciledTxns.length} transactions. Open Step 2 to view all.
              </div>
            )}
          </div>
        )}
      </div>

      {/* Card 3: Account-by-account unreconciled statement lines */}
      <div style={{
        background: "#ffffff",
        border: "1px solid #e2e8f0",
        borderRadius: "12px",
        padding: "18px 20px",
      }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "12px", flexWrap: "wrap", marginBottom: "12px" }}>
          <div>
            <h3 style={{ margin: "0 0 4px", fontSize: "15px", fontWeight: "700", color: "#0f172a" }}>
              Unreconciled statement lines by account
            </h3>
            <p style={{ margin: 0, fontSize: "12px", color: "#64748b", lineHeight: 1.45, maxWidth: "680px" }}>
              Raw uncategorised bank feed lines are not exposed by the Xero or QuickBooks APIs. Step through each tracked account below to confirm there are no unreconciled statement lines, or upload/paste them from your Bank Reconciliation Summary export. Sign conventions are normalised automatically.
            </p>
          </div>
          {guidedAccounts.length > 0 && (
            <span style={{
              padding: "4px 11px",
              borderRadius: "999px",
              background: currentAcc.isNonCash ? "#f5f3ff" : "#eff6ff",
              border: currentAcc.isNonCash ? "1px solid #ddd6fe" : "1px solid #bfdbfe",
              color: currentAcc.isNonCash ? "#6d28d9" : "#1d4ed8",
              fontSize: "12px",
              fontWeight: "700",
              whiteSpace: "nowrap",
            }}>
              Account {activeAccountIdx + 1} of {guidedAccounts.length}
            </span>
          )}
        </div>

        {/* Account checklist pills */}
        {guidedAccounts.length > 0 && (
          <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", marginBottom: "14px" }}>
            {guidedAccounts.map((acc, idx) => {
              const itemsCount = getItemsForAccount(acc.name, acc.isNonCash).length;
              const isCheckedNone = checkedAccounts.has(acc.name) && itemsCount === 0;
              const isActive = idx === activeAccountIdx;
              const hasDiffFlag = bankReconAccountDiffSet.has(normalizeAccMatchKey(acc.name));
              let badgeText = "Check";
              let badgeColor = "#475569";
              let badgeBg = "#f1f5f9";
              if (itemsCount > 0) {
                badgeText = `${itemsCount} line${itemsCount === 1 ? "" : "s"}`;
                badgeColor = "#166534";
                badgeBg = "#dcfce7";
              } else if (isCheckedNone) {
                badgeText = "None";
                badgeColor = "#166534";
                badgeBg = "#dcfce7";
              } else if (hasDiffFlag) {
                badgeText = "Unreconciled diff";
                badgeColor = "#92400e";
                badgeBg = "#fef3c7";
              }
              return (
                <button
                  key={acc.name}
                  type="button"
                  onClick={() => {
                    setActiveAccountIdx(idx);
                    setPasteText("");
                    setPreviewItems([]);
                    setImportError("");
                    setImportWarnings([]);
                  }}
                  style={{
                    padding: "6px 10px",
                    borderRadius: "8px",
                    border: isActive
                      ? "1.5px solid #0047AB"
                      : hasDiffFlag && itemsCount === 0 && !isCheckedNone
                        ? "1px solid #f59e0b"
                        : "1px solid #cbd5e1",
                    background: isActive ? "#eff6ff" : "#ffffff",
                    color: "#0f172a",
                    fontSize: "12px",
                    fontWeight: isActive ? "700" : "500",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "7px",
                    cursor: "pointer",
                  }}
                >
                  <span>
                    {acc.name}
                    {acc.isNonCash ? " (Non-cash P&L)" : ""}
                  </span>
                  <span style={{
                    padding: "1px 6px",
                    borderRadius: "999px",
                    background: badgeBg,
                    color: badgeColor,
                    fontSize: "10.5px",
                    fontWeight: "600",
                  }}>
                    {badgeText}
                  </span>
                </button>
              );
            })}
          </div>
        )}

        {/* Active account card */}
        <div style={{
          padding: "14px 16px",
          background: "#f8fafc",
          border: currentAcc.isNonCash ? "1px solid #ddd6fe" : "1px solid #cbd5e1",
          borderLeft: currentAcc.isNonCash ? "4px solid #7c3aed" : "4px solid #0047AB",
          borderRadius: "8px",
        }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "10px", flexWrap: "wrap", marginBottom: "10px" }}>
            <div>
              <div style={{ fontSize: "13.5px", fontWeight: "700", color: "#0f172a" }}>
                Check unreconciled statement lines for {currentAcc.name || "default account"}
              </div>
              <div style={{ fontSize: "11.5px", color: currentAcc.isNonCash ? "#6d28d9" : "#64748b", marginTop: "2px" }}>
                {currentAcc.isNonCash
                  ? "Non-cash account · Lines feed P&L additions only and do not affect cashflow totals."
                  : "Cash bank account · Lines are included in cashflow totals and automatically cleared once reconciled."}
              </div>
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
              <input
                ref={fileInputRef}
                type="file"
                accept=".xlsx,.xls,.csv"
                onChange={handleFileChange}
                style={{ display: "none" }}
              />
              <button
                type="button"
                disabled={parsingImport || isReadOnly}
                onClick={() => fileInputRef.current?.click()}
                style={{
                  padding: "5px 11px",
                  background: "#ffffff",
                  border: "1px solid #cbd5e1",
                  borderRadius: "6px",
                  color: "#334155",
                  fontSize: "12px",
                  fontWeight: "600",
                  cursor: parsingImport || isReadOnly ? "not-allowed" : "pointer",
                }}
              >
                Upload .xlsx / .csv{currentAcc.name ? ` for ${currentAcc.name}` : ""}
              </button>
              {currentAcc.name && (
                <button
                  type="button"
                  disabled={isReadOnly}
                  onClick={handleMarkAccountNone}
                  style={{
                    padding: "5px 11px",
                    background: "#ffffff",
                    border: "1px solid #86efac",
                    borderRadius: "6px",
                    color: "#166534",
                    fontSize: "12px",
                    fontWeight: "600",
                    cursor: isReadOnly ? "not-allowed" : "pointer",
                  }}
                >
                  No unreconciled lines for {currentAcc.name}
                  {activeAccountIdx + 1 < guidedAccounts.length ? " → Next account" : ""}
                </button>
              )}
            </div>
          </div>

          {currentAccSavedItems.length > 0 && (
            <div style={{ marginBottom: "12px", border: "1px solid #e2e8f0", borderRadius: "7px", background: "#ffffff", overflow: "hidden" }}>
              <div style={{ padding: "6px 10px", background: "#f0fdf4", borderBottom: "1px solid #bbf7d0", fontSize: "11.5px", fontWeight: "600", color: "#166534" }}>
                {currentAccSavedItems.length} saved unreconciled line{currentAccSavedItems.length === 1 ? "" : "s"} for {currentAcc.name}
              </div>
              <div style={{ maxHeight: "180px", overflowY: "auto" }}>
                <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "12px" }}>
                  <thead>
                    <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0", textAlign: "left", color: "#475569" }}>
                      <th style={{ padding: "5px 8px", whiteSpace: "nowrap" }}>Date</th>
                      <th style={{ padding: "5px 8px" }}>Payee</th>
                      <th style={{ padding: "5px 8px" }}>{currentAcc.isNonCash ? "P&L category" : "Category"}</th>
                      <th style={{ padding: "5px 8px", textAlign: "right" }}>Amount</th>
                      <th style={{ padding: "5px 8px", width: "68px" }} />
                    </tr>
                  </thead>
                  <tbody>
                    {currentAccSavedItems.map(({ it, idx }) => (
                      <tr key={it.id || idx} style={{ borderBottom: "1px solid #f1f5f9" }}>
                        <td style={{ padding: "5px 8px", whiteSpace: "nowrap", color: "#475569" }}>
                          {formatDateDMmmYy(it.date) || "—"}
                        </td>
                        <td style={{ padding: "5px 8px", color: "#0f172a" }}>{it.payee || it.particulars || "—"}</td>
                        <td style={{ padding: "5px 8px", color: "#475569" }}>
                          {currentAcc.isNonCash
                            ? it.plCategory || "Unassigned"
                            : `${getResolvedTxCategory(it) || "Outgoings"}${it.plCategory ? ` · ${it.plCategory}` : ""}`}
                        </td>
                        <td style={{ padding: "5px 8px", textAlign: "right", fontVariantNumeric: "tabular-nums", fontWeight: "600" }}>
                          {formatSignedReconGBP(getTxSignedAmount(it))}
                        </td>
                        <td style={{ padding: "5px 8px", textAlign: "right" }}>
                          {!isReadOnly && (
                            <button
                              type="button"
                              disabled={removingUnreconIdx !== -1 || addingUnrecon}
                              onClick={() => handleRemoveSavedUnrecon(idx)}
                              style={{
                                background: "none",
                                border: "none",
                                color: "#b91c1c",
                                fontSize: "11.5px",
                                fontWeight: "600",
                                cursor: (removingUnreconIdx !== -1 || addingUnrecon) ? "wait" : "pointer",
                                opacity: (removingUnreconIdx !== -1 || addingUnrecon) && removingUnreconIdx !== idx ? 0.5 : 1,
                              }}
                            >
                              {removingUnreconIdx === idx ? "..." : "Remove"}
                            </button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          <textarea
            rows={3}
            disabled={isReadOnly}
            value={pasteText}
            onChange={(e) => setPasteText(e.target.value)}
            placeholder={`Paste Bank Reconciliation Summary statement lines for ${currentAcc.name || "this account"} here, or upload an export file above...`}
            style={{
              width: "100%",
              padding: "8px 10px",
              borderRadius: "6px",
              border: "1px solid #cbd5e1",
              fontSize: "12px",
              fontFamily: "inherit",
              boxSizing: "border-box",
              background: "#ffffff",
            }}
          />

          <div style={{ display: "flex", justifyContent: "flex-end", marginTop: "8px", gap: "8px" }}>
            <button
              type="button"
              disabled={parsingImport || isReadOnly || !pasteText.trim()}
              onClick={() => runParseUnreconciled({ rawText: pasteText })}
              style={{
                padding: "5px 12px",
                background: "#334155",
                color: "#ffffff",
                border: "none",
                borderRadius: "6px",
                fontSize: "12px",
                fontWeight: "600",
                cursor: parsingImport || isReadOnly || !pasteText.trim() ? "not-allowed" : "pointer",
                opacity: parsingImport || !pasteText.trim() ? 0.6 : 1,
                display: "inline-flex",
                alignItems: "center",
                gap: "6px",
              }}
            >
              {parsingImport && <Spinner size={11} color="#ffffff" />}
              <span>Parse pasted lines</span>
            </button>
          </div>

          {importError && (
            <div style={{ marginTop: "10px", padding: "8px 10px", borderRadius: "6px", background: "#fef2f2", border: "1px solid #fecaca", color: "#991b1b", fontSize: "12px" }}>
              {importError}
            </div>
          )}

          {importWarnings.length > 0 && (
            <div style={{ marginTop: "8px", padding: "8px 10px", borderRadius: "6px", background: "#fffbeb", border: "1px solid #fde68a", color: "#92400e", fontSize: "11.5px" }}>
              {importWarnings.join(" ")}
            </div>
          )}

          {previewItems.length > 0 && (
            <div style={{ marginTop: "12px", border: "1px solid #cbd5e1", borderRadius: "7px", background: "#ffffff", overflow: "hidden" }}>
              <div style={{ padding: "8px 12px", background: "#f1f5f9", display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px" }}>
                <span style={{ fontSize: "12px", fontWeight: "600", color: "#0f172a" }}>
                  Preview: {previewItems.filter((p) => p._selected).length} of {previewItems.length} selected
                </span>
                <div style={{ display: "flex", gap: "8px" }}>
                  <button
                    type="button"
                    onClick={() => setPreviewItems([])}
                    style={{ padding: "4px 9px", borderRadius: "5px", border: "1px solid #cbd5e1", background: "#ffffff", color: "#475569", fontSize: "11.5px", cursor: "pointer" }}
                  >
                    Clear
                  </button>
                  <button
                    type="button"
                    disabled={addingUnrecon || isReadOnly || previewItems.every((p) => !p._selected)}
                    onClick={handleAddPreviewItems}
                    style={{
                      padding: "4px 11px",
                      borderRadius: "5px",
                      border: "none",
                      background: "#0047AB",
                      color: "#ffffff",
                      fontSize: "11.5px",
                      fontWeight: "600",
                      cursor: addingUnrecon ? "wait" : "pointer",
                    }}
                  >
                    {addingUnrecon ? "Adding..." : `Add unreconciled lines for ${currentAcc.name || "account"}`}
                  </button>
                </div>
              </div>
              <div style={{ maxHeight: "220px", overflowY: "auto" }}>
                <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "12px" }}>
                  <thead>
                    <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0", textAlign: "left" }}>
                      <th style={{ padding: "6px 8px", width: "30px" }} />
                      <th style={{ padding: "6px 8px" }}>Date</th>
                      <th style={{ padding: "6px 8px" }}>Payee</th>
                      <th style={{ padding: "6px 8px" }}>Suggested category</th>
                      <th style={{ padding: "6px 8px", textAlign: "right" }}>Amount</th>
                    </tr>
                  </thead>
                  <tbody>
                    {previewItems.map((it) => {
                      const signed = round2(parseReconMoney(it.inAmount) - parseReconMoney(it.outAmount));
                      return (
                        <tr key={it._previewId} style={{ borderBottom: "1px solid #f1f5f9" }}>
                          <td style={{ padding: "5px 8px" }}>
                            <input
                              type="checkbox"
                              checked={Boolean(it._selected)}
                              onChange={(e) =>
                                setPreviewItems((prev) =>
                                  prev.map((p) => (p._previewId === it._previewId ? { ...p, _selected: e.target.checked } : p))
                                )
                              }
                            />
                          </td>
                          <td style={{ padding: "5px 8px", whiteSpace: "nowrap" }}>{formatDateDMmmYy(it.date) || "—"}</td>
                          <td style={{ padding: "5px 8px" }}>{it.payee || it.particulars || "—"}</td>
                          <td style={{ padding: "5px 8px" }}>
                            <select
                              value={it.category || ""}
                              onChange={(e) => {
                                const nextCat = e.target.value;
                                setPreviewItems((prev) =>
                                  prev.map((p) =>
                                    p._previewId === it._previewId
                                      ? { ...p, category: nextCat, splits: nextCat === "[Split]" ? p.splits : [] }
                                      : p
                                  )
                                );
                              }}
                              style={{ padding: "2px 6px", fontSize: "11.5px", border: "1px solid #cbd5e1", borderRadius: "4px" }}
                            >
                              {(canViewSalaries ? VALID_RECON_CATEGORIES : VALID_RECON_CATEGORIES.filter((c) => !["Salaries", "Dividends"].includes(c))).map((c) => (
                                <option key={c} value={c}>{c}</option>
                              ))}
                              {isSplitTx(it) && (
                                <option value="[Split]">
                                  Split ({Array.isArray(it.splits) && it.splits.length >= 2 ? `${it.splits.length} lines` : "multiple"})
                                </option>
                              )}
                            </select>
                          </td>
                          <td style={{ padding: "5px 8px", textAlign: "right", fontVariantNumeric: "tabular-nums", fontWeight: "600", color: signed >= 0 ? "#166534" : "#0f172a" }}>
                            {formatReconGBP(signed)}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      </div>

      <div style={{ display: "flex", justifyContent: "flex-end" }}>
        <button
          type="button"
          onClick={onContinue}
          style={{
            padding: "9px 18px",
            background: "#0047AB",
            color: "#ffffff",
            border: "none",
            borderRadius: "8px",
            fontSize: "13px",
            fontWeight: "600",
            cursor: "pointer",
          }}
        >
          Continue to categorise transactions
        </button>
      </div>
    </div>
  );
}
