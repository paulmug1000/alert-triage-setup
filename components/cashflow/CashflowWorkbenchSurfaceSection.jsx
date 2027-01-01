// Extracted verbatim from components/CashflowWorkbenchView.jsx (main JSX surface & styled-jsx).

import React, { useMemo } from "react";
import DeferredSearchInput from "../DeferredSearchInput";
import SalariesBreakdownDrawer from "../SalariesBreakdownDrawer";
import Spinner from "../Spinner";
import TaxTransferBreakdownDrawer from "../TaxTransferBreakdownDrawer";
import { dismissToast } from "../../utils/toastManager";
import { formatDateDMmmYy, formatTaxTotalTooltip } from "../../utils/cashflowComparisonHelpers";
import { sanitizeSpreadsheetTerms } from "../../utils/helpers";
import { AlignedBreakdownView, CATEGORY_COLORS, VALID_RECON_CATEGORIES, formatAmount2DP, formatGBP, parseAmount } from "../CashflowWorkbenchView";

export function CashflowWorkbenchSurfaceSection({ ctx }) {
  const {
    activeRightTab,
    applyingRecon,
    applyingReconRow,
    applyingSalariesNote,
    bankTxns,
    canViewSalaries = true,
    cashAccounts,
    catCounts,
    categoryFilterOptions,
    contractorsComparison,
    customModal,
    da1Platform,
    defaultAccount,
    directCostsComparison,
    dismissingNew,
    displayedParsedItems,
    distinctAccounts,
    distinctFilterAccounts,
    eomMonthKey,
    fetchingApi,
    filterAccount,
    filterCategory,
    filterOnlyUnreconSection,
    filteredNonCashUnreconItems,
    filteredTxns,
    getResolvedCategory,
    groupByAccount,
    groupedElements,
    guidedCashAccountIdx,
    guidedReviewSearch,
    guidedStep,
    guidedUnreconAccounts,
    handleApplySalariesNote,
    handleApplyUnreconciled,
    handleCategoryChange,
    handleDeselectAll,
    handleDismissAllNew,
    handleDropFile,
    handleFetchApiTxns,
    handleFileUpload,
    handleFinishGuidedSetup,
    handleParsePaste,
    handlePromptDeleteUnrecon,
    handleSelectAll,
    handleSelectInMonth,
    handleToggleItem,
    handleUnreconCategoryChange,
    handleUnreconVatToggle,
    handleUpdateDa1Platform,
    hasStartedRecon,
    isAdmin,
    isCombinedTransferMode,
    isDragOver,
    isFinishingGuided,
    isGuidedSetupOpen,
    isNonCashAccountName,
    isReadOnly,
    isReconUsedForRow,
    isReconUsedForTransfer,
    isRefreshing,
    liveCategoryTotals,
    liveContractorsBankItems,
    liveDirectCostsBankItems,
    liveRevenueBankItems,
    liveSettlementVariances,
    localCombinedTransferTxVal,
    localGetCategoryTxAmount,
    matchingActuals,
    newTxnsCount,
    nextCol,
    nonCashAccounts,
    nonCashUnreconItems,
    onApplyVarianceNote,
    onOpenNote,
    onOpenOffsetModal,
    onRequestMatchAll,
    onStartEdit,
    onSwitchToMatrix,
    onToggleResolved,
    onUseCombinedTransferRecon,
    onUseReconFigures,
    parsedItems,
    parsedPreview,
    pasteParsing,
    pasteRawText,
    reconData,
    resolvingCellKey,
    revenueComparison,
    reviewNonCashItems,
    reviewTxns,
    salariesDrawerOpen,
    sanitizedPulseContractors,
    sanitizedPulseDirectCosts,
    sanitizedPulseInvoices,
    searchTerm,
    selectedClient,
    selectedUploadAccount,
    setActiveRightTab,
    setBankTxns,
    setCustomModal,
    setFilterAccount,
    setFilterCategory,
    setFilterOnlyUnreconSection,
    setGroupByAccount,
    setGuidedCashAccountIdx,
    setGuidedReviewSearch,
    setGuidedStep,
    setIsDragOver,
    setIsGuidedSetupOpen,
    setParsedItems,
    setParsedPreview,
    setPasteRawText,
    setSalariesDrawerOpen,
    setSearchTerm,
    setSelectedUploadAccount,
    setShowPasteModal,
    setShowSetupCompletePopup,
    setShowSkippedAccordion,
    setStaffBreakdownOpen,
    setTaxDrawerOpen,
    setTaxTxnsListOpen,
    setUnreconItems,
    setUploadMode,
    showPasteModal,
    showSetupCompletePopup,
    showSkippedAccordion,
    staffBreakdownOpen,
    syncing,
    tabError,
    targetCol,
    taxBreakdown,
    taxDrawerOpen,
    taxTxnsListOpen,
    unassignedOutgoingsCount,
    unreconItems,
    updatingDa1,
    updatingTxns,
    uploadMode,
  } = ctx;

  const accountGroupCounts = useMemo(() => {
    const map = new Map();
    if (!groupByAccount) return map;
    for (const t of filteredTxns || []) {
      const key = t.accountName || defaultAccount || "Unassigned account";
      map.set(key, (map.get(key) || 0) + 1);
    }
    return map;
  }, [groupByAccount, filteredTxns, defaultAccount]);

  const basePlAccountOptions = useMemo(
    () => Array.from(new Set((reconData?.plAccountOptions || []).filter((c) => c && c !== "Not an expense" && c !== "Outgoings"))),
    [reconData?.plAccountOptions]
  );
  const basePlAccountSet = useMemo(() => new Set(basePlAccountOptions), [basePlAccountOptions]);
  const getRowPlOptions = (plCategory) =>
    plCategory && plCategory !== "Not an expense" && plCategory !== "Outgoings" && !basePlAccountSet.has(plCategory)
      ? [...basePlAccountOptions, plCategory]
      : basePlAccountOptions;

  const visibleReconCategories = useMemo(
    () => (canViewSalaries ? VALID_RECON_CATEGORIES : VALID_RECON_CATEGORIES.filter((c) => !["Salaries", "Dividends"].includes(c))),
    [canViewSalaries]
  );

  const visibleCategoryFilterOptions = useMemo(
    () => (canViewSalaries ? categoryFilterOptions : categoryFilterOptions.filter((c) => !["Salaries", "Dividends"].includes(c))),
    [canViewSalaries, categoryFilterOptions]
  );

  const formatReconCatLabel = (cat) => (!isAdmin && cat === "Outgoings" ? "Expenses & contractors" : cat);

  return (

    <div style={{ width: "100%", maxWidth: "100%", boxSizing: "border-box", display: "flex", flexDirection: "column", gap: "14px" }}>
      {/* Banner for new bank transactions */}
      {newTxnsCount > 0 && (
        <div style={{
          padding: "8px 14px",
          background: "#f0fdf4",
          border: "1px solid #86efac",
          borderRadius: "8px",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "12px"
        }}>
          <div style={{ display: "flex", alignItems: "center", gap: "8px", fontSize: "12px", color: "#166534", fontWeight: "600" }}>
            
            <span>{newTxnsCount} new bank transaction{newTxnsCount !== 1 ? "s" : ""} imported</span>
          </div>
          <button
            type="button"
            onClick={() => !isReadOnly && handleDismissAllNew(false)}
            disabled={isReadOnly || dismissingNew}
            style={{
              padding: "4px 10px",
              background: "#ffffff",
              color: "#166534",
              border: "1px solid #86efac",
              borderRadius: "5px",
              fontSize: "11px",
              fontWeight: "700",
              cursor: isReadOnly ? "not-allowed" : (dismissingNew ? "wait" : "pointer"),
              opacity: isReadOnly ? 0.6 : 1,
              display: "flex",
              alignItems: "center",
              gap: "4px"
            }}
          >
            {dismissingNew ? <Spinner size={11} /> : "✓"} Mark all as reviewed
          </button>
        </div>
      )}

      {!hasStartedRecon ? (
        <div style={{
          textAlign: "center",
          padding: "70px 24px",
          background: "#ffffff",
          borderRadius: "12px",
          border: "1px solid #cbd5e1",
          boxShadow: "0 1px 3px rgba(0,0,0,0.03)",
          maxWidth: "580px",
          margin: "40px auto",
          display: "flex",
          flexDirection: "column",
          alignItems: "center"
        }}>
          <h3 style={{ fontSize: "18px", fontWeight: "700", color: "#0f172a", margin: "0 0 8px" }}>
            Get started with {reconData?.targetMonthLabel || "this month"}
          </h3>
          <p style={{ fontSize: "13px", color: "#64748b", margin: "0 0 24px", lineHeight: "1.5", maxWidth: "420px" }}>
            This month does not have any bank transactions or unreconciled items yet. Click get started to launch the guided reconciliation setup.
          </p>
          <button
            type="button"
            disabled={isReadOnly}
            onClick={() => {
              if (isReadOnly) return;
              setGuidedStep(1);
              setGuidedCashAccountIdx(0);
              setIsGuidedSetupOpen(true);
            }}
            style={{
              padding: "10px 24px",
              background: isReadOnly ? "#94a3b8" : "#0284c7",
              color: "#ffffff",
              border: "none",
              borderRadius: "8px",
              fontSize: "14px",
              fontWeight: "600",
              cursor: isReadOnly ? "not-allowed" : "pointer",
              opacity: isReadOnly ? 0.65 : 1,
              boxShadow: isReadOnly ? "none" : "0 2px 4px rgba(2, 132, 199, 0.2)"
            }}
          >
            Get started
          </button>
        </div>
      ) : (
        <>
          {/* Messages */}
          {tabError && (
            <div style={{ padding: "8px 12px", background: "#fef2f2", border: "1px solid #fecaca", borderRadius: "6px", fontSize: "12px", color: "#991b1b", marginBottom: "10px" }}>
              {isAdmin ? tabError : sanitizeSpreadsheetTerms(tabError)}
            </div>
          )}

          {/* TWO-PANE WORKBENCH */}
          <div style={{
            display: "grid",
            gridTemplateColumns: "1fr 1fr",
            gap: "14px",
            minHeight: "680px",
            alignItems: "stretch"
          }}>
            {/* ========================================================================= */}
            {/* LEFT PANE: Bank Transactions Feed & Categorisation                       */}
            {/* ========================================================================= */}
            <div style={{ position: "relative", minWidth: 0, minHeight: "680px" }}>
              <div style={{
                position: "absolute",
                top: 0,
                left: 0,
                right: 0,
                bottom: 0,
                background: "#ffffff",
                borderRadius: "10px",
                border: "1px solid #cbd5e1",
                display: "flex",
                flexDirection: "column",
                overflow: "hidden",
                minWidth: 0,
                boxShadow: "0 1px 3px rgba(0,0,0,0.03)"
              }}>
              {/* Header */}
              <div style={{ padding: "12px 14px", borderBottom: "1px solid #e2e8f0", background: "#f8fafc" }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "8px", flexWrap: "wrap", gap: "8px" }}>
                  <div style={{ fontWeight: "700", fontSize: "13px", color: "#1e293b", display: "flex", alignItems: "center", gap: "6px" }}>
                    <span>Bank transactions</span>
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                    <select
                      value={filterCategory}
                      onChange={e => setFilterCategory(e.target.value)}
                      aria-label="Filter by cashflow category"
                      title="Filter transactions by cashflow category"
                      style={{
                        padding: "4px 8px",
                        fontSize: "11px",
                        fontWeight: "600",
                        borderRadius: "5px",
                        border: "1px solid #cbd5e1",
                        background: "#ffffff",
                        color: "#1e293b",
                        cursor: "pointer",
                        maxWidth: "170px"
                      }}
                    >
                      <option value="ALL">All categories ({bankTxns.length})</option>
                      {visibleCategoryFilterOptions.map(cat => (
                        <option key={cat} value={cat}>
                          {formatReconCatLabel(cat)} ({catCounts[cat] || 0})
                        </option>
                      ))}
                    </select>
                    {distinctFilterAccounts.length > 0 && (
                      <select
                        value={filterAccount}
                        onChange={e => setFilterAccount(e.target.value)}
                        style={{
                          padding: "4px 8px",
                          fontSize: "11px",
                          fontWeight: "600",
                          borderRadius: "5px",
                          border: "1px solid #cbd5e1",
                          background: "#ffffff",
                          color: "#1e293b",
                          cursor: "pointer",
                          maxWidth: "180px"
                        }}
                      >
                        <option value="ALL">All accounts ({bankTxns.length + nonCashUnreconItems.length})</option>
                        {distinctFilterAccounts.map(acc => {
                          const cashCount = bankTxns.filter(t => (t.accountName || defaultAccount) === acc).length;
                          const nonCashCount = nonCashUnreconItems.filter(u => String(u.accountName || "").trim().toLowerCase() === acc.toLowerCase()).length;
                          return (
                            <option key={acc} value={acc}>
                              {acc} ({cashCount + nonCashCount})
                            </option>
                          );
                        })}
                      </select>
                    )}
                    {distinctAccounts.length > 1 && filterAccount === "ALL" && (
                      <button
                        type="button"
                        onClick={() => setGroupByAccount(!groupByAccount)}
                        style={{
                          padding: "4px 8px",
                          fontSize: "10px",
                          fontWeight: "600",
                          borderRadius: "5px",
                          border: groupByAccount ? "1px solid #0284c7" : "1px solid #cbd5e1",
                          background: groupByAccount ? "#f0f9ff" : "#ffffff",
                          color: groupByAccount ? "#0284c7" : "#64748b",
                          cursor: "pointer"
                        }}
                        title="Divide and group bank transactions by account with sub-headers"
                      >
                        {groupByAccount ? "Grouped by account" : "Group by account"}
                      </button>
                    )}
                  </div>
                </div>

                {/* Search row (replacing category pills) */}
                <div>
                  <div style={{ position: "relative" }}>
                    <DeferredSearchInput
                      bare
                      resetKey={selectedClient || ""}
                      type="text"
                      placeholder="Search payees, amounts, descriptions, categories..."
                      value={searchTerm}
                      onChange={e => setSearchTerm(e.target.value)}
                      showClearButton
                      spinnerSize={11}
                      spinnerRight="6px"
                      style={{
                        width: "100%",
                        boxSizing: "border-box",
                        padding: "6px 44px 6px 10px",
                        fontSize: "11px",
                        borderRadius: "6px",
                        border: "1px solid #cbd5e1",
                        background: "#ffffff"
                      }}
                    />
                  </div>
                  {searchTerm && (
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: "4px", fontSize: "10px", color: "#64748b" }}>
                      <span>
                        {nonCashUnreconItems.length > 0
                          ? `Showing ${filteredTxns.length} of ${bankTxns.length} transactions and ${filteredNonCashUnreconItems.length} of ${nonCashUnreconItems.length} non-cash additions for “${searchTerm}”`
                          : `Showing ${filteredTxns.length} of ${bankTxns.length} transactions for “${searchTerm}”`}
                      </span>
                      <button
                        type="button"
                        onClick={() => setSearchTerm("")}
                        style={{ background: "transparent", border: "none", color: "#0284c7", cursor: "pointer", padding: 0, fontSize: "10px", fontWeight: "600" }}
                      >
                        Clear
                      </button>
                    </div>
                  )}
                </div>
              </div>

              {/* Table */}
              <div style={{ flex: 1, minHeight: 0, overflowY: "auto", overflowX: "hidden" }}>
                {filteredTxns.length === 0 ? (
                  filteredNonCashUnreconItems.length === 0 ? (
                    <div style={{ textAlign: "center", padding: "50px 20px", color: "#94a3b8", fontSize: "12px" }}>
                      No transactions match the selected filters.
                    </div>
                  ) : null
                ) : (
                  <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "11px", tableLayout: "fixed" }}>
                    <thead style={{ position: "sticky", top: 0, background: "#f1f5f9", zIndex: 1 }}>
                      <tr style={{ color: "#475569", borderBottom: "1px solid #cbd5e1" }}>
                        <th style={{ padding: "6px 6px", textAlign: "left", width: "65px" }}>Date</th>
                        <th style={{ padding: "6px 6px", textAlign: "left" }}>Payee & description</th>
                        <th style={{ padding: "6px 2px", width: "135px" }}></th>
                        <th style={{ padding: "6px 4px", textAlign: "right", width: "58px" }}>Out (£)</th>
                        <th style={{ padding: "6px 4px", textAlign: "right", width: "58px" }}>In (£)</th>
                        <th style={{ padding: "6px 4px", textAlign: "left", width: "95px" }}>Category</th>
                      </tr>
                    </thead>
                    <tbody>
                      {filteredTxns.map((tx, idx) => {
                        const currentCat = getResolvedCategory(tx);
                        const isRestrictedCat = !canViewSalaries && (currentCat === "Salaries" || currentCat === "Dividends");
                        const catStyle = CATEGORY_COLORS[currentCat] || CATEGORY_COLORS.Outgoings;
                        const isUnrecon = tx.isReconciled === false;
                        const rowAccount = tx.accountName || defaultAccount;
                        const prevTx = idx > 0 ? filteredTxns[idx - 1] : null;
                        const prevAccount = prevTx ? (prevTx.accountName || defaultAccount) : null;
                        const showAccountHeader = groupByAccount && (idx === 0 || (rowAccount || "Unassigned account") !== (prevAccount || "Unassigned account"));
                        const groupCount = groupByAccount ? (accountGroupCounts.get(rowAccount || "Unassigned account") || 0) : 0;

                        return (
                          <React.Fragment key={tx.rowNum || tx.id || tx.sourceId || idx}>
                            {showAccountHeader && (
                              <tr style={{ background: "#f8fafc", borderTop: idx > 0 ? "2px solid #cbd5e1" : "none", borderBottom: "1px solid #e2e8f0" }}>
                                <td colSpan={6} style={{ padding: "6px 10px", fontWeight: "700", fontSize: "11px", color: "#334155" }}>
                                  <span style={{ display: "inline-flex", alignItems: "center", gap: "5px" }}>
                                    <span>{rowAccount || "Unassigned account"}</span>
                                    <span style={{ fontSize: "10px", fontWeight: "600", color: "#64748b", background: "#e2e8f0", padding: "1px 6px", borderRadius: "10px" }}>
                                      {groupCount} transaction{groupCount !== 1 ? "s" : ""}
                                    </span>
                                  </span>
                                </td>
                              </tr>
                            )}
                            <tr
                              style={{
                                borderBottom: "1px solid #f1f5f9",
                                background: tx.isNew ? "#f0fdf4" : (isUnrecon ? "#fffbeb" : (idx % 2 === 0 ? "#ffffff" : "#fafbfc"))
                              }}
                            >
                              <td style={{ padding: "6px 6px", color: "#64748b", whiteSpace: "nowrap", fontSize: "10px" }}>
                                <div>{formatDateDMmmYy(tx.date)}</div>
                                {isUnrecon && (
                                  <button
                                    type="button"
                                    disabled={isReadOnly}
                                    onClick={() => !isReadOnly && handlePromptDeleteUnrecon(tx)}
                                    title={isReadOnly ? "Read-only session" : "Remove unreconciled item"}
                                    style={{
                                      marginTop: "2px",
                                      background: "transparent",
                                      border: "none",
                                      color: isReadOnly ? "#94a3b8" : "#dc2626",
                                      cursor: isReadOnly ? "not-allowed" : "pointer",
                                      opacity: isReadOnly ? 0.5 : 1,
                                      padding: "1px 4px",
                                      fontSize: "11px",
                                      fontWeight: "700",
                                      borderRadius: "3px",
                                      display: "inline-flex",
                                      alignItems: "center",
                                      justifyContent: "center",
                                      lineHeight: 1
                                    }}
                                    onMouseEnter={e => { if (!isReadOnly) e.currentTarget.style.backgroundColor = "#fee2e2"; }}
                                    onMouseLeave={e => e.currentTarget.style.backgroundColor = "transparent"}
                                  >
                                    ✕
                                  </button>
                                )}
                              </td>
                              <td style={{ padding: "6px 6px", color: "#1e293b", minWidth: 0, overflow: "hidden" }}>
                                <div
                                  title={tx.payee || tx.particulars || ""}
                                  style={{ fontWeight: "600", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                                >
                                  {tx.payee || tx.particulars || "—"}
                                </div>
                                {tx.particulars && tx.particulars !== tx.payee && (
                                  <div
                                    title={tx.particulars}
                                    style={{ fontSize: "10px", color: "#64748b", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                                  >
                                    {tx.particulars}
                                  </div>
                                )}
                                {tx.reference && tx.reference !== tx.payee && tx.reference !== tx.particulars && (
                                  <div
                                    title={tx.reference}
                                    style={{ fontSize: "10px", color: "#64748b", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                                  >
                                    {tx.reference}
                                  </div>
                                )}
                                <div style={{ display: "flex", alignItems: "center", gap: "4px", flexWrap: "wrap", marginTop: "2px" }}>
                                  {tx.isNew && (
                                    <span style={{ fontSize: "9px", padding: "1px 5px", background: "#dcfce7", color: "#166534", borderRadius: "3px", fontWeight: "700", border: "1px solid #86efac" }}>
                                      new
                                    </span>
                                  )}
                                  {rowAccount && (
                                    <span style={{ fontSize: "9px", padding: "1px 5px", background: "#f1f5f9", color: "#475569", borderRadius: "3px", border: "1px solid #cbd5e1", fontWeight: "600" }}>
                                      {rowAccount}
                                    </span>
                                  )}
                                  {isUnrecon && (
                                    <span style={{ fontSize: "9px", padding: "1px 5px", background: "#fef3c7", color: "#b45309", borderRadius: "3px", fontWeight: "700", border: "1px solid #fde68a" }}>
                                      Unreconciled
                                    </span>
                                  )}
                                </div>
                              </td>
                              <td style={{ padding: "6px 2px", width: "135px" }}>
                                {isUnrecon && currentCat === "Outgoings" ? (
                                  <div style={{ display: "flex", alignItems: "center", gap: "3px" }}>
                                    <select
                                      value={tx.plCategory || ""}
                                      disabled={isReadOnly}
                                      onChange={e => !isReadOnly && handleUnreconCategoryChange(tx, e.target.value)}
                                      title="Assign category"
                                      style={{
                                        flex: 1,
                                        minWidth: "75px",
                                        maxWidth: "85px",
                                        padding: "2px 3px",
                                        fontSize: "9px",
                                        borderRadius: "4px",
                                        border: `1px solid ${!tx.plCategory ? "#fca5a5" : "#cbd5e1"}`,
                                        background: tx.plCategory ? "#f0fdf4" : "#ffffff",
                                        color: tx.plCategory ? "#166534" : "#334155",
                                        fontWeight: tx.plCategory ? "600" : "400",
                                        cursor: isReadOnly ? "not-allowed" : "pointer",
                                        opacity: isReadOnly ? 0.65 : 1,
                                        overflow: "hidden",
                                        textOverflow: "ellipsis",
                                        whiteSpace: "nowrap"
                                      }}
                                    >
                                      <option value=""></option>
                                      <option value="Not an expense">Not an expense</option>
                                      {getRowPlOptions(tx.plCategory).map(catOpt => (
                                        <option key={catOpt} value={catOpt}>{catOpt}</option>
                                      ))}
                                    </select>
                                    <button
                                      type="button"
                                      disabled={isReadOnly}
                                      onClick={() => !isReadOnly && handleUnreconVatToggle(tx)}
                                      title="Toggle whether VAT applies to this expense"
                                      style={{
                                        padding: "2px 4px",
                                        fontSize: "8.5px",
                                        fontWeight: "700",
                                        borderRadius: "3px",
                                        border: "1px solid #cbd5e1",
                                        background: tx.vatApplies === "Yes" ? "#dcfce7" : "#f1f5f9",
                                        color: tx.vatApplies === "Yes" ? "#166534" : "#475569",
                                        cursor: isReadOnly ? "not-allowed" : "pointer",
                                        opacity: isReadOnly ? 0.65 : 1,
                                        whiteSpace: "nowrap",
                                        flexShrink: 0
                                      }}
                                    >
                                      {tx.vatApplies === "Yes" ? "VAT: Yes" : "VAT: No"}
                                    </button>
                                  </div>
                                ) : (
                                  <span style={{ color: "#cbd5e1", fontSize: "11px", display: "inline-block", textAlign: "center", width: "100%" }}>—</span>
                                )}
                              </td>
                              <td style={{ padding: "6px 4px", textAlign: "right", color: "#b91c1c", fontWeight: parseAmount(tx.outAmount) > 0 ? "600" : "400", whiteSpace: "nowrap", width: "58px" }}>
                                {isRestrictedCat ? <span title="Restricted category">—</span> : formatAmount2DP(tx.outAmount)}
                              </td>
                              <td style={{ padding: "6px 4px", textAlign: "right", color: "#15803d", fontWeight: parseAmount(tx.inAmount) > 0 ? "600" : "400", whiteSpace: "nowrap", width: "58px" }}>
                                {isRestrictedCat ? <span title="Restricted category">—</span> : formatAmount2DP(tx.inAmount)}
                              </td>
                              <td style={{ padding: "6px 4px", width: "95px" }}>
                                <select
                                  value={currentCat}
                                  disabled={isReadOnly || isRestrictedCat}
                                  onChange={e => !isReadOnly && !isRestrictedCat && handleCategoryChange(tx, e.target.value)}
                                  title={isRestrictedCat ? "Restricted category — locked" : undefined}
                                  style={{
                                    padding: "2px 2px",
                                    fontSize: "9.5px",
                                    fontWeight: "600",
                                    borderRadius: "4px",
                                    background: catStyle.bg,
                                    color: catStyle.color,
                                    border: `1px solid ${catStyle.border}`,
                                    cursor: (isReadOnly || isRestrictedCat) ? "not-allowed" : "pointer",
                                    opacity: (isReadOnly || isRestrictedCat) ? 0.72 : 1,
                                    width: "100%",
                                    overflow: "hidden",
                                    textOverflow: "ellipsis"
                                  }}
                                >
                                  {isRestrictedCat ? (
                                    <option value={currentCat}>{currentCat}</option>
                                  ) : (
                                    visibleReconCategories.map(c => (
                                      <option key={c} value={c}>{formatReconCatLabel(c)}</option>
                                    ))
                                  )}
                                  {currentCat === "[Split]" && (
                                    <option value="[Split]">
                                      Split ({Array.isArray(tx.splits) && tx.splits.length >= 2 ? `${tx.splits.length} lines` : "multiple"})
                                    </option>
                                  )}
                                </select>
                              </td>
                            </tr>
                          </React.Fragment>
                        );
                      })}
                    </tbody>
                  </table>
                )}
                {filteredNonCashUnreconItems.length > 0 && (
                  <div style={{
                    margin: "10px",
                    border: "1px solid #ddd6fe",
                    borderRadius: "8px",
                    background: "#faf5ff",
                    overflow: "hidden"
                  }}>
                    <div style={{
                      padding: "8px 10px",
                      background: "#f5f3ff",
                      borderBottom: "1px solid #ddd6fe",
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      gap: "8px",
                      flexWrap: "wrap"
                    }}>
                      <div>
                        <div style={{ fontSize: "11.5px", fontWeight: "700", color: "#5b21b6" }}>
                          Non-cash P&amp;L additions ({(searchTerm || filterCategory !== "ALL" || filterAccount !== "ALL") ? `${filteredNonCashUnreconItems.length} of ${nonCashUnreconItems.length}` : filteredNonCashUnreconItems.length})
                        </div>
                        <div style={{ fontSize: "10px", color: "#6d28d9" }}>
                          Excluded from cash flow totals; included in P&amp;L expenses until reconciled.
                        </div>
                      </div>
                    </div>
                    <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "10.5px", tableLayout: "fixed", background: "#ffffff" }}>
                      <thead>
                        <tr style={{ color: "#5b21b6", background: "#faf5ff", borderBottom: "1px solid #ede9fe" }}>
                          <th style={{ padding: "5px 6px", textAlign: "left", width: "65px" }}>Date</th>
                          <th style={{ padding: "5px 6px", textAlign: "left" }}>Payee &amp; account</th>
                          <th style={{ padding: "5px 4px", textAlign: "right", width: "68px" }}>Amount</th>
                          <th style={{ padding: "5px 6px", textAlign: "left", width: "165px" }}>P&amp;L category &amp; VAT</th>
                        </tr>
                      </thead>
                      <tbody>
                        {filteredNonCashUnreconItems.map((u, uIdx) => {
                          const isOutflow = parseAmount(u.outAmount) > 0 || (parseAmount(u.inAmount) === 0 && u.isNegative !== false);
                          const displayAmt = parseAmount(u.outAmount) || parseAmount(u.inAmount) || parseAmount(u.amount);
                          return (
                            <tr key={u.id || u.rowNum || `nc_${uIdx}`} style={{ borderBottom: "1px solid #f3e8ff" }}>
                              <td style={{ padding: "5px 6px", color: "#64748b", whiteSpace: "nowrap", fontSize: "10px" }}>
                                <div>{formatDateDMmmYy(u.date)}</div>
                                <button
                                  type="button"
                                  disabled={isReadOnly}
                                  onClick={() => !isReadOnly && handlePromptDeleteUnrecon(u)}
                                  title={isReadOnly ? "Read-only session" : "Remove unreconciled item"}
                                  style={{
                                    marginTop: "2px",
                                    background: "transparent",
                                    border: "none",
                                    color: isReadOnly ? "#94a3b8" : "#dc2626",
                                    cursor: isReadOnly ? "not-allowed" : "pointer",
                                    opacity: isReadOnly ? 0.5 : 1,
                                    padding: "1px 4px",
                                    fontSize: "11px",
                                    fontWeight: "700",
                                    borderRadius: "3px",
                                    display: "inline-flex",
                                    alignItems: "center",
                                    justifyContent: "center",
                                    lineHeight: 1
                                  }}
                                  onMouseEnter={e => { if (!isReadOnly) e.currentTarget.style.backgroundColor = "#fee2e2"; }}
                                  onMouseLeave={e => e.currentTarget.style.backgroundColor = "transparent"}
                                >
                                  ✕
                                </button>
                              </td>
                              <td style={{ padding: "5px 6px", color: "#1e293b", minWidth: 0, overflow: "hidden" }}>
                                <div
                                  title={u.payee || u.particulars || ""}
                                  style={{ fontWeight: "600", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                                >
                                  {u.payee || u.particulars || "—"}
                                </div>
                                {u.particulars && u.particulars !== u.payee && (
                                  <div
                                    title={u.particulars}
                                    style={{ fontSize: "9.5px", color: "#64748b", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                                  >
                                    {u.particulars}
                                  </div>
                                )}
                                {u.reference && u.reference !== u.payee && u.reference !== u.particulars && (
                                  <div
                                    title={u.reference}
                                    style={{ fontSize: "9.5px", color: "#64748b", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                                  >
                                    {u.reference}
                                  </div>
                                )}
                                <div style={{ display: "flex", alignItems: "center", gap: "4px", flexWrap: "wrap", marginTop: "2px" }}>
                                  {u.accountName && (
                                    <span style={{ fontSize: "9px", padding: "1px 5px", background: "#f5f3ff", color: "#6d28d9", borderRadius: "3px", border: "1px solid #ddd6fe", fontWeight: "600" }}>
                                      {u.accountName}
                                    </span>
                                  )}
                                  <span style={{ fontSize: "9px", padding: "1px 5px", background: "#ede9fe", color: "#5b21b6", borderRadius: "3px", fontWeight: "700" }}>
                                    P&amp;L only
                                  </span>
                                </div>
                              </td>
                              <td style={{ padding: "5px 4px", textAlign: "right", fontWeight: "600", whiteSpace: "nowrap", color: isOutflow ? "#b91c1c" : "#15803d" }}>
                                {formatAmount2DP(displayAmt)}
                              </td>
                              <td style={{ padding: "5px 6px" }}>
                                <div style={{ display: "flex", alignItems: "center", gap: "4px" }}>
                                  <select
                                    value={u.plCategory || ""}
                                    disabled={isReadOnly}
                                    onChange={e => !isReadOnly && handleUnreconCategoryChange(u, e.target.value)}
                                    title="Assign P&L category"
                                    style={{
                                      flex: 1,
                                      minWidth: 0,
                                      padding: "2px 3px",
                                      fontSize: "9.5px",
                                      borderRadius: "4px",
                                      border: `1px solid ${!u.plCategory ? "#fca5a5" : "#cbd5e1"}`,
                                      background: u.plCategory ? "#f0fdf4" : "#ffffff",
                                      color: u.plCategory ? "#166534" : "#334155",
                                      fontWeight: u.plCategory ? "600" : "400",
                                      cursor: isReadOnly ? "not-allowed" : "pointer",
                                      opacity: isReadOnly ? 0.65 : 1
                                    }}
                                  >
                                    <option value=""></option>
                                    <option value="Not an expense">Not an expense</option>
                                    {getRowPlOptions(u.plCategory).map(catOpt => (
                                      <option key={catOpt} value={catOpt}>{catOpt}</option>
                                    ))}
                                  </select>
                                  <button
                                    type="button"
                                    disabled={isReadOnly}
                                    onClick={() => !isReadOnly && handleUnreconVatToggle(u)}
                                    title="Toggle whether VAT applies to this expense"
                                    style={{
                                      padding: "2px 4px",
                                      fontSize: "8.5px",
                                      fontWeight: "700",
                                      borderRadius: "3px",
                                      border: "1px solid #cbd5e1",
                                      background: u.vatApplies === "Yes" ? "#dcfce7" : "#f1f5f9",
                                      color: u.vatApplies === "Yes" ? "#166534" : "#475569",
                                      cursor: isReadOnly ? "not-allowed" : "pointer",
                                      opacity: isReadOnly ? 0.65 : 1,
                                      whiteSpace: "nowrap",
                                      flexShrink: 0
                                    }}
                                  >
                                    {u.vatApplies === "Yes" ? "VAT: Yes" : "VAT: No"}
                                  </button>
                                </div>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
              </div>
            </div>

            {/* ========================================================================= */}
            {/* RIGHT PANE: Breakdowns & Variance Workbench                              */}
            {/* ========================================================================= */}
            <div style={{
              background: "#ffffff",
              borderRadius: "10px",
              border: "1px solid #cbd5e1",
              display: "flex",
              flexDirection: "column",
              minWidth: 0,
              boxShadow: "0 1px 3px rgba(0,0,0,0.03)"
            }}>
              {/* Tabs */}
              <div style={{ padding: "8px 12px", borderBottom: "1px solid #e2e8f0", background: "#f8fafc", borderTopLeftRadius: "9px", borderTopRightRadius: "9px", display: "flex", gap: "6px", flexWrap: "wrap" }}>
                {[
                  { id: "variance", label: "Cashflow finalisation" },
                  { id: "revenue", label: `Revenue (${liveRevenueBankItems.length})` },
                  { id: "contractors", label: `Contractors (${liveContractorsBankItems.length})` },
                  { id: "direct_costs", label: `Direct costs (${liveDirectCostsBankItems.length})` }
                ].map(tab => (
                  <button
                    key={tab.id}
                    onClick={() => setActiveRightTab(tab.id)}
                    style={{
                      padding: "5px 10px",
                      fontSize: "11px",
                      fontWeight: activeRightTab === tab.id ? "700" : "500",
                      borderRadius: "5px",
                      border: activeRightTab === tab.id ? "1px solid #0284c7" : "1px solid transparent",
                      background: activeRightTab === tab.id ? "#ffffff" : "transparent",
                      color: activeRightTab === tab.id ? "#0284c7" : "#64748b",
                      cursor: "pointer",
                      boxShadow: activeRightTab === tab.id ? "0 1px 2px rgba(0,0,0,0.05)" : "none"
                    }}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>

              {/* Tab Content */}
              <div style={{ flex: 1, padding: "14px" }}>
                {/* 1. Interactive Single-Tab Cashflow Finalisation */}
                {activeRightTab === "variance" && (() => {
                  const targetColIndex = (reconData?.selectedCols || []).findIndex(c => c.type === "target");
                  const cIdx = targetColIndex !== -1 ? targetColIndex : 1;
                  const nextColIndex = (reconData?.selectedCols || []).findIndex(c => c.type === "next");
                  const nextColObj = nextCol || (nextColIndex !== -1 ? reconData?.selectedCols?.[nextColIndex] : null);
                  const nextShortLabel = (nextColObj?.label || "Next").split(" ")[0];
                  const RESOLVED_BG = "#d9ead3";
                  const singleGridCols = "minmax(140px, 1.2fr) 185px 105px 115px";

                  const renderInlineNoteBtn = (row, cell) => {
                    if (!row || !cell || !onOpenNote) return null;
                    const hasNote = !!cell.note;
                    return (
                      <button
                        type="button"
                        disabled={isReadOnly}
                        onClick={(e) => {
                          e.stopPropagation();
                          if (isReadOnly) return;
                          onOpenNote(row, cell);
                        }}
                        title={hasNote ? `Note: ${cell.note}` : (isReadOnly ? "Read-only session" : (isAdmin ? "Add cell note" : "Add note"))}
                        style={{
                          background: hasNote ? "#fef3c7" : "transparent",
                          border: hasNote ? "1px solid #fde68a" : "none",
                          borderRadius: "4px",
                          cursor: isReadOnly ? "default" : "pointer",
                          padding: hasNote ? "1px 4px" : "1px 2px",
                          fontSize: "11px",
                          color: hasNote ? "#b45309" : "#cbd5e1",
                          display: "inline-flex",
                          alignItems: "center",
                          lineHeight: 1,
                          flexShrink: 0,
                          opacity: hasNote ? 1 : (isReadOnly ? 0.25 : 0.45)
                        }}
                      >
                        {hasNote ? "Note" : "+"}
                      </button>
                    );
                  };

                  const renderOffsetBtn = ({ baseRow, adjRow, title, mappedItemType, isCombinedTransfer = false, combinedElem = null }) => {
                    if (!onOpenOffsetModal || !adjRow || !nextColObj || nextColIndex === -1) return null;
                    const nextAdjCell = adjRow?.cells?.[nextColIndex];
                    const nextAdjVal = (nextAdjCell?.numVal !== undefined && nextAdjCell?.numVal !== null)
                      ? nextAdjCell.numVal
                      : parseAmount(nextAdjCell?.v);
                    const hasNextOffset = Math.abs(nextAdjVal) >= 0.005 ||
                      (typeof nextAdjCell?.rawVal === "string" && nextAdjCell.rawVal.trim().startsWith("="));

                    return (
                      <button
                        type="button"
                        disabled={isReadOnly}
                        onClick={(e) => {
                          e.stopPropagation();
                          if (isReadOnly) return;
                          onOpenOffsetModal({
                            baseRow,
                            adjRow,
                            title,
                            mappedItemType,
                            isCombinedTransfer,
                            combinedElem
                          });
                        }}
                        title={isReadOnly ? "Read-only session" : (hasNextOffset
                          ? `${nextColObj.label || nextShortLabel} adjustment: ${nextAdjCell?.v || formatGBP(nextAdjVal)}${nextAdjCell?.note ? `\nNote: ${nextAdjCell.note}` : ""}\nClick to edit or clear ${nextShortLabel} offset`
                          : `Carry over or reverse this adjustment in ${nextColObj.label || nextShortLabel}`
                        )}
                        style={{
                          padding: "2px 6px",
                          borderRadius: "4px",
                          border: hasNextOffset ? "1px solid #c7d2fe" : "1px solid #cbd5e1",
                          background: hasNextOffset ? "#eef2ff" : "#ffffff",
                          color: hasNextOffset ? "#4338ca" : "#475569",
                          fontSize: "8.5px",
                          fontWeight: "700",
                          fontStyle: "normal",
                          cursor: isReadOnly ? "not-allowed" : "pointer",
                          opacity: isReadOnly ? 0.6 : 1,
                          display: "inline-flex",
                          alignItems: "center",
                          gap: "3px",
                          whiteSpace: "nowrap",
                          flexShrink: 0
                        }}
                      >
                        <span>⇄</span>
                        <span>{hasNextOffset ? `${nextShortLabel}: ${nextAdjCell?.v || formatGBP(nextAdjVal)}` : `Offset in ${nextShortLabel}`}</span>
                      </button>
                    );
                  };

                  return (
                    <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
                      {/* Action bar: Recon all to match transactions + 3-month view link */}
                      <div style={{
                        padding: "9px 12px",
                        background: "#f8fafc",
                        border: "1px solid #e2e8f0",
                        borderRadius: "8px",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        flexWrap: "wrap",
                        gap: "8px"
                      }}>
                        <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                          {onRequestMatchAll && (
                            <button
                              type="button"
                              onClick={() => !isReadOnly && onRequestMatchAll()}
                              disabled={isReadOnly || matchingActuals}
                              title={isReadOnly ? "Read-only session" : "Reconciles all target month cashflow categories against the bank transaction totals and marks items resolved"}
                              style={{
                                padding: "6px 12px",
                                background: isReadOnly ? "#94a3b8" : "#15803d",
                                color: "#ffffff",
                                border: "none",
                                borderRadius: "6px",
                                fontSize: "11.5px",
                                fontWeight: "700",
                                cursor: (isReadOnly || matchingActuals) ? "not-allowed" : "pointer",
                                opacity: isReadOnly ? 0.65 : 1,
                                display: "inline-flex",
                                alignItems: "center",
                                gap: "6px",
                                boxShadow: "0 1px 2px rgba(0,0,0,0.06)"
                              }}
                            >
                              {matchingActuals ? <Spinner size={11} /> : null}
                              <span>{matchingActuals ? "Reconciling..." : "Recon all to match transactions"}</span>
                            </button>
                          )}
                          {isCombinedTransferMode && (
                            <span style={{
                              fontSize: "10.5px",
                              fontWeight: "700",
                              color: "#0369a1",
                              background: "#e0f2fe",
                              border: "1px solid #bae6fd",
                              padding: "3px 8px",
                              borderRadius: "6px"
                            }}>
                              Transfers mode: Corp tax + VAT combined
                            </span>
                          )}
                        </div>

                        {onSwitchToMatrix && (
                          <button
                            type="button"
                            onClick={onSwitchToMatrix}
                            title="View 3-month rolling cashflow table"
                            style={{
                              padding: "5px 10px",
                              background: "#ffffff",
                              border: "1px solid #cbd5e1",
                              borderRadius: "6px",
                              color: "#334155",
                              fontSize: "11px",
                              fontWeight: "600",
                              cursor: "pointer"
                            }}
                          >
                            3-month view ↗
                          </button>
                        )}
                      </div>

                      {(!groupedElements || groupedElements.length === 0) ? (
                        <div style={{ textAlign: "center", padding: "40px 20px", color: "#94a3b8" }}>
                          No cashflow data available for this month.
                        </div>
                      ) : (
                        <>
                          {/* Column Header Bar */}
                          <div style={{
                            display: "grid",
                            gridTemplateColumns: singleGridCols,
                            background: "#15803d",
                            color: "#ffffff",
                            fontSize: "11px",
                            fontWeight: "700",
                            borderRadius: "8px",
                            overflow: "hidden"
                          }}>
                            <div style={{ padding: "8px 10px", background: "#14532d", display: "flex", alignItems: "center" }}>
                              Cash movement
                            </div>
                            <div style={{ padding: "8px 10px", textAlign: "right", display: "flex", alignItems: "center", justifyContent: "flex-end", gap: "5px" }}>
                              <span>{targetCol?.label || reconData?.targetMonthLabel || "Target"}</span>
                            </div>
                            <div style={{ padding: "8px 8px", textAlign: "center", borderLeft: "1px solid rgba(255,255,255,0.2)", display: "flex", alignItems: "center", justifyContent: "center" }}>
                              Pulse total
                            </div>
                            <div style={{ padding: "8px 8px", textAlign: "center", borderLeft: "1px solid rgba(255,255,255,0.2)", display: "flex", alignItems: "center", justifyContent: "center" }}>
                              Transactions total
                            </div>
                          </div>

                          {/* Category Cards */}
                          <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
                            {groupedElements.filter(e => !e.isSummary).map((elem) => {
                              // Option A: Combined Tax Transfers Bracketed Card
                              if (elem.type === "compound_transfer") {
                                const corpBaseCell = elem.corpBaseRow?.cells?.[cIdx];
                                const corpAdjCell = elem.corpAdjRow?.cells?.[cIdx];
                                const vatBaseCell = elem.vatBaseRow?.cells?.[cIdx];
                                const vatAdjCell = elem.vatAdjRow?.cells?.[cIdx];

                                const corpBaseVal = (corpBaseCell?.numVal !== undefined && corpBaseCell?.numVal !== null) ? corpBaseCell.numVal : parseAmount(corpBaseCell?.v);
                                const corpAdjVal = (corpAdjCell?.numVal !== undefined && corpAdjCell?.numVal !== null) ? corpAdjCell.numVal : parseAmount(corpAdjCell?.v);
                                const vatBaseVal = (vatBaseCell?.numVal !== undefined && vatBaseCell?.numVal !== null) ? vatBaseCell.numVal : parseAmount(vatBaseCell?.v);
                                const vatAdjVal = (vatAdjCell?.numVal !== undefined && vatAdjCell?.numVal !== null) ? vatAdjCell.numVal : parseAmount(vatAdjCell?.v);

                                const corpTotal = corpBaseVal + corpAdjVal;
                                const vatTotal = vatBaseVal + vatAdjVal;
                                const combinedTotalVal = corpTotal + vatTotal;
                                const combinedTotalFmt = formatGBP(combinedTotalVal);

                                const txVal = localCombinedTransferTxVal;
                                const isAvailable = txVal !== null && txVal !== undefined;
                                const isMatch = isAvailable && Math.abs(combinedTotalVal - txVal) < 0.05;
                                const isReconUsed = isReconUsedForTransfer ? isReconUsedForTransfer(elem) : false;
                                const isThisApplying = Boolean(
                                  applyingRecon &&
                                  applyingReconRow != null &&
                                  (applyingReconRow === elem.vatAdjRow?.sheetRow || applyingReconRow === elem.vatAdjRow?.rowKey)
                                );

                                return (
                                  <div
                                    key={elem.id}
                                    style={{
                                      display: "grid",
                                      gridTemplateColumns: singleGridCols,
                                      gridTemplateRows: taxDrawerOpen ? "auto auto auto auto auto" : "auto auto auto auto",
                                      background: "#ffffff",
                                      border: "1px solid #bae6fd",
                                      borderLeft: "4px solid #0284c7",
                                      borderRadius: "8px",
                                      overflow: "hidden",
                                      boxShadow: "0 1px 2px rgba(2, 132, 199, 0.06)"
                                    }}
                                  >
                                    {/* Row 1: Corp tax */}
                                    <div style={{ gridColumn: "1", gridRow: "1", padding: "6px 10px", fontWeight: "700", fontSize: "12px", color: "#0f172a", borderBottom: "1px dashed #f1f5f9", display: "flex", alignItems: "center", justifyContent: "space-between", gap: "4px", flexWrap: "wrap" }}>
                                      <div style={{ display: "inline-flex", alignItems: "center", gap: "5px", flexWrap: "wrap" }}>
                                        <span>{elem.corpTitle || "Corporation tax"}</span>
                                        <span style={{ fontSize: "8.5px", fontWeight: "700", color: "#0369a1", background: "#e0f2fe", padding: "1px 4px", borderRadius: "3px" }}>
                                          Transfers
                                        </span>
                                      </div>
                                      <button
                                        type="button"
                                        onClick={() => setTaxDrawerOpen(prev => !prev)}
                                        style={{
                                          padding: "2px 6px",
                                          background: taxDrawerOpen ? "#e0f2fe" : "#f1f5f9",
                                          color: taxDrawerOpen ? "#0369a1" : "#475569",
                                          border: `1px solid ${taxDrawerOpen ? "#7dd3fc" : "#cbd5e1"}`,
                                          borderRadius: "4px",
                                          fontSize: "9.5px",
                                          fontWeight: "600",
                                          cursor: "pointer",
                                          display: "inline-flex",
                                          alignItems: "center",
                                          gap: "3px",
                                          transition: "all 0.15s ease"
                                        }}
                                        title={taxDrawerOpen ? "Hide tax transactions breakdown" : "Show tax transactions breakdown (Transfer, Corporation tax, VAT)"}
                                      >
                                        <span>Breakdown</span>
                                        <span style={{ fontSize: "8px" }}>{taxDrawerOpen ? "▲" : "▼"}</span>
                                      </button>
                                    </div>
                                    <div style={{ gridColumn: "2", gridRow: "1", padding: "6px 8px", background: corpBaseCell?.isResolved ? RESOLVED_BG : "#f8fafc", borderBottom: "1px dashed #f1f5f9", display: "flex", alignItems: "center", justifyContent: "space-between", gap: "4px" }}>
                                      <div style={{ display: "inline-flex", alignItems: "center", gap: "3px" }}>
                                        {renderInlineNoteBtn(elem.corpBaseRow, corpBaseCell)}
                                        {onToggleResolved && (
                                          <button
                                            type="button"
                                            onClick={() => !isReadOnly && onToggleResolved(corpBaseCell)}
                                            disabled={isReadOnly || resolvingCellKey === `${corpBaseCell?.rowKey ?? corpBaseCell?.sheetRow}_${corpBaseCell?.colIdx}`}
                                            style={{
                                              padding: "2px 6px",
                                              borderRadius: "4px",
                                              border: corpBaseCell?.isResolved ? "1px solid #86efac" : "1px solid #cbd5e1",
                                              background: corpBaseCell?.isResolved ? "#dcfce7" : "#ffffff",
                                              color: corpBaseCell?.isResolved ? "#166534" : "#475569",
                                              fontSize: "8.5px",
                                              fontWeight: "700",
                                              textTransform: "uppercase",
                                              cursor: isReadOnly ? "not-allowed" : "pointer",
                                              opacity: isReadOnly ? 0.6 : 1
                                            }}
                                          >
                                            {corpBaseCell?.isResolved ? "Resolved" : "Resolve"}
                                          </button>
                                        )}
                                      </div>
                                      <span style={{ fontWeight: "700", fontSize: "11.5px", color: "#0f172a", fontVariantNumeric: "tabular-nums" }}>
                                        {corpBaseCell?.v || "£0.00"}
                                      </span>
                                    </div>

                                    {/* Row 2: Corp tax adjustment */}
                                    <div style={{ gridColumn: "1", gridRow: "2", padding: "4px 8px 5px 18px", color: "#64748b", fontStyle: "italic", fontSize: "10.5px", background: "#fafbfc", borderBottom: "1px solid #e2e8f0", display: "flex", alignItems: "center", justifyContent: "space-between", gap: "4px" }}>
                                      <span>↳ Adjustment</span>
                                    </div>
                                    <div style={{ gridColumn: "2", gridRow: "2", padding: "4px 8px 5px", background: "#f8fafc", borderBottom: "1px solid #e2e8f0", display: "flex", alignItems: "center", justifyContent: "space-between", gap: "4px" }}>
                                      <div style={{ display: "inline-flex", alignItems: "center", gap: "3px" }}>
                                        {renderInlineNoteBtn(elem.corpAdjRow, corpAdjCell)}
                                      </div>
                                      <span
                                        onClick={() => !isReadOnly && onStartEdit && onStartEdit(elem.corpAdjRow, corpAdjCell)}
                                        title={isReadOnly ? "Read-only session" : "Click to edit corporation tax adjustment"}
                                        style={{
                                          display: "inline-block",
                                          minWidth: "74px",
                                          textAlign: "right",
                                          padding: "2px 7px",
                                          background: isReadOnly ? "#f8fafc" : "#ffffff",
                                          border: "1px solid #cbd5e1",
                                          borderRadius: "4px",
                                          cursor: isReadOnly ? "default" : "pointer",
                                          fontVariantNumeric: "tabular-nums",
                                          fontSize: "11px",
                                          color: "#334155",
                                          fontWeight: "600"
                                        }}
                                      >
                                        {corpAdjCell?.v || "£0.00"}
                                      </span>
                                    </div>

                                    {/* Row 3: VAT */}
                                    <div style={{ gridColumn: "1", gridRow: "3", padding: "6px 10px", fontWeight: "700", fontSize: "12px", color: "#0f172a", borderBottom: "1px dashed #f1f5f9", display: "flex", alignItems: "center" }}>
                                      <span>{elem.vatTitle || "VAT"}</span>
                                    </div>
                                    <div style={{ gridColumn: "2", gridRow: "3", padding: "6px 8px", background: vatBaseCell?.isResolved ? RESOLVED_BG : "#f8fafc", borderBottom: "1px dashed #f1f5f9", display: "flex", alignItems: "center", justifyContent: "space-between", gap: "4px" }}>
                                      <div style={{ display: "inline-flex", alignItems: "center", gap: "3px" }}>
                                        {renderInlineNoteBtn(elem.vatBaseRow, vatBaseCell)}
                                        {onToggleResolved && (
                                          <button
                                            type="button"
                                            onClick={() => !isReadOnly && onToggleResolved(vatBaseCell)}
                                            disabled={isReadOnly || resolvingCellKey === `${vatBaseCell?.rowKey ?? vatBaseCell?.sheetRow}_${vatBaseCell?.colIdx}`}
                                            style={{
                                              padding: "2px 6px",
                                              borderRadius: "4px",
                                              border: vatBaseCell?.isResolved ? "1px solid #86efac" : "1px solid #cbd5e1",
                                              background: vatBaseCell?.isResolved ? "#dcfce7" : "#ffffff",
                                              color: vatBaseCell?.isResolved ? "#166534" : "#475569",
                                              fontSize: "8.5px",
                                              fontWeight: "700",
                                              textTransform: "uppercase",
                                              cursor: isReadOnly ? "not-allowed" : "pointer",
                                              opacity: isReadOnly ? 0.6 : 1
                                            }}
                                          >
                                            {vatBaseCell?.isResolved ? "Resolved" : "Resolve"}
                                          </button>
                                        )}
                                      </div>
                                      <span style={{ fontWeight: "700", fontSize: "11.5px", color: "#0f172a", fontVariantNumeric: "tabular-nums" }}>
                                        {vatBaseCell?.v || "£0.00"}
                                      </span>
                                    </div>

                                    {/* Row 4: VAT adjustment + Combined Recon button */}
                                    <div style={{ gridColumn: "1", gridRow: "4", padding: "4px 8px 5px 18px", color: "#64748b", fontStyle: "italic", fontSize: "10.5px", background: "#fafbfc", display: "flex", alignItems: "center", justifyContent: "space-between", gap: "4px" }}>
                                      <span>↳ Adjustment</span>
                                      {renderOffsetBtn({
                                        baseRow: elem.vatBaseRow,
                                        adjRow: elem.vatAdjRow,
                                        title: "Tax transfers (Corporation tax & VAT)",
                                        mappedItemType: "tax_transfer",
                                        isCombinedTransfer: true,
                                        combinedElem: elem
                                      })}
                                    </div>
                                    <div style={{ gridColumn: "2", gridRow: "4", padding: "4px 8px 5px", background: "#f8fafc", display: "flex", alignItems: "center", justifyContent: "space-between", gap: "4px" }}>
                                      <div style={{ display: "inline-flex", alignItems: "center", gap: "3px" }}>
                                        {renderInlineNoteBtn(elem.vatAdjRow, vatAdjCell)}
                                        {onUseCombinedTransferRecon && (
                                          <button
                                            type="button"
                                            onClick={() => !isReadOnly && onUseCombinedTransferRecon(elem, targetCol)}
                                            disabled={isReadOnly || applyingRecon}
                                            title={isReadOnly ? "Read-only session" : "Reconcile combined Corporation tax + VAT against Transfer total"}
                                            style={{
                                              padding: "2px 6px",
                                              borderRadius: "4px",
                                              border: isReconUsed ? "1px solid #86efac" : "1px solid #bfdbfe",
                                              background: isReconUsed ? "#dcfce7" : "#eff6ff",
                                              color: isReconUsed ? "#166534" : "#1d4ed8",
                                              fontSize: "8.5px",
                                              fontWeight: "700",
                                              textTransform: "uppercase",
                                              cursor: (isReadOnly || applyingRecon) ? "not-allowed" : "pointer",
                                              opacity: isReadOnly ? 0.6 : 1,
                                              display: "inline-flex",
                                              alignItems: "center",
                                              gap: "3px"
                                            }}
                                          >
                                            {isThisApplying ? <Spinner size={8} /> : null}
                                            Recon
                                          </button>
                                        )}
                                      </div>
                                      <span
                                        onClick={() => !isReadOnly && onStartEdit && onStartEdit(elem.vatAdjRow, vatAdjCell)}
                                        title={isReadOnly ? "Read-only session" : "Click to edit VAT / transfer adjustment"}
                                        style={{
                                          display: "inline-block",
                                          minWidth: "74px",
                                          textAlign: "right",
                                          padding: "2px 7px",
                                          background: isReadOnly ? "#f8fafc" : "#ffffff",
                                          border: "1px solid #cbd5e1",
                                          borderRadius: "4px",
                                          cursor: isReadOnly ? "default" : "pointer",
                                          fontVariantNumeric: "tabular-nums",
                                          fontSize: "11px",
                                          color: "#334155",
                                          fontWeight: "600"
                                        }}
                                      >
                                        {vatAdjCell?.v || "£0.00"}
                                      </span>
                                    </div>

                                    {/* Spanning Col 3: Pulse Total */}
                                    <div style={{
                                      gridColumn: "3",
                                      gridRow: "1 / span 4",
                                      padding: "6px 6px",
                                      background: "#f0f9ff",
                                      borderLeft: "1px solid #bae6fd",
                                      borderRight: "1px solid #bae6fd",
                                      display: "flex",
                                      flexDirection: "column",
                                      alignItems: "center",
                                      justifyContent: "center",
                                      gap: "2px"
                                    }}>
                                      <span style={{ fontSize: "9.5px", color: "#64748b", fontVariantNumeric: "tabular-nums" }}>
                                        Corp: {formatGBP(corpTotal)}
                                      </span>
                                      <span style={{ fontSize: "9.5px", color: "#64748b", fontVariantNumeric: "tabular-nums" }}>
                                        VAT: {formatGBP(vatTotal)}
                                      </span>
                                      <div style={{ width: "80%", height: "1px", background: "#bae6fd", margin: "2px 0" }} />
                                      <span style={{ fontSize: "11.5px", fontWeight: "700", color: "#0f172a", fontVariantNumeric: "tabular-nums" }}>
                                        {combinedTotalFmt}
                                      </span>
                                    </div>

                                    {/* Spanning Col 4: Transactions Total (Transfer) */}
                                    <div style={{
                                      gridColumn: "4",
                                      gridRow: "1 / span 4",
                                      padding: "6px 6px",
                                      background: "#f0f9ff",
                                      display: "flex",
                                      flexDirection: "column",
                                      alignItems: "center",
                                      justifyContent: "center",
                                      gap: "3px"
                                    }}>
                                      <span style={{ fontSize: "8.5px", fontWeight: "700", color: "#0369a1", textTransform: "uppercase" }}>
                                        Tax total
                                      </span>
                                      {isAvailable ? (
                                        <button
                                          type="button"
                                          onClick={() => setTaxDrawerOpen(prev => !prev)}
                                          style={{
                                            padding: "3px 8px",
                                            borderRadius: "12px",
                                            fontSize: "11px",
                                            fontWeight: "700",
                                            fontVariantNumeric: "tabular-nums",
                                            background: isMatch ? "#dcfce7" : "#fee2e2",
                                            color: isMatch ? "#166534" : "#991b1b",
                                            border: isMatch ? "1px solid #86efac" : "1px solid #fca5a5",
                                            cursor: "pointer"
                                          }}
                                          title={formatTaxTotalTooltip({ taxBreakdown, txVal, combinedTotalVal, isMatch })}
                                        >
                                          {formatGBP(txVal)}
                                        </button>
                                      ) : (
                                        <span style={{ color: "#94a3b8", fontSize: "11px" }}>—</span>
                                      )}
                                    </div>

                                    {taxDrawerOpen && taxBreakdown && (
                                      <TaxTransferBreakdownDrawer
                                        taxBreakdown={taxBreakdown}
                                        onClose={() => setTaxDrawerOpen(false)}
                                        txnsListOpen={taxTxnsListOpen}
                                        onToggleTxnsList={() => setTaxTxnsListOpen(prev => !prev)}
                                        gridRow="5"
                                        compact={true}
                                        currencySymbol={reconData?.currencySymbol || "£"}
                                      />
                                    )}
                                  </div>
                                );
                              }

                              // Standard Compound Category Card
                              if (elem.type === "compound") {
                                const baseCell = elem.baseRow?.cells?.[cIdx];
                                const adjCell = elem.adjRow?.cells?.[cIdx];
                                const baseVal = (baseCell?.numVal !== undefined && baseCell?.numVal !== null) ? baseCell.numVal : parseAmount(baseCell?.v);
                                const adjVal = (adjCell?.numVal !== undefined && adjCell?.numVal !== null) ? adjCell.numVal : parseAmount(adjCell?.v);
                                const totalVal = baseVal + adjVal;
                                const totalFmt = formatGBP(totalVal);

                                const txVal = localGetCategoryTxAmount(elem.mappedItemType, elem.title);
                                const isAvailable = txVal !== null && txVal !== undefined;
                                const isMatch = isAvailable && Math.abs(totalVal - txVal) < 0.05;
                                const isReconUsed = isReconUsedForRow ? isReconUsedForRow(elem.baseRow) : false;
                                const isThisApplying = Boolean(
                                  applyingRecon &&
                                  applyingReconRow != null &&
                                  (
                                    applyingReconRow === elem.adjRow?.sheetRow ||
                                    applyingReconRow === elem.adjRow?.rowKey ||
                                    applyingReconRow === elem.baseRow?.targetAdjustmentRow ||
                                    applyingReconRow === elem.baseRow?.targetAdjustmentRowKey
                                  )
                                );
                                const catSettlementVar = liveSettlementVariances?.[elem.mappedItemType];
                                const hasCatFxVar = Boolean(catSettlementVar?.items?.length > 0 && Math.abs(catSettlementVar.totalCashImpact) >= 0.005);
                                const showAddFxNoteBtn = Boolean(
                                  hasCatFxVar &&
                                  onApplyVarianceNote &&
                                  isReconUsed &&
                                  Math.abs(adjVal) >= 0.005 &&
                                  !String(adjCell?.note || "").trim()
                                );

                                return (
                                  <div
                                    key={elem.id}
                                    style={{
                                      display: "grid",
                                      gridTemplateColumns: singleGridCols,
                                      gridTemplateRows: elem.mappedItemType === "salaries" && salariesDrawerOpen ? "auto auto auto" : "auto auto",
                                      background: "#ffffff",
                                      border: "1px solid #e2e8f0",
                                      borderRadius: "8px",
                                      overflow: "hidden",
                                      boxShadow: "0 1px 2px rgba(15, 23, 42, 0.03)"
                                    }}
                                  >
                                    {/* Row 1: Category & Forecast */}
                                    <div style={{ gridColumn: "1", gridRow: "1", padding: "6px 10px", fontWeight: "700", fontSize: "12px", color: "#0f172a", borderBottom: "1px dashed #f1f5f9", display: "flex", alignItems: "center", justifyContent: "space-between", gap: "6px", flexWrap: "wrap" }}>
                                      <span>{elem.title}</span>
                                      {elem.mappedItemType === "salaries" && Math.abs(Number(reconData?.salariesProfitShare?.forecastAmount) || 0) >= 0.01 && (
                                        <button
                                          type="button"
                                          onClick={() => setSalariesDrawerOpen(true)}
                                          title="Includes forecast profit share payment — click to inspect breakdown"
                                          style={{
                                            padding: "2px 6px",
                                            background: "#eef2ff",
                                            color: "#3730a3",
                                            border: "1px solid #c7d2fe",
                                            borderRadius: "4px",
                                            fontSize: "9.5px",
                                            fontWeight: "600",
                                            cursor: "pointer",
                                            whiteSpace: "nowrap"
                                          }}
                                        >
                                          Incl. {formatGBP(reconData.salariesProfitShare.forecastAmount)} profit share
                                        </button>
                                      )}
                                      {elem.mappedItemType === "salaries" && Math.abs(Number(reconData?.salariesProfitShare?.forecastAmount) || 0) < 0.01 && (Number(reconData?.salariesProfitShare?.releasedAmount) || 0) > 0 && (
                                        <button
                                          type="button"
                                          onClick={() => setSalariesDrawerOpen(true)}
                                          title="Profit share settled via payroll with accrual release — click to inspect breakdown"
                                          style={{
                                            padding: "2px 6px",
                                            background: "#ecfdf5",
                                            color: "#065f46",
                                            border: "1px solid #a7f3d0",
                                            borderRadius: "4px",
                                            fontSize: "9.5px",
                                            fontWeight: "600",
                                            cursor: "pointer",
                                            whiteSpace: "nowrap"
                                          }}
                                        >
                                          {reconData.salariesProfitShare.sourceFyLabel || "Profit share"} settled via payroll
                                        </button>
                                      )}
                                      {hasCatFxVar && (
                                        <button
                                          type="button"
                                          onClick={() => setActiveRightTab(elem.mappedItemType === "confirmed_cash" ? "revenue" : elem.mappedItemType)}
                                          title="Permanent FX / settlement difference on settled items — click to inspect matched breakdown"
                                          style={{
                                            padding: "2px 6px",
                                            background: "#fffbeb",
                                            color: "#92400e",
                                            border: "1px solid #fde68a",
                                            borderRadius: "4px",
                                            fontSize: "9.5px",
                                            fontWeight: "600",
                                            cursor: "pointer",
                                            whiteSpace: "nowrap"
                                          }}
                                        >
                                          FX / fee: {catSettlementVar.totalCashImpact >= 0 ? "+" : ""}{formatGBP(catSettlementVar.totalCashImpact)}
                                        </button>
                                      )}
                                      {elem.mappedItemType === "salaries" && (
                                        <button
                                          type="button"
                                          onClick={() => setSalariesDrawerOpen(prev => !prev)}
                                          style={{
                                            padding: "2px 6px",
                                            background: salariesDrawerOpen ? "#eff6ff" : "#f1f5f9",
                                            color: salariesDrawerOpen ? "#1d4ed8" : "#475569",
                                            border: `1px solid ${salariesDrawerOpen ? "#93c5fd" : "#cbd5e1"}`,
                                            borderRadius: "4px",
                                            fontSize: "9.5px",
                                            fontWeight: "600",
                                            cursor: "pointer",
                                            display: "inline-flex",
                                            alignItems: "center",
                                            gap: "3px",
                                            transition: "all 0.15s ease"
                                          }}
                                          title={salariesDrawerOpen ? "Hide salaries element breakdown" : "Show salaries element breakdown (Wages, PAYE/HMRC, Pension, Profit share)"}
                                        >
                                          <span>Breakdown</span>
                                          <span style={{ fontSize: "8px" }}>{salariesDrawerOpen ? "▲" : "▼"}</span>
                                        </button>
                                      )}
                                    </div>
                                    <div style={{ gridColumn: "2", gridRow: "1", padding: "6px 8px", background: baseCell?.isResolved ? RESOLVED_BG : "#f8fafc", borderBottom: "1px dashed #f1f5f9", display: "flex", alignItems: "center", justifyContent: "space-between", gap: "4px" }}>
                                      <div style={{ display: "inline-flex", alignItems: "center", gap: "3px" }}>
                                        {renderInlineNoteBtn(elem.baseRow, baseCell)}
                                        {onToggleResolved && (
                                          <button
                                            type="button"
                                            onClick={() => !isReadOnly && onToggleResolved(baseCell)}
                                            disabled={isReadOnly || resolvingCellKey === `${baseCell?.rowKey ?? baseCell?.sheetRow}_${baseCell?.colIdx}`}
                                            style={{
                                              padding: "2px 6px",
                                              borderRadius: "4px",
                                              border: baseCell?.isResolved ? "1px solid #86efac" : "1px solid #cbd5e1",
                                              background: baseCell?.isResolved ? "#dcfce7" : "#ffffff",
                                              color: baseCell?.isResolved ? "#166534" : "#475569",
                                              fontSize: "8.5px",
                                              fontWeight: "700",
                                              textTransform: "uppercase",
                                              cursor: isReadOnly ? "not-allowed" : "pointer",
                                              opacity: isReadOnly ? 0.6 : 1
                                            }}
                                          >
                                            {baseCell?.isResolved ? "Resolved" : "Resolve"}
                                          </button>
                                        )}
                                      </div>
                                      <span style={{ fontWeight: "700", fontSize: "11.5px", color: "#0f172a", fontVariantNumeric: "tabular-nums" }}>
                                        {baseCell?.v || "£0.00"}
                                      </span>
                                    </div>

                                    {/* Row 2: Adjustment */}
                                    <div style={{ gridColumn: "1", gridRow: "2", padding: "4px 8px 5px 18px", color: "#64748b", fontStyle: "italic", fontSize: "10.5px", background: "#fafbfc", display: "flex", alignItems: "center", justifyContent: "space-between", gap: "4px" }}>
                                      <span>↳ Adjustment</span>
                                      {renderOffsetBtn({
                                        baseRow: elem.baseRow,
                                        adjRow: elem.adjRow,
                                        title: elem.title,
                                        mappedItemType: elem.mappedItemType
                                      })}
                                    </div>
                                    <div style={{ gridColumn: "2", gridRow: "2", padding: "4px 8px 5px", background: "#f8fafc", display: "flex", alignItems: "center", justifyContent: "space-between", gap: "4px" }}>
                                      <div style={{ display: "inline-flex", alignItems: "center", gap: "3px", flexWrap: "wrap" }}>
                                        {renderInlineNoteBtn(elem.adjRow, adjCell)}
                                        {onUseReconFigures && (
                                          <button
                                            type="button"
                                            onClick={() => !isReadOnly && onUseReconFigures(elem.baseRow, baseCell)}
                                            disabled={isReadOnly || applyingRecon}
                                            title={isReadOnly ? "Read-only session" : (isReconUsed ? "Recon actual figure is currently applied" : `Apply recon actual for ${elem.title}`)}
                                            style={{
                                              padding: "2px 6px",
                                              borderRadius: "4px",
                                              border: isReconUsed ? "1px solid #86efac" : "1px solid #bfdbfe",
                                              background: isReconUsed ? "#dcfce7" : "#eff6ff",
                                              color: isReconUsed ? "#166534" : "#1d4ed8",
                                              fontSize: "8.5px",
                                              fontWeight: "700",
                                              textTransform: "uppercase",
                                              cursor: (isReadOnly || applyingRecon) ? "not-allowed" : "pointer",
                                              opacity: isReadOnly ? 0.6 : 1,
                                              display: "inline-flex",
                                              alignItems: "center",
                                              gap: "3px"
                                            }}
                                          >
                                            {isThisApplying ? <Spinner size={8} /> : null}
                                            Recon
                                          </button>
                                        )}
                                        {showAddFxNoteBtn && (
                                          <button
                                            type="button"
                                            disabled={isReadOnly}
                                            onClick={() => !isReadOnly && onApplyVarianceNote(elem.baseRow, elem.adjRow, adjCell)}
                                            title={isReadOnly ? "Read-only session" : "Save FX / settlement explanation note to this adjustment"}
                                            style={{
                                              padding: "2px 5px",
                                              borderRadius: "4px",
                                              border: "1px solid #fde68a",
                                              background: "#fffbeb",
                                              color: "#92400e",
                                              fontSize: "8.5px",
                                              fontWeight: "700",
                                              cursor: isReadOnly ? "not-allowed" : "pointer",
                                              opacity: isReadOnly ? 0.6 : 1,
                                              whiteSpace: "nowrap"
                                            }}
                                          >
                                            Add FX note
                                          </button>
                                        )}
                                      </div>
                                      <span
                                        onClick={() => !isReadOnly && onStartEdit && onStartEdit(elem.adjRow, adjCell)}
                                        title={isReadOnly ? "Read-only session" : "Click to edit adjustment"}
                                        style={{
                                          display: "inline-block",
                                          minWidth: "74px",
                                          textAlign: "right",
                                          padding: "2px 7px",
                                          background: isReadOnly ? "#f8fafc" : "#ffffff",
                                          border: "1px solid #cbd5e1",
                                          borderRadius: "4px",
                                          cursor: isReadOnly ? "default" : "pointer",
                                          fontVariantNumeric: "tabular-nums",
                                          fontSize: "11px",
                                          color: "#334155",
                                          fontWeight: "600"
                                        }}
                                      >
                                        {adjCell?.v || "£0.00"}
                                      </span>
                                    </div>

                                    {/* Spanning Col 3: Pulse Total */}
                                    <div style={{
                                      gridColumn: "3",
                                      gridRow: "1 / span 2",
                                      padding: "6px 6px",
                                      background: "#f8fafc",
                                      borderLeft: "1px solid #e2e8f0",
                                      borderRight: "1px solid #e2e8f0",
                                      display: "flex",
                                      alignItems: "center",
                                      justifyContent: "center"
                                    }}>
                                      <span style={{ fontSize: "11.5px", fontWeight: "700", color: "#0f172a", fontVariantNumeric: "tabular-nums" }}>
                                        {totalFmt}
                                      </span>
                                    </div>

                                    {/* Spanning Col 4: Transactions Total */}
                                    <div style={{
                                      gridColumn: "4",
                                      gridRow: "1 / span 2",
                                      padding: "6px 6px",
                                      background: "#f8fafc",
                                      display: "flex",
                                      alignItems: "center",
                                      justifyContent: "center"
                                    }}>
                                      {isAvailable ? (
                                        <span
                                          style={{
                                            padding: "3px 8px",
                                            borderRadius: "12px",
                                            fontSize: "11px",
                                            fontWeight: "700",
                                            fontVariantNumeric: "tabular-nums",
                                            background: isMatch ? "#dcfce7" : "#fee2e2",
                                            color: isMatch ? "#166534" : "#991b1b",
                                            border: isMatch ? "1px solid #86efac" : "1px solid #fca5a5"
                                          }}
                                          title={isMatch
                                            ? `Matches Pulse total: ${formatGBP(txVal)}`
                                            : `Variance: Transactions total ${formatGBP(txVal)} vs Pulse total ${totalFmt} (Diff: ${formatGBP(txVal - totalVal)})`
                                          }
                                        >
                                          {formatGBP(txVal)}
                                        </span>
                                      ) : (
                                        <span style={{ color: "#94a3b8", fontSize: "11px" }}>—</span>
                                      )}
                                    </div>

                                    {/* Expandable Salaries Breakdown Drawer */}
                                    {elem.mappedItemType === "salaries" && salariesDrawerOpen && (
                                      <SalariesBreakdownDrawer
                                        cashflowComparisons={reconData?.cashflowComparisons || []}
                                        liveCategoryTotals={liveCategoryTotals}
                                        salariesProfitShare={reconData?.salariesProfitShare || null}
                                        salariesBaseVal={baseVal}
                                        salariesAdjVal={adjVal}
                                        salariesPulseTotalVal={totalVal}
                                        staffPayrollBreakdown={reconData?.staffPayrollBreakdown || []}
                                        bankTxns={bankTxns}
                                        generatedSalariesNote={reconData?.generatedSalariesNote || ""}
                                        isLoading={Boolean(isRefreshing || fetchingApi || updatingTxns || syncing || isFinishingGuided)}
                                        isReadOnly={isReadOnly}
                                        staffBreakdownOpen={staffBreakdownOpen}
                                        onToggleStaffBreakdown={() => setStaffBreakdownOpen(prev => !prev)}
                                        onClose={() => setSalariesDrawerOpen(false)}
                                        onApplySalariesNote={handleApplySalariesNote}
                                        applyingSalariesNote={applyingSalariesNote}
                                        compact={true}
                                        showSumAttrs={false}
                                      />
                                    )}
                                  </div>
                                );
                              }

                              // Standalone operational row (e.g. Other adjustments)
                              const row = elem.row;
                              const cell = row?.cells?.[cIdx];
                              return (
                                <div
                                  key={elem.id}
                                  style={{
                                    display: "grid",
                                    gridTemplateColumns: singleGridCols,
                                    alignItems: "center",
                                    background: "#ffffff",
                                    border: "1px solid #e2e8f0",
                                    borderRadius: "8px",
                                    overflow: "hidden"
                                  }}
                                >
                                  <div style={{ gridColumn: "1", padding: "6px 10px", fontWeight: "600", fontSize: "11.5px", color: "#1e293b" }}>
                                    {elem.title}
                                  </div>
                                  <div style={{ gridColumn: "2 / span 3", padding: "6px 10px", textAlign: "right", display: "flex", alignItems: "center", justifyContent: "flex-end", gap: "6px" }}>
                                    {renderInlineNoteBtn(row, cell)}
                                    {elem.isAdjustment ? (
                                      <span
                                        onClick={() => !isReadOnly && onStartEdit && onStartEdit(row, cell)}
                                        title={isReadOnly ? "Read-only session" : "Click to edit adjustment"}
                                        style={{
                                          display: "inline-block",
                                          minWidth: "74px",
                                          textAlign: "right",
                                          padding: "2px 7px",
                                          background: isReadOnly ? "#f8fafc" : "#ffffff",
                                          border: "1px solid #cbd5e1",
                                          borderRadius: "4px",
                                          cursor: isReadOnly ? "default" : "pointer",
                                          fontVariantNumeric: "tabular-nums",
                                          fontSize: "11px",
                                          color: "#334155",
                                          fontWeight: "600"
                                        }}
                                      >
                                        {cell?.v || "£0.00"}
                                      </span>
                                    ) : (
                                      <span style={{ fontVariantNumeric: "tabular-nums", fontSize: "11.5px", color: "#334155" }}>
                                        {cell?.v || ""}
                                      </span>
                                    )}
                                  </div>
                                </div>
                              );
                            })}
                          </div>

                          {/* Summary & Cash Balance Section */}
                          {groupedElements.some(e => e.isSummary) && (
                            <>
                              <div style={{ display: "flex", alignItems: "center", gap: "10px", marginTop: "6px", marginBottom: "2px" }}>
                                <div style={{ height: "1px", flex: 1, background: "#e2e8f0" }} />
                                <span style={{ fontSize: "10px", fontWeight: "700", color: "#64748b", textTransform: "uppercase", letterSpacing: "0.05em" }}>
                                  Reconciliation & cash balance
                                </span>
                                <div style={{ height: "1px", flex: 1, background: "#e2e8f0" }} />
                              </div>

                              <div style={{ display: "flex", flexDirection: "column", gap: "5px" }}>
                                {groupedElements.filter(e => e.isSummary).map((elem) => {
                                  const row = elem.row;
                                  const cell = row?.cells?.[cIdx];
                                  const hasCellVal = cell?.v !== undefined && cell?.v !== null && String(cell.v).trim() !== "";
                                  const valNum = parseAmount(cell?.v);
                                  const isDiff = elem.isDifference;
                                  const isActualClosing = elem.title.toLowerCase().includes("actual closing balance");
                                  const isClosing = elem.title.toLowerCase().includes("closing balance");
                                  const isNet = elem.title.toLowerCase().includes("net cash movement");
                                  const isInBalance = isDiff && hasCellVal && Math.abs(valNum) < 0.005;
                                  const isMissingActual = isDiff && !hasCellVal;

                                  let cardBg = "#ffffff";
                                  let cardBorder = "1px solid #e2e8f0";
                                  if (isDiff) {
                                    if (isInBalance) {
                                      cardBg = "#f0fdf4";
                                      cardBorder = "1px solid #86efac";
                                    } else if (isMissingActual) {
                                      cardBg = "#fffbeb";
                                      cardBorder = "1px solid #fde68a";
                                    } else {
                                      cardBg = "#fef2f2";
                                      cardBorder = "1px solid #fca5a5";
                                    }
                                  } else if (isClosing) {
                                    cardBg = "#eff6ff";
                                    cardBorder = "1px solid #93c5fd";
                                  } else if (isNet) {
                                    cardBg = "#f8fafc";
                                    cardBorder = "1px solid #cbd5e1";
                                  }

                                  const diffTextColor = isInBalance ? "#166534" : (isMissingActual ? "#92400e" : "#991b1b");

                                  return (
                                    <div
                                      key={elem.id}
                                      style={{
                                        display: "grid",
                                        gridTemplateColumns: singleGridCols,
                                        alignItems: "center",
                                        background: cardBg,
                                        border: cardBorder,
                                        borderRadius: "8px",
                                        overflow: "hidden"
                                      }}
                                    >
                                      <div style={{
                                        gridColumn: "1 / span 2",
                                        padding: "7px 10px",
                                        fontWeight: "700",
                                        fontSize: "11.5px",
                                        color: isDiff ? diffTextColor : (isClosing || isNet ? "#1e40af" : "#1e293b"),
                                        display: "flex",
                                        alignItems: "center",
                                        gap: "6px"
                                      }}>
                                        <span>{elem.title}</span>
                                        {isInBalance && (
                                          <span style={{ fontSize: "9px", padding: "1px 6px", background: "#dcfce7", color: "#166534", borderRadius: "4px", fontWeight: "800", textTransform: "uppercase" }}>
                                            In balance ✓
                                          </span>
                                        )}
                                        {isMissingActual && (
                                          <span style={{ fontSize: "9px", padding: "1px 6px", background: "#fef3c7", color: "#92400e", borderRadius: "4px", fontWeight: "700" }}>
                                            Actual balance missing
                                          </span>
                                        )}
                                      </div>
                                      <div style={{
                                        gridColumn: "3 / span 2",
                                        padding: "7px 10px",
                                        textAlign: "right",
                                        fontWeight: "700",
                                        fontSize: "12px",
                                        color: isDiff ? diffTextColor : (isClosing || isNet ? "#1e40af" : "#1e293b"),
                                        display: "flex",
                                        alignItems: "center",
                                        justifyContent: "flex-end",
                                        gap: "6px",
                                        fontVariantNumeric: "tabular-nums"
                                      }}>
                                        {renderInlineNoteBtn(row, cell)}
                                        {isActualClosing && !hasCellVal ? (
                                          <span style={{ color: "#94a3b8", fontWeight: "500", fontStyle: "italic", fontSize: "11px" }}>
                                            Not entered
                                          </span>
                                        ) : (
                                          <span>{isInBalance ? "✓ £0.00" : (isMissingActual ? "—" : (cell?.v || ""))}</span>
                                        )}
                                      </div>
                                    </div>
                                  );
                                })}
                              </div>
                            </>
                          )}
                        </>
                      )}
                    </div>
                  );
                })()}

                {/* 2. Revenue Breakdown */}
                {activeRightTab === "revenue" && (
                  <AlignedBreakdownView
                    type="revenue"
                    bankItems={liveRevenueBankItems}
                    pulseItems={sanitizedPulseInvoices}
                    comparison={revenueComparison}
                    title="Revenue matching"
                    subtitle={isAdmin ? "Bank deposits tagged as Revenue vs paid invoices from Pulse Monthly! tab:" : "Bank deposits tagged as Revenue vs paid invoices in Pulse:"}
                  />
                )}

                {/* 3. Contractors Breakdown */}
                {activeRightTab === "contractors" && (
                  <AlignedBreakdownView
                    type="contractors"
                    bankItems={liveContractorsBankItems}
                    pulseItems={sanitizedPulseContractors}
                    comparison={contractorsComparison}
                    title="Contractors matching"
                    subtitle="Bank debits tagged as Contractors vs Pulse contractor payments:"
                  />
                )}

                {/* 4. Direct Costs Breakdown */}
                {activeRightTab === "direct_costs" && (
                  <AlignedBreakdownView
                    type="direct_costs"
                    bankItems={liveDirectCostsBankItems}
                    pulseItems={sanitizedPulseDirectCosts}
                    comparison={directCostsComparison}
                    title="Direct costs matching"
                    subtitle="Bank debits tagged as Direct costs vs Pulse direct cost job items:"
                  />
                )}


              </div>
            </div>
          </div>
        </>
      )}

      {/* PASTE / UPLOAD MODAL */}
      {showPasteModal && (
        <div style={{
          position: "fixed",
          inset: 0,
          background: "rgba(15, 23, 42, 0.6)",
          backdropFilter: "blur(4px)",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          zIndex: 9999,
          padding: "calc(16px + env(safe-area-inset-top, 0px)) calc(16px + env(safe-area-inset-right, 0px)) calc(16px + env(safe-area-inset-bottom, 0px)) calc(16px + env(safe-area-inset-left, 0px))", boxSizing: "border-box"
        }}>
          <div style={{
            background: "#ffffff",
            borderRadius: "14px",
            width: "1100px",
            maxWidth: "96vw",
            maxHeight: "min(92vh, 100%)",
            display: "flex",
            flexDirection: "column",
            boxShadow: "0 25px 50px -12px rgba(0, 0, 0, 0.25)",
            overflow: "hidden"
          }}>
            {/* Modal Header */}
            <div style={{
              padding: "16px 22px",
              borderBottom: "1px solid #e2e8f0",
              background: "#f8fafc",
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center"
            }}>
              <div>
                <h3 style={{ margin: "0 0 4px", fontSize: "16px", fontWeight: "700", color: "#0f172a" }}>
                  Ingest unreconciled statement lines
                </h3>
                <p style={{ margin: 0, fontSize: "12px", color: "#64748b" }}>
                  Upload a <strong>bank reconciliation summary (.xlsx / .csv)</strong> report or paste statement rows for <strong>{reconData?.targetMonthLabel || eomMonthKey}</strong>.
                </p>
              </div>
              <button
                onClick={() => {
                  setShowPasteModal(false);
                  setPasteRawText("");
                  setParsedPreview(null);
                  setParsedItems([]);
                  setShowSkippedAccordion(false);
                }}
                style={{ background: "none", border: "none", fontSize: "20px", color: "#94a3b8", cursor: "pointer", padding: "4px 8px" }}
              >
                ✕
              </button>
            </div>

            {/* Modal Body (Scrollable) */}
            <div style={{ padding: "20px 22px", overflowY: "auto", flex: 1, display: "flex", flexDirection: "column", gap: "16px" }}>
              {!parsedPreview ? (
                <>
                  {/* Mode switcher tabs & Account selector */}
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "10px" }}>
                    <div style={{ display: "inline-flex", background: "#f1f5f9", padding: "3px", borderRadius: "8px" }}>
                      <button
                        type="button"
                        onClick={() => setUploadMode("file")}
                        style={{
                          padding: "6px 16px",
                          border: "none",
                          borderRadius: "6px",
                          background: uploadMode === "file" ? "#ffffff" : "transparent",
                          color: uploadMode === "file" ? "#0284c7" : "#64748b",
                          fontWeight: uploadMode === "file" ? "700" : "500",
                          fontSize: "12px",
                          cursor: "pointer",
                          boxShadow: uploadMode === "file" ? "0 1px 2px rgba(0,0,0,0.06)" : "none"
                        }}
                      >
                        Upload Excel / CSV (.xlsx, .csv)
                      </button>
                      <button
                        type="button"
                        onClick={() => setUploadMode("paste")}
                        style={{
                          padding: "6px 16px",
                          border: "none",
                          borderRadius: "6px",
                          background: uploadMode === "paste" ? "#ffffff" : "transparent",
                          color: uploadMode === "paste" ? "#0284c7" : "#64748b",
                          fontWeight: uploadMode === "paste" ? "700" : "500",
                          fontSize: "12px",
                          cursor: "pointer",
                          boxShadow: uploadMode === "paste" ? "0 1px 2px rgba(0,0,0,0.06)" : "none"
                        }}
                      >
                        Copy & paste text
                      </button>
                    </div>

                    {/* Bank Account Selector & Statement platform (DA1) */}
                    <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
                      <div style={{ display: "flex", alignItems: "center", gap: "8px", background: "#f8fafc", padding: "4px 10px", borderRadius: "8px", border: "1px solid #cbd5e1" }}>
                        <span style={{ fontSize: "12px", fontWeight: "700", color: "#334155" }}>Target account:</span>
                        {isGuidedSetupOpen ? (
                          <span style={{ fontSize: "11px", fontWeight: "700", color: "#0f172a", padding: "4px 6px" }}>
                            {selectedUploadAccount || defaultAccount}
                          </span>
                        ) : (
                          <select
                            value={selectedUploadAccount}
                            onChange={e => setSelectedUploadAccount(e.target.value)}
                            style={{
                              padding: "4px 8px",
                              fontSize: "11px",
                              fontWeight: "600",
                              borderRadius: "5px",
                              border: "1px solid #cbd5e1",
                              background: "#ffffff",
                              color: "#0f172a",
                              cursor: "pointer",
                              minWidth: "180px"
                            }}
                          >
                            {(reconData?.trackedBankAccounts || []).map(acc => (
                              <option key={acc} value={acc}>
                                {acc}
                              </option>
                            ))}
                            {(reconData?.trackedNonCashBankAccounts || []).map(acc => (
                              <option key={acc.name || acc} value={acc.name || acc}>
                                {acc.name || acc} (Non-cash)
                              </option>
                            ))}
                            <option value="">(All / unspecified account)</option>
                          </select>
                        )}
                      </div>

                      <div style={{ display: "flex", alignItems: "center", gap: "6px", background: "#f8fafc", padding: "4px 10px", borderRadius: "8px", border: "1px solid #cbd5e1", fontSize: "11px" }}>
                        <span style={{ color: "#475569", fontWeight: "600" }}>Statement platform{isAdmin ? " (DA1)" : ""}:</span>
                        <select
                          value={da1Platform}
                          onChange={e => !isReadOnly && handleUpdateDa1Platform(e.target.value)}
                          disabled={isReadOnly || updatingDa1}
                          style={{
                            padding: "3px 6px",
                            borderRadius: "4px",
                            border: "1px solid #94a3b8",
                            background: "#ffffff",
                            fontSize: "11px",
                            fontWeight: "700",
                            color: da1Platform.toLowerCase().includes("quick") ? "#047857" : "#0284c7",
                            cursor: "pointer"
                          }}
                        >
                          <option value="Xero">Xero (statement debits negative)</option>
                          <option value="Quickbooks">QuickBooks (statement debits positive)</option>
                        </select>
                      </div>
                    </div>
                  </div>

                  {uploadMode === "file" ? (
                    <div
                      onDragOver={(e) => { e.preventDefault(); if (!isReadOnly) setIsDragOver(true); }}
                      onDragLeave={() => setIsDragOver(false)}
                      onDrop={(e) => { if (!isReadOnly) handleDropFile(e); else e.preventDefault(); }}
                      style={{
                        border: `2px dashed ${isDragOver ? "#0284c7" : "#cbd5e1"}`,
                        borderRadius: "10px",
                        padding: "40px 20px",
                        textAlign: "center",
                        background: isDragOver ? "#f0f9ff" : "#f8fafc",
                        cursor: isReadOnly ? "not-allowed" : "pointer",
                        opacity: isReadOnly ? 0.6 : 1,
                        transition: "all 0.15s"
                      }}
                      onClick={() => { if (!isReadOnly) document.getElementById("recon-file-input")?.click(); }}
                    >
                      <input
                        id="recon-file-input"
                        type="file"
                        accept=".xlsx,.xls,.csv"
                        disabled={isReadOnly}
                        onChange={(e) => { if (!isReadOnly) handleFileUpload(e); }}
                        style={{ display: "none" }}
                      />
                      
                      <div style={{ fontSize: "14px", fontWeight: "700", color: "#1e293b", marginBottom: "4px" }}>
                        Click to select or drag & drop your reconciliation file
                      </div>
                      <div style={{ fontSize: "12px", color: "#64748b" }}>
                        Supports <strong>.xlsx, .xls, .csv</strong> exported directly from Xero or QuickBooks.
                      </div>
                      {pasteParsing && (
                        <div style={{ marginTop: "14px", display: "flex", alignItems: "center", justifyContent: "center", gap: "8px", color: "#0284c7", fontSize: "13px", fontWeight: "600" }}>
                          <Spinner size={16} color="#0284c7" /> Parsing file...
                        </div>
                      )}
                    </div>
                  ) : (
                    <div>
                      <div style={{ fontSize: "12px", color: "#64748b", marginBottom: "6px" }}>
                        Paste raw copied text from your clipboard below:
                      </div>
                      <textarea
                        rows={9}
                        placeholder="Paste statement rows here (Date [tab] Description [tab] Reference [tab] Amount)..."
                        value={pasteRawText}
                        onChange={e => setPasteRawText(e.target.value)}
                        style={{
                          width: "100%",
                          padding: "10px",
                          fontSize: "11px",
                          fontFamily: "monospace",
                          borderRadius: "8px",
                          border: "1px solid #cbd5e1",
                          boxSizing: "border-box"
                        }}
                      />
                      <div style={{ display: "flex", justifyContent: "flex-end", marginTop: "10px" }}>
                        <button
                          onClick={() => !isReadOnly && handleParsePaste()}
                          disabled={isReadOnly || pasteParsing || !pasteRawText.trim()}
                          style={{
                            padding: "8px 18px",
                            background: "#0284c7",
                            color: "#ffffff",
                            border: "none",
                            borderRadius: "6px",
                            fontSize: "12px",
                            fontWeight: "600",
                            cursor: pasteParsing || !pasteRawText.trim() ? "default" : "pointer"
                          }}
                        >
                          {pasteParsing ? <><Spinner /> Parsing...</> : "Parse clipboard text"}
                        </button>
                      </div>
                    </div>
                  )}
                </>
              ) : (
                /* PARSED RESULTS VIEW WITH CHECKBOXES AND DIAGNOSTICS */
                <div style={{ display: "flex", flexDirection: "column", gap: "14px" }}>
                  {/* Results Summary Bar */}
                  <div style={{
                    padding: "12px 16px",
                    background: "#f0fdf4",
                    border: "1px solid #bbf7d0",
                    borderRadius: "8px",
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    flexWrap: "wrap",
                    gap: "10px"
                  }}>
                    <div>
                      <div style={{ fontWeight: "700", fontSize: "13px", color: "#166534", display: "flex", alignItems: "center", gap: "6px" }}>
                        <span>✓ Parsed {parsedItems.length} transactions</span>
                        <span style={{ fontSize: "12px", fontWeight: "600", color: "#15803d" }}>
                          ({parsedItems.filter(i => i.selected).length} selected to add)
                        </span>
                      </div>
                      <div style={{ fontSize: "11px", color: "#166534", marginTop: "2px" }}>
                        <strong>{parsedPreview.inMonthCount || 0}</strong> in target month ({reconData?.targetMonthLabel || eomMonthKey}) •{" "}
                        <strong>{parsedPreview.otherMonthCount || 0}</strong> outside month •{" "}
                        <strong>{parsedPreview.skippedSummaryCount || 0}</strong> summary/heading lines filtered
                      </div>
                    </div>

                    {/* Section Filter (For Xero Reports with Plus Unreconciled Statement Lines) */}
                    {parsedPreview.hasUnreconSection && (
                      <div style={{
                        display: "flex",
                        alignItems: "center",
                        gap: "8px",
                        background: "#ffffff",
                        padding: "4px 10px",
                        borderRadius: "6px",
                        border: "1px solid #86efac",
                        fontSize: "11px"
                      }}>
                        <span style={{ fontWeight: "700", color: "#166534" }}>Filter:</span>
                        <label style={{ display: "inline-flex", alignItems: "center", gap: "4px", cursor: "pointer", fontWeight: filterOnlyUnreconSection ? "700" : "500", color: filterOnlyUnreconSection ? "#166534" : "#64748b" }}>
                          <input
                            type="radio"
                            name="reconSectionRadio"
                            checked={filterOnlyUnreconSection}
                            onChange={() => setFilterOnlyUnreconSection(true)}
                            style={{ cursor: "pointer" }}
                          />
                          Plus unreconciled statement lines only ({parsedPreview.unreconSectionCount || 0})
                        </label>
                        <label style={{ display: "inline-flex", alignItems: "center", gap: "4px", cursor: "pointer", fontWeight: !filterOnlyUnreconSection ? "700" : "500", color: !filterOnlyUnreconSection ? "#166534" : "#64748b" }}>
                          <input
                            type="radio"
                            name="reconSectionRadio"
                            checked={!filterOnlyUnreconSection}
                            onChange={() => setFilterOnlyUnreconSection(false)}
                            style={{ cursor: "pointer" }}
                          />
                          All sections ({parsedItems.length})
                        </label>
                      </div>
                    )}

                    {/* Target Account Selector */}
                    <div style={{ display: "flex", alignItems: "center", gap: "6px", background: "#ffffff", padding: "4px 8px", borderRadius: "6px", border: "1px solid #86efac" }}>
                      <span style={{ fontSize: "11px", fontWeight: "700", color: "#166534" }}>Assign to:</span>
                      {isGuidedSetupOpen ? (
                        <span style={{ fontSize: "11px", fontWeight: "700", color: "#166534", padding: "2px 6px" }}>
                          {selectedUploadAccount || defaultAccount}
                        </span>
                      ) : (
                        <select
                          value={selectedUploadAccount}
                          onChange={e => setSelectedUploadAccount(e.target.value)}
                          style={{
                            padding: "3px 6px",
                            fontSize: "11px",
                            fontWeight: "600",
                            borderRadius: "4px",
                            border: "1px solid #cbd5e1",
                            background: "#ffffff",
                            color: "#166534",
                            cursor: "pointer"
                          }}
                        >
                          {(reconData?.trackedBankAccounts || []).map(acc => (
                            <option key={acc} value={acc}>
                              {acc}
                            </option>
                          ))}
                          {(reconData?.trackedNonCashBankAccounts || []).map(acc => (
                            <option key={acc.name || acc} value={acc.name || acc}>
                              {acc.name || acc} (Non-cash)
                            </option>
                          ))}
                          <option value="">(All / unspecified account)</option>
                        </select>
                      )}
                    </div>

                    {/* Quick Selection Buttons */}
                    <div style={{ display: "flex", gap: "6px", flexWrap: "wrap" }}>
                      <button
                        type="button"
                        onClick={handleSelectInMonth}
                        style={{
                          padding: "5px 10px",
                          background: "#ffffff",
                          border: "1px solid #86efac",
                          color: "#166534",
                          borderRadius: "5px",
                          fontSize: "11px",
                          fontWeight: "700",
                          cursor: "pointer"
                        }}
                      >
                        ✓ Select in-month only
                      </button>
                      <button
                        type="button"
                        onClick={handleSelectAll}
                        style={{
                          padding: "5px 10px",
                          background: "#ffffff",
                          border: "1px solid #cbd5e1",
                          color: "#475569",
                          borderRadius: "5px",
                          fontSize: "11px",
                          fontWeight: "600",
                          cursor: "pointer"
                        }}
                      >
                        Select all
                      </button>
                      <button
                        type="button"
                        onClick={handleDeselectAll}
                        style={{
                          padding: "5px 10px",
                          background: "#ffffff",
                          border: "1px solid #cbd5e1",
                          color: "#475569",
                          borderRadius: "5px",
                          fontSize: "11px",
                          fontWeight: "600",
                          cursor: "pointer"
                        }}
                      >
                        Deselect all
                      </button>
                    </div>
                  </div>

                  {/* Interactive Transactions Table */}
                  <div style={{
                    border: "1px solid #cbd5e1",
                    borderRadius: "8px",
                    overflow: "hidden",
                    maxHeight: "360px",
                    overflowY: "auto",
                    background: "#ffffff"
                  }}>
                    <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "12px" }}>
                      <thead style={{ position: "sticky", top: 0, background: "#f8fafc", zIndex: 1, borderBottom: "1px solid #cbd5e1" }}>
                        <tr style={{ color: "#475569", textAlign: "left" }}>
                          <th style={{ padding: "8px 10px", width: "36px", textAlign: "center" }}>
                            <input
                              type="checkbox"
                              checked={displayedParsedItems.length > 0 && displayedParsedItems.every(i => i.selected)}
                              onChange={(e) => e.target.checked ? handleSelectAll() : handleDeselectAll()}
                              style={{ cursor: "pointer" }}
                            />
                          </th>
                          <th style={{ padding: "8px 10px", width: "90px" }}>Date</th>
                          <th style={{ padding: "8px 10px", width: "95px" }}>Month</th>
                          <th style={{ padding: "8px 10px" }}>Payee / description</th>
                          <th style={{ padding: "8px 10px", width: "120px" }}>Reference</th>
                          <th style={{ padding: "8px 10px", width: "85px", textAlign: "center" }}>Type</th>
                          <th style={{ padding: "8px 10px", width: "90px", textAlign: "right" }}>Amount</th>
                        </tr>
                      </thead>
                      <tbody>
                        {displayedParsedItems.map((item, idx) => (
                          <tr
                            key={item.id || idx}
                            onClick={() => handleToggleItem(item.id)}
                            style={{
                              borderBottom: "1px solid #f1f5f9",
                              background: item.selected ? (item.isInTargetMonth ? "#f0fdf4" : "#fffbeb") : "#ffffff",
                              cursor: "pointer",
                              transition: "background 0.1s"
                            }}
                          >
                            <td style={{ padding: "7px 10px", textAlign: "center" }} onClick={(e) => e.stopPropagation()}>
                              <input
                                type="checkbox"
                                checked={Boolean(item.selected)}
                                onChange={() => handleToggleItem(item.id)}
                                style={{ cursor: "pointer" }}
                              />
                            </td>
                            <td style={{ padding: "7px 10px", color: "#334155", fontWeight: "600", whiteSpace: "nowrap" }}>
                              {formatDateDMmmYy(item.displayDate || item.date)}
                            </td>
                            <td style={{ padding: "7px 10px" }}>
                              <span style={{
                                padding: "2px 6px",
                                borderRadius: "4px",
                                fontSize: "10px",
                                fontWeight: "700",
                                background: item.isInTargetMonth ? "#dcfce7" : "#fef3c7",
                                color: item.isInTargetMonth ? "#166534" : "#92400e",
                                border: `1px solid ${item.isInTargetMonth ? "#86efac" : "#fde68a"}`
                              }}>
                                {item.isInTargetMonth ? `✓ ${item.rowMonthLabel}` : item.rowMonthLabel}
                              </span>
                            </td>
                            <td style={{ padding: "7px 10px", color: "#1e293b", fontWeight: "500" }}>
                              <div title={item.payee || item.particulars || ""}>
                                {item.payee || item.particulars || "Transaction"}
                              </div>
                              {item.particulars && item.particulars !== item.payee && item.particulars !== item.reference && (
                                <div title={item.particulars} style={{ fontSize: "10.5px", color: "#64748b", fontWeight: "400", marginTop: "2px" }}>
                                  {item.particulars}
                                </div>
                              )}
                            </td>
                            <td style={{ padding: "7px 10px", color: "#64748b", fontSize: "11px" }}>
                              {item.reference || "—"}
                            </td>
                            <td style={{ padding: "7px 10px", textAlign: "center" }}>
                              <span style={{
                                padding: "2px 6px",
                                borderRadius: "4px",
                                fontSize: "10px",
                                fontWeight: "700",
                                background: item.outAmount > 0 ? "#fee2e2" : "#dcfce7",
                                color: item.outAmount > 0 ? "#991b1b" : "#166534"
                              }}>
                                {item.outAmount > 0 ? "Spent" : "Received"}
                              </span>
                            </td>
                            <td style={{ padding: "7px 10px", textAlign: "right", fontWeight: "700", color: item.outAmount > 0 ? "#b91c1c" : "#166534" }}>
                              £{typeof item.amount === "number" ? item.amount.toFixed(2) : item.amount}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>

                  {/* DIAGNOSTIC / DEBUG DETAILS ACCORDION */}
                  <div style={{ border: "1px solid #e2e8f0", borderRadius: "8px", overflow: "hidden" }}>
                    <button
                      type="button"
                      onClick={() => setShowSkippedAccordion(!showSkippedAccordion)}
                      style={{
                        width: "100%",
                        padding: "8px 14px",
                        background: "#f8fafc",
                        border: "none",
                        display: "flex",
                        justifyContent: "space-between",
                        alignItems: "center",
                        fontSize: "12px",
                        fontWeight: "600",
                        color: "#475569",
                        cursor: "pointer"
                      }}
                    >
                      <span style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                        <span>Diagnostic details: filtered rows & headings</span>
                        <span style={{ padding: "1px 6px", background: "#e2e8f0", borderRadius: "10px", fontSize: "11px", fontWeight: "700" }}>
                          {parsedPreview.skippedLines?.length || 0}
                        </span>
                      </span>
                      <span>{showSkippedAccordion ? "▲ Hide" : "▼ Show details"}</span>
                    </button>

                    {showSkippedAccordion && (
                      <div style={{ padding: "10px 14px", background: "#ffffff", borderTop: "1px solid #e2e8f0", maxHeight: "200px", overflowY: "auto" }}>
                        {(!parsedPreview.skippedLines || parsedPreview.skippedLines.length === 0) ? (
                          <div style={{ fontSize: "11px", color: "#94a3b8" }}>No skipped lines recorded.</div>
                        ) : (
                          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "11px" }}>
                            <thead>
                              <tr style={{ color: "#64748b", borderBottom: "1px solid #e2e8f0", textAlign: "left" }}>
                                <th style={{ padding: "4px 6px" }}>Line content</th>
                                <th style={{ padding: "4px 6px", width: "180px" }}>Filter reason</th>
                              </tr>
                            </thead>
                            <tbody>
                              {parsedPreview.skippedLines.map((s, sIdx) => (
                                <tr key={sIdx} style={{ borderBottom: "1px solid #f8fafc" }}>
                                  <td style={{ padding: "4px 6px", color: "#334155", fontFamily: "monospace", fontSize: "10px" }}>
                                    {s.line}
                                  </td>
                                  <td style={{ padding: "4px 6px", color: "#b45309", fontWeight: "600" }}>
                                    {s.reason}
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>

            {/* Modal Footer */}
            <div style={{
              padding: "14px 22px",
              borderTop: "1px solid #e2e8f0",
              background: "#f8fafc",
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center"
            }}>
              <div>
                {parsedPreview && (
                  <button
                    type="button"
                    onClick={() => {
                      setParsedPreview(null);
                      setParsedItems([]);
                    }}
                    style={{
                      background: "none",
                      border: "none",
                      color: "#0284c7",
                      fontSize: "12px",
                      fontWeight: "600",
                      cursor: "pointer",
                      padding: 0
                    }}
                  >
                    ← Upload or paste different file
                  </button>
                )}
              </div>
              <div style={{ display: "flex", gap: "8px" }}>
                <button
                  type="button"
                  onClick={() => {
                    setShowPasteModal(false);
                    setPasteRawText("");
                    setParsedPreview(null);
                    setParsedItems([]);
                    setShowSkippedAccordion(false);
                  }}
                  style={{
                    padding: "7px 16px",
                    background: "#ffffff",
                    border: "1px solid #cbd5e1",
                    borderRadius: "6px",
                    fontSize: "12px",
                    fontWeight: "600",
                    color: "#475569",
                    cursor: "pointer"
                  }}
                >
                  Cancel
                </button>
                {parsedPreview && (
                  <button
                    type="button"
                    disabled={isReadOnly}
                    onClick={() => !isReadOnly && handleApplyUnreconciled()}
                    style={{
                      padding: "7px 18px",
                      background: isReadOnly ? "#94a3b8" : "#166534",
                      color: "#ffffff",
                      border: "none",
                      borderRadius: "6px",
                      fontSize: "12px",
                      fontWeight: "700",
                      cursor: isReadOnly ? "not-allowed" : "pointer",
                      opacity: isReadOnly ? 0.6 : 1,
                      boxShadow: "0 1px 2px rgba(0,0,0,0.05)"
                    }}
                  >
                    ✓ Add selected ({parsedItems.filter(i => i.selected).length}) to transactions
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Custom PMA Dialog Modal */}
      {customModal && (
        <div style={{
          position: "fixed",
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
          background: "rgba(15, 23, 42, 0.55)",
          backdropFilter: "blur(4px)",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          zIndex: 10010,
          padding: "calc(16px + env(safe-area-inset-top, 0px)) calc(16px + env(safe-area-inset-right, 0px)) calc(16px + env(safe-area-inset-bottom, 0px)) calc(16px + env(safe-area-inset-left, 0px))", boxSizing: "border-box"
        }}>
          <div style={{
            background: "#ffffff",
            borderRadius: "12px",
            width: "450px",
            maxWidth: "92vw",
            overflow: "hidden",
            boxShadow: "0 20px 25px -5px rgba(0, 0, 0, 0.2), 0 8px 10px -6px rgba(0, 0, 0, 0.1)"
          }}>
            <div style={{
              padding: "16px 20px",
              background: customModal.type === "error" ? "#fef2f2" : customModal.type === "success" ? "#f0fdf4" : "#f8fafc",
              borderBottom: `1px solid ${customModal.type === "error" ? "#fecaca" : customModal.type === "success" ? "#bbf7d0" : "#e2e8f0"}`,
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between"
            }}>
              <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
                <span style={{ fontSize: "18px" }}>
                  {customModal.type === "error" ? "!" : customModal.type === "success" ? "✓" : "i"}
                </span>
                <h4 style={{
                  margin: 0,
                  fontSize: "15px",
                  fontWeight: "700",
                  color: customModal.type === "error" ? "#991b1b" : customModal.type === "success" ? "#166534" : "#1e293b"
                }}>
                  {customModal.title}
                </h4>
              </div>
              <button
                onClick={() => setCustomModal(null)}
                style={{
                  background: "transparent",
                  border: "none",
                  fontSize: "18px",
                  color: "#64748b",
                  cursor: "pointer",
                  padding: "2px 6px"
                }}
              >
                ✕
              </button>
            </div>

            <div style={{ padding: "20px", fontSize: "13px", color: "#334155", lineHeight: "1.5" }}>
              {isAdmin ? customModal.message : sanitizeSpreadsheetTerms(customModal.message)}
            </div>

            <div style={{
              padding: "12px 20px",
              background: "#f8fafc",
              borderTop: "1px solid #e2e8f0",
              display: "flex",
              justifyContent: "flex-end",
              alignItems: "center",
              gap: "8px",
              flexWrap: "wrap"
            }}>
              {customModal.isConfirm && (
                <button
                  type="button"
                  onClick={() => setCustomModal(null)}
                  style={{
                    padding: "7px 16px",
                    background: "#ffffff",
                    color: "#475569",
                    border: "1px solid #cbd5e1",
                    borderRadius: "6px",
                    fontSize: "13px",
                    fontWeight: "600",
                    cursor: "pointer"
                  }}
                >
                  Cancel
                </button>
              )}
              {customModal.secondaryAction && (
                <button
                  type="button"
                  onClick={() => {
                    const fn = customModal.secondaryAction.onClick;
                    setCustomModal(null);
                    if (fn) fn();
                  }}
                  style={{
                    padding: "7px 16px",
                    background: "#ffffff",
                    color: "#0284c7",
                    border: "1px solid #0284c7",
                    borderRadius: "6px",
                    fontSize: "13px",
                    fontWeight: "600",
                    cursor: "pointer"
                  }}
                >
                  {customModal.secondaryAction.label}
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  const onOk = customModal.onConfirm;
                  setCustomModal(null);
                  if (onOk) onOk();
                }}
                style={{
                  padding: "7px 18px",
                  background: customModal.isConfirm ? "#dc2626" : (customModal.type === "error" ? "#ef4444" : "#0284c7"),
                  color: "#ffffff",
                  border: "none",
                  borderRadius: "6px",
                  fontSize: "13px",
                  fontWeight: "600",
                  cursor: "pointer"
                }}
              >
                {customModal.confirmText || "OK"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* GUIDED SETUP MODAL */}
      {isGuidedSetupOpen && (
        <div style={{
          position: "fixed",
          inset: 0,
          background: "rgba(15, 23, 42, 0.65)",
          backdropFilter: "blur(4px)",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          zIndex: 9990,
          padding: "calc(20px + env(safe-area-inset-top, 0px)) calc(20px + env(safe-area-inset-right, 0px)) calc(20px + env(safe-area-inset-bottom, 0px)) calc(20px + env(safe-area-inset-left, 0px))", boxSizing: "border-box"
        }}>
          <div style={{
            background: "#ffffff",
            borderRadius: "14px",
            width: guidedStep === 4 ? "1050px" : "860px",
            maxWidth: "96vw",
            maxHeight: "min(92vh, 100%)",
            display: "flex",
            flexDirection: "column",
            boxShadow: "0 20px 25px -5px rgba(0,0,0,0.2), 0 10px 10px -5px rgba(0,0,0,0.05)",
            overflow: "hidden"
          }}>
            {/* Modal Header */}
            <div style={{
              padding: "16px 24px",
              borderBottom: "1px solid #e2e8f0",
              background: "#f8fafc",
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center"
            }}>
              <div>
                <h3 style={{ margin: "0 0 2px", fontSize: "16px", fontWeight: "700", color: "#0f172a" }}>
                  Guided reconciliation setup
                </h3>
                <p style={{ margin: 0, fontSize: "12px", color: "#64748b" }}>
                  {reconData?.targetMonthLabel || "Target month"} · {selectedClient}
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  setGuidedStep(1);
                  setGuidedCashAccountIdx(0);
                  dismissToast("cashflow-wb-api");
                  setIsGuidedSetupOpen(false);
                }}
                style={{
                  background: "transparent",
                  border: "none",
                  fontSize: "18px",
                  color: "#64748b",
                  cursor: "pointer",
                  padding: "4px"
                }}
              >
                ✕
              </button>
            </div>

            {/* Stepper Progress Bar */}
            <div style={{
              padding: "12px 24px",
              background: "#ffffff",
              borderBottom: "1px solid #f1f5f9",
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: "8px"
            }}>
              {[
                { step: 1, label: "Import transactions" },
                { step: 2, label: "Add unreconciled items" },
                { step: 3, label: "Verify unreconciled" },
                { step: 4, label: "Review categories" }
              ].map(s => {
                const isActive = guidedStep === s.step;
                const isPassed = guidedStep > s.step;
                return (
                  <div
                    key={s.step}
                    onClick={() => {
                      setGuidedStep(s.step);
                      if (s.step === 2) setGuidedCashAccountIdx(0);
                    }}
                    style={{
                      flex: 1,
                      display: "flex",
                      alignItems: "center",
                      gap: "8px",
                      padding: "6px 12px",
                      borderRadius: "6px",
                      background: isActive ? "#eff6ff" : isPassed ? "#f0fdf4" : "#f8fafc",
                      border: `1px solid ${isActive ? "#bfdbfe" : isPassed ? "#bbf7d0" : "#e2e8f0"}`,
                      fontSize: "12px",
                      fontWeight: isActive ? "700" : "600",
                      color: isActive ? "#0369a1" : isPassed ? "#166534" : "#64748b",
                      cursor: "pointer"
                    }}
                  >
                    <span style={{
                      width: "18px",
                      height: "18px",
                      borderRadius: "50%",
                      background: isActive ? "#0284c7" : isPassed ? "#166534" : "#cbd5e1",
                      color: "#ffffff",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      fontSize: "10.5px",
                      fontWeight: "700",
                      flexShrink: 0
                    }}>
                      {isPassed ? "✓" : s.step}
                    </span>
                    <span style={{ whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                      {s.label}
                    </span>
                  </div>
                );
              })}
            </div>

            {/* Modal Body */}
            <div style={{ padding: "24px", overflowY: "auto", flex: 1 }}>
              {/* STEP 1: IMPORT BANK TRANSACTIONS */}
              {guidedStep === 1 && (
                <div style={{ display: "flex", flexDirection: "column", gap: "18px" }}>
                  <div>
                    <h4 style={{ margin: "0 0 6px", fontSize: "15px", fontWeight: "700", color: "#1e293b" }}>
                      Step 1: Import bank transactions from accounting tool
                    </h4>
                    <p style={{ margin: 0, fontSize: "13px", color: "#64748b", lineHeight: "1.5" }}>
                      To get started, import all reconciled bank transactions from {da1Platform} for {reconData?.targetMonthLabel || "this month"}. This will download all transaction lines for your tracked bank accounts into the reconciliation table.
                    </p>
                  </div>

                  <div style={{
                    padding: "16px 20px",
                    background: "#f8fafc",
                    border: "1px solid #e2e8f0",
                    borderRadius: "10px",
                    display: "flex",
                    flexDirection: "column",
                    gap: "10px"
                  }}>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                      <span style={{ fontSize: "12px", color: "#64748b", fontWeight: "600" }}>Connected accounting tool:</span>
                      <span style={{ fontSize: "12px", fontWeight: "700", color: "#1e293b" }}>{da1Platform}</span>
                    </div>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                      <span style={{ fontSize: "12px", color: "#64748b", fontWeight: "600" }}>Tracked cash bank accounts:</span>
                      <span style={{ fontSize: "12px", fontWeight: "600", color: "#0369a1" }}>
                        {cashAccounts.join(", ")}
                      </span>
                    </div>
                    {nonCashAccounts.length > 0 && (
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                        <span style={{ fontSize: "12px", color: "#64748b", fontWeight: "600" }}>Tracked non-cash accounts (P&amp;L only):</span>
                        <span style={{ fontSize: "12px", fontWeight: "600", color: "#6d28d9" }}>
                          {nonCashAccounts.join(", ")}
                        </span>
                      </div>
                    )}
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                      <span style={{ fontSize: "12px", color: "#64748b", fontWeight: "600" }}>Current imported transactions:</span>
                      <span style={{
                        fontSize: "12px",
                        fontWeight: "700",
                        color: bankTxns.filter(t => t.isReconciled !== false).length > 0 ? "#166534" : "#64748b"
                      }}>
                        {bankTxns.filter(t => t.isReconciled !== false).length} transaction{bankTxns.filter(t => t.isReconciled !== false).length !== 1 ? "s" : ""}
                      </span>
                    </div>
                  </div>

                  <div style={{ display: "flex", alignItems: "center", gap: "12px", marginTop: "10px", flexWrap: "wrap" }}>
                    <button
                      type="button"
                      onClick={() => !isReadOnly && handleFetchApiTxns()}
                      disabled={isReadOnly || fetchingApi}
                      style={{
                        padding: "10px 20px",
                        background: "#0284c7",
                        color: "#ffffff",
                        border: "none",
                        borderRadius: "8px",
                        fontSize: "13px",
                        fontWeight: "600",
                        cursor: fetchingApi ? "wait" : "pointer",
                        display: "inline-flex",
                        alignItems: "center",
                        gap: "8px"
                      }}
                    >
                      {fetchingApi ? <Spinner size={14} /> : null}
                      {bankTxns.filter(t => t.isReconciled !== false).length > 0 ? "Re-import bank transactions" : "Import bank transactions"}
                    </button>

                    {bankTxns.filter(t => t.isReconciled !== false).length > 0 && (
                      <button
                        type="button"
                        onClick={() => {
                          setGuidedStep(2);
                          setGuidedCashAccountIdx(0);
                        }}
                        style={{
                          padding: "10px 22px",
                          background: "#166534",
                          color: "#ffffff",
                          border: "1px solid #166534",
                          borderRadius: "8px",
                          fontSize: "13px",
                          fontWeight: "600",
                          cursor: "pointer",
                          marginLeft: "auto"
                        }}
                      >
                        Next: Add unreconciled items →
                      </button>
                    )}
                  </div>
                </div>
              )}

              {/* STEP 2: ADD UNRECONCILED ITEMS FOR EACH CASH & NON-CASH BANK ACCOUNT */}
              {guidedStep === 2 && (
                <div style={{ display: "flex", flexDirection: "column", gap: "18px" }}>
                  {(() => {
                    const currentAccObj = guidedUnreconAccounts[guidedCashAccountIdx] || { name: cashAccounts[0] || "", isNonCash: false };
                    const currentAccount = currentAccObj.name;
                    const currentIsNonCash = Boolean(currentAccObj.isNonCash);
                    const itemsForThisAcc = unreconItems.filter(i => {
                      const acc = (i.accountName || (i.isNonCash ? "" : defaultAccount) || "").trim().toLowerCase();
                      return acc === currentAccount.trim().toLowerCase();
                    });

                    return (
                      <>
                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "12px", flexWrap: "wrap" }}>
                          <div>
                            <h4 style={{ margin: "0 0 6px", fontSize: "15px", fontWeight: "700", color: "#1e293b" }}>
                              Step 2: Add unreconciled items
                            </h4>
                            <p style={{ margin: 0, fontSize: "13px", color: "#64748b", lineHeight: "1.5" }}>
                              {currentIsNonCash
                                ? `Add any statement lines for ${currentAccount} that have not yet been reconciled in ${da1Platform}. Non-cash items feed P&L additions only and do not affect cash flow totals.`
                                : `Add any statement lines for each tracked account that have not yet been reconciled in ${da1Platform}.`}
                            </p>
                          </div>
                          <div style={{
                            padding: "4px 12px",
                            background: currentIsNonCash ? "#f5f3ff" : "#eff6ff",
                            border: `1px solid ${currentIsNonCash ? "#ddd6fe" : "#bfdbfe"}`,
                            borderRadius: "20px",
                            fontSize: "12px",
                            fontWeight: "700",
                            color: currentIsNonCash ? "#6d28d9" : "#0369a1"
                          }}>
                            Account {guidedCashAccountIdx + 1} of {guidedUnreconAccounts.length}
                          </div>
                        </div>

                        {/* Account Card */}
                        <div style={{
                          padding: "20px",
                          background: "#ffffff",
                          border: `1px solid ${currentIsNonCash ? "#ddd6fe" : "#cbd5e1"}`,
                          borderLeft: currentIsNonCash ? "4px solid #7c3aed" : "1px solid #cbd5e1",
                          borderRadius: "10px",
                          boxShadow: "0 1px 3px rgba(0,0,0,0.03)"
                        }}>
                          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "14px", flexWrap: "wrap", gap: "8px" }}>
                            <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
                              <div>
                                <h5 style={{ margin: "0 0 2px", fontSize: "14px", fontWeight: "700", color: "#0f172a" }}>
                                  {currentAccount}
                                </h5>
                                <span style={{
                                  fontSize: "11px",
                                  fontWeight: "600",
                                  color: currentIsNonCash ? "#6d28d9" : "#64748b",
                                  background: currentIsNonCash ? "#f5f3ff" : "transparent",
                                  padding: currentIsNonCash ? "1px 6px" : 0,
                                  borderRadius: "4px",
                                  border: currentIsNonCash ? "1px solid #ddd6fe" : "none"
                                }}>
                                  {currentIsNonCash ? "Non-cash account · P&L additions only" : "Cash bank account"}
                                </span>
                              </div>
                            </div>
                            <span style={{
                              padding: "3px 10px",
                              borderRadius: "12px",
                              fontSize: "12px",
                              fontWeight: "700",
                              background: itemsForThisAcc.length > 0 ? "#dcfce7" : "#f1f5f9",
                              color: itemsForThisAcc.length > 0 ? "#166534" : "#64748b",
                              border: `1px solid ${itemsForThisAcc.length > 0 ? "#86efac" : "#cbd5e1"}`
                            }}>
                              {itemsForThisAcc.length} unreconciled item{itemsForThisAcc.length !== 1 ? "s" : ""}
                            </span>
                          </div>

                          {itemsForThisAcc.length > 0 ? (
                            <div style={{ marginBottom: "16px" }}>
                              <div style={{ maxHeight: "160px", overflowY: "auto", border: "1px solid #e2e8f0", borderRadius: "6px" }}>
                                <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "11.5px" }}>
                                  <thead>
                                    <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0", color: "#475569" }}>
                                      <th style={{ padding: "6px 10px", textAlign: "left" }}>Date</th>
                                      <th style={{ padding: "6px 10px", textAlign: "left" }}>Payee / particulars</th>
                                      <th style={{ padding: "6px 10px", textAlign: "right" }}>Amount</th>
                                      <th style={{ padding: "6px 10px", textAlign: "left" }}>{currentIsNonCash ? "P&L category" : "Category"}</th>
                                    </tr>
                                  </thead>
                                  <tbody>
                                    {itemsForThisAcc.map((it, idx) => (
                                      <tr key={idx} style={{ borderBottom: "1px solid #f1f5f9" }}>
                                        <td style={{ padding: "6px 10px", color: "#64748b", whiteSpace: "nowrap" }}>{formatDateDMmmYy(it.date)}</td>
                                        <td style={{ padding: "6px 10px", color: "#1e293b", minWidth: 0 }}>
                                          <div style={{ fontWeight: "600" }}>{it.payee || it.particulars || "—"}</div>
                                          {it.particulars && it.particulars !== it.payee && (
                                            <div style={{ fontSize: "10.5px", color: "#64748b", marginTop: "2px" }}>
                                              {it.particulars}
                                            </div>
                                          )}
                                          {it.reference && it.reference !== it.payee && it.reference !== it.particulars && (
                                            <div style={{ fontSize: "10.5px", color: "#64748b", marginTop: "2px" }}>
                                              {it.reference}
                                            </div>
                                          )}
                                        </td>
                                        <td style={{ padding: "6px 10px", textAlign: "right", fontWeight: "600", color: it.outAmount > 0 ? "#b91c1c" : "#15803d" }}>
                                          {formatAmount2DP(it.outAmount || it.inAmount || it.amount)}
                                        </td>
                                        <td style={{ padding: "6px 10px", color: "#475569" }}>
                                          {currentIsNonCash ? (it.plCategory || "Unassigned") : (it.category || "Outgoings")}
                                        </td>
                                      </tr>
                                    ))}
                                  </tbody>
                                </table>
                              </div>
                            </div>
                          ) : (
                            <p style={{ margin: "0 0 16px", fontSize: "13px", color: "#64748b" }}>
                              No unreconciled statement lines have been added for this account yet.
                            </p>
                          )}

                          <div style={{ display: "flex", gap: "10px", flexWrap: "wrap", alignItems: "center" }}>
                            <button
                              type="button"
                              onClick={() => {
                                setSelectedUploadAccount(currentAccount);
                                setPasteRawText("");
                                setParsedPreview(null);
                                setParsedItems([]);
                                setShowSkippedAccordion(false);
                                setShowPasteModal(true);
                              }}
                              style={{
                                padding: "8px 16px",
                                background: currentIsNonCash ? "#7c3aed" : "#0284c7",
                                color: "#ffffff",
                                border: "none",
                                borderRadius: "6px",
                                fontSize: "12px",
                                fontWeight: "600",
                                cursor: "pointer"
                              }}
                            >
                              {itemsForThisAcc.length > 0 ? `Add more or edit items for ${currentAccount}` : `Upload or paste unreconciled items for ${currentAccount}`}
                            </button>

                            <button
                              type="button"
                              onClick={() => {
                                if (guidedCashAccountIdx < guidedUnreconAccounts.length - 1) {
                                  setGuidedCashAccountIdx(prev => prev + 1);
                                } else {
                                  setGuidedStep(3);
                                }
                              }}
                              style={{
                                padding: "8px 16px",
                                background: itemsForThisAcc.length > 0 ? "#166534" : "#ffffff",
                                color: itemsForThisAcc.length > 0 ? "#ffffff" : "#475569",
                                border: `1px solid ${itemsForThisAcc.length > 0 ? "#166534" : "#cbd5e1"}`,
                                borderRadius: "6px",
                                fontSize: "12px",
                                fontWeight: "600",
                                cursor: "pointer",
                                marginLeft: "auto"
                              }}
                            >
                              {itemsForThisAcc.length > 0
                                ? (guidedCashAccountIdx < guidedUnreconAccounts.length - 1 ? "Next account →" : "Proceed to verify unreconciled items →")
                                : (guidedCashAccountIdx < guidedUnreconAccounts.length - 1 ? "No unreconciled transactions for this account" : "No unreconciled transactions (proceed to verify) →")
                              }
                            </button>
                          </div>
                        </div>

                        {/* Navigation Footer for Step 2 */}
                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: "10px" }}>
                          <button
                            type="button"
                            onClick={() => {
                              if (guidedCashAccountIdx > 0) {
                                setGuidedCashAccountIdx(prev => prev - 1);
                              } else {
                                setGuidedStep(1);
                              }
                            }}
                            style={{
                              padding: "6px 14px",
                              background: "#ffffff",
                              color: "#475569",
                              border: "1px solid #cbd5e1",
                              borderRadius: "6px",
                              fontSize: "12px",
                              fontWeight: "600",
                              cursor: "pointer"
                            }}
                          >
                            {guidedCashAccountIdx > 0 ? "← Previous account" : "← Back to Step 1"}
                          </button>
                        </div>
                      </>
                    );
                  })()}
                </div>
              )}

              {/* STEP 3: VERIFY ALL UNRECONCILED TRANSACTIONS */}
              {guidedStep === 3 && (
                <div style={{ display: "flex", flexDirection: "column", gap: "18px" }}>
                  <div>
                    <h4 style={{ margin: "0 0 6px", fontSize: "15px", fontWeight: "700", color: "#1e293b" }}>
                      Step 3: Verify all unreconciled transactions
                    </h4>
                    <p style={{ margin: 0, fontSize: "13px", color: "#64748b", lineHeight: "1.5" }}>
                      {nonCashAccounts.length > 0
                        ? "Review all unreconciled transactions added across your cash and non-cash accounts before proceeding to category verification."
                        : "Review all unreconciled transactions added across your cash bank accounts before proceeding to category verification."}
                    </p>
                  </div>

                  {/* Warning Box */}
                  <div style={{
                    padding: "14px 18px",
                    background: "#fffbeb",
                    border: "1px solid #fde68a",
                    borderRadius: "8px",
                    display: "flex",
                    alignItems: "flex-start",
                    gap: "10px"
                  }}>
                    <span style={{ fontSize: "15px", fontWeight: 700 }}>!</span>
                    <div>
                      <h5 style={{ margin: "0 0 3px", fontSize: "13px", fontWeight: "700", color: "#92400e" }}>
                        Important verification notice
                      </h5>
                      <p style={{ margin: 0, fontSize: "12.5px", color: "#b45309", lineHeight: "1.4" }}>
                        Please check that all unreconciled transactions are correct. If any transactions are missing, the whole process will need to be restarted.
                      </p>
                    </div>
                  </div>

                  {/* Summary Table */}
                  <div style={{ border: "1px solid #cbd5e1", borderRadius: "8px", overflow: "hidden" }}>
                    <div style={{ padding: "10px 14px", background: "#f8fafc", borderBottom: "1px solid #e2e8f0", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                      <span style={{ fontSize: "12px", fontWeight: "700", color: "#1e293b" }}>
                        Unreconciled statement lines ({unreconItems.length})
                      </span>
                    </div>
                    {unreconItems.length === 0 ? (
                      <div style={{ padding: "30px", textAlign: "center", color: "#64748b", fontSize: "13px" }}>
                        No unreconciled transactions added across all tracked accounts.
                      </div>
                    ) : (
                      <div style={{ maxHeight: "240px", overflowY: "auto" }}>
                        <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "12px" }}>
                          <thead>
                            <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0", color: "#475569" }}>
                              <th style={{ padding: "6px 12px", textAlign: "left" }}>Date</th>
                              <th style={{ padding: "6px 12px", textAlign: "left" }}>Account</th>
                              <th style={{ padding: "6px 12px", textAlign: "left" }}>Payee / description</th>
                              <th style={{ padding: "6px 12px", textAlign: "right" }}>Amount</th>
                              <th style={{ padding: "6px 12px", textAlign: "left" }}>Predicted category</th>
                              <th style={{ padding: "6px 12px", textAlign: "center" }}>VAT</th>
                            </tr>
                          </thead>
                          <tbody>
                            {unreconItems.map((u, idx) => {
                              const itemIsNonCash = Boolean(u.isNonCash || isNonCashAccountName(u.accountName));
                              const primaryCat = itemIsNonCash ? "" : (u.cashflowCategory || u.suggestedCategory || (u.outAmount > 0 ? "Outgoings" : "Revenue"));
                              const displayCat = itemIsNonCash
                                ? (u.plCategory || "P&L category required")
                                : (u.plCategory ? `${primaryCat} → ${u.plCategory}` : primaryCat);
                              return (
                                <tr key={idx} style={{ borderBottom: "1px solid #f1f5f9" }}>
                                  <td style={{ padding: "6px 12px", color: "#64748b" }}>{formatDateDMmmYy(u.date)}</td>
                                  <td style={{ padding: "6px 12px", color: itemIsNonCash ? "#6d28d9" : "#0369a1", fontWeight: "600" }}>
                                    <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                                      <span>{u.accountName || (itemIsNonCash ? "Non-cash account" : defaultAccount)}</span>
                                      {itemIsNonCash && (
                                        <span style={{
                                          padding: "1px 5px",
                                          borderRadius: "4px",
                                          fontSize: "9.5px",
                                          fontWeight: "700",
                                          background: "#f5f3ff",
                                          color: "#6d28d9",
                                          border: "1px solid #ddd6fe"
                                        }}>
                                          Non-cash · P&amp;L only
                                        </span>
                                      )}
                                    </div>
                                  </td>
                                  <td style={{ padding: "6px 12px", color: "#1e293b", minWidth: 0 }}>
                                    <div style={{ fontWeight: "600" }}>{u.payee || u.particulars || "—"}</div>
                                    {u.particulars && u.particulars !== u.payee && (
                                      <div style={{ fontSize: "10.5px", color: "#64748b", marginTop: "2px" }}>
                                        {u.particulars}
                                      </div>
                                    )}
                                    {u.reference && u.reference !== u.payee && u.reference !== u.particulars && (
                                      <div style={{ fontSize: "10.5px", color: "#64748b", marginTop: "2px" }}>
                                        {u.reference}
                                      </div>
                                    )}
                                  </td>
                                  <td style={{ padding: "6px 12px", textAlign: "right", fontWeight: "600", color: u.outAmount > 0 ? "#b91c1c" : "#15803d" }}>
                                    {formatAmount2DP(u.outAmount || u.inAmount || u.amount)}
                                  </td>
                                  <td style={{ padding: "6px 12px", color: (itemIsNonCash && !u.plCategory) ? "#b45309" : "#475569" }}>
                                    <div style={{ display: "inline-flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                                      <span>{displayCat || "—"}</span>
                                      {(u.isCategorySuggested || u.isPlSuggested) && (
                                        <span style={{
                                          padding: "1px 5px",
                                          borderRadius: "4px",
                                          fontSize: "9.5px",
                                          fontWeight: "700",
                                          background: "#eff6ff",
                                          color: "#1d4ed8",
                                          border: "1px solid #bfdbfe"
                                        }}>
                                          Suggested
                                        </span>
                                      )}
                                    </div>
                                  </td>
                                  <td style={{ padding: "6px 12px", textAlign: "center", color: u.vatApplies === "Yes" ? "#166534" : "#64748b" }}>
                                    {u.vatApplies || "No"}
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>

                  {/* Actions */}
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: "10px" }}>
                    <button
                      type="button"
                      onClick={() => {
                        setGuidedStep(2);
                        setGuidedCashAccountIdx(Math.max(0, guidedUnreconAccounts.length - 1));
                      }}
                      style={{
                        padding: "8px 16px",
                        background: "#ffffff",
                        color: "#475569",
                        border: "1px solid #cbd5e1",
                        borderRadius: "6px",
                        fontSize: "12px",
                        fontWeight: "600",
                        cursor: "pointer"
                      }}
                    >
                      ← Back to bank accounts
                    </button>

                    <button
                      type="button"
                      onClick={() => setGuidedStep(4)}
                      style={{
                        padding: "8px 20px",
                        background: "#166534",
                        color: "#ffffff",
                        border: "none",
                        borderRadius: "6px",
                        fontSize: "13px",
                        fontWeight: "600",
                        cursor: "pointer"
                      }}
                    >
                      Confirm unreconciled items →
                    </button>
                  </div>
                </div>
              )}

              {/* STEP 4: REVIEW PREDICTED CATEGORIES */}
              {guidedStep === 4 && (
                <div style={{ display: "flex", flexDirection: "column", gap: "16px" }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "12px", flexWrap: "wrap" }}>
                    <div>
                      <h4 style={{ margin: "0 0 6px", fontSize: "15px", fontWeight: "700", color: "#1e293b" }}>
                        Step 4: Review predicted categories
                      </h4>
                      <p style={{ margin: 0, fontSize: "13px", color: "#64748b", lineHeight: "1.5" }}>
                        Review all transactions and their predicted categories. Ensure each transaction is assigned to the correct category before completing setup.
                      </p>
                    </div>
                    <div style={{ minWidth: "220px", position: "relative" }}>
                      <DeferredSearchInput
                        bare
                        resetKey={selectedClient || ""}
                        type="text"
                        placeholder="Search transactions..."
                        value={guidedReviewSearch}
                        onChange={e => setGuidedReviewSearch(e.target.value)}
                        showClearButton
                        spinnerSize={12}
                        spinnerRight="6px"
                        style={{
                          width: "100%",
                          boxSizing: "border-box",
                          padding: "6px 44px 6px 10px",
                          fontSize: "12px",
                          borderRadius: "6px",
                          border: "1px solid #cbd5e1"
                        }}
                      />
                    </div>
                  </div>

                  {/* Non-cash unreconciled items review table (P&L additions only) */}
                  {reviewNonCashItems.length > 0 && (
                    <div style={{ border: "1px solid #ddd6fe", borderRadius: "8px", overflow: "hidden", background: "#ffffff" }}>
                      <div style={{ padding: "8px 12px", background: "#f5f3ff", borderBottom: "1px solid #ddd6fe", display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "6px" }}>
                        <span style={{ fontSize: "12px", fontWeight: "700", color: "#5b21b6" }}>
                          Non-cash unreconciled items (P&amp;L additions only) ({reviewNonCashItems.length} of {nonCashUnreconItems.length})
                        </span>
                        <span style={{ fontSize: "10.5px", color: "#6d28d9" }}>
                          Excluded from cash flow totals
                        </span>
                      </div>
                      <div style={{ maxHeight: "220px", overflowY: "auto" }}>
                        <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "11.5px" }}>
                          <thead>
                            <tr style={{ background: "#faf5ff", borderBottom: "1px solid #ede9fe", color: "#5b21b6" }}>
                              <th style={{ padding: "6px 8px", textAlign: "left" }}>Date</th>
                              <th style={{ padding: "6px 8px", textAlign: "left" }}>Account</th>
                              <th style={{ padding: "6px 8px", textAlign: "left" }}>Payee / particulars</th>
                              <th style={{ padding: "6px 8px", textAlign: "right" }}>Amount</th>
                              <th style={{ padding: "6px 8px", textAlign: "left", width: "220px" }}>P&amp;L category &amp; VAT</th>
                            </tr>
                          </thead>
                          <tbody>
                            {reviewNonCashItems.map((u, idx) => {
                              const isOutflow = parseAmount(u.outAmount) > 0 || (parseAmount(u.inAmount) === 0 && u.isNegative !== false);
                              const displayAmt = parseAmount(u.outAmount) || parseAmount(u.inAmount) || parseAmount(u.amount);
                              return (
                                <tr key={u.id || idx} style={{ borderBottom: "1px solid #f3e8ff" }}>
                                  <td style={{ padding: "6px 8px", color: "#64748b", whiteSpace: "nowrap" }}>{formatDateDMmmYy(u.date)}</td>
                                  <td style={{ padding: "6px 8px", whiteSpace: "nowrap" }}>
                                    <span style={{
                                      padding: "2px 6px",
                                      borderRadius: "4px",
                                      fontSize: "10px",
                                      fontWeight: "600",
                                      background: "#f5f3ff",
                                      color: "#6d28d9",
                                      border: "1px solid #ddd6fe"
                                    }}>
                                      {u.accountName || "Non-cash account"}
                                    </span>
                                  </td>
                                  <td style={{ padding: "6px 8px", color: "#1e293b", minWidth: 0 }}>
                                    <div
                                      title={u.payee || u.particulars || ""}
                                      style={{ fontWeight: "600", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                                    >
                                      {u.payee || u.particulars || "—"}
                                    </div>
                                    {u.particulars && u.particulars !== u.payee && (
                                      <div
                                        title={u.particulars}
                                        style={{ fontSize: "10px", color: "#64748b", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", marginTop: "2px" }}
                                      >
                                        {u.particulars}
                                      </div>
                                    )}
                                    {u.reference && u.reference !== u.payee && u.reference !== u.particulars && (
                                      <div
                                        title={u.reference}
                                        style={{ fontSize: "10px", color: "#64748b", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", marginTop: "2px" }}
                                      >
                                        {u.reference}
                                      </div>
                                    )}
                                  </td>
                                  <td style={{
                                    padding: "6px 8px",
                                    textAlign: "right",
                                    fontWeight: "600",
                                    whiteSpace: "nowrap",
                                    color: isOutflow ? "#b91c1c" : "#15803d"
                                  }}>
                                    {formatAmount2DP(displayAmt)}
                                  </td>
                                  <td style={{ padding: "6px 8px" }}>
                                    <div style={{ display: "flex", alignItems: "center", gap: "4px" }}>
                                      <select
                                        value={u.plCategory || ""}
                                        disabled={isReadOnly}
                                        onChange={e => !isReadOnly && handleUnreconCategoryChange(u, e.target.value)}
                                        title="Assign P&L category"
                                        style={{
                                          flex: 1,
                                          minWidth: 0,
                                          padding: "2px 4px",
                                          fontSize: "10px",
                                          borderRadius: "3px",
                                          border: `1px solid ${!u.plCategory ? "#fca5a5" : "#cbd5e1"}`,
                                          background: u.plCategory ? "#f0fdf4" : "#ffffff",
                                          color: u.plCategory ? "#166534" : "#334155"
                                        }}
                                      >
                                        <option value=""></option>
                                        <option value="Not an expense">Not an expense</option>
                                        {getRowPlOptions(u.plCategory).map(catOpt => (
                                          <option key={catOpt} value={catOpt}>{catOpt}</option>
                                        ))}
                                      </select>
                                      {u.isPlSuggested && (
                                        <span
                                          title="Predicted from previous transactions"
                                          style={{
                                            padding: "1px 5px",
                                            borderRadius: "4px",
                                            fontSize: "9px",
                                            fontWeight: "700",
                                            background: "#eff6ff",
                                            color: "#1d4ed8",
                                            border: "1px solid #bfdbfe",
                                            whiteSpace: "nowrap",
                                            flexShrink: 0
                                          }}
                                        >
                                          Suggested
                                        </span>
                                      )}
                                      <button
                                        type="button"
                                        disabled={isReadOnly}
                                        onClick={() => !isReadOnly && handleUnreconVatToggle(u)}
                                        title="Toggle whether VAT applies to this expense"
                                        style={{
                                          padding: "2px 5px",
                                          fontSize: "9px",
                                          fontWeight: "700",
                                          borderRadius: "3px",
                                          border: "1px solid #cbd5e1",
                                          background: u.vatApplies === "Yes" ? "#dcfce7" : "#f1f5f9",
                                          color: u.vatApplies === "Yes" ? "#166534" : "#475569",
                                          cursor: isReadOnly ? "not-allowed" : "pointer",
                                          opacity: isReadOnly ? 0.65 : 1,
                                          whiteSpace: "nowrap",
                                          flexShrink: 0
                                        }}
                                      >
                                        {u.vatApplies === "Yes" ? "VAT: Yes" : "VAT: No"}
                                      </button>
                                    </div>
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  )}

                  {/* Review Table */}
                  <div style={{ border: "1px solid #cbd5e1", borderRadius: "8px", overflow: "hidden" }}>
                    <div style={{ padding: "8px 12px", background: "#f8fafc", borderBottom: "1px solid #e2e8f0", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                      <span style={{ fontSize: "12px", fontWeight: "700", color: "#1e293b" }}>
                        {nonCashUnreconItems.length > 0 ? "Cash bank transactions" : "All transactions"} ({reviewTxns.length} of {bankTxns.length})
                      </span>
                    </div>
                    <div style={{ maxHeight: "340px", overflowY: "auto" }}>
                      <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "11.5px" }}>
                        <thead>
                          <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0", color: "#475569" }}>
                            <th style={{ padding: "6px 8px", textAlign: "left" }}>Date</th>
                            <th style={{ padding: "6px 8px", textAlign: "left" }}>Account</th>
                            <th style={{ padding: "6px 8px", textAlign: "left" }}>Payee / particulars</th>
                            <th style={{ padding: "6px 8px", textAlign: "center" }}>Status</th>
                            <th style={{ padding: "6px 8px", textAlign: "right" }}>Amount</th>
                            <th style={{ padding: "6px 8px", textAlign: "left", width: "150px" }}>Category</th>
                          </tr>
                        </thead>
                        <tbody>
                          {reviewTxns.map((t, idx) => {
                            const isUnrecon = t.isReconciled === false;
                            const currentCat = t.category || t.suggestedCategory || (t.outAmount > 0 ? "Outgoings" : "Revenue");
                            const isRestrictedCat = !canViewSalaries && (currentCat === "Salaries" || currentCat === "Dividends");
                            const catStyle = CATEGORY_COLORS[currentCat] || { bg: "#f1f5f9", color: "#475569", border: "#cbd5e1" };

                            return (
                              <tr key={idx} style={{ borderBottom: "1px solid #f1f5f9" }}>
                                <td style={{ padding: "6px 8px", color: "#64748b", whiteSpace: "nowrap" }}>{formatDateDMmmYy(t.date)}</td>
                                <td style={{ padding: "6px 8px", color: "#0369a1", fontWeight: "600", whiteSpace: "nowrap" }}>
                                  {t.accountName || defaultAccount}
                                </td>
                                <td style={{ padding: "6px 8px", color: "#1e293b", minWidth: 0 }}>
                                  <div
                                    title={t.payee || t.particulars || ""}
                                    style={{ fontWeight: "600", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                                  >
                                    {t.payee || t.particulars || "—"}
                                  </div>
                                  {t.particulars && t.particulars !== t.payee && (
                                    <div
                                      title={t.particulars}
                                      style={{ fontSize: "10px", color: "#64748b", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", marginTop: "2px" }}
                                    >
                                      {t.particulars}
                                    </div>
                                  )}
                                  {t.reference && t.reference !== t.payee && t.reference !== t.particulars && (
                                    <div
                                      title={t.reference}
                                      style={{ fontSize: "10px", color: "#64748b", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", marginTop: "2px" }}
                                    >
                                      {t.reference}
                                    </div>
                                  )}
                                </td>
                                <td style={{ padding: "6px 8px", textAlign: "center" }}>
                                  <span style={{
                                    padding: "2px 6px",
                                    borderRadius: "4px",
                                    fontSize: "10px",
                                    fontWeight: "700",
                                    background: isUnrecon ? "#fef3c7" : "#dcfce7",
                                    color: isUnrecon ? "#92400e" : "#166534",
                                    border: `1px solid ${isUnrecon ? "#fde68a" : "#86efac"}`
                                  }}>
                                    {isUnrecon ? "Unreconciled" : "Reconciled"}
                                  </span>
                                </td>
                                <td style={{
                                  padding: "6px 8px",
                                  textAlign: "right",
                                  fontWeight: "600",
                                  whiteSpace: "nowrap",
                                  color: parseAmount(t.outAmount) > 0 ? "#b91c1c" : "#15803d"
                                }}>
                                  {isRestrictedCat ? <span title="Restricted category">—</span> : formatAmount2DP(t.outAmount || t.inAmount || t.amount)}
                                </td>
                                <td style={{ padding: "6px 8px" }}>
                                  <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
                                    <div style={{ display: "flex", alignItems: "center", gap: "4px" }}>
                                      <select
                                        value={currentCat}
                                        disabled={isReadOnly || isRestrictedCat}
                                        onChange={e => !isReadOnly && !isRestrictedCat && handleCategoryChange(t, e.target.value)}
                                        title={isRestrictedCat ? "Restricted category — locked" : undefined}
                                        style={{
                                          padding: "3px 6px",
                                          fontSize: "11px",
                                          fontWeight: "600",
                                          borderRadius: "4px",
                                          background: catStyle.bg,
                                          color: catStyle.color,
                                          border: `1px solid ${catStyle.border}`,
                                          cursor: (isReadOnly || isRestrictedCat) ? "not-allowed" : "pointer",
                                          opacity: (isReadOnly || isRestrictedCat) ? 0.72 : 1,
                                          flex: 1,
                                          minWidth: 0
                                        }}
                                      >
                                        {isRestrictedCat ? (
                                          <option value={currentCat}>{currentCat}</option>
                                        ) : (
                                          visibleReconCategories.map(c => (
                                            <option key={c} value={c}>{formatReconCatLabel(c)}</option>
                                          ))
                                        )}
                                        {currentCat === "[Split]" && (
                                          <option value="[Split]">
                                            Split ({Array.isArray(t.splits) && t.splits.length >= 2 ? `${t.splits.length} lines` : "multiple"})
                                          </option>
                                        )}
                                      </select>
                                      {isUnrecon && (t.isCategorySuggested || t.isPlSuggested) && (
                                        <span
                                          title="Predicted from previous 6 months of transactions"
                                          style={{
                                            padding: "1px 5px",
                                            borderRadius: "4px",
                                            fontSize: "9px",
                                            fontWeight: "700",
                                            background: "#eff6ff",
                                            color: "#1d4ed8",
                                            border: "1px solid #bfdbfe",
                                            whiteSpace: "nowrap",
                                            flexShrink: 0
                                          }}
                                        >
                                          Suggested
                                        </span>
                                      )}
                                    </div>

                                    {isUnrecon && currentCat === "Outgoings" && (
                                      <div style={{ display: "flex", alignItems: "center", gap: "4px" }}>
                                        <select
                                          value={t.plCategory || ""}
                                          disabled={isReadOnly}
                                          onChange={e => !isReadOnly && handleUnreconCategoryChange(t, e.target.value)}
                                          title="Assign category"
                                          style={{
                                            flex: 1,
                                            padding: "2px 4px",
                                            fontSize: "9.5px",
                                            borderRadius: "3px",
                                            border: `1px solid ${!t.plCategory ? "#fca5a5" : "#cbd5e1"}`,
                                            background: t.plCategory ? "#f0fdf4" : "#ffffff",
                                            color: t.plCategory ? "#166534" : "#334155"
                                          }}
                                        >
                                          <option value=""></option>
                                          <option value="Not an expense">Not an expense</option>
                                          {getRowPlOptions(t.plCategory).map(catOpt => (
                                            <option key={catOpt} value={catOpt}>{catOpt}</option>
                                          ))}
                                        </select>
                                        <button
                                          type="button"
                                          disabled={isReadOnly}
                                          onClick={() => !isReadOnly && handleUnreconVatToggle(t)}
                                          title="Toggle whether VAT applies to this expense"
                                          style={{
                                            padding: "2px 5px",
                                            fontSize: "9px",
                                            fontWeight: "700",
                                            borderRadius: "3px",
                                            border: "1px solid #cbd5e1",
                                            background: t.vatApplies === "Yes" ? "#dcfce7" : "#f1f5f9",
                                            color: t.vatApplies === "Yes" ? "#166534" : "#475569",
                                            cursor: isReadOnly ? "not-allowed" : "pointer",
                                            opacity: isReadOnly ? 0.65 : 1,
                                            whiteSpace: "nowrap"
                                          }}
                                        >
                                          {t.vatApplies === "Yes" ? "VAT: Yes" : "VAT: No"}
                                        </button>
                                      </div>
                                    )}
                                  </div>
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  </div>

                  {unassignedOutgoingsCount > 0 && (
                    <div style={{
                      padding: "8px 12px",
                      background: "#fef2f2",
                      border: "1px solid #fecaca",
                      borderRadius: "6px",
                      fontSize: "12px",
                      color: "#991b1b",
                      display: "flex",
                      alignItems: "center",
                      gap: "8px"
                    }}>
                      <span style={{ fontWeight: 700 }}>!</span>
                      <span>
                        Please select a P&amp;L category for each unassigned unreconciled item ({unassignedOutgoingsCount} remaining) and then confirm.
                      </span>
                    </div>
                  )}

                  {/* Actions */}
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: "8px" }}>
                    <button
                      type="button"
                      onClick={() => setGuidedStep(3)}
                      disabled={isFinishingGuided}
                      style={{
                        padding: "8px 16px",
                        background: "#ffffff",
                        color: "#475569",
                        border: "1px solid #cbd5e1",
                        borderRadius: "6px",
                        fontSize: "12px",
                        fontWeight: "600",
                        cursor: isFinishingGuided ? "not-allowed" : "pointer"
                      }}
                    >
                      ← Back to unreconciled items
                    </button>

                    <button
                      type="button"
                      onClick={() => !isReadOnly && handleFinishGuidedSetup()}
                      disabled={isReadOnly || isFinishingGuided || unassignedOutgoingsCount > 0}
                      style={{
                        padding: "8px 22px",
                        background: (isReadOnly || isFinishingGuided || unassignedOutgoingsCount > 0) ? "#94a3b8" : "#0284c7",
                        color: "#ffffff",
                        border: "none",
                        borderRadius: "6px",
                        fontSize: "13px",
                        fontWeight: "600",
                        cursor: (isReadOnly || isFinishingGuided || unassignedOutgoingsCount > 0) ? "not-allowed" : "pointer",
                        boxShadow: (isReadOnly || isFinishingGuided || unassignedOutgoingsCount > 0) ? "none" : "0 2px 4px rgba(2, 132, 199, 0.2)",
                        display: "inline-flex",
                        alignItems: "center",
                        gap: "8px"
                      }}
                    >
                      {isFinishingGuided ? (
                        <>
                          <Spinner size={14} />
                          <span>Saving...</span>
                        </>
                      ) : (
                        "Confirm and finish setup"
                      )}
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* SETUP COMPLETE POPUP */}
      {showSetupCompletePopup && (
        <div style={{
          position: "fixed",
          inset: 0,
          background: "rgba(15, 23, 42, 0.6)",
          backdropFilter: "blur(4px)",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          zIndex: 9999,
          padding: "calc(16px + env(safe-area-inset-top, 0px)) calc(16px + env(safe-area-inset-right, 0px)) calc(16px + env(safe-area-inset-bottom, 0px)) calc(16px + env(safe-area-inset-left, 0px))", boxSizing: "border-box"
        }}>
          <div style={{
            background: "#ffffff",
            borderRadius: "14px",
            width: "560px",
            maxWidth: "96vw",
            boxShadow: "0 20px 25px -5px rgba(0,0,0,0.2), 0 10px 10px -5px rgba(0,0,0,0.05)",
            overflow: "hidden"
          }}>
            <div style={{
              padding: "16px 20px",
              borderBottom: "1px solid #e2e8f0",
              background: "#f0fdf4",
              display: "flex",
              alignItems: "center",
              gap: "10px"
            }}>
              <span style={{ fontSize: "20px", color: "#166534" }}>✓</span>
              <h3 style={{ margin: 0, fontSize: "15px", fontWeight: "700", color: "#166534" }}>
                Reconciliation setup complete
              </h3>
            </div>

            <div style={{ padding: "20px 24px", fontSize: "13px", color: "#334155", lineHeight: "1.6" }}>
              <p style={{ margin: "0 0 14px" }}>
                Bank transactions and unreconciled statement lines have been successfully set up for <strong>{reconData?.targetMonthLabel || "this month"}</strong>.
              </p>

              <div style={{
                padding: "14px 16px",
                background: "#eff6ff",
                border: "1px solid #bfdbfe",
                borderRadius: "8px",
                fontSize: "13px",
                color: "#1e40af",
                lineHeight: "1.5"
              }}>
                <p style={{ margin: "0 0 6px", fontWeight: "700" }}>
                  Important next step:
                </p>
                <p style={{ margin: "0 0 6px" }}>
                  Once you&apos;re happy with the reconciliation, check the <strong>Reconciled & ready for automated P&L updates</strong> checkbox in the top bar of the next screen.
                </p>
                <p style={{ margin: 0 }}>
                  This will allow the display of transaction breakdowns in Pulse and will also start automatic updates.
                </p>
              </div>
            </div>

            <div style={{
              padding: "12px 20px",
              background: "#f8fafc",
              borderTop: "1px solid #e2e8f0",
              display: "flex",
              justifyContent: "flex-end"
            }}>
              <button
                type="button"
                onClick={() => setShowSetupCompletePopup(false)}
                style={{
                  padding: "8px 20px",
                  background: "#0284c7",
                  color: "#ffffff",
                  border: "none",
                  borderRadius: "6px",
                  fontSize: "13px",
                  fontWeight: "600",
                  cursor: "pointer"
                }}
              >
                Got it
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  
  );
}
